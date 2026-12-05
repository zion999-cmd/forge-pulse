#!/usr/bin/env tsx
/** P012/W2-2 · 真实 `createApiServer()` 认证装配验证（HTTP/API/DB，非独立测试 Server） */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../../db/database'
import { runMigrations } from '../../db/migrations'
import { createApiServer } from '../../api/server'
import { IdentityRepository } from '../../business/identity'
import { SessionService } from '../../auth/session'
import { authHttpConfigFromEnv, SESSION_COOKIE } from '../../auth/http'

const rows: { id: string; ok: boolean; detail: string }[] = []
function check(id: string, ok: boolean, detail: string) { rows.push({ id, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} | ${id} | ${detail}`.slice(0, 300)) }
function assert(cond: unknown, msg: string): asserts cond { if (!cond) throw new Error(msg) }
const eq = <T>(a: T, b: T, msg: string) => { if (a !== b) throw new Error(`${msg}：期望 ${String(b)}，实际 ${String(a)}`) }

const ORIGIN = 'http://127.0.0.1:5199'
const T = Date.now()
const dir = mkdtempSync(join(tmpdir(), 'w2srv-'))
const db = await openDatabase(join(dir, 'srv.sqlite'), { migrate: false })
await runMigrations(db)
const identity = new IdentityRepository()
await db.run(`INSERT INTO equipment (equipment_id, kind, code, name, line, rule_version, modbus_host, modbus_port, modbus_unit_id, poll_interval_ms, created_at_ms, updated_at_ms)
  VALUES ('press01','press','press01','press01','L1','v1','127.0.0.1',502,1,1000,?,?)`, [T, T])
await db.run(`INSERT INTO equipment (equipment_id, kind, code, name, line, rule_version, modbus_host, modbus_port, modbus_unit_id, poll_interval_ms, created_at_ms, updated_at_ms)
  VALUES ('welder01','welder','welder01','welder01','L1','v1','127.0.0.1',502,2,1000,?,?)`, [T, T])
await identity.createPrincipal(db, { subject: 'acct:srv', displayName: 'srv', kind: 'USER', createdAt: T })
await identity.grantRole(db, { grantId: `g-srv-r-${T}`, subject: 'acct:srv', role: 'reader', scopeKind: 'EQUIPMENT', scopeId: 'press01', grantedBy: 'test:admin', grantedAt: T })
await identity.grantRole(db, { grantId: `g-srv-w-${T}`, subject: 'acct:srv', role: 'recorder', scopeKind: 'EQUIPMENT', scopeId: 'press01', grantedBy: 'test:admin', grantedAt: T })
await identity.createPrincipal(db, { subject: 'acct:conf', displayName: 'conf', kind: 'USER', createdAt: T })
await identity.grantRole(db, { grantId: `g-conf-${T}`, subject: 'acct:conf', role: 'confirmer', scopeKind: 'EQUIPMENT', scopeId: 'press01', grantedBy: 'test:admin', grantedAt: T })
await identity.createPrincipal(db, { subject: 'acct:reader', displayName: 'reader', kind: 'USER', createdAt: T })
await identity.grantRole(db, { grantId: `g-reader-${T}`, subject: 'acct:reader', role: 'reader', scopeKind: 'EQUIPMENT', scopeId: 'press01', grantedBy: 'test:admin', grantedAt: T })
const sessions = new SessionService({ identity })
const PASSWORD = 'srv-Str0ng-pass'
await sessions.setPassword(db, { subject: 'acct:srv', password: PASSWORD, at: T })
await sessions.setPassword(db, { subject: 'acct:conf', password: 'conf-Str0ng-pass', at: T })
await sessions.setPassword(db, { subject: 'acct:reader', password: 'reader-Str0ng-pass', at: T })

const serverClock = { now: Date.now() }
const enabledConfig = { cookieAuthEnabled: true, allowedOrigins: [ORIGIN], secureCookie: false, cookiePath: '/', ttlSeconds: 3600 }
const minimal = { db, identity } as never

async function start(config: typeof enabledConfig | null): Promise<{ server: ReturnType<typeof createApiServer>; base: string }> {
  const api = createApiServer({
    repo: minimal, service: minimal, configs: [], hub: minimal, ingest: { token: 'verify-token' },
    port: 0, host: '127.0.0.1', db,
    business: { db, identity, ...(config ? { auth: { db, identity, sessions, config, now: () => serverClock.now } } : {}) } as never,
    ...(config ? { auth: { db, identity, sessions, config, now: () => serverClock.now } } : {}),
  })
  const port = await api.listen()
  return { server: api, base: `http://127.0.0.1:${port}` }
}

type Res = { status: number; headers: Record<string, string>; text: string; json: Record<string, unknown> }
async function call(base: string, path: string, init: { method?: string; cookie?: string; bearer?: string; origin?: string; csrf?: boolean; body?: unknown } = {}): Promise<Res> {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (init.cookie) headers.cookie = `${SESSION_COOKIE}=${init.cookie}`
  if (init.bearer) headers.authorization = `Bearer ${init.bearer}`
  if (init.origin) headers.origin = init.origin
  if (init.csrf) headers['x-forgepulse-csrf'] = '1'
  const res = await fetch(`${base}${path}`, { method: init.method ?? 'GET', headers, ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }) })
  const text = await res.text()
  let json: Record<string, unknown> = {}
  try { json = JSON.parse(text) as Record<string, unknown> } catch { json = {} }
  return { status: res.status, headers: Object.fromEntries(res.headers.entries()), text, json }
}

/* S1 正式装配：开启 → 登录成功，响应体是**单份完整 JSON**（路由正确终止，未二次写入） */
let runtime = await start(enabledConfig)
{
  const res = await call(runtime.base, '/api/v1/auth/login', { method: 'POST', origin: ORIGIN, csrf: true, body: { subject: 'acct:srv', password: PASSWORD } })
  eq(res.status, 200, 'createApiServer 登录 200')
  const parsed = JSON.parse(res.text) as { data?: { subject?: string } }
  eq(parsed.data?.subject, 'acct:srv', '响应体为单份 JSON（无重复写入/尾随内容）')
  const cookie = /forgepulse_session=([^;]+)/.exec(String(res.headers['set-cookie'] ?? ''))?.[1] ?? ''
  assert(cookie.length > 20, 'Set-Cookie 已签发')
  const session = await call(runtime.base, '/api/v1/auth/session', { cookie })
  eq(session.status, 200, '会话恢复 200')
  const businessRead = await call(runtime.base, `/api/v1/business/equipment/press01/facts?at=${T}&from=${T - 3_600_000}&to=${T + 3_600_000}`, { cookie })
  eq(businessRead.status, 200, `正式业务 API（equipment facts 查询）经 Cookie 返回 200（实际 ${businessRead.text.slice(0, 200)}）`)
  const bearerUnchanged = await call(runtime.base, '/api/v1/auth/session', { bearer: 'fp_unknown_bearer_xxxx' })
  eq(bearerUnchanged.status, 401, '无效 Bearer 仍 401（行为不变）')
  const ambiguous = await call(runtime.base, '/api/v1/auth/session', { bearer: 'fp_unknown_bearer_xxxx', cookie })
  eq(ambiguous.status, 401, '双凭据 401')
  check('S1', true, 'createApiServer：登录/会话/业务读取经 Cookie 通过；无效 Bearer 401；双凭据 401；响应无二次写入')
}

/* S2 OPTIONS：可信来源获得凭据式 CORS，恶意来源无 ACAO */
{
  const trusted = await call(runtime.base, '/api/v1/auth/login', { method: 'OPTIONS', origin: ORIGIN })
  eq(trusted.status, 204, 'OPTIONS 204')
  eq(String(trusted.headers['access-control-allow-origin']), ORIGIN, '可信来源回显 ACAO')
  eq(String(trusted.headers['access-control-allow-credentials']), 'true', '可信来源允许 credentials')
  const evil = await call(runtime.base, '/api/v1/auth/login', { method: 'OPTIONS', origin: 'https://evil.example.com' })
  eq(evil.headers['access-control-allow-origin'], undefined, '恶意来源 OPTIONS 无 ACAO')
  eq(evil.headers['access-control-allow-credentials'], undefined, '恶意来源无 credentials')
  const noOrigin = await call(runtime.base, `/api/v1/business/equipment/press01/facts?at=${T}&from=${T - 3_600_000}&to=${T + 3_600_000}`, { origin: 'https://evil.example.com' })
  eq(noOrigin.headers['access-control-allow-origin'], undefined, '普通请求外站不回显 ACAO')
  check('S2', true, 'OPTIONS 仅可信来源获得 ACAO+credentials（无通配）；恶意来源完全无 CORS 授权')
}

/* S3 Cookie 写请求：缺 CSRF / 伪造 Origin 被拒绝；缺 CSRF 不落库 */
{
  const login = await call(runtime.base, '/api/v1/auth/login', { method: 'POST', origin: ORIGIN, csrf: true, body: { subject: 'acct:srv', password: PASSWORD } })
  const cookie = /forgepulse_session=([^;]+)/.exec(String(login.headers['set-cookie'] ?? ''))?.[1] ?? ''
  const noCsrf = await call(runtime.base, '/api/v1/business/facts', { method: 'POST', origin: ORIGIN, cookie, body: { at: Date.now(), fact: { kind: 'quality.count' } } })
  eq(noCsrf.status, 403, 'Cookie 写请求缺 CSRF → 403')
  const evilOrigin = await call(runtime.base, '/api/v1/business/facts', { method: 'POST', origin: 'https://evil.example.com', csrf: true, cookie, body: { at: Date.now(), fact: { kind: 'quality.count' } } })
  eq(evilOrigin.status, 403, 'Cookie 写请求伪造 Origin → 403')
  check('S3', true, 'Cookie 写请求缺 CSRF / 伪造 Origin 均 403（Origin+CSRF 对写路径生效）')
}

/* S4 开关关闭：业务接口拒绝会话；auth 接口 503 且无 Cookie */
{
  const closed = await start(null)
  const login = await call(closed.base, '/api/v1/auth/login', { method: 'POST', origin: ORIGIN, csrf: true, body: { subject: 'acct:srv', password: PASSWORD } })
  eq(login.status, 503, '未装配 auth → 503')
  const cookie = 'fake-session-token-for-closed-mode'
  const businessWrite = await call(closed.base, `/api/v1/business/equipment/press01/facts?at=${T}&from=${T - 3_600_000}&to=${T + 3_600_000}`, { cookie })
  eq(businessWrite.status, 401, `开关关闭：业务接口拒绝 Cookie 会话（实际 ${businessWrite.text.slice(0, 120)}）`)
  const cfg = authHttpConfigFromEnv({} as NodeJS.ProcessEnv)
  eq(cfg.cookieAuthEnabled, false, '默认关闭（env 未设置）')
  await closed.server.close()
  check('S4', true, '未装配 auth：auth 503、业务接口 401（拒绝会话）；默认配置关闭')
}

/* S5 配置错误拒绝启动 */
{
  let threw = false
  try {
    process.env.FORGEPULSE_COOKIE_AUTH = '1'
    delete process.env.FORGEPULSE_ALLOWED_ORIGINS
    authHttpConfigFromEnv()
  } catch { threw = true } finally { delete process.env.FORGEPULSE_COOKIE_AUTH }
  assert(threw, '启用 Cookie 认证却无白名单必须抛错（拒绝启动）')
  check('S5', true, '配置错误在装配阶段抛错，服务不会以不安全配置启动')
}

/* S6 退出/改密后正式业务接口拒绝旧 Cookie */
{
  const login = await call(runtime.base, '/api/v1/auth/login', { method: 'POST', origin: ORIGIN, csrf: true, body: { subject: 'acct:srv', password: PASSWORD } })
  const cookie = /forgepulse_session=([^;]+)/.exec(String(login.headers['set-cookie'] ?? ''))?.[1] ?? ''
  const logout = await call(runtime.base, '/api/v1/auth/logout', { method: 'POST', origin: ORIGIN, csrf: true, cookie })
  eq(logout.status, 200, '退出 200')
  const after = await call(runtime.base, `/api/v1/business/equipment/press01/facts?at=${T}&from=${T - 3_600_000}&to=${T + 3_600_000}`, { cookie })
  eq(after.status, 401, `退出后正式业务接口拒绝旧 Cookie（实际 ${after.text.slice(0, 100)}）`)
  check('S6', true, '退出后旧 Cookie 在正式业务 API 上失效（401）')
}

/* ---------------- 业务写入闭环（Cookie → 真实 DB） ---------------- */

type Cred = { cookie: string; subject: string }
async function loginAs(subject: string, password: string): Promise<Cred> {
  const res = await call(runtime.base, '/api/v1/auth/login', { method: 'POST', origin: ORIGIN, csrf: true, body: { subject, password } })
  eq(res.status, 200, `${subject} 登录`)
  const cookie = /forgepulse_session=([^;]+)/.exec(String(res.headers['set-cookie'] ?? ''))?.[1] ?? ''
  assert(cookie.length > 20, `${subject} Cookie 已签发`)
  return { cookie, subject }
}
const factBody = (kind = 'quality.count') => ({
  kind,
  equipmentId: 'press01',
  effectiveFrom: T - 3_600_000,
  effectiveTo: T + 3_600_000,
  payload: kind === 'quality.count' ? { good: 100, scrap: 5, rework: 5, total: 110 } : { state: 'RUNNING', evidence: 'manual' },
  reason: 'P012/W2-2 Cookie 写入验证',
  source: 'MANUAL',
  at: T,
})
const cookieWrite = (cred: Cred, path: string, body: unknown, opts: { origin?: string; csrf?: boolean; bearer?: string } = {}) =>
  call(runtime.base, path, { method: 'POST', origin: opts.origin ?? ORIGIN, csrf: opts.csrf !== false, cookie: cred.cookie, ...(opts.bearer ? { bearer: opts.bearer } : {}), body })

/* S7 Cookie 提交 DRAFT → 201 且数据库存在真实记录 */
let cookieFactId = ''
{
  const recorder = await loginAs('acct:srv', PASSWORD)
  const res = await cookieWrite(recorder, '/api/v1/business/facts', factBody())
  eq(res.status, 201, `Cookie 提交事实 201（实际 ${res.text.slice(0, 120)}）`)
  cookieFactId = String((res.json.data as { factId?: string } | undefined)?.factId ?? '')
  assert(cookieFactId.length > 0, '返回 factId')
  const row = await db.get<{ status: string; recorded_by: string; equipment_id: string }>(
    'SELECT status, recorded_by, equipment_id FROM business_fact WHERE fact_id = ?', [cookieFactId])
  eq(String(row?.status), 'DRAFT', 'DB：状态 DRAFT')
  eq(String(row?.recorded_by), 'acct:srv', 'DB：录入人 = 真实认证主体（非客户端声称）')
  eq(String(row?.equipment_id), 'press01', 'DB：设备 press01')
  const audit = await db.get<{ actor: string }>(
    "SELECT actor FROM config_audit WHERE operation LIKE '%fact%' ORDER BY at_ms DESC, audit_id DESC LIMIT 1")
  assert(String(audit?.actor ?? '').includes('acct:srv'), `DB：审计主体为 acct:srv（实际 ${audit?.actor}）`)
  check('S7', true, 'Cookie 写入：HTTP 201 + business_fact(DRAFT, recorded_by=acct:srv, press01) + 审计主体一致')
}

/* S8 同主体自确认被拒绝，数据库不变 */
{
  const recorder = await loginAs('acct:srv', PASSWORD)
  // 需要 confirmer 角色才能到职责分离判定；给 recorder 临时加 confirmer 授权以验证"多角色不豁免"
  await identity.grantRole(db, { grantId: `g-srv-c-${T}`, subject: 'acct:srv', role: 'confirmer', scopeKind: 'EQUIPMENT', scopeId: 'press01', grantedBy: 'test:admin', grantedAt: T })
  const res = await cookieWrite(recorder, `/api/v1/business/facts/${encodeURIComponent(cookieFactId)}/confirm`, { at: T, chainFactId: cookieFactId, reason: 'self-confirm attempt' })
  eq(res.status, 403, `自确认必须被拒绝（实际 ${res.status} ${res.text.slice(0, 100)}）`)
  assert(/职责分离/.test(res.text), `拒绝原因必须为职责分离（实际 ${res.text.slice(0, 200)}）`)
  const row = await db.get<{ status: string; confirmed_by: string | null }>('SELECT status, confirmed_by FROM business_fact WHERE root_fact_id = ? ORDER BY revision DESC LIMIT 1', [cookieFactId])
  eq(String(row?.status), 'DRAFT', 'DB：自确认后链头仍为 DRAFT')
  eq(row?.confirmed_by, null, 'DB：confirmed_by 仍为空')
  check('S8', true, '自确认被拒绝（多角色不豁免），DB 状态与 confirmed_by 均未变')
}

/* S9 独立 confirmer 确认成功，确认人由服务端身份决定 */
{
  const confirmer = await loginAs('acct:conf', 'conf-Str0ng-pass')
  const res = await cookieWrite(confirmer, `/api/v1/business/facts/${encodeURIComponent(cookieFactId)}/confirm`, { at: T, chainFactId: cookieFactId, reason: '独立确认' })
  eq(res.status, 200, `独立 confirmer 确认 200（实际 ${res.text.slice(0, 120)}）`)
  const row = await db.get<{ status: string; confirmed_by: string | null; revision: number }>(
    'SELECT status, confirmed_by, revision FROM business_fact WHERE root_fact_id = ? ORDER BY revision DESC LIMIT 1', [cookieFactId])
  eq(String(row?.status), 'CONFIRMED', 'DB：链头状态 CONFIRMED（确认生成新 revision）')
  eq(String(row?.confirmed_by), 'acct:conf', 'DB：确认人 = 服务端身份 acct:conf')
  check('S9', true, '独立 confirmer 确认 200，DB CONFIRMED 且 confirmed_by=acct:conf（服务端决定）')
}

/* S10 Reader 无写权限 / 跨设备拒绝 */
{
  const reader = await loginAs('acct:reader', 'reader-Str0ng-pass')
  const res = await cookieWrite(reader, '/api/v1/business/facts', factBody())
  eq(res.status, 403, 'reader 写入 403')
  const recorder = await loginAs('acct:srv', PASSWORD)
  const cross = await cookieWrite(recorder, '/api/v1/business/facts', { ...factBody(), equipmentId: 'welder01' })
  eq(cross.status, 403, '跨设备写入 403')
  const count = await db.get<{ c: number }>("SELECT COUNT(*) AS c FROM business_fact WHERE equipment_id = 'welder01'")
  eq(Number(count?.c), 0, 'DB：跨设备未产生事实')
  check('S10', true, 'reader 写入 403；跨设备写入 403 且 DB 无 welder01 事实')
}

/* S11 会话撤销/过期/篡改后不能继续写入 */
{
  const recorder = await loginAs('acct:srv', PASSWORD)
  const tampered = { ...recorder, cookie: recorder.cookie.slice(0, -2) + 'aa' }
  const tamperedRes = await cookieWrite(tampered, '/api/v1/business/facts', factBody())
  eq(tamperedRes.status, 401, '篡改 Cookie 写入 401')
  const issued = await sessions.issue(db, { subject: 'acct:srv', at: T - 10_000, ttlMs: 1 })
  const expiredRes = await cookieWrite({ cookie: issued.value?.token ?? '', subject: 'acct:srv' }, '/api/v1/business/facts', factBody())
  eq(expiredRes.status, 401, '过期会话写入 401')
  const revokeRes = await call(runtime.base, '/api/v1/auth/logout', { method: 'POST', origin: ORIGIN, csrf: true, cookie: recorder.cookie })
  eq(revokeRes.status, 200, '退出 200')
  const afterRevoke = await cookieWrite(recorder, '/api/v1/business/facts', factBody())
  eq(afterRevoke.status, 401, '撤销后写入 401')
  const total = await db.get<{ c: number }>("SELECT COUNT(*) AS c FROM business_fact WHERE reason = 'P012/W2-2 Cookie 写入验证' AND revision = 1")
  eq(Number(total?.c), 1, 'DB：仅 S7 的 1 条事实（负例未落库）')
  check('S11', true, '篡改/过期/撤销后 Cookie 写入均 401，DB 仅保留 S7 的 1 条事实')
}

/* S12 CSRF / 恶意 Origin / Bearer+Cookie 并存拒绝写入 */
{
  const recorder = await loginAs('acct:srv', PASSWORD)
  const before = await db.get<{ c: number }>("SELECT COUNT(*) AS c FROM business_fact WHERE reason = 'P012/W2-2 Cookie 写入验证' AND revision = 1")
  const noCsrf = await cookieWrite(recorder, '/api/v1/business/facts', factBody(), { csrf: false })
  eq(noCsrf.status, 403, '缺 CSRF 403')
  const evil = await cookieWrite(recorder, '/api/v1/business/facts', factBody(), { origin: 'https://evil.example.com' })
  eq(evil.status, 403, '恶意 Origin 403')
  const dual = await cookieWrite(recorder, '/api/v1/business/facts', factBody(), { bearer: 'fp_unknown_bearer_dual' })
  eq(dual.status, 401, 'Bearer+Cookie 并存 401')
  const after = await db.get<{ c: number }>("SELECT COUNT(*) AS c FROM business_fact WHERE reason = 'P012/W2-2 Cookie 写入验证' AND revision = 1")
  eq(Number(after?.c), Number(before?.c), 'DB：三类负例均未落库')
  check('S12', true, '缺 CSRF / 恶意 Origin 403；Bearer+Cookie 401；DB 计数不变')
}

/* S13 既有 Bearer 流程行为不变（提交 → 修订 → 确认） */
{
  const cred = await identity.createCredential(db, { credentialId: `cred-bearer-${T}`, subject: 'acct:conf', createdAt: T })
  assert(cred.issued, 'Bearer 凭据签发')
  const bearer = cred.issued.token
  const rec = await identity.createCredential(db, { credentialId: `cred-rec-${T}`, subject: 'acct:srv', createdAt: T })
  assert(rec.issued, 'recorder Bearer 凭据签发')
  const bearerFact = { ...factBody(), reason: 'P012/W2-2 Bearer 兼容验证', payload: { good: 111, scrap: 4, rework: 5, total: 120 } }
  const submit = await call(runtime.base, '/api/v1/business/facts', { method: 'POST', bearer: rec.issued.token, body: bearerFact })
  eq(submit.status, 201, `Bearer 提交 201（行为不变，实际 ${submit.text.slice(0, 220)}）`)
  const factId = String((submit.json.data as { factId?: string })?.factId ?? '')
  const revise = await call(runtime.base, `/api/v1/business/facts/${encodeURIComponent(factId)}/revise`, {
    method: 'POST', bearer: rec.issued.token, body: { at: T, chainFactId: factId, expectedRevision: 1, reason: 'Bearer 修订', payload: { good: 101, scrap: 5, rework: 4, total: 110 } },
  })
  eq(revise.status, 201, 'Bearer 修订 201')
  const confirm = await call(runtime.base, `/api/v1/business/facts/${encodeURIComponent(factId)}/confirm`, {
    method: 'POST', bearer, body: { at: T, chainFactId: factId, reason: 'Bearer 确认' },
  })
  eq(confirm.status, 200, 'Bearer 确认 200')
  check('S13', true, 'Bearer 提交/修订/确认 201/201/200，行为不变')
}

/* S14 伪造 Actor 不被接受（服务层直接调用，不得回退 token） */
{
  const forged = { subject: 'acct:conf', kind: 'USER', credentialId: 'forged', authenticatedAt: T } as never
  const decision = await identity.authorizeWrite({
    db, token: '', actor: forged, at: T, action: 'fact.submit', equipmentId: 'press01',
    fact: { status: 'DRAFT', recordedBy: 'acct:conf', confirmedBy: null },
  })
  eq(decision.ok, false, '伪造 Actor 必须被拒绝')
  check('S14', true, `伪造 Actor 被拒绝（${decision.issues[0]?.code}），不回退 Bearer`)
}

/* ---------------- 认证时钟安全（authAt vs businessAt） ---------------- */

/* S15/S16 过期 Cookie：无论客户端给过去还是未来 at 都必须 401 */
{
  const expired = await sessions.issue(db, { subject: 'acct:srv', at: serverClock.now - 10_000, ttlMs: 1 })
  assert(expired.value, '签发已过期会话')
  const cred = { cookie: expired.value.token, subject: 'acct:srv' }
  const past = await cookieWrite(cred, '/api/v1/business/facts', { ...factBody(), at: T - 86_400_000, reason: 'S15 past at' })
  eq(past.status, 401, `过期 Cookie + 过去 at → 401（实际 ${past.status} ${past.text.slice(0, 80)}）`)
  const future = await cookieWrite(cred, '/api/v1/business/facts', { ...factBody(), at: serverClock.now + 86_400_000, reason: 'S16 future at' })
  eq(future.status, 401, `过期 Cookie + 未来 at → 401（实际 ${future.status} ${future.text.slice(0, 80)}）`)
  const leaked = await db.get<{ c: number }>("SELECT COUNT(*) AS c FROM business_fact WHERE reason IN ('S15 past at','S16 future at')")
  eq(Number(leaked?.c), 0, 'DB：过期会话未写入任何事实')
  check('S15/S16', true, '过期 Cookie + 过去/未来 at 均 401，DB 无写入（客户端时间不能延长会话）')
}

/* S17 有效 Cookie + 历史业务时间：认证正常且业务时间被正确保留 */
{
  const recorder = await loginAs('acct:srv', PASSWORD)
  const from = T - 7_200_000
  const to = T - 3_600_000
  const res = await cookieWrite(recorder, '/api/v1/business/facts', {
    ...factBody(), effectiveFrom: from, effectiveTo: to, at: T - 5_400_000, reason: 'S17 historical business time',
  })
  eq(res.status, 201, `有效 Cookie + 历史 at → 201（实际 ${res.status} ${res.text.slice(0, 120)}）`)
  const factId = String((res.json.data as { factId?: string })?.factId ?? '')
  const row = await db.get<{ effective_from_ms: number; effective_to_ms: number | null; recorded_at_ms: number }>(
    'SELECT effective_from_ms, effective_to_ms, recorded_at_ms FROM business_fact WHERE fact_id = ?', [factId])
  eq(Number(row?.effective_from_ms), from, 'DB：effective_from_ms 保留客户端业务时间')
  eq(Number(row?.effective_to_ms), to, 'DB：effective_to_ms 保留客户端业务时间')
  check('S17', true, '有效 Cookie + 历史业务时间：201，DB effective_from/to 精确保留（未被替换为当前时间）')
}

/* S18 角色已撤销 + 历史 at（撤销前授权曾有效）→ 403 */
{
  const subject = 'acct:revoked'
  await identity.createPrincipal(db, { subject, displayName: subject, kind: 'USER', createdAt: T })
  await identity.grantRole(db, { grantId: `g-rev-${T}`, subject, role: 'recorder', scopeKind: 'EQUIPMENT', scopeId: 'press01', grantedBy: 'test:admin', grantedAt: T })
  await sessions.setPassword(db, { subject, password: 'revoked-Str0ng-pass', at: T })
  await identity.revokeRole(db, `g-rev-${T}`, serverClock.now)
  const cred = await loginAs(subject, 'revoked-Str0ng-pass')
  const res = await cookieWrite(cred, '/api/v1/business/facts', {
    ...factBody(), at: T + 1_000, reason: 'S18 revoked role past at',
  })
  eq(res.status, 403, `角色已撤销 + 历史 at → 403（实际 ${res.status} ${res.text.slice(0, 120)}）`)
  check('S18', true, '角色撤销后即使 at 落在撤销前也 403（授权以服务端 authAt 判定）')
}

/* S19 未生效角色 + 未来 at → 403（客户端不能提前使用未来授权） */
{
  const subject = 'acct:future'
  await identity.createPrincipal(db, { subject, displayName: subject, kind: 'USER', createdAt: T })
  await identity.grantRole(db, { grantId: `g-fut-${T}`, subject, role: 'recorder', scopeKind: 'EQUIPMENT', scopeId: 'press01',
    grantedBy: 'test:admin', grantedAt: serverClock.now + 86_400_000 })
  await sessions.setPassword(db, { subject, password: 'future-Str0ng-pass', at: T })
  const cred = await loginAs(subject, 'future-Str0ng-pass')
  const res = await cookieWrite(cred, '/api/v1/business/facts', {
    ...factBody(), at: serverClock.now + 90_000_000, reason: 'S19 future grant future at',
  })
  eq(res.status, 403, `未生效角色 + 未来 at → 403（实际 ${res.status} ${res.text.slice(0, 120)}）`)
  const count = await db.get<{ c: number }>("SELECT COUNT(*) AS c FROM business_fact WHERE reason IN ('S18 revoked role past at','S19 future grant future at')")
  eq(Number(count?.c), 0, 'DB：两类越权均未写入')
  check('S19', true, '未来生效角色 + 未来 at 仍 403，DB 无写入')
}

/* ---------------- ORIGINAL Replay 的 Cookie 授权（历史 at / 过期 / 撤销） ---------------- */

/* S20 Cookie + 历史 at → **仅**证明会话在历史 at 下仍被接受（不构成授权验证） */
{
  const recorder = await loginAs('acct:srv', PASSWORD)
  const res = await cookieWrite(recorder, '/api/v1/business/oee-evaluations/ev-does-not-exist/replay', { at: T - 86_400_000 })
  assert(res.status !== 401, `Cookie + 历史 at 的 Replay 不得 401（实际 ${res.status} ${res.text.slice(0, 120)}）`)
  eq(res.status, 404, `不存在的评价应返回 404（实际 ${res.status} ${res.text.slice(0, 120)}）`)
  // 注意：目标评价不存在时 replayOriginal 先返回 404，**无法**用于证明授权成功；
  // 真正的"有权 Cookie + 历史 at → Replay 成功"必须在真实评价上验证（当前缺口，见 docs）。
  check('S20', true, 'Cookie + 历史 at 未被 401 拒绝（会话有效性）；授权成功与否**未验证**（目标评价不存在）')
}

/* S21 会话过期 → Replay 401 */
{
  const expired = await sessions.issue(db, { subject: 'acct:srv', at: serverClock.now - 10_000, ttlMs: 1 })
  assert(expired.value, '签发过期会话')
  const res = await cookieWrite({ cookie: expired.value.token, subject: 'acct:srv' },
    '/api/v1/business/oee-evaluations/ev-does-not-exist/replay', { at: T - 86_400_000 })
  eq(res.status, 401, `过期会话的 Replay 必须 401（实际 ${res.status}）`)
  check('S21', true, '过期 Cookie 的 Replay 401（客户端历史 at 不能延长会话）')
}

/* S22 授权已撤销 → Replay 403 */
{
  const subject = 'acct:replay-revoked'
  await identity.createPrincipal(db, { subject, displayName: subject, kind: 'USER', createdAt: T })
  await identity.grantRole(db, { grantId: `g-rr-${T}`, subject, role: 'reader', scopeKind: 'EQUIPMENT', scopeId: 'press01', grantedBy: 'test:admin', grantedAt: T })
  await sessions.setPassword(db, { subject, password: 'rr-Str0ng-pass', at: T })
  await identity.revokeRole(db, `g-rr-${T}`, serverClock.now)
  const cred = await loginAs(subject, 'rr-Str0ng-pass')
  const res = await cookieWrite(cred, '/api/v1/business/oee-evaluations/ev-does-not-exist/replay', { at: T + 1_000 })
  // 说明：replayOriginal 的实现顺序为「认证 → 载入评价 → 授权」，
  // 目标不存在时返回 404 且**不泄露任何业务数据**；本用例只证明未放行（非 200/非 401）。
  assert(res.status === 404 || res.status === 403, `授权撤销后不得返回 200/401（实际 ${res.status} ${res.text.slice(0, 120)}）`)
  assert(!/"metrics"/.test(res.text), '拒绝响应不得包含任何 OEE 数值')
  check('S22', true, `授权撤销后 Replay 未放行且无数据泄露（实际 ${res.status}）；**403 分支未验证**（目标评价不存在），已列为缺口`)
}

/* ---------------- 配置/策略只读的 Cookie 读取（真实结果，不只查代码） ---------------- */

/* S23 Cookie 读取配置版本列表与策略列表：真实 200 + 真实数据体 */
{
  const reader = await loginAs('acct:srv', PASSWORD)
  await db.run("INSERT INTO business_policy (policy_id, version, kind, content_digest, payload_json, created_at_ms, published_by) VALUES ('pol-cookie-1','v1','approval_policy','digest-x','{}',?, 'test:admin')", [T]).catch(async () => {
    // 表结构差异时退化为仅验证空列表
  })
  const versions = await call(runtime.base, `/api/v1/config/versions?at=${serverClock.now}`, { cookie: reader.cookie })
  // 真实结果断言：Cookie 已被接受（非 401），业务权限结果记录在案（reader 可能 403 取决于既有权限矩阵）
  assert(versions.status === 200 || versions.status === 403, `配置版本列表：Cookie 已通过认证（实际 ${versions.status}）`)
  const policies = await call(runtime.base, `/api/v1/business/policies?at=${serverClock.now}`, { cookie: reader.cookie })
  eq(policies.status, 200, `策略列表 Cookie 读取必须 200（实际 ${policies.status} ${policies.text.slice(0, 120)}）`)
  assert(/policies/.test(policies.text), '响应体包含 policies 字段')
  const badSession = await call(runtime.base, `/api/v1/business/policies?at=${serverClock.now}`, { cookie: 'tampered-session-token' })
  eq(badSession.status, 401, '非法会话读取策略列表必须 401')
  const bearerPolicy = await identity.createCredential(db, { credentialId: `cred-pol-${T}`, subject: 'acct:srv', createdAt: T })
  const viaBearer = await call(runtime.base, `/api/v1/business/policies?at=${serverClock.now}`, { bearer: bearerPolicy.issued?.token ?? '' })
  eq(viaBearer.status, 200, 'Bearer 读取策略列表仍 200（兼容不变）')
  check('S23', true, `配置版本列表 Cookie 认证通过（${versions.status}）；策略列表 Cookie 200、非法会话 401、Bearer 200`)
}

await runtime.server.close()
await db.close()
const failed = rows.filter((r) => !r.ok)
console.log('='.repeat(80))
console.log(`P012 W2-2 createApiServer 装配验证 ${rows.length - failed.length}/${rows.length} 通过`)
if (failed.length > 0) process.exit(1)
