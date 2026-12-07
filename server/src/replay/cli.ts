import { resolve } from 'node:path'
import { openDatabase } from '../db/database'
import { loadPlant } from '../domain/plant'
import { seedConfigs } from '../domain/equipment'
import { buildConfigSnapshot, replayFromManifest, runReplay } from './engine'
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
const replayId = arg('replay-id')
const from = Number(arg('from') ?? Date.now() - 3_600_000)
const to = Number(arg('to') ?? Date.now())
const evaluationAt = Number(arg('evaluationAt') ?? to)
const compareBaseline = arg('baseline')
const compareCandidate = arg('candidate')

if (!replayId && !equipmentArg) {
  console.error('缺少 --equipment（或使用 --replay-id 按既有 Manifest 重放）')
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
  configVersionId = 'builtin-start'
}

const equipmentIds = (equipmentArg ?? '').split(',').map((s) => s.trim()).filter(Boolean)

// F02：按既有 Manifest 重放（输入漂移时返回 INPUT_DRIFT，不覆盖原记录）
if (replayId) {
  const result = await replayFromManifest(
    { db, replayRepo: new ReplayRepository(db) },
    replayId,
    { actor: 'system:cli', source: 'replay:cli-rerun' },
  )
  const outPathRerun = arg('out')
  const payload = JSON.stringify(result, null, 2)
  if (outPathRerun) {
    const { writeFileSync, mkdirSync } = await import('node:fs')
    const target = resolve(outPathRerun)
    mkdirSync(resolve(target, '..'), { recursive: true })
    writeFileSync(target, payload + '\n', 'utf8')
    console.log(`重放结果已写入 ${target}`)
  } else {
    console.log(payload)
  }
  console.log(
    `\nReplay(重放) source=${result.sourceReplayId} drift=${result.drift.detected} status=${result.manifest.status} error=${result.manifest.errorCode ?? '-'}`,
  )
  await db.close()
  process.exit(result.drift.detected ? 3 : result.manifest.status === 'completed' ? 0 : 1)
}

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
