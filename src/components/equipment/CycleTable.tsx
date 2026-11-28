import type { CycleRecord } from '../../models/types'
import { formatDuration, formatTime } from '../../services/format'
import { CYCLE_STATUS_LABEL, QUALITY_LABEL, QUALITY_TONE } from '../../services/stats'
import { Badge, Empty } from '../ui'

export function CycleTable({
  cycles,
  now,
  limit = 8,
  showSegments = true,
}: {
  cycles: CycleRecord[]
  now: number
  limit?: number
  showSegments?: boolean
}) {
  if (cycles.length === 0) return <Empty>暂无已识别周期</Empty>
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[560px] border-collapse">
        <thead>
          <tr>
            <th className="table-head">周期</th>
            <th className="table-head">开始时间</th>
            <th className="table-head">主指标耗时</th>
            <th className="table-head">周期总时长</th>
            {showSegments && <th className="table-head">分段</th>}
            <th className="table-head">状态</th>
            <th className="table-head">质量</th>
          </tr>
        </thead>
        <tbody>
          {cycles.slice(0, limit).map((c) => (
            <tr key={c.id} className="transition hover:bg-white/[0.02]">
              <td className="table-cell mono text-slate-400">#{c.seq}</td>
              <td className="table-cell mono">{formatTime(c.startAt)}</td>
              <td className="table-cell mono font-medium text-slate-100">{formatDuration(c.metric.valueMs)}</td>
              <td className="table-cell mono text-slate-400">{formatDuration(c.totalMs)}</td>
              {showSegments && (
                <td className="table-cell">
                  <div className="flex items-center gap-1.5 text-[10.5px] text-muted">
                    {c.segments.map((s) => (
                      <span key={s.key} className="mono whitespace-nowrap">
                        {s.label.split(' ')[0]} {Math.round(s.durationMs)}ms
                      </span>
                    ))}
                  </div>
                </td>
              )}
              <td className="table-cell">
                <Badge tone={c.status === 'ok' ? 'ok' : c.status === 'anomaly' ? 'warn' : 'danger'}>
                  {CYCLE_STATUS_LABEL[c.status]}
                </Badge>
              </td>
              <td className="table-cell">
                <span className={`text-[11px] ${QUALITY_TONE[c.quality] === 'ok' ? 'text-emerald-400' : QUALITY_TONE[c.quality] === 'warn' ? 'text-amber-400' : 'text-red-400'}`}>
                  {QUALITY_LABEL[c.quality]}
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="mt-1.5 text-[10px] text-muted">
        共 {cycles.length} 条 · 显示最近 {Math.min(limit, cycles.length)} 条 · 当前时间 {formatTime(now)}
      </div>
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* 阶段分解条形图                                                       */
/* ------------------------------------------------------------------ */

const SEGMENT_COLORS: Record<string, string> = {
  pressing: 'bg-blue-500',
  bottom: 'bg-emerald-500',
  return: 'bg-slate-600',
  arc: 'bg-amber-500',
}

export function PhaseBreakdown({ cycles, limit = 8 }: { cycles: CycleRecord[]; limit?: number }) {
  const rows = [...cycles].sort((a, b) => b.startAt - a.startAt).slice(0, limit)
  if (rows.length === 0) return <Empty>暂无周期数据</Empty>
  return (
    <div className="space-y-1.5">
      <div className="flex items-center gap-3 text-[10px] text-muted">
        {Object.keys(SEGMENT_COLORS).map((key) => (
          <span key={key} className="flex items-center gap-1">
            <span className={`h-1.5 w-3 rounded-sm ${SEGMENT_COLORS[key]}`} />
            {key === 'pressing' ? '下压段' : key === 'bottom' ? '到底保持' : key === 'return' ? '回位/待机' : '焊弧有效'}
          </span>
        ))}
      </div>
      {rows.map((c) => {
        const total = Math.max(1, c.totalMs)
        return (
          <div key={c.id} className="flex items-center gap-2">
            <span className="mono w-9 shrink-0 text-right text-[10px] text-muted">#{c.seq}</span>
            <div className={`flex h-4 flex-1 overflow-hidden rounded-sm ${c.status !== 'ok' ? 'ring-1 ring-amber-500/50' : ''}`}>
              {c.segments.map((s) => (
                <div
                  key={s.key}
                  className={`${SEGMENT_COLORS[s.key] ?? 'bg-slate-600'} h-full`}
                  style={{ width: `${(s.durationMs / total) * 100}%` }}
                  title={`${s.label} ${Math.round(s.durationMs)}ms`}
                />
              ))}
            </div>
            <span className="mono w-16 shrink-0 text-[10px] text-slate-400">{formatDuration(c.metric.valueMs)}</span>
          </div>
        )
      })}
    </div>
  )
}
