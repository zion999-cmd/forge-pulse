import type { EquipmentEvent, SignalEvent } from '../../../../src/models/types'
import type { CollectorConfig } from './config'
import { DevicePoller, type DeviceHealth } from './poller'
import { PersistentEventQueue } from './queue'

/**
 * 采集端编排（P003 §4/§5/§6）
 *
 *   Modbus TCP 轮询（DevicePoller）
 *        │ 事件
 *        ▼
 *   有界可恢复队列（PersistentEventQueue，落盘）
 *        │ 批量
 *        ▼
 *   POST /api/v1/ingest（HttpIngestTransport）
 *
 * 关键语义：
 *  - 只有服务端返回"已持久化"（inserted）或"重复忽略"（duplicates）才 ack 出队；
 *  - 服务端不可用 → 保留队列并按退避重试，绝不丢弃；
 *  - 服务端明确拒绝（4xx 校验失败）→ 出队并计入 rejected，同时记录原因供排障；
 *  - "HTTP 请求发出"不等于"事件已存储"，判定以响应为准。
 */

export interface IngestResponse {
  status: 'persisted' | 'persisted_with_rejections' | 'rejected'
  inserted: number
  duplicates: number
  rejected: number
  message?: string
}

export interface IngestTransport {
  send(payload: { collectorId: string; batchId: string; events: EquipmentEvent[] }): Promise<IngestResponse>
  describe(): string
}

export class HttpIngestTransport implements IngestTransport {
  constructor(
    private readonly opts: { url: string; token: string; timeoutMs?: number; fetchImpl?: typeof fetch },
  ) {}

  describe(): string {
    return this.opts.url
  }

  async send(payload: { collectorId: string; batchId: string; events: EquipmentEvent[] }): Promise<IngestResponse> {
    const doFetch = this.opts.fetchImpl ?? fetch
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.opts.timeoutMs ?? 5000)
    try {
      const res = await doFetch(this.opts.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.opts.token}`,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      })
      const body = (await res.json().catch(() => ({}))) as {
        data?: { status: IngestResponse['status']; inserted: number; duplicates: number; rejected?: unknown[] }
        error?: { code: string; message: string; retryable?: boolean }
      }

      if (res.ok && body.data) {
        return {
          status: body.data.status,
          inserted: body.data.inserted ?? 0,
          duplicates: body.data.duplicates ?? 0,
          rejected: body.data.rejected?.length ?? 0,
        }
      }

      const retryable = res.status >= 500 || res.status === 429 || body.error?.retryable === true
      const err = new Error(`ingest 失败 HTTP ${res.status}: ${body.error?.code ?? 'unknown'} ${body.error?.message ?? ''}`)
      ;(err as Error & { retryable?: boolean }).retryable = retryable
      throw err
    } finally {
      clearTimeout(timer)
    }
  }
}

export interface CollectorStats {
  collectorId: string
  running: boolean
  transport: string
  queue: ReturnType<PersistentEventQueue['stats']>
  flushedBatches: number
  failedBatches: number
  retries: number
  lastFlushAt: number | null
  lastError: string | null
  devices: DeviceHealth[]
}

export interface CollectorOptions {
  transport?: IngestTransport
  queue?: PersistentEventQueue
  now?: () => number
  /** 后台刷新循环间隔（默认取 config.flushIntervalMs） */
  autoStart?: boolean
  onLog?: (line: string) => void
}

export class Collector {
  private pollers: DevicePoller[] = []
  private queue: PersistentEventQueue
  private transport: IngestTransport
  private flushTimer: ReturnType<typeof setInterval> | null = null
  private flushedBatches = 0
  private failedBatches = 0
  private retries = 0
  private lastFlushAt: number | null = null
  private lastError: string | null = null
  private running = false
  private flushingPromise: Promise<void> | null = null

  constructor(
    readonly config: CollectorConfig,
    private readonly opts: CollectorOptions = {},
  ) {
    this.queue = opts.queue ?? new PersistentEventQueue(config.queue)
    this.transport =
      opts.transport ??
      new HttpIngestTransport({ url: config.ingestUrl, token: config.ingestToken })
  }

  /* ---------------- 生命周期 ---------------- */

  start(): void {
    if (this.running) return
    this.running = true
    for (const device of this.config.devices) {
      const poller = new DevicePoller(
        device,
        {
          signal: (ev) => this.onSignal(ev),
          comm: (ev) => this.buffer([ev]),
          health: () => undefined,
        },
        { now: this.opts.now },
      )
      this.pollers.push(poller)
      poller.start()
    }
    this.flushTimer = setInterval(() => void this.flushOnce(), this.config.flushIntervalMs)
    void this.flushOnce()
  }

  async stop(): Promise<void> {
    this.running = false
    if (this.flushTimer) {
      clearInterval(this.flushTimer)
      this.flushTimer = null
    }
    for (const p of this.pollers) p.stop()
    this.pollers = []
    // 停机前尽力把已采集数据投递出去（失败则保留，下次启动继续）
    await this.flushOnce()
  }

  /* ---------------- 事件入队 ---------------- */

  private onSignal(ev: SignalEvent): void {
    this.buffer([ev])
  }

  buffer(events: EquipmentEvent[]): void {
    this.queue.push(events)
  }

  /* ---------------- 投递 ---------------- */

  /**
   * 刷新一次队列。
   * 若已有刷新在进行中，**等待其完成**（而不是直接返回），
   * 否则外部调用者会在"看似 flush 完成"后观察到未落库的队列。
   */
  async flushOnce(): Promise<void> {
    if (this.flushingPromise) return this.flushingPromise
    this.flushingPromise = this.doFlush().finally(() => {
      this.flushingPromise = null
    })
    return this.flushingPromise
  }

  private async doFlush(): Promise<void> {
    {
      let attempts = 0
      while (this.queue.size() > 0 && attempts < this.config.retry.maxAttempts) {
        const batch = this.queue.take(this.config.maxBatchSize)
        if (batch.length === 0) break
        attempts += 1
        const batchId = `batch-${this.config.collectorId}-${Date.now()}-${this.flushedBatches + this.failedBatches + 1}`
        try {
          const res = await this.transport.send({
            collectorId: this.config.collectorId,
            batchId,
            events: batch,
          })
          const persisted = res.inserted + res.duplicates
          this.queue.ack(persisted)
          if (res.rejected > 0) {
            // 服务端明确拒绝的条目也在同一批中，出队并记录（否则会永久阻塞队列）
            this.queue.discard(res.rejected)
            this.lastError = `服务端拒绝了 ${res.rejected} 条事件（schema 校验失败）`
          }
          this.flushedBatches += 1
          this.lastFlushAt = Date.now()
          if (persisted > 0) this.lastError = null
          this.log(
            `flush ${batchId}: inserted=${res.inserted} duplicates=${res.duplicates} rejected=${res.rejected} queue=${this.queue.size()}`,
          )
        } catch (err) {
          const retryable = (err as Error & { retryable?: boolean }).retryable !== false
          this.failedBatches += 1
          this.lastError = String(err instanceof Error ? err.message : err)
          this.log(`flush 失败（${retryable ? '可重试' : '不可重试'}）：${this.lastError}`)
          if (!retryable) {
            this.queue.discard(batch.length)
            break
          }
          this.retries += 1
          await this.sleep(Math.min(this.config.retry.maxDelayMs, this.config.retry.baseDelayMs * 2 ** (attempts - 1)))
        }
      }
    }
  }

  /* ---------------- 观测 ---------------- */

  stats(): CollectorStats {
    return {
      collectorId: this.config.collectorId,
      running: this.running,
      transport: this.transport.describe(),
      queue: this.queue.stats(),
      flushedBatches: this.flushedBatches,
      failedBatches: this.failedBatches,
      retries: this.retries,
      lastFlushAt: this.lastFlushAt,
      lastError: this.lastError,
      devices: this.pollers.map((p) => p.health()),
    }
  }

  deviceHealth(equipmentId: string): DeviceHealth | undefined {
    return this.pollers.find((p) => p.device.equipmentId === equipmentId)?.health()
  }

  /** 直接轮询一次（验证脚本用，避免依赖定时器） */
  async pollOnce(): Promise<void> {
    for (const p of this.pollers) await p.pollOnce()
  }

  private log(line: string): void {
    this.opts.onLog?.(line)
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms))
  }
}
