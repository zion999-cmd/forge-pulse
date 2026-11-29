import { resolve } from 'node:path'
import { openDatabase } from '../db/database'
import { loadPlant } from '../domain/plant'
import { seedConfigs } from '../domain/equipment'
import { buildConfigSnapshot, runReplay } from './engine'
import { ReplayRepository } from './repository'
import { createLogger, setRootLogger } from '../observability/logger'
import { inc, METRIC } from '../observability/metrics'
import type { ReplayMode } from './manifest'

/**
 * Replay 命令行（P005.3 工作包 E）
 *
 *   npm run replay -- --config server/config/plant.multi.json \
 *     --equipment press03 --from <ms> --to <ms> --mode verify
 *
 * 说明：Replay 全程只读（数据库只读事务），不写生产派生表，也不发布 SSE。
 */

setRootLogger(createLogger({ service: 'replay' }))

function arg(name: string, fallback?: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`)
  return index >= 0 ? process.argv[index + 1] : fallback
}

const configPath = arg('config') ?? process.env.PLANT_CONFIG
const mode = (arg('mode', 'verify') as ReplayMode) ?? 'verify'
const equipmentArg = arg('equipment')
const from = Number(arg('from') ?? Date.now() - 3_600_000)
const to = Number(arg('to') ?? Date.now())
const evaluationAt = Number(arg('evaluationAt') ?? to)
const compareBaseline = arg('baseline')
const compareCandidate = arg('candidate')

if (!equipmentArg) {
  console.error('缺少 --equipment（可逗号分隔多个设备 ID）')
  process.exit(2)
}

const dbTarget = process.env.DATABASE_URL ?? process.env.P002_DB ?? '.data/p002.sqlite'
const db = await openDatabase(dbTarget)

let configSnapshot
let configVersionId: string | null = null
if (configPath) {
  const loaded = loadPlant(configPath, evaluationAt)
  configSnapshot = buildConfigSnapshot(loaded.compiled)
  configVersionId = loaded.plant.configVersion
} else {
  const configs = seedConfigs()
  configSnapshot = buildConfigSnapshot(
    configs.map((c) => ({
      config: c,
      ruleTimeline: [{ from: 0, to: null, ruleVersionId: c.rule.version, rule: c.rule }],
    })),
  )
  configVersionId = 'demo-default'
}

const equipmentIds = equipmentArg.split(',').map((s) => s.trim())

const { manifest, report } = await runReplay(
  { db, replayRepo: new ReplayRepository(db) },
  {
    mode,
    equipmentIds,
    from,
    to,
    evaluationAt,
    configSnapshot,
    configVersionId,
    source: 'cli',
    actor: 'system:cli',
    compare:
      mode === 'compare' && compareBaseline && compareCandidate
        ? { baselineRuleVersion: compareBaseline, candidateRuleVersion: compareCandidate }
        : undefined,
  },
)

inc(METRIC.replayRuns, 0)

const outPath = arg('out')
if (outPath) {
  const { writeFileSync, mkdirSync } = await import('node:fs')
  const target = resolve(outPath)
  mkdirSync(resolve(target, '..'), { recursive: true })
  writeFileSync(
    target,
    JSON.stringify({ manifest, report }, null, 2) + '\n',
    'utf8',
  )
  console.log(`报告已写入 ${target}`)
} else {
  console.log(JSON.stringify({ manifest, report }, null, 2))
}

console.log(
  `\nReplay ${manifest.replayId} status=${manifest.status} events=${manifest.eventCount} digest=${(manifest.reportDigest ?? '').slice(0, 16)}`,
)

await db.close()
process.exit(manifest.status === 'completed' ? 0 : 1)
