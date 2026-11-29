import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { SqlDatabase } from '../database'

/**
 * 版本化迁移（P005.1 R05）
 *
 * 约定：
 *  - `schema_migrations(version PK, name, applied_at_ms, checksum)` 记录已应用版本；
 *  - 迁移按 version 升序执行，**每个迁移一个事务**；
 *  - 迁移内部全部使用 `IF NOT EXISTS`，因此重复执行安全；
 *  - PG 上用 `pg_advisory_xact_lock` 串行化并发启动；SQLite 用 `BEGIN IMMEDIATE`；
 *  - **不删除/重建业务事实表**；`baseline` 只补齐缺失对象。
 *
 * 基线识别：已有业务表但没有迁移记录（P004/P005 早期创建的库）→ 记录 `001_baseline`
 * 并标记为「既有库」，随后继续执行更高版本迁移，历史事实不受影响。
 */

export interface MigrationRunner {
  version: string
  name: string
  /** 幂等 SQL（可多条） */
  up: (db: SqlDatabase) => Promise<void>
}

export interface MigrationResult {
  applied: string[]
  skipped: string[]
  baselineDetected: boolean
}

const MIGRATION_LOCK_KEY = 0x5046_5035 // "PFP5"：仅用于本项目的迁移互斥

/**
 * SQLite 为单写库：同一进程内并发调用 runMigrations 时，
 * 用模块级串行队列避免 "database is locked"（跨进程仍由 busy_timeout 兜底）。
 */
let sqliteMigrationChain: Promise<unknown> = Promise.resolve()
function withSqliteMigrationLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = sqliteMigrationChain.then(fn, fn)
  sqliteMigrationChain = run.catch(() => undefined)
  return run
}

async function hasTable(db: SqlDatabase, table: string): Promise<boolean> {
  if (db.dialect === 'postgres') {
    const row = await db.get<{ c: number }>(
      "SELECT COUNT(*)::int AS c FROM information_schema.tables WHERE table_schema='public' AND table_name = ?",
      [table],
    )
    return Number(row?.c ?? 0) > 0
  }
  const row = await db.get<{ c: number }>(
    "SELECT COUNT(*) AS c FROM sqlite_master WHERE type='table' AND name = ?",
    [table],
  )
  return Number(row?.c ?? 0) > 0
}

async function tableCount(db: SqlDatabase): Promise<number> {
  if (db.dialect === 'postgres') {
    const row = await db.get<{ c: number }>(
      "SELECT COUNT(*)::int AS c FROM information_schema.tables WHERE table_schema='public'",
    )
    return Number(row?.c ?? 0)
  }
  const row = await db.get<{ c: number }>(
    "SELECT COUNT(*) AS c FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
  )
  return Number(row?.c ?? 0)
}

async function ensureRegistry(db: SqlDatabase): Promise<void> {
  const bool = db.dialect === 'postgres' ? 'BOOLEAN' : 'INTEGER'
  const big = db.dialect === 'postgres' ? 'BIGINT' : 'INTEGER'
  await db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version       TEXT PRIMARY KEY,
      name          TEXT NOT NULL,
      checksum      TEXT NOT NULL DEFAULT '',
      applied_at_ms ${big} NOT NULL,
      baseline      ${bool} NOT NULL DEFAULT ${db.dialect === 'postgres' ? 'FALSE' : '0'}
    )
  `)
}

async function appliedVersions(db: SqlDatabase): Promise<Set<string>> {
  const rows = await db.all<{ version: string }>('SELECT version FROM schema_migrations')
  return new Set(rows.map((r) => r.version))
}

/** 读取当前 schema 的定义（用于 baseline 的幂等补建） */
function schemaSqlFor(dialect: 'sqlite' | 'postgres'): string {
  const file = dialect === 'postgres' ? 'schema.postgres.sql' : 'schema.sqlite.sql'
  return readFileSync(resolve(import.meta.dirname, '../../../db', file), 'utf8')
}

/**
 * 执行迁移。
 * @param db         目标库
 * @param baselineSql 建表 SQL（默认读取仓库 schema 文件）
 */
export async function runMigrations(
  db: SqlDatabase,
  options: { migrations?: MigrationRunner[]; schemaSql?: string } = {},
): Promise<MigrationResult> {
  const applied: string[] = []
  const skipped: string[] = []
  let baselineDetected = false

  const lockAndRun = async () => {
    await ensureRegistry(db)
    const done = await appliedVersions(db)

    // 基线识别：已有业务表但无迁移记录 → 视为 001_baseline 已应用（数据保留）
    const hasBusiness = (await tableCount(db)) > 1 // 除 schema_migrations 之外还有表
    if (!done.has('001_baseline')) {
      if (hasBusiness) {
        await db.run(
          `INSERT INTO schema_migrations (version, name, checksum, applied_at_ms, baseline)
           VALUES (?,?,?,?,?) ON CONFLICT(version) DO NOTHING`,
          ['001_baseline', '既有库基线（P004/P005 早期建表）', 'pre-existing', Date.now(), true],
        )
        done.add('001_baseline')
        baselineDetected = true
        skipped.push('001_baseline (已存在业务表，登记为基线)')
      }
    }

    const migrations: MigrationRunner[] = options.migrations ?? [
      {
        version: '001_baseline',
        name: '基础 Schema（35 张表，幂等）',
        up: async (d) => {
          const sql = options.schemaSql ?? schemaSqlFor(d.dialect)
          await d.exec(sql)
        },
      },
    ]

    for (const migration of migrations.sort((a, b) => a.version.localeCompare(b.version))) {
      if (done.has(migration.version)) {
        if (!baselineDetected) skipped.push(`${migration.version} (已应用)`)
        continue
      }
      await db.transaction(async (tx) => {
        await migration.up(tx)
        await tx.run(
          `INSERT INTO schema_migrations (version, name, checksum, applied_at_ms, baseline)
           VALUES (?,?,?,?,?) ON CONFLICT(version) DO NOTHING`,
          [migration.version, migration.name, '', Date.now(), false],
        )
      })
      applied.push(migration.version)
    }
  }

  if (db.dialect === 'postgres') {
    // 并发启动：获取事务级 advisory lock，保证同一时刻只有一个进程在迁移
    await db.transaction(async (tx) => {
      await tx.exec(`SELECT pg_advisory_xact_lock(${MIGRATION_LOCK_KEY})`)
      await lockAndRun()
    })
  } else {
    await withSqliteMigrationLock(lockAndRun)
  }

  return { applied, skipped, baselineDetected }
}

/** 供启动自检：返回已应用版本列表 */
export async function listAppliedMigrations(db: SqlDatabase): Promise<{ version: string; name: string; appliedAt: number; baseline: boolean }[]> {
  if (!(await hasTable(db, 'schema_migrations'))) return []
  const rows = await db.all<Record<string, unknown>>(
    'SELECT version, name, applied_at_ms, baseline FROM schema_migrations ORDER BY version',
  )
  return rows.map((r) => ({
    version: String(r.version),
    name: String(r.name),
    appliedAt: Number(r.applied_at_ms),
    baseline: r.baseline === true || Number(r.baseline) === 1,
  }))
}
