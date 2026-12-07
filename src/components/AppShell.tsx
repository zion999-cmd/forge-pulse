import { useEffect, useRef } from 'react'
import { NavLink, Outlet, useLocation } from 'react-router-dom'
import { useAppStore, useDemo, useLiveState, useProviderKind, useSnapshot } from '../app/store'
import { Icon } from './Icon'
import { Badge, Dot } from './ui'
import { DemoConsole } from './DemoConsole'
import { PageErrorBoundary } from './ErrorBoundary'
import { useNow } from '../hooks/useNow'
import { formatClockSpan, formatTime } from '../services/format'
import { LEGACY_ROUTES, WORKSPACES, isWorkspaceActive } from '../app/workspaces'

import { useSession } from '../auth/SessionContext'
import { useNavigate } from 'react-router-dom'

/**
 * P012 / W2-1：一级导航 = 七工作区（来自 `src/app/workspaces.ts` 单一来源）；
 * 旧页面（压力机/焊机/历史/诊断/配置）在迁移期保留在「迁移与旧页面」菜单内，不占一级导航。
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

export function AppShell() {
  const snapshot = useSnapshot()
  const liveState = useLiveState()
  const providerKind = useProviderKind()
  const demo = useDemo()
  const setDemoPanelOpen = useAppStore((s) => s.setDemoPanelOpen)
  const location = useLocation()
  const now = useNow(1000)
  const session = useSession()
  const navigate = useNavigate()
  // 身份、角色与作用域一律来自后端 `/api/v1/auth/session`，前端不推断、不伪造
  const scopes = [...new Set((session.profile?.roles ?? []).map((r) => r.scopeId ?? r.scopeKind))]
  const roles = [...new Set((session.profile?.roles ?? []).map((r) => r.role))]

  const online = snapshot.equipment.filter((e) => e.state.commStatus === 'online').length
  const total = snapshot.equipment.length
  const scenario = snapshot.scenarios.find((s) => s.id === snapshot.demo.scenarioId)
  const anomalies = snapshot.equipment.reduce((a, e) => a + e.stats.anomalies, 0)
  const events = snapshot.equipment.reduce((a, e) => a + e.stats.signalEvents, 0)

  const isActive = (workspace: { key: string; match: string }) => isWorkspaceActive(workspace, location.pathname)

  // 「迁移与旧页面」下拉：支持点击外部与 Escape 关闭（原生 <details> 只响应再次点击 summary）
  const legacyMenuRef = useRef<HTMLDetailsElement | null>(null)
  useEffect(() => {
    const close = () => legacyMenuRef.current?.removeAttribute('open')
    const onPointerDown = (event: MouseEvent | TouchEvent) => {
      const menu = legacyMenuRef.current
      if (menu === null || !menu.hasAttribute('open')) return
      if (event.target instanceof Node && menu.contains(event.target)) return
      close()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close()
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('touchstart', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('touchstart', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [])

  // 路由变化时收起菜单，避免遮挡新页面内容
  useEffect(() => {
    legacyMenuRef.current?.removeAttribute('open')
  }, [location.pathname])

  return (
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
            {WORKSPACES.map((item) => {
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

          <details ref={legacyMenuRef} className="relative z-40 ml-2 text-[12px]">
            <summary className="cursor-pointer list-none whitespace-nowrap rounded-lg px-2.5 py-[7px] text-[12px] text-slate-400 hover:bg-white/[0.04] hover:text-slate-200">
              迁移与旧页面 ▾
            </summary>
            <div className="absolute left-0 z-20 mt-1 w-[268px] rounded-lg border border-edge bg-base-900 p-1.5 shadow-xl">
              {LEGACY_ROUTES.map((route) => (
                <NavLink
                  key={route.to}
                  to={route.to}
                  className="flex items-center justify-between gap-2 rounded-md px-2 py-1 text-[11.5px] text-slate-300 hover:bg-white/5"
                >
                  <span>{route.label}</span>
                  <span className="mono text-[10px] text-muted">→ {route.replacedBy}</span>
                </NavLink>
              ))}
              <NavLink to="/migration" className="mt-1 flex items-center rounded-md px-2 py-1 text-[11.5px] text-accent-soft hover:bg-white/5">
                查看迁移说明
              </NavLink>
            </div>
          </details>

          <div className="ml-auto flex items-center gap-2.5">
            {providerKind === 'mock' ? (
              <Badge tone="warn" dot className="px-2 py-1">
                演示模式 · Mock 数据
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
            {providerKind === 'mock' && demo !== null ? (
              <button
                type="button"
                className="btn btn-primary h-[30px]"
                onClick={() => setDemoPanelOpen(true)}
              >
                <Icon name="play" size={12} />
                演示控制
              </button>
            ) : null}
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
            <span className="flex items-center gap-1.5">
              当前场景
              <span className="text-slate-300">{scenario?.label ?? '--'}</span>
            </span>
            <span className="h-3 w-px bg-edge" />
            <span>
              观测窗口事件 <span className="mono text-slate-300">{events.toLocaleString('zh-CN')}</span>
            </span>
            <span className="hidden md:inline">
              周期 <span className="mono text-slate-300">{snapshot.equipment.reduce((a, e) => a + e.stats.cycles, 0)}</span>
            </span>
            <span className="hidden md:inline">
              异常 <span className={`mono ${anomalies > 0 ? 'text-amber-400' : 'text-slate-300'}`}>{anomalies}</span>
            </span>
            {providerKind === 'mock' ? (
              <span className="ml-auto flex items-center gap-1.5" data-testid="mock-runtime">
                <span className="h-1.5 w-1.5 animate-pulseSoft rounded-full bg-sky-400" />
                Mock 运行时长 {formatClockSpan(now - snapshot.demo.startedAt)}
              </span>
            ) : (
              <span className="ml-auto" />
            )}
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
      <main className="mx-auto w-full max-w-[1840px] flex-1 px-5 py-5">
        <PageErrorBoundary resetKey={location.pathname}>
          <Outlet />
        </PageErrorBoundary>
      </main>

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
            {providerKind === 'mock' && demo !== null ? (
              <button
                type="button"
                className="text-slate-400 transition hover:text-slate-200"
                onClick={() => demo?.resetDemo()}
              >
                重置演示数据
              </button>
            ) : null}
          </span>
        </div>
      </footer>

      <DemoConsole />
    </div>
  )
}
