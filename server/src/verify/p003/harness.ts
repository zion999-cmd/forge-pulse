import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import ModbusRTU from 'modbus-serial'
import { openDatabase, type SqlDatabase } from '../../db/database'
import { Repository } from '../../db/repository'
import { IngestionService } from '../../ingest/service'
import { EventHub } from '../../api/hub'
import { createApiServer } from '../../api/server'
import { seedConfigs } from '../../domain/equipment'
import type { CollectorConfig, CollectorDeviceConfig } from '../../modbus/collector/config'
import { Collector } from '../../modbus/collector/collector'
import { PersistentEventQueue } from '../../modbus/collector/queue'
import { SimulatedSlave } from '../../modbus/sim/slave'
import { PRESS_STROKE, WELDER_ARC, playScenario, playShortPulse } from '../../modbus/sim/scenarios'
import type { EquipmentConfig } from '../../../../src/models/types'

export const TOKEN = 'p003-test-token'
export const ROOT = resolve(import.meta.dirname, '../../../..')
export const DATA_DIR = resolve(ROOT, '.data/p003')

export interface TimingSample {
  label: string
  truthAt: number
  observedAt: number
  receivedAt: number
  observedDelayMs: number
  ingestDelayMs: number
}

export interface Harness {
  id: string
  db: SqlDatabase
  repo: Repository
  service: IngestionService
  hub: EventHub
  api: ReturnType<typeof createApiServer>
  configs: EquipmentConfig[]
  faults: { storageUnavailable: boolean }
  sims: Map<string, SimulatedSlave>
  ports: Record<string, number>
  ingestUrl: string
  apiPort: number
  collector?: Collector
  queuePath: string
  timings: TimingSample[]
  close(): Promise<void>
}

let harnessSeq = 0
let portCursor = 15400 + Math.floor(Math.random() * 200)

export function nextPort(): number {
  portCursor += 1
  return portCursor
}

export async function createHarness(opts: { token?: string; heartbeatMs?: number } = {}): Promise<Harness> {
  harnessSeq += 1
  const id = `p003-${harnessSeq}`
  const dir = resolve(DATA_DIR, id)
  mkdirSync(dir, { recursive: true })
  const dbPath = resolve(dir, 'p003.sqlite')
  rmSync(dbPath, { force: true })

  const db = await openDatabase(dbPath)
  const repo = new Repository(db)
  const configs = seedConfigs()
  await repo.upsertEquipment(configs, Date.now())

  const hub = new EventHub()
  const faults = { storageUnavailable: false }
  const service = new IngestionService(repo, configs, {
    onPersisted: (events) => hub.publish(events),
  })
  const api = createApiServer({
    repo,
    service,
    configs,
    hub,
    ingest: { token: opts.token ?? TOKEN },
    faults,
    port: 0,
    heartbeatMs: opts.heartbeatMs ?? 400,
  })
  const apiPort = await api.listen()

  const sims = new Map<string, SimulatedSlave>()
  const ports: Record<string, number> = {}
  for (const c of configs) {
    const port = nextPort()
    ports[c.id] = port
    sims.set(c.id, new SimulatedSlave({ equipmentId: c.id, port, unitId: c.modbus.unitId, discreteInputCount: 8 }))
  }

  return {
    id,
    db,
    repo,
    service,
    hub,
    api,
    configs,
    faults,
    sims,
    ports,
    apiPort,
    ingestUrl: `http://127.0.0.1:${apiPort}/api/v1/ingest`,
    queuePath: resolve(dir, 'queue.json'),
    timings: [],
    async close() {
      await api.close()
      for (const sim of sims.values()) await sim.stop()
      db.close()
    },
  }
}

export async function startSims(h: Harness, only?: string[]): Promise<void> {
  for (const [id, sim] of h.sims) {
    if (only && !only.includes(id)) continue
    await sim.start()
  }
}

export function buildCollectorConfig(
  h: Harness,
  overrides: Partial<CollectorConfig> & { pollIntervalMs?: number; debounceMs?: number } = {},
): CollectorConfig {
  const devices: CollectorDeviceConfig[] = h.configs.map((c) => ({
    equipmentId: c.id,
    host: '127.0.0.1',
    port: h.ports[c.id],
    unitId: c.modbus.unitId,
    pollIntervalMs: overrides.pollIntervalMs ?? 70,
    timeoutMs: 400,
    reconnectDelayMs: 150,
    failureThreshold: 2,
    points: c.points.map((p) => ({
      pointId: p.id,
      channel: p.channel,
      registerType: 'discrete-input' as const,
      address: p.address,
      activeLevel: p.activeLevel,
      debounceMs: overrides.debounceMs ?? 25,
      quality: 'good' as const,
    })),
  }))

  return {
    collectorId: `collector-${h.id}`,
    ingestUrl: h.ingestUrl,
    ingestToken: TOKEN,
    flushIntervalMs: overrides.flushIntervalMs ?? 120,
    maxBatchSize: overrides.maxBatchSize ?? 100,
    retry: overrides.retry ?? { maxAttempts: 5, baseDelayMs: 80, maxDelayMs: 400 },
    queue: overrides.queue ?? { path: h.queuePath, maxEvents: 2000, overflow: 'drop-oldest' },
    devices: overrides.devices ?? devices,
  }
}

export function createCollector(h: Harness, overrides: Parameters<typeof buildCollectorConfig>[1] = {}): Collector {
  const config = buildCollectorConfig(h, overrides)
  return new Collector(config, { queue: new PersistentEventQueue(config.queue) })
}

export async function waitFor(
  label: string,
  fn: () => Promise<boolean> | boolean,
  timeoutMs = 8000,
  intervalMs = 50,
): Promise<void> {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (await fn()) return
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  throw new Error(`等待超时（${timeoutMs}ms）：${label}`)
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

export async function postIngest(
  h: Harness,
  events: unknown[],
  opts: { token?: string | null; collectorId?: string } = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  const token = opts.token === undefined ? TOKEN : opts.token
  if (token) headers.authorization = `Bearer ${token}`
  const res = await fetch(h.ingestUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify({ collectorId: opts.collectorId ?? `collector-${h.id}`, events }),
  })
  return { status: res.status, body: (await res.json()) as Record<string, unknown> }
}

export async function apiGet(h: Harness, path: string): Promise<{ status: number; body: any }> {
  const res = await fetch(`http://127.0.0.1:${h.apiPort}${path}`)
  return { status: res.status, body: await res.json() }
}

/** 裸 Modbus TCP 客户端直读（验证"真实协议"而不是内部 API） */
export async function rawRead(port: number, unitId: number, address: number, count: number): Promise<boolean[]> {
  const client = new ModbusRTU()
  try {
    await new Promise<void>((resolveP, reject) => {
      client.connectTCP('127.0.0.1', { port }, (err?: Error | null) => (err ? reject(err) : resolveP()))
    })
    client.setID(unitId)
    client.setTimeout(500)
    const res = await client.readDiscreteInputs(address, count)
    return res.data as boolean[]
  } finally {
    try {
      client.close(() => undefined)
    } catch {
      /* ignore */
    }
  }
}

/* ------------------------------------------------------------------ */
/* 时序采样                                                            */
/* ------------------------------------------------------------------ */

export async function collectTiming(
  h: Harness,
  label: string,
  truth: { at: number; pointId: string; level: number }[],
): Promise<TimingSample[]> {
  const events = await h.service.listEvents({})
  const samples: TimingSample[] = []
  for (const t of truth) {
    const match = events.find(
      (ev) =>
        ev.kind === 'signal' &&
        ev.pointId === t.pointId &&
        ev.level === t.level &&
        Math.abs(ev.ts - t.at) < 3000,
    )
    if (!match) continue
    const sample: TimingSample = {
      label,
      truthAt: t.at,
      observedAt: match.ts,
      receivedAt: match.receivedAt ?? match.ts,
      observedDelayMs: match.ts - t.at,
      ingestDelayMs: (match.receivedAt ?? match.ts) - match.ts,
    }
    samples.push(sample)
    h.timings.push(sample)
  }
  return samples
}

export function writeArtifact(name: string, content: string): string {
  mkdirSync(DATA_DIR, { recursive: true })
  const path = resolve(DATA_DIR, name)
  writeFileSync(path, content, 'utf8')
  return path
}

export { PRESS_STROKE, WELDER_ARC, playScenario, playShortPulse }
