#!/usr/bin/env tsx
/**
 * P012 / W2-2（本轮）· 密码凭据与会话服务（内部能力，未开放 Cookie 认证路径）
 *
 * 运行：`npm run verify:p012.w2session`
 * 覆盖：scrypt 哈希/校验、唯一盐、参数与长度约束、会话签发/校验/过期/撤销、改密与禁用、
 *       登录统一失败语义与限流、一次性 bootstrap（不可重复、不自动提权）、凭据脱敏、Bearer 回归。
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../../db/database'
import { runMigrations } from '../../db/migrations'
import { IdentityRepository } from '../../business/identity'
import { SessionService } from '../../auth/session'
import { hashPassword, verifyPassword, MIN_PASSWORD_LENGTH } from '../../auth/passwords'

const rows: { id: string; name: string; ok: boolean; detail: string }[] = []
function record(id: string, name: string, ok: boolean, detail: string): void {
  rows.push({ id, name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${id} | ${name} | ${detail}`.slice(0, 320))
}
async function scenario(id: string, name: string, fn: () => Promise<string>): Promise<void> {
  try { record(id, name, true, await fn()) } catch (err) { record(id, name, false, String(err instanceof Error ? err.message : err).slice(0, 400)) }
}
function assert(cond: unknown, msg: string): asserts cond { if (!cond) throw new Error(msg) }
const eq = <T>(a: T, b: T, msg: string) => { if (a !== b) throw new Error(`${msg}：期望 ${String(b)}，实际 ${String(a)}`) }

const dir = mkdtempSync(join(tmpdir(), 'w2sess-'))
const dbPath = join(dir, 'w2sess.sqlite')
const db = await openDatabase(dbPath, { migrate: false })
await runMigrations(db)
const identity = new IdentityRepository()
const sessions = new SessionService({ identity })
const now = Date.now()
const T0 = now

// 受控主体：一个 approver（有授权）、一个无授权主体、一个将被禁用的主体
async function seed(subject: string, role: 'approver' | 'reader', grant: boolean): Promise<void> {
  if (!(await identity.findPrincipal(db, subject))) {
    await identity.createPrincipal(db, { subject, displayName: subject, kind: 'USER', createdAt: T0 })
  }
  if (grant) {
    await identity.grantRole(db, {
      grantId: `g-${subject}-${role}-${T0}`, subject, role, scopeKind: 'EQUIPMENT', scopeId: 'press01', grantedBy: 'test:admin', grantedAt: T0,
    })
  }
}
await seed('acct:admin', 'approver', true)
await seed('acct:nogrant', 'reader', false)
await seed('acct:disabled', 'reader', true)
await db.run('UPDATE business_principal SET status = ?, disabled_at_ms = ? WHERE subject = ?', ['DISABLED', T0, 'acct:disabled'])

const GOOD_PASSWORD = 'forge-pulse-Str0ng-pass'

await scenario('P1', 'scrypt 哈希与校验（唯一盐、常数时间、错误密码拒绝）', async () => {
  const a = hashPassword(GOOD_PASSWORD)
  const b = hashPassword(GOOD_PASSWORD)
  eq(a.algorithm, 'scrypt', '算法')
  eq(a.params.N >= 16384, true, 'N 参数受控下限')
  assert(a.salt !== b.salt, '两次哈希必须使用不同随机盐')
  assert(a.hash !== b.hash, '同密码不同盐必须产生不同派生值')
  eq(verifyPassword(GOOD_PASSWORD, a), true, '正确密码必须通过')
  eq(verifyPassword(GOOD_PASSWORD + 'x', a), false, '错误密码必须拒绝')
  eq(verifyPassword(GOOD_PASSWORD, null), false, '缺失记录必须拒绝（不抛错）')
  eq(verifyPassword(null, a), false, '非字符串输入必须拒绝')
  return `salt 唯一、参数 N=${a.params.N}/r=${a.params.r}/p=${a.params.p}、正确/错误/缺失/非法输入 4 类校验正确`
})

await scenario('P2', '密码长度与参数约束（不做 DoS 放大）', async () => {
  let short = 'none'
  try { hashPassword('short') } catch (err) { short = String((err as Error & { code?: string }).code ?? 'ERR') }
  let long = 'none'
  try { hashPassword('x'.repeat(1024)) } catch (err) { long = String((err as Error & { code?: string }).code ?? 'ERR') }
  let badParams = 'none'
  try { hashPassword(GOOD_PASSWORD, { N: 2, r: 8, p: 1, keyLen: 64 } as never) } catch (err) { badParams = String((err as Error & { code?: string }).code ?? 'ERR') }
  eq(short, 'PASSWORD_TOO_SHORT', '过短密码')
  eq(long, 'PASSWORD_TOO_LONG', '过长密码')
  eq(badParams, 'PASSWORD_PARAMS_INVALID', '非法 scrypt 参数')
  return `最短 ${MIN_PASSWORD_LENGTH}；过短/过长/非法参数分别被拒绝（${short}/${long}/${badParams}）`
})

await scenario('P3', '一次性 bootstrap：设置密码、写标记、不自动提权、不可重复', async () => {
  // 先验证"无授权主体不得初始化"（此时标记尚未写入，才能命中 PRINCIPAL_INVALID 分支）
  const noGrant = await sessions.bootstrapAdmin(db, { subject: 'acct:nogrant', password: GOOD_PASSWORD, at: T0 })
  eq(noGrant.code, 'AUTH_BOOTSTRAP_PRINCIPAL_INVALID', '无授权主体不得初始化')
  const grants = await identity.listGrants(db, 'acct:nogrant', T0)
  eq(grants.length, 0, 'bootstrap 不得自动授予任何角色')

  const first = await sessions.bootstrapAdmin(db, { subject: 'acct:admin', password: GOOD_PASSWORD, at: T0 })
  eq(first.ok, true, `首次 bootstrap（${String(first.code)}）`)
  const marker = await db.get<{ subject: string }>("SELECT subject FROM platform_bootstrap WHERE bootstrap_key = 'admin'")
  eq(String(marker?.subject), 'acct:admin', 'bootstrap 标记必须持久化')
  const again = await sessions.bootstrapAdmin(db, { subject: 'acct:admin', password: 'another-Str0ng-pass', at: T0 + 1 })
  eq(again.code, 'AUTH_BOOTSTRAP_ALREADY_DONE', '第二次 bootstrap 必须拒绝')
  // 一次性标记是**全局**的：换主体也不得再执行（防止"清空凭据表后重放"）
  const otherSubject = await sessions.bootstrapAdmin(db, { subject: 'acct:nogrant', password: GOOD_PASSWORD, at: T0 + 2 })
  eq(otherSubject.code, 'AUTH_BOOTSTRAP_ALREADY_DONE', '一次性标记必须全局生效（换主体也不可重复）')
  // 密码材料不得以明文落库
  const cred = await db.get<{ algorithm: string; salt: string; hash: string; params_json: string }>(
    'SELECT algorithm, salt, hash, params_json FROM business_password_credential WHERE subject = ?', ['acct:admin'],
  )
  const serialized = JSON.stringify(cred)
  assert(!serialized.includes(GOOD_PASSWORD), '密码明文不得落库')
  eq(String(cred?.algorithm), 'scrypt', '算法必须落库为 scrypt')
  assert(String(cred?.salt ?? '').length > 0 && String(cred?.hash ?? '').length > 0, '盐与派生值必须落库')
  assert(String(cred?.params_json ?? '').includes('N'), 'scrypt 参数必须随行保存')
  return `无授权主体被拒且未授予角色；首次成功 + 标记持久化；重复/换主体 → AUTH_BOOTSTRAP_ALREADY_DONE；库内无密码明文`
})

await scenario('P4', '登录：成功签发会话；错误密码/不存在账号/禁用账号统一失败语义', async () => {
  const ok = await sessions.login(db, { subject: 'acct:admin', password: GOOD_PASSWORD, at: T0 + 2, ip: '127.0.0.1' })
  eq(ok.ok, true, `正确密码登录（${String(ok.code)}）`)
  assert(ok.value && ok.value.token.startsWith('fp_sess_'), '会话 token 必须有唯一前缀且高熵')
  const wrong = await sessions.login(db, { subject: 'acct:admin', password: 'wrong-password-xx', at: T0 + 3, ip: '127.0.0.1' })
  const missing = await sessions.login(db, { subject: 'acct:ghost', password: GOOD_PASSWORD, at: T0 + 3, ip: '127.0.0.1' })
  const disabled = await sessions.login(db, { subject: 'acct:disabled', password: GOOD_PASSWORD, at: T0 + 3, ip: '127.0.0.1' })
  eq(wrong.code, 'AUTH_LOGIN_FAILED', '错误密码')
  eq(missing.code, 'AUTH_LOGIN_FAILED', '不存在账号（与错误密码同一语义）')
  eq(disabled.code, 'AUTH_LOGIN_FAILED', '禁用账号（同一语义，不泄露状态）')
  // 会话 token 只存摘要
  const row = await db.get<{ token_digest: string }>('SELECT token_digest FROM business_session ORDER BY issued_at_ms DESC LIMIT 1')
  assert(String(row?.token_digest).length === 64 && !String(row?.token_digest).includes(ok.value?.token ?? 'x'), '库内必须只存 SHA-256 摘要')
  return `登录成功；三类失败均为 AUTH_LOGIN_FAILED（无存在性泄露）；库内仅 64 位摘要`
})

await scenario('P5', '会话校验/过期/撤销/禁用主体', async () => {
  const issued = await sessions.issue(db, { subject: 'acct:admin', at: T0 + 10, ttlMs: 60_000 })
  assert(issued.value, '签发会话')
  const token = issued.value.token
  const valid = await sessions.verify(db, { token, at: T0 + 11 })
  eq(valid.value?.subject, 'acct:admin', '有效会话可校验')
  const expired = await sessions.verify(db, { token, at: T0 + 10 + 60_000 })
  eq(expired.code, 'AUTH_SESSION_EXPIRED', '过期会话拒绝')
  const revoked = await sessions.revoke(db, { token, at: T0 + 12 })
  eq(revoked, true, '撤销成功')
  const afterRevoke = await sessions.verify(db, { token, at: T0 + 13 })
  eq(afterRevoke.code, 'AUTH_SESSION_REVOKED', '撤销后拒绝')
  return '有效/过期/撤销三条路径正确（禁用主体签发与旧会话失效在 P6 单独验证）'
})

await scenario('P6', '禁用主体：签发被拒、撤销后旧会话不可用', async () => {
  const issueDisabled = await sessions.issue(db, { subject: 'acct:disabled', at: T0 + 30 })
  eq(issueDisabled.code, 'AUTH_PRINCIPAL_DISABLED', '禁用主体不得签发会话')
  // 先恢复 → 签发 → 再禁用 → 校验应失败
  await db.run('UPDATE business_principal SET status = ?, disabled_at_ms = NULL WHERE subject = ?', ['ACTIVE', 'acct:disabled'])
  const issued = await sessions.issue(db, { subject: 'acct:disabled', at: T0 + 40 })
  assert(issued.value, '恢复后可签发')
  await db.run('UPDATE business_principal SET status = ?, disabled_at_ms = ? WHERE subject = ?', ['DISABLED', T0 + 41, 'acct:disabled'])
  const afterDisable = await sessions.verify(db, { token: issued.value.token, at: T0 + 42 })
  eq(afterDisable.code, 'AUTH_PRINCIPAL_DISABLED', '禁用后旧会话不可认证')
  return `禁用主体签发被拒；禁用后旧会话 → AUTH_PRINCIPAL_DISABLED`
})

await scenario('P7', '改密：旧密码校验 + 撤销全部会话 + 新密码生效', async () => {
  const before = await sessions.statsForSubject(db, 'acct:admin')
  const changed = await sessions.changePassword(db, {
    subject: 'acct:admin', currentPassword: GOOD_PASSWORD, newPassword: 'rotated-Str0ng-pass-2', at: T0 + 50,
  })
  eq(changed.ok, true, `改密（${String(changed.code)}）`)
  const after = await sessions.statsForSubject(db, 'acct:admin')
  eq(after.active, 0, '改密后该主体不得存在未撤销会话')
  assert(after.revoked >= before.revoked, '历史会话应保留但被撤销')
  const oldLogin = await sessions.login(db, { subject: 'acct:admin', password: GOOD_PASSWORD, at: T0 + 51, ip: '10.0.0.1' })
  eq(oldLogin.code, 'AUTH_LOGIN_FAILED', '旧密码必须失效')
  const newLogin = await sessions.login(db, { subject: 'acct:admin', password: 'rotated-Str0ng-pass-2', at: T0 + 52, ip: '10.0.0.2' })
  eq(newLogin.ok, true, '新密码可登录')
  const weak = await sessions.changePassword(db, { subject: 'acct:admin', currentPassword: 'rotated-Str0ng-pass-2', newPassword: 'short', at: T0 + 53 })
  eq(weak.code, 'AUTH_PASSWORD_POLICY', '新密码不满足策略必须拒绝')
  return `改密成功 → active 会话 0、旧密码失效、新密码可登录、弱密码被策略拒绝`
})

await scenario('P8', '登录限流（同 subject+ip 连续失败 5 次后拒绝）', async () => {
  await sessions.setPassword(db, { subject: 'acct:nogrant', password: 'ratelimit-Str0ng-pass', at: T0 + 60 })
  let last = ''
  for (let i = 0; i < 6; i += 1) {
    const attempt = await sessions.login(db, { subject: 'acct:nogrant', password: 'wrong-password', at: T0 + 61 + i, ip: '192.0.2.10' })
    last = String(attempt.code)
  }
  eq(last, 'AUTH_LOGIN_RATE_LIMITED', '超过阈值必须限流')
  const otherIp = await sessions.login(db, { subject: 'acct:nogrant', password: 'wrong-password', at: T0 + 62, ip: '192.0.2.11' })
  eq(otherIp.code, 'AUTH_LOGIN_FAILED', '不同来源不共享限流窗口')
  return `第 6 次尝试 → AUTH_LOGIN_RATE_LIMITED；换 IP 仍正常判定（窗口按 subject+ip）`
})

await scenario('P9', '重启恢复：重新打开数据库后既有会话仍可校验（DB 持久化）', async () => {
  const issued = await sessions.issue(db, { subject: 'acct:admin', at: T0 + 70, ttlMs: 3_600_000 })
  assert(issued.value, '签发')
  await db.close()
  const reopened = await openDatabase(dbPath, { migrate: false })
  const service = new SessionService({ identity: new IdentityRepository() })
  const verified = await service.verify(reopened, { token: issued.value.token, at: T0 + 71 })
  eq(verified.value?.subject, 'acct:admin', '重启后会话仍有效')
  await reopened.close()
  // 重新打开供后续断言使用（保持行数统计正确）
  const again = await openDatabase(dbPath, { migrate: false })
  const count = await again.get<{ c: number }>('SELECT COUNT(*) AS c FROM business_session')
  assert(Number(count?.c) > 0, '会话必须持久化在数据库')
  await again.close()
  return `关闭并重开数据库后会话仍可校验（tokens 仅摘要入库；重启不清会话）`
})

await scenario('P10', 'Bearer 认证回归：既有凭据仍可用；未知 Bearer 不被会话接受；凭据脱敏', async () => {
  const reopened = await openDatabase(dbPath, { migrate: false })
  const cred = await identity.createCredential(reopened, { credentialId: `cred-regress-${T0}`, subject: 'acct:admin', createdAt: T0 })
  assert(cred.issued, '签发 Bearer 凭据')
  const actor = await identity.authenticate(reopened, { token: cred.issued.token, at: T0 })
  eq(actor.actor?.subject, 'acct:admin', 'Bearer 认证仍有效（P010 语义不变）')
  const unknown = await identity.authenticate(reopened, { token: 'fp_unknown_bearer_token_xxxxxxxx', at: T0 })
  eq(unknown.actor, null, '未知 Bearer 必须拒绝（会话服务尚未接入，任何回退都不存在）')
  // 会话摘要不得进入审计 detail：检查 config_audit 中不存在 token/digest
  const audits = await reopened.all<{ detail: string }>('SELECT detail::text AS detail FROM config_audit').catch(async () =>
    reopened.all<{ detail: string }>('SELECT detail FROM config_audit'),
  )
  const joined = audits.map((row) => String(row.detail)).join('|')
  const leaked = /fp_sess_|token_digest|"hash"/.test(joined)
  eq(leaked, false, '审计不得包含会话 token/摘要/密码派生值')
  await reopened.close()
  return `Bearer 认证回归通过；未知 Bearer → 拒绝；审计无 token/摘要/密码材料`
})

const failed = rows.filter((r) => !r.ok)
console.log('='.repeat(80))
console.log(`P012 W2-2（内部会话服务）验证 ${rows.length - failed.length}/${rows.length} 通过`)
if (failed.length > 0) process.exit(1)
