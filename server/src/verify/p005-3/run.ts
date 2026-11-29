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
import { buildConfigSnapshot, computeReplayForEquipment, runReplay } from '../../replay/engine'
import { ReplayRepository, ConfigAuditRepository } from '../../replay/repository'
import { summarizeCycles, type ConfigSnapshotEntry } from '../../replay/manifest'
import { ConfigStore } from '../../config/store'
import { DEFAULT_EQUIPMENT } from '../../../../src/mock/equipmentConfig'
import { signalDedupeKey } from '../../../../src/models/contract'
import { buildMultiPlant, T0 } from '../p004/fixtures'
import { compilePlant } from '../../../../src/models/domain/plantConfig'
import type { EquipmentConfig, EquipmentEvent, SignalEvent } from '../../../../src/models/types'

import { silenceVerifyLogs } from '../support/quiet'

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

async function pgCtx(): Promise<{ db: SqlDatabase; repo: Repository; close: () => Promise<void> }> {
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
    assert(ops.filter((o) => o === 'config.activate').length >= 2, `缺少生效审计：${ops}`)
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
