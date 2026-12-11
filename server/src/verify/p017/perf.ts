#!/usr/bin/env tsx
/**
 * P017 性能对照：历史规模 1 万 / 10 万 / 100 万事件下，**同一新增批次**的处理成本。
 *
 * 目的：证明正常采集的增量派生成本**不随历史总量近似线性增长**。
 *
 * 做法：在隔离副本库里为 press01 合成三种历史规模（真实设备配置 + 真实点位/规则），
 * 每个规模：
 *   1. 建立检查点（受控全量，仅一次）；
 *   2. 连续投递相同数量的新事件（真实配置的事件形状），每批测量：
 *      - 事实持久化 + 任务登记耗时
 *      - 增量派生耗时（执行器 tick）
 *      - 读取事件行数（checked = 上下文 + 新事件）
 *      - 周期/阶段实际写入行数（pg_stat_user_tables.n_tup_upd/ins 差值）
 *      - PostgreSQL 锁等待（pg_stat_activity wait_event_type='Lock' 采样）
 *   3. 记录基线全量重算耗时（对照）。
 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { randomBytes } from 'node:crypto'
import { openDatabase } from '../../db/database'
import { Repository, insertMany } from '../../db/repository'
import { compilePlant } from '../../../../src/models/domain/plantConfig'
import type { EquipmentConfig, EquipmentEvent } from '../../../../src/models/types'
import type { RuleTimelineSegment } from '../../domain/engine'
import { computeWithRuleTimeline } from '../../domain/engine'
import { IngestionService } from '../../ingest/service'
import { DerivationWorker } from '../../derivation/worker'
import { loadCheckpoint } from '../../derivation/store'
import { snapshot, resetMetrics } from '../../observability/metrics'
import { silenceVerifyLogs } from '../support/quiet'

silenceVerifyLogs()
const ROOT = resolve(import.meta.dirname, '../../../..')

/**
 * 资源隔离预检（强制）：
 * 压力测试会灌入 100 万级事件并大量 pg_dump/COPY，若与**正在正常采集**的栈共用同一台机器/同一个 PostgreSQL
 * 实例，会把 ingest 拖慢到让 Collector 队列溢出（2026-12-11 已发生过 5,409 条丢弃）。
 * 因此：
 *  - 检测到本机有运行中的 API（`FP_API_PORT`，默认 8104）→ 默认拒绝执行；
 *  - 确需在同一台机器上跑，必须显式设置 `P017_ALLOW_SHARED_HOST=1`（并且建议先停 Collector，仅保留 API）；
 *  - 推荐做法：在与采集环境资源隔离的数据库实例/机器上执行（见 `docs/product/operations-manual.md` §7.17）。
 */
async function assertResourceIsolation(): Promise<void> {
  if (process.env.P017_ALLOW_SHARED_HOST === '1') {
    console.warn('[perf] 已显式允许与采集环境共用主机（P017_ALLOW_SHARED_HOST=1）——可能拖慢 ingest')
    return
  }
  const port = Number(process.env.FP_API_PORT ?? 8104)
  let live = false
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 1500)
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/health`, { signal: controller.signal })
    clearTimeout(timer)
    live = res.ok
  } catch {
    live = false
  }
  if (live) {
    console.error(
      `[perf] 检测到本机正在运行的采集环境（:${port} 健康）：压力测试必须与之资源隔离。\n` +
        '  - 推荐：在独立的 PostgreSQL 实例/机器上运行本脚本；或\n' +
        '  - 只保留 API、先停 Collector（npm run stop -- collector），或\n' +
        '  - 明确接受风险时设置 P017_ALLOW_SHARED_HOST=1',
    )
    process.exit(2)
  }
}

await assertResourceIsolation()
const NONCE = randomBytes(3).toString('hex')
const TARGET = `forgepulse_p017_perf_${NONCE}`
const CONTAINER = process.env.FORGEPULSE_PG_CONTAINER ?? 'postgres'
const PG_USER = process.env.FORGEPULSE_PG_USER ?? 'postgres'
const PG_PASSWORD = process.env.PGPASSWORD ?? 'postgres'
const FP_PASSWORD = process.env.FORGEPULSE_PG_PASSWORD ?? 'f3e882b2320e3f2baef5a200'
const psql = (db: string, statement: string) =>
  execFileSync(
    'docker',
    ['exec', '-e', `PGPASSWORD=${PG_PASSWORD}`, CONTAINER, 'psql', '-U', PG_USER, '-d', db, '-t', '-A', '-v', 'ON_ERROR_STOP=1', '-c', statement],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  ).trim()

psql('postgres', `CREATE DATABASE ${TARGET} OWNER forgepulse`)
const dsn = `postgres://forgepulse:${FP_PASSWORD}@127.0.0.1:5433/${TARGET}`
const db = await openDatabase(dsn, { migrate: true })
const repo = new Repository(db)

const plant = JSON.parse(readFileSync(resolve(ROOT, 'server/config/plant.poc.json'), 'utf8'))
const compiled = compilePlant(plant as never, { at: Date.now() }) as unknown as {
  equipment: { config: EquipmentConfig; ruleTimeline: RuleTimelineSegment[] }[]
}
const config = compiled.equipment.find((entry) => entry.config.id === 'press01')!.config
const timeline = compiled.equipment.find((entry) => entry.config.id === 'press01')!.ruleTimeline

// 设备与点位必须存在（外键）
await db.run(
  `INSERT INTO equipment (equipment_id, kind, name, code, line, status, rule_version, modbus_host, modbus_port,
      modbus_unit_id, poll_interval_ms, created_at_ms, updated_at_ms)
   VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`,
  [
    config.id,
    config.kind,
    config.name,
    config.code,
    config.line ?? '',
    'ACTIVE',
    config.rule.version,
    config.modbus?.host ?? '127.0.0.1',
    config.modbus?.port ?? 1502,
    config.modbus?.unitId ?? 1,
    config.modbus?.pollIntervalMs ?? 1000,
    Date.now(),
    Date.now(),
  ],
)
// 规则版本必须存在（cycle_record/process_phase 对 rule_definition 有外键）
await db.run(
  `INSERT INTO rule_definition (rule_version, equipment_kind, definition, verified, created_at_ms)
   VALUES (?,?,?::jsonb,?,?) ON CONFLICT DO NOTHING`,
  [config.rule.version, config.kind, JSON.stringify(config.rule), false, Date.now()],
)
for (const point of config.points) {
  await db.run(
    `INSERT INTO signal_point (point_id, equipment_id, channel, name, sensor_name, register_type, address,
        active_level, trigger_edge, role, created_at_ms, updated_at_ms)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`,
    [
      point.id,
      config.id,
      point.channel ?? point.id,
      point.name ?? point.id,
      point.sensorName ?? point.id,
      point.registerType ?? 'discrete-input',
      point.address ?? 0,
      point.activeLevel ?? 1,
      point.triggerEdge ?? 'rising',
      point.role ?? 'sensor',
      Date.now(),
      Date.now(),
    ],
  )
}

const series = Array.from({ length: 2 }, (_, index) => config.points[index] ?? config.points[0])
function syntheticEvent(index: number, t: number): EquipmentEvent {
  const point = series[index % series.length]
  const level = (Math.floor(index / 3) % 2) as 0 | 1
  return {
    id: `perf-${index}`,
    dedupeKey: `${config.id}|${point.id}|${level}|${t}`,
    schemaVersion: 1,
    equipmentId: config.id,
    ts: t,
    observedAt: t,
    receivedAt: t + 1,
    source: 'live',
    quality: 'good',
    collectorId: 'perf',
    kind: 'signal',
    pointId: String(point.id),
    channel: String(point.channel ?? point.id),
    level,
    edge: level === 1 ? 'rising' : 'falling',
    origin: 'transition',
  } as EquipmentEvent
}

const service = new IngestionService(repo, [config], { defaultCollectorId: 'perf', timelines: { [config.id]: timeline } } as never)
const worker = new DerivationWorker(db, {
  getEquipment: () => ({ configs: [config], timelines: { [config.id]: timeline } }),
  intervalMs: 10,
  batchSize: 1,
})

const tableStats = async () =>
  (
    await db.all<{ relname: string; n_tup_ins: number; n_tup_upd: number }>(
      `SELECT relname, n_tup_ins, n_tup_upd FROM pg_stat_user_tables
        WHERE relname IN ('cycle_record','process_phase','signal_event','stat_bucket')`,
    )
  ).reduce<Record<string, { ins: number; upd: number }>>((acc, row) => {
    acc[String(row.relname)] = { ins: Number(row.n_tup_ins), upd: Number(row.n_tup_upd) }
    return acc
  }, {})

const lockWaiters = async () =>
  Number(
    (
      await db.get<{ c: number }>(
        `SELECT COUNT(*)::int AS c FROM pg_stat_activity WHERE datname = ? AND wait_event_type = 'Lock'`,
        [TARGET],
      )
    )?.c ?? 0,
  )

interface Result {
  scale: number
  baselineFullMs: number
  ingestMs: number
  deriveMs: number
  eventsRead: number
  cyclesWritten: number
  phasesWritten: number
  bucketsWritten: number
  lockWaiters: number
  totalMs: number
}

const results: Result[] = []
const SCALES = (process.env.P017_PERF_SCALES ?? '10000,100000,1000000')
  .split(',')
  .map((value) => Number(value.trim()))
  .filter((value) => Number.isFinite(value) && value > 0)
const NEW_BATCH = 200
let eventIndex = 0
// 历史时间轴对齐到"现在"：每个规模的历史在 `Date.now() - scale*1s` 处开始，最后一条接近当前时刻。
// 这样执行器使用的 `now` 与事件时间同量级（生产形态），统计桶区间不会被时钟偏移放大。
const startTs = (scale: number) => Date.now() - scale * 1000

for (const scale of SCALES) {
  // 1) 灌入历史到该规模（批量插入，测速时已静止）
  const toInsert = scale - eventIndex
  const base = startTs(scale)
  if (toInsert > 0) {
    const rows: EquipmentEvent[] = []
    for (let i = 0; i < toInsert; i += 1) {
      rows.push(syntheticEvent(eventIndex + i, base + (eventIndex + i) * 1000))
    }
    eventIndex += toInsert
    // 直插（历史回填不测 ingest 路径）；5000 行/批的多行 INSERT，避免逐条存在性检查
    for (let i = 0; i < rows.length; i += 5000) {
      const chunk = rows.slice(i, i + 5000)
      await insertMany(
        db,
        `INSERT INTO signal_event (event_id, dedupe_key, schema_version, equipment_id, point_id, channel,
            level, edge, observed_at_ms, received_at_ms, sequence, quality, collector_id, event_origin)`,
        'ON CONFLICT (dedupe_key) DO NOTHING',
        chunk.map((event) => [
          event.id,
          event.dedupeKey,
          event.schemaVersion ?? 1,
          event.equipmentId,
          String((event as { pointId?: string }).pointId ?? ''),
          String((event as { channel?: string }).channel ?? ''),
          Number((event as { level?: number }).level ?? 0),
          String((event as { edge?: string }).edge ?? 'rising'),
          Number(event.observedAt ?? event.ts),
          Number(event.receivedAt ?? event.observedAt),
          event.sequence ?? 0,
          String(event.quality ?? 'good'),
          String(event.collectorId ?? 'perf'),
          String((event as { origin?: string }).origin ?? 'transition'),
        ]),
      )
    }
  }
  const now = Date.now()

  // 2) 受控建立检查点（一次性全量），并记录全量耗时作为对照
  await db.run('DELETE FROM derivation_task WHERE equipment_id = ?', [config.id])
  const fullStart = Date.now()
  const events = await repo.loadEvents({ equipmentId: config.id })
  computeWithRuleTimeline(config, events, now, timeline)
  const baselineFullMs = Date.now() - fullStart
  await db.run('DELETE FROM derivation_checkpoint WHERE equipment_id = ?', [config.id])
  await db.run(
    `INSERT INTO derivation_task (equipment_id, dirty_from_observed_at_ms, dirty_from_event_id, reason, attempts,
       next_attempt_at_ms, last_error, full_recompute, created_at_ms, updated_at_ms)
     VALUES (?,0,'', 'init',0,?,NULL,TRUE,?,?)`,
    [config.id, Date.now(), Date.now(), Date.now()],
  )
  await worker.tick()

  // 2b) 先把"历史桶待办"一次性排空（生产里只发生在首次建立检查点/大范围历史修正），
  //     这样后面测的是**稳态**新增批次的成本
  const backlogStart = Date.now()
  let backlogRounds = 0
  for (let i = 0; i < 40; i += 1) {
    const checkpointBefore = await loadCheckpoint(db, config.id)
    if (checkpointBefore?.bucketBacklogFromMs == null) break
    await worker.drainBucketBacklog(config.id, Date.now())
    backlogRounds += 1
  }
  const backlogMs = Date.now() - backlogStart

  // 3) 相同规模的新增批次：测量 ingest + 增量派生
  const statsBefore = await tableStats()
  const ingestStart = Date.now()
  const batch: EquipmentEvent[] = []
  const batchBase = Date.now()
  for (let i = 0; i < NEW_BATCH; i += 1) {
    batch.push(syntheticEvent(10_000_000 + scale + i, batchBase + i))
  }
  const ingestResult = await service.ingest(batch)
  const ingestMs = Date.now() - ingestStart
  resetMetrics()
  const deriveStart = Date.now()
  await worker.tick()
  const deriveMs = Date.now() - deriveStart
  const statsAfter = await tableStats()
  const checkpoint = await loadCheckpoint(db, config.id)
  const leftoverTasks = await db.all<Record<string, unknown>>(
    'SELECT equipment_id, reason, attempts, last_error FROM derivation_task',
  )
  const metrics = snapshot()
  if (leftoverTasks.length > 0) console.log('[perf-task] 未完成任务：', JSON.stringify(leftoverTasks))
  const metric = (name: string) => {
    const entry = metrics.histograms.find((item) => item.name === name)
    return entry ? Math.round(entry.sumMs) : null
  }
  console.log(
    `[perf-detail] 规模 ${scale}: load=${metric('forgepulse_derivation_load_ms')}ms compute=${metric('forgepulse_derivation_compute_ms')}ms write=${metric('forgepulse_derivation_write_ms')}ms bucket=${metric('forgepulse_derivation_bucket_ms')}ms buckets=${metric('forgepulse_derivation_buckets_computed')} backlogDrain=${metric('forgepulse_derivation_backlog_drain_ms')}ms ` +
      `counters=${JSON.stringify(metrics.counters.map((c) => `${c.name}=${c.value}`).filter((label) => label.includes('derivation')).slice(0, 8))}`,
  )

  results.push({
    scale,
    baselineFullMs,
    ingestMs,
    deriveMs,
    eventsRead: (checkpoint?.contextEvents.length ?? 0) + ingestResult.inserted,
    cyclesWritten:
      (statsAfter.cycle_record?.ins ?? 0) - (statsBefore.cycle_record?.ins ?? 0) +
      ((statsAfter.cycle_record?.upd ?? 0) - (statsBefore.cycle_record?.upd ?? 0)),
    phasesWritten:
      (statsAfter.process_phase?.ins ?? 0) - (statsBefore.process_phase?.ins ?? 0) +
      ((statsAfter.process_phase?.upd ?? 0) - (statsBefore.process_phase?.upd ?? 0)),
    bucketsWritten: (statsAfter.stat_bucket?.ins ?? 0) - (statsBefore.stat_bucket?.ins ?? 0),
    lockWaiters: await lockWaiters(),
    totalMs: ingestMs + deriveMs,
  })
  console.log(
    `[perf] 规模 ${scale.toLocaleString()} 事件 → 历史桶待办 ${backlogRounds} 轮 / ${backlogMs}ms；全量重算 ${baselineFullMs}ms；新增 ${NEW_BATCH} 条：ingest ${ingestMs}ms + 增量派生 ${deriveMs}ms = ${ingestMs + deriveMs}ms，` +
      `读取 ${(checkpoint?.contextEvents.length ?? 0) + ingestResult.inserted} 行、写周期 ${results[results.length - 1].cyclesWritten} 行 / 阶段 ${results[results.length - 1].phasesWritten} 行、锁等待 ${results[results.length - 1].lockWaiters}`,
  )
}

await db.close()
psql('postgres', `DROP DATABASE IF EXISTS ${TARGET} WITH (FORCE)`)

console.log('\n| 历史规模 | 全量重算 | 新增200条 ingest | 增量派生 | 合计 | 扫描事件行 | 写周期 | 写阶段 | 锁等待 |')
console.log('| --- | --- | --- | --- | --- | --- | --- | --- | --- |')
for (const r of results) {
  console.log(
    `| ${r.scale.toLocaleString()} | ${r.baselineFullMs}ms | ${r.ingestMs}ms | ${r.deriveMs}ms | ${r.totalMs}ms | ${r.eventsRead} | ${r.cyclesWritten} | ${r.phasesWritten} | ${r.lockWaiters} |`,
  )
}
const growth = results[results.length - 1].totalMs / Math.max(1, results[0].totalMs)
const scaleGrowth = SCALES[SCALES.length - 1] / SCALES[0]
console.log(`\n规模增长 ${scaleGrowth}×（1万→100万），新增批次总耗时增长 ${growth.toFixed(2)}×`)
// 验收：成本增长显著低于历史线性增长（历史 100×，处理耗时不得超过 5×）
const passed = growth < 5 && results.every((r) => r.lockWaiters === 0)
console.log(passed ? 'PASS | 正常新增事件的处理成本不随历史总量线性增长' : 'FAIL | 增量成本仍随历史增长或出现锁等待')
process.exit(passed ? 0 : 1)
