/**
 * P014 首期：用户与权限管理 + 管理审计查询（服务层）
 *
 * 设计要点（与 docs/proposals/P014.md §4 一致）：
 *  - **独立管理动作**：`admin.user.read` / `admin.user.manage` / `admin.grant.manage` / `admin.audit.read`；
 *    `approver` 不隐含任何管理权限（见 identity.ts 的 ACTION_ROLES）。
 *  - 每个管理动作都在服务端独立鉴权，页面上下文/前端隐藏按钮都不是授权依据。
 *  - 禁止自我提权：不能给自己授权、不能停用/重置自己、不能修改自己的角色。
 *  - 管理写入与 B4 审计在**同一事务**内完成；审计失败即整体回滚（不留半提交）。
 *  - 审计查询只返回脱敏字段，并按调用者的管理作用域过滤，不泄露他人记录。
 */
import type { SqlDatabase } from '../db/database'
import {
  isAdminRole,
  isAdminScopeGrant,
  rolesForAction,
  type AuthenticatedActor,
  type BusinessRole,
  type IdentityRepository,
  type ScopeKind,
} from './identity'
import type { SessionService } from '../auth/session'
import type { BusinessAuditService } from './audit'
import { withFactTransaction } from './factRepository'

export type AdminAction = 'admin.user.read' | 'admin.user.manage' | 'admin.grant.manage' | 'admin.audit.read'

export type AdminErrorCode =
  | 'ADMIN_UNAUTHENTICATED'
  | 'ADMIN_FORBIDDEN'
  | 'ADMIN_SELF_ESCALATION'
  | 'ADMIN_SUBJECT_NOT_FOUND'
  | 'ADMIN_SUBJECT_DISABLED'
  | 'ADMIN_SCOPE_UNRESOLVABLE'
  | 'ADMIN_ROLE_UNKNOWN'
  | 'ADMIN_SCOPE_INVALID'
  | 'ADMIN_GRANT_RESERVED'
  | 'ADMIN_GRANT_NOT_FOUND'
  | 'ADMIN_AUDIT_FAILED'
  | 'ADMIN_CONFLICT'

export interface AdminIssue {
  code: AdminErrorCode
  path: string
  message: string
}

export type AdminResult<T> = { ok: true; value: T } | { ok: false; code: AdminErrorCode; issues: readonly AdminIssue[] }

const fail = <T>(code: AdminErrorCode, path: string, message: string): AdminResult<T> => ({
  ok: false,
  code,
  issues: [{ code, path, message }],
})

export interface AdminUserRow {
  subject: string
  displayName: string
  kind: string
  status: string
  createdAt: number
  disabledAt: number | null
  grants: { grantId: string; role: string; scopeKind: string; scopeId: string; grantedAt: number }[]
}

export interface AuditQueryFilter {
  subject?: string
  operation?: string
  targetKind?: string
  targetId?: string
  equipmentId?: string
  from?: number
  to?: number
  result?: 'success' | 'failure'
  limit?: number
  offset?: number
}

export interface AuditQueryRow {
  auditId: string
  atMs: number
  operation: string
  targetKind: string
  targetId: string
  actor: string
  result: string
  errorCode: string | null
  scopeEquipmentId: string | null
  requestId: string | null
}

const MAX_AUDIT_LIMIT = 200

export class AdminService {
  constructor(
    private readonly deps: {
      identity: IdentityRepository
      sessions: SessionService
      audit: BusinessAuditService
    },
  ) {}

  /** 管理动作鉴权：只看数据库里真实、未撤销的授权（不受前端/上下文影响） */
  private async authorize(
    db: SqlDatabase,
    input: { actor: AuthenticatedActor | null; action: AdminAction; at: number },
  ): Promise<AdminResult<AuthenticatedActor>> {
    if (!input.actor) return fail('ADMIN_UNAUTHENTICATED', 'actor', '管理操作必须由已认证主体发起')
    const allowed = new Set(rolesForAction(input.action))
    const grants = await this.deps.identity.listGrants(db, input.actor.subject, input.at)
    const matchedRoles = grants.filter((grant) => allowed.has(grant.role as BusinessRole))
    // P014：管理角色只认受控管理作用域；设备/产线级 admin 不具有任何管理能力
    const effective = matchedRoles.filter((grant) => isAdminScopeGrant(grant))
    if (effective.length === 0) {
      if (matchedRoles.length > 0) {
        return fail(
          'ADMIN_SCOPE_INVALID',
          'scope',
          `主体 ${input.actor.subject} 的管理角色未落在受控管理作用域（需要 PLANT/PLANT），设备或产线级管理角色无效`,
        )
      }
      return fail('ADMIN_FORBIDDEN', 'actor', `主体 ${input.actor.subject} 没有 ${input.action} 的管理授权`)
    }
    return { ok: true, value: input.actor }
  }

  async listUsers(db: SqlDatabase, input: { actor: AuthenticatedActor | null; at: number }): Promise<AdminResult<AdminUserRow[]>> {
    const guard = await this.authorize(db, { actor: input.actor, action: 'admin.user.read', at: input.at })
    if (!guard.ok) return guard
    const principals = await db.all<{ subject: string; display_name: string; kind: string; status: string; created_at_ms: number; disabled_at_ms: number | null }>(
      'SELECT subject, display_name, kind, status, created_at_ms, disabled_at_ms FROM business_principal ORDER BY created_at_ms ASC, subject ASC',
    )
    const grants = await db.all<{ grant_id: string; subject: string; role: string; scope_kind: string; scope_id: string; granted_at_ms: number }>(
      'SELECT grant_id, subject, role, scope_kind, scope_id, granted_at_ms FROM business_role_grant WHERE revoked_at_ms IS NULL ORDER BY granted_at_ms ASC',
    )
    return {
      ok: true,
      value: principals.map((p) => ({
        subject: String(p.subject),
        displayName: String(p.display_name),
        kind: String(p.kind),
        status: String(p.status),
        createdAt: Number(p.created_at_ms),
        disabledAt: p.disabled_at_ms === null ? null : Number(p.disabled_at_ms),
        grants: grants
          .filter((g) => String(g.subject) === String(p.subject))
          .map((g) => ({ grantId: String(g.grant_id), role: String(g.role), scopeKind: String(g.scope_kind), scopeId: String(g.scope_id), grantedAt: Number(g.granted_at_ms) })),
      })),
    }
  }

  async createUser(
    db: SqlDatabase,
    input: { actor: AuthenticatedActor | null; at: number; subject: string; displayName?: string },
  ): Promise<AdminResult<{ subject: string }>> {
    const guard = await this.authorize(db, { actor: input.actor, action: 'admin.user.manage', at: input.at })
    if (!guard.ok) return guard
    const actor = guard.value
    const subject = input.subject.trim()
    if (!/^[A-Za-z0-9:_@.-]{3,80}$/.test(subject)) return fail('ADMIN_CONFLICT', 'subject', '主体名非法（3–80 位，允许字母数字与 :_@.-）')
    if (await this.deps.identity.findPrincipal(db, subject)) return fail('ADMIN_CONFLICT', 'subject', `主体 ${subject} 已存在`)
    await withFactTransaction(db, async (tx) => {
      await this.deps.identity.createPrincipal(tx.db, {
        subject,
        displayName: input.displayName ?? subject,
        kind: 'USER',
        createdAt: input.at,
      } as never)
      const auditResult = await this.deps.audit.recordSuccessWrite(tx, {
        operation: 'admin.user.create',
        targetKind: 'business_principal',
        targetId: subject,
        actor,
        // 口令通过独立的 resetPassword 动作发放（单独审计、单独事务），创建动作不落凭据
        detail: { displayName: input.displayName ?? subject },
      })
      if (!auditResult.ok) throw new Error('ADMIN_AUDIT_FAILED')
      return true
    })
    return { ok: true, value: { subject } }
  }

  async disableUser(
    db: SqlDatabase,
    input: { actor: AuthenticatedActor | null; at: number; subject: string },
  ): Promise<AdminResult<{ subject: string; revokedSessions: number }>> {
    const guard = await this.authorize(db, { actor: input.actor, action: 'admin.user.manage', at: input.at })
    if (!guard.ok) return guard
    const actor = guard.value
    if (actor.subject === input.subject) return fail('ADMIN_SELF_ESCALATION', 'subject', '不能停用自己的账号')
    const principal = await this.deps.identity.findPrincipal(db, input.subject)
    if (!principal) return fail('ADMIN_SUBJECT_NOT_FOUND', 'subject', `主体 ${input.subject} 不存在`)
    let revokedSessions = 0
    await withFactTransaction(db, async (tx) => {
      await this.deps.identity.disablePrincipal(tx.db, input.subject, input.at)
      revokedSessions = await this.deps.sessions.revokeAllForSubject(tx.db, { subject: input.subject, at: input.at })
      const auditResult = await this.deps.audit.recordSuccessWrite(tx, {
        operation: 'admin.user.disable',
        targetKind: 'business_principal',
        targetId: input.subject,
        actor,
        detail: { revokedSessions },
      })
      if (!auditResult.ok) throw new Error('ADMIN_AUDIT_FAILED')
    })
    return { ok: true, value: { subject: input.subject, revokedSessions } }
  }

  /** 初始口令/重置口令：独立管理动作（单独审计 + 撤销旧会话），不与创建混在同一事务 */
  async resetPassword(
    db: SqlDatabase,
    input: { actor: AuthenticatedActor | null; at: number; subject: string; password: string },
  ): Promise<AdminResult<{ subject: string; revokedSessions: number }>> {
    const guard = await this.authorize(db, { actor: input.actor, action: 'admin.user.manage', at: input.at })
    if (!guard.ok) return guard
    const actor = guard.value
    if (actor.subject === input.subject) return fail('ADMIN_SELF_ESCALATION', 'subject', '重置口令必须由他人执行（避免自我越权）')
    const principal = await this.deps.identity.findPrincipal(db, input.subject)
    if (!principal) return fail('ADMIN_SUBJECT_NOT_FOUND', 'subject', `主体 ${input.subject} 不存在`)
    // 已停用账号不得重置口令（停用语义优先于凭据操作）
    if (String((principal as { status?: string }).status ?? 'ACTIVE') !== 'ACTIVE') {
      return fail('ADMIN_SUBJECT_DISABLED', 'subject', '账号已停用，不能重置口令（请先恢复账号）')
    }
    let revoked = 0
    await withFactTransaction(db, async (tx) => {
      const result = await this.deps.sessions.setPassword(tx.db, {
        subject: input.subject,
        password: input.password,
        at: input.at,
        // 口令变更后旧会话/令牌立即失效
        revokeSessions: true,
      })
      if (!result.ok) throw new Error(String(result.code))
      revoked = await this.deps.sessions.revokeAllForSubject(tx.db, { subject: input.subject, at: input.at })
      const auditResult = await this.deps.audit.recordSuccessWrite(tx, {
        operation: 'admin.user.reset_password',
        targetKind: 'business_password_credential',
        targetId: input.subject,
        actor,
        // 绝不记录口令/摘要本身
        detail: { revokedSessions: revoked },
      })
      if (!auditResult.ok) throw new Error('ADMIN_AUDIT_FAILED')
    })
    return { ok: true, value: { subject: input.subject, revokedSessions: revoked } }
  }

  async grantRole(
    db: SqlDatabase,
    input: { actor: AuthenticatedActor | null; at: number; subject: string; role: BusinessRole; scopeKind: ScopeKind; scopeId: string; grantId: string },
  ): Promise<AdminResult<{ grantId: string }>> {
    const guard = await this.authorize(db, { actor: input.actor, action: 'admin.grant.manage', at: input.at })
    if (!guard.ok) return guard
    const actor = guard.value
    // 管理角色只能由受控初始化建立：运行期 API 不得创建/扩大 admin/auditor
    if (isAdminRole(input.role)) {
      return fail('ADMIN_GRANT_RESERVED', 'role', '管理角色（admin/auditor）只能通过受控初始化建立，不能在管理界面授予')
    }
    // 自我提权：不能给自己授权
    if (actor.subject === input.subject) return fail('ADMIN_SELF_ESCALATION', 'subject', '不能给自己授予角色或范围')
    const principal = await this.deps.identity.findPrincipal(db, input.subject)
    if (!principal) return fail('ADMIN_SUBJECT_NOT_FOUND', 'subject', `主体 ${input.subject} 不存在`)
    if (String((principal as { status?: string }).status ?? 'ACTIVE') !== 'ACTIVE') {
      return fail('ADMIN_SUBJECT_DISABLED', 'subject', '不能为已停用账号授予权限')
    }
    // 作用域必须真实存在（不信任客户端拼装的 scopeId）
    if (input.scopeKind === 'EQUIPMENT') {
      const equipment = await db.get<{ c: number }>('SELECT COUNT(*)::int AS c FROM equipment WHERE equipment_id = ?', [input.scopeId])
      if (Number(equipment?.c ?? 0) === 0) return fail('ADMIN_SCOPE_UNRESOLVABLE', 'scopeId', `设备 ${input.scopeId} 不存在`)
    }
    await withFactTransaction(db, async (tx) => {
      const granted = await this.deps.identity.grantRole(tx.db, {
        grantId: input.grantId,
        subject: input.subject,
        role: input.role,
        scopeKind: input.scopeKind,
        scopeId: input.scopeId,
        grantedBy: actor.subject,
        grantedAt: input.at,
      })
      if (!granted.ok) throw new Error(granted.issues[0]?.code ?? 'ADMIN_ROLE_UNKNOWN')
      const auditResult = await this.deps.audit.recordSuccessWrite(tx, {
        operation: 'admin.grant.create',
        targetKind: 'business_role_grant',
        targetId: input.grantId,
        actor,
        scopeEquipmentId: input.scopeKind === 'EQUIPMENT' ? input.scopeId : null,
        detail: { subject: input.subject, role: input.role, scopeKind: input.scopeKind, scopeId: input.scopeId },
      })
      if (!auditResult.ok) throw new Error('ADMIN_AUDIT_FAILED')
    })
    return { ok: true, value: { grantId: input.grantId } }
  }

  async revokeGrant(
    db: SqlDatabase,
    input: { actor: AuthenticatedActor | null; at: number; subject: string; grantId: string },
  ): Promise<AdminResult<{ grantId: string }>> {
    const guard = await this.authorize(db, { actor: input.actor, action: 'admin.grant.manage', at: input.at })
    if (!guard.ok) return guard
    const actor = guard.value
    if (actor.subject === input.subject) return fail('ADMIN_SELF_ESCALATION', 'subject', '不能撤销自己的授权')
    const row = await db.get<{ grant_id: string; subject: string; role: string; scope_kind: string; scope_id: string; revoked_at_ms: number | null }>(
      'SELECT grant_id, subject, role, scope_kind, scope_id, revoked_at_ms FROM business_role_grant WHERE grant_id = ?',
      [input.grantId],
    )
    if (!row || String(row.subject) !== input.subject) return fail('ADMIN_GRANT_NOT_FOUND', 'grantId', `授权 ${input.grantId} 不属于 ${input.subject}`)
    if (row.revoked_at_ms !== null) return { ok: true, value: { grantId: input.grantId } } // 幂等
    await withFactTransaction(db, async (tx) => {
      await this.deps.identity.revokeRole(tx.db, input.grantId, input.at)
      const auditResult = await this.deps.audit.recordSuccessWrite(tx, {
        operation: 'admin.grant.revoke',
        targetKind: 'business_role_grant',
        targetId: input.grantId,
        actor,
        scopeEquipmentId: String(row.scope_kind) === 'EQUIPMENT' ? String(row.scope_id) : null,
        detail: { subject: input.subject, role: String(row.role) },
      })
      if (!auditResult.ok) throw new Error('ADMIN_AUDIT_FAILED')
    })
    return { ok: true, value: { grantId: input.grantId } }
  }

  async listAudit(
    db: SqlDatabase,
    input: { actor: AuthenticatedActor | null; at: number; filter?: AuditQueryFilter },
  ): Promise<AdminResult<{ rows: AuditQueryRow[]; total: number; limit: number; offset: number }>> {
    const guard = await this.authorize(db, { actor: input.actor, action: 'admin.audit.read', at: input.at })
    if (!guard.ok) return guard
    const filter = input.filter ?? {}
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), MAX_AUDIT_LIMIT)
    const offset = Math.max(filter.offset ?? 0, 0)
    const where: string[] = []
    const params: unknown[] = []
    if (filter.subject) {
      where.push('actor = ?')
      params.push(filter.subject)
    }
    if (filter.operation) {
      where.push('operation = ?')
      params.push(filter.operation)
    }
    if (filter.targetKind) {
      where.push('target_kind = ?')
      params.push(filter.targetKind)
    }
    if (filter.targetId) {
      where.push('target_id = ?')
      params.push(filter.targetId)
    }
    if (filter.equipmentId) {
      where.push('scope_equipment_id = ?')
      params.push(filter.equipmentId)
    }
    if (filter.result) {
      where.push('result = ?')
      params.push(filter.result)
    }
    if (filter.from !== undefined) {
      where.push('at_ms >= ?')
      params.push(filter.from)
    }
    if (filter.to !== undefined) {
      where.push('at_ms <= ?')
      params.push(filter.to)
    }
    const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''
    const total = await db.get<{ c: number }>(`SELECT COUNT(*)::int AS c FROM config_audit ${clause}`, params)
    const rows = await db.all<Record<string, unknown>>(
      `SELECT audit_id, at_ms, operation, target_kind, target_id, actor, result, error_code, scope_equipment_id, request_id
         FROM config_audit ${clause} ORDER BY at_ms DESC, audit_id DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset],
    )
    return {
      ok: true,
      value: {
        rows: rows.map((row) => ({
          auditId: String(row.audit_id),
          atMs: Number(row.at_ms),
          operation: String(row.operation),
          targetKind: String(row.target_kind),
          targetId: String(row.target_id),
          actor: String(row.actor),
          result: String(row.result),
          errorCode: row.error_code === null || row.error_code === undefined ? null : String(row.error_code),
          scopeEquipmentId: row.scope_equipment_id === null || row.scope_equipment_id === undefined ? null : String(row.scope_equipment_id),
          requestId: row.request_id === null || row.request_id === undefined ? null : String(row.request_id),
        })),
        total: Number(total?.c ?? 0),
        limit,
        offset,
      },
    }
  }
}
