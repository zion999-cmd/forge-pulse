import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import pg from 'pg'
import { log } from '../observability/logger'
import type { SqlDatabase, SqlResult } from './database'
import { METRIC, inc } from '../observability/metrics'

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

/** 迁移互斥锁 ID（与 migrations/index.ts 保持一致） */
const MIGRATION_LOCK_ID = 0x5046_5035 // "PFP5"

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
    try {
      await this.target.query(toPgSql(sql))
    } catch (err) {
      inc(METRIC.dbQueryFailed, 1, { op: 'exec' })
      throw err
    }
  }

  async run(sql: string, params: unknown[] = []): Promise<SqlResult> {
    try {
      const result = await this.target.query(toPgSql(sql), params as never[])
      return { changes: result.rowCount ?? 0 }
    } catch (err) {
      inc(METRIC.dbQueryFailed, 1, { op: 'run' })
      throw err
    }
  }

  async all<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
    try {
      const result = await this.target.query(toPgSql(sql), params as never[])
      return result.rows as T[]
    } catch (err) {
      inc(METRIC.dbQueryFailed, 1, { op: 'all' })
      throw err
    }
  }

  async get<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T | undefined> {
    try {
      const result = await this.target.query(toPgSql(sql), params as never[])
      return result.rows[0] as T | undefined
    } catch (err) {
      inc(METRIC.dbQueryFailed, 1, { op: 'get' })
      throw err
    }
  }

  /**
   * 事务执行。
   * - Pool 版：检出连接 → BEGIN → fn(tx) → COMMIT/ROLLBACK → 归还；
   * - 专用 Client 版（迁移持锁会话）：在**同一连接**上 BEGIN/COMMIT，
   *   不允许嵌套（嵌套会破坏"每个迁移独立事务"的边界）。
   */
  async transaction<T>(fn: (tx: SqlDatabase) => Promise<T>): Promise<T> {
    const ownsConnection = this.client instanceof pg.Pool
    const client = ownsConnection ? await (this.client as pg.Pool).connect() : (this.client as pg.PoolClient)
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
      if (ownsConnection) (client as pg.PoolClient).release()
    }
  }

  /**
   * 只读事务：BEGIN TRANSACTION READ ONLY …
   * 保证 Replay 即使在代码路径上出错也无法写生产表。
   */
  async readOnly<T>(fn: (ro: SqlDatabase) => Promise<T>): Promise<T> {
    const ownsConnection = this.client instanceof pg.Pool
    const client = ownsConnection ? await (this.client as pg.Pool).connect() : (this.client as pg.PoolClient)
    try {
      await client.query('BEGIN TRANSACTION READ ONLY')
      const ro = new PgExecutor(client)
      const result = await fn(ro)
      await client.query('ROLLBACK')
      return result
    } catch (err) {
      try {
        await client.query('ROLLBACK')
      } catch {
        /* 回滚失败不掩盖原始异常 */
      }
      throw err
    } finally {
      if (ownsConnection) (client as pg.PoolClient).release()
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
    // 空闲连接被服务端断开（例如 PostgreSQL 重启，SQLSTATE 57P01）时，pg 会向 client/pool 发 'error'；
    // 没有监听器就会变成未处理事件并终止进程。这里显式记录并丢弃该连接，由池在下次取用时重连，
    // 不改变任何业务语义（不重试写操作、不猜测成功）。
    pool.on('error', (error: Error & { code?: string }) => {
      log().warn('db.pool_error', '空闲数据库连接异常，已由连接池回收', {
        component: 'db',
        code: error.code ?? 'UNKNOWN',
        message: error.message,
      })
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

  /**
   * 迁移专用独占会话（F03）：
   *  - 从池中检出**一条**连接，获取会话级 `pg_advisory_lock`；
   *  - 迁移的读账本、版本判断、DDL 与账本写入全部在这条连接上执行；
   *  - 每个迁移用 `transaction()` 在该连接上独立提交；
   *  - 结束后解锁并归还连接。
   *
   * 这样 `max=1` 的连接池也不会出现"持锁等连接"的自等待。
   */
  async withMigrationLock<T>(fn: (tx: SqlDatabase) => Promise<T>): Promise<T> {
    const client = await this.pool.connect()
    const exec = new PgExecutor(client)
    let locked = false
    /** 解锁失败或锁状态未知时，销毁连接，避免持锁连接回到池中被复用 */
    let destroyConnection = false
    try {
      await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_ID])
      locked = true
      return await fn(exec)
    } catch (err) {
      // 取锁本身失败时无法确认会话状态，同样按"销毁"处理
      if (!locked) destroyConnection = true
      throw err
    } finally {
      if (locked) {
        try {
          await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_ID])
        } catch {
          // 解锁失败：连接可能仍持有 advisory lock，绝不可回池复用
          destroyConnection = true
        }
      }
      client.release(destroyConnection)
    }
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
