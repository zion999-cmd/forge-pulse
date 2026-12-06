/**
 * P012 / W2-2 · HTTP 认证边界（Bearer 与 Cookie **严格分离**）
 *
 * 规则（顺序即语义，任一失败 fail-closed）：
 *  1. 同时出现 `Authorization: Bearer …` 与会话 Cookie → **拒绝**（`AUTH_CREDENTIAL_AMBIGUOUS`，401），不择一使用；
 *  2. 只有 Bearer → 原 P010 `identity.authenticate()` 路径（行为完全不变，含 test:* 双闸门）；
 *  3. 只有 Cookie → `SessionService.verify()` → `identity.authenticateSessionSubject()` 受控签发 actor；
 *  4. 显式 Bearer 但无效 → **立即 401**，绝不回退 Cookie；
 *  5. 都没有 → 401（缺失凭据）。
 *
 * Cookie 写请求防护：必须有可信 `Origin` + `x-forgepulse-csrf: 1`（缺失/伪造一律 403），登录/退出同样适用。
 * CORS：只回显配置的可信来源（并允许 credentials）；未配置来源不回显，绝不反射任意 Origin。
 * 默认**关闭**（`FORGEPULSE_COOKIE_AUTH` 未设置为 `1` 时 auth 入口返回 503，不签发任何 Cookie）。
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { SqlDatabase } from '../db/database'
import { IdentityRepository, type AuthenticatedActor, type AuthzIssue } from '../business/identity'
import { demoSessionDecision, issueDemoSession } from './demoSession'
import { SessionService, type SessionAuthFailure } from './session'

export interface AuthHttpConfig {
  /** 生产正式 Cookie 入口开关（默认关闭；未通过全部安全断言前不开放） */
  cookieAuthEnabled: boolean
  /** 可信来源白名单（scheme://host[:port]） */
  allowedOrigins: readonly string[]
  /** 是否要求 Secure（HTTPS 部署；`FORGEPULSE_COOKIE_SECURE=1` 或 `NODE_ENV=production`+HTTPS） */
  secureCookie: boolean
  /** Cookie 生效路径 */
  cookiePath: string
  /** 会话 TTL（秒） */
  ttlSeconds: number
}

export class AuthConfigError extends Error {}

export function authHttpConfigFromEnv(env: NodeJS.ProcessEnv = process.env): AuthHttpConfig {
  const enabled = env.FORGEPULSE_COOKIE_AUTH === '1'
  const origins = String(env.FORGEPULSE_ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((entry) => entry.trim().replace(/\/+$/, ''))
    .filter((entry) => entry.length > 0)
  const productionHttps = env.NODE_ENV === 'production'
  const secure = env.FORGEPULSE_COOKIE_SECURE === '1' || productionHttps
  if (enabled && origins.length === 0) {
    throw new AuthConfigError('启用 Cookie 认证时必须显式配置 FORGEPULSE_ALLOWED_ORIGINS（禁止反射任意 Origin）')
  }
  if (enabled && productionHttps && env.FORGEPULSE_COOKIE_SECURE === '0') {
    // 生产环境禁止把 Secure 静默降级
    throw new AuthConfigError('生产环境禁止禁用 Secure Cookie（FORGEPULSE_COOKIE_SECURE=0）')
  }
  return {
    cookieAuthEnabled: enabled,
    allowedOrigins: origins,
    secureCookie: secure,
    cookiePath: env.FORGEPULSE_COOKIE_PATH ?? '/',
    ttlSeconds: Number(env.FORGEPULSE_SESSION_TTL_SECONDS ?? 8 * 3600),
  }
}

/* ---------------- Cookie 工具 ---------------- */

export const SESSION_COOKIE = 'forgepulse_session'
export const CSRF_HEADER = 'x-forgepulse-csrf'

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  for (const part of String(header ?? '').split(';')) {
    const index = part.indexOf('=')
    if (index <= 0) continue
    const name = part.slice(0, index).trim()
    const value = part.slice(index + 1).trim()
    if (name.length === 0) continue
    try {
      out[name] = decodeURIComponent(value)
    } catch {
      // 非法百分号编码：保留原始值（后续会话校验必然失败 → 受控 401，不抛异常）
      out[name] = value
    }
  }
  return out
}

export function sessionTokenFromRequest(req: IncomingMessage): string | null {
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE]
  return typeof token === 'string' && token.length > 0 ? token : null
}

export function bearerTokenFromRequest(req: IncomingMessage): string | null {
  const header = String(req.headers.authorization ?? '')
  const match = /^Bearer\s+(.+)$/i.exec(header.trim())
  return match ? match[1].trim() : null
}

export function serializeSessionCookie(token: string, config: AuthHttpConfig): string {
  const attributes = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    `Path=${config.cookiePath}`,
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${config.ttlSeconds}`,
  ]
  if (config.secureCookie) attributes.push('Secure')
  return attributes.join('; ')
}

export function serializeClearedCookie(config: AuthHttpConfig): string {
  const attributes = [`${SESSION_COOKIE}=`, `Path=${config.cookiePath}`, 'HttpOnly', 'SameSite=Strict', 'Max-Age=0']
  if (config.secureCookie) attributes.push('Secure')
  return attributes.join('; ')
}

/* ---------------- Origin / CORS ---------------- */

export function originOf(req: IncomingMessage): string | null {
  const raw = req.headers.origin
  if (typeof raw !== 'string' || raw.trim().length === 0) return null
  return raw.trim().replace(/\/+$/, '')
}

export function isTrustedOrigin(req: IncomingMessage, config: AuthHttpConfig): boolean {
  const origin = originOf(req)
  return origin !== null && config.allowedOrigins.includes(origin)
}

/** 只回显白名单来源；未命中时**不设置** `access-control-allow-origin`（不反射任意来源） */
export function applyCorsHeaders(req: IncomingMessage, res: ServerResponse, config: AuthHttpConfig): void {
  const origin = originOf(req)
  if (origin !== null && config.allowedOrigins.includes(origin)) {
    res.setHeader('access-control-allow-origin', origin)
    res.setHeader('vary', 'origin')
    res.setHeader('access-control-allow-credentials', 'true')
    res.setHeader(
      'access-control-allow-headers',
      `authorization, content-type, x-request-id, x-trace-id, last-event-id, ${CSRF_HEADER}`,
    )
    res.setHeader('access-control-expose-headers', 'x-request-id, x-trace-id')
  } else if (!config.cookieAuthEnabled) {
    // 未启用 Cookie 认证（旧 Bearer/演示模式）：服务端不信任任何 Cookie，
    // 因此对请求来源回显 Origin 并允许浏览器发送凭据**不会**形成凭证式授权；
    // 有 Origin 时不能再用 `*`（浏览器会拒绝 credentials 请求）。
    if (origin !== null) {
      res.setHeader('access-control-allow-origin', origin)
      res.setHeader('vary', 'origin')
      res.setHeader('access-control-allow-credentials', 'true')
      res.setHeader('access-control-allow-headers', `authorization, content-type, x-request-id, x-trace-id, last-event-id, ${CSRF_HEADER}`)
      res.setHeader('access-control-expose-headers', 'x-request-id, x-trace-id')
      return
    }
    res.setHeader('access-control-allow-origin', '*')
    res.setHeader('access-control-allow-headers', 'authorization, content-type, x-request-id, x-trace-id, last-event-id')
    res.setHeader('access-control-expose-headers', 'x-request-id, x-trace-id')
  }
}

/* ---------------- 凭据分离解析 ---------------- */

export type CredentialKind = 'bearer' | 'session' | 'none'

export interface CredentialResolution {
  kind: CredentialKind
  actor: AuthenticatedActor | null
  status: 200 | 401
  issues: readonly AuthzIssue[]
  sessionId?: string
}

const issue = (code: string, path: string, message: string): AuthzIssue => ({ code, path, message } as AuthzIssue)

export async function resolveCredential(
  deps: { db: SqlDatabase; identity: IdentityRepository; sessions: SessionService; cookieAuthEnabled?: boolean },
  req: IncomingMessage,
  at: number,
): Promise<CredentialResolution> {
  const bearer = bearerTokenFromRequest(req)
  const sessionToken = sessionTokenFromRequest(req)

  if (bearer !== null && sessionToken !== null) {
    // 两类凭据并存 → 明确拒绝（不形成权限混合/身份歧义）
    return { kind: 'none', actor: null, status: 401, issues: [issue('AUTH_CREDENTIAL_AMBIGUOUS', 'authorization', '不得同时使用 Bearer 与 Cookie 会话凭据')] }
  }
  if (bearer !== null) {
    const auth = await deps.identity.authenticate(deps.db, { token: bearer, at })
    if (!auth.actor) return { kind: 'bearer', actor: null, status: 401, issues: auth.issues }
    return { kind: 'bearer', actor: auth.actor, status: 200, issues: [] }
  }
  if (sessionToken !== null) {
    // 开关关闭时**一律拒绝** Cookie 业务认证（不因历史 Cookie 残留而放行）
    if (deps.cookieAuthEnabled === false) {
      return { kind: 'session', actor: null, status: 401, issues: [issue('AUTH_COOKIE_DISABLED', 'cookie', 'Cookie 认证未启用')] }
    }
    const verified = await deps.sessions.verify(deps.db, { token: sessionToken, at })
    if (!verified.ok || !verified.value) {
      return { kind: 'session', actor: null, status: 401, issues: [sessionFailureIssue(verified.code)] }
    }
    const issued = await deps.identity.authenticateSessionSubject(deps.db, {
      subject: verified.value.subject,
      sessionId: verified.value.sessionId,
      at,
    })
    if (!issued.actor) return { kind: 'session', actor: null, status: 401, issues: issued.issues }
    return { kind: 'session', actor: issued.actor, status: 200, issues: [], sessionId: verified.value.sessionId }
  }
  return { kind: 'none', actor: null, status: 401, issues: [issue('AUTH_UNAUTHENTICATED', 'authorization', '缺少凭据')] }
}

function sessionFailureIssue(code: SessionAuthFailure | null): AuthzIssue {
  switch (code) {
    case 'AUTH_SESSION_EXPIRED':
      return issue('AUTH_CREDENTIAL_EXPIRED', 'cookie', '会话已过期')
    case 'AUTH_SESSION_REVOKED':
      return issue('AUTH_CREDENTIAL_REVOKED', 'cookie', '会话已撤销')
    case 'AUTH_PRINCIPAL_DISABLED':
      return issue('AUTH_PRINCIPAL_DISABLED', 'cookie', '主体已禁用')
    default:
      return issue('AUTH_UNAUTHENTICATED', 'cookie', '会话凭据无效')
  }
}

/* ---------------- 受保护的写请求防护 ---------------- */

export function checkOriginAndCsrf(req: IncomingMessage, config: AuthHttpConfig): { ok: true } | { ok: false; status: 403; code: string; message: string } {
  const origin = originOf(req)
  if (origin === null) {
    return { ok: false, status: 403, code: 'CSRF_ORIGIN_MISSING', message: '缺少 Origin，拒绝 Cookie 写请求' }
  }
  if (!config.allowedOrigins.includes(origin)) {
    return { ok: false, status: 403, code: 'CSRF_ORIGIN_UNTRUSTED', message: '不可信 Origin，拒绝 Cookie 写请求' }
  }
  if (String(req.headers[CSRF_HEADER] ?? '') !== '1') {
    return { ok: false, status: 403, code: 'CSRF_TOKEN_MISSING', message: '缺少 CSRF 防护头' }
  }
  return { ok: true }
}

/* ---------------- 认证接口 ---------------- */

export interface AuthHttpDeps {
  /** 演示自动会话：仅在隔离演示环境 + 回环地址 + 非生产 + Cookie 认证启用时可用 */
  demoSession?: { equipmentIds: readonly string[]; runtime?: { dbTarget?: string; listenHost?: string } }
  db: SqlDatabase
  identity?: IdentityRepository
  sessions?: SessionService
  config: AuthHttpConfig
  now?: () => number
}

const MAX_AUTH_BODY = 8 * 1024

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string | string[]> = {}): true {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers })
  res.end(JSON.stringify(body))
  return true
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > MAX_AUTH_BODY) return null
    chunks.push(chunk as Buffer)
  }
  if (size === 0) return {}
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
    return parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

async function profileOf(identity: IdentityRepository, db: SqlDatabase, subject: string, at: number, expiresAt: number): Promise<Record<string, unknown>> {
  const principal = await identity.findPrincipal(db, subject)
  const grants = await identity.listGrants(db, subject, at)
  return {
    subject,
    displayName: (principal as unknown as { display_name?: string } | null)?.display_name ?? subject,
    kind: principal?.kind ?? 'USER',
    roles: grants.map((grant) => {
      const row = grant as unknown as { role: string; scope_kind: string; scope_id: string | null; expires_at_ms?: number | null }
      return { role: row.role, scopeKind: row.scope_kind, scopeId: row.scope_id, expiresAt: row.expires_at_ms ?? null }
    }),
    expiresAt,
  }
}

export async function handleAuthRequest(req: IncomingMessage, res: ServerResponse, deps: AuthHttpDeps): Promise<boolean> {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const path = url.pathname.replace(/\/+$/, '')
  if (!path.startsWith('/api/v1/auth')) return false

  const config = deps.config
  const identity = deps.identity ?? new IdentityRepository()
  const sessions = deps.sessions ?? new SessionService({ identity })
  const now = deps.now ?? (() => Date.now())

  // 默认关闭：未显式启用时**不签发任何 Cookie**（不进入下面的登录逻辑）
  if (!config.cookieAuthEnabled) {
    sendJson(res, 503, { error: { code: 'AUTH_COOKIE_DISABLED', message: 'Cookie 认证未启用' } })
    return true
  }

  const method = String(req.method ?? 'GET').toUpperCase()

  if (path === '/api/v1/auth/login') {
    if (method !== 'POST') return sendJson(res, 405, { error: { code: 'METHOD_NOT_ALLOWED' } })
    const guard = checkOriginAndCsrf(req, config)
    if (!guard.ok) return sendJson(res, guard.status, { error: { code: guard.code, message: guard.message } })
    const body = await readBody(req)
    if (body === null) return sendJson(res, 400, { error: { code: 'INVALID_BODY' } })
    const subject = typeof body.subject === 'string' ? body.subject : ''
    const password = typeof body.password === 'string' ? body.password : ''
    if (subject.length === 0 || subject.length > 128 || password.length === 0) {
      return sendJson(res, 401, { error: { code: 'AUTH_LOGIN_FAILED', message: '登录失败' } })
    }
    const at = now()
    const result = await sessions.login(deps.db, {
      subject,
      password,
      at,
      ip: String(req.socket.remoteAddress ?? ''),
      userAgent: String(req.headers['user-agent'] ?? ''),
    })
    if (!result.ok || !result.value) {
      const status = result.code === 'AUTH_LOGIN_RATE_LIMITED' ? 429 : 401
      return sendJson(res, status, { error: { code: result.code ?? 'AUTH_LOGIN_FAILED', message: '登录失败' } })
    }
    res.setHeader('set-cookie', serializeSessionCookie(result.value.token, config))
    const profile = await profileOf(identity, deps.db, result.value.subject, at, result.value.expiresAt)
    return sendJson(res, 200, { data: profile })
  }

  if (path === '/api/v1/auth/demo-session') {
    if (method !== 'POST') return sendJson(res, 405, { error: { code: 'METHOD_NOT_ALLOWED' } })
    const decision = demoSessionDecision(process.env, String(req.socket.remoteAddress ?? ''), config.cookieAuthEnabled, {
      // 绑定"实际运行态"：数据库目标 + 监听地址，而不是用户可任意设置的布尔标志
      // 由装配层传入"实际打开的那个库"；缺省才回退到环境变量
      dbTarget: deps.demoSession?.runtime?.dbTarget ?? ((process.env.DATABASE_URL ?? '').trim().length > 0 ? process.env.DATABASE_URL : process.env.P002_DB),
      listenHost: deps.demoSession?.runtime?.listenHost ?? process.env.HOST,
    })
    if (!decision.allowed) {
      // 明确拒绝并给出原因；**不**降级为免认证访问
      return sendJson(res, 403, { error: { code: decision.code, message: decision.message } })
    }
    const originGuard = checkOriginAndCsrf(req, config)
    if (!originGuard.ok) return sendJson(res, originGuard.status, { error: { code: originGuard.code, message: originGuard.message } })
    const issued = await issueDemoSession(
      { db: deps.db, identity, sessions, now },
      req,
      deps.demoSession?.equipmentIds ?? [],
    )
    if (!issued.ok) return sendJson(res, 401, { error: { code: issued.code, message: issued.message } })
    // 仅通过 HttpOnly Cookie 传递会话；**不**在响应体中返回会话令牌或密码
    res.setHeader('set-cookie', serializeSessionCookie(issued.token, config))
    const profile = await profileOf(identity, deps.db, issued.subject, now(), issued.expiresAt)
    return sendJson(res, 200, { data: profile })
  }

  if (path === '/api/v1/auth/session') {
    if (method !== 'GET') return sendJson(res, 405, { error: { code: 'METHOD_NOT_ALLOWED' } })
    const resolved = await resolveCredential({ db: deps.db, identity, sessions }, req, now())
    if (!resolved.actor) {
      return sendJson(res, 401, { error: { code: resolved.issues[0]?.code ?? 'AUTH_UNAUTHENTICATED', message: resolved.issues[0]?.message ?? '未认证' } })
    }
    const sessionToken = sessionTokenFromRequest(req)
    let expiresAt = now() + config.ttlSeconds * 1000
    if (sessionToken) {
      const verified = await sessions.verify(deps.db, { token: sessionToken, at: now() })
      if (verified.value) expiresAt = now() + config.ttlSeconds * 1000
      const row = await deps.db.get<{ expires_at_ms: number }>('SELECT expires_at_ms FROM business_session WHERE session_id = ?', [verified.value?.sessionId ?? ''])
      if (row) expiresAt = Number(row.expires_at_ms)
    } else {
      const principal = await identity.findPrincipal(deps.db, resolved.actor.subject)
      if (!principal) return sendJson(res, 401, { error: { code: 'AUTH_UNAUTHENTICATED' } })
    }
    const profile = await profileOf(identity, deps.db, resolved.actor.subject, now(), expiresAt)
    return sendJson(res, 200, { data: { ...profile, credential: resolved.kind } })
  }

  if (path === '/api/v1/auth/logout') {
    if (method !== 'POST') return sendJson(res, 405, { error: { code: 'METHOD_NOT_ALLOWED' } })
    const guard = checkOriginAndCsrf(req, config)
    if (!guard.ok) return sendJson(res, guard.status, { error: { code: guard.code, message: guard.message } })
    const token = sessionTokenFromRequest(req)
    if (token) await sessions.revoke(deps.db, { token, at: now() })
    res.setHeader('set-cookie', serializeClearedCookie(config))
    return sendJson(res, 200, { data: { loggedOut: true } })
  }

  if (path === '/api/v1/auth/password') {
    if (method !== 'POST') return sendJson(res, 405, { error: { code: 'METHOD_NOT_ALLOWED' } })
    const guard = checkOriginAndCsrf(req, config)
    if (!guard.ok) return sendJson(res, guard.status, { error: { code: guard.code, message: guard.message } })
    const resolved = await resolveCredential({ db: deps.db, identity, sessions }, req, now())
    if (!resolved.actor) return sendJson(res, 401, { error: { code: 'AUTH_UNAUTHENTICATED' } })
    const body = await readBody(req)
    if (body === null) return sendJson(res, 400, { error: { code: 'INVALID_BODY' } })
    const currentPassword = typeof body.currentPassword === 'string' ? body.currentPassword : ''
    const newPassword = typeof body.newPassword === 'string' ? body.newPassword : ''
    const result = await sessions.changePassword(deps.db, {
      subject: resolved.actor.subject,
      currentPassword,
      newPassword,
      at: now(),
    })
    if (!result.ok) {
      const status = result.code === 'AUTH_PASSWORD_POLICY' ? 400 : 401
      return sendJson(res, status, { error: { code: result.code ?? 'AUTH_LOGIN_FAILED', message: '密码修改失败' } })
    }
    res.setHeader('set-cookie', serializeClearedCookie(config))
    return sendJson(res, 200, { data: { updated: true, sessionsRevoked: true } })
  }

  return sendJson(res, 404, { error: { code: 'NOT_FOUND' } })
}
