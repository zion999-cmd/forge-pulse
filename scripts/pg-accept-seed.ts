/**
 * PG 验收用账号种子：标准只读账号（reader）。复用正式 IdentityRepository + SessionService。
 * 环境变量：DATABASE_URL（必须指向隔离验收库）、SEED_EQUIPMENT、SEED_PASSWORD
 */
import { openDatabase } from '../server/src/db/database'
import { IdentityRepository } from '../server/src/business/identity'
import { SessionService } from '../server/src/auth/session'

async function main(): Promise<void> {
  const url = process.env.DATABASE_URL ?? ''
  if (!url.startsWith('postgres')) {
    console.error('拒绝执行：DATABASE_URL 必须是 PostgreSQL（本脚本只用于 PG 验收）')
    process.exit(1)
  }
  const devices = (process.env.SEED_EQUIPMENT ?? 'press01,press02,press03,welder01').split(',').map((s) => s.trim()).filter(Boolean)
  const subject = process.env.SEED_SUBJECT ?? 'acct:viewer'
  const password = process.env.SEED_PASSWORD ?? 'Viewer-P012-Str0ng'
  const db = await openDatabase(url, { migrate: false })
  try {
    const identity = new IdentityRepository()
    const at = Date.now()
    if (!(await identity.findPrincipal(db, subject))) {
      await identity.createPrincipal(db, { subject, displayName: '只读验收账号', kind: 'USER', createdAt: at })
    }
    for (const deviceId of devices) {
      const grantId = `accept-reader-${subject}-${deviceId}`
      if (await db.get('SELECT grant_id FROM business_role_grant WHERE grant_id = ?', [grantId])) continue
      await identity.grantRole(db, { grantId, subject, role: 'reader', scopeKind: 'EQUIPMENT', scopeId: deviceId, grantedBy: 'accept:seed', grantedAt: at })
    }
    const sessions = new SessionService({ identity })
    const set = await sessions.setPassword(db, { subject, password, at })
    console.log(`[accept-seed] ${subject} password set=${set.ok} devices=${devices.length}`)
  } finally {
    await db.close()
  }
}

void main()
