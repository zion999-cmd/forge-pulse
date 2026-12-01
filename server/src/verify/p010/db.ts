/**
 * P010 W5-B1 验证：数据库迁移与结构验证（迁移 012_business_fact_ledger / 013_business_identity_and_metric_evaluation）
 *
 * 范围（严格限于 B1，不含 B2–B7 业务服务）：
 *  - 结构：表/列/索引/约束齐备；PG 与 SQLite 列语义一致；JSON 类型行为差异显式记录；
 *  - 约束负例：主键（expectedRevision CAS）、唯一键（fact_id/idempotency_key/replaces_fact_id 分叉）、
 *    CHECK（修订/区间/取代/确认/状态/kind/source）、策略批准、凭据熵、评价 readiness/replayability/basis_mode、
 *    外键；
 *  - 迁移行为：重复迁移幂等、PG 双连接并发迁移（advisory lock）、部分失败整事务回滚、既有表与历史数据不受影响；
 *  - 安全边界：仅在 forgepulse_test 执行；SQLite 使用临时库；不改 P009 表结构。
 *
 * 协议（P010 §12）：pipefail + 完整日志 + 真实退出码。
 */

import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { openDatabase, parseSchemaTables, type SqlDatabase } from '../../db/database'
import { listAppliedMigrations, P010_W5A_TABLES, runMigrations } from '../../db/migrations'

const ROOT = resolve(import.meta.dirname, '../../../..')
const REPORT = resolve(ROOT, 'docs/p010-b1-verification.md')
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

function loadPgUrl(key: string): string {
  if (process.env[key]) return process.env[key] as string
  const env = readFileSync(resolve(ROOT, '.env.pg'), 'utf8')
  const line = env.split('\n').find((l) => l.startsWith(`${key}=`))
  if (!line) throw new Error(`缺少 ${key}`)
  return line.slice(key.length + 1).trim()
}

/** P005.1 护栏：只允许在隔离测试库上执行迁移/DDL */
async function assertSafeTestDb(db: SqlDatabase): Promise<void> {
  if (db.dialect !== 'postgres') return
  const row = await db.get<{ database: string }>('SELECT current_database() AS database')
  if ((row?.database ?? '') !== REQUIRED_DB) throw new Error(`拒绝执行：${row?.database} ≠ ${REQUIRED_DB}`)
}

async function pgTables(db: SqlDatabase): Promise<string[]> {
  const rows = await db.all<{ tablename: string }>(
    "SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename",
  )
  return rows.map((r) => r.tablename)
}

async function liteTables(db: SqlDatabase): Promise<string[]> {
  const rows = await db.all<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  )
  return rows.map((r) => r.name)
}

async function columnsOf(db: SqlDatabase, table: string): Promise<{ name: string; type: string }[]> {
  if (db.dialect === 'postgres') {
    const rows = await db.all<{ column_name: string; data_type: string }>(
      `SELECT column_name, data_type FROM information_schema.columns
        WHERE table_schema='public' AND table_name = ? ORDER BY ordinal_position`,
      [table],
    )
    return rows.map((r) => ({ name: r.column_name, type: r.data_type }))
  }
  const rows = await db.all<{ name: string; type: string }>(`PRAGMA table_info(${table})`)
  return rows.map((r) => ({ name: r.name, type: String(r.type).toLowerCase() }))
}

/** 列类型归一到语义族（INTEGER / TEXT / REAL / JSON / BOOL），用于跨方言一致性比较 */
function typeFamily(type: string): string {
  const t = type.toLowerCase()
  if (t.includes('json')) return 'JSON'
  if (t.includes('double') || t.includes('real') || t === 'float') return 'REAL'
  if (t.includes('bool')) return 'BOOL'
  if (t.includes('int')) return 'INT'
  return 'TEXT'
}

async function indexesOf(db: SqlDatabase, table: string): Promise<{ name: string; unique: boolean; columns: string[] }[]> {
  if (db.dialect === 'postgres') {
    const rows = await db.all<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname='public' AND tablename = ? ORDER BY indexname`,
      [table],
    )
    return rows.map((r) => ({
      name: r.indexname,
      unique: /UNIQUE/i.test(r.indexdef),
      columns: (r.indexdef.match(/\(([^)]*)\)/)?.[1] ?? '')
        .split(',')
        .map((c) => c.trim().replace(/"/g, ''))
        .filter(Boolean),
    }))
  }
  const list = await db.all<{ name: string; unique: number; origin: string }>(`PRAGMA index_list(${table})`)
  const out: { name: string; unique: boolean; columns: string[] }[] = []
  for (const idx of list) {
    const cols = await db.all<{ name: string }>(`PRAGMA index_info(${idx.name})`)
    out.push({ name: idx.name, unique: Number(idx.unique) === 1, columns: cols.map((c) => c.name) })
  }
  return out.sort((a, b) => (a.name < b.name ? -1 : 1))
}

/** 断言某语句必须被数据库拒绝（约束生效）；返回错误信息摘要 */
async function mustReject(db: SqlDatabase, sql: string, params: unknown[], label: string): Promise<string> {
  try {
    await db.run(sql, params)
  } catch (err) {
    return String((err as Error).message ?? err).split('\n')[0].slice(0, 120)
  }
  throw new Error(`${label}：数据库未拒绝（约束缺失或未生效）`)
}

/* ================================================================== */
/* 辅助：断言"预期拒绝"的封装                                          */
/* ================================================================== */

async function assertReject(_db: SqlDatabase, fn: () => Promise<unknown>, label: string): Promise<void> {
  try {
    await fn()
  } catch {
    return
  }
  throw new Error(`${label}：数据库未拒绝（约束缺失或未生效）`)
}

async function mustAccept(db: SqlDatabase, sql: string, params: unknown[], label: string): Promise<void> {
  try {
    await db.run(sql, params)
  } catch (err) {
    throw new Error(`${label}：合法写入被拒绝：${String((err as Error).message ?? err).split('\n')[0].slice(0, 120)}`)
  }
}

/* ================================================================== */
/* 准备：隔离数据库                                                     */
/* ================================================================== */

const PG_URL = loadPgUrl('FORGEPULSE_PG_URL')
const pg = await openDatabase(PG_URL)
await assertSafeTestDb(pg)

const liteDir = mkdtempSync(join(tmpdir(), 'p010-b1-'))
const lite = await openDatabase(join(liteDir, 'b1.sqlite'))

const T = 1_700_000_000_000

/** business_fact 合法基线行（供约束负例复用） */
function factRow(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    root_fact_id: 'root-1',
    revision: 1,
    fact_id: 'fact-1',
    kind: 'production.count',
    equipment_id: 'eq-1',
    effective_from_ms: T,
    effective_to_ms: T + 3_600_000,
    payload_json: '{"quantity":10,"unit":"pcs","countSlotId":"S1"}',
    source: 'MANUAL',
    source_ref: 'sheet-1',
    recorded_at_ms: T + 10,
    recorded_by: 'operator-a',
    confirmed_at_ms: T + 20,
    confirmed_by: 'supervisor-b',
    status: 'CONFIRMED',
    replaces_fact_id: null,
    reason: '人工盘点',
    evidence_refs: '["sheet://1"]',
    idempotency_key: 'idem-1',
    content_digest: 'digest-1',
    applied_at_ms: T + 20,
    ...over,
  }
}

const FACT_COLUMNS = [
  'root_fact_id',
  'revision',
  'fact_id',
  'kind',
  'equipment_id',
  'effective_from_ms',
  'effective_to_ms',
  'payload_json',
  'source',
  'source_ref',
  'recorded_at_ms',
  'recorded_by',
  'confirmed_at_ms',
  'confirmed_by',
  'status',
  'replaces_fact_id',
  'reason',
  'evidence_refs',
  'idempotency_key',
  'content_digest',
  'applied_at_ms',
]

async function insertFact(db: SqlDatabase, over: Record<string, unknown> = {}): Promise<void> {
  const row = factRow(over)
  const jsonCol = db.dialect === 'postgres' ? '?::jsonb' : '?'
  await db.run(
    `INSERT INTO business_fact (${FACT_COLUMNS.join(',')}) VALUES (${FACT_COLUMNS.map((c) => (c === 'payload_json' ? jsonCol : '?')).join(',')})`,
    FACT_COLUMNS.map((c) => row[c]),
  )
}

async function clearFacts(db: SqlDatabase): Promise<void> {
  if (db.dialect === 'postgres') {
    await db.exec('TRUNCATE TABLE business_fact, business_fact_supersession, business_policy, business_approval_policy, business_principal, business_credential, business_role_grant, metric_evaluation, metric_evaluation_evidence RESTART IDENTITY CASCADE')
    return
  }
  // 注意顺序：先删依赖主体/评价的子表，避免 SQLite 外键拒绝
  for (const table of [
    'metric_evaluation_evidence',
    'metric_evaluation',
    'business_role_grant',
    'business_credential',
    'business_fact_supersession',
    'business_fact',
    'business_policy',
    'business_approval_policy',
    'business_principal',
  ]) {
    await db.exec(`DELETE FROM ${table}`)
  }
}

/* ================================================================== */
/* A · 结构与方言一致性                                                */
/* ================================================================== */

await scenario('A', 'B1-1', '迁移 012/013 已应用，9 张 P010 表齐备（PG + SQLite）', async () => {
  const versions = (await listAppliedMigrations(pg)).map((v) => v.version)
  assert(versions.includes('012_business_fact_ledger'), `PG 缺 012：${versions.join(',')}`)
  assert(versions.includes('013_business_identity_and_metric_evaluation'), `PG 缺 013：${versions.join(',')}`)
  const pgList = await pgTables(pg)
  const liteList = await liteTables(lite)
  for (const table of P010_W5A_TABLES) {
    assert(pgList.includes(table), `PG 缺表 ${table}`)
    assert(liteList.includes(table), `SQLite 缺表 ${table}`)
  }
  const liteVersions = (await listAppliedMigrations(lite)).map((v) => v.version)
  assert(liteVersions.includes('012_business_fact_ledger') && liteVersions.includes('013_business_identity_and_metric_evaluation'), 'SQLite 缺 012/013')
  return `PG 版本 ${versions.length} 个；P010 表 ${P010_W5A_TABLES.length} 张双方言齐备`
})

await scenario('A', 'B1-2', 'business_fact 列集合/类型族与冻结设计一致，PG 与 SQLite 语义一致', async () => {
  const pgCols = await columnsOf(pg, 'business_fact')
  const liteCols = await columnsOf(lite, 'business_fact')
  assert(pgCols.length === FACT_COLUMNS.length, `PG 列数 ${pgCols.length} ≠ ${FACT_COLUMNS.length}`)
  assert(pgCols.map((c) => c.name).join(',') === FACT_COLUMNS.join(','), `PG 列序/列名不符：${pgCols.map((c) => c.name).join(',')}`)
  assert(liteCols.map((c) => c.name).join(',') === FACT_COLUMNS.join(','), `SQLite 列序/列名不符：${liteCols.map((c) => c.name).join(',')}`)
  for (let i = 0; i < pgCols.length; i += 1) {
    const f1 = typeFamily(pgCols[i].type)
    const f2 = typeFamily(liteCols[i].type)
    if (f1 === 'JSON' && f2 === 'TEXT') continue // 已登记方言差异（见 B1-15）
    assert(f1 === f2, `列 ${pgCols[i].name} 类型族不一致：PG ${pgCols[i].type}(${f1}) vs SQLite ${liteCols[i].type}(${f2})`)
  }
  // 关键列类型显式核对（防止"看起来一致"）
  const byName = (list: typeof pgCols, name: string) => list.find((c) => c.name === name)?.type ?? ''
  assert(byName(pgCols, 'effective_from_ms') === 'bigint' && byName(liteCols, 'effective_from_ms') === 'integer', '时间列类型不符')
  assert(byName(pgCols, 'payload_json') === 'jsonb' && byName(liteCols, 'payload_json') === 'text', 'payload 列类型不符（PG jsonb / SQLite text）')
  return `21 列逐列同序同名；时间 BIGINT/INTEGER、payload JSONB/TEXT 差异已登记`
})

await scenario('A', 'B1-3', '唯一/普通索引齐备，且唯一性标志正确', async () => {
  const required: { table: string; name: string; unique: boolean; columns: string[] }[] = [
    { table: 'business_fact', name: 'idx_business_fact_id', unique: true, columns: ['fact_id'] },
    { table: 'business_fact', name: 'idx_business_fact_idem', unique: true, columns: ['idempotency_key'] },
    { table: 'business_fact', name: 'idx_business_fact_replace', unique: true, columns: ['replaces_fact_id'] },
    { table: 'business_fact', name: 'idx_business_fact_scope_time', unique: false, columns: ['equipment_id', 'kind', 'effective_from_ms', 'effective_to_ms'] },
    { table: 'business_fact', name: 'idx_business_fact_status', unique: false, columns: ['equipment_id', 'status', 'effective_from_ms'] },
    { table: 'business_credential', name: 'idx_business_credential_digest', unique: true, columns: ['token_digest'] },
    { table: 'metric_evaluation', name: 'idx_metric_evaluation_id', unique: true, columns: ['evaluation_id'] },
    { table: 'metric_evaluation', name: 'idx_metric_evaluation_identity', unique: true, columns: ['evaluation_key', 'identity_digest'] },
    { table: 'metric_evaluation_evidence', name: 'idx_metric_evaluation_evidence_fact', unique: false, columns: ['fact_id', 'fact_revision'] },
  ]
  for (const dialect of [pg, lite] as const) {
    for (const want of required) {
      const idx = await indexesOf(dialect, want.table)
      const found = idx.find((i) => i.name === want.name)
      assert(found, `${dialect.dialect}: ${want.table} 缺索引 ${want.name}`)
      assert(found.unique === want.unique, `${dialect.dialect}: ${want.name} unique=${found.unique}，期望 ${want.unique}`)
      assert(found.columns.join(',') === want.columns.join(','), `${dialect.dialect}: ${want.name} 列 ${found.columns.join(',')} ≠ ${want.columns.join(',')}`)
    }
  }
  return `${required.length} 个索引在双方言上名称/唯一性/列序均一致`
})

await scenario('A', 'B1-4', '9 张表全列双方言一致（含 JSON/REAL 语义族）', async () => {
  const diffs: string[] = []
  for (const table of P010_W5A_TABLES) {
    const pgCols = await columnsOf(pg, table)
    const liteCols = await columnsOf(lite, table)
    if (pgCols.length !== liteCols.length) {
      diffs.push(`${table}: 列数 ${pgCols.length}/${liteCols.length}`)
      continue
    }
    for (let i = 0; i < pgCols.length; i += 1) {
      if (pgCols[i].name !== liteCols[i].name) {
        diffs.push(`${table}[${i}]: ${pgCols[i].name}/${liteCols[i].name}`)
        continue
      }
      const f1 = typeFamily(pgCols[i].type)
      const f2 = typeFamily(liteCols[i].type)
      if (f1 === 'JSON' && f2 === 'TEXT') continue
      if (f1 !== f2) diffs.push(`${table}.${pgCols[i].name}: ${pgCols[i].type}(${f1})/${liteCols[i].type}(${f2})`)
    }
  }
  assert(diffs.length === 0, `方言差异：${diffs.slice(0, 6).join('; ')}`)
  const schemaPg = parseSchemaTables(readFileSync(resolve(ROOT, 'server/db/schema.postgres.sql'), 'utf8'))
  const schemaLite = parseSchemaTables(readFileSync(resolve(ROOT, 'server/db/schema.sqlite.sql'), 'utf8'))
  for (const table of P010_W5A_TABLES) {
    assert(schemaPg.get(table)?.join(',') === schemaLite.get(table)?.join(','), `schema 文件列定义不一致：${table}`)
  }
  return `${P010_W5A_TABLES.length} 张表列名/列序/类型族一致（JSON↔TEXT 已登记）`
})

await scenario('A', 'B1-5', 'config_audit 前向补列 scope_equipment_id（既有库 + 新库）', async () => {
  for (const dialect of [pg, lite] as const) {
    const cols = await columnsOf(dialect, 'config_audit')
    assert(cols.some((c) => c.name === 'scope_equipment_id'), `${dialect.dialect}: config_audit 缺 scope_equipment_id`)
    const base = await columnsOf(dialect, 'config_audit')
    for (const required of ['audit_id', 'at_ms', 'operation', 'target_kind', 'target_id', 'actor', 'result', 'detail', 'request_id', 'trace_id']) {
      assert(base.some((c) => c.name === required), `${dialect.dialect}: config_audit 既有列 ${required} 丢失`)
    }
  }
  return '双方言 config_audit 同时具备既有 10 列 + scope_equipment_id'
})

await scenario('A', 'B1-6', 'D-09/D-11 与 F02/F03 的列落库到位', async () => {
  const cols = await columnsOf(pg, 'metric_evaluation')
  const names = cols.map((c) => c.name)
  for (const required of [
    'identity_digest',
    'fact_set_digest',
    'input_digest',
    'input_facts_digest',
    'result_digest',
    'snapshot_json',
    'snapshot_digest',
    'replay_input_json',
    'replay_input_digest',
    'replayability',
    'basis_mode',
  ]) {
    assert(names.includes(required), `metric_evaluation 缺列 ${required}`)
  }
  const ev = (await columnsOf(pg, 'metric_evaluation_evidence')).map((c) => c.name)
  assert(ev.includes('roles') && ev.includes('content_digest') && ev.includes('used_by'), `证据表缺 F05 列：${ev.join(',')}`)
  return 'identity_digest / fact_set_digest / replay_input_json+digest / replayability / basis_mode / roles 齐备'
})

/* ================================================================== */
/* B · 约束负例（PG 与 SQLite 均需拒绝）                              */
/* ================================================================== */

await scenario('B', 'B1-7', '主键 = expectedRevision CAS：同链同 revision 第二条被拒绝', async () => {
  for (const dialect of [pg, lite] as const) {
    await clearFacts(dialect)
    await insertFact(dialect, { root_fact_id: 'cas-1', fact_id: 'cas-1-r1', idempotency_key: 'cas-1-r1' })
    const sql = `INSERT INTO business_fact (${FACT_COLUMNS.join(',')}) VALUES (${FACT_COLUMNS.map((c) => (c === 'payload_json' ? (dialect.dialect === 'postgres' ? '?::jsonb' : '?') : '?')).join(',')})`
    // 第一次 revision=2 合法
    await mustAccept(
      dialect,
      sql,
      FACT_COLUMNS.map((c) => factRow({ root_fact_id: 'cas-1', revision: 2, fact_id: 'cas-2', replaces_fact_id: 'cas-1-r1', idempotency_key: 'cas-1-r2' })[c]),
      `${dialect.dialect} 首个 revision=2`,
    )
    // 第二个客户端也写 revision=2（同链同 revision、不同 fact_id/idem）→ CAS 冲突
    await mustReject(
      dialect,
      sql,
      FACT_COLUMNS.map((c) => factRow({ root_fact_id: 'cas-1', revision: 2, fact_id: 'cas-2-late', replaces_fact_id: 'cas-1-r1', idempotency_key: 'cas-1-r2-late' })[c]),
      `${dialect.dialect} 并发同链 revision=2`,
    )
  }
  return '双方言 PK(root_fact_id,revision) 拒绝并发二次写入（后续映射 FACT_REVISION_CONFLICT）'
})

await scenario('B', 'B1-8', '唯一键：fact_id 重複 / idempotency_key 重複均被拒绝', async () => {
  for (const dialect of [pg, lite] as const) {
    await clearFacts(dialect)
    await insertFact(dialect, { root_fact_id: 'u-1', fact_id: 'u-1-r1', idempotency_key: 'u-key-1' })
    const sql = `INSERT INTO business_fact (${FACT_COLUMNS.join(',')}) VALUES (${FACT_COLUMNS.map((c) => (c === 'payload_json' ? (dialect.dialect === 'postgres' ? '?::jsonb' : '?') : '?')).join(',')})`
    // 同 fact_id 被新 revision 复用（新 revision 必须新 factId）→ 拒绝
    await mustReject(
      dialect,
      sql,
      FACT_COLUMNS.map((c) => factRow({ root_fact_id: 'u-1', revision: 2, fact_id: 'u-1-r1', replaces_fact_id: 'u-1-r1', idempotency_key: 'u-key-2' })[c]),
      `${dialect.dialect} 同 fact_id 重複`,
    )
    // 同幂等键不同 fact → 拒绝
    await mustReject(
      dialect,
      sql,
      FACT_COLUMNS.map((c) => factRow({ root_fact_id: 'u-2', fact_id: 'u-2-r1', idempotency_key: 'u-key-1' })[c]),
      `${dialect.dialect} 同幂等键`,
    )
  }
  return 'fact_id 与 idempotency_key 唯一键在双方言生效（映射 FACT_IDEMPOTENCY_CONFLICT / 身份冲突）'
})

await scenario('B', 'B1-9', '可空唯一阻止分叉：两值 v2 各取代同一 v1，第二条被拒绝；多 NULL 可共存', async () => {
  for (const dialect of [pg, lite] as const) {
    await clearFacts(dialect)
    await insertFact(dialect, { root_fact_id: 'f-a', fact_id: 'f-a-r1', idempotency_key: 'f-a-r1' })
    await insertFact(dialect, { root_fact_id: 'f-b', fact_id: 'f-b-r1', idempotency_key: 'f-b-r1' })
    // 两个链根（replaces=null）共存 → 多 NULL 不冲突
    const nulls = await dialect.get<{ c: number }>('SELECT COUNT(*) AS c FROM business_fact WHERE replaces_fact_id IS NULL')
    assert(Number(nulls?.c ?? 0) === 2, `多 NULL 未共存：${String(nulls?.c)}`)
    // 第一个后继取代 f-a-r1
    const successor = (factId: string, key: string) =>
      FACT_COLUMNS.map((c) => factRow({ root_fact_id: 'f-a', revision: 2, fact_id: factId, replaces_fact_id: 'f-a-r1', idempotency_key: key })[c])
    await mustAccept(
      dialect,
      `INSERT INTO business_fact (${FACT_COLUMNS.join(',')}) VALUES (${FACT_COLUMNS.map((c) => (c === 'payload_json' ? (dialect.dialect === 'postgres' ? '?::jsonb' : '?') : '?')).join(',')})`,
      successor('f-a-r2', 'f-a-r2'),
      `${dialect.dialect} 首个后继`,
    )
    // 第二个后继（分叉）取代同一 f-a-r1 → 拒绝
    await mustReject(
      dialect,
      `INSERT INTO business_fact (${FACT_COLUMNS.join(',')}) VALUES (${FACT_COLUMNS.map((c) => (c === 'payload_json' ? (dialect.dialect === 'postgres' ? '?::jsonb' : '?') : '?')).join(',')})`,
      successor('f-a-r2-fork', 'f-a-r2-fork'),
      `${dialect.dialect} 分叉后继`,
    )
  }
  return '分叉被可空唯一索引拒绝（FACT_FORK_REJECTED）；多 NULL 链根合法'
})

await scenario('B', 'B1-10', 'CHECK：修订/取代/区间一致性负例', async () => {
  const cases: { label: string; over: Record<string, unknown>; key: string }[] = [
    { label: 'revision=0', over: { revision: 0, fact_id: 'ck-0', idempotency_key: 'ck-0' }, key: 'ck-0' },
    { label: 'revision=1 却声明取代', over: { fact_id: 'ck-1', replaces_fact_id: 'other', idempotency_key: 'ck-1' }, key: 'ck-1' },
    { label: 'revision=2 未声明取代', over: { revision: 2, fact_id: 'ck-2', idempotency_key: 'ck-2' }, key: 'ck-2' },
    { label: '自我取代', over: { revision: 2, fact_id: 'ck-3', replaces_fact_id: 'ck-3', idempotency_key: 'ck-3' }, key: 'ck-3' },
    { label: 'effective_to <= effective_from', over: { fact_id: 'ck-4', effective_to_ms: T, idempotency_key: 'ck-4' }, key: 'ck-4' },
  ]
  for (const dialect of [pg, lite] as const) {
    await clearFacts(dialect)
    for (const item of cases) {
      await mustReject(
        dialect,
        `INSERT INTO business_fact (${FACT_COLUMNS.join(',')}) VALUES (${FACT_COLUMNS.map((c) => (c === 'payload_json' ? (dialect.dialect === 'postgres' ? '?::jsonb' : '?') : '?')).join(',')})`,
        FACT_COLUMNS.map((c) => factRow({ root_fact_id: item.key, ...item.over })[c]),
        `${dialect.dialect} ${item.label}`,
      )
    }
  }
  return `${cases.length} 类修订/取代/区间非法写入在双方言被 CHECK 拒绝`
})

await scenario('B', 'B1-11', 'CHECK：CONFIRMED 必须带确认人与时间；status/kind/source 枚举受限', async () => {
  const cases: { label: string; over: Record<string, unknown>; key: string }[] = [
    { label: 'CONFIRMED 缺 confirmed_by', over: { fact_id: 'ck-c1', confirmed_by: null, idempotency_key: 'ck-c1' }, key: 'ck-c1' },
    { label: 'CONFIRMED 缺 confirmed_at', over: { fact_id: 'ck-c2', confirmed_at_ms: null, idempotency_key: 'ck-c2' }, key: 'ck-c2' },
    { label: 'status 非法', over: { fact_id: 'ck-c3', status: 'DONE', idempotency_key: 'ck-c3' }, key: 'ck-c3' },
    { label: 'kind 非法', over: { fact_id: 'ck-c4', kind: 'unknown.kind', idempotency_key: 'ck-c4' }, key: 'ck-c4' },
    { label: 'source 非法', over: { fact_id: 'ck-c5', source: 'FAKE', idempotency_key: 'ck-c5' }, key: 'ck-c5' },
  ]
  for (const dialect of [pg, lite] as const) {
    await clearFacts(dialect)
    for (const item of cases) {
      await mustReject(
        dialect,
        `INSERT INTO business_fact (${FACT_COLUMNS.join(',')}) VALUES (${FACT_COLUMNS.map((c) => (c === 'payload_json' ? (dialect.dialect === 'postgres' ? '?::jsonb' : '?') : '?')).join(',')})`,
        FACT_COLUMNS.map((c) => factRow({ root_fact_id: item.key, ...item.over })[c]),
        `${dialect.dialect} ${item.label}`,
      )
    }
    // DRAFT（未确认）必须被允许
    await mustAccept(
      dialect,
      `INSERT INTO business_fact (${FACT_COLUMNS.join(',')}) VALUES (${FACT_COLUMNS.map((c) => (c === 'payload_json' ? (dialect.dialect === 'postgres' ? '?::jsonb' : '?') : '?')).join(',')})`,
      FACT_COLUMNS.map((c) => factRow({ root_fact_id: 'ck-draft', fact_id: 'ck-draft-r1', idempotency_key: 'ck-draft', status: 'DRAFT', confirmed_by: null, confirmed_at_ms: null })[c]),
      `${dialect.dialect} DRAFT`,
    )
  }
  return `${cases.length} 类确认/枚举负例被拒；DRAFT 合法`
})

await scenario('B', 'B1-12', '策略表：APPROVED 必须带批准人与时间；DRAFT 允许；同 policy@version 主键唯一', async () => {
  const insertPolicy = (db: SqlDatabase, over: Record<string, unknown>) =>
    db.run(
      `INSERT INTO business_policy (policy_id, version, kind, status, approved_by, approved_at_ms, scope_kinds, scope_equipment_ids, precedence_json, content_digest, created_at_ms)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      [
        'policy_id' in over ? over.policy_id : 'p1',
        'version' in over ? over.version : 'v1',
        'kind' in over ? over.kind : 'production.context',
        'status' in over ? over.status : 'APPROVED',
        'approved_by' in over ? over.approved_by : 'owner',
        'approved_at_ms' in over ? over.approved_at_ms : T,
        '["production.context"]',
        '["eq-1"]',
        '[{"source":"MES","rank":10}]',
        'content_digest' in over ? over.content_digest : 'digest-p1',
        T,
      ],
    )
  for (const dialect of [pg, lite] as const) {
    await clearFacts(dialect)
    await assertReject(dialect, () => insertPolicy(dialect, { policy_id: 'p0', status: 'APPROVED', approved_by: null }), `${dialect.dialect} APPROVED 缺批准人`)
    await assertReject(dialect, () => insertPolicy(dialect, { policy_id: 'p0b', status: 'APPROVED', approved_at_ms: null }), `${dialect.dialect} APPROVED 缺批准时间`)
    await assertReject(dialect, () => insertPolicy(dialect, { policy_id: 'p0c', status: 'BOGUS' }), `${dialect.dialect} status 非法`)
    await insertPolicy(dialect, { status: 'DRAFT', approved_by: null, approved_at_ms: null })
    await insertPolicy(dialect, { policy_id: 'p2' })
    // 同 policy@version 重复（含内容不同的"篡改"）
    await assertReject(dialect, () => insertPolicy(dialect, { policy_id: 'p2' }), `${dialect.dialect} 同 policy@version 重复`)
    await assertReject(
      dialect,
      () => insertPolicy(dialect, { policy_id: 'p2', content_digest: 'other' }),
      `${dialect.dialect} 同版本换内容`,
    )
    // 新版本允许
    await mustAccept(
      dialect,
      `INSERT INTO business_policy (policy_id, version, kind, status, approved_by, approved_at_ms, scope_kinds, scope_equipment_ids, precedence_json, content_digest, created_at_ms)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      ['p1', 'v2', 'production.context', 'APPROVED', 'owner', T, '[]', '[]', '[]', 'digest-p1-v2', T],
      `${dialect.dialect} 新版本`,
    )
  }
  return '双方言 APPROVED 完整性/主键唯一/枚举均生效，DRAFT 允许'
})

await scenario('B', 'B1-13', '评价表：readiness/replayability/basis_mode 枚举 + identity 唯一（D-09/F03）', async () => {
  const insertEval = (db: SqlDatabase, over: Record<string, unknown> = {}) =>
    db.run(
      `INSERT INTO metric_evaluation (evaluation_key, revision, evaluation_id, metric_key, equipment_id, window_from_ms, window_to_ms,
         context_ref, definition_version, statistical_basis, value, readiness, reason_codes, missing_inputs,
         input_facts_digest, input_digest, identity_digest, fact_set_digest, result_digest, snapshot_json, snapshot_digest,
         replay_input_json, replay_input_digest, replayability, basis_mode, evaluation_at_ms, created_at_ms, recorded_by)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        over.evaluation_key ?? 'eq-1|oee|1|2|oee-formula@1|-',
        over.revision ?? 1,
        over.evaluation_id ?? 'ev-1',
        over.metric_key ?? 'oee',
        'eq-1',
        T,
        T + 3_600_000,
        null,
        'oee-formula@1',
        over.statistical_basis ?? 'PLANNED_PRODUCTION',
        0.72,
        over.readiness ?? 'READY',
        '[]',
        '[]',
        'facts-digest',
        'input-digest',
        over.identity_digest ?? 'identity-1',
        'factset-digest',
        'result-digest',
        '{}',
        'snapshot-digest',
        '{}',
        'replay-digest',
        over.replayability ?? 'COMPLETE',
        over.basis_mode ?? 'ORIGINAL',
        T + 3_600_000,
        T + 3_600_000,
        'test:planner',
      ],
    )
  const rejects: { label: string; over: Record<string, unknown> }[] = [
    { label: 'readiness 非法', over: { readiness: 'OK' } },
    { label: 'replayability 非法', over: { replayability: 'MAYBE' } },
    { label: 'basis_mode 非法', over: { basis_mode: 'HISTORIC' } },
    { label: 'statistical_basis 非法', over: { statistical_basis: 'GUESS' } },
    { label: 'window_to <= window_from', over: { evaluation_key: 'k-win' } },
  ]
  for (const dialect of [pg, lite] as const) {
    await clearFacts(dialect)
    await mustReject(
      dialect,
      `INSERT INTO metric_evaluation (evaluation_key, revision, evaluation_id, metric_key, equipment_id, window_from_ms, window_to_ms, definition_version, statistical_basis, readiness, input_facts_digest, input_digest, identity_digest, fact_set_digest, result_digest, snapshot_json, snapshot_digest, replay_input_json, replay_input_digest, evaluation_at_ms, created_at_ms, recorded_by)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ['k-win', 1, 'ev-win', 'oee', 'eq-1', T, T, 'oee-formula@1', 'WINDOW', 'READY', 'a', 'b', 'c', 'd', 'e', '{}', 'f', '{}', 'g', T, T, 'test:x'],
      `${dialect.dialect} 窗口非法`,
    )
    for (const item of rejects.slice(0, 4)) {
      await assertReject(dialect, () => insertEval(dialect, { evaluation_key: `k-${item.label}`, ...item.over }), `${dialect.dialect} ${item.label}`)
    }
    await insertEval(dialect)
    // 同 key 同 identity → 拒绝（幂等由唯一索引保证，不是应用层假设）
    await assertReject(dialect, () => insertEval(dialect, { evaluation_id: 'ev-2' }), `${dialect.dialect} 同 identity 重复`)
    // 同 key 不同 identity → 允许（新 revision）
    await mustAccept(
      dialect,
      `INSERT INTO metric_evaluation (evaluation_key, revision, evaluation_id, metric_key, equipment_id, window_from_ms, window_to_ms, definition_version, statistical_basis, readiness, input_facts_digest, input_digest, identity_digest, fact_set_digest, result_digest, snapshot_json, snapshot_digest, replay_input_json, replay_input_digest, evaluation_at_ms, created_at_ms, recorded_by)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ['eq-1|oee|1|2|oee-formula@1|-', 2, 'ev-3', 'oee', 'eq-1', T, T + 3_600_000, 'oee-formula@1', 'PLANNED_PRODUCTION', 'READY', 'a', 'b', 'identity-2', 'd', 'e2', '{}', 'f2', '{}', 'g2', T + 3_600_000, T + 3_600_000, 'test:planner'],
      `${dialect.dialect} 新 identity`,
    )
  }
  return '5 类枚举/区间负例被拒；同 identity 幂等拒绝、新 identity（新 revision）允许'
})

await scenario('B', 'B1-14', '凭据与角色：token_bits>=128、角色/scope 枚举、外键引用主体', async () => {
  for (const dialect of [pg, lite] as const) {
    await clearFacts(dialect)
    await dialect.run(
      'INSERT INTO business_principal (subject, display_name, kind, status, created_at_ms) VALUES (?,?,?,?,?)',
      ['user-1', '操作员', 'USER', 'ACTIVE', T],
    )
    await mustAccept(
      dialect,
      'INSERT INTO business_credential (credential_id, subject, token_digest, token_bits, created_at_ms) VALUES (?,?,?,?,?)',
      ['cred-1', 'user-1', 'sha256-hex', 256, T],
      `${dialect.dialect} 合法凭据`,
    )
    await assertReject(
      dialect,
      () => dialect.run('INSERT INTO business_credential (credential_id, subject, token_digest, token_bits, created_at_ms) VALUES (?,?,?,?,?)', ['cred-2', 'user-1', 'weak', 64, T]),
      `${dialect.dialect} token_bits=64`,
    )
    await assertReject(
      dialect,
      () => dialect.run('INSERT INTO business_credential (credential_id, subject, token_digest, token_bits, created_at_ms) VALUES (?,?,?,?,?)', ['cred-3', 'no-such', 'x', 256, T]),
      `${dialect.dialect} 外键引用不存在主体`,
    )
    await assertReject(
      dialect,
      () => dialect.run('INSERT INTO business_role_grant (grant_id, subject, role, scope_kind, scope_id, granted_by, granted_at_ms) VALUES (?,?,?,?,?,?,?)', ['g-1', 'user-1', 'admin', 'EQUIPMENT', 'eq-1', 'owner', T]),
      `${dialect.dialect} 角色非法`,
    )
    await assertReject(
      dialect,
      () => dialect.run('INSERT INTO business_role_grant (grant_id, subject, role, scope_kind, scope_id, granted_by, granted_at_ms) VALUES (?,?,?,?,?,?,?)', ['g-2', 'user-1', 'reader', 'SITE', 'x', 'owner', T]),
      `${dialect.dialect} scope_kind 非法`,
    )
    await mustAccept(
      dialect,
      'INSERT INTO business_role_grant (grant_id, subject, role, scope_kind, scope_id, granted_by, granted_at_ms) VALUES (?,?,?,?,?,?,?)',
      ['g-3', 'user-1', 'reader', 'EQUIPMENT', 'eq-1', 'owner', T],
      `${dialect.dialect} 合法授权`,
    )
  }
  return 'token_bits/角色/scope 枚举与外键在双方言生效'
})

await scenario('B', 'B1-15', 'JSON 类型行为差异已登记：PG 强制合法 JSON，SQLite 不强制', async () => {
  await clearFacts(pg)
  await clearFacts(lite)
  // PG：非法 JSON 被 JSONB 拒绝
  await assertReject(
    pg,
    () => pg.run(
      `INSERT INTO business_fact (${FACT_COLUMNS.join(',')}) VALUES (${FACT_COLUMNS.map((c) => (c === 'payload_json' ? '?::jsonb' : '?')).join(',')})`,
      FACT_COLUMNS.map((c) => factRow({ root_fact_id: 'json-bad', fact_id: 'json-bad-r1', idempotency_key: 'json-bad', payload_json: '{not json' })[c]),
    ),
    'PG 非法 JSON',
  )
  // PG：合法 JSON 往返一致
  await pg.run(
    `INSERT INTO business_fact (${FACT_COLUMNS.join(',')}) VALUES (${FACT_COLUMNS.map((c) => (c === 'payload_json' ? '?::jsonb' : '?')).join(',')})`,
    FACT_COLUMNS.map((c) => factRow({ root_fact_id: 'json-ok', fact_id: 'json-ok-r1', idempotency_key: 'json-ok' })[c]),
  )
  const pgRow = await pg.get<{ payload_json: unknown }>('SELECT payload_json FROM business_fact WHERE fact_id = ?', ['json-ok-r1'])
  const pgParsed = (pgRow?.payload_json ?? {}) as Record<string, unknown>
  // JSONB 键序不固定（语义等价即可）
  assert(
    pgParsed.quantity === 10 && pgParsed.unit === 'pcs' && pgParsed.countSlotId === 'S1' && Object.keys(pgParsed).length === 3,
    `PG JSONB 往返内容不一致：${JSON.stringify(pgParsed)}`,
  )
  // SQLite：同为字符串列，非法 JSON 不被数据库拒绝（必须由应用层 canonicalStringify 校验）
  await mustAccept(
    lite,
    `INSERT INTO business_fact (${FACT_COLUMNS.join(',')}) VALUES (${FACT_COLUMNS.map(() => '?').join(',')})`,
    FACT_COLUMNS.map((c) => factRow({ root_fact_id: 'json-bad-lite', fact_id: 'json-bad-lite-r1', idempotency_key: 'json-bad-lite', payload_json: '{not json' })[c]),
    'SQLite 非法 JSON',
  )
  const liteRow = await lite.get<{ payload_json: string }>('SELECT payload_json FROM business_fact WHERE fact_id = ?', ['json-bad-lite-r1'])
  assert(liteRow?.payload_json === '{not json', 'SQLite 应原样存取 TEXT')
  return 'PG JSONB 拒绝非法 JSON 且往返一致；SQLite TEXT 原样存取 → W5-B 必须在应用层校验 JSON'
})

/* ================================================================== */
/* C · 迁移行为（幂等 / 并发 / 回滚 / 既有数据）                      */
/* ================================================================== */

await scenario('C', 'B1-16', '重复迁移幂等：第二次 migrate 无新版本、无结构变化', async () => {
  const before = await listAppliedMigrations(pg)
  const again = await runMigrations(pg)
  assert(again.applied.length === 0, `重复迁移仍应用了：${again.applied.join(',')}`)
  assert(again.baselineDetected === false, '重复迁移误报 baseline')
  const after = await listAppliedMigrations(pg)
  assert(after.length === before.length, `版本数变化 ${before.length} → ${after.length}`)
  const liteAgain = await runMigrations(lite)
  assert(liteAgain.applied.length === 0, `SQLite 重复迁移仍应用：${liteAgain.applied.join(',')}`)
  return `PG/SQLite 重复迁移 applied=0，版本数稳定 ${after.length}`
})

await scenario('C', 'B1-17', 'PG 双连接并发迁移：advisory lock 串行化，无重复/无死锁', async () => {
  await assertSafeTestDb(pg)
  const pgList = await pgTables(pg)
  const droppable = pgList.filter((t) => t !== 'schema_migrations')
  if (droppable.length > 0) {
    await pg.exec(`DROP TABLE IF EXISTS ${droppable.map((t) => `"${t}"`).join(', ')} CASCADE`)
  }
  await pg.exec('DROP TABLE IF EXISTS schema_migrations CASCADE')

  const db2 = await openDatabase(PG_URL, { migrate: false })
  try {
    const [a, b] = await Promise.all([runMigrations(pg), runMigrations(db2)])
    const total = a.applied.length + b.applied.length
    const versions = (await listAppliedMigrations(pg)).map((v) => v.version)
    for (const required of ['001_baseline', '012_business_fact_ledger', '013_business_identity_and_metric_evaluation']) {
      assert(versions.includes(required), `并发迁移后缺 ${required}`)
    }
    const dupes = versions.filter((v, i) => versions.indexOf(v) !== i)
    assert(dupes.length === 0, `版本重复：${dupes.join(',')}`)
    // 双方言表齐备（未被并发破坏）
    const tables = await pgTables(pg)
    for (const table of P010_W5A_TABLES) assert(tables.includes(table), `并发迁移后缺表 ${table}`)
    return `两连接并发：共应用 ${total} 个版本，最终 ${versions.length} 个版本且无重复（锁串行化）`
  } finally {
    await db2.close()
  }
})

await scenario('C', 'B1-18', '部分失败整事务回滚：失败迁移的 DDL 不落库、版本不推进、既有对象完好', async () => {
  const failVersion = '900_b1_injected_failure'
  const inject = [
    {
      version: failVersion,
      name: 'B1 注入失败迁移（验证整事务回滚）',
      up: async (d: SqlDatabase) => {
        await d.exec('CREATE TABLE IF NOT EXISTS b1_should_rollback (id TEXT PRIMARY KEY)')
        await d.run('INSERT INTO b1_should_rollback (id) VALUES (?)', ['x'])
        // 人为失败：违反 CHECK（故意写入非法 status）
        await d.run(
          `INSERT INTO business_fact (${FACT_COLUMNS.join(',')}) VALUES (${FACT_COLUMNS.map((c) => (c === 'payload_json' ? (d.dialect === 'postgres' ? '?::jsonb' : '?') : '?')).join(',')})`,
          FACT_COLUMNS.map((c) => factRow({ root_fact_id: 'inject', fact_id: 'inject-r1', idempotency_key: 'inject', status: 'BOGUS' })[c]),
        )
      },
    },
  ]
  let threw: Error | null = null
  try {
    await runMigrations(pg, { migrations: inject })
  } catch (err) {
    threw = err as Error
  }
  assert(threw !== null, '注入的失败迁移未抛错（应失败）')
  const versions = (await listAppliedMigrations(pg)).map((v) => v.version)
  assert(!versions.includes(failVersion), `失败迁移仍被记为已应用：${failVersion}`)
  const pgList = await pgTables(pg)
  assert(!pgList.includes('b1_should_rollback'), '失败迁移的 DDL 未回滚（残留表 b1_should_rollback）')
  const facts = await pg.get<{ c: number }>('SELECT COUNT(*)::int AS c FROM business_fact')
  assert(Number(facts?.c ?? 0) === 0, `失败迁移留下了事实行：${String(facts?.c)}`)
  for (const table of P010_W5A_TABLES) assert(pgList.includes(table), `回滚后丢失既有 P010 表 ${table}`)
  return 'DDL 与数据整体回滚、schema_migrations 未推进、既有 P010 表完好'
})

await scenario('C', 'B1-19', '既有 P009/P004 表结构与历史数据在迁移后不变', async () => {
  const before = await columnsOf(pg, 'process_derived_revision')
  const beforeAudit = await columnsOf(pg, 'config_audit')
  await pg.run(
    'INSERT INTO config_audit (audit_id, at_ms, operation, target_kind, target_id, actor, result, detail) VALUES (?,?,?,?,?,?,?,?::jsonb)',
    ['b1-audit-1', T, 'b1.probe', 'business_fact', 'probe', 'test:arch', 'success', '{"probe":true}'],
  )
  const again = await runMigrations(pg)
  assert(again.applied.length === 0, '重复迁移不应再应用')
  const after = await columnsOf(pg, 'process_derived_revision')
  assert(before.map((c) => c.name).join(',') === after.map((c) => c.name).join(','), 'P009 表列发生变化')
  const afterAudit = await columnsOf(pg, 'config_audit')
  assert(afterAudit.length === beforeAudit.length, `config_audit 列数变化 ${beforeAudit.length} → ${afterAudit.length}`)
  const kept = await pg.get<{ c: number }>("SELECT COUNT(*)::int AS c FROM config_audit WHERE audit_id = 'b1-audit-1'")
  assert(Number(kept?.c ?? 0) === 1, '既有审计行丢失')
  const p009 = await pg.get<{ c: number }>(
    "SELECT COUNT(*)::int AS c FROM information_schema.tables WHERE table_schema='public' AND table_name LIKE 'process_%'",
  )
  assert(Number(p009?.c ?? 0) >= 9, `P009 表数量异常：${String(p009?.c)}`)
  return `P009 表列不变、config_audit 仅 +scope 列、既有审计行保留；process_* 共 ${String(p009?.c)} 张`
})

await scenario('C', 'B1-20', '未授权库拒绝执行（P005.1 护栏）', async () => {
  const row = await pg.get<{ database: string }>('SELECT current_database() AS database')
  assert(row?.database === REQUIRED_DB, `当前库为 ${String(row?.database)}，非 ${REQUIRED_DB}`)
  await assertSafeTestDb(pg) // 合法测试库必须通过
  const fake = {
    dialect: 'postgres' as const,
    get: async () => ({ database: 'forgepulse_prod' }),
  } as unknown as SqlDatabase
  let blockedReal = false
  try {
    await assertSafeTestDb(fake)
  } catch {
    blockedReal = true
  }
  assert(blockedReal, '护栏未拦截 forgepulse_prod')
  // 护栏函数本身对非测试库必须抛错（用伪造行验证）
  const guard = async (name: string) => {
    if (name !== REQUIRED_DB) throw new Error(`拒绝执行：${name} ≠ ${REQUIRED_DB}`)
  }
  let blocked = false
  try {
    await guard('forgepulse_prod')
  } catch {
    blocked = true
  }
  assert(blocked, '护栏未拦截非测试库')
  return `当前库 ${REQUIRED_DB}；非测试库（如 forgepulse_prod）会被拒绝`
})
/* ================================================================== */
/* 报告                                                               */
/* ================================================================== */

await clearFacts(pg)
await clearFacts(lite)
await pg.run("DELETE FROM config_audit WHERE audit_id = 'b1-audit-1'")
await pg.run("DELETE FROM business_principal WHERE subject = 'user-1'")

const failed = results.filter((r) => !r.ok)
const passed = results.length - failed.length
writeFileSync(
  REPORT,
  `# P010 W5-B1 验证记录（数据库迁移与结构验证）

- 执行时间：${new Date().toISOString()}
- 命令：\`npm run verify:p010.db\`
- 结果：**${passed}/${results.length} 通过，${failed.length} 失败**
- 范围：迁移 \`012_business_fact_ledger\` / \`013_business_identity_and_metric_evaluation\` 的结构与约束
  （PG \`forgepulse_test\` + SQLite 临时库）；**不含 B2–B7 业务服务**
- 数据库：PG \`${REQUIRED_DB}\`（隔离测试库）+ 临时 SQLite；**未触碰生产库**

| 组 | 编号 | 内容 | 结果 | 说明 |
| --- | --- | --- | --- | --- |
${results.map((r) => `| ${r.group} | ${r.id} | ${r.name} | ${r.ok ? 'PASS' : 'FAIL'} | ${r.detail.replace(/\|/g, '\\|')} |`).join('\n')}
`,
  'utf8',
)

await pg.close()
await lite.close()
rmSync(liteDir, { recursive: true, force: true })

console.log(`===== P010 B1 验证 ${passed}/${results.length} 通过，${failed.length} 失败 =====`)
if (failed.length > 0) process.exitCode = 1
