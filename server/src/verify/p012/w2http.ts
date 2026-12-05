#!/usr/bin/env tsx
/**
 * P012 / W2-2 · HTTP 认证边界验证（真实 HTTP 服务 + 真实 DB）
 *
 * 覆盖：登录/会话/退出/改密、Cookie 属性、Bearer↔Cookie 严格分离、双凭据拒绝、
 *       CSRF/Origin 负例、CORS 白名单、撤销/禁用/过期、重启恢复、scrypt 并发预算、
 *       以及"默认关闭，不签发 Cookie"。
 */
import { createServer, type Server } from 'node:http'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { openDatabase, type SqlDatabase } from '../../db/database'
import { runMigrations } from '../../db/migrations'
import { IdentityRepository } from '../../business/identity'
import { SessionService } from '../../auth/session'
import {
  applyCorsHeaders,
  authHttpConfigFromEnv,
  handleAuthRequest,
  resolveCredential,
  SESSION_COOKIE,
  type AuthHttpConfig,
} from '../../auth/http'
import { scryptBudgetState, SCRYPT_LIMITS } from '../../auth/passwords'

const rows: { id: string; ok: boolean; detail: string }[] = []
const check = (id: string, ok: boolean, detail: string) => {
  rows.push({ id, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${id} | ${detail}`.slice(0, 300))
}
function assert(cond: unknown, msg: string): asserts cond { if (!cond) throw new Error(msg) }
const eq = <T>(a: T, b: T, msg: string) => { if (a !== b) throw new Error(`${msg}：期望 ${String(b)}，实际 ${String(a)}`) }

const ORIGIN = 'https://forgepulse.example.com'
const T = Date.now()

function makeConfig(overrides: Partial<AuthHttpConfig> = {}): AuthHttpConfig {
  return {
    cookieAuthEnabled: true,
    allowedOrigins: [ORIGIN],
    secureCookie: true,
    cookiePath: '/',
    ttlSeconds: 3600,
    ...overrides,
  }
}

/** 真实 HTTP 服务：与生产相同的 CORS 策略 + auth 路由 + 一个受保护业务端点 */
async function serve(db: SqlDatabase, identity: IdentityRepository, sessions: SessionService, config: AuthHttpConfig, now: () => number): Promise<{ server: Server; base: string }> {
  const server = createServer((req, res) => {
    void (async () => {
      applyCorsHeaders(req, res, config)
      if (String(req.url ?? '').startsWith('/api/v1/auth')) {
        await handleAuthRequest(req, res, { db, identity, sessions, config, now })
        return
      }
      // 受保护业务端点：与生产一致的凭据分离 + P010 授权
      const url = new URL(String(req.url ?? '/'), 'http://localhost')
      const equipmentId = url.searchParams.get('equipmentId') ?? 'press01'
      const resolved = await resolveCredential({ db, identity, sessions }, req, now())
      if (!resolved.actor) {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { code: resolved.issues[0]?.code ?? 'AUTH_UNAUTHENTICATED' } }))
        return
      }
      const decision = await identity.authorize(db, { actor: resolved.actor, action: 'fact.read', equipmentId, at: now() })
      res.writeHead(decision.ok ? 200 : 403, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: decision.ok, credential: resolved.kind, issues: decision.issues }))
    })()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return { server, base: `http://127.0.0.1:${port}` }
}

type Res = { status: number; headers: Record<string, string | string[] | undefined>; body: Record<string, unknown> }
async function call(base: string, path: string, init: { method?: string; cookie?: string; bearer?: string; origin?: string | null; csrf?: boolean; body?: unknown } = {}): Promise<Res> {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (init.cookie) headers.cookie = `${SESSION_COOKIE}=${init.cookie}`
  if (init.bearer) headers.authorization = `Bearer ${init.bearer}`
  if (init.origin !== null && init.origin !== undefined) headers.origin = init.origin
  if (init.csrf) headers['x-forgepulse-csrf'] = '1'
  const response = await fetch(`${base}${path}`, {
    method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
    headers,
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  })
  let body: Record<string, unknown> = {}
  try { body = (await response.json()) as Record<string, unknown> } catch { body = {} }
  return { status: response.status, headers: Object.fromEntries(response.headers.entries()), body }
}

const setCookieOf = (res: Res): string => {
  const raw = String(res.headers['set-cookie'] ?? '')
  const match = new RegExp(`${SESSION_COOKIE}=([^;]+)`).exec(raw)
  return match ? match[1] : ''
}

const dir = mkdtempSync(join(tmpdir(), 'w2http-'))
const dbPath = join(dir, 'http.sqlite')
const db = await openDatabase(dbPath, { migrate: false })
await runMigrations(db)
const identity = new IdentityRepository()
const sessions = new SessionService({ identity })
const PASSWORD = 'http-Str0ng-pass'
const READER_PASSWORD = 'reader-Str0ng-pass'

// 设备必须真实存在（EQUIPMENT scope 由 DB 校验，不做客户端声明展开）
for (const [id, kind] of [['press01', 'press'], ['welder01', 'welder']] as const) {
  await db.run(
    `INSERT INTO equipment (equipment_id, kind, code, name, line, rule_version, modbus_host, modbus_port, modbus_unit_id, poll_interval_ms, created_at_ms, updated_at_ms)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    [id, kind, id, id, 'L1', 'v1', '127.0.0.1', 502, 1, 1000, T, T],
  )
}

for (const [subject, role, scope] of [['acct:http', 'confirmer', 'press01'], ['acct:reader', 'reader', 'press01']] as const) {
  await identity.createPrincipal(db, { subject, displayName: subject, kind: 'USER', createdAt: T })
  await identity.grantRole(db, { grantId: `g-${subject}-${T}`, subject, role, scopeKind: 'EQUIPMENT', scopeId: scope, grantedBy: 'test:admin', grantedAt: T })
}
await sessions.setPassword(db, { subject: 'acct:http', password: PASSWORD, at: T })
await sessions.setPassword(db, { subject: 'acct:reader', password: READER_PASSWORD, at: T })

let clock = T + 1000
const now = () => clock
const config = makeConfig()
let { server, base } = await serve(db, identity, sessions, config, now)

/* T1 登录成功 + Cookie 属性 */
{
  const res = await call(base, '/api/v1/auth/login', { method: 'POST', origin: ORIGIN, csrf: true, body: { subject: 'acct:http', password: PASSWORD } })
  const cookie = setCookieOf(res)
  const raw = String(res.headers['set-cookie'] ?? '')
  const body = JSON.stringify(res.body)
  const ok = res.status === 200 && cookie.length > 20 &&
    /HttpOnly/i.test(raw) && /SameSite=Strict/i.test(raw) && /Path=\//.test(raw) && /Secure/i.test(raw) && /Max-Age=3600/.test(raw) &&
    !body.includes(PASSWORD) && !body.includes(cookie)
  check('T1', ok, `登录 200、Set-Cookie 含 HttpOnly/SameSite=Strict/Path//Secure/Max-Age；响应体不含密码与 token`)
}

/* T2 错误密码 / 禁用主体 / 过期 / 撤销 */
{
  const wrong = await call(base, '/api/v1/auth/login', { method: 'POST', origin: ORIGIN, csrf: true, body: { subject: 'acct:http', password: 'nope-nope-nope' } })
  const ghost = await call(base, '/api/v1/auth/login', { method: 'POST', origin: ORIGIN, csrf: true, body: { subject: 'acct:ghost', password: PASSWORD } })
  eq(wrong.status, 401, '错误密码 401'); eq(ghost.status, 401, '不存在账号 401（同语义）')
  eq(JSON.stringify(wrong.body), JSON.stringify(ghost.body), '错误密码与不存在账号的响应体必须完全一致')
  const login = await call(base, '/api/v1/auth/login', { method: 'POST', origin: ORIGIN, csrf: true, body: { subject: 'acct:reader', password: READER_PASSWORD } })
  const readerCookie = setCookieOf(login)
  await sessions.revoke(db, { token: readerCookie, at: now() })
  const revoked = await call(base, '/api/v1/auth/session', { cookie: readerCookie })
  eq(revoked.status, 401, '撤销后会话 401')
  const issued = await sessions.issue(db, { subject: 'acct:http', at: now(), ttlMs: 1000 })
  assert(issued.value, '签发过期用例会话')
  const expiringToken = issued.value.token
  const expired = await call(base, '/api/v1/auth/session', { cookie: expiringToken })
  clock += 5000
  const expiredRes = await call(base, '/api/v1/auth/session', { cookie: expiringToken })
  eq(expiredRes.status, 401, '过期后会话 401')
  clock = T + 1000
  await db.run('UPDATE business_principal SET status = ?, disabled_at_ms = ? WHERE subject = ?', ['DISABLED', now(), 'acct:reader'])
  const disabledLogin = await call(base, '/api/v1/auth/login', { method: 'POST', origin: ORIGIN, csrf: true, body: { subject: 'acct:reader', password: READER_PASSWORD } })
  eq(disabledLogin.status, 401, '禁用主体登录 401')
  eq(expired.status, 200, '过期前仍有效（对照）')
  await db.run('UPDATE business_principal SET status = ?, disabled_at_ms = NULL WHERE subject = ?', ['ACTIVE', 'acct:reader'])
  check('T2', true, '错误密码/不存在账号同语义 401；撤销 401；过期 401；禁用主体 401')
}

/* T3 凭据分离：无效 Bearer 不回退、双凭据拒绝、缺失 401 */
{
  const login = await call(base, '/api/v1/auth/login', { method: 'POST', origin: ORIGIN, csrf: true, body: { subject: 'acct:reader', password: READER_PASSWORD } })
  const cookie = setCookieOf(login)
  assert(cookie.length > 0, '获取有效 Cookie')
  const validCookie = await call(base, '/api/v1/business/x?equipmentId=press01', { cookie })
  eq(validCookie.status, 200, '仅 Cookie → 200')
  const invalidBearerOnly = await call(base, '/api/v1/business/x?equipmentId=press01', { bearer: 'fp_unknown_token_123456' })
  eq(invalidBearerOnly.status, 401, '显式无效 Bearer → 401')
  const invalidBearerPlusCookie = await call(base, '/api/v1/business/x?equipmentId=press01', { bearer: 'fp_unknown_token_123456', cookie })
  eq(invalidBearerPlusCookie.status, 401, '无效 Bearer + 有效 Cookie → 401（不回退 Cookie）')
  const bothValid = await call(base, '/api/v1/business/x?equipmentId=press01', { cookie, bearer: 'fp_another_unknown_token' })
  eq(bothValid.status, 401, '双凭据并存 → 401')
  const ambiguousCode = String((bothValid.body.error as { code?: string } | undefined)?.code ?? '')
  eq(ambiguousCode, 'AUTH_CREDENTIAL_AMBIGUOUS', '双凭据错误码')
  const none = await call(base, '/api/v1/business/x?equipmentId=press01', {})
  eq(none.status, 401, '无凭据 → 401')
  check('T3', true, '仅 Cookie 200；无效 Bearer 401；无效 Bearer+Cookie 401（不降级）；双凭据 AUTH_CREDENTIAL_AMBIGUOUS；无凭据 401')
}

/* T4 Reader 越权 / 跨设备 */
{
  const login = await call(base, '/api/v1/auth/login', { method: 'POST', origin: ORIGIN, csrf: true, body: { subject: 'acct:reader', password: READER_PASSWORD } })
  const cookie = setCookieOf(login)
  const own = await call(base, '/api/v1/business/x?equipmentId=press01', { cookie })
  const other = await call(base, '/api/v1/business/x?equipmentId=welder01', { cookie })
  eq(own.status, 200, 'reader 本设备可读')
  eq(other.status, 403, 'reader 跨设备 403')
  const session = await call(base, '/api/v1/auth/session', { cookie })
  const roles = JSON.stringify(session.body)
  assert(roles.includes('"reader"') && roles.includes('press01'), '会话接口返回角色与作用域')
  assert(!/fp_sess_|password|hash/i.test(roles), '会话接口不泄露凭据材料')
  check('T4', true, 'reader 本设备 200 / 跨设备 403；/auth/session 返回角色+作用域且无凭据材料')
}

/* T5 CSRF / Origin 负例 */
{
  const noOrigin = await call(base, '/api/v1/auth/login', { method: 'POST', csrf: true, body: { subject: 'acct:http', password: PASSWORD } })
  eq(noOrigin.status, 403, '缺少 Origin → 403')
  const evil = await call(base, '/api/v1/auth/login', { method: 'POST', origin: 'https://evil.example.com', csrf: true, body: { subject: 'acct:http', password: PASSWORD } })
  eq(evil.status, 403, '伪造 Origin → 403')
  const noCsrf = await call(base, '/api/v1/auth/login', { method: 'POST', origin: ORIGIN, body: { subject: 'acct:http', password: PASSWORD } })
  eq(noCsrf.status, 403, '缺少 CSRF 头 → 403')
  eq(String((noCsrf.body.error as { code?: string })?.code), 'CSRF_TOKEN_MISSING', 'CSRF 错误码')
  const logoutNoCsrf = await call(base, '/api/v1/auth/logout', { method: 'POST', origin: ORIGIN })
  eq(logoutNoCsrf.status, 403, '退出缺 CSRF → 403')
  const corsAllowed = await call(base, '/api/v1/business/x?equipmentId=press01', { origin: ORIGIN })
  eq(String(corsAllowed.headers['access-control-allow-origin']), ORIGIN, '可信来源回显 ACAO')
  eq(String(corsAllowed.headers['access-control-allow-credentials']), 'true', '可信来源允许 credentials')
  const corsEvil = await call(base, '/api/v1/business/x?equipmentId=press01', { origin: 'https://evil.example.com' })
  eq(corsEvil.headers['access-control-allow-origin'], undefined, '不可信来源不得回显 ACAO')
  check('T5', true, '无 Origin/伪造 Origin/缺 CSRF（登录与退出）均 403；CORS 仅回显可信来源并允许 credentials，外站无 ACAO')
}

/* T6 退出 / 改密使旧 Cookie 失效 */
{
  const login = await call(base, '/api/v1/auth/login', { method: 'POST', origin: ORIGIN, csrf: true, body: { subject: 'acct:http', password: PASSWORD } })
  const cookie = setCookieOf(login)
  const logout = await call(base, '/api/v1/auth/logout', { method: 'POST', origin: ORIGIN, csrf: true, cookie })
  eq(logout.status, 200, '退出 200')
  const afterLogout = await call(base, '/api/v1/auth/session', { cookie })
  eq(afterLogout.status, 401, '退出后旧 Cookie 失效')
  assert(/Max-Age=0/.test(String(logout.headers['set-cookie'] ?? '')), '退出时清除 Cookie')

  const login2 = await call(base, '/api/v1/auth/login', { method: 'POST', origin: ORIGIN, csrf: true, body: { subject: 'acct:http', password: PASSWORD } })
  const cookie2 = setCookieOf(login2)
  const changed = await call(base, '/api/v1/auth/password', { method: 'POST', origin: ORIGIN, csrf: true, cookie: cookie2, body: { currentPassword: PASSWORD, newPassword: 'http-rotated-pass-2' } })
  eq(changed.status, 200, '改密 200')
  const afterChange = await call(base, '/api/v1/auth/session', { cookie: cookie2 })
  eq(afterChange.status, 401, '改密后旧 Cookie 失效')
  const oldPw = await call(base, '/api/v1/auth/login', { method: 'POST', origin: ORIGIN, csrf: true, body: { subject: 'acct:http', password: PASSWORD } })
  eq(oldPw.status, 401, '旧密码失效')
  const newPw = await call(base, '/api/v1/auth/login', { method: 'POST', origin: ORIGIN, csrf: true, body: { subject: 'acct:http', password: 'http-rotated-pass-2' } })
  eq(newPw.status, 200, '新密码可登录')
  check('T6', true, '退出后旧 Cookie 401 + 清 Cookie；改密后旧 Cookie/旧密码均失效、新密码有效')
}

/* T7 服务重启：有效会话恢复（同一 DB，新服务实例） */
{
  const login = await call(base, '/api/v1/auth/login', { method: 'POST', origin: ORIGIN, csrf: true, body: { subject: 'acct:http', password: 'http-rotated-pass-2' } })
  const cookie = setCookieOf(login)
  await new Promise<void>((resolve) => server.close(() => resolve()))
  const restarted = await serve(db, new IdentityRepository(), new SessionService({ identity: new IdentityRepository() }), config, now)
  server = restarted.server; base = restarted.base
  const after = await call(base, '/api/v1/auth/session', { cookie })
  eq(after.status, 200, '重启后会话仍有效')
  check('T7', true, '服务重启（新实例/新 SessionService）后既有 Cookie 仍可认证')
}

/* T8 scrypt 并发不突破预算 */
{
  const burst = await Promise.all(Array.from({ length: 12 }, () =>
    call(base, '/api/v1/auth/login', { method: 'POST', origin: ORIGIN, csrf: true, body: { subject: 'acct:http', password: 'wrong-password-x' } })))
  const budget = scryptBudgetState()
  const statuses = burst.map((r) => r.status)
  const ok = budget.running <= SCRYPT_LIMITS.maxConcurrent && budget.queued <= SCRYPT_LIMITS.maxQueue && budget.running === 0
  assert(ok, `并发预算越界：running=${budget.running} queued=${budget.queued}`)
  assert(statuses.every((s) => s === 401 || s === 429), `并发失败状态必须为 401/429（实际 ${[...new Set(statuses)].join('/')}）`)
  const afterFlood = await call(base, '/api/v1/auth/login', { method: 'POST', origin: ORIGIN, csrf: true, body: { subject: 'acct:reader', password: READER_PASSWORD } })
  assert(afterFlood.status === 200 || afterFlood.status === 429, '洪峰后服务仍可用（非 5xx）')
  check('T8', true, `12 并发：running≤${SCRYPT_LIMITS.maxConcurrent}、queued≤${SCRYPT_LIMITS.maxQueue}、归零；状态 ${[...new Set(statuses)].join('/')}；洪峰后无 5xx`)
}

/* T9 默认关闭：未启用 Cookie 认证时不签发任何 Cookie */
{
  const closed = await serve(db, identity, sessions, makeConfig({ cookieAuthEnabled: false }), now)
  const res = await call(closed.base, '/api/v1/auth/login', { method: 'POST', origin: ORIGIN, csrf: true, body: { subject: 'acct:http', password: 'http-rotated-pass-2' } })
  eq(res.status, 503, '默认关闭时登录 503')
  eq(res.headers['set-cookie'], undefined, '默认关闭时不得签发 Cookie')
  await new Promise<void>((resolve) => closed.server.close(() => resolve()))
  const corsClosed = await call(base, '/api/v1/business/x?equipmentId=press01', { origin: 'https://evil.example.com' })
  eq(corsClosed.headers['access-control-allow-origin'], undefined, '启用 Cookie 认证时外站不回显 ACAO')
  check('T9', true, 'Cookie 认证未启用 → 503 且无 Set-Cookie；启用时外站 CORS 不回显')
}

/* T10 配置错误拒绝（缺白名单 / 生产禁用 Secure） */
{
  const failures: string[] = []
  try { authHttpConfigFromEnv({ FORGEPULSE_COOKIE_AUTH: '1' } as NodeJS.ProcessEnv) } catch (err) { failures.push(String((err as Error).message).slice(0, 40)) }
  try { authHttpConfigFromEnv({ FORGEPULSE_COOKIE_AUTH: '1', FORGEPULSE_ALLOWED_ORIGINS: ORIGIN, NODE_ENV: 'production', FORGEPULSE_COOKIE_SECURE: '0' } as NodeJS.ProcessEnv) } catch (err) { failures.push(String((err as Error).message).slice(0, 40)) }
  eq(failures.length, 2, `两类配置错误都必须拒绝启动（实际 ${failures.join(' | ')}）`)
  const ok = authHttpConfigFromEnv({ FORGEPULSE_COOKIE_AUTH: '1', FORGEPULSE_ALLOWED_ORIGINS: ORIGIN, NODE_ENV: 'production' } as NodeJS.ProcessEnv)
  eq(ok.secureCookie, true, '生产环境 Secure 必须开启（不得静默降级）')
  check('T10', true, '缺白名单 / 生产禁用 Secure 均拒绝启动；生产默认 Secure=true')
}

await new Promise<void>((resolve) => server.close(() => resolve()))
await db.close()
const failed = rows.filter((r) => !r.ok)
console.log('='.repeat(80))
console.log(`P012 W2-2 HTTP 认证验证 ${rows.length - failed.length}/${rows.length} 通过`)
if (failed.length > 0) process.exit(1)
