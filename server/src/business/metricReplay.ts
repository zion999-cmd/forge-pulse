/**
 * P010 W5-C · OEE Replay（ORIGINAL 原始重放 / CURRENT 当前重评）
 *
 * 设计依据：`docs/architecture/p010-business-service.md`
 *  - §2.5a 评价身份（`replay_input_json` 按**受检集合**恢复，W5-27…W5-29）
 *  - §4.6 审计 `business.metric.replay` / `business.metric.replay_integrity_failed` / `business.metric.re_evaluate`
 *  - §5.3 事务拓扑：R-C1 计算在**只读事务**内、审计在**计算之后**的独立写入事务；
 *    R-C2 新 revision 与成功审计**同一事务**
 *
 * 硬约束：
 *  - **不修改冻结 OEE 公式**：重放同样调用 W4 `evaluateOee()`；
 *  - ORIGINAL **只读**：不写 `metric_evaluation` / 证据 / 事实；审计失败不影响计算结果（`auditDegraded`）；
 *  - ORIGINAL 不得用当前数据冒充历史数据：任何一项无法按原样恢复 → `IRRECOVERABLE`（不改写历史）；
 *  - CURRENT 经既有事务机制**追加 revision**（`basis_mode='CURRENT'`），历史行不变；
 *  - 冲突事实（`conflict_evidence`）必须参与恢复，否则 readiness 会漂移（W5-33）。
 */

import type { SqlDatabase } from '../db/database'
import {
  BusinessFactRepository,
  createNodeDigestProvider,
  type FactTransaction,
} from './factRepository'
import { IdentityRepository, type AuthenticatedActor, type TestGateRuntimeConfig } from './identity'
import { BusinessAuditService } from './audit'
import { canonicalStringify } from '../../../src/models/process/canonical'
import {
  evaluateOee,
  OEE_FORMULA,
  type BusinessFactEnvelope,
  type DigestProvider,
  type MetricKey,
  type OeePolicies,
  type ShiftOccurrence,
  type TimeGap,
} from '../../../src/models/operations'
import {
  approvalPolicyContentDigest,
  conflictPolicyContentDigest,
  type ApprovalPolicyRow,
  type PolicyRow,
} from './evaluationInputs'
import {
  EVALUATION_IDENTITY_VERSION,
  MetricEvaluationService,
  METRIC_PERSIST_OPERATION,
  type MetricEvaluationDto,
  type MetricEvaluationErrorCode,
  type MetricEvaluationIssue,
} from './metricEvaluation'

/* ------------------------------------------------------------------ */
/* 常量与类型                                                          */
/* ------------------------------------------------------------------ */

/** Replay 输入契约版本（写入时固化） */
export const REPLAY_INPUT_VERSION = 'replay-input@1'
/** 审计操作（§4.6） */
export const METRIC_REPLAY_OPERATION = 'business.metric.replay'
export const METRIC_REPLAY_INTEGRITY_OPERATION = 'business.metric.replay_integrity_failed'
export const METRIC_RE_EVALUATE_OPERATION = 'business.metric.re_evaluate'

export type ReplayVerdict = 'REPRODUCED' | 'DIVERGED' | 'IRRECOVERABLE'

export type ReplayErrorCode =
  | 'METRIC_AUTH_FAILED'
  | 'METRIC_EVALUATION_NOT_FOUND'
  | 'METRIC_REPLAY_INPUT_UNAVAILABLE'
  | 'METRIC_REPLAY_VERSION_INCOMPATIBLE'
  | 'METRIC_COMPARE_MISMATCH'
  | 'METRIC_NOT_COMPUTABLE'
  | 'METRIC_IDENTITY_RESULT_MISMATCH'
  | 'BUSINESS_AUDIT_FAILED'

export interface ReplayMetricDiff {
  metricKey: MetricKey
  expected: { value: number | null; readiness: string; resultDigest: string }
  actual: { value: number | null; readiness: string; resultDigest: string } | null
  equal: boolean
}

export interface ReplayResult {
  ok: boolean
  code: ReplayErrorCode | null
  /** REPRODUCED / DIVERGED / IRRECOVERABLE（不可恢复时也给出原因与缺失项） */
  verdict: ReplayVerdict
  issues: readonly MetricEvaluationIssue[]
  evaluationId: string | null
  equipmentId: string | null
  metricKey: MetricKey | null
  revision: number | null
  /** 原始评价时刻（重放使用该时刻，**不读取当前时间**） */
  evaluationAt: number | null
  differing: readonly ReplayMetricDiff[]
  /** 逐指标结果对比（可解释的差异，供 Dashboard / Copilot 使用） */
  metrics: readonly ReplayMetricDiff[]
  /** 不可恢复时的缺失/不符项 */
  unrecoverable: readonly { kind: string; ref: string; reason: string }[]
  /** 恢复出的受检集合规模（证明冲突证据未丢失） */
  restored: { consulted: number; adopted: number; excluded: number; conflict_evidence: number } | null
  audit: { operation: string; auditId: string | null; auditDegraded: boolean }
}

export interface CurrentReEvaluationResult {
  ok: boolean
  code: MetricEvaluationErrorCode | null
  issues: readonly MetricEvaluationIssue[]
  equipmentId: string
  window: { from: number; to: number }
  /** 历史（原始）评价的 revision 与结果，用于区分"当前重评"与"原始复核" */
  previous: { revision: number; metrics: readonly { metricKey: MetricKey; value: number | null; readiness: string; resultDigest: string }[] } | null
  persisted: readonly MetricEvaluationDto[]
  idempotentReplay: boolean
  basisMode: 'CURRENT'
  audit: { operation: string; auditId: string | null; auditDegraded: boolean }
}

/* ------------------------------------------------------------------ */
/* 内部：契约与摘要                                                    */
/* ------------------------------------------------------------------ */

interface ReplayFactRef {
  factId: string
  revision: number
  contentDigest: string
  kind: string
  status: string
  roles: string[]
}

interface ReplayInput {
  replayInputVersion: string
  equipmentId: string
  window: { from: number; to: number }
  evaluationAt: number
  statisticalBasis: string
  contextRef: string | null
  gaps: { from: number; to: number | null }[]
  occurrences: ShiftOccurrence[]
  policies: OeePolicies
  estimationPolicy: null
  evaluatedFacts: ReplayFactRef[]
  evaluatedFactSetDigest: string
  rolePartitionDigest: string
  formula: { definitionVersion: string; snapshotVersion: string }
  identity: string
  resultDigests: Record<string, string>
  snapshotDigest: string
}

function sha(digest: DigestProvider, value: unknown): string {
  return digest.sha256Hex(new TextEncoder().encode(canonicalStringify(value)))
}

function parseJson<T>(raw: unknown): T | null {
  if (raw === null || raw === undefined) return null
  if (typeof raw === 'object') return raw as T
  try {
    return JSON.parse(String(raw)) as T
  } catch {
    return null
  }
}

/* ------------------------------------------------------------------ */
/* 服务                                                                */
/* ------------------------------------------------------------------ */

export interface MetricReplayDeps {
  facts?: BusinessFactRepository
  identity?: IdentityRepository
  audit?: BusinessAuditService
  metrics?: MetricEvaluationService
  digest?: DigestProvider
}

interface EvaluationRow {
  evaluation_key: string
  revision: number
  evaluation_id: string
  metric_key: string
  equipment_id: string
  window_from_ms: number
  window_to_ms: number
  identity_digest: string
  result_digest: string
  readiness: string
  value: number | null
  evaluation_at_ms: number
  replay_input_json: unknown
  replay_input_digest: string
  replayability: string
  basis_mode: string
}

export class MetricReplayService {
  private readonly facts: BusinessFactRepository
  private readonly identity: IdentityRepository
  private readonly audit: BusinessAuditService
  private readonly metrics: MetricEvaluationService
  private readonly digest: DigestProvider

  constructor(deps: MetricReplayDeps = {}) {
    this.digest = deps.digest ?? createNodeDigestProvider()
    this.facts = deps.facts ?? new BusinessFactRepository(this.digest)
    this.identity = deps.identity ?? new IdentityRepository({ facts: this.facts })
    this.audit = deps.audit ?? new BusinessAuditService()
    this.metrics = deps.metrics ?? new MetricEvaluationService({ facts: this.facts, identity: this.identity, audit: this.audit, digest: this.digest })
  }

  /* ---------------- ORIGINAL：原始重放（只读） ---------------- */

  /**
   * R-C1 原始重放。
   *
   * 步骤（全部在**只读事务**内完成）：定位评价行 → 校验 `replay_input_json` 摘要与契约版本 →
   * 按 `(factId, revision)` 逐条恢复受检事实并核对 `contentDigest` → 核对策略内容 → 用**原始**
   * `evaluationAt`/班次/缺口/策略重算 → 与原始 `resultDigest` 对比。
   *
   * 计算结束后在**独立写入事务**记录 `business.metric.replay`（失败仅 `auditDegraded`，不影响结论）。
   */
  async replayOriginal(db: SqlDatabase, input: {
    evaluationId: string
    token: string
    at: number
    runtime?: TestGateRuntimeConfig
    /** P012/W2-2：HTTP 层已认证的可信 Actor（Cookie 会话） */
    actor?: AuthenticatedActor
    /** 服务端可信认证时刻（= actor.authenticatedAt）；业务 at 仍用于 Replay 语义 */
    authAt?: number
  }): Promise<ReplayResult> {
    const unrecoverable: { kind: string; ref: string; reason: string }[] = []
    /** 顶层 code 保持兼容；**原始结构化 issues** 一并透出，供 HTTP 区分 401/403 */
    const empty = (code: ReplayErrorCode | null, message?: string, structured?: readonly { code: string; path?: string; message: string }[]): ReplayResult => ({
      ok: false,
      code,
      verdict: 'IRRECOVERABLE',
      issues: structured !== undefined
        ? structured.map((issue) => ({ code: issue.code, path: issue.path ?? 'evaluationId', message: issue.message }))
        : message === undefined ? [] : [{ code: code ?? 'METRIC_REPLAY_INPUT_UNAVAILABLE', path: 'evaluationId', message }],
      evaluationId: input.evaluationId,
      equipmentId: null,
      metricKey: null,
      revision: null,
      evaluationAt: null,
      differing: [],
      metrics: [],
      unrecoverable,
      restored: null,
      audit: { operation: METRIC_REPLAY_OPERATION, auditId: null, auditDegraded: false },
    })

    // ① 只读计算
    const computed = await db.readOnly(async (ro) => {
      const actorIn = (input as { actor?: AuthenticatedActor }).actor
      const authAt = actorIn?.authenticatedAt ?? input.at
      const auth = await this.identity.resolveActorFor(ro, { token: input.token, actor: actorIn, at: authAt, ...(input.runtime ? { runtime: input.runtime } : {}) })
      if (!auth.actor) {
        return {
          kind: 'auth' as const,
          actor: null,
          result: empty('METRIC_AUTH_FAILED', undefined, auth.issues),
        }
      }
      const row = await ro.get<EvaluationRow>(
        `SELECT evaluation_key, revision, evaluation_id, metric_key, equipment_id, window_from_ms, window_to_ms,
                identity_digest, result_digest, readiness, value, evaluation_at_ms, replay_input_json, replay_input_digest,
                replayability, basis_mode
           FROM metric_evaluation WHERE evaluation_id = ?`,
        [input.evaluationId],
      )
      if (!row) {
        return { kind: 'auth' as const, actor: auth.actor, result: empty('METRIC_EVALUATION_NOT_FOUND', `评价 ${input.evaluationId} 不存在`) }
      }
      // 授权判定时刻必须与 actor 认证时刻一致（Cookie 用服务端可信 authAt）；业务 Replay 参数不变
      const decision = await this.identity.authorize(ro, { actor: auth.actor, action: 'fact.read', equipmentId: row.equipment_id, at: authAt })
      if (!decision.ok) {
        return {
          kind: 'auth' as const,
          actor: auth.actor,
          result: empty('METRIC_AUTH_FAILED', undefined, decision.issues),
        }
      }

      const base = (verdict: ReplayVerdict, ok: boolean, code: ReplayErrorCode | null, issues: readonly MetricEvaluationIssue[]): ReplayResult => ({
        ok,
        code,
        verdict,
        issues,
        evaluationId: row.evaluation_id,
        equipmentId: row.equipment_id,
        metricKey: row.metric_key as MetricKey,
        revision: Number(row.revision),
        evaluationAt: Number(row.evaluation_at_ms),
        differing: [],
        metrics: [],
        unrecoverable,
        restored: null,
        audit: { operation: METRIC_REPLAY_OPERATION, auditId: null, auditDegraded: false },
      })

      // ② 输入契约 + 摘要
      const replay = parseJson<ReplayInput>(row.replay_input_json)
      if (replay === null) {
        unrecoverable.push({ kind: 'replay_input', ref: row.evaluation_id, reason: 'replay_input_json 不可解析' })
        return { kind: 'computed' as const, actor: auth.actor, result: base('IRRECOVERABLE', false, 'METRIC_REPLAY_INPUT_UNAVAILABLE', [{ code: 'METRIC_REPLAY_INPUT_UNAVAILABLE', path: 'replay_input_json', message: '重放输入不可解析' }]) }
      }
      if (replay.replayInputVersion !== REPLAY_INPUT_VERSION) {
        unrecoverable.push({ kind: 'contract', ref: String(replay.replayInputVersion), reason: `重放输入契约版本 ${String(replay.replayInputVersion)} ≠ ${REPLAY_INPUT_VERSION}` })
        return {
          kind: 'computed' as const,
          actor: auth.actor,
          result: base('IRRECOVERABLE', false, 'METRIC_REPLAY_VERSION_INCOMPATIBLE', [
            { code: 'METRIC_REPLAY_VERSION_INCOMPATIBLE', path: 'replayInputVersion', message: `契约版本不兼容（${String(replay.replayInputVersion)}）` },
          ]),
        }
      }
      const recomputedInputDigest = sha(this.digest, replay)
      if (recomputedInputDigest !== row.replay_input_digest) {
        unrecoverable.push({ kind: 'replay_input_digest', ref: row.evaluation_id, reason: '重放输入摘要与固化摘要不一致（输入被改写）' })
        return {
          kind: 'computed' as const,
          actor: auth.actor,
          result: base('IRRECOVERABLE', false, 'METRIC_REPLAY_INPUT_UNAVAILABLE', [
            { code: 'METRIC_REPLAY_INPUT_UNAVAILABLE', path: 'replay_input_digest', message: '重放输入摘要不一致（禁止用当前数据冒充历史输入）' },
          ]),
        }
      }
      if (replay.formula.definitionVersion !== OEE_FORMULA.definitionVersion) {
        unrecoverable.push({ kind: 'formula', ref: replay.formula.definitionVersion, reason: `公式版本 ${replay.formula.definitionVersion} 与当前冻结公式 ${OEE_FORMULA.definitionVersion} 不同` })
        return {
          kind: 'computed' as const,
          actor: auth.actor,
          result: base('IRRECOVERABLE', false, 'METRIC_REPLAY_VERSION_INCOMPATIBLE', [
            { code: 'METRIC_REPLAY_VERSION_INCOMPATIBLE', path: 'formula.definitionVersion', message: '公式版本不兼容：不得用当前公式冒充历史结果' },
          ]),
        }
      }

      // ③ 按 (factId, revision) 精确恢复受检集合（**含 conflict_evidence / excluded**）
      const facts: BusinessFactEnvelope[] = []
      for (const ref of replay.evaluatedFacts) {
        const stored = await ro.get<{ payload_json: unknown; content_digest: string; status: string }>(
          'SELECT payload_json, content_digest, status FROM business_fact WHERE fact_id = ? AND revision = ?',
          [ref.factId, ref.revision],
        )
        if (!stored) {
          unrecoverable.push({ kind: 'fact_missing', ref: `${ref.factId}@r${ref.revision}`, reason: '原始事实行缺失（R-C1 无法完整恢复）' })
          continue
        }
        const envelope = await this.facts.readRevision(ro, { factId: ref.factId, revision: ref.revision })
        if (!envelope.ok || envelope.fact === null) {
          unrecoverable.push({
            kind: 'fact_unreadable',
            ref: `${ref.factId}@r${ref.revision}`,
            reason: envelope.issues.map((issue: { message: string }) => issue.message).join('；'),
          })
          continue
        }
        if (envelope.contentDigest !== ref.contentDigest) {
          unrecoverable.push({
            kind: 'fact_digest_mismatch',
            ref: `${ref.factId}@r${ref.revision}`,
            reason: `内容摘要不符（记录 ${ref.contentDigest.slice(0, 12)}… / 实际 ${String(envelope.contentDigest).slice(0, 12)}…）`,
          })
          continue
        }
        facts.push(envelope.fact)
      }
      if (unrecoverable.length > 0) {
        return {
          kind: 'computed' as const,
          actor: auth.actor,
          result: base('IRRECOVERABLE', false, 'METRIC_REPLAY_INPUT_UNAVAILABLE', [
            {
              code: 'METRIC_REPLAY_INPUT_UNAVAILABLE',
              path: 'evaluatedFacts',
              message: `有 ${unrecoverable.length} 项无法按原版本恢复：不得用当前数据冒充历史输入`,
            },
          ]),
        }
      }

      // ④ 策略内容核验（同 policyId@version 内容被改写 → 不可恢复）
      const policyIssue = await this.verifyReplayPolicies(ro, replay)
      if (policyIssue !== null) {
        unrecoverable.push(policyIssue)
        return {
          kind: 'computed' as const,
          actor: auth.actor,
          result: base('IRRECOVERABLE', false, 'METRIC_REPLAY_INPUT_UNAVAILABLE', [
            { code: 'METRIC_REPLAY_INPUT_UNAVAILABLE', path: 'policies', message: policyIssue.reason },
          ]),
        }
      }

      // ⑤ 用**原始**评价时刻 / 班次 / 缺口 / 策略重算（不读当前时间）
      const restoredFacts = facts
      const recomputed = evaluateOee({
        equipmentId: replay.equipmentId,
        window: replay.window,
        evaluationAt: replay.evaluationAt,
        facts: restoredFacts,
        occurrences: replay.occurrences,
        gaps: replay.gaps.map((gap) => ({ fromAt: gap.from, toAt: gap.to })),
        policies: replay.policies,
        estimationPolicy: null,
        digest: this.digest,
        contextRef: replay.contextRef,
      })

      const counts = (role: string): number => replay.evaluatedFacts.filter((ref) => ref.roles.includes(role)).length
      const restored = {
        consulted: replay.evaluatedFacts.length,
        adopted: counts('adopted'),
        excluded: counts('excluded'),
        conflict_evidence: counts('conflict_evidence'),
      }

      // ⑥ 逐指标对比
      const metrics: ReplayMetricDiff[] = (['availability', 'performance', 'quality', 'oee'] as MetricKey[]).map((metricKey) => {
        const expectedDigest = replay.resultDigests[metricKey] ?? ''
        const actualDigest = recomputed.metrics[metricKey].resultDigest
        return {
          metricKey,
          expected: { value: null, readiness: '', resultDigest: expectedDigest },
          actual: { value: recomputed.metrics[metricKey].value, readiness: recomputed.metrics[metricKey].readiness, resultDigest: actualDigest },
          equal: expectedDigest === actualDigest,
        }
      })
      // 用 DB 中的原始数值/readiness 补齐 expected（便于展示差异）
      const expectedRows = await ro.all<{ metric_key: string; value: number | null; readiness: string; result_digest: string }>(
        'SELECT metric_key, value, readiness, result_digest FROM metric_evaluation WHERE evaluation_key = ? AND revision = ?',
        [row.evaluation_key, row.revision],
      )
      const expectedByKey = new Map(expectedRows.map((entry) => [entry.metric_key, entry]))
      const enriched = metrics.map((diff) => {
        const expected = expectedByKey.get(diff.metricKey)
        return {
          ...diff,
          expected: {
            value: expected?.value === null || expected?.value === undefined ? null : Number(expected.value),
            readiness: String(expected?.readiness ?? ''),
            resultDigest: diff.expected.resultDigest,
          },
          equal: (expected?.result_digest ?? diff.expected.resultDigest) === diff.actual?.resultDigest,
        }
      })
      const differing = enriched.filter((diff) => !diff.equal)
      const verdict: ReplayVerdict = differing.length === 0 ? 'REPRODUCED' : 'DIVERGED'
      const result = base(verdict, true, null, [])
      return {
        kind: 'computed' as const,
        actor: auth.actor,
        result: {
          ...result,
          differing,
          metrics: enriched,
          restored,
          audit: { ...result.audit },
        },
      }
    })

    const outcome = computed.result
    // ⑦ 独立审计事务（失败不影响结论，仅 auditDegraded）
    const auditOperation = outcome.verdict === 'IRRECOVERABLE' ? METRIC_REPLAY_INTEGRITY_OPERATION : METRIC_REPLAY_OPERATION
    const audit = await this.audit.recordReplayReadOnly(db, {
      operation: auditOperation,
      targetKind: 'metric_evaluation',
      targetId: outcome.evaluationId ?? input.evaluationId,
      fromVersion: outcome.revision === null ? null : `r${outcome.revision}`,
      toVersion: outcome.revision === null ? null : `r${outcome.revision}`,
      scopeEquipmentId: outcome.equipmentId,
      actor: computed.actor,
      errorCode: outcome.verdict === 'IRRECOVERABLE' ? outcome.code : null,
      replayOf: outcome.evaluationId ?? input.evaluationId,
      detail: {
        mode: 'ORIGINAL',
        verdict: outcome.verdict,
        reproduced: outcome.verdict === 'REPRODUCED',
        differingMetrics: outcome.differing.map((diff) => diff.metricKey),
        unrecoverable: outcome.unrecoverable.map((entry) => entry.kind).slice(0, 8),
        restored: outcome.restored,
      },
    })
    return {
      ...outcome,
      audit: { operation: auditOperation, auditId: audit.auditId, auditDegraded: audit.auditDegraded },
    }
  }

  /** 策略内容核验：按记录的策略对象重新计算内容摘要并与持久化行比对 */
  private async verifyReplayPolicies(
    db: SqlDatabase,
    replay: ReplayInput,
  ): Promise<{ kind: string; ref: string; reason: string } | null> {
    for (const key of ['state', 'downtime', 'context', 'cycle'] as const) {
      const policy = replay.policies[key]
      if (!policy) continue
      const row = await db.get<PolicyRow>(
        `SELECT policy_id, version, kind, status, approved_by, approved_at_ms, scope_kinds, scope_equipment_ids,
                precedence_json, content_digest
           FROM business_policy WHERE policy_id = ? AND version = ?`,
        [policy.policyId, policy.version],
      )
      if (!row) return { kind: 'policy_missing', ref: `${policy.policyId}@${policy.version}`, reason: `策略 ${policy.policyId}@${policy.version} 已不存在（R-C1 不可恢复）` }
      if (conflictPolicyContentDigest(row, this.digest) !== row.content_digest) {
        return { kind: 'policy_digest_mismatch', ref: `${policy.policyId}@${policy.version}`, reason: `策略 ${policy.policyId}@${policy.version} 内容与其固化摘要不一致` }
      }
      // 记录的策略内容与当前行解析结果必须一致
      const recomputedFromRow = {
        policyId: row.policy_id,
        version: row.version,
        status: row.status,
        approvedBy: row.approved_by,
        approvedAt: row.approved_at_ms === null ? null : Number(row.approved_at_ms),
      }
      if (
        recomputedFromRow.status !== policy.status ||
        recomputedFromRow.approvedBy !== policy.approvedBy ||
        recomputedFromRow.approvedAt !== policy.approvedAt
      ) {
        return { kind: 'policy_content_changed', ref: `${policy.policyId}@${policy.version}`, reason: `策略 ${policy.policyId}@${policy.version} 的批准状态/批准人与记录不一致` }
      }
    }
    const approval = replay.policies.approval
    if (approval) {
      const row = await db.get<ApprovalPolicyRow>(
        'SELECT policy_id, version, status, approved_by, approved_at_ms, bindings_json, content_digest FROM business_approval_policy WHERE policy_id = ? AND version = ?',
        [approval.policyId, approval.version],
      )
      if (!row) return { kind: 'policy_missing', ref: `${approval.policyId}@${approval.version}`, reason: `批准策略 ${approval.policyId}@${approval.version} 已不存在（R-C1 不可恢复）` }
      if (approvalPolicyContentDigest(row, this.digest) !== row.content_digest) {
        return { kind: 'policy_digest_mismatch', ref: `${approval.policyId}@${approval.version}`, reason: `批准策略 ${approval.policyId}@${approval.version} 内容与其固化摘要不一致` }
      }
      const recorded = JSON.stringify(approval.bindings)
      const current = JSON.stringify(parseJson<{ source: string; sourceRef: string; approvalRef: string }[]>(row.bindings_json) ?? [])
      if (recorded !== current) {
        return { kind: 'policy_content_changed', ref: `${approval.policyId}@${approval.version}`, reason: `批准策略 ${approval.policyId}@${approval.version} 的 bindings 与记录不一致` }
      }
    }
    return null
  }

  /* ---------------- CURRENT：当前重评（追加 revision） ---------------- */

  /**
   * R-C2 当前重评：用**当前**权威事实/策略重新计算，经既有事务机制**追加 revision**，
   * 并把 `basis_mode` 标记为 `CURRENT`（绝不冒充原始复核）。
   *
   * 历史行不变；若当前输入与历史身份相同 → 幂等（不新增 revision）。
   */
  async reEvaluateCurrent(
    db: SqlDatabase,
    input: {
      equipmentId: string
      window: { from: number; to: number }
      evaluationAt: number
      token: string
      policyRefs?: Record<string, { policyId: string; version: string } | null | undefined>
      contextRef?: string | null
      runtime?: TestGateRuntimeConfig
    },
  ): Promise<CurrentReEvaluationResult> {
    /**
     * **先认证授权，再读历史**（Replay-R01）。
     *
     * 历史 `previous` 含 OEE 数值 / readiness / 结果摘要，属业务数据：
     * 必须在 B3 `authenticate()` + `authorize('metric.persist', equipmentId)` **通过之后**才可读取，
     * 且查询本身也按 `equipment_id` 约束（双重作用域）。认证/授权失败时 `previous` 恒为 null，
     * 响应中不得出现任何历史数值、readiness 或摘要。
     */
    const gate = await db.readOnly(async (ro) => {
      const actorIn = (input as { actor?: AuthenticatedActor }).actor
      const authAt = actorIn?.authenticatedAt ?? input.evaluationAt
      const auth = await this.identity.resolveActorFor(ro, { token: input.token, actor: actorIn, at: authAt, ...(input.runtime ? { runtime: input.runtime } : {}) })
      if (!auth.actor) {
        return { ok: false as const, issues: auth.issues }
      }
      const decision = await this.identity.authorize(ro, {
        actor: auth.actor,
        action: 'metric.persist',
        equipmentId: input.equipmentId,
        at: authAt,
      })
      if (!decision.ok) {
        return { ok: false as const, issues: decision.issues }
      }
      // 授权通过后才读取历史（同一设备作用域）
      const previousRows = await ro.all<{ revision: number; metric_key: string; value: number | null; readiness: string; result_digest: string }>(
        `SELECT revision, metric_key, value, readiness, result_digest FROM metric_evaluation
          WHERE equipment_id = ? AND window_from_ms = ? AND window_to_ms = ? AND basis_mode = 'ORIGINAL'
          ORDER BY metric_key ASC, revision DESC`,
        [input.equipmentId, input.window.from, input.window.to],
      )
      return { ok: true as const, rows: previousRows }
    })

    if (!gate.ok) {
      // 认证/授权失败：不读取、不返回任何历史业务数据，也不新增评价
      return {
        ok: false,
        code: 'METRIC_AUTH_FAILED',
        issues: gate.issues.map((issue) => ({ code: issue.code, path: issue.path, message: issue.message })),
        equipmentId: input.equipmentId,
        window: input.window,
        previous: null,
        persisted: [],
        idempotentReplay: false,
        basisMode: 'CURRENT',
        audit: { operation: 'business.metric.re_evaluate', auditId: null, auditDegraded: false },
      }
    }

    const latestByMetric = new Map<string, { revision: number; metric_key: string; value: number | null; readiness: string; result_digest: string }>()
    for (const row of gate.rows) if (!latestByMetric.has(row.metric_key)) latestByMetric.set(row.metric_key, row)
    const previous = latestByMetric.size === 0
      ? null
      : {
          revision: Math.max(...[...latestByMetric.values()].map((row) => Number(row.revision))),
          metrics: [...latestByMetric.values()]
            .sort((a, b) => (a.metric_key < b.metric_key ? -1 : 1))
            .map((row) => ({
              metricKey: row.metric_key as MetricKey,
              value: row.value === null ? null : Number(row.value),
              readiness: String(row.readiness),
              resultDigest: String(row.result_digest),
            })),
        }

    const result = await this.metrics.evaluate(db, {
      equipmentId: input.equipmentId,
      window: input.window,
      evaluationAt: input.evaluationAt,
      token: input.token,
      policyRefs: input.policyRefs as never,
      contextRef: input.contextRef ?? null,
      runtime: input.runtime,
      basisMode: 'CURRENT',
    } as never)

    return {
      ok: result.ok,
      code: result.code,
      issues: result.issues,
      equipmentId: result.equipmentId,
      window: result.window,
      previous,
      persisted: result.persisted,
      idempotentReplay: result.idempotentReplay,
      basisMode: 'CURRENT',
      audit: result.audit,
    }
  }
}

export { METRIC_PERSIST_OPERATION, EVALUATION_IDENTITY_VERSION }
export type { FactTransaction, AuthenticatedActor, BusinessFactEnvelope, TimeGap }
