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
import { ADMIN_WORKSPACE, WORKSPACES } from '../app/workspaces'

export interface CopilotPageContext {
  path: string
  workspace: string | null
  /** 路由解析出的设备（/equipment/:id） */
  equipmentId: string | null
  /** 页面自身的当前选择（设备/时间窗口等），由页面通过 setPageDetail 上报；仅作查询提示 */
  detail?: { equipmentId?: string | null; window?: { fromMs: number; toMs: number } | null; note?: string } | null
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
  /** 桌面端"左右平铺"：业务区收缩、助手常驻右侧 */
  pinned: boolean
  setPinned: (next: boolean) => void
  /** 是否桌面宽度（>=1024px）；移动端即使 pinned 也继续用底部抽屉 */
  isDesktop: boolean
  /** 身份纪元：主体变化时递增；异步响应若纪元不符必须丢弃（防止旧请求写入新会话） */
  epoch: number
  /** 当前已认证主体（未认证为 null） */
  subject: string | null
  open: boolean
  setOpen: (open: boolean) => void
  toggle: () => void
  messages: readonly CopilotMessage[]
  push: (message: Omit<CopilotMessage, 'id' | 'at'>) => void
  busy: boolean
  setBusy: (busy: boolean) => void
  context: CopilotPageContext
  /** 页面上报当前选择（设备/窗口）；路由变化时自动清空，避免跨页残留 */
  setPageDetail: (detail: CopilotPageContext['detail']) => void
}

const CopilotSessionContext = createContext<CopilotSessionState | null>(null)

export function currentPageContext(pathname: string): CopilotPageContext {
  // P014：/admin 也有页面上下文（只用于帮助解释；授权仍由服务端裁决）
  const workspace =
    WORKSPACES.find((entry) => pathname === entry.match || pathname.startsWith(`${entry.match}/`)) ??
    (pathname === ADMIN_WORKSPACE.match || pathname.startsWith(`${ADMIN_WORKSPACE.match}/`) ? ADMIN_WORKSPACE : null)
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
  const [pinned, setPinned] = useState(false)
  const [isDesktop, setIsDesktop] = useState(() => (typeof window === 'undefined' ? false : window.matchMedia('(min-width: 1024px)').matches))
  useEffect(() => {
    if (typeof window === 'undefined') return
    const query = window.matchMedia('(min-width: 1024px)')
    const onChange = () => setIsDesktop(query.matches)
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  }, [])
  const [messages, setMessages] = useState<CopilotMessage[]>([])
  const [busy, setBusy] = useState(false)
  const [epoch, setEpoch] = useState(0)
  const counter = useRef(0)
  const identity = session.status === 'authenticated' ? (session.profile?.subject ?? 'authenticated') : null

  // 登出或**直接切换主体（A→B）**：清空对话与上下文、递增纪元（丢弃在途请求结果）
  useEffect(() => {
    setMessages([])
    setBusy(false)
    setEpoch((previous) => previous + 1)
    if (identity === null) {
      setOpen(false)
      setPinned(false)
    }
  }, [identity])

  const push = useCallback((message: Omit<CopilotMessage, 'id' | 'at'>) => {
    counter.current += 1
    setMessages((previous) => [...previous, { ...message, id: `msg-${counter.current}`, at: Date.now() }].slice(-50))
  }, [])

  const [detail, setDetail] = useState<CopilotPageContext['detail']>(null)
  // 路由变化即清空页面明细，避免把上一页的设备/窗口带过去
  useEffect(() => {
    setDetail(null)
  }, [location.pathname])
  const context = useMemo(() => ({ ...currentPageContext(location.pathname), detail }), [location.pathname, detail])

  const value = useMemo<CopilotSessionState>(
    () => ({
      epoch,
      subject: identity,
      open,
      setOpen,
      pinned,
      setPinned,
      isDesktop,
      toggle: () => setOpen((previous) => !previous),
      messages,
      push,
      busy,
      setBusy,
      context,
      setPageDetail: setDetail,
    }),
    [epoch, identity, open, pinned, isDesktop, messages, push, busy, context],
  )
  return <CopilotSessionContext.Provider value={value}>{children}</CopilotSessionContext.Provider>
}

export function useCopilotSession(): CopilotSessionState {
  const value = useContext(CopilotSessionContext)
  if (value === null) throw new Error('useCopilotSession 必须在 CopilotSessionProvider 内使用')
  return value
}
