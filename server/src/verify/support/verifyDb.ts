/**
 * P012/W2-2 · 验证用数据库入口（SQLite 默认 / PostgreSQL 受控模式）
 *
 * `FORGEPULSE_VERIFY_PG=1` 时：
 *  - 连接 `FORGEPULSE_PG_URL`（或 `.env.pg`），在**隔离 schema** `verify_<随机>` 中执行 DDL；
 *  - 通过连接串 `options=-c search_path=<schema>` 让该连接只看到自己的 schema，
 *    不触碰既有业务库/既有表；
 *  - 结束时 `DROP SCHEMA ... CASCADE`。
 * 否则：临时 SQLite 文件（原有行为，逐字不变）。
 *
 * 安全：只允许测试库（库名必须含 `_test`），拒绝生产库名。
 */
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import pg from 'pg'
import { openDatabase, type SqlDatabase } from '../../db/database'
import { runMigrations } from '../../db/migrations'

export interface VerifyDbHandle {
  db: SqlDatabase
  /** 'postgres' | 'sqlite' */
  dialect: 'postgres' | 'sqlite'
  /** 用于诊断/证据输出（PG 时包含 schema 名，不含连接串） */
  label: string
  /** 重新打开同一逻辑数据库（用于"重启恢复"类用例） */
  reopen: () => Promise<SqlDatabase>
  cleanup: () => Promise<void>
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

export function verifyPgEnabled(): boolean {
  return process.env.FORGEPULSE_VERIFY_PG === '1'
}

export async function openVerifyDatabase(options: { sqliteName?: string } = {}): Promise<VerifyDbHandle> {
  if (!verifyPgEnabled()) {
    const dir = mkdtempSync(join(tmpdir(), 'verify-'))
    const path = join(dir, options.sqliteName ?? 'verify.sqlite')
    const db = await openDatabase(path, { migrate: false })
    await runMigrations(db)
    return {
      db,
      dialect: 'sqlite',
      label: `sqlite:${options.sqliteName ?? 'verify.sqlite'}`,
      reopen: async () => openDatabase(path, { migrate: false }),
      cleanup: async () => { await db.close() },
    }
  }

  const baseUrl = pgUrlFromEnv()
  const dbName = /\/\/[^/]*\/([^?]+)/.exec(baseUrl)?.[1] ?? ''
  // 安全门：只允许测试库（库名必须以 _test 结尾）；schema 与连接目标都不可替代这层检查
  if (!(dbName === 'forgepulse_test' || dbName.endsWith('_test'))) {
    throw new Error(`拒绝在非测试库上执行 PostgreSQL 验证（库名 ${dbName} 必须以 _test 结尾）`)
  }
  const schema = `verify_${randomBytes(4).toString('hex')}`
  const admin = new pg.Client({ connectionString: baseUrl })
  let schemaCreated = false
  let dbHandle: SqlDatabase | null = null
  try {
    await admin.connect()
    await admin.query(`CREATE SCHEMA "${schema}"`)
    schemaCreated = true
    const urlForSchema = `${baseUrl}${baseUrl.includes('?') ? '&' : '?'}options=${encodeURIComponent(`-c search_path=${schema}`)}`
    dbHandle = await openDatabase(urlForSchema, { migrate: false })
    await runMigrations(dbHandle)
  } catch (err) {
    // 失败路径必须清理：连接 → schema；清理失败要**显式报告**，不能静默留下测试对象
    const problems: string[] = []
    if (dbHandle) { try { await dbHandle.close() } catch (e) { problems.push(`关闭连接失败：${String(e)}`) } }
    if (schemaCreated) {
      try { await admin.query(`DROP SCHEMA "${schema}" CASCADE`) } catch (e) { problems.push(`DROP SCHEMA ${schema} 失败：${String(e)}`) }
    }
    try { await admin.end() } catch (e) { problems.push(`关闭管理连接失败：${String(e)}`) }
    if (problems.length > 0) {
      throw new Error(`PostgreSQL 验证初始化失败（原始错误：${String(err)}），且清理未完成：${problems.join('；')}`)
    }
    throw new Error(`PostgreSQL 验证初始化失败（已清理 schema ${schema}）：${String(err)}`)
  }
  const db = dbHandle as SqlDatabase
  const urlForSchema = `${baseUrl}${baseUrl.includes('?') ? '&' : '?'}options=${encodeURIComponent(`-c search_path=${schema}`)}`
  return {
    db,
    dialect: 'postgres',
    label: `postgres:${dbName}#schema=${schema}`,
    reopen: async () => openDatabase(urlForSchema, { migrate: false }),
    cleanup: async () => {
      const problems: string[] = []
      try { await db.close() } catch (e) { problems.push(`关闭连接失败：${String(e)}`) }
      try { await admin.query(`DROP SCHEMA "${schema}" CASCADE`) } catch (e) { problems.push(`DROP SCHEMA ${schema} 失败：${String(e)}`) }
      try { await admin.end() } catch (e) { problems.push(`关闭管理连接失败：${String(e)}`) }
      if (problems.length > 0) throw new Error(`验证清理未完成：${problems.join('；')}`)
    },
  }
}
