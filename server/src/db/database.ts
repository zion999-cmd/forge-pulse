import { readFileSync, mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createPostgresDatabase, type PostgresOptions } from './postgresDatabase'
import { runMigrations } from './migrations'

/**
 * 统一数据库接口（P005：**异步原生**）
 *
 * 背景（见 docs/architecture/pg-async-boundary.md）：
 *  - `pg` 只能异步调用，同步接口无法由它实现；
 *  - 因此接口本身异步化，SQLite 用微任务包装同步驱动，业务层统一 `await`；
 *  - Repository / IngestionService 只有**一份实现**，不因驱动不同而复制逻辑。
 *
 * 事务：`transaction(fn)` 把事务内的执行器（tx）交给回调，
 * 保证**事务内所有 SQL 落在同一连接**（PG 上是同一个 Client，SQLite 上是同一连接）。
 */

export type SqlDialect = 'sqlite' | 'postgres'

export interface SqlResult {
  changes: number
}

export interface SqlDatabase {
  readonly dialect: SqlDialect
  exec(sql: string): Promise<void>
  run(sql: string, params?: unknown[]): Promise<SqlResult>
  all<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>
  get<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | undefined>
  transaction<T>(fn: (tx: SqlDatabase) => Promise<T>): Promise<T>
  /**
   * 只读执行边界（P005.3 Replay 隔离）：
   * SQLite 用 `PRAGMA query_only`，PG 用 `BEGIN TRANSACTION READ ONLY`；
   * 事务内任何写操作都会被数据库拒绝，而不是靠调用方自律。
   */
  readOnly<T>(fn: (ro: SqlDatabase) => Promise<T>): Promise<T>
  /** 建表/迁移（幂等） */
  migrate(): Promise<void>
  close(): Promise<void>
}

/** 参数归一化：SQLite 只接受 number/string/bigint/null/Buffer，布尔与 undefined 需要转换 */
function normalizeSqliteParams(params: unknown[] = []): unknown[] {
  return params.map((p) => {
    if (p === undefined) return null
    if (typeof p === 'boolean') return p ? 1 : 0
    return p
  })
}

function schemaPath(): string {
  return resolve(import.meta.dirname, '../../db/schema.sqlite.sql')
}

export class SqliteDatabase implements SqlDatabase {
  readonly dialect = 'sqlite' as const
  private db: DatabaseSync

  constructor(file: string) {
    if (file !== ':memory:') mkdirSync(dirname(resolve(file)), { recursive: true })
    this.db = new DatabaseSync(file)
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec('PRAGMA foreign_keys = ON')
    // 并发写入/迁移时等待锁释放，而不是立即抛 database is locked
    this.db.exec('PRAGMA busy_timeout = 5000')
  }

  async exec(sql: string): Promise<void> {
    this.db.exec(sql)
  }

  async run(sql: string, params: unknown[] = []): Promise<SqlResult> {
    const info = this.db.prepare(sql).run(...(normalizeSqliteParams(params) as never[]))
    return { changes: Number(info.changes) }
  }

  async all<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
    return this.db.prepare(sql).all(...(normalizeSqliteParams(params) as never[])) as T[]
  }

  async get<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T | undefined> {
    return this.db.prepare(sql).get(...(normalizeSqliteParams(params) as never[])) as T | undefined
  }

  async transaction<T>(fn: (tx: SqlDatabase) => Promise<T>): Promise<T> {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = await fn(this)
      this.db.exec('COMMIT')
      return result
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
  }

  async readOnly<T>(fn: (ro: SqlDatabase) => Promise<T>): Promise<T> {
    this.db.exec('PRAGMA query_only = ON')
    try {
      return await fn(this)
    } finally {
      this.db.exec('PRAGMA query_only = OFF')
    }
  }

  async close(): Promise<void> {
    this.db.close()
  }

  /** 执行 schema.sqlite.sql（幂等，全部 IF NOT EXISTS） */
  async migrate(): Promise<void> {
    await this.exec(readFileSync(schemaPath(), 'utf8'))
  }
}

export interface OpenDatabaseOptions {
  /** sqlite 文件路径，或 postgres 连接串 */
  target?: string
  dialect?: SqlDialect
  /** postgres 额外选项 */
  postgres?: PostgresOptions
  /** 是否自动执行建表（默认 true；导入历史数据时可关闭） */
  migrate?: boolean
}

/**
 * 打开数据库。
 *
 * - `sqlite`：本地开发/测试默认（当前工作目录 .data/*.sqlite）
 * - `postgres`：正式部署（连接串来自环境变量，绝不静默回退到 SQLite）
 */
export async function openDatabase(
  target: string = process.env.P002_DB ?? '.data/p002.sqlite',
  options: OpenDatabaseOptions = {},
): Promise<SqlDatabase> {
  const dialect: SqlDialect =
    options.dialect ?? (target.startsWith('postgres://') || target.startsWith('postgresql://') ? 'postgres' : 'sqlite')

  if (dialect === 'postgres') {
    const db = await createPostgresDatabase(target, options.postgres)
    if (options.migrate !== false) await runMigrations(db)
    return db
  }

  const db = new SqliteDatabase(target)
  if (options.migrate !== false) await runMigrations(db)
  return db
}

/** 解析 DDL 中的表与列，用于 PG/SQLite schema 一致性校验 */
export function parseSchemaTables(sql: string): Map<string, string[]> {
  const tables = new Map<string, string[]>()
  const tableRe = /CREATE TABLE IF NOT EXISTS\s+(\w+)\s*\(([\s\S]*?)\n\);/g
  let m: RegExpExecArray | null
  while ((m = tableRe.exec(sql))) {
    const [, name, body] = m
    const columns: string[] = []
    for (const rawLine of body.split('\n')) {
      const line = rawLine.trim()
      if (!line || line.startsWith('--')) continue
      if (/^(CONSTRAINT|PRIMARY KEY|UNIQUE|FOREIGN KEY|CHECK)\b/i.test(line)) continue
      const col = line.match(/^([a-z_][a-z0-9_]*)\s/i)
      if (col) columns.push(col[1])
    }
    tables.set(name, columns)
  }
  return tables
}
