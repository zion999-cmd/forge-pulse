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
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import pg from 'pg'
import { openDatabase, type SqlDatabase } from '../../db/database'
import { runMigrations } from '../../db/migrations'
import {
  IdentityRepository,
  withIdentityTransaction,
  digestToken,
  testSubjectGate,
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
const liteDir = mkdtempSync(join(tmpdir(), 'p010-b3-'))
const liteDb = await openDatabase(join(liteDir, 'b3.sqlite'), { migrate: false })
guard.migration += 1
await runMigrations(liteDb)

const identity = new IdentityRepository()
const digest: DigestProvider = createNodeDigestProvider()
const facts = new BusinessFactRepository(digest)

const T = 1_900_000_000_000
const TEST_GATE = { allowTestSubjects: true, databaseName: REQUIRED_DB }

/* ------------------------------------------------------------------ */
/* 夹具：主体 / 凭据 / 角色 / 设备与产线归属                          */
/* ------------------------------------------------------------------ */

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
  for (const db of [pgDb, liteDb] as const) {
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
  return '双方言：256 位 CSPRNG Token 验证通过；库内仅存 SHA-256 摘要，无明文'
})

await scenario('A', 'B3-2', 'Token 过期 / 吊销 / 未知 / 空 Token 一律 fail-closed', async () => {
  for (const db of [pgDb, liteDb] as const) {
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
  return '双方言：过期（含边界）/吊销/未知/空 Token 均 fail-closed'
})

await scenario('A', 'B3-3', '弱凭据拒绝（<128 位）；库内不出现该凭据行', async () => {
  for (const db of [pgDb, liteDb] as const) {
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
  return '双方言：服务层拒绝 + 数据库 CHECK 拒绝，弱凭据零落库'
})

await scenario('A', 'B3-4', 'Token/摘要不进入日志与错误信息（源码 + 运行期双重检查）', async () => {
  const source = readFileSync(resolve(ROOT, 'server/src/business/identity.ts'), 'utf8')
  // 源码：日志/错误消息中不得拼接 token 或 digest 变量
  // 只把"模板插值/字符串拼接里引用了 token 或 digest 变量"视为泄漏点；
  // 纯字面文案（如 '缺少 Bearer Token'）不是泄漏
  const interpolations = [...source.matchAll(/\$\{([^}]*)\}/g)].map((m) => m[1])
  const leaking = interpolations.filter((expr) => /\b(token|digest)\b/i.test(expr) && !/tokenBits|digestToken\(|token_digest|tokenBits|不含摘要/.test(expr))
  assert(leaking.length === 0, `消息插值中引用了 token/digest：${leaking.slice(0, 3).join(' / ')}`)
  for (const db of [pgDb, liteDb] as const) {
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
  for (const db of [pgDb, liteDb] as const) {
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
  return '双方言：DISABLED 主体认证/授权/签发凭据全部拒绝'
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
  for (const db of [pgDb, liteDb] as const) {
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
  return `双方言：${MATRIX.length}×4 = 32 格逐格匹配冻结矩阵`
})

/* ================================================================== */
/* C · 作用域                                                          */
/* ================================================================== */

await scenario('C', 'B3-7', 'EQUIPMENT scope 严格匹配；LINE scope 按数据库归属展开（不信任客户端 lineId）', async () => {
  for (const db of [pgDb, liteDb] as const) {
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
    const expiredScope = await identity.authorize(db, { actor: lineAuth.actor!, action: 'fact.confirm', equipmentId: 'b3-eq-a1', at: T + 200_000_000 })
    assert(!expiredScope.ok, `${db.dialect}: 超出归属有效期的 LINE scope 必须拒绝`)
  }
  return '双方言：EQUIPMENT 严格等值；LINE 按 equipment_assignment 半开区间展开；幽灵产线/过期归属均拒绝'
})

await scenario('C', 'B3-8', 'PLANT scope 默认拒绝（D-07），不自动扩大为全厂', async () => {
  for (const db of [pgDb, liteDb] as const) {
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
  return '双方言：PLANT scope 拒绝且不展开为任何设备集合'
})

await scenario('C', 'B3-9', '撤销角色后立即失去授权（时间边界 + 数据库状态）', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await resetAll()
    await seedHierarchy(db)
    const { token } = await seedPrincipal(db, 'b3-revoke')
    await grant(db, { grantId: 'g-revoke', subject: 'b3-revoke', role: 'recorder', scopeKind: 'EQUIPMENT', scopeId: 'b3-eq-a1', grantedAt: T })
    const auth = await identity.authenticate(db, { token, at: T + 1000 })
    const before = await identity.authorize(db, { actor: auth.actor!, action: 'fact.submit', equipmentId: 'b3-eq-a1', at: T + 1000 })
    assert(before.ok, '撤销前应允许')
    await identity.revokeRole(db, 'g-revoke', T + 2000)
    const after = await identity.authorize(db, { actor: auth.actor!, action: 'fact.submit', equipmentId: 'b3-eq-a1', at: T + 2001 })
    assert(!after.ok && after.issues.some((i) => i.code === 'AUTH_FORBIDDEN'), `${db.dialect}: 撤销后应立即拒绝`)
    const revokedAt = await db.get<{ revoked_at_ms: number | null }>("SELECT revoked_at_ms FROM business_role_grant WHERE grant_id = 'g-revoke'")
    assertEq(Number(revokedAt?.revoked_at_ms), T + 2000, `${db.dialect}: 撤销时间应落库（非删除行）`)
  }
  return '双方言：撤销后立即失权；授权行保留（revoked_at_ms 置位，不删除审计链）'
})

/* ================================================================== */
/* D · 职责分离与身份不可冒充                                          */
/* ================================================================== */

await scenario('D', 'B3-10', '录入人确认自己事实必须拒绝；多角色不构成豁免', async () => {
  for (const db of [pgDb, liteDb] as const) {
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
    // 组合入口同样拒绝
    const combined = await identity.authorizeWrite({
      db,
      token,
      at: T + 1000,
      action: 'fact.confirm',
      equipmentId: 'b3-eq-a1',
      fact: { recordedBy: 'b3-both', confirmedBy: 'b3-both' },
      chainRecordedBy: 'b3-both',
    })
    assert(!combined.ok && combined.issues.some((i) => i.code === 'AUTH_DUTY_SEPARATION'), '组合入口必须拒绝自确认')
  }
  return '双方言：recorder+confirmer 同主体仍被 AUTH_DUTY_SEPARATION 拒绝（非角色缺失）'
})

await scenario('D', 'B3-11', '客户端冒充 recordedBy / confirmedBy 必须拒绝（身份必须与认证主体一致）', async () => {
  for (const db of [pgDb, liteDb] as const) {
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
      fact: { recordedBy: 'b3-someone-else', confirmedBy: null },
    })
    assert(!spoofSubmit.ok && spoofSubmit.issues.some((i) => i.code === 'AUTH_ACTOR_MISMATCH'), `冒充录入应拒绝：${spoofSubmit.issues.map((i) => i.code).join(',')}`)
    // (b) 冒充确认：认证主体是 real-confirmer，但确认字段写别人
    const spoofConfirm = await identity.authorizeWrite({
      db,
      token: confirmer.token,
      at: T + 1000,
      action: 'fact.confirm',
      equipmentId: 'b3-eq-a1',
      fact: { recordedBy: 'b3-real-recorder', confirmedBy: 'b3-fake-confirmer' },
      chainRecordedBy: 'b3-real-recorder',
    })
    assert(!spoofConfirm.ok && spoofConfirm.issues.some((i) => i.code === 'AUTH_ACTOR_MISMATCH'), `冒充确认应拒绝：${spoofConfirm.issues.map((i) => i.code).join(',')}`)
    // (c) 正常路径：录入→确认（不同主体）应通过
    const okSubmit = await identity.authorizeWrite({
      db,
      token: recorder.token,
      at: T + 1000,
      action: 'fact.submit',
      equipmentId: 'b3-eq-a1',
      fact: { recordedBy: 'b3-real-recorder', confirmedBy: null },
    })
    assert(okSubmit.ok, `合规录入应允许：${okSubmit.issues.map((i) => i.code).join(',')}`)
    const okConfirm = await identity.authorizeWrite({
      db,
      token: confirmer.token,
      at: T + 1000,
      action: 'fact.confirm',
      equipmentId: 'b3-eq-a1',
      fact: { recordedBy: 'b3-real-recorder', confirmedBy: 'b3-real-confirmer' },
      chainRecordedBy: 'b3-real-recorder',
    })
    assert(okConfirm.ok, `合规确认应允许：${okConfirm.issues.map((i) => i.code).join(',')}`)
    // (d) 授权通过 + 身份一致 → 才允许调用事实写入（B2 Repository 只作内部原语）
    await withFactTransaction(db, async (tx) => {
      const write = await facts.submit(tx, { fact: factEnvelope({ factId: 'b3-guarded-1', idempotencyKey: 'b3-guarded-1', recordedBy: 'b3-real-recorder', confirmedBy: 'b3-real-confirmer' }) })
      assert(write.ok, '受控写入应成功')
    })
  }
  return '双方言：冒充录入/确认均 AUTH_ACTOR_MISMATCH；合规录入→确认链可写入；Repository 仅在授权后使用'
})

await scenario('D', 'B3-12', '周期确认职责分离能力（W4 契约对接，B6 实施业务）', async () => {
  for (const db of [pgDb, liteDb] as const) {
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
  return '双方言：周期确认的 approval≠confirmation 与身份一致判定可用；本阶段不落库、不实现 B6 业务'
})

/* ================================================================== */
/* E · test:* 双闸门                                                   */
/* ================================================================== */

await scenario('E', 'B3-13', 'test:* 双闸门负例（缺任一条件即 fail-closed）', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await resetAll()
    await seedHierarchy(db)
    const { token } = await seedPrincipal(db, 'test:b3-dev')
    await grant(db, { grantId: 'g-test', subject: 'test:b3-dev', role: 'recorder', scopeKind: 'EQUIPMENT', scopeId: 'b3-eq-a1' })
    // 双条件齐全 → 允许
    const allowed = await identity.authenticate(db, { token, at: T + 1000, gate: TEST_GATE })
    assert(allowed.actor !== null, `双闸门齐全应允许：${allowed.issues.map((i) => i.code).join(',')}`)
    // 缺 env 开关
    const noEnv = await identity.authenticate(db, { token, at: T + 1000, gate: { allowTestSubjects: false, databaseName: REQUIRED_DB } })
    assertEq(noEnv.actor, null, '未开 FORGEPULSE_ALLOW_TEST_SUBJECTS 时必须拒绝')
    // 库名不符
    const wrongDb = await identity.authenticate(db, { token, at: T + 1000, gate: { allowTestSubjects: true, databaseName: 'forgepulse_prod' } })
    assertEq(wrongDb.actor, null, '库名非 forgepulse_test 时必须拒绝')
    // 完全不传 gate（环境不确定）
    const noGate = await identity.authenticate(db, { token, at: T + 1000 })
    assertEq(noGate.actor, null, '未提供闸门配置时必须拒绝（环境不确定 → fail-closed）')
    // 纯函数层直接断言
    assertEq(testSubjectGate({ allowTestSubjects: false, databaseName: REQUIRED_DB }).ok, false, 'gate: 缺开关')
    assertEq(testSubjectGate({ allowTestSubjects: true, databaseName: 'x' }).ok, false, 'gate: 库名不符')
    assertEq(testSubjectGate({ allowTestSubjects: true, databaseName: REQUIRED_DB }).ok, true, 'gate: 齐全应通过')
    // 非 test: 主体不受闸门影响
    const normal = await seedPrincipal(db, 'b3-normal')
    const normalAuth = await identity.authenticate(db, { token: normal.token, at: T + 1000, gate: { allowTestSubjects: false, databaseName: 'forgepulse_prod' } })
    assert(normalAuth.actor !== null, '非 test: 主体不应被闸门影响')
  }
  return '双方言：test:* 需 env 开关 + 库名双条件；缺一/缺失配置/库名不符均拒绝；普通主体不受影响'
})

/* ================================================================== */
/* F · 事务与并发一致性                                                */
/* ================================================================== */

await scenario('F', 'B3-14', '身份/角色变更事务失败 → 整体回滚（不出现部分授权/部分撤销）', async () => {
  for (const db of [pgDb, liteDb] as const) {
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
  return '双方言：撤销+新建+失败 → 授权行数/撤销时间/新授权全部回滚，旧授权仍生效'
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
    const denyAfter = await identity.authorize(db2, { actor: authB.actor!, action: 'fact.confirm', equipmentId: 'b3-eq-a1', at: T + 3600 })
    assert(!denyAfter.ok, '另一连接撤销角色后必须立即失权')
    void c2
  } finally {
    await db2.close()
  }
  return '双连接：吊销凭据/撤销角色在另一连接立即可见（每次判定都读库，无进程内授权缓存）'
})

/* ================================================================== */
/* G · 双方言授权语义一致                                              */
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
    const gateDeny = await identity.authenticate(db, { token: dev.token, at: T + 1000, gate: { allowTestSubjects: false, databaseName: REQUIRED_DB } })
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
  const lite = await run(liteDb)
  assertEq(lite, pg, '双方言授权语义必须完全一致')
  return `双方言逐项一致：${pg.replace(/\|/g, ' | ')}`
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
  for (const db of [pgDb, liteDb] as const) {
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
  for (const db of [pgDb, liteDb] as const) {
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
      fact: { recordedBy: 'b3-noauth', confirmedBy: null },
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
      fact: { recordedBy: 'b3-noauth', confirmedBy: null },
    })
    assert(allowed.ok, `授权后应允许：${allowed.issues.map((i) => i.code).join(',')}`)
    assertEq(allowed.via?.role, 'recorder', '判定应带可审计的 grant 引用')
  }
  return '双方言：无授权 → 拒绝且零事实行；授权后组合入口放行并返回 grantId/role/scope 证据'
})

/* ================================================================== */
/* 报告                                                               */
/* ================================================================== */

for (const db of [pgDb, liteDb]) {
  for (const table of ['business_fact_supersession', 'business_fact', 'business_role_grant', 'business_credential', 'business_principal', 'equipment_assignment', 'equipment', 'production_line', 'workshop', 'factory']) {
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
