import type { CycleRecord, EquipmentEvent } from '../models/types'
import { EVENT_KIND_LABEL, QUALITY_LABEL, CYCLE_STATUS_LABEL } from './stats'
import { formatDateTime, formatTimeMs } from './format'

const BOM = '\uFEFF'

function escapeCell(value: unknown): string {
  const s = value == null ? '' : String(value)
  if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`
  return s
}

export function toCsv(headers: string[], rows: (string | number | null | undefined)[][]): string {
  const lines = [headers.map(escapeCell).join(',')]
  for (const row of rows) lines.push(row.map(escapeCell).join(','))
  return BOM + lines.join('\r\n') + '\r\n'
}

export function eventsToCsv(
  events: EquipmentEvent[],
  equipmentName: (id: string) => string,
  pointName: (id: string) => string,
): string {
  const headers = ['时间', '设备ID', '设备名称', '事件类型', '通道', '点位', '事件内容', '电平', '边沿', '数据质量', '数据来源', '事件ID']
  const rows = events.map((ev) => {
    const base = [
      formatDateTime(ev.ts),
      ev.equipmentId,
      equipmentName(ev.equipmentId),
      EVENT_KIND_LABEL[ev.kind],
    ]
    const extra: (string | number)[] = []
    if (ev.kind === 'signal') {
      extra.push(ev.channel, pointName(ev.pointId), `${pointName(ev.pointId)} → ${ev.level === 1 ? '高' : '低'}`, ev.level, ev.edge === 'rising' ? '上升沿' : '下降沿')
    } else if (ev.kind === 'anomaly') {
      extra.push('', '', `${ev.code} ${ev.message}`, '', '')
    } else if (ev.kind === 'comm') {
      extra.push('', '', `${ev.status} ${ev.detail}`, '', ev.latencyMs != null ? `${ev.latencyMs}ms` : '')
    } else if (ev.kind === 'info') {
      extra.push('', '', ev.message, '', '')
    } else if (ev.kind === 'cycle') {
      extra.push('', '', `${ev.cycleId} ${ev.durationMs}ms`, '', '')
    } else {
      extra.push('', '', `${ev.phase} ${ev.action}`, '', '')
    }
    return [...base, ...extra, QUALITY_LABEL[ev.quality], ev.source === 'mock' ? '模拟数据' : '在线采集', ev.id]
  })
  return toCsv(headers, rows)
}

export function cyclesToCsv(cycles: CycleRecord[], equipmentName: (id: string) => string): string {
  const headers = [
    '设备ID',
    '设备名称',
    '设备类型',
    '周期序号',
    '开始时间',
    '结束时间',
    '主指标',
    '主指标耗时(ms)',
    '周期总时长(ms)',
    '状态',
    '数据质量',
    '备注',
    '分段明细',
  ]
  const rows = cycles.map((c) => [
    c.equipmentId,
    equipmentName(c.equipmentId),
    c.kind === 'press' ? '压力机' : '对焊机',
    c.seq,
    formatDateTime(c.startAt),
    formatDateTime(c.endAt),
    c.metric.label,
    Math.round(c.metric.valueMs),
    Math.round(c.totalMs),
    CYCLE_STATUS_LABEL[c.status],
    QUALITY_LABEL[c.quality],
    c.statusNote ?? '',
    c.segments.map((s) => `${s.label} ${Math.round(s.durationMs)}ms`).join(' | '),
  ])
  return toCsv(headers, rows)
}

export function downloadCsv(filename: string, content: string): void {
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function csvTimestamp(ts = Date.now()): string {
  const d = new Date(ts)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

export function formatEventTime(ts: number): string {
  return formatTimeMs(ts)
}
