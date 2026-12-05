/**
 * P012 / W2-2 · 平台账号与会话服务（内部能力，**本轮不对外开放 Cookie 认证路径**）
 *
 * 复用 P010 主体/角色/作用域：会话只解析出 subject，最终 actor 仍由 `IdentityRepository` 签发，
 * 授权仍走 `authorize()`。本服务**不是**第二套 RBAC。
 *
 * 安全约束：
 *  - Session Token：`randomBytes(32)` → base64url（高熵、不可预测）；库内**只存 SHA-256 摘要**；
 *  - 校验：摘要等值 + 常数时间二次比较 → 撤销/过期 → 主体 `ACTIVE`；
 *  - 退出/改密/禁用 → 撤销会话（撤销后旧 Cookie/Token 立即不可用）；
 *  - 登录失败限流：按（subject|ip）滑动窗口计数，超限返回统一失败（不区分账号是否存在）；
 *  - 密码、Session Token 及其摘要**不进入日志与审计 detail**；
 *  - 一次性 bootstrap：依赖 `platform_bootstrap` 单行标记（持久化），**不因凭据表为空重复执行**；
 *    且只允许对**已存在且 ACTIVE、且已有 P010 授权**的主体初始化，不自动授予任何角色。
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { SqlDatabase } from '../db/database'
import {
  IdentityRepository,
  type BusinessRole,
  type ScopeKind,
} from '../business/identity'
import {
  assertPasswordStrength,
  hashPassword,
  verifyPassword,
  type PasswordHashRecord,
} from './passwords'

export const SESSION_TTL_MS = Number(process.env.FORGEPULSE_SESSION_TTL_SECONDS ?? 8 * 3600) * 1000
const LOGIN_WINDOW_MS = 60_000
const LOGIN_MAX_FAILURES = 5

export type SessionAuthFailure =
  | 'AUTH_LOGIN_FAILED'
  | 'AUTH_LOGIN_RATE_LIMITED'
  | 'AUTH_SESSION_INVALID'
  | 'AUTH_SESSION_EXPIRED'
  | 'AUTH_SESSION_REVOKED'
  | 'AUTH_PRINCIPAL_DISABLED'
  | 'AUTH_PASSWORD_POLICY'
  | 'AUTH_BOOTSTRAP_ALREADY_DONE'
  | 'AUTH_BOOTSTRAP_PRINCIPAL_INVALID'

export interface SessionResult<T> {
  ok: boolean
  code: SessionAuthFailure | null
  value: T | null
}

const fail = <T>(code: SessionAuthFailure): SessionResult<T> => ({ ok: false, code, value: null })
const okay = <T>(value: T): SessionResult<T> => ({ ok: true, code: null, value })

function digestOf(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

function safeEqualHex(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8')
  const right = Buffer.from(b, 'utf8')
  if (left.length !== right.length) {
    timingSafeEqual(left, left)
    return false
  }
  return timingSafeEqual(left, right)
}

export interface IssuedSession {
  sessionId: string
  /** 明文 Session Token：**仅此一次**返回给调用方（HTTP 层写入 HttpOnly Cookie），不得落库/落日志 */
  token: string
  expiresAt: number
  subject: string
}

export interface LoginInput {
  subject: string
  password: string
  at: number
  ip?: string | null
  userAgent?: string | null
}

export class SessionService {
  private readonly identity: IdentityRepository
  /** 登录失败滑动窗口（进程内；重启清零——重启不影响已签发会话的校验） */
  private readonly failures = new Map<string, number[]>()

  constructor(deps: { identity?: IdentityRepository } = {}) {
    this.identity = deps.identity ?? new IdentityRepository()
  }

  /* ---------------- 登录 ---------------- */

  async login(db: SqlDatabase, input: LoginInput): Promise<SessionResult<IssuedSession>> {
    const throttleKey = `${input.subject.toLowerCase()}|${input.ip ?? '-'}`
    if (this.isRateLimited(throttleKey, input.at)) return fail('AUTH_LOGIN_RATE_LIMITED')

    const record = await this.loadPasswordRecord(db, input.subject)
    const principal = await this.identity.findPrincipal(db, input.subject)
    // 统一失败语义：账号不存在 / 未设密码 / 密码错误 / 主体禁用 对外都是 AUTH_LOGIN_FAILED（不泄露存在性）
    const passwordOk = verifyPassword(input.password, record)
    if (!record || !principal || principal.status !== 'ACTIVE' || !passwordOk) {
      this.recordFailure(throttleKey, input.at)
      return fail('AUTH_LOGIN_FAILED')
    }
    this.failures.delete(throttleKey)
    const issued = await this.issue(db, {
      subject: principal.subject,
      at: input.at,
      ip: input.ip ?? null,
      userAgent: input.userAgent ?? null,
    })
    return issued
  }

  /* ---------------- 会话签发/校验/撤销 ---------------- */

  async issue(
    db: SqlDatabase,
    input: { subject: string; at: number; ttlMs?: number; ip?: string | null; userAgent?: string | null },
  ): Promise<SessionResult<IssuedSession>> {
    const principal = await this.identity.findPrincipal(db, input.subject)
    if (!principal || principal.status !== 'ACTIVE') return fail('AUTH_PRINCIPAL_DISABLED')
    const token = `fp_sess_${randomBytes(32).toString('base64url')}`
    const sessionId = `sess-${randomBytes(12).toString('hex')}`
    const expiresAt = input.at + (input.ttlMs ?? SESSION_TTL_MS)
    await db.run(
      `INSERT INTO business_session (session_id, subject, token_digest, issued_at_ms, expires_at_ms, revoked_at_ms,
         last_seen_at_ms, user_agent_hash, client_ip_hash)
       VALUES (?,?,?,?,?,NULL,?,?,?)`,
      [
        sessionId,
        principal.subject,
        digestOf(token),
        input.at,
        expiresAt,
        input.at,
        input.userAgent ? digestOf(input.userAgent) : null,
        input.ip ? digestOf(input.ip) : null,
      ],
    )
    return okay({ sessionId, token, expiresAt, subject: principal.subject })
  }

  /** 校验会话：返回 subject/sessionId（不返回 actor；actor 仍由 IdentityRepository 签发） */
  async verify(
    db: SqlDatabase,
    input: { token: string; at: number },
  ): Promise<SessionResult<{ subject: string; sessionId: string }>> {
    if (typeof input.token !== 'string' || input.token.length === 0) return fail('AUTH_SESSION_INVALID')
    const digest = digestOf(input.token)
    const row = await db.get<{ session_id: string; subject: string; token_digest: string; expires_at_ms: number; revoked_at_ms: number | null }>(
      'SELECT session_id, subject, token_digest, expires_at_ms, revoked_at_ms FROM business_session WHERE token_digest = ?',
      [digest],
    )
    if (!row) return fail('AUTH_SESSION_INVALID')
    if (!safeEqualHex(String(row.token_digest), digest)) return fail('AUTH_SESSION_INVALID')
    if (row.revoked_at_ms !== null) return fail('AUTH_SESSION_REVOKED')
    if (input.at >= Number(row.expires_at_ms)) return fail('AUTH_SESSION_EXPIRED')
    const principal = await this.identity.findPrincipal(db, String(row.subject))
    if (!principal || principal.status !== 'ACTIVE') return fail('AUTH_PRINCIPAL_DISABLED')
    await db.run('UPDATE business_session SET last_seen_at_ms = ? WHERE session_id = ?', [input.at, String(row.session_id)])
    return okay({ subject: String(row.subject), sessionId: String(row.session_id) })
  }

  async revoke(db: SqlDatabase, input: { sessionId?: string; token?: string; at: number }): Promise<boolean> {
    if (input.sessionId) {
      const res = await db.run('UPDATE business_session SET revoked_at_ms = ? WHERE session_id = ? AND revoked_at_ms IS NULL', [
        input.at,
        input.sessionId,
      ])
      return Number(res.changes) > 0
    }
    if (!input.token) return false
    const res = await db.run('UPDATE business_session SET revoked_at_ms = ? WHERE token_digest = ? AND revoked_at_ms IS NULL', [
      input.at,
      digestOf(input.token),
    ])
    return Number(res.changes) > 0
  }

  async revokeAllForSubject(db: SqlDatabase, input: { subject: string; at: number }): Promise<number> {
    const res = await db.run('UPDATE business_session SET revoked_at_ms = ? WHERE subject = ? AND revoked_at_ms IS NULL', [
      input.at,
      input.subject,
    ])
    return Number(res.changes)
  }

  /* ---------------- 密码管理 ---------------- */

  async setPassword(
    db: SqlDatabase,
    input: { subject: string; password: string; at: number; revokeSessions?: boolean },
  ): Promise<SessionResult<{ updated: true }>> {
    try {
      assertPasswordStrength(input.password)
    } catch {
      return fail('AUTH_PASSWORD_POLICY')
    }
    const principal = await this.identity.findPrincipal(db, input.subject)
    if (!principal || principal.status !== 'ACTIVE') return fail('AUTH_BOOTSTRAP_PRINCIPAL_INVALID')
    const hashed = hashPassword(input.password)
    await db.transaction(async (tx) => {
      await tx.run(
        `INSERT INTO business_password_credential (subject, algorithm, params_json, salt, hash, created_at_ms, updated_at_ms)
         VALUES (?,?,?,?,?,?,?)
         ON CONFLICT(subject) DO UPDATE SET algorithm = excluded.algorithm, params_json = excluded.params_json,
           salt = excluded.salt, hash = excluded.hash, updated_at_ms = excluded.updated_at_ms`,
        [principal.subject, hashed.algorithm, JSON.stringify(hashed.params), hashed.salt, hashed.hash, input.at, input.at],
      )
    })
    if (input.revokeSessions !== false) await this.revokeAllForSubject(db, { subject: principal.subject, at: input.at })
    return okay({ updated: true as const })
  }

  /** 改密：校验旧密码 → 更新 → 撤销该主体全部会话 */
  async changePassword(
    db: SqlDatabase,
    input: { subject: string; currentPassword: string; newPassword: string; at: number },
  ): Promise<SessionResult<{ updated: true }>> {
    const record = await this.loadPasswordRecord(db, input.subject)
    if (!verifyPassword(input.currentPassword, record)) return fail('AUTH_LOGIN_FAILED')
    return this.setPassword(db, { subject: input.subject, password: input.newPassword, at: input.at, revokeSessions: true })
  }

  /* ---------------- 一次性初始化 ---------------- */

  /**
   * 初始管理员密码：**一次性持久化**（`platform_bootstrap` 单行标记）。
   *  - 只对**已存在且 ACTIVE**的主体设置密码；
   *  - 必须已有 P010 授权（role grant）——**不自动授予任何角色/作用域**；
   *  - 已完成过则拒绝（不因凭据表为空而重复执行）。
   */
  async bootstrapAdmin(
    db: SqlDatabase,
    input: { subject: string; password: string; at: number },
  ): Promise<SessionResult<{ subject: string; grants: number }>> {
    const done = await db.get<{ bootstrap_key: string }>("SELECT bootstrap_key FROM platform_bootstrap WHERE bootstrap_key = 'admin'")
    if (done) return fail('AUTH_BOOTSTRAP_ALREADY_DONE')
    const principal = await this.identity.findPrincipal(db, input.subject)
    if (!principal || principal.status !== 'ACTIVE') return fail('AUTH_BOOTSTRAP_PRINCIPAL_INVALID')
    const grants = await this.identity.listGrants(db, principal.subject, input.at)
    if (grants.length === 0) return fail('AUTH_BOOTSTRAP_PRINCIPAL_INVALID')

    const setResult = await this.setPassword(db, { subject: principal.subject, password: input.password, at: input.at, revokeSessions: true })
    if (!setResult.ok) return setResult as unknown as SessionResult<{ subject: string; grants: number }>
    await db.run(
      "INSERT INTO platform_bootstrap (bootstrap_key, subject, completed_at_ms, actor_note) VALUES ('admin', ?, ?, ?)",
      [principal.subject, input.at, 'one-time bootstrap（不含密码材料）'],
    )
    return okay({ subject: principal.subject, grants: grants.length })
  }

  /* ---------------- 内部 ---------------- */

  private async loadPasswordRecord(db: SqlDatabase, subject: string): Promise<PasswordHashRecord | null> {
    const row = await db.get<{ algorithm: string; params_json: string; salt: string; hash: string }>(
      'SELECT algorithm, params_json, salt, hash FROM business_password_credential WHERE subject = ?',
      [subject],
    )
    if (!row) return null
    try {
      return {
        algorithm: row.algorithm as 'scrypt',
        params: JSON.parse(String(row.params_json)) as PasswordHashRecord['params'],
        salt: String(row.salt),
        hash: String(row.hash),
      }
    } catch {
      return null
    }
  }

  private isRateLimited(key: string, at: number): boolean {
    const window = (this.failures.get(key) ?? []).filter((ts) => at - ts < LOGIN_WINDOW_MS)
    this.failures.set(key, window)
    return window.length >= LOGIN_MAX_FAILURES
  }

  private recordFailure(key: string, at: number): void {
    const window = (this.failures.get(key) ?? []).filter((ts) => at - ts < LOGIN_WINDOW_MS)
    window.push(at)
    this.failures.set(key, window)
  }

  /** 供验证使用：返回某主体的会话统计（不含任何 token/摘要） */
  async statsForSubject(db: SqlDatabase, subject: string): Promise<{ active: number; revoked: number }> {
    const rows = await db.all<{ revoked_at_ms: number | null }>('SELECT revoked_at_ms FROM business_session WHERE subject = ?', [subject])
    const revoked = rows.filter((row) => row.revoked_at_ms !== null).length
    return { active: rows.length - revoked, revoked }
  }
}

export type { BusinessRole, ScopeKind }
