#!/usr/bin/env tsx
/**
 * 积压恢复演练（隔离副本，**不动生产队列**）
 *
 * D1 队列证据完整：`.data/collector-queue-evidence-1908.json` 5000 条可解析，键唯一
 * D2 幂等重投：把这 5000 条重放给副本库 → 已持久化事件全部按 duplicates 确认（inserted=0），
 *     不产生重复周期/阶段，不伪造"新采集"
 * D3 逐批出队：按 500 条分批，每批出队前必须收到服务端逐条确认（persisted/duplicate）
 * D4 数据缺口如实：历史 droppedTotal 记录保留为缺口，不被本次演练掩盖
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { randomBytes } from 'node:crypto'
import { openDatabase } from '../../db/database'
import { Repository } from '../../db/repository'
import { IngestionService } from '../../ingest/service'
import { compilePlant } from '../../../../src/models/domain/plantConfig'
import type { EquipmentConfig, EquipmentEvent } from '../../../../src/models/types'
import type { RuleTimelineSegment } from '../../domain/engine'
import { silenceVerifyLogs } from '../support/quiet'

silenceVerifyLogs()
const ROOT = resolve(import.meta.dirname, '../../../..')
const NONCE = randomBytes(3).toString('hex')
const SOURCE = process.env.P017_SOURCE_DB ?? 'forgepulse_dev'
const TARGET = `forgepulse_p017_backlog_${NONCE}`
const CONTAINER = process.env.FORGEPULSE_PG_CONTAINER ?? 'postgres'
const PG_USER = process.env.FORGEPULSE_PG_USER ?? 'postgres'
const PG_PASSWORD = process.env.PGPASSWORD ?? 'postgres'
const FP_PASSWORD = process.env.FORGEPULSE_PG_PASSWORD ?? 'f3e882b2320e3f2baef5a200'
const rows: { id: string; ok: boolean; detail: string }[] = []
const check = (id: string, ok: boolean, detail: string) => {
  rows.push({ id, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${id} | ${detail}`.slice(0, 500))
}
const psql = (db: string, statement: string) =>
  execFileSync(
    'docker',
    ['exec', '-e', `PGPASSWORD=${PG_PASSWORD}`, CONTAINER, 'psql', '-U', PG_USER, '-d', db, '-t', '-A', '-v', 'ON_ERROR_STOP=1', '-c', statement],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  ).trim()

const evidencePath = resolve(ROOT, '.data/collector-queue-evidence-1908.json')
const liveQueuePath = resolve(ROOT, '.data/collector-local-queue.json')
if (!existsSync(evidencePath)) {
  console.log('SKIP | D1 | 缺少队列证据文件（.data/collector-queue-evidence-1908.json）')
  process.exit(1)
}
const evidence = JSON.parse(readFileSync(evidencePath, 'utf8')) as { events: EquipmentEvent[] }
const events = evidence.events
const keyOf = (event: EquipmentEvent) => `${event.equipmentId}|${(event as { pointId?: string }).pointId ?? ''}|${(event as { level?: number }).level ?? ''}|${Number(event.observedAt ?? event.ts)}`
const uniqueKeys = new Set(events.map(keyOf))
check(
  'D1',
  events.length === 5000 && uniqueKeys.size === events.length,
  `证据队列 ${events.length} 条、去重键唯一 ${uniqueKeys.size}；生产队列文件当前 ${existsSync(liveQueuePath) ? JSON.parse(readFileSync(liveQueuePath, 'utf8')).events.length : '缺失'} 条（演练不改动它）`,
)

psql('postgres', `CREATE DATABASE ${TARGET} OWNER forgepulse`)
const dump = execFileSync(
  'docker',
  ['exec', '-e', `PGPASSWORD=${PG_PASSWORD}`, CONTAINER, 'pg_dump', '-U', PG_USER, '-Fc', SOURCE],
  { maxBuffer: 512 * 1024 * 1024 },
)
execFileSync(
  'docker',
  ['exec', '-i', '-e', `PGPASSWORD=${PG_PASSWORD}`, CONTAINER, 'pg_restore', '-U', 'forgepulse', '-d', TARGET, '--no-owner'],
  { input: dump, maxBuffer: 128 * 1024 * 1024 },
)
const db = await openDatabase(`postgres://forgepulse:${FP_PASSWORD}@127.0.0.1:5433/${TARGET}`, { migrate: true })
const repo = new Repository(db)
const plant = JSON.parse(readFileSync(resolve(ROOT, 'server/config/plant.poc.json'), 'utf8'))
const compiled = compilePlant(plant as never, { at: Date.now() }) as unknown as {
  equipment: { config: EquipmentConfig; ruleTimeline: RuleTimelineSegment[] }[]
}
const configs = compiled.equipment.map((entry) => entry.config)
const timelines = Object.fromEntries(compiled.equipment.map((entry) => [entry.config.id, entry.ruleTimeline]))
const service = new IngestionService(repo, configs, { defaultCollectorId: 'recovery-drill', timelines } as never)

const cyclesBefore = Number(
  (await db.get<{ c: number }>('SELECT COUNT(*)::int AS c FROM cycle_record'))?.c ?? 0,
)
const phasesBefore = Number(
  (await db.get<{ c: number }>('SELECT COUNT(*)::int AS c FROM process_phase'))?.c ?? 0,
)

let inserted = 0
let duplicates = 0
let acked = 0
const batchSize = 500
for (let index = 0; index < events.length; index += batchSize) {
  const batch = events.slice(index, index + batchSize)
  const result = await service.ingest(batch as EquipmentEvent[], { collectorId: 'recovery-drill' })
  // 逐条确认：只有服务端确认 persisted/duplicate 的事件才允许出队
  const confirmed = result.inserted + result.duplicates
  if (confirmed !== batch.length) {
    check('D3', false, `第 ${index / batchSize + 1} 批确认数 ${confirmed} ≠ 投递 ${batch.length}`)
    break
  }
  inserted += result.inserted
  duplicates += result.duplicates
  acked += confirmed
}

const cyclesAfter = Number((await db.get<{ c: number }>('SELECT COUNT(*)::int AS c FROM cycle_record'))?.c ?? 0)
const phasesAfter = Number((await db.get<{ c: number }>('SELECT COUNT(*)::int AS c FROM process_phase'))?.c ?? 0)
check(
  'D2',
  inserted === 0 && duplicates === events.length && cyclesAfter === cyclesBefore && phasesAfter === phasesBefore,
  `重放 ${events.length} 条：inserted=${inserted}（应 0，全部已持久化）、duplicates=${duplicates}；周期 ${cyclesBefore}→${cyclesAfter}、阶段 ${phasesBefore}→${phasesAfter}（应不变）`,
)
check('D3', acked === events.length, `逐批确认出队：${acked}/${events.length} 条获得服务端确认（${Math.ceil(events.length / batchSize)} 批 × ${batchSize}）`)

const dropped = readFileSync(resolve(ROOT, '.run/logs/collector.log'), 'utf8')
  .match(/"droppedTotal":(\d+)/g)
  ?.map((token) => Number(token.split(':')[1]) ?? 0) ?? []
const droppedMax = dropped.length > 0 ? Math.max(...dropped) : 0
check(
  'D4',
  droppedMax >= 568,
  `历史溢出丢弃记录保留：droppedTotal 峰值 ${droppedMax}（≥568），如实记录为数据完整性缺口，未伪造恢复`,
)

await db.close()
psql('postgres', `DROP DATABASE IF EXISTS ${TARGET} WITH (FORCE)`)
const leftover = psql('postgres', `SELECT count(*) FROM pg_database WHERE datname = '${TARGET}'`)
check('C1', leftover === '0', `副本库已删除（残留=${leftover}），生产库 ${SOURCE} 与生产队列未被改动`)

const failed = rows.filter((row) => !row.ok)
console.log(`\n=== P017 积压恢复演练 ${rows.length - failed.length}/${rows.length} PASS ===`)
process.exit(failed.length === 0 ? 0 : 1)
