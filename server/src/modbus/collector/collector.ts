import type { EquipmentEvent, SignalEvent } from '../../../../src/models/types'
import { eventDedupeKey } from '../../../../src/models/contract'
import { METRIC, gauge, inc } from '../../observability/metrics'
import { log } from '../../observability/logger'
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

export type IngestOutcome = 'persisted' | 'duplicate' | 'rejected'

export interface IngestItemResult {
  index?: number
  eventId?: string
  dedupeKey?: string
  outcome: IngestOutcome
  code?: string
  message?: string
}

export interface IngestResponse {
  status: 'persisted' | 'persisted_with_rejections' | 'rejected'
  inserted: number
  duplicates: number
  rejected: number
  /** 逐条处理结果；缺失时视为不可确认（必须保留队列） */
  results?: IngestItemResult[]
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
        data?: {
          status: IngestResponse['status']
          inserted: number
          duplicates: number
          rejected?: unknown[]
          results?: unknown
        }
        error?: { code: string; message: string; retryable?: boolean }
      }

      if (res.ok && body.data) {
        const rawResults = (body.data as { results?: unknown }).results
        const results = Array.isArray(rawResults)
          ? (rawResults as IngestItemResult[]).filter(
              (r) => r && (r.outcome === 'persisted' || r.outcome === 'duplicate' || r.outcome === 'rejected'),
            )
          : undefined
        return {
          status: body.data.status,
          inserted: body.data.inserted ?? 0,
          duplicates: body.data.duplicates ?? 0,
          rejected: body.data.rejected?.length ?? 0,
          results,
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
  /** 被服务端明确拒绝并出队的事件数（schema 校验失败） */
  rejectedEvents: number
  /** 因鉴权/协议错误阻塞投递（事件仍在队列中，需人工排查） */
  blocked: boolean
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
  private rejectedEvents = 0
  private blocked = false
  private running = false
  private flushingPromise: Promise<void> | null = null

  constructor(
    readonly config: CollectorConfig,
    private readonly opts: CollectorOptions = {},
  ) {
    this.queue = opts.queue ?? new PersistentEventQueue(config.queue)
    this.transport =
      opts.transport ??
      new HttpIngestTransport({ url: config.ingestUrl, token: config.ingestToken, timeoutMs: config.ingestTimeoutMs ?? 30_000 })
  }

  /* ---------------- 生命周期 ---------------- */

  /**
   * 启动采集：**未持有队列所有权则拒绝进入正常采集/投递生命周期**（fail-closed）。
   * 第二个 collector 进程必须退出，而不是只读地继续轮询/投递（那会掩盖所有权冲突）。
   */
  start(): void {
    if (this.running) return
    if (this.opts.queue == null && !this.queue.ownsQueue()) {
      throw Object.assign(
        new Error('队列文件所有权被其他进程持有，拒绝启动采集（QUEUE_OWNER_CONFLICT）'),
        { errorCode: 'QUEUE_OWNER_CONFLICT', retryable: false },
      )
    }
    this.running = true
    for (const device of this.config.devices) {
      const poller = new DevicePoller(
        { ...device, instanceId: device.instanceId ?? device.equipmentId },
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
    this.queue.releaseOwnership()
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

          // ---- F01：只按服务端逐条确认结果出队 ----
          if (!res.results || res.results.length === 0) {
            // 服务端未提供逐条结果 → 无法确认哪些事件已持久化，保留整批（可重试）
            throw Object.assign(
              new Error('服务端未返回逐条确认结果（results），为避免误删队列已保留整批事件'),
              { retryable: true },
            )
          }

          // 规范键：与服务端 normalizeEvent 使用同一实现，避免「本地 id vs 服务端 dedupeKey」错配
          const canonical = (e: EquipmentEvent) => e.dedupeKey ?? eventDedupeKey(e)
          const batchKeys = new Set(batch.map(canonical))
          // 服务端的 rejected 条目可能只带 eventId，需要按 id→key 反查，避免漏删导致队列永久阻塞
          const idToKey = new Map(batch.map((e) => [e.id, canonical(e)]))
          const confirmedKeys = new Set<string>()
          const rejectedKeys = new Set<string>()
          for (const item of res.results) {
            const rawKey = item.dedupeKey && item.dedupeKey.length > 0 ? item.dedupeKey : item.eventId ?? ''
            const key = batchKeys.has(rawKey) ? rawKey : idToKey.get(rawKey) ?? rawKey
            if (!key || !batchKeys.has(key)) continue
            if (item.outcome === 'persisted' || item.outcome === 'duplicate') confirmedKeys.add(key)
            else rejectedKeys.add(key)
          }

          const ackedNow = this.queue.ackKeys(confirmedKeys)
          if (ackedNow > 0) inc(METRIC.queueAcked, ackedNow, { collectorId: this.config.collectorId })
          const discardedNow = this.queue.discardKeys(rejectedKeys)
          const unconfirmed = batch.length - ackedNow - discardedNow
          if (unconfirmed > 0) {
            // 服务端既未确认也未拒绝的事件必须保留，等待下轮重投
            this.lastError = `${unconfirmed} 条事件未获得服务端确认，已保留在队列`
          }
          if (discardedNow > 0) {
            const reasons = res.results
              .filter((r) => r.outcome === 'rejected')
              .map((r) => r.code ?? 'rejected')
            this.lastError = `服务端拒绝 ${discardedNow} 条事件（${[...new Set(reasons)].join(',')}），已出队并记录`
            this.rejectedEvents += discardedNow
          }

          this.flushedBatches += 1
          this.lastFlushAt = Date.now()
          this.publishQueueMetrics()
          if (ackedNow + discardedNow === 0) {
            throw Object.assign(new Error('服务端未确认任何事件，整批保留重试'), { retryable: true })
          }
          this.log(
            `flush ${batchId}: persisted/duplicate=${ackedNow} rejected=${discardedNow} unconfirmed=${unconfirmed} queue=${this.queue.size()}`,
          )
          if (unconfirmed === 0 && discardedNow === 0) this.lastError = null
        } catch (err) {
          const retryable = (err as Error & { retryable?: boolean }).retryable !== false
          this.failedBatches += 1
          this.lastError = String(err instanceof Error ? err.message : err)
          this.log(`flush 失败（${retryable ? '可重试' : '不可重试'}）：${this.lastError}`)
          if (!retryable) {
            // 非可重试（如 401/415）：不删除事件，交由人工排查；保留计数便于告警
            this.blocked = true
            break
          }
          this.retries += 1
          inc(METRIC.queueRetries, 1, { collectorId: this.config.collectorId })
          log().warn('collector.flush_retry', '批次投递失败，保留重试', {
            component: 'collector',
            errorCode: 'QUEUE_FLUSH_FAILED',
            collectorId: this.config.collectorId,
            batchId,
            eventCount: batch.length,
            queueSize: this.queue.size(),
            err: this.lastError,
          })
          await this.sleep(Math.min(this.config.retry.maxDelayMs, this.config.retry.baseDelayMs * 2 ** (attempts - 1)))
        }
      }
    }
  }

  /* ---------------- 观测 ---------------- */

  /** 队列与运行时长指标（供 /metrics 抓取；采集端为独立进程，也可由 CLI 打印） */
  publishQueueMetrics(): void {
    const stats = this.queue.stats()
    gauge(METRIC.queueSize, stats.size, { collectorId: this.config.collectorId })
    gauge(METRIC.queueCapacity, stats.capacity, { collectorId: this.config.collectorId })
    gauge(METRIC.queueUnacked, stats.size, { collectorId: this.config.collectorId })
    gauge(METRIC.queueDropped, stats.dropped, { collectorId: this.config.collectorId })
    gauge(METRIC.collectorUptime, Math.round(process.uptime()), { collectorId: this.config.collectorId })
  }

  stats(): CollectorStats {
    this.publishQueueMetrics()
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
      rejectedEvents: this.rejectedEvents,
      blocked: this.blocked,
      devices: this.pollers.map((p) => p.health()),
    }
  }

  deviceHealth(equipmentId: string): DeviceHealth | undefined {
    return this.pollers.find((p) => p.device.equipmentId === equipmentId)?.health()
  }

  /** 多端点的设备：按实例查询 */
  deviceHealthByInstance(instanceId: string): DeviceHealth | undefined {
    return this.pollers.find((p) => (p.device.instanceId ?? p.device.equipmentId) === instanceId)?.health()
  }

  instances(): string[] {
    return this.pollers.map((p) => p.device.instanceId ?? p.device.equipmentId)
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
