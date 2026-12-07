/**
 * PG 验收：配置(含 ProcessProfile) → 独立审批 → 生效 → 工艺快照 → 信号摄入 → 可信周期候选
 * 只通过正式 HTTP 接口；只用于隔离验收库。
 */
import { adaptProcessFixture } from '../server/src/verify/p012/fixtures'
import { pressTwoSignals } from '../src/models/process/fixtures'

const API = process.env.ACCEPT_API ?? 'http://127.0.0.1:8101'
const ORIGIN = process.env.ACCEPT_ORIGIN ?? 'http://127.0.0.1:5279'
const INGEST_TOKEN = process.env.ACCEPT_INGEST_TOKEN ?? ''

async function login(subject: string, password: string): Promise<string> {
  const res = await fetch(`${API}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: ORIGIN, 'x-forgepulse-csrf': '1' },
    body: JSON.stringify({ subject, password }),
  })
  const cookie = ((res.headers.getSetCookie?.()[0] ?? res.headers.get('set-cookie') ?? '') as string).split(';')[0]
  await res.text()
  if (res.status !== 200) throw new Error(`login ${subject} -> ${res.status}`)
  return cookie
}

async function call(cookie: string, path: string, init: { method?: string; body?: unknown } = {}) {
  const res = await fetch(`${API}${path}`, {
    method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
    headers: {
      cookie,
      origin: ORIGIN,
      'x-forgepulse-csrf': '1',
      ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  })
  const text = await res.text()
  let json: Record<string, unknown> = {}
  try { json = JSON.parse(text) as Record<string, unknown> } catch { json = {} }
  return { status: res.status, json, text }
}

async function main(): Promise<void> {
  const admin = await login('acct:admin', process.env.ACCEPT_ADMIN_PASSWORD ?? '')
  const approver2 = await login('acct:approver2', process.env.ACCEPT_APPROVER_PASSWORD ?? '')
  console.log('1) 登录 admin/approver2 200')

  const plant = JSON.parse(await (await import('node:fs/promises')).readFile('server/config/plant.poc.json', 'utf8')) as Record<string, unknown>
  const fixture = adaptProcessFixture(pressTwoSignals(), { equipmentId: 'press01', countingPolicy: 'candidate', quantityPerCycle: 1 })
  const processProfile = { profile: fixture.profile, roleBindings: fixture.roleBindings, signalCapabilities: fixture.signalCapabilities }

  // 并发基线必须等于当前生效版本（已存在 active 时不能传 null）
  const listed = await call(admin, '/api/v1/config/versions?kind=plant')
  const active = ((listed.json.data as { versions?: Array<{ configVersionId: string; status: string }> })?.versions ?? []).find((v) => v.status === 'active')
  const baseActiveConfigVersionId = active?.configVersionId ?? null
  const draft = await call(admin, '/api/v1/config/drafts', {
    body: { config: plant, note: 'PG 验收：含工艺 Profile', baseActiveConfigVersionId, processProfile },
  })
  const draftId = String((draft.json.data as { configVersionId?: string })?.configVersionId ?? '')
  const digest = String((draft.json.data as { contentDigest?: string })?.contentDigest ?? '')
  console.log(`2) 草稿 ${draft.status} id=${draftId.slice(-8)} digest=${digest.slice(0, 8)}`)
  if (draft.status !== 201) { console.log(draft.text.slice(0, 300)); return }

  const approve = await call(approver2, `/api/v1/config/versions/${encodeURIComponent(draftId)}/approve`, {
    body: { expectedContentDigest: digest, effectiveToMs: null },
  })
  console.log(`3) 独立审批 ${approve.status}`)
  if (approve.status !== 200) { console.log(approve.text.slice(0, 300)); return }

  const activate = await call(approver2, `/api/v1/config/versions/${encodeURIComponent(draftId)}/activate`, {
    body: { expectedContentDigest: digest, expectedActiveConfigVersionId: baseActiveConfigVersionId },
  })
  console.log(`4) 生效 ${activate.status}`)
  if (activate.status !== 200) { console.log(activate.text.slice(0, 300)); return }

  // 发布者只需 approver 角色（审批仍由另一主体完成）；用 admin 发布以排除主体授权差异
  const snapshot = await call(admin, `/api/v1/config/versions/${encodeURIComponent(draftId)}/process-snapshot`, { method: 'POST' })
  const published = ((snapshot.json.data as { published?: Array<{ equipmentId: string; ok: boolean; message?: string; errorCode?: string }> })?.published ?? [])
  console.log(`5) 工艺快照 ${snapshot.status} 设备=${published.map((p) => `${p.equipmentId}:${p.ok}`).join(',')}`)
  if (snapshot.status !== 200) { console.log(snapshot.text.slice(0, 400)); return }

  // 与快照契约匹配的信号：press01.di01/di02 按 4 秒周期交替
  const points = ((plant.points as Array<{ pointId?: string; equipmentId?: string }>) ?? []).filter((p) => p.equipmentId === 'press01').map((p) => String(p.pointId))
  const now = Date.now()
  const from = now - 10 * 60_000
  const events: Array<Record<string, unknown>> = []
  let sequence = 0
  for (let t = from; t < now; t += 2000) {
    for (const pointId of points) {
      const high = Math.floor((t - from) / 2000) % 2 === 0
      const level = pointId.endsWith('di02') ? !high : high
      events.push({ id: `pgchip-${pointId}-${t}`, equipmentId: 'press01', kind: 'signal', observedAt: t, quality: 'good', pointId, level: level ? 1 : 0, edge: level ? 'rising' : 'falling', origin: 'transition', sequence: (sequence += 1) })
    }
  }
  let accepted = 0
  for (let i = 0; i < events.length; i += 400) {
    const res = await fetch(`${API}/api/v1/ingest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${INGEST_TOKEN}` },
      body: JSON.stringify({ collectorId: 'pg-accept', batchId: `pg-accept-${now}-${i}`, events: events.slice(i, i + 400) }),
    })
    const body = await res.text()
    accepted += res.status === 200 ? 400 : 0
    if (res.status !== 200) { console.log(`6) ingest 失败 ${res.status} ${body.slice(0, 200)}`); return }
  }
  console.log(`6) ingest 已接受约 ${accepted} 条信号`)

  // 等待派生产出可信候选
  const deadline = Date.now() + 90_000
  let candidates: Array<Record<string, unknown>> = []
  while (Date.now() < deadline) {
    const listed = await call(admin, `/api/v1/business/equipment/press01/cycle-candidates?from=${from}&to=${Date.now()}&at=${Date.now()}`)
    const all = ((listed.json.data as { candidates?: Array<Record<string, unknown>> })?.candidates ?? [])
    candidates = all.filter((c) => c.lifecycleStatus === 'complete' && c.evaluationStatus === 'ok' && Number(c.countCandidate ?? 0) > 0)
    if (candidates.length > 0) break
    await new Promise((r) => setTimeout(r, 3000))
  }
  console.log(`7) 可信候选 ${candidates.length} 个${candidates[0] ? ` key=${String(candidates[0].derivedKey).slice(0, 12)}` : ''}`)
  if (candidates.length === 0) {
    const jobs = await call(admin, '/api/v1/business/equipment/press01/cycle-candidates?from=0&to=' + Date.now() + '&at=' + Date.now())
    console.log('   候选接口原始片段:', jobs.text.slice(0, 200))
  }
}

void main()
