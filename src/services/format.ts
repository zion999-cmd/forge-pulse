const pad = (n: number) => String(n).padStart(2, '0')

export function formatTime(ts: number | null | undefined): string {
  if (!ts) return '--:--:--'
  const d = new Date(ts)
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

export function formatTimeMs(ts: number | null | undefined): string {
  if (!ts) return '--:--:--.---'
  const d = new Date(ts)
  return `${formatTime(ts)}.${String(d.getMilliseconds()).padStart(3, '0')}`
}

export function formatDate(ts: number | null | undefined): string {
  if (!ts) return '--'
  const d = new Date(ts)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

export function formatDateTime(ts: number | null | undefined): string {
  if (!ts) return '--'
  return `${formatDate(ts)} ${formatTime(ts)}`
}

export function toLocalInputValue(ts: number): string {
  const d = new Date(ts)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** 毫秒 -> 人类可读时长，工业场景保留 3 位有效精度 */
export function formatDuration(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return '--'
  const abs = Math.abs(ms)
  if (abs < 1000) return `${Math.round(ms)} ms`
  if (abs < 60_000) return `${(ms / 1000).toFixed(2)} s`
  const m = Math.floor(abs / 60_000)
  const s = Math.round((abs % 60_000) / 1000)
  return `${m} 分 ${pad(s)} 秒`
}

/** 短时长（图表轴标签） */
export function formatSeconds(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return '--'
  return `${(ms / 1000).toFixed(2)}s`
}

export function formatClockSpan(ms: number): string {
  // 非有限值（NaN/Infinity/缺字段）按 0 处理：避免把 NaN 渲染成 React children（R03 修复）
  const safe = Number.isFinite(ms) ? ms : 0
  const total = Math.max(0, Math.round(safe / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  if (h > 0) return `${h}小时${pad(m)}分`
  if (m > 0) return `${m}分${pad(s)}秒`
  return `${s}秒`
}

export function formatPercent(ratio: number | null | undefined, digits = 1): string {
  if (ratio == null || !Number.isFinite(ratio)) return '--'
  return `${(ratio * 100).toFixed(digits)}%`
}

export function formatInt(n: number | null | undefined): string {
  if (n == null) return '--'
  return n.toLocaleString('zh-CN')
}

export function relativeTime(ts: number, now: number): string {
  const diff = Math.max(0, now - ts)
  if (diff < 1000) return '刚刚'
  if (diff < 60_000) return `${Math.floor(diff / 1000)} 秒前`
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  return `${Math.floor(diff / 3_600_000)} 小时前`
}

export function startOfDay(ts: number): number {
  const d = new Date(ts)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}
