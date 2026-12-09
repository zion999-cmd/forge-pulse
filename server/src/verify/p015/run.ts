/**
 * P015 验证：PostgreSQL 迁移层（无 SQLite）
 *
 * M1 全新空库：完整迁移链一次跑通，表数量与 schema 文件一致
 * M2 重复迁移：再次 runMigrations 不应用任何版本（幂等），表数量与关键约束不变
 * M3 历史库 015 升级：模拟旧 014 结构（UNIQUE(fact_id)）→ 迁移后约束被删除、普通索引存在、
 *    多条候选 claim 可共享同一 production.count fact_id
 * M4 013/014 → 016 链：旧行（无 approved 证据）升级后 status 域允许 approved、历史行审批证据保持 NULL
 * M5 既有验收库克隆：迁移为 no-op，业务数据指纹不变
 * C1 清理：所有本次创建的库都删除；源库未被修改
 *
 * 纪律：只在自己的隔离库里做破坏性操作；源库只读（pg_dump 克隆）。
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { openDatabase, type SqlDatabase } from '../../db/database'
import { Repository } from '../../db/repository'
import { runMigrations } from '../../db/migrations'
import { silenceVerifyLogs } from '../support/quiet'

silenceVerifyLogs()

const ROOT = resolve(import.meta.dirname, '../../../..')
const NONCE = Math.random().toString(36).slice(2, 8)
const SOURCE_DB = 'forgepulse_p012_chain_4'
const created: string[] = []
let failures = 0
let checks = 0

function ok(id: string, title: string, pass: boolean, detail: string) {
  checks += 1
  if (!pass) failures += 1
  console.log(`${pass ? 'PASS' : 'FAIL'} ${id} ${title} — ${detail}`)
}

// 本机没有 psql 客户端时用容器内的（同一实例，端口 5433 映射到容器 5432）
const PG_CONTAINER = process.env.FORGEPULSE_PG_CONTAINER ?? 'postgres'
// 连接参数可配置（不把本机环境写死为产品约束）
const PG_HOST = process.env.FORGEPULSE_PG_HOST ?? '127.0.0.1'
const PG_PORT = process.env.FORGEPULSE_PG_PORT ?? '5433'
const PG_USER = process.env.FORGEPULSE_PG_USER ?? 'postgres'

function psql(sql: string, db = 'postgres'): string {
  return execFileSync(
    'docker',
    ['exec', '-e', `PGPASSWORD=${process.env.PGPASSWORD ?? 'postgres'}`, PG_CONTAINER,
     'psql', '-U', PG_USER, '-d', db, '-t', '-A', '-v', 'ON_ERROR_STOP=1', '-c', sql],
    { encoding: 'utf8' },
  ).trim()
}

function dsn(db: string): string {
  return `postgres://${PG_USER}:${process.env.PGPASSWORD ?? 'postgres'}@${PG_HOST}:${PG_PORT}/${db}`
}

function newDb(label: string): string {
  const name = `forgepulse_p015_${label}_${NONCE}`
  psql(`CREATE DATABASE ${name}`)
  created.push(name)
  return name
}

function schemaTables(): Set<string> {
  const sql = readFileSync(resolve(ROOT, 'server/db/schema.postgres.sql'), 'utf8')
  return new Set([...sql.matchAll(/CREATE TABLE IF NOT EXISTS\s+([a-z0-9_]+)/gi)].map((m) => m[1]))
}

async function tableCount(db: SqlDatabase): Promise<number> {
  const row = await db.get<{ c: number }>(
    'SELECT COUNT(*)::int AS c FROM information_schema.tables WHERE table_schema = current_schema()',
  )
  return Number(row?.c ?? 0)
}

async function fingerprint(dbName: string): Promise<string> {
  const sql = `select
      (select count(*) from business_fact)::text || '|' ||
      (select count(*) from business_fact where kind = 'production.count')::text || '|' ||
      (select count(*) from metric_evaluation)::text || '|' ||
      (select count(*) from config_version)::text || '|' ||
      (select count(*) from config_audit)::text || '|' ||
      (select coalesce(md5(string_agg(content_digest, ',' order by config_version_id)), 'none') from config_version)`
  return createHash('sha256').update(psql(sql, dbName)).digest('hex').slice(0, 16) + `:${psql(sql, dbName)}`
}

async function main() {
  const sourceBefore = await fingerprint(SOURCE_DB)

  // ---------- M1 全新空库：完整迁移链 ----------
  const fresh = newDb('fresh')
  // migrate:false —— 迁移由本验证显式调用，才能证明"第一次 runMigrations 就建全表"
  const freshDb = await openDatabase(dsn(fresh), { migrate: false })
  const first = await runMigrations(freshDb)
  const expectedTables = schemaTables()
  const actualTables = new Set(
    // 与 tableCount 同口径（information_schema 含 schema 里的兼容视图 v_signal_event / v_cycle_record）
    psql("select table_name from information_schema.tables where table_schema = current_schema()", fresh)
      .split('\n')
      .filter(Boolean),
  )
  const missing = [...expectedTables].filter((t) => !actualTables.has(t))
  const extra = [...actualTables].filter((t) => !expectedTables.has(t))
  ok(
    'M1',
    '全新空库执行完整迁移链：schema 表全部建立',
    first.baselineDetected === false &&
      first.applied.length >= 10 &&
      missing.length === 0 &&
      extra.every((t) => t === 'schema_migrations' || t === 'v_signal_event' || t === 'v_cycle_record'),
    `applied=${first.applied.length}（001_baseline…${first.applied[first.applied.length - 1]}）tables=${actualTables.size} 缺失=${missing.join(',') || 'none'} 额外=${extra.join(',') || 'none'}`,
  )

  // ---------- M2 重复迁移：幂等 ----------
  const firstCount = actualTables.size
  const second = await runMigrations(freshDb)
  const afterSecond = await tableCount(freshDb)
  ok(
    'M2',
    '重复执行迁移不重复应用、表数量不变',
    second.applied.length === 0 && second.skipped.length >= first.applied.length && afterSecond === firstCount,
    `applied=${second.applied.length} skipped=${second.skipped.length} tables=${afterSecond}（首次=${firstCount}）`,
  )

  // 关键约束：claim 只有候选身份唯一（无 fact_id 唯一）
  const claimConstraints = psql(
    `select coalesce(string_agg(conname || ':' || pg_get_constraintdef(oid), '; '), '') from pg_constraint where conrelid='business_cycle_candidate_claim'::regclass and contype='u'`,
    fresh,
  )
  ok(
    'M2b',
    'claim 唯一约束只在候选身份上',
    /business_cycle_candidate_claim_identity/.test(claimConstraints) && !/fact_id/.test(claimConstraints),
    claimConstraints || '(none)',
  )

  // 015 的 fact_id 普通索引必须存在（迁移后删约束、留索引）
  const factIndex = psql(
    `select coalesce(string_agg(indexname, ','), '') from pg_indexes where tablename='business_cycle_candidate_claim' and indexname='idx_business_cycle_candidate_claim_fact'`,
    fresh,
  )
  ok('M2c', '015 后 fact_id 普通索引存在', factIndex === 'idx_business_cycle_candidate_claim_fact', factIndex || '(missing)')

  // ---------- M3 历史库（旧 014 结构）升级 ----------
  const legacy = newDb('legacy')
  const legacyDb = await openDatabase(dsn(legacy), { migrate: false })
  // 先建全量结构（模拟历史库：早期版本建表，随后停在某些历史版本上）
  const pre = await runMigrations(legacyDb)
  // 构造**真实**旧 014 结构：候选身份唯一（identity）保留，另加 UNIQUE(fact_id)（这正是 014 的问题），
  // 然后删除 015 记录 → 迁移必须"只删 fact_id 唯一、保留候选身份唯一"。
  psql('ALTER TABLE business_cycle_candidate_claim ADD CONSTRAINT business_cycle_candidate_claim_fact UNIQUE (fact_id)', legacy)
  psql("DELETE FROM schema_migrations WHERE version = '015_business_candidate_claim_multi_candidate'", legacy)
  const upgrade = await runMigrations(legacyDb)
  const legacyConstraints = psql(
    `select coalesce(string_agg(conname, ','), '') from pg_constraint where conrelid='business_cycle_candidate_claim'::regclass and contype='u'`,
    legacy,
  )
  // claim.fact_id 没有外键约束（多候选共享同一 fact_id 是设计语义），无需先造事实行
  let sharedFactInsert = true
  try {
    for (const candidate of ['cand-a', 'cand-b']) {
      psql(
        `INSERT INTO business_cycle_candidate_claim (equipment_id, candidate_instance_id, fact_id, derived_key, derived_revision, content_digest, claimed_at_ms)
         VALUES ('press01','${candidate}','p015-fact-1','dk',1,'d',1)`,
        legacy,
      )
    }
  } catch (error) {
    sharedFactInsert = false
    console.log(String(error).slice(0, 200))
  }
  ok(
    'M3',
    '旧 014 结构升级后：UNIQUE(fact_id) 被删除，多候选可共享同一产量事实',
    upgrade.applied.includes('015_business_candidate_claim_multi_candidate') &&
      !/business_cycle_candidate_claim_fact\b(?!_)/.test(legacyConstraints.replace(/_fact_idx/g, '')) &&
      !legacyConstraints.split(',').some((n) => /candidate_claim_fact$/.test(n.trim())) &&
      sharedFactInsert,
    `applied015=${upgrade.applied.includes('015_business_candidate_claim_multi_candidate')} constraints=${legacyConstraints || '(none)'} 同 fact_id 两行=${sharedFactInsert}`,
  )
  // 重复 (equipment_id, candidate_instance_id) 必须被数据库拒绝（015 不得丢掉候选身份唯一约束）
  let duplicateRejected = false
  try {
    psql(
      `INSERT INTO business_cycle_candidate_claim (equipment_id, candidate_instance_id, fact_id, derived_key, derived_revision, content_digest, claimed_at_ms)
       VALUES ('press01','cand-a','p015-fact-2','dk',1,'d',1)`,
      legacy,
    )
  } catch (error) {
    duplicateRejected = /business_cycle_candidate_claim_identity|duplicate key/i.test(String(error))
  }
  ok(
    'M3c',
    '升级后重复候选身份被拒绝，候选身份唯一约束仍在',
    duplicateRejected && /business_cycle_candidate_claim_identity/.test(legacyConstraints),
    `重复插入被拒绝=${duplicateRejected} 约束=${legacyConstraints || '(none)'}`,
  )
  ok('M3b', '历史库首轮迁移无基线误判', pre.baselineDetected === false, `baseline=${pre.baselineDetected} applied=${pre.applied.length}`)

  // ---------- M4 016 状态域与历史证据 ----------
  psql(
    `INSERT INTO config_version (config_version_id, kind, version, status, payload, issues, created_at_ms, activated_at_ms, note)
     VALUES ('p015-legacy-cv','plant','legacy-1','archived','{"equipment":[{"equipmentId":"press01"}]}','[]',1,1,'legacy row')
     ON CONFLICT DO NOTHING`,
    legacy,
  )
  psql("DELETE FROM schema_migrations WHERE version IN ('016_config_release_authority','017_config_release_schedule','015_business_candidate_claim_multi_candidate')", legacy)
  const replay = await runMigrations(legacyDb)
  const row = psql(
    `select status || '|' || coalesce(approved_by,'NULL') || '|' || coalesce(approved_at_ms::text,'NULL') || '|' || coalesce(origin,'NULL') || '|' || coalesce(content_digest,'NULL') from config_version where config_version_id='p015-legacy-cv'`,
    legacy,
  )
  let approvedAllowed = true
  try {
    psql("UPDATE config_version SET status='approved' WHERE config_version_id='p015-legacy-cv'", legacy)
  } catch {
    approvedAllowed = false
  }
  const [status, approvedBy, approvedAt, origin, digest] = row.split('|')
  ok(
    'M4',
    '016 历史行升级：status 域含 approved，历史审批证据保持 NULL（不伪造批准）',
    replay.applied.includes('016_config_release_authority') &&
      approvedBy === 'NULL' && approvedAt === 'NULL' && origin === 'legacy' && digest !== 'NULL' && approvedAllowed,
    `row=${row} approvedAllowed=${approvedAllowed} statusBefore=${status}`,
  )

  // ---------- M6 批量写入：真实 Repository 接口的事务回滚 / 幂等 / 批内同键 ----------
  const batchDb = await openDatabase(dsn(legacy), { migrate: false })
  const seedEquipment = async (db: SqlDatabase) =>
    db.run(
      `INSERT INTO equipment (equipment_id, kind, code, name, line, rule_version, modbus_host, modbus_port,
         modbus_unit_id, poll_interval_ms, created_at_ms, updated_at_ms)
       VALUES ('press01','press','P015','P015 设备','L1','v1','127.0.0.1',502,1,1000,1,1)
       ON CONFLICT DO NOTHING`,
    )
  await seedEquipment(batchDb)
  const gaps = Array.from({ length: 1200 }, (_, i) => ({
    id: `p015-batch-${i}`,
    equipmentId: 'press01',
    fromAt: i,
    toAt: i + 1,
    reason: 'comm-loss' as const,
    quality: 'uncertain' as const,
    note: '',
  }))
  const countGaps = async () =>
    Number(
      (await batchDb.get<{ c: number }>("SELECT COUNT(*)::int AS c FROM data_gap WHERE gap_id LIKE 'p015-batch-%'"))?.c ??
        0,
    )
  let rollbackError = false
  try {
    await batchDb.transaction(async (tx) => {
      await new Repository(tx).replaceGaps('press01', gaps) // 真实批量接口：DELETE + 1200 行分批插入
      throw new Error('INJECTED_BATCH_FAILURE_AFTER_BATCHES')
    })
  } catch (error) {
    rollbackError = /INJECTED_BATCH_FAILURE_AFTER_BATCHES/.test(String((error as Error).message))
  }
  const afterRollback = await countGaps()
  // 幂等重放 + 批内同键（同一批里重复 gap_id 不得触发 ON CONFLICT 二次影响错误）
  await batchDb.transaction(async (tx) => new Repository(tx).replaceGaps('press01', gaps))
  const afterReplay = await countGaps()
  // 批内重复主键：逐行写入会因主键冲突报错；批量化后必须显式拒绝（不能静默收敛改变结果）
  let batchDuplicateError = ''
  try {
    await batchDb.transaction(async (tx) =>
      new Repository(tx).replaceGaps('press01', [...gaps, ...gaps.slice(0, 50).map((g) => ({ ...g, toAt: g.toAt + 100 }))]),
    )
  } catch (error) {
    batchDuplicateError = String((error as Error).message)
  }
  const afterDuplicate = await countGaps()
  ok(
    'M6',
    '真实批量接口：事务内失败整体回滚 / 重复调用幂等 / 批内重复键显式拒绝',
    rollbackError &&
      afterRollback === 0 &&
      afterReplay === 1200 &&
      afterDuplicate === 1200 &&
      /BATCH_DUPLICATE_KEY/.test(batchDuplicateError),
    `注入错误=${rollbackError} 回滚后残留=${afterRollback} 幂等重放后=${afterReplay}（期望 1200） → ` +
      `批内重复键被拒绝=${/BATCH_DUPLICATE_KEY/.test(batchDuplicateError)} 拒绝后行数=${afterDuplicate}（期望 1200，未被部分覆盖）`,
  )

  // ---------- M7 两个隔离库：相同设备标识经真实批量接口写入互不影响 ----------
  const isoA = newDb('isoa')
  const isoB = newDb('isob')
  const dbA = await openDatabase(dsn(isoA), { migrate: false })
  const dbB = await openDatabase(dsn(isoB), { migrate: false })
  await runMigrations(dbA)
  await runMigrations(dbB)
  await seedEquipment(dbA)
  await seedEquipment(dbB)
  const oneGap = (id: string) => [
    { id, equipmentId: 'press01', fromAt: 1, toAt: 2, reason: 'comm-loss' as const, quality: 'uncertain' as const, note: '' },
  ]
  await dbA.transaction(async (tx) => new Repository(tx).replaceGaps('press01', oneGap('iso-a-1')))
  await dbB.transaction(async (tx) => new Repository(tx).replaceGaps('press01', oneGap('iso-b-1')))
  const countA = await dbA.get<{ c: number }>('SELECT COUNT(*)::int AS c FROM data_gap')
  const countB = await dbB.get<{ c: number }>('SELECT COUNT(*)::int AS c FROM data_gap')
  const crossA = await dbA.get<{ c: number }>("SELECT COUNT(*)::int AS c FROM data_gap WHERE gap_id = 'iso-b-1'")
  ok(
    'M7',
    '两个隔离库中相同 equipment_id 经批量接口写入互不可见',
    Number(countA?.c) === 1 && Number(countB?.c) === 1 && Number(crossA?.c) === 0,
    `A=${String(countA?.c)} 行，B=${String(countB?.c)} 行，A 中看到 B 的行=${String(crossA?.c)}`,
  )
  await batchDb.close()
  await dbA.close()
  await dbB.close()

  // ---------- M8 business_fact 21 列列序 + 8 个业务索引（名称/唯一性/列序） ----------
  const FACT_COLUMNS = [
    'root_fact_id', 'revision', 'fact_id', 'kind', 'equipment_id', 'effective_from_ms', 'effective_to_ms',
    'payload_json', 'source', 'source_ref', 'recorded_at_ms', 'recorded_by', 'confirmed_at_ms', 'confirmed_by',
    'status', 'replaces_fact_id', 'reason', 'evidence_refs', 'idempotency_key', 'content_digest', 'applied_at_ms',
  ]
  const structDb = await openDatabase(dsn(fresh), { migrate: false })
  const actualCols = (
    await structDb.all<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'business_fact' ORDER BY ordinal_position`,
    )
  ).map((r) => r.column_name)
  ok(
    'M8',
    'business_fact 21 列列名与列序与冻结设计一致',
    actualCols.join(',') === FACT_COLUMNS.join(','),
    `实际 ${actualCols.length} 列：${actualCols.join(',') === FACT_COLUMNS.join(',') ? '逐列同序同名' : actualCols.join(',')}`,
  )

  const requiredIndexes: { table: string; name: string; unique: boolean; columns: string[] }[] = [
    { table: 'business_fact', name: 'idx_business_fact_id', unique: true, columns: ['fact_id'] },
    { table: 'business_fact', name: 'idx_business_fact_idem', unique: true, columns: ['idempotency_key'] },
    { table: 'business_fact', name: 'idx_business_fact_replace', unique: true, columns: ['replaces_fact_id'] },
    { table: 'business_fact', name: 'idx_business_fact_scope_time', unique: false, columns: ['equipment_id', 'kind', 'effective_from_ms', 'effective_to_ms'] },
    { table: 'business_credential', name: 'idx_business_credential_digest', unique: true, columns: ['token_digest'] },
    { table: 'metric_evaluation', name: 'idx_metric_evaluation_id', unique: true, columns: ['evaluation_id'] },
    { table: 'metric_evaluation', name: 'idx_metric_evaluation_identity', unique: true, columns: ['evaluation_key', 'identity_digest'] },
    { table: 'metric_evaluation_evidence', name: 'idx_metric_evaluation_evidence_fact', unique: false, columns: ['fact_id', 'fact_revision'] },
  ]
  const indexProblems: string[] = []
  for (const want of requiredIndexes) {
    const found = await structDb.get<{ indexdef: string }>(
      'SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND tablename = ? AND indexname = ?',
      [want.table, want.name],
    )
    if (!found) {
      indexProblems.push(`${want.name} 缺失`)
      continue
    }
    const def = String(found.indexdef)
    const unique = /UNIQUE/i.test(def)
    const columns = (def.match(/\(([^)]*)\)/)?.[1] ?? '')
      .split(',')
      .map((c) => c.trim().replace(/"/g, ''))
      .filter(Boolean)
    if (unique !== want.unique) indexProblems.push(`${want.name} unique=${unique}≠${want.unique}`)
    if (columns.join(',') !== want.columns.join(',')) indexProblems.push(`${want.name} 列 ${columns.join(',')}≠${want.columns.join(',')}`)
  }
  await structDb.close()
  ok(
    'M9',
    '8 个业务索引的名称/唯一性/列序与冻结设计一致',
    indexProblems.length === 0,
    indexProblems.length === 0 ? `${requiredIndexes.length} 个索引全部匹配` : indexProblems.join('；'),
  )

  // ---------- M5 既有验收库克隆：迁移 no-op，指纹不变 ----------
  const clone = newDb('clone')
  const dump = execFileSync('docker', ['exec', '-e', `PGPASSWORD=${process.env.PGPASSWORD ?? 'postgres'}`, PG_CONTAINER,
    'pg_dump', '-U', PG_USER, '-Fc', SOURCE_DB])
  execFileSync('docker', ['exec', '-i', '-e', `PGPASSWORD=${process.env.PGPASSWORD ?? 'postgres'}`, PG_CONTAINER,
    'pg_restore', '-U', PG_USER, '-d', clone, '--no-owner'], { input: dump })
  const cloneBefore = await fingerprint(clone)
  const cloneDb = await openDatabase(dsn(clone), { migrate: false })
  const cloneRun = await runMigrations(cloneDb)
  const cloneAfter = await fingerprint(clone)
  // 克隆库可能是**较旧**的版本：允许本次新增迁移（021 及以后）被应用，但业务数据指纹必须不变。
  const onlyAdditive = cloneRun.applied.every((v) => Number(v.slice(0, 3)) >= 21)
  ok(
    'M5',
    '既有验收库克隆：仅应用新增迁移，业务指纹不变',
    onlyAdditive && cloneBefore === cloneAfter,
    `applied=${cloneRun.applied.length} 指纹 ${cloneBefore === cloneAfter ? '一致' : '不一致'}（${cloneBefore.split(':')[1].replace(/\|/g, '/')}）`,
  )

  await freshDb.close()
  await legacyDb.close()
  await cloneDb.close()

  // ---------- C1 清理 + 源库保护 ----------
  for (const name of created) {
    psql(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)
  }
  const leftover = psql(`select coalesce(string_agg(datname, ','), '') from pg_database where datname like 'forgepulse_p015_%'`)
  const sourceAfter = await fingerprint(SOURCE_DB)
  ok('C1', '隔离库已清理，源验收库指纹未变', leftover === '' && sourceBefore === sourceAfter, `leftover=${leftover || 'none'} 源库=${sourceBefore === sourceAfter ? '不变' : '变化'}`)

  console.log(`\n=== ${checks - failures}/${checks} PASS ===`)
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((error) => {
  console.error('verify 失败：', error)
  try {
    for (const name of created) psql(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)
  } catch {}
  process.exit(1)
})
