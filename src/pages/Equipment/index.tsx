/**
 * P012 / W2-1 · 「设备与采集」工作区入口（导航骨架）
 *
 * 本批只做**入口**：列出设备并跳转到统一设备视图；端点/点位/诊断沿用既有页面能力，
 * 不新造采集逻辑（数据全部来自 Provider / 正式 API）。
 */
import { Link, useParams } from 'react-router-dom'
import { useSnapshot } from '../../app/store'
import { Badge, Empty, Panel } from '../../components/ui'
import { PressDetailPage } from '../PressDetail'
import { WelderDetailPage } from '../WelderDetail'

export function EquipmentPage() {
  const snapshot = useSnapshot()
  return (
    <div className="grid gap-3">
      <Panel title="设备与采集">
        <div className="text-[11.5px] text-muted">
          统一设备模型：设备类型（压力机 / 对焊机 / 未归类）只是模型的实例；端点、点位、实时信号与采集诊断在设备视图中查看。
        </div>
        {snapshot.equipment.length === 0 ? (
          <Empty>尚未加载设备（后端离线时页面不显示 Mock 数据）</Empty>
        ) : (
          <ul className="mt-2 divide-y divide-edge/60 text-[12px]">
            {snapshot.equipment.map((runtime) => (
              <li key={runtime.config.id} className="flex flex-wrap items-center gap-2 py-1.5">
                <Link className="text-slate-200 underline-offset-2 hover:underline" to={`/equipment/${runtime.config.id}`}>
                  {runtime.config.name}
                </Link>
                <span className="mono text-[10.5px] text-muted">{runtime.config.code}</span>
                <Badge tone="info">
                  {runtime.config.kind === 'press' ? '压力机' : runtime.config.kind === 'welder' ? '对焊机' : '未归类'}
                </Badge>
                <Badge tone={runtime.state.commStatus === 'offline' ? 'danger' : 'ok'}>
                  {runtime.state.commStatus === 'offline' ? '通信中断' : '在线'}
                </Badge>
                <span className="text-[10.5px] text-muted">规则 {runtime.rule.version}</span>
                <span className="ml-auto flex gap-2 text-[10.5px]">
                  <Link className="text-accent-soft hover:underline" to={`/equipment/${runtime.config.id}`}>
                    设备视图
                  </Link>
                  <Link className="text-muted hover:underline" to="/equipment/diagnostics">
                    采集诊断
                  </Link>
                </span>
              </li>
            ))}
          </ul>
        )}
      </Panel>
    </div>
  )
}

/** 设备视图：按类型复用既有详情页（统一设备模型的类型视图），不新增顶层导航项 */
export function EquipmentDetailRoute() {
  const { id } = useParams<{ id: string }>()
  const snapshot = useSnapshot()
  if (id === 'diagnostics') return <DiagnosticsRoute />
  const runtime = snapshot.equipment.find((entry) => entry.config.id === id)
  if (!runtime) {
    return (
      <Panel title="设备视图">
        <Empty>未找到设备 {id}（设备清单来自正式 API；离线时不显示 Mock 数据）</Empty>
      </Panel>
    )
  }
  if (runtime.config.kind === 'welder') return <WelderDetailPage />
  // 压力机与未归类设备都进入压力机式设备视图（未归类设备不产生周期，由页面自身说明）
  return <PressDetailPage />
}

import { DiagnosticsPage } from '../Diagnostics'
function DiagnosticsRoute() {
  return <DiagnosticsPage />
}
