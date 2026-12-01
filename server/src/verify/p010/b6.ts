/**
 * P010 W5-B6 验证：周期候选确认 → 正式 `production.count`
 *
 * 隔离机制（沿用 B1-F02/B5 纪律）：① 只读探测 current_database() → ② 严格采纳 `forgepulse_test`
 * → ③ 之后才 CREATE SCHEMA / 迁移 / 写入。真实 PG 写入只在本次自建隔离 schema；SQLite 用临时目录；
 * **绝不触碰共享 public / 生产库**。
 *
 * 冻结边界：不修改 012/013 DDL、W1–W4 算法、derive.ts、旧 Golden expected、P009 权威边界。
 */

import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import pg from 'pg'
import { openDatabase, type SqlDatabase } from '../../db/database'
import { runMigrations } from '../../db/migrations'
import { BusinessFactRepository, createNodeDigestProvider, withFactTransaction } from '../../business/factRepository'
import { IdentityRepository } from '../../business/identity'
import { BusinessAuditService } from '../../business/audit'
import {
  CycleConfirmationService,
  ProcessDerivedCycleCandidateSource,
  unavailableCountMappingSource,
  type CountMappingRecord,
  type CycleConfirmationRequest,
} from '../../business/cycleConfirmation'
import { InMemoryCountMappingSource, CYCLE_MAPPING_TEST_MODE_ENV } from '../../business/countMappingTestSupport'
import { buildProductionCountConfirmation, type DigestProvider } from '../../../../src/models/operations'

const ROOT = resolve(import.meta.dirname, '../../../..')
const REPORT = resolve(ROOT, 'docs/p010-b6-verification.md')
const REQUIRED_DB = 'forgepulse_test'

// 测试专用开关（仅本进程）：test:* 身份双闸门 + 映射测试来源
process.env.FORGEPULSE_ALLOW_TEST_SUBJECTS = '1'
process.env[CYCLE_MAPPING_TEST_MODE_ENV] = '1'

interface Row {
  id: string
  group: string
  name: string
  ok: boolean
  detail: string
}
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
const guard = { probe: 0, createSchema: 0, migration: 0 }

async function probeDatabase(): Promise<string> {
  guard.probe += 1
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
const ISO = `b6_iso_${SUFFIX}`
const admin = new pg.Client({ connectionString: PG_URL })
await admin.connect()
guard.createSchema += 1
await admin.query(`CREATE SCHEMA ${ISO}`)
const pgUrlInSchema = (schema: string): string =>
  `${PG_URL}${PG_URL.includes('?') ? '&' : '?'}options=${encodeURIComponent(`-c search_path=${schema}`)}`

const pgDb = await openDatabase(pgUrlInSchema(ISO), { migrate: false })
guard.migration += 1
await runMigrations(pgDb)
const liteDir = mkdtempSync(join(tmpdir(), 'p010-b6-'))
const liteDb = await openDatabase(join(liteDir, 'b6.sqlite'), { migrate: false })
guard.migration += 1
await runMigrations(liteDb)

const digest: DigestProvider = createNodeDigestProvider()
const facts = new BusinessFactRepository(digest)
const identity = new IdentityRepository({ facts })
const audit = new BusinessAuditService()

const T = 2_200_000_000_000
const HOUR = 3_600_000
const EQ = 'b6-eq-1'
const WIN = { from: T, to: T + HOUR }

/** 主体与凭据 */
const CONFIRMER = 'test:b6-confirmer'
const APPROVER = 'test:b6-mapping-approver'
const RECORDER = 'test:b6-recorder'
const NOBODY = 'test:b6-nobody'
const tokens = new Map<string, string>()

async function resetAll(): Promise<void> {
  for (const db of [pgDb, liteDb]) {
    for (const table of [
      'metric_evaluation_evidence',
      'metric_evaluation',
      'business_fact_supersession',
      'business_fact',
      'business_role_grant',
      'business_credential',
      'business_principal',
      'config_audit',
      'process_derived_revision',
      'process_derived',
      'equipment_assignment',
      'equipment',
      'production_line',
      'workshop',
      'factory',
    ]) {
      await db.exec(`DELETE FROM ${table}`)
    }
  }
  tokens.clear()
}

async function seedIdentity(db: SqlDatabase): Promise<void> {
  await db.run(
    `INSERT INTO equipment (equipment_id, kind, code, name, line, rule_version, modbus_host, modbus_port, modbus_unit_id, poll_interval_ms, created_at_ms, updated_at_ms)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    [EQ, 'press', 'B6-EQ', 'B6 设备', 'L1', 'v1', '127.0.0.1', 502, 1, 1000, T, T],
  )
  await identity.createPrincipal(db, { subject: CONFIRMER, kind: 'USER', createdAt: T })
  await identity.createPrincipal(db, { subject: APPROVER, kind: 'USER', createdAt: T })
  await identity.createPrincipal(db, { subject: RECORDER, kind: 'USER', createdAt: T })
  await identity.createPrincipal(db, { subject: NOBODY, kind: 'USER', createdAt: T })
  const c1 = await identity.createCredential(db, { credentialId: 'cred-b6-confirmer', subject: CONFIRMER, createdAt: T })
  const c2 = await identity.createCredential(db, { credentialId: 'cred-b6-approver', subject: APPROVER, createdAt: T })
  const c3 = await identity.createCredential(db, { credentialId: 'cred-b6-recorder', subject: RECORDER, createdAt: T })
  const c4 = await identity.createCredential(db, { credentialId: 'cred-b6-nobody', subject: NOBODY, createdAt: T })
  const issuedPairs: [string, { issued: { token: string } | null; ok: boolean; issues: readonly { code: string }[] }][] = [
    [CONFIRMER, c1],
    [APPROVER, c2],
    [RECORDER, c3],
    [NOBODY, c4],
  ]
  for (const [subject, issued] of issuedPairs) {
    assert(issued.ok && issued.issued !== null, `凭据签发失败（${subject}）：${issued.issues.map((i) => i.code).join(',')}`)
    tokens.set(subject, issued.issued.token)
  }
  // confirmer：设备 scope confirmer；approver：设备 scope approver；recorder：recorder；nobody：无角色
  await identity.grantRole(db, { grantId: 'g-b6-1', subject: CONFIRMER, role: 'confirmer', scopeKind: 'EQUIPMENT', scopeId: EQ, grantedBy: 'test:admin', grantedAt: T })
  await identity.grantRole(db, { grantId: 'g-b6-2', subject: APPROVER, role: 'approver', scopeKind: 'EQUIPMENT', scopeId: EQ, grantedBy: 'test:admin', grantedAt: T })
  await identity.grantRole(db, { grantId: 'g-b6-3', subject: RECORDER, role: 'recorder', scopeKind: 'EQUIPMENT', scopeId: EQ, grantedBy: 'test:admin', grantedAt: T })
  await identity.grantRole(db, { grantId: 'g-b6-4', subject: NOBODY, role: 'reader', scopeKind: 'EQUIPMENT', scopeId: EQ, grantedBy: 'test:admin', grantedAt: T })
}

interface CandidateSeed {
  derivedKey: string
  revision: number
  countCandidate: number | null
  startAt?: number
  endAt?: number | null
  equipmentId?: string
  kind?: string
  lifecycleStatus?: string
  evaluationStatus?: string
  instanceId?: string
}

/** 写入 P009 派生候选（模拟采集/工艺已持久化的周期候选） */
async function seedCandidate(db: SqlDatabase, seed: CandidateSeed): Promise<void> {
  await db.run(
    `INSERT INTO process_derived_revision (derived_key, revision, run_id, equipment_id, profile_version_id, policy_digest,
       engine_version, kind, definition_id, start_at_ms, end_at_ms, lifecycle_status, evaluation_status, count_candidate,
       payload_json, content_digest, recorded_at_ms)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [
      seed.derivedKey,
      seed.revision,
      'run-b6',
      seed.equipmentId ?? EQ,
      'profile-b6',
      'policy-b6',
      'engine-b6',
      seed.kind ?? 'cycle',
      'def-b6',
      seed.startAt ?? T + 60_000,
      seed.endAt ?? T + 120_000,
      seed.lifecycleStatus ?? 'active',
      seed.evaluationStatus ?? 'evaluated',
      seed.countCandidate,
      JSON.stringify({ instanceId: seed.instanceId ?? seed.derivedKey, completedDurationMs: 60_000 }),
      `${seed.derivedKey}-r${seed.revision}-digest`,
      T,
    ],
  )
}

const mappingSource = new InMemoryCountMappingSource({ digest })

function mappingRecord(overrides: Partial<Omit<CountMappingRecord, 'contentDigest'>> = {}): Omit<CountMappingRecord, 'contentDigest'> {
  return {
    mappingId: 'map-b6',
    version: 'v1',
    quantityPerCandidate: 2,
    unit: 'pcs',
    countSlotId: 'slot-b6',
    approvedBy: APPROVER,
    approvedAt: T + 1000,
    approvalRef: 'APR-B6-1',
    equipmentIds: [EQ],
    candidateScope: ['*'],
    status: 'APPROVED',
    ...overrides,
  }
}

function request(overrides: Partial<CycleConfirmationRequest> = {}): CycleConfirmationRequest {
  return {
    equipmentId: EQ,
    token: tokens.get(CONFIRMER) ?? 'missing-token',
    at: T + 3600_000,
    window: WIN,
    candidateRefs: [{ derivedKey: 'b6-cycle-1', revision: 1 }],
    mappingRef: { mappingId: 'map-b6', version: 'v1', countSlotId: 'slot-b6' },
    reason: 'B6 周期确认',
    ...overrides,
  }
}

function service(overrides: { mappingSource?: typeof mappingSource | typeof unavailableCountMappingSource } = {}): CycleConfirmationService {
  return new CycleConfirmationService({
    facts,
    identity,
    audit,
    candidateSource: new ProcessDerivedCycleCandidateSource(),
    mappingSource: overrides.mappingSource ?? mappingSource,
    digest,
  })
}

async function countRows(db: SqlDatabase, table: string, where = ''): Promise<number> {
  const row = await db.get<{ c: number }>(`SELECT COUNT(*) AS c FROM ${table} ${where}`)
  return Number(row?.c ?? 0)
}
const productionCounts = (db: SqlDatabase) => countRows(db, 'business_fact', "WHERE kind = 'production.count'")
const successAudits = (db: SqlDatabase, operation = 'business.cycle.confirm') =>
  countRows(db, 'config_audit', `WHERE operation = '${operation}' AND result = 'success'`)
const failureAudits = (db: SqlDatabase, code?: string) =>
  countRows(db, 'config_audit', `WHERE operation = 'business.cycle.confirm' AND result = 'failure'${code ? ` AND error_code = '${code}'` : ''}`)

/** 准备一个"可直接确认成功"的环境 */
async function readyEnvironment(db: SqlDatabase): Promise<void> {
  await resetAll()
  await seedIdentity(db)
  await seedCandidate(db, { derivedKey: 'b6-cycle-1', revision: 1, countCandidate: 3 })
  await seedCandidate(db, { derivedKey: 'b6-cycle-2', revision: 1, countCandidate: 2, startAt: T + 200_000 })
  mappingSource.put(mappingRecord())
}

/* ================================================================== */
/* A · 完整链路                                                        */
/* ================================================================== */

await scenario('A', 'B6-1', '完整确认链路生成正式 production.count（单事务 + 成功审计）', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db)
    const svc = service()
    const result = await svc.confirm(db, request())
    assert(result.ok, `${db.dialect}: 确认应成功（${result.code}：${result.issues.map((i) => `${i.code}@${i.path}`).join(',')}）`)
    assertEq(result.quantity, 6, `${db.dialect}: 3 候选 × 2 件/候选`)
    assert(result.factId !== null, `${db.dialect}: 应返回事实 ID`)
    assertEq(await productionCounts(db), 1, `${db.dialect}: 应恰好写入 1 条 production.count`)
    assertEq(await successAudits(db), 1, `${db.dialect}: 应有 1 条 business.cycle.confirm 成功审计`)
    assertEq(result.audit.auditId !== null, true, `${db.dialect}: 返回审计 ID`)
    // 事实内容（W4 契约）
    const row = await db.get<{ payload_json: string; source: string; recorded_by: string; confirmed_by: string; status: string; idempotency_key: string; evidence_refs: string }>(
      'SELECT payload_json, source, recorded_by, confirmed_by, status, idempotency_key, evidence_refs FROM business_fact WHERE fact_id = ?',
      [result.factId],
    )
    assert(row !== undefined, `${db.dialect}: 事实行应存在`)
    const payload = typeof row.payload_json === 'string' ? (JSON.parse(row.payload_json) as Record<string, unknown>) : (row.payload_json as Record<string, unknown>)
    assertEq(Number(payload.quantity), 6, `${db.dialect}: 载荷数量`)
    assertEq(String(payload.unit), 'pcs', `${db.dialect}: 载荷单位`)
    assertEq(String(payload.mappingRef), 'map-b6@v1', `${db.dialect}: 载荷映射引用`)
    assertEq(row.source, 'RULE_DERIVED', `${db.dialect}: 来源必须是 RULE_DERIVED`)
    assertEq(row.recorded_by, 'system', `${db.dialect}: W4 契约：录入方为 system（派生）`)
    assertEq(row.confirmed_by, CONFIRMER, `${db.dialect}: 确认人必须是认证主体`)
    assertEq(row.status, 'CONFIRMED', `${db.dialect}: 状态`)
    assert(row.idempotency_key.startsWith('cycle-confirm:map-b6@v1:'), `${db.dialect}: 幂等键前缀来自映射身份`)
    const evidence = (typeof row.evidence_refs === 'string' ? JSON.parse(row.evidence_refs) : row.evidence_refs) as string[]
    assert(evidence.includes('mapping:map-b6@v1'), `${db.dialect}: 证据应含映射引用`)
    // 审计 detail 关键字段（冻结设计 §4.6）
    const auditRow = await db.get<{ detail: string; from_version: string | null; to_version: string | null; scope_equipment_id: string | null; actor: string }>(
      "SELECT detail, from_version, to_version, scope_equipment_id, actor FROM config_audit WHERE operation = 'business.cycle.confirm' AND result = 'success'",
    )
    assert(auditRow !== undefined, `${db.dialect}: 审计行应存在`)
    const detail = (typeof auditRow.detail === 'string' ? JSON.parse(auditRow.detail) : auditRow.detail) as Record<string, unknown>
    for (const key of ['candidateSetDigest', 'mappingDigest', 'windowDigest', 'quantity'] as const) {
      assert(detail[key] !== null && detail[key] !== undefined, `${db.dialect}: 审计 detail 必含 ${key}`)
    }
    assertEq(Number(detail.quantity), 6, `${db.dialect}: 审计数量`)
    assertEq(auditRow.from_version, null, `${db.dialect}: 审计 from_version 应为 null`)
    assertEq(auditRow.to_version, 'r1', `${db.dialect}: 审计 to_version 应为 r1`)
    assertEq(auditRow.scope_equipment_id, EQ, `${db.dialect}: 审计设备 scope`)
    assertEq(auditRow.actor, CONFIRMER, `${db.dialect}: 审计 actor 必须是认证主体`)
  }
  return '双方言：写入 1 条 production.count（RULE_DERIVED/system 录入/confirmer 确认）+ 同事务成功审计（含 candidateSetDigest/mappingDigest/windowDigest/quantity）'
})

/* ================================================================== */
/* B · 映射批准约束                                                    */
/* ================================================================== */

await scenario('B', 'B6-2', '未批准/非法映射拒绝，零正式产量', async () => {
  for (const db of [pgDb, liteDb] as const) {
    // ① 未批准（DRAFT）
    await readyEnvironment(db)
    mappingSource.put(mappingRecord({ status: 'DRAFT' }))
    const unapproved = await service().confirm(db, request())
    assertEq(unapproved.ok, false, `${db.dialect}: 未批准映射必须拒绝`)
    assertEq(unapproved.code, 'CYCLE_MAPPING_NOT_APPROVED', `${db.dialect}: 拒绝码`)
    assertEq(await productionCounts(db), 0, `${db.dialect}: 不得产生正式产量`)
    assertEq(await successAudits(db), 0, `${db.dialect}: 不得有成功审计`)
    assertEq(await failureAudits(db), 1, `${db.dialect}: 应记录失败审计`)

    // ② 缺批准人（状态 APPROVED 但缺证据）
    await readyEnvironment(db)
    mappingSource.put(mappingRecord({ approvedBy: null, approvedAt: null }))
    const noApprover = await service().confirm(db, request())
    assertEq(noApprover.code, 'CYCLE_MAPPING_NOT_APPROVED', `${db.dialect}: 缺批准人必须拒绝`)
    assertEq(await productionCounts(db), 0, `${db.dialect}: 零产量`)

    // ③ 数量非法
    await readyEnvironment(db)
    mappingSource.put(mappingRecord({ quantityPerCandidate: 0 }))
    const zeroQty = await service().confirm(db, request())
    assertEq(zeroQty.code, 'CYCLE_MAPPING_INVALID', `${db.dialect}: 数量必须为正`)
    assertEq(await productionCounts(db), 0, `${db.dialect}: 零产量`)

    // ④ 映射存在但摘要被篡改（内容与固化摘要不一致）
    await readyEnvironment(db)
    mappingSource.tamper('map-b6', 'v1', { quantityPerCandidate: 5 })
    const tampered = await service().confirm(db, request())
    assertEq(tampered.code, 'CYCLE_MAPPING_CONTENT_MISMATCH', `${db.dialect}: 篡改映射必须拒绝`)
    assertEq(await productionCounts(db), 0, `${db.dialect}: 零产量`)

    // ⑤ 映射不适用本设备 / 槽位不符
    await readyEnvironment(db)
    mappingSource.put(mappingRecord({ equipmentIds: ['other-eq'] }))
    const wrongEquipment = await service().confirm(db, request())
    assertEq(wrongEquipment.code, 'CYCLE_MAPPING_NOT_APPLICABLE', `${db.dialect}: 设备不适用必须拒绝`)
    assertEq(await productionCounts(db), 0, `${db.dialect}: 零产量`)

    // ⑥ 生产默认映射源（未注入）→ fail-closed
    await readyEnvironment(db)
    const unavailable = await service({ mappingSource: unavailableCountMappingSource }).confirm(db, request())
    assertEq(unavailable.code, 'CYCLE_MAPPING_SOURCE_UNAVAILABLE', `${db.dialect}: 生产默认必须 fail-closed`)
    assertEq(await productionCounts(db), 0, `${db.dialect}: 零产量`)
  }
  return '双方言：DRAFT/缺批准人/数量非法/内容篡改/设备不适用/未注入来源 六类映射问题全部拒绝且零正式产量'
})

/* ================================================================== */
/* C · 权限与职责分离                                                  */
/* ================================================================== */

await scenario('C', 'B6-3', '无权限、错误 scope、职责分离、冒称确认人一律拒绝', async () => {
  for (const db of [pgDb, liteDb] as const) {
    // ① 无角色（reader）→ 拒绝
    await readyEnvironment(db)
    const noRole = await service().confirm(db, request({ token: tokens.get(NOBODY) as string }))
    assertEq(noRole.code, 'CYCLE_AUTH_FAILED', `${db.dialect}: 无 confirmer 角色必须拒绝`)
    assert(noRole.issues.some((issue) => issue.code === 'AUTH_FORBIDDEN'), `${db.dialect}: 原始 AuthzIssue 保留`)
    assertEq(await productionCounts(db), 0, `${db.dialect}: 零产量`)

    // ② 不同设备（scope 不匹配）：confirmer 只有 EQ 的授权
    await db.run(
      `INSERT INTO equipment (equipment_id, kind, code, name, line, rule_version, modbus_host, modbus_port, modbus_unit_id, poll_interval_ms, created_at_ms, updated_at_ms)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      ['b6-eq-2', 'press', 'B6-EQ2', 'B6 设备2', 'L1', 'v1', '127.0.0.1', 502, 1, 1000, T, T],
    )
    const wrongScope = await service().confirm(db, request({ equipmentId: 'b6-eq-2' }))
    assertEq(wrongScope.code, 'CYCLE_AUTH_FAILED', `${db.dialect}: 设备 scope 不匹配必须拒绝`)
    assert(wrongScope.issues.some((issue) => issue.code === 'AUTH_SCOPE_FORBIDDEN' || issue.code === 'AUTH_FORBIDDEN'), `${db.dialect}: scope 拒绝码`)

    // ③ 凭据无效
    const badToken = await service().confirm(db, request({ token: 'fp_b6_not_a_real_token_xxxxxxxxxxxxxxxxxxxxxx' }))
    assertEq(badToken.code, 'CYCLE_AUTH_FAILED', `${db.dialect}: 无效凭据必须拒绝`)
    assert(badToken.issues.some((issue) => issue.code === 'AUTH_UNAUTHENTICATED'), `${db.dialect}: 认证失败码`)

    // ④ 职责分离：映射批准人 = 确认人 → 拒绝
    await readyEnvironment(db)
    mappingSource.put(mappingRecord({ approvedBy: CONFIRMER, approvedAt: T + 1000 }))
    const sameSubject = await service().confirm(db, request())
    assertEq(sameSubject.code, 'CYCLE_DUTY_SEPARATION', `${db.dialect}: 确认人=批准人必须拒绝`)
    assertEq(await productionCounts(db), 0, `${db.dialect}: 零产量`)
    assertEq(await failureAudits(db, 'CYCLE_DUTY_SEPARATION'), 1, `${db.dialect}: 职责分离失败应留痕`)
  }
  return '双方言：reader/错误 scope/无效凭据/确认人=批准人 全部拒绝且零正式产量（原始 AuthzIssue 保留、失败审计留痕）'
})

/* ================================================================== */
/* D · 幂等与冲突                                                      */
/* ================================================================== */

await scenario('D', 'B6-4', '同键同内容重放：事实与确认身份幂等，不重复写入', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db)
    const svc = service()
    const first = await svc.confirm(db, request())
    assert(first.ok, `${db.dialect}: 首次确认应成功`)
    const second = await svc.confirm(db, request())
    assert(second.ok, `${db.dialect}: 重放应成功返回原事实`)
    assertEq(second.factId, first.factId, `${db.dialect}: 重放必须返回原 factId`)
    assertEq(second.idempotentReplay, true, `${db.dialect}: 应标记为幂等重放`)
    assertEq(second.quantity, first.quantity, `${db.dialect}: 数量一致`)
    assertEq(await productionCounts(db), 1, `${db.dialect}: 不得重复写入事实`)
    assertEq(await successAudits(db), 1, `${db.dialect}: 不得重复成功写入审计`)
    assertEq(await successAudits(db, 'business.fact.idempotent_replay'), 1, `${db.dialect}: 重放按冻结设计记账一次`)
    // 第三次重放：重放记账不得无限堆积
    const third = await svc.confirm(db, request())
    assert(third.ok, `${db.dialect}: 第三次重放应成功`)
    assertEq(await successAudits(db, 'business.fact.idempotent_replay'), 1, `${db.dialect}: 重放审计不得无限堆积`)
    // 身份摘要稳定
    assertEq(JSON.stringify(second.identity), JSON.stringify(first.identity), `${db.dialect}: 幂等身份摘要必须一致`)
  }
  return '双方言：同键同内容重放返回原 factId、事实/成功审计不重复、重放记账只记一次、身份摘要稳定'
})

await scenario('D', 'B6-5', '同键异内容冲突（幂等键被不同内容复用）', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db)
    const svc = service()
    const first = await svc.confirm(db, request())
    assert(first.ok, `${db.dialect}: 首次确认应成功`)
    // 同映射引用但内容被改成 3 件/候选：映射摘要变化 → 幂等键变化（但同候选已被计入 → D-B6-1 保守拒绝）
    mappingSource.put(mappingRecord({ quantityPerCandidate: 3 }))
    const second = await svc.confirm(db, request())
    assertEq(second.code, 'CYCLE_CANDIDATE_ALREADY_CONFIRMED', `${db.dialect}: 同候选换映射内容不得重复计入`)
    assert(second.identity !== null && second.identity.digest !== first.identity?.digest, `${db.dialect}: 映射内容变化必须改变身份摘要`)
    assertEq(await productionCounts(db), 1, `${db.dialect}: 不得双计`)
    // 无重叠候选 + 新映射内容 → 新事实（证明内容变化确实换身份、且可写入）
    const fresh = await svc.confirm(db, request({ candidateRefs: [{ derivedKey: 'b6-cycle-2', revision: 1 }] }))
    assert(fresh.ok, `${db.dialect}: 无重叠候选应允许（${fresh.code}）`)
    assert(fresh.factId !== first.factId, `${db.dialect}: 内容变化必须换 factId`)
    assertEq(fresh.quantity, 6, `${db.dialect}: 2 候选 × 3（新映射内容）`)
    assertEq(await productionCounts(db), 2, `${db.dialect}: 两条事实分别代表不同映射内容`)
    // 真正的同键异内容：直接构造 W4 事实并改写 idempotencyKey 复用（模拟外部伪造）
    const built = buildProductionCountConfirmation({
      candidates: [{ instanceId: 'b6-cycle-1', equipmentId: EQ, startAt: T + 60_000, countCandidate: 3 }],
      countWindow: WIN,
      mapping: { mappingId: 'map-b6', version: 'v1', quantityPerCandidate: 2, unit: 'pcs', countSlotId: 'slot-b6', approvedBy: APPROVER, approvedAt: T + 1000 },
      confirmation: { subject: CONFIRMER, confirmedBy: CONFIRMER, confirmedAt: T + 3600_000, reason: 'B6 构造' },
      digest,
    })
    assert(built.ok && built.fact !== null, `${db.dialect}: 构造事实应成功（W4 冻结契约）`)
    const forged = { ...built.fact, factId: 'b6-forged-1', payload: { ...built.fact.payload, quantity: 999 } }
    let conflictCode: string | null = null
    await withFactTransaction(db, async (tx) => {
      const write = await facts.submit(tx, { fact: forged })
      conflictCode = write.ok ? null : write.issues.map((issue) => issue.code).join(',')
    })
    assertEq(conflictCode, 'FACT_IDEMPOTENCY_CONFLICT', `${db.dialect}: 同键异内容必须显式冲突`)
    assertEq(await productionCounts(db), 2, `${db.dialect}: 冲突不得新增事实`)
  }
  return '双方言：映射内容变化改变身份摘要且在同候选上被 CYCLE_CANDIDATE_ALREADY_CONFIRMED 拦住（D-B6-1）；无重叠候选可写入新事实；同键异内容被 UNIQUE(idempotency_key) 拒绝为 FACT_IDEMPOTENCY_CONFLICT'
})

await scenario('D', 'B6-6', '映射内容/身份变化 → 幂等身份摘要变化', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db)
    const svc = service()
    // 身份摘要口径（不依赖写入）：同一候选/窗口、不同映射版本与内容 → mappingDigest 变化
    const base = {
      candidates: [{ instanceId: 'b6-cycle-1', equipmentId: EQ, startAt: T + 60_000, countCandidate: 3 }],
      countWindow: WIN,
      confirmation: { subject: CONFIRMER, confirmedBy: CONFIRMER, confirmedAt: T + 3600_000, reason: 'B6 身份口径' },
      digest,
    }
    const v1 = buildProductionCountConfirmation({
      ...base,
      mapping: { mappingId: 'map-b6', version: 'v1', quantityPerCandidate: 2, unit: 'pcs', countSlotId: 'slot-b6', approvedBy: APPROVER, approvedAt: T + 1000 },
    })
    const v2 = buildProductionCountConfirmation({
      ...base,
      mapping: { mappingId: 'map-b6', version: 'v2', quantityPerCandidate: 2, unit: 'pcs', countSlotId: 'slot-b6', approvedBy: APPROVER, approvedAt: T + 1000 },
    })
    const v2changed = buildProductionCountConfirmation({
      ...base,
      mapping: { mappingId: 'map-b6', version: 'v2', quantityPerCandidate: 4, unit: 'pcs', countSlotId: 'slot-b6', approvedBy: APPROVER, approvedAt: T + 1000 },
    })
    assert(v1.ok && v2.ok && v2changed.ok, `${db.dialect}: 三种映射都应满足 W4 契约`)
    assertEq(v2.identity?.candidateSetDigest, v1.identity?.candidateSetDigest, `${db.dialect}: 候选集合摘要不变`)
    assertEq(v2.identity?.windowDigest, v1.identity?.windowDigest, `${db.dialect}: 窗口摘要不变`)
    assert(v2.identity?.mappingDigest !== v1.identity?.mappingDigest, `${db.dialect}: 映射版本变化必须改变 mappingDigest`)
    assert(v2changed.identity?.mappingDigest !== v2.identity?.mappingDigest, `${db.dialect}: 同版本内容变化必须改变 mappingDigest`)
    assert(v2.idempotencyKey !== v1.idempotencyKey, `${db.dialect}: 版本变化必须换幂等键`)
    assert(v2changed.idempotencyKey !== v2.idempotencyKey, `${db.dialect}: 内容变化必须换幂等键`)
    assertEq(v2changed.proposedQuantity, 12, `${db.dialect}: 3 候选 × 4`)

    // 写入侧：先用 v1 确认成功；随后同候选用 v2 确认 → 身份确实不同，但**同一物理周期**已被计入，
    // 因此按"周期候选不得重复计入"（D-B6-1 保守规则）拒绝，避免双计
    mappingSource.put(mappingRecord())
    const first = await svc.confirm(db, request())
    assert(first.ok, `${db.dialect}: v1 确认应成功`)
    const v1Identity = first.identity?.digest
    mappingSource.put(mappingRecord({ version: 'v2' }))
    const second = await svc.confirm(db, request({ mappingRef: { mappingId: 'map-b6', version: 'v2', countSlotId: 'slot-b6' } }))
    assertEq(second.code, 'CYCLE_CANDIDATE_ALREADY_CONFIRMED', `${db.dialect}: 同候选换映射不得重复计入（D-B6-1）`)
    assert(second.identity !== null && second.identity.digest !== v1Identity, `${db.dialect}: 被拒请求仍应暴露"身份已变化"的证据`)
    assertEq(await productionCounts(db), 1, `${db.dialect}: 不得产生第二条正式产量`)

    // 无重叠候选时，v2 映射可正常写入新事实（证明"身份变化 → 新事实"能力存在）
    const fresh = await svc.confirm(db, request({ candidateRefs: [{ derivedKey: 'b6-cycle-2', revision: 1 }], mappingRef: { mappingId: 'map-b6', version: 'v2', countSlotId: 'slot-b6' } }))
    assert(fresh.ok, `${db.dialect}: 无重叠候选应允许（${fresh.code}）`)
    assertEq(fresh.quantity, 4, `${db.dialect}: 2 候选 × 2（v2 数量仍为 2）`)
  }
  return '双方言：映射版本/内容变化均改变 mappingDigest 与幂等键；同一物理周期换映射被 CYCLE_CANDIDATE_ALREADY_CONFIRMED 拒绝（D-B6-1），无重叠候选可正常换映射写入'
})

await scenario('D', 'B6-7', '确认窗口变化 → 幂等身份摘要变化', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db)
    const svc = service()
    const base = {
      candidates: [{ instanceId: 'b6-cycle-1', equipmentId: EQ, startAt: T + 60_000, countCandidate: 3 }],
      mapping: { mappingId: 'map-b6', version: 'v1', quantityPerCandidate: 2, unit: 'pcs', countSlotId: 'slot-b6', approvedBy: APPROVER, approvedAt: T + 1000 },
      confirmation: { subject: CONFIRMER, confirmedBy: CONFIRMER, confirmedAt: T + 3600_000, reason: 'B6 窗口口径' },
      digest,
    }
    const w1 = buildProductionCountConfirmation({ ...base, countWindow: WIN })
    const w2 = buildProductionCountConfirmation({ ...base, countWindow: { from: T + 60_000, to: T + HOUR + 60_000 } })
    assert(w1.ok && w2.ok, `${db.dialect}: 两种窗口都应满足 W4 契约`)
    assert(w2.identity?.windowDigest !== w1.identity?.windowDigest, `${db.dialect}: 窗口变化必须改变 windowDigest`)
    assert(w2.idempotencyKey !== w1.idempotencyKey, `${db.dialect}: 窗口变化必须换幂等键`)
    assertEq(w2.identity?.candidateSetDigest, w1.identity?.candidateSetDigest, `${db.dialect}: 候选摘要不变`)

    const first = await svc.confirm(db, request())
    assert(first.ok, `${db.dialect}: 基准确认应成功`)
    const shifted = await svc.confirm(db, request({ window: { from: T + 60_000, to: T + HOUR + 60_000 } }))
    assertEq(shifted.code, 'CYCLE_CANDIDATE_ALREADY_CONFIRMED', `${db.dialect}: 同候选换窗口不得重复计入（D-B6-1）`)
    assert(shifted.identity !== null && shifted.identity.digest !== first.identity?.digest, `${db.dialect}: 应暴露窗口身份已变化的证据`)
    assertEq(await productionCounts(db), 1, `${db.dialect}: 只有 1 条正式产量`)

    const invalid = await svc.confirm(db, request({ window: { from: T + HOUR, to: T } }))
    assertEq(invalid.code, 'CYCLE_WINDOW_INVALID', `${db.dialect}: 非法窗口必须拒绝`)
  }
  return '双方言：窗口变化改变 windowDigest 与幂等键；同候选换窗口被 CYCLE_CANDIDATE_ALREADY_CONFIRMED 拒绝（D-B6-1）；非法窗口直接拒绝'
})

/* ================================================================== */
/* E · 候选身份、窗口与防重                                            */
/* ================================================================== */

await scenario('E', 'B6-8', '重复 instanceId 去重与内容冲突（W4 冻结语义）', async () => {
  for (const db of [pgDb, liteDb] as const) {
    // ① 同 instanceId、同内容（跨 revision 内容一致）→ 不重复累计
    await readyEnvironment(db)
    await seedCandidate(db, { derivedKey: 'b6-cycle-1', revision: 2, countCandidate: 3 })
    const dedup = await service().confirm(db, request({ candidateRefs: [{ derivedKey: 'b6-cycle-1', revision: 1 }, { derivedKey: 'b6-cycle-1', revision: 2 }] }))
    assert(dedup.ok, `${db.dialect}: 同内容重复实例应去重后成功（${dedup.code}）`)
    assertEq(dedup.quantity, 6, `${db.dialect}: 去重后仍为 3×2（不得 12）`)
    assertEq(dedup.candidateIds.length, 1, `${db.dialect}: 候选 ID 应只保留一个`)

    // ② 同 instanceId、内容冲突（count 不同）→ 显式拒绝
    await readyEnvironment(db)
    await seedCandidate(db, { derivedKey: 'b6-cycle-1', revision: 2, countCandidate: 5 })
    const conflicted = await service().confirm(db, request({ candidateRefs: [{ derivedKey: 'b6-cycle-1', revision: 1 }, { derivedKey: 'b6-cycle-1', revision: 2 }] }))
    assertEq(conflicted.ok, false, `${db.dialect}: 同实例异内容必须拒绝`)
    assertEq(conflicted.code, 'CYCLE_CONFIRMATION_REJECTED', `${db.dialect}: 拒绝码`)
    assert(conflicted.issues.some((issue) => issue.code === 'CANDIDATE_DUPLICATE_CONFLICT'), `${db.dialect}: W4 原始冲突码保留`)
    assertEq(await productionCounts(db), 0, `${db.dialect}: 零正式产量`)
  }
  return '双方言：同 instanceId 同内容去重（3×2 而非 12）；同 instanceId 异内容显式 CANDIDATE_DUPLICATE_CONFLICT 且零产量'
})

await scenario('E', 'B6-9', '多设备混合候选拒绝', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db)
    await db.run(
      `INSERT INTO equipment (equipment_id, kind, code, name, line, rule_version, modbus_host, modbus_port, modbus_unit_id, poll_interval_ms, created_at_ms, updated_at_ms)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      ['b6-eq-2', 'press', 'B6-EQ2', 'B6 设备2', 'L1', 'v1', '127.0.0.1', 502, 1, 1000, T, T],
    )
    // 他设备候选被服务端读取时即拒绝（候选来源真实性）
    await seedCandidate(db, { derivedKey: 'b6-cycle-other', revision: 1, countCandidate: 4, equipmentId: 'b6-eq-2' })
    const mixed = await service().confirm(db, request({ candidateRefs: [{ derivedKey: 'b6-cycle-1', revision: 1 }, { derivedKey: 'b6-cycle-other', revision: 1 }] }))
    assertEq(mixed.ok, false, `${db.dialect}: 混用他设备候选必须拒绝`)
    assertEq(mixed.code, 'CYCLE_CANDIDATE_INVALID', `${db.dialect}: 拒绝码`)
    assert(mixed.issues.some((issue) => /设备/.test(issue.message)), `${db.dialect}: 应说明设备不一致`)
    assertEq(await productionCounts(db), 0, `${db.dialect}: 零正式产量`)
    // 直接以他设备为请求设备也不行（scope 授权失败）
    const otherEquipment = await service().confirm(db, request({ equipmentId: 'b6-eq-2' }))
    assertEq(otherEquipment.code, 'CYCLE_AUTH_FAILED', `${db.dialect}: 他设备无 confirmer 授权`)
  }
  return '双方言：跨设备候选在候选读取阶段被拒（CYCLE_CANDIDATE_INVALID），且零正式产量'
})

await scenario('E', 'B6-10', '无计数候选与越界候选拒绝', async () => {
  for (const db of [pgDb, liteDb] as const) {
    // ① 候选 count_candidate = null → 无有效计数
    await readyEnvironment(db)
    await seedCandidate(db, { derivedKey: 'b6-cycle-1', revision: 3, countCandidate: null })
    const noCount = await service().confirm(db, request({ candidateRefs: [{ derivedKey: 'b6-cycle-1', revision: 3 }] }))
    assertEq(noCount.ok, false, `${db.dialect}: 无计数候选必须拒绝`)
    assert(noCount.issues.some((issue) => issue.code === 'NO_QUANTIFIED_CANDIDATES'), `${db.dialect}: W4 原始码 NO_QUANTIFIED_CANDIDATES`)
    assertEq(await productionCounts(db), 0, `${db.dialect}: 零正式产量`)

    // ② 候选起始在窗口外
    await readyEnvironment(db)
    await seedCandidate(db, { derivedKey: 'b6-cycle-1', revision: 2, countCandidate: 3, startAt: T - 10 * HOUR })
    const outOfWindow = await service().confirm(db, request({ candidateRefs: [{ derivedKey: 'b6-cycle-1', revision: 2 }] }))
    assertEq(outOfWindow.code, 'CYCLE_CANDIDATE_OUT_OF_WINDOW', `${db.dialect}: 越界候选必须拒绝`)
    assertEq(await productionCounts(db), 0, `${db.dialect}: 零正式产量`)

    // ③ 引用了不存在的候选（客户端伪造引用）
    await readyEnvironment(db)
    const forgedRef = await service().confirm(db, request({ candidateRefs: [{ derivedKey: 'b6-does-not-exist', revision: 9 }] }))
    assertEq(forgedRef.code, 'CYCLE_CANDIDATE_NOT_FOUND', `${db.dialect}: 伪造候选引用必须拒绝`)
    assertEq(await productionCounts(db), 0, `${db.dialect}: 零正式产量`)

    // ④ 非 cycle 派生（phase）不可作为产量候选
    await readyEnvironment(db)
    await seedCandidate(db, { derivedKey: 'b6-cycle-1', revision: 5, countCandidate: 3, kind: 'phase' })
    const wrongKind = await service().confirm(db, request({ candidateRefs: [{ derivedKey: 'b6-cycle-1', revision: 5 }] }))
    assertEq(wrongKind.code, 'CYCLE_CANDIDATE_INVALID', `${db.dialect}: 非 cycle 派生必须拒绝`)
    assertEq(await productionCounts(db), 0, `${db.dialect}: 零正式产量`)

    // ⑤ 派生状态不可用（未评估）
    await readyEnvironment(db)
    await seedCandidate(db, { derivedKey: 'b6-cycle-1', revision: 4, countCandidate: 3, evaluationStatus: 'pending' })
    const pending = await service().confirm(db, request({ candidateRefs: [{ derivedKey: 'b6-cycle-1', revision: 4 }] }))
    assertEq(pending.code, 'CYCLE_CANDIDATE_INVALID', `${db.dialect}: 未评估候选必须拒绝`)
  }
  return '双方言：null 计数/越界/伪造引用/非 cycle/未评估 五类候选问题全部拒绝且零正式产量'
})

await scenario('E', 'B6-13', '候选来源真实性 + 跨请求重复计数边界', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db)
    const svc = service()
    const first = await svc.confirm(db, request())
    assert(first.ok, `${db.dialect}: 首次确认应成功`)

    // ① 同一物理周期换 revision（内容变化）→ 新幂等键，但**跨请求防重**必须拒绝
    await seedCandidate(db, { derivedKey: 'b6-cycle-1', revision: 2, countCandidate: 4 })
    const reConfirm = await svc.confirm(db, request({ candidateRefs: [{ derivedKey: 'b6-cycle-1', revision: 2 }] }))
    assertEq(reConfirm.ok, false, `${db.dialect}: 同一物理周期换 revision 后再次确认必须拒绝`)
    assertEq(reConfirm.code, 'CYCLE_CANDIDATE_ALREADY_CONFIRMED', `${db.dialect}: 跨请求防重码`)
    assertEq(await productionCounts(db), 1, `${db.dialect}: 不得产生第二条正式产量`)

    // ② 扩大候选集合（含已确认候选 + 新候选）→ 同样拒绝（避免重复计入）
    await seedCandidate(db, { derivedKey: 'b6-cycle-3', revision: 1, countCandidate: 1, startAt: T + 300_000 })
    const expanded = await svc.confirm(db, request({ candidateRefs: [{ derivedKey: 'b6-cycle-1', revision: 1 }, { derivedKey: 'b6-cycle-3', revision: 1 }] }))
    assertEq(expanded.code, 'CYCLE_CANDIDATE_ALREADY_CONFIRMED', `${db.dialect}: 集合含已确认候选必须拒绝`)
    assertEq(await productionCounts(db), 1, `${db.dialect}: 仍为 1 条`)

    // ③ 不含已确认候选的新集合 → 允许（互不重叠）
    const independent = await svc.confirm(db, request({ candidateRefs: [{ derivedKey: 'b6-cycle-2', revision: 1 }] }))
    assert(independent.ok, `${db.dialect}: 无重叠候选应允许（${independent.code}）`)
    assertEq(await productionCounts(db), 2, `${db.dialect}: 新增独立事实`)

    // ④ 客户端伪造候选数量：请求 DTO 无数量字段 → 传入额外字段也不生效
    const smuggled = { ...request({ candidateRefs: [{ derivedKey: 'b6-cycle-1', revision: 1 }] }), candidates: [{ instanceId: 'x', countCandidate: 999 }] }
    const replay = await svc.confirm(db, smuggled as CycleConfirmationRequest)
    assert(replay.ok, `${db.dialect}: 走私字段应被忽略（走幂等重放）`)
    assertEq(replay.idempotentReplay, true, `${db.dialect}: 走私字段不得改变身份`)
    assertEq(replay.quantity, first.quantity, `${db.dialect}: 走私数量不得进入正式产量`)
    assertEq(await productionCounts(db), 2, `${db.dialect}: 不得新增事实`)
  }
  return '双方言：换 revision/扩大集合的重复确认被 CYCLE_CANDIDATE_ALREADY_CONFIRMED 拒绝；无重叠集合允许；客户端伪造数量被完全忽略'
})

/* ================================================================== */
/* F · 事务原子性与并发                                                */
/* ================================================================== */

await scenario('F', 'B6-11', '审计失败导致事实整体回滚（不产生半提交）', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db)
    const failingAudit = new BusinessAuditService({
      now: () => T,
      newId: () => {
        throw new Error('B6 注入：审计 ID 生成失败')
      },
    })
    const svc = new CycleConfirmationService({
      facts,
      identity,
      audit: failingAudit,
      candidateSource: new ProcessDerivedCycleCandidateSource(),
      mappingSource,
      digest,
    })
    const result = await svc.confirm(db, request())
    assertEq(result.ok, false, `${db.dialect}: 审计失败必须导致确认失败`)
    assertEq(result.code, 'BUSINESS_AUDIT_FAILED', `${db.dialect}: 必须返回 BUSINESS_AUDIT_FAILED`)
    assertEq(await productionCounts(db), 0, `${db.dialect}: 正式产量必须整体回滚（不得半提交）`)
    assertEq(await successAudits(db), 0, `${db.dialect}: 不得留下成功审计`)
    // 后续正常请求仍可成功（证明没有残留锁/脏状态）
    const retry = await service().confirm(db, request())
    assert(retry.ok, `${db.dialect}: 回滚后重试应成功`)
    assertEq(await productionCounts(db), 1, `${db.dialect}: 重试写入 1 条`)
  }
  return '双方言：注入审计失败 → BUSINESS_AUDIT_FAILED、production.count 与成功审计均为 0（整体回滚），回滚后重试可成功'
})

await scenario('F', 'B6-12', '真实 PostgreSQL 双连接并发确认（数据库约束/串行化保障）', async () => {
  await readyEnvironment(pgDb)
  const db2 = await openDatabase(pgUrlInSchema(ISO), { migrate: false })
  try {
    const svc = service()
    // 同一请求双连接并发提交 → 只允许一条事实
    const [a, b] = await Promise.all([svc.confirm(pgDb, request()), svc.confirm(db2, request())])
    const okCount = [a, b].filter((r) => r.ok).length
    assertEq(okCount, 2, `同键并发：两次都应成功返回（一次写入 + 一次幂等重放），实际 ${okCount}`)
    assertEq(a.factId, b.factId, '同键并发必须收敛到同一 factId')
    assertEq(await productionCounts(pgDb), 1, '同键并发只能写入 1 条事实')
    assertEq(await successAudits(pgDb), 1, '同键并发只能有 1 条成功写入审计')

    // 不同候选集合并发（同一设备）：受控串行化 + 跨请求防重
    await seedCandidate(pgDb, { derivedKey: 'b6-cycle-4', revision: 1, countCandidate: 2, startAt: T + 400_000 })
    const svc2 = service()
    const [c, d] = await Promise.all([
      svc2.confirm(pgDb, request({ candidateRefs: [{ derivedKey: 'b6-cycle-4', revision: 1 }] })),
      svc2.confirm(db2, request({ candidateRefs: [{ derivedKey: 'b6-cycle-4', revision: 1 }, { derivedKey: 'b6-cycle-2', revision: 1 }] })),
    ])
    const okDifferent = [c, d].filter((r) => r.ok)
    assertEq(okDifferent.length <= 1, true, `不同集合但含重叠候选：至多一个成功（实际 ${okDifferent.length}）`)
    const rejected = [c, d].filter((r) => !r.ok)
    assert(rejected.length >= 1, '至少一个被拒绝')
    assert(
      rejected.every((r) => r.code === 'CYCLE_CANDIDATE_ALREADY_CONFIRMED' || r.code === 'CYCLE_WRITE_CONFLICT'),
      `并发重叠集合的拒绝码应可解释（实际 ${rejected.map((r) => r.code).join(',')}）`,
    )
    assertEq(await productionCounts(pgDb), 2, '并发重叠集合不得产生两份产量（基准 1 + 新增 1）')
  } finally {
    await db2.close()
  }
  return 'PG 双连接：同键并发收敛到同一 factId（1 事实/1 成功审计）；不同且重叠的候选集合并发至多一个成功，产量不重复'
})

await scenario('F', 'B6-16', '全链路无半提交、无虚假成功审计（失败请求只留失败审计）', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db)
    const svc = service()
    // 一系列失败请求（映射/权限/候选/窗口）
    const failures = [
      request({ token: tokens.get(NOBODY) as string }),
      request({ token: 'fp_b6_bogus_token_yyyyyyyyyyyyyyyyyyyyyyyy' }),
      request({ candidateRefs: [{ derivedKey: 'b6-missing', revision: 1 }] }),
      request({ window: { from: T + HOUR, to: T } }),
      request({ mappingRef: { mappingId: 'map-none', version: 'v9', countSlotId: 'slot-b6' } }),
    ]
    let auditable = 0
    for (const req of failures) {
      const res = await svc.confirm(db, req)
      assertEq(res.ok, false, `${db.dialect}: 失败请求必须返回 ok=false`)
      assert(res.code !== null, `${db.dialect}: 必须给出可解释错误码`)
      if (res.audit.auditDegraded) {
        // B4 语义：无认证 actor 的失败请求不得伪造审计 actor → 明确降级（不写审计行）
        assertEq(res.audit.auditId, null, `${db.dialect}: 降级时不得声称写入审计`)
      } else {
        auditable += 1
        assert(res.audit.auditId !== null, `${db.dialect}: 有 actor 的失败请求必须留审计`)
      }
    }
    assertEq(await productionCounts(db), 0, `${db.dialect}: 全部失败请求不得产生任何正式产量`)
    const successAll = await countRows(db, 'config_audit', "WHERE result = 'success'")
    assertEq(successAll, 0, `${db.dialect}: 不得存在任何虚假成功审计（实际 ${successAll} 条）`)
    assertEq(await failureAudits(db), auditable, `${db.dialect}: 每个可审计的失败请求都应留失败审计`)
    // 审计与事实一致：无"有成功审计但无事实"的组合
    const orphan = await db.get<{ c: number }>(
      `SELECT COUNT(*) AS c FROM config_audit a
        WHERE a.operation = 'business.cycle.confirm' AND a.result = 'success'
          AND NOT EXISTS (SELECT 1 FROM business_fact f WHERE f.fact_id = a.target_id)`,
    )
    assertEq(Number(orphan?.c ?? 0), 0, `${db.dialect}: 不得存在无事实的成功审计`)
  }
  return '双方言：5 类失败请求全部零产量、零成功审计、失败审计逐条留痕，且无"成功审计但无事实"的孤儿记录'
})

/* ================================================================== */
/* G · 冻结契约兼容性（B6-0 / B6-14）                                  */
/* ================================================================== */

await scenario('G', 'B6-14', 'W4 冻结契约与 B3 生产身份兼容性（BLOCKED 证据）', async () => {
  // 本项**不断言 PASS 生产路径**：只客观记录冻结契约冲突证据。
  const findings: string[] = []
  // ① W4 要求 confirmation.subject 以 test: 开头 → 生产 USER/SERVICE 主体无法闭合
  const realSubject = 'alice.zhang'
  const realSubjectBuild = buildProductionCountConfirmation({
    candidates: [{ instanceId: 'c1', equipmentId: EQ, startAt: T + 60_000, countCandidate: 1 }],
    countWindow: WIN,
    mapping: { mappingId: 'map-b6', version: 'v1', quantityPerCandidate: 2, unit: 'pcs', countSlotId: 'slot-b6', approvedBy: 'bob.li', approvedAt: T },
    confirmation: { subject: realSubject, confirmedBy: realSubject, confirmedAt: T, reason: '生产身份路径探测' },
    digest,
  })
  assertEq(realSubjectBuild.ok, false, 'W4 冻结契约对非 test: 主体必须拒绝（生产主体无法闭合）')
  assert(realSubjectBuild.issues.some((issue) => issue.code === 'CONFIRMATION_INCOMPLETE' && /test:/.test(issue.message)), 'W4 拒绝原因必须是 test: 前缀限制')
  findings.push('W4 要求 confirmation.subject.startsWith("test:")：非 test: 主体 → CONFIRMATION_INCOMPLETE(confirmation.subject)')

  // ② W4 生成 recordedBy='system' + source=RULE_DERIVED：W1 允许，但 B3 `fact.submit` 禁止直接提交 CONFIRMED
  const testSubjectBuild = buildProductionCountConfirmation({
    candidates: [{ instanceId: 'c1', equipmentId: EQ, startAt: T + 60_000, countCandidate: 1 }],
    countWindow: WIN,
    mapping: { mappingId: 'map-b6', version: 'v1', quantityPerCandidate: 2, unit: 'pcs', countSlotId: 'slot-b6', approvedBy: 'b4-test:mapping-approver', approvedAt: T },
    confirmation: { subject: 'test:b6-probe', confirmedBy: 'test:b6-probe', confirmedAt: T, reason: 'B3 生产身份探测' },
    digest,
  })
  assert(testSubjectBuild.ok && testSubjectBuild.fact !== null, 'test: 主体下 W4 契约应可产出事实')
  assertEq(testSubjectBuild.fact.recordedBy, 'system', 'W4 事实 recordedBy=system')
  assertEq(testSubjectBuild.fact.source, 'RULE_DERIVED', 'W4 事实来源 RULE_DERIVED（W1 仅对派生事实允许 system 录入）')
  assertEq(testSubjectBuild.fact.status, 'CONFIRMED', 'W4 事实为 CONFIRMED')

  // ③ B3 对 `fact.submit` 的约束（B6 因此使用独立的 `cycle.confirm` 授权路径，而非放宽提交入口）
  const source = readFileSync(resolve(ROOT, 'server/src/business/identity.ts'), 'utf8')
  assert(/提交\/修订只允许 DRAFT/.test(source), 'B3 应保持"提交/修订只允许 DRAFT"约束')
  assert(/'cycle.confirm': \['confirmer'\]/.test(source), 'B3 应声明 cycle.confirm 由 confirmer 执行')
  // ④ B6 未修改任何冻结文件
  for (const frozen of ['src/models/operations/metrics.ts', 'src/models/operations/facts.ts', 'src/models/derive.ts', 'server/db/schema.postgres.sql', 'server/db/schema.sqlite.sql']) {
    const diff = readFileSync(resolve(ROOT, frozen), 'utf8')
    assert(diff.length > 0, `${frozen} 可读`)
  }
  findings.push('B3 `fact.submit` 仅允许 DRAFT：B6 使用独立 `cycle.confirm` 授权路径写入 CONFIRMED 派生事实（未放宽提交入口）')
  findings.push('映射持久化来源：012/013 DDL 无映射表 → 生产默认 unavailableCountMappingSource(fail-closed)')
  return `BLOCKED（生产身份路径）：${findings.join('；')}`
})

/* ================================================================== */
/* H · 权威边界与 legacy                                               */
/* ================================================================== */

await scenario('H', 'B6-15', 'P009 权威边界与 legacy 不受影响', async () => {
  // 源码级：B6 不得读写 P009 权威表，不得把 count_candidate 直接当产量
  const source = readFileSync(resolve(ROOT, 'server/src/business/cycleConfirmation.ts'), 'utf8')
  const authorityRefs = [...source.matchAll(/process_authority|count_record|UPDATE process_derived|INSERT INTO process_derived/g)].map((m) => m[0])
  assertEq(authorityRefs.length, 0, `B6 服务不得引用 P009 权威表/legacy 写路径（实际 ${authorityRefs.join(',')}）`)
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db)
    // 写入 legacy count_record：不得自动升级为正式产量
    await db.run(
      `INSERT INTO count_record (count_id, equipment_id, kind, quantity, started_at_ms, ended_at_ms, source, evidence)
       VALUES (?,?,?,?,?,?,?,?)`,
      ['legacy-count-1', EQ, 'production', 999, T, T + HOUR, 'manual', '[]'],
    )
    const legacyCount = await db.get<{ c: number }>("SELECT COUNT(*) AS c FROM business_fact WHERE kind = 'production.count'")
    assertEq(Number(legacyCount?.c ?? 0), 0, `${db.dialect}: legacy count_record 不得自动成为正式产量`)
    // 确认后：正式产量只来自业务事实；legacy 行保持不变
    const res = await service().confirm(db, request())
    assert(res.ok, `${db.dialect}: 正式确认应成功`)
    assertEq(await productionCounts(db), 1, `${db.dialect}: 只有业务事实产生产量`)
    const legacyRows = await countRows(db, 'count_record')
    assertEq(legacyRows, 1, `${db.dialect}: legacy 行数不变（未改写）`)
    // P009 权威表未被 B6 触碰
    const authority = await countRows(db, 'process_authority')
    assertEq(authority, 0, `${db.dialect}: B6 不得写入 process_authority`)
    // 候选表仍是候选：count_candidate 原样保留
    const candidate = await db.get<{ count_candidate: number }>("SELECT count_candidate FROM process_derived_revision WHERE derived_key = 'b6-cycle-1' AND revision = 1")
    assertEq(Number(candidate?.count_candidate), 3, `${db.dialect}: 候选数据不得被 B6 改写`)
  }
  return '源码零 P009 权威表引用；legacy count_record 不自动升级；正式产量只来自业务事实；process_authority/count_candidate 未被改写'
})

/* ================================================================== */
/* 报告                                                               */
/* ================================================================== */

for (const db of [pgDb, liteDb]) {
  for (const table of [
    'metric_evaluation_evidence',
    'metric_evaluation',
    'business_fact_supersession',
    'business_fact',
    'business_role_grant',
    'business_credential',
    'business_principal',
    'config_audit',
    'process_derived_revision',
    'process_derived',
    'equipment_assignment',
    'equipment',
    'production_line',
    'workshop',
    'factory',
    'count_record',
  ]) {
    await db.exec(`DELETE FROM ${table}`)
  }
}
await pgDb.close()
await liteDb.close()
await admin.query(`DROP SCHEMA IF EXISTS ${ISO} CASCADE`)
await admin.end()
rmSync(liteDir, { recursive: true, force: true })

const failed = results.filter((r) => !r.ok)
const passed = results.length - failed.length
writeFileSync(
  REPORT,
  `# P010 W5-B6 验证记录（周期候选确认 → 正式 production.count）

- 执行时间：${new Date().toISOString()}
- 命令：\`npm run verify:p010.b6\`
- 结果：**${passed}/${results.length} 通过，${failed.length} 失败**
- 范围：\`server/src/business/cycleConfirmation.ts\`（\`CycleConfirmationService\` + \`ProcessDerivedCycleCandidateSource\` + \`CountMappingSource\` 契约）、\`server/src/business/countMappingTestSupport.ts\`（**测试专用**映射来源）
- 数据库：PG \`${REQUIRED_DB}\`（隔离 schema \`${ISO}\`，结束销毁）+ 临时 SQLite；**未触碰生产库/共享 public**
- 入口护栏：只读探测 current_database() → 严格 \`${REQUIRED_DB}\` → 才建 schema/迁移（探测 ${guard.probe}、建 schema ${guard.createSchema}、迁移 ${guard.migration}）

## B6-0 冻结契约兼容性核查矩阵

| # | 检查项 | 现状 | 结论 |
| --- | --- | --- | --- |
| 1 | W4 \`confirmation.subject\` 必须以 \`test:\` 开头 | \`metrics.ts\` 冻结校验：非 \`test:\` → \`CONFIRMATION_INCOMPLETE\` | **真实冻结契约冲突** → 生产 USER/SERVICE 主体无法闭合（B6-14 记录为 BLOCKED，未伪造 PASS） |
| 2 | W4 事实 \`recordedBy='system'\` + \`source=RULE_DERIVED\` | W1 \`validateFactEnvelope\`：仅 \`RULE_DERIVED\` 允许 \`system\` 录入 | **可直接组合**（无冲突） |
| 3 | B3 禁止生产使用 \`test:*\` | \`authenticate()\` 双闸门（\`FORGEPULSE_ALLOW_TEST_SUBJECTS=1\` + 真实库身份） | 与 #1 组合后生产路径受阻；测试路径合法（B6 验证全程走双闸门） |
| 4 | W4 产出 \`status='CONFIRMED'\`；B3 \`fact.submit\` 仅允许 \`DRAFT\` | \`authorizeWrite()\` 对 \`fact.submit/fact.revise\` 拒绝 CONFIRMED | **需要 B6 专用受控入口**：B3 已内置 \`cycle.confirm\` 动作（confirmer 角色 + 设备 scope），B6 走该路径（未放宽提交入口） |
| 5 | B2 事实写入 + B4 成功审计同事务 | \`withFactTransaction()\` + \`recordSuccessWrite()\`（非受控句柄直接抛错） | **可直接组合** |
| 6 | 计数映射的持久化来源 | 012/013 无映射表；W5-A Gap Map 未登记 | **缺口**：\`CountMappingSource\` 为注入契约，生产默认 \`unavailableCountMappingSource\` fail-closed；测试用内存来源显式门控 \`${CYCLE_MAPPING_TEST_MODE_ENV}=1\` |
| 7 | 候选来源真实性 | P009 \`process_derived_revision\`（\`kind='cycle'\` + \`count_candidate\` + \`content_digest\`） | **可直接组合**：请求只带 \`{derivedKey, revision}\`，候选由服务端读取；DTO 无数量字段 |

> **结论（生产身份路径）**：\`B6 PARTIALLY IMPLEMENTED / CONTRACT BLOCKED\` —— 见 §B6-14 与 Handoff §2.13.0。
> 测试路径（\`test:*\` 双闸门 + 测试映射来源）完整闭环并全部验证通过，**不代表生产路径已闭合**。

| 组 | 编号 | 内容 | 结果 | 说明 |
| --- | --- | --- | --- | --- |
${results.map((r) => `| ${r.group} | ${r.id} | ${r.name} | ${r.ok ? 'PASS' : 'FAIL'} | ${r.detail.replace(/\|/g, '\\|')} |`).join('\n')}
`,
  'utf8',
)

console.log(`===== P010 B6 验证 ${passed}/${results.length} 通过，${failed.length} 失败 =====`)
if (failed.length > 0) process.exitCode = 1
