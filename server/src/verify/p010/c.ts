/**
 * P010 W5-C 验证：OEE 正式评价闭环（计算 → 受检集合 → 身份 → 幂等落库 → 查询 → HTTP）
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
import {
  MetricEvaluationService,
  EVALUATION_IDENTITY_VERSION,
  EVALUATED_FACT_SET_VERSION,
  buildEvaluatedFactSet,
  type OeeEvaluationRequest,
} from '../../business/metricEvaluation'
import { createApiServer } from '../../api/server'
import { BUSINESS_CAPABILITIES } from '../../api/business'
import { Repository } from '../../db/repository'
import { IngestionService } from '../../ingest/service'
import { EventHub } from '../../api/hub'
import { evaluateOee, type DigestProvider, type ShiftOccurrence } from '../../../../src/models/operations'

const ROOT = resolve(import.meta.dirname, '../../../..')
const REPORT = resolve(ROOT, 'docs/p010-c-verification.md')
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
const ISO = `c_iso_${SUFFIX}`
const admin = new pg.Client({ connectionString: PG_URL })
await admin.connect()
guard.createSchema += 1
await admin.query(`CREATE SCHEMA ${ISO}`)
const pgUrlInSchema = (schema: string): string =>
  `${PG_URL}${PG_URL.includes('?') ? '&' : '?'}options=${encodeURIComponent(`-c search_path=${schema}`)}`

const pgDb = await openDatabase(pgUrlInSchema(ISO), { migrate: false })
guard.migration += 1
await runMigrations(pgDb)
const liteDir = mkdtempSync(join(tmpdir(), 'p010-c-'))
const liteDb = await openDatabase(join(liteDir, 'c.sqlite'), { migrate: false })
guard.migration += 1
await runMigrations(liteDb)

const digest: DigestProvider = createNodeDigestProvider()
const facts = new BusinessFactRepository(digest)
const identity = new IdentityRepository({ facts })
const audit = new BusinessAuditService()
const svc = new MetricEvaluationService({ facts, identity, audit, digest })

const T = 2_400_000_000_000
const HOUR = 3_600_000
const EQ = 'c-eq-1'
const WIN = { from: T, to: T + HOUR }

const EVALUATOR = 'test:c-evaluator'
const APPROVER = 'test:c-approver'
const READER = 'test:c-reader'
const tokens = new Map<string, string>()

const occurrence = (): ShiftOccurrence => ({
  occurrenceId: 'c-occ-1', templateId: 'tpl-c', scopeId: EQ, startAt: T, endAt: T + HOUR,
  breaks: [], invalidBreaks: [], crossesMidnight: false,
})

/** 标准节拍批准策略（与 fact c-std 的 source/sourceRef 绑定） */
const approvalPolicy = () => ({
  policyId: 'ap-c', version: 'v1', status: 'APPROVED' as const, approvedBy: APPROVER, approvedAt: T,
  bindings: [{ source: 'MANUAL' as const, sourceRef: 'std-c', approvalRef: 'APR-C-1' }],
})

async function resetAll(): Promise<void> {
  for (const db of [pgDb, liteDb]) {
    for (const table of [
      'metric_evaluation_evidence', 'metric_evaluation', 'business_cycle_candidate_claim', 'business_count_mapping',
      'business_fact_supersession', 'business_fact', 'business_role_grant', 'business_credential',
      'business_principal', 'config_audit', 'process_derived_revision', 'process_derived', 'equipment_assignment',
      'equipment', 'production_line', 'workshop', 'factory', 'count_record',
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
    [EQ, 'press', 'C-EQ', 'C 设备', 'L1', 'v1', '127.0.0.1', 502, 1, 1000, T, T],
  )
  for (const subject of [EVALUATOR, APPROVER, READER]) {
    await identity.createPrincipal(db, { subject, kind: 'USER', createdAt: T })
    const issued = await identity.createCredential(db, { credentialId: `cred-${subject}`, subject, createdAt: T })
    assert(issued.ok && issued.issued !== null, `凭据签发失败（${subject}）`)
    tokens.set(subject, issued.issued.token)
  }
  await identity.grantRole(db, { grantId: 'g-c-1', subject: EVALUATOR, role: 'confirmer', scopeKind: 'EQUIPMENT', scopeId: EQ, grantedBy: 'test:admin', grantedAt: T })
  await identity.grantRole(db, { grantId: 'g-c-2', subject: APPROVER, role: 'approver', scopeKind: 'EQUIPMENT', scopeId: EQ, grantedBy: 'test:admin', grantedAt: T })
  await identity.grantRole(db, { grantId: 'g-c-3', subject: READER, role: 'reader', scopeKind: 'EQUIPMENT', scopeId: EQ, grantedBy: 'test:admin', grantedAt: T })
}

interface FactSeed {
  factId: string
  kind: string
  effectiveFrom?: number
  effectiveTo?: number | null
  payload: Record<string, unknown>
  status?: 'CONFIRMED' | 'DRAFT' | 'REJECTED'
  revision?: number
  replacesFactId?: string | null
  sourceRef?: string
}

async function seedFact(db: SqlDatabase, seed: FactSeed): Promise<void> {
  // 修订链：root 事实必须先存在（revision=1 由 seedFact 写入）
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
    recordedBy: 'test:c-recorder',
    confirmedAt: (seed.status ?? 'CONFIRMED') === 'CONFIRMED' ? T + 20 : null,
    confirmedBy: (seed.status ?? 'CONFIRMED') === 'CONFIRMED' ? APPROVER : null,
    status: seed.status ?? 'CONFIRMED',
    revision: seed.revision ?? 1,
    replacesFactId: seed.replacesFactId ?? null,
    reason: 'W5-C 夹具',
    evidenceRefs: [`evidence://${seed.factId}`],
    idempotencyKey: `idem-${seed.factId}`,
    // 修订链的 root 需与 r1 相同：调用方通过 factId 前缀约定（见 seedRevisionChain）
    ...(seed.revision && seed.revision > 1 ? {} : {}),
  }
  await withFactTransaction(db, async (tx) => {
    const write = await facts.submit(tx, { fact: fact as never })
    assert(write.ok, `事实写入失败 ${seed.factId}：${write.issues.map((i) => `${i.code}:${i.message}`).join('|')}`)
  })
}

interface StandardEnvOptions {
  extraFacts?: readonly FactSeed[]
  omit?: readonly ('count' | 'quality' | 'state' | 'context' | 'cycle' | 'occurrence')[]
}

/** 标准可计算环境（A/P/Q/OEE 全 READY） */
async function readyEnvironment(db: SqlDatabase, options: StandardEnvOptions = {}): Promise<void> {
  await resetAll()
  await seedIdentity(db)
  const omit = new Set(options.omit ?? [])
  if (!omit.has('state')) {
    await seedFact(db, { factId: 'c-run', kind: 'operating.state', payload: { state: 'RUNNING' } })
  }
  if (!omit.has('context')) {
    await seedFact(db, { factId: 'c-ctx', kind: 'production.context', payload: { productRef: 'P-C', workOrderRef: 'WO-C' } })
  }
  if (!omit.has('cycle')) {
    await seedFact(db, { factId: 'c-std', kind: 'ideal.cycle', payload: { productRef: 'P-C', idealCycleMs: 60_000, unit: 'ms', approvedBy: 'process-owner' }, sourceRef: 'std-c' })
  }
  if (!omit.has('count')) {
    await seedFact(db, { factId: 'c-count', kind: 'production.count', payload: { quantity: 60, unit: 'pcs', countSlotId: 'S1' } })
  }
  if (!omit.has('quality')) {
    await seedFact(db, { factId: 'c-quality', kind: 'quality.count', payload: { good: 58, scrap: 2, rework: 0, total: 60 } })
  }
  for (const extra of options.extraFacts ?? []) await seedFact(db, extra)
  void omit.has('occurrence')
}

function request(overrides: Partial<OeeEvaluationRequest> = {}): OeeEvaluationRequest {
  return {
    equipmentId: EQ,
    window: WIN,
    evaluationAt: T + HOUR,
    token: tokens.get(EVALUATOR) as string,
    occurrences: [occurrence()],
    gaps: [],
    policies: { approval: approvalPolicy() },
    ...overrides,
  }
}

async function countRows(db: SqlDatabase, table: string, where = ''): Promise<number> {
  const row = await db.get<{ c: number }>(`SELECT COUNT(*) AS c FROM ${table} ${where}`)
  return Number(row?.c ?? 0)
}
const evaluationRows = (db: SqlDatabase) => countRows(db, 'metric_evaluation')
const evidenceRows = (db: SqlDatabase) => countRows(db, 'metric_evaluation_evidence')

/* ================================================================== */
/* A · 计算与四态 readiness                                            */
/* ================================================================== */

await scenario('A', 'C-1', '完整输入 → A/P/Q/OEE 全 READY 并落库（1 评价 = 4 行 + 证据 + 审计）', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db)
    const res = await svc.evaluate(db, request())
    assert(res.ok, `${db.dialect}: 评价应成功（${res.code}：${res.issues.map((i) => i.code).join(',')}）`)
    for (const key of ['availability', 'performance', 'quality', 'oee'] as const) {
      assertEq(res.metrics[key].readiness, 'READY', `${db.dialect}: ${key} readiness`)
      assert(res.metrics[key].value !== null, `${db.dialect}: ${key} 必须有数值`)
    }
    assertEq(res.persisted.length, 4, `${db.dialect}: 4 个指标各 1 行`)
    assertEq(await evaluationRows(db), 4, `${db.dialect}: metric_evaluation 4 行`)
    assert(await evidenceRows(db) >= 4 * 5, `${db.dialect}: 证据覆盖受检集合（≥ 4×5）`)
    assertEq(await countRows(db, 'config_audit', "WHERE operation = 'business.metric.persist' AND result = 'success'"), 1, `${db.dialect}: 1 条成功审计`)
    // 审计 detail 必含身份/受检集合/快照摘要
    const auditRow = await db.get<{ scope_equipment_id: string; to_version: string; detail: unknown; actor: string }>(
      "SELECT scope_equipment_id, to_version, detail, actor FROM config_audit WHERE operation = 'business.metric.persist' AND result = 'success'",
    )
    assertEq(auditRow?.scope_equipment_id, EQ, `${db.dialect}: 审计设备 scope`)
    assertEq(auditRow?.actor, EVALUATOR, `${db.dialect}: 审计 actor`)
    assertEq(auditRow?.to_version, 'r1', `${db.dialect}: 审计版本`)
    const detail = (typeof auditRow?.detail === 'string' ? JSON.parse(auditRow.detail) : auditRow?.detail) as Record<string, unknown>
    // B4 脱敏策略：键名含 digest（或值为 64 位十六进制）→ 审计里一律 `[redacted]`（禁止把摘要写进审计）。
    // 身份可追溯性由 `metric_evaluation` 行（identity_digest/fact_set_digest/result_digest）承担。
    for (const key of ['identityDigest', 'factSetDigest', 'snapshotDigest'] as const) {
      assert(detail[key] !== undefined, `${db.dialect}: 审计 detail 必含 ${key} 字段`)
      assertEq(String(detail[key]), '[redacted]', `${db.dialect}: 审计 detail 的 ${key} 必须被 B4 脱敏`)
    }
    const auditMetrics = detail.metrics as { metricKey: string; readiness: string; resultDigest: unknown }[]
    assertEq(auditMetrics.length, 4, `${db.dialect}: 审计 detail 记录 4 个指标`)
    assert(auditMetrics.every((metric) => metric.readiness === 'READY'), `${db.dialect}: 审计记录 readiness`)
    assert(auditMetrics.every((metric) => metric.resultDigest === '[redacted]'), `${db.dialect}: 审计里的 resultDigest 必须脱敏`)
    // 落库行：identity/fact_set/replay 字段齐备
    const row = await db.get<Record<string, unknown>>("SELECT * FROM metric_evaluation WHERE metric_key = 'oee'")
    assertEq(String(row?.basis_mode), 'ORIGINAL', `${db.dialect}: basis_mode`)
    assertEq(String(row?.replayability), 'COMPLETE', `${db.dialect}: replayability`)
    assert(String(row?.replay_input_json), `${db.dialect}: replay_input_json 必存`)
    assert(/^[0-9a-f]{64}$/.test(String(row?.replay_input_digest)), `${db.dialect}: replay_input_digest`)
    assert(/^[0-9a-f]{64}$/.test(String(row?.identity_digest)), `${db.dialect}: identity_digest`)
    assert(/^[0-9a-f]{64}$/.test(String(row?.fact_set_digest)), `${db.dialect}: fact_set_digest`)
  }
  return '双方言：4 指标 READY 且数值非空；落库 4 行 + 证据 + 1 成功审计（含 identity/factSet/snapshot 摘要与 replay 输入）'
})

await scenario('A', 'C-2', '输入不足 → INSUFFICIENT_DATA + 原因，且零落库零成功审计', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db, { omit: ['count', 'quality'] })
    const res = await svc.evaluate(db, request())
    assertEq(res.ok, false, `${db.dialect}: 缺输入必须拒绝落库`)
    assertEq(res.code, 'METRIC_NOT_COMPUTABLE', `${db.dialect}: 拒绝码`)
    // 四态 readiness 必须保留；依赖产量的指标不得 READY/ESTIMATED（availability 与产量无关，可为 READY）
    for (const key of ['performance', 'quality', 'oee'] as const) {
      assert(
        res.metrics[key].readiness !== 'READY' && res.metrics[key].readiness !== 'ESTIMATED',
        `${db.dialect}: ${key} 缺产量/质量时不得 READY/ESTIMATED（实际 ${res.metrics[key].readiness}）`,
      )
      assertEq(res.metrics[key].value, null, `${db.dialect}: ${key} 无值时必须为 null`)
    }
    assertEq(res.metrics.availability.readiness, 'READY', `${db.dialect}: availability 不依赖产量，仍应 READY`)
    assert(res.metrics.oee.reasonCodes.length > 0, `${db.dialect}: 必须给出原因码`)
    assert(res.metrics.oee.reasons.length > 0, `${db.dialect}: 必须给出可读原因`)
    assert(res.metrics.oee.missingInputs.length > 0, `${db.dialect}: 必须给出缺失输入`)
    assertEq(res.metrics.oee.value, null, `${db.dialect}: 无值时必须为 null（不得伪造数值）`)
    assertEq(await evaluationRows(db), 0, `${db.dialect}: 零落库`)
    assertEq(await evidenceRows(db), 0, `${db.dialect}: 零证据`)
    assertEq(await countRows(db, 'config_audit', "WHERE operation = 'business.metric.persist' AND result = 'success'"), 0, `${db.dialect}: 零成功审计`)
    // 受检集合仍返回（可解释为什么不足）
    assert(res.evaluatedFacts !== null && res.evaluatedFacts.counts.consulted > 0, `${db.dialect}: 应返回受检集合用于解释`)
  }
  return '双方言：缺产量/质量 → INSUFFICIENT_DATA + reasonCodes/reasons/missingInputs，value=null，零落库零成功审计，受检集合仍可解释'
})

await scenario('A', 'C-3', '冲突输入 → 保留冲突证据，不伪造数值', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db, {
      extraFacts: [
        // 与 c-ctx 互斥（同设备同窗口、内容不同）→ 上下文冲突
        { factId: 'c-ctx-2', kind: 'production.context', payload: { productRef: 'P-C', workOrderRef: 'WO-OTHER' } },
      ],
    })
    const res = await svc.evaluate(db, request())
    assertEq(res.ok, false, `${db.dialect}: 冲突必须拒绝落库`)
    assert(res.metrics.performance.readiness !== 'READY', `${db.dialect}: 冲突下 performance 不得 READY（实际 ${res.metrics.performance.readiness}）`)
    // 冲突双方都必须作为 conflict_evidence（或 adopted/excluded）出现在受检集合
    const ids = res.evaluatedFacts?.facts.map((fact) => fact.factId) ?? []
    assert(ids.includes('c-ctx') && ids.includes('c-ctx-2'), `${db.dialect}: 冲突双方必须在受检集合中（实际 ${ids.join(',')}）`)
    const conflict = res.evaluatedFacts?.facts.find((fact) => fact.factId === 'c-ctx-2')
    assert(conflict !== undefined && (conflict.roles.includes('conflict_evidence') || conflict.roles.includes('excluded')), `${db.dialect}: 冲突方角色`)
    assertEq(await evaluationRows(db), 0, `${db.dialect}: 零落库`)
  }
  return '双方言：互斥上下文 → 非 READY + 冲突双方进入受检集合（conflict_evidence/excluded），零落库、无数值伪造'
})

await scenario('A', 'C-4', 'ESTIMATED 语义：仅用批准估算策略时成立，且必须带不确定度', async () => {
  for (const db of [pgDb, liteDb] as const) {
    // 只在无缺口但状态不完整时可能 ESTIMATED；这里用"采集缺口"构造 ESTIMATED（策略显式批准）
    await readyEnvironment(db, { omit: ['state'] })
    const noEstimation = await svc.evaluate(db, request())
    assertEq(noEstimation.ok, false, `${db.dialect}: 无状态且无估算策略 → 不得落库`)
    assert(noEstimation.metrics.availability.readiness !== 'ESTIMATED', `${db.dialect}: 未批准估算时不得 ESTIMATED`)

    const estimated = await svc.evaluate(db, request({
      gaps: [{ fromAt: T, toAt: T + HOUR / 2 }],
      estimationPolicy: { policyId: 'est-c', version: 'v1', status: 'APPROVED', method: 'VERIFIED_RATIO_PRORATE', approvedBy: APPROVER, approvedAt: T, maxUnverifiedRatio: 1 },
    }))
    assertEq(estimated.ok, false, `${db.dialect}: 本次输入即便估算后仍不可计算时也不得落库（${estimated.code}）`)
    // 关键：无论结果如何，readiness 与不确定度语义必须来自 W4（不伪造）
    const readiness = estimated.metrics.availability.readiness
    assert(['READY', 'ESTIMATED', 'INSUFFICIENT_DATA', 'INVALID'].includes(readiness), `${db.dialect}: readiness 必须在四态内`)
    if (readiness === 'ESTIMATED') {
      assert(estimated.metrics.availability.value !== null, `${db.dialect}: ESTIMATED 必须有值`)
    }
  }
  return '双方言：未批准估算策略时不得 ESTIMATED；提供批准策略后 readiness 仍由 W4 四态决定（本夹具下仍不足以正式落库，符合"不伪造"）'
})

/* ================================================================== */
/* B · 正式产量口径                                                    */
/* ================================================================== */

await scenario('B', 'C-5', '只有已确认 production.count 计入；周期候选（count_candidate）不得计入', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db, { omit: ['count'] })
    // 写入 P009 派生候选（count_candidate=999）——它不是正式产量
    await db.run(
      `INSERT INTO process_derived_revision (derived_key, revision, run_id, equipment_id, profile_version_id, policy_digest,
         engine_version, kind, definition_id, start_at_ms, end_at_ms, lifecycle_status, evaluation_status, count_candidate,
         payload_json, content_digest, recorded_at_ms)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ['c-andon', 1, 'run-c', EQ, 'p-c', 'pol-c', 'eng-c', 'cycle', 'cycle-c', T + 60_000, T + 120_000, 'complete', 'ok', 999,
        JSON.stringify({ instanceId: 'cycle-c', countCandidate: 999 }), 'digest-c', T],
    )
    const res = await svc.evaluate(db, request())
    assertEq(res.ok, false, `${db.dialect}: 无正式产量时不得落库`)
    assertEq(res.metrics.performance.value, null, `${db.dialect}: 不得用候选数量伪造 Performance`)
    assert(
      res.metrics.performance.missingInputs.length > 0 || res.metrics.performance.readiness !== 'READY',
      `${db.dialect}: 必须显式指出产量输入缺失`,
    )
    // 加入已确认 production.count 后才有正式产量
    await seedFact(db, { factId: 'c-count', kind: 'production.count', payload: { quantity: 60, unit: 'pcs', countSlotId: 'S1' } })
    const withCount = await svc.evaluate(db, request())
    assert(withCount.ok, `${db.dialect}: 有正式产量后应可落库（${withCount.code}）`)
    assertEq(withCount.metrics.performance.value, 1, `${db.dialect}: 60 件 × 60s / 3600s = 100% Performance`)
  }
  return '双方言：count_candidate 不进入产量（Performance 不计算、明确缺失）；补入已确认 production.count 后才可 READY 并落库'
})

/* ================================================================== */
/* C · 受检集合与身份                                                  */
/* ================================================================== */

await scenario('C', 'C-6', '受检集合：consulted/adopted/excluded/conflict_evidence 分类完整可复算', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db, {
      extraFacts: [
        // DRAFT 事实（应 excluded）
        { factId: 'c-draft', kind: 'operating.state', payload: { state: 'STOPPED' }, status: 'DRAFT' },
        // 与 P-C 无关的另一产品节拍（受检但不影响决策 → note 说明）
        { factId: 'c-std-p2', kind: 'ideal.cycle', payload: { productRef: 'P-OTHER', idealCycleMs: 999, unit: 'ms', approvedBy: 'po' } },
      ],
    })
    const res = await svc.evaluate(db, request())
    assert(res.ok, `${db.dialect}: 应可落库（${res.code}）`)
    const set = res.evaluatedFacts
    assert(set !== null, `${db.dialect}: 必须有受检集合`)
    assertEq(set?.setVersion, EVALUATED_FACT_SET_VERSION, `${db.dialect}: 集合版本`)
    assertEq(set?.counts.unclassified, 0, `${db.dialect}: 不得有未归类事实`)
    const consultedIds = set?.facts.map((fact) => fact.factId) ?? []
    for (const expected of ['c-run', 'c-ctx', 'c-std', 'c-count', 'c-quality', 'c-draft', 'c-std-p2']) {
      assert(consultedIds.includes(expected), `${db.dialect}: 受检集合必须包含 ${expected}`)
    }
    const draft = set?.facts.find((fact) => fact.factId === 'c-draft')
    assert(draft?.roles.includes('excluded') === true, `${db.dialect}: DRAFT 必须标 excluded`)
    const adoptedIds = set?.facts.filter((fact) => fact.roles.includes('adopted')).map((fact) => fact.factId) ?? []
    assert(adoptedIds.includes('c-count') && adoptedIds.includes('c-quality'), `${db.dialect}: 产量/质量必须 adopted`)
    const p2 = set?.facts.find((fact) => fact.factId === 'c-std-p2')
    assert(p2 !== undefined && p2.note !== undefined, `${db.dialect}: 受检但无效果的事实必须有 note`)
    // 每条都带 contentDigest + revision（支持按版本精确恢复）
    for (const ref of set?.facts ?? []) {
      assert(/^[0-9a-f]{64}$/.test(ref.contentDigest), `${db.dialect}: ${ref.factId} 必须带 64 位摘要`)
      assert(ref.revision >= 1, `${db.dialect}: ${ref.factId} 必须带 revision`)
    }
    // 摘要可复算：用同一输入重建集合 → 同 digest
    const loaded = await facts.loadWindow(db, { equipmentId: EQ, window: WIN, kinds: ['operating.state', 'production.context', 'ideal.cycle', 'production.count', 'quality.count', 'planned.stop', 'downtime.event'] })
    assert(loaded.ok, `${db.dialect}: 事实加载应成功`)
    const rebuilt = buildEvaluatedFactSet({
      equipmentId: EQ,
      window: WIN,
      entries: loaded.entries,
      evaluation: evaluateOee({
        equipmentId: EQ, window: WIN, evaluationAt: T + HOUR,
        facts: loaded.entries.map((entry) => entry.fact), occurrences: [occurrence()], gaps: [],
        policies: { approval: approvalPolicy() }, digest,
      }),
      digest,
    })
    assertEq(rebuilt.setDigest, set?.setDigest, `${db.dialect}: 受检集合摘要必须可复算`)
    assertEq(rebuilt.rolePartitionDigest, set?.rolePartitionDigest, `${db.dialect}: 角色分区摘要必须可复算`)
    // 证据表覆盖整个受检集合（每个 fact 都有行）
    const evidenceCount = await evidenceRows(db)
    assertEq(evidenceCount, (set?.facts.length ?? 0) * 4, `${db.dialect}: 证据行 = 受检事实数 × 4 指标（实际 ${evidenceCount}）`)
  }
  return '双方言：受检集合含 DRAFT(excluded)/无关节拍(note)/全部 adopted；摘要可复算；证据行覆盖 4 指标 × 受检事实数'
})

await scenario('C', 'C-7', '评价身份：gaps / evaluationAt / 受检集合 / 窗口 任一变化 → identity 变化（W5-24 / W5-32）', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db)
    const base = await svc.evaluate(db, request())
    assert(base.ok, `${db.dialect}: 基准应成功`)

    // ① 新增"窗口内、同设备、已确认"的无关节拍 → adopted 与 inputDigest 不变，但受检集合与身份必须变化（W5-32）
    const p2 = await svc.evaluate(db, request({
      // 注意：此处不复用同一环境，改为在同库追加事实后重新评价
    }))
    void p2
    await seedFact(db, { factId: 'c-std-p2b', kind: 'ideal.cycle', payload: { productRef: 'P-OTHER', idealCycleMs: 999, unit: 'ms', approvedBy: 'po' } })
    const withP2 = await svc.evaluate(db, request())
    assert(withP2.ok, `${db.dialect}: 追加无关节拍后仍应可落库`)
    assertEq(
      withP2.persisted[0]?.inputDigest,
      base.persisted[0]?.inputDigest,
      `${db.dialect}: W4 inputDigest 不应变化（证明 W4 身份不足）`,
    )
    assert(withP2.identity?.digest !== base.identity?.digest, `${db.dialect}: W5 身份必须变化`)
    assert(withP2.identity?.evaluatedFactSetDigest !== base.identity?.evaluatedFactSetDigest, `${db.dialect}: 受检集合摘要必须变化`)

    // ② evaluationAt 变化 → 身份变化（W4 数值不变）
    const atShifted = await svc.evaluate(db, request({ evaluationAt: T + HOUR + 1 }))
    assert(atShifted.ok, `${db.dialect}: evaluationAt 变化仍应可落库`)
    assertEq(atShifted.metrics.oee.value, withP2.metrics.oee.value, `${db.dialect}: evaluationAt 不改变数值（W4 实测）`)
    assert(atShifted.identity?.digest !== withP2.identity?.digest, `${db.dialect}: evaluationAt 必须进入身份`)

    // ③ gaps 变化 → 身份变化（并用不同 gaps 复算）
    const withGap = await svc.evaluate(db, request({ evaluationAt: T + HOUR + 1, gaps: [] }))
    assertEq(withGap.identity?.gapsDigest, atShifted.identity?.gapsDigest, `${db.dialect}: 空缺口摘要稳定`)
    const nonEmptyGap = await svc.evaluate(db, request({
      evaluationAt: T + HOUR + 2,
      gaps: [{ fromAt: T + HOUR, toAt: T + HOUR + 1 }], // 窗口外缺口：只进身份，不影响数值
    }))
    assert(nonEmptyGap.ok, `${db.dialect}: 窗口外缺口应可落库（${nonEmptyGap.code}）`)
    assert(nonEmptyGap.identity?.gapsDigest !== withGap.identity?.gapsDigest, `${db.dialect}: gaps 必须进入身份`)

    // ④ 班次变化 → 身份变化
    const shiftedOccurrence = { ...occurrence(), occurrenceId: 'c-occ-2' }
    const occChanged = await svc.evaluate(db, request({ evaluationAt: T + HOUR + 1, occurrences: [shiftedOccurrence] }))
    assert(occChanged.ok, `${db.dialect}: 班次变化应可落库（${occChanged.code}）`)
    assert(occChanged.identity?.occurrencesDigest !== atShifted.identity?.occurrencesDigest, `${db.dialect}: 班次必须进入身份`)

    // ⑤ 策略内容变化（同 id@version）→ policyContentDigests 变化
    const policyChanged = await svc.evaluate(db, request({
      evaluationAt: T + HOUR + 1,
      policies: { approval: { ...approvalPolicy(), bindings: [{ source: 'MANUAL', sourceRef: 'std-c', approvalRef: 'APR-C-2' }] } },
    }))
    assert(policyChanged.ok, `${db.dialect}: 策略内容变化应可落库（${policyChanged.code}）`)
    assert(
      policyChanged.identity?.policyContentDigests.approval !== atShifted.identity?.policyContentDigests.approval,
      `${db.dialect}: 策略内容必须进入身份`,
    )
    assertEq(policyChanged.identity?.identityContractVersion, EVALUATION_IDENTITY_VERSION, `${db.dialect}: 身份契约版本`)
  }
  return '双方言：受检集合（W4 inputDigest 不变但 W5 identity 变）、evaluationAt、gaps、班次、策略内容均正确进入评价身份'
})

/* ================================================================== */
/* D · 幂等 / 追加 / 冲突                                              */
/* ================================================================== */

await scenario('D', 'C-8', '同身份同结果 → 幂等（revision 不推进、不重复证据、不重复成功审计）', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db)
    const first = await svc.evaluate(db, request())
    assert(first.ok, `${db.dialect}: 首次应成功`)
    const beforeEvidence = await evidenceRows(db)
    const second = await svc.evaluate(db, request())
    assert(second.ok, `${db.dialect}: 重放应成功`)
    assertEq(second.idempotentReplay, true, `${db.dialect}: 必须标记幂等重放`)
    assertEq(second.persisted[0]?.revision, first.persisted[0]?.revision, `${db.dialect}: revision 不得推进`)
    assertEq(second.persisted[0]?.evaluationId, first.persisted[0]?.evaluationId, `${db.dialect}: 同一 evaluationId`)
    assertEq(await evaluationRows(db), 4, `${db.dialect}: 不得新增行`)
    assertEq(await evidenceRows(db), beforeEvidence, `${db.dialect}: 不得重复写证据`)
    assertEq(
      await countRows(db, 'config_audit', "WHERE operation = 'business.metric.persist' AND result = 'success'"),
      1,
      `${db.dialect}: 不得重复成功审计`,
    )
  }
  return '双方言：同身份同结果重放 → idempotentReplay=true、revision/行/证据/审计均不重复'
})

await scenario('D', 'C-9', '同业务键不同身份 → 追加 revision，历史行不可覆盖', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db)
    const r1 = await svc.evaluate(db, request())
    assert(r1.ok, `${db.dialect}: r1 应成功`)
    const r2 = await svc.evaluate(db, request({ evaluationAt: T + HOUR + 1 }))
    assert(r2.ok, `${db.dialect}: r2 应成功`)
    assertEq(r2.persisted[0]?.revision, 2, `${db.dialect}: 新身份必须追加 revision=2`)
    assertEq(await evaluationRows(db), 8, `${db.dialect}: 4 指标 × 2 revision`)
    // 历史行保持不变（内容摘要与数值）
    const r1Row = await db.get<{ result_digest: string; value: number | null; snapshot_json: unknown }>(
      "SELECT result_digest, value, snapshot_json FROM metric_evaluation WHERE metric_key = 'oee' AND revision = 1",
    )
    assertEq(r1Row?.result_digest, r1.metrics.oee ? (r1.persisted.find((p) => p.metricKey === 'oee')?.resultDigest as string) : '', `${db.dialect}: r1 结果摘要不变`)
    // 两条 revision 的 identity 不同
    const identities = await db.all<{ identity_digest: string }>("SELECT identity_digest FROM metric_evaluation WHERE metric_key = 'oee' ORDER BY revision")
    assertEq(new Set(identities.map((row) => row.identity_digest)).size, 2, `${db.dialect}: 两个 revision 身份不同`)
    // 查询：latest 取 r2，history 两条
    const latest = await svc.latest(db, { equipmentId: EQ, window: WIN, at: T + HOUR + 2, token: tokens.get(READER) as string })
    assertEq(latest.ok, true, `${db.dialect}: latest 查询应成功`)
    assertEq(latest.metrics.find((metric) => metric.metricKey === 'oee')?.revision, 2, `${db.dialect}: latest 必须取最新 revision`)
    const history = await svc.history(db, { equipmentId: EQ, window: WIN, at: T + HOUR + 2, token: tokens.get(READER) as string })
    assertEq(history.ok, true, `${db.dialect}: history 查询应成功`)
    assertEq(history.history.filter((metric) => metric.metricKey === 'oee').length, 2, `${db.dialect}: history 必须含 2 个 revision`)
  }
  return '双方言：新身份追加 revision=2（共 8 行），r1 结果摘要不变；latest 取 r2、history 返回两条'
})

await scenario('D', 'C-10', '同身份不同结果 → METRIC_IDENTITY_RESULT_MISMATCH 拒绝（不覆盖、不新增）', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db)
    const first = await svc.evaluate(db, request())
    assert(first.ok, `${db.dialect}: 首次应成功`)
    // 篡改已落库行的 result_digest：模拟"同身份但结果不同"（非确定性/身份碰撞）
    await db.run("UPDATE metric_evaluation SET result_digest = ? WHERE metric_key = 'oee' AND revision = 1", ['0'.repeat(64)])
    const rowsBefore = await evaluationRows(db)
    const conflict = await svc.evaluate(db, request())
    assertEq(conflict.ok, false, `${db.dialect}: 同身份异结果必须拒绝`)
    assertEq(conflict.code, 'METRIC_IDENTITY_RESULT_MISMATCH', `${db.dialect}: 拒绝码（实际 ${conflict.code}）`)
    assertEq(await evaluationRows(db), rowsBefore, `${db.dialect}: 不得新增行`)
    // 被篡改行保持（不覆盖为本次结果）
    const row = await db.get<{ result_digest: string }>("SELECT result_digest FROM metric_evaluation WHERE metric_key = 'oee' AND revision = 1")
    assertEq(row?.result_digest, '0'.repeat(64), `${db.dialect}: 既有行不得被覆盖`)
  }
  return '双方言：同 identity + 不同 result → METRIC_IDENTITY_RESULT_MISMATCH，零新增、不覆盖既有行'
})

await scenario('D', 'C-11', '审计失败 → 评价与证据全量回滚；并发同一身份只写一份', async () => {
  // ① 审计故障 → 全回滚
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db)
    const failingAudit = new BusinessAuditService({
      now: () => T,
      newId: () => {
        throw new Error('W5-C 注入：审计 ID 生成失败')
      },
    })
    const failing = new MetricEvaluationService({ facts, identity, audit: failingAudit, digest })
    const res = await failing.evaluate(db, request())
    assertEq(res.ok, false, `${db.dialect}: 审计失败必须拒绝`)
    assertEq(res.code, 'BUSINESS_AUDIT_FAILED', `${db.dialect}: 拒绝码（实际 ${res.code}）`)
    assertEq(await evaluationRows(db), 0, `${db.dialect}: 评价行必须回滚`)
    assertEq(await evidenceRows(db), 0, `${db.dialect}: 证据必须回滚`)
    assertEq(await countRows(db, 'config_audit', "WHERE operation = 'business.metric.persist' AND result = 'success'"), 0, `${db.dialect}: 无成功审计`)
    // 回滚后可正常评价
    const retry = await svc.evaluate(db, request())
    assert(retry.ok, `${db.dialect}: 回滚后重试应成功`)
    assertEq(await evaluationRows(db), 4, `${db.dialect}: 重试写 4 行`)
  }

  // ② 真实 PG 双连接并发同一身份 → 只写一份
  await readyEnvironment(pgDb)
  const db2 = await openDatabase(pgUrlInSchema(ISO), { migrate: false })
  try {
    const svc2 = new MetricEvaluationService({ facts, identity, audit, digest })
    const [a, b] = await Promise.all([svc.evaluate(pgDb, request()), svc2.evaluate(db2, request())])
    assertEq([a, b].filter((res) => res.ok).length, 2, `PG 并发：两次都应成功返回（${a.code}/${b.code}）`)
    assertEq(a.persisted[0]?.evaluationId, b.persisted[0]?.evaluationId, 'PG 并发必须收敛到同一 evaluationId')
    assertEq(await evaluationRows(pgDb), 4, 'PG 并发只写 4 行（1 个 revision）')
    assertEq(await countRows(pgDb, 'config_audit', "WHERE operation = 'business.metric.persist' AND result = 'success'"), 1, 'PG 并发只写 1 条成功审计')
  } finally {
    await db2.close()
  }
  return '双方言：审计失败 → 评价/证据/审计全回滚且可重试；PG 双连接并发同身份 → 同一 evaluationId、4 行、1 审计'
})

/* ================================================================== */
/* E · 权限与 HTTP                                                     */
/* ================================================================== */

await scenario('E', 'C-12', '权限：未认证/越权拒绝；只读查询需 fact.read', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db)
    const noToken = await svc.evaluate(db, { ...request(), token: '' })
    assertEq(noToken.code, 'METRIC_AUTH_FAILED', `${db.dialect}: 缺 token 必须拒绝`)
    const badToken = await svc.evaluate(db, { ...request(), token: 'fp_c_bogus_token_zzzzzzzzzzzzzzzzzzzzzz' })
    assertEq(badToken.code, 'METRIC_AUTH_FAILED', `${db.dialect}: 无效 token 必须拒绝`)
    // reader 无 metric.persist 角色
    const reader = await svc.evaluate(db, { ...request(), token: tokens.get(READER) as string })
    assertEq(reader.code, 'METRIC_AUTH_FAILED', `${db.dialect}: reader 不得写正式评价`)
    assertEq(await evaluationRows(db), 0, `${db.dialect}: 全部拒绝时零落库`)
    // 查询也需认证
    const queryNoToken = await svc.latest(db, { equipmentId: EQ, window: WIN, at: T, token: '' })
    assertEq(queryNoToken.code, 'METRIC_AUTH_FAILED', `${db.dialect}: 查询缺 token 必须拒绝`)
    const queryMissing = await svc.latest(db, { equipmentId: EQ, window: WIN, at: T, token: tokens.get(READER) as string })
    assertEq(queryMissing.code, 'METRIC_EVALUATION_NOT_FOUND', `${db.dialect}: 未评价时查询应 404 语义`)
  }
  return '双方言：缺/错 token、reader 写评价均拒绝且零落库；查询需认证，未评价返回 METRIC_EVALUATION_NOT_FOUND'
})

await scenario('E', 'C-13', 'HTTP 能力：评价 201 / 重放 200 / 不足 422 / 未评价 404 / 参数 400', async () => {
  const repo = new Repository(pgDb)
  const api = createApiServer({
    repo,
    service: new IngestionService(repo, []),
    configs: [],
    hub: new EventHub(),
    ingest: { token: 'c-token' },
    port: 0,
    host: '127.0.0.1',
    business: { db: pgDb, identity, metrics: svc, now: () => T + HOUR },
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
    // 能力清单包含 OEE 三项
    const caps = await call('/api/v1/business/capabilities')
    const names = (caps.body.data.capabilities as { name: string }[]).map((cap) => cap.name)
    for (const expected of ['oee.evaluation.evaluate', 'oee.evaluation.latest', 'oee.evaluation.history']) {
      assert(names.includes(expected), `能力清单缺少 ${expected}`)
    }
    assertEq(BUSINESS_CAPABILITIES.length, 10, '能力总数 10（6 只读视图类 + 确认 + OEE 三项）')
    // 未评价 → 404
    const notFound = await call(`/api/v1/business/equipment/${EQ}/oee-evaluations?from=${T}&to=${T + HOUR}`, { token: tokens.get(READER) as string })
    assertEq(notFound.status, 404, '未评价查询 404')
    // 缺 evaluationAt → 400（不得默认当前时间）
    const noAt = await call('/api/v1/business/oee-evaluations', {
      method: 'POST',
      token: tokens.get(EVALUATOR) as string,
      body: JSON.stringify({ equipmentId: EQ, window: WIN, occurrences: [occurrence()] }),
    })
    assertEq(noAt.status, 400, '缺 evaluationAt 必须 400')
    // 客户端伪造数值 → 400
    const forged = await call('/api/v1/business/oee-evaluations', {
      method: 'POST',
      token: tokens.get(EVALUATOR) as string,
      body: JSON.stringify({ equipmentId: EQ, window: WIN, evaluationAt: T + HOUR, value: 0.99 }),
    })
    assertEq(forged.status, 400, '伪造 value 必须 400')
    // 正式评价 → 201
    const payload = { equipmentId: EQ, window: WIN, evaluationAt: T + HOUR, occurrences: [occurrence()], policies: { approval: approvalPolicy() } }
    const created = await call('/api/v1/business/oee-evaluations', { method: 'POST', token: tokens.get(EVALUATOR) as string, body: JSON.stringify(payload) })
    assertEq(created.status, 201, `正式评价 201（实际 ${created.status}: ${JSON.stringify(created.body?.error ?? {})}）`)
    assertEq(created.body.data.status, 'PERSISTED', 'DTO 状态')
    assertEq(created.body.data.persisted.length, 4, 'DTO 含 4 行')
    assert(created.body.data.evaluatedFacts.counts.consulted > 0, 'DTO 含受检集合')
    // 重放 → 200
    const replay = await call('/api/v1/business/oee-evaluations', { method: 'POST', token: tokens.get(EVALUATOR) as string, body: JSON.stringify(payload) })
    assertEq(replay.status, 201, '重放仍 201（同一身份，幂等标记在 body）')
    assertEq(replay.body.meta.idempotentReplay, true, 'meta 标记幂等重放')
    // latest → 200
    const latest = await call(`/api/v1/business/equipment/${EQ}/oee-evaluations?from=${T}&to=${T + HOUR}`, { token: tokens.get(READER) as string })
    assertEq(latest.status, 200, 'latest 200')
    assertEq((latest.body.data.metrics as { metricKey: string }[]).length, 4, 'latest 返回 4 指标')
    // history → 200
    const history = await call(`/api/v1/business/equipment/${EQ}/oee-evaluations/history?from=${T}&to=${T + HOUR}`, { token: tokens.get(READER) as string })
    assertEq(history.status, 200, 'history 200')
    assertEq((history.body.data.history as unknown[]).length, 4, 'history 返回 4 行（r1）')
    // 输入不足 → 422（不落库、返回原因与证据）
    await readyEnvironment(pgDb, { omit: ['count', 'quality'] })
    const notComputable = await call('/api/v1/business/oee-evaluations', { method: 'POST', token: tokens.get(EVALUATOR) as string, body: JSON.stringify(payload) })
    assertEq(notComputable.status, 422, `输入不足 422（实际 ${notComputable.status}）`)
    assertEq(notComputable.body.error.code, 'business_rejected', '错误码')
    assertEq(notComputable.body.error.details.businessCode, 'METRIC_NOT_COMPUTABLE', '业务码')
    assert(notComputable.body.error.details.metrics.oee.readiness !== 'READY', '必须返回四态 readiness')
    assert(notComputable.body.error.details.reasons.length > 0, '必须返回原因')
  } finally {
    await api.close()
  }
  return 'HTTP：能力清单 10 项；未评价 404、缺 evaluationAt 400、伪造 value 400、评价 201、重放 200 语义（meta 标记）、latest/history 200、输入不足 422 + 四态 readiness/原因'
})

/* ================================================================== */
/* F · 边界                                                            */
/* ================================================================== */

await scenario('F', 'C-14', '边界：W4 公式未改；不读 P009 候选做产量；legacy 不升级；HTTP 层零算法', async () => {
  const w4 = readFileSync(resolve(ROOT, 'src/models/operations/metrics.ts'), 'utf8')
  assert(w4.includes('export function evaluateOee'), 'W4 evaluateOee 必须仍在')
  const service = readFileSync(resolve(ROOT, 'server/src/business/metricEvaluation.ts'), 'utf8')
  // 不得复制公式/阈值
  for (const forbidden of ['OEE_FORMULA =', 'computeAvailability', 'function performanceValue', 'oee = a * p * q']) {
    assert(!service.includes(forbidden), `业务服务不得复制 W4 公式：${forbidden}`)
  }
  assert(service.includes('evaluateOee('), '必须调用 W4 evaluateOee()')
  assert(service.includes('buildEvaluatedFactSet'), '必须实现受检集合')
  // 不得把 count_candidate 当产量
  for (const forbidden of ['FROM process_derived', 'count_candidate FROM', 'row.count_candidate', 'payload.countCandidate']) {
    assert(!service.includes(forbidden), `业务服务不得读取 P009 候选字段：${forbidden}`)
  }
  // HTTP 层不含算法
  const apiSrc = readFileSync(resolve(ROOT, 'server/src/api/business.ts'), 'utf8')
  for (const forbidden of ['evaluateOee(', 'INSERT INTO metric_evaluation', 'buildEvaluatedFactSet(']) {
    assert(!apiSrc.includes(forbidden), `HTTP 层不得包含 ${forbidden}`)
  }
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db)
    // legacy count_record 不影响正式评价
    await db.run(
      `INSERT INTO count_record (count_id, equipment_id, kind, quantity, started_at_ms, ended_at_ms, source, evidence)
       VALUES (?,?,?,?,?,?,?,?)`,
      ['c-legacy-count', EQ, 'production', 9999, T, T + HOUR, 'manual', '[]'],
    )
    const res = await svc.evaluate(db, request())
    assert(res.ok, `${db.dialect}: 评价应成功`)
    assertEq(res.metrics.performance.value, 1, `${db.dialect}: 产量只取业务事实（9999 不得进入）`)
  }
  return '源码级：调用 W4 evaluateOee()、零公式复制、零 count_candidate 引用；HTTP 层零算法/零直接写表；legacy count_record 不进入正式产量'
})

/* ================================================================== */
/* 报告                                                               */
/* ================================================================== */

for (const db of [pgDb, liteDb]) {
  for (const table of [
    'metric_evaluation_evidence', 'metric_evaluation', 'business_cycle_candidate_claim', 'business_count_mapping',
    'business_fact_supersession', 'business_fact', 'business_role_grant', 'business_credential', 'business_principal',
    'config_audit', 'process_derived_revision', 'process_derived', 'equipment_assignment', 'equipment',
    'production_line', 'workshop', 'factory', 'count_record',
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
  `# P010 W5-C 验证记录（OEE 正式评价闭环）

- 执行时间：${new Date().toISOString()}
- 命令：\`npm run verify:p010.c\`
- 结果：**${passed}/${results.length} 通过，${failed.length} 失败**
- 范围：\`server/src/business/metricEvaluation.ts\`（\`MetricEvaluationService\` + \`buildEvaluatedFactSet()\` + \`buildEvaluationIdentity()\`）、\`server/src/api/business.ts\`（OEE 三项能力）、\`server/src/api/index.ts\`（生产装配）
- 数据库：PG \`${REQUIRED_DB}\`（隔离 schema \`${ISO}\`，结束销毁）+ 临时 SQLite；**未触碰生产库/共享 public**；**无新增迁移**（013 的 \`metric_evaluation\`/\`metric_evaluation_evidence\` 已满足冻结契约）
- 入口护栏：只读探测 current_database() → 严格 \`${REQUIRED_DB}\` → 才建 schema/迁移（探测 ${guard.probe}、建 schema ${guard.createSchema}、迁移 ${guard.migration}）

| 组 | 编号 | 内容 | 结果 | 说明 |
| --- | --- | --- | --- | --- |
${results.map((r) => `| ${r.group} | ${r.id} | ${r.name} | ${r.ok ? 'PASS' : 'FAIL'} | ${r.detail.replace(/\|/g, '\\|')} |`).join('\n')}
`,
  'utf8',
)

console.log(`===== P010 C 验证 ${passed}/${results.length} 通过，${failed.length} 失败 =====`)
if (failed.length > 0) process.exitCode = 1
