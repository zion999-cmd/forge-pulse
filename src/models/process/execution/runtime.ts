/**
 * P008 · W4 工艺状态机（阶段 / 动作 / 周期 / 异常 / 候选运行状态）
 *
 * 关键约束（P008 §7）：
 *  - 三类实例身份独立，互不代表；周期不等于产量，`countCandidate` 不是已确认产量；
 *  - `endAt=null` 时 `completedDurationMs=null`，"到时"不能证明终点；
 *  - 生命周期（lifecycleStatus）与评价（evaluationStatus）正交；
 *  - 缺口不补造假完成时长。
 */

import type { CompiledProcessPlan } from '../schema'
import type {
  ConditionActivation,
  ActionInterval,
  AnomalyRecord,
  ConditionEvaluation,
  CycleInstance,
  Diagnostic,
  EvidenceGap,
  OperatingStateInterval,
  PhaseInterval,
  ProcessRuntimeState,
  ExecutionPolicy,
} from './types'
import type { DeriveResult } from './types'

const instanceId = (kind: string, id: string, startAt: number) => `${kind}:${id}:${startAt}`

export interface DeriveProcessInput {
  plan: CompiledProcessPlan
  policy: ExecutionPolicy
  state: ProcessRuntimeState
  /** 本次推进发生过的条件激活（按时间排序），状态机据此迁移 */
  activationTimeline: readonly ConditionActivation[]
  evaluations: readonly ConditionEvaluation[]
  evaluationAt: number
  watermark: number | null
  gaps: readonly EvidenceGap[]
}

interface ActivationEvent {
  kind: 'start' | 'end' | 'abort'
  at: number
  evidenceEventIds: readonly string[]
}

export function deriveProcess(input: DeriveProcessInput): DeriveResult {
  const { plan, state, evaluations, evaluationAt, gaps } = input
  const diagnostics: Diagnostic[] = []
  const anomalies: AnomalyRecord[] = []
  const phases: PhaseInterval[] = [...state.phases.closed]
  const actions: ActionInterval[] = [...state.actions.closed]
  const cycles: CycleInstance[] = [...state.cycles.closed]
  const operatingStates: OperatingStateInterval[] = [...state.operatingStates.closed]
  const phasesActive: Record<string, PhaseInterval> = { ...state.phases.active }
  const actionsActive: Record<string, ActionInterval> = { ...state.actions.active }
  const cyclesActive: Record<string, CycleInstance> = { ...state.cycles.active }
  const statesActive: Record<string, OperatingStateInterval> = { ...state.operatingStates.active }

  const emitAnomaly = (
    code: string,
    severity: 'warning' | 'error',
    related: string,
    provisional: boolean,
    evidence: readonly string[],
  ) => {
    anomalies.push({
      anomalyId: `anomaly:${code}:${related}`,
      equipmentId: plan.equipmentId,
      code,
      severity,
      occurredAt: evaluationAt,
      ruleVersionId: plan.profileVersionId,
      relatedInstanceIds: [related],
      evidenceEventIds: evidence.slice(0, 8),
      provisional,
    })
  }

  const activationsOf = (conditionId: string | null): ActivationEvent[] =>
    conditionId === null
      ? []
      : input.activationTimeline
          .filter((a) => a.conditionId === conditionId)
          .map((a) => ({ kind: 'start' as const, at: a.at, evidenceEventIds: a.evidenceEventIds }))

  const mergeTransitions = (
    startConditionId: string,
    endConditionId: string | null,
    abortConditionId: string | null,
  ): ActivationEvent[] => {
    const events: ActivationEvent[] = [
      ...activationsOf(startConditionId).map((e) => ({ ...e, kind: 'start' as const })),
      ...activationsOf(endConditionId).map((e) => ({ ...e, kind: 'end' as const })),
      ...activationsOf(abortConditionId).map((e) => ({ ...e, kind: 'abort' as const })),
    ]
    const order: Record<ActivationEvent['kind'], number> = { start: 0, end: 1, abort: 2 }
    return events.sort((a, b) => (a.at !== b.at ? a.at - b.at : order[a.kind] - order[b.kind]))
  }

  const gapTouches = (fromAt: number, toAt: number): boolean =>
    gaps.length > 0 && gaps.some((g) => g.fromAt <= toAt && (g.toAt ?? Number.POSITIVE_INFINITY) >= fromAt)

  /**
   * F04：只有「归属正确 + 生命周期 complete + 评价 ok + 未被缺口相交」的实例
   * 才能作为下游完成证据；incomplete/unknown/undetermined 一律不得充当可信依据。
   */
  const isTrustedEvidence = (
    instance: { equipmentId: string; lifecycleStatus: string; evaluationStatus: string; gapIntersected: boolean },
  ): boolean =>
    instance.equipmentId === plan.equipmentId &&
    instance.lifecycleStatus === 'complete' &&
    instance.evaluationStatus === 'ok' &&
    !instance.gapIntersected

  const openPhase = (phase: (typeof plan.compiledPhases)[number], at: number, evidence: readonly string[]): PhaseInterval => ({
    instanceId: instanceId('phase', phase.phaseId, at),
    equipmentId: plan.equipmentId,
    phaseId: phase.phaseId,
    startAt: at,
    endAt: null,
    completedDurationMs: null,
    elapsedAtEvaluationMs: Math.max(0, evaluationAt - at),
    lifecycleStatus: 'active',
    evaluationStatus: 'ok',
    inferred: false,
    profileVersionId: plan.profileVersionId,
    engineVersion: state.engineVersion,
    evidenceEventIds: [...evidence],
    gapIntersected: false,
  })

  /* ------------------------------- 阶段 ------------------------------- */
  for (const phase of plan.compiledPhases) {
    let current: PhaseInterval | null = phasesActive[phase.phaseId] ?? null
    const transitions = mergeTransitions(phase.startConditionId, phase.endConditionId, phase.abortConditionId)

    for (const transition of transitions) {
      if (transition.kind === 'start') {
        if (current) {
          const gapIntersected = gapTouches(current.startAt, transition.at)
          phases.push({
            ...current,
            lifecycleStatus: 'incomplete',
            evaluationStatus: 'undetermined',
            gapIntersected: current.gapIntersected || gapIntersected,
            elapsedAtEvaluationMs: Math.max(0, transition.at - current.startAt),
          })
          diagnostics.push({
            code: 'INSTANCE_OVERLAP_REJECTED',
            at: transition.at,
            message: `阶段 ${phase.phaseId} 在上一个实例未闭合时再次启动，旧实例按 incomplete 关闭`,
            entityId: phase.phaseId,
          })
        }
        current = openPhase(phase, transition.at, transition.evidenceEventIds)
        continue
      }
      if (!current) continue
      const gapIntersected = gapTouches(current.startAt, transition.at)
      if (transition.kind === 'abort' || transition.kind === 'end') {
        const lifecycle = transition.kind === 'abort' ? 'aborted' : gapIntersected ? 'incomplete' : 'complete'
        phases.push({
          ...current,
          endAt: lifecycle === 'complete' ? transition.at : null,
          // F04：只有完整证据下的 complete 才提供可靠完成时长
          completedDurationMs: lifecycle === 'complete' ? Math.max(0, transition.at - current.startAt) : null,
          elapsedAtEvaluationMs: Math.max(0, transition.at - current.startAt),
          lifecycleStatus: lifecycle,
          evaluationStatus: lifecycle === 'complete' ? 'ok' : gapIntersected ? 'undetermined' : 'anomaly',
          gapIntersected,
          evidenceEventIds: [...new Set([...current.evidenceEventIds, ...transition.evidenceEventIds])],
        })
        current = null
      }
    }

    if (current) {
      const gapIntersected = gapTouches(current.startAt, evaluationAt)
      if (gapIntersected) {
        diagnostics.push({
          code: 'GAP_INTERSECTS_INTERVAL',
          at: evaluationAt,
          message: `阶段 ${phase.phaseId} 与缺口相交，不能按正常完成判定`,
          entityId: phase.phaseId,
        })
      }
      if (phase.maxDurationMs !== null && evaluationAt - current.startAt > phase.maxDurationMs) {
        const closed: PhaseInterval = {
          ...current,
          endAt: null,
          completedDurationMs: null,
          elapsedAtEvaluationMs: Math.max(0, evaluationAt - current.startAt),
          lifecycleStatus: 'incomplete',
          evaluationStatus: 'anomaly',
          gapIntersected: current.gapIntersected || gapIntersected,
        }
        phases.push(closed)
        diagnostics.push({
          code: 'TIMEOUT_DOES_NOT_PROVE_END',
          at: evaluationAt,
          message: `阶段 ${phase.phaseId} 超时：仅标记 incomplete，不填终点与完成时长`,
          entityId: phase.phaseId,
        })
        emitAnomaly('PROCESS_PHASE_TIMEOUT', 'warning', closed.instanceId, true, closed.evidenceEventIds)
        current = null
      }
    }

    if (current) phasesActive[phase.phaseId] = current
    else delete phasesActive[phase.phaseId]
  }

  /* ------------------------------- 动作 ------------------------------- */
  for (const action of plan.compiledActions) {
    let current: ActionInterval | null = actionsActive[action.actionId] ?? null
    const transitions = mergeTransitions(action.startConditionId, action.endConditionId, null)

    for (const transition of transitions) {
      if (transition.kind === 'start') {
        current = {
          instanceId: instanceId('action', action.actionId, transition.at),
          equipmentId: plan.equipmentId,
          actionId: action.actionId,
          startAt: transition.at,
          endAt: null,
          completedDurationMs: null,
          elapsedAtEvaluationMs: Math.max(0, evaluationAt - transition.at),
          lifecycleStatus: 'active',
          evaluationStatus: 'ok',
          inferred: false,
          profileVersionId: plan.profileVersionId,
          engineVersion: state.engineVersion,
          evidenceEventIds: [...transition.evidenceEventIds],
          gapIntersected: false,
        }
        continue
      }
      if (!current) continue
      const gapIntersected = gapTouches(current.startAt, transition.at)
      const missingPhase = action.requiredPhaseIds.filter(
        (phaseId) =>
          !phases.some(
            (candidate) =>
              candidate.phaseId === phaseId &&
              candidate.startAt >= current!.startAt &&
              candidate.startAt <= transition.at &&
              isTrustedEvidence(candidate),
          ),
      )
      const actionComplete = missingPhase.length === 0 && !gapIntersected
      actions.push({
        ...current,
        endAt: actionComplete ? transition.at : null,
        // 缺口相交 → 不提供"可靠完成时长"
        completedDurationMs: actionComplete ? Math.max(0, transition.at - current.startAt) : null,
        elapsedAtEvaluationMs: Math.max(0, transition.at - current.startAt),
        lifecycleStatus: actionComplete ? 'complete' : 'incomplete',
        evaluationStatus: actionComplete ? 'ok' : 'undetermined',
        gapIntersected,
        evidenceEventIds: [...new Set([...current.evidenceEventIds, ...transition.evidenceEventIds])],
      })
      if (missingPhase.length > 0) {
        diagnostics.push({
          code: 'MISSING_ACTION_BLOCKS_CYCLE',
          at: transition.at,
          message: `动作 ${action.actionId} 完成时缺少必需阶段证据：${missingPhase.join(',')}`,
          entityId: action.actionId,
        })
      }
      current = null
    }

    if (current) actionsActive[action.actionId] = current
    else delete actionsActive[action.actionId]
  }

  /* ------------------------------- 周期 ------------------------------- */
  for (const cycle of plan.compiledCycles) {
    let current: CycleInstance | null = cyclesActive[cycle.cycleId] ?? null
    const transitions = mergeTransitions(cycle.startConditionId, cycle.completionConditionId, null)

    for (const transition of transitions) {
      if (transition.kind === 'start') {
        current = {
          instanceId: instanceId('cycle', cycle.cycleId, transition.at),
          equipmentId: plan.equipmentId,
          cycleId: cycle.cycleId,
          startAt: transition.at,
          endAt: null,
          completedDurationMs: null,
          elapsedAtEvaluationMs: Math.max(0, evaluationAt - transition.at),
          lifecycleStatus: 'active',
          evaluationStatus: 'ok',
          inferred: false,
          profileVersionId: plan.profileVersionId,
          engineVersion: state.engineVersion,
          evidenceEventIds: [...transition.evidenceEventIds],
          gapIntersected: false,
          countCandidate: null,
        }
        continue
      }
      if (!current) continue
      const gapIntersected = gapTouches(current.startAt, transition.at)
      const missingActions = cycle.requiredActionIds.filter(
        (actionId) =>
          !actions.some(
            (candidate) =>
              candidate.actionId === actionId &&
              candidate.startAt >= current!.startAt &&
              candidate.startAt <= transition.at &&
              (candidate.endAt === null || candidate.endAt <= transition.at) &&
              isTrustedEvidence(candidate),
          ),
      )
      const complete = missingActions.length === 0 && !gapIntersected
      const countCandidate = complete && cycle.countingPolicy !== 'none' ? (cycle.quantityPerCycle ?? 1) : null
      const closed: CycleInstance = {
        ...current,
        endAt: complete ? transition.at : null,
        // F04：缺口相交或未完成时，不提供"可靠完成时长"
        completedDurationMs: complete ? Math.max(0, transition.at - current.startAt) : null,
        elapsedAtEvaluationMs: Math.max(0, transition.at - current.startAt),
        lifecycleStatus: complete ? 'complete' : 'incomplete',
        evaluationStatus: complete ? 'ok' : 'undetermined',
        gapIntersected,
        countCandidate,
        evidenceEventIds: [...new Set([...current.evidenceEventIds, ...transition.evidenceEventIds])],
      }
      cycles.push(closed)
      if (missingActions.length > 0) {
        diagnostics.push({
          code: 'MISSING_ACTION_BLOCKS_CYCLE',
          at: transition.at,
          message: `周期 ${cycle.cycleId} 缺少必需动作证据：${missingActions.join(',')}`,
          entityId: cycle.cycleId,
        })
        emitAnomaly('PROCESS_CYCLE_MISSING_ACTION', 'error', closed.instanceId, false, closed.evidenceEventIds)
      }
      if (gapIntersected) {
        emitAnomaly('PROCESS_INTERVAL_SPANS_GAP', 'error', closed.instanceId, false, closed.evidenceEventIds)
      }
      current = null
    }

    if (current) cyclesActive[cycle.cycleId] = current
    else delete cyclesActive[cycle.cycleId]
  }

  /* --------------------------- 候选运行状态 --------------------------- */
  for (const definition of plan.compiledOperatingStates) {
    let current: OperatingStateInterval | null = statesActive[definition.stateKey] ?? null
    const transitions = mergeTransitions(definition.entryConditionId, definition.exitConditionId, null)

    for (const transition of transitions) {
      if (transition.kind === 'start') {
        const conflict = Object.values(statesActive).some((s) => s.stateKey !== definition.stateKey)
        current = {
          intervalId: instanceId('state', definition.stateKey, transition.at),
          equipmentId: plan.equipmentId,
          stateKey: definition.stateKey,
          startAt: transition.at,
          endAt: null,
          lifecycleStatus: 'active',
          evaluationStatus: conflict ? 'undetermined' : 'ok',
          candidateOnly: true,
          evidenceEventIds: [...transition.evidenceEventIds],
        }
        statesActive[definition.stateKey] = current
        if (conflict) {
          diagnostics.push({
            code: 'OPERATING_STATE_CONFLICT',
            at: transition.at,
            message: `运行状态 ${definition.stateKey} 与其它候选状态冲突：按 UNKNOWN 处理`,
            entityId: definition.stateKey,
          })
        }
        diagnostics.push({
          code: 'OPERATING_STATE_CANDIDATE_ONLY',
          at: transition.at,
          message: `运行状态 ${definition.stateKey} 仅为传感器条件驱动的候选，不代表权威设备状态`,
          entityId: definition.stateKey,
        })
        continue
      }
      if (!current) continue
      operatingStates.push({
        ...current,
        endAt: transition.at,
        lifecycleStatus: 'complete',
        evidenceEventIds: [...new Set([...current.evidenceEventIds, ...transition.evidenceEventIds])],
      })
      delete statesActive[definition.stateKey]
      current = null
    }
  }

  const sortByStart = <T extends { startAt: number; instanceId: string }>(list: readonly T[]): T[] =>
    [...list].sort((a, b) => (a.startAt !== b.startAt ? a.startAt - b.startAt : a.instanceId < b.instanceId ? -1 : 1))

  const sortedPhases = sortByStart(phases)
  const sortedActions = sortByStart(actions)
  const sortedCycles = sortByStart(cycles)

  const nextState: ProcessRuntimeState = {
    ...state,
    phases: { active: phasesActive, closed: sortedPhases },
    actions: { active: actionsActive, closed: sortedActions },
    cycles: { active: cyclesActive, closed: sortedCycles },
    operatingStates: {
      active: statesActive,
      closed: sortByStart(operatingStates.map((s) => ({ ...s, instanceId: s.intervalId, startAt: s.startAt }))),
    },
    anomalies: [...state.anomalies, ...anomalies],
    lastEvaluatedAt: evaluationAt,
    diagnostics: [...state.diagnostics, ...diagnostics].slice(-500),
  }

  return {
    phases: sortedPhases,
    actions: sortedActions,
    cycles: sortedCycles,
    operatingStates: operatingStates,
    anomalies: [...state.anomalies, ...anomalies],
    conditionEvidence: evaluations,
    derivationId: `${plan.equipmentId}|${state.canonicalDigest}|${evaluationAt}`,
    nextState,
    diagnostics,
  }
}
