/**
 * P010 W5-B3 · 主体、凭据、角色、作用域与职责分离
 *
 * 设计依据：docs/architecture/p010-business-service.md §2.6（身份与授权）/§4.4（权限矩阵）/§4.5（错误码）
 *          + §2.9.9（B2 链身份/事务边界）+ AGENTS.md §3（敏感信息）
 *
 * 硬约束：
 *  - **不另建平行身份系统**：只用已冻结的 `business_principal` / `business_credential` / `business_role_grant`；
 *  - Token 用 **CSPRNG**（默认 256 位，<128 位拒绝）；**只存 SHA-256 摘要**，明文仅创建时返回一次；
 *  - 摘要比较用 `crypto.timingSafeEqual`（**常数时间**）；Token/摘要/连接串**永不**进入日志、审计或 API 错误；
 *  - DISABLED 主体 / 吊销 / 过期 / 未知 Token 一律 **fail-closed**；
 *  - `EQUIPMENT` scope 严格等值；`LINE` scope 必须按**数据库中有效的设备归属**展开（不信任客户端 lineId）；
 *    `PLANT` 按 D-07 **默认拒绝**（不自动扩大为全厂权限）；
 *  - 授权判定同时考虑：主体状态 + 角色授权的生效/撤销 + 目标设备 + 业务操作类型；
 *  - 职责分离：`recordedBy != confirmedBy`，且事实中的身份字段必须与**服务端认证上下文**一致；
 *  - 身份/角色变更具备明确事务边界（不出现部分授权/部分撤销）；
 *  - 不可信输入只作为 **参数绑定**，绝不进入动态 SQL 的表名/列名/作用域表达式。
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { SqlDatabase } from '../db/database'

/* ------------------------------------------------------------------ */
/* 类型与错误                                                          */
/* ------------------------------------------------------------------ */

export type PrincipalKind = 'USER' | 'SERVICE'
export type PrincipalStatus = 'ACTIVE' | 'DISABLED'
export type BusinessRole = 'reader' | 'recorder' | 'confirmer' | 'approver'
export type ScopeKind = 'EQUIPMENT' | 'LINE' | 'PLANT'
export type BusinessAction =
  | 'fact.read'
  | 'fact.submit'
  | 'fact.revise'
  | 'fact.confirm'
  | 'fact.reject'
  | 'policy.publish'
  | 'metric.persist'
  | 'cycle.confirm'

/** 允许的角色/作用域类型（与 012/013 CHECK 一致；参数绑定，不拼进 SQL） */
const KNOWN_ROLES: ReadonlySet<string> = new Set(['reader', 'recorder', 'confirmer', 'approver'])
const KNOWN_SCOPE_KINDS: ReadonlySet<string> = new Set(['EQUIPMENT', 'LINE', 'PLANT'])

/** 冻结的权限矩阵（W5-A §4.4）；未列出的组合一律拒绝 */
const ACTION_ROLES: Record<BusinessAction, readonly BusinessRole[]> = {
  'fact.read': ['reader', 'recorder', 'confirmer', 'approver'],
  'fact.submit': ['recorder'],
  'fact.revise': ['recorder'],
  'fact.confirm': ['confirmer', 'approver'],
  'fact.reject': ['confirmer', 'approver'],
  'policy.publish': ['approver'],
  'metric.persist': ['confirmer', 'approver'],
  'cycle.confirm': ['confirmer'],
}

export type AuthzErrorCode =
  | 'AUTH_UNAUTHENTICATED'
  | 'AUTH_PRINCIPAL_DISABLED'
  | 'AUTH_CREDENTIAL_EXPIRED'
  | 'AUTH_CREDENTIAL_REVOKED'
  | 'AUTH_FORBIDDEN'
  | 'AUTH_SCOPE_UNRESOLVABLE'
  | 'AUTH_SCOPE_FORBIDDEN'
  | 'AUTH_ROLE_AMBIGUOUS'
  | 'AUTH_CREDENTIAL_WEAK'
  | 'AUTH_ACTOR_MISMATCH'
  | 'AUTH_DUTY_SEPARATION'

export interface AuthzIssue {
  code: AuthzErrorCode
  path: string
  message: string
}

export interface AuthenticatedActor {
  subject: string
  kind: PrincipalKind
  /** 凭据 ID（不含摘要，可安全外传/审计） */
  credentialId: string
  /** 认证时刻（显式传入，Replay 纪律：不读系统时间） */
  authenticatedAt: number
}

export interface AuthzDecision {
  ok: boolean
  actor: AuthenticatedActor | null
  /** 命中判定的授权（供审计引用不可伪造的 actor + grantId） */
  via: { grantId: string; role: BusinessRole; scopeKind: ScopeKind; scopeId: string } | null
  issues: readonly AuthzIssue[]
}

/* ------------------------------------------------------------------ */
/* 凭据生成与摘要                                                      */
/* ------------------------------------------------------------------ */

export const MIN_TOKEN_BITS = 128
export const DEFAULT_TOKEN_BITS = 256

export interface IssuedCredential {
  credentialId: string
  /** 明文 Token：**仅此一次**返回，调用方必须立即交付使用方且不得持久化 */
  token: string
  tokenBits: number
}

/** CSPRNG 生成带唯一前缀的 Token（base64url，无填充） */
function generateToken(tokenBits: number): string {
  const bytes = Math.ceil(tokenBits / 8)
  return `fp_${randomBytes(bytes).toString('base64url')}`
}

/** Token 摘要（SHA-256 hex）；摘要与明文都不得进入日志/审计/错误 */
export function digestToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

/** 常数时间比较（长度不等也走等长比较，避免早期返回泄漏长度） */
function safeEqualHex(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) {
    // 仍做一次等长比较以避免明显的时间差信号
    timingSafeEqual(bufA, bufA)
    return false
  }
  return timingSafeEqual(bufA, bufB)
}

/* ------------------------------------------------------------------ */
/* 开发期 test:* 双闸门                                                */
/* ------------------------------------------------------------------ */

export interface TestSubjectGate {
  allowTestSubjects: boolean
  databaseName: string
}

/**
 * 开发期 `test:*` 主体双闸门（W5-A §2.6）：
 * 必须**同时**满足 `FORGEPULSE_ALLOW_TEST_SUBJECTS=1` 且当前库名严格为 `forgepulse_test`；
 * 否则 `test:*` 主体一律拒绝（生产/环境不确定 → fail-closed）。
 */
export function testSubjectGate(
  env: { allowTestSubjects?: boolean; databaseName: string },
): { ok: boolean; reason: string | null } {
  if (!env.allowTestSubjects) return { ok: false, reason: '未开启 FORGEPULSE_ALLOW_TEST_SUBJECTS' }
  if (env.databaseName !== 'forgepulse_test') {
    return { ok: false, reason: `当前库 ${env.databaseName || '(未知)'} 不是 forgepulse_test` }
  }
  return { ok: true, reason: null }
}

function isTestSubject(subject: string): boolean {
  return subject.startsWith('test:')
}

/* ------------------------------------------------------------------ */
/* 认证结果内部结构                                                    */
/* ------------------------------------------------------------------ */

interface CredentialRow {
  credential_id: string
  subject: string
  token_digest: string
  token_bits: number
  created_at_ms: number
  revoked_at_ms: number | null
  expires_at_ms: number | null
}

interface PrincipalRow {
  subject: string
  display_name: string
  kind: string
  status: string
  created_at_ms: number
  disabled_at_ms: number | null
}

interface GrantRow {
  grant_id: string
  subject: string
  role: string
  scope_kind: string
  scope_id: string
  granted_by: string
  granted_at_ms: number
  revoked_at_ms: number | null
}

/* ------------------------------------------------------------------ */
/* IdentityRepository                                                  */
/* ------------------------------------------------------------------ */

export class IdentityRepository {
  /* ---------------- 主体 ---------------- */

  async createPrincipal(
    db: SqlDatabase,
    input: { subject: string; displayName?: string; kind: PrincipalKind; createdAt: number },
  ): Promise<{ ok: boolean; issues: readonly AuthzIssue[] }> {
    if (!input.subject.trim()) {
      return { ok: false, issues: [{ code: 'AUTH_FORBIDDEN', path: 'subject', message: 'subject 不能为空' }] }
    }
    await db.run(
      'INSERT INTO business_principal (subject, display_name, kind, status, created_at_ms) VALUES (?,?,?,?,?)',
      [input.subject, input.displayName ?? '', input.kind, 'ACTIVE', input.createdAt],
    )
    return { ok: true, issues: [] }
  }

  async findPrincipal(db: SqlDatabase, subject: string): Promise<PrincipalRow | null> {
    return (await db.get<PrincipalRow>('SELECT * FROM business_principal WHERE subject = ?', [subject])) ?? null
  }

  async disablePrincipal(db: SqlDatabase, subject: string, at: number): Promise<void> {
    await db.run('UPDATE business_principal SET status = ?, disabled_at_ms = ? WHERE subject = ?', ['DISABLED', at, subject])
  }

  /* ---------------- 凭据 ---------------- */

  /**
   * 创建凭据。明文 Token 只在此处返回一次；库中仅存 SHA-256 摘要。
   * 熵 < `MIN_TOKEN_BITS` → `AUTH_CREDENTIAL_WEAK`（数据库 CHECK 也要求 `token_bits>=128`）。
   */
  async createCredential(
    db: SqlDatabase,
    input: { credentialId: string; subject: string; tokenBits?: number; createdAt: number; expiresAt?: number | null },
  ): Promise<{ ok: boolean; issued: IssuedCredential | null; issues: readonly AuthzIssue[] }> {
    const tokenBits = input.tokenBits ?? DEFAULT_TOKEN_BITS
    if (!Number.isInteger(tokenBits) || tokenBits < MIN_TOKEN_BITS) {
      return {
        ok: false,
        issued: null,
        issues: [{ code: 'AUTH_CREDENTIAL_WEAK', path: 'tokenBits', message: `凭据熵 ${tokenBits} < ${MIN_TOKEN_BITS} 位（拒绝创建）` }],
      }
    }
    const principal = await this.findPrincipal(db, input.subject)
    if (!principal) {
      return { ok: false, issued: null, issues: [{ code: 'AUTH_UNAUTHENTICATED', path: 'subject', message: '主体不存在' }] }
    }
    if (principal.status !== 'ACTIVE') {
      return { ok: false, issued: null, issues: [{ code: 'AUTH_PRINCIPAL_DISABLED', path: 'subject', message: '主体已禁用（拒绝签发凭据）' }] }
    }
    const token = generateToken(tokenBits)
    await db.run(
      'INSERT INTO business_credential (credential_id, subject, token_digest, token_bits, created_at_ms, revoked_at_ms, expires_at_ms) VALUES (?,?,?,?,?,NULL,?)',
      [input.credentialId, input.subject, digestToken(token), tokenBits, input.createdAt, input.expiresAt ?? null],
    )
    return { ok: true, issued: { credentialId: input.credentialId, token, tokenBits }, issues: [] }
  }

  async revokeCredential(db: SqlDatabase, credentialId: string, at: number): Promise<void> {
    await db.run('UPDATE business_credential SET revoked_at_ms = ? WHERE credential_id = ? AND revoked_at_ms IS NULL', [at, credentialId])
  }

  /**
   * 验证 Bearer Token（fail-closed）。
   * `at` 为显式认证时刻（不读系统时间）。任何异常状态都返回 `actor:null` + 明确 issue。
   */
  async authenticate(
    db: SqlDatabase,
    input: { token: string; at: number; gate?: TestSubjectGate },
  ): Promise<{ actor: AuthenticatedActor | null; issues: readonly AuthzIssue[] }> {
    if (typeof input.token !== 'string' || input.token.length === 0) {
      return { actor: null, issues: [{ code: 'AUTH_UNAUTHENTICATED', path: 'authorization', message: '缺少 Bearer Token' }] }
    }
    const digest = digestToken(input.token)
    // 只按摘要等值查找；不打印 token/digest
    const row = await db.get<CredentialRow>(
      'SELECT credential_id, subject, token_digest, token_bits, created_at_ms, revoked_at_ms, expires_at_ms FROM business_credential WHERE token_digest = ?',
      [digest],
    )
    if (!row) {
      // 未知 Token 与摘要不匹配同样处理（不区分原因，避免探测）
      return { actor: null, issues: [{ code: 'AUTH_UNAUTHENTICATED', path: 'authorization', message: '凭据无效' }] }
    }
    // 常数时间二次校验（防御性：即使 SQL 命中也不直接信任）
    if (!safeEqualHex(row.token_digest, digest)) {
      return { actor: null, issues: [{ code: 'AUTH_UNAUTHENTICATED', path: 'authorization', message: '凭据无效' }] }
    }
    if (row.revoked_at_ms !== null) {
      return { actor: null, issues: [{ code: 'AUTH_CREDENTIAL_REVOKED', path: 'authorization', message: '凭据已吊销' }] }
    }
    if (row.expires_at_ms !== null && input.at >= Number(row.expires_at_ms)) {
      return { actor: null, issues: [{ code: 'AUTH_CREDENTIAL_EXPIRED', path: 'authorization', message: '凭据已过期' }] }
    }
    const principal = await this.findPrincipal(db, row.subject)
    if (!principal) {
      return { actor: null, issues: [{ code: 'AUTH_UNAUTHENTICATED', path: 'subject', message: '凭据对应的主体不存在' }] }
    }
    if (principal.status !== 'ACTIVE') {
      return { actor: null, issues: [{ code: 'AUTH_PRINCIPAL_DISABLED', path: 'subject', message: '主体已禁用' }] }
    }
    // test:* 双闸门
    if (isTestSubject(row.subject)) {
      if (!input.gate) {
        return { actor: null, issues: [{ code: 'AUTH_FORBIDDEN', path: 'subject', message: 'test:* 主体需要显式双闸门配置' }] }
      }
      const gate = testSubjectGate({ allowTestSubjects: input.gate.allowTestSubjects, databaseName: input.gate.databaseName })
      if (!gate.ok) {
        return { actor: null, issues: [{ code: 'AUTH_FORBIDDEN', path: 'subject', message: `test:* 主体被拒绝：${gate.reason ?? ''}` }] }
      }
    }
    return {
      actor: {
        subject: row.subject,
        kind: principal.kind as PrincipalKind,
        credentialId: row.credential_id,
        authenticatedAt: input.at,
      },
      issues: [],
    }
  }

  /* ---------------- 角色授权 ---------------- */

  async grantRole(
    db: SqlDatabase,
    input: { grantId: string; subject: string; role: BusinessRole; scopeKind: ScopeKind; scopeId: string; grantedBy: string; grantedAt: number },
  ): Promise<{ ok: boolean; issues: readonly AuthzIssue[] }> {
    if (!KNOWN_ROLES.has(input.role)) {
      return { ok: false, issues: [{ code: 'AUTH_FORBIDDEN', path: 'role', message: `未知角色 ${String(input.role)}` }] }
    }
    if (!KNOWN_SCOPE_KINDS.has(input.scopeKind)) {
      return { ok: false, issues: [{ code: 'AUTH_SCOPE_UNRESOLVABLE', path: 'scopeKind', message: `未知作用域类型 ${String(input.scopeKind)}` }] }
    }
    const principal = await this.findPrincipal(db, input.subject)
    if (!principal) {
      return { ok: false, issues: [{ code: 'AUTH_UNAUTHENTICATED', path: 'subject', message: '主体不存在' }] }
    }
    await db.run(
      `INSERT INTO business_role_grant (grant_id, subject, role, scope_kind, scope_id, granted_by, granted_at_ms) VALUES (?,?,?,?,?,?,?)`,
      [input.grantId, input.subject, input.role, input.scopeKind, input.scopeId, input.grantedBy, input.grantedAt],
    )
    return { ok: true, issues: [] }
  }

  async revokeRole(db: SqlDatabase, grantId: string, at: number): Promise<void> {
    await db.run('UPDATE business_role_grant SET revoked_at_ms = ? WHERE grant_id = ? AND revoked_at_ms IS NULL', [at, grantId])
  }

  async listGrants(db: SqlDatabase, subject: string, at: number): Promise<GrantRow[]> {
    return db.all<GrantRow>(
      `SELECT grant_id, subject, role, scope_kind, scope_id, granted_by, granted_at_ms, revoked_at_ms
         FROM business_role_grant
        WHERE subject = ? AND revoked_at_ms IS NULL AND granted_at_ms <= ?
        ORDER BY granted_at_ms ASC, grant_id ASC`,
      [subject, at],
    )
  }

  /**
   * 把某个 scope 展开为**设备集合**（不信任客户端 lineId）：
   *  - `EQUIPMENT`：严格等值；
   *  - `LINE`：按 `equipment_assignment`（半开区间、`effective_from <= at < effective_to`）展开；
   *    归属缺失/非法（`production_line` 不存在或时间区间不重叠）→ 视为不可解析；
   *  - `PLANT`：按 D-07 默认拒绝，返回 `null` 表示不可展开（不自动扩大）。
   */
  async resolveScopeEquipmentIds(
    db: SqlDatabase,
    input: { scopeKind: ScopeKind; scopeId: string; at: number },
  ): Promise<{ equipmentIds: readonly string[] | null; issue: AuthzIssue | null }> {
    if (input.scopeKind === 'EQUIPMENT') {
      const exists = await db.get<{ equipment_id: string }>('SELECT equipment_id FROM equipment WHERE equipment_id = ?', [input.scopeId])
      if (!exists) {
        return {
          equipmentIds: null,
          issue: { code: 'AUTH_SCOPE_UNRESOLVABLE', path: 'scopeId', message: `设备 ${input.scopeId} 不存在` },
        }
      }
      return { equipmentIds: [input.scopeId], issue: null }
    }
    if (input.scopeKind === 'LINE') {
      const line = await db.get<{ line_id: string }>('SELECT line_id FROM production_line WHERE line_id = ?', [input.scopeId])
      if (!line) {
        return {
          equipmentIds: null,
          issue: { code: 'AUTH_SCOPE_UNRESOLVABLE', path: 'scopeId', message: `产线 ${input.scopeId} 不存在（拒绝按客户端声明展开）` },
        }
      }
      const rows = await db.all<{ equipment_id: string }>(
        `SELECT DISTINCT equipment_id FROM equipment_assignment
          WHERE line_id = ? AND effective_from_ms <= ? AND (effective_to_ms IS NULL OR effective_to_ms > ?)
          ORDER BY equipment_id ASC`,
        [input.scopeId, input.at, input.at],
      )
      if (rows.length === 0) {
        return {
          equipmentIds: null,
          issue: { code: 'AUTH_SCOPE_UNRESOLVABLE', path: 'scopeId', message: `产线 ${input.scopeId} 在 ${input.at} 没有有效设备归属` },
        }
      }
      return { equipmentIds: rows.map((row) => row.equipment_id), issue: null }
    }
    // PLANT（D-07）：默认拒绝，绝不自动扩大为全厂
    return {
      equipmentIds: null,
      issue: { code: 'AUTH_SCOPE_FORBIDDEN', path: 'scopeKind', message: 'PLANT scope 默认拒绝（D-07），不自动扩大为全厂权限' },
    }
  }

  /* ---------------- 授权判定 ---------------- */

  /**
   * 判定已认证主体能否对 `equipmentId` 执行 `action`。
   * 同时考虑：主体状态（authenticate 已校验）+ 角色授权生效/撤销 + 目标设备 + 操作类型。
   */
  async authorize(
    db: SqlDatabase,
    input: { actor: AuthenticatedActor; action: BusinessAction; equipmentId: string; at: number },
  ): Promise<AuthzDecision> {
    const deny = (issue: AuthzIssue): AuthzDecision => ({ ok: false, actor: input.actor, via: null, issues: [issue] })
    const allowedRoles = ACTION_ROLES[input.action]
    if (!allowedRoles) {
      return deny({ code: 'AUTH_FORBIDDEN', path: 'action', message: `未知业务操作 ${String(input.action)}` })
    }
    const principal = await this.findPrincipal(db, input.actor.subject)
    if (!principal || principal.status !== 'ACTIVE') {
      return deny({ code: 'AUTH_PRINCIPAL_DISABLED', path: 'subject', message: '主体不可用' })
    }
    const grants = (await this.listGrants(db, input.actor.subject, input.at)).filter((grant) =>
      (allowedRoles as readonly string[]).includes(grant.role),
    )
    if (grants.length === 0) {
      return deny({ code: 'AUTH_FORBIDDEN', path: 'role', message: `主体缺少 ${input.action} 所需角色（${allowedRoles.join('/')}）` })
    }
    const issues: AuthzIssue[] = []
    for (const grant of grants) {
      const resolved = await this.resolveScopeEquipmentIds(db, {
        scopeKind: grant.scope_kind as ScopeKind,
        scopeId: grant.scope_id,
        at: input.at,
      })
      if (resolved.issue) {
        issues.push(resolved.issue)
        continue
      }
      if (resolved.equipmentIds?.includes(input.equipmentId)) {
        return {
          ok: true,
          actor: input.actor,
          via: {
            grantId: grant.grant_id,
            role: grant.role as BusinessRole,
            scopeKind: grant.scope_kind as ScopeKind,
            scopeId: grant.scope_id,
          },
          issues: [],
        }
      }
    }
    if (issues.length > 0) {
      return { ok: false, actor: input.actor, via: null, issues }
    }
    return deny({
      code: 'AUTH_SCOPE_FORBIDDEN',
      path: 'equipmentId',
      message: `主体 ${input.actor.subject} 的作用域不包含设备 ${input.equipmentId}`,
    })
  }

  /* ---------------- 职责分离 ---------------- */

  /**
   * 职责分离 + 身份不可冒充：事实中的 `recordedBy` / `confirmedBy` 必须与**服务端认证主体**一致。
   *  - 录入：`recordedBy` 必须是当前主体；
   *  - 确认：`confirmedBy` 必须是当前主体，且 `confirmedBy !== recordedBy`；
   *  - 同一主体持有多角色也不得绕过（比较的是主体身份，不是角色）。
   */
  checkDutySeparation(input: {
    actor: AuthenticatedActor
    transition: 'submit' | 'confirm' | 'reject' | 'revise'
    fact: { recordedBy: string; confirmedBy: string | null; recordedAt?: number; confirmedAt?: number | null }
    /** 修订时链上前一版本的录入人（用于确认场景的 recordedBy 真值） */
    chainRecordedBy?: string | null
  }): { ok: boolean; issues: readonly AuthzIssue[] } {
    const issues: AuthzIssue[] = []
    const recordedBy = input.transition === 'confirm' || input.transition === 'reject'
      ? (input.chainRecordedBy ?? input.fact.recordedBy)
      : input.fact.recordedBy
    if (recordedBy !== input.actor.subject) {
      // submit / revise：事实录入人必须是当前主体
      if (input.transition === 'submit' || input.transition === 'revise') {
        issues.push({
          code: 'AUTH_ACTOR_MISMATCH',
          path: 'recordedBy',
          message: `事实录入人 ${recordedBy} 与认证主体 ${input.actor.subject} 不一致（禁止冒充他人身份）`,
        })
      }
    }
    if (input.transition === 'confirm' || input.transition === 'reject') {
      if (input.fact.confirmedBy !== input.actor.subject) {
        issues.push({
          code: 'AUTH_ACTOR_MISMATCH',
          path: 'confirmedBy',
          message: `确认人 ${String(input.fact.confirmedBy)} 与认证主体 ${input.actor.subject} 不一致（禁止冒充他人身份）`,
        })
      }
      if (recordedBy === input.actor.subject) {
        issues.push({
          code: 'AUTH_DUTY_SEPARATION',
          path: 'confirmedBy',
          message: '录入人不得确认自己录入的事实（职责分离；多角色不构成豁免）',
        })
      }
    }
    return { ok: issues.length === 0, issues }
  }

  /**
   * **组合入口**（供 B4/B6/B7 复用）：认证 → 授权 → 职责分离，一次完成。
   *
   * B2 的 `BusinessFactRepository` 仍是**内部存储原语**：生产写路径必须先通过本方法，
   * 才允许调用事实写入（不得把 Repository 直接作为生产写接口暴露）。
   */
  async authorizeWrite(input: {
    db: SqlDatabase
    token: string
    at: number
    action: Extract<BusinessAction, 'fact.submit' | 'fact.revise' | 'fact.confirm' | 'fact.reject' | 'policy.publish' | 'metric.persist' | 'cycle.confirm'>
    equipmentId: string
    fact: { recordedBy: string; confirmedBy: string | null }
    chainRecordedBy?: string | null
    gate?: TestSubjectGate
  }): Promise<AuthzDecision> {
    const auth = await this.authenticate(input.db, { token: input.token, at: input.at, gate: input.gate })
    if (!auth.actor) return { ok: false, actor: null, via: null, issues: auth.issues }
    const decision = await this.authorize(input.db, {
      actor: auth.actor,
      action: input.action,
      equipmentId: input.equipmentId,
      at: input.at,
    })
    if (!decision.ok) return decision
    const transition: 'submit' | 'confirm' | 'reject' | 'revise' =
      input.action === 'fact.submit' ? 'submit' : input.action === 'fact.confirm' ? 'confirm' : input.action === 'fact.reject' ? 'reject' : 'revise'
    // policy.publish / metric.persist / cycle.confirm 只做身份一致（不涉及事实录入/确认字段）
    const duty =
      input.action === 'policy.publish' || input.action === 'metric.persist' || input.action === 'cycle.confirm'
        ? { ok: true, issues: [] as readonly AuthzIssue[] }
        : this.checkDutySeparation({
            actor: auth.actor,
            transition,
            fact: input.fact,
            chainRecordedBy: input.chainRecordedBy ?? null,
          })
    if (!duty.ok) return { ok: false, actor: auth.actor, via: decision.via, issues: duty.issues }
    return { ...decision, actor: auth.actor }
  }

  /**
   * 周期候选确认的职责分离（W4 契约对接，B6 实施业务）：
   * 确认人不得是映射批准人；本方法只提供判定能力，不落库。
   */
  checkCycleConfirmationDuty(input: {
    actor: AuthenticatedActor
    mappingApprovedBy: string | null
    confirmedBy: string
  }): { ok: boolean; issues: readonly AuthzIssue[] } {
    const issues: AuthzIssue[] = []
    if (input.confirmedBy !== input.actor.subject) {
      issues.push({
        code: 'AUTH_ACTOR_MISMATCH',
        path: 'confirmedBy',
        message: '周期确认人必须等于认证主体',
      })
    }
    if (input.mappingApprovedBy !== null && input.mappingApprovedBy === input.confirmedBy) {
      issues.push({
        code: 'AUTH_DUTY_SEPARATION',
        path: 'confirmedBy',
        message: '确认人不得与计数映射批准人相同（approval ≠ confirmation）',
      })
    }
    return { ok: issues.length === 0, issues }
  }
}

/* ------------------------------------------------------------------ */
/* 事务边界（身份/角色变更，不出现部分授权/部分撤销）                  */
/* ------------------------------------------------------------------ */

/**
 * 身份/角色变更的受控事务。与 B2 的事实写入事务**同一约定**：
 * 由调用方显式开启，回调内可组合多次变更（例如"撤销旧授权 + 新建授权"）与后续审计（B4），
 * 任一失败整体回滚。
 */
export async function withIdentityTransaction<T>(db: SqlDatabase, fn: (tx: SqlDatabase) => Promise<T>): Promise<T> {
  return db.transaction(fn)
}
