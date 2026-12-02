import { NavLink, Outlet, useLocation } from 'react-router-dom'
import { useAppStore, useDemo, useSnapshot } from '../app/store'
import { Icon } from './Icon'
import { Badge, Dot } from './ui'
import { DemoConsole } from './DemoConsole'
import { useNow } from '../hooks/useNow'
import { formatClockSpan, formatTime } from '../services/format'

const NAV = [
  { to: '/', label: '设备总览', icon: 'grid', match: '/' },
  { to: '/press/press01', label: '压力机详情', icon: 'press', match: '/press' },
  { to: '/welder/welder01', label: '对焊机详情', icon: 'welder', match: '/welder' },
  { to: '/history', label: '历史分析', icon: 'history', match: '/history' },
  { to: '/diagnostics', label: '采集诊断', icon: 'diagnostics', match: '/diagnostics' },
  { to: '/config', label: '配置工作台', icon: 'grid', match: '/config' },
]

export function AppShell() {
  const snapshot = useSnapshot()
  const demo = useDemo()
  const setDemoPanelOpen = useAppStore((s) => s.setDemoPanelOpen)
  const location = useLocation()
  const now = useNow(1000)

  const online = snapshot.equipment.filter((e) => e.state.commStatus === 'online').length
  const total = snapshot.equipment.length
  const scenario = snapshot.scenarios.find((s) => s.id === snapshot.demo.scenarioId)
  const anomalies = snapshot.equipment.reduce((a, e) => a + e.stats.anomalies, 0)
  const events = snapshot.equipment.reduce((a, e) => a + e.stats.signalEvents, 0)

  const isActive = (match: string) =>
    match === '/' ? location.pathname === '/' : location.pathname.startsWith(match)

  return (
    <div className="flex min-h-screen flex-col">
      <header className="sticky top-0 z-30 border-b border-edge bg-base-950/85 backdrop-blur-xl">
        <div className="mx-auto flex h-[58px] max-w-[1840px] items-center gap-5 px-5">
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

          <nav className="ml-3 flex items-center gap-0.5">
            {NAV.map((item) => {
              const active = isActive(item.match)
              return (
                <NavLink
                  key={item.to}
                  to={item.to}
                  className={`flex items-center gap-1.5 rounded-lg px-3 py-[7px] text-[12.5px] font-medium transition ${
                    active
                      ? 'bg-accent/15 text-white shadow-[inset_0_0_0_1px_rgba(59,130,246,0.35)]'
                      : 'text-slate-400 hover:bg-white/[0.04] hover:text-slate-200'
                  }`}
                >
                  <Icon name={item.icon} size={14} className={active ? 'text-accent-soft' : 'opacity-70'} />
                  {item.label}
                </NavLink>
              )
            })}
          </nav>

          <div className="ml-auto flex items-center gap-2.5">
            <Badge tone="warn" dot className="px-2 py-1">
              演示模式 · Mock 数据
            </Badge>
            <div className="hidden h-6 w-px bg-edge lg:block" />
            <div className="hidden items-center gap-2 lg:flex">
              <Dot tone={online === total ? 'ok' : online > 0 ? 'warn' : 'danger'} pulse />
              <span className="text-[11.5px] text-slate-300">
                在线 {online}/{total}
              </span>
            </div>
            <div className="mono hidden text-[12px] text-slate-300 xl:block">{formatTime(now)}</div>
            <button
              type="button"
              className="btn btn-primary h-[30px]"
              onClick={() => setDemoPanelOpen(true)}
            >
              <Icon name="play" size={12} />
              演示控制
            </button>
          </div>
        </div>

        <div className="border-t border-edge/60 bg-base-900/50">
          <div className="mx-auto flex h-[27px] max-w-[1840px] items-center gap-4 px-5 text-[10.5px] text-muted">
            <span className="flex items-center gap-1.5">
              <Icon name="cpu" size={11} className="opacity-60" />
              数据源：MockEquipmentProvider（可替换为真实采集服务）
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
            <span className="ml-auto flex items-center gap-1.5">
              <span className="h-1.5 w-1.5 animate-pulseSoft rounded-full bg-sky-400" />
              演示运行时长 {formatClockSpan(now - snapshot.demo.startedAt)}
            </span>
            <span className="hidden lg:inline">最近刷新 {formatTime(snapshot.generatedAt)}</span>
          </div>
        </div>
      </header>

      <main className="mx-auto w-full max-w-[1840px] flex-1 px-5 py-5">
        <Outlet />
      </main>

      <footer className="mx-auto w-full max-w-[1840px] px-5 pb-4 pt-1">
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-edge pt-3 text-[10.5px] text-muted">
          <span>
            YUXIANG-DASHBOARD-P001 · 宇翔设备运行阶段数据采集系统 · POC 前端演示版本
          </span>
          <span className="flex items-center gap-3">
            <span>通信规划：Modbus TCP</span>
            <span className="h-2.5 w-px bg-edge" />
            <span>未接入真实 PLC / 采集模块</span>
            <span className="h-2.5 w-px bg-edge" />
            <button type="button" className="text-slate-400 transition hover:text-slate-200" onClick={() => demo.resetDemo()}>
              重置演示数据
            </button>
          </span>
        </div>
      </footer>

      <DemoConsole />
    </div>
  )
}
