/**
 * P008 · W1/W5 组合入口：advanceProcess（唯一对外组合接口）
 *
 * 完整重算与分批推进共用同一内核：
 *   confirmLogicalSignals → evaluateConditions → deriveProcess
 *
 * 全部状态显式、可序列化；无 Date.now()、无定时器、无模块级单例。
 */

import type { CompiledProcessPlan } from '../schema'
import { confirmLogicalSignals, createSignalState, sortEvidence } from './signals'
import { evaluateConditions, createConditionState } from './conditions'
import { deriveProcess } from './runtime'
import { engineVersionOf, orderingVersionOf, validateExecutionPolicy } from './policy'
import {
  type AdvanceInput,
  type AdvanceResult,
  type Diagnostic,
  type ExecutionPolicy,
  type PolicyIssue,
  type ProcessRuntimeState,
} from './types'

export interface InitialStateOptions {
  plan: CompiledProcessPlan
  policy: ExecutionPolicy
}

export function createInitialProcessState(options: InitialStateOptions): ProcessRuntimeState {
  const { plan, policy } = options
  return {
    engineVersion: engineVersionOf(policy),
    policyVersion: policy.policyVersion,
    orderingVersion: orderingVersionOf(policy),
    equipmentId: plan.equipmentId,
    profileVersionId: plan.profileVersionId,
    canonicalDigest: plan.canonicalDigest,
    signals: createSignalState(),
    conditions: createConditionState(),
    phases: { active: {}, closed: [] },
    actions: { active: {}, closed: [] },
    cycles: { active: {}, closed: [] },
    operatingStates: { active: {}, closed: [] },
    anomalies: [],
    finalizedThrough: null,
    lastEvaluatedAt: null,
    lastEvaluations: [],
    lastLogicalEvents: [],
    diagnostics: [],
  }
}

export interface AdvanceValidation {
  ok: boolean
  issues: readonly (PolicyIssue | { code: 'STATE_MISMATCH'; path: string; message: string })[]
}

/** 计划 / 策略 / 状态三者必须属于同一设备与同一 Profile 版本 */
export function validateAdvance(input: AdvanceInput): AdvanceValidation {
  const issues: PolicyIssue[] = []
  const stateIssues: { code: 'STATE_MISMATCH'; path: string; message: string }[] = []

  const policyResult = validateExecutionPolicy(input.policy, input.plan)
  issues.push(...policyResult.issues)

  if (input.state.equipmentId !== input.plan.equipmentId) {
    stateIssues.push({
      code: 'STATE_MISMATCH',
      path: 'state.equipmentId',
      message: `状态属于设备 ${input.state.equipmentId}，与计划设备 ${input.plan.equipmentId} 不一致`,
    })
  }
  if (input.state.profileVersionId !== input.plan.profileVersionId) {
    stateIssues.push({
      code: 'STATE_MISMATCH',
      path: 'state.profileVersionId',
      message: `状态属于 Profile ${input.state.profileVersionId}，与计划 ${input.plan.profileVersionId} 不一致`,
    })
  }
  for (const item of input.evidenceBatch) {
    if (item.equipmentId !== input.plan.equipmentId) {
      stateIssues.push({
        code: 'STATE_MISMATCH',
        path: `evidence.${item.eventId}`,
        message: `证据属于设备 ${item.equipmentId}，与计划设备 ${input.plan.equipmentId} 不一致（拒绝混算）`,
      })
      break
    }
  }

  return { ok: issues.length === 0 && stateIssues.length === 0, issues: [...issues, ...stateIssues] }
}

export function advanceProcess(input: AdvanceInput): AdvanceResult {
  const validation = validateAdvance(input)
  if (!validation.ok) {
    // 未通过校验时不推进状态：返回原状态 + 结构化诊断
    const diagnostics: Diagnostic[] = validation.issues.map((issue) => ({
      code: issue.path.startsWith('evidence.') ? 'EQUIPMENT_MISMATCH' : 'OBSERVABILITY_INSUFFICIENT',
      at: input.evaluationAt,
      message: `${issue.code}@${issue.path}: ${issue.message}`,
    }))
    return {
      state: input.state,
      emitted: { phases: [], actions: [], cycles: [], operatingStates: [], anomalies: [] },
      diagnostics,
      provenance: {
        engineVersion: input.state.engineVersion,
        policyVersion: input.state.policyVersion,
        orderingVersion: input.state.orderingVersion,
        equipmentId: input.plan.equipmentId,
        profileVersionId: input.plan.profileVersionId,
        canonicalDigest: input.plan.canonicalDigest,
        watermark: input.watermark,
        evaluationAt: input.evaluationAt,
        evidenceCount: 0,
      },
    }
  }

  /**
   * 迟到边界：若事实早于「已终结水位 - 允许乱序预算」，不得静默改写结果。
   * 这里只做确定性标记（不实施数据库级修订流程）。
   */
  const lateDiagnostics: Diagnostic[] = []
  const lateBoundary =
    input.state.finalizedThrough === null ? null : input.state.finalizedThrough - input.policy.allowedLatenessMs
  const accepted = input.evidenceBatch.filter((item) => {
    if (lateBoundary !== null && item.observedAt < lateBoundary) {
      lateDiagnostics.push({
        code: 'LATE_BEYOND_FINALIZATION',
        at: input.evaluationAt,
        message: `证据 ${item.eventId}（observedAt=${item.observedAt}）早于已终结水位 ${lateBoundary}，标记为需重算`,
        evidenceEventIds: [item.eventId],
      })
      return false
    }
    return true
  })

  // 1) 稳定排序（去重由 confirmLogicalSignals 统一处理并产出诊断）
  const ordered = sortEvidence(accepted)

  // 2) 逻辑信号确认（不修改原始事实）
  const confirmation = confirmLogicalSignals(input.plan, ordered, input.policy, input.state.signals, {
    watermark: input.watermark,
    evaluationAt: input.evaluationAt,
  })

  // 3) 三值条件求值（同一内核）
  const conditionResult = evaluateConditions({
    plan: input.plan,
    events: confirmation.logicalEvents,
    policy: input.policy,
    gaps: confirmation.nextState.gaps,
    // F06：只用**本批之前**已确立的可信状态初始化；本批事件按 effectiveAt 顺序逐步生效
    signals: input.state.signals,
    priorState: input.state.conditions,
    evaluationAt: input.evaluationAt,
    watermark: input.watermark,
  })

  // 4) 状态机（阶段/动作/周期/异常/候选状态）
  const withSignals: ProcessRuntimeState = {
    ...input.state,
    signals: confirmation.nextState,
    conditions: conditionResult.nextState,
  }
  const derived = deriveProcess({
    plan: input.plan,
    policy: input.policy,
    state: withSignals,
    activationTimeline: conditionResult.activationTimeline,
    evaluations: conditionResult.evaluations,
    evaluationAt: input.evaluationAt,
    watermark: input.watermark,
    gaps: confirmation.nextState.gaps,
  })

  const nextState: ProcessRuntimeState = {
    ...derived.nextState,
    lastEvaluations: conditionResult.evaluations,
    lastLogicalEvents: confirmation.logicalEvents,
    // F02：只有可信水位才能推进 finalizedThrough；null 表示"尚未有可信完备边界"
    finalizedThrough:
      input.watermark === null
        ? derived.nextState.finalizedThrough
        : Math.max(derived.nextState.finalizedThrough ?? input.watermark, input.watermark),
    diagnostics: [
      ...derived.nextState.diagnostics,
      ...lateDiagnostics,
      ...confirmation.diagnostics,
      ...conditionResult.diagnostics,
    ].slice(-500),
  }

  return {
    state: nextState,
    emitted: {
      phases: derived.phases,
      actions: derived.actions,
      cycles: derived.cycles,
      operatingStates: derived.operatingStates,
      anomalies: derived.anomalies,
    },
    diagnostics: nextState.diagnostics,
    provenance: {
      engineVersion: nextState.engineVersion,
      policyVersion: nextState.policyVersion,
      orderingVersion: nextState.orderingVersion,
      equipmentId: input.plan.equipmentId,
      profileVersionId: input.plan.profileVersionId,
      canonicalDigest: input.plan.canonicalDigest,
      watermark: input.watermark,
      evaluationAt: input.evaluationAt,
      evidenceCount: ordered.length,
    },
  }
}

/**
 * 由**显式、已确认**的结束边界驱动收尾：把所有未闭合实例标为 incomplete，
 * 不填终点，也不把 elapsed 当作完成时长。
 */
export function finalizeProcess(state: ProcessRuntimeState, boundary: number): ProcessRuntimeState {
  const closeAll = <T extends { startAt: number; instanceId: string }>(
    active: Record<string, T>,
    kind: 'phase' | 'action' | 'cycle',
  ): { active: Record<string, T>; closed: T[] } => {
    const closed = Object.entries(active).map(([id, instance]) => {
      void id
      void kind
      return instance
    })
    return { active: {}, closed }
  }

  const phases = closeAll(state.phases.active, 'phase')
  const actions = closeAll(state.actions.active, 'action')
  const cycles = closeAll(state.cycles.active, 'cycle')

  const toIncomplete = <T extends { startAt: number; endAt: number | null; completedDurationMs: number | null; elapsedAtEvaluationMs: number; lifecycleStatus: string; evaluationStatus: string }>(
    instance: T,
  ): T => ({
    ...instance,
    endAt: null,
    completedDurationMs: null,
    elapsedAtEvaluationMs: Math.max(0, boundary - instance.startAt),
    lifecycleStatus: 'incomplete',
    evaluationStatus: 'undetermined',
  })

  return {
    ...state,
    phases: { active: {}, closed: [...state.phases.closed, ...phases.closed.map((i) => toIncomplete(i as never))] },
    actions: { active: {}, closed: [...state.actions.closed, ...actions.closed.map((i) => toIncomplete(i as never))] },
    cycles: { active: {}, closed: [...state.cycles.closed, ...cycles.closed.map((i) => toIncomplete(i as never))] },
    operatingStates: {
      active: {},
      closed: [
        ...state.operatingStates.closed,
        ...Object.values(state.operatingStates.active).map((instance) => ({
          ...instance,
          endAt: null,
          lifecycleStatus: 'incomplete' as const,
          evaluationStatus: 'undetermined' as const,
        })),
      ],
    },
    finalizedThrough: Math.max(state.finalizedThrough ?? boundary, boundary),
    lastEvaluatedAt: boundary,
  }
}
