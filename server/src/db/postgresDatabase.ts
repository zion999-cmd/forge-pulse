import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import pg from 'pg'
import type { SqlDatabase, SqlResult } from './database'

/**
 * PostgreSQL 16 驱动（P005）
 *
 * 方言适配（与 docs/architecture/pg-async-boundary.md §4.3 对应）：
 *  - 占位符：业务 SQL 统一写 `?`，此处转换为 `$1..$n`（跳过字符串字面量内的问号）；
 *  - BIGINT：`pg` 默认把 int8 读成字符串，注册解析器转 number（毫秒时间戳必须可比较）；
 *  - BOOLEAN：业务层传 JS boolean，`pg` 原样绑定；SQLite 适配器转 0/1；
 *  - JSON：统一以 TEXT 存储（两方言同一套 SQL），读写仍为字符串；
 *  - 事务：**从连接池检出单个 Client**，事务内所有 SQL 走该 Client（禁止 pool.query 混用）。
 */

// int8 → number（时间戳、行数都在 Number 安全范围内；超过 2^53 会被截断，本项目不使用）
pg.types.setTypeParser(20, (value: string) => Number(value))
// numeric → number
pg.types.setTypeParser(1700, (value: string) => Number(value))

/** 把业务 SQL 中的 `?` 占位符转换为 PostgreSQL 的 `$n`（忽略单引号字符串内的 ?） */
export function toPgSql(sql: string): string {
  let out = ''
  let index = 0
  let inString = false
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]
    if (ch === "'") {
      // 处理 '' 转义
      if (inString && sql[i + 1] === "'") {
        out += "''"
        i += 1
        continue
      }
      inString = !inString
      out += ch
      continue
    }
    if (ch === '?' && !inString) {
      index += 1
      out += `$${index}`
      continue
    }
    out += ch
  }
  return out
}

export interface PostgresOptions {
  max?: number
  idleTimeoutMs?: number
  connectionTimeoutMs?: number
  /** 站点时区，默认 UTC（存储层是毫秒整数，时区只影响日志） */
  timezone?: string
  applicationName?: string
}

class PgExecutor implements SqlDatabase {
  readonly dialect = 'postgres' as const

  constructor(private readonly client: pg.Pool | pg.PoolClient) {}

  private get target(): pg.Pool | pg.PoolClient {
    return this.client
  }

  async exec(sql: string): Promise<void> {
    await this.target.query(toPgSql(sql))
  }

  async run(sql: string, params: unknown[] = []): Promise<SqlResult> {
    const result = await this.target.query(toPgSql(sql), params as never[])
    return { changes: result.rowCount ?? 0 }
  }

  async all<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
    const result = await this.target.query(toPgSql(sql), params as never[])
    return result.rows as T[]
  }

  async get<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T | undefined> {
    const result = await this.target.query(toPgSql(sql), params as never[])
    return result.rows[0] as T | undefined
  }

  /** 已在事务里（PoolClient）时禁止嵌套；只有 Pool 版本可以开事务 */
  async transaction<T>(fn: (tx: SqlDatabase) => Promise<T>): Promise<T> {
    if (!(this.client instanceof pg.Pool)) {
      throw new Error('嵌套事务不受支持：请在事务回调内使用传入的 tx 执行器')
    }
    const client = await this.client.connect()
    try {
      await client.query('BEGIN')
      const tx = new PgExecutor(client)
      const result = await fn(tx)
      await client.query('COMMIT')
      return result
    } catch (err) {
      try {
        await client.query('ROLLBACK')
      } catch {
        /* 回滚失败不掩盖原始异常 */
      }
      throw err
    } finally {
      client.release()
    }
  }

  /** 事务内执行器不支持迁移（由 PostgresDatabase 覆盖） */
  async migrate(): Promise<void> {
    if (!(this.client instanceof pg.Pool)) throw new Error('事务内不支持迁移')
    const sql = readFileSync(resolve(import.meta.dirname, '../../db/schema.postgres.sql'), 'utf8')
    await this.client.query(sql)
  }

  async close(): Promise<void> {
    if (this.client instanceof pg.Pool) await this.client.end()
  }
}

export class PostgresDatabase extends PgExecutor {
  private readonly pool: pg.Pool

  constructor(url: string, options: PostgresOptions = {}) {
    const pool = new pg.Pool({
      connectionString: url,
      max: options.max ?? 10,
      idleTimeoutMillis: options.idleTimeoutMs ?? 10_000,
      connectionTimeoutMillis: options.connectionTimeoutMs ?? 5_000,
      application_name: options.applicationName ?? 'forgepulse',
      ...(options.timezone ? { options: `-c timezone=${options.timezone}` } : {}),
    })
    super(pool)
    this.pool = pool
  }

  /** 基础连通性/版本检查（启动自检与验收使用） */
  async info(): Promise<{ version: string; database: string; user: string }> {
    const row = await this.get<{ version: string; database: string; user: string }>(
      'SELECT version() AS version, current_database() AS database, current_user AS "user"',
    )
    if (!row) throw new Error('PostgreSQL 连接异常：无法读取版本信息')
    return row
  }

  /** 建表（幂等；DDL 使用 IF NOT EXISTS） */
  async migrate(): Promise<void> {
    const sql = readFileSync(resolve(import.meta.dirname, '../../db/schema.postgres.sql'), 'utf8')
    await this.pool.query(sql)
  }

  async close(): Promise<void> {
    await this.pool.end()
  }
}

export async function createPostgresDatabase(url: string, options?: PostgresOptions): Promise<PostgresDatabase> {
  const db = new PostgresDatabase(url, options)
  // 尽快暴露连接问题（不允许"看起来启动成功但库里连不上"）
  await db.info()
  return db
}
