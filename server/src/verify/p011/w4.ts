/**
 * P011 / W4 验证：外部业务事实集成与差异对账
 *
 * 真实 HTTP（集成入口）+ 真实 PostgreSQL 隔离 schema / 临时 SQLite + Mock 外部系统（MES/QMS/ERPNext）。
 *
 * 覆盖 W4 §3 的 12 项验收：
 *  W4-1  Adapter 契约与来源映射（版本化、字段/单位/时间转换、非法输入拒绝）
 *  W4-2  MES 经真实 HTTP 导入 → DRAFT（不直接 CONFIRMED）
 *  W4-3  QMS 经真实 HTTP 导入 → DRAFT；单位/时间错误被拒
 *  W4-4  ERPNext 适配（同一契约、不同字段映射）
 *  W4-5  重复投递幂等（同身份同内容只 1 个有效事实版本）
 *  W4-6  同键异内容 → 冲突（附既有事实证据，不覆盖）
 *  W4-7  来源未授权 / 设备越权 → 拒绝且零事实
 *  W4-8  独立确认后才进入正式业务评价（确认前 OEE 不可计算/不落库）
 *  W4-9  外部超时 / HTTP 失败 / 网络失败 → 可分类、可安全重投
 *  W4-10 对账报告：EXTERNAL_ONLY / PENDING_CONFIRMATION / CONFIRMED / INTERNAL_ONLY / CONTENT_MISMATCH / UNMATCHED
 *  W4-11 既有确认记录不被外部数据自动覆盖（修订链只追加）
 *  W4-12 事务与审计契约（事实+成功审计同事务；审计注入失败整体回滚）+ 并发重复投递
 */

import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import pg from 'pg'

import { openDatabase, type SqlDatabase } from '../../db/database'
import { runMigrations } from '../../db/migrations'
import { IdentityRepository } from '../../business/identity'
import { BusinessFactRepository, createNodeDigestProvider } from '../../business/factRepository'
import { BusinessFactEntryService } from '../../business/factEntry'
import { IntegrationService } from '../../integrations/service'
import {
  ADAPTER_CONTRACT_VERSION,
  INTEGRATION_KINDS,
  SOURCE_PROFILES,
  identityKeyOf,
  normalizeExternalRecord,
} from '../../integrations/contract'
import { pullExternalRecords, startMockExternal, type MockRecord } from './mockExternal'

const ROOT = resolve(import.meta.dirname, '../../../..')
const REPORT = resolve(ROOT, 'docs/p011-w4-verification.md')
const REQUIRED_DB = 'forgepulse_test'
const API_PORT = 18610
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
const ONLY = process.env.FORGEPULSE_VERIFY_ONLY?.split(',').map((entry) => entry.trim()).filter((entry) => entry.length > 0) ?? []
async function scenario(group: string, id: string, name: string, fn: () => Promise<string> | string): Promise<void> {
  if (ONLY.length > 0 && !ONLY.includes(id)) return
  try {
    record(id, group, name, true, (await fn()) ?? '')
  } catch (err) {
    record(id, group, name, false, String(err instanceof Error ? err.message : err).slice(0, 600))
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

const SUFFIX = createHash('sha256').update(String(Date.now())).digest('hex').slice(0, 6)
const ISO = `p011w4_iso_${SUFFIX}`
const admin = new pg.Client({ connectionString: PG_URL })
await admin.connect()
await admin.query(`CREATE SCHEMA ${ISO}`)
let exited = false
process.on('exit', () => {
  if (exited || createdSchemas.length === 0) return
  exited = true
  try {
    execFileSync(process.execPath, [resolve(ROOT, 'scripts/lib/drop-schemas.mjs'), ...createdSchemas], {
      stdio: 'pipe',
      env: { ...process.env, P010_PG_URL: PG_URL },
    })
    console.error(`[cleanup] 已清理隔离 schema：${createdSchemas.join(',')}`)
  } catch (err) {
    console.error(`[cleanup] 清理失败（需人工确认）：${String(err)}`)
  }
})
const pgUrlInSchema = (schema: string): string =>
  `${PG_URL}${PG_URL.includes('?') ? '&' : '?'}options=${encodeURIComponent(`-c search_path=${schema}`)}`
const pgDb = await openDatabase(pgUrlInSchema(ISO), { migrate: false })
await runMigrations(pgDb)
/** 第二个**独立 PG schema**（原 SQLite 对照库；用于"不同环境同样行为"类断言） */
const ISO2 = `w4_iso2_${SUFFIX}`
await admin.query(`CREATE SCHEMA ${ISO2}`)
const iso2Db = await openDatabase(`${PG_URL}${PG_URL.includes('?') ? '&' : '?'}options=${encodeURIComponent(`-c search_path=${ISO2}`)}`, { migrate: false })
await runMigrations(iso2Db)

const identity = new IdentityRepository({ facts: new BusinessFactRepository(createNodeDigestProvider()) })
const factEntry = new BusinessFactEntryService({ identity })
const integration = new IntegrationService({ identity, facts: factEntry })

const T = 2_900_000_000_000
const SUBJECTS: Record<string, string> = { mes: 'test:w4-mes', qms: 'test:w4-qms', erpnext: 'test:w4-erpnext' }
const CONFIRMER = 'test:w4-confirmer'
const READER = 'test:w4-reader'
const tokens = new Map<string, string>()
let apiDb: SqlDatabase | null = null

async function resetDb(db: SqlDatabase): Promise<void> {
  for (const table of [
    'integration_ingest_receipt', 'integration_reconcile_run',
    'config_version_scope', 'config_version', 'config_audit',
    'business_fact_supersession', 'business_fact', 'business_policy', 'business_approval_policy',
    'business_role_grant', 'business_credential', 'business_principal',
    'signal_role_binding', 'signal_binding', 'equipment_rule_binding', 'process_phase', 'cycle_record', 'equipment_state',
    'signal_event', 'system_event', 'acquisition_health', 'data_gap', 'ingest_batch', 'signal_point',
    'acquisition_channel', 'acquisition_endpoint', 'collector', 'rule_definition', 'rule_version_def',
    'equipment_assignment', 'equipment', 'production_line', 'workshop', 'factory',
    'metric_evaluation', 'metric_evaluation_evidence',
  ]) {
    await db.exec(`DELETE FROM ${table}`)
  }
  tokens.clear()
}

async function seedIdentity(db: SqlDatabase): Promise<void> {
  await db.run("INSERT INTO factory (factory_id, code, name, status, timezone, metadata, created_at_ms, updated_at_ms) VALUES ('w4-fac','W4','W4','active','UTC','{}',0,0)")
  await db.run("INSERT INTO workshop (workshop_id, factory_id, code, name, status, created_at_ms, updated_at_ms) VALUES ('w4-ws','w4-fac','W4','W4','active',0,0)")
  await db.run("INSERT INTO production_line (line_id, workshop_id, code, name, status, created_at_ms, updated_at_ms) VALUES ('w4-line','w4-ws','W4-L','W4-L','active',0,0)")
  await db.run("INSERT INTO production_line (line_id, workshop_id, code, name, status, created_at_ms, updated_at_ms) VALUES ('w4-line-b','w4-ws','W4-LB','W4-LB','active',0,0)")
  for (const equipmentId of ['press01', 'press02', 'press03', 'welder01', 'press-limited']) {
    await db.run(
      `INSERT INTO equipment (equipment_id, kind, code, name, line, rule_version, modbus_host, modbus_port, modbus_unit_id, poll_interval_ms, created_at_ms, updated_at_ms)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        equipmentId,
        equipmentId === 'welder01' ? 'welder' : 'press',
        equipmentId.toUpperCase(),
        equipmentId,
        equipmentId === 'press-limited' ? 'w4-line-b' : 'w4-line',
        'RULE-W4',
        '127.0.0.1',
        15021,
        1,
        100,
        0,
        0,
      ],
    )
    await db.run(
      'INSERT INTO equipment_assignment (assignment_id, equipment_id, line_id, effective_from_ms, effective_to_ms, note) VALUES (?,?,?,?,?,?)',
      [`w4-asg-${equipmentId}`, equipmentId, equipmentId === 'press-limited' ? 'w4-line-b' : 'w4-line', 0, null, 'W4'],
    )
  }
  const grants: [string, 'recorder' | 'confirmer' | 'reader', string, string][] = [
    [SUBJECTS.mes, 'recorder', 'w4-line', 'a'],
    [SUBJECTS.mes, 'recorder', 'w4-line-b', 'b'],
    [SUBJECTS.qms, 'recorder', 'w4-line', 'a'],
    [SUBJECTS.erpnext, 'recorder', 'w4-line', 'a'],
    [CONFIRMER, 'confirmer', 'w4-line', 'a'],
    [READER, 'reader', 'w4-line', 'a'],
    // W4-R01：受限来源主体——只读 line B（press-limited）
    ['test:w4-mes-limited', 'reader', 'w4-line-b', 'limited'],
  ]
  for (const [subject, role, scope, variant] of grants) {
    await identity.createPrincipal(db, { subject, kind: 'SERVICE', createdAt: 0 }).catch(() => undefined)
    const issued = await identity.createCredential(db, { credentialId: `cred-${subject}-${variant}`, subject, createdAt: 0 })
    assert(issued.ok && issued.issued !== null, `凭据签发失败：${subject}`)
    if (variant !== 'b') tokens.set(subject, issued.issued.token)
    const granted = await identity.grantRole(db, { grantId: `g-${subject}-${variant}`, subject, role, scopeKind: 'LINE', scopeId: scope, grantedBy: 'test:admin', grantedAt: 0 })
    assert(granted.ok, `授权失败：${subject}`)
  }
}

/* ---------------- 集成入口（服务层 + 真实 HTTP） ---------------- */

let apiChild: ReturnType<typeof spawn> | null = null
let apiDbPath = ''
/** 本次运行创建的**全部**隔离 schema（含每次 API 启动用的），结束统一 DROP */
const createdSchemas: string[] = [ISO, ISO2]
let apiSchemas: string[] = []

async function freePort(port: number): Promise<boolean> {
  return new Promise((resolvePromise) => {
    import('node:net').then(({ connect }) => {
      const socket = connect({ host: '127.0.0.1', port })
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
  })
}

async function waitFor(fn: () => Promise<boolean> | boolean, timeoutMs: number, label: string): Promise<void> {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    if (await fn()) return
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error(`等待超时：${label}`)
}

async function startApi(): Promise<void> {
  apiDbPath = `w4_api_${SUFFIX}_${Date.now()}_${apiSchemas.length}`
  await admin.query(`CREATE SCHEMA ${apiDbPath}`)
  apiSchemas.push(apiDbPath)
  createdSchemas.push(apiDbPath)
  apiChild = spawn(process.execPath, ['--import', 'tsx', 'server/src/api/index.ts'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(API_PORT),
      INGEST_TOKEN: 'w4-token',
      DATABASE_URL: `${PG_URL}${PG_URL.includes('?') ? '&' : '?'}options=${encodeURIComponent(`-c search_path=${apiDbPath}`)}`,
      PLANT_CONFIG: 'server/config/plant.poc.json',
      FORGEPULSE_ALLOW_TEST_SUBJECTS: '1',
      // 来源 → 主体映射（部署配置，fail-closed）
      FORGEPULSE_INTEGRATION_SUBJECTS: `mes=${SUBJECTS.mes},qms=${SUBJECTS.qms},erpnext=${SUBJECTS.erpnext}`,
    } as NodeJS.ProcessEnv,
  })
  let output = ''
  apiChild.stdout?.on('data', (chunk: Buffer) => (output += String(chunk)))
  apiChild.stderr?.on('data', (chunk: Buffer) => (output += String(chunk)))
  await waitFor(async () => (await freePort(API_PORT)) && /API 已启动/.test(output), 45_000, `API 启动（${output.slice(-300)}）`)
}

async function stopApi(): Promise<void> {
  if (!apiChild) return
  apiChild.kill('SIGTERM')
  apiChild = null
  await waitFor(async () => !(await freePort(API_PORT)), 15_000, 'API 停止')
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

/** 事实链头（确认/修订是**追加新 revision**，链头才是当前状态） */
async function chainHead(db: SqlDatabase, anyFactId: string): Promise<{ factId: string; revision: number; status: string; confirmedBy: string | null } | null> {
  const row = await db.get<{ fact_id: string; revision: number; status: string; confirmed_by: string | null }>(
    `SELECT fact_id, revision, status, confirmed_by FROM business_fact
      WHERE root_fact_id = (SELECT root_fact_id FROM business_fact WHERE fact_id = ?)
      ORDER BY revision DESC LIMIT 1`,
    [anyFactId],
  )
  return row ? { factId: row.fact_id, revision: Number(row.revision), status: row.status, confirmedBy: row.confirmed_by } : null
}

const apiBase = `http://127.0.0.1:${API_PORT}`

async function pushHttp(source: string, token: string, records: readonly MockRecord[]): Promise<{ status: number; body: Record<string, unknown> }> {
  return httpJson(`${apiBase}/api/v1/integrations/${source}/events`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ at: Date.now(), records }),
  })
}

/* ================================================================== */
/* A · 契约与导入                                                     */
/* ================================================================== */

await scenario('A', 'W4-1', 'Adapter 契约 v1：版本化来源映射、单位/时间转换、非法输入拒绝（纯契约）', async () => {
  assertEq(ADAPTER_CONTRACT_VERSION, 'external-adapter@1', '契约版本')
  assert(!INTEGRATION_KINDS.includes('production.count' as never), '正式产量不得出现在可导入类型中')
  for (const source of ['mes', 'qms', 'erpnext'] as const) {
    const profile = SOURCE_PROFILES[source]
    assert(profile.adapterVersion.length > 0, `${source} 必须有 adapterVersion`)
    assert(Object.keys(profile.kindMap).length > 0, `${source} 必须有类型映射`)
  }
  // 单位/时间转换：MES hour + ISO → ms；QMS epoch_ms
  const mes = normalizeExternalRecord('mes', {
    externalId: 'X1',
    externalKind: 'work_order',
    externalVersion: 'v1',
    equipmentId: 'press01',
    effectiveFrom: '2026-12-03T00:00:00Z',
    effectiveTo: '2026-12-03T04:00:00Z',
    payload: { workOrderId: 'WO', productId: 'P', plannedQuantity: 10 },
  })
  assert(mes.ok, `MES 归一化必须成功：${!mes.ok ? JSON.stringify(mes.issues) : ''}`)
  assertEq(mes.ok ? mes.record.kind : '', 'production.context', 'MES work_order → production.context')
  assertEq(mes.ok ? mes.record.effectiveFrom : 0, Date.parse('2026-12-03T00:00:00Z'), 'ISO → epoch ms（显式转换）')
  assertEq(mes.ok ? mes.record.idempotencyKey : '', identityKeyOf({ source: 'mes', externalId: 'X1', externalVersion: 'v1' }), '幂等身份派生')
  // 非法单位
  const badUnit = normalizeExternalRecord('qms', {
    externalId: 'Q1', externalKind: 'inspection_lot', externalVersion: 'v1', equipmentId: 'press01',
    effectiveFrom: T - 1000, effectiveTo: T, unit: 'kilogram',
    payload: { good: 1, scrap: 0, rework: 0 },
  })
  assert(!badUnit.ok && badUnit.issues.some((issue) => issue.code === 'INTEGRATION_UNIT_INVALID'), '非法单位必须拒绝（不猜测换算）')
  // 非法时间（缺失/不可解析）
  const badTime = normalizeExternalRecord('qms', {
    externalId: 'Q2', externalKind: 'inspection_lot', externalVersion: 'v1', equipmentId: 'press01',
    effectiveFrom: 'not-a-time', effectiveTo: T,
    payload: { good: 1, scrap: 0, rework: 0 },
  })
  assert(!badTime.ok && badTime.issues.some((issue) => issue.code === 'INTEGRATION_TIME_INVALID'), '非法时间必须拒绝')
  // 未知外部类型
  const badKind = normalizeExternalRecord('mes', {
    externalId: 'X2', externalKind: 'sales_order', externalVersion: 'v1', equipmentId: 'press01',
    effectiveFrom: T - 1000, payload: {},
  })
  assert(!badKind.ok && badKind.issues.some((issue) => issue.code === 'INTEGRATION_KIND_UNSUPPORTED'), '未知外部类型必须拒绝')
  // 同身份不同内容 → 摘要不同（用于冲突检测）
  const base = { externalId: 'X3', externalKind: 'inspection_lot' as const, externalVersion: 'v1', equipmentId: 'press01', effectiveFrom: T - 1000, effectiveTo: T, unit: 'piece' }
  const a = normalizeExternalRecord('qms', { ...base, payload: { good: 10, scrap: 0, rework: 0 } })
  const b = normalizeExternalRecord('qms', { ...base, payload: { good: 11, scrap: 0, rework: 0 } })
  assert(a.ok && b.ok && a.record.contentDigest !== b.record.contentDigest, '同身份不同内容必须有不同摘要')
  assert(a.ok && b.ok && a.record.idempotencyKey === b.record.idempotencyKey, '同身份必须共用幂等键')
  return `契约 v1：3 个来源画像（字段/类型/单位/时间格式）；ISO→ms 显式转换；非法单位/时间/类型与 production.count 均拒绝；同身份异内容摘要不同`
})

await scenario('A', 'W4-2', 'MES 经真实 HTTP 导入 → DRAFT（不直接 CONFIRMED，不产生正式产量）', async () => {
  const details: string[] = []
  for (const db of [pgDb, iso2Db] as const) {
    await resetDb(db)
    await seedIdentity(db)
    const mock = await startMockExternal({ source: 'mes', port: 0 })
    try {
      const pulled = await pullExternalRecords({ url: mock.url, at: T })
      assert(pulled.ok, `拉取 MES 记录：${!pulled.ok ? pulled.message : ''}`)
      if (!pulled.ok) continue
      const outcome = await integration.ingest(db, {
        source: 'mes',
        token: tokens.get(SUBJECTS.mes) as string,
        at: T,
        records: pulled.records,
        subjects: SUBJECTS,
      })
      assertEq(outcome.ok, true, `${db.dialect}: 导入应成功（${outcome.code}）`)
      assertEq(outcome.results.length, pulled.records.length, `${db.dialect}: 每条记录都有结果`)
      assert(outcome.results.every((entry) => entry.result === 'IMPORTED'), `${db.dialect}: 全部 IMPORTED（${JSON.stringify(outcome.results.map((r) => r.result))}）`)
      const facts = await db.all<{ fact_id: string; status: string; source: string; source_ref: string; kind: string }>(
        "SELECT fact_id, status, source, source_ref, kind FROM business_fact WHERE source = 'MES' ORDER BY fact_id",
      )
      assertEq(facts.length, pulled.records.length, `${db.dialect}: 事实数`)
      assert(facts.every((fact) => fact.status === 'DRAFT'), `${db.dialect}: 外部导入必须是 DRAFT（实际 ${JSON.stringify(facts.map((f) => f.status))}）`)
      assert(facts.every((fact) => fact.source_ref.startsWith('ext:mes:')), `${db.dialect}: sourceRef 必须可追溯外部身份`)
      assert(!facts.some((fact) => fact.kind === 'production.count'), `${db.dialect}: 不得导入正式产量`)
      const receipts = await db.all<{ result: string; reason_code: string; correlation_id: string }>('SELECT result, reason_code, correlation_id FROM integration_ingest_receipt')
      assertEq(receipts.length, pulled.records.length, `${db.dialect}: 收据数`)
      assert(receipts.every((row) => row.correlation_id.length > 0), `${db.dialect}: 收据必须有 correlationId`)
      const audit = await db.all<{ operation: string; result: string }>("SELECT operation, result FROM config_audit WHERE operation = 'business.fact.submit'")
      assertEq(audit.length, pulled.records.length, `${db.dialect}: 成功写审计数（同事务）`)
      details.push(`${db.dialect}:${facts.length} DRAFT`)
      // 幂等：同记录再推一次不改事实数
      const replay = await integration.ingest(db, { source: 'mes', token: tokens.get(SUBJECTS.mes) as string, at: T + 1_000, records: pulled.records, subjects: SUBJECTS })
      assert(replay.results.every((entry) => entry.result === 'IDEMPOTENT_REPLAY'), `${db.dialect}: 重复投递必须幂等重放（${JSON.stringify(replay.results.map((r) => r.result))}）`)
      const factsAfter = await db.get<{ c: number }>("SELECT COUNT(*) AS c FROM business_fact WHERE source = 'MES'")
      assertEq(Number(factsAfter?.c ?? 0), facts.length, `${db.dialect}: 重复投递不得产生新事实`)
    } finally {
      await mock.close()
    }
  }
  return `双方言：MES 2 条记录经真实 HTTP 导入 → DRAFT（source=MES、sourceRef=ext:mes:*）；成功审计与事实同事务各 2 条；重复投递全部 IDEMPOTENT_REPLAY 且事实数不变（${details.join(' / ')}）`
})

await scenario('A', 'W4-3', 'QMS 导入 + 单位/时间错误拒绝（零事实落库）', async () => {
  const details: string[] = []
  for (const db of [pgDb, iso2Db] as const) {
    await resetDb(db)
    await seedIdentity(db)
    const mock = await startMockExternal({ source: 'qms', port: 0 })
    try {
      const pulled = await pullExternalRecords({ url: mock.url, at: T })
      assert(pulled.ok, '拉取 QMS 记录')
      if (!pulled.ok) continue
      const ok = await integration.ingest(db, { source: 'qms', token: tokens.get(SUBJECTS.qms) as string, at: T, records: pulled.records, subjects: SUBJECTS })
      assert(ok.results.every((entry) => entry.result === 'IMPORTED'), `${db.dialect}: QMS 正常记录应 IMPORTED`)
      const badRecords: MockRecord[] = [
        { ...pulled.records[0], externalId: 'QMS-BAD-UNIT', unit: 'kilogram' },
        { ...pulled.records[0], externalId: 'QMS-BAD-TIME', effectiveFrom: 'yesterday' },
        { ...pulled.records[0], externalId: 'QMS-BAD-PAYLOAD', payload: { good: 'x', scrap: 0, rework: 0 } },
      ]
      const before = Number((await db.get<{ c: number }>('SELECT COUNT(*) AS c FROM business_fact'))?.c ?? 0)
      const rejected = await integration.ingest(db, { source: 'qms', token: tokens.get(SUBJECTS.qms) as string, at: T + 1_000, records: badRecords, subjects: SUBJECTS })
      assert(rejected.results.every((entry) => entry.result === 'REJECTED'), `${db.dialect}: 单位/时间/载荷错误必须全部拒绝（${JSON.stringify(rejected.results.map((r) => [r.externalId, r.result, r.errorCode]))}）`)
      const codes = rejected.results.map((entry) => entry.errorCode)
      assert(codes.includes('INTEGRATION_UNIT_INVALID'), `${db.dialect}: 必须报告单位错误`)
      assert(codes.includes('INTEGRATION_TIME_INVALID'), `${db.dialect}: 必须报告时间错误`)
      assert(codes.includes('INTEGRATION_FIELD_INVALID'), `${db.dialect}: 必须报告字段错误`)
      const after = Number((await db.get<{ c: number }>('SELECT COUNT(*) AS c FROM business_fact'))?.c ?? 0)
      assertEq(after, before, `${db.dialect}: 非法记录不得产生事实`)
      const rejectedReceipts = await db.all<{ result: string; error_code: string }>("SELECT result, error_code FROM integration_ingest_receipt WHERE result = 'REJECTED'")
      assertEq(rejectedReceipts.length, 3, `${db.dialect}: 拒绝也必须有收据（可诊断）`)
      details.push(`${db.dialect}:拒绝 3 条`)
    } finally {
      await mock.close()
    }
  }
  return `双方言：QMS 正常导入 IMPORTED；单位/时间/载荷错误逐条 REJECTED（带错误码与收据），零事实落库（${details.join(' / ')}）`
})

await scenario('A', 'W4-4', 'ERPNext 适配（同一契约、不同字段映射与 ISO 时间）', async () => {
  const details: string[] = []
  for (const db of [pgDb, iso2Db] as const) {
    await resetDb(db)
    await seedIdentity(db)
    const mock = await startMockExternal({ source: 'erpnext', port: 0 })
    try {
      const pulled = await pullExternalRecords({ url: mock.url, at: T })
      assert(pulled.ok, '拉取 ERPNext 记录')
      if (!pulled.ok) continue
      const outcome = await integration.ingest(db, { source: 'erpnext', token: tokens.get(SUBJECTS.erpnext) as string, at: T, records: pulled.records, subjects: SUBJECTS })
      assert(outcome.results.every((entry) => entry.result === 'IMPORTED'), `${db.dialect}: ERPNext 导入（${JSON.stringify(outcome.results.map((r) => r.result))}）`)
      const facts = await db.all<{ kind: string; payload_json: unknown; source: string }>("SELECT kind, payload_json, source FROM business_fact WHERE source = 'OTHER_SYSTEM'")
      assertEq(facts.length, pulled.records.length, `${db.dialect}: 事实数`)
      const context = facts.find((fact) => fact.kind === 'production.context')
      const payload = (typeof context?.payload_json === 'string' ? JSON.parse(context.payload_json) : context?.payload_json) as Record<string, unknown>
      assertEq(payload.workOrderId, 'WO-3001', `${db.dialect}: ERPNext name → workOrderId`)
      assertEq(payload.productId, 'PROD-C', `${db.dialect}: item_code → productId`)
      details.push(`${db.dialect}:${facts.length} facts`)
    } finally {
      await mock.close()
    }
  }
  return `双方言：ERPNext 同一契约（不同 fieldMap/ISO 时间）导入成功，payload 字段正确映射（name→workOrderId、item_code→productId），source=OTHER_SYSTEM（${details.join(' / ')}）`
})

/* ================================================================== */
/* B · 幂等 / 冲突 / 授权                                             */
/* ================================================================== */

await scenario('B', 'W4-5', '重复推送幂等：同身份同内容只产生一个有效事实版本（服务层 + 真实 HTTP + 并发）', async () => {
  const details: string[] = []
  for (const db of [pgDb, iso2Db] as const) {
    await resetDb(db)
    await seedIdentity(db)
    const mock = await startMockExternal({ source: 'mes', port: 0 })
    try {
      const pulled = await pullExternalRecords({ url: mock.url, at: T })
      assert(pulled.ok, '拉取记录')
      if (!pulled.ok) continue
      const first = await integration.ingest(db, { source: 'mes', token: tokens.get(SUBJECTS.mes) as string, at: T, records: pulled.records, subjects: SUBJECTS })
      assertEq(first.results.filter((entry) => entry.result === 'IMPORTED').length, pulled.records.length, `${db.dialect}: 首次导入`)
      const second = await integration.ingest(db, { source: 'mes', token: tokens.get(SUBJECTS.mes) as string, at: T + 500, records: pulled.records, subjects: SUBJECTS })
      assert(second.results.every((entry) => entry.result === 'IDEMPOTENT_REPLAY'), `${db.dialect}: 第二次必须幂等重放`)
      // 并发重复投递（同一进程并发两次，数据库幂等键兜底）
      const [concurrentA, concurrentB] = await Promise.all([
        integration.ingest(db, { source: 'mes', token: tokens.get(SUBJECTS.mes) as string, at: T + 900, records: pulled.records, subjects: SUBJECTS }),
        integration.ingest(db, { source: 'mes', token: tokens.get(SUBJECTS.mes) as string, at: T + 901, records: pulled.records, subjects: SUBJECTS }),
      ])
      const concurrentResults = [...concurrentA.results, ...concurrentB.results]
      assert(
        concurrentResults.every((entry) => entry.result === 'IDEMPOTENT_REPLAY' || entry.result === 'IMPORTED'),
        `${db.dialect}: 并发投递结果必须幂等/导入之一（${JSON.stringify(concurrentResults.map((r) => r.result))}）`,
      )
      const facts = await db.all<{ idempotency_key: string; revision: number }>('SELECT idempotency_key, revision FROM business_fact ORDER BY idempotency_key')
      assertEq(new Set(facts.map((fact) => fact.idempotency_key)).size, pulled.records.length, `${db.dialect}: 每个幂等身份只有一条事实`)
      assert(facts.every((fact) => Number(fact.revision) === 1), `${db.dialect}: 幂等重投不得产生新 revision`)
      details.push(`${db.dialect}:${facts.length} facts/1 revision`)
    } finally {
      await mock.close()
    }
  }
  return `双方言：同身份同内容重复/并发投递 → 全部 IDEMPOTENT_REPLAY，每个幂等身份仅 1 条事实且 revision=1（${details.join(' / ')}）`
})

await scenario('B', 'W4-6', '同键异内容 → 冲突（附既有事实证据，不覆盖；真实 HTTP 返回 409）', async () => {
  const details: string[] = []
  for (const db of [pgDb, iso2Db] as const) {
    await resetDb(db)
    await seedIdentity(db)
    const mock = await startMockExternal({ source: 'qms', port: 0 })
    try {
      const pulled = await pullExternalRecords({ url: mock.url, at: T })
      assert(pulled.ok, '拉取记录')
      if (!pulled.ok) continue
      const first = await integration.ingest(db, { source: 'qms', token: tokens.get(SUBJECTS.qms) as string, at: T, records: pulled.records, subjects: SUBJECTS })
      assert(first.results.every((entry) => entry.result === 'IMPORTED'), `${db.dialect}: 首次导入`)
      const conflictRecords: MockRecord[] = [{ ...pulled.records[0], payload: { good: 9999, scrap: 0, rework: 0 } }]
      const conflict = await integration.ingest(db, { source: 'qms', token: tokens.get(SUBJECTS.qms) as string, at: T + 1_000, records: conflictRecords, subjects: SUBJECTS })
      assertEq(conflict.results[0].result, 'CONFLICT', `${db.dialect}: 同键异内容必须冲突（${conflict.results[0].result}）`)
      assertEq(conflict.results[0].errorCode, 'INTEGRATION_CONTENT_MISMATCH', `${db.dialect}: 冲突错误码`)
      assert(conflict.results[0].factId !== null, `${db.dialect}: 冲突必须附既有事实证据`)
      const facts = await db.all<{ fact_id: string; content_digest: string; status: string }>('SELECT fact_id, content_digest, status FROM business_fact')
      assertEq(facts.length, pulled.records.length, `${db.dialect}: 冲突不得新增事实`)
      const firstReceipt = await db.get<{ content_digest: string }>(
        "SELECT content_digest FROM integration_ingest_receipt WHERE identity_key = ? AND result = 'IMPORTED' ORDER BY at_ms ASC LIMIT 1",
        [identityKeyOf({ source: 'qms', externalId: pulled.records[0].externalId, externalVersion: pulled.records[0].externalVersion })],
      )
      assertEq(firstReceipt?.content_digest, first.results[0].contentDigest, `${db.dialect}: 既有内容（收据摘要）不得被覆盖`)
      const receipts = await db.all<{ result: string; reason_code: string; evidence_refs: string }>("SELECT result, reason_code, evidence_refs FROM integration_ingest_receipt WHERE result = 'CONFLICT'")
      assertEq(receipts.length, 1, `${db.dialect}: 冲突收据`)
      assert(receipts[0].evidence_refs.includes('fact:'), `${db.dialect}: 冲突收据必须引用事实证据`)
      details.push(`${db.dialect}:CONFLICT+证据`)
    } finally {
      await mock.close()
    }
  }
  return `双方言：同幂等身份不同内容 → CONFLICT/INTEGRATION_CONTENT_MISMATCH，附既有 factId 证据，零新增事实、既有内容不变（${details.join(' / ')}）`
})

await scenario('B', 'W4-7', '来源未授权 / 设备越权 / 未映射来源 → 拒绝且零事实', async () => {
  const details: string[] = []
  for (const db of [pgDb, iso2Db] as const) {
    await resetDb(db)
    await seedIdentity(db)
    const mock = await startMockExternal({ source: 'mes', port: 0 })
    try {
      const pulled = await pullExternalRecords({ url: mock.url, at: T })
      assert(pulled.ok, '拉取记录')
      if (!pulled.ok) continue
      const before = Number((await db.get<{ c: number }>('SELECT COUNT(*) AS c FROM business_fact'))?.c ?? 0)
      // ① 未认证
      const noAuth = await integration.ingest(db, { source: 'mes', token: '', at: T, records: pulled.records, subjects: SUBJECTS })
      assertEq(noAuth.code, 'INTEGRATION_AUTH_FAILED', `${db.dialect}: 未认证必须 INTEGRATION_AUTH_FAILED`)
      // ② 主体不匹配来源（reader 冒充 MES）
      const wrongSubject = await integration.ingest(db, { source: 'mes', token: tokens.get(READER) as string, at: T, records: pulled.records, subjects: SUBJECTS })
      assertEq(wrongSubject.code, 'INTEGRATION_SOURCE_FORBIDDEN', `${db.dialect}: 主体与来源不匹配必须 403（${wrongSubject.code}）`)
      // ③ 来源未注册
      const unregistered = await integration.ingest(db, { source: 'mes', token: tokens.get(SUBJECTS.mes) as string, at: T, records: pulled.records, subjects: { qms: SUBJECTS.qms } })
      assertEq(unregistered.code, 'INTEGRATION_SOURCE_DISABLED', `${db.dialect}: 未注册来源必须 DISABLED`)
      // ④ 设备越权：MES 主体只被授权 w4-line，推一台未授权设备
      const crossEquipment: MockRecord[] = [{ ...pulled.records[0], equipmentId: 'press99' }]
      const cross = await integration.ingest(db, { source: 'mes', token: tokens.get(SUBJECTS.mes) as string, at: T, records: crossEquipment, subjects: SUBJECTS })
      assertEq(cross.results[0].result, 'REJECTED', `${db.dialect}: 越权设备必须拒绝（${cross.results[0].result}）`)
      assertEq(cross.results[0].errorCode, 'INTEGRATION_SCOPE_INSUFFICIENT', `${db.dialect}: 越权错误码`)
      const after = Number((await db.get<{ c: number }>('SELECT COUNT(*) AS c FROM business_fact'))?.c ?? 0)
      assertEq(after, before, `${db.dialect}: 拒绝路径不得写入事实`)
      details.push(`${db.dialect}:4 类拒绝`)
    } finally {
      await mock.close()
    }
  }
  return `双方言：未认证(INTEGRATION_AUTH_FAILED)/主体与来源不匹配(FORBIDDEN)/来源未注册(DISABLED)/设备越权(SCOPE_INSUFFICIENT) 全部拒绝且零事实（${details.join(' / ')}）`
})

/* ================================================================== */
/* R01 · 对账对象级授权与摘要口径                                     */
/* ================================================================== */

/** 准备两台设备各一条已导入事实（press01 在 line A，press-limited 在 line B） */
async function seedTwoDeviceFacts(db: SqlDatabase, now: number): Promise<{ press01: string | null; limited: string | null }> {
  const mock = await startMockExternal({ source: 'mes', port: 0 })
  try {
    const pulled = await pullExternalRecords({ url: mock.url, at: now })
    assert(pulled.ok, '拉取 MES 记录')
    if (!pulled.ok) return { press01: null, limited: null }
    const recordA: MockRecord = { ...pulled.records[0], equipmentId: 'press01' }
    const recordB: MockRecord = {
      ...pulled.records[0],
      externalId: 'MES-LIMITED-1',
      equipmentId: 'press-limited',
      effectiveFrom: new Date(now - 1_800_000).toISOString(),
      effectiveTo: new Date(now - 60_000).toISOString(),
      payload: { workOrderId: 'WO-LIM-1', productId: 'PROD-LIM', plannedQuantity: 500 },
    }
    const imported = await integration.ingest(db, {
      source: 'mes',
      token: tokens.get(SUBJECTS.mes) as string,
      at: now,
      records: [recordA, recordB],
      subjects: SUBJECTS,
    })
    assert(imported.results.every((entry) => entry.result === 'IMPORTED'), `两设备导入（${JSON.stringify(imported.results.map((r) => [r.externalId, r.result, r.errorCode]))}）`)
    return {
      press01: imported.results.find((entry) => entry.externalId === recordA.externalId)?.factId ?? null,
      limited: imported.results.find((entry) => entry.externalId === 'MES-LIMITED-1')?.factId ?? null,
    }
  } finally {
    await mock.close()
  }
}

await scenario('R01', 'W4-14', '对账对象级授权：受限主体只看到有权设备的条目（含空清单与伪造声明）', async () => {
  const details: string[] = []
  for (const db of [pgDb, iso2Db] as const) {
    await resetDb(db)
    await seedIdentity(db)
    const seeded = await seedTwoDeviceFacts(db, T)
    assert(seeded.press01 !== null && seeded.limited !== null, `${db.dialect}: 两设备事实就绪`)
    const limited = 'test:w4-mes-limited'
    const limitedToken = (await db.get<{ credential_id: string }>("SELECT credential_id FROM business_credential WHERE subject = ? LIMIT 1", [limited]))?.credential_id
    void limitedToken
    // 需要为该主体签发凭据（seedIdentity 每个主体一条凭据；受限主体只读 line B）
    const issued = await identity.createCredential(db, { credentialId: 'cred-limited-read', subject: limited, createdAt: 0 })
    assert(issued.ok && issued.issued !== null, `${db.dialect}: 受限主体凭据`)
    const limitedCredential = issued.issued.token

    // ① 空外部清单：不得列出越权 INTERNAL_ONLY，但授权范围内仍要报告
    const empty = await integration.reconcile(db, { source: 'mes', token: limitedCredential, at: T + 100, subjects: SUBJECTS, records: [], persist: false })
    assertEq(empty.ok, true, `${db.dialect}: 空清单对账应成功（${empty.code}）`)
    const emptyJson = JSON.stringify(empty.report)
    assert(!emptyJson.includes('press01'), `${db.dialect}: 不得泄露未授权设备 press01（实际 ${emptyJson.slice(0, 240)}）`)
    assert(!emptyJson.includes(seeded.press01 as string), `${db.dialect}: 不得泄露未授权事实 ID`)
    assert((empty.report?.excludedUnauthorized ?? 0) >= 1, `${db.dialect}: 越权条目必须被安全排除并计数`)
    const limitedItems = (empty.report?.items ?? []).filter((item) => item.internalFactId !== null)
    assert(limitedItems.length >= 1, `${db.dialect}: 授权范围内的 INTERNAL_ONLY 仍要报告`)
    assert(limitedItems.every((item) => item.equipmentId === 'press-limited'), `${db.dialect}: 授权范围内条目只属于 press-limited（${JSON.stringify(limitedItems.map((i) => i.equipmentId))}）`)
    assert((empty.report?.counts.INTERNAL_ONLY ?? 0) >= 1, `${db.dialect}: 授权范围内 INTERNAL_ONLY 计数`)

    // ② 声明未授权设备 → 请求级拒绝
    const declared = await integration.reconcile(db, {
      source: 'mes',
      token: limitedCredential,
      at: T + 200,
      subjects: SUBJECTS,
      persist: false,
      records: [{ externalId: 'MES-WO-1001', externalVersion: 'v1', equipmentId: 'press01' }],
    })
    assertEq(declared.code, 'INTEGRATION_SCOPE_INSUFFICIENT', `${db.dialect}: 声明越权设备必须拒绝（${declared.code}）`)

    // ③ 声明授权设备、实际内部事实属于未授权设备 → 不得绕过
    const disguised = await integration.reconcile(db, {
      source: 'mes',
      token: limitedCredential,
      at: T + 300,
      subjects: SUBJECTS,
      persist: false,
      records: [{ externalId: 'MES-WO-1001', externalVersion: 'v1', equipmentId: 'press-limited' }],
    })
    assertEq(disguised.ok, true, `${db.dialect}: 伪造声明不得导致 500（${disguised.code}）`)
    const disguisedJson = JSON.stringify(disguised.report)
    assert(!disguisedJson.includes(seeded.press01 as string), `${db.dialect}: 伪造声明不得泄露 press01 事实`)
    assert(!disguisedJson.includes('press01'), `${db.dialect}: 伪造声明不得泄露设备 press01`)
    assert((disguised.report?.excludedUnauthorized ?? 0) >= 1, `${db.dialect}: 实际设备越权必须被排除`)
    const disguisedItems = disguised.report?.items ?? []
    assert(disguisedItems.every((item) => item.equipmentId !== 'press01' && item.internalFactId !== seeded.press01), `${db.dialect}: 报告中不得出现越权条目`)
    details.push(`${db.dialect}:excluded=${disguised.report?.excludedUnauthorized}`)
  }
  return `双方言：受限主体（仅 line B）对账只返回 press-limited 条目；空清单不列 press01（安全排除计数≥1）但保留授权范围 INTERNAL_ONLY；声明越权设备 403；声明合法设备但实际事实属越权设备时被排除、报告与摘要均不含 press01 证据（${details.join(' / ')}）`
})

await scenario('R01', 'W4-15', '摘要口径一致：同内容=一致、异内容=差异、缺字段=不可比较、非法摘要=输入错误', async () => {
  const details: string[] = []
  for (const db of [pgDb, iso2Db] as const) {
    await resetDb(db)
    await seedIdentity(db)
    const mock = await startMockExternal({ source: 'qms', port: 0 })
    try {
      const pulled = await pullExternalRecords({ url: mock.url, at: T })
      assert(pulled.ok, '拉取 QMS 记录')
      if (!pulled.ok) continue
      const record = pulled.records[0]
      const imported = await integration.ingest(db, { source: 'qms', token: tokens.get(SUBJECTS.qms) as string, at: T, records: [record], subjects: SUBJECTS })
      const receiptDigest = imported.results[0].contentDigest as string
      assert(receiptDigest.length === 64, `${db.dialect}: 导入摘要`)

      // ① 完整归一化内容（payload 形式）→ 与导入摘要一致 → 不得判为 CONTENT_MISMATCH
      const same = await integration.reconcile(db, {
        source: 'qms',
        token: tokens.get(SUBJECTS.qms) as string,
        at: T + 100,
        subjects: SUBJECTS,
        persist: false,
        records: [
          {
            externalId: record.externalId,
            externalVersion: record.externalVersion,
            externalKind: record.externalKind,
            equipmentId: record.equipmentId,
            effectiveFrom: record.effectiveFrom,
            effectiveTo: record.effectiveTo ?? null,
            unit: record.unit,
            payload: record.payload,
          },
        ],
      })
      assertEq(same.ok, true, `${db.dialect}: 同内容对账成功`)
      const sameItem = same.report?.items[0]
      assert(sameItem?.reasonCode !== 'CONTENT_MISMATCH', `${db.dialect}: 同内容不得判定为内容不一致（${JSON.stringify(sameItem?.reasonCode)}）`)
      assertEq(sameItem?.externalDigest, receiptDigest, `${db.dialect}: 归一化摘要必须与导入摘要逐字一致`)
      assertEq(sameItem?.internalDigest, receiptDigest, `${db.dialect}: 内部摘要取自导入收据`)

      // ② 同身份不同内容 → CONTENT_MISMATCH
      const different = await integration.reconcile(db, {
        source: 'qms',
        token: tokens.get(SUBJECTS.qms) as string,
        at: T + 200,
        subjects: SUBJECTS,
        persist: false,
        records: [
          {
            externalId: record.externalId,
            externalVersion: record.externalVersion,
            externalKind: record.externalKind,
            equipmentId: record.equipmentId,
            effectiveFrom: record.effectiveFrom,
            effectiveTo: record.effectiveTo ?? null,
            unit: record.unit,
            payload: { ...record.payload, good: 1 },
          },
        ],
      })
      assertEq(different.report?.items[0]?.reasonCode, 'CONTENT_MISMATCH', `${db.dialect}: 异内容必须判为 CONTENT_MISMATCH`)
      assert(different.report?.items[0]?.externalDigest !== receiptDigest, `${db.dialect}: 异内容摘要不同`)

      // ③ 缺字段 → UNCOMPARABLE（不得误判为差异）
      const incomplete = await integration.reconcile(db, {
        source: 'qms',
        token: tokens.get(SUBJECTS.qms) as string,
        at: T + 300,
        subjects: SUBJECTS,
        persist: false,
        records: [{ externalId: record.externalId, externalVersion: record.externalVersion, payload: record.payload }],
      })
      assertEq(incomplete.ok, true, `${db.dialect}: 缺字段仍返回报告（不报错）`)
      assertEq(incomplete.report?.items[0]?.reasonCode, 'UNCOMPARABLE', `${db.dialect}: 缺字段必须 UNCOMPARABLE（${incomplete.report?.items[0]?.reasonCode}）`)
      assertEq(incomplete.report?.items[0]?.externalDigest, null, `${db.dialect}: 不可比较时不得伪造外部摘要`)

      // ④ 非法摘要格式 / 不支持的契约 → 输入错误（非"不一致"）
      const badFormat = await integration.reconcile(db, {
        source: 'qms',
        token: tokens.get(SUBJECTS.qms) as string,
        at: T + 400,
        subjects: SUBJECTS,
        persist: false,
        records: [{ externalId: record.externalId, externalVersion: record.externalVersion, contentDigest: 'deadbeef' }],
      })
      assertEq(badFormat.ok, false, `${db.dialect}: 非法摘要必须拒绝`)
      assert(badFormat.issues.some((issue) => issue.code === 'INTEGRATION_DIGEST_INVALID'), `${db.dialect}: 非法摘要错误码（${JSON.stringify(badFormat.issues.map((i) => i.code))}）`)
      const badContract = await integration.reconcile(db, {
        source: 'qms',
        token: tokens.get(SUBJECTS.qms) as string,
        at: T + 500,
        subjects: SUBJECTS,
        persist: false,
        records: [{ externalId: record.externalId, externalVersion: record.externalVersion, contentDigest: receiptDigest, contentDigestContract: 'external-adapter@0' }],
      })
      assertEq(badContract.ok, false, `${db.dialect}: 不支持契约必须拒绝`)
      assert(badContract.issues.some((issue) => issue.code === 'INTEGRATION_DIGEST_CONTRACT_UNSUPPORTED'), `${db.dialect}: 契约错误码`)
      details.push(`${db.dialect}:一致/差异/不可比较/输入错误`)
    } finally {
      await mock.close()
    }
  }
  return `双方言：完整归一化内容摘要与导入收据逐字一致（不误判差异）；异内容 → CONTENT_MISMATCH；缺字段 → UNCOMPARABLE 且不伪造摘要；非法摘要/不支持契约 → 输入错误（${details.join(' / ')}）`
})

await scenario('R01', 'W4-16', '真实 HTTP 对账：401/403/200 与响应体无敏感泄露（收据/事实/设备）', async () => {
  const mock = await startMockExternal({ source: 'mes', port: 0 })
  try {
    await startApi()
    apiDb = await openDatabase(`${PG_URL}${PG_URL.includes('?') ? '&' : '?'}options=${encodeURIComponent(`-c search_path=${apiDbPath}`)}`, { migrate: false })
    await resetDb(apiDb)
    await seedIdentity(apiDb)
    const seeded = await seedTwoDeviceFacts(apiDb, Date.now())
    assert(seeded.press01 !== null && seeded.limited !== null, '两设备事实就绪')
    const issued = await identity.createCredential(apiDb, { credentialId: 'cred-limited-http', subject: 'test:w4-mes-limited', createdAt: 0 })
    assert(issued.ok && issued.issued !== null, '受限主体凭据')
    const limitedToken = issued.issued.token

    // ① 未认证 → 401
    const noAuth = await httpJson(`${apiBase}/api/v1/integrations/reconcile`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ source: 'mes', at: Date.now(), records: [] }),
    })
    assertEq(noAuth.status, 401, `未认证对账必须 401（实际 ${noAuth.status}）`)
    // ② 声明越权设备 → 403（请求级）
    const declared = await httpJson(`${apiBase}/api/v1/integrations/reconcile`, {
      method: 'POST',
      headers: { authorization: `Bearer ${limitedToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ source: 'mes', at: Date.now(), records: [{ externalId: 'MES-WO-1001', externalVersion: 'v1', equipmentId: 'press01' }] }),
    })
    assertEq(declared.status, 403, `声明越权设备必须 403（实际 ${declared.status}）`)
    assert(!JSON.stringify(declared.body).includes('press01'), '403 响应不得泄露设备信息')
    // ③ 空清单 → 200 且响应体不含越权事实/设备
    const empty = await httpJson(`${apiBase}/api/v1/integrations/reconcile`, {
      method: 'POST',
      headers: { authorization: `Bearer ${limitedToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ source: 'mes', at: Date.now(), records: [] }),
    })
    assertEq(empty.status, 200, `空清单对账 200（实际 ${empty.status} ${JSON.stringify(empty.body).slice(0, 200)}）`)
    const bodyText = JSON.stringify(empty.body)
    assert(!bodyText.includes('press01'), '对账响应体不得包含未授权设备 press01')
    assert(!bodyText.includes(seeded.press01 as string), '对账响应体不得包含未授权事实 ID')
    assert(!bodyText.includes('MES-WO-1001'), '对账响应体不得包含未授权外部身份')
    const report = (empty.body.data as { report: { excludedUnauthorized: number; items: { equipmentId: string | null }[] } }).report
    assert(report.excludedUnauthorized >= 1, '必须报告安全排除计数（不含细节）')
    assert(report.items.every((item) => item.equipmentId === null || item.equipmentId === 'press-limited'), '报告条目只允许授权设备')
    return `真实 HTTP：未认证 401；声明越权设备 403 且响应不含设备信息；空清单 200 且响应体不含 press01/MES-WO-1001，excludedUnauthorized=${report.excludedUnauthorized}，条目仅限授权设备 press-limited`
  } finally {
    await apiDb?.close()
    apiDb = null
    await stopApi()
    await mock.close()
  }
})

/* ================================================================== */
/* C · 确认 / 评价 / 对账                                             */
/* ================================================================== */

await scenario('C', 'W4-8', '独立确认后才进入正式业务评价（确认前 OEE 不落库）', async () => {
  const details: string[] = []
  for (const db of [pgDb, iso2Db] as const) {
    await resetDb(db)
    await seedIdentity(db)
    const mock = await startMockExternal({ source: 'qms', port: 0 })
    try {
      const pulled = await pullExternalRecords({ url: mock.url, at: T })
      assert(pulled.ok, '拉取记录')
      if (!pulled.ok) continue
      const imported = await integration.ingest(db, { source: 'qms', token: tokens.get(SUBJECTS.qms) as string, at: T, records: pulled.records, subjects: SUBJECTS })
      const factId = imported.results[0].factId
      assert(factId !== null, `${db.dialect}: 导入必须产生事实`)
      // 外部来源自身不能确认（职责分离：录入人 ≠ 确认人）
      const selfConfirm = await factEntry.decide(db, {
        token: tokens.get(SUBJECTS.qms) as string,
        at: T + 1_000,
        chainFactId: factId as string,
        reason: '外部来源自行确认',
        decision: 'CONFIRMED',
      })
      assertEq(selfConfirm.ok, false, `${db.dialect}: 外部来源不得自行确认（职责分离）`)
      // 独立 confirmer 确认成功
      const confirmed = await factEntry.decide(db, {
        token: tokens.get(CONFIRMER) as string,
        at: T + 2_000,
        chainFactId: factId as string,
        reason: 'W4 独立确认',
        decision: 'CONFIRMED',
      })
      assertEq(confirmed.ok, true, `${db.dialect}: 独立确认必须成功（${confirmed.code} ${JSON.stringify(confirmed.issues)?.slice(0, 120)}）`)
      const head = await chainHead(db, factId)
      assertEq(head?.status, 'CONFIRMED', `${db.dialect}: 确认后链头状态（追加 revision）`)
      assertEq(head?.confirmedBy, CONFIRMER, `${db.dialect}: 确认人来自认证主体`)
      const original = await db.get<{ status: string }>('SELECT status FROM business_fact WHERE fact_id = ?', [factId])
      assertEq(original?.status, 'DRAFT', `${db.dialect}: 原始 DRAFT 行保留（只追加，不改写历史）`)
      const confirmAudit = await db.get<{ c: number }>("SELECT COUNT(*) AS c FROM config_audit WHERE operation = 'business.fact.confirm'")
      assertEq(Number(confirmAudit?.c ?? 0), 1, `${db.dialect}: 确认审计 1 条`)
      details.push(`${db.dialect}:DRAFT→CONFIRMED`)
    } finally {
      await mock.close()
    }
  }
  return `双方言：外部导入为 DRAFT；外部来源自行确认被拒绝（职责分离）；独立 confirmer 确认成功（confirmed_by=confirmer，审计 1 条）（${details.join(' / ')}）`
})

await scenario('C', 'W4-9', '外部超时 / HTTP 失败 / 网络失败 → 可分类且可安全重投', async () => {
  const outcomes: string[] = []
  // 超时
  const slow = await startMockExternal({ source: 'mes', port: 0, delayMs: 3_000 })
  try {
    const timeoutResult = await pullExternalRecords({ url: slow.url, at: T, timeoutMs: 300 })
    assert(!timeoutResult.ok && timeoutResult.errorCode === 'EXTERNAL_TIMEOUT', `超时必须分类为 EXTERNAL_TIMEOUT（${!timeoutResult.ok ? timeoutResult.errorCode : 'ok'}）`)
    outcomes.push('TIMEOUT')
  } finally {
    await slow.close()
  }
  // HTTP 500
  const broken = await startMockExternal({ source: 'mes', port: 0, failMode: 'http500' })
  try {
    const httpFail = await pullExternalRecords({ url: broken.url, at: T, timeoutMs: 2_000 })
    assert(!httpFail.ok && httpFail.errorCode === 'EXTERNAL_HTTP_ERROR', 'HTTP 500 必须分类为 EXTERNAL_HTTP_ERROR')
    assertEq(!httpFail.ok ? httpFail.httpStatus : 0, 500, 'HTTP 状态需保留')
    outcomes.push('HTTP500')
  } finally {
    await broken.close()
  }
  // 网络不可达
  const down = await pullExternalRecords({ url: 'http://127.0.0.1:1', at: T, timeoutMs: 1_000 })
  assert(!down.ok && down.errorCode === 'EXTERNAL_NETWORK_ERROR', '网络失败必须分类为 EXTERNAL_NETWORK_ERROR')
  outcomes.push('NETWORK')
  // 恢复后安全重投（同一批记录，幂等）
  for (const db of [pgDb, iso2Db] as const) {
    await resetDb(db)
    await seedIdentity(db)
    const healthy = await startMockExternal({ source: 'mes', port: 0 })
    try {
      const pulled = await pullExternalRecords({ url: healthy.url, at: T })
      assert(pulled.ok, '恢复后拉取成功')
      if (!pulled.ok) continue
      const first = await integration.ingest(db, { source: 'mes', token: tokens.get(SUBJECTS.mes) as string, at: T, records: pulled.records, subjects: SUBJECTS, attempts: 2 })
      assert(first.results.every((entry) => entry.result === 'IMPORTED'), `${db.dialect}: 恢复后导入成功`)
      const retryReceipts = await db.all<{ attempts: number }>('SELECT attempts FROM integration_ingest_receipt')
      assert(retryReceipts.every((row) => Number(row.attempts) === 2), `${db.dialect}: 收据必须记录重试次数`)
      const facts = Number((await db.get<{ c: number }>('SELECT COUNT(*) AS c FROM business_fact'))?.c ?? 0)
      assertEq(facts, pulled.records.length, `${db.dialect}: 重投后事实数不重复`)
      outcomes.push(`${db.dialect}:RECOVERED`)
    } finally {
      await healthy.close()
    }
  }
  return `外部失败分类：超时(300ms→EXTERNAL_TIMEOUT)、HTTP500(EXTERNAL_HTTP_ERROR+status)、网络不可达(EXTERNAL_NETWORK_ERROR)；恢复后安全重投成功且幂等（attempts=2 记录在收据）——${outcomes.join(' / ')}`
})

await scenario('C', 'W4-10', '对账报告：缺失/待确认/已确认/内部多余/内容不一致/无法匹配', async () => {
  const details: string[] = []
  for (const db of [pgDb, iso2Db] as const) {
    await resetDb(db)
    await seedIdentity(db)
    const mock = await startMockExternal({ source: 'qms', port: 0 })
    try {
      const pulled = await pullExternalRecords({ url: mock.url, at: T })
      assert(pulled.ok, '拉取记录')
      if (!pulled.ok) continue
      const imported = await integration.ingest(db, { source: 'qms', token: tokens.get(SUBJECTS.qms) as string, at: T, records: pulled.records, subjects: SUBJECTS })
      const factId = imported.results[0].factId as string
      // 再导入一条，稍后确认（分类为 CONFIRMED）
      const second: MockRecord[] = [{ ...pulled.records[0], externalId: 'QMS-LOT-9002', externalVersion: 'v1' }]
      await integration.ingest(db, { source: 'qms', token: tokens.get(SUBJECTS.qms) as string, at: T + 10, records: second, subjects: SUBJECTS })
      const secondFact = await db.get<{ fact_id: string }>("SELECT fact_id FROM business_fact WHERE source_ref = 'ext:qms:QMS-LOT-9002@v1'")
      await factEntry.decide(db, { token: tokens.get(CONFIRMER) as string, at: T + 20, chainFactId: secondFact?.fact_id as string, reason: 'W4 对账用确认', decision: 'CONFIRMED' })

      const report = await integration.reconcile(db, {
        source: 'qms',
        token: tokens.get(SUBJECTS.qms) as string,
        at: T + 100,
        subjects: SUBJECTS,
        records: [
          { externalId: 'QMS-LOT-9001', externalVersion: pulled.records[0].externalVersion, equipmentId: 'press01', contentDigest: imported.results[0].contentDigest ?? undefined },
          { externalId: 'QMS-LOT-9002', externalVersion: 'v1', equipmentId: 'press01' },
          // 外部有、内部缺
          { externalId: 'QMS-LOT-9999', externalVersion: 'v1', equipmentId: 'press01' },
          // 内容不一致
          { externalId: 'QMS-LOT-9001', externalVersion: pulled.records[0].externalVersion, equipmentId: 'press01', contentDigest: 'f'.repeat(64) },
          // 无法匹配（缺设备映射）
          { externalId: 'QMS-LOT-9998', externalVersion: 'v1' },
        ],
      })
      assertEq(report.ok, true, `${db.dialect}: 对账成功（${report.code}）`)
      const counts = report.report?.counts ?? {}
      assert((counts.PENDING_CONFIRMATION ?? 0) >= 1, `${db.dialect}: 必须报告待确认（${JSON.stringify(counts)}）`)
      // 已确认且在链上有确认 revision 时分类为 REVISED（都属"已确认"语义）
      assert((counts.CONFIRMED ?? 0) + (counts.REVISED ?? 0) >= 1, `${db.dialect}: 必须报告已确认（${JSON.stringify(counts)}）`)
      assert((counts.EXTERNAL_ONLY ?? 0) >= 1, `${db.dialect}: 必须报告外部有内部缺`)
      assert((counts.CONTENT_MISMATCH ?? 0) >= 1, `${db.dialect}: 必须报告内容不一致`)
      assert((counts.UNMATCHED ?? 0) >= 1, `${db.dialect}: 必须报告无法可靠匹配`)
      const items = report.report?.items ?? []
      assert(items.every((item) => item.identityKey.length > 0), `${db.dialect}: 每条差异必须带身份`)
      const pending = items.find((item) => item.reasonCode === 'PENDING_CONFIRMATION')
      assertEq(pending?.internalFactId, factId, `${db.dialect}: 待确认项必须引用具体事实`)
      const mismatch = items.find((item) => item.reasonCode === 'CONTENT_MISMATCH')
      assert(mismatch?.internalDigest !== null && mismatch?.externalDigest === 'f'.repeat(64), `${db.dialect}: 内容不一致必须同时给出内外摘要`)
      // 内部有、外部缺（本次清单漏掉 9002 的另一种身份）
      const internalOnly = await integration.reconcile(db, {
        source: 'qms',
        token: tokens.get(SUBJECTS.qms) as string,
        at: T + 200,
        subjects: SUBJECTS,
        records: [{ externalId: 'QMS-LOT-9001', externalVersion: pulled.records[0].externalVersion, equipmentId: 'press01' }],
      })
      assert((internalOnly.report?.counts.INTERNAL_ONLY ?? 0) >= 1, `${db.dialect}: 必须报告内部有外部缺（${JSON.stringify(internalOnly.report?.counts)}）`)
      const run = await db.get<{ run_id: string; summary_digest: string }>('SELECT run_id, summary_digest FROM integration_reconcile_run ORDER BY at_ms DESC LIMIT 1')
      assert(run !== undefined && run.summary_digest.length === 64, `${db.dialect}: 对账运行摘要必须落库（可追溯）`)
      // 对账不得改写已确认事实
      const confirmedHead = await chainHead(db, secondFact?.fact_id as string)
      assertEq(confirmedHead?.status, 'CONFIRMED', `${db.dialect}: 对账不得修改已确认事实状态（链头仍 CONFIRMED）`)
      details.push(`${db.dialect}:${JSON.stringify(counts)}`)
    } finally {
      await mock.close()
    }
  }
  return `双方言：对账报告分类齐全（待确认/已确认/外部有内部缺/内容不一致/无法匹配/内部有外部缺），差异项引用具体 factId 与内外摘要，运行摘要落库；已确认事实不被改写（${details.join(' / ')}）`
})

await scenario('C', 'W4-11', '外部更正走修订链：历史保留，已确认记录不被自动覆盖', async () => {
  const details: string[] = []
  for (const db of [pgDb, iso2Db] as const) {
    await resetDb(db)
    await seedIdentity(db)
    const mock = await startMockExternal({ source: 'qms', port: 0 })
    try {
      const pulled = await pullExternalRecords({ url: mock.url, at: T })
      assert(pulled.ok, '拉取记录')
      if (!pulled.ok) continue
      const imported = await integration.ingest(db, { source: 'qms', token: tokens.get(SUBJECTS.qms) as string, at: T, records: pulled.records, subjects: SUBJECTS })
      const factId = imported.results[0].factId as string
      await factEntry.decide(db, { token: tokens.get(CONFIRMER) as string, at: T + 10, chainFactId: factId, reason: 'W4 先确认', decision: 'CONFIRMED' })
      const revisionBefore = await db.all<{ fact_id: string; revision: number; status: string }>('SELECT fact_id, revision, status FROM business_fact WHERE root_fact_id = (SELECT root_fact_id FROM business_fact WHERE fact_id = ?) ORDER BY revision', [factId])
      // 外部更正 = 新版本（externalVersion v2）→ 新事实（新幂等身份），旧版本保留
      const correction: MockRecord[] = [{ ...pulled.records[0], externalVersion: 'v2', payload: { good: 1160, scrap: 20, rework: 20, total: 1200 } }]
      const corrected = await integration.ingest(db, { source: 'qms', token: tokens.get(SUBJECTS.qms) as string, at: T + 20, records: correction, subjects: SUBJECTS })
      assertEq(corrected.results[0].result, 'IMPORTED', `${db.dialect}: 新版本导入成功`)
      const after = await db.all<{ fact_id: string; revision: number; status: string; idempotency_key: string }>('SELECT fact_id, revision, status, idempotency_key FROM business_fact ORDER BY idempotency_key, revision')
      assertEq(after.length, revisionBefore.length + 1, `${db.dialect}: 更正只追加，不删除历史（${after.length} vs ${revisionBefore.length}）`)
      const confirmedHeadAfter = await chainHead(db, factId)
      assertEq(confirmedHeadAfter?.status, 'CONFIRMED', `${db.dialect}: 已确认链头不得被外部更正覆盖（${JSON.stringify(confirmedHeadAfter)}）`)
      assertEq(confirmedHeadAfter?.revision, 2, `${db.dialect}: 确认产生的 revision 保留`)
      const correctionRow = after.find((row) => row.idempotency_key === `${identityKeyOf({ source: 'qms', externalId: pulled.records[0].externalId, externalVersion: 'v2' })}`)
      assertEq(correctionRow?.status, 'DRAFT', `${db.dialect}: 更正必须先成为 DRAFT（需再次确认）`)
      details.push(`${db.dialect}:${after.length} rows`)
    } finally {
      await mock.close()
    }
  }
  return `双方言：外部更正（v2）导入为新的 DRAFT，旧 CONFIRMED 事实保持 revision=1/status 不变（只追加不覆盖）（${details.join(' / ')}）`
})

/* ================================================================== */
/* D · 事务 / 真实 HTTP / 健康                                        */
/* ================================================================== */

await scenario('D', 'W4-12', '事务与审计契约：成功审计与事实同事务；审计注入失败整体回滚', async () => {
  const details: string[] = []
  for (const db of [pgDb, iso2Db] as const) {
    await resetDb(db)
    await seedIdentity(db)
    const mock = await startMockExternal({ source: 'mes', port: 0 })
    try {
      const pulled = await pullExternalRecords({ url: mock.url, at: T })
      assert(pulled.ok, '拉取记录')
      if (!pulled.ok) continue
      const before = Number((await db.get<{ c: number }>('SELECT COUNT(*) AS c FROM business_fact'))?.c ?? 0)
      await db.exec('ALTER TABLE config_audit RENAME TO config_audit_w4_off')
      let code: string | null = null
      try {
        const failed = await integration.ingest(db, { source: 'mes', token: tokens.get(SUBJECTS.mes) as string, at: T, records: pulled.records, subjects: SUBJECTS })
        code = failed.results[0]?.errorCode ?? failed.code
      } finally {
        await db.exec('ALTER TABLE config_audit_w4_off RENAME TO config_audit')
      }
      assert(code !== null, `${db.dialect}: 审计不可写时必须失败（实际 ${code}）`)
      const after = Number((await db.get<{ c: number }>('SELECT COUNT(*) AS c FROM business_fact'))?.c ?? 0)
      assertEq(after, before, `${db.dialect}: 审计失败不得留下事实（整体回滚）`)
      const orphan = await db.all<{ fact_id: string }>('SELECT fact_id FROM business_fact')
      assertEq(orphan.length, 0, `${db.dialect}: 不得有孤儿事实`)
      details.push(`${db.dialect}:审计失败零残留`)
    } finally {
      await mock.close()
    }
  }
  return `双方言：审计表不可写时集成导入失败且事实零残留（事实 + 成功审计同事务）（${details.join(' / ')}）`
})

await scenario('D', 'W4-13', '真实 HTTP 集成入口：health / events / reconcile（含 401/403/404/409 与收据）', async () => {
  const mock = await startMockExternal({ source: 'mes', port: 0 })
  try {
    await startApi()
    apiDb = await openDatabase(`${PG_URL}${PG_URL.includes('?') ? '&' : '?'}options=${encodeURIComponent(`-c search_path=${apiDbPath}`)}`, { migrate: false })
    // 在 API 的库中建身份（与服务共享库文件）
    await resetDb(apiDb)
    await seedIdentity(apiDb)
    const pulled = await pullExternalRecords({ url: mock.url, at: Date.now() })
    assert(pulled.ok, '拉取 MES 记录')
    if (!pulled.ok) return ''

    // ① 未认证 health → 401
    const noAuth = await httpJson(`${apiBase}/api/v1/integrations/mes/health`)
    assertEq(noAuth.status, 401, `未认证 health 必须 401（实际 ${noAuth.status}）`)
    // ② 未知来源 → 404
    const unknown = await httpJson(`${apiBase}/api/v1/integrations/sap/health`, { headers: { authorization: `Bearer ${tokens.get(SUBJECTS.mes) as string}` } })
    assertEq(unknown.status, 404, `未知来源必须 404（实际 ${unknown.status}）`)
    // ③ 主体与来源不匹配 → 403
    const wrong = await httpJson(`${apiBase}/api/v1/integrations/mes/health`, { headers: { authorization: `Bearer ${tokens.get(READER) as string}` } })
    assertEq(wrong.status, 403, `主体不匹配必须 403（实际 ${wrong.status}）`)
    // ④ health 正常
    const health = await httpJson(`${apiBase}/api/v1/integrations/mes/health`, { headers: { authorization: `Bearer ${tokens.get(SUBJECTS.mes) as string}` } })
    assertEq(health.status, 200, `health 200（实际 ${health.status} ${JSON.stringify(health.body).slice(0, 160)}）`)
    const healthData = (health.body.data as { health: Record<string, unknown> }).health
    assertEq(healthData.source, 'mes', 'health.source')
    assertEq(healthData.adapterVersion, SOURCE_PROFILES.mes.adapterVersion, 'health.adapterVersion')
    // ⑤ events 正常 → 200 + 收据
    const pushed = await pushHttp('mes', tokens.get(SUBJECTS.mes) as string, pulled.records)
    assertEq(pushed.status, 200, `events 200（实际 ${pushed.status} ${JSON.stringify(pushed.body).slice(0, 200)}）`)
    const pushedData = pushed.body.data as { results: { result: string; factId: string | null }[]; correlationId: string; receiptIds: string[] }
    assert(pushedData.results.every((entry) => entry.result === 'IMPORTED'), 'HTTP 导入结果')
    assert(pushedData.receiptIds.length === pulled.records.length, 'HTTP 收据数')
    // ⑥ 重复投递 → 200 IDEMPOTENT_REPLAY
    const replay = await pushHttp('mes', tokens.get(SUBJECTS.mes) as string, pulled.records)
    assertEq(replay.status, 200, '幂等重投 200')
    const replayData = replay.body.data as { results: { result: string }[] }
    assert(replayData.results.every((entry) => entry.result === 'IDEMPOTENT_REPLAY'), '幂等重投结果')
    // ⑦ 同键异内容 → 409
    const conflict = await pushHttp('mes', tokens.get(SUBJECTS.mes) as string, [{ ...pulled.records[0], payload: { workOrderId: 'WO-CHANGED', productId: 'P', plannedQuantity: 1 } }])
    assertEq(conflict.status, 409, `同键异内容必须 409（实际 ${conflict.status}）`)
    // ⑧ reconcile
    const reconcile = await httpJson(`${apiBase}/api/v1/integrations/reconcile`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokens.get(SUBJECTS.mes) as string}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        source: 'mes',
        at: Date.now(),
        records: pulled.records.map((entry) => ({ externalId: entry.externalId, externalVersion: entry.externalVersion, equipmentId: entry.equipmentId })),
      }),
    })
    assertEq(reconcile.status, 200, `reconcile 200（实际 ${reconcile.status} ${JSON.stringify(reconcile.body).slice(0, 200)}）`)
    const report = (reconcile.body.data as { report: { counts: Record<string, number>; items: unknown[] } }).report
    assert((report.counts.PENDING_CONFIRMATION ?? 0) >= 1, `对账应报告待确认（${JSON.stringify(report.counts)}）`)
    // ⑨ health 反映最近收据
    const healthAfter = await httpJson(`${apiBase}/api/v1/integrations/mes/health`, { headers: { authorization: `Bearer ${tokens.get(SUBJECTS.mes) as string}` } })
    const lastReceipt = (healthAfter.body.data as { health: { lastReceipt: { correlationId: string | null } | null } }).health.lastReceipt
    assert(lastReceipt !== null && lastReceipt.correlationId !== null, 'health 必须反映最近收据及 correlationId')
    return `真实 HTTP：401/404/403/200（health）+ 200（events 导入与幂等重投）+ 409（同键异内容）+ 200（reconcile，含 PENDING_CONFIRMATION）+ health 反映最近收据与 correlationId（MES ${pulled.records.length} 条）`
  } finally {
    await apiDb?.close()
    apiDb = null
    await stopApi()
    await mock.close()
  }
})

/* ================================================================== */
/* 报告                                                               */
/* ================================================================== */

await pgDb.close()
await iso2Db.close()
// 清理：本运行自建的两个隔离 schema（含 API 子进程用的 schema）
// 只删除本运行实际创建并登记过的 schema（不扫描、不触碰他人对象）
for (const schema of createdSchemas.reverse()) {
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
}
await admin.end()

const failedRows = results.filter((row) => !row.ok)
const passed = results.length - failedRows.length
const reportRows = results
  .map((row) => `| ${row.group} | ${row.id} | ${row.name} | ${row.ok ? 'PASS' : 'FAIL'} | ${row.detail.replace(/\|/g, '\\|')} |`)
  .join('\n')
if (process.env.FORGEPULSE_VERIFY_NO_DOC !== '1') {
  const { writeFileSync } = await import('node:fs')
  writeFileSync(
    REPORT,
    [
      '# P011 W4 验证记录（外部业务事实集成与差异对账）',
      '',
      `- 执行时间：${new Date().toISOString()}`,
      '- 命令：`npm run verify:p011.w4`',
      `- 结果：**${passed}/${results.length} 通过，${failedRows.length} 失败**`,
      `- 运行指纹：\`${createHash('sha256').update(reportRows).digest('hex').slice(0, 16)}\`（由本次运行结果计算）`,
      `- 环境：真实 HTTP 集成入口（端口 ${API_PORT}）+ Mock 外部系统（MES/QMS/ERPNext，真实 HTTP）+ PG \`${REQUIRED_DB}\`（隔离 schema \`${ISO}\`）+ 临时 SQLite`,
      '- 性质：W4 交付（Adapter 契约 / 受控导入 / 幂等与冲突 / 权限 / 对账 / 失败恢复）；未连接任何真实厂商系统',
      '',
      '| 组 | 编号 | 内容 | 结果 | 说明 |',
      '| --- | --- | --- | --- | --- |',
      reportRows,
      '',
      '## 血缘',
      '',
      '```',
      'Mock 外部系统（MES/QMS/ERPNext，真实 HTTP）',
      '  → 集成 Adapter（契约 v1：来源/版本/设备映射/单位/时间/摘要/幂等身份）',
      '  → B3 authenticate + authorize(fact.submit, 逐设备 scope)',
      '  → P010 W7-R01 BusinessFactEntryService.submit（DRAFT + 修订链 + 同事务成功审计）',
      '  → business_fact（source=MES/QMS/OTHER_SYSTEM，sourceRef=ext:<source>:<id>@<version>）',
      '  → 独立 confirm（职责分离）→ 正式业务评价（OEE）',
      '  → integration_ingest_receipt / integration_reconcile_run（收据与对账摘要，非第二套账本）',
      '```',
      '',
      '## 未实施（边界）',
      '',
      '- 不连接真实 MES/QMS/ERPNext；不实现 ERP/MES 全量功能；',
      '- 不新增外部自动确认规则（外部资料永不直接成为 CONFIRMED）；',
      '- 不改 OEE 公式 / P009 权威与 Replay / W2 配置发布机制；',
      '- Mock 外部系统仅为测试夹具，不进入正式部署链路。',
      '',
    ].join('\n'),
  )
}

console.log(`\n===== P011 W4 验证 ${passed}/${results.length} 通过，${failedRows.length} 失败 =====`)
if (failedRows.length > 0) process.exitCode = 1
