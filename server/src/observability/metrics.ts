/**
 * 运行指标（P005.3 工作包 B）
 *
 * 采用进程内注册表（counter/gauge/histogram），提供：
 *  - 采集端：轮询、失败、耗时、队列、确认/未确认、运行时长
 *  - API：摄入请求/成功/失败/重复、批次耗时、重算耗时、5xx、事务失败
 *  - PostgreSQL：连接池 total/idle/waiting、查询/事务失败
 *
 * 暴露方式：`GET /api/v1/metrics/runtime`（JSON）与 `GET /metrics`（Prometheus 文本）。
 * 不引入 Prometheus 服务端，也不做长期存储。
 */

export type Labels = Record<string, string>

interface Series {
  counts: { labels: Labels; value: number }[]
  sum: number
  count: number
  buckets: Map<number, number>
}

const counters = new Map<string, Map<string, number>>()
const gauges = new Map<string, Map<string, number>>()
const histograms = new Map<string, Series>()

const DEFAULT_BUCKETS_MS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000]

function labelsKey(labels: Labels = {}): string {
  const keys = Object.keys(labels).sort()
  return keys.map((k) => `${k}=${labels[k]}`).join(',')
}

export function inc(name: string, value = 1, labels: Labels = {}): void {
  const series = counters.get(name) ?? new Map<string, number>()
  const key = labelsKey(labels)
  series.set(key, (series.get(key) ?? 0) + value)
  counters.set(name, series)
}

export function gauge(name: string, value: number, labels: Labels = {}): void {
  const series = gauges.get(name) ?? new Map<string, number>()
  series.set(labelsKey(labels), value)
  gauges.set(name, series)
}

export function observe(name: string, valueMs: number, labels: Labels = {}, buckets = DEFAULT_BUCKETS_MS): void {
  const key = labelsKey(labels)
  const store = histograms.get(name) ?? { counts: [] as { labels: Labels; value: number }[], sum: 0, count: 0, buckets: new Map<number, number>() }
  store.sum += valueMs
  store.count += 1
  for (const bucket of buckets) {
    if (valueMs <= bucket) store.buckets.set(bucket, (store.buckets.get(bucket) ?? 0) + 1)
  }
  histograms.set(name, store)
  // 分标签序列（用于 JSON 输出）
  const series =
    histograms.get(`${name}__series`) ??
    ({ counts: [] as { labels: Labels; value: number }[], sum: 0, count: 0, buckets: new Map<number, number>() })
  const existing = series.counts.find((c) => labelsKey(c.labels) === key)
  if (existing) existing.value += 1
  else series.counts.push({ labels, value: 1 })
  histograms.set(`${name}__series`, series)
}

export interface MetricSnapshot {
  counters: { name: string; labels: Labels; value: number }[]
  gauges: { name: string; labels: Labels; value: number }[]
  histograms: { name: string; count: number; sumMs: number; avgMs: number; p50HintMs: number; maxBucketMs: number }[]
  capturedAt: string
}

export function snapshot(): MetricSnapshot {
  const parse = (key: string): Labels =>
    Object.fromEntries(
      key
        .split(',')
        .filter(Boolean)
        .map((pair) => {
          const idx = pair.indexOf('=')
          return [pair.slice(0, idx), pair.slice(idx + 1)]
        }),
    )

  return {
    counters: [...counters.entries()].flatMap(([name, series]) =>
      [...series.entries()].map(([key, value]) => ({ name, labels: parse(key), value })),
    ),
    gauges: [...gauges.entries()].flatMap(([name, series]) =>
      [...series.entries()].map(([key, value]) => ({ name, labels: parse(key), value })),
    ),
    histograms: [...histograms.entries()]
      .filter(([name]) => !name.endsWith('__series'))
      .map(([name, store]) => ({
        name,
        count: store.count,
        sumMs: Math.round(store.sum * 1000) / 1000,
        avgMs: store.count ? Math.round((store.sum / store.count) * 1000) / 1000 : 0,
        p50HintMs: estimatePercentile(store, 0.5),
        maxBucketMs: Math.max(0, ...store.buckets.keys()),
      })),
    capturedAt: new Date().toISOString(),
  }
}

function estimatePercentile(store: Series, p: number): number {
  if (store.count === 0) return 0
  const target = store.count * p
  let cumulative = 0
  for (const [bucket, count] of [...store.buckets.entries()].sort((a, b) => a[0] - b[0])) {
    cumulative += count
    if (cumulative >= target) return bucket
  }
  return Math.max(0, ...store.buckets.keys())
}

/** Prometheus 文本格式（无第三方依赖） */
export function toPrometheus(): string {
  const lines: string[] = []
  for (const [name, series] of counters) {
    for (const [key, value] of series) {
      lines.push(`${name}${formatLabels(key)} ${value}`)
    }
  }
  for (const [name, series] of gauges) {
    for (const [key, value] of series) {
      lines.push(`${name}${formatLabels(key)} ${value}`)
    }
  }
  for (const [name, store] of histograms) {
    if (name.endsWith('__series')) continue
    lines.push(`${name}_count ${store.count}`)
    lines.push(`${name}_sum_ms ${Math.round(store.sum * 1000) / 1000}`)
    for (const [bucket, count] of [...store.buckets.entries()].sort((a, b) => a[0] - b[0])) {
      lines.push(`${name}_bucket{le="${bucket}"} ${count}`)
    }
  }
  return `${lines.join('\n')}\n`
}

function formatLabels(key: string): string {
  if (!key) return ''
  const labels = key
    .split(',')
    .filter(Boolean)
    .map((pair) => {
      const idx = pair.indexOf('=')
      return `${pair.slice(0, idx)}="${pair.slice(idx + 1)}"`
    })
  return `{${labels.join(',')}}`
}

/** 测试与进程重启清理 */
export function resetMetrics(): void {
  counters.clear()
  gauges.clear()
  histograms.clear()
}

/* ------------------------------------------------------------------ */
/* 指标命名常量（避免拼写漂移）                                        */
/* ------------------------------------------------------------------ */

export const METRIC = {
  pollTotal: 'forgepulse_collector_poll_total',
  pollFailedTotal: 'forgepulse_collector_poll_failed_total',
  pollDuration: 'forgepulse_collector_poll_duration_ms',
  queueSize: 'forgepulse_collector_queue_size',
  queueCapacity: 'forgepulse_collector_queue_capacity',
  queueDropped: 'forgepulse_collector_queue_dropped_total',
  queueRetries: 'forgepulse_collector_queue_retry_total',
  queueAcked: 'forgepulse_collector_queue_acked_total',
  queueUnacked: 'forgepulse_collector_queue_unacked',
  commHeartbeatTotal: 'forgepulse_collector_comm_heartbeat_total',
  collectorUptime: 'forgepulse_collector_uptime_seconds',

  // P009：影子队列/计算可观测性（复用现有注册表，不新增体系）
  shadowQueueDepth: 'forgepulse_process_shadow_queue_depth',
  shadowBackpressure: 'forgepulse_process_shadow_backpressure_total',
  shadowJobsFailed: 'forgepulse_process_shadow_jobs_failed_total',
  shadowJobsRecovered: 'forgepulse_process_shadow_jobs_recovered_total',
  shadowJobDuration: 'forgepulse_process_shadow_job_duration_ms',
  shadowLag: 'forgepulse_process_shadow_lag_ms',
  processRunFailed: 'forgepulse_process_run_failed_total',

  ingestRequests: 'forgepulse_ingest_requests_total',
  ingestInserted: 'forgepulse_ingest_inserted_total',
  ingestDuplicates: 'forgepulse_ingest_duplicates_total',
  ingestRejected: 'forgepulse_ingest_rejected_total',
  ingestFailed: 'forgepulse_ingest_failed_total',
  ingestDuration: 'forgepulse_ingest_batch_duration_ms',
  recomputeDuration: 'forgepulse_recompute_duration_ms',
  /** P0：派生写入放大观测（发生变化/未变化的历史周期行数） */
  derivationCycleWrites: 'forgepulse_derivation_cycle_writes',
  derivationCycleUnchanged: 'forgepulse_derivation_cycle_unchanged',
  http5xx: 'forgepulse_http_5xx_total',
  dbTxFailed: 'forgepulse_db_tx_failed_total',

  dbPoolTotal: 'forgepulse_db_pool_total',
  dbPoolIdle: 'forgepulse_db_pool_idle',
  dbPoolWaiting: 'forgepulse_db_pool_waiting',
  dbQueryFailed: 'forgepulse_db_query_failed_total',

  /** P010 W5-B4：业务审计不可用次数（按 kind 维度） */
  businessAuditFailed: 'forgepulse_business_audit_failed_total',

  replayRuns: 'forgepulse_replay_runs_total',
  replayDuration: 'forgepulse_replay_duration_ms',
  // P017 派生管线
  derivationBacklog: 'forgepulse_derivation_backlog',
  derivationTicks: 'forgepulse_derivation_ticks_total',
  derivationTickErrors: 'forgepulse_derivation_tick_errors_total',
  derivationTasksDone: 'forgepulse_derivation_tasks_done_total',
  derivationTasksFailed: 'forgepulse_derivation_tasks_failed_total',
  derivationDuration: 'forgepulse_derivation_duration_ms',
  derivationEventsScanned: 'forgepulse_derivation_events_scanned',
  derivationContextSize: 'forgepulse_derivation_context_events',
  derivationFullRuns: 'forgepulse_derivation_full_runs_total',
  derivationFullFallbacks: 'forgepulse_derivation_full_fallbacks_total',
  statBucketWrites: 'forgepulse_stat_bucket_writes_total',
  derivationLoadMs: 'forgepulse_derivation_load_ms',
  derivationComputeMs: 'forgepulse_derivation_compute_ms',
  derivationWriteMs: 'forgepulse_derivation_write_ms',
  derivationBucketMs: 'forgepulse_derivation_bucket_ms',
  derivationBucketsComputed: 'forgepulse_derivation_buckets_computed',
  derivationContinuations: 'forgepulse_derivation_continuations_total',
  derivationTaskSuperseded: 'forgepulse_derivation_task_superseded_total',
  derivationBucketBacklogMs: 'forgepulse_derivation_bucket_backlog_ms',
  derivationBacklogDrainMs: 'forgepulse_derivation_backlog_drain_ms',
  ingestAckLatency: 'forgepulse_ingest_ack_latency_ms',
} as const
