import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { EquipmentConfig, EquipmentEvent } from '../../../src/models/types'
import { CONTRACT_VERSION, METRIC_DEFINITIONS, timePair } from '../../../src/models/contract'
import type { ApiErrorCode } from '../../../src/models/contract'
import { readBusinessCycles } from '../process/business'
import { ShadowQueue } from '../process/shadowQueue'
import { toCsv } from '../../../src/services/csv'
import type { Repository } from '../db/repository'
import type { IngestionService } from '../ingest/service'
import { computeSnapshot } from '../domain/engine'
import { cycleToDto, equipmentToDto, healthToDto, phaseToDto, signalEventToDto, stateToDto } from './dto'
import { handleIngest, type IngestOptions } from './ingest'
import { IncomingMessage } from 'node:http'
import { currentContext, newId, runWithContext } from '../observability/logger'
import { log } from '../observability/logger'
import { METRIC, gauge, inc, snapshot as metricsSnapshot, toPrometheus } from '../observability/metrics'
import { runReplay, buildConfigSnapshot, replayFromManifest, ReplayNotFoundError } from '../replay/engine'
import { ReplayRepository } from '../replay/repository'
import { ConfigAuditRepository } from '../replay/repository'
import type { SqlDatabase } from '../db/database'
import { encodeEventCursor, type EventHub, type HubMessage } from './hub'
import { handleBusinessRequest, type BusinessApiDeps } from './business'
import { applyCorsHeaders, authHttpConfigFromEnv, handleAuthRequest, type AuthHttpConfig, type AuthHttpDeps } from '../auth/http'

const MAX_RANGE_MS = 7 * 24 * 60 * 60 * 1000
const DEFAULT_LIMIT = 200
const MAX_LIMIT = 1000

interface Ctx {
  repo: Repository
  service: IngestionService
  configs: EquipmentConfig[]
  contractVersion?: number
  /** SSE 推送总线（事件先落库再推送） */
  hub?: EventHub
  /** 写入接口受控访问配置 */
  ingest?: IngestOptions
  /** 故障注入（验证用） */
  faults?: { storageUnavailable: boolean }
  heartbeatMs?: number
  /** P005.3：Replay 需要只读访问与配置快照 */
  db?: SqlDatabase
  replaySnapshotFactory?: () => { configSnapshot: ReturnType<typeof buildConfigSnapshot>; configVersionId: string | null }
  /** 生命周期：停机中置 false，readiness 立刻反映 */
  readyForTraffic?: boolean
  /** P010 W5-B7：业务能力（只读运营视图 + 正式生产计数确认）HTTP 挂载点 */
  business?: BusinessApiDeps
  /** P012/W2-2：平台账号认证 HTTP 挂载点（默认关闭；未启用时不签发任何 Cookie） */
  auth?: AuthHttpDeps
}

export interface ApiServerOptions extends Ctx {
  port?: number
  host?: string
}

const envelope = (data: unknown, extra: Record<string, unknown> = {}) => ({
  data,
  meta: { contractVersion: CONTRACT_VERSION, generatedAt: new Date().toISOString(), ...extra },
})

function apiMeta(extra: Record<string, unknown> = {}) {
  return { contractVersion: CONTRACT_VERSION, generatedAt: new Date().toISOString(), ...extra }
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(payload))
}

async function readJsonBody(req: IncomingMessage, limit = 1024 * 1024): Promise<unknown | null> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > limit) throw Object.assign(new Error('payload too large'), { code: 'payload_too_large' })
    chunks.push(chunk as Buffer)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return null
  }
}

/** PG 连接池指标（当前驱动可合理获取的部分） */
async function postgresPoolStats(db: SqlDatabase): Promise<Record<string, unknown>> {
  const pool = (db as unknown as { pool?: { totalCount?: number; idleCount?: number; waitingCount?: number } }).pool
  const total = pool?.totalCount ?? 0
  const idle = pool?.idleCount ?? 0
  const waiting = pool?.waitingCount ?? 0
  gauge(METRIC.dbPoolTotal, total)
  gauge(METRIC.dbPoolIdle, idle)
  gauge(METRIC.dbPoolWaiting, waiting)
  return { dialect: 'postgres', pool: { total, idle, waiting } }
}

function fail(res: ServerResponse, status: number, code: ApiErrorCode, message: string, details?: Record<string, unknown>) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(
    JSON.stringify({
      error: { code, message, ...(details ? { details } : {}) },
      meta: { contractVersion: CONTRACT_VERSION, generatedAt: new Date().toISOString() },
    }),
  )
}

function ok(res: ServerResponse, data: unknown, extra: Record<string, unknown> = {}, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(envelope(data, extra)))
}

function num(value: string | null): number | undefined {
  if (value == null || value === '') return undefined
  const n = Number(value)
  return Number.isFinite(n) ? n : undefined
}

function parseRange(url: URL): { from?: number; to?: number } {
  const from = num(url.searchParams.get('from'))
  const to = num(url.searchParams.get('to'))
  return { from, to }
}

function encodeCursor(observedAt: number, id: string): string {
  return Buffer.from(`${observedAt}|${id}`, 'utf8').toString('base64url')
}

function decodeCursor(cursor: string): { observedAt: number; id: string } | null {
  try {
    const raw = Buffer.from(cursor, 'base64url').toString('utf8')
    if (!raw.includes('|')) return null
    const [ts, ...rest] = raw.split('|')
    const observedAt = Number(ts)
    if (!Number.isFinite(observedAt) || observedAt <= 0) return null
    return { observedAt, id: rest.join('|') }
  } catch {
    return null
  }
}

export function createApiServer(opts: ApiServerOptions) {
  const { repo, service, configs, hub } = opts

  /**
   * P005.3：每次请求建立/透传关联标识（requestId / traceId），
   * 该请求内所有日志自动带上（AsyncLocalStorage），并回写到响应头。
   */
  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const path = url.pathname.replace(/\/+$/, '') || '/'

    try {
      if (req.method === 'OPTIONS') {
        // 预检同样只按可信来源白名单授权；未授权来源**不**获得任何 ACAO/credentials
        applyCorsHeaders(req, res, authConfig)
        const allowed = res.getHeader('access-control-allow-origin') !== undefined
        if (allowed) {
          res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS')
          res.setHeader('access-control-max-age', '600')
        }
        res.writeHead(204)
        res.end()
        return
      }

      // ---------------- ingest（受控写入） ----------------
      if (path === '/api/v1/ingest' && req.method === 'POST') {
        await handleIngest(req, res, {
          configs,
          service,
          options: {
            token: opts.ingest?.token ?? '',
            maxBatch: opts.ingest?.maxBatch,
            maxBodyBytes: opts.ingest?.maxBodyBytes,
          },
          faults: opts.faults,
        })
        return
      }

      // ---------------- P012/W2-2 平台账号认证（Bearer 与 Cookie 严格分离） ----------------
      if (path === '/api/v1/auth' || path.startsWith('/api/v1/auth/')) {
        if (!opts.auth) {
          fail(res, 503, 'unsupported_query', '认证入口未启用')
          return
        }
        const handled = await handleAuthRequest(req, res, opts.auth)
        if (handled) return
      }

      // ---------------- P010 W5-B7 业务能力 ----------------
      if (
        path.startsWith('/api/v1/business') ||
        path.startsWith('/api/v1/capabilities') ||
        path.startsWith('/api/v1/config') ||
        path.startsWith('/api/v1/integrations') ||
        path.startsWith('/api/v1/admin')
      ) {
        if (!opts.business) {
          fail(res, 503, 'unsupported_query', '业务能力未启用（缺少业务服务挂载）')
          return
        }
        const handled = await handleBusinessRequest(req, res, opts.business)
        if (handled) return
      }

      // ---------------- health ----------------
      if (path === '/api/v1/health' && req.method === 'GET') {
        const counts = await repo.counts()
        const perEquipment: ReturnType<typeof healthToDto>[] = []
        for (const c of configs) {
          const { health, gaps } = await service.health(c.id)
          // F04：无采集健康记录时**不得**伪造 online/good —— 未知就是未知
          perEquipment.push(
            healthToDto(
              health ?? null,
              gaps,
              {
                equipmentId: c.id,
                reason: '尚无采集健康记录（Collector 未上报或服务刚启动）',
              },
            ),
          )
        }
        const knownDevices = perEquipment.filter((e) => e.healthSource === 'record')
        const unknownDevices = perEquipment.filter((e) => e.healthSource === 'none').map((e) => e.equipmentId)
        // acquisition：只有"有记录且在线"才算正常；未知不算正常，但也不是断线
        const acquisitionHealthy = perEquipment.every((e) => e.commStatus === 'online')
        const acquisitionUnknown = unknownDevices.length > 0
        const dataQualityHealthy = perEquipment.every((e) => e.quality === 'good')
        const ready = opts.readyForTraffic !== false
        ok(res, {
          status: acquisitionHealthy && dataQualityHealthy ? 'ok' : 'degraded',
          counts,
          equipment: perEquipment,
          checks: {
            liveness: { ok: true, note: '进程存活且 HTTP 可响应' },
            readiness: {
              ok: Boolean(ready),
              note: opts.readyForTraffic === false ? '正在停机：不再接收新请求' : '可提供服务',
            },
            acquisition: {
              ok: acquisitionHealthy && !acquisitionUnknown,
              state: acquisitionUnknown ? 'unknown' : acquisitionHealthy ? 'healthy' : 'unhealthy',
              knownDevices: knownDevices.length,
              unknownDevices,
              note: acquisitionUnknown
                ? `存在未上报采集健康的设备（${unknownDevices.join(',')}）；HTTP 存活不代表采集正常`
                : acquisitionHealthy
                  ? '所有设备通信正常'
                  : '存在通信中断设备，数据可能不完整',
            },
            dataQuality: {
              ok: dataQualityHealthy && !acquisitionUnknown,
              state: acquisitionUnknown ? 'unknown' : dataQualityHealthy ? 'healthy' : 'degraded',
              note: acquisitionUnknown ? '部分设备数据质量未知' : dataQualityHealthy ? '当前数据质量正常' : '存在存疑/异常数据（见各设备 quality）',
            },
          },
        })
        return
      }

      // ---------------- equipment list ----------------
      if (path === '/api/v1/equipment' && req.method === 'GET') {
        ok(res, configs.map(equipmentToDto), { count: configs.length })
        return
      }

      // ---------------- metrics definition ----------------
      if (path === '/api/v1/metrics' && req.method === 'GET') {
        ok(res, METRIC_DEFINITIONS, { count: METRIC_DEFINITIONS.length })
        return
      }

      const equipmentMatch = path.match(/^\/api\/v1\/equipment\/([^/]+)(\/[a-z-]+)?$/)
      if (equipmentMatch) {
        const equipmentId = decodeURIComponent(equipmentMatch[1])
        const sub = equipmentMatch[2] ?? ''
        const config = configs.find((c) => c.id === equipmentId)
        if (!config) {
          fail(res, 404, 'not_found', `未找到设备 ${equipmentId}`)
          return
        }

        if (sub === '/signals' && req.method === 'GET') {
          const range = parseRange(url)
          const pointId = url.searchParams.get('pointId') ?? undefined
          const limit = Math.min(num(url.searchParams.get('limit')) ?? DEFAULT_LIMIT, MAX_LIMIT)
          const allEvents = await service.listEvents({ equipmentId, ...range, pointId })
          const events = allEvents.filter((ev) => ev.kind === 'signal')
          const page = events.slice(-limit)
          ok(
            res,
            page.map((ev) => signalEventToDto(ev as Extract<typeof ev, { kind: 'signal' }>)),
            { count: page.length, nextCursor: page.length ? encodeCursor(page[page.length - 1].ts, page[page.length - 1].id) : null },
          )
          return
        }

        if (sub === '/state' && req.method === 'GET') {
          const at = num(url.searchParams.get('at')) ?? Date.now()
          const events = await service.listEvents({ equipmentId })
          const { runtime } = computeSnapshot(config, events, at)
          ok(res, stateToDto(runtime))
          return
        }

        if (sub === '/health' && req.method === 'GET') {
          const { health, gaps } = await service.health(equipmentId)
          if (!health) {
            fail(res, 404, 'not_found', `设备 ${equipmentId} 尚无采集健康记录`)
            return
          }
          ok(res, { ...healthToDto(health, gaps), gaps })
          return
        }

        if (sub === '/phases' && req.method === 'GET') {
          const limit = Math.min(num(url.searchParams.get('limit')) ?? DEFAULT_LIMIT, MAX_LIMIT)
          const phases = await service.listPhases({ equipmentId, limit })
          ok(res, phases.map(phaseToDto), { count: phases.length })
          return
        }

        if (sub === '/cycles' && req.method === 'GET') {
          const range = parseRange(url)
          const limit = Math.min(num(url.searchParams.get('limit')) ?? DEFAULT_LIMIT, MAX_LIMIT)
          const cycles = await service.listCycles({ equipmentId, ...range, limit })
          ok(res, cycles.map(cycleToDto), { count: cycles.length })
          return
        }
      }

      // ---------------- events ----------------
      if (path === '/api/v1/events' && req.method === 'GET') {
        const { from, to } = parseRange(url)
        if (from != null && to != null && to - from > MAX_RANGE_MS) {
          fail(res, 400, 'range_too_large', '时间范围超过 7 天，请分段查询', { maxRangeMs: MAX_RANGE_MS })
          return
        }
        const cursorParam = url.searchParams.get('cursor')
        const cursor = cursorParam ? decodeCursor(cursorParam) : null
        if (cursorParam && !cursor) {
          fail(res, 400, 'invalid_argument', 'cursor 无法解析')
          return
        }
        const limit = Math.min(num(url.searchParams.get('limit')) ?? DEFAULT_LIMIT, MAX_LIMIT)
        const equipmentId = url.searchParams.get('equipmentId') ?? undefined
        const kind = url.searchParams.get('kind') ?? undefined
        if (kind && !['signal', 'comm', 'anomaly', 'info'].includes(kind)) {
          fail(res, 400, 'unsupported_query', `不支持的事件类型：${kind}`)
          return
        }

        let events = await service.listEvents({ equipmentId, from, to })
        if (kind) events = events.filter((ev) => ev.kind === kind)
        if (cursor) {
          events = events.filter((ev) => ev.ts > cursor.observedAt || (ev.ts === cursor.observedAt && ev.id > cursor.id))
        }
        const page = events.slice(0, limit)
        ok(
          res,
          page.map((ev) =>
            ev.kind === 'signal'
              ? signalEventToDto(ev)
              : {
                  eventId: ev.id,
                  dedupeKey: ev.dedupeKey ?? ev.id,
                  equipmentId: ev.equipmentId,
                  kind: ev.kind,
                  observedAt: timePair(ev.ts),
                  receivedAt: timePair(ev.receivedAt ?? ev.ts),
                  quality: ev.quality,
                  payload: ev.kind === 'comm' ? { status: ev.status, detail: ev.detail, latencyMs: ev.latencyMs } : ev,
                },
          ),
          {
            count: page.length,
            nextCursor: page.length === limit ? encodeCursor(page[page.length - 1].ts, page[page.length - 1].id) : null,
          },
        )
        return
      }

      // ---------------- cycles ----------------
      /**
       * P009：业务读源端点（只读）。
       * 由 AuthorityService 解析唯一读源；响应含 source 字段，绝不混用新旧结果。
       * 默认（未切换）仍返回 legacy 周期，行为与 /api/v1/cycles 一致。
       */
      if (path === '/api/v1/process/business-cycles' && req.method === 'GET') {
        const equipmentId = url.searchParams.get('equipmentId')
        if (!equipmentId) {
          fail(res, 400, 'invalid_argument', 'equipmentId 必填')
          return
        }
        const { from, to } = parseRange(url)
        const at = num(url.searchParams.get('at')) ?? Date.now()
        const windowFrom = from ?? 0
        const windowTo = to ?? Date.now()
        if (!opts.db) {
          fail(res, 503, 'internal', '数据库不可用，无法解析业务读源')
          return
        }
        const view = await readBusinessCycles(opts.db, {
          equipmentId,
          at,
          from: windowFrom,
          to: windowTo,
          limit: Math.min(num(url.searchParams.get('limit')) ?? 100, MAX_LIMIT),
        })
        // P009 §5.8：影子诊断随业务响应返回 meta（只读诊断，不影响 source/内容）
        const shadowDiagnostics = await new ShadowQueue(opts.db, {
          enabledEquipmentIds: [equipmentId],
          capacity: 1,
          maxAttempts: 1,
        }).diagnostics(equipmentId)
        ok(res, view.cycles, {
          count: view.cycles.length,
          source: view.source,
          authority: view.authority,
          shadow: shadowDiagnostics,
        })
        return
      }

      if (path === '/api/v1/cycles' && req.method === 'GET') {
        const { from, to } = parseRange(url)
        const limit = Math.min(num(url.searchParams.get('limit')) ?? DEFAULT_LIMIT, MAX_LIMIT)
        const equipmentId = url.searchParams.get('equipmentId') ?? undefined
        const status = url.searchParams.get('status') ?? undefined
        let cycles = await service.listCycles({ equipmentId, from, to, limit })
        if (status) cycles = cycles.filter((c) => c.status === status)
        ok(res, cycles.map(cycleToDto), { count: cycles.length })
        return
      }

      // ---------------- phases ----------------
      if (path === '/api/v1/phases' && req.method === 'GET') {
        const limit = Math.min(num(url.searchParams.get('limit')) ?? DEFAULT_LIMIT, MAX_LIMIT)
        const equipmentId = url.searchParams.get('equipmentId') ?? undefined
        const phases = await service.listPhases({ equipmentId, limit })
        ok(res, phases.map(phaseToDto), { count: phases.length })
        return
      }

      // ---------------- CSV export ----------------
      if (path === '/api/v1/export/events' && req.method === 'GET') {
        const { from, to } = parseRange(url)
        const equipmentId = url.searchParams.get('equipmentId') ?? undefined
        const events = await service.listEvents({ equipmentId, from, to })
        const pointName = (id: string) => {
          for (const c of configs) {
            const p = c.points.find((x) => x.id === id)
            if (p) return p.name
          }
          return id
        }
        const equipmentName = (id: string) => configs.find((c) => c.id === id)?.name ?? id
        const rows = events.map((ev) => [
          new Date(ev.ts).toISOString(),
          ev.equipmentId,
          equipmentName(ev.equipmentId),
          ev.kind,
          ev.kind === 'signal' ? ev.channel : '',
          ev.kind === 'signal' ? pointName(ev.pointId) : '',
          ev.kind === 'signal' ? `${ev.level}` : ev.kind === 'comm' ? ev.status : ev.kind === 'anomaly' ? ev.code : '',
          ev.quality,
          ev.dedupeKey ?? ev.id,
          ev.collectorId ?? '',
        ])
        const csv = toCsv(
          ['observed_at', 'equipment_id', 'equipment_name', 'kind', 'channel', 'point', 'value', 'quality', 'dedupe_key', 'collector_id'],
          rows,
        )
        res.writeHead(200, {
          'content-type': 'text/csv; charset=utf-8',
          'content-disposition': `attachment; filename="events-${Date.now()}.csv"`,
        })
        res.end(csv)
        return
      }

      // ---------------- SSE（先订阅 → 再补齐 → 再实时，消除遗漏窗口） ----------------
      if (path === '/api/v1/stream' && req.method === 'GET') {
        const equipmentId = url.searchParams.get('equipmentId') ?? undefined
        const lastEventId = url.searchParams.get('cursor') ?? req.headers['last-event-id'] ?? null

        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        })

        const write = (event: string, id: string | null, data: unknown) => {
          if (id) res.write(`id: ${id}\n`)
          res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
        }

        const toStreamDto = (ev: EquipmentEvent) =>
          ev.kind === 'signal'
            ? signalEventToDto(ev)
            : {
                eventId: ev.id,
                equipmentId: ev.equipmentId,
                kind: ev.kind,
                observedAt: timePair(ev.ts),
                receivedAt: timePair(ev.receivedAt ?? ev.ts),
                quality: ev.quality,
                payload: ev,
              }

        const matches = (ev: EquipmentEvent) => !equipmentId || ev.equipmentId === equipmentId

        // 已发送/已见过的 eventId（用于去重，允许客户端幂等去重，但服务端不重复推同一事实）
        const sentIds = new Set<string>()
        const remember = (id: string) => {
          sentIds.add(id)
          if (sentIds.size > 10_000) {
            const first = sentIds.values().next().value
            if (first) sentIds.delete(first)
          }
        }

        let replaying = true
        const buffered: HubMessage[] = []

        // ① 先订阅：补齐期间新写入的事件进入缓冲，不会因为快照与订阅的竞态而丢失
        const unsubscribe = hub?.subscribe((msg) => {
          if (!matches(msg.event)) return
          if (replaying) buffered.push(msg)
          else writeLive(msg)
        })

        const writeLive = (msg: HubMessage) => {
          if (sentIds.has(msg.event.id)) return
          remember(msg.event.id)
          write('event', msg.id, toStreamDto(msg.event))
        }

        // ② 再从持久层补齐：游标按 observedAt 包含边界，同一毫秒内的事件不会遗漏
        const snapshotEvents = await service.listEvents({ equipmentId })
        const decoded = lastEventId ? decodeCursor(String(lastEventId)) : null
        let replayed = 0
        if (decoded) {
          for (const ev of snapshotEvents) {
            if (ev.ts < decoded.observedAt) continue
            if (ev.ts === decoded.observedAt && ev.id === decoded.id) continue
            if (!matches(ev)) continue
            if (sentIds.has(ev.id)) continue
            remember(ev.id)
            write('event', encodeEventCursor(ev), toStreamDto(ev))
            replayed += 1
          }
        }

        write('hello', null, {
          contractVersion: CONTRACT_VERSION,
          startedAt: Date.now(),
          resumedFrom: lastEventId,
          replayed,
          note: '游标补齐包含同一时间戳事件；客户端可按 id 幂等去重',
        })

        // ③ 回放补齐期间缓冲的实时事件（按 eventId 去重，保证不重不漏）
        replaying = false
        let bufferedFlushed = 0
        for (const msg of buffered) {
          if (sentIds.has(msg.event.id)) continue
          writeLive(msg)
          bufferedFlushed += 1
        }
        buffered.length = 0

        const timer = setInterval(async () => {
          let counts: Record<string, number> = {}
          try {
            counts = await repo.counts()
          } catch {
            // 心跳查询失败不应中断连接
          }
          write('heartbeat', null, { at: Date.now(), counts, subscribers: hub?.stats().subscribers ?? 0 })
        }, opts.heartbeatMs ?? 5000)

        req.on('close', () => {
          clearInterval(timer)
          unsubscribe?.()
          res.end()
        })
        return
      }

      // ---------------- P005.3 运行指标 ----------------
      if (path === '/api/v1/metrics/runtime' && req.method === 'GET') {
        const snapshot = metricsSnapshot()
        ok(res, {
          ...snapshot,
          database: opts.db ? await postgresPoolStats(opts.db) : { dialect: 'postgres' },
        })
        return
      }

      if (path === '/metrics' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8' })
        res.end(toPrometheus())
        return
      }

      // ---------------- P005.3 Replay ----------------
      if (path === '/api/v1/replays' && req.method === 'GET') {
        if (!opts.db) return fail(res, 503, 'unsupported_query', 'Replay 未启用（缺少数据库连接）')
        const replayRepo = new ReplayRepository(opts.db)
        const list = await replayRepo.list(Number(url.searchParams.get('limit') ?? 20))
        ok(res, list, { count: list.length })
        return
      }

      if (path === '/api/v1/replays' && req.method === 'POST') {
        if (!opts.db) return fail(res, 503, 'unsupported_query', 'Replay 未启用（缺少数据库连接）')
        if (!opts.replaySnapshotFactory) return fail(res, 503, 'unsupported_query', 'Replay 未启用（缺少配置快照来源）')
        const body = (await readJsonBody(req)) as Record<string, unknown> | null
        if (!body) return fail(res, 400, 'invalid_argument', '请求体必须是 JSON')
        const snapshot = opts.replaySnapshotFactory()
        const mode = body.mode === 'compare' ? 'compare' : 'verify'
        const { manifest, report } = await runReplay(
          { db: opts.db, replayRepo: new ReplayRepository(opts.db) },
          {
            mode,
            equipmentIds: Array.isArray(body.equipmentIds) ? (body.equipmentIds as string[]) : [],
            from: Number(body.from),
            to: Number(body.to),
            evaluationAt: Number(body.evaluationAt ?? Date.now()),
            compare: body.compare as { baselineRuleVersion: string; candidateRuleVersion: string } | undefined,
            configSnapshot: snapshot.configSnapshot,
            configVersionId: snapshot.configVersionId,
            source: 'api',
            actor: `system:api:${currentContext().requestId ?? 'unknown'}`,
          },
        )
        const status = manifest.status === 'completed' ? 200 : manifest.errorCode === 'REPLAY_RANGE_TOO_LARGE' ? 413 : 422
        sendJson(res, status, { data: { manifest, report }, meta: apiMeta() })
        return
      }

      const rerunMatch = path.match(/^\/api\/v1\/replays\/([^/]+)\/rerun$/)
      if (rerunMatch && req.method === 'POST') {
        if (!opts.db) return fail(res, 503, 'unsupported_query', 'Replay 未启用（缺少数据库连接）')
        try {
          const result = await replayFromManifest({ db: opts.db, replayRepo: new ReplayRepository(opts.db) }, decodeURIComponent(rerunMatch[1]), {
            actor: `system:api:${currentContext().requestId ?? 'unknown'}`,
          })
          const status = result.drift.detected ? 409 : result.manifest.status === 'completed' ? 200 : 422
          sendJson(res, status, { data: result, meta: apiMeta({ inputDrift: result.drift.detected }) })
        } catch (err) {
          if (err instanceof ReplayNotFoundError) return fail(res, 404, 'not_found', err.message)
          throw err
        }
        return
      }

      const replayMatch = path.match(/^\/api\/v1\/replays\/([^/]+)$/)
      if (replayMatch && req.method === 'GET') {
        if (!opts.db) return fail(res, 503, 'unsupported_query', 'Replay 未启用（缺少数据库连接）')
        const replay = await new ReplayRepository(opts.db).get(decodeURIComponent(replayMatch[1]))
        if (!replay) return fail(res, 404, 'not_found', `未找到 Replay：${replayMatch[1]}`)
        ok(res, replay)
        return
      }

      // ---------------- P005.3 配置审计 ----------------
      if (path === '/api/v1/config/audit' && req.method === 'GET') {
        if (!opts.db) return fail(res, 503, 'unsupported_query', '审计未启用（缺少数据库连接）')
        const entries = await new ConfigAuditRepository(opts.db).list({
          targetKind: url.searchParams.get('targetKind') ?? undefined,
          targetId: url.searchParams.get('targetId') ?? undefined,
          limit: Number(url.searchParams.get('limit') ?? 50),
        })
        ok(res, entries, { count: entries.length })
        return
      }

      // ---------------- P005.3 投递证据 ----------------
      if (path === '/api/v1/diagnostics/delivery' && req.method === 'GET') {
        if (!opts.db) return fail(res, 503, 'unsupported_query', '诊断未启用（缺少数据库连接）')
        const batches = await opts.db.all<Record<string, unknown>>(
          'SELECT * FROM ingest_batch ORDER BY received_at_ms DESC LIMIT 20',
        )
        const gaps = await opts.db.all<Record<string, unknown>>('SELECT * FROM data_gap ORDER BY from_at_ms DESC LIMIT 20')
        ok(res, {
          batches: batches.map((b) => ({
            batchId: String(b.batch_id),
            collectorId: String(b.collector_id),
            receivedAt: Number(b.received_at_ms),
            eventCount: Number(b.event_count),
            inserted: Number(b.inserted_count),
            duplicates: Number(b.duplicate_count),
            outOfOrder: Number(b.out_of_order_count),
            note: String(b.note ?? ''),
          })),
          gaps: gaps.map((g) => ({
            equipmentId: String(g.equipment_id),
            fromAt: Number(g.from_at_ms),
            toAt: g.to_at_ms == null ? null : Number(g.to_at_ms),
            reason: String(g.reason),
          })),
          states: {
            persisted: 'ingest_batch.inserted_count → 服务端已持久化',
            duplicate: 'ingest_batch.duplicate_count → 重复提交（幂等）',
            rejected: 'HTTP results[].outcome=rejected → 明确拒绝，不入库',
            unacked: 'Collector 队列中未出队的事件（见 collector 指标 queue_unacked）',
            unrecoverableGap: 'data_gap → 断线期间不可恢复的事实缺口',
          },
        })
        return
      }

      // ---------------- P005.3 时间质量 ----------------
      if (path === '/api/v1/diagnostics/time' && req.method === 'GET') {
        if (!opts.db) return fail(res, 503, 'unsupported_query', '诊断未启用（缺少数据库连接）')
        const rows = await opts.db.all<{ equipment_id: string; max_lag: number | null; last_observed: number | null }>(
          'SELECT equipment_id, MAX(received_at_ms - observed_at_ms) AS max_lag, MAX(observed_at_ms) AS last_observed FROM signal_event GROUP BY equipment_id',
        )
        const now = Date.now()
        ok(res, {
          clockSource: 'collector-host-clock',
          serverTime: now,
          equipment: rows.map((r) => ({
            equipmentId: String(r.equipment_id),
            maxReceiveLagMs: r.max_lag == null ? null : Number(r.max_lag),
            lastObservedAt: r.last_observed == null ? null : Number(r.last_observed),
            ageMs: r.last_observed == null ? null : now - Number(r.last_observed),
            trusted: r.last_observed != null && now - Number(r.last_observed) < 60_000,
          })),
          note: 'observedAt 为轮询观测时刻，不等于物理动作发生的精确时间',
        })
        return
      }

      fail(res, 404, 'not_found', `未找到接口 ${req.method} ${path}`)
    } catch (err) {
      inc(METRIC.http5xx, 1, { path })
      log().error('http.error', `未处理异常：${req.method} ${path}`, {
        component: 'http',
        errorCode: 'API_INVALID_REQUEST',
        err,
      })
      fail(res, 500, 'internal', '服务内部错误', { message: String(err) })
    }
  }

  // 配置错误（如启用 Cookie 认证却未配置可信来源 / 生产禁用 Secure）必须**拒绝启动**
  const authConfig: AuthHttpConfig = opts.auth?.config ?? authHttpConfigFromEnv()

  const server = createServer((req, res) => {
    const requestId = String(req.headers['x-request-id'] ?? '') || newId('req')
    const traceId = String(req.headers['x-trace-id'] ?? '') || requestId
    res.setHeader('x-request-id', requestId)
    res.setHeader('x-trace-id', traceId)
    /**
     * P011 W3-R01：Dashboard（Vite dev / 独立静态站点）与 API 不同源时必须可读。
     * 只读业务数据 + Bearer 鉴权；不使用 cookie 凭证模式，因此 `*` 不构成凭证泄露。
     */
    if (!res.hasHeader('access-control-allow-origin')) {
      applyCorsHeaders(req, res, authConfig)
    }
    const startedAt = Date.now()
    const url = new URL(req.url ?? '/', 'http://localhost')
    void runWithContext({ requestId, traceId }, () => handleRequest(req, res)).finally(() => {
      const durationMs = Date.now() - startedAt
      const statusCode = res.statusCode
      if (statusCode >= 500) inc(METRIC.http5xx, 1, { path: url.pathname })
      log().info('http.request', `${req.method} ${url.pathname} ${statusCode}`, {
        component: 'http',
        requestId,
        traceId,
        method: req.method,
        path: url.pathname,
        statusCode,
        durationMs,
      })
    })
  })

  return {
    server,
    async listen(): Promise<number> {
      await new Promise<void>((resolve) => server.listen(opts.port ?? 0, opts.host ?? '127.0.0.1', resolve))
      return (server.address() as AddressInfo).port
    },
    async close(): Promise<void> {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}
