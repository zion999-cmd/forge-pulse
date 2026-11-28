import type {
  DataQuality,
  EquipmentConfig,
  PressRuleConfig,
  SignalEvent,
  SignalPointConfig,
  WelderRuleConfig,
} from '../models/types'

export type Rng = () => number

/** mulberry32 —— 保证历史演示数据可复现 */
export function createRng(seed: number): Rng {
  let a = seed >>> 0
  return () => {
    a += 0x6d2b79f5
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const range = (rng: Rng, [min, max]: [number, number]) => min + rng() * (max - min)

export interface DeviceSink {
  /** 输出一个点位电平变化（edge 由 Provider 依据上一电平计算） */
  signal(pointId: string, level: 0 | 1, ts: number, quality?: DataQuality): void
  anomaly(input: {
    ts: number
    code: string
    message: string
    severity: 'warning' | 'error'
    quality?: DataQuality
  }): void
}

export interface DeviceSimulator {
  init(now: number): void
  tick(now: number): void
  /** 手动触发一次动作（演示面板） */
  trigger(now: number): void
  injectAnomaly(now: number): void
  setAnomalyMode(on: boolean): void
  /** 待机场景：完成当前动作后不再开始新动作 */
  setDraining(on: boolean, now: number): void
  snapshotState(): string
}

const onLevel = (p: SignalPointConfig): 0 | 1 => p.activeLevel
const offLevel = (p: SignalPointConfig): 0 | 1 => (p.activeLevel === 1 ? 0 : 1)

/* ------------------------------------------------------------------ */
/* 压力机模拟器                                                        */
/* ------------------------------------------------------------------ */

export function createPressSimulator(
  config: EquipmentConfig,
  sink: DeviceSink,
  rng: Rng,
): DeviceSimulator {
  const rule = config.rule as PressRuleConfig
  const timing = config.demo.timing
  const startPoint = config.points.find((p) => p.id === rule.startPointId)
  const endPoint = config.points.find((p) => p.id === rule.endPointId)
  if (!startPoint || !endPoint) throw new Error(`压力机 ${config.id} 缺少动作信号配置`)

  let phase: 'idle' | 'pressing' | 'bottom' | 'returning' = 'idle'
  let nextAt = Number.POSITIVE_INFINITY
  let anomalyMode = false
  /** 本周期是否人为缺失“到底”信号 */
  let dropBottom = false
  /** 手动注入时强制下一周期异常 */
  let forceAnomaly = false
  /** 待机：完成当前周期后停止 */
  let draining = false

  const startStroke = (now: number) => {
    sink.signal(startPoint.id, onLevel(startPoint), now)
    phase = 'pressing'
    dropBottom = forceAnomaly || (anomalyMode && rng() < 0.34)
    forceAnomaly = false
    const pressMs = dropBottom ? 5200 + rng() * 2200 : range(rng, timing.pressMs)
    nextAt = now + pressMs
  }

  return {
    init(now) {
      nextAt = now + range(rng, timing.idleMs) * 0.35
    },
    tick(now) {
      if (now < nextAt) return
      if (draining && phase === 'idle') {
        nextAt = Number.POSITIVE_INFINITY
        return
      }
      switch (phase) {
        case 'idle':
          startStroke(now)
          break
        case 'pressing':
          if (dropBottom) {
            // 数据异常：未检测到底信号，下压信号直接复位
            sink.signal(startPoint.id, offLevel(startPoint), now)
            phase = 'idle'
            nextAt = now + range(rng, timing.idleMs)
            break
          }
          sink.signal(endPoint.id, onLevel(endPoint), now)
          phase = 'bottom'
          nextAt = now + range(rng, timing.holdMs)
          break
        case 'bottom':
          sink.signal(endPoint.id, offLevel(endPoint), now)
          phase = 'returning'
          nextAt = now + range(rng, timing.returnMs)
          break
        case 'returning':
          sink.signal(startPoint.id, offLevel(startPoint), now)
          phase = 'idle'
          nextAt = now + range(rng, timing.idleMs)
          break
      }
    },
    trigger(now) {
      if (phase === 'idle') nextAt = now
    },
    injectAnomaly(now) {
      anomalyMode = true
      forceAnomaly = true
      dropBottom = true
      if (phase === 'idle') nextAt = now
    },
    setAnomalyMode(on) {
      anomalyMode = on
    },
    setDraining(on, now) {
      draining = on
      if (!on && phase === 'idle' && !Number.isFinite(nextAt)) {
        nextAt = now + 700 + rng() * 1200
      }
    },
    snapshotState() {
      return phase
    },
  }
}

/* ------------------------------------------------------------------ */
/* 对焊机模拟器                                                        */
/* ------------------------------------------------------------------ */

export function createWelderSimulator(
  config: EquipmentConfig,
  sink: DeviceSink,
  rng: Rng,
): DeviceSimulator {
  const rule = config.rule as WelderRuleConfig
  const timing = config.demo.timing
  const arcPoint = config.points.find((p) => p.id === rule.arcPointId)
  if (!arcPoint) throw new Error(`对焊机 ${config.id} 缺少焊弧信号配置`)

  let phase: 'idle' | 'arc' = 'idle'
  let nextAt = Number.POSITIVE_INFINITY
  let anomalyMode = false
  let pendingAnomaly = false
  let draining = false

  const startArc = (now: number) => {
    sink.signal(arcPoint.id, onLevel(arcPoint), now)
    phase = 'arc'
    const abnormal = pendingAnomaly || (anomalyMode && rng() < 0.34)
    pendingAnomaly = false
    const duration = abnormal
      ? rng() < 0.5
        ? rule.minArcMs * 0.45
        : rule.maxArcMs * 1.7
      : range(rng, timing.arcMs)
    nextAt = now + duration
  }

  return {
    init(now) {
      nextAt = now + range(rng, timing.arcIdleMs) * 0.4
    },
    tick(now) {
      if (now < nextAt) return
      if (draining && phase === 'idle') {
        nextAt = Number.POSITIVE_INFINITY
        return
      }
      if (phase === 'idle') {
        startArc(now)
      } else {
        sink.signal(arcPoint.id, offLevel(arcPoint), now)
        phase = 'idle'
        nextAt = now + range(rng, timing.arcIdleMs)
      }
    },
    trigger(now) {
      if (phase === 'idle') nextAt = now
    },
    injectAnomaly(now) {
      pendingAnomaly = true
      if (phase === 'idle') nextAt = now
    },
    setAnomalyMode(on) {
      anomalyMode = on
    },
    setDraining(on, now) {
      draining = on
      if (!on && phase === 'idle' && !Number.isFinite(nextAt)) {
        nextAt = now + 700 + rng() * 1400
      }
    },
    snapshotState() {
      return phase
    },
  }
}

/* ------------------------------------------------------------------ */
/* 历史演示数据生成（与实时模拟共用同一套时序参数）                      */
/* ------------------------------------------------------------------ */

let seedSeq = 0

function makeSignal(
  config: EquipmentConfig,
  point: SignalPointConfig,
  level: 0 | 1,
  ts: number,
  quality: DataQuality,
): SignalEvent {
  seedSeq += 1
  return {
    id: `seed-${config.id}-${seedSeq}`,
    equipmentId: config.id,
    ts: Math.round(ts),
    source: 'mock',
    quality,
    kind: 'signal',
    pointId: point.id,
    channel: point.channel,
    level,
    edge: level === 1 ? 'rising' : 'falling',
  }
}

/** 生成一台设备过去的一段信号历史（压力机 / 对焊机） */
export function seedHistoryEvents(
  config: EquipmentConfig,
  from: number,
  to: number,
  rng: Rng,
): SignalEvent[] {
  const timing = config.demo.timing
  const out: SignalEvent[] = []
  const quality = (bad: boolean): DataQuality => (bad ? 'uncertain' : 'good')

  if (config.rule.type === 'press') {
    const rule = config.rule
    const startPoint = config.points.find((p) => p.id === rule.startPointId)
    const endPoint = config.points.find((p) => p.id === rule.endPointId)
    if (!startPoint || !endPoint) return out
    let ts = from + range(rng, timing.idleMs)
    while (ts < to) {
      const abnormal = rng() < timing.anomalyRate
      const pressMs = abnormal ? rule.maxActionMs * (1.1 + rng() * 0.5) : range(rng, timing.pressMs)
      const holdMs = range(rng, timing.holdMs)
      const returnMs = range(rng, timing.returnMs)
      const badSignal = rng() < 0.02

      const t0 = ts
      const t1 = t0 + pressMs
      const t2 = t1 + holdMs
      const t3 = t2 + returnMs
      if (t3 > to) break

      out.push(makeSignal(config, startPoint, onLevel(startPoint), t0, quality(badSignal)))
      out.push(makeSignal(config, endPoint, onLevel(endPoint), t1, quality(badSignal)))
      out.push(makeSignal(config, endPoint, offLevel(endPoint), t2, quality(badSignal)))
      out.push(makeSignal(config, startPoint, offLevel(startPoint), t3, quality(false)))
      ts = t3 + range(rng, timing.idleMs)
    }
    return out
  }

  const rule = config.rule
  if (rule.type !== 'welder') return out
  const arcPoint = config.points.find((p) => p.id === rule.arcPointId)
  if (!arcPoint) return out
  let ts = from + range(rng, timing.arcIdleMs)
  while (ts < to) {
    const abnormal = rng() < timing.anomalyRate
    const duration = abnormal
      ? rng() < 0.5
        ? rule.minArcMs * 0.45
        : rule.maxArcMs * 1.7
      : range(rng, timing.arcMs)
    const t1 = ts + duration
    if (t1 > to) break
    out.push(makeSignal(config, arcPoint, onLevel(arcPoint), ts, quality(rng() < 0.02)))
    out.push(makeSignal(config, arcPoint, offLevel(arcPoint), t1, quality(false)))
    ts = t1 + range(rng, timing.arcIdleMs)
  }
  return out
}
