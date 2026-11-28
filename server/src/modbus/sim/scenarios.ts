import type { SimulatedSlave } from './slave'

/**
 * 模拟动作场景：以真值时间戳驱动 DI 变化。
 *
 * 每个函数都接受 `at`（起始墙钟时间），从而让"物理变化时间"与真值日志严格对齐，
 * 便于 P003 §7 的时间精度统计（捕获率 / 观测延迟 / 摄延迟 / 持久化延迟）。
 */

export interface ScenarioStep {
  offsetMs: number
  address: number
  value: boolean
  note: string
}

export interface ScenarioResult {
  startedAt: number
  finishedAt: number
  steps: { at: number; address: number; value: boolean; note: string }[]
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

/** 压力机一次完整动作：DI-01 下压 → DI-02 到底 → DI-02 回位 → DI-01 复位 */
export const PRESS_STROKE: ScenarioStep[] = [
  { offsetMs: 0, address: 0, value: true, note: 'DI-01 开始下压' },
  { offsetMs: 900, address: 1, value: true, note: 'DI-02 到底' },
  { offsetMs: 1400, address: 1, value: false, note: 'DI-02 回位' },
  { offsetMs: 1750, address: 0, value: false, note: 'DI-01 复位' },
]

/** 压力机缺“到底”信号 */
export const PRESS_MISSING_BOTTOM: ScenarioStep[] = [
  { offsetMs: 0, address: 0, value: true, note: 'DI-01 开始下压' },
  { offsetMs: 2000, address: 0, value: false, note: 'DI-01 复位（未到底）' },
]

/** 对焊机焊弧：address 0 = 焊弧检测 */
export const WELDER_ARC: ScenarioStep[] = [
  { offsetMs: 0, address: 0, value: true, note: '焊弧开始' },
  { offsetMs: 800, address: 0, value: false, note: '焊弧结束' },
]

/**
 * 回放一段场景。`pace` 用于按比例压缩时间（集成测试可加速），
 * 真值记录仍使用真实墙钟时间，因此采样与捕获统计保持有效。
 */
export async function playScenario(
  slave: SimulatedSlave,
  steps: ScenarioStep[],
  opts: { pointIds: string[]; pace?: number; at?: number } = { pointIds: [] },
): Promise<ScenarioResult> {
  const pace = opts.pace ?? 1
  const startedAt = opts.at ?? Date.now()
  const applied: ScenarioResult['steps'] = []
  let elapsed = 0

  for (const step of steps) {
    const wait = Math.max(0, Math.round(step.offsetMs / pace) - elapsed)
    if (wait > 0) await sleep(wait)
    elapsed += wait
    const at = Date.now()
    slave.setDiscreteInput(step.address, step.value, {
      pointId: opts.pointIds[step.address] ?? `${slave.equipmentId}.di${step.address}`,
      note: step.note,
      at,
    })
    applied.push({ at, address: step.address, value: step.value, note: step.note })
  }

  return { startedAt, finishedAt: Date.now(), steps: applied }
}

/** 短脉冲：脉宽小于轮询周期（默认用于验证"无法保证捕获"的边界） */
export async function playShortPulse(
  slave: SimulatedSlave,
  opts: { address: number; pointId: string; widthMs: number; pace?: number },
): Promise<{ at: number; endAt: number }> {
  const at = Date.now()
  slave.setDiscreteInput(opts.address, true, { pointId: opts.pointId, note: `短脉冲上升，宽 ${opts.widthMs}ms`, at })
  await sleep(Math.max(1, Math.round(opts.widthMs / (opts.pace ?? 1))))
  const endAt = Date.now()
  slave.setDiscreteInput(opts.address, false, { pointId: opts.pointId, note: '短脉冲下降', at: endAt })
  return { at, endAt }
}

/** 同时变化多个通道（多通道并发） */
export async function playMultiChannel(
  slave: SimulatedSlave,
  opts: { channels: { address: number; pointId: string }[] },
): Promise<{ at: number }> {
  const at = Date.now()
  for (const ch of opts.channels) {
    slave.setDiscreteInput(ch.address, true, { pointId: ch.pointId, note: '多通道同时置位', at })
  }
  return { at }
}
