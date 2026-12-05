/** P012 / W2-1 · 「生产业务」工作区（复用既有业务面板，不新增业务规则） */
import { useSnapshot } from '../../app/store'
import { CycleConfirmationPanel, OeePanel, ProductionPrepPanel } from '../../components/business/BusinessPanels'

export function ProductionPage() {
  const snapshot = useSnapshot()
  const equipmentIds = snapshot.equipment.map((entry) => entry.config.id)
  const primary = equipmentIds[0] ?? 'press01'
  return (
    <div className="grid gap-3">
      <ProductionPrepPanel equipmentId={primary} />
      <CycleConfirmationPanel equipmentId={primary} />
      <OeePanel equipmentIds={equipmentIds.length > 0 ? equipmentIds : [primary]} />
    </div>
  )
}
