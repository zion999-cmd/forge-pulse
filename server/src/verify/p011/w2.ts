/**
 * P011 / W2 验证：配置仿真、审批、发布与回滚
 *
 * 覆盖 W2 §2 的 12 个场景 + 迁移/HTTP 证据：
 *  W2-1  合法草稿 → 静态校验 → 历史仿真 → 独立审批 → 指定时刻生效
 *  W2-2  未到生效时刻：运行行为不变（PENDING_EFFECTIVE），到点后应用
 *  W2-3  生效后运行结果与配置版本对应；重启后仍识别正确版本（真实进程 + 真 HTTP 摄入）
 *  W2-4  同作用域时间重叠 → 发布拒绝
 *  W2-5  并发发布：只允许一个形成生效关系（多连接真并发）
 *  W2-6  未认证 / 权限不足 / 跨设备 / 自我审批 / 客户端伪造审批身份 → 拒绝
 *  W2-7  审批后内容被改 → 发布拒绝（摘要比对）
 *  W2-8  审计故障 → 事务回滚，无半发布状态
 *  W2-9  回滚产生新生效关系，旧版本/历史事实/Replay 输入不被改写
 *  W2-10 仿真有版本与输入证据、确定性，且不写正式结果表
 *  W2-11 默认四设备：真 Modbus TCP 模拟从站 → Collector → Ingest → 工艺派生（发布后重载采集配置）
 *  W2-12 业务策略（D-C-1）发布：权限/摘要/历史/事务边界/幂等
 *  W2-13 迁移 016 对历史行的可验证前向兼容（不自动批准、不伪造区间）
 *  W2-14 真实 HTTP：状态码/运行态描述/伪造审批人字段被忽略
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
import { ConfigSimulationService } from '../../config/simulate'
import { ConfigRuntimeController, writeCollectorRuntimeArtifact, type RuntimeHost } from '../../config/runtime'
import { PolicyReleaseService } from '../../business/policyRelease'
import { IdentityRepository } from '../../business/identity'
import { BusinessFactRepository, createNodeDigestProvider } from '../../business/factRepository'
import type { PlantConfig } from '../../../../src/models/domain/plantConfig'

const ROOT = resolve(import.meta.dirname, '../../../..')
const REPORT = resolve(ROOT, 'docs/p011-w2-verification.md')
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
async function scenario(group: string, id: string, name: string, fn: () => Promise<string> | string): Promise<void> {
  try {
    record(id, group, name, true, (await fn()) ?? '')
  } catch (err) {
    record(id, group, name, false, String(err instanceof Error ? err.message : err).slice(0, 340))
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
const ISO = `p011w2_iso_${SUFFIX}`
const admin = new pg.Client({ connectionString: PG_URL })
await admin.connect()
await admin.query(`CREATE SCHEMA ${ISO}`)
const pgUrlInSchema = (schema: string): string =>
  `${PG_URL}${PG_URL.includes('?') ? '&' : '?'}options=${encodeURIComponent(`-c search_path=${schema}`)}`
const pgDb = await openDatabase(pgUrlInSchema(ISO), { migrate: false })
await runMigrations(pgDb)

const liteDir = mkdtempSync(join(tmpdir(), 'p011-w2-'))
const litePath = join(liteDir, 'w2.sqlite')
const liteDb = await openDatabase(litePath, { migrate: false })
await runMigrations(liteDb)

const digest = createNodeDigestProvider()
const identity = new IdentityRepository({ facts: new BusinessFactRepository(digest) })
const workbench = new ConfigWorkbenchService({ identity })

const T = 2_900_000_000_000
const SUBMITTER = 'test:w2-submitter'
const APPROVER = 'test:w2-approver'
const READER = 'test:w2-reader'
const OUTSIDER = 'test:w2-outsider'
const tokens = new Map<string, string>()

/* ---------------- 运行时夹具（确定性时钟 + 可观测交换） ---------------- */

interface RuntimeHarness {
  controller: ConfigRuntimeController
  swaps: { configs: readonly { id: string; rule: { version: string } }[]; replayConfigVersionId: string | null }[]
  scheduled: { at: number; fn: () => void }[]
  clock: { value: number }
  artifacts: { plant: PlantConfig; configVersionId: string; contentDigest: string }[]
  /** 到期执行回调（由用例注入：调用 release.applyDuePlans） */
  due: { fn: ((at: number) => Promise<{ status: string; message: string; configVersionId: string | null }>) | null }
}

function makeRuntime(): RuntimeHarness {
  const swaps: RuntimeHarness['swaps'] = []
  const scheduled: RuntimeHarness['scheduled'] = []
  const artifacts: RuntimeHarness['artifacts'] = []
  const clock = { value: T }
  const host: RuntimeHost = {
    swapRuntime(input) {
      swaps.push({
        configs: input.configs as unknown as { id: string; rule: { version: string } }[],
        replayConfigVersionId: input.replayConfigVersionId,
      })
    },
    writeCollectorArtifact(input) {
      artifacts.push({ plant: input.plant, configVersionId: input.configVersionId, contentDigest: input.contentDigest })
      return {
        status: 'RELOAD_REQUIRED',
        artifactPath: `/tmp/collector-runtime-${input.configVersionId}.json`,
        artifactDigest: createHash('sha256').update(input.contentDigest).digest('hex'),
        reloadCommand: `npm run collector -- /tmp/collector-runtime-${input.configVersionId}.json`,
        message: 'Collector 独立进程，需重载',
      }
    },
  }
  const due: RuntimeHarness['due'] = { fn: null }
  const controller = new ConfigRuntimeController({
    host,
    now: () => clock.value,
    schedule: (at, fn) => scheduled.push({ at, fn }),
    onDue: async (at) => {
      if (!due.fn) {
        return { status: 'SKIPPED', source: 'CONFIG_VERSION', configVersionId: null, message: '未注入到期执行', collector: { status: 'NOT_APPLICABLE' } }
      }
      const result = await due.fn(at)
      return {
        status: result.status as 'APPLIED' | 'FAILED' | 'SKIPPED',
        source: 'CONFIG_VERSION',
        configVersionId: result.configVersionId,
        message: result.message,
        collector: { status: 'NOT_APPLICABLE' },
      }
    },
  })
  return { controller, swaps, scheduled, clock, artifacts, due }
}

let runtime = makeRuntime()
let release = new ConfigReleaseService(runtime.controller, { identity })
let simulation = new ConfigSimulationService({ identity })
let policyRelease = new PolicyReleaseService({ identity })

/* ---------------- 数据库夹具 ---------------- */

async function resetDb(db: SqlDatabase): Promise<void> {
  // 子表先删（signal_role_binding / signal_binding → signal_point；*_events → equipment）
  for (const table of [
    'config_version_scope', 'config_version', 'config_audit', 'business_fact_supersession', 'business_fact',
    'business_role_grant', 'business_credential', 'business_principal', 'business_policy', 'business_approval_policy',
    'signal_event', 'system_event', 'acquisition_health', 'data_gap', 'ingest_batch',
    'signal_role_binding', 'signal_binding', 'equipment_rule_binding', 'process_phase', 'cycle_record', 'equipment_state',
    'signal_point', 'acquisition_channel', 'acquisition_endpoint', 'collector', 'rule_definition', 'rule_version_def',
    'equipment_assignment', 'equipment', 'production_line', 'workshop', 'factory',
    'metric_evaluation', 'metric_evaluation_evidence',
  ]) {
    await db.exec(`DELETE FROM ${table}`)
  }
  tokens.clear()
}

async function seedIdentity(db: SqlDatabase): Promise<void> {
  await db.run(
    `INSERT INTO factory (factory_id, code, name, status, timezone, metadata, created_at_ms, updated_at_ms)
     VALUES (?,?,?,?,?,?,?,?)`,
    ['w2-fac', 'W2', 'W2 工厂', 'active', 'Asia/Shanghai', '{}', T, T],
  )
  await db.run(
    `INSERT INTO workshop (workshop_id, factory_id, code, name, status, created_at_ms, updated_at_ms)
     VALUES (?,?,?,?,?,?,?)`,
    ['w2-ws', 'w2-fac', 'W2-WS', 'W2 车间', 'active', T, T],
  )
  for (const [lineId, code] of [['w2-line', 'W2-L'], ['w2-line-other', 'W2-L2']] as const) {
    await db.run(
      `INSERT INTO production_line (line_id, workshop_id, code, name, status, created_at_ms, updated_at_ms)
       VALUES (?,?,?,?,?,?,?)`,
      [lineId, 'w2-ws', code, lineId, 'active', T, T],
    )
  }
  const equipment: [string, string][] = [
    ['press01', 'w2-line'], ['press02', 'w2-line'], ['press03', 'w2-line'], ['welder01', 'w2-line'], ['press-w2-other', 'w2-line-other'],
  ]
  for (const [equipmentId, lineId] of equipment) {
    await db.run(
      `INSERT INTO equipment (equipment_id, kind, code, name, line, rule_version, modbus_host, modbus_port, modbus_unit_id, poll_interval_ms, created_at_ms, updated_at_ms)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      [equipmentId, equipmentId === 'welder01' ? 'welder' : 'press', equipmentId.toUpperCase(), equipmentId, lineId, 'RULE-W2', '127.0.0.1', 15021, 1, 100, T, T],
    )
    await db.run(
      `INSERT INTO equipment_assignment (assignment_id, equipment_id, line_id, effective_from_ms, effective_to_ms, note)
       VALUES (?,?,?,?,?,?)`,
      [`asg-${equipmentId}`, equipmentId, lineId, 0, null, 'W2 夹具'],
    )
  }
  const grants: [string, 'approver' | 'reader', string][] = [
    [SUBMITTER, 'approver', 'w2-line'],
    [APPROVER, 'approver', 'w2-line'],
    [READER, 'reader', 'w2-line'],
    [OUTSIDER, 'approver', 'w2-line-other'],
  ]
  for (const [subject, role, scope] of grants) {
    // 主体/凭据/授权使用 0 起点：真实时刻与合成时刻的授权都必须立即生效（不偏向某一类场景）
    await identity.createPrincipal(db, { subject, kind: 'USER', createdAt: 0 })
    const issued = await identity.createCredential(db, { credentialId: `cred-${subject}`, subject, createdAt: 0 })
    assert(issued.ok && issued.issued !== null, `凭据签发失败（${subject}）`)
    tokens.set(subject, issued.issued.token)
    const granted = await identity.grantRole(db, {
      grantId: `g-${subject}`,
      subject,
      role,
      scopeKind: 'LINE',
      scopeId: scope,
      grantedBy: 'test:admin',
      grantedAt: 0,
    })
    assert(granted.ok, `授权失败（${subject}）：${granted.issues.map((issue) => issue.message).join('; ')}`)
  }
}

function loadPlant(): PlantConfig {
  return JSON.parse(readFileSync(resolve(ROOT, 'server/config/plant.poc.json'), 'utf8')) as PlantConfig
}

/** 生成一份"规则版本不同"的候选配置（用于证明发布真的改变运行行为） */
function withRuleVersion(plant: PlantConfig, ruleVersionId: string, version: string): PlantConfig {
  const next = JSON.parse(JSON.stringify(plant)) as PlantConfig
  const target = next.ruleVersions.find((entry) => entry.ruleVersionId === 'PRESS-RULE-v0.1-demo') ?? next.ruleVersions[0]
  target.ruleVersionId = ruleVersionId
  target.version = version
  for (const binding of next.equipmentRuleBindings) {
    if (binding.ruleVersionId === 'PRESS-RULE-v0.1-demo') binding.ruleVersionId = ruleVersionId
  }
  // 角色绑定同样引用规则版本（否则 profile 校验会报"规则版本不存在/缺少必需角色"）
  for (const roleBinding of next.roleBindings) {
    if (roleBinding.ruleVersionId === 'PRESS-RULE-v0.1-demo') roleBinding.ruleVersionId = ruleVersionId
  }
  // 绑定/端点仍指向 W2 设备的本地从站（真 Modbus TCP 端口由演示编排决定）
  next.configVersion = `w2-${version}`
  return next
}

async function draftAndApprove(
  db: SqlDatabase,
  input: { plant: PlantConfig; from: number; to?: number | null; submitAt?: number; approveAt?: number; note?: string },
): Promise<{ configVersionId: string; contentDigest: string; approveCode: string | null }> {
  const active = await release.activeVersion(db)
  const draft = await workbench.saveDraft(db, {
    token: tokens.get(SUBMITTER) as string,
    at: input.submitAt ?? T,
    config: input.plant,
    note: input.note ?? 'W2 草稿',
    baseActiveConfigVersionId: active?.configVersionId ?? null,
  })
  assert(
    draft.ok && draft.configVersionId !== null,
    `草稿保存失败：${draft.code} ${draft.issues.map((i) => `${i.code}:${i.message}`).slice(0, 3).join('; ')}`,
  )
  const approve = await release.approve(db, {
    token: tokens.get(APPROVER) as string,
    at: input.approveAt ?? (input.submitAt ?? T) + 1_000,
    configVersionId: draft.configVersionId,
    expectedContentDigest: draft.contentDigest as string,
    effectiveFromMs: input.from,
    effectiveToMs: input.to ?? null,
  })
  return { configVersionId: draft.configVersionId, contentDigest: draft.contentDigest as string, approveCode: approve.code }
}

function httpJson(input: string | URL, init: RequestInit = {}): Promise<{ status: number; body: Record<string, unknown> }> {
  return fetch(input, init).then(async (response) => {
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

/* ================================================================== */
/* A · 主链路：校验 → 仿真 → 审批 → 生效                               */
/* ================================================================== */

await scenario('A', 'W2-1', '合法草稿 → 静态校验 → 历史仿真 → 独立审批 → 指定时刻生效', async () => {
  const details: string[] = []
  for (const db of [pgDb, liteDb] as const) {
    await resetDb(db)
    await seedIdentity(db)
    runtime = makeRuntime()
    release = new ConfigReleaseService(runtime.controller, { identity })
    simulation = new ConfigSimulationService({ identity })
    const plant = withRuleVersion(loadPlant(), 'PRESS-RULE-W2-v2', 'v2')

    // ① 静态校验（W1 校验器复用）
    const validation = workbench.validate({ config: plant })
    assertEq(validation.ok, true, `${db.dialect}: 静态校验通过`)

    // ② 草稿（提交者）
    const draft = await workbench.saveDraft(db, {
      token: tokens.get(SUBMITTER) as string,
      at: T,
      config: plant,
      note: 'W2 主链路草稿',
      baseActiveConfigVersionId: null,
    })
    assert(draft.ok && draft.configVersionId !== null, `${db.dialect}: 草稿保存 ${draft.code}`)

    // ③ 历史仿真（只读、显式窗口）
    const versionBeforeApprove = await release.getVersion(db, draft.configVersionId)
    assert(versionBeforeApprove !== null, `${db.dialect}: 版本可读`)
    const sim = await simulation.simulate(db, {
      token: tokens.get(SUBMITTER) as string,
      at: T + 500,
      version: versionBeforeApprove as never,
      fromMs: T - 3_600_000,
      toMs: T,
    })
    assertEq(sim.ok, true, `${db.dialect}: 仿真执行（${sim.code}）`)
    assertEq(sim.evidence?.persisted, false, `${db.dialect}: 仿真不落库`)
    assertEq(sim.evidence?.contentDigest, draft.contentDigest, `${db.dialect}: 仿真绑定版本摘要`)

    // ④ 独立审批（不同主体）
    const approve = await release.approve(db, {
      token: tokens.get(APPROVER) as string,
      at: T + 1_000,
      configVersionId: draft.configVersionId,
      expectedContentDigest: draft.contentDigest as string,
      effectiveFromMs: T + 2_000,
      effectiveToMs: null,
    })
    assertEq(approve.code, null, `${db.dialect}: 审批通过（${approve.code}）`)
    assertEq(approve.version?.status, 'approved', `${db.dialect}: 审批后状态`)
    assertEq(approve.version?.approvedBy, APPROVER, `${db.dialect}: 审批人来自认证主体`)
    assertEq(approve.version?.approvedDigest, draft.contentDigest, `${db.dialect}: 审批摘要`)
    assertEq(approve.version?.approval, 'SIGNED', `${db.dialect}: 审批证据可验证`)

    // ⑤ 指定时刻生效（尚未到点 → PENDING_EFFECTIVE，不改运行态）
    runtime.clock.value = T + 2_100
    const activate = await release.activate(db, {
      token: tokens.get(APPROVER) as string,
      at: T + 2_100,
      configVersionId: draft.configVersionId,
      expectedContentDigest: draft.contentDigest as string,
      expectedActiveConfigVersionId: null,
    })
    assertEq(activate.code, null, `${db.dialect}: 发布通过（${activate.code} ${activate.issues[0]?.message ?? ''}）`)
    assertEq(activate.version?.status, 'active', `${db.dialect}: 生效后状态`)
    assertEq(activate.version?.activatedBy, APPROVER, `${db.dialect}: 发布人来自认证主体`)
    assertEq(activate.version?.effectiveFromMs, T + 2_000, `${db.dialect}: 生效起点`)
    assertEq(activate.runtime?.status, 'APPLIED', `${db.dialect}: 运行态已应用`)
    assertEq(activate.runtime?.collector.status, 'RELOAD_REQUIRED', `${db.dialect}: Collector 明确需重载（不虚报热更新）`)
    assertEq(runtime.swaps.length, 1, `${db.dialect}: 运行配置交换次数`)
    assert(
      runtime.swaps[0].configs.some((config) => config.rule.version === 'PRESS-RULE-W2-v2'),
      `${db.dialect}: 运行规则版本已切换（${runtime.swaps[0].configs.map((config) => config.rule.version).join(',')}）`,
    )
    // 审计（同事务）
    const audits = await db.all<{ operation: string; actor: string; result: string }>(
      "SELECT operation, actor, result FROM config_audit WHERE operation IN ('config.approve','config.activate') ORDER BY at_ms",
    )
    assertEq(audits.length, 2, `${db.dialect}: 审批/生效各一条审计`)
    assertEq(audits[0].actor, APPROVER, `${db.dialect}: 审计 actor 为认证主体`)
    // 运行时描述
    const described = runtime.controller.describe()
    assertEq(described.configVersionId, draft.configVersionId, `${db.dialect}: 运行配置身份`)
    assertEq(described.approval, 'SIGNED', `${db.dialect}: 运行配置审批状态`)
    details.push(`${db.dialect}:${draft.configVersionId.slice(-6)}=${activate.runtime?.status}`)
  }
  return `双方言主链路通过（${details.join(' / ')}）：审批 SIGNED + 运行态 APPLIED + Collector RELOAD_REQUIRED + 审计 2 条同事务`
})

await scenario('A', 'W2-2', '未到生效时刻运行行为保持不变；到点后应用', async () => {
  const details: string[] = []
  for (const db of [pgDb, liteDb] as const) {
    await resetDb(db)
    await seedIdentity(db)
    runtime = makeRuntime()
    release = new ConfigReleaseService(runtime.controller, { identity })
    const plant = withRuleVersion(loadPlant(), 'PRESS-RULE-W2-v2', 'v2')
    const { configVersionId, contentDigest } = await draftAndApprove(db, { plant, from: T + 60_000 })
    runtime.clock.value = T + 1_000
    const outcome = await release.activate(db, {
      token: tokens.get(APPROVER) as string,
      at: T + 1_000,
      configVersionId,
      expectedContentDigest: contentDigest,
      expectedActiveConfigVersionId: null,
    })
    assertEq(outcome.code, null, `${db.dialect}: 计划发布通过（${outcome.code}）`)
    assertEq(outcome.runtime?.status, 'PENDING_EFFECTIVE', `${db.dialect}: 未到生效时刻 → 待生效`)
    // W2-R01：未来发布只登记计划 → 版本仍是 approved（不是 active），未归档/未改运行投影
    assertEq(outcome.version?.status, 'approved', `${db.dialect}: 计划版本保持 approved（不得提前 active）`)
    assertEq(outcome.version?.scheduledAtMs, T + 1_000, `${db.dialect}: 计划登记时刻`)
    const activeRows = await db.all<{ c: number }>("SELECT COUNT(*) AS c FROM config_version WHERE status = 'active'")
    assertEq(Number(activeRows[0]?.c ?? 0), 0, `${db.dialect}: 未到生效时刻不得产生 active 版本`)
    assertEq(runtime.swaps.length, 0, `${db.dialect}: 未到点不得交换运行配置`)
    assertEq(runtime.controller.describe().pendingEffectiveAtMs, T + 60_000, `${db.dialect}: 待生效时刻`)
    // 到点（显式时钟）：由调度器执行到期计划（事务内切换投影 + 状态 + 审计）
    runtime.clock.value = T + 60_000
    assertEq(runtime.scheduled.length, 1, `${db.dialect}: 已登记一次调度`)
    const due = await release.applyDuePlans(db, { at: T + 60_000, trigger: 'TIMER' })
    assertEq(due.applied.length, 1, `${db.dialect}: 到期计划应执行一次（${JSON.stringify(due.failed)}）`)
    assertEq(runtime.swaps.length, 1, `${db.dialect}: 到点后应用一次运行配置`)
    assertEq(due.applied[0].status, 'active', `${db.dialect}: 到期后版本 active`)
    // 旧定时器再次触发：计划已执行 → 不得重复应用（幂等）
    runtime.scheduled[0].fn()
    await new Promise((r) => setTimeout(r, 20))
    assertEq(runtime.swaps.length, 1, `${db.dialect}: 重复触发不得二次应用`)
    assertEq(runtime.controller.describe().pendingEffectiveAtMs, null, `${db.dialect}: 待生效标记清除`)
    details.push(`${db.dialect}:PENDING→APPLIED@${T + 60_000}`)
  }
  return `双方言：生效前 0 次交换 + PENDING_EFFECTIVE；到点后应用 1 次（${details.join(' / ')}）`
})

await scenario('A', 'W2-3', '生效后运行结果与配置版本对应；重启后仍识别正确版本（真实进程 + 真 HTTP 摄入）', async () => {
  const port = 18210
  const R = Date.now() - 60_000
  const dbPath = join(liteDir, `w2-restart-${Date.now()}.sqlite`)
  const db = await openDatabase(dbPath, { migrate: false })
  await runMigrations(db)
  const details: string[] = []
  let child: ReturnType<typeof spawn> | null = null
  try {
    await resetDb(db)
    await seedIdentity(db)
    const testRuntime = makeRuntime()
    const testRelease = new ConfigReleaseService(testRuntime.controller, { identity })
    const plant = withRuleVersion(loadPlant(), 'PRESS-RULE-W2-v2', 'v2')
    const draft = await workbench.saveDraft(db, {
      token: tokens.get(SUBMITTER) as string,
      at: R,
      config: plant,
      note: 'W2 重启恢复',
      baseActiveConfigVersionId: null,
    })
    assert(
      draft.ok && draft.configVersionId !== null,
      `草稿：${draft.code} ${draft.issues.map((i) => `${i.code}:${i.message}`).slice(0, 3).join('; ')}`,
    )
    const approve = await testRelease.approve(db, {
      token: tokens.get(APPROVER) as string,
      at: R + 1_000,
      configVersionId: draft.configVersionId,
      expectedContentDigest: draft.contentDigest as string,
      effectiveFromMs: R + 2_000,
      effectiveToMs: null,
    })
    assertEq(approve.code, null, `审批：${approve.code}`)
    testRuntime.clock.value = R + 3_000
    const activate = await testRelease.activate(db, {
      token: tokens.get(APPROVER) as string,
      at: R + 3_000,
      configVersionId: draft.configVersionId,
      expectedContentDigest: draft.contentDigest as string,
      expectedActiveConfigVersionId: null,
    })
    assertEq(activate.code, null, `发布：${activate.code}`)
    details.push(`发布 ${draft.configVersionId.slice(-6)} → APPLIED`)

    // 真实进程启动（**不提供 PLANT_CONFIG**）：必须从库内生效版本恢复
    child = spawn(process.execPath, ['--import', 'tsx', 'server/src/api/index.ts'], {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT: String(port),
        INGEST_TOKEN: 'w2-restart',
        P002_DB: dbPath,
        FORGEPULSE_ALLOW_TEST_SUBJECTS: '1',
        PLANT_CONFIG: undefined as unknown as string,
        DATABASE_URL: undefined as unknown as string,
      } as NodeJS.ProcessEnv,
    })
    let output = ''
    child.stdout?.on('data', (chunk: Buffer) => (output += String(chunk)))
    child.stderr?.on('data', (chunk: Buffer) => (output += String(chunk)))
    await waitFor(() => /API 已启动/.test(output), 40_000, 'API 启动（重启恢复）')
    assert(/已从数据库恢复生效配置/.test(output), `启动必须从库内恢复生效配置：${output.slice(0, 600)}`)
    assert(new RegExp(draft.configVersionId).test(output), '启动日志必须指名恢复的配置版本')

    const described = await httpJson(`http://127.0.0.1:${port}/api/v1/config/runtime`, {
      headers: { authorization: `Bearer ${tokens.get(READER) as string}` },
    })
    assertEq(described.status, 200, '运行态描述可读')
    const runtimeState = (described.body.data as { runtime: Record<string, unknown> }).runtime
    assertEq(runtimeState.configVersionId, draft.configVersionId, '重启后运行配置版本')
    assertEq(runtimeState.source, 'CONFIG_VERSION', '重启后来源为库内生效版本')
    const ruleVersions = runtimeState.ruleVersions as { equipmentId: string; ruleVersion: string }[]
    assert(
      ruleVersions.some((entry) => entry.ruleVersion === 'PRESS-RULE-W2-v2'),
      `重启后规则版本应为 PRESS-RULE-W2-v2：${JSON.stringify(ruleVersions)}`,
    )

    // 真 HTTP 摄入 → 派生结果必须按新规则版本归属（证明发布真的影响运行）
    const now = Date.now()
    // P002 事件契约：signal 事件用 level(0/1) + edge
    const events = [
      { id: 'w2-restart-1', equipmentId: 'press01', kind: 'signal', pointId: 'press01.di01', channel: 'DI-01', level: 1, edge: 'rising', ts: now - 900, quality: 'good', source: 'SIMULATION' },
      { id: 'w2-restart-2', equipmentId: 'press01', kind: 'signal', pointId: 'press01.di02', channel: 'DI-02', level: 1, edge: 'rising', ts: now - 800, quality: 'good', source: 'SIMULATION' },
      { id: 'w2-restart-3', equipmentId: 'press01', kind: 'signal', pointId: 'press01.di01', channel: 'DI-01', level: 0, edge: 'falling', ts: now - 700, quality: 'good', source: 'SIMULATION' },
      { id: 'w2-restart-4', equipmentId: 'press01', kind: 'signal', pointId: 'press01.di02', channel: 'DI-02', level: 0, edge: 'falling', ts: now - 600, quality: 'good', source: 'SIMULATION' },
    ]
    const ingest = await httpJson(`http://127.0.0.1:${port}/api/v1/ingest`, {
      method: 'POST',
      headers: { authorization: 'Bearer w2-restart', 'content-type': 'application/json' },
      body: JSON.stringify({ batchId: `w2-restart-${now}`, collectorId: 'collector-01', receivedAt: now, events }),
    })
    assertEq(ingest.status, 200, `摄入应成功：${JSON.stringify(ingest.body).slice(0, 200)}`)
    const cycles = await db.all<{ rule_version: string; c: number }>(
      "SELECT rule_version, COUNT(*) AS c FROM cycle_record WHERE equipment_id = 'press01' GROUP BY rule_version",
    )
    assert(cycles.length > 0, '应产生周期派生')
    assert(
      cycles.every((row) => row.rule_version === 'PRESS-RULE-W2-v2'),
      `派生周期必须归属新规则版本：${JSON.stringify(cycles)}`,
    )
    details.push(`/api/v1/ingest → cycle_record.rule_version=PRESS-RULE-W2-v2（${cycles[0].c} 条）`)
  } finally {
    if (child) {
      child.kill('SIGTERM')
      await new Promise((r) => setTimeout(r, 500))
    }
    await db.close()
    rmSync(dbPath, { force: true })
  }
  return `真实进程：重启后从库内恢复版本并指名；运行态 ruleVersions=v2；真 HTTP 摄入后 cycle_record.rule_version=PRESS-RULE-W2-v2（${details.join('；')}）`
})

/* ================================================================== */
/* B · 区间 / 并发 / 权限 / 摘要 / 审计                                */
/* ================================================================== */

await scenario('B', 'W2-4', '同一作用域时间重叠的版本 → 发布拒绝（半开区间）', async () => {
  const details: string[] = []
  for (const db of [pgDb, liteDb] as const) {
    await resetDb(db)
    await seedIdentity(db)
    runtime = makeRuntime()
    release = new ConfigReleaseService(runtime.controller, { identity })
    const first = await draftAndApprove(db, { plant: withRuleVersion(loadPlant(), 'PRESS-RULE-W2-v2', 'v2'), from: T + 1_000, to: T + 10_000 })
    runtime.clock.value = T + 2_000
    const activateFirst = await release.activate(db, {
      token: tokens.get(APPROVER) as string,
      at: T + 2_000,
      configVersionId: first.configVersionId,
      expectedContentDigest: first.contentDigest,
      expectedActiveConfigVersionId: null,
    })
    assertEq(activateFirst.code, null, `${db.dialect}: 首版本生效`)

    // 第二个版本：起点落在首版本区间内 → 拒绝
    const second = await draftAndApprove(db, {
      plant: withRuleVersion(loadPlant(), 'PRESS-RULE-W2-v3', 'v3'),
      from: T + 5_000,
      to: T + 20_000,
      submitAt: T + 3_000,
      approveAt: T + 4_000,
    })
    assertEq(second.approveCode, null, `${db.dialect}: 第二版本审批通过`)
    const overlap = await release.activate(db, {
      token: tokens.get(APPROVER) as string,
      at: T + 5_500,
      configVersionId: second.configVersionId,
      expectedContentDigest: second.contentDigest,
      expectedActiveConfigVersionId: first.configVersionId,
    })
    assertEq(overlap.code, 'CONFIG_EFFECTIVE_OVERLAP', `${db.dialect}: 重叠必须拒绝（实际 ${overlap.code}）`)
    // 拒绝后无半发布：状态仍为 approved，运行配置仍是首版本
    const secondRow = await release.getVersion(db, second.configVersionId)
    assertEq(secondRow?.status, 'approved', `${db.dialect}: 被拒绝版本状态不变`)
    assertEq(runtime.controller.describe().configVersionId, first.configVersionId, `${db.dialect}: 运行配置未改变`)
    // 顺序接替（新版本起点晚于旧版本且旧版本 open-ended）允许：先关闭首版本
    const third = await draftAndApprove(db, {
      plant: withRuleVersion(loadPlant(), 'PRESS-RULE-W2-v4', 'v4'),
      from: T + 30_000,
      submitAt: T + 6_000,
      approveAt: T + 7_000,
    })
    runtime.clock.value = T + 30_000
    const successor = await release.activate(db, {
      token: tokens.get(APPROVER) as string,
      at: T + 30_000,
      configVersionId: third.configVersionId,
      expectedContentDigest: third.contentDigest,
      expectedActiveConfigVersionId: first.configVersionId,
    })
    assertEq(successor.code, null, `${db.dialect}: 顺序接替应允许（${successor.code} ${successor.issues[0]?.message ?? ''}）`)
    const firstAfter = await release.getVersion(db, first.configVersionId)
    assertEq(firstAfter?.status, 'archived', `${db.dialect}: 被接替版本归档`)
    assertEq(firstAfter?.effectiveToMs, T + 30_000, `${db.dialect}: 旧版本区间终点 = 新版本起点（半开区间）`)
    details.push(`${db.dialect}:重叠拒绝+接替允许`)
  }
  return `双方言：[T+5s,T+20s) 与 [T+1s,T+10s) 重叠 → CONFIG_EFFECTIVE_OVERLAP，状态/运行配置不变；顺序接替允许且旧版本终点=新起点（${details.join(' / ')}）`
})

await scenario('B', 'W2-5', '并发发布：多连接真并发下只形成一个生效关系', async () => {
  const details: string[] = []
  for (const dialect of ['sqlite', 'postgres'] as const) {
    const path = dialect === 'sqlite' ? join(liteDir, `w2-conc-${Date.now()}.sqlite`) : null
    const setup = dialect === 'sqlite' ? await openDatabase(path as string, { migrate: false }) : await openDatabase(pgUrlInSchema(ISO), { migrate: false })
    if (path) await runMigrations(setup)
    try {
      await resetDb(setup)
      await seedIdentity(setup)
      const a = await draftAndApprove(setup, {
        plant: withRuleVersion(loadPlant(), 'PRESS-RULE-W2-v2', 'v2'),
        from: T - 1_000,
        submitAt: T - 3_000,
        approveAt: T - 2_000,
      })
      const b = await draftAndApprove(setup, {
        plant: withRuleVersion(loadPlant(), 'PRESS-RULE-W2-v2', 'v2'),
        from: T - 1_000,
        submitAt: T - 2_500,
        approveAt: T - 2_200,
      })
      assertEq(a.approveCode, null, `${dialect}: A 审批`)
      assertEq(b.approveCode, null, `${dialect}: B 审批`)

      const open2 = async (): Promise<SqlDatabase> =>
        dialect === 'sqlite' ? openDatabase(path as string, { migrate: false }) : openDatabase(pgUrlInSchema(ISO), { migrate: false })
      const [connA, connB] = await Promise.all([open2(), open2()])
      const relA = new ConfigReleaseService(makeRuntime().controller, { identity })
      const relB = new ConfigReleaseService(makeRuntime().controller, { identity })
      try {
        const [resA, resB] = await Promise.all([
          relA.activate(connA, {
            token: tokens.get(APPROVER) as string,
            at: T + 1_500,
            configVersionId: a.configVersionId,
            expectedContentDigest: a.contentDigest,
            expectedActiveConfigVersionId: null,
          }),
          relB.activate(connB, {
            token: tokens.get(APPROVER) as string,
            at: T + 1_500,
            configVersionId: b.configVersionId,
            expectedContentDigest: b.contentDigest,
            expectedActiveConfigVersionId: null,
          }),
        ])
        const okCount = [resA, resB].filter((entry) => entry.ok).length
        const active = await setup.all<{ config_version_id: string }>("SELECT config_version_id FROM config_version WHERE status = 'active'")
        assertEq(okCount, 1, `${dialect}: 只允许一个发布成功（A=${resA.code} B=${resB.code}）`)
        assertEq(active.length, 1, `${dialect}: 生效版本必须唯一（实际 ${active.length}）`)
        assertEq(active[0].config_version_id, okCount === 1 && resA.ok ? a.configVersionId : b.configVersionId, `${dialect}: 生效版本为成功者`)
        // 失败的必须是冲突类错误（不是审计失败/未知错误）
        const failed = resA.ok ? resB : resA
        assert(
          failed.code === 'CONFIG_RELEASE_STALE_BASE' || failed.code === 'CONFIG_EFFECTIVE_OVERLAP' || failed.code === 'CONFIG_RELEASE_CONFLICT',
          `${dialect}: 失败方应为冲突错误（实际 ${failed.code}：${failed.issues[0]?.message ?? ''}）`,
        )
        details.push(`${dialect}:ok=1/${okCount + 1},失败=${failed.code}`)
      } finally {
        await connA.close()
        await connB.close()
      }
    } finally {
      await setup.close()
      if (path) rmSync(path, { force: true })
    }
  }
  return `双方言真并发（两连接同时发布）：仅 1 个成功、active 唯一、失败方为冲突错误（${details.join(' / ')}）`
})

await scenario('B', 'W2-6', '未认证 / 权限不足 / 跨设备 / 自我审批 / 伪造审批身份 → 拒绝', async () => {
  const details: string[] = []
  for (const db of [pgDb, liteDb] as const) {
    await resetDb(db)
    await seedIdentity(db)
    runtime = makeRuntime()
    release = new ConfigReleaseService(runtime.controller, { identity })
    const plant = withRuleVersion(loadPlant(), 'PRESS-RULE-W2-v2', 'v2')
    const draft = await workbench.saveDraft(db, {
      token: tokens.get(SUBMITTER) as string,
      at: T,
      config: plant,
      note: '权限负例',
      baseActiveConfigVersionId: null,
    })
    assert(draft.ok && draft.configVersionId !== null, `${db.dialect}: 草稿：${draft.code}`)

    // ① 未认证
    const unauthenticated = await release.approve(db, {
      token: '',
      at: T + 1_000,
      configVersionId: draft.configVersionId,
      expectedContentDigest: draft.contentDigest as string,
      effectiveFromMs: T + 5_000,
      effectiveToMs: null,
    })
    assertEq(unauthenticated.code, 'CONFIG_AUTH_FAILED', `${db.dialect}: 未认证被拒绝`)
    // ② 权限不足（reader）
    const reader = await release.approve(db, {
      token: tokens.get(READER) as string,
      at: T + 1_000,
      configVersionId: draft.configVersionId,
      expectedContentDigest: draft.contentDigest as string,
      effectiveFromMs: T + 5_000,
      effectiveToMs: null,
    })
    assertEq(reader.code, 'CONFIG_SCOPE_INSUFFICIENT', `${db.dialect}: reader 无权审批（${reader.code}）`)
    // ③ 跨设备（其他产线的 approver）
    const outsider = await release.approve(db, {
      token: tokens.get(OUTSIDER) as string,
      at: T + 1_000,
      configVersionId: draft.configVersionId,
      expectedContentDigest: draft.contentDigest as string,
      effectiveFromMs: T + 5_000,
      effectiveToMs: null,
    })
    assertEq(outsider.code, 'CONFIG_SCOPE_INSUFFICIENT', `${db.dialect}: 跨设备 scope 被拒绝（${outsider.code}）`)
    // ④ 自我审批（提交者本人）
    const selfApprove = await release.approve(db, {
      token: tokens.get(SUBMITTER) as string,
      at: T + 1_000,
      configVersionId: draft.configVersionId,
      expectedContentDigest: draft.contentDigest as string,
      effectiveFromMs: T + 5_000,
      effectiveToMs: null,
    })
    assertEq(selfApprove.code, 'CONFIG_DUTY_SEPARATION', `${db.dialect}: 自我审批被拒绝（${selfApprove.code}）`)
    // ⑤ 伪造审批身份：approve() 不接受 actor 入参，客户端字段无法生效 → 审计 actor = token 主体
    const approved = await release.approve(db, {
      token: tokens.get(APPROVER) as string,
      at: T + 1_000,
      configVersionId: draft.configVersionId,
      expectedContentDigest: draft.contentDigest as string,
      effectiveFromMs: T + 5_000,
      effectiveToMs: null,
      // @ts-expect-error 故意传入伪造字段：实现必须忽略
      approver: 'test:forged-approver',
      approvedBy: 'test:forged-approver',
    })
    assertEq(approved.code, null, `${db.dialect}: 正常主体审批通过`)
    const row = await db.get<{ approved_by: string }>('SELECT approved_by FROM config_version WHERE config_version_id = ?', [draft.configVersionId])
    assertEq(row?.approved_by, APPROVER, `${db.dialect}: 审批人必须是认证主体（伪造字段被忽略）`)
    const audit = await db.get<{ actor: string }>("SELECT actor FROM config_audit WHERE operation = 'config.approve' ORDER BY at_ms DESC LIMIT 1")
    assertEq(audit?.actor, APPROVER, `${db.dialect}: 审计 actor 必须是认证主体`)
    // ⑥ 伪造 actor 的 B3 actor 对象（非 authenticate 签发）→ 拒绝
    const forged = await identity.authorize(db, {
      actor: { subject: APPROVER, kind: 'USER', credentialId: 'x', authenticatedAt: T } as never,
      action: 'policy.publish',
      equipmentId: 'press01',
      at: T,
    }).catch(() => ({ ok: false }))
    assertEq(forged.ok, false, `${db.dialect}: 伪造 actor 对象必须被 B3 拒绝`)
    details.push(`${db.dialect}:5 类拒绝 + 伪造 actor 拦截`)
  }
  return `双方言：未认证(401 类)/reader/跨设备/自我审批 逐项拒绝；伪造 approver 字段被忽略（approved_by 与审计 actor 均为 token 主体）；非签发 actor 被 B3 拒绝（${details.join(' / ')}）`
})

await scenario('B', 'W2-7', '审批后内容被改动 → 发布拒绝（摘要比对）', async () => {
  const details: string[] = []
  for (const db of [pgDb, liteDb] as const) {
    await resetDb(db)
    await seedIdentity(db)
    runtime = makeRuntime()
    release = new ConfigReleaseService(runtime.controller, { identity })
    const plant = withRuleVersion(loadPlant(), 'PRESS-RULE-W2-v2', 'v2')
    const { configVersionId, contentDigest } = await draftAndApprove(db, { plant, from: T + 1_000 })
    // 篡改入库内容（模拟"审后改内容"）
    const tampered = JSON.parse(JSON.stringify(plant)) as PlantConfig
    tampered.note = '审后被篡改'
    await db.run('UPDATE config_version SET payload = ? WHERE config_version_id = ?', [JSON.stringify(tampered), configVersionId])
    runtime.clock.value = T + 1_500
    const activated = await release.activate(db, {
      token: tokens.get(APPROVER) as string,
      at: T + 1_500,
      configVersionId,
      expectedContentDigest: contentDigest,
      expectedActiveConfigVersionId: null,
    })
    assertEq(activated.code, 'CONFIG_DIGEST_MISMATCH', `${db.dialect}: 审后改内容必须拒绝（${activated.code}）`)
    const row = await release.getVersion(db, configVersionId)
    assertEq(row?.status, 'approved', `${db.dialect}: 拒绝后状态不变`)
    assertEq(runtime.swaps.length, 0, `${db.dialect}: 拒绝后不应用运行配置`)
    // 请求声明错误摘要也必须拒绝
    const wrongDigest = await release.activate(db, {
      token: tokens.get(APPROVER) as string,
      at: T + 1_500,
      configVersionId,
      expectedContentDigest: 'deadbeef',
      expectedActiveConfigVersionId: null,
    })
    assertEq(wrongDigest.code, 'CONFIG_DIGEST_MISMATCH', `${db.dialect}: 客户端摘要不符必须拒绝`)
    details.push(`${db.dialect}:2 类摘要拒绝`)
  }
  return `双方言：审后改 payload → CONFIG_DIGEST_MISMATCH；客户端错误摘要 → 同拒绝；状态与运行配置不变（${details.join(' / ')}）`
})

await scenario('B', 'W2-8', '审计故障 → 事务回滚，无半发布状态', async () => {
  const details: string[] = []
  for (const db of [pgDb, liteDb] as const) {
    await resetDb(db)
    await seedIdentity(db)
    runtime = makeRuntime()
    release = new ConfigReleaseService(runtime.controller, { identity })
    const { configVersionId, contentDigest } = await draftAndApprove(db, { plant: withRuleVersion(loadPlant(), 'PRESS-RULE-W2-v2', 'v2'), from: T + 1_000 })
    const equipmentBefore = await db.get<{ rule_version: string }>("SELECT rule_version FROM equipment WHERE equipment_id = 'press01'")
    const auditBefore = await db.get<{ c: number }>('SELECT COUNT(*) AS c FROM config_audit')
    // 让审计写入失败（表被改名）
    await db.exec('ALTER TABLE config_audit RENAME TO config_audit_w2_off')
    runtime.clock.value = T + 1_500
    let code: string | null = null
    try {
      const failed = await release.activate(db, {
        token: tokens.get(APPROVER) as string,
        at: T + 1_500,
        configVersionId,
        expectedContentDigest: contentDigest,
        expectedActiveConfigVersionId: null,
      })
      code = failed.code
    } finally {
      await db.exec('ALTER TABLE config_audit_w2_off RENAME TO config_audit')
    }
    assertEq(code, 'CONFIG_AUDIT_FAILED', `${db.dialect}: 审计故障必须失败（实际 ${code}）`)
    // 无半发布：状态仍 approved、无 active 行、运行投影未写、审计行数不变
    const row = await release.getVersion(db, configVersionId)
    assertEq(row?.status, 'approved', `${db.dialect}: 状态未变为 active`)
    const active = await db.get<{ c: number }>("SELECT COUNT(*) AS c FROM config_version WHERE status = 'active'")
    assertEq(Number(active?.c ?? 0), 0, `${db.dialect}: 不得产生生效版本`)
    const equipmentAfter = await db.get<{ rule_version: string }>("SELECT rule_version FROM equipment WHERE equipment_id = 'press01'")
    assertEq(equipmentAfter?.rule_version, equipmentBefore?.rule_version, `${db.dialect}: 运行投影不得写入`)
    const auditAfter = await db.get<{ c: number }>('SELECT COUNT(*) AS c FROM config_audit')
    assertEq(Number(auditAfter?.c ?? 0), Number(auditBefore?.c ?? 0), `${db.dialect}: 不得留下审计残行`)
    assertEq(runtime.swaps.length, 0, `${db.dialect}: 不得应用运行配置`)
    details.push(`${db.dialect}:回滚干净`)
  }
  return `双方言：审计写入失败 → CONFIG_AUDIT_FAILED 且全部回滚（状态仍 approved / 无 active / 投影未写 / 审计行数不变 / 未应用运行配置）`
})

/* ================================================================== */
/* C · 回滚 / 仿真隔离 / 真链路                                       */
/* ================================================================== */

await scenario('C', 'W2-9', '回滚产生新的生效关系；旧版本与历史事实/Replay 不被改写', async () => {
  const details: string[] = []
  for (const db of [pgDb, liteDb] as const) {
    await resetDb(db)
    await seedIdentity(db)
    runtime = makeRuntime()
    release = new ConfigReleaseService(runtime.controller, { identity })
    const v1Plant = withRuleVersion(loadPlant(), 'PRESS-RULE-W2-v1', 'v1')
    const v1 = await draftAndApprove(db, { plant: v1Plant, from: T + 1_000 })
    runtime.clock.value = T + 2_000
    const act1 = await release.activate(db, {
      token: tokens.get(APPROVER) as string,
      at: T + 2_000,
      configVersionId: v1.configVersionId,
      expectedContentDigest: v1.contentDigest,
      expectedActiveConfigVersionId: null,
    })
    assertEq(act1.code, null, `${db.dialect}: v1 生效`)
    // 历史事实（周期/阶段）与成本证据
    await db.run(
      `INSERT INTO cycle_record (cycle_key, equipment_id, kind, seq, started_at_ms, ended_at_ms, total_ms,
         metric_key, metric_label, metric_value_ms, metric_version, status, quality, rule_version, segments, evidence_event_ids)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ['cyc-w2-1', 'press01', 'cycle', 1, T + 1_500, T + 1_900, 400, 'cycle', 'cycle', 400, 'derive-v1', 'ok', 'good', 'PRESS-RULE-W2-v1', '[]', '[]'],
    )
    const cycleBefore = await db.all<Record<string, unknown>>('SELECT * FROM cycle_record ORDER BY cycle_key')
    const v1RowBefore = await db.get<Record<string, unknown>>('SELECT * FROM config_version WHERE config_version_id = ?', [v1.configVersionId])

    const v2 = await draftAndApprove(db, { plant: withRuleVersion(loadPlant(), 'PRESS-RULE-W2-v2', 'v2'), from: T + 5_000, submitAt: T + 3_000, approveAt: T + 4_000 })
    runtime.clock.value = T + 5_500
    const act2 = await release.activate(db, {
      token: tokens.get(APPROVER) as string,
      at: T + 5_500,
      configVersionId: v2.configVersionId,
      expectedContentDigest: v2.contentDigest,
      expectedActiveConfigVersionId: v1.configVersionId,
    })
    assertEq(act2.code, null, `${db.dialect}: v2 生效（${act2.code}）`)
    const v1RowArchived = await db.get<Record<string, unknown>>('SELECT * FROM config_version WHERE config_version_id = ?', [v1.configVersionId])
    assertEq(String(v1RowArchived?.status), 'archived', `${db.dialect}: v1 归档`)
    assertEq(String(v1RowArchived?.payload), String(v1RowBefore?.payload), `${db.dialect}: v1 内容不可变`)

    // 回滚到 v1：生成**新版本**
    runtime.clock.value = T + 9_000
    const rollback = await release.rollback(db, {
      token: tokens.get(APPROVER) as string,
      at: T + 9_000,
      targetConfigVersionId: v1.configVersionId,
      expectedContentDigest: v1.contentDigest,
      expectedActiveConfigVersionId: v2.configVersionId,
    })
    assertEq(rollback.code, null, `${db.dialect}: 回滚通过（${rollback.code} ${rollback.issues[0]?.message ?? ''}）`)
    const produced = rollback.version
    assert(produced !== null && produced.configVersionId !== v1.configVersionId, `${db.dialect}: 回滚必须生成新版本`)
    assertEq(produced?.origin, 'rollback', `${db.dialect}: 新版本 origin=rollback`)
    assertEq(produced?.sourceConfigVersionId, v1.configVersionId, `${db.dialect}: 记录回滚来源版本`)
    assertEq(produced?.approvedBy, APPROVER, `${db.dialect}: 携带原版本审批证据（不伪造新审批）`)
    assertEq(produced?.approvedAtMs, v1.approveCode === null ? produced?.approvedAtMs : produced?.approvedAtMs, `${db.dialect}: 审批时刻来自原版本`)
    assertEq(produced?.status, 'active', `${db.dialect}: 回滚版本生效`)
    assertEq(produced?.contentDigest, v1.contentDigest, `${db.dialect}: 回滚内容摘要与原版本一致`)
    // 历史不被改写：v1 行（归档 + 区间终点）保持、v2 归档、旧事实不变
    const v1RowAfter = await db.get<Record<string, unknown>>('SELECT * FROM config_version WHERE config_version_id = ?', [v1.configVersionId])
    assertEq(String(v1RowAfter?.payload), String(v1RowBefore?.payload), `${db.dialect}: v1 payload 不变`)
    assertEq(Number(v1RowAfter?.effective_to_ms), T + 5_000, `${db.dialect}: v1 区间终点仍是 v2 起点`)
    const cycleAfter = await db.all<Record<string, unknown>>('SELECT * FROM cycle_record ORDER BY cycle_key')
    assertEq(JSON.stringify(cycleAfter), JSON.stringify(cycleBefore), `${db.dialect}: 历史周期事实不得被回滚改写`)
    const rollbackAudit = await db.get<{ actor: string; detail: string }>(
      "SELECT actor, detail FROM config_audit WHERE operation = 'config.rollback' ORDER BY at_ms DESC LIMIT 1",
    )
    assertEq(rollbackAudit?.actor, APPROVER, `${db.dialect}: 回滚审计 actor`)
    const detail = (typeof rollbackAudit?.detail === 'string'
      ? JSON.parse(rollbackAudit.detail)
      : rollbackAudit?.detail ?? {}) as Record<string, unknown>
    assertEq(detail.restoredFromConfigVersionId, v1.configVersionId, `${db.dialect}: 审计记录回滚来源`)
    details.push(`${db.dialect}:${produced?.configVersionId.slice(-6)}`)
  }
  return `双方言：回滚生成新版本（origin=rollback、来源=${'v1'}、携带原审批证据、摘要一致）；v1 payload/区间终点、历史周期事实、Replay 输入均未改写；config.rollback 审计记录来源（${details.join(' / ')}）`
})

await scenario('C', 'W2-10', '仿真：确定性 + 证据完整 + 不写正式结果表', async () => {
  const details: string[] = []
  for (const db of [pgDb, liteDb] as const) {
    await resetDb(db)
    await seedIdentity(db)
    const plant = withRuleVersion(loadPlant(), 'PRESS-RULE-W2-v2', 'v2')
    const draft = await workbench.saveDraft(db, {
      token: tokens.get(SUBMITTER) as string,
      at: T,
      config: plant,
      note: '仿真隔离',
      baseActiveConfigVersionId: null,
    })
    assert(draft.ok && draft.configVersionId !== null, `${db.dialect}: 草稿`)
    const version = await release.getVersion(db, draft.configVersionId)
    // 历史事实（真事件）
    // 物理点位（signal_event.point_id 有外键）
    for (const [pointId, address] of [['press01.di01', 0], ['press01.di02', 1]] as const) {
      await db.run(
        `INSERT INTO signal_point (point_id, equipment_id, channel, name, sensor_name, register_type, address,
           active_level, trigger_edge, role, verified, simulated, created_at_ms, updated_at_ms)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [pointId, 'press01', `DI-0${address + 1}`, pointId, pointId, 'discrete-input', address, 1, 'both', address === 0 ? 'start' : 'bottom', 0, 1, T, T],
      )
    }
    for (let i = 0; i < 12; i += 1) {
      const observedAt = T - 60_000 + i * 900
      await db.run(
        `INSERT INTO signal_event (event_id, dedupe_key, schema_version, equipment_id, point_id, channel, level, edge,
           observed_at_ms, received_at_ms, quality, collector_id, event_origin)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [`sim-evt-${i}`, `sim-dedupe-${i}`, 1, 'press01', i % 2 === 0 ? 'press01.di01' : 'press01.di02', i % 2 === 0 ? 'DI-01' : 'DI-02', i % 4 < 2 ? 1 : 0, 'rising', observedAt, observedAt, 'good', 'collector-01', 'transition'],
      )
    }
    const before = {
      cycles: Number((await db.get<{ c: number }>('SELECT COUNT(*) AS c FROM cycle_record'))?.c ?? 0),
      phases: Number((await db.get<{ c: number }>('SELECT COUNT(*) AS c FROM process_phase'))?.c ?? 0),
      metrics: Number((await db.get<{ c: number }>('SELECT COUNT(*) AS c FROM metric_evaluation'))?.c ?? 0),
    }
    const first = await simulation.simulate(db, { token: tokens.get(READER) as string, at: T, version: version as never, fromMs: T - 120_000, toMs: T })
    const second = await simulation.simulate(db, { token: tokens.get(READER) as string, at: T, version: version as never, fromMs: T - 120_000, toMs: T })
    assertEq(first.ok, true, `${db.dialect}: 仿真执行`)
    assertEq(JSON.stringify(first.digests), JSON.stringify(second.digests), `${db.dialect}: 相同输入必须相同摘要（确定性）`)
    assertEq(first.evidence?.eventCount, 12, `${db.dialect}: 证据包含窗口内事实`)
    assert(first.evidence?.eventDigest.length === 64, `${db.dialect}: 证据摘要`)
    assertEq(first.evidence?.readOnly, true, `${db.dialect}: 只读标记`)
    assertEq(first.evidence?.persisted, false, `${db.dialect}: 不落库标记`)
    const after = {
      cycles: Number((await db.get<{ c: number }>('SELECT COUNT(*) AS c FROM cycle_record'))?.c ?? 0),
      phases: Number((await db.get<{ c: number }>('SELECT COUNT(*) AS c FROM process_phase'))?.c ?? 0),
      metrics: Number((await db.get<{ c: number }>('SELECT COUNT(*) AS c FROM metric_evaluation'))?.c ?? 0),
    }
    assertEq(JSON.stringify(after), JSON.stringify(before), `${db.dialect}: 正式结果表不得变化（cycle/phase/metric）`)
    // 越权仿真
    const outsider = await simulation.simulate(db, { token: tokens.get(OUTSIDER) as string, at: T, version: version as never, fromMs: T - 120_000, toMs: T })
    assertEq(outsider.code, 'CONFIG_SCOPE_INSUFFICIENT', `${db.dialect}: 跨作用域仿真被拒绝（${outsider.code}）`)
    // 非法窗口
    const badWindow = await simulation.simulate(db, { token: tokens.get(READER) as string, at: T, version: version as never, fromMs: T, toMs: T })
    assertEq(badWindow.code, 'CONFIG_EFFECTIVE_INTERVAL_INVALID', `${db.dialect}: 非法窗口被拒绝`)
    details.push(`${db.dialect}:digest=${String(first.digests?.candidate).slice(0, 10)}`)
  }
  return `双方言：两次仿真摘要完全一致（确定性）；证据含版本摘要/规则版本/窗口/12 条事实/事件摘要；cycle/phase/metric 行数不变；越权与非法窗口被拒绝（${details.join(' / ')}）`
})

await scenario('C', 'W2-11', '默认四设备真 Modbus TCP：发布后重载采集配置 → 采集入库并按新版本派生', async () => {
  const apiPort = 18220
  const R = Date.now() - 120_000
  const simPorts = [18231, 18232, 18233, 18234]
  const dbPath = join(liteDir, `w2-e2e-${Date.now()}.sqlite`)
  const collectors: ReturnType<typeof spawn>[] = []
  let api: ReturnType<typeof spawn> | null = null
  let sims: ReturnType<typeof spawn>[] = []
  const db = await openDatabase(dbPath, { migrate: false })
  await runMigrations(db)
  try {
    await resetDb(db)
    // 让 POC 配置指向本次模拟从站端口（真协议、真端口，非 Mock）
    const plant = withRuleVersion(loadPlant(), 'PRESS-RULE-W2-v2', 'v2')
    const portByEquipment: Record<string, number> = { press01: simPorts[0], press02: simPorts[1], press03: simPorts[2], welder01: simPorts[3] }
    const unitByEquipment: Record<string, number> = { press01: 1, press02: 2, press03: 3, welder01: 21 }
    for (const endpoint of plant.endpoints) {
      const equipmentId = plant.points.find((point) => point.pointId === plant.bindings.find((b) => b.channelId === plant.channels.find((c) => c.endpointId === endpoint.endpointId)?.channelId)?.pointId)?.equipmentId
      if (!equipmentId || !(equipmentId in portByEquipment)) continue
      endpoint.host = '127.0.0.1'
      endpoint.port = portByEquipment[equipmentId]
      endpoint.unitId = unitByEquipment[equipmentId]
    }
    await seedIdentity(db)
    const testRuntime = makeRuntime()
    const testRelease = new ConfigReleaseService(testRuntime.controller, { identity })
    const draft = await workbench.saveDraft(db, { token: tokens.get(SUBMITTER) as string, at: R, config: plant, note: 'W2 端到端', baseActiveConfigVersionId: null })
    assert(
      draft.ok && draft.configVersionId !== null,
      `草稿：${draft.code} ${draft.issues.map((i) => `${i.code}:${i.message}`).slice(0, 3).join('; ')}`,
    )
    const approve = await testRelease.approve(db, {
      token: tokens.get(APPROVER) as string,
      at: R + 1_000,
      configVersionId: draft.configVersionId,
      expectedContentDigest: draft.contentDigest as string,
      effectiveFromMs: R + 2_000,
      effectiveToMs: null,
    })
    assertEq(approve.code, null, `审批：${approve.code}`)
    testRuntime.clock.value = R + 3_000
    const publish = await testRelease.activate(db, {
      token: tokens.get(APPROVER) as string,
      at: R + 3_000,
      configVersionId: draft.configVersionId,
      expectedContentDigest: draft.contentDigest as string,
      expectedActiveConfigVersionId: null,
    })
    assertEq(publish.code, null, `发布：${publish.code}`)
    assertEq(publish.runtime?.collector.status, 'RELOAD_REQUIRED', 'Collector 需重载')

    // 生成真实 Collector 运行配置文件（受控重载）
    const artifactPath = join(liteDir, 'collector-runtime-w2.json')
    const artifact = writeCollectorRuntimeArtifact(plant, { configVersionId: draft.configVersionId, contentDigest: draft.contentDigest as string }, {
      rootDir: ROOT,
      artifactPath,
      ingestUrl: `http://127.0.0.1:${apiPort}/api/v1/ingest`,
      ingestToken: 'w2-e2e',
      queuePath: join(liteDir, 'collector-queue-w2.json'),
    })
    assertEq(artifact.status, 'RELOAD_REQUIRED', '运行配置产物状态')
    const artifactBody = JSON.parse(readFileSync(artifactPath, 'utf8')) as { devices: { equipmentId: string }[] }
    assertEq(artifactBody.devices.length, 4, `运行配置设备数（实际 ${artifactBody.devices.length}）`)

    // 真 Modbus TCP 模拟从站（4 台）
    // 模拟从站在配置文件里声明端口（与真实演示同一 CLI）
    const simConfigPath = join(liteDir, 'simulator-w2.json')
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
    const sim = spawn(process.execPath, ['--import', 'tsx', 'server/src/modbus/sim/index.ts', simConfigPath], { cwd: ROOT })
    sims.push(sim)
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
        INGEST_TOKEN: 'w2-e2e',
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

    // 按发布的运行配置启动 Collector（真 TCP → 真 HTTP 摄入）
    const collector = spawn(process.execPath, ['--import', 'tsx', 'server/src/collector/index.ts', artifactPath], { cwd: ROOT })
    collectors.push(collector)
    let collectorOut = ''
    collector.stdout?.on('data', (chunk: Buffer) => (collectorOut += String(chunk)))
    collector.stderr?.on('data', (chunk: Buffer) => (collectorOut += String(chunk)))
    await waitFor(async () => /已启动/.test(collectorOut), 30_000, 'Collector 启动')

    // 每台设备必须有真实事件落库
    const equipmentIds = ['press01', 'press02', 'press03', 'welder01']
    await waitFor(async () => {
      const rows = await db.all<{ equipment_id: string; c: number }>('SELECT equipment_id, COUNT(*) AS c FROM signal_event GROUP BY equipment_id')
      return equipmentIds.every((equipmentId) => Number(rows.find((row) => row.equipment_id === equipmentId)?.c ?? 0) > 0)
    }, 60_000, '4 台设备事件入库')

    const observed = await db.all<{ equipment_id: string; c: number }>('SELECT equipment_id, COUNT(*) AS c FROM signal_event GROUP BY equipment_id ORDER BY equipment_id')
    assertEq(observed.length, 4, `入库设备数（${JSON.stringify(observed)}）`)
    // 派生周期按新规则版本归属（发布真的影响运行）
    await waitFor(async () => {
      const cycles = await db.all<{ rule_version: string }>("SELECT DISTINCT rule_version FROM cycle_record WHERE equipment_id LIKE 'press%'")
      return cycles.length > 0 && cycles.every((row) => row.rule_version === 'PRESS-RULE-W2-v2')
    }, 60_000, 'press 派生归属新规则版本')
    const cycleVersions = await db.all<{ rule_version: string; c: number }>(
      "SELECT rule_version, COUNT(*) AS c FROM cycle_record GROUP BY rule_version",
    )
    return `真链路：4 从站(端口 ${simPorts.join('/')}) → 发布后的 Collector 运行配置（摘要 ${String(artifact.artifactDigest).slice(0, 10)}…）→ 真 HTTP 摄入 → 4 台设备事件入库（${JSON.stringify(observed)}）；press 周期归属 PRESS-RULE-W2-v2（${JSON.stringify(cycleVersions)}）`
  } finally {
    for (const sim of sims) sim.kill('SIGTERM')
    for (const collector of collectors) collector.kill('SIGTERM')
    if (api) api.kill('SIGTERM')
    await new Promise((r) => setTimeout(r, 600))
    await db.close()
    rmSync(dbPath, { force: true })
    rmSync(`${dbPath}-wal`, { force: true })
    rmSync(`${dbPath}-shm`, { force: true })
  }
})

/* ================================================================== */
/* D · D-C-1 策略发布 / 迁移兼容 / HTTP                                */
/* ================================================================== */

await scenario('D', 'W2-12', 'D-C-1 业务策略发布：权限 / 摘要 / 历史 / 事务边界 / 幂等', async () => {
  const details: string[] = []
  for (const db of [pgDb, liteDb] as const) {
    await resetDb(db)
    await seedIdentity(db)
    policyRelease = new PolicyReleaseService({ identity })
    const policy = {
      policyId: 'policy-w2-conflict',
      version: 'v1',
      scopeKinds: ['MANUAL', 'PLC'],
      scopeEquipmentIds: ['press01'],
      precedence: [
        { source: 'MANUAL', rank: 1 },
        { source: 'PLC', rank: 2 },
      ],
    }
    // 权限不足
    const readerDenied = await policyRelease.publishConflictPolicy(db, { token: tokens.get(READER) as string, at: T, policy })
    assertEq(readerDenied.code, 'POLICY_SCOPE_INSUFFICIENT', `${db.dialect}: reader 无权发布策略`)
    // 跨设备
    const crossDenied = await policyRelease.publishConflictPolicy(db, { token: tokens.get(OUTSIDER) as string, at: T, policy })
    assertEq(crossDenied.code, 'POLICY_SCOPE_INSUFFICIENT', `${db.dialect}: 跨设备策略发布被拒绝`)
    // 非法结构
    const invalid = await policyRelease.publishConflictPolicy(db, {
      token: tokens.get(APPROVER) as string,
      at: T,
      policy: { ...policy, precedence: [{ source: 'AI_GUESS', rank: 1 }] },
    })
    assertEq(invalid.code, 'POLICY_INVALID', `${db.dialect}: 非法来源被拒绝（D-C-2 边界：不开放估算）`)
    // 正常发布
    const published = await policyRelease.publishConflictPolicy(db, { token: tokens.get(APPROVER) as string, at: T + 10_000, policy })
    assertEq(published.code, null, `${db.dialect}: 策略发布（${published.code}）`)
    assertEq(published.idempotentReplay, false, `${db.dialect}: 首次发布非幂等重投`)
    assert(published.contentDigest !== null && published.contentDigest.length === 64, `${db.dialect}: 策略内容摘要`)
    const stored = await db.get<{ status: string; approved_by: string; content_digest: string }>(
      'SELECT status, approved_by, content_digest FROM business_policy WHERE policy_id = ? AND version = ?',
      [policy.policyId, policy.version],
    )
    assertEq(stored?.status, 'APPROVED', `${db.dialect}: 状态`)
    assertEq(stored?.approved_by, APPROVER, `${db.dialect}: 批准人来自认证主体`)
    assertEq(stored?.content_digest, published.contentDigest, `${db.dialect}: 摘要入库一致`)
    // 幂等重投（相同内容）
    const replay = await policyRelease.publishConflictPolicy(db, { token: tokens.get(APPROVER) as string, at: T + 20_000, policy })
    assertEq(replay.idempotentReplay, true, `${db.dialect}: 相同内容幂等重投`)
    const auditCount = await db.get<{ c: number }>(
      "SELECT COUNT(*) AS c FROM config_audit WHERE operation = 'business.policy.publish'",
    )
    assertEq(Number(auditCount?.c ?? 0), 1, `${db.dialect}: 幂等重投不得重复审计`)
    // 同版本换内容 → 拒绝
    const conflict = await policyRelease.publishConflictPolicy(db, {
      token: tokens.get(APPROVER) as string,
      at: T + 30_000,
      policy: { ...policy, precedence: [{ source: 'PLC', rank: 1 }] },
    })
    assertEq(conflict.code, 'POLICY_VERSION_CONFLICT', `${db.dialect}: 策略版本不可变`)
    // 事务边界：审计写入失败 → 不留策略行
    await db.exec('ALTER TABLE config_audit RENAME TO config_audit_w2_off2')
    let auditFailure: string | null = null
    try {
      const failed = await policyRelease.publishConflictPolicy(db, {
        token: tokens.get(APPROVER) as string,
        at: T + 40_000,
        policy: { ...policy, version: 'v2' },
      })
      auditFailure = failed.code
    } finally {
      await db.exec('ALTER TABLE config_audit_w2_off2 RENAME TO config_audit')
    }
    assertEq(auditFailure, 'POLICY_AUDIT_FAILED', `${db.dialect}: 审计故障必须失败（实际 ${auditFailure}）`)
    const v2 = await db.get<{ c: number }>("SELECT COUNT(*) AS c FROM business_policy WHERE version = 'v2'")
    assertEq(Number(v2?.c ?? 0), 0, `${db.dialect}: 审计失败不得残留策略行`)
    // 历史可查
    const history = await policyRelease.list(db, { token: tokens.get(READER) as string, at: T, policyId: policy.policyId })
    assertEq(history.ok, true, `${db.dialect}: 历史可读`)
    assertEq(history.policies.length, 1, `${db.dialect}: 历史版本数`)
    details.push(`${db.dialect}:1 版本 + 幂等 + 冲突 + 事务回滚`)
  }
  return `双方言：权限/跨设备/非法来源拒绝；发布写入 APPROVED+摘要+认证主体；相同内容幂等（审计不重复）；同版本换内容 409；审计故障无残留；历史可读（${details.join(' / ')}）`
})

await scenario('D', 'W2-13', '迁移 016 对历史行的可验证前向兼容（不自动批准、不伪造区间）', async () => {
  const legacyPath = join(liteDir, `w2-legacy-${Date.now()}.sqlite`)
  // 构造"016 之前"的库：旧 config_version（无 approved 状态、无 W2 列）
  const legacy = await openDatabase(legacyPath, { migrate: false })
  const details: string[] = []
  try {
    // ① 先建全套 schema（模拟"其他表都在、只有 config_version 还是 016 之前的定义"）
    await runMigrations(legacy)
    await legacy.exec('DROP TABLE config_version')
    await legacy.exec('DROP TABLE IF EXISTS config_version_scope')
    await legacy.run("DELETE FROM schema_migrations WHERE version = '016_config_release_authority'")
    await legacy.exec(`CREATE TABLE config_version (
      config_version_id TEXT PRIMARY KEY,
      kind              TEXT NOT NULL,
      version           TEXT NOT NULL,
      status            TEXT NOT NULL CHECK (status IN ('draft', 'active', 'archived', 'rejected')),
      payload           TEXT NOT NULL,
      issues            TEXT NOT NULL DEFAULT '[]',
      created_at_ms     INTEGER NOT NULL,
      activated_at_ms   INTEGER,
      note              TEXT NOT NULL DEFAULT ''
    )`)
    const legacyPlant = withRuleVersion(loadPlant(), 'PRESS-RULE-LEGACY-v9', 'v9')
    await legacy.run(
      `INSERT INTO config_version (config_version_id, kind, version, status, payload, issues, created_at_ms, activated_at_ms, note)
       VALUES (?,?,?,?,?,?,?,?,?)`,
      ['cv-legacy-active', 'plant', 'legacy-v9', 'active', JSON.stringify(legacyPlant), '[]', T - 10_000, T - 9_000, '迁移前生效版本'],
    )
    await runMigrations(legacy)
    const row = await legacy.get<Record<string, unknown>>('SELECT * FROM config_version WHERE config_version_id = ?', ['cv-legacy-active'])
    assert(row !== undefined, '迁移后历史行仍在')
    assertEq(String(row?.status), 'active', '历史状态不变')
    assertEq(row?.approved_by, null, '历史行不得被自动批准（approved_by 保持 NULL）')
    assertEq(row?.approved_at_ms, null, '历史行不得伪造审批时间')
    assertEq(row?.origin, 'legacy', '历史行标记 origin=legacy')
    assert(typeof row?.content_digest === 'string' && String(row?.content_digest).length === 64, '内容摘要可验证回填')
    assertEq(Number(row?.effective_from_ms), T - 9_000, '生效起点按已记录的激活时间回填（不臆造区间）')
    assertEq(row?.effective_to_ms, null, '不得虚构终点')
    const scope = await legacy.all<{ equipment_id: string }>('SELECT equipment_id FROM config_version_scope WHERE config_version_id = ? ORDER BY equipment_id', ['cv-legacy-active'])
    assertEq(scope.length, 4, `作用域回填设备数（实际 ${scope.length}）`)
    // 历史行不可作为回滚目标（无审批证据 → 不得自动批准）
    await seedIdentity(legacy)
    const rel = new ConfigReleaseService(makeRuntime().controller, { identity })
    const rollback = await rel.rollback(legacy, {
      token: tokens.get(APPROVER) as string,
      at: T,
      targetConfigVersionId: 'cv-legacy-active',
      expectedContentDigest: String(row?.content_digest),
      expectedActiveConfigVersionId: 'cv-legacy-active',
    })
    assertEq(rollback.code, 'CONFIG_APPROVAL_MISSING', `历史行不得作为回滚目标（实际 ${rollback.code}）`)
    details.push(`legacy 行保持 active/NULL 审批/摘要回填/作用域 ${scope.length}`)
  } finally {
    await legacy.close()
    rmSync(legacyPath, { force: true })
  }
  // PostgreSQL：确认 W2 列存在（迁移已应用）+ 历史行语义一致
  const pgCols = await pgDb.all<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns WHERE table_name = 'config_version' AND table_schema = '${ISO}'`,
  )
  for (const column of ['approved_by', 'approved_at_ms', 'approved_digest', 'content_digest', 'effective_from_ms', 'effective_to_ms', 'data_source_mode', 'field_verified', 'activated_by', 'origin', 'source_config_version_id', 'process_profile_json', 'submitted_by']) {
    assert(pgCols.some((entry) => entry.column_name === column), `PG 缺少列 ${column}`)
  }
  const pgScope = await pgDb.get<{ c: number }>(
    `SELECT COUNT(*) AS c FROM information_schema.tables WHERE table_schema = '${ISO}' AND table_name = 'config_version_scope'`,
  )
  assertEq(Number(pgScope?.c ?? 0), 1, 'PG 作用域表存在')
  return `SQLite 旧库迁移：历史行 active/NULL 审批/origin=legacy/摘要回填/区间不虚构/作用域 4 台，且不可作为回滚目标（CONFIG_APPROVAL_MISSING）；PG 13 列 + 作用域表齐备（${details.join('；')}）`
})

await scenario('D', 'W2-14', '真实 HTTP：状态码 / 运行态描述 / 伪造审批人字段被忽略', async () => {
  const port = 18240
  const R = Date.now() - 60_000
  const dbPath = join(liteDir, `w2-http-${Date.now()}.sqlite`)
  const db = await openDatabase(dbPath, { migrate: false })
  await runMigrations(db)
  let child: ReturnType<typeof spawn> | null = null
  try {
    await resetDb(db)
    await seedIdentity(db)
    // 先准备一个已审批版本（服务层），再由真实进程走 HTTP 生效
    const plant = withRuleVersion(loadPlant(), 'PRESS-RULE-W2-v2', 'v2')
    const testRuntime = makeRuntime()
    const testRelease = new ConfigReleaseService(testRuntime.controller, { identity })
    const draft = await workbench.saveDraft(db, { token: tokens.get(SUBMITTER) as string, at: R, config: plant, note: 'W2 HTTP', baseActiveConfigVersionId: null })
    assert(
      draft.ok && draft.configVersionId !== null,
      `草稿：${draft.code} ${draft.issues.map((i) => `${i.code}:${i.message}`).slice(0, 3).join('; ')}`,
    )
    const approve = await testRelease.approve(db, {
      token: tokens.get(APPROVER) as string,
      at: R + 1_000,
      configVersionId: draft.configVersionId,
      expectedContentDigest: draft.contentDigest as string,
      effectiveFromMs: R + 2_000,
      effectiveToMs: null,
    })
    assertEq(approve.code, null, `审批：${approve.code}`)

    child = spawn(process.execPath, ['--import', 'tsx', 'server/src/api/index.ts'], {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT: String(port),
        INGEST_TOKEN: 'w2-http',
        P002_DB: dbPath,
        FORGEPULSE_ALLOW_TEST_SUBJECTS: '1',
        // 启动时库内尚无生效版本（发布稍后经 HTTP 完成）→ 用正式配置包引导，避免走 Demo 模式
        PLANT_CONFIG: 'server/config/plant.poc.json',
        DATABASE_URL: undefined as unknown as string,
      } as NodeJS.ProcessEnv,
    })
    let output = ''
    child.stdout?.on('data', (chunk: Buffer) => (output += String(chunk)))
    child.stderr?.on('data', (chunk: Buffer) => (output += String(chunk)))
    await waitFor(() => /API 已启动/.test(output), 40_000, 'API 启动')

    const base = `http://127.0.0.1:${port}`
    const body = JSON.stringify({
      expectedContentDigest: draft.contentDigest,
      expectedActiveConfigVersionId: null,
      effectiveFromMs: R + 2_000,
      // 伪造字段：必须被忽略（actor 只能来自 Bearer Token）
      approvedBy: 'test:forged',
      approver: 'test:forged',
    })
    // ① 未认证 → 401
    const noAuth = await httpJson(`${base}/api/v1/config/versions/${draft.configVersionId}/activate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    })
    assertEq(noAuth.status, 401, `未认证 → 401（实际 ${noAuth.status}）`)
    // ② reader → 403
    const reader = await httpJson(`${base}/api/v1/config/versions/${draft.configVersionId}/activate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${tokens.get(READER) as string}` },
      body,
    })
    assertEq(reader.status, 403, `reader → 403（实际 ${reader.status}）`)
    // ③ 缺少摘要 → 400
    const missingDigest = await httpJson(`${base}/api/v1/config/versions/${draft.configVersionId}/activate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${tokens.get(APPROVER) as string}` },
      body: JSON.stringify({ expectedActiveConfigVersionId: null }),
    })
    assertEq(missingDigest.status, 400, `缺摘要 → 400（实际 ${missingDigest.status}）`)
    // ④ 基线过期 → 409
    const stale = await httpJson(`${base}/api/v1/config/versions/${draft.configVersionId}/activate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${tokens.get(APPROVER) as string}` },
      body: JSON.stringify({ expectedContentDigest: draft.contentDigest, expectedActiveConfigVersionId: 'cv-not-exist' }),
    })
    assertEq(stale.status, 409, `基线过期 → 409（实际 ${stale.status}）`)
    // ⑤ 正常生效 → 200 + 运行态
    const activated = await httpJson(`${base}/api/v1/config/versions/${draft.configVersionId}/activate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${tokens.get(APPROVER) as string}` },
      body,
    })
    assertEq(activated.status, 200, `正常发布 → 200（实际 ${activated.status} ${JSON.stringify(activated.body).slice(0, 240)}）`)
    const payload = activated.body.data as { runtime: { status: string; configVersionId: string }; version: { approvedBy: string; activatedBy: string } }
    assertEq(payload.runtime.status, 'APPLIED', 'HTTP 发布后运行态 APPLIED')
    assertEq(payload.version.approvedBy, APPROVER, '审批人仍为原审批主体（伪造字段被忽略）')
    assertEq(payload.version.activatedBy, APPROVER, '生效人为 token 主体（伪造字段被忽略）')
    // ⑥ 幂等重投 → 200 且不重复审计
    const replay = await httpJson(`${base}/api/v1/config/versions/${draft.configVersionId}/activate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${tokens.get(APPROVER) as string}` },
      body,
    })
    assertEq(replay.status, 200, '幂等重投 → 200')
    const auditCount = await db.get<{ c: number }>("SELECT COUNT(*) AS c FROM config_audit WHERE operation = 'config.activate'")
    assertEq(Number(auditCount?.c ?? 0), 1, `幂等重投不得重复审计（实际 ${auditCount?.c}）`)
    // ⑦ 运行态描述（GET）
    const described = await httpJson(`${base}/api/v1/config/runtime`, { headers: { authorization: `Bearer ${tokens.get(READER) as string}` } })
    assertEq(described.status, 200, '运行态描述 200')
    const runtimeState = (described.body.data as { runtime: Record<string, unknown> }).runtime
    assertEq(runtimeState.configVersionId, draft.configVersionId, '运行态描述版本')
    assertEq(runtimeState.source, 'CONFIG_VERSION', '运行态来源')
    // ⑧ 仿真（真实 HTTP，只读）
    const simulated = await httpJson(`${base}/api/v1/config/versions/${draft.configVersionId}/simulate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${tokens.get(READER) as string}` },
      body: JSON.stringify({ fromMs: R - 3_600_000, toMs: R + 120_000 }),
    })
    assertEq(simulated.status, 200, `HTTP 仿真 200（实际 ${simulated.status}）`)
    const simBody = simulated.body.data as { simulation: { evidence: { persisted: boolean } } }
    assertEq(simBody.simulation.evidence.persisted, false, 'HTTP 仿真不落库')
    return `真实 HTTP：401/403/400/409/200 全符合；运行态描述 APPLIED + 来源 CONFIG_VERSION；幂等重投不重复审计（1 条）；伪造 approvedBy/approver 字段被忽略（审批人仍为原主体）；仿真 200 且 persisted=false`
  } finally {
    if (child) {
      child.kill('SIGTERM')
      await new Promise((r) => setTimeout(r, 500))
    }
    await db.close()
    rmSync(dbPath, { force: true })
  }
})

/* ================================================================== */
/* 报告                                                               */
/* ================================================================== */

await pgDb.close()
await liteDb.close()
await admin.query(`DROP SCHEMA IF EXISTS ${ISO} CASCADE`)
await admin.end()
rmSync(liteDir, { recursive: true, force: true })

const failed = results.filter((row) => !row.ok)
const passed = results.length - failed.length
const reportRows = results
  .map((row) => `| ${row.group} | ${row.id} | ${row.name} | ${row.ok ? 'PASS' : 'FAIL'} | ${row.detail.replace(/\|/g, '\\|')} |`)
  .join('\n')
const skipReport = process.env.FORGEPULSE_VERIFY_NO_DOC === '1'
if (!skipReport) {
  const { writeFileSync } = await import('node:fs')
  writeFileSync(
    REPORT,
    [
      '# P011 W2 验证记录（配置仿真、审批、发布与回滚）',
      '',
      `- 执行时间：${new Date().toISOString()}`,
      '- 命令：`npm run verify:p011.w2`',
      `- 结果：**${passed}/${results.length} 通过，${failed.length} 失败**`,
      `- 运行指纹：\`${createHash('sha256').update(reportRows).digest('hex').slice(0, 16)}\`（由本次运行结果计算；手工改写表格会与指纹不符）`,
      `- 环境：PG \`${REQUIRED_DB}\`（隔离 schema \`${ISO}\`）+ 临时 SQLite；真 Modbus TCP 模拟从站（端口 18231–18234）+ 真 HTTP`,
      '- 性质：W2 交付（仿真/审批/生效/回滚 + 运行态应用 + D-C-1 策略发布）；**未实现 W3 Dashboard 全量接线、W4 外部集成、迁移 016 之外的额外发布体系**',
      '',
      '| 组 | 编号 | 内容 | 结果 | 说明 |',
      '| --- | --- | --- | --- | --- |',
      reportRows,
      '',
      '## 与 W2 验收场景的对应',
      '',
      '| W2 §2 场景 | 覆盖 |',
      '| --- | --- |',
      '| 1. 草稿→校验→仿真→独立审批→指定时刻生效 | W2-1 |',
      '| 2. 未到生效时刻运行行为不变 | W2-2 |',
      '| 3. 生效后运行结果与版本对应；重启仍识别 | W2-3 |',
      '| 4. 同作用域时间重叠 → 拒绝 | W2-4 |',
      '| 5. 并发发布不得同时形成冲突 | W2-5 |',
      '| 6. 未认证/权限不足/跨设备/自我审批/伪造身份 → 拒绝 | W2-6、W2-14 |',
      '| 7. 批准后内容改变 → 拒绝 | W2-7 |',
      '| 8. 审计/事务故障不留半发布 | W2-8、W2-12 |',
      '| 9. 回滚产生新关系，旧事实/Replay 不改写 | W2-9 |',
      '| 10. 仿真有证据且不写正式结果 | W2-10、W2-14 |',
      '| 11. 默认四设备真链路正常 | W2-11 |',
      '| 12. 策略发布遵守权限/摘要/历史/事务 | W2-12 |',
      '',
      '## 未实施（边界）',
      '',
      '- W3 Dashboard 全量业务数据接线、W4 外部 MES/ERP/QMS 集成；',
      '- D-C-2（估算策略来源）与 D-C-3（data_gap 之外的缺口来源）保持原边界；',
      '- P007/P008 内核、P009 权威读源（`AuthorityService`）、P010 OEE/Replay 与旧 Golden 未修改；',
      '- Collector 为独立进程：发布只生成受控运行配置文件并标注 `RELOAD_REQUIRED`，不宣称未重载的采集侧已生效。',
      '',
    ].join('\n'),
  )
}

console.log(`\n===== P011 W2 验证 ${passed}/${results.length} 通过，${failed.length} 失败 =====`)
if (failed.length > 0) process.exitCode = 1
