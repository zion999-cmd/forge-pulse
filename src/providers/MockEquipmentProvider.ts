import type {
  CommRuntime,
  CommStatus,
  DataQuality,
  EquipmentConfig,
  EquipmentEvent,
  EquipmentRuntime,
  EventQuery,
  ProviderSnapshot,
  ScenarioDefinition,
  ScenarioId,
  SignalPointConfig,
} from '../models/types'
import { deriveEquipment } from '../models/derive'
import type { EquipmentDataProvider } from './EquipmentDataProvider'
import { filterCycles, filterEvents } from '../models/query'
import { DEMO_CONSTANTS, DEFAULT_EQUIPMENT } from '../mock/equipmentConfig'
import {
  createPressSimulator,
  createRng,
  createWelderSimulator,
  seedHistoryEvents,
  type DeviceSimulator,
  type DeviceSink,
} from '../mock/simulators'

export const SCENARIOS: ScenarioDefinition[] = [
  {
    id: 'normal',
    label: '正常运行',
    description: '四台设备按模拟节拍持续产生动作事件，通信正常',
    tone: 'ok',
  },
  {
    id: 'idle',
    label: '设备待机',
    description: '设备在线且通信正常，但没有动作事件（待机 ≠ 通信中断）',
    tone: 'info',
  },
  {
    id: 'comm-loss',
    label: 'Modbus 中断',
    description: '压力机 01 与对焊机 01 通信中断，状态转为未知，其余设备继续运行',
    tone: 'danger',
  },
  {
    id: 'anomaly',
    label: '数据异常',
    description: '注入缺失“到底”信号、超限焊弧时长，产生异常与存疑质量数据',
    tone: 'warn',
  },
]

/** 仅供演示模式使用的控制接口，正式数据源不实现该能力 */
export interface DemoControlAPI {
  setScenario(scenarioId: ScenarioId): void
  triggerAction(equipmentId: string): void
  setComm(equipmentId: string, status: CommStatus): void
  injectAnomaly(equipmentId: string): void
  addPoint(equipmentId: string, input: { channel: string; name: string }): void
  renamePoint(equipmentId: string, pointId: string, name: string): void
  removePoint(equipmentId: string, pointId: string): void
  restorePoints(equipmentId: string): void
  resetDemo(): void
}

const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T

function defaultComm(now: number): CommRuntime {
  return {
    status: 'online',
    since: now,
    lastCommAt: now,
    latencyMs: 12,
    reason: null,
  }
}

export class MockEquipmentProvider implements EquipmentDataProvider {
  readonly mode = 'mock' as const
  readonly demo: DemoControlAPI

  private configs: EquipmentConfig[]
  private pointSets: Record<string, SignalPointConfig[]>
  private events: EquipmentEvent[] = []
  private comm: Record<string, CommRuntime>
  private simulators: Record<string, DeviceSimulator> = {}
  private levels: Record<string, 0 | 1> = {}
  private listeners = new Set<() => void>()
  private snapshot: ProviderSnapshot
  private timer: ReturnType<typeof setInterval> | null = null
  private heartbeatAt = 0
  private revision = 0
  private eventSeq = 0
  private scenarioId: ScenarioId = 'normal'
  private lastNotifyAt = 0
  private lastSignature = ''
  private readonly rng = createRng(20251119)

  constructor(configs: EquipmentConfig[] = DEFAULT_EQUIPMENT) {
    const now = Date.now()
    this.configs = clone(configs)
    this.pointSets = {}
    this.comm = {}
    this.configs.forEach((c) => {
      this.pointSets[c.id] = clone(c.points)
      this.comm[c.id] = defaultComm(now)
      this.pointSets[c.id].forEach((p) => {
        this.levels[p.id] = 0
      })
    })

    this.demo = {
      setScenario: (id) => this.setScenario(id),
      triggerAction: (id) => this.triggerAction(id),
      setComm: (id, status) => this.setComm(id, status),
      injectAnomaly: (id) => this.injectAnomaly(id),
      addPoint: (id, input) => this.addPoint(id, input),
      renamePoint: (id, pointId, name) => this.renamePoint(id, pointId, name),
      removePoint: (id, pointId) => this.removePoint(id, pointId),
      restorePoints: (id) => this.restorePoints(id),
      resetDemo: () => this.resetDemo(),
    }

    this.seed(now)
    this.createSimulators(now)
    this.snapshot = this.buildSnapshot(now)
    this.lastSignature = this.signatureOf(this.snapshot, now)
  }

  /* ---------------- provider contract ---------------- */

  start(): void {
    if (this.timer) return
    this.timer = setInterval(() => this.tick(), DEMO_CONSTANTS.TICK_MS)
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  getSnapshot(): ProviderSnapshot {
    return this.snapshot
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  queryEvents(query: EventQuery): EquipmentEvent[] {
    return filterEvents(this.events, query)
  }

  queryCycles(query: EventQuery): EquipmentRuntime['cycles'] {
    return filterCycles(this.snapshot.equipment, query)
  }

  /* ---------------- event emit ---------------- */

  private nextId(prefix: string): string {
    this.eventSeq += 1
    return `${prefix}-${Date.now().toString(36)}-${this.eventSeq.toString(36)}`
  }

  private pointConfig(pointId: string): SignalPointConfig | undefined {
    for (const id of Object.keys(this.pointSets)) {
      const found = this.pointSets[id].find((p) => p.id === pointId)
      if (found) return found
    }
    return undefined
  }

  private emitSignal(
    equipmentId: string,
    pointId: string,
    level: 0 | 1,
    ts: number,
    quality: DataQuality = 'good',
  ) {
    const point = this.pointConfig(pointId)
    if (!point) return
    const prev = this.levels[pointId] ?? 0
    if (prev === level) return
    this.levels[pointId] = level
    this.events.push({
      id: this.nextId('sig'),
      equipmentId,
      ts,
      source: 'mock',
      quality,
      kind: 'signal',
      pointId,
      channel: point.channel,
      level,
      edge: level === 1 ? 'rising' : 'falling',
    })
  }

  private emitAnomaly(
    equipmentId: string,
    ts: number,
    code: string,
    message: string,
    severity: 'warning' | 'error',
    quality: DataQuality = 'good',
  ) {
    this.events.push({
      id: this.nextId('anm'),
      equipmentId,
      ts,
      source: 'mock',
      quality,
      kind: 'anomaly',
      code,
      message,
      severity,
    })
  }

  private emitComm(
    equipmentId: string,
    ts: number,
    status: CommStatus,
    detail: string,
    latencyMs?: number,
  ) {
    this.events.push({
      id: this.nextId('comm'),
      equipmentId,
      ts,
      source: 'mock',
      quality: 'good',
      kind: 'comm',
      status,
      detail,
      latencyMs,
    })
  }

  private emitInfo(equipmentId: string, ts: number, message: string) {
    this.events.push({
      id: this.nextId('info'),
      equipmentId,
      ts,
      source: 'mock',
      quality: 'good',
      kind: 'info',
      message,
    })
  }

  private trim() {
    if (this.events.length > DEMO_CONSTANTS.MAX_EVENTS) {
      this.events.splice(0, this.events.length - DEMO_CONSTANTS.MAX_EVENTS)
    }
  }

  /* ---------------- seeding ---------------- */

  private seed(now: number) {
    const from = now - DEMO_CONSTANTS.HISTORY_WINDOW_MS
    const rng = createRng(976431)
    for (const config of this.configs) {
      const points = this.pointSets[config.id]
      const seeded = seedHistoryEvents({ ...config, points }, from, now, rng)
      // 保证历史结束时所有点位回到无效电平
      points.forEach((p) => {
        const off = p.activeLevel === 1 ? 0 : 1
        const last = [...seeded].reverse().find((e) => e.pointId === p.id)
        if (last && last.level !== off) {
          seeded.push({
            id: `seed-close-${config.id}-${p.id}`,
            equipmentId: config.id,
            ts: now - 1200,
            source: 'mock',
            quality: 'good',
            kind: 'signal',
            pointId: p.id,
            channel: p.channel,
            level: off,
            edge: off === 1 ? 'rising' : 'falling',
          })
        }
        this.levels[p.id] = 0
      })
      this.events.push(...seeded)
    }

    this.events.sort((a, b) => a.ts - b.ts)
    // 历史窗口内的一次通信抖动，便于演示通信异常记录
    const blipAt = now - 18 * 60_000
    const blipDevice = this.configs[1]?.id ?? this.configs[0].id
    this.emitComm(blipDevice, blipAt, 'degraded', '轮询往返耗时升高至 380ms（模拟）', 380)
    this.emitComm(blipDevice, blipAt + 9000, 'online', '通信恢复正常', 14)
    this.events.sort((a, b) => a.ts - b.ts)
    this.trim()
  }

  private createSimulators(now: number) {
    this.simulators = {}
    this.configs.forEach((config, index) => {
      const sink: DeviceSink = {
        signal: (pointId, level, ts, quality) =>
          this.emitSignal(config.id, pointId, level, ts, quality),
        anomaly: ({ ts, code, message, severity, quality }) =>
          this.emitAnomaly(config.id, ts, code, message, severity, quality),
      }
      // 使用设备当前点位集合中的前若干点位构造模拟器
      const points = this.pointSets[config.id]
      const runtimeConfig: EquipmentConfig = { ...config, points }
      const simulator =
        config.kind === 'press'
          ? createPressSimulator(runtimeConfig, sink, this.rng)
          : createWelderSimulator(runtimeConfig, sink, this.rng)
      // 错开各设备的模拟节拍，避免所有设备同时动作，更接近真实车间
      simulator.init(now + index * 850)
      this.simulators[config.id] = simulator
    })
  }

  /* ---------------- tick ---------------- */

  private tick() {
    const now = Date.now()

    // 待机场景下模拟器仍会推进，但只会结束当前动作，不会开始新动作
    for (const config of this.configs) {
      if (this.comm[config.id].status === 'offline') continue
      this.simulators[config.id]?.tick(now)
    }

    this.heartbeat(now)
    this.trim()

    const next = this.buildSnapshot(now)
    const signature = this.signatureOf(next, now)
    const changed = signature !== this.lastSignature
    if (changed || now - this.lastNotifyAt > 3000) {
      this.snapshot = next
      this.lastSignature = signature
      this.lastNotifyAt = now
      if (changed) this.revision += 1
      this.listeners.forEach((l) => l())
    }
  }

  private heartbeat(now: number) {
    if (now - this.heartbeatAt < DEMO_CONSTANTS.HEARTBEAT_MS) return
    this.heartbeatAt = now
    for (const config of this.configs) {
      const rt = this.comm[config.id]
      if (rt.status === 'offline') continue
      rt.lastCommAt = now - Math.round(this.rng() * 60)
      rt.latencyMs =
        rt.status === 'degraded'
          ? Math.round(260 + this.rng() * 260)
          : Math.round(8 + this.rng() * 14)
    }
  }

  /* ---------------- snapshot ---------------- */

  private buildSnapshot(now: number): ProviderSnapshot {
    const byEquipment = new Map<string, EquipmentEvent[]>()
    this.configs.forEach((c) => byEquipment.set(c.id, []))
    for (const ev of this.events) {
      byEquipment.get(ev.equipmentId)?.push(ev)
    }

    const equipment = this.configs.map((config) =>
      deriveEquipment({
        config,
        points: this.pointSets[config.id],
        events: byEquipment.get(config.id) ?? [],
        comm: this.comm[config.id],
        now,
        bucketMs: DEMO_CONSTANTS.TREND_BUCKET_MS,
      }),
    )

    const scenario = SCENARIOS.find((s) => s.id === this.scenarioId) ?? SCENARIOS[0]

    return {
      revision: this.revision,
      generatedAt: now,
      mode: this.mode,
      demo: {
        scenarioId: this.scenarioId,
        scenarioLabel: scenario.label,
        startedAt: this.snapshot?.demo?.startedAt ?? now,
        note: '全部数值由本地 Mock Provider 生成的模拟数据，未连接实际采集模块 / PLC',
      },
      scenarios: SCENARIOS,
      equipment,
      events: this.events,
    }
  }

  private signatureOf(snapshot: ProviderSnapshot, now: number): string {
    const parts = snapshot.equipment.map(
      (r) =>
        `${r.config.id}|${r.state.phase}|${r.state.commStatus}|${r.state.quality}|${r.cycles.length}|${r.anomalies.length}|${r.points.length}|${r.state.activeCycle?.id ?? '-'}`,
    )
    return `${this.events.length}|${this.scenarioId}|${Math.floor(now / 3000)}|${parts.join(',')}`
  }

  /* ---------------- demo controls ---------------- */

  private setScenario(id: ScenarioId) {
    const now = Date.now()
    if (id === this.scenarioId) return
    this.scenarioId = id
    for (const c of this.configs) {
      this.simulators[c.id]?.setAnomalyMode(false)
      this.simulators[c.id]?.setDraining(id === 'idle', now)
      if (id === 'comm-loss' && (c.id === 'press01' || c.id === 'welder01')) {
        this.setComm(c.id, 'offline', false)
      } else if (this.comm[c.id].status !== 'online') {
        this.setComm(c.id, 'online', false)
      }
    }
    if (id === 'anomaly') {
      this.simulators.press01?.setAnomalyMode(true)
      this.simulators.welder01?.setAnomalyMode(true)
    }
    const label = SCENARIOS.find((s) => s.id === id)?.label ?? id
    this.configs.forEach((c) => this.emitInfo(c.id, now, `演示场景切换：${label}`))
    this.bump()
  }

  private bump() {
    const now = Date.now()
    this.snapshot = this.buildSnapshot(now)
    this.lastSignature = this.signatureOf(this.snapshot, now)
    this.revision += 1
    this.lastNotifyAt = now
    this.listeners.forEach((l) => l())
  }

  private triggerAction(equipmentId: string) {
    const now = Date.now()
    if (this.scenarioId === 'idle') {
      this.emitInfo(equipmentId, now, '当前为设备待机场景，手动触发已忽略（演示）')
      this.bump()
      return
    }
    if (this.comm[equipmentId]?.status === 'offline') return
    const simulator = this.simulators[equipmentId]
    if (!simulator) return
    if (simulator.snapshotState() !== 'idle') {
      this.emitInfo(equipmentId, now, '设备正在动作中，已完成当前动作后再观察（演示）')
      this.bump()
      return
    }
    simulator.trigger(now)
  }

  private setComm(equipmentId: string, status: CommStatus, notify = true) {
    const rt = this.comm[equipmentId]
    if (!rt || rt.status === status) return
    const now = Date.now()
    rt.status = status
    rt.since = now
    rt.reason =
      status === 'offline' ? '模拟：Modbus TCP 连接超时' : status === 'degraded' ? '模拟：链路重传增加' : null
    if (status !== 'offline') {
      rt.lastCommAt = now
      rt.latencyMs = status === 'degraded' ? 320 : 12
    }
    this.emitComm(
      equipmentId,
      now,
      status,
      status === 'offline'
        ? '连接超时，轮询未收到响应（模拟）'
        : status === 'degraded'
          ? '轮询恢复但往返耗时升高（模拟）'
          : 'Modbus TCP 连接恢复，轮询正常（模拟）',
      rt.latencyMs ?? undefined,
    )
    if (notify) this.bump()
  }

  private injectAnomaly(equipmentId: string) {
    const now = Date.now()
    this.simulators[equipmentId]?.injectAnomaly(now)
    // 注入提示记为系统消息，真实异常仍由规则在周期闭合时判定，避免污染异常统计
    this.emitInfo(equipmentId, now, '演示注入：下一动作将出现异常（模拟）')
    this.bump()
  }

  private addPoint(equipmentId: string, input: { channel: string; name: string }) {
    const points = this.pointSets[equipmentId]
    if (!points) return
    const channel = input.channel.trim() || `DI-${String(points.length + 1).padStart(2, '0')}`
    if (points.some((p) => p.channel === channel)) return
    const point: SignalPointConfig = {
      id: `${equipmentId}.sim${points.length + 1}`,
      equipmentId,
      channel,
      name: input.name.trim() || `模拟采集点 ${channel}`,
      sensorName: '演示新增（未绑定真实传感器）',
      registerType: 'discrete-input',
      address: points.length,
      activeLevel: 1,
      triggerEdge: 'both',
      role: 'aux',
      simulated: true,
      verified: false,
      note: '演示配置，不会写入真实 Modbus 模块',
    }
    points.push(point)
    this.levels[point.id] = 0
    this.emitInfo(equipmentId, Date.now(), `新增模拟采集点 ${channel}（${point.name}）`)
    this.bump()
  }

  private renamePoint(equipmentId: string, pointId: string, name: string) {
    const points = this.pointSets[equipmentId]
    const point = points?.find((p) => p.id === pointId)
    if (!point) return
    const trimmed = name.trim()
    if (!trimmed || trimmed === point.name) return
    const before = point.name
    point.name = trimmed
    this.emitInfo(equipmentId, Date.now(), `点位 ${point.channel} 名称修改：${before} → ${trimmed}（演示配置）`)
    this.bump()
  }

  private removePoint(equipmentId: string, pointId: string) {
    const points = this.pointSets[equipmentId]
    const point = points?.find((p) => p.id === pointId)
    if (!points || !point || !point.simulated) return
    const idx = points.findIndex((p) => p.id === pointId)
    points.splice(idx, 1)
    delete this.levels[pointId]
    this.emitInfo(equipmentId, Date.now(), `移除模拟采集点 ${point.channel}`)
    this.bump()
  }

  private restorePoints(equipmentId: string) {
    const original = this.configs.find((c) => c.id === equipmentId)
    if (!original) return
    this.pointSets[equipmentId] = clone(original.points)
    this.pointSets[equipmentId].forEach((p) => {
      if (this.levels[p.id] == null) this.levels[p.id] = 0
    })
    this.createSimulators(Date.now())
    this.emitInfo(equipmentId, Date.now(), '采集点配置已恢复为默认值（演示配置）')
    this.bump()
  }

  private resetDemo() {
    const now = Date.now()
    this.events = []
    this.eventSeq = 0
    this.scenarioId = 'normal'
    this.configs.forEach((c) => {
      this.pointSets[c.id] = clone(c.points)
      this.pointSets[c.id].forEach((p) => {
        this.levels[p.id] = 0
      })
      this.comm[c.id] = defaultComm(now)
    })
    this.seed(now)
    this.createSimulators(now)
    this.bump()
  }
}
