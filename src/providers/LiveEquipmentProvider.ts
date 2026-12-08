/**
 * P011 W3 · LiveEquipmentProvider（正式数据源）
 *
 * 数据全部来自正式后端 API（`/api/v1/*`）与 SSE，**绝不回退 Mock**：
 *  - 设备与点位：`GET /api/v1/equipment`
 *  - 运行状态（通信/阶段/点位电平/质量）：`GET /api/v1/equipment/:id/state`
 *  - 事件：`GET /api/v1/events`（引导）+ `GET /api/v1/stream`（实时）
 *  - 周期/阶段：`GET /api/v1/cycles` / `GET /api/v1/phases`（后端派生，前端不再自行计算）
 *
 * 失败语义：网络/认证/超时 → `status='offline'` + `lastError`；页面必须展示真实错误，
 * 不得用 Mock 数据填充，也不得把"通信在线"当作"现场已验证"。
 */

import type { EquipmentDataProvider } from './EquipmentDataProvider'
import type {
  CycleRecord,
  DataSourceMode,
  EquipmentEvent,
  EquipmentRuntime,
  EventQuery,
  ProviderSnapshot,
  TrendPoint,
  SignalPointConfig,
  EquipmentConfig,
  RuleConfig,
  EquipmentState,
} from '../models/types'
import {
  setApiBase,
  getCycles,
  getEquipmentList,
  getEquipmentState,
  getEvents,
  getHealth,
  openEventStream,
  type CycleDto,
  type EquipmentDto,
  type SignalEventDto,
  type StreamHandle,
} from '../services/liveApi'

export type LiveProviderStatus = 'connecting' | 'online' | 'degraded' | 'offline'

export interface LiveProviderState {
  status: LiveProviderStatus
  lastError: string | null
  lastSuccessAt: number | null
  sseConnected: boolean
}

const POLL_INTERVAL_MS = 2_000
const CYCLE_REFRESH_MS = 5_000
const EVENT_BUFFER_LIMIT = 4_000
/** 首次连接/设备清单获取的有界重试（指数退避，上限 30s） */
const RETRY_BASE_MS = 1_000
const RETRY_MAX_MS = 30_000
/** SSE 断线重连（指数退避，上限 15s） */
const STREAM_RETRY_BASE_MS = 1_000
const STREAM_RETRY_MAX_MS = 15_000

/** 把后端 CycleDto 映射为前端 CycleRecord（仅字段映射，不参与计算） */
function toCycleRecord(dto: CycleDto, seq: number): CycleRecord {
  return {
    id: dto.cycleKey,
    seq,
    cycleKey: dto.cycleKey,
    equipmentId: dto.equipmentId,
    kind: dto.kind as CycleRecord['kind'],
    metric: {
      key: dto.metric.key,
      label: dto.metric.label,
      valueMs: dto.metric.valueMs,
    },
    startAt: dto.startedAt.epochMs,
    endAt: dto.endedAt.epochMs,
    totalMs: dto.totalMs,
    segments: dto.segments.map((segment) => ({
      key: segment.key,
      label: segment.label,
      startAt: segment.startAt.epochMs,
      endAt: segment.endAt.epochMs,
      durationMs: segment.durationMs,
    })),
    status: dto.status as CycleRecord['status'],
    quality: dto.quality as CycleRecord['quality'],
    ruleVersion: dto.ruleVersion,
    evidenceEventIds: dto.evidenceEventIds ?? [],
  } as CycleRecord
}

function toEvent(dto: SignalEventDto): EquipmentEvent {
  return {
    id: dto.eventId,
    equipmentId: dto.equipmentId,
    kind: 'signal',
    pointId: dto.pointId,
    channel: dto.channel,
    level: dto.level,
    edge: dto.edge,
    ts: dto.observedAt.epochMs,
    observedAt: dto.observedAt.epochMs,
    receivedAt: dto.receivedAt.epochMs,
    quality: dto.quality as EquipmentEvent extends { quality: infer Q } ? Q : never,
    source: 'live',
    ...(dto.collectorId ? { collectorId: dto.collectorId } : {}),
  } as EquipmentEvent
}

function toRuleConfig(dto: EquipmentDto): RuleConfig {
  const startPointId = dto.points.find((point) => point.role === 'cycle-start')?.pointId ?? dto.points[0]?.pointId ?? ''
  const endPointId = dto.points.find((point) => point.role === 'cycle-end')?.pointId ?? dto.points[1]?.pointId ?? ''
  if (dto.kind === 'unclassified' || dto.kind === 'unknown' || (dto.kind !== 'press' && dto.kind !== 'welder')) {
    // 第三类设备：通用契约不支持该类型的周期/阶段派生 → 明确 UNSUPPORTED（不伪造周期）
    return { version: dto.ruleVersion, type: 'unconfigured', staleSignalMs: 45_000, debounceMs: 40 } as unknown as RuleConfig
  }
  if (dto.kind === 'welder') {
    return {
      version: dto.ruleVersion,
      type: 'welder',
      arcPointId: startPointId,
      arcStartEdge: 'rising',
      arcEndEdge: 'falling',
      minArcMs: 200,
      maxArcMs: 5_000,
      staleSignalMs: 45_000,
      debounceMs: 40,
      verified: false,
    } as unknown as RuleConfig
  }
  return {
    version: dto.ruleVersion,
    type: 'press',
    startPointId,
    endPointId,
    cycleStartEdge: 'rising',
    endReachedEdge: 'rising',
    endReleasedEdge: 'falling',
    returningGraceMs: 1500,
    minActionMs: 500,
    maxActionMs: 2400,
    staleSignalMs: 45_000,
    debounceMs: 40,
    verified: false,
  } as unknown as RuleConfig
}

function toPointConfig(dto: EquipmentDto['points'][number]): SignalPointConfig {
  return {
    id: dto.pointId,
    channel: dto.channel,
    name: dto.name,
    sensorName: dto.sensorName,
    registerType: dto.registerType,
    address: dto.address,
    activeLevel: dto.activeLevel,
    triggerEdge: dto.triggerEdge,
    role: dto.role,
    verified: dto.verified,
    simulated: dto.simulated,
  } as unknown as SignalPointConfig
}

function emptyState(_config: EquipmentConfig, points: SignalPointConfig[]): EquipmentState {
  const pointStates: Record<string, { level: 0 | 1; active: boolean; quality: string }> = {}
  for (const point of points) pointStates[point.id] = { level: 0, active: false, quality: 'bad' }
  return {
    commStatus: 'offline',
    phase: 'unknown',
    phaseLabel: '未知',
    phaseSince: null,
    phaseInferred: false,
    points: pointStates,
    quality: 'bad',
    qualityReason: 'UNKNOWN：尚未从正式后端读取到运行状态',
    lastCommAt: null,
    activeCycle: null,
  } as unknown as EquipmentState
}

export class LiveEquipmentProvider implements EquipmentDataProvider {
  readonly mode: DataSourceMode = 'live'

  private configs: EquipmentConfig[] = []
  private points = new Map<string, SignalPointConfig[]>()
  private states = new Map<string, EquipmentState>()
  private events: EquipmentEvent[] = []
  private cycles: CycleRecord[] = []
  /** 服务端数据库累计计数（health.counts） */
  private dbCounts: Record<string, number> = {}
  private listeners = new Set<() => void>()
  private timers: ReturnType<typeof setInterval>[] = []
  private stream: StreamHandle | null = null
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private streamRetryTimer: ReturnType<typeof setTimeout> | null = null
  private bootstrapAttempts = 0
  private streamAttempts = 0
  private stopped = false
  private lastEventId: string | null = null
  private startedAt = Date.now()
  private revision = 0
  /** 预留：业务查询（需认证）由页面通过 liveApi 携带 token；Provider 只做只读采集面 */
  private readonly token: string
  /** 仅用于验证/嵌入时改写 API 基址（浏览器产品运行使用 VITE_API_BASE） */
  readonly baseUrl?: string

  status: LiveProviderStatus = 'connecting'
  lastError: string | null = null
  lastSuccessAt: number | null = null
  sseConnected = false

  constructor(options: { token?: string; baseUrl?: string } = {}) {
    this.token = options.token ?? (import.meta as unknown as { env?: Record<string, string> }).env?.VITE_API_TOKEN ?? ''
    this.baseUrl = options.baseUrl
    if (options.baseUrl) setApiBase(options.baseUrl)
    void this.token
  }

  getState(): LiveProviderState {
    return {
      status: this.status,
      lastError: this.lastError,
      lastSuccessAt: this.lastSuccessAt,
      sseConnected: this.sseConnected,
    }
  }

  start(): void {
    if (this.timers.length > 0) return
    this.stopped = false
    void this.bootstrap()
    this.timers.push(setInterval(() => void this.refreshStates(), POLL_INTERVAL_MS))
    this.timers.push(setInterval(() => void this.refreshCycles(), CYCLE_REFRESH_MS))
    this.openStream()
  }

  stop(): void {
    this.stopped = true
    for (const timer of this.timers) clearInterval(timer)
    this.timers = []
    if (this.retryTimer !== null) clearTimeout(this.retryTimer)
    if (this.streamRetryTimer !== null) clearTimeout(this.streamRetryTimer)
    this.retryTimer = null
    this.streamRetryTimer = null
    this.stream?.close()
    this.stream = null
    this.sseConnected = false
    this.listeners.clear()
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  getSnapshot(): ProviderSnapshot {
    const runtime = this.configs
      .map((config) => {
        try {
          return this.toRuntime(config)
        } catch {
          // 单台设备映射失败不得让整页白屏（其余设备照常展示）
          return null
        }
      })
      .filter((entry): entry is EquipmentRuntime => entry !== null)
    return {
      revision: this.revision,
      generatedAt: Date.now(),
      mode: 'live',
      demo: {
        scenarioId: 'normal',
        scenarioLabel: '正式 API · 模拟设备输入（真实 Modbus TCP 协议）',
        startedAt: this.startedAt,
        note: '数据来自正式 Collector → Ingest → 事件账本 → 业务 API；未经现场验证',
      },
      scenarios: [],
      equipment: runtime,
      events: this.events,
      dbCounts: this.dbCounts,
    }
  }

  queryEvents(query: EventQuery): EquipmentEvent[] {
    const { equipmentIds, from, to, kinds, pointIds, qualities, limit } = query
    const rows = this.events.filter((event) => {
      if (equipmentIds && equipmentIds.length > 0 && !equipmentIds.includes(event.equipmentId)) return false
      const at = event.observedAt ?? event.ts
      if (from !== undefined && at < from) return false
      if (to !== undefined && at > to) return false
      if (kinds && kinds.length > 0 && !kinds.includes(event.kind)) return false
      if (pointIds && pointIds.length > 0 && !(event.kind === 'signal' && pointIds.includes(event.pointId))) return false
      if (qualities && qualities.length > 0 && !qualities.includes(event.quality)) return false
      return true
    })
    return limit === undefined ? rows : rows.slice(-limit)
  }

  queryCycles(query: EventQuery): CycleRecord[] {
    const { equipmentIds, from, to, limit } = query
    const rows = this.cycles.filter((cycle) => {
      if (equipmentIds && equipmentIds.length > 0 && !equipmentIds.includes(cycle.equipmentId)) return false
      if (from !== undefined && cycle.startAt < from) return false
      if (to !== undefined && cycle.startAt > to) return false
      return true
    })
    return limit === undefined ? rows : rows.slice(0, limit)
  }

  /** 供页面/测试读取后端原始周期（DTO），避免二次计算 */
  getBackendCycles(): CycleRecord[] {
    return [...this.cycles]
  }

  /* ---------------- 内部 ---------------- */

  private notify(): void {
    // stop() 之后任何异步路径都不得再通知订阅者（单点兜底）
    if (this.stopped) return
    this.revision += 1
    for (const listener of this.listeners) {
      try {
        listener()
      } catch {
        // 单个订阅者失败不影响其他页面
      }
    }
  }

  private markSuccess(): void {
    this.status = this.sseConnected ? 'online' : 'degraded'
    this.lastError = this.sseConnected ? null : (this.lastError ?? '实时通道未连接（页面数据为轮询结果）')
    this.lastSuccessAt = Date.now()
  }

  private markFailure(message: string, network: boolean): void {
    if (this.stopped) return
    this.status = network ? 'offline' : 'degraded'
    this.lastError = message
    this.notify()
  }

  private scheduleBootstrapRetry(): void {
    if (this.stopped) return
    this.bootstrapAttempts += 1
    const delay = Math.min(RETRY_BASE_MS * 2 ** (this.bootstrapAttempts - 1), RETRY_MAX_MS)
    if (this.retryTimer !== null) clearTimeout(this.retryTimer)
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      void this.bootstrap()
    }, delay)
    const timer = this.retryTimer as unknown as { unref?: () => void }
    timer.unref?.()
  }

  private async bootstrap(): Promise<void> {
    if (this.stopped) return
    const health = await getHealth()
    if (!health.ok) {
      this.markFailure(health.error?.message ?? '无法读取正式后端健康状态', health.network)
      this.scheduleBootstrapRetry()
      return
    }
    const equipment = await getEquipmentList()
    if (!equipment.ok || equipment.data === null) {
      this.markFailure(equipment.error?.message ?? '无法读取设备清单', equipment.network)
      this.scheduleBootstrapRetry()
      return
    }
    // 数据库累计计数（含历史）：用于把界面"累计"与"缓冲/窗口"口径分开显示
    this.dbCounts = (health.data?.counts ?? {}) as Record<string, number>
    // 首次/恢复成功：复位重试与 SSE 退避，并重建实时通道（可能此前未连上）
    this.bootstrapAttempts = 0
    this.streamAttempts = 0
    if (!this.sseConnected) this.openStream()
    this.configs = equipment.data.map((dto) => this.toConfig(dto))
    for (const dto of equipment.data) {
      this.points.set(dto.equipmentId, dto.points.map((point) => toPointConfig(point)))
    }
    const events = await getEvents({ limit: 1_000 })
    if (events.ok && events.data) {
      // 与 bootstrap 并发的 SSE 事件已经进缓冲：按 eventId 合并去重，**不得覆盖**
      if (this.stopped) return
      const merged = new Map<string, EquipmentEvent>()
      for (const event of this.events) merged.set(event.id, event)
      for (const dto of events.data) {
        const event = toEvent(dto)
        if (!merged.has(event.id)) merged.set(event.id, event)
      }
      this.events = [...merged.values()].sort((a, b) => (a.observedAt ?? a.ts) - (b.observedAt ?? b.ts)).slice(-EVENT_BUFFER_LIMIT)
    }
    if (this.stopped) return
    await this.refreshStates()
    await this.refreshCycles()
    if (this.stopped) return
    this.markSuccess()
    this.notify()
  }

  private toConfig(dto: EquipmentDto): EquipmentConfig {
    return {
      id: dto.equipmentId,
      kind: dto.kind,
      code: dto.code,
      name: dto.name,
      shortName: dto.name,
      description: `${dto.name}（正式 API 配置）`,
      line: dto.line,
      modbus: {
        host: dto.modbus.host,
        port: dto.modbus.port,
        unitId: dto.modbus.unitId,
        pollIntervalMs: dto.modbus.pollIntervalMs,
        timeoutMs: dto.modbus.timeoutMs,
      },
      rule: toRuleConfig(dto),
      points: dto.points.map((point) => toPointConfig(point)),
    } as unknown as EquipmentConfig
  }

  private async refreshStates(): Promise<void> {
    if (this.configs.length === 0) {
      // 首次 bootstrap 失败（离线/空清单）后：轮询周期内继续有界重试，恢复后无需刷新页面
      if (this.retryTimer === null) {
        await this.bootstrap()
      }
      return
    }
    const at = Date.now()
    const results = await Promise.all(this.configs.map((config) => getEquipmentState(config.id, at)))
    const failed = results.filter((result) => !result.ok)
    for (const [index, result] of results.entries()) {
      const config = this.configs[index]
      if (result.ok && result.data) {
        this.states.set(config.id, this.toState(result.data))
      } else if (!this.states.has(config.id)) {
        this.states.set(config.id, emptyState(config, this.points.get(config.id) ?? []))
      }
    }
    if (failed.length === results.length && results.length > 0) {
      const first = failed[0]
      this.markFailure(first.error?.message ?? '无法读取运行状态', first.network)
      return
    }
    this.markSuccess()
    this.notify()
  }

  private toState(dto: Awaited<ReturnType<typeof getEquipmentState>>['data'] extends infer T ? NonNullable<T> : never): EquipmentState {
    const points: Record<string, { level: 0 | 1; active: boolean; quality: string }> = {}
    for (const point of dto.points) points[point.pointId] = { level: point.level as 0 | 1, active: point.active, quality: point.quality }
    return {
      commStatus: dto.commStatus,
      phase: dto.phase,
      phaseLabel: dto.phaseLabel,
      phaseSince: dto.phaseSince?.epochMs ?? null,
      phaseInferred: dto.phaseInferred,
      points,
      quality: dto.quality,
      qualityReason: dto.qualityReason,
      lastCommAt: dto.lastCommAt?.epochMs ?? null,
      // 采集停止时记录里的 online 只是历史状态：标记 stale，UI 不得显示为"通信正常"
      stale: dto.stale === true,
      // 运行中周期由后端 cycles 列表提供，前端不推导
      activeCycle: null,
    } as unknown as EquipmentState
  }

  private async refreshCycles(): Promise<void> {
    const result = await getCycles({ limit: 300 })
    if (!result.ok || result.data === null) {
      if (!result.ok) this.markFailure(result.error?.message ?? '无法读取周期', result.network)
      return
    }
    this.cycles = result.data
      .map((dto, index) => toCycleRecord(dto, index + 1))
      .sort((a, b) => b.startAt - a.startAt)
    this.notify()
  }

  private openStream(): void {
    if (this.stopped) return
    this.stream?.close()
    const knownIds = new Set(this.events.map((event) => event.id))
    this.stream = openEventStream({
      ...(this.lastEventId === null ? {} : { since: this.lastEventId }),
      onEvent: (dto) => {
        if (this.stopped) return // stop() 之后旧连接的回调一律丢弃
        const event = toEvent(dto)
        // 断线重连可能重放事件：按 eventId 去重（不重复、不伪造）
        if (knownIds.has(event.id)) return
        knownIds.add(event.id)
        this.lastEventId = event.id
        this.events = [...this.events, event].sort((a, b) => (a.observedAt ?? a.ts) - (b.observedAt ?? b.ts)).slice(-EVENT_BUFFER_LIMIT)
        this.notify()
      },
      onOpen: () => {
        if (this.stopped) return
        this.sseConnected = true
        this.streamAttempts = 0
        this.markSuccess()
        // 断线期间的缺口：重新拉取一次事件（同 eventId 去重），不用 Mock/随机数据填补
        void this.resyncEvents(knownIds)
        this.notify()
      },
      onError: (message) => {
        if (this.stopped) return
        this.sseConnected = false
        this.lastError = message
        this.status = this.lastSuccessAt === null ? 'offline' : 'degraded'
        this.notify()
        this.scheduleStreamReconnect()
      },
    })
  }

  /** SSE 断线重连（指数退避，上限 15s）；stop() 后不再重连 */
  private scheduleStreamReconnect(): void {
    if (this.stopped) return
    this.streamAttempts += 1
    const delay = Math.min(STREAM_RETRY_BASE_MS * 2 ** (this.streamAttempts - 1), STREAM_RETRY_MAX_MS)
    if (this.streamRetryTimer !== null) clearTimeout(this.streamRetryTimer)
    this.streamRetryTimer = setTimeout(() => {
      this.streamRetryTimer = null
      if (!this.stopped && !this.sseConnected) this.openStream()
    }, delay)
    ;(this.streamRetryTimer as unknown as { unref?: () => void }).unref?.()
  }

  /** 断线恢复后补齐事件（只追加未知 eventId；缺口不填造数据） */
  private async resyncEvents(knownIds: Set<string>): Promise<void> {
    const result = await getEvents({ limit: 1_000 })
    if (this.stopped) return // stop() 之后迟到的响应不得写入
    if (!result.ok || result.data === null) return
    const merged = [...this.events]
    for (const dto of result.data) {
      if (knownIds.has(dto.eventId)) continue
      knownIds.add(dto.eventId)
      merged.push(toEvent(dto))
    }
    this.events = merged.sort((a, b) => (a.observedAt ?? a.ts) - (b.observedAt ?? b.ts)).slice(-EVENT_BUFFER_LIMIT)
    const latest = this.events.at(-1)
    if (latest) this.lastEventId = latest.id
    this.notify()
  }

  /** 最近 30 分钟、5 分钟一桶的事件计数（数据来自已接收的真实 signal 事件；空窗口返回 0） */
  private buildTrend(equipmentId: string): TrendPoint[] {
    const bucketMs = 5 * 60_000
    const buckets = 6
    const end = Math.floor(Date.now() / bucketMs) * bucketMs
    const out: TrendPoint[] = []
    for (let index = buckets - 1; index >= 0; index -= 1) {
      const ts = end - index * bucketMs
      const events = this.events.filter(
        (event) => event.equipmentId === equipmentId && event.kind === 'signal' && event.ts >= ts && event.ts < ts + bucketMs,
      ).length
      out.push({ ts, events, cycles: 0, anomalies: 0, metricAvg: null, activityMs: 0 })
    }
    return out
  }

  private toRuntime(config: EquipmentConfig): EquipmentRuntime {
    const points = this.points.get(config.id) ?? config.points ?? []
    const state = this.states.get(config.id) ?? emptyState(config, points)
    const cycles = this.cycles.filter((cycle) => cycle.equipmentId === config.id)
    return {
      config,
      points,
      rule: config.rule,
      state,
      phases: [],
      cycles,
      anomalies: [],
      timeline: [],
      // R03：必须产出真正的 `DailyStats` 契约（此前误用 cycleCount/anomalyCount/averageCycleMs，
      // 又被 `as unknown as EquipmentRuntime` 掩盖，导致总览页把 undefined 渲染成 NaN）。
      stats: {
        windowStart: Date.now() - 24 * 3_600_000,
        windowEnd: Date.now(),
        signalEvents: this.events.filter((ev) => ev.equipmentId === config.id && ev.kind === 'signal').length,
        cycles: cycles.length,
        anomalies: 0,
        metricAvg: cycles.length === 0 ? null : cycles.reduce((sum, cycle) => sum + cycle.totalMs, 0) / cycles.length,
        metricMin: cycles.length === 0 ? null : Math.min(...cycles.map((cycle) => cycle.totalMs)),
        metricMax: cycles.length === 0 ? null : Math.max(...cycles.map((cycle) => cycle.totalMs)),
        // 正式口径不提供"演示活动占比" → 明确为 null（页面显示 --，不编造）
        activityRatioDemo: null,
      },
      // 采集趋势：用**真实事件**按 5 分钟分桶（最近 30 分钟），空窗口即为空数组（图上显示空态，不造点）
      trend: this.buildTrend(config.id),
    }
  }
}
