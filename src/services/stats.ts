import type { CycleRecord, CycleStatus, DataQuality, EquipmentEvent, EquipmentKind, PhaseId } from '../models/types'

export interface Summary {
  count: number
  avg: number | null
  min: number | null
  max: number | null
}

export function summarize(values: number[]): Summary {
  if (values.length === 0) return { count: 0, avg: null, min: null, max: null }
  let min = Infinity
  let max = -Infinity
  let sum = 0
  for (const v of values) {
    sum += v
    if (v < min) min = v
    if (v > max) max = v
  }
  return { count: values.length, avg: sum / values.length, min, max }
}

export function cycleMetricSummary(cycles: CycleRecord[], equipmentId?: string): Summary {
  const filtered = equipmentId ? cycles.filter((c) => c.equipmentId === equipmentId) : cycles
  return summarize(filtered.map((c) => c.metric.valueMs))
}

export function metricLabel(kind: EquipmentKind): string {
  if (kind === 'press') return '下压段耗时'
  if (kind === 'welder') return '焊弧持续时间'
  return '未定义指标'
}

/** 类别中文名（含未分类，避免把未知设备显示成焊机） */
export function equipmentKindLabel(kind: EquipmentKind): string {
  if (kind === 'press') return '压力机'
  if (kind === 'welder') return '对焊机'
  return '未分类设备'
}

export function metricUnit(_kind: EquipmentKind): string {
  return 'ms'
}

export const EVENT_KIND_LABEL: Record<EquipmentEvent['kind'], string> = {
  signal: '信号变化',
  phase: '阶段变化',
  cycle: '周期完成',
  comm: '通信事件',
  anomaly: '异常事件',
  info: '系统消息',
}

export const QUALITY_LABEL: Record<DataQuality, string> = {
  good: '正常',
  uncertain: '存疑',
  bad: '异常',
}

export const QUALITY_TONE: Record<DataQuality, 'ok' | 'warn' | 'danger'> = {
  good: 'ok',
  uncertain: 'warn',
  bad: 'danger',
}

export const CYCLE_STATUS_LABEL: Record<CycleStatus, string> = {
  ok: '正常',
  anomaly: '时长异常',
  incomplete: '动作不完整',
}

export const PHASE_TONE: Record<PhaseId, 'ok' | 'warn' | 'danger' | 'info' | 'muted'> = {
  idle: 'muted',
  pressing: 'info',
  returning: 'info',
  bottom: 'ok',
  'arc-active': 'ok',
  unknown: 'danger',
}

export function eventTone(ev: EquipmentEvent): 'ok' | 'warn' | 'danger' | 'info' | 'muted' {
  if (ev.kind === 'anomaly') return ev.severity === 'error' ? 'danger' : 'warn'
  if (ev.kind === 'comm') return ev.status === 'offline' ? 'danger' : ev.status === 'degraded' ? 'warn' : 'ok'
  if (ev.quality === 'bad') return 'danger'
  if (ev.quality === 'uncertain') return 'warn'
  if (ev.kind === 'signal') return ev.level === 1 ? 'info' : 'muted'
  return 'muted'
}

export function eventTitle(ev: EquipmentEvent, pointName: (id: string) => string): string {
  switch (ev.kind) {
    case 'signal':
      return `${ev.channel} ${pointName(ev.pointId)} → ${ev.level === 1 ? '高电平' : '低电平'}`
    case 'anomaly':
      return ev.message
    case 'comm':
      return ev.status === 'offline' ? '通信中断' : ev.status === 'degraded' ? '通信质量下降' : '通信恢复'
    case 'info':
      return ev.message
    case 'cycle':
      return `周期 ${ev.cycleId} 完成`
    case 'phase':
      return `阶段变化：${ev.phase}`
  }
}
