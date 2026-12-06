#!/usr/bin/env tsx
/**
 * P012/W2-2 · SQLite / PostgreSQL 业务结果对照（verify:p012.pgcompare）
 *
 * 同一套确定性业务输入（s24 编排）分别在两种方言上运行，比较**业务结果摘要**：
 * 候选数量、正式产量、claim、OEE 数值/readiness、Replay verdict。
 * 不比随机 ID / 序列 / 运行时时间戳。
 */
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '../../../..')
type Summary = { candidates: number; productionCount: number; claims: number; oee: string; readiness: string; replay: string }

function runOnce(pg: boolean): Summary {
  const result = spawnSync(process.execPath, ['--import', 'tsx', resolve(ROOT, 'server/src/verify/p012/s24.ts')], {
    cwd: ROOT,
    env: { ...process.env, ...(pg ? { FORGEPULSE_VERIFY_PG: '1' } : {}) },
    encoding: 'utf8',
    timeout: 15 * 60_000,
  })
  const out = `${result.stdout ?? ''}\n${result.stderr ?? ''}`
  if (result.status !== 0) throw new Error(`${pg ? 'PG' : 'SQLite'} 运行失败（exit ${String(result.status)}）：${out.slice(-600)}`)
  const line = /(?:PG|SQLITE)-SUMMARY \| candidates=(\d+) \| production\.count=(\d+) \| claims=(\d+) \| oee=([^[]+)\[([A-Z_]+)\] \| replay=([A-Z]+)/.exec(out)
  if (!line) throw new Error(`${pg ? 'PG' : 'SQLite'} 未输出业务摘要：${out.slice(-400)}`)
  return {
    candidates: Number(line[1]),
    productionCount: Number(line[2]),
    claims: Number(line[3]),
    oee: line[4],
    readiness: line[5],
    replay: line[6],
  }
}

const sqlite = runOnce(false)
console.log('SQLite 摘要:', JSON.stringify(sqlite))
const postgres = runOnce(true)
console.log('PG 摘要    :', JSON.stringify(postgres))

const diffs: string[] = []
const check = (field: keyof Summary) => { if (sqlite[field] !== postgres[field]) diffs.push(`${field}: sqlite=${String(sqlite[field])} pg=${String(postgres[field])}`) }
check('candidates'); check('productionCount'); check('claims'); check('oee'); check('readiness'); check('replay')

console.log('='.repeat(80))
if (diffs.length > 0) {
  console.error(`SQLite/PostgreSQL 业务结果不一致：${diffs.join('；')}`)
  process.exit(1)
}
console.log(`SQLite/PostgreSQL 业务结果一致：candidates=${sqlite.candidates}、production.count=${sqlite.productionCount}、claims=${sqlite.claims}、oee=${sqlite.oee}[${sqlite.readiness}]、replay=${sqlite.replay}`)
