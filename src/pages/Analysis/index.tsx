/**
 * 「工艺与分析」工作区：分析平台入口
 *
 * 结构（本轮 P013 已批准范围）：
 *  - 已实现：历史事件/周期查询；**生产效率分析（正式 OEE 评价）**——直接复用服务端正式评价，前端不复制算法；
 *  - 扩展契约：停机损失 / 可靠性 / 质量 / 能耗等分析引擎**尚未实现**，只给出契约与数据依赖，不提供可点击的假模块；
 *  - 指标结果、数据准备、评价核验、历史证据在本页分区呈现，避免把"数据不足"当成"结果"。
 *
 * 与助手共用设备/时间窗口上下文：设备与窗口来自同一份页面状态（不各自算一套）。
 */
import { useMemo, useState } from 'react'
import { HistoryPage } from '../History'
import { OeePanel } from '../../components/business/BusinessPanels'
import { Badge, Panel } from '../../components/ui'
import { useCopilotSession } from '../../copilot/CopilotSession'
import { useSnapshot } from '../../app/store'

type AnalysisTab = 'history' | 'efficiency' | 'contract'

interface AnalysisEngineContract {
  key: string
  title: string
  status: 'implemented' | 'planned'
  summary: string
  /** 数据依赖（真实存在的数据源，不代表已实现） */
  inputs: readonly string[]
  /** 输出契约（未实现时只描述形状） */
  outputs: readonly string[]
}

const ENGINES: readonly AnalysisEngineContract[] = [
  {
    key: 'efficiency',
    title: '生产效率分析（OEE）',
    status: 'implemented',
    summary: '正式 OEE 评价：时间稼动率 A / 性能效率 P / 质量合格率 Q，含 readiness、原因码、证据与审计；支持历史评价与 ORIGINAL Replay。',
    inputs: ['业务事实（运行状态/停机/班次/理想节拍/质量计数）', '已批准策略（状态/停机/上下文/周期/审批）', '已确认周期与正式产量'],
    outputs: ['A/P/Q/OEE 指标 + readiness', 'reasonCodes 与证据引用', '正式评价记录（可历史追溯与 Replay）'],
  },
  {
    key: 'downtime-loss',
    title: '停机损失分析',
    status: 'planned',
    summary: '尚未实现：计划/非计划停机损失、停机原因分布与影响量化。',
    inputs: ['停机事件与停机原因事实（已存在）', '班次/计划停机（已存在）'],
    outputs: ['停机损失时长/占比、原因 Top-N、与产量关联（契约待批准）'],
  },
  {
    key: 'reliability',
    title: '可靠性分析',
    status: 'planned',
    summary: '尚未实现：MTBF/MTTR、故障间隔分布与可用性趋势。',
    inputs: ['异常/故障事件（已存在）', '运行状态区间（已存在）'],
    outputs: ['MTBF/MTTR、故障间隔分布、可用性趋势（契约待批准）'],
  },
  {
    key: 'quality',
    title: '质量分析',
    status: 'planned',
    summary: '尚未实现：不良率趋势、质量成本与班次/设备对比。',
    inputs: ['质量计数事实（已存在）', '周期确认与正式产量（已存在）'],
    outputs: ['不良率趋势、质量成本、对比分析（契约待批准）'],
  },
  {
    key: 'energy',
    title: '能耗分析',
    status: 'planned',
    summary: '尚未实现：单位产品能耗与峰谷用电分析（当前无能耗数据源）。',
    inputs: ['能耗计量数据（当前**不存在**，需新增采集）'],
    outputs: ['单位产品能耗、峰谷分布（契约待批准）'],
  },
]

export function AnalysisPage() {
  const snapshot = useSnapshot()
  const [tab, setTab] = useState<AnalysisTab>('efficiency')
  const { context } = useCopilotSession()
  // 与助手共用设备上下文：助手识别到的当前设备（来自 /equipment/:id 路由）优先，否则取授权设备列表
  const equipmentIds = useMemo(() => {
    const ids = snapshot.equipment.map((entry) => entry.config.id)
    if (context.equipmentId !== null && ids.includes(context.equipmentId)) {
      return [context.equipmentId, ...ids.filter((id) => id !== context.equipmentId)]
    }
    return ids
  }, [snapshot.equipment, context.equipmentId])

  const tabs: { key: AnalysisTab; label: string }[] = [
    { key: 'efficiency', label: '生产效率分析（OEE）' },
    { key: 'history', label: '历史事件与周期' },
    { key: 'contract', label: '分析引擎与扩展契约' },
  ]

  return (
    <div className="grid gap-3" data-testid="analysis-workspace">
      <Panel
        title="工艺与分析"
        right={<Badge tone="info">{ENGINES.filter((engine) => engine.status === 'implemented').length} 个已实现引擎</Badge>}
      >
        <div className="text-[11.5px] text-muted">
          分析结果一律由服务端产出（本页不做指标计算）。已实现：生产效率分析（正式 OEE 评价）；历史事件与周期查询。
          停机损失、可靠性、质量、能耗等引擎尚未实现，仅列出契约与数据依赖。
        </div>
        <div className="mt-2 flex flex-wrap gap-1.5">
          {tabs.map((entry) => (
            <button
              key={entry.key}
              type="button"
              data-testid={`analysis-tab-${entry.key}`}
              onClick={() => setTab(entry.key)}
              className={`rounded-md border px-2.5 py-1 text-[11.5px] transition ${
                tab === entry.key ? 'border-accent/60 bg-accent/15 text-white' : 'border-edge text-slate-300 hover:bg-white/5'
              }`}
            >
              {entry.label}
            </button>
          ))}
        </div>
      </Panel>

      {tab === 'efficiency' ? (
        <div className="grid gap-3">
          <Panel title="生产效率分析 · 指标结果与评价核验" right={<Badge tone="ok">已实现</Badge>}>
            <div className="text-[11.5px] text-muted">
              指标结果来自服务端正式评价；数据准备与评价核验（readiness / 原因码 / 证据）在下方同一面板内呈现。
              无评价时显示「数据不足」而不是 0，也不显示估算值。
            </div>
          </Panel>
          <OeePanel equipmentIds={equipmentIds} />
        </div>
      ) : null}

      {tab === 'history' ? <HistoryPage /> : null}

      {tab === 'contract' ? (
        <div className="grid gap-3">
          <Panel title="分析引擎与扩展契约" right={<Badge tone="warn">仅 1 个已实现</Badge>}>
            <div className="text-[11.5px] text-muted">
              下列契约为**设计**内容：状态为「规划中」的引擎尚未实现，页面不提供可点击入口，也不返回任何伪造结果。
              新增引擎必须复用正式事实账本与已批准策略，不得在前端复制计算算法。
            </div>
          </Panel>
          <div className="grid gap-3 lg:grid-cols-2">
            {ENGINES.map((engine) => (
              <Panel
                key={engine.key}
                title={engine.title}
                right={<Badge tone={engine.status === 'implemented' ? 'ok' : 'muted'}>{engine.status === 'implemented' ? '已实现' : '规划中'}</Badge>}
              >
                <div className="text-[11.5px] text-slate-300">{engine.summary}</div>
                <div className="mt-2 text-[10.5px] text-muted">数据依赖</div>
                <ul className="mt-1 list-disc space-y-0.5 pl-4 text-[10.5px] text-muted">
                  {engine.inputs.map((input) => (
                    <li key={input}>{input}</li>
                  ))}
                </ul>
                <div className="mt-2 text-[10.5px] text-muted">输出契约</div>
                <ul className="mt-1 list-disc space-y-0.5 pl-4 text-[10.5px] text-muted">
                  {engine.outputs.map((output) => (
                    <li key={output}>{output}</li>
                  ))}
                </ul>
                {engine.status === 'planned' ? (
                  <div data-testid={`analysis-engine-planned-${engine.key}`} className="mt-2 rounded-md border border-edge bg-base-950/60 px-2.5 py-2 text-[11px] text-muted">
                    该分析引擎尚未实现；如需排期请提交需求评估（本轮不提供假数据或占位结果）。
                  </div>
                ) : null}
              </Panel>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  )
}
