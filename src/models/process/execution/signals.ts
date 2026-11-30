/**
 * P008 · W2 逻辑信号确认
 *
 * 原则（P008 §6）：
 *  - 原始观测事实不可修改；确认过程只产出新的逻辑事件与诊断；
 *  - snapshot 只建立基线，不激活；
 *  - 去抖必须由**可证明的观测证据**确认；轮询无法断言两次采样之间电平不变；
 *  - 跨缺口不补造 transition；未闭合缺口保持不可判定。
 */

import type { CompiledProcessPlan } from '../schema'
import {
  type ConfirmResult,
  type Diagnostic,
  type ExecutionPolicy,
  type LogicalEvent,
  type ProcessEvidence,
  type SignalConfirmationState,
} from './types'

const MAX_DIAGNOSTICS = 500

function emptyState(): SignalConfirmationState {
  return { levels: {}, pending: {}, seenDedupeKeys: [], gaps: [], lastObservedAt: null, diagnostics: [] }
}

export function createSignalState(): SignalConfirmationState {
  return emptyState()
}

/** 证据的稳定排序：observedAt → sequence → dedupeKey → eventId（与 P002 一致，且完全固定） */
export function sortEvidence(evidence: readonly ProcessEvidence[]): ProcessEvidence[] {
  return [...evidence].sort((a, b) => {
    if (a.observedAt !== b.observedAt) return a.observedAt - b.observedAt
    const seqA = a.sequence ?? -1
    const seqB = b.sequence ?? -1
    if (seqA !== seqB) return seqA - seqB
    const keyA = a.dedupeKey ?? a.eventId
    const keyB = b.dedupeKey ?? b.eventId
    if (keyA !== keyB) return keyA < keyB ? -1 : 1
    return a.eventId < b.eventId ? -1 : a.eventId > b.eventId ? 1 : 0
  })
}

function pushDiagnostic(list: Diagnostic[], diagnostic: Diagnostic): void {
  if (list.length < MAX_DIAGNOSTICS) list.push(diagnostic)
}

export interface ConfirmOptions {
  /** 事件时间完备边界；仅用于标记 provisional 与迟到，不伪造事实 */
  watermark: number
  evaluationAt: number
}

export function confirmLogicalSignals(
  plan: CompiledProcessPlan,
  evidence: readonly ProcessEvidence[],
  policy: ExecutionPolicy,
  prior: SignalConfirmationState = emptyState(),
  options: ConfirmOptions,
): ConfirmResult {
  const state: SignalConfirmationState = {
    levels: { ...prior.levels },
    pending: { ...prior.pending },
    seenDedupeKeys: [...prior.seenDedupeKeys],
    gaps: [...prior.gaps],
    lastObservedAt: prior.lastObservedAt,
    diagnostics: [...prior.diagnostics],
  }
  const diagnostics: Diagnostic[] = []
  const logicalEvents: LogicalEvent[] = []
  const seen = new Set(state.seenDedupeKeys)
  let logicalSeq = 0

  const emit = (
    pointId: string,
    level: 0 | 1,
    rawObservedAt: number,
    confirmedAt: number,
    confirmed: boolean,
    quality: 'good' | 'uncertain' | 'bad',
    evidenceIds: string[],
    sampleMode: 'polling' | 'edge-interrupt' | 'manual',
    origin: 'transition' | 'snapshot' = 'transition',
  ): void => {
    logicalSeq += 1
    const direction = level === 1 ? 'rising' : 'falling'
    void sampleMode
    logicalEvents.push({
      logicalEventId: `${plan.equipmentId}|${pointId}|${rawObservedAt}|${origin}|${direction}|${logicalSeq}`,
      pointId,
      equipmentId: plan.equipmentId,
      observationKind: 'boolean',
      origin,
      effectiveAt: policy.timestampPolicy === 'raw-observed' ? rawObservedAt : confirmedAt,
      rawObservedAt,
      confirmedAt,
      level,
      direction: origin === 'snapshot' ? null : direction,
      numberValue: null,
      enumValue: null,
      confirmed,
      timestampPolicy: policy.timestampPolicy,
      timeQuality: { calibrated: policy.timeQuality.calibrated, maxErrorMs: policy.timeQuality.maxErrorMs },
      quality,
      evidenceEventIds: evidenceIds,
    })
  }

  /** F01：数值/枚举观测不产生边沿语义，只更新可信测量值 */
  const emitMeasurement = (
    pointId: string,
    kind: 'number' | 'enum',
    at: number,
    quality: 'good' | 'uncertain' | 'bad',
    evidenceIds: string[],
    value: { numberValue?: number | null; enumValue?: string | null },
  ): void => {
    logicalSeq += 1
    logicalEvents.push({
      logicalEventId: `${plan.equipmentId}|${pointId}|${at}|measure-${kind}|${logicalSeq}`,
      pointId,
      equipmentId: plan.equipmentId,
      observationKind: kind,
      origin: 'transition',
      effectiveAt: at,
      rawObservedAt: at,
      confirmedAt: at,
      level: null,
      direction: null,
      numberValue: value.numberValue ?? null,
      enumValue: value.enumValue ?? null,
      confirmed: true,
      timestampPolicy: policy.timestampPolicy,
      timeQuality: { calibrated: policy.timeQuality.calibrated, maxErrorMs: policy.timeQuality.maxErrorMs },
      quality,
      evidenceEventIds: evidenceIds,
    })
  }

  for (const item of sortEvidence(evidence)) {
    if (item.equipmentId !== plan.equipmentId) {
      pushDiagnostic(diagnostics, {
        code: 'EQUIPMENT_MISMATCH',
        at: item.observedAt,
        message: `证据 ${item.eventId} 属于设备 ${item.equipmentId}，与目标设备 ${plan.equipmentId} 不一致（不参与计算）`,
        evidenceEventIds: [item.eventId],
      })
      continue
    }
    const dedupeKey = item.dedupeKey ?? null
    if (dedupeKey !== null) {
      if (seen.has(dedupeKey)) {
        pushDiagnostic(diagnostics, {
          code: 'DUPLICATE_SUPPRESSED',
          at: item.observedAt,
          message: `重复投递被去重（dedupeKey=${dedupeKey}）`,
          evidenceEventIds: [item.eventId],
        })
        continue
      }
      seen.add(dedupeKey)
      state.seenDedupeKeys = [...state.seenDedupeKeys, dedupeKey]
    }

    // 缺口事实：只记录，不补造信号
    if (item.gap) {
      state.gaps = [...state.gaps, item.gap]
      if (item.gap.toAt === null) {
        pushDiagnostic(diagnostics, {
          code: 'GAP_OPEN',
          at: item.observedAt,
          message: `未闭合缺口（from=${item.gap.fromAt}）：期间状态保持不可判定`,
          evidenceEventIds: [item.eventId],
        })
      }
      continue
    }

    const pointId = item.pointId
    if (pointId === null) {
      pushDiagnostic(diagnostics, {
        code: 'SIGNAL_NO_VALUE',
        at: item.observedAt,
        message: `证据 ${item.eventId} 缺少点位身份`,
        evidenceEventIds: [item.eventId],
      })
      continue
    }

    // F01：类型化观测（数值/枚举）——只更新测量值，绝不伪造布尔边沿
    if (item.level === null) {
      const isNumber = item.numberValue !== undefined && item.numberValue !== null
      const isEnum = item.enumValue !== undefined && item.enumValue !== null
      if (!isNumber && !isEnum) {
        pushDiagnostic(diagnostics, {
          code: 'SIGNAL_NO_VALUE',
          at: item.observedAt,
          message: `证据 ${item.eventId} 既无布尔电平也无类型化观测值`,
          evidenceEventIds: [item.eventId],
        })
        continue
      }
      const pointPolicyValue = policy.points[pointId]
      if (!pointPolicyValue) {
        pushDiagnostic(diagnostics, {
          code: 'OBSERVABILITY_INSUFFICIENT',
          at: item.observedAt,
          message: `点位 ${pointId} 缺少解释策略，无法确认观测`,
          evidenceEventIds: [item.eventId],
        })
        continue
      }
      state.lastObservedAt = Math.max(state.lastObservedAt ?? item.observedAt, item.observedAt)
      if (item.quality === 'bad') {
        state.levels[pointId] = {
          value: null,
          numberValue: null,
          enumValue: null,
          kind: isNumber ? 'number' : 'enum',
          at: item.observedAt,
          quality: 'bad',
          evidenceEventIds: [item.eventId],
          }
        pushDiagnostic(diagnostics, {
          code: 'SIGNAL_QUALITY_BAD',
          at: item.observedAt,
          message: `点位 ${pointId} 测量质量 bad，数值/枚举不可用于判定`,
          evidenceEventIds: [item.eventId],
        })
        continue
      }
      const kind = isNumber ? 'number' : 'enum'
      emitMeasurement(pointId, kind, item.observedAt, item.quality, [item.eventId], {
        numberValue: isNumber ? item.numberValue ?? null : null,
        enumValue: isEnum ? item.enumValue ?? null : null,
      })
      state.levels[pointId] = {
        value: null,
        numberValue: isNumber ? item.numberValue ?? null : null,
        enumValue: isEnum ? item.enumValue ?? null : null,
        kind,
        at: item.observedAt,
        quality: item.quality,
        evidenceEventIds: [item.eventId],
      }
      continue
    }

    const pointPolicy = policy.points[pointId]
    if (!pointPolicy) {
      pushDiagnostic(diagnostics, {
        code: 'OBSERVABILITY_INSUFFICIENT',
        at: item.observedAt,
        message: `点位 ${pointId} 缺少解释策略，无法确认逻辑变化`,
        evidenceEventIds: [item.eventId],
      })
      continue
    }

    state.lastObservedAt = Math.max(state.lastObservedAt ?? item.observedAt, item.observedAt)

    // 质量不可用：逻辑值置未知，清除待确认
    if (item.quality === 'bad') {
      state.levels[pointId] = {
        value: null,
        numberValue: null,
        enumValue: null,
        kind: item.numberValue != null ? 'number' : item.enumValue != null ? 'enum' : 'boolean',
        at: item.observedAt,
        quality: 'bad',
        evidenceEventIds: [item.eventId],
        }
      delete state.pending[pointId]
      pushDiagnostic(diagnostics, {
        code: 'SIGNAL_QUALITY_BAD',
        at: item.observedAt,
        message: `点位 ${pointId} 事件质量 bad，逻辑值不可用于判定`,
        evidenceEventIds: [item.eventId],
      })
      continue
    }

    // snapshot：只建立/恢复基线
    if (item.origin === 'snapshot') {
      state.levels[pointId] = {
        value: item.level,
        numberValue: null,
        enumValue: null,
        kind: 'boolean',
        at: item.observedAt,
        quality: item.quality,
        evidenceEventIds: [item.eventId],
      }
      delete state.pending[pointId]
      // F02/F08：快照作为"基线事实"进入条件层时序（不产生方向、不激活）
      emit(pointId, item.level, item.observedAt, item.observedAt, true, item.quality, [item.eventId], pointPolicy.sampleMode, 'snapshot')
      pushDiagnostic(diagnostics, {
        code: 'SNAPSHOT_BASELINE_ESTABLISHED',
        at: item.observedAt,
        message: `点位 ${pointId} 快照建立电平基线=${item.level}`,
        evidenceEventIds: [item.eventId],
      })
      pushDiagnostic(diagnostics, {
        code: 'SNAPSHOT_DOES_NOT_ACTIVATE',
        at: item.observedAt,
        message: '快照不产生有效边沿，不得用于启动动作/周期',
        evidenceEventIds: [item.eventId],
      })
      continue
    }

    const current = state.levels[pointId]?.value ?? null
    const pending = state.pending[pointId]
    const requiredStableMs = pointPolicy.debounceMs

    // 非交替边沿（连续两次相同电平）不产生第二个事实
    if (current !== null && current === item.level && pending === undefined) {
      pushDiagnostic(diagnostics, {
        code: 'NON_ALTERNATING_EDGE_SUPPRESSED',
        at: item.observedAt,
        message: `点位 ${pointId} 在电平 ${item.level} 上重复出现边沿，已抑制（不制造第二段动作）`,
        evidenceEventIds: [item.eventId],
      })
      state.levels[pointId] = { value: item.level, numberValue: null, enumValue: null, kind: 'boolean', at: item.observedAt, quality: item.quality, evidenceEventIds: [item.eventId] }
      continue
    }

    // 人工采样永远无法证明边沿稳定：先于 confirmNow 判定
    if (pointPolicy.sampleMode === 'manual') {
      emit(pointId, item.level, item.observedAt, item.observedAt, false, item.quality, [item.eventId], 'manual')
      state.levels[pointId] = { value: item.level, numberValue: null, enumValue: null, kind: 'boolean', at: item.observedAt, quality: item.quality, evidenceEventIds: [item.eventId] }
      pushDiagnostic(diagnostics, {
        code: 'MANUAL_SAMPLING_NO_TRANSITION_PROOF',
        at: item.observedAt,
        message: `点位 ${pointId} 为人工采样，无法证明边沿稳定；该逻辑事件不可激活`,
        evidenceEventIds: [item.eventId],
      })
      continue
    }

    const confirmNow = requiredStableMs === 0 || pointPolicy.sampleMode === 'edge-interrupt'
    const confirmedAtOf = (rawAt: number) =>
      policy.timestampPolicy === 'raw-observed' ? rawAt : item.observedAt

    if (pending !== undefined) {
      if (pending.level !== item.level) {
        // 回跳：丢弃待确认，不产生任何有效边沿
        delete state.pending[pointId]
        pushDiagnostic(diagnostics, {
          code: 'DEBOUNCE_SUPPRESSED',
          at: item.observedAt,
          message: `点位 ${pointId} 在 ${requiredStableMs}ms 去抖窗口内回跳，已抑制该次变化`,
          evidenceEventIds: [pending.evidenceEventId, item.eventId],
        })
        // 回跳后的电平作为新的候选（仍需去抖确认）
        if (pointPolicy.sampleMode === 'polling') {
          state.pending[pointId] = {
            pointId,
            level: item.level,
            rawObservedAt: item.observedAt,
            evidenceEventId: item.eventId,
            requiredStableMs,
          }
          pushDiagnostic(diagnostics, {
            code: 'DEBOUNCE_PENDING',
            at: item.observedAt,
            message: `点位 ${pointId} 新电平待确认（需再观测 ≥${requiredStableMs}ms）`,
            evidenceEventIds: [item.eventId],
          })
        } else {
          emit(pointId, item.level, item.observedAt, item.observedAt, true, item.quality, [item.eventId], pointPolicy.sampleMode)
          state.levels[pointId] = { value: item.level, numberValue: null, enumValue: null, kind: 'boolean', at: item.observedAt, quality: item.quality, evidenceEventIds: [item.eventId] }
        }
        continue
      }
      const stableMs = item.observedAt - pending.rawObservedAt
      if (stableMs >= pending.requiredStableMs) {
        delete state.pending[pointId]
        emit(
          pointId,
          pending.level,
          pending.rawObservedAt,
          confirmedAtOf(pending.rawObservedAt),
          true,
          item.quality,
          [pending.evidenceEventId, item.eventId],
          pointPolicy.sampleMode,
        )
        state.levels[pointId] = {
          value: pending.level,
          numberValue: null,
          enumValue: null,
          kind: 'boolean',
          at: pending.rawObservedAt,
          quality: item.quality,
          evidenceEventIds: [pending.evidenceEventId, item.eventId],
        }
        pushDiagnostic(diagnostics, {
          code: 'DEBOUNCE_CONFIRMED',
          at: item.observedAt,
          message: `点位 ${pointId} 电平 ${pending.level} 连续 ${stableMs}ms 稳定，确认逻辑变化`,
          evidenceEventIds: [pending.evidenceEventId, item.eventId],
        })
      } else {
        pushDiagnostic(diagnostics, {
          code: 'DEBOUNCE_PENDING',
          at: item.observedAt,
          message: `点位 ${pointId} 稳定 ${stableMs}ms < ${pending.requiredStableMs}ms，仍在待确认`,
          evidenceEventIds: [item.eventId],
        })
      }
      continue
    }

    if (confirmNow) {
      emit(pointId, item.level, item.observedAt, confirmedAtOf(item.observedAt), true, item.quality, [item.eventId], pointPolicy.sampleMode)
      state.levels[pointId] = { value: item.level, numberValue: null, enumValue: null, kind: 'boolean', at: item.observedAt, quality: item.quality, evidenceEventIds: [item.eventId] }
      continue
    }

    // polling + 去抖窗口：必须再观测到相同电平并满足时长
    state.pending[pointId] = {
      pointId,
      level: item.level,
      rawObservedAt: item.observedAt,
      evidenceEventId: item.eventId,
      requiredStableMs,
    }
    pushDiagnostic(diagnostics, {
      code: 'DEBOUNCE_PENDING',
      at: item.observedAt,
      message: `点位 ${pointId} 电平 ${item.level} 待确认（轮询采样需 ≥${requiredStableMs}ms 再观测）`,
      evidenceEventIds: [item.eventId],
    })
  }

  // 陈旧与未闭合缺口的不可判定范围（供条件求值使用）
  const uncertaintyRanges: { pointId: string; fromAt: number; toAt: number | null; reason: string }[] = []
  for (const [pointId, level] of Object.entries(state.levels)) {
    const staleFrom = (level.at ?? options.evaluationAt) + policy.staleAfterMs
    if (options.evaluationAt > staleFrom) {
      uncertaintyRanges.push({ pointId, fromAt: staleFrom, toAt: null, reason: 'SIGNAL_STALE' })
      pushDiagnostic(diagnostics, {
        code: 'SIGNAL_STALE',
        at: options.evaluationAt,
        message: `点位 ${pointId} 逻辑值已陈旧（>${policy.staleAfterMs}ms），判定为 UNKNOWN`,
      })
    }
  }
  for (const gap of state.gaps) {
    if (gap.toAt === null) {
      uncertaintyRanges.push({ pointId: '*', fromAt: gap.fromAt, toAt: null, reason: 'GAP_OPEN' })
    }
  }

  state.diagnostics = [...state.diagnostics, ...diagnostics]
  return { logicalEvents, diagnostics, uncertaintyRanges, nextState: state }
}
