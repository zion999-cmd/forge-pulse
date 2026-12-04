import { readFileSync } from 'node:fs'
import { SimulatedSlave } from './slave'
import { PRESS_STROKE, WELDER_ARC, playScenario } from './scenarios'

/**
 * Modbus TCP 模拟从站 CLI（P003）。
 *
 *   npm run sim                                   # 默认配置
 *   npm run sim -- server/config/simulator.example.json
 *
 * 启动 4 台设备的模拟 IO 模块（真 TCP），并按间隔回放压力机/焊机动作，
 * 同时输出动作真值日志，供采集端与服务端联调、以及时间精度对比使用。
 */
interface SimConfig {
  scenario?: { enabled?: boolean; intervalMs?: number }
  slaves: { equipmentId: string; host: string; port: number; unitId: number; kind: 'press' | 'welder' | 'generic' }[]
}

const path = process.argv[2] ?? 'server/config/simulator.example.json'
const config = JSON.parse(readFileSync(path, 'utf8')) as SimConfig
const slaves = new Map<string, SimulatedSlave>()
const kinds = new Map<string, 'press' | 'welder' | 'generic'>()

for (const s of config.slaves) {
  const slave = new SimulatedSlave({
    equipmentId: s.equipmentId,
    host: s.host,
    port: s.port,
    unitId: s.unitId,
    discreteInputCount: 8,
  })
  await slave.start()
  slaves.set(s.equipmentId, slave)
  kinds.set(s.equipmentId, s.kind)
  console.log(`[sim] ${s.equipmentId} listening ${s.host}:${s.port} unit=${s.unitId} (${s.kind})`)
}

let stopped = false
const timers: ReturnType<typeof setInterval>[] = []

if (config.scenario?.enabled !== false) {
  const intervalMs = config.scenario?.intervalMs ?? 6000
  for (const [equipmentId, slave] of slaves) {
    // P011 W5：`generic` 为第三类设备（软件模拟方波；工艺语义由 P007 Profile 决定，不在模拟器里分支）
    const kind = kinds.get(equipmentId) ?? 'welder'
    const pointIds = kind === 'welder' ? [`${equipmentId}.di01`] : [`${equipmentId}.di01`, `${equipmentId}.di02`]
    const steps = kind === 'press' ? PRESS_STROKE : kind === 'welder' ? WELDER_ARC : PRESS_STROKE
    timerLoop(equipmentId, slave, steps, pointIds, intervalMs)
  }
}

async function timerLoop(
  equipmentId: string,
  slave: SimulatedSlave,
  steps: typeof PRESS_STROKE,
  pointIds: string[],
  intervalMs: number,
) {
  let round = 0
  const tick = async () => {
    if (stopped) return
    round += 1
    await playScenario(slave, steps, { pointIds })
    const truth = slave.truth.all().slice(-steps.length)
    console.log(`[sim] ${equipmentId} 动作 #${round}: ${truth.map((t) => `${t.pointId}=${t.level}@${t.at}`).join(' ')}`)
  }
  void tick()
  timers.push(setInterval(() => void tick(), intervalMs))
}

const shutdown = async () => {
  stopped = true
  for (const t of timers) clearInterval(t)
  for (const s of slaves.values()) await s.stop()
  console.log('[sim] 已停止')
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
