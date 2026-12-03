import { useEffect, useRef } from 'react'
import * as echarts from 'echarts/core'
import { BarChart, LineChart, ScatterChart } from 'echarts/charts'
import {
  DataZoomComponent,
  GridComponent,
  LegendComponent,
  MarkAreaComponent,
  MarkLineComponent,
  MarkPointComponent,
  TooltipComponent,
} from 'echarts/components'
import { CanvasRenderer } from 'echarts/renderers'
import type { EChartsCoreOption } from 'echarts/core'

echarts.use([
  LineChart,
  BarChart,
  ScatterChart,
  GridComponent,
  TooltipComponent,
  LegendComponent,
  MarkLineComponent,
  MarkAreaComponent,
  MarkPointComponent,
  DataZoomComponent,
  CanvasRenderer,
])

interface ChartProps {
  option: EChartsCoreOption
  height?: number | string
  className?: string
}

export function Chart({ option, height = 240, className }: ChartProps) {
  const holder = useRef<HTMLDivElement>(null)
  const instance = useRef<echarts.ECharts | null>(null)

  useEffect(() => {
    if (!holder.current) return
    const chart = echarts.init(holder.current, undefined, { renderer: 'canvas' })
    instance.current = chart
    const observer = new ResizeObserver(() => chart.resize())
    observer.observe(holder.current)
    return () => {
      observer.disconnect()
      chart.dispose()
      instance.current = null
    }
  }, [])

  useEffect(() => {
    // 图表选项来自后端数据；个别空/退化数据不应让整页崩溃（记录并降级展示）
    try {
      instance.current?.setOption(option, true)
    } catch (err) {
      console.warn('[chart] setOption failed（已降级，不影响页面其他区域）', err)
    }
  }, [option])

  return <div ref={holder} className={className} style={{ height, width: '100%' }} />
}
