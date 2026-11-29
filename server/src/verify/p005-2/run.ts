import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { openDatabase, type SqlDatabase } from '../../db/database'
import { PostgresDatabase } from '../../db/postgresDatabase'
import { runMigrations, listAppliedMigrations } from '../../db/migrations'
import { parseSchemaTables } from '../../db/database'
import { Repository } from '../../db/repository'
import { IngestionService } from '../../ingest/service'
import { createApiServer } from '../../api/server'
import { EventHub } from '../../api/hub'
import type { PlantConfig } from '../../../../src/models/domain/plantConfig'
import { eventDedupeKey } from '../../../../src/models/contract'
import { PersistentEventQueue } from '../../modbus/collector/queue'
import { Collector, HttpIngestTransport } from '../../modbus/collector/collector'
import type { EquipmentEvent, SignalEvent } from '../../../../src/models/types'
import { buildMultiPlant, T0 } from '../p004/fixtures'

/**
 * P005.2 审查修复验证（F01–F03）
 * 复现：npm run verify:p005.2
 */

const ROOT = resolve(import.meta.dirname, '../../../..')
const DATA = resolve(ROOT, '.data/p005-2')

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

/** 测试库护栏（沿用 P005.1 R01）：只允许 forgepulse_test */
async function assertSafe(db: SqlDatabase): Promise<string> {
  const row = await db.get<{ database: string }>('SELECT current_database() AS database')
  const name = row?.database ?? ''
  if (name !== 'forgepulse_test') throw new Error(`拒绝执行：数据库 "${name}" 不是 forgepulse_test`)
  return name
}

async function resetTestDb(): Promise<void> {
  const db = await openDatabase(PG_URL)
  await assertSafe(db)
  const rows = await db.all<{ tablename: string }>(
    "SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename <> 'schema_migrations'",
  )
  if (rows.length > 0) {
    await db.exec(`TRUNCATE TABLE ${rows.map((r) => `"${r.tablename}"`).join(', ')} RESTART IDENTITY CASCADE`)
  }
  // 清理本套件上一轮遗留的探针表与账本记录（保证可重复执行）
  const probes = rows.filter((r) => r.tablename.startsWith('p0052_'))
  for (const probe of probes) await db.exec(`DROP TABLE IF EXISTS "${probe.tablename}"`)
  await db.exec("DELETE FROM schema_migrations WHERE version LIKE '900\\_%' OR version LIKE '002\\_%'")
  await db.close()
}

let seq = 0
function sig(equipmentId: string, pointId: string, channel: string, level: 0 | 1, ts: number, extra: Partial<SignalEvent> = {}): SignalEvent {
  seq += 1
  const edge = level === 1 ? 'rising' : 'falling'
  return {
    id: `p52-${seq}-${equipmentId}-${channel}-${ts}`,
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
    dedupeKey: eventDedupeKey({
      id: '',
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
    } as SignalEvent),
    ...extra,
  }
}

async function httpJson(url: string, init?: RequestInit): Promise<{ status: number; body: any }> {
  const res = await fetch(url, init)
  return { status: res.status, body: await res.json() }
}

async function postEvents(port: number, events: unknown[], token = 'p0052'): Promise<{ status: number; body: any }> {
  return httpJson(`http://127.0.0.1:${port}/api/v1/ingest`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ collectorId: 'p005-2', events }),
  })
}

/* ================================================================== */
/* F01 正式服务入口规则时间线                                           */
/* ================================================================== */

function buildPress03Plant(switchAt: number): PlantConfig {
  const plant = buildMultiPlant()
  // 仅保留 press03 及其资源，便于子进程独立运行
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
  // 该用例只验证规则时间线：OEE 样例含其它设备引用，移除以免外键失败
  delete plant.oee
  return plant
}

interface ServerHandle {
  child: ChildProcessWithoutNullStreams
  output: () => string
  stop: () => Promise<void>
}

async function startServer(env: Record<string, string>, port: number): Promise<ServerHandle> {
  const child = spawn(process.execPath, ['--import', 'tsx', 'server/src/api/index.ts'], {
    cwd: ROOT,
    env: { ...process.env, ...env, PORT: String(port) },
  })
  let output = ''
  child.stdout.on('data', (d) => (output += String(d)))
  child.stderr.on('data', (d) => (output += String(d)))

  const started = Date.now()
  while (!/API 已启动/.test(output) && Date.now() - started < 30_000) {
    await new Promise((r) => setTimeout(r, 150))
  }
  if (!/API 已启动/.test(output)) {
    child.kill('SIGKILL')
    throw new Error(`服务未能启动：${output.slice(-400)}`)
  }
  return {
    child,
    output: () => output,
    stop: () =>
      new Promise<void>((done) => {
        if (child.exitCode !== null) return done()
        child.once('exit', () => done())
        child.kill('SIGTERM')
        setTimeout(() => child.kill('SIGKILL'), 3000).unref?.()
      }),
  }
}

await scenario('F01', '正式入口（真实子进程）使用规则时间线：跨版本周期归属正确且重启后不漂移', async () => {
  await resetTestDb()
  mkdirSync(DATA, { recursive: true })
  const now = Date.now()
  const switchAt = now - 3_600_000
  const plant = buildPress03Plant(switchAt)
  const plantPath = resolve(DATA, 'plant-press03.json')
  writeFileSync(plantPath, JSON.stringify(plant, null, 2), 'utf8')

  const port = 8201
  const env = {
    DATABASE_URL: PG_URL,
    PLANT_CONFIG: plantPath,
    INGEST_TOKEN: 'p0052',
  }

  const events = [
    sig('press03', 'press03.di01', 'DI-01', 1, now - 5_400_000),
    sig('press03', 'press03.di02', 'DI-02', 1, now - 5_400_000 + 900),
    sig('press03', 'press03.di02', 'DI-02', 0, now - 5_400_000 + 1400),
    sig('press03', 'press03.di01', 'DI-01', 0, now - 5_400_000 + 1750),
    sig('press03', 'press03.di01', 'DI-01', 1, now - 1_200_000),
    sig('press03', 'press03.di02', 'DI-02', 1, now - 1_200_000 + 900),
    sig('press03', 'press03.di02', 'DI-02', 0, now - 1_200_000 + 1400),
    sig('press03', 'press03.di01', 'DI-01', 0, now - 1_200_000 + 1750),
  ]

  const first = await startServer(env, port)
  try {
    // 证据：启动日志必须显示实际使用的配置文件与时间线段数（证明走的是正式入口）
    const log = first.output()
    assert(log.includes('plant-press03.json'), `启动日志未显示配置文件：${log.slice(0, 300)}`)
    assert(/规则时间线 \d+ 段/.test(log), '启动日志未输规则时间线段数')

    const ingest = await postEvents(port, events)
    assert(ingest.status === 200, `摄入失败：${ingest.status} ${JSON.stringify(ingest.body).slice(0, 200)}`)
    assert(ingest.body.data.inserted === 8, `首次写入 ${ingest.body.data.inserted} ≠ 8`)

    const cycles1 = await httpJson(`http://127.0.0.1:${port}/api/v1/cycles?equipmentId=press03`)
    const early = cycles1.body.data.find((c: any) => c.startedAt.epochMs < switchAt)
    const late = cycles1.body.data.find((c: any) => c.startedAt.epochMs >= switchAt)
    assert(early?.ruleVersion === 'PRESS-RULE-v1', `早期周期版本 ${early?.ruleVersion}`)
    assert(late?.ruleVersion === 'PRESS-RULE-v2', `晚期周期版本 ${late?.ruleVersion}`)
  } finally {
    await first.stop()
  }

  // 重启正式服务，重投同一批事件（duplicate）触发重算，验证版本不漂移
  const second = await startServer(env, port)
  try {
    const replay = await postEvents(port, events)
    assert(replay.status === 200, `重启后摄入失败：${replay.status}`)
    assert(replay.body.data.duplicates === 8, `重投应全部 duplicate，实际 ${replay.body.data.duplicates}`)

    const cycles2 = await httpJson(`http://127.0.0.1:${port}/api/v1/cycles?equipmentId=press03`)
    const early2 = cycles2.body.data.find((c: any) => c.startedAt.epochMs < switchAt)
    const late2 = cycles2.body.data.find((c: any) => c.startedAt.epochMs >= switchAt)
    assert(early2?.ruleVersion === 'PRESS-RULE-v1', `重启后早期周期漂移为 ${early2?.ruleVersion}`)
    assert(late2?.ruleVersion === 'PRESS-RULE-v2', `重启后晚期周期漂移为 ${late2?.ruleVersion}`)
  } finally {
    await second.stop()
  }

  return `子进程 API（PLANT_CONFIG=plant-press03.json）→ 8 事件；周期 v1/v2；重启重算后仍 v1/v2`
})

/* ================================================================== */
/* F02 HTTP ACK 幂等键一致性                                            */
/* ================================================================== */

async function withApi<T>(fn: (ctx: { port: number; db: SqlDatabase; repo: Repository; faults: { storageUnavailable: boolean } }) => Promise<T>): Promise<T> {
  await resetTestDb()
  const db = await openDatabase(PG_URL)
  await assertSafe(db)
  const repo = new Repository(db)
  const configs = (await import('../../../../src/mock/equipmentConfig')).DEFAULT_EQUIPMENT
  await repo.upsertEquipment(configs, T0)
  const hub = new EventHub()
  const faults = { storageUnavailable: false }
  const service = new IngestionService(repo, configs, { onPersisted: (e) => hub.publish(e) })
  const api = createApiServer({
    repo,
    service,
    configs,
    hub,
    ingest: { token: 'p0052' },
    faults,
    port: 0,
    heartbeatMs: 5000,
  })
  const port = await api.listen()
  try {
    return await fn({ port, db, repo, faults })
  } finally {
    await api.close()
    await db.close()
  }
}

await scenario('F02-1', '两条不同事实伪造同一 dedupeKey：两条入库且 ACK 键不同', async () => {
  return withApi(async ({ port, repo }) => {
    const t = Date.now() - 600_000
    const forged = 'forged-shared-key'
    const a = sig('press01', 'press01.di01', 'DI-01', 1, t, { dedupeKey: forged })
    const b = sig('press01', 'press01.di02', 'DI-02', 1, t + 900, { dedupeKey: forged })

    const res = await postEvents(port, [a, b])
    assert(res.status === 200, `HTTP ${res.status}`)
    const items = res.body.data.results as { index: number; outcome: string; dedupeKey: string }[]
    assert(items.length === 2, `results 长度 ${items.length}`)
    assert(items.every((r) => r.outcome === 'persisted'), `outcome: ${items.map((r) => r.outcome).join(',')}`)
    assert(items[0].dedupeKey !== items[1].dedupeKey, '两条事实的 ACK 键相同（错误合并）')
    assert(items.every((r) => r.dedupeKey !== forged), 'ACK 仍返回客户端伪造键')

    const counts = await repo.counts()
    assert(counts.signal_event === 2, `库中事实 ${counts.signal_event} ≠ 2`)
    return `2 条事实 → 2 个不同服务端键（${items.map((r) => r.dedupeKey.slice(0, 24)).join(' / ')}）`
  })
})

await scenario('F02-2', '同一事实换用不同客户端键：判定重复且 ACK 键一致', async () => {
  return withApi(async ({ port, repo }) => {
    const t = Date.now() - 500_000
    const fact = sig('press02', 'press02.di01', 'DI-01', 1, t)

    const first = await postEvents(port, [{ ...fact, dedupeKey: 'key-A' }])
    const second = await postEvents(port, [{ ...fact, dedupeKey: 'key-B' }])
    const firstItem = first.body.data.results[0]
    const secondItem = second.body.data.results[0]

    assert(firstItem.outcome === 'persisted', `首投 ${firstItem.outcome}`)
    assert(secondItem.outcome === 'duplicate', `重投 ${secondItem.outcome}`)
    assert(firstItem.dedupeKey === secondItem.dedupeKey, '两次 ACK 键不一致')
    assert(firstItem.dedupeKey !== 'key-A' && firstItem.dedupeKey !== 'key-B', 'ACK 使用了客户端键')

    const counts = await repo.counts()
    assert(counts.signal_event === 1, `库中事实 ${counts.signal_event} ≠ 1`)
    return `同事实换键 → persisted + duplicate；两次 ACK 键相同（${firstItem.dedupeKey.slice(0, 28)}）`
  })
})

await scenario('F02-3', '混合批次：逐条结果正确、拒绝项不被确认、可重试项留在队列', async () => {
  return withApi(async ({ port, faults }) => {
    const t = Date.now() - 400_000
    const exists = sig('press03', 'press03.di01', 'DI-01', 1, t)
    await postEvents(port, [exists]) // 先入库一条，作为重复项

    const fresh = sig('press03', 'press03.di02', 'DI-02', 1, t + 1000)
    const invalid = { ...sig('press03', 'press03.di01', 'DI-01', 0, t + 2000), level: 7 } // 非法电平
    const mixed = await postEvents(port, [exists, fresh, invalid])
    assert(mixed.status === 200, `混合批次 HTTP ${mixed.status} ${JSON.stringify(mixed.body).slice(0, 200)}`)

    const byId = new Map<string, any>((mixed.body.data.results as any[]).map((r) => [r.eventId, r]))
    assert(byId.get(exists.id)?.outcome === 'duplicate', `重复项 outcome=${byId.get(exists.id)?.outcome}`)
    assert(byId.get(fresh.id)?.outcome === 'persisted', `新事件 outcome=${byId.get(fresh.id)?.outcome}`)
    assert(byId.get(invalid.id as string)?.outcome === 'rejected', `非法项 outcome=${byId.get(invalid.id)?.outcome}`)
    assert(byId.get(invalid.id as string)?.code === 'invalid_level', `非法项 code=${byId.get(invalid.id as string)?.code}`)
    assert(byId.get(fresh.id)?.dedupeKey === eventDedupeKey(fresh), '新事件 ACK 键不是服务端规范键')

    // Collector 语义：仅 persisted/duplicate 出队，rejected 出队但计入拒绝，可重试项保留
    const queuePath = resolve(DATA, 'f02-queue.json')
    const queue = new PersistentEventQueue({ path: queuePath, maxEvents: 100, overflow: 'drop-oldest' })
    queue.push([{ ...fresh, id: `${fresh.id}-b` }, { ...invalid, id: `${invalid.id}-b` } as EquipmentEvent])
    const transport = new HttpIngestTransport({ url: `http://127.0.0.1:${port}/api/v1/ingest`, token: 'p0052' })
    const collector = new Collector(
      {
        collectorId: 'p52',
        ingestUrl: `http://127.0.0.1:${port}/api/v1/ingest`,
        ingestToken: 'p0052',
        flushIntervalMs: 500,
        maxBatchSize: 50,
        retry: { maxAttempts: 1, baseDelayMs: 50, maxDelayMs: 100 },
        queue: { path: queuePath, maxEvents: 100, overflow: 'drop-oldest' },
        devices: [],
      },
      { queue, transport },
    )
    await collector.flushOnce()
    const queueAfter = collector.stats().queue.size
    const rejectedCount = collector.stats().rejectedEvents
    assert(queueAfter === 0, `混合批次后队列应清空，实际 ${queueAfter}`)
    assert(rejectedCount >= 1, `拒绝计数 ${rejectedCount}`)

    // 可重试：存储不可用 → 整批保留
    queue.push([sig('press03', 'press03.di01', 'DI-01', 1, t + 3000)])
    faults.storageUnavailable = true
    await collector.flushOnce()
    const retained = collector.stats().queue.size
    faults.storageUnavailable = false
    assert(retained === 1, `存储不可用时队列应保留 1 条，实际 ${retained}`)
    await collector.flushOnce()
    await collector.flushOnce()
    assert(collector.stats().queue.size === 0, '恢复后队列未排空')

    return `混合批次：duplicate/persisted/rejected 各 1；队列清空、拒绝计数 ${rejectedCount}；503 时保留 1 条并恢复`
  })
})

/* ================================================================== */
/* F03 迁移事务与锁                                                     */
/* ================================================================== */

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`${label} 超时 ${ms}ms（疑似连接自等待）`)), ms).unref?.()),
  ])
}

await scenario('F03-1', '连接池 max=1 时迁移可完成（无连接自等待）', async () => {
  const db = new PostgresDatabase(PG_URL, { max: 1 })
  try {
    await assertSafe(db)
    const result = await withTimeout(runMigrations(db), 30_000, 'max=1 迁移')
    const applied = await listAppliedMigrations(db)
    assert(applied.length >= 1, '迁移账本为空')
    return `max=1 迁移完成（applied=${result.applied.length}，账本 ${applied.length} 条）`
  } finally {
    await db.close()
  }
})

await scenario('F03-2', '并发迁移：无死锁、无重复版本记录、schema 一致', async () => {
  const a = new PostgresDatabase(PG_URL, { max: 2 })
  const b = new PostgresDatabase(PG_URL, { max: 2 })
  try {
    const [ra, rb] = await withTimeout(Promise.all([runMigrations(a), runMigrations(b)]), 40_000, '并发迁移')
    const ledger = await a.all<{ version: string; c: number }>(
      'SELECT version, COUNT(*)::int AS c FROM schema_migrations GROUP BY version',
    )
    const duplicated = ledger.filter((r) => Number(r.c) > 1)
    assert(duplicated.length === 0, `重复版本记录：${JSON.stringify(duplicated)}`)
    const expectedTables = [...parseSchemaTables(readFileSync(resolve(ROOT, 'server/db/schema.postgres.sql'), 'utf8')).keys()]
    const existing = new Set(
      (await a.all<{ tablename: string }>("SELECT tablename FROM pg_tables WHERE schemaname='public'")).map((r) => r.tablename),
    )
    const missing = expectedTables.filter((t) => !existing.has(t))
    assert(missing.length === 0, `缺表：${missing.join(',')}`)
    assert(expectedTables.length === 35, `schema 定义表数 ${expectedTables.length} ≠ 35`)
    return `两路并发完成（applied=${ra.applied.length}/${rb.applied.length}）；账本无重复；业务表 35`
  } finally {
    await a.close()
    await b.close()
  }
})

await scenario('F03-3', '迁移失败回滚：不记录成功版本，先前版本保持有效，可安全重试', async () => {
  const db = new PostgresDatabase(PG_URL, { max: 2 })
  try {
    await assertSafe(db)
    await runMigrations(db) // 确保基线存在

    const badVersion = `900_bad_${Date.now()}`
    const bad = {
      version: badVersion,
      name: '故意失败的迁移',
      up: async (tx: SqlDatabase) => {
        await tx.exec('CREATE TABLE IF NOT EXISTS p0052_should_rollback (id INT)')
        await tx.exec('SELECT * FROM table_that_does_not_exist_52') // 确定性 SQL 错误
      },
    }
    let failed = false
    try {
      await runMigrations(db, { migrations: [{ ...bad }] })
    } catch {
      failed = true
    }
    assert(failed, '坏迁移未抛出')
    const ledger = await listAppliedMigrations(db)
    assert(!ledger.some((m) => m.version === badVersion), '失败迁移被记录为成功')
    assert(ledger.some((m) => m.version === '001_baseline'), '基线记录丢失')
    const rolledBack = await db.get<{ c: number }>(
      "SELECT COUNT(*)::int AS c FROM information_schema.tables WHERE table_name='p0052_should_rollback'",
    )
    assert(Number(rolledBack?.c) === 0, '失败迁移的 DDL 未回滚')

    // 修复后重试：同一版本号可成功记录
    const good = {
      version: badVersion,
      name: '修复后的迁移',
      up: async (tx: SqlDatabase) => {
        await tx.exec('CREATE TABLE IF NOT EXISTS p0052_recovered (id INT)')
      },
    }
    const retry = await runMigrations(db, { migrations: [good] })
    assert(retry.applied.includes(badVersion), '重试未应用修复后的迁移')
    await db.exec('DROP TABLE IF EXISTS p0052_recovered')
    await db.run('DELETE FROM schema_migrations WHERE version = ?', [badVersion])
    return '坏迁移回滚（DDL 与账本均无残留）；修复后同一版本可成功应用'
  } finally {
    await db.close()
  }
})

await scenario('F03-4', '既有库升级：事实与账本不变，重复迁移无副作用', async () => {
  await resetTestDb()
  const db = await openDatabase(PG_URL)
  try {
    await assertSafe(db)
    const configs = (await import('../../../../src/mock/equipmentConfig')).DEFAULT_EQUIPMENT
    const repo = new Repository(db)
    await repo.upsertEquipment(configs, T0)
    const t = Date.now() - 300_000
    await new IngestionService(repo, configs).ingest(
      [sig('press01', 'press01.di01', 'DI-01', 1, t), sig('press01', 'press01.di01', 'DI-01', 0, t + 500)],
      { now: t + 1000 },
    )
    const before = await repo.counts()
    const idsBefore = await db.all<{ event_id: string; dedupe_key: string; observed_at_ms: number }>(
      'SELECT event_id, dedupe_key, observed_at_ms FROM signal_event ORDER BY event_id',
    )
    const ledgerBefore = await listAppliedMigrations(db)

    // 新增一个无害迁移（P005.3 之前的占位）
    const probeVersion = `002_probe_${Date.now()}`
    const probe = {
      version: probeVersion,
      name: 'P005.2 迁移探针（无害）',
      up: async (tx: SqlDatabase) => {
        await tx.exec('CREATE TABLE IF NOT EXISTS p0052_probe (id INT)')
      },
    }
    const first = await runMigrations(db, { migrations: [probe] })
    const second = await runMigrations(db, { migrations: [probe] })

    const after = await repo.counts()
    const idsAfter = await db.all<{ event_id: string; dedupe_key: string; observed_at_ms: number }>(
      'SELECT event_id, dedupe_key, observed_at_ms FROM signal_event ORDER BY event_id',
    )
    const ledgerAfter = await listAppliedMigrations(db)

    assert(first.applied.includes(probeVersion), '新迁移未应用')
    assert(second.applied.length === 0, '重复执行仍应用了迁移')
    assert(after.signal_event === before.signal_event, `事实数变化：${before.signal_event} → ${after.signal_event}`)
    assert(JSON.stringify(idsBefore) === JSON.stringify(idsAfter), '事件 ID/时间戳/幂等键被改变')
    assert(ledgerAfter.length === ledgerBefore.length + 1, '迁移账本未正确更新')
    await db.exec('DROP TABLE IF EXISTS p0052_probe')
    await db.run('DELETE FROM schema_migrations WHERE version = ?', [probeVersion])
    return `既有库：事实 ${after.signal_event} 条不变、ID/时间戳/幂等键一致；账本 ${ledgerBefore.length}→${ledgerAfter.length}；重复执行为空`
  } finally {
    await db.close()
  }
})

/* ================================================================== */
/* 汇总                                                               */
/* ================================================================== */

const passed = results.filter((r) => r.ok).length
const failed = results.filter((r) => !r.ok)
const md = [
  '# P005.2 审查修复验证记录（F01–F03）',
  '',
  `- 执行时间：${new Date().toISOString()}`,
  `- 结果：**${passed}/${results.length} 项通过**`,
  '- 复现命令：`npm run verify:p005.2`',
  '- 目标库：forgepulse_test（真实 PostgreSQL）',
  '',
  '| ID | 用例 | 结果 | 证据 |',
  '| --- | --- | --- | --- |',
  ...results.map((r) => `| ${r.id} | ${r.name} | ${r.ok ? '通过' : '**失败**'} | ${(r.detail || '').replace(/\|/g, '/')} |`),
  '',
].join('\n')
writeFileSync(resolve(ROOT, 'docs/p005-2-verification.md'), md, 'utf8')

console.log(`\n===== P005.2 验证 ${passed}/${results.length} 通过，${failed.length} 失败 =====`)
if (failed.length) console.log(failed.map((f) => `- ${f.id} ${f.name} :: ${f.detail}`).join('\n'))
process.exit(failed.length ? 1 : 0)
