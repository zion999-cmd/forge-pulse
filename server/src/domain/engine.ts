import type { CommRuntime, EquipmentConfig, EquipmentEvent, EquipmentRuntime, SignalPointConfig } from '../../../src/models/types'
import { deriveEquipment } from '../../../src/models/derive'
import { deriveCommFromEvents, sortEventsDeterministic } from '../../../src/models/contract'

/**
 * 规则计算唯一入口。
 *
 * 前端（MockEquipmentProvider）与后端（IngestionService / API）都调用这里的
 * 同一条链路：sortEventsDeterministic → deriveCommFromEvents → deriveEquipment。
 *
 * 禁止在服务端另写一套阶段/周期算法——这是 P002 §4「单一计算口径」的落地点。
 */
export interface EngineInput {
  config: EquipmentConfig
  points: SignalPointConfig[]
  events: EquipmentEvent[]
  /** 求值时刻：历史重放时传事件时间的上界，实时时传当前时间 */
  now: number
  bucketMs?: number
}

export interface EngineResult {
  runtime: EquipmentRuntime
  comm: CommRuntime
  /** 输入是否发生乱序（用于诊断，不修改事实） */
  outOfOrder: EquipmentEvent[]
}

export function computeRuntime(input: EngineInput): EngineResult {
  const events = sortEventsDeterministic(input.events)
  const comm = deriveCommFromEvents(events, input.config.id, input.now, input.now)
  const runtime = deriveEquipment({
    config: input.config,
    points: input.points,
    events,
    comm,
    now: input.now,
    bucketMs: input.bucketMs ?? 5 * 60 * 1000,
  })
  const outOfOrder: EquipmentEvent[] = []
  let max = Number.NEGATIVE_INFINITY
  for (const ev of input.events) {
    const t = ev.observedAt ?? ev.ts
    if (t < max) outOfOrder.push(ev)
    else max = t
  }
  return { runtime, comm, outOfOrder }
}

/** 由配置 + 事件构造派生快照（不落库），供测试与 API 复用 */
export function computeSnapshot(config: EquipmentConfig, events: EquipmentEvent[], now: number): EngineResult {
  return computeRuntime({ config, points: config.points, events, now })
}

export interface RuleTimelineSegment {
  from: number
  to: number | null
  ruleVersionId: string
  rule: EquipmentConfig['rule']
}

/**
 * 按规则版本时间线计算（唯一实现，ingest 与 replay 共用）：
 *  - 每个版本区间用**当时的规则**跑同一套 derive；
 *  - 周期/阶段按"起点所在区间"归属，跨版本周期不会套用最新版本；
 *  - 状态取最后一个区间（当前生效版本）。
 */
export function computeWithRuleTimeline(
  config: EquipmentConfig,
  events: EquipmentEvent[],
  now: number,
  timeline: RuleTimelineSegment[] = [],
): EngineResult {
  const segments = timeline.filter((t) => t.rule.type !== 'unconfigured')
  if (segments.length === 0) return computeSnapshot(config, events, now)
  // 只有一段时也必须使用**该段自己的规则**（config.rule 可能已是更新的版本）
  if (segments.length === 1) {
    return computeSnapshot({ ...config, rule: segments[0].rule }, events, now)
  }

  const sorted = [...segments].sort((a, b) => a.from - b.from)
  const cycles: EquipmentRuntime['cycles'] = []
  const phases: EquipmentRuntime['phases'] = []
  const anomalies: EquipmentRuntime['anomalies'] = []
  let lastRuntime: EquipmentRuntime | null = null
  let comm: CommRuntime | null = null

  for (const [index, segment] of sorted.entries()) {
    const segmentConfig: EquipmentConfig = { ...config, rule: segment.rule }
    const snapshot = computeSnapshot(segmentConfig, events, now)
    const from = segment.from
    const to = segment.to ?? Number.POSITIVE_INFINITY
    const nextFrom = sorted[index + 1]?.from ?? Number.POSITIVE_INFINITY
    const upper = Math.min(to, nextFrom)
    for (const cycle of snapshot.runtime.cycles) {
      if (cycle.startAt >= from && cycle.startAt < upper) cycles.push(cycle)
    }
    for (const phase of snapshot.runtime.phases) {
      if (phase.enteredAt >= from && phase.enteredAt < upper) phases.push(phase)
    }
    anomalies.push(...snapshot.runtime.anomalies)
    lastRuntime = snapshot.runtime
    comm = snapshot.comm
  }

  if (!lastRuntime || !comm) return computeSnapshot(config, events, now)

  const seen = new Set<string>()
  const dedupedAnomalies = anomalies.filter((a) => (seen.has(a.id) ? false : (seen.add(a.id), true)))

  return {
    runtime: {
      ...lastRuntime,
      cycles: [...cycles].sort((a, b) => b.startAt - a.startAt),
      phases,
      anomalies: dedupedAnomalies.sort((a, b) => b.ts - a.ts),
    },
    comm,
    outOfOrder: [],
  }
}
