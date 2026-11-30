/**
 * P008 · W3 三值条件解释器（十个算子共用一个内核）
 *
 * 固定语义：`NOT UNKNOWN = UNKNOWN`；`AND` 有 FALSE 即 FALSE；`OR` 有 TRUE 即 TRUE；
 * 其余为 UNKNOWN。UNKNOWN 是知识不足，绝不当作 FALSE，也绝不被 `!missing` 变成 TRUE。
 *
 * 真值（truth）与激活（activated）分离：snapshot 建立的高电平可以让 `level` 为 TRUE，
 * 但不会产生 `edge` 激活。
 */

import type { CompiledCondition, CompiledProcessPlan } from '../schema'
import type {
  ConditionActivationRecord,
  ConditionEvaluation,
  ConditionEvaluationState,
  ConditionWindowRecord,
  Diagnostic,
  ExecutionPolicy,
  LogicalEvent,
  Truth,
} from './types'
import type { EvidenceGap } from './types'

const MAX_ACTIVATIONS = 32
const MAX_WINDOWS = 16

type ActivationRecord = ConditionActivationRecord
type WindowRecord = ConditionWindowRecord

interface RuntimeCondition {
  lastTruth: Truth
  activations: ActivationRecord[]
  consumedActivations: number
  heldSince: number | null
  windows: WindowRecord[]
  sequence: { matched: number; firstAt: number | null; lastAt: number | null }
}

function initialRuntimeCondition(): RuntimeCondition {
  return {
    lastTruth: 'UNKNOWN',
    activations: [],
    consumedActivations: 0,
    heldSince: null,
    windows: [],
    sequence: { matched: 0, firstAt: null, lastAt: null },
  }
}

export function createConditionState(): ConditionEvaluationState {
  return { conditions: {}, lastEvaluatedAt: null, diagnostics: [] }
}

const truthOf = (value: boolean): Truth => (value ? 'TRUE' : 'FALSE')

function threeNot(truth: Truth): Truth {
  return truth === 'TRUE' ? 'FALSE' : truth === 'FALSE' ? 'TRUE' : 'UNKNOWN'
}

function threeAnd(truths: readonly Truth[]): Truth {
  if (truths.some((t) => t === 'FALSE')) return 'FALSE'
  if (truths.every((t) => t === 'TRUE')) return 'TRUE'
  return 'UNKNOWN'
}

function threeOr(truths: readonly Truth[]): Truth {
  if (truths.some((t) => t === 'TRUE')) return 'TRUE'
  if (truths.every((t) => t === 'FALSE')) return 'FALSE'
  return 'UNKNOWN'
}

function gapIntersects(gaps: readonly EvidenceGap[], fromAt: number, toAt: number): boolean {
  return gaps.some((gap) => {
    const end = gap.toAt ?? Number.POSITIVE_INFINITY
    return fromAt <= end && toAt >= gap.fromAt
  })
}

export interface EvaluateConditionsInput {
  plan: CompiledProcessPlan
  events: readonly LogicalEvent[]
  policy: ExecutionPolicy
  gaps: readonly EvidenceGap[]
  /** F02：逻辑信号确认后的可信基线（snapshot 建立、跨批持久），level/threshold 可消费 */
  signals?: import('./types').SignalConfirmationState
  priorState?: ConditionEvaluationState
  evaluationAt: number
  /**
   * F03：watermark 是事件时间完备边界；只有 watermark 严格超过窗口截止才能终结窗口。
   * `null` = 无可信边界（P009 F02）：**不得**用 evaluationAt 冒充，窗口保持 UNKNOWN。
   */
  watermark: number | null
}

export interface EvaluateConditionsOutput {
  evaluations: readonly ConditionEvaluation[]
  activationTimeline: readonly import('./types').ConditionActivation[]
  activations: readonly string[]
  nextState: ConditionEvaluationState
  diagnostics: readonly Diagnostic[]
}

/* --------------------------- 角色当前值 --------------------------- */

interface RoleLevel {
  value: 0 | 1 | null
  numberValue: number | null
  enumValue: string | null
  at: number | null
  quality: 'good' | 'uncertain' | 'bad'
  /** F08：该可信值对应的原始事实 ID（可追溯） */
  evidenceEventIds: readonly string[]
}

export function evaluateConditions(input: EvaluateConditionsInput): EvaluateConditionsOutput {
  const { plan, events, policy, gaps, evaluationAt, watermark } = input
  const conditionById = new Map<string, CompiledCondition>(plan.compiledConditions.map((c) => [c.conditionId, c]))
  const runtime = new Map<string, RuntimeCondition>()
  for (const condition of plan.compiledConditions) {
    const prior = input.priorState?.conditions[condition.conditionId]
    runtime.set(
      condition.conditionId,
      prior
        ? {
            lastTruth: prior.lastTruth,
            activations: prior.activations.map((a) => ({ at: a.at, evidenceEventIds: [...a.evidenceEventIds] })).slice(-MAX_ACTIVATIONS),
            consumedActivations: prior.consumedActivations,
            heldSince: prior.heldSince,
            windows: prior.windows.map((w) => ({ ...w })).slice(-MAX_WINDOWS),
            sequence: { ...prior.sequenceProgress },
          }
        : initialRuntimeCondition(),
    )
  }

  const diagnostics: Diagnostic[] = []
  const activatedThisRun = new Set<string>()
  const activationTimeline: import('./types').ConditionActivation[] = []
  let latest: ConditionEvaluation[] = []

  // 角色 → 点位（来自编译计划）
  const pointOfRole = new Map<string, string>()
  for (const role of plan.resolvedRoles) pointOfRole.set(role.roleKey, role.pointId)
  const unitOfRole = new Map<string, string | null>()
  for (const role of plan.resolvedRoles) unitOfRole.set(role.roleKey, role.unit ?? null)

  /**
   * F07：事件按**策略执行时间 (effectiveAt)** 稳定排序；
   * F06：任意时刻 t 只能看到 effectiveAt ≤ t 的事实（事件在循环中按序生效）。
   */
  const ordered = [...events].sort((a, b) => {
    if (a.effectiveAt !== b.effectiveAt) return a.effectiveAt - b.effectiveAt
    if (a.rawObservedAt !== b.rawObservedAt) return a.rawObservedAt - b.rawObservedAt
    return a.logicalEventId < b.logicalEventId ? -1 : a.logicalEventId > b.logicalEventId ? 1 : 0
  })

  const roleLevel = new Map<string, RoleLevel>()
  let eventCursor = 0

  // F02：用可信基线（snapshot/上一批）初始化角色值；陈旧判定在求值时按 staleAfterMs 执行
  if (input.signals) {
    for (const [roleKey, pointId] of pointOfRole) {
      const observed = input.signals.levels[pointId]
      if (!observed || observed.at === null) continue
      roleLevel.set(roleKey, {
        value: observed.value,
        numberValue: observed.numberValue,
        enumValue: observed.enumValue,
        at: observed.at,
        quality: observed.quality,
        evidenceEventIds: observed.evidenceEventIds,
      })
    }
  }

  const evaluateStep = (step: number): void => {
    // 1) 消费截至 step 的逻辑事件，更新角色电平
    while (eventCursor < ordered.length && ordered[eventCursor].effectiveAt <= step) {
      const event = ordered[eventCursor]
      eventCursor += 1
      if (!event.confirmed) continue // 未确认的逻辑事件不改变可信电平，也不激活
      for (const [roleKey, pointId] of pointOfRole) {
        if (pointId !== event.pointId) continue
        if (event.observationKind === 'boolean') {
          roleLevel.set(roleKey, {
            value: event.level,
            numberValue: null,
            enumValue: null,
            at: event.effectiveAt,
            quality: event.quality,
            evidenceEventIds: event.evidenceEventIds,
          })
        } else {
          const previous = roleLevel.get(roleKey)
          roleLevel.set(roleKey, {
            value: null,
            numberValue: event.numberValue ?? previous?.numberValue ?? null,
            enumValue: event.enumValue ?? previous?.enumValue ?? null,
            at: event.effectiveAt,
            quality: event.quality,
            evidenceEventIds: event.evidenceEventIds,
          })
        }
      }
    }

    // 2) 按拓扑序求值（依赖先行）
    const evaluations = new Map<string, ConditionEvaluation>()
    const collectEvidence = (conditionId: string): string[] => evaluations.get(conditionId)?.evidenceEventIds.slice() ?? []

    for (const conditionId of plan.evaluationOrder) {
      const condition = conditionById.get(conditionId)
      if (!condition) continue
      const ctx = runtime.get(conditionId) ?? initialRuntimeCondition()
      const path = `conditions.${conditionId}`
      let truth: Truth = 'UNKNOWN'
      let evidence: string[] = []
      let provisional = false
      let reasonCodes: string[] = []

      const depTruth = (depId: string): Truth => evaluations.get(depId)?.truth ?? 'UNKNOWN'
      const depEvidence = (depId: string): string[] => collectEvidence(depId)
      const depActivations = (depId: string): ActivationRecord[] =>
        (runtime.get(depId)?.activations ?? []).filter((a) => a.at <= step)

      const applyQualityRequirement = (quality: 'good' | 'uncertain' | 'bad'): boolean => {
        const minQuality = condition.qualityRequirement?.minQuality ?? 'uncertain'
        if (quality === 'bad') return false
        if (minQuality === 'good' && quality === 'uncertain') {
          reasonCodes = [...reasonCodes, 'SIGNAL_QUALITY_BELOW_REQUIREMENT']
          diagnostics.push({
            code: 'SIGNAL_QUALITY_BELOW_REQUIREMENT',
            at: step,
            message: `条件 ${conditionId} 要求 good 质量，当前事件为 uncertain`,
            entityId: conditionId,
          })
          return false
        }
        return true
      }

      const roleLevelUsable = (roleKey: string): { level: RoleLevel; usable: boolean } => {
        const level = roleLevel.get(roleKey)
        if (!level || level.at === null) {
          reasonCodes = [...reasonCodes, 'SIGNAL_NO_VALUE']
          return {
            level: { value: null, numberValue: null, enumValue: null, at: null, quality: 'bad', evidenceEventIds: [] },
            usable: false,
          }
        }
        if (step - level.at > policy.staleAfterMs) {
          reasonCodes = [...reasonCodes, 'SIGNAL_STALE']
          diagnostics.push({
            code: 'SIGNAL_STALE',
            at: step,
            message: `条件 ${conditionId} 的角色 ${roleKey} 逻辑值已陈旧，判为 UNKNOWN`,
            entityId: conditionId,
          })
          return { level, usable: false }
        }
        if (!applyQualityRequirement(level.quality)) {
          return { level, usable: false }
        }
        return { level, usable: true }
      }

      switch (condition.type) {
        case 'edge': {
          const raw = condition.arguments as { role?: unknown; direction?: unknown }
          const roleKey = String(raw.role)
          const direction = String(raw.direction)
          const pointId = pointOfRole.get(roleKey)
          const hits = ordered.filter(
            (event) =>
              event.confirmed &&
              event.origin === 'transition' &&
              event.pointId === pointId &&
              event.direction === direction &&
              event.effectiveAt === step &&
              applyQualityRequirement(event.quality),
          )
          truth = hits.length > 0 ? 'TRUE' : 'FALSE'
          evidence = hits.flatMap((h) => h.evidenceEventIds)
          break
        }
        case 'level': {
          const raw = condition.arguments as { role?: unknown; equals?: unknown }
          const roleKey = String(raw.role)
          const { level, usable } = roleLevelUsable(roleKey)
          if (!usable) {
            truth = 'UNKNOWN'
          } else {
            const expected = raw.equals
            if (typeof expected === 'boolean') {
              const actual = level.value
              truth = actual === null ? 'UNKNOWN' : truthOf((actual === 1) === expected)
            } else if (typeof expected === 'number') {
              truth =
                level.numberValue === null || !Number.isFinite(level.numberValue)
                  ? 'UNKNOWN'
                  : truthOf(level.numberValue === expected)
            } else if (typeof expected === 'string') {
              truth = level.enumValue === null ? 'UNKNOWN' : truthOf(level.enumValue === expected)
            } else {
              reasonCodes = [...reasonCodes, 'TYPE_MISMATCH']
              truth = 'UNKNOWN'
            }
            evidence = [...level.evidenceEventIds]
          }
          break
        }
        case 'threshold': {
          const raw = condition.arguments as { role?: unknown; operator?: unknown; value?: unknown; upper?: unknown }
          const roleKey = String(raw.role)
          const { level, usable } = roleLevelUsable(roleKey)
          if (!usable || level.numberValue === null) {
            truth = 'UNKNOWN'
            if (level.numberValue === null) reasonCodes = [...reasonCodes, 'NO_NUMERIC_VALUE']
          } else if (!policy.timeQuality.calibrated) {
            truth = 'UNKNOWN'
            reasonCodes = [...reasonCodes, 'SIGNAL_UNCALIBRATED']
          } else if (Number.isNaN(level.numberValue) || !Number.isFinite(level.numberValue)) {
            truth = 'UNKNOWN'
            reasonCodes = [...reasonCodes, 'NON_FINITE_VALUE']
          } else {
            const value = Number(raw.value)
            const operator = String(raw.operator)
            const upper = raw.upper === undefined ? null : Number(raw.upper)
            const actual = level.numberValue
            if (!Number.isFinite(value) || (operator === 'between' && (upper === null || !Number.isFinite(upper)))) {
              truth = 'UNKNOWN'
              reasonCodes = [...reasonCodes, 'INVALID_THRESHOLD']
            } else if (operator === 'between') {
              truth = truthOf(actual >= value && actual <= (upper as number))
            } else if (operator === 'gt') truth = truthOf(actual > value)
            else if (operator === 'gte') truth = truthOf(actual >= value)
            else if (operator === 'lt') truth = truthOf(actual < value)
            else if (operator === 'lte') truth = truthOf(actual <= value)
            else {
              truth = 'UNKNOWN'
              reasonCodes = [...reasonCodes, 'INVALID_OPERATOR']
            }
            evidence = [...level.evidenceEventIds]
          }
          break
        }
        case 'not': {
          const dep = String((condition.arguments as { condition?: unknown }).condition)
          truth = threeNot(depTruth(dep))
          evidence = depEvidence(dep)
          break
        }
        case 'and':
        case 'or': {
          const deps = (condition.arguments as { conditions?: unknown }).conditions
          const list = Array.isArray(deps) ? deps.map(String) : []
          const truths = list.map(depTruth)
          truth = condition.type === 'and' ? threeAnd(truths) : threeOr(truths)
          evidence = list.flatMap(depEvidence)
          break
        }
        case 'held-for': {
          const raw = condition.arguments as { condition?: unknown; durationMs?: unknown }
          const dep = String(raw.condition)
          const durationMs = Number(raw.durationMs)
          const inner = depTruth(dep)
          if (inner !== 'TRUE') {
            ctx.heldSince = null
            truth = inner === 'FALSE' ? 'FALSE' : 'UNKNOWN'
            evidence = depEvidence(dep)
          } else {
            if (ctx.heldSince === null) ctx.heldSince = step
            const spanStart = ctx.heldSince
            if (gaps.length > 0 && gapIntersects(gaps, spanStart, step)) {
              truth = 'UNKNOWN'
              reasonCodes = [...reasonCodes, 'GAP_INTERRUPTS_CONTINUITY']
              diagnostics.push({
                code: 'GAP_INTERSECTS_INTERVAL',
                at: step,
                message: `held-for 条件 ${conditionId} 的连续区间与缺口相交，不能确认`,
                entityId: conditionId,
              })
            } else if (step - spanStart >= durationMs) {
              truth = 'TRUE'
            } else {
              truth = 'UNKNOWN'
              provisional = true
              reasonCodes = [...reasonCodes, 'HOLD_WINDOW_OPEN']
            }
            evidence = depEvidence(dep)
          }
          break
        }
        case 'within':
        case 'missing-after': {
          const raw = condition.arguments as { trigger?: unknown; target?: unknown; windowMs?: unknown; deadlineMs?: unknown }
          const triggerId = String(raw.trigger)
          const targetId = String(raw.target)
          const isWithin = condition.type === 'within'
          const windowMs = Number(isWithin ? raw.windowMs : raw.deadlineMs)

          // 关闭已决窗口
          for (const record of ctx.windows) {
            if (record.consumed) continue
            const targetHit = depActivations(targetId).find(
              (activation) => activation.at >= record.triggerAt && activation.at <= record.deadlineAt,
            )
            if (targetHit) {
              record.consumed = true
              truth = isWithin ? 'TRUE' : 'FALSE'
              evidence = [...depEvidence(triggerId), ...targetHit.evidenceEventIds]
              diagnostics.push({
                code: 'TARGET_PRESENT',
                at: targetHit.at,
                message: `条件 ${conditionId} 在窗口内观测到目标`,
                entityId: conditionId,
              })
              continue
            }
            if (watermark !== null && watermark > record.deadlineAt) {
              const windowHasGap = gaps.length > 0 && gapIntersects(gaps, record.triggerAt, record.deadlineAt)
              record.consumed = true
              if (windowHasGap) {
                truth = 'UNKNOWN'
                reasonCodes = [...reasonCodes, 'GAP_IN_WINDOW']
                diagnostics.push({
                  code: 'GAP_INTERSECTS_INTERVAL',
                  at: step,
                  message: `条件 ${conditionId} 的窗口与缺口相交，不能判定`,
                  entityId: conditionId,
                })
              } else {
                truth = isWithin ? 'FALSE' : 'TRUE'
                diagnostics.push({
                  code: 'WINDOW_EXPIRED_NO_TARGET',
                  at: step,
                  message: `条件 ${conditionId} 窗口已闭合且证据完整，判定 ${truth}`,
                  entityId: conditionId,
                })
              }
            }
          }

          // 新触发：每个未消费的 trigger 激活各开一个窗口（独立实例，不互相覆盖）
          for (const activation of depActivations(triggerId).slice(ctx.consumedActivations)) {
            ctx.consumedActivations += 1
            if (ctx.windows.length >= MAX_WINDOWS) break
            ctx.windows.push({
              kind: isWithin ? 'within' : 'missing-after',
              triggerAt: activation.at,
              deadlineAt: activation.at + windowMs,
              triggerEvidenceId: activation.evidenceEventIds[0] ?? '',
              consumed: false,
            })
            diagnostics.push({
              code: 'WINDOW_OPEN',
              at: activation.at,
              message: `条件 ${conditionId} 打开窗口 [${activation.at}, ${activation.at + windowMs}]`,
              entityId: conditionId,
            })
          }

          if (truth === 'UNKNOWN') {
            const open = ctx.windows.filter((w) => !w.consumed)
            if (open.length > 0) {
              provisional = true
              reasonCodes = [...reasonCodes, 'WINDOW_OPEN']
            } else if (ctx.windows.length === 0) {
              truth = 'FALSE'
              reasonCodes = [...reasonCodes, 'NO_TRIGGER']
            } else {
              // 窗口已全部判定：原样保持上次结论（含 UNKNOWN —— 缺口导致的不可判定不得被改写为 FALSE）
              truth = ctx.lastTruth
              if (truth === 'UNKNOWN') provisional = false
            }
          }
          if (evidence.length === 0) evidence = ctx.windows.flatMap((w) => (w.triggerEvidenceId ? [w.triggerEvidenceId] : []))
          break
        }
        case 'sequence': {
          const raw = condition.arguments as { conditions?: unknown; windowMs?: unknown }
          const list = Array.isArray(raw.conditions) ? raw.conditions.map(String) : []
          const windowMs = Number(raw.windowMs)
          for (let index = ctx.sequence.matched; index < list.length; index += 1) {
            const conditionDeps = depActivations(list[index]).filter(
              (activation) => ctx.sequence.lastAt === null || activation.at > ctx.sequence.lastAt,
            )
            const candidate = conditionDeps.find((activation) => {
              if (ctx.sequence.firstAt === null) return true
              return activation.at - ctx.sequence.firstAt <= windowMs
            })
            if (!candidate) break
            if (ctx.sequence.firstAt === null) ctx.sequence.firstAt = candidate.at
            ctx.sequence.lastAt = candidate.at
            ctx.sequence.matched += 1
            evidence = [...evidence, ...candidate.evidenceEventIds]
          }
          if (ctx.sequence.matched >= list.length && list.length > 0) {
            truth = 'TRUE'
          } else if (ctx.sequence.firstAt !== null && watermark !== null && watermark > ctx.sequence.firstAt + windowMs) {
            const windowHasGap = gaps.length > 0 && gapIntersects(gaps, ctx.sequence.firstAt, ctx.sequence.firstAt + windowMs)
            truth = windowHasGap ? 'UNKNOWN' : 'FALSE'
            if (windowHasGap) reasonCodes = [...reasonCodes, 'GAP_IN_WINDOW']
          } else {
            truth = 'UNKNOWN'
            provisional = true
            reasonCodes = [...reasonCodes, 'SEQUENCE_INCOMPLETE']
          }
          break
        }
        default: {
          truth = 'UNKNOWN'
          reasonCodes = [...reasonCodes, 'UNSUPPORTED_CONDITION']
          diagnostics.push({
            code: 'CONDITION_UNKNOWN_DIAGNOSED',
            at: step,
            message: `条件 ${conditionId} 类型未支持，判为 UNKNOWN`,
            entityId: conditionId,
          })
        }
      }

      // onUnknown 消费：绝不把 UNKNOWN 变成 FALSE
      let blocked = false
      if (truth === 'UNKNOWN') {
        if (condition.onUnknown === 'block') {
          blocked = true
          diagnostics.push({
            code: 'CONDITION_UNKNOWN_BLOCKED',
            at: step,
            message: `条件 ${conditionId} 为 UNKNOWN 且策略为 block：禁止下游状态迁移`,
            entityId: conditionId,
          })
        } else if (condition.onUnknown === 'diagnose') {
          diagnostics.push({
            code: 'CONDITION_UNKNOWN_DIAGNOSED',
            at: step,
            message: `条件 ${conditionId} 为 UNKNOWN（diagnose）：保留 UNKNOWN 并记录诊断`,
            entityId: conditionId,
          })
        }
      }

      const activated = truth === 'TRUE' && ctx.lastTruth !== 'TRUE' && !blocked
      if (activated) {
        ctx.activations = [...ctx.activations, { at: step, evidenceEventIds: evidence.slice(0, 8) }].slice(-MAX_ACTIVATIONS)
        activatedThisRun.add(conditionId)
        activationTimeline.push({ conditionId, at: step, evidenceEventIds: evidence.slice(0, 8) })
      }
      ctx.lastTruth = truth

      const evaluation: ConditionEvaluation = {
        conditionId,
        truth,
        activated,
        evaluatedAt: step,
        reasonCodes: [...new Set(reasonCodes)],
        evidenceEventIds: [...new Set(evidence)],
        onUnknown: condition.onUnknown,
        blocked,
        provisional,
      }
      evaluations.set(conditionId, evaluation)
      void path
    }

    latest = plan.compiledConditions.map(
      (condition) =>
        evaluations.get(condition.conditionId) ?? {
          conditionId: condition.conditionId,
          truth: 'UNKNOWN' as Truth,
          activated: false,
          evaluatedAt: step,
          reasonCodes: ['NOT_EVALUATED'],
          evidenceEventIds: [],
          onUnknown: condition.onUnknown,
          blocked: false,
          provisional: false,
        },
    )
  }

  // 逐事件推进（同一时刻的多条事件合并为一步，避免数组顺序制造物理先后）
  const stepTimes = [...new Set(ordered.filter((e) => e.confirmed).map((e) => e.effectiveAt))].sort((a, b) => a - b)
  for (const step of stepTimes) {
    if (step > evaluationAt) break
    evaluateStep(step)
  }
  /**
   * F03：终评在 `evaluationAt` 进行；窗口是否终结只由 **watermark 严格超过截止时刻** 决定。
   * `evaluationAt` 超过 deadline 而 watermark 未超过时，只能给 UNKNOWN/PROVISIONAL。
   */
  evaluateStep(evaluationAt)

  const nextState: ConditionEvaluationState = {
    conditions: Object.fromEntries(
      [...runtime.entries()].map(([id, ctx]) => [
        id,
        {
          lastTruth: ctx.lastTruth,
          activations: ctx.activations.map((a) => ({ at: a.at, evidenceEventIds: [...a.evidenceEventIds] })),
          consumedActivations: ctx.consumedActivations,
          heldSince: ctx.heldSince,
          windows: ctx.windows.map((w) => ({ ...w })),
          sequenceProgress: { matched: ctx.sequence.matched, firstAt: ctx.sequence.firstAt, lastAt: ctx.sequence.lastAt },
        },
      ]),
    ),
    lastEvaluatedAt: evaluationAt,
    diagnostics: [...(input.priorState?.diagnostics ?? []), ...diagnostics].slice(-500),
  }

  return {
    evaluations: latest,
    activationTimeline,
    activations: [...activatedThisRun],
    nextState,
    diagnostics,
  }
}
