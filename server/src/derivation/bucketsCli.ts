#!/usr/bin/env tsx
/**
 * 显式补算 15 分钟统计桶（不在采集热路径上做无界回填）。
 *
 *   npm run derive:buckets -- --equipment press01 --from 2026-12-01T00:00:00Z --to 2026-12-02T00:00:00Z
 *   npm run derive:buckets -- --all --from <ms> --to <ms>
 *
 * 说明：执行器每次任务只重算有限窗口（2 天）；历史回填/时钟偏移造成的更早区间由本命令显式补齐，
 * 桶里只写"可合并基础量"，与 OEE 百分比无关。
 */
import { openDatabase } from '../db/database'
import { createLogger, setRootLogger } from '../observability/logger'
import { computeBuckets, loadBuckets, upsertBuckets } from './buckets'

setRootLogger(createLogger({ service: 'cli' }))
function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`)
  return index >= 0 ? process.argv[index + 1] : undefined
}

const dsn = process.env.DATABASE_URL ?? ''
if (!dsn) {
  console.error('缺少 DATABASE_URL')
  process.exit(2)
}
const fromMs = Number(arg('from') ?? NaN)
const toMs = Number(arg('to') ?? NaN)
if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) {
  console.error('需要 --from <ms> --to <ms>（左闭右开，to > from）')
  process.exit(2)
}

const db = await openDatabase(dsn, { migrate: true })
const all = process.argv.includes('--all')
const requested = (arg('equipment') ?? '').split(',').map((v) => v.trim()).filter(Boolean)
const ids = all
  ? (await db.all<{ equipment_id: string }>('SELECT equipment_id FROM equipment ORDER BY equipment_id')).map((row) => String(row.equipment_id))
  : requested
if (ids.length === 0) {
  console.error('需要 --equipment <id[,id]> 或 --all')
  await db.close()
  process.exit(2)
}

let total = 0
for (const equipmentId of ids) {
  const buckets = await computeBuckets(db, { equipmentId, fromMs, toMs, now: Date.now() })
  const written = await upsertBuckets(db, buckets, Date.now())
  const stored = await loadBuckets(db, equipmentId, fromMs, toMs)
  total += written
  console.log(
    `[derive:buckets] ${equipmentId}: 计算 ${buckets.length} 个桶，写入变化 ${written} 行，库内 ${stored.length} 个（${new Date(fromMs).toISOString()} → ${new Date(toMs).toISOString()}）`,
  )
}
await db.close()
console.log(`[derive:buckets] 完成，共写入 ${total} 行`)
