import type { EChartsCoreOption } from 'echarts/core'
import type { CycleRecord, EquipmentRuntime } from '../models/types'
import { formatSeconds, formatTime } from '../services/format'

export const DEVICE_COLORS: Record<string, string> = {
  press01: '#3B82F6',
  press02: '#22D3EE',
  press03: '#8B5CF6',
  welder01: '#F59E0B',
}

export function deviceColor(id: string, index = 0): string {
  return DEVICE_COLORS[id] ?? ['#3B82F6', '#22D3EE', '#8B5CF6', '#F59E0B', '#10B981'][index % 5]
}

export const axisLabel = { color: '#7C8AA5', fontSize: 10 }
export const axisLine = { lineStyle: { color: 'rgba(120,160,220,0.2)' } }
export const splitLine = { lineStyle: { color: 'rgba(120,160,220,0.08)' } }

export const baseTooltip = (trigger: 'axis' | 'item' = 'axis') => ({
  trigger,
  backgroundColor: 'rgba(10,16,28,0.96)',
  borderColor: 'rgba(120,160,220,0.28)',
  borderWidth: 1,
  padding: [8, 11],
  textStyle: { color: '#DCE6F5', fontSize: 11 },
  axisPointer: {
    type: 'line' as const,
    lineStyle: { color: 'rgba(120,160,220,0.35)', type: 'dashed' as const },
  },
  extraCssText: 'box-shadow: 0 12px 30px -12px rgba(0,0,0,0.9); border-radius: 8px;',
})

export const timeAxis = {
  type: 'time' as const,
  axisLabel: { ...axisLabel, formatter: (v: number) => formatTime(v).slice(0, 5) },
  axisLine,
  splitLine: { show: false },
  axisTick: { show: false },
}

export const valueAxis = (name?: string) => ({
  type: 'value' as const,
  name,
  nameTextStyle: { color: '#7C8AA5', fontSize: 10, padding: [0, 0, 4, 0] },
  axisLabel: { ...axisLabel },
  axisLine: { show: false },
  splitLine,
})

/** 总览：各设备每 5 分钟采集事件数 */
export function eventsTrendOption(runtimes: EquipmentRuntime[]): EChartsCoreOption {
  const series = runtimes.map((r, idx) => ({
    name: r.config.shortName,
    type: 'line' as const,
    smooth: true,
    symbol: 'none',
    lineStyle: { width: 1.8, color: deviceColor(r.config.id, idx) },
    itemStyle: { color: deviceColor(r.config.id, idx) },
    areaStyle: {
      color: {
        type: 'linear' as const,
        x: 0,
        y: 0,
        x2: 0,
        y2: 1,
        colorStops: [
          { offset: 0, color: `${deviceColor(r.config.id, idx)}33` },
          { offset: 1, color: `${deviceColor(r.config.id, idx)}00` },
        ],
      },
    },
    data: r.trend.map((p) => [p.ts, p.events]),
  }))
  return {
    tooltip: baseTooltip('axis'),
    legend: {
      top: 0,
      right: 0,
      itemWidth: 8,
      itemHeight: 8,
      icon: 'circle',
      textStyle: { color: '#93A3BD', fontSize: 10.5 },
    },
    grid: { left: 8, right: 14, top: 28, bottom: 6, outerBoundsMode: 'same', outerBoundsContain: 'axisLabel' },
    xAxis: timeAxis,
    yAxis: valueAxis('事件数'),
    series,
  }
}

/** 总览：活动时长占比（各设备按自身定义） */
export function activityRatioOption(runtimes: EquipmentRuntime[]): EChartsCoreOption {
  return {
    tooltip: {
      ...baseTooltip('item'),
      formatter: (p: unknown) => {
        const item = p as { name: string; value: number; dataIndex: number }
        const rt = runtimes[item.dataIndex]
        const label =
          rt.config.kind === 'press' ? '下压 + 到底时长' : rt.config.kind === 'welder' ? '焊弧有效时长' : '无工艺指标（规则未配置）'
        return `${item.name}<br/><b>${(item.value * 100).toFixed(1)}%</b><br/>口径：${label} / 观测窗口`
      },
    },
    grid: { left: 8, right: 40, top: 8, bottom: 6, outerBoundsMode: 'same', outerBoundsContain: 'axisLabel' },
    xAxis: {
      type: 'value',
      max: 100,
      axisLabel: { ...axisLabel, formatter: '{value}%' },
      splitLine,
      axisLine: { show: false },
    },
    yAxis: {
      type: 'category',
      data: runtimes.map((r) => r.config.shortName),
      axisLabel: { color: '#93A3BD', fontSize: 11 },
      axisLine: { show: false },
      axisTick: { show: false },
    },
    series: [
      {
        type: 'bar',
        barWidth: 12,
        showBackground: true,
        backgroundStyle: { color: 'rgba(120,160,220,0.06)', borderRadius: 6 },
        itemStyle: {
          borderRadius: 6,
          color: (p: { dataIndex: number }) => deviceColor(runtimes[p.dataIndex].config.id, p.dataIndex),
        },
        label: {
          show: true,
          position: 'right',
          formatter: (p: { value: number }) => `${p.value.toFixed(1)}%`,
          color: '#93A3BD',
          fontSize: 10,
        },
        data: runtimes.map((r) => Number(((r.stats.activityRatioDemo ?? 0) * 100).toFixed(1))),
      },
    ],
  }
}

/** 详情：周期主指标趋势 */
export function cycleDurationOption(runtime: EquipmentRuntime): EChartsCoreOption {
  const cycles = [...runtime.cycles].sort((a, b) => a.startAt - b.startAt)
  const isWelder = runtime.config.kind === 'welder'
  const normal = cycles.filter((c) => c.status === 'ok')
  const abnormal = cycles.filter((c) => c.status !== 'ok')
  const values = cycles.map((c) => c.metric.valueMs)
  const avg = values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0
  const threshold =
    runtime.rule.type === 'press'
      ? [runtime.rule.minActionMs, runtime.rule.maxActionMs]
      : runtime.rule.type === 'welder'
        ? [runtime.rule.minArcMs, runtime.rule.maxArcMs]
        : [0, 1]

  return {
    tooltip: {
      ...baseTooltip('axis'),
      valueFormatter: (v: unknown) => formatSeconds(Number(v)),
    },
    grid: { left: 8, right: 16, top: 22, bottom: 6, outerBoundsMode: 'same', outerBoundsContain: 'axisLabel' },
    xAxis: timeAxis,
    yAxis: {
      ...valueAxis('ms'),
      axisLabel: { ...axisLabel, formatter: (v: number) => `${Math.round(v)}` },
    },
    series: [
      {
        name:
          runtime.config.kind === 'press'
            ? '下压段耗时'
            : runtime.config.kind === 'welder'
              ? '焊弧持续时间'
              : '未定义指标',
        type: 'line',
        smooth: false,
        symbol: 'circle',
        symbolSize: 3.5,
        lineStyle: { width: 1.4, color: isWelder ? '#F59E0B' : '#3B82F6' },
        itemStyle: { color: isWelder ? '#F59E0B' : '#3B82F6' },
        data: normal.map((c) => [c.startAt, Math.round(c.metric.valueMs)]),
        markLine: {
          silent: true,
          symbol: 'none',
          label: { color: '#7C8AA5', fontSize: 9, position: 'insideEndTop' },
          data: [
            { yAxis: Math.round(avg), name: '平均', lineStyle: { color: 'rgba(34,211,238,0.6)', type: 'dashed' } },
            { yAxis: threshold[1], name: '上限', lineStyle: { color: 'rgba(239,68,68,0.45)', type: 'dotted' } },
            { yAxis: threshold[0], name: '下限', lineStyle: { color: 'rgba(245,158,11,0.45)', type: 'dotted' } },
          ],
        },
      },
      {
        name: '异常周期',
        type: 'scatter',
        symbolSize: 7,
        itemStyle: { color: '#EF4444', borderColor: 'rgba(239,68,68,0.35)', borderWidth: 4 },
        data: abnormal.map((c) => [c.startAt, Math.round(c.metric.valueMs)]),
      },
    ],
  }
}

/** 历史：多设备指标趋势（按设备分别绘制，不合并含义） */
export function historyMetricOption(runtimes: EquipmentRuntime[], cycles: CycleRecord[]): EChartsCoreOption {
  const series = runtimes.map((r, idx) => {
    const own = cycles
      .filter((c) => c.equipmentId === r.config.id)
      .sort((a, b) => a.startAt - b.startAt)
    return {
      name: `${r.config.shortName} · ${r.config.kind === 'press' ? '下压段' : r.config.kind === 'welder' ? '焊弧' : '无规则'}`,
      type: 'line' as const,
      smooth: true,
      symbol: 'none',
      lineStyle: { width: 1.6, color: deviceColor(r.config.id, idx) },
      itemStyle: { color: deviceColor(r.config.id, idx) },
      data: own.map((c) => [c.startAt, Math.round(c.metric.valueMs)]),
    }
  })
  return {
    tooltip: {
      ...baseTooltip('axis'),
      valueFormatter: (v: unknown) => formatSeconds(Number(v)),
    },
    legend: {
      top: 0,
      right: 0,
      itemWidth: 8,
      itemHeight: 8,
      icon: 'circle',
      textStyle: { color: '#93A3BD', fontSize: 10.5 },
    },
    grid: { left: 8, right: 16, top: 30, bottom: 6, outerBoundsMode: 'same', outerBoundsContain: 'axisLabel' },
    xAxis: timeAxis,
    yAxis: valueAxis('ms'),
    series,
  }
}
