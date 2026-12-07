import { Link, useParams } from 'react-router-dom'
import { useSnapshot } from '../../app/store'
import { FactPanel } from '../../components/business/BusinessPanels'
import { useNow } from '../../hooks/useNow'
import { DataSourceChips } from '../../components/ui/DataSourceChips'
import { useConfigRuntime } from '../../app/configRuntime'
import { Badge, DemoHint, PageHeader, Panel, type Tone } from '../../components/ui'
import { Icon } from '../../components/Icon'
import { Chart } from '../../charts/Chart'
import { cycleDurationOption } from '../../charts/options'
import {
  AnomalyList,
  CommPanel,
  CurrentActionCard,
  CycleTable,
  MetricStrip,
  SignalPointCard,
  TimelineList,
} from '../../components/equipment'
import { formatDuration, formatSeconds, formatTime } from '../../services/format'
import { describeRule } from '../../models/rules'
import { CYCLE_STATUS_LABEL } from '../../services/stats'

export function WelderDetailPage() {
  const { id } = useParams<{ id: string }>()
  const snapshot = useSnapshot()
  const selectedId = snapshot.equipment.find((entry) => entry.config.kind === 'welder')?.config.id
  const now = useNow(250)

  const configRuntime = useConfigRuntime()
  const runtime = snapshot.equipment.find((e) => e.config.id === id && e.config.kind === 'welder')
  if (!runtime) {
    return (
      <div className="panel mx-auto mt-16 max-w-md p-8 text-center">
        <div className="text-[15px] font-medium text-slate-200">未找到该对焊机</div>
        <p className="mt-1 text-[12px] text-muted">设备 ID：{id}。未找到该对焊机，已配置的对焊机见「设备与采集」。</p>
        <Link to="/" className="btn btn-primary mt-4">
          返回设备总览
        </Link>
      </div>
    )
  }

  const { config, rule, state, stats } = runtime
  const welderRule = rule.type === 'welder' ? rule : null
  const arcActive = state.phase === 'arc-active'
  const arcPoint = runtime.points[0]
  const arcState = arcPoint ? state.points[arcPoint.id] : undefined
  const duration = state.phaseSince ? now - state.phaseSince : 0
  const tone: Tone = state.commStatus === 'offline' ? 'danger' : arcActive ? 'ok' : 'muted'
  const anomalies = runtime.anomalies.filter((a) => a.code === 'WELD_ARC_OUT_OF_RANGE')
  const shortCount = runtime.cycles.filter((c) => c.statusNote?.includes('低于下限')).length
  const longCount = runtime.cycles.filter((c) => c.statusNote?.includes('超过上限')).length

  return (
    <div className="space-y-4">
      <PageHeader
        title={config.name}
        badge={
          <>
            <Badge tone={tone} dot>
              {state.commStatus === 'offline' ? '通信中断' : state.phaseLabel}
            </Badge>
            <span className="mono text-[11px] text-muted">{config.code}</span>
          </>
        }
        description={`${config.line} · 以焊弧检测信号的有效起止区间计算实际对焊时长，焊接时长不等同于完整生产周期。`}
        right={
          <div className="flex items-center gap-2">
            <span className="rounded-lg border border-edge bg-base-850/80 px-2.5 py-1 text-[11px] text-slate-300">
              焊弧通道 DI-01
            </span>
            <DataSourceChips dataSource={configRuntime.dataSource} compact />
          </div>
        }
      />

      <DemoHint>
        本页焊接时长、事件与通信参数来自<b className="font-medium text-slate-200">正式 API</b>（采集输入为软件模拟从站，未经现场验证）。当前仅确认焊弧检测一路信号，焊接电流、焊接电压、门位、夹紧等信号尚未确认，因此界面不展示相关数值。
        后续增加采集点时通过点位配置扩展，无需修改动作模型。规则版本 {rule.version}，判定条件待现场核实。
      </DemoHint>

      <div className="grid grid-cols-1 gap-3 xl:grid-cols-12">
        <div className="space-y-3 xl:col-span-5">
          <Panel
            title="焊弧检测信号"
            subtitle={`${config.modbus.host}:${config.modbus.port} · Unit ${config.modbus.unitId} · 轮询 ${config.modbus.pollIntervalMs}ms`}
            right={
              <Badge tone={state.commStatus === 'online' ? 'ok' : state.commStatus === 'degraded' ? 'warn' : 'danger'} dot>
                {state.commStatus === 'online' ? '在线' : state.commStatus === 'degraded' ? '质量下降' : '离线'}
              </Badge>
            }
          >
            {arcPoint && (
              <SignalPointCard
                point={arcPoint}
                level={arcState?.level ?? 0}
                active={arcState?.active ?? false}
                since={arcState?.since ?? null}
                quality={arcState?.quality ?? 'good'}
                now={now}
              />
            )}
            <div className="mt-2.5 flex items-center justify-between text-[10px] text-muted">
              <span>焊弧有效 → 焊接计时开始；焊弧消失 → 计时结束</span>
              <span className="mono">最近通信 {formatTime(state.lastCommAt)}</span>
            </div>
          </Panel>

          <CurrentActionCard
            phase={state.phase}
            phaseLabel={state.phaseLabel}
            since={state.phaseSince}
            now={now}
            tone={arcActive ? 'ok' : tone}
            progress={
              welderRule && arcActive
                ? { value: duration, max: welderRule.maxArcMs, label: '本次焊弧时长 / 规则上限' }
                : undefined
            }
            caption={
              state.commStatus === 'offline' ? (
                <span className="text-red-300/90">通信中断，焊弧状态未知；中断期间的时长不计入焊接记录。</span>
              ) : arcActive ? (
                <>本次焊接进行中，以焊弧上升沿为起点实时累计。</>
              ) : (
                <>当前无有效焊弧。焊接记录在焊弧下降沿闭合，记录时长 = 焊弧有效区间长度。</>
              )
            }
          />

          <Panel title="通信与数据质量" subtitle="Modbus TCP 通道状态与采集质量">
            <CommPanel runtime={runtime} now={now} />
          </Panel>

          <Panel title="异常焊接时长提示" subtitle="低于下限或超过上限的焊接记录会在此汇总">
            <div className="mb-2 grid grid-cols-2 gap-2 text-center">
              <div className="rounded-md border border-amber-500/25 bg-amber-500/[0.06] py-1.5">
                <div className="mono text-[17px] font-semibold text-amber-400">{shortCount}</div>
                <div className="text-[10px] text-muted">时长过短</div>
              </div>
              <div className="rounded-md border border-red-500/25 bg-red-500/[0.06] py-1.5">
                <div className="mono text-[17px] font-semibold text-red-400">{longCount}</div>
                <div className="text-[10px] text-muted">时长过长</div>
              </div>
            </div>
            <AnomalyList
              anomalies={anomalies}
              now={now}
              limit={4}
            />
          </Panel>
        </div>

        <div className="space-y-3 xl:col-span-7">
          <MetricStrip
            items={[
              { label: '今日焊接次数', value: `${stats.cycles}`, hint: '以焊弧有效区间计数', tone: 'ok' },
              { label: '平均焊接时长', value: formatDuration(stats.metricAvg), hint: `正常区间 ${welderRule?.minArcMs}–${welderRule?.maxArcMs}ms` },
              { label: '最短焊接时长', value: formatDuration(stats.metricMin), hint: shortCount > 0 ? `${shortCount} 次低于下限` : '均在区间内', tone: shortCount > 0 ? 'warn' : 'muted' },
              { label: '最长焊接时长', value: formatDuration(stats.metricMax), hint: longCount > 0 ? `${longCount} 次超过上限` : '均在区间内', tone: longCount > 0 ? 'warn' : 'muted' },
            ]}
          />

          <Panel
            title="焊弧时长历史趋势"
            subtitle="每个点为一次焊接记录；红色点为超出规则区间的异常时长"
            right={
              <span className="flex items-center gap-1.5 text-[10px] text-muted">
                <span className="h-1.5 w-3 rounded-sm bg-amber-500" />焊弧时长
                <span className="ml-2 h-1.5 w-1.5 rounded-full bg-red-400" />异常
              </span>
            }
          >
            <Chart option={cycleDurationOption(runtime)} height={236} />
          </Panel>

          <Panel
            title="最近焊接记录"
            subtitle="焊接时长 = 焊弧下降沿时间 − 焊弧上升沿时间"
            right={<Badge tone="muted">最近 8 条</Badge>}
            noBodyPad
          >
            <div className="px-2 pb-2">
              <CycleTable cycles={runtime.cycles} now={now} limit={8} showSegments={false} />
            </div>
          </Panel>

          <Panel
            title="最近焊接时间轴"
            subtitle="焊弧起止、焊接记录闭合与异常事件"
            right={<Badge tone="muted">{runtime.timeline.length} 条</Badge>}
          >
            <TimelineList entries={runtime.timeline} now={now} limit={8} />
          </Panel>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-3 xl:grid-cols-12">
        <Panel className="xl:col-span-7" title="焊接记录时长分布" subtitle="最近 12 次焊接，虚线标注正常区间">
          <div className="space-y-1.5">
            {[...runtime.cycles].sort((a, b) => b.startAt - a.startAt).slice(0, 12).map((c) => {
              const max = Math.max(welderRule?.maxArcMs ?? 1500, c.metric.valueMs)
              return (
                <div key={c.id} className="flex items-center gap-2 text-[10.5px]">
                  <span className="mono w-9 shrink-0 text-right text-muted">#{c.seq}</span>
                  <div className="relative h-3.5 flex-1 overflow-hidden rounded-sm bg-white/[0.04]">
                    <div
                      className={`h-full ${c.status === 'ok' ? 'bg-amber-500/80' : 'bg-red-500/80'}`}
                      style={{ width: `${(c.metric.valueMs / max) * 100}%` }}
                    />
                    <div
                      className="absolute top-0 h-full border-r border-dashed border-red-400/50"
                      style={{ left: `${((welderRule?.maxArcMs ?? 1500) / max) * 100}%` }}
                    />
                  </div>
                  <span className={`mono w-16 shrink-0 ${c.status === 'ok' ? 'text-slate-300' : 'text-red-400'}`}>
                    {formatSeconds(c.metric.valueMs)}
                  </span>
                  <span className={`w-14 shrink-0 text-[10px] ${c.status === 'ok' ? 'text-muted' : 'text-amber-400'}`}>
                    {CYCLE_STATUS_LABEL[c.status]}
                  </span>
                </div>
              )
            })}
          </div>
        </Panel>

        <Panel className="xl:col-span-5" title="当前焊接规则" subtitle={`${rule.version} · ${rule.verified ? '已现场核实' : '未核实'}`}>
          <dl className="grid grid-cols-2 gap-x-3 gap-y-1.5 text-[10.5px]">
            {describeRule(rule).map((item) => (
              <div key={item.key} className="flex items-center justify-between gap-2 border-b border-edge/40 pb-1">
                <dt className="text-muted">{item.key}</dt>
                <dd className="mono text-right text-slate-300">{item.value}</dd>
              </div>
            ))}
          </dl>
          <div className="mt-3 flex items-start gap-2 rounded-md border border-edge/70 bg-base-850/50 px-2 py-1.5 text-[10px] text-muted">
            <Icon name="alert" size={11} className="mt-0.5 shrink-0 text-amber-400/80" />
            <span>焊弧持续时间仅代表焊接过程本身，不能直接换算为设备生产周期或产量。</span>
          </div>
        </Panel>
      </div>
      <div className="mt-4">
        <FactPanel equipmentId={selectedId ?? 'welder01'} />
      </div>
    </div>
  )
}
