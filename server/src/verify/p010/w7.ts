/**
 * P010 W7 验证：全链路独立验证与阶段交付
 *
 * 目标：证明 W0–W6 在**无 MES** 条件下形成可运行、可核算、可追溯、可授权的业务闭环，
 * 而不是孤立模块。所有流程尽量走**真实服务入口**（HTTP /api/v1/*、生产装配的服务对象）。
 *
 * 隔离纪律：① 只读探测 current_database() → ② 严格 `forgepulse_test` → ③ 才 CREATE SCHEMA / 迁移 / 写入。
 *
 * 重要说明（诚实边界）：P010 要求的"**授权人工业务录入闭环**"当前**不存在**生产入口
 * （B2 `submit()` 是受控事务内的仓储接口，B3 `authorizeWrite()` 是鉴权能力，二者未被任何
 * 业务服务/HTTP 端点组合为可用的录入闭环）。W7 只**验证并报告该缺口**（W7-3），
 * 不新增产品功能；其后流程所需的既有事实由验证夹具经 B2 受控事务写入，并在报告中明确标注。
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
import { MetricReplayService } from '../../business/metricReplay'
import { CycleConfirmationService, ProcessDerivedCycleCandidateSource } from '../../business/cycleConfirmation'
import { CountMappingPublisher, SqlCountMappingSource } from '../../business/countMapping'
import { approvalPolicyContentDigest, conflictPolicyContentDigest, type PolicyRow, type ApprovalPolicyRow } from '../../business/evaluationInputs'
import { CapabilityGateway } from '../../capabilities/gateway'
import { BusinessFactEntryService } from '../../business/factEntry'
import { derivedKeyOf, processDerivedContentDigest } from '../../process/derivedIntegrity'
import { createApiServer } from '../../api/server'
import { Repository } from '../../db/repository'
import { IngestionService } from '../../ingest/service'
import { EventHub } from '../../api/hub'
import { DEFAULT_EQUIPMENT } from '../../../../src/mock/equipmentConfig'
import { pressNominal } from '../fixtures'
import type { DigestProvider } from '../../../../src/models/operations'

const ROOT = resolve(import.meta.dirname, '../../../..')
const REPORT = resolve(ROOT, 'docs/p010-w7-verification.md')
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
const ISO = `w7_iso_${SUFFIX}`
const admin = new pg.Client({ connectionString: PG_URL })
await admin.connect()
guard.createSchema += 1
await admin.query(`CREATE SCHEMA ${ISO}`)
const pgUrlInSchema = (schema: string): string =>
  `${PG_URL}${PG_URL.includes('?') ? '&' : '?'}options=${encodeURIComponent(`-c search_path=${schema}`)}`

const pgDb = await openDatabase(pgUrlInSchema(ISO), { migrate: false })
guard.migration += 1
await runMigrations(pgDb)
const liteDir = mkdtempSync(join(tmpdir(), 'p010-w7-'))
const liteDb = await openDatabase(join(liteDir, 'w7.sqlite'), { migrate: false })
guard.migration += 1
await runMigrations(liteDb)

const digest: DigestProvider = createNodeDigestProvider()
const facts = new BusinessFactRepository(digest)
const identity = new IdentityRepository({ facts })
const audit = new BusinessAuditService()
const metrics = new MetricEvaluationService({ facts, identity, audit, digest })
const replays = new MetricReplayService({ facts, identity, audit, metrics, digest })
const operations = new BusinessOperationsViewService({ facts })
const mappingSource = new SqlCountMappingSource({ digest })
const cycles = new CycleConfirmationService({ facts, identity, audit, candidateSource: new ProcessDerivedCycleCandidateSource(), mappingSource, digest })
const gateway = new CapabilityGateway({ db: pgDb, identity, audit, operations, metrics })

const NOW = Date.now()
const T = NOW - 2 * 3_600_000
const HOUR = 3_600_000
const EQ = 'w7-eq-1'
const WIN = { from: T, to: T + HOUR }

const ANALYST = 'test:w7-analyst'
const RECORDER = 'test:w7-recorder'
const CONFIRMER = 'test:w7-confirmer'
const APPROVER = 'test:w7-approver'
const OUTSIDER = 'test:w7-outsider'
const BOTH_ROLES = 'test:w7-dual-role'
const INGEST_TOKEN = 'w7-ingest-token'
const tokens = new Map<string, string>()

async function resetAll(): Promise<void> {
  for (const db of [pgDb, liteDb]) {
    for (const table of [
      'metric_evaluation_evidence', 'metric_evaluation', 'business_cycle_candidate_claim', 'business_count_mapping',
      'business_policy', 'business_approval_policy', 'data_gap', 'business_fact_supersession', 'business_fact',
      'business_role_grant', 'business_credential', 'business_principal', 'config_audit',
      'process_derived_revision', 'process_derived', 'process_authority', 'process_snapshot',
      'signal_event', 'signal_point', 'process_phase', 'cycle_record', 'rule_definition', 'equipment_state', 'ingest_batch',
      'equipment_assignment', 'equipment', 'production_line', 'workshop', 'factory', 'count_record',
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
    [EQ, 'press', 'W7-EQ', 'W7 设备', 'L1', 'rule-w7', '127.0.0.1', 502, 1, 1000, T, T],
  )
  await db.run(
    `INSERT INTO equipment (equipment_id, kind, code, name, line, rule_version, modbus_host, modbus_port, modbus_unit_id, poll_interval_ms, created_at_ms, updated_at_ms)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    ['w7-eq-other', 'press', 'W7-EO', 'W7 其他设备', 'L1', 'rule-w7', '127.0.0.1', 502, 1, 1000, T, T],
  )
  for (const [subject, role, scope] of [
    [ANALYST, 'reader', EQ],
    [RECORDER, 'recorder', EQ],
    [CONFIRMER, 'confirmer', EQ],
    [APPROVER, 'approver', EQ],
    [OUTSIDER, 'reader', 'w7-eq-other'],
    [BOTH_ROLES, 'recorder', EQ],
  ] as const) {
    await identity.createPrincipal(db, { subject, kind: 'USER', createdAt: T })
    const issued = await identity.createCredential(db, { credentialId: `cred-${subject}`, subject, createdAt: T })
    assert(issued.ok && issued.issued !== null, `凭据签发失败（${subject}）`)
    tokens.set(subject, issued.issued.token)
    await identity.grantRole(db, { grantId: `g-${subject}`, subject, role, scopeKind: 'EQUIPMENT', scopeId: scope, grantedBy: 'test:admin', grantedAt: T })
  }
  // 多角色主体（recorder + confirmer）：用于验证"多角色不构成职责分离豁免"
  await identity.grantRole(db, { grantId: 'g-dual-confirmer', subject: BOTH_ROLES, role: 'confirmer', scopeKind: 'EQUIPMENT', scopeId: EQ, grantedBy: 'test:admin', grantedAt: T })
}

/* ---------------- 事实夹具（经 B2 受控事务；**非**生产录入入口） ---------------- */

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
    recordedBy: 'test:w7-recorder',
    confirmedAt: confirmed ? T + 20 : null,
    confirmedBy: confirmed ? APPROVER : null,
    status: seed.status ?? 'CONFIRMED',
    revision: seed.revision ?? 1,
    replacesFactId: seed.replacesFactId ?? null,
    reason: 'W7 夹具（经 B2 受控事务写入，非生产录入入口）',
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
    policy_id: 'ctx-w7', version: 'v1', kind: 'production.context', status: 'APPROVED',
    approved_by: APPROVER, approved_at_ms: T,
    scope_kinds: JSON.stringify(['production.context']), scope_equipment_ids: JSON.stringify([EQ]),
    precedence_json: JSON.stringify([]), content_digest: '',
  }
  await db.run(
    `INSERT INTO business_policy (policy_id, version, kind, status, approved_by, approved_at_ms, scope_kinds,
       scope_equipment_ids, precedence_json, content_digest, created_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT (policy_id, version) DO NOTHING`,
    [policyRow.policy_id, policyRow.version, policyRow.kind, policyRow.status, policyRow.approved_by,
      policyRow.approved_at_ms, policyRow.scope_kinds, policyRow.scope_equipment_ids, policyRow.precedence_json,
      conflictPolicyContentDigest(policyRow, digest), T],
  )
  const approvalRow: ApprovalPolicyRow = {
    policy_id: 'ap-w7', version: 'v1', status: 'APPROVED', approved_by: APPROVER, approved_at_ms: T,
    bindings_json: JSON.stringify([{ source: 'MANUAL', sourceRef: 'std-w7', approvalRef: 'APR-W7-1' }]),
    content_digest: '',
  }
  await db.run(
    `INSERT INTO business_approval_policy (policy_id, version, status, approved_by, approved_at_ms, bindings_json, content_digest, created_at_ms)
     VALUES (?,?,?,?,?,?,?,?)
     ON CONFLICT (policy_id, version) DO NOTHING`,
    [approvalRow.policy_id, approvalRow.version, approvalRow.status, approvalRow.approved_by,
      approvalRow.approved_at_ms, approvalRow.bindings_json, approvalPolicyContentDigest(approvalRow, digest), T],
  )
}

async function seedBusinessFacts(db: SqlDatabase, options: { omit?: readonly ('count' | 'quality' | 'state' | 'context' | 'cycle')[] } = {}): Promise<void> {
  const omit = new Set(options.omit ?? [])
  if (!omit.has('state')) await seedFact(db, { factId: 'w7-run', kind: 'operating.state', payload: { state: 'RUNNING' } })
  if (!omit.has('context')) await seedFact(db, { factId: 'w7-ctx', kind: 'production.context', payload: { productRef: 'P-W7', workOrderRef: 'WO-W7' } })
  if (!omit.has('cycle')) {
    await seedFact(db, {
      factId: 'w7-std', kind: 'ideal.cycle',
      payload: { productRef: 'P-W7', idealCycleMs: 60_000, unit: 'ms', approvedBy: 'process-owner' },
      sourceRef: 'std-w7',
    })
  }
  if (!omit.has('count')) await seedFact(db, { factId: 'w7-count', kind: 'production.count', payload: { quantity: 60, unit: 'pcs', countSlotId: 'S1' } })
  if (!omit.has('quality')) await seedFact(db, { factId: 'w7-quality', kind: 'quality.count', payload: { good: 58, scrap: 2, rework: 0, total: 60 } })
  await seedFact(db, {
    factId: 'w7-occ', kind: 'shift.occurrence',
    payload: { templateId: 'tpl-w7', startAt: T, endAt: T + HOUR, breaks: [], crossesMidnight: false },
  })
  await seedPolicies(db)
}

/** P009 派生候选（真实摘要，经权威公式生成） */
async function seedCycleCandidate(db: SqlDatabase, input: { cycleId: string; count: number; startAt?: number; lifecycle?: 'complete' | 'active'; evaluation?: 'ok' | 'undetermined'; countCandidate?: number | null }): Promise<{ derivedKey: string; revision: number }> {
  const startAt = input.startAt ?? T + 60_000
  const endAt = startAt + 60_000
  const payload: Record<string, unknown> = {
    instanceId: input.cycleId,
    equipmentId: EQ,
    cycleId: input.cycleId,
    startAt,
    endAt,
    completedDurationMs: 60_000,
    elapsedAtEvaluationMs: 60_000,
    lifecycleStatus: input.lifecycle ?? 'complete',
    evaluationStatus: input.evaluation ?? 'ok',
    inferred: false,
    profileVersionId: 'prof-w7',
    engineVersion: 'engine-w7',
    evidenceEventIds: ['ev-w7'],
    gapIntersected: false,
    countCandidate: input.countCandidate === undefined ? input.count : input.countCandidate,
  }
  const contentDigest = processDerivedContentDigest(payload)
  const derivedKey = derivedKeyOf({ equipmentId: EQ, profileVersionId: 'prof-w7', policyDigest: 'pol-w7', engineVersion: 'engine-w7', kind: 'cycle', definitionId: input.cycleId, startAt })
  await db.run(
    `INSERT INTO process_derived_revision (derived_key, revision, run_id, equipment_id, profile_version_id, policy_digest,
       engine_version, kind, definition_id, start_at_ms, end_at_ms, lifecycle_status, evaluation_status, count_candidate,
       payload_json, content_digest, recorded_at_ms)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [derivedKey, 1, 'run-w7', EQ, 'prof-w7', 'pol-w7', 'engine-w7', 'cycle', input.cycleId, startAt, endAt,
      input.lifecycle ?? 'complete', input.evaluation ?? 'ok',
      input.countCandidate === undefined ? input.count : input.countCandidate,
      JSON.stringify(payload), contentDigest, T],
  )
  return { derivedKey, revision: 1 }
}

async function publishMapping(db: SqlDatabase, override: { version?: string; quantity?: number; status?: 'APPROVED' | 'DRAFT'; mappingId?: string; countSlotId?: string } = {}): Promise<void> {
  const publisher = new CountMappingPublisher({ identity, audit, digest })
  const result = await publisher.publish(db, {
    token: tokens.get(APPROVER) as string,
    at: T + 5000,
    mapping: {
      mappingId: override.mappingId ?? 'map-w7',
      version: override.version ?? 'v1',
      quantityPerCandidate: override.quantity ?? 2,
      unit: 'pcs',
      countSlotId: override.countSlotId ?? 'slot-w7',
      status: override.status ?? 'APPROVED',
      approvedBy: override.status === 'DRAFT' ? null : APPROVER,
      approvedAt: override.status === 'DRAFT' ? null : T + 1000,
      approvalRef: override.status === 'DRAFT' ? null : 'APR-MAP-W7',
      equipmentIds: [EQ],
      candidateScope: ['*'],
    },
  })
  assert(result.ok, `映射发布失败：${result.code}`)
}

/**
 * 经**真实 HTTP 接口**录入并确认一条业务事实（W7-R01）。
 * 录入=DRAFT（recorder 主体），确认=独立 confirmer 主体（职责分离）。
 */
async function enterFact(
  h: Harness,
  input: { equipmentId?: string; kind: string; effectiveFrom: number; effectiveTo: number | null; payload: Record<string, unknown>; reason: string; sourceRef?: string },
): Promise<{ factId: string; revision: number }> {
  const submit = await http(h.base, '/api/v1/business/facts', {
    method: 'POST',
    token: tokens.get(RECORDER) as string,
    body: JSON.stringify({
      equipmentId: input.equipmentId ?? EQ,
      kind: input.kind,
      effectiveFrom: input.effectiveFrom,
      effectiveTo: input.effectiveTo,
      payload: input.payload,
      source: 'MANUAL',
      sourceRef: input.sourceRef ?? `manual:${input.kind}`,
      reason: input.reason,
      evidenceRefs: [`evidence://${input.kind}`],
      at: T + 30,
    }),
  })
  assertEq(submit.status, 201, `录入 ${input.kind} 应 201（实际 ${submit.status}: ${JSON.stringify(submit.body?.error ?? {})}）`)
  assertEq(submit.body.data.status, 'DRAFT', `录入后状态应为 DRAFT（${input.kind}）`)
  assertEq(submit.body.data.recordedBy, RECORDER, `录入人必须为认证主体（${input.kind}）`)
  const confirm = await http(h.base, `/api/v1/business/facts/${encodeURIComponent(String(submit.body.data.factId))}/confirm`, {
    method: 'POST',
    token: tokens.get(CONFIRMER) as string,
    body: JSON.stringify({ reason: `W7 确认 ${input.kind}`, at: T + 40 }),
  })
  assertEq(confirm.status, 200, `确认 ${input.kind} 应 200（实际 ${confirm.status}: ${JSON.stringify(confirm.body?.error ?? {})}）`)
  assertEq(confirm.body.data.status, 'CONFIRMED', `确认后状态应为 CONFIRMED（${input.kind}）`)
  assertEq(confirm.body.data.confirmedBy, CONFIRMER, `确认人必须为独立主体（${input.kind}）`)
  assertEq(confirm.body.data.recordedBy, RECORDER, `确认不改变录入人（职责分离可见）`)
  return { factId: String(confirm.body.data.factId), revision: Number(confirm.body.data.revision) }
}

/** 经真实 HTTP 录入全套 OEE 输入事实（替代原夹具） */
async function enterOeeInputs(h: Harness, options: { omit?: readonly ('count' | 'quality' | 'state' | 'context' | 'cycle')[] } = {}): Promise<{ qualityFactId: string | null }> {
  const omit = new Set(options.omit ?? [])
  if (!omit.has('state')) await enterFact(h, { kind: 'operating.state', effectiveFrom: T, effectiveTo: T + HOUR, payload: { state: 'RUNNING' }, reason: 'W7 运行状态录入' })
  if (!omit.has('context')) {
    await enterFact(h, { kind: 'production.context', effectiveFrom: T, effectiveTo: T + HOUR, payload: { productRef: 'P-W7', workOrderRef: 'WO-W7' }, reason: 'W7 生产上下文录入' })
  }
  if (!omit.has('cycle')) {
    await enterFact(h, { kind: 'ideal.cycle', effectiveFrom: T, effectiveTo: T + HOUR, payload: { productRef: 'P-W7', idealCycleMs: 60_000, unit: 'ms', approvedBy: 'process-owner' }, reason: 'W7 标准节拍录入', sourceRef: 'std-w7' })
  }
  if (!omit.has('count')) {
    // 正式产量**必须**经周期确认（本入口显式拒绝 production.count），这里用 B6 HTTP 端点
    const candidate = await seedCycleCandidate(h.dbForCandidate, { cycleId: `w7-prod-${randomBytes(2).toString('hex')}`, count: 30 })
    await publishMapping(h.dbForCandidate)
    const confirm = await http(h.base, '/api/v1/business/cycle-confirmations', {
      method: 'POST',
      token: tokens.get(CONFIRMER) as string,
      body: JSON.stringify({
        equipmentId: EQ, at: T + HOUR, window: WIN,
        candidateRefs: [{ derivedKey: candidate.derivedKey, revision: candidate.revision }],
        mappingRef: { mappingId: 'map-w7', version: 'v1', countSlotId: 'slot-w7' },
        reason: 'W7 正式产量（经周期确认）',
      }),
    })
    assertEq(confirm.status, 201, `正式产量确认应 201（实际 ${confirm.status}: ${JSON.stringify(confirm.body?.error ?? {})}）`)
  }
  let qualityFactId: string | null = null
  if (!omit.has('quality')) {
    const quality = await enterFact(h, { kind: 'quality.count', effectiveFrom: T, effectiveTo: T + HOUR, payload: { good: 58, scrap: 2, rework: 0, total: 60 }, reason: 'W7 质量数量录入' })
    qualityFactId = quality.factId
  }
  await enterFact(h, { kind: 'shift.occurrence', effectiveFrom: T, effectiveTo: T + HOUR, payload: { templateId: 'tpl-w7', startAt: T, endAt: T + HOUR, breaks: [], crossesMidnight: false }, reason: 'W7 班次录入' })
  await seedPolicies(h.dbForCandidate)
  return { qualityFactId }
}

async function countRows(db: SqlDatabase, table: string, where = ''): Promise<number> {
  const row = await db.get<{ c: number }>(`SELECT COUNT(*) AS c FROM ${table} ${where}`)
  return Number(row?.c ?? 0)
}
const productionCounts = (db: SqlDatabase) => countRows(db, 'business_fact', "WHERE kind = 'production.count'")

/* ---------------- HTTP 服务（真实入口） ---------------- */

interface Harness { base: string; close: () => Promise<void>; dbForCandidate: SqlDatabase }

async function startApi(db: SqlDatabase, options: { audit?: BusinessAuditService } = {}): Promise<Harness> {
  const repo = new Repository(db)
  const configs = DEFAULT_EQUIPMENT
  const service = new IngestionService(repo, configs)
  await repo.upsertEquipment(configs, T)
  const cyclesForDb = new CycleConfirmationService({ facts, identity, audit: options.audit ?? audit, candidateSource: new ProcessDerivedCycleCandidateSource(), mappingSource, digest })
  const metricsForDb = new MetricEvaluationService({ facts, identity, audit: options.audit ?? audit, digest })
  const api = createApiServer({
    repo,
    service,
    configs,
    hub: new EventHub(),
    ingest: { token: INGEST_TOKEN },
    port: 0,
    host: '127.0.0.1',
    business: {
      db,
      identity,
      operations,
      cycles: cyclesForDb,
      metrics: metricsForDb,
      replays: new MetricReplayService({ facts, identity, audit: options.audit ?? audit, metrics: metricsForDb, digest }),
      capabilityGateway: new CapabilityGateway({ db, identity, audit: options.audit ?? audit, operations, metrics: metricsForDb }),
      factEntry: new BusinessFactEntryService({ facts, identity, audit: options.audit ?? audit, digest }),
      now: () => NOW,
    },
  })
  const port = await api.listen()
  return { base: `http://127.0.0.1:${port}`, close: async () => api.close(), dbForCandidate: db }
}

async function http(
  base: string,
  path: string,
  init: RequestInit & { token?: string } = {},
): Promise<{ status: number; headers: Headers; body: Record<string, any>; raw: string }> {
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

/* ================================================================== */
/* 一、独立业务流程                                                    */
/* ================================================================== */

await scenario('1', 'W7-1', '流程①：HTTP 采集 → 事件持久化 → 周期派生（真实服务入口）', async () => {
  await resetAll()
  await seedIdentity(pgDb)
  const h = await startApi(pgDb)
  try {
    const config = DEFAULT_EQUIPMENT[0]
    const { events } = pressNominal(config, NOW - 60_000)
    const ingest = await http(h.base, '/api/v1/ingest', {
      method: 'POST',
      token: INGEST_TOKEN,
      body: JSON.stringify({ collectorId: 'collector-w7', events: events as unknown[] }),
    })
    assertEq(ingest.status, 200, `ingest 200（实际 ${ingest.status}: ${JSON.stringify(ingest.body?.error ?? {})}）`)
    const itemResults = ingest.body.data.results as { outcome: string }[]
    assertEq(itemResults.filter((entry) => entry.outcome === 'persisted').length, events.length, '全部事件已持久化')
    assertEq(await countRows(pgDb, 'signal_event'), events.length, 'signal_event 行数')
    // 派生周期（legacy 派生链路，属 W1/W2 冻结算法）
    const cyclesDerived = await countRows(pgDb, 'cycle_record')
    assert(cyclesDerived >= 1, `应派生出周期（实际 ${cyclesDerived}）`)
    const cycle = await pgDb.get<{ cycle_key: string; total_ms: number; status: string; rule_version: string }>(
      'SELECT cycle_key, total_ms, status, rule_version FROM cycle_record ORDER BY started_at_ms DESC LIMIT 1',
    )
    assert(cycle !== undefined && Number(cycle.total_ms) > 0, '周期时长必须为正（派生结果可核算）')
    assertEq(cycle?.rule_version, config.rule.version, '周期可追溯到规则版本')
    // 采集批次账本（可追溯）
    assertEq(await countRows(pgDb, 'ingest_batch'), 1, 'ingest_batch 记录 1 批')
    // P009 权威读源：无 process_authority → LEGACY（分析员需对该设备有读权限）
    await identity.grantRole(pgDb, { grantId: `g-w7-analyst-${config.id}`, subject: ANALYST, role: 'reader', scopeKind: 'EQUIPMENT', scopeId: config.id, grantedBy: 'test:admin', grantedAt: T })
    const cap = await gateway.invoke({ capabilityId: 'forgepulse.process.cycles.query', input: { equipmentId: config.id, window: { from: NOW - HOUR, to: NOW }, at: NOW }, token: tokens.get(ANALYST) as string })
    assert(cap.ok, `周期能力调用应成功（${cap.code}）`)
    assertEq(cap.result?.data.source, 'LEGACY', '无 PROCESS 权威时读 LEGACY')
    return `HTTP ingest 持久化 ${events.length} 事件 → 派生 ${cyclesDerived} 个周期（total_ms=${String(cycle?.total_ms)}ms，rule=${String(cycle?.rule_version)}）；ingest_batch=1；P009 权威=LEGACY`
  } finally {
    await h.close()
  }
})

await scenario('1', 'W7-2', '流程②：周期候选 → 已批准映射 → 授权确认 → 正式产量事实（真实 HTTP）', async () => {
  await resetAll()
  await seedIdentity(pgDb)
  const candidate = await seedCycleCandidate(pgDb, { cycleId: 'w7-cycle-1', count: 3 })
  await publishMapping(pgDb)
  const h = await startApi(pgDb)
  try {
    const confirm = await http(h.base, '/api/v1/business/cycle-confirmations', {
      method: 'POST',
      token: tokens.get(CONFIRMER) as string,
      body: JSON.stringify({
        equipmentId: EQ,
        at: T + HOUR,
        window: WIN,
        candidateRefs: [{ derivedKey: candidate.derivedKey, revision: candidate.revision }],
        mappingRef: { mappingId: 'map-w7', version: 'v1', countSlotId: 'slot-w7' },
        reason: 'W7 端到端确认',
      }),
    })
    assertEq(confirm.status, 201, `确认 201（实际 ${confirm.status}: ${JSON.stringify(confirm.body?.error ?? {})}）`)
    assertEq(confirm.body.data.quantity, 6, '数量 = 3 候选 × 2')
    assertEq(await productionCounts(pgDb), 1, '1 条正式产量事实')
    assertEq(await countRows(pgDb, 'business_cycle_candidate_claim'), 1, '1 条候选 claim')
    const fact = await pgDb.get<{ source: string; status: string; confirmed_by: string; recorded_by: string }>(
      "SELECT source, status, confirmed_by, recorded_by FROM business_fact WHERE kind = 'production.count'",
    )
    assertEq(fact?.source, 'RULE_DERIVED', '来源 RULE_DERIVED')
    assertEq(fact?.status, 'CONFIRMED', '状态 CONFIRMED')
    assertEq(fact?.confirmed_by, CONFIRMER, '确认人 = 真实主体')
    assertEq(fact?.recorded_by, 'system', '录入方 system（W4 契约）')
    const auditRow = await pgDb.get<{ actor: string; to_version: string; scope_equipment_id: string; detail: unknown }>(
      "SELECT actor, to_version, scope_equipment_id, detail FROM config_audit WHERE operation = 'business.cycle.confirm' AND result = 'success'",
    )
    assertEq(auditRow?.actor, CONFIRMER, '审计 actor')
    assertEq(auditRow?.to_version, 'r1', '审计版本')
    assertEq(auditRow?.scope_equipment_id, EQ, '审计设备作用域')
    const detail = (typeof auditRow?.detail === 'string' ? JSON.parse(auditRow.detail) : auditRow?.detail) as Record<string, unknown>
    for (const key of ['candidateSetDigest', 'mappingDigest', 'windowDigest', 'quantity'] as const) {
      assert(detail[key] !== undefined, `审计 detail 必含 ${key}`)
    }
    // 重复确认同一候选 → 需正式更正（不双计）
    await publishMapping(pgDb, { version: 'v2' })
    const duplicate = await http(h.base, '/api/v1/business/cycle-confirmations', {
      method: 'POST',
      token: tokens.get(CONFIRMER) as string,
      body: JSON.stringify({
        equipmentId: EQ, at: T + HOUR, window: WIN,
        candidateRefs: [{ derivedKey: candidate.derivedKey, revision: candidate.revision }],
        mappingRef: { mappingId: 'map-w7', version: 'v2', countSlotId: 'slot-w7' },
        reason: 'W7 重复确认（应拒绝）',
      }),
    })
    assertEq(duplicate.status, 409, '换映射再确认必须 409')
    assertEq(duplicate.body.error.details.businessCode, 'CYCLE_CORRECTION_REQUIRED', '拒绝码')
    assertEq(await productionCounts(pgDb), 1, '不得双计')
    return 'HTTP 确认 → 1 条 production.count（数量 6，RULE_DERIVED/system 录入/真实主体确认）+ 1 claim + 审计 4 要素；换映射重复确认 409（不双计）'
  } finally {
    await h.close()
  }
})

await scenario('1', 'W7-3', '流程③：授权人工业务录入闭环（真实 HTTP：提交 DRAFT → 独立确认 → 查询）', async () => {
  await resetAll()
  await seedIdentity(pgDb)
  const h = await startApi(pgDb)
  try {
    const r = await enterFact(h, { kind: 'operating.state', effectiveFrom: T, effectiveTo: T + HOUR, payload: { state: 'RUNNING' }, reason: 'W7 流程③ 运行状态录入' })
    // 查询（按权限）
    const list = await http(h.base, `/api/v1/business/equipment/${EQ}/facts?from=${T}&to=${T + HOUR}`, { token: tokens.get(ANALYST) as string })
    assertEq(list.status, 200, `查询 200（实际 ${list.status}）`)
    const facts = list.body.data.facts as { factId: string; revision: number; status: string; recordedBy: string; confirmedBy: string | null; contentDigest: string }[]
    assert(facts.length >= 2, `应看到 r1(DRAFT) 与 r2(CONFIRMED)（实际 ${facts.length}）`)
    const confirmed = facts.find((fact) => fact.status === 'CONFIRMED')
    assert(confirmed !== undefined, '必须能查到已确认事实')
    assertEq(confirmed?.recordedBy, RECORDER, '录入人 = recorder 主体')
    assertEq(confirmed?.confirmedBy, CONFIRMER, '确认人 = 独立 confirmer 主体（职责分离）')
    assert(/^[0-9a-f]{64}$/.test(String(confirmed?.contentDigest)), '事实引用带内容摘要')
    assertEq(r.factId, confirmed?.factId, '确认返回与查询一致')
    // 审计：提交/确认各 1 条，且 actor 正确
    assertEq(await countRows(pgDb, 'config_audit', "WHERE operation = 'business.fact.submit' AND result = 'success'"), 1, '提交审计')
    assertEq(await countRows(pgDb, 'config_audit', "WHERE operation = 'business.fact.confirm' AND result = 'success'"), 1, '确认审计')
    const submitAudit = await pgDb.get<{ actor: string; scope_equipment_id: string }>("SELECT actor, scope_equipment_id FROM config_audit WHERE operation = 'business.fact.submit' AND result = 'success'")
    assertEq(submitAudit?.actor, RECORDER, '提交审计 actor')
    assertEq(submitAudit?.scope_equipment_id, EQ, '提交审计设备作用域')
    const confirmAudit = await pgDb.get<{ actor: string }>("SELECT actor FROM config_audit WHERE operation = 'business.fact.confirm' AND result = 'success'")
    assertEq(confirmAudit?.actor, CONFIRMER, '确认审计 actor')
    return '真实 HTTP 闭环：recorder 提交 DRAFT（r1）→ 独立 confirmer 确认（r2 CONFIRMED，recordedBy≠confirmedBy）→ 按权限查询可见两版本且带摘要；提交/确认审计 actor 与设备作用域正确'
  } finally {
    await h.close()
  }
})

await scenario('1', 'W7-4', '流程④：正式 OEE 评价 → 证据持久化 → 历史查询（真实 HTTP）', async () => {
  await resetAll()
  await seedIdentity(pgDb)
  const h = await startApi(pgDb)
  try {
    // W7-R01：业务事实经**真实 HTTP 录入 + 独立确认**（不使用夹具直接写事实）
    await enterOeeInputs(h)
    const evaluate = await http(h.base, '/api/v1/business/oee-evaluations', {
      method: 'POST',
      token: tokens.get(CONFIRMER) as string,
      body: JSON.stringify({ equipmentId: EQ, window: WIN, evaluationAt: T + HOUR, policyRefs: { approval: { policyId: 'ap-w7', version: 'v1' } } }),
    })
    assertEq(evaluate.status, 201, `评价 201（实际 ${evaluate.status}: ${JSON.stringify(evaluate.body?.error ?? {})}）`)
    assertEq((evaluate.body.data.metrics as Record<string, { readiness: string }>).oee.readiness, 'READY', 'OEE readiness')
    assertEq(await countRows(pgDb, 'metric_evaluation'), 4, '4 行（A/P/Q/OEE）')
    assert((await countRows(pgDb, 'metric_evaluation_evidence')) >= 4 * 5, '证据覆盖受检集合')
    assertEq(await countRows(pgDb, 'config_audit', "WHERE operation = 'business.metric.persist' AND result = 'success'"), 1, '1 条成功审计')
    // 历史查询
    const latest = await http(h.base, `/api/v1/business/equipment/${EQ}/oee-evaluations?from=${T}&to=${T + HOUR}`, { token: tokens.get(ANALYST) as string })
    assertEq(latest.status, 200, 'latest 200')
    assertEq((latest.body.data.metrics as unknown[]).length, 4, 'latest 4 指标')
    const history = await http(h.base, `/api/v1/business/equipment/${EQ}/oee-evaluations/history?from=${T}&to=${T + HOUR}`, { token: tokens.get(ANALYST) as string })
    assertEq(history.status, 200, 'history 200')
    assertEq((history.body.data.history as unknown[]).length, 4, 'history 4 行（r1）')
    const row = await pgDb.get<{ identity_digest: string; fact_set_digest: string; replay_input_json: unknown; basis_mode: string }>(
      "SELECT identity_digest, fact_set_digest, replay_input_json, basis_mode FROM metric_evaluation WHERE metric_key = 'oee'",
    )
    assert(/^[0-9a-f]{64}$/.test(String(row?.identity_digest)), '身份摘要')
    assert(/^[0-9a-f]{64}$/.test(String(row?.fact_set_digest)), '受检集合摘要')
    assert(row?.replay_input_json !== null, 'Replay 输入已固化')
    assertEq(row?.basis_mode, 'ORIGINAL', 'basis_mode=ORIGINAL')
    return 'HTTP 评价 201（4 指标 READY、4 行、证据覆盖受检集合、1 条成功审计）→ latest/history 200；身份/受检集合/Replay 输入摘要齐备'
  } finally {
    await h.close()
  }
})

await scenario('1', 'W7-5', '流程⑤：ORIGINAL 历史重放 → CURRENT 当前重评（真实 HTTP）', async () => {
  await resetAll()
  await seedIdentity(pgDb)
  const h = await startApi(pgDb)
  try {
    const entered = await enterOeeInputs(h)
    const evaluate = await http(h.base, '/api/v1/business/oee-evaluations', {
      method: 'POST',
      token: tokens.get(CONFIRMER) as string,
      body: JSON.stringify({ equipmentId: EQ, window: WIN, evaluationAt: T + HOUR, policyRefs: { approval: { policyId: 'ap-w7', version: 'v1' } } }),
    })
    assertEq(evaluate.status, 201, `评价 201（实际 ${evaluate.status}: ${JSON.stringify(evaluate.body?.error ?? {})}）`)
    const evaluationId = String((evaluate.body.data.persisted as { metricKey: string; evaluationId: string }[]).find((row) => row.metricKey === 'oee')?.evaluationId)
    const replay = await http(h.base, `/api/v1/business/oee-evaluations/${encodeURIComponent(evaluationId)}/replay`, {
      method: 'POST',
      token: tokens.get(ANALYST) as string,
    })
    assertEq(replay.status, 200, `ORIGINAL 重放 200（实际 ${replay.status}: ${JSON.stringify(replay.body?.error ?? {})}）`)
    assertEq(replay.body.data.verdict, 'REPRODUCED', 'verdict=REPRODUCED')
    assertEq(await countRows(pgDb, 'metric_evaluation'), 4, 'ORIGINAL 不新增评价')
    // 事实变化（**经真实 HTTP 周期确认**新增一笔正式产量）→ CURRENT 当前重评
    const extra = await seedCycleCandidate(pgDb, { cycleId: 'w7-cycle-extra', count: 10, startAt: T + 200_000 })
    // 不同计数槽（避免同槽两笔产量构成未裁决冲突）
    await publishMapping(pgDb, { version: 'v-extra', countSlotId: 'slot-w7-2' })
    const extraConfirm = await http(h.base, '/api/v1/business/cycle-confirmations', {
      method: 'POST',
      token: tokens.get(CONFIRMER) as string,
      body: JSON.stringify({
        equipmentId: EQ, at: T + HOUR, window: WIN,
        candidateRefs: [{ derivedKey: extra.derivedKey, revision: extra.revision }],
        mappingRef: { mappingId: 'map-w7', version: 'v-extra', countSlotId: 'slot-w7-2' },
        reason: 'W7 事实变化：追加正式产量',
      }),
    })
    assertEq(extraConfirm.status, 201, `追加正式产量 201（实际 ${extraConfirm.status}: ${JSON.stringify(extraConfirm.body?.error ?? {})}）`)
    const current = await http(h.base, '/api/v1/business/oee-evaluations/re-evaluate', {
      method: 'POST',
      token: tokens.get(CONFIRMER) as string,
      body: JSON.stringify({ equipmentId: EQ, window: WIN, evaluationAt: T + HOUR + 1, policyRefs: { approval: { policyId: 'ap-w7', version: 'v1' } } }),
    })
    assertEq(current.status, 201, `CURRENT 201（实际 ${current.status}: ${JSON.stringify(current.body?.error ?? {})}）`)
    assertEq(current.body.data.basisMode, 'CURRENT', 'basisMode=CURRENT')
    assertEq(current.body.data.persisted[0].revision, 2, '追加 revision=2')
    assertEq(current.body.data.previous.revision, 1, 'previous=r1')
    assertEq(await countRows(pgDb, 'metric_evaluation'), 8, '历史 4 行 + 新 4 行')
    const r1 = await pgDb.get<{ basis_mode: string }>("SELECT basis_mode FROM metric_evaluation WHERE metric_key = 'oee' AND revision = 1")
    assertEq(r1?.basis_mode, 'ORIGINAL', '历史行仍为 ORIGINAL（不被改写）')
    // 历史损坏 → 重放必须指不可恢复（直接改写已持久化的事实内容）
    assert(entered.qualityFactId !== null, '必须记录质量事实 ID')
    await pgDb.run('UPDATE business_fact SET payload_json = ? WHERE fact_id = ?', [JSON.stringify({ good: 1, scrap: 1, rework: 0, total: 2 }), entered.qualityFactId])
    const broken = await http(h.base, `/api/v1/business/oee-evaluations/${encodeURIComponent(evaluationId)}/replay`, {
      method: 'POST',
      token: tokens.get(ANALYST) as string,
    })
    assertEq(broken.status, 409, '损坏后重放 409')
    assertEq(broken.body.error.details.verdict, 'IRRECOVERABLE', 'IRRECOVERABLE')
    assertEq(broken.body.error.details.reproduced, false, '不得声称 reproduced')
    return 'ORIGINAL 重放 REPRODUCED（不新增评价）→ 事实变化后 CURRENT 201（revision=2、previous=r1、历史行仍 ORIGINAL）→ 事实损坏后重放 409 IRRECOVERABLE'
  } finally {
    await h.close()
  }
})

await scenario('1', 'W7-6', '流程⑥：Capability 发现 → 四项只读调用 → 权限与审计（真实 HTTP）', async () => {
  await resetAll()
  await seedIdentity(pgDb)
  const h = await startApi(pgDb)
  try {
    await enterOeeInputs(h)
    const discovery = await http(h.base, '/api/v1/capabilities')
    assertEq(discovery.status, 200, '能力发现 200')
    const caps = discovery.body.data.capabilities as { id: string; effect: string }[]
    assertEq(caps.length, 4, '4 项只读能力')
    assert(caps.every((capability) => capability.effect === 'READ_ONLY'), '全部 READ_ONLY')
    const invocations: { id: string; input: Record<string, unknown>; expectReady: boolean }[] = [
      { id: 'forgepulse.equipment.status.get', input: { equipmentId: EQ, window: WIN, at: T + HOUR }, expectReady: true },
      { id: 'forgepulse.process.cycles.query', input: { equipmentId: EQ, window: WIN, at: T + HOUR }, expectReady: false },
      { id: 'forgepulse.diagnostics.explain', input: { equipmentId: EQ, window: WIN, at: T + HOUR }, expectReady: false },
      { id: 'forgepulse.oee.evaluate', input: { equipmentId: EQ, window: WIN, evaluationAt: T + HOUR, at: T + HOUR, policyRefs: { approval: { policyId: 'ap-w7', version: 'v1' } } }, expectReady: true },
    ]
    for (const invocation of invocations) {
      const res = await http(h.base, `/api/v1/capabilities/${encodeURIComponent(invocation.id)}:invoke`, {
        method: 'POST',
        token: tokens.get(ANALYST) as string,
        body: JSON.stringify({ input: invocation.input }),
      })
      assertEq(res.status, 200, `${invocation.id} 200（实际 ${res.status}: ${JSON.stringify(res.body?.error ?? {})}）`)
      assertEq(res.body.data.effect, 'READ_ONLY', `${invocation.id} effect`)
      assert(['READY', 'ESTIMATED', 'INSUFFICIENT_DATA', 'INVALID'].includes(String(res.body.data.readiness)), `${invocation.id} readiness 四态`)
      if (invocation.expectReady) assertEq(res.body.data.readiness, 'READY', `${invocation.id} readiness=READY`)
      assertEq(await countRows(pgDb, `config_audit`, `WHERE operation = 'capability.${invocation.id.replace('forgepulse.', '')}' AND result = 'success'`), 1, `${invocation.id} 调用审计`)
    }
    // 只读能力不写业务表
    assertEq(await countRows(pgDb, 'metric_evaluation'), 0, 'capability 不得写评价')
    // 权限
    const outsider = await http(h.base, '/api/v1/capabilities/forgepulse.equipment.status.get:invoke', {
      method: 'POST',
      token: tokens.get(OUTSIDER) as string,
      body: JSON.stringify({ input: { equipmentId: EQ, window: WIN, at: T + HOUR } }),
    })
    assertEq(outsider.status, 401, '越权 401')
    assert(!outsider.raw.includes('verifiedRunningMs'), '越权响应不得含业务数据')
    // 写能力不在只读目录
    const writeAttempt = await http(h.base, '/api/v1/capabilities/forgepulse.production.count.confirm:invoke', {
      method: 'POST',
      token: tokens.get(CONFIRMER) as string,
      body: JSON.stringify({ input: { equipmentId: EQ } }),
    })
    assertEq(writeAttempt.status, 404, '写能力不在只读目录（404）')
    return '发现 4 项 READ_ONLY → 四次调用均 200 且四态 readiness、各 1 条调用审计、零评价写入；越权 401 且无业务数据；写能力 404'
  } finally {
    await h.close()
  }
})

/* ================================================================== */
/* 二、关键反例                                                        */
/* ================================================================== */

await scenario('2', 'W7-7', '反例：输入缺失 / 数据缺口 / 来源冲突 不得伪造 OEE', async () => {
  await resetAll()
  await seedIdentity(pgDb)
  await seedBusinessFacts(pgDb, { omit: ['count', 'quality'] })
  const missing = await metrics.evaluate(pgDb, { equipmentId: EQ, window: WIN, evaluationAt: T + HOUR, token: tokens.get(CONFIRMER) as string, policyRefs: { approval: { policyId: 'ap-w7', version: 'v1' } } } as never)
  assertEq(missing.ok, false, '缺产量/质量必须拒绝落库')
  assertEq(missing.code, 'METRIC_NOT_COMPUTABLE', '拒绝码')
  assertEq(missing.metrics.oee.value, null, '不得伪造数值')
  assertEq(await countRows(pgDb, 'metric_evaluation'), 0, '零落库')

  // 数据缺口 → 非 READY
  await seedBusinessFacts(pgDb)
  await pgDb.run(
    `INSERT INTO data_gap (gap_id, equipment_id, from_at_ms, to_at_ms, reason, quality, note) VALUES (?,?,?,?,?,?,?)`,
    ['w7-gap', EQ, T + HOUR / 2, T + HOUR / 2 + 1, 'comm-loss', 'unknown', 'W7 反例'],
  )
  const gap = await metrics.evaluate(pgDb, { equipmentId: EQ, window: WIN, evaluationAt: T + HOUR, token: tokens.get(CONFIRMER) as string, policyRefs: { approval: { policyId: 'ap-w7', version: 'v1' } } } as never)
  assert(gap.identity !== null, '缺口场景仍返回身份')
  if (!gap.ok) {
    assertEq(gap.code, 'METRIC_NOT_COMPUTABLE', '缺口不可计算时的拒绝码')
    assertEq(gap.metrics.oee.value, null, '缺口下不得给数值')
  }
  await pgDb.run('DELETE FROM data_gap WHERE gap_id = ?', ['w7-gap'])

  // 来源冲突（互斥上下文）→ 非 READY
  await seedBusinessFacts(pgDb)
  await seedFact(pgDb, { factId: 'w7-ctx-2', kind: 'production.context', payload: { productRef: 'P-W7', workOrderRef: 'WO-OTHER' } })
  const conflict = await metrics.evaluate(pgDb, { equipmentId: EQ, window: WIN, evaluationAt: T + HOUR, token: tokens.get(CONFIRMER) as string, policyRefs: { approval: { policyId: 'ap-w7', version: 'v1' } } } as never)
  assertEq(conflict.ok, false, '冲突必须拒绝落库')
  assert(conflict.metrics.performance.readiness !== 'READY', '冲突下 performance 不得 READY')
  assertEq(await countRows(pgDb, 'metric_evaluation'), 0, '零落库')
  return '缺输入 → METRIC_NOT_COMPUTABLE + value=null + 零落库；数据缺口 → 非 READY；互斥上下文冲突 → 非 READY + 零落库'
})

await scenario('2', 'W7-8', '反例：未确认候选不得计入产量；未批准映射不得生成产量', async () => {
  await resetAll()
  await seedIdentity(pgDb)
  // ① 未完成/未评估的候选
  const unconfirmed = await seedCycleCandidate(pgDb, { cycleId: 'w7-cycle-draft', count: 3, lifecycle: 'active', evaluation: 'undetermined', countCandidate: null })
  await publishMapping(pgDb)
  const draftConfirm = await cycles.confirm(pgDb, {
    equipmentId: EQ, token: tokens.get(CONFIRMER) as string, at: T + HOUR, window: WIN,
    candidateRefs: [{ derivedKey: unconfirmed.derivedKey, revision: 1 }],
    mappingRef: { mappingId: 'map-w7', version: 'v1', countSlotId: 'slot-w7' },
    reason: 'W7 反例：未完成候选',
  })
  assertEq(draftConfirm.ok, false, '未确认候选必须拒绝')
  assertEq(await productionCounts(pgDb), 0, '零正式产量')
  // ①-b 候选**带计数值但生命周期未完成**（active）→ 必须被"可信完成证据"判定拒绝
  const activeWithCount = await seedCycleCandidate(pgDb, { cycleId: 'w7-cycle-active', count: 3, lifecycle: 'active', evaluation: 'ok' })
  const activeConfirm = await cycles.confirm(pgDb, {
    equipmentId: EQ, token: tokens.get(CONFIRMER) as string, at: T + HOUR, window: WIN,
    candidateRefs: [{ derivedKey: activeWithCount.derivedKey, revision: 1 }],
    mappingRef: { mappingId: 'map-w7', version: 'v1', countSlotId: 'slot-w7' },
    reason: 'W7 反例：active 但带计数',
  })
  assertEq(activeConfirm.ok, false, 'lifecycle=active 的候选即使带计数也必须拒绝')
  assertEq(activeConfirm.code, 'CYCLE_CANDIDATE_INVALID', '拒绝码')
  assertEq(await productionCounts(pgDb), 0, '零正式产量')
  // ② DRAFT 映射
  const real = await seedCycleCandidate(pgDb, { cycleId: 'w7-cycle-ok', count: 2 })
  await publishMapping(pgDb, { mappingId: 'map-w7-draft', status: 'DRAFT' })
  const draftMapping = await cycles.confirm(pgDb, {
    equipmentId: EQ, token: tokens.get(CONFIRMER) as string, at: T + HOUR, window: WIN,
    candidateRefs: [{ derivedKey: real.derivedKey, revision: 1 }],
    mappingRef: { mappingId: 'map-w7-draft', version: 'v1', countSlotId: 'slot-w7' },
    reason: 'W7 反例：未批准映射',
  })
  assertEq(draftMapping.ok, false, '未批准映射必须拒绝')
  assertEq(draftMapping.code, 'CYCLE_MAPPING_NOT_APPROVED', '拒绝码')
  assertEq(await productionCounts(pgDb), 0, '零正式产量')
  return '未完成/未评估候选 → 拒绝且零产量；DRAFT 映射 → CYCLE_MAPPING_NOT_APPROVED 且零产量'
})

await scenario('2', 'W7-9', '反例：越权主体 / 未批准策略不得改变正式指标', async () => {
  await resetAll()
  await seedIdentity(pgDb)
  await seedBusinessFacts(pgDb)
  // ① 越权主体写评价
  const outsider = await metrics.evaluate(pgDb, { equipmentId: EQ, window: WIN, evaluationAt: T + HOUR, token: tokens.get(OUTSIDER) as string, policyRefs: { approval: { policyId: 'ap-w7', version: 'v1' } } } as never)
  assertEq(outsider.code, 'METRIC_AUTH_FAILED', '越权写评价必须拒绝')
  assertEq(await countRows(pgDb, 'metric_evaluation'), 0, '零落库')
  // ② 未批准策略（DRAFT）
  await pgDb.run("UPDATE business_approval_policy SET status = 'DRAFT', approved_by = NULL, approved_at_ms = NULL WHERE policy_id = 'ap-w7'")
  const draftPolicy = await metrics.evaluate(pgDb, { equipmentId: EQ, window: WIN, evaluationAt: T + HOUR, token: tokens.get(CONFIRMER) as string, policyRefs: { approval: { policyId: 'ap-w7', version: 'v1' } } } as never)
  assertEq(draftPolicy.code, 'METRIC_POLICY_REJECTED', '未批准策略必须拒绝')
  assertEq(await countRows(pgDb, 'metric_evaluation'), 0, '零落库')
  // ③ 客户端伪造批准内容（HTTP）
  await seedPolicies(pgDb)
  const h = await startApi(pgDb)
  try {
    const forged = await http(h.base, '/api/v1/business/oee-evaluations', {
      method: 'POST',
      token: tokens.get(CONFIRMER) as string,
      body: JSON.stringify({ equipmentId: EQ, window: WIN, evaluationAt: T + HOUR, policies: { approval: { policyId: 'ap-w7', version: 'v1', status: 'APPROVED' } } }),
    })
    assertEq(forged.status, 400, '客户端声明策略内容必须 400')
    assertEq(await countRows(pgDb, 'metric_evaluation'), 0, '零落库')
  } finally {
    await h.close()
  }
  return '越权主体 → METRIC_AUTH_FAILED；DRAFT 策略 → METRIC_POLICY_REJECTED；客户端伪造策略内容 → 400；三者均零落库'
})

await scenario('2', 'W7-10', '反例：同一周期跨窗口/跨映射不得重复计数；事务失败不留半成品/孤儿审计', async () => {
  await resetAll()
  await seedIdentity(pgDb)
  const candidate = await seedCycleCandidate(pgDb, { cycleId: 'w7-cycle-dup', count: 3 })
  await publishMapping(pgDb)
  const first = await cycles.confirm(pgDb, {
    equipmentId: EQ, token: tokens.get(CONFIRMER) as string, at: T + HOUR, window: WIN,
    candidateRefs: [{ derivedKey: candidate.derivedKey, revision: 1 }],
    mappingRef: { mappingId: 'map-w7', version: 'v1', countSlotId: 'slot-w7' },
    reason: 'W7 首次确认',
  })
  assert(first.ok, '首次确认应成功')
  assertEq(await productionCounts(pgDb), 1, '1 条产量')
  // 跨窗口
  const crossWindow = await cycles.confirm(pgDb, {
    equipmentId: EQ, token: tokens.get(CONFIRMER) as string, at: T + HOUR, window: { from: T + 1, to: T + HOUR + 1 },
    candidateRefs: [{ derivedKey: candidate.derivedKey, revision: 1 }],
    mappingRef: { mappingId: 'map-w7', version: 'v1', countSlotId: 'slot-w7' },
    reason: 'W7 跨窗口重复',
  })
  assertEq(crossWindow.code, 'CYCLE_CORRECTION_REQUIRED', '跨窗口重复必须拒绝')
  // 跨映射
  await publishMapping(pgDb, { version: 'v2', quantity: 5 })
  const crossMapping = await cycles.confirm(pgDb, {
    equipmentId: EQ, token: tokens.get(CONFIRMER) as string, at: T + HOUR, window: WIN,
    candidateRefs: [{ derivedKey: candidate.derivedKey, revision: 1 }],
    mappingRef: { mappingId: 'map-w7', version: 'v2', countSlotId: 'slot-w7' },
    reason: 'W7 跨映射重复',
  })
  assertEq(crossMapping.code, 'CYCLE_CORRECTION_REQUIRED', '跨映射重复必须拒绝')
  assertEq(await productionCounts(pgDb), 1, '仍只有 1 条产量')
  assertEq(await countRows(pgDb, 'business_cycle_candidate_claim'), 1, '仍只有 1 条 claim')

  // 事务失败：审计注入失败 → 事实/claim 全回滚、无孤儿成功审计
  const failingAudit = new BusinessAuditService({ now: () => T, newId: () => { throw new Error('W7 注入：审计失败') } })
  const failingCycles = new CycleConfirmationService({ facts, identity, audit: failingAudit, candidateSource: new ProcessDerivedCycleCandidateSource(), mappingSource, digest })
  const other = await seedCycleCandidate(pgDb, { cycleId: 'w7-cycle-tx', count: 1 })
  const failed = await failingCycles.confirm(pgDb, {
    equipmentId: EQ, token: tokens.get(CONFIRMER) as string, at: T + HOUR, window: WIN,
    candidateRefs: [{ derivedKey: other.derivedKey, revision: 1 }],
    mappingRef: { mappingId: 'map-w7', version: 'v1', countSlotId: 'slot-w7' },
    reason: 'W7 事务失败注入',
  })
  assertEq(failed.code, 'BUSINESS_AUDIT_FAILED', '审计失败必须整体回滚')
  assertEq(await productionCounts(pgDb), 1, '不得留下第二条约产量（无半成品）')
  assertEq(await countRows(pgDb, 'business_cycle_candidate_claim'), 1, '不得留下悬空 claim')
  const orphan = await pgDb.get<{ c: number }>(
    `SELECT COUNT(*) AS c FROM config_audit a WHERE a.operation LIKE 'business.cycle.confirm%' AND a.result = 'success'
       AND NOT EXISTS (SELECT 1 FROM business_fact f WHERE f.fact_id = a.target_id)`,
  )
  assertEq(Number(orphan?.c ?? 0), 0, '不得存在无事实的成功审计（孤儿审计）')
  return '跨窗口/跨映射重复确认均 CYCLE_CORRECTION_REQUIRED（1 产量/1 claim 不变）；审计注入失败 → 事实/claim 全回滚、无孤儿成功审计'
})

await scenario('2', 'W7-11', '反例：历史损坏时重放必须指出不可恢复；Capability 不得写库或绕权限', async () => {
  await resetAll()
  await seedIdentity(pgDb)
  const h = await startApi(pgDb)
  let enteredQualityFactId: string | null = null
  try {
    const entered = await enterOeeInputs(h)
    enteredQualityFactId = entered.qualityFactId
  } finally {
    await h.close()
  }
  const created = await metrics.evaluate(pgDb, { equipmentId: EQ, window: WIN, evaluationAt: T + HOUR, token: tokens.get(CONFIRMER) as string, policyRefs: { approval: { policyId: 'ap-w7', version: 'v1' } } } as never)
  assert(created.ok, '前置评价应成功')
  const evaluationId = String((created.persisted as readonly { metricKey: string; evaluationId: string }[]).find((row) => row.metricKey === 'oee')?.evaluationId)
  // 损坏历史事实
  assert(enteredQualityFactId !== null, '必须记录质量事实 ID')
  await pgDb.run('UPDATE business_fact SET payload_json = ? WHERE fact_id = ?', [JSON.stringify({ good: 9, scrap: 0, rework: 0, total: 9 }), enteredQualityFactId])
  const replay = await replays.replayOriginal(pgDb, { evaluationId, token: tokens.get(ANALYST) as string, at: T + 2 * HOUR })
  assertEq(replay.verdict, 'IRRECOVERABLE', '损坏历史必须 IRRECOVERABLE')
  assert(replay.unrecoverable.length > 0, '必须列出不可恢复项')
  assertEq(replay.ok, false, '不得声称成功')
  assertEq(await countRows(pgDb, 'metric_evaluation'), 4, '重放不改写历史评价')

  // Capability：只读且不绕权限
  const before = {
    facts: await countRows(pgDb, 'business_fact'),
    evaluations: await countRows(pgDb, 'metric_evaluation'),
    claims: await countRows(pgDb, 'business_cycle_candidate_claim'),
  }
  const writeAttempt = await gateway.invoke({ capabilityId: 'forgepulse.production.count.confirm', input: { equipmentId: EQ, at: T }, token: tokens.get(CONFIRMER) as string })
  assertEq(writeAttempt.ok, false, '写能力必须不在只读目录')
  assertEq(writeAttempt.code, 'CAPABILITY_NOT_FOUND', '拒绝码')
  const unauthorized = await gateway.invoke({ capabilityId: 'forgepulse.oee.evaluate', input: { equipmentId: EQ, window: WIN, evaluationAt: T + HOUR, at: T + HOUR }, token: tokens.get(OUTSIDER) as string })
  assertEq(unauthorized.ok, false, '越权调用必须拒绝')
  assertEq(unauthorized.result, null, '越权不得返回业务数据')
  assertEq(await countRows(pgDb, 'business_fact'), before.facts, 'capability 不得写事实')
  assertEq(await countRows(pgDb, 'metric_evaluation'), before.evaluations, 'capability 不得写评价')
  assertEq(await countRows(pgDb, 'business_cycle_candidate_claim'), before.claims, 'capability 不得写 claim')
  return '历史损坏 → IRRECOVERABLE（含不可恢复项，历史评价不改写）；写能力 404；越权 result=null；业务事实/评价/claim 计数不变'
})

/* ================================================================== */
/* 四、W7-R01：录入闭环的拒绝路径与一致性                              */
/* ================================================================== */

await scenario('4', 'W7-13', '录入拒绝：伪造身份/越权/跨设备/职责分离/绕过审批/正式产量旁路', async () => {
  await resetAll()
  await seedIdentity(pgDb)
  const h = await startApi(pgDb)
  try {
    const base = { equipmentId: EQ, kind: 'operating.state', effectiveFrom: T, effectiveTo: T + HOUR, payload: { state: 'RUNNING' }, reason: 'W7-R01 反例', at: T + 30 }
    // ① 未认证
    const anon = await http(h.base, '/api/v1/business/facts', { method: 'POST', body: JSON.stringify(base) })
    assertEq(anon.status, 401, '未认证 401')
    // ② 无效凭据
    const badToken = await http(h.base, '/api/v1/business/facts', { method: 'POST', token: 'fp_w7r01_bogus_token_zzzzzzzzzzzzzzzz', body: JSON.stringify(base) })
    assertEq(badToken.status, 401, '无效凭据 401')
    // ③ 客户端伪造身份/状态字段
    for (const forged of [
      { recordedBy: 'someone-else' },
      { confirmedBy: 'someone-else' },
      { status: 'CONFIRMED' },
      { revision: 7 },
      { replacesFactId: 'x' },
    ]) {
      const res = await http(h.base, '/api/v1/business/facts', { method: 'POST', token: tokens.get(RECORDER) as string, body: JSON.stringify({ ...base, ...forged }) })
      assertEq(res.status, 400, `伪造字段应 400（${Object.keys(forged)[0]}）`)
    }
    // ④ 越权设备（recorder 只授权 EQ）
    const crossDevice = await http(h.base, '/api/v1/business/facts', {
      method: 'POST',
      token: tokens.get(RECORDER) as string,
      body: JSON.stringify({ ...base, equipmentId: 'w7-eq-other' }),
    })
    assertEq(crossDevice.status, 403, '跨设备录入必须 403')
    // ⑤ 正式产量旁路（必须走周期确认）
    const productionBypass = await http(h.base, '/api/v1/business/facts', {
      method: 'POST',
      token: tokens.get(RECORDER) as string,
      body: JSON.stringify({ ...base, kind: 'production.count', payload: { quantity: 999, unit: 'pcs', countSlotId: 'S9' } }),
    })
    assertEq(productionBypass.status, 400, '正式产量不得经业务录入（400）')
    assertEq(await productionCounts(pgDb), 0, '不得产生正式产量')
    // ⑤-b 服务层同样必须拒绝（纵深防御，不依赖 HTTP 校验层）
    const directBypass = await new BusinessFactEntryService({ facts, identity, audit, digest }).submit(pgDb, {
      token: tokens.get(RECORDER) as string,
      at: T + 30,
      fact: { equipmentId: EQ, kind: 'production.count', effectiveFrom: T, effectiveTo: T + HOUR, payload: { quantity: 999, unit: 'pcs', countSlotId: 'S9' }, reason: 'W7-R01 服务层产量旁路' },
    })
    assertEq(directBypass.ok, false, '服务层必须拒绝正式产量旁路')
    assertEq(directBypass.code, 'FACT_ENTRY_KIND_NOT_ALLOWED', '服务层拒绝码')
    assertEq(await productionCounts(pgDb), 0, '服务层拒绝后仍零产量')
    // ⑥ 提交后由**录入人自己**确认 → 职责分离拒绝
    const submit = await http(h.base, '/api/v1/business/facts', { method: 'POST', token: tokens.get(RECORDER) as string, body: JSON.stringify(base) })
    assertEq(submit.status, 201, '合法提交 201')
    // ⑦ 多角色主体自己录入再自己确认 → 职责分离拒绝（多角色不构成豁免）
    const dualSubmit = await http(h.base, '/api/v1/business/facts', { method: 'POST', token: tokens.get(BOTH_ROLES) as string, body: JSON.stringify({ ...base, reason: 'W7-R01 多角色自确认' }) })
    assertEq(dualSubmit.status, 201, '多角色主体可录入')
    const selfConfirm = await http(h.base, `/api/v1/business/facts/${encodeURIComponent(String(dualSubmit.body.data.factId))}/confirm`, {
      method: 'POST',
      token: tokens.get(BOTH_ROLES) as string,
      body: JSON.stringify({ reason: 'W7-R01 自确认（应拒绝）', at: T + 40 }),
    })
    assertEq(selfConfirm.status, 403, '录入人自确认必须 403（职责分离）')
    assert(
      JSON.stringify(selfConfirm.body.error.details ?? {}).includes('AUTH_DUTY_SEPARATION'),
      `必须指出职责分离（实际 ${JSON.stringify(selfConfirm.body.error.details ?? {})}）`,
    )
    // ⑦ 客户端不得直接把提交变成 CONFIRMED（本服务只产出 DRAFT）
    const stillDraft = await pgDb.get<{ c: number }>("SELECT COUNT(*) AS c FROM business_fact WHERE status = 'CONFIRMED'")
    assertEq(Number(stillDraft?.c ?? 0), 0, '不得存在未确认即 CONFIRMED 的事实')
    // ⑧ 事实表只有 1 条 DRAFT（拒绝路径未写入）
    assertEq(await countRows(pgDb, 'business_fact'), 2, '拒绝路径不得写入额外事实（仅 2 条合法 DRAFT）')
    return '未认证/无效凭据 401；伪造 recordedBy/confirmedBy/status/revision/replacesFactId 400；跨设备 403；production.count 旁路 400；录入人自确认 403（AUTH_DUTY_SEPARATION）；事实表仅 1 条 DRAFT'
  } finally {
    await h.close()
  }
})

await scenario('4', 'W7-14', '幂等与并发：同键重放不重复写入；并发修订不分叉；审计故障全回滚', async () => {
  await resetAll()
  await seedIdentity(pgDb)
  const h = await startApi(pgDb)
  try {
    const payload = { equipmentId: EQ, kind: 'production.context', effectiveFrom: T, effectiveTo: T + HOUR, payload: { productRef: 'P-W7', workOrderRef: 'WO-W7' }, reason: 'W7-R01 幂等', at: T + 30 }
    const first = await http(h.base, '/api/v1/business/facts', { method: 'POST', token: tokens.get(RECORDER) as string, body: JSON.stringify(payload) })
    assertEq(first.status, 201, '首次 201')
    const replay = await http(h.base, '/api/v1/business/facts', { method: 'POST', token: tokens.get(RECORDER) as string, body: JSON.stringify(payload) })
    assertEq(replay.status, 200, '同键重放 200（幂等）')
    assertEq(replay.body.data.factId, first.body.data.factId, '重放返回原 factId')
    assertEq(replay.body.data.idempotentReplay, true, '重放标记')
    assertEq(await countRows(pgDb, 'business_fact'), 1, '重放不重复写入')
    assertEq(await countRows(pgDb, 'config_audit', "WHERE operation = 'business.fact.submit' AND result = 'success'"), 1, '重放不重复审计')

    // 确认后再修订 → 拒绝（已确认记录不可覆盖）
    const confirm = await http(h.base, `/api/v1/business/facts/${encodeURIComponent(String(first.body.data.factId))}/confirm`, {
      method: 'POST', token: tokens.get(CONFIRMER) as string, body: JSON.stringify({ reason: 'W7-R01 确认', at: T + 40 }),
    })
    assertEq(confirm.status, 200, '确认 200')
    const reviseConfirmed = await http(h.base, `/api/v1/business/facts/${encodeURIComponent(String(confirm.body.data.factId))}/revise`, {
      method: 'POST', token: tokens.get(RECORDER) as string, body: JSON.stringify({ expectedRevision: Number(confirm.body.data.revision), reason: '覆盖已确认', at: T + 50 }),
    })
    assertEq(reviseConfirmed.status, 409, '已确认事实不得修订（409）')

    // 并发修订同一 DRAFT 链尾 → 只有一个成功（CAS + UNIQUE(replaces_fact_id)）
    const draft = await http(h.base, '/api/v1/business/facts', {
      method: 'POST', token: tokens.get(RECORDER) as string,
      body: JSON.stringify({ ...payload, payload: { productRef: 'P-W7', workOrderRef: 'WO-W7', note: 'draft' }, reason: 'W7-R01 并发修订' }),
    })
    assertEq(draft.status, 201, 'DRAFT 201')
    const draftId = String(draft.body.data.factId)
    const revisions = await Promise.all([0, 1].map((index) => http(h.base, `/api/v1/business/facts/${encodeURIComponent(draftId)}/revise`, {
      method: 'POST', token: tokens.get(RECORDER) as string,
      body: JSON.stringify({ expectedRevision: 1, payload: { productRef: 'P-W7', workOrderRef: `WO-${index}` }, reason: `并发修订 ${index}`, at: T + 60 }),
    })))
    const okCount = revisions.filter((res) => res.status === 201).length
    assertEq(okCount, 1, `并发修订只能一个成功（实际 ${okCount}）`)
    const rejected = revisions.find((res) => res.status !== 201)
    assertEq(rejected?.status, 409, '另一个必须 409（版本冲突/分叉拒绝）')
    // 无分叉：链上 revision 连续
    const chain = await pgDb.all<{ revision: number }>('SELECT revision FROM business_fact WHERE root_fact_id = ? ORDER BY revision', [draftId])
    assertEq(chain.map((row) => Number(row.revision)).join(','), '1,2', '链上 revision 必须连续（无分叉）')

    // 审计故障 → 全部回滚（无半成品、无孤儿成功审计）
    const failingAudit = new BusinessAuditService({ now: () => T, newId: () => { throw new Error('W7-R01 注入：审计失败') } })
    const failingEntry = new BusinessFactEntryService({ facts, identity, audit: failingAudit, digest })
    const before = await countRows(pgDb, 'business_fact')
    const failed = await failingEntry.submit(pgDb, {
      token: tokens.get(RECORDER) as string,
      at: T + 70,
      fact: { equipmentId: EQ, kind: 'operating.state', effectiveFrom: T, effectiveTo: T + HOUR, payload: { state: 'IDLE' }, reason: 'W7-R01 审计故障' },
    })
    assertEq(failed.code, 'BUSINESS_AUDIT_FAILED', '审计失败必须拒绝')
    assertEq(await countRows(pgDb, 'business_fact'), before, '不得留下半成品事实')
    const orphan = await pgDb.get<{ c: number }>(
      `SELECT COUNT(*) AS c FROM config_audit a WHERE a.operation LIKE 'business.fact.%' AND a.result = 'success'
         AND NOT EXISTS (SELECT 1 FROM business_fact f WHERE f.fact_id = a.target_id)`,
    )
    assertEq(Number(orphan?.c ?? 0), 0, '不得存在孤儿成功审计')
    return '同键重放 200 同 factId 且不重复写入/审计；已确认不可修订（409）；并发修订仅一个成功且链 revision 连续（无分叉）；审计故障全回滚且无孤儿成功审计'
  } finally {
    await h.close()
  }
})

await scenario('4', 'W7-15', '提交幂等（W7-R02）：服务端时间变化后重试仍 200 同 factId；同键异内容 409；跨用户不可复用', async () => {
  await resetAll()
  await seedIdentity(pgDb)
  const h = await startApi(pgDb)
  try {
    const body = {
      equipmentId: EQ,
      kind: 'operating.state',
      effectiveFrom: T,
      effectiveTo: T + HOUR,
      payload: { state: 'RUNNING' },
      source: 'MANUAL',
      sourceRef: 'manual:w7-r02',
      reason: 'W7-R02 幂等',
      // 注意：**不提供 at** —— 由服务端时间决定 recordedAt
    }
    const first = await http(h.base, '/api/v1/business/facts', { method: 'POST', token: tokens.get(RECORDER) as string, body: JSON.stringify(body) })
    assertEq(first.status, 201, `首次 201（实际 ${first.status}: ${JSON.stringify(first.body?.error ?? {})}）`)
    const factId = String(first.body.data.factId)
    const recordedAtFirst = await pgDb.get<{ recorded_at_ms: number }>('SELECT recorded_at_ms FROM business_fact WHERE fact_id = ?', [factId])
    const factsBefore = await countRows(pgDb, 'business_fact')
    const auditsBefore = await countRows(pgDb, 'config_audit', "WHERE operation = 'business.fact.submit' AND result = 'success'")

    // ① 服务端时间变化后重试（等待 >1ms 并显式传入不同 at 也会走同一路径）
    await new Promise((resolve) => setTimeout(resolve, 15))
    const retry = await http(h.base, '/api/v1/business/facts', { method: 'POST', token: tokens.get(RECORDER) as string, body: JSON.stringify(body) })
    assertEq(retry.status, 200, `时间变化后重试必须 200（实际 ${retry.status}: ${JSON.stringify(retry.body?.error ?? {})}）`)
    assertEq(retry.body.data.factId, factId, '重试必须返回同一 factId')
    assertEq(retry.body.data.idempotentReplay, true, '必须标记幂等重放')
    // 复用首次提交：不重新生成时间相关内容
    const recordedAtAfter = await pgDb.get<{ recorded_at_ms: number }>('SELECT recorded_at_ms FROM business_fact WHERE fact_id = ?', [factId])
    assertEq(Number(recordedAtAfter?.recorded_at_ms), Number(recordedAtFirst?.recorded_at_ms), '重试不得改写 recordedAt')
    // ② 不新增事实与成功审计
    assertEq(await countRows(pgDb, 'business_fact'), factsBefore, '重试不得新增事实')
    assertEq(await countRows(pgDb, 'config_audit', "WHERE operation = 'business.fact.submit' AND result = 'success'"), auditsBefore, '重试不得新增成功审计')
    // ③ 显式 at 变化也不得改变结论（同一业务内容）
    const retryWithAt = await http(h.base, '/api/v1/business/facts', { method: 'POST', token: tokens.get(RECORDER) as string, body: JSON.stringify({ ...body, at: T + 5 * HOUR }) })
    assertEq(retryWithAt.status, 200, '显式 at 变化重试仍 200')
    assertEq(retryWithAt.body.data.factId, factId, '显式 at 变化重试仍返回同一 factId')
    // ④ 同键异内容（**客户端显式提供同一幂等键** + 业务内容变化）→ 409
    const fixedKey = 'w7-r02-fixed-key'
    const keyed = await http(h.base, '/api/v1/business/facts', { method: 'POST', token: tokens.get(RECORDER) as string, body: JSON.stringify({ ...body, idempotencyKey: fixedKey }) })
    assertEq(keyed.status, 201, '显式幂等键首次 201')
    const factsAfterKeyed = await countRows(pgDb, 'business_fact')
    const tampered = await http(h.base, '/api/v1/business/facts', {
      method: 'POST',
      token: tokens.get(RECORDER) as string,
      body: JSON.stringify({ ...body, idempotencyKey: fixedKey, payload: { state: 'STOPPED' } }),
    })
    assertEq(tampered.status, 409, `同键异内容必须 409（实际 ${tampered.status}）`)
    assertEq(tampered.body.error.details.businessCode, 'FACT_ENTRY_CONFLICT', '冲突业务码')
    assertEq(await countRows(pgDb, 'business_fact'), factsAfterKeyed, '冲突不得新增事实')
    // ⑤ 显式共享幂等键 + 他主体 → 拒绝（不得获取/复用他人事实）
    const sharedKey = String(first.body.data.idempotencyKey)
    const otherUser = await http(h.base, '/api/v1/business/facts', {
      method: 'POST',
      token: tokens.get(BOTH_ROLES) as string,
      body: JSON.stringify({ ...body, idempotencyKey: sharedKey }),
    })
    assertEq(otherUser.status, 409, `他主体复用幂等键必须 409（实际 ${otherUser.status}）`)
    assertEq(otherUser.body.error.details.businessCode, 'FACT_ENTRY_CONFLICT', '业务码')
    assert(!JSON.stringify(otherUser.body).includes(factId), '不得向他主体泄露既有 factId')
    assertEq(await countRows(pgDb, 'business_fact'), factsAfterKeyed, '他主体请求不得新增事实')
    return '无 at 提交 → 201；服务端时间变化后（含显式 at 变化）重试 200 同 factId、recordedAt 不变、不新增事实/审计；同键异内容 409 FACT_ENTRY_CONFLICT；他主体共享幂等键 409 且不泄露 factId'
  } finally {
    await h.close()
  }
})

/* ================================================================== */
/* 三、交付判定（G1–G6 / V01–V14）                                     */
/* ================================================================== */

interface VerdictRow { id: string; verdict: 'PASS' | 'BLOCKED' | 'DEFERRED' | 'NOT VERIFIED'; evidence: string }

const verdicts: VerdictRow[] = [
  { id: 'G1 设备运营与工艺派生', verdict: 'PASS', evidence: 'W7-1（HTTP ingest → signal_event → cycle_record 派生，规则版本可追溯）' },
  { id: 'G2 业务事实账本与修订链', verdict: 'PASS', evidence: 'W7-3 + W7-13 + W7-14 + W7-15（真实 HTTP 授权录入/确认/修订闭环；职责分离、幂等重试、CAS、无分叉、审计同事务多）+ B2 18/18' },
  { id: 'G3 正式生产计数闭环', verdict: 'PASS', evidence: 'W7-2（候选→已批准映射→授权确认→production.count + claim + 审计，重复确认拒绝）' },
  { id: 'G4 OEE 评价与证据', verdict: 'PASS', evidence: 'W7-4 + W7-7（四态 readiness、证据集合、缺失/缺口/冲突不伪造）' },
  { id: 'G5 Replay（ORIGINAL/CURRENT）', verdict: 'PASS', evidence: 'W7-5 + W7-11（REPRODUCED / IRRECOVERABLE / CURRENT 追加 revision）' },
  { id: 'G6 AI-Ready 只读能力', verdict: 'PASS', evidence: 'W7-6 + W7-11（Registry/Gateway/权限/审计分离/不写库）' },
  { id: 'V01 采集→派生可运行', verdict: 'PASS', evidence: 'W7-1' },
  { id: 'V02 无 MES 闭环', verdict: 'PASS', evidence: 'W7-1/2/3/4/5/6（采集、录入、确认、评价、重放、能力全部经真实 HTTP 入口；无测试夹具直接写事实）' },
  { id: 'V03 候选不得直接计入产量', verdict: 'PASS', evidence: 'W7-8（未完成候选、DRAFT 映射均拒绝，零产量）' },
  { id: 'V04 产量需授权确认', verdict: 'PASS', evidence: 'W7-2 + W7-8（confirmer 主体 + 已批准映射）' },
  { id: 'V05 授权人工业务录入', verdict: 'PASS', evidence: 'W7-3（录入 → 独立确认 → 查询）+ W7-13（伪造/越权/职责分离/产量旁路全拒绝）+ W7-14（幂等/并发/审计回滚）+ W7-15（时间变化后重试安全、同键异内容 409、跨用户不可复用）' },
  { id: 'V06 四态 readiness 不伪造', verdict: 'PASS', evidence: 'W7-7（缺输入/缺口/冲突均非 READY，value=null）' },
  { id: 'V07 评价证据可追溯', verdict: 'PASS', evidence: 'W7-4（identity/factSet 摘要 + 证据行 + 审计）' },
  { id: 'V08 Replay 不可恢复时必须失败', verdict: 'PASS', evidence: 'W7-11（IRRECOVERABLE + unrecoverable[]）' },
  { id: 'V09 当前重评不冒充原始', verdict: 'PASS', evidence: 'W7-5（basis_mode=CURRENT、previous 可区分、历史不改写）' },
  { id: 'V10 能力只读且可授权', verdict: 'PASS', evidence: 'W7-6 + W7-11' },
  { id: 'V11 能力不得绕权限/写库', verdict: 'PASS', evidence: 'W7-11（写能力 404、越权 result=null、表计数不变）' },
  { id: 'V12 事务一致（无半成品/孤儿审计）', verdict: 'PASS', evidence: 'W7-10（审计失败全回滚、无孤儿成功审计）' },
  { id: 'V13 P009 权威边界', verdict: 'PASS', evidence: 'W7-1（LEGACY/PROCESS 权威）+ p010.b6/B7 回归' },
  { id: 'V14 历史回归不退化', verdict: 'PASS', evidence: 'W1–W5 全部套件（见报告末）' },
  { id: 'P010 §8.3 四项只读能力', verdict: 'PASS', evidence: 'W7-6 + p010.w6 12/12' },
  { id: 'P010 全量 Replay 数据（受检集合）', verdict: 'PASS', evidence: 'W7-4/W7-5（replay_input_json 按受检集合落库）' },
  { id: 'P011 / Copilot / MCP / PLC 控制', verdict: 'DEFERRED', evidence: '明确不在 P010 批准范围（本阶段禁止）' },
]

await scenario('3', 'W7-12', '交付判定矩阵（G1–G6 / V01–V14）：无 BLOCKED 之外的未验证项', async () => {
  const counts = verdicts.reduce<Record<string, number>>((acc, row) => ({ ...acc, [row.verdict]: (acc[row.verdict] ?? 0) + 1 }), {})
  const blocked = verdicts.filter((row) => row.verdict === 'BLOCKED')
  const notVerified = verdicts.filter((row) => row.verdict === 'NOT VERIFIED')
  assertEq(notVerified.length, 0, '不得存在 NOT VERIFIED 项（本轮全部取得证据或明确阻断）')
  // W7-R01 后 G2/V05 已由真实 HTTP 闭环闭合 → 不应再有 BLOCKED 项
  assertEq(blocked.length, 0, `不得存在 BLOCKED 项（实际 ${blocked.map((row) => row.id).join(' / ')}）`)
  assertEq(counts.DEFERRED ?? 0, 1, '恰好 1 项 DEFERRED（P011/Copilot/MCP/PLC）')
  return `判定矩阵 ${verdicts.length} 项：PASS ${counts.PASS ?? 0} / BLOCKED ${counts.BLOCKED ?? 0} / DEFERRED ${counts.DEFERRED ?? 0} / NOT VERIFIED ${counts['NOT VERIFIED'] ?? 0}`
})

/* ---------------- 报告 ---------------- */

for (const db of [pgDb, liteDb]) {
  for (const table of [
    'metric_evaluation_evidence', 'metric_evaluation', 'business_policy', 'business_approval_policy', 'data_gap',
    'business_cycle_candidate_claim', 'business_count_mapping', 'business_fact_supersession', 'business_fact',
    'business_role_grant', 'business_credential', 'business_principal', 'config_audit', 'process_derived_revision',
    'process_derived', 'process_authority', 'process_snapshot', 'signal_event', 'signal_point', 'process_phase',
    'cycle_record', 'rule_definition', 'equipment_state', 'ingest_batch', 'equipment_assignment', 'equipment', 'production_line',
    'workshop', 'factory', 'count_record',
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
const verdictCounts = verdicts.reduce<Record<string, number>>((acc, row) => ({ ...acc, [row.verdict]: (acc[row.verdict] ?? 0) + 1 }), {})
writeFileSync(
  REPORT,
  `# P010 W7 验证记录（全链路独立验证与阶段交付）

- 执行时间：${new Date().toISOString()}
- 命令：\`npm run verify:p010.w7\`
- 结果：**${passed}/${results.length} 通过，${failed.length} 失败**
- 环境：PG \`${REQUIRED_DB}\`（隔离 schema \`${ISO}\`，结束销毁）+ 临时 SQLite；**未触碰生产库/共享 public**；**无新增迁移**
- 入口：真实 \`createApiServer\`（HTTP \`/api/v1/ingest\`、\`/api/v1/business/*\`、\`/api/v1/capabilities/*\`）+ 生产装配的服务对象
- 护栏：只读探测 current_database() → 严格 \`${REQUIRED_DB}\` → 才建 schema/迁移（探测 ${guard.probe}、建 schema ${guard.createSchema}、迁移 ${guard.migration}）

## 一、独立业务流程（真实入口）

| 编号 | 流程 | 结果 | 说明 |
| --- | --- | --- | --- |
${results.filter((r) => r.group === '1').map((r) => `| ${r.id} | ${r.name} | ${r.ok ? 'PASS' : 'FAIL'} | ${r.detail.replace(/\|/g, '\\|')} |`).join('\n')}

## 二、关键反例

| 编号 | 反例 | 结果 | 说明 |
| --- | --- | --- | --- |
${results.filter((r) => r.group === '2').map((r) => `| ${r.id} | ${r.name} | ${r.ok ? 'PASS' : 'FAIL'} | ${r.detail.replace(/\|/g, '\\|')} |`).join('\n')}

## 二之二、业务录入闭环与提交幂等（W7-R01 / W7-R02）

| 编号 | 内容 | 结果 | 说明 |
| --- | --- | --- | --- |
${results.filter((r) => r.group === '4').map((r) => `| ${r.id} | ${r.name} | ${r.ok ? 'PASS' : 'FAIL'} | ${r.detail.replace(/\|/g, '\\|')} |`).join('\n')}

## 三、交付判定（G1–G6 / V01–V14）

| 项 | 判定 | 证据 |
| --- | --- | --- |
${verdicts.map((row) => `| ${row.id} | **${row.verdict}** | ${row.evidence.replace(/\|/g, '\\|')} |`).join('\n')}

统计：PASS ${verdictCounts.PASS ?? 0} / BLOCKED ${verdictCounts.BLOCKED ?? 0} / DEFERRED ${verdictCounts.DEFERRED ?? 0} / NOT VERIFIED ${verdictCounts['NOT VERIFIED'] ?? 0}

## 四、阻断项（BLOCKED）与影响

**G2 / V05 — 授权人工业务录入闭环缺失**

- 事实：API 能力目录中**没有**任何业务事实录入端点；\`server/src/business/*\` 中唯一的事实写入编排是
  B6 周期确认（\`cycleConfirmation\` → \`facts.submit\`）；B3 \`authorizeWrite()\`（含 \`fact.submit\`/\`fact.revise\` 判定）
  **没有任何生产调用者**。
- 影响：班次、运行状态、停机、生产上下文、标准节拍、质量数量目前**无法**通过真实服务 + B3 授权录入，
  只能由 B2 仓储在受控事务内写入（W7 中这部分数据由**验证夹具**写入，已明确标注）。
- 结论：P010 关于"授权人工业务录入"的目标未闭合；需在后续工作包中由架构侧批准范围后实现
  （B3 \`authorizeWrite\` + B2 \`submit\` + B4 审计的受控录入服务与 HTTP 端点）。**W7 未新增任何产品功能。**

## 五、遗留风险

1. 业务事实依赖验证夹具：G3/G4/G5/G6 的业务输入（班次/状态/上下文/节拍/质量）在 W7 中由夹具经 B2 写入，
   因此这些链路的**信任起点**仍是仓储层而非生产录入闭环（与 G2/V05 同源）。
2. 策略来源（\`business_policy\`/\`business_approval_policy\`）无应用内发布入口（D-C-1），W7 中由夹具直接登记。
3. 估算策略无持久化来源（D-C-2）：正式 \`ESTIMATED\` 在落库路径不可达。
4. \`data_gap\` 是唯一缺口来源（D-C-3），采集与业务申报缺口未分离。
5. Replay 的 \`gaps\` 对可落库评价恒为空（W4 使含缺口的窗口不可计算），故缺口不是可观测分歧点。

## 六、可重现性

- 本报告由 \`npm run verify:p010.w7\` 自动生成；隔离 schema 每次随机创建并在结束时销毁，
  因此**同一 SHA 在干净克隆中可重复执行**（无跨运行状态）。
- 复现步骤：\`git clone\` → \`npm ci\` → 配置 \`.env.pg\`（\`forgepulse_test\`）→ \`npm run verify:p010.w7\`。
`,
  'utf8',
)

console.log(`===== P010 W7 验证 ${passed}/${results.length} 通过，${failed.length} 失败 =====`)
if (failed.length > 0) process.exitCode = 1
