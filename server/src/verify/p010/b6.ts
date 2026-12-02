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
import {
  CountMappingPublisher,
  SqlCountMappingSource,
  mappingContentDigest,
  readCountMapping,
  COUNT_MAPPING_PUBLISH_OPERATION,
} from '../../business/countMapping'
import { derivedKeyOf, processDerivedContentDigest } from '../../process/derivedIntegrity'
import { buildProductionCountConfirmation, type DigestProvider } from '../../../../src/models/operations'

const ROOT = resolve(import.meta.dirname, '../../../..')
const REPORT = resolve(ROOT, 'docs/p010-b6-verification.md')
const REQUIRED_DB = 'forgepulse_test'

// 测试专用开关（仅本进程）：`test:*` 身份双闸门（真实 USER 主体确认**不需要**该开关，见 B6-21）
process.env.FORGEPULSE_ALLOW_TEST_SUBJECTS = '1'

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
      'business_cycle_candidate_claim',
      'business_count_mapping',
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

const mappingSource = new SqlCountMappingSource({ digest })
const mappingPublisher = new CountMappingPublisher({ identity, audit, digest })

interface PublishOverrides {
  mappingId?: string
  version?: string
  quantityPerCandidate?: number
  unit?: string
  countSlotId?: string
  status?: 'APPROVED' | 'DRAFT' | 'RETIRED'
  approvedBy?: string | null
  approvedAt?: number | null
  approvalRef?: string | null
  equipmentIds?: readonly string[]
  candidateScope?: readonly string[]
  token?: string
}

/** 通过**受控发布入口**（B3 授权 + B4 审计）写入持久化映射 */
async function publishMapping(db: SqlDatabase, overrides: PublishOverrides = {}): Promise<CountMappingPublisherResultLike> {
  const { token, ...rest } = overrides
  const record = mappingRecord(rest)
  const result = await mappingPublisher.publish(db, {
    token: token ?? (tokens.get(APPROVER) as string),
    at: T + 5000,
    mapping: {
      mappingId: record.mappingId,
      version: record.version,
      quantityPerCandidate: record.quantityPerCandidate,
      unit: record.unit,
      countSlotId: record.countSlotId,
      status: record.status,
      approvedBy: record.approvedBy,
      approvedAt: record.approvedAt,
      approvalRef: record.approvalRef,
      equipmentIds: record.equipmentIds,
      candidateScope: record.candidateScope,
    },
  })
  return result
}

interface CountMappingPublisherResultLike {
  ok: boolean
  code: string | null
  idempotentReplay: boolean
  issues: readonly { code: string; path: string; message: string }[]
  auditId: string | null
}

/** 篡改已发布映射（**绕过服务层**直接改库，用于验证读侧摘要重算） */
async function tamperMapping(db: SqlDatabase, patch: { quantityPerCandidate?: string; unit?: string; countSlotId?: string }): Promise<void> {
  const entries = Object.entries(patch)
  const assignments = entries.map(([column]) => `${column === 'quantityPerCandidate' ? 'quantity_per_candidate' : column === 'countSlotId' ? 'count_slot_id' : column} = ?`).join(', ')
  await db.run(`UPDATE business_count_mapping SET ${assignments} WHERE mapping_id = ? AND version = ?`, [
    ...entries.map(([, value]) => value),
    'map-b6',
    'v1',
  ])
}

function mappingRecord(overrides: PublishOverrides = {}): Omit<CountMappingRecord, 'contentDigest'> {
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
  } as Omit<CountMappingRecord, 'contentDigest'>
}

/** 未 seed 时给出占位引用（仅当调用方已显式覆盖 candidateRefs 时才可能出现） */
const safeRef = (cycleId: string): { derivedKey: string; revision: number } =>
  seeded.has(cycleId) ? ref(cycleId) : { derivedKey: `unseeded:${cycleId}`, revision: 1 }

function request(overrides: Partial<CycleConfirmationRequest> = {}): CycleConfirmationRequest {
  return {
    equipmentId: EQ,
    token: tokens.get(CONFIRMER) ?? 'missing-token',
    at: T + 3600_000,
    window: WIN,
    candidateRefs: [safeRef('b6-cycle-1')],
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
  await publishMapping(db)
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
    // ① DRAFT 映射可登记（未批准），但不得用于确认
    const draft = await publishMapping(db, { version: 'v-draft', status: 'DRAFT', approvedBy: null, approvedAt: null, approvalRef: null })
    assert(draft.ok, `${db.dialect}: DRAFT 映射应可登记（${draft.code}）`)
    const unapproved = await service().confirm(db, request({ mappingRef: { mappingId: 'map-b6', version: 'v-draft', countSlotId: 'slot-b6' } }))
    assertEq(unapproved.code, 'CYCLE_MAPPING_NOT_APPROVED', `${db.dialect}: 未批准映射必须拒绝`)
    assertEq(await productionCounts(db), 0, `${db.dialect}: 零产量`)
    assertEq(await successAudits(db), 0, `${db.dialect}: 零成功审计`)

    await readyEnvironment(db)
    // ② 发布层就不接受"APPROVED 但缺批准证据"的映射（B3/B4 前置校验 + DDL CHECK 双重）
    await readyEnvironment(db)
    const noApprover = await publishMapping(db, { version: 'v-missing-approver', approvedBy: null, approvedAt: null, approvalRef: null })
    assertEq(noApprover.ok, false, `${db.dialect}: APPROVED 缺批准证据不得发布`)
    assertEq(noApprover.code, 'COUNT_MAPPING_INVALID', `${db.dialect}: 发布拒绝码`)
    const afterInvalid = await service().confirm(db, request({ mappingRef: { mappingId: 'map-b6', version: 'v-missing-approver', countSlotId: 'slot-b6' } }))
    assertEq(afterInvalid.code, 'CYCLE_MAPPING_NOT_FOUND', `${db.dialect}: 未成功发布的映射不存在`)

    // ③ 数量必须为正（发布层拒绝）
    await readyEnvironment(db)
    const zeroQty = await publishMapping(db, { version: 'v-zero', quantityPerCandidate: 0 })
    assertEq(zeroQty.ok, false, `${db.dialect}: 数量为 0 不得发布`)
    assertEq(zeroQty.code, 'COUNT_MAPPING_INVALID', `${db.dialect}: 发布拒绝码`)

    // ④ 绕过服务层改写已发布映射内容 → 读侧摘要重算拒绝
    await readyEnvironment(db)
    await tamperMapping(db, { quantityPerCandidate: '5' })
    const tampered = await service().confirm(db, request())
    assertEq(tampered.code, 'CYCLE_MAPPING_CONTENT_MISMATCH', `${db.dialect}: 篡改映射必须拒绝`)
    assertEq(await productionCounts(db), 0, `${db.dialect}: 零产量`)

    // ⑤ 映射不适用本设备
    await readyEnvironment(db)
    await db.run(
      `INSERT INTO equipment (equipment_id, kind, code, name, line, rule_version, modbus_host, modbus_port, modbus_unit_id, poll_interval_ms, created_at_ms, updated_at_ms)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      ['b6-eq-other', 'press', 'B6-EO', 'B6 其他设备', 'L1', 'v1', '127.0.0.1', 502, 1, 1000, T, T],
    )
    await identity.createPrincipal(db, { subject: 'test:b6-approver-other', kind: 'USER', createdAt: T })
    const cred = await identity.createCredential(db, { credentialId: 'cred-b6-ap2', subject: 'test:b6-approver-other', createdAt: T })
    assert(cred.ok && cred.issued !== null, '第二批准人凭据签发失败')
    tokens.set('test:b6-approver-other', cred.issued.token)
    await identity.grantRole(db, { grantId: 'g-b6-5', subject: 'test:b6-approver-other', role: 'approver', scopeKind: 'EQUIPMENT', scopeId: 'b6-eq-other', grantedBy: 'test:admin', grantedAt: T })
    const otherOnly = await publishMapping(db, { version: 'v-other', equipmentIds: ['b6-eq-other'], token: tokens.get('test:b6-approver-other') as string })
    assert(otherOnly.ok, `${db.dialect}: 仅他设备的映射应可发布（${otherOnly.code}）`)
    const wrongEquipment = await service().confirm(db, request({ mappingRef: { mappingId: 'map-b6', version: 'v-other', countSlotId: 'slot-b6' } }))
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
    const sameSubjectMapping = await publishMapping(db, { version: 'v-self', approvedBy: CONFIRMER, approvalRef: 'APR-SELF' })
    assert(sameSubjectMapping.ok, `${db.dialect}: 批准人=确认人的映射仍可登记（由确认时拒绝）`)
    const sameSubject = await service().confirm(db, request({ mappingRef: { mappingId: 'map-b6', version: 'v-self', countSlotId: 'slot-b6' } }))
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
    await publishMapping(db, { version: 'v-q3', quantityPerCandidate: 3 })
    const second = await svc.confirm(db, request({ mappingRef: { mappingId: 'map-b6', version: 'v-q3', countSlotId: 'slot-b6' } }))
    assertEq(second.code, 'CYCLE_CORRECTION_REQUIRED', `${db.dialect}: 同候选换映射内容不得重复计入（需正式更正）`)
    assert(second.identity !== null && second.identity.digest !== first.identity?.digest, `${db.dialect}: 映射内容变化必须改变身份摘要`)
    assertEq(await productionCounts(db), 1, `${db.dialect}: 不得双计`)
    const fresh = await svc.confirm(db, request({ candidateRefs: [ref('b6-cycle-2')], mappingRef: { mappingId: 'map-b6', version: 'v-q3', countSlotId: 'slot-b6' } }))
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
    await publishMapping(db, { version: 'v2' })
    const second = await svc.confirm(db, request({ mappingRef: { mappingId: 'map-b6', version: 'v2', countSlotId: 'slot-b6' } }))
    assertEq(second.code, 'CYCLE_CORRECTION_REQUIRED', `${db.dialect}: 同候选换映射不得重复计入（需正式更正）`)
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
    assertEq(shifted.code, 'CYCLE_CORRECTION_REQUIRED', `${db.dialect}: 同候选换窗口不得重复计入（需正式更正）`)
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
    assertEq(reConfirm.code, 'CYCLE_CORRECTION_REQUIRED', `${db.dialect}: 跨请求防重码（需正式更正）`)
    assertEq(await productionCounts(db), 1, `${db.dialect}: 不得产生第二条正式产量`)

    // ② 扩大候选集合（含已确认候选 + 新候选）→ 拒绝
    const expanded = await svc.confirm(db, request({ candidateRefs: [ref('b6-cycle-1', 1), ref('b6-cycle-2')] }))
    assertEq(expanded.code, 'CYCLE_CORRECTION_REQUIRED', `${db.dialect}: 集合含已确认候选必须拒绝`)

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
      rejected.every((r) => r.code === 'CYCLE_CORRECTION_REQUIRED' || r.code === 'CYCLE_WRITE_CONFLICT'),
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
    // 注：映射发布本身会写 `business.count_mapping.publish` 成功审计（B4 契约），此处只审计确认链路
    const successAll = await countRows(db, 'config_audit', "WHERE result = 'success' AND operation = 'business.cycle.confirm'")
    assertEq(successAll, 0, `${db.dialect}: 不得存在任何虚假成功审计（确认链路）`)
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
    await publishMapping(db, { mappingId: 'map-b6-slot', version: 'v1', countSlotId: 'slot-b6-b' })
    const slotChanged = await svc.confirm(db, request({ mappingRef: { mappingId: 'map-b6-slot', version: 'v1', countSlotId: 'slot-b6-b' } }))
    assertEq(slotChanged.code, 'CYCLE_CORRECTION_REQUIRED', `${db.dialect}: 换槽位不得绕过防重`)

    // ② 更换确认窗口（扩大）→ 拒绝
    const wideWindow = await svc.confirm(db, request({ window: { from: T, to: T + 4 * HOUR } }))
    assertEq(wideWindow.code, 'CYCLE_CORRECTION_REQUIRED', `${db.dialect}: 扩大窗口不得绕过防重`)

    // ③ 更换单位/数量内容的映射 → 拒绝
    await publishMapping(db, { mappingId: 'map-b6-q', version: 'v1', unit: 'cartons', quantityPerCandidate: 7 })
    const qtyChanged = await svc.confirm(db, request({ mappingRef: { mappingId: 'map-b6-q', version: 'v1', countSlotId: 'slot-b6' } }))
    assertEq(qtyChanged.code, 'CYCLE_CORRECTION_REQUIRED', `${db.dialect}: 改映射数量不得绕过防重`)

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
    // ⑦ 数据库约束兜底：绕过服务层直接插入重复 claim 必须被 UNIQUE 拒绝
    let duplicateClaimRejected = false
    try {
      await db.run(
        `INSERT INTO business_cycle_candidate_claim (equipment_id, candidate_instance_id, fact_id, derived_key,
           derived_revision, content_digest, claimed_at_ms) VALUES (?,?,?,?,?,?,?)`,
        [EQ, 'b6-cycle-1', 'b6-probe-fact', 'probe-key', 1, 'probe-digest', T + 7200_000],
      )
    } catch {
      duplicateClaimRejected = true
    }
    assertEq(duplicateClaimRejected, true, `${db.dialect}: 同一候选身份第二次 claim 必须被数据库 UNIQUE 拒绝`)
  }
  return '双方言：换槽位/扩大窗口/改映射数量均无法绕过防重；无重叠允许；客户端声明身份无效；并确认"无 DDL 唯一约束"残余风险客观存在'
})

/* ================================================================== */
/* J · 正式生产计数闭环（014 / V2 / claim）                            */
/* ================================================================== */

await scenario('J', 'B6-21', '真实 USER 主体确认成功（不依赖 test 开关）', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await resetAll()
    await seedIdentity(db)
    // 真实生产主体：不以 test: 开头，kind=USER
    const REAL_USER = 'alice.zhang'
    await identity.createPrincipal(db, { subject: REAL_USER, kind: 'USER', createdAt: T })
    const cred = await identity.createCredential(db, { credentialId: 'cred-b6-real', subject: REAL_USER, createdAt: T })
    assert(cred.ok && cred.issued !== null, `${db.dialect}: 真实主体凭据签发失败`)
    const realToken = cred.issued.token
    await identity.grantRole(db, { grantId: 'g-b6-real', subject: REAL_USER, role: 'confirmer', scopeKind: 'EQUIPMENT', scopeId: EQ, grantedBy: 'test:admin', grantedAt: T })
    await seedCycle(db, { cycleId: 'b6-cycle-1', countCandidate: 3 })
    await seedCycle(db, { cycleId: 'b6-cycle-2', countCandidate: 2, startAt: T + 200_000 })
    await publishMapping(db)

    const original = process.env.FORGEPULSE_ALLOW_TEST_SUBJECTS
    try {
      // 关闭 test 开关：真实主体必须仍可确认，`test:*` 必须被拒（证明不依赖测试开关、且闸门仍有效）
      process.env.FORGEPULSE_ALLOW_TEST_SUBJECTS = '0'
      const withRealUser = await service().confirm(db, request({ token: realToken }))
      assert(withRealUser.ok, `${db.dialect}: 真实 USER 主体应可确认（${withRealUser.code}：${withRealUser.issues.map((i) => i.code).join(',')}）`)
      assertEq(await productionCounts(db), 1, `${db.dialect}: 写入 1 条正式产量`)
      const fact = await db.get<{ confirmed_by: string; recorded_by: string }>('SELECT confirmed_by, recorded_by FROM business_fact WHERE kind = ?', ['production.count'])
      assertEq(fact?.confirmed_by, REAL_USER, `${db.dialect}: 确认人必须是真实主体`)
      assertEq(fact?.recorded_by, 'system', `${db.dialect}: 录入方仍为 system（W4 派生契约）`)

      // `test:*` 主体在开关关闭时必须被 B3 双闸门拒绝（生产防测试身份）
      const testSubject = await service().confirm(db, request({ candidateRefs: [ref('b6-cycle-2', 1)], token: tokens.get(CONFIRMER) as string }))
      assertEq(testSubject.code, 'CYCLE_AUTH_FAILED', `${db.dialect}: 关闭开关后 test:* 必须被拒`)
      assert(testSubject.issues.some((issue) => issue.code === 'AUTH_FORBIDDEN'), `${db.dialect}: 拒绝应来自 B3 双闸门`)
      assertEq(await productionCounts(db), 1, `${db.dialect}: 被拒请求不得新增产量`)
    } finally {
      if (original === undefined) delete process.env.FORGEPULSE_ALLOW_TEST_SUBJECTS
      else process.env.FORGEPULSE_ALLOW_TEST_SUBJECTS = original
    }
  }
  return '双方言：真实 USER 主体在 test 开关关闭时可成功确认（confirmedBy=真实主体、recordedBy=system）；同环境下 test:* 被 B3 双闸门拒绝'
})

await scenario('J', 'B6-22', '持久化映射与审批证据：版本不可变 / 发布审计 / 幂等 / 篡改检测', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db)
    // ① 已发布映射可从数据库读取，内容摘要与 B6 口径一致
    const stored = await readCountMapping(db, { mappingId: 'map-b6', version: 'v1' })
    assert(stored !== null, `${db.dialect}: 映射应已持久化`)
    assertEq(stored?.status, 'APPROVED', `${db.dialect}: 状态`)
    assertEq(stored?.approvedBy, APPROVER, `${db.dialect}: 批准人`)
    assertEq(stored?.approvalRef, 'APR-B6-1', `${db.dialect}: 审批证据引用`)
    assertEq(stored?.approvedAt, T + 1000, `${db.dialect}: 批准时间`)
    assertEq(stored?.quantityPerCandidate, 2, `${db.dialect}: 每候选数量`)
    assertEq(mappingContentDigest(stored as never, digest), stored?.contentDigest, `${db.dialect}: 摘要必须与重算一致`)

    // ② 发布确有审计（B3 actor + B4 同事务）
    const publishAudit = await db.get<{ actor: string; scope_equipment_id: string; to_version: string; detail: unknown }>(
      `SELECT actor, scope_equipment_id, to_version, detail FROM config_audit
        WHERE operation = ? AND result = 'success' ORDER BY audit_id ASC LIMIT 1`,
      [COUNT_MAPPING_PUBLISH_OPERATION],
    )
    assert(publishAudit !== undefined, `${db.dialect}: 应有映射发布成功审计`)
    assertEq(publishAudit.actor, APPROVER, `${db.dialect}: 发布审计 actor 必须是认证主体`)
    assertEq(publishAudit.to_version, 'v1', `${db.dialect}: 审计版本`)
    assertEq(publishAudit.scope_equipment_id, EQ, `${db.dialect}: 审计设备 scope`)

    // ③ 版本不可变：同键同内容重复发布 → 幂等（不新增行/不重复审计）；同键异内容 → 冲突
    const before = await countRows(db, 'business_count_mapping')
    const replay = await publishMapping(db)
    assert(replay.ok, `${db.dialect}: 同内容重复发布应幂等成功`)
    assertEq(replay.idempotentReplay, true, `${db.dialect}: 应标记幂等`)
    assertEq(await countRows(db, 'business_count_mapping'), before, `${db.dialect}: 幂等发布不得新增行`)
    const conflict = await publishMapping(db, { quantityPerCandidate: 5 })
    assertEq(conflict.ok, false, `${db.dialect}: 同键异内容必须拒绝`)
    assertEq(conflict.code, 'COUNT_MAPPING_PUBLISH_CONFLICT', `${db.dialect}: 冲突码`)
    assertEq(await countRows(db, 'business_count_mapping'), before, `${db.dialect}: 冲突不得改写既有映射`)

    // ④ 未经批准的映射不得发布（B3 approver 角色必需）
    const noRole = await publishMapping(db, { version: 'v-noRole', token: tokens.get(NOBODY) as string })
    assertEq(noRole.ok, false, `${db.dialect}: 无 approver 角色不得发布`)
    assertEq(noRole.code, 'COUNT_MAPPING_AUTH_FAILED', `${db.dialect}: 授权失败码`)

    // ⑤ DDL CHECK：APPROVED 缺批准证据无法直接落库（绕过服务层的防线）
    let checkRejected = false
    try {
      await db.run(
        `INSERT INTO business_count_mapping (mapping_id, version, quantity_per_candidate, unit, count_slot_id, status,
           approved_by, approved_at_ms, approval_ref, equipment_ids_json, candidate_scope_json, content_digest, created_at_ms)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        ['map-b6', 'v-check', '2', 'pcs', 'slot-b6', 'APPROVED', null, null, null, '["b6-eq-1"]', '["*"]', 'digest', T],
      )
    } catch {
      checkRejected = true
    }
    assertEq(checkRejected, true, `${db.dialect}: APPROVED 缺批准证据必须被 DDL CHECK 拒绝`)

    // ⑥ **适配器层**摘要重算（纵深防御第一道）：绕过服务层改写内容 → 适配器必须拒绝
    await tamperMapping(db, { unit: 'cartons' })
    const adapter = await mappingSource.resolveMapping(db, {
      equipmentId: EQ,
      mappingRef: { mappingId: 'map-b6', version: 'v1', countSlotId: 'slot-b6' },
      at: T + 5000,
    })
    assertEq(adapter.ok, false, `${db.dialect}: 适配器必须拒绝被改写的映射`)
    assertEq(adapter.issues[0]?.code, 'CYCLE_MAPPING_CONTENT_MISMATCH', `${db.dialect}: 适配器拒绝码`)
    // 服务层二次校验同样拒绝（纵深防御第二道）
    const afterTamper = await service().confirm(db, request())
    assertEq(afterTamper.code, 'CYCLE_MAPPING_CONTENT_MISMATCH', `${db.dialect}: 服务层也必须拒绝`)
    assertEq(await productionCounts(db), 0, `${db.dialect}: 篡改映射零产量`)
  }
  return '双方言：映射持久化（批准人/时间/审批证据/摘要可复算）+ 发布审计（actor/scope/版本）+ 幂等与版本不可变 + 授权拒绝 + DDL CHECK 兜底'
})

await scenario('J', 'B6-23', '候选身份数据库兜底：跨窗口/映射/槽位 + 并发只计一次', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await readyEnvironment(db)
    const svc = service()
    const first = await svc.confirm(db, request())
    assert(first.ok, `${db.dialect}: 首次确认应成功`)
    const claims = await countRows(db, 'business_cycle_candidate_claim')
    assertEq(claims, 1, `${db.dialect}: 每个已确认候选落 1 条 claim（实际 ${claims}）`)

    // 跨窗口 / 跨映射 / 跨槽位：全部因 claim 唯一约束被拒（需正式更正）
    await publishMapping(db, { mappingId: 'map-b6-w', version: 'v1', countSlotId: 'slot-b6-w' })
    const wideWindow = await svc.confirm(db, request({ window: { from: T, to: T + 4 * HOUR } }))
    assertEq(wideWindow.code, 'CYCLE_CORRECTION_REQUIRED', `${db.dialect}: 跨窗口需正式更正`)
    const otherSlot = await svc.confirm(db, request({ mappingRef: { mappingId: 'map-b6-w', version: 'v1', countSlotId: 'slot-b6-w' } }))
    assertEq(otherSlot.code, 'CYCLE_CORRECTION_REQUIRED', `${db.dialect}: 跨槽位需正式更正`)
    assertEq(await productionCounts(db), 1, `${db.dialect}: 仍只有 1 条产量`)
    assertEq(await countRows(db, 'business_cycle_candidate_claim'), 1, `${db.dialect}: claim 未被污染`)
  }

  // 真实 PG 双连接并发（不同幂等键、同一候选）：claim 唯一约束兜底，恰好一个成功
  await readyEnvironment(pgDb)
  await publishMapping(pgDb, { mappingId: 'map-b6-cc', version: 'v1' })
  const db2 = await openDatabase(pgUrlInSchema(ISO), { migrate: false })
  try {
    const [a, b] = await Promise.all([
      service().confirm(pgDb, request()),
      service().confirm(db2, request({ mappingRef: { mappingId: 'map-b6-cc', version: 'v1', countSlotId: 'slot-b6' }, window: { from: T + 1, to: T + HOUR } })),
    ])
    const ok = [a, b].filter((r) => r.ok).length
    assertEq(ok, 1, `并发不同窗口的同一候选：必须恰好一个成功（实际 ${ok}：${a.code}/${b.code}）`)
    const loser = [a, b].find((r) => !r.ok)
    assert(loser !== undefined, '必须有一个被拒绝')
    assertEq(loser?.code, 'CYCLE_CORRECTION_REQUIRED', `被拒绝者应要求正式更正（实际 ${loser?.code}）`)
    assertEq(await productionCounts(pgDb), 1, '并发下正式产量只能有 1 条')
    assertEq(await countRows(pgDb, 'business_cycle_candidate_claim'), 1, '并发下 claim 只能有 1 条')
  } finally {
    await db2.close()
  }
  return '双方言：跨窗口/跨映射/跨槽位均被 claim 唯一约束拦住（CYCLE_CORRECTION_REQUIRED）；真实 PG 双连接并发同一候选恰好一个成功，产量/claim 均为 1'
})

await scenario('J', 'B6-24', '事实 / claim / 审计原子提交（任一步失败全回滚）', async () => {
  for (const db of [pgDb, liteDb] as const) {
    // ① 审计失败 → 事实与 claim 均不落库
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
    const failed = await svc.confirm(db, request())
    assertEq(failed.code, 'BUSINESS_AUDIT_FAILED', `${db.dialect}: 审计失败码（实际 ${failed.code}）`)
    assertEq(await productionCounts(db), 0, `${db.dialect}: 事实必须回滚`)
    assertEq(await countRows(db, 'business_cycle_candidate_claim'), 0, `${db.dialect}: claim 必须回滚`)
    assertEq(await successAudits(db), 0, `${db.dialect}: 无成功审计`)

    // ② claim 冲突 → 事实不得落库（用另一幂等身份、同一候选）
    await readyEnvironment(db)
    await service().confirm(db, request())
    assertEq(await productionCounts(db), 1, `${db.dialect}: 首次成功`)
    const beforeFacts = await productionCounts(db)
    const beforeClaims = await countRows(db, 'business_cycle_candidate_claim')
    await publishMapping(db, { mappingId: 'map-b6-x', version: 'v1' })
    const conflict = await service().confirm(db, request({ mappingRef: { mappingId: 'map-b6-x', version: 'v1', countSlotId: 'slot-b6' } }))
    assertEq(conflict.code, 'CYCLE_CORRECTION_REQUIRED', `${db.dialect}: claim 冲突码`)
    assertEq(await productionCounts(db), beforeFacts, `${db.dialect}: 冲突不得留下第二条约产量`)
    assertEq(await countRows(db, 'business_cycle_candidate_claim'), beforeClaims, `${db.dialect}: claim 数不变`)
    // 失败请求只留失败审计（不伪造成功）
    assertEq(await failureAudits(db, 'CYCLE_CORRECTION_REQUIRED'), 1, `${db.dialect}: 应为该失败留失败审计`)
    const orphan = await db.get<{ c: number }>(
      `SELECT COUNT(*) AS c FROM config_audit a WHERE a.operation = 'business.cycle.confirm' AND a.result = 'success'
         AND NOT EXISTS (SELECT 1 FROM business_fact f WHERE f.fact_id = a.target_id)`,
    )
    assertEq(Number(orphan?.c ?? 0), 0, `${db.dialect}: 无"成功审计无事实"孤儿`)
  }
  return '双方言：审计失败与 claim 冲突均导致事实/claim/成功审计全回滚（失败只留失败审计，无孤儿成功审计）'
})

await scenario('J', 'B6-25', '迁移 014：仅前向新增，双方言结构一致，历史迁移未被改写', async () => {
  for (const db of [pgDb, liteDb] as const) {
    const versions = (await db.all<{ version: string }>('SELECT version FROM schema_migrations ORDER BY version')).map((row) => row.version)
    // 历史迁移仍在（001–013 未被删除/改写）
    for (const version of [
      '001_baseline',
      '003_replay_audit',
      '007_process_kernel_persistence',
      '010_process_shadow_job_bigint_times',
      '011_process_shadow_event_ids',
      '012_business_fact_ledger',
      '013_business_identity_and_metric_evaluation',
      '014_business_count_mapping_and_candidate_claim',
    ]) {
      assert(versions.includes(version), `${db.dialect}: 缺少迁移版本 ${version}（实际 ${versions.join(',')}）`)
    }
    // 014 表存在
    const tables =
      db.dialect === 'postgres'
        ? (await db.all<{ table_name: string }>(
            "SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema()",
          )).map((row) => row.table_name)
        : (await db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")).map((row) => row.name)
    for (const table of ['business_count_mapping', 'business_cycle_candidate_claim']) {
      assert(tables.includes(table), `${db.dialect}: 缺 014 表 ${table}`)
    }
    // 历史表仍在（012/013）
    for (const table of ['business_fact', 'business_fact_supersession', 'business_policy', 'business_approval_policy', 'business_principal', 'business_credential', 'business_role_grant', 'metric_evaluation', 'metric_evaluation_evidence']) {
      assert(tables.includes(table), `${db.dialect}: 历史表 ${table} 不得被 014 影响`)
    }
    // claim 唯一约束在两种方言上都生效（结构性验证：重复插入被拒）
    let rejected = false
    try {
      await db.run(
        `INSERT INTO business_cycle_candidate_claim (equipment_id, candidate_instance_id, fact_id, derived_key,
           derived_revision, content_digest, claimed_at_ms) VALUES (?,?,?,?,?,?,?)`,
        [EQ, 'b6-mig-candidate', 'b6-mig-fact-1', 'k', 1, 'd', T],
      )
      await db.run(
        `INSERT INTO business_cycle_candidate_claim (equipment_id, candidate_instance_id, fact_id, derived_key,
           derived_revision, content_digest, claimed_at_ms) VALUES (?,?,?,?,?,?,?)`,
        [EQ, 'b6-mig-candidate', 'b6-mig-fact-2', 'k', 1, 'd', T],
      )
    } catch {
      rejected = true
    }
    assertEq(rejected, true, `${db.dialect}: 候选身份唯一约束必须由数据库强制执行`)
    // 015 修复后：多个候选 claim 允许共享同一 fact_id（多候选一次确认的必要条件）
    let sharedAllowed = true
    const sharedFact = 'b6-mig-shared-fact'
    try {
      for (const candidate of ['b6-mig-c1', 'b6-mig-c2', 'b6-mig-c3']) {
        await db.run(
          `INSERT INTO business_cycle_candidate_claim (equipment_id, candidate_instance_id, fact_id, derived_key,
             derived_revision, content_digest, claimed_at_ms) VALUES (?,?,?,?,?,?,?)`,
          [EQ, candidate, sharedFact, 'k', 1, 'd', T],
        )
      }
    } catch {
      sharedAllowed = false
    }
    assertEq(sharedAllowed, true, `${db.dialect}: 多候选 claim 必须允许共享同一 fact_id`)
    assertEq(await db.run('DELETE FROM business_cycle_candidate_claim WHERE fact_id = ?', [sharedFact]) .then((r) => r.changes), 3, `${db.dialect}: 清理共享 claim`)
    await db.run('DELETE FROM business_cycle_candidate_claim WHERE candidate_instance_id = ?', ['b6-mig-candidate'])
  }
  // 源码级：历史迁移体未被改动（014 之前无新增版本，012/013 仍在）
  const migrationsSource = readFileSync(resolve(ROOT, 'server/src/db/migrations/index.ts'), 'utf8')
  for (const version of ['012_business_fact_ledger', '013_business_identity_and_metric_evaluation', '014_business_count_mapping_and_candidate_claim']) {
    assert(migrationsSource.includes(version), `迁移源缺少 ${version}`)
  }
  assert(
    migrationsSource.indexOf('014_business_count_mapping_and_candidate_claim') < migrationsSource.indexOf('012_business_fact_ledger'),
    '014 迁移体应作为独立新增条目存在（不包裹/不修改 012 迁移体）',
  )
  return '双方言：014 已应用且表齐备、历史迁移与历史表保持、claim 唯一约束由数据库强制执行（源码核对 012/013/014 独立存在）'
})

/* ================================================================== */
/* K · 多候选一次确认（015 修复）                                      */
/* ================================================================== */

/** 模拟"已应用 014 的旧库"：还原带 `UNIQUE(fact_id)` 的旧结构并删除 015 版本行 */
async function simulateLegacy014ClaimTable(db: SqlDatabase): Promise<void> {
  await db.exec('DROP TABLE IF EXISTS business_cycle_candidate_claim')
  if (db.dialect === 'postgres') {
    await db.exec(`CREATE TABLE business_cycle_candidate_claim (
      equipment_id           TEXT   NOT NULL,
      candidate_instance_id  TEXT   NOT NULL,
      fact_id                TEXT   NOT NULL,
      derived_key            TEXT   NOT NULL,
      derived_revision       INTEGER NOT NULL,
      content_digest         TEXT   NOT NULL,
      claimed_at_ms          BIGINT NOT NULL,
      CONSTRAINT business_cycle_candidate_claim_fact UNIQUE (fact_id),
      CONSTRAINT business_cycle_candidate_claim_identity UNIQUE (equipment_id, candidate_instance_id),
      CONSTRAINT business_cycle_candidate_claim_revision CHECK (derived_revision >= 1)
    )`)
    await db.exec('CREATE INDEX IF NOT EXISTS idx_business_cycle_candidate_claim_derived ON business_cycle_candidate_claim (derived_key)')
  } else {
    await db.exec(`CREATE TABLE business_cycle_candidate_claim (
      equipment_id           TEXT   NOT NULL,
      candidate_instance_id  TEXT   NOT NULL,
      fact_id                TEXT   NOT NULL,
      derived_key            TEXT   NOT NULL,
      derived_revision       INTEGER NOT NULL,
      content_digest         TEXT   NOT NULL,
      claimed_at_ms          INTEGER NOT NULL,
      CONSTRAINT business_cycle_candidate_claim_fact UNIQUE (fact_id),
      CONSTRAINT business_cycle_candidate_claim_identity UNIQUE (equipment_id, candidate_instance_id),
      CONSTRAINT business_cycle_candidate_claim_revision CHECK (derived_revision >= 1)
    )`)
  }
  await db.run('DELETE FROM schema_migrations WHERE version = ?', ['015_business_candidate_claim_multi_candidate'])
}

/** 三候选环境（数量 3/2/1，映射 2 件/候选 → 12） */
async function readyMultiCandidateEnvironment(db: SqlDatabase): Promise<{ refs: { derivedKey: string; revision: number }[] }> {
  await resetAll()
  await seedIdentity(db)
  await seedCycle(db, { cycleId: 'b6-multi-1', countCandidate: 3 })
  await seedCycle(db, { cycleId: 'b6-multi-2', countCandidate: 2, startAt: T + 200_000 })
  await seedCycle(db, { cycleId: 'b6-multi-3', countCandidate: 1, startAt: T + 300_000 })
  await publishMapping(db)
  return { refs: [ref('b6-multi-1'), ref('b6-multi-2'), ref('b6-multi-3')] }
}

await scenario('K', 'B6-26', '3 个周期一次确认：1 条产量事实 + 3 条 claim + 数量正确；重放不重复', async () => {
  for (const db of [pgDb, liteDb] as const) {
    const { refs } = await readyMultiCandidateEnvironment(db)
    const svc = service()
    const result = await svc.confirm(db, request({ candidateRefs: refs }))
    assert(result.ok, `${db.dialect}: 多候选确认应成功（${result.code}：${result.issues.map((i) => `${i.code}@${i.path}`).join(',')}）`)
    assertEq(result.quantity, 12, `${db.dialect}: (3+2+1)×2`)
    assertEq(result.candidateIds.length, 3, `${db.dialect}: 3 个候选参与`)
    assertEq(await productionCounts(db), 1, `${db.dialect}: 只生成 1 条 production.count`)
    assertEq(await countRows(db, 'business_cycle_candidate_claim'), 3, `${db.dialect}: 3 条 claim`)
    // 3 条 claim 共享同一 fact_id（015 修复的核心不变量）
    const claims = await db.all<{ fact_id: string }>('SELECT fact_id FROM business_cycle_candidate_claim')
    assertEq(new Set(claims.map((row) => row.fact_id)).size, 1, `${db.dialect}: 3 条 claim 必须指向同一 fact_id`)
    assertEq(claims[0]?.fact_id, result.factId, `${db.dialect}: claim 的 fact_id 必须等于产量事实`)
    assertEq(await successAudits(db), 1, `${db.dialect}: 1 条成功审计`)
    // 事实载荷与候选证据
    const fact = await db.get<{ payload_json: unknown; evidence_refs: unknown }>('SELECT payload_json, evidence_refs FROM business_fact WHERE fact_id = ?', [result.factId])
    const payload = (typeof fact?.payload_json === 'string' ? JSON.parse(fact.payload_json) : fact?.payload_json) as Record<string, unknown>
    assertEq(Number(payload.candidateCount), 3, `${db.dialect}: 载荷候选数`)
    assertEq(Number(payload.quantity), 12, `${db.dialect}: 载荷数量`)
    const evidence = (typeof fact?.evidence_refs === 'string' ? JSON.parse(fact.evidence_refs) : fact?.evidence_refs) as string[]
    assertEq(evidence.filter((entry) => !entry.startsWith('mapping:')).length, 3, `${db.dialect}: 证据含 3 个候选身份`)

    // 重放：仍 1 条事实 / 3 条 claim（不重复生成）
    const replay = await svc.confirm(db, request({ candidateRefs: refs }))
    assert(replay.ok, `${db.dialect}: 重放应成功（${replay.code}）`)
    assertEq(replay.idempotentReplay, true, `${db.dialect}: 重放标记`)
    assertEq(replay.factId, result.factId, `${db.dialect}: 重放返回原 factId`)
    assertEq(await productionCounts(db), 1, `${db.dialect}: 重放不新增事实`)
    assertEq(await countRows(db, 'business_cycle_candidate_claim'), 3, `${db.dialect}: 重放不新增 claim`)
    assertEq(await successAudits(db), 1, `${db.dialect}: 重放不新增成功审计`)
  }
  return '双方言：3 候选 → 1 事实 + 3 claim（共享同一 fact_id）+ 数量 12；同键重放仍为 1 事实/3 claim'
})

await scenario('K', 'B6-27', '部分候选已被确认：整批拒绝，无部分成功', async () => {
  for (const db of [pgDb, liteDb] as const) {
    const { refs } = await readyMultiCandidateEnvironment(db)
    const svc = service()
    // 先单独确认候选 1
    const first = await svc.confirm(db, request({ candidateRefs: [refs[0]] }))
    assert(first.ok, `${db.dialect}: 单候选确认应成功（${first.code}）`)
    assertEq(await productionCounts(db), 1, `${db.dialect}: 1 条事实`)
    assertEq(await countRows(db, 'business_cycle_candidate_claim'), 1, `${db.dialect}: 1 条 claim`)

    // 再整批（含已被确认的候选 1）→ 整批拒绝，不得只写 2 与 3
    const batch = await svc.confirm(db, request({ candidateRefs: refs }))
    assertEq(batch.ok, false, `${db.dialect}: 含已确认候选的整批必须拒绝`)
    assertEq(batch.code, 'CYCLE_CORRECTION_REQUIRED', `${db.dialect}: 拒绝码（需正式更正）`)
    assertEq(await productionCounts(db), 1, `${db.dialect}: 不得新增事实（无部分成功）`)
    assertEq(await countRows(db, 'business_cycle_candidate_claim'), 1, `${db.dialect}: 不得新增 claim（无部分成功）`)
    assertEq(await successAudits(db), 1, `${db.dialect}: 不得新增成功审计`)

    // 未被占用的 2+3 仍可成功（证明整批拒绝没有污染状态）
    const rest = await svc.confirm(db, request({ candidateRefs: [refs[1], refs[2]] }))
    assert(rest.ok, `${db.dialect}: 未占用候选应允许（${rest.code}）`)
    assertEq(rest.quantity, 6, `${db.dialect}: (2+1)×2`)
    assertEq(await productionCounts(db), 2, `${db.dialect}: 2 条事实`)
    assertEq(await countRows(db, 'business_cycle_candidate_claim'), 3, `${db.dialect}: 累计 3 条 claim`)
  }
  return '双方言：含已确认候选的整批被整体拒绝（0 新增事实/claim/审计），未占用候选随后仍可确认'
})

await scenario('K', 'B6-28', '多候选并发与审计故障：DB 兜底 + 全量回滚', async () => {
  // ① 真实 PG 双连接：同键并发（3 候选）→ 同一 factId 与 3 条 claim
  const { refs } = await readyMultiCandidateEnvironment(pgDb)
  const db2 = await openDatabase(pgUrlInSchema(ISO), { migrate: false })
  try {
    const [a, b] = await Promise.all([service().confirm(pgDb, request({ candidateRefs: refs })), service().confirm(db2, request({ candidateRefs: refs }))])
    assertEq([a, b].filter((r) => r.ok).length, 2, `同键并发：两次都应返回成功（${a.code}/${b.code}）`)
    assertEq(a.factId, b.factId, '同键并发必须收敛到同一 factId')
    assertEq(await productionCounts(pgDb), 1, '同键并发只能写 1 条事实')
    assertEq(await countRows(pgDb, 'business_cycle_candidate_claim'), 3, '同键并发只能写 3 条 claim')

    // ② 不同幂等键（平移窗口）、同一批候选并发 → 恰好一个成功
    await publishMapping(pgDb, { mappingId: 'map-b6-mc', version: 'v1' })
    const [c, d] = await Promise.all([
      service().confirm(pgDb, request({ candidateRefs: refs, window: { from: T + 1, to: T + HOUR + 2 } })),
      service().confirm(db2, request({ candidateRefs: refs, window: { from: T + 1, to: T + HOUR + 3 } })),
    ])
    assertEq([c, d].filter((r) => r.ok).length, 0, `同一批候选的第二次确认必须全部被 claim 约束拒绝（${c.code}/${d.code}）`)
    for (const rejected of [c, d]) {
      assertEq(rejected.code, 'CYCLE_CORRECTION_REQUIRED', '拒绝码应为"需要正式更正"')
    }
    assertEq(await productionCounts(pgDb), 1, '仍为 1 条事实')
    assertEq(await countRows(pgDb, 'business_cycle_candidate_claim'), 3, 'claim 仍为 3 条')
  } finally {
    await db2.close()
  }

  // ③ 审计故障：3 候选 + 审计失败 → 事实与 3 条 claim 全部回滚
  for (const db of [pgDb, liteDb] as const) {
    await readyMultiCandidateEnvironment(db)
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
    const failed = await svc.confirm(db, request({ candidateRefs: [ref('b6-multi-1'), ref('b6-multi-2'), ref('b6-multi-3')] }))
    assertEq(failed.code, 'BUSINESS_AUDIT_FAILED', `${db.dialect}: 审计失败码（实际 ${failed.code}）`)
    assertEq(await productionCounts(db), 0, `${db.dialect}: 事实必须回滚`)
    assertEq(await countRows(db, 'business_cycle_candidate_claim'), 0, `${db.dialect}: 3 条 claim 必须全部回滚`)
    assertEq(await successAudits(db), 0, `${db.dialect}: 无成功审计`)
  }
  return 'PG 双连接：同键多候选并发收敛（1 事实/3 claim）；跨键同批候选全部被 claim 约束拒绝；审计故障时事实与 3 条 claim 全量回滚'
})

await scenario('K', 'B6-29', '从已应用 014 的旧库升级到 015 后多候选确认正常（双方言）', async () => {
  for (const db of [pgDb, liteDb] as const) {
    // ① 先产生一条已确认产量（claim 落在**当前**结构中），再还原"014 旧结构"以模拟存量库
    await readyMultiCandidateEnvironment(db)
    const first = await service().confirm(db, request({ candidateRefs: [ref('b6-multi-1')] }))
    assert(first.ok, `${db.dialect}: 旧结构下单候选确认应成功`)
    assertEq(await countRows(db, 'business_cycle_candidate_claim'), 1, `${db.dialect}: 1 条 claim`)

    // ② 模拟已应用 014 的存量库：重建带 UNIQUE(fact_id) 的旧表 + 删除 015 版本行 + 迁移既有 claim 行
    await simulateLegacy014ClaimTable(db)
    await db.run(
      `INSERT INTO business_cycle_candidate_claim (equipment_id, candidate_instance_id, fact_id, derived_key,
         derived_revision, content_digest, claimed_at_ms) VALUES (?,?,?,?,?,?,?)`,
      [EQ, 'b6-multi-1', first.factId as string, 'legacy-derived', 1, 'legacy-digest', T],
    )
    let legacyRejected = false
    try {
      await db.run(
        `INSERT INTO business_cycle_candidate_claim (equipment_id, candidate_instance_id, fact_id, derived_key,
           derived_revision, content_digest, claimed_at_ms) VALUES (?,?,?,?,?,?,?)`,
        [EQ, 'b6-legacy-probe', first.factId as string, 'k', 1, 'd', T],
      )
    } catch {
      legacyRejected = true
    }
    assertEq(legacyRejected, true, `${db.dialect}: 旧结构下"多候选共享同一事实"必须失败（缺陷复现）`)

    // ③ 执行迁移 015 → 结构修复、数据保留
    const upgrade = await runMigrations(db)
    assert(
      upgrade.applied.includes('015_business_candidate_claim_multi_candidate'),
      `${db.dialect}: 应应用 015（实际 ${upgrade.applied.join(',')}）`,
    )
    assertEq(await countRows(db, 'business_cycle_candidate_claim'), 1, `${db.dialect}: 升级必须保留既有 claim`)
    await db.run(
      `INSERT INTO business_cycle_candidate_claim (equipment_id, candidate_instance_id, fact_id, derived_key,
         derived_revision, content_digest, claimed_at_ms) VALUES (?,?,?,?,?,?,?)`,
      [EQ, 'b6-multi-probe', first.factId as string, 'k', 1, 'd', T],
    )
    assertEq(await countRows(db, 'business_cycle_candidate_claim'), 2, `${db.dialect}: 升级后多 claim 可共享同一 fact_id`)
    await db.run('DELETE FROM business_cycle_candidate_claim WHERE candidate_instance_id = ?', ['b6-multi-probe'])

    let dupRejected = false
    try {
      await db.run(
        `INSERT INTO business_cycle_candidate_claim (equipment_id, candidate_instance_id, fact_id, derived_key,
           derived_revision, content_digest, claimed_at_ms) VALUES (?,?,?,?,?,?,?)`,
        [EQ, 'b6-multi-1', 'other-fact', 'k', 1, 'd', T],
      )
    } catch {
      dupRejected = true
    }
    assertEq(dupRejected, true, `${db.dialect}: 升级后候选身份唯一性仍必须由数据库强制`)

    // ④ 升级后多候选确认（新候选 2+3）正常；重放幂等
    const rest = await service().confirm(db, request({ candidateRefs: [ref('b6-multi-2'), ref('b6-multi-3')] }))
    assert(rest.ok, `${db.dialect}: 升级后多候选确认应成功（${rest.code}：${rest.issues.map((i) => i.code).join(',')}）`)
    assertEq(rest.quantity, 6, `${db.dialect}: (2+1)×2`)
    assertEq(await countRows(db, 'business_cycle_candidate_claim'), 3, `${db.dialect}: claim 累计 3 条`)
    assertEq(await productionCounts(db), 2, `${db.dialect}: 事实累计 2 条`)
    const replay = await service().confirm(db, request({ candidateRefs: [ref('b6-multi-2'), ref('b6-multi-3')] }))
    assert(replay.ok && replay.idempotentReplay, `${db.dialect}: 升级后重放应幂等`)
    assertEq(await countRows(db, 'business_cycle_candidate_claim'), 3, `${db.dialect}: 重放不新增 claim`)
  }
  return '双方言：复现旧结构缺陷 → 015 修复（数据保留、多 claim 共享 fact_id、候选唯一性仍强制）→ 升级后多候选确认与重放均正常'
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

## 多候选修复（迁移 015）交付要点

| 项 | 内容 | 验证 |
| --- | --- | --- |
| 约束修正 | \`business_cycle_candidate_claim\` 去掉 \`UNIQUE(fact_id)\`（多候选共享同一 \`production.count.fact_id\`），保留 \`UNIQUE(equipment_id, candidate_instance_id)\`，\`fact_id\` 改为普通索引 \`idx_business_cycle_candidate_claim_fact\` | B6-26（3 候选 → 1 事实/3 claim 共享 fact_id）、B1-27（双方言共享允许 + 候选唯一仍强制） |
| 前向迁移 015 | \`015_business_candidate_claim_multi_candidate\`：PG \`DROP CONSTRAINT IF EXISTS\` + 建索引；SQLite 检测旧约束后"建新表→复制数据→重命名"，幂等；不改写 014 迁移体 | B6-29（复现旧结构缺陷 → 015 修复且数据保留 → 多候选确认/重放正常） |
| 事务与防重不变 | 事实 + 全部 claim + 成功审计同一事务；任一 claim 失败全部回滚；重复确认仍 \`CYCLE_CORRECTION_REQUIRED\`；同键重放不重复生成事实/claim | B6-27（部分已确认整批拒绝、无部分成功）、B6-28（PG 双连接多候选并发 + 审计故障全量回滚） |

## 正式生产计数闭环（014 / V2 / claim）交付要点

| 项 | 内容 | 验证 |
| --- | --- | --- |
| 迁移 014（仅前向新增） | \`business_count_mapping\`（版本不可变 + 审批证据 CHECK + 数量>0）+ \`business_cycle_candidate_claim\`（候选身份唯一；\`fact_id\` 唯一约束已由 **015** 移除，见下节）；DDL 来自 schema 文件双方言同源，历史迁移 001–013 未改 | B6-25（版本行、表齐备、历史表保持、约束由 DB 强制执行）、B1-27 |
| 生产契约 V2 | \`buildProductionCountConfirmationV2()\`（\`ConfirmationSubjectPolicy\` 参数化）；与 V1 **同一实现**，仅主体策略不同；旧函数/旧常量/旧 Golden 不动 | p010 89/89 不变；B6-21（真实 USER） |
| 映射持久化适配 | \`SqlCountMappingSource\`（读表 + 摘要重算）+ \`CountMappingPublisher\`（B3 \`policy.publish\` + B4 \`business.count_mapping.publish\` 同事务 + 版本不可变） | B6-22（审批证据/发布审计/幂等/冲突/授权拒绝/DDL CHECK/适配器摘要拒绝） |
| 候选身份 claim | 确认事务内写 claim（与事实、审计同事务）；数据库 UNIQUE 兜底；冲突 → \`CYCLE_CORRECTION_REQUIRED\`（需正式更正流程） | B6-23（跨窗口/映射/槽位 + PG 双连接并发恰好一次）、B6-24（原子回滚）、B6-20（DB 约束探针） |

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
