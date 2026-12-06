import { readFileSync } from 'node:fs'

/**
 * 采集端配置（P003 §2 要求：IO 地址、寄存器映射、极性、轮询参数全部配置化）
 *
 * 注意：这里的寄存器布局是**测试配置**，不代表亿佰特 M31 等现场模块的真实映射；
 * 现场核实后只需替换本文件/devices[].points[]，采集核心代码无需改动。
 */

export type RegisterType = 'discrete-input' | 'coil' | 'input-register' | 'holding-register'

export interface CollectorPointConfig {
  pointId: string
  channel: string
  registerType: RegisterType
  /** 0 基地址（Modbus PDU 地址） */
  address: number
  /** 寄存器类型才使用；表示取第几位（0-15） */
  bit?: number
  /** 逻辑有效电平：raw 值与该值相等时视为有效 */
  activeLevel: 0 | 1
  /** 去抖窗口：电平需稳定该时长才产生事件 */
  debounceMs: number
  /** 事件质量（用于灰区/存疑通道） */
  quality?: 'good' | 'uncertain'
}

/**
 * 周期通信心跳（P011 / W5-R02）
 *
 * 背景：采集端原先只在"连接 / 首次失败 / 断线"时上报 `comm` 事件，没有任何周期成功心跳，
 * 于是 `deriveCommFromEvents().lastCommAt` 在长时间正常运行时也会不断变老，
 * 触发既有 `staleSignalMs`（默认 45000ms）判定出 **假的"心跳过期"** 诊断。
 *
 * 约束（不修改冻结的健康判定契约）：
 *  - 心跳**只在一次真实成功的 Modbus 读取之后**产生，不允许独立定时器无条件伪造；
 *  - 默认 10s（明显小于 45000ms），可配置范围 [1000, 20000]；
 *  - 断线/离线期间没有成功读取 → 心跳自然停止；
 *  - 事件 ID 与 `eventDedupeKey` 保持"设备+comm+观测时刻+状态"的唯一性与幂等。
 */
export const DEFAULT_COMM_HEARTBEAT_MS = 10_000
export const MIN_COMM_HEARTBEAT_MS = 1_000
export const MAX_COMM_HEARTBEAT_MS = 20_000

export interface CollectorDeviceConfig {
  equipmentId: string
  /**
   * 轮询实例标识（P004）：同一设备可能有多个采集端点 → 多个轮询器，
   * 但事件仍归属同一 equipmentId。缺省等于 equipmentId。
   */
  instanceId?: string
  host: string
  port: number
  unitId: number
  pollIntervalMs: number
  timeoutMs: number
  reconnectDelayMs: number
  /** 连续失败多少次后判定通信中断 */
  failureThreshold: number
  /** 周期成功心跳间隔（仅在实际读取成功后上报）；缺省 DEFAULT_COMM_HEARTBEAT_MS */
  heartbeatIntervalMs?: number
  points: CollectorPointConfig[]
}

export interface CollectorConfig {
  collectorId: string
  /** 事件投递地址（POST /api/v1/ingest） */
  ingestUrl: string
  /** Bearer Token；服务端未配置 Token 时 ingest 接口关闭 */
  ingestToken: string
  /** ingest 请求超时（默认 30s）：慢但成功的批次不得被 abort 后重试 */
  ingestTimeoutMs?: number
  flushIntervalMs: number
  maxBatchSize: number
  retry: { maxAttempts: number; baseDelayMs: number; maxDelayMs: number }
  queue: { path: string; maxEvents: number; overflow: 'drop-oldest' | 'reject' }
  devices: CollectorDeviceConfig[]
}

const REGISTER_TYPES: RegisterType[] = ['discrete-input', 'coil', 'input-register', 'holding-register']

export function validateCollectorConfig(raw: unknown): { config: CollectorConfig; errors: string[] } {
  const errors: string[] = []
  const c = raw as Partial<CollectorConfig>
  if (!c || typeof c !== 'object') return { config: c as CollectorConfig, errors: ['配置必须是对象'] }
  if (!c.collectorId) errors.push('缺少 collectorId')
  if (!c.ingestUrl) errors.push('缺少 ingestUrl')
  if (!Array.isArray(c.devices) || c.devices.length === 0) errors.push('devices 不能为空')

  for (const d of c.devices ?? []) {
    const prefix = `device[${d.equipmentId ?? '?'}]`
    if (!d.equipmentId) errors.push(`${prefix} 缺少 equipmentId`)
    if (!d.host) errors.push(`${prefix} 缺少 host`)
    if (!d.port) errors.push(`${prefix} 缺少 port`)
    if (!d.points?.length) errors.push(`${prefix} points 不能为空`)
    if (d.heartbeatIntervalMs != null) {
      if (typeof d.heartbeatIntervalMs !== 'number' || !Number.isFinite(d.heartbeatIntervalMs)) {
        errors.push(`${prefix} heartbeatIntervalMs 必须是数字`)
      } else if (
        d.heartbeatIntervalMs < MIN_COMM_HEARTBEAT_MS ||
        d.heartbeatIntervalMs > MAX_COMM_HEARTBEAT_MS
      ) {
        errors.push(
          `${prefix} heartbeatIntervalMs 必须在 [${MIN_COMM_HEARTBEAT_MS}, ${MAX_COMM_HEARTBEAT_MS}]ms（须明显小于 staleSignalMs）`,
        )
      }
    }
    const seen = new Set<string>()
    for (const p of d.points ?? []) {
      if (!p.pointId) errors.push(`${prefix} 点位缺少 pointId`)
      if (seen.has(p.channel)) errors.push(`${prefix} 通道重复：${p.channel}`)
      seen.add(p.channel)
      if (!REGISTER_TYPES.includes(p.registerType)) errors.push(`${prefix}.${p.pointId} 不支持的寄存器类型 ${p.registerType}`)
      if (p.registerType === 'discrete-input' || p.registerType === 'coil') {
        if (p.bit != null) errors.push(`${prefix}.${p.pointId} 位寄存器不应配置 bit`)
      } else if (p.bit == null) {
        errors.push(`${prefix}.${p.pointId} 寄存器类型必须配置 bit`)
      }
      if (p.activeLevel !== 0 && p.activeLevel !== 1) errors.push(`${prefix}.${p.pointId} activeLevel 必须为 0 或 1`)
    }
  }

  const config: CollectorConfig = {
    collectorId: c.collectorId ?? 'collector-01',
    ingestUrl: c.ingestUrl ?? '',
    ingestToken: c.ingestToken ?? '',
    ingestTimeoutMs: Number(c.ingestTimeoutMs ?? 30_000),
    flushIntervalMs: c.flushIntervalMs ?? 500,
    maxBatchSize: c.maxBatchSize ?? 200,
    retry: c.retry ?? { maxAttempts: 5, baseDelayMs: 300, maxDelayMs: 5000 },
    queue: c.queue ?? { path: '.data/collector-queue.json', maxEvents: 5000, overflow: 'drop-oldest' },
    devices: (c.devices ?? []).map((d) => ({
      ...d,
      pollIntervalMs: d.pollIntervalMs ?? 200,
      timeoutMs: d.timeoutMs ?? 800,
      reconnectDelayMs: d.reconnectDelayMs ?? 1000,
      failureThreshold: d.failureThreshold ?? 3,
      heartbeatIntervalMs: d.heartbeatIntervalMs ?? DEFAULT_COMM_HEARTBEAT_MS,
      points: (d.points ?? []).map((p) => ({ ...p, debounceMs: p.debounceMs ?? 0, quality: p.quality ?? 'good' })),
    })),
  }
  return { config, errors }
}

export function loadCollectorConfig(path: string): CollectorConfig {
  const raw = JSON.parse(readFileSync(path, 'utf8'))
  const { config, errors } = validateCollectorConfig(raw)
  if (errors.length) throw new Error(`采集配置校验失败：\n- ${errors.join('\n- ')}`)
  return config
}
