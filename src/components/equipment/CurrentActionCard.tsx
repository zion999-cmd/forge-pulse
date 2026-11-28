import type { ReactNode } from 'react'
import { formatDuration } from '../../services/format'
import { Badge, Meter, type Tone } from '../ui'

export function CurrentActionCard({
  phaseLabel,
  phase,
  since,
  now,
  inferred,
  tone,
  caption,
  progress,
}: {
  phaseLabel: string
  phase: string
  since: number | null
  now: number
  inferred?: boolean
  tone: Tone
  caption: ReactNode
  progress?: { value: number; max: number; label: string }
}) {
  const duration = since ? now - since : 0
  const toneText =
    tone === 'ok' ? 'text-emerald-400' : tone === 'danger' ? 'text-red-400' : tone === 'warn' ? 'text-amber-400' : tone === 'info' ? 'text-sky-300' : 'text-slate-300'
  return (
    <div className="relative overflow-hidden rounded-lg border border-edge bg-base-800/60 p-4">
      <div className="absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-accent/60 to-transparent" />
      <div className="flex items-start justify-between">
        <div>
          <div className="label">当前动作 · {phaseLabel}</div>
          <div className="mt-1 flex items-center gap-2">
            <span className="text-[20px] font-semibold tracking-tight text-slate-100">{phaseLabel}</span>
            {inferred && <Badge tone="warn">推断</Badge>}
          </div>
        </div>
        <div className="text-right">
          <div className={`mono text-[30px] font-semibold leading-none tracking-tight ${toneText}`}>
            {phase === 'idle' || phase === 'unknown' ? '—' : formatDuration(duration)}
          </div>
          <div className="mt-1 text-[10px] text-muted">持续时间</div>
        </div>
      </div>
      {progress && (
        <div className="mt-3">
          <div className="mb-1 flex items-center justify-between text-[10px] text-muted">
            <span>{progress.label}</span>
            <span className="mono">{Math.round(progress.value)} / {progress.max} ms</span>
          </div>
          <Meter value={Math.min(1, progress.value / progress.max)} tone={progress.value > progress.max ? 'danger' : tone} />
        </div>
      )}
      <div className="mt-3 text-[11px] leading-relaxed text-muted">{caption}</div>
    </div>
  )
}
