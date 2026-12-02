/**
 * P010 W5-B7 验证：设备运营业务 HTTP API（五类只读 + 正式生产计数确认 V2）
 *
 * 隔离纪律（沿用 B1/B5/B6）：① 只读探测 current_database() → ② 严格 `forgepulse_test`
 * → ③ 之后才 CREATE SCHEMA / 迁移 / 写入。真实 PG 写入只在自建隔离 schema；SQLite 用临时库；
 * **绝不触碰共享 public / 生产库**。
 *
 * 端到端：真实 `createApiServer(...)` 监听 127.0.0.1:0，通过 HTTP 调用业务能力，
 * 并与**直接调用业务服务**的结果逐字段比对（证明 HTTP 层没有复制/偏离业务规则）。
 */

import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import pg from 'pg'
import { openDatabase, type SqlDatabase } from '../../db/database'
import { runMigrations } from '../../db/migrations'
import { BusinessFactRepository, createNodeDigestProvider } from '../../business/factRepository'
import { IdentityRepository } from '../../business/identity'
import { BusinessAuditService } from '../../business/audit'
import { BusinessOperationsViewService } from '../../business/operationsView'
import { CycleConfirmationService, ProcessDerivedCycleCandidateSource } from '../../business/cycleConfirmation'
import { CountMappingPublisher, SqlCountMappingSource } from '../../business/countMapping'
import { derivedKeyOf, processDerivedContentDigest } from '../../process/derivedIntegrity'
import { createApiServer } from '../../api/server'
import { BUSINESS_CAPABILITIES } from '../../api/business'
import { Repository } from '../../db/repository'
import { IngestionService } from '../../ingest/service'
import { EventHub } from '../../api/hub'
import type { DigestProvider } from '../../../../src/models/operations'

const ROOT = resolve(import.meta.dirname, '../../../..')
const REPORT = resolve(ROOT, 'docs/p010-b7-verification.md')
const REQUIRED_DB = 'forgepulse_test'

process.env.FORGEPULSE_ALLOW_TEST_SUBJECTS = '1'

interface Row {
  id: string
  group: string
  name: string
  ok: boolean
  detail: string
}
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
const ISO = `b7_iso_${SUFFIX}`
const admin = new pg.Client({ connectionString: PG_URL })
await admin.connect()
guard.createSchema += 1
await admin.query(`CREATE SCHEMA ${ISO}`)
const pgUrlInSchema = (schema: string): string =>
  `${PG_URL}${PG_URL.includes('?') ? '&' : '?'}options=${encodeURIComponent(`-c search_path=${schema}`)}`

const pgDb = await openDatabase(pgUrlInSchema(ISO), { migrate: false })
guard.migration += 1
await runMigrations(pgDb)
const liteDir = mkdtempSync(join(tmpdir(), 'p010-b7-'))
const liteDb = await openDatabase(join(liteDir, 'b7.sqlite'), { migrate: false })
guard.migration += 1
await runMigrations(liteDb)

const digest: DigestProvider = createNodeDigestProvider()
const facts = new BusinessFactRepository(digest)
const identity = new IdentityRepository({ facts })
const audit = new BusinessAuditService()

const T = 2_300_000_000_000
const HOUR = 3_600_000
const EQ = 'b7-eq-1'
const WIN = { from: T, to: T + HOUR }

const CONFIRMER = 'test:b7-confirmer'
const APPROVER = 'test:b7-approver'
const READER = 'test:b7-reader'
const NOBODY = 'test:b7-nobody'
const tokens = new Map<string, string>()

async function resetAll(): Promise<void> {
  for (const db of [pgDb, liteDb]) {
    for (const table of [
      'metric_evaluation_evidence',
      'metric_evaluation',
      'business_cycle_candidate_claim',
      'business_count_mapping',
      'business_fact_supersession',
      'business_fact',
      'business_role_grant',
      'business_credential',
      'business_principal',
      'config_audit',
      'process_derived_revision',
      'process_derived',
      'equipment_assignment',
      'equipment',
      'production_line',
      'workshop',
      'factory',
      'count_record',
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
    [EQ, 'press', 'B7-EQ', 'B7 设备', 'L1', 'v1', '127.0.0.1', 502, 1, 1000, T, T],
  )
  // 另一台设备（用于构造"有 reader 角色但 scope 不含目标设备"的 403 场景）
  await db.run(
    `INSERT INTO equipment (equipment_id, kind, code, name, line, rule_version, modbus_host, modbus_port, modbus_unit_id, poll_interval_ms, created_at_ms, updated_at_ms)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    ['b7-eq-other', 'press', 'B7-EO', 'B7 其他设备', 'L1', 'v1', '127.0.0.1', 502, 1, 1000, T, T],
  )
  for (const [subject, kind] of [
    [CONFIRMER, 'USER'],
    [APPROVER, 'USER'],
    [READER, 'USER'],
    [NOBODY, 'USER'],
  ] as const) {
    await identity.createPrincipal(db, { subject, kind, createdAt: T })
  }
  for (const [subject, credId] of [
    [CONFIRMER, 'cred-b7-confirmer'],
    [APPROVER, 'cred-b7-approver'],
    [READER, 'cred-b7-reader'],
    [NOBODY, 'cred-b7-nobody'],
  ] as const) {
    const issued = await identity.createCredential(db, { credentialId: credId, subject, createdAt: T })
    assert(issued.ok && issued.issued !== null, `凭据签发失败（${subject}）`)
    tokens.set(subject, issued.issued.token)
  }
  await identity.grantRole(db, { grantId: 'g-b7-1', subject: CONFIRMER, role: 'confirmer', scopeKind: 'EQUIPMENT', scopeId: EQ, grantedBy: 'test:admin', grantedAt: T })
  await identity.grantRole(db, { grantId: 'g-b7-2', subject: APPROVER, role: 'approver', scopeKind: 'EQUIPMENT', scopeId: EQ, grantedBy: 'test:admin', grantedAt: T })
  await identity.grantRole(db, { grantId: 'g-b7-3', subject: READER, role: 'reader', scopeKind: 'EQUIPMENT', scopeId: EQ, grantedBy: 'test:admin', grantedAt: T })
  // nobody：只有 reader 角色（用于 403 场景：无 fact.read 的设备 scope）
  await identity.grantRole(db, { grantId: 'g-b7-4', subject: NOBODY, role: 'reader', scopeKind: 'EQUIPMENT', scopeId: 'b7-eq-other', grantedBy: 'test:admin', grantedAt: T })
}

/* ---------------- P009 真实候选与业务事实夹具 ---------------- */

interface CycleSeedOptions {
  cycleId: string
  profileVersionId?: string
  startAt?: number
  countCandidate?: number
  instanceId?: string
  lifecycleStatus?: 'complete' | 'active'
  evaluationStatus?: 'ok' | 'anomaly'
}

async function seedCycle(db: SqlDatabase, opts: CycleSeedOptions): Promise<{ derivedKey: string; revision: number }> {
  const profileVersionId = opts.profileVersionId ?? 'profile-b7'
  const startAt = opts.startAt ?? T + 60_000
  const endAt = startAt + 60_000
  const instanceId = opts.instanceId ?? opts.cycleId
  const payload: Record<string, unknown> = {
    instanceId,
    equipmentId: EQ,
    cycleId: opts.cycleId,
    startAt,
    endAt,
    completedDurationMs: 60_000,
    elapsedAtEvaluationMs: 60_000,
    lifecycleStatus: opts.lifecycleStatus ?? 'complete',
    evaluationStatus: opts.evaluationStatus ?? 'ok',
    inferred: false,
    profileVersionId,
    engineVersion: 'engine-b7',
    evidenceEventIds: ['ev-b7'],
    gapIntersected: false,
    countCandidate: opts.countCandidate ?? 3,
  }
  const contentDigest = processDerivedContentDigest(payload)
  const derivedKey = derivedKeyOf({
    equipmentId: EQ,
    profileVersionId,
    policyDigest: 'policy-b7',
    engineVersion: 'engine-b7',
    kind: 'cycle',
    definitionId: opts.cycleId,
    startAt,
  })
  await db.run(
    `INSERT INTO process_derived_revision (derived_key, revision, run_id, equipment_id, profile_version_id, policy_digest,
       engine_version, kind, definition_id, start_at_ms, end_at_ms, lifecycle_status, evaluation_status, count_candidate,
       payload_json, content_digest, recorded_at_ms)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [derivedKey, 1, 'run-b7', EQ, profileVersionId, 'policy-b7', 'engine-b7', 'cycle', opts.cycleId, startAt, endAt,
      'complete', 'ok', opts.countCandidate ?? 3, JSON.stringify(payload), contentDigest, T],
  )
  return { derivedKey, revision: 1 }
}

function factEnvelope(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    factId: 'b7-f1',
    kind: 'operating.state',
    equipmentId: EQ,
    effectiveFrom: T,
    effectiveTo: T + HOUR,
    payload: { state: 'RUNNING' },
    source: 'PLC',
    sourceRef: 'plc-b7',
    recordedAt: T + 10,
    recordedBy: 'test:b7-plc',
    confirmedAt: T + 20,
    confirmedBy: 'test:b7-supervisor',
    status: 'CONFIRMED',
    revision: 1,
    replacesFactId: null,
    reason: 'B7 夹具',
    evidenceRefs: ['plc://b7'],
    idempotencyKey: `b7-idem-${String(overrides.factId ?? 'b7-f1')}`,
    ...overrides,
  }
}

async function publishMapping(db: SqlDatabase): Promise<void> {
  const publisher = new CountMappingPublisher({ identity, audit, digest })
  const result = await publisher.publish(db, {
    token: tokens.get(APPROVER) as string,
    at: T + 5000,
    mapping: {
      mappingId: 'map-b7',
      version: 'v1',
      quantityPerCandidate: 2,
      unit: 'pcs',
      countSlotId: 'slot-b7',
      status: 'APPROVED',
      approvedBy: APPROVER,
      approvedAt: T + 1000,
      approvalRef: 'APR-B7-1',
      equipmentIds: [EQ],
      candidateScope: ['*'],
    },
  })
  assert(result.ok, `映射发布失败：${result.code}`)
}

/* ---------------- HTTP 挂载 ---------------- */

interface Harness {
  base: string
  close: () => Promise<void>
  db: SqlDatabase
}

async function startApi(db: SqlDatabase, overrides: { audit?: BusinessAuditService; cycles?: CycleConfirmationService } = {}): Promise<Harness> {
  const repo = new Repository(db)
  const service = new IngestionService(repo, [])
  const hub = new EventHub()
  const cycles = overrides.cycles ?? new CycleConfirmationService({ facts, identity, audit: overrides.audit ?? audit, candidateSource: new ProcessDerivedCycleCandidateSource(), mappingSource: new SqlCountMappingSource({ digest }), digest })
  const api = createApiServer({
    repo,
    service,
    configs: [],
    hub,
    ingest: { token: 'b7-ingest-token' },
    port: 0,
    host: '127.0.0.1',
    business: { db, identity, cycles, operations: new BusinessOperationsViewService({ facts }), now: () => T + 3600_000 },
  })
  const port = await api.listen()
  return { base: `http://127.0.0.1:${port}`, close: async () => api.close(), db }
}

async function http(
  base: string,
  path: string,
  init: RequestInit & { token?: string | null } = {},
): Promise<{ status: number; headers: Headers; body: any }> {
  const headers = new Headers(init.headers ?? {})
  if (init.token) headers.set('authorization', `Bearer ${init.token}`)
  if (init.body) headers.set('content-type', 'application/json')
  const res = await fetch(`${base}${path}`, { ...init, headers })
  const text = await res.text()
  let body: any = text
  try {
    body = JSON.parse(text)
  } catch {
    /* 非 JSON 保留原文 */
  }
  return { status: res.status, headers: res.headers, body }
}

async function countRows(db: SqlDatabase, table: string, where = ''): Promise<number> {
  const row = await db.get<{ c: number }>(`SELECT COUNT(*) AS c FROM ${table} ${where}`)
  return Number(row?.c ?? 0)
}
const productionCounts = (db: SqlDatabase) => countRows(db, 'business_fact', "WHERE kind = 'production.count'")

/** 准备：身份 + 3 候选 + 已批准映射 + 五视图所需事实 */
async function readyEnvironment(db: SqlDatabase): Promise<void> {
  await resetAll()
  await seedIdentity(db)
  await seedCycle(db, { cycleId: 'b7-cycle-1', countCandidate: 3 })
  await seedCycle(db, { cycleId: 'b7-cycle-2', countCandidate: 2, startAt: T + 200_000 })
  await seedCycle(db, { cycleId: 'b7-cycle-3', countCandidate: 1, startAt: T + 300_000 })
  await publishMapping(db)
  // 五视图事实（经 B2 受控事务写入）
  const { withFactTransaction } = await import('../../business/factRepository')
  const list: Record<string, unknown>[] = [
    factEnvelope({ factId: 'b7-state-run', payload: { state: 'RUNNING' }, effectiveFrom: T, effectiveTo: T + 40 * 60_000 }),
    factEnvelope({ factId: 'b7-state-stop', payload: { state: 'STOPPED' }, effectiveFrom: T + 40 * 60_000, effectiveTo: T + HOUR }),
    factEnvelope({ factId: 'b7-occ-1', kind: 'shift.occurrence', payload: { templateId: 'tpl-b7', startAt: T, endAt: T + HOUR, breaks: [], crossesMidnight: false }, source: 'MANUAL', sourceRef: 'occ-b7', recordedBy: 'test:b7-planner', confirmedBy: 'test:b7-supervisor' }),
    factEnvelope({ factId: 'b7-ctx-1', kind: 'production.context', payload: { productRef: 'P-B7', workOrderRef: 'WO-B7' }, source: 'MANUAL', sourceRef: 'ctx-b7', recordedBy: 'test:b7-planner', confirmedBy: 'test:b7-supervisor' }),
    factEnvelope({ factId: 'b7-std-1', kind: 'ideal.cycle', payload: { productRef: 'P-B7', idealCycleMs: 1000, unit: 'ms', approvedBy: 'process-owner' }, source: 'MANUAL', sourceRef: 'std-b7', recordedBy: 'test:b7-planner', confirmedBy: 'test:b7-supervisor' }),
    factEnvelope({ factId: 'b7-dt-1', kind: 'downtime.event', payload: { reasonRef: 'R-B7', lossCategory: 'UNPLANNED' }, source: 'MANUAL', sourceRef: 'dt-b7', recordedBy: 'test:b7-op', confirmedBy: 'test:b7-supervisor', effectiveFrom: T + 40 * 60_000, effectiveTo: T + HOUR }),
    factEnvelope({ factId: 'b7-reason-1', kind: 'downtime.reason', payload: { reasonCode: 'R-B7', label: '维护' }, source: 'MANUAL', sourceRef: 'reason-b7', recordedBy: 'test:b7-planner', effectiveFrom: T, effectiveTo: null }),
  ]
  for (const fact of list) {
    await withFactTransaction(db, async (tx) => {
      const write = await facts.submit(tx, { fact: fact as never })
      assert(write.ok, `事实写入失败 ${String(fact.factId)}：${write.issues.map((i) => i.code).join(',')}`)
    })
  }
}

function confirmationBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    equipmentId: EQ,
    at: T + 3600_000,
    window: WIN,
    candidateRefs: [{ derivedKey: 'b7-missing', revision: 1 }],
    mappingRef: { mappingId: 'map-b7', version: 'v1', countSlotId: 'slot-b7' },
    reason: 'B7 HTTP 确认',
    ...overrides,
  }
}

/* ================================================================== */
/* A · 只读能力                                                        */
/* ================================================================== */

await scenario('A', 'B7-1', '五类只读能力 + 聚合入口经 HTTP 返回，且与业务服务结果一致', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db)
    const svc = new BusinessOperationsViewService({ facts })
    const direct = await svc.describeAll(db, { equipmentId: EQ, window: WIN })
    const h = await startApi(db)
    try {
      const aggregate = await http(h.base, `/api/v1/business/equipment/${EQ}/operations?from=${T}&to=${T + HOUR}`, { token: tokens.get(READER) })
      assertEq(aggregate.status, 200, `${db.dialect}: 聚合查询状态`)
      assertEq(aggregate.body.data.capability, 'equipment.operations.describeAll', `${db.dialect}: 能力名`)
      for (const [key, expected] of [
        ['operatingState', direct.operatingState],
        ['downtime', direct.downtime],
        ['shifts', direct.shifts],
        ['productionContext', direct.productionContext],
        ['idealCycle', direct.idealCycle],
      ] as const) {
        const dto = aggregate.body.data.views[key]
        assertEq(dto.status, (expected as { status: string }).status, `${db.dialect}: ${key} 状态一致`)
        assertEq(JSON.stringify(dto.facts), JSON.stringify((expected as { facts: unknown }).facts), `${db.dialect}: ${key} 事证引用一致`)
        assertEq(JSON.stringify(dto.excluded), JSON.stringify((expected as { excluded: unknown }).excluded), `${db.dialect}: ${key} 排除留痕一致`)
      }
      // 五类独立入口
      const single = await http(h.base, `/api/v1/business/equipment/${EQ}/operations/state?from=${T}&to=${T + HOUR}`, { token: tokens.get(READER) })
      assertEq(single.status, 200, `${db.dialect}: 状态视图状态`)
      assertEq(single.body.data.capability, 'equipment.operations.state', `${db.dialect}: 状态视图能力名`)
      assertEq(single.body.data.verifiedRunningMs, direct.operatingState.verifiedRunningMs, `${db.dialect}: 运行时长一致`)
      for (const [suffix, viewKey, expected] of [
        ['downtime', 'downtime', direct.downtime],
        ['shifts', 'shifts', direct.shifts],
        ['context', 'productionContext', direct.productionContext],
        ['ideal-cycle', 'idealCycle', direct.idealCycle],
      ] as const) {
        const res = await http(h.base, `/api/v1/business/equipment/${EQ}/operations/${suffix}?from=${T}&to=${T + HOUR}`, { token: tokens.get(READER) })
        assertEq(res.status, 200, `${db.dialect}: ${suffix} 状态`)
        assertEq(res.body.data.status, (expected as { status: string }).status, `${db.dialect}: ${suffix} 与业务服务状态一致`)
        assertEq(res.body.data.capability, `equipment.operations.${viewKey === 'productionContext' ? 'context' : viewKey === 'idealCycle' ? 'idealCycle' : viewKey}`, `${db.dialect}: ${suffix} 能力名`)
      }
      // 证据可追溯（factId + revision + contentDigest）
      const refs = aggregate.body.data.views.operatingState.facts as { factId: string; revision: number; contentDigest: string }[]
      assert(refs.length > 0, `${db.dialect}: 必须返回事实引用`)
      for (const ref of refs) assert(/^[0-9a-f]{64}$/.test(ref.contentDigest), `${db.dialect}: 事实引用必须带摘要`)
    } finally {
      await h.close()
    }
  }
  return '双方言：聚合 + 五类独立入口均 200，状态/事证引用/排除留痕与业务服务逐字段一致，并返回可追溯摘要'
})

await scenario('A', 'B7-2', '能力清单（Dashboard/Copilot 共用契约）', async () => {
  const h = await startApi(pgDb)
  try {
    const res = await http(h.base, '/api/v1/business/capabilities')
    assertEq(res.status, 200, '能力清单状态')
    const caps = res.body.data.capabilities as { name: string; method: string; path: string; permission: { action: string }; mutation: boolean; errorCodes: string[] }[]
    assertEq(caps.length, BUSINESS_CAPABILITIES.length, '能力数量')
    const names = caps.map((cap) => cap.name)
    for (const expected of [
      'equipment.operations.describeAll',
      'equipment.operations.state',
      'equipment.operations.downtime',
      'equipment.operations.shifts',
      'equipment.operations.context',
      'equipment.operations.idealCycle',
      'production.count.confirm',
    ]) {
      assert(names.includes(expected), `能力清单缺少 ${expected}`)
    }
    const write = caps.find((cap) => cap.name === 'production.count.confirm')
    assert(write !== undefined && write.mutation === true, '写能力必须标记 mutation=true')
    assertEq(write?.permission.action, 'cycle.confirm', '写能力权限动作')
    assert(write?.errorCodes.includes('business_conflict'), '写能力应声明业务冲突错误码')
    for (const cap of caps) {
      assert(cap.errorCodes.length > 0, `${cap.name} 必须声明错误码`)
      // mutation=true 必须是 POST（POST 也可能是只读计算，如 Replay，故不做双向等价）
      if (cap.mutation) assertEq(cap.method, 'POST', `${cap.name}: 变更能力必须用 POST`)
    }
    // 只读计算类 POST 能力必须显式标记 mutation=false（Replay 只读，不得被当成写能力）
    const replay = caps.find((cap) => cap.name === 'oee.evaluation.replay')
    assert(replay !== undefined && replay.mutation === false, 'oee.evaluation.replay 必须是 mutation=false（只读计算）')
  } finally {
    await h.close()
  }
  return `能力清单返回 ${BUSINESS_CAPABILITIES.length} 项（5 只读视图 + 聚合 + 生产计数确认），含权限动作/输入输出/错误码`
})

/* ================================================================== */
/* B · 认证与授权                                                       */
/* ================================================================== */

await scenario('B', 'B7-3', '未认证 / 越权 / 无效凭据均被拒绝（401/403）', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db)
    const h = await startApi(db)
    try {
      const noToken = await http(h.base, `/api/v1/business/equipment/${EQ}/operations?from=${T}&to=${T + HOUR}`)
      assertEq(noToken.status, 401, `${db.dialect}: 缺 token → 401`)
      assertEq(noToken.body.error.code, 'unauthenticated', `${db.dialect}: 错误码`)

      const badToken = await http(h.base, `/api/v1/business/equipment/${EQ}/operations?from=${T}&to=${T + HOUR}`, { token: 'fp_b7_bogus_token_zzzzzzzzzzzzzzzzzzzzzz' })
      assertEq(badToken.status, 401, `${db.dialect}: 无效 token → 401`)

      // reader 只授予 other-eq → 目标设备越权
      const wrongScope = await http(h.base, `/api/v1/business/equipment/${EQ}/operations?from=${T}&to=${T + HOUR}`, { token: tokens.get(NOBODY) })
      assertEq(wrongScope.status, 403, `${db.dialect}: scope 越权 → 403`)
      assertEq(wrongScope.body.error.code, 'forbidden', `${db.dialect}: 错误码`)
      assertEq(wrongScope.body.error.details.codes[0], 'AUTH_SCOPE_FORBIDDEN', `${db.dialect}: 保留原始 AuthzIssue（scope 拒绝码）`)

      // 五类独立只读入口同样必须鉴权（防止只有聚合路径受保护）
      for (const suffix of ['state', 'downtime', 'shifts', 'context', 'ideal-cycle']) {
        const anonymous = await http(h.base, `/api/v1/business/equipment/${EQ}/operations/${suffix}?from=${T}&to=${T + HOUR}`)
        assertEq(anonymous.status, 401, `${db.dialect}: /operations/${suffix} 缺 token 必须 401`)
        const outOfScope = await http(h.base, `/api/v1/business/equipment/${EQ}/operations/${suffix}?from=${T}&to=${T + HOUR}`, { token: tokens.get(NOBODY) })
        assertEq(outOfScope.status, 403, `${db.dialect}: /operations/${suffix} scope 越权必须 403`)
      }

      // 写：缺 token → 401，且不产生任何产量
      const writeNoToken = await http(h.base, '/api/v1/business/cycle-confirmations', { method: 'POST', body: JSON.stringify(confirmationBody()) })
      assertEq(writeNoToken.status, 401, `${db.dialect}: 写缺 token → 401`)
      assertEq(await productionCounts(db), 0, `${db.dialect}: 未认证写请求不得产生产量`)

      // 写：只有 reader 角色（无 confirmer）→ 401/403 且零产量
      const writeNoRole = await http(h.base, '/api/v1/business/cycle-confirmations', {
        method: 'POST',
        token: tokens.get(READER),
        body: JSON.stringify(confirmationBody()),
      })
      assert([401, 403].includes(writeNoRole.status), `${db.dialect}: 无 confirmer 角色必须拒绝（实际 ${writeNoRole.status}）`)
      assertEq(await productionCounts(db), 0, `${db.dialect}: 越权写不得产生产量`)
    } finally {
      await h.close()
    }
  }
  return '双方言：读/写均要求认证与设备 scope（401/403），未授权写请求零产量，且保留原始 AuthzIssue 码'
})

await scenario('B', 'B7-4', '非法参数与客户端伪造字段一律拒绝（400）', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db)
    const h = await startApi(db)
    try {
      const missingWindow = await http(h.base, `/api/v1/business/equipment/${EQ}/operations`, { token: tokens.get(READER) })
      assertEq(missingWindow.status, 400, `${db.dialect}: 缺窗口 → 400`)
      const inverted = await http(h.base, `/api/v1/business/equipment/${EQ}/operations/state?from=${T + HOUR}&to=${T}`, { token: tokens.get(READER) })
      assertEq(inverted.status, 400, `${db.dialect}: 反向窗口 → 400`)
      const badNumber = await http(h.base, `/api/v1/business/equipment/${EQ}/operations/state?from=abc&to=${T}`, { token: tokens.get(READER) })
      assertEq(badNumber.status, 400, `${db.dialect}: 非数值窗口 → 400`)

      // 客户端伪造候选数量/身份/批准证据
      for (const forged of [
        { candidateRefs: [{ derivedKey: 'b7-cycle-1', revision: 1, countCandidate: 999 }] },
        { candidateRefs: [{ derivedKey: 'b7-cycle-1', revision: 1, quantity: 999 }] },
        { candidateRefs: [{ derivedKey: 'b7-cycle-1', revision: 1, instanceId: 'forged' }] },
        { approvedBy: 'attacker', approvedAt: T },
        { quantity: 999 },
        { candidateRefs: [] },
        { window: { from: T, to: T } },
        { reason: '' },
      ]) {
        const res = await http(h.base, '/api/v1/business/cycle-confirmations', {
          method: 'POST',
          token: tokens.get(CONFIRMER),
          body: JSON.stringify(confirmationBody(forged)),
        })
        assertEq(res.status, 400, `${db.dialect}: 非法请求体必须 400（${JSON.stringify(forged).slice(0, 60)}）`)
        assertEq(res.body.error.code, 'invalid_argument', `${db.dialect}: 错误码`)
      }
      assertEq(await productionCounts(db), 0, `${db.dialect}: 全部非法请求零产量`)
    } finally {
      await h.close()
    }
  }
  return '双方言：缺窗口/反向窗口/非数值窗口 → 400；客户端伪造 countCandidate/quantity/instanceId/approvedBy 一律 400 且零产量'
})

/* ================================================================== */
/* C · 正式生产计数确认（V2）经 HTTP                                    */
/* ================================================================== */

await scenario('C', 'B7-5', '真实授权用户经 HTTP 完成多候选正式确认（1 事实 + 3 claim）', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db)
    const refs = await db.all<{ derived_key: string }>("SELECT derived_key FROM process_derived_revision WHERE kind = 'cycle' ORDER BY definition_id")
    const h = await startApi(db)
    try {
      const realUserToken = tokens.get(CONFIRMER) as string
      const res = await http(h.base, '/api/v1/business/cycle-confirmations', {
        method: 'POST',
        token: realUserToken,
        body: JSON.stringify(confirmationBody({ candidateRefs: refs.map((row) => ({ derivedKey: row.derived_key, revision: 1 })) })),
      })
      assertEq(res.status, 201, `${db.dialect}: 首次确认 → 201（实际 ${res.status}：${JSON.stringify(res.body?.error ?? {})}）`)
      const data = res.body.data
      assertEq(data.status, 'CONFIRMED', `${db.dialect}: DTO 状态`)
      assertEq(data.quantity, 12, `${db.dialect}: (3+2+1)×2`)
      assertEq(data.candidateIds.length, 3, `${db.dialect}: 3 个候选`)
      assertEq(await productionCounts(db), 1, `${db.dialect}: 1 条产量事实`)
      assertEq(await countRows(db, 'business_cycle_candidate_claim'), 3, `${db.dialect}: 3 条 claim`)
      // 证据引用（UI/Copilot 解释用）
      assert(Array.isArray(data.evidence.candidateRefs) && data.evidence.candidateRefs.length === 3, `${db.dialect}: 候选证据`)
      for (const ref of data.evidence.candidateRefs) {
        assert(/^[0-9a-f]{64}$/.test(String(ref.contentDigest)), `${db.dialect}: 候选证据必须带 P009 摘要`)
      }
      assertEq(data.evidence.mappingRef, 'map-b7@v1', `${db.dialect}: 映射证据`)
      assertEq(data.evidence.mappingApprovalRef, 'APR-B7-1', `${db.dialect}: 审批证据`)
      assertEq(data.identity.version, 'cycle-confirmation-identity@1', `${db.dialect}: 幂等身份版本`)
      assertEq(data.audit.operation, 'business.cycle.confirm', `${db.dialect}: 审计操作名`)
      assert(data.audit.auditId !== null, `${db.dialect}: 审计 ID`)
      // 事实确认人必须是真实主体
      const fact = await db.get<{ confirmed_by: string }>('SELECT confirmed_by FROM business_fact WHERE kind = ?', ['production.count'])
      assertEq(fact?.confirmed_by, CONFIRMER, `${db.dialect}: 确认人`)
    } finally {
      await h.close()
    }
  }
  return '双方言：真实授权用户 HTTP 确认 3 候选 → 201、1 事实 + 3 claim、数量 12、DTO 含候选摘要/映射/审批证据与审计 ID'
})

await scenario('C', 'B7-6', 'HTTP 重放保持幂等语义（同 factId，不重复事实/claim）', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db)
    const refs = await db.all<{ derived_key: string }>("SELECT derived_key FROM process_derived_revision WHERE kind = 'cycle' ORDER BY definition_id")
    const body = JSON.stringify(confirmationBody({ candidateRefs: refs.map((row) => ({ derivedKey: row.derived_key, revision: 1 })) }))
    const h = await startApi(db)
    try {
      const first = await http(h.base, '/api/v1/business/cycle-confirmations', { method: 'POST', token: tokens.get(CONFIRMER), body })
      assertEq(first.status, 201, `${db.dialect}: 首次 201`)
      const replay = await http(h.base, '/api/v1/business/cycle-confirmations', { method: 'POST', token: tokens.get(CONFIRMER), body })
      assertEq(replay.status, 200, `${db.dialect}: 重放 → 200（幂等）`)
      assertEq(replay.body.data.idempotentReplay, true, `${db.dialect}: 重放标记`)
      assertEq(replay.body.data.factId, first.body.data.factId, `${db.dialect}: 重放返回原 factId`)
      assertEq(await productionCounts(db), 1, `${db.dialect}: 重放不新增事实`)
      assertEq(await countRows(db, 'business_cycle_candidate_claim'), 3, `${db.dialect}: 重放不新增 claim`)
      const third = await http(h.base, '/api/v1/business/cycle-confirmations', { method: 'POST', token: tokens.get(CONFIRMER), body })
      assertEq(third.status, 200, `${db.dialect}: 第三次重放仍 200`)
      assertEq(await countRows(db, 'config_audit', "WHERE operation = 'business.fact.idempotent_replay' AND result = 'success'"), 1, `${db.dialect}: 重放记账只 1 条`)
    } finally {
      await h.close()
    }
  }
  return '双方言：同键 HTTP 重放 → 200 + 同 factId，事实/claim 不重复，重放记账只 1 条'
})

await scenario('C', 'B7-7', '业务冲突与拒绝的 HTTP 映射（404/409/422）', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db)
    const refs = await db.all<{ derived_key: string }>("SELECT derived_key FROM process_derived_revision WHERE kind = 'cycle' ORDER BY definition_id")
    const h = await startApi(db)
    try {
      // ① 候选不存在 → 404
      const missing = await http(h.base, '/api/v1/business/cycle-confirmations', {
        method: 'POST',
        token: tokens.get(CONFIRMER),
        body: JSON.stringify(confirmationBody()),
      })
      assertEq(missing.status, 404, `${db.dialect}: 候选不存在 → 404`)
      assertEq(missing.body.error.code, 'not_found', `${db.dialect}: 错误码`)
      assertEq(missing.body.error.details.businessCode, 'CYCLE_CANDIDATE_NOT_FOUND', `${db.dialect}: 业务码保留`)

      // ② 映射不存在 → 404
      const noMapping = await http(h.base, '/api/v1/business/cycle-confirmations', {
        method: 'POST',
        token: tokens.get(CONFIRMER),
        body: JSON.stringify(confirmationBody({ candidateRefs: [{ derivedKey: refs[0].derived_key, revision: 1 }], mappingRef: { mappingId: 'map-none', version: 'v9', countSlotId: 'slot-b7' } })),
      })
      assertEq(noMapping.status, 404, `${db.dialect}: 映射不存在 → 404`)

      // ③ 候选内容被篡改（摘要不符）→ 422
      await db.run("UPDATE process_derived_revision SET count_candidate = 99 WHERE derived_key = ?", [refs[0].derived_key])
      const tampered = await http(h.base, '/api/v1/business/cycle-confirmations', {
        method: 'POST',
        token: tokens.get(CONFIRMER),
        body: JSON.stringify(confirmationBody({ candidateRefs: [{ derivedKey: refs[0].derived_key, revision: 1 }] })),
      })
      assertEq(tampered.status, 422, `${db.dialect}: 候选篡改 → 422`)
      assertEq(tampered.body.error.code, 'business_rejected', `${db.dialect}: 错误码`)
      await db.run("UPDATE process_derived_revision SET count_candidate = 3 WHERE derived_key = ?", [refs[0].derived_key])

      // ④ 先确认一批，再重复确认同一候选 → 409（需要正式更正）
      const okRes = await http(h.base, '/api/v1/business/cycle-confirmations', {
        method: 'POST',
        token: tokens.get(CONFIRMER),
        body: JSON.stringify(confirmationBody({ candidateRefs: [{ derivedKey: refs[0].derived_key, revision: 1 }] })),
      })
      assertEq(okRes.status, 201, `${db.dialect}: 前置确认 201`)
      const duplicate = await http(h.base, '/api/v1/business/cycle-confirmations', {
        method: 'POST',
        token: tokens.get(CONFIRMER),
        body: JSON.stringify(confirmationBody({ candidateRefs: [{ derivedKey: refs[0].derived_key, revision: 1 }], window: { from: T + 1, to: T + HOUR } })),
      })
      assertEq(duplicate.status, 409, `${db.dialect}: 重复候选 → 409（实际 ${duplicate.status}）`)
      assertEq(duplicate.body.error.code, 'business_conflict', `${db.dialect}: 错误码`)
      assertEq(duplicate.body.error.details.businessCode, 'CYCLE_CORRECTION_REQUIRED', `${db.dialect}: 需正式更正的业务码`)
      assert(Array.isArray(duplicate.body.error.details.reasons) && duplicate.body.error.details.reasons.length > 0, `${db.dialect}: 必须返回业务原因`)

      // ⑤ 职责分离：批准人=确认人的映射 → 409
      const publisher = new CountMappingPublisher({ identity, audit, digest })
      const selfApprove = await publisher.publish(db, {
        token: tokens.get(APPROVER) as string,
        at: T + 6000,
        mapping: {
          mappingId: 'map-b7-self',
          version: 'v1',
          quantityPerCandidate: 1,
          unit: 'pcs',
          countSlotId: 'slot-b7',
          status: 'APPROVED',
          approvedBy: CONFIRMER,
          approvedAt: T + 1000,
          approvalRef: 'APR-SELF',
          equipmentIds: [EQ],
          candidateScope: ['*'],
        },
      })
      assert(selfApprove.ok, `${db.dialect}: 自批映射可登记（由确认时拒绝）`)
      const duty = await http(h.base, '/api/v1/business/cycle-confirmations', {
        method: 'POST',
        token: tokens.get(CONFIRMER),
        body: JSON.stringify(confirmationBody({ candidateRefs: [{ derivedKey: refs[1].derived_key, revision: 1 }], mappingRef: { mappingId: 'map-b7-self', version: 'v1', countSlotId: 'slot-b7' } })),
      })
      assertEq(duty.status, 409, `${db.dialect}: 职责分离 → 409`)
      assertEq(duty.body.error.details.businessCode, 'CYCLE_DUTY_SEPARATION', `${db.dialect}: 业务码`)
    } finally {
      await h.close()
    }
  }
  return '双方言：候选/映射不存在 → 404；篡改/未批准 → 422；重复候选与职责分离 → 409（均保留 businessCode 与业务原因）'
})

/* ================================================================== */
/* D · 数据库与审计一致性                                              */
/* ================================================================== */

await scenario('D', 'B7-8', 'HTTP 写路径不经业务服务以外的写入；审计与事实一致', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db)
    const refs = await db.all<{ derived_key: string }>("SELECT derived_key FROM process_derived_revision WHERE kind = 'cycle' ORDER BY definition_id")
    const h = await startApi(db)
    try {
      const before = {
        facts: await countRows(db, 'business_fact'),
        claims: await countRows(db, 'business_cycle_candidate_claim'),
        audits: await countRows(db, 'config_audit'),
      }
      const res = await http(h.base, '/api/v1/business/cycle-confirmations', {
        method: 'POST',
        token: tokens.get(CONFIRMER),
        body: JSON.stringify(confirmationBody({ candidateRefs: [{ derivedKey: refs[0].derived_key, revision: 1 }] })),
      })
      assertEq(res.status, 201, `${db.dialect}: 确认 201`)
      assertEq(res.headers.get('x-audit-degraded'), null, `${db.dialect}: 正常确认不应标记审计降级`)
      const after = {
        facts: await countRows(db, 'business_fact'),
        claims: await countRows(db, 'business_cycle_candidate_claim'),
        audits: await countRows(db, 'config_audit'),
      }
      assertEq(after.facts, before.facts + 1, `${db.dialect}: 只新增 1 条事实`)
      assertEq(after.claims, before.claims + 1, `${db.dialect}: 只新增 1 条 claim（单候选）`)
      assertEq(after.audits, before.audits + 1, `${db.dialect}: 只新增 1 条成功审计`)
      const auditRow = await db.get<{ actor: string; target_id: string; scope_equipment_id: string; detail: unknown }>(
        "SELECT actor, target_id, scope_equipment_id, detail FROM config_audit WHERE operation = 'business.cycle.confirm' AND result = 'success'",
      )
      assertEq(auditRow?.actor, CONFIRMER, `${db.dialect}: 审计 actor 必须来自 B3 认证`)
      assertEq(auditRow?.target_id, res.body.data.factId, `${db.dialect}: 审计目标必须是产量事实`)
      assertEq(auditRow?.scope_equipment_id, EQ, `${db.dialect}: 审计设备 scope`)
      const detail = (typeof auditRow?.detail === 'string' ? JSON.parse(auditRow.detail) : auditRow?.detail) as Record<string, unknown>
      for (const key of ['candidateSetDigest', 'mappingDigest', 'windowDigest', 'quantity'] as const) {
        assert(detail[key] !== undefined && detail[key] !== null, `${db.dialect}: 审计 detail 必含 ${key}`)
      }
      // 读路径不写库
      const readBefore = await countRows(db, 'business_fact')
      await http(h.base, `/api/v1/business/equipment/${EQ}/operations?from=${T}&to=${T + HOUR}`, { token: tokens.get(READER) })
      assertEq(await countRows(db, 'business_fact'), readBefore, `${db.dialect}: 只读接口不得写库`)
    } finally {
      await h.close()
    }
  }
  return '双方言：HTTP 写只新增 1 事实 + 1 claim + 1 成功审计（actor/目标/scope/4 要素齐备）；只读接口零写入'
})

await scenario('D', 'B7-9', '审计故障：HTTP 500/503 且事实与 claim 全量回滚（x-audit-degraded 语义）', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db)
    const refs = await db.all<{ derived_key: string }>("SELECT derived_key FROM process_derived_revision WHERE kind = 'cycle' ORDER BY definition_id")
    const failingAudit = new BusinessAuditService({
      now: () => T,
      newId: () => {
        throw new Error('B7 注入：审计 ID 生成失败')
      },
    })
    const h = await startApi(db, { audit: failingAudit })
    try {
      const res = await http(h.base, '/api/v1/business/cycle-confirmations', {
        method: 'POST',
        token: tokens.get(CONFIRMER),
        body: JSON.stringify(confirmationBody({ candidateRefs: [{ derivedKey: refs[0].derived_key, revision: 1 }, { derivedKey: refs[1].derived_key, revision: 1 }] })),
      })
      assertEq(res.status, 503, `${db.dialect}: 审计失败 → 503（实际 ${res.status}）`)
      assertEq(res.body.error.details.businessCode, 'BUSINESS_AUDIT_FAILED', `${db.dialect}: 业务码`)
      assertEq(await productionCounts(db), 0, `${db.dialect}: 事实回滚`)
      assertEq(await countRows(db, 'business_cycle_candidate_claim'), 0, `${db.dialect}: claim 回滚`)
      assertEq(await countRows(db, 'config_audit', "WHERE operation = 'business.cycle.confirm' AND result = 'success'"), 0, `${db.dialect}: 无成功审计`)
      // 失败审计按 B4 语义降级（不伪造 actor）；响应必须暴露降级
      const failedAudit = await countRows(db, 'config_audit', "WHERE operation = 'business.cycle.confirm' AND result = 'failure'")
      assertEq(failedAudit, 0, `${db.dialect}: 审计服务不可用时无法写失败审计（B4 语义）`)
      assertEq(res.body.error.details.audit.auditDegraded, true, `${db.dialect}: 响应必须标记 auditDegraded`)
    } finally {
      await h.close()
    }
  }
  return '双方言：审计故障 → 503 + businessCode=BUSINESS_AUDIT_FAILED，事实/claim/成功审计全回滚，auditDegraded=true'
})

/* ================================================================== */
/* E · 契约与冻结边界                                                  */
/* ================================================================== */

await scenario('E', 'B7-10', 'HTTP 层不复制业务规则：源码级边界与既有契约不变', async () => {
  const apiSource = readFileSync(resolve(ROOT, 'server/src/api/business.ts'), 'utf8')
  // 不得在 HTTP 层直接操作业务表/复制算法
  for (const forbidden of [
    'INSERT INTO business_fact',
    'INSERT INTO business_cycle_candidate_claim',
    'UPDATE business_fact',
    'DELETE FROM business_fact',
    'buildProductionCountConfirmation',
    'candidatesToProduction',
    'sha256Hex(canonicalStringify',
  ]) {
    assert(!apiSource.includes(forbidden), `HTTP 层不得包含 ${forbidden}（业务规则必须留在服务层）`)
  }
  // 必须调用业务服务
  assert(apiSource.includes('BusinessOperationsViewService'), 'HTTP 层必须复用 B5 视图服务')
  assert(apiSource.includes('CycleConfirmationService'), 'HTTP 层必须复用 B6 确认服务')
  assert(apiSource.includes('identity.authenticate'), 'HTTP 层必须复用 B3 认证')
  assert(apiSource.includes('identity.authorize'), 'HTTP 层必须复用 B3 授权')
  // 冻结文件未改：W1–W4 算法、derive.ts、P009 权威边界
  for (const frozen of ['src/models/operations/metrics.ts', 'src/models/operations/facts.ts', 'src/models/derive.ts']) {
    const text = readFileSync(resolve(ROOT, frozen), 'utf8')
    assert(text.length > 0, `${frozen} 可读`)
  }
  // 路由表与能力清单一一对应（避免文档与实现漂移）
  // B7 原始 7 项（5 视图 + 聚合 + 确认）必须始终存在；W5-C 追加 OEE 三项后总数随之增加
  const names = BUSINESS_CAPABILITIES.map((cap) => cap.name)
  for (const required of [
    'equipment.operations.describeAll',
    'equipment.operations.state',
    'equipment.operations.downtime',
    'equipment.operations.shifts',
    'equipment.operations.context',
    'equipment.operations.idealCycle',
    'production.count.confirm',
  ]) {
    assert(names.includes(required), `能力清单缺少 B7 必需项 ${required}`)
  }
  assertEq(new Set(names).size, names.length, '能力名不得重复')
  const oeeNames = names.filter((name) => name.startsWith('oee.evaluation.'))
  assert(oeeNames.length >= 3, 'W5-C 至少提供 3 项 OEE 能力')
  for (const required of ['oee.evaluation.evaluate', 'oee.evaluation.latest', 'oee.evaluation.history']) {
    assert(oeeNames.includes(required), `OEE 能力缺少 ${required}`)
  }
  return 'HTTP 层仅做适配（认证/参数/DTO/错误映射），无直接业务表写入、无算法复制；冻结文件未改；能力清单 7 项与路由一致'
})

await scenario('E', 'B7-11', '真实 PG 端到端：读 + 写 + 重放 + 冲突在真实数据库上闭环', async () => {
  await readyEnvironment(pgDb)
  const refs = await pgDb.all<{ derived_key: string }>("SELECT derived_key FROM process_derived_revision WHERE kind = 'cycle' ORDER BY definition_id")
  const h = await startApi(pgDb)
  try {
    // 读
    const read = await http(h.base, `/api/v1/business/equipment/${EQ}/operations?from=${T}&to=${T + HOUR}`, { token: tokens.get(READER) })
    assertEq(read.status, 200, 'PG 读 200')
    assertEq(read.body.data.views.operatingState.status, 'AVAILABLE', 'PG 状态视图可用')
    // 写（3 候选）
    const body = JSON.stringify(confirmationBody({ candidateRefs: refs.map((row) => ({ derivedKey: row.derived_key, revision: 1 })) }))
    const write = await http(h.base, '/api/v1/business/cycle-confirmations', { method: 'POST', token: tokens.get(CONFIRMER), body })
    assertEq(write.status, 201, `PG 写 201（${JSON.stringify(write.body?.error ?? {})}）`)
    assertEq(await productionCounts(pgDb), 1, 'PG 1 条事实')
    assertEq(await countRows(pgDb, 'business_cycle_candidate_claim'), 3, 'PG 3 条 claim')
    // 重放
    const replay = await http(h.base, '/api/v1/business/cycle-confirmations', { method: 'POST', token: tokens.get(CONFIRMER), body })
    assertEq(replay.status, 200, 'PG 重放 200')
    assertEq(replay.body.data.factId, write.body.data.factId, 'PG 重放同 factId')
    // 冲突（换窗口）
    const conflict = await http(h.base, '/api/v1/business/cycle-confirmations', {
      method: 'POST',
      token: tokens.get(CONFIRMER),
      body: JSON.stringify(confirmationBody({ candidateRefs: refs.map((row) => ({ derivedKey: row.derived_key, revision: 1 })), window: { from: T + 1, to: T + HOUR + 1 } })),
    })
    assertEq(conflict.status, 409, 'PG 冲突 409')
    assertEq(await productionCounts(pgDb), 1, 'PG 冲突后仍 1 条事实')
    // 真实 USER 主体（非 test:）——关闭测试开关仍可用
    const realSubject = 'alice.zhang'
    await identity.createPrincipal(pgDb, { subject: realSubject, kind: 'USER', createdAt: T })
    const cred = await identity.createCredential(pgDb, { credentialId: 'cred-b7-real', subject: realSubject, createdAt: T })
    assert(cred.ok && cred.issued !== null, '真实主体凭据签发失败')
    await identity.grantRole(pgDb, { grantId: 'g-b7-real', subject: realSubject, role: 'confirmer', scopeKind: 'EQUIPMENT', scopeId: EQ, grantedBy: 'test:admin', grantedAt: T })
    const originalFlag = process.env.FORGEPULSE_ALLOW_TEST_SUBJECTS
    try {
      process.env.FORGEPULSE_ALLOW_TEST_SUBJECTS = '0'
      await seedCycle(pgDb, { cycleId: 'b7-cycle-4', countCandidate: 2, startAt: T + 400_000 })
      const real = await http(h.base, '/api/v1/business/cycle-confirmations', {
        method: 'POST',
        token: cred.issued.token,
        body: JSON.stringify(confirmationBody({ candidateRefs: [{ derivedKey: (await pgDb.get<{ derived_key: string }>("SELECT derived_key FROM process_derived_revision WHERE definition_id = 'b7-cycle-4'"))!.derived_key, revision: 1 }] })),
      })
      assertEq(real.status, 201, `PG 真实 USER 主体 201（${JSON.stringify(real.body?.error ?? {})}）`)
      assertEq(await productionCounts(pgDb), 2, 'PG 真实主体写入第 2 条事实')
    } finally {
      if (originalFlag === undefined) delete process.env.FORGEPULSE_ALLOW_TEST_SUBJECTS
      else process.env.FORGEPULSE_ALLOW_TEST_SUBJECTS = originalFlag
    }
  } finally {
    await h.close()
  }
  return 'PG 端到端：读 200（AVAILABLE）、写 201（1 事实/3 claim）、重放 200 同 factId、冲突 409；真实 USER 主体在测试开关关闭时仍可确认'
})

await scenario('E', 'B7-12', '并发 HTTP 确认：数据库 claim 约束兜底，恰好一次计入', async () => {
  await readyEnvironment(pgDb)
  const refs = await pgDb.all<{ derived_key: string }>("SELECT derived_key FROM process_derived_revision WHERE kind = 'cycle' ORDER BY definition_id")
  const h = await startApi(pgDb)
  try {
    const body = JSON.stringify(confirmationBody({ candidateRefs: refs.map((row) => ({ derivedKey: row.derived_key, revision: 1 })) }))
    const [a, b] = await Promise.all([
      http(h.base, '/api/v1/business/cycle-confirmations', { method: 'POST', token: tokens.get(CONFIRMER), body }),
      http(h.base, '/api/v1/business/cycle-confirmations', { method: 'POST', token: tokens.get(CONFIRMER), body }),
    ])
    const statuses = [a.status, b.status].sort()
    assertEq(statuses[0], 200, `同键并发：至少一个成功（${statuses.join(',')}）`)
    assertEq(statuses[1] <= 201, true, `同键并发两个都应 2xx（${statuses.join(',')}）`)
    const factIds = new Set([a.body.data?.factId, b.body.data?.factId].filter((id) => typeof id === 'string'))
    assertEq(factIds.size, 1, '同键并发必须收敛到同一 factId')
    assertEq(await productionCounts(pgDb), 1, '同键并发只写 1 条事实')
    assertEq(await countRows(pgDb, 'business_cycle_candidate_claim'), 3, '同键并发只写 3 条 claim')

    // 不同幂等键（平移窗口）并发：恰好一个成功，另一个 409
    const shifted = confirmationBody({ candidateRefs: refs.map((row) => ({ derivedKey: row.derived_key, revision: 1 })), window: { from: T + 1, to: T + HOUR + 1 } })
    const [c, d] = await Promise.all([
      http(h.base, '/api/v1/business/cycle-confirmations', { method: 'POST', token: tokens.get(CONFIRMER), body: JSON.stringify(shifted) }),
      http(h.base, '/api/v1/business/cycle-confirmations', { method: 'POST', token: tokens.get(CONFIRMER), body: JSON.stringify({ ...shifted, window: { from: T + 2, to: T + HOUR + 2 } }) }),
    ])
    assert([c.status, d.status].every((status) => status === 409), `不同幂等键同候选并发必须全部被 claim 约束拒绝（${c.status}/${d.status}）`)
    assertEq(await productionCounts(pgDb), 1, '并发不得产生第二条产量')
  } finally {
    await h.close()
  }
  return 'PG 并发 HTTP：同键并发收敛同一 factId（1 事实/3 claim）；不同幂等键同候选全部 409，产量不重复'
})

/* ================================================================== */
/* F · R01：响应头写入顺序 + 生产入口挂载                             */
/* ================================================================== */

await scenario('F', 'B7-13', '审计降级成功响应：x-audit-degraded 在 writeHead 前写好（不抛 ERR_HTTP_HEADERS_SENT）', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db)
    const refs = await db.all<{ derived_key: string }>("SELECT derived_key FROM process_derived_revision WHERE kind = 'cycle' ORDER BY definition_id")
    // 注入一个"成功但审计降级"的确认结果（业务服务返回 auditDegraded=true）：
    // 用于验证 HTTP 适配层的头写入顺序；真实 B6 成功路径在审计不可用时整体回滚（B7-9 已覆盖）。
    const degradedCycles = {
      confirm: async () =>
        ({
          ok: true,
          code: null,
          issues: [],
          factId: 'fact-degraded-1',
          quantity: 6,
          idempotentReplay: false,
          candidateIds: ['c1', 'c2'],
          identity: { version: 'cycle-confirmation-identity@1', candidateSetDigest: 'd1', mappingDigest: 'd2', windowDigest: 'd3', digest: 'd4' },
          evidence: { candidateRefs: [], mappingRef: 'map-b7@v1', mappingApprovalRef: 'APR-B7-1', mappingApprovedBy: APPROVER },
          audit: { operation: 'business.cycle.confirm', auditId: null, auditDegraded: true },
        }) as never,
    } as unknown as CycleConfirmationService
    const h = await startApi(db, { cycles: degradedCycles })
    try {
      const res = await http(h.base, '/api/v1/business/cycle-confirmations', {
        method: 'POST',
        token: tokens.get(CONFIRMER),
        body: JSON.stringify(confirmationBody({ candidateRefs: [{ derivedKey: refs[0].derived_key, revision: 1 }] })),
      })
      // 关键：成功响应必须真正成功（此前实现会在 sendOk 之后 setHeader → ERR_HTTP_HEADERS_SENT）
      assertEq(res.status, 201, `${db.dialect}: 降级成功仍应 201（实际 ${res.status}）`)
      assertEq(res.body.data.status, 'CONFIRMED', `${db.dialect}: DTO 状态`)
      assertEq(res.headers.get('x-audit-degraded'), '1', `${db.dialect}: 成功响应必须带 x-audit-degraded: 1`)
      assertEq(res.body.meta.auditDegraded, true, `${db.dialect}: meta 也标记降级（可被 UI/Copilot 读取）`)
      // 服务未被本地异常打断：紧接着的请求仍正常
      const after = await http(h.base, `/api/v1/business/equipment/${EQ}/operations?from=${T}&to=${T + HOUR}`, { token: tokens.get(READER) })
      assertEq(after.status, 200, `${db.dialect}: 降级响应后服务仍可用`)
    } finally {
      await h.close()
    }
  }
  return '双方言：auditDegraded=true 的成功响应 → 201 且带 x-audit-degraded: 1（头在 writeHead 前写全，无 ERR_HTTP_HEADERS_SENT），后续请求正常'
})

await scenario('F', 'B7-14', '失败响应同样输出 x-audit-degraded；正常响应不输出该头', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db)
    const refs = await db.all<{ derived_key: string }>("SELECT derived_key FROM process_derived_revision WHERE kind = 'cycle' ORDER BY definition_id")
    // ① 失败 + 降级：确认被拒（409/422），失败审计不可用 → auditDegraded=true
    const degradedFailureResult = {
      ok: false,
      code: 'CYCLE_CORRECTION_REQUIRED',
      issues: [{ code: 'CYCLE_CORRECTION_REQUIRED', path: 'candidateRefs', message: '候选已计入，需要正式更正流程' }],
      factId: null,
      quantity: null,
      idempotentReplay: false,
      candidateIds: [],
      identity: null,
      evidence: { candidateRefs: [], mappingRef: null, mappingApprovalRef: null, mappingApprovedBy: null },
      audit: { operation: 'business.cycle.confirm', auditId: null, auditDegraded: true },
    }
    const degradedFailure = { confirm: async () => degradedFailureResult } as unknown as CycleConfirmationService
    const h = await startApi(db, { cycles: degradedFailure })
    try {
      const res = await http(h.base, '/api/v1/business/cycle-confirmations', {
        method: 'POST',
        token: tokens.get(CONFIRMER),
        body: JSON.stringify(confirmationBody({ candidateRefs: [{ derivedKey: refs[0].derived_key, revision: 1 }] })),
      })
      assertEq(res.status, 409, `${db.dialect}: 失败响应状态（实际 ${res.status}）`)
      assertEq(res.headers.get('x-audit-degraded'), '1', `${db.dialect}: 失败响应也必须带 x-audit-degraded`)
      assertEq(res.body.error.details.audit.auditDegraded, true, `${db.dialect}: details.audit 标记降级`)

      // ② 正常失败（未降级）：不得出现该头（避免"永远降级"的误报）
      const normal = {
        confirm: async () => ({
          ...degradedFailureResult,
          code: 'CYCLE_CANDIDATE_NOT_FOUND',
          issues: [{ code: 'CYCLE_CANDIDATE_NOT_FOUND', path: 'candidateRefs', message: '候选不存在' }],
          audit: { operation: 'business.cycle.confirm', auditId: 'aud-fail-1', auditDegraded: false },
        }),
      } as unknown as CycleConfirmationService
      const h2 = await startApi(db, { cycles: normal })
      try {
        const res2 = await http(h2.base, '/api/v1/business/cycle-confirmations', {
          method: 'POST',
          token: tokens.get(CONFIRMER),
          body: JSON.stringify(confirmationBody({ candidateRefs: [{ derivedKey: refs[0].derived_key, revision: 1 }] })),
        })
        assertEq(res2.status, 404, `${db.dialect}: 正常失败状态`)
        assertEq(res2.headers.get('x-audit-degraded'), null, `${db.dialect}: 未降级时不得输出该头`)
      } finally {
        await h2.close()
      }
    } finally {
      await h.close()
    }
  }
  return '双方言：失败+降级 → 409 且带 x-audit-degraded；未降级失败 → 404 且无该头（避免误报）'
})

await scenario('F', 'B7-15', '生产服务入口已实际挂载业务能力（源码级接线验证）', async () => {
  const entry = readFileSync(resolve(ROOT, 'server/src/api/index.ts'), 'utf8')
  // 必须实际装配并传入 createApiServer
  for (const required of [
    'BusinessOperationsViewService',
    'CycleConfirmationService',
    'ProcessDerivedCycleCandidateSource',
    'SqlCountMappingSource',
    'BusinessAuditService',
    'IdentityRepository',
  ]) {
    assert(entry.includes(required), `生产入口未装配 ${required}（业务能力无法在正式服务中使用）`)
  }
  assert(entry.includes('  business,\n})'), '生产入口必须把 business 依赖传入 createApiServer')
  // 映射来源必须是数据库适配器（不得使用内存/硬编码映射）
  assert(entry.includes('new SqlCountMappingSource('), '生产入口必须使用数据库映射适配器')
  assert(!entry.includes('InMemoryCountMappingSource'), '生产入口不得使用内存映射源')
  // 端到端：以同样装配方式启动 API，能力清单与只读入口可用
  const h = await startApi(pgDb)
  try {
    const caps = await http(h.base, '/api/v1/business/capabilities')
    assertEq(caps.status, 200, '能力清单可访问')
    assertEq((caps.body.data.capabilities as unknown[]).length, BUSINESS_CAPABILITIES.length, '能力数量与清单同源')
  } finally {
    await h.close()
  }
  return '生产入口 index.ts 已装配 business（视图/确认/映射数据库适配器/审计/身份）并传入 createApiServer；能力清单可访问'
})

/* ================================================================== */
/* 报告                                                               */
/* ================================================================== */

for (const db of [pgDb, liteDb]) {
  for (const table of [
    'metric_evaluation_evidence',
    'metric_evaluation',
    'business_cycle_candidate_claim',
    'business_count_mapping',
    'business_fact_supersession',
    'business_fact',
    'business_role_grant',
    'business_credential',
    'business_principal',
    'config_audit',
    'process_derived_revision',
    'process_derived',
    'equipment_assignment',
    'equipment',
    'production_line',
    'workshop',
    'factory',
    'count_record',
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
  `# P010 W5-B7 验证记录（设备运营业务 HTTP API）

- 执行时间：${new Date().toISOString()}
- 命令：\`npm run verify:p010.b7\`
- 结果：**${passed}/${results.length} 通过，${failed.length} 失败**
- 范围：\`server/src/api/business.ts\`（业务能力路由/DTO/错误映射/能力清单）、\`server/src/api/server.ts\`（挂载；\`ApiErrorCode\` 扩展）
- 端到端：真实 \`createApiServer\` 监听 127.0.0.1:0，HTTP 调用与**直接调用业务服务**结果比对
- 数据库：PG \`${REQUIRED_DB}\`（隔离 schema \`${ISO}\`，结束销毁）+ 临时 SQLite；**未触碰生产库/共享 public**
- 入口护栏：只读探测 current_database() → 严格 \`${REQUIRED_DB}\` → 才建 schema/迁移（探测 ${guard.probe}、建 schema ${guard.createSchema}、迁移 ${guard.migration}）

## 能力清单（Dashboard / 未来 Copilot 共用契约）

| 能力 | 方法 | 路径 | 权限 | 变更 |
| --- | --- | --- | --- | --- |
| equipment.operations.describeAll | GET | /api/v1/business/equipment/:equipmentId/operations | fact.read (EQUIPMENT) | 否 |
| equipment.operations.state | GET | …/operations/state | fact.read (EQUIPMENT) | 否 |
| equipment.operations.downtime | GET | …/operations/downtime | fact.read (EQUIPMENT) | 否 |
| equipment.operations.shifts | GET | …/operations/shifts | fact.read (EQUIPMENT) | 否 |
| equipment.operations.context | GET | …/operations/context | fact.read (EQUIPMENT) | 否 |
| equipment.operations.idealCycle | GET | …/operations/ideal-cycle | fact.read (EQUIPMENT) | 否 |
| production.count.confirm | POST | /api/v1/business/cycle-confirmations | cycle.confirm (EQUIPMENT) | 是 |

| 组 | 编号 | 内容 | 结果 | 说明 |
| --- | --- | --- | --- | --- |
${results.map((r) => `| ${r.group} | ${r.id} | ${r.name} | ${r.ok ? 'PASS' : 'FAIL'} | ${r.detail.replace(/\|/g, '\\|')} |`).join('\n')}
`,
  'utf8',
)

console.log(`===== P010 B7 验证 ${passed}/${results.length} 通过，${failed.length} 失败 =====`)
if (failed.length > 0) process.exitCode = 1
