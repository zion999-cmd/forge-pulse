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
type Summary = { dialect: string; candidates: number; productionCount: number; claims: number; oee: string; readiness: string; replay: string }

function runOnce(pg: boolean): Summary {
  const result = spawnSync(process.execPath, ['--import', 'tsx', resolve(ROOT, 'server/src/verify/p012/s24.ts')], {
    cwd: ROOT,
    // 显式指定方言（不依赖外部环境继承），并要求输出携带方言标识
    env: { ...process.env, FORGEPULSE_VERIFY_PG: pg ? '1' : '0' },
    encoding: 'utf8',
    timeout: 15 * 60_000,
  })
  const out = `${result.stdout ?? ''}\n${result.stderr ?? ''}`
  if (result.status !== 0) throw new Error(`${pg ? 'PG' : 'SQLite'} 运行失败（exit ${String(result.status)}）：${out.slice(-600)}`)
  const marker = pg ? 'PG-SUMMARY' : 'SQLITE-SUMMARY'
  const line = /(?:PG|SQLITE)-SUMMARY \| dialect=(\w+) \| candidates=(\d+) \| production\.count=(\d+) \| claims=(\d+) \| oee=([^[]+)\[([A-Z_]+)\] \| replay=([A-Z]+)/.exec(out)
  if (!line) throw new Error(`${pg ? 'PG' : 'SQLite'} 未输出业务摘要：${out.slice(-400)}`)
  if (!out.includes(marker)) throw new Error(`缺少方言标识 ${marker}（禁止仅凭数值相同判定通过）`)
  const expected = pg ? 'postgres' : 'sqlite'
  if (line[1] !== expected) throw new Error(`方言标识不符：期望 ${expected}，实际 ${line[1]}`)
  return {
    dialect: line[1],
    candidates: Number(line[2]),
    productionCount: Number(line[3]),
    claims: Number(line[4]),
    oee: line[5],
    readiness: line[6],
    replay: line[7],
  }
}

const sqlite = runOnce(false)
console.log('SQLite 摘要:', JSON.stringify(sqlite))
const postgres = runOnce(true)
console.log('PG 摘要    :', JSON.stringify(postgres))

// 负例：两次运行必须使用**不同方言**（防止两边都跑成同一数据库）
if (sqlite.dialect === postgres.dialect) {
  console.error(`数据库选择负例失败：两次运行方言相同（${sqlite.dialect}）——对照无效`)
  process.exit(1)
}
if (sqlite.dialect !== 'sqlite' || postgres.dialect !== 'postgres') {
  console.error(`方言标识异常：sqlite=${sqlite.dialect} pg=${postgres.dialect}`)
  process.exit(1)
}

const diffs: string[] = []
const check = (field: 'candidates' | 'productionCount' | 'claims' | 'oee' | 'readiness' | 'replay') => { if (sqlite[field] !== postgres[field]) diffs.push(`${field}: sqlite=${String(sqlite[field])} pg=${String(postgres[field])}`) }
check('candidates'); check('productionCount'); check('claims'); check('oee'); check('readiness'); check('replay')

console.log('='.repeat(80))
if (diffs.length > 0) {
  console.error(`SQLite/PostgreSQL 业务结果不一致：${diffs.join('；')}`)
  process.exit(1)
}
console.log(`SQLite/PostgreSQL 业务结果一致：candidates=${sqlite.candidates}、production.count=${sqlite.productionCount}、claims=${sqlite.claims}、oee=${sqlite.oee}[${sqlite.readiness}]、replay=${sqlite.replay}`)
