/**
 * P012 收官 · Demo 自动会话（方案 B）
 *
 * 复用既有 `SessionService` / `IdentityRepository` / Cookie 通道，**不新增免认证业务网关**。
 *
 * 允许条件（必须全部满足，任一不满足 → 拒绝，且绝不退回免认证访问）：
 *  1) 显式声明演示环境：`FORGEPULSE_DEMO_AUTO_SESSION=1`
 *  2) 隔离演示库：`FORGEPULSE_DEMO_ISOLATED=1`
 *  3) 非生产：`NODE_ENV !== 'production'`
 *  4) 请求来自回环地址
 *  5) Cookie 认证已启用（否则无法签发会话）
 */
import type { IncomingMessage } from 'node:http'
import { existsSync } from 'node:fs'
import { isSqliteDatabaseFile, resolveDemoDbPath } from '../domain/demoIsolation'
import type { SqlDatabase } from '../db/database'
import { IdentityRepository } from '../business/identity'
import type { SessionService } from './session'

export const DEMO_SUBJECT = 'acct:demo-viewer'

export type DemoDenyCode =
  | 'DEMO_AUTO_SESSION_DISABLED'
  | 'DEMO_NOT_ISOLATED'
  | 'DEMO_PRODUCTION_REFUSED'
  | 'DEMO_NON_LOOPBACK'
  | 'DEMO_COOKIE_AUTH_REQUIRED'
  | 'DEMO_DB_NOT_ISOLATED'
  | 'DEMO_EXTERNAL_DB_CONFIGURED'
  | 'DEMO_LISTEN_NOT_LOOPBACK'

export interface DemoSessionDecision {
  allowed: boolean
  code?: DemoDenyCode
  message?: string
}

/** 实际运行态（不是用户可任意设置的布尔标志） */
export interface DemoRuntimeState {
  /** 实际使用的数据库目标（SQLite 路径或 PG URL） */
  dbTarget?: string
  /** 实际监听地址（HOST） */
  listenHost?: string
}

/**
 * 判定"数据库确实隔离"：必须是本地 SQLite 文件，且路径落在演示目录内（`demo` 目录段或文件名含 `demo`）。
 * PG URL / 外部连接串一律拒绝——演示环境不得连接正式库。
 */
/**
 * 判定"数据库确实隔离"：路径必须是 `<root>/.data/demo/` 内的规范化绝对路径（拒绝穿越/符号链接逃逸），
 * 且当文件已存在时必须是**真实 SQLite 文件**（按文件头判定，不看扩展名、不看文件名是否含 demo）。
 */
export function isIsolatedDemoDatabase(dbTarget: string | undefined, root: string = process.cwd()): boolean {
  if (!dbTarget) return false
  const value = dbTarget.trim()
  if (value.length === 0) return false
  if (/^(postgres|postgresql|mysql|mongodb):/i.test(value) || /^\/\//.test(value)) return false
  const resolved = resolveDemoDbPath(root, value)
  if (!resolved.ok || !resolved.path) return false
  // 文件不存在（首次启动尚未创建）时路径校验通过即可；存在则必须是真实 SQLite 文件
  if (!existsSync(resolved.path)) return true
  return isSqliteDatabaseFile(resolved.path)
}

export function demoSessionDecision(
  env: NodeJS.ProcessEnv = process.env,
  remoteAddress: string | undefined = undefined,
  cookieAuthEnabled = false,
  runtime: DemoRuntimeState = {},
): DemoSessionDecision {
  if (env.FORGEPULSE_DEMO_AUTO_SESSION !== '1') return { allowed: false, code: 'DEMO_AUTO_SESSION_DISABLED', message: '未启用演示自动会话' }
  if (env.FORGEPULSE_DEMO_ISOLATED !== '1') return { allowed: false, code: 'DEMO_NOT_ISOLATED', message: '非隔离演示库，拒绝自动会话' }
  if (env.NODE_ENV === 'production') return { allowed: false, code: 'DEMO_PRODUCTION_REFUSED', message: '生产环境拒绝演示自动会话' }
  if (!cookieAuthEnabled) return { allowed: false, code: 'DEMO_COOKIE_AUTH_REQUIRED', message: 'Cookie 认证未启用' }
  // 外部数据库配置存在（PG URL / DATABASE_URL）→ 无法证明隔离，拒绝
  if ((env.DATABASE_URL ?? '').trim().length > 0 || (env.FORGEPULSE_PG_URL ?? '').trim().length > 0) {
    return { allowed: false, code: 'DEMO_EXTERNAL_DB_CONFIGURED', message: '检测到外部数据库配置，拒绝演示自动会话' }
  }
  // 实际运行库必须被证明是隔离演示库（不只看布尔标志）
  if (!isIsolatedDemoDatabase(runtime.dbTarget)) {
    return { allowed: false, code: 'DEMO_DB_NOT_ISOLATED', message: `实际数据库不属于隔离演示库（${runtime.dbTarget ?? '未声明'}）` }
  }
  // 实际监听地址必须是回环（非 0.0.0.0 / LAN 地址）
  if (runtime.listenHost !== undefined && runtime.listenHost.length > 0 && !isLoopback(runtime.listenHost) && runtime.listenHost !== 'localhost') {
    return { allowed: false, code: 'DEMO_LISTEN_NOT_LOOPBACK', message: `监听地址非回环（${runtime.listenHost}），拒绝演示自动会话` }
  }
  if (remoteAddress !== undefined && !isLoopback(remoteAddress)) {
    return { allowed: false, code: 'DEMO_NON_LOOPBACK', message: '非回环地址，拒绝自动会话' }
  }
  return { allowed: true }
}

export function isLoopback(address: string): boolean {
  const value = address.trim().toLowerCase()
  return value === '::1' || value === '127.0.0.1' || value.startsWith('127.') || value === '::ffff:127.0.0.1' || value.startsWith('::ffff:127.')
}

/** 演示主体需要的只读权限（最小集：读取设备、事实、派生与评价） */
const DEMO_ROLES = ['reader'] as const

/**
 * 幂等确保演示主体存在并具备**只读**授权：
 *  - 主体已存在则跳过创建（不修改已有主体状态）；
 *  - 授权按 (subject, role, scope) 去重，仅授予 EQUIPMENT scope；
 *  - 不授予任何写角色（recorder/confirmer/approver 等），演示会话无法写入事实或配置。
 */
export async function ensureDemoPrincipal(
  db: SqlDatabase,
  options: { identity?: IdentityRepository; equipmentIds: readonly string[]; at: number },
): Promise<{ created: boolean; grants: number }> {
  const identity = options.identity ?? new IdentityRepository()
  const existing = await identity.findPrincipal(db, DEMO_SUBJECT)
  let created = false
  if (!existing) {
    const result = await identity.createPrincipal(db, { subject: DEMO_SUBJECT, displayName: '演示只读账号', kind: 'USER', createdAt: options.at })
    if (!result.ok) throw new Error(`演示主体创建失败：${result.issues.map((issue) => issue.code).join(',')}`)
    created = true
  }
  let grants = 0
  for (const role of DEMO_ROLES) {
    for (const equipmentId of options.equipmentIds) {
      const grantId = `demo-grant-${role}-${equipmentId}`
      const row = await db.get<{ grant_id: string }>('SELECT grant_id FROM business_role_grant WHERE grant_id = ?', [grantId])
      if (row) continue
      try {
        await identity.grantRole(db, {
          grantId,
          subject: DEMO_SUBJECT,
          role,
          scopeKind: 'EQUIPMENT',
          scopeId: equipmentId,
          grantedBy: 'demo:auto-session',
          grantedAt: options.at,
        })
        grants += 1
      } catch (error) {
        // 角色名不被识别时会抛错：明确上报，不静默降级为"无授权"
        throw new Error(`演示授权失败 role=${role} equipment=${equipmentId}：${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }
  return { created, grants }
}

export async function issueDemoSession(
  deps: { db: SqlDatabase; identity: IdentityRepository; sessions: SessionService; now: () => number },
  req: IncomingMessage,
  equipmentIds: readonly string[],
): Promise<{ ok: true; subject: string; token: string; expiresAt: number } | { ok: false; code: string; message: string }> {
  const at = deps.now()
  await ensureDemoPrincipal(deps.db, { identity: deps.identity, equipmentIds, at })
  const issued = await deps.sessions.issue(deps.db, {
    subject: DEMO_SUBJECT,
    at,
    ip: String(req.socket.remoteAddress ?? ''),
    userAgent: String(req.headers['user-agent'] ?? ''),
  })
  if (!issued.ok || !issued.value) return { ok: false, code: issued.code ?? 'AUTH_SESSION_ISSUE_FAILED', message: '演示会话签发失败' }
  return { ok: true, subject: issued.value.subject, token: issued.value.token, expiresAt: issued.value.expiresAt }
}
