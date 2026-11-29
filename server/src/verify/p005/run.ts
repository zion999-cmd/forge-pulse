import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { openDatabase, parseSchemaTables } from '../../db/database'
import { runMigrations } from '../../db/migrations'
import type { SqlDatabase } from '../../db/database'
import { Repository } from '../../db/repository'
import { PlantRepository } from '../../db/plantRepository'
import { IngestionService } from '../../ingest/service'
import { createApiServer } from '../../api/server'
import { EventHub } from '../../api/hub'
import { compilePlant } from '../../../../src/models/domain/plantConfig'
import { signalDedupeKey } from '../../../../src/models/contract'
import type { EquipmentEvent, SignalEvent } from '../../../../src/models/types'
import { SimulatedSlave } from '../../modbus/sim/slave'
import { PRESS_STROKE, playScenario } from '../../modbus/sim/scenarios'
import { Collector } from '../../modbus/collector/collector'
import { PersistentEventQueue } from '../../modbus/collector/queue'
import { compileCollectorConfig } from '../../domain/plant'
import { buildMultiPlant, buildPocPlant, T0, T1, T2 } from '../p004/fixtures'

import { silenceVerifyLogs } from '../support/quiet'

silenceVerifyLogs()

/**
 * P005：真实 PostgreSQL 16 验收
 *
 * 复现：
 *   FORGEPULSE_PG_URL=postgres://forgepulse:***@localhost:5433/forgepulse_test npm run verify:p005
 * （或使用仓库根目录的 .env.pg，见 docs/deployment-postgres.md）
 *
 * 说明：本套件**必须**连真实 PG；连不上直接失败，不允许退回 SQLite。
 */

const ROOT = resolve(import.meta.dirname, '../../../..')

function loadPgUrl(): string {
  if (process.env.FORGEPULSE_PG_URL) return process.env.FORGEPULSE_PG_URL
  try {
    const env = readFileSync(resolve(ROOT, '.env.pg'), 'utf8')
    const line = env.split('\n').find((l) => l.startsWith('FORGEPULSE_PG_URL='))
    if (line) return line.slice('FORGEPULSE_PG_URL='.length).trim()
  } catch {
    /* ignore */
  }
  throw new Error('未配置 FORGEPULSE_PG_URL（P005 不允许退回 SQLite）。请参考 docs/deployment-postgres.md')
}

const PG_URL = loadPgUrl()

const results: { id: string; name: string; ok: boolean; detail: string }[] = []
function record(id: string, name: string, ok: boolean, detail: string) {
  results.push({ id, name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${id} | ${name}${detail ? ` | ${detail}` : ''}`)
}
function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg)
}
async function scenario(id: string, name: string, fn: () => Promise<string>) {
  try {
    record(id, name, true, await fn())
  } catch (err) {
    record(id, name, false, String(err instanceof Error ? err.message : err).slice(0, 400))
  }
}

/* ---------------- 工具 ---------------- */

/**
 * R01：破坏性测试的数据库护栏。
 * 只允许 `forgepulse_test`：任何清空/迁移操作前必须通过此检查，
 * 防止误把 forgepulse_dev / mydb 当成测试库清理。
 */
const SAFE_TEST_DATABASES = new Set(['forgepulse_test'])
const SAFE_TEST_DATABASE_URL = /\/(forgepulse_test)(\?|$)/

async function assertSafeTestDatabase(db: SqlDatabase): Promise<string> {
  const row = await db.get<{ database: string }>('SELECT current_database() AS database')
  const name = row?.database ?? ''
  if (!SAFE_TEST_DATABASES.has(name)) {
    throw new Error(
      `拒绝执行：当前数据库为 "${name}"，破坏性测试只允许 forgepulse_test（见 P005.1 R01）`,
    )
  }
  return name
}

/** 连接串预检：在建立连接/清库之前就拒绝明显错误的 URL */
function assertSafeTestUrl(url: string): void {
  if (!SAFE_TEST_DATABASE_URL.test(url)) {
    throw new Error(`拒绝执行：FORGEPULSE_PG_URL 必须指向 forgepulse_test（见 P005.1 R01）`)
  }
}

async function truncateAll(db: SqlDatabase): Promise<void> {
  await assertSafeTestDatabase(db)
  const rows = await db.all<{ tablename: string }>(
    // 迁移账本不参与清空（P005.1 R05：迁移记录需要保留）
    "SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'schema_migrations'",
  )
  if (rows.length === 0) return
  const list = rows.map((r) => `"${r.tablename}"`).join(', ')
  await db.exec(`TRUNCATE TABLE ${list} RESTART IDENTITY CASCADE`)
}

let seq = 0
function sig(equipmentId: string, pointId: string, channel: string, level: 0 | 1, ts: number): SignalEvent {
  seq += 1
  const edge = level === 1 ? 'rising' : 'falling'
  return {
    id: `p5-${seq}-${equipmentId}-${channel}-${ts}`,
    kind: 'signal',
    equipmentId,
    pointId,
    channel,
    level,
    edge,
    ts,
    observedAt: ts,
    source: 'live',
    quality: 'good',
    dedupeKey: signalDedupeKey({ equipmentId, pointId, observedAt: ts, edge, level }),
  }
}

interface PgCtx {
  db: SqlDatabase
  repo: Repository
  plantRepo: PlantRepository
  service: IngestionService
  close: () => Promise<void>
}

async function pgSetup(): Promise<PgCtx> {
  const db = await openDatabase(PG_URL)
  await assertSafeTestDatabase(db)
  await truncateAll(db)
  const repo = new Repository(db)
  const plantRepo = new PlantRepository(db)
  const service = new IngestionService(repo, [])
  return { db, repo, plantRepo, service, close: () => db.close() }
}

/* ================================================================== */
/* P1 连接与版本                                                       */
/* ================================================================== */

let pgVersion = ''

// R01：进程级预检（P1 失败必须终止整个测试进程，不能继续跑破坏性用例）
try {
  assertSafeTestUrl(PG_URL)
  const probe = await openDatabase(PG_URL)
  await assertSafeTestDatabase(probe)
  await probe.close()
} catch (err) {
  console.error(`[P005] 安全预检失败，终止：${String(err instanceof Error ? err.message : err)}`)
  process.exit(2)
}

await scenario('P1', '连接真实 PostgreSQL 16 并记录版本', async () => {
  const db = await openDatabase(PG_URL)
  const info = await db.get<{ version: string; database: string; user: string }>(
    'SELECT version() AS version, current_database() AS database, current_user AS "user"',
  )
  assert(info, '无法读取版本信息')
  assert(/PostgreSQL 16/.test(info!.version), `版本不符：${info!.version}`)
  assert(info!.database === 'forgepulse_test', `数据库应为 forgepulse_test，实际 ${info!.database}`)
  pgVersion = info!.version.split(',')[0]
  await db.close()
  return `${pgVersion} / db=${info!.database} / user=${info!.user} / dialect=postgres`
})

/* ================================================================== */
/* P2 Schema 与索引                                                    */
/* ================================================================== */

await scenario('P2', '目标 Schema 在 PG 上创建成功（表/索引数量）', async () => {
  const ctx = await pgSetup()
  try {
    const tables = await ctx.db.get<{ c: number }>(
      "SELECT COUNT(*)::int AS c FROM pg_tables WHERE schemaname='public' AND tablename <> 'schema_migrations'",
    )
    const indexes = await ctx.db.get<{ c: number }>(
      "SELECT COUNT(*)::int AS c FROM pg_indexes WHERE schemaname='public'",
    )
    const migrations = await ctx.db.get<{ c: number }>(
      "SELECT COUNT(*)::int AS c FROM schema_migrations",
    )
    // 以 schema 文件为权威（当前 37 张：35 业务表 + replay_manifest + config_audit）
    const expected = parseSchemaTables(readFileSync(resolve(ROOT, 'server/db/schema.postgres.sql'), 'utf8')).size
    assert(Number(tables!.c) === expected, `业务表数量 ${tables!.c} ≠ schema 定义 ${expected}`)
    assert(Number(migrations!.c) >= 1, '迁移账本为空')
    assert(Number(indexes!.c) >= 20, `索引数量 ${indexes!.c} 偏少`)
    // 幂等：再次 migrate 不报错
    await runMigrations(ctx.db)
    return `${tables!.c} 张业务表 / ${indexes!.c} 个索引 / ${migrations!.c} 条迁移记录，migrate 幂等`
  } finally {
    await ctx.close()
  }
})

/* ================================================================== */
/* P3 多工厂/多产线/多端点主数据                                       */
/* ================================================================== */

await scenario('P3', '多工厂多产线多端点：资源与归属落库且可按时点查询', async () => {
  const ctx = await pgSetup()
  try {
    const plant = buildMultiPlant()
    await ctx.plantRepo.applyPlantConfig(plant, T2 + 1000)
    const compiled = compilePlant(plant, { at: T2 + 1000 })
    const configs = compiled.equipment.map((c) => c.config)
    await ctx.repo.upsertEquipment(configs, T2 + 1000)

    const counts = await ctx.plantRepo.counts()
    assert(counts.factory === 2, `工厂 ${counts.factory}`)
    assert(counts.production_line === 4, `产线 ${counts.production_line}`)
    assert(counts.acquisition_endpoint === 5, `端点 ${counts.acquisition_endpoint}`)
    assert(counts.equipment_assignment >= 6, `归属 ${counts.equipment_assignment}`)

    assert((await ctx.plantRepo.lineAt('press02', T0 + 1000)) === 'line-f1-a', 'press02 迁移前归属错误')
    assert((await ctx.plantRepo.lineAt('press02', T1 + 1000)) === 'line-f1-b', 'press02 迁移后归属错误')
    assert((await ctx.plantRepo.ruleVersionAt('press03', T2 + 1000)) === 'PRESS-RULE-v2', 'press03 规则版本错误')

    return `2 工厂 / 4 产线 / 5 端点 / ${counts.equipment_assignment} 归属；press02 迁线、press03 v2 均正确`
  } finally {
    await ctx.close()
  }
})

/* ================================================================== */
/* P4 事件幂等与逐条 ACK                                               */
/* ================================================================== */

await scenario('P4', '原始事件幂等 + 逐条 ACK（PG 唯一约束）', async () => {
  const ctx = await pgSetup()
  try {
    const configs = buildPocPlant().equipment.length ? (await import('../../../../src/mock/equipmentConfig')).DEFAULT_EQUIPMENT : []
    await ctx.repo.upsertEquipment(configs, T0)
    const service = new IngestionService(ctx.repo, configs)
    const t = Date.now() - 120_000

    const batch: EquipmentEvent[] = [
      sig('press01', 'press01.di01', 'DI-01', 1, t),
      sig('press01', 'press01.di02', 'DI-02', 1, t + 900),
      sig('press01', 'press01.di02', 'DI-02', 0, t + 1400),
      sig('press01', 'press01.di01', 'DI-01', 0, t + 1750),
    ]
    const first = await service.ingest(batch, { now: t + 5000 })
    assert(first.inserted === 4, `首次写入 ${first.inserted} ≠ 4`)
    const second = await service.ingest(batch, { now: t + 6000 })
    assert(second.inserted === 0 && second.duplicates === 4, `重复投递：${JSON.stringify({ i: second.inserted, d: second.duplicates })}`)

    const counts = await ctx.repo.counts()
    assert(counts.signal_event === 4, `signal_event=${counts.signal_event}`)
    assert(counts.cycle_record === 1, `cycle_record=${counts.cycle_record}`)
    return `首次 inserted=4；重复 duplicates=4；库中事件 4 / 周期 1`
  } finally {
    await ctx.close()
  }
})

/* ================================================================== */
/* P5 并发写入与事务回滚                                               */
/* ================================================================== */

await scenario('P5', '并发写入同一批事件不产生重复事实；事务回滚不留半成品', async () => {
  const ctx = await pgSetup()
  try {
    const configs = (await import('../../../../src/mock/equipmentConfig')).DEFAULT_EQUIPMENT
    await ctx.repo.upsertEquipment(configs, T0)
    const service = new IngestionService(ctx.repo, configs)
    const t = Date.now() - 60_000
    const batch = [
      sig('press02', 'press02.di01', 'DI-01', 1, t),
      sig('press02', 'press02.di01', 'DI-01', 0, t + 300),
    ]

    // 并发投递同一批（模拟采集端重试与网关重复）
    const [a, b, c] = await Promise.all([
      service.ingest(batch, { now: t + 1000 }),
      service.ingest(batch, { now: t + 1000 }),
      service.ingest(batch, { now: t + 1000 }),
    ])
    const inserted = a.inserted + b.inserted + c.inserted
    assert(inserted === 2, `并发合计插入 ${inserted} ≠ 2（应只落一次）`)
    const counts = await ctx.repo.counts()
    assert(counts.signal_event === 2, `库中事件 ${counts.signal_event} ≠ 2`)

    // 事务回滚
    let rolledBack = false
    try {
      await ctx.repo.transaction(async (repo) => {
        await repo.insertEvents([sig('press02', 'press02.di02', 'DI-02', 1, t + 5000)])
        throw new Error('模拟派生失败')
      })
    } catch {
      rolledBack = true
    }
    assert(rolledBack, '事务未抛出')
    const after = await ctx.repo.counts()
    assert(after.signal_event === 2, `回滚后事件 ${after.signal_event} ≠ 2`)
    return '3 路并发同批 → 仅 2 条事实；事务内抛错 → 回滚干净'
  } finally {
    await ctx.close()
  }
})

/* ================================================================== */
/* P6 规则版本固定（消除漂移）                                         */
/* ================================================================== */

await scenario('P6', '规则版本按起点生效区间固定：重算不套用最新版本', async () => {
  const ctx = await pgSetup()
  try {
    const plant = buildMultiPlant()
    await ctx.plantRepo.applyPlantConfig(plant, T2 + 1000)
    const compiledAtT0 = compilePlant(plant, { at: T0 + 1000 }).equipment.find((e) => e.config.id === 'press03')!
    const compiledAtT2 = compilePlant(plant, { at: T2 + 1000 }).equipment.find((e) => e.config.id === 'press03')!
    const configs = [compiledAtT2.config]
    await ctx.repo.upsertEquipment(configs, T2 + 1000)
    const service = new IngestionService(ctx.repo, configs, {
      timelines: { press03: compiledAtT2.ruleTimeline },
    })

    const before = T0 + 10_000 // v1 生效期
    const after = T2 + 10_000 // v2 生效期
    const mk = (ts: number, tag: string): EquipmentEvent[] => [
      { ...sig('press03', 'press03.di01', 'DI-01', 1, ts), id: `v-${tag}-1` },
      { ...sig('press03', 'press03.di02', 'DI-02', 1, ts + 900), id: `v-${tag}-2` },
      { ...sig('press03', 'press03.di02', 'DI-02', 0, ts + 1400), id: `v-${tag}-3` },
      { ...sig('press03', 'press03.di01', 'DI-01', 0, ts + 1750), id: `v-${tag}-4` },
    ]
    await service.ingest([...mk(before, 'a'), ...mk(after, 'b')], { now: after + 5000 })

    const cycles = await service.listCycles({ equipmentId: 'press03' })
    assert(cycles.length === 2, `周期数 ${cycles.length} ≠ 2`)
    const early = cycles.find((c) => c.startAt < T2)!
    const late = cycles.find((c) => c.startAt >= T2)!
    assert(early.ruleVersion === 'PRESS-RULE-v1', `早期周期版本 ${early.ruleVersion}（应 v1）`)
    assert(late.ruleVersion === 'PRESS-RULE-v2', `晚期周期版本 ${late.ruleVersion}（应 v2）`)

    // 再次重算：版本标签不得漂移
    await service.recompute(compiledAtT2.config, after + 6000)
    const again = await service.listCycles({ equipmentId: 'press03' })
    assert(
      again.find((c) => c.startAt < T2)!.ruleVersion === 'PRESS-RULE-v1',
      '重算后早期周期被套用了最新版本（漂移）',
    )
    assert(compiledAtT0.config.rule.version === 'PRESS-RULE-v1', 'T0 编译版本异常')
    return `跨版本 2 个周期分别标注 v1/v2；重算后不漂移（v1 保持 v1）`
  } finally {
    await ctx.close()
  }
})

/* ================================================================== */
/* P7 SQLite / PG 同源事件集对照                                       */
/* ================================================================== */

await scenario('P7', '同源事件集在 SQLite 与 PG 上派生结果一致', async () => {
  const configs = (await import('../../../../src/mock/equipmentConfig')).DEFAULT_EQUIPMENT
  const t = Date.now() - 180_000
  const batch: EquipmentEvent[] = [
    sig('press01', 'press01.di01', 'DI-01', 1, t),
    sig('press01', 'press01.di02', 'DI-02', 1, t + 900),
    sig('press01', 'press01.di02', 'DI-02', 0, t + 1400),
    sig('press01', 'press01.di01', 'DI-01', 0, t + 1750),
    sig('welder01', 'welder01.di01', 'DI-01', 1, t + 5000),
    sig('welder01', 'welder01.di01', 'DI-01', 0, t + 5800),
  ]

  const runOn = async (target: string) => {
    const db = await openDatabase(target)
    if (db.dialect === 'postgres') await truncateAll(db)
    const repo = new Repository(db)
    await repo.upsertEquipment(configs, T0)
    const service = new IngestionService(repo, configs)
    await service.ingest(batch.map((e) => ({ ...e, id: `${e.id}-${db.dialect}` })), { now: t + 10_000 })
    const cycles = (await service.listCycles({})).map((c) => [c.equipmentId, Math.round(c.metric.valueMs), c.status, c.quality]).sort()
    const phases = (await service.listPhases({})).length
    await db.close()
    return { cycles, phases }
  }

  const sqlitePath = resolve(ROOT, '.data/p005-compare.sqlite')
  const { rmSync } = await import('node:fs')
  for (const suffix of ['', '-wal', '-shm']) rmSync(`${sqlitePath}${suffix}`, { force: true })
  const sqlite = await runOn(sqlitePath)
  const pg = await runOn(PG_URL)
  assert(JSON.stringify(sqlite) === JSON.stringify(pg), `结果不一致：sqlite=${JSON.stringify(sqlite)} pg=${JSON.stringify(pg)}`)
  return `SQLite 与 PG 周期/阶段一致（${sqlite.cycles.length} 个周期，${sqlite.phases} 个阶段）`
})

/* ================================================================== */
/* P8 Modbus TCP 端到端（模拟从站 → 采集端 → PG）                      */
/* ================================================================== */

await scenario('P8', '真实 Modbus TCP 模拟链路 → 采集端 → PG：事件与周期落库', async () => {
  const ctx = await pgSetup()
  const port = 15921
  const slave = new SimulatedSlave({ equipmentId: 'press01', port, unitId: 1, discreteInputCount: 8 })
  await slave.start()

  const hub = new EventHub()
  const plant = buildPocPlant()
  plant.bindings = plant.bindings.filter((b) => b.pointId.startsWith('press01.'))
  plant.points = plant.points.filter((p) => p.equipmentId === 'press01')
  plant.channels = plant.channels.filter((c) => c.channelId.includes('press01'))
  plant.endpoints = plant.endpoints.filter((e) => e.endpointId === 'ep-press01')
  for (const e of plant.endpoints) e.port = port
  plant.equipment = plant.equipment.filter((e) => e.equipmentId === 'press01')
  plant.ruleDefinitions = plant.ruleDefinitions.filter((r) => r.ruleId === 'rule-press')
  plant.ruleVersions = plant.ruleVersions.filter((r) => r.ruleVersionId === 'PRESS-RULE-v0.1-demo')
  plant.equipmentRuleBindings = plant.equipmentRuleBindings.filter((b) => b.equipmentId === 'press01')
  plant.roleBindings = plant.roleBindings.filter((b) => b.equipmentId === 'press01')

  const compiled = compilePlant(plant, { at: T0 + 1000 })
  const configs = compiled.equipment.map((c) => c.config)
  const pgService = new IngestionService(ctx.repo, configs, {
    timelines: Object.fromEntries(compiled.equipment.map((c) => [c.config.id, c.ruleTimeline])),
    onPersisted: (evs) => hub.publish(evs),
  })
  await ctx.repo.upsertEquipment(configs, T0)

  const api = createApiServer({
    repo: ctx.repo,
    service: pgService,
    configs,
    hub,
    ingest: { token: 'p005-token' },
    port: 0,
    heartbeatMs: 500,
  })
  const apiPort = await api.listen()

  const collectorConfig = compileCollectorConfig(plant, 'collector-poc', T0 + 1000, {
    ingestUrl: `http://127.0.0.1:${apiPort}/api/v1/ingest`,
    ingestToken: 'p005-token',
    queuePath: resolve(ROOT, '.data/p005-queue.json'),
  })
  collectorConfig.devices = collectorConfig.devices.map((d) => ({ ...d, host: '127.0.0.1', port }))
  const collector = new Collector(collectorConfig, { queue: new PersistentEventQueue(collectorConfig.queue) })

  try {
    collector.start()
    const started = Date.now()
    while (collector.deviceHealth('press01')?.phase !== 'online' && Date.now() - started < 10_000) {
      await new Promise((r) => setTimeout(r, 50))
    }
    assert(collector.deviceHealth('press01')?.phase === 'online', '采集端未连上模拟从站')

    // 先确认"空闲基线快照"已入库，再播放动作：
    // 若首次快照恰好捕获 DI-01=1，按 P003.1 F03 快照语义不会开启周期（这是正确行为）
    const snapStart = Date.now()
    let baseline = 0
    while (Date.now() - snapStart < 8000) {
      baseline = (await pgService.listEvents({ equipmentId: 'press01' })).filter((e) => e.kind === 'signal').length
      if (baseline >= 2) break
      await new Promise((r) => setTimeout(r, 100))
    }
    assert(baseline >= 2, `未采集到基线快照（${baseline} 条）`)

    await playScenario(slave, PRESS_STROKE, { pointIds: ['press01.di01', 'press01.di02'] })
    const waitStart = Date.now()
    let cycles = await pgService.listCycles({ equipmentId: 'press01' })
    while (cycles.length === 0 && Date.now() - waitStart < 10_000) {
      await new Promise((r) => setTimeout(r, 100))
      await collector.flushOnce()
      cycles = await pgService.listCycles({ equipmentId: 'press01' })
    }
    if (cycles.length === 0) {
      const stats = collector.stats()
      const counts = await ctx.repo.counts()
      const events = await pgService.listEvents({ equipmentId: 'press01' })
      throw new Error(
        `PG 中未生成周期：events=${counts.signal_event} queue=${stats.queue.size} lastError=${stats.lastError} ` +
          `devices=${JSON.stringify(stats.devices.map((d) => [d.equipmentId, d.phase, d.points.map((p) => `${p.channel}:${p.logical}`)]))} ` +
          `apiEvents=${events.length} ` +
          `detail=${JSON.stringify(events.map((e) => (e.kind === 'signal' ? `${e.channel}=${e.level}/${e.origin ?? '-'}` : e.kind)))}`,
      )
    }
    const cycle = cycles[cycles.length - 1]
    const counts = await ctx.repo.counts()
    assert(counts.signal_event >= 4, `事件 ${counts.signal_event}`)

    await api.close()
    await collector.stop()
    await slave.stop()
    await ctx.db.close()
    return `真 TCP → 采集端 → PG：事件 ${counts.signal_event} 条，周期 ${Math.round(cycle.metric.valueMs)}ms（${cycle.status}）`
  } catch (err) {
    await api.close().catch(() => undefined)
    await collector.stop().catch(() => undefined)
    await slave.stop().catch(() => undefined)
    await ctx.close()
    throw err
  }
})

/* ================================================================== */
/* P9 连接失败不静默回退                                              */
/* ================================================================== */

await scenario('P9', 'PG 不可用时明确失败，不静默回退 SQLite', async () => {
  let failed = false
  let message = ''
  try {
    await openDatabase('postgres://forgepulse:wrong@127.0.0.1:5433/forgepulse_test', { postgres: { connectionTimeoutMs: 1500 } })
  } catch (err) {
    failed = true
    message = String(err instanceof Error ? err.message : err)
  }
  assert(failed, '连接失败竟然成功返回（可能静默回退）')
  assert(/password|authentication|fail/i.test(message), `错误信息不明确：${message}`)
  return `错误密码 → 抛出异常且未回退：${message.slice(0, 60)}…`
})

/* ================================================================== */
/* P10 性能基线                                                      */
/* ================================================================== */

await scenario('P10', '固定数据集性能基线（写入/查询/重算）', async () => {
  const ctx = await pgSetup()
  try {
    const configs = (await import('../../../../src/mock/equipmentConfig')).DEFAULT_EQUIPMENT
    await ctx.repo.upsertEquipment(configs, T0)
    const service = new IngestionService(ctx.repo, configs)

    const perDevice = 300
    const base = Date.now() - 3_600_000
    const events: EquipmentEvent[] = []
    for (let i = 0; i < perDevice; i++) {
      const ts = base + i * 100
      events.push(sig('press01', 'press01.di01', 'DI-01', 1, ts))
      events.push(sig('press01', 'press01.di02', 'DI-02', 1, ts + 40))
      events.push(sig('press01', 'press01.di02', 'DI-02', 0, ts + 60))
      events.push(sig('press01', 'press01.di01', 'DI-01', 0, ts + 80))
    }

    const t0 = performance.now()
    const res = await service.ingest(events, { now: base + 3_600_000, recompute: false })
    const writeMs = performance.now() - t0

    const t1 = performance.now()
    await service.recompute(configs.find((c) => c.id === 'press01')!, base + 3_600_000)
    const recomputeMs = performance.now() - t1

    const t2 = performance.now()
    const page = await service.listEvents({ equipmentId: 'press01', limit: 100 })
    const queryMs = performance.now() - t2

    const counts = await ctx.repo.counts()
    assert(res.inserted === events.length, `写入 ${res.inserted} ≠ ${events.length}`)
    assert(page.length === 100, `分页返回 ${page.length}`)
    assert(counts.cycle_record >= perDevice, `周期 ${counts.cycle_record} 偏少`)

    return [
      `PG 写入 ${res.inserted} 条事件 ${writeMs.toFixed(0)}ms`,
      `重算 ${counts.cycle_record} 个周期 ${recomputeMs.toFixed(0)}ms`,
      `分页查询 100 条 ${queryMs.toFixed(0)}ms`,
    ].join('；')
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
  '# P005 PostgreSQL 验收记录',
  '',
  `- 执行时间：${new Date().toISOString()}`,
  `- 目标库：forgepulse_test @ localhost:5433（角色 forgepulse）`,
  `- 版本：${pgVersion || '未知'}`,
  `- 结果：**${passed}/${results.length} 项通过**`,
  '- 复现命令：`npm run verify:p005`',
  '',
  '| ID | 用例 | 结果 | 证据 |',
  '| --- | --- | --- | --- |',
  ...results.map((r) => `| ${r.id} | ${r.name} | ${r.ok ? '通过' : '**失败**'} | ${(r.detail || '').replace(/\|/g, '/')} |`),
  '',
  '> 本记录来自真实 PostgreSQL 16 运行，而非 DDL 静态比对。',
].join('\n')

const { writeFileSync } = await import('node:fs')
writeFileSync(resolve(ROOT, 'docs/p005-verification.md'), md, 'utf8')
console.log(`\n===== P005 验证 ${passed}/${results.length} 通过，${failed.length} 失败 =====`)
if (failed.length) console.log(failed.map((f) => `- ${f.id} ${f.name} :: ${f.detail}`).join('\n'))
process.exit(failed.length ? 1 : 0)
