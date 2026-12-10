import type { EquipmentConfig, EquipmentEvent } from '../../../src/models/types'
import { sortEventsDeterministic } from '../../../src/models/contract'
import { computeWithRuleTimeline, type RuleTimelineSegment } from '../domain/engine'

/**
 * 增量派生的**唯一计算入口**。
 *
 * 关键约束（AGENTS.md §1）：周期/阶段/状态只能由 `derive.ts` 产出。本模块不实现第二套算法，
 * 而是复用 `computeWithRuleTimeline()`，只解决"给它多长的事件前缀"这个问题：
 *
 *  - 检查点保存「已处理水位」+「未闭合上下文事件」（从开放周期/开放阶段起点开始的事件尾巴）；
 *  - 增量运行时事件集合 = 上下文事件 + 水位之后的新事件；
 *  - 因为上下文起点不晚于任何仍可能变化的派生结构（开放周期、开放阶段、各点位最后一次电平），
 *    在同样的 `now` 下得到的结果与"全历史重放"逐字段一致（由 verify:p017.derive 逐字段证明）。
 *
 * 迟到事件：
 *  - 落在上下文区间内 → 直接并入上下文重算（有界）；
 *  - 早于上下文起点 → 返回 `needsFullRecompute`，由调用方走**受控全量重算**（不是日常路径）。
 */

export interface CheckpointState {
  /** 已处理水位（含）：事件时间 + 事件 id，用于处理相同时间戳 */
  coveredObservedAt: number
  coveredEventId: string
  /** 上下文起点（含）：不晚于任何未闭合派生结构 */
  contextFrom: number
  /** 上下文事件（已规范化、已排序） */
  contextEvents: EquipmentEvent[]
  /** 规则版本标识（时间线指纹）；变更触发受控重算 */
  ruleVersionId: string | null
}

export interface IncrementalInput {
  config: EquipmentConfig
  timeline: RuleTimelineSegment[]
  checkpoint: CheckpointState | null
  /** 本批新增事实（已按 observed_at 排序，可含与检查点相同时间戳的事件） */
  newEvents: EquipmentEvent[]
  now: number
  /**
   * 上下文最多允许携带的事件数。未闭合结构（周期/阶段）可能长期存在，
   * 所以不能用固定时长判断；用**事件数**上界保证单次任务有界，超过则走受控全量。
   */
  maxContextEvents?: number
  /**
   * 迟到宽限：上下文起点额外向前保留该时长，用于吸收**正常乱序到达**（采集/网络抖动）。
   * 这不是"假设周期都在窗口内结束"——周期/阶段的完整性由未闭合结构决定；
   * 宽限只减少无谓的全量重算，超出宽限的历史修正仍走受控全量。
   */
  lateGraceMs?: number
}

export interface IncrementalResult {
  cycles: ReturnType<typeof computeWithRuleTimeline>['runtime']['cycles']
  phases: ReturnType<typeof computeWithRuleTimeline>['runtime']['phases']
  runtime: ReturnType<typeof computeWithRuleTimeline>['runtime']
  comm: ReturnType<typeof computeWithRuleTimeline>['comm']
  outOfOrder: EquipmentEvent[]
  next: CheckpointState
  needsFullRecompute: boolean
  reason?: 'late-outside-context' | 'context-too-long' | 'no-checkpoint'
  /** 本次实际参与计算的事件数（性能与积压观测口径） */
  mergedEvents: number
  scannedNewEvents: number
}

const eventTs = (event: EquipmentEvent) => Number(event.observedAt ?? event.ts ?? 0)
const eventOrder = (event: EquipmentEvent) => `${String(eventTs(event)).padStart(16, '0')}|${event.id}`

/** 水位比较：与 loadEvents 的 `ORDER BY observed_at_ms, event_id` 完全一致 */
export function isAfterWatermark(event: EquipmentEvent, coveredObservedAt: number, coveredEventId: string): boolean {
  const ts = eventTs(event)
  if (ts > coveredObservedAt) return true
  if (ts < coveredObservedAt) return false
  return event.id > coveredEventId
}

function contextStartOf(runtime: { cycles: { startAt: number; endAt: number | null }[]; phases: { enteredAt: number; exitedAt: number | null }[] }): number | null {
  let from: number | null = null
  for (const cycle of runtime.cycles) {
    // 未闭合周期（endAt 为空）仍会被后续事件改写 → 必须从它的起点重放
    if (cycle.endAt == null) from = from == null ? cycle.startAt : Math.min(from, cycle.startAt)
  }
  for (const phase of runtime.phases) {
    if (phase.exitedAt == null) from = from == null ? phase.enteredAt : Math.min(from, phase.enteredAt)
  }
  return from
}

/**
 * 上下文事件集：`from` 之后的事件 + 每个点位在 `from` 之前的最后一次事件（决定初始电平）。
 * 这样即使没有任何开放结构，派生时的初始 level/quality 也与全历史一致。
 */
export function buildContext(events: EquipmentEvent[], from: number): EquipmentEvent[] {
  const sorted = sortEventsDeterministic(events)
  const tail = sorted.filter((event) => eventTs(event) >= from)
  const cutoff = tail.length > 0 ? eventTs(tail[0]) : Number.POSITIVE_INFINITY
  const lastBefore = new Map<string, EquipmentEvent>()
  for (const event of sorted) {
    if (eventTs(event) >= cutoff) break
    const key = event.kind === 'signal' ? String(event.pointId) : `system:${event.kind}`
    lastBefore.set(key, event)
  }
  // 只补"尾部事件集里没有覆盖到的点位"的最后一次事件，避免重复与顺序错乱
  const coveredPoints = new Set(
    tail.filter((event) => event.kind === 'signal').map((event) => String(event.pointId)),
  )
  const extra = [...lastBefore.entries()]
    .filter(([key]) => !coveredPoints.has(key))
    .map(([, event]) => event)
  return sortEventsDeterministic([...extra, ...tail])
}

export function deriveIncremental(input: IncrementalInput): IncrementalResult {
  const { config, timeline, checkpoint, newEvents, now } = input
  const maxContextEvents = input.maxContextEvents ?? 20_000
  const lateGraceMs = input.lateGraceMs ?? 120_000
  const empty = {
    cycles: [] as IncrementalResult['cycles'],
    phases: [] as IncrementalResult['phases'],
    mergedEvents: 0,
    scannedNewEvents: newEvents.length,
  }

  if (!checkpoint) {
    // 没有检查点 = 首次构建，必须由受控全量路径建立（不在采集热路径上隐式做全库重算）
    return {
      ...empty,
      runtime: null as never,
      comm: null as never,
      outOfOrder: [],
      next: { coveredObservedAt: 0, coveredEventId: '', contextFrom: 0, contextEvents: [], ruleVersionId: null },
      needsFullRecompute: true,
      reason: 'no-checkpoint',
    }
  }

  const late = newEvents.filter((event) => !isAfterWatermark(event, checkpoint.coveredObservedAt, checkpoint.coveredEventId))
  if (late.length > 0) {
    const earliestLate = Math.min(...late.map(eventTs))
    if (earliestLate < checkpoint.contextFrom) {
      // 迟到事件早于可安全重建的上下文 → 受控全量重算（不做固定回看时长的猜测）
      return {
        ...empty,
        runtime: null as never,
        comm: null as never,
        outOfOrder: late,
        next: checkpoint,
        needsFullRecompute: true,
        reason: 'late-outside-context',
      }
    }
  }

  // 上下文与迟到回读区间会重叠：按事件标识去重，保证同一事实只参与计算一次
  const byKey = new Map<string, EquipmentEvent>()
  for (const event of [...checkpoint.contextEvents, ...newEvents]) {
    const key = `${event.id}\u0000${event.dedupeKey ?? ''}`
    if (!byKey.has(key)) byKey.set(key, event)
  }
  const merged = sortEventsDeterministic([...byKey.values()])
  if (merged.length > maxContextEvents) {
    // 上下文异常膨胀（例如周期长期未闭合、长期无新事件）→ 受控全量重算，避免单次任务无界
    return {
      ...empty,
      runtime: null as never,
      comm: null as never,
      outOfOrder: [],
      next: checkpoint,
      needsFullRecompute: true,
      reason: 'context-too-long',
    }
  }

  const result = computeWithRuleTimeline(config, merged, now, timeline)
  const start = contextStartOf({ cycles: result.runtime.cycles, phases: result.runtime.phases })
  // 下一次上下文起点：未闭合结构起点（若有），否则用当前最后事件时间（各点位电平由 buildContext 补齐）
  const lastTs = merged.length > 0 ? Math.max(...merged.map(eventTs)) : now
  const nextFromRaw = start != null ? Math.min(start, lastTs) : lastTs
  const nextFrom = nextFromRaw - lateGraceMs
  const contextEvents = buildContext(merged, nextFrom)
  const last = contextEvents[contextEvents.length - 1]
  const sameTsLast = contextEvents.filter((event) => eventTs(event) === eventTs(last))
  const coveredEventId = sameTsLast.reduce((max, event) => (event.id > max ? event.id : max), '')

  return {
    cycles: result.runtime.cycles,
    phases: result.runtime.phases,
    runtime: result.runtime,
    comm: result.comm,
    outOfOrder: result.outOfOrder,
    next: {
      coveredObservedAt: last ? eventTs(last) : checkpoint.coveredObservedAt,
      coveredEventId: last ? coveredEventId : checkpoint.coveredEventId,
      contextFrom: nextFrom,
      contextEvents,
      ruleVersionId: checkpoint.ruleVersionId,
    },
    needsFullRecompute: false,
    mergedEvents: merged.length,
    scannedNewEvents: newEvents.length,
  }
}

export { eventOrder }
