/**
 * P012 / W2-2 · 统一会话状态（Session Context）
 *
 * 状态：`initializing` → `authenticated` | `anonymous` | `unavailable`（网络/服务端故障）| `disabled`（服务端未启用 Cookie 认证）
 * - 首次挂载用 `/api/v1/auth/session` 恢复（Cookie 自动携带，刷新不丢失）；
 * - 401 → `anonymous`（前端清理状态，引导登录）；403 不视为退出；
 * - 前端不缓存 Token/密码；角色与作用域**只**来自后端响应，不做推断。
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { apiRequest } from '../services/apiClient'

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
    if (res.error?.kind === 'network' || res.error?.kind === 'server') {
      setStatus('unavailable')
      setErrorMessage(res.error?.message ?? '会话状态不可用')
      return
    }
    if (res.status === 503) {
      // 服务端未启用 Cookie 认证（默认关闭）：保留旧 Bearer/演示模式可用性，不引导登录
      setStatus('disabled')
      setErrorMessage(res.error?.message ?? null)
      return
    }
    setStatus('anonymous')
    setErrorMessage(res.status === 401 ? null : (res.error?.message ?? null))
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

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
      return { ok: false, message: `无法连接平台：${res.error.message}` }
    }
    return { ok: false, message: res.error?.message ?? '登录失败' }
  }, [])

  const logout = useCallback(async () => {
    await apiRequest('/api/v1/auth/logout', { method: 'POST', body: {} })
    setProfile(null)
    setStatus('anonymous')
    setErrorMessage(null)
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
