import type { CommEvent, DataQuality, SignalEvent } from '../../../../src/models/types'
import { signalDedupeKey } from '../../../../src/models/contract'
import {
  DEFAULT_COMM_HEARTBEAT_MS,
  MAX_COMM_HEARTBEAT_MS,
  MIN_COMM_HEARTBEAT_MS,
  type CollectorDeviceConfig,
  type CollectorPointConfig,
} from './config'
import { ModbusTcpClient } from './client'
import { METRIC, gauge, inc, observe } from '../../observability/metrics'
import { classifyModbusError } from '../../observability/errors'
import { log } from '../../observability/logger'

/**
 * 设备轮询器：轮询 → 电平判定 → 去抖 → 变化检测 → 事件生成 → 通信健康。
 *
 * 设计要点（P003 §4/§6）：
 *  - 只有"稳定且发生变化"的电平才产生事件（去抖窗口可配置）；
 *  - 首次成功轮询视为一次状态同步，产生初始电平事件（quality=good）；
 *  - 断线期间不产生任何信号事件；恢复后按当前实际电平做一次 resync（quality=uncertain）；
 *  - 连续失败达到阈值才判 offline，避免网络抖动被误判为断线；
 *  - 事件时间戳 = 读取完成时刻（轮询观测时间），不是物理动作发生时间。
 *  - **周期成功心跳（P011/W5-R02）**：连续成功轮询时按 `heartbeatIntervalMs`（默认 10s）
 *    上报一条 `comm/online`，使既有 `staleSignalMs` 陈旧判定只在**真正停止采集**时触发；
 *    心跳只在真实读取成功后产生，离线/失败期间自然停止，恢复时立即上报恢复事件。
 */

export type PollerPhase = 'idle' | 'online' | 'offline'

export interface DeviceHealth {
  equipmentId: string
  /** 轮询实例（多端点时为 `${equipmentId}@${endpointId}`） */
  instanceId: string
  phase: PollerPhase
  connected: boolean
  lastSuccessAt: number | null
  lastFailureAt: number | null
  lastLatencyMs: number | null
  consecutiveFailures: number
  totalPolls: number
  totalFailures: number
  lastError: string | null
  /** 最近一次周期成功心跳时刻（W5-R02） */
  lastHeartbeatAt: number | null
  /** 累计上报的周期心跳条数（不含连接/恢复事件） */
  heartbeats: number
  /** 生效的心跳间隔 */
  heartbeatIntervalMs: number
  points: { pointId: string; channel: string; raw: 0 | 1; logical: 0 | 1; quality: DataQuality }[]
}

export interface PollerSink {
  signal(event: SignalEvent): void
  comm(event: CommEvent): void
  health(health: DeviceHealth): void
}

interface DebounceState {
  candidate: 0 | 1 | null
  candidateSince: number
  emitted: 0 | 1 | null
  lastEventAt: number | null
}

export class DevicePoller {
  private client: ModbusTcpClient
  private timer: ReturnType<typeof setInterval> | null = null
  private phase: PollerPhase = 'idle'
  private consecutiveFailures = 0
  private totalPolls = 0
  private totalFailures = 0
  private lastSuccessAt: number | null = null
  private lastFailureAt: number | null = null
  private lastLatencyMs: number | null = null
  private lastError: string | null = null
  private debounce = new Map<string, DebounceState>()
  private latest = new Map<string, { raw: 0 | 1; logical: 0 | 1; quality: DataQuality }>()
  private busy = false
  private stopped = false
  private lastHeartbeatAt: number | null = null
  private heartbeats = 0

  constructor(
    readonly device: CollectorDeviceConfig,
    private readonly sink: PollerSink,
    private readonly options: { now?: () => number } = {},
  ) {
    this.client = new ModbusTcpClient(device)
    for (const p of device.points) {
      this.debounce.set(p.pointId, { candidate: null, candidateSince: 0, emitted: null, lastEventAt: null })
    }
  }

  start(): void {
    if (this.timer) return
    this.stopped = false
    void this.pollOnce()
    this.timer = setInterval(() => void this.pollOnce(), this.device.pollIntervalMs)
  }

  stop(): void {
    this.stopped = true
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    this.client.close()
    this.phase = 'idle'
  }

  health(): DeviceHealth {
    return {
      equipmentId: this.device.equipmentId,
      instanceId: this.device.instanceId ?? this.device.equipmentId,
      phase: this.phase,
      connected: this.client.isConnected,
      lastSuccessAt: this.lastSuccessAt,
      lastFailureAt: this.lastFailureAt,
      lastLatencyMs: this.lastLatencyMs,
      consecutiveFailures: this.consecutiveFailures,
      totalPolls: this.totalPolls,
      totalFailures: this.totalFailures,
      lastError: this.lastError,
      lastHeartbeatAt: this.lastHeartbeatAt,
      heartbeats: this.heartbeats,
      heartbeatIntervalMs: this.heartbeatIntervalMs(),
      points: this.device.points.map((p) => {
        const v = this.latest.get(p.pointId)
        return {
          pointId: p.pointId,
          channel: p.channel,
          raw: v?.raw ?? 0,
          logical: v?.logical ?? 0,
          quality: v?.quality ?? 'good',
        }
      }),
    }
  }

  /** 单次轮询（可被验证脚本直接调用，避免依赖定时器） */
  async pollOnce(): Promise<void> {
    if (this.busy || this.stopped) return
    this.busy = true
    this.totalPolls += 1
    inc(METRIC.pollTotal, 1, { equipmentId: this.device.equipmentId })
    const pollStartedAt = Date.now()
    try {
      if (!this.client.isConnected) {
        try {
          await this.client.connect()
        } catch (err) {
          this.onFailure(this.now(), err)
          return
        }
      }
      const { readings, latencyMs } = await this.client.readAll()
      observe(METRIC.pollDuration, Date.now() - pollStartedAt, { equipmentId: this.device.equipmentId })
      this.onSuccess(this.now(), readings, latencyMs)
    } catch (err) {
      this.client.close()
      this.onFailure(this.now(), err)
    } finally {
      this.busy = false
    }
  }

  /* ---------------- 成功 ---------------- */

  private onSuccess(
    at: number,
    readings: { pointId: string; raw: 0 | 1; logical: 0 | 1 }[],
    latencyMs: number,
  ): void {
    const wasOffline = this.phase === 'offline'
    this.consecutiveFailures = 0
    this.lastSuccessAt = at
    this.lastLatencyMs = latencyMs
    this.lastError = null

    if (this.phase !== 'online') {
      this.phase = 'online'
      this.sink.comm(this.commEvent(at, 'online', wasOffline ? 'Modbus TCP 连接恢复，开始状态同步' : 'Modbus TCP 连接建立'))
      // 连接/恢复事件本身即一次"通信成功时刻"，心跳计时从此刻重新开始
      this.lastHeartbeatAt = at
    } else {
      // 周期成功心跳：只在**本次读取确实成功**之后产生，绝不由独立定时器伪造
      const interval = this.heartbeatIntervalMs()
      if (this.lastHeartbeatAt === null || at - this.lastHeartbeatAt >= interval) {
        this.lastHeartbeatAt = at
        this.heartbeats += 1
        inc(METRIC.commHeartbeatTotal, 1, { equipmentId: this.device.equipmentId })
        this.sink.comm(
          this.commEvent(
            at,
            'online',
            `Modbus TCP 轮询正常（周期心跳 ${interval}ms，累计轮询 ${this.totalPolls} 次，延迟 ${latencyMs}ms）`,
          ),
        )
      }
    }

    for (const reading of readings) {
      const point = this.device.points.find((p) => p.pointId === reading.pointId)
      if (!point) continue
      const quality: DataQuality = wasOffline ? 'uncertain' : (point.quality ?? 'good')
      this.latest.set(reading.pointId, { raw: reading.raw, logical: reading.logical, quality })
      this.evaluate(point, reading.logical, at, quality, wasOffline)
    }
    this.sink.health(this.health())
  }

  /* ---------------- 失败 ---------------- */

  private onFailure(at: number, err: unknown): void {
    this.consecutiveFailures += 1
    this.totalFailures += 1
    this.lastFailureAt = at
    this.lastError = String(err instanceof Error ? err.message : err)

    inc(METRIC.pollFailedTotal, 1, { equipmentId: this.device.equipmentId })
    if (this.phase !== 'offline' && this.consecutiveFailures >= this.device.failureThreshold) {
      this.phase = 'offline'
      log().error('collector.offline', '通信中断', {
        component: 'modbus',
        errorCode: 'ACQ_COMM_OFFLINE',
        equipmentId: this.device.equipmentId,
        endpointId: this.device.instanceId ?? this.device.equipmentId,
        consecutiveFailures: this.consecutiveFailures,
        err: this.lastError,
      })
      this.sink.comm(this.commEvent(at, 'offline', `Modbus 读取连续失败 ${this.consecutiveFailures} 次：${this.lastError}`))
    } else if (this.phase === 'online' && this.consecutiveFailures === 1) {
      // 仅在首次失败时提示质量下降，避免轮询失败刷屏
      log().warn('collector.read_failed', 'Modbus 读取失败', {
        component: 'modbus',
        errorCode: classifyModbusError(this.lastError),
        equipmentId: this.device.equipmentId,
        err: this.lastError,
      })
      this.sink.comm(this.commEvent(at, 'degraded', `Modbus 读取失败（第 1 次）：${this.lastError}`))
    }
    gauge(METRIC.collectorUptime, Math.round(process.uptime()), { equipmentId: this.device.equipmentId })
    this.sink.health(this.health())
  }

  /* ---------------- 去抖与事件 ---------------- */

  private evaluate(
    point: CollectorPointConfig,
    level: 0 | 1,
    at: number,
    quality: DataQuality,
    resync: boolean,
  ): void {
    const state = this.debounce.get(point.pointId)!
    if (resync) {
      // F03：通信恢复只做电平快照（snapshot），不产生动作起点；
      // 与断线前已知电平不同时仍记录，便于诊断，但 origin=snapshot 不参与周期识别。
      if (state.emitted !== level) {
        this.emit(point, level, at, 'uncertain', 'snapshot')
        state.emitted = level
      }
      state.candidate = level
      state.candidateSince = at
      return
    }

    if (state.candidate !== level) {
      state.candidate = level
      state.candidateSince = at
    }

    const stableMs = at - state.candidateSince
    if (stableMs < point.debounceMs) return

    if (state.emitted !== level) {
      // 首次采集（emitted == null）为状态快照，不是动作事件
      const isFirstSnapshot = state.emitted == null
      this.emit(point, level, at, quality, isFirstSnapshot ? 'snapshot' : 'transition')
      state.emitted = level
    }
  }

  private emit(
    point: CollectorPointConfig,
    level: 0 | 1,
    at: number,
    quality: DataQuality,
    origin: 'transition' | 'snapshot',
  ): void {
    const edge = level === 1 ? 'rising' : 'falling'
    const state = this.debounce.get(point.pointId)!
    state.lastEventAt = at
    this.sink.signal({
      id: `sig-${this.device.equipmentId}-${point.channel}-${at}`,
      equipmentId: this.device.equipmentId,
      ts: at,
      observedAt: at,
      receivedAt: at,
      source: 'live',
      quality,
      kind: 'signal',
      pointId: point.pointId,
      channel: point.channel,
      level,
      edge,
      origin,
      sequence: undefined,
      collectorId: 'collector',
      dedupeKey: signalDedupeKey({
        equipmentId: this.device.equipmentId,
        pointId: point.pointId,
        observedAt: at,
        edge,
        level,
      }),
      ruleVersion: undefined,
    })
  }

  private commEvent(at: number, status: 'online' | 'offline' | 'degraded', detail: string): CommEvent {
    return {
      id: `comm-${this.device.equipmentId}-${at}-${status}`,
      equipmentId: this.device.equipmentId,
      ts: at,
      observedAt: at,
      receivedAt: at,
      source: 'live',
      quality: 'good',
      kind: 'comm',
      status,
      detail,
      latencyMs: this.lastLatencyMs ?? undefined,
    }
  }

  /** 生效的心跳间隔（配置值经钳制，保证明显小于 45s 陈旧阈值） */
  private heartbeatIntervalMs(): number {
    const configured = this.device.heartbeatIntervalMs ?? DEFAULT_COMM_HEARTBEAT_MS
    if (!Number.isFinite(configured)) return DEFAULT_COMM_HEARTBEAT_MS
    return Math.min(MAX_COMM_HEARTBEAT_MS, Math.max(MIN_COMM_HEARTBEAT_MS, Math.round(configured)))
  }

  private now(): number {
    return this.options.now ? this.options.now() : Date.now()
  }
}
