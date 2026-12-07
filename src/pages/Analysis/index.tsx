/**
 * 「工艺与分析」工作区（用户可见部分只保留**已实现**能力）
 *
 *  - 生产效率分析：正式 OEE 评价（指标 / 数据准备 / 评价核验 / 历史证据与 Replay），复用服务端正式评价；
 *  - 历史事件与周期：既有历史查询。
 *
 * 未来分析引擎（停机损失/可靠性/质量/能耗）不在产品界面展示——它们属于产品路线，
 * 记录在 `docs/product/product-charter.md` 与 `docs/architecture/P013_copilot_and_analysis.md`。
 */
import { useMemo, useState } from 'react'
import { HistoryPage } from '../History'
import { OeePanel } from '../../components/business/BusinessPanels'
import { Badge, Panel } from '../../components/ui'
import { useCopilotSession } from '../../copilot/CopilotSession'
import { useSnapshot } from '../../app/store'

type AnalysisTab = 'efficiency' | 'history'

export function AnalysisPage() {
  const snapshot = useSnapshot()
  const [tab, setTab] = useState<AnalysisTab>('efficiency')
  const { context, setPageDetail } = useCopilotSession()
  // 与助手共用设备上下文：助手识别到的当前设备（/equipment/:id）优先，否则取设备列表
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
  ]

  return (
    <div className="grid gap-3" data-testid="analysis-workspace">
      <Panel title="工艺与分析" right={<Badge tone="info">指标由服务端正式评价产出</Badge>}>
        <div className="text-[11.5px] text-muted">
          本页展示已实现的分析能力：生产效率分析（正式 OEE 评价）与历史事件/周期查询。所有指标由服务端计算，页面不做估算。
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
          <Panel title="生产效率分析 · 指标结果与评价核验">
            <div className="text-[11.5px] text-muted">
              指标结果、数据准备与评价核验（readiness / 原因码 / 证据）在同一面板内呈现；无评价时显示「数据不足」而不是 0。
            </div>
          </Panel>
          <OeePanel
            equipmentIds={equipmentIds}
            onSelectionChange={(selection) => setPageDetail({ equipmentId: selection.equipmentId, window: selection.window })}
          />
        </div>
      ) : null}

      {tab === 'history' ? (
        <div onFocusCapture={() => setPageDetail(null)}>
          <HistoryPage />
        </div>
      ) : null}
    </div>
  )
}
