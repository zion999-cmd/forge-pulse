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
import { BusinessAuditService, sanitizeAuditDetail, BUSINESS_AUDIT_FAILED, type AuditEntryInput } from '../../business/audit'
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
const audit = new BusinessAuditService({ now: () => T + 1000 })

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
async function auditRow(db: SqlDatabase, auditId: string): Promise<{ actor: string; result: string; operation: string; detail: unknown; scope_equipment_id: string | null; error_code: string | null } | undefined> {
  const row = await db.get<{ actor: string; result: string; operation: string; detail: unknown; scope_equipment_id: string | null; error_code: string | null }>(
    'SELECT actor, result, operation, detail, scope_equipment_id, error_code FROM config_audit WHERE audit_id = ?',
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
      const appended = await audit.recordSuccessWrite(tx, auditEntry(actor, { targetId: write.fact?.factId ?? 'b4-f1' }))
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
      await audit.recordSuccessWrite(tx, auditEntry(actor, { targetId: write.fact?.factId ?? 'b4-f1' }))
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
            await audit.recordSuccessWrite(tx, auditEntry(actor, { targetId: 'b4-f2' }))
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
      return audit.recordSuccessWrite(tx, auditEntry(actor, { targetId: 'b4-f2b' }))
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
      await audit.recordSuccessWrite(tx, auditEntry(actor, { targetId: 'b4-f1', detail: { status: 'DRAFT' } }))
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
      await audit.recordSuccessWrite(tx, auditEntry(actor, { targetId: 'b4-f1' }))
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
      await audit.recordSuccessWrite(tx, auditEntry(actor, { targetId: 'b4-f1' }))
    })
    const auditBefore = await countAudit(db)

    // (a) 只读事务内写审计 → 必须被数据库拒绝（真实只读边界）
    const readOnlyAttempt = await assertReject(
      () =>
        db.readOnly(async (ro) => {
          await audit.insertForTest(ro, 'REPLAY_READONLY', auditEntry(actor, { operation: 'business.metric.replay', targetKind: 'metric_evaluation', targetId: 'b4-ev' }))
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
      await audit.recordSuccessWrite(tx, auditEntry(actor, { targetId: 'b4-f1' }))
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

await scenario('F', 'B4-13', '审计补记：证据不足 → NEEDS_MANUAL 且零写入；证据充分才补记', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await resetAll()
    await seedHierarchy(db)
    const recorder = await seedPrincipal(db, 'b4-recorder')
    void recorder
    // 证据不足（缺 sourceRef）
    const insufficient = await audit.backfillAudit(db, {
      targetKind: 'business_fact',
      targetId: 'b4-bf-1',
      operation: 'business.fact.submit',
      evidence: { sourceRef: null, actorSubject: 'b4-recorder', occurredAt: T },
    })
    assertEq(insufficient.status, 'NEEDS_MANUAL', `${db.dialect}: 证据不足应 NEEDS_MANUAL`)
    assertEq(await countAudit(db), 0, `${db.dialect}: 证据不足不得写审计`)
    // 证据中的主体不存在 → 同样 NEEDS_MANUAL（不虚构 actor）
    const ghost = await audit.backfillAudit(db, {
      targetKind: 'business_fact',
      targetId: 'b4-bf-1',
      operation: 'business.fact.submit',
      evidence: { sourceRef: 'backup://x', actorSubject: 'ghost-subject', occurredAt: T },
    })
    assertEq(ghost.status, 'NEEDS_MANUAL', `${db.dialect}: 主体不存在应 NEEDS_MANUAL`)
    assertEq(await countAudit(db), 0, `${db.dialect}: 不得虚构 actor 写审计`)
    // 证据充分 → 补记并标记 backfilled
    const ok = await audit.backfillAudit(db, {
      targetKind: 'business_fact',
      targetId: 'b4-bf-1',
      operation: 'business.fact.submit',
      evidence: { sourceRef: 'backup://2026-12-01/audit-gap-1', actorSubject: 'b4-recorder', occurredAt: T + 500, note: '从备份片段还原' },
    })
    assertEq(ok.status, 'BACKFILLED', `${db.dialect}: 证据充分应补记`)
    const row = await auditRow(db, ok.auditId as string)
    assertEq((row?.detail as { backfilled?: boolean })?.backfilled, true, '补记应显式标记 backfilled')
    assertEq((row?.detail as { evidenceRef?: string })?.evidenceRef, 'backup://2026-12-01/audit-gap-1', '补记应记录证据引用')
    assertEq(row?.actor, 'b4-recorder', '补记 actor 来自证据（真实主体）')
    // 补记不创建业务数据
    assertEq(await countFacts(db), 0, `${db.dialect}: 补记不得创建业务事实`)
  }
  return '双方言：证据不足/主体不存在 → NEEDS_MANUAL 零写入；证据充分 → BACKFILLED（标记 backfilled + evidenceRef）'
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
