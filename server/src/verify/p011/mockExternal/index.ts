/**
 * P011 W4 · Mock 外部系统（**仅测试夹具**，不进入正式部署链路）
 *
 * 用真实 HTTP 暴露 MES / QMS / ERPNext 形状的资料，供集成 Adapter 拉取并由测试驱动推送。
 * 支持：正常返回、重复推送、延迟/超时、HTTP 失败、非法身份、内容冲突、顺序变化。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

export type MockSourceId = 'mes' | 'qms' | 'erpnext'

export interface MockExternalOptions {
  source: MockSourceId
  port: number
  /** 固定延迟（模拟慢系统；配合客户端超时验证） */
  delayMs?: number
  /** 失败模式：500 / hang / unauthorized */
  failMode?: 'none' | 'http500' | 'hang' | 'unauthorized'
  token?: string
}

export interface MockRecord {
  externalId: string
  externalKind: string
  externalVersion: string
  equipmentId: string
  effectiveFrom: string | number
  effectiveTo?: string | number | null
  unit?: string
  payload: Record<string, unknown>
  state?: string | null
}

/** 标准 MES 工单记录（ISO 时间 + hour 单位） */
export function mesRecords(now: number): MockRecord[] {
  const from = new Date(now - 3_600_000).toISOString()
  const to = new Date(now + 3_600_000).toISOString()
  return [
    {
      externalId: 'MES-WO-1001',
      externalKind: 'work_order',
      externalVersion: 'v1',
      equipmentId: 'press01',
      effectiveFrom: from,
      effectiveTo: to,
      unit: 'hour',
      payload: { workOrderId: 'WO-1001', productId: 'PROD-A', plannedQuantity: 1200 },
      state: 'released',
    },
    {
      externalId: 'MES-PD-2001',
      externalKind: 'planned_downtime',
      externalVersion: 'v1',
      equipmentId: 'press02',
      effectiveFrom: from,
      effectiveTo: to,
      unit: 'minute',
      payload: { workOrderId: 'WO-1001', productId: 'PROD-A', plannedQuantity: 30 },
      state: 'planned',
    },
  ]
}

/** 标准 QMS 检验批（epoch_ms 时间 + piece 单位） */
export function qmsRecords(now: number): MockRecord[] {
  return [
    {
      externalId: 'QMS-LOT-9001',
      externalKind: 'inspection_lot',
      externalVersion: '2026-12-03T00:00:00Z',
      equipmentId: 'press01',
      effectiveFrom: now - 3_600_000,
      effectiveTo: now,
      unit: 'piece',
      payload: { good: 1150, scrap: 30, rework: 20, total: 1200 },
      state: 'inspected',
    },
  ]
}

/** ERPNext Work Order / Quality Inspection（ISO 时间 + 混合单位） */
export function erpnextRecords(now: number): MockRecord[] {
  const from = new Date(now - 7_200_000).toISOString()
  const to = new Date(now).toISOString()
  return [
    {
      externalId: 'ERP-WO-3001',
      externalKind: 'work_order',
      externalVersion: '1',
      equipmentId: 'press03',
      effectiveFrom: from,
      effectiveTo: to,
      unit: 'hour',
      payload: { name: 'WO-3001', item_code: 'PROD-C', qty: 900 },
      state: 'submitted',
    },
    {
      externalId: 'ERP-QI-3001',
      externalKind: 'quality_inspection',
      externalVersion: '1',
      equipmentId: 'press03',
      effectiveFrom: from,
      effectiveTo: to,
      unit: 'piece',
      payload: { good: 880, scrap: 12, rework: 8, total: 900 },
      state: 'accepted',
    },
  ]
}

export function recordsFor(source: MockSourceId, now: number): MockRecord[] {
  if (source === 'mes') return mesRecords(now)
  if (source === 'qms') return qmsRecords(now)
  return erpnextRecords(now)
}

export interface MockHandle {
  server: Server
  port: number
  url: string
  calls: number
  close(): Promise<void>
}

/** 启动 Mock 外部系统（真实 HTTP） */
export async function startMockExternal(options: MockExternalOptions): Promise<MockHandle> {
  const state = { calls: 0 }
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    state.calls += 1
    const url = new URL(req.url ?? '/', 'http://localhost')
    const send = (status: number, body: unknown): void => {
      const text = JSON.stringify(body)
      res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) })
      res.end(text)
    }
    if (options.delayMs !== undefined) await new Promise((resolve) => setTimeout(resolve, options.delayMs))
    if (options.failMode === 'http500') return send(500, { error: 'mock upstream failure' })
    if (options.failMode === 'hang') {
      // 不响应，靠客户端超时
      return
    }
    if (options.failMode === 'unauthorized') return send(401, { error: 'unauthorized' })
    if (options.token !== undefined) {
      const auth = String(req.headers.authorization ?? '')
      if (auth !== `Bearer ${options.token}`) return send(401, { error: 'unauthorized' })
    }
    if (url.pathname === '/records') {
      const now = Number(url.searchParams.get('at') ?? Date.now())
      return send(200, { source: options.source, records: recordsFor(options.source, now) })
    }
    if (url.pathname === '/health') return send(200, { ok: true, source: options.source, calls: state.calls })
    return send(404, { error: 'not_found' })
  })
  await new Promise<void>((resolve) => server.listen(options.port, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return {
    server,
    port,
    url: `http://127.0.0.1:${port}`,
    get calls() {
      return state.calls
    },
    close: () =>
      new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  }
}

/** 以真实 HTTP 拉取外部记录（带超时；失败分类：TIMEOUT / HTTP / NETWORK） */
export async function pullExternalRecords(input: {
  url: string
  at: number
  timeoutMs?: number
  token?: string
}): Promise<
  | { ok: true; records: MockRecord[] }
  | { ok: false; errorCode: 'EXTERNAL_TIMEOUT' | 'EXTERNAL_HTTP_ERROR' | 'EXTERNAL_NETWORK_ERROR'; message: string; httpStatus?: number }
> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), input.timeoutMs ?? 5_000)
  try {
    const response = await fetch(`${input.url}/records?at=${input.at}`, {
      signal: controller.signal,
      ...(input.token === undefined ? {} : { headers: { authorization: `Bearer ${input.token}` } }),
    })
    if (!response.ok) {
      return { ok: false, errorCode: 'EXTERNAL_HTTP_ERROR', message: `外部系统返回 HTTP ${response.status}`, httpStatus: response.status }
    }
    const body = (await response.json()) as { records: MockRecord[] }
    return { ok: true, records: body.records }
  } catch (err) {
    if (controller.signal.aborted) {
      return { ok: false, errorCode: 'EXTERNAL_TIMEOUT', message: `外部系统超时（>${input.timeoutMs ?? 5_000}ms）` }
    }
    return { ok: false, errorCode: 'EXTERNAL_NETWORK_ERROR', message: `外部系统不可达：${err instanceof Error ? err.message : String(err)}` }
  } finally {
    clearTimeout(timer)
  }
}
