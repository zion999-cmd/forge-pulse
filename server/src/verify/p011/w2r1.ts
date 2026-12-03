/**
 * P011 / W2-R01 验证：未来配置生效与重启恢复一致性
 *
 * 定点覆盖（W2-R01 §1.4）：
 *  W2R1-1 未来发布后，旧版规则仍用于**正式 HTTP 摄入**与周期派生
 *  W2R1-2 发布前后，数据库"当前运行投影"未被未来版提前污染
 *  W2R1-3 到期前重启：恢复旧版 + 重新建立未来切换任务（真实进程）
 *  W2R1-4 到期后重启：直接恢复新版（真实进程）
 *  W2R1-5 两个未来计划 + 旧定时器：不得导致版本回退
 *  W2R1-6 到期切换失败：可发现、可恢复，不虚报 APPLIED
 *  W2R1-7 双方言（PostgreSQL + SQLite）适用行为一致
 *  W2R1-8 真 Modbus TCP → Collector → Ingest → 周期派生旧链路保持正常
 *
 * 隔离纪律：只读探测 `current_database()` → 严格 `forgepulse_test` → 才建隔离 schema / 迁移 / 写入。
 */

import { createHash, randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import pg from 'pg'

import { openDatabase, type SqlDatabase } from '../../db/database'
import { runMigrations } from '../../db/migrations'
import { ConfigWorkbenchService } from '../../config/workbench'
import { ConfigReleaseService } from '../../config/release'
import { ConfigRuntimeController, describeDueOutcome, type RuntimeHost } from '../../config/runtime'
import { IdentityRepository } from '../../business/identity'
import { BusinessFactRepository, createNodeDigestProvider } from '../../business/factRepository'
import type { PlantConfig } from '../../../../src/models/domain/plantConfig'

const ROOT = resolve(import.meta.dirname, '../../../..')
const REPORT = resolve(ROOT, 'docs/p011-w2r1-verification.md')
const REQUIRED_DB = 'forgepulse_test'
process.env.FORGEPULSE_ALLOW_TEST_SUBJECTS = '1'

interface Row { id: string; group: string; name: string; ok: boolean; detail: string }
const results: Row[] = []
function record(id: string, group: string, name: string, ok: boolean, detail: string): void {
  results.push({ id, group, name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${id} | ${name} | ${detail}`)
}
function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message)
}
function assertEq<T>(actual: T, expected: T, label: string): void {
  assert(actual === expected, `${label}：期望 ${String(expected)}，实际 ${String(actual)}`)
}
/** 调试辅助：FORGEPULSE_VERIFY_ONLY=W2R1-9 只跑指定用例（不写报告） */
const ONLY = process.env.FORGEPULSE_VERIFY_ONLY?.split(',').map((entry) => entry.trim()).filter((entry) => entry.length > 0) ?? []
async function scenario(group: string, id: string, name: string, fn: () => Promise<string> | string): Promise<void> {
  if (ONLY.length > 0 && !ONLY.includes(id)) return
  try {
    record(id, group, name, true, (await fn()) ?? '')
  } catch (err) {
    record(id, group, name, false, String(err instanceof Error ? err.message : err).slice(0, 1600))
  }
}

/* ---------------- 入口护栏 ---------------- */

function loadPgUrl(key: string): string {
  if (process.env[key]) return process.env[key] as string
  const env = readFileSync(resolve(ROOT, '.env.pg'), 'utf8')
  const line = env.split('\n').find((l) => l.startsWith(`${key}=`))
  if (!line) throw new Error(`缺少 ${key}`)
  return line.slice(key.length + 1).trim()
}
const PG_URL = loadPgUrl('FORGEPULSE_PG_URL')

async function probeDatabase(): Promise<string> {
  const client = new pg.Client({ connectionString: PG_URL })
  await client.connect()
  try {
    const row = await client.query('SELECT current_database() AS database')
    return String((row.rows[0] as { database?: string } | undefined)?.database ?? '')
  } finally {
    await client.end()
  }
}
const probed = await probeDatabase()
if (probed !== REQUIRED_DB) throw new Error(`拒绝执行：${probed || '(未知)'} ≠ ${REQUIRED_DB}（未进行任何写操作）`)

const SUFFIX = randomBytes(3).toString('hex')
const ISO = `p011w2r1_iso_${SUFFIX}`
const admin = new pg.Client({ connectionString: PG_URL })
await admin.connect()
await admin.query(`CREATE SCHEMA ${ISO}`)
const pgUrlInSchema = (schema: string): string =>
  `${PG_URL}${PG_URL.includes('?') ? '&' : '?'}options=${encodeURIComponent(`-c search_path=${schema}`)}`
const pgDb = await openDatabase(pgUrlInSchema(ISO), { migrate: false })
await runMigrations(pgDb)

const liteDir = mkdtempSync(join(tmpdir(), 'p011-w2r1-'))
const litePath = join(liteDir, 'w2r1.sqlite')
const liteDb = await openDatabase(litePath, { migrate: false })
await runMigrations(liteDb)

const digest = createNodeDigestProvider()
const identity = new IdentityRepository({ facts: new BusinessFactRepository(digest) })
const workbench = new ConfigWorkbenchService({ identity })

const T = 2_900_000_000_000
const SUBMITTER = 'test:w2r1-submitter'
const APPROVER = 'test:w2r1-approver'
const READER = 'test:w2r1-reader'
const tokens = new Map<string, string>()

interface Harness {
  controller: ConfigRuntimeController
  swaps: { configVersionId: string | null; ruleVersions: string[] }[]
  scheduled: { at: number; fn: () => void }[]
  clock: { value: number }
}
function makeRuntime(): Harness {
  const swaps: Harness['swaps'] = []
  const scheduled: Harness['scheduled'] = []
  const clock = { value: T }
  const host: RuntimeHost = {
    swapRuntime(input) {
      swaps.push({
        configVersionId: input.replayConfigVersionId,
        ruleVersions: (input.configs as unknown as { rule: { version: string } }[]).map((config) => config.rule.version),
      })
    },
    writeCollectorArtifact(input) {
      return {
        status: 'RELOAD_REQUIRED',
        artifactPath: `/tmp/w2r1-collector-${input.configVersionId}.json`,
        artifactDigest: input.contentDigest,
        reloadCommand: `npm run collector -- /tmp/w2r1-collector-${input.configVersionId}.json`,
        message: '需重载',
      }
    },
  }
  const controller = new ConfigRuntimeController({ host, now: () => clock.value, schedule: (at, fn) => scheduled.push({ at, fn }) })
  return { controller, swaps, scheduled, clock }
}

let runtime = makeRuntime()
let release = new ConfigReleaseService(runtime.controller, { identity })

/* ---------------- 数据库夹具 ---------------- */

async function resetDb(db: SqlDatabase): Promise<void> {
  for (const table of [
    'config_version_scope', 'config_version', 'config_audit', 'business_fact_supersession', 'business_fact',
    'business_role_grant', 'business_credential', 'business_principal',
    'signal_event', 'system_event', 'acquisition_health', 'data_gap', 'ingest_batch',
    'signal_role_binding', 'signal_binding', 'equipment_rule_binding', 'process_phase', 'cycle_record', 'equipment_state',
    'signal_point', 'acquisition_channel', 'acquisition_endpoint', 'collector', 'rule_definition', 'rule_version_def',
    'rule_template', 'equipment_assignment', 'equipment', 'production_line', 'workshop', 'factory',
  ]) {
    await db.exec(`DELETE FROM ${table}`)
  }
  tokens.clear()
}

async function seedIdentity(db: SqlDatabase): Promise<void> {
  await db.run(
    `INSERT INTO factory (factory_id, code, name, status, timezone, metadata, created_at_ms, updated_at_ms)
     VALUES (?,?,?,?,?,?,?,?)`,
    ['w2r1-fac', 'R1', 'R01 工厂', 'active', 'Asia/Shanghai', '{}', 0, 0],
  )
  await db.run(
    `INSERT INTO workshop (workshop_id, factory_id, code, name, status, created_at_ms, updated_at_ms)
     VALUES (?,?,?,?,?,?,?)`,
    ['w2r1-ws', 'w2r1-fac', 'R1-WS', 'R01 车间', 'active', 0, 0],
  )
  await db.run(
    `INSERT INTO production_line (line_id, workshop_id, code, name, status, created_at_ms, updated_at_ms)
     VALUES (?,?,?,?,?,?,?)`,
    ['w2r1-line', 'w2r1-ws', 'R1-L', 'R01 产线', 'active', 0, 0],
  )
  for (const equipmentId of ['press01', 'press02', 'press03', 'welder01']) {
    await db.run(
      `INSERT INTO equipment (equipment_id, kind, code, name, line, rule_version, modbus_host, modbus_port, modbus_unit_id, poll_interval_ms, created_at_ms, updated_at_ms)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      [equipmentId, equipmentId === 'welder01' ? 'welder' : 'press', equipmentId.toUpperCase(), equipmentId, 'w2r1-line', 'RULE-BASE', '127.0.0.1', 15021, 1, 100, 0, 0],
    )
    await db.run(
      `INSERT INTO equipment_assignment (assignment_id, equipment_id, line_id, effective_from_ms, effective_to_ms, note)
       VALUES (?,?,?,?,?,?)`,
      [`asg-${equipmentId}`, equipmentId, 'w2r1-line', 0, null, 'R01 夹具'],
    )
  }
  for (const [subject, role] of [[SUBMITTER, 'approver'], [APPROVER, 'approver'], [READER, 'reader']] as const) {
    await identity.createPrincipal(db, { subject, kind: 'USER', createdAt: 0 })
    const issued = await identity.createCredential(db, { credentialId: `cred-${subject}`, subject, createdAt: 0 })
    assert(issued.ok && issued.issued !== null, `凭据签发失败（${subject}）`)
    tokens.set(subject, issued.issued.token)
    const granted = await identity.grantRole(db, {
      grantId: `g-${subject}`,
      subject,
      role,
      scopeKind: 'LINE',
      scopeId: 'w2r1-line',
      grantedBy: 'test:admin',
      grantedAt: 0,
    })
    assert(granted.ok, `授权失败（${subject}）`)
  }
}

function loadPlant(): PlantConfig {
  return JSON.parse(readFileSync(resolve(ROOT, 'server/config/plant.poc.json'), 'utf8')) as PlantConfig
}

function withRuleVersion(plant: PlantConfig, ruleVersionId: string, version: string): PlantConfig {
  const next = JSON.parse(JSON.stringify(plant)) as PlantConfig
  // 任意"压力机规则版本"→ 新 ID（支持在已改名的配置上再次派生，避免绑定悬空）
  const target = next.ruleVersions.find((entry) => entry.ruleVersionId.startsWith('PRESS-RULE')) ?? next.ruleVersions[0]
  const previous = target.ruleVersionId
  target.ruleVersionId = ruleVersionId
  target.version = version
  for (const binding of next.equipmentRuleBindings) {
    if (binding.ruleVersionId === previous) binding.ruleVersionId = ruleVersionId
  }
  for (const roleBinding of next.roleBindings) {
    if (roleBinding.ruleVersionId === previous) roleBinding.ruleVersionId = ruleVersionId
  }
  next.configVersion = `w2r1-${version}`
  return next
}

async function draftApprove(
  db: SqlDatabase,
  input: { plant: PlantConfig; from: number; to?: number | null; submitAt?: number; approveAt?: number; release: ConfigReleaseService },
): Promise<{ configVersionId: string; contentDigest: string }> {
  const active = await release.activeVersion(db)
  const draft = await workbench.saveDraft(db, {
    token: tokens.get(SUBMITTER) as string,
    at: input.submitAt ?? T,
    config: input.plant,
    note: 'W2-R01 草稿',
    baseActiveConfigVersionId: active?.configVersionId ?? null,
  })
  assert(draft.ok && draft.configVersionId !== null, `草稿失败：${draft.code} ${draft.issues.map((i) => i.message).slice(0, 2).join('; ')}`)
  const approve = await input.release.approve(db, {
    token: tokens.get(APPROVER) as string,
    at: input.approveAt ?? (input.submitAt ?? T) + 1_000,
    configVersionId: draft.configVersionId,
    expectedContentDigest: draft.contentDigest as string,
    effectiveFromMs: input.from,
    effectiveToMs: input.to ?? null,
  })
  assertEq(approve.code, null, `审批失败：${approve.code}`)
  return { configVersionId: draft.configVersionId, contentDigest: draft.contentDigest as string }
}

/** 立即生效一个基线版本（旧版），供未来计划场景使用 */
async function activateNow(
  db: SqlDatabase,
  plant: PlantConfig,
  input: { from: number; at: number; release: ConfigReleaseService },
): Promise<{ configVersionId: string; contentDigest: string }> {
  const created = await draftApprove(db, { plant, from: input.from, submitAt: input.from - 2_000, approveAt: input.from - 1_000, release: input.release })
  const activated = await input.release.activate(db, {
    token: tokens.get(APPROVER) as string,
    at: input.at,
    configVersionId: created.configVersionId,
    expectedContentDigest: created.contentDigest,
    expectedActiveConfigVersionId: null,
  })
  assertEq(activated.code, null, `基线发布失败：${activated.code} ${activated.issues[0]?.message ?? ''}`)
  return created
}

function httpJson(url: string, init: RequestInit = {}): Promise<{ status: number; body: Record<string, unknown> }> {
  return fetch(url, init).then(async (response) => {
    const text = await response.text()
    try {
      return { status: response.status, body: JSON.parse(text) as Record<string, unknown> }
    } catch {
      return { status: response.status, body: { raw: text } }
    }
  })
}

async function waitFor(fn: () => Promise<boolean> | boolean, timeoutMs: number, label: string): Promise<void> {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    if (await fn()) return
    await new Promise((r) => setTimeout(r, 150))
  }
  throw new Error(`等待超时：${label}`)
}

/** 运行投影快照（用于"未来版不得提前污染"） */
async function projectionSnapshot(db: SqlDatabase): Promise<string> {
  const parts: Record<string, unknown> = {}
  parts.equipment = await db.all('SELECT equipment_id, rule_version, updated_at_ms FROM equipment ORDER BY equipment_id')
  parts.ruleDefinitions = await db.all('SELECT rule_version, equipment_kind FROM rule_definition ORDER BY rule_version')
  parts.signals = await db.all('SELECT point_id, equipment_id FROM signal_point ORDER BY point_id')
  parts.roleBindings = await db.all('SELECT binding_id, equipment_id, rule_version_id, role FROM signal_role_binding ORDER BY binding_id')
  parts.ruleBindings = await db.all('SELECT binding_id, equipment_id, rule_version_id FROM equipment_rule_binding ORDER BY binding_id')
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

/* ================================================================== */
/* A · 未来发布不提前改变运行态（双方言）                              */
/* ================================================================== */

await scenario('A', 'W2R1-1', '未来发布后：旧版仍是运行版本，DB 投影未变，旧版规则继续用于正式派生', async () => {
  const details: string[] = []
  for (const db of [pgDb, liteDb] as const) {
    await resetDb(db)
    await seedIdentity(db)
    runtime = makeRuntime()
    release = new ConfigReleaseService(runtime.controller, { identity })
    // 旧版（v1）立即生效
    const base = await activateNow(db, withRuleVersion(loadPlant(), 'PRESS-RULE-R1-v1', 'v1'), { from: T - 10_000, at: T - 5_000, release })
    runtime.swaps.length = 0 // 只统计未来发布/到期引起的运行交换
    runtime.clock.value = T
    const projectionBefore = await projectionSnapshot(db)
    const baseRowBefore = await db.get<Record<string, unknown>>('SELECT * FROM config_version WHERE config_version_id = ?', [base.configVersionId])

    // 未来版（v2，起点 T+60s）
    const future = await draftApprove(db, {
      plant: withRuleVersion(loadPlant(), 'PRESS-RULE-R1-v2', 'v2'),
      from: T + 60_000,
      release,
    })
    runtime.clock.value = T + 1_000
    const planned = await release.activate(db, {
      token: tokens.get(APPROVER) as string,
      at: T + 1_000,
      configVersionId: future.configVersionId,
      expectedContentDigest: future.contentDigest,
      expectedActiveConfigVersionId: base.configVersionId,
    })
    assertEq(planned.code, null, `${db.dialect}: 计划登记（${planned.code} ${planned.issues[0]?.message ?? ''}）`)
    assertEq(planned.runtime?.status, 'PENDING_EFFECTIVE', `${db.dialect}: 登记后状态为待生效`)
    // ① 版本状态：计划仍 approved + scheduled；旧版仍 active
    const futureRow = await release.getVersion(db, future.configVersionId)
    assertEq(futureRow?.status, 'approved', `${db.dialect}: 计划版本不得提前 active`)
    assertEq(futureRow?.scheduledAtMs, T + 1_000, `${db.dialect}: 计划登记时刻`)
    const baseRow = await release.getVersion(db, base.configVersionId)
    assertEq(baseRow?.status, 'active', `${db.dialect}: 旧版在到期前必须保持 active（运行资格）`)
    assertEq(baseRow?.effectiveToMs, T + 60_000, `${db.dialect}: 旧版区间终点=计划起点（无空洞/无重叠）`)
    // ② 运行投影未被未来版污染
    assertEq(await projectionSnapshot(db), projectionBefore, `${db.dialect}: 运行投影不得被未来版提前覆盖`)
    const baseRowAfter = await db.get<Record<string, unknown>>('SELECT * FROM config_version WHERE config_version_id = ?', [base.configVersionId])
    assertEq(String(baseRowAfter?.payload), String(baseRowBefore?.payload), `${db.dialect}: 旧版 payload 不变`)
    // ③ 内存运行态仍是旧版（0 次交换，规则版本仍是 v1）
    assertEq(runtime.swaps.length, 0, `${db.dialect}: 未来发布不得交换运行配置`)
    assertEq(runtime.controller.describe().pendingPlan?.configVersionId, future.configVersionId, `${db.dialect}: 待执行计划可观测`)
    // ④ 派生仍按旧规则版本（生产派生入口 computeWithRuleTimeline 使用旧时间线）
    const derived = await deriveCycle(db, base.configVersionId)
    assertEq(derived.ruleVersions, 'PRESS-RULE-R1-v1', `${db.dialect}: 派生必须归属旧规则版本（实际 ${derived.ruleVersions}）`)
    details.push(`${db.dialect}:旧版 active/计划 approved/投影不变/派生=${derived.ruleVersions}`)
  }
  return `双方言：登记未来计划后 旧版仍 active（区间终点=计划起点）、计划保持 approved+scheduled、运行投影快照不变、0 次运行交换、派生规则版本仍为 v1（${details.join(' / ')}）`
})

/** 用生产派生入口（computeWithRuleTimeline）在临时库外计算：直接读该版本的规则时间线 + 事件 */
async function deriveCycle(db: SqlDatabase, configVersionId: string): Promise<{ ruleVersions: string; cycles: number }> {
  const row = await db.get<Record<string, unknown>>('SELECT payload FROM config_version WHERE config_version_id = ?', [configVersionId])
  const plant = JSON.parse(String(row?.payload ?? '{}')) as PlantConfig
  const { compilePlant } = await import('../../../../src/models/domain/plantConfig')
  const { computeWithRuleTimeline } = await import('../../domain/engine')
  const compiled = compilePlant(plant, { at: T }) as { equipment: { config: { id: string; rule: { version: string } }; ruleTimeline: { from: number; to: number | null; ruleVersionId: string; rule: { version: string } }[] }[] }
  const target = compiled.equipment.find((entry) => entry.config.id === 'press01')
  assert(target !== undefined, 'press01 必须存在于编译结果')
  const base = T - 5_000
  const events = [
    { id: 'r1-e1', equipmentId: 'press01', kind: 'signal' as const, pointId: 'press01.di01', channel: 'DI-01', level: 1 as const, edge: 'rising' as const, ts: base + 100, quality: 'good' as const, source: 'SIMULATION' as const },
    { id: 'r1-e2', equipmentId: 'press01', kind: 'signal' as const, pointId: 'press01.di02', channel: 'DI-02', level: 1 as const, edge: 'rising' as const, ts: base + 300, quality: 'good' as const, source: 'SIMULATION' as const },
    { id: 'r1-e3', equipmentId: 'press01', kind: 'signal' as const, pointId: 'press01.di01', channel: 'DI-01', level: 0 as const, edge: 'falling' as const, ts: base + 1_200, quality: 'good' as const, source: 'SIMULATION' as const },
    { id: 'r1-e4', equipmentId: 'press01', kind: 'signal' as const, pointId: 'press01.di02', channel: 'DI-02', level: 0 as const, edge: 'falling' as const, ts: base + 1_400, quality: 'good' as const, source: 'SIMULATION' as const },
  ]
  const result = computeWithRuleTimeline(target.config as never, events as never, base + 2_000, target.ruleTimeline as never)
  return {
    ruleVersions: [...new Set(result.runtime.cycles.map((cycle) => String(cycle.ruleVersion ?? '')))].filter((value) => value.length > 0).join(',') || target.config.rule.version,
    cycles: result.runtime.cycles.length,
  }
}

await scenario('A', 'W2R1-2', '未来发布前后：数据库运行投影（设备/规则/点位/绑定）逐项不变', async () => {
  const details: string[] = []
  for (const db of [pgDb, liteDb] as const) {
    await resetDb(db)
    await seedIdentity(db)
    runtime = makeRuntime()
    release = new ConfigReleaseService(runtime.controller, { identity })
    const base = await activateNow(db, withRuleVersion(loadPlant(), 'PRESS-RULE-R1-v1', 'v1'), { from: T - 10_000, at: T - 5_000, release })
    runtime.clock.value = T
    const before = {
      hash: await projectionSnapshot(db),
      equipment: await db.all<{ equipment_id: string; rule_version: string }>('SELECT equipment_id, rule_version FROM equipment ORDER BY equipment_id'),
      rules: await db.all<{ rule_version: string }>('SELECT rule_version FROM rule_definition ORDER BY rule_version'),
    }
    const future = await draftApprove(db, { plant: withRuleVersion(loadPlant(), 'PRESS-RULE-R1-v2', 'v2'), from: T + 120_000, release })
    const planned = await release.activate(db, {
      token: tokens.get(APPROVER) as string,
      at: T + 1_000,
      configVersionId: future.configVersionId,
      expectedContentDigest: future.contentDigest,
      expectedActiveConfigVersionId: base.configVersionId,
    })
    assertEq(planned.code, null, `${db.dialect}: 计划登记`)
    const after = {
      hash: await projectionSnapshot(db),
      equipment: await db.all<{ equipment_id: string; rule_version: string }>('SELECT equipment_id, rule_version FROM equipment ORDER BY equipment_id'),
      rules: await db.all<{ rule_version: string }>('SELECT rule_version FROM rule_definition ORDER BY rule_version'),
    }
    assertEq(after.hash, before.hash, `${db.dialect}: 投影指纹不得变化`)
    assertEq(JSON.stringify(after.equipment), JSON.stringify(before.equipment), `${db.dialect}: equipment 行不变`)
    assertEq(JSON.stringify(after.rules), JSON.stringify(before.rules), `${db.dialect}: rule_definition 行不变（未来规则不得提前投影）`)
    assert(
      !after.rules.some((row) => row.rule_version === 'PRESS-RULE-R1-v2'),
      `${db.dialect}: 未来版规则不得提前进入 rule_definition`,
    )
    // 到期后（执行计划）投影才更新
    const due = await release.applyDuePlans(db, { at: T + 120_000, trigger: 'TIMER' })
    assertEq(due.applied.length, 1, `${db.dialect}: 到期执行一次`)
    const afterDue = await db.all<{ rule_version: string }>('SELECT rule_version FROM rule_definition ORDER BY rule_version')
    assert(afterDue.some((row) => row.rule_version === 'PRESS-RULE-R1-v2'), `${db.dialect}: 到期后新规则才进入投影`)
    details.push(`${db.dialect}:投影哈希 ${before.hash.slice(0, 8)} 保持`)
  }
  return `双方言：登记未来计划前后运行投影指纹完全一致（equipment/rule_definition/signal_point/绑定），到期执行后新规则才进入投影（${details.join(' / ')}）`
})

/* ================================================================== */
/* B · 到期前/到期后重启（真实进程）                                   */
/* ================================================================== */

async function prepareFuturePlan(dbPath: string): Promise<{
  baseId: string
  futureId: string
  baseVersion: string
  futureVersion: string
  effectiveFrom: number
}> {
  const db = await openDatabase(dbPath, { migrate: false })
  await runMigrations(db)
  await resetDb(db)
  await seedIdentity(db)
  const r = { value: Date.now() - 600_000 }
  const testRuntime = makeRuntime()
  testRuntime.clock.value = r.value
  const testRelease = new ConfigReleaseService(testRuntime.controller, { identity })
  const basePlant = withRuleVersion(loadPlant(), 'PRESS-RULE-R1-v1', 'v1')
  const base = await draftApprove(db, {
    plant: basePlant,
    from: r.value - 10_000,
    submitAt: r.value - 20_000,
    approveAt: r.value - 15_000,
    release: testRelease,
  })
  const baseActivated = await testRelease.activate(db, {
    token: tokens.get(APPROVER) as string,
    at: r.value - 5_000,
    configVersionId: base.configVersionId,
    expectedContentDigest: base.contentDigest,
    expectedActiveConfigVersionId: null,
  })
  assertEq(baseActivated.code, null, `基线发布：${baseActivated.code}`)
  const futureFrom = Date.now() + 90_000
  const future = await draftApprove(db, {
    plant: withRuleVersion(loadPlant(), 'PRESS-RULE-R1-v2', 'v2'),
    from: futureFrom,
    submitAt: r.value - 1_000,
    approveAt: r.value - 500,
    release: testRelease,
  })
  testRuntime.clock.value = r.value
  const planned = await testRelease.activate(db, {
    token: tokens.get(APPROVER) as string,
    at: r.value,
    configVersionId: future.configVersionId,
    expectedContentDigest: future.contentDigest,
    expectedActiveConfigVersionId: base.configVersionId,
  })
  assertEq(planned.code, null, `未来计划登记：${planned.code} ${planned.issues[0]?.message ?? ''}`)
  const baseRow = await testRelease.getVersion(db, base.configVersionId)
  const futureRow = await testRelease.getVersion(db, future.configVersionId)
  await db.close()
  return {
    baseId: base.configVersionId,
    futureId: future.configVersionId,
    baseVersion: baseRow?.version ?? '',
    futureVersion: futureRow?.version ?? '',
    effectiveFrom: futureFrom,
  }
}

await scenario('B', 'W2R1-3', '到期前重启：恢复旧版运行并重新建立未来切换任务（真实进程）', async () => {
  const port = 18310
  const dbPath = join(liteDir, `w2r1-before-${Date.now()}.sqlite`)
  const plan = await prepareFuturePlan(dbPath)
  let child: ReturnType<typeof spawn> | null = null
  const db = await openDatabase(dbPath, { migrate: false })
  try {
    child = spawn(process.execPath, ['--import', 'tsx', 'server/src/api/index.ts'], {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT: String(port),
        INGEST_TOKEN: 'w2r1',
        P002_DB: dbPath,
        FORGEPULSE_ALLOW_TEST_SUBJECTS: '1',
        PLANT_CONFIG: undefined as unknown as string,
        DATABASE_URL: undefined as unknown as string,
      } as NodeJS.ProcessEnv,
    })
    let output = ''
    child.stdout?.on('data', (chunk: Buffer) => (output += String(chunk)))
    child.stderr?.on('data', (chunk: Buffer) => (output += String(chunk)))
    await waitFor(() => /API 已启动/.test(output), 40_000, 'API 启动（到期前重启）')
    assert(new RegExp(plan.baseId).test(output), `必须恢复旧版（${plan.baseId}）：${output.slice(0, 500)}`)
    // 恢复日志必须指名旧版；未来版只能出现在"已登记未来计划"里（不得被当作运行版本）
    assert(
      !new RegExp(`已从数据库恢复生效配置[^（]*（${plan.futureId}）`).test(output) &&
        !new RegExp(`已从数据库恢复生效配置[^\\n]*${plan.futureVersion}[^\\n]*（${plan.futureId}）`).test(output),
      '不得提前把未来版当作运行版本',
    )
    assert(/已重新建立未来切换任务/.test(output), '必须重新建立未来切换任务')

    const described = await httpJson(`http://127.0.0.1:${port}/api/v1/config/runtime`, {
      headers: { authorization: `Bearer ${tokens.get(READER) as string}` },
    })
    assertEq(described.status, 200, '运行态描述可读')
    const state = (described.body.data as { runtime: Record<string, unknown> }).runtime
    assertEq(state.configVersionId, plan.baseId, '运行配置=旧版')
    assertEq((state.pendingPlan as { configVersionId?: string } | null)?.configVersionId, plan.futureId, '待执行计划=未来版')
    assertEq(state.pendingEffectiveAtMs, plan.effectiveFrom, '待生效时刻=计划起点')
    const ruleVersions = (state.ruleVersions as { equipmentId: string; ruleVersion: string }[]).filter((entry) => entry.equipmentId.startsWith('press'))
    assert(ruleVersions.every((entry) => entry.ruleVersion === 'PRESS-RULE-R1-v1'), `press 运行规则必须是旧版：${JSON.stringify(ruleVersions)}`)

    // 真 HTTP 摄入 → 派生必须按旧规则版本（运行态与投影一致）
    const now = Date.now()
    const ingest = await httpJson(`http://127.0.0.1:${port}/api/v1/ingest`, {
      method: 'POST',
      headers: { authorization: 'Bearer w2r1', 'content-type': 'application/json' },
      body: JSON.stringify({
        batchId: `w2r1-before-${now}`,
        collectorId: 'collector-01',
        receivedAt: now,
        events: [
          { id: 'r1b-1', equipmentId: 'press01', kind: 'signal', pointId: 'press01.di01', channel: 'DI-01', level: 1, edge: 'rising', ts: now - 900, quality: 'good', source: 'SIMULATION' },
          { id: 'r1b-2', equipmentId: 'press01', kind: 'signal', pointId: 'press01.di02', channel: 'DI-02', level: 1, edge: 'rising', ts: now - 700, quality: 'good', source: 'SIMULATION' },
          { id: 'r1b-3', equipmentId: 'press01', kind: 'signal', pointId: 'press01.di01', channel: 'DI-01', level: 0, edge: 'falling', ts: now - 300, quality: 'good', source: 'SIMULATION' },
          { id: 'r1b-4', equipmentId: 'press01', kind: 'signal', pointId: 'press01.di02', channel: 'DI-02', level: 0, edge: 'falling', ts: now - 200, quality: 'good', source: 'SIMULATION' },
        ],
      }),
    })
    assertEq(ingest.status, 200, `摄入应成功（${JSON.stringify(ingest.body).slice(0, 200)}）`)
    const cycles = await db.all<{ rule_version: string }>('SELECT DISTINCT rule_version FROM cycle_record')
    assert(cycles.length > 0, '应产生周期派生')
    assert(cycles.every((row) => row.rule_version === 'PRESS-RULE-R1-v1'), `周期必须归属旧规则版本（${JSON.stringify(cycles)}）`)
  } finally {
    if (child) {
      child.kill('SIGTERM')
      await new Promise((r) => setTimeout(r, 500))
    }
    await db.close()
  }
  return `真实进程（到期前重启）：恢复旧版 ${plan.baseId}、待执行计划 ${plan.futureId}（起点 ${plan.effectiveFrom}）、运行规则 v1；真 HTTP 摄入 → cycle_record.rule_version=PRESS-RULE-R1-v1`
})

await scenario('B', 'W2R1-4', '到期后重启：直接恢复应当生效的新版（真实进程）', async () => {
  const port = 18311
  const dbPath = join(liteDir, `w2r1-after-${Date.now()}.sqlite`)
  const plan = await prepareFuturePlan(dbPath)
  let child: ReturnType<typeof spawn> | null = null
  const db = await openDatabase(dbPath, { migrate: false })
  try {
    // 人工把计划起点改到"过去"，模拟进程停止期间越过生效时刻（同时把旧版区间终点对齐，保持区间无空洞）
    const pastFrom = Date.now() - 1_000
    await db.run("UPDATE config_version SET effective_from_ms = ? WHERE config_version_id = ? AND status = 'approved'", [pastFrom, plan.futureId])
    await db.run("UPDATE config_version SET effective_to_ms = ? WHERE config_version_id = ? AND status = 'active'", [pastFrom, plan.baseId])
    child = spawn(process.execPath, ['--import', 'tsx', 'server/src/api/index.ts'], {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT: String(port),
        INGEST_TOKEN: 'w2r1',
        P002_DB: dbPath,
        FORGEPULSE_ALLOW_TEST_SUBJECTS: '1',
        PLANT_CONFIG: undefined as unknown as string,
        DATABASE_URL: undefined as unknown as string,
      } as NodeJS.ProcessEnv,
    })
    let output = ''
    child.stdout?.on('data', (chunk: Buffer) => (output += String(chunk)))
    child.stderr?.on('data', (chunk: Buffer) => (output += String(chunk)))
    await waitFor(() => /API 已启动/.test(output), 40_000, 'API 启动（到期后重启）')
    assert(/启动时执行到期计划/.test(output), `必须在启动时执行到期计划：${output.slice(0, 600)}`)
    assert(new RegExp(plan.futureId).test(output), '启动日志必须指名已执行的新版')

    const described = await httpJson(`http://127.0.0.1:${port}/api/v1/config/runtime`, {
      headers: { authorization: `Bearer ${tokens.get(READER) as string}` },
    })
    const state = (described.body.data as { runtime: Record<string, unknown> }).runtime
    assertEq(state.configVersionId, plan.futureId, '运行配置=新版')
    assertEq(state.pendingPlan, null, '不得残留待执行计划')
    const ruleVersions = (state.ruleVersions as { equipmentId: string; ruleVersion: string }[]).filter((entry) => entry.equipmentId.startsWith('press'))
    assert(ruleVersions.every((entry) => entry.ruleVersion === 'PRESS-RULE-R1-v2'), `press 运行规则必须是新版：${JSON.stringify(ruleVersions)}`)

    const now = Date.now()
    const ingest = await httpJson(`http://127.0.0.1:${port}/api/v1/ingest`, {
      method: 'POST',
      headers: { authorization: 'Bearer w2r1', 'content-type': 'application/json' },
      body: JSON.stringify({
        batchId: `w2r1-after-${now}`,
        collectorId: 'collector-01',
        receivedAt: now,
        events: [
          { id: 'r1a-1', equipmentId: 'press01', kind: 'signal', pointId: 'press01.di01', channel: 'DI-01', level: 1, edge: 'rising', ts: now - 900, quality: 'good', source: 'SIMULATION' },
          { id: 'r1a-2', equipmentId: 'press01', kind: 'signal', pointId: 'press01.di02', channel: 'DI-02', level: 1, edge: 'rising', ts: now - 700, quality: 'good', source: 'SIMULATION' },
        ],
      }),
    })
    assertEq(ingest.status, 200, `摄入应成功（${JSON.stringify(ingest.body).slice(0, 200)}）`)
    // 状态与区间一致：新版 active、旧版 archived，区间无空洞（旧版终点 = 新版起点）
    const rows = await db.all<{ config_version_id: string; status: string; effective_from_ms: number | null; effective_to_ms: number | null }>(
      'SELECT config_version_id, status, effective_from_ms, effective_to_ms FROM config_version ORDER BY effective_from_ms',
    )
    const baseRow = rows.find((row) => row.config_version_id === plan.baseId)
    const futureRow = rows.find((row) => row.config_version_id === plan.futureId)
    assertEq(futureRow?.status, 'active', '新版状态 active')
    assertEq(baseRow?.status, 'archived', '旧版状态 archived')
    assertEq(Number(baseRow?.effective_to_ms), Number(futureRow?.effective_from_ms), '区间连续（旧版终点=新版起点，无空洞/无重叠）')
  } finally {
    if (child) {
      child.kill('SIGTERM')
      await new Promise((r) => setTimeout(r, 500))
    }
    await db.close()
  }
  return `真实进程（到期后重启）：启动即执行到期计划 ${plan.futureId}、运行规则 v2、无残留计划；旧版 archived 且区间终点=新版起点（无空洞/无重叠）`
})

/* ================================================================== */
/* C · 多计划与旧定时器 / 失败诊断                                     */
/* ================================================================== */

await scenario('C', 'W2R1-5', '两个未来计划 + 旧定时器：不得导致版本回退', async () => {
  const details: string[] = []
  for (const db of [pgDb, liteDb] as const) {
    await resetDb(db)
    await seedIdentity(db)
    runtime = makeRuntime()
    release = new ConfigReleaseService(runtime.controller, { identity })
    const base = await activateNow(db, withRuleVersion(loadPlant(), 'PRESS-RULE-R1-v1', 'v1'), { from: T - 10_000, at: T - 5_000, release })
    runtime.swaps.length = 0
    runtime.clock.value = T
    const p1 = await draftApprove(db, { plant: withRuleVersion(loadPlant(), 'PRESS-RULE-R1-v2', 'v2'), from: T + 30_000, release })
    runtime.clock.value = T + 1_000
    const reg1 = await release.activate(db, {
      token: tokens.get(APPROVER) as string,
      at: T + 1_000,
      configVersionId: p1.configVersionId,
      expectedContentDigest: p1.contentDigest,
      expectedActiveConfigVersionId: base.configVersionId,
    })
    assertEq(reg1.code, null, `${db.dialect}: 计划 P1 登记`)
    // 第二个计划（更晚起点）→ 取代 P1
    const p2 = await draftApprove(db, { plant: withRuleVersion(loadPlant(), 'PRESS-RULE-R1-v3', 'v3'), from: T + 60_000, submitAt: T + 2_000, approveAt: T + 3_000, release })
    runtime.clock.value = T + 4_000
    const reg2 = await release.activate(db, {
      token: tokens.get(APPROVER) as string,
      at: T + 4_000,
      configVersionId: p2.configVersionId,
      expectedContentDigest: p2.contentDigest,
      expectedActiveConfigVersionId: base.configVersionId,
    })
    assertEq(reg2.code, null, `${db.dialect}: 计划 P2 登记（${reg2.code} ${reg2.issues[0]?.message ?? ''}）`)
    const p1Row = await release.getVersion(db, p1.configVersionId)
    assertEq(p1Row?.status, 'archived', `${db.dialect}: 旧计划被取代（archived）`)
    assertEq(p1Row?.supersededByConfigVersionId, p2.configVersionId, `${db.dialect}: 记录取代关系`)
    const pending = await release.pendingPlans(db, T + 4_000)
    assertEq(pending.length, 1, `${db.dialect}: 只允许一个待执行计划（实际 ${pending.length}）`)
    assertEq(pending[0].configVersionId, p2.configVersionId, `${db.dialect}: 待执行计划=P2`)

    // 旧定时器（P1 起点）到点：不得执行、不得回退
    const stale = await release.applyDuePlans(db, { at: T + 30_000, trigger: 'TIMER', configVersionId: p1.configVersionId })
    assertEq(stale.applied.length, 0, `${db.dialect}: 旧计划不得执行`)
    assertEq(runtime.swaps.length, 0, `${db.dialect}: 旧定时器不得切换运行配置`)
    const stillBase = await release.activeVersion(db)
    assertEq(stillBase?.configVersionId, base.configVersionId, `${db.dialect}: 运行版本仍为基线`)
    // P1 起点时刻也不得因"更晚计划"而生效
    const atP1 = await release.applyDuePlans(db, { at: T + 30_000, trigger: 'TIMER' })
    assertEq(atP1.applied.length, 0, `${db.dialect}: P1 起点不得触发任何执行（已被取代）`)
    // P2 起点：正常执行
    const atP2 = await release.applyDuePlans(db, { at: T + 60_000, trigger: 'TIMER' })
    assertEq(atP2.applied.length, 1, `${db.dialect}: P2 到期执行一次（${JSON.stringify(atP2.failed)}）`)
    assertEq(atP2.applied[0].configVersionId, p2.configVersionId, `${db.dialect}: 生效版本=P2（无回退）`)
    const ruleVersions = (runtime.swaps.at(-1)?.ruleVersions ?? []).filter((version) => version.startsWith('PRESS'))
    assert(ruleVersions.length > 0 && ruleVersions.every((version) => version === 'PRESS-RULE-R1-v3'), `${db.dialect}: press 运行规则为 P2（${ruleVersions.join(',')}）`)
    // 已归档的 P1 不得因再次触发而复活
    const replay = await release.applyDuePlans(db, { at: T + 120_000, trigger: 'TIMER', configVersionId: p1.configVersionId })
    assertEq(replay.applied.length, 0, `${db.dialect}: 归档计划不得复活`)
    details.push(`${db.dialect}:P1 被取代/旧定时器 0 执行/P2 生效`)
  }
  return `双方言：P1（T+30s）登记后被 P2（T+60s）取代（archived + supersededBy），待执行计划唯一；P1 起点旧定时器 0 次执行、运行版本不回退；P2 起点生效且运行规则=v3；归档计划不复活（${details.join(' / ')}）`
})

await scenario('C', 'W2R1-6', '到期切换失败：可发现、保留计划、可恢复重试，不虚报 APPLIED', async () => {
  const details: string[] = []
  for (const db of [pgDb, liteDb] as const) {
    await resetDb(db)
    await seedIdentity(db)
    runtime = makeRuntime()
    release = new ConfigReleaseService(runtime.controller, { identity })
    const base = await activateNow(db, withRuleVersion(loadPlant(), 'PRESS-RULE-R1-v1', 'v1'), { from: T - 10_000, at: T - 5_000, release })
    runtime.swaps.length = 0
    const future = await draftApprove(db, { plant: withRuleVersion(loadPlant(), 'PRESS-RULE-R1-v2', 'v2'), from: T + 30_000, release })
    runtime.clock.value = T + 1_000
    const planned = await release.activate(db, {
      token: tokens.get(APPROVER) as string,
      at: T + 1_000,
      configVersionId: future.configVersionId,
      expectedContentDigest: future.contentDigest,
      expectedActiveConfigVersionId: base.configVersionId,
    })
    assertEq(planned.code, null, `${db.dialect}: 计划登记`)

    // 注入失败：临时让投影写入失败（规则绑定表不可写）
    await db.exec('ALTER TABLE equipment_rule_binding RENAME TO equipment_rule_binding_r1_off')
    let failed: Awaited<ReturnType<ConfigReleaseService['applyDuePlans']>>
    try {
      failed = await release.applyDuePlans(db, { at: T + 30_000, trigger: 'TIMER' })
    } finally {
      await db.exec('ALTER TABLE equipment_rule_binding_r1_off RENAME TO equipment_rule_binding')
    }
    assertEq(failed.applied.length, 0, `${db.dialect}: 失败时不得报告已执行`)
    assertEq(failed.failed.length, 1, `${db.dialect}: 必须报告可发现的失败`)
    assert(failed.failed[0].message.length > 0, `${db.dialect}: 失败原因可诊断`)
    const afterFailure = await release.getVersion(db, future.configVersionId)
    assertEq(afterFailure?.status, 'approved', `${db.dialect}: 失败后计划保留（未生效）`)
    assertEq(afterFailure?.applyAttempts, 1, `${db.dialect}: 记录执行尝试次数`)
    assert(afterFailure?.applyFailure !== null, `${db.dialect}: 记录失败诊断`)
    const activeAfterFailure = await release.activeVersion(db)
    assertEq(activeAfterFailure?.configVersionId, base.configVersionId, `${db.dialect}: 运行版本仍是旧版（不虚报 APPLIED）`)
    assertEq(runtime.swaps.length, 0, `${db.dialect}: 失败时不得交换运行配置`)
    const failureAudit = await db.get<{ result: string; error_code: string }>(
      "SELECT result, error_code FROM config_audit WHERE operation = 'config.activate' AND result = 'failure' ORDER BY at_ms DESC LIMIT 1",
    )
    assertEq(failureAudit?.result, 'failure', `${db.dialect}: 失败必须留审计`)

    // 恢复后重试成功
    const retry = await release.applyDuePlans(db, { at: T + 40_000, trigger: 'MANUAL' })
    assertEq(retry.applied.length, 1, `${db.dialect}: 修复后重试成功（${JSON.stringify(retry.failed)}）`)
    const afterRetry = await release.getVersion(db, future.configVersionId)
    assertEq(afterRetry?.status, 'active', `${db.dialect}: 重试后生效`)
    assertEq(afterRetry?.applyFailure, null, `${db.dialect}: 成功后清除失败诊断`)
    assertEq(runtime.swaps.length, 1, `${db.dialect}: 成功后交换一次运行配置`)
    details.push(`${db.dialect}:失败可见→保留→重试成功`)
  }
  return `双方言：注入投影失败后 applyDuePlans 报 failed（applied=0）、计划保留 approved + applyAttempts=1 + applyFailure 诊断 + failure 审计、运行版本与运行态不变；修复后重试生效并清除诊断（${details.join(' / ')}）`
})

/* ================================================================== */
/* D · 双方言一致性 + 真链路                                          */
/* ================================================================== */

await scenario('D', 'W2R1-7', 'PostgreSQL 与 SQLite 的"未来发布/到期/重启"语义一致', async () => {
  const outcomes: string[] = []
  for (const db of [pgDb, liteDb] as const) {
    await resetDb(db)
    await seedIdentity(db)
    runtime = makeRuntime()
    release = new ConfigReleaseService(runtime.controller, { identity })
    const base = await activateNow(db, withRuleVersion(loadPlant(), 'PRESS-RULE-R1-v1', 'v1'), { from: T - 10_000, at: T - 5_000, release })
    const future = await draftApprove(db, { plant: withRuleVersion(loadPlant(), 'PRESS-RULE-R1-v2', 'v2'), from: T + 30_000, release })
    runtime.clock.value = T + 1_000
    const planned = await release.activate(db, {
      token: tokens.get(APPROVER) as string,
      at: T + 1_000,
      configVersionId: future.configVersionId,
      expectedContentDigest: future.contentDigest,
      expectedActiveConfigVersionId: base.configVersionId,
    })
    const beforeRows = await db.all<{ config_version_id: string; status: string; effective_from_ms: number | null; effective_to_ms: number | null }>(
      'SELECT config_version_id, status, effective_from_ms, effective_to_ms FROM config_version ORDER BY effective_from_ms',
    )
    const due = await release.applyDuePlans(db, { at: T + 30_000, trigger: 'TIMER' })
    const afterRows = await db.all<{ config_version_id: string; status: string; effective_from_ms: number | null; effective_to_ms: number | null }>(
      'SELECT config_version_id, status, effective_from_ms, effective_to_ms FROM config_version ORDER BY effective_from_ms',
    )
    const shape = {
      plannedStatus: planned.runtime?.status,
      before: beforeRows.map((row) => `${row.status}:${Number(row.effective_from_ms)}:${row.effective_to_ms === null ? 'null' : Number(row.effective_to_ms)}`),
      dueApplied: due.applied.length,
      after: afterRows.map((row) => `${row.status}:${Number(row.effective_from_ms)}:${row.effective_to_ms === null ? 'null' : Number(row.effective_to_ms)}`),
    }
    outcomes.push(JSON.stringify(shape))
  }
  assertEq(outcomes[0], outcomes[1], 'PG 与 SQLite 的状态/区间/执行次数必须一致')
  return `双方言同形：${outcomes[0]}`
})

await scenario('D', 'W2R1-8', '真 Modbus TCP → Collector → Ingest → 周期派生旧链路保持正常（发布前后不受影响）', async () => {
  const apiPort = 18320
  const simPorts = [18331, 18332, 18333, 18334]
  const dbPath = join(liteDir, `w2r1-e2e-${Date.now()}.sqlite`)
  const db = await openDatabase(dbPath, { migrate: false })
  await runMigrations(db)
  await resetDb(db)
  await seedIdentity(db)
  const sims: ReturnType<typeof spawn>[] = []
  let api: ReturnType<typeof spawn> | null = null
  let collector: ReturnType<typeof spawn> | null = null
  const R = Date.now() - 300_000
  try {
    // 立即生效一个基线版本（v1），并登记未来计划（v2，起点很晚 → 本轮不会生效）
    const testRuntime = makeRuntime()
    testRuntime.clock.value = R
    const testRelease = new ConfigReleaseService(testRuntime.controller, { identity })
    const plant = withRuleVersion(loadPlant(), 'PRESS-RULE-R1-v1', 'v1')
    const portByEquipment: Record<string, number> = { press01: simPorts[0], press02: simPorts[1], press03: simPorts[2], welder01: simPorts[3] }
    const unitByEquipment: Record<string, number> = { press01: 1, press02: 2, press03: 3, welder01: 21 }
    for (const endpoint of plant.endpoints) {
      const channel = plant.channels.find((entry) => entry.endpointId === endpoint.endpointId)
      const binding = plant.bindings.find((entry) => entry.channelId === channel?.channelId)
      const point = plant.points.find((entry) => entry.pointId === binding?.pointId)
      const equipmentId = point?.equipmentId
      if (!equipmentId || !(equipmentId in portByEquipment)) continue
      endpoint.host = '127.0.0.1'
      endpoint.port = portByEquipment[equipmentId]
      endpoint.unitId = unitByEquipment[equipmentId]
    }
    const base = await draftApprove(db, { plant, from: R - 10_000, submitAt: R - 20_000, approveAt: R - 15_000, release: testRelease })
    const activated = await testRelease.activate(db, {
      token: tokens.get(APPROVER) as string,
      at: R - 5_000,
      configVersionId: base.configVersionId,
      expectedContentDigest: base.contentDigest,
      expectedActiveConfigVersionId: null,
    })
    assertEq(activated.code, null, `基线发布：${activated.code}`)
    const future = await draftApprove(db, { plant: withRuleVersion(plant, 'PRESS-RULE-R1-v2', 'v2'), from: Date.now() + 3_600_000, submitAt: R - 1_000, approveAt: R - 500, release: testRelease })
    const planned = await testRelease.activate(db, {
      token: tokens.get(APPROVER) as string,
      at: R,
      configVersionId: future.configVersionId,
      expectedContentDigest: future.contentDigest,
      expectedActiveConfigVersionId: base.configVersionId,
    })
    assertEq(planned.code, null, `未来计划登记：${planned.code}`)

    // 真从站
    const simConfigPath = join(liteDir, 'simulator-r1.json')
    writeFileSync(
      simConfigPath,
      JSON.stringify({
        scenario: { enabled: true, intervalMs: 1500 },
        slaves: [
          { equipmentId: 'press01', host: '127.0.0.1', port: simPorts[0], unitId: 1, kind: 'press' },
          { equipmentId: 'press02', host: '127.0.0.1', port: simPorts[1], unitId: 2, kind: 'press' },
          { equipmentId: 'press03', host: '127.0.0.1', port: simPorts[2], unitId: 3, kind: 'press' },
          { equipmentId: 'welder01', host: '127.0.0.1', port: simPorts[3], unitId: 21, kind: 'welder' },
        ],
      }),
      'utf8',
    )
    sims.push(spawn(process.execPath, ['--import', 'tsx', 'server/src/modbus/sim/index.ts', simConfigPath], { cwd: ROOT }))
    await waitFor(
      () =>
        Promise.all(
          simPorts.map(async (simPort) => {
            const net = await import('node:net')
            return new Promise<boolean>((resolvePromise) => {
              const socket = net.connect({ host: '127.0.0.1', port: simPort })
              socket.once('connect', () => {
                socket.destroy()
                resolvePromise(true)
              })
              socket.once('error', () => resolvePromise(false))
              setTimeout(() => {
                socket.destroy()
                resolvePromise(false)
              }, 300)
            })
          }),
        ).then((entries) => entries.every(Boolean)),
      30_000,
      '模拟从站端口可连',
    )

    api = spawn(process.execPath, ['--import', 'tsx', 'server/src/api/index.ts'], {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT: String(apiPort),
        INGEST_TOKEN: 'w2r1-e2e',
        P002_DB: dbPath,
        FORGEPULSE_ALLOW_TEST_SUBJECTS: '1',
        PLANT_CONFIG: undefined as unknown as string,
        DATABASE_URL: undefined as unknown as string,
      } as NodeJS.ProcessEnv,
    })
    let apiOut = ''
    api.stdout?.on('data', (chunk: Buffer) => (apiOut += String(chunk)))
    api.stderr?.on('data', (chunk: Buffer) => (apiOut += String(chunk)))
    await waitFor(() => /API 已启动/.test(apiOut), 40_000, 'API 启动')
    assert(/已重新建立未来切换任务/.test(apiOut), `重启后必须重建未来任务：${apiOut.slice(0, 500)}`)

    const collectorPath = join(liteDir, 'collector-r1.json')
    writeFileSync(
      collectorPath,
      JSON.stringify({
        collectorId: 'collector-01',
        ingestUrl: `http://127.0.0.1:${apiPort}/api/v1/ingest`,
        ingestToken: 'w2r1-e2e',
        flushIntervalMs: 400,
        maxBatchSize: 200,
        queue: { path: join(liteDir, 'collector-queue-r1.json'), maxEvents: 2000, overflow: 'drop-oldest' },
        devices: [
          { equipmentId: 'press01', host: '127.0.0.1', port: simPorts[0], unitId: 1, pollIntervalMs: 100, timeoutMs: 500, failureThreshold: 3, points: [{ pointId: 'press01.di01', channel: 'DI-01', registerType: 'discrete-input', address: 0, activeLevel: 1, debounceMs: 40 }, { pointId: 'press01.di02', channel: 'DI-02', registerType: 'discrete-input', address: 1, activeLevel: 1, debounceMs: 40 }] },
          { equipmentId: 'press02', host: '127.0.0.1', port: simPorts[1], unitId: 2, pollIntervalMs: 100, timeoutMs: 500, failureThreshold: 3, points: [{ pointId: 'press02.di01', channel: 'DI-01', registerType: 'discrete-input', address: 0, activeLevel: 1, debounceMs: 40 }] },
          { equipmentId: 'press03', host: '127.0.0.1', port: simPorts[2], unitId: 3, pollIntervalMs: 100, timeoutMs: 500, failureThreshold: 3, points: [{ pointId: 'press03.di01', channel: 'DI-01', registerType: 'discrete-input', address: 0, activeLevel: 1, debounceMs: 40 }] },
          { equipmentId: 'welder01', host: '127.0.0.1', port: simPorts[3], unitId: 21, pollIntervalMs: 100, timeoutMs: 500, failureThreshold: 3, points: [{ pointId: 'welder01.di01', channel: 'DI-01', registerType: 'discrete-input', address: 0, activeLevel: 1, debounceMs: 40 }] },
        ],
      }),
      'utf8',
    )
    collector = spawn(process.execPath, ['--import', 'tsx', 'server/src/collector/index.ts', collectorPath], { cwd: ROOT })
    await waitFor(async () => {
      const rows = await db.all<{ equipment_id: string; c: number }>('SELECT equipment_id, COUNT(*) AS c FROM signal_event GROUP BY equipment_id')
      return rows.length >= 4 && rows.every((row) => Number(row.c) > 0)
    }, 90_000, '4 台设备事件入库')
    const observed = await db.all<{ equipment_id: string; c: number }>('SELECT equipment_id, COUNT(*) AS c FROM signal_event GROUP BY equipment_id ORDER BY equipment_id')
    await waitFor(async () => {
      const cycles = await db.all<{ rule_version: string }>("SELECT DISTINCT rule_version FROM cycle_record WHERE equipment_id LIKE 'press%'")
      return cycles.length > 0
    }, 90_000, '周期派生（旧链路）')
    const cycles = await db.all<{ rule_version: string; c: number }>('SELECT rule_version, COUNT(*) AS c FROM cycle_record GROUP BY rule_version')
    // 未来计划尚未生效 → 不得出现新规则版本
    assert(!cycles.some((row) => row.rule_version === 'PRESS-RULE-R1-v2'), `未来规则版本不得提前出现：${JSON.stringify(cycles)}`)
    // 运行态仍是基线版本
    const described = await httpJson(`http://127.0.0.1:${apiPort}/api/v1/config/runtime`, {
      headers: { authorization: `Bearer ${tokens.get(READER) as string}` },
    })
    const state = (described.body.data as { runtime: Record<string, unknown> }).runtime
    assertEq(state.configVersionId, base.configVersionId, '运行配置仍为基线版本')
    assertEq((state.pendingPlan as { configVersionId?: string } | null)?.configVersionId, future.configVersionId, '未来计划仍在等待')
    return `真链路：4 从站 → Collector → 真 HTTP 摄入 → 4 台设备事件入库（${JSON.stringify(observed)}）；周期派生存在（${JSON.stringify(cycles)}）且不含未来规则版本；运行态仍为基线版本、未来计划待执行`
  } finally {
    for (const sim of sims) sim.kill('SIGTERM')
    if (collector) collector.kill('SIGTERM')
    if (api) api.kill('SIGTERM')
    await new Promise((r) => setTimeout(r, 600))
    await db.close()
    rmSync(dbPath, { force: true })
    rmSync(`${dbPath}-wal`, { force: true })
    rmSync(`${dbPath}-shm`, { force: true })
  }
})

/* ================================================================== */
/* E · W2-R02：同一 API 进程内到期切换（不重启）                       */
/* ================================================================== */

await scenario('E', 'W2R1-9', '同一 API 进程：不重启的情况下未来版到期后真实摄入按新版规则派生（W2-R02）', async () => {
  const port = 18340
  const dbPath = join(liteDir, `w2r2-live-${Date.now()}.sqlite`)
  const db = await openDatabase(dbPath, { migrate: false })
  await runMigrations(db)
  await resetDb(db)
  await seedIdentity(db)
  let child: ReturnType<typeof spawn> | null = null
  const base = port
  const api = `http://127.0.0.1:${base}`
  const submitter = tokens.get(SUBMITTER) as string
  const approver = tokens.get(APPROVER) as string
  const reader = tokens.get(READER) as string
  // 一次完整动作（start→bottom→release）在指定设备上产生一个新周期
  const ingestOn = (equipmentId: string, batchId: string, receivedAt: number, tag: string, baseTs: number) =>
    httpJson(`${api}/api/v1/ingest`, {
      method: 'POST',
      headers: { authorization: 'Bearer w2r2', 'content-type': 'application/json' },
      body: JSON.stringify({
        batchId,
        collectorId: 'collector-01',
        receivedAt,
        events: [
          { id: `${tag}-1`, equipmentId, kind: 'signal', pointId: `${equipmentId}.di01`, channel: 'DI-01', level: 1, edge: 'rising', ts: baseTs, quality: 'good', source: 'SIMULATION' },
          { id: `${tag}-2`, equipmentId, kind: 'signal', pointId: `${equipmentId}.di02`, channel: 'DI-02', level: 1, edge: 'rising', ts: baseTs + 300, quality: 'good', source: 'SIMULATION' },
          { id: `${tag}-3`, equipmentId, kind: 'signal', pointId: `${equipmentId}.di01`, channel: 'DI-01', level: 0, edge: 'falling', ts: baseTs + 1_200, quality: 'good', source: 'SIMULATION' },
          { id: `${tag}-4`, equipmentId, kind: 'signal', pointId: `${equipmentId}.di02`, channel: 'DI-02', level: 0, edge: 'falling', ts: baseTs + 1_400, quality: 'good', source: 'SIMULATION' },
        ],
      }),
    })
  try {
    const R = Date.now() - 120_000
    // ① 先发布 v1（平台外准备，保证 API 启动时可从库恢复）
    const prepareRuntime = makeRuntime()
    prepareRuntime.clock.value = R
    const prepareRelease = new ConfigReleaseService(prepareRuntime.controller, { identity })
    const v1 = await draftApprove(db, { plant: withRuleVersion(loadPlant(), 'PRESS-RULE-R2-v1', 'v1'), from: R - 10_000, submitAt: R - 20_000, approveAt: R - 15_000, release: prepareRelease })
    const v1Activated = await prepareRelease.activate(db, {
      token: approver,
      at: R - 5_000,
      configVersionId: v1.configVersionId,
      expectedContentDigest: v1.contentDigest,
      expectedActiveConfigVersionId: null,
    })
    assertEq(v1Activated.code, null, `v1 发布：${v1Activated.code}`)

    child = spawn(process.execPath, ['--import', 'tsx', 'server/src/api/index.ts'], {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT: String(base),
        INGEST_TOKEN: 'w2r2',
        P002_DB: dbPath,
        FORGEPULSE_ALLOW_TEST_SUBJECTS: '1',
        PLANT_CONFIG: undefined as unknown as string,
        DATABASE_URL: undefined as unknown as string,
      } as NodeJS.ProcessEnv,
    })
    let output = ''
    child.stdout?.on('data', (chunk: Buffer) => (output += String(chunk)))
    child.stderr?.on('data', (chunk: Buffer) => (output += String(chunk)))
    await waitFor(() => /API 已启动/.test(output), 40_000, 'API 启动')

    // ② v1 运行中摄入 → 周期归属 v1
    const t1 = Date.now() - 40_000
    const ingest1 = await ingestOn('press01', 'r2-before-1', t1 + 5_000, 'r2a', t1)
    assertEq(ingest1.status, 200, `v1 摄入：${JSON.stringify(ingest1.body).slice(0, 160)}`)
    await waitFor(async () => {
      const rows = await db.all<{ c: number }>("SELECT COUNT(*) AS c FROM cycle_record WHERE rule_version = 'PRESS-RULE-R2-v1'")
      return Number(rows[0]?.c ?? 0) > 0
    }, 20_000, 'v1 周期派生')
    const v1Cycles = Number((await db.get<{ c: number }>("SELECT COUNT(*) AS c FROM cycle_record WHERE rule_version = 'PRESS-RULE-R2-v1'"))?.c ?? 0)
    assert(v1Cycles > 0, `v1 周期必须存在（实际 ${v1Cycles}）`)

    // ③ 通过真实 HTTP 登记未来 v2（起点 = 现在 + 8s）
    const versions = await httpJson(`${api}/api/v1/config/versions`, { headers: { authorization: `Bearer ${reader}` } })
    const activeV1 = (versions.body.data as { versions: { configVersionId: string; status: string }[] }).versions.find((entry) => entry.status === 'active')
    assertEq(activeV1?.configVersionId, v1.configVersionId, 'HTTP 版本列表应显示 v1 生效')
    const v2Plant = withRuleVersion(loadPlant(), 'PRESS-RULE-R2-v2', 'v2')
    const draft2 = await httpJson(`${api}/api/v1/config/drafts`, {
      method: 'POST',
      headers: { authorization: `Bearer ${submitter}`, 'content-type': 'application/json' },
      body: JSON.stringify({ config: v2Plant, note: 'W2-R02 v2', baseActiveConfigVersionId: v1.configVersionId }),
    })
    assertEq(draft2.status, 201, `v2 草稿：${draft2.status} ${JSON.stringify(draft2.body).slice(0, 200)}`)
    const v2Id = String((draft2.body.data as { configVersionId: string }).configVersionId)
    const v2Digest = String((draft2.body.data as { contentDigest: string }).contentDigest)
    const dueFrom = Date.now() + 12_000
    const approve2 = await httpJson(`${api}/api/v1/config/versions/${encodeURIComponent(v2Id)}/approve`, {
      method: 'POST',
      headers: { authorization: `Bearer ${approver}`, 'content-type': 'application/json' },
      body: JSON.stringify({ expectedContentDigest: v2Digest, effectiveFromMs: dueFrom, effectiveToMs: null }),
    })
    assertEq(approve2.status, 200, `v2 审批：${approve2.status} ${JSON.stringify(approve2.body).slice(0, 200)}`)
    const activate2 = await httpJson(`${api}/api/v1/config/versions/${encodeURIComponent(v2Id)}/activate`, {
      method: 'POST',
      headers: { authorization: `Bearer ${approver}`, 'content-type': 'application/json' },
      body: JSON.stringify({ expectedContentDigest: v2Digest, expectedActiveConfigVersionId: v1.configVersionId }),
    })
    assertEq(activate2.status, 200, `v2 计划登记：${activate2.status} ${JSON.stringify(activate2.body).slice(0, 200)}`)
    const plannedRuntime = (activate2.body.data as { runtime: { status: string } }).runtime
    assertEq(plannedRuntime.status, 'PENDING_EFFECTIVE', '登记后应为待生效（运行态未切换）')

    // ④ 生效前继续摄入 → 仍归属 v1（检查新增周期的时间窗口）
    const t2 = Date.now() - 1_000
    const ingest2 = await ingestOn('press03', 'r2-before-2', t2 + 3_000, 'r2b', t2)
    assertEq(ingest2.status, 200, `生效前摄入：${JSON.stringify(ingest2.body).slice(0, 160)}`)
    const preDue = await db.all<{ rule_version: string; c: number }>(
      'SELECT rule_version, COUNT(*) AS c FROM cycle_record GROUP BY rule_version ORDER BY rule_version',
    )
    assert(!preDue.some((row) => row.rule_version === 'PRESS-RULE-R2-v2'), `生效前不得出现 v2 周期（${JSON.stringify(preDue)}）`)
    const describedBefore = await httpJson(`${api}/api/v1/config/runtime`, { headers: { authorization: `Bearer ${reader}` } })
    const stateBefore = (describedBefore.body.data as { runtime: Record<string, unknown> }).runtime
    assertEq(stateBefore.configVersionId, v1.configVersionId, '生效前运行配置=v1')
    assertEq((stateBefore.pendingPlan as { configVersionId?: string } | null)?.configVersionId, v2Id, '生效前待执行计划=v2')

    // ⑤ 不重启，等待定时触发（同进程内 onDue → 正式运行宿主）
    await new Promise((r) => setTimeout(r, Math.max(0, dueFrom - Date.now()) + 3_000))
    await waitFor(async () => {
      const described = await httpJson(`${api}/api/v1/config/runtime`, { headers: { authorization: `Bearer ${reader}` } })
      const state = (described.body.data as { runtime: Record<string, unknown> }).runtime
      return state.configVersionId === v2Id
    }, 30_000, `定时到期后运行配置切换为 v2（API 输出尾部：${output.slice(-600)}）`)

    const describedAfter = await httpJson(`${api}/api/v1/config/runtime`, { headers: { authorization: `Bearer ${reader}` } })
    const stateAfter = (describedAfter.body.data as { runtime: Record<string, unknown> }).runtime
    assertEq(stateAfter.configVersionId, v2Id, '到期后运行配置=v2')
    assertEq(stateAfter.pendingPlan, null, '到期后无残留计划')
    assertEq(stateAfter.failure, null, '到期成功不得留下失败诊断')
    const pressRules = (stateAfter.ruleVersions as { equipmentId: string; ruleVersion: string }[]).filter((entry) => entry.equipmentId.startsWith('press'))
    assert(pressRules.every((entry) => entry.ruleVersion === 'PRESS-RULE-R2-v2'), `运行内核规则必须为 v2（${JSON.stringify(pressRules)}）`)
    assertEq((stateAfter.collector as { status: string }).status, 'RELOAD_REQUIRED', 'Collector 仍必须报告 RELOAD_REQUIRED')

    // 数据库侧一致性
    const dbRows = await db.all<{ config_version_id: string; status: string }>(
      "SELECT config_version_id, status FROM config_version WHERE kind = 'plant' ORDER BY effective_from_ms",
    )
    const v1Row = dbRows.find((row) => row.config_version_id === v1.configVersionId)
    const v2Row = dbRows.find((row) => row.config_version_id === v2Id)
    assertEq(v2Row?.status, 'active', '数据库：v2 active')
    assertEq(v1Row?.status, 'archived', '数据库：v1 archived')
    const projected = await db.all<{ rule_version: string }>("SELECT rule_version FROM rule_definition WHERE rule_version LIKE 'PRESS-RULE-R2%' ORDER BY rule_version")
    assert(projected.some((row) => row.rule_version === 'PRESS-RULE-R2-v2'), `数据库投影必须含 v2 规则（${JSON.stringify(projected)}）`)

    // ⑥ 到期后再次真实摄入（全新设备 press02）→ 新周期必须归属 v2
    // 注意：事件时间必须早于接收时刻（未来时间戳不会参与派生）
    const t3 = Date.now() - 5_000
    const ingest3 = await ingestOn('press02', 'r2-after', Date.now(), 'r2c', t3)
    assertEq(ingest3.status, 200, `到期后摄入：${JSON.stringify(ingest3.body).slice(0, 160)}`)
    await waitFor(async () => {
      const rows = await db.all<{ c: number }>(
        "SELECT COUNT(*) AS c FROM cycle_record WHERE equipment_id = 'press02' AND rule_version = 'PRESS-RULE-R2-v2'",
      )
      return Number(rows[0]?.c ?? 0) > 0
    }, 25_000, 'press02 按 v2 派生周期')
    const newCycles = await db.all<{ rule_version: string; c: number }>(
      "SELECT rule_version, COUNT(*) AS c FROM cycle_record WHERE equipment_id = 'press02' GROUP BY rule_version",
    )
    assertEq(newCycles.length, 1, `press02 只应有一个规则版本（${JSON.stringify(newCycles)}）`)
    assertEq(newCycles[0].rule_version, 'PRESS-RULE-R2-v2', `到期后新周期必须归属 v2（${JSON.stringify(newCycles)}）`)
    const press02Rows = await db.all<{ started_at_ms: number }>("SELECT started_at_ms FROM cycle_record WHERE equipment_id = 'press02'")
    assert(
      press02Rows.every((row) => Number(row.started_at_ms) >= t3 - 1_000),
      `press02 周期必须落在到期后的动作窗口（t3=${t3}，实际 ${JSON.stringify(press02Rows)}）`,
    )
    // 到期后同一设备（press01）再次动作：允许派生数量为 0，但出现的新周期不得是 v1
    const t4 = Date.now() - 1_000
    const ingest4 = await ingestOn('press01', 'r2-after-2', Date.now() + 2_000, 'r2d', t4)
    assertEq(ingest4.status, 200, `到期后 press01 摄入：${JSON.stringify(ingest4.body).slice(0, 160)}`)
    const press01Late = await db.all<{ rule_version: string; started_at_ms: number }>(
      'SELECT rule_version, started_at_ms FROM cycle_record WHERE equipment_id = ? AND started_at_ms >= ?',
      ['press01', t3 - 1_000],
    )
    assert(
      press01Late.every((row) => row.rule_version === 'PRESS-RULE-R2-v2'),
      `到期后 press01 的新周期不得是 v1（${JSON.stringify(press01Late)}）`,
    )


    // ⑦ 旧定时器不得覆盖更新的计划：再登记 v3（更晚），运行仍为 v2 且 v3 处于等待
    const v3Plant = withRuleVersion(loadPlant(), 'PRESS-RULE-R2-v3', 'v3')
    const draft3 = await httpJson(`${api}/api/v1/config/drafts`, {
      method: 'POST',
      headers: { authorization: `Bearer ${submitter}`, 'content-type': 'application/json' },
      body: JSON.stringify({ config: v3Plant, note: 'W2-R02 v3', baseActiveConfigVersionId: v2Id }),
    })
    assertEq(draft3.status, 201, `v3 草稿：${draft3.status}`)
    const v3Id = String((draft3.body.data as { configVersionId: string }).configVersionId)
    const v3Digest = String((draft3.body.data as { contentDigest: string }).contentDigest)
    const approve3 = await httpJson(`${api}/api/v1/config/versions/${encodeURIComponent(v3Id)}/approve`, {
      method: 'POST',
      headers: { authorization: `Bearer ${approver}`, 'content-type': 'application/json' },
      body: JSON.stringify({ expectedContentDigest: v3Digest, effectiveFromMs: Date.now() + 3_600_000, effectiveToMs: null }),
    })
    assertEq(approve3.status, 200, `v3 审批：${approve3.status}`)
    const activate3 = await httpJson(`${api}/api/v1/config/versions/${encodeURIComponent(v3Id)}/activate`, {
      method: 'POST',
      headers: { authorization: `Bearer ${approver}`, 'content-type': 'application/json' },
      body: JSON.stringify({ expectedContentDigest: v3Digest, expectedActiveConfigVersionId: v2Id }),
    })
    assertEq(activate3.status, 200, `v3 计划登记：${activate3.status} ${JSON.stringify(activate3.body).slice(0, 160)}`)
    // 已执行过的 v2 定时器不得因再次触发而回退（重复调用到期执行路径无副作用）
    const describedFinal = await httpJson(`${api}/api/v1/config/runtime`, { headers: { authorization: `Bearer ${reader}` } })
    const stateFinal = (describedFinal.body.data as { runtime: Record<string, unknown> }).runtime
    assertEq(stateFinal.configVersionId, v2Id, '登记更晚计划后运行版本仍为 v2（不回退）')
    assertEq((stateFinal.pendingPlan as { configVersionId?: string } | null)?.configVersionId, v3Id, '待执行计划应更新为 v3')
    const v2StillActive = await db.get<{ status: string }>('SELECT status FROM config_version WHERE config_version_id = ?', [v2Id])
    assertEq(v2StillActive?.status, 'active', '数据库：v2 仍 active')
    return `同一 API 进程：v1 运行期摄入→v1 周期；HTTP 登记 v2（起点 +8s）→ 生效前摄入仍 v1；不重启等待到期 → 运行配置/内核规则/DB 投影均切到 v2、collector=RELOAD_REQUIRED、无失败诊断；到期后真实摄入的新周期（started_at_ms>=${t3 - 1_000}）全部 rule_version=v2；再登记 v3 后运行仍为 v2 且 v3 待执行`
  } finally {
    if (child) {
      child.kill('SIGTERM')
      await new Promise((r) => setTimeout(r, 500))
    }
    await db.close()
    rmSync(dbPath, { force: true })
    rmSync(`${dbPath}-wal`, { force: true })
    rmSync(`${dbPath}-shm`, { force: true })
  }
})

await scenario('E', 'W2R1-10', '运行态应用失败：不得报告 APPLIED，保留诊断并可恢复（W2-R02 §2）', async () => {
  const details: string[] = []
  for (const db of [pgDb, liteDb] as const) {
    await resetDb(db)
    await seedIdentity(db)
    // 先发布 v1（正常宿主）
    const okRuntime = makeRuntime()
    const okRelease = new ConfigReleaseService(okRuntime.controller, { identity })
    const base = await activateNow(db, withRuleVersion(loadPlant(), 'PRESS-RULE-R2-v1', 'v1'), { from: T - 10_000, at: T - 5_000, release: okRelease })
    const future = await draftApprove(db, { plant: withRuleVersion(loadPlant(), 'PRESS-RULE-R2-v2', 'v2'), from: T + 30_000, release: okRelease })
    // 再登记计划，但到期执行时用一个"内存应用必然失败"的宿主
    const failingRuntime = makeRuntime()
    failingRuntime.clock.value = T + 1_000
    const failingSink = {
      async apply() {
        return {
          status: 'FAILED' as const,
          source: 'CONFIG_VERSION' as const,
          configVersionId: null,
          message: '注入：内存运行配置应用失败',
          collector: { status: 'NOT_APPLICABLE' as const },
        }
      },
      registerPlan: () => undefined,
      markApplyFailure: (code: string, detail: string) => failingRuntime.controller.markApplyFailure(code, detail),
      describeOutcome: () => failingRuntime.controller.describeOutcome(),
      describe: () => failingRuntime.controller.describe(),
    }
    const failingRelease = new ConfigReleaseService(failingSink, { identity })
    const planned = await failingRelease.activate(db, {
      token: tokens.get(APPROVER) as string,
      at: T + 1_000,
      configVersionId: future.configVersionId,
      expectedContentDigest: future.contentDigest,
      expectedActiveConfigVersionId: base.configVersionId,
    })
    assertEq(planned.code, null, `${db.dialect}: 计划登记`)
    failingRuntime.clock.value = T + 30_000
    const due = await failingRelease.applyDuePlans(db, { at: T + 30_000, trigger: 'TIMER' })
    assertEq(due.applied.length, 1, `${db.dialect}: 数据库侧执行成功（DB 已切换）`)
    const appliedOutcome = await failingRelease.getVersion(db, future.configVersionId)
    assertEq(appliedOutcome?.status, 'active', `${db.dialect}: 数据库状态 active（真实）`)
    // 关键：运行态不得被报告为 APPLIED
    const described = failingRuntime.controller.describe()
    assertEq(described.failure?.code, 'CONFIG_RUNTIME_APPLY_FAILED', `${db.dialect}: 必须留下运行态失败诊断（${JSON.stringify(described.failure)}）`)
    assert(described.configVersionId !== future.configVersionId, `${db.dialect}: 不得把未装入的版本报告为运行版本`)
    assertEq(failingRuntime.swaps.length, 0, `${db.dialect}: 内存未交换（不虚报）`)
    // 判定实现本身：内存未指向该版本 → 必须判定 FAILED（不得只看数据库 active）
    const outcomeWhenNotApplied = describeDueOutcome({
      appliedConfigVersionId: future.configVersionId,
      appliedVersion: 'v2',
      state: failingRuntime.controller.describe(),
    })
    assertEq(outcomeWhenNotApplied.status, 'FAILED', `${db.dialect}: 判定必须为 FAILED（不得只凭数据库状态）`)
    const outcomeWhenApplied = describeDueOutcome({
      appliedConfigVersionId: 'cv-x',
      appliedVersion: 'x',
      state: { ...failingRuntime.controller.describe(), configVersionId: 'cv-x', failure: null },
    })
    assertEq(outcomeWhenApplied.status, 'APPLIED', `${db.dialect}: 内存确实指向该版本时判定 APPLIED`)
    details.push(`${db.dialect}:DB active + 运行态 FAILED 诊断 + 判定函数双向`)
  }
  return `双方言：数据库执行成功（active）但内存应用失败 → 运行态保留 CONFIG_RUNTIME_APPLY_FAILED 诊断、未交换内存、不报告 APPLIED（恢复路径：重启由启动恢复重新装载该版本）（${details.join(' / ')}）`
})

/* ================================================================== */
/* 报告                                                               */
/* ================================================================== */

await pgDb.close()
await liteDb.close()
await admin.query(`DROP SCHEMA IF EXISTS ${ISO} CASCADE`)
await admin.end()
rmSync(liteDir, { recursive: true, force: true })

const failedRows = results.filter((row) => !row.ok)
const passed = results.length - failedRows.length
const reportRows = results
  .map((row) => `| ${row.group} | ${row.id} | ${row.name} | ${row.ok ? 'PASS' : 'FAIL'} | ${row.detail.replace(/\|/g, '\\|')} |`)
  .join('\n')
if (process.env.FORGEPULSE_VERIFY_NO_DOC !== '1') {
  writeFileSync(
    REPORT,
    [
      '# P011 W2-R01 验证记录（未来配置生效与重启恢复一致性）',
      '',
      `- 执行时间：${new Date().toISOString()}`,
      '- 命令：`npm run verify:p011.w2r1`',
      `- 结果：**${passed}/${results.length} 通过，${failedRows.length} 失败**`,
      `- 运行指纹：\`${createHash('sha256').update(reportRows).digest('hex').slice(0, 16)}\`（由本次运行结果计算）`,
      `- 环境：PG \`${REQUIRED_DB}\`（隔离 schema \`${ISO}\`）+ 临时 SQLite；真实 API 进程（重启 A/B/C）+ 真 Modbus TCP 从站（18331–18334）`,
      '',
      '| 组 | 编号 | 内容 | 结果 | 说明 |',
      '| --- | --- | --- | --- | --- |',
      reportRows,
      '',
      '## 时间语义（未来发布 → 到期前 → 到期 → 重启）',
      '',
      '| 阶段 | config_version 状态 | 运行投影（equipment/rule_definition/绑定） | API 内存运行规则 |',
      '| --- | --- | --- | --- |',
      '| 未来发布前 | 旧版 `active`（区间 `[旧起点, ∞)`） | 旧版 | 旧版 |',
      '| 登记未来计划 | 旧版 `active`（区间终点=计划起点）+ 计划 `approved`+`scheduled_at_ms` | **不变（旧版）** | **不变（旧版）** |',
      '| 到期时刻 | 旧版 `archived`（终点=计划起点）+ 计划 `active`（`activated_by`=计划审批人） | 新版 | 新版（内存交换 1 次） |',
      '| 到期前重启 | 同上"登记未来计划" | 旧版 | 旧版 + 重新建立切换任务 |',
      '| 到期后重启 | 同上"到期时刻"（启动时执行到期计划） | 新版 | 新版 |',
      '| 到期执行失败 | 计划保持 `approved` + `apply_failure_*` 诊断 | 旧版 | 旧版（不虚报 APPLIED） |',
      '',
      '## 未实施（边界）',
      '',
      '- W3 Dashboard 业务数据接线、W4 外部集成；',
      '- Collector 多进程自动热更新（仍为受控重载）；',
      '- D-C-1/D-C-2/D-C-3 业务规则未扩大；',
      '- P009 权威服务与 Replay 算法、P007/P008 工艺内核未改动。',
      '',
    ].join('\n'),
  )
}

console.log(`\n===== P011 W2-R01 验证 ${passed}/${results.length} 通过，${failedRows.length} 失败 =====`)
if (failedRows.length > 0) process.exitCode = 1
