import { createPostgresDatabase, type PostgresOptions } from './postgresDatabase'
import { runMigrations } from './migrations'

/**
 * 统一数据库接口（P005：**异步原生**）
 *
 * 背景（见 docs/architecture/pg-async-boundary.md、docs/decisions/ADR-postgresql-only.md）：
 *  - 服务端**唯一**业务数据库是 PostgreSQL（ADR：PostgreSQL 单数据库架构决策）；
 *  - 接口保持异步，Repository / IngestionService 只有**一份**实现；
 *  - 不存在 SQLite 业务运行路径：非 PostgreSQL 连接目标一律拒绝（fail-closed）。
 *
 * 事务：`transaction(fn)` 把事务内的执行器（tx）交给回调，保证**事务内所有 SQL 落在同一连接**。
 */

/** 唯一方言：PostgreSQL（SQLite 已按 ADR 移除） */
export type SqlDialect = 'postgres'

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
   * PG 用 `BEGIN TRANSACTION READ ONLY`；事务内任何写操作都会被数据库拒绝，而不是靠调用方自律。
   */
  readOnly<T>(fn: (ro: SqlDatabase) => Promise<T>): Promise<T>
  /** 建表/迁移（幂等） */
  migrate(): Promise<void>
  close(): Promise<void>
}

export interface OpenDatabaseOptions {
  /** PostgreSQL 连接串（`postgres://` / `postgresql://`） */
  target?: string
  dialect?: SqlDialect
  /** postgres 额外选项 */
  postgres?: PostgresOptions
  /** 是否自动执行建表（默认 true；导入历史数据时可关闭） */
  migrate?: boolean
}

/** 非 PostgreSQL 目标一律拒绝（不创建 SQLite 文件、不回退内置库） */
export class DatabaseTargetError extends Error {}

/**
 * 打开数据库（**只接受 PostgreSQL**）。
 *
 * 缺少目标、协议不是 postgres、或连接失败一律抛错——由调用方（API/CLI）明确终止，
 * 不做任何静默降级（ADR：PostgreSQL 单数据库架构决策）。
 */
export async function openDatabase(
  target: string = process.env.DATABASE_URL ?? '',
  options: OpenDatabaseOptions = {},
): Promise<SqlDatabase> {
  const normalized = (target ?? '').trim()
  if (normalized.length === 0) {
    throw new DatabaseTargetError(
      '未提供数据库连接：ForgePulse 只使用 PostgreSQL。请设置 DATABASE_URL=postgres://<user>:<pass>@<host>:<port>/<db>',
    )
  }
  if (!/^postgres(ql)?:\/\//.test(normalized)) {
    throw new DatabaseTargetError(
      `不支持的数据库目标（协议必须是 postgres://）：${normalized.split(':')[0]}…；SQLite 已按 ADR 移除，不再支持本地文件库`,
    )
  }
  const db = await createPostgresDatabase(normalized, options.postgres)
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
