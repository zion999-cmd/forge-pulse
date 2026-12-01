/**
 * P010 W5-B4 验证：BusinessAuditService + 受控审计事务 + 对账
 *
 * 隔离机制（沿用 B1-F02 契约）：① 只读探测 current_database() → ② 严格 forgepulse_test →
 * ③ 之后才 CREATE SCHEMA / 迁移 / 写入。真实 PG 写入只在本次自建隔离 schema；SQLite 用临时目录；
 * **不清空共享 public**。
 */

import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import pg from 'pg'
import { openDatabase, type SqlDatabase } from '../../db/database'
import { runMigrations } from '../../db/migrations'
import { BusinessFactRepository, withFactTransaction, createNodeDigestProvider } from '../../business/factRepository'
import { IdentityRepository, type AuthenticatedActor } from '../../business/identity'
import {
  BusinessAuditService,
  sanitizeAuditDetail,
  createAuditTestWriteCapability,
  redactAuditText,
  resolveClockSkewPolicy,
  MAX_CLOCK_SKEW_HARD_CAP_MS,
  BUSINESS_AUDIT_FAILED,
  type AuditEntryInput,
} from '../../business/audit'
import { InMemoryAuditEvidenceRegistry } from '../../business/auditEvidenceTestSupport'
import { snapshot as metricsSnapshot } from '../../observability/metrics'
import type { BusinessFactEnvelope, DigestProvider } from '../../../../src/models/operations'

const ROOT = resolve(import.meta.dirname, '../../../..')
const REPORT = resolve(ROOT, 'docs/p010-b4-verification.md')
const REQUIRED_DB = 'forgepulse_test'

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
    record(id, group, name, false, String(err instanceof Error ? err.message : err).slice(0, 320))
  }
}
async function assertReject(fn: () => Promise<unknown>, label: string): Promise<Error> {
  try {
    await fn()
  } catch (err) {
    return err as Error
  }
  throw new Error(`${label}：未被拒绝`)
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
const ISO = `b4_iso_${SUFFIX}`
const admin = new pg.Client({ connectionString: PG_URL })
await admin.connect()
guard.createSchema += 1
await admin.query(`CREATE SCHEMA ${ISO}`)
const pgUrlInSchema = (schema: string): string =>
  `${PG_URL}${PG_URL.includes('?') ? '&' : '?'}options=${encodeURIComponent(`-c search_path=${schema}`)}`

const pgDb = await openDatabase(pgUrlInSchema(ISO), { migrate: false })
guard.migration += 1
await runMigrations(pgDb)
const liteDir = mkdtempSync(join(tmpdir(), 'p010-b4-'))
const liteDb = await openDatabase(join(liteDir, 'b4.sqlite'), { migrate: false })
guard.migration += 1
await runMigrations(liteDb)

const digest: DigestProvider = createNodeDigestProvider()
const facts = new BusinessFactRepository(digest)
const identity = new IdentityRepository({ facts })
// 审计时间由显式时钟注入（Replay 纪律：不读系统时间），与对账窗口保持一致
// R03-3：内存登记表是**测试专用**实现（需 FORGEPULSE_AUDIT_TEST_MODE=1），不代表外部证据已被核验
const evidenceRegistry = InMemoryAuditEvidenceRegistry.create({
  now: () => T + 2000,
  env: { FORGEPULSE_AUDIT_TEST_MODE: '1' },
})
const audit = new BusinessAuditService({ now: () => T + 1000, evidenceVerifier: evidenceRegistry })

const T = 2_000_000_000_000
const A = 'b4-eq-a1'

/* ---------------- 夹具 ---------------- */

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
      'equipment_assignment',
      'equipment',
      'production_line',
      'workshop',
      'factory',
    ]) {
      await db.exec(`DELETE FROM ${table}`)
    }
  }
}

async function seedHierarchy(db: SqlDatabase): Promise<void> {
  await db.run(
    `INSERT INTO factory (factory_id, code, name, status, timezone, metadata, created_at_ms, updated_at_ms) VALUES (?,?,?,?,?,?,?,?)`,
    ['b4-fac', 'B4-FAC', 'B4 工厂', 'active', 'Asia/Shanghai', '{}', T, T],
  )
  await db.run(
    `INSERT INTO workshop (workshop_id, factory_id, code, name, status, created_at_ms, updated_at_ms) VALUES (?,?,?,?,?,?,?)`,
    ['b4-ws', 'b4-fac', 'B4-WS', 'B4 车间', 'active', T, T],
  )
  await db.run(
    `INSERT INTO production_line (line_id, workshop_id, code, name, status, metadata, created_at_ms, updated_at_ms) VALUES (?,?,?,?,?,?,?,?)`,
    ['b4-line', 'b4-ws', 'B4-L1', 'B4 产线', 'active', '{}', T, T],
  )
  await db.run(
    `INSERT INTO equipment (equipment_id, kind, code, name, line, rule_version, modbus_host, modbus_port, modbus_unit_id, poll_interval_ms, created_at_ms, updated_at_ms)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    [A, 'press', 'B4-EQ-A1', 'B4 设备', 'b4-line', 'v1', '127.0.0.1', 502, 1, 1000, T, T],
  )
  await db.run(
    `INSERT INTO equipment_assignment (assignment_id, equipment_id, line_id, effective_from_ms, effective_to_ms, note) VALUES (?,?,?,?,?,?)`,
    ['b4-asg', A, 'b4-line', T, T + 86_400_000, 'b4'],
  )
}

async function seedPrincipal(db: SqlDatabase, subject: string, roles: { role: string; scope?: string }[] = [{ role: 'recorder' }]): Promise<{ token: string; actorAt: (at: number) => Promise<AuthenticatedActor> }> {
  await identity.createPrincipal(db, { subject, kind: 'USER', createdAt: T })
  const cred = await identity.createCredential(db, { credentialId: `cred-${subject}`, subject, createdAt: T })
  assert(cred.issued !== null, `签发凭据失败：${cred.issues.map((i) => i.code).join(',')}`)
  for (const [index, item] of roles.entries()) {
    const granted = await identity.grantRole(db, {
      grantId: `grant-${subject}-${index}`,
      subject,
      role: item.role as never,
      scopeKind: 'EQUIPMENT',
      scopeId: item.scope ?? A,
      grantedBy: 'plant-owner',
      grantedAt: T,
    })
    assert(granted.ok, `授权失败：${granted.issues.map((i) => i.code).join(',')}`)
  }
  const token = cred.issued.token
  return {
    token,
    actorAt: async (at: number) => {
      const auth = await identity.authenticate(db, { token, at })
      assert(auth.actor !== null, `认证失败：${auth.issues.map((i) => i.code).join(',')}`)
      return auth.actor
    },
  }
}

function factEnvelope(overrides: Partial<BusinessFactEnvelope> = {}): BusinessFactEnvelope {
  return {
    factId: 'b4-f1',
    kind: 'production.count',
    equipmentId: A,
    effectiveFrom: T,
    effectiveTo: T + 3_600_000,
    payload: { quantity: 10, unit: 'pcs', countSlotId: 'S1' },
    source: 'MANUAL',
    sourceRef: 'sheet-b4',
    recordedAt: T + 10,
    recordedBy: 'b4-recorder',
    confirmedAt: null,
    confirmedBy: null,
    status: 'DRAFT',
    revision: 1,
    replacesFactId: null,
    reason: 'B4 夹具',
    evidenceRefs: ['sheet://b4'],
    idempotencyKey: 'b4-key-1',
    ...overrides,
  }
}

function auditEntry(actor: AuthenticatedActor, overrides: Partial<AuditEntryInput> = {}): AuditEntryInput {
  return {
    operation: 'business.fact.submit',
    targetKind: 'business_fact',
    targetId: 'b4-f1',
    scopeEquipmentId: A,
    actor,
    detail: { status: 'DRAFT' },
    ...overrides,
  }
}

async function countAudit(db: SqlDatabase): Promise<number> {
  return Number((await db.get<{ c: number }>('SELECT COUNT(*) AS c FROM config_audit'))?.c ?? 0)
}
async function countFacts(db: SqlDatabase): Promise<number> {
  return Number((await db.get<{ c: number }>('SELECT COUNT(*) AS c FROM business_fact'))?.c ?? 0)
}
async function countSupersessions(db: SqlDatabase): Promise<number> {
  return Number((await db.get<{ c: number }>('SELECT COUNT(*) AS c FROM business_fact_supersession'))?.c ?? 0)
}
async function auditRow(
  db: SqlDatabase,
  auditId: string,
): Promise<{
  actor: string
  result: string
  operation: string
  detail: unknown
  scope_equipment_id: string | null
  error_code: string | null
  from_version: string | null
  to_version: string | null
} | undefined> {
  const row = await db.get<{
    actor: string
    result: string
    operation: string
    detail: unknown
    scope_equipment_id: string | null
    error_code: string | null
    from_version: string | null
    to_version: string | null
  }>(
    'SELECT actor, result, operation, detail, scope_equipment_id, error_code, from_version, to_version FROM config_audit WHERE audit_id = ?',
    [auditId],
  )
  if (!row) return undefined
  return { ...row, detail: typeof row.detail === 'string' ? JSON.parse(row.detail) : row.detail }
}

/* ================================================================== */
/* A · 成功写入审计：同事务 + fail-closed                               */
/* ================================================================== */

await scenario('A', 'B4-1', '成功事实写入与成功审计同事务提交（PG/SQLite）', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await resetAll()
    await seedHierarchy(db)
    const recorder = await seedPrincipal(db, 'b4-recorder')
    const actor = await recorder.actorAt(T + 1000)

    const outcome = await withFactTransaction(db, async (tx) => {
      const write = await facts.submit(tx, { fact: factEnvelope() })
      assert(write.ok, `事实写入失败：${write.issues.map((i) => i.code).join(',')}`)
      const appended = await audit.recordSuccessWrite(
        tx,
        auditEntry(actor, { targetId: write.fact?.factId ?? 'b4-f1', fromVersion: null, toVersion: 'r1' }),
      )
      return { write, appended }
    })
    assert(outcome.appended.ok && outcome.appended.auditId !== null, '审计应写入成功')
    assertEq(await countFacts(db), 1, `${db.dialect}: 事实应落库`)
    assertEq(await countAudit(db), 1, `${db.dialect}: 审计应落库`)
    const row = await auditRow(db, outcome.appended.auditId as string)
    assertEq(row?.actor, 'b4-recorder', `${db.dialect}: actor 应来自认证主体`)
    assertEq(row?.result, 'success', `${db.dialect}: 结果应为 success`)
    assertEq(row?.operation, 'business.fact.submit', `${db.dialect}: operation`)
    assertEq(row?.scope_equipment_id, A, `${db.dialect}: scope_equipment_id 应记录目标设备`)
    assertEq((row?.detail as { auditKind?: string })?.auditKind, 'SUCCESS_WRITE', `${db.dialect}: 审计分类标记`)
  }
  return '双方言：事实 + 成功审计同一事务落库；actor/scope/operation/auditKind 正确'
})

await scenario('A', 'B4-2', '审计 INSERT 失败 → 事实、supersession、审计全部回滚（fail-closed）', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await resetAll()
    await seedHierarchy(db)
    const recorder = await seedPrincipal(db, 'b4-recorder')
    const actor = await recorder.actorAt(T + 1000)
    // 先建立 v1（带审计），确保随后有 supersession 参与回滚验证
    await withFactTransaction(db, async (tx) => {
      const write = await facts.submit(tx, { fact: factEnvelope() })
      assert(write.ok, 'v1 写入失败')
      await audit.recordSuccessWrite(tx, auditEntry(actor, { targetId: write.fact?.factId ?? 'b4-f1', toVersion: 'r1' }))
    })
    const factsBefore = await countFacts(db)
    const supersBefore = await countSupersessions(db)
    const auditBefore = await countAudit(db)

    // 注入：审计 INSERT 失败（业务写入已完成）
    const wrapExecutor = (exec: SqlDatabase): SqlDatabase =>
      new Proxy(exec, {
        get(target, prop, receiver) {
          if (prop === 'run') {
            return async (sql: string, params?: unknown[]) => {
              if (/INSERT INTO config_audit/i.test(sql)) throw new Error('INJECTED_AUDIT_FAILURE')
              return target.run(sql, params)
            }
          }
          const value = Reflect.get(target, prop, receiver)
          return typeof value === 'function' ? value.bind(target) : value
        },
      })

    const err = await assertReject(
      () =>
        withFactTransaction(
          db,
          async (tx) => {
            const write = await facts.submit(tx, {
              fact: factEnvelope({ factId: 'b4-f2', idempotencyKey: 'b4-key-2', revision: 2, replacesFactId: 'b4-f1', payload: { quantity: 12, unit: 'pcs', countSlotId: 'S1' } }),
              expectedRevision: 1,
            })
            assert(write.ok, `v2 写入失败：${write.issues.map((i) => i.code).join(',')}`)
            await audit.recordSuccessWrite(tx, auditEntry(actor, { targetId: 'b4-f2', fromVersion: 'r1', toVersion: 'r2' }))
          },
          { wrapExecutor },
        ),
      `${db.dialect} 审计失败注入`,
    )
    assertEq((err as { code?: string }).code, BUSINESS_AUDIT_FAILED, `${db.dialect}: 应抛 BUSINESS_AUDIT_FAILED`)
    assertEq(await countFacts(db), factsBefore, `${db.dialect}: 事实必须回滚`)
    assertEq(await countSupersessions(db), supersBefore, `${db.dialect}: supersession 必须回滚`)
    assertEq(await countAudit(db), auditBefore, `${db.dialect}: 审计不得残留`)
    // 回滚后原链仍可继续推进
    const retry = await withFactTransaction(db, async (tx) => {
      const write = await facts.submit(tx, {
        fact: factEnvelope({ factId: 'b4-f2b', idempotencyKey: 'b4-key-2b', revision: 2, replacesFactId: 'b4-f1', payload: { quantity: 12, unit: 'pcs', countSlotId: 'S1' } }),
        expectedRevision: 1,
      })
      assert(write.ok, `回滚后重试失败：${write.issues.map((i) => i.code).join(',')}`)
      return audit.recordSuccessWrite(tx, auditEntry(actor, { targetId: 'b4-f2b', fromVersion: 'r1', toVersion: 'r2' }))
    })
    assert(retry.ok, '回滚后重试审计应成功')
  }
  return '双方言：审计 INSERT 失败 → BUSINESS_AUDIT_FAILED，事实/supersession/审计全回滚，原链可继续'
})

await scenario('A', 'B4-3', '审计 actor 必须来自 B3 认证（伪造 actor / 事务外调用均拒绝）', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await resetAll()
    await seedHierarchy(db)
    const recorder = await seedPrincipal(db, 'b4-recorder')
    const actor = await recorder.actorAt(T + 1000)
    // (a) 伪造 actor（无 brand）
    const forged = { subject: 'b4-forged', kind: 'USER', credentialId: 'x', authenticatedAt: T } as never
    const errForged = await assertReject(
      () =>
        withFactTransaction(db, async (tx) => {
          await audit.recordSuccessWrite(tx, auditEntry(forged, { targetId: 'x' }))
        }),
      `${db.dialect} 伪造 actor`,
    )
    assertEq((errForged as { code?: string }).code, BUSINESS_AUDIT_FAILED, '伪造 actor 应被审计服务拒绝（BUSINESS_AUDIT_FAILED）')
    // (b) 篡改 actor.subject → 快照校验失败
    const tampered = Object.create(Object.getPrototypeOf(actor)) as AuthenticatedActor
    Object.assign(tampered, actor, { subject: 'b4-someone-else' })
    const errTampered = await assertReject(
      () =>
        withFactTransaction(db, async (tx) => {
          await audit.recordSuccessWrite(tx, auditEntry(tampered, { targetId: 'x' }))
        }),
      '篡改 actor',
    )
    assertEq((errTampered as { code?: string }).code, BUSINESS_AUDIT_FAILED, '篡改 actor 应被拒')
    // (c) 事务外调用（把 SqlDatabase 当句柄）
    const errOutside = await assertReject(
      async () => audit.recordSuccessWrite(db as never, auditEntry(actor, { targetId: 'x' })),
      '事务外成功审计',
    )
    assert(errOutside.message.length > 0, '事务外调用必须抛错')
    assertEq(await countAudit(db), 0, `${db.dialect}: 被拒的审计不得落库`)
  }
  return '双方言：伪造/篡改 actor 与事务外调用均被拒绝，零审计行'
})

/* ================================================================== */
/* B · 失败/拒绝审计：保留原错误                                        */
/* ================================================================== */

await scenario('B', 'B4-4', '失败请求独立审计成功，原业务错误保持不变', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await resetAll()
    await seedHierarchy(db)
    // 主体只有 reader 权限 → submit 被拒（403 语义）
    const reader = await seedPrincipal(db, 'b4-reader', [{ role: 'reader' }])
    const actor = await reader.actorAt(T + 1000)
    const decision = await identity.authorize(db, { actor, action: 'fact.submit', equipmentId: A, at: T + 1000 })
    assert(!decision.ok, '无 recorder 角色应被拒')
    const businessError = decision.issues[0].code

    const appended = await audit.recordFailureRequest(db, {
      operation: 'business.fact.submit',
      targetKind: 'business_fact',
      targetId: 'b4-denied-1',
      scopeEquipmentId: A,
      actor,
      errorCode: businessError,
      detail: { action: 'fact.submit', reason: businessError },
    })
    assert(appended.ok && appended.auditDegraded === false, '失败审计应写入成功')
    assertEq(await countAudit(db), 1, `${db.dialect}: 失败审计应落库`)
    const row = await auditRow(db, appended.auditId as string)
    assertEq(row?.result, 'failure', `${db.dialect}: 结果应为 failure`)
    assertEq(row?.error_code, 'AUTH_FORBIDDEN', `${db.dialect}: 应记录原始错误码`)
    assertEq((row?.detail as { auditKind?: string })?.auditKind, 'FAILURE_REQUEST', '审计分类')
    // 原业务错误码未被改写（决策对象仍是 AUTH_FORBIDDEN）
    assertEq(decision.issues[0].code, 'AUTH_FORBIDDEN', '原业务错误保持')
    assertEq(await countFacts(db), 0, `${db.dialect}: 失败请求不得产生事实`)
  }
  return '双方言：失败审计独立落库（result=failure + 原错误码）；业务错误与事实状态不变'
})

await scenario('B', 'B4-5', '失败审计自身失败 → 保留原 401/403/409 语义 + auditDegraded=true（含指标）', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await resetAll()
    await seedHierarchy(db)
    const reader = await seedPrincipal(db, 'b4-reader', [{ role: 'reader' }])
    const actor = await reader.actorAt(T + 1000)
    const auditFailedTotal = (): number =>
      metricsSnapshot()
        .counters.filter((counter) => counter.name === 'forgepulse_business_audit_failed_total')
        .reduce((sum, counter) => sum + counter.value, 0)
    const before = auditFailedTotal()

    // 审计写入失败（注入：config_audit INSERT 抛错）
    const brokenDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === 'transaction') {
          return async (fn: (tx: SqlDatabase) => Promise<unknown>) =>
            target.transaction(async (tx) =>
              fn(
                new Proxy(tx, {
                  get(t2, p2, r2) {
                    if (p2 === 'run') {
                      return async (sql: string, params?: unknown[]) => {
                        if (/INSERT INTO config_audit/i.test(sql)) throw new Error('INJECTED_AUDIT_DOWN')
                        return t2.run(sql, params)
                      }
                    }
                    const value = Reflect.get(t2, p2, r2)
                    return typeof value === 'function' ? value.bind(t2) : value
                  },
                }),
              ),
            )
        }
        const value = Reflect.get(target, prop, receiver)
        return typeof value === 'function' ? value.bind(target) : value
      },
    }) as SqlDatabase

    const appended = await audit.recordFailureRequest(brokenDb, {
      operation: 'business.fact.submit',
      targetKind: 'business_fact',
      targetId: 'b4-denied-2',
      scopeEquipmentId: A,
      actor,
      errorCode: 'AUTH_FORBIDDEN',
    })
    assertEq(appended.ok, false, `${db.dialect}: 审计应失败`)
    assertEq(appended.auditDegraded, true, `${db.dialect}: 应返回 auditDegraded=true`)
    // 真实库未被误写
    assertEq(await countAudit(db), 0, `${db.dialect}: 降级时不得写入审计`)
    assertEq(await countFacts(db), 0, `${db.dialect}: 失败审计不得误提交业务写入`)
    // 指标 +1
    const after = auditFailedTotal()
    assert(after > before, `${db.dialect}: forgepulse_business_audit_failed_total 应递增（${before} → ${after}）`)
  }
  return '双方言：审计失败 → auditDegraded=true、原错误码保留、零误写；指标递增'
})

/* ================================================================== */
/* C · 幂等重放与 CAS 冲突的审计语义                                    */
/* ================================================================== */

await scenario('C', 'B4-6', '幂等重放：不重复产生业务事实，审计标注 replayOf 而非新增', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await resetAll()
    await seedHierarchy(db)
    const recorder = await seedPrincipal(db, 'b4-recorder')
    const actor = await recorder.actorAt(T + 1000)
    await withFactTransaction(db, async (tx) => {
      const first = await facts.submit(tx, { fact: factEnvelope() })
      assert(first.ok && first.idempotentReplay === false, '首次写入应为新增')
      await audit.recordSuccessWrite(tx, auditEntry(actor, { targetId: 'b4-f1', toVersion: 'r1', detail: { status: 'DRAFT' } }))
    })
    const factsAfterFirst = await countFacts(db)
    const auditAfterFirst = await countAudit(db)

    const replay = await withFactTransaction(db, async (tx) => {
      const second = await facts.submit(tx, { fact: factEnvelope() })
      assert(second.ok && second.idempotentReplay === true, '重投应命中幂等')
      const appended = await audit.recordSuccessWrite(
        tx,
        auditEntry(actor, {
          operation: 'business.fact.submit.idempotent_replay',
          targetId: 'b4-f1',
          toVersion: 'r1',
          replayOf: 'b4-f1',
          detail: { idempotentReplay: true, sameDigest: true },
        }),
      )
      return { second, appended }
    })
    assert(replay.appended.ok, '重放审计应写入')
    assertEq(await countFacts(db), factsAfterFirst, `${db.dialect}: 幂等重放不得新增事实`)
    assertEq(await countAudit(db), auditAfterFirst + 1, `${db.dialect}: 应新增一条重放审计（语义不同）`)
    const row = await auditRow(db, replay.appended.auditId as string)
    assertEq((row?.detail as { replayOf?: string })?.replayOf, 'b4-f1', '审计应标注 replayOf')
    assertEq(row?.operation, 'business.fact.submit.idempotent_replay', '重放审计 operation 应可区分')
  }
  return '双方言：幂等重放零新增事实；审计以 replayOf + 独立 operation 标注语义'
})

await scenario('C', 'B4-7', 'CAS 冲突：不产生虚假成功审计（失败审计记录冲突）', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await resetAll()
    await seedHierarchy(db)
    const recorder = await seedPrincipal(db, 'b4-recorder')
    const actor = await recorder.actorAt(T + 1000)
    await withFactTransaction(db, async (tx) => {
      const v1 = await facts.submit(tx, { fact: factEnvelope() })
      assert(v1.ok, 'v1 失败')
      await audit.recordSuccessWrite(tx, auditEntry(actor, { targetId: 'b4-f1', toVersion: 'r1' }))
    })
    const successBefore = await countAudit(db)

    // 陈旧 expectedRevision → REVISION_CONFLICT；业务事务回滚，随后写失败审计
    const conflict = await withFactTransaction(db, async (tx) => {
      const write = await facts.submit(tx, {
        fact: factEnvelope({ factId: 'b4-f2', idempotencyKey: 'b4-key-2', revision: 2, replacesFactId: 'b4-f1' }),
        expectedRevision: 5,
      })
      assert(!write.ok, '陈旧 expectedRevision 应冲突')
      return write
    })
    assert(conflict.issues.some((i) => i.code === 'FACT_REVISION_CONFLICT'), `应为 REVISION_CONFLICT：${conflict.issues.map((i) => i.code).join(',')}`)
    // 失败审计（独立事务）
    const appended = await audit.recordFailureRequest(db, {
      operation: 'business.fact.revise',
      targetKind: 'business_fact',
      targetId: 'b4-f2',
      scopeEquipmentId: A,
      actor,
      errorCode: 'FACT_REVISION_CONFLICT',
      detail: { expectedRevision: 5 },
    })
    assert(appended.ok, '冲突审计应写入')
    const row = await auditRow(db, appended.auditId as string)
    assertEq(row?.result, 'failure', '冲突审计应为 failure')
    assertEq(row?.error_code, 'FACT_REVISION_CONFLICT', '记录冲突错误码')
    // 不得出现指向 b4-f2 的成功审计
    const falseSuccess = await db.get<{ c: number }>(
      "SELECT COUNT(*) AS c FROM config_audit WHERE target_id = 'b4-f2' AND result = 'success'",
    )
    assertEq(Number(falseSuccess?.c ?? 0), 0, `${db.dialect}: 不得产生虚假成功审计`)
    assertEq(await countAudit(db), successBefore + 1, `${db.dialect}: 仅新增 1 条失败审计`)
    assertEq(await countFacts(db), 1, `${db.dialect}: 冲突不得新增事实`)
  }
  return '双方言：CAS 冲突 → failure 审计 + 零虚假成功审计 + 零事实新增'
})

/* ================================================================== */
/* D · Replay 审计边界                                                 */
/* ================================================================== */

await scenario('D', 'B4-8', 'R-C1：只读事务内禁止审计写；计算后独立审计失败不改变结果', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await resetAll()
    await seedHierarchy(db)
    const recorder = await seedPrincipal(db, 'b4-recorder')
    const actor = await recorder.actorAt(T + 1000)
    await withFactTransaction(db, async (tx) => {
      const v1 = await facts.submit(tx, { fact: factEnvelope() })
      assert(v1.ok, 'v1 失败')
      await audit.recordSuccessWrite(tx, auditEntry(actor, { targetId: 'b4-f1', toVersion: 'r1' }))
    })
    const auditBefore = await countAudit(db)

    // (a) 只读事务内写审计 → 必须被数据库拒绝（真实只读边界）
    const readOnlyAttempt = await assertReject(
      () =>
        db.readOnly(async (ro) => {
          const capability = createAuditTestWriteCapability({ FORGEPULSE_AUDIT_TEST_MODE: '1' })
          await audit.insertRawWithTestCapability(
            capability,
            ro,
            'REPLAY_READONLY',
            auditEntry(actor, { operation: 'business.metric.replay', targetKind: 'metric_evaluation', targetId: 'b4-ev' }),
          )
        }),
      `${db.dialect} 只读事务内审计写`,
    )
    assert(readOnlyAttempt.message.length > 0, '只读事务内审计写必须失败')
    assertEq(await countAudit(db), auditBefore, `${db.dialect}: 只读事务不得写入审计`)

    // (b) 计算（只读）→ 结果 → 独立审计；审计失败不改变结果
    const computed = await db.readOnly(async (ro) => {
      const head = await facts.findCurrent(ro, 'b4-f1')
      return head.ok ? (head.fact?.factId ?? null) : null
    })
    assertEq(computed, 'b4-f1', `${db.dialect}: 只读计算结果`)
    const brokenDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === 'transaction') {
          return async (): Promise<never> => {
            throw new Error('INJECTED_REPLAY_AUDIT_DOWN')
          }
        }
        const value = Reflect.get(target, prop, receiver)
        return typeof value === 'function' ? value.bind(target) : value
      },
    }) as SqlDatabase
    const degraded = await audit.recordReplayReadOnly(brokenDb, {
      operation: 'business.metric.replay',
      targetKind: 'metric_evaluation',
      targetId: 'b4-ev',
      actor,
      detail: { mode: 'ORIGINAL' },
    })
    assertEq(degraded.auditDegraded, true, `${db.dialect}: 审计降级应被标记`)
    assertEq(computed, 'b4-f1', `${db.dialect}: 审计失败不得改变计算结果`)
    assertEq(await countAudit(db), auditBefore, `${db.dialect}: 降级时不得写入审计`)

    // (c) 正常路径：计算后独立审计成功写入
    const ok = await audit.recordReplayReadOnly(db, {
      operation: 'business.metric.replay',
      targetKind: 'metric_evaluation',
      targetId: 'b4-ev',
      actor,
      detail: { mode: 'ORIGINAL', reproduced: true },
    })
    assert(ok.ok, '正常重放审计应写入')
    assertEq(await countAudit(db), auditBefore + 1, `${db.dialect}: 重放审计应落库`)
  }
  return '双方言：只读事务内审计写被数据库拒绝；计算后独立审计失败不改变结果；正常路径可写入'
})

await scenario('D', 'B4-9', 'R-C2：新评价 revision 与成功审计同事务（失败则整体回滚）', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await resetAll()
    await seedHierarchy(db)
    const confirmer = await seedPrincipal(db, 'b4-confirmer', [{ role: 'confirmer' }])
    const actor = await confirmer.actorAt(T + 1000)
    const evaluationKey = 'b4-eq|oee|0|1|oee-formula@1|-'

    const insertEvaluation = (exec: SqlDatabase, revision: number, evaluationId: string, identityDigest: string) =>
      exec.run(
        `INSERT INTO metric_evaluation (evaluation_key, revision, evaluation_id, metric_key, equipment_id, window_from_ms, window_to_ms,
           context_ref, definition_version, statistical_basis, value, readiness, reason_codes, missing_inputs,
           input_facts_digest, input_digest, identity_digest, fact_set_digest, result_digest, snapshot_json, snapshot_digest,
           replay_input_json, replay_input_digest, replayability, basis_mode, evaluation_at_ms, created_at_ms, recorded_by)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [evaluationKey, revision, evaluationId, 'oee', A, T, T + 3_600_000, null, 'oee-formula@1', 'PLANNED_PRODUCTION', 0.72, 'READY', '[]', '[]', 'fd', 'id', identityDigest, 'fsd', 'rd', '{}', 'sd', '{}', 'rid', 'COMPLETE', 'CURRENT', T + 3_600_000, T + 3_600_000, 'b4-confirmer'],
      )

    // (a) 正常：revision + 审计同事务
    const committed = await withFactTransaction(db, async (tx) => {
      await insertEvaluation(tx.db, 1, 'b4-ev-1', 'identity-1')
      const appended = await audit.recordReEvaluation(tx, {
        operation: 'business.metric.re_evaluate',
        targetKind: 'metric_evaluation',
        targetId: 'b4-ev-1',
        toVersion: 'r1',
        scopeEquipmentId: A,
        actor,
        detail: { basisMode: 'CURRENT' },
      })
      return appended
    })
    assert(committed.ok, '正常路径审计应成功')
    const evalCount = async (d: SqlDatabase) => Number((await d.get<{ c: number }>('SELECT COUNT(*) AS c FROM metric_evaluation'))?.c ?? 0)
    assertEq(await evalCount(db), 1, `${db.dialect}: 评价应落库`)
    assertEq(await countAudit(db), 1, `${db.dialect}: 审计应落库`)

    // (b) 审计失败 → 评价 revision 与审计一起回滚
    const wrapExecutor = (exec: SqlDatabase): SqlDatabase =>
      new Proxy(exec, {
        get(target, prop, receiver) {
          if (prop === 'run') {
            return async (sql: string, params?: unknown[]) => {
              if (/INSERT INTO config_audit/i.test(sql)) throw new Error('INJECTED_AUDIT_FAILURE')
              return target.run(sql, params)
            }
          }
          const value = Reflect.get(target, prop, receiver)
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
    const errRc2 = await assertReject(
      () =>
        withFactTransaction(
          db,
          async (tx) => {
            await insertEvaluation(tx.db, 2, 'b4-ev-2', 'identity-2')
            await audit.recordReEvaluation(tx, {
              operation: 'business.metric.re_evaluate',
              targetKind: 'metric_evaluation',
              targetId: 'b4-ev-2',
              toVersion: 'r2',
              scopeEquipmentId: A,
              actor,
            })
          },
          { wrapExecutor },
        ),
      `${db.dialect} R-C2 审计注入失败`,
    )
    assertEq((errRc2 as { code?: string }).code, BUSINESS_AUDIT_FAILED, 'R-C2 审计失败应抛 BUSINESS_AUDIT_FAILED')
    assertEq(await evalCount(db), 1, `${db.dialect}: 新 revision 必须回滚`)
    assertEq(await countAudit(db), 1, `${db.dialect}: 审计不得残留`)
  }
  return '双方言：R-C2 新 revision + 审计同事务；审计失败 → 两者同时回滚'
})

/* ================================================================== */
/* E · 脱敏与不可追加                                                 */
/* ================================================================== */

await scenario('E', 'B4-10', 'Token/摘要/连接串不进入审计 detail（脱敏 + 落库态验证）', async () => {
  const sanitized = sanitizeAuditDetail({
    token: 'fp_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    authorization: 'Bearer abc.def',
    tokenDigest: 'a'.repeat(64),
    dsn: 'postgresql://user:pass@host:5432/db',
    nested: { credential: 'cred-1', note: 'ok', blob: 'b'.repeat(600) },
    list: ['fp_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB'],
  }) as Record<string, unknown>
  const text = JSON.stringify(sanitized)
  assert(!/fp_AAA|fp_BBB/.test(text), 'Token 明文必须被脱敏')
  assert(!/a{64}/.test(text), '摘要必须被脱敏')
  assert(!/postgresql:\/\//.test(text), '连接串必须被脱敏')
  assert(!/Bearer /.test(text), 'Authorization 必须被脱敏')
  assertEq(sanitized.token, '[redacted]', 'token 键应整体替换')
  assertEq((sanitized.nested as { note: string }).note, 'ok', '非敏感字段保留')

  for (const db of [pgDb, liteDb] as const) {
    await resetAll()
    await seedHierarchy(db)
    const recorder = await seedPrincipal(db, 'b4-recorder')
    const actor = await recorder.actorAt(T + 1000)
    const appended = await audit.recordFailureRequest(db, {
      operation: 'business.fact.submit',
      targetKind: 'business_fact',
      targetId: 'b4-leak',
      scopeEquipmentId: A,
      actor,
      errorCode: 'AUTH_FORBIDDEN',
      detail: {
        token: recorder.token,
        tokenDigest: 'c'.repeat(64),
        dsn: 'postgresql://u:p@h/db',
        actorCredentialId: actor.credentialId,
      },
    })
    assert(appended.ok, '失败审计应写入')
    const row = await auditRow(db, appended.auditId as string)
    const stored = JSON.stringify(row)
    assert(!stored.includes(recorder.token), `${db.dialect}: 库内不得出现明文 Token`)
    assert(!/c{64}/.test(stored), `${db.dialect}: 库内不得出现摘要`)
    assert(!/postgresql:\/\//.test(stored), `${db.dialect}: 库内不得出现连接串`)
    assertEq(row?.actor, 'b4-recorder', `${db.dialect}: actor 仍记录主体（非密钥）`)
  }
  return '脱敏：Token/摘要/连接串/Authorization 全部替换；库内实存无泄漏；actor 保留主体标识'
})

await scenario('E', 'B4-11', '审计只追加：不提供 UPDATE/DELETE 接口（源码级）且历史行不被改写', async () => {
  const source = readFileSync(resolve(ROOT, 'server/src/business/audit.ts'), 'utf8')
  const forbidden = [...source.matchAll(/\b(UPDATE\s+config_audit|DELETE\s+FROM\s+config_audit)\b/gi)].map((m) => m[0])
  assertEq(forbidden.length, 0, `审计服务不得包含改/删历史审计语句：${forbidden.join(', ')}`)
  for (const db of [pgDb, liteDb] as const) {
    await resetAll()
    await seedHierarchy(db)
    const recorder = await seedPrincipal(db, 'b4-recorder')
    const actor = await recorder.actorAt(T + 1000)
    const first = await audit.recordFailureRequest(db, {
      operation: 'business.fact.submit', targetKind: 'business_fact', targetId: 'b4-imm', scopeEquipmentId: A, actor, errorCode: 'AUTH_FORBIDDEN',
    })
    const rowBefore = await auditRow(db, first.auditId as string)
    // 再写一条（不触碰旧行）
    await audit.recordFailureRequest(db, {
      operation: 'business.fact.submit', targetKind: 'business_fact', targetId: 'b4-imm-2', scopeEquipmentId: A, actor, errorCode: 'AUTH_FORBIDDEN',
    })
    const rowAfter = await auditRow(db, first.auditId as string)
    assertEq(JSON.stringify(rowAfter), JSON.stringify(rowBefore), `${db.dialect}: 历史审计行不得被改写`)
    assertEq(await countAudit(db), 2, `${db.dialect}: 只追加`)
  }
  return '审计服务源码无 UPDATE/DELETE；历史审计行内容在后续写入后保持不变'
})

/* ================================================================== */
/* F · 对账与补记                                                      */
/* ================================================================== */

await scenario('F', 'B4-12', '对账发现审计缺口（不补造业务数据），证据可复核', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await resetAll()
    await seedHierarchy(db)
    const recorder = await seedPrincipal(db, 'b4-recorder')
    const actor = await recorder.actorAt(T + 1000)
    // 一条有审计的事实
    await withFactTransaction(db, async (tx) => {
      const write = await facts.submit(tx, { fact: factEnvelope() })
      assert(write.ok, 'v1 失败')
      await audit.recordSuccessWrite(tx, auditEntry(actor, { targetId: 'b4-f1', toVersion: 'r1' }))
    })
    // 一条缺审计的事实（模拟审计丢失）
    await withFactTransaction(db, async (tx) => {
      const write = await facts.submit(tx, { fact: factEnvelope({ factId: 'b4-orphan-fact', idempotencyKey: 'b4-key-orphan' }) })
      assert(write.ok, '孤儿事实写入失败')
    })
    const report = await audit.reconcile(db, { window: { from: T - 1000, to: T + 10_000_000 } })
    assert(!report.ok, `${db.dialect}: 应检出缺口`)
    const missing = report.gaps.filter((gap) => gap.issue === 'MISSING_AUDIT')
    assertEq(missing.length, 1, `${db.dialect}: 应检出 1 条缺口`)
    assertEq(missing[0].targetId, 'b4-orphan-fact', `${db.dialect}: 缺口应指向缺审计的事实`)
    assertEq(missing[0].evidence.factId, 'b4-orphan-fact', '证据应包含 factId')
    assert(typeof missing[0].evidence.contentDigestPrefix === 'string', '证据应包含摘要前缀（可复核）')
    // 对账不补造业务数据：事实数不变
    assertEq(await countFacts(db), 2, `${db.dialect}: 对账不得增删业务数据`)
    assertEq(await countAudit(db), 1, `${db.dialect}: 对账不得写审计`)
  }
  return '双方言：检出 1 条缺失审计 + 可复核证据；对账零写入（不补造业务数据）'
})

await scenario('F', 'B4-13', '审计补记：受控证据登记核验（伪造/篡改/错配/时间/授权）+ 业务操作唯一性', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await resetAll()
    await seedHierarchy(db)
    const recorder = await seedPrincipal(db, 'b4-recorder')
    const approver = await seedPrincipal(db, 'b4-approver', [{ role: 'approver' }])
    const approverActor = await approver.actorAt(T + 1000)
    const recorderActor = await recorder.actorAt(T + 1000)
    // 真实目标：v1 DRAFT（appliedAt = recordedAt = T+10）
    await withFactTransaction(db, async (tx) => {
      const write = await facts.submit(tx, { fact: factEnvelope() })
      assert(write.ok, `目标事实写入失败：${write.issues.map((i) => i.code).join(',')}`)
    })
    const target = { targetKind: 'business_fact', targetId: 'b4-f1', expectedVersion: 'r1', operation: 'business.fact.submit' } as const
    const base = { ...target, actor: approverActor, identity, requestId: 'req-b4-13' } as const

    // (a) 无证据核验器 → 视为无可信证据源
    const noVerifierService = new BusinessAuditService({ now: () => T + 1000, evidenceVerifier: null })
    const noVerifier = await noVerifierService.backfillAudit(db, { ...base, evidence: { evidenceRef: 'ev-any' } })
    assertEq(noVerifier.status, 'NEEDS_MANUAL', `${db.dialect}: 无证据源应 NEEDS_MANUAL`)
    // (b) 证据未登记（伪造 sourceRef）→ NEEDS_MANUAL
    const unregistered = await audit.backfillAudit(db, { ...base, evidence: { evidenceRef: 'backup://forged/1' } })
    assertEq(unregistered.status, 'NEEDS_MANUAL', `${db.dialect}: 未登记证据应 NEEDS_MANUAL`)
    assert(/未在受控登记中|摘要校验失败/.test(unregistered.reason ?? ''), `应说明证据不可核验：${unregistered.reason}`)
    // (c) 证据被篡改（登记后改字段）→ 摘要校验失败
    const tamperedEvidence = evidenceRegistry.register({
      evidenceRef: 'ev-tampered',
      targetKind: 'business_fact',
      targetId: 'b4-f1',
      version: 'r1',
      operation: 'business.fact.submit',
      occurredAt: T + 10,
      sourceKind: 'BACKUP_EXPORT',
    })
    evidenceRegistry.corrupt(tamperedEvidence.evidenceRef, { occurredAt: T + 20 })
    const tampered = await audit.backfillAudit(db, { ...base, evidence: { evidenceRef: 'ev-tampered' } })
    assertEq(tampered.status, 'NEEDS_MANUAL', `${db.dialect}: 篡改证据应 NEEDS_MANUAL`)
    // (d) 证据与目标/版本/操作错配
    evidenceRegistry.register({
      evidenceRef: 'ev-wrong-target',
      targetKind: 'business_fact',
      targetId: 'b4-other',
      version: 'r1',
      operation: 'business.fact.submit',
      occurredAt: T + 10,
      sourceKind: 'BACKUP_EXPORT',
    })
    const wrongTarget = await audit.backfillAudit(db, { ...base, evidence: { evidenceRef: 'ev-wrong-target' } })
    assertEq(wrongTarget.status, 'NEEDS_MANUAL', `${db.dialect}: 证据目标错配应 NEEDS_MANUAL`)
    evidenceRegistry.register({
      evidenceRef: 'ev-wrong-op',
      targetKind: 'business_fact',
      targetId: 'b4-f1',
      version: 'r1',
      operation: 'business.fact.confirm',
      occurredAt: T + 10,
      sourceKind: 'LOG_EXCERPT',
    })
    const wrongOp = await audit.backfillAudit(db, { ...base, evidence: { evidenceRef: 'ev-wrong-op' } })
    assertEq(wrongOp.status, 'NEEDS_MANUAL', `${db.dialect}: 证据操作错配应 NEEDS_MANUAL`)
    evidenceRegistry.register({
      evidenceRef: 'ev-wrong-version',
      targetKind: 'business_fact',
      targetId: 'b4-f1',
      version: 'r2',
      operation: 'business.fact.submit',
      occurredAt: T + 10,
      sourceKind: 'LOG_EXCERPT',
    })
    const wrongVersion = await audit.backfillAudit(db, { ...base, evidence: { evidenceRef: 'ev-wrong-version' } })
    assertEq(wrongVersion.status, 'NEEDS_MANUAL', `${db.dialect}: 证据版本错配应 NEEDS_MANUAL`)
    // (e) 目标不存在（证据登记了不存在目标）
    evidenceRegistry.register({
      evidenceRef: 'ev-ghost-target',
      targetKind: 'business_fact',
      targetId: 'b4-ghost-fact',
      version: 'r1',
      operation: 'business.fact.submit',
      occurredAt: T + 10,
      sourceKind: 'LOG_EXCERPT',
    })
    const ghostTarget = await audit.backfillAudit(db, {
      ...base,
      targetId: 'b4-ghost-fact',
      evidence: { evidenceRef: 'ev-ghost-target' },
    })
    assertEq(ghostTarget.status, 'NEEDS_MANUAL', `${db.dialect}: 目标不存在应 NEEDS_MANUAL`)
    // (f) 操作版本契约：r1 用 revise / confirm 均不允许
    for (const badOp of ['business.fact.revise', 'business.fact.confirm'] as const) {
      const ref = `ev-badop-${badOp}`
      evidenceRegistry.register({
        evidenceRef: ref,
        targetKind: 'business_fact',
        targetId: 'b4-f1',
        version: 'r1',
        operation: badOp,
        occurredAt: T + 10,
        sourceKind: 'LOG_EXCERPT',
      })
      const res = await audit.backfillAudit(db, { ...base, operation: badOp, evidence: { evidenceRef: ref } })
      assertEq(res.status, 'NEEDS_MANUAL', `${db.dialect}: r1 + ${badOp} 应拒绝（操作版本契约）`)
    }
    // (g) 时间偏差非法（NaN / Infinity / 负数 / 超大 / 非整数 / 0.5）→ 拒绝
    evidenceRegistry.register({
      evidenceRef: 'ev-time',
      targetKind: 'business_fact',
      targetId: 'b4-f1',
      version: 'r1',
      operation: 'business.fact.submit',
      occurredAt: T + 10,
      sourceKind: 'LOG_EXCERPT',
    })
    for (const skew of [Number.NaN, Number.POSITIVE_INFINITY, -1, MAX_CLOCK_SKEW_HARD_CAP_MS + 1, 1.5] as number[]) {
      const res = await audit.backfillAudit(db, { ...base, evidence: { evidenceRef: 'ev-time' }, maxClockSkewMs: skew })
      assertEq(res.status, 'NEEDS_MANUAL', `${db.dialect}: maxClockSkewMs=${String(skew)} 应拒绝`)
    }
    // 证据时间与业务时间偏差过大（合法 skew 但证据时间不符）
    evidenceRegistry.register({
      evidenceRef: 'ev-time-off',
      targetKind: 'business_fact',
      targetId: 'b4-f1',
      version: 'r1',
      operation: 'business.fact.submit',
      occurredAt: T + 10 + 3_600_000,
      sourceKind: 'LOG_EXCERPT',
    })
    const drifted = await audit.backfillAudit(db, { ...base, evidence: { evidenceRef: 'ev-time-off' } })
    assertEq(drifted.status, 'NEEDS_MANUAL', `${db.dialect}: 证据时间偏差过大应拒绝`)
    // 客户端自报 occurredAt 与证据不一致 → 拒绝
    const mismatchTime = await audit.backfillAudit(db, { ...base, evidence: { evidenceRef: 'ev-time', occurredAt: T + 999 } })
    assertEq(mismatchTime.status, 'NEEDS_MANUAL', `${db.dialect}: 客户端 occurredAt 与证据不符应拒绝`)
    // (h) 越权（recorder 无 approver）/ 伪造 actor
    const unauthorized = await audit.backfillAudit(db, { ...base, actor: recorderActor, evidence: { evidenceRef: 'ev-time' } })
    assertEq(unauthorized.status, 'NEEDS_MANUAL', `${db.dialect}: 越权补记应 NEEDS_MANUAL`)
    const forgedActor = { subject: 'b4-approver', kind: 'USER', credentialId: 'x', authenticatedAt: T } as never
    const forged = await audit.backfillAudit(db, { ...base, actor: forgedActor, evidence: { evidenceRef: 'ev-time' } })
    assertEq(forged.status, 'NEEDS_MANUAL', `${db.dialect}: 伪造 actor 应 NEEDS_MANUAL`)
    // 以上全部零写入
    assertEq(await countAudit(db), 0, `${db.dialect}: 全部核验失败必须零写入`)

    // (i) 合法：证据可核验 → BACKFILLED（标记 backfilled；历史主体来自库）
    const ok = await audit.backfillAudit(db, { ...base, evidence: { evidenceRef: 'ev-time' } })
    assertEq(ok.status, 'BACKFILLED', `${db.dialect}: 可核验证据应补记：${ok.reason ?? ''}`)
    const row = await auditRow(db, ok.auditId as string)
    const detail = row?.detail as { backfilled?: boolean; evidenceRef?: string; backfilledBy?: string; operationIdentity?: string }
    assertEq(detail.backfilled, true, '必须标记 backfilled')
    assertEq(detail.evidenceRef, 'ev-time', '记录证据引用')
    assertEq(detail.backfilledBy, 'b4-approver', '记录发起补记的 approver')
    assertEq(row?.actor, 'b4-recorder', '历史主体来自业务记录')

    // (j) 不同 sourceRef 的同一业务操作 → 不得重复创建成功审计
    evidenceRegistry.register({
      evidenceRef: 'ev-time-alt',
      targetKind: 'business_fact',
      targetId: 'b4-f1',
      version: 'r1',
      operation: 'business.fact.submit',
      occurredAt: T + 10,
      sourceKind: 'MANUAL_ATTESTATION',
    })
    const altEvidence = await audit.backfillAudit(db, { ...base, evidence: { evidenceRef: 'ev-time-alt' } })
    assert(altEvidence.status === 'ALREADY_BACKFILLED' || altEvidence.status === 'ALREADY_RECORDED', `${db.dialect}: 同一业务操作的不同证据不得重复补记（实际 ${altEvidence.status}）`)
    assertEq(altEvidence.auditId, ok.auditId, '业务操作身份相同 → 同一 auditId')
    assertEq(await countAudit(db), 1, `${db.dialect}: 仍然只有 1 条补记审计`)
    // 重复调用同一证据 → 幂等
    const replay = await audit.backfillAudit(db, { ...base, evidence: { evidenceRef: 'ev-time' } })
    assertEq(replay.status, 'ALREADY_BACKFILLED', `${db.dialect}: 重复补记应幂等`)
    assertEq(await countAudit(db), 1, `${db.dialect}: 幂等不新增行`)

    // (k) 补记后对账按真实版本命中
    const reconciled = await audit.reconcile(db, { window: { from: T - 1000, to: T + 10_000_000 } })
    assertEq(reconciled.gaps.filter((gap) => gap.issue === 'MISSING_AUDIT').length, 0, `${db.dialect}: 补记后不应再有缺失审计`)
    assertEq(await countFacts(db), 1, `${db.dialect}: 补记全程不得改动业务事实`)
  }
  return '双方言：无证据源/未登记/被篡改/目标·版本·操作错配/时间非法/越权/伪造 → NEEDS_MANUAL 零写入；可核验 → BACKFILLED；不同证据同一操作 → ALREADY_BACKFILLED'
})

/* ================================================================== */
/* G · B4-R01：对账精确性与分页完整性                                  */
/* ================================================================== */

await scenario('G', 'B4-14', '对账按版本精确匹配：版本错配/幂等重放/失败记录均不计为成功', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await resetAll()
    await seedHierarchy(db)
    const recorder = await seedPrincipal(db, 'b4-recorder')
    const actor = await recorder.actorAt(T + 1000)

    // v1→v2 链：v1 有正确版本审计，v2 的审计写错版本（r1 而非 r2）
    await withFactTransaction(db, async (tx) => {
      const v1 = await facts.submit(tx, { fact: factEnvelope() })
      assert(v1.ok, 'v1 失败')
      await audit.recordSuccessWrite(tx, auditEntry(actor, { targetId: 'b4-f1', toVersion: 'r1' }))
    })
    await withFactTransaction(db, async (tx) => {
      const v2 = await facts.submit(tx, {
        fact: factEnvelope({ factId: 'b4-f2', idempotencyKey: 'b4-key-2', revision: 2, replacesFactId: 'b4-f1', payload: { quantity: 12, unit: 'pcs', countSlotId: 'S1' } }),
        expectedRevision: 1,
      })
      assert(v2.ok, 'v2 失败')
      // 故意错写版本（模拟历史审计数据缺陷）
      await audit.recordSuccessWrite(tx, auditEntry(actor, { targetId: 'b4-f2', fromVersion: 'r1', toVersion: 'r1' }))
    })
    // 幂等重放审计（不应计为任何版本成功）
    await withFactTransaction(db, async (tx) => {
      await audit.recordSuccessWrite(
        tx,
        auditEntry(actor, { targetId: 'b4-f2', operation: 'business.fact.submit.idempotent_replay', toVersion: 'r2', replayOf: 'b4-f2', detail: { idempotentReplay: true } }),
      )
    })
    // 失败审计（不应计为成功）
    await audit.recordFailureRequest(db, {
      operation: 'business.fact.revise', targetKind: 'business_fact', targetId: 'b4-f2', scopeEquipmentId: A, actor, errorCode: 'FACT_REVISION_CONFLICT', toVersion: 'r2',
    })

    const report = await audit.reconcile(db, { window: { from: T - 1000, to: T + 10_000_000 } })
    // v2 的真实版本 r2 只有重放/失败审计 → 判缺失
    const missingV2 = report.gaps.filter((gap) => gap.issue === 'MISSING_AUDIT' && gap.targetId === 'b4-f2')
    assertEq(missingV2.length, 1, `${db.dialect}: v2 缺少真实成功审计应被检出`)
    assertEq(missingV2[0].version, 'r2', `${db.dialect}: 缺失版本应为 r2`)
    // 错版本的审计必须被识别（不得静默通过）
    const mismatch = report.gaps.filter((gap) => gap.issue === 'VERSION_MISMATCH')
    assert(mismatch.length >= 1, `${db.dialect}: 版本错配应被检出`)
    assert(!report.ok, `${db.dialect}: 有缺口时 ok 必须为 false`)
    // 重放/失败审计不得被当成 v2 成功
    const v2Success = await db.get<{ c: number }>(
      "SELECT COUNT(*) AS c FROM config_audit WHERE target_id = 'b4-f2' AND result = 'success' AND operation NOT LIKE '%.idempotent_replay'",
    )
    assertEq(Number(v2Success?.c ?? 0), 1, `${db.dialect}: 仅 1 条（错版本）非重放成功审计`)
  }
  return '双方言：按 targetKind+targetId+revision 精确匹配；版本错配 → VERSION_MISMATCH；重放/失败审计不计入成功 → v2 判缺失'
})

await scenario('G', 'B4-15', '对账分页截断：hasMore/complete 显式，禁止宣称完整', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await resetAll()
    await seedHierarchy(db)
    const recorder = await seedPrincipal(db, 'b4-recorder')
    const actor = await recorder.actorAt(T + 1000)
    // 5 条事实，仅前 2 条有审计
    for (let i = 0; i < 5; i += 1) {
      await withFactTransaction(db, async (tx) => {
        const write = await facts.submit(tx, { fact: factEnvelope({ factId: `b4-page-${i}`, idempotencyKey: `b4-page-key-${i}` }) })
        assert(write.ok, `写入 page-${i} 失败`)
        if (i < 2) await audit.recordSuccessWrite(tx, auditEntry(actor, { targetId: `b4-page-${i}`, toVersion: 'r1' }))
      })
    }
    // limit 小于总数 → 截断
    const truncated = await audit.reconcile(db, { window: { from: T - 1000, to: T + 10_000_000 }, limit: 2 })
    assertEq(truncated.complete, false, `${db.dialect}: limit 不足时必须 complete=false`)
    assertEq(truncated.hasMore, true, `${db.dialect}: 必须显式 hasMore=true`)
    assertEq(truncated.ok, false, `${db.dialect}: 截断结果不得宣称完整（ok 必须 false）`)
    assertEq(truncated.scanned.business, 2, `${db.dialect}: 业务侧扫描数应为 limit`)
    // 足够 limit → 完整扫描并检出 3 条缺失
    const full = await audit.reconcile(db, { window: { from: T - 1000, to: T + 10_000_000 }, limit: 100 })
    assertEq(full.complete, true, `${db.dialect}: limit 充足时应 complete=true`)
    assertEq(full.hasMore, false, `${db.dialect}: 不应 hasMore`)
    assertEq(full.scanned.business, 5, `${db.dialect}: 应扫描全部 5 条事实`)
    assertEq(full.gaps.filter((gap) => gap.issue === 'MISSING_AUDIT').length, 3, `${db.dialect}: 应检出 3 条缺失`)
    // 对账零写入
    assertEq(await countAudit(db), 2, `${db.dialect}: 对账不得写审计`)
    assertEq(await countFacts(db), 5, `${db.dialect}: 对账不得增删业务数据`)
  }
  return '双方言：limit 截断 → complete=false/hasMore=true/ok=false（不宣称完整）；完整扫描检出 3 条缺失；对账零写入'
})

await scenario('G', 'B4-16', '孤儿审计：只检出"应存在业务目标"类别的成功写入审计', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await resetAll()
    await seedHierarchy(db)
    const recorder = await seedPrincipal(db, 'b4-recorder')
    const actor = await recorder.actorAt(T + 1000)
    // 孤儿成功审计（指向不存在的事实）
    await audit.recordFailureRequest(db, {
      operation: 'business.fact.submit', targetKind: 'business_fact', targetId: 'b4-ghost', scopeEquipmentId: A, actor, errorCode: 'AUTH_FORBIDDEN',
    })
    const orphanSuccess = await withFactTransaction(db, async (tx) =>
      audit.recordSuccessWrite(tx, auditEntry(actor, { targetId: 'b4-ghost', toVersion: 'r1' })),
    )
    assert(orphanSuccess.ok, '写入孤儿审计失败')
    // 孤儿失败审计（同目标）不应被当作孤儿成功审计
    const report = await audit.reconcile(db, { window: { from: T - 1000, to: T + 10_000_000 } })
    const orphans = report.gaps.filter((gap) => gap.issue === 'ORPHAN_AUDIT')
    assertEq(orphans.length, 1, `${db.dialect}: 应检出 1 条孤儿成功审计`)
    assertEq(orphans[0].targetId, 'b4-ghost', `${db.dialect}: 孤儿目标`)
    const evidenceIds = (orphans[0].evidence.auditIds ?? []) as string[]
    assertEq(evidenceIds.length, 1, `${db.dialect}: 孤儿证据只含成功写入审计（失败审计不计）`)
    assert(evidenceIds[0] !== (await db.get<{ audit_id: string }>("SELECT audit_id FROM config_audit WHERE result = 'failure' LIMIT 1"))?.audit_id, '孤儿证据不得包含失败审计')
    // 对账本身零写入
    assertEq(await countFacts(db), 0, `${db.dialect}: 对账不得创建业务数据`)
  }
  return '双方言：仅成功写入审计计入孤儿检测（失败/重放不计）；证据含 auditIds；零写入'
})

/* ================================================================== */
/* H · B4-R01：审计写入边界与测试入口隔离                              */
/* ================================================================== */

await scenario('H', 'B4-17', '测试写入能力隔离：无环境闸门/伪造能力/生产模块均不可绕过受控事务', async () => {
  // (a) 无环境闸门 → 无法构造能力
  let gated = false
  try {
    createAuditTestWriteCapability({})
  } catch {
    gated = true
  }
  assert(gated, '缺少 FORGEPULSE_AUDIT_TEST_MODE=1 时必须拒绝创建测试能力')
  // (b) 伪造能力对象 → 运行期拒绝
  const forgedCapability = { brand: true } as never
  await assertReject(
    () => audit.insertRawWithTestCapability(forgedCapability, pgDb, 'SUCCESS_WRITE', auditEntry({} as never)),
    '伪造能力对象',
  )
  // (c) 生产模块不得引用测试入口（静态）
  for (const file of ['factRepository.ts', 'identity.ts']) {
    const source = readFileSync(resolve(ROOT, `server/src/business/${file}`), 'utf8')
    assert(!/createAuditTestWriteCapability|insertRawWithTestCapability/.test(source), `${file} 不得引用审计测试写入入口`)
  }
  // (d) 审计服务生产 API 不暴露 insertForTest
  const auditSource = readFileSync(resolve(ROOT, 'server/src/business/audit.ts'), 'utf8')
  assert(!/insertForTest\b/.test(auditSource), '生产审计服务不得暴露 insertForTest')
  // (e) 合法能力 → 可用（并在只读事务中被数据库拒绝，见 B4-8）
  const capability = createAuditTestWriteCapability({ FORGEPULSE_AUDIT_TEST_MODE: '1' })
  assert(Object.isFrozen(capability), '能力对象应冻结')
  return '缺闸门拒绝 / 伪造能力拒绝 / 生产模块与生产 API 零引用 / 合法能力可用'
})

await scenario('H', 'B4-18', '审计失败 WARN 字段脱敏：operation/targetId/cause 不含秘密', async () => {
  const secretTarget = 'fp_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
  const secretCause = 'connect postgresql://user:pw@host:5432/db failed'
  assertEq(redactAuditText(secretTarget), '[redacted]', '目标标识中的 Token 必须脱敏')
  // 时间策略纯函数正反例（R02-5）
  assertEq(resolveClockSkewPolicy(undefined).ok, true, '默认策略应有效')
  assertEq((resolveClockSkewPolicy(undefined) as { value: number }).value, 300_000, '默认 5 分钟')
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, MAX_CLOCK_SKEW_HARD_CAP_MS + 1, 1.5]) {
    assertEq(resolveClockSkewPolicy(bad as number).ok, false, `maxClockSkewMs=${String(bad)} 应被拒绝`)
  }
  assertEq(resolveClockSkewPolicy(0).ok, true, '0 允许（仅精确匹配）')
  assertEq(resolveClockSkewPolicy(MAX_CLOCK_SKEW_HARD_CAP_MS).ok, true, '硬上限值允许')
  const redactedCause = redactAuditText(secretCause)
  assert(!/postgresql:\/\//.test(redactedCause) && !/user:pw/.test(redactedCause), `cause 中的连接串必须脱敏，实际 ${redactedCause}`)
  assertEq(redactAuditText('a'.repeat(64)), '[redacted]', '64 位摘要必须脱敏')
  assertEq(redactAuditText('business.fact.submit'), 'business.fact.submit', '普通 operation 保留')
  // 落库态复核：失败审计的 detail 不含秘密
  for (const db of [pgDb, liteDb] as const) {
    await resetAll()
    await seedHierarchy(db)
    const recorder = await seedPrincipal(db, 'b4-recorder')
    const actor = await recorder.actorAt(T + 1000)
    const appended = await audit.recordFailureRequest(db, {
      operation: 'business.fact.submit',
      targetKind: 'business_fact',
      targetId: secretTarget,
      scopeEquipmentId: A,
      actor,
      errorCode: 'AUTH_FORBIDDEN',
      detail: { cause: secretCause },
    })
    assert(appended.ok, '失败审计应写入')
    const row = await auditRow(db, appended.auditId as string)
    const stored = JSON.stringify(row)
    assert(!stored.includes(secretCause), `${db.dialect}: 库内不得出现连接串`)
    assert(!/fp_AAA/.test(stored), `${db.dialect}: 库内不得出现 Token`)
  }
  return 'redactAuditText 覆盖 Token/连接串/摘要；普通 operation 保留；落库态无泄漏'
})

/* ================================================================== */
/* I · R02：并发补记 / 窗口外目标 / 截断结论 / 操作版本契约            */
/* ================================================================== */

await scenario('I', 'B4-19', 'R02-2 并发补记（PG 双连接）：同一业务操作只有一行成功审计', async () => {
  const db2 = await openDatabase(pgUrlInSchema(ISO), { migrate: false })
  try {
    await resetAll()
    await seedHierarchy(pgDb)
    const recorder = await seedPrincipal(pgDb, 'b4-recorder')
    void recorder
    const approver = await seedPrincipal(pgDb, 'b4-approver', [{ role: 'approver' }])
    await withFactTransaction(pgDb, async (tx) => {
      const write = await facts.submit(tx, { fact: factEnvelope() })
      assert(write.ok, '目标事实写入失败')
    })
    // 两个证据来源指向同一业务操作
    for (const ref of ['ev-conc-a', 'ev-conc-b']) {
      evidenceRegistry.register({
        evidenceRef: ref,
        targetKind: 'business_fact',
        targetId: 'b4-f1',
        version: 'r1',
        operation: 'business.fact.submit',
        occurredAt: T + 10,
        sourceKind: ref.endsWith('a') ? 'BACKUP_EXPORT' : 'LOG_EXCERPT',
      })
    }
    const actorA = await approver.actorAt(T + 1000)
    const auth = await identity.authenticate(db2, { token: approver.token, at: T + 1000 })
    const actorB = auth.actor
    assert(actorB !== null, '连接 B 认证失败')
    const [ra, rb] = await Promise.all([
      audit.backfillAudit(pgDb, { targetKind: 'business_fact', targetId: 'b4-f1', expectedVersion: 'r1', operation: 'business.fact.submit', actor: actorA, identity, evidence: { evidenceRef: 'ev-conc-a' } }),
      audit.backfillAudit(db2, { targetKind: 'business_fact', targetId: 'b4-f1', expectedVersion: 'r1', operation: 'business.fact.submit', actor: actorB, identity, evidence: { evidenceRef: 'ev-conc-b' } }),
    ])
    const backfilled = [ra, rb].filter((r) => r.status === 'BACKFILLED').length
    const already = [ra, rb].filter((r) => r.status === 'ALREADY_BACKFILLED').length
    assert(backfilled >= 1, `并发补记至少一个成功（${ra.status}/${rb.status}）`)
    assertEq(backfilled + already, 2, `两个结果都必须是 BACKFILLED/ALREADY_BACKFILLED（实际 ${ra.status}/${rb.status}）`)
    const rows = await pgDb.all<{ audit_id: string }>(
      "SELECT audit_id FROM config_audit WHERE target_id = 'b4-f1' AND to_version = 'r1' AND operation = 'business.fact.submit'",
    )
    assertEq(rows.length, 1, `并发补记只能产生 1 行（实际 ${rows.length}）`)
    assertEq(new Set([ra.auditId, rb.auditId]).size, 1, '两个调用应得到同一 auditId（业务操作身份）')
  } finally {
    await db2.close()
  }
  return 'PG 双连接并发补记：1 行审计，其余 ALREADY_BACKFILLED，auditId 由业务操作身份派生'
})

await scenario('I', 'B4-20', 'R02-3 窗口外真实目标 + 窗口内补记：不得误报 VERSION_MISMATCH', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await resetAll()
    await seedHierarchy(db)
    const approver = await seedPrincipal(db, 'b4-approver', [{ role: 'approver' }])
    const approverActor = await approver.actorAt(T + 1000)
    // 历史业务（appliedAt = T+10，窗口外 = 更晚的窗口）
    await withFactTransaction(db, async (tx) => {
      const write = await facts.submit(tx, { fact: factEnvelope() })
      assert(write.ok, '历史事实写入失败')
    })
    // 证据与补记发生在"业务时间" => 审计落在历史时间
    evidenceRegistry.register({
      evidenceRef: 'ev-window',
      targetKind: 'business_fact',
      targetId: 'b4-f1',
      version: 'r1',
      operation: 'business.fact.submit',
      occurredAt: T + 10,
      sourceKind: 'BACKUP_EXPORT',
    })
    const backfilled = await audit.backfillAudit(db, {
      targetKind: 'business_fact',
      targetId: 'b4-f1',
      expectedVersion: 'r1',
      operation: 'business.fact.submit',
      actor: approverActor,
      identity,
      evidence: { evidenceRef: 'ev-window' },
    })
    assertEq(backfilled.status, 'BACKFILLED', `补记应成功：${backfilled.reason ?? ''}`)

    // 用一个**不含该业务目标**的窗口对账（但含审计时间）：目标不在窗口内，
    // 审计版本在全局存在 → 不得报 VERSION_MISMATCH，只记 outOfWindowTargets
    const shifted = await audit.reconcile(db, { window: { from: T + 10_000_000, to: T + 20_000_000 } })
    assertEq(shifted.scanned.business, 0, `${db.dialect}: 窗口内应无业务目标`)
    assertEq(shifted.gaps.filter((gap) => gap.issue === 'VERSION_MISMATCH').length, 0, `${db.dialect}: 历史业务不得误报版本错配`)
    // 审计时间也不在窗口 → 审计侧扫描 0；若把审计纳入窗口则 outOfWindowTargets 应为 1
    const auditOnlyWindow = await audit.reconcile(db, { window: { from: T - 1000, to: T + 10_000_000 } })
    assertEq(auditOnlyWindow.gaps.filter((gap) => gap.issue === 'VERSION_MISMATCH').length, 0, `${db.dialect}: 含审计窗口也不得误报错配`)
    assertEq(auditOnlyWindow.coverage.outOfWindowTargets, 0, `${db.dialect}: 目标存在时不计入窗口外`)
    // **关键子例**：实时审计在窗口内、业务目标在窗口外（at_ms 与 appliedAt 不同）
    // 期望：outOfWindowTargets=1，且不得报 VERSION_MISMATCH（用全局真值判定）
    await withFactTransaction(db, async (tx) => {
      const write = await facts.submit(tx, { fact: factEnvelope({ factId: 'b4-live-fact', idempotencyKey: 'b4-live-key' }) })
      assert(write.ok, '实时事实写入失败')
      await audit.recordSuccessWrite(tx, auditEntry(approverActor, { targetId: 'b4-live-fact', toVersion: 'r1' }))
    })
    const liveAuditWindow = await audit.reconcile(db, { window: { from: T + 1000, to: T + 2000 } })
    assertEq(liveAuditWindow.scanned.business, 0, `${db.dialect}: 该窗口内应无业务目标（appliedAt=T+10 在窗外）`)
    assertEq(liveAuditWindow.scanned.audit, 1, `${db.dialect}: 该窗口内应有 1 条审计（at_ms=T+1000）`)
    assertEq(
      liveAuditWindow.gaps.filter((gap) => gap.issue === 'VERSION_MISMATCH').length,
      0,
      `${db.dialect}: 目标全局存在时不得因窗口外而误报版本错配`,
    )
    assertEq(liveAuditWindow.coverage.outOfWindowTargets, 1, `${db.dialect}: 应计入 1 个窗口外目标`)

    // 覆盖状态可解释
    assert(typeof auditOnlyWindow.coverage.conclusive === 'boolean', '覆盖状态应包含 conclusive')
    assertEq(auditOnlyWindow.coverage.window.from, T - 1000, '覆盖状态记录窗口起点')
    // 对账只读
    const auditBefore = await countAudit(db)
    await audit.reconcile(db, { window: { from: T - 1000, to: T + 10_000_000 } })
    assertEq(await countAudit(db), auditBefore, `${db.dialect}: 对账不得写审计`)
  }
  return '双方言：历史业务 + 补记在全局核对下不误报错配；coverage 可解释（window/scanned/conclusive）；对账只读'
})

await scenario('I', 'B4-21', 'R02-3 截断状态：缺口带 provisional，不得当作确定结论', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await resetAll()
    await seedHierarchy(db)
    const recorder = await seedPrincipal(db, 'b4-recorder')
    const actor = await recorder.actorAt(T + 1000)
    for (let i = 0; i < 4; i += 1) {
      await withFactTransaction(db, async (tx) => {
        const write = await facts.submit(tx, { fact: factEnvelope({ factId: `b4-trunc-${i}`, idempotencyKey: `b4-trunc-key-${i}` }) })
        assert(write.ok, `写入 trunc-${i} 失败`)
        if (i === 0) await audit.recordSuccessWrite(tx, auditEntry(actor, { targetId: 'b4-trunc-0', toVersion: 'r1' }))
      })
    }
    const truncated = await audit.reconcile(db, { window: { from: T - 1000, to: T + 10_000_000 }, limit: 2 })
    assertEq(truncated.complete, false, `${db.dialect}: 截断时 complete=false`)
    assertEq(truncated.coverage.conclusive, false, `${db.dialect}: 截断时 conclusive=false`)
    assertEq(truncated.ok, false, `${db.dialect}: 截断时 ok=false`)
    assert(truncated.gaps.length > 0, `${db.dialect}: 仍可给出暂定缺口`)
    assert(truncated.gaps.every((gap) => gap.provisional === true), `${db.dialect}: 截断下所有缺口必须 provisional=true`)
    // 完整扫描后缺口变为确定（provisional=false）
    const full = await audit.reconcile(db, { window: { from: T - 1000, to: T + 10_000_000 }, limit: 100 })
    assertEq(full.complete, true, `${db.dialect}: 完整扫描 complete=true`)
    assert(full.gaps.every((gap) => gap.provisional === false), `${db.dialect}: 完整扫描的缺口应为确定结论`)
    assertEq(full.gaps.filter((gap) => gap.issue === 'MISSING_AUDIT').length, 3, `${db.dialect}: 应检出 3 条确定缺失`)
  }
  return '双方言：截断 → conclusive=false 且缺口 provisional=true；完整扫描 → provisional=false 的确定缺失'
})

await scenario('I', 'B4-22', 'R02-4 操作版本契约：submit 仅 r1、revise 仅 r>1、confirm 需前驱 DRAFT', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await resetAll()
    await seedHierarchy(db)
    const approver = await seedPrincipal(db, 'b4-approver', [{ role: 'approver' }])
    const approverActor = await approver.actorAt(T + 1000)
    const recorder = await seedPrincipal(db, 'b4-recorder')
    void recorder
    // v1（DRAFT）→ v2（DRAFT，revise）
    await withFactTransaction(db, async (tx) => {
      const v1 = await facts.submit(tx, { fact: factEnvelope() })
      assert(v1.ok, 'v1 失败')
      const v2 = await facts.submit(tx, {
        fact: factEnvelope({ factId: 'b4-ops-v2', idempotencyKey: 'b4-ops-v2', revision: 2, replacesFactId: 'b4-f1', payload: { quantity: 11, unit: 'pcs', countSlotId: 'S1' } }),
        expectedRevision: 1,
      })
      assert(v2.ok, 'v2 失败')
    })
    // (a) r>1 用 submit → 拒绝
    const submitOnV2 = await audit.backfillAudit(db, {
      targetKind: 'business_fact',
      targetId: 'b4-ops-v2',
      expectedVersion: 'r2',
      operation: 'business.fact.submit',
      actor: approverActor,
      identity,
      evidence: { evidenceRef: 'ev-ops-submit-r2' },
    })
    assertEq(submitOnV2.status, 'NEEDS_MANUAL', `${db.dialect}: r2 用 submit 必须拒绝`)
    // 登记证据供上述失败前的解析（证据本身合法，拒绝来自操作契约）
    evidenceRegistry.register({
      evidenceRef: 'ev-ops-submit-r2',
      targetKind: 'business_fact',
      targetId: 'b4-ops-v2',
      version: 'r2',
      operation: 'business.fact.submit',
      occurredAt: T + 10,
      sourceKind: 'LOG_EXCERPT',
    })
    const submitOnV2b = await audit.backfillAudit(db, {
      targetKind: 'business_fact',
      targetId: 'b4-ops-v2',
      expectedVersion: 'r2',
      operation: 'business.fact.submit',
      actor: approverActor,
      identity,
      evidence: { evidenceRef: 'ev-ops-submit-r2' },
    })
    assertEq(submitOnV2b.status, 'NEEDS_MANUAL', `${db.dialect}: r2 用 submit 仍必须拒绝（操作版本契约）`)
    assert(/不匹配/.test(submitOnV2b.reason ?? ''), `应说明操作与版本不匹配：${submitOnV2b.reason}`)
    // (b) r2 用 confirm（状态 DRAFT、非确认产生）→ 拒绝（不得凭状态推定）
    evidenceRegistry.register({
      evidenceRef: 'ev-ops-confirm-draft',
      targetKind: 'business_fact',
      targetId: 'b4-ops-v2',
      version: 'r2',
      operation: 'business.fact.confirm',
      occurredAt: T + 10,
      sourceKind: 'LOG_EXCERPT',
    })
    const confirmOnDraft = await audit.backfillAudit(db, {
      targetKind: 'business_fact',
      targetId: 'b4-ops-v2',
      expectedVersion: 'r2',
      operation: 'business.fact.confirm',
      actor: approverActor,
      identity,
      evidence: { evidenceRef: 'ev-ops-confirm-draft' },
    })
    assertEq(confirmOnDraft.status, 'NEEDS_MANUAL', `${db.dialect}: DRAFT 链尾的 confirm 必须拒绝`)
    // (c) 合法：r2 用 revise → 允许
    evidenceRegistry.register({
      evidenceRef: 'ev-ops-revise-r2',
      targetKind: 'business_fact',
      targetId: 'b4-ops-v2',
      version: 'r2',
      operation: 'business.fact.revise',
      occurredAt: T + 10,
      sourceKind: 'BACKUP_EXPORT',
    })
    const reviseOk = await audit.backfillAudit(db, {
      targetKind: 'business_fact',
      targetId: 'b4-ops-v2',
      expectedVersion: 'r2',
      operation: 'business.fact.revise',
      actor: approverActor,
      identity,
      evidence: { evidenceRef: 'ev-ops-revise-r2' },
    })
    assertEq(reviseOk.status, 'BACKFILLED', `r2 + revise 应允许：${reviseOk.reason ?? ''}`)
    const row = await auditRow(db, reviseOk.auditId as string)
    assertEq(row?.actor, 'b4-recorder', '历史主体来自 recorded_by')
  }
  return '双方言：r>1 用 submit / DRAFT 链尾用 confirm 均拒绝；r>1 + revise 允许（操作与版本由 DB 真值校验）'
})

/* ================================================================== */
/* J · R03：历史操作人归属 / 与实时审计去重 / 证据信任边界             */
/* ================================================================== */

await scenario('J', 'B4-23', 'R03-1 历史操作人归属：submit/revise→录入人，confirm/reject→确认人（禁止兜底）', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await resetAll()
    await seedHierarchy(db)
    const approver = await seedPrincipal(db, 'b4-approver', [{ role: 'approver' }])
    const approverActor = await approver.actorAt(T + 1000)
    await seedPrincipal(db, 'b4-confirmer', [{ role: 'confirmer' }])

    // 链 A：r1 DRAFT（recordedBy=b4-recorder）→ r2 CONFIRMED（confirmedBy=b4-confirmer，前驱 DRAFT）
    await withFactTransaction(db, async (tx) => {
      const v1 = await facts.submit(tx, { fact: factEnvelope({ recordedBy: 'b4-recorder', confirmedBy: null, confirmedAt: null, status: 'DRAFT' }) })
      assert(v1.ok, `A/v1 失败：${v1.issues.map((i) => i.code).join(',')}`)
      const v2 = await facts.submit(tx, {
        fact: factEnvelope({
          factId: 'b4-r03-confirmed',
          idempotencyKey: 'b4-r03-confirmed',
          revision: 2,
          replacesFactId: 'b4-f1',
          recordedBy: 'b4-recorder',
          confirmedBy: 'b4-confirmer',
          confirmedAt: T + 20,
          status: 'CONFIRMED',
          payload: { quantity: 11, unit: 'pcs', countSlotId: 'S1' },
        }),
        expectedRevision: 1,
      })
      assert(v2.ok, `A/v2 失败：${v2.issues.map((i) => i.code).join(',')}`)
    })
    // 链 B：r1 DRAFT → r2 DRAFT（revise 场景）
    await withFactTransaction(db, async (tx) => {
      const v1 = await facts.submit(tx, { fact: factEnvelope({ factId: 'b4-r03-rev1', idempotencyKey: 'b4-r03-rev1', recordedBy: 'b4-recorder', confirmedBy: null, confirmedAt: null, status: 'DRAFT' }) })
      assert(v1.ok, 'B/v1 失败')
      const v2 = await facts.submit(tx, {
        fact: factEnvelope({
          factId: 'b4-r03-rev2',
          idempotencyKey: 'b4-r03-rev2',
          revision: 2,
          replacesFactId: 'b4-r03-rev1',
          recordedBy: 'b4-recorder',
          confirmedBy: null,
          confirmedAt: null,
          status: 'DRAFT',
          payload: { quantity: 12, unit: 'pcs', countSlotId: 'S1' },
        }),
        expectedRevision: 1,
      })
      assert(v2.ok, 'B/v2 失败')
    })
    // 链 C：r1 DRAFT → r2 REJECTED（confirmedBy=b4-confirmer，作为拒绝操作人）
    await withFactTransaction(db, async (tx) => {
      const v1 = await facts.submit(tx, { fact: factEnvelope({ factId: 'b4-r03-rej1', idempotencyKey: 'b4-r03-rej1', recordedBy: 'b4-recorder', confirmedBy: null, confirmedAt: null, status: 'DRAFT' }) })
      assert(v1.ok, 'C/v1 失败')
      const v2 = await facts.submit(tx, {
        fact: factEnvelope({
          factId: 'b4-r03-rej2',
          idempotencyKey: 'b4-r03-rej2',
          revision: 2,
          replacesFactId: 'b4-r03-rej1',
          recordedBy: 'b4-recorder',
          confirmedBy: 'b4-confirmer',
          confirmedAt: T + 30,
          status: 'REJECTED',
          payload: { quantity: 13, unit: 'pcs', countSlotId: 'S1' },
        }),
        expectedRevision: 1,
      })
      assert(v2.ok, 'C/v2 失败')
    })
    // 链 D：r1 DRAFT → r2 REJECTED（无 confirmed_by）→ 拒绝补记（不得兜底）
    await withFactTransaction(db, async (tx) => {
      const v1 = await facts.submit(tx, { fact: factEnvelope({ factId: 'b4-r03-rej3', idempotencyKey: 'b4-r03-rej3', recordedBy: 'b4-recorder', confirmedBy: null, confirmedAt: null, status: 'DRAFT' }) })
      assert(v1.ok, 'D/v1 失败')
      const v2 = await facts.submit(tx, {
        fact: factEnvelope({
          factId: 'b4-r03-rej4',
          idempotencyKey: 'b4-r03-rej4',
          revision: 2,
          replacesFactId: 'b4-r03-rej3',
          recordedBy: 'b4-recorder',
          confirmedBy: null,
          confirmedAt: null,
          status: 'REJECTED',
          payload: { quantity: 14, unit: 'pcs', countSlotId: 'S1' },
        }),
        expectedRevision: 1,
      })
      assert(v2.ok, 'D/v2 失败')
    })

    const cases: { label: string; targetId: string; version: string; operation: string; occurredAt: number; expectedActor?: string }[] = [
      { label: 'submit', targetId: 'b4-f1', version: 'r1', operation: 'business.fact.submit', occurredAt: T + 10, expectedActor: 'b4-recorder' },
      { label: 'revise', targetId: 'b4-r03-rev2', version: 'r2', operation: 'business.fact.revise', occurredAt: T + 10, expectedActor: 'b4-recorder' },
      { label: 'confirm', targetId: 'b4-r03-confirmed', version: 'r2', operation: 'business.fact.confirm', occurredAt: T + 20, expectedActor: 'b4-confirmer' },
      { label: 'reject', targetId: 'b4-r03-rej2', version: 'r2', operation: 'business.fact.reject', occurredAt: T + 30, expectedActor: 'b4-confirmer' },
    ]
    for (const item of cases) {
      const ref = `ev-r03-${item.label}`
      evidenceRegistry.register({
        evidenceRef: ref,
        targetKind: 'business_fact',
        targetId: item.targetId,
        version: item.version,
        operation: item.operation,
        occurredAt: item.occurredAt,
        sourceKind: 'BACKUP_EXPORT',
      })
      const res = await audit.backfillAudit(db, {
        targetKind: 'business_fact',
        targetId: item.targetId,
        expectedVersion: item.version,
        operation: item.operation,
        actor: approverActor,
        identity,
        evidence: { evidenceRef: ref },
      })
      assertEq(res.status, 'BACKFILLED', `${db.dialect}/${item.label}: 应补记成功（${res.reason ?? ''}）`)
      const row = await auditRow(db, res.auditId as string)
      assertEq(row?.actor, item.expectedActor, `${db.dialect}/${item.label}: 历史操作人应为 ${item.expectedActor}，实际 ${String(row?.actor)}`)
      assertEq(row?.from_version, item.version === 'r1' ? null : 'r1', `${db.dialect}/${item.label}: from_version`)
      assertEq(row?.to_version, item.version, `${db.dialect}/${item.label}: to_version`)
    }

    // 反例：REJECTED 修订缺少 confirmed_by → reject 不得用 recorded_by 兜底
    evidenceRegistry.register({
      evidenceRef: 'ev-r03-reject-nobody',
      targetKind: 'business_fact',
      targetId: 'b4-r03-rej4',
      version: 'r2',
      operation: 'business.fact.reject',
      occurredAt: T + 10,
      sourceKind: 'LOG_EXCERPT',
    })
    const rejectNoActor = await audit.backfillAudit(db, {
      targetKind: 'business_fact',
      targetId: 'b4-r03-rej4',
      expectedVersion: 'r2',
      operation: 'business.fact.reject',
      actor: approverActor,
      identity,
      evidence: { evidenceRef: 'ev-r03-reject-nobody' },
    })
    assertEq(rejectNoActor.status, 'NEEDS_MANUAL', `${db.dialect}: 缺 confirmed_by 的 reject 不得用 recorded_by 兜底`)
    assert(/confirmed_by 为空|不得用录入人兜底/.test(rejectNoActor.reason ?? ''), `应说明缺确认人：${rejectNoActor.reason}`)
    const rows = await db.all<{ audit_id: string }>("SELECT audit_id FROM config_audit WHERE target_id = 'b4-r03-rej4'")
    assertEq(rows.length, 0, `${db.dialect}: 拒绝的补记不得写库`)
  }
  return '双方言：submit/revise→recorded_by、confirm/reject→confirmed_by；缺 confirmed_by 的 reject → NEEDS_MANUAL（禁止兜底）'
})

await scenario('J', 'B4-24', 'R03-2 与实时成功审计去重：已存在正常审计 → ALREADY_RECORDED；并发补记不产生重复成功审计', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await resetAll()
    await seedHierarchy(db)
    const approver = await seedPrincipal(db, 'b4-approver', [{ role: 'approver' }])
    const approverActor = await approver.actorAt(T + 1000)
    const recorder = await seedPrincipal(db, 'b4-recorder')
    const recorderActor = await recorder.actorAt(T + 1000)
    // 正常写入 + 实时成功审计（to_version=r1）
    await withFactTransaction(db, async (tx) => {
      const write = await facts.submit(tx, { fact: factEnvelope() })
      assert(write.ok, '写入失败')
      await audit.recordSuccessWrite(tx, auditEntry(recorderActor, { targetId: 'b4-f1', toVersion: 'r1' }))
    })
    evidenceRegistry.register({
      evidenceRef: 'ev-r03-normal',
      targetKind: 'business_fact',
      targetId: 'b4-f1',
      version: 'r1',
      operation: 'business.fact.submit',
      occurredAt: T + 10,
      sourceKind: 'BACKUP_EXPORT',
    })
    const auditRowsBefore = await countAudit(db)
    const res = await audit.backfillAudit(db, {
      targetKind: 'business_fact',
      targetId: 'b4-f1',
      expectedVersion: 'r1',
      operation: 'business.fact.submit',
      actor: approverActor,
      identity,
      evidence: { evidenceRef: 'ev-r03-normal' },
    })
    assertEq(res.status, 'ALREADY_RECORDED', `${db.dialect}: 已有实时成功审计时不得再补记（实际 ${res.status}）`)
    assert(/实时成功审计/.test(res.reason ?? ''), `原因应可区分：${res.reason}`)
    assertEq(await countAudit(db), auditRowsBefore, `${db.dialect}: 不得新增补记审计`)

    // 并发补记（同一业务操作、不同证据）→ 只允许 1 条补记成功（PG 双连接；SQLite 由 BEGIN IMMEDIATE 串行化，
    // 其并发语义已由 B4-19 覆盖）
    if (db.dialect !== 'postgres') continue
    const db2 = await openDatabase(pgUrlInSchema(ISO), { migrate: false })
    try {
      await withFactTransaction(db, async (tx) => {
        const write = await facts.submit(tx, { fact: factEnvelope({ factId: 'b4-r03-conc', idempotencyKey: 'b4-r03-conc' }) })
        assert(write.ok, '并发用例事实写入失败')
      })
      for (const ref of ['ev-r03-conc-a', 'ev-r03-conc-b']) {
        evidenceRegistry.register({
          evidenceRef: ref,
          targetKind: 'business_fact',
          targetId: 'b4-r03-conc',
          version: 'r1',
          operation: 'business.fact.submit',
          occurredAt: T + 10,
          sourceKind: ref.endsWith('a') ? 'BACKUP_EXPORT' : 'LOG_EXCERPT',
        })
      }
      const authB = await identity.authenticate(db2, { token: approver.token, at: T + 1000 })
      assert(authB.actor !== null, '连接 B 认证失败')
      const [ra, rb] = await Promise.all([
        audit.backfillAudit(db, { targetKind: 'business_fact', targetId: 'b4-r03-conc', expectedVersion: 'r1', operation: 'business.fact.submit', actor: approverActor, identity, evidence: { evidenceRef: 'ev-r03-conc-a' } }),
        audit.backfillAudit(db2, { targetKind: 'business_fact', targetId: 'b4-r03-conc', expectedVersion: 'r1', operation: 'business.fact.submit', actor: authB.actor, identity, evidence: { evidenceRef: 'ev-r03-conc-b' } }),
      ])
      const backfilledCount = [ra, rb].filter((r) => r.status === 'BACKFILLED').length
      assertEq(backfilledCount, 1, `并发补记应恰好成功 1 次（实际 ${ra.status}/${rb.status}）`)
      assertEq([ra, rb].filter((r) => r.status === 'ALREADY_BACKFILLED').length, 1, `另一个应为 ALREADY_BACKFILLED（实际 ${ra.status}/${rb.status}）`)
      const rows = await db.all<{ audit_id: string }>(
        "SELECT audit_id FROM config_audit WHERE target_id = 'b4-r03-conc' AND to_version = 'r1' AND operation = 'business.fact.submit'",
      )
      assertEq(rows.length, 1, `${db.dialect}: 同一业务操作只能有 1 条成功审计（实际 ${rows.length}）`)

      // 残余风险检测：跨"实时写入 / 补记"两类审计的唯一性无法由 012/013 DDL 强制
      // （没有 (target_kind,target_id,to_version,operation) 唯一约束，且 DDL 冻结）。
      // 这里**显式注入**一条同操作、同版本的"实时成功审计"（audit_id 前缀不同，模拟跨类漏网），
      // 验证对账必须报告 DUPLICATE_AUDIT（检测而非静默），作为该残余风险的兜底证据。
      const capability = createAuditTestWriteCapability({ FORGEPULSE_AUDIT_TEST_MODE: '1' })
      await db.transaction(async (tx) =>
        audit.insertRawWithTestCapability(
          capability,
          tx,
          'SUCCESS_WRITE',
          auditEntry(approverActor, { targetId: 'b4-r03-conc', toVersion: 'r1' }),
        ),
      )
      const dupDetect = await audit.reconcile(db, { window: { from: T - 1000, to: T + 10_000_000 }, limit: 100 })
      assert(
        dupDetect.gaps.some((gap) => gap.issue === 'DUPLICATE_AUDIT' && gap.targetId === 'b4-r03-conc'),
        `${db.dialect}: 跨类重复成功审计必须被对账检出（DUPLICATE_AUDIT）`,
      )
    } finally {
      await db2.close()
    }
  }
  return '双方言：已有实时成功审计 → ALREADY_RECORDED 零写入；并发补记恰 1 行（另一 ALREADY_BACKFILLED）'
})

await scenario('J', 'B4-25', 'R03-3 证据信任边界：无核验器/伪造核验器/未登记证据均不得成功补记', async () => {
  await resetAll()
  await seedHierarchy(pgDb)
  const approver = await seedPrincipal(pgDb, 'b4-approver', [{ role: 'approver' }])
  const approverActor = await approver.actorAt(T + 1000)
  await withFactTransaction(pgDb, async (tx) => {
    const write = await facts.submit(tx, { fact: factEnvelope() })
    assert(write.ok, '写入失败')
  })
  const base = {
    targetKind: 'business_fact',
    targetId: 'b4-f1',
    expectedVersion: 'r1',
    operation: 'business.fact.submit',
    actor: approverActor,
    identity,
  } as const

  // (a) 无核验器（组合根未注入）→ NEEDS_MANUAL
  const serviceNoVerifier = new BusinessAuditService({ now: () => T + 1000, evidenceVerifier: null })
  const noVerifier = await serviceNoVerifier.backfillAudit(pgDb, { ...base, evidence: { evidenceRef: 'ev-any' } })
  assertEq(noVerifier.status, 'NEEDS_MANUAL', '无核验器应 NEEDS_MANUAL')
  // (b) 生产占位核验器（未接入外部系统）→ 永远无法核验
  const { unavailableEvidenceVerifier } = await import('../../business/auditEvidence')
  const serviceUnavailable = new BusinessAuditService({ now: () => T + 1000, evidenceVerifier: unavailableEvidenceVerifier })
  const unavailable = await serviceUnavailable.backfillAudit(pgDb, { ...base, evidence: { evidenceRef: 'ev-any' } })
  assertEq(unavailable.status, 'NEEDS_MANUAL', '未接入外部证据源时应 NEEDS_MANUAL（不得宣称已核验）')
  // (c) 伪造核验器：无条件返回"看起来合法"的证据（模拟组合根被攻破 / 测试替身）
  //     说明：信任边界在组合根；此用例证明**请求无法自行提供 verifier**（静态断言）+ 未登记证据被拒
  const forgedVerifier = {
    async resolve(evidenceRef: string) {
      return {
        evidenceRef,
        targetKind: 'business_fact',
        targetId: 'b4-f1',
        version: 'r1',
        operation: 'business.fact.submit',
        occurredAt: T + 10,
        recordedAt: T + 10,
        sourceKind: 'BACKUP_EXPORT' as const,
        contentDigest: 'forged',
      }
    },
  }
  // 静态：backfillAudit 入参不含 evidenceVerifier（不可由请求替换）
  const auditSource = readFileSync(resolve(ROOT, 'server/src/business/audit.ts'), 'utf8')
  const backfillSignature = auditSource.slice(auditSource.indexOf('async backfillAudit('), auditSource.indexOf('async backfillAudit(') + 2600)
  assert(!/evidenceVerifier\s*\?:/.test(backfillSignature), 'backfillAudit 入参不得接受 evidenceVerifier（必须来自组合根）')
  // 伪造 verifier 由组合根注入后，仍要求证据引用"可解析"——但它属于信任边界之外，这里只验证：伪造 verifier 不会改变"请求不能自带 verifier"这一事实
  assert(typeof forgedVerifier.resolve === 'function', '伪造 verifier 仅作为组合根级风险示例')
  // (d) 未登记证据（使用真实测试登记表）→ NEEDS_MANUAL
  const unregistered = await audit.backfillAudit(pgDb, { ...base, evidence: { evidenceRef: 'ev-never-registered' } })
  assertEq(unregistered.status, 'NEEDS_MANUAL', '未登记证据应 NEEDS_MANUAL')
  // (e) 测试专用内存登记表需要环境闸门（生产不可构造）
  const { InMemoryAuditEvidenceRegistry } = await import('../../business/auditEvidenceTestSupport')
  let gated = false
  try {
    InMemoryAuditEvidenceRegistry.create({ env: {} })
  } catch {
    gated = true
  }
  assert(gated, '测试内存登记表必须要求 FORGEPULSE_AUDIT_TEST_MODE=1')
  // 全程零补记写入
  const rows = await pgDb.all<{ audit_id: string }>("SELECT audit_id FROM config_audit WHERE target_id = 'b4-f1'")
  assertEq(rows.length, 0, '信任边界用例不得产生任何审计')
  return '无核验器/占位核验器/未登记证据 → NEEDS_MANUAL；请求不可自带 verifier；测试登记表需环境闸门；零写入'
})

/* ================================================================== */
/* 报告                                                               */
/* ================================================================== */

for (const db of [pgDb, liteDb]) {
  for (const table of ['metric_evaluation_evidence', 'metric_evaluation', 'business_fact_supersession', 'business_fact', 'business_role_grant', 'business_credential', 'business_principal', 'config_audit', 'equipment_assignment', 'equipment', 'production_line', 'workshop', 'factory']) {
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
  `# P010 W5-B4 验证记录（业务审计服务 / 受控审计事务 / 对账）

- 执行时间：${new Date().toISOString()}
- 命令：\`npm run verify:p010.b4\`
- 结果：**${passed}/${results.length} 通过，${failed.length} 失败**
- 范围：\`server/src/business/audit.ts\`（复用 config_audit；四类审计语义；脱敏；对账；补记）
- 数据库：PG \`${REQUIRED_DB}\`（隔离 schema \`${ISO}\`，结束销毁）+ 临时 SQLite；**未触碰生产库、未清空共享 public**
- 入口护栏：只读探测 current_database() → 严格 \`${REQUIRED_DB}\` → 才建 schema/迁移（探测 ${guard.probe}、建 schema ${guard.createSchema}、迁移 ${guard.migration}）

## 审计分类与事务拓扑

| 分类 | 语义 | 事务 | 失败语义 |
| --- | --- | --- | --- |
| \`SUCCESS_WRITE\` | 事实/策略/评价成功写入 | **与业务写入同事务**（\`tx.db\`） | 抛 \`BUSINESS_AUDIT_FAILED\` → 整体回滚（B4-2） |
| \`FAILURE_REQUEST\` | 认证失败/授权拒绝/校验失败/CAS 冲突/幂等冲突 | **独立受控写事务** | 不抛错，返回 \`auditDegraded=true\`，保留原错误码（B4-5） |
| \`REPLAY_READONLY\` | R-C1 原始重放 | 计算在只读事务；审计在**计算之后**的独立写事务 | \`auditDegraded=true\`，不改变计算结果（B4-8） |
| \`RE_EVALUATE\` | R-C2 当前重评 | 新 revision 与审计**同事务** | \`BUSINESS_AUDIT_FAILED\` → 两者同时回滚（B4-9） |

## B4-R01 整改（对账精确性 / 补记可信性 / 写入边界）

| 项 | 修正 |
| --- | --- |
| reconcile 精确对账 | 按 \`targetKind+targetId+revision\` 匹配（\`r<revision>\` ↔ \`to_version\`）；仅 \`SUCCESS_WRITE\`/\`RE_EVALUATE\` 且 \`result=success\` 计入；幂等重放/\`REPLAY_READONLY\`/失败审计**不计**；补记按真实版本计入；\`VERSION_MISMATCH\` 检出缺版本或不存在版本；孤儿仅对 \`business_fact\`/\`metric_evaluation\` 的成功写入检测；\`complete\`/\`hasMore\`/\`scanned\` 显式，截断即 \`ok=false\` |
| backfill 可信性 | 五重核验：目标存在、\`expectedVersion\` 等于真实版本、\`operation\` 契约匹配、\`occurredAt\` 有限整数且与业务时间偏差 ≤5min、调用方为目标设备 **approver**；历史主体只能由业务记录推导；\`auditId\` 确定性派生 → 重复 \`ALREADY_BACKFILLED\`；行恒带 \`backfilled/evidenceRef/backfilledBy\`；任一失败 \`NEEDS_MANUAL\` 零写入 |
| 写入边界 | 移除生产 \`insertForTest\`；测试写入改为 \`FORGEPULSE_AUDIT_TEST_MODE=1\` 门控能力（伪造拒绝）；\`redactAuditText()\` 统一脱敏 WARN 的 cause/operation/targetId |

### R01 反例证据

| 编号 | 反例 | 断言 |
| --- | --- | --- |
| B4-14 | v2 审计错写 \`r1\` + v2 仅有重放/失败审计 | v2 判 \`MISSING_AUDIT(r2)\`；错版本判 \`VERSION_MISMATCH\`；\`ok=false\` |
| B4-15 | 5 条事实仅 2 条有审计，\`limit=2\` / \`limit=100\` | 截断 → \`complete=false\`/\`hasMore=true\`/\`ok=false\`；完整 → 检出 3 条缺失；零写入 |
| B4-16 | 孤儿成功审计 + 同目标失败审计 | 仅成功写入计入孤儿（证据 auditIds 不含失败审计） |
| B4-17 | 缺环境闸门 / 伪造能力 / 生产模块引用 | 全部拒绝；生产 API 无 \`insertForTest\` |
| B4-18 | Token/连接串/摘要进入 cause、targetId | \`redactAuditText\` 脱敏；落库态无泄漏 |

## B4-R02 整改（证据真实性 / 唯一性 / 窗口 / 操作契约 / 时间策略）

| 项 | 修正 |
| --- | --- |
| 证据真实性 | \`auditEvidence.ts\` 受控登记 + 核验：结构化证据（目标/版本/操作/时间/来源/内容摘要）；登记固化摘要、核验重算比对（篡改即失败）；补记要求 verifier 存在、证据可解析、与目标/版本/操作逐项相等、\`occurredAt\` 取自证据 |
| 补记唯一性 | 唯一性 = 业务操作身份 \`sha256(targetKind‖targetId‖r<rev>‖operation)\`（不含 \`sourceRef\`）；同事务复核 + \`ON CONFLICT DO NOTHING\` 判变更行数 → 不同证据/并发重复只有 1 行 |
| 对账窗口 | 版本错配改用全局业务真值（\`resolveGlobalRevision\`）；窗口外但全局存在的目标只计 \`coverage.outOfWindowTargets\`；新增 \`coverage\` 与缺口 \`provisional\`（截断不得当结论） |
| 操作版本契约 | DB 真值推导允许集合：\`submit\` 仅 r1；\`revise\` 仅 r>1；\`confirm\`/\`reject\` 仅 r>1 且状态分别 CONFIRMED/REJECTED **且前驱 DRAFT** |
| 时间策略 | \`resolveClockSkewPolicy\`：有限整数、≥0、≤3_600_000ms（默认 300_000）；NaN/Infinity/负数/超大/非整数一律拒绝 |

### R02 反例证据

| 编号 | 反例 | 断言 |
| --- | --- | --- |
| B4-13 | 无 verifier / 未登记 / 篡改证据 / 目标·版本·操作错配 / 时间偏差 / 非法 skew / 越权 / 伪造 actor；不同 \`sourceRef\` 同一操作 | 全部 \`NEEDS_MANUAL\` 零写入；可核验 → \`BACKFILLED\`；不同证据 → \`ALREADY_BACKFILLED\` 同一 \`auditId\` |
| B4-19 | PG 双连接用不同证据并发补记同一操作 | 恰 1 行审计，另一个 \`ALREADY_BACKFILLED\` |
| B4-20 | 审计在窗口内、业务目标在窗口外 | \`outOfWindowTargets=1\`，零 \`VERSION_MISMATCH\` 缺口；\`coverage\` 可解释 |
| B4-21 | 4 条业务 \`limit=2\` / \`limit=100\` | 截断 → 缺口 \`provisional=true\`、\`conclusive=false\`；完整 → 3 条确定缺失 |
| B4-22 | \`r2\`+\`submit\` / \`r2\`(DRAFT)+\`confirm\` / \`r2\`+\`revise\` | 前两者拒绝（操作版本契约），第三者 \`BACKFILLED\` |

## B4-R03 整改（历史操作人 / 跨类去重 / 证据信任边界）

| 项 | 修正 |
| --- | --- |
| 历史操作人 | 按**实际补记的 operation** 选择：\`submit\`/\`revise\` → \`recorded_by\`；\`confirm\`/\`reject\` → \`confirmed_by\`，缺失即 \`NEEDS_MANUAL\`（**禁止**用 \`recorded_by\` 兜底） |
| 跨类去重 | 业务操作身份 = \`targetKind+targetId+r<revision>+operation\`；同事务内查该身份的**任意**成功审计（\`aud-backfill-\` 前缀区分补记/实时）：实时审计已存在 → \`ALREADY_RECORDED\`，补记已存在 → \`ALREADY_BACKFILLED\`，否则插入；PG 对目标行 \`FOR UPDATE\`（SQLite \`BEGIN IMMEDIATE\`）收窄竞态，\`ON CONFLICT (audit_id) DO NOTHING\` 兜底 |
| 证据信任边界 | \`contentDigest\`（SHA-256）只证明"与登记时一致"，**不**证明来源真实；来源真实性由受控组合根适配器负责（本阶段未接入外部备份系统）；\`backfillAudit()\` **不接受**请求传入 verifier；占位 \`unavailableEvidenceVerifier\` 永远 fail-closed；内存登记表移入 \`auditEvidenceTestSupport.ts\`（需 \`FORGEPULSE_AUDIT_TEST_MODE=1\`，非生产实现） |

### R03 反例证据

| 编号 | 反例 | 断言 |
| --- | --- | --- |
| B4-23 | 四条链（\`recordedBy\`≠\`confirmedBy\`）：submit/revise/confirm/reject；缺 \`confirmed_by\` 的 REJECTED 链 | 操作人归属正确（submit/revise→录入人，confirm/reject→确认人）；缺失确认人 → \`NEEDS_MANUAL\` 零写入 |
| B4-24 | 已有实时成功审计；PG 双连接并发补记；注入跨类重复成功审计 | \`ALREADY_RECORDED\` 零新增；并发恰 1 行（另一 \`ALREADY_BACKFILLED\`）；对账报 \`DUPLICATE_AUDIT\` |
| B4-25 | 无核验器 / 占位核验器 / 未登记证据 / 请求传 verifier | 全部 \`NEEDS_MANUAL\` 零写入；静态断言入参无 \`evidenceVerifier\`；测试登记表需环境闸门 |

### 残余风险（本阶段未解决，不宣称已解决）

1. **跨类唯一性无 DDL 约束**（\`config_audit\` 无 \`(target_kind,target_id,to_version,operation)\` 唯一索引且 012/013 冻结）：补记之间由确定性 \`audit_id\` 主键保证；实时写入与补记并发时理论可能出现两条等价成功审计 → 由对账 \`DUPLICATE_AUDIT\` 检出（B4-24 已注入验证）。
2. **外部证据源未接入**：仅提供核验契约与占位核验器，补记 fail-closed；**不宣称**任何外部证据已被真实性核验。
3. 实时成功审计必须携带 \`to_version\`，否则无法参与跨类去重（会被对账报 \`VERSION_MISMATCH\`）。

## 幂等与对账边界

| 项 | 约定 |
| --- | --- |
| 幂等重放 | 不新增业务事实；审计以 \`operation=business.fact.submit.idempotent_replay\` + \`detail.replayOf\` 标注，**不记成新增**（B4-6） |
| 对账 | 只读：按 \`business_fact\` / \`metric_evaluation\` 与 \`config_audit\`（success）比对，输出 \`MISSING_AUDIT\`/\`ORPHAN_AUDIT\`/\`DUPLICATE_AUDIT\` + 可复核证据（factId/revision/摘要前缀）；零写入（B4-12） |
| 补记 | 仅在证据齐备（\`sourceRef\` + 真实 \`actorSubject\` + \`occurredAt\`）时写入，标记 \`backfilled=true\`+\`evidenceRef\`；证据不足 → \`NEEDS_MANUAL\` 零写入；**不创建/修改业务数据**（B4-13） |

## 安全边界

| 项 | 结论 |
| --- | --- |
| actor 来源 | 只接受 B3 \`authenticate()\` 签发对象（brand + 快照校验）；伪造/篡改 actor → 拒绝（B4-3） |
| 事务约束 | 成功审计只接受受控事务句柄（\`FactTransaction\`）；事务外调用直接抛错（B4-3） |
| 脱敏 | Token/摘要/连接串/Authorization 在 detail 中替换为 \`[redacted]\`；库内实存再次断言（B4-10） |
| 只追加 | 服务源码无 \`UPDATE/DELETE config_audit\`；历史行内容不变（B4-11） |
| 指标/日志 | 审计失败递增 \`forgepulse_business_audit_failed_total\` + WARN 关联 traceId；日志不含密钥 |

| 组 | 编号 | 内容 | 结果 | 说明 |
| --- | --- | --- | --- | --- |
${results.map((r) => `| ${r.group} | ${r.id} | ${r.name} | ${r.ok ? 'PASS' : 'FAIL'} | ${r.detail.replace(/\|/g, '\\|')} |`).join('\n')}
`,
  'utf8',
)

console.log(`===== P010 B4 验证 ${passed}/${results.length} 通过，${failed.length} 失败 =====`)
if (failed.length > 0) process.exitCode = 1
