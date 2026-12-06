/**
 * P012/W2-2 · 验证用数据库入口（SQLite 默认 / PostgreSQL 受控模式）
 *
 * `FORGEPULSE_VERIFY_PG=1` → 真实 PostgreSQL（测试库 + 隔离 schema）
 * `FORGEPULSE_VERIFY_PG=0` 或未设置 → 临时 SQLite（原有行为）
 *
 * 安全：
 *  - 只允许测试库（库名必须以 `_test` 结尾）；
 *  - `search_path` 仅用于验证态隔离，**不是**权限隔离保障（同一连接凭据仍有跨 schema 权限）；
 *  - 失败路径必定清理（连接 → schema → 管理连接），清理失败显式抛错。
 */
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import pg from 'pg'
import { openDatabase, type SqlDatabase } from '../../db/database'
import { runMigrations } from '../../db/migrations'

export interface VerifySchemaHandle {
  url: string
  schema: string
  label: string
  drop: () => Promise<void>
}

export interface VerifyDbHandle {
  db: SqlDatabase
  dialect: 'postgres' | 'sqlite'
  label: string
  /** 重新打开同一逻辑数据库（用于"重启恢复"类用例） */
  reopen: () => Promise<SqlDatabase>
  cleanup: () => Promise<void>
}

export function verifyPgEnabled(): boolean {
  return process.env.FORGEPULSE_VERIFY_PG === '1'
}

function pgUrlFromEnv(): string {
  const direct = process.env.FORGEPULSE_PG_URL
  if (direct && direct.length > 0) return direct
  try {
    const text = readFileSync(join(process.cwd(), '.env.pg'), 'utf8')
    const match = /^FORGEPULSE_PG_URL=(.+)$/m.exec(text)
    if (match) return match[1].trim()
  } catch {
    /* ignore */
  }
  throw new Error('FORGEPULSE_VERIFY_PG=1 但未找到 FORGEPULSE_PG_URL（或 .env.pg）')
}

export function assertTestDatabase(url: string): string {
  const dbName = /\/\/[^/]*\/([^?]+)/.exec(url)?.[1] ?? ''
  if (!(dbName === 'forgepulse_test' || dbName.endsWith('_test'))) {
    throw new Error(`拒绝在非测试库上执行 PostgreSQL 验证（库名 ${dbName} 必须以 _test 结尾）`)
  }
  return dbName
}

/** 创建隔离 schema 并返回可用的连接串（**不**执行迁移）——供 PG1 等"从未迁移状态开始"的用例复用 */
export async function createVerifySchema(): Promise<VerifySchemaHandle> {
  const baseUrl = pgUrlFromEnv()
  const dbName = assertTestDatabase(baseUrl)
  const schema = `verify_${randomBytes(4).toString('hex')}`
  const admin = new pg.Client({ connectionString: baseUrl })
  let created = false
  try {
    await admin.connect()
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
    drop: async () => {
      const problems: string[] = []
      try { await admin.query(`DROP SCHEMA "${schema}" CASCADE`) } catch (e) { problems.push(`DROP SCHEMA ${schema} 失败：${String(e)}`) }
      try { await admin.end() } catch (e) { problems.push(`关闭管理连接失败：${String(e)}`) }
      if (problems.length > 0) throw new Error(`验证 schema 清理未完成：${problems.join('；')}`)
    },
  }
}

export async function openVerifyDatabase(options: { sqliteName?: string; migrate?: boolean } = {}): Promise<VerifyDbHandle> {
  const shouldMigrate = options.migrate !== false
  if (!verifyPgEnabled()) {
    const dir = mkdtempSync(join(tmpdir(), 'verify-'))
    const name = options.sqliteName ?? 'verify.sqlite'
    const path = join(dir, name)
    const db = await openDatabase(path, { migrate: false })
    try {
      if (shouldMigrate) await runMigrations(db)
    } catch (err) {
      try { await db.close() } catch { /* ignore */ }
      throw new Error(`SQLite 验证初始化失败（${String(err)}）`)
    }
    return {
      db,
      dialect: 'sqlite',
      label: `sqlite:${name}`,
      reopen: async () => openDatabase(path, { migrate: false }),
      cleanup: async () => { await db.close() },
    }
  }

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
  return {
    db,
    dialect: 'postgres',
    label: schemaHandle.label,
    reopen: async () => openDatabase(schemaHandle.url, { migrate: false }),
    cleanup: async () => {
      const problems: string[] = []
      try { await db.close() } catch (e) { problems.push(`关闭连接失败：${String(e)}`) }
      try { await schemaHandle.drop() } catch (e) { problems.push(String(e)) }
      if (problems.length > 0) throw new Error(`验证清理未完成：${problems.join('；')}`)
    },
  }
}
