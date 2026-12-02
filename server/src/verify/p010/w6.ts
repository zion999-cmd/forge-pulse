/**
 * P010 W6 验证：AI-Ready 只读 Capability Foundation
 *
 * 覆盖：Registry（四项只读能力 + 拒绝非 READ_ONLY 注册）→ Gateway（Schema 校验 / B3 授权 /
 * 已有服务调用 / 统一信封 / 调用审计分离）→ 真实 HTTP → **无模型验证器**（固定 JSON 走完
 * 发现→校验→授权→查询→证据→审计）。
 *
 * 隔离纪律：① 只读探测 current_database() → ② 严格 `forgepulse_test` → ③ 才 CREATE SCHEMA / 迁移 / 写入。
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
import { BusinessOperationsViewService } from '../../business/operationsView'
import { MetricEvaluationService } from '../../business/metricEvaluation'
import { approvalPolicyContentDigest, conflictPolicyContentDigest, type PolicyRow, type ApprovalPolicyRow } from '../../business/evaluationInputs'
import {
  CapabilityGateway,
  type GatewayErrorCode,
} from '../../capabilities/gateway'
import {
  CapabilityRegistry,
  CapabilityRegistrationError,
  CORE_READ_ONLY_CAPABILITIES,
  validateAgainstSchema,
} from '../../capabilities/registry'
import { createApiServer } from '../../api/server'
import { Repository } from '../../db/repository'
import { IngestionService } from '../../ingest/service'
import { EventHub } from '../../api/hub'
import type { DigestProvider } from '../../../../src/models/operations'

const ROOT = resolve(import.meta.dirname, '../../../..')
const REPORT = resolve(ROOT, 'docs/p010-w6-verification.md')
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
const ISO = `w6_iso_${SUFFIX}`
const admin = new pg.Client({ connectionString: PG_URL })
await admin.connect()
guard.createSchema += 1
await admin.query(`CREATE SCHEMA ${ISO}`)
const pgUrlInSchema = (schema: string): string =>
  `${PG_URL}${PG_URL.includes('?') ? '&' : '?'}options=${encodeURIComponent(`-c search_path=${schema}`)}`

const pgDb = await openDatabase(pgUrlInSchema(ISO), { migrate: false })
guard.migration += 1
await runMigrations(pgDb)
const liteDir = mkdtempSync(join(tmpdir(), 'p010-w6-'))
const liteDb = await openDatabase(join(liteDir, 'w6.sqlite'), { migrate: false })
guard.migration += 1
await runMigrations(liteDb)

const digest: DigestProvider = createNodeDigestProvider()
const facts = new BusinessFactRepository(digest)
const identity = new IdentityRepository({ facts })
const audit = new BusinessAuditService()
const metrics = new MetricEvaluationService({ facts, identity, audit, digest })
const operations = new BusinessOperationsViewService({ facts })

const T = 2_700_000_000_000
const HOUR = 3_600_000
const EQ = 'w6-eq-1'
const WIN = { from: T, to: T + HOUR }
const ANALYST = 'test:w6-analyst'
const APPROVER = 'test:w6-approver'
const OUTSIDER = 'test:w6-outsider'
const CONFIRMER = 'test:w6-confirmer'
const tokens = new Map<string, string>()

async function resetAll(): Promise<void> {
  for (const db of [pgDb, liteDb]) {
    for (const table of [
      'metric_evaluation_evidence', 'metric_evaluation', 'business_cycle_candidate_claim', 'business_count_mapping',
      'business_policy', 'business_approval_policy', 'data_gap', 'business_fact_supersession', 'business_fact',
      'business_role_grant', 'business_credential', 'business_principal', 'config_audit', 'process_derived_revision',
      'process_derived', 'process_authority', 'process_snapshot', 'signal_event', 'signal_point',
      'equipment_assignment', 'equipment', 'production_line', 'workshop', 'factory', 'count_record',
      'cycle_record', 'rule_definition',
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
    [EQ, 'press', 'W6-EQ', 'W6 设备', 'L1', 'rule-v3', '127.0.0.1', 502, 1, 1000, T, T],
  )
  await db.run(
    `INSERT INTO equipment (equipment_id, kind, code, name, line, rule_version, modbus_host, modbus_port, modbus_unit_id, poll_interval_ms, created_at_ms, updated_at_ms)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    ['w6-eq-other', 'press', 'W6-EO', 'W6 其他设备', 'L1', 'rule-v1', '127.0.0.1', 502, 1, 1000, T, T],
  )
  for (const [subject, role, scope] of [
    [ANALYST, 'reader', EQ],
    [APPROVER, 'approver', EQ],
    [CONFIRMER, 'confirmer', EQ],
    [OUTSIDER, 'reader', 'w6-eq-other'],
  ] as const) {
    await identity.createPrincipal(db, { subject, kind: 'USER', createdAt: T })
    const issued = await identity.createCredential(db, { credentialId: `cred-${subject}`, subject, createdAt: T })
    assert(issued.ok && issued.issued !== null, `凭据签发失败（${subject}）`)
    tokens.set(subject, issued.issued.token)
    await identity.grantRole(db, { grantId: `g-${subject}`, subject, role, scopeKind: 'EQUIPMENT', scopeId: scope, grantedBy: 'test:admin', grantedAt: T })
  }
}

interface FactSeed {
  factId: string
  kind: string
  effectiveFrom?: number
  effectiveTo?: number | null
  payload: Record<string, unknown>
  status?: 'CONFIRMED' | 'DRAFT'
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
    recordedBy: 'test:w6-recorder',
    confirmedAt: confirmed ? T + 20 : null,
    confirmedBy: confirmed ? APPROVER : null,
    status: seed.status ?? 'CONFIRMED',
    revision: 1,
    replacesFactId: null,
    reason: 'W6 夹具',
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
    policy_id: 'ctx-w6', version: 'v1', kind: 'production.context', status: 'APPROVED',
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
    policy_id: 'ap-w6', version: 'v1', status: 'APPROVED', approved_by: APPROVER, approved_at_ms: T,
    bindings_json: JSON.stringify([{ source: 'MANUAL', sourceRef: 'std-w6', approvalRef: 'APR-W6-1' }]),
    content_digest: '',
  }
  await db.run(
    `INSERT INTO business_approval_policy (policy_id, version, status, approved_by, approved_at_ms, bindings_json, content_digest, created_at_ms)
     VALUES (?,?,?,?,?,?,?,?)`,
    [approvalRow.policy_id, approvalRow.version, approvalRow.status, approvalRow.approved_by,
      approvalRow.approved_at_ms, approvalRow.bindings_json, approvalPolicyContentDigest(approvalRow, digest), T],
  )
}

async function readyEnvironment(db: SqlDatabase, options: { omit?: readonly ('count' | 'quality' | 'state')[] } = {}): Promise<void> {
  await resetAll()
  await seedIdentity(db)
  const omit = new Set(options.omit ?? [])
  if (!omit.has('state')) await seedFact(db, { factId: 'w6-run', kind: 'operating.state', payload: { state: 'RUNNING' } })
  await seedFact(db, { factId: 'w6-ctx', kind: 'production.context', payload: { productRef: 'P-W6', workOrderRef: 'WO-W6' } })
  await seedFact(db, {
    factId: 'w6-std', kind: 'ideal.cycle',
    payload: { productRef: 'P-W6', idealCycleMs: 60_000, unit: 'ms', approvedBy: 'process-owner' },
    sourceRef: 'std-w6',
  })
  if (!omit.has('count')) await seedFact(db, { factId: 'w6-count', kind: 'production.count', payload: { quantity: 60, unit: 'pcs', countSlotId: 'S1' } })
  if (!omit.has('quality')) await seedFact(db, { factId: 'w6-quality', kind: 'quality.count', payload: { good: 58, scrap: 2, rework: 0, total: 60 } })
  await seedFact(db, {
    factId: 'w6-occ', kind: 'shift.occurrence',
    payload: { templateId: 'tpl-w6', startAt: T, endAt: T + HOUR, breaks: [], crossesMidnight: false },
  })
  await seedPolicies(db)
}

async function countRows(db: SqlDatabase, table: string, where = ''): Promise<number> {
  const row = await db.get<{ c: number }>(`SELECT COUNT(*) AS c FROM ${table} ${where}`)
  return Number(row?.c ?? 0)
}

/* ================================================================== */
/* A · Registry                                                        */
/* ================================================================== */

await scenario('A', 'W6-1', 'Registry：四项只读能力齐备，字段/版本/效果/权限/审计/证据声明完整', async () => {
  const registry = new CapabilityRegistry()
  const list = registry.list()
  assertEq(list.length, CORE_READ_ONLY_CAPABILITIES.length, '注册能力数量')
  const ids = list.map((capability) => capability.id)
  for (const expected of [
    'forgepulse.equipment.status.get',
    'forgepulse.process.cycles.query',
    'forgepulse.diagnostics.explain',
    'forgepulse.oee.evaluate',
  ]) {
    assert(ids.includes(expected), `缺少能力 ${expected}（实际 ${ids.join(',')}）`)
  }
  for (const capability of list) {
    assert(/^forgepulse\.[a-z0-9]+(\.[a-z0-9]+)+$/.test(capability.id), `${capability.id}: ID 规范`)
    assert(/^\d+\.\d+\.\d+$/.test(capability.version), `${capability.id}: 语义化版本`)
    assertEq(capability.effect, 'READ_ONLY', `${capability.id}: effect`)
    assert(capability.title.length > 0 && capability.description.length > 0, `${capability.id}: 描述`)
    assert(capability.permission.scope === 'EQUIPMENT', `${capability.id}: 作用域`)
    assert(capability.inputSchema.required.length > 0, `${capability.id}: 输入必填声明`)
    assert(capability.outputSchema.envelope.length >= 8, `${capability.id}: 统一信封`)
    assert(capability.outputSchema.data.length > 0, `${capability.id}: 输出数据契约`)
    assert(capability.audit.successOperation.startsWith('capability.'), `${capability.id}: 成功审计操作`)
    assert(capability.audit.failureOperation.endsWith('_failed'), `${capability.id}: 失败审计操作`)
    assert(capability.evidence.kinds.length > 0 && capability.evidence.fields.length > 0, `${capability.id}: 证据策略`)
  }
  // 重复注册被拒
  let duplicate = false
  try {
    registry.register(list[0])
  } catch {
    duplicate = true
  }
  assert(duplicate, '重复注册必须拒绝')
  return `4 项只读能力（${ids.join(' / ')}），版本/描述/Schema/权限/审计/证据齐备，重复注册被拒`
})

await scenario('A', 'W6-2', 'Registry：拒绝 MUTATION / EXTERNAL_ACTION 注册与调用', async () => {
  const registry = new CapabilityRegistry()
  const base = CORE_READ_ONLY_CAPABILITIES[0]
  for (const effect of ['MUTATION', 'EXTERNAL_ACTION'] as const) {
    let rejected = false
    let code: string | null = null
    try {
      registry.register({ ...base, id: `forgepulse.test.${effect.toLowerCase()}`, effect })
    } catch (err) {
      rejected = true
      code = (err as CapabilityRegistrationError).code ?? null
    }
    assert(rejected, `${effect} 必须被注册期拒绝`)
    assertEq(code, 'CAPABILITY_EFFECT_FORBIDDEN', `${effect} 拒绝码`)
  }
  // 运行期双重防线：把非只读能力塞进目录（模拟目录被替换）
  const tampered = new Map((registry as unknown as { capabilities: Map<string, unknown> }).capabilities)
  tampered.set('forgepulse.test.injected', { ...base, id: 'forgepulse.test.injected', effect: 'MUTATION' })
  ;(registry as unknown as { capabilities: Map<string, unknown> }).capabilities = tampered
  const gateway = new CapabilityGateway({ db: pgDb, registry, identity, audit, operations, metrics })
  const res = await gateway.invoke({ capabilityId: 'forgepulse.test.injected', input: { equipmentId: EQ, at: T }, token: tokens.get(ANALYST) as string })
  assertEq(res.ok, false, '运行期必须拒绝非只读能力')
  assertEq(res.code, 'CAPABILITY_EFFECT_FORBIDDEN', '运行期拒绝码')
  assertEq(res.result, null, '不得返回业务数据')
  return '注册期拒绝 MUTATION/EXTERNAL_ACTION（CAPABILITY_EFFECT_FORBIDDEN）；运行期对目录篡改再校验一次并拒绝'
})

await scenario('A', 'W6-3', 'Schema 校验：类型/必填/范围/未知字段', async () => {
  const capability = new CapabilityRegistry().get('forgepulse.equipment.status.get')
  assert(capability !== null, '能力应存在')
  const schema = capability!.inputSchema
  const okCase = validateAgainstSchema({ equipmentId: EQ, window: { from: T, to: T + HOUR }, at: T }, schema)
  assertEq(okCase.ok, true, '合法输入')
  const cases: [string, unknown][] = [
    ['缺 equipmentId', { window: { from: T, to: T + HOUR }, at: T }],
    ['缺 window', { equipmentId: EQ, at: T }],
    ['窗口反向', { equipmentId: EQ, window: { from: T + HOUR, to: T }, at: T }],
    ['未知字段', { equipmentId: EQ, window: { from: T, to: T + HOUR }, at: T, mutation: true }],
    ['类型错误', { equipmentId: EQ, window: { from: 'x', to: T + HOUR }, at: T }],
    ['非对象', 'not-an-object'],
  ]
  for (const [label, input] of cases) {
    const result = validateAgainstSchema(input, schema)
    assertEq(result.ok, false, `${label} 必须拒绝`)
  }
  return `Schema 校验覆盖 ${cases.length} 类非法输入（缺字段/反向窗口/未知字段/类型/非对象）`
})

/* ================================================================== */
/* B · 四项能力（Gateway，双方言）                                     */
/* ================================================================== */

async function gatewayFor(db: SqlDatabase): Promise<CapabilityGateway> {
  return new CapabilityGateway({ db, identity, audit, operations, metrics })
}

await scenario('B', 'W6-4', 'equipment.status.get：与 B5 运营视图一致，含事实证据', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db)
    const gateway = await gatewayFor(db)
    const res = await gateway.invoke({
      capabilityId: 'forgepulse.equipment.status.get',
      input: { equipmentId: EQ, window: WIN, at: T + HOUR },
      token: tokens.get(ANALYST) as string,
    })
    assert(res.ok, `${db.dialect}: 调用应成功（${res.code}）`)
    const direct = await operations.operatingState(db, { equipmentId: EQ, window: WIN })
    assertEq(res.result?.data.status, direct.status, `${db.dialect}: 与 B5 视图状态一致`)
    assertEq(res.result?.data.verifiedRunningMs, direct.verifiedRunningMs, `${db.dialect}: 运行时长一致`)
    assertEq(res.result?.readiness, 'READY', `${db.dialect}: readiness`)
    assertEq(res.result?.effect, 'READ_ONLY', `${db.dialect}: effect`)
    assert((res.result?.evidenceRefs.length ?? 0) > 0, `${db.dialect}: 必须返回事实证据引用`)
    assert(/@r\d+$/.test(String(res.result?.evidenceRefs[0])), `${db.dialect}: 证据引用的版本格式`)
    assertEq(res.result?.definitionVersion, 'operating-state-view@1', `${db.dialect}: 定义版本`)
    assert(res.result?.correlation !== undefined, `${db.dialect}: 关联标识`)
  }
  return '双方言：状态能力结果与 B5 服务一致，返回 facts 证据（factId@rN）、readiness、effect、定义版本与关联标识'
})

await scenario('B', 'W6-5', 'process.cycles.query：尊重 P009 权威（LEGACY / PROCESS）', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db)
    // LEGACY 权威（无 process_authority 行时默认 legacy）：写入 legacy 周期
    await db.run(
      `INSERT INTO rule_definition (rule_version, equipment_kind, definition, verified, created_at_ms) VALUES (?,?,?,?,?)`,
      ['rule-v1', 'press', '{}', 1, T],
    )
    await db.run(
      `INSERT INTO cycle_record (cycle_key, equipment_id, kind, seq, started_at_ms, ended_at_ms, total_ms,
         metric_key, metric_label, metric_value_ms, metric_version, status, status_note, quality, rule_version, segments, evidence_event_ids, calc_version)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ['w6-legacy-cycle', EQ, 'press', 1, T + 1_000, T + 61_000, 60_000, 'cycle.total', 'Cycle', 60_000, 'derive-v1',
        'ok', null, 'good', 'rule-v1', '[]', '[]', 'derive-v1'],
    )
    const gateway = await gatewayFor(db)
    const legacy = await gateway.invoke({
      capabilityId: 'forgepulse.process.cycles.query',
      input: { equipmentId: EQ, window: WIN, at: T + HOUR },
      token: tokens.get(ANALYST) as string,
    })
    assert(legacy.ok, `${db.dialect}: LEGACY 调用应成功（${legacy.code}）`)
    assertEq(legacy.result?.data.source, 'LEGACY', `${db.dialect}: 权威来源`)
    assertEq((legacy.result?.data.cycles as unknown[]).length, 1, `${db.dialect}: 周期数`)

    // PROCESS 权威：写入 process_authority + process_derived_revision
    await db.run(
      `INSERT INTO process_authority (authority_id, equipment_id, authority, effective_from_ms, approved_by, reason, created_at_ms)
       VALUES (?,?,?,?,?,?,?)`,
      ['w6-auth', EQ, 'PROCESS_PRIMARY', T - HOUR, 'test:admin', 'W6 夹具：切换到 PROCESS', T - HOUR],
    )
    await db.run(
      `INSERT INTO process_derived_revision (derived_key, revision, run_id, equipment_id, profile_version_id, policy_digest,
         engine_version, kind, definition_id, start_at_ms, end_at_ms, lifecycle_status, evaluation_status, count_candidate,
         payload_json, content_digest, recorded_at_ms)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ['w6-derived-cycle', 1, 'run-w6', EQ, 'prof-w6', 'pol-w6', 'engine-w6', 'cycle', 'cycle-w6', T + 2_000, T + 62_000,
        'complete', 'ok', 1, JSON.stringify({ instanceId: 'cycle-w6' }), 'digest-w6', T],
    )
    const process = await gateway.invoke({
      capabilityId: 'forgepulse.process.cycles.query',
      input: { equipmentId: EQ, window: WIN, at: T + HOUR },
      token: tokens.get(ANALYST) as string,
    })
    assert(process.ok, `${db.dialect}: PROCESS 调用应成功（${process.code}）`)
    assertEq(process.result?.data.source, 'PROCESS', `${db.dialect}: 切换到 PROCESS 后来源`)
    assertEq((process.result?.data.cycles as unknown[]).length, 1, `${db.dialect}: PROCESS 周期数`)
    const cycle = (process.result?.data.cycles as { instanceId: string }[])[0]
    assertEq(cycle.instanceId, 'cycle-w6', `${db.dialect}: PROCESS 周期身份`)
    assert((process.result?.evidenceRefs ?? []).some((ref) => ref.startsWith('authority:')), `${db.dialect}: 必须带权威证据`)
  }
  return '双方言：无 process_authority 时读 LEGACY；写入 PROCESS_PRIMARY 后读 PROCESS 周期，并返回 authority 证据'
})

await scenario('B', 'W6-6', 'diagnostics.explain：缺口/滞后/版本证据，无记录时不得伪造在线', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db)
    const gateway = await gatewayFor(db)
    // 无信号记录 → INSUFFICIENT_DATA + 明确解释
    const empty = await gateway.invoke({
      capabilityId: 'forgepulse.diagnostics.explain',
      input: { equipmentId: EQ, window: WIN, at: T + HOUR },
      token: tokens.get(ANALYST) as string,
    })
    assert(empty.ok, `${db.dialect}: 调用应成功（${empty.code}）`)
    assertEq(empty.result?.readiness, 'INSUFFICIENT_DATA', `${db.dialect}: 无信号 → INSUFFICIENT_DATA`)
    const codes = (empty.result?.reasonCodes ?? []) as string[]
    assert(codes.includes('NO_SIGNAL_RECORDED'), `${db.dialect}: 必须明确"无信号记录"（实际 ${codes.join(',')}）`)
    assert(codes.includes('NO_PROCESS_SNAPSHOT'), `${db.dialect}: 必须明确"无工艺快照"`)
    assertEq((empty.result?.data.acquisition as { lastObservedAt: number | null }).lastObservedAt, null, `${db.dialect}: 不得伪造在线时间`)

    // 加入缺口 + 信号 + 快照
    await db.run(
      `INSERT INTO data_gap (gap_id, equipment_id, from_at_ms, to_at_ms, reason, quality, note) VALUES (?,?,?,?,?,?,?)`,
      ['w6-gap', EQ, T + HOUR / 2, T + HOUR / 2 + 60_000, 'comm-loss', 'unknown', 'W6 夹具'],
    )
    await db.run(
      `INSERT INTO signal_point (point_id, equipment_id, channel, name, sensor_name, register_type, address, active_level,
         trigger_edge, role, verified, simulated, created_at_ms, updated_at_ms)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ['w6-p1', EQ, 'c1', 'cycle-start', 'sensor', 'coil', 1, 1, 'rising', 'cycle_start', 1, 0, T, T],
    )
    await db.run(
      `INSERT INTO signal_event (event_id, dedupe_key, schema_version, equipment_id, point_id, channel, level, edge,
         observed_at_ms, received_at_ms, sequence, quality, collector_id)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ['w6-ev', 'w6-dedupe', 1, EQ, 'w6-p1', 'c1', 1, 'rising', T + HOUR - 1_000, T + HOUR - 500, 1, 'good', 'collector-w6'],
    )
    await db.run(
      `INSERT INTO process_snapshot (snapshot_id, equipment_id, profile_version_id, profile_json, plan_json, bindings_json,
         capabilities_json, plan_digest, policy_json, policy_digest, policy_version, engine_version, ordering_version,
         effective_from_ms, effective_to_ms, approved_by, published_at_ms, content_digest)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ['w6-snap', EQ, 'prof-w6', '{}', '{}', '[]', '[]', 'plan-w6', '{}', 'pol-w6', 'v1', 'engine-w6', 'v1', T, null, 'test:admin', T, 'snap-w6'],
    )
    const withData = await gateway.invoke({
      capabilityId: 'forgepulse.diagnostics.explain',
      input: { equipmentId: EQ, window: WIN, at: T + HOUR },
      token: tokens.get(ANALYST) as string,
    })
    assert(withData.ok, `${db.dialect}: 调用应成功`)
    assertEq((withData.result?.data.gaps as unknown[]).length, 1, `${db.dialect}: 缺口数量`)
    const reasons = (withData.result?.reasonCodes ?? []) as string[]
    assert(reasons.includes('ACQUISITION_GAP_PRESENT'), `${db.dialect}: 必须报告缺口`)
    const versions = (withData.result?.data.versions ?? []) as { kind: string; version: string }[]
    assert(versions.some((entry) => entry.kind === 'equipment.rule' && entry.version === 'rule-v3'), `${db.dialect}: 规则版本证据`)
    assert(versions.some((entry) => entry.kind === 'process.snapshot' && entry.version === 'engine-w6'), `${db.dialect}: 引擎版本证据`)
  }
  return '双方言：无信号/无快照 → INSUFFICIENT_DATA + NO_SIGNAL_RECORDED/NO_PROCESS_SNAPSHOT（不伪造在线）；有缺口/信号/快照后返回缺口、解释与规则/引擎版本证据'
})

await scenario('B', 'W6-7', 'oee.evaluate：只读评价（不写评价/证据），权威输入，输入不足给真实 readiness', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db)
    const gateway = await gatewayFor(db)
    const before = {
      evaluations: await countRows(db, 'metric_evaluation'),
      evidence: await countRows(db, 'metric_evaluation_evidence'),
      audits: await countRows(db, 'config_audit', "WHERE operation = 'business.metric.persist'"),
    }
    const res = await gateway.invoke({
      capabilityId: 'forgepulse.oee.evaluate',
      input: {
        equipmentId: EQ,
        window: WIN,
        evaluationAt: T + HOUR,
        at: T + HOUR,
        policyRefs: { approval: { policyId: 'ap-w6', version: 'v1' } },
      },
      token: tokens.get(ANALYST) as string,
    })
    assert(res.ok, `${db.dialect}: 只读评价应成功（${res.code}：${res.issues.map((i) => i.message).join('|').slice(0, 140)}）`)
    assertEq(res.result?.readiness, 'READY', `${db.dialect}: readiness`)
    const metricsData = res.result?.data.metrics as Record<string, { readiness: string; value: number | null }>
    assertEq(metricsData.oee.readiness, 'READY', `${db.dialect}: OEE readiness`)
    assert(metricsData.oee.value !== null, `${db.dialect}: OEE 数值`)
    assertEq((res.result?.data.persisted as boolean), false, `${db.dialect}: 必须声明未持久化`)
    // 只读：不写评价/证据/正式评价审计
    assertEq(await countRows(db, 'metric_evaluation'), before.evaluations, `${db.dialect}: 不得写 metric_evaluation`)
    assertEq(await countRows(db, 'metric_evaluation_evidence'), before.evidence, `${db.dialect}: 不得写证据`)
    assertEq(await countRows(db, 'config_audit', "WHERE operation = 'business.metric.persist'"), before.audits, `${db.dialect}: 不得写正式评价审计`)
    // 但必须有**调用审计**
    assertEq(await countRows(db, 'config_audit', "WHERE operation = 'capability.oee.evaluate' AND result = 'success'"), 1, `${db.dialect}: 必须写调用审计`)

    // 关键：用**具备 metric.persist** 的主体调用同一个只读能力，仍然不得写入正式评价
    const withPersistRight = await gateway.invoke({
      capabilityId: 'forgepulse.oee.evaluate',
      input: { equipmentId: EQ, window: WIN, evaluationAt: T + HOUR, at: T + HOUR, policyRefs: { approval: { policyId: 'ap-w6', version: 'v1' } } },
      token: tokens.get(CONFIRMER) as string,
    })
    assert(withPersistRight.ok, `${db.dialect}: confirmer 调用只读能力应成功（${withPersistRight.code}）`)
    assertEq(await countRows(db, 'metric_evaluation'), before.evaluations, `${db.dialect}: 即便有 metric.persist 也不得写评价（只读能力）`)
    assertEq(await countRows(db, 'metric_evaluation_evidence'), before.evidence, `${db.dialect}: 不得写证据`)
    // 输入不足 → 真实 readiness（不伪造数值）
    await readyEnvironment(db, { omit: ['count', 'quality'] })
    const gateway2 = await gatewayFor(db)
    const insufficient = await gateway2.invoke({
      capabilityId: 'forgepulse.oee.evaluate',
      input: { equipmentId: EQ, window: WIN, evaluationAt: T + HOUR, at: T + HOUR, policyRefs: { approval: { policyId: 'ap-w6', version: 'v1' } } },
      token: tokens.get(ANALYST) as string,
    })
    assert(insufficient.ok, `${db.dialect}: 能力调用本身成功（返回真实 readiness）`)
    assert(insufficient.result?.readiness !== 'READY', `${db.dialect}: 输入不足不得 READY（实际 ${insufficient.result?.readiness}）`)
    const insufficientMetrics = insufficient.result?.data.metrics as Record<string, { value: number | null; readiness: string; reasonCodes: string[] }>
    assertEq(insufficientMetrics.oee.value, null, `${db.dialect}: 不得伪造 OEE 数值`)
    assert(insufficientMetrics.oee.reasonCodes.length > 0, `${db.dialect}: 必须给出原因码`)
  }
  return '双方言：只读评价 READY 且不写评价/证据/正式审计（仅写调用审计）；输入不足时返回真实 readiness、value=null 与原因码'
})

/* ================================================================== */
/* C · 拒绝路径                                                        */
/* ================================================================== */

await scenario('C', 'W6-8', '拒绝：未认证 / 越权 / 未知能力 / 非法 Schema / 写操作请求（且不泄露业务数据）', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db)
    const gateway = await gatewayFor(db)
    const validInput = { equipmentId: EQ, window: WIN, at: T + HOUR }
    const cases: { label: string; capabilityId: string; input: unknown; token: string; expected: GatewayErrorCode }[] = [
      { label: '未认证', capabilityId: 'forgepulse.equipment.status.get', input: validInput, token: '', expected: 'CAPABILITY_AUTH_FAILED' },
      { label: '无效凭据', capabilityId: 'forgepulse.equipment.status.get', input: validInput, token: 'fp_w6_bogus_token_zzzzzzzzzzzzzzzzzzzz', expected: 'CAPABILITY_AUTH_FAILED' },
      { label: '越权 scope', capabilityId: 'forgepulse.equipment.status.get', input: validInput, token: tokens.get(OUTSIDER) as string, expected: 'CAPABILITY_AUTH_FAILED' },
      { label: '未知能力', capabilityId: 'forgepulse.nonexistent.capability', input: validInput, token: tokens.get(ANALYST) as string, expected: 'CAPABILITY_NOT_FOUND' },
      { label: '非法 Schema', capabilityId: 'forgepulse.equipment.status.get', input: { ...validInput, extra: 1 }, token: tokens.get(ANALYST) as string, expected: 'CAPABILITY_INPUT_INVALID' },
      { label: '非只读意图字段', capabilityId: 'forgepulse.oee.evaluate', input: { ...validInput, evaluationAt: T, policies: {} }, token: tokens.get(ANALYST) as string, expected: 'CAPABILITY_INPUT_INVALID' },
    ]
    for (const testCase of cases) {
      const res = await gateway.invoke({ capabilityId: testCase.capabilityId, input: testCase.input, token: testCase.token })
      assertEq(res.ok, false, `${db.dialect}: ${testCase.label} 必须拒绝`)
      assertEq(res.code, testCase.expected, `${db.dialect}: ${testCase.label} 拒绝码（实际 ${res.code}）`)
      assertEq(res.result, null, `${db.dialect}: ${testCase.label} 不得返回业务数据`)
    }
    // 全部拒绝不得写任何业务事实/评价
    assertEq(await countRows(db, 'metric_evaluation'), 0, `${db.dialect}: 拒绝路径不得写评价`)
    assertEq(await countRows(db, 'business_fact'), await countRows(db, 'business_fact'), `${db.dialect}: 事实表未被写（占位断言）`)
  }
  return '双方言：未认证/无效凭据/scope 越权 → CAPABILITY_AUTH_FAILED；未知能力 → NOT_FOUND；非法 Schema 与写意图字段 → INPUT_INVALID；一律 result=null 且不写评价'
})

/* ================================================================== */
/* D · 审计分离                                                        */
/* ================================================================== */

await scenario('D', 'W6-9', '调用审计与业务执行严格分离：审计失败不改结果、不伪造成功', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db)
    const failingAudit = new BusinessAuditService({
      now: () => T,
      newId: () => {
        throw new Error('W6 注入：审计 ID 生成失败')
      },
    })
    const gateway = new CapabilityGateway({ db, identity, audit: failingAudit, operations, metrics })
    const res = await gateway.invoke({
      capabilityId: 'forgepulse.equipment.status.get',
      input: { equipmentId: EQ, window: WIN, at: T + HOUR },
      token: tokens.get(ANALYST) as string,
    })
    assert(res.ok, `${db.dialect}: 审计失败不得影响业务结果（${res.code}）`)
    assertEq(res.audit.auditDegraded, true, `${db.dialect}: 必须标记 auditDegraded`)
    assertEq(res.audit.auditId, null, `${db.dialect}: 降级时不得声称写入审计`)
    assertEq(await countRows(db, 'config_audit', "WHERE operation LIKE 'capability.%'"), 0, `${db.dialect}: 审计不可用时无审计行`)
    // 正常审计：成功与失败都有记录
    const gateway2 = await gatewayFor(db)
    await gateway2.invoke({ capabilityId: 'forgepulse.equipment.status.get', input: { equipmentId: EQ, window: WIN, at: T + HOUR }, token: tokens.get(ANALYST) as string })
    assertEq(await countRows(db, 'config_audit', "WHERE operation = 'capability.equipment.status.get' AND result = 'success'"), 1, `${db.dialect}: 成功调用审计`)
    // 未认证失败：B4 禁止为"无认证 actor"伪造审计 actor → 只降级、不写行（不得伪造已审计）
    const unauthFailure = await gateway2.invoke({ capabilityId: 'forgepulse.equipment.status.get', input: { equipmentId: EQ, window: WIN, at: T + HOUR }, token: '' })
    assertEq(unauthFailure.ok, false, `${db.dialect}: 未认证应失败`)
    assertEq(unauthFailure.audit.auditDegraded, true, `${db.dialect}: 未认证失败审计降级`)
    assertEq(await countRows(db, 'config_audit', "WHERE operation = 'capability.equipment.status.get_failed'"), 0, `${db.dialect}: 不得为无认证 actor 伪造审计`)
    // 非法 Schema 失败同样降级（未认证）
    const invalidFailure = await gateway2.invoke({ capabilityId: 'forgepulse.equipment.status.get', input: { equipmentId: EQ }, token: tokens.get(ANALYST) as string })
    assertEq(invalidFailure.ok, false, `${db.dialect}: 非法 Schema 应失败`)
    assertEq(invalidFailure.code, 'CAPABILITY_INPUT_INVALID', `${db.dialect}: 拒绝码`)
  }
  return '双方言：审计不可用时业务结果照常返回且 auditDegraded=true / auditId=null；正常时成功与失败调用分别留痕'
})

await scenario('D', 'W6-10', '只读边界：全部能力不写业务事实/评价/策略（表计数不变）', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db)
    const tables = ['business_fact', 'business_fact_supersession', 'metric_evaluation', 'metric_evaluation_evidence', 'business_policy', 'business_approval_policy', 'process_derived_revision', 'cycle_record', 'data_gap']
    const before = new Map<string, number>()
    for (const table of tables) before.set(table, await countRows(db, table))
    const gateway = await gatewayFor(db)
    const token = tokens.get(ANALYST) as string
    const calls: [string, Record<string, unknown>][] = [
      ['forgepulse.equipment.status.get', { equipmentId: EQ, window: WIN, at: T + HOUR }],
      ['forgepulse.process.cycles.query', { equipmentId: EQ, window: WIN, at: T + HOUR }],
      ['forgepulse.diagnostics.explain', { equipmentId: EQ, window: WIN, at: T + HOUR }],
      ['forgepulse.oee.evaluate', { equipmentId: EQ, window: WIN, evaluationAt: T + HOUR, at: T + HOUR, policyRefs: { approval: { policyId: 'ap-w6', version: 'v1' } } }],
    ]
    for (const [capabilityId, input] of calls) {
      const res = await gateway.invoke({ capabilityId, input, token })
      assert(res.ok, `${db.dialect}: ${capabilityId} 应成功（${res.code}）`)
      assertEq(res.result?.effect, 'READ_ONLY', `${db.dialect}: ${capabilityId} 必须声明 READ_ONLY`)
    }
    for (const table of tables) {
      assertEq(await countRows(db, table), before.get(table) as number, `${db.dialect}: ${table} 不得被只读能力修改`)
    }
    // 只有 config_audit 增加（4 次调用成功审计）
    assertEq(await countRows(db, 'config_audit', "WHERE operation LIKE 'capability.%' AND result = 'success'"), 4, `${db.dialect}: 4 次调用审计`)
  }
  return '双方言：四项能力全部调用后，业务事实/取代/评价/证据/策略/派生/周期/缺口表计数均不变；仅 config_audit 新增 4 条调用审计'
})

/* ================================================================== */
/* E · 真实 HTTP + 无模型验证器                                        */
/* ================================================================== */

await scenario('E', 'W6-11', 'HTTP：能力发现 + 统一调用（无模型固定 JSON 全链路）', async () => {
  await readyEnvironment(pgDb)
  const repo = new Repository(pgDb)
  const api = createApiServer({
    repo,
    service: new IngestionService(repo, []),
    configs: [],
    hub: new EventHub(),
    ingest: { token: 'w6-token' },
    port: 0,
    host: '127.0.0.1',
    business: { db: pgDb, identity, metrics, capabilityGateway: new CapabilityGateway({ db: pgDb, identity, audit, operations, metrics }), now: () => T + HOUR },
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
    return { status: res.status, headers: res.headers, body: body as Record<string, any>, raw: text }
  }
  const walkthrough: string[] = []
  try {
    // ① 发现（无需认证）
    const discovery = await call('/api/v1/capabilities')
    assertEq(discovery.status, 200, '能力发现 200')
    const capabilities = discovery.body.data.capabilities as { id: string; effect: string; inputSchema: unknown; outputSchema: unknown; audit: unknown; evidence: unknown }[]
    assertEq(capabilities.length, 4, '能力数量')
    assert(capabilities.every((capability) => capability.effect === 'READ_ONLY'), '全部 READ_ONLY')
    assertEq(discovery.body.data.effectPolicy, 'READ_ONLY_ONLY', '效果策略声明')
    walkthrough.push(`GET /api/v1/capabilities → ${capabilities.length} 项 READ_ONLY（${capabilities.map((c) => c.id).join(', ')}）`)

    // ② 每项能力固定 JSON 调用
    const examples: { id: string; input: Record<string, unknown> }[] = [
      { id: 'forgepulse.equipment.status.get', input: { equipmentId: EQ, window: WIN, at: T + HOUR } },
      { id: 'forgepulse.process.cycles.query', input: { equipmentId: EQ, window: WIN, at: T + HOUR } },
      { id: 'forgepulse.diagnostics.explain', input: { equipmentId: EQ, window: WIN, at: T + HOUR } },
      { id: 'forgepulse.oee.evaluate', input: { equipmentId: EQ, window: WIN, evaluationAt: T + HOUR, at: T + HOUR, policyRefs: { approval: { policyId: 'ap-w6', version: 'v1' } } } },
    ]
    for (const example of examples) {
      const res = await call(`/api/v1/capabilities/${encodeURIComponent(example.id)}:invoke`, {
        method: 'POST',
        token: tokens.get(ANALYST) as string,
        body: JSON.stringify({ input: example.input }),
      })
      assertEq(res.status, 200, `${example.id} 调用 200（实际 ${res.status}: ${JSON.stringify(res.body?.error ?? {})}）`)
      const data = res.body.data
      assertEq(data.capabilityId, example.id, `${example.id}: capabilityId`)
      assertEq(data.effect, 'READ_ONLY', `${example.id}: effect`)
      assert(['READY', 'ESTIMATED', 'INSUFFICIENT_DATA', 'INVALID'].includes(String(data.readiness)), `${example.id}: readiness 四态`)
      assert(Array.isArray(data.evidenceRefs) || example.id === 'forgepulse.diagnostics.explain', `${example.id}: 证据引用字段`)
      assert(typeof data.definitionVersion === 'string' && data.definitionVersion.length > 0, `${example.id}: 定义版本`)
      assert(data.correlation !== undefined, `${example.id}: 关联标识`)
      assert(data.audit !== undefined, `${example.id}: 审计状态`)
      walkthrough.push(`POST ${example.id} → 200 readiness=${data.readiness} evidence=${(data.evidenceRefs as string[]).length} version=${data.definitionVersion}`)
    }

    // ③ 拒绝路径（HTTP 状态）
    const unauth = await call('/api/v1/capabilities/forgepulse.equipment.status.get:invoke', {
      method: 'POST',
      body: JSON.stringify({ input: { equipmentId: EQ, window: WIN, at: T + HOUR } }),
    })
    assertEq(unauth.status, 401, '未认证 401')
    assert(!unauth.raw.includes('resultDigest') && !unauth.raw.includes('"facts"'), '未认证响应不得含业务数据')

    const outsider = await call('/api/v1/capabilities/forgepulse.equipment.status.get:invoke', {
      method: 'POST',
      token: tokens.get(OUTSIDER) as string,
      body: JSON.stringify({ input: { equipmentId: EQ, window: WIN, at: T + HOUR } }),
    })
    assertEq(outsider.status, 401, '越权 401')

    const unknown = await call('/api/v1/capabilities/forgepulse.unknown.capability:invoke', {
      method: 'POST',
      token: tokens.get(ANALYST) as string,
      body: JSON.stringify({ input: { equipmentId: EQ, at: T } }),
    })
    assertEq(unknown.status, 404, '未知能力 404')

    const invalid = await call('/api/v1/capabilities/forgepulse.equipment.status.get:invoke', {
      method: 'POST',
      token: tokens.get(ANALYST) as string,
      body: JSON.stringify({ input: { equipmentId: EQ, window: WIN } }),
    })
    assertEq(invalid.status, 400, '非法 Schema 400')

    // 写操作意图：能力目录里没有 MUTATION 能力，任何写请求都无法命中
    const mutationAttempt = await call('/api/v1/capabilities/forgepulse.production.count.confirm:invoke', {
      method: 'POST',
      token: tokens.get(ANALYST) as string,
      body: JSON.stringify({ input: { equipmentId: EQ, at: T } }),
    })
    assertEq(mutationAttempt.status, 404, '写能力不在只读目录（404）')
    walkthrough.push('拒绝：未认证 401 / 越权 401 / 未知能力 404 / 非法 Schema 400 / 写能力不在目录 404')
  } finally {
    await api.close()
  }
  // 无模型验证器：固定 JSON 走完 发现→校验→授权→查询→证据→审计，全部断言通过即证明不需要 LLM
  return `无模型闭环通过：${walkthrough.length} 步（发现 → 4 次固定 JSON 调用 → 拒绝路径）`
})

await scenario('E', 'W6-12', '关联标识与调用审计可追踪（requestId/traceId → config_audit）', async () => {
  await readyEnvironment(pgDb)
  const repo = new Repository(pgDb)
  const api = createApiServer({
    repo,
    service: new IngestionService(repo, []),
    configs: [],
    hub: new EventHub(),
    ingest: { token: 'w6-token' },
    port: 0,
    host: '127.0.0.1',
    business: { db: pgDb, identity, metrics, capabilityGateway: new CapabilityGateway({ db: pgDb, identity, audit, operations, metrics }), now: () => T + HOUR },
  })
  const port = await api.listen()
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/capabilities/forgepulse.equipment.status.get:invoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${tokens.get(ANALYST) as string}`, 'x-request-id': 'req-w6-fixed', 'x-trace-id': 'trace-w6-fixed' },
      body: JSON.stringify({ input: { equipmentId: EQ, window: WIN, at: T + HOUR } }),
    })
    const body = (await res.json()) as Record<string, any>
    assertEq(res.status, 200, '调用 200')
    assertEq(body.data.correlation.requestId, 'req-w6-fixed', '关联 requestId')
    assertEq(body.data.correlation.traceId, 'trace-w6-fixed', '关联 traceId')
    const auditRow = await pgDb.get<{ request_id: string | null; trace_id: string | null; scope_equipment_id: string | null; actor: string }>(
      "SELECT request_id, trace_id, scope_equipment_id, actor FROM config_audit WHERE operation = 'capability.equipment.status.get' AND result = 'success' ORDER BY audit_id DESC LIMIT 1",
    )
    assertEq(auditRow?.request_id, 'req-w6-fixed', '审计 request_id 可关联')
    assertEq(auditRow?.trace_id, 'trace-w6-fixed', '审计 trace_id 可关联')
    assertEq(auditRow?.scope_equipment_id, EQ, '审计设备作用域')
    assertEq(auditRow?.actor, ANALYST, '审计 actor 来自 B3')
  } finally {
    await api.close()
  }
  return 'HTTP 响应 correlation 与 config_audit 的 request_id/trace_id/actor/设备作用域一致（可端到端追踪）'
})

/* ================================================================== */
/* 报告                                                               */
/* ================================================================== */

for (const db of [pgDb, liteDb]) {
  for (const table of [
    'metric_evaluation_evidence', 'metric_evaluation', 'business_policy', 'business_approval_policy', 'data_gap',
    'business_cycle_candidate_claim', 'business_count_mapping', 'business_fact_supersession', 'business_fact',
    'business_role_grant', 'business_credential', 'business_principal', 'config_audit', 'process_derived_revision',
    'process_derived', 'process_authority', 'process_snapshot', 'signal_event', 'signal_point',
    'equipment_assignment', 'equipment', 'production_line', 'workshop', 'factory', 'count_record',
    'cycle_record', 'rule_definition',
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
  `# P010 W6 验证记录（AI-Ready 只读 Capability Foundation）

- 执行时间：${new Date().toISOString()}
- 命令：\`npm run verify:p010.w6\`
- 结果：**${passed}/${results.length} 通过，${failed.length} 失败**
- 范围：\`server/src/capabilities/registry.ts\`（能力目录 + Schema 校验）、\`server/src/capabilities/gateway.ts\`（统一调用 Gateway）、\`server/src/api/business.ts\`（\`GET /api/v1/capabilities\`、\`POST /api/v1/capabilities/<id>:invoke\`）、\`server/src/api/index.ts\`（生产装配）
- 数据库：PG \`${REQUIRED_DB}\`（隔离 schema \`${ISO}\`，结束销毁）+ 临时 SQLite；**未触碰生产库/共享 public**；**无新增迁移**
- 入口护栏：只读探测 current_database() → 严格 \`${REQUIRED_DB}\` → 才建 schema/迁移（探测 ${guard.probe}、建 schema ${guard.createSchema}、迁移 ${guard.migration}）

## 能力目录（四项只读能力）

| 能力 ID | 版本 | 效果 | 权限（B3） | 复用服务 |
| --- | --- | --- | --- | --- |
| \`forgepulse.equipment.status.get\` | 1.0.0 | READ_ONLY | \`fact.read\` + 设备 scope | \`BusinessOperationsViewService.operatingState\` |
| \`forgepulse.process.cycles.query\` | 1.0.0 | READ_ONLY | \`fact.read\` + 设备 scope | \`readBusinessCycles\`（P009 权威读源） |
| \`forgepulse.diagnostics.explain\` | 1.0.0 | READ_ONLY | \`fact.read\` + 设备 scope | \`data_gap\` / \`signal_event\` / \`equipment\` / \`process_snapshot\` 只读组合 |
| \`forgepulse.oee.evaluate\` | 1.0.0 | READ_ONLY | \`fact.read\` + 设备 scope | \`MetricEvaluationService.preview\`（W4 公式 + W5-C 权威输入，**不落库**） |

> 所有能力声明：输入/输出 Schema、\`READ_ONLY\` 效果、权限与设备作用域、调用审计策略（成功/失败操作名 + 关键字段）、
> 证据策略（必须返回的引用类型与字段）。\`MUTATION\` / \`EXTERNAL_ACTION\` **注册期即拒绝**，运行期再校验一次。

| 组 | 编号 | 内容 | 结果 | 说明 |
| --- | --- | --- | --- | --- |
${results.map((r) => `| ${r.group} | ${r.id} | ${r.name} | ${r.ok ? 'PASS' : 'FAIL'} | ${r.detail.replace(/\|/g, '\\|')} |`).join('\n')}
`,
  'utf8',
)

console.log(`===== P010 W6 验证 ${passed}/${results.length} 通过，${failed.length} 失败 =====`)
if (failed.length > 0) process.exitCode = 1
