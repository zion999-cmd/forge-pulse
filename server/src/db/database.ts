import { DatabaseSync } from 'node:sqlite'
import { readFileSync, mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

/**
 * P002 最小持久化层（SQLite 驱动，用于可执行验证）。
 *
 * 生产目标为 PostgreSQL（server/db/schema.postgres.sql）。两者表/列一致，
 * 因此 Repository 的 SQL 保持可移植：时间统一为毫秒整数，复杂结构以 JSON 文本存储。
 * P004 引入 pg 驱动时，只需新增一个实现本接口的 PostgresDatabase，Repository 不变。
 */
export interface SqlResult {
  changes: number
}

export interface SqlDatabase {
  readonly dialect: 'sqlite' | 'postgres'
  exec(sql: string): void
  run(sql: string, params?: unknown[]): SqlResult
  all<T = Record<string, unknown>>(sql: string, params?: unknown[]): T[]
  get<T = Record<string, unknown>>(sql: string, params?: unknown[]): T | undefined
  transaction<T>(fn: () => T): T
  close(): void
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
  }

  exec(sql: string): void {
    this.db.exec(sql)
  }

  run(sql: string, params: unknown[] = []): SqlResult {
    const stmt = this.db.prepare(sql)
    const info = stmt.run(...(params as never[]))
    return { changes: Number(info.changes) }
  }

  all<T = Record<string, unknown>>(sql: string, params: unknown[] = []): T[] {
    return this.db.prepare(sql).all(...(params as never[])) as T[]
  }

  get<T = Record<string, unknown>>(sql: string, params: unknown[] = []): T | undefined {
    return this.db.prepare(sql).get(...(params as never[])) as T | undefined
  }

  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
  }

  close(): void {
    this.db.close()
  }

  /** 执行 schema.sqlite.sql（幂等，全部 IF NOT EXISTS） */
  migrate(): void {
    this.exec(readFileSync(schemaPath(), 'utf8'))
  }
}

export function openDatabase(file = process.env.P002_DB ?? '.data/p002.sqlite'): SqliteDatabase {
  const db = new SqliteDatabase(file)
  db.migrate()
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
