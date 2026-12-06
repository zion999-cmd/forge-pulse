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
import { isLegacyModeExplicit } from './mode'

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
  // 显式旧兼容模式下，认证服务不可用不阻塞（该模式本就不依赖 Cookie 会话）；
  // 正式模式（未声明 legacy）仍必须显示不可用并重试，绝不自动放行。
  if (session.status === 'unavailable' && !isLegacyModeExplicit()) {
    // 认证服务故障：如实报错并提供重试，**不**静默进入正式工作区
    return (
      <div className="login-page" data-testid="session-unavailable">
        <div className="login-card">
          <h1>认证服务不可用</h1>
          <p className="muted">{session.errorMessage ?? '无法连接认证服务'}</p>
          <button type="button" data-testid="session-retry" onClick={() => void session.refresh()}>
            重试
          </button>
        </div>
      </div>
    )
  }
  if (session.status === 'disabled' && !isLegacyModeExplicit()) {
    return (
      <div className="login-page" data-testid="session-disabled">
        <div className="login-card">
          <h1>平台会话未启用</h1>
          <p className="muted">
            服务端未启用 Cookie 认证（<span className="mono">FORGEPULSE_COOKIE_AUTH</span> 未设为 1）。
            正式工作区在会话启用前不可访问。
          </p>
          <ul className="muted" style={{ textAlign: 'left', fontSize: 12, lineHeight: 1.7 }}>
            <li>本地演示：<span className="mono">npm run demo</span>（前端以 <span className="mono">VITE_LEGACY_AUTH=1</span> 启动，无需登录）</li>
            <li>正式使用：服务端设置 <span className="mono">FORGEPULSE_COOKIE_AUTH=1</span> + <span className="mono">FORGEPULSE_ALLOWED_ORIGINS</span>，并初始化平台账号（<span className="mono">seed-admin</span>）</li>
            <li>仅前端联调（无账号）：启动 Vite 时带 <span className="mono">VITE_LEGACY_AUTH=1</span></li>
          </ul>
        </div>
      </div>
    )
  }
  return <>{children}</>
}
