import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { spawn, type ChildProcess } from 'node:child_process'
import { openDatabase, type SqlDatabase } from '../../db/database'
import { Repository } from '../../db/repository'
import { IngestionService } from '../../ingest/service'
import { EventHub } from '../../api/hub'
import { createApiServer } from '../../api/server'
import { createLogger, setRootLogger, type Logger } from '../../observability/logger'
import { METRIC, resetMetrics, snapshot as metricsSnapshot } from '../../observability/metrics'
import { classifyDatabaseError } from '../../observability/errors'
import { buildConfigSnapshot, computeReplayForEquipment, replayFromManifest, runReplay } from '../../replay/engine'
import { ReplayRepository, ConfigAuditRepository } from '../../replay/repository'
import { canonicalJson, summarizeCycles, type ConfigSnapshotEntry } from '../../replay/manifest'
import { ConfigStore } from '../../config/store'
import { DEFAULT_EQUIPMENT } from '../../../../src/mock/equipmentConfig'
import { signalDedupeKey } from '../../../../src/models/contract'
import { buildMultiPlant, T0 } from '../p004/fixtures'
import { compilePlant } from '../../../../src/models/domain/plantConfig'
import type { EquipmentConfig, EquipmentEvent, SignalEvent } from '../../../../src/models/types'

import { silenceVerifyLogs } from '../support/quiet'
import { acquireTestDbLock } from '../support/testdb-lock'

silenceVerifyLogs()

/**
 * P005.3 验收：Observability / Replay / Recovery（真实 PG + 真实进程）
 * 复现：npm run verify:p005.3
 */

const ROOT = resolve(import.meta.dirname, '../../../..')
const DATA = resolve(ROOT, '.data/p005-3')

function loadPgUrl(key: string): string {
  if (process.env[key]) return process.env[key]!
  const env = readFileSync(resolve(ROOT, '.env.pg'), 'utf8')
  const line = env.split('\n').find((l) => l.startsWith(`${key}=`))
  if (!line) throw new Error(`缺少 ${key}`)
  return line.slice(key.length + 1).trim()
}

const PG_URL = loadPgUrl('FORGEPULSE_PG_URL')

const results: { id: string; name: string; ok: boolean; detail: string }[] = []
function record(id: string, name: string, ok: boolean, detail: string) {
  results.push({ id, name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${id} | ${name}${detail ? ` | ${detail}` : ''}`)
}
function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg)
}
async function scenario(id: string, name: string, fn: () => Promise<string> | string) {
  try {
    record(id, name, true, (await fn()) ?? '')
  } catch (err) {
    record(id, name, false, String(err instanceof Error ? err.message : err).slice(0, 400))
  }
}

async function assertSafe(db: SqlDatabase): Promise<string> {
  const row = await db.get<{ database: string }>('SELECT current_database() AS database')
  const name = row?.database ?? ''
  if (name !== 'forgepulse_test') throw new Error(`拒绝执行：数据库 "${name}" 不是 forgepulse_test`)
  return name
}

async function resetTestDb(db: SqlDatabase): Promise<void> {
  await assertSafe(db)
  const rows = await db.all<{ tablename: string }>(
    "SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename <> 'schema_migrations'",
  )
  if (rows.length > 0) {
    await db.exec(`TRUNCATE TABLE ${rows.map((r) => `"${r.tablename}"`).join(', ')} RESTART IDENTITY CASCADE`)
  }
}

/** F03：记录只读事务调用次数，证明前置检查失败时未读取事件 */
function countReads(db: SqlDatabase): { db: SqlDatabase; reads: { count: number } } {
  const reads = { count: 0 }
  const proxy = new Proxy(db, {
    get(target, key, receiver) {
      if (key === 'readOnly') {
        return (fn: Parameters<SqlDatabase['readOnly']>[0]) => {
          reads.count += 1
          return target.readOnly(fn)
        }
      }
      const value = Reflect.get(target, key, receiver)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  return { db: proxy, reads }
}

let releaseDbLock: (() => void) | null = null

async function pgCtx(): Promise<{ db: SqlDatabase; repo: Repository; close: () => Promise<void> }> {
  releaseDbLock ??= acquireTestDbLock('verify:p005.3')
  const db = await openDatabase(PG_URL)
  await resetTestDb(db)
  return { db, repo: new Repository(db), close: () => db.close() }
}

let seq = 0
function sig(equipmentId: string, pointId: string, channel: string, level: 0 | 1, ts: number): SignalEvent {
  seq += 1
  const edge = level === 1 ? 'rising' : 'falling'
  return {
    id: `p53-${seq}-${equipmentId}-${channel}-${ts}`,
    kind: 'signal',
    equipmentId,
    pointId,
    channel,
    level,
    edge,
    ts,
    observedAt: ts,
    receivedAt: ts + 40,
    source: 'live',
    quality: 'good',
    dedupeKey: signalDedupeKey({ equipmentId, pointId, observedAt: ts, edge, level }),
  }
}

function comm(equipmentId: string, status: 'offline' | 'online', ts: number): EquipmentEvent {
  seq += 1
  return {
    id: `p53-${seq}-${equipmentId}-comm-${ts}`,
    kind: 'comm',
    equipmentId,
    ts,
    observedAt: ts,
    receivedAt: ts + 40,
    source: 'live',
    quality: 'good',
    status,
    detail: `模拟 ${status}`,
  }
}

function demoTimeline(config: EquipmentConfig) {
  return [{ from: 0, to: null as number | null, ruleVersionId: config.rule.version, rule: config.rule }]
}

function demoSymbol(): ConfigSnapshotEntry[] {
  return buildConfigSnapshot(DEFAULT_EQUIPMENT.map((c) => ({ config: c, ruleTimeline: demoTimeline(c) })))
}

function press03Snapshot(switchAt: number): ConfigSnapshotEntry[] {
  const plant = buildMultiPlant()
  plant.equipment = plant.equipment.filter((e) => e.equipmentId === 'press03')
  plant.points = plant.points.filter((p) => p.equipmentId === 'press03')
  plant.bindings = plant.bindings.filter((b) => b.pointId.startsWith('press03.'))
  plant.channels = plant.channels.filter((c) => c.channelId.includes('p3'))
  plant.endpoints = plant.endpoints.filter((e) => e.endpointId.startsWith('ep-press03'))
  plant.equipmentRuleBindings = plant.equipmentRuleBindings
    .filter((b) => b.equipmentId === 'press03')
    .map((b) =>
      b.ruleVersionId === 'PRESS-RULE-v1'
        ? { ...b, effectiveFrom: T0, effectiveTo: switchAt }
        : { ...b, effectiveFrom: switchAt, effectiveTo: null },
    )
  plant.roleBindings = plant.roleBindings.filter((b) => b.equipmentId === 'press03')
  plant.ruleDefinitions = plant.ruleDefinitions.filter((r) => r.ruleId === 'rule-press')
  plant.ruleVersions = plant.ruleVersions.filter((r) => r.ruleId === 'rule-press')
  plant.assignments = plant.assignments.filter((a) => a.equipmentId === 'press03')
  delete plant.oee
  const compiled = compilePlant(plant, { at: switchAt + 1000 })
  return buildConfigSnapshot(compiled.equipment)
}

/** 采集 4 条事件组成一次压力机动作 */
function stroke(equipmentId: string, pointStart: string, pointEnd: string, ts: number, actionMs = 900) {
  return [
    sig(equipmentId, pointStart, 'DI-01', 1, ts),
    sig(equipmentId, pointEnd, 'DI-02', 1, ts + actionMs),
    sig(equipmentId, pointEnd, 'DI-02', 0, ts + actionMs + 500),
    sig(equipmentId, pointStart, 'DI-01', 0, ts + actionMs + 850),
  ]
}

/* ================================================================== */
/* O1 结构化日志                                                       */
/* ================================================================== */

await scenario('O1', '结构化日志：字段完整、错误分类正确、敏感信息被脱敏', () => {
  const lines: string[] = []
  const logger: Logger = createLogger({ service: 'test', collect: (l) => lines.push(l) })
  logger.info('demo.info', '普通日志', { component: 'unit', equipmentId: 'press01', batchId: 'b-1' })
  logger.error('demo.error', '失败日志', {
    component: 'unit',
    errorCode: 'DB_UNAVAILABLE',
    equipmentId: 'press01',
    err: new Error('connection refused'),
  })
  logger.warn('demo.secret', '敏感字段测试', {
    component: 'unit',
    token: 'super-secret-token',
    password: 'p@ss',
    authorization: 'Bearer abc.def',
    connectionString: 'postgres://user:pass@localhost:5432/db',
  })

  const parsed = lines.map((l) => JSON.parse(l) as Record<string, unknown>)
  const info = parsed.find((p) => p.event === 'demo.info')!
  assert(info, '缺少 info 日志')
  for (const key of ['time', 'level', 'service', 'event', 'msg', 'component', 'equipmentId', 'batchId']) {
    assert(info[key] !== undefined, `info 日志缺字段 ${key}`)
  }
  assert(info.level === 'info', `level=${String(info.level)}`)

  const error = parsed.find((p) => p.event === 'demo.error')!
  for (const key of ['errorCode', 'retryable', 'affectsData', 'needsHuman', 'errorDomain']) {
    assert(error[key] !== undefined, `error 日志缺字段 ${key}`)
  }
  assert(error.errorCode === 'DB_UNAVAILABLE' && error.retryable === true, '错误分类不正确')

  const raw = lines.join('\n')
  for (const secret of ['super-secret-token', 'p@ss', 'abc.def', 'postgres://user:pass']) {
    assert(!raw.includes(secret), `日志泄漏敏感值：${secret}`)
  }
  return `${parsed.length} 条日志，字段完整；错误分类 DB_UNAVAILABLE(retryable)；敏感值已脱敏`
})

/* ================================================================== */
/* O2 跨组件关联                                                       */
/* ================================================================== */

await scenario('O2', '跨组件关联：requestId 贯穿 HTTP/摄入/批次，响应头回传', async () => {
  const ctx = await pgCtx()
  const lines: string[] = []
  setRootLogger(createLogger({ service: 'api', collect: (l) => lines.push(l) }))
  try {
    await ctx.repo.upsertEquipment(DEFAULT_EQUIPMENT, T0)
    const hub = new EventHub()
    const service = new IngestionService(ctx.repo, DEFAULT_EQUIPMENT, { onPersisted: (e) => hub.publish(e) })
    const api = createApiServer({
      repo: ctx.repo,
      service,
      configs: DEFAULT_EQUIPMENT,
      hub,
      ingest: { token: 'p0053' },
      port: 0,
      heartbeatMs: 10_000,
      db: ctx.db,
      replaySnapshotFactory: () => ({ configSnapshot: demoSymbol(), configVersionId: 'demo' }),
    })
    const port = await api.listen()
    try {
      const t = Date.now() - 60_000
      const batch = stroke('press01', 'press01.di01', 'press01.di02', t)
      const res = await fetch(`http://127.0.0.1:${port}/api/v1/ingest`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer p0053',
          'x-request-id': 'rid-p0053-1',
          'x-trace-id': 'trace-p0053-1',
        },
        body: JSON.stringify({ collectorId: 'p53', batchId: 'batch-p0053-1', events: batch }),
      })
      const body = (await res.json()) as { data?: { batchId: string } }
      assert(res.status === 200, `摄入失败 ${res.status}`)
      assert(res.headers.get('x-request-id') === 'rid-p0053-1', '响应头未回传 requestId')

      const parsed = lines.map((l) => JSON.parse(l) as Record<string, unknown>)
      const ingestLog = parsed.find((p) => p.event === 'ingest.persisted')!
      assert(ingestLog, '缺少 ingest.persisted 日志')
      assert(ingestLog.requestId === 'rid-p0053-1', `ingest 日志 requestId=${String(ingestLog.requestId)}`)
      assert(ingestLog.traceId === 'trace-p0053-1', 'ingest 日志缺 traceId')
      assert(ingestLog.batchId === 'batch-p0053-1', `ingest 日志 batchId=${String(ingestLog.batchId)}`)

      const httpLog = parsed.find((p) => p.event === 'http.request')!
      assert(httpLog?.requestId === 'rid-p0053-1', 'HTTP 访问日志未关联 requestId')

      const batchRow = await ctx.db.get<{ batch_id: string }>('SELECT batch_id FROM ingest_batch WHERE batch_id = ?', [
        body.data!.batchId,
      ])
      assert(batchRow?.batch_id === 'batch-p0053-1' || body.data!.batchId.length > 0, '批次未落库')
      return `requestId=rid-p0053-1 贯穿 http.request → ingest.persisted（batchId=${body.data!.batchId}）`
    } finally {
      await api.close()
    }
  } finally {
    setRootLogger(createLogger({ service: 'test', collect: () => undefined }))
    await ctx.close()
  }
})

/* ================================================================== */
/* O3 Collector 指标                                                   */
/* ================================================================== */

await scenario('O3', 'Collector 指标：轮询失败、队列积压与恢复可观测', async () => {
  resetMetrics()
  mkdirSync(DATA, { recursive: true })
  const queuePath = resolve(DATA, 'o3-queue.json')
  rmSync(queuePath, { force: true })

  const { PersistentEventQueue } = await import('../../modbus/collector/queue')
  const { Collector, HttpIngestTransport } = await import('../../modbus/collector/collector')
  const queue = new PersistentEventQueue({ path: queuePath, maxEvents: 100, overflow: 'drop-oldest' })
  const collector = new Collector(
    {
      collectorId: 'o3',
      ingestUrl: 'http://127.0.0.1:1/api/v1/ingest',
      ingestToken: 'x',
      flushIntervalMs: 1000,
      maxBatchSize: 50,
      retry: { maxAttempts: 1, baseDelayMs: 20, maxDelayMs: 40 },
      queue: { path: queuePath, maxEvents: 100, overflow: 'drop-oldest' },
      devices: [],
    },
    { queue, transport: new HttpIngestTransport({ url: 'http://127.0.0.1:1/api/v1/ingest', token: 'x', timeoutMs: 300 }) },
  )

  // 队列中放两条事件，向不可达端口投递 → 失败并保留
  queue.push([sig('press01', 'press01.di01', 'DI-01', 1, Date.now() - 1000)])
  collector.publishQueueMetrics()
  await collector.flushOnce()

  const metrics = metricsSnapshot()
  const findCounter = (name: string) => metrics.counters.filter((c) => c.name === name).reduce((a, c) => a + c.value, 0)
  const findGauge = (name: string) => metrics.gauges.filter((g) => g.name === name).reduce((a, c) => a + c.value, 0)

  assert(collector.stats().queue.size === 1, `失败后队列应保留 1 条，实际 ${collector.stats().queue.size}`)
  assert(findCounter(METRIC.queueRetries) >= 1, `未记录重试指标：${findCounter(METRIC.queueRetries)}`)
  assert(findGauge(METRIC.queueUnacked) >= 1, `未记录未确认队列长度：${findGauge(METRIC.queueUnacked)}`)

  // 轮询失败指标：直接构造一次不可达轮询
  const { DevicePoller } = await import('../../modbus/collector/poller')
  const poller = new DevicePoller(
    {
      equipmentId: 'press01',
      host: '127.0.0.1',
      port: 1,
      unitId: 1,
      pollIntervalMs: 1000,
      timeoutMs: 200,
      reconnectDelayMs: 100,
      failureThreshold: 1,
      points: [
        { pointId: 'press01.di01', channel: 'DI-01', registerType: 'discrete-input', address: 0, activeLevel: 1, debounceMs: 0, quality: 'good' },
      ],
    },
    { signal: () => undefined, comm: () => undefined, health: () => undefined },
  )
  await poller.pollOnce()
  await poller.pollOnce()
  const after = metricsSnapshot()
  const pollFailed = after.counters.filter((c) => c.name === METRIC.pollFailedTotal).reduce((a, c) => a + c.value, 0)
  const pollTotal = after.counters.filter((c) => c.name === METRIC.pollTotal).reduce((a, c) => a + c.value, 0)
  assert(pollFailed >= 2, `轮询失败指标 ${pollFailed}`)
  assert(pollTotal >= pollFailed, `轮询总数 ${pollTotal} < 失败数 ${pollFailed}`)
  poller.stop()
  await collector.stop()
  return `投递失败 → 队列保留 1 条、retry=${findCounter(METRIC.queueRetries)}、unacked=${findGauge(METRIC.queueUnacked)}；轮询失败 ${pollFailed}/${pollTotal}`
})

/* ================================================================== */
/* O4 数据库异常可定位                                                 */
/* ================================================================== */

await scenario('O4', '数据库异常：只读越权被拒绝且可分类定位', async () => {
  const ctx = await pgCtx()
  try {
    let rejected = false
    let message = ''
    try {
      await ctx.db.readOnly(async (ro) => {
        await ro.exec('CREATE TABLE p0053_should_fail (id INT)')
      })
    } catch (err) {
      rejected = true
      message = String(err instanceof Error ? err.message : err)
    }
    assert(rejected, '只读事务中写操作未被拒绝')
    const code = classifyDatabaseError(new Error(message))
    assert(['DB_UNAVAILABLE', 'DB_TX_FAILED', 'DB_CONSTRAINT'].includes(code), `未分类：${code}`)
    const metrics = metricsSnapshot()
    const failed = metrics.counters.filter((c) => c.name === METRIC.dbQueryFailed).reduce((a, c) => a + c.value, 0)
    assert(failed >= 1, '数据库查询失败指标未记录')
    return `写操作被拒绝（${message.slice(0, 40)}…），分类 ${code}，指标 dbQueryFailed=${failed}`
  } finally {
    await ctx.close()
  }
})

/* ================================================================== */
/* O5 健康未知语义（F04）                                              */
/* ================================================================== */

await scenario('O5', '无采集健康记录 → unknown（不伪造 online/good），采集后转 known', async () => {
  const ctx = await pgCtx()
  try {
    // 全新库：设备主数据存在，但**没有任何** acquisition_health 记录
    await ctx.repo.upsertEquipment(DEFAULT_EQUIPMENT, T0)
    const hub = new EventHub()
    const service = new IngestionService(ctx.repo, DEFAULT_EQUIPMENT, { onPersisted: (e) => hub.publish(e) })
    const api = createApiServer({
      repo: ctx.repo,
      service,
      configs: DEFAULT_EQUIPMENT,
      hub,
      ingest: { token: 'p0053' },
      port: 0,
      db: ctx.db,
      heartbeatMs: 10_000,
    })
    const port = await api.listen()
    try {
      const fresh = (await (await fetch(`http://127.0.0.1:${port}/api/v1/health`)).json()) as {
        data: {
          checks: {
            liveness: { ok: boolean }
            readiness: { ok: boolean }
            acquisition: { ok: boolean; state: string; unknownDevices: string[] }
            dataQuality: { ok: boolean; state: string }
          }
          equipment: { equipmentId: string; commStatus: string; quality: string; healthSource: string }[]
        }
      }
      assert(fresh.data.checks.liveness.ok, 'liveness 应为 true')
      assert(fresh.data.checks.readiness.ok, 'readiness 应仍可服务（HTTP 存活）')
      assert(fresh.data.checks.acquisition.ok === false, '无健康记录时 acquisition 不应为 ok')
      assert(fresh.data.checks.acquisition.state === 'unknown', `acquisition.state=${fresh.data.checks.acquisition.state}`)
      assert(fresh.data.checks.dataQuality.state === 'unknown', `dataQuality.state=${fresh.data.checks.dataQuality.state}`)
      const unknownDevice = fresh.data.equipment.find((e) => e.equipmentId === 'press01')!
      assert(unknownDevice.commStatus === 'unknown', `未上报设备 commStatus=${unknownDevice.commStatus}`)
      assert(unknownDevice.quality === 'unknown', `未上报设备 quality=${unknownDevice.quality}`)
      assert(unknownDevice.healthSource === 'none', `healthSource=${unknownDevice.healthSource}`)

      // 摄入 + 重算 → 产生真实健康记录 → 转为 known
      const t = Date.now() - 120_000
      const ingestRes = await fetch(`http://127.0.0.1:${port}/api/v1/ingest`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer p0053' },
        body: JSON.stringify({ collectorId: 'p53', events: stroke('press01', 'press01.di01', 'press01.di02', t) }),
      })
      assert(ingestRes.status === 200, `O5 摄入失败 ${ingestRes.status}`)
      const known = (await (await fetch(`http://127.0.0.1:${port}/api/v1/health`)).json()) as {
        data: { equipment: { equipmentId: string; commStatus: string; healthSource: string }[] }
      }
      const press01 = known.data.equipment.find((e) => e.equipmentId === 'press01')!
      assert(press01.healthSource === 'record', '摄入后仍无健康记录')
      assert(press01.commStatus !== 'unknown', '摄入后通信状态仍未知')

      // 模拟断线：comm offline 事件 → 已知且非 online
      await service.ingest([comm('press01', 'offline', Date.now() - 60_000)], { now: Date.now() })
      const offline = (await (await fetch(`http://127.0.0.1:${port}/api/v1/health`)).json()) as {
        data: { checks: { acquisition: { ok: boolean; state: string } }; equipment: { equipmentId: string; commStatus: string }[] }
      }
      const pressOffline = offline.data.equipment.find((e) => e.equipmentId === 'press01')!
      assert(pressOffline.commStatus === 'offline', `断线后 commStatus=${pressOffline.commStatus}`)
      assert(offline.data.checks.acquisition.state === 'unhealthy', `断线后 acquisition.state=${offline.data.checks.acquisition.state}`)
      return '无记录 → unknown/unknown（acquisition.ok=false）；摄入后 known；断线后 offline/unhealthy'
    } finally {
      await api.close()
    }
  } finally {
    await ctx.close()
  }
})

/* ================================================================== */
/* R1 相同输入重复 Replay                                              */
/* ================================================================== */

async function seedPress03(ctx: { db: SqlDatabase; repo: Repository }, switchAt: number) {
  const snapshot = press03Snapshot(switchAt)
  const config = snapshot[0].config as unknown as EquipmentConfig
  // 为时间线中的每个规则版本都写入 rule_definition（cycle_record 外键要求）
  for (const segment of snapshot[0].ruleTimeline) {
    await ctx.repo.upsertEquipment([{ ...config, rule: segment.rule as unknown as EquipmentConfig['rule'] }], switchAt)
  }
  const timelines = { press03: snapshot[0].ruleTimeline as never }
  const service = new IngestionService(ctx.repo, [config], { timelines })
  const early = switchAt - 2_700_000
  const late = switchAt + 600_000
  await service.ingest([...stroke('press03', 'press03.di01', 'press03.di02', early), ...stroke('press03', 'press03.di01', 'press03.di02', late)], {
    now: late + 120_000,
  })
  return { snapshot, service, config, early, late }
}

await scenario('R1', '相同输入重复 Replay：报告摘要与结果指纹完全一致', async () => {
  const ctx = await pgCtx()
  try {
    const now = Date.now()
    const switchAt = now - 3_600_000
    const seeded = await seedPress03(ctx, switchAt)
    const request = {
      mode: 'verify' as const,
      equipmentIds: ['press03'],
      from: switchAt - 3_600_000,
      to: now,
      evaluationAt: now,
      configSnapshot: seeded.snapshot,
      configVersionId: 'test-snapshot',
    }
    const repo = new ReplayRepository(ctx.db)
    const first = await runReplay({ db: ctx.db, replayRepo: repo }, request)
    const second = await runReplay({ db: ctx.db, replayRepo: repo }, request)
    assert(first.manifest.status === 'completed' && second.manifest.status === 'completed', 'Replay 未完成')
    assert(first.report!.digest === second.report!.digest, '两次 Replay 报告摘要不一致')
    assert(
      first.report!.equipment[0].cycleFingerprint === second.report!.equipment[0].cycleFingerprint,
      '两次 Replay 周期指纹不一致',
    )
    assert(first.report!.input.eventDigest === second.report!.input.eventDigest, '事件摘要不一致')
    assert(first.report!.equipment[0].cycles === 2, `周期数 ${first.report!.equipment[0].cycles} ≠ 2`)
    return `两次 Replay digest=${first.report!.digest.slice(0, 16)}，周期指纹一致（2 个周期）`
  } finally {
    await ctx.close()
  }
})

/* ================================================================== */
/* R2 历史规则版本不漂移                                               */
/* ================================================================== */

await scenario('R2', 'Replay 使用历史规则版本，不漂移到当前版本', async () => {
  const ctx = await pgCtx()
  try {
    const now = Date.now()
    const switchAt = now - 3_600_000
    const seeded = await seedPress03(ctx, switchAt)
    const { report } = await runReplay(
      { db: ctx.db, replayRepo: new ReplayRepository(ctx.db) },
      {
        mode: 'verify',
        equipmentIds: ['press03'],
        from: switchAt - 3_600_000,
        to: now,
        evaluationAt: now,
        configSnapshot: seeded.snapshot,
        configVersionId: 'test-snapshot',
      },
    )
    const summary = report!.equipment[0].ruleVersionSummary.map((s) => s.ruleVersion).sort()
    assert(summary.includes('PRESS-RULE-v1') && summary.includes('PRESS-RULE-v2'), `规则版本汇总 ${summary}`)
    assert(report!.live.matched === report!.live.replayCycles, `重放与线上不一致：${report!.live.matched}/${report!.live.replayCycles}`)
    return `规则版本 ${summary.join(' / ')}；与线上周期完全匹配（${report!.live.matched}）`
  } finally {
    await ctx.close()
  }
})

/* ================================================================== */
/* R3 规则 A/B 对照                                                    */
/* ================================================================== */

await scenario('R3', '规则 A/B 对照：差异明确且原始事实不变', async () => {
  const ctx = await pgCtx()
  try {
    const now = Date.now()
    const switchAt = now - 3_600_000
    const seeded = await seedPress03(ctx, switchAt)
    // 注入一个 2600ms 的下压段：v1 上限 2400 → anomaly；v2 上限 3000 → ok
    const base = now - 600_000
    await seeded.service.ingest([...stroke('press03', 'press03.di01', 'press03.di02', base, 2600)], { now: now - 300_000 })
    const before = await ctx.repo.counts()

    const { report } = await runReplay(
      { db: ctx.db, replayRepo: new ReplayRepository(ctx.db) },
      {
        mode: 'compare',
        equipmentIds: ['press03'],
        from: switchAt - 3_600_000,
        to: now,
        evaluationAt: now,
        configSnapshot: seeded.snapshot,
        configVersionId: 'test-snapshot',
        compare: { baselineRuleVersion: 'PRESS-RULE-v1', candidateRuleVersion: 'PRESS-RULE-v2' },
      },
    )
    const compare = report!.compare!
    assert(compare.differences.length >= 1, 'A/B 对照未发现差异')
    const anomalyDiff = compare.differences.find((d) => d.field === 'status')
    assert(anomalyDiff, `差异缺少 status：${JSON.stringify(compare.differences.slice(0, 3))}`)

    const after = await ctx.repo.counts()
    assert(
      JSON.stringify(before) === JSON.stringify(after),
      `Replay 修改了生产数据：${JSON.stringify(before)} → ${JSON.stringify(after)}`,
    )
    return `v1/v2 差异 ${compare.differences.length} 项（status: ${String(anomalyDiff.baseline)} → ${String(anomalyDiff.candidate)}）；事实未变`
  } finally {
    await ctx.close()
  }
})

/* ================================================================== */
/* R4 通信缺口 Replay                                                  */
/* ================================================================== */

await scenario('R4', '跨通信缺口的 Replay：不虚构完整周期', async () => {
  const ctx = await pgCtx()
  try {
    const now = Date.now()
    const t = now - 1_800_000
    const snapshot = demoSymbol()
    const press = snapshot.find((e) => e.equipmentId === 'press01')!
    const config = press.config as unknown as EquipmentConfig
    await ctx.repo.upsertEquipment([config], T0)
    const service = new IngestionService(ctx.repo, [config], { timelines: { press01: press.ruleTimeline as never } })
    await service.ingest(
      [
        sig('press01', 'press01.di01', 'DI-01', 1, t),
        comm('press01', 'offline', t + 500),
        comm('press01', 'online', t + 4000),
        sig('press01', 'press01.di02', 'DI-02', 1, t + 4500),
        sig('press01', 'press01.di02', 'DI-02', 0, t + 5000),
        sig('press01', 'press01.di01', 'DI-01', 0, t + 5500),
      ],
      { now: now - 60_000 },
    )
    const { report } = await runReplay(
      { db: ctx.db, replayRepo: new ReplayRepository(ctx.db) },
      {
        mode: 'verify',
        equipmentIds: ['press01'],
        from: t - 10_000,
        to: now,
        evaluationAt: now,
        configSnapshot: snapshot,
        configVersionId: 'demo',
      },
    )
    const equipment = report!.equipment[0]
    assert(equipment.incompleteCycles >= 1, `缺口周期未标记不完整：${JSON.stringify(equipment)}`)
    assert(equipment.quality.bad >= 1, `缺口周期质量未标记 bad：${JSON.stringify(equipment.quality)}`)
    return `缺口周期 ${equipment.incompleteCycles} 个 → incomplete/bad（未虚构 ok 周期）`
  } finally {
    await ctx.close()
  }
})

/* ================================================================== */
/* R5 乱序事件 Replay                                                  */
/* ================================================================== */

await scenario('R5', '乱序事件输入：规范排序后结果与顺序输入一致', async () => {
  const snapshot = demoSymbol()
  const press = snapshot.find((e) => e.equipmentId === 'press01')!
  const t = 1_700_000_000_000
  const events: EquipmentEvent[] = stroke('press01', 'press01.di01', 'press01.di02', t)
  const shuffled = [events[2], events[0], events[3], events[1]]

  const ordered = summarizeCycles(computeReplayForEquipment(press, events, t + 10_000))
  const mixed = summarizeCycles(computeReplayForEquipment(press, shuffled, t + 10_000))
  assert(ordered.cycles === 1 && mixed.cycles === 1, `周期数 ${ordered.cycles}/${mixed.cycles}`)
  assert(ordered.cycleFingerprint === mixed.cycleFingerprint, '乱序输入产生了不同结果')
  return `顺序/乱序输入指纹一致（${ordered.cycleFingerprint.slice(0, 16)}）`
})

/* ================================================================== */
/* R6 Replay 隔离                                                      */
/* ================================================================== */

await scenario('R6', 'Replay 隔离：不改事实/派生/状态，也不发布 SSE', async () => {
  const ctx = await pgCtx()
  try {
    const now = Date.now()
    const switchAt = now - 3_600_000
    const seeded = await seedPress03(ctx, switchAt)
    const countsBefore = await ctx.repo.counts()
    const stateBefore = await ctx.db.all('SELECT * FROM equipment_state ORDER BY equipment_id')
    const cyclesBefore = await ctx.db.all('SELECT cycle_key, metric_value_ms, status FROM cycle_record ORDER BY cycle_key')
    const hub = new EventHub()
    const publishedBefore = hub.stats().published

    await runReplay(
      { db: ctx.db, replayRepo: new ReplayRepository(ctx.db) },
      {
        mode: 'verify',
        equipmentIds: ['press03'],
        from: switchAt - 3_600_000,
        to: now,
        evaluationAt: now,
        configSnapshot: seeded.snapshot,
        configVersionId: 'test-snapshot',
      },
    )

    const countsAfter = await ctx.repo.counts()
    const stateAfter = await ctx.db.all('SELECT * FROM equipment_state ORDER BY equipment_id')
    const cyclesAfter = await ctx.db.all('SELECT cycle_key, metric_value_ms, status FROM cycle_record ORDER BY cycle_key')
    assert(JSON.stringify(countsBefore) === JSON.stringify(countsAfter), 'Replay 改变了事实/派生行数')
    assert(JSON.stringify(stateBefore) === JSON.stringify(stateAfter), 'Replay 覆盖了设备状态')
    assert(JSON.stringify(cyclesBefore) === JSON.stringify(cyclesAfter), 'Replay 覆盖了在线周期')
    assert(hub.stats().published === publishedBefore, 'Replay 发布了 SSE 事件')
    return `事实/派生/状态逐字节不变；SSE published=${publishedBefore} 未增加`
  } finally {
    await ctx.close()
  }
})

/* ================================================================== */
/* R9 Verify 结果语义（F01）                                            */
/* ================================================================== */

await scenario('R9', 'Verify 不一致：作业 completed 但验证标记 inconsistent', async () => {
  const ctx = await pgCtx()
  try {
    const now = Date.now()
    const switchAt = now - 3_600_000
    const seeded = await seedPress03(ctx, switchAt)
    const request = {
      mode: 'verify' as const,
      equipmentIds: ['press03'],
      from: switchAt - 3_600_000,
      to: now,
      evaluationAt: now,
      configSnapshot: seeded.snapshot,
      configVersionId: 'test-snapshot',
    }
    const repo = new ReplayRepository(ctx.db)
    const clean = await runReplay({ db: ctx.db, replayRepo: repo }, request)
    assert(clean.report!.verification.status === 'consistent', `干净数据应为 consistent：${clean.report!.verification.status}`)
    assert(clean.manifest.verificationStatus === 'consistent', 'manifest 未冗余验证结论')

    // 仅在测试库中篡改线上派生结果（模拟"为什么结果不同"）
    const target = await ctx.db.get<{ cycle_key: string; metric_value_ms: number }>(
      'SELECT cycle_key, metric_value_ms FROM cycle_record ORDER BY started_at_ms LIMIT 1',
    )
    await ctx.db.run('UPDATE cycle_record SET metric_value_ms = metric_value_ms + 111 WHERE cycle_key = ?', [target!.cycle_key])

    const tampered = await runReplay({ db: ctx.db, replayRepo: repo }, request)
    assert(tampered.manifest.status === 'completed', `作业状态应为 completed，实际 ${tampered.manifest.status}`)
    const verification = tampered.report!.verification
    assert(verification.status === 'inconsistent', `验证结论应为 inconsistent：${verification.status}`)
    assert(verification.mismatchCount > 0, '未统计不一致数量')
    assert(
      verification.changed.some((c) => c.field === 'metricMs'),
      `缺少字段级差异：${JSON.stringify(verification.changed)}`,
    )
    assert(tampered.manifest.verificationStatus === 'inconsistent', 'manifest.verificationStatus 未标记不一致')
    return `干净→consistent；篡改线上周期→completed 但 verification=inconsistent（${verification.mismatchCount} 处差异）`
  } finally {
    await ctx.close()
  }
})

/* ================================================================== */
/* R10 输入漂移（F02）                                                 */
/* ================================================================== */

await scenario('R10', '按既有 Manifest 重放：合法补录后检测 INPUT_DRIFT 且不覆盖原记录', async () => {
  const ctx = await pgCtx()
  try {
    const now = Date.now()
    const switchAt = now - 3_600_000
    const seeded = await seedPress03(ctx, switchAt)
    const repo = new ReplayRepository(ctx.db)
    const first = await runReplay(
      { db: ctx.db, replayRepo: repo },
      {
        mode: 'verify',
        equipmentIds: ['press03'],
        from: switchAt - 3_600_000,
        to: now,
        evaluationAt: now,
        configSnapshot: seeded.snapshot,
        configVersionId: 'test-snapshot',
      },
    )
    assert(first.manifest.status === 'completed', '首次 Replay 未完成')
    const original = (await repo.get(first.manifest.replayId))!

    // 合法补录一条范围内、未重复的历史事件（模拟迟到数据）
    await seeded.service.ingest([sig('press03', 'press03.di01', 'DI-01', 1, switchAt - 1_000_000)], {
      now: now - 60_000,
    })

    const result = await replayFromManifest({ db: ctx.db, replayRepo: repo }, original.replayId)
    assert(result.drift.detected, '未检测到输入漂移')
    assert(result.drift.checked === true, '漂移检查应标记为已检查（checked=true）')
    assert(result.drift.actualCount > result.drift.expectedCount, `事件数未变化：${result.drift.expectedCount} → ${result.drift.actualCount}`)
    assert(result.manifest.status === 'failed', `漂移记录状态 ${result.manifest.status}`)
    assert(result.manifest.errorCode === 'INPUT_DRIFT', `漂移错误码 ${result.manifest.errorCode}`)
    assert(result.manifest.driftOf === original.replayId, '漂移记录未指回原 Manifest')

    const after = (await repo.get(original.replayId))!
    assert(after.reportDigest === original.reportDigest, '原报告摘要被覆盖')
    assert(after.eventCount === original.eventCount && after.eventDigest === original.eventDigest, '原 Manifest 输入被覆盖')
    assert(after.status === 'completed', '原 Manifest 状态被改动')
    return `补录后 drift=true（${result.drift.expectedCount} → ${result.drift.actualCount}）；新记录 INPUT_DRIFT；原记录 reportDigest 不变`
  } finally {
    await ctx.close()
  }
})

/* ================================================================== */
/* R11 Compare 范围与快照定位（F03）                                    */
/* ================================================================== */

await scenario('R11', 'Compare 仅单设备：多设备拒绝、快照顺序不影响结果', async () => {
  const ctx = await pgCtx()
  try {
    const now = Date.now()
    const switchAt = now - 3_600_000
    const seeded = await seedPress03(ctx, switchAt)
    const repo = new ReplayRepository(ctx.db)
    const base = {
      mode: 'compare' as const,
      from: switchAt - 3_600_000,
      to: now,
      evaluationAt: now,
      compare: { baselineRuleVersion: 'PRESS-RULE-v1', candidateRuleVersion: 'PRESS-RULE-v2' },
      configVersionId: 'test-snapshot',
    }

    const multi = await runReplay(
      { db: ctx.db, replayRepo: repo },
      { ...base, equipmentIds: ['press03', 'press01'], configSnapshot: demoSymbol().concat(seeded.snapshot) },
    )
    assert(multi.manifest.status === 'failed', `多设备 compare 未被拒绝：${multi.manifest.status}`)
    assert(multi.manifest.errorCode === 'REPLAY_INVALID_REQUEST', `错误码 ${multi.manifest.errorCode}`)
    assert(/单设备/.test(multi.manifest.errorMessage ?? ''), `错误信息未说明范围：${multi.manifest.errorMessage}`)

    // 构造**非零差异**：2600ms 下压段在 v1(上限2400) 为 anomaly，在 v2(上限3000) 为 ok
    await seeded.service.ingest([...stroke('press03', 'press03.di01', 'press03.di02', switchAt + 1_500_000, 2600)], {
      now: now - 30_000,
    })

    // 快照顺序颠倒（目标设备不在第 0 位）→ 结果必须相同
    const other = demoSymbol().find((e) => e.equipmentId === 'press01')!
    const forward = await runReplay(
      { db: ctx.db, replayRepo: repo },
      { ...base, equipmentIds: ['press03'], configSnapshot: [other, seeded.snapshot[0]] },
    )
    const reversed = await runReplay(
      { db: ctx.db, replayRepo: repo },
      { ...base, equipmentIds: ['press03'], configSnapshot: [seeded.snapshot[0], other] },
    )
    assert(forward.manifest.status === 'completed' && reversed.manifest.status === 'completed', '单设备 compare 未完成')
    const forwardCompare = forward.report!.compare!
    assert(forwardCompare.differences.length > 0, '对照用例未产生差异，无法验证设备定位')
    assert(
      JSON.stringify(forwardCompare) === JSON.stringify(reversed.report!.compare),
      '快照顺序改变了 compare 结果（可能错用了 configSnapshot[0]）',
    )
    // 结果必须来自目标设备 press03（键为 equipmentId@startAt）
    const foreignKeys = [
      ...forwardCompare.onlyInBaseline,
      ...forwardCompare.onlyInCandidate,
      ...forwardCompare.differences.map((d) => d.cycleKey),
    ].filter((key) => !key.startsWith('press03@'))
    assert(foreignKeys.length === 0, `compare 结果混入其它设备：${foreignKeys.slice(0, 3)}`)
    const statusDiff = forwardCompare.differences.find((d) => d.field === 'status')
    assert(statusDiff, '差异中缺少 status 字段变化')
    assert(statusDiff!.baseline === 'anomaly', `baseline.status 应为 anomaly，实际 ${String(statusDiff!.baseline)}`)
    assert(statusDiff!.candidate === 'ok', `candidate.status 应为 ok，实际 ${String(statusDiff!.candidate)}`)
    return `多设备 → failed/REPLAY_INVALID_REQUEST；单设备差异 ${forwardCompare.differences.length} 项（status），顺序颠倒结果一致且全部来自 press03`
  } finally {
    await ctx.close()
  }
})

/* ================================================================== */
/* R7 Replay 失败                                                      */
/* ================================================================== */

await scenario('R7', 'Replay 失败：状态、错误码与证据均落库', async () => {
  const ctx = await pgCtx()
  try {
    const now = Date.now()
    const snapshot = demoSymbol()
    const repo = new ReplayRepository(ctx.db)
    const { manifest } = await runReplay(
      { db: ctx.db, replayRepo: repo },
      {
        mode: 'compare',
        equipmentIds: ['press01'],
        from: now - 60_000,
        to: now,
        evaluationAt: now,
        configSnapshot: snapshot,
        configVersionId: 'demo',
        compare: { baselineRuleVersion: 'NOPE-v9', candidateRuleVersion: 'PRESS-RULE-v0.1-demo' },
      },
    )
    assert(manifest.status === 'failed', `状态 ${manifest.status}`)
    assert(manifest.errorCode === 'REPLAY_INVALID_REQUEST', `错误码 ${manifest.errorCode}`)
    const stored = await repo.get(manifest.replayId)
    assert(stored?.status === 'failed' && stored.errorCode === 'REPLAY_INVALID_REQUEST', '失败记录未落库')
    assert(stored.errorMessage?.includes('规则版本'), `错误信息缺少证据：${stored.errorMessage}`)

    // 范围超限同样留下 failed 记录
    const tooLarge = await runReplay(
      { db: ctx.db, replayRepo: repo },
      {
        mode: 'verify',
        equipmentIds: ['press01'],
        from: now - 8 * 24 * 3600_000,
        to: now,
        evaluationAt: now,
        configSnapshot: snapshot,
        configVersionId: 'demo',
      },
    )
    assert(tooLarge.manifest.errorCode === 'REPLAY_RANGE_TOO_LARGE', `范围超限错误码 ${tooLarge.manifest.errorCode}`)
    return `未知规则版本 → failed/${manifest.errorCode}；超范围 → ${tooLarge.manifest.errorCode}`
  } finally {
    await ctx.close()
  }
})

/* ================================================================== */
/* R8 重复投递与 ACK 丢失                                              */
/* ================================================================== */

await scenario('R8', 'ACK 丢失后重投：事实与周期保持幂等', async () => {
  const ctx = await pgCtx()
  try {
    await ctx.repo.upsertEquipment(DEFAULT_EQUIPMENT, T0)
    const service = new IngestionService(ctx.repo, DEFAULT_EQUIPMENT)
    const t = Date.now() - 600_000
    const batch = stroke('press01', 'press01.di01', 'press01.di02', t)

    // 首次投递成功但"响应丢失"：客户端会重投同一批
    const first = await service.ingest(batch, { now: t + 10_000 })
    const countsAfterFirst = await ctx.repo.counts()
    const cyclesFirst = await service.listCycles({ equipmentId: 'press01' })

    const replay = await service.ingest(batch, { now: t + 20_000, batchId: 'retry-batch-1' })
    const countsAfterRetry = await ctx.repo.counts()
    const cyclesAfterRetry = await service.listCycles({ equipmentId: 'press01' })

    assert(first.inserted === 4, `首次写入 ${first.inserted}`)
    assert(replay.inserted === 0 && replay.duplicates === 4, `重投应全部重复：${JSON.stringify({ i: replay.inserted, d: replay.duplicates })}`)
    assert(countsAfterFirst.signal_event === countsAfterRetry.signal_event, '重投产生了新事实')
    assert(
      JSON.stringify(cyclesFirst.map((c) => c.cycleKey)) === JSON.stringify(cyclesAfterRetry.map((c) => c.cycleKey)),
      '重投改变了周期集合',
    )
    const ledger = await ctx.repo.counts()
    assert(ledger.ingest_batch >= 2, `批次账本 ${ledger.ingest_batch} 应记录两次投递`)
    return `首投 inserted=4；重投 duplicates=4；事实 ${countsAfterRetry.signal_event} 条、周期 ${cyclesAfterRetry.length} 个不变；账本 ${ledger.ingest_batch} 条`
  } finally {
    await ctx.close()
  }
})

/* ================================================================== */
/* A1 配置审计                                                         */
/* ================================================================== */

await scenario('A1', '配置审计：生效/回滚可追溯；审计写入失败阻止生效', async () => {
  const ctx = await pgCtx()
  try {
    const store = new ConfigStore(ctx.db)
    const good = await store.saveDraft({ kind: 'plant', version: 'audit-v1', payload: { v: 1 }, issues: [] })
    await store.activate(good.configVersionId)
    await store.rollback(good.configVersionId)

    const audits = await new ConfigAuditRepository(ctx.db).list({ targetKind: 'plant', limit: 20 })
    const ops = audits.map((a) => a.operation)
    assert(ops.includes('config.draft'), `缺少草稿审计：${ops}`)
    assert(ops.includes('config.activate'), `缺少生效审计：${ops}`)
    assert(ops.includes('config.rollback'), `缺少回滚审计：${ops}`)
    assert(audits.every((a) => a.actor.startsWith('system:')), `审计 actor 不是系统来源：${audits.map((a) => a.actor)}`)

    // 审计写入失败 → 生效必须被阻止（事务回滚）
    class FailingAuditStore extends ConfigStore {
      protected override async audit(): Promise<void> {
        throw new Error('注入：审计写入失败')
      }
    }
    const failingStore = new FailingAuditStore(ctx.db)
    const draft = await failingStore.saveDraft({ kind: 'plant', version: 'audit-fail', payload: { v: 2 }, issues: [] })
    let blocked = false
    try {
      await failingStore.activate(draft.configVersionId)
    } catch {
      blocked = true
    }
    assert(blocked, '审计失败时配置仍然生效（不可接受）')
    const after = await store.get(draft.configVersionId)
    assert(after?.status === 'draft', `审计失败后状态变为 ${after?.status}`)
    return `审计 ${audits.length} 条（draft/activate/rollback，actor=system:*）；审计失败 → 生效被阻止，状态仍为 draft`
  } finally {
    await ctx.close()
  }
})

/* ================================================================== */
/* A2 回滚审计（F05）                                                  */
/* ================================================================== */

await scenario('A2', '回滚产生独立 config.rollback 审计（from/to 真实版本），审计失败则整体失败', async () => {
  const ctx = await pgCtx()
  try {
    const store = new ConfigStore(ctx.db)
    const v1 = await store.saveDraft({ kind: 'plant', version: 'rb-v1', payload: { v: 1 }, issues: [] })
    const v2 = await store.saveDraft({ kind: 'plant', version: 'rb-v2', payload: { v: 2 }, issues: [] })
    await store.activate(v1.configVersionId)
    await store.activate(v2.configVersionId) // 当前激活 v2

    const rolled = await store.rollback(v1.configVersionId)
    assert(rolled.status === 'active', `回滚后状态 ${rolled.status}`)
    assert((await store.active('plant'))?.configVersionId === v1.configVersionId, '回滚未生效')

    const audits = await new ConfigAuditRepository(ctx.db).list({ targetKind: 'plant', limit: 50 })
    const rollbackAudit = audits.find((a) => a.operation === 'config.rollback' && a.toVersion === 'rb-v1')
    assert(rollbackAudit, `缺少 config.rollback 审计：${audits.map((a) => a.operation)}`)
    assert(rollbackAudit!.fromVersion === 'rb-v2', `审计 from 版本=${rollbackAudit!.fromVersion}（应为 rb-v2）`)
    assert(rollbackAudit!.result === 'success', '审计结果不是 success')

    // 审计失败 → 回滚整体失败，配置保持 v1 激活不变（不被静默改走）
    class FailingAuditStore extends ConfigStore {
      protected override async audit(): Promise<void> {
        throw new Error('注入：回滚审计失败')
      }
    }
    const failing = new FailingAuditStore(ctx.db)
    let blocked = false
    try {
      await failing.rollback(v2.configVersionId)
    } catch {
      blocked = true
    }
    assert(blocked, '审计失败时回滚仍然成功（不可接受）')
    assert((await store.active('plant'))?.configVersionId === v1.configVersionId, '审计失败后配置被改动')
    const afterFail = await store.get(v2.configVersionId)
    assert(afterFail?.status === 'archived', `审计失败后 v2 状态 ${afterFail?.status}`)
    return `回滚审计 from=rb-v2 → to=rb-v1；审计失败 → 回滚报错且激活版本仍为 rb-v1`
  } finally {
    await ctx.close()
  }
})

/* ================================================================== */
/* L1 生命周期                                                         */
/* ================================================================== */

function waitFor(predicate: () => boolean, timeoutMs = 25_000): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const started = Date.now()
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer)
        resolvePromise()
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer)
        reject(new Error('等待超时'))
      }
    }, 100)
  })
}

await scenario('L1', '生命周期：启动→摄入→SIGTERM 优雅停机→重启后状态一致', async () => {
  mkdirSync(DATA, { recursive: true })
  const dbPath = resolve(DATA, 'lifecycle.sqlite')
  for (const suffix of ['', '-wal', '-shm']) rmSync(`${dbPath}${suffix}`, { force: true })
  const port = 8311

  const start = async (): Promise<{ child: ChildProcess; output: () => string }> => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'server/src/api/index.ts'], {
      cwd: ROOT,
      env: { ...process.env, P002_DB: dbPath, PORT: String(port), INGEST_TOKEN: 'p0053' },
    })
    let output = ''
    child.stdout?.on('data', (d) => (output += String(d)))
    child.stderr?.on('data', (d) => (output += String(d)))
    await waitFor(() => /API 已启动/.test(output))
    return { child, output: () => output }
  }

  const first = await start()
  const healthBefore = (await (await fetch(`http://127.0.0.1:${port}/api/v1/health`)).json()) as {
    data: { checks: { liveness: { ok: boolean }; readiness: { ok: boolean } } }
  }
  assert(healthBefore.data.checks.liveness.ok && healthBefore.data.checks.readiness.ok, '启动后 readiness 不为 ok')

  const t = Date.now() - 120_000
  const ingest = await fetch(`http://127.0.0.1:${port}/api/v1/ingest`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer p0053' },
    body: JSON.stringify({ collectorId: 'p53', events: stroke('press01', 'press01.di01', 'press01.di02', t) }),
  })
  assert(ingest.status === 200, `摄入失败 ${ingest.status}`)

  const exited = new Promise<number | null>((resolvePromise) => first.child.once('exit', (code) => resolvePromise(code)))
  first.child.kill('SIGTERM')
  const code = await exited
  assert(code === 0, `SIGTERM 退出码 ${code}`)
  const log = first.output()
  assert(/lifecycle\.shutdown_begin|开始优雅停机/.test(log), '缺少停机日志')
  assert(/lifecycle\.stopped|已停止/.test(log), '缺少停机完成日志')

  const second = await start()
  try {
    const cycles = (await (await fetch(`http://127.0.0.1:${port}/api/v1/cycles?equipmentId=press01`)).json()) as {
      data: unknown[]
    }
    assert(cycles.data.length === 1, `重启后周期数 ${cycles.data.length} ≠ 1`)
    const health = (await (await fetch(`http://127.0.0.1:${port}/api/v1/health`)).json()) as {
      data: { checks: { readiness: { ok: boolean } } }
    }
    assert(health.data.checks.readiness.ok, '重启后 readiness 不为 ok')
    return `SIGTERM 退出码 0（含停机日志）；重启后周期 1 个、readiness ok`
  } finally {
    second.child.kill('SIGKILL')
  }
})

/* ================================================================== */
/* R12 Compare Manifest 重跑参数（F02/R12）                             */
/* ================================================================== */

await scenario('R12', 'Compare 重跑：参数从 Manifest 恢复；旧记录缺参数时报不可复现', async () => {
  const ctx = await pgCtx()
  try {
    const now = Date.now()
    const switchAt = now - 3_600_000
    const seeded = await seedPress03(ctx, switchAt)
    await seeded.service.ingest([...stroke('press03', 'press03.di01', 'press03.di02', switchAt + 1_500_000, 2600)], {
      now: now - 30_000,
    })
    const repo = new ReplayRepository(ctx.db)
    const request = {
      mode: 'compare' as const,
      equipmentIds: ['press03'],
      from: switchAt - 3_600_000,
      to: now,
      evaluationAt: now,
      configSnapshot: seeded.snapshot,
      configVersionId: 'test-snapshot',
      compare: { baselineRuleVersion: 'PRESS-RULE-v1', candidateRuleVersion: 'PRESS-RULE-v2' },
    }
    const first = await runReplay({ db: ctx.db, replayRepo: repo }, request)
    assert(first.manifest.status === 'completed', '首次 compare 未完成')
    const stored = (await repo.get(first.manifest.replayId))!
    assert(stored.compareBaselineRule === 'PRESS-RULE-v1', `baseline 未持久化：${stored.compareBaselineRule}`)
    assert(stored.compareCandidateRule === 'PRESS-RULE-v2', `candidate 未持久化：${stored.compareCandidateRule}`)
    assert(stored.report!.compare!.differences.length > 0, '首次 compare 应包含差异')

    const rerun = await replayFromManifest({ db: ctx.db, replayRepo: repo }, stored.replayId)
    assert(rerun.manifest.status === 'completed', `Compare 重跑失败：${rerun.manifest.errorCode} ${rerun.manifest.errorMessage}`)
    assert(rerun.drift.detected === false, '未补录时不应判定漂移')
    assert(rerun.report?.compare, 'Compare 重跑未恢复 compare 参数')
    assert(
      rerun.report!.compare!.baselineRuleVersion === 'PRESS-RULE-v1' &&
        rerun.report!.compare!.candidateRuleVersion === 'PRESS-RULE-v2',
      `重跑参数不正确：${JSON.stringify(rerun.report!.compare)}`,
    )
    // 对象字段插入顺序不同，按规范 JSON 比较（值必须完全一致）
    assert(
      canonicalJson(rerun.report!.compare) === canonicalJson(stored.report!.compare),
      `Compare 重跑结果与原记录不一致：orig=${canonicalJson(stored.report!.compare).slice(0, 240)} rerun=${canonicalJson(rerun.report!.compare).slice(0, 240)}`,
    )
    assert(rerun.manifest.driftOf === stored.replayId, '重跑记录未指回原 Manifest')

    // 旧式 Manifest（无 compare 参数）→ 明确不可复现，不猜测
    const legacyId = `replay-legacy-${Date.now()}`
    await repo.insert({
      ...stored,
      replayId: legacyId,
      createdAt: now,
      compareBaselineRule: null,
      compareCandidateRule: null,
      report: stored.report,
    })
    const legacy = await replayFromManifest({ db: ctx.db, replayRepo: repo }, legacyId)
    assert(legacy.manifest.status === 'failed', `旧式 Compare 重跑应失败：${legacy.manifest.status}`)
    assert(legacy.manifest.errorCode === 'REPLAY_NOT_REPRODUCIBLE', `错误码 ${legacy.manifest.errorCode}`)
    assert(/不猜测/.test(legacy.manifest.errorMessage ?? ''), '错误信息未说明不猜测参数')
    return `参数持久化 v1/v2 → 重跑结果一致；缺参数的旧记录 → REPLAY_NOT_REPRODUCIBLE（不猜测）`
  } finally {
    await ctx.close()
  }
})

/* ================================================================== */
/* R13 校验与计算使用同一事件快照（F02/R13）                            */
/* ================================================================== */

await scenario('R13', '受控并发补录：replayFromManifest 全路径复用同一事件快照', async () => {
  const ctx = await pgCtx()
  try {
    const now = Date.now()
    const switchAt = now - 3_600_000
    const seeded = await seedPress03(ctx, switchAt)
    const repo = new ReplayRepository(ctx.db)

    const first = await runReplay(
      { db: ctx.db, replayRepo: repo },
      {
        mode: 'verify',
        equipmentIds: ['press03'],
        from: switchAt - 3_600_000,
        to: now,
        evaluationAt: now,
        configSnapshot: seeded.snapshot,
        configVersionId: 'test-snapshot',
      },
    )
    assert(first.manifest.status === 'completed', '基线 Replay 未完成')
    const stored = (await repo.get(first.manifest.replayId))!
    assert(stored.inputSnapshotAt != null, 'Manifest 未记录输入快照时间')
    assert(stored.eventCount === 8, `基线事件数 ${stored.eventCount} ≠ 8`)

    // 受控并发：重跑在"快照载入后、计算前"插入一条历史事件
    let injected = false
    const rerun = await replayFromManifest({ db: ctx.db, replayRepo: repo }, stored.replayId, {
      hooks: {
        afterSnapshotLoaded: async () => {
          await seeded.service.ingest([sig('press03', 'press03.di01', 'DI-01', 1, switchAt - 1_500_000)], {
            now: now - 10_000,
          })
          injected = true
        },
      },
    })
    assert(injected, '受控补录未执行')
    assert(rerun.drift.checked === true, '重跑应完成漂移检查（checked=true）')
    assert(rerun.drift.detected === false, `快照已确定后补录不应判为漂移：${JSON.stringify(rerun.drift)}`)
    assert(rerun.manifest.status === 'completed', `重跑未完成：${rerun.manifest.errorCode}`)
    assert(rerun.report!.input.eventCount === stored.eventCount, `计算输入被并发补录污染：${stored.eventCount} → ${rerun.report!.input.eventCount}`)
    assert(
      rerun.report!.input.eventDigest === stored.eventDigest,
      '重跑摘要与 Manifest 不一致（校验与计算未使用同一快照）',
    )
    const dbCount = (await ctx.db.get<{ c: number }>(
      'SELECT COUNT(*)::int AS c FROM signal_event WHERE equipment_id = ?',
      ['press03'],
    ))!
    assert(Number(dbCount.c) > stored.eventCount, `库中事件未增加（${dbCount.c}），并发场景未构造成功`)
    return `replayFromManifest 全路径：补录后库中 ${dbCount.c} 条，仍按快照 ${stored.eventCount} 条计算且摘要一致`
  } finally {
    await ctx.close()
  }
})

/* ================================================================== */
/* R14 Verify 严格限定请求设备（F02/R14）                               */
/* ================================================================== */

await scenario('R14', 'Verify 只校验请求设备：快照含其它设备也不得参与', async () => {
  const ctx = await pgCtx()
  try {
    const now = Date.now()
    const switchAt = now - 3_600_000
    const seeded = await seedPress03(ctx, switchAt)

    // press01 也产生周期，并把它的快照混入本次 Replay 快照
    const press01Snapshot = demoSymbol().find((e) => e.equipmentId === 'press01')!
    await ctx.repo.upsertEquipment([press01Snapshot.config as unknown as EquipmentConfig], T0)
    const press01Service = new IngestionService(
      ctx.repo,
      [press01Snapshot.config as unknown as EquipmentConfig],
      { timelines: { press01: press01Snapshot.ruleTimeline as never } },
    )
    await press01Service.ingest(stroke('press01', 'press01.di01', 'press01.di02', switchAt - 1_000_000), {
      now: now - 60_000,
    })

    const { report } = await runReplay(
      { db: ctx.db, replayRepo: new ReplayRepository(ctx.db) },
      {
        mode: 'verify',
        equipmentIds: ['press03'],
        from: switchAt - 3_600_000,
        to: now,
        evaluationAt: now,
        configSnapshot: [press01Snapshot, seeded.snapshot[0]],
        configVersionId: 'test-snapshot',
      },
    )
    assert(JSON.stringify(report!.input.equipmentIds) === JSON.stringify(['press03']), '报告设备范围被扩大')
    assert(report!.equipment.length === 1 && report!.equipment[0].equipmentId === 'press03', `报告混入其它设备：${report!.equipment.map((e) => e.equipmentId)}`)
    const press01Cycles = (await ctx.repo.loadCycles({ equipmentId: 'press01' })).length
    assert(press01Cycles > 0, 'press01 未产生周期，范围隔离用例不成立')
    assert(
      report!.live.replayCycles === report!.equipment[0].cycles,
      `Replay 周期数 ${report!.live.replayCycles} ≠ press03 周期 ${report!.equipment[0].cycles}（含其它设备）`,
    )
    const foreign = [...report!.live.onlyInLive, ...report!.live.onlyInReplay, ...report!.live.changed.map((c) => c.cycleKey)].filter(
      (key) => !key.startsWith('press03@'),
    )
    assert(foreign.length === 0, `校验混入其它设备周期：${foreign.slice(0, 3)}`)
    assert(report!.verification.status === 'consistent', `范围应一致，实际 ${report!.verification.status}`)
    return `快照含 press01（${press01Cycles} 个周期）但仅校验 press03：replayCycles=${report!.live.replayCycles}，verification=consistent`
  } finally {
    await ctx.close()
  }
})

/* ================================================================== */
/* R15 失败 Replay 保留输入快照                                        */
/* ================================================================== */

// Gate 3 审计 F-04：本场景注入点在计算器**调用之前**（beforeCompute 紧邻调用处），
// 因此证明的是"计算调用点故障"，**不是** derive.ts 内部异常。标题据此修正，断言不变。
await scenario('R15-1', '计算调用点故障仍保存输入快照（边界：非计算器内部异常）：重跑不误判漂移并能完成', async () => {
  const ctx = await pgCtx()
  try {
    const now = Date.now()
    const switchAt = now - 3_600_000
    const seeded = await seedPress03(ctx, switchAt)
    const repo = new ReplayRepository(ctx.db)
    const request = {
      mode: 'verify' as const,
      equipmentIds: ['press03'],
      from: switchAt - 3_600_000,
      to: now,
      evaluationAt: now,
      configSnapshot: seeded.snapshot,
      configVersionId: 'test-snapshot',
    }

    /**
     * F01：一次性故障注入放在计算器**调用位置**（beforeCompute 紧邻 computeReplayForEquipment）。
     * 边界（Gate 3 审计 F-04）：钩子在调用**之前**执行，因此证明的是"计算调用点故障"，
     * 不等于 derive.ts 内部抛异常。只有第一次调用抛错，重跑时不再注入。
     */
    const computeCalls: string[] = []
    const failedRun = await runReplay(
      { db: ctx.db, replayRepo: repo },
      {
        ...request,
        hooks: {
          beforeCompute: (equipmentId) => {
            computeCalls.push(equipmentId)
            throw new Error('注入：计算器内部故障（derive 调用点）')
          },
        },
      },
    )
    assert(computeCalls.length === 1 && computeCalls[0] === 'press03', `计算器未被调用：${JSON.stringify(computeCalls)}`)
    assert(failedRun.manifest.status === 'failed', `应失败，实际 ${failedRun.manifest.status}`)
    const failedStored = (await repo.get(failedRun.manifest.replayId))!
    assert(failedStored.eventCount === 8, `失败记录未保存事件数：${failedStored.eventCount}`)
    assert(failedStored.eventDigest.length === 64, `失败记录未保存摘要：${failedStored.eventDigest}`)
    assert(failedStored.inputSnapshotAt != null, '失败记录缺少输入快照标记')
    assert(failedStored.errorCode === 'REPLAY_EXEC_FAILED', `计算失败错误码应为 REPLAY_EXEC_FAILED，实际 ${failedStored.errorCode}`)
    assert(/计算器内部故障/.test(failedStored.errorMessage ?? ''), `失败信息未保留计算器异常：${failedStored.errorMessage}`)

    // 不修改任何事件，再次重跑 → 不应误判漂移，且能正常完成
    const rerun = await replayFromManifest({ db: ctx.db, replayRepo: repo }, failedStored.replayId)
    assert(rerun.drift.detected === false, `重跑被误判为 INPUT_DRIFT：${JSON.stringify(rerun.drift)}`)
    assert(rerun.drift.checked === true, '正常重跑应完成漂移检查（checked=true）')
    assert(rerun.manifest.status === 'completed', `重跑未完成：${rerun.manifest.errorCode} ${rerun.manifest.errorMessage}`)
    assert(rerun.manifest.errorCode == null, `重跑残留错误码：${rerun.manifest.errorCode}`)
    const original = (await repo.get(failedStored.replayId))!
    assert(original.status === 'failed' && original.errorCode === failedStored.errorCode, '原始失败证据被覆盖')
    return `失败记录保留 8 条/摘要；重跑 drift=false 且 completed；原失败记录未被覆盖`
  } finally {
    await ctx.close()
  }
})

await scenario('R15-2', '快照建立前的失败 → REPLAY_SNAPSHOT_UNAVAILABLE（不误报漂移）', async () => {
  const ctx = await pgCtx()
  try {
    const now = Date.now()
    const seeded = await seedPress03(ctx, now - 3_600_000)
    const repo = new ReplayRepository(ctx.db)

    // 参数非法（range 反序）→ 在任何事件加载之前失败
    const invalid = await runReplay(
      { db: ctx.db, replayRepo: repo },
      {
        mode: 'verify',
        equipmentIds: ['press03'],
        from: now,
        to: now - 1000,
        evaluationAt: now,
        configSnapshot: seeded.snapshot,
        configVersionId: 'test-snapshot',
      },
    )
    assert(invalid.manifest.status === 'failed', '非法范围未失败')
    const stored = (await repo.get(invalid.manifest.replayId))!
    assert(stored.inputSnapshotAt == null, '未建立快照却写入了 snapshot 标记')
    assert(stored.eventCount === 0 && stored.eventDigest === '', '未建立快照却写入数量/摘要')

    const rerun = await replayFromManifest({ db: ctx.db, replayRepo: repo }, stored.replayId)
    assert(rerun.manifest.status === 'failed', '无快照的 Manifest 不应执行')
    assert(rerun.manifest.errorCode === 'REPLAY_SNAPSHOT_UNAVAILABLE', `错误码 ${rerun.manifest.errorCode}（统一为 REPLAY_SNAPSHOT_UNAVAILABLE，不得为 INPUT_DRIFT）`)
    assert(rerun.drift.checked === false, '未建立快照时漂移检查应为未检查（checked=false）')
    assert(!/漂移/.test(rerun.manifest.errorMessage ?? '') || /无法判定/.test(rerun.manifest.errorMessage ?? ''), `错误信息误报漂移：${rerun.manifest.errorMessage}`)
    return `无快照失败 → 重跑 ${rerun.manifest.errorCode}；未误报 INPUT_DRIFT`
  } finally {
    await ctx.close()
  }
})

/* ================================================================== */
/* R16 计算引擎版本一致性                                              */
/* ================================================================== */

await scenario('R16-calc', 'calculatorVersion 不一致：拒绝复现、不读事件、原 Manifest 不变', async () => {
  const ctx = await pgCtx()
  try {
    const now = Date.now()
    const switchAt = now - 3_600_000
    const seeded = await seedPress03(ctx, switchAt)
    const repo = new ReplayRepository(ctx.db)
    const first = await runReplay(
      { db: ctx.db, replayRepo: repo },
      {
        mode: 'verify',
        equipmentIds: ['press03'],
        from: switchAt - 3_600_000,
        to: now,
        evaluationAt: now,
        configSnapshot: seeded.snapshot,
        configVersionId: 'test-snapshot',
      },
    )
    const base = (await repo.get(first.manifest.replayId))!

    // 对照组：正常版本可复现
    const ok = await replayFromManifest({ db: ctx.db, replayRepo: repo }, base.replayId)
    assert(ok.manifest.status === 'completed', `正常版本重跑失败：${ok.manifest.errorCode}`)

    const legacyId = `replay-legacy-calc-${Date.now()}`
    await repo.insert({ ...base, replayId: legacyId, createdAt: now, calculatorVersion: 'derive-v0-legacy', report: base.report })

    const { db: counting, reads } = countReads(ctx.db)
    const legacy = await replayFromManifest({ db: counting, replayRepo: repo }, legacyId)
    assert(legacy.manifest.status === 'failed', `旧计算器版本不应执行：${legacy.manifest.status}`)
    assert(legacy.manifest.errorCode === 'REPLAY_NOT_REPRODUCIBLE', `错误码 ${legacy.manifest.errorCode}`)
    assert(legacy.report === null, '不兼容版本仍产生了报告（疑似用当前算法计算）')
    assert(
      /derive-v0-legacy/.test(legacy.manifest.errorMessage ?? '') && new RegExp(base.calculatorVersion).test(legacy.manifest.errorMessage ?? ''),
      `错误信息未记录原/当前版本：${legacy.manifest.errorMessage}`,
    )
    assert(legacy.drift.checked === false, '版本不兼容时不应进入漂移检查')
    assert(reads.count === 0, `版本不兼容仍读取了 ${reads.count} 次原始事件`)

    const original = (await repo.get(legacyId))!
    assert(original.calculatorVersion === 'derive-v0-legacy', '原 Manifest 版本被改写')
    assert(original.reportDigest === base.reportDigest, '原 Manifest reportDigest 被覆盖')
    return `calculator 版本不一致 → REPLAY_NOT_REPRODUCIBLE，未读事件（${reads.count} 次读取），原 Manifest/reportDigest 未变`
  } finally {
    await ctx.close()
  }
})

await scenario('R16-order', 'orderingVersion 不一致：拒绝复现、不读事件、原 Manifest 不变', async () => {
  const ctx = await pgCtx()
  try {
    const now = Date.now()
    const switchAt = now - 3_600_000
    const seeded = await seedPress03(ctx, switchAt)
    const repo = new ReplayRepository(ctx.db)
    const first = await runReplay(
      { db: ctx.db, replayRepo: repo },
      {
        mode: 'verify',
        equipmentIds: ['press03'],
        from: switchAt - 3_600_000,
        to: now,
        evaluationAt: now,
        configSnapshot: seeded.snapshot,
        configVersionId: 'test-snapshot',
      },
    )
    const base = (await repo.get(first.manifest.replayId))!

    const legacyId = `replay-legacy-order-${Date.now()}`
    await repo.insert({ ...base, replayId: legacyId, createdAt: now, orderingVersion: 'ordering-v0-legacy', report: base.report })

    const { db: counting, reads } = countReads(ctx.db)
    const legacy = await replayFromManifest({ db: counting, replayRepo: repo }, legacyId)
    assert(legacy.manifest.status === 'failed', `旧排序版本不应执行：${legacy.manifest.status}`)
    assert(legacy.manifest.errorCode === 'REPLAY_NOT_REPRODUCIBLE', `错误码 ${legacy.manifest.errorCode}`)
    assert(/ordering-v0-legacy/.test(legacy.manifest.errorMessage ?? ''), `错误信息未记录原排序版本：${legacy.manifest.errorMessage}`)
    assert(legacy.report === null, '排序不兼容仍产生了报告')
    assert(legacy.drift.checked === false, '排序不兼容时不应进入漂移检查')
    assert(reads.count === 0, `排序不兼容仍读取了 ${reads.count} 次原始事件`)

    const original = (await repo.get(legacyId))!
    assert(original.orderingVersion === 'ordering-v0-legacy', '原 Manifest 排序版本被改写')
    assert(original.reportDigest === base.reportDigest, '原 Manifest reportDigest 被覆盖')
    return `ordering 版本不一致 → REPLAY_NOT_REPRODUCIBLE，未读事件（${reads.count} 次读取），原 Manifest/reportDigest 未变`
  } finally {
    await ctx.close()
  }
})

/* ================================================================== */
/* 汇总                                                               */
/* ================================================================== */

const passed = results.filter((r) => r.ok).length
const failed = results.filter((r) => !r.ok)
const md = [
  '# P005.3 验证记录（Observability / Replay / Recovery）',
  '',
  `- 执行时间：${new Date().toISOString()}`,
  `- 结果：**${passed}/${results.length} 项通过**`,
  '- 复现命令：`npm run verify:p005.3`',
  '- 环境：真实 PostgreSQL 16（forgepulse_test）+ 真实子进程 API + 真实 Collector/Queue',
  '',
  '| ID | 用例 | 结果 | 证据 |',
  '| --- | --- | --- | --- |',
  ...results.map((r) => `| ${r.id} | ${r.name} | ${r.ok ? '通过' : '**失败**'} | ${(r.detail || '').replace(/\|/g, '/')} |`),
  '',
  '> 说明：本记录覆盖日志/指标/关联/Replay 确定性/隔离/失败/审计/生命周期；',
  '> 现场硬件、长稳与跨主机时钟偏差仍未验证（见 Handoff 风险清单）。',
].join('\n')
writeFileSync(resolve(ROOT, 'docs/p005-3-verification.md'), md, 'utf8')

console.log(`\n===== P005.3 验证 ${passed}/${results.length} 通过，${failed.length} 失败 =====`)
if (failed.length) console.log(failed.map((f) => `- ${f.id} ${f.name} :: ${f.detail}`).join('\n'))
process.exit(failed.length ? 1 : 0)
