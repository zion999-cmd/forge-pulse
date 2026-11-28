import type { CycleRecord, EquipmentEvent, EquipmentRuntime, EventQuery } from './types'

/**
 * 事件 / 周期的查询过滤（纯函数）。
 * Provider 与页面共用同一实现，保证界面筛选、导出与接口语义一致。
 */
export function filterEvents(events: EquipmentEvent[], query: EventQuery): EquipmentEvent[] {
  const { equipmentIds, from, to, kinds, pointIds, qualities, limit } = query
  let result = events.filter((ev) => {
    if (equipmentIds?.length && !equipmentIds.includes(ev.equipmentId)) return false
    if (from != null && ev.ts < from) return false
    if (to != null && ev.ts > to) return false
    if (kinds?.length && !kinds.includes(ev.kind)) return false
    if (qualities?.length && !qualities.includes(ev.quality)) return false
    if (pointIds?.length && (ev.kind !== 'signal' || !pointIds.includes(ev.pointId))) return false
    return true
  })
  if (limit && result.length > limit) result = result.slice(result.length - limit)
  return result
}

export function filterCycles(runtimes: EquipmentRuntime[], query: EventQuery): CycleRecord[] {
  const { equipmentIds, from, to, cycleStatus } = query
  const all: CycleRecord[] = []
  for (const runtime of runtimes) {
    if (equipmentIds?.length && !equipmentIds.includes(runtime.config.id)) continue
    all.push(...runtime.cycles)
  }
  return all
    .filter((c) => {
      if (from != null && c.startAt < from) return false
      if (to != null && c.startAt > to) return false
      if (cycleStatus?.length && !cycleStatus.includes(c.status)) return false
      return true
    })
    .sort((a, b) => b.startAt - a.startAt)
}
