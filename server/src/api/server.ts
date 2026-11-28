import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { EquipmentConfig } from '../../../src/models/types'
import { CONTRACT_VERSION, METRIC_DEFINITIONS, timePair } from '../../../src/models/contract'
import type { ApiErrorCode } from '../../../src/models/contract'
import { toCsv } from '../../../src/services/csv'
import type { Repository } from '../db/repository'
import type { IngestionService } from '../ingest/service'
import { computeSnapshot } from '../domain/engine'
import { cycleToDto, equipmentToDto, healthToDto, phaseToDto, signalEventToDto, stateToDto } from './dto'

const MAX_RANGE_MS = 7 * 24 * 60 * 60 * 1000
const DEFAULT_LIMIT = 200
const MAX_LIMIT = 1000

interface Ctx {
  repo: Repository
  service: IngestionService
  configs: EquipmentConfig[]
  contractVersion?: number
}

export interface ApiServerOptions extends Ctx {
  port?: number
  host?: string
}

const envelope = (data: unknown, extra: Record<string, unknown> = {}) => ({
  data,
  meta: { contractVersion: CONTRACT_VERSION, generatedAt: new Date().toISOString(), ...extra },
})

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
  const { repo, service, configs } = opts

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const path = url.pathname.replace(/\/+$/, '') || '/'

    try {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' })
        res.end()
        return
      }

      // ---------------- health ----------------
      if (path === '/api/v1/health' && req.method === 'GET') {
        const counts = repo.counts()
        const perEquipment = configs.map((c) => {
          const { health, gaps } = service.health(c.id)
          return healthToDto(
            health ?? {
              equipmentId: c.id,
              commStatus: 'online',
              lastSuccessAt: null,
              lastSignalAt: null,
              latencyMs: null,
              consecutiveFailures: 0,
              quality: 'good',
              gapStartedAt: null,
              updatedAt: Date.now(),
            },
            gaps,
          )
        })
        ok(res, {
          status: 'ok',
          counts,
          equipment: perEquipment,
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
          const events = service
            .listEvents({ equipmentId, ...range, pointId })
            .filter((ev) => ev.kind === 'signal')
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
          const events = service.listEvents({ equipmentId })
          const { runtime } = computeSnapshot(config, events, at)
          ok(res, stateToDto(runtime))
          return
        }

        if (sub === '/health' && req.method === 'GET') {
          const { health, gaps } = service.health(equipmentId)
          if (!health) {
            fail(res, 404, 'not_found', `设备 ${equipmentId} 尚无采集健康记录`)
            return
          }
          ok(res, { ...healthToDto(health, gaps), gaps })
          return
        }

        if (sub === '/phases' && req.method === 'GET') {
          const limit = Math.min(num(url.searchParams.get('limit')) ?? DEFAULT_LIMIT, MAX_LIMIT)
          const phases = service.listPhases({ equipmentId, limit })
          ok(res, phases.map(phaseToDto), { count: phases.length })
          return
        }

        if (sub === '/cycles' && req.method === 'GET') {
          const range = parseRange(url)
          const limit = Math.min(num(url.searchParams.get('limit')) ?? DEFAULT_LIMIT, MAX_LIMIT)
          const cycles = service.listCycles({ equipmentId, ...range, limit })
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

        let events = service.listEvents({ equipmentId, from, to })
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
      if (path === '/api/v1/cycles' && req.method === 'GET') {
        const { from, to } = parseRange(url)
        const limit = Math.min(num(url.searchParams.get('limit')) ?? DEFAULT_LIMIT, MAX_LIMIT)
        const equipmentId = url.searchParams.get('equipmentId') ?? undefined
        const status = url.searchParams.get('status') ?? undefined
        let cycles = service.listCycles({ equipmentId, from, to, limit })
        if (status) cycles = cycles.filter((c) => c.status === status)
        ok(res, cycles.map(cycleToDto), { count: cycles.length })
        return
      }

      // ---------------- phases ----------------
      if (path === '/api/v1/phases' && req.method === 'GET') {
        const limit = Math.min(num(url.searchParams.get('limit')) ?? DEFAULT_LIMIT, MAX_LIMIT)
        const equipmentId = url.searchParams.get('equipmentId') ?? undefined
        const phases = service.listPhases({ equipmentId, limit })
        ok(res, phases.map(phaseToDto), { count: phases.length })
        return
      }

      // ---------------- CSV export ----------------
      if (path === '/api/v1/export/events' && req.method === 'GET') {
        const { from, to } = parseRange(url)
        const equipmentId = url.searchParams.get('equipmentId') ?? undefined
        const events = service.listEvents({ equipmentId, from, to })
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

      // ---------------- SSE ----------------
      if (path === '/api/v1/stream' && req.method === 'GET') {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        })
        const startedAt = Date.now()
        res.write(`event: hello\ndata: ${JSON.stringify({ contractVersion: CONTRACT_VERSION, startedAt })}\n\n`)
        const timer = setInterval(() => {
          res.write(`event: heartbeat\ndata: ${JSON.stringify({ at: Date.now(), counts: repo.counts() })}\n\n`)
        }, 5000)
        req.on('close', () => clearInterval(timer))
        return
      }

      fail(res, 404, 'not_found', `未找到接口 ${req.method} ${path}`)
    } catch (err) {
      fail(res, 500, 'internal', '服务内部错误', { message: String(err) })
    }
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
