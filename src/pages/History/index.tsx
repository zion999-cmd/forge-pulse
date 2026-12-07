import { useMemo, useState, type ReactNode } from 'react'
import { useSnapshot } from '../../app/store'
import { FactPanel, OeePanel } from '../../components/business/BusinessPanels'
import { useNow } from '../../hooks/useNow'
import { DataSourceChips } from '../../components/ui/DataSourceChips'
import { useConfigRuntime } from '../../app/configRuntime'
import { Badge, Empty, Kpi, PageHeader, Panel, type Tone } from '../../components/ui'
import { Icon } from '../../components/Icon'
import { Chart } from '../../charts/Chart'
import { historyMetricOption } from '../../charts/options'
import { formatDateTime, formatDuration, formatInt, formatTime, toLocalInputValue } from '../../services/format'
import { CYCLE_STATUS_LABEL, EVENT_KIND_LABEL, QUALITY_LABEL, QUALITY_TONE } from '../../services/stats'
import { csvTimestamp, cyclesToCsv, downloadCsv, eventsToCsv } from '../../services/csv'
import { filterCycles, filterEvents } from '../../models/query'
import type { CycleStatus, DataQuality, EquipmentEvent, EventQuery } from '../../models/types'

type RangeKey = '15m' | '30m' | '1h' | 'all' | 'custom'
type Tab = 'events' | 'cycles' | 'anomalies'
const PAGE_SIZE = 20

const RANGE_MS: Record<'15m' | '30m' | '1h', number> = {
  '15m': 15 * 60_000,
  '30m': 30 * 60_000,
  '1h': 60 * 60_000,
}

const EVENT_KINDS: EquipmentEvent['kind'][] = ['signal', 'cycle', 'anomaly', 'comm', 'info']

function toggle<T>(list: T[], value: T): T[] {
  return list.includes(value) ? list.filter((v) => v !== value) : [...list, value]
}

function FilterChip({
  active,
  children,
  onClick,
  tone = 'accent',
}: {
  active: boolean
  children: ReactNode
  onClick: () => void
  tone?: Tone
}) {
  const activeCls =
    tone === 'warn'
      ? 'border-amber-500/45 bg-amber-500/15 text-amber-200'
      : tone === 'danger'
        ? 'border-red-500/45 bg-red-500/15 text-red-200'
        : 'border-accent/50 bg-accent/15 text-white'
  return (
    <button
      type="button"
      onClick={onClick}
      className={`rounded-md border px-2 py-[3px] text-[11px] transition ${
        active ? activeCls : 'border-edge text-muted hover:border-edge-strong hover:text-slate-200'
      }`}
    >
      {children}
    </button>
  )
}

export function HistoryPage() {
  const snapshot = useSnapshot()
  const now = useNow(1000)

  const configRuntime = useConfigRuntime()
  const [deviceIds, setDeviceIds] = useState<string[]>([])
  const [range, setRange] = useState<RangeKey>('1h')
  const [customFrom, setCustomFrom] = useState(() => toLocalInputValue(Date.now() - 30 * 60_000))
  const [customTo, setCustomTo] = useState(() => toLocalInputValue(Date.now()))
  const [kinds, setKinds] = useState<EquipmentEvent['kind'][]>([])
  const [qualities, setQualities] = useState<DataQuality[]>([])
  const [statuses, setStatuses] = useState<CycleStatus[]>([])
  const [tab, setTab] = useState<Tab>('events')
  const [page, setPage] = useState(0)

  const windowStart =
    snapshot.equipment.length === 0
      ? Date.now() - 3_600_000
      : Math.min(...snapshot.equipment.map((e) => e.stats.windowStart))
  const anchor = snapshot.generatedAt

  const { from, to } = useMemo(() => {
    if (range === 'all') return { from: windowStart, to: anchor }
    if (range === 'custom') {
      const f = new Date(customFrom).getTime()
      const t = new Date(customTo).getTime()
      return { from: Number.isFinite(f) ? f : windowStart, to: Number.isFinite(t) ? t : anchor }
    }
    return { from: anchor - RANGE_MS[range], to: anchor }
  }, [range, customFrom, customTo, windowStart, anchor])

  const selectedRuntimes = useMemo(
    () => snapshot.equipment.filter((e) => deviceIds.length === 0 || deviceIds.includes(e.config.id)),
    [snapshot.equipment, deviceIds],
  )

  const query: EventQuery = useMemo(
    () => ({
      equipmentIds: deviceIds.length ? deviceIds : undefined,
      from,
      to,
      kinds: kinds.length ? kinds : undefined,
      qualities: qualities.length ? qualities : undefined,
    }),
    [deviceIds, from, to, kinds, qualities],
  )

  const events = useMemo(() => [...filterEvents(snapshot.events, query)].reverse(), [snapshot, query])

  const cycles = useMemo(
    () =>
      filterCycles(snapshot.equipment, {
        equipmentIds: deviceIds.length ? deviceIds : undefined,
        from,
        to,
        cycleStatus: statuses.length ? statuses : undefined,
      }),
    [snapshot, deviceIds, from, to, statuses],
  )

  const anomalies = useMemo(() => {
    const list = selectedRuntimes.flatMap((r) =>
      r.anomalies
        .filter((a) => a.ts >= from && a.ts <= to)
        .map((a) => ({ ...a, equipmentName: r.config.shortName, kind: r.config.kind })),
    )
    return list.sort((a, b) => b.ts - a.ts)
  }, [selectedRuntimes, from, to])

  const perDevice = useMemo(
    () =>
      selectedRuntimes.map((rt) => {
        const own = cycles.filter((c) => c.equipmentId === rt.config.id)
        const values = own.map((c) => c.metric.valueMs)
        return {
          runtime: rt,
          count: own.length,
          avg: values.length ? values.reduce((a, b) => a + b, 0) / values.length : null,
          min: values.length ? Math.min(...values) : null,
          max: values.length ? Math.max(...values) : null,
          anomalies: own.filter((c) => c.status !== 'ok').length,
        }
      }),
    [selectedRuntimes, cycles],
  )

  const chartOption = useMemo(() => historyMetricOption(selectedRuntimes, cycles), [selectedRuntimes, cycles])

  const resetFilters = () => {
    setDeviceIds([])
    setRange('1h')
    setKinds([])
    setQualities([])
    setStatuses([])
    setTab('events')
    setPage(0)
  }

  const totalPages = Math.max(1, Math.ceil((tab === 'events' ? events.length : tab === 'cycles' ? cycles.length : anomalies.length) / PAGE_SIZE))
  const safePage = Math.min(page, totalPages - 1)
  const slice = <T,>(list: T[]): T[] => list.slice(safePage * PAGE_SIZE, safePage * PAGE_SIZE + PAGE_SIZE)

  const equipmentName = (id: string) => snapshot.equipment.find((e) => e.config.id === id)?.config.shortName ?? id
  const pointName = (id: string) => {
    for (const rt of snapshot.equipment) {
      const p = rt.points.find((x) => x.id === id)
      if (p) return p.name
    }
    return id
  }

  const exportEvents = () => {
    const csv = eventsToCsv(events, equipmentName, pointName)
    downloadCsv(`采集事件_${csvTimestamp()}.csv`, csv)
  }
  const exportCycles = () => {
    const csv = cyclesToCsv(cycles, equipmentName)
    downloadCsv(`周期记录_${csvTimestamp()}.csv`, csv)
  }

  const rangeLabel =
    range === 'all' ? '全部观测窗口' : range === 'custom' ? '自定义区间' : range === '15m' ? '最近 15 分钟' : range === '30m' ? '最近 30 分钟' : '最近 1 小时'

  const qualityStats = useMemo(() => {
    const counter = { good: 0, uncertain: 0, bad: 0 }
    events.forEach((e) => {
      counter[e.quality] += 1
    })
    return counter
  }, [events])

  return (
    <div className="space-y-4">
      <PageHeader
        title="历史查询与分析"
        description="基于统一事件日志的原始信号、周期记录与异常查询，支持按设备 / 时间 / 事件类型 / 数据质量筛选并导出 CSV。"
        badge={<DataSourceChips dataSource={configRuntime.dataSource} compact />}
        right={
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" className="btn" onClick={exportEvents} disabled={events.length === 0}>
              <Icon name="download" size={13} />
              导出事件 CSV
            </button>
            <button type="button" className="btn btn-primary" onClick={exportCycles} disabled={cycles.length === 0}>
              <Icon name="download" size={13} />
              导出周期 CSV
            </button>
          </div>
        }
      />

      <Panel className="!p-0" noBodyPad>
        <div className="space-y-3 p-4">
          <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="label mr-1">设备</span>
              <FilterChip active={deviceIds.length === 0} onClick={() => { setDeviceIds([]); setPage(0) }}>
                全部设备
              </FilterChip>
              {snapshot.equipment.map((rt) => (
                <FilterChip
                  key={rt.config.id}
                  active={deviceIds.includes(rt.config.id)}
                  onClick={() => {
                    setDeviceIds((prev) => toggle(prev, rt.config.id))
                    setPage(0)
                  }}
                >
                  {rt.config.shortName}
                </FilterChip>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <span className="label mr-1">时间范围</span>
              {(['15m', '30m', '1h', 'all'] as RangeKey[]).map((key) => (
                <FilterChip
                  key={key}
                  active={range === key}
                  onClick={() => {
                    setRange(key)
                    setPage(0)
                  }}
                >
                  {key === '15m' ? '15 分钟' : key === '30m' ? '30 分钟' : key === '1h' ? '1 小时' : '全部'}
                </FilterChip>
              ))}
              <FilterChip active={range === 'custom'} onClick={() => setRange('custom')}>
                自定义
              </FilterChip>
              {range === 'custom' && (
                <span className="flex items-center gap-1.5">
                  <input
                    type="datetime-local"
                    className="field w-[172px]"
                    value={customFrom}
                    onChange={(e) => {
                      setCustomFrom(e.target.value)
                      setPage(0)
                    }}
                  />
                  <span className="text-[11px] text-muted">至</span>
                  <input
                    type="datetime-local"
                    className="field w-[172px]"
                    value={customTo}
                    onChange={(e) => {
                      setCustomTo(e.target.value)
                      setPage(0)
                    }}
                  />
                </span>
              )}
            </div>

            <div className="ml-auto flex items-center gap-2 text-[10.5px] text-muted">
              <Icon name="clock" size={11} />
              {formatDateTime(from)} — {formatDateTime(to)}
              <button type="button" className="btn h-6 !px-2 text-[10.5px]" onClick={resetFilters}>
                <Icon name="refresh" size={10} />
                重置
              </button>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-x-6 gap-y-2 border-t border-edge/60 pt-2.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="label mr-1">事件类型</span>
              {EVENT_KINDS.map((kind) => (
                <FilterChip
                  key={kind}
                  active={kinds.includes(kind)}
                  onClick={() => {
                    setKinds((prev) => toggle(prev, kind))
                    setPage(0)
                  }}
                >
                  {EVENT_KIND_LABEL[kind]}
                </FilterChip>
              ))}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="label mr-1">数据质量</span>
              {(['good', 'uncertain', 'bad'] as DataQuality[]).map((q) => (
                <FilterChip
                  key={q}
                  active={qualities.includes(q)}
                  tone={q === 'bad' ? 'danger' : q === 'uncertain' ? 'warn' : 'accent'}
                  onClick={() => {
                    setQualities((prev) => toggle(prev, q))
                    setPage(0)
                  }}
                >
                  {QUALITY_LABEL[q]}
                </FilterChip>
              ))}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="label mr-1">周期状态</span>
              {(['ok', 'anomaly', 'incomplete'] as CycleStatus[]).map((s) => (
                <FilterChip
                  key={s}
                  active={statuses.includes(s)}
                  tone={s === 'ok' ? 'accent' : 'warn'}
                  onClick={() => {
                    setStatuses((prev) => toggle(prev, s))
                    setPage(0)
                  }}
                >
                  {CYCLE_STATUS_LABEL[s]}
                </FilterChip>
              ))}
            </div>
          </div>
        </div>
      </Panel>

      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <Kpi label="筛选结果事件" value={formatInt(events.length)} hint={`${rangeLabel} · 原始信号与系统事件`} tone="accent" />
        <Kpi label="已识别周期" value={formatInt(cycles.length)} hint="已按设备类型分别统计" tone="info" />
        <Kpi label="异常记录" value={formatInt(anomalies.length)} tone={anomalies.length ? 'warn' : 'ok'} hint="周期规则 + 信号规则 + 注入" />
        <Kpi label="数据质量正常" value={formatInt(qualityStats.good)} hint={`存疑 ${qualityStats.uncertain} · 异常 ${qualityStats.bad}`} tone="ok" />
        <Kpi
          label="设备数"
          value={`${selectedRuntimes.length}`}
          hint={selectedRuntimes.map((r) => r.config.shortName).join('、') || '未选择'}
        />
        <Kpi label="观测窗口" value={rangeLabel} hint="模拟时间轴，非真实生产日期" />
      </div>

      <div className="grid grid-cols-1 gap-3 xl:grid-cols-12">
        <Panel
          className="xl:col-span-8"
          title="动作耗时历史趋势"
          subtitle="按设备分别绘制各自的主指标，不使用统一的工艺含义"
          right={<Badge tone="muted">压力机=下压段 · 对焊机=焊弧</Badge>}
        >
          <Chart option={chartOption} height={244} />
        </Panel>

        <Panel
          className="xl:col-span-4"
          title="统计汇总"
          subtitle="平均 / 最小 / 最大耗时按设备分别计算"
          noBodyPad
        >
          <div className="max-h-[276px] overflow-y-auto">
            {perDevice.length === 0 ? (
              <Empty>未选择设备</Empty>
            ) : (
              <table className="w-full border-collapse">
                <thead>
                  <tr>
                    <th className="table-head">设备 / 指标</th>
                    <th className="table-head">次数</th>
                    <th className="table-head">平均</th>
                    <th className="table-head">最小</th>
                    <th className="table-head">最大</th>
                  </tr>
                </thead>
                <tbody>
                  {perDevice.map((row) => (
                    <tr key={row.runtime.config.id}>
                      <td className="table-cell">
                        <div className="text-[11.5px] text-slate-200">{row.runtime.config.shortName}</div>
                        <div className="text-[10px] text-muted">
                          {row.runtime.config.kind === 'press'
                            ? '下压段耗时'
                            : row.runtime.config.kind === 'welder'
                              ? '焊弧持续时间'
                              : '未定义指标'}
                          {row.anomalies > 0 && <span className="ml-1 text-amber-400">· 异常 {row.anomalies}</span>}
                        </div>
                      </td>
                      <td className="table-cell mono">{row.count}</td>
                      <td className="table-cell mono">{formatDuration(row.avg)}</td>
                      <td className="table-cell mono">{formatDuration(row.min)}</td>
                      <td className="table-cell mono">{formatDuration(row.max)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </Panel>
      </div>

      <Panel
        noBodyPad
        title="明细数据"
        subtitle={`${rangeLabel} · ${formatTime(from)}–${formatTime(to)}`}
        right={
          <div className="inline-flex rounded-lg border border-edge bg-base-850/80 p-0.5">
            {([
              { key: 'events', label: `事件 ${events.length}` },
              { key: 'cycles', label: `周期 ${cycles.length}` },
              { key: 'anomalies', label: `异常 ${anomalies.length}` },
            ] as { key: Tab; label: string }[]).map((t) => (
              <button
                key={t.key}
                type="button"
                onClick={() => {
                  setTab(t.key)
                  setPage(0)
                }}
                className={`rounded-[6px] px-2.5 py-1 text-[11.5px] font-medium transition ${
                  tab === t.key ? 'bg-accent/20 text-white' : 'text-muted hover:text-slate-200'
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>
        }
      >
        <div className="overflow-x-auto">
          {tab === 'events' && (
            <table className="w-full min-w-[980px] border-collapse">
              <thead>
                <tr>
                  <th className="table-head">时间</th>
                  <th className="table-head">设备</th>
                  <th className="table-head">类型</th>
                  <th className="table-head">通道 / 代码</th>
                  <th className="table-head">内容</th>
                  <th className="table-head">数据质量</th>
                  <th className="table-head">来源</th>
                </tr>
              </thead>
              <tbody>
                {slice(events).map((ev) => (
                  <tr key={ev.id} data-testid="event-row" className="transition hover:bg-white/[0.02]">
                    <td className="table-cell mono">{formatDateTime(ev.ts)}</td>
                    <td className="table-cell">{equipmentName(ev.equipmentId)}</td>
                    <td className="table-cell">
                      <Badge tone={ev.kind === 'anomaly' ? 'warn' : ev.kind === 'comm' ? 'info' : 'muted'}>
                        {EVENT_KIND_LABEL[ev.kind]}
                      </Badge>
                    </td>
                    <td className="table-cell mono text-slate-400">
                      {ev.kind === 'signal' ? ev.channel : ev.kind === 'anomaly' ? ev.code : '—'}
                    </td>
                    <td className="table-cell max-w-[420px] truncate">
                      {ev.kind === 'signal' && (
                        <>
                          {pointName(ev.pointId)} → {ev.level === 1 ? '高电平' : '低电平'}
                          <span className="ml-1 text-[10px] text-muted">{ev.edge === 'rising' ? '↑' : '↓'}</span>
                        </>
                      )}
                      {ev.kind === 'anomaly' && ev.message}
                      {ev.kind === 'comm' && ev.detail}
                      {ev.kind === 'info' && ev.message}
                      {ev.kind === 'cycle' && `${ev.cycleId} · ${formatDuration(ev.durationMs)}`}
                      {ev.kind === 'phase' && `${ev.phase} ${ev.action}`}
                    </td>
                    <td className="table-cell">
                      <Badge tone={QUALITY_TONE[ev.quality]}>{QUALITY_LABEL[ev.quality]}</Badge>
                    </td>
                    <td className="table-cell text-[10.5px] text-muted">{ev.source === 'mock' ? '模拟' : '在线'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {tab === 'cycles' && (
            <table className="w-full min-w-[980px] border-collapse">
              <thead>
                <tr>
                  <th className="table-head">设备</th>
                  <th className="table-head">类型</th>
                  <th className="table-head">序号</th>
                  <th className="table-head">开始时间</th>
                  <th className="table-head">结束时间</th>
                  <th className="table-head">主指标</th>
                  <th className="table-head">耗时</th>
                  <th className="table-head">周期总时长</th>
                  <th className="table-head">状态</th>
                  <th className="table-head">质量</th>
                  <th className="table-head">备注</th>
                </tr>
              </thead>
              <tbody>
                {slice(cycles).map((c) => (
                  <tr key={c.id} data-testid="cycle-row" className="transition hover:bg-white/[0.02]">
                    <td className="table-cell">{equipmentName(c.equipmentId)}</td>
                    <td className="table-cell text-[10.5px] text-muted">
                      {c.kind === 'press' ? '压力机' : '对焊机'}
                    </td>
                    <td className="table-cell mono text-slate-400">#{c.seq}</td>
                    <td className="table-cell mono">{formatDateTime(c.startAt)}</td>
                    <td className="table-cell mono">{formatTime(c.endAt)}</td>
                    <td className="table-cell text-[11px] text-muted">{c.metric.label}</td>
                    <td className="table-cell mono font-medium text-slate-100">{formatDuration(c.metric.valueMs)}</td>
                    <td className="table-cell mono text-slate-400">{formatDuration(c.totalMs)}</td>
                    <td className="table-cell">
                      <Badge tone={c.status === 'ok' ? 'ok' : c.status === 'anomaly' ? 'warn' : 'danger'}>
                        {CYCLE_STATUS_LABEL[c.status]}
                      </Badge>
                    </td>
                    <td className="table-cell">
                      <Badge tone={QUALITY_TONE[c.quality]}>{QUALITY_LABEL[c.quality]}</Badge>
                    </td>
                    <td className="table-cell max-w-[220px] truncate text-[10.5px] text-muted">{c.statusNote ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {tab === 'anomalies' && (
            <table className="w-full min-w-[860px] border-collapse">
              <thead>
                <tr>
                  <th className="table-head">时间</th>
                  <th className="table-head">设备</th>
                  <th className="table-head">异常代码</th>
                  <th className="table-head">描述</th>
                  <th className="table-head">级别</th>
                  <th className="table-head">来源</th>
                </tr>
              </thead>
              <tbody>
                {slice(anomalies).map((a) => (
                  <tr key={a.id} data-testid="anomaly-row" className="transition hover:bg-white/[0.02]">
                    <td className="table-cell mono">{formatDateTime(a.ts)}</td>
                    <td className="table-cell">{a.equipmentName}</td>
                    <td className="table-cell mono text-amber-300/90">{a.code}</td>
                    <td className="table-cell">{a.message}</td>
                    <td className="table-cell">
                      <Badge tone={a.severity === 'error' ? 'danger' : 'warn'}>
                        {a.severity === 'error' ? '错误' : '警告'}
                      </Badge>
                    </td>
                    <td className="table-cell text-[10.5px] text-muted">
                      {a.source === 'cycle-rule' ? '周期规则' : a.source === 'signal-rule' ? '信号规则' : '演示注入'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {(tab === 'events' ? events.length : tab === 'cycles' ? cycles.length : anomalies.length) === 0 && (
            <Empty>当前筛选条件下没有数据，请调整设备或时间范围</Empty>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-edge px-3 py-2 text-[10.5px] text-muted">
          <span data-testid="pager-summary">
            共 {formatInt(tab === 'events' ? events.length : tab === 'cycles' ? cycles.length : anomalies.length)} 条 ·
            每页 {PAGE_SIZE} 条
          </span>
          <div className="flex items-center gap-1.5">
            <button type="button" className="btn h-6 !px-2 text-[10.5px]" disabled={safePage <= 0} onClick={() => setPage(safePage - 1)}>
              上一页
            </button>
            <span className="mono">
              {safePage + 1} / {totalPages}
            </span>
            <button
              type="button"
              className="btn h-6 !px-2 text-[10.5px]"
              disabled={safePage >= totalPages - 1}
              onClick={() => setPage(safePage + 1)}
            >
              下一页
            </button>
          </div>
        </div>
      </Panel>

      <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-[10px] text-muted">
        <span>数据质量：正常 = 采集链路与信号均有效；存疑 = 抖动 / 延迟升高；异常 = 通信中断或信号冲突。</span>
        <span>导出的 CSV 含 UTF-8 BOM，可直接用 Excel 打开。</span>
        <span className="ml-auto">当前演示时间 {formatTime(now)}</span>
      </div>
      <div className="mt-4 grid grid-cols-1 gap-4 xl:grid-cols-2">
        <FactPanel equipmentId="press01" />
        <OeePanel equipmentIds={['press01', 'press02', 'press03', 'welder01']} windowMs={24 * 3_600_000} />
      </div>
    </div>
  )
}
