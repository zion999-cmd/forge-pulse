import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { SqlDatabase } from '../database'
import { log } from '../../observability/logger'
import { inc, METRIC } from '../../observability/metrics'

/**
 * 版本化迁移（P005.1 R05）
 *
 * 约定：
 *  - `schema_migrations(version PK, name, applied_at_ms, checksum)` 记录已应用版本；
 *  - 迁移按 version 升序执行，**每个迁移一个事务**；
 *  - 迁移内部全部使用 `IF NOT EXISTS`，因此重复执行安全；
 *  - 用**会话级** `pg_advisory_lock`（由 PostgresDatabase.withMigrationLock 在
 *    单条专用连接上获取/释放），迁移语句与锁同连接；
 *  - 唯一方言是 PostgreSQL（ADR：PostgreSQL 单数据库架构决策），不存在 SQLite 分支；
 *  - **不删除/重建业务事实表**；`baseline` 只补齐缺失对象。
 *
 * 基线识别：已有业务表但没有迁移记录（P004/P005 早期创建的库）→ 记录 `001_baseline`
 * 并标记为「既有库」，随后继续执行更高版本迁移，历史事实不受影响。
 */


/**
 * P009：从已发布 schema 文件里提取指定表的 DDL（保证迁移与 schema 文件同源，
 * 避免迁移里再写一份易漂移的手写 SQL）。
 */
function schemaDdlFor(names: readonly string[]): string[] {
  const file = resolve(import.meta.dirname, '../../../db/schema.postgres.sql')
  const sql = readFileSync(file, 'utf8')
  const statements = sql
    .split(/;\s*(?:\n|$)/)
    .map((chunk) => chunk.trim())
    .filter((chunk) => chunk.length > 0)
  const wanted = new Set(names)
  return statements.filter((statement) => {
    const match = /CREATE (?:TABLE|INDEX) IF NOT EXISTS ([a-z0-9_]+)/i.exec(statement)
    if (!match) return false
    const name = match[1]
    if (/^(?:idx|ux)_/i.test(name)) {
      // 索引按其**定义里的 ON <table>** 归属（精确匹配，避免
      // `idx_business_fact_supersession_*` 被误归到 `business_fact` 这类前缀歧义）
      const onMatch = /ON\s+([a-z0-9_]+)\s*\(/i.exec(statement)
      if (onMatch) return wanted.has(onMatch[1])
      // 兜底：按名称前缀 idx_<table>_ 归属
      const table = /^(?:idx|ux)_([a-z0-9_]+)_/.exec(name)?.[1] ?? ''
      return [...wanted].some((w) => table === w || table.startsWith(`${w}_`))
    }
    return wanted.has(name)
  })
}

/**
 * P010 W5-A 冻结设计（docs/architecture/p010-business-service.md §2–§3）：
 * 业务事实账本 / 被取代元数据 / 两类策略 / 主体·凭据·角色 / 指标评价与证据。
 * DDL 只写在 schema 文件里，迁移体通过 schemaDdlFor() 提取（与 P009 同源策略，避免手写漂移）。
 */
const P010_W5A_LEDGER_TABLES = [
  'business_fact',
  'business_fact_supersession',
  'business_policy',
  'business_approval_policy',
] as const

const P010_W5A_IDENTITY_TABLES = [
  'business_principal',
  'business_credential',
  'business_role_grant',
  'metric_evaluation',
  'metric_evaluation_evidence',
] as const

/**
 * P010 W5-B6（014）：正式生产计数闭环 —— 计数映射存 + 候选身份 claim。
 * 只做**前向新增**：历史迁移（001–013）与既有表结构不变。
 */
const P010_W5B6_TABLES = ['business_count_mapping', 'business_cycle_candidate_claim'] as const

/** 014 创建的 P010 表（供迁移结构验证复用） */
export const P010_W5B6_TABLE_LIST = P010_W5B6_TABLES

/** 被迁移创建的全部 P010 表（供迁移结构验证复用） */
export const P010_W5A_TABLES = [...P010_W5A_LEDGER_TABLES, ...P010_W5A_IDENTITY_TABLES] as const

const P009_TABLES = [
  'process_snapshot',
  'process_run',
  'process_checkpoint',
  'process_derived',
  'process_authority',
  'process_replay_manifest_v2',
  'process_comparison',
] as const

/**
 * P010 W5-B6 修复（015）：`business_cycle_candidate_claim` 早期版本带 `UNIQUE(fact_id)`，
 * 使"多候选一次确认"（N 条 claim 共享同一 `production.count.fact_id`）无法落库。
 *
 * 修复策略（幂等、只前向、不改写 014 迁移体）：
 *  - 删除**所有**只覆盖 `fact_id` 的 UNIQUE 约束（不假定约束名——历史库由旧 schema 建表，
 *    名称/自动命名都可能不同；按列而不是按名字匹配，避免漏删导致重复迁移后仍然写不进去）；
 *  - 再建 `fact_id` 普通索引（查询需要）；
 *  - 已修复的库：无约束可删，只补索引，重复执行安全。
 */
async function repairCandidateClaimFactUniqueness(db: SqlDatabase): Promise<void> {
  const constraints = await db.all<{ constraint_name: string; column_count: number }>(
    `SELECT c.conname AS constraint_name,
            (SELECT COUNT(*) FROM unnest(c.conkey) AS k(attnum))::int AS column_count
       FROM pg_constraint c
      WHERE c.conrelid = 'business_cycle_candidate_claim'::regclass
        AND c.contype = 'u'
        AND c.conkey IS NOT NULL
        AND (SELECT array_agg(a.attname ORDER BY a.attname) FROM unnest(c.conkey) AS k(attnum)
               JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum) = ARRAY['fact_id']::name[]`,
  )
  for (const constraint of constraints) {
    // 名称来自目录且已加引号，仅用于 DDL 标识符；不是用户输入
    await db.exec(`ALTER TABLE business_cycle_candidate_claim DROP CONSTRAINT "${constraint.constraint_name}"`)
  }
  await db.exec(
    'CREATE INDEX IF NOT EXISTS idx_business_cycle_candidate_claim_fact ON business_cycle_candidate_claim (fact_id)',
  )
}

async function createTableIfMissing(db: SqlDatabase, table: string): Promise<void> {
  const statements = schemaDdlFor([table])
  for (const statement of statements) {
    await db.exec(`${statement};`)
  }
}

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

// 迁移互斥锁 ID 由 PostgresDatabase.withMigrationLock 使用（会话级 advisory lock）

async function hasTable(db: SqlDatabase, table: string): Promise<boolean> {
  const row = await db.get<{ c: number }>(
    // schema-scoped（默认 search_path=public 时与旧行为一致）：隔离验证可用独立 schema，
    // 避免"public 有表"被误判为本 schema 的既有业务表（baseline 误识别）。
    'SELECT COUNT(*)::int AS c FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = ?',
    [table],
  )
  return Number(row?.c ?? 0) > 0
}

async function tableCount(db: SqlDatabase): Promise<number> {
  const row = await db.get<{ c: number }>(
    'SELECT COUNT(*)::int AS c FROM information_schema.tables WHERE table_schema = current_schema()',
  )
  return Number(row?.c ?? 0)
}

async function ensureRegistry(db: SqlDatabase): Promise<void> {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version       TEXT PRIMARY KEY,
      name          TEXT NOT NULL,
      checksum      TEXT NOT NULL DEFAULT '',
      applied_at_ms BIGINT NOT NULL,
      baseline      BOOLEAN NOT NULL DEFAULT FALSE
    )
  `)
}

async function appliedVersions(db: SqlDatabase): Promise<Set<string>> {
  const rows = await db.all<{ version: string }>('SELECT version FROM schema_migrations')
  return new Set(rows.map((r) => r.version))
}

/** 读取 schema 定义（用于 001_baseline 的幂等建表） */
function schemaSqlFor(): string {
  return readFileSync(resolve(import.meta.dirname, '../../../db/schema.postgres.sql'), 'utf8')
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

  const applyAll = async (exec: SqlDatabase) => {
    await ensureRegistry(exec)
    const done = await appliedVersions(exec)

    // 基线识别：已有业务表但无迁移记录 → 视为 001_baseline 已应用（数据保留）
    const hasBusiness = (await tableCount(exec)) > 1 // 除 schema_migrations 之外还有表
    if (!done.has('001_baseline')) {
      if (hasBusiness) {
        await exec.run(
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
        version: '021_admin_roles',
        name: 'P014 首期：独立管理角色（admin / auditor）与审计检索索引——默认拒绝，不隐含业务权限',
        up: async (d) => {
          await d.exec('ALTER TABLE business_role_grant DROP CONSTRAINT IF EXISTS business_role_grant_role')
          await d.exec(
            "ALTER TABLE business_role_grant ADD CONSTRAINT business_role_grant_role CHECK (role IN ('recorder','confirmer','approver','reader','admin','auditor'))",
          )
          await d.exec('CREATE INDEX IF NOT EXISTS idx_config_audit_actor ON config_audit (actor, at_ms DESC)')
          await d.exec('CREATE INDEX IF NOT EXISTS idx_config_audit_operation ON config_audit (operation, at_ms DESC)')
        },
      },
      {
        version: '024_derivation_task_generation',
        name: '派生任务版本号 + 统计桶回填进度（并发登记不误删；超出单次上限的修正可续跑）',
        up: async (d) => {
          await addColumnIfMissing(d, 'derivation_task', 'generation', 'BIGINT NOT NULL DEFAULT 0')
          await addColumnIfMissing(d, 'derivation_checkpoint', 'bucket_backlog_from_ms', 'BIGINT')
          // 桶重算按区间相交筛选阶段：缺 (equipment_id, exited_at_ms) 索引时会退化成大范围扫描（实测 100 万事件下单轮 100 秒）
          await d.exec('CREATE INDEX IF NOT EXISTS idx_process_phase_equipment_exit ON process_phase (equipment_id, exited_at_ms)')
        },
      },
      {
        version: '025_derivation_late_cursor',
        name: '迟到分页游标：区分"含首条"的登记下界与"严格其后"的续跑游标',
        up: async (d) => {
          await addColumnIfMissing(d, 'derivation_task', 'dirty_from_inclusive', 'BOOLEAN NOT NULL DEFAULT TRUE')
          // 统计桶需要"找未闭合阶段"：部分索引让该查询不再全表扫（100 万事件规模实测 290ms → 数毫秒）
          await d.exec('CREATE INDEX IF NOT EXISTS idx_process_phase_open ON process_phase (equipment_id, entered_at_ms) WHERE exited_at_ms IS NULL')
        },
      },
      {
        version: '023_derivation_pipeline',
        name: '增量派生管线：待派生任务 / 每设备检查点 / 15 分钟统计桶（数据库驱动，无外部中间件）',
        up: async (d) => {
          // DDL 与 schema 文件同源（P009/P010 同一策略），避免迁移里手写第二份定义
          for (const statement of schemaDdlFor(['derivation_task', 'derivation_checkpoint', 'stat_bucket', 'cycle_record', 'business_fact'])) {
            await d.exec(statement)
          }
          await d.exec('CREATE INDEX IF NOT EXISTS idx_derivation_task_due ON derivation_task (next_attempt_at_ms)')
          await d.exec('CREATE INDEX IF NOT EXISTS idx_stat_bucket_start ON stat_bucket (bucket_start_ms DESC)')
          await d.exec('CREATE INDEX IF NOT EXISTS idx_cycle_record_equipment_end ON cycle_record (equipment_id, ended_at_ms)')
          await d.exec('CREATE INDEX IF NOT EXISTS idx_business_fact_equipment_effective ON business_fact (equipment_id, effective_from_ms)')
        },
      },
      {
        version: '001_baseline',
        name: '基础 Schema（35 张表，幂等）',
        up: async (d) => {
          const sql = options.schemaSql ?? schemaSqlFor()
          await d.exec(sql)
        },
      },
      {
        version: '013_business_identity_and_metric_evaluation',
        name: 'P010 W5-A：主体/凭据/角色 + 指标评价与证据表 + config_audit scope 列（幂等）',
        up: async (d) => {
          for (const table of P010_W5A_IDENTITY_TABLES) {
            await createTableIfMissing(d, table)
          }
          // 既有库的 config_audit 由 003 创建（不含 scope 列）→ 前向补列；新库由 schema 直接带上
          await addColumnIfMissing(d, 'config_audit', 'scope_equipment_id', 'TEXT')
        },
      },
      {
        version: '020_platform_bootstrap',
        name: 'P012 W2-2：初始管理员一次性初始化标记（单行表；不含密码材料）——前向新增，不改 019',
        up: async (d) => {
          await createTableIfMissing(d, 'platform_bootstrap')
        },
      },
      {
        version: '019_platform_session',
        name: 'P012 W2-2：平台账号密码凭据（scrypt）+ 服务端会话（仅存 token 摘要）——前向新增，不改既有表',
        up: async (d) => {
          for (const table of ['business_password_credential', 'business_session']) {
            await createTableIfMissing(d, table)
          }
        },
      },
      {
        version: '018_integration_receipts',
        name: 'P011 W4：外部集成导入收据 + 对账运行摘要（幂等/重试/诊断；不建第二套事实账本）',
        up: async (d) => {
          for (const table of ['integration_ingest_receipt', 'integration_reconcile_run']) {
            await createTableIfMissing(d, table)
          }
        },
      },
      {
        version: '017_config_release_schedule',
        name: 'P011 W2-R01：未来发布计划的前向列（登记时刻/执行尝试/失败诊断/被替代关系）——仅补列',
        up: async (d) => {
          for (const [column, ddl] of [
            ['scheduled_at_ms', 'BIGINT'],
            ['apply_attempts', 'INTEGER NOT NULL DEFAULT 0'],
            ['apply_failure_code', 'TEXT'],
            ['apply_failure_at_ms', 'BIGINT'],
            ['apply_failure_detail', 'TEXT'],
            ['superseded_by_config_version_id', 'TEXT'],
          ] as const) {
            await addColumnIfMissing(d, 'config_version', column, ddl)
          }
        },
      },
      {
        version: '016_config_release_authority',
        name: 'P011 W2：配置受控发布（审批/生效区间/摘要/作用域）——前向补列 + 作用域表 + 历史可验证回填',
        up: async (d) => {
          for (const table of ['config_version_scope']) {
            await createTableIfMissing(d, table)
          }
          const big = 'BIGINT'
          const verified = 'BOOLEAN'
          for (const [column, ddl] of [
            ['submitted_by', 'TEXT'],
            ['approved_by', 'TEXT'],
            ['approved_at_ms', big],
            ['approved_digest', 'TEXT'],
            ['content_digest', 'TEXT'],
            ['effective_from_ms', big],
            ['effective_to_ms', big],
            ['data_source_mode', 'TEXT'],
            ['field_verified', verified],
            ['activated_by', 'TEXT'],
            ['origin', "TEXT NOT NULL DEFAULT 'submit'"],
            ['source_config_version_id', 'TEXT'],
            ['process_profile_json', 'TEXT'],
          ] as const) {
            await addColumnIfMissing(d, 'config_version', column, ddl)
          }
          await ensureConfigVersionStatusDomain(d)
          await backfillConfigReleaseEvidence(d)
        },
      },
      {
        version: '015_business_candidate_claim_multi_candidate',
        name: 'P010 W5-B6 修复：claim 支持多候选共享单一产量事实（去 UNIQUE(fact_id)，保留候选身份唯一 + fact_id 普通索引）',
        up: async (d) => {
          await repairCandidateClaimFactUniqueness(d)
        },
      },
      {
        version: '014_business_count_mapping_and_candidate_claim',
        name: 'P010 W5-B6：计数映射（版本不可变/审批证据）+ 候选身份 claim 唯一约束（幂等，仅前向新增）',
        up: async (d) => {
          for (const table of P010_W5B6_TABLES) {
            await createTableIfMissing(d, table)
          }
        },
      },
      {
        version: '012_business_fact_ledger',
        name: 'P010 W5-A：业务事实账本 + 被取代元数据 + 冲突/批准策略表（幂等）',
        up: async (d) => {
          for (const table of P010_W5A_LEDGER_TABLES) {
            await createTableIfMissing(d, table)
          }
        },
      },
      {
        version: '011_process_shadow_event_ids',
        name: 'P009 F12：影子任务持久化事实集合身份（event_ids_json）',
        up: async (d) => {
          await addColumnIfMissing(d, 'process_shadow_job', 'event_ids_json', "TEXT DEFAULT '[]'")
        },
      },
      {
        version: '010_process_shadow_job_bigint_times',
        name: 'P009 前向修复：process_shadow_job 时间列 INTEGER → BIGINT（避免 epoch ms 溢出）',
        up: async (d) => {
          for (const column of ['from_ms', 'to_ms']) {
            await d.exec(`ALTER TABLE process_shadow_job ALTER COLUMN ${column} TYPE BIGINT`)
          }
        },
      },
      {
        version: '009_process_replay_request_and_shadow_queue',
        name: 'P009 F05/F06：Replay 请求签名列 + 影子任务持久化队列',
        up: async (d) => {
          // 前向修复：早期 007 因表名正则漏掉含数字的表（process_replay_manifest_v2），
          // 这里补齐全部 P009 表（幂等），再补列与队列表；不删除/不改写任何历史数据。
          for (const table of P009_TABLES) {
            await createTableIfMissing(d, table)
          }
          await addColumnIfMissing(d, 'process_replay_manifest_v2', 'request_digest', 'TEXT')
          for (const statement of schemaDdlFor(['process_shadow_job'])) {
            await d.exec(`${statement};`)
          }
        },
      },
      {
        version: '008_process_derived_revision',
        name: 'P009 F03：派生结果追加式修订表（前向回填既有行，不改写历史）',
        up: async (d) => {
          for (const statement of schemaDdlFor(['process_derived_revision'])) {
            await d.exec(`${statement};`)
          }
          const existing = await d.get<{ c: number }>('SELECT COUNT(*) AS c FROM process_derived_revision')
          if (Number(existing?.c ?? 0) === 0) {
            // 前向回填：旧行以 revision=1 归档，保留原始 payload 与摘要
            await d.run(
              `INSERT INTO process_derived_revision (derived_key, revision, run_id, equipment_id, profile_version_id, policy_digest,
                 engine_version, kind, definition_id, start_at_ms, end_at_ms, lifecycle_status, evaluation_status, count_candidate,
                 payload_json, content_digest, recorded_at_ms)
               SELECT 'legacy|' || instance_id, 1, run_id, equipment_id, profile_version_id, 'legacy',
                      'legacy', kind, definition_id, start_at_ms, end_at_ms, lifecycle_status, evaluation_status, count_candidate,
                      payload_json, result_digest, recorded_at_ms
                 FROM process_derived`,
            )
          }
        },
      },
      {
        version: '007_process_kernel_persistence',
        name: 'P009：版本化工艺快照/运行/检查点/派生/权威/Replay v2/对照（幂等建表）',
        up: async (d) => {
          for (const table of P009_TABLES) {
            await createTableIfMissing(d, table)
          }
        },
      },
      {
        version: '006_replay_input_snapshot',
        name: 'P005.3 R15：输入快照建立标记（幂等补列）',
        up: async (d) => {
          await addColumnIfMissing(d, 'replay_manifest', 'input_snapshot_at_ms', 'BIGINT')
        },
      },
      {
        version: '005_replay_compare_params',
        name: 'P005.3 R12：Replay Compare 参数持久化（幂等补列）',
        up: async (d) => {
          await addColumnIfMissing(d, 'replay_manifest', 'compare_baseline_rule', 'TEXT')
          await addColumnIfMissing(d, 'replay_manifest', 'compare_candidate_rule', 'TEXT')
        },
      },
      {
        version: '004_replay_verification',
        name: 'P005.3 修复：Replay 验证结果与输入漂移标记（幂等补列）',
        up: async (d) => {
          await addColumnIfMissing(d, 'replay_manifest', 'verification_status', "TEXT NOT NULL DEFAULT 'not-applicable'")
          await addColumnIfMissing(d, 'replay_manifest', 'drift_of', 'TEXT')
        },
      },
      {
        version: '003_replay_audit',
        name: 'P005.3：Replay Manifest 与配置审计表（幂等）',
        up: async (d) => {
          await d.exec(replayAuditDdl())
        },
      },
    ]

    for (const migration of migrations.sort((a, b) => a.version.localeCompare(b.version))) {
      if (done.has(migration.version)) {
        if (!baselineDetected) skipped.push(`${migration.version} (已应用)`)
        continue
      }
      await exec.transaction(async (tx) => {
        try {
          await migration.up(tx)
        } catch (err) {
          inc(METRIC.dbTxFailed, 1)
          log().error('migration.failed', `迁移 ${migration.version} 失败`, {
            component: 'migration',
            errorCode: 'DB_MIGRATION_FAILED',
            version: migration.version,
            err,
          })
          throw err
        }
        await tx.run(
          `INSERT INTO schema_migrations (version, name, checksum, applied_at_ms, baseline)
           VALUES (?,?,?,?,?) ON CONFLICT(version) DO NOTHING`,
          [migration.version, migration.name, '', Date.now(), false],
        )
      })
      applied.push(migration.version)
    }
  }

  /**
   * F03：锁与被保护的操作必须在**同一连接/事务边界**内。
   * - PG：由 PostgresDatabase.withMigrationLock 检出单连接并持有会话级 advisory lock，
   *   迁移的账本读取、DDL 与账本写入全部走该连接（每个迁移在该连接上独立事务）；
   *   因此 `max=1` 的连接池也不会自等待。
   */
  const lockable = db as unknown as {
    withMigrationLock?: <T>(fn: (tx: SqlDatabase) => Promise<T>) => Promise<T>
  }
  if (typeof lockable.withMigrationLock !== 'function') {
    throw new Error('PostgreSQL 迁移需要 withMigrationLock 支持，当前执行器缺少该能力')
  }
  await lockable.withMigrationLock(async (exec) => {
    await applyAll(exec)
  })

  if (applied.length > 0) {
    log().info('migration.applied', '迁移已应用', {
      component: 'migration',
      event: 'migration.applied',
      applied,
      baselineDetected,
    })
  }
  return { applied, skipped, baselineDetected }
}

/**
 * P005.3 表结构（PostgreSQL）：
 *  - replay_manifest：每次 Replay 的输入快照、版本、状态与报告（不可变输入引用）
 *  - config_audit：配置/规则关键操作的审计记录（与业务事实分离，但持久化）
 */
function replayAuditDdl(): string {
  const big = 'BIGINT'
  const text = 'JSONB'
  const defaultJson = "'{}'::jsonb"
  const defaultArray = "'[]'::jsonb"

  return `
    CREATE TABLE IF NOT EXISTS replay_manifest (
      replay_id          TEXT PRIMARY KEY,
      created_at_ms      ${big} NOT NULL,
      source             TEXT NOT NULL,
      replay_mode        TEXT NOT NULL CHECK (replay_mode IN ('verify', 'compare')),
      equipment_ids      ${text} NOT NULL DEFAULT ${defaultArray},
      range_from_ms      ${big} NOT NULL,
      range_to_ms        ${big} NOT NULL,
      event_count        INTEGER NOT NULL DEFAULT 0,
      event_digest       TEXT NOT NULL DEFAULT '',
      config_version_id  TEXT,
      config_snapshot    ${text} NOT NULL DEFAULT ${defaultJson},
      rule_versions      ${text} NOT NULL DEFAULT ${defaultArray},
      calculator_version TEXT NOT NULL,
      ordering_version   TEXT NOT NULL,
      evaluation_at_ms   ${big} NOT NULL,
      status             TEXT NOT NULL CHECK (status IN ('created', 'running', 'completed', 'failed', 'cancelled')),
      started_at_ms      ${big},
      finished_at_ms     ${big},
      duration_ms        ${big},
      error_code         TEXT,
      error_message      TEXT,
      report             ${text} NOT NULL DEFAULT ${defaultJson},
      report_digest      TEXT,
      actor              TEXT NOT NULL DEFAULT 'system'
    );

    CREATE INDEX IF NOT EXISTS idx_replay_manifest_created
      ON replay_manifest (created_at_ms DESC);
    CREATE INDEX IF NOT EXISTS idx_replay_manifest_status
      ON replay_manifest (status, created_at_ms DESC);

    CREATE TABLE IF NOT EXISTS config_audit (
      audit_id        TEXT PRIMARY KEY,
      at_ms           ${big} NOT NULL,
      operation       TEXT NOT NULL,
      target_kind     TEXT NOT NULL,
      target_id       TEXT NOT NULL,
      from_version    TEXT,
      to_version      TEXT,
      actor           TEXT NOT NULL,
      result          TEXT NOT NULL CHECK (result IN ('success', 'failure')),
      error_code      TEXT,
      detail          ${text} NOT NULL DEFAULT ${defaultJson},
      request_id      TEXT,
      trace_id        TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_config_audit_target
      ON config_audit (target_kind, target_id, at_ms DESC);
    CREATE INDEX IF NOT EXISTS idx_config_audit_time
      ON config_audit (at_ms DESC);
  `
}

/** 幂等补列（`ADD COLUMN IF NOT EXISTS` 是 PostgreSQL 原生语法） */
async function addColumnIfMissing(db: SqlDatabase, table: string, column: string, ddl: string): Promise<void> {
  await db.exec(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${column} ${ddl}`)
}

/**
 * P011 W2（016）：`config_version` 需要新增状态 `approved`。
 * PostgreSQL 直接替换 CHECK 约束（行数据不动）。
 */
async function ensureConfigVersionStatusDomain(db: SqlDatabase): Promise<void> {
  const exists = await db.get<{ c: number }>(
    `SELECT COUNT(*)::int AS c FROM information_schema.table_constraints
      WHERE table_name = 'config_version' AND constraint_name = 'config_version_status_check'`,
  )
  if (Number(exists?.c ?? 0) > 0) {
    await db.exec('ALTER TABLE config_version DROP CONSTRAINT config_version_status_check')
  }
  await db.exec(
    "ALTER TABLE config_version ADD CONSTRAINT config_version_status_check CHECK (status IN ('draft','approved','active','archived','rejected'))",
  )
}

/**
 * P011 W2（016）：历史行的**可验证**前向迁移。
 *
 * 规则（不伪造）：
 *  - `origin='legacy'` 标记迁移前写入的行；
 *  - `content_digest` 由当时入库的 payload 现算（内容摘要本来就应由内容决定，属于可验证补全）；
 *  - `approved_by/approved_at_ms/approved_digest` **保持 NULL**（历史行没有审批证据，绝不自动批准）；
 *  - `effective_from_ms` 仅对**曾经真实生效**的行（active/archived 且有 activated_at_ms）用该时间回填，
 *    不臆造未发生过的区间；
 *  - 作用域（`config_version_scope`）由 payload 中的设备列表回填。
 */
async function backfillConfigReleaseEvidence(db: SqlDatabase): Promise<void> {
  const { createHash } = await import('node:crypto')
  const rows = await db.all<Record<string, unknown>>(
    'SELECT config_version_id, payload, status, activated_at_ms, content_digest, origin FROM config_version',
  )
  for (const row of rows) {
    const id = String(row.config_version_id)
    let payload: unknown = null
    try {
      payload = JSON.parse(String(row.payload))
    } catch {
      payload = null
    }
    const canonical = await import('../../../../src/models/process/canonical')
    const digest = payload === null ? null : createHash('sha256').update(canonical.canonicalStringify(payload)).digest('hex')
    const effectiveFrom =
      row.status === 'active' || row.status === 'archived'
        ? (row.activated_at_ms == null ? null : Number(row.activated_at_ms))
        : null
    await db.run(
      `UPDATE config_version SET
         origin = COALESCE(NULLIF(origin, 'submit'), 'legacy'),
         content_digest = COALESCE(content_digest, ?),
         effective_from_ms = COALESCE(effective_from_ms, ?)
       WHERE config_version_id = ?`,
      [digest, effectiveFrom, id],
    )
    const equipmentIds = Array.isArray((payload as { equipment?: { equipmentId?: string }[] } | null)?.equipment)
      ? ((payload as { equipment: { equipmentId?: string }[] }).equipment
          .map((entry) => entry.equipmentId)
          .filter((value): value is string => typeof value === 'string'))
      : []
    for (const equipmentId of equipmentIds) {
      await db.run(
        'INSERT INTO config_version_scope (config_version_id, equipment_id) VALUES (?,?) ON CONFLICT DO NOTHING',
        [id, equipmentId],
      )
    }
  }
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
    baseline: r.baseline === true,
  }))
}
