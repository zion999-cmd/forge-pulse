/**
 * 前端授权判定（只读镜像 B3，用于"呈现"而非"放行"）
 *
 * 纪律：
 *  - 判定输入**只**来自服务端会话接口 `/api/v1/auth/session` 返回的角色与作用域（`useSession()`）；
 *    不在前端推断身份，也不因为"某角色叫 admin"而放行；
 *  - 角色 → 动作的映射与 `server/src/business/identity.ts` 的 `ACTION_ROLES` 保持一致（唯一来源在服务端）；
 *    服务端仍是最终裁决者，这里只决定**按钮显示/禁用**，任何越权调用都会被 B3 拒绝；
 *  - 会话未就绪或信息缺失 → **fail-closed**（一律不显示写操作），避免把未知状态当成有权限。
 */
import { useCallback, useMemo } from 'react'
import { useSession } from './SessionContext'

/** 与后端 `BusinessAction` 对齐的前端可用动作（仅用于展示判定） */
export type UiAction =
  | 'fact.read'
  | 'fact.submit'
  | 'fact.confirm'
  | 'cycle.confirm'
  | 'policy.publish'
  | 'metric.persist'
  | 'admin.user.read'
  | 'admin.user.manage'
  | 'admin.grant.manage'
  | 'admin.audit.read'

type Role = 'reader' | 'recorder' | 'confirmer' | 'approver' | 'admin' | 'auditor'

/** 镜像 server/src/business/identity.ts 的 ACTION_ROLES（顺序与内容保持一致） */
const ACTION_ROLES: Record<UiAction, readonly Role[]> = {
  'fact.read': ['reader', 'recorder', 'confirmer', 'approver'],
  'fact.submit': ['recorder'],
  'fact.confirm': ['confirmer', 'approver'],
  'cycle.confirm': ['confirmer'],
  // 配置草稿/审批/生效/回滚在服务端都按 policy.publish 授权
  'policy.publish': ['approver'],
  'metric.persist': ['confirmer', 'approver'],
  // P014：管理动作（仅呈现用；服务端仍独立裁决）
  'admin.user.read': ['admin', 'auditor'],
  'admin.user.manage': ['admin'],
  'admin.grant.manage': ['admin'],
  'admin.audit.read': ['admin', 'auditor'],
}

export interface RoleGrant {
  role: string
  scopeKind: string
  scopeId: string | null
}

/** 纯函数：给定角色集合，判断是否可在某设备上执行某动作（fail-closed） */
/** P014：管理动作只认受控管理作用域（PLANT/PLANT），设备级管理角色无效 */
const ADMIN_SCOPED_ACTIONS: ReadonlySet<UiAction> = new Set(['admin.user.read', 'admin.user.manage', 'admin.grant.manage', 'admin.audit.read'])

export function canAct(grants: readonly RoleGrant[], action: UiAction, equipmentId?: string): boolean {
  const allowedRoles = ACTION_ROLES[action]
  if (!allowedRoles || allowedRoles.length === 0) return false
  const requiresAdminScope = ADMIN_SCOPED_ACTIONS.has(action)
  for (const grant of grants) {
    if (!allowedRoles.includes(grant.role as Role)) continue
    if (requiresAdminScope) {
      if (grant.scopeKind === 'PLANT' && grant.scopeId === 'PLANT') return true
      continue
    }
    if (equipmentId === undefined) return true
    if (grant.scopeKind === 'PLANT') return true
    if (grant.scopeKind === 'EQUIPMENT' && grant.scopeId === equipmentId) return true
    // LINE 等其它作用域需要服务端展开设备归属，前端无法安全判定 → 不放行
  }
  return false
}

export interface Authz {
  /** 会话已就绪且拿到角色列表 */
  ready: boolean
  grants: readonly RoleGrant[]
  can: (action: UiAction, equipmentId?: string) => boolean
  /** 当前账号可见的设备 ID（仅 EQUIPMENT/PLANT 授权可确定；无法确定时为空数组，由调用方回退到服务端结果） */
  scopedEquipmentIds: readonly string[]
}

export function useAuthz(): Authz {
  const session = useSession()
  const grants = useMemo<RoleGrant[]>(
    () =>
      (session.profile?.roles ?? []).map((entry) => ({
        role: entry.role,
        scopeKind: entry.scopeKind,
        scopeId: entry.scopeId,
      })),
    [session.profile],
  )
  const ready = session.status === 'authenticated' && grants.length > 0
  const can = useCallback((action: UiAction, equipmentId?: string) => canAct(grants, action, equipmentId), [grants])
  const scopedEquipmentIds = useMemo(
    () => [...new Set(grants.map((grant) => (grant.scopeKind === 'EQUIPMENT' ? grant.scopeId : null)).filter((id): id is string => id !== null))],
    [grants],
  )
  return { ready, grants, can, scopedEquipmentIds }
}
