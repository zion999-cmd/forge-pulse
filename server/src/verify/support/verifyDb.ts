/**
 * P015 · 验证用数据库入口（**仅 PostgreSQL**）
 *
 * - 目标必须显式配置：`FORGEPULSE_VERIFY_PG_URL` → `FORGEPULSE_PG_URL` → `.env.pg` 里的
 *   `FORGEPULSE_PG_URL`。**不读** `DATABASE_URL`，避免误连正式库/验收库。
 * - 库名必须以 `_test` 结尾（安全断言），并在建 schema 前用真实连接核对
 *   `current_database()` / `current_user`，不靠字符串解析就下结论。
 * - 每个用例用独立 schema（`verify_<random>`）隔离；`search_path` 只是测试期隔离手段，
 *   **不是**权限边界（同一凭据仍有跨 schema 权限），因此不用于生产安全论证。
 * - 清理失败必须显式抛出（含失败原因），不允许静默留下 schema/连接。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import pg from 'pg'
import { openDatabase, type SqlDatabase } from '../../db/database'
import { runMigrations } from '../../db/migrations'

export interface VerifySchemaHandle {
  url: string
  schema: string
  label: string
  /** 建 schema 时核实的真实连接身份 */
  identity: { database: string; user: string }
  drop: () => Promise<void>
}

export interface VerifyDbHandle {
  db: SqlDatabase
  dialect: 'postgres'
  label: string
  identity: { database: string; user: string; schema: string }
  /** 重新打开同一逻辑数据库（用于"重启恢复"类用例） */
  reopen: () => Promise<SqlDatabase>
  cleanup: () => Promise<void>
}

function pgUrlFromEnv(): string {
  const direct = process.env.FORGEPULSE_VERIFY_PG_URL ?? process.env.FORGEPULSE_PG_URL
  if (direct && direct.length > 0) return direct
  try {
    const text = readFileSync(join(process.cwd(), '.env.pg'), 'utf8')
    const match = /^FORGEPULSE_PG_URL=(.+)$/m.exec(text)
    if (match) return match[1].trim()
  } catch {
    /* ignore：下面统一报错 */
  }
  throw new Error(
    '未配置验证用 PostgreSQL：请设置 FORGEPULSE_VERIFY_PG_URL（或 FORGEPULSE_PG_URL / .env.pg 的 FORGEPULSE_PG_URL）。' +
      'SQLite 已按 ADR 移除，不再提供文件库夹具。',
  )
}

export function assertTestDatabase(url: string): string {
  const dbName = /\/\/[^/]*\/([^?]+)/.exec(url)?.[1] ?? ''
  if (!dbName.endsWith('_test')) {
    throw new Error(`拒绝在非测试库上执行 PostgreSQL 验证（库名 ${dbName || '(空)'} 必须以 _test 结尾）`)
  }
  return dbName
}

/** 用真实连接核对身份：库名/用户/schema（破坏性用例在动手前必须调用） */
export async function describeDatabase(db: SqlDatabase): Promise<{ database: string; user: string; schema: string }> {
  const row = await db.get<{ database: string; user: string; schema: string }>(
    'SELECT current_database() AS database, current_user AS user, current_schema() AS schema',
  )
  if (!row) throw new Error('无法读取数据库身份（current_database/current_user/current_schema）')
  return { database: String(row.database), user: String(row.user), schema: String(row.schema) }
}

/** 创建隔离 schema 并返回连接串（**不**执行迁移）——供"从未迁移状态开始"的用例复用 */
export async function createVerifySchema(): Promise<VerifySchemaHandle> {
  const baseUrl = pgUrlFromEnv()
  const dbName = assertTestDatabase(baseUrl)
  const schema = `verify_${randomBytes(4).toString('hex')}`
  const admin = new pg.Client({ connectionString: baseUrl })
  let created = false
  let identity = { database: '', user: '' }
  try {
    await admin.connect()
    const who = await admin.query<{ database: string; user: string }>(
      'SELECT current_database() AS database, current_user AS user',
    )
    identity = { database: String(who.rows[0]?.database ?? ''), user: String(who.rows[0]?.user ?? '') }
    if (identity.database !== dbName || !identity.database.endsWith('_test')) {
      throw new Error(`实际连接的库（${identity.database}）与目标（${dbName}）不一致，拒绝继续`)
    }
    await admin.query(`CREATE SCHEMA "${schema}"`)
    created = true
  } catch (err) {
    const problems: string[] = []
    if (created) {
      try { await admin.query(`DROP SCHEMA "${schema}" CASCADE`) } catch (e) { problems.push(`DROP SCHEMA 失败：${String(e)}`) }
    }
    try { await admin.end() } catch (e) { problems.push(`关闭管理连接失败：${String(e)}`) }
    throw new Error(
      `创建验证 schema 失败（${String(err)}）${problems.length > 0 ? `；清理未完成：${problems.join('；')}` : '；已清理'}`,
    )
  }
  const url = `${baseUrl}${baseUrl.includes('?') ? '&' : '?'}options=${encodeURIComponent(`-c search_path=${schema}`)}`
  return {
    url,
    schema,
    label: `postgres:${dbName}#schema=${schema}`,
    identity,
    drop: async () => {
      const problems: string[] = []
      try { await admin.query(`DROP SCHEMA "${schema}" CASCADE`) } catch (e) { problems.push(`DROP SCHEMA ${schema} 失败：${String(e)}`) }
      try { await admin.end() } catch (e) { problems.push(`关闭管理连接失败：${String(e)}`) }
      if (problems.length > 0) throw new Error(`验证 schema 清理未完成：${problems.join('；')}`)
    },
  }
}

/** 打开一个隔离的 PostgreSQL 验证库（独立 schema，必要时执行迁移） */
export async function openVerifyDatabase(options: { migrate?: boolean } = {}): Promise<VerifyDbHandle> {
  const shouldMigrate = options.migrate !== false
  const schemaHandle = await createVerifySchema()
  let dbHandle: SqlDatabase | null = null
  try {
    dbHandle = await openDatabase(schemaHandle.url, { migrate: false })
    if (shouldMigrate) await runMigrations(dbHandle)
  } catch (err) {
    const problems: string[] = []
    if (dbHandle) { try { await dbHandle.close() } catch (e) { problems.push(`关闭连接失败：${String(e)}`) } }
    try { await schemaHandle.drop() } catch (e) { problems.push(String(e)) }
    throw new Error(
      `PostgreSQL 验证初始化失败（原始错误：${String(err)}）${problems.length > 0 ? `；清理未完成：${problems.join('；')}` : '；已清理 schema'}`,
    )
  }
  const db = dbHandle as SqlDatabase
  // 身份核对失败 → 关闭连接并释放 schema，且保留原始错误（不覆盖）
  let identity: { database: string; user: string; schema: string }
  try {
    identity = await describeDatabase(db)
  } catch (err) {
    const problems: string[] = []
    try { await db.close() } catch (e) { problems.push(`关闭连接失败：${String(e)}`) }
    try { await schemaHandle.drop() } catch (e) { problems.push(String(e)) }
    throw new Error(
      `验证库身份核对失败（原始错误：${String(err)}）${problems.length > 0 ? `；清理未完成：${problems.join('；')}` : '；已清理'}`,
      { cause: err },
    )
  }
  return {
    db,
    dialect: 'postgres',
    label: schemaHandle.label,
    identity,
    reopen: async () => openDatabase(schemaHandle.url, { migrate: false }),
    cleanup: async () => {
      const problems: string[] = []
      try { await db.close() } catch (e) { problems.push(`关闭连接失败：${String(e)}`) }
      try { await schemaHandle.drop() } catch (e) { problems.push(String(e)) }
      if (problems.length > 0) throw new Error(`验证清理未完成：${problems.join('；')}`)
    },
  }
}
