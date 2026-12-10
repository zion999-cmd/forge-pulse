#!/usr/bin/env tsx
/**
 * 受控建立派生检查点（显式执行，**不在 API 启动时自动触发**）。
 *
 *   npm run derive:init -- --equipment press01
 *   npm run derive:init -- --all
 *
 * 行为：
 *  1. 为指定设备登记一个 `full_recompute` 任务（数据库内持久化，进程退出不丢）；
 *  2. 在本进程内用正式执行器逐台推进，直到任务清空或达到 `--max-rounds`；
 *  3. 输出每台设备的检查点（水位 / 上下文事件数 / 版本号）作为可审计结果。
 *
 * 该路径用于"首次建立检查点 / 规则版本变更 / 迟到事件超出可重建上下文"，
 * 是**受控**的全量重算，不是日常采集路径。
 */
import { openDatabase } from '../db/database'
import { loadPlant } from '../domain/plant'
import { seedConfigs } from '../domain/equipment'
import { createLogger, setRootLogger } from '../observability/logger'
import { Repository } from '../db/repository'
import { enqueueTask, listCheckpoints, listTasks } from '../derivation/store'
import { DerivationWorker } from '../derivation/worker'
import type { RuleTimelineSegment } from '../domain/engine'
import { timelineId } from '../derivation/worker'

setRootLogger(createLogger({ service: 'cli' }))

function arg(name: string, fallback?: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`)
  return index >= 0 ? process.argv[index + 1] : fallback
}

const dsn = process.env.DATABASE_URL ?? ''
if (!dsn) {
  console.error('缺少 DATABASE_URL（PostgreSQL 单库；不提供 SQLite 兜底）')
  process.exit(2)
}

const configPath = arg('config') ?? process.env.PLANT_CONFIG
const all = process.argv.includes('--all')
const requested = (arg('equipment') ?? '')
  .split(',')
  .map((value) => value.trim())
  .filter(Boolean)
const maxRounds = Number(arg('max-rounds') ?? 600)
const now = Date.now()

const seedTimeline = (config: ReturnType<typeof seedConfigs>[number]) => [
  { from: 0, to: null as number | null, ruleVersionId: config.rule.version, rule: config.rule },
]
const compiledEquipment: { config: ReturnType<typeof seedConfigs>[number]; ruleTimeline: RuleTimelineSegment[] }[] =
  configPath
    ? ((loadPlant(configPath, now).compiled as unknown as { equipment: unknown[] }).equipment as {
        config: ReturnType<typeof seedConfigs>[number]
        ruleTimeline: RuleTimelineSegment[]
      }[])
    : seedConfigs().map((config) => ({ config, ruleTimeline: seedTimeline(config) }))
const configs = compiledEquipment.map((entry) => entry.config)
const timelines: Record<string, RuleTimelineSegment[]> = Object.fromEntries(
  compiledEquipment.map((entry) => [entry.config.id, entry.ruleTimeline ?? []]),
)
const targets = all ? configs.map((config) => config.id) : requested
if (targets.length === 0) {
  console.error('缺少 --equipment <id[,id]> 或 --all')
  process.exit(2)
}
const unknown = targets.filter((id) => !configs.some((config) => config.id === id))
if (unknown.length > 0) {
  console.error(`未知设备：${unknown.join(', ')}（当前配置：${configs.map((c) => c.id).join(', ')}）`)
  process.exit(2)
}

const db = await openDatabase(dsn, { migrate: true })
const repo = new Repository(db)
for (const id of targets) {
  const rows = await db.get<{ c: number }>(
    'SELECT COUNT(*)::int AS c FROM signal_event WHERE equipment_id = ?',
    [id],
  )
  await enqueueTask(db, {
    equipmentId: id,
    dirtyFromObservedAt: 0,
    reason: 'init',
    fullRecompute: true,
    now: Date.now(),
  })
  console.log(`[derive:init] 已登记全量检查点任务 ${id}（现有事件 ${Number(rows?.c ?? 0)} 条，时间线 ${timelineId(timelines[id] ?? [])}）`)
}
void repo

const worker = new DerivationWorker(db, {
  getEquipment: () => ({ configs, timelines }),
  intervalMs: 50,
  batchSize: 1,
})
// 直接驱动 tick（不启动定时器），逐轮推进直到任务清空
let rounds = 0
let lastRemaining = Number.POSITIVE_INFINITY
while (rounds < maxRounds) {
  const tasks = await listTasks(db)
  const remaining = tasks.filter((task) => targets.includes(task.equipmentId))
  if (remaining.length === 0) break
  if (remaining.length === lastRemaining) rounds += 1
  lastRemaining = remaining.length
  await worker.tick()
  rounds += 1
  const failed = remaining.filter((task) => task.attempts > 0)
  if (failed.length === remaining.length && rounds > 10) {
    console.error('[derive:init] 任务持续失败，已中止：', failed.map((task) => `${task.equipmentId}: ${task.lastError}`).join('; '))
    await db.close()
    process.exit(1)
  }
}

const checkpoints = (await listCheckpoints(db)).filter((row) => targets.includes(row.equipmentId))
const left = (await listTasks(db)).filter((task) => targets.includes(task.equipmentId))
console.log('[derive:init] 检查点：')
for (const row of checkpoints) {
  console.log(
    `  ${row.equipmentId} | version=${row.version} | 上下文事件=${row.contextEvents} | 水位更新=${new Date(row.lastSuccessAt ?? row.updatedAt).toISOString()}`,
  )
}
if (left.length > 0) {
  console.error(`[derive:init] 仍有 ${left.length} 个任务未完成：${left.map((task) => task.equipmentId).join(', ')}`)
}
await db.close()
process.exit(left.length === 0 && checkpoints.length === targets.length ? 0 : 1)
