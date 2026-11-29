import { Worker, MessageChannel, receiveMessageOnPort, type MessagePort as NodeMessagePort } from 'node:worker_threads'
import type { SqlDatabase, SqlResult } from '../database'

/**
 * 同步门面 / 异步驱动桥（R03）
 *
 * 背景：现有 Repository / IngestionService 是**同步** API；`pg` 只能异步调用。
 * 直接把 `SqlDatabase` 当成 `pg` 的适配目标是不成立的（无法在同步函数里 await）。
 *
 * 本文件给出一种**不改业务逻辑**的过渡方案：把异步驱动放进 worker 线程，
 * 主线程用 SharedArrayBuffer + Atomics.wait 做同步门面。
 * 业务层（Repository / PlantRepository / IngestionService）**一行不改**即可跑在异步驱动上。
 *
 * 局限（因此 P005 首选 async-native，而不是长期依赖本桥）：
 *  - 每次调用阻塞主线程直到 worker 完成，吞吐受单线程串行限制；
 *  - 不能在事务里发起嵌套异步任务；
 *  - 依赖 worker 线程与共享内存，调试成本高于 async/await。
 *
 * 用途：证明"异步驱动 + 单一业务实现"可行，并作为 P005 的对照基线（见
 * docs/architecture/pg-async-boundary.md）。
 */

interface BridgeOptions {
  file: string
  timeoutMs?: number
  workerFile?: URL
}

interface WorkerReply {
  id: number
  ok: boolean
  result?: unknown
  error?: string
}

export class WorkerBackedSqlDatabase implements SqlDatabase {
  readonly dialect = 'sqlite' as const
  private worker: Worker
  private port: NodeMessagePort
  private signal: SharedArrayBuffer
  private flag: Int32Array
  private seq = 0
  private closed = false
  private readonly timeoutMs: number

  constructor(options: BridgeOptions) {
    this.timeoutMs = options.timeoutMs ?? 10_000
    this.signal = new SharedArrayBuffer(4)
    this.flag = new Int32Array(this.signal)
    const { port1, port2 } = new MessageChannel()
    this.port = port1
    const workerFile = options.workerFile ?? new URL('./sqlite-async-worker.mjs', import.meta.url)
    this.worker = new Worker(workerFile, {
      workerData: { file: options.file, port: port2, signal: this.signal },
      transferList: [port2],
    })
    this.worker.unref()
    // 等待 worker 就绪
    this.awaitSignal()
    receiveMessageOnPort(this.port)
  }

  private awaitSignal(): void {
    if (Atomics.load(this.flag, 0) === 1) return
    const status = Atomics.wait(this.flag, 0, 0, this.timeoutMs)
    if (status === 'timed-out') throw new Error('worker 数据库调用超时')
  }

  private call<T>(op: string, payload: unknown): T {
    if (this.closed) throw new Error('数据库已关闭')
    this.seq += 1
    const id = this.seq
    Atomics.store(this.flag, 0, 0)
    this.port.postMessage({ id, op, payload })
    this.awaitSignal()
    const received = receiveMessageOnPort(this.port)
    if (!received) throw new Error(`worker 未返回结果（op=${op}）`)
    const reply = received.message as WorkerReply
    if (!reply.ok) throw new Error(reply.error ?? 'worker 执行失败')
    return reply.result as T
  }

  async exec(sql: string): Promise<void> {
    this.call('exec', { sql })
  }

  async run(sql: string, params: unknown[] = []): Promise<SqlResult> {
    return this.call<SqlResult>('run', { sql, params })
  }

  async all<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
    return this.call<T[]>('all', { sql, params })
  }

  async get<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T | undefined> {
    return this.call<T | undefined>('get', { sql, params })
  }

  async transaction<T>(fn: (tx: import('../database').SqlDatabase) => Promise<T>): Promise<T> {
    this.call('begin', {})
    try {
      const result = await fn(this)
      this.call('commit', {})
      return result
    } catch (err) {
      try {
        this.call('rollback', {})
      } catch {
        /* 回滚失败不掩盖原始异常 */
      }
      throw err
    }
  }

  async readOnly<T>(_fn: (ro: import('../database').SqlDatabase) => Promise<T>): Promise<T> {
    throw new Error('WorkerBackedSqlDatabase 仅用于诊断，不支持只读事务')
  }

  async migrate(): Promise<void> {
    throw new Error('WorkerBackedSqlDatabase 仅用于诊断，不支持 migrate')
  }

  async close(): Promise<void> {
    if (this.closed) return
    try {
      this.call('close', {})
    } finally {
      this.closed = true
      this.port.close()
      void this.worker.terminate()
    }
  }
}

export function openWorkerBackedDatabase(file: string, timeoutMs = 10_000): WorkerBackedSqlDatabase {
  return new WorkerBackedSqlDatabase({ file, timeoutMs })
}
