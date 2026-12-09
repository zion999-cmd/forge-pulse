#!/usr/bin/env tsx
/**
 * P014 浏览器验收夹具：在**目标库**里建立 admin/auditor/approver 三个真实账号
 * （口令由 SessionService 写入；管理角色只在这里通过受控初始化建立）。
 */
import { openDatabase } from '../../db/database'
import { IdentityRepository } from '../../business/identity'
import { SessionService } from '../../auth/session'

const url = process.env.DATABASE_URL ?? ''
if (!url) throw new Error('需要 DATABASE_URL')
const db = await openDatabase(url)
const identity = new IdentityRepository()
const sessions = new SessionService({ identity })
const at = Date.now()

const accounts: { subject: string; role: string; scopeKind: 'PLANT' | 'EQUIPMENT'; scopeId: string; password: string }[] = [
  { subject: 'acct:p014-admin', role: 'admin', scopeKind: 'PLANT', scopeId: 'PLANT', password: process.env.P014_ADMIN_PASSWORD ?? 'P014-Admin-Str0ng' },
  { subject: 'acct:p014-auditor', role: 'auditor', scopeKind: 'PLANT', scopeId: 'PLANT', password: process.env.P014_AUDITOR_PASSWORD ?? 'P014-Auditor-Str0ng' },
  { subject: 'acct:p014-approver', role: 'approver', scopeKind: 'EQUIPMENT', scopeId: 'press01', password: process.env.P014_APPROVER_PASSWORD ?? 'P014-Approver-Str0ng' },
]
for (const account of accounts) {
  if (!(await identity.findPrincipal(db, account.subject))) {
    await identity.createPrincipal(db, { subject: account.subject, displayName: account.subject, kind: 'USER', createdAt: at })
  }
  await identity.grantRole(db, {
    grantId: `seed-${account.subject}-${account.role}`,
    subject: account.subject,
    role: account.role as never,
    scopeKind: account.scopeKind,
    scopeId: account.scopeId,
    grantedBy: 'verify:seed',
    grantedAt: at,
  })
  await sessions.setPassword(db, { subject: account.subject, password: account.password, at, revokeSessions: true })
}
console.log(`[p014-seed] 已建立 ${accounts.length} 个账号`)
await db.close()
