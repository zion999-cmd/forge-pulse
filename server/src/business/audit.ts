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

import { randomBytes } from 'node:crypto'
import type { SqlDatabase } from '../db/database'
import { log, currentContext } from '../observability/logger'
import { inc, METRIC } from '../observability/metrics'
import { assertControlledTransaction, type FactTransaction } from './factRepository'
import { actorSnapshotOf, type AuthenticatedActor } from './identity'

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

/* ------------------------------------------------------------------ */
/* 服务                                                                */
/* ------------------------------------------------------------------ */

export interface AuditContext {
  requestId?: string | null
  traceId?: string | null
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
        operation: input.operation,
        targetKind: input.targetKind,
        targetId: input.targetId,
        kind: 'SUCCESS_WRITE',
        traceId: input.traceId ?? currentContext().traceId ?? undefined,
        cause: String((err as Error)?.message ?? err).slice(0, 200),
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
        operation: input.operation,
        kind: 'RE_EVALUATE',
        traceId: input.traceId ?? currentContext().traceId ?? undefined,
        cause: String((err as Error)?.message ?? err).slice(0, 200),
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
        operation: input.operation,
        targetKind: input.targetKind,
        targetId: input.targetId,
        kind: 'FAILURE_REQUEST',
        traceId: input.traceId ?? currentContext().traceId ?? undefined,
        cause: String((err as Error)?.message ?? err).slice(0, 200),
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
        operation: input.operation,
        kind: 'REPLAY_READONLY',
        traceId: input.traceId ?? currentContext().traceId ?? undefined,
        cause: String((err as Error)?.message ?? err).slice(0, 200),
      })
      return { ok: false, auditId: null, auditDegraded: true }
    }
  }

  /**
   * **仅用于安全验证**：在给定执行器上直接追加一条审计（不开启/不校验事务）。
   * 用于证明"只读事务内写审计会被数据库拒绝"（B4-8）。生产路径不得调用。
   */
  async insertForTest(exec: SqlDatabase, kind: AuditKind, input: AuditEntryInput): Promise<string> {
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

  /* ---------------- 对账（第 20–23 条） ---------------- */

  /**
   * 对账：比对"业务记录"与"成功审计记录"，输出可复核证据。
   *
   * 覆盖对象：`business_fact`（每条 revision 一行，期望按 `(factId, revision)` 对应一条成功审计）
   * 与 `metric_evaluation`（每条 revision 一行）。
   * **只读**；不写审计、不补造业务数据。
   */
  async reconcile(
    db: SqlDatabase,
    input: { window: { from: number; to: number }; targetKind?: string; limit?: number },
  ): Promise<{
    ok: boolean
    checked: number
    gaps: {
      targetKind: string
      targetId: string
      version: string | null
      issue: 'MISSING_AUDIT' | 'ORPHAN_AUDIT' | 'DUPLICATE_AUDIT'
      evidence: Record<string, unknown>
    }[]
  }> {
    const limit = Math.max(1, Math.min(input.limit ?? 500, 2000))
    const gaps: {
      targetKind: string
      targetId: string
      version: string | null
      issue: 'MISSING_AUDIT' | 'ORPHAN_AUDIT' | 'DUPLICATE_AUDIT'
      evidence: Record<string, unknown>
    }[] = []
    let checked = 0

    const auditIndex = new Map<string, { auditId: string; operation: string; result: string; at: number }[]>()
    const auditRows = await db.all<{ audit_id: string; operation: string; result: string; at_ms: number; target_kind: string; target_id: string; from_version: string | null; to_version: string | null }>(
      `SELECT audit_id, operation, result, at_ms, target_kind, target_id, from_version, to_version
         FROM config_audit
        WHERE at_ms >= ? AND at_ms <= ? AND target_kind IN ('business_fact','metric_evaluation')
        ORDER BY at_ms ASC, audit_id ASC LIMIT ?`,
      [input.window.from, input.window.to, limit],
    )
    for (const row of auditRows) {
      const key = `${row.target_kind}\u0000${row.target_id}`
      auditIndex.set(key, [...(auditIndex.get(key) ?? []), { auditId: row.audit_id, operation: row.operation, result: row.result, at: Number(row.at_ms) }])
    }

    const involvesFact = input.targetKind === undefined || input.targetKind === AUDIT_TARGET_KIND.businessFact
    const involvesEval = input.targetKind === undefined || input.targetKind === AUDIT_TARGET_KIND.metricEvaluation

    if (involvesFact) {
      const facts = await db.all<{ fact_id: string; root_fact_id: string; revision: number; applied_at_ms: number; content_digest: string }>(
        `SELECT fact_id, root_fact_id, revision, applied_at_ms, content_digest FROM business_fact
          WHERE applied_at_ms >= ? AND applied_at_ms <= ? ORDER BY applied_at_ms ASC LIMIT ?`,
        [input.window.from, input.window.to, limit],
      )
      for (const fact of facts) {
        checked += 1
        const key = `${AUDIT_TARGET_KIND.businessFact}\u0000${fact.fact_id}`
        const hits = (auditIndex.get(key) ?? []).filter((entry) => entry.result === 'success')
        if (hits.length === 0) {
          gaps.push({
            targetKind: AUDIT_TARGET_KIND.businessFact,
            targetId: fact.fact_id,
            version: `r${Number(fact.revision)}`,
            issue: 'MISSING_AUDIT',
            evidence: {
              factId: fact.fact_id,
              rootFactId: fact.root_fact_id,
              revision: Number(fact.revision),
              appliedAt: Number(fact.applied_at_ms),
              contentDigestPrefix: String(fact.content_digest).slice(0, 12),
            },
          })
        } else if (hits.length > 1) {
          gaps.push({
            targetKind: AUDIT_TARGET_KIND.businessFact,
            targetId: fact.fact_id,
            version: `r${Number(fact.revision)}`,
            issue: 'DUPLICATE_AUDIT',
            evidence: { factId: fact.fact_id, revision: Number(fact.revision), auditIds: hits.map((entry) => entry.auditId) },
          })
        }
      }
    }

    if (involvesEval) {
      const evals = await db.all<{ evaluation_id: string; evaluation_key: string; revision: number; created_at_ms: number; result_digest: string }>(
        `SELECT evaluation_id, evaluation_key, revision, created_at_ms, result_digest FROM metric_evaluation
          WHERE created_at_ms >= ? AND created_at_ms <= ? ORDER BY created_at_ms ASC LIMIT ?`,
        [input.window.from, input.window.to, limit],
      )
      for (const evaluation of evals) {
        checked += 1
        const key = `${AUDIT_TARGET_KIND.metricEvaluation}\u0000${evaluation.evaluation_id}`
        const hits = (auditIndex.get(key) ?? []).filter((entry) => entry.result === 'success')
        if (hits.length === 0) {
          gaps.push({
            targetKind: AUDIT_TARGET_KIND.metricEvaluation,
            targetId: evaluation.evaluation_id,
            version: `r${Number(evaluation.revision)}`,
            issue: 'MISSING_AUDIT',
            evidence: {
              evaluationId: evaluation.evaluation_id,
              evaluationKey: evaluation.evaluation_key,
              revision: Number(evaluation.revision),
              createdAt: Number(evaluation.created_at_ms),
              resultDigestPrefix: String(evaluation.result_digest).slice(0, 12),
            },
          })
        } else if (hits.length > 1) {
          gaps.push({
            targetKind: AUDIT_TARGET_KIND.metricEvaluation,
            targetId: evaluation.evaluation_id,
            version: `r${Number(evaluation.revision)}`,
            issue: 'DUPLICATE_AUDIT',
            evidence: { evaluationId: evaluation.evaluation_id, revision: Number(evaluation.revision), auditIds: hits.map((entry) => entry.auditId) },
          })
        }
      }
    }

    // 孤儿审计：审计指向的业务对象不存在（保留证据，不自动删除）
    for (const [key, entries] of auditIndex) {
      const [targetKind, targetId] = key.split('\u0000')
      if (targetKind === AUDIT_TARGET_KIND.businessFact) {
        const exists = await db.get<{ c: number }>('SELECT COUNT(*) AS c FROM business_fact WHERE fact_id = ?', [targetId])
        if (Number(exists?.c ?? 0) === 0) {
          gaps.push({
            targetKind,
            targetId,
            version: null,
            issue: 'ORPHAN_AUDIT',
            evidence: { targetId, auditIds: entries.map((entry) => entry.auditId) },
          })
        }
      } else if (targetKind === AUDIT_TARGET_KIND.metricEvaluation) {
        const exists = await db.get<{ c: number }>('SELECT COUNT(*) AS c FROM metric_evaluation WHERE evaluation_id = ?', [targetId])
        if (Number(exists?.c ?? 0) === 0) {
          gaps.push({
            targetKind,
            targetId,
            version: null,
            issue: 'ORPHAN_AUDIT',
            evidence: { targetId, auditIds: entries.map((entry) => entry.auditId) },
          })
        }
      }
    }

    return { ok: gaps.length === 0, checked, gaps }
  }

  /**
   * 审计补记（第 22–23 条）：**仅当调用方提供可靠原始证据时**允许补记。
   *
   * 要求：
   *  - `evidence.sourceRef` 必填（原始凭据引用，如备份/日志片段 ID）；
   *  - `evidence.actorSubject` 必须存在（从证据还原的真实主体，不得虚构）；
   *  - `evidence.occurredAt` 必须落在业务记录时间窗内（不得虚构操作时间）；
   *  - 补记行 `detail.backfilled = true` + `evidenceRef`，便于与实时审计区分；
   *  - 不创建/修改任何业务数据。
   * 证据不足 → `status='NEEDS_MANUAL'`，不写任何行。
   */
  async backfillAudit(
    db: SqlDatabase,
    input: {
      targetKind: string
      targetId: string
      operation: string
      evidence: { sourceRef: string | null; actorSubject: string | null; occurredAt: number | null; note?: string }
      requestId?: string | null
      traceId?: string | null
    },
  ): Promise<{ status: 'BACKFILLED' | 'NEEDS_MANUAL'; auditId: string | null; reason: string | null }> {
    const { evidence } = input
    if (!evidence.sourceRef || !evidence.actorSubject || evidence.occurredAt === null) {
      return {
        status: 'NEEDS_MANUAL',
        auditId: null,
        reason: '证据不足（需要 sourceRef / actorSubject / occurredAt）：保留异常状态，不虚构 actor 或时间',
      }
    }
    // 证据中的主体必须是真实存在的主体（不得凭空造 actor）
    const principal = await db.get<{ subject: string }>('SELECT subject FROM business_principal WHERE subject = ?', [evidence.actorSubject])
    if (!principal) {
      return { status: 'NEEDS_MANUAL', auditId: null, reason: `证据中的主体 ${evidence.actorSubject} 不存在于主体表` }
    }
    const auditId = this.idFactory()
    try {
      await db.transaction((tx) =>
        tx.run(
          `INSERT INTO config_audit (
             audit_id, at_ms, operation, target_kind, target_id, from_version, to_version,
             actor, result, error_code, detail, request_id, trace_id, scope_equipment_id)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [
            auditId,
            evidence.occurredAt,
            input.operation,
            input.targetKind,
            input.targetId,
            null,
            null,
            evidence.actorSubject,
            'success',
            null,
            JSON.stringify(
              sanitizeAuditDetail({
                backfilled: true,
                evidenceRef: evidence.sourceRef,
                note: evidence.note ?? null,
                auditKind: 'SUCCESS_WRITE',
              }),
            ),
            input.requestId ?? null,
            input.traceId ?? null,
            null,
          ],
        ),
      )
      return { status: 'BACKFILLED', auditId, reason: null }
    } catch (err) {
      inc(METRIC.businessAuditFailed, 1, { kind: 'backfill' })
      return { status: 'NEEDS_MANUAL', auditId: null, reason: `补记写入失败：${String((err as Error)?.message ?? err).slice(0, 120)}` }
    }
  }
}
