import ModbusRTU from 'modbus-serial'
import type { ServerTCP } from 'modbus-serial/ServerTCP'
import { EventEmitter } from 'node:events'

/**
 * Modbus TCP 模拟从站（真协议、真 TCP）
 *
 * 使用成熟实现 modbus-serial 的 ServerTCP：
 *  - 线上是标准 MBAP 帧（库内部去掉 MBAP、补齐 CRC，再恢复 MBAP 发送），
 *    因此第三方 Modbus TCP 客户端（含 modbus-serial Client / 现场网关）可直接连接。
 *  - 故障注入：
 *      * `silent`   ：不回调 → 从站无响应，客户端超时
 *      * `exception`：返回 Modbus 异常码（0x04 slave device failure）
 *      * 断网       ：`dropConnections()` / `stop()` 直接销毁 TCP 连接
 *
 * 注意：寄存器布局是**测试配置**，不代表亿佰特 M31 或任何现场模块的真实映射。
 */

export type SlaveFault = 'none' | 'silent' | 'exception'

export interface TruthEntry {
  seq: number
  at: number
  equipmentId: string
  pointId: string
  level: 0 | 1
  source: 'sim'
  note: string
}

/** 动作真值记录器：模拟器每次改变 DI 时打点，作为捕获率与时间误差的基准 */
export class TruthRecorder {
  private entries: TruthEntry[] = []
  private seq = 0

  record(input: Omit<TruthEntry, 'seq' | 'source'>): TruthEntry {
    this.seq += 1
    const entry: TruthEntry = { ...input, seq: this.seq, source: 'sim' }
    this.entries.push(entry)
    return entry
  }

  all(): TruthEntry[] {
    return [...this.entries]
  }

  between(from: number, to: number): TruthEntry[] {
    return this.entries.filter((e) => e.at >= from && e.at <= to)
  }

  clear(): void {
    this.entries = []
    this.seq = 0
  }
}

export interface SimulatedSlaveOptions {
  equipmentId: string
  port: number
  host?: string
  unitId?: number
  discreteInputCount?: number
  coilCount?: number
  inputRegisterCount?: number
  holdingRegisterCount?: number
}

export interface SimulatedSlaveEvents {
  started: () => void
  stopped: () => void
  request: (info: { functionCode: number; address: number; unitId: number }) => void
}

export class SimulatedSlave extends EventEmitter {
  readonly equipmentId: string
  readonly port: number
  readonly unitId: number
  readonly truth = new TruthRecorder()

  private server: ServerTCP | null = null
  private fault: SlaveFault = 'none'
  private responseDelayMs = 0
  private discreteInputs: boolean[]
  private coils: boolean[]
  private inputRegisters: number[]
  private holdingRegisters: number[]
  private requestCount = 0
  private exceptionCount = 0
  private timeoutCount = 0

  constructor(private readonly opts: SimulatedSlaveOptions) {
    super()
    this.equipmentId = opts.equipmentId
    this.port = opts.port
    this.unitId = opts.unitId ?? 1
    this.discreteInputs = new Array(opts.discreteInputCount ?? 16).fill(false)
    this.coils = new Array(opts.coilCount ?? 16).fill(false)
    this.inputRegisters = new Array(opts.inputRegisterCount ?? 16).fill(0)
    this.holdingRegisters = new Array(opts.holdingRegisterCount ?? 16).fill(0)
  }

  /* ---------------- 生命周期 ---------------- */

  async start(): Promise<void> {
    if (this.server) return
    const vector = {
      getDiscreteInput: (addr: number, _unitID: number, cb: (err: Error | null, value?: boolean) => void) => {
        this.requestCount += 1
        this.emit('request', { functionCode: 2, address: addr, unitId: this.unitId })
        if (this.fault === 'silent') {
          this.timeoutCount += 1
          return // 不回调 → 客户端超时
        }
        if (this.fault === 'exception') {
          this.exceptionCount += 1
          const err = Object.assign(new Error('simulated slave failure'), { modbusErrorCode: 0x04 })
          return cb(err)
        }
        if (addr >= this.discreteInputs.length) {
          const err = Object.assign(new Error('illegal data address'), { modbusErrorCode: 0x02 })
          return cb(err)
        }
        const value = this.discreteInputs[addr]
        if (this.responseDelayMs > 0) setTimeout(() => cb(null, value), this.responseDelayMs)
        else cb(null, value)
      },
      getCoil: (addr: number, _unitID: number, cb: (err: Error | null, value?: boolean) => void) => {
        this.requestCount += 1
        this.emit('request', { functionCode: 1, address: addr, unitId: this.unitId })
        if (this.fault === 'exception') {
          const err = Object.assign(new Error('simulated slave failure'), { modbusErrorCode: 0x04 })
          return cb(err)
        }
        cb(null, this.coils[addr] ?? false)
      },
      getInputRegister: (addr: number, _unitID: number, cb: (err: Error | null, value?: number) => void) => {
        this.requestCount += 1
        if (this.fault === 'exception') {
          const err = Object.assign(new Error('simulated slave failure'), { modbusErrorCode: 0x04 })
          return cb(err)
        }
        cb(null, this.inputRegisters[addr] ?? 0)
      },
      getHoldingRegister: (addr: number, _unitID: number, cb: (err: Error | null, value?: number) => void) => {
        this.requestCount += 1
        if (this.fault === 'exception') {
          const err = Object.assign(new Error('simulated slave failure'), { modbusErrorCode: 0x04 })
          return cb(err)
        }
        cb(null, this.holdingRegisters[addr] ?? 0)
      },
      getMultipleInputRegisters: (
        addr: number,
        length: number,
        _unitID: number,
        cb: (err: Error | null, values?: number[]) => void,
      ) => {
        this.requestCount += 1
        if (this.fault === 'exception') {
          const err = Object.assign(new Error('simulated slave failure'), { modbusErrorCode: 0x04 })
          return cb(err)
        }
        cb(null, this.inputRegisters.slice(addr, addr + length))
      },
      getMultipleHoldingRegisters: (
        addr: number,
        length: number,
        _unitID: number,
        cb: (err: Error | null, values?: number[]) => void,
      ) => {
        this.requestCount += 1
        if (this.fault === 'exception') {
          const err = Object.assign(new Error('simulated slave failure'), { modbusErrorCode: 0x04 })
          return cb(err)
        }
        cb(null, this.holdingRegisters.slice(addr, addr + length))
      },
      setRegister: (addr: number, value: number, _unitID: number, cb: (err: Error | null) => void) => {
        this.holdingRegisters[addr] = value
        cb(null)
      },
      setCoil: (addr: number, value: boolean, _unitID: number, cb: (err: Error | null) => void) => {
        this.coils[addr] = value
        cb(null)
      },
    }

    await new Promise<void>((resolve, reject) => {
      try {
        // modbus-serial 的 ServerTCP 以命名空间成员导出（index.js）
        this.server = new (ModbusRTU as unknown as { ServerTCP: new (v: unknown, o: unknown) => ServerTCP }).ServerTCP(vector, {
          host: this.opts.host ?? '127.0.0.1',
          port: this.port,
          unitID: this.unitId,
          debug: false,
        })
      } catch (err) {
        reject(err)
        return
      }
      const srv = this.server as unknown as {
        on(event: string, listener: (...args: unknown[]) => void): void
      }
      srv.on('initialized', () => resolve())
      srv.on('serverError', (err) => reject(err as Error))
      setTimeout(() => resolve(), 300)
    })
    this.emit('started')
  }

  async stop(): Promise<void> {
    this.dropConnections()
    const server = this.server
    this.server = null
    if (server) {
      await new Promise<void>((resolve) => {
        try {
          server.close(() => resolve())
        } catch {
          resolve()
        }
      })
    }
    this.emit('stopped')
  }

  /** 模拟网络中断：只断开现有连接，监听端口保留（客户端会立即重连） */
  dropConnections(): void {
    const socks = (this.server as unknown as { socks?: Map<unknown, unknown> } | null)?.socks
    if (!socks) return
    for (const sock of socks.keys()) {
      try {
        ;(sock as { destroy: () => void }).destroy()
      } catch {
        /* ignore */
      }
    }
  }

  /* ---------------- 故障注入 ---------------- */

  setFault(fault: SlaveFault): void {
    this.fault = fault
  }

  getFault(): SlaveFault {
    return this.fault
  }

  setResponseDelay(ms: number): void {
    this.responseDelayMs = ms
  }

  /* ---------------- DI 状态与真值 ---------------- */

  /** 改变 DI 状态并记录真值（at 默认为当前时间，可显式传入以构造可控脉冲） */
  setDiscreteInput(
    address: number,
    value: boolean,
    meta: { pointId: string; note?: string; at?: number } = { pointId: `di${address}` },
  ): TruthEntry {
    this.discreteInputs[address] = value
    return this.truth.record({
      at: meta.at ?? Date.now(),
      equipmentId: this.equipmentId,
      pointId: meta.pointId,
      level: value ? 1 : 0,
      note: meta.note ?? '',
    })
  }

  setCoilValue(address: number, value: boolean): void {
    this.coils[address] = value
  }

  setInputRegister(address: number, value: number): void {
    this.inputRegisters[address] = value
  }

  setHoldingRegister(address: number, value: number): void {
    this.holdingRegisters[address] = value
  }

  readDiscreteInput(address: number): boolean {
    return this.discreteInputs[address] ?? false
  }

  snapshotDiscreteInputs(): boolean[] {
    return [...this.discreteInputs]
  }

  stats() {
    return {
      equipmentId: this.equipmentId,
      port: this.port,
      requests: this.requestCount,
      exceptions: this.exceptionCount,
      timeouts: this.timeoutCount,
      fault: this.fault,
      running: this.server != null,
    }
  }
}
