import type { ReactNode } from 'react'

export type Tone = 'ok' | 'warn' | 'danger' | 'info' | 'muted' | 'accent'

const TONE: Record<Tone, { text: string; bg: string; border: string; dot: string; solid: string }> = {
  ok: {
    text: 'text-emerald-400',
    bg: 'bg-emerald-500/10',
    border: 'border-emerald-500/25',
    dot: 'bg-emerald-400',
    solid: 'bg-emerald-500',
  },
  warn: {
    text: 'text-amber-400',
    bg: 'bg-amber-500/10',
    border: 'border-amber-500/25',
    dot: 'bg-amber-400',
    solid: 'bg-amber-500',
  },
  danger: {
    text: 'text-red-400',
    bg: 'bg-red-500/10',
    border: 'border-red-500/25',
    dot: 'bg-red-400',
    solid: 'bg-red-500',
  },
  info: {
    text: 'text-sky-300',
    bg: 'bg-sky-500/10',
    border: 'border-sky-500/25',
    dot: 'bg-sky-400',
    solid: 'bg-sky-500',
  },
  accent: {
    text: 'text-blue-400',
    bg: 'bg-blue-500/10',
    border: 'border-blue-500/25',
    dot: 'bg-blue-400',
    solid: 'bg-blue-500',
  },
  muted: {
    text: 'text-slate-400',
    bg: 'bg-white/[0.04]',
    border: 'border-white/10',
    dot: 'bg-slate-500',
    solid: 'bg-slate-500',
  },
}

interface PanelProps {
  title?: ReactNode
  subtitle?: ReactNode
  right?: ReactNode
  children: ReactNode
  className?: string
  bodyClassName?: string
  noBodyPad?: boolean
}

export function Panel({ title, subtitle, right, children, className = '', bodyClassName = '', noBodyPad }: PanelProps) {
  return (
    <section className={`panel flex min-w-0 flex-col ${className}`}>
      {(title || right) && (
        <header className="panel-head">
          <div className="min-w-0">
            {title && <h2 className="panel-title truncate">{title}</h2>}
            {subtitle && <p className="mt-0.5 truncate text-[11px] text-muted">{subtitle}</p>}
          </div>
          {right && <div className="flex shrink-0 items-center gap-2">{right}</div>}
        </header>
      )}
      <div className={`${noBodyPad ? '' : 'p-4'} min-w-0 flex-1 ${bodyClassName}`}>{children}</div>
    </section>
  )
}

export function Badge({
  tone = 'muted',
  children,
  dot,
  className = '',
}: {
  tone?: Tone
  children: ReactNode
  dot?: boolean
  className?: string
}) {
  const t = TONE[tone]
  return (
    <span className={`chip ${t.border} ${t.bg} ${t.text} ${className}`}>
      {dot && <span className={`h-1.5 w-1.5 rounded-full ${t.dot}`} />}
      {children}
    </span>
  )
}

export function Dot({ tone = 'ok', pulse }: { tone?: Tone; pulse?: boolean }) {
  const t = TONE[tone]
  return (
    <span className="relative inline-flex h-2 w-2">
      {pulse && <span className={`absolute inline-flex h-full w-full animate-ping rounded-full ${t.dot} opacity-60`} />}
      <span className={`relative inline-flex h-2 w-2 rounded-full ${t.dot}`} />
    </span>
  )
}

export function Kpi({
  label,
  value,
  unit,
  hint,
  tone = 'muted',
  icon,
  testId,
}: {
  label: string
  value: ReactNode
  unit?: string
  hint?: ReactNode
  tone?: Tone
  icon?: ReactNode
  testId?: string
}) {
  const t = TONE[tone]
  return (
    <div className="panel relative overflow-hidden px-4 py-3" data-testid={testId}>
      <div className={`absolute inset-x-0 top-0 h-px ${t.solid} opacity-50`} />
      <div className="flex items-start justify-between gap-2">
        <span className="label">{label}</span>
        {icon && <span className={`${t.text} opacity-80`}>{icon}</span>}
      </div>
      <div className="mt-1.5 flex items-baseline gap-1">
        <span data-testid={testId ? `${testId}-value` : undefined} className={`mono text-[24px] font-semibold leading-none tracking-tight ${t.text}`}>{value}</span>
        {unit && <span className="text-[11px] text-muted">{unit}</span>}
      </div>
      {hint && <div className="mt-1 truncate text-[10.5px] text-muted">{hint}</div>}
    </div>
  )
}

export function Empty({ children = '暂无数据', className = '' }: { children?: ReactNode; className?: string }) {
  return (
    <div className={`flex h-full min-h-[120px] flex-col items-center justify-center gap-2 text-[12px] text-muted ${className}`}>
      <svg width="26" height="26" viewBox="0 0 24 24" fill="none" className="opacity-40">
        <rect x="3" y="5" width="18" height="14" rx="2.5" stroke="currentColor" strokeWidth="1.4" />
        <path d="M3 10h18M8 15h4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
      </svg>
      {children}
    </div>
  )
}

export function Sparkline({
  values,
  color = '#3B82F6',
  height = 34,
}: {
  values: number[]
  color?: string
  height?: number
}) {
  if (values.length < 2) {
    return <div style={{ height }} className="flex items-center text-[10px] text-muted">数据点不足</div>
  }
  const w = 100
  const min = Math.min(...values)
  const max = Math.max(...values)
  const span = max - min || 1
  const pts = values.map((v, i) => {
    const x = (i / (values.length - 1)) * w
    const y = height - 4 - ((v - min) / span) * (height - 10)
    return `${x.toFixed(2)},${y.toFixed(2)}`
  })
  const id = `spark-${color.replace('#', '')}`
  return (
    <svg viewBox={`0 0 ${w} ${height}`} preserveAspectRatio="none" style={{ height, width: '100%' }}>
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity="0.32" />
          <stop offset="100%" stopColor={color} stopOpacity="0" />
        </linearGradient>
      </defs>
      <polygon points={`0,${height} ${pts.join(' ')} ${w},${height}`} fill={`url(#${id})`} />
      <polyline points={pts.join(' ')} fill="none" stroke={color} strokeWidth="1.6" vectorEffect="non-scaling-stroke" />
    </svg>
  )
}

export function Meter({ value, tone = 'info' }: { value: number; tone?: Tone }) {
  const t = TONE[tone]
  // 非有限值（NaN/Infinity）一律按 0 处理：避免把 NaN 写进 style 属性（React 会报错/页面异常）
  const safe = Number.isFinite(value) ? value : 0
  const pct = Math.max(0, Math.min(1, safe)) * 100
  return (
    <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/[0.06]">
      <div className={`h-full rounded-full ${t.solid} transition-[width] duration-500`} style={{ width: `${pct}%` }} />
    </div>
  )
}

export function Segmented<T extends string>({
  options,
  value,
  onChange,
  className = '',
}: {
  options: { value: T; label: ReactNode }[]
  value: T
  onChange: (v: T) => void
  className?: string
}) {
  return (
    <div className={`inline-flex rounded-lg border border-edge bg-base-850/80 p-0.5 ${className}`}>
      {options.map((opt) => (
        <button
          key={opt.value}
          type="button"
          onClick={() => onChange(opt.value)}
          className={`rounded-[6px] px-2.5 py-1 text-[11.5px] font-medium transition ${
            value === opt.value ? 'bg-accent/20 text-white shadow-sm' : 'text-muted hover:text-slate-200'
          }`}
        >
          {opt.label}
        </button>
      ))}
    </div>
  )
}

export function KeyValue({
  items,
  columns = 2,
}: {
  items: { key: string; value: ReactNode; tone?: Tone }[]
  columns?: number
}) {
  return (
    <dl className={`grid gap-x-4 gap-y-2`} style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}>
      {items.map((item) => (
        <div key={item.key} className="min-w-0">
          <dt className="text-[10.5px] uppercase tracking-wider text-muted">{item.key}</dt>
          <dd className={`mono mt-0.5 truncate text-[12.5px] ${item.tone ? TONE[item.tone].text : 'text-slate-200'}`}>
            {item.value}
          </dd>
        </div>
      ))}
    </dl>
  )
}

export function PageHeader({
  title,
  description,
  right,
  badge,
}: {
  title: string
  description?: ReactNode
  right?: ReactNode
  badge?: ReactNode
}) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-3">
      {/* 标题与说明占满可用宽度（小屏换行时不压缩文字，避免竖排挤压）；右侧操作区在窄屏另起一行 */}
      <div className="min-w-0 flex-1 basis-full sm:basis-auto">
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
          <h1 className="whitespace-nowrap text-[19px] font-semibold tracking-tight text-slate-100">{title}</h1>
          {badge}
        </div>
        {description && <p className="mt-1 max-w-3xl text-[12px] leading-relaxed text-muted">{description}</p>}
      </div>
      {right && <div className="flex flex-wrap items-center gap-2 sm:shrink-0">{right}</div>}
    </div>
  )
}

export function DemoHint({ children, className = '' }: { children: ReactNode; className?: string }) {
  return (
    <div className={`flex items-start gap-2 rounded-lg border border-amber-500/20 bg-amber-500/[0.06] px-3 py-2 text-[11px] leading-relaxed text-amber-200/80 ${className}`}>
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" className="mt-0.5 shrink-0">
        <path d="M12 9v4m0 3.5h.01" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
        <path d="M10.3 3.9 2.6 17.1A1.9 1.9 0 0 0 4.25 20h15.5a1.9 1.9 0 0 0 1.65-2.9L13.7 3.9a1.95 1.95 0 0 0-3.4 0Z" stroke="currentColor" strokeWidth="1.5" />
      </svg>
      <span>{children}</span>
    </div>
  )
}
