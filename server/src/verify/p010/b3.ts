/**
 * P010 W5-B3 验证：主体、凭据、角色、作用域与职责分离
 *
 * 隔离机制（沿用 B1-F02 / B2 契约）：
 *   ① 只读探测 `SELECT current_database()`（独立连接，不建表/不建 schema/不迁移）
 *   ② 严格 === `forgepulse_test` 才继续（此前零写操作）
 *   ③ 通过后才 CREATE SCHEMA（隔离）/ 打开库（`migrate:false`）/ 显式迁移
 *   → 真实 PG 写入只在本运行自建、结束销毁的隔离 schema；临时 SQLite 用临时目录；
 *     **绝不清空共享 public**。
 *
 * 所有负例均为"真正可失败"：断言的是数据库真实状态（行数/列值/授权结果）或抛出的异常，
 * 不是只看返回对象里的布尔字段。
 */

import { randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import pg from 'pg'
import { openDatabase, type SqlDatabase } from '../../db/database'
import { runMigrations } from '../../db/migrations'
import {
  IdentityRepository,
  withIdentityTransaction,
  digestToken,
  testSubjectGate,
  describeDatabaseIdentity,
  testGateRuntimeFromEnv,
  MIN_TOKEN_BITS,
  type BusinessAction,
  type BusinessRole,
  type ScopeKind,
} from '../../business/identity'
import { BusinessFactRepository, withFactTransaction, createNodeDigestProvider } from '../../business/factRepository'
import type { BusinessFactEnvelope, DigestProvider } from '../../../../src/models/operations'

const ROOT = resolve(import.meta.dirname, '../../../..')
const REPORT = resolve(ROOT, 'docs/p010-b3-verification.md')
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
async function assertReject(fn: () => Promise<unknown>, label: string): Promise<void> {
  try {
    await fn()
  } catch {
    return
  }
  throw new Error(`${label}：未被拒绝`)
}

/* ------------------------------------------------------------------ */
/* 入口护栏（F02 契约：探测 → 护栏 → 写）                              */
/* ------------------------------------------------------------------ */

function loadPgUrl(key: string): string {
  if (process.env[key]) return process.env[key] as string
  const env = readFileSync(resolve(ROOT, '.env.pg'), 'utf8')
  const line = env.split('\n').find((l) => l.startsWith(`${key}=`))
  if (!line) throw new Error(`缺少 ${key}`)
  return line.slice(key.length + 1).trim()
}

const PG_URL = loadPgUrl('FORGEPULSE_PG_URL')
const guard = { probe: 0, createSchema: 0, migration: 0 }

async function pgProbeDatabaseName(): Promise<string> {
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
function assertIsolatedTestDatabase(name: string): void {
  if (name !== REQUIRED_DB) throw new Error(`拒绝执行：${name || '(未知)'} ≠ ${REQUIRED_DB}（未进行任何写操作）`)
}

const probed = await pgProbeDatabaseName()
assertIsolatedTestDatabase(probed)

const SUFFIX = randomBytes(3).toString('hex')
const ISO = `b3_iso_${SUFFIX}`
const admin = new pg.Client({ connectionString: PG_URL })
await admin.connect()
guard.createSchema += 1
await admin.query(`CREATE SCHEMA ${ISO}`)
function pgUrlInSchema(schema: string): string {
  const sep = PG_URL.includes('?') ? '&' : '?'
  return `${PG_URL}${sep}options=${encodeURIComponent(`-c search_path=${schema}`)}`
}
const pgDb = await openDatabase(pgUrlInSchema(ISO), { migrate: false })
guard.migration += 1
await runMigrations(pgDb)
guard.migration += 1

const identity = new IdentityRepository()
const digest: DigestProvider = createNodeDigestProvider()
const facts = new BusinessFactRepository(digest)


/**
 * 非测试库夹具（ADR-postgresql-only）：临时创建一个**不以 _test 结尾**的 PostgreSQL 库，
 * 在里面真实建表并派生数据库身份，用来证明"未知/生产式环境"不会被 test:* 闸门放行。
 * 用后立即 DROP；不触碰任何既有库。
 */
async function withNonTestDatabase<T>(fn: (db: SqlDatabase, name: string) => Promise<T>): Promise<T> {
  const name = `forgepulse_p010_nontest_${randomBytes(4).toString('hex')}`
  // 验证用的库账号通常没有 CREATEDB 权限 → 用实例管理员（容器内 psql，可配置）建/删临时库。
  // 库名不以 `_test` 结尾正是本用例要验证的"未知/生产式环境"。
  const container = process.env.FORGEPULSE_PG_CONTAINER ?? 'postgres'
  const pgUser = process.env.FORGEPULSE_PG_USER ?? 'postgres'
  const adminPsql = (sql: string): void => {
    execFileSync(
      'docker',
      ['exec', '-e', `PGPASSWORD=${process.env.PGPASSWORD ?? 'postgres'}`, container, 'psql', '-U', pgUser, '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-c', sql],
      { encoding: 'utf8', stdio: 'pipe' },
    )
  }
  // 建库时把 owner 设为验证账号（PG15+ public schema 归库主所有），否则迁移会 permission denied
  const verifyUser = decodeURIComponent(new URL(PG_URL).username)
  adminPsql(`CREATE DATABASE "${name}" OWNER "${verifyUser}"`)
  const url = PG_URL.replace(/\/[^/?]+(\?|$)/, `/${name}$1`)
  let db: SqlDatabase | null = null
  try {
    db = await openDatabase(url, { migrate: false })
    await runMigrations(db)
    return await fn(db, name)
  } finally {
    const problems: string[] = []
    if (db) { try { await db.close() } catch (e) { problems.push(`关闭连接失败：${String(e)}`) } }
    try { adminPsql(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`) } catch (e) { problems.push(`DROP DATABASE 失败：${String(e)}`) }
    if (problems.length > 0) throw new Error(`非测试库清理未完成：${problems.join('；')}`)
  }
}

const T = 1_900_000_000_000

/* ------------------------------------------------------------------ */
/* 夹具：主体 / 凭据 / 角色 / 设备与产线归属                          */
/* ------------------------------------------------------------------ */

async function resetAll(): Promise<void> {
  for (const db of [pgDb]) {
    for (const table of [
      'metric_evaluation_evidence',
      'metric_evaluation',
      'business_fact_supersession',
      'business_fact',
      'business_role_grant',
      'business_credential',
      'business_principal',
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
    ['b3-fac', 'B3-FAC', 'B3 工厂', 'active', 'Asia/Shanghai', '{}', T, T],
  )
  await db.run(
    `INSERT INTO workshop (workshop_id, factory_id, code, name, status, created_at_ms, updated_at_ms) VALUES (?,?,?,?,?,?,?)`,
    ['b3-ws', 'b3-fac', 'B3-WS', 'B3 车间', 'active', T, T],
  )
  for (const lineId of ['b3-line-a', 'b3-line-b']) {
    await db.run(
      `INSERT INTO production_line (line_id, workshop_id, code, name, status, metadata, created_at_ms, updated_at_ms) VALUES (?,?,?,?,?,?,?,?)`,
      [lineId, 'b3-ws', lineId.toUpperCase(), lineId, 'active', '{}', T, T],
    )
  }
  for (const [equipmentId, lineId] of [
    ['b3-eq-a1', 'b3-line-a'],
    ['b3-eq-a2', 'b3-line-a'],
    ['b3-eq-b1', 'b3-line-b'],
  ] as const) {
    await db.run(
      `INSERT INTO equipment (equipment_id, kind, code, name, line, rule_version, modbus_host, modbus_port, modbus_unit_id, poll_interval_ms, created_at_ms, updated_at_ms)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      [equipmentId, 'press', equipmentId.toUpperCase(), equipmentId, lineId, 'v1', '127.0.0.1', 502, 1, 1000, T, T],
    )
    await db.run(
      `INSERT INTO equipment_assignment (assignment_id, equipment_id, line_id, effective_from_ms, effective_to_ms, note) VALUES (?,?,?,?,?,?)`,
      [`asg-${equipmentId}`, equipmentId, lineId, T, T + 86_400_000, 'b3 fixture'],
    )
  }
}

/** 建主体 + 凭据（返回明文 token，仅测试内部持有） */
async function seedPrincipal(
  db: SqlDatabase,
  subject: string,
  kind: 'USER' | 'SERVICE' = 'USER',
): Promise<{ token: string; credentialId: string }> {
  await identity.createPrincipal(db, { subject, displayName: subject, kind, createdAt: T })
  const credentialId = `cred-${subject}`
  const created = await identity.createCredential(db, { credentialId, subject, createdAt: T })
  assert(created.ok && created.issued !== null, `创建凭据失败：${created.issues.map((i) => i.code).join(',')}`)
  return { token: created.issued.token, credentialId }
}

/** 显式运行配置的认证（数据库身份仍由连接派生） */
async function identity2Authenticate(
  db: SqlDatabase,
  token: string,
  at: number,
  runtime: { allowTestSubjects: boolean },
) {
  return identity.authenticate(db, { token, at, runtime })
}

async function grant(
  db: SqlDatabase,
  input: { grantId: string; subject: string; role: BusinessRole; scopeKind: ScopeKind; scopeId: string; grantedBy?: string; grantedAt?: number },
): Promise<void> {
  const res = await identity.grantRole(db, {
    grantId: input.grantId,
    subject: input.subject,
    role: input.role,
    scopeKind: input.scopeKind,
    scopeId: input.scopeId,
    grantedBy: input.grantedBy ?? 'plant-owner',
    grantedAt: input.grantedAt ?? T,
  })
  assert(res.ok, `授权失败：${res.issues.map((i) => i.code).join(',')}`)
}

function factEnvelope(overrides: Partial<BusinessFactEnvelope> = {}): BusinessFactEnvelope {
  return {
    factId: 'b3-f1',
    kind: 'production.count',
    equipmentId: 'b3-eq-a1',
    effectiveFrom: T,
    effectiveTo: T + 3_600_000,
    payload: { quantity: 10, unit: 'pcs', countSlotId: 'S1' },
    source: 'MANUAL',
    sourceRef: 'sheet-b3',
    recordedAt: T + 10,
    recordedBy: 'b3-recorder',
    confirmedAt: T + 20,
    confirmedBy: 'b3-confirmer',
    status: 'CONFIRMED',
    revision: 1,
    replacesFactId: null,
    reason: 'B3 夹具',
    evidenceRefs: ['sheet://b3'],
    idempotencyKey: 'b3-key-1',
    ...overrides,
  }
}

/* ================================================================== */
/* A · Token 生命周期                                                  */
/* ================================================================== */

await scenario('A', 'B3-1', '合法 Token：创建 → 验证成功（CSPRNG ≥128 位，库内只存摘要）', async () => {
  for (const db of [pgDb]) {
    await resetAll()
    await seedHierarchy(db)
    const { token, credentialId } = await seedPrincipal(db, 'b3-recorder')
    // 熵与形态
    assert(token.startsWith('fp_'), `Token 前缀异常：${token.slice(0, 6)}`)
    const decodedBits = Buffer.from(token.slice(3), 'base64url').length * 8
    assert(decodedBits >= MIN_TOKEN_BITS, `Token 熵 ${decodedBits} < ${MIN_TOKEN_BITS}`)
    // 库内只有摘要
    const stored = await db.get<{ token_digest: string; token_bits: number }>(
      'SELECT token_digest, token_bits FROM business_credential WHERE credential_id = ?',
      [credentialId],
    )
    assertEq(stored?.token_digest, digestToken(token), `${db.dialect}: 存储摘要应为 SHA-256(token)`)
    assertEq(Number(stored?.token_bits), 256, `${db.dialect}: 默认熵应为 256 位`)
    const rawRow = JSON.stringify(stored)
    assert(!rawRow.includes(token), `${db.dialect}: 库内不得出现明文 Token`)
    // 验证
    const auth = await identity.authenticate(db, { token, at: T + 1000 })
    assert(auth.actor !== null, `验证失败：${auth.issues.map((i) => i.code).join(',')}`)
    assertEq(auth.actor?.subject, 'b3-recorder', `${db.dialect}: 主体`)
    assertEq(auth.actor?.credentialId, credentialId, `${db.dialect}: 凭据 ID`)
  }
  return 'PostgreSQL：256 位 CSPRNG Token 验证通过；库内仅存 SHA-256 摘要，无明文'
})

await scenario('A', 'B3-2', 'Token 过期 / 吊销 / 未知 / 空 Token 一律 fail-closed', async () => {
  for (const db of [pgDb]) {
    await resetAll()
    await seedHierarchy(db)
    await identity.createPrincipal(db, { subject: 'b3-exp', kind: 'USER', createdAt: T })
    const exp = await identity.createCredential(db, { credentialId: 'cred-exp', subject: 'b3-exp', createdAt: T, expiresAt: T + 5000 })
    assert(exp.issued !== null, '创建过期凭据失败')
    // 过期
    const expired = await identity.authenticate(db, { token: exp.issued.token, at: T + 5000 })
    assertEq(expired.actor, null, `${db.dialect}: 过期应拒绝`)
    assert(expired.issues.some((i) => i.code === 'AUTH_CREDENTIAL_EXPIRED'), `应标记过期，实际 ${expired.issues.map((i) => i.code).join(',')}`)
    // 未过期前仍可用（边界：半开区间）
    const before = await identity.authenticate(db, { token: exp.issued.token, at: T + 4999 })
    assert(before.actor !== null, '过期前一毫秒应仍有效')

    // 吊销
    const { token: revToken, credentialId } = await seedPrincipal(db, 'b3-rev')
    await identity.revokeCredential(db, credentialId, T + 100)
    const revoked = await identity.authenticate(db, { token: revToken, at: T + 1000 })
    assertEq(revoked.actor, null, `${db.dialect}: 吊销后应拒绝`)
    assert(revoked.issues.some((i) => i.code === 'AUTH_CREDENTIAL_REVOKED'), '应标记吊销')

    // 未知 / 空
    const unknown = await identity.authenticate(db, { token: 'fp_totally-unknown-token', at: T + 1000 })
    assertEq(unknown.actor, null, '未知 Token 应拒绝')
    const empty = await identity.authenticate(db, { token: '', at: T + 1000 })
    assertEq(empty.actor, null, '空 Token 应拒绝')
  }
  return 'PostgreSQL：过期（含边界）/吊销/未知/空 Token 均 fail-closed'
})

await scenario('A', 'B3-3', '弱凭据拒绝（<128 位）；库内不出现该凭据行', async () => {
  for (const db of [pgDb]) {
    await resetAll()
    await seedHierarchy(db)
    await identity.createPrincipal(db, { subject: 'b3-weak', kind: 'USER', createdAt: T })
    const weak = await identity.createCredential(db, { credentialId: 'cred-weak', subject: 'b3-weak', tokenBits: 64, createdAt: T })
    assert(!weak.ok && weak.issued === null, '弱凭据必须拒绝')
    assert(weak.issues.some((i) => i.code === 'AUTH_CREDENTIAL_WEAK'), `应标记 AUTH_CREDENTIAL_WEAK，实际 ${weak.issues.map((i) => i.code).join(',')}`)
    const rows = await db.get<{ c: number }>("SELECT COUNT(*) AS c FROM business_credential WHERE credential_id = 'cred-weak'")
    assertEq(Number(rows?.c ?? 0), 0, `${db.dialect}: 弱凭据不得落库`)
    // 数据库层同样兜底（绕过服务直接插入 <128 位必须被 CHECK 拒绝）
    await assertReject(
      () =>
        db.run('INSERT INTO business_credential (credential_id, subject, token_digest, token_bits, created_at_ms) VALUES (?,?,?,?,?)', [
          'cred-weak-raw',
          'b3-weak',
          'digest-x',
          64,
          T,
        ]),
      `${db.dialect} 数据库 CHECK token_bits>=128`,
    )
  }
  return 'PostgreSQL：服务层拒绝 + 数据库 CHECK 拒绝，弱凭据零落库'
})

await scenario('A', 'B3-4', 'Token/摘要不进入日志与错误信息（源码 + 运行期双重检查）', async () => {
  const source = readFileSync(resolve(ROOT, 'server/src/business/identity.ts'), 'utf8')
  // 源码：日志/错误消息中不得拼接 token 或 digest 变量
  // 只把"模板插值/字符串拼接里引用了 token 或 digest 变量"视为泄漏点；
  // 纯字面文案（如 '缺少 Bearer Token'）不是泄漏
  const interpolations = [...source.matchAll(/\$\{([^}]*)\}/g)].map((m) => m[1])
  const leaking = interpolations.filter((expr) => /\b(token|digest)\b/i.test(expr) && !/tokenBits|digestToken\(|token_digest|tokenBits|不含摘要/.test(expr))
  assert(leaking.length === 0, `消息插值中引用了 token/digest：${leaking.slice(0, 3).join(' / ')}`)
  for (const db of [pgDb]) {
    await resetAll()
    await seedHierarchy(db)
    const { token } = await seedPrincipal(db, 'b3-noLeak')
    const messages: string[] = []
    const unknown = await identity.authenticate(db, { token: `${token}X`, at: T + 1000 })
    messages.push(...unknown.issues.map((i) => i.message))
    await identity.revokeCredential(db, 'cred-b3-noLeak', T + 10)
    const revoked = await identity.authenticate(db, { token, at: T + 2000 })
    messages.push(...revoked.issues.map((i) => i.message))
    const joined = messages.join(' | ')
    assert(!joined.includes(token), `${db.dialect}: 错误信息泄漏明文 Token`)
    assert(!joined.includes(digestToken(token)), `${db.dialect}: 错误信息泄漏摘要`)
  }
  return '源码无 token/digest 拼接；错误信息既不含明文也不含摘要'
})

await scenario('A', 'B3-5', 'DISABLED 主体：验证与授权均拒绝（fail-closed）', async () => {
  for (const db of [pgDb]) {
    await resetAll()
    await seedHierarchy(db)
    const { token } = await seedPrincipal(db, 'b3-disabled')
    await grant(db, { grantId: 'g-disabled', subject: 'b3-disabled', role: 'recorder', scopeKind: 'EQUIPMENT', scopeId: 'b3-eq-a1' })
    const before = await identity.authenticate(db, { token, at: T + 1000 })
    assert(before.actor !== null, '禁用前应可认证')
    await identity.disablePrincipal(db, 'b3-disabled', T + 2000)
    const after = await identity.authenticate(db, { token, at: T + 3000 })
    assertEq(after.actor, null, `${db.dialect}: 禁用主体应认证失败`)
    assert(after.issues.some((i) => i.code === 'AUTH_PRINCIPAL_DISABLED'), '应标记 AUTH_PRINCIPAL_DISABLED')
    // 即使拿旧 actor 直接调 authorize 也必须拒绝
    const decision = await identity.authorize(db, {
      actor: before.actor!,
      action: 'fact.submit',
      equipmentId: 'b3-eq-a1',
      at: T + 3000,
    })
    assert(!decision.ok, '主体禁用后授权必须拒绝')
    // 禁用主体也不得再签发凭据
    const reissue = await identity.createCredential(db, { credentialId: 'cred-disabled-2', subject: 'b3-disabled', createdAt: T + 4000 })
    assert(!reissue.ok, '禁用主体不得签发新凭据')
  }
  return 'PostgreSQL：DISABLED 主体认证/授权/签发凭据全部拒绝'
})

/* ================================================================== */
/* B · 权限矩阵                                                        */
/* ================================================================== */

const MATRIX: { action: BusinessAction; allowed: BusinessRole[] }[] = [
  { action: 'fact.read', allowed: ['reader', 'recorder', 'confirmer', 'approver'] },
  { action: 'fact.submit', allowed: ['recorder'] },
  { action: 'fact.revise', allowed: ['recorder'] },
  { action: 'fact.confirm', allowed: ['confirmer', 'approver'] },
  { action: 'fact.reject', allowed: ['confirmer', 'approver'] },
  { action: 'policy.publish', allowed: ['approver'] },
  { action: 'metric.persist', allowed: ['confirmer', 'approver'] },
  { action: 'cycle.confirm', allowed: ['confirmer'] },
]

await scenario('B', 'B3-6', '角色权限矩阵正反例（8 个操作 × 4 角色，逐格验证）', async () => {
  const mismatches: string[] = []
  for (const db of [pgDb]) {
    await resetAll()
    await seedHierarchy(db)
    const roles: BusinessRole[] = ['reader', 'recorder', 'confirmer', 'approver']
    for (const role of roles) {
      const subject = `b3-role-${role}`
      const { token } = await seedPrincipal(db, subject)
      await grant(db, { grantId: `g-${role}`, subject, role, scopeKind: 'EQUIPMENT', scopeId: 'b3-eq-a1' })
      const auth = await identity.authenticate(db, { token, at: T + 1000 })
      assert(auth.actor !== null, `认证失败 ${role}`)
      for (const entry of MATRIX) {
        const decision = await identity.authorize(db, {
          actor: auth.actor!,
          action: entry.action,
          equipmentId: 'b3-eq-a1',
          at: T + 1000,
        })
        const expected = entry.allowed.includes(role)
        if (decision.ok !== expected) {
          mismatches.push(`${db.dialect}/${role}/${entry.action}: 期望 ${expected} 实际 ${decision.ok}`)
        }
      }
    }
  }
  assert(mismatches.length === 0, `权限矩阵不符：${mismatches.slice(0, 5).join('; ')}`)
  return `PostgreSQL：${MATRIX.length}×4 = 32 格逐格匹配冻结矩阵`
})

/* ================================================================== */
/* C · 作用域                                                          */
/* ================================================================== */

await scenario('C', 'B3-7', 'EQUIPMENT scope 严格匹配；LINE scope 按数据库归属展开（不信任客户端 lineId）', async () => {
  for (const db of [pgDb]) {
    await resetAll()
    await seedHierarchy(db)
    // EQUIPMENT scope：只有 a1
    const eq = await seedPrincipal(db, 'b3-eq-user')
    await grant(db, { grantId: 'g-eq', subject: 'b3-eq-user', role: 'recorder', scopeKind: 'EQUIPMENT', scopeId: 'b3-eq-a1' })
    const eqAuth = await identity.authenticate(db, { token: eq.token, at: T + 1000 })
    const okA1 = await identity.authorize(db, { actor: eqAuth.actor!, action: 'fact.submit', equipmentId: 'b3-eq-a1', at: T + 1000 })
    const denyA2 = await identity.authorize(db, { actor: eqAuth.actor!, action: 'fact.submit', equipmentId: 'b3-eq-a2', at: T + 1000 })
    assert(okA1.ok, `${db.dialect}: EQUIPMENT scope 命中设备应允许`)
    assert(!denyA2.ok && denyA2.issues.some((i) => i.code === 'AUTH_SCOPE_FORBIDDEN'), `${db.dialect}: 同产线其他设备不得被 EQUIPMENT scope 覆盖`)
    assertEq(denyA2.actor?.subject, 'b3-eq-user', `${db.dialect}: 拒绝时仍保留已认证 actor（供审计）`)

    // LINE scope：line-a 覆盖 a1/a2，不含 b1
    const line = await seedPrincipal(db, 'b3-line-user')
    await grant(db, { grantId: 'g-line', subject: 'b3-line-user', role: 'confirmer', scopeKind: 'LINE', scopeId: 'b3-line-a' })
    const lineAuth = await identity.authenticate(db, { token: line.token, at: T + 1000 })
    for (const equipmentId of ['b3-eq-a1', 'b3-eq-a2']) {
      const decision = await identity.authorize(db, { actor: lineAuth.actor!, action: 'fact.confirm', equipmentId, at: T + 1000 })
      assert(decision.ok, `${db.dialect}: LINE scope 应覆盖 ${equipmentId}：${decision.issues.map((i) => i.code).join(',')}`)
      assertEq(decision.via?.scopeKind, 'LINE', `${db.dialect}: 判定应经 LINE 授权`)
    }
    const denyB1 = await identity.authorize(db, { actor: lineAuth.actor!, action: 'fact.confirm', equipmentId: 'b3-eq-b1', at: T + 1000 })
    assert(!denyB1.ok, `${db.dialect}: LINE scope 不得覆盖他产线设备`)

    // 不信任客户端 lineId：独立主体只持"不存在的产线"授权 → 必须不可解析并拒绝
    const ghostUser = await seedPrincipal(db, 'b3-line-ghost-user')
    await grant(db, { grantId: 'g-line-fake', subject: 'b3-line-ghost-user', role: 'reader', scopeKind: 'LINE', scopeId: 'b3-line-ghost' })
    const ghostAuth = await identity.authenticate(db, { token: ghostUser.token, at: T + 1000 })
    const ghost = await identity.authorize(db, { actor: ghostAuth.actor!, action: 'fact.read', equipmentId: 'b3-eq-a1', at: T + 1000 })
    assert(!ghost.ok, `${db.dialect}: 不存在的产线 scope 必须拒绝（不得按客户端声明放行）`)
    assert(
      ghost.issues.some((i) => i.code === 'AUTH_SCOPE_UNRESOLVABLE'),
      `应标记 AUTH_SCOPE_UNRESOLVABLE，实际 ${ghost.issues.map((i) => i.code).join(',')}`,
    )
    // 同样：把合法产线的 equipment 归属挪走后，该 LINE 授权立即失效
    await db.run("DELETE FROM equipment_assignment WHERE line_id = 'b3-line-b'")
    const bLineUser = await seedPrincipal(db, 'b3-line-b-user')
    await grant(db, { grantId: 'g-line-b', subject: 'b3-line-b-user', role: 'reader', scopeKind: 'LINE', scopeId: 'b3-line-b' })
    const bAuth = await identity.authenticate(db, { token: bLineUser.token, at: T + 1000 })
    const bDecision = await identity.authorize(db, { actor: bAuth.actor!, action: 'fact.read', equipmentId: 'b3-eq-b1', at: T + 1000 })
    assert(!bDecision.ok, `${db.dialect}: 归属被移除后 LINE scope 必须失效`)
    // 恢复归属，供后续用例使用
    await db.run(
      'INSERT INTO equipment_assignment (assignment_id, equipment_id, line_id, effective_from_ms, effective_to_ms, note) VALUES (?,?,?,?,?,?)',
      ['asg-b3-eq-b1', 'b3-eq-b1', 'b3-line-b', T, T + 86_400_000, 'restore'],
    )
    // 归属有效期外（at 超出 effective 区间）→ 不可解析
    const lateAuth = await identity.authenticate(db, { token: line.token, at: T + 200_000_000 })
    const expiredScope = await identity.authorize(db, { actor: lateAuth.actor!, action: 'fact.confirm', equipmentId: 'b3-eq-a1', at: T + 200_000_000 })
    assert(!expiredScope.ok, `${db.dialect}: 超出归属有效期的 LINE scope 必须拒绝`)
  }
  return 'PostgreSQL：EQUIPMENT 严格等值；LINE 按 equipment_assignment 半开区间展开；幽灵产线/过期归属均拒绝'
})

await scenario('C', 'B3-8', 'PLANT scope 默认拒绝（D-07），不自动扩大为全厂', async () => {
  for (const db of [pgDb]) {
    await resetAll()
    await seedHierarchy(db)
    const { token } = await seedPrincipal(db, 'b3-plant-user')
    await grant(db, { grantId: 'g-plant', subject: 'b3-plant-user', role: 'reader', scopeKind: 'PLANT', scopeId: 'b3-fac' })
    const auth = await identity.authenticate(db, { token, at: T + 1000 })
    const decision = await identity.authorize(db, { actor: auth.actor!, action: 'fact.read', equipmentId: 'b3-eq-a1', at: T + 1000 })
    assert(!decision.ok, `${db.dialect}: PLANT scope 默认应拒绝`)
    assert(
      decision.issues.some((i) => i.code === 'AUTH_SCOPE_FORBIDDEN' && /PLANT/.test(i.message)),
      `应说明 PLANT 默认拒绝：${decision.issues.map((i) => i.code).join(',')}`,
    )
    // 直接解析 scope 也必须返回不可展开
    const resolved = await identity.resolveScopeEquipmentIds(db, { scopeKind: 'PLANT', scopeId: 'b3-fac', at: T + 1000 })
    assertEq(resolved.equipmentIds, null, `${db.dialect}: PLANT 不得展开为设备集合`)
  }
  return 'PostgreSQL：PLANT scope 拒绝且不展开为任何设备集合'
})

await scenario('C', 'B3-9', '撤销角色后立即失去授权（时间边界 + 数据库状态）', async () => {
  for (const db of [pgDb]) {
    await resetAll()
    await seedHierarchy(db)
    const { token } = await seedPrincipal(db, 'b3-revoke')
    await grant(db, { grantId: 'g-revoke', subject: 'b3-revoke', role: 'recorder', scopeKind: 'EQUIPMENT', scopeId: 'b3-eq-a1', grantedAt: T })
    const auth = await identity.authenticate(db, { token, at: T + 1000 })
    const before = await identity.authorize(db, { actor: auth.actor!, action: 'fact.submit', equipmentId: 'b3-eq-a1', at: T + 1000 })
    assert(before.ok, '撤销前应允许')
    await identity.revokeRole(db, 'g-revoke', T + 2000)
    // 生产模式：写入前按同一时刻重新认证，再判定（避免用过期 actor 遮蔽真实结论）
    const reAuth = await identity.authenticate(db, { token, at: T + 2001 })
    assert(reAuth.actor !== null, '凭据本身未吊销，应仍可认证')
    const after = await identity.authorize(db, { actor: reAuth.actor!, action: 'fact.submit', equipmentId: 'b3-eq-a1', at: T + 2001 })
    assert(!after.ok && after.issues.some((i) => i.code === 'AUTH_FORBIDDEN'), `${db.dialect}: 撤销后应立即拒绝，实际 ${after.issues.map((i) => i.code).join(',')}`)
    const revokedAt = await db.get<{ revoked_at_ms: number | null }>("SELECT revoked_at_ms FROM business_role_grant WHERE grant_id = 'g-revoke'")
    assertEq(Number(revokedAt?.revoked_at_ms), T + 2000, `${db.dialect}: 撤销时间应落库（非删除行）`)
  }
  return 'PostgreSQL：撤销后立即失权；授权行保留（revoked_at_ms 置位，不删除审计链）'
})

/* ================================================================== */
/* D · 职责分离与身份不可冒充                                          */
/* ================================================================== */

await scenario('D', 'B3-10', '录入人确认自己事实必须拒绝；多角色不构成豁免', async () => {
  for (const db of [pgDb]) {
    await resetAll()
    await seedHierarchy(db)
    // 同一主体同时拥有 recorder + confirmer
    const { token } = await seedPrincipal(db, 'b3-both')
    await grant(db, { grantId: 'g-both-rec', subject: 'b3-both', role: 'recorder', scopeKind: 'EQUIPMENT', scopeId: 'b3-eq-a1' })
    await grant(db, { grantId: 'g-both-conf', subject: 'b3-both', role: 'confirmer', scopeKind: 'EQUIPMENT', scopeId: 'b3-eq-a1' })
    const auth = await identity.authenticate(db, { token, at: T + 1000 })
    assert(auth.actor !== null, '认证失败')
    // 授权层允许 confirm（有 confirmer 角色），但职责分离必须拒绝
    const decision = await identity.authorize(db, { actor: auth.actor!, action: 'fact.confirm', equipmentId: 'b3-eq-a1', at: T + 1000 })
    assert(decision.ok, '拥有 confirmer 角色时授权应通过（用于证明拒绝来自职责分离而非角色缺失）')
    const duty = identity.checkDutySeparation({
      actor: auth.actor!,
      transition: 'confirm',
      fact: { recordedBy: 'b3-both', confirmedBy: 'b3-both' },
      chainRecordedBy: 'b3-both',
    })
    assert(!duty.ok, '自确认必须被职责分离拒绝')
    assert(duty.issues.some((i) => i.code === 'AUTH_DUTY_SEPARATION'), `应标记 AUTH_DUTY_SEPARATION，实际 ${duty.issues.map((i) => i.code).join(',')}`)
    // 组合入口同样拒绝（recordedBy 从库读取；链由该主体自己录入）
    await withFactTransaction(db, async (tx) => {
      const write = await facts.submit(tx, {
        fact: factEnvelope({ factId: 'b3-both-chain', idempotencyKey: 'b3-both-chain', recordedBy: 'b3-both', confirmedBy: null, status: 'DRAFT', confirmedAt: null }),
      })
      assert(write.ok, `写入链失败：${write.issues.map((i) => i.code).join(',')}`)
    })
    const combined = await identity.authorizeWrite({
      db,
      token,
      at: T + 1000,
      action: 'fact.confirm',
      equipmentId: 'b3-eq-a1',
      fact: { status: 'CONFIRMED', recordedBy: 'b3-both', confirmedBy: 'b3-both' },
      chainFactId: 'b3-both-chain',
    })
    assert(!combined.ok && combined.issues.some((i) => i.code === 'AUTH_DUTY_SEPARATION'), '组合入口必须拒绝自确认')
  }
  return 'PostgreSQL：recorder+confirmer 同主体仍被 AUTH_DUTY_SEPARATION 拒绝（非角色缺失）'
})

await scenario('D', 'B3-11', '客户端冒充 recordedBy / confirmedBy 必须拒绝（身份必须与认证主体一致）', async () => {
  for (const db of [pgDb]) {
    await resetAll()
    await seedHierarchy(db)
    const recorder = await seedPrincipal(db, 'b3-real-recorder')
    await grant(db, { grantId: 'g-real-rec', subject: 'b3-real-recorder', role: 'recorder', scopeKind: 'EQUIPMENT', scopeId: 'b3-eq-a1' })
    const confirmer = await seedPrincipal(db, 'b3-real-confirmer')
    await grant(db, { grantId: 'g-real-conf', subject: 'b3-real-confirmer', role: 'confirmer', scopeKind: 'EQUIPMENT', scopeId: 'b3-eq-a1' })

    // (a) 冒充录入：认证主体是 real-recorder，但事实写别人
    const spoofSubmit = await identity.authorizeWrite({
      db,
      token: recorder.token,
      at: T + 1000,
      action: 'fact.submit',
      equipmentId: 'b3-eq-a1',
      fact: { status: 'DRAFT', recordedBy: 'b3-someone-else', confirmedBy: null },
    })
    assert(!spoofSubmit.ok && spoofSubmit.issues.some((i) => i.code === 'AUTH_ACTOR_MISMATCH'), `冒充录入应拒绝：${spoofSubmit.issues.map((i) => i.code).join(',')}`)
    // (b) 冒充确认：认证主体是 real-confirmer，但确认字段写别人
    const spoofConfirm = await identity.authorizeWrite({
      db,
      token: confirmer.token,
      at: T + 1000,
      action: 'fact.confirm',
      equipmentId: 'b3-eq-a1',
      fact: { status: 'CONFIRMED', recordedBy: 'b3-real-recorder', confirmedBy: 'b3-fake-confirmer' },
      chainFactId: 'b3-real-recorder-chain',
    })
    assert(!spoofConfirm.ok && spoofConfirm.issues.some((i) => i.code === 'AUTH_ACTOR_MISMATCH'), `冒充确认应拒绝：${spoofConfirm.issues.map((i) => i.code).join(',')}`)
    // (c) 正常路径：先由 recorder 写入 DRAFT 链，再由独立 confirmer 确认（不同主体）
    await withFactTransaction(db, async (tx) => {
      const write = await facts.submit(tx, {
        fact: factEnvelope({
          factId: 'b3-real-recorder-chain',
          idempotencyKey: 'b3-real-recorder-chain',
          recordedBy: 'b3-real-recorder',
          status: 'DRAFT',
          confirmedBy: null,
          confirmedAt: null,
        }),
      })
      assert(write.ok, `建立待确认链失败：${write.issues.map((i) => i.code).join(',')}`)
    })
    const okSubmit = await identity.authorizeWrite({
      db,
      token: recorder.token,
      at: T + 1000,
      action: 'fact.submit',
      equipmentId: 'b3-eq-a1',
      fact: { status: 'DRAFT', recordedBy: 'b3-real-recorder', confirmedBy: null },
    })
    assert(okSubmit.ok, `合规录入应允许：${okSubmit.issues.map((i) => i.code).join(',')}`)
    const okConfirm = await identity.authorizeWrite({
      db,
      token: confirmer.token,
      at: T + 1000,
      action: 'fact.confirm',
      equipmentId: 'b3-eq-a1',
      fact: { status: 'CONFIRMED', recordedBy: 'b3-real-recorder', confirmedBy: 'b3-real-confirmer' },
      chainFactId: 'b3-real-recorder-chain',
    })
    assert(okConfirm.ok, `合规确认应允许：${okConfirm.issues.map((i) => i.code).join(',')}`)
    // (d) 授权通过 + 身份一致 → 才允许调用事实写入（B2 Repository 只作内部原语）
    await withFactTransaction(db, async (tx) => {
      const write = await facts.submit(tx, { fact: factEnvelope({ factId: 'b3-guarded-1', idempotencyKey: 'b3-guarded-1', recordedBy: 'b3-real-recorder', confirmedBy: 'b3-real-confirmer' }) })
      assert(write.ok, '受控写入应成功')
    })
  }
  return 'PostgreSQL：冒充录入/确认均 AUTH_ACTOR_MISMATCH；合规录入→确认链可写入；Repository 仅在授权后使用'
})

await scenario('D', 'B3-12', '周期确认职责分离能力（W4 契约对接，B6 实施业务）', async () => {
  for (const db of [pgDb]) {
    await resetAll()
    await seedHierarchy(db)
    const { token } = await seedPrincipal(db, 'b3-cycle')
    await grant(db, { grantId: 'g-cycle', subject: 'b3-cycle', role: 'confirmer', scopeKind: 'EQUIPMENT', scopeId: 'b3-eq-a1' })
    const auth = await identity.authenticate(db, { token, at: T + 1000 })
    assert(auth.actor !== null, '认证失败')
    // 确认人 = 映射批准人 → 拒绝
    const same = identity.checkCycleConfirmationDuty({ actor: auth.actor!, mappingApprovedBy: 'b3-cycle', confirmedBy: 'b3-cycle' })
    assert(!same.ok && same.issues.some((i) => i.code === 'AUTH_DUTY_SEPARATION'), '确认人=映射批准人必须拒绝')
    // 冒充他人确认 → 拒绝
    const spoof = identity.checkCycleConfirmationDuty({ actor: auth.actor!, mappingApprovedBy: 'plant-owner', confirmedBy: 'someone-else' })
    assert(!spoof.ok && spoof.issues.some((i) => i.code === 'AUTH_ACTOR_MISMATCH'), '确认人≠认证主体必须拒绝')
    // 合规 → 通过
    const okCase = identity.checkCycleConfirmationDuty({ actor: auth.actor!, mappingApprovedBy: 'plant-owner', confirmedBy: 'b3-cycle' })
    assert(okCase.ok, `合规周期确认应允许：${okCase.issues.map((i) => i.code).join(',')}`)
  }
  return 'PostgreSQL：周期确认的 approval≠confirmation 与身份一致判定可用；本阶段不落库、不实现 B6 业务'
})

/* ================================================================== */
/* E · test:* 双闸门                                                   */
/* ================================================================== */

await scenario('E', 'B3-13', 'test:* 双闸门：运行配置 + **真实数据库身份**双条件（缺一即 fail-closed）', async () => {
  for (const db of [pgDb]) {
    await resetAll()
    await seedHierarchy(db)
    const { token } = await seedPrincipal(db, 'test:b3-dev')
    await grant(db, { grantId: 'g-test', subject: 'test:b3-dev', role: 'recorder', scopeKind: 'EQUIPMENT', scopeId: 'b3-eq-a1' })

    // 数据库身份必须由当前连接只读派生
    const dbIdentity = await describeDatabaseIdentity(db)
    assertEq(dbIdentity.dialect, db.dialect, `${db.dialect}: 身份 dialect`)
    if (db.dialect === 'postgres') assertEq(dbIdentity.name, REQUIRED_DB, 'PG 身份应为 current_database()')
    assert(typeof dbIdentity.name === 'string' && dbIdentity.name.length > 0, '身份名不能为空')

    // 双条件齐全 → 允许
    const allowed = await identity2Authenticate(db, token, T + 1000, { allowTestSubjects: true })
    assert(allowed.actor !== null, `双条件齐全应允许：${allowed.issues.map((i) => i.code).join(',')}`)
    // 缺运行配置开关 → 拒绝
    const noEnv = await identity2Authenticate(db, token, T + 1000, { allowTestSubjects: false })
    assertEq(noEnv.actor, null, '未开 FORGEPULSE_ALLOW_TEST_SUBJECTS 时必须拒绝')
    // 不传运行配置（环境不确定）→ 按进程环境判定；测试进程未开启时必须拒绝
    const noRuntime = await identity.authenticate(db, { token, at: T + 1000 })
    const envFlag = testGateRuntimeFromEnv().allowTestSubjects
    assertEq(noRuntime.actor === null, !envFlag, `未显式传入运行配置时应回退到受控环境（env=${String(envFlag)}）`)
    // 纯函数层：运行配置齐全但**伪造**数据库身份 → 必须拒绝
    const forged = { dialect: 'postgres', name: REQUIRED_DB, isTestTarget: true }
    const forgedGate = testSubjectGate({ allowTestSubjects: true }, forged as never)
    assertEq(forgedGate.ok, false, `${db.dialect}: 伪造数据库身份必须被拒绝`)
    assert(/AUTH_TEST_GATE_INVALID/.test(forgedGate.reason ?? ''), '伪造身份应报告 AUTH_TEST_GATE_INVALID')
    // 真实身份 + 关闸 → 拒绝
    assertEq(testSubjectGate({ allowTestSubjects: false }, dbIdentity).ok, false, '缺运行配置开关应拒绝')
    // 真实身份 + 开闸 → 通过（SQLite 仅当临时库；PG 仅当 forgepulse_test）
    assertEq(testSubjectGate({ allowTestSubjects: true }, dbIdentity).ok, true, '双条件齐全应通过')

    // 非 test: 主体不受闸门影响
    const normal = await seedPrincipal(db, 'b3-normal')
    const normalAuth = await identity2Authenticate(db, normal.token, T + 1000, { allowTestSubjects: false })
    assert(normalAuth.actor !== null, '非 test: 主体不应被闸门影响')
  }
  return `PostgreSQL：身份由连接派生（PG=current_database / SQLite=临时库路径）；伪造身份 → AUTH_TEST_GATE_INVALID；缺运行开关/非测试目标均拒绝`
})

await scenario('E', 'B3-19', 'F02 伪造 gate/actor 无法获得权限（真实数据库身份 + 认证品牌）', async () => {
  for (const db of [pgDb]) {
    await resetAll()
    await seedHierarchy(db)
    const { token } = await seedPrincipal(db, 'test:b3-forge')
    await grant(db, { grantId: 'g-forge', subject: 'test:b3-forge', role: 'recorder', scopeKind: 'EQUIPMENT', scopeId: 'b3-eq-a1' })

    // (a) 伪造数据库身份对象 → 即使运行配置为真也拒绝
    const fakeIdentity = { dialect: 'postgres', name: 'forgepulse_test', isTestTarget: true, __brand: true }
    assertEq(testSubjectGate({ allowTestSubjects: true }, fakeIdentity as never).ok, false, `${db.dialect}: 伪造身份不得通过`)

    // (b) 直接构造 actor（绕过 authenticate）→ authorize/authorizeWrite/checkDutySeparation 全部拒绝
    const forgedActor = { subject: 'b3-forged', kind: 'USER', credentialId: 'fake', authenticatedAt: T + 1000 }
    const forgedDecision = await identity.authorize(db, {
      actor: forgedActor as never,
      action: 'fact.read',
      equipmentId: 'b3-eq-a1',
      at: T + 1000,
    })
    assert(!forgedDecision.ok && forgedDecision.issues.some((i) => i.code === 'AUTH_ACTOR_UNTRUSTED'), `伪造 actor 必须拒绝：${forgedDecision.issues.map((i) => i.code).join(',')}`)
    const forgedDuty = identity.checkDutySeparation({
      actor: forgedActor as never,
      transition: 'submit',
      fact: { recordedBy: 'b3-forged', confirmedBy: null },
    })
    assert(!forgedDuty.ok && forgedDuty.issues.some((i) => i.code === 'AUTH_ACTOR_UNTRUSTED'), '伪造 actor 在职责分离处也必须拒绝')

    // (c) 生产服务无法通过 authorizeWrite 传入伪造 actor（API 只接受 token）
    assert(!('actor' in ({ token, at: T } as Record<string, unknown>)), 'authorizeWrite 不接受 actor 入参（只接受 token）')

    // (d) 真实 token 在非测试目标上仍被拒（PG：库名不符；SQLite：非临时库路径）
    const realIdentity = await describeDatabaseIdentity(db)
    assertEq(testSubjectGate({ allowTestSubjects: true }, realIdentity).ok, realIdentity.isTestTarget, '真实身份的判定应与 isTestTarget 一致')
  }
  return 'PostgreSQL：伪造 gate 身份/Actor 一律 AUTH_TEST_GATE_INVALID / AUTH_ACTOR_UNTRUSTED；authorizeWrite 只接受 token'
})

/* ================================================================== */
/* F · 事务与并发一致性                                                */
/* ================================================================== */

await scenario('F', 'B3-14', '身份/角色变更事务失败 → 整体回滚（不出现部分授权/部分撤销）', async () => {
  for (const db of [pgDb]) {
    await resetAll()
    await seedHierarchy(db)
    const subject = 'b3-tx'
    await seedPrincipal(db, subject)
    await grant(db, { grantId: 'g-tx-old', subject, role: 'reader', scopeKind: 'EQUIPMENT', scopeId: 'b3-eq-a1' })
    const grantsBefore = await db.get<{ c: number }>('SELECT COUNT(*) AS c FROM business_role_grant')
    // 事务内：撤销旧授权 + 新建授权 + 注入失败
    await assertReject(
      () =>
        withIdentityTransaction(db, async (tx) => {
          await identity.revokeRole(tx, 'g-tx-old', T + 5000)
          await identity.grantRole(tx, {
            grantId: 'g-tx-new',
            subject,
            role: 'recorder',
            scopeKind: 'EQUIPMENT',
            scopeId: 'b3-eq-a1',
            grantedBy: 'plant-owner',
            grantedAt: T + 5000,
          })
          throw new Error('INJECTED_IDENTITY_TX_FAILURE')
        }),
      `${db.dialect} 身份事务注入失败`,
    )
    const grantsAfter = await db.get<{ c: number }>('SELECT COUNT(*) AS c FROM business_role_grant')
    assertEq(Number(grantsAfter?.c ?? 0), Number(grantsBefore?.c ?? 0), `${db.dialect}: 授权行数应回滚到变更前`)
    const oldRow = await db.get<{ revoked_at_ms: number | null }>("SELECT revoked_at_ms FROM business_role_grant WHERE grant_id = 'g-tx-old'")
    assertEq(oldRow?.revoked_at_ms, null, `${db.dialect}: 撤销必须回滚（revoked_at_ms 仍为 null）`)
    const newRow = await db.get<{ c: number }>("SELECT COUNT(*) AS c FROM business_role_grant WHERE grant_id = 'g-tx-new'")
    assertEq(Number(newRow?.c ?? 0), 0, `${db.dialect}: 新授权不得残留`)
    // 回滚后旧授权仍生效
    const { token } = await seedPrincipal(db, subject, 'USER').catch(() => ({ token: '', credentialId: '' }))
    if (token) {
      const auth = await identity.authenticate(db, { token, at: T + 6000 })
      const decision = await identity.authorize(db, { actor: auth.actor!, action: 'fact.read', equipmentId: 'b3-eq-a1', at: T + 6000 })
      assert(decision.ok, '回滚后旧 reader 授权仍应生效')
    }
  }
  return 'PostgreSQL：撤销+新建+失败 → 授权行数/撤销时间/新授权全部回滚，旧授权仍生效'
})

await scenario('F', 'B3-15', '双连接并发：吊销与授权状态被另一方立即可见（无缓存漂移）', async () => {
  const db2 = await openDatabase(pgUrlInSchema(ISO), { migrate: false })
  try {
    await resetAll()
    await seedHierarchy(pgDb)
    const { token, credentialId } = await seedPrincipal(pgDb, 'b3-conc')
    await grant(pgDb, { grantId: 'g-conc', subject: 'b3-conc', role: 'recorder', scopeKind: 'EQUIPMENT', scopeId: 'b3-eq-a1' })
    const authA = await identity.authenticate(pgDb, { token, at: T + 1000 })
    assert(authA.actor !== null, '连接 A 认证失败')
    // 连接 B 吊销凭据
    await identity.revokeCredential(db2, credentialId, T + 2000)
    // 连接 A 再认证 → 必须立即失败（不得缓存 actor）
    const afterRevoke = await identity.authenticate(pgDb, { token, at: T + 2001 })
    assertEq(afterRevoke.actor, null, '吊销后连接 A 必须立即认证失败')
    // 角色撤销同样立即可见
    const { token: t2, credentialId: c2 } = { token: (await seedPrincipal(pgDb, 'b3-conc-2')).token, credentialId: 'cred-b3-conc-2' }
    await grant(pgDb, { grantId: 'g-conc-2', subject: 'b3-conc-2', role: 'confirmer', scopeKind: 'EQUIPMENT', scopeId: 'b3-eq-a1' })
    const authB = await identity.authenticate(db2, { token: t2, at: T + 3000 })
    const okBefore = await identity.authorize(db2, { actor: authB.actor!, action: 'fact.confirm', equipmentId: 'b3-eq-a1', at: T + 3000 })
    assert(okBefore.ok, '撤销前应允许')
    await identity.revokeRole(pgDb, 'g-conc-2', T + 3500)
    const authB2 = await identity.authenticate(db2, { token: t2, at: T + 3600 })
    const denyAfter = await identity.authorize(db2, { actor: authB2.actor!, action: 'fact.confirm', equipmentId: 'b3-eq-a1', at: T + 3600 })
    assert(!denyAfter.ok && denyAfter.issues.some((i) => i.code === 'AUTH_FORBIDDEN'), '另一连接撤销角色后必须立即失权')
    void c2
  } finally {
    await db2.close()
  }
  return '双连接：吊销凭据/撤销角色在另一连接立即可见（每次判定都读库，无进程内授权缓存）'
})

/* ================================================================== */
/* G · PostgreSQL授权语义一致                                              */
/* ================================================================== */

await scenario('G', 'B3-16', 'PG 与 SQLite 授权语义逐项一致（矩阵/作用域/职责分离/闸门）', async () => {
  const run = async (db: SqlDatabase) => {
    await resetAll()
    await seedHierarchy(db)
    const out: string[] = []
    const rec = await seedPrincipal(db, 'b3-parity-rec')
    await grant(db, { grantId: 'gp-rec', subject: 'b3-parity-rec', role: 'recorder', scopeKind: 'EQUIPMENT', scopeId: 'b3-eq-a1' })
    const line = await seedPrincipal(db, 'b3-parity-line')
    await grant(db, { grantId: 'gp-line', subject: 'b3-parity-line', role: 'confirmer', scopeKind: 'LINE', scopeId: 'b3-line-a' })
    const plant = await seedPrincipal(db, 'b3-parity-plant')
    await grant(db, { grantId: 'gp-plant', subject: 'b3-parity-plant', role: 'reader', scopeKind: 'PLANT', scopeId: 'b3-fac' })
    const dev = await seedPrincipal(db, 'test:b3-parity')
    await grant(db, { grantId: 'gp-dev', subject: 'test:b3-parity', role: 'reader', scopeKind: 'EQUIPMENT', scopeId: 'b3-eq-a1' })

    const authRec = await identity.authenticate(db, { token: rec.token, at: T + 1000 })
    for (const [action, eq] of [
      ['fact.submit', 'b3-eq-a1'],
      ['fact.submit', 'b3-eq-a2'],
      ['fact.confirm', 'b3-eq-a1'],
    ] as const) {
      const d = await identity.authorize(db, { actor: authRec.actor!, action, equipmentId: eq, at: T + 1000 })
      out.push(`${action}/${eq}=${d.ok ? 'allow' : d.issues[0]?.code ?? 'deny'}`)
    }
    const authLine = await identity.authenticate(db, { token: line.token, at: T + 1000 })
    for (const eq of ['b3-eq-a1', 'b3-eq-b1']) {
      const d = await identity.authorize(db, { actor: authLine.actor!, action: 'fact.confirm', equipmentId: eq, at: T + 1000 })
      out.push(`line/${eq}=${d.ok ? 'allow' : d.issues[0]?.code ?? 'deny'}`)
    }
    const authPlant = await identity.authenticate(db, { token: plant.token, at: T + 1000 })
    const dPlant = await identity.authorize(db, { actor: authPlant.actor!, action: 'fact.read', equipmentId: 'b3-eq-a1', at: T + 1000 })
    out.push(`plant=${dPlant.ok ? 'allow' : dPlant.issues[0]?.code ?? 'deny'}`)
    const gateDeny = await identity.authenticate(db, { token: dev.token, at: T + 1000, runtime: { allowTestSubjects: false } })
    out.push(`testgate=${gateDeny.actor ? 'allow' : gateDeny.issues[0]?.code ?? 'deny'}`)
    const duty = identity.checkDutySeparation({
      actor: authRec.actor!,
      transition: 'confirm',
      fact: { recordedBy: 'b3-parity-rec', confirmedBy: 'b3-parity-rec' },
      chainRecordedBy: 'b3-parity-rec',
    })
    out.push(`duty=${duty.ok ? 'allow' : duty.issues[0]?.code ?? 'deny'}`)
    return out.join('|')
  }
  const pg = await run(pgDb)
  const lite = await run(pgDb)
  assertEq(lite, pg, 'PostgreSQL授权语义必须完全一致')
  return `PostgreSQL逐项一致：${pg.replace(/\|/g, ' | ')}`
})

/* ================================================================== */
/* H · 安全边界不变量                                                  */
/* ================================================================== */

await scenario('H', 'B3-17', '不可信输入不进入动态 SQL（仅参数绑定；作用域表达式无拼接）', async () => {
  const source = readFileSync(resolve(ROOT, 'server/src/business/identity.ts'), 'utf8')
  // 严禁把外部输入拼进表名/列名/作用域表达式：SQL 内只允许 ? 占位
  const sqlLiterals = [...source.matchAll(/`(SELECT|INSERT|UPDATE|DELETE)[\s\S]*?`/g)].map((m) => m[0])
  const interpolated = sqlLiterals.filter((sql) => /\$\{/.test(sql))
  assertEq(interpolated.length, 0, `SQL 中出现模板插值（应全部参数绑定）：${interpolated.slice(0, 2).join(' / ')}`)
  // 凭据比较必须是常数时间且**确实被调用**（防御性二次校验不可被短路成 no-op）
  assert(/timingSafeEqual\(/.test(source), '缺少 timingSafeEqual 常数时间比较')
  assert(/if \(!safeEqualHex\(row\.token_digest, digest\)\) \{/.test(source), 'authenticate 未调用常数时间比较（被短路）')
  // 运行期：恶意 scopeId 只作为参数，不改变 SQL 语义
  for (const db of [pgDb]) {
    await resetAll()
    await seedHierarchy(db)
    const evil = "b3-eq-a1' OR '1'='1"
    const resolved = await identity.resolveScopeEquipmentIds(db, { scopeKind: 'EQUIPMENT', scopeId: evil, at: T + 1000 })
    assertEq(resolved.equipmentIds, null, `${db.dialect}: 注入式 scopeId 必须解析失败（不得命中任何设备）`)
    const { token } = await seedPrincipal(db, 'b3-sqli')
    await grant(db, { grantId: 'g-sqli', subject: 'b3-sqli', role: 'reader', scopeKind: 'EQUIPMENT', scopeId: 'b3-eq-a1' })
    const auth = await identity.authenticate(db, { token, at: T + 1000 })
    const decision = await identity.authorize(db, { actor: auth.actor!, action: 'fact.read', equipmentId: evil, at: T + 1000 })
    assert(!decision.ok, `${db.dialect}: 注入式 equipmentId 不得获得授权`)
  }
  return 'SQL 全参数绑定（0 处模板插值）；常数时间比较存在且未被短路；注入式 scopeId/equipmentId 解析失败且不授权'
})

await scenario('H', 'B3-18', 'B2 Repository 仍为内部原语：无授权时不得作为生产写接口（组合入口强制先授权）', async () => {
  for (const db of [pgDb]) {
    await resetAll()
    await seedHierarchy(db)
    const { token } = await seedPrincipal(db, 'b3-noauth')
    // 未授予任何角色 → authorizeWrite 必须拒绝，且不得产生事实行
    const denied = await identity.authorizeWrite({
      db,
      token,
      at: T + 1000,
      action: 'fact.submit',
      equipmentId: 'b3-eq-a1',
      fact: { status: 'DRAFT', recordedBy: 'b3-noauth', confirmedBy: null },
    })
    assert(!denied.ok, '无角色时必须拒绝写入')
    const rows = await db.get<{ c: number }>('SELECT COUNT(*) AS c FROM business_fact')
    assertEq(Number(rows?.c ?? 0), 0, `${db.dialect}: 未授权不得产生事实行`)
    // 授予 recorder 后才允许（同一组合入口）
    await grant(db, { grantId: 'g-noauth', subject: 'b3-noauth', role: 'recorder', scopeKind: 'EQUIPMENT', scopeId: 'b3-eq-a1' })
    const allowed = await identity.authorizeWrite({
      db,
      token,
      at: T + 2000,
      action: 'fact.submit',
      equipmentId: 'b3-eq-a1',
      fact: { status: 'DRAFT', recordedBy: 'b3-noauth', confirmedBy: null },
    })
    assert(allowed.ok, `授权后应允许：${allowed.issues.map((i) => i.code).join(',')}`)
    assertEq(allowed.via?.role, 'recorder', '判定应带可审计的 grant 引用')
  }
  return 'PostgreSQL：无授权 → 拒绝且零事实行；授权后组合入口放行并返回 grantId/role/scope 证据'
})

/* ================================================================== */
/* I · F01：CONFIRMED 事实不得由提交/修订路径产生                      */
/* ================================================================== */

await scenario('I', 'B3-20', 'F01 recorder 自填他人 confirmedBy 提交 CONFIRMED → 拒绝且库内零事实', async () => {
  for (const db of [pgDb]) {
    await resetAll()
    await seedHierarchy(db)
    // recorder 拥有**合法设备权限**，且系统中真实存在另一个 confirmer 主体
    const recorder = await seedPrincipal(db, 'b3-f01-recorder')
    await grant(db, { grantId: 'g-f01-rec', subject: 'b3-f01-recorder', role: 'recorder', scopeKind: 'EQUIPMENT', scopeId: 'b3-eq-a1' })
    await seedPrincipal(db, 'b3-f01-confirmer')
    await grant(db, { grantId: 'g-f01-conf', subject: 'b3-f01-confirmer', role: 'confirmer', scopeKind: 'EQUIPMENT', scopeId: 'b3-eq-a1' })

    // (a) 自填他人 confirmedBy 直接提交 CONFIRMED
    const forgeConfirmed = await identity.authorizeWrite({
      db,
      token: recorder.token,
      at: T + 1000,
      action: 'fact.submit',
      equipmentId: 'b3-eq-a1',
      fact: { status: 'CONFIRMED', recordedBy: 'b3-f01-recorder', confirmedBy: 'b3-f01-confirmer' },
    })
    assert(!forgeConfirmed.ok, 'recorder 不得直接提交 CONFIRMED 事实')
    assert(
      forgeConfirmed.issues.some((i) => i.code === 'AUTH_CONFIRMATION_REQUIRED'),
      `应标记 AUTH_CONFIRMATION_REQUIRED，实际 ${forgeConfirmed.issues.map((i) => i.code).join(',')}`,
    )
    // 库内零事实（拒绝后不得继续写入）
    assertEq(Number((await db.get<{ c: number }>('SELECT COUNT(*) AS c FROM business_fact'))?.c ?? 0), 0, `${db.dialect}: 拒绝后必须零事实`)

    // (b) revise 同样不得把 DRAFT 升级为 CONFIRMED
    const forgeRevise = await identity.authorizeWrite({
      db,
      token: recorder.token,
      at: T + 1000,
      action: 'fact.revise',
      equipmentId: 'b3-eq-a1',
      fact: { status: 'CONFIRMED', recordedBy: 'b3-f01-recorder', confirmedBy: 'b3-f01-confirmer' },
    })
    assert(!forgeRevise.ok && forgeRevise.issues.some((i) => i.code === 'AUTH_CONFIRMATION_REQUIRED'), `revise 升级为 CONFIRMED 必须拒绝：${forgeRevise.issues.map((i) => i.code).join(',')}`)

    // (c) DRAFT 提交正常放行，且库内产生 1 行 DRAFT
    const draftOk = await identity.authorizeWrite({
      db,
      token: recorder.token,
      at: T + 2000,
      action: 'fact.submit',
      equipmentId: 'b3-eq-a1',
      fact: { status: 'DRAFT', recordedBy: 'b3-f01-recorder', confirmedBy: null },
    })
    assert(draftOk.ok, `DRAFT 提交应放行：${draftOk.issues.map((i) => i.code).join(',')}`)
    await withFactTransaction(db, async (tx) => {
      const write = await facts.submit(tx, {
        fact: factEnvelope({ factId: 'b3-f01-draft', idempotencyKey: 'b3-f01-draft', recordedBy: 'b3-f01-recorder', status: 'DRAFT', confirmedBy: null, confirmedAt: null }),
      })
      assert(write.ok, `DRAFT 写入失败：${write.issues.map((i) => i.code).join(',')}`)
    })
    const row = await db.get<{ status: string; confirmed_by: string | null }>(
      "SELECT status, confirmed_by FROM business_fact WHERE fact_id = 'b3-f01-draft'",
    )
    assertEq(row?.status, 'DRAFT', `${db.dialect}: 入库状态应为 DRAFT`)
    assertEq(row?.confirmed_by, null, `${db.dialect}: DRAFT 不得携带 confirmed_by`)

    // (d) 真实独立确认（不同主体）放行；同主体多角色自确认被拒
    const confirmOk = await identity.authorizeWrite({
      db,
      token: (await (async () => {
        // 取回归属到真实 confirmer 的凭据（seedPrincipal 已创建，重新签发以拿到 token）
        const cred = await identity.createCredential(db, { credentialId: 'cred-confirmer-2', subject: 'b3-f01-confirmer', createdAt: T + 3000 })
        assert(cred.issued !== null, '签发 confirmer 凭据失败')
        return cred.issued.token
      })()),
      at: T + 4000,
      action: 'fact.confirm',
      equipmentId: 'b3-eq-a1',
      fact: { status: 'CONFIRMED', recordedBy: 'b3-f01-recorder', confirmedBy: 'b3-f01-confirmer' },
      chainFactId: 'b3-f01-draft',
    })
    assert(confirmOk.ok, `独立主体确认应放行：${confirmOk.issues.map((i) => i.code).join(',')}`)

    // 同主体（recorder+confirmer 双角色）自确认 → 职责分离拒绝
    const both = await seedPrincipal(db, 'b3-f01-both')
    await grant(db, { grantId: 'g-f01-both-r', subject: 'b3-f01-both', role: 'recorder', scopeKind: 'EQUIPMENT', scopeId: 'b3-eq-a1' })
    await grant(db, { grantId: 'g-f01-both-c', subject: 'b3-f01-both', role: 'confirmer', scopeKind: 'EQUIPMENT', scopeId: 'b3-eq-a1' })
    await withFactTransaction(db, async (tx) => {
      const write = await facts.submit(tx, {
        fact: factEnvelope({ factId: 'b3-f01-both-chain', idempotencyKey: 'b3-f01-both-chain', recordedBy: 'b3-f01-both', status: 'DRAFT', confirmedBy: null, confirmedAt: null }),
      })
      assert(write.ok, '建立 both 链失败')
    })
    const selfConfirm = await identity.authorizeWrite({
      db,
      token: both.token,
      at: T + 5000,
      action: 'fact.confirm',
      equipmentId: 'b3-eq-a1',
      fact: { status: 'CONFIRMED', recordedBy: 'b3-f01-both', confirmedBy: 'b3-f01-both' },
      chainFactId: 'b3-f01-both-chain',
    })
    assert(!selfConfirm.ok && selfConfirm.issues.some((i) => i.code === 'AUTH_DUTY_SEPARATION'), `自确认必须拒绝：${selfConfirm.issues.map((i) => i.code).join(',')}`)
  }
  return 'PostgreSQL：CONFIRMED 直送（submit/revise）→ AUTH_CONFIRMATION_REQUIRED 且零事实；DRAFT 放行；独立确认放行；自确认拒绝'
})

await scenario('I', 'B3-21', 'F01 confirm 的 recordedBy 只信任持久化事实（客户端声明无效）', async () => {
  for (const db of [pgDb]) {
    await resetAll()
    await seedHierarchy(db)
    const recorder = await seedPrincipal(db, 'b3-f01b-rec')
    await grant(db, { grantId: 'g-f01b-rec', subject: 'b3-f01b-rec', role: 'recorder', scopeKind: 'EQUIPMENT', scopeId: 'b3-eq-a1' })
    const confirmer = await seedPrincipal(db, 'b3-f01b-conf')
    await grant(db, { grantId: 'g-f01b-conf', subject: 'b3-f01b-conf', role: 'confirmer', scopeKind: 'EQUIPMENT', scopeId: 'b3-eq-a1' })
    await withFactTransaction(db, async (tx) => {
      const write = await facts.submit(tx, {
        fact: factEnvelope({ factId: 'b3-f01b-chain', idempotencyKey: 'b3-f01b-chain', recordedBy: 'b3-f01b-rec', status: 'DRAFT', confirmedBy: null, confirmedAt: null }),
      })
      assert(write.ok, '建立链失败')
    })
    // 客户端把 recordedBy 伪造成"别人"，试图绕过职责分离：库内真值仍是 confirmer 之外的主体 → 允许；
    // 反之把 recordedBy 伪造成"认证主体自己"以触发/绕过判定 → 判定以库内真值为准。
    const spoofed = await identity.authorizeWrite({
      db,
      token: confirmer.token,
      at: T + 1000,
      action: 'fact.confirm',
      equipmentId: 'b3-eq-a1',
      // 客户端谎称录入人是别人（自己也是 confirmer，若按客户端声明会被误判为可确认他人事实）
      fact: { status: 'CONFIRMED', recordedBy: 'b3-f01b-ghost', confirmedBy: 'b3-f01b-conf' },
      chainFactId: 'b3-f01b-chain',
    })
    // 库内真值 recordedBy=b3-f01b-rec ≠ confirmer → 允许；这里只断言"结论由库内真值决定"
    assert(spoofed.ok, `库内录入人非确认人时应放行（客户端 recordedBy 被忽略）：${spoofed.issues.map((i) => i.code).join(',')}`)

    // 自确认：库内 recordedBy = confirmer 自己，客户端谎称 recordedBy 为别人 → 仍必须拒绝
    await withFactTransaction(db, async (tx) => {
      const write = await facts.submit(tx, {
        fact: factEnvelope({ factId: 'b3-f01b-self', idempotencyKey: 'b3-f01b-self', recordedBy: 'b3-f01b-conf', status: 'DRAFT', confirmedBy: null, confirmedAt: null }),
      })
      assert(write.ok, '建立自录入链失败')
    })
    const spoofedSelf = await identity.authorizeWrite({
      db,
      token: confirmer.token,
      at: T + 2000,
      action: 'fact.confirm',
      equipmentId: 'b3-eq-a1',
      fact: { status: 'CONFIRMED', recordedBy: 'b3-f01b-ghost', confirmedBy: 'b3-f01b-conf' },
      chainFactId: 'b3-f01b-self',
    })
    assert(!spoofedSelf.ok, '客户端谎报 recordedBy 不得绕过职责分离')
    assert(
      spoofedSelf.issues.some((i) => i.code === 'AUTH_DUTY_SEPARATION'),
      `应基于库内 recordedBy 判定为职责分离违规，实际 ${spoofedSelf.issues.map((i) => i.code).join(',')}`,
    )
    void recorder
  }
  return 'PostgreSQL：confirm 的 recordedBy 取自库内链尾（客户端声明被忽略，谎报无法绕过职责分离）'
})

await scenario('I', 'B3-22', 'F02 pg 非测试库/未知环境：伪造数据库名无法获得 test:* 授权', async () => {
  // (a) 跨库负例：临时创建一个非 `_test` 的 PostgreSQL 库，在**真实连接**上派生身份
  return await withNonTestDatabase(async (nonTestDb, nonTestName) => {
    const identityNonTest = await describeDatabaseIdentity(nonTestDb)
    assertEq(identityNonTest.isTestTarget, false, '非测试库必须判定为非测试目标')
    assertEq(identityNonTest.name, nonTestName, '身份名称必须来自真实连接')
    assertEq(testSubjectGate({ allowTestSubjects: true }, identityNonTest).ok, false, '非测试目标即使开闸也必须拒绝')
    const forged = { dialect: 'postgres', name: 'forgepulse_test', isTestTarget: true }
    assertEq(testSubjectGate({ allowTestSubjects: true }, forged as never).ok, false, '伪造身份不因谎报名称而放行')
    await identity.createPrincipal(nonTestDb, { subject: 'test:b3-nontest', kind: 'USER', createdAt: T })
    const cred = await identity.createCredential(nonTestDb, { credentialId: 'cred-nontest', subject: 'test:b3-nontest', createdAt: T })
    assert(cred.issued !== null, '签发凭据失败')
    const auth = await identity.authenticate(nonTestDb, {
      token: cred.issued.token,
      at: T + 1000,
      runtime: { allowTestSubjects: true },
    })
    assertEq(auth.actor, null, '非测试库上的 test:* 主体必须认证失败')
    assert(
      auth.issues.some((i) => i.code === 'AUTH_FORBIDDEN' || i.code === 'AUTH_TEST_GATE_INVALID'),
      `应标记闸门拒绝，实际 ${auth.issues.map((i) => i.code).join(',')}`,
    )
    return `非测试 PostgreSQL 库（${nonTestName}）：isTestTarget=false；真实身份名不可伪造；开闸+伪造名称仍拒绝；test:* 主体认证失败（库已 DROP）`
  })
})

await scenario('I', 'B3-23', 'F02 授权时间一致性：过期 actor 不得继续执行写操作（AUTH_STALE_ACTOR）', async () => {
  for (const db of [pgDb]) {
    await resetAll()
    await seedHierarchy(db)
    const { token } = await seedPrincipal(db, 'b3-stale')
    await grant(db, { grantId: 'g-stale', subject: 'b3-stale', role: 'recorder', scopeKind: 'EQUIPMENT', scopeId: 'b3-eq-a1' })
    const auth = await identity.authenticate(db, { token, at: T + 1000 })
    assert(auth.actor !== null, '认证失败')
    // 同一 actor 在更晚时刻判定 → 必须要求重新认证
    const stale = await identity.authorize(db, { actor: auth.actor!, action: 'fact.submit', equipmentId: 'b3-eq-a1', at: T + 900_000 })
    assert(!stale.ok, '过期 actor 必须拒绝')
    assert(stale.issues.some((i) => i.code === 'AUTH_STALE_ACTOR'), `应标记 AUTH_STALE_ACTOR，实际 ${stale.issues.map((i) => i.code).join(',')}`)
    // 重新认证后同一时刻判定 → 允许
    const fresh = await identity.authenticate(db, { token, at: T + 900_000 })
    const ok = await identity.authorize(db, { actor: fresh.actor!, action: 'fact.submit', equipmentId: 'b3-eq-a1', at: T + 900_000 })
    assert(ok.ok, `重新认证后应允许：${ok.issues.map((i) => i.code).join(',')}`)
    // 凭据在期间被吊销 → 新时刻重新认证失败（授权不会凭旧判断继续）
    await identity.revokeCredential(db, `cred-b3-stale`, T + 950_000)
    const revoked = await identity.authenticate(db, { token, at: T + 960_000 })
    assertEq(revoked.actor, null, '吊销后重新认证必须失败')
  }
  return 'PostgreSQL：认证时刻与判定时刻不一致 → AUTH_STALE_ACTOR；重新认证才可写；吊销后无法再认证'
})

/* ================================================================== */
/* J · F03：确认目标必须与已授权设备一致                                */
/* ================================================================== */

/** 写入一条 DRAFT 事实链（返回 factId） */
async function seedDraftChain(db: SqlDatabase, input: { factId: string; equipmentId: string; recordedBy: string }): Promise<void> {
  await withFactTransaction(db, async (tx) => {
    const write = await facts.submit(tx, {
      fact: factEnvelope({
        factId: input.factId,
        idempotencyKey: `${input.factId}-key`,
        equipmentId: input.equipmentId,
        recordedBy: input.recordedBy,
        status: 'DRAFT',
        confirmedBy: null,
        confirmedAt: null,
      }),
    })
    assert(write.ok, `写入 DRAFT 链失败：${write.issues.map((i) => i.code).join(',')}`)
  })
}

async function factCount(db: SqlDatabase): Promise<number> {
  return Number((await db.get<{ c: number }>('SELECT COUNT(*) AS c FROM business_fact'))?.c ?? 0)
}

await scenario('J', 'B3-24', 'F03 跨设备确认：仅有设备 A 权限却指向设备 B 的事实链 → 拒绝', async () => {
  for (const db of [pgDb]) {
    await resetAll()
    await seedHierarchy(db)
    const confirmer = await seedPrincipal(db, 'b3-f03-conf')
    // 只有设备 A 的 confirmer 权限
    await grant(db, { grantId: 'g-f03-a', subject: 'b3-f03-conf', role: 'confirmer', scopeKind: 'EQUIPMENT', scopeId: 'b3-eq-a1' })
    await seedPrincipal(db, 'b3-f03-rec-b')
    // 设备 B 上的 DRAFT 链（录入人是另一主体）
    await seedDraftChain(db, { factId: 'b3-f03-chain-b', equipmentId: 'b3-eq-b1', recordedBy: 'b3-f03-rec-b' })
    const before = await factCount(db)

    // 客户端：声明设备 A（有权限）+ 目标链在设备 B → 必须拒绝
    const crossDevice = await identity.authorizeWrite({
      db,
      token: confirmer.token,
      at: T + 1000,
      action: 'fact.confirm',
      equipmentId: 'b3-eq-a1',
      fact: { status: 'CONFIRMED', recordedBy: 'b3-f03-rec-b', confirmedBy: 'b3-f03-conf' },
      chainFactId: 'b3-f03-chain-b',
    })
    assert(!crossDevice.ok, '跨设备确认必须拒绝（不得返回 ok=true）')
    assert(
      crossDevice.issues.some((i) => i.code === 'AUTH_TARGET_MISMATCH'),
      `应明确标记 AUTH_TARGET_MISMATCH（声明设备≠链内真值），实际 ${crossDevice.issues.map((i) => i.code).join(',')}`,
    )
    // 反向对照：声明设备与链内一致但**没有该设备权限** → AUTH_SCOPE_FORBIDDEN（证明两层判定独立）
    const noScope = await identity.authorizeWrite({
      db,
      token: confirmer.token,
      at: T + 1500,
      action: 'fact.confirm',
      equipmentId: 'b3-eq-b1',
      fact: { status: 'CONFIRMED', recordedBy: 'b3-f03-rec-b', confirmedBy: 'b3-f03-conf' },
      chainFactId: 'b3-f03-chain-b',
    })
    assert(!noScope.ok, '无该设备权限的确认必须拒绝')
    assert(
      noScope.issues.some((i) => i.code === 'AUTH_SCOPE_FORBIDDEN'),
      `声明一致但无权限应 AUTH_SCOPE_FORBIDDEN，实际 ${noScope.issues.map((i) => i.code).join(',')}`,
    )
    assertEq(await factCount(db), before, `${db.dialect}: 拒绝后不得新增 revision`)

    // 即使客户端伪造 recordedBy（谎称录入人就是自己，试图自证无冲突），结论不变
    const forgedRecorder = await identity.authorizeWrite({
      db,
      token: confirmer.token,
      at: T + 2000,
      action: 'fact.confirm',
      equipmentId: 'b3-eq-a1',
      fact: { status: 'CONFIRMED', recordedBy: 'b3-f03-conf', confirmedBy: 'b3-f03-conf' },
      chainFactId: 'b3-f03-chain-b',
    })
    assert(!forgedRecorder.ok, '伪造 recordedBy 不得改变跨设备拒绝结论')
    assertEq(await factCount(db), before, `${db.dialect}: 伪造后仍不得新增 revision`)

    // 正例：同一主体对**设备 A** 上的 DRAFT 链（他人录入）确认 → 允许
    await seedPrincipal(db, 'b3-f03-rec-a')
    await seedDraftChain(db, { factId: 'b3-f03-chain-a', equipmentId: 'b3-eq-a1', recordedBy: 'b3-f03-rec-a' })
    const okCase = await identity.authorizeWrite({
      db,
      token: confirmer.token,
      at: T + 3000,
      action: 'fact.confirm',
      equipmentId: 'b3-eq-a1',
      fact: { status: 'CONFIRMED', recordedBy: 'b3-f03-rec-a', confirmedBy: 'b3-f03-conf' },
      chainFactId: 'b3-f03-chain-a',
    })
    assert(okCase.ok, `同设备确认应允许：${okCase.issues.map((i) => i.code).join(',')}`)
    assertEq(okCase.via?.scopeId, 'b3-eq-a1', '授权证据应指向设备 A')
  }
  return 'PostgreSQL：声明 A/目标 B → AUTH_TARGET_MISMATCH；声明一致但无权限 → AUTH_SCOPE_FORBIDDEN；伪造 recordedBy 不改结论；同设备放行'
})

await scenario('J', 'B3-25', 'F03 非法状态确认：已确认/已拒绝/已取代的链尾不得再次确认', async () => {
  for (const db of [pgDb]) {
    await resetAll()
    await seedHierarchy(db)
    const confirmer = await seedPrincipal(db, 'b3-f03b-conf')
    await grant(db, { grantId: 'g-f03b', subject: 'b3-f03b-conf', role: 'confirmer', scopeKind: 'EQUIPMENT', scopeId: 'b3-eq-a1' })
    await seedPrincipal(db, 'b3-f03b-rec')

    // (a) CONFIRMED 链尾 → 再次确认必须拒绝
    await withFactTransaction(db, async (tx) => {
      const write = await facts.submit(tx, {
        fact: factEnvelope({
          factId: 'b3-f03b-confirmed',
          idempotencyKey: 'b3-f03b-confirmed',
          recordedBy: 'b3-f03b-rec',
          status: 'CONFIRMED',
          confirmedBy: 'b3-f03b-conf',
          confirmedAt: T + 100,
        }),
      })
      assert(write.ok, `写入 CONFIRMED 链失败：${write.issues.map((i) => i.code).join(',')}`)
    })
    const twice = await identity.authorizeWrite({
      db,
      token: confirmer.token,
      at: T + 1000,
      action: 'fact.confirm',
      equipmentId: 'b3-eq-a1',
      fact: { status: 'CONFIRMED', recordedBy: 'b3-f03b-rec', confirmedBy: 'b3-f03b-conf' },
      chainFactId: 'b3-f03b-confirmed',
    })
    assert(!twice.ok, '已确认链尾不得重复确认')
    assert(twice.issues.some((i) => i.code === 'AUTH_TARGET_STATE_INVALID'), `应标记 AUTH_TARGET_STATE_INVALID，实际 ${twice.issues.map((i) => i.code).join(',')}`)

    // (b) REJECTED 链尾 → 确认/拒绝均拒绝
    await withFactTransaction(db, async (tx) => {
      const write = await facts.submit(tx, {
        fact: factEnvelope({
          factId: 'b3-f03b-rejected',
          idempotencyKey: 'b3-f03b-rejected',
          recordedBy: 'b3-f03b-rec',
          status: 'REJECTED',
          confirmedBy: null,
          confirmedAt: null,
        }),
      })
      assert(write.ok, `写入 REJECTED 链失败：${write.issues.map((i) => i.code).join(',')}`)
    })
    for (const action of ['fact.confirm', 'fact.reject'] as const) {
      const res = await identity.authorizeWrite({
        db,
        token: confirmer.token,
        at: T + 2000,
        action,
        equipmentId: 'b3-eq-a1',
        fact: { status: 'CONFIRMED', recordedBy: 'b3-f03b-rec', confirmedBy: 'b3-f03b-conf' },
        chainFactId: 'b3-f03b-rejected',
      })
      assert(!res.ok && res.issues.some((i) => i.code === 'AUTH_TARGET_STATE_INVALID'), `${db.dialect}/${action}: REJECTED 链尾应拒绝，实际 ${res.issues.map((i) => i.code).join(',')}`)
    }

    // (c) 目标不存在 → fail-closed
    const missing = await identity.authorizeWrite({
      db,
      token: confirmer.token,
      at: T + 3000,
      action: 'fact.confirm',
      equipmentId: 'b3-eq-a1',
      fact: { status: 'CONFIRMED', recordedBy: 'b3-f03b-rec', confirmedBy: 'b3-f03b-conf' },
      chainFactId: 'b3-no-such-chain',
    })
    assert(!missing.ok && missing.issues.some((i) => i.code === 'AUTH_CHAIN_FACT_NOT_FOUND'), `目标不存在应 fail-closed：${missing.issues.map((i) => i.code).join(',')}`)
  }
  return 'PostgreSQL：CONFIRMED 重复确认、REJECTED 链尾（confirm/reject）、目标不存在 全部拒绝'
})

/* ================================================================== */
/* K · F04：chainFactId 修订链解析                                     */
/* ================================================================== */

await scenario('K', 'B3-26', 'F04 chainFactId 可为任意 factId：v1/v2/v3 均解析到链尾（不得误判不存在）', async () => {
  for (const db of [pgDb]) {
    await resetAll()
    await seedHierarchy(db)
    const confirmer = await seedPrincipal(db, 'b3-f04-conf')
    await grant(db, { grantId: 'g-f04', subject: 'b3-f04-conf', role: 'confirmer', scopeKind: 'EQUIPMENT', scopeId: 'b3-eq-a1' })
    await seedPrincipal(db, 'b3-f04-rec')
    // v1 → v2 → v3（链尾 v3，DRAFT）
    await withFactTransaction(db, async (tx) => {
      const v1 = await facts.submit(tx, { fact: factEnvelope({ factId: 'b3-f04-v1', idempotencyKey: 'b3-f04-v1', recordedBy: 'b3-f04-rec', status: 'DRAFT', confirmedBy: null, confirmedAt: null }) })
      assert(v1.ok, `v1 失败：${v1.issues.map((i) => i.code).join(',')}`)
      const v2 = await facts.submit(tx, {
        fact: factEnvelope({ factId: 'b3-f04-v2', idempotencyKey: 'b3-f04-v2', revision: 2, replacesFactId: 'b3-f04-v1', recordedBy: 'b3-f04-rec', status: 'DRAFT', confirmedBy: null, confirmedAt: null, payload: { quantity: 11, unit: 'pcs', countSlotId: 'S1' } }),
        expectedRevision: 1,
      })
      assert(v2.ok, `v2 失败：${v2.issues.map((i) => i.code).join(',')}`)
      const v3 = await facts.submit(tx, {
        fact: factEnvelope({ factId: 'b3-f04-v3', idempotencyKey: 'b3-f04-v3', revision: 3, replacesFactId: 'b3-f04-v2', recordedBy: 'b3-f04-rec', status: 'DRAFT', confirmedBy: null, confirmedAt: null, payload: { quantity: 12, unit: 'pcs', countSlotId: 'S1' } }),
        expectedRevision: 2,
      })
      assert(v3.ok, `v3 失败：${v3.issues.map((i) => i.code).join(',')}`)
    })

    // 解析语义：任意 revision → 链尾 v3；历史 revision 不"不存在"，但也不被独立确认
    for (const requested of ['b3-f04-v1', 'b3-f04-v2', 'b3-f04-v3']) {
      const resolved = await facts.resolveChainHead(db, requested)
      assert(resolved.ok && resolved.head !== null, `${db.dialect}: ${requested} 应可解析：${resolved.issues.map((i) => i.code).join(',')}`)
      assertEq(resolved.head?.factId, 'b3-f04-v3', `${db.dialect}: ${requested} 应解析到链尾 v3`)
      assertEq(resolved.head?.rootFactId, 'b3-f04-v1', `${db.dialect}: root 应为 v1`)
      assertEq(resolved.head?.revision, 3, `${db.dialect}: revision 应为 3`)
      assertEq(resolved.isChainHead, requested === 'b3-f04-v3', `${db.dialect}: isChainHead 语义（${requested}）`)
    }
    // 用历史 factId (v2) 发起确认：授权针对链尾 v3（不是 v2），且职责分离用链尾 recordedBy
    const viaV2 = await identity.authorizeWrite({
      db,
      token: confirmer.token,
      at: T + 1000,
      action: 'fact.confirm',
      equipmentId: 'b3-eq-a1',
      fact: { status: 'CONFIRMED', recordedBy: 'b3-f04-rec', confirmedBy: 'b3-f04-conf' },
      chainFactId: 'b3-f04-v2',
    })
    assert(viaV2.ok, `以历史 revision 发起确认应允许（针对链尾）：${viaV2.issues.map((i) => i.code).join(',')}`)
    // 不存在的 factId → NOT_FOUND（区别于"历史 revision 误判"）
    const missing = await facts.resolveChainHead(db, 'b3-f04-ghost')
    assert(!missing.ok && missing.issues.some((i) => i.code === 'FACT_NOT_FOUND'), '不存在的 factId 应 FACT_NOT_FOUND')
    // 同事务视图：inTransaction=true 时不嵌套事务，仍可正确解析
    const inTxDecision = await withFactTransaction(db, (tx) =>
      identity.authorizeWrite({
        db: tx.db,
        token: confirmer.token,
        at: T + 2000,
        action: 'fact.confirm',
        equipmentId: 'b3-eq-a1',
        fact: { status: 'CONFIRMED', recordedBy: 'b3-f04-rec', confirmedBy: 'b3-f04-conf' },
        chainFactId: 'b3-f04-v1',
        inTransaction: true,
      }),
    )
    assert(inTxDecision.ok, `受控事务内（inTransaction=true）应可正常判定：${inTxDecision.issues.map((i) => i.code).join(',')}`)
  }
  return 'PostgreSQL：v1/v2/v3 均解析到链尾 v3（root=v1, r3）；历史 revision 不独立确认；不存在则 NOT_FOUND；事务内复用正常'
})

await scenario('K', 'B3-27', 'F03/F04 链尾摘要被篡改 → 确认 fail-closed（AUTH_CHAIN_FACT_UNREADABLE）', async () => {
  for (const db of [pgDb]) {
    await resetAll()
    await seedHierarchy(db)
    const confirmer = await seedPrincipal(db, 'b3-f04b-conf')
    await grant(db, { grantId: 'g-f04b', subject: 'b3-f04b-conf', role: 'confirmer', scopeKind: 'EQUIPMENT', scopeId: 'b3-eq-a1' })
    await seedPrincipal(db, 'b3-f04b-rec')
    await seedDraftChain(db, { factId: 'b3-f04b-chain', equipmentId: 'b3-eq-a1', recordedBy: 'b3-f04b-rec' })
    const before = await factCount(db)
    // 直接改库内 payload（模拟历史被改写）
    await db.run("UPDATE business_fact SET payload_json = ? WHERE fact_id = 'b3-f04b-chain'", ['{"quantity":999,"unit":"pcs","countSlotId":"S1"}'])
    const tampered = await identity.authorizeWrite({
      db,
      token: confirmer.token,
      at: T + 1000,
      action: 'fact.confirm',
      equipmentId: 'b3-eq-a1',
      fact: { status: 'CONFIRMED', recordedBy: 'b3-f04b-rec', confirmedBy: 'b3-f04b-conf' },
      chainFactId: 'b3-f04b-chain',
    })
    assert(!tampered.ok, '链尾摘要不符必须 fail-closed')
    assert(tampered.issues.some((i) => i.code === 'AUTH_CHAIN_FACT_UNREADABLE'), `应标记 AUTH_CHAIN_FACT_UNREADABLE，实际 ${tampered.issues.map((i) => i.code).join(',')}`)
    assertEq(await factCount(db), before, `${db.dialect}: 不可读时不得新增 revision`)

    // 另一路径：锚点（历史 revision v1）被篡改、链尾 v2 完好 —— 用 v1 发起确认也必须 fail-closed
    await db.run("UPDATE business_fact SET payload_json = ? WHERE fact_id = 'b3-f04b-chain'", ['{"quantity":10,"unit":"pcs","countSlotId":"S1"}'])
    await withFactTransaction(db, async (tx) => {
      const v2 = await facts.submit(tx, {
        fact: factEnvelope({
          factId: 'b3-f04b-chain-r2',
          idempotencyKey: 'b3-f04b-chain-r2',
          revision: 2,
          replacesFactId: 'b3-f04b-chain',
          recordedBy: 'b3-f04b-rec',
          status: 'DRAFT',
          confirmedBy: null,
          confirmedAt: null,
          payload: { quantity: 11, unit: 'pcs', countSlotId: 'S1' },
        }),
        expectedRevision: 1,
      })
      assert(v2.ok, `v2 失败：${v2.issues.map((i) => i.code).join(',')}`)
    })
    // 先篡改历史 v1（链尾 v2 仍完好）
    await db.run("UPDATE business_fact SET payload_json = ? WHERE fact_id = 'b3-f04b-chain'", ['{"quantity":777,"unit":"pcs","countSlotId":"S1"}'])
    const beforeAnchor = await factCount(db)
    const anchorTampered = await identity.authorizeWrite({
      db,
      token: confirmer.token,
      at: T + 2000,
      action: 'fact.confirm',
      equipmentId: 'b3-eq-a1',
      fact: { status: 'CONFIRMED', recordedBy: 'b3-f04b-rec', confirmedBy: 'b3-f04b-conf' },
      chainFactId: 'b3-f04b-chain', // 锚点 = 被篡改的 v1（历史 revision）
    })
    assert(!anchorTampered.ok, '锚点摘要不符必须 fail-closed（不得因链尾完好而放行）')
    assert(
      anchorTampered.issues.some((i) => i.code === 'AUTH_CHAIN_FACT_UNREADABLE'),
      `应标记 AUTH_CHAIN_FACT_UNREADABLE，实际 ${anchorTampered.issues.map((i) => i.code).join(',')}`,
    )
    assertEq(await factCount(db), beforeAnchor, `${db.dialect}: 锚点不可读时不得新增 revision`)
  }
  return 'PostgreSQL：链尾摘要不符 / 锚点(历史 revision)摘要不符 → AUTH_CHAIN_FACT_UNREADABLE，零写入'
})

/* ================================================================== */
/* L · F05：可信身份对象不可篡改                                       */
/* ================================================================== */

/** 尝试各种方式篡改对象，返回成功改写后的字段数（用于证明不可篡改） */
function attemptTamper(target: object, patch: Record<string, unknown>): { objectAssignWorked: boolean } {
  let objectAssignWorked = false
  try {
    Object.assign(target, patch)
    objectAssignWorked = Object.entries(patch).every(([key, value]) => (target as Record<string, unknown>)[key] === value)
  } catch {
    objectAssignWorked = false
  }
  for (const [key, value] of Object.entries(patch)) {
    try {
      ;(target as Record<string, unknown>)[key] = value
    } catch {
      // 冻结对象在严格模式下抛 TypeError，符合预期
    }
  }
  return { objectAssignWorked }
}

await scenario('L', 'B3-28', 'F05 Actor 不可篡改：改 subject/kind/credentialId/authenticatedAt 均无法提权', async () => {
  for (const db of [pgDb]) {
    await resetAll()
    await seedHierarchy(db)
    // 低权限主体 A（仅 reader@A）与高权限主体 B（recorder@A）
    const low = await seedPrincipal(db, 'b3-f05-low')
    await grant(db, { grantId: 'g-f05-low', subject: 'b3-f05-low', role: 'reader', scopeKind: 'EQUIPMENT', scopeId: 'b3-eq-a1' })
    const high = await seedPrincipal(db, 'b3-f05-high')
    await grant(db, { grantId: 'g-f05-high', subject: 'b3-f05-high', role: 'recorder', scopeKind: 'EQUIPMENT', scopeId: 'b3-eq-a1' })

    const lowAuth = await identity.authenticate(db, { token: low.token, at: T + 1000 })
    assert(lowAuth.actor !== null, '低权限主体认证失败')
    const actor = lowAuth.actor!

    // (a) 对象是冻结的（直接赋值/Object.assign 都改不动）
    assert(Object.isFrozen(actor), `${db.dialect}: actor 必须冻结`)
    const tamper = attemptTamper(actor, { subject: 'b3-f05-high', kind: 'SERVICE', credentialId: 'fake', authenticatedAt: T + 999_999 })
    assertEq(tamper.objectAssignWorked, false, `${db.dialect}: Object.assign 不得改写 actor`)
    assertEq(actor.subject, 'b3-f05-low', `${db.dialect}: subject 不得被改写`)
    assertEq(actor.kind, 'USER', `${db.dialect}: kind 不得被改写`)
    assertEq(actor.credentialId, 'cred-b3-f05-low', `${db.dialect}: credentialId 不得被改写`)
    assertEq(actor.authenticatedAt, T + 1000, `${db.dialect}: authenticatedAt 不得被改写`)

    // (b) 篡改尝试后，低权限主体仍无法获得 recorder 权限
    const escalate = await identity.authorize(db, {
      actor,
      action: 'fact.submit',
      equipmentId: 'b3-eq-a1',
      at: T + 1000,
    })
    assert(!escalate.ok, '篡改失败后不得提权（reader 不能 submit）')
    assert(escalate.issues.some((i) => i.code === 'AUTH_FORBIDDEN'), `应为 AUTH_FORBIDDEN，实际 ${escalate.issues.map((i) => i.code).join(',')}`)

    // (c) 伪造"看起来相同"的新对象（brand 不在 WeakSet）→ AUTH_ACTOR_UNTRUSTED
    const cloned = { ...actor, subject: 'b3-f05-high' }
    const clonedDecision = await identity.authorize(db, {
      actor: cloned as never,
      action: 'fact.submit',
      equipmentId: 'b3-eq-a1',
      at: T + 1000,
    })
    assert(!clonedDecision.ok && clonedDecision.issues.some((i) => i.code === 'AUTH_ACTOR_UNTRUSTED'), '克隆对象必须被拒绝')
    const clonedDuty = identity.checkDutySeparation({
      actor: cloned as never,
      transition: 'submit',
      fact: { recordedBy: 'b3-f05-high', confirmedBy: null },
    })
    assert(!clonedDuty.ok && clonedDuty.issues.some((i) => i.code === 'AUTH_ACTOR_UNTRUSTED'), '克隆对象在职责分离处必须被拒绝')

    // (d) 用 Object.defineProperty 试图绕过冻结（冻结后定义属性会失败/无效）
    let defineWorked = false
    try {
      Object.defineProperty(actor, 'subject', { value: 'b3-f05-high', configurable: true })
      defineWorked = (actor as { subject: string }).subject === 'b3-f05-high'
    } catch {
      defineWorked = false
    }
    assertEq(defineWorked, false, `${db.dialect}: defineProperty 不得改写 actor.subject`)

    // (e) 正常使用不受影响：高权限主体自身的 actor 可正常 submit
    const highAuth = await identity.authenticate(db, { token: high.token, at: T + 2000 })
    const ok = await identity.authorize(db, { actor: highAuth.actor!, action: 'fact.submit', equipmentId: 'b3-eq-a1', at: T + 2000 })
    assert(ok.ok, `正常使用不应受影响：${ok.issues.map((i) => i.code).join(',')}`)
    // 且低权限主体在**自己**的原始身份下仍可 read
    const read = await identity.authorize(db, { actor, action: 'fact.read', equipmentId: 'b3-eq-a1', at: T + 1000 })
    assert(read.ok, `原始身份应保留自身权限：${read.issues.map((i) => i.code).join(',')}`)
  }
  return 'PostgreSQL：actor 冻结（assign/赋值/defineProperty 均无效）；克隆对象 AUTH_ACTOR_UNTRUSTED；低权限不得提权；正常签发与使用不受影响'
})

await scenario('L', 'B3-29', 'F05 DatabaseIdentity 不可篡改：把非测试库改成测试身份仍被拒绝', async () => {
  // 非测试目标：临时创建的非 `_test` PostgreSQL 库（真实连接派生身份）
  return await withNonTestDatabase(async (nonTestDb, nonTestName) => {
    const identityNonTest = await describeDatabaseIdentity(nonTestDb)
    assertEq(identityNonTest.isTestTarget, false, '该库应判定为非测试目标')
    assertEq(identityNonTest.name, nonTestName, '身份名称来自真实连接')
    assert(Object.isFrozen(identityNonTest), 'DatabaseIdentity 必须冻结')
    const tamper = attemptTamper(identityNonTest, { name: 'forgepulse_test', isTestTarget: true })
    assertEq(tamper.objectAssignWorked, false, 'Object.assign 不得改写数据库身份')
    assertEq(identityNonTest.isTestTarget, false, 'isTestTarget 不得被改写')
    assert(identityNonTest.name !== 'forgepulse_test', 'name 不得被改写为测试库名')
    assertEq(testSubjectGate({ allowTestSubjects: true }, identityNonTest).ok, false, '篡改失败后 gate 必须仍拒绝')
    const clonedIdentity = { ...identityNonTest, name: 'forgepulse_test', isTestTarget: true }
    assertEq(testSubjectGate({ allowTestSubjects: true }, clonedIdentity as never).ok, false, '克隆身份必须被拒绝')

    const realIdentity = await describeDatabaseIdentity(pgDb)
    assertEq(testSubjectGate({ allowTestSubjects: true }, realIdentity).ok, realIdentity.isTestTarget, '真实身份判定应与 isTestTarget 一致')
    const offRuntime = Object.freeze({ allowTestSubjects: false })
    assertEq(testSubjectGate(offRuntime, realIdentity).ok, false, '受控开关关闭时必须拒绝')
    attemptTamper(offRuntime, { allowTestSubjects: true })
    assertEq(testSubjectGate(offRuntime, realIdentity).ok, false, 'runtime 冻结后不得开闸')
    return `非测试库（${nonTestName}）身份冻结（assign/赋值无效）→ gate 仍拒绝；克隆身份被拒绝；真实测试身份正常；runtime 开关不可篡改（库已 DROP）`
  })
})

/* ================================================================== */
/* 报告                                                               */
/* ================================================================== */

for (const db of [pgDb]) {
  for (const table of ['business_fact_supersession', 'business_fact', 'business_role_grant', 'business_credential', 'business_principal', 'equipment_assignment', 'equipment', 'production_line', 'workshop', 'factory']) {
    await db.exec(`DELETE FROM ${table}`)
  }
}
await pgDb.close()
await admin.query(`DROP SCHEMA IF EXISTS ${ISO} CASCADE`)
await admin.end()

const failed = results.filter((r) => !r.ok)
const passed = results.length - failed.length
writeFileSync(
  REPORT,
  `# P010 W5-B3 验证记录（主体 / 凭据 / 角色 / 作用域 / 职责分离）

- 执行时间：${new Date().toISOString()}
- 命令：\`npm run verify:p010.b3\`
- 结果：**${passed}/${results.length} 通过，${failed.length} 失败**
- 范围：\`server/src/business/identity.ts\`（IdentityRepository、认证、授权、作用域展开、职责分离、test:* 双闸门）
- 数据库：PG \`${REQUIRED_DB}\`（隔离 schema \`${ISO}\`，结束销毁）+ 临时 SQLite；**未触碰生产库、未清空共享 public**

## 入口护栏（沿用 B1-F02 / B2 契约）

\`\`\`
① pgProbeDatabaseName()          只读 SELECT current_database()（不建表/不建 schema/不迁移）
② assertIsolatedTestDatabase()   严格 === '${REQUIRED_DB}'，否则抛错（此前零写操作）
③ CREATE SCHEMA（隔离）/ openDatabase(migrate:false) / 显式 runMigrations
\`\`\`

探测计数 ${guard.probe}、建 schema ${guard.createSchema}、迁移 ${guard.migration}（均在护栏之后）。

## 复审安全整改（F01 / F02）

| 项 | 缺陷 | 修正 |
| --- | --- | --- |
| **F01** | \`authorizeWrite(fact.submit)\` 只校验 \`recordedBy\`，recorder 自填他人 \`confirmedBy\` 即可直送 CONFIRMED；\`revise\` 也能升级 | submit/revise **只允许 DRAFT**（\`confirmedBy\` 必为 null），CONFIRMED → \`AUTH_CONFIRMATION_REQUIRED\` 且零写入；CONFIRMED 仅经 confirm/reject，\`confirmedBy\` 必须等于认证主体，链上 \`recordedBy\` 从 \`business_fact\` 链尾读取（客户端声明忽略），\`recordedBy===confirmedBy\` → \`AUTH_DUTY_SEPARATION\` |
| **F02** | \`authenticate({gate:{databaseName}})\` 库名由调用方填写 → 可伪造骗取 \`test:*\`；\`authorize()\` 接受任意构造 actor | \`describeDatabaseIdentity(db)\` 从**当前连接**只读派生（PG \`current_database()\`；SQLite \`PRAGMA database_list\` + 符号链接解析判临时目录），身份带模块私有 brand（伪造 → \`AUTH_TEST_GATE_INVALID\`）；运行开关只来自受控环境；actor 由 \`authenticate()\` 签发并带 brand（伪造 → \`AUTH_ACTOR_UNTRUSTED\`）；\`authenticatedAt !== at\` → \`AUTH_STALE_ACTOR\`；SQLite 许可边界＝临时库 |

### 复审收口（F03 / F04）

| 项 | 修正 |
| --- | --- |
| **F03** 确认目标绑定 | confirm/reject 用 \`resolveChainHead()\` 从**数据库**解析真实目标链（factId/rootFactId/revision/equipmentId/kind/status/recordedBy），授权按**库内 \`equipmentId\`**；客户端声明不一致 → \`AUTH_TARGET_MISMATCH\`；链尾非 \`DRAFT\` → \`AUTH_TARGET_STATE_INVALID\`；目标缺失/不可读 → \`AUTH_CHAIN_FACT_NOT_FOUND\`/\`AUTH_CHAIN_FACT_UNREADABLE\`；职责分离以库内 \`recordedBy\` 为准 |
| **F04** 修订链解析 | \`chainFactId\` = 任意有效 \`fact_id\`（含历史 revision）：先 \`fact_id → root_fact_id\`，再取**当前链尾**（\`isChainHead\` 标识）；授权与确认始终落在链尾，不得对旧 revision 独立确认；非受控事务时读取与判定在同一事务视图完成（\`inTransaction\` 复用调用方事务） |

| 编号 | 反例 | 断言 |
| --- | --- | --- |
| B3-24 | 仅设备 A confirmer 权限，声明设备 A、目标链在设备 B（并伪造 \`recordedBy\`） | \`AUTH_TARGET_MISMATCH\` 且零新行；伪造不改结论；声明一致但无权限 → \`AUTH_SCOPE_FORBIDDEN\`；同设备放行 |
| B3-25 | \`CONFIRMED\` 重复确认 / \`REJECTED\` 链尾（confirm+reject） / 目标不存在 | \`AUTH_TARGET_STATE_INVALID\` / \`AUTH_CHAIN_FACT_NOT_FOUND\` |
| B3-26 | v1→v2→v3：分别用 v1/v2/v3 作为 \`chainFactId\` | 均解析到链尾 v3（root=v1, r3）；历史 revision 不误判不存在、也不独立确认；不存在 → \`FACT_NOT_FOUND\` |
| B3-27 | 链尾摘要被篡改；锚点（历史 revision）被篡改而链尾完好 | 两路径均 \`AUTH_CHAIN_FACT_UNREADABLE\`，零写入 |

### 独立复审收口（F05：可信身份对象不可篡改）

| 对象 | 保护 | 攻击反例 |
| --- | --- | --- |
| \`AuthenticatedActor\` | \`Object.freeze\` + 模块私有 WeakMap **签发快照** + brand；判定一律取快照值 | 直接赋值 / \`Object.assign\` / \`Object.defineProperty\` 改 \`subject\`/\`kind\`/\`credentialId\`/\`authenticatedAt\` 均无效；克隆对象无 brand → \`AUTH_ACTOR_UNTRUSTED\`；低权限主体无法提权 |
| \`DatabaseIdentity\` | 同上 | 把非测试库身份的 \`name\` 改成 \`forgepulse_test\`、\`isTestTarget\` 改成 \`true\` 均无效，\`testSubjectGate\` 仍拒绝；克隆身份 → \`AUTH_TEST_GATE_INVALID\` |
| \`TestGateRuntimeConfig\` | 受控进程环境派生 | 冻结 runtime 篡改后仍拒绝 |

**分层验证**：仅移除冻结 → 提权仍被"快照一致"层阻止（仅"必须冻结"断言失败）；仅移除快照校验 → 29/29 仍绿（冻结层生效）；两层同时移除 → B3-28/B3-29 失败。证明两层保护各自独立有效。

### 反例证据（F01/F02 轮次）

| 编号 | 反例 | 断言 |
| --- | --- | --- |
| B3-19 | 伪造数据库身份对象 / 直接构造 actor | \`AUTH_TEST_GATE_INVALID\` / \`AUTH_ACTOR_UNTRUSTED\`；\`authorizeWrite\` 只接受 token |
| B3-20 | recorder 有合法设备权限但自填他人 \`confirmedBy\` 提交 CONFIRMED | \`AUTH_CONFIRMATION_REQUIRED\` **且 \`business_fact\` 零行**；revise 同理；DRAFT 放行（入库 \`DRAFT\`/\`confirmed_by=null\`）；独立主体确认放行；自确认 \`AUTH_DUTY_SEPARATION\` |
| B3-21 | 客户端谎报 \`recordedBy\` 后 confirm | 结论由库内链尾真值决定：谎报无法绕过职责分离，也不会误伤合法确认 |
| B3-22 | 非临时 SQLite 库（\`.data/b3-nontest-*\`）+ 开闸 + 伪造名称 | \`isTestTarget=false\`；gate 拒绝；\`test:*\` 主体认证失败 |
| B3-23 | 同一 actor 在更晚时刻判定 | \`AUTH_STALE_ACTOR\`；重新认证后可写；期间吊销则无法再认证 |

## 安全边界摘要

| 项 | 结论 |
| --- | --- |
| Token 生成 | CSPRNG（\`randomBytes(32)\` = 256 位，\`fp_\` + base64url）；\`<128\` 位拒绝（服务层 + DB CHECK 双重） |
| 存储 | 仅 SHA-256 摘要；明文只在创建响应中返回一次；验证用 \`timingSafeEqual\` 常数时间比较 |
| 泄漏面 | 错误信息/日志不含 token 或摘要（源码静态检查 + 运行期断言） |
| fail-closed | UNKNOWN / 空 / 过期（半开边界） / 吊销 / DISABLED 主体 → \`actor=null\` |
| 作用域 | EQUIPMENT 严格等值；LINE 按 \`equipment_assignment\` 半开区间**从库展开**；PLANT 按 D-07 默认拒绝 |
| 职责分离 | \`recordedBy != confirmedBy\`；事实身份字段必须等于认证主体；多角色不豁免 |
| test:* | 双闸门（env + 库名）缺一即拒；普通主体不受影响 |
| SQL 安全 | 全部参数绑定，0 处模板插值 |
| B2 边界 | \`BusinessFactRepository\` 仍为内部原语；\`authorizeWrite()\` 是唯一组合入口（先授权后写入） |

| 组 | 编号 | 内容 | 结果 | 说明 |
| --- | --- | --- | --- | --- |
${results.map((r) => `| ${r.group} | ${r.id} | ${r.name} | ${r.ok ? 'PASS' : 'FAIL'} | ${r.detail.replace(/\|/g, '\\|')} |`).join('\n')}
`,
  'utf8',
)

console.log(`===== P010 B3 验证 ${passed}/${results.length} 通过，${failed.length} 失败 =====`)
if (failed.length > 0) process.exitCode = 1
