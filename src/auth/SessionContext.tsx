/**
 * P012 / W2-2 · 统一会话状态（Session Context）
 *
 * 状态：`initializing` → `authenticated` | `anonymous` | `unavailable`（网络/服务端故障）| `disabled`（服务端未启用 Cookie 认证）
 * - 首次挂载用 `/api/v1/auth/session` 恢复（Cookie 自动携带，刷新不丢失）；
 * - 401 → `anonymous`（前端清理状态，引导登录）；403 不视为退出；
 * - 前端不缓存 Token/密码；角色与作用域**只**来自后端响应，不做推断。
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { apiRequest, onUnauthorized } from '../services/apiClient'
import { startDataProvider, stopDataProvider, isMockProvider } from '../app/store'
import { isLegacyModeExplicit } from './mode'

export interface SessionRole {
  role: string
  scopeKind: string
  scopeId: string | null
}

export interface SessionProfile {
  subject: string
  displayName?: string
  kind?: string
  roles: SessionRole[]
  expiresAt?: number | null
}

export type SessionStatus = 'initializing' | 'authenticated' | 'anonymous' | 'unavailable' | 'disabled'

interface SessionState {
  status: SessionStatus
  profile: SessionProfile | null
  errorMessage: string | null
  refresh: () => Promise<void>
  login: (subject: string, password: string) => Promise<{ ok: boolean; message?: string }>
  logout: () => Promise<void>
}

const SessionCtx = createContext<SessionState | null>(null)

const parseProfile = (data: unknown): SessionProfile | null => {
  if (!data || typeof data !== 'object') return null
  const raw = data as { subject?: unknown; displayName?: unknown; kind?: unknown; roles?: unknown; expiresAt?: unknown }
  if (typeof raw.subject !== 'string' || raw.subject.length === 0) return null
  const roles = Array.isArray(raw.roles)
    ? raw.roles
        .filter((r): r is Record<string, unknown> => Boolean(r) && typeof r === 'object')
        .map((r) => ({ role: String(r.role ?? ''), scopeKind: String(r.scopeKind ?? ''), scopeId: r.scopeId === null || r.scopeId === undefined ? null : String(r.scopeId) }))
        .filter((r) => r.role.length > 0)
    : []
  return {
    subject: raw.subject,
    ...(typeof raw.displayName === 'string' ? { displayName: raw.displayName } : {}),
    ...(typeof raw.kind === 'string' ? { kind: raw.kind } : {}),
    roles,
    expiresAt: typeof raw.expiresAt === 'number' ? raw.expiresAt : null,
  }
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<SessionStatus>('initializing')
  const [profile, setProfile] = useState<SessionProfile | null>(null)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    const res = await apiRequest<SessionProfile>('/api/v1/auth/session')
    if (res.ok) {
      const parsed = parseProfile(res.data)
      if (parsed) {
        setProfile(parsed)
        setStatus('authenticated')
        setErrorMessage(null)
        return
      }
      setProfile(null)
      setStatus('anonymous')
      return
    }
    setProfile(null)
    // 仅**明确**的 AUTH_COOKIE_DISABLED 才视为"服务端未启用 Cookie 认证"；普通 503 属于服务不可用
    if (res.status === 503 && (res.error?.businessCode === 'AUTH_COOKIE_DISABLED' || /AUTH_COOKIE_DISABLED/.test(res.error?.message ?? ''))) {
      setStatus('disabled')
      setErrorMessage(res.error?.message ?? null)
      return
    }
    if (res.error?.kind === 'network' || res.error?.kind === 'server') {
      setStatus('unavailable')
      setErrorMessage(res.error?.message ?? '会话状态不可用')
      return
    }
    setStatus('anonymous')
    setErrorMessage(res.status === 401 ? null : (res.error?.message ?? null))
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  // 业务 API 401 → 统一失效（避免各页面各自处理；403 不触发，保持登录态并展示权限不足）
  useEffect(() => {
    return onUnauthorized(() => {
      setStatus((prev) => (prev === 'authenticated' ? 'anonymous' : prev))
      setProfile((prev) => (prev === null ? prev : null))
      stopDataProvider()
    })
  }, [])

  // 受保护数据请求只在**已认证**时运行；未认证/退出/会话失效立即停止（Mock 演示模式不受影响）
  useEffect(() => {
    if (isMockProvider()) return
    // 已认证 → 启动；显式旧兼容模式（服务端未启用 Cookie 认证）→ 保持既有 Bearer/Mock 行为
    const legacyAllowed = (status === 'disabled' || status === 'unavailable') && isLegacyModeExplicit()
    if (status === 'authenticated' || legacyAllowed) startDataProvider()
    else stopDataProvider()
  }, [status])

  const login = useCallback(async (subject: string, password: string) => {
    const res = await apiRequest<SessionProfile>('/api/v1/auth/login', { method: 'POST', body: { subject, password } })
    if (res.ok) {
      const parsed = parseProfile(res.data)
      setProfile(parsed)
      setStatus('authenticated')
      setErrorMessage(null)
      return { ok: true }
    }
    if (res.error?.kind === 'network') {
      // apiClient 已区分"后端不可达"与"跨域被拦截"，这里不再追加泛化建议
      return { ok: false, message: res.error.message }
    }
    // 登录失败按状态码给出可行动文案（不回显服务端内部细节，也不区分"账号不存在/密码错误"以防枚举）
    const code = (res.error as { businessCode?: string } | null)?.businessCode ?? ''
    if (res.status === 401) return { ok: false, message: '账号或密码不正确，请重新输入。' }
    if (res.status === 403) return { ok: false, message: '该账号已被禁用或不允许登录，请联系管理员。' }
    if (res.status === 429) return { ok: false, message: '登录尝试过于频繁，请稍后再试。' }
    if (res.status === 503) return { ok: false, message: '平台会话未启用（服务端未开启 Cookie 认证），请联系管理员。' }
    const detail = res.error?.message && res.error.message !== '登录失败' ? res.error.message : ''
    return { ok: false, message: `登录失败（HTTP ${res.status}${code ? ` ${code}` : ''}）${detail ? `：${detail}` : ''}` }
  }, [])

  const logout = useCallback(async () => {
    await apiRequest('/api/v1/auth/logout', { method: 'POST', body: {} })
    setProfile(null)
    setStatus('anonymous')
    setErrorMessage(null)
    stopDataProvider()
  }, [])

  const value = useMemo<SessionState>(
    () => ({ status, profile, errorMessage, refresh, login, logout }),
    [status, profile, errorMessage, refresh, login, logout],
  )
  return <SessionCtx.Provider value={value}>{children}</SessionCtx.Provider>
}

export function useSession(): SessionState {
  const ctx = useContext(SessionCtx)
  if (!ctx) throw new Error('useSession 必须在 SessionProvider 内使用')
  return ctx
}
