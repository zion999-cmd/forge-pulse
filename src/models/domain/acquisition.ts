/**
 * P004 — 采集资源模型（采集器 / 端点 / 物理通道 / 逻辑信号点 / 绑定）
 *
 * 核心解耦（提案 §5）：
 *   设备（业务） ── signal_point ── signal_binding ── acquisition_channel ── acquisition_endpoint ── collector
 *
 * 关键约束：
 *  - 一个采集器可服务多台设备；一个端点可承载多台设备的通道；
 *  - 一台设备可从多个端点取信号；
 *  - 更换 I/O 模块只改绑定，逻辑点位与历史事件身份不变；
 *  - 代码中不得假设"一设备一 IP""每台最多 2 DI""DI-01 必为起点"。
 */

export type CollectorId = string
export type EndpointId = string
export type ChannelId = string
export type SignalPointId = string

export type AcquisitionProtocol = 'modbus-tcp' | 'opc-ua' | 'mqtt' | 'manual'
export type RegisterType = 'discrete-input' | 'coil' | 'input-register' | 'holding-register'
export type SignalType = 'boolean' | 'number' | 'enum'
export type SignalRole = 'cycle-start' | 'cycle-end' | 'arc-detect' | 'aux'

export interface Collector {
  collectorId: CollectorId
  name: string
  status: 'active' | 'inactive'
  /** 采集端配置版本（便于定位现场实际运行的配置） */
  configVersion: string
  metadata?: Record<string, unknown>
}

/** 实际可连接的采集端点（例如 Modbus TCP I/O 模块）；连接地址属于端点，不属于设备 */
export interface AcquisitionEndpoint {
  endpointId: EndpointId
  collectorId: CollectorId
  protocol: AcquisitionProtocol
  host: string
  port: number
  unitId: number
  pollIntervalMs: number
  timeoutMs: number
  status: 'active' | 'inactive'
  /** 备注：模块型号、现场位置等 */
  note?: string
}

export interface AcquisitionChannel {
  channelId: ChannelId
  endpointId: EndpointId
  registerType: RegisterType
  /** 0 基地址 */
  address: number
  /** 寄存器类型时用于取位（0-15） */
  bit?: number
  /** 原始数据类型（boolean 表示离散量） */
  dataType: 'boolean' | 'uint16' | 'int16'
  /** 逻辑有效电平（仅 boolean 有意义） */
  activeLevel: 0 | 1
  debounceMs: number
}

/** 逻辑信号点：业务层识别的信号身份，不绑定具体 IP/地址 */
export interface SignalPoint {
  pointId: SignalPointId
  equipmentId: string
  code: string
  name: string
  signalType: SignalType
  role: SignalRole
  unit?: string
  verified: boolean
  metadata?: Record<string, unknown>
}

/**
 * 逻辑点位 → 物理通道映射（带生效时间与配置版本）。
 * 换模块 = 新增一条绑定并把旧绑定 effectiveTo 关掉，历史事件身份不变。
 */
export interface SignalBinding {
  bindingId: string
  pointId: SignalPointId
  channelId: ChannelId
  effectiveFrom: number
  effectiveTo: number | null
  /** 引入该绑定的配置版本 */
  configVersion: string
  note?: string
}

export function channelAt(
  bindings: SignalBinding[],
  pointId: SignalPointId,
  ts: number,
): SignalBinding | null {
  return (
    bindings
      .filter((b) => b.pointId === pointId)
      .filter((b) => ts >= b.effectiveFrom && (b.effectiveTo == null || ts < b.effectiveTo))
      .sort((a, b) => b.effectiveFrom - a.effectiveFrom)[0] ?? null
  )
}

/** 找出冲突的活动绑定（同一时刻一个点位只能绑定一个通道） */
export function findActiveBindingConflicts(bindings: SignalBinding[]): string[] {
  const byPoint = new Map<string, SignalBinding[]>()
  for (const b of bindings) {
    const list = byPoint.get(b.pointId) ?? []
    list.push(b)
    byPoint.set(b.pointId, list)
  }
  const conflicts: string[] = []
  for (const [pointId, list] of byPoint) {
    const sorted = [...list].sort((a, b) => a.effectiveFrom - b.effectiveFrom)
    for (let i = 0; i < sorted.length; i++) {
      for (let j = i + 1; j < sorted.length; j++) {
        const a = sorted[i]
        const b = sorted[j]
        const aEnd = a.effectiveTo ?? Number.POSITIVE_INFINITY
        if (b.effectiveFrom < aEnd) conflicts.push(`${pointId}: ${a.bindingId} 与 ${b.bindingId} 时间重叠`)
      }
    }
  }
  return conflicts
}
