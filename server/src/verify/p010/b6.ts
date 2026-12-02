/**
 * P010 W5-B6 验证（含 B6-R01 整改）：周期候选确认 → 正式 `production.count`
 *
 * 隔离纪律（沿用 B1-F02/B5）：① 只读探测 current_database() → ② 严格采纳 `forgepulse_test`
 * → ③ 之后才 CREATE SCHEMA / 迁移 / 写入。真实 PG 写入只在本次自建隔离 schema；SQLite 用临时目录；
 * **绝不触碰共享 public / 生产库**。
 *
 * B6-R01 夹具纪律：候选必须由 **P009 权威公式**（`derivedIntegrity`：`sha256Hex(canonicalStringify(payload))`
 * + `derived_key` 身份公式）生成，**禁止用任意字符串冒充内容摘要**；篡改用例通过显式
 * `payloadOverrides`/`columnOverrides`/`contentDigestOverride` 构造。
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
import { derivedKeyOf, processDerivedContentDigest } from '../../process/derivedIntegrity'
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
      'count_record',
    ]) {
      await db.exec(`DELETE FROM ${table}`)
    }
  }
  tokens.clear()
  seeded.clear()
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
  const issuedPairs: [string, { issued: { token: string } | null; ok: boolean; issues: readonly { code: string }[] }][] = [
    [CONFIRMER, await identity.createCredential(db, { credentialId: 'cred-b6-confirmer', subject: CONFIRMER, createdAt: T })],
    [APPROVER, await identity.createCredential(db, { credentialId: 'cred-b6-approver', subject: APPROVER, createdAt: T })],
    [RECORDER, await identity.createCredential(db, { credentialId: 'cred-b6-recorder', subject: RECORDER, createdAt: T })],
    [NOBODY, await identity.createCredential(db, { credentialId: 'cred-b6-nobody', subject: NOBODY, createdAt: T })],
  ]
  for (const [subject, issued] of issuedPairs) {
    assert(issued.ok && issued.issued !== null, `凭据签发失败（${subject}）：${issued.issues.map((i) => i.code).join(',')}`)
    tokens.set(subject, issued.issued.token)
  }
  await identity.grantRole(db, { grantId: 'g-b6-1', subject: CONFIRMER, role: 'confirmer', scopeKind: 'EQUIPMENT', scopeId: EQ, grantedBy: 'test:admin', grantedAt: T })
  await identity.grantRole(db, { grantId: 'g-b6-2', subject: APPROVER, role: 'approver', scopeKind: 'EQUIPMENT', scopeId: EQ, grantedBy: 'test:admin', grantedAt: T })
  await identity.grantRole(db, { grantId: 'g-b6-3', subject: RECORDER, role: 'recorder', scopeKind: 'EQUIPMENT', scopeId: EQ, grantedBy: 'test:admin', grantedAt: T })
  await identity.grantRole(db, { grantId: 'g-b6-4', subject: NOBODY, role: 'reader', scopeKind: 'EQUIPMENT', scopeId: EQ, grantedBy: 'test:admin', grantedAt: T })
}

/* ---------------- P009 权威夹具（真实摘要，不允许伪造） ---------------- */

export interface CycleSeedOptions {
  cycleId: string
  /** 逻辑种子：用于派生 identity（未给则取 cycleId） */
  profileVersionId?: string
  policyDigest?: string
  engineVersion?: string
  kind?: string
  equipmentId?: string
  startAt?: number
  endAt?: number | null
  countCandidate?: number | null
  lifecycleStatus?: 'active' | 'complete' | 'aborted' | 'incomplete' | 'unknown'
  evaluationStatus?: 'ok' | 'anomaly' | 'undetermined'
  gapIntersected?: boolean
  /** payload 中的业务身份（默认 = cycleId） */
  instanceId?: string
  /** 显式 revision（默认 1） */
  revision?: number
  /** 篡改：写入时改写 payload 字段但**保留原摘要** */
  payloadOverrides?: Record<string, unknown>
  /** 篡改：写入时改写列字段但**保留原摘要** */
  columnOverrides?: Record<string, unknown>
  /** 篡改：用错误/缺失/畸形摘要 */
  contentDigestOverride?: string | null
  /** 篡改：derived_key 与身份字段不符 */
  derivedKeyOverride?: string
}

interface CycleSeedResult {
  derivedKey: string
  revision: number
  contentDigest: string | null
  instanceId: string
  countCandidate: number | null
}

/** 用 P009 权威公式生成并写入一条派生周期修订 */
async function seedCycle(db: SqlDatabase, opts: CycleSeedOptions): Promise<CycleSeedResult> {
  const equipmentId = opts.equipmentId ?? EQ
  const profileVersionId = opts.profileVersionId ?? 'profile-b6'
  const policyDigest = opts.policyDigest ?? 'policy-b6'
  const engineVersion = opts.engineVersion ?? 'engine-b6'
  const kind = opts.kind ?? 'cycle'
  const startAt = opts.startAt ?? T + 60_000
  const endAt = opts.endAt === undefined ? startAt + 60_000 : opts.endAt
  const lifecycleStatus = opts.lifecycleStatus ?? 'complete'
  const evaluationStatus = opts.evaluationStatus ?? 'ok'
  const countCandidate = opts.countCandidate === undefined ? 3 : opts.countCandidate
  const instanceId = opts.instanceId ?? opts.cycleId
  const payload: Record<string, unknown> = {
    instanceId,
    equipmentId,
    cycleId: opts.cycleId,
    startAt,
    endAt,
    completedDurationMs: endAt === null ? null : endAt - startAt,
    elapsedAtEvaluationMs: endAt === null ? 0 : endAt - startAt,
    lifecycleStatus,
    evaluationStatus,
    inferred: false,
    profileVersionId,
    engineVersion,
    evidenceEventIds: ['ev-b6'],
    gapIntersected: opts.gapIntersected ?? false,
    countCandidate,
  }
  // 摘要按**原始**内容计算（P009 权威公式）
  const contentDigest = opts.contentDigestOverride === undefined ? processDerivedContentDigest(payload) : opts.contentDigestOverride
  const storedPayload = opts.payloadOverrides ? { ...payload, ...opts.payloadOverrides } : payload
  const derivedKey =
    opts.derivedKeyOverride ??
    derivedKeyOf({ equipmentId, profileVersionId, policyDigest, engineVersion, kind, definitionId: opts.cycleId, startAt })
  const revision = opts.revision ?? 1
  const column = {
    lifecycle_status: lifecycleStatus,
    evaluation_status: evaluationStatus,
    count_candidate: countCandidate,
    equipment_id: equipmentId,
    start_at_ms: startAt,
    end_at_ms: endAt,
    ...opts.columnOverrides,
  }
  await db.run(
    `INSERT INTO process_derived_revision (derived_key, revision, run_id, equipment_id, profile_version_id, policy_digest,
       engine_version, kind, definition_id, start_at_ms, end_at_ms, lifecycle_status, evaluation_status, count_candidate,
       payload_json, content_digest, recorded_at_ms)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [
      derivedKey,
      revision,
      'run-b6',
      column.equipment_id,
      profileVersionId,
      policyDigest,
      engineVersion,
      kind,
      opts.cycleId,
      column.start_at_ms,
      column.end_at_ms,
      column.lifecycle_status,
      column.evaluation_status,
      column.count_candidate,
      JSON.stringify(storedPayload),
      contentDigest,
      T,
    ],
  )
  seeded.set(opts.cycleId, { derivedKey, revision })
  return { derivedKey, revision, contentDigest, instanceId, countCandidate }
}

/** 已 seed 候选的逻辑键 → 真实 derived_key（P009 派生键是摘要，不能手写） */
const seeded = new Map<string, { derivedKey: string; revision: number }>()

function ref(cycleId: string, revision?: number): { derivedKey: string; revision: number } {
  const entry = seeded.get(cycleId)
  if (!entry) throw new Error(`测试错误：候选 ${cycleId} 尚未 seed`)
  return { derivedKey: entry.derivedKey, revision: revision ?? entry.revision }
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
    candidateRefs: [ref('b6-cycle-1', 1)],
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

/** 准备一个"可直接确认成功"的环境（真实摘要 + 权威状态） */
async function readyEnvironment(db: SqlDatabase): Promise<void> {
  await resetAll()
  await seedIdentity(db)
  await seedCycle(db, { cycleId: 'b6-cycle-1', countCandidate: 3 })
  await seedCycle(db, { cycleId: 'b6-cycle-2', countCandidate: 2, startAt: T + 200_000 })
  mappingSource.put(mappingRecord())
}

/* ================================================================== */
/* A · 完整链路                                                        */
/* ================================================================== */

await scenario('A', 'B6-1', '完整确认链路生成正式 production.count（单事务 + 成功审计）', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db)
    const result = await service().confirm(db, request())
    assert(result.ok, `${db.dialect}: 确认应成功（${result.code}：${result.issues.map((i) => `${i.code}@${i.path}`).join(',')}）`)
    assertEq(result.quantity, 6, `${db.dialect}: 3 候选 × 2 件/候选`)
    assertEq(await productionCounts(db), 1, `${db.dialect}: 应恰好写入 1 条 production.count`)
    assertEq(await successAudits(db), 1, `${db.dialect}: 应有 1 条 business.cycle.confirm 成功审计`)
    // 候选证据必须携带 P009 摘要（可追溯）
    const expected = await db.get<{ content_digest: string }>("SELECT content_digest FROM process_derived_revision WHERE definition_id = 'b6-cycle-1' AND revision = 1 AND kind = 'cycle'")
    assertEq(result.evidence.candidateRefs[0]?.contentDigest, expected?.content_digest, `${db.dialect}: 候选证据必须携带 P009 内容摘要`)
    const row = await db.get<{ payload_json: unknown; source: string; recorded_by: string; confirmed_by: string; status: string; idempotency_key: string; evidence_refs: unknown }>(
      'SELECT payload_json, source, recorded_by, confirmed_by, status, idempotency_key, evidence_refs FROM business_fact WHERE fact_id = ?',
      [result.factId],
    )
    assert(row !== undefined, `${db.dialect}: 事实行应存在`)
    const payload = (typeof row.payload_json === 'string' ? JSON.parse(row.payload_json) : row.payload_json) as Record<string, unknown>
    assertEq(Number(payload.quantity), 6, `${db.dialect}: 载荷数量`)
    assertEq(String(payload.mappingRef), 'map-b6@v1', `${db.dialect}: 载荷映射引用`)
    assertEq(row.source, 'RULE_DERIVED', `${db.dialect}: 来源必须是 RULE_DERIVED`)
    assertEq(row.recorded_by, 'system', `${db.dialect}: W4 契约：录入方为 system（派生）`)
    assertEq(row.confirmed_by, CONFIRMER, `${db.dialect}: 确认人必须是认证主体`)
    const evidence = (typeof row.evidence_refs === 'string' ? JSON.parse(row.evidence_refs) : row.evidence_refs) as string[]
    assert(evidence.includes('mapping:map-b6@v1'), `${db.dialect}: 证据应含映射引用`)
    const auditRow = await db.get<{ detail: unknown; from_version: string | null; to_version: string | null; scope_equipment_id: string | null; actor: string }>(
      "SELECT detail, from_version, to_version, scope_equipment_id, actor FROM config_audit WHERE operation = 'business.cycle.confirm' AND result = 'success'",
    )
    assert(auditRow !== undefined, `${db.dialect}: 审计行应存在`)
    const detail = (typeof auditRow.detail === 'string' ? JSON.parse(auditRow.detail) : auditRow.detail) as Record<string, unknown>
    for (const key of ['candidateSetDigest', 'mappingDigest', 'windowDigest', 'quantity'] as const) {
      assert(detail[key] !== null && detail[key] !== undefined, `${db.dialect}: 审计 detail 必含 ${key}`)
    }
    assertEq(Number(detail.quantity), 6, `${db.dialect}: 审计数量`)
    assertEq(auditRow.from_version, null, `${db.dialect}: 审计 from_version`)
    assertEq(auditRow.to_version, 'r1', `${db.dialect}: 审计 to_version`)
    assertEq(auditRow.scope_equipment_id, EQ, `${db.dialect}: 审计设备 scope`)
    assertEq(auditRow.actor, CONFIRMER, `${db.dialect}: 审计 actor`)
  }
  return '双方言：写入 1 条 production.count（RULE_DERIVED/system/confirmer）+ 同事务审计（4 关键字段）+ 候选证据携带 P009 摘要'
})

/* ================================================================== */
/* B · 映射批准约束                                                    */
/* ================================================================== */

await scenario('B', 'B6-2', '未批准/非法映射拒绝，零正式产量', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db)
    mappingSource.put(mappingRecord({ status: 'DRAFT' }))
    const unapproved = await service().confirm(db, request())
    assertEq(unapproved.code, 'CYCLE_MAPPING_NOT_APPROVED', `${db.dialect}: 未批准映射必须拒绝`)
    assertEq(await productionCounts(db), 0, `${db.dialect}: 零产量`)
    assertEq(await successAudits(db), 0, `${db.dialect}: 零成功审计`)

    await readyEnvironment(db)
    mappingSource.put(mappingRecord({ approvedBy: null, approvedAt: null }))
    const noApprover = await service().confirm(db, request())
    assertEq(noApprover.code, 'CYCLE_MAPPING_NOT_APPROVED', `${db.dialect}: 缺批准人必须拒绝`)

    await readyEnvironment(db)
    mappingSource.put(mappingRecord({ quantityPerCandidate: 0 }))
    const zeroQty = await service().confirm(db, request())
    assertEq(zeroQty.code, 'CYCLE_MAPPING_INVALID', `${db.dialect}: 数量必须为正`)

    await readyEnvironment(db)
    mappingSource.tamper('map-b6', 'v1', { quantityPerCandidate: 5 })
    const tampered = await service().confirm(db, request())
    assertEq(tampered.code, 'CYCLE_MAPPING_CONTENT_MISMATCH', `${db.dialect}: 篡改映射必须拒绝`)

    await readyEnvironment(db)
    mappingSource.put(mappingRecord({ equipmentIds: ['other-eq'] }))
    const wrongEquipment = await service().confirm(db, request())
    assertEq(wrongEquipment.code, 'CYCLE_MAPPING_NOT_APPLICABLE', `${db.dialect}: 设备不适用必须拒绝`)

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
    await readyEnvironment(db)
    const noRole = await service().confirm(db, request({ token: tokens.get(NOBODY) as string }))
    assertEq(noRole.code, 'CYCLE_AUTH_FAILED', `${db.dialect}: 无 confirmer 角色必须拒绝`)
    assert(noRole.issues.some((issue) => issue.code === 'AUTH_FORBIDDEN'), `${db.dialect}: 原始 AuthzIssue 保留`)
    assertEq(await productionCounts(db), 0, `${db.dialect}: 零产量`)

    await db.run(
      `INSERT INTO equipment (equipment_id, kind, code, name, line, rule_version, modbus_host, modbus_port, modbus_unit_id, poll_interval_ms, created_at_ms, updated_at_ms)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      ['b6-eq-2', 'press', 'B6-EQ2', 'B6 设备2', 'L1', 'v1', '127.0.0.1', 502, 1, 1000, T, T],
    )
    const wrongScope = await service().confirm(db, request({ equipmentId: 'b6-eq-2' }))
    assertEq(wrongScope.code, 'CYCLE_AUTH_FAILED', `${db.dialect}: 设备 scope 不匹配必须拒绝`)

    const badToken = await service().confirm(db, request({ token: 'fp_b6_not_a_real_token_xxxxxxxxxxxxxxxxxxxxxx' }))
    assertEq(badToken.code, 'CYCLE_AUTH_FAILED', `${db.dialect}: 无效凭据必须拒绝`)
    assert(badToken.issues.some((issue) => issue.code === 'AUTH_UNAUTHENTICATED'), `${db.dialect}: 认证失败码`)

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
    assert(first.ok, `${db.dialect}: 首次确认应成功（${first.code}）`)
    const second = await svc.confirm(db, request())
    assert(second.ok, `${db.dialect}: 重放应成功返回原事实`)
    assertEq(second.factId, first.factId, `${db.dialect}: 重放必须返回原 factId`)
    assertEq(second.idempotentReplay, true, `${db.dialect}: 应标记为幂等重放`)
    assertEq(await productionCounts(db), 1, `${db.dialect}: 不得重复写入事实`)
    assertEq(await successAudits(db), 1, `${db.dialect}: 不得重复成功写入审计`)
    assertEq(await successAudits(db, 'business.fact.idempotent_replay'), 1, `${db.dialect}: 重放按冻结设计记账一次`)
    const third = await svc.confirm(db, request())
    assert(third.ok, `${db.dialect}: 第三次重放应成功`)
    assertEq(await successAudits(db, 'business.fact.idempotent_replay'), 1, `${db.dialect}: 重放审计不得无限堆积`)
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
    mappingSource.put(mappingRecord({ quantityPerCandidate: 3 }))
    const second = await svc.confirm(db, request())
    assertEq(second.code, 'CYCLE_CANDIDATE_ALREADY_CONFIRMED', `${db.dialect}: 同候选换映射内容不得重复计入`)
    assert(second.identity !== null && second.identity.digest !== first.identity?.digest, `${db.dialect}: 映射内容变化必须改变身份摘要`)
    assertEq(await productionCounts(db), 1, `${db.dialect}: 不得双计`)
    const fresh = await svc.confirm(db, request({ candidateRefs: [ref('b6-cycle-2')] }))
    assert(fresh.ok, `${db.dialect}: 无重叠候选应允许（${fresh.code}）`)
    assert(fresh.factId !== first.factId, `${db.dialect}: 内容变化必须换 factId`)
    assertEq(fresh.quantity, 6, `${db.dialect}: 2 候选 × 3（新映射内容）`)
    assertEq(await productionCounts(db), 2, `${db.dialect}: 两条事实分别代表不同映射内容`)
    // 真正的同键异内容：W4 事实被改写数量后复用同一 idempotencyKey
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
  return '双方言：映射内容变化改变身份摘要且在同候选上被 CYCLE_CANDIDATE_ALREADY_CONFIRMED 拦住；无重叠候选可写入新事实；同键异内容被 UNIQUE(idempotency_key) 拒绝'
})

await scenario('D', 'B6-6', '映射内容/身份变化 → 幂等身份摘要变化', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db)
    const svc = service()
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
    assertEq(v2.identity?.candidateSetDigest, v1.identity?.candidateSetDigest, `${db.dialect}: 候选摘要不变`)
    assertEq(v2.identity?.windowDigest, v1.identity?.windowDigest, `${db.dialect}: 窗口摘要不变`)
    assert(v2.identity?.mappingDigest !== v1.identity?.mappingDigest, `${db.dialect}: 版本变化改变 mappingDigest`)
    assert(v2changed.identity?.mappingDigest !== v2.identity?.mappingDigest, `${db.dialect}: 内容变化改变 mappingDigest`)
    assert(v2changed.proposedQuantity === 12, `${db.dialect}: 3 候选 × 4`)

    const first = await svc.confirm(db, request())
    assert(first.ok, `${db.dialect}: v1 确认应成功`)
    mappingSource.put(mappingRecord({ version: 'v2' }))
    const second = await svc.confirm(db, request({ mappingRef: { mappingId: 'map-b6', version: 'v2', countSlotId: 'slot-b6' } }))
    assertEq(second.code, 'CYCLE_CANDIDATE_ALREADY_CONFIRMED', `${db.dialect}: 同候选换映射不得重复计入（D-B6-1）`)
    assert(second.identity !== null && second.identity.digest !== first.identity?.digest, `${db.dialect}: 应暴露身份已变化`)
    assertEq(await productionCounts(db), 1, `${db.dialect}: 不得产生第二条正式产量`)
    const fresh = await svc.confirm(db, request({ candidateRefs: [ref('b6-cycle-2')], mappingRef: { mappingId: 'map-b6', version: 'v2', countSlotId: 'slot-b6' } }))
    assert(fresh.ok, `${db.dialect}: 无重叠候选应允许（${fresh.code}）`)
    assertEq(fresh.quantity, 4, `${db.dialect}: 2 候选 × 2`)
  }
  return '双方言：映射版本/内容变化改变 mappingDigest 与幂等键；同一物理周期换映射被拒（D-B6-1）；无重叠候选可正常换映射写入'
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
    assert(w2.identity?.windowDigest !== w1.identity?.windowDigest, `${db.dialect}: 窗口变化改变 windowDigest`)
    assert(w2.idempotencyKey !== w1.idempotencyKey, `${db.dialect}: 窗口变化换幂等键`)
    assertEq(w2.identity?.candidateSetDigest, w1.identity?.candidateSetDigest, `${db.dialect}: 候选摘要不变`)

    const first = await svc.confirm(db, request())
    assert(first.ok, `${db.dialect}: 基准确认应成功`)
    const shifted = await svc.confirm(db, request({ window: { from: T + 60_000, to: T + HOUR + 60_000 } }))
    assertEq(shifted.code, 'CYCLE_CANDIDATE_ALREADY_CONFIRMED', `${db.dialect}: 同候选换窗口不得重复计入（D-B6-1）`)
    assert(shifted.identity !== null && shifted.identity.digest !== first.identity?.digest, `${db.dialect}: 应暴露窗口身份已变化`)
    assertEq(await productionCounts(db), 1, `${db.dialect}: 只有 1 条正式产量`)
    const invalid = await svc.confirm(db, request({ window: { from: T + HOUR, to: T } }))
    assertEq(invalid.code, 'CYCLE_WINDOW_INVALID', `${db.dialect}: 非法窗口必须拒绝`)
  }
  return '双方言：窗口变化改变 windowDigest 与幂等键；同候选换窗口被拒（D-B6-1）；非法窗口直接拒绝'
})

/* ================================================================== */
/* E · 候选身份、窗口与防重                                            */
/* ================================================================== */

await scenario('E', 'B6-8', '重复 instanceId 去重与内容冲突（W4 冻结语义）', async () => {
  for (const db of [pgDb, liteDb] as const) {
    // 同一物理周期被两个派生键表达（例如 Profile 变更后重新派生），instanceId 相同、内容相同
    await readyEnvironment(db)
    await seedCycle(db, {
      cycleId: 'b6-cycle-1b',
      profileVersionId: 'profile-b6-2',
      instanceId: 'b6-cycle-1',
      countCandidate: 3,
    })
    const refs = [ref('b6-cycle-1'), ref('b6-cycle-1b')]
    const dedup = await service().confirm(db, request({ candidateRefs: refs }))
    assert(dedup.ok, `${db.dialect}: 同内容重复实例应去重后成功（${dedup.code}：${dedup.issues.map((i) => i.code).join(',')}）`)
    assertEq(dedup.quantity, 6, `${db.dialect}: 去重后仍为 3×2（不得 12）`)
    assertEq(dedup.candidateIds.length, 1, `${db.dialect}: 候选 ID 应只保留一个`)

    // 同 instanceId、内容冲突（计数值不同）→ 显式拒绝
    await readyEnvironment(db)
    await seedCycle(db, { cycleId: 'b6-cycle-1c', profileVersionId: 'profile-b6-3', instanceId: 'b6-cycle-1', countCandidate: 5 })
    const conflictedRefs = [ref('b6-cycle-1'), ref('b6-cycle-1c')]
    await confirmConflictCase(db, conflictedRefs)
  }
  return '双方言：同 instanceId 同内容去重（3×2 而非 12）；同 instanceId 异内容显式 CANDIDATE_DUPLICATE_CONFLICT 且零产量'
})

async function confirmConflictCase(db: SqlDatabase, refs: { derivedKey: string; revision: number }[]): Promise<string> {
  const conflicted = await service().confirm(db, request({ candidateRefs: refs }))
  assertEq(conflicted.ok, false, `${db.dialect}: 同实例异内容必须拒绝`)
  assertEq(conflicted.code, 'CYCLE_CONFIRMATION_REJECTED', `${db.dialect}: 拒绝码`)
  assert(conflicted.issues.some((issue) => issue.code === 'CANDIDATE_DUPLICATE_CONFLICT'), `${db.dialect}: W4 原始冲突码保留`)
  assertEq(await productionCounts(db), 0, `${db.dialect}: 零正式产量`)
  return 'ok'
}

await scenario('E', 'B6-9', '多设备混合候选拒绝', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db)
    await db.run(
      `INSERT INTO equipment (equipment_id, kind, code, name, line, rule_version, modbus_host, modbus_port, modbus_unit_id, poll_interval_ms, created_at_ms, updated_at_ms)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      ['b6-eq-2', 'press', 'B6-EQ2', 'B6 设备2', 'L1', 'v1', '127.0.0.1', 502, 1, 1000, T, T],
    )
    await seedCycle(db, { cycleId: 'b6-cycle-other', countCandidate: 4, equipmentId: 'b6-eq-2' })
    const mixed = await service().confirm(db, request({ candidateRefs: [ref('b6-cycle-1', 1), ref('b6-cycle-other')] }))
    assertEq(mixed.ok, false, `${db.dialect}: 混用他设备候选必须拒绝`)
    assertEq(mixed.code, 'CYCLE_CANDIDATE_INVALID', `${db.dialect}: 拒绝码`)
    assert(mixed.issues.some((issue) => /设备/.test(issue.message)), `${db.dialect}: 应说明设备不一致`)
    assertEq(await productionCounts(db), 0, `${db.dialect}: 零正式产量`)
    const otherEquipment = await service().confirm(db, request({ equipmentId: 'b6-eq-2' }))
    assertEq(otherEquipment.code, 'CYCLE_AUTH_FAILED', `${db.dialect}: 他设备无 confirmer 授权`)
  }
  return '双方言：跨设备候选在候选读取阶段被拒（CYCLE_CANDIDATE_INVALID），且零正式产量'
})

await scenario('E', 'B6-10', '无计数候选与越界候选拒绝', async () => {
  for (const db of [pgDb, liteDb] as const) {
    // ① count_candidate = null → 无有效计数（P009 只在可信完成时才写入计数）
    await readyEnvironment(db)
    await seedCycle(db, { cycleId: 'b6-cycle-1', revision: 2, countCandidate: null })
    const noCount = await service().confirm(db, request({ candidateRefs: [ref('b6-cycle-1', 2)] }))
    assertEq(noCount.ok, false, `${db.dialect}: 无计数候选必须拒绝`)
    assertEq(noCount.code, 'CYCLE_CANDIDATE_INVALID', `${db.dialect}: 拒绝码（候选来源权威校验）`)
    assertEq(await productionCounts(db), 0, `${db.dialect}: 零正式产量`)

    // ② 候选起始在窗口外
    await readyEnvironment(db)
    await seedCycle(db, { cycleId: 'b6-cycle-1', startAt: T - 10 * HOUR })
    const outOfWindow = await service().confirm(db, request())
    assertEq(outOfWindow.code, 'CYCLE_CANDIDATE_OUT_OF_WINDOW', `${db.dialect}: 越界候选必须拒绝`)

    // ③ 引用了不存在的候选（客户端伪造引用）
    await readyEnvironment(db)
    const forgedRef = await service().confirm(db, request({ candidateRefs: [{ derivedKey: 'b6-does-not-exist', revision: 9 }] }))
    assertEq(forgedRef.code, 'CYCLE_CANDIDATE_NOT_FOUND', `${db.dialect}: 伪造候选引用必须拒绝`)

    // ④ 非 cycle 派生（phase）不可作为产量候选
    await readyEnvironment(db)
    await seedCycle(db, { cycleId: 'b6-cycle-1', revision: 2, kind: 'phase' })
    const wrongKind = await service().confirm(db, request({ candidateRefs: [{ derivedKey: (await keyOfPhase(db)), revision: 2 }] }))
    assertEq(wrongKind.code, 'CYCLE_CANDIDATE_INVALID', `${db.dialect}: 非 cycle 派生必须拒绝`)
    assertEq(await productionCounts(db), 0, `${db.dialect}: 零正式产量`)
  }
  return '双方言：null 计数/越界/伪造引用/非 cycle 全部拒绝且零正式产量（候选来源权威校验优先）'
})

async function keyOfPhase(db: SqlDatabase): Promise<string> {
  const row = await db.get<{ derived_key: string }>("SELECT derived_key FROM process_derived_revision WHERE kind = 'phase' ORDER BY revision DESC LIMIT 1")
  return String(row?.derived_key ?? 'none')
}

await scenario('E', 'B6-13', '候选来源真实性 + 跨请求重复计数边界', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db)
    const svc = service()
    const first = await svc.confirm(db, request())
    assert(first.ok, `${db.dialect}: 首次确认应成功`)

    // ① 同一物理周期被重新派生（新 derived_key、同 instanceId）→ 仍须拒绝（跨请求防重）
    const rederived = await seedCycle(db, { cycleId: 'b6-cycle-1r', profileVersionId: 'profile-b6-9', instanceId: 'b6-cycle-1', countCandidate: 4 })
    const reConfirm = await svc.confirm(db, request({ candidateRefs: [{ derivedKey: rederived.derivedKey, revision: 1 }] }))
    assertEq(reConfirm.ok, false, `${db.dialect}: 同一物理周期重新派生后再次确认必须拒绝`)
    assertEq(reConfirm.code, 'CYCLE_CANDIDATE_ALREADY_CONFIRMED', `${db.dialect}: 跨请求防重码`)
    assertEq(await productionCounts(db), 1, `${db.dialect}: 不得产生第二条正式产量`)

    // ② 扩大候选集合（含已确认候选 + 新候选）→ 拒绝
    const expanded = await svc.confirm(db, request({ candidateRefs: [ref('b6-cycle-1', 1), ref('b6-cycle-2')] }))
    assertEq(expanded.code, 'CYCLE_CANDIDATE_ALREADY_CONFIRMED', `${db.dialect}: 集合含已确认候选必须拒绝`)

    // ③ 不含已确认候选的新集合 → 允许
    const independent = await svc.confirm(db, request({ candidateRefs: [ref('b6-cycle-2')] }))
    assert(independent.ok, `${db.dialect}: 无重叠候选应允许（${independent.code}）`)
    assertEq(await productionCounts(db), 2, `${db.dialect}: 新增独立事实`)

    // ④ 客户端伪造候选数量/身份：请求 DTO 无数量字段，走私字段必须被忽略
    const smuggled = {
      ...request({ candidateRefs: [ref('b6-cycle-1', 1)] }),
      candidates: [{ instanceId: 'x', countCandidate: 999 }],
      instanceId: 'forged-by-client',
    }
    const replay = await svc.confirm(db, smuggled as CycleConfirmationRequest)
    assert(replay.ok, `${db.dialect}: 走私字段应被忽略（走幂等重放）`)
    assertEq(replay.idempotentReplay, true, `${db.dialect}: 走私字段不得改变身份`)
    assertEq(replay.quantity, first.quantity, `${db.dialect}: 走私数量不得进入正式产量`)
  }
  return '双方言：重新派生/扩大集合的重复确认被 CYCLE_CANDIDATE_ALREADY_CONFIRMED 拒绝；无重叠集合允许；客户端走私字段被忽略'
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
    assertEq(result.code, 'BUSINESS_AUDIT_FAILED', `${db.dialect}: 必须返回 BUSINESS_AUDIT_FAILED（实际 ${result.code}）`)
    assertEq(await productionCounts(db), 0, `${db.dialect}: 正式产量必须整体回滚`)
    assertEq(await successAudits(db), 0, `${db.dialect}: 不得留下成功审计`)
    const retry = await service().confirm(db, request())
    assert(retry.ok, `${db.dialect}: 回滚后重试应成功（${retry.code}）`)
    assertEq(await productionCounts(db), 1, `${db.dialect}: 重试写入 1 条`)
  }
  return '双方言：注入审计失败 → BUSINESS_AUDIT_FAILED、production.count 与成功审计均为 0（整体回滚），重试可成功'
})

await scenario('F', 'B6-12', '真实 PostgreSQL 双连接并发确认（数据库约束/串行化保障）', async () => {
  await readyEnvironment(pgDb)
  const db2 = await openDatabase(pgUrlInSchema(ISO), { migrate: false })
  try {
    const svc = service()
    const [a, b] = await Promise.all([svc.confirm(pgDb, request()), svc.confirm(db2, request())])
    const okCount = [a, b].filter((r) => r.ok).length
    assertEq(okCount, 2, `同键并发：两次都应成功返回（一次写入 + 一次幂等重放），实际 ${okCount}（${a.code}/${b.code}）`)
    assertEq(a.factId, b.factId, '同键并发必须收敛到同一 factId')
    assertEq(await productionCounts(pgDb), 1, '同键并发只能写入 1 条事实')
    assertEq(await successAudits(pgDb), 1, '同键并发只能有 1 条成功写入审计')

    await seedCycle(pgDb, { cycleId: 'b6-cycle-4', countCandidate: 2, startAt: T + 400_000 })
    const svc2 = service()
    const [c, d] = await Promise.all([
      svc2.confirm(pgDb, request({ candidateRefs: [ref('b6-cycle-4')] })),
      svc2.confirm(db2, request({ candidateRefs: [ref('b6-cycle-4'), ref('b6-cycle-2')] })),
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
        assertEq(res.audit.auditId, null, `${db.dialect}: 降级时不得声称写入审计`)
      } else {
        auditable += 1
        assert(res.audit.auditId !== null, `${db.dialect}: 有 actor 的失败请求必须留审计`)
      }
    }
    assertEq(await productionCounts(db), 0, `${db.dialect}: 全部失败请求不得产生任何正式产量`)
    const successAll = await countRows(db, 'config_audit', "WHERE result = 'success'")
    assertEq(successAll, 0, `${db.dialect}: 不得存在任何虚假成功审计`)
    assertEq(await failureAudits(db), auditable, `${db.dialect}: 每个可审计的失败请求都应留失败审计`)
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
  const findings: string[] = []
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

  const source = readFileSync(resolve(ROOT, 'server/src/business/identity.ts'), 'utf8')
  assert(/提交\/修订只允许 DRAFT/.test(source), 'B3 应保持"提交/修订只允许 DRAFT"约束')
  assert(/'cycle.confirm': \['confirmer'\]/.test(source), 'B3 应声明 cycle.confirm 由 confirmer 执行')
  for (const frozen of ['src/models/operations/metrics.ts', 'src/models/operations/facts.ts', 'src/models/derive.ts', 'server/db/schema.postgres.sql', 'server/db/schema.sqlite.sql']) {
    assert(readFileSync(resolve(ROOT, frozen), 'utf8').length > 0, `${frozen} 可读`)
  }
  findings.push('B3 `fact.submit` 仅允许 DRAFT：B6 使用独立 `cycle.confirm` 授权路径写入 CONFIRMED 派生事实（未放宽提交入口）')
  findings.push('映射持久化来源：012/013 DDL 无映射表 → 生产默认 unavailableCountMappingSource(fail-closed)')
  return `BLOCKED（生产身份路径）：${findings.join('；')}`
})

/* ================================================================== */
/* H · 权威边界与 legacy                                               */
/* ================================================================== */

await scenario('H', 'B6-15', 'P009 权威边界与 legacy 不受影响', async () => {
  const source = readFileSync(resolve(ROOT, 'server/src/business/cycleConfirmation.ts'), 'utf8')
  const authorityRefs = [...source.matchAll(/process_authority|count_record|UPDATE process_derived|INSERT INTO process_derived/g)].map((m) => m[0])
  assertEq(authorityRefs.length, 0, `B6 服务不得引用 P009 权威表/legacy 写路径（实际 ${authorityRefs.join(',')}）`)
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db)
    await db.run(
      `INSERT INTO count_record (count_id, equipment_id, kind, quantity, started_at_ms, ended_at_ms, source, evidence)
       VALUES (?,?,?,?,?,?,?,?)`,
      ['legacy-count-1', EQ, 'production', 999, T, T + HOUR, 'manual', '[]'],
    )
    const legacyCount = await db.get<{ c: number }>("SELECT COUNT(*) AS c FROM business_fact WHERE kind = 'production.count'")
    assertEq(Number(legacyCount?.c ?? 0), 0, `${db.dialect}: legacy count_record 不得自动成为正式产量`)
    const res = await service().confirm(db, request())
    assert(res.ok, `${db.dialect}: 正式确认应成功`)
    assertEq(await productionCounts(db), 1, `${db.dialect}: 只有业务事实产生产量`)
    assertEq(await countRows(db, 'count_record'), 1, `${db.dialect}: legacy 行数不变（未改写）`)
    assertEq(await countRows(db, 'process_authority'), 0, `${db.dialect}: B6 不得写入 process_authority`)
    const candidate = await db.get<{ count_candidate: number; content_digest: string }>("SELECT count_candidate, content_digest FROM process_derived_revision WHERE definition_id = 'b6-cycle-1' AND revision = 1 AND kind = 'cycle'")
    assertEq(Number(candidate?.count_candidate), 3, `${db.dialect}: 候选数据不得被 B6 改写`)
    const rowPayload = (await db.get<{ payload_json: unknown }>("SELECT payload_json FROM process_derived_revision WHERE definition_id = 'b6-cycle-1' AND revision = 1 AND kind = 'cycle'"))?.payload_json
    const parsedPayload = typeof rowPayload === 'string' ? JSON.parse(rowPayload) : rowPayload
    assertEq(processDerivedContentDigest(parsedPayload), candidate?.content_digest, `${db.dialect}: 候选摘要不得被 B6 改写`)
  }
  return '源码零 P009 权威表引用；legacy count_record 不自动升级；正式产量只来自业务事实；候选行与摘要未被改写'
})

/* ================================================================== */
/* I · B6-R01 新增：候选内容摘要 / 状态权威 / 防重边界                 */
/* ================================================================== */

await scenario('I', 'B6-17', '候选内容与 P009 摘要真实一致（正向）', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db)
    // 直接核对：夹具写入的摘要 = P009 权威公式重算
    const row = await db.get<{ payload_json: unknown; content_digest: string }>("SELECT payload_json, content_digest FROM process_derived_revision WHERE definition_id = 'b6-cycle-1' AND revision = 1 AND kind = 'cycle'")
    assert(row !== undefined, `${db.dialect}: 候选行存在`)
    const payload = typeof row.payload_json === 'string' ? JSON.parse(row.payload_json) : row.payload_json
    assertEq(processDerivedContentDigest(payload), row.content_digest, `${db.dialect}: 夹具摘要必须与 P009 权威公式一致`)
    assert(/^[0-9a-f]{64}$/.test(row.content_digest), `${db.dialect}: 摘要必须是 64 位小写十六进制（不得是任意字符串）`)
    // 真实一致 → 确认可用，且成功审计/产量均为 1
    const result = await service().confirm(db, request())
    assert(result.ok, `${db.dialect}: 摘要一致应允许确认（${result.code}）`)
    assertEq(await productionCounts(db), 1, `${db.dialect}: 写入 1 条产量`)
    assertEq(await successAudits(db), 1, `${db.dialect}: 1 条成功审计`)
  }
  return '双方言：夹具摘要由 P009 权威公式生成并通过重算；一致时确认成功（1 产量 / 1 成功审计）'
})

await scenario('I', 'B6-18', '候选内容篡改/摘要缺失/畸形一律拒绝（fail-closed）', async () => {
  for (const db of [pgDb, liteDb] as const) {
    // ① 列 count_candidate 被改写（摘要不变）
    await readyEnvironment(db)
    await seedCycle(db, { cycleId: 'b6-cycle-1', revision: 2, columnOverrides: { count_candidate: 99 } })
    const colTamper = await service().confirm(db, request({ candidateRefs: [ref('b6-cycle-1', 2)] }))
    assertEq(colTamper.code, 'CYCLE_CANDIDATE_IDENTITY_MISMATCH', `${db.dialect}: 列被改写必须拒绝`)
    assertEq(await productionCounts(db), 0, `${db.dialect}: 零产量`)

    // ② payload.instanceId 被改写（摘要不变）
    await readyEnvironment(db)
    await seedCycle(db, { cycleId: 'b6-cycle-1', revision: 2, payloadOverrides: { instanceId: 'forged-instance' } })
    const instanceTamper = await service().confirm(db, request({ candidateRefs: [ref('b6-cycle-1', 2)] }))
    assertEq(instanceTamper.code, 'CYCLE_CANDIDATE_DIGEST_MISMATCH', `${db.dialect}: payload 被改写必须拒绝`)
    assertEq(await productionCounts(db), 0, `${db.dialect}: 零产量`)

    // ③ payload.countCandidate 被改写（摘要不变）
    await readyEnvironment(db)
    await seedCycle(db, { cycleId: 'b6-cycle-1', revision: 2, payloadOverrides: { countCandidate: 99 } })
    const countTamper = await service().confirm(db, request({ candidateRefs: [ref('b6-cycle-1', 2)] }))
    assertEq(countTamper.code, 'CYCLE_CANDIDATE_DIGEST_MISMATCH', `${db.dialect}: 数量被改写必须拒绝`)

    // ④ 设备字段被改写（摘要不变）
    await readyEnvironment(db)
    await seedCycle(db, { cycleId: 'b6-cycle-1', revision: 2, payloadOverrides: { equipmentId: 'other-eq' } })
    const equipTamper = await service().confirm(db, request({ candidateRefs: [ref('b6-cycle-1', 2)] }))
    assertEq(equipTamper.code, 'CYCLE_CANDIDATE_DIGEST_MISMATCH', `${db.dialect}: 设备字段被改写必须拒绝`)

    // ⑤ 周期身份（cycleId/definition）被改写（摘要不变）
    await readyEnvironment(db)
    await seedCycle(db, { cycleId: 'b6-cycle-1', revision: 2, payloadOverrides: { cycleId: 'other-cycle' } })
    const cycleTamper = await service().confirm(db, request({ candidateRefs: [ref('b6-cycle-1', 2)] }))
    assertEq(cycleTamper.code, 'CYCLE_CANDIDATE_DIGEST_MISMATCH', `${db.dialect}: 周期身份被改写必须拒绝`)

    // ⑥ 时间字段被改写（摘要不变）
    await readyEnvironment(db)
    await seedCycle(db, { cycleId: 'b6-cycle-1', revision: 2, payloadOverrides: { startAt: T + 30 * HOUR } })
    const timeTamper = await service().confirm(db, request({ candidateRefs: [ref('b6-cycle-1', 2)] }))
    assertEq(timeTamper.code, 'CYCLE_CANDIDATE_DIGEST_MISMATCH', `${db.dialect}: 时间被改写必须拒绝`)

    // ⑦ 摘要缺失（空串）
    await readyEnvironment(db)
    await seedCycle(db, { cycleId: 'b6-cycle-1', revision: 2, contentDigestOverride: '' })
    const missing = await service().confirm(db, request({ candidateRefs: [ref('b6-cycle-1', 2)] }))
    assertEq(missing.code, 'CYCLE_CANDIDATE_DIGEST_MISSING', `${db.dialect}: 摘要缺失必须拒绝`)

    // ⑧ 摘要畸形
    await readyEnvironment(db)
    await seedCycle(db, { cycleId: 'b6-cycle-1', revision: 2, contentDigestOverride: 'not-a-digest' })
    const malformed = await service().confirm(db, request({ candidateRefs: [ref('b6-cycle-1', 2)] }))
    assertEq(malformed.code, 'CYCLE_CANDIDATE_DIGEST_MALFORMED', `${db.dialect}: 摘要畸形必须拒绝`)

    // ⑨ 摘要与内容不符（用另一份内容的摘要）
    await readyEnvironment(db)
    const otherDigest = processDerivedContentDigest({ instanceId: 'other', equipmentId: EQ, countCandidate: 1 })
    await seedCycle(db, { cycleId: 'b6-cycle-1', revision: 2, contentDigestOverride: otherDigest })
    const mismatched = await service().confirm(db, request({ candidateRefs: [ref('b6-cycle-1', 2)] }))
    assertEq(mismatched.code, 'CYCLE_CANDIDATE_DIGEST_MISMATCH', `${db.dialect}: 错误摘要必须拒绝`)

    // ⑩ 行身份字段（derived_key）与身份不符
    await readyEnvironment(db)
    await seedCycle(db, { cycleId: 'b6-cycle-1', revision: 2, derivedKeyOverride: 'a'.repeat(64) })
    const identity = await service().confirm(db, request({ candidateRefs: [{ derivedKey: 'a'.repeat(64), revision: 2 }] }))
    assertEq(identity.code, 'CYCLE_CANDIDATE_IDENTITY_MISMATCH', `${db.dialect}: derived_key 与身份不符必须拒绝`)

    // 全部篡改用例：零正式产量、零成功审计
    assertEq(await productionCounts(db), 0, `${db.dialect}: 所有篡改用例零正式产量`)
    assertEq(await successAudits(db), 0, `${db.dialect}: 所有篡改用例零成功审计`)
  }
  return '双方言：列/payload(instanceId/count/设备/周期/时间)篡改、摘要缺失/畸形/错误、derived_key 身份不符 全部 fail-closed（零产量/零成功审计）'
})

await scenario('I', 'B6-19', 'P009 状态与版本权威判定（正反例）', async () => {
  for (const db of [pgDb, liteDb] as const) {
    // ① 权威正例：complete + ok + 无缺口 + 正整数 且为最新 revision
    await readyEnvironment(db)
    const ok = await service().confirm(db, request())
    assert(ok.ok, `${db.dialect}: complete+ok 应允许确认（${ok.code}）`)

    const negativeCases: { label: string; opts: CycleSeedOptions; code: string }[] = [
      { label: 'lifecycle=active', opts: { cycleId: 'b6-n1', lifecycleStatus: 'active' }, code: 'CYCLE_CANDIDATE_INVALID' },
      { label: 'lifecycle=incomplete', opts: { cycleId: 'b6-n2', lifecycleStatus: 'incomplete', evaluationStatus: 'undetermined', countCandidate: null }, code: 'CYCLE_CANDIDATE_INVALID' },
      { label: 'lifecycle=aborted', opts: { cycleId: 'b6-n3', lifecycleStatus: 'aborted' }, code: 'CYCLE_CANDIDATE_INVALID' },
      { label: 'lifecycle=unknown', opts: { cycleId: 'b6-n4', lifecycleStatus: 'unknown' }, code: 'CYCLE_CANDIDATE_INVALID' },
      { label: 'evaluation=anomaly', opts: { cycleId: 'b6-n5', evaluationStatus: 'anomaly' }, code: 'CYCLE_CANDIDATE_INVALID' },
      { label: 'evaluation=undetermined', opts: { cycleId: 'b6-n6', evaluationStatus: 'undetermined', countCandidate: null }, code: 'CYCLE_CANDIDATE_INVALID' },
      { label: 'gapIntersected=true', opts: { cycleId: 'b6-n7', gapIntersected: true }, code: 'CYCLE_CANDIDATE_INVALID' },
      { label: 'countCandidate=0', opts: { cycleId: 'b6-n8', countCandidate: 0 }, code: 'CYCLE_CANDIDATE_INVALID' },
      { label: 'countCandidate=null', opts: { cycleId: 'b6-n9', countCandidate: null }, code: 'CYCLE_CANDIDATE_INVALID' },
    ]
    for (const item of negativeCases) {
      await readyEnvironment(db)
      const seeded = await seedCycle(db, item.opts)
      const result = await service().confirm(db, request({ candidateRefs: [{ derivedKey: seeded.derivedKey, revision: 1 }] }))
      assertEq(result.code, item.code, `${db.dialect}: ${item.label} 必须拒绝`)
      assertEq(result.ok, false, `${db.dialect}: ${item.label} 不得成功`)
      assertEq(await productionCounts(db), 0, `${db.dialect}: ${item.label} 零正式产量`)
    }

    // ② 历史 revision 不得作为当前候选（P009 读取口径恒取最新）
    await readyEnvironment(db)
    await seedCycle(db, { cycleId: 'b6-cycle-1', revision: 2, countCandidate: 4 })
    const stale = await service().confirm(db, request({ candidateRefs: [ref('b6-cycle-1', 1)] }))
    assertEq(stale.code, 'CYCLE_CANDIDATE_STALE_REVISION', `${db.dialect}: 历史 revision 必须拒绝`)
    // 最新 revision 可确认
    const latest = await service().confirm(db, request({ candidateRefs: [ref('b6-cycle-1', 2)] }))
    assert(latest.ok, `${db.dialect}: 最新 revision 应允许（${latest.code}）`)
    assertEq(latest.quantity, 8, `${db.dialect}: 4 候选 × 2`)
  }
  return '双方言：complete+ok 且最新 revision 可确认；active/incomplete/aborted/unknown/anomaly/undetermined/缺口/0/null 全部拒绝；历史 revision → CYCLE_CANDIDATE_STALE_REVISION'
})

await scenario('I', 'B6-20', '跨请求候选身份与重复计数边界（映射/窗口/槽位）', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db)
    const svc = service()
    const first = await svc.confirm(db, request())
    assert(first.ok, `${db.dialect}: 首次确认应成功`)

    // ① 更换计数槽位（新映射记录，不同 countSlotId）：候选仍重叠 → 拒绝
    mappingSource.put(mappingRecord({ mappingId: 'map-b6-slot', version: 'v1', countSlotId: 'slot-b6-b' }))
    const slotChanged = await svc.confirm(db, request({ mappingRef: { mappingId: 'map-b6-slot', version: 'v1', countSlotId: 'slot-b6-b' } }))
    assertEq(slotChanged.code, 'CYCLE_CANDIDATE_ALREADY_CONFIRMED', `${db.dialect}: 换槽位不得绕过防重`)

    // ② 更换确认窗口（扩大）→ 拒绝
    const wideWindow = await svc.confirm(db, request({ window: { from: T, to: T + 4 * HOUR } }))
    assertEq(wideWindow.code, 'CYCLE_CANDIDATE_ALREADY_CONFIRMED', `${db.dialect}: 扩大窗口不得绕过防重`)

    // ③ 更换单位/数量内容的映射 → 拒绝
    mappingSource.put(mappingRecord({ mappingId: 'map-b6-q', version: 'v1', unit: 'cartons', quantityPerCandidate: 7 }))
    const qtyChanged = await svc.confirm(db, request({ mappingRef: { mappingId: 'map-b6-q', version: 'v1', countSlotId: 'slot-b6' } }))
    assertEq(qtyChanged.code, 'CYCLE_CANDIDATE_ALREADY_CONFIRMED', `${db.dialect}: 改映射数量不得绕过防重`)

    // ④ 无重叠候选 → 允许
    const fresh = await svc.confirm(db, request({ candidateRefs: [ref('b6-cycle-2')] }))
    assert(fresh.ok, `${db.dialect}: 无重叠候选应允许（${fresh.code}）`)
    assertEq(await productionCounts(db), 2, `${db.dialect}: 仅 2 条正式产量`)
    // ⑤ 客户端声明 instanceId 无效（只认持久化 payload）
    const smuggled = await svc.confirm(db, {
      ...request({ candidateRefs: [ref('b6-cycle-2')] }),
      instanceId: 'client-declared',
      candidateInstanceIds: ['client-declared'],
    } as CycleConfirmationRequest)
    assertEq(smuggled.idempotentReplay, true, `${db.dialect}: 客户端声明身份不得改变幂等身份`)
    assertEq(await productionCounts(db), 2, `${db.dialect}: 不得新增事实`)
    // ⑥ 残余风险登记（无 DDL 唯一约束）：直接写入一条同候选事实（绕过服务层）不被数据库拒绝
    const built = buildProductionCountConfirmation({
      candidates: [{ instanceId: 'b6-cycle-1', equipmentId: EQ, startAt: T + 60_000, countCandidate: 3 }],
      countWindow: { from: T + 1, to: T + HOUR },
      mapping: { mappingId: 'map-b6', version: 'v1', quantityPerCandidate: 2, unit: 'pcs', countSlotId: 'slot-b6', approvedBy: APPROVER, approvedAt: T + 1000 },
      confirmation: { subject: CONFIRMER, confirmedBy: CONFIRMER, confirmedAt: T + 3600_000, reason: '残余风险探针' },
      digest,
    })
    assert(built.ok && built.fact !== null, `${db.dialect}: 探针事实应可构造`)
    let accepted = false
    await withFactTransaction(db, async (tx) => {
      const write = await facts.submit(tx, { fact: built.fact as never })
      accepted = write.ok
    })
    assertEq(accepted, true, `${db.dialect}: 残余风险探针：数据库层面确实无候选身份唯一约束（已登记为 D-B6-1）`)
  }
  return '双方言：换槽位/扩大窗口/改映射数量均无法绕过防重；无重叠允许；客户端声明身份无效；并确认"无 DDL 唯一约束"残余风险客观存在'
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
  `# P010 W5-B6 验证记录（周期候选确认 → 正式 production.count · B6-R01 整改后）

- 执行时间：${new Date().toISOString()}
- 命令：\`npm run verify:p010.b6\`
- 结果：**${passed}/${results.length} 通过，${failed.length} 失败**
- 范围：\`server/src/business/cycleConfirmation.ts\`（\`CycleConfirmationService\` + \`ProcessDerivedCycleCandidateSource\` + \`CountMappingSource\` 契约）、\`server/src/process/derivedIntegrity.ts\`（P009 派生完整性权威校验，被 \`runner.ts\` 复用）
- 数据库：PG \`${REQUIRED_DB}\`（隔离 schema \`${ISO}\`，结束销毁）+ 临时 SQLite；**未触碰生产库/共享 public**
- 入口护栏：只读探测 current_database() → 严格 \`${REQUIRED_DB}\` → 才建 schema/迁移（探测 ${guard.probe}、建 schema ${guard.createSchema}、迁移 ${guard.migration}）

## B6-R01 整改要点

| 项 | 内容 | 验证 |
| --- | --- | --- |
| F01 候选摘要与来源完整性 | 复用 P009 权威算法 \`derivedIntegrity.verifyProcessDerivedRevision()\`：\`sha256Hex(canonicalStringify(payload))\` 与 \`derived_key\` 身份公式重新核验；列↔payload 一致；摘要缺失/畸形/不符/身份不符一律 fail-closed；\`runner.ts\` 改为复用同一 \`derivedKeyOf()\`（公式单一来源、行为不变） | B6-17（正向）、B6-18（10 类篡改/缺失/畸形）、B6-1（证据携带摘要） |
| F02 候选状态权威语义 | 删除宽松别名；只接受 P009 权威"可信证据"：\`lifecycle=complete\` **且** \`evaluation=ok\` **且** \`gapIntersected=false\`；\`count_candidate\` 必须正整数；引用必须是该 \`derived_key\` 的**最新 revision** | B6-19（9 类非法状态 + \`STALE_REVISION\` + 最新 revision 正例） |
| F03 防重身份边界 | \`existingConfirmedCounts()\` 改为**设备维度、不过滤窗口**；候选身份只来自事实 \`evidenceRefs\`（W4 冻结契约）；换槽位/换映射数量/扩大窗口均无法绕过；同幂等身份走重放；**残余风险**：无 DDL 候选身份唯一约束（D-B6-1，B6-20 探针实证） | B6-13、B6-20、B6-6/B6-7 |

| 组 | 编号 | 内容 | 结果 | 说明 |
| --- | --- | --- | --- | --- |
${results.map((r) => `| ${r.group} | ${r.id} | ${r.name} | ${r.ok ? 'PASS' : 'FAIL'} | ${r.detail.replace(/\|/g, '\\|')} |`).join('\n')}

## B6-0 冻结契约兼容性结论（不变）

| # | 项 | 结论 |
| --- | --- | --- |
| 1 | W4 \`confirmation.subject\` 必须 \`test:*\` | **冻结契约冲突** → 生产身份路径 BLOCKED（B6-14，决策 D-B6-3） |
| 2 | W4 \`recordedBy='system'\`+\`RULE_DERIVED\` | 与 W1 兼容（可直接组合） |
| 3 | B3 \`fact.submit\` 仅 DRAFT | B6 走 B3 内置 \`cycle.confirm\` 授权路径（未放宽提交入口） |
| 4 | 映射持久化来源 | 012/013 无映射表 → 生产默认 fail-closed（决策 D-B6-2） |
| 5 | 候选来源 | P009 \`process_derived_revision\` + 权威摘要/状态校验（R01-F01/F02 已收口） |

> 交付状态：**B6-R01 实施完成，生产契约待架构裁决**（\`B6 PARTIALLY IMPLEMENTED / CONTRACT BLOCKED\`）。
`,
  'utf8',
)

console.log(`===== P010 B6 验证 ${passed}/${results.length} 通过，${failed.length} 失败 =====`)
if (failed.length > 0) process.exitCode = 1
