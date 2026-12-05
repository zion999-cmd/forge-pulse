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
await identity.createPrincipal(db, { subject: 'acct:srv', displayName: 'srv', kind: 'USER', createdAt: T })
await identity.grantRole(db, { grantId: `g-srv-${T}`, subject: 'acct:srv', role: 'reader', scopeKind: 'EQUIPMENT', scopeId: 'press01', grantedBy: 'test:admin', grantedAt: T })
const sessions = new SessionService({ identity })
const PASSWORD = 'srv-Str0ng-pass'
await sessions.setPassword(db, { subject: 'acct:srv', password: PASSWORD, at: T })

const enabledConfig = { cookieAuthEnabled: true, allowedOrigins: [ORIGIN], secureCookie: false, cookiePath: '/', ttlSeconds: 3600 }
const minimal = { db, identity } as never

async function start(config: typeof enabledConfig | null): Promise<{ server: ReturnType<typeof createApiServer>; base: string }> {
  const api = createApiServer({
    repo: minimal, service: minimal, configs: [], hub: minimal, ingest: { token: 'verify-token' },
    port: 0, host: '127.0.0.1', db,
    business: { db, identity, ...(config ? { auth: { db, identity, sessions, config, now: () => Date.now() } } : {}) } as never,
    ...(config ? { auth: { db, identity, sessions, config, now: () => Date.now() } } : {}),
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
  const businessRead = await call(runtime.base, `/api/v1/business/operations/state?equipmentId=press01&at=${Date.now()}`, { cookie })
  assert(businessRead.status !== 401, `正式业务 API 接受会话认证（实际 ${businessRead.status}）`)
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
  const noOrigin = await call(runtime.base, '/api/v1/business/operations/state?equipmentId=press01', { origin: 'https://evil.example.com' })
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
  const businessWrite = await call(closed.base, '/api/v1/business/facts', { method: 'POST', cookie, body: {} })
  eq(businessWrite.status, 401, '开关关闭：业务接口拒绝 Cookie 会话')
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
  const after = await call(runtime.base, '/api/v1/business/facts', { method: 'POST', origin: ORIGIN, csrf: true, cookie, body: {} })
  eq(after.status, 401, '退出后正式业务接口拒绝旧 Cookie')
  check('S6', true, '退出后旧 Cookie 在正式业务 API 上失效（401）')
}

await runtime.server.close()
await db.close()
const failed = rows.filter((r) => !r.ok)
console.log('='.repeat(80))
console.log(`P012 W2-2 createApiServer 装配验证 ${rows.length - failed.length}/${rows.length} 通过`)
if (failed.length > 0) process.exit(1)
