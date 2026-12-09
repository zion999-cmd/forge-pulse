/**
 * 全局助手面板（正式 AppShell 内，所有已认证页面可见）
 *
 * 两条能力：
 *  A. 帮助：`GET /api/v1/business/copilot/help`（服务端内置产品说明，**不需要外部模型**）
 *  B. 业务查询：`POST /api/v1/business/copilot/ask`（服务端重新鉴权 → 计划校验 → Gateway 执行 → 审计）
 *
 * 模型未配置时：仍返回内置帮助，并明确标注"模型未配置"，不伪造分析结果。
 * 页面上下文只作为查询提示（工作区/设备/路由），不参与授权。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { useLocation } from 'react-router-dom'
import { apiRequest } from '../services/apiClient'
import { useCopilotSession, type CopilotPageContext } from './CopilotSession'
import { Badge } from '../components/ui'

interface HelpResponse {
  modelConfigured: boolean
  answer: string
  topics: { id: string; title: string; body: readonly string[]; actions: readonly { label: string; href: string }[] }[]
  allTopics: { id: string; title: string }[]
}

interface AskExecution {
  capabilityId: string
  equipmentId: string | null
  ok: boolean
  readiness: string | null
  code: string | null
  auditId: string | null
}

interface AskResponse {
  answer: string
  explanation: string
  executions: AskExecution[]
  discovered: { id: string; equipmentIds: readonly string[] }[]
}

const QUICK_QUESTIONS = ['本页能做什么？', '这个指标怎么算？', '常见错误怎么处理？', '我的权限能做什么？']

/** 页面上下文（查询提示，不参与授权）：工作区、设备、以及页面自身的设备/窗口选择 */
function buildPageContext(context: CopilotPageContext): Record<string, unknown> {
  return {
    workspace: context.workspace,
    equipmentId: context.equipmentId,
    path: context.path,
    ...(context.detail ? { detail: context.detail } : {}),
  }
}

/**
 * 助手面板内容（侧边抽屉与桌面平铺共用同一份会话状态，不建第二套 AI 会话）。
 * variant='drawer'：固定在右下/底部的浮层；variant='inline'：随布局平铺在右侧栏或页面内。
 */
export function CopilotPanel({ variant }: { variant: 'drawer' | 'inline' }) {
  const { open, setOpen, toggle, setPinned, isDesktop, messages, push, busy, setBusy, context, epoch, subject } = useCopilotSession()
  const [question, setQuestion] = useState('')
  const listRef = useRef<HTMLDivElement | null>(null)
  // 身份纪元同步：异步结果只有在纪元未变时才允许写入会话（A→B 切换后旧请求必须丢弃）
  const epochRef = useRef(epoch)
  const abortRef = useRef<AbortController | null>(null)
  useEffect(() => {
    epochRef.current = epoch
  }, [epoch])
  // 主体变化（含登出）：清空输入、取消在途请求，不复用上一个用户的输入内容
  useEffect(() => {
    setQuestion('')
    abortRef.current?.abort()
    abortRef.current = null
  }, [subject])

  useEffect(() => {
    if (open) listRef.current?.scrollTo({ top: listRef.current.scrollHeight })
  }, [messages, open])

  /**
   * 统一身份保护：任何异步结果（成功/失败/回落/错误）在**修改会话状态之前**都必须校验身份纪元。
   * 纪元不符（已登出或已切换到其它主体）→ 直接丢弃，不写消息、不改 busy、不动输入与面板。
   */
  const isCurrentEpoch = useCallback((expected: number) => expected === epochRef.current, [])

  const askHelp = useCallback(
    async (text: string, page: CopilotPageContext, expectedEpoch: number) => {
      const params = new URLSearchParams({ q: text, page: page.path })
      const res = await apiRequest<HelpResponse>(`/api/v1/business/copilot/help?${params.toString()}`, { signal: abortRef.current?.signal })
      if (!isCurrentEpoch(expectedEpoch)) return false
      if (res.ok && res.data) {
        push({ role: 'assistant', text: res.data.answer, source: 'help' })
        return true
      }
      if (!isCurrentEpoch(expectedEpoch)) return false
      push({ role: 'assistant', text: `帮助暂时不可用：${res.error?.message ?? `HTTP ${res.status}`}`, source: 'error' })
      return false
    },
    [isCurrentEpoch, push],
  )

  const submit = useCallback(
    async (text: string) => {
      const trimmed = text.trim()
      if (trimmed.length === 0 || busy) return
      const myEpoch = epochRef.current
      const controller = new AbortController()
      abortRef.current = controller
      push({ role: 'user', text: trimmed })
      setQuestion('')
      setBusy(true)
      try {
        const res = await apiRequest<AskResponse>('/api/v1/business/copilot/ask', {
          method: 'POST',
          body: { question: trimmed, pageContext: buildPageContext(context) },
          signal: controller.signal,
        })
        // 身份已切换（或请求被取消）：丢弃结果，绝不写入新会话
        if (!isCurrentEpoch(myEpoch)) return
        if (res.ok && res.data) {
          push({
            role: 'assistant',
            text: res.data.answer || res.data.explanation || '已执行查询，但没有可展示的结果。',
            source: 'gateway',
            executions: res.data.executions ?? [],
          })
          return
        }
        const code = (res.error as { businessCode?: string } | null)?.businessCode ?? ''
        // 只有**明确未配置模型**才回落内置帮助；其它错误必须如实区分，不能被帮助掩盖
        if (code === 'COPILOT_NOT_CONFIGURED') {
          await askHelp(trimmed, context, myEpoch)
          if (!isCurrentEpoch(myEpoch)) return
          push({ role: 'assistant', text: '（外部模型未配置：以上为内置帮助，不是业务分析结果。）', source: 'help' })
          return
        }
        // 下面每个分支都是"写会话状态"，同样必须先校验身份纪元
        if (!isCurrentEpoch(myEpoch)) return
        if (res.status === 401) {
          push({ role: 'assistant', text: '会话已失效（401）：请重新登录后使用助手。', source: 'error' })
          return
        }
        if (res.status === 403) {
          push({ role: 'assistant', text: `权限不足（403${code ? ` ${code}` : ''}）：当前账号在该能力或设备上没有授权。`, source: 'error' })
          return
        }
        if (res.status === 0) {
          push({ role: 'assistant', text: `无法连接服务（网络/服务不可达）：${res.error?.message ?? '请检查后端是否运行'}`, source: 'error' })
          return
        }
        if (res.status >= 500) {
          push({ role: 'assistant', text: `服务异常（HTTP ${res.status}${code ? ` ${code}` : ''}）：${res.error?.message ?? '请稍后重试'}`, source: 'error' })
          return
        }
        push({
          role: 'assistant',
          text: `请求被拒绝（HTTP ${res.status}${code ? ` ${code}` : ''}）：${res.error?.message ?? '未知原因'}`,
          source: 'error',
        })
      } catch (error) {
        // 取消失败/异常同样受身份保护：旧请求不得改动新会话
        if (!isCurrentEpoch(myEpoch)) return
        push({ role: 'assistant', text: `助手调用异常：${error instanceof Error ? error.message : String(error)}`, source: 'error' })
      } finally {
        // busy 属于**发起请求的那个身份**：纪元已变时不覆盖新会话的 busy
        if (isCurrentEpoch(myEpoch)) setBusy(false)
      }
    },
    [askHelp, busy, context, isCurrentEpoch, push, setBusy],
  )

  return (
    <>
      {/* 入口：仅浮层模式渲染（平铺模式由 AppShell 的右侧栏承载） */}
      {variant === 'drawer' ? <button
        type="button"
        data-testid="copilot-dock-trigger"
        aria-expanded={open}
        onClick={toggle}
        className="fixed bottom-5 right-5 z-40 inline-flex items-center gap-2 rounded-full border border-accent/50 bg-accent/20 px-4 py-2.5 text-[12.5px] font-medium text-accent-soft shadow-panel backdrop-blur transition hover:border-accent hover:bg-accent/30"
      >
        <span className="grid h-5 w-5 place-items-center rounded-full bg-accent/30 text-[11px]">AI</span>
        助手
      </button> : null}

      {open || variant === 'inline' ? (
        <section
          data-testid={variant === 'drawer' ? 'copilot-dock-panel' : 'copilot-inline-panel'}
          aria-label="全局助手"
          className={
            variant === 'drawer'
              ? 'fixed inset-x-0 bottom-0 z-40 flex h-[70vh] flex-col border-t border-edge bg-base-900/95 backdrop-blur-xl sm:inset-y-0 sm:left-auto sm:h-auto sm:w-[380px] sm:border-l sm:border-t-0'
              : 'flex h-full min-h-0 flex-col border-t border-edge bg-base-900/80 lg:border-l lg:border-t-0'
          }
        >
          <header className="flex items-center justify-between gap-2 border-b border-edge px-3 py-2">
            <div className="min-w-0">
              <div className="text-[13px] font-semibold text-slate-100">ForgePulse 助手</div>
              <div className="truncate text-[10.5px] text-muted" data-testid="copilot-dock-context">
                {context.workspace ?? '当前页面'}
                {context.equipmentId ? ` · 设备 ${context.equipmentId}` : ''}
                {context.detail?.equipmentId && context.detail.equipmentId !== context.equipmentId
                  ? ` · 已选设备 ${context.detail.equipmentId}`
                  : ''}
                {context.detail?.window
                  ? ` · 窗口 ${new Date(context.detail.window.fromMs).toLocaleTimeString('zh-CN', { hour12: false })}–${new Date(context.detail.window.toMs).toLocaleTimeString('zh-CN', { hour12: false })}`
                  : ''}
              </div>
            </div>
            <div className="flex items-center gap-1.5">
              {isDesktop ? (
                <button
                  type="button"
                  className="rounded-md px-2 py-1 text-[11px] text-slate-300 hover:bg-white/5"
                  data-testid="copilot-dock-fullview"
                  onClick={() => {
                    // 桌面端：切换为"业务 + 助手左右平铺"，不再使用覆盖式浮层 / 独立路由
                    setOpen(false)
                    setPinned(true)
                  }}
                >
                  完整视图（平铺）
                </button>
              ) : (
                <a
                  href="#/copilot"
                  className="rounded-md px-2 py-1 text-[11px] text-slate-300 hover:bg-white/5"
                  data-testid="copilot-dock-fullview"
                  onClick={() => setOpen(false)}
                >
                  完整视图
                </a>
              )}
              <button
                type="button"
                onClick={() => {
                  setOpen(false)
                  setPinned(false)
                }}
                className="rounded-md px-2 py-1 text-[11px] text-slate-300 hover:bg-white/5"
                data-testid="copilot-dock-close"
              >
                收起
              </button>
            </div>
          </header>

          <div ref={listRef} className="flex-1 space-y-2 overflow-y-auto px-3 py-3" data-testid="copilot-dock-messages">
            {messages.length === 0 ? (
              <div className="rounded-md border border-edge bg-base-950/60 px-2.5 py-2 text-[11.5px] text-muted">
                可以问我：当前页面能做什么、字段与指标口径、操作步骤、常见错误与权限说明；也可以直接查询你有权限访问的设备状态、周期与 OEE（只读）。
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {QUICK_QUESTIONS.map((item) => (
                    <button
                      key={item}
                      type="button"
                      className="rounded-md border border-edge px-2 py-0.5 text-[10.5px] text-slate-300 hover:bg-white/5"
                      onClick={() => void submit(item)}
                    >
                      {item}
                    </button>
                  ))}
                </div>
              </div>
            ) : null}
            {messages.map((message) => (
              <div
                key={message.id}
                data-testid={`copilot-dock-msg-${message.role}`}
                className={
                  message.role === 'user'
                    ? 'ml-6 rounded-lg border border-accent/30 bg-accent/10 px-2.5 py-1.5 text-[11.5px] text-slate-100'
                    : 'mr-2 rounded-lg border border-edge bg-base-950/70 px-2.5 py-1.5 text-[11.5px] text-slate-200'
                }
              >
                <div className="whitespace-pre-wrap">{message.text}</div>
                {message.executions && message.executions.length > 0 ? (
                  <div className="mt-1.5 space-y-1 border-t border-edge/60 pt-1.5" data-testid="copilot-dock-executions">
                    {message.executions.map((execution, index) => (
                      <div key={`${execution.capabilityId}-${index}`} className="flex flex-wrap items-center gap-1.5 text-[10.5px] text-muted">
                        <span className="mono text-slate-300">{execution.capabilityId}</span>
                        {execution.equipmentId ? <span>设备 {execution.equipmentId}</span> : null}
                        <Badge tone={execution.ok ? 'ok' : 'danger'}>{execution.ok ? execution.readiness ?? '已执行' : execution.code ?? '失败'}</Badge>
                        {execution.auditId ? <span className="mono">audit {execution.auditId.slice(0, 10)}</span> : null}
                      </div>
                    ))}
                  </div>
                ) : null}
                {message.source === 'help' ? <div className="mt-1 text-[10px] text-muted">来源：内置帮助</div> : null}
                {message.source === 'gateway' ? <div className="mt-1 text-[10px] text-muted">来源：系统查询（已校验权限并记录审计）</div> : null}
              </div>
            ))}
            {busy ? <div className="text-[11px] text-muted">处理中…</div> : null}
          </div>

          <form
            className="flex items-center gap-2 border-t border-edge px-3 py-2"
            onSubmit={(event) => {
              event.preventDefault()
              void submit(question)
            }}
          >
            <input
              data-testid="copilot-dock-input"
              className="h-9 w-full rounded-lg border border-edge bg-base-900 px-2.5 text-[12px] text-slate-200 outline-none focus:border-accent/70"
              placeholder="问点什么…（只读查询与帮助）"
              value={question}
              onChange={(event) => setQuestion(event.target.value)}
            />
            <button type="submit" data-testid="copilot-dock-send" disabled={busy} className="btn h-9 shrink-0 disabled:opacity-40">
              发送
            </button>
          </form>
        </section>
      ) : null}
    </>
  )
}

/** 浮层入口（含底部抽屉）；桌面端"完整视图"已改为左右平铺，由 AppShell 承载 */
export function CopilotDock() {
  const { open, toggle, pinned, isDesktop } = useCopilotSession()
  const location = useLocation()
  // /copilot 旧路由：页面自身平铺，不再叠加浮层
  if (location.pathname === '/copilot') return null
  // 桌面平铺模式：右侧栏已由 AppShell 渲染，隐藏浮层入口与抽屉
  if (pinned && isDesktop) return null
  return (
    <>
      <button
        type="button"
        data-testid="copilot-dock-trigger"
        aria-expanded={open}
        onClick={toggle}
        className="fixed bottom-5 right-5 z-40 inline-flex items-center gap-2 rounded-full border border-accent/50 bg-accent/20 px-4 py-2.5 text-[12.5px] font-medium text-accent-soft shadow-panel backdrop-blur transition hover:border-accent hover:bg-accent/30"
      >
        <span className="grid h-5 w-5 place-items-center rounded-full bg-accent/30 text-[11px]">AI</span>
        助手
      </button>
      {open ? <CopilotPanel variant="drawer" /> : null}
    </>
  )
}
