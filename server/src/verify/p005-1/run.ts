import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { openDatabase, type SqlDatabase } from '../../db/database'
import { runMigrations, listAppliedMigrations } from '../../db/migrations'
import { Repository } from '../../db/repository'
import { IngestionService } from '../../ingest/service'
import { createApiServer } from '../../api/server'
import { EventHub } from '../../api/hub'
import { compilePlant } from '../../../../src/models/domain/plantConfig'
import { signalDedupeKey } from '../../../../src/models/contract'
import type { SignalEvent } from '../../../../src/models/types'
import { buildMultiPlant, T0 } from '../p004/fixtures'

import { silenceVerifyLogs } from '../support/quiet'

silenceVerifyLogs()

/**
 * P005.1 审查修复验证（R01–R06）
 * 复现：npm run verify:p005.1
 */

const ROOT = resolve(import.meta.dirname, '../../../..')

function loadPgUrl(key: string): string {
  if (process.env[key]) return process.env[key]!
  const env = readFileSync(resolve(ROOT, '.env.pg'), 'utf8')
  const line = env.split('\n').find((l) => l.startsWith(`${key}=`))
  if (!line) throw new Error(`缺少 ${key}`)
  return line.slice(key.length + 1).trim()
}

const PG_URL = loadPgUrl('FORGEPULSE_PG_URL')
const PG_DEV_URL = loadPgUrl('FORGEPULSE_PG_DEV_URL')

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

/** 与生产同源的护栏（R01）：只允许 forgepulse_test */
async function assertSafeTestDatabase(db: SqlDatabase): Promise<string> {
  const row = await db.get<{ database: string }>('SELECT current_database() AS database')
  const name = row?.database ?? ''
  if (name !== 'forgepulse_test') {
    throw new Error(`拒绝执行：当前数据库 "${name}" 不是 forgepulse_test`)
  }
  return name
}

async function truncateTestDb(db: SqlDatabase): Promise<void> {
  await assertSafeTestDatabase(db)
  const rows = await db.all<{ tablename: string }>(
    "SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename <> 'schema_migrations'",
  )
  if (rows.length === 0) return
  await db.exec(`TRUNCATE TABLE ${rows.map((r) => `"${r.tablename}"`).join(', ')} RESTART IDENTITY CASCADE`)
}

async function pgCtx(): Promise<{ db: SqlDatabase; repo: Repository; close: () => Promise<void> }> {
  const db = await openDatabase(PG_URL)
  await truncateTestDb(db)
  return { db, repo: new Repository(db), close: () => db.close() }
}

let seq = 0
function sig(equipmentId: string, pointId: string, channel: string, level: 0 | 1, ts: number, overrides: Partial<SignalEvent> = {}): SignalEvent {
  seq += 1
  const edge = level === 1 ? 'rising' : 'falling'
  return {
    id: `p51-${seq}-${equipmentId}-${channel}-${ts}`,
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
    ...overrides,
  }
}

function fixturePath(name: string): string {
  return resolve(ROOT, `.data/p005-1/${name}`)
}

function rmFixture(name: string): void {
  for (const suffix of ['', '-wal', '-shm']) rmSync(`${fixturePath(name)}${suffix}`, { force: true })
}

/* ================================================================== */
/* R01 测试库安全护栏                                                  */
/* ================================================================== */

await scenario('R01-1', '错误数据库 URL 被预检拒绝，且不清理任何数据', async () => {
  // 在 dev 库放一个哨兵表，证明子进程没有对它做任何破坏
  const dev = await openDatabase(PG_DEV_URL)
  await dev.exec('DROP TABLE IF EXISTS p0051_sentinel')
  await dev.exec('CREATE TABLE IF NOT EXISTS p0051_sentinel (id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, note TEXT)')
  await dev.run('INSERT INTO p0051_sentinel (note) VALUES (?)', ['keep-me'])
  const before = await dev.get<{ c: number }>('SELECT COUNT(*)::int AS c FROM p0051_sentinel')
  await dev.close()

  const child = spawnSync(process.execPath, ['--import', 'tsx', 'server/src/verify/p005/run.ts'], {
    cwd: ROOT,
    env: { ...process.env, FORGEPULSE_PG_URL: PG_DEV_URL },
    encoding: 'utf8',
    timeout: 60_000,
  })
  assert(child.status === 2, `错误 URL 应以退出码 2 终止，实际 ${child.status}`)
  assert(/拒绝执行/.test(`${child.stdout}${child.stderr}`), '缺少拒绝信息')

  const devAfter = await openDatabase(PG_DEV_URL)
  const after = await devAfter.get<{ c: number }>('SELECT COUNT(*)::int AS c FROM p0051_sentinel')
  await devAfter.exec('DROP TABLE IF EXISTS p0051_sentinel')
  await devAfter.close()
  assert(Number(before?.c) === 1 && Number(after?.c) === 1, `dev 库哨兵表被破坏：${before?.c} → ${after?.c}`)

  return `退出码 ${child.status}、拒绝信息已输出；dev 库哨兵数据保持 1 行`
})

await scenario('R01-2', '测试库内每次 setup 都重新校验数据库身份', async () => {
  const db = await openDatabase(PG_URL)
  const name = await assertSafeTestDatabase(db)
  // 非测试库必须抛错
  const dev = await openDatabase(PG_DEV_URL)
  let rejected = false
  try {
    await assertSafeTestDatabase(dev)
  } catch {
    rejected = true
  }
  await dev.close()
  await db.close()
  assert(rejected, 'dev 库未被拒绝')
  return `测试库 ${name} 通过；dev 库被拒绝`
})

/* ================================================================== */
/* R02 规则时间线正式接线                                              */
/* ================================================================== */

await scenario('R02-1', '正式 API 摄入后，跨规则版本周期按各自版本归属', async () => {
  const ctx = await pgCtx()
  const now = Date.now()
  const switchAt = now - 3_600_000
  const plant = buildMultiPlant()
  // 把 press03 的规则切换点移动到"1 小时前"，保证事件在 API 允许的时间窗内
  plant.equipmentRuleBindings = plant.equipmentRuleBindings.map((b) => {
    if (b.equipmentId !== 'press03') return b
    return b.ruleVersionId === 'PRESS-RULE-v1'
      ? { ...b, effectiveFrom: T0, effectiveTo: switchAt }
      : { ...b, effectiveFrom: switchAt, effectiveTo: null }
  })
  const compiled = compilePlant(plant, { at: now })
  const configs = compiled.equipment.map((c) => c.config)
  const timelines = Object.fromEntries(compiled.equipment.map((c) => [c.config.id, c.ruleTimeline]))
  await ctx.repo.upsertEquipment(configs, now)

  const hub = new EventHub()
  const service = new IngestionService(ctx.repo, configs, { timelines, onPersisted: (e) => hub.publish(e) })
  const api = createApiServer({ repo: ctx.repo, service, configs, hub, ingest: { token: 't' }, port: 0, heartbeatMs: 2000 })
  const port = await api.listen()

  const mk = (ts: number, tag: string): SignalEvent[] => [
    sig('press03', 'press03.di01', 'DI-01', 1, ts, { id: `api-${tag}-1` }),
    sig('press03', 'press03.di02', 'DI-02', 1, ts + 900, { id: `api-${tag}-2` }),
    sig('press03', 'press03.di02', 'DI-02', 0, ts + 1400, { id: `api-${tag}-3` }),
    sig('press03', 'press03.di01', 'DI-01', 0, ts + 1750, { id: `api-${tag}-4` }),
  ]
  const events = [...mk(now - 5_400_000, 'v1'), ...mk(now - 1_200_000, 'v2')]
  const res = await fetch(`http://127.0.0.1:${port}/api/v1/ingest`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer t' },
    body: JSON.stringify({ collectorId: 'p005-1', events }),
  })
  const body = (await res.json()) as { data?: { inserted: number } }
  assert(res.status === 200 && body.data?.inserted === 8, `API 摄入失败：${res.status} ${JSON.stringify(body)}`)

  const cyclesRes = await fetch(`http://127.0.0.1:${port}/api/v1/cycles?equipmentId=press03`)
  const cyclesBody = (await cyclesRes.json()) as { data: { startedAt: { epochMs: number }; ruleVersion: string }[] }
  const early = cyclesBody.data.find((c) => c.startedAt.epochMs < switchAt)
  const late = cyclesBody.data.find((c) => c.startedAt.epochMs >= switchAt)
  assert(
    early?.ruleVersion === 'PRESS-RULE-v1',
    `早期周期版本 ${early?.ruleVersion}；cycles=${JSON.stringify(cyclesBody.data.map((c) => [c.startedAt.epochMs - now, c.ruleVersion]))}`,
  )
  assert(late?.ruleVersion === 'PRESS-RULE-v2', `晚期周期版本 ${late?.ruleVersion}`)

  // 模拟重启：全新 service（同样 timelines）重算，版本不得漂移
  const restarted = new IngestionService(ctx.repo, configs, { timelines })
  await restarted.recompute(configs.find((c) => c.id === 'press03')!, now)
  const cyclesAfter = await restarted.listCycles({ equipmentId: 'press03' })
  const earlyAfter = cyclesAfter.find((c) => c.startAt < switchAt)!
  const lateAfter = cyclesAfter.find((c) => c.startAt >= switchAt)!
  assert(earlyAfter.ruleVersion === 'PRESS-RULE-v1' && lateAfter.ruleVersion === 'PRESS-RULE-v2', '重启重算后版本漂移')

  await api.close()
  await ctx.close()
  return `API 摄入 8 条；周期 v1/v2 正确；重启重算后仍为 v1/v2`
})

/* ================================================================== */
/* R03 服务端幂等键权威化                                              */
/* ================================================================== */

await scenario('R03-1', '不同事实使用相同伪造 dedupeKey 不会被错误合并', async () => {
  const ctx = await pgCtx()
  try {
    const { DEFAULT_EQUIPMENT } = await import('../../../../src/mock/equipmentConfig')
    await ctx.repo.upsertEquipment(DEFAULT_EQUIPMENT, T0)
    const service = new IngestionService(ctx.repo, DEFAULT_EQUIPMENT)
    const t = Date.now() - 60_000
    const forged = 'forged-key-1'

    // 两条**不同事实**（不同点位/不同时间）却携带同一个客户端 dedupeKey
    const a = sig('press01', 'press01.di01', 'DI-01', 1, t, { dedupeKey: forged })
    const b = sig('press01', 'press01.di02', 'DI-02', 1, t + 900, { dedupeKey: forged })
    const res = await service.ingest([a, b], { now: t + 2000 })
    assert(res.inserted === 2, `两条不同事实应都写入，实际 inserted=${res.inserted}`)
    const count = (await ctx.repo.counts()).signal_event
    assert(count === 2, `库中事实 ${count} ≠ 2`)
    return `伪造同键的两条事实 → 均入库（2 条），未被合并`
  } finally {
    await ctx.close()
  }
})

await scenario('R03-2', '同一事实换用不同客户端 dedupeKey，仍被识别为重复', async () => {
  const ctx = await pgCtx()
  try {
    const { DEFAULT_EQUIPMENT } = await import('../../../../src/mock/equipmentConfig')
    await ctx.repo.upsertEquipment(DEFAULT_EQUIPMENT, T0)
    const service = new IngestionService(ctx.repo, DEFAULT_EQUIPMENT)
    const t = Date.now() - 50_000
    const fact = sig('press02', 'press02.di01', 'DI-01', 1, t)

    const first = await service.ingest([fact], { now: t + 1000 })
    const replay = await service.ingest([{ ...fact, dedupeKey: 'another-forged-key' }], { now: t + 2000 })
    assert(first.inserted === 1, `首投 inserted=${first.inserted}`)
    assert(replay.inserted === 0 && replay.duplicates === 1, `重投应重复：${JSON.stringify({ i: replay.inserted, d: replay.duplicates })}`)
    const count = (await ctx.repo.counts()).signal_event
    assert(count === 1, `库中事实 ${count} ≠ 1`)
    return `同一事实换键重投 → duplicates=1，库中仍 1 条`
  } finally {
    await ctx.close()
  }
})

/* ================================================================== */
/* R04 事实与批次账本事务一致                                          */
/* ================================================================== */

class FailingLedgerRepository extends Repository {
  async recordBatch(): Promise<void> {
    throw new Error('模拟批次账本写入失败')
  }
}

await scenario('R04-1', '批次账本写入失败 → 事实一并回滚', async () => {
  const ctx = await pgCtx()
  try {
    const { DEFAULT_EQUIPMENT } = await import('../../../../src/mock/equipmentConfig')
    await ctx.repo.upsertEquipment(DEFAULT_EQUIPMENT, T0)
    const failing = new FailingLedgerRepository(ctx.db)
    const service = new IngestionService(failing, DEFAULT_EQUIPMENT)
    const t = Date.now() - 40_000

    let failed = false
    try {
      await service.ingest([sig('press01', 'press01.di01', 'DI-01', 1, t)], { now: t + 1000 })
    } catch (err) {
      failed = /批次账本/.test(String(err))
    }
    assert(failed, '账本失败未向上抛出')
    const counts = await ctx.repo.counts()
    assert(counts.signal_event === 0, `事实未回滚：${counts.signal_event} 条`)
    assert(counts.ingest_batch === 0, `账本残留：${counts.ingest_batch} 条`)
    return '账本失败 → 事实 0 条、账本 0 条（同一事务回滚）'
  } finally {
    await ctx.close()
  }
})

await scenario('R04-2', '事务提交后重投仍幂等（ACK 契约不变）', async () => {
  const ctx = await pgCtx()
  try {
    const { DEFAULT_EQUIPMENT } = await import('../../../../src/mock/equipmentConfig')
    await ctx.repo.upsertEquipment(DEFAULT_EQUIPMENT, T0)
    const service = new IngestionService(ctx.repo, DEFAULT_EQUIPMENT)
    const t = Date.now() - 30_000
    const fact = sig('press03', 'press03.di01', 'DI-01', 1, t)
    const first = await service.ingest([fact], { now: t + 1000 })
    const second = await service.ingest([fact], { now: t + 2000 })
    const counts = await ctx.repo.counts()
    assert(first.inserted === 1 && second.duplicates === 1, `ACK 语义变化：${JSON.stringify({ first, second: second.duplicates })}`)
    assert(counts.signal_event === 1, `事实 ${counts.signal_event}`)
    assert(counts.ingest_batch === 2, `账本记录 ${counts.ingest_batch}（两次投递都应有账本）`)
    return `首投 1 条事实 + 1 条账本；重投 duplicates=1 且新增 1 条账本`
  } finally {
    await ctx.close()
  }
})

/* ================================================================== */
/* R05 版本化迁移                                                      */
/* ================================================================== */

await scenario('R05-1', '全新库：迁移账本记录基线，重复执行为空操作', async () => {
  rmFixture('fresh.sqlite')
  const db = await openDatabase(fixturePath('fresh.sqlite'))
  const applied = await listAppliedMigrations(db)
  const result = await runMigrations(db)
  const after = await listAppliedMigrations(db)
  await db.close()
  assert(applied.some((m) => m.version === '001_baseline'), `账本缺少基线：${JSON.stringify(applied)}`)
  assert(new Set(applied.map((m) => m.version)).size === applied.length, '账本存在重复版本')
  assert(result.applied.length === 0, `重复迁移仍执行了 ${result.applied.join(',')}`)
  assert(after.length === applied.length, '重复迁移产生了新记录')
  return `账本 ${applied.length} 条（含基线）；二次迁移 applied=0（幂等）`
})

await scenario('R05-2', '既有库（有业务表、无账本）：登记基线且事实不丢', async () => {
  rmFixture('legacy.sqlite')
  const path = fixturePath('legacy.sqlite')
  // 模拟 P004/P005 早期建的库：直接执行 schema，不经过迁移器
  const raw = await openDatabase(path, { migrate: false })
  const schema = readFileSync(resolve(ROOT, 'server/db/schema.sqlite.sql'), 'utf8')
  await raw.exec(schema)
  const { DEFAULT_EQUIPMENT } = await import('../../../../src/mock/equipmentConfig')
  const repo = new Repository(raw)
  await repo.upsertEquipment(DEFAULT_EQUIPMENT, T0)
  const t = Date.now() - 20_000
  await new IngestionService(repo, DEFAULT_EQUIPMENT).ingest([sig('press01', 'press01.di01', 'DI-01', 1, t)], { now: t + 1000 })
  const before = (await repo.counts()).signal_event
  await raw.close()

  const db = await openDatabase(path)
  const applied = await listAppliedMigrations(db)
  const repo2 = new Repository(db)
  const after = (await repo2.counts()).signal_event
  const tables = await db.get<{ c: number }>("SELECT COUNT(*) AS c FROM sqlite_master WHERE type='table' AND name='schema_migrations'")
  await db.close()

  assert(Number(tables?.c) === 1, '未创建 schema_migrations')
  assert(applied.some((a) => a.version === '001_baseline' && a.baseline), `未识别既有库基线：${JSON.stringify(applied)}`)
  assert(after === before && after === 1, `事实丢失：${before} → ${after}`)
  return `既有库登记 baseline=true；事实 ${after} 条保留`
})

await scenario('R05-3', '并发迁移不产生重复记录且不报错', async () => {
  rmFixture('concurrent.sqlite')
  const path = fixturePath('concurrent.sqlite')
  const a = await openDatabase(path, { migrate: false })
  const b = await openDatabase(path, { migrate: false })
  const results2 = await Promise.all([runMigrations(a), runMigrations(b)])
  const applied = await listAppliedMigrations(a)
  await a.close()
  await b.close()
  assert(applied.filter((m) => m.version === '001_baseline').length === 1, `基线记录重复：${JSON.stringify(applied)}`)
  return `两路并发迁移 → 基线记录 1 条（applied=${results2.map((r) => r.applied.length).join('/')}）`
})

/* ================================================================== */
/* R06 正式配置启动保护                                                */
/* ================================================================== */

function runServer(env: Record<string, string>, waitMs = 6000): Promise<{ code: number | null; output: string }> {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'server/src/api/index.ts'], {
      cwd: ROOT,
      env: { ...process.env, ...env },
    })
    let output = ''
    child.stdout.on('data', (d) => (output += String(d)))
    child.stderr.on('data', (d) => (output += String(d)))
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
    }, waitMs)
    child.on('exit', (code) => {
      clearTimeout(timer)
      resolvePromise({ code, output })
    })
  })
}

await scenario('R06-1', 'PostgreSQL 未提供 PLANT_CONFIG → 拒绝启动', async () => {
  const res = await runServer({ DATABASE_URL: PG_URL, PORT: '8193', INGEST_TOKEN: 't' })
  assert(res.code === 1, `应以退出码 1 退出，实际 ${res.code}`)
  assert(/必须显式提供 PLANT_CONFIG/.test(res.output), `缺少拒绝信息：${res.output.slice(0, 200)}`)
  return `退出码 1，提示需提供 PLANT_CONFIG`
})

await scenario('R06-2', 'PostgreSQL 演示模式（FORGEPULSE_DEMO=1）可启动', async () => {
  const res = await runServer({ DATABASE_URL: PG_URL, PORT: '8194', INGEST_TOKEN: 't', FORGEPULSE_DEMO: '1' }, 6000)
  assert(res.code === null || res.code === 0, `演示模式未能运行：exit=${res.code} ${res.output.slice(0, 120)}`)
  assert(/演示模式/.test(res.output) || /API 已启动/.test(res.output), `缺少启动日志：${res.output.slice(0, 200)}`)
  return '演示模式成功启动（并打印警告）'
})

await scenario('R06-3', 'SQLite 本地开发无需 PLANT_CONFIG（保留演示便利）', async () => {
  rmFixture('server-demo.sqlite')
  const res = await runServer(
    { P002_DB: fixturePath('server-demo.sqlite'), PORT: '8195', INGEST_TOKEN: 't' },
    6000,
  )
  assert(res.code === null || res.code === 0, `SQLite 启动失败：${res.output.slice(0, 200)}`)
  assert(/API 已启动/.test(res.output), '缺少启动日志')
  return 'SQLite 无配置也能启动（演示默认）'
})

/* ================================================================== */
/* 汇总                                                               */
/* ================================================================== */

const passed = results.filter((r) => r.ok).length
const failed = results.filter((r) => !r.ok)
const md = [
  '# P005.1 审查修复验证记录（R01–R06）',
  '',
  `- 执行时间：${new Date().toISOString()}`,
  `- 结果：**${passed}/${results.length} 项通过**`,
  '- 复现命令：`npm run verify:p005.1`',
  '',
  '| ID | 用例 | 结果 | 证据 |',
  '| --- | --- | --- | --- |',
  ...results.map((r) => `| ${r.id} | ${r.name} | ${r.ok ? '通过' : '**失败**'} | ${(r.detail || '').replace(/\|/g, '/')} |`),
  '',
].join('\n')
writeFileSync(resolve(ROOT, 'docs/p005-1-verification.md'), md, 'utf8')

console.log(`\n===== P005.1 验证 ${passed}/${results.length} 通过，${failed.length} 失败 =====`)
if (failed.length) console.log(failed.map((f) => `- ${f.id} ${f.name} :: ${f.detail}`).join('\n'))
process.exit(failed.length ? 1 : 0)
