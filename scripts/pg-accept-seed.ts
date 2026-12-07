/**
 * PG 验收用账号种子：标准只读账号（reader）。复用正式 IdentityRepository + SessionService。
 * 环境变量：DATABASE_URL（必须指向隔离验收库）、SEED_EQUIPMENT、SEED_PASSWORD
 */
import { openDatabase } from '../server/src/db/database'
import { IdentityRepository } from '../server/src/business/identity'
import { SessionService } from '../server/src/auth/session'

async function main(): Promise<void> {
  const url = process.env.DATABASE_URL ?? ''
  const databaseName = (() => {
    try { return new URL(url).pathname.replace(/^\//, '') } catch { return '' }
  })()
  // 隔离校验：必须是验收专用库名（不能仅凭"是 PostgreSQL"就执行）
  // 允许的库：验收库（accept/chain）与**独立验证库**（copilotverify，由 verify-copilot-chain 自建自删）
  if (!url.startsWith('postgres') || !/^forgepulse_p012_(accept|chain|copilotverify)(_\d+)?$/.test(databaseName) && !/^forgepulse_p012_copilotverify_[a-z0-9]+$/.test(databaseName)) {
    console.error(`拒绝执行：仅允许验收/独立验证库 forgepulse_p012_accept* / chain* / copilotverify*（当前 ${databaseName || '(空)'}）`)
    process.exit(1)
  }
  // 凭据必须显式注入，不使用固定默认密码
  const password = process.env.SEED_PASSWORD ?? ''
  if (password.length < 12) {
    console.error('拒绝执行：必须显式提供 SEED_PASSWORD（≥12 位）')
    process.exit(1)
  }
  const devices = (process.env.SEED_EQUIPMENT ?? 'press01,press02,press03,welder01').split(',').map((s) => s.trim()).filter(Boolean)
  const subject = process.env.SEED_SUBJECT ?? 'acct:viewer'
  const role = (process.env.SEED_ROLE ?? 'reader') as 'reader' | 'recorder' | 'confirmer' | 'approver'
  const db = await openDatabase(url, { migrate: false })
  try {
    const identity = new IdentityRepository()
    const at = Date.now()
    if (!(await identity.findPrincipal(db, subject))) {
      await identity.createPrincipal(db, { subject, displayName: '只读验收账号', kind: 'USER', createdAt: at })
    }
    for (const deviceId of devices) {
      const grantId = `accept-${role}-${subject}-${deviceId}`
      if (await db.get('SELECT grant_id FROM business_role_grant WHERE grant_id = ?', [grantId])) continue
      await identity.grantRole(db, { grantId, subject, role, scopeKind: 'EQUIPMENT', scopeId: deviceId, grantedBy: 'accept:seed', grantedAt: at })
    }
    const sessions = new SessionService({ identity })
    const set = await sessions.setPassword(db, { subject, password, at })
    console.log(`[accept-seed] ${subject} password set=${set.ok} devices=${devices.length}`)
  } finally {
    await db.close()
  }
}

void main()
