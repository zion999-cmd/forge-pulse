import type { CommEvent, EquipmentConfig, EquipmentEvent, SignalEvent } from '../../../src/models/types'
import { signalDedupeKey } from '../../../src/models/contract'
import { createRng, seedHistoryEvents } from '../../../src/mock/simulators'

/**
 * P002 验证夹具：已知事件序列。
 *
 * 所有时间均为固定常量（不依赖 Date.now），保证同一输入重复运行得到相同结果。
 * 事件结构即前端 Mock Provider 产出的结构，因此夹具与真实链路同构。
 */

/** 固定基准时刻：2025-11-24T05:20:00Z */
export const T0 = 1_764_000_000_000

export function signal(
  config: EquipmentConfig,
  channel: string,
  level: 0 | 1,
  ts: number,
  quality: 'good' | 'uncertain' | 'bad' = 'good',
): SignalEvent {
  const point = config.points.find((p) => p.channel === channel)
  if (!point) throw new Error(`设备 ${config.id} 无通道 ${channel}`)
  const edge = level === 1 ? 'rising' : 'falling'
  return {
    id: `sig-${config.id}-${point.channel}-${ts}`,
    equipmentId: config.id,
    ts,
    observedAt: ts,
    receivedAt: ts + 40,
    source: 'mock',
    quality,
    kind: 'signal',
    pointId: point.id,
    channel: point.channel,
    level,
    edge,
    dedupeKey: signalDedupeKey({ equipmentId: config.id, pointId: point.id, observedAt: ts, edge, level }),
    collectorId: 'fixture',
  }
}

export function comm(
  config: EquipmentConfig,
  ts: number,
  status: 'online' | 'offline' | 'degraded',
  detail: string,
): CommEvent {
  return {
    id: `comm-${config.id}-${ts}-${status}`,
    equipmentId: config.id,
    ts,
    observedAt: ts,
    receivedAt: ts + 40,
    source: 'mock',
    quality: 'good',
    kind: 'comm',
    status,
    detail,
  }
}

/* ------------------------------------------------------------------ */
/* 夹具定义                                                            */
/* ------------------------------------------------------------------ */

/** 压力机正常一次完整动作：下压 → 到底 → 回位 → 复位 */
export function pressNominal(config: EquipmentConfig, t0 = T0): { events: EquipmentEvent[]; expected: { start: number; bottom: number; end: number } } {
  const start = t0
  const bottom = t0 + 1200
  const release = t0 + 1800
  const end = t0 + 2300
  return {
    events: [
      signal(config, 'DI-01', 1, start),
      signal(config, 'DI-02', 1, bottom),
      signal(config, 'DI-02', 0, release),
      signal(config, 'DI-01', 0, end),
    ],
    expected: { start, bottom, end },
  }
}

/** 压力机缺“到底”信号：下压后直接复位 → 不完整周期 + PRESS_NO_BOTTOM */
export function pressMissingBottom(config: EquipmentConfig, t0 = T0): EquipmentEvent[] {
  return [signal(config, 'DI-01', 1, t0), signal(config, 'DI-01', 0, t0 + 3000)]
}

/** 对焊机一次正常焊接：焊弧上升沿 → 下降沿 */
export function welderNominal(config: EquipmentConfig, t0 = T0): { events: EquipmentEvent[]; durationMs: number } {
  const durationMs = 800
  return {
    events: [signal(config, 'DI-01', 1, t0), signal(config, 'DI-01', 0, t0 + durationMs)],
    durationMs,
  }
}

/** 对焊机超限焊接（规则上限 1500ms） */
export function welderTooLong(config: EquipmentConfig, t0 = T0): { events: EquipmentEvent[]; durationMs: number } {
  const durationMs = 2600
  return {
    events: [signal(config, 'DI-01', 1, t0), signal(config, 'DI-01', 0, t0 + durationMs)],
    durationMs,
  }
}

/** 通信中断与恢复：缺口内无任何信号，恢复后继续采集 */
export function commInterruption(
  config: EquipmentConfig,
  t0 = T0,
): { events: EquipmentEvent[]; offlineAt: number; onlineAt: number; gapFrom: number; gapTo: number } {
  const offlineAt = t0 + 500
  const onlineAt = t0 + 5000
  return {
    events: [
      signal(config, 'DI-01', 1, t0),
      signal(config, 'DI-01', 0, t0 + 400),
      comm(config, offlineAt, 'offline', '连接超时：连续 3 次无响应（夹具）'),
      comm(config, onlineAt, 'online', 'Modbus TCP 连接恢复，轮询正常（夹具）'),
      signal(config, 'DI-01', 1, onlineAt + 300),
      signal(config, 'DI-01', 0, onlineAt + 700),
    ],
    offlineAt,
    onlineAt,
    gapFrom: offlineAt,
    gapTo: onlineAt,
  }
}

/**
 * 使用现有 Mock 模拟器产出的长时间序列（确定性种子），
 * 用于"同一事件序列重复计算一致"与大样本重算验证。
 */
export function seededHistory(config: EquipmentConfig, from: number, to: number, seed = 424242): EquipmentEvent[] {
  const rng = createRng(seed)
  return seedHistoryEvents(config, from, to, rng).map((ev) => ({
    ...ev,
    id: `${ev.id}-fx`,
    observedAt: ev.ts,
    receivedAt: ev.ts + 30,
    collectorId: 'fixture',
    dedupeKey: signalDedupeKey({
      equipmentId: ev.equipmentId,
      pointId: ev.pointId,
      observedAt: ev.ts,
      edge: ev.edge,
      level: ev.level,
    }),
  }))
}

/** 确定性洗牌（用于乱序投递验证，不引入随机源） */
export function shuffleDeterministic<T>(items: T[], seed = 7): T[] {
  const out = [...items]
  let s = seed
  for (let i = out.length - 1; i > 0; i--) {
    s = (s * 1103515245 + 12345) & 0x7fffffff
    const j = s % (i + 1)
    ;[out[i], out[j]] = [out[j], out[i]]
  }
  return out
}
