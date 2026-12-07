/**
 * 「设备与采集」工作区入口
 *
 * 列出设备并跳转到统一设备视图；端点/点位/诊断由同一设备视图提供，
 * 不新造采集逻辑（数据全部来自 Provider / 正式 API）。
 */
import { Link, useParams } from 'react-router-dom'
import { useLiveState, useSnapshot } from '../../app/store'
import { useAuthz } from '../../auth/useAuthz'
import { Badge, Empty, Panel } from '../../components/ui'
import { formatTime } from '../../services/format'
import { PressDetailPage } from '../PressDetail'
import { WelderDetailPage } from '../WelderDetail'

export function EquipmentPage() {
  const snapshot = useSnapshot()
  const live = useLiveState()
  const loading = snapshot.equipment.length === 0 && live !== null && live.status === 'connecting' && live.lastSuccessAt === null
  const offline = snapshot.equipment.length === 0 && live !== null && (live.status === 'offline' || (live.status === 'degraded' && live.lastSuccessAt === null))
  return (
    <div className="grid gap-3">
      <Panel title="设备与采集">
        <div className="text-[11.5px] text-muted">
          统一设备模型：设备类型（压力机 / 对焊机 / 未归类）只是模型的实例；端点、点位、实时信号与采集诊断在设备视图中查看。
        </div>
        {snapshot.equipment.length === 0 ? (
          loading ? (
            <Empty data-testid="equipment-loading">正在加载设备清单…（首次加载完成后自动显示；不是后端离线）</Empty>
          ) : offline ? (
            <Empty data-testid="equipment-offline">
              无法从正式后端读取设备清单{live?.lastError ? `：${live.lastError}` : ''}。离线时不显示 Mock 数据。
            </Empty>
          ) : (
            <Empty data-testid="equipment-empty">后端已连接，但当前没有配置任何设备。</Empty>
          )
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
  // hooks 必须先于任何条件返回执行（react-hooks 规则）
  const live = useLiveState()
  const authz = useAuthz()
  if (id === 'diagnostics') return <DiagnosticsRoute />
  const runtime = snapshot.equipment.find((entry) => entry.config.id === id)
  if (!runtime) {
    const loading = live !== null && live.status === 'connecting' && live.lastSuccessAt === null
    return (
      <Panel title="设备视图">
        {loading ? (
          <Empty>正在加载设备清单…（首次加载完成后自动显示；不是"设备不存在"）</Empty>
        ) : (
          <Empty>
            未找到设备 {id}（设备清单来自正式 API；离线时不显示 Mock 数据）
            <div className="mt-2 text-[11px] text-muted">
              若确定该设备存在，请检查：① 后端是否在线；② 你是否拥有该设备的作用域（无权限时本页不会展示业务数据）。
            </div>
          </Empty>
        )}
      </Panel>
    )
  }
  // 采集元数据（旧 `/api/v1/equipment*`，按现有契约不做作用域过滤）与业务数据可读性是两个概念，这里如实标注
  const businessReadable = authz.ready && authz.can('fact.read', runtime.config.id)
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
      {businessReadable ? null : (
        <div className="mt-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-200" data-testid="equipment-scope-note">
          本页的采集元数据（通信状态 / 数据质量 / 点位数 / 规则版本）来自正式采集 API；
          <b className="font-medium">业务数据（事实 / 周期 / OEE）对当前账号不可读</b>——你的角色在该设备上没有被授权。
        </div>
      )}
      <div className="mt-2 flex flex-wrap gap-3 text-[10.5px]">
        <Link className="text-accent-soft hover:underline" to="/production">进入生产业务</Link>
        <Link className="text-accent-soft hover:underline" to="/analysis">进入工艺与分析</Link>
        <Link className="text-accent-soft hover:underline" to="/governance">配置与治理</Link>
        <Link className="text-muted hover:underline" to="/equipment/diagnostics">采集诊断</Link>
      </div>
    </Panel>
  )
  // 无业务读权限：只呈现采集元数据与明确的权限提示，**不渲染**任何业务表单/事实面板
  if (!businessReadable) {
    return (
      <div className="grid gap-3">
        {unified}
        <Panel title="业务数据" right={<Badge tone="warn">无权限</Badge>}>
          <Empty data-testid="equipment-business-forbidden">
            当前账号在该设备上没有业务读权限（尚未获得该设备作用域的角色授权）。
            <div className="mt-2 text-[11px] text-muted">
              本页仅显示采集元数据（通信状态 / 数据质量 / 采集点位 / 规则版本）；业务事实、周期确认与 OEE 评价在获得授权前不展示，
              也不提供任何业务输入表单。
            </div>
          </Empty>
        </Panel>
      </div>
    )
  }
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
          采集与诊断可用；如需进入分析，需在配置中绑定工艺规则并通过审批发布。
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
