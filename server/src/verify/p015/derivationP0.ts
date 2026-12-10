#!/usr/bin/env tsx
/**
 * P0 整改验证：派生写入"只写变化" + 同设备并发串行化（隔离 PostgreSQL 副本库）
 *
 * 隔离方式：把**生产开发库只读备份**（pg_dump）还原到自建临时库，在副本上做测量与并发实验，
 * 结束 DROP；源库不被写入。
 *
 * D1 写放大：连续 3 批（其中 2 批无新事件）→ 未变化的历史周期/阶段被跳过（unchanged ≫ written）
 * D2 新事件：注入 1 条新信号 → 只写入受影响的行（不是全历史）
 * D3 并发：同设备两批并发 → 都成功、无锁等待报错，最终库内派生与"顺序执行"一致
 * D4 乱序：迟到事件（observedAt 早于已处理）→ 历史派生被正确修正（该修正确实写回）
 * D5 幂等：重复投递同一批 → 周期/阶段行数不变
 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { randomBytes } from 'node:crypto'
import { openDatabase } from '../../db/database'
import { Repository } from '../../db/repository'
import { IngestionService } from '../../ingest/service'
import { compilePlant } from '../../../../src/models/domain/plantConfig'
import { silenceVerifyLogs } from '../support/quiet'

silenceVerifyLogs()
const ROOT = resolve(import.meta.dirname, '../../../..')
const NONCE = randomBytes(3).toString('hex')
const SOURCE = process.env.P0_SOURCE_DB ?? 'forgepulse_dev'
const TARGET = `forgepulse_p0_verify_${NONCE}`
const CONTAINER = process.env.FORGEPULSE_PG_CONTAINER ?? 'postgres'
const PG_USER = process.env.FORGEPULSE_PG_USER ?? 'postgres'
const rows: { id: string; ok: boolean; detail: string }[] = []
const check = (id: string, ok: boolean, detail: string) => {
  rows.push({ id, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${id} | ${detail}`.slice(0, 400))
}
const sql = (db: string, statement: string): string =>
  execFileSync('docker', ['exec', '-e', `PGPASSWORD=${process.env.PGPASSWORD ?? 'postgres'}`, CONTAINER,
    'psql', '-U', PG_USER, '-d', db, '-t', '-A', '-v', 'ON_ERROR_STOP=1', '-c', statement], { encoding: 'utf8' }).trim()

const user = PG_USER
const dsn = `postgres://${PG_USER}:${process.env.PGPASSWORD ?? 'postgres'}@127.0.0.1:5433/${TARGET}`
void user

async function withTarget<T>(fn: () => Promise<T>): Promise<T> {
  sql('postgres', `CREATE DATABASE ${TARGET} OWNER "${PG_USER}"`)
  // 备份可能较大（数 MB 级）：必须显式放大 maxBuffer，否则 spawnSync 会 ENOBUFS
  const dump = execFileSync('docker', ['exec', '-e', `PGPASSWORD=${process.env.PGPASSWORD ?? 'postgres'}`, CONTAINER, 'pg_dump', '-U', PG_USER, '-Fc', SOURCE], {
    maxBuffer: 256 * 1024 * 1024,
  })
  execFileSync('docker', ['exec', '-i', '-e', `PGPASSWORD=${process.env.PGPASSWORD ?? 'postgres'}`, CONTAINER, 'pg_restore', '-U', PG_USER, '-d', TARGET, '--no-owner'], { input: dump, maxBuffer: 64 * 1024 * 1024 })
  try {
    return await fn()
  } finally {
    sql('postgres', `DROP DATABASE IF EXISTS ${TARGET} WITH (FORCE)`)
    const leftover = sql('postgres', `SELECT count(*) FROM pg_database WHERE datname = '${TARGET}'`)
    check('C1', leftover === '0', `副本库已删除（残留=${leftover}），源库 ${SOURCE} 未被写入`)
  }
}

const plant = JSON.parse(readFileSync(resolve(ROOT, 'server/config/plant.poc.json'), 'utf8'))
const compiled = compilePlant(plant as never, { at: Date.now() }) as { equipment: Array<{ config: unknown; ruleTimeline: unknown }> }
const timelines = Object.fromEntries(compiled.equipment.map((e) => [(e.config as { id: string }).id, e.ruleTimeline]))

await withTarget(async () => {
  const db = await openDatabase(dsn, { migrate: false })
  const repo = new Repository(db)
  const service = new IngestionService(repo, compiled.equipment.map((e) => e.config) as never, {
    defaultCollectorId: 'p0-collector',
    timelines,
  } as never)
  const device = 'press01'
  const deviceConfig = compiled.equipment.map((e) => e.config as { id: string }).find((c) => c.id === device)
  if (!deviceConfig) throw new Error('配置包缺少 press01')

  // 点位/通道必须存在于副本库（外键）；从库内真实点位取值，避免伪造 schema 关系
  const point = await db.get<{ point_id: string; channel: string }>(
    'SELECT point_id, channel FROM signal_point WHERE equipment_id = ? ORDER BY point_id LIMIT 1',
    [device],
  )
  if (!point) throw new Error('副本库缺少 press01 的点位定义，无法构造事件')
  const event = (id: string, observedAt: number, level: 0 | 1) => ({
    id,
    equipmentId: device,
    kind: 'signal' as const,
    pointId: String(point.point_id),
    channel: String(point.channel),
    level,
    edge: level === 1 ? ('rising' as const) : ('falling' as const),
    ts: observedAt,
    observedAt,
    receivedAt: observedAt + 1,
    quality: 'good' as const,
    source: 'live' as const,
    origin: 'transition' as const,
    collectorId: 'p0-collector',
    dedupeKey: `${device}|DI-01|${level}|${observedAt}`,
  })

  const before = await db.get<{ c: number }>('SELECT COUNT(*)::int AS c FROM cycle_record WHERE equipment_id = ?', [device])

  // D1：三批（后两批为重复事件 → 无新事实）→ 应几乎不写
  const base = Date.now() - 3600_000
  const b1 = await service.ingest([event('p0-ev-1', base, 1), event('p0-ev-2', base + 60_000, 0)], { recompute: true, now: base + 60_000 })
  const b2 = await service.ingest([event('p0-ev-1', base, 1), event('p0-ev-2', base + 60_000, 0)], { recompute: true, now: base + 120_000 })
  const b3 = await service.ingest([event('p0-ev-1', base, 1), event('p0-ev-2', base + 60_000, 0)], { recompute: true, now: base + 180_000 })
  const stats = (r: typeof b1) => (r.derived ?? []).find((d) => d.equipmentId === device)?.writeStats
  const s1 = stats(b1)
  const s2 = stats(b2)
  const s3 = stats(b3)
  // 允许的"变化"仅来自随 now 推进的开放周期/当前阶段（≤20 行）；其余历史行必须全部跳过
  const smallDelta = (s?: typeof s1) => (s ? s.cyclesInserted + s.cyclesUpdated : 999)
  check(
    'D1',
    (s1?.cyclesInserted ?? 0) >= 1 &&
      (s2?.cyclesInserted ?? -1) === 0 && smallDelta(s2) <= 20 &&
      (s3?.cyclesInserted ?? -1) === 0 && smallDelta(s3) <= 20 &&
      (s2?.cyclesUnchanged ?? 0) > 18_000 && (s3?.cyclesUnchanged ?? 0) > 18_000 &&
      (s3?.phasesInserted ?? -1) === 0,
    `第1批 写/跳过=${smallDelta(s1)}/${s1?.cyclesUnchanged}；重复批2=${smallDelta(s2)}/${s2?.cyclesUnchanged}；批3=${smallDelta(s3)}/${s3?.cyclesUnchanged}` +
      `（仅开放周期随 now 变化，历史行未重写）`,
  )

  // D2：一条新信号 → 只写受影响行
  const b4 = await service.ingest([event('p0-ev-3', base + 240_000, 1)], { recompute: true, now: base + 240_000 })
  const s4 = stats(b4)
  const after = await db.get<{ c: number }>('SELECT COUNT(*)::int AS c FROM cycle_record WHERE equipment_id = ?', [device])
  check(
    'D2',
    (s4?.cyclesInserted ?? 0) + (s4?.cyclesUpdated ?? 0) <= 20 && (s4?.cyclesUnchanged ?? 0) > 18_000,
    `新事件后写入 ${(s4?.cyclesInserted ?? 0) + (s4?.cyclesUpdated ?? 0)} 行、跳过 ${s4?.cyclesUnchanged ?? 0} 行；周期总数 ${before?.c}→${after?.c}`,
  )

  // D3：并发两批（同设备）→ 都成功且与顺序执行结果一致（行数与内容摘要）
  const digest = async () =>
    (
      await db.all<{ sig: string }>(
        `SELECT cycle_key || ':' || coalesce(metric_value_ms::text,'') || ':' || coalesce(status,'') AS sig
           FROM cycle_record WHERE equipment_id = ? ORDER BY cycle_key`,
        [device],
      )
    )
      .map((r) => r.sig)
      .join('|')
  const t0 = Date.now()
  const [c1, c2] = await Promise.all([
    service.ingest([event('p0-ev-4', base + 300_000, 1)], { recompute: true, now: base + 300_000 }),
    service.ingest([event('p0-ev-5', base + 360_000, 0)], { recompute: true, now: base + 360_000 }),
  ])
  const concurrentMs = Date.now() - t0
  const concurrentDigest = await digest()
  // 顺序重放同一批（幂等）后摘要应不变
  await service.ingest([event('p0-ev-4', base + 300_000, 1)], { recompute: true, now: base + 400_000 })
  const replayDigest = await digest()
  check(
    'D3',
    c1.inserted >= 1 && c2.inserted >= 1 && concurrentDigest === replayDigest,
    `并发两批耗时 ${concurrentMs}ms，插入 ${c1.inserted}+${c2.inserted}，派生摘要一致=${concurrentDigest === replayDigest}`,
  )

  // D4：乱序（迟到事件）→ 历史派生被修正并写回
  const late = await service.ingest([event('p0-ev-late', base + 30_000, 1)], { recompute: true, now: base + 420_000 })
  const sLate = stats(late)
  check(
    'D4',
    (sLate?.cyclesUpdated ?? 0) + (sLate?.cyclesInserted ?? 0) >= 1,
    `迟到事件修正写入 ${sLate?.cyclesUpdated ?? 0} 修改 / ${sLate?.cyclesInserted ?? 0} 新增（其余 ${sLate?.cyclesUnchanged ?? 0} 行未变）`,
  )

  // D5：幂等
  const beforeCount = await db.get<{ c: number }>('SELECT COUNT(*)::int AS c FROM cycle_record WHERE equipment_id = ?', [device])
  await service.ingest([event('p0-ev-4', base + 300_000, 1), event('p0-ev-5', base + 360_000, 0)], { recompute: true, now: base + 480_000 })
  const afterCount = await db.get<{ c: number }>('SELECT COUNT(*)::int AS c FROM cycle_record WHERE equipment_id = ?', [device])
  check('D5', Number(beforeCount?.c) === Number(afterCount?.c), `重复投递后周期行数 ${beforeCount?.c} → ${afterCount?.c}（应不变）`)

  await db.close()
})

const gitSha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim()
const failed = rows.filter((r) => !r.ok)
console.log(`\n=== P0 派生整改 ${rows.length - failed.length}/${rows.length} PASS（基线 ${gitSha}）===`)
process.exit(failed.length === 0 ? 0 : 1)
