import type { EquipmentRuntime } from '../../models/types'
import { Sparkline, type Tone } from '../ui'
import { deviceColor } from '../../charts/options'

export function MetricStrip({
  items,
}: {
  items: { label: string; value: string; hint?: string; tone?: Tone }[]
}) {
  return (
    <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
      {items.map((item) => (
        <div key={item.label} className="rounded-lg border border-edge bg-base-800/50 px-3 py-2">
          <div className="text-[10px] text-muted">{item.label}</div>
          <div
            className={`mono mt-0.5 text-[17px] font-semibold leading-tight ${
              item.tone === 'warn' ? 'text-amber-400' : item.tone === 'danger' ? 'text-red-400' : item.tone === 'ok' ? 'text-emerald-400' : 'text-slate-100'
            }`}
          >
            {item.value}
          </div>
          {item.hint && <div className="mt-0.5 truncate text-[10px] text-muted">{item.hint}</div>}
        </div>
      ))}
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* 设备卡片用迷你周期走势                                               */
/* ------------------------------------------------------------------ */

export function CycleSpark({ runtime }: { runtime: EquipmentRuntime }) {
  const values = [...runtime.cycles]
    .sort((a, b) => a.startAt - b.startAt)
    .slice(-26)
    .map((c) => c.metric.valueMs)
  if (values.length < 2) {
    return <div className="flex h-[34px] items-center text-[10px] text-muted">周期数据积累中…</div>
  }
  return <Sparkline values={values} color={deviceColor(runtime.config.id)} height={34} />
}
