/** 「生产业务」工作区：设备选择 + 事实录入 + 独立确认 + 正式产量 + OEE */
import { useEffect, useState } from 'react'
import { useSnapshot } from '../../app/store'
import { useCopilotSession } from '../../copilot/CopilotSession'
import { CycleConfirmationPanel, OeePanel, ProductionPrepPanel } from '../../components/business/BusinessPanels'
import { Empty, Panel } from '../../components/ui'

export function ProductionPage() {
  const snapshot = useSnapshot()
  const equipmentIds = snapshot.equipment.map((entry) => entry.config.id)
  // 设备必须由用户显式选择：不做 `equipmentIds[0]` 之类的静默回退
  const [equipmentId, setEquipmentId] = useState<string>('')
  const { setPageDetail } = useCopilotSession()
  // 把「当前选择的设备」上报给全局助手（仅作查询提示；授权仍由服务端 Gateway 判定）
  useEffect(() => {
    setPageDetail(equipmentId.length > 0 ? { equipmentId } : null)
  }, [equipmentId, setPageDetail])

  useEffect(() => {
    if (equipmentId.length === 0 && equipmentIds.length === 1) {
      // 只有一台设备时才自动选中（此时"选择"没有歧义）
      setEquipmentId(equipmentIds[0])
    }
  }, [equipmentId, equipmentIds])

  return (
    <div className="grid gap-3">
      <Panel title="当前设备">
        {equipmentIds.length === 0 ? (
          <Empty>尚未加载到任何设备：请确认采集链路或设备配置（页面不会默认使用某台设备）</Empty>
        ) : (
          <div className="flex flex-wrap items-end gap-3" data-testid="production-device-picker">
            <label className="text-[11.5px] text-muted">
              设备
              <select
                data-testid="production-device-select"
                className="mt-1 min-w-[220px] rounded-md border border-edge bg-base-900 px-2 py-1.5 text-[11.5px] text-slate-200"
                value={equipmentId}
                onChange={(event) => setEquipmentId(event.target.value)}
              >
                <option value="">请选择设备…</option>
                {equipmentIds.map((id) => (
                  <option key={id} value={id}>
                    {labelOf(snapshot.equipment.find((entry) => entry.config.id === id)?.config, id)}
                  </option>
                ))}
              </select>
            </label>
            <span className="text-[11.5px] text-muted" data-testid="production-device-current">
              {equipmentId.length === 0 ? '未选择设备（下方操作不可用）' : `当前设备：${equipmentId}`}
            </span>
          </div>
        )}
      </Panel>

      {equipmentId.length === 0 ? (
        <Panel title="业务操作">
          <Empty>请先在上方选择设备；未选择时不会对任何设备执行提交或确认。</Empty>
        </Panel>
      ) : (
        <>
          <ProductionPrepPanel equipmentId={equipmentId} />
          <CycleConfirmationPanel equipmentId={equipmentId} />
          <OeePanel equipmentIds={[equipmentId]} />
        </>
      )}
    </div>
  )
}

/** 设备显示名：优先配置里的名称，缺失时回退设备 ID（不猜业务名称） */
function labelOf(config: { id: string; name?: string } | undefined, fallback: string): string {
  const name = config?.name?.trim()
  return name !== undefined && name.length > 0 ? `${name}（${fallback}）` : fallback
}
