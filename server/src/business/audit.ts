/**
 * P010 W5-B4 · BusinessAuditService（复用 config_audit，受控审计事务 + 对账）
 *
 * 设计依据：docs/architecture/p010-business-service.md §3.3（事务边界）、§4.6（审计契约）、§5.3（审计事务语义）
 *
 * 四类审计语义（不新增平行审计表，只用 `config_audit`）：
 *   ① `SUCCESS_WRITE`   成功写入：**必须**与业务写入**同一事务**（`BUSINESS_AUDIT_FAILED` → 整体回滚）
 *   ② `FAILURE_REQUEST` 失败/拒绝：**独立受控事务**，失败不改写原业务错误，只返回 `auditDegraded`
 *   ③ `REPLAY_READONLY` R-C1 原始重放：计算在只读事务；审计在**计算之后**的独立写入事务（失败不影响计算结果）
 *   ④ `RE_EVALUATE`     R-C2 当前重评：新 revision 与成功审计**同一事务**
 *
 * 硬约束：
 *  - 只追加：**不 UPDATE / DELETE** 历史审计；
 *  - `actor` 只能来自 B3 `authenticate()` 签发的 actor（brand + 快照校验），**不信任客户端自报**；
 *  - detail 脱敏：Token / 摘要 / 连接串 / 凭据不得进入 detail 或日志；
 *  - 成功审计只能在**受控事务句柄**（B2 `FactTransaction`）内追加（防止"事实已提交后补写成功审计"）；
 *  - 审计失败计数 `forgepulse_business_audit_failed_total`，WARN 日志关联 traceId。
 */

import { createHash, randomBytes } from 'node:crypto'
import type { SqlDatabase } from '../db/database'
import { log, currentContext } from '../observability/logger'
import { inc, METRIC } from '../observability/metrics'
import { assertControlledTransaction, type FactTransaction } from './factRepository'
import { actorSnapshotOf, IdentityRepository, type AuthenticatedActor } from './identity'
import type { AuditEvidenceVerifier } from './auditEvidence'

/* ------------------------------------------------------------------ */
/* 类型                                                                */
/* ------------------------------------------------------------------ */

export const BUSINESS_AUDIT_FAILED = 'BUSINESS_AUDIT_FAILED' as const

/** 四类审计语义 */
export type AuditKind = 'SUCCESS_WRITE' | 'FAILURE_REQUEST' | 'REPLAY_READONLY' | 'RE_EVALUATE'

export const AUDIT_TARGET_KIND = {
  businessFact: 'business_fact',
  businessPolicy: 'business_policy',
  businessApprovalPolicy: 'business_approval_policy',
  metricEvaluation: 'metric_evaluation',
  businessCredential: 'business_credential',
  businessRoleGrant: 'business_role_grant',
} as const

export interface AuditEntryInput {
  /** 稳定 operation 名（如 `business.fact.submit`） */
  operation: string
  targetKind: string
  targetId: string
  fromVersion?: string | null
  toVersion?: string | null
  /** 目标设备（用于按设备过滤审计） */
  scopeEquipmentId?: string | null
  /** 已认证 actor（必填；不接受客户端自报） */
  actor: AuthenticatedActor | null
  /** 失败审计时的原始错误码 */
  errorCode?: string | null
  /** 结构化明细（会被脱敏） */
  detail?: Record<string, unknown>
  requestId?: string | null
  traceId?: string | null
  /** 幂等重放等场景：显式标注语义，避免把复用既有事实记成新增 */
  replayOf?: string | null
}

export interface AuditAppendResult {
  ok: boolean
  auditId: string | null
  /** 审计不可用（业务语义应按原错误继续，调用方返回 auditDegraded=true） */
  auditDegraded: boolean
}

export class BusinessAuditError extends Error {
  readonly code: typeof BUSINESS_AUDIT_FAILED
  constructor(message: string) {
    super(message)
    this.name = 'BusinessAuditError'
    this.code = BUSINESS_AUDIT_FAILED
  }
}

/* ------------------------------------------------------------------ */
/* 脱敏                                                                */
/* ------------------------------------------------------------------ */

const SECRET_KEY = /token|secret|password|passwd|authorization|bearer|digest|dsn|connection|conn_?str|credential/i
const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]+/i,
  /\bpostgres(?:ql)?:\/\/[^\s"']+/i,
  /\bfp_[A-Za-z0-9_-]{20,}/, // 业务 Token 前缀
  /\b[0-9a-f]{64}\b/i, // SHA-256 摘要
]

/** 递归脱敏：敏感键名替换为 [redacted]，敏感值形态也替换（保持结构可审计） */
export function sanitizeAuditDetail(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[truncated]'
  if (value === null || value === undefined) return null
  if (typeof value === 'string') {
    for (const pattern of SECRET_VALUE_PATTERNS) {
      if (pattern.test(value)) return '[redacted]'
    }
    return value.length > 512 ? `${value.slice(0, 512)}…` : value
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value
  if (Array.isArray(value)) return value.slice(0, 100).map((item) => sanitizeAuditDetail(item, depth + 1))
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = SECRET_KEY.test(key) ? '[redacted]' : sanitizeAuditDetail(item, depth + 1)
    }
    return out
  }
  return '[unsupported]'
}

/**
 * 日志文本脱敏（B4-R01 第 3 条）：WARN 的 cause/operation/targetId 等字段
 * 统一经过敏感值形态替换，避免审计失败日志泄漏秘密。
 */
export function redactAuditText(text: unknown): string {
  const raw = String(text ?? '')
  let out = raw.length > 200 ? `${raw.slice(0, 200)}…` : raw
  for (const pattern of SECRET_VALUE_PATTERNS) out = out.replace(pattern, '[redacted]')
  if (SECRET_KEY.test(out)) return '[redacted]'
  return out
}

/* ------------------------------------------------------------------ */
/* 服务                                                                */
/* ------------------------------------------------------------------ */

export interface AuditContext {
  requestId?: string | null
  traceId?: string | null
}

/**
 * **测试专用写入能力（B4-R01 第 3 条）**。
 *
 * 生产模块**不得**用它绕过受控事务：能力对象带模块私有 brand，工厂函数要求
 * `FORGEPULSE_AUDIT_TEST_MODE=1`（仅验证套件设置），否则直接抛错。
 * 唯一用途：证明"只读事务内写审计会被数据库拒绝"（B4-8）。
 */
const AUDIT_TEST_CAPABILITY: unique symbol = Symbol('forgepulse.business.audit-test-write')

export interface AuditTestWriteCapability {
  readonly [AUDIT_TEST_CAPABILITY]: true
}

const auditTestCapabilities = new WeakSet<object>()

export function createAuditTestWriteCapability(
  env: Record<string, string | undefined> = process.env,
): AuditTestWriteCapability {
  if (env.FORGEPULSE_AUDIT_TEST_MODE !== '1') {
    throw new Error('审计测试写入能力仅在 FORGEPULSE_AUDIT_TEST_MODE=1 时可用（生产禁用）')
  }
  const capability = Object.freeze({ [AUDIT_TEST_CAPABILITY]: true as const })
  auditTestCapabilities.add(capability)
  return capability
}

/** 时间偏差策略：必须是 [0, HARD_CAP] 内的整数（拒绝 NaN/Infinity/负数/超大值） */
export const MAX_CLOCK_SKEW_HARD_CAP_MS = 3_600_000

export function resolveClockSkewPolicy(
  value: number | undefined,
): { ok: true; value: number } | { ok: false; reason: string } {
  if (value === undefined) return { ok: true, value: 300_000 }
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
    return { ok: false, reason: `maxClockSkewMs 必须是有限整数（收到 ${String(value)}）` }
  }
  if (value < 0) return { ok: false, reason: `maxClockSkewMs 不得为负（收到 ${value}）` }
  if (value > MAX_CLOCK_SKEW_HARD_CAP_MS) {
    return { ok: false, reason: `maxClockSkewMs 超过硬上限 ${MAX_CLOCK_SKEW_HARD_CAP_MS}ms（收到 ${value}）` }
  }
  return { ok: true, value }
}

/** 补记审计的 audit_id 前缀（与实时成功审计区分；不依赖 JSON 函数，跨方言一致） */
export const BACKFILL_AUDIT_PREFIX = 'aud-backfill-'

export type BackfillStatus = 'BACKFILLED' | 'ALREADY_BACKFILLED' | 'ALREADY_RECORDED' | 'NEEDS_MANUAL'

export class BusinessAuditService {
  private readonly clock: () => number
  private readonly idFactory: () => string

  private readonly evidenceVerifier: AuditEvidenceVerifier | null

  constructor(options: { now?: () => number; newId?: () => string; evidenceVerifier?: AuditEvidenceVerifier | null } = {}) {
    this.clock = options.now ?? (() => Date.now())
    this.idFactory = options.newId ?? (() => `aud-${randomBytes(8).toString('hex')}`)
    this.evidenceVerifier = options.evidenceVerifier ?? null
  }

  /* ---------------- 内部：单条 INSERT（不含事务控制） ---------------- */

  private async insert(exec: SqlDatabase, kind: AuditKind, input: AuditEntryInput, at: number): Promise<string> {
    const snapshot = input.actor === null ? null : actorSnapshotOf(input.actor)
    if (input.actor === null || snapshot === null) {
      // 审计 actor 必须来自 B3 认证签发；拒绝创建"不可信 actor"的审计
      throw new BusinessAuditError('audit actor 未由 authenticate() 签发（禁止客户端自报 actor）')
    }
    const auditId = this.idFactory()
    const detail = sanitizeAuditDetail({
      ...(input.detail ?? {}),
      auditKind: kind,
      ...(input.replayOf ? { replayOf: input.replayOf } : {}),
    }) as Record<string, unknown>
    const ctx = currentContext()
    await exec.run(
      `INSERT INTO config_audit (
         audit_id, at_ms, operation, target_kind, target_id, from_version, to_version,
         actor, result, error_code, detail, request_id, trace_id, scope_equipment_id)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        auditId,
        at,
        input.operation,
        input.targetKind,
        input.targetId,
        input.fromVersion ?? null,
        input.toVersion ?? null,
        snapshot.subject,
        kind === 'FAILURE_REQUEST' ? 'failure' : 'success',
        input.errorCode ?? null,
        JSON.stringify(detail),
        input.requestId ?? ctx.requestId ?? null,
        input.traceId ?? ctx.traceId ?? null,
        input.scopeEquipmentId ?? null,
      ],
    )
    return auditId
  }

  /* ---------------- ① 成功写入审计（同事务，fail-closed） ---------------- */

  /**
   * 成功写入审计：**只能在受控业务事务内调用**（与事实/策略/评价写入同事务）。
   * 审计 INSERT 失败 → 抛出 `BusinessAuditError(BUSINESS_AUDIT_FAILED)`，由调用方事务整体回滚。
   */
  async recordSuccessWrite(tx: FactTransaction, input: AuditEntryInput): Promise<AuditAppendResult> {
    assertControlledTransaction(tx) // 非受控句柄直接抛错（禁止事务外补写成功审计）
    try {
      const auditId = await this.insert(tx.db, 'SUCCESS_WRITE', input, this.clock())
      return { ok: true, auditId, auditDegraded: false }
    } catch (err) {
      inc(METRIC.businessAuditFailed, 1, { kind: 'success_write' })
      log().warn('business.audit.failed', `成功写审计失败，事务将回滚：${input.operation}`, {
        component: 'business.audit',
        event: 'business.audit.failed',
        errorCode: BUSINESS_AUDIT_FAILED,
        operation: redactAuditText(input.operation),
        targetKind: input.targetKind,
        targetId: redactAuditText(input.targetId),
        kind: 'SUCCESS_WRITE',
        traceId: input.traceId ?? currentContext().traceId ?? undefined,
        cause: redactAuditText((err as Error)?.message ?? err),
      })
      throw new BusinessAuditError(`审计写入失败（${input.operation}）：事务必须整体回滚`)
    }
  }

  /** ④ R-C2 当前重评：新 revision 与成功审计同事务（语义别名，便于审计查询区分） */
  async recordReEvaluation(tx: FactTransaction, input: AuditEntryInput): Promise<AuditAppendResult> {
    assertControlledTransaction(tx)
    try {
      const auditId = await this.insert(tx.db, 'RE_EVALUATE', input, this.clock())
      return { ok: true, auditId, auditDegraded: false }
    } catch (err) {
      inc(METRIC.businessAuditFailed, 1, { kind: 're_evaluate' })
      log().warn('business.audit.failed', `重评审计失败，事务将回滚：${input.operation}`, {
        component: 'business.audit',
        event: 'business.audit.failed',
        errorCode: BUSINESS_AUDIT_FAILED,
        operation: redactAuditText(input.operation),
        targetKind: input.targetKind,
        targetId: redactAuditText(input.targetId),
        kind: 'RE_EVALUATE',
        traceId: input.traceId ?? currentContext().traceId ?? undefined,
        cause: redactAuditText((err as Error)?.message ?? err),
      })
      throw new BusinessAuditError(`重评审计写入失败（${input.operation}）：事务必须整体回滚`)
    }
  }

  /* ---------------- ② 失败/拒绝审计（独立事务，不改写原错误） ---------------- */

  /**
   * 失败/拒绝请求审计：**独立受控写事务**（业务事务已回滚或未开启）。
   * 审计失败**不抛错**：返回 `auditDegraded=true`，调用方保留原始业务错误码。
   */
  async recordFailureRequest(
    db: SqlDatabase,
    input: Omit<AuditEntryInput, 'actor'> & { actor: AuthenticatedActor | null },
  ): Promise<AuditAppendResult> {
    try {
      const auditId = await db.transaction((tx) => this.insert(tx, 'FAILURE_REQUEST', input, this.clock()))
      return { ok: true, auditId, auditDegraded: false }
    } catch (err) {
      inc(METRIC.businessAuditFailed, 1, { kind: 'failure_request' })
      log().warn('business.audit.degraded', `失败请求审计不可用（保留原业务错误）：${input.operation}`, {
        component: 'business.audit',
        event: 'business.audit.degraded',
        errorCode: input.errorCode ?? null,
        operation: redactAuditText(input.operation),
        targetKind: input.targetKind,
        targetId: redactAuditText(input.targetId),
        kind: 'FAILURE_REQUEST',
        traceId: input.traceId ?? currentContext().traceId ?? undefined,
        cause: redactAuditText((err as Error)?.message ?? err),
      })
      return { ok: false, auditId: null, auditDegraded: true }
    }
  }

  /* ---------------- ③ R-C1 原始重放审计（计算后独立事务） ---------------- */

  /**
   * R-C1：**只在计算（只读事务）结束后**调用；内部开启独立写事务追加审计。
   * 审计失败不改变重放计算结果（返回 `auditDegraded=true`，结果照常返回）。
   */
  async recordReplayReadOnly(
    db: SqlDatabase,
    input: Omit<AuditEntryInput, 'actor'> & { actor: AuthenticatedActor | null },
  ): Promise<AuditAppendResult> {
    try {
      const auditId = await db.transaction((tx) => this.insert(tx, 'REPLAY_READONLY', input, this.clock()))
      return { ok: true, auditId, auditDegraded: false }
    } catch (err) {
      inc(METRIC.businessAuditFailed, 1, { kind: 'replay_readonly' })
      log().warn('business.audit.degraded', `重放审计不可用（不改变计算结果）：${input.operation}`, {
        component: 'business.audit',
        event: 'business.audit.degraded',
        errorCode: input.errorCode ?? null,
        operation: redactAuditText(input.operation),
        targetKind: input.targetKind,
        targetId: redactAuditText(input.targetId),
        kind: 'REPLAY_READONLY',
        traceId: input.traceId ?? currentContext().traceId ?? undefined,
        cause: redactAuditText((err as Error)?.message ?? err),
      })
      return { ok: false, auditId: null, auditDegraded: true }
    }
  }

  /**
   * **仅测试套件可用**：在给定执行器上直接追加审计（不开启/不校验事务边界）。
   * 必须传入 `createAuditTestWriteCapability()` 产出的能力对象；
   * 生产代码没有该能力 → 无法绕过受控事务（静态与运行期双重约束）。
   */
  async insertRawWithTestCapability(
    capability: AuditTestWriteCapability,
    exec: SqlDatabase,
    kind: AuditKind,
    input: AuditEntryInput,
  ): Promise<string> {
    if (
      typeof capability !== 'object' ||
      capability === null ||
      !auditTestCapabilities.has(capability as object)
    ) {
      throw new BusinessAuditError('缺少测试专用写入能力：生产路径禁止绕过受控事务写审计')
    }
    return this.insert(exec, kind, input, this.clock())
  }

  /* ---------------- 读取（只读；供对账/证据查询） ---------------- */

  async listByTarget(
    db: SqlDatabase,
    filter: { targetKind: string; targetId: string; limit?: number },
  ): Promise<{ audit_id: string; operation: string; result: string; at_ms: number; actor: string; error_code: string | null; detail: unknown; trace_id: string | null }[]> {
    const limit = Math.max(1, Math.min(filter.limit ?? 100, 500))
    const rows = await db.all<{
      audit_id: string
      operation: string
      result: string
      at_ms: number
      actor: string
      error_code: string | null
      detail: unknown
      trace_id: string | null
    }>(
      `SELECT audit_id, operation, result, at_ms, actor, error_code, detail, trace_id
         FROM config_audit WHERE target_kind = ? AND target_id = ? ORDER BY at_ms ASC, audit_id ASC LIMIT ?`,
      [filter.targetKind, filter.targetId, limit],
    )
    return rows.map((row) => ({ ...row, detail: typeof row.detail === 'string' ? JSON.parse(row.detail) : row.detail }))
  }

  /* ---------------- 对账（B4-R01 第 1 条：精确版本对账） ---------------- */

  /**
   * 对账：按 **targetKind + targetId + revision** 精确匹配业务记录与审计记录。
   *
   * 审计侧分类（依据 `detail.auditKind` / `result` / `to_version`）：
   *  - 真实成功写入：`result='success'` 且 `auditKind ∈ {SUCCESS_WRITE, RE_EVALUATE}`；
   *  - 幂等重放：`operation` 以 `.idempotent_replay` 结尾或 `detail.idempotentReplay===true` → **不计入**版本成功；
   *  - R-C1 只读重放：`auditKind='REPLAY_READONLY'` → **不计入**；
   *  - 失败审计：`result='failure'` → **不计入**成功；
   *  - 补记：`detail.backfilled===true` → 按其 **真实目标版本**（`to_version`）计入。
   *
   * `to_version` 必须是 `r<revision>`：缺失或不匹配 → `VERSION_MISMATCH`（不得当作命中）。
   * 孤儿检测只针对"本应存在业务目标"的类别（`business_fact` / `metric_evaluation`）。
   *
   * **完整性**：`limit` 施加于两侧扫描；任一被截断 → `complete=false`、`hasMore=true`，
   * 且 `ok=false`（禁止把截断结果宣称为完整对账）。
   */
  async reconcile(
    db: SqlDatabase,
    input: { window: { from: number; to: number }; targetKind?: string; limit?: number },
  ): Promise<{
    ok: boolean
    /** 两侧扫描是否都完整（true 才可把缺失/错配当作确定结论） */
    complete: boolean
    hasMore: boolean
    /** 可解释的覆盖状态：窗口、两侧扫描、窗口外目标数量、结论性 */
    coverage: {
      window: { from: number; to: number }
      business: { scanned: number; complete: boolean }
      audit: { scanned: number; complete: boolean }
      /** 审计指向"全局存在但不在本次窗口"的目标数量（不作为错配/缺失结论） */
      outOfWindowTargets: number
      /** 是否可下确定结论（= 两侧完整扫描） */
      conclusive: boolean
    }
    scanned: { business: number; audit: number; truncated: boolean }
    gaps: {
      targetKind: string
      targetId: string
      version: string | null
      issue: 'MISSING_AUDIT' | 'ORPHAN_AUDIT' | 'DUPLICATE_AUDIT' | 'VERSION_MISMATCH'
      /** 截断状态下缺口只能是"暂定"（不得当作确定结论） */
      provisional: boolean
      evidence: Record<string, unknown>
    }[]
  }> {
    const limit = Math.max(1, Math.min(input.limit ?? 500, 2000))
    const gaps: {
      targetKind: string
      targetId: string
      version: string | null
      issue: 'MISSING_AUDIT' | 'ORPHAN_AUDIT' | 'DUPLICATE_AUDIT' | 'VERSION_MISMATCH'
      provisional: boolean
      evidence: Record<string, unknown>
    }[] = []
    let truncated = false
    let outOfWindowTargets = 0

    const involvesFact = input.targetKind === undefined || input.targetKind === AUDIT_TARGET_KIND.businessFact
    const involvesEval = input.targetKind === undefined || input.targetKind === AUDIT_TARGET_KIND.metricEvaluation

    // ---- 1) 业务记录（每条 revision 一条期望审计） ----
    interface BusinessTarget {
      targetKind: string
      targetId: string
      revision: number
      appliedAt: number
      digestPrefix: string
      extra: Record<string, unknown>
    }
    const targets: BusinessTarget[] = []
    const targetIds = new Set<string>()
    if (involvesFact) {
      const rows = await db.all<{ fact_id: string; root_fact_id: string; revision: number; applied_at_ms: number; content_digest: string }>(
        `SELECT fact_id, root_fact_id, revision, applied_at_ms, content_digest FROM business_fact
          WHERE applied_at_ms >= ? AND applied_at_ms <= ? ORDER BY applied_at_ms ASC, fact_id ASC LIMIT ?`,
        [input.window.from, input.window.to, limit + 1],
      )
      if (rows.length > limit) truncated = true
      for (const row of rows.slice(0, limit)) {
        targets.push({
          targetKind: AUDIT_TARGET_KIND.businessFact,
          targetId: row.fact_id,
          revision: Number(row.revision),
          appliedAt: Number(row.applied_at_ms),
          digestPrefix: String(row.content_digest).slice(0, 12),
          extra: { rootFactId: row.root_fact_id },
        })
        targetIds.add(`${AUDIT_TARGET_KIND.businessFact}\u0000${row.fact_id}`)
      }
    }
    if (involvesEval) {
      const rows = await db.all<{ evaluation_id: string; evaluation_key: string; revision: number; created_at_ms: number; result_digest: string }>(
        `SELECT evaluation_id, evaluation_key, revision, created_at_ms, result_digest FROM metric_evaluation
          WHERE created_at_ms >= ? AND created_at_ms <= ? ORDER BY created_at_ms ASC, evaluation_id ASC LIMIT ?`,
        [input.window.from, input.window.to, limit + 1],
      )
      if (rows.length > limit) truncated = true
      for (const row of rows.slice(0, limit)) {
        targets.push({
          targetKind: AUDIT_TARGET_KIND.metricEvaluation,
          targetId: row.evaluation_id,
          revision: Number(row.revision),
          appliedAt: Number(row.created_at_ms),
          digestPrefix: String(row.result_digest).slice(0, 12),
          extra: { evaluationKey: row.evaluation_key },
        })
        targetIds.add(`${AUDIT_TARGET_KIND.metricEvaluation}\u0000${row.evaluation_id}`)
      }
    }

    // ---- 2) 审计记录（仅两个业务类别；按 detail 分类） ----
    const auditRows = await db.all<{
      audit_id: string
      operation: string
      result: string
      at_ms: number
      target_kind: string
      target_id: string
      from_version: string | null
      to_version: string | null
      detail: unknown
    }>(
      `SELECT audit_id, operation, result, at_ms, target_kind, target_id, from_version, to_version, detail
         FROM config_audit
        WHERE at_ms >= ? AND at_ms <= ? AND target_kind IN ('business_fact','metric_evaluation')
        ORDER BY at_ms ASC, audit_id ASC LIMIT ?`,
      [input.window.from, input.window.to, limit + 1],
    )
    if (auditRows.length > limit) truncated = true
    const audits = auditRows.slice(0, limit).map((row) => {
      const detail = (typeof row.detail === 'string' ? JSON.parse(row.detail) : row.detail) as Record<string, unknown> | null
      const auditKind = String(detail?.auditKind ?? 'SUCCESS_WRITE')
      const idempotentReplay = detail?.idempotentReplay === true || /\.idempotent_replay$/.test(row.operation)
      const backfilled = detail?.backfilled === true
      const isReplay = auditKind === 'REPLAY_READONLY' || idempotentReplay
      const isFailure = row.result === 'failure'
      return {
        auditId: row.audit_id,
        operation: row.operation,
        targetKind: row.target_kind,
        targetId: row.target_id,
        toVersion: row.to_version,
        fromVersion: row.from_version,
        auditKind,
        backfilled,
        isReplay,
        isFailure,
        at: Number(row.at_ms),
      }
    })

    // 只有"真实成功写入 / 补记"才计入版本命中
    const successByKey = new Map<string, { auditId: string; backfilled: boolean; at: number }[]>()
    /** 成功审计缺少 to_version 的目标（已单独报 VERSION_MISMATCH，避免重复报 MISSING） */
    const versionIncompleteTargets = new Set<string>()
    const auditsByTarget = new Map<string, typeof audits>()
    for (const entry of audits) {
      const targetKey = `${entry.targetKind}\u0000${entry.targetId}`
      auditsByTarget.set(targetKey, [...(auditsByTarget.get(targetKey) ?? []), entry])
      if (entry.isFailure || entry.isReplay) continue
      if (entry.auditKind !== 'SUCCESS_WRITE' && entry.auditKind !== 'RE_EVALUATE') continue
      if (!entry.toVersion) {
        versionIncompleteTargets.add(`${entry.targetKind}\u0000${entry.targetId}`)
        gaps.push({
          targetKind: entry.targetKind,
          targetId: entry.targetId,
          version: null,
          issue: 'VERSION_MISMATCH',
          provisional: truncated,
          evidence: { auditId: entry.auditId, reason: '成功审计缺少 to_version，无法按版本对账' },
        })
        continue
      }
      const key = `${targetKey}\u0000${entry.toVersion}`
      successByKey.set(key, [...(successByKey.get(key) ?? []), { auditId: entry.auditId, backfilled: entry.backfilled, at: entry.at }])
    }

    // ---- 3) 缺失/重复 ----
    for (const target of targets) {
      const version = `r${target.revision}`
      const key = `${target.targetKind}\u0000${target.targetId}\u0000${version}`
      const hits = successByKey.get(key) ?? []
      if (hits.length === 0 && versionIncompleteTargets.has(`${target.targetKind}\u0000${target.targetId}`)) continue
      if (hits.length === 0) {
        gaps.push({
          targetKind: target.targetKind,
          targetId: target.targetId,
          version,
          issue: 'MISSING_AUDIT',
          provisional: truncated,
          evidence: {
            factId: target.targetKind === AUDIT_TARGET_KIND.businessFact ? target.targetId : undefined,
            evaluationId: target.targetKind === AUDIT_TARGET_KIND.metricEvaluation ? target.targetId : undefined,
            targetId: target.targetId,
            revision: target.revision,
            appliedAt: target.appliedAt,
            contentDigestPrefix: target.digestPrefix,
            ...target.extra,
          },
        })
      } else if (hits.length > 1) {
        gaps.push({
          targetKind: target.targetKind,
          targetId: target.targetId,
          version,
          issue: 'DUPLICATE_AUDIT',
          provisional: truncated,
          evidence: { targetId: target.targetId, revision: target.revision, auditIds: hits.map((hit) => hit.auditId) },
        })
      }
    }

    // ---- 3b) 版本错配：以**全局业务真值**判定（不能用窗口内 targets 代替） ----
    //
    // 历史业务 + 窗口内补记是合法情形：只要该 (target, revision) 在库中存在，
    // 就不是错配，只是"目标不在本次窗口"，单独计数（outOfWindowTargets），不出缺口。
    const validKeys = new Set(targets.map((target) => `${target.targetKind}\u0000${target.targetId}\u0000r${target.revision}`))
    for (const [key, hits] of successByKey) {
      if (validKeys.has(key)) continue
      const [targetKind, targetId, version] = key.split('\u0000')
      const globalRevision = await this.resolveGlobalRevision(db, targetKind, targetId, version)
      if (globalRevision.exists) {
        outOfWindowTargets += 1 // 目标真实存在，仅不在窗口内 → 不作为错配结论
        continue
      }
      gaps.push({
        targetKind,
        targetId,
        version,
        issue: 'VERSION_MISMATCH',
        provisional: truncated,
        evidence: {
          targetId,
          declaredVersion: version,
          existingVersions: globalRevision.versions,
          auditIds: hits.map((hit) => hit.auditId),
          reason: '审计声明的版本在业务记录中不存在（全局核对，非窗口限定）',
        },
      })
    }

    // ---- 4) 孤儿审计（只检查应存在业务目标的类别；重放/失败不计） ----
    for (const [targetKey, entries] of auditsByTarget) {
      const [targetKind, targetId] = targetKey.split('\u0000')
      if (targetKind !== AUDIT_TARGET_KIND.businessFact && targetKind !== AUDIT_TARGET_KIND.metricEvaluation) continue
      const countable = entries.filter(
        (entry) => !entry.isFailure && !entry.isReplay && (entry.auditKind === 'SUCCESS_WRITE' || entry.auditKind === 'RE_EVALUATE'),
      )
      if (countable.length === 0) continue
      const exists = targetKind === AUDIT_TARGET_KIND.businessFact
        ? await db.get<{ c: number }>('SELECT COUNT(*) AS c FROM business_fact WHERE fact_id = ?', [targetId])
        : await db.get<{ c: number }>('SELECT COUNT(*) AS c FROM metric_evaluation WHERE evaluation_id = ?', [targetId])
      if (Number(exists?.c ?? 0) === 0) {
        gaps.push({
          targetKind,
          targetId,
          version: null,
          issue: 'ORPHAN_AUDIT',
          provisional: truncated,
          evidence: { targetId, auditIds: countable.map((entry) => entry.auditId) },
        })
      }
    }

    const complete = !truncated
    return {
      // 只有"完整扫描且无缺口"才能宣称对账通过；截断时缺口仅作暂定提示
      ok: gaps.length === 0 && complete,
      complete,
      hasMore: truncated,
      coverage: {
        window: { from: input.window.from, to: input.window.to },
        business: { scanned: targets.length, complete },
        audit: { scanned: audits.length, complete },
        outOfWindowTargets,
        conclusive: complete,
      },
      scanned: { business: targets.length, audit: audits.length, truncated },
      gaps,
    }
  }

  /** 全局核对某 (target, version) 是否真实存在（与窗口无关） */
  private async resolveGlobalRevision(
    db: SqlDatabase,
    targetKind: string,
    targetId: string,
    version: string,
  ): Promise<{ exists: boolean; versions: string[] }> {
    const match = /^r(\d+)$/.exec(version ?? '')
    if (!match) {
      const anyVersions =
        targetKind === AUDIT_TARGET_KIND.businessFact
          ? await db.all<{ revision: number }>('SELECT revision FROM business_fact WHERE fact_id = ? ORDER BY revision', [targetId])
          : await db.all<{ revision: number }>('SELECT revision FROM metric_evaluation WHERE evaluation_id = ? ORDER BY revision', [targetId])
      return { exists: false, versions: anyVersions.map((row) => `r${Number(row.revision)}`) }
    }
    const revision = Number(match[1])
    const row =
      targetKind === AUDIT_TARGET_KIND.businessFact
        ? await db.get<{ c: number }>('SELECT COUNT(*) AS c FROM business_fact WHERE fact_id = ? AND revision = ?', [targetId, revision])
        : await db.get<{ c: number }>('SELECT COUNT(*) AS c FROM metric_evaluation WHERE evaluation_id = ? AND revision = ?', [targetId, revision])
    const anyVersions =
      targetKind === AUDIT_TARGET_KIND.businessFact
        ? await db.all<{ revision: number }>('SELECT revision FROM business_fact WHERE fact_id = ? ORDER BY revision', [targetId])
        : await db.all<{ revision: number }>('SELECT revision FROM metric_evaluation WHERE evaluation_id = ? ORDER BY revision', [targetId])
    return { exists: Number(row?.c ?? 0) > 0, versions: anyVersions.map((item) => `r${Number(item.revision)}`) }
  }

  /**
   * 审计补记（R02：受控证据核验 / 业务操作唯一性 / 操作版本契约 / 时间策略）。
   *
   * 核验顺序（任一失败 → `NEEDS_MANUAL` 且**零写入**）：
   *  1. 调用方 actor 必须由 B3 `authenticate()` 签发；
   *  2. **必须有受控证据核验器**（`evidenceVerifier`）；没有可信证据源 → 直接拒绝，不做"形式通过"；
   *  3. `evidenceRef` 必须在受控登记中可解析，且**重算摘要与登记一致**（防篡改/伪造）；
   *  4. 证据必须与目标/版本/操作**一一对应**（targetKind/targetId/version/operation 全等）；
   *  5. `occurredAt` **取自证据**（客户端提供时须与证据一致），且为有限正整数；
   *  6. `maxClockSkewMs` 必须是 [0, HARD_CAP] 内的整数（NaN/Infinity/负数/超大值一律拒绝）；
   *  7. 目标业务对象必须真实存在，且 **operation 与实际 revision/前驱状态** 对应
   *     （`submit` 仅 r1；`revise` 仅 r>1；`confirm`/`reject` 仅当 r>1、状态分别为
   *     CONFIRMED/REJECTED 且**前驱为 DRAFT**；不得仅凭当前状态推定历史确认）；
   *  8. 调用方必须是目标设备上的 **approver**（`audit.backfill`）；
   *  9. 历史主体只能由业务记录推导（`recorded_by`/`confirmed_by`）；
   * 10. 唯一性按**业务操作身份**（targetKind+targetId+version+operation，**不含 sourceRef**）：
   *     `auditId` 由其确定性派生；同一事务内 `ON CONFLICT DO NOTHING` + 变更行数判定，
   *     并发/不同证据来源的重复提交只会有一行成功，其余返回 `ALREADY_BACKFILLED`。
   *
   * 补记行恒带 `detail.backfilled=true` + `evidenceRef` + `backfilledBy`；
   * 本方法**从不**创建/修改业务事实或评价。
   */
  async backfillAudit(
    db: SqlDatabase,
    input: {
      targetKind: string
      targetId: string
      expectedVersion: string
      operation: string
      actor: AuthenticatedActor
      evidence: {
        /** 受控登记的证据引用（必填） */
        evidenceRef: string | null
        /** 可选：必须与证据记载的发生时间一致（不一致即拒绝） */
        occurredAt?: number | null
      }
      /** 证据时间与业务记录时间的最大允许偏差（整数毫秒，0 ≤ x ≤ 1h，默认 5min） */
      maxClockSkewMs?: number
      requestId?: string | null
      traceId?: string | null
      identity?: IdentityRepository
    },
  ): Promise<{ status: BackfillStatus; auditId: string | null; reason: string | null }> {
    const verifier = this.evidenceVerifier // R03-3：只允许组合根注入，请求无法传入/替换
    const needsManual = (reason: string) => {
      log().warn('business.audit.backfill_rejected', `补记被拒：${redactAuditText(reason)}`, {
        component: 'business.audit',
        event: 'business.audit.backfill_rejected',
        operation: redactAuditText(input.operation),
        targetKind: input.targetKind,
        targetId: redactAuditText(input.targetId),
        traceId: input.traceId ?? currentContext().traceId ?? undefined,
      })
      return { status: 'NEEDS_MANUAL' as const, auditId: null, reason }
    }

    // 1) actor 可信
    const snapshot = actorSnapshotOf(input.actor)
    if (!snapshot) return needsManual('调用方 actor 未由 authenticate() 签发（禁止伪造）')
    // 2) 必须有受控证据源
    if (!verifier) return needsManual('缺少受控证据核验器：无可靠证据源时不得补记')
    // 3) 证据必须可核验（登记 + 摘要一致）
    const evidenceRef = input.evidence.evidenceRef
    if (!evidenceRef || evidenceRef.trim().length === 0) return needsManual('缺少受控证据引用 evidenceRef')
    const trusted = await verifier.resolve(evidenceRef)
    if (!trusted) return needsManual(`证据 ${redactAuditText(evidenceRef)} 未在受控登记中或摘要校验失败（伪造/篡改）`)
    // 4) 证据必须与目标/版本/操作对应
    if (trusted.targetKind !== input.targetKind || trusted.targetId !== input.targetId) {
      return needsManual(`证据指向 ${trusted.targetKind}/${trusted.targetId}，与请求目标 ${input.targetKind}/${input.targetId} 不一致`)
    }
    if (trusted.version !== input.expectedVersion) {
      return needsManual(`证据记载版本 ${trusted.version} 与请求版本 ${input.expectedVersion} 不一致`)
    }
    if (trusted.operation !== input.operation) {
      return needsManual(`证据记载操作 ${trusted.operation} 与请求操作 ${input.operation} 不一致`)
    }
    // 5) occurredAt 取自证据（客户端提供时必须一致）
    const occurredAt = trusted.occurredAt
    if (!Number.isFinite(occurredAt) || !Number.isInteger(occurredAt) || occurredAt <= 0) {
      return needsManual('证据记载的 occurredAt 非法（必须是有限正整数毫秒）')
    }
    if (input.evidence.occurredAt !== undefined && input.evidence.occurredAt !== null && input.evidence.occurredAt !== occurredAt) {
      return needsManual(`客户端 occurredAt ${String(input.evidence.occurredAt)} 与证据记载 ${occurredAt} 不一致（以证据为准）`)
    }
    // 6) 时间策略受控
    const skewPolicy = resolveClockSkewPolicy(input.maxClockSkewMs)
    if (!skewPolicy.ok) return needsManual(skewPolicy.reason)

    // 7) 目标 + 操作版本契约（DB 真值）
    const target = await this.resolveBackfillTarget(db, input.targetKind, input.targetId, input.operation)
    if (!target.ok) return needsManual(target.reason)
    if (input.expectedVersion !== `r${target.revision}`) {
      return needsManual(`版本错配：目标真实版本为 r${target.revision}，声明 ${input.expectedVersion}`)
    }
    if (!target.allowedOperations.includes(input.operation)) {
      return needsManual(
        `操作 ${input.operation} 与目标（${target.targetKind}@r${target.revision}/status=${target.status}/prev=${target.previousStatus ?? '-'}）不匹配（允许：${target.allowedOperations.join('/')}）`,
      )
    }
    if (Math.abs(occurredAt - target.occurredBusinessAt) > skewPolicy.value) {
      return needsManual(
        `证据时间与业务记录时间偏差 ${Math.abs(occurredAt - target.occurredBusinessAt)}ms 超过允许 ${skewPolicy.value}ms`,
      )
    }
    // 8) 调用方必须为目标设备 approver
    const identityService = input.identity ?? new IdentityRepository()
    const decision = await identityService.authorize(db, {
      actor: input.actor,
      action: 'audit.backfill',
      equipmentId: target.equipmentId,
      at: snapshot.authenticatedAt,
    })
    if (!decision.ok) return needsManual(`调用方无补记授权（${decision.issues.map((issue) => issue.code).join(',')}）`)
    // 9) 历史主体只能来自业务记录
    const historicalSubject = target.historicalSubject
    if (!historicalSubject) {
      return needsManual(
        input.operation === 'business.fact.confirm' || input.operation === 'business.fact.reject'
          ? `链上缺少${input.operation === 'business.fact.confirm' ? '确认人' : '拒绝操作人'}（confirmed_by 为空），不得用录入人兜底`
          : '无法从业务记录推导历史主体（禁止虚构）',
      )
    }

    // 10) 业务操作身份唯一性（不含 sourceRef）
    const operationIdentity = createHash('sha256')
      .update(`${target.targetKind}\u0000${target.targetId}\u0000r${target.revision}\u0000${input.operation}`)
      .digest('hex')
    const auditId = `${BACKFILL_AUDIT_PREFIX}${operationIdentity.slice(0, 32)}`

    try {
      const outcome = await db.transaction(async (tx) => {
        // R03-2：先锁业务目标行（PG `FOR UPDATE`；SQLite 由 BEGIN IMMEDIATE 串行化写入），
        // 使"检查是否已有等价成功审计"与"写入补记"在同一串行化区间内完成。
        if (tx.dialect === 'postgres') {
          if (target.targetKind === AUDIT_TARGET_KIND.businessFact) {
            await tx.get('SELECT fact_id FROM business_fact WHERE fact_id = ? FOR UPDATE', [target.targetId])
          } else {
            await tx.get('SELECT evaluation_id FROM metric_evaluation WHERE evaluation_id = ? FOR UPDATE', [target.targetId])
          }
        }
        // 同一业务操作身份（targetKind + targetId + revision + operation）已有的**任意**成功审计
        const version = `r${target.revision}`
        const existingAudits = await tx.all<{ audit_id: string }>(
          `SELECT audit_id FROM config_audit
            WHERE target_kind = ? AND target_id = ? AND to_version = ? AND operation = ? AND result = 'success'
            ORDER BY audit_id ASC`,
          [target.targetKind, target.targetId, version, input.operation],
        )
        const normalize = (raw: string): string => raw.trim()
        const normal = existingAudits.find((row) => !normalize(row.audit_id).startsWith(BACKFILL_AUDIT_PREFIX))
        if (normal) {
          return { inserted: false, alreadyRecorded: true, existingAuditId: normal.audit_id }
        }
        const backfilled = existingAudits.find((row) => normalize(row.audit_id).startsWith(BACKFILL_AUDIT_PREFIX))
        if (backfilled) {
          return { inserted: false, alreadyRecorded: false, existingAuditId: backfilled.audit_id }
        }
        // 幂等主键兜底（并发同名补记）
        const existing = await tx.get<{ audit_id: string }>('SELECT audit_id FROM config_audit WHERE audit_id = ?', [auditId])
        if (existing) return { inserted: false, alreadyRecorded: false, existingAuditId: existing.audit_id }
        const result = await tx.run(
          `INSERT INTO config_audit (
             audit_id, at_ms, operation, target_kind, target_id, from_version, to_version,
             actor, result, error_code, detail, request_id, trace_id, scope_equipment_id)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT (audit_id) DO NOTHING`,
          [
            auditId,
            occurredAt,
            input.operation,
            target.targetKind,
            target.targetId,
            target.revision > 1 ? `r${target.revision - 1}` : null,
            `r${target.revision}`,
            historicalSubject,
            'success',
            null,
            JSON.stringify(
              sanitizeAuditDetail({
                backfilled: true,
                evidenceRef,
                evidenceSourceKind: trusted.sourceKind,
                backfilledBy: snapshot.subject,
                operationIdentity: operationIdentity.slice(0, 32),
                auditKind: 'SUCCESS_WRITE',
              }),
            ),
            input.requestId ?? null,
            input.traceId ?? null,
            target.equipmentId,
          ],
        )
        return { inserted: result.changes > 0, alreadyRecorded: false, existingAuditId: auditId }
      })
      if (!outcome.inserted) {
        if (outcome.alreadyRecorded) {
          return {
            status: 'ALREADY_RECORDED',
            auditId: outcome.existingAuditId ?? null,
            reason: '同一业务操作已有实时成功审计（无需补记，未新增行）',
          }
        }
        return {
          status: 'ALREADY_BACKFILLED',
          auditId: outcome.existingAuditId ?? auditId,
          reason: '同一业务操作已被补记（按 target/version/operation 唯一，未新增行）',
        }
      }
      return { status: 'BACKFILLED', auditId, reason: null }
    } catch (err) {
      inc(METRIC.businessAuditFailed, 1, { kind: 'backfill' })
      log().warn('business.audit.backfill_failed', `补记写入失败：${redactAuditText(input.operation)}`, {
        component: 'business.audit',
        event: 'business.audit.backfill_failed',
        operation: redactAuditText(input.operation),
        targetKind: input.targetKind,
        targetId: redactAuditText(input.targetId),
        traceId: input.traceId ?? currentContext().traceId ?? undefined,
        cause: redactAuditText((err as Error)?.message ?? err),
      })
      return needsManual(`补记写入失败：${redactAuditText((err as Error)?.message ?? err)}`)
    }
  }

  /**
   * 解析补记目标并给出**由数据库真值推导**的允许操作集合（R02-4）。
   *  - 事实：`submit` 仅 r1；`revise` 仅 r>1；`confirm`/`reject` 仅当 r>1 且
   *    当前状态分别为 CONFIRMED/REJECTED **且前驱为 DRAFT**（不凭当前状态推定历史确认）。
   */
  private async resolveBackfillTarget(
    db: SqlDatabase,
    targetKind: string,
    targetId: string,
    inputOperation: string,
  ): Promise<
    | {
        ok: true
        targetKind: string
        targetId: string
        revision: number
        status: string
        previousStatus: string | null
        equipmentId: string
        occurredBusinessAt: number
        allowedOperations: string[]
        historicalSubject: string | null
      }
    | { ok: false; reason: string }
  > {
    if (targetKind === AUDIT_TARGET_KIND.businessFact) {
      const row = await db.get<{
        fact_id: string
        root_fact_id: string
        revision: number
        equipment_id: string
        applied_at_ms: number
        recorded_by: string
        confirmed_by: string | null
        status: string
      }>(
        'SELECT fact_id, root_fact_id, revision, equipment_id, applied_at_ms, recorded_by, confirmed_by, status FROM business_fact WHERE fact_id = ?',
        [targetId],
      )
      if (!row) return { ok: false, reason: `目标事实 ${targetId} 不存在（禁止对不存在对象补记）` }
      const revision = Number(row.revision)
      const previous = revision > 1
        ? await db.get<{ status: string }>(
            'SELECT status FROM business_fact WHERE root_fact_id = ? AND revision = ?',
            [row.root_fact_id, revision - 1],
          )
        : undefined
      const previousStatus = previous?.status ?? null
      const allowed: string[] = []
      if (revision === 1) {
        if (row.status === 'DRAFT') allowed.push('business.fact.submit')
        else allowed.push('business.fact.submit') // 首次写入的审计对应 submit（无论后续状态）
      } else {
        allowed.push('business.fact.revise')
        if (row.status === 'CONFIRMED' && previousStatus === 'DRAFT') allowed.push('business.fact.confirm')
        if (row.status === 'REJECTED' && previousStatus === 'DRAFT') allowed.push('business.fact.reject')
      }
      // R03-1：历史主体按**实际补记的 operation** 选择，不用 recorded_by 兜底
      const historicalSubject =
        inputOperation === 'business.fact.confirm' || inputOperation === 'business.fact.reject'
          ? row.confirmed_by
          : row.recorded_by
      return {
        ok: true,
        targetKind,
        targetId: row.fact_id,
        revision,
        status: row.status,
        previousStatus,
        equipmentId: row.equipment_id,
        occurredBusinessAt: Number(row.applied_at_ms),
        allowedOperations: allowed,
        historicalSubject: historicalSubject || null,
      }
    }
    if (targetKind === AUDIT_TARGET_KIND.metricEvaluation) {
      const row = await db.get<{ evaluation_id: string; revision: number; equipment_id: string; created_at_ms: number; recorded_by: string; basis_mode: string }>(
        'SELECT evaluation_id, revision, equipment_id, created_at_ms, recorded_by, basis_mode FROM metric_evaluation WHERE evaluation_id = ?',
        [targetId],
      )
      if (!row) return { ok: false, reason: `目标评价 ${targetId} 不存在（禁止对不存在对象补记）` }
      const allowed = row.basis_mode === 'CURRENT'
        ? ['business.metric.re_evaluate']
        : ['business.metric.persist']
      return {
        ok: true,
        targetKind,
        targetId: row.evaluation_id,
        revision: Number(row.revision),
        status: row.basis_mode,
        previousStatus: null,
        equipmentId: row.equipment_id,
        occurredBusinessAt: Number(row.created_at_ms),
        allowedOperations: allowed,
        historicalSubject: row.recorded_by || null,
      }
    }
    return { ok: false, reason: `targetKind ${targetKind} 不在可补记范围（仅业务事实/评价）` }
  }
}
