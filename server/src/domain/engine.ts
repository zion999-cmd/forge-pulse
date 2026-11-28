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
