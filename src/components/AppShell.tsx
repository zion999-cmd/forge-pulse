import { NavLink, Outlet, useLocation } from 'react-router-dom'
import type { ReactNode } from 'react'
import { useLiveState, useProviderKind, useSnapshot } from '../app/store'
import { Icon } from './Icon'
import { Badge, Dot } from './ui'
import { PageErrorBoundary } from './ErrorBoundary'
import { useNow } from '../hooks/useNow'
import { formatTime } from '../services/format'
import { ADMIN_WORKSPACE, WORKSPACES, isWorkspaceActive } from '../app/workspaces'
import { useAuthz } from '../auth/useAuthz'

import { useSession } from '../auth/SessionContext'
import { CopilotDock, CopilotPanel } from '../copilot/CopilotDock'
import { CopilotSessionProvider, useCopilotSession } from '../copilot/CopilotSession'
import { useNavigate } from 'react-router-dom'

/**
 * 一级导航 = 七工作区（`src/app/workspaces.ts` 为唯一来源）；设备详情、采集诊断等工作区内的对象视图
 * 由工作区内部路由提供，不再保留旧 Dashboard 页面。
 */
const NAV_ICONS: Record<string, string> = {
  overview: 'grid',
  equipment: 'press',
  analysis: 'history',
  production: 'play',
  governance: 'settings',
  integrations: 'link',
  copilot: 'bolt',
}

/**
 * 桌面端"业务 + 助手左右平铺"布局（P0xx 后续 UI 调整）：
 *  - 业务区自适应收缩、独立滚动；
 *  - 助手固定宽度右栏、独立滚动，不覆盖业务控件；
 *  - 移动端不使用分栏（继续底部抽屉）。
 */
function SplitLayout({ children }: { children: ReactNode }) {
  const { pinned, isDesktop } = useCopilotSession()
  const sideBySide = pinned && isDesktop
  return (
    <div className="flex min-h-0 flex-1">
      {children}
      {sideBySide ? (
        <aside
          data-testid="copilot-side-panel"
          aria-label="全局助手（右侧平铺）"
          className="hidden w-[420px] shrink-0 overflow-y-auto border-l border-edge bg-base-900/60 lg:block"
        >
          <CopilotPanel variant="inline" />
        </aside>
      ) : null}
    </div>
  )
}

export function AppShell() {
  const snapshot = useSnapshot()
  const liveState = useLiveState()
  const providerKind = useProviderKind()
  const location = useLocation()
  const now = useNow(1000)
  const session = useSession()
  const navigate = useNavigate()
  // 身份、角色与作用域一律来自后端 `/api/v1/auth/session`，前端不推断、不伪造
  const scopes = [...new Set((session.profile?.roles ?? []).map((r) => r.scopeId ?? r.scopeKind))]
  const roles = [...new Set((session.profile?.roles ?? []).map((r) => r.role))]

  // "在线"必须是**当前**通信正常：采集停止后持久化状态里的 online 属历史值（stale），不计入在线
  const online = snapshot.equipment.filter((e) => e.state.commStatus === 'online' && e.state.stale !== true).length
  const total = snapshot.equipment.length
  const anomalies = snapshot.equipment.reduce((a, e) => a + e.stats.anomalies, 0)
  const events = snapshot.equipment.reduce((a, e) => a + e.stats.signalEvents, 0)

  const isActive = (workspace: { key: string; match: string }) => isWorkspaceActive(workspace, location.pathname)


  const authz = useAuthz()
  // P014：管理入口仅对具备管理动作的主体出现（服务端仍独立鉴权）
  const visibleWorkspaces = authz.can('admin.user.read') ? [...WORKSPACES, ADMIN_WORKSPACE] : WORKSPACES

  return (
    <CopilotSessionProvider>
    <div className="flex min-h-screen flex-col">
      <header className="sticky top-0 z-30 border-b border-edge bg-base-950/85 backdrop-blur-xl">
        <div className="mx-auto flex max-w-[1840px] flex-wrap items-center gap-x-3 gap-y-1.5 px-4 py-2 lg:gap-x-5 lg:px-5">
          <div className="flex items-center gap-2.5">
            <div className="relative grid h-8 w-8 place-items-center rounded-[9px] bg-gradient-to-br from-blue-500 to-sky-400 shadow-[0_0_22px_-4px_rgba(59,130,246,0.7)]">
              <Icon name="bolt" size={16} className="text-white" strokeWidth={1.8} />
            </div>
            <div className="leading-tight">
              <div className="text-[13.5px] font-semibold tracking-wide text-slate-100">
                宇翔设备运行数据采集系统
              </div>
              <div className="text-[10px] uppercase tracking-[0.18em] text-muted">
                Yuxiang Equipment Data Acquisition
              </div>
            </div>
          </div>

          {session.status === 'authenticated' && session.profile !== null ? (
            <div className="ml-1 flex min-w-0 shrink items-center gap-2 lg:ml-3" data-testid="session-identity">
              <span className="max-w-[110px] truncate whitespace-nowrap text-[12px] text-slate-200 lg:max-w-[180px]" title={session.profile.subject}>
                {session.profile.displayName ?? session.profile.subject}
              </span>
              {roles.length > 0 ? <span className="text-[11px] text-muted">{roles.join('/')}</span> : null}
              {scopes.length > 0 ? (
                <span className="hidden max-w-[150px] truncate whitespace-nowrap text-[11px] text-muted xl:inline" title={scopes.join(', ')}>
                  {scopes.join(', ')}
                </span>
              ) : null}
              <button
                type="button"
                data-testid="session-logout"
                className="shrink-0 whitespace-nowrap rounded-md px-2 py-1 text-[11.5px] text-slate-300 hover:bg-white/[0.06]"
                onClick={() => {
                  void session.logout().then(() => navigate('/login', { replace: true }))
                }}
              >
                退出
              </button>
            </div>
          ) : session.status === 'disabled' || session.status === 'unavailable' ? (
            <div className="ml-3 text-[11px] text-muted" data-testid="session-unavailable">
              {session.status === 'disabled' ? '平台会话未启用（请检查服务端认证配置）' : '会话服务不可用'}
            </div>
          ) : null}

          <nav className="order-last flex w-full min-w-0 flex-wrap items-center gap-0.5 sm:flex-nowrap sm:overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            {visibleWorkspaces.map((item) => {
              const active = isActive(item)
              return (
                <NavLink
                  key={item.to}
                  to={item.to}
                  className={`flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-2.5 py-[7px] text-[12.5px] font-medium transition ${
                    active
                      ? 'bg-accent/15 text-white shadow-[inset_0_0_0_1px_rgba(59,130,246,0.35)]'
                      : 'text-slate-400 hover:bg-white/[0.04] hover:text-slate-200'
                  }`}
                >
                  <Icon name={NAV_ICONS[item.key] ?? 'grid'} size={14} className={active ? 'text-accent-soft' : 'opacity-70'} />
                  {item.label}
                  {item.status === 'planned' ? <span className="ml-0.5 text-[9px] text-amber-300/80">规划中</span> : null}
                </NavLink>
              )
            })}
          </nav>


          <div className="ml-auto flex items-center gap-2.5">
            {providerKind === 'mock' ? (
              <Badge tone="warn" dot className="px-2 py-1">
                本地测试数据（Mock Provider，非产品运行）
              </Badge>
            ) : (
              <Badge tone="ok" dot className="px-2 py-1">
                正式 API · 模拟设备输入 · 未经现场验证
              </Badge>
            )}
            <div className="hidden h-6 w-px bg-edge lg:block" />
            <div className="hidden items-center gap-2 lg:flex">
              <Dot tone={online === total ? 'ok' : online > 0 ? 'warn' : 'danger'} pulse />
              <span className="text-[11.5px] text-slate-300">
                在线 {online}/{total}
              </span>
            </div>
            <div className="mono hidden text-[12px] text-slate-300 xl:block">{formatTime(now)}</div>
          </div>
        </div>

        <div className="border-t border-edge/60 bg-base-900/50">
          <div className="mx-auto flex h-[27px] max-w-[1840px] items-center gap-4 px-5 text-[10.5px] text-muted">
            <span className="flex items-center gap-1.5">
              <Icon name="cpu" size={11} className="opacity-60" />
              数据源：{providerKind === 'live' ? '正式采集链路（采集器 → 数据接收 → 业务层）' : 'Mock 演示（仅开发/组件测试）'}
              {providerKind === 'live' && liveState ? (
                <Badge tone={liveState.status === 'online' ? 'ok' : liveState.status === 'degraded' ? 'warn' : 'danger'}>
                  {liveState.status === 'online' ? '实时通道已连接' : liveState.status === 'degraded' ? '降级（轮询）' : '离线'}
                </Badge>
              ) : null}
            </span>

            <span className="h-3 w-px bg-edge" />
            <span title="服务端数据库累计（含历史，来自 /api/v1/health counts）">
              数据库累计事件 <span className="mono text-slate-300">{(snapshot.dbCounts?.signal_event ?? events).toLocaleString('zh-CN')}</span>
            </span>
            <span className="hidden md:inline">
              累计周期 <span className="mono text-slate-300">{(snapshot.dbCounts?.cycle_record ?? snapshot.equipment.reduce((a, e) => a + e.stats.cycles, 0)).toLocaleString('zh-CN')}</span>
            </span>
            <span className="hidden md:inline">
              异常 <span className={`mono ${anomalies > 0 ? 'text-amber-400' : 'text-slate-300'}`}>{anomalies}</span>
            </span>
            <span className="ml-auto" />
            <span className="hidden lg:inline">最近刷新 {formatTime(snapshot.generatedAt)}</span>
          </div>
        </div>
      </header>

      {providerKind === 'live' && liveState && liveState.status !== 'online' ? (
        <div className="border-b border-amber-500/30 bg-amber-500/10 px-5 py-1.5 text-[11.5px] text-amber-200">
          正式数据源{liveState.status === 'offline' ? '离线' : '降级'}：{liveState.lastError ?? '未连接实时通道'}——页面不显示 Mock
          数据；请检查后端 /api/v1 服务与网络。
        </div>
      ) : null}
      <SplitLayout>
        <main className="min-w-0 flex-1 overflow-y-auto">
          <div className="mx-auto w-full max-w-[1840px] px-5 py-5">
            <PageErrorBoundary resetKey={location.pathname}>
              <Outlet />
            </PageErrorBoundary>
          </div>
        </main>
      </SplitLayout>

      <footer className="mx-auto w-full max-w-[1840px] px-5 pb-4 pt-1">
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-edge pt-3 text-[10.5px] text-muted">
          <span>
            宇翔设备运行阶段数据采集系统
          </span>
          <span className="flex items-center gap-3">
            <span>采集方式：Modbus TCP</span>
            <span className="h-2.5 w-px bg-edge" />
            <span>未接入真实设备或未完成现场验证时，界面数据仅供联调</span>
            <span className="h-2.5 w-px bg-edge" />
          </span>
        </div>
      </footer>
      <CopilotDock />

    </div>
    </CopilotSessionProvider>
  )
}
