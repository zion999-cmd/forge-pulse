import type { TimelineEntry } from '../../models/types'
import { formatDateTime, formatTime, relativeTime } from '../../services/format'
import { Empty } from '../ui'

const toneDot: Record<string, string> = {
  ok: 'bg-emerald-400',
  warn: 'bg-amber-400',
  danger: 'bg-red-400',
  info: 'bg-sky-400',
  muted: 'bg-slate-500',
}

export function TimelineList({
  entries,
  now,
  limit = 14,
  dense,
}: {
  entries: TimelineEntry[]
  now: number
  limit?: number
  dense?: boolean
}) {
  if (entries.length === 0) return <Empty>暂无事件</Empty>
  return (
    <ol className="relative space-y-0">
      {entries.slice(0, limit).map((entry, idx) => (
        <li key={entry.id} className="relative flex gap-3 pl-1">
          <div className="relative flex w-3 flex-col items-center">
            <span className={`mt-[7px] h-1.5 w-1.5 shrink-0 rounded-full ${toneDot[entry.tone]}`} />
            {idx < Math.min(entries.length, limit) - 1 && <span className="mt-1 w-px flex-1 bg-edge" />}
          </div>
          <div className={`min-w-0 flex-1 ${dense ? 'pb-2' : 'pb-3'}`}>
            <div className="flex items-baseline justify-between gap-2">
              <span className="truncate text-[12px] text-slate-200">{entry.title}</span>
              <span className="mono shrink-0 text-[10px] text-muted" title={formatDateTime(entry.ts)}>
                {formatTime(entry.ts)}
              </span>
            </div>
            <div className="mt-0.5 flex items-baseline justify-between gap-2">
              <span className="truncate text-[10.5px] text-muted">{entry.detail}</span>
              <span className="shrink-0 text-[10px] text-slate-500">{relativeTime(entry.ts, now)}</span>
            </div>
            {entry.meta && <div className="mt-0.5 text-[10px] text-amber-400/80">{entry.meta}</div>}
          </div>
        </li>
      ))}
    </ol>
  )
}
