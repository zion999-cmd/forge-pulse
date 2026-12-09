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
import {
  BusinessFactRepository,
  createNodeDigestProvider,
} from './factRepository'
import type { SqlDatabase } from '../db/database'

/* ------------------------------------------------------------------ */
/* 类型与错误                                                          */
/* ------------------------------------------------------------------ */

export type PrincipalKind = 'USER' | 'SERVICE'
export type PrincipalStatus = 'ACTIVE' | 'DISABLED'
export type BusinessRole = 'reader' | 'recorder' | 'confirmer' | 'approver' | 'admin' | 'auditor'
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
  | 'audit.backfill'
  // P014：独立管理动作（approver 不天然拥有管理权限）
  | 'admin.user.read'
  | 'admin.user.manage'
  | 'admin.grant.manage'
  | 'admin.audit.read'

/** 允许的角色/作用域类型（与 012/013 CHECK 一致；参数绑定，不拼进 SQL） */
const KNOWN_ROLES: ReadonlySet<string> = new Set(['reader', 'recorder', 'confirmer', 'approver', 'admin', 'auditor'])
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
  // 审计补记是高风险更正动作：只允许 approver，且需证据核验（见 B4 backfillAudit）
  'audit.backfill': ['approver'],
  // P014：管理动作独立成矩阵；`approver` 不隐含任何管理权限
  'admin.user.read': ['admin', 'auditor'],
  'admin.user.manage': ['admin'],
  'admin.grant.manage': ['admin'],
  'admin.audit.read': ['admin', 'auditor'],
}

/**
 * P014：管理角色与受控管理作用域。
 *
 *  - `admin` / `auditor` **只**在明确的受控管理作用域（`PLANT` + `scopeId='PLANT'`）内有效；
 *    设备/产线级别的同名角色不产生任何管理权限（避免用设备授权放大成全局管理）。
 *  - 这两个角色**只能**通过受控初始化建立（部署脚本），不接受运行期 API 授予，防止管理员自我扩张。
 *  - 该约束与 D-07（业务 `PLANT` 作用域默认拒绝）无关：管理路径不复用业务作用域展开。
 */
export const ADMIN_ROLES: ReadonlySet<string> = new Set(['admin', 'auditor'])
export const ADMIN_PLANT_SCOPE = { kind: 'PLANT', scopeId: 'PLANT' } as const

export function isAdminRole(role: string): boolean {
  return ADMIN_ROLES.has(role)
}

/** 管理授权是否落在受控管理作用域（设备/产线级管理角色一律无效） */
export function isAdminScopeGrant(grant: { scopeKind?: string; scope_kind?: string; scopeId?: string; scope_id?: string }): boolean {
  const kind = grant.scopeKind ?? grant.scope_kind
  const id = grant.scopeId ?? grant.scope_id
  return kind === ADMIN_PLANT_SCOPE.kind && id === ADMIN_PLANT_SCOPE.scopeId
}

/** 某动作允许的角色（供管理授权/验证复用，避免复制权限矩阵） */
export function rolesForAction(action: BusinessAction): readonly BusinessRole[] {
  return ACTION_ROLES[action] ?? []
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
  | 'AUTH_ACTOR_UNTRUSTED'
  | 'AUTH_STALE_ACTOR'
  | 'AUTH_DUTY_SEPARATION'
  | 'AUTH_CONFIRMATION_REQUIRED'
  | 'AUTH_CHAIN_FACT_NOT_FOUND'
  | 'AUTH_CHAIN_FACT_UNREADABLE'
  | 'AUTH_TARGET_MISMATCH'
  | 'AUTH_TARGET_STATE_INVALID'
  | 'AUTH_TEST_GATE_INVALID'

export interface AuthzIssue {
  code: AuthzErrorCode
  path: string
  message: string
}

/**
 * 已认证主体（**只能**由 `IdentityRepository.authenticate()` 签发）。
 *
 * 带模块私有 brand：`authorize()` / `authorizeWrite()` / `checkDutySeparation()` 会校验 brand，
 * **禁止**生产服务构造/伪造 actor 绕过 `authenticate()`（F02-6）。
 */
const ACTOR_BRAND: unique symbol = Symbol('forgepulse.business.authenticated-actor')
const actorBrands = new WeakSet<object>()
/** 签发时的**私有不可变快照**：信任判定与授权判定都以它为准（F05） */
interface ActorSnapshot {
  subject: string
  kind: PrincipalKind
  credentialId: string
  authenticatedAt: number
}
const actorSnapshots = new WeakMap<object, Readonly<ActorSnapshot>>()

export interface AuthenticatedActor {
  readonly [ACTOR_BRAND]: true
  subject: string
  kind: PrincipalKind
  /** 凭据 ID（不含摘要，可安全外传/审计） */
  credentialId: string
  /** 认证时刻（显式传入，Replay 纪律：不读系统时间） */
  authenticatedAt: number
}

/** 签发 actor：**深冻结** + 记录私有快照（两层保护，任一被绕过都不可提权） */
function issueActor(actor: Omit<AuthenticatedActor, typeof ACTOR_BRAND>): AuthenticatedActor {
  const issued = Object.freeze({ [ACTOR_BRAND]: true as const, ...actor }) as AuthenticatedActor
  actorBrands.add(issued)
  actorSnapshots.set(
    issued,
    Object.freeze({
      subject: actor.subject,
      kind: actor.kind,
      credentialId: actor.credentialId,
      authenticatedAt: actor.authenticatedAt,
    }),
  )
  return issued
}

/**
 * 校验 actor 可信并返回**签发时快照**（F05）：
 *  - 必须是本模块签发（brand + WeakSet）；
 *  - 当前字段必须与私有快照逐一相等（即使冻结被绕过、或对象被替换字段，也会被识别）；
 *  - 返回快照而非活对象字段，后续判定一律用快照值。
 */
export function actorSnapshotOf(actor: unknown): Readonly<ActorSnapshot> | null {
  if (typeof actor !== 'object' || actor === null) return null
  if (!actorBrands.has(actor as object)) return null
  const snapshot = actorSnapshots.get(actor as object)
  if (!snapshot) return null
  const current = actor as AuthenticatedActor
  const intact =
    current.subject === snapshot.subject &&
    current.kind === snapshot.kind &&
    current.credentialId === snapshot.credentialId &&
    current.authenticatedAt === snapshot.authenticatedAt &&
    Object.isFrozen(current)
  return intact ? snapshot : null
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

/* ---------- F02：test:* 双闸门必须使用**真实数据库身份** ---------- */

const DB_IDENTITY_BRAND: unique symbol = Symbol('forgepulse.business.database-identity')
const dbIdentities = new WeakSet<object>()
/** F02：测试主体闸门的数据库身份（唯一方言 PostgreSQL） */
interface DatabaseIdentitySnapshot {
  dialect: 'postgres'
  name: string
  isTestTarget: boolean
}
const dbIdentitySnapshots = new WeakMap<object, Readonly<DatabaseIdentitySnapshot>>()

/** 落库前深冻结 + 记录快照（F05：调用方不得把非测试库改成测试库身份） */
function issueDatabaseIdentity(snapshot: DatabaseIdentitySnapshot): DatabaseIdentity {
  const identity = Object.freeze({ [DB_IDENTITY_BRAND]: true as const, ...snapshot }) as DatabaseIdentity
  dbIdentities.add(identity)
  dbIdentitySnapshots.set(identity, Object.freeze({ ...snapshot }))
  return identity
}

function databaseIdentitySnapshotOf(identity: unknown): Readonly<DatabaseIdentitySnapshot> | null {
  if (typeof identity !== 'object' || identity === null) return null
  if (!dbIdentities.has(identity as object)) return null
  const snapshot = dbIdentitySnapshots.get(identity as object)
  if (!snapshot) return null
  const current = identity as DatabaseIdentity
  const intact =
    current.dialect === snapshot.dialect &&
    current.name === snapshot.name &&
    current.isTestTarget === snapshot.isTestTarget &&
    Object.isFrozen(current)
  return intact ? snapshot : null
}

/**
 * 数据库身份（**只能**由 `describeDatabaseIdentity()` 从真实连接只读查询得到）。
 * 带模块私有 brand → 调用方无法伪造"databaseName=forgepulse_test"来骗取测试权限（F02-1/5）。
 */
export interface DatabaseIdentity {
  readonly [DB_IDENTITY_BRAND]: true
  dialect: 'postgres'
  /** `current_database()`（唯一方言：PostgreSQL） */
  name: string
  /** 是否属于"开发/测试目标"（库名严格 forgepulse_test） */
  isTestTarget: boolean
}

/**
 * 从**当前实际连接**只读查询数据库身份（不建表/不建 schema/不迁移）。
 * 唯一方言 PostgreSQL：`SELECT current_database()`；只有库名严格等于 `forgepulse_test`
 * 才被视为开发/测试目标（ADR-postgresql-only：不存在"临时文件库"这一许可边界）。
 */
export async function describeDatabaseIdentity(db: SqlDatabase): Promise<DatabaseIdentity> {
  const row = await db.get<{ database: string }>('SELECT current_database() AS database')
  const name = String(row?.database ?? '')
  return issueDatabaseIdentity({ dialect: 'postgres', name, isTestTarget: name === 'forgepulse_test' })
}

/** 受控运行配置（来自进程环境，**不来自请求**） */
export interface TestGateRuntimeConfig {
  allowTestSubjects: boolean
}

/** 从进程环境读取受控运行配置（唯一允许的环境入口） */
export function testGateRuntimeFromEnv(env: Record<string, string | undefined> = process.env): TestGateRuntimeConfig {
  return { allowTestSubjects: env.FORGEPULSE_ALLOW_TEST_SUBJECTS === '1' }
}

/**
 * 开发期 `test:*` 双闸门判定（F02）：
 *  - `runtime.allowTestSubjects` 必须来自**受控运行配置**（`testGateRuntimeFromEnv()`）；
 *  - `identity` 必须来自 `describeDatabaseIdentity()`（真实连接查询，带 brand）；
 *  - PG 要求库名严格 `forgepulse_test`；SQLite 仅允许系统临时目录内的临时库；
 *    其余（生产库/未知环境/伪造身份）一律拒绝。
 */
export function testSubjectGate(
  runtime: TestGateRuntimeConfig,
  identity: DatabaseIdentity,
): { ok: boolean; reason: string | null } {
  const snapshot = databaseIdentitySnapshotOf(identity)
  if (!snapshot) {
    return { ok: false, reason: 'AUTH_TEST_GATE_INVALID: 数据库身份未由真实连接派生（禁止调用方填写）' }
  }
  // 运行开关只能来自受控配置：显式拒绝看起来像 env 对象但来源不明的输入
  if (runtime === null || typeof runtime !== 'object' || runtime.allowTestSubjects !== true) {
    return { ok: false, reason: '未开启 FORGEPULSE_ALLOW_TEST_SUBJECTS（或开关来源不可信）' }
  }
  // 判定使用**签发快照**（防止调用方把非测试库身份改成测试库）
  if (!snapshot.isTestTarget) {
    return { ok: false, reason: `当前数据库不是测试目标（${snapshot.dialect}:${snapshot.name || '(未知)'}）` }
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
  private readonly facts: BusinessFactRepository

  constructor(deps: { facts?: BusinessFactRepository } = {}) {
    // F03/F04：确认目标解析复用 B2 仓储的链尾解析与完整性校验（不写平行查询）
    this.facts = deps.facts ?? new BusinessFactRepository(createNodeDigestProvider())
  }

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
    input: { token: string; at: number; runtime?: TestGateRuntimeConfig },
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
    // F02：test:* 双闸门 —— 数据库身份由**当前连接**只读派生，运行配置来自受控环境
    if (isTestSubject(row.subject)) {
      const identity = await describeDatabaseIdentity(db)
      const runtime = input.runtime ?? testGateRuntimeFromEnv()
      const gate = testSubjectGate(runtime, identity)
      if (!gate.ok) {
        const invalid = /AUTH_TEST_GATE_INVALID/.test(gate.reason ?? '')
        return {
          actor: null,
          issues: [
            {
              code: invalid ? 'AUTH_TEST_GATE_INVALID' : 'AUTH_FORBIDDEN',
              path: 'subject',
              message: `test:* 主体被拒绝：${gate.reason ?? ''}`,
            },
          ],
        }
      }
    }
    return {
      actor: issueActor({
        subject: row.subject,
        kind: principal.kind as PrincipalKind,
        credentialId: row.credential_id,
        authenticatedAt: input.at,
      }),
      issues: [],
    }
  }

  /**
   * P012/W2-2：**受控的会话身份签发**（供 SessionService 校验通过后调用）。
   * 与 Bearer 路径共用同一套主体状态、test:* 双闸门与 actor brand；
   * 不新增权限体系，也不允许调用方直接构造 AuthenticatedActor。
   */
  async authenticateSessionSubject(
    db: SqlDatabase,
    input: { subject: string; sessionId: string; at: number; runtime?: TestGateRuntimeConfig },
  ): Promise<{ actor: AuthenticatedActor | null; issues: readonly AuthzIssue[] }> {
    const principal = await this.findPrincipal(db, input.subject)
    if (!principal) {
      return { actor: null, issues: [{ code: 'AUTH_UNAUTHENTICATED', path: 'subject', message: '会话主体不存在' }] }
    }
    if (principal.status !== 'ACTIVE') {
      return { actor: null, issues: [{ code: 'AUTH_PRINCIPAL_DISABLED', path: 'subject', message: '主体已禁用' }] }
    }
    if (isTestSubject(input.subject)) {
      const identity = await describeDatabaseIdentity(db)
      const runtime = input.runtime ?? testGateRuntimeFromEnv()
      const gate = testSubjectGate(runtime, identity)
      if (!gate.ok) {
        const invalid = /AUTH_TEST_GATE_INVALID/.test(gate.reason ?? '')
        return {
          actor: null,
          issues: [
            {
              code: invalid ? 'AUTH_TEST_GATE_INVALID' : 'AUTH_FORBIDDEN',
              path: 'subject',
              message: `test:* 主体被拒绝：${gate.reason ?? ''}`,
            },
          ],
        }
      }
    }
    return {
      actor: issueActor({
        subject: input.subject,
        kind: principal.kind as PrincipalKind,
        credentialId: `session:${input.sessionId}`,
        authenticatedAt: input.at,
      }),
      issues: [],
    }
  }

  /**
   * P012/W2-2：**统一的认证/授权主体解析**（供业务服务内部复用）。
   * - 提供 `actor` 时必须是本模块签发且快照未篡改（`actorSnapshotOf`），否则拒绝且**不回退** token；
   * - `actor` 与 `token` 并存 → 拒绝（避免身份歧义）；
   * - 未提供 `actor` → 完全保留原 Bearer `authenticate()` 语义。
   */
  async resolveActorFor(
    db: SqlDatabase,
    input: { token?: string; actor?: AuthenticatedActor; at: number; runtime?: TestGateRuntimeConfig },
  ): Promise<{ actor: AuthenticatedActor | null; issues: readonly AuthzIssue[] }> {
    if (input.actor !== undefined) {
      if (!actorSnapshotOf(input.actor)) {
        return { actor: null, issues: [{ code: 'AUTH_UNAUTHENTICATED', path: 'actor', message: '不可信的认证主体（未由本模块签发或被篡改）' }] }
      }
      if (typeof input.token === 'string' && input.token.length > 0) {
        return { actor: null, issues: [{ code: 'AUTH_FORBIDDEN', path: 'actor', message: '不得同时使用 Bearer 与已认证 Actor' }] }
      }
      return { actor: input.actor, issues: [] }
    }
    return this.authenticate(db, { token: input.token ?? '', at: input.at, ...(input.runtime ? { runtime: input.runtime } : {}) })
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
    // F02-6 / F05：只接受 authenticate() 签发的 actor，且**内容必须与签发快照一致**（冻结不可篡改）
    const snapshot = actorSnapshotOf(input.actor)
    if (!snapshot) {
      return {
        ok: false,
        actor: null,
        via: null,
        issues: [{ code: 'AUTH_ACTOR_UNTRUSTED', path: 'actor', message: 'actor 未由 authenticate() 签发或其内容已被篡改（禁止伪造）' }],
      }
    }
    // F02-7：授权判定必须与认证时刻一致，不得凭过期判断继续写（用快照值）
    if (snapshot.authenticatedAt !== input.at) {
      return {
        ok: false,
        actor: input.actor,
        via: null,
        issues: [
          {
            code: 'AUTH_STALE_ACTOR',
            path: 'at',
            message: `actor 认证时刻 ${snapshot.authenticatedAt} 与本次判定时刻 ${input.at} 不一致（需重新认证）`,
          },
        ],
      }
    }
    const allowedRoles = ACTION_ROLES[input.action]
    if (!allowedRoles) {
      return deny({ code: 'AUTH_FORBIDDEN', path: 'action', message: `未知业务操作 ${String(input.action)}` })
    }
    // F05：一律用签发快照的身份查询主体与授权（不看可能被改写过的活对象字段）
    const principal = await this.findPrincipal(db, snapshot.subject)
    if (!principal || principal.status !== 'ACTIVE') {
      return deny({ code: 'AUTH_PRINCIPAL_DISABLED', path: 'subject', message: '主体不可用' })
    }
    const grants = (await this.listGrants(db, snapshot.subject, input.at)).filter((grant) =>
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
      message: `主体 ${snapshot.subject} 的作用域不包含设备 ${input.equipmentId}`,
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
    // F05：职责分离同样以**签发快照**的主体身份为准
    const snapshot = actorSnapshotOf(input.actor)
    if (!snapshot) {
      return { ok: false, issues: [{ code: 'AUTH_ACTOR_UNTRUSTED', path: 'actor', message: 'actor 未由 authenticate() 签发或其内容已被篡改（禁止伪造）' }] }
    }
    const actorSubject = snapshot.subject
    const recordedBy = input.transition === 'confirm' || input.transition === 'reject'
      ? (input.chainRecordedBy ?? input.fact.recordedBy)
      : input.fact.recordedBy
    if (recordedBy !== actorSubject) {
      // submit / revise：事实录入人必须是当前主体
      if (input.transition === 'submit' || input.transition === 'revise') {
        issues.push({
          code: 'AUTH_ACTOR_MISMATCH',
          path: 'recordedBy',
          message: `事实录入人 ${recordedBy} 与认证主体 ${actorSubject} 不一致（禁止冒充他人身份）`,
        })
      }
    }
    if (input.transition === 'confirm' || input.transition === 'reject') {
      if (input.fact.confirmedBy !== actorSubject) {
        issues.push({
          code: 'AUTH_ACTOR_MISMATCH',
          path: 'confirmedBy',
          message: `确认人 ${String(input.fact.confirmedBy)} 与认证主体 ${actorSubject} 不一致（禁止冒充他人身份）`,
        })
      }
      if (recordedBy === actorSubject) {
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
   * **组合入口**（供 B4/B6/B7 复用）：认证 → 目标解析 → 授权 → 状态/身份/职责分离校验。
   *
   * **F01**：`fact.submit` / `fact.revise` **只允许 DRAFT**；CONFIRMED 只能经 confirm/reject 产生。
   * **F03**：confirm/reject 的目标**必须从数据库解析真实事实链**——
   *   - 用 `resolveChainHead()` 按 factId 定位 root 再取链尾（F04），取得
   *     `factId/rootFactId/revision/equipmentId/kind/status/recordedBy`；
   *   - **授权范围以库内 `equipmentId` 判定**（客户端 `equipmentId` 只用于一致性核对）；
   *   - 客户端声明设备与库内不一致 → `AUTH_TARGET_MISMATCH`（不返回 ok）；
   *   - 链尾必须是可确认状态（`DRAFT`），否则 `AUTH_TARGET_STATE_INVALID`（禁止重复确认/拒绝）；
   *   - 目标缺失/不可读/摘要校验失败 → `AUTH_CHAIN_FACT_NOT_FOUND` / `AUTH_CHAIN_FACT_UNREADABLE`（fail-closed）；
   *   - 职责分离以**库内 `recordedBy`** 为准。
   * **F04**：`chainFactId` 可为**任意有效 factId**（含历史 revision）；内部解析到当前链尾，
   *   不得对旧 revision 独立确认；`inTransaction` 为 false 时，解析/授权/职责分离在**同一事务视图**内完成。
   */
  async authorizeWrite(input: {
    db: SqlDatabase
    /** Bearer 路径（未提供 actor 时生效；保留原语义） */
    token: string
    /**
     * P012/W2-2：HTTP 层已认证的**可信 Actor**（Cookie 会话 → `authenticateSessionSubject()` 签发）。
     * 只有通过 `actorSnapshotOf()` 校验的真实签发对象可用；伪造/篡改 → 直接拒绝，**不回退 token**。
     */
    actor?: AuthenticatedActor
    at: number
    action: Extract<BusinessAction, 'fact.submit' | 'fact.revise' | 'fact.confirm' | 'fact.reject' | 'policy.publish' | 'metric.persist' | 'cycle.confirm'>
    /** 提交/修订的目标设备；confirm/reject 时仅用于与库内真值核对 */
    equipmentId: string
    fact: {
      status: 'DRAFT' | 'CONFIRMED' | 'SUPERSEDED' | 'REJECTED'
      recordedBy: string
      confirmedBy: string | null
    }
    /** confirm / reject 必填：任意有效 factId（历史 revision 亦可，内部解析到链尾） */
    chainFactId?: string
    runtime?: TestGateRuntimeConfig
    /** 调用方已在受控事务内时置 true，避免嵌套事务（复用同一事务视图） */
    inTransaction?: boolean
  }): Promise<AuthzDecision> {
    const run = async (db: SqlDatabase): Promise<AuthzDecision> => {
      let actor: AuthenticatedActor
      if (input.actor !== undefined) {
        // 受控 Actor 路径：必须是通过本模块签发的真实对象（brand + 快照一致性）
        const snapshot = actorSnapshotOf(input.actor)
        if (!snapshot) {
          return {
            ok: false,
            actor: null,
            via: null,
            issues: [{ code: 'AUTH_UNAUTHENTICATED', path: 'actor', message: '不可信的认证主体（未由本模块签发或被篡改），拒绝写入' }],
          }
        }
        // Actor 与 Bearer 同时提供时，不得形成身份歧义：必须完全一致
        if (typeof input.token === 'string' && input.token.length > 0) {
          return {
            ok: false,
            actor: null,
            via: null,
            issues: [{ code: 'AUTH_FORBIDDEN', path: 'actor', message: '不得同时使用 Bearer 与已认证 Actor' }],
          }
        }
        actor = input.actor
      } else {
        const auth = await this.authenticate(db, { token: input.token, at: input.at, runtime: input.runtime })
        if (!auth.actor) return { ok: false, actor: null, via: null, issues: auth.issues }
        actor = auth.actor
      }

      // ---------- confirm / reject：目标以数据库真值为准（F03/F04） ----------
      if (input.action === 'fact.confirm' || input.action === 'fact.reject') {
        const denyWith = (issue: AuthzIssue, via: AuthzDecision['via'] = null): AuthzDecision => ({
          ok: false,
          actor,
          via,
          issues: [issue],
        })
        if (input.fact.confirmedBy !== actor.subject) {
          return denyWith({
            code: 'AUTH_ACTOR_MISMATCH',
            path: 'confirmedBy',
            message: `确认人 ${String(input.fact.confirmedBy)} 与认证主体 ${actor.subject} 不一致（禁止冒充他人确认）`,
          })
        }
        if (!input.chainFactId) {
          return denyWith({ code: 'AUTH_CHAIN_FACT_NOT_FOUND', path: 'chainFactId', message: '确认/拒绝必须指定目标事实 ID' })
        }
        const resolved = await this.facts.resolveChainHead(db, input.chainFactId)
        if (!resolved.ok || resolved.head === null) {
          // 只有"内容不可信/不可读"才归为 UNREADABLE；其余（不存在）归 NOT_FOUND
          const unreadable = resolved.issues.some(
            (issue) => (issue.code as string) === 'FACT_CONTENT_TAMPERED' || (issue.code as string) === 'FACT_WRITE_INTEGRITY_FAILED',
          )
          return denyWith({
            code: unreadable ? 'AUTH_CHAIN_FACT_UNREADABLE' : 'AUTH_CHAIN_FACT_NOT_FOUND',
            path: 'chainFactId',
            message: `目标事实链不可用：${resolved.issues.map((issue) => issue.code).join(',') || '未知原因'}`,
          })
        }
        const head = resolved.head
        // 客户端声明设备必须与库内真值一致（不一致即拒绝）
        if (input.equipmentId !== head.equipmentId) {
          return denyWith({
            code: 'AUTH_TARGET_MISMATCH',
            path: 'equipmentId',
            message: `声明设备 ${input.equipmentId} 与目标事实链设备 ${head.equipmentId} 不一致（授权以库内真值为准）`,
          })
        }
        // 授权以库内 equipmentId 判定（不用客户端声明值）
        const decision = await this.authorize(db, {
          actor,
          action: input.action,
          equipmentId: head.equipmentId,
          at: input.at,
        })
        if (!decision.ok) return decision
        // 状态必须允许确认/拒绝（DRAFT）；已确认/已拒绝/已取代不得重复操作
        if (head.status !== 'DRAFT') {
          return {
            ok: false,
            actor,
            via: decision.via,
            issues: [
              {
                code: 'AUTH_TARGET_STATE_INVALID',
                path: 'status',
                message: `目标链尾 ${head.factId}@r${head.revision} 状态为 ${head.status}，只有 DRAFT 允许确认/拒绝`,
              },
            ],
          }
        }
        // 职责分离以库内 recordedBy 为准
        if (head.recordedBy === actor.subject) {
          return {
            ok: false,
            actor,
            via: decision.via,
            issues: [
              {
                code: 'AUTH_DUTY_SEPARATION',
                path: 'confirmedBy',
                message: '录入人不得确认自己录入的事实（职责分离；多角色不构成豁免）',
              },
            ],
          }
        }
        return { ...decision, actor }
      }

      // ---------- 其余动作：按声明设备授权 ----------
      const decision = await this.authorize(db, {
        actor,
        action: input.action,
        equipmentId: input.equipmentId,
        at: input.at,
      })
      if (!decision.ok) return decision
      if (input.action === 'policy.publish' || input.action === 'metric.persist' || input.action === 'cycle.confirm') {
        return { ...decision, actor }
      }
      const denyWith = (issue: AuthzIssue): AuthzDecision => ({ ok: false, actor, via: decision.via, issues: [issue] })
      // F01：提交/修订只允许 DRAFT，CONFIRMED 必须走独立确认流程
      if (input.fact.status === 'CONFIRMED') {
        return denyWith({
          code: 'AUTH_CONFIRMATION_REQUIRED',
          path: 'status',
          message: '提交/修订不得直接产生 CONFIRMED 事实：请以 DRAFT 提交，再由具备 confirmer/approver 角色的独立主体确认',
        })
      }
      if (input.fact.status !== 'DRAFT') {
        return denyWith({ code: 'AUTH_FORBIDDEN', path: 'status', message: `提交/修订只允许 DRAFT，收到 ${input.fact.status}` })
      }
      if (input.fact.confirmedBy !== null) {
        return denyWith({
          code: 'AUTH_CONFIRMATION_REQUIRED',
          path: 'confirmedBy',
          message: 'DRAFT 事实不得携带 confirmedBy（确认必须由独立确认流程写入）',
        })
      }
      if (input.fact.recordedBy !== actor.subject) {
        return denyWith({
          code: 'AUTH_ACTOR_MISMATCH',
          path: 'recordedBy',
          message: `事实录入人 ${input.fact.recordedBy} 与认证主体 ${actor.subject} 不一致`,
        })
      }
      return { ...decision, actor }
    }

    // F04-5：未在受控事务内时，把"链解析 + 授权读 + 职责分离"放进同一事务视图
    if (input.inTransaction || (input.action !== 'fact.confirm' && input.action !== 'fact.reject')) {
      return run(input.db)
    }
    return input.db.transaction((tx) => run(tx))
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
    const snapshot = actorSnapshotOf(input.actor)
    if (!snapshot) {
      return { ok: false, issues: [{ code: 'AUTH_ACTOR_UNTRUSTED', path: 'actor', message: 'actor 未由 authenticate() 签发或其内容已被篡改（禁止伪造）' }] }
    }
    if (input.confirmedBy !== snapshot.subject) {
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
