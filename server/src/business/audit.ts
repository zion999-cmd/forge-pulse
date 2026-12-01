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

export class BusinessAuditService {
  private readonly clock: () => number
  private readonly idFactory: () => string

  constructor(options: { now?: () => number; newId?: () => string } = {}) {
    this.clock = options.now ?? (() => Date.now())
    this.idFactory = options.newId ?? (() => `aud-${randomBytes(8).toString('hex')}`)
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
    complete: boolean
    hasMore: boolean
    scanned: { business: number; audit: number; truncated: boolean }
    gaps: {
      targetKind: string
      targetId: string
      version: string | null
      issue: 'MISSING_AUDIT' | 'ORPHAN_AUDIT' | 'DUPLICATE_AUDIT' | 'VERSION_MISMATCH'
      evidence: Record<string, unknown>
    }[]
  }> {
    const limit = Math.max(1, Math.min(input.limit ?? 500, 2000))
    const gaps: {
      targetKind: string
      targetId: string
      version: string | null
      issue: 'MISSING_AUDIT' | 'ORPHAN_AUDIT' | 'DUPLICATE_AUDIT' | 'VERSION_MISMATCH'
      evidence: Record<string, unknown>
    }[] = []
    let truncated = false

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
          evidence: { targetId: target.targetId, revision: target.revision, auditIds: hits.map((hit) => hit.auditId) },
        })
      }
    }

    // ---- 3b) 版本错配：审计声明的 to_version 不存在对应业务 revision ----
    const validKeys = new Set(targets.map((target) => `${target.targetKind}\u0000${target.targetId}\u0000r${target.revision}`))
    for (const [key, hits] of successByKey) {
      if (validKeys.has(key)) continue
      const [targetKind, targetId, version] = key.split('\u0000')
      gaps.push({
        targetKind,
        targetId,
        version,
        issue: 'VERSION_MISMATCH',
        evidence: {
          targetId,
          declaredVersion: version,
          existingVersions: targets
            .filter((target) => target.targetKind === targetKind && target.targetId === targetId)
            .map((target) => `r${target.revision}`),
          auditIds: hits.map((hit) => hit.auditId),
          reason: '审计声明的版本在业务记录中不存在（版本错配）',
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
          evidence: { targetId, auditIds: countable.map((entry) => entry.auditId) },
        })
      }
    }

    const complete = !truncated
    return {
      ok: gaps.length === 0 && complete,
      complete,
      hasMore: truncated,
      scanned: { business: targets.length, audit: audits.length, truncated },
      gaps,
    }
  }

  /**
   * 审计补记（B4-R01 第 2 条：可信证据核验）。
   *
   * **形式齐备 ≠ 证据已验证**。补记前必须在服务端核验：
   *  1. 目标业务对象**真实存在**（`business_fact` / `metric_evaluation`），且能读出真实
   *     `revision / equipmentId / 时间 / 主体字段`；
   *  2. `expectedVersion` 必须等于目标真实版本（`r<revision>`），否则 `VERSION_MISMATCH`；
   *  3. `operation` 必须符合审计契约（与目标类型/版本/状态一致）；
   *  4. `occurredAt` 必须是有限整数，且与业务记录时间一致（|Δt| ≤ `maxClockSkewMs`）；
   *  5. 历史主体必须由业务记录**推导**（`recordedBy`/`confirmedBy`），调用方不得自报
   *     历史 actor；调用方自身必须是**已授权的 approver**（`audit.backfill`），且授权按
   *     目标设备判定；
   *  6. 幂等：`auditId` 由（目标, 版本, 证据引用）确定性派生，重复调用返回
   *     `ALREADY_BACKFILLED` 且不产生第二行；
   *  7. 补记行恒带 `detail.backfilled=true`，**绝不**伪装成实时成功审计。
   *
   * 任一核验失败 → `NEEDS_MANUAL` 且 **零写入**；本方法**从不**创建/修改业务事实或评价。
   */
  async backfillAudit(
    db: SqlDatabase,
    input: {
      targetKind: string
      targetId: string
      expectedVersion: string
      operation: string
      /** 发起补记的已认证主体（必须是目标设备上的 approver） */
      actor: AuthenticatedActor
      evidence: {
        sourceRef: string | null
        occurredAt: number | null
        sourceKind?: 'BACKUP_EXPORT' | 'LOG_EXCERPT' | 'MANUAL_ATTESTATION'
        note?: string
      }
      /** 证据时间与业务记录时间的最大允许偏差（默认 5 分钟） */
      maxClockSkewMs?: number
      requestId?: string | null
      traceId?: string | null
      /** 依赖注入（测试用；生产由组合根提供真实 identity 服务） */
      identity?: IdentityRepository
    },
  ): Promise<{
    status: 'BACKFILLED' | 'ALREADY_BACKFILLED' | 'NEEDS_MANUAL'
    auditId: string | null
    reason: string | null
  }> {
    const needsManual = (reason: string) => ({ status: 'NEEDS_MANUAL' as const, auditId: null, reason })
    const snapshot = actorSnapshotOf(input.actor)
    if (!snapshot) return needsManual('调用方 actor 未由 authenticate() 签发（禁止伪造）')

    const { sourceRef, occurredAt } = input.evidence
    if (!sourceRef || sourceRef.trim().length === 0) return needsManual('缺少证据引用 sourceRef')
    if (occurredAt === null || !Number.isFinite(occurredAt) || !Number.isInteger(occurredAt) || occurredAt <= 0) {
      return needsManual('occurredAt 非法（必须是有限正整数毫秒时间戳）')
    }

    // ---- 1) 目标业务对象必须真实存在 ----
    interface TargetView {
      targetKind: string
      targetId: string
      revision: number
      equipmentId: string
      occurredBusinessAt: number
      allowedOperations: string[]
      historicalSubjects: string[]
    }
    let target: TargetView | null = null
    if (input.targetKind === AUDIT_TARGET_KIND.businessFact) {
      const row = await db.get<{
        fact_id: string
        revision: number
        equipment_id: string
        applied_at_ms: number
        recorded_by: string
        confirmed_by: string | null
        status: string
      }>(
        'SELECT fact_id, revision, equipment_id, applied_at_ms, recorded_by, confirmed_by, status FROM business_fact WHERE fact_id = ?',
        [input.targetId],
      )
      if (!row) return needsManual(`目标事实 ${input.targetId} 不存在（禁止对不存在对象补记）`)
      const revision = Number(row.revision)
      const allowed = ['business.fact.submit']
      if (revision > 1) allowed.push('business.fact.revise')
      if (row.status === 'CONFIRMED' && row.confirmed_by) allowed.push('business.fact.confirm')
      target = {
        targetKind: input.targetKind,
        targetId: row.fact_id,
        revision,
        equipmentId: row.equipment_id,
        occurredBusinessAt: Number(row.applied_at_ms),
        allowedOperations: allowed,
        historicalSubjects: [row.recorded_by, ...(row.confirmed_by ? [row.confirmed_by] : [])],
      }
    } else if (input.targetKind === AUDIT_TARGET_KIND.metricEvaluation) {
      const row = await db.get<{ evaluation_id: string; revision: number; equipment_id: string; created_at_ms: number; recorded_by: string }>(
        'SELECT evaluation_id, revision, equipment_id, created_at_ms, recorded_by FROM metric_evaluation WHERE evaluation_id = ?',
        [input.targetId],
      )
      if (!row) return needsManual(`目标评价 ${input.targetId} 不存在（禁止对不存在对象补记）`)
      target = {
        targetKind: input.targetKind,
        targetId: row.evaluation_id,
        revision: Number(row.revision),
        equipmentId: row.equipment_id,
        occurredBusinessAt: Number(row.created_at_ms),
        allowedOperations: ['business.metric.re_evaluate', 'business.metric.persist'],
        historicalSubjects: [row.recorded_by],
      }
    } else {
      return needsManual(`targetKind ${input.targetKind} 不在可补记范围（仅业务事实/评价）`)
    }

    // ---- 2) 版本必须与真实版本一致 ----
    const expectedVersion = `r${target.revision}`
    if (input.expectedVersion !== expectedVersion) {
      return needsManual(`版本错配：目标真实版本为 ${expectedVersion}，声明 ${input.expectedVersion}（VERSION_MISMATCH）`)
    }
    // ---- 3) 操作必须符合审计契约 ----
    if (!target.allowedOperations.includes(input.operation)) {
      return needsManual(`操作 ${input.operation} 与目标（${target.targetKind}@${expectedVersion}）不匹配（允许：${target.allowedOperations.join('/')}）`)
    }
    // ---- 4) 时间必须与业务记录一致 ----
    const skew = input.maxClockSkewMs ?? 300_000
    if (Math.abs(occurredAt - target.occurredBusinessAt) > skew) {
      return needsManual(
        `occurredAt 与业务记录时间偏差 ${Math.abs(occurredAt - target.occurredBusinessAt)}ms 超过允许 ${skew}ms（拒绝虚构操作时间）`,
      )
    }
    // ---- 5) 调用方必须是目标设备上已授权的 approver ----
    const identityService = input.identity ?? new IdentityRepository()
    const decision = await identityService.authorize(db, {
      actor: input.actor,
      action: 'audit.backfill',
      equipmentId: target.equipmentId,
      at: snapshot.authenticatedAt,
    })
    if (!decision.ok) {
      return needsManual(`调用方无补记授权（${decision.issues.map((issue) => issue.code).join(',')}）`)
    }
    // 历史主体只能来自业务记录（不虚构历史认证主体）
    const historicalSubject = target.historicalSubjects.filter((subject) => subject.length > 0)[0] ?? null
    if (!historicalSubject) return needsManual('无法从业务记录推导历史主体（禁止虚构）')

    // ---- 6) 幂等：确定性 auditId ----
    const evidenceFingerprint = createHash('sha256')
      .update(`${target.targetKind}\u0000${target.targetId}\u0000${expectedVersion}\u0000${input.operation}\u0000${sourceRef}`)
      .digest('hex')
    const auditId = `aud-backfill-${evidenceFingerprint.slice(0, 32)}`
    const existing = await db.get<{ audit_id: string }>('SELECT audit_id FROM config_audit WHERE audit_id = ?', [auditId])
    if (existing) return { status: 'ALREADY_BACKFILLED', auditId, reason: '同一目标/版本/证据已补记（幂等，未新增行）' }

    try {
      await db.transaction((tx) =>
        tx.run(
          `INSERT INTO config_audit (
             audit_id, at_ms, operation, target_kind, target_id, from_version, to_version,
             actor, result, error_code, detail, request_id, trace_id, scope_equipment_id)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [
            auditId,
            occurredAt,
            input.operation,
            target.targetKind,
            target.targetId,
            null,
            expectedVersion,
            historicalSubject,
            'success',
            null,
            JSON.stringify(
              sanitizeAuditDetail({
                backfilled: true,
                evidenceRef: sourceRef,
                evidenceSourceKind: input.evidence.sourceKind ?? null,
                backfilledBy: snapshot.subject,
                note: input.evidence.note ?? null,
                auditKind: 'SUCCESS_WRITE',
              }),
            ),
            input.requestId ?? null,
            input.traceId ?? null,
            target.equipmentId,
          ],
        ),
      )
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
}
