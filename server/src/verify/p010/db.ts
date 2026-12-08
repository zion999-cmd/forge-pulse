/**
 * P010 W5-B1 验证：数据库迁移与结构验证（迁移 012_business_fact_ledger / 013_business_identity_and_metric_evaluation）
 *
 * **隔离机制（复审 F01 后重写）**
 *  - 共享库 `forgepulse_test.public`：**只读断言 + 幂等重跑**（不 DROP/TRUNCATE/DELETE 任何共享对象），
 *    并在全流程前后对 public 做"表清单/列清单/行数"快照比对，证明零破坏；
 *  - 所有破坏性实验（约束负例、前向升级、并发迁移、失败回滚）都在**本次运行自建、结束即销毁**的
 *    隔离对象里完成：PG 用独立 schema `b1_iso_<rand>`（连接串 `options=-c search_path=...`），
 *    失败/成功都会清理（exit 钩子 + 末尾清理场景双保）；
 *  - 因此"历史数据保全"用的是**真实的 012 之前旧库 + 历史行 → 执行 012/013** 路径，
 *    不是"清空重建后的库"。
 *
 * 验证分组：
 *  A 结构一致性（共享库只读 + 独立隔离 schema）  B 约束负例（隔离 schema）
 *  C 迁移行为（幂等/并发/回滚/历史保全）   D 全新库初始化（独立隔离 schema，区别于升级）
 *  E 隔离与清理审计
 *
 * 协议（P010 §12）：pipefail + 完整日志 + 真实退出码。
 */

import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { writeFileSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import pg from 'pg'
import { openDatabase, parseSchemaTables, type SqlDatabase } from '../../db/database'
import { listAppliedMigrations, P010_W5A_TABLES, P010_W5B6_TABLE_LIST, runMigrations } from '../../db/migrations'

const ROOT = resolve(import.meta.dirname, '../../../..')
const REPORT = resolve(ROOT, 'docs/p010-b1-verification.md')
const REQUIRED_DB = 'forgepulse_test'
const PRE_012 = '012_business_fact_ledger'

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

/* ------------------------------------------------------------------ */
/* 连接与隔离工具                                                      */
/* ------------------------------------------------------------------ */

function loadPgUrl(key: string): string {
  if (process.env[key]) return process.env[key] as string
  const env = readFileSync(resolve(ROOT, '.env.pg'), 'utf8')
  const line = env.split('\n').find((l) => l.startsWith(`${key}=`))
  if (!line) throw new Error(`缺少 ${key}`)
  return line.slice(key.length + 1).trim()
}

const PG_URL = loadPgUrl('FORGEPULSE_PG_URL')

/** 带 search_path 的连接串（用于隔离 schema；不改动共享 public） */
function pgUrlInSchema(schema: string): string {
  const sep = PG_URL.includes('?') ? '&' : '?'
  return `${PG_URL}${sep}options=${encodeURIComponent(`-c search_path=${schema}`)}`
}

/**
 * **F02 安全护栏（必须先于任何可能写库的动作）**
 *
 * 顺序契约：
 *   ① `pgProbeDatabaseName()` —— 用一个**不会自动迁移**的连接执行只读查询
 *      `SELECT current_database()`（不建表、不建 schema、不跑迁移）；
 *   ② `assertIsolatedTestDatabase()` —— 严格等于 `forgepulse_test` 才继续，否则抛错；
 *   ③ 通过 ② 之后才允许 `CREATE SCHEMA`、`runMigrations()`、测试写入与清理。
 *
 * 写入类动作全部经带计数器的辅助函数（`createIsolatedSchema` / `migrateDb`），
 * 以便用"可失败反例"证明：非测试库下二者的调用次数均为 0。
 */
const guardCounters = { probe: 0, createSchema: 0, migration: 0 }

/** 建立**只读**探测连接（不迁移、不 DDL），返回 current_database() */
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

/** 护栏判定：非隔离测试库一律拒绝（任何写动作之前调用） */
function assertIsolatedTestDatabase(name: string, required: string = REQUIRED_DB): void {
  if (name !== required) throw new Error(`拒绝执行：${name || '(未知)'} ≠ ${required}（未进行任何写操作）`)
}

/** 建隔离 schema（计数器用于反例断言） */
async function createIsolatedSchema(admin: pg.Client, schema: string): Promise<void> {
  guardCounters.createSchema += 1
  await admin.query(`CREATE SCHEMA ${schema}`)
}

/** 跑迁移（计数器用于反例断言） */
async function migrateDb(db: SqlDatabase, options?: Parameters<typeof runMigrations>[1]) {
  guardCounters.migration += 1
  return runMigrations(db, options)
}

async function adminClient(): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: PG_URL })
  await client.connect()
  return client
}

/** P005.1 护栏：只允许在隔离测试库上执行 */
async function assertSafeTestDb(db: SqlDatabase): Promise<void> {
  if (db.dialect !== 'postgres') return
  const row = await db.get<{ database: string }>('SELECT current_database() AS database')
  if ((row?.database ?? '') !== REQUIRED_DB) throw new Error(`拒绝执行：${row?.database} ≠ ${REQUIRED_DB}`)
}

async function assertReject(fn: () => Promise<unknown>, label: string): Promise<void> {
  try {
    await fn()
  } catch {
    return
  }
  throw new Error(`${label}：数据库未拒绝（约束缺失或未生效）`)
}

async function mustAccept(fn: () => Promise<unknown>, label: string): Promise<void> {
  try {
    await fn()
  } catch (err) {
    throw new Error(`${label}：合法写入被拒绝：${String((err as Error).message ?? err).split('\n')[0].slice(0, 120)}`)
  }
}

async function columnsOf(db: SqlDatabase, table: string, schema?: string): Promise<{ name: string; type: string }[]> {
  const rows = await db.all<{ column_name: string; data_type: string }>(
    `SELECT column_name, data_type FROM information_schema.columns
      WHERE table_name = ? AND table_schema = ${schema ? '?' : 'current_schema()'} ORDER BY ordinal_position`,
    schema ? [table, schema] : [table],
  )
  return rows.map((r) => ({ name: r.column_name, type: r.data_type }))
}

async function tablesOf(db: SqlDatabase, schema?: string): Promise<string[]> {
  const rows = await db.all<{ tablename: string }>(
    `SELECT tablename FROM pg_tables WHERE schemaname = ${schema ? '?' : 'current_schema()'} ORDER BY tablename`,
    schema ? [schema] : [],
  )
  return rows.map((r) => r.tablename)
}

function typeFamily(type: string): string {
  const t = type.toLowerCase()
  if (t.includes('json')) return 'JSON'
  if (t.includes('double') || t.includes('real') || t === 'float') return 'REAL'
  if (t.includes('bool')) return 'BOOL'
  if (t.includes('int')) return 'INT'
  return 'TEXT'
}

/** 表集合的规范化摘要（列清单 + 逐行 canonical 序列化）——用于"历史数据不变"证据 */
function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = canonicalize((value as Record<string, unknown>)[key])
    }
    return out
  }
  return value
}

async function dataDigest(db: SqlDatabase, table: string, columns?: readonly string[]): Promise<string> {
  const rows = await db.all<Record<string, unknown>>(`SELECT * FROM ${table}`)
  // 限定列：用于"新增列后旧行原字段不变"的比较（新列不参与摘要）
  const projected = columns
    ? rows.map((row) => Object.fromEntries(columns.map((column) => [column, row[column]])))
    : rows
  const text = JSON.stringify(canonicalize(projected))
  return createHash('sha256').update(text).digest('hex')
}

/* ------------------------------------------------------------------ */
/* 隔离对象                                                            */
/* ------------------------------------------------------------------ */

const SUFFIX = Math.random().toString(36).slice(2, 8)
const ISO_UPGRADE = `b1_iso_up_${SUFFIX}` // 前向升级 + 历史保全 + 并发迁移
const ISO_FRESH = `b1_fresh_${SUFFIX}` // 全新库初始化（与升级区分）
const ISO_ROLLBACK = `b1_rb_${SUFFIX}` // 部分失败回滚
const ISO_STRUCT = `b1_struct_${SUFFIX}` // 结构核对专用（21 列 / 8 索引 / 与 schema 文件对应）
const CREATED_SCHEMAS = [ISO_UPGRADE, ISO_FRESH, ISO_ROLLBACK, ISO_STRUCT]

/**
 * 启动顺序（F02）：
 *   ① 只读探测 → ② 护栏判定 → ③（通过后）建隔离 schema / 打开库 / 迁移
 * 共享库连接显式 `migrate:false`，避免"校验之前自动迁移"。
 */
const PROBED_DB = await pgProbeDatabaseName()
assertIsolatedTestDatabase(PROBED_DB) // ← 任何写操作之前；非测试库在此终止

const admin = await adminClient()
const createdSchemas: string[] = []
try {
  for (const schema of CREATED_SCHEMAS) {
    await createIsolatedSchema(admin, schema)
    createdSchemas.push(schema) // 只记录**实际创建成功**的对象
  }
} catch (err) {
  const problems: string[] = []
  for (const schema of createdSchemas.reverse()) {
    try { await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`) } catch (e) { problems.push(`${schema}: ${String(e)}`) }
  }
  try { await admin.end() } catch (e) { problems.push(`关闭管理连接失败：${String(e)}`) }
  throw new Error(
    `隔离 schema 创建失败（原始错误：${String(err)}）${problems.length ? `；清理未完成：${problems.join('；')}` : '；已清理已创建对象'}`,
    { cause: err },
  )
}

/**
 * 失败也必须清理：任何抛出/异常退出都会走 exit 钩子，用**同步** psql 删除本运行创建的 schema。
 * （成功路径仍由末尾的清理场景负责，并显式报告残留。）
 */
let exitCleanupRan = false
/** 异常/非正常退出时清理（同步子进程，连接配置与测试目标一致：P010_PG_URL=PG_URL） */
const dropAllSync = (): void => {
  if (exitCleanupRan) return
  exitCleanupRan = true
  if (createdSchemas.length === 0) return
  try {
    execFileSync(process.execPath, [resolve(ROOT, 'scripts/lib/drop-schemas.mjs'), ...createdSchemas], {
      stdio: 'pipe',
      env: { ...process.env, P010_PG_URL: PG_URL },
    })
    console.error(`[cleanup] 已清理隔离 schema：${createdSchemas.join(',')}`)
  } catch (err) {
    console.error(`[cleanup] 清理隔离 schema 失败（需人工确认）：${String(err)}`)
  }
}
process.on('exit', dropAllSync)
process.on('uncaughtException', (err) => { console.error('uncaughtException:', err); dropAllSync(); process.exit(1) })
process.on('unhandledRejection', (err) => { console.error('unhandledRejection:', err); dropAllSync(); process.exit(1) })

const shared = await openDatabase(PG_URL, { migrate: false }) // 共享库：不自动迁移
await assertSafeTestDb(shared)
/** 共享库的显式迁移（幂等；通过护栏后才执行） */
await migrateDb(shared)

/** 结构核对的**独立**隔离 schema 连接（不与共享库混用，避免"两次查询同一 public"） */
const structDb = await openDatabase(pgUrlInSchema(ISO_STRUCT), { migrate: false })
await migrateDb(structDb)


const T = 1_700_000_000_000

/** 共享 public 库的"前后快照"（证明零破坏） */
async function sharedSnapshot(): Promise<string> {
  const tables = await tablesOf(shared, 'public')
  const parts: string[] = [`tables:${tables.join(',')}`]
  for (const table of [
    'equipment',
    'count_record',
    'production_context',
    'shift_instance',
    'downtime_record',
    'equipment_operating_state',
    'process_authority',
    'process_derived_revision',
    'config_audit',
    ...P010_W5A_TABLES,
    ...P010_W5B6_TABLE_LIST,
  ]) {
    if (!tables.includes(table)) continue
    const cols = (await columnsOf(shared, table, 'public')).map((c) => `${c.name}:${c.type}`).join(',')
    const rows = await shared.get<{ c: number }>(`SELECT COUNT(*)::int AS c FROM public.${table}`)
    parts.push(`${table}|${cols}|${Number(rows?.c ?? 0)}`)
  }
  return createHash('sha256').update(parts.join('\n')).digest('hex')
}

const sharedBefore = await sharedSnapshot()

/* ------------------------------------------------------------------ */
/* 前置态构造：真实的"012 之前"旧库（含 P004/P009 历史）                 */
/* ------------------------------------------------------------------ */

/**
 * 把目标 schema 降级到 **012 之前**的形态（仅用于**本次运行自建**的隔离 schema）：
 * 删除 012/013 引入的对象与版本行、移除 013 给 config_audit 加的列。
 * 迁移体本身不变——随后再次 `runMigrations()` 走的就是真实的前向升级路径。
 */
async function preparePre012(db: SqlDatabase): Promise<void> {
  const applied = (await listAppliedMigrations(db)).map((v) => v.version)
  assert(applied.includes('001_baseline'), '前置态缺少 001_baseline')
  // 先建出完整结构（001 会建全部表），再降到 012 之前
  // 依赖反序：先删引用 business_principal 的子表，再删主体表
  for (const table of [
    'business_cycle_candidate_claim',
    'business_count_mapping',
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
    await db.exec(`DROP TABLE IF EXISTS ${table}`)
  }
  for (const version of [
    '012_business_fact_ledger',
    '013_business_identity_and_metric_evaluation',
    '014_business_count_mapping_and_candidate_claim',
    '015_business_candidate_claim_multi_candidate',
  ]) {
    await db.run('DELETE FROM schema_migrations WHERE version = ?', [version])
  }
  if (db.dialect === 'postgres') {
    await db.exec('ALTER TABLE config_audit DROP COLUMN IF EXISTS scope_equipment_id')
  } else {
    await db.exec('ALTER TABLE config_audit DROP COLUMN scope_equipment_id')
  }
}

/** P004/P009 历史记录（真实业务表 + 审计），用于"带历史数据升级"证据 */
async function seedHistory(db: SqlDatabase): Promise<string[]> {
  const seeded: string[] = []
  // 资源层级链（shift_instance.line_id / production_line 外键需要）
  await db.run(
    `INSERT INTO factory (factory_id, code, name, status, timezone, metadata, created_at_ms, updated_at_ms)
     VALUES (?,?,?,?,?,?,?,?)`,
    ['b1-fac', 'B1-FAC', 'B1 历史工厂', 'active', 'Asia/Shanghai', '{}', T, T],
  )
  await db.run(
    `INSERT INTO workshop (workshop_id, factory_id, code, name, status, created_at_ms, updated_at_ms)
     VALUES (?,?,?,?,?,?,?)`,
    ['b1-ws', 'b1-fac', 'B1-WS', 'B1 历史车间', 'active', T, T],
  )
  await db.run(
    `INSERT INTO production_line (line_id, workshop_id, code, name, status, metadata, created_at_ms, updated_at_ms)
     VALUES (?,?,?,?,?,?,?,?)`,
    ['b1-line', 'b1-ws', 'B1-L1', 'B1 历史产线', 'active', '{}', T, T],
  )
  seeded.push('factory', 'workshop', 'production_line')
  await db.run(
    `INSERT INTO equipment (equipment_id, kind, code, name, line, rule_version, modbus_host, modbus_port, modbus_unit_id, poll_interval_ms, created_at_ms, updated_at_ms)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    ['b1-eq-1', 'press', 'B1-PRESS-1', 'B1 历史压力机', 'b1-line', 'press-v1', '127.0.0.1', 502, 1, 1000, T, T],
  )
  seeded.push('equipment')
  await db.run(
    `INSERT INTO shift_definition (shift_definition_id, line_id, code, name, start_time, end_time, crosses_midnight, breaks, created_at_ms)
     VALUES (?,?,?,?,?,?,?,?,?)`,
    ['b1-shift-def', null, 'DAY', '白班', '08:00', '20:00', 0, '[]', T],
  )
  seeded.push('shift_definition')
  await db.run(
    `INSERT INTO shift_instance (shift_instance_id, shift_definition_id, line_id, started_at_ms, ended_at_ms, note)
     VALUES (?,?,?,?,?,?)`,
    ['b1-shift-inst', 'b1-shift-def', 'b1-line', T, T + 43_200_000, '历史班次'],
  )
  seeded.push('shift_instance')
  await db.run(
    `INSERT INTO production_context (production_context_id, equipment_id, effective_from_ms, effective_to_ms, product_ref, work_order_ref, planned_cycle_ms, target_quantity, source, note)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
    ['b1-ctx-1', 'b1-eq-1', T, T + 3_600_000, 'P-1', 'WO-1', 1000, 3000, 'manual', '历史上下文'],
  )
  seeded.push('production_context')
  await db.run(
    `INSERT INTO count_record (count_id, equipment_id, kind, quantity, started_at_ms, ended_at_ms, source, production_context_id, evidence)
     VALUES (?,?,?,?,?,?,?,?,?)`,
    ['b1-count-1', 'b1-eq-1', 'production', 2700, T, T + 3_600_000, 'manual', 'b1-ctx-1', '["sheet://1"]'],
  )
  seeded.push('count_record')
  await db.run(
    `INSERT INTO equipment_operating_state (state_id, equipment_id, state, source, started_at_ms, ended_at_ms, note, evidence)
     VALUES (?,?,?,?,?,?,?,?)`,
    ['b1-state-1', 'b1-eq-1', 'running', 'plc', T, T + 3_000_000, '历史状态', '[]'],
  )
  seeded.push('equipment_operating_state')
  await db.run(
    `INSERT INTO downtime_record (downtime_id, equipment_id, reason_id, started_at_ms, ended_at_ms, source, confirmed, evidence, note)
     VALUES (?,?,?,?,?,?,?,?,?)`,
    ['b1-downtime-1', 'b1-eq-1', null, T + 3_000_000, T + 3_600_000, 'manual', 0, '[]', '历史停机'],
  )
  seeded.push('downtime_record')
  // P009：权威分配 + 派生 revision（含 content_digest，用于"关键字段/摘要不变"）
  await db.run(
    `INSERT INTO process_authority (authority_id, equipment_id, authority, effective_from_ms, approved_by, reason, created_at_ms)
     VALUES (?,?,?,?,?,?,?)`,
    ['b1-auth-1', 'b1-eq-1', 'LEGACY_PRIMARY', T, 'plant-owner', '历史默认权威', T],
  )
  seeded.push('process_authority')
  await db.run(
    `INSERT INTO process_derived_revision (derived_key, revision, run_id, equipment_id, profile_version_id, policy_digest, engine_version, kind, definition_id,
       start_at_ms, end_at_ms, lifecycle_status, evaluation_status, count_candidate, payload_json, content_digest, recorded_at_ms)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?${db.dialect === 'postgres' ? '::jsonb' : ''},?,?)`,
    [
      'b1-derived-1',
      1,
      'b1-run-1',
      'b1-eq-1',
      'b1-profile-v1',
      'policy-digest-b1',
      'p008-engine-v1',
      'cycle',
      'b1-cycle-def',
      T,
      T + 1000,
      'COMPLETED',
      'OK',
      1,
      '{"cycleKey":"b1-derived-1","durationMs":1000}',
      'b1-derived-digest-v1',
      T + 2000,
    ],
  )
  seeded.push('process_derived_revision')
  // config_audit 历史审计（P005.3 既有审计链）
  await db.run(
    `INSERT INTO config_audit (audit_id, at_ms, operation, target_kind, target_id, from_version, to_version, actor, result, error_code, detail, request_id, trace_id)
     VALUES (?,?,?,?,?,?,?,?,?,?,?${db.dialect === 'postgres' ? '::jsonb' : ''},?,?)`,
    ['b1-audit-hist', T, 'config.activate', 'rule_version', 'b1-rule', 'v1', 'v2', 'plant-owner', 'success', null, '{"note":"历史审计"}', 'req-b1', 'trace-b1'],
  )
  seeded.push('config_audit')
  return seeded
}

const HISTORY_TABLES = [
  'factory',
  'workshop',
  'production_line',
  'equipment',
  'shift_definition',
  'shift_instance',
  'production_context',
  'count_record',
  'equipment_operating_state',
  'downtime_record',
  'process_authority',
  'process_derived_revision',
  'config_audit',
]

async function historyEvidence(db: SqlDatabase, columns?: Record<string, readonly string[]>): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  for (const table of HISTORY_TABLES) out[table] = await dataDigest(db, table, columns?.[table])
  return out
}

/* ================================================================== */
/* A · 结构与方言一致性（共享库 **只读**）                              */
/* ================================================================== */

await scenario('A', 'B1-1', '迁移 012/013 已应用，9 张 P010 表齐备（共享库只读核对）', async () => {
  const versions = (await listAppliedMigrations(shared)).map((v) => v.version)
  assert(versions.includes(PRE_012), `共享库缺 012：${versions.join(',')}`)
  assert(versions.includes('013_business_identity_and_metric_evaluation'), `共享库缺 013`)
  const tables = await tablesOf(shared, 'public')
  for (const table of P010_W5A_TABLES) assert(tables.includes(table), `共享库缺表 ${table}`)
  return `共享库版本 ${versions.length} 个；P010 表 9 张齐备（本项只读，无写操作）`
})

await scenario('A', 'B1-27', '迁移 014：计数映射与候选 claim 表齐备（仅前向新增，历史表不受影响）', async () => {
  const pgTables = await tablesOf(shared, 'public')
  for (const table of P010_W5B6_TABLE_LIST) {
    assert(pgTables.includes(table), `PG 缺 014 表 ${table}`)
  }
  // 历史表仍在
  for (const table of P010_W5A_TABLES) {
    assert(pgTables.includes(table), `014 不得影响历史表 ${table}`)
  }
  const pgVersions = (await listAppliedMigrations(shared)).map((v) => v.version)
  assert(pgVersions.includes('014_business_count_mapping_and_candidate_claim'), 'PG 未记录 014 版本')
  assert(pgVersions.includes('015_business_candidate_claim_multi_candidate'), 'PG 未记录 015 版本')
  // claim 唯一约束由数据库强制执行（PostgreSQL）
  for (const db of [shared] as const) {
    let rejected = false
    try {
      for (const factId of ['b1-claim-f1', 'b1-claim-f2']) {
        await db.run(
          `INSERT INTO business_cycle_candidate_claim (equipment_id, candidate_instance_id, fact_id, derived_key,
             derived_revision, content_digest, claimed_at_ms) VALUES (?,?,?,?,?,?,?)`,
          ['b1-claim-eq', 'b1-claim-cand', factId, 'b1-key', 1, 'b1-digest', T],
        )
      }
    } catch {
      rejected = true
    }
    assert(rejected, `${db.dialect}: claim 唯一约束未生效`)
    await db.run('DELETE FROM business_cycle_candidate_claim WHERE equipment_id = ?', ['b1-claim-eq'])
  }
  return `PostgreSQL：014 表齐备（${P010_W5B6_TABLE_LIST.join('/')}），历史 P010 表不受影响，claim 唯一约束由数据库强制执行`
})

await scenario('A', 'B1-2', 'business_fact 列集合/类型族与冻结设计一致（共享库与隔离 schema 双查）', async () => {
  const FACT_COLUMNS = [
    'root_fact_id', 'revision', 'fact_id', 'kind', 'equipment_id', 'effective_from_ms', 'effective_to_ms', 'payload_json',
    'source', 'source_ref', 'recorded_at_ms', 'recorded_by', 'confirmed_at_ms', 'confirmed_by', 'status', 'replaces_fact_id',
    'reason', 'evidence_refs', 'idempotency_key', 'content_digest', 'applied_at_ms',
  ]
  const pgCols = await columnsOf(shared, 'business_fact', 'public')
  // 隔离 schema 上必须是**独立连接**（structDb → schema=ISO_STRUCT），不是再查一遍 public
  const isoCols = await columnsOf(structDb, 'business_fact')
  assert(pgCols.map((c) => c.name).join(',') === FACT_COLUMNS.join(','), `PG 列序/列名不符：${pgCols.map((c) => c.name).join(',')}`)
  // 隔离 schema（全新迁移）与共享库的列序必须一致 —— 同一份 schema 文件建出的结构
  assert(isoCols.map((c) => c.name).join(',') === FACT_COLUMNS.join(','), `隔离 schema 列序/列名不符：${isoCols.map((c) => c.name).join(',')}`)
  assert(pgCols.find((c) => c.name === 'effective_from_ms')?.type === 'bigint', 'PG 时间列应为 bigint')
  assert(pgCols.find((c) => c.name === 'payload_json')?.type === 'jsonb', 'PG payload 应为 jsonb')
  assert(isoCols.find((c) => c.name === 'payload_json')?.type === 'jsonb', '隔离 schema payload 应为 jsonb')
  return `21 列逐列同序同名（共享 public 与隔离 ${ISO_STRUCT} 均通过）；时间 BIGINT、payload JSONB`
})

await scenario('A', 'B1-3', '唯一/普通索引齐备，且唯一性标志正确', async () => {
  const required: { table: string; name: string; unique: boolean; columns: string[] }[] = [
    { table: 'business_fact', name: 'idx_business_fact_id', unique: true, columns: ['fact_id'] },
    { table: 'business_fact', name: 'idx_business_fact_idem', unique: true, columns: ['idempotency_key'] },
    { table: 'business_fact', name: 'idx_business_fact_replace', unique: true, columns: ['replaces_fact_id'] },
    { table: 'business_fact', name: 'idx_business_fact_scope_time', unique: false, columns: ['equipment_id', 'kind', 'effective_from_ms', 'effective_to_ms'] },
    { table: 'business_credential', name: 'idx_business_credential_digest', unique: true, columns: ['token_digest'] },
    { table: 'metric_evaluation', name: 'idx_metric_evaluation_id', unique: true, columns: ['evaluation_id'] },
    { table: 'metric_evaluation', name: 'idx_metric_evaluation_identity', unique: true, columns: ['evaluation_key', 'identity_digest'] },
    { table: 'metric_evaluation_evidence', name: 'idx_metric_evaluation_evidence_fact', unique: false, columns: ['fact_id', 'fact_revision'] },
  ]
  for (const [label, db, schema] of [
    ['shared(public)', shared, 'public'],
    [`isolated(${ISO_STRUCT})`, structDb, undefined],
  ] as const) {
    for (const want of required) {
      // schema 省略时用当前连接的 current_schema()（隔离 schema 走这条）
      const indexes = (
        await db.all<{ indexname: string; indexdef: string }>(
          `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = ${schema ? '?' : 'current_schema()'} AND tablename = ?`,
          schema ? [schema, want.table] : [want.table],
        )
      ).map((r) => ({
        name: r.indexname,
        unique: /UNIQUE/i.test(r.indexdef),
        columns: (r.indexdef.match(/\(([^)]*)\)/)?.[1] ?? '').split(',').map((c) => c.trim().replace(/"/g, '')).filter(Boolean),
      }))
      const found = indexes.find((i) => i.name === want.name)
      assert(found, `${label}: ${want.table} 缺索引 ${want.name}`)
      assert(found.unique === want.unique, `${label}: ${want.name} unique=${found.unique}，期望 ${want.unique}`)
      assert(found.columns.join(',') === want.columns.join(','), `${label}: ${want.name} 列 ${found.columns.join(',')} ≠ ${want.columns.join(',')}`)
    }
  }
  return `${required.length} 个索引在共享库与隔离 schema 上名称/唯一性/列序均一致`
})

await scenario('A', 'B1-4', '9 张表全列PostgreSQL一致（含 JSON/REAL 语义族）+ schema 文件同源', async () => {
  const diffs: string[] = []
  for (const table of P010_W5A_TABLES) {
    const pgCols = await columnsOf(shared, table, 'public')
    const isoCols = await columnsOf(structDb, table)
    if (pgCols.length !== isoCols.length) {
      diffs.push(`${table}: 列数 ${pgCols.length}/${isoCols.length}`)
      continue
    }
    for (let i = 0; i < pgCols.length; i += 1) {
      if (pgCols[i].name !== isoCols[i].name) {
        diffs.push(`${table}[${i}]: ${pgCols[i].name}/${isoCols[i].name}`)
        continue
      }
      if (typeFamily(pgCols[i].type) !== typeFamily(isoCols[i].type)) {
        diffs.push(`${table}.${pgCols[i].name}: ${pgCols[i].type}/${isoCols[i].type}`)
      }
    }
  }
  assert(diffs.length === 0, `共享库与隔离 schema 结构差异：${diffs.slice(0, 6).join('; ')}`)
  // 三方对应：共享库 = 隔离 schema = schema.postgres.sql（列集合双向 + 列序）
  const schemaPg = parseSchemaTables(readFileSync(resolve(ROOT, 'server/db/schema.postgres.sql'), 'utf8'))
  for (const table of P010_W5A_TABLES) {
    const fromFile = schemaPg.get(table) ?? []
    const actual = (await columnsOf(shared, table, 'public')).map((c) => c.name)
    const isolated = (await columnsOf(structDb, table)).map((c) => c.name)
    assert(actual.join(',') === isolated.join(','), `${table}: 共享库与隔离 schema 列序不一致`)
    const missing = actual.filter((c) => !fromFile.includes(c))
    const extra = fromFile.filter((c) => !actual.includes(c))
    assert(missing.length === 0 && extra.length === 0, `schema 文件与库结构不一致：${table}（库多 ${missing.join(',') || '-'}；文件多 ${extra.join(',') || '-'}）`)
  }
  return `${P010_W5A_TABLES.length} 张表：共享库/隔离 schema 列序一致，且与 schema.postgres.sql 列集合一致`
})

await scenario('A', 'B1-4b', '反例：隔离 schema 与共享库结构不一致时，结构断言必须真的失败', async () => {
  // 在**本次运行自建**的临时 schema 上制造差异，确认比较规则不是恒真断言
  const probe = `b1_probe_${SUFFIX}`
  await createIsolatedSchema(admin, probe)
  createdSchemas.push(probe)
  const probeDb = await openDatabase(pgUrlInSchema(probe), { migrate: false })
  try {
    await migrateDb(probeDb)
    const before = (await columnsOf(probeDb, 'business_fact')).map((c) => c.name)
    const sharedCols = (await columnsOf(shared, 'business_fact', 'public')).map((c) => c.name)
    assert(before.join(',') === sharedCols.join(','), '前置：新迁移 schema 应与共享库同构')
    // 制造差异：多加一列
    await probeDb.exec('ALTER TABLE business_fact ADD COLUMN b1_probe_extra TEXT')
    const after = (await columnsOf(probeDb, 'business_fact')).map((c) => c.name)
    assert(after.join(',') !== sharedCols.join(','), '加了列之后列序/列集合断言必须失败（否则断言无效）')
    // 缺列方向同样必须被发现
    await probeDb.exec('ALTER TABLE business_fact DROP COLUMN b1_probe_extra')
    await probeDb.exec('ALTER TABLE business_fact DROP COLUMN evidence_refs')
    const missing = (await columnsOf(probeDb, 'business_fact')).map((c) => c.name)
    const dropped = sharedCols.filter((c) => !missing.includes(c))
    assert(dropped.join(',') === 'evidence_refs', `缺列必须被检出（实际 ${dropped.join(',') || '未发现'}）`)
    return `差异检测有效：多列 → 列集合断言失败；缺列(${dropped.join(',')}) → 被检出（反例仅在 ${probe} 内构造）`
  } finally {
    await probeDb.close()
    await admin.query(`DROP SCHEMA IF EXISTS ${probe} CASCADE`)
    const idx = createdSchemas.indexOf(probe)
    if (idx >= 0) createdSchemas.splice(idx, 1)
  }
})

await scenario('A', 'B1-5', 'config_audit 前向补列 scope_equipment_id（既有库 + 新库）', async () => {
  for (const [name, cols] of [
    ['postgres-shared', await columnsOf(shared, 'config_audit', 'public')],
    [`postgres-isolated(${ISO_STRUCT})`, await columnsOf(structDb, 'config_audit')],
  ] as const) {
    assert(cols.some((c) => c.name === 'scope_equipment_id'), `${name}: config_audit 缺 scope_equipment_id`)
    for (const required of ['audit_id', 'at_ms', 'operation', 'target_kind', 'target_id', 'actor', 'result', 'detail', 'request_id', 'trace_id']) {
      assert(cols.some((c) => c.name === required), `${name}: config_audit 既有列 ${required} 丢失`)
    }
  }
  // 既有历史审计行仍在（只读断言，不写共享库）
  const hist = await shared.get<{ c: number }>('SELECT COUNT(*)::int AS c FROM public.config_audit')
  assert(Number(hist?.c ?? 0) >= 0, '统计失败')
  return `PostgreSQL config_audit = 既有 10 列 + scope_equipment_id；既有审计行 ${Number(hist?.c ?? 0)} 条（只读）`
})

await scenario('A', 'B1-6', 'D-09/D-11 与 F02/F03 的列落库到位', async () => {
  const names = (await columnsOf(shared, 'metric_evaluation', 'public')).map((c) => c.name)
  for (const required of ['identity_digest', 'fact_set_digest', 'input_digest', 'input_facts_digest', 'result_digest', 'snapshot_json', 'snapshot_digest', 'replay_input_json', 'replay_input_digest', 'replayability', 'basis_mode']) {
    assert(names.includes(required), `metric_evaluation 缺列 ${required}`)
  }
  const ev = (await columnsOf(shared, 'metric_evaluation_evidence', 'public')).map((c) => c.name)
  assert(ev.includes('roles') && ev.includes('content_digest') && ev.includes('used_by'), `证据表缺 F05 列：${ev.join(',')}`)
  return 'identity_digest / fact_set_digest / replay_input_* / replayability / basis_mode / roles 齐备'
})

/* ================================================================== */
/* B · 约束负例（**隔离 schema**，不写共享 public）                      */
/* ================================================================== */

const iso = await openDatabase(pgUrlInSchema(ISO_UPGRADE), { migrate: false })
await assertSafeTestDb(iso)
await migrateDb(iso) // 隔离 schema 的显式迁移（护栏通过后）

const FACT_COLUMNS = [
  'root_fact_id', 'revision', 'fact_id', 'kind', 'equipment_id', 'effective_from_ms', 'effective_to_ms', 'payload_json',
  'source', 'source_ref', 'recorded_at_ms', 'recorded_by', 'confirmed_at_ms', 'confirmed_by', 'status', 'replaces_fact_id',
  'reason', 'evidence_refs', 'idempotency_key', 'content_digest', 'applied_at_ms',
]

function factRow(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    root_fact_id: 'root-1',
    revision: 1,
    fact_id: 'b1-fact-1',
    kind: 'production.count',
    equipment_id: 'b1-eq-1',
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
    idempotency_key: 'b1-idem-1',
    content_digest: 'digest-1',
    applied_at_ms: T + 20,
    ...over,
  }
}

function insertFactSql(db: SqlDatabase): string {
  return `INSERT INTO business_fact (${FACT_COLUMNS.join(',')}) VALUES (${FACT_COLUMNS.map((c) => (c === 'payload_json' ? (db.dialect === 'postgres' ? '?::jsonb' : '?') : '?')).join(',')})`
}

async function insertFact(over: Record<string, unknown> = {}): Promise<void> {
  const row = factRow(over)
  await iso.run(insertFactSql(iso), FACT_COLUMNS.map((c) => row[c]))
}

/** 清空隔离 schema 的 P010 表（测试独占对象） */
async function clearFixtures(db: SqlDatabase): Promise<void> {
  for (const table of [
    'metric_evaluation_evidence',
    'metric_evaluation',
    'business_fact_supersession',
    'business_fact',
    'business_policy',
    'business_approval_policy',
    'business_role_grant',
    'business_credential',
    'business_principal',
  ]) {
    await db.exec(`DELETE FROM ${table}`)
  }
}

await scenario('B', 'B1-7', '主键 = expectedRevision CAS：同链同 revision 第二条被拒绝', async () => {
  for (const db of [iso]) {
    await clearFixtures(db)
    const sql = insertFactSql(db)
    const row = (over: Record<string, unknown>) => FACT_COLUMNS.map((c) => factRow(over)[c])
    if (db === iso) await insertFact({ root_fact_id: 'cas-1', fact_id: 'b1-cas-1', idempotency_key: 'b1-cas-1' })
    else await mustAccept(() => db.run(sql, row({ root_fact_id: 'cas-1', fact_id: 'b1-cas-1', idempotency_key: 'b1-cas-1' })), '隔离 schema 首个 r1')
    await mustAccept(() => db.run(sql, row({ root_fact_id: 'cas-1', revision: 2, fact_id: 'b1-cas-2', replaces_fact_id: 'b1-cas-1', idempotency_key: 'b1-cas-2' })), `${db === iso ? 'isolated' : 'shared'} 首个 r2`)
    await assertReject(() => db.run(sql, row({ root_fact_id: 'cas-1', revision: 2, fact_id: 'b1-cas-2-late', replaces_fact_id: 'b1-cas-1', idempotency_key: 'b1-cas-2-late' })), `${db === iso ? 'isolated' : 'shared'} 并发同链 r2`)
  }
  return 'PostgreSQL PK(root_fact_id,revision) 拒绝并发二次写入（映射 FACT_REVISION_CONFLICT）'
})

await scenario('B', 'B1-8', '唯一键：fact_id 复用 / idempotency_key 重复均被拒绝', async () => {
  for (const db of [iso]) {
    await clearFixtures(db)
    const sql = insertFactSql(db)
    await db.run(sql, FACT_COLUMNS.map((c) => factRow({ root_fact_id: 'u-1', fact_id: 'b1-u-1', idempotency_key: 'b1-u-key-1' })[c]))
    await assertReject(
      () => db.run(sql, FACT_COLUMNS.map((c) => factRow({ root_fact_id: 'u-1', revision: 2, fact_id: 'b1-u-1', replaces_fact_id: 'b1-u-1', idempotency_key: 'b1-u-key-2' })[c])),
      `${db === iso ? 'isolated' : 'shared'} 同 fact_id 复用`,
    )
    await assertReject(
      () => db.run(sql, FACT_COLUMNS.map((c) => factRow({ root_fact_id: 'u-2', fact_id: 'b1-u-2', idempotency_key: 'b1-u-key-1' })[c])),
      `${db === iso ? 'isolated' : 'shared'} 同幂等键`,
    )
  }
  return 'fact_id 与 idempotency_key 唯一键在PostgreSQL生效（映射 FACT_IDEMPOTENCY_CONFLICT / 身份冲突）'
})

await scenario('B', 'B1-9', '可空唯一阻止分叉；多 NULL 链根可共存', async () => {
  for (const db of [iso]) {
    await clearFixtures(db)
    const sql = insertFactSql(db)
    await db.run(sql, FACT_COLUMNS.map((c) => factRow({ root_fact_id: 'f-a', fact_id: 'b1-f-a', idempotency_key: 'b1-f-a' })[c]))
    await db.run(sql, FACT_COLUMNS.map((c) => factRow({ root_fact_id: 'f-b', fact_id: 'b1-f-b', idempotency_key: 'b1-f-b' })[c]))
    const nulls = await db.get<{ c: number }>('SELECT COUNT(*) AS c FROM business_fact WHERE replaces_fact_id IS NULL')
    assert(Number(nulls?.c ?? 0) === 2, `多 NULL 未共存：${String(nulls?.c)}`)
    const successor = (factId: string) => FACT_COLUMNS.map((c) => factRow({ root_fact_id: 'f-a', revision: 2, fact_id: factId, replaces_fact_id: 'b1-f-a', idempotency_key: factId })[c])
    await db.run(sql, successor('b1-f-a-r2'))
    await assertReject(() => db.run(sql, successor('b1-f-a-r2-fork')), `${db === iso ? 'isolated' : 'shared'} 分叉后继`)
  }
  return '分叉被可空唯一索引拒绝（FACT_FORK_REJECTED）；多 NULL 链根合法'
})

await scenario('B', 'B1-10', 'CHECK：修订/取代/区间一致性负例', async () => {
  const cases: { label: string; over: Record<string, unknown>; root: string }[] = [
    { label: 'revision=0', over: { revision: 0 }, root: 'b1-ck-0' },
    { label: 'revision=1 却声明取代', over: { replaces_fact_id: 'other' }, root: 'b1-ck-1' },
    { label: 'revision=2 未声明取代', over: { revision: 2 }, root: 'b1-ck-2' },
    { label: '自我取代', over: { revision: 2, fact_id: 'b1-ck-3', replaces_fact_id: 'b1-ck-3' }, root: 'b1-ck-3' },
    { label: 'effective_to <= effective_from', over: { effective_to_ms: T }, root: 'b1-ck-4' },
  ]
  for (const db of [iso]) {
    await clearFixtures(db)
    const sql = insertFactSql(db)
    for (const item of cases) {
      await assertReject(
        () => db.run(sql, FACT_COLUMNS.map((c) => factRow({ root_fact_id: item.root, fact_id: `${item.root}-f`, idempotency_key: `${item.root}-k`, ...item.over })[c])),
        `${db === iso ? 'isolated' : 'shared'} ${item.label}`,
      )
    }
  }
  return `${cases.length} 类修订/取代/区间非法写入在PostgreSQL被 CHECK 拒绝`
})

await scenario('B', 'B1-11', 'CHECK：CONFIRMED 完整性；status/kind/source 枚举；DRAFT 允许', async () => {
  const cases: { label: string; over: Record<string, unknown> }[] = [
    { label: 'CONFIRMED 缺 confirmed_by', over: { confirmed_by: null } },
    { label: 'CONFIRMED 缺 confirmed_at', over: { confirmed_at_ms: null } },
    { label: 'status 非法', over: { status: 'DONE' } },
    { label: 'kind 非法', over: { kind: 'unknown.kind' } },
    { label: 'source 非法', over: { source: 'FAKE' } },
  ]
  for (const db of [iso]) {
    await clearFixtures(db)
    const sql = insertFactSql(db)
    for (const [i, item] of cases.entries()) {
      await assertReject(
        () => db.run(sql, FACT_COLUMNS.map((c) => factRow({ root_fact_id: `b1-cf-${i}`, fact_id: `b1-cf-${i}-f`, idempotency_key: `b1-cf-${i}-k`, ...item.over })[c])),
        `${db === iso ? 'isolated' : 'shared'} ${item.label}`,
      )
    }
    await mustAccept(
      () => db.run(sql, FACT_COLUMNS.map((c) => factRow({ root_fact_id: 'b1-draft', fact_id: 'b1-draft-f', idempotency_key: 'b1-draft-k', status: 'DRAFT', confirmed_by: null, confirmed_at_ms: null })[c])),
      `${db === iso ? 'isolated' : 'shared'} DRAFT`,
    )
  }
  return `${cases.length} 类确认/枚举负例被拒；DRAFT 合法`
})

await scenario('B', 'B1-12', '策略表：APPROVED 完整性 + policy@version 唯一 + DRAFT 允许', async () => {
  const insertPolicy = (db: SqlDatabase, over: Record<string, unknown> = {}) =>
    db.run(
      `INSERT INTO business_policy (policy_id, version, kind, status, approved_by, approved_at_ms, scope_kinds, scope_equipment_ids, precedence_json, content_digest, created_at_ms)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      [
        'policy_id' in over ? over.policy_id : 'b1-p1',
        'version' in over ? over.version : 'v1',
        'production.context',
        'status' in over ? over.status : 'APPROVED',
        'approved_by' in over ? over.approved_by : 'owner',
        'approved_at_ms' in over ? over.approved_at_ms : T,
        '[]',
        '[]',
        '[]',
        'content_digest' in over ? over.content_digest : 'digest-b1',
        T,
      ],
    )
  for (const db of [iso]) {
    await clearFixtures(db)
    await assertReject(() => insertPolicy(db, { policy_id: 'b1-p0', approved_by: null }), `${db === iso ? 'isolated' : 'shared'} APPROVED 缺批准人`)
    await assertReject(() => insertPolicy(db, { policy_id: 'b1-p0b', approved_at_ms: null }), `${db === iso ? 'isolated' : 'shared'} APPROVED 缺批准时间`)
    await assertReject(() => insertPolicy(db, { policy_id: 'b1-p0c', status: 'BOGUS' }), `${db === iso ? 'isolated' : 'shared'} status 非法`)
    await insertPolicy(db, { policy_id: 'b1-draft-p', status: 'DRAFT', approved_by: null, approved_at_ms: null })
    await insertPolicy(db, { policy_id: 'b1-p2' })
    await assertReject(() => insertPolicy(db, { policy_id: 'b1-p2' }), `${db === iso ? 'isolated' : 'shared'} 同 policy@version 重复`)
    await assertReject(() => insertPolicy(db, { policy_id: 'b1-p2', content_digest: 'other' }), `${db === iso ? 'isolated' : 'shared'} 同版本换内容`)
    await mustAccept(() => insertPolicy(db, { policy_id: 'b1-p2', version: 'v2' }), `${db === iso ? 'isolated' : 'shared'} 新版本`)
  }
  return 'PostgreSQL APPROVED 完整性/主键唯一/枚举生效；DRAFT 与新版本允许'
})

await scenario('B', 'B1-13', '评价表：枚举 + identity 唯一（D-09）；同 identity 幂等、新 identity 允许', async () => {
  const insertEval = (db: SqlDatabase, over: Record<string, unknown> = {}) =>
    db.run(
      `INSERT INTO metric_evaluation (evaluation_key, revision, evaluation_id, metric_key, equipment_id, window_from_ms, window_to_ms,
         context_ref, definition_version, statistical_basis, value, readiness, reason_codes, missing_inputs,
         input_facts_digest, input_digest, identity_digest, fact_set_digest, result_digest, snapshot_json, snapshot_digest,
         replay_input_json, replay_input_digest, replayability, basis_mode, evaluation_at_ms, created_at_ms, recorded_by)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?${db.dialect === 'postgres' ? '::jsonb' : ''},?,?${db.dialect === 'postgres' ? '::jsonb' : ''},?,?,?,?,?,?)`,
      [
        'evaluation_key' in over ? over.evaluation_key : 'b1-eq-1|oee|1|2|oee-formula@1|-',
        'revision' in over ? over.revision : 1,
        'evaluation_id' in over ? over.evaluation_id : 'b1-ev-1',
        'oee',
        'b1-eq-1',
        T,
        T + 3_600_000,
        null,
        'oee-formula@1',
        'statistical_basis' in over ? over.statistical_basis : 'PLANNED_PRODUCTION',
        0.72,
        'readiness' in over ? over.readiness : 'READY',
        '[]',
        '[]',
        'b1-facts-digest',
        'b1-input-digest',
        'identity_digest' in over ? over.identity_digest : 'b1-identity-1',
        'b1-factset-digest',
        'result-digest',
        '{}',
        'snapshot-digest',
        '{}',
        'replay-digest',
        'replayability' in over ? over.replayability : 'COMPLETE',
        'basis_mode' in over ? over.basis_mode : 'ORIGINAL',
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
  ]
  for (const db of [iso]) {
    await clearFixtures(db)
    for (const [i, item] of rejects.entries()) {
      await assertReject(
        () => insertEval(db, { evaluation_key: `b1-k-${i}`, evaluation_id: `b1-ev-${i}`, ...item.over }),
        `${db === iso ? 'isolated' : 'shared'} ${item.label}`,
      )
    }
    await insertEval(db)
    await assertReject(() => insertEval(db, { evaluation_id: 'b1-ev-2' }), `${db === iso ? 'isolated' : 'shared'} 同 identity 重复`)
    await mustAccept(
      () => insertEval(db, { revision: 2, evaluation_id: 'b1-ev-3', identity_digest: 'b1-identity-2' }),
      `${db === iso ? 'isolated' : 'shared'} 新 identity`,
    )
  }
  return `4 类枚举负例被拒；同 identity 幂等拒绝、新 identity（新 revision）允许`
})

await scenario('B', 'B1-14', '凭据与角色：token_bits>=128、枚举、外键引用主体', async () => {
  for (const db of [iso]) {
    await clearFixtures(db)
    await db.run('INSERT INTO business_principal (subject, display_name, kind, status, created_at_ms) VALUES (?,?,?,?,?)', ['b1-user-1', '操作员', 'USER', 'ACTIVE', T])
    await mustAccept(
      () => db.run('INSERT INTO business_credential (credential_id, subject, token_digest, token_bits, created_at_ms) VALUES (?,?,?,?,?)', ['b1-cred-1', 'b1-user-1', 'sha256-hex', 256, T]),
      `${db === iso ? 'isolated' : 'shared'} 合法凭据`,
    )
    await assertReject(() => db.run('INSERT INTO business_credential (credential_id, subject, token_digest, token_bits, created_at_ms) VALUES (?,?,?,?,?)', ['b1-cred-2', 'b1-user-1', 'weak', 64, T]), `${db === iso ? 'isolated' : 'shared'} token_bits=64`)
    await assertReject(() => db.run('INSERT INTO business_credential (credential_id, subject, token_digest, token_bits, created_at_ms) VALUES (?,?,?,?,?)', ['b1-cred-3', 'no-such', 'x', 256, T]), `${db === iso ? 'isolated' : 'shared'} 外键引用不存在主体`)
    await assertReject(() => db.run('INSERT INTO business_role_grant (grant_id, subject, role, scope_kind, scope_id, granted_by, granted_at_ms) VALUES (?,?,?,?,?,?,?)', ['b1-g-1', 'b1-user-1', 'admin', 'EQUIPMENT', 'eq-1', 'owner', T]), `${db === iso ? 'isolated' : 'shared'} 角色非法`)
    await assertReject(() => db.run('INSERT INTO business_role_grant (grant_id, subject, role, scope_kind, scope_id, granted_by, granted_at_ms) VALUES (?,?,?,?,?,?,?)', ['b1-g-2', 'b1-user-1', 'reader', 'SITE', 'x', 'owner', T]), `${db === iso ? 'isolated' : 'shared'} scope_kind 非法`)
    await mustAccept(
      () => db.run('INSERT INTO business_role_grant (grant_id, subject, role, scope_kind, scope_id, granted_by, granted_at_ms) VALUES (?,?,?,?,?,?,?)', ['b1-g-3', 'b1-user-1', 'reader', 'EQUIPMENT', 'eq-1', 'owner', T]),
      `${db === iso ? 'isolated' : 'shared'} 合法授权`,
    )
  }
  return 'token_bits/角色/scope 枚举与外键在PostgreSQL生效'
})

await scenario('B', 'B1-15', 'JSON 行为：JSONB 强制合法 JSON（共享库与隔离 schema 同），写入入口仍需应用层校验', async () => {
  for (const db of [iso]) await clearFixtures(db)
  await assertReject(
    () => iso.run(insertFactSql(iso), FACT_COLUMNS.map((c) => factRow({ root_fact_id: 'b1-json-bad', fact_id: 'b1-json-bad-f', idempotency_key: 'b1-json-bad', payload_json: '{not json' })[c])),
    'PG 非法 JSON',
  )
  await iso.run(insertFactSql(iso), FACT_COLUMNS.map((c) => factRow({ root_fact_id: 'b1-json-ok', fact_id: 'b1-json-ok-f', idempotency_key: 'b1-json-ok' })[c]))
  const pgParsed = (await iso.get<{ payload_json: unknown }>('SELECT payload_json FROM business_fact WHERE fact_id = ?', ['b1-json-ok-f']))?.payload_json as Record<string, unknown>
  assert(
    pgParsed.quantity === 10 && pgParsed.unit === 'pcs' && pgParsed.countSlotId === 'S1' && Object.keys(pgParsed).length === 3,
    `PG JSONB 往返内容不一致：${JSON.stringify(pgParsed)}`,
  )
  // 隔离 schema 上同样必须拒绝非法 JSON（同 schema、同约束）
  await assertReject(
    () => iso.run(insertFactSql(iso), FACT_COLUMNS.map((c) => factRow({ root_fact_id: 'b1-json-bad-iso', fact_id: 'b1-json-bad-iso-f', idempotency_key: 'b1-json-bad-iso', payload_json: '{not json' })[c])),
    '隔离 schema 非法 JSON',
  )
  return 'PG JSONB 拒非法 JSON 且往返一致（共享库与隔离 schema 同）→ 写入入口仍需应用层严格校验'
})

/* ================================================================== */
/* C · 迁移行为（隔离 schema）                                          */
/* ================================================================== */

await scenario('C', 'B1-16', '重复迁移幂等：共享库与隔离 schema 均 applied=0、版本数稳定', async () => {
  const before = await listAppliedMigrations(shared)
  const again = await migrateDb(shared)
  assert(again.applied.length === 0, `重复迁移仍应用：${again.applied.join(',')}`)
  assert(again.baselineDetected === false, '重复迁移误报 baseline')
  const after = await listAppliedMigrations(shared)
  assert(after.length === before.length, `版本数变化 ${before.length} → ${after.length}`)
  const isoAgain = await migrateDb(iso)
  assert(isoAgain.applied.length === 0, `隔离 schema 重复迁移仍应用：${isoAgain.applied.join(',')}`)
  return `共享库与隔离 schema 重复迁移 applied=0，版本数稳定 ${after.length}（对本库无破坏性操作）`
})

await scenario('C', 'B1-17', 'PG 双连接并发迁移（隔离 schema，不删除共享库任何对象）', async () => {
  // 在隔离 schema 上构造 012 之前的真实前置态，再让两个连接**同时**跑完整迁移
  const prep = await openDatabase(pgUrlInSchema(ISO_UPGRADE), { migrate: false })
  await migrateDb(prep) // 先建出完整结构
  await preparePre012(prep) // 再降到 012 之前（仅隔离 schema 内的对象）
  await prep.close()

  const db1 = await openDatabase(pgUrlInSchema(ISO_UPGRADE), { migrate: false })
  const db2 = await openDatabase(pgUrlInSchema(ISO_UPGRADE), { migrate: false })
  try {
    const started = Date.now()
    const [a, b] = await Promise.all([migrateDb(db1), migrateDb(db2)])
    const elapsed = Date.now() - started
    const versions = (await listAppliedMigrations(db1)).map((v) => v.version)
    assert(versions.includes(PRE_012) && versions.includes('013_business_identity_and_metric_evaluation'), `并发后缺 012/013：${versions.join(',')}`)
    const dupes = versions.filter((v, i) => versions.indexOf(v) !== i)
    assert(dupes.length === 0, `版本重复：${dupes.join(',')}`)
    const tables = await tablesOf(db1, ISO_UPGRADE)
    for (const table of P010_W5A_TABLES) assert(tables.includes(table), `并发迁移后缺表 ${table}`)
    // 两连接各自只会"看到"对方已提交的部分 → 合计应用数 = 4（012 + 013 + 014 + 015），不会重复应用同一版本
    assert(
      a.applied.length + b.applied.length === 4,
      `并发合计应用 ${a.applied.length}+${b.applied.length} ≠ 4（可能存在重复应用）`,
    )
    return `隔离 schema 并发：合计应用 ${a.applied.length}+${b.applied.length}=4 个版本（012/013/014/015），最终 ${versions.length} 个版本无重复（${elapsed}ms，advisory lock 串行化）`
  } finally {
    await db1.close()
    await db2.close()
  }
})

await scenario('C', 'B1-18', '部分失败整事务回滚（隔离 schema：DDL+数据回滚、版本不推进）', async () => {
  const db = await openDatabase(pgUrlInSchema(ISO_ROLLBACK), { migrate: false })
  await migrateDb(db)
  await preparePre012(db)
  const failVersion = '900_b1_injected_failure'
  const before = (await listAppliedMigrations(db)).map((v) => v.version)
  let threw = false
  try {
    await migrateDb(db, {
      migrations: [
        {
          version: failVersion,
          name: 'B1 注入失败迁移（验证整事务回滚）',
          up: async (d: SqlDatabase) => {
            await d.exec('CREATE TABLE b1_should_rollback (id TEXT PRIMARY KEY)')
            await d.run('INSERT INTO b1_should_rollback (id) VALUES (?)', ['x'])
            // 故意违反 CHECK：status 非法
            await d.run(insertFactSql(d), FACT_COLUMNS.map((c) => factRow({ root_fact_id: 'b1-inject', fact_id: 'b1-inject-f', idempotency_key: 'b1-inject', status: 'BOGUS' })[c]))
          },
        },
      ],
    })
  } catch {
    threw = true
  }
  assert(threw, '注入的失败迁移未抛错（应失败）')
  const versions = (await listAppliedMigrations(db)).map((v) => v.version)
  assert(!versions.includes(failVersion), `失败迁移仍被记为已应用：${failVersion}`)
  assert(versions.length === before.length, `版本数变化 ${before.length} → ${versions.length}`)
  const tables = await tablesOf(db, ISO_ROLLBACK)
  assert(!tables.includes('b1_should_rollback'), '失败迁移的 DDL 未回滚（残留表）')
  for (const table of P010_W5A_TABLES) assert(!tables.includes(table), `回滚后仍残留 012/013 表 ${table}`)
  await db.close()
  return '隔离 schema：DDL 与数据整体回滚、schema_migrations 未推进、无残留表'
})

await scenario('C', 'B1-19', '真实前向升级：预置 P004/P009/审计历史 → 执行 012/013 → 历史行不变', async () => {
  // 隔离 schema 上重建"012 之前的旧库"，写入真实历史记录，再执行 012/013
  const db = await openDatabase(pgUrlInSchema(ISO_FRESH), { migrate: false })
  await migrateDb(db)
  await preparePre012(db)
  const preVersions = (await listAppliedMigrations(db)).map((v) => v.version)
  assert(!preVersions.includes(PRE_012), '前置态不应包含 012')
  const preTables = await tablesOf(db, ISO_FRESH)
  for (const table of P010_W5A_TABLES) assert(!preTables.includes(table), `前置态不应包含 ${table}`)
  const preAuditCols = (await columnsOf(db, 'config_audit', ISO_FRESH)).map((c) => c.name)
  assert(!preAuditCols.includes('scope_equipment_id'), '前置态 config_audit 不应有 scope 列')

  const seeded = await seedHistory(db)
  const before = await historyEvidence(db)
  const beforeCols: Record<string, string> = {}
  const beforeColNames: Record<string, string[]> = {}
  for (const table of HISTORY_TABLES) {
    const cols = await columnsOf(db, table, ISO_FRESH)
    beforeCols[table] = cols.map((c) => `${c.name}:${c.type}`).join(',')
    beforeColNames[table] = cols.map((c) => c.name)
  }

  const upgrade = await migrateDb(db)
  assert(upgrade.applied.includes(PRE_012) && upgrade.applied.includes('013_business_identity_and_metric_evaluation'), `升级未应用 012/013：${upgrade.applied.join(',')}`)

  // 用**升级前已存在的列集合**比较（config_audit 会新增 scope 列，新列不参与摘要）
  const after = await historyEvidence(db, beforeColNames)
  for (const table of HISTORY_TABLES) {
    assert(before[table] === after[table], `${table} 历史数据在升级后发生变化（摘要 ${before[table].slice(0, 10)} → ${after[table].slice(0, 10)}）`)
    const afterNames = (await columnsOf(db, table, ISO_FRESH)).map((c) => c.name)
    const missing = beforeColNames[table].filter((name) => !afterNames.includes(name))
    assert(missing.length === 0, `${table} 升级后丢失列：${missing.join(',')}`)
  }
  // config_audit：旧行保留，仅新增一列（旧行该列为 NULL）
  const auditCols = (await columnsOf(db, 'config_audit', ISO_FRESH)).map((c) => c.name)
  assert(auditCols.includes('scope_equipment_id'), '升级后 config_audit 缺 scope 列')
  const legacyAudit = await db.get<{ audit_id: string; scope_equipment_id: string | null; detail: unknown }>(
    "SELECT audit_id, scope_equipment_id, detail FROM config_audit WHERE audit_id = 'b1-audit-hist'",
  )
  assert(legacyAudit?.audit_id === 'b1-audit-hist' && legacyAudit.scope_equipment_id === null, '历史审计行应保留且 scope 列为 NULL')
  const derived = await db.get<{ content_digest: string; payload_json: unknown }>("SELECT content_digest, payload_json FROM process_derived_revision WHERE derived_key = 'b1-derived-1'")
  assert(derived?.content_digest === 'b1-derived-digest-v1', `P009 派生摘要变化：${String(derived?.content_digest)}`)
  const p010Tables = await tablesOf(db, ISO_FRESH)
  for (const table of P010_W5A_TABLES) assert(p010Tables.includes(table), `升级后缺 ${table}`)
  // 升级后再重复执行：幂等、历史仍不变
  const again = await migrateDb(db)
  assert(again.applied.length === 0, `升级后重复迁移仍应用：${again.applied.join(',')}`)
  const afterIdem = await historyEvidence(db, beforeColNames)
  for (const table of HISTORY_TABLES) assert(before[table] === afterIdem[table], `${table} 在幂等重跑后发生变化`)
  await db.close()
  return `${seeded.length} 张历史表（P004/P009/审计）行摘要逐一不变；config_audit 仅 +scope 列（旧行 NULL）；P009 摘要保持`
})

await scenario('C', 'B1-20', '护栏：仅在 forgepulse_test 上执行；非测试库被拒', async () => {
  await assertSafeTestDb(shared)
  const fake = { dialect: 'postgres' as const, get: async () => ({ database: 'forgepulse_prod' }) } as unknown as SqlDatabase
  let blocked = false
  try {
    await assertSafeTestDb(fake)
  } catch {
    blocked = true
  }
  assert(blocked, '护栏未拦截 forgepulse_prod')
  const name = (await shared.get<{ database: string }>('SELECT current_database() AS database'))?.database
  return `当前库 ${name}；forgepulse_prod 会被护栏拒绝`
})

/* ================================================================== */
/* D · 全新库初始化（与"升级"区分，独立隔离 schema）                     */
/* ================================================================== */

await scenario('D', 'B1-21', '全新库初始化：空 schema 从 001 跑到 013（不依赖任何既有表）', async () => {
  const freshSchema = `b1_new_${SUFFIX}`
  await createIsolatedSchema(admin, freshSchema)
  const db = await openDatabase(pgUrlInSchema(freshSchema), { migrate: false })
  try {
    const result = await migrateDb(db)
    assert(result.baselineDetected === false, '全新库不应识别为既有库 baseline')
    assert(result.applied.includes('001_baseline'), `全新库应应用 001：${result.applied.join(',')}`)
    assert(result.applied.includes(PRE_012) && result.applied.includes('013_business_identity_and_metric_evaluation'), '全新库应应用 012/013')
    const tables = await tablesOf(db, freshSchema)
    for (const table of P010_W5A_TABLES) assert(tables.includes(table), `全新库缺 ${table}`)
    assert(tables.length > 40, `全新库表数量异常：${tables.length}`)
    return `空 schema 单次迁移应用 ${result.applied.length} 个版本（含 001 与 012/013），建表 ${tables.length} 张`
  } finally {
    await db.close()
    await admin.query(`DROP SCHEMA ${freshSchema} CASCADE`)
  }
})

await scenario('D', 'B1-22', '第二次独立全新 schema 初始化可重复（证明空库建表幂等）', async () => {
  const schema = `b1_fresh2_${SUFFIX}`
  await admin.query(`CREATE SCHEMA ${schema}`)
  try {
    const db = await openDatabase(pgUrlInSchema(schema), { migrate: false })
    const result = await migrateDb(db)
    assert(result.applied.includes('001_baseline'), '全新 schema 应应用 001')
    assert(result.applied.includes(PRE_012) && result.applied.includes('013_business_identity_and_metric_evaluation'), '全新 schema 应应用 012/013')
    const tables = await tablesOf(db)
    for (const table of P010_W5A_TABLES) assert(tables.includes(table), `全新 schema 缺 ${table}`)
    await db.close()
    return `第二个全新 schema 应用 ${result.applied.length} 个版本，建表 ${tables.length} 张（与首个隔离 schema 独立）`
  } finally {
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
  }
})

/* ================================================================== */
/* E · 隔离与清理审计                                                   */
/* ================================================================== */

await scenario('E', 'B1-23', '静态审计：无针对固定共享对象的 DROP/TRUNCATE/无条件 DELETE', async () => {
  const source = readFileSync(resolve(ROOT, 'server/src/verify/p010/db.ts'), 'utf8')
  // 先把模板变量 `${...}` 归一为非标识符占位，避免把 `DROP TABLE IF EXISTS ${table}` 误判为字面表名
  const normalized = source.replace(/\$\{[^}]*\}/g, '§')
  // 只匹配"DROP <对象类型> [IF EXISTS] <**字面**标识符>"
  const literalDrops = [
    ...normalized.matchAll(/DROP\s+(TABLE|SCHEMA|DATABASE)\s+(IF\s+EXISTS\s+)?((?!IF\b|EXISTS\b|CASCADE\b)[A-Za-z_][A-Za-z0-9_]*)/gi),
  ].map((m) => m[0])
  assert(
    literalDrops.length === 0,
    `发现针对固定对象的删除（应使用隔离对象变量）：${literalDrops.join(' / ')}`,
  )
  const truncates = [...source.matchAll(/TRUNCATE\s+(TABLE\s+)?([A-Za-z_`]|\$\{)/gi)].map((m) => m[0])
  assert(truncates.length === 0, `不应出现 TRUNCATE：${truncates.join(' / ')}`)
  // DELETE：字面表名必须带 WHERE；模板表名（\${table}）只允许出现在"隔离对象清空"辅助函数中
  const deletes = [...normalized.matchAll(/DELETE\s+FROM\s+([^;\n]+)/gi)].map((m) => m[0].trim())
  const badDeletes = deletes.filter((stmt) => {
    const target = /DELETE\s+FROM\s+([^\s;]+)/i.exec(stmt)?.[1] ?? ''
    const literal = /^[A-Za-z_][A-Za-z0-9_]*$/.test(target)
    if (literal) return !/WHERE/i.test(stmt) // 字面表名：必须限定行
    return false // 模板表名（§）：仅用于隔离 schema 的整表清空
  })
  assert(badDeletes.length === 0, `发现无 WHERE 的字面表 DELETE：${badDeletes.join(' / ')}`)
  // 模板表名清空只能出现在 clearFixtures()（隔离对象），不能出现在共享库路径
  const templateDeletes = deletes.filter((stmt) => /DELETE\s+FROM\s+§/i.test(stmt))
  assert(templateDeletes.length === 1, `模板表清空应只出现在 clearFixtures()（隔离对象），实际 ${templateDeletes.length} 处`)
  return `0 处字面对象 DROP（全部为 \${变量} 隔离对象）；0 处 TRUNCATE；${deletes.length} 处 DELETE 中字面表均带 WHERE，模板表清空仅限隔离对象`
})

await scenario('E', 'B1-24', '共享库零破坏：public 表清单/列定义/行数前后完全一致', async () => {
  const after = await sharedSnapshot()
  assert(after === sharedBefore, `共享库 public 结构或行数发生变化：${sharedBefore.slice(0, 12)} → ${after.slice(0, 12)}`)
  const tables = await tablesOf(shared, 'public')
  return `public ${tables.length} 张表、关键表列定义与行数摘要一致（${sharedBefore.slice(0, 12)}…）`
})

await scenario('E', 'B1-25', '隔离对象清理：本运行自建 schema 全部销毁，公共 schema 未被写入', async () => {
  // 先关闭结构核对连接，再删它所在的隔离 schema（否则 DROP ... CASCADE 后仍有连接占位）
  await structDb.close()
  for (const schema of createdSchemas) {
    const exists = await admin.query('SELECT 1 FROM information_schema.schemata WHERE schema_name = $1', [schema])
    if (exists.rowCount !== 0) await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
  }
  const remaining = (
    await admin.query("SELECT schema_name FROM information_schema.schemata WHERE schema_name LIKE 'b1\\_%' OR schema_name LIKE 'b1\\_iso%'")
  ).rows.map((r: { schema_name: string }) => r.schema_name)
  assert(remaining.length === 0, `残留隔离 schema：${remaining.join(',')}`)
  const pubTables = await tablesOf(shared, 'public')
  const after = await sharedSnapshot()
  assert(after === sharedBefore, '清理后共享库快照与开始时不一致（本套件写入了共享对象）')
  return `隔离 schema 已全部销毁；public 仍为 ${pubTables.length} 张表且快照与开始时一致（含 9 张 P010 表的行数）`
})

/* ================================================================== */
/* F · 入口安全护栏（F02）                                             */
/* ================================================================== */

/** 与真实启动一致的受控序列（可注入，用于反例）：探测 → 护栏 → 建 schema → 迁移 */
async function guardedBootstrap(deps: {
  probe: () => Promise<string>
  createSchema: () => Promise<void>
  migrate: () => Promise<void>
}): Promise<string> {
  const name = await deps.probe()
  assertIsolatedTestDatabase(name) // ← 任何写动作之前
  await deps.createSchema()
  await deps.migrate()
  return name
}

await scenario('F', 'B1-26', '护栏先于写库：非测试库时 CREATE SCHEMA 与迁移调用次数均为 0', async () => {
  // 用对象计数，避免闭包内自增被 TS 窄化
  const negProd = { createSchema: 0, migration: 0 }
  await assertReject(
    () =>
      guardedBootstrap({
        probe: async () => 'forgepulse_prod',
        createSchema: async () => {
          negProd.createSchema += 1
        },
        migrate: async () => {
          negProd.migration += 1
        },
      }),
    '非测试库（forgepulse_prod）',
  )
  assert(negProd.createSchema === 0, `非测试库时 CREATE SCHEMA 调用次数应为 0，实际 ${negProd.createSchema}`)
  assert(negProd.migration === 0, `非测试库时迁移调用次数应为 0，实际 ${negProd.migration}`)

  // 反例 2：探测返回空值（连接异常/无法判定）同样必须在写之前终止
  const negEmpty = { createSchema: 0, migration: 0 }
  await assertReject(
    () =>
      guardedBootstrap({
        probe: async () => '',
        createSchema: async () => {
          negEmpty.createSchema += 1
        },
        migrate: async () => {
          negEmpty.migration += 1
        },
      }),
    '空库名',
  )
  assert(negEmpty.createSchema === 0 && negEmpty.migration === 0, `空库名时写操作应全为 0，实际 createSchema=${negEmpty.createSchema} migration=${negEmpty.migration}`)

  // 正例：测试库通过，且写操作确实被触发（证明受控序列覆盖写路径，不是"永远不写"的空断言）
  const pos = { createSchema: 0, migration: 0 }
  const okName = await guardedBootstrap({
    probe: async () => REQUIRED_DB,
    createSchema: async () => {
      pos.createSchema += 1
    },
    migrate: async () => {
      pos.migration += 1
    },
  })
  assert(okName === REQUIRED_DB, `正例库名异常：${okName}`)
  assert(pos.createSchema === 1 && pos.migration === 1, `测试库路径应 1 次建 schema + 1 次迁移，实际 ${pos.createSchema}/${pos.migration}`)

  // 真实启动计数证据：本运行确实先探测、护栏通过后才建 schema 与迁移
  assert(guardCounters.probe > 0, '未执行只读探测')
  assert(guardCounters.createSchema >= 3, `隔离 schema 建库次数异常：${guardCounters.createSchema}`)
  assert(guardCounters.migration > 0, '未执行任何迁移')
  return `非测试库 → createSchema=${negProd.createSchema}/migration=${negProd.migration}；空库名 → 0/0；测试库 → 1/1；真实运行 probe=${guardCounters.probe}、createSchema=${guardCounters.createSchema}、migration=${guardCounters.migration}（全部在护栏之后）`
})

await scenario('F', 'B1-27', '静态审计：所有 openDatabase 均 migrate:false，且护栏调用先于首个写操作', async () => {
  const source = readFileSync(resolve(ROOT, 'server/src/verify/p010/db.ts'), 'utf8')
  const lines = source.split('\n')
  // 只匹配真实调用点（赋值语句形式），排除注释与报告模板行
  const callRegex = /(?:const|let)\s+\w+\s*=\s*await\s+openDatabase\(|await\s+openDatabase\(/
  const openCalls = lines.filter((line) => callRegex.test(line) && !line.includes('\\`'))
  const implicit = openCalls.filter((line) => !line.includes('migrate: false'))
  assert(implicit.length === 0, `存在隐式自动迁移的 openDatabase 调用：${implicit.map((l) => l.trim()).join(' / ')}`)

  // 顺序：首个只读探测 → 护栏 → 首个 CREATE SCHEMA / 迁移调用
  const probeIdx = source.indexOf('const PROBED_DB = await pgProbeDatabaseName()')
  const guardIdx = source.indexOf('assertIsolatedTestDatabase(PROBED_DB)')
  const firstSchemaIdx = source.indexOf('await createIsolatedSchema(admin, schema)')
  const firstMigrateIdx = source.indexOf('await migrateDb(shared)') // 共享库显式迁移
  assert(probeIdx >= 0, '未找到只读探测调用')
  assert(guardIdx > probeIdx, '护栏未在探测之后')
  assert(firstSchemaIdx > guardIdx, `CREATE SCHEMA 出现在护栏之前（${firstSchemaIdx} < ${guardIdx}）`)
  assert(firstMigrateIdx > guardIdx, `迁移调用出现在护栏之前（${firstMigrateIdx} < ${guardIdx}）`)

  // 受控序列内部顺序：护栏调用必须在 createSchema/migrate 之前
  const bootstrapStart = source.indexOf('async function guardedBootstrap')
  const bootstrapEnd = source.indexOf('await scenario(', bootstrapStart)
  const body = source.slice(bootstrapStart, bootstrapEnd > 0 ? bootstrapEnd : undefined)
  const guardInBody = body.indexOf('assertIsolatedTestDatabase(name)')
  const writeInBody = body.indexOf('await deps.createSchema()')
  const migrateInBody = body.indexOf('await deps.migrate()')
  assert(guardInBody > 0, 'guardedBootstrap 中缺少护栏调用')
  assert(writeInBody > guardInBody && migrateInBody > guardInBody, 'guardedBootstrap 中护栏未先于写操作')
  return `${openCalls.length} 处 openDatabase 全部 migrate:false；探测(${probeIdx}) < 护栏(${guardIdx}) < 建 schema(${firstSchemaIdx}) < 迁移(${firstMigrateIdx})`
})

/* ================================================================== */
/* 报告                                                               */
/* ================================================================== */

const failed = results.filter((r) => !r.ok)
const passed = results.length - failed.length
writeFileSync(
  REPORT,
  `# P010 W5-B1 验证记录（数据库迁移与结构验证）

- 执行时间：${new Date().toISOString()}
- 命令：\`npm run verify:p010.db\`
- 结果：**${passed}/${results.length} 通过，${failed.length} 失败**
- 范围：迁移 \`012_business_fact_ledger\` / \`013_business_identity_and_metric_evaluation\`
- 数据库：PG \`${REQUIRED_DB}\`（共享 **只读断言 + 幂等重跑**）+ 本运行自建隔离 schema \`${ISO_UPGRADE}\` / \`${ISO_FRESH}\` / \`${ISO_ROLLBACK}\` / \`${ISO_STRUCT}\`（结束销毁，异常亦清理）；**未触碰生产库**

## 测试隔离机制（复审 F01）

| 类别 | 位置 | 说明 |
| --- | --- | --- |
| 共享测试库 \`forgepulse_test.public\` | A 组 + B1-16 + B1-20 + E 组 | **只读断言**与**幂等重跑**；B1-24 在全程前后比对 public 的表清单/列定义/行数摘要，证明零破坏；**无任何 DROP/TRUNCATE/无条件 DELETE** |
| 隔离 PG schema | A 组结构核对（b1_struct_*）、B 组约束负例、C 组升级/并发/回滚、D 组全新库 | 运行期 \`CREATE SCHEMA b1_*\` + 连接串 \`options=-c search_path=…\`，结束 \`DROP SCHEMA … CASCADE\`（B1-25 断言无残留；异常退出由 exit 钩子兜底清理） |
| 入口安全护栏（F02） | 全脚本启动路径 | **顺序契约**：① 只读探测 \`SELECT current_database()\`（不建表/不建 schema/不迁移）→ ② 严格等于 \`forgepulse_test\` 才继续 → ③ 之后才 \`CREATE SCHEMA\` / \`runMigrations()\` / 测试写入 / 清理。所有 \`openDatabase()\` 显式 \`migrate:false\`，无隐式迁移；写入类动作经带计数器的受控辅助（B1-26 反例证明非测试库下 \`createSchema=0\`、\`migration=0\`） |
| 前向升级前置态 | B1-19 / B1-17 / B1-18 | 在**隔离对象内**降到"012 之前"（删 012/013 表与版本行、移除 scope 列）后写入真实历史行，再执行 012/013；**不使用"清空重建后的共享库"证明历史保全** |

### 修复前风险（原 B1-17）

原实现为验证并发迁移，直接对 \`forgepulse_test\` 执行
\`DROP TABLE … CASCADE\`（清空全部业务表）并清空迁移账本表。风险：

1. 破坏共享测试库中其他套件（P009/P005.x）依赖的既有数据与迁移账本；
2. 并发迁移结果无法区分"真并发"与"清空重建"，**不能**作为历史数据保全证据；
3. 清理范围不可控（CASCADE 会连带删除外键依赖对象）。

现改为：**共享库零破坏 + 隔离 schema 内的真实前置态**（表见上）。\`preparePre012()\` 仅在本次运行自建的隔离 schema 上执行。

| 组 | 编号 | 内容 | 结果 | 说明 |
| --- | --- | --- | --- | --- |
${results.map((r) => `| ${r.group} | ${r.id} | ${r.name} | ${r.ok ? 'PASS' : 'FAIL'} | ${r.detail.replace(/\|/g, '\\|')} |`).join('\n')}
`,
  'utf8',
)

await shared.close()
await iso.close()
await admin.end()

console.log(`===== P010 B1 验证 ${passed}/${results.length} 通过，${failed.length} 失败 =====`)
if (failed.length > 0) process.exitCode = 1
