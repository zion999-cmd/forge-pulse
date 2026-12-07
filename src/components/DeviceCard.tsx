import { Link } from 'react-router-dom'
import type { EquipmentRuntime } from '../models/types'
import { formatDuration, formatTime } from '../services/format'
import { Badge, Dot } from './ui'
import { Icon } from './Icon'
import { CycleSpark } from './equipment'

export function DeviceCard({ runtime, now }: { runtime: EquipmentRuntime; now: number }) {
  const { config, state, stats } = runtime
  // 采集停止时持久化状态里的 online 只是历史值：stale 视为通信中断
  const stale = state.stale === true
  const offline = state.commStatus === 'offline' || stale

  const active = state.phase !== 'idle' && state.phase !== 'unknown'
  const duration = state.phaseSince ? now - state.phaseSince : 0

  // 所有设备类型统一进入设备视图（/equipment/:id）；未归类设备只展示采集状态
  const href = `/equipment/${config.id}`
  const isPress = config.kind === 'press'
  const isWelder = config.kind === 'welder'

  return (
    <Link
      to={href}
      data-testid={`device-card-${config.id}`}
      className="group panel relative flex flex-col gap-0 overflow-hidden transition duration-200 hover:border-accent/40 hover:shadow-[0_0_0_1px_rgba(59,130,246,0.18),0_24px_60px_-32px_rgba(59,130,246,0.6)]"
    >
      <div
        className={`absolute inset-x-0 top-0 h-[2px] ${
          offline ? 'bg-red-500/70' : active ? 'bg-emerald-500/70' : 'bg-slate-600/50'
        }`}
      />

      <div className="flex items-start justify-between gap-2 px-4 pt-3.5">
        <div className="flex items-start gap-2.5">
          <span
            className={`mt-0.5 grid h-8 w-8 place-items-center rounded-lg border ${
              isPress
                ? 'border-blue-500/25 bg-blue-500/10 text-blue-400'
                : isWelder
                  ? 'border-amber-500/25 bg-amber-500/10 text-amber-400'
                  : 'border-slate-500/25 bg-slate-500/10 text-slate-400'
            }`}
          >
            <Icon name={isPress ? 'press' : isWelder ? 'welder' : 'cpu'} size={16} />
          </span>
          <div>
            <div className="flex items-center gap-1.5">
              <span className="text-[14px] font-semibold tracking-tight text-slate-100">{config.name}</span>
              <span className="mono rounded bg-white/[0.05] px-1 py-0.5 text-[10px] text-muted">{config.code}</span>
            </div>
            <div className="mt-0.5 text-[10.5px] text-muted">{config.line} · {config.description.split('，')[0]}</div>
          </div>
        </div>
        <Badge tone={offline ? 'danger' : state.commStatus === 'degraded' ? 'warn' : 'ok'} dot>
          {stale
            ? '通信中断 · 数据过期'
            : offline
              ? '通信中断'
              : state.commStatus === 'degraded'
                ? '通信质量下降'
                : state.phase === 'idle'
                  ? '在线 · 待机'
                  : '在线 · 运行中'}
        </Badge>
      </div>

      <div className="mt-3 grid grid-cols-[1fr_auto] items-end gap-2 px-4">
        <div>
          <div className="label">{isPress ? '当前动作' : isWelder ? '焊弧状态' : '采集状态'}</div>
          <div className="mt-0.5 text-[16px] font-medium text-slate-100" data-testid={`card-phase-${config.id}`}>
            {offline ? '状态未知' : state.phaseLabel}
            {state.phaseInferred && !offline && <span className="ml-1 text-[10px] text-amber-400">推断</span>}
          </div>
        </div>
        <div className="text-right">
          <div
            className={`mono text-[24px] font-semibold leading-none tracking-tight ${
              offline ? 'text-red-400' : active ? 'text-emerald-400' : 'text-slate-400'
            }`}
          >
            {offline ? '—' : active ? formatDuration(duration) : '—'}
          </div>
          <div className="mt-1 text-[10px] text-muted">
            {offline ? '通信中断，非待机' : state.phase === 'idle' ? `已待机 ${formatDuration(duration)}` : '持续时间'}
          </div>
        </div>
      </div>

      <div className="mt-3 flex flex-wrap gap-1.5 px-4">
        {runtime.points.map((p) => {
          const ps = state.points[p.id]
          const on = ps?.active
          return (
            <span
              key={p.id}
              className={`chip ${
                on
                  ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                  : 'border-white/10 bg-white/[0.03] text-slate-400'
              }`}
            >
              <span className={`h-1 w-1 rounded-full ${on ? 'bg-emerald-400' : 'bg-slate-500'}`} />
              {p.channel} {ps?.level ?? 0}
              <span className="text-[10px] opacity-70">{p.name}</span>
            </span>
          )
        })}
      </div>

      <div className="mt-3 px-4">
        <CycleSpark runtime={runtime} />
      </div>

      <div className="mt-2 grid grid-cols-3 divide-x divide-edge border-t border-edge text-center">
        <div className="px-2 py-2">
          <div className="mono text-[15px] font-semibold text-slate-100" data-testid={`card-events-${config.id}`}>{stats.signalEvents}</div>
          <div className="text-[10px] text-muted">采集事件</div>
        </div>
        <div className="px-2 py-2">
          <div className="mono text-[15px] font-semibold text-slate-100" data-testid={`card-cycles-${config.id}`}>{stats.cycles}</div>
          <div className="text-[10px] text-muted">识别周期</div>
        </div>
        <div className="px-2 py-2">
          <div data-testid={`card-anomalies-${config.id}`} className={`mono text-[15px] font-semibold ${stats.anomalies > 0 ? 'text-amber-400' : 'text-slate-100'}`}>
            {stats.anomalies}
          </div>
          <div className="text-[10px] text-muted">异常</div>
        </div>
      </div>

      <div className="flex items-center justify-between border-t border-edge bg-base-850/40 px-4 py-2 text-[10px]">
        <span className="flex items-center gap-1.5 text-muted">
          <Dot tone={offline ? 'danger' : state.commStatus === 'degraded' ? 'warn' : 'ok'} />
          {state.commStatus === 'offline' ? 'Modbus 连接超时' : state.commStatus === 'degraded' ? '通信质量下降' : 'Modbus 通信正常'}
          {state.lastCommAt && <span className="mono">· {formatTime(state.lastCommAt)}</span>}
        </span>
        <span className="flex items-center gap-1 text-slate-400 transition group-hover:text-accent-soft">
          详情
          <Icon name="chevronRight" size={11} />
        </span>
      </div>
    </Link>
  )
}
