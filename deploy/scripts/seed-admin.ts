#!/usr/bin/env -S npx tsx
/**
 * 部署初始化：创建平台账号（一次性、幂等）
 *
 * 用法（容器内）：docker compose exec api npx tsx deploy/scripts/seed-admin.ts
 * 环境变量：DATABASE_URL、SEED_ADMIN_SUBJECT、SEED_ADMIN_PASSWORD、SEED_ADMIN_EQUIPMENT（逗号分隔）
 * 说明：复用 IdentityRepository / SessionService（P010 受控身份），不新建权限体系。
 */
import { openDatabase } from '../../server/src/db/database'
import { IdentityRepository } from '../../server/src/business/identity'
import { SessionService } from '../../server/src/auth/session'

// ADR-postgresql-only：账号只存在于 PostgreSQL；SQLite 支持已移除
const url = (process.env.DATABASE_URL ?? '').trim()
if (!/^postgres(ql)?:\/\//.test(url)) {
  console.error('拒绝执行：需要 PostgreSQL 连接串 DATABASE_URL（ForgePulse 不再支持 SQLite）')
  process.exit(78)
}
const isPostgres = true
const subject = process.env.SEED_ADMIN_SUBJECT ?? ''
const password = process.env.SEED_ADMIN_PASSWORD ?? ''
const equipmentIds = (process.env.SEED_ADMIN_EQUIPMENT ?? '').split(',').map((s) => s.trim()).filter(Boolean)
// 角色显式指定：默认仍是完整管理集合；创建只读账号时传 SEED_ROLES=reader（最小权限）
const roles = (process.env.SEED_ROLES ?? 'approver,confirmer,recorder,reader')
  .split(',')
  .map((entry) => entry.trim())
  .filter(Boolean) as Array<'reader' | 'recorder' | 'confirmer' | 'approver'>
if (roles.length === 0) {
  console.error('拒绝执行：SEED_ROLES 不能为空')
  process.exit(78)
}
if (subject.length === 0 || password.length < 12) {
  console.error('拒绝执行：SEED_ADMIN_SUBJECT 必填，SEED_ADMIN_PASSWORD 至少 12 位')
  process.exit(78)
}
if (equipmentIds.length === 0) {
  console.error('拒绝执行：SEED_ADMIN_EQUIPMENT 必须显式列出设备 ID（不自动授予全厂权限）')
  process.exit(78)
}
const db = await openDatabase(url, { migrate: true })
const identity = new IdentityRepository()
const sessions = new SessionService({ identity })
const at = Date.now()
if (!(await identity.findPrincipal(db, subject))) {
  await identity.createPrincipal(db, { subject, displayName: subject, kind: 'USER', createdAt: at })
}
for (const equipmentId of equipmentIds) {
  for (const role of roles) {
    const existing = await identity.listGrants(db, subject, at)
    if (existing.some((g) => g.role === role && g.scope_id === equipmentId)) continue
    const granted = await identity.grantRole(db, {
      grantId: `seed-${subject}-${role}-${equipmentId}`, subject, role,
      scopeKind: 'EQUIPMENT', scopeId: equipmentId, grantedBy: 'deploy:seed', grantedAt: at,
    })
    // 不能静默丢授权：未知角色/作用域时 grantRole 返回 ok=false，必须让初始化失败
    if (!granted.ok) {
      console.error(
        `授权失败：${subject} role=${role} scope=${equipmentId} → ` +
          granted.issues.map((i) => `${i.code}(${i.path}: ${i.message})`).join('; '),
      )
      await db.close()
      process.exit(1)
    }
  }
}
const setResult = await sessions.setPassword(db, { subject, password, at, revokeSessions: true })
if (!setResult.ok) {
  console.error(`设置密码失败：${String(setResult.code)}`)
  process.exit(1)
}
console.log(`[seed] 账号 ${subject} 已就绪；数据源 PostgreSQL；设备 ${equipmentIds.join(',')}；角色 ${roles.join('/')}`)
await db.close()
