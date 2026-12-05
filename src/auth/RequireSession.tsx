/**
 * P012 / W2-2 · 受保护路由守卫
 *
 * - `anonymous` → 跳转 `/login`（记录来源路径，登录后回到原目标）；
 * - `disabled`（服务端未启用 Cookie 认证）/ `unavailable`（网络或 5xx）→ **放行旧 Bearer/Mock 模式**，
 *   不把网络故障伪装成"未登录"；
 * - `initializing` → 显示占位，避免闪烁与未认证下的受保护请求。
 */
import type { ReactNode } from 'react'
import { Navigate, useLocation } from 'react-router-dom'
import { useSession } from './SessionContext'

export function RequireSession({ children }: { children: ReactNode }) {
  const session = useSession()
  const location = useLocation()

  if (session.status === 'initializing') {
    return (
      <div className="login-page" data-testid="session-initializing">
        <div className="login-card">
          <p>正在恢复会话…</p>
        </div>
      </div>
    )
  }
  if (session.status === 'anonymous') {
    return <Navigate to="/login" replace state={{ from: `${location.pathname}${location.search}` }} />
  }
  return <>{children}</>
}
