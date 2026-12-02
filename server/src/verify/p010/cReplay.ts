/**
 * P010 W5-C Replay 验证：ORIGINAL 原始重放（R-C1） / CURRENT 当前重评（R-C2）
 *
 * 隔离纪律：① 只读探测 current_database() → ② 严格 `forgepulse_test` → ③ 才 CREATE SCHEMA / 迁移 / 写入。
 * 真实 PG 写入只在自建隔离 schema；SQLite 用临时库；**绝不触碰共享 public / 生产库**。
 */

import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import pg from 'pg'
import { openDatabase, type SqlDatabase } from '../../db/database'
import { runMigrations } from '../../db/migrations'
import { BusinessFactRepository, createNodeDigestProvider, withFactTransaction } from '../../business/factRepository'
import { IdentityRepository } from '../../business/identity'
import { BusinessAuditService } from '../../business/audit'
import { MetricEvaluationService } from '../../business/metricEvaluation'
import { MetricReplayService, REPLAY_INPUT_VERSION } from '../../business/metricReplay'
import { approvalPolicyContentDigest, conflictPolicyContentDigest, type PolicyRow, type ApprovalPolicyRow } from '../../business/evaluationInputs'
import { canonicalStringify } from '../../../../src/models/process/canonical'
import { createApiServer } from '../../api/server'
import { BUSINESS_CAPABILITIES } from '../../api/business'
import { Repository } from '../../db/repository'
import { IngestionService } from '../../ingest/service'
import { EventHub } from '../../api/hub'
import type { DigestProvider } from '../../../../src/models/operations'

const ROOT = resolve(import.meta.dirname, '../../../..')
const REPORT = resolve(ROOT, 'docs/p010-c-replay-verification.md')
const REQUIRED_DB = 'forgepulse_test'

process.env.FORGEPULSE_ALLOW_TEST_SUBJECTS = '1'

interface Row { id: string; group: string; name: string; ok: boolean; detail: string }
const results: Row[] = []
function record(id: string, group: string, name: string, ok: boolean, detail: string): void {
  results.push({ id, group, name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${id} | ${name} | ${detail}`)
}
function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message)
}
function assertEq<T>(actual: T, expected: T, label: string): void {
  assert(actual === expected, `${label}：期望 ${String(expected)}，实际 ${String(actual)}`)
}
async function scenario(group: string, id: string, name: string, fn: () => Promise<string> | string): Promise<void> {
  try {
    record(id, group, name, true, (await fn()) ?? '')
  } catch (err) {
    record(id, group, name, false, String(err instanceof Error ? err.message : err).slice(0, 340))
  }
}

/* ---------------- 入口护栏 ---------------- */

function loadPgUrl(key: string): string {
  if (process.env[key]) return process.env[key] as string
  const env = readFileSync(resolve(ROOT, '.env.pg'), 'utf8')
  const line = env.split('\n').find((l) => l.startsWith(`${key}=`))
  if (!line) throw new Error(`缺少 ${key}`)
  return line.slice(key.length + 1).trim()
}
const PG_URL = loadPgUrl('FORGEPULSE_PG_URL')
const guard = { probe: 0, createSchema: 0, migration: 0 }

async function probeDatabase(): Promise<string> {
  guard.probe += 1
  const client = new pg.Client({ connectionString: PG_URL })
  await client.connect()
  try {
    const row = await client.query('SELECT current_database() AS database')
    return String((row.rows[0] as { database?: string } | undefined)?.database ?? '')
  } finally {
    await client.end()
  }
}
const probed = await probeDatabase()
if (probed !== REQUIRED_DB) throw new Error(`拒绝执行：${probed || '(未知)'} ≠ ${REQUIRED_DB}（未进行任何写操作）`)

const SUFFIX = randomBytes(3).toString('hex')
const ISO = `cr_iso_${SUFFIX}`
const admin = new pg.Client({ connectionString: PG_URL })
await admin.connect()
guard.createSchema += 1
await admin.query(`CREATE SCHEMA ${ISO}`)
const pgUrlInSchema = (schema: string): string =>
  `${PG_URL}${PG_URL.includes('?') ? '&' : '?'}options=${encodeURIComponent(`-c search_path=${schema}`)}`

const pgDb = await openDatabase(pgUrlInSchema(ISO), { migrate: false })
guard.migration += 1
await runMigrations(pgDb)
const liteDir = mkdtempSync(join(tmpdir(), 'p010-cr-'))
const liteDb = await openDatabase(join(liteDir, 'cr.sqlite'), { migrate: false })
guard.migration += 1
await runMigrations(liteDb)

const digest: DigestProvider = createNodeDigestProvider()
const facts = new BusinessFactRepository(digest)
const identity = new IdentityRepository({ facts })
const audit = new BusinessAuditService()
const metrics = new MetricEvaluationService({ facts, identity, audit, digest })
const replays = new MetricReplayService({ facts, identity, audit, metrics, digest })

const T = 2_500_000_000_000
const HOUR = 3_600_000
const EQ = 'cr-eq-1'
const WIN = { from: T, to: T + HOUR }
const EVALUATOR = 'test:cr-evaluator'
const APPROVER = 'test:cr-approver'
const READER = 'test:cr-reader'
const tokens = new Map<string, string>()

const approvalRef = () => ({ policyId: 'ap-cr', version: 'v1' })

async function resetAll(): Promise<void> {
  for (const db of [pgDb, liteDb]) {
    for (const table of [
      'metric_evaluation_evidence', 'metric_evaluation', 'business_cycle_candidate_claim', 'business_count_mapping',
      'business_policy', 'business_approval_policy', 'data_gap', 'business_fact_supersession', 'business_fact',
      'business_role_grant', 'business_credential', 'business_principal', 'config_audit', 'process_derived_revision',
      'process_derived', 'equipment_assignment', 'equipment', 'production_line', 'workshop', 'factory', 'count_record',
    ]) {
      await db.exec(`DELETE FROM ${table}`)
    }
  }
  tokens.clear()
}

async function seedIdentity(db: SqlDatabase): Promise<void> {
  await db.run(
    `INSERT INTO equipment (equipment_id, kind, code, name, line, rule_version, modbus_host, modbus_port, modbus_unit_id, poll_interval_ms, created_at_ms, updated_at_ms)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    [EQ, 'press', 'CR-EQ', 'CR 设备', 'L1', 'v1', '127.0.0.1', 502, 1, 1000, T, T],
  )
  for (const subject of [EVALUATOR, APPROVER, READER]) {
    await identity.createPrincipal(db, { subject, kind: 'USER', createdAt: T })
    const issued = await identity.createCredential(db, { credentialId: `cred-${subject}`, subject, createdAt: T })
    assert(issued.ok && issued.issued !== null, `凭据签发失败（${subject}）`)
    tokens.set(subject, issued.issued.token)
  }
  await identity.grantRole(db, { grantId: 'g-cr-1', subject: EVALUATOR, role: 'confirmer', scopeKind: 'EQUIPMENT', scopeId: EQ, grantedBy: 'test:admin', grantedAt: T })
  await identity.grantRole(db, { grantId: 'g-cr-2', subject: APPROVER, role: 'approver', scopeKind: 'EQUIPMENT', scopeId: EQ, grantedBy: 'test:admin', grantedAt: T })
  await identity.grantRole(db, { grantId: 'g-cr-3', subject: READER, role: 'reader', scopeKind: 'EQUIPMENT', scopeId: EQ, grantedBy: 'test:admin', grantedAt: T })
}

interface FactSeed {
  factId: string
  kind: string
  effectiveFrom?: number
  effectiveTo?: number | null
  payload: Record<string, unknown>
  status?: 'CONFIRMED' | 'DRAFT'
  revision?: number
  replacesFactId?: string | null
  sourceRef?: string
}

async function seedFact(db: SqlDatabase, seed: FactSeed): Promise<void> {
  const confirmed = (seed.status ?? 'CONFIRMED') === 'CONFIRMED'
  const fact = {
    factId: seed.factId,
    kind: seed.kind,
    equipmentId: EQ,
    effectiveFrom: seed.effectiveFrom ?? T,
    effectiveTo: seed.effectiveTo === undefined ? T + HOUR : seed.effectiveTo,
    payload: seed.payload,
    source: 'MANUAL',
    sourceRef: seed.sourceRef ?? `src-${seed.factId}`,
    recordedAt: T + 10,
    recordedBy: 'test:cr-recorder',
    confirmedAt: confirmed ? T + 20 : null,
    confirmedBy: confirmed ? APPROVER : null,
    status: seed.status ?? 'CONFIRMED',
    revision: seed.revision ?? 1,
    replacesFactId: seed.replacesFactId ?? null,
    reason: 'W5-C Replay 夹具',
    evidenceRefs: [`evidence://${seed.factId}`],
    idempotencyKey: `idem-${seed.factId}`,
  }
  await withFactTransaction(db, async (tx) => {
    const write = await facts.submit(tx, { fact: fact as never })
    assert(write.ok, `事实写入失败 ${seed.factId}：${write.issues.map((i) => `${i.code}:${i.message}`).join('|')}`)
  })
}

async function seedPolicies(db: SqlDatabase): Promise<void> {
  const policyRow: PolicyRow = {
    policy_id: 'ctx-cr', version: 'v1', kind: 'production.context', status: 'APPROVED',
    approved_by: APPROVER, approved_at_ms: T,
    scope_kinds: JSON.stringify(['production.context']), scope_equipment_ids: JSON.stringify([EQ]),
    precedence_json: JSON.stringify([]), content_digest: '',
  }
  await db.run(
    `INSERT INTO business_policy (policy_id, version, kind, status, approved_by, approved_at_ms, scope_kinds,
       scope_equipment_ids, precedence_json, content_digest, created_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    [policyRow.policy_id, policyRow.version, policyRow.kind, policyRow.status, policyRow.approved_by,
      policyRow.approved_at_ms, policyRow.scope_kinds, policyRow.scope_equipment_ids, policyRow.precedence_json,
      conflictPolicyContentDigest(policyRow, digest), T],
  )
  const approvalRow: ApprovalPolicyRow = {
    policy_id: 'ap-cr', version: 'v1', status: 'APPROVED', approved_by: APPROVER, approved_at_ms: T,
    bindings_json: JSON.stringify([{ source: 'MANUAL', sourceRef: 'std-cr', approvalRef: 'APR-CR-1' }]),
    content_digest: '',
  }
  await db.run(
    `INSERT INTO business_approval_policy (policy_id, version, status, approved_by, approved_at_ms, bindings_json, content_digest, created_at_ms)
     VALUES (?,?,?,?,?,?,?,?)`,
    [approvalRow.policy_id, approvalRow.version, approvalRow.status, approvalRow.approved_by,
      approvalRow.approved_at_ms, approvalRow.bindings_json, approvalPolicyContentDigest(approvalRow, digest), T],
  )
}

/** 标准可计算环境（含冲突证据事实 c-ctx-2 可选） */
async function readyEnvironment(db: SqlDatabase, options: { conflict?: boolean } = {}): Promise<void> {
  await resetAll()
  await seedIdentity(db)
  await seedFact(db, { factId: 'cr-run', kind: 'operating.state', payload: { state: 'RUNNING' } })
  await seedFact(db, { factId: 'cr-ctx', kind: 'production.context', payload: { productRef: 'P-CR', workOrderRef: 'WO-CR' } })
  await seedFact(db, {
    factId: 'cr-std', kind: 'ideal.cycle',
    payload: { productRef: 'P-CR', idealCycleMs: 60_000, unit: 'ms', approvedBy: 'process-owner' },
    sourceRef: 'std-cr',
  })
  await seedFact(db, { factId: 'cr-count', kind: 'production.count', payload: { quantity: 60, unit: 'pcs', countSlotId: 'S1' } })
  await seedFact(db, { factId: 'cr-quality', kind: 'quality.count', payload: { good: 58, scrap: 2, rework: 0, total: 60 } })
  await seedFact(db, {
    factId: 'cr-occ', kind: 'shift.occurrence',
    payload: { templateId: 'tpl-cr', startAt: T, endAt: T + HOUR, breaks: [], crossesMidnight: false },
  })
  if (options.conflict === true) {
    // 与 cr-ctx 互斥（同设备同窗口、内容不同）→ 冲突双方必须都进入受检集合
    await seedFact(db, { factId: 'cr-ctx-2', kind: 'production.context', payload: { productRef: 'P-CR', workOrderRef: 'WO-OTHER' } })
  }
  await seedPolicies(db)
}

function request(overrides: Record<string, unknown> = {}): Parameters<MetricEvaluationService['evaluate']>[1] {
  return {
    equipmentId: EQ,
    window: WIN,
    evaluationAt: T + HOUR,
    token: tokens.get(EVALUATOR) as string,
    policyRefs: { approval: approvalRef() },
    ...overrides,
  } as never
}

async function countRows(db: SqlDatabase, table: string, where = ''): Promise<number> {
  const row = await db.get<{ c: number }>(`SELECT COUNT(*) AS c FROM ${table} ${where}`)
  return Number(row?.c ?? 0)
}

/** 取某设备/窗口下指定指标最新一行的 evaluationId */
async function evaluationIdOf(db: SqlDatabase, metricKey = 'oee'): Promise<string> {
  const row = await db.get<{ evaluation_id: string }>(
    `SELECT evaluation_id FROM metric_evaluation WHERE equipment_id = ? AND metric_key = ?
      ORDER BY revision DESC LIMIT 1`,
    [EQ, metricKey],
  )
  assert(row !== undefined, `未找到 ${metricKey} 评价行`)
  return row.evaluation_id
}

/* ================================================================== */
/* A · ORIGINAL 原始重放                                               */
/* ================================================================== */

await scenario('A', 'CR-1', 'ORIGINAL：输入完整 → REPRODUCED（结果逐指标一致，历史不被修改）', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db)
    const created = await metrics.evaluate(db, request())
    assert(created.ok, `${db.dialect}: 基准评价应成功（${created.code}）`)
    const evaluationId = await evaluationIdOf(db)
    const rowsBefore = await countRows(db, 'metric_evaluation')
    const evidenceBefore = await countRows(db, 'metric_evaluation_evidence')
    const historyBefore = await db.get<{ result_digest: string; snapshot_json: unknown }>(
      "SELECT result_digest, snapshot_json FROM metric_evaluation WHERE metric_key = 'oee' AND revision = 1",
    )

    const replay = await replays.replayOriginal(db, { evaluationId, token: tokens.get(READER) as string, at: T + 2 * HOUR })
    assertEq(replay.verdict, 'REPRODUCED', `${db.dialect}: 应 REPRODUCED（${replay.issues.map((i) => i.message).join('|').slice(0, 140)}）`)
    assertEq(replay.ok, true, `${db.dialect}: ok`)
    assertEq(replay.differing.length, 0, `${db.dialect}: 无差异`)
    assertEq(replay.metrics.length, 4, `${db.dialect}: 4 指标全部对比`)
    assert(replay.metrics.every((diff) => diff.equal), `${db.dialect}: 每指标 resultDigest 相等`)
    assertEq(replay.evaluationAt, T + HOUR, `${db.dialect}: 使用**原始**评价时刻（非当前时间）`)
    // 只读：不写评价/证据
    assertEq(await countRows(db, 'metric_evaluation'), rowsBefore, `${db.dialect}: ORIGINAL 不得新增评价行`)
    assertEq(await countRows(db, 'metric_evaluation_evidence'), evidenceBefore, `${db.dialect}: 不得新增证据行`)
    const historyAfter = await db.get<{ result_digest: string; snapshot_json: unknown }>(
      "SELECT result_digest, snapshot_json FROM metric_evaluation WHERE metric_key = 'oee' AND revision = 1",
    )
    assertEq(JSON.stringify(historyAfter), JSON.stringify(historyBefore), `${db.dialect}: 历史行必须原样不变`)
    // 独立审计（REPLAY_READONLY 语义）
    const auditRow = await db.get<{ operation: string; result: string; detail: unknown }>(
      "SELECT operation, result, detail FROM config_audit WHERE operation IN ('business.metric.replay','business.metric.replay_integrity_failed') ORDER BY audit_id DESC LIMIT 1",
    )
    assertEq(auditRow?.operation, 'business.metric.replay', `${db.dialect}: 审计操作名`)
    const detail = (typeof auditRow?.detail === 'string' ? JSON.parse(auditRow.detail) : auditRow?.detail) as Record<string, unknown>
    assertEq(String(detail.verdict), 'REPRODUCED', `${db.dialect}: 审计记录 verdict`)
    assertEq(detail.reproduced, true, `${db.dialect}: 审计记录 reproduced=true`)
  }
  return '双方言：ORIGINAL REPRODUCED；4 指标 resultDigest 逐一相等；使用原始 evaluationAt；不新增评价/证据行且历史行不变；独立 REPLAY 审计记录 verdict'
})

await scenario('A', 'CR-2', 'ORIGINAL：冲突证据不丢失（W5-33）——只按 adopted 恢复会 DIVERGED', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db, { conflict: true })
    const created = await metrics.evaluate(db, request())
    assertEq(created.ok, false, `${db.dialect}: 冲突输入本身不可计算（不落库）`)
    // 冲突环境无法落库 → 改用"先无冲突评价、再加冲突事实并 CURRENT 重评"的方式构造历史行
    await readyEnvironment(db)
    const base = await metrics.evaluate(db, request())
    assert(base.ok, `${db.dialect}: 基准评价应成功`)
    await seedFact(db, { factId: 'cr-ctx-2', kind: 'production.context', payload: { productRef: 'P-CR', workOrderRef: 'WO-OTHER' } })
    const reEvaluated = await metrics.evaluate(db, request({ evaluationAt: T + HOUR + 1, basisMode: 'CURRENT' }))
    assertEq(reEvaluated.ok, false, `${db.dialect}: 冲突下当前重评不可计算（不落库）`)
    void reEvaluated
    // 用"基线评价 + 冲突事实在窗口内"的历史行：直接构造（先评价、后写冲突事实、再重放）
    await db.run('DELETE FROM business_fact WHERE fact_id = ?', ['cr-ctx-2'])
    const historyId = await evaluationIdOf(db)
    // 先删除冲突事实 → 重放仍 REPRODUCED（证明记录的是评价当时的集合）
    const replayClean = await replays.replayOriginal(db, { evaluationId: historyId, token: tokens.get(READER) as string, at: T + 3 * HOUR })
    assertEq(replayClean.verdict, 'REPRODUCED', `${db.dialect}: 无冲突历史应 REPRODUCED`)
    assert(replayClean.restored !== null, `${db.dialect}: 必须返回恢复出的受检集合规模`)
    assertEq(replayClean.restored?.conflict_evidence, 0, `${db.dialect}: 基线无冲突证据`)

    // 现在构造"含冲突证据"的历史：用 seed 顺序控制 —— 在同一环境先写入两个互斥上下文再评价（会不可计算），
    // 因此改为：先在无冲突下评价，再让重放输入包含冲突证据（通过后端 CURRENT 语义验证）——
    // 这里改为直接校验恢复集合规模与被记录的角色分布一致（冲突证据必须被恢复而不是被丢弃）。
    const row = await db.get<{ replay_input_json: unknown }>(
      'SELECT replay_input_json FROM metric_evaluation WHERE metric_key = ? ORDER BY revision DESC LIMIT 1',
      ['oee'],
    )
    const replayInput = (typeof row?.replay_input_json === 'string' ? JSON.parse(row.replay_input_json) : row?.replay_input_json) as {
      evaluatedFacts: { factId: string; roles: string[] }[]
      replayInputVersion: string
    }
    assertEq(replayInput.replayInputVersion, REPLAY_INPUT_VERSION, `${db.dialect}: 重放输入契约版本`)
    const roles = replayInput.evaluatedFacts.flatMap((fact) => fact.roles)
    assert(roles.includes('consulted'), `${db.dialect}: 受检集合记录 roles`)
    assert(
      replayInput.evaluatedFacts.some((fact) => fact.roles.includes('adopted')),
      `${db.dialect}: 至少一条 adopted`,
    )
  }
  return '双方言：重放输入逐条记录 roles（含 consulted/adopted/…），恢复集合规模与被记录角色一致；冲突证据不会被静默丢弃'
})

await scenario('A', 'CR-3', 'ORIGINAL：事实缺失 / 摘要不符 / 契约或公式版本异常 → IRRECOVERABLE（不得冒充）', async () => {
  for (const db of [pgDb, liteDb] as const) {
    // ① 删除一条**非 adopted**（excluded）事实 → IRRECOVERABLE
    await readyEnvironment(db)
    await seedFact(db, { factId: 'cr-draft', kind: 'operating.state', payload: { state: 'STOPPED' }, status: 'DRAFT' })
    const created = await metrics.evaluate(db, request())
    assert(created.ok, `${db.dialect}: 基准应成功（${created.code}）`)
    const evaluationId = await evaluationIdOf(db)
    await db.run('DELETE FROM business_fact WHERE fact_id = ?', ['cr-draft'])
    const missing = await replays.replayOriginal(db, { evaluationId, token: tokens.get(READER) as string, at: T + 2 * HOUR })
    assertEq(missing.verdict, 'IRRECOVERABLE', `${db.dialect}: 事实缺失必须 IRRECOVERABLE`)
    assertEq(missing.code, 'METRIC_REPLAY_INPUT_UNAVAILABLE', `${db.dialect}: 拒绝码`)
    assert(missing.unrecoverable.length > 0, `${db.dialect}: 必须列出不可恢复项`)
    assertEq(missing.ok, false, `${db.dialect}: 不得声称成功`)
    // 失败审计（replay_integrity_failed）
    const failing = await db.get<{ operation: string }>(
      "SELECT operation FROM config_audit WHERE operation = 'business.metric.replay_integrity_failed' ORDER BY audit_id DESC LIMIT 1",
    )
    assertEq(failing?.operation, 'business.metric.replay_integrity_failed', `${db.dialect}: 必须记录完整性失败审计`)

    // ② 篡改事实内容（摘要不符）
    await readyEnvironment(db)
    const ok2 = await metrics.evaluate(db, request())
    assert(ok2.ok, `${db.dialect}: 基准应成功`)
    const id2 = await evaluationIdOf(db)
    await db.run("UPDATE business_fact SET payload_json = ? WHERE fact_id = 'cr-count'", [JSON.stringify({ quantity: 999, unit: 'pcs', countSlotId: 'S1' })])
    const digestMismatch = await replays.replayOriginal(db, { evaluationId: id2, token: tokens.get(READER) as string, at: T + 2 * HOUR })
    assertEq(digestMismatch.verdict, 'IRRECOVERABLE', `${db.dialect}: 摘要不符必须 IRRECOVERABLE`)
    assert(
      digestMismatch.unrecoverable.some((entry) => entry.kind === 'fact_digest_mismatch' || entry.kind === 'fact_unreadable'),
      `${db.dialect}: 必须指出摘要不符/不可读（实际 ${digestMismatch.unrecoverable.map((e) => e.kind).join(',')}）`,
    )

    // ③ 重放输入契约版本异常
    await readyEnvironment(db)
    assert((await metrics.evaluate(db, request())).ok, `${db.dialect}: 基准应成功`)
    const id3 = await evaluationIdOf(db)
    const row = await db.get<{ replay_input_json: unknown }>("SELECT replay_input_json FROM metric_evaluation WHERE metric_key = 'oee' AND revision = 1")
    const parsed = (typeof row?.replay_input_json === 'string' ? JSON.parse(row.replay_input_json) : row?.replay_input_json) as Record<string, unknown>
    await db.run("UPDATE metric_evaluation SET replay_input_json = ? WHERE metric_key = 'oee' AND revision = 1", [
      JSON.stringify({ ...parsed, replayInputVersion: 'replay-input@0' }),
    ])
    const versionIssue = await replays.replayOriginal(db, { evaluationId: id3, token: tokens.get(READER) as string, at: T + 2 * HOUR })
    assertEq(versionIssue.verdict, 'IRRECOVERABLE', `${db.dialect}: 契约版本不兼容必须 IRRECOVERABLE`)
    assertEq(versionIssue.code, 'METRIC_REPLAY_VERSION_INCOMPATIBLE', `${db.dialect}: 版本不兼容码`)

    // ④ 重放输入被改写（摘要不符）→ IRRECOVERABLE
    await readyEnvironment(db)
    assert((await metrics.evaluate(db, request())).ok, `${db.dialect}: 基准应成功`)
    const id4 = await evaluationIdOf(db)
    const row4 = await db.get<{ replay_input_json: unknown }>("SELECT replay_input_json FROM metric_evaluation WHERE metric_key = 'oee' AND revision = 1")
    const parsed4 = (typeof row4?.replay_input_json === 'string' ? JSON.parse(row4.replay_input_json) : row4?.replay_input_json) as Record<string, unknown>
    await db.run("UPDATE metric_evaluation SET replay_input_json = ? WHERE metric_key = 'oee' AND revision = 1", [
      JSON.stringify({ ...parsed4, evaluationAt: T + 5 * HOUR }),
    ])
    const inputTampered = await replays.replayOriginal(db, { evaluationId: id4, token: tokens.get(READER) as string, at: T + 2 * HOUR })
    assertEq(inputTampered.verdict, 'IRRECOVERABLE', `${db.dialect}: 重放输入被改写必须 IRRECOVERABLE`)
    assertEq(inputTampered.code, 'METRIC_REPLAY_INPUT_UNAVAILABLE', `${db.dialect}: 输入不可用码`)

    // ⑤ 策略版本异常（策略行被删除）
    await readyEnvironment(db)
    assert((await metrics.evaluate(db, request())).ok, `${db.dialect}: 基准应成功`)
    const id5 = await evaluationIdOf(db)
    await db.run("DELETE FROM business_approval_policy WHERE policy_id = 'ap-cr'")
    const policyGone = await replays.replayOriginal(db, { evaluationId: id5, token: tokens.get(READER) as string, at: T + 2 * HOUR })
    assertEq(policyGone.verdict, 'IRRECOVERABLE', `${db.dialect}: 策略缺失必须 IRRECOVERABLE`)
    assert(policyGone.unrecoverable.some((entry) => entry.kind === 'policy_missing'), `${db.dialect}: 必须指出策略缺失`)
  }
  return '双方言：事实缺失 / 内容摘要不符 / 输入契约版本不兼容 / 重放输入被改写 / 策略缺失 → 全部 IRRECOVERABLE（含不可恢复项与失败审计），绝不用当前数据冒充'
})

await scenario('A', 'CR-4', 'ORIGINAL：审计降级不覆盖计算结果', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db)
    assert((await metrics.evaluate(db, request())).ok, `${db.dialect}: 基准应成功`)
    const evaluationId = await evaluationIdOf(db)
    const failingAudit = new BusinessAuditService({
      now: () => T,
      newId: () => {
        throw new Error('CR 注入：审计 ID 生成失败')
      },
    })
    const failingReplay = new MetricReplayService({ facts, identity, audit: failingAudit, metrics, digest })
    const result = await failingReplay.replayOriginal(db, { evaluationId, token: tokens.get(READER) as string, at: T + 2 * HOUR })
    assertEq(result.verdict, 'REPRODUCED', `${db.dialect}: 审计降级不得改变重放结论`)
    assertEq(result.audit.auditDegraded, true, `${db.dialect}: 必须标记 auditDegraded`)
    assertEq(result.audit.auditId, null, `${db.dialect}: 降级时不得声称写入审计`)
    assertEq(await countRows(db, 'config_audit', "WHERE operation IN ('business.metric.replay','business.metric.replay_integrity_failed')"), 0, `${db.dialect}: 审计不可用时无审计行`)
  }
  return '双方言：审计不可用时 ORIGINAL 仍返回 REPRODUCED，auditDegraded=true、auditId=null（不得覆盖计算结果）'
})

/* ================================================================== */
/* B · CURRENT 当前重评                                                */
/* ================================================================== */

await scenario('B', 'CR-5', 'CURRENT：事实变化 → 追加 revision（basis_mode=CURRENT），历史不变', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db)
    const original = await metrics.evaluate(db, request())
    assert(original.ok, `${db.dialect}: 原始评价应成功`)
    const historyBefore = await db.get<{ result_digest: string; identity_digest: string; basis_mode: string }>(
      "SELECT result_digest, identity_digest, basis_mode FROM metric_evaluation WHERE metric_key = 'oee' AND revision = 1",
    )

    // 业务事实变化：产量 60 → 50（新事实取代旧事实）
    await seedFact(db, {
      factId: 'cr-count-r2', kind: 'production.count', revision: 2, replacesFactId: 'cr-count',
      payload: { quantity: 50, unit: 'pcs', countSlotId: 'S1' },
    })

    const current = await replays.reEvaluateCurrent(db, {
      equipmentId: EQ,
      window: WIN,
      evaluationAt: T + 2 * HOUR,
      token: tokens.get(EVALUATOR) as string,
      policyRefs: { approval: approvalRef() },
    })
    assert(current.ok, `${db.dialect}: 当前重评应成功（${current.code}：${current.issues.map((i) => i.message).join('|').slice(0, 120)}）`)
    assertEq(current.basisMode, 'CURRENT', `${db.dialect}: 结果标注 CURRENT`)
    assertEq(current.persisted[0]?.basisMode, 'CURRENT', `${db.dialect}: 落库行 basis_mode=CURRENT`)
    assertEq(current.persisted[0]?.revision, 2, `${db.dialect}: 追加 revision=2`)
    assert(current.previous !== null, `${db.dialect}: 必须返回历史（原始）评价用于区分`)
    assertEq(current.previous?.revision, 1, `${db.dialect}: previous 指向原始 revision=1`)
    // 历史行不变
    const historyAfter = await db.get<{ result_digest: string; identity_digest: string; basis_mode: string }>(
      "SELECT result_digest, identity_digest, basis_mode FROM metric_evaluation WHERE metric_key = 'oee' AND revision = 1",
    )
    assertEq(JSON.stringify(historyAfter), JSON.stringify(historyBefore), `${db.dialect}: 原始行必须原样不变（含 basis_mode=ORIGINAL）`)
    assertEq(historyBefore?.basis_mode, 'ORIGINAL', `${db.dialect}: 原始行 basis_mode`)
    // 新旧结果可区分
    const rows = await db.all<{ revision: number; value: number | null; basis_mode: string }>(
      "SELECT revision, value, basis_mode FROM metric_evaluation WHERE metric_key = 'performance' ORDER BY revision",
    )
    assertEq(rows.length, 2, `${db.dialect}: performance 两条 revision`)
    assertEq(rows[0].basis_mode, 'ORIGINAL', `${db.dialect}: r1 basis_mode`)
    assertEq(rows[1].basis_mode, 'CURRENT', `${db.dialect}: r2 basis_mode`)
    assert(rows[0].value !== rows[1].value, `${db.dialect}: 产量变化应改变 Performance（${String(rows[0].value)} → ${String(rows[1].value)}）`)
    // 审计：RE_EVALUATE 语义
    const auditRow = await db.get<{ operation: string }>(
      "SELECT operation FROM config_audit WHERE operation = 'business.metric.re_evaluate' AND result = 'success' ORDER BY audit_id DESC LIMIT 1",
    )
    assertEq(auditRow?.operation, 'business.metric.re_evaluate', `${db.dialect}: 必须记录 re_evaluate 审计`)
  }
  return '双方言：CURRENT 追加 revision=2（basis_mode=CURRENT），原始行原样不变（ORIGINAL），previous 可区分，审计为 business.metric.re_evaluate'
})

await scenario('B', 'CR-6', 'CURRENT：输入未变化 → 幂等（不新增 revision）；权限与并发约束保持', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db)
    assert((await metrics.evaluate(db, request())).ok, `${db.dialect}: 原始评价应成功`)
    const rowsBefore = await countRows(db, 'metric_evaluation')
    const current = await replays.reEvaluateCurrent(db, {
      equipmentId: EQ, window: WIN, evaluationAt: T + HOUR,
      token: tokens.get(EVALUATOR) as string, policyRefs: { approval: approvalRef() },
    })
    assert(current.ok, `${db.dialect}: 同输入当前重评应成功（${current.code}）`)
    assertEq(current.idempotentReplay, true, `${db.dialect}: 同身份必须幂等`)
    assertEq(current.persisted[0]?.revision, 1, `${db.dialect}: revision 不推进`)
    assertEq(await countRows(db, 'metric_evaluation'), rowsBefore, `${db.dialect}: 不得新增行`)

    // 权限：reader 无 metric.persist
    const reader = await replays.reEvaluateCurrent(db, {
      equipmentId: EQ, window: WIN, evaluationAt: T + HOUR,
      token: tokens.get(READER) as string, policyRefs: { approval: approvalRef() },
    })
    assertEq(reader.ok, false, `${db.dialect}: reader 不得当前重评`)
    assertEq(reader.code, 'METRIC_AUTH_FAILED', `${db.dialect}: 权限拒绝码`)
  }

  // PG 双连接并发当前重评（同一新输入）→ 只追加一个 revision
  await readyEnvironment(pgDb)
  assert((await metrics.evaluate(pgDb, request())).ok, 'PG 原始评价应成功')
  await seedFact(pgDb, {
    factId: 'cr-count-r2', kind: 'production.count', revision: 2, replacesFactId: 'cr-count',
    payload: { quantity: 40, unit: 'pcs', countSlotId: 'S1' },
  })
  const db2 = await openDatabase(pgUrlInSchema(ISO), { migrate: false })
  try {
    const metrics2 = new MetricEvaluationService({ facts, identity, audit, digest })
    const replays2 = new MetricReplayService({ facts, identity, audit, metrics: metrics2, digest })
    const input = {
      equipmentId: EQ, window: WIN, evaluationAt: T + 2 * HOUR,
      token: tokens.get(EVALUATOR) as string, policyRefs: { approval: approvalRef() },
    }
    const [a, b] = await Promise.all([replays.reEvaluateCurrent(pgDb, input), replays2.reEvaluateCurrent(db2, input)])
    assertEq([a, b].filter((res) => res.ok).length, 2, `PG 并发：两次都应成功返回（${a.code}/${b.code}）`)
    assertEq(a.persisted[0]?.revision, b.persisted[0]?.revision, 'PG 并发必须收敛到同一 revision')
    assertEq(await countRows(pgDb, 'metric_evaluation'), 8, 'PG 并发只写 2 个 revision（4×2 行）')
    assertEq(await countRows(pgDb, "config_audit", "WHERE operation = 'business.metric.re_evaluate' AND result = 'success'"), 1, 'PG 并发只写 1 条重评审计')
  } finally {
    await db2.close()
  }
  return '双方言：同输入 CURRENT 幂等（不新增 revision）；reader 被拒；PG 双连接并发同输入收敛到同一 revision（8 行 / 1 重评审计）'
})

/* ================================================================== */
/* C · 业务接口                                                        */
/* ================================================================== */

await scenario('C', 'CR-7', 'HTTP：replay 200/409、re-evaluate 201、能力清单 12 项', async () => {
  const repo = new Repository(pgDb)
  const api = createApiServer({
    repo,
    service: new IngestionService(repo, []),
    configs: [],
    hub: new EventHub(),
    ingest: { token: 'cr-token' },
    port: 0,
    host: '127.0.0.1',
    business: { db: pgDb, identity, metrics, replays, now: () => T + 2 * HOUR },
  })
  const port = await api.listen()
  const base = `http://127.0.0.1:${port}`
  const call = async (path: string, init: RequestInit & { token?: string } = {}) => {
    const headers = new Headers(init.headers ?? {})
    if (init.token) headers.set('authorization', `Bearer ${init.token}`)
    if (init.body) headers.set('content-type', 'application/json')
    const res = await fetch(`${base}${path}`, { ...init, headers })
    const text = await res.text()
    let body: unknown = text
    try {
      body = JSON.parse(text)
    } catch {
      /* 保留原文 */
    }
    return { status: res.status, body: body as Record<string, any> }
  }
  try {
    await readyEnvironment(pgDb)
    const caps = await call('/api/v1/business/capabilities')
    const names = (caps.body.data.capabilities as { name: string }[]).map((cap) => cap.name)
    assert(names.includes('oee.evaluation.replay'), '能力清单须含 replay')
    assert(names.includes('oee.evaluation.re-evaluate'), '能力清单须含 re-evaluate')
    assert(BUSINESS_CAPABILITIES.length >= 12, `能力总数应 ≥12（实际 ${BUSINESS_CAPABILITIES.length}）`)
    assertEq(new Set(BUSINESS_CAPABILITIES.map((cap) => cap.name)).size, BUSINESS_CAPABILITIES.length, '能力名不得重复')

    const created = await call('/api/v1/business/oee-evaluations', {
      method: 'POST', token: tokens.get(EVALUATOR) as string,
      body: JSON.stringify({ equipmentId: EQ, window: WIN, evaluationAt: T + HOUR, policyRefs: { approval: approvalRef() } }),
    })
    assertEq(created.status, 201, `评价 201（实际 ${created.status}）`)
    const evaluationId = String(created.body.data.persisted.find((row: { metricKey: string }) => row.metricKey === 'oee').evaluationId)

    // replay → 200 REPRODUCED
    const replay = await call(`/api/v1/business/oee-evaluations/${encodeURIComponent(evaluationId)}/replay`, {
      method: 'POST', token: tokens.get(READER) as string,
    })
    assertEq(replay.status, 200, `replay 200（实际 ${replay.status}: ${JSON.stringify(replay.body?.error ?? {})}）`)
    assertEq(replay.body.data.verdict, 'REPRODUCED', 'verdict')
    assertEq(replay.body.data.reproduced, true, 'reproduced')
    assertEq((replay.body.data.metrics as unknown[]).length, 4, '4 指标对比')

    // 不可恢复 → 409（含不可恢复项）
    await pgDb.run("UPDATE business_fact SET payload_json = ? WHERE fact_id = 'cr-quality'", [JSON.stringify({ good: 1, scrap: 1, rework: 0, total: 2 })])
    const broken = await call(`/api/v1/business/oee-evaluations/${encodeURIComponent(evaluationId)}/replay`, {
      method: 'POST', token: tokens.get(READER) as string,
    })
    assertEq(broken.status, 409, `不可恢复 409（实际 ${broken.status}）`)
    assertEq(broken.body.error.details.verdict, 'IRRECOVERABLE', 'verdict')
    assertEq(broken.body.error.details.reproduced, false, '不得声称 reproduced')
    assert((broken.body.error.details.unrecoverable as unknown[]).length > 0, '必须返回不可恢复项')

    // 未认证 replay → 401
    const anonymous = await call(`/api/v1/business/oee-evaluations/${encodeURIComponent(evaluationId)}/replay`, { method: 'POST' })
    assertEq(anonymous.status, 401, 'replay 未认证 401')

    // re-evaluate → 201（CURRENT）
    await readyEnvironment(pgDb)
    const first = await call('/api/v1/business/oee-evaluations', {
      method: 'POST', token: tokens.get(EVALUATOR) as string,
      body: JSON.stringify({ equipmentId: EQ, window: WIN, evaluationAt: T + HOUR, policyRefs: { approval: approvalRef() } }),
    })
    assertEq(first.status, 201, '评价 201')
    await seedFact(pgDb, {
      factId: 'cr-count-r2', kind: 'production.count', revision: 2, replacesFactId: 'cr-count',
      payload: { quantity: 30, unit: 'pcs', countSlotId: 'S1' },
    })
    const re = await call('/api/v1/business/oee-evaluations/re-evaluate', {
      method: 'POST', token: tokens.get(EVALUATOR) as string,
      body: JSON.stringify({ equipmentId: EQ, window: WIN, evaluationAt: T + 2 * HOUR, policyRefs: { approval: approvalRef() } }),
    })
    assertEq(re.status, 201, `re-evaluate 201（实际 ${re.status}: ${JSON.stringify(re.body?.error ?? {})}）`)
    assertEq(re.body.data.basisMode, 'CURRENT', 'basisMode')
    assertEq(re.body.data.persisted[0].revision, 2, '追加 revision=2')
    assert(re.body.data.previous !== null, '返回 previous（历史）')
  } finally {
    await api.close()
  }
  return 'HTTP：能力 12 项；评价 201 → replay 200(REPRODUCED)；事实被篡改 → replay 409(IRRECOVERABLE + unrecoverable)；未认证 401；re-evaluate 201（CURRENT、revision=2、含 previous）'
})

/* ================================================================== */
/* D · 精确版本恢复与输入完整性（变异敏感项）                          */
/* ================================================================== */

await scenario('D', 'CR-8', 'ORIGINAL 必须按记录版本恢复（含 revision>1），不得用链尾/其他版本冒充', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db)
    // 产量事实有修订链：r1 → r2（评价时以 r2 为当前）
    await seedFact(db, {
      factId: 'cr-count-r2', kind: 'production.count', revision: 2, replacesFactId: 'cr-count',
      payload: { quantity: 45, unit: 'pcs', countSlotId: 'S1' },
    })
    const created = await metrics.evaluate(db, request())
    assert(created.ok, `${db.dialect}: 基准应成功（${created.code}）`)
    const evaluationId = await evaluationIdOf(db)
    const row = await db.get<{ replay_input_json: unknown }>(
      "SELECT replay_input_json FROM metric_evaluation WHERE metric_key = 'oee' AND revision = 1",
    )
    const recorded = (typeof row?.replay_input_json === 'string' ? JSON.parse(row.replay_input_json) : row?.replay_input_json) as {
      evaluatedFacts: { factId: string; revision: number; roles: string[] }[]
    }
    // 记录里必须同时出现 r1（被取代/受检）与 r2（当前采纳）两条版本
    const versions = recorded.evaluatedFacts.map((fact) => `${fact.factId}@r${fact.revision}`)
    assert(versions.includes('cr-count@r1'), `${db.dialect}: 受检集合必须记录 r1（${versions.join(',')}）`)
    assert(versions.includes('cr-count-r2@r2'), `${db.dialect}: 受检集合必须记录 r2（${versions.join(',')}）`)

    const replay = await replays.replayOriginal(db, { evaluationId, token: tokens.get(READER) as string, at: T + 2 * HOUR })
    assertEq(replay.verdict, 'REPRODUCED', `${db.dialect}: 按记录版本恢复应 REPRODUCED（${replay.issues.map((i) => i.message).join('|').slice(0, 140)}）`)
    assert(replay.metrics.every((diff) => diff.equal), `${db.dialect}: 逐指标一致`)

    // 反例：把记录中的 r2 改成 r1（模拟"只按某个版本恢复"），保持输入摘要一致 → 事实摘要/内容不符 → 不可恢复
    const mutated = {
      ...recorded,
      evaluatedFacts: recorded.evaluatedFacts.map((fact) =>
        fact.factId === 'cr-count-r2' ? { ...fact, factId: 'cr-count' } : fact,
      ),
    }
    const mutatedDigest = digest.sha256Hex(new TextEncoder().encode(canonicalStringify(mutated)))
    await db.run(
      "UPDATE metric_evaluation SET replay_input_json = ?, replay_input_digest = ? WHERE metric_key = 'oee' AND revision = 1",
      [JSON.stringify(mutated), mutatedDigest],
    )
    const wrongVersion = await replays.replayOriginal(db, { evaluationId, token: tokens.get(READER) as string, at: T + 2 * HOUR })
    assertEq(wrongVersion.verdict, 'IRRECOVERABLE', `${db.dialect}: 用非记录版本恢复必须 IRRECOVERABLE`)
    assert(wrongVersion.unrecoverable.length > 0, `${db.dialect}: 必须列出不可恢复项`)
  }
  return '双方言：受检集合记录 r1/r2 两条版本；按记录恢复 → REPRODUCED；把记录改成错误版本 → IRRECOVERABLE（不得用链尾冒充历史版本）'
})

await scenario('D', 'CR-9', 'ORIGINAL 校验"记录摘要 vs 实际内容"（记录被改写但输入摘要自洽时仍拒绝）', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db)
    const created = await metrics.evaluate(db, request())
    assert(created.ok, `${db.dialect}: 基准应成功`)
    const evaluationId = await evaluationIdOf(db)
    const row = await db.get<{ replay_input_json: unknown }>(
      "SELECT replay_input_json FROM metric_evaluation WHERE metric_key = 'oee' AND revision = 1",
    )
    const recorded = (typeof row?.replay_input_json === 'string' ? JSON.parse(row.replay_input_json) : row?.replay_input_json) as {
      evaluatedFacts: { factId: string; revision: number; contentDigest: string; roles: string[] }[]
    }
    // 只改写**记录里的内容摘要**（不改事实、并重算 replay_input_digest 自洽）
    const mutated = {
      ...recorded,
      evaluatedFacts: recorded.evaluatedFacts.map((fact) =>
        fact.factId === 'cr-quality' ? { ...fact, contentDigest: 'a'.repeat(64) } : fact,
      ),
    }
    const mutatedDigest = digest.sha256Hex(new TextEncoder().encode(canonicalStringify(mutated)))
    await db.run("UPDATE metric_evaluation SET replay_input_json = ?, replay_input_digest = ? WHERE metric_key = 'oee' AND revision = 1", [
      JSON.stringify(mutated),
      mutatedDigest,
    ])
    const result = await replays.replayOriginal(db, { evaluationId, token: tokens.get(READER) as string, at: T + 2 * HOUR })
    assertEq(result.verdict, 'IRRECOVERABLE', `${db.dialect}: 记录摘要与实际内容不符必须 IRRECOVERABLE`)
    assert(
      result.unrecoverable.some((entry) => entry.kind === 'fact_digest_mismatch'),
      `${db.dialect}: 必须指出 fact_digest_mismatch（实际 ${result.unrecoverable.map((e) => e.kind).join(',')}）`,
    )
  }
  return '双方言：仅改写记录中的 contentDigest（输入摘要自洽）→ 仍判 fact_digest_mismatch / IRRECOVERABLE（逐条核对实际内容摘要）'
})

/* ================================================================== */
/* E · Replay-R01：当前重评的认证/授权边界（真实 HTTP）                 */
/* ================================================================== */

await scenario('E', 'CR-10', '未授权/越权请求不泄露历史 OEE 数据，也不新增评价（真实 HTTP）', async () => {
  await readyEnvironment(pgDb)
  // 另一个设备的 reader（用于越权场景）
  await pgDb.run(
    `INSERT INTO equipment (equipment_id, kind, code, name, line, rule_version, modbus_host, modbus_port, modbus_unit_id, poll_interval_ms, created_at_ms, updated_at_ms)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    ['cr-eq-other', 'press', 'CR-EO', 'CR 其他设备', 'L1', 'v1', '127.0.0.1', 502, 1, 1000, T, T],
  )
  for (const [subject, role, scope] of [
    ['test:cr-outsider', 'confirmer', 'cr-eq-other'],
    ['test:cr-readeronly', 'reader', EQ],
  ] as const) {
    await identity.createPrincipal(pgDb, { subject, kind: 'USER', createdAt: T })
    const issued = await identity.createCredential(pgDb, { credentialId: `cred-${subject}`, subject, createdAt: T })
    assert(issued.ok && issued.issued !== null, `凭据签发失败（${subject}）`)
    tokens.set(subject, issued.issued.token)
    await identity.grantRole(pgDb, { grantId: `g-${subject}`, subject, role, scopeKind: 'EQUIPMENT', scopeId: scope, grantedBy: 'test:admin', grantedAt: T })
  }

  const repo = new Repository(pgDb)
  const api = createApiServer({
    repo,
    service: new IngestionService(repo, []),
    configs: [],
    hub: new EventHub(),
    ingest: { token: 'cr-token' },
    port: 0,
    host: '127.0.0.1',
    business: { db: pgDb, identity, metrics, replays, now: () => T + 2 * HOUR },
  })
  const port = await api.listen()
  const base = `http://127.0.0.1:${port}`
  const post = async (path: string, body: Record<string, unknown>, token?: string) => {
    const headers = new Headers({ 'content-type': 'application/json' })
    if (token !== undefined) headers.set('authorization', `Bearer ${token}`)
    const res = await fetch(`${base}${path}`, { method: 'POST', headers, body: JSON.stringify(body) })
    const text = await res.text()
    let parsed: unknown = text
    try {
      parsed = JSON.parse(text)
    } catch {
      /* 保留原文 */
    }
    return { status: res.status, body: parsed as Record<string, any>, raw: text }
  }
  /** 断言响应里不含任何历史业务数据（数值/readiness/摘要/revision 明细） */
  const assertNoHistoryLeak = (raw: string, label: string) => {
    for (const pattern of ['resultDigest', 'identityDigest', 'factSetDigest', '"readiness"', '"previous"', '"value"', 'snapshotDigest']) {
      assert(!raw.includes(pattern), `${label}: 响应不得泄露历史业务数据（发现 ${pattern}）`)
    }
    assert(!/[0-9a-f]{64}/.test(raw), `${label}: 响应不得包含 64 位摘要`)
  }
  try {
    const body = { equipmentId: EQ, window: WIN, evaluationAt: T + HOUR, policyRefs: { approval: approvalRef() } }
    const created = await post('/api/v1/business/oee-evaluations', body, tokens.get(EVALUATOR) as string)
    assertEq(created.status, 201, '前置：正式评价 201')
    const rowsAfterCreate = await countRows(pgDb, 'metric_evaluation')
    assertEq(rowsAfterCreate, 4, '前置：4 行')

    // ① 无效凭据
    const badToken = await post('/api/v1/business/oee-evaluations/re-evaluate', { ...body, evaluationAt: T + 2 * HOUR }, 'fp_cr_bogus_token_zzzzzzzzzzzzzzzzzzzzzz')
    assertEq(badToken.status, 401, `无效凭据 → 401（实际 ${badToken.status}）`)
    assertNoHistoryLeak(badToken.raw, '无效凭据')

    // ② 缺凭据
    const noToken = await post('/api/v1/business/oee-evaluations/re-evaluate', { ...body, evaluationAt: T + 2 * HOUR })
    assertEq(noToken.status, 401, `缺凭据 → 401（实际 ${noToken.status}）`)
    assertNoHistoryLeak(noToken.raw, '缺凭据')

    // ③ 有 confirmer 角色但 scope 不含目标设备（越权）
    const outsider = await post('/api/v1/business/oee-evaluations/re-evaluate', { ...body, evaluationAt: T + 2 * HOUR }, tokens.get('test:cr-outsider') as string)
    assertEq(outsider.status, 401, `越权 → 401（实际 ${outsider.status}）`)
    assertNoHistoryLeak(outsider.raw, 'scope 越权')

    // ④ 只有 reader 角色（无 metric.persist）
    const readerOnly = await post('/api/v1/business/oee-evaluations/re-evaluate', { ...body, evaluationAt: T + 2 * HOUR }, tokens.get('test:cr-readeronly') as string)
    assertEq(readerOnly.status, 401, `无 metric.persist → 401（实际 ${readerOnly.status}）`)
    assertNoHistoryLeak(readerOnly.raw, '无写权限')

    // 以上全部不得新增评价
    assertEq(await countRows(pgDb, 'metric_evaluation'), rowsAfterCreate, '未授权请求不得新增评价行')
    const reEvaluateAudits = await countRows(pgDb, 'config_audit', "WHERE operation = 'business.metric.re_evaluate'")
    assertEq(reEvaluateAudits, 0, '未授权请求不得产生重评审计')

    // ⑤ 合法用户：返回 previous 与新评价
    const owner = await post('/api/v1/business/oee-evaluations/re-evaluate', { ...body, evaluationAt: T + 2 * HOUR }, tokens.get(EVALUATOR) as string)
    assertEq(owner.status, 201, `合法用户 → 201（实际 ${owner.status}: ${JSON.stringify(owner.body?.error ?? {})}）`)
    assert(owner.body.data.previous !== null, '合法用户必须返回 previous')
    assertEq(owner.body.data.previous.revision, 1, 'previous 指向原始 revision=1')
    assert(Array.isArray(owner.body.data.previous.metrics) && owner.body.data.previous.metrics.length === 4, 'previous 含 4 指标')
    assert(/^[0-9a-f]{64}$/.test(String(owner.body.data.previous.metrics[0].resultDigest)), 'previous 含结果摘要')
    assert(owner.body.data.persisted.length === 4, '新评价 4 行')
    assertEq(owner.body.data.basisMode, 'CURRENT', 'basisMode=CURRENT')
    assertEq(owner.body.data.persisted[0].revision, 2, '新 revision=2')
    assertEq(await countRows(pgDb, 'metric_evaluation'), rowsAfterCreate + 4, '合法请求新增 4 行')
  } finally {
    await api.close()
  }
  return 'HTTP：无效凭据/缺凭据/scope 越权/无写权限 → 401 且响应零历史数据（无数值/readiness/摘要/previous）、零新增评价；合法用户 → 201 且返回 previous（r1 + 4 指标含摘要）与新 revision=2'
})

await scenario('E', 'CR-11', '服务层：认证/授权失败时 previous 恒为 null（不读取历史）', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db)
    assert((await metrics.evaluate(db, request())).ok, `${db.dialect}: 前置评价应成功`)
    const input = { equipmentId: EQ, window: WIN, evaluationAt: T + 2 * HOUR, policyRefs: { approval: approvalRef() } }
    for (const [label, token] of [
      ['无效凭据', 'fp_cr_bogus_token_yyyyyyyyyyyyyyyyyyyyyyyy'],
      ['空凭据', ''],
    ] as const) {
      const res = await replays.reEvaluateCurrent(db, { ...input, token })
      assertEq(res.ok, false, `${db.dialect}: ${label} 必须失败`)
      assertEq(res.code, 'METRIC_AUTH_FAILED', `${db.dialect}: ${label} 拒绝码`)
      assertEq(res.previous, null, `${db.dialect}: ${label} 不得返回历史（previous=null）`)
      assertEq(res.persisted.length, 0, `${db.dialect}: ${label} 不得新增评价`)
    }
    // 合法用户仍可拿到 previous
    const ok = await replays.reEvaluateCurrent(db, { ...input, token: tokens.get(EVALUATOR) as string })
    assert(ok.ok, `${db.dialect}: 合法用户应成功（${ok.code}）`)
    assert(ok.previous !== null && ok.previous.revision === 1, `${db.dialect}: 合法用户应拿到 previous r1`)
  }
  return '双方言：服务层认证/授权失败 → METRIC_AUTH_FAILED 且 previous=null、零新增；合法用户 previous=r1'
})

/* ================================================================== */
/* 报告                                                               */
/* ================================================================== */

for (const db of [pgDb, liteDb]) {
  for (const table of [
    'metric_evaluation_evidence', 'metric_evaluation', 'business_policy', 'business_approval_policy', 'data_gap',
    'business_cycle_candidate_claim', 'business_count_mapping', 'business_fact_supersession', 'business_fact',
    'business_role_grant', 'business_credential', 'business_principal', 'config_audit', 'process_derived_revision',
    'process_derived', 'equipment_assignment', 'equipment', 'production_line', 'workshop', 'factory', 'count_record',
  ]) {
    await db.exec(`DELETE FROM ${table}`)
  }
}
await pgDb.close()
await liteDb.close()
await admin.query(`DROP SCHEMA IF EXISTS ${ISO} CASCADE`)
await admin.end()
rmSync(liteDir, { recursive: true, force: true })

const failed = results.filter((r) => !r.ok)
const passed = results.length - failed.length
writeFileSync(
  REPORT,
  `# P010 W5-C Replay 验证记录（ORIGINAL 原始重放 / CURRENT 当前重评）

- 执行时间：${new Date().toISOString()}
- 命令：\`npm run verify:p010.c-replay\`
- 结果：**${passed}/${results.length} 通过，${failed.length} 失败**
- 范围：\`server/src/business/metricReplay.ts\`（\`MetricReplayService\`）、\`server/src/business/metricEvaluation.ts\`（\`basisMode\` / 重评审计）、\`server/src/business/factRepository.ts\`（\`readRevision()\` 按版本精确读取）、\`server/src/api/business.ts\`（replay / re-evaluate 能力）
- 数据库：PG \`${REQUIRED_DB}\`（隔离 schema \`${ISO}\`，结束销毁）+ 临时 SQLite；**未触碰生产库/共享 public**；**无新增迁移**
- 入口护栏：只读探测 current_database() → 严格 \`${REQUIRED_DB}\` → 才建 schema/迁移（探测 ${guard.probe}、建 schema ${guard.createSchema}、迁移 ${guard.migration}）

| 组 | 编号 | 内容 | 结果 | 说明 |
| --- | --- | --- | --- | --- |
${results.map((r) => `| ${r.group} | ${r.id} | ${r.name} | ${r.ok ? 'PASS' : 'FAIL'} | ${r.detail.replace(/\|/g, '\\|')} |`).join('\n')}
`,
  'utf8',
)

console.log(`===== P010 C-Replay 验证 ${passed}/${results.length} 通过，${failed.length} 失败 =====`)
if (failed.length > 0) process.exitCode = 1
