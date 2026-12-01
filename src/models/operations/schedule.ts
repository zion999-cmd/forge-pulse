/**
 * P010 · W2 班次、休息与计划停机（时间归属）
 *
 * 约束（P010 §6.1、§4 B05-01）：
 *  - 全部区间为**半开** `[from, to)`；
 *  - 显式时区偏移（不依赖 `Intl`，保证确定性可测）；跨午夜按 +24h 处理；
 *  - 休息与计划停机分别建模，计算"计划生产时间"时按半开区间扣除；
 *  - 班次重叠、计划停机重叠必须显式暴露，不静默合并。
 */

export interface BreakInterval {
  /** 本地 HH:mm */
  start: string
  end: string
  label: string
}

export interface ShiftTemplateInput {
  templateId: string
  code: string
  name: string
  /** IANA 时区名（仅记录；计算使用显式 offset） */
  timezone: string
  /** 本地 HH:mm */
  startTime: string
  endTime: string
  breaks: readonly BreakInterval[]
}

export interface ShiftOccurrence {
  occurrenceId: string
  templateId: string
  scopeId: string
  /** 业务区间 `[startAt, endAt)`，epoch ms */
  startAt: number
  endAt: number
  breaks: readonly { from: number; to: number; label: string }[]
  /** 不在本班次区间内（非法配置）：不参与扣除，必须显式报告 */
  invalidBreaks: readonly { start: string; end: string; label: string; reason: string }[]
  crossesMidnight: boolean
}

export interface PlannedStop {
  stopId: string
  scopeId: string
  fromAt: number
  toAt: number
  reasonRef: string | null
  /** 计划停机必须来自已确认事实 */
  confirmed: boolean
}

export interface PlannedProductionResult {
  /** F02：班次重叠等不可计算情形为 false；此时 `plannedProductionMs` 恒为 0，不得当作有效分母 */
  computable: boolean
  plannedProductionMs: number
  /** 有效生产区间（已扣除休息与计划停机，且裁剪到查询窗口） */
  segments: readonly { from: number; to: number }[]
  excluded: {
    breaks: readonly { from: number; to: number; label: string }[]
    plannedStops: readonly { from: number; to: number; stopId: string }[]
  }
  diagnostics: readonly { code: string; at: number; message: string }[]
}

const HHMM = /^(\d{2}):(\d{2})$/

export function parseHHMM(value: string): number {
  const match = HHMM.exec(value)
  if (!match) throw new Error(`非法时间格式：${value}`)
  const hours = Number(match[1])
  const minutes = Number(match[2])
  if (hours > 23 || minutes > 59) throw new Error(`非法时间：${value}`)
  return hours * 60 + minutes
}

/** 计算本地日 00:00 对应的 epoch（给定显式时区偏移，分钟） */
function localDayStart(dayEpochMs: number, timezoneOffsetMinutes: number): number {
  const offsetMs = timezoneOffsetMinutes * 60_000
  const local = dayEpochMs + offsetMs
  const dayStartLocal = Math.floor(local / 86_400_000) * 86_400_000
  return dayStartLocal - offsetMs
}

/**
 * 物化某个本地日の班次实例（半开区间）。
 * 跨午夜：`endAt = startAt + (24h - start + end)`。
 *
 * **休息的日归属**：休息按**绝对时间**落位，必须与班次区间相交。
 * 对 20:00–次日 08:00 的夜班，模板里的 `01:00–01:30` 属于**次日**凌晨，
 * 因此候选位置为 `day + 01:00`（班次前，非法）与 `day + 1d + 01:00`（班次内，正确），
 * 取与班次相交的那个；两个候选都不相交 → 记入 `invalidBreaks` 并报告，不静默丢弃。
 *
 * **时区边界**：本函数使用**固定 UTC offset**（`timezoneOffsetMinutes`），
 * 适用于无夏令时的时区或固定班次口径；**不支持 DST 跳变**（不声称全时区正确）。
 */
export function materializeOccurrence(input: {
  template: ShiftTemplateInput
  scopeId: string
  dayEpochMs: number
  timezoneOffsetMinutes: number
}): ShiftOccurrence {
  const dayStart = localDayStart(input.dayEpochMs, input.timezoneOffsetMinutes)
  const startMin = parseHHMM(input.template.startTime)
  const endMin = parseHHMM(input.template.endTime)
  const crossesMidnight = endMin <= startMin
  const durationMin = crossesMidnight ? 24 * 60 - startMin + endMin : endMin - startMin
  const startAt = dayStart + startMin * 60_000
  const endAt = startAt + durationMin * 60_000
  const breaks: { from: number; to: number; label: string }[] = []
  const invalidBreaks: { start: string; end: string; label: string; reason: string }[] = []

  for (const item of input.template.breaks) {
    const bStart = parseHHMM(item.start)
    const bEnd = parseHHMM(item.end)
    const durationMs = (bEnd > bStart ? bEnd - bStart : 24 * 60 - bStart + bEnd) * 60_000
    // 同一 HH:mm 可能位于本地日起点或次日高点（跨午夜班次）：取**与班次区间相交**的那个
    const candidates = [dayStart + bStart * 60_000, dayStart + 24 * 60 * 60_000 + bStart * 60_000]
    const placed = candidates.find((from) => from < endAt && from + durationMs > startAt)
    if (placed === undefined) {
      invalidBreaks.push({
        start: item.start,
        end: item.end,
        label: item.label,
        reason: `休息 ${item.start}-${item.end} 不在班次区间内（班次 ${input.template.startTime}-${input.template.endTime}）`,
      })
      continue
    }
    breaks.push({ from: placed, to: placed + durationMs, label: item.label })
  }

  return {
    occurrenceId: `${input.template.templateId}|${input.scopeId}|${startAt}`,
    templateId: input.template.templateId,
    scopeId: input.scopeId,
    startAt,
    endAt,
    breaks,
    invalidBreaks,
    crossesMidnight,
  }
}

/** 班次重叠检测（同一 scopeId）：重叠即失败，不允许静默合并 */
export function detectOccurrenceOverlaps(
  occurrences: readonly ShiftOccurrence[],
): { occurrenceIds: readonly string[]; scopeId: string; reason: string }[] {
  const conflicts: { occurrenceIds: readonly string[]; scopeId: string; reason: string }[] = []
  const byScope = new Map<string, ShiftOccurrence[]>()
  for (const occurrence of occurrences) {
    const list = byScope.get(occurrence.scopeId) ?? []
    list.push(occurrence)
    byScope.set(occurrence.scopeId, list)
  }
  for (const [scopeId, list] of byScope) {
    const sorted = [...list].sort((a, b) => a.startAt - b.startAt)
    for (let i = 1; i < sorted.length; i += 1) {
      const previous = sorted[i - 1]
      const current = sorted[i]
      if (current.startAt < previous.endAt) {
        conflicts.push({
          occurrenceIds: [previous.occurrenceId, current.occurrenceId],
          scopeId,
          reason: `班次区间重叠：[${previous.startAt}, ${previous.endAt}) 与 [${current.startAt}, ${current.endAt})`,
        })
      }
    }
  }
  return conflicts
}

/** 计划停机重叠检测（同一 scopeId） */
export function detectPlannedStopOverlaps(
  stops: readonly PlannedStop[],
): { stopIds: readonly string[]; scopeId: string; reason: string }[] {
  const conflicts: { stopIds: readonly string[]; scopeId: string; reason: string }[] = []
  const byScope = new Map<string, PlannedStop[]>()
  for (const stop of stops) {
    const list = byScope.get(stop.scopeId) ?? []
    list.push(stop)
    byScope.set(stop.scopeId, list)
  }
  for (const [scopeId, list] of byScope) {
    const sorted = [...list].sort((a, b) => a.fromAt - b.fromAt)
    for (let i = 1; i < sorted.length; i += 1) {
      const previous = sorted[i - 1]
      const current = sorted[i]
      if (current.fromAt < previous.toAt) {
        conflicts.push({
          stopIds: [previous.stopId, current.stopId],
          scopeId,
          reason: `计划停机重叠：[${previous.fromAt}, ${previous.toAt}) 与 [${current.fromAt}, ${current.toAt})`,
        })
      }
    }
  }
  return conflicts
}

function subtract(
  segments: readonly { from: number; to: number }[],
  cuts: readonly { from: number; to: number }[],
): { from: number; to: number }[] {
  let current = [...segments]
  for (const cut of cuts) {
    const next: { from: number; to: number }[] = []
    for (const segment of current) {
      if (cut.to <= segment.from || cut.from >= segment.to) {
        next.push(segment)
        continue
      }
      if (cut.from > segment.from) next.push({ from: segment.from, to: cut.from })
      if (cut.to < segment.to) next.push({ from: cut.to, to: segment.to })
    }
    current = next
  }
  return current.filter((segment) => segment.to > segment.from)
}

/**
 * 计划生产时间 = 班次区间（裁剪到窗口）− 休息 − 计划停机。
 * 未确认的计划停机**不扣除**（也不得当作已批准计划时间）。
 */
export function plannedProduction(input: {
  window: { from: number; to: number }
  occurrences: readonly ShiftOccurrence[]
  plannedStops: readonly PlannedStop[]
  scopeId: string
}): PlannedProductionResult {
  const diagnostics: { code: string; at: number; message: string }[] = []

  // F02：同一作用域内班次重叠 → 拒绝累计（否则可能出现"计划生产时间 > 查询窗口"）
  const scopeOccurrences = input.occurrences.filter((occurrence) => occurrence.scopeId === input.scopeId)
  const overlaps = detectOccurrenceOverlaps(scopeOccurrences)
  if (overlaps.length > 0) {
    for (const overlap of overlaps) {
      diagnostics.push({
        code: 'SHIFT_OVERLAP',
        at: input.window.from,
        message: `${overlap.reason}；计划生产时间不可计算（不得静默累计重叠班次）`,
      })
    }
    return {
      computable: false,
      plannedProductionMs: 0,
      segments: [],
      excluded: { breaks: [], plannedStops: [] },
      diagnostics,
    }
  }

  // 非法休息（不在班次内）只报告，不参与扣除
  for (const occurrence of scopeOccurrences) {
    for (const invalid of occurrence.invalidBreaks) {
      diagnostics.push({
        code: 'INVALID_BREAK_OUTSIDE_SHIFT',
        at: occurrence.startAt,
        message: `班次 ${occurrence.occurrenceId}：${invalid.reason}；该休息不参与扣除`,
      })
    }
  }

  const shifts = input.occurrences
    .filter((occurrence) => occurrence.scopeId === input.scopeId)
    .map((occurrence) => ({
      from: Math.max(occurrence.startAt, input.window.from),
      to: Math.min(occurrence.endAt, input.window.to),
    }))
    .filter((segment) => segment.to > segment.from)

  const breakCuts = input.occurrences
    .filter((occurrence) => occurrence.scopeId === input.scopeId)
    .flatMap((occurrence) => occurrence.breaks)
    .map((item) => ({ from: Math.max(item.from, input.window.from), to: Math.min(item.to, input.window.to) }))
    .filter((segment) => segment.to > segment.from)

  const confirmedStops = input.plannedStops
    .filter((stop) => stop.scopeId === input.scopeId && stop.confirmed)
    .map((stop) => ({
      stopId: stop.stopId,
      from: Math.max(stop.fromAt, input.window.from),
      to: Math.min(stop.toAt, input.window.to),
    }))
    .filter((stop) => stop.to > stop.from)

  const unconfirmed = input.plannedStops.filter((stop) => stop.scopeId === input.scopeId && !stop.confirmed)
  if (unconfirmed.length > 0) {
    diagnostics.push({
      code: 'PLANNED_STOP_UNCONFIRMED',
      at: unconfirmed[0].fromAt,
      message: `${unconfirmed.length} 条未确认计划停机不参与扣除`,
    })
  }

  const afterBreaks = subtract(shifts, breakCuts)
  const segments = subtract(afterBreaks, confirmedStops)

  const plannedProductionMs = segments.reduce((sum, segment) => sum + (segment.to - segment.from), 0)
  if (plannedProductionMs === 0) {
    diagnostics.push({
      code: 'PLANNED_TIME_ZERO',
      at: input.window.from,
      message: '窗口内无有效计划生产时间（缺班次或被完全扣除）；不得据此计算 Availability',
    })
  }

  return {
    computable: plannedProductionMs > 0,
    plannedProductionMs,
    segments,
    excluded: {
      breaks: breakCuts.map((cut) => ({ from: cut.from, to: cut.to, label: '休息' })),
      plannedStops: confirmedStops.map((stop) => ({ from: stop.from, to: stop.to, stopId: stop.stopId })),
    },
    diagnostics,
  }
}
