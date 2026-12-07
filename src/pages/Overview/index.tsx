import { useEffect, useMemo, useState } from 'react'
import { useSnapshot } from '../../app/store'
import { OeePanel, SourceBadges } from '../../components/business/BusinessPanels'
import { DataSourceChips } from '../../components/ui/DataSourceChips'
import { Link } from 'react-router-dom'
import { getConfigRuntime } from '../../services/liveApi'
import { useNow } from '../../hooks/useNow'
import { DeviceCard } from '../../components/DeviceCard'
import { phaseToneOf } from '../../services/tones'
import { Badge, DemoHint, Empty, Kpi, PageHeader, Panel, Segmented } from '../../components/ui'
import { Icon } from '../../components/Icon'
import { Chart } from '../../charts/Chart'
import { activityRatioOption, eventsTrendOption } from '../../charts/options'
import { TimelineList } from '../../components/equipment'
import { formatClockSpan, formatDuration, formatPercent, formatTime } from '../../services/format'
import { useProviderKind } from '../../app/store'
import type { TimelineEntry } from '../../models/types'

export function OverviewPage() {
  const snapshot = useSnapshot()
  const providerKind = useProviderKind()
  const equipmentIds = snapshot.equipment.map((entry) => entry.config.id)
  const [runtime, setRuntime] = useState<Awaited<ReturnType<typeof getConfigRuntime>>['data'] extends infer T ? (T extends { runtime: infer R } ? R : null) : null>(null)
  useEffect(() => {
    const token = localStorage.getItem('forgepulse.business.token') ?? ''
    if (!token) return
    void getConfigRuntime(token).then((result) => { if (result.ok) setRuntime(result.data?.runtime ?? null) })
  }, [])
  const now = useNow(500)
  const [feedFilter, setFeedFilter] = useState<'all' | 'anomaly'>('all')

  const equipment = snapshot.equipment
  const online = equipment.filter((e) => e.state.commStatus !== 'offline').length
  const total = equipment.length
  const events = equipment.reduce((a, e) => a + e.stats.signalEvents, 0)
  const cycles = equipment.reduce((a, e) => a + e.stats.cycles, 0)
  const anomalies = equipment.reduce((a, e) => a + e.stats.anomalies, 0)
  const goodQuality = equipment.filter((e) => e.state.quality === 'good').length
  const pressCycles = equipment
    .filter((e) => e.config.kind === 'press')
    .reduce((a, e) => a + e.stats.cycles, 0)
  const weldCycles = equipment
    .filter((e) => e.config.kind === 'welder')
    .reduce((a, e) => a + e.stats.cycles, 0)
  const windowStart = Math.min(...equipment.map((e) => e.stats.windowStart))

  const feed: TimelineEntry[] = useMemo(() => {
    const all = equipment.flatMap((e) =>
      e.timeline.map((t) => ({ ...t, id: `${e.config.id}-${t.id}`, title: `${e.config.shortName} · ${t.title}` })),
    )
    const filtered = feedFilter === 'anomaly' ? all.filter((t) => t.tone === 'danger' || t.tone === 'warn') : all
    return filtered.sort((a, b) => b.ts - a.ts).slice(0, 40)
  }, [equipment, feedFilter])

  const lastAnomaly = useMemo(() => {
    const all = equipment.flatMap((e) => e.anomalies)
    return all.sort((a, b) => b.ts - a.ts)[0]
  }, [equipment])

  const eventsOption = useMemo(() => eventsTrendOption(equipment), [equipment])
  // 5 分钟分桶窗口内是否真的有点：为空时显示明确空态，而不是画一张空白图
  const trendPoints = useMemo(
    () =>
      equipment.reduce(
        (total, runtime) =>
          total + runtime.trend.reduce((sum, point) => sum + (point.ts >= windowStart ? point.events : 0), 0),
        0,
      ),
    [equipment, windowStart],
  )
  const activityOption = useMemo(() => activityRatioOption(equipment), [equipment])

  return (
    <div className="space-y-4">
      <PageHeader
        title="设备总览"
        description="四台设备（压力机 01–03、对焊机 01）的采集在线状态、当前可识别动作、事件与周期统计。所有数值均由统一事件日志派生。"
        badge={<DataSourceChips dataSource={runtime?.dataSource ?? null} compact />}
        right={
          <div className="flex items-center gap-2 text-[11px] text-muted">
            <Icon name="clock" size={12} className="opacity-60" />
            观测窗口 {formatTime(windowStart)} – {formatTime(now)}
            <span className="mx-1 h-3 w-px bg-edge" />
            <span className="flex items-center gap-1.5 rounded-md border border-edge px-2 py-1">
              <span className="h-1.5 w-1.5 rounded-full bg-sky-400" />
              {snapshot.demo.scenarioLabel}
            </span>
          </div>
        }
      />

      <DemoHint>
        {providerKind === 'live'
          ? '本页面数据来自正式后端 API（Collector → 事件账本 → 派生），设备输入为软件模拟从站、协议为真实 Modbus TCP；未经现场验证，事件实际来源未持久化（UNKNOWN）。'
          : '本页面展示的是 Mock Provider 生成的模拟数据：压力机通过两个观测点（开始下压 / 到底-回位）识别动作，对焊机以焊弧检测有效区间计算焊接时长。'}
        压力机通过两个观测点识别动作、对焊机以焊弧有效区间计算焊接时长；运行率类指标按当前口径计算并已标注来源。
      </DemoHint>

      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <Kpi
          testId="kpi-online"
          label="采集在线设备"
          value={`${online}/${total}`}
          tone={online === total ? 'ok' : online > 0 ? 'warn' : 'danger'}
          hint={`通信中断/数据过期 ${total - online} 台 · Modbus TCP`}
          icon={<Icon name="link" size={14} />}
        />
        <Kpi
          testId="kpi-events"
          label="采集事件（数据库累计）"
          value={(snapshot.dbCounts?.signal_event ?? events).toLocaleString('zh-CN')}
          tone="accent"
          hint={`含历史；下拉缓冲 ${events.toLocaleString('zh-CN')}（观测窗口 ${formatClockSpan(now - windowStart)}）`}
          icon={<Icon name="signal" size={14} />}
        />
        <Kpi
          testId="kpi-cycles"
          label="识别周期（数据库累计）"
          value={(snapshot.dbCounts?.cycle_record ?? cycles).toLocaleString('zh-CN')}
          tone="info"
          hint={`压力机 ${pressCycles} · 对焊机 ${weldCycles}（观测窗口口径）`}
          icon={<Icon name="activity" size={14} />}
        />
        <Kpi
          testId="kpi-anomalies"
          label="采集异常"
          value={anomalies}
          tone={anomalies > 0 ? 'warn' : 'ok'}
          hint={lastAnomaly ? `最近 ${formatTime(lastAnomaly.ts)} · ${lastAnomaly.code}` : '暂未发现异常'}
          icon={<Icon name="alert" size={14} />}
        />
        <Kpi
          label="数据质量正常"
          value={`${goodQuality}/${total}`}
          tone={goodQuality === total ? 'ok' : 'warn'}
          hint="存疑 / 异常设备已单独标记"
          icon={<Icon name="shield" size={14} />}
        />
        <Kpi
          label="页面会话时长"
          value={formatClockSpan(now - (snapshot.demo.startedAt ?? now))}
          tone="muted"
          hint="页面会话时钟，非生产时间"
          icon={<Icon name="clock" size={14} />}
        />
      </div>

      <div className="grid grid-cols-1 gap-3 lg:grid-cols-2 xl:grid-cols-4">
        {equipment.map((runtime) => (
          <DeviceCard key={runtime.config.id} runtime={runtime} now={now} />
        ))}
      </div>

      <div className="grid grid-cols-1 gap-3 xl:grid-cols-12">
        <Panel
          className="xl:col-span-8"
          title="采集事件趋势"
          subtitle="按 5 分钟分桶统计各设备原始信号变化事件数（同一事件日志派生）"
          right={<Badge tone="muted">5 min / 桶</Badge>}
        >
          {trendPoints === 0 ? (
            <Empty data-testid="events-trend-empty">最近 30 分钟（6 个 5 分钟桶）内没有采集事件：图表不绘制推测曲线，也不补造数据。</Empty>
          ) : (
            <Chart option={eventsOption} height={252} />
          )}
        </Panel>

        <Panel
          className="xl:col-span-4"
          title="最近事件与异常"
          right={
            <Segmented
              value={feedFilter}
              onChange={setFeedFilter}
              options={[
                { value: 'all', label: '全部' },
                { value: 'anomaly', label: '仅异常' },
              ]}
            />
          }
          noBodyPad
        >
          <div className="max-h-[298px] overflow-y-auto px-4 py-3">
            {feed.length === 0 ? <Empty>暂时没有异常事件</Empty> : <TimelineList entries={feed} now={now} limit={14} dense />}
          </div>
        </Panel>
      </div>

      <div className="grid grid-cols-1 gap-3 xl:grid-cols-12">
        <Panel
          className="xl:col-span-5"
          title="设备活动时长占比"
          subtitle="口径：各设备按自身定义统计，未合并为统一工艺指标"
        >
          <Chart option={activityOption} height={190} />
          <div className="mt-2 grid grid-cols-2 gap-2 text-[10px] text-muted">
            <div className="rounded border border-edge/60 bg-base-850/40 px-2 py-1.5">
              压力机 = （下压 + 到底）时长 / 观测窗口
            </div>
            <div className="rounded border border-edge/60 bg-base-850/40 px-2 py-1.5">
              对焊机 = 焊弧有效时长 / 观测窗口
            </div>
          </div>
        </Panel>

        <Panel
          className="xl:col-span-7"
          title="设备状态对比"
          subtitle="主指标按设备类型分别统计：压力机为下压段耗时，对焊机为焊弧持续时间"
          noBodyPad
        >
          <div className="overflow-x-auto px-1 pb-2">
            <table className="w-full min-w-[680px] border-collapse">
              <thead>
                <tr>
                  <th className="table-head">设备</th>
                  <th className="table-head">当前阶段</th>
                  <th className="table-head">持续时长</th>
                  <th className="table-head">活动占比</th>
                  <th className="table-head">主指标均值</th>
                  <th className="table-head">周期</th>
                  <th className="table-head">异常</th>
                  <th className="table-head">数据质量</th>
                </tr>
              </thead>
              <tbody>
                {equipment.map((rt) => {
                  const dur = rt.state.phaseSince ? now - rt.state.phaseSince : 0
                  const tone = phaseToneOf(rt)
                  return (
                    <tr key={rt.config.id} className="transition hover:bg-white/[0.02]">
                      <td className="table-cell">
                        <div className="flex items-center gap-2">
                          <span className={`h-1.5 w-1.5 rounded-full ${tone === 'ok' ? 'bg-emerald-400' : tone === 'danger' ? 'bg-red-400' : tone === 'info' ? 'bg-sky-400' : 'bg-slate-500'}`} />
                          <span className="text-slate-200">{rt.config.shortName}</span>
                          <span className="mono text-[10px] text-muted">{rt.config.code}</span>
                        </div>
                      </td>
                      <td className="table-cell">
                        <Badge tone={tone}>{rt.state.commStatus === 'offline' ? '通信中断' : rt.state.phaseLabel}</Badge>
                      </td>
                      <td className="table-cell mono text-slate-400">
                        {rt.state.phase === 'idle' ? `待机 ${formatDuration(dur)}` : formatDuration(dur)}
                      </td>
                      <td className="table-cell mono">{formatPercent(rt.stats.activityRatioDemo)}</td>
                      <td className="table-cell mono">
                        {formatDuration(rt.stats.metricAvg)}
                        <span className="ml-1 text-[10px] text-muted">
                          {rt.config.kind === 'press' ? '下压段' : '焊弧'}
                        </span>
                      </td>
                      <td className="table-cell mono">{rt.stats.cycles}</td>
                      <td className="table-cell mono">
                        <span className={rt.stats.anomalies > 0 ? 'text-amber-400' : 'text-slate-400'}>{rt.stats.anomalies}</span>
                      </td>
                      <td className="table-cell">
                        <Badge tone={rt.state.quality === 'good' ? 'ok' : rt.state.quality === 'uncertain' ? 'warn' : 'danger'}>
                          {rt.state.quality === 'good' ? '正常' : rt.state.quality === 'uncertain' ? '存疑' : '异常'}
                        </Badge>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </Panel>
      </div>
      <div className="mt-4">
        <SourceBadges runtime={runtime} providerKind={snapshot.mode === 'live' ? 'live' : 'mock'} />
      </div>
      <div className="mt-4">
        <OeePanel equipmentIds={equipmentIds} />
        {/* 总览只做运行监控与业务摘要；生产写操作（事实录入 / 周期确认 / 正式产量）统一在「生产业务」工作区 */}
        <div className="mt-3 rounded-xl border border-edge bg-base-800/50 px-4 py-3 text-[12px] text-muted" data-testid="overview-production-link">
          生产数据录入与周期确认已统一收口到「生产业务」工作区：
          <Link className="ml-1 text-accent-soft hover:underline" to="/production">前往生产业务 →</Link>
          <div className="mt-1 text-[11px] text-muted/80">
            总览仅展示运行状态、事件/周期统计与最近一次正式 OEE 评价；此处不提供任何写操作入口。
          </div>
        </div>
      </div>
    </div>
  )
}
