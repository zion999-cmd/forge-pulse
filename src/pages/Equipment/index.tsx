/**
 * P012 / W2-1 · 「设备与采集」工作区入口（导航骨架）
 *
 * 本批只做**入口**：列出设备并跳转到统一设备视图；端点/点位/诊断沿用既有页面能力，
 * 不新造采集逻辑（数据全部来自 Provider / 正式 API）。
 */
import { Link, useParams } from 'react-router-dom'
import { useSnapshot } from '../../app/store'
import { Badge, Empty, Panel } from '../../components/ui'
import { formatTime } from '../../services/format'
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
  // 统一设备视图头部：所有类型共享（设备身份/通信/质量/采集点位 + 跨工作区入口）
  const unified = (
    <Panel
      key={`${runtime.config.id}-unified`}
      title={`${runtime.config.name}（${runtime.config.code}）`}
      right={<Badge tone="info">{runtime.config.kind === 'press' ? '压力机' : runtime.config.kind === 'welder' ? '对焊机' : '未归类'}</Badge>}
    >
      <div className="grid gap-1 text-[11.5px] md:grid-cols-2" data-testid="equipment-unified">
        <div>通信状态：{runtime.state.commStatus}{typeof runtime.state.lastCommAt === 'number' ? `（最近 ${formatTime(runtime.state.lastCommAt)}）` : '（暂无数据）'}</div>
        <div>数据质量：{runtime.state.quality ?? '暂无数据'}</div>
        <div>采集点位：{runtime.points.length} 个</div>
        <div>规则版本：{runtime.rule?.version ?? '未配置'}</div>
      </div>
      <div className="mt-2 flex flex-wrap gap-3 text-[10.5px]">
        <Link className="text-accent-soft hover:underline" to="/production">进入生产业务</Link>
        <Link className="text-accent-soft hover:underline" to="/analysis">进入工艺与分析</Link>
        <Link className="text-accent-soft hover:underline" to="/config">配置工作台</Link>
        <Link className="text-muted hover:underline" to="/equipment/diagnostics">采集诊断</Link>
      </div>
    </Panel>
  )
  if (runtime.config.kind === 'welder') return <div className="grid gap-3">{unified}<WelderDetailPage /></div>
  if (runtime.config.kind === 'press') return <div className="grid gap-3">{unified}<PressDetailPage /></div>
  // 未归类设备（第三类，如清洗槽）：**不得复用压力机工艺视图**，只展示设备信息与采集状态
  return <div className="grid gap-3">{unified}<UnclassifiedEquipmentView runtime={runtime} /></div>
}

function UnclassifiedEquipmentView({ runtime }: { runtime: NonNullable<ReturnType<typeof useSnapshot>['equipment'][number]> }) {
  return (
    <div className="grid gap-3">
      <Panel
        title={`${runtime.config.name}（${runtime.config.code}）`}
        right={
          <div className="flex items-center gap-1.5">
            <Badge tone="muted">未归类设备</Badge>
            <Badge tone={runtime.state.commStatus === 'offline' ? 'danger' : 'ok'}>
              {runtime.state.commStatus === 'offline' ? '通信中断' : '在线'}
            </Badge>
          </div>
        }
      >
        <div className="rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-1.5 text-[11.5px] text-amber-200">
          该设备尚未绑定可分析的工艺规则（A09b DEFERRED）：<b>不展示动作、周期或工艺结论</b>。
          采集与诊断可用；如需进入分析，需在配置中绑定工艺规则并走审批发布（不在本批范围）。
        </div>
        <table className="mt-2 w-full text-[12px]">
          <tbody>
            <tr className="border-t border-edge/60"><td className="w-[140px] px-2 py-1 text-muted">设备类型</td><td className="px-2 py-1">未归类（无工艺 Profile）</td></tr>
            <tr className="border-t border-edge/60"><td className="px-2 py-1 text-muted">通信状态</td><td className="px-2 py-1">{runtime.state.commStatus}（最近通信 {typeof runtime.state.lastCommAt === 'number' ? formatTime(runtime.state.lastCommAt) : '—'}）</td></tr>
            <tr className="border-t border-edge/60"><td className="px-2 py-1 text-muted">数据质量</td><td className="px-2 py-1">{runtime.state.quality}</td></tr>
            <tr className="border-t border-edge/60"><td className="px-2 py-1 text-muted">采集点位</td><td className="px-2 py-1">{runtime.points.length} 个（原始电平，不参与工艺识别）</td></tr>
            <tr className="border-t border-edge/60"><td className="px-2 py-1 text-muted">工艺周期</td><td className="px-2 py-1">不适用（未绑定规则 → 不产生周期）</td></tr>
          </tbody>
        </table>
        <div className="mt-2 text-[10.5px] text-muted">
          采集诊断请前往 <Link className="text-accent-soft hover:underline" to="/equipment/diagnostics">/equipment/diagnostics</Link>。
        </div>
      </Panel>
    </div>
  )
}

import { DiagnosticsPage } from '../Diagnostics'
function DiagnosticsRoute() {
  return <DiagnosticsPage />
}
