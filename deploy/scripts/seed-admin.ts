#!/usr/bin/env -S npx tsx
/**
 * 部署初始化：创建平台账号（一次性、幂等）
 *
 * 用法（容器内）：docker compose exec api npx tsx deploy/scripts/seed-admin.ts
 * 环境变量：
 *   DATABASE_URL        必填（PostgreSQL）
 *   SEED_ADMIN_SUBJECT  必填（主体）
 *   SEED_ADMIN_EQUIPMENT 业务角色需要的设备 ID（逗号分隔）；**系统管理角色不需要**
 *   SEED_ROLES          业务角色（默认 approver,confirmer,recorder,reader）
 *   SEED_SYSTEM_ADMIN   1 = 额外授予 admin@PLANT/PLANT（系统管理角色，仅此作用域合法）
 *   SEED_ADMIN_PASSWORD 可选；**省略则不改动已有密码**（补授权时不重置凭据、不撤销会话）
 *
 * 说明：复用 IdentityRepository / SessionService（P010 受控身份），不新建权限体系。
 * 系统管理角色只能通过本脚本建立（管理 API 一律 ADMIN_GRANT_RESERVED）。
 */
import { openDatabase, type SqlDatabase } from '../../server/src/db/database'
import { IdentityRepository } from '../../server/src/business/identity'
import { SessionService } from '../../server/src/auth/session'

// ADR-postgresql-only：账号只存在于 PostgreSQL；SQLite 支持已移除
const url = (process.env.DATABASE_URL ?? '').trim()
if (!/^postgres(ql)?:\/\//.test(url)) {
  console.error('拒绝执行：需要 PostgreSQL 连接串 DATABASE_URL（ForgePulse 不再支持 SQLite）')
  process.exit(78)
}
const subject = process.env.SEED_ADMIN_SUBJECT ?? ''
const password = process.env.SEED_ADMIN_PASSWORD ?? ''
const equipmentIds = (process.env.SEED_ADMIN_EQUIPMENT ?? '').split(',').map((s) => s.trim()).filter(Boolean)
// 角色显式指定：默认仍是完整管理集合；创建只读账号时传 SEED_ROLES=reader（最小权限）
const roles = (process.env.SEED_ROLES ?? 'approver,confirmer,recorder,reader')
  .split(',')
  .map((entry) => entry.trim())
  .filter(Boolean) as Array<'reader' | 'recorder' | 'confirmer' | 'approver'>
/** 系统管理角色：admin / auditor —— 只允许 PLANT/PLANT，且只能由本脚本建立 */
const SYSTEM_ADMIN_SCOPE = { kind: 'PLANT' as const, scopeId: 'PLANT' }
const systemAdmin = process.env.SEED_SYSTEM_ADMIN === '1'
const systemAdminRole = (process.env.SEED_SYSTEM_ADMIN_ROLE ?? 'admin').trim()
const KEYSTONE_AUDIT_TARGET = 'deploy:seed'

if (roles.length === 0 && !systemAdmin) {
  console.error('拒绝执行：SEED_ROLES 不能为空（或设置 SEED_SYSTEM_ADMIN=1 仅建系统管理员）')
  process.exit(78)
}
if (subject.length === 0) {
  console.error('拒绝执行：SEED_ADMIN_SUBJECT 必填（不隐式创建默认管理员）')
  process.exit(78)
}
if (password.length > 0 && password.length < 12) {
  console.error('拒绝执行：SEED_ADMIN_PASSWORD 至少 12 位（省略则该账号密码保持不变）')
  process.exit(78)
}
if (roles.length > 0 && equipmentIds.length === 0) {
  console.error('拒绝执行：授予业务角色时 SEED_ADMIN_EQUIPMENT 必须显式列出设备 ID（不自动授予全厂权限）')
  process.exit(78)
}
if (systemAdmin && !['admin', 'auditor'].includes(systemAdminRole)) {
  console.error('拒绝执行：SEED_SYSTEM_ADMIN_ROLE 只能是 admin 或 auditor')
  process.exit(78)
}
if (systemAdmin && equipmentIds.length > 0 && process.env.SEED_SYSTEM_ADMIN_SCOPE !== undefined) {
  console.error('拒绝执行：系统管理角色固定为 PLANT/PLANT，不接受其它作用域')
  process.exit(78)
}
if (password.length === 0 && roles.length === 0 && !systemAdmin) {
  console.error('拒绝执行：没有任何可执行动作（无密码、无业务角色、无系统管理角色）')
  process.exit(78)
}
const db = await openDatabase(url, { migrate: true })
const identity = new IdentityRepository()
const sessions = new SessionService({ identity })
const at = Date.now()

/**
 * 部署审计（可追溯）：写 config_audit；**不含**任何口令材料。
 *
 * 必须使用**初始化事务提供的 tx** 执行（不能走外层连接池）：否则审计在事务外提交，
 * 一旦后续步骤失败就会留下"有审计、无账号"的不一致状态。
 */
async function recordSeedAudit(tx: SqlDatabase, operation: string, detail: Record<string, unknown>): Promise<void> {
  await tx.run(
    `INSERT INTO config_audit (audit_id, at_ms, operation, target_kind, target_id, actor, result, detail, request_id, trace_id)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
    [
      `seed-${operation}-${subject}-${at}-${Math.random().toString(36).slice(2, 8)}`,
      at,
      operation,
      'business_principal',
      subject,
      KEYSTONE_AUDIT_TARGET,
      'success',
      JSON.stringify(detail),
      null,
      null,
    ],
  )
}

try {
  // 整个初始化在一个事务里：任何一步失败都不会留下"半个管理员"
  await db.transaction(async (tx) => {
    const principal = await identity.findPrincipal(tx, subject)
    if (!principal) {
      const created = await identity.createPrincipal(tx, { subject, displayName: subject, kind: 'USER', createdAt: at })
      if (!created.ok) throw new Error(`创建主体失败：${created.issues.map((i) => i.code).join(',')}`)
    } else if (String((principal as { status?: string }).status ?? 'ACTIVE') !== 'ACTIVE') {
      throw new Error(`主体 ${subject} 已停用，拒绝在停用账号上初始化权限`)
    }

    const existingGrants = await identity.listGrants(tx, subject, at)
    const granted: string[] = []
    const skipped: string[] = []
    const grantOne = async (role: string, scopeKind: 'EQUIPMENT' | 'PLANT', scopeId: string): Promise<void> => {
      const already = existingGrants.some((g) => g.role === role && g.scope_id === scopeId && g.scope_kind === scopeKind)
      if (already) {
        skipped.push(`${role}@${scopeKind}:${scopeId}`)
        return
      }
      const result = await identity.grantRole(tx, {
        grantId: `seed-${subject}-${role}-${scopeId}`,
        subject,
        role: role as never,
        scopeKind,
        scopeId,
        grantedBy: KEYSTONE_AUDIT_TARGET,
        grantedAt: at,
      })
      if (!result.ok) {
        throw new Error(`授权失败 ${role}@${scopeKind}:${scopeId} → ${result.issues.map((i) => `${i.code}(${i.message})`).join('; ')}`)
      }
      granted.push(`${role}@${scopeKind}:${scopeId}`)
    }

    for (const equipmentId of equipmentIds) {
      for (const role of roles) await grantOne(role, 'EQUIPMENT', equipmentId)
    }
    if (systemAdmin) await grantOne(systemAdminRole, SYSTEM_ADMIN_SCOPE.kind, SYSTEM_ADMIN_SCOPE.scopeId)

    let passwordChanged = false
    if (password.length > 0) {
      const setResult = await sessions.setPassword(tx, { subject, password, at, revokeSessions: true, inTransaction: true })
      if (!setResult.ok) throw new Error(`设置密码失败：${String(setResult.code)}`)
      passwordChanged = true
    }

    await recordSeedAudit(tx, 'admin.bootstrap', {
      granted,
      skipped,
      passwordChanged,
      systemAdmin: systemAdmin ? `${systemAdminRole}@${SYSTEM_ADMIN_SCOPE.kind}:${SYSTEM_ADMIN_SCOPE.scopeId}` : null,
      equipmentIds,
      roles,
    })
    const credentialRow = await tx.get<{ c: number }>(
      'SELECT COUNT(*)::int AS c FROM business_password_credential WHERE subject = ?',
      [subject],
    )
    const canLogin = Number(credentialRow?.c ?? 0) > 0
    console.log(
      `[seed] 账号 ${subject} 已就绪；数据源 PostgreSQL；` +
        `业务角色 ${roles.length > 0 ? roles.join('/') + ' @ ' + equipmentIds.join(',') : '(未授予)'}；` +
        `系统管理 ${systemAdmin ? `${systemAdminRole}@PLANT/PLANT` : '(未授予)'}；` +
        `新增授权 ${granted.length}、已存在 ${skipped.length}；口令${passwordChanged ? '已更新' : '未改动'}；` +
        (canLogin ? '可登录' : '⚠ 该账号尚无密码凭据，**尚不可登录**（需再次以 SEED_ADMIN_PASSWORD 运行）'),
    )
  })
} catch (error) {
  console.error(`[seed] 初始化失败（已回滚，无半初始化状态）：${error instanceof Error ? error.message : String(error)}`)
  await db.close()
  process.exit(1)
}
await db.close()
