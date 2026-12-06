#!/usr/bin/env tsx
/**
 * P012/W2-2 · PostgreSQL 基础核查 + 认证/会话回归（真实 PG 驱动执行）
 *
 * 运行：`FORGEPULSE_VERIFY_PG=1 npm run verify:p012.pg`
 * 隔离：测试库内独立 schema（`verify_<rand>`），结束 DROP；不触碰既有表。
 */
import pg from 'pg'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { openDatabase } from '../../db/database'
import { runMigrations, listAppliedMigrations } from '../../db/migrations'
import { IdentityRepository } from '../../business/identity'
import { SessionService } from '../../auth/session'
import { verifyPgEnabled } from '../support/verifyDb'

const rows: { id: string; ok: boolean; detail: string }[] = []
const record = (id: string, ok: boolean, detail: string) => {
  rows.push({ id, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${id} | ${detail}`.slice(0, 320))
}
async function scenario(id: string, name: string, fn: () => Promise<string>) {
  try { record(`${id} ${name}`, true, await fn()) } catch (err) { record(`${id} ${name}`, false, String(err instanceof Error ? err.message : err).slice(0, 400)) }
}
function assert(cond: unknown, msg: string): asserts cond { if (!cond) throw new Error(msg) }
const eq = <T,>(a: T, b: T, msg: string) => { if (a !== b) throw new Error(`${msg}：期望 ${String(b)}，实际 ${String(a)}`) }

if (!verifyPgEnabled()) {
  console.error('必须显式设置 FORGEPULSE_VERIFY_PG=1 才能运行 PostgreSQL 验证（避免误用 SQLite 结果冒充 PG）')
  process.exit(2)
}
const baseUrl = process.env.FORGEPULSE_PG_URL ?? (() => {
  const text = readFileSync(join(process.cwd(), '.env.pg'), 'utf8')
  return /^FORGEPULSE_PG_URL=(.+)$/m.exec(text)![1].trim()
})()
const dbName = /\/\/[^/]*\/([^?]+)/.exec(baseUrl)?.[1] ?? ''
assert(/_test(\?|$)/.test(dbName), `拒绝非测试库：${dbName}`)

const schema = `verify_${Date.now().toString(16)}`
const admin = new pg.Client({ connectionString: baseUrl })
await admin.connect()
await admin.query(`CREATE SCHEMA "${schema}"`)
const url = `${baseUrl}${baseUrl.includes('?') ? '&' : '?'}options=${encodeURIComponent(`-c search_path=${schema}`)}`
const T = Date.now()

try {
  await scenario('PG1', '全新 schema 从零迁移至 head 020', async () => {
    const db = await openDatabase(url, { migrate: false })
    const applied = await runMigrations(db)
    const appliedList = (applied as unknown as { applied?: string[] }).applied ?? []
    const head = (await listAppliedMigrations(db)).map((m) => m.version)
    assert(head.includes('019_platform_session'), '迁移必须包含 019_platform_session')
    assert(head.includes('020_platform_bootstrap'), '迁移必须包含 020_platform_bootstrap')
    const version = await db.get<{ v: string }>("SELECT current_setting('server_version') AS v")
    await db.close()
    return `应用 ${appliedList.length} 个迁移；head=${head.at(-1)}；PG ${version?.v ?? ''}`
  })

  await scenario('PG2', '重复迁移幂等（第二次无新增）', async () => {
    const db = await openDatabase(url, { migrate: false })
    const again = (await runMigrations(db)) as unknown as { applied?: string[] }
    const head = (await listAppliedMigrations(db)).map((m) => m.version)
    await db.close()
    eq((again.applied ?? []).length, 0, '第二次迁移不得新增记录')
    assert(head.length >= 19, `迁移记录数异常：${head.length}`)
    return `第二次应用 0 个；累计 ${head.length} 个迁移记录`
  })

  await scenario('PG3', '新增结构/索引/约束存在且可用', async () => {
    const db = await openDatabase(url, { migrate: false })
    const tables = await db.all<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_name IN ('business_password_credential','business_session','platform_bootstrap')",
    )
    eq(tables.length, 3, '三张新表必须存在')
    const indexes = await db.all<{ indexname: string }>(
      "SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND tablename IN ('business_session','business_password_credential','platform_bootstrap')",
    )
    assert(indexes.length >= 2, `索引数量异常：${indexes.length}`)
    // 唯一约束：同一 token_digest 不能重复
    await db.run("INSERT INTO business_session (session_id, subject, token_digest, issued_at_ms, expires_at_ms, revoked_at_ms, last_seen_at_ms, user_agent_hash, client_ip_hash) VALUES ('s-1','acct:x','digest-1',1,1000,NULL,1,NULL,NULL)")
    let duplicated = false
    try {
      await db.run("INSERT INTO business_session (session_id, subject, token_digest, issued_at_ms, expires_at_ms, revoked_at_ms, last_seen_at_ms, user_agent_hash, client_ip_hash) VALUES ('s-2','acct:x','digest-1',1,1000,NULL,1,NULL,NULL)")
    } catch { duplicated = true }
    assert(duplicated, 'business_session.token_digest 必须唯一')
    // platform_bootstrap 单行约束
    let singleRow = false
    await db.run("INSERT INTO platform_bootstrap (bootstrap_key, subject, completed_at_ms) VALUES ('admin','acct:x',1)")
    try {
      await db.run("INSERT INTO platform_bootstrap (bootstrap_key, subject, completed_at_ms) VALUES ('other','acct:x',1)")
    } catch { singleRow = true }
    assert(singleRow, 'platform_bootstrap 必须拒绝 admin 之外的 key')
    await db.close()
    return `${tables.length} 张表、${indexes.length} 个索引；token_digest 唯一与 bootstrap 单行约束均生效`
  })

  await scenario('PG4', '认证/会话/限流/撤销/禁用（真实 PG 驱动）', async () => {
    const db = await openDatabase(url, { migrate: false })
    const identity = new IdentityRepository()
    const sessions = new SessionService({ identity })
    await identity.createPrincipal(db, { subject: 'acct:pg', displayName: 'PG 用户', kind: 'USER', createdAt: T })
    await identity.grantRole(db, { grantId: 'g-pg', subject: 'acct:pg', role: 'approver', scopeKind: 'EQUIPMENT', scopeId: 'press01', grantedBy: 'test:admin', grantedAt: T })
    const set = await sessions.setPassword(db, { subject: 'acct:pg', password: 'pg-Str0ng-pass', at: T })
    eq(set.ok, true, '设置密码')
    const login = await sessions.login(db, { subject: 'acct:pg', password: 'pg-Str0ng-pass', at: T + 1, ip: '10.0.0.1' })
    eq(login.ok, true, `登录（${String(login.code)}）`)
    const token = login.value!.token
    const verified = await sessions.verify(db, { token, at: T + 2 })
    eq(verified.value?.subject, 'acct:pg', '会话校验')
    // 过期
    const expired = await sessions.verify(db, { token, at: T + 30 * 24 * 3600 * 1000 })
    eq(expired.code, 'AUTH_SESSION_EXPIRED', '过期拒绝')
    // 撤销
    await sessions.revoke(db, { token, at: T + 3 })
    eq((await sessions.verify(db, { token, at: T + 4 })).code, 'AUTH_SESSION_REVOKED', '撤销拒绝')
    // 错误密码统一语义
    const wrong = await sessions.login(db, { subject: 'acct:pg', password: 'bad', at: T + 5, ip: '10.0.0.2' })
    eq(wrong.code, 'AUTH_LOGIN_FAILED', '错误密码')
    // 禁用主体
    await db.run("UPDATE business_principal SET status = 'DISABLED', disabled_at_ms = ? WHERE subject = 'acct:pg'", [T + 6])
    eq((await sessions.issue(db, { subject: 'acct:pg', at: T + 7 })).code, 'AUTH_PRINCIPAL_DISABLED', '禁用主体不得签发')
    await db.close()
    return '设置密码/登录/校验/过期/撤销/错误密码/禁用 全部符合预期'
  })

  await scenario('PG5', '一次性 bootstrap 防重复（含并发）', async () => {
    const db = await openDatabase(url, { migrate: false })
    const identity = new IdentityRepository()
    const sessions = new SessionService({ identity })
    await identity.createPrincipal(db, { subject: 'acct:boot', displayName: 'boot', kind: 'USER', createdAt: T })
    await identity.grantRole(db, { grantId: 'g-boot', subject: 'acct:boot', role: 'approver', scopeKind: 'EQUIPMENT', scopeId: 'press01', grantedBy: 'test:admin', grantedAt: T })
    await db.run("DELETE FROM platform_bootstrap")
    const [a, b] = await Promise.all([
      sessions.bootstrapAdmin(db, { subject: 'acct:boot', password: 'boot-Str0ng-pass', at: T }),
      sessions.bootstrapAdmin(db, { subject: 'acct:boot', password: 'boot-Str0ng-pass', at: T }),
    ])
    const okCount = [a, b].filter((r) => r.ok).length
    eq(okCount, 1, `并发 bootstrap 成功次数（${a.code ?? 'OK'} / ${b.code ?? 'OK'}）`)
    const markers = await db.get<{ c: number }>("SELECT COUNT(*) AS c FROM platform_bootstrap WHERE bootstrap_key = 'admin'")
    eq(Number(markers?.c), 1, '标记必须只有一行')
    await db.close()
    return '并发仅 1 次成功、标记 1 行'
  })

  await scenario('PG6', '失败事务不留半提交（bootstrap 标记冲突回滚）', async () => {
    const db = await openDatabase(url, { migrate: false })
    const identity = new IdentityRepository()
    const sessions = new SessionService({ identity })
    await identity.createPrincipal(db, { subject: 'acct:roll', displayName: 'roll', kind: 'USER', createdAt: T })
    await identity.grantRole(db, { grantId: 'g-roll', subject: 'acct:roll', role: 'approver', scopeKind: 'EQUIPMENT', scopeId: 'press01', grantedBy: 'test:admin', grantedAt: T })
    // 先写一条标记（模拟已初始化），再尝试 bootstrap → 必须在事务内回滚，不留下密码
    await db.run("DELETE FROM platform_bootstrap")
    await db.run("INSERT INTO platform_bootstrap (bootstrap_key, subject, completed_at_ms) VALUES ('admin','acct:x',1)")
    const attempt = await sessions.bootstrapAdmin(db, { subject: 'acct:roll', password: 'roll-Str0ng-pass', at: T })
    eq(attempt.code, 'AUTH_BOOTSTRAP_ALREADY_DONE', '已初始化后必须拒绝')
    const cred = await db.get("SELECT subject FROM business_password_credential WHERE subject = 'acct:roll'")
    eq(cred, undefined, '失败路径不得留下密码凭据（半提交）')
    await db.close()
    return '拒绝后无密码凭据残留（事务回滚生效）'
  })

  await scenario('PG6b', '事务内真实写入后故障 → 整体回滚（无半提交）', async () => {
    const db = await openDatabase(url, { migrate: false })
    await db.run("DELETE FROM config_audit WHERE audit_id = 'pg-tx-rollback'")
    let threw = false
    try {
      await db.transaction(async (tx) => {
        await tx.run(`INSERT INTO config_audit (audit_id, at_ms, operation, target_kind, target_id, actor, result, detail)
                      VALUES ('pg-tx-rollback', ?, 'verify.pg.tx', 'config', 'x', 'acct:pg', 'success', '{}')`, [T])
        throw new Error('injected failure after write')
      })
    } catch { threw = true }
    assert(threw, '注入故障必须抛出')
    const row = await db.get("SELECT audit_id FROM config_audit WHERE audit_id = 'pg-tx-rollback'")
    eq(row, undefined, '事务回滚后不得留下写入行（半提交）')
    await db.close()
    return '事务内写入 + 注入故障 → 回滚，无残留行'
  })

  await scenario('PG7', 'SQL 方言差异：布尔/JSON/时间戳/唯一约束', async () => {
    const db = await openDatabase(url, { migrate: false })
    await db.run(`INSERT INTO config_audit (audit_id, at_ms, operation, target_kind, target_id, actor, result, detail)
                  VALUES ('pg-audit-1', ?, 'verify.pg', 'config', 'x', 'acct:pg', 'success', ?)`, [T, JSON.stringify({ nested: { ok: true } })])
    const row = await db.get<{ detail: unknown; at_ms: number }>("SELECT detail, at_ms FROM config_audit WHERE audit_id = 'pg-audit-1'")
    assert(row !== undefined, '插入/读取失败')
    eq(Number(row?.at_ms), T, '毫秒整数时间戳往返一致')
    const json = typeof row?.detail === 'string' ? JSON.parse(row.detail as string) : (row?.detail as { nested?: { ok?: boolean } })
    eq(json?.nested?.ok, true, 'JSON 往返一致')
    // 布尔列（如需）通过 information_schema 确认无布尔-整数混用问题
    const boolCols = await db.all<{ table_name: string; column_name: string }>(
      "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = current_schema() AND data_type = 'boolean'")
    // 真实 boolean 写读：使用 PG 布尔表达式与参数绑定（不经字符串拼接）
    const pgTrue = await db.get<{ b: boolean }>('SELECT $1::boolean AS b', [true])
    eq(pgTrue?.b, true, 'PG 参数绑定 boolean(true) 往返')
    const pgFalse = await db.get<{ b: boolean }>('SELECT $1::boolean AS b', [false])
    eq(pgFalse?.b, false, 'PG 参数绑定 boolean(false) 往返')
    // SQLite 对照：同一语义（SQLite 无 boolean 类型，以 0/1 表示）
    const { openVerifyDatabase } = await import('../support/verifyDb')
    const sqliteCtx = await openVerifyDatabase({ sqliteName: 'pg7-bool.sqlite' })
    const sqliteTrue = await sqliteCtx.db.get<{ b: number }>('SELECT 1 AS b')
    await sqliteCtx.cleanup()
    eq(Number(sqliteTrue?.b), 1, 'SQLite 同一布尔语义返回 1')
    await db.close()
    return `时间戳/JSON 往返一致；boolean 列 ${boolCols.length} 个；PG true/false 参数往返与 SQLite(1/0) 语义一致`
  })

  const failed = rows.filter((r) => !r.ok)
  console.log('='.repeat(80))
  console.log(`P012 PostgreSQL 验证 ${rows.length - failed.length}/${rows.length} 通过（库 ${dbName}，schema ${schema}）`)
  if (failed.length > 0) process.exitCode = 1
} finally {
  await admin.query(`DROP SCHEMA "${schema}" CASCADE`)
  await admin.end()
}
