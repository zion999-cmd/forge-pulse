import type { SignalPointConfig } from '../../models/types'
import { formatDuration } from '../../services/format'
import { Badge, type Tone } from '../ui'

export function SignalPointCard({
  point,
  level,
  active,
  since,
  quality,
  now,
}: {
  point: SignalPointConfig
  level: 0 | 1
  active: boolean
  since: number | null
  quality: string
  now: number
}) {
  const tone: Tone = quality === 'bad' ? 'danger' : quality === 'uncertain' ? 'warn' : active ? 'ok' : 'muted'
  return (
    <div
      className={`relative overflow-hidden rounded-lg border p-3 transition ${
        active ? 'border-emerald-500/35 bg-emerald-500/[0.06]' : 'border-edge bg-base-800/60'
      }`}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <span className="mono rounded bg-white/[0.06] px-1.5 py-0.5 text-[10px] text-slate-300">
              {point.channel}
            </span>
            <span className="truncate text-[12.5px] font-medium text-slate-200">{point.name}</span>
          </div>
          <div className="mt-0.5 truncate text-[10px] text-muted">{point.sensorName}</div>
        </div>
        <Badge tone={tone} dot>
          {active ? '有效' : '无效'}
        </Badge>
      </div>

      <div className="mt-2.5 flex items-end justify-between">
        <div className="flex items-baseline gap-2">
          <span
            className={`mono text-[26px] font-semibold leading-none ${
              active ? 'text-emerald-400' : 'text-slate-500'
            }`}
          >
            {level}
          </span>
          <span className="text-[10px] text-muted">电平</span>
        </div>
        <div className="text-right">
          <div className="mono text-[11.5px] text-slate-300">
            {since ? `保持 ${formatDuration(now - since)}` : '暂无变化'}
          </div>
          <div className="mt-0.5 text-[10px] text-muted">
            有效电平 {point.activeLevel} · 触发沿 {point.triggerEdge === 'both' ? '双沿' : point.triggerEdge === 'rising' ? '上升沿' : '下降沿'}
          </div>
        </div>
      </div>

      <div className="mt-2 flex items-center gap-3 border-t border-edge/70 pt-1.5 text-[10px] text-muted">
        <span className="mono">
          {point.registerType === 'discrete-input' ? 'DI' : point.registerType} @{point.address}
        </span>
        <span>·</span>
        <span>{point.role === 'cycle-start' ? '动作起点' : point.role === 'cycle-end' ? '到底/回位' : point.role === 'arc-detect' ? '焊弧检测' : '辅助点位'}</span>
        {!point.verified && (
          <>
            <span>·</span>
            <span className="text-amber-400/80">待现场核实</span>
          </>
        )}
        {point.simulated && (
          <>
            <span>·</span>
            <span className="text-sky-300/80">演示新增</span>
          </>
        )}
      </div>
    </div>
  )
}
