/**
 * P010 · W2 设备运营状态（Operating State）
 *
 * 强制约束：
 *  - 运行状态与工艺阶段（Phase/Action/Cycle）**分离**：本模块只消费 W1 业务事实，
 *    不读取 `process_derived_revision` 或 P008 派生结果，也不把动作阶段当运行状态；
 *  - 冲突按 W1 已批准的 `ConflictPolicy` 裁决；无批准策略或裁决不明 → `UNKNOWN`/`UNRESOLVED`；
 *  - 缺口、陈旧、仅 DRAFT 证据 → `UNKNOWN`，绝不猜测 RUNNING；
 *  - 输出显式携带证据事实 ID、完整度与评价状态（两维，与 P008 一致）。
 */

import {
  classifyOverlaps,
  type BusinessFactEnvelope,
  type ConflictPolicy,
  type OperatingStateValue,
} from './facts'

export interface TimeGap {
  fromAt: number
  toAt: number | null
}

export interface OperatingStateInterval {
  startAt: number
  /** `null` = 在该窗口内未闭合 */
  endAt: number | null
  state: OperatingStateValue
  source: 'FACT' | 'CONFLICT_UNRESOLVED' | 'NO_TRUSTED_SOURCE' | 'STALE' | 'GAP'
  completeness: 'complete' | 'incomplete' | 'unknown'
  evaluation: 'ok' | 'anomaly' | 'undetermined'
  factIds: readonly string[]
  reason: string
}

export interface OperatingStateDerivation {
  intervals: readonly OperatingStateInterval[]
  unresolved: readonly { startAt: number; endAt: number; factIds: readonly string[]; reason: string }[]
  diagnostics: readonly { code: string; at: number; message: string }[]
}

export interface DeriveOperatingStateInput {
  equipmentId: string
  window: { from: number; to: number }
  facts: readonly BusinessFactEnvelope[]
  policy?: ConflictPolicy | null
  gaps?: readonly TimeGap[]
  /** 超过该时长没有新的已确认状态证据 → 视为陈旧 */
  staleAfterMs?: number
}

const stateOf = (fact: BusinessFactEnvelope): OperatingStateValue => {
  const value = (fact.payload as Record<string, unknown>).state
  return (typeof value === 'string' ? value : 'UNKNOWN') as OperatingStateValue
}

const toEnd = (fact: BusinessFactEnvelope): number => fact.effectiveTo ?? Number.POSITIVE_INFINITY

function gapIntersects(gaps: readonly TimeGap[], from: number, to: number): boolean {
  return gaps.some((gap) => {
    const end = gap.toAt ?? Number.POSITIVE_INFINITY
    return from < end && gap.fromAt < to
  })
}

/**
 * 从业务事实派生运行状态区间。
 *
 * 只采纳 `kind='operating.state'` 且 `status` 为 `CONFIRMED` 的事实作为可信来源；
 * DRAFT 事实只用于"存在证据但不合格"的判定（→ UNKNOWN + NO_TRUSTED_SOURCE）。
 */
export function deriveOperatingState(input: DeriveOperatingStateInput): OperatingStateDerivation {
  const windowFrom = input.window.from
  const windowTo = input.window.to
  const staleAfterMs = input.staleAfterMs ?? 5 * 60_000

  const stateFacts = input.facts
    .filter((fact) => fact.kind === 'operating.state' && fact.equipmentId === input.equipmentId)
    .filter((fact) => fact.status === 'CONFIRMED' || fact.status === 'DRAFT')
    .filter((fact) => fact.effectiveFrom < windowTo && toEnd(fact) > windowFrom)

  // 边界集合：窗口端点 + 事实端点 + 缺口端点
  const boundaries = new Set<number>([windowFrom, windowTo])
  for (const fact of stateFacts) {
    boundaries.add(Math.max(windowFrom, fact.effectiveFrom))
    if (fact.effectiveTo !== null) boundaries.add(Math.min(windowTo, fact.effectiveTo))
  }
  for (const gap of input.gaps ?? []) {
    if (gap.fromAt > windowFrom && gap.fromAt < windowTo) boundaries.add(gap.fromAt)
    if (gap.toAt !== null && gap.toAt > windowFrom && gap.toAt < windowTo) boundaries.add(gap.toAt)
  }
  const points = [...boundaries].sort((a, b) => a - b)

  const intervals: OperatingStateInterval[] = []
  const unresolved: { startAt: number; endAt: number; factIds: readonly string[]; reason: string }[] = []
  const diagnostics: { code: string; at: number; message: string }[] = []

  for (let i = 0; i < points.length - 1; i += 1) {
    const startAt = points[i]
    const endAt = points[i + 1]
    if (endAt <= startAt) continue

    const covering = stateFacts.filter((fact) => fact.effectiveFrom <= startAt && toEnd(fact) >= endAt)
    const confirmed = covering.filter((fact) => fact.status === 'CONFIRMED')

    if (covering.length === 0) {
      intervals.push({
        startAt,
        endAt,
        state: 'UNKNOWN',
        source: 'NO_TRUSTED_SOURCE',
        completeness: 'unknown',
        evaluation: 'undetermined',
        factIds: [],
        reason: '该区间没有任何运行状态业务事实',
      })
      continue
    }
    if (confirmed.length === 0) {
      intervals.push({
        startAt,
        endAt,
        state: 'UNKNOWN',
        source: 'NO_TRUSTED_SOURCE',
        completeness: 'unknown',
        evaluation: 'undetermined',
        factIds: covering.map((fact) => fact.factId),
        reason: '仅有未确认(DRAFT)的状态事实，不得据此认定运行状态',
      })
      continue
    }

    // 冲突判定（W1 已批准策略）
    const overlaps = classifyOverlaps(confirmed, input.policy ?? null)
    const unresolvedHere = overlaps.filter((entry) => entry.state === 'UNRESOLVED_CONFLICT')
    if (unresolvedHere.length > 0) {
      const factIds = [...new Set(unresolvedHere.flatMap((entry) => entry.factIds))]
      intervals.push({
        startAt,
        endAt,
        state: 'UNKNOWN',
        source: 'CONFLICT_UNRESOLVED',
        completeness: 'unknown',
        evaluation: 'undetermined',
        factIds,
        reason: `来源冲突未裁决：${unresolvedHere[0].reason}`,
      })
      unresolved.push({ startAt, endAt, factIds, reason: unresolvedHere[0].reason })
      continue
    }

    // 依裁决结果确定权威事实：被裁决为输家的事实不再参与取值
    const loserIds = new Set(
      overlaps
        .filter((entry) => entry.state === 'POLICY_RESOLVED' && entry.winnerFactId)
        .flatMap((entry) => entry.factIds.filter((id) => id !== entry.winnerFactId)),
    )
    const authoritative = confirmed.filter((fact) => !loserIds.has(fact.factId))
    const distinctStates = new Set(authoritative.map(stateOf))
    if (distinctStates.size > 1) {
      intervals.push({
        startAt,
        endAt,
        state: 'UNKNOWN',
        source: 'CONFLICT_UNRESOLVED',
        completeness: 'unknown',
        evaluation: 'undetermined',
        factIds: authoritative.map((fact) => fact.factId),
        reason: `多来源状态不一致且无法唯一裁决：${[...distinctStates].join('/')}`,
      })
      unresolved.push({
        startAt,
        endAt,
        factIds: authoritative.map((fact) => fact.factId),
        reason: '多来源状态不一致且无法唯一裁决',
      })
      continue
    }

    // 只看最新一条已确认事实（后生效覆盖先前，避免把旧事实当当前状态）
    const latest = authoritative.reduce((prev, fact) => (fact.effectiveFrom >= prev.effectiveFrom ? fact : prev))
    const gapHit = gapIntersects(input.gaps ?? [], startAt, endAt)
    // 陈旧仅适用于**开区间**状态声明：显式 [from,to) 事实本身已声明整段状态
    const stale =
      latest.effectiveTo === null && latest.confirmedAt !== null && endAt - latest.confirmedAt > staleAfterMs

    if (gapHit) {
      intervals.push({
        startAt,
        endAt,
        state: 'UNKNOWN',
        source: 'GAP',
        completeness: 'incomplete',
        evaluation: 'undetermined',
        factIds: [latest.factId],
        reason: '该区间与数据缺口相交，状态不可信',
      })
      diagnostics.push({ code: 'STATE_GAP_INTERVAL', at: startAt, message: '状态区间与缺口相交 → UNKNOWN' })
      continue
    }
    if (stale) {
      intervals.push({
        startAt,
        endAt,
        state: 'UNKNOWN',
        source: 'STALE',
        completeness: 'unknown',
        evaluation: 'undetermined',
        factIds: [latest.factId],
        reason: `状态事实陈旧（>${staleAfterMs}ms 未更新）`,
      })
      diagnostics.push({ code: 'STATE_STALE', at: startAt, message: '状态事实陈旧 → UNKNOWN' })
      continue
    }

    intervals.push({
      startAt,
      endAt,
      state: stateOf(latest),
      source: 'FACT',
      completeness: 'complete',
      evaluation: stateOf(latest) === 'UNKNOWN' ? 'undetermined' : 'ok',
      factIds: authoritative.map((fact) => fact.factId),
      reason: `来源 ${latest.source}`,
    })
  }

  return { intervals: mergeAdjacent(intervals), unresolved, diagnostics }
}

/** 相邻同值区间合并（保持半开区间语义） */
function mergeAdjacent(intervals: readonly OperatingStateInterval[]): OperatingStateInterval[] {
  const merged: OperatingStateInterval[] = []
  for (const interval of intervals) {
    const previous = merged[merged.length - 1]
    if (
      previous &&
      previous.endAt === interval.startAt &&
      previous.state === interval.state &&
      previous.completeness === interval.completeness &&
      previous.evaluation === interval.evaluation
    ) {
      merged[merged.length - 1] = {
        ...previous,
        endAt: interval.endAt,
        factIds: [...new Set([...previous.factIds, ...interval.factIds])],
      }
      continue
    }
    merged.push({ ...interval })
  }
  return merged
}
