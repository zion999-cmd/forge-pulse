/**
 * P010 · W2 停机事件与原因
 *
 * 强制约束（P010 §5.2）：
 *  - **候选**停机（由状态区间派生）与**已确认**停机是两个不同事实，不自动升级；
 *  - 原因未确认时保持 `UNKNOWN`，绝不自动归为 FAULT/故障；
 *  - 已确认停机与运行状态矛盾时保留冲突证据，不静默择一；
 *  - 重叠停机按 W1 冲突策略裁决，未裁决 → UNRESOLVED。
 */

import { classifyOverlaps, type BusinessFactEnvelope, type ConflictPolicy } from './facts'
import type { OperatingStateInterval } from './operatingState'

export type LossCategory = 'PLANNED' | 'UNPLANNED' | 'SPEED' | 'QUALITY' | 'UNKNOWN'

export interface DowntimeCandidate {
  startAt: number
  endAt: number | null
  derivedFrom: 'STATE'
  state: 'STOPPED' | 'FAULT'
  durationMs: number
  /** 候选恒为未确认：必须经人工或可信外部来源确认 */
  confirmed: false
  factIds: readonly string[]
  note: string
}

export interface ConfirmedDowntime {
  startAt: number
  endAt: number | null
  reasonRef: string | null
  lossCategory: LossCategory
  factIds: readonly string[]
  confirmedBy: string
  confirmedAt: number
  status: 'CONFIRMED'
}

export interface DowntimeResolution {
  candidates: readonly DowntimeCandidate[]
  confirmed: readonly ConfirmedDowntime[]
  /** 已确认停机与运行状态互相矛盾的部分（保留证据，不自动择一） */
  conflicts: readonly { from: number; to: number; stateFactIds: readonly string[]; downtimeFactIds: readonly string[]; reason: string }[]
  unresolved: readonly { factIds: readonly string[]; reason: string }[]
  diagnostics: readonly { code: string; at: number; message: string }[]
}

/** 由运行状态区间派生**候选**停机（STOPPED/FAULT）；不确认、不改状态 */
export function deriveDowntimeCandidates(
  intervals: readonly OperatingStateInterval[],
  options: { minDurationMs?: number } = {},
): DowntimeCandidate[] {
  const minDurationMs = options.minDurationMs ?? 60_000
  return intervals
    .filter((interval) => interval.state === 'STOPPED' || interval.state === 'FAULT')
    .filter((interval) => interval.completeness === 'complete')
    .filter((interval) => interval.endAt !== null && interval.endAt - interval.startAt >= minDurationMs)
    .map((interval) => ({
      startAt: interval.startAt,
      endAt: interval.endAt,
      derivedFrom: 'STATE' as const,
      state: interval.state as 'STOPPED' | 'FAULT',
      durationMs: (interval.endAt as number) - interval.startAt,
      confirmed: false as const,
      factIds: interval.factIds,
      note: '候选停机：需人工或可信来源确认原因',
    }))
}

/**
 * 合并候选与已确认停机事实，产出可发布的停机事实视图。
 *
 * 关键规则：
 *  - 候选**永不**进入 `confirmed`（即使持续时间很长）；
 *  - 已确认事实缺少 `reasonRef` → `reasonRef=null` + `lossCategory=UNKNOWN`；
 *  - 已确认停机与处于 RUNNING 的状态区间相交 → 记录冲突证据；
 *  - 已确认停机之间重叠 → W1 策略裁决，未裁决进 `unresolved`。
 */
export function resolveDowntime(input: {
  equipmentId: string
  candidates: readonly DowntimeCandidate[]
  facts: readonly BusinessFactEnvelope[]
  stateIntervals?: readonly OperatingStateInterval[]
  policy?: ConflictPolicy | null
  window?: { from: number; to: number }
}): DowntimeResolution {
  const window = input.window
  const downtimeFacts = input.facts
    .filter((fact) => fact.kind === 'downtime.event' && fact.equipmentId === input.equipmentId)
    .filter((fact) => (window ? fact.effectiveFrom < window.to && (fact.effectiveTo ?? Number.POSITIVE_INFINITY) > window.from : true))

  const confirmedFacts = downtimeFacts.filter((fact) => fact.status === 'CONFIRMED')
  const drafts = downtimeFacts.filter((fact) => fact.status === 'DRAFT')

  const diagnostics: { code: string; at: number; message: string }[] = []
  const unresolved: { factIds: readonly string[]; reason: string }[] = []
  const conflicts: { from: number; to: number; stateFactIds: readonly string[]; downtimeFactIds: readonly string[]; reason: string }[] = []

  if (drafts.length > 0) {
    diagnostics.push({
      code: 'DOWNTIME_DRAFT_IGNORED',
      at: drafts[0].effectiveFrom,
      message: `${drafts.length} 条未确认停机事实不参与发布`,
    })
  }

  // 重叠停机按 W1 策略裁决
  const overlaps = classifyOverlaps(confirmedFacts, input.policy ?? null)
  const unresolvedOverlaps = overlaps.filter((entry) => entry.state === 'UNRESOLVED_CONFLICT')
  for (const overlap of unresolvedOverlaps) {
    unresolved.push({ factIds: overlap.factIds, reason: overlap.reason })
  }
  const loserIds = new Set(
    overlaps
      .filter((entry) => entry.state === 'POLICY_RESOLVED' && entry.winnerFactId)
      .flatMap((entry) => entry.factIds.filter((id) => id !== entry.winnerFactId)),
  )

  const confirmed: ConfirmedDowntime[] = confirmedFacts
    .filter((fact) => !loserIds.has(fact.factId))
    .filter(
      (fact) =>
        !unresolvedOverlaps.some((overlap) => overlap.factIds.includes(fact.factId)),
    )
    .map((fact) => {
      const payload = fact.payload as Record<string, unknown>
      const reasonRef = typeof payload.reasonRef === 'string' && payload.reasonRef.trim().length > 0 ? payload.reasonRef : null
      const lossCategory = (typeof payload.lossCategory === 'string' ? payload.lossCategory : 'UNKNOWN') as LossCategory
      // 无原因时不得携带具体损失分类（避免"未确认原因却被归为故障"）
      const effectiveCategory: LossCategory = reasonRef === null ? 'UNKNOWN' : lossCategory
      return {
        startAt: fact.effectiveFrom,
        endAt: fact.effectiveTo,
        reasonRef,
        lossCategory: effectiveCategory,
        factIds: [fact.factId],
        confirmedBy: fact.confirmedBy ?? '',
        confirmedAt: fact.confirmedAt ?? 0,
        status: 'CONFIRMED' as const,
      }
    })

  // 已确认停机 vs 运行状态矛盾检测
  for (const downtime of confirmed) {
    const downtimeEnd = downtime.endAt ?? Number.POSITIVE_INFINITY
    for (const interval of input.stateIntervals ?? []) {
      const stateEnd = interval.endAt ?? Number.POSITIVE_INFINITY
      if (!(downtime.startAt < stateEnd && interval.startAt < downtimeEnd)) continue
      if (interval.state === 'RUNNING') {
        conflicts.push({
          from: Math.max(downtime.startAt, interval.startAt),
          to: Math.min(downtimeEnd, stateEnd),
          stateFactIds: interval.factIds,
          downtimeFactIds: downtime.factIds,
          reason: '已确认停机与 RUNNING 状态区间重叠：保留双方证据，需人工裁决',
        })
      }
    }
  }
  if (conflicts.length > 0) {
    diagnostics.push({ code: 'DOWNTIME_STATE_CONFLICT', at: conflicts[0].from, message: `${conflicts.length} 处停机与运行状态冲突` })
  }

  return {
    candidates: input.candidates,
    confirmed,
    conflicts,
    unresolved,
    diagnostics,
  }
}
