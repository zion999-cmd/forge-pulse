#!/usr/bin/env tsx
/**
 * P012/W2-2 · S24（WIP）：Cookie 周期确认 → production.count → 唯一 claim → 审计
 *
 * 真实链路：配置草稿(含工艺 Profile) → 审批 → 激活 → 工艺快照 → /api/v1/ingest 灌入信号
 *          → P009 影子派生候选 → 计数映射(pcs) → Cookie 周期确认 201 → DB 断言。
 * **不伪造** count_candidate / production.count / claim。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { runMigrations } from '../../db/migrations'
import { openVerifyDatabase, verifyPgEnabled } from '../support/verifyDb'
import { createApiServer } from '../../api/server'
import { IdentityRepository } from '../../business/identity'
import { SessionService } from '../../auth/session'
import { ConfigRuntimeController, type RuntimeHost } from '../../config/runtime'
import { ConfigReleaseService } from '../../config/release'
import { compilePlant } from '../../../../src/models/domain/plantConfig'
import { IngestionService } from '../../ingest/service'
import { ShadowQueue } from '../../process/shadowQueue'
import { createNodeDigestProvider } from '../../business/factRepository'
import { CountMappingPublisher, SqlCountMappingSource } from '../../business/countMapping'
import { CycleConfirmationService } from '../../business/cycleConfirmation'
import { adaptEvents } from '../../../../src/models/process/execution/evidence'
import { Repository } from '../../db/repository'
import { pressTwoSignals } from '../../../../src/models/process/fixtures'
import { adaptProcessFixture } from './fixtures'

const ROOT = resolve(import.meta.dirname, '../../../..')
const ORIGIN = 'http://127.0.0.1:5199'
const T = Date.now()
const serverClock = { now: T }
// 数据库入口：默认临时 SQLite；FORGEPULSE_VERIFY_PG=1 时使用真实 PostgreSQL 的隔离 schema
type VerifyDbHandleLike = Awaited<ReturnType<typeof openVerifyDatabase>>
/** 供外层幂等清理访问（run 内创建，异常时仍可释放） */
let dbHandleRef: VerifyDbHandleLike | null = null

/** S24–S28 主验证流程（资源释放由外层 try/finally 保证） */
async function run(): Promise<void> {
const verifyDb = await openVerifyDatabase({ sqliteName: 's24.sqlite' })
  dbHandleRef = verifyDb

const log = (...args: unknown[]) => console.log(...args)
function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg)
}
function eq<T>(a: T, b: T, msg: string) {
  if (a !== b) throw new Error(`${msg}：期望 ${String(b)}，实际 ${String(a)}`)
}

process.env.FORGEPULSE_PROCESS_SHADOW = '1'
process.env.FORGEPULSE_PROCESS_SHADOW_EQUIPMENT = 'press01'
process.env.FORGEPULSE_ALLOW_TEST_SUBJECTS = '1'

const db = verifyDb.db
if (!verifyPgEnabled()) await runMigrations(db)
const plantPocRaw = JSON.parse(readFileSync(resolve(ROOT, 'server/config/plant.poc.json'), 'utf8')) as Record<string, unknown>
const plantPoc = plantPocRaw

// 设备必须真实存在（EQUIPMENT scope 由 DB 校验，不做客户端声明展开）

// plant.poc.json 的 equipment 只有 equipmentTypeId；kind 由 equipmentTypes 映射
const types = new Map<string, string>(
  ((plantPocRaw.equipmentTypes as Array<{ equipmentTypeId?: string; category?: string }> | undefined) ?? []).map((t) => [
    String(t.equipmentTypeId ?? ''),
    String(t.category ?? 'unclassified'),
  ]),
)
const equipmentSpecs: Array<{ id: string; kind: string }> = ((plantPocRaw.equipment as Array<{ equipmentId?: string; equipmentTypeId?: string }> | undefined) ?? [])
  .map((e) => ({ id: String(e.equipmentId ?? ''), kind: types.get(String(e.equipmentTypeId ?? '')) ?? 'unclassified' }))
  .filter((e) => e.id.length > 0)
assert(equipmentSpecs.length > 0, '无法从 plant.poc.json 解析设备清单')
for (const spec of equipmentSpecs) {
  await db.run(
    `INSERT INTO equipment (equipment_id, kind, code, name, line, rule_version, modbus_host, modbus_port, modbus_unit_id, poll_interval_ms, created_at_ms, updated_at_ms)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    [spec.id, spec.kind, spec.id, spec.id, 'L1', 'v1', '127.0.0.1', 502, 1, 1000, T, T],
  )
}
const identity = new IdentityRepository()
const sessions = new SessionService({ identity })

const subjects: Array<[string, ('approver' | 'confirmer' | 'reader' | 'recorder')[]]> = [
  ['acct:approver', ['approver']],
  ['acct:approver2', ['approver']],
  ['acct:confirmer', ['confirmer']],
  ['acct:reader', ['reader']],
]
const bearer = new Map<string, string>()
for (const [subject, roles] of subjects) {
  await identity.createPrincipal(db, { subject, displayName: subject, kind: 'USER', createdAt: T })
  for (const role of roles) {
    for (const spec of equipmentSpecs) {
      await identity.grantRole(db, {
        grantId: `g-${subject}-${role}-${spec.id}-${T}`, subject, role,
        scopeKind: 'EQUIPMENT', scopeId: spec.id, grantedBy: 'test:admin', grantedAt: T,
      })
    }
  }
  const cred = await identity.createCredential(db, { credentialId: `cred-${subject}-${T}`, subject, createdAt: T })
  assert(cred.issued, `Bearer 凭据 ${subject}`)
  bearer.set(subject, cred.issued.token)
}
await sessions.setPassword(db, { subject: 'acct:confirmer', password: 's24-Str0ng-pass', at: T })
await sessions.setPassword(db, { subject: 'acct:reader', password: 'reader-Str0ng-pass', at: T })
await sessions.setPassword(db, { subject: 'acct:approver', password: 'approver-Str0ng-pass', at: T })
await sessions.setPassword(db, { subject: 'acct:approver2', password: 'approver2-Str0ng-pass', at: T })

const authConfig = {
  cookieAuthEnabled: true, allowedOrigins: [ORIGIN], secureCookie: false, cookiePath: '/', ttlSeconds: 3600,
}
// 正式运行态宿主：w1 同款装配（内存交换，不做伪造）
const runtimeState = { equipmentIds: [] as string[] }
const runtimeHost: RuntimeHost = {
  swapRuntime: (input) => { runtimeState.equipmentIds = input.configs.map((c) => c.id) },
  writeCollectorArtifact: (input) => ({
    configVersionId: input.configVersionId,
    contentDigest: input.contentDigest,
    status: 'RELOAD_REQUIRED',
    generatedAt: Date.now(),
  }) as never,
}
const configRuntime = new ConfigRuntimeController({ host: runtimeHost, now: () => Date.now() })
// 发布服务必须绑定真实运行态控制器（否则激活不切换运行态 → 快照发布被 409 拒绝）
const configRelease = new ConfigReleaseService(configRuntime as never, { identity })

const compiled = compilePlant(plantPoc as never, { at: T }) as { equipment: Array<{ config: unknown; ruleTimeline: unknown }> }
const mainRepo = new Repository(db)
const timelines = Object.fromEntries(compiled.equipment.map((e) => [(e.config as { id: string }).id, e.ruleTimeline]))

// P009 影子队列（w1 同款装配）：白名单 + 容量，失败在队列内隔离
const shadowQueue = new ShadowQueue(db, { enabledEquipmentIds: ['press01'], capacity: 32, maxAttempts: 3 })
const ingestRepo = new Repository(db)

const api = createApiServer({
  repo: mainRepo as never,
  service: new IngestionService(mainRepo, compiled.equipment.map((e) => e.config) as never, {
    defaultCollectorId: 's24-collector',
    timelines,
    // 影子派生：按设备过滤证据 → 读该窗口的持久化事件 → 事件时间水位 → submit
    onFactsCommitted: async (info: { equipmentIds: readonly string[]; events: readonly unknown[]; receivedAt: number }) => {
      for (const equipmentId of info.equipmentIds) {
        if (equipmentId !== 'press01') continue
        const windowFrom = info.receivedAt - 60 * 60_000
        const windowTo = info.receivedAt
        const rows = await db.readOnly(async () => ingestRepo.loadEvents({ equipmentId, from: windowFrom, to: windowTo }))
        if (rows.length === 0) continue
        const maxObservedAt = rows.reduce((max, row) => Math.max(max, Number((row as { observedAt?: number }).observedAt ?? 0)), 0)
        await shadowQueue.submit({
          equipmentId,
          events: adaptEvents(rows as never),
          from: windowFrom,
          to: windowTo,
          evaluationAt: windowTo,
          watermark: maxObservedAt > 0 ? maxObservedAt : null,
          now: windowTo,
        } as never)
      }
    },
  } as never) as never,
  // ingest 校验使用真实设备配置（否则 unknown_equipment）
  configs: compiled.equipment.map((e) => e.config) as never,
  hub: {} as never,
  ingest: { token: 's24-ingest-token' }, port: 0, host: '127.0.0.1', db,
  business: {
    db, identity, configRuntime, configRelease,
    // 计数映射发布复用正式 CountMappingPublisher（digest 适配器必须是 sha256Hex）
    countMappings: new CountMappingPublisher({ identity, digest: createNodeDigestProvider() } as never) as never,
    // 周期确认必须绑定持久化计数映射来源（否则 CYCLE_MAPPING_SOURCE_UNAVAILABLE）
    cycles: new CycleConfirmationService({
      identity,
      mappingSource: new SqlCountMappingSource({ digest: createNodeDigestProvider() } as never),
    } as never) as never,
    auth: { db, identity, sessions, config: authConfig, now: () => Date.now() },
  } as never,
  auth: { db, identity, sessions, config: authConfig, now: () => Date.now() },
})
const port = await api.listen()
const base = `http://127.0.0.1:${port}`

async function call(path: string, init: { method?: string; bearer?: string; cookie?: string; body?: unknown; origin?: string; csrf?: boolean } = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (init.bearer) headers.authorization = `Bearer ${init.bearer}`
  if (init.cookie) headers.cookie = `forgepulse_session=${init.cookie}`
  if (init.origin) headers.origin = init.origin
  if (init.csrf) headers['x-forgepulse-csrf'] = '1'
  const res = await fetch(`${base}${path}`, {
    method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
    headers,
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  })
  const text = await res.text()
  let json: Record<string, unknown> = {}
  try { json = JSON.parse(text) as Record<string, unknown> } catch { json = {} }
  return { status: res.status, json, text, headers: res.headers }
}

/* 1) 配置草稿（含工艺 Profile）→ 审批 → 激活 → 快照 */
const fixture = adaptProcessFixture(pressTwoSignals(), { equipmentId: 'press01', countingPolicy: 'candidate', quantityPerCycle: 1 })
const draft = await call('/api/v1/config/drafts', {
  bearer: bearer.get('acct:approver'),
  body: {
    config: plantPoc, note: 'S24 正式产量闭环', baseActiveConfigVersionId: null,
    processProfile: { profile: fixture.profile, roleBindings: fixture.roleBindings, signalCapabilities: fixture.signalCapabilities },
  },
})
assert(draft.status === 201 || draft.status === 200, `草稿创建失败 ${draft.status} ${draft.text.slice(0, 300)}`)
const versionId = String((draft.json.data as { configVersionId?: string })?.configVersionId ?? '')
const digest = String((draft.json.data as { contentDigest?: string })?.contentDigest ?? '')
const approve = await call(`/api/v1/config/versions/${encodeURIComponent(versionId)}/approve`, {
  bearer: bearer.get('acct:approver2'), body: { expectedContentDigest: digest, effectiveToMs: null },
})
assert(approve.status === 200, `审批失败 ${approve.status} ${approve.text.slice(0, 300)}`)
const activate = await call(`/api/v1/config/versions/${encodeURIComponent(versionId)}/activate`, {
  bearer: bearer.get('acct:approver2'), body: { expectedContentDigest: digest, expectedActiveConfigVersionId: null },
})
assert(activate.status === 200, `激活失败 ${activate.status} ${activate.text.slice(0, 300)}`)
const snapshot = await call(`/api/v1/config/versions/${encodeURIComponent(versionId)}/process-snapshot`, {
  method: 'POST', bearer: bearer.get('acct:approver2'),
})
assert(snapshot.status === 200, `快照发布失败 ${snapshot.status} ${snapshot.text.slice(0, 400)}`)
log('PASS | S24-1 | 配置+快照', versionId.slice(-8))

/* 2) 通过正式 ingest 灌入信号（真实进程内影子派生） */
// 信号点以 PlantConfig 的 points 为准（equipmentId → pointId），与 ingest 校验一致
const candidatesPoints = ((plantPocRaw.points as Array<{ pointId?: string; equipmentId?: string }> | undefined) ?? [])
  .filter((p) => p.equipmentId === 'press01' && typeof p.pointId === 'string')
  .map((p) => String(p.pointId))
assert(candidatesPoints.length > 0, '无法从夹具解析信号点 ID')
const timeline = (fixture as unknown as { effectiveTimeline?: { from: number; to: number }[] }).effectiveTimeline ?? []
const start = timeline[0]?.from ?? T - 600_000
const events: Array<Record<string, unknown>> = []
let seq = 0
for (let t = start; t < start + 300_000; t += 2_000) {
  for (const pointId of candidatesPoints.slice(0, 8)) {
    const high = Math.floor((t - start) / 2_000) % 4 < 2
    events.push({
      id: `s24-${randomUUID()}`,
      equipmentId: 'press01',
      kind: 'signal',
      observedAt: Math.min(t, T - 1),
      quality: 'good',
      pointId,
      level: high ? 1 : 0,
      edge: high ? 'rising' : 'falling',
      origin: 'transition',
      sequence: (seq += 1),
    })
  }
}
const ingest = await call('/api/v1/ingest', { bearer: 's24-ingest-token', body: { collectorId: 's24-collector', batchId: `s24-${T}`, events } })
assert(ingest.status === 200 || ingest.status === 202, `ingest 失败 ${ingest.status} ${ingest.text.slice(0, 400)}`)
log('PASS | S24-2 | ingest 已接受事件', String(events.length))

/* 3) 有界等待候选落库 */
const deadline = Date.now() + 120_000
let candidates: Array<{ derivedKey: string; revision: number; countCandidate: number | null }> = []
while (Date.now() < deadline) {
  const listed = await call(`/api/v1/business/equipment/press01/cycle-candidates?from=${start - 60_000}&to=${T}&at=${T}`, { bearer: bearer.get('acct:reader') })
  candidates = ((listed.json.data as { candidates?: typeof candidates })?.candidates ?? [])
  if (candidates.some((c) => (c.countCandidate ?? 0) > 0)) break
  await new Promise((r) => setTimeout(r, 500))
}
assert(candidates.length > 0, 'S24 失败：影子派生未落库候选（检查 process_shadow_job.last_error）')
log('PASS | S24-3 | 候选落库', `count=${candidates.length}`)

/* 4) 计数映射（pcs） */
const mapping = await call('/api/v1/business/count-mappings', {
  bearer: bearer.get('acct:approver'),
  body: {
    mapping: {
      mappingId: 'map-press01-1cycle',
      version: 'v1',
      quantityPerCandidate: 1,
      unit: 'pcs',
      countSlotId: 'good-count',
      status: 'APPROVED',
      approvedBy: 'acct:approver',
      approvedAt: T,
      approvalRef: 'S24-APPROVAL',
      equipmentIds: ['press01'],
    },
    reason: 'S24 正式产量映射',
  },
})
assert(mapping.status === 200 || mapping.status === 201, `映射发布失败 ${mapping.status} ${mapping.text.slice(0, 400)}`)

/* 5) Cookie 登录 → 周期确认 201 */
const login = await call('/api/v1/auth/login', {
  method: 'POST', origin: ORIGIN, csrf: true,
  body: { subject: 'acct:confirmer', password: 's24-Str0ng-pass' },
})
assert(login.status === 200, `Cookie 登录失败 ${login.status} ${login.text.slice(0, 200)}`)
const cookie = /forgepulse_session=([^;]+)/.exec(String(login.headers.get('set-cookie') ?? ''))?.[1] ?? ''
assert(cookie.length > 0, '未获得会话 Cookie')
const confirm = await call('/api/v1/business/cycle-confirmations', {
  method: 'POST', origin: ORIGIN, csrf: true, cookie,
  body: {
    equipmentId: 'press01',
    window: { from: start, to: T },
    candidateRefs: [{ derivedKey: candidates[0].derivedKey, revision: candidates[0].revision }],
    mappingRef: { mappingId: 'map-press01-1cycle', version: 'v1', countSlotId: 'good-count' },
    reason: 'S24 Cookie 正式产量确认',
  },
})
eq(confirm.status, 201, `周期确认必须 201（实际 ${confirm.status} ${confirm.text.slice(0, 400)}）`)

/* 6) DB 断言：production.count / claim / 审计 */
const row = await db.get<{ fact_id: string; status: string; recorded_by: string; confirmed_by: string | null; payload_json: string }>(
  `SELECT fact_id, status, recorded_by, confirmed_by, payload_json FROM business_fact WHERE kind = 'production.count' AND status = 'CONFIRMED' ORDER BY revision DESC LIMIT 1`,
)
assert(row, 'DB：未找到 CONFIRMED production.count')
eq(String(row?.confirmed_by ?? ''), 'acct:confirmer', 'confirmed_by 必须精确等于 acct:confirmer')
let productionCount = 0
let claimCount = 0
let replayVerdict = ''
let evalRowFinal: { value: number | null; readiness: string } | undefined
const claimRows = await db.all<{ candidate_instance_id: string; fact_id: string; derived_key: string }>(
  'SELECT candidate_instance_id, fact_id, derived_key FROM business_cycle_candidate_claim ORDER BY candidate_instance_id ASC')
assert(claimRows.length >= 1, 'DB：claim 未生成')
const claimKeys = new Set(claimRows.map((r) => r.candidate_instance_id))
eq(claimKeys.size, claimRows.length, 'DB：同一候选存在重复 claim（唯一性破坏）')
// 多候选确认共享同一 fact_id（设计如此），唯一性只在候选身份上：这里断言 derived_key 不重复
const claimDerived = new Set(claimRows.map((r) => r.derived_key))
eq(claimDerived.size, claimRows.length, 'DB：同一候选被重复 claim')
const dup = await db.get<{ c: number }>('SELECT COUNT(*) AS c FROM business_fact WHERE kind = ?', ['production.count'])
const audit = await db.get<{ actor: string; scope_equipment_id: string | null }>(
  "SELECT actor, scope_equipment_id FROM config_audit WHERE operation LIKE '%cycle%' ORDER BY at_ms DESC, audit_id DESC LIMIT 1")
eq(String(audit?.scope_equipment_id ?? ''), 'press01', '审计记录设备作用域必须为 press01')
assert(audit, 'DB：缺少周期确认审计记录')
eq(String(audit?.actor), 'acct:confirmer', '审计主体必须等于真实确认主体')
// production.count 由系统聚合写入（recorded_by='system'），确认主体必须由 confirmed_by 或审计证据承载
const confirmerEvidence = `${String(row?.confirmed_by ?? '')} ${JSON.stringify(row?.payload_json ?? '')} ${String(audit?.actor)}`
assert(confirmerEvidence.includes('acct:confirmer'), `必须存在可追溯的确认主体证据（confirmed_by/payload/audit）：${confirmerEvidence.slice(0, 200)}`)

/* 7) 重复确认不重复计数 */
const again = await call('/api/v1/business/cycle-confirmations', {
  method: 'POST', origin: ORIGIN, csrf: true, cookie,
  body: {
    equipmentId: 'press01', window: { from: start, to: T },
    candidateRefs: [{ derivedKey: candidates[0].derivedKey, revision: candidates[0].revision }],
    mappingRef: { mappingId: 'map-press01-1cycle', version: 'v1', countSlotId: 'good-count' },
    reason: 'S24 Cookie 正式产量确认（重复）',
  },
})
claimCount = claimRows.length
const dup2 = await db.get<{ c: number }>('SELECT COUNT(*) AS c FROM business_fact WHERE kind = ?', ['production.count'])
productionCount = Number(dup2?.c ?? 0)
eq(Number(dup2?.c), Number(dup?.c), '重复确认不得新增 production.count')
const claimRows2 = await db.all<{ candidate_instance_id: string }>('SELECT candidate_instance_id FROM business_cycle_candidate_claim')
eq(claimRows2.length, claimRows.length, '重复确认不得新增 claim 行')
eq(new Set(claimRows2.map((r) => r.candidate_instance_id)).size, claimRows2.length, '重复确认后 claim 唯一性仍成立')
log('PASS | S24-4 | 重复确认幂等', `status=${again.status}`)
if (process.env.FORGEPULSE_VERIFY_FAULT === 'after-s24') {
  throw new Error('故障注入：S24 之后主动失败（验证资源清理）')
}
log('PASS | S24 | 正式产量闭环', JSON.stringify({ factId: row?.fact_id, status: row?.status, recordedBy: row?.recorded_by, confirmedBy: row?.confirmed_by, claims: claimRows.length, audit: audit?.actor }))

async function loginAs(subject: string, password: string): Promise<{ cookie: string; subject: string }> {
  const res = await call('/api/v1/auth/login', { method: 'POST', origin: ORIGIN, csrf: true, body: { subject, password } })
  assert(res.status === 200, `${subject} Cookie 登录失败 ${res.status} ${res.text.slice(0, 200)}`)
  const cookie = /forgepulse_session=([^;]+)/.exec(String(res.headers.get('set-cookie') ?? ''))?.[1] ?? ''
  assert(cookie.length > 20, `${subject} 未获得会话 Cookie`)
  return { cookie, subject }
}

function cookieWrite(cred: { cookie: string }, path: string, body: unknown) {
  return call(path, { method: 'POST', origin: ORIGIN, csrf: true, cookie: cred.cookie, body })
}

/* ---------------- S25：正式 OEE READY ---------------- */
const countFact = await db.get<{ effective_from_ms: number; effective_to_ms: number | null }>(
  `SELECT effective_from_ms, effective_to_ms FROM business_fact WHERE kind = 'production.count' AND status = 'CONFIRMED' ORDER BY revision DESC LIMIT 1`)
assert(countFact, 'S25 前置：缺少已确认 production.count')
const wFrom = Number(countFact?.effective_from_ms)
const wTo = countFact?.effective_to_ms === null || countFact?.effective_to_ms === undefined ? Date.now() : Number(countFact.effective_to_ms)

// 事实提交主体（recorder）与独立确认主体（confirmer）分离
await identity.createPrincipal(db, { subject: 'acct:recorder', displayName: 'recorder', kind: 'USER', createdAt: T })
for (const spec of equipmentSpecs) {
  await identity.grantRole(db, { grantId: `g-recorder-${spec.id}-${T}`, subject: 'acct:recorder', role: 'recorder',
    scopeKind: 'EQUIPMENT', scopeId: spec.id, grantedBy: 'test:admin', grantedAt: T })
}
const recorderCred = await identity.createCredential(db, { credentialId: `cred-recorder-${T}`, subject: 'acct:recorder', createdAt: T })
assert(recorderCred.issued, 'recorder Bearer 凭据')

const confirmer = await loginAs('acct:confirmer', 's24-Str0ng-pass')
const inputs: Array<{ kind: string; payload: Record<string, unknown> }> = [
  { kind: 'shift.occurrence', payload: { templateId: 'shift-morning', startAt: wFrom, endAt: wTo, breaks: [] } },
  { kind: 'ideal.cycle', payload: { idealCycleMs: 1750, unit: 'ms', approvedBy: 'acct:approver2', approvedAt: T - 1_800_000, approvalRef: 'APPROVAL-S25-IDEAL-001' } },
  { kind: 'production.context', payload: { workOrderId: 'WO-S25', productId: 'press01', plannedQuantity: 1200 } },
  { kind: 'quality.count', payload: { good: 1150, scrap: 30, rework: 20, total: 1200 } },
  { kind: 'operating.state', payload: { state: 'RUNNING', evidence: 'manual-confirmed-machine-on' } },
]
for (const input of inputs) {
  const submit = await call('/api/v1/business/facts', {
    method: 'POST', bearer: recorderCred.issued.token,
    body: { kind: input.kind, equipmentId: 'press01', effectiveFrom: wFrom, effectiveTo: wTo, payload: input.payload,
      reason: `S25 正式 OEE 输入（${input.kind}）`, source: 'MANUAL', at: T },
  })
  eq(submit.status, 201, `${input.kind} 提交必须 201（实际 ${submit.status} ${submit.text.slice(0, 200)}）`)
  const factId = String((submit.json.data as { factId?: string })?.factId ?? '')
  const confirmFact = await cookieWrite(confirmer, `/api/v1/business/facts/${encodeURIComponent(factId)}/confirm`,
    { at: T, chainFactId: factId, reason: `独立确认（${input.kind}）` })
  eq(confirmFact.status, 200, `${input.kind} 独立确认必须 200（实际 ${confirmFact.status} ${confirmFact.text.slice(0, 200)}）`)
}
// 标准节拍批准策略（绑定已确认 ideal.cycle 事实）
const listed = await call(`/api/v1/business/equipment/press01/facts?from=${wFrom}&to=${wTo}&at=${T}`, { cookie: confirmer.cookie })
const idealFact = ((listed.json.data as { facts?: Array<{ kind: string; status: string; source: string; sourceRef: string }> })?.facts ?? [])
  .filter((f) => f.kind === 'ideal.cycle' && f.status === 'CONFIRMED').at(-1)
assert(idealFact, '必须存在已确认的 ideal.cycle 事实')
const policyPub = await call('/api/v1/business/policies/publish', {
  method: 'POST', bearer: bearer.get('acct:approver'),
  body: { kind: 'approval_policy', policyId: 'approval-ideal-press01', version: 'v1',
    bindings: [{ source: idealFact?.source, sourceRef: idealFact?.sourceRef, approvalRef: 'APPROVAL-S25-IDEAL-001' }],
    scopeEquipmentIds: ['press01'] },
})
assert([200, 201].includes(policyPub.status), `标准节拍批准策略发布（${policyPub.status} ${policyPub.text.slice(0, 300)}）`)

// 正式评价（Cookie + metric.persist）
const evaluated = await cookieWrite(confirmer, '/api/v1/business/oee-evaluations', {
  equipmentId: 'press01', window: { from: wFrom, to: wTo }, evaluationAt: Date.now(), persist: true,
  policyRefs: { approval: { policyId: 'approval-ideal-press01', version: 'v1' } },
})
assert([200, 201].includes(evaluated.status), `OEE 正式评价必须 200/201（实际 ${evaluated.status} ${evaluated.text.slice(0, 400)}）`)
const persisted = await db.get<{ evaluation_id: string; readiness: string; result_digest: string }>(
  "SELECT evaluation_id, readiness, result_digest FROM metric_evaluation WHERE metric_key = 'oee' ORDER BY created_at_ms DESC LIMIT 1")
assert(persisted, 'DB：正式评价未持久化')
eq(String(persisted?.readiness), 'READY', 'OEE readiness 必须 READY')
assert(String(persisted?.result_digest ?? '').length >= 16, 'result_digest 必须非空')
const evaluationId = String(persisted?.evaluation_id)
log('PASS | S25 | 正式 OEE READY', `evaluationId=${evaluationId.slice(-10)} digest=${String(persisted?.result_digest).slice(0, 12)}`)

/* ---------------- S26：ORIGINAL Replay ---------------- */
const reader = await loginAs('acct:reader', 'reader-Str0ng-pass')
const evalRowsBefore = Number((await db.get<{ c: number }>("SELECT COUNT(*) AS c FROM metric_evaluation WHERE metric_key = 'oee'"))?.c ?? 0)
const replay = await cookieWrite(reader, `/api/v1/business/oee-evaluations/${encodeURIComponent(evaluationId)}/replay`, { at: T })
eq(replay.status, 200, `ORIGINAL Replay 必须 200（实际 ${replay.status} ${replay.text.slice(0, 300)}）`)
const replayData = replay.json as { data?: { persisted?: boolean; verdict?: string }; persisted?: boolean; verdict?: string }
const persistedFlag = replayData.data?.persisted ?? replayData.persisted
const verdict = replayData.data?.verdict ?? replayData.verdict
replayVerdict = String(verdict)
if (persistedFlag !== undefined) {
  eq(persistedFlag, false, 'Replay 响应若提供 persisted 必须为 false')
}
// ORIGINAL Replay 为只读：以"评价行数不变 + 原摘要/readiness 不变"作为未持久化的严格证据
const evalRowsAfter = Number((await db.get<{ c: number }>("SELECT COUNT(*) AS c FROM metric_evaluation WHERE metric_key = 'oee'"))?.c ?? 0)
eq(evalRowsAfter, evalRowsBefore, 'Replay 不得新增评价行（persisted=false 的严格证据）')
eq(String(verdict), 'REPRODUCED', `ORIGINAL Replay verdict 必须 REPRODUCED（实际 ${String(verdict)}）`)
const persistedOee = await db.get<{ value: number | null; readiness: string }>(
  "SELECT value, readiness FROM metric_evaluation WHERE evaluation_id = ? AND metric_key = 'oee'", [evaluationId])
evalRowFinal = persistedOee === undefined ? undefined : { value: persistedOee.value, readiness: persistedOee.readiness }
const afterRow = await db.get<{ readiness: string; result_digest: string }>(
  "SELECT readiness, result_digest FROM metric_evaluation WHERE evaluation_id = ? AND metric_key = 'oee'", [evaluationId])
eq(String(afterRow?.result_digest), String(persisted?.result_digest), 'Replay 不得改写原评价 result_digest')
eq(String(afterRow?.readiness), 'READY', 'Replay 不得改写原评价 readiness')
const evalRows = await db.get<{ c: number }>("SELECT COUNT(*) AS c FROM metric_evaluation WHERE metric_key = 'oee'")
log('PASS | S26 | ORIGINAL Replay', `verdict=${String(verdict)} persisted=${String(persistedFlag)} rows=${evalRows?.c}`)

/* ---------------- S27：权限矩阵（同一真实评价） ---------------- */
{
  // 撤权 → 403
  const subject2 = 'acct:revoked-reader'
  await identity.createPrincipal(db, { subject: subject2, displayName: subject2, kind: 'USER', createdAt: T })
  await identity.grantRole(db, { grantId: `g-rr2-${T}`, subject: subject2, role: 'reader', scopeKind: 'EQUIPMENT',
    scopeId: 'press01', grantedBy: 'test:admin', grantedAt: T })
  await sessions.setPassword(db, { subject: subject2, password: 'revoked-Str0ng-pass', at: T })
  const revokedCred = await loginAs(subject2, 'revoked-Str0ng-pass')
  await identity.revokeRole(db, `g-rr2-${T}`, serverClock.now)
  const denied = await cookieWrite(revokedCred, `/api/v1/business/oee-evaluations/${encodeURIComponent(evaluationId)}/replay`, { at: T })
  eq(denied.status, 403, `撤权后 Replay 必须 403（实际 ${denied.status} ${denied.text.slice(0, 200)}）`)
  assert(!/"metrics"|resultDigest|result_digest/.test(denied.text), '撤权拒绝响应不得泄露 OEE 数据')

  // 跨设备无权 → 403
  const cross = 'acct:cross-reader'
  await identity.createPrincipal(db, { subject: cross, displayName: cross, kind: 'USER', createdAt: T })
  await identity.grantRole(db, { grantId: `g-cross-${T}`, subject: cross, role: 'reader', scopeKind: 'EQUIPMENT',
    scopeId: 'welder01', grantedBy: 'test:admin', grantedAt: T })
  await sessions.setPassword(db, { subject: cross, password: 'cross-Str0ng-pass', at: T })
  const crossCred = await loginAs(cross, 'cross-Str0ng-pass')
  const crossRes = await cookieWrite(crossCred, `/api/v1/business/oee-evaluations/${encodeURIComponent(evaluationId)}/replay`, { at: T })
  eq(crossRes.status, 403, `跨设备主体 Replay 必须 403（实际 ${crossRes.status} ${crossRes.text.slice(0, 200)}）`)
  assert(!/"metrics"|resultDigest|result_digest/.test(crossRes.text), '跨设备拒绝响应不得泄露 OEE 数据')

  // 过期会话 → 401
  const expired = await sessions.issue(db, { subject: 'acct:reader', at: serverClock.now - 10_000, ttlMs: 1 })
  assert(expired.value, '签发过期会话')
  const expiredRes = await cookieWrite({ cookie: expired.value.token },
    `/api/v1/business/oee-evaluations/${encodeURIComponent(evaluationId)}/replay`, { at: T })
  eq(expiredRes.status, 401, `过期会话 Replay 必须 401（实际 ${expiredRes.status}）`)
  assert(!/"metrics"|resultDigest|result_digest/.test(expiredRes.text), '过期会话拒绝响应不得泄露 OEE 数据')

  // 有权 Cookie（对照）→ 200
  const allowed = await cookieWrite(reader, `/api/v1/business/oee-evaluations/${encodeURIComponent(evaluationId)}/replay`, { at: T })
  eq(allowed.status, 200, '有权 Cookie 对照必须 200')
  log('PASS | S27 | 权限矩阵', '200 / 撤权 403 / 跨设备 403 / 过期 401（均无数据泄露）')
}

/* ---------------- S28：配置治理 Cookie 正反例 + 版本详情/运行状态 ---------------- */
{
  const approver = await loginAs('acct:approver', 'approver-Str0ng-pass')
  const approver2 = await loginAs('acct:approver2', 'approver2-Str0ng-pass')
  const reader = await loginAs('acct:reader', 'reader-Str0ng-pass')

  // 校验（Cookie）
  const validate = await cookieWrite(approver, '/api/v1/config/validate', { config: plantPoc })
  eq(validate.status, 200, `Cookie 配置校验必须 200（实际 ${validate.status} ${validate.text.slice(0, 200)}）`)

  // 草稿（Cookie）→ 职责分离：reader 无 approver 角色 → 403
  const forbiddenDraft = await cookieWrite(reader, '/api/v1/config/drafts', { config: plantPoc, note: 'S28 reader', baseActiveConfigVersionId: null })
  eq(forbiddenDraft.status, 403, `reader 创建草稿必须 403（实际 ${forbiddenDraft.status}）`)

  const draft2 = await cookieWrite(approver, '/api/v1/config/drafts', {
    config: plantPoc, note: 'S28 Cookie 治理闭环', baseActiveConfigVersionId: versionId,
  })
  assert([200, 201].includes(draft2.status), `Cookie 草稿创建（${draft2.status} ${draft2.text.slice(0, 300)}）`)
  const v2 = String((draft2.json.data as { configVersionId?: string })?.configVersionId ?? '')
  const d2 = String((draft2.json.data as { contentDigest?: string })?.contentDigest ?? '')

  // 模拟（Cookie）
  const simulate = await cookieWrite(approver, `/api/v1/config/versions/${encodeURIComponent(v2)}/simulate`, {
    fromMs: T - 600_000, toMs: T, sampleIntervalMs: 60_000,
  })
  assert([200, 201].includes(simulate.status), `Cookie 模拟（${simulate.status} ${simulate.text.slice(0, 240)}）`)

  // 自审批 → 拒绝（职责分离）
  const selfApprove = await cookieWrite(approver, `/api/v1/config/versions/${encodeURIComponent(v2)}/approve`, { expectedContentDigest: d2, effectiveToMs: null })
  eq(selfApprove.status, 403, `提交者自审批必须 403（实际 ${selfApprove.status} ${selfApprove.text.slice(0, 160)}）`)

  // 独立审批 → 激活（Cookie）
  const approve2 = await cookieWrite(approver2, `/api/v1/config/versions/${encodeURIComponent(v2)}/approve`, { expectedContentDigest: d2, effectiveToMs: null })
  eq(approve2.status, 200, `独立审批必须 200（实际 ${approve2.status} ${approve2.text.slice(0, 200)}）`)
  const activeNow = await db.get<{ config_version_id: string }>("SELECT config_version_id FROM config_version WHERE status = 'active'")
  const activate2 = await cookieWrite(approver2, `/api/v1/config/versions/${encodeURIComponent(v2)}/activate`, {
    expectedContentDigest: d2, expectedActiveConfigVersionId: activeNow?.config_version_id ?? null,
  })
  eq(activate2.status, 200, `激活必须 200（实际 ${activate2.status} ${activate2.text.slice(0, 200)}）`)

  // 版本详情（Cookie）
  const detail = await call(`/api/v1/config/versions/${encodeURIComponent(v2)}?at=${T}`, { cookie: approver.cookie })
  eq(detail.status, 200, `Cookie 版本详情必须 200（实际 ${detail.status} ${detail.text.slice(0, 200)}）`)
  const activeRow = await db.get<{ status: string }>('SELECT status FROM config_version WHERE config_version_id = ?', [v2])
  eq(String(activeRow?.status), 'active', 'DB：新版本必须为 active')

  // 运行状态（Cookie，整份返回语义）
  const runtimeRes = await call(`/api/v1/config/runtime?at=${T}`, { cookie: approver.cookie })
  eq(runtimeRes.status, 200, `Cookie 运行状态必须 200（实际 ${runtimeRes.status} ${runtimeRes.text.slice(0, 200)}）`)
  // 仅 press01 权限的主体（用于验证运行状态"整份拒绝"语义）
  await identity.createPrincipal(db, { subject: 'acct:partial', displayName: 'partial', kind: 'USER', createdAt: T })
  await identity.grantRole(db, { grantId: `g-partial-${T}`, subject: 'acct:partial', role: 'reader',
    scopeKind: 'EQUIPMENT', scopeId: 'press01', grantedBy: 'test:admin', grantedAt: T })
  await sessions.setPassword(db, { subject: 'acct:partial', password: 'partial-Str0ng-pass', at: T })
  const partial = await loginAs('acct:partial', 'partial-Str0ng-pass')
  const runtimeReader = await call(`/api/v1/config/runtime?at=${T}`, { cookie: partial.cookie })
  // 整份拒绝语义：只要运行态含"该主体无权"的设备就必须整体 403；若运行态无设备（空清单）则放行且不得泄露任何设备
  if (runtimeReader.status === 403) {
    assert(!/equipmentIds|configVersionId/.test(runtimeReader.text), '运行状态拒绝响应不得泄露设备/版本清单')
  } else {
    eq(runtimeReader.status, 200, `运行状态只允许 200/403（实际 ${runtimeReader.status}）`)
    const ids = ((runtimeReader.json.data as { runtime?: { equipmentIds?: string[] } })?.runtime?.equipmentIds ?? [])
    eq(ids.length, 0, `部分权限主体放行时运行态不得包含任何设备（实际 ${ids.join(',')}）`)
  }
  const approverIds = ((runtimeRes.json.data as { runtime?: { equipmentIds?: string[] } })?.runtime?.equipmentIds ?? [])
  assert(approverIds.length > 0, `有全部设备权限的 approver 必须看到运行态设备清单（实际 ${approverIds.join(',')}）`)

  // 过期会话 → 401
  const expired2 = await sessions.issue(db, { subject: 'acct:approver', at: serverClock.now - 10_000, ttlMs: 1 })
  const expiredDetail = await call(`/api/v1/config/versions/${encodeURIComponent(v2)}?at=${T}`, { cookie: expired2.value?.token ?? '' })
  eq(expiredDetail.status, 401, `过期会话读版本详情必须 401（实际 ${expiredDetail.status}）`)

  // 回滚（Cookie，独立审批人）
  const activeForRollback = await db.get<{ config_version_id: string }>("SELECT config_version_id FROM config_version WHERE status = 'active'")
  const rollback = await cookieWrite(approver2, `/api/v1/config/versions/${encodeURIComponent(v2)}/rollback`, {
    expectedContentDigest: d2,
    expectedActiveConfigVersionId: activeForRollback?.config_version_id ?? null,
    reason: 'S28 Cookie 回滚验证',
  })
  assert([200, 201].includes(rollback.status), `Cookie 回滚（${rollback.status} ${rollback.text.slice(0, 240)}）`)
  const rolledBack = await db.get<{ origin: string }>('SELECT origin FROM config_version ORDER BY created_at_ms DESC LIMIT 1')
  eq(String(rolledBack?.origin), 'rollback', 'DB：回滚必须产生 origin=rollback 的新版本')

  // Bearer 兼容：版本详情仍 200
  const bearerDetail = await call(`/api/v1/config/versions/${encodeURIComponent(v2)}?at=${T}`, { bearer: bearer.get('acct:approver') })
  eq(bearerDetail.status, 200, 'Bearer 读版本详情仍 200（兼容不变）')

  log('PASS | S28 | 配置治理 Cookie 闭环', 'validate/draft/simulate/审批(自审 403)/激活/版本详情/运行状态(部分权限 403)/过期 401/回滚/Bearer 兼容')
}

await api.close()
if (verifyDb.dialect === 'postgres') {
  const evalRow = await db.get<{ metric_key: string; value: number | null; readiness: string }>(
    "SELECT metric_key, value, readiness FROM metric_evaluation WHERE metric_key = 'oee' ORDER BY created_at_ms DESC LIMIT 1")
  console.log(`PG-SUMMARY | dialect=postgres | candidates=${candidates.length} | production.count=${String(productionCount)} | claims=${String(claimCount)} | oee=${String(evalRow?.value)}[${String(evalRow?.readiness)}] | replay=${String(replayVerdict)}`)
} else {
  console.log(`SQLITE-SUMMARY | dialect=sqlite | candidates=${candidates.length} | production.count=${String(productionCount)} | claims=${String(claimCount)} | oee=${String(evalRowFinal?.value)}[${String(evalRowFinal?.readiness)}] | replay=${String(replayVerdict)}`)
}
}

/* 幂等清理：只执行一次；清理失败必须显式上报，且不得掩盖原始异常 */
let cleanedUp = false
async function cleanupOnce(): Promise<void> {
  if (cleanedUp) return
  cleanedUp = true
  if (dbHandleRef === null) return
  await dbHandleRef.cleanup()
}

try {
  await run()
} catch (err) {
  try {
    await cleanupOnce()
  } catch (cleanupErr) {
    console.error(`原始失败：${String(err)}`)
    console.error(`清理失败（需要人工清除测试 schema）：${String(cleanupErr)}`)
    process.exit(1)
  }
  console.error(`验证失败（资源已清理）：${String(err)}`)
  process.exit(1)
}
await cleanupOnce()
