/**
 * 全局助手会话（前端内存态，登出即清空）
 *
 * 纪律：
 *  - 对话与页面上下文只保存在**当前登录会话**的内存里，不写 localStorage/sessionStorage；
 *    登出（session.status 变为非 authenticated）或切换主体时立即清空，避免跨账号复用；
 *  - 面板开关状态在同一会话内跨工作区保持；
 *  - 页面上下文（工作区/设备/路由）只是查询提示，**不参与授权**；服务端每次重新鉴权。
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useLocation } from 'react-router-dom'
import { useSession } from '../auth/SessionContext'
import { WORKSPACES } from '../app/workspaces'

export interface CopilotPageContext {
  path: string
  workspace: string | null
  equipmentId: string | null
}

export interface CopilotMessage {
  id: string
  role: 'user' | 'assistant'
  text: string
  /** assistant 消息的来源：gateway（经 Gateway 执行）/ help（内置帮助）/ error */
  source?: 'gateway' | 'help' | 'error'
  /** 结构化执行摘要（能力、设备、readiness、审计 id），用于核对 */
  executions?: { capabilityId: string; equipmentId: string | null; ok: boolean; readiness: string | null; code: string | null; auditId: string | null }[]
  at: number
}

interface CopilotSessionState {
  open: boolean
  setOpen: (open: boolean) => void
  toggle: () => void
  messages: readonly CopilotMessage[]
  push: (message: Omit<CopilotMessage, 'id' | 'at'>) => void
  busy: boolean
  setBusy: (busy: boolean) => void
  context: CopilotPageContext
}

const CopilotSessionContext = createContext<CopilotSessionState | null>(null)

export function currentPageContext(pathname: string): CopilotPageContext {
  const workspace = WORKSPACES.find((entry) => pathname === entry.match || pathname.startsWith(`${entry.match}/`)) ?? null
  const equipmentMatch = pathname.match(/^\/equipment\/([^/]+)/)
  return {
    path: pathname,
    workspace: workspace?.label ?? null,
    equipmentId: equipmentMatch ? decodeURIComponent(equipmentMatch[1]) : null,
  }
}

export function CopilotSessionProvider({ children }: { children: ReactNode }) {
  const session = useSession()
  const location = useLocation()
  const [open, setOpen] = useState(false)
  const [messages, setMessages] = useState<CopilotMessage[]>([])
  const [busy, setBusy] = useState(false)
  const counter = useRef(0)
  const identity = session.status === 'authenticated' ? (session.profile?.subject ?? 'authenticated') : null

  // 登出 / 切换主体：清空对话与上下文（不跨账号复用）
  useEffect(() => {
    if (identity === null) {
      setMessages([])
      setOpen(false)
      setBusy(false)
    }
  }, [identity])

  const push = useCallback((message: Omit<CopilotMessage, 'id' | 'at'>) => {
    counter.current += 1
    setMessages((previous) => [...previous, { ...message, id: `msg-${counter.current}`, at: Date.now() }].slice(-50))
  }, [])

  const context = useMemo(() => currentPageContext(location.pathname), [location.pathname])

  const value = useMemo<CopilotSessionState>(
    () => ({ open, setOpen, toggle: () => setOpen((previous) => !previous), messages, push, busy, setBusy, context }),
    [open, messages, push, busy, context],
  )
  return <CopilotSessionContext.Provider value={value}>{children}</CopilotSessionContext.Provider>
}

export function useCopilotSession(): CopilotSessionState {
  const value = useContext(CopilotSessionContext)
  if (value === null) throw new Error('useCopilotSession 必须在 CopilotSessionProvider 内使用')
  return value
}
