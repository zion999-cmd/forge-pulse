#!/usr/bin/env tsx
/**
 * P012/W2-2 · S24（WIP）：Cookie 周期确认 → production.count → 唯一 claim → 审计
 *
 * 真实链路：配置草稿(含工艺 Profile) → 审批 → 激活 → 工艺快照 → /api/v1/ingest 灌入信号
 *          → P009 影子派生候选 → 计数映射(pcs) → Cookie 周期确认 201 → DB 断言。
 * **不伪造** count_candidate / production.count / claim。
 */
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { openDatabase } from '../../db/database'
import { runMigrations } from '../../db/migrations'
import { createApiServer } from '../../api/server'
import { IdentityRepository } from '../../business/identity'
import { SessionService } from '../../auth/session'
import { pressTwoSignals } from '../../../../src/models/process/fixtures'
import { adaptProcessFixture } from './fixtures'

const ROOT = resolve(import.meta.dirname, '../../../..')
const ORIGIN = 'http://127.0.0.1:5199'
const T = Date.now()
const dir = mkdtempSync(join(tmpdir(), 's24-'))
const dbPath = join(dir, 's24.sqlite')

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

const db = await openDatabase(dbPath, { migrate: false })
await runMigrations(db)
// 设备必须真实存在（EQUIPMENT scope 由 DB 校验，不做客户端声明展开）
const plantPocRaw = JSON.parse(readFileSync(resolve(ROOT, 'server/config/plant.poc.json'), 'utf8')) as Record<string, unknown>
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

const authConfig = {
  cookieAuthEnabled: true, allowedOrigins: [ORIGIN], secureCookie: false, cookiePath: '/', ttlSeconds: 3600,
}
const api = createApiServer({
  repo: {} as never, service: {} as never, configs: [], hub: {} as never,
  ingest: { token: 's24-ingest-token' }, port: 0, host: '127.0.0.1', db,
  business: { db, identity, auth: { db, identity, sessions, config: authConfig, now: () => Date.now() } } as never,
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
const plantPoc = plantPocRaw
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
const snapshot = await call(`/api/v1/config/versions/${encodeURIComponent(versionId)}/process-snapshot`, { bearer: bearer.get('acct:approver2') })
assert(snapshot.status === 200, `快照发布失败 ${snapshot.status} ${snapshot.text.slice(0, 400)}`)
log('PASS | S24-1 | 配置+快照', versionId.slice(-8))

/* 2) 通过正式 ingest 灌入信号（真实进程内影子派生） */
const pointIds = fixture.signalCapabilities.flatMap((cap) => (cap as unknown as { points?: Array<{ pointId: string }> }).points ?? [])
  .map((p) => p.pointId)
const rolePointIds = fixture.roleBindings.flatMap((rb) => (rb as unknown as { pointIds?: string[] }).pointIds ?? [])
const candidatesPoints = [...new Set([...pointIds, ...rolePointIds])]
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
      value: high ? 1 : 0,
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
    equipmentId: 'press01', mappingId: 'map-press01-1cycle', version: 'v1',
    candidateSelector: { derivedKey: candidates[0].derivedKey, revision: candidates[0].revision },
    unit: 'pcs', countSlotId: 'good-count', quantityPerCycle: 1,
    reason: 'S24 正式产量映射', approvedBy: 'acct:approver', approvedAt: T, approvalRef: 'S24-APPROVAL',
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
const row = await db.get<{ fact_id: string; status: string; recorded_by: string; payload_json: string }>(
  `SELECT fact_id, status, recorded_by, payload_json FROM business_fact WHERE kind = 'production.count' AND status = 'CONFIRMED' ORDER BY revision DESC LIMIT 1`,
)
assert(row, 'DB：未找到 CONFIRMED production.count')
const claims = await db.all<{ c: number }>('SELECT COUNT(*) AS c FROM business_count_claim')
assert(Number(claims[0]?.c ?? 0) >= 1, 'DB：claim 未生成')
const dup = await db.get<{ c: number }>('SELECT COUNT(*) AS c FROM business_fact WHERE kind = ?', ['production.count'])
const audit = await db.get<{ actor: string }>("SELECT actor FROM config_audit WHERE operation LIKE '%cycle%' ORDER BY at_ms DESC, audit_id DESC LIMIT 1")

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
const dup2 = await db.get<{ c: number }>('SELECT COUNT(*) AS c FROM business_fact WHERE kind = ?', ['production.count'])
eq(Number(dup2?.c), Number(dup?.c), '重复确认不得新增 production.count')
log('PASS | S24-4 | 重复确认幂等', `status=${again.status}`)
log('PASS | S24 | 正式产量闭环', JSON.stringify({ factId: row?.fact_id, status: row?.status, recordedBy: row?.recorded_by, claims: claims[0]?.c, audit: audit?.actor }))
await api.close()
await db.close()
