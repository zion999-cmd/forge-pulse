import type { IncomingMessage, ServerResponse } from 'node:http'
import type { EquipmentConfig, EquipmentEvent, SignalEvent } from '../../../src/models/types'
import { CONTRACT_VERSION, eventDedupeKey, observedAtOf } from '../../../src/models/contract'
import type { IngestionService } from '../ingest/service'
import { METRIC, inc, observe } from '../observability/metrics'
import { log } from '../observability/logger'
import { classifyDatabaseError } from '../observability/errors'

/**
 * POST /api/v1/ingest
 *
 * 语义（P003 §5）：
 *  - 严格使用 P002 事件契约，逐条 schema 校验，逐条给出拒绝原因；
 *  - 幂等：重复事件返回 duplicates，不报错、不重复落库；
 *  - 响应区分四种结果：已持久化 / 部分持久化（含拒绝条目）/ 整批拒绝 / 可重试失败；
 *  - "请求发出去"不等于"已存储"：只有 responded persisted* 才算可靠。
 *  - 受控访问：必须携带 Bearer Token；服务端未配置 Token 时接口直接关闭（503），
 *    避免暴露无认证的公网写入面。
 */

const MAX_BATCH = 500
const MAX_BODY_BYTES = 4 * 1024 * 1024
const MAX_FUTURE_SKEW_MS = 60_000
const MAX_PAST_MS = 7 * 24 * 3600 * 1000

export interface IngestOptions {
  /** 未配置（空）时 ingest 关闭 */
  token: string
  maxBatch?: number
  maxBodyBytes?: number
  /** 故障注入（验证用）：为 true 时模拟存储不可用，返回 503 可重试 */
  faults?: { storageUnavailable: boolean }
}

export interface RejectionItem {
  index: number
  eventId: string | null
  code: string
  message: string
}

/** 逐条处理结果（P003.1 F01）：客户端据此按标识确认出队，禁止按汇总计数出队 */
export interface IngestItemResult {
  index: number
  eventId: string
  dedupeKey: string
  outcome: 'persisted' | 'duplicate' | 'rejected'
  code?: string
  message?: string
}

interface IngestBody {
  collectorId?: unknown
  batchId?: unknown
  events?: unknown
}

function send(res: ServerResponse, status: number, payload: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers })
  res.end(JSON.stringify(payload))
}

const meta = (extra: Record<string, unknown> = {}) => ({
  contractVersion: CONTRACT_VERSION,
  generatedAt: new Date().toISOString(),
  ...extra,
})

function errorPayload(code: string, message: string, extra: Record<string, unknown> = {}) {
  return { error: { code, message, ...extra }, meta: meta() }
}

async function readBody(req: IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > limit) {
        reject(Object.assign(new Error('payload too large'), { code: 'payload_too_large' }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

const QUALITIES = ['good', 'uncertain', 'bad']
const EDGES = ['rising', 'falling']
const COMM_STATUS = ['online', 'degraded', 'offline']

/** 逐条校验：返回归一化事件或拒绝原因 */
export function validateEvent(
  raw: unknown,
  index: number,
  ctx: { configs: EquipmentConfig[]; now: number },
): { ok: true; event: EquipmentEvent } | { ok: false; rejection: RejectionItem } {
  const reject = (code: string, message: string, eventId: string | null = null): { ok: false; rejection: RejectionItem } => ({
    ok: false,
    rejection: { index, eventId, code, message },
  })

  if (!raw || typeof raw !== 'object') return reject('invalid_event', '事件必须是对象')
  const ev = raw as Record<string, unknown>
  const id = typeof ev.id === 'string' && ev.id.length > 0 ? ev.id : null
  if (!id) return reject('missing_event_id', '缺少 event_id')

  const equipmentId = typeof ev.equipmentId === 'string' ? ev.equipmentId : null
  if (!equipmentId) return reject('missing_equipment_id', '缺少 equipmentId', id)
  const config = ctx.configs.find((c) => c.id === equipmentId)
  if (!config) return reject('unknown_equipment', `未知设备 ${equipmentId}`, id)

  const kind = ev.kind
  if (kind !== 'signal' && kind !== 'comm' && kind !== 'anomaly' && kind !== 'info') {
    if (kind === 'cycle' || kind === 'phase') {
      return reject('derived_event_rejected', '周期/阶段属于派生结果，不接受外部写入', id)
    }
    return reject('invalid_event_kind', `不支持的事件类型 ${String(kind)}`, id)
  }

  const observedAt = Number(ev.observedAt ?? ev.ts)
  if (!Number.isFinite(observedAt) || observedAt <= 0) {
    return reject('invalid_timestamp', 'observedAt 必须是毫秒时间戳', id)
  }
  if (observedAt > ctx.now + MAX_FUTURE_SKEW_MS) {
    return reject('timestamp_in_future', `observedAt 超前于服务端时钟 ${observedAt - ctx.now}ms`, id)
  }
  if (ctx.now - observedAt > MAX_PAST_MS) {
    return reject('timestamp_too_old', 'observedAt 超过 7 天，拒绝摄入', id)
  }

  const quality = typeof ev.quality === 'string' && QUALITIES.includes(ev.quality) ? ev.quality : null
  if (!quality) return reject('invalid_quality', `quality 非法：${String(ev.quality)}`, id)

  // 服务端时间戳为准：receivedAt 一律由服务端设置
  const base = {
    id,
    equipmentId,
    ts: Math.round(observedAt),
    observedAt: Math.round(observedAt),
    receivedAt: ctx.now,
    source: 'live' as const,
    quality: quality as EquipmentEvent['quality'],
    kind,
    schemaVersion: 1,
    // R03：不透传客户端 dedupeKey，统一由 normalizeEvent 重算
    sequence: Number.isFinite(Number(ev.sequence)) ? Number(ev.sequence) : undefined,
    collectorId: typeof ev.collectorId === 'string' ? ev.collectorId : undefined,
  }

  if (kind === 'signal') {
    const originRaw = ev.origin
    if (originRaw != null && originRaw !== 'transition' && originRaw !== 'snapshot') {
      return reject('invalid_origin', `origin 必须为 transition/snapshot，实际 ${String(originRaw)}`, id)
    }
    const pointId = typeof ev.pointId === 'string' ? ev.pointId : null
    if (!pointId) return reject('missing_point_id', '信号事件缺少 pointId', id)
    const point = config.points.find((p) => p.id === pointId)
    if (!point) return reject('unknown_point', `设备 ${equipmentId} 无点位 ${pointId}`, id)
    const level = Number(ev.level)
    if (level !== 0 && level !== 1) return reject('invalid_level', 'level 必须为 0 或 1', id)
    const edge = typeof ev.edge === 'string' && EDGES.includes(ev.edge) ? ev.edge : null
    if (!edge) return reject('invalid_edge', 'edge 必须为 rising/falling', id)
    const expectedEdge = level === 1 ? 'rising' : 'falling'
    if (edge !== expectedEdge) {
      return reject('inconsistent_edge', `level=${level} 与 edge=${edge} 不一致（应为 ${expectedEdge}）`, id)
    }
    const channel = typeof ev.channel === 'string' && ev.channel ? ev.channel : point.channel
    if (channel !== point.channel) {
      return reject('channel_mismatch', `channel=${channel} 与点位 ${point.channel} 不一致`, id)
    }
    const signal: SignalEvent = {
      ...base,
      kind: 'signal',
      pointId,
      channel: point.channel,
      level: level as 0 | 1,
      edge: edge as 'rising' | 'falling',
      origin: (originRaw ?? 'transition') as 'transition' | 'snapshot',
    }
    return { ok: true, event: signal }
  }

  if (kind === 'comm') {
    const status = typeof ev.status === 'string' && COMM_STATUS.includes(ev.status) ? ev.status : null
    if (!status) return reject('invalid_comm_status', `status 非法：${String(ev.status)}`, id)
    const detail = typeof ev.detail === 'string' ? ev.detail : ''
    return {
      ok: true,
      event: {
        ...base,
        kind: 'comm',
        status: status as 'online' | 'degraded' | 'offline',
        detail,
        latencyMs: Number.isFinite(Number(ev.latencyMs)) ? Number(ev.latencyMs) : undefined,
      },
    }
  }

  if (kind === 'anomaly') {
    const code = typeof ev.code === 'string' ? ev.code : null
    const message = typeof ev.message === 'string' ? ev.message : null
    if (!code) return reject('missing_code', '异常事件缺少 code', id)
    if (!message) return reject('missing_message', '异常事件缺少 message', id)
    const severity = ev.severity === 'error' ? 'error' : ev.severity === 'warning' ? 'warning' : null
    if (!severity) return reject('invalid_severity', 'severity 必须为 warning/error', id)
    return { ok: true, event: { ...base, kind: 'anomaly', code, message, severity } }
  }

  const message = typeof ev.message === 'string' ? ev.message : null
  if (!message) return reject('missing_message', '信息事件缺少 message', id)
  return { ok: true, event: { ...base, kind: 'info', message } }
}

export interface IngestHandlerDeps {
  configs: EquipmentConfig[]
  service: IngestionService
  options: IngestOptions
  faults?: { storageUnavailable: boolean }
  now?: () => number
}

export async function handleIngest(
  req: IncomingMessage,
  res: ServerResponse,
  deps: IngestHandlerDeps,
): Promise<void> {
  const now = deps.now ? deps.now() : Date.now()
  const startedAt = Date.now()
  const { options } = deps
  inc(METRIC.ingestRequests, 1)

  if (!options.token) {
    send(res, 503, errorPayload('ingest_disabled', '服务端未配置 INGEST_TOKEN，写入接口已关闭', { retryable: false }))
    return
  }

  const auth = req.headers.authorization ?? ''
  const provided = auth.startsWith('Bearer ') ? auth.slice(7) : ''
  if (provided !== options.token) {
    send(res, 401, errorPayload('unauthorized', '缺少或错误的 Bearer Token', { retryable: false }))
    return
  }

  const contentType = String(req.headers['content-type'] ?? '')
  if (!contentType.includes('application/json')) {
    send(res, 415, errorPayload('unsupported_media_type', 'Content-Type 必须为 application/json', { retryable: false }))
    return
  }

  let bodyText: string
  try {
    bodyText = await readBody(req, options.maxBodyBytes ?? MAX_BODY_BYTES)
  } catch (err) {
    const code = (err as { code?: string }).code === 'payload_too_large' ? 'payload_too_large' : 'invalid_body'
    send(res, code === 'payload_too_large' ? 413 : 400, errorPayload(code, '请求体读取失败或超过大小限制', { retryable: false }))
    return
  }

  let body: IngestBody
  try {
    body = JSON.parse(bodyText) as IngestBody
  } catch {
    send(res, 400, errorPayload('invalid_json', '请求体不是合法 JSON', { retryable: false }))
    return
  }

  const collectorId = typeof body.collectorId === 'string' ? body.collectorId : ''
  if (!collectorId) {
    send(res, 400, errorPayload('missing_collector_id', '缺少 collectorId', { retryable: false }))
    return
  }
  if (!Array.isArray(body.events) || body.events.length === 0) {
    send(res, 400, errorPayload('empty_batch', 'events 必须是非空数组', { retryable: false }))
    return
  }
  const maxBatch = options.maxBatch ?? MAX_BATCH
  if (body.events.length > maxBatch) {
    send(res, 413, errorPayload('batch_too_large', `单批事件数 ${body.events.length} 超过上限 ${maxBatch}`, { retryable: false }))
    return
  }

  const accepted: { index: number; event: EquipmentEvent }[] = []
  const rejected: RejectionItem[] = []
  body.events.forEach((raw, index) => {
    const result = validateEvent(raw, index, { configs: deps.configs, now })
    if (result.ok) accepted.push({ index, event: result.event })
    else rejected.push(result.rejection)
  })

  if (accepted.length === 0) {
    send(res, 422, {
      data: {
        batchId: null,
        status: 'rejected',
        accepted: 0,
        inserted: 0,
        duplicates: 0,
        rejected,
        results: rejected.map<IngestItemResult>((r) => ({
          index: r.index,
          eventId: r.eventId ?? '',
          dedupeKey: '',
          outcome: 'rejected',
          code: r.code,
          message: r.message,
        })),
      },
      meta: meta({ retryable: false }),
    })
    return
  }

  if (deps.faults?.storageUnavailable || options.faults?.storageUnavailable) {
    inc(METRIC.ingestFailed, 1, { reason: 'storage_unavailable' })
    // 故障注入：模拟数据库不可用 → 可重试失败（客户端必须保留队列）
    send(res, 503, errorPayload('storage_unavailable', '存储暂时不可用，请稍后重试同一批事件', { retryable: true }))
    return
  }

  try {
    const result = await deps.service.ingest(
      accepted.map((a) => a.event),
      {
        collectorId,
        receivedAt: now,
        batchId: typeof body.batchId === 'string' ? body.batchId : undefined,
        now,
      },
    )

    // 逐条结果：以服务端实际写入集合 + 批内去重共同判定
    // F02：ACK 一律使用服务端规范键（即使事件对象上残留客户端 dedupeKey 也不采信）
    const canonicalKey = (ev: EquipmentEvent) => eventDedupeKey(ev)
    const insertedKeys = new Set(result.insertedEvents.map(canonicalKey))
    const seenInBatch = new Set<string>()
    const results: IngestItemResult[] = []
    for (const { index, event } of accepted) {
      const key = canonicalKey(event)
      const dupInBatch = seenInBatch.has(key)
      seenInBatch.add(key)
      const outcome: IngestItemResult['outcome'] =
        !dupInBatch && insertedKeys.has(key) ? 'persisted' : 'duplicate'
      results.push({ index, eventId: event.id, dedupeKey: key, outcome })
    }
    for (const r of rejected) {
      results.push({
        index: r.index,
        eventId: r.eventId ?? '',
        dedupeKey: '',
        outcome: 'rejected',
        code: r.code,
        message: r.message,
      })
    }
    results.sort((a, b) => a.index - b.index)

    const inserted = results.filter((r) => r.outcome === 'persisted').length
    const duplicates = results.filter((r) => r.outcome === 'duplicate').length
    inc(METRIC.ingestInserted, inserted)
    inc(METRIC.ingestDuplicates, duplicates)
    if (rejected.length > 0) inc(METRIC.ingestRejected, rejected.length)
    observe(METRIC.ingestDuration, Date.now() - startedAt)
    log().info('ingest.persisted', '批次已持久化', {
      component: 'ingest',
      batchId: result.batchId,
      collectorId,
      eventCount: accepted.length,
      inserted,
      duplicates,
      rejected: rejected.length,
      durationMs: Date.now() - startedAt,
    })

    send(res, 200, {
      data: {
        batchId: result.batchId,
        status: rejected.length ? 'persisted_with_rejections' : 'persisted',
        accepted: accepted.length,
        inserted,
        duplicates,
        rejected,
        results,
      },
      meta: meta({ persistedAt: new Date().toISOString(), retryable: false }),
    })
  } catch (err) {
    const errorCode = classifyDatabaseError(err)
    inc(METRIC.ingestFailed, 1, { reason: errorCode })
    inc(METRIC.dbTxFailed, 1)
    log().error('ingest.failed', '批次写入失败（可重试）', {
      component: 'ingest',
      errorCode,
      batchId: typeof body.batchId === 'string' ? body.batchId : undefined,
      collectorId,
      eventCount: accepted.length,
      durationMs: Date.now() - startedAt,
      err,
    })
    send(res, 503, errorPayload('storage_unavailable', `存储写入失败：${String(err)}`, { retryable: true }))
  }
}

export { observedAtOf }
