import { Link, useParams } from 'react-router-dom'
import { useSnapshot } from '../../app/store'
import { FactPanel } from '../../components/business/BusinessPanels'
import { useNow } from '../../hooks/useNow'
import { DataSourceChips } from '../../components/ui/DataSourceChips'
import { useConfigRuntime } from '../../app/configRuntime'
import { Badge, DemoHint, Dot, Empty, PageHeader, Panel, type Tone } from '../../components/ui'
import { Chart } from '../../charts/Chart'
import { cycleDurationOption } from '../../charts/options'
import {
  AnomalyList,
  CommPanel,
  CurrentActionCard,
  CycleTable,
  MetricStrip,
  PhaseBreakdown,
  SignalPointCard,
  TimelineList,
} from '../../components/equipment'
import { phaseToneOf } from '../../services/tones'
import { formatDuration, formatTime } from '../../services/format'
import { describeRule } from '../../models/rules'

const phaseTone: Record<string, Tone> = {
  idle: 'muted',
  pressing: 'info',
  bottom: 'ok',
  returning: 'info',
  unknown: 'danger',
}

export function PressDetailPage() {
  const { id } = useParams<{ id: string }>()
  const snapshot = useSnapshot()
  const now = useNow(250)

  const configRuntime = useConfigRuntime()
  const runtime = snapshot.equipment.find((e) => e.config.id === id && e.config.kind === 'press')
  if (!runtime) {
    return (
      <div className="panel mx-auto mt-16 max-w-md p-8 text-center">
        <div className="text-[15px] font-medium text-slate-200">未找到该压力机</div>
        <p className="mt-1 text-[12px] text-muted">设备 ID：{id}。未找到该压力机，已配置的压力机见「设备与采集」。</p>
        <Link to="/" className="btn btn-primary mt-4">
          返回设备总览
        </Link>
      </div>
    )
  }

  const { config, rule, state, stats } = runtime
  // 设备 ID 一致性：只用**当前路由解析出的设备**，不回落其它设备（避免 press02 详情展示 press01 的事实）
  const selectedId = config.id
  const pressRule = rule.type === 'press' ? rule : null
  const tone = phaseToneOf(runtime)
  const presses = snapshot.equipment.filter((e) => e.config.kind === 'press')
  const duration = state.phaseSince ? now - state.phaseSince : 0

  const progress =
    pressRule && state.phase === 'pressing'
      ? { value: duration, max: pressRule.maxActionMs, label: '下压段耗时 / 规则上限' }
      : undefined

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
        description={`${config.line} · 通过 DI-01「开始下压」与 DI-02「到底/回位」两个实际观测点识别动作并统计时间。`}
        right={
          <div className="flex items-center gap-2">
            <div className="inline-flex rounded-lg border border-edge bg-base-850/80 p-0.5">
              {presses.map((p) => (
                <Link
                  key={p.config.id}
                  to={`/equipment/${p.config.id}`}
                  className={`rounded-[6px] px-2.5 py-1 text-[11.5px] font-medium transition ${
                    p.config.id === config.id
                      ? 'bg-accent/20 text-white shadow-sm'
                      : 'text-muted hover:text-slate-200'
                  }`}
                >
                  {p.config.shortName}
                </Link>
              ))}
            </div>
            <DataSourceChips dataSource={configRuntime.dataSource} compact />
          </div>
        }
      />

      <DemoHint>
        本页动作时长、事件与通信参数来自<b className="font-medium text-slate-200">正式 API</b>（采集输入为软件模拟从站，未经现场验证）。动作识别采用配置驱动规则（{rule.version}）。DI 有效电平、触发边沿以及“到底/回位”的具体判定条件仍需现场核实，
        因此界面中展示的阶段均来自这两个信号的可观测组合，未虚构加压、保压、抬升等未实际采集的阶段。
      </DemoHint>

      <div className="grid grid-cols-1 gap-3 xl:grid-cols-12">
        <div className="space-y-3 xl:col-span-5">
          <Panel
            title="采集信号状态"
            subtitle={`${config.modbus.host}:${config.modbus.port} · Unit ${config.modbus.unitId} · 轮询 ${config.modbus.pollIntervalMs}ms`}
            right={<Badge tone={state.commStatus === 'online' ? 'ok' : state.commStatus === 'degraded' ? 'warn' : 'danger'} dot>{state.commStatus === 'online' ? '在线' : state.commStatus === 'degraded' ? '质量下降' : '离线'}</Badge>}
          >
            <div className="grid gap-2.5 sm:grid-cols-2">
              {runtime.points.map((point) => {
                const ps = state.points[point.id]
                return (
                  <SignalPointCard
                    key={point.id}
                    point={point}
                    level={ps?.level ?? 0}
                    active={ps?.active ?? false}
                    since={ps?.since ?? null}
                    quality={ps?.quality ?? 'good'}
                    now={now}
                  />
                )
              })}
            </div>
            <div className="mt-2.5 flex items-center justify-between text-[10px] text-muted">
              <span>DI 数量由配置决定（当前 {runtime.points.length} 路），非固定 4 路</span>
              <span className="mono">最近通信 {formatTime(state.lastCommAt)}</span>
            </div>
          </Panel>

          <CurrentActionCard
            phase={state.phase}
            phaseLabel={state.phaseLabel}
            since={state.phaseSince}
            now={now}
            inferred={state.phaseInferred}
            tone={phaseTone[state.phase] ?? 'muted'}
            progress={progress}
            caption={
              state.commStatus === 'offline' ? (
                <span className="text-red-300/90">
                  通信中断期间设备状态判定为“未知”，不会按待机处理；恢复后依据后续信号重新识别。
                </span>
              ) : (
                <>
                  规则：DI-01 {pressRule?.cycleStartEdge === 'rising' ? '上升沿' : '下降沿'}判定开始下压；DI-02{' '}
                  {pressRule?.endReachedEdge === 'rising' ? '上升沿' : '下降沿'}判定到底；
                  {pressRule?.endReleasedEdge === 'rising' ? '上升沿' : '下降沿'}判定回位。回位阶段为推断结果。
                </>
              )
            }
          />

          <Panel title="通信与数据质量" subtitle="Modbus TCP 通道状态与采集质量">
            <CommPanel runtime={runtime} now={now} />
          </Panel>

          <Panel
            title="异常与数据质量标记"
            subtitle={`本设备观测窗口内共 ${runtime.anomalies.length} 条异常`}
            right={<Badge tone={runtime.anomalies.length ? 'warn' : 'ok'}>{runtime.anomalies.length ? '存在异常' : '无异常'}</Badge>}
          >
            <AnomalyList anomalies={runtime.anomalies} now={now} limit={5} />
          </Panel>
        </div>

        <div className="space-y-3 xl:col-span-7">
          <MetricStrip
            items={[
              { label: '下压段平均耗时', value: formatDuration(stats.metricAvg), hint: `${stats.cycles} 个周期`, tone: 'ok' },
              { label: '最短下压段', value: formatDuration(stats.metricMin), hint: `规则下限 ${pressRule?.minActionMs ?? '-'} ms` },
              { label: '最长下压段', value: formatDuration(stats.metricMax), hint: `规则上限 ${pressRule?.maxActionMs ?? '-'} ms`, tone: stats.metricMax && pressRule && stats.metricMax > pressRule.maxActionMs ? 'warn' : 'muted' },
              { label: '当前周期进行', value: state.activeCycle ? formatDuration(now - state.activeCycle.startAt) : '—', hint: state.activeCycle ? `#${state.activeCycle.seq}` : '待机中' },
            ]}
          />

          <Panel
            title="下压段耗时趋势"
            subtitle="每个点为一个已识别周期，虚线为平均值与规则上下限"
            right={
              <span className="flex items-center gap-1.5 text-[10px] text-muted">
                <span className="h-1.5 w-3 rounded-sm bg-blue-500" />下压段
                <span className="ml-2 h-1.5 w-1.5 rounded-full bg-red-400" />异常周期
              </span>
            }
          >
            <Chart option={cycleDurationOption(runtime)} height={236} />
          </Panel>

          <Panel
            title="已识别周期记录"
            subtitle="周期 = 下压开始 → 回位结束；分段由两个 DI 的实际变化推导"
            right={<Badge tone="muted">最近 8 条</Badge>}
            noBodyPad
          >
            <div className="px-2 pb-2">
              <CycleTable cycles={runtime.cycles} now={now} limit={8} />
            </div>
          </Panel>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-3 xl:grid-cols-12">
        <Panel
          className="xl:col-span-7"
          title="最近动作事件时间轴"
          subtitle="原始信号变化、周期完成、通信与异常事件按时间倒序"
          right={<Badge tone="muted">{runtime.timeline.length} 条</Badge>}
        >
          <TimelineList entries={runtime.timeline} now={now} limit={12} />
        </Panel>

        <div className="space-y-3 xl:col-span-5">
          <Panel title="阶段分解" subtitle="最近 8 个周期的可观测分段（不含未采集阶段）">
            <PhaseBreakdown cycles={runtime.cycles} limit={8} />
          </Panel>
          <Panel title="当前阶段规则" subtitle={`${rule.version} · ${rule.verified ? '已现场核实' : '未核实'}`}>
            <dl className="grid grid-cols-2 gap-x-3 gap-y-1.5 text-[10.5px]">
              {describeRule(rule).map((item) => (
                <div key={item.key} className="flex items-center justify-between gap-2 border-b border-edge/40 pb-1">
                  <dt className="text-muted">{item.key}</dt>
                  <dd className="mono text-right text-slate-300">{item.value}</dd>
                </div>
              ))}
            </dl>
          </Panel>
        </div>
      </div>

      {runtime.cycles.length === 0 && (
        <Panel>
          <Empty>当前观测窗口内还没有完整周期，等待模拟动作事件…</Empty>
        </Panel>
      )}

      <div className="flex items-center justify-between rounded-lg border border-edge bg-base-850/40 px-3 py-2 text-[10.5px] text-muted">
        <span className="flex items-center gap-2">
          <Dot tone="ok" />
          设备详情复用同一组件（PressDetailPage），由路由参数 {config.id} 与配置数据驱动
        </span>
        <span>规则版本 {rule.version} · 通信规划 Modbus TCP</span>
      </div>
      <div className="mt-4">
        <FactPanel equipmentId={selectedId} />
      </div>
    </div>
  )
}
