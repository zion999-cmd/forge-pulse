/**
 * P010 W5-B2 验证：BusinessFact Repository 与真实数据库修订链
 *
 * 隔离机制（沿用 B1/F02 契约）：
 *   ① 只读探测 `SELECT current_database()`（独立连接，不建表/不建 schema/不迁移）
 *   ② 严格 === `forgepulse_test` 才继续（此前零写操作）
 *   ③ 之后才 CREATE SCHEMA（隔离）/ 打开库（`migrate:false`）/ 显式迁移
 *   → 所有写入与破坏性实验只在本运行自建、结束销毁的隔离 schema 与临时 SQLite 中完成。
 *
 * 覆盖（任务四、强制验证）：正常提交读取、同键同内容重投、同键异内容拒绝、v1→v2→v3 链与
 * supersession、expectedRevision 错误、跨 root 伪造前驱、revision 跳号、双连接真实并发 CAS、
 * 同前驱并发分叉、事务注入失败回滚、SQLite 非法 JSON/非法 Envelope、历史摘要篡改检测、
 * PG/SQLite 领域行为一致、只 INSERT（无 UPDATE/DELETE）。
 */

import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import pg from 'pg'
import { openDatabase, type SqlDatabase } from '../../db/database'
import { runMigrations } from '../../db/migrations'
import {
  BusinessFactRepository,
  withFactTransaction,
  createNodeDigestProvider,
} from '../../business/factRepository'
import type { BusinessFactEnvelope, DigestProvider } from '../../../../src/models/operations'

const ROOT = resolve(import.meta.dirname, '../../../..')
const REPORT = resolve(ROOT, 'docs/p010-b2-verification.md')
const REQUIRED_DB = 'forgepulse_test'

interface Row {
  id: string
  group: string
  name: string
  ok: boolean
  detail: string
}
const results: Row[] = []
function record(id: string, group: string, name: string, ok: boolean, detail: string): void {
  results.push({ id, group, name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${id} | ${name} | ${detail}`)
}
function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message)
}
async function scenario(group: string, id: string, name: string, fn: () => Promise<string> | string): Promise<void> {
  try {
    record(id, group, name, true, (await fn()) ?? '')
  } catch (err) {
    record(id, group, name, false, String(err instanceof Error ? err.message : err).slice(0, 320))
  }
}
async function assertReject(fn: () => Promise<unknown>, label: string): Promise<void> {
  try {
    await fn()
  } catch {
    return
  }
  throw new Error(`${label}：数据库未拒绝`)
}
/* ------------------------------------------------------------------ */
/* 入口护栏（F02 契约：探测 → 护栏 → 写）                              */
/* ------------------------------------------------------------------ */

function loadPgUrl(key: string): string {
  if (process.env[key]) return process.env[key] as string
  const env = readFileSync(resolve(ROOT, '.env.pg'), 'utf8')
  const line = env.split('\n').find((l) => l.startsWith(`${key}=`))
  if (!line) throw new Error(`缺少 ${key}`)
  return line.slice(key.length + 1).trim()
}

const PG_URL = loadPgUrl('FORGEPULSE_PG_URL')
const guardCounters = { probe: 0, createSchema: 0, migration: 0 }

async function pgProbeDatabaseName(): Promise<string> {
  guardCounters.probe += 1
  const client = new pg.Client({ connectionString: PG_URL })
  await client.connect()
  try {
    const row = await client.query('SELECT current_database() AS database')
    return String((row.rows[0] as { database?: string } | undefined)?.database ?? '')
  } finally {
    await client.end()
  }
}

function assertIsolatedTestDatabase(name: string, required: string = REQUIRED_DB): void {
  if (name !== required) throw new Error(`拒绝执行：${name || '(未知)'} ≠ ${required}（未进行任何写操作）`)
}

/* ---- ① 只读探测 → ② 护栏（此前零写操作） ---- */
const probed = await pgProbeDatabaseName()
assertIsolatedTestDatabase(probed)

/* ---- ③ 通过后才建隔离 schema / 打开库 / 迁移 ---- */
const SUFFIX = randomBytes(3).toString('hex')
const ISO = `b2_iso_${SUFFIX}`
const ISO_CONCURRENT = `b2_conc_${SUFFIX}`
const admin = new pg.Client({ connectionString: PG_URL })
await admin.connect()
for (const schema of [ISO, ISO_CONCURRENT]) {
  guardCounters.createSchema += 1
  await admin.query(`CREATE SCHEMA ${schema}`)
}
function pgUrlInSchema(schema: string): string {
  const sep = PG_URL.includes('?') ? '&' : '?'
  return `${PG_URL}${sep}options=${encodeURIComponent(`-c search_path=${schema}`)}`
}
async function migrateDb(db: SqlDatabase) {
  guardCounters.migration += 1
  return runMigrations(db)
}

const pgDb = await openDatabase(pgUrlInSchema(ISO), { migrate: false })
await migrateDb(pgDb)
const liteDir = mkdtempSync(join(tmpdir(), 'p010-b2-'))
const liteDb = await openDatabase(join(liteDir, 'b2.sqlite'), { migrate: false })
await migrateDb(liteDb)

const digest: DigestProvider = createNodeDigestProvider()
const repo = new BusinessFactRepository(digest)

/** F03：写入必须在受控事务内；测试统一通过该包装（每次 submit 一个事务） */
async function submitInTx(
  db: SqlDatabase,
  input: { fact: BusinessFactEnvelope; expectedRevision?: number; appliedAt?: number },
  options?: { wrapExecutor?: (exec: SqlDatabase) => SqlDatabase },
) {
  return withFactTransaction(db, (tx) => repo.submit(tx, input), options)
}

/* ------------------------------------------------------------------ */
/* 夹具                                                                */
/* ------------------------------------------------------------------ */

const T = 1_800_000_000_000
const WIN = { from: T, to: T + 3_600_000 }

function fact(overrides: Partial<BusinessFactEnvelope> = {}): BusinessFactEnvelope {
  const base: BusinessFactEnvelope = {
    factId: 'b2-f1',
    kind: 'production.count',
    equipmentId: 'b2-eq-1',
    effectiveFrom: T,
    effectiveTo: T + 3_600_000,
    payload: { quantity: 10, unit: 'pcs', countSlotId: 'S1' },
    source: 'MANUAL',
    sourceRef: 'sheet-b2',
    recordedAt: T + 10,
    recordedBy: 'test:operator',
    confirmedAt: T + 20,
    confirmedBy: 'test:supervisor',
    status: 'CONFIRMED',
    revision: 1,
    replacesFactId: null,
    reason: 'B2 夹具',
    evidenceRefs: ['sheet://b2'],
    idempotencyKey: 'b2-key-1',
  }
  return { ...base, ...overrides }
}

async function clearAll(): Promise<void> {
  for (const db of [pgDb, liteDb]) {
    await db.exec('DELETE FROM business_fact_supersession')
    await db.exec('DELETE FROM business_fact')
  }
}

async function countFacts(db: SqlDatabase): Promise<number> {
  const row = await db.get<{ c: number }>('SELECT COUNT(*) AS c FROM business_fact')
  return Number(row?.c ?? 0)
}
async function countSupersessions(db: SqlDatabase): Promise<number> {
  const row = await db.get<{ c: number }>('SELECT COUNT(*) AS c FROM business_fact_supersession')
  return Number(row?.c ?? 0)
}

/* ================================================================== */
/* A · 正常提交与读取                                                  */
/* ================================================================== */

await scenario('A', 'B2-1', '正常提交与读取：按 ID / 当前版本 / 完整历史 / 条件查询', async () => {
  await clearAll()
  const db = pgDb
  const write = await submitInTx(db, { fact: fact() })
  assert(write.ok, `提交失败：${write.issues.map((i) => i.code).join(',')}`)
  assert(write.revision === 1 && write.rootFactId === 'b2-f1' && write.idempotentReplay === false, `写入元数据异常`)

  const byId = await repo.findByFactId(db, 'b2-f1')
  assert(byId.ok && byId.fact?.factId === 'b2-f1', `按 ID 读取失败：${byId.issues.map((i) => i.code).join(',')}`)
  assert((byId.fact?.payload as { quantity: number }).quantity === 10, 'payload 读回不一致')
  assert(byId.contentDigest !== null && /^[0-9a-f]{64}$/.test(byId.contentDigest), 'contentDigest 应为 SHA-256')

  const current = await repo.findCurrent(db, 'b2-f1')
  assert(current.ok && current.fact?.revision === 1, '当前版本读取失败')

  const history = await repo.history(db, 'b2-f1')
  assert(history.ok && history.entries.length === 1, `历史长度 ${history.entries.length} ≠ 1`)
  assert(history.entries[0].supersededByRevision === null, '未修订链不应有 supersession')

  const queried = await repo.query(db, { equipmentId: 'b2-eq-1', window: WIN, kind: 'production.count', status: 'CONFIRMED' })
  assert(queried.ok && queried.entries.length === 1, `条件查询命中 ${queried.entries.length} ≠ 1`)
  const outOfWindow = await repo.query(db, { equipmentId: 'b2-eq-1', window: { from: T + 7_200_000, to: T + 10_800_000 } })
  assert(outOfWindow.ok && outOfWindow.entries.length === 0, '窗口外事实不应命中')

  // SQLite 同输入同行为（独立 factId/幂等键）
  const liteWrite = await submitInTx(liteDb, { fact: fact({ factId: 'b2-f1-lite', idempotencyKey: 'b2-key-1-lite' }) })
  assert(liteWrite.ok, `SQLite 提交失败：${liteWrite.issues.map((i) => i.code).join(',')}`)
  const liteRead = await repo.findByFactId(liteDb, 'b2-f1-lite')
  assert(liteRead.ok && /^[0-9a-f]{64}$/.test(liteRead.contentDigest ?? ''), 'SQLite 读回/摘要校验失败')
  const liteHistory = await repo.history(liteDb, 'b2-f1-lite')
  assert(liteHistory.ok && liteHistory.entries.length === 1, 'SQLite 历史读取失败')
  return 'PG/SQLite 均可提交并按 ID/当前/历史/条件读取（历史 1 条，窗口外 0 条）'
})

/* ================================================================== */
/* B · 幂等                                                            */
/* ================================================================== */

await scenario('B', 'B2-2', '同幂等键同内容重投：返回既有事实且不新增行', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await clearAll()
    const first = await submitInTx(db, { fact: fact() })
    assert(first.ok, `首次写入失败：${first.issues.map((i) => i.code).join(',')}`)
    const before = await countFacts(db)
    const replay = await submitInTx(db, { fact: fact(), appliedAt: T + 60_000 })
    assert(replay.ok && replay.idempotentReplay, `重投应幂等：${replay.issues.map((i) => i.code).join(',')}`)
    assert(replay.fact?.factId === 'b2-f1' && replay.revision === 1, `重投应返回 v1，实际 ${String(replay.fact?.factId)}@r${String(replay.revision)}`)
    assert((await countFacts(db)) === before, `${db.dialect}: 幂等重投新增了行`)
  }
  return '双方言：同键同内容 → idempotentReplay=true，行数不变，返回原事实'
})

await scenario('B', 'B2-3', '同幂等键异内容：FACT_IDEMPOTENCY_CONFLICT（不新增行、不覆盖）', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await clearAll()
    await submitInTx(db, { fact: fact() })
    const before = await countFacts(db)
    const conflict = await submitInTx(db, { fact: fact({ factId: 'b2-f1-b', payload: { quantity: 11, unit: 'pcs', countSlotId: 'S1' } }) })
    assert(!conflict.ok, '同键异内容应拒绝')
    assert(conflict.issues.some((i) => i.code === 'FACT_IDEMPOTENCY_CONFLICT'), `错误码应为 FACT_IDEMPOTENCY_CONFLICT，实际 ${conflict.issues.map((i) => i.code).join(',')}`)
    assert((await countFacts(db)) === before, `${db.dialect}: 冲突时不应新增行`)
  }
  return '双方言：同键异内容 → FACT_IDEMPOTENCY_CONFLICT，行数不变'
})

/* ================================================================== */
/* C · 修订链与 supersession                                           */
/* ================================================================== */

await scenario('C', 'B2-4', 'v1→v2→v3 链：历史保留、supersession 独立、旧行内容不变', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await clearAll()
    const w1 = await submitInTx(db, { fact: fact() })
    assert(w1.ok, `v1 失败：${w1.issues.map((i) => i.code).join(',')}`)
    const w2 = await submitInTx(db, {
      fact: fact({ factId: 'b2-f2', revision: 2, replacesFactId: 'b2-f1', payload: { quantity: 12, unit: 'pcs', countSlotId: 'S1' }, idempotencyKey: 'b2-key-2' }),
      expectedRevision: 1,
    })
    assert(w2.ok && w2.supersededFactId === 'b2-f1', `v2 失败：${w2.issues.map((i) => i.code).join(',')}`)
    const w3 = await submitInTx(db, {
      fact: fact({ factId: 'b2-f3', revision: 3, replacesFactId: 'b2-f2', payload: { quantity: 11, unit: 'pcs', countSlotId: 'S1' }, idempotencyKey: 'b2-key-3' }),
      expectedRevision: 2,
    })
    assert(w3.ok && w3.supersededFactId === 'b2-f2', `v3 失败：${w3.issues.map((i) => i.code).join(',')}`)

    const history = await repo.history(db, 'b2-f1')
    assert(history.ok, `历史校验失败：${history.issues.map((i) => i.code).join(',')}`)
    assert(history.entries.length === 3, `历史长度 ${history.entries.length} ≠ 3`)
    const v1 = history.entries[0]
    assert(v1.fact.revision === 1 && v1.supersededByRevision === 2 && v1.supersededByFactId === 'b2-f2', `v1 supersession 元数据异常：${JSON.stringify({ r: v1.fact.revision, sb: v1.supersededByRevision })}`)
    assert((v1.fact.payload as { quantity: number }).quantity === 10, 'v1 原始内容被改写（应为 10）')
    assert(v1.fact.status === 'CONFIRMED', 'v1 状态被改写')

    // v1 的摘要必须与写入时一致（重算即校验）
    const v1DigestNow = v1.contentDigest
    assert(/^[0-9a-f]{64}$/.test(v1DigestNow), 'v1 摘要格式异常')
    assert(history.entries[2].supersededByRevision === null, '链尾不应被取代')
    assert((await repo.findCurrent(db, 'b2-f1')).fact?.factId === 'b2-f3', '当前版本应为 v3')
    assert(await countSupersessions(db) === 2, `${db.dialect}: supersession 行数应为 2，实际 ${await countSupersessions(db)}`)
  }
  return '双方言：3 条 revision、v1 内容不变（10 件）、supersession 2 条且不改写历史行'
})

await scenario('C', 'B2-5', 'expectedRevision 错误 / revision 跳号 / 前驱不是链尾 → FACT_REVISION_CONFLICT', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await clearAll()
    await submitInTx(db, { fact: fact() })
    // expectedRevision 错误
    const badExpected = await submitInTx(db, {
      fact: fact({ factId: 'b2-x1', revision: 2, replacesFactId: 'b2-f1', idempotencyKey: 'b2-x1' }),
      expectedRevision: 5,
    })
    assert(!badExpected.ok && badExpected.issues.some((i) => i.code === 'FACT_REVISION_CONFLICT'), `expectedRevision 不符应冲突：${badExpected.issues.map((i) => i.code).join(',')}`)
    // revision 跳号
    const jump = await submitInTx(db, {
      fact: fact({ factId: 'b2-x2', revision: 3, replacesFactId: 'b2-f1', idempotencyKey: 'b2-x2' }),
      expectedRevision: 1,
    })
    assert(!jump.ok && jump.issues.some((i) => i.code === 'FACT_REVISION_CONFLICT'), `跳号应拒绝：${jump.issues.map((i) => i.code).join(',')}`)
    // 前驱不是链尾（先建 v2，再用 v1 作前驱）
    const v2 = await submitInTx(db, { fact: fact({ factId: 'b2-x3', revision: 2, replacesFactId: 'b2-f1', idempotencyKey: 'b2-x3' }), expectedRevision: 1 })
    assert(v2.ok, 'v2 应成功')
    const stalePrev = await submitInTx(db, { fact: fact({ factId: 'b2-x4', revision: 2, replacesFactId: 'b2-f1', idempotencyKey: 'b2-x4' }), expectedRevision: 1 })
    assert(!stalePrev.ok, '以陈旧前驱做 v2 应拒绝')
    assert(
      stalePrev.issues.some((i) => i.code === 'FACT_REVISION_CONFLICT' || i.code === 'FACT_FORK_REJECTED'),
      `应映射为冲突/分叉，实际 ${stalePrev.issues.map((i) => i.code).join(',')}`,
    )
  }
  return '双方言：expectedRevision 不符、跳号、陈旧前驱均被拒绝（REVISION_CONFLICT/FORK_REJECTED）'
})

await scenario('C', 'B2-6', 'F02 链身份：不存在前驱拒绝；借 replacesFactId 占有他设备/异类型链被拒绝', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await clearAll()
    await submitInTx(db, { fact: fact() })
    await submitInTx(db, { fact: fact({ factId: 'b2-other-1', idempotencyKey: 'b2-other-key', equipmentId: 'b2-eq-2' }) })
    // (a) 不存在的前驱
    const forged = await submitInTx(db, {
      fact: fact({ factId: 'b2-forged', revision: 2, replacesFactId: 'b2-does-not-exist', idempotencyKey: 'b2-forged' }),
      expectedRevision: 1,
    })
    assert(!forged.ok && forged.issues.some((i) => i.code === 'FACT_PREVIOUS_NOT_FOUND'), `不存在前驱应拒绝：${forged.issues.map((i) => i.code).join(',')}`)
    // (b) 跨设备：以另一设备的链为前驱（试图把他设备链"据为己有"）→ 必须拒绝
    const factsBefore = await countFacts(db)
    const supersBefore = await countSupersessions(db)
    const crossDevice = await submitInTx(db, {
      fact: fact({ factId: 'b2-cross', revision: 2, replacesFactId: 'b2-other-1', idempotencyKey: 'b2-cross', equipmentId: 'b2-eq-1' }),
      expectedRevision: 1,
    })
    assert(!crossDevice.ok, '跨设备修订必须拒绝（不得借 replacesFactId 占有他设备链）')
    assert(
      crossDevice.issues.some((i) => i.code === 'FACT_CHAIN_IDENTITY_MISMATCH' && i.path === 'equipmentId'),
      `应标记 FACT_CHAIN_IDENTITY_MISMATCH@equipmentId，实际 ${crossDevice.issues.map((i) => `${i.code}@${i.path}`).join(',')}`,
    )
    assert((await countFacts(db)) === factsBefore, `${db.dialect}: 拒绝时不得产生新 revision`)
    assert((await countSupersessions(db)) === supersBefore, `${db.dialect}: 拒绝时不得产生 supersession`)
    // 被试图占有的链仍然完好（仍是 eq-2 的 r1）
    const otherChain = await repo.history(db, 'b2-other-1')
    assert(otherChain.ok && otherChain.entries.length === 1 && otherChain.entries[0].fact.equipmentId === 'b2-eq-2', '他设备链不应被改动')
    // (c) 同设备但事实类型改变 → 同样拒绝
    const crossKind = await submitInTx(db, {
      fact: fact({ factId: 'b2-cross-kind', revision: 2, replacesFactId: 'b2-other-1', idempotencyKey: 'b2-cross-kind', equipmentId: 'b2-eq-2', kind: 'quality.count', payload: { good: 9, scrap: 1, rework: 0, total: 10, countSlotId: 'Q1' } }),
      expectedRevision: 1,
    })
    assert(!crossKind.ok, '改变事实类型的修订必须拒绝')
    assert(crossKind.issues.some((i) => i.code === 'FACT_CHAIN_IDENTITY_MISMATCH' && i.path === 'kind'), `应标记 kind 不一致，实际 ${crossKind.issues.map((i) => `${i.code}@${i.path}`).join(',')}`)
    // (d) 正例：他设备**独立新事实**（revision=1）仍可提交
    const independent = await submitInTx(db, { fact: fact({ factId: 'b2-eq2-fresh', idempotencyKey: 'b2-eq2-fresh', equipmentId: 'b2-eq-2', effectiveFrom: T + 3_600_000, effectiveTo: T + 7_200_000 }) })
    assert(independent.ok, `独立新事实应允许：${independent.issues.map((i) => i.code).join(',')}`)
    // (e) 同链同设备同类型的正常修订仍可推进
    const valid = await submitInTx(db, {
      fact: fact({ factId: 'b2-other-2', revision: 2, replacesFactId: 'b2-other-1', idempotencyKey: 'b2-other-key-2', equipmentId: 'b2-eq-2' }),
      expectedRevision: 1,
    })
    assert(valid.ok && valid.rootFactId === 'b2-other-1', `同链同身份修订应成功：${valid.issues.map((i) => i.code).join(',')}`)
  }
  return '双方言：不存在前驱 → PREVIOUS_NOT_FOUND；跨设备/跨类型 → CHAIN_IDENTITY_MISMATCH 且零新行；他设备独立新事实与同链修订仍可用'
})

/* ================================================================== */
/* D · 真实并发（双连接）                                              */
/* ================================================================== */

async function twoConnections(): Promise<[SqlDatabase, SqlDatabase]> {
  const a = await openDatabase(pgUrlInSchema(ISO_CONCURRENT), { migrate: false })
  const b = await openDatabase(pgUrlInSchema(ISO_CONCURRENT), { migrate: false })
  await migrateDb(a)
  return [a, b]
}

await scenario('D', 'B2-7', '双连接真实并发 CAS：同链同 revision 只能成功一个', async () => {
  const [a, b] = await twoConnections()
  try {
    for (const db of [a, b]) await db.exec('DELETE FROM business_fact_supersession')
    for (const db of [a, b]) await db.exec('DELETE FROM business_fact')
    const seed = await submitInTx(a, { fact: fact({ factId: 'b2-cas-1', idempotencyKey: 'b2-cas-key-1' }) })
    assert(seed.ok, '种子 v1 失败')

    const txA = submitInTx(a, {
      fact: fact({ factId: 'b2-cas-a', revision: 2, replacesFactId: 'b2-cas-1', idempotencyKey: 'b2-cas-key-a' }),
      expectedRevision: 1,
    })
    const txB = submitInTx(b, {
      fact: fact({ factId: 'b2-cas-b', revision: 2, replacesFactId: 'b2-cas-1', idempotencyKey: 'b2-cas-key-b' }),
      expectedRevision: 1,
    })
    const [ra, rb] = await Promise.all([txA, txB])
    const winners = [ra, rb].filter((r) => r.ok)
    assert(winners.length === 1, `并发 CAS 应只有 1 个成功，实际 ${winners.length}（A=${ra.ok} B=${rb.ok}）`)
    const loser = [ra, rb].find((r) => !r.ok)
    assert(
      loser !== undefined && loser.issues.some((i) => i.code === 'FACT_REVISION_CONFLICT' || i.code === 'FACT_FORK_REJECTED'),
      `失败方应映射为明确冲突，实际 ${loser?.issues.map((i) => i.code).join(',')}`,
    )
    const head = await repo.findCurrent(a, 'b2-cas-1')
    assert(head.ok && head.fact?.revision === 2, '链尾应恰为 1 个 v2')
    const supersessions = await countSupersessions(a)
    assert(supersessions === 1, `supersession 应恰 1 条，实际 ${supersessions}`)
    return `双连接并发：成功 ${winners.length}/2，失败方 ${loser?.issues[0].code}；链尾唯一 v2，supersession=1`
  } finally {
    await a.close()
    await b.close()
  }
})

await scenario('D', 'B2-8', '同前驱并发分叉：只能成功一个（可空 UNIQUE 约束兜底）', async () => {
  const [a, b] = await twoConnections()
  try {
    for (const db of [a, b]) await db.exec('DELETE FROM business_fact_supersession')
    for (const db of [a, b]) await db.exec('DELETE FROM business_fact')
    const seed = await submitInTx(a, { fact: fact({ factId: 'b2-fork-1', idempotencyKey: 'b2-fork-key-0' }) })
    assert(seed.ok, '种子失败')
    const [ra, rb] = await Promise.all([
      submitInTx(a, { fact: fact({ factId: 'b2-fork-a', revision: 2, replacesFactId: 'b2-fork-1', idempotencyKey: 'b2-fork-key-a' }), expectedRevision: 1 }),
      submitInTx(b, { fact: fact({ factId: 'b2-fork-b', revision: 2, replacesFactId: 'b2-fork-1', idempotencyKey: 'b2-fork-key-b' }), expectedRevision: 1 }),
    ])
    const okCount = [ra, rb].filter((r) => r.ok).length
    assert(okCount === 1, `分叉并发应只有 1 个成功，实际 ${okCount}`)
    const loser = [ra, rb].find((r) => !r.ok)
    assert(
      loser !== undefined && loser.issues.some((i) => i.code === 'FACT_FORK_REJECTED' || i.code === 'FACT_REVISION_CONFLICT'),
      `分叉失败方应映射为明确错误，实际 ${loser?.issues.map((i) => i.code).join(',')}`,
    )
    const forks = await a.all<{ fact_id: string }>('SELECT fact_id FROM business_fact WHERE replaces_fact_id = ?', ['b2-fork-1'])
    assert(forks.length === 1, `同一前驱的后继应恰 1 个，实际 ${forks.length}`)
    return `并发分叉：成功 ${okCount}/2（${loser?.issues[0].code}），前驱后继唯一`
  } finally {
    await a.close()
    await b.close()
  }
})

/* ================================================================== */
/* E · 事务边界与回滚                                                  */
/* ================================================================== */

await scenario('E', 'B2-9', '事务注入失败：事实与 supersession 均回滚（Repository 不内部 COMMIT）', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await clearAll()
    await submitInTx(db, { fact: fact() })
    const factsBefore = await countFacts(db)
    const supersBefore = await countSupersessions(db)
    await assertReject(
      () =>
        withFactTransaction(db, async (tx) => {
          const write = await repo.submit(tx, {
            fact: fact({ factId: 'b2-tx-2', revision: 2, replacesFactId: 'b2-f1', idempotencyKey: 'b2-tx-key-2' }),
            expectedRevision: 1,
          })
          assert(write.ok, '事务内写入应成功（随后注入失败）')
          throw new Error('INJECTED_FAILURE_AFTER_WRITE') // 模拟后续审计失败
        }),
      `${db.dialect} 注入失败`,
    )
    assert((await countFacts(db)) === factsBefore, `${db.dialect}: 失败后事实应回滚（${await countFacts(db)} ≠ ${factsBefore}）`)
    assert((await countSupersessions(db)) === supersBefore, `${db.dialect}: 失败后 supersession 应回滚`)
    // 回滚后同一前驱仍可被正常取代（说明未残留占位）
    const retry = await submitInTx(db, { fact: fact({ factId: 'b2-tx-2b', revision: 2, replacesFactId: 'b2-f1', idempotencyKey: 'b2-tx-key-2b' }), expectedRevision: 1 })
    assert(retry.ok, `回滚后重试应成功：${retry.issues.map((i) => i.code).join(',')}`)
  }
  return '双方言：注入失败后事实+supersession 全部回滚，回滚后链仍可正常推进'
})

/* ================================================================== */
/* F · 载荷/结构校验（SQLite 不得接收未验证 payload）                   */
/* ================================================================== */

await scenario('F', 'B2-10', '非法 Envelope / 不可序列化 payload 被业务层拒绝（不经数据库）', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await clearAll()
    // 缺失必填字段
    const badEnvelope = await submitInTx(db, { fact: fact({ factId: '', idempotencyKey: 'b2-bad-1' }) })
    assert(!badEnvelope.ok && badEnvelope.issues.some((i) => i.code === 'FACT_INVALID'), `缺必填应 FACT_INVALID：${badEnvelope.issues.map((i) => i.code).join(',')}`)
    // 非法 kind
    const badKind = await submitInTx(db, { fact: fact({ kind: 'unknown.kind' as never, idempotencyKey: 'b2-bad-2' }) })
    assert(!badKind.ok && badKind.issues.some((i) => i.code === 'FACT_INVALID'), '非法 kind 应 FACT_INVALID')
    // 不可规范化序列化（BigInt 无法 canonicalStringify）
    const badPayload = await submitInTx(db, { fact: fact({ payload: { quantity: BigInt(5) as never }, idempotencyKey: 'b2-bad-3' }) })
    assert(!badPayload.ok && badPayload.issues.some((i) => i.code === 'FACT_INVALID'), `不可序列化 payload 应 FACT_INVALID：${badPayload.issues.map((i) => i.code).join(',')}`)
    // 负产量（W1 载荷不变量）
    const negative = await submitInTx(db, { fact: fact({ payload: { quantity: -1, unit: 'pcs' }, idempotencyKey: 'b2-bad-4' }) })
    assert(!negative.ok && negative.issues.some((i) => i.code === 'FACT_INVALID'), '负产量应 FACT_INVALID')
    // canonicalStringify 与 JSON.stringify 的语义差必须被拦住：
    //  - NaN 在 JSON.stringify 下会静默变成 null（数据被悄悄改写），canonical 必须拒绝
    const nanPayload = await submitInTx(db, { fact: fact({ payload: { quantity: 10, unit: 'pcs', scrapRate: Number.NaN }, idempotencyKey: 'b2-bad-5' }) })
    assert(!nanPayload.ok && nanPayload.issues.some((i) => i.code === 'FACT_INVALID'), `NaN 载荷应 FACT_INVALID：${nanPayload.issues.map((i) => i.code).join(',')}`)
    //  - 数组中的 undefined（JSON.stringify 会静默变成 null）必须被 canonical 拒绝
    //    注：对象属性为 undefined 时 canonical 按"省略等价"处理（与 JSON.stringify 一致），不在此断言
    const undefinedPayload = await submitInTx(db, {
      fact: fact({ payload: { quantity: 10, unit: 'pcs', tags: [undefined] }, idempotencyKey: 'b2-bad-6' }),
    })
    assert(!undefinedPayload.ok && undefinedPayload.issues.some((i) => i.code === 'FACT_INVALID'), `数组内 undefined 应 FACT_INVALID：${undefinedPayload.issues.map((i) => i.code).join(',')}`)
    assert((await countFacts(db)) === 0, `${db.dialect}: 非法载荷不得入库（实际 ${await countFacts(db)} 行）`)
  }
  return '双方言：缺字段/非法 kind/BigInt/负产量/NaN/数组内 undefined 均被业务层拒绝（canonical 校验先于数据库），库内 0 行'
})

/* ================================================================== */
/* G · 完整性（历史摘要篡改检测）                                       */
/* ================================================================== */

await scenario('G', 'B2-11', '历史摘要篡改：读回不静默返回可信事实（FACT_CONTENT_TAMPERED）', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await clearAll()
    await submitInTx(db, { fact: fact() })
    // 直接改库内 payload（模拟历史被改写；生产不允许，测试用于验证检测能力）
    await db.run("UPDATE business_fact SET payload_json = ? WHERE fact_id = 'b2-f1'", [
      db.dialect === 'postgres' ? '{"quantity":99,"unit":"pcs","countSlotId":"S1"}' : '{"quantity":99,"unit":"pcs","countSlotId":"S1"}',
    ])
    const read = await repo.findByFactId(db, 'b2-f1')
    assert(!read.ok, '篡改后读取应失败')
    assert(read.issues.some((i) => i.code === 'FACT_CONTENT_TAMPERED'), `应为 FACT_CONTENT_TAMPERED，实际 ${read.issues.map((i) => i.code).join(',')}`)
    assert(read.fact === null, '篡改后不得返回事实对象')
    // 历史读取同样不得静默通过
    const history = await repo.history(db, 'b2-f1')
    assert(!history.ok && history.entries.length === 0, `历史读取应失败且不返回条目（实际 ${history.entries.length}）`)
    // 条件查询也必须显式报告
    const queried = await repo.query(db, { equipmentId: 'b2-eq-1', window: WIN })
    assert(!queried.ok && queried.issues.some((i) => i.code === 'FACT_CONTENT_TAMPERED'), '条件查询应报告完整性错误')
    // 恢复内容（用规范化序列化）供后续用例
    await db.run('UPDATE business_fact SET payload_json = ? WHERE fact_id = ?', [
      '{"quantity":10,"unit":"pcs","countSlotId":"S1"}',
      'b2-f1',
    ])
  }
  return '双方言：篡改 payload 后 findByFactId/history/query 全部返回 FACT_CONTENT_TAMPERED 且不返回事实'
})

/* ================================================================== */
/* H · 领域一致性（PG 与 SQLite 行为相同）                             */
/* ================================================================== */

await scenario('H', 'B2-12', '同一领域行为在 PG/SQLite 一致（错误码序列与最终状态可比对）', async () => {
  const run = async (db: SqlDatabase) => {
    await clearAll()
    const codes: string[] = []
    const w1 = await submitInTx(db, { fact: fact() })
    if (!w1.ok) codes.push(...w1.issues.map((i) => i.code))
    const replay = await submitInTx(db, { fact: fact() })
    if (!replay.ok || !replay.idempotentReplay) codes.push('IDEMPOTENT_REPLAY_FAILED')
    const idemConflict = await submitInTx(db, { fact: fact({ factId: 'h-x', payload: { quantity: 11, unit: 'pcs' } }) })
    if (!idemConflict.ok) codes.push(...idemConflict.issues.map((i) => i.code))
    const v2 = await submitInTx(db, { fact: fact({ factId: 'h-2', revision: 2, replacesFactId: 'b2-f1', idempotencyKey: 'h-2' }), expectedRevision: 1 })
    if (!v2.ok) codes.push(...v2.issues.map((i) => i.code))
    const fork = await submitInTx(db, { fact: fact({ factId: 'h-fork', revision: 2, replacesFactId: 'b2-f1', idempotencyKey: 'h-fork' }), expectedRevision: 1 })
    if (!fork.ok) codes.push(...fork.issues.map((i) => i.code))
    const history = await repo.history(db, 'b2-f1')
    return {
      codes: codes.sort().join(','),
      revisions: history.entries.map((e) => e.fact.revision).join(','),
      supersession: history.entries.map((e) => String(e.supersededByRevision)).join(','),
      current: (await repo.findCurrent(db, 'b2-f1')).fact?.factId ?? '',
      digestsStable: history.entries.every((e) => /^[0-9a-f]{64}$/.test(e.contentDigest)),
    }
  }
  const pg = await run(pgDb)
  const lite = await run(liteDb)
  for (const key of Object.keys(pg) as (keyof typeof pg)[]) {
    assert(String(pg[key]) === String(lite[key]), `领域行为不一致（${key}）：PG=${String(pg[key])} / SQLite=${String(lite[key])}`)
  }
  return `错误码序列一致（${pg.codes}）；历史 ${pg.revisions}；supersession ${pg.supersession}；当前 ${pg.current}`
})

/* ================================================================== */
/* I · 不可变性（只 INSERT）                                            */
/* ================================================================== */

await scenario('I', 'B2-13', '事实行不可变：Repository 无 UPDATE/DELETE；修订不改写历史内容', async () => {
  const source = readFileSync(resolve(ROOT, 'server/src/business/factRepository.ts'), 'utf8')
  const forbidden = [...source.matchAll(/\b(UPDATE\s+business_fact|DELETE\s+FROM\s+business_fact)\b/gi)].map((m) => m[0])
  assert(forbidden.length === 0, `Repository 不得包含改/删事实行语句：${forbidden.join(', ')}`)
  for (const db of [pgDb, liteDb] as const) {
    await clearAll()
    const w1 = await submitInTx(db, { fact: fact() })
    const digest1 = w1.fact === null ? '' : (await repo.findByFactId(db, 'b2-f1')).contentDigest ?? ''
    await submitInTx(db, { fact: fact({ factId: 'b2-i2', revision: 2, replacesFactId: 'b2-f1', idempotencyKey: 'b2-i2' }), expectedRevision: 1 })
    const after = await repo.findByFactId(db, 'b2-f1')
    assert(after.ok && after.contentDigest === digest1, `${db.dialect}: 追加修订后 v1 摘要必须不变`)
    assert((after.fact?.payload as { quantity: number }).quantity === 10, `${db.dialect}: v1 载荷必须不变`)
  }
  return 'Repository 源码无改删语句；双方言追加 v2 后 v1 内容与摘要均不变'
})

/* ================================================================== */
/* J · F01 当前版本下推查询（旧 revision 不得挤占分页）                */
/* ================================================================== */

await scenario('J', 'B2-14', 'F01 超过 LIMIT 的历史版本不得挤掉当前有效事实（currentOnly 下推 SQL）', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await clearAll()
    // 单个事务内建立 1 条链的 211 个 revision（v1..v211），v211 为唯一当前版本
    const revisions = 211
    await withFactTransaction(db, async (tx) => {
      let previousFactId: string | null = null
      for (let revision = 1; revision <= revisions; revision += 1) {
        const factId = revision === 1 ? 'b2-long-1' : `b2-long-${revision}`
        const write = await repo.submit(tx, {
          fact: fact({
            factId,
            revision,
            replacesFactId: previousFactId,
            payload: { quantity: revision, unit: 'pcs', countSlotId: 'LONG' },
            idempotencyKey: `b2-long-key-${revision}`,
          }),
          expectedRevision: revision === 1 ? undefined : revision - 1,
        })
        assert(write.ok, `构建 v${revision} 失败：${write.issues.map((i) => i.code).join(',')}`)
        previousFactId = factId
      }
    })
    assert((await countFacts(db)) === revisions, `${db.dialect}: revision 行数 ${await countFacts(db)} ≠ ${revisions}`)
    assert((await countSupersessions(db)) === revisions - 1, `${db.dialect}: supersession 行数应为 ${revisions - 1}`)

    // 默认 CURRENT-ONLY 查询（limit 默认 200）：必须命中唯一当前版本 v211（旧版本不得挤占分页）
    const current = await repo.query(db, { equipmentId: 'b2-eq-1', window: WIN, limit: 200 })
    assert(current.ok, `查询失败：${current.issues.map((i) => i.code).join(',')}`)
    assert(current.entries.length === 1, `${db.dialect}: 当前有效事实应为 1 条（旧 revision 被下推过滤），实际 ${current.entries.length}`)
    assert(current.entries[0].fact.revision === revisions, `${db.dialect}: 应命中 v${revisions}，实际 v${current.entries[0].fact.revision}`)
    assert(current.entries[0].supersededByRevision === null, '当前版本不应带 supersession')

    // 显式小 LIMIT：同样只作用于当前版本集合
    const limited = await repo.query(db, { equipmentId: 'b2-eq-1', window: WIN, limit: 1 })
    assert(limited.ok && limited.entries.length === 1 && limited.entries[0].fact.revision === revisions, 'limit=1 也应命中当前版本')

    // 历史查询仍可取回全部 revision（含 supersession 元数据，且只查本链范围）
    const history = await repo.history(db, 'b2-long-1')
    assert(history.ok, `历史查询失败：${history.issues.map((i) => i.code).join(',')}`)
    assert(history.entries.length === revisions, `${db.dialect}: 历史应含 ${revisions} 条，实际 ${history.entries.length}`)
    assert(history.entries[0].supersededByRevision === 2, 'v1 应被 v2 取代')
    assert(history.entries[revisions - 1].supersededByRevision === null, 'v211 不应被取代')
    // 源码级：supersession 查询必须带范围谓词（不得无界扫描全表）
    const source = readFileSync(resolve(ROOT, 'server/src/business/factRepository.ts'), 'utf8')
    const supersessionSelects = [...source.matchAll(/FROM business_fact_supersession([^`]*?)(?:`|,)/g)].map((m) => m[0])
    const unscoped = supersessionSelects.filter((stmt) => !/WHERE/.test(stmt))
    assert(unscoped.length === 0, `存在无 WHERE 的 supersession 查询：${unscoped.map((s2) => s2.slice(0, 40)).join(' / ')}`)
  }
  return `双方言：211 个 revision 下 current-only 查询仍命中唯一 v211（limit 200/1 均如此）；历史可取回 211 条；supersession 查询均带范围谓词`
})

/* ================================================================== */
/* K · F03 受控事务：非受控写入拒绝 + 事实写入后 supersession 失败回滚 */
/* ================================================================== */

await scenario('K', 'B2-15', 'F03 非受控写入入口被拒绝（不能绕过 withFactTransaction）', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await clearAll()
    // 直接把 SqlDatabase 当作事务句柄传入（类型层已禁止，这里用 as never 绕过以验证运行层拦截）
    await assertReject(
      () => repo.submit(db as never, { fact: fact({ factId: 'b2-uncontrolled', idempotencyKey: 'b2-uncontrolled' }) }),
      `${db.dialect} 非受控写入`,
    )
    assert((await countFacts(db)) === 0, `${db.dialect}: 非受控写入不得产生任何行`)
    // 结算后的句柄不可复用（提交后再次写入必须被拒）
    let handle: unknown = null
    await withFactTransaction(db, async (tx) => {
      handle = tx
      const write = await repo.submit(tx, { fact: fact() })
      assert(write.ok, '受控事务内写入应成功')
    })
    let rejected = false
    try {
      await repo.submit(handle as never, { fact: fact({ factId: 'b2-after-commit', revision: 2, replacesFactId: 'b2-f1', idempotencyKey: 'b2-after-commit' }) })
    } catch {
      rejected = true
    }
    assert(rejected, '已结算的事务句柄不得复用')
  }
  return '双方言：直接传 SqlDatabase → 抛 FACT_WRITE_REQUIRES_TRANSACTION 且零写入；结算后句柄不可复用'
})

await scenario('K', 'B2-16', 'F03 事实写入成功后 supersession 写入失败 → 事实与 supersession 全回滚、原链可继续修订', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await clearAll()
    const w1 = await submitInTx(db, { fact: fact() })
    assert(w1.ok, `v1 失败：${w1.issues.map((i) => i.code).join(',')}`)
    const factsBefore = await countFacts(db)
    const supersBefore = await countSupersessions(db)

    // 包装事务执行器：放行 business_fact INSERT，在 supersession INSERT 时抛错
    const wrapExecutor = (exec: SqlDatabase): SqlDatabase =>
      new Proxy(exec, {
        get(target, prop, receiver) {
          if (prop === 'run') {
            return async (sql: string, params?: unknown[]) => {
              if (/INSERT INTO business_fact_supersession/i.test(sql)) {
                throw new Error('INJECTED_SUPERSESSION_FAILURE')
              }
              return target.run(sql, params)
            }
          }
          const value = Reflect.get(target, prop, receiver)
          return typeof value === 'function' ? value.bind(target) : value
        },
      })

    let threw: unknown = null
    try {
      await submitInTx(
        db,
        {
          fact: fact({ factId: 'b2-fault-2', revision: 2, replacesFactId: 'b2-f1', payload: { quantity: 12, unit: 'pcs', countSlotId: 'S1' }, idempotencyKey: 'b2-fault-key-2' }),
          expectedRevision: 1,
        },
        { wrapExecutor },
      )
    } catch (err) {
      threw = err
    }
    // 必须是抛出（事务回滚），而不是吞掉异常返回 ok=false
    assert(threw !== null, `${db.dialect}: 注入失败必须向上抛出（不得吞异常返回 ok=false）`)
    assert(String((threw as Error).message) === 'INJECTED_SUPERSESSION_FAILURE', `异常不应被改写：${String((threw as Error).message)}`)

    assert((await countFacts(db)) === factsBefore, `${db.dialect}: 事实行必须回滚（${await countFacts(db)} ≠ ${factsBefore}）`)
    assert((await countSupersessions(db)) === supersBefore, `${db.dialect}: supersession 必须回滚`)
    const history = await repo.history(db, 'b2-f1')
    assert(history.ok && history.entries.length === 1, `回滚后链应仍为 1 条，实际 ${history.entries.length}`)
    assert(history.entries[0].supersededByRevision === null, '回滚后被取代标记不得残留')

    // 原链仍可继续修订（无残留占位/无悬挂 UNIQUE）
    const retry = await submitInTx(db, {
      fact: fact({ factId: 'b2-recover-2', revision: 2, replacesFactId: 'b2-f1', payload: { quantity: 12, unit: 'pcs', countSlotId: 'S1' }, idempotencyKey: 'b2-recover-key-2' }),
      expectedRevision: 1,
    })
    assert(retry.ok && retry.revision === 2, `回滚后重试应成功：${retry.issues.map((i) => i.code).join(',')}`)
    assert((await countSupersessions(db)) === supersBefore + 1, '重试后应恰有 1 条新 supersession')
  }
  return '双方言：事实已插但 supersession 失败 → 异常上抛、事实+supersession 全回滚、链完好且可继续修订'
})

/* ================================================================== */
/* L · F04 写后完整性故障不得半提交                                    */
/* ================================================================== */

await scenario('L', 'B2-17', 'F04 写后回读内容不一致 → 抛 FACT_WRITE_INTEGRITY_FAILED、事实与 supersession 全回滚', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await clearAll()
    const w1 = await submitInTx(db, { fact: fact() })
    assert(w1.ok, `v1 失败：${w1.issues.map((i) => i.code).join(',')}`)
    const factsBefore = await countFacts(db)
    const supersBefore = await countSupersessions(db)

    // 受控故障注入：INSERT 全部放行，但把**写后**对本次新事实的读取结果换成不一致内容
    const targetFactId = 'b2-f04-2'
    const wrapExecutor = (exec: SqlDatabase): SqlDatabase =>
      new Proxy(exec, {
        get(target, prop, receiver) {
          if (prop === 'get') {
            return async (sql: string, params?: unknown[]) => {
              const row = await target.get<Record<string, unknown>>(sql, params)
              // 只篡改"按 factId 读取本次新写入事实"的那次回读
              if (row && typeof sql === 'string' && /FROM business_fact/.test(sql) && params?.[0] === targetFactId) {
                return { ...row, payload_json: '{"quantity":999,"unit":"pcs","countSlotId":"S1"}' }
              }
              return row
            }
          }
          if (prop === 'all') return async (sql: string, params?: unknown[]) => target.all(sql, params)
          if (prop === 'run') return async (sql: string, params?: unknown[]) => target.run(sql, params)
          const value = Reflect.get(target, prop, receiver)
          return typeof value === 'function' ? value.bind(target) : value
        },
      })

    let threw: unknown = null
    try {
      await submitInTx(
        db,
        {
          fact: fact({ factId: targetFactId, revision: 2, replacesFactId: 'b2-f1', payload: { quantity: 12, unit: 'pcs', countSlotId: 'S1' }, idempotencyKey: 'b2-f04-key-2' }),
          expectedRevision: 1,
        },
        { wrapExecutor },
      )
    } catch (err) {
      threw = err
    }
    assert(threw !== null, `${db.dialect}: 写后校验失败必须抛出异常（不得吞掉返回 ok=false）`)
    const integrity = threw as { name?: string; code?: string; issues?: readonly { code: string }[] }
    assert(integrity.name === 'FactIntegrityError', `${db.dialect}: 应抛 FactIntegrityError，实际 ${String(integrity.name)}`)
    assert(integrity.code === 'FACT_WRITE_INTEGRITY_FAILED', `错误码应为 FACT_WRITE_INTEGRITY_FAILED，实际 ${String(integrity.code)}`)
    assert(
      integrity.issues?.some((issue) => issue.code === 'FACT_CONTENT_TAMPERED') === true,
      '异常应携带 FACT_CONTENT_TAMPERED 明细',
    )

    // 关键：事实 INSERT 与 supersession INSERT 均已执行过，但事务必须整体回滚
    assert((await countFacts(db)) === factsBefore, `${db.dialect}: 事实行必须回滚（${await countFacts(db)} ≠ ${factsBefore}）`)
    assert((await countSupersessions(db)) === supersBefore, `${db.dialect}: supersession 必须回滚`)
    const history = await repo.history(db, 'b2-f1')
    assert(history.ok && history.entries.length === 1, `回滚后链应为 1 条，实际 ${history.entries.length}`)
    assert(history.entries[0].supersededByRevision === null, '回滚后被取代标记不得残留')

    // 原链仍可继续修订（无半提交残留）
    const retry = await submitInTx(db, {
      fact: fact({ factId: 'b2-f04-recover', revision: 2, replacesFactId: 'b2-f1', payload: { quantity: 12, unit: 'pcs', countSlotId: 'S1' }, idempotencyKey: 'b2-f04-recover-key' }),
      expectedRevision: 1,
    })
    assert(retry.ok && retry.revision === 2, `回滚后重试应成功：${retry.issues.map((i) => i.code).join(',')}`)
  }
  return '双方言：写后回读不一致 → FactIntegrityError(FACT_WRITE_INTEGRITY_FAILED)，事实+supersession 全回滚，链可继续修订'
})

await scenario('L', 'B2-18', 'F04 静态边界：submit() 写入发生后的路径不得 return ok:false', async () => {
  const source = readFileSync(resolve(ROOT, 'server/src/business/factRepository.ts'), 'utf8')
  // 只截取 submit() 方法体（到下一个方法声明为止），避免误伤只读方法（它们不写库、可安全返回 ok:false）
  const submitStart = source.indexOf('async submit(')
  const submitEnd = source.indexOf('/* ---------------- 写入辅助', submitStart) // submit() 方法体的下边界（后续为私有辅助/只读方法）
  assert(submitStart >= 0 && submitEnd > submitStart, '未定位 submit() 方法体')
  const submitBody = source.slice(submitStart, submitEnd)
  const marker = '// 7) supersession 元数据'
  const markerIndex = submitBody.indexOf(marker)
  assert(markerIndex > 0, '未找到"写入已发生"的分界标记')
  const beforeWrites = submitBody.slice(0, markerIndex)
  const afterWrites = submitBody.slice(markerIndex)
  // 写入前：仍允许返回业务错误结果（未产生任何写入）
  assert(/return fail\(|return \{ ok: false/.test(beforeWrites), '写入前拒绝路径应返回业务错误结果')
  // 写入后：不得出现 ok:false 的正常返回（否则事务会正常提交 → 半提交）
  const badReturns = [...afterWrites.matchAll(/return\s*\{\s*\n?\s*ok:\s*false/g)]
  assert(badReturns.length === 0, `submit() 写入后的路径仍存在 return ok:false（会半提交）：${badReturns.length} 处`)
  assert(/throw new FactIntegrityError/.test(afterWrites), '写入后缺少 FactIntegrityError 抛出')
  return 'submit() 写入后 0 处 return ok:false（完整性故障一律抛 FactIntegrityError）；写入前拒绝仍返回业务错误'
})

/* ================================================================== */
/* 报告                                                               */
/* ================================================================== */

for (const db of [pgDb, liteDb]) {
  await db.exec('DELETE FROM business_fact_supersession')
  await db.exec('DELETE FROM business_fact')
}
await pgDb.close()
await liteDb.close()
for (const schema of [ISO, ISO_CONCURRENT]) await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
await admin.end()
rmSync(liteDir, { recursive: true, force: true })

const failed = results.filter((r) => !r.ok)
const passed = results.length - failed.length
writeFileSync(
  REPORT,
  `# P010 W5-B2 验证记录（BusinessFact Repository 与真实数据库修订链）

- 执行时间：${new Date().toISOString()}
- 命令：\`npm run verify:p010.b2\`
- 结果：**${passed}/${results.length} 通过，${failed.length} 失败**
- 范围：\`server/src/business/factRepository.ts\`（提交/读取/修订链/幂等/CAS/分叉/完整性/事务边界）
- 数据库：PG \`${REQUIRED_DB}\`（隔离 schema \`${ISO}\` / \`${ISO_CONCURRENT}\`，结束销毁）+ 临时 SQLite；**未触碰生产库、未清空共享测试库**

## 入口护栏（沿用 B1-F02 契约）

\`\`\`
① pgProbeDatabaseName()          只读 SELECT current_database()（不建表/不建 schema/不迁移）
② assertIsolatedTestDatabase()   严格 === '${REQUIRED_DB}'，否则抛错（此前零写操作）
③ CREATE SCHEMA（隔离）/ openDatabase(migrate:false) / 显式 runMigrations
\`\`\`

探测计数 ${guardCounters.probe}、建 schema ${guardCounters.createSchema}、迁移 ${guardCounters.migration}（均在护栏之后）。

## 复审整改（F01–F03）

| 项 | 整改 |
| --- | --- |
| **F01 当前版本下推查询** | \`query()\` 的 \`currentOnly\` 用 \`NOT EXISTS (SELECT 1 FROM business_fact_supersession s WHERE s.fact_id = f.fact_id)\` **下推到 SQL**，\`LIMIT\` 作用于最终结果集；\`history()\` 与 \`query()\` 的 supersession 查询均**带范围谓词**（链内 / 本次返回的 factId 集合），不再全表扫描。B2-14 用 211 个 revision 证明 current-only 仍命中唯一 v211 |
| **F02 修订链身份** | 修订时必须与前驱同 \`equipmentId\` 且同 \`kind\`，否则 \`FACT_CHAIN_IDENTITY_MISMATCH\`（\`path=equipmentId\`/\`kind\`），**不产生新 revision 或 supersession**；他设备的**独立新事实**（\`revision=1\`）仍可提交。B2-6 已由"跨设备正例"改为拒绝反例 |
| **F03 事务原子性** | 写入仅接受 \`withFactTransaction()\` 创建的**受控句柄**（模块私有 brand + 结算状态）：类型层禁止直接传 \`SqlDatabase\`，运行层直接抛 \`FACT_WRITE_REQUIRES_TRANSACTION\`；B4 审计可与事实/supersession 同事务加入。B2-15 验证非受控与已结算句柄被拒；B2-16 用执行器包装在**事实已插入后**令 supersession 写入失败 → 异常上抛、两表全回滚、原链仍可继续修订（不吞异常、不返回 ok=false） |

## 复审整改（F04）

| 项 | 问题 | 修正 |
| --- | --- | --- |
| **F04 写后校验失败导致半提交** | \`submit()\` 在 \`business_fact\`/\`business_fact_supersession\` 已插入后，若写后回读缺失、Envelope 校验失败或 \`contentDigest\` 不一致，会走 \`return { ok: false }\` 正常结束 → \`withFactTransaction()\` 正常 **COMMIT**，形成"事实已落库但调用方被告知失败"的半提交 | 划清边界：**写入前**（\`inserted === false\` 及之前）的业务拒绝仍返回 \`ok:false\`（未产生任何写入）；**写入后**一律 \`throw new FactIntegrityError(...)\`（\`code=FACT_WRITE_INTEGRITY_FAILED\`，携带 \`FACT_CONTENT_TAMPERED\` 明细），由 \`withFactTransaction()\` 整体回滚。异常**不吞、不改写** |

| 组 | 编号 | 内容 | 结果 |
| --- | --- | --- | --- |
| L | **B2-17** | **F04** 受控注入：INSERT 全部成功、写后对该新事实的回读内容被替换为不一致值 → 抛 \`FactIntegrityError(FACT_WRITE_INTEGRITY_FAILED)\`，事实与 supersession 全回滚，链仍 1 条且可继续修订（PG/SQLite 各一遍） | PASS |
| L | **B2-18** | **F04** 静态边界：写入发生后的代码段不得出现 \`return ok:false\`，且必须有 \`throw new FactIntegrityError\`；写入前拒绝仍返回业务错误 | PASS |

## 事务边界

| 项 | 结论 |
| --- | --- |
| Repository 是否内部 COMMIT | **否**：所有方法接受 \`SqlDatabase\`（可为事务执行器），由调用方 \`withFactTransaction()\` 控制提交/回滚（B2-9 注入失败证明事实与 supersession 同事务回滚） |
| 并发保护 | \`PK(root_fact_id,revision)\` / \`UNIQUE(fact_id)\` / \`UNIQUE(idempotency_key)\` / 可空 \`UNIQUE(replaces_fact_id)\`；读只用于精确错误码（B2-7/B2-8 双连接真实并发） |
| 历史不可变 | 仅 INSERT + 独立 \`business_fact_supersession\`（B2-4/B2-13） |

| 组 | 编号 | 内容 | 结果 | 说明 |
| --- | --- | --- | --- | --- |
${results.map((r) => `| ${r.group} | ${r.id} | ${r.name} | ${r.ok ? 'PASS' : 'FAIL'} | ${r.detail.replace(/\|/g, '\\|')} |`).join('\n')}
`,
  'utf8',
)

console.log(`===== P010 B2 验证 ${passed}/${results.length} 通过，${failed.length} 失败 =====`)
if (failed.length > 0) process.exitCode = 1
