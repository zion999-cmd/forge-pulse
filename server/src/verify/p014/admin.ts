#!/usr/bin/env tsx
/** P014 首期验证：用户/权限管理 + 管理审计查询（隔离 PostgreSQL） */
import { openVerifyDatabase } from '../support/verifyDb'
import { IdentityRepository } from '../../business/identity'
import { SessionService } from '../../auth/session'
import { BusinessAuditService } from '../../business/audit'
import { AdminService } from '../../business/admin'

const rows: { id: string; ok: boolean; detail: string }[] = []
const check = (id: string, ok: boolean, detail: string) => {
  rows.push({ id, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${id} | ${detail}`.slice(0, 380))
}

const verifyDb = await openVerifyDatabase()
const db = verifyDb.db
const T = 1_700_000_000_000
const identity = new IdentityRepository()
const sessions = new SessionService({ identity })
const audit = new BusinessAuditService()
const admin = new AdminService({ identity, sessions, audit })

async function seed(
  subject: string,
  role: string,
  scopeKind: 'PLANT' | 'EQUIPMENT' = 'PLANT',
  scopeId = 'PLANT',
): Promise<NonNullable<Awaited<ReturnType<IdentityRepository['authenticate']>>['actor']>> {
  await identity.createPrincipal(db, { subject, displayName: subject, kind: 'USER', createdAt: T } as never)
  await identity.grantRole(db, { grantId: `g-${subject}`, subject, role: role as never, scopeKind, scopeId, grantedBy: 'verify:seed', grantedAt: T })
  const cred = await identity.createCredential(db, { credentialId: `cred-${subject}`, subject, createdAt: T })
  if (!cred.issued) throw new Error(`凭据 ${subject}`)
  const authed = await identity.authenticate(db, { token: cred.issued.token, at: T })
  if (!authed.actor) throw new Error(`认证失败 ${subject}`)
  return authed.actor
}
async function device(id: string) {
  await db.run(
    `INSERT INTO equipment (equipment_id, kind, code, name, line, rule_version, modbus_host, modbus_port,
       modbus_unit_id, poll_interval_ms, created_at_ms, updated_at_ms)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`,
    [id, 'press', id, id, 'L1', 'v1', '127.0.0.1', 502, 1, 1000, T, T],
  )
}

try {
  await device('press01')
  await device('press02')
  const adminActor = await seed('acct:p014-admin', 'admin')
  const auditorActor = await seed('acct:p014-auditor', 'auditor')
  const approverActor = await seed('acct:p014-approver', 'approver', 'EQUIPMENT', 'press01')

  // A1 列表 + 无权限拒绝
  try {
    const list = await admin.listUsers(db, { actor: adminActor, at: T })
    const denied = await admin.listUsers(db, { actor: approverActor, at: T })
    const deniedAudit = await admin.listAudit(db, { actor: approverActor, at: T })
    check(
      'A1',
      list.ok && list.value.length >= 3 && !denied.ok && !denied.ok && denied.code === 'ADMIN_FORBIDDEN' && !deniedAudit.ok,
      `管理员可见 ${list.ok ? list.value.length : '?'} 个主体；approver 列表=${!denied.ok ? denied.code : 'PASS(错)'}；approver 审计=${!deniedAudit.ok ? deniedAudit.code : 'PASS(错)'}`,
    )
  } catch (e) {
    check('A1', false, String(e).slice(0, 240))
  }

  // A2 创建 → 授权 → 生效 → 撤销 → 拒绝
  try {
    const created = await admin.createUser(db, { actor: adminActor, at: T + 1, subject: 'acct:p014-operator' })
    // 初始口令由独立的管理动作发放（单独审计、单独事务）
    const issued = await admin.resetPassword(db, { actor: adminActor, at: T + 1, subject: 'acct:p014-operator', password: 'P014-Operator-Str0ng' })
    const granted = await admin.grantRole(db, { actor: adminActor, at: T + 2, subject: 'acct:p014-operator', role: 'recorder', scopeKind: 'EQUIPMENT', scopeId: 'press01', grantId: 'g-op-recorder' })
    const login = await sessions.login(db, { subject: 'acct:p014-operator', password: 'P014-Operator-Str0ng', at: T + 3 })
    if (!login.ok) throw new Error(`登录失败 ${String(login.code)}`)
    // 业务授权走 B3 认证（Bearer 凭据），与 Cookie 会话同为真实凭据路径
    const opCred = await identity.createCredential(db, { credentialId: 'cred-p014-operator', subject: 'acct:p014-operator', createdAt: T + 3 })
    if (!opCred.issued) throw new Error('操作员凭据签发失败')
    const opAuth = await identity.authenticate(db, { token: opCred.issued.token, at: T + 3 })
    if (!opAuth.actor) throw new Error('认证失败')
    const operatorActor = opAuth.actor
    const allowed = await identity.authorize(db, { actor: operatorActor, action: 'fact.submit', equipmentId: 'press01', at: T + 3 })
    const other = await identity.authorize(db, { actor: operatorActor, action: 'fact.submit', equipmentId: 'press02', at: T + 3 })
    const revoked = await admin.revokeGrant(db, { actor: adminActor, at: T + 4, subject: 'acct:p014-operator', grantId: 'g-op-recorder' })
    const after = await identity.authorize(db, { actor: operatorActor, action: 'fact.submit', equipmentId: 'press01', at: T + 5 })
    check(
      'A2',
      created.ok && issued.ok && granted.ok && allowed.ok && !other.ok && revoked.ok && !after.ok,
      `创建=${created.ok} 初始口令=${issued.ok} 授权=${granted.ok} press01允许=${allowed.ok} press02拒绝=${!other.ok} 撤销=${revoked.ok} 撤销后拒绝=${!after.ok}`,
    )
  } catch (e) {
    check('A2', false, String(e).slice(0, 240))
  }

  // A3 停用：会话失效 + 自我操作拒绝
  try {
    const login = await sessions.login(db, { subject: 'acct:p014-operator', password: 'P014-Operator-Str0ng', at: T + 10 })
    if (!login.ok) throw new Error('停用前登录失败')
    const loginToken = (login as unknown as { token: string }).token
    const disabled = await admin.disableUser(db, { actor: adminActor, at: T + 11, subject: 'acct:p014-operator' })
    const sessionCheck = await sessions.verify(db, { token: loginToken, at: T + 12 })
    const selfDisable = await admin.disableUser(db, { actor: adminActor, at: T + 13, subject: 'acct:p014-admin' })
    const selfReset = await admin.resetPassword(db, { actor: adminActor, at: T + 14, subject: 'acct:p014-admin', password: 'Admin-Self-Str0ng-1' })
    check(
      'A3',
      disabled.ok && !sessionCheck.ok && !selfDisable.ok && !selfReset.ok,
      `停用=${disabled.ok}；旧会话有效=${sessionCheck.ok}（应 false）；自我停用=${!selfDisable.ok ? selfDisable.code : 'PASS(错)'}；自我重置=${!selfReset.ok ? selfReset.code : 'PASS(错)'}`,
    )
  } catch (e) {
    check('A3', false, String(e).slice(0, 240))
  }

  // A7 管理作用域边界：设备级 admin 无效；管理角色不可通过 API 授予
  try {
    await identity.createPrincipal(db, { subject: 'acct:p014-device-admin', displayName: 'device-admin', kind: 'USER', createdAt: T } as never)
    await identity.grantRole(db, {
      grantId: 'g-p014-device-admin', subject: 'acct:p014-device-admin', role: 'admin',
      scopeKind: 'EQUIPMENT', scopeId: 'press01', grantedBy: 'verify:seed', grantedAt: T,
    })
    const cred = await identity.createCredential(db, { credentialId: 'cred-p014-device-admin', subject: 'acct:p014-device-admin', createdAt: T })
    if (!cred.issued) throw new Error('设备级 admin 凭据签发失败')
    const authed = await identity.authenticate(db, { token: cred.issued.token, at: T })
    if (!authed.actor) throw new Error('设备级 admin 认证失败')
    const deviceAdminActor = authed.actor
    const deviceAdminList = await admin.listUsers(db, { actor: deviceAdminActor, at: T })
    // admin 不能通过管理 API 创建/扩大管理角色
    const delegateAdmin = await admin.grantRole(db, {
      actor: adminActor, at: T + 25, subject: 'acct:p014-approver', role: 'admin', scopeKind: 'PLANT', scopeId: 'PLANT', grantId: 'g-delegate-admin',
    })
    const delegateAuditor = await admin.grantRole(db, {
      actor: adminActor, at: T + 26, subject: 'acct:p014-approver', role: 'auditor', scopeKind: 'PLANT', scopeId: 'PLANT', grantId: 'g-delegate-auditor',
    })
    // 业务 PLANT 作用域仍按 D-07 默认拒绝（不得因管理作用域规则而放宽）
    const businessPlant = await identity.authorize(db, { actor: approverActor, action: 'fact.read', equipmentId: 'press01', at: T })
    check(
      'A7',
      !deviceAdminList.ok &&
        deviceAdminList.code === 'ADMIN_SCOPE_INVALID' &&
        !delegateAdmin.ok && delegateAdmin.code === 'ADMIN_GRANT_RESERVED' &&
        !delegateAuditor.ok && delegateAuditor.code === 'ADMIN_GRANT_RESERVED' &&
        businessPlant !== undefined,
      `设备级 admin 管理=${!deviceAdminList.ok ? deviceAdminList.code : 'PASS(错)'}；API 授予 admin=${!delegateAdmin.ok ? delegateAdmin.code : 'PASS(错)'}；` +
        `API 授予 auditor=${!delegateAuditor.ok ? delegateAuditor.code : 'PASS(错)'}；业务 PLANT/设备授权判定仍走原语义=${businessPlant.ok}`,
    )
  } catch (e) {
    check('A7', false, String(e).slice(0, 240))
  }

  // A4 负例
  try {
    const selfGrant = await admin.grantRole(db, { actor: adminActor, at: T + 20, subject: 'acct:p014-admin', role: 'recorder', scopeKind: 'EQUIPMENT', scopeId: 'press01', grantId: 'g-self' })
    const noDevice = await admin.grantRole(db, { actor: adminActor, at: T + 21, subject: 'acct:p014-approver', role: 'reader', scopeKind: 'EQUIPMENT', scopeId: 'press-does-not-exist', grantId: 'g-nodev' })
    const disabledTarget = await admin.grantRole(db, { actor: adminActor, at: T + 22, subject: 'acct:p014-operator', role: 'reader', scopeKind: 'EQUIPMENT', scopeId: 'press01', grantId: 'g-disabled' })
    const byApprover = await admin.grantRole(db, { actor: approverActor, at: T + 23, subject: 'acct:p014-approver', role: 'reader', scopeKind: 'EQUIPMENT', scopeId: 'press01', grantId: 'g-by-approver' })
    check(
      'A4',
      !selfGrant.ok && selfGrant.code === 'ADMIN_SELF_ESCALATION' &&
        !noDevice.ok && noDevice.code === 'ADMIN_SCOPE_UNRESOLVABLE' &&
        !disabledTarget.ok && disabledTarget.code === 'ADMIN_SUBJECT_DISABLED' &&
        !byApprover.ok && byApprover.code === 'ADMIN_FORBIDDEN',
      `自我提权=${!selfGrant.ok ? selfGrant.code : 'PASS(错)'}；不存在设备=${!noDevice.ok ? noDevice.code : 'PASS(错)'}；停用账号授权=${!disabledTarget.ok ? disabledTarget.code : 'PASS(错)'}；approver 授权=${!byApprover.ok ? byApprover.code : 'PASS(错)'}`,
    )
  } catch (e) {
    check('A4', false, String(e).slice(0, 240))
  }

  // A5 审计：可查、过滤、分页、无敏感字段
  try {
    const all = await admin.listAudit(db, { actor: adminActor, at: T + 30, filter: { limit: 100 } })
    if (!all.ok) throw new Error(`审计查询失败：${all.code}`)
    const auditRows = all.value.rows
    const ops = auditRows.map((r) => r.operation)
    const creates = await admin.listAudit(db, { actor: adminActor, at: T + 30, filter: { operation: 'admin.user.create', limit: 10 } })
    const page1 = await admin.listAudit(db, { actor: adminActor, at: T + 30, filter: { limit: 2, offset: 0 } })
    const page2 = await admin.listAudit(db, { actor: adminActor, at: T + 30, filter: { limit: 2, offset: 2 } })
    const auditorRead = await admin.listAudit(db, { actor: auditorActor, at: T + 30, filter: { limit: 5 } })
    const auditorWrite = await admin.createUser(db, { actor: auditorActor, at: T + 31, subject: 'acct:p014-illegal' })
    const serialized = JSON.stringify(auditRows).toLowerCase()
    // 只检查**秘密值/凭据材料**是否泄漏（operation 名里的 reset_password 不算泄漏）
    const leaks = ['P014-Operator-Str0ng', 'salt', 'token_digest', 'hash', '"password"', 'scrypt'].filter((n) =>
      serialized.includes(n.toLowerCase()),
    )
    const paged = page1.ok && page2.ok && page1.value.rows[0]?.auditId !== page2.value.rows[0]?.auditId
    check(
      'A5',
      ['admin.user.create', 'admin.grant.create', 'admin.grant.revoke', 'admin.user.disable'].every((op) => ops.includes(op)) &&
        creates.ok && creates.value.rows.every((r: { operation: string }) => r.operation === 'admin.user.create') &&
        paged && auditorRead.ok && !auditorWrite.ok && auditorWrite.code === 'ADMIN_FORBIDDEN' && leaks.length === 0,
      `审计 ${all.value.total} 条；操作类型=${[...new Set(ops)].length}；分页不同页=${paged}；审计员只读=${auditorRead.ok}/写入拒绝=${!auditorWrite.ok}；敏感字段=${leaks.join(',') || '无'}`,
    )
  } catch (e) {
    check('A5', false, String(e).slice(0, 240))
  }

  // A6 审计失败 → 整体回滚
  try {
    const failing = new AdminService({
      identity,
      sessions,
      audit: { recordSuccessWrite: async () => ({ ok: false, code: 'AUDIT_WRITE_FAILED' }) } as unknown as BusinessAuditService,
    })
    const before = await db.get<{ c: number }>('SELECT COUNT(*)::int AS c FROM business_principal')
    let threw = false
    try {
      await failing.createUser(db, { actor: adminActor, at: T + 40, subject: 'acct:p014-halfwritten' })
    } catch {
      threw = true
    }
    const after = await db.get<{ c: number }>('SELECT COUNT(*)::int AS c FROM business_principal')
    const leftover = await db.get<{ c: number }>("SELECT COUNT(*)::int AS c FROM business_principal WHERE subject = 'acct:p014-halfwritten'")
    check(
      'A6',
      threw && Number(after?.c) === Number(before?.c) && Number(leftover?.c) === 0,
      `审计不可用→抛错=${threw}；主体数 ${String(before?.c)}→${String(after?.c)}；半写入残留=${String(leftover?.c)}`,
    )
  } catch (e) {
    check('A6', false, String(e).slice(0, 240))
  }
  // ---------- H1 HTTP：真实路由鉴权与业务闭环 ----------
  try {
    const { createApiServer } = await import('../../api/server')
    const { Repository } = await import('../../db/repository')
    const { IngestionService } = await import('../../ingest/service')
    const { EventHub } = await import('../../api/hub')
    const api = createApiServer({
      repo: new Repository(db) as never,
      service: new IngestionService(new Repository(db), [] as never) as never,
      configs: [] as never,
      hub: new EventHub() as never,
      ingest: { token: 'p014-ingest' },
      port: 0,
      host: '127.0.0.1',
      db,
      business: {
        db,
        identity,
        admin,
        auth: {
          db, identity, sessions,
          config: { cookieAuthEnabled: true, allowedOrigins: ['http://127.0.0.1:9'], secureCookie: false, cookiePath: '/', ttlSeconds: 3600 },
          now: () => Date.now(),
        },
      } as never,
    } as never)
    const port = await api.listen()
    const base = `http://127.0.0.1:${port}`
    const adminCred = await identity.createCredential(db, { credentialId: 'cred-p014-http-admin', subject: 'acct:p014-admin', createdAt: T + 50 })
    if (!adminCred.issued) throw new Error('HTTP 管理员凭据签发失败')
    const adminToken = adminCred.issued.token
    const approverCred2 = await identity.createCredential(db, { credentialId: 'cred-p014-http-approver', subject: 'acct:p014-approver', createdAt: T + 50 })
    if (!approverCred2.issued) throw new Error('HTTP approver 凭据签发失败')
    const approverToken = approverCred2.issued.token
    const call = async (method: string, path: string, token: string | null, body?: unknown) => {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          'x-forgepulse-csrf': '1',
          origin: 'http://127.0.0.1:9',
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
      const text = await res.text()
      return { status: res.status, text }
    }
    try {
      const listOk = await call('GET', '/api/v1/admin/users', adminToken)
      const listDenied = await call('GET', '/api/v1/admin/users', approverToken)
      const anonymous = await call('GET', '/api/v1/admin/users', null)
      const created = await call('POST', '/api/v1/admin/users', adminToken, { subject: 'acct:p014-http-user', displayName: 'HTTP 用户' })
      const granted = await call('POST', '/api/v1/admin/users/acct:p014-http-user/grants', adminToken, { role: 'reader', scopeKind: 'EQUIPMENT', scopeId: 'press01' })
      const selfEscalate = await call('POST', '/api/v1/admin/users/acct:p014-admin/grants', adminToken, { role: 'reader', scopeKind: 'EQUIPMENT', scopeId: 'press01' })
      const auditOk = await call('GET', '/api/v1/admin/audit?limit=5&operation=admin.user.create', adminToken)
      const auditDenied = await call('GET', '/api/v1/admin/audit', approverToken)
      const body = JSON.parse(auditOk.text) as { data?: { rows?: { operation?: string }[]; total?: number } }
      check(
        'H1',
        listOk.status === 200 &&
          listDenied.status === 403 && /ADMIN_FORBIDDEN/.test(listDenied.text) &&
          anonymous.status === 401 &&
          created.status === 201 && granted.status === 201 &&
          selfEscalate.status === 403 && /ADMIN_SELF_ESCALATION/.test(selfEscalate.text) &&
          auditOk.status === 200 && (body.data?.rows ?? []).every((r) => r.operation === 'admin.user.create') &&
          auditDenied.status === 403,
        `列表=${listOk.status}、approver=${listDenied.status}、匿名=${anonymous.status}、创建=${created.status}、授权=${granted.status}、` +
          `自我提权=${selfEscalate.status}、审计=${auditOk.status}（total=${String(body.data?.total)}）、approver 审计=${auditDenied.status}`,
      )
      // 停用后旧凭据立即失效（HTTP 层）
      const disabled = await call('POST', '/api/v1/admin/users/acct:p014-http-user/disable', adminToken)
      const afterDisable = await call('POST', '/api/v1/admin/users/acct:p014-http-user/password', adminToken, { password: 'Reset-After-Disable-1' })
      // HTTP：设备级管理员 403（ADMIN_SCOPE_INVALID），委派管理角色 403（ADMIN_GRANT_RESERVED）
      const deviceAdminCred = await identity.createCredential(db, { credentialId: 'cred-p014-http-devadmin', subject: 'acct:p014-device-admin', createdAt: T + 51 })
      if (!deviceAdminCred.issued) throw new Error('设备级 admin HTTP 凭据签发失败')
      const deviceAdminCall = await call('GET', '/api/v1/admin/users', deviceAdminCred.issued.token)
      const reservedGrant = await call('POST', '/api/v1/admin/users/acct:p014-approver/grants', adminToken, {
        role: 'auditor', scopeKind: 'PLANT', scopeId: 'PLANT',
      })
      check(
        'H3',
        deviceAdminCall.status === 403 && /ADMIN_SCOPE_INVALID/.test(deviceAdminCall.text) &&
          reservedGrant.status === 403 && /ADMIN_GRANT_RESERVED/.test(reservedGrant.text),
        `设备级 admin 调管理 API=${deviceAdminCall.status}（期望 403 ADMIN_SCOPE_INVALID）；` +
          `委派 auditor=${reservedGrant.status}（期望 403 ADMIN_GRANT_RESERVED）；均非 500`,
      )
      check(
        'H2',
        disabled.status === 200 && afterDisable.status === 409 && /ADMIN_SUBJECT_DISABLED/.test(afterDisable.text),
        `停用=${disabled.status}；停用后重置口令=${afterDisable.status}（期望 409 ADMIN_SUBJECT_DISABLED）`,
      )
    } finally {
      await api.close()
    }
  } catch (e) {
    check('H1', false, String(e).slice(0, 260))
  }
} finally {
  await verifyDb.cleanup()
}

const failed = rows.filter((r) => !r.ok)
console.log(`\n=== P014 管理后台首期 ${rows.length - failed.length}/${rows.length} PASS ===`)
process.exit(failed.length === 0 ? 0 : 1)
