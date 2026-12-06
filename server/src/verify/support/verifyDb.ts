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
  if (!/_test(\?|$)/.test(dbName)) {
    throw new Error(`拒绝在非测试库上执行 PostgreSQL 验证（库名 ${dbName} 必须包含 _test）`)
  }
  const schema = `verify_${randomBytes(4).toString('hex')}`
  const admin = new pg.Client({ connectionString: baseUrl })
  await admin.connect()
  await admin.query(`CREATE SCHEMA "${schema}"`)
  const urlForSchema = `${baseUrl}${baseUrl.includes('?') ? '&' : '?'}options=${encodeURIComponent(`-c search_path=${schema}`)}`
  const db = await openDatabase(urlForSchema, { migrate: false })
  await runMigrations(db)
  return {
    db,
    dialect: 'postgres',
    label: `postgres:${dbName}#schema=${schema}`,
    reopen: async () => openDatabase(urlForSchema, { migrate: false }),
    cleanup: async () => {
      await db.close()
      await admin.query(`DROP SCHEMA "${schema}" CASCADE`)
      await admin.end()
    },
  }
}
