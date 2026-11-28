import ModbusRTU from 'modbus-serial'
import type { CollectorDeviceConfig, CollectorPointConfig } from './config'

/**
 * Modbus TCP 客户端封装（modbus-serial）。
 *
 * 职责：连接管理、单次块读取、错误归一化。不负责去抖/事件生成（在 poller.ts）。
 */
export interface PointReadResult {
  pointId: string
  raw: 0 | 1
  logical: 0 | 1
  registerType: CollectorPointConfig['registerType']
  address: number
}

export class ModbusTcpClient {
  private client: ModbusRTU | null = null
  private connected = false
  private connecting: Promise<void> | null = null

  constructor(private readonly device: CollectorDeviceConfig) {}

  get isConnected(): boolean {
    return this.connected
  }

  async connect(): Promise<void> {
    if (this.connected) return
    if (this.connecting) return this.connecting
    this.connecting = (async () => {
      const client = new ModbusRTU()
      client.setID(this.device.unitId)
      client.setTimeout(this.device.timeoutMs)
      await new Promise<void>((resolve, reject) => {
        client.connectTCP(this.device.host, { port: this.device.port }, (err?: Error | null) => {
          if (err) reject(err)
          else resolve()
        })
      })
      this.client = client
      this.connected = true
    })()
    try {
      await this.connecting
    } finally {
      this.connecting = null
    }
  }

  close(): void {
    try {
      this.client?.close(() => undefined)
    } catch {
      /* ignore */
    }
    this.client = null
    this.connected = false
  }

  /**
   * 一次轮询读取该设备的全部点位。
   * 按寄存器类型分组，并对连续地址做块读取，减少往返次数。
   */
  async readAll(): Promise<{ readings: PointReadResult[]; latencyMs: number }> {
    if (!this.client || !this.connected) throw new Error('modbus client 未连接')
    const started = Date.now()
    const readings: PointReadResult[] = []

    const groups = new Map<CollectorPointConfig['registerType'], CollectorPointConfig[]>()
    for (const p of this.device.points) {
      const list = groups.get(p.registerType) ?? []
      list.push(p)
      groups.set(p.registerType, list)
    }

    for (const [registerType, points] of groups) {
      const min = Math.min(...points.map((p) => p.address))
      const max = Math.max(...points.map((p) => p.address))
      const count = max - min + 1
      const client = this.client
      try {
        if (registerType === 'discrete-input') {
          const values = await client.readDiscreteInputs(min, count)
          const bits = values.data as boolean[]
          for (const p of points) readings.push(toReading(p, bits[p.address - min] ? 1 : 0))
        } else if (registerType === 'coil') {
          const values = await client.readCoils(min, count)
          const bits = values.data as boolean[]
          for (const p of points) readings.push(toReading(p, bits[p.address - min] ? 1 : 0))
        } else if (registerType === 'input-register') {
          const values = await client.readInputRegisters(min, count)
          const regs = values.data as number[]
          for (const p of points) readings.push(toReading(p, bitOf(regs[p.address - min], p.bit)))
        } else {
          const values = await client.readHoldingRegisters(min, count)
          const regs = values.data as number[]
          for (const p of points) readings.push(toReading(p, bitOf(regs[p.address - min], p.bit)))
        }
      } catch (err) {
        // 单组读失败即整轮失败：由 poller 记录通信异常
        throw normalizeModbusError(err, registerType, min, count)
      }
    }

    return { readings, latencyMs: Date.now() - started }
  }
}

function bitOf(register: number | undefined, bit: number | undefined): 0 | 1 {
  if (register == null || bit == null) return 0
  return ((register >> bit) & 1) === 1 ? 1 : 0
}

function toReading(p: CollectorPointConfig, raw: 0 | 1): PointReadResult {
  return {
    pointId: p.pointId,
    raw,
    logical: raw === p.activeLevel ? 1 : 0,
    registerType: p.registerType,
    address: p.address,
  }
}

export interface ModbusErrorInfo {
  message: string
  code: string
  retryable: boolean
}

export function normalizeModbusError(err: unknown, registerType: string, address: number, count: number): Error {
  const raw = err as { message?: string; modbusErrorCode?: number; name?: string; code?: string }
  const code = raw?.modbusErrorCode != null ? `EXCEPTION_${raw.modbusErrorCode}` : raw?.code ?? raw?.name ?? 'UNKNOWN'
  const wrapped = new Error(
    `${code}: 读取 ${registerType} address=${address} count=${count} 失败（${raw?.message ?? String(err)}）`,
  )
  ;(wrapped as Error & { modbusCode?: string }).modbusCode = code
  return wrapped
}
