/**
 * P010 W6 · 统一只读调用 Gateway
 *
 * 职责（严格薄层，**不复制任何业务规则**）：
 *   1. 能力发现/定位（`CapabilityRegistry`）→ 非 `READ_ONLY` 一律拒绝；
 *   2. 输入固定 JSON + Schema 校验（`validateAgainstSchema`）；
 *   3. B3 `authenticate()` + 对象级授权（设备作用域）；
 *   4. 调用**已有业务服务**（B5 视图 / P009 权威读源 / 诊断组合 / W5-C 只读评价）；
 *   5. 返回统一信封（data / readiness / reasonCodes / reasons / evidenceRefs / definitionVersion / correlation）；
 *   6. 只读业务执行与**调用审计严格分离**：审计在独立事务写入，失败仅 `auditDegraded`，
 *      **不得**伪造业务成功、也不得篡改结果。
 *
 * 硬约束：
 *  - 不写 `business_fact` / `metric_evaluation` / 证据 / 策略表；唯一的写入是 `config_audit`（调用审计）；
 *  - 不注册、不调用 MUTATION / EXTERNAL_ACTION 能力；
 *  - 认证/授权失败时**不返回任何业务数据**（避免越权读取）。
 */

import type { SqlDatabase } from '../db/database'
import {
  BusinessOperationsViewService,
  type OperatingStateView,
} from '../business/operationsView'
import { IdentityRepository, type AuthenticatedActor, type TestGateRuntimeConfig } from '../business/identity'
import { BusinessAuditService } from '../business/audit'
import { MetricEvaluationService, type OeeEvaluationRequest } from '../business/metricEvaluation'
import type { EvaluationPolicyRefs } from '../business/evaluationInputs'
import { readBusinessCycles } from '../process/business'
import { currentContext } from '../observability/logger'
import {
  capabilityRegistry,
  validateAgainstSchema,
  type CapabilityDefinition,
  type CapabilityRegistry,
  type SchemaIssue,
} from './registry'

/* ------------------------------------------------------------------ */
/* 类型                                                               */
/* ------------------------------------------------------------------ */

export type GatewayErrorCode =
  | 'CAPABILITY_NOT_FOUND'
  | 'CAPABILITY_EFFECT_FORBIDDEN'
  | 'CAPABILITY_INPUT_INVALID'
  | 'CAPABILITY_AUTH_FAILED'
  | 'CAPABILITY_TARGET_NOT_FOUND'
  | 'CAPABILITY_EXECUTION_FAILED'

export type GatewayReadiness = 'READY' | 'ESTIMATED' | 'INSUFFICIENT_DATA' | 'INVALID'

export interface GatewayIssue {
  code: string
  path: string
  message: string
}

export interface CapabilityResult {
  capabilityId: string
  capabilityVersion: string
  effect: 'READ_ONLY'
  /** 业务数据（各能力自有 Schema） */
  data: Record<string, unknown>
  readiness: GatewayReadiness
  reasonCodes: readonly string[]
  reasons: readonly string[]
  /** 证据引用（可追溯到事实版本 / 策略 / 权威 / 缺口） */
  evidenceRefs: readonly string[]
  /** 业务定义版本（如 oee-formula@1、process-engine 版本） */
  definitionVersion: string
  correlation: { requestId: string | null; traceId: string | null }
}

export interface GatewayAuditState {
  successOperation: string
  failureOperation: string
  auditId: string | null
  auditDegraded: boolean
}

export interface GatewayResponse {
  ok: boolean
  code: GatewayErrorCode | null
  issues: readonly GatewayIssue[]
  result: CapabilityResult | null
  audit: GatewayAuditState
}

export interface GatewayInvokeInput {
  capabilityId: string
  input: unknown
  token: string
  /** P012/W2-3：Cookie 会话已签发的可信 Actor（与 token 并存 → 拒绝） */
  actor?: import('../business/identity').AuthenticatedActor
  runtime?: TestGateRuntimeConfig
}

export interface GatewayDeps {
  db: SqlDatabase
  registry?: CapabilityRegistry
  identity?: IdentityRepository
  audit?: BusinessAuditService
  operations?: BusinessOperationsViewService
  metrics?: MetricEvaluationService
}

/* ------------------------------------------------------------------ */
/* Gateway                                                             */
/* ------------------------------------------------------------------ */

export class CapabilityGateway {
  private readonly db: SqlDatabase
  private readonly registry: CapabilityRegistry
  private readonly identity: IdentityRepository
  private readonly audit: BusinessAuditService
  private readonly operations: BusinessOperationsViewService
  private readonly metrics: MetricEvaluationService

  constructor(deps: GatewayDeps) {
    this.db = deps.db
    this.registry = deps.registry ?? capabilityRegistry
    this.identity = deps.identity ?? new IdentityRepository()
    this.audit = deps.audit ?? new BusinessAuditService()
    this.operations = deps.operations ?? new BusinessOperationsViewService()
    this.metrics = deps.metrics ?? new MetricEvaluationService({ identity: this.identity, audit: this.audit })
  }

  /** 能力发现（只读目录，无需认证；不含业务数据） */
  discover(): readonly CapabilityDefinition[] {
    return this.registry.list()
  }

  /**
   * 统一调用。
   *
   * 失败语义：`ok=false` + `code` + `issues`，**`result` 恒为 null**（越权/非法输入不得泄露业务数据）。
   */
  async invoke(request: GatewayInvokeInput): Promise<GatewayResponse> {
    const capability = this.registry.get(request.capabilityId)
    const auditBase = {
      successOperation: capability?.audit.successOperation ?? 'capability.invoke',
      failureOperation: capability?.audit.failureOperation ?? 'capability.invoke_failed',
      auditId: null as string | null,
      auditDegraded: false,
    }
    const fail = async (
      code: GatewayErrorCode,
      issues: readonly GatewayIssue[],
      context: { equipmentId: string | null; at: number | null; token: string },
    ): Promise<GatewayResponse> => {
      const audit = await this.recordFailure(auditBase, request, context, code, issues)
      return { ok: false, code, issues, result: null, audit }
    }

    // ① 能力存在性 + 效果校验
    if (!capability) {
      return fail('CAPABILITY_NOT_FOUND', [{ code: 'CAPABILITY_NOT_FOUND', path: 'capabilityId', message: `未注册的能力 ${request.capabilityId}` }], {
        equipmentId: null,
        at: null,
        token: request.token,
      })
    }
    if (capability.effect !== 'READ_ONLY') {
      // 双重防线：注册期已拒绝，运行期再校验一次（防目录被替换）
      return fail(
        'CAPABILITY_EFFECT_FORBIDDEN',
        [{ code: 'CAPABILITY_EFFECT_FORBIDDEN', path: 'effect', message: `能力 ${capability.id} 的 effect 为 ${capability.effect}：Gateway 只允许 READ_ONLY` }],
        { equipmentId: null, at: null, token: request.token },
      )
    }

    // ② 输入 Schema 校验（未知字段拒绝）
    const validation = validateAgainstSchema(request.input, capability.inputSchema)
    if (!validation.ok) {
      return fail(
        'CAPABILITY_INPUT_INVALID',
        validation.issues.map((issue: SchemaIssue) => ({ code: issue.code, path: issue.path, message: issue.message })),
        { equipmentId: null, at: null, token: request.token },
      )
    }
    const input = validation.value
    const semantic = crossValidate(input)
    if (semantic !== null) {
      return fail('CAPABILITY_INPUT_INVALID', [semantic], { equipmentId: String(input.equipmentId), at: null, token: request.token })
    }
    const equipmentId = String(input.equipmentId)
    const atRaw = input.at ?? input.evaluationAt
    const at = typeof atRaw === 'number' ? atRaw : null

    // ③ B3 认证 + 对象级授权（设备作用域）
    const auth = await this.authorize({
      capability,
      token: request.token,
      ...(request.actor !== undefined ? { actor: request.actor } : {}),
      at,
      equipmentId,
      runtime: request.runtime,
    })
    if (!auth.ok) {
      return fail('CAPABILITY_AUTH_FAILED', auth.issues, { equipmentId, at, token: request.token })
    }

    // ④ 调用已有业务服务
    let payload: { data: Record<string, unknown>; readiness: GatewayReadiness; reasonCodes: string[]; reasons: string[]; evidenceRefs: string[]; definitionVersion: string }
    try {
      payload = await this.execute(capability, input, { equipmentId, at, actor: auth.actor })
    } catch (err) {
      return fail(
        'CAPABILITY_EXECUTION_FAILED',
        [{ code: 'CAPABILITY_EXECUTION_FAILED', path: '$', message: String((err as Error)?.message ?? err).slice(0, 240) }],
        { equipmentId, at, token: request.token },
      )
    }

    // ⑤ 只读执行已完成 → **独立事务**写调用审计（失败仅降级，不改结果）
    const ctx = currentContext()
    const audit = await this.audit.recordReplayReadOnly(this.db, {
      operation: capability.audit.successOperation,
      targetKind: 'capability',
      targetId: capability.id,
      fromVersion: capability.version,
      toVersion: capability.version,
      scopeEquipmentId: equipmentId,
      actor: auth.actor,
      detail: buildAuditDetail(capability, input, payload.readiness, payload.reasonCodes),
      requestId: ctx.requestId ?? null,
      traceId: ctx.traceId ?? null,
    })

    return {
      ok: true,
      code: null,
      issues: [],
      result: {
        capabilityId: capability.id,
        capabilityVersion: capability.version,
        effect: 'READ_ONLY',
        data: payload.data,
        readiness: payload.readiness,
        reasonCodes: payload.reasonCodes,
        reasons: payload.reasons,
        evidenceRefs: payload.evidenceRefs,
        definitionVersion: payload.definitionVersion,
        correlation: { requestId: ctx.requestId ?? null, traceId: ctx.traceId ?? null },
      },
      audit: {
        ...auditBase,
        auditId: audit.auditId,
        auditDegraded: audit.auditDegraded,
      },
    }
  }

  /* ---------------- 内部：授权 ---------------- */

  private async authorize(input: {
    capability: CapabilityDefinition
    token: string
    /** P012/W2-3：HTTP 层已认证的可信 Actor（Cookie 会话）；与 token 并存 → 拒绝 */
    actor?: import('../business/identity').AuthenticatedActor
    at: number | null
    equipmentId: string
    runtime?: TestGateRuntimeConfig
  }): Promise<{ ok: true; actor: NonNullable<Awaited<ReturnType<IdentityRepository['authenticate']>>['actor']> } | { ok: false; issues: readonly GatewayIssue[] }> {
    const at = input.actor !== undefined ? input.actor.authenticatedAt : (input.at ?? 0)
    const auth = await this.db.readOnly(async (ro) => {
      const authenticated = await this.identity.resolveActorFor(ro, {
        token: input.token,
        ...(input.actor !== undefined ? { actor: input.actor } : {}),
        at,
        ...(input.runtime ? { runtime: input.runtime } : {}),
      })
      if (!authenticated.actor) return { ok: false as const, issues: authenticated.issues }
      const decision = await this.identity.authorize(ro, {
        actor: authenticated.actor,
        action: input.capability.permission.action,
        equipmentId: input.equipmentId,
        at,
      })
      if (!decision.ok) return { ok: false as const, issues: decision.issues }
      return { ok: true as const, actor: authenticated.actor }
    })
    return auth.ok
      ? { ok: true, actor: auth.actor }
      : { ok: false, issues: auth.issues.map((issue) => ({ code: issue.code, path: issue.path, message: issue.message })) }
  }

  /* ---------------- 内部：执行（全部复用既有服务） ---------------- */

  private async execute(
    capability: CapabilityDefinition,
    input: Record<string, unknown>,
    ctx: { equipmentId: string; at: number | null; actor: AuthenticatedActor },
  ): Promise<{ data: Record<string, unknown>; readiness: GatewayReadiness; reasonCodes: string[]; reasons: string[]; evidenceRefs: string[]; definitionVersion: string }> {
    const window = input.window as { from: number; to: number }
    switch (capability.id) {
      case 'forgepulse.equipment.status.get': {
        const view: OperatingStateView = await this.operations.operatingState(this.db, { equipmentId: ctx.equipmentId, window })
        return {
          data: {
            status: view.status,
            window: view.window,
            intervals: view.intervals,
            verifiedRunningMs: view.verifiedRunningMs,
            unverifiedIntervals: view.unverifiedIntervals,
            unresolved: view.unresolved,
            diagnostics: view.diagnostics,
            facts: view.facts,
            excluded: view.excluded,
          },
          readiness: readinessOfView(view.status),
          reasonCodes: view.issues.length > 0 ? view.issues.map((issue) => issue.split('：')[0]) : [view.status],
          reasons: [...view.issues],
          evidenceRefs: view.facts.map((fact) => `${fact.factId}@r${fact.revision}`),
          definitionVersion: 'operating-state-view@1',
        }
      }
      case 'forgepulse.process.cycles.query': {
        const limit = typeof input.limit === 'number' ? input.limit : 100
        const response = await readBusinessCycles(this.db, {
          equipmentId: ctx.equipmentId,
          at: ctx.at ?? 0,
          from: window.from,
          to: window.to,
          limit,
        })
        const authoritySource = String(response.source)
        const engineVersion = response.cycles.find((cycle) => typeof cycle.instanceId === 'string') !== undefined ? 'process-engine@1' : 'process-engine@1'
        return {
          data: {
            source: authoritySource,
            authority: response.authority,
            cycles: response.cycles,
          },
          readiness: response.cycles.length === 0 ? 'INSUFFICIENT_DATA' : 'READY',
          reasonCodes: response.cycles.length === 0 ? ['NO_CYCLES_IN_WINDOW'] : ['CYCLES_READ_FROM_AUTHORITY'],
          reasons: response.cycles.length === 0 ? ['窗口内没有可读周期（不伪造周期）'] : [`按 P009 权威 ${authoritySource} 读取 ${response.cycles.length} 个周期`],
          evidenceRefs: [`authority:${authoritySource}`, ...response.cycles.map((cycle) => `cycle:${cycle.instanceId}`)],
          definitionVersion: engineVersion,
        }
      }
      case 'forgepulse.diagnostics.explain': {
        return this.explainDiagnostics(ctx.equipmentId, window)
      }
      case 'forgepulse.oee.evaluate': {
        const evaluationAt = Number(input.evaluationAt)
        const policyRefs = (input.policyRefs ?? {}) as EvaluationPolicyRefs
        const result = await this.metrics.preview(
          this.db,
          {
            equipmentId: ctx.equipmentId,
            window,
            evaluationAt,
            token: '',
            policyRefs,
            contextRef: typeof input.contextRef === 'string' ? input.contextRef : null,
          } as OeeEvaluationRequest,
          { preAuthorized: ctx.actor },
        )
        const readiness = result.ok ? 'READY' : readinessOfMetric(result)
        const evidence = (result.evaluatedFacts?.facts ?? []).map((fact) => `${fact.factId}@r${fact.revision}`)
        return {
          data: {
            metrics: result.metrics,
            evaluatedFacts: result.evaluatedFacts,
            identity: result.identity,
            basis: result.basis,
            segments: result.segments,
            diagnostics: result.diagnostics,
            snapshotDigest: result.snapshotDigest,
            persisted: false,
          },
          readiness,
          reasonCodes: result.ok ? ['OEE_EVALUATED_READ_ONLY'] : result.issues.map((issue) => issue.code),
          reasons: result.ok ? ['只读评价完成（未写入评价记录）'] : result.issues.map((issue) => issue.message),
          evidenceRefs: evidence,
          definitionVersion: result.identity?.digestVersions.formula ?? 'oee-formula@1',
        }
      }
      default:
        throw new Error(`能力 ${capability.id} 缺少执行实现`)
    }
  }

  /** 采集诊断组合（只读查询既有诊断来源，不伪造状态） */
  private async explainDiagnostics(
    equipmentId: string,
    window: { from: number; to: number },
  ): Promise<{ data: Record<string, unknown>; readiness: GatewayReadiness; reasonCodes: string[]; reasons: string[]; evidenceRefs: string[]; definitionVersion: string }> {
    return this.db.readOnly(async (ro) => {
      const gaps = await ro.all<{ from_at_ms: number; to_at_ms: number | null; reason: string; quality: string; note: string }>(
        `SELECT from_at_ms, to_at_ms, reason, quality, note FROM data_gap
          WHERE equipment_id = ? AND from_at_ms < ? AND (to_at_ms IS NULL OR to_at_ms > ?)
          ORDER BY from_at_ms ASC`,
        [equipmentId, window.to, window.from],
      )
      const equipment = await ro.get<{ rule_version: string; updated_at_ms: number }>(
        'SELECT rule_version, updated_at_ms FROM equipment WHERE equipment_id = ?',
        [equipmentId],
      )
      if (!equipment) {
        return {
          data: {},
          readiness: 'INVALID' as GatewayReadiness,
          reasonCodes: ['EQUIPMENT_NOT_FOUND'],
          reasons: [`设备 ${equipmentId} 不存在`],
          evidenceRefs: [],
          definitionVersion: 'diagnostics@1',
        }
      }
      const lag = await ro.get<{ last_observed: number | null; max_lag: number | null }>(
        `SELECT MAX(observed_at_ms) AS last_observed, MAX(received_at_ms - observed_at_ms) AS max_lag
           FROM signal_event WHERE equipment_id = ?`,
        [equipmentId],
      )
      const snapshots = await ro.all<{ snapshot_id: string; engine_version: string; policy_version: string; published_at_ms: number }>(
        `SELECT snapshot_id, engine_version, policy_version, published_at_ms FROM process_snapshot
          WHERE equipment_id = ? ORDER BY published_at_ms DESC LIMIT 3`,
        [equipmentId],
      )
      const explanations: { code: string; message: string }[] = []
      if (gaps.length > 0) {
        explanations.push({ code: 'ACQUISITION_GAP_PRESENT', message: `窗口内存在 ${gaps.length} 个采集缺口（数据不可恢复部分不参与计算）` })
      }
      if (lag?.last_observed === null || lag?.last_observed === undefined) {
        explanations.push({ code: 'NO_SIGNAL_RECORDED', message: '尚无信号记录：状态与指标不可判定（不伪造在线状态）' })
      } else if (typeof lag.max_lag === 'number' && lag.max_lag > 60_000) {
        explanations.push({ code: 'OBSERVATION_LAG_HIGH', message: `观测到接收滞后最大 ${Math.round(Number(lag.max_lag) / 1000)}s` })
      }
      if (snapshots.length === 0) {
        explanations.push({ code: 'NO_PROCESS_SNAPSHOT', message: '没有已发布的工艺快照：P009 派生不可用' })
      }
      const readiness: GatewayReadiness =
        gaps.length > 0 ? 'INSUFFICIENT_DATA' : lag?.last_observed == null ? 'INSUFFICIENT_DATA' : 'READY'
      return {
        data: {
          gaps: gaps.map((gap) => ({ fromAt: Number(gap.from_at_ms), toAt: gap.to_at_ms === null ? null : Number(gap.to_at_ms), reason: gap.reason, quality: gap.quality, note: gap.note })),
          acquisition: {
            lastObservedAt: lag?.last_observed == null ? null : Number(lag.last_observed),
            maxReceiveLagMs: lag?.max_lag == null ? null : Number(lag.max_lag),
          },
          versions: [
            { kind: 'equipment.rule', version: equipment.rule_version, evidence: `equipment:${equipmentId}` },
            ...snapshots.map((snapshot) => ({
              kind: 'process.snapshot',
              version: snapshot.engine_version,
              policyVersion: snapshot.policy_version,
              evidence: `snapshot:${snapshot.snapshot_id}`,
            })),
          ],
          explanations,
        },
        readiness,
        reasonCodes: explanations.map((entry) => entry.code),
        reasons: explanations.map((entry) => entry.message),
        evidenceRefs: [
          ...gaps.map((gap) => `gap:${Number(gap.from_at_ms)}-${gap.to_at_ms === null ? 'open' : Number(gap.to_at_ms)}`),
          `equipment:${equipmentId}`,
          ...snapshots.map((snapshot) => `snapshot:${snapshot.snapshot_id}`),
        ],
        definitionVersion: 'diagnostics@1',
      }
    })
  }

  /* ---------------- 内部：审计 ---------------- */

  private async recordFailure(
    base: GatewayAuditState,
    request: GatewayInvokeInput,
    context: { equipmentId: string | null; at: number | null; token: string },
    code: GatewayErrorCode,
    issues: readonly GatewayIssue[],
  ): Promise<GatewayAuditState> {
    const ctx = currentContext()
    // 失败审计在独立事务；失败仅降级（不得伪造"已审计"）
    const audit = await this.audit.recordFailureRequest(this.db, {
      operation: base.failureOperation,
      targetKind: 'capability',
      targetId: request.capabilityId,
      scopeEquipmentId: context.equipmentId,
      actor: null,
      errorCode: code,
      detail: {
        capabilityId: request.capabilityId,
        codes: issues.map((issue) => issue.code).slice(0, 8),
        paths: issues.map((issue) => issue.path).slice(0, 8),
      },
      requestId: ctx.requestId ?? null,
      traceId: ctx.traceId ?? null,
    })
    return { ...base, auditId: audit.auditId, auditDegraded: audit.auditDegraded }
  }
}

/* ------------------------------------------------------------------ */
/* 辅助                                                               */
/* ------------------------------------------------------------------ */

/** 跨字段语义校验（Schema 无法表达：窗口必须 to > from） */
function crossValidate(input: Record<string, unknown>): GatewayIssue | null {
  const window = input.window as { from?: number; to?: number } | undefined
  if (window !== undefined) {
    const from = Number(window.from)
    const to = Number(window.to)
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) {
      return { code: 'SCHEMA_RANGE', path: '$.window', message: 'window 必须满足 to > from（半开区间 [from, to)）' }
    }
  }
  const evaluationAt = input.evaluationAt
  const windowTo = window?.to
  if (typeof evaluationAt === 'number' && typeof windowTo === 'number' && evaluationAt < windowTo) {
    return { code: 'SCHEMA_RANGE', path: '$.evaluationAt', message: 'evaluationAt 不得早于窗口终点（避免用未来时刻评价历史窗口）' }
  }
  return null
}

function readinessOfView(status: string): GatewayReadiness {
  switch (status) {
    case 'AVAILABLE':
      return 'READY'
    case 'CONFLICT':
      return 'INVALID'
    case 'INTEGRITY_FAILED':
      return 'INVALID'
    case 'INSUFFICIENT':
      return 'INSUFFICIENT_DATA'
    default:
      return 'INSUFFICIENT_DATA'
  }
}

function readinessOfMetric(result: Awaited<ReturnType<MetricEvaluationService['preview']>>): GatewayReadiness {
  const oee = result.metrics.oee.readiness
  return (oee as GatewayReadiness) ?? 'INSUFFICIENT_DATA'
}

function buildAuditDetail(
  capability: CapabilityDefinition,
  input: Record<string, unknown>,
  readiness: GatewayReadiness,
  reasonCodes: readonly string[],
): Record<string, unknown> {
  const detail: Record<string, unknown> = {
    capabilityId: capability.id,
    capabilityVersion: capability.version,
    readiness,
    reasonCodes: [...reasonCodes].slice(0, 8),
  }
  for (const key of capability.audit.detailKeys) {
    if (key === 'readiness') continue
    const value = input[key]
    if (value !== undefined) detail[key] = value
  }
  return detail
}
