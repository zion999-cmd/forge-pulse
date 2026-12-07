import { useMemo, useState } from 'react'
import { useAppStore, useSnapshot } from '../../app/store'
import { ConfigRuntimeStatus, DeliveryDiagnosticsPanel } from '../../components/business/BusinessPanels'
import { useNow } from '../../hooks/useNow'
import { Badge, DemoHint, Dot, Empty, KeyValue, PageHeader, Panel } from '../../components/ui'
import { Icon } from '../../components/Icon'
import { formatDateTime, formatTime, relativeTime } from '../../services/format'
import { describeRule } from '../../models/rules'
import { QUALITY_LABEL } from '../../services/stats'
import { filterEvents } from '../../models/query'
import type { SignalPointConfig } from '../../models/types'

const ROLE_LABEL: Record<SignalPointConfig['role'], string> = {
  'cycle-start': '动作起点',
  'cycle-end': '到底 / 回位',
  'arc-detect': '焊弧检测',
  aux: '辅助点位',
}

const INTERFACES = [
  { purpose: '设备清单与点位配置', api: 'GET /api/equipment', note: '返回设备、Modbus 参数、点位映射与规则版本' },
  { purpose: '设备实时状态', api: 'GET /api/equipment/{id}/state', note: '通信状态、DI 电平、当前阶段与数据质量' },
  { purpose: '原始信号事件', api: 'GET /api/equipment/{id}/events?from&to', note: '分页查询，支持 kind/point/quality 过滤' },
  { purpose: '周期记录', api: 'GET /api/equipment/{id}/cycles?from&to', note: '已识别周期及分段耗时' },
  { purpose: '实时推送', api: 'WS /ws/signals', note: '信号边沿、阶段变化、通信与异常事件推送' },
  { purpose: '配置写入（现场）', api: 'PUT /api/equipment/{id}/points', note: '需要权限校验，演示模式禁用' },
]

export function DiagnosticsPage() {
  const snapshot = useSnapshot()
  const demo = useAppStore((s) => s.demo)
  /** Live 模式无演示控制器：Mock 专属操作一律不渲染、不调用 */
  const canDemo = demo !== null
  const now = useNow(500)

  // 零设备/异步加载/已选设备被移除：一律安全退化（不发散到首元素空引用）
  const [selectedId, setSelectedId] = useState<string>(() => snapshot.equipment[0]?.config.id ?? '')
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editingName, setEditingName] = useState('')
  const [newChannel, setNewChannel] = useState('')
  const [newName, setNewName] = useState('')
  const [message, setMessage] = useState<{ text: string; tone: 'ok' | 'warn' } | null>(null)

  const runtime = snapshot.equipment.find((e) => e.config.id === selectedId) ?? snapshot.equipment[0] ?? null

  const runtimeId = runtime?.config.id ?? ''
  const signalEvents = useMemo(
    () => (runtimeId === '' ? [] : [...filterEvents(snapshot.events, { equipmentIds: [runtimeId], kinds: ['signal'], limit: 60 })].reverse()),
    [snapshot, runtimeId],
  )
  const commEvents = useMemo(
    () => (runtimeId === '' ? [] : [...filterEvents(snapshot.events, { equipmentIds: [runtimeId], kinds: ['comm'], limit: 30 })].reverse()),
    [snapshot, runtimeId],
  )

  const pointName = (id: string) => runtime?.points.find((p) => p.id === id)?.name ?? id

  const notify = (text: string, tone: 'ok' | 'warn' = 'ok') => {
    setMessage({ text, tone })
    window.setTimeout(() => setMessage(null), 3200)
  }

  const startEdit = (point: SignalPointConfig) => {
    setEditingId(point.id)
    setEditingName(point.name)
  }

  const commitEdit = () => {
    if (!editingId) return
    const next = editingName.trim()
    if (!next) {
      notify('点位名称不能为空', 'warn')
      return
    }
    if (!demo) return
    demo.renamePoint(runtime.config.id, editingId, next)
    notify(`点位名称已更新为「${next}」（仅前端临时生效）`)
    setEditingId(null)
  }

  const addPoint = () => {
    const channel = newChannel.trim() || `DI-${String(runtime.points.length + 1).padStart(2, '0')}`
    if (runtime.points.some((p) => p.channel === channel)) {
      notify(`通道 ${channel} 已存在，请更换通道号`, 'warn')
      return
    }
    if (!demo) return
    demo.addPoint(runtime.config.id, { channel, name: newName })
    notify(`已新增临时点位 ${channel}：不写入设备配置、不产生配置草稿、刷新即失效；正式点位变更请走配置草稿流程`, 'warn')
    setNewChannel('')
    setNewName('')
  }

  const online = snapshot.equipment.filter((e) => e.state.commStatus !== 'offline').length

  // 零设备（API 离线 / 空清单 / 异步加载中）→ 明确空状态，不进入依赖 runtime 的渲染
  if (runtime === null) {
    return (
      <div className="space-y-4">
        <PageHeader title="采集诊断与点位配置" description="当前没有可用设备：请检查正式后端 /api/v1 与 Collector 状态。" />
        <div className="panel p-6">
          <Empty>暂无设备数据（OFFLINE / 空清单）。无需刷新页面：后端恢复后会自动重新接入。</Empty>
        </div>
        <DeliveryDiagnosticsPanel equipmentIds={[]} />
        <ConfigRuntimeStatus />
      </div>
    )
  }

  return (
    <div className="space-y-4">
      <PageHeader
        title="采集诊断与点位配置"
        description={
        canDemo
          ? '查看 Modbus TCP 通道、轮询参数、点位映射与信号变化；本页的点位新增/重命名仅在前端内存生效，不写库。'
          : '查看 Modbus TCP 通道、轮询参数、点位映射与信号变化；点位修改请在配置工作台完成（Live 模式不提供演示操作）。'
      }
        badge={<Badge tone="warn">前端临时调整（不写库）</Badge>}
        right={
          <div className="flex items-center gap-2">
            <Badge tone={online === snapshot.equipment.length ? 'ok' : 'warn'} dot>
              通信正常 {online}/{snapshot.equipment.length}
            </Badge>
            <span className="text-[11px] text-muted">规则版本 {runtime.rule.version}</span>
          </div>
        }
      />

      <DemoHint>
        <b>本页的点位新增 / 重命名 / 恢复默认 = 仅前端临时生效（内存态）</b>：不写入数据库、不修改设备采集配置、不产生配置草稿、
        刷新页面即恢复；<b>不构成正式配置变更</b>。正式的结构化点位编辑将在配置工作台（草稿 → 校验 → 审批 → 发布）中提供，
        当前请勿把这里的操作当作已下发到现场。
      </DemoHint>

      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        {snapshot.equipment.map((rt) => {
          const offline = rt.state.commStatus === 'offline'
          return (
            <button
              key={rt.config.id}
              type="button"
              onClick={() => setSelectedId(rt.config.id)}
              className={`panel px-3 py-2.5 text-left transition ${
                rt.config.id === runtime.config.id ? 'border-accent/50 bg-accent/[0.07]' : 'hover:border-edge-strong'
              }`}
            >
              <div className="flex items-center justify-between">
                <span className="text-[12.5px] font-medium text-slate-200">{rt.config.shortName}</span>
                <Dot tone={offline ? 'danger' : rt.state.commStatus === 'degraded' ? 'warn' : 'ok'} pulse={!offline} />
              </div>
              <div className="mono mt-1 text-[10px] text-muted">
                {rt.config.modbus.host}:{rt.config.modbus.port}
              </div>
              <div className="mt-1 flex items-center justify-between text-[10px]">
                <span className="text-muted">{rt.points.length} 个点位</span>
                <span className={offline ? 'text-red-400' : 'text-emerald-400'}>
                  {offline ? '离线' : '在线'}
                </span>
              </div>
            </button>
          )
        })}
      </div>

      <Panel
        title="Modbus TCP 通信一览"
        subtitle="四台设备的通信参数、最后一次成功通信与当前 DI 状态"
        right={<Badge tone="muted">轮询周期来自设备配置</Badge>}
        noBodyPad
      >
        <div className="overflow-x-auto">
          <table className="w-full min-w-[980px] border-collapse">
            <thead>
              <tr>
                <th className="table-head">设备</th>
                <th className="table-head">IP / 端口</th>
                <th className="table-head">Unit ID</th>
                <th className="table-head">轮询周期</th>
                <th className="table-head">通信状态</th>
                <th className="table-head">最后成功通信</th>
                <th className="table-head">往返耗时</th>
                <th className="table-head">当前 DI 状态</th>
                <th className="table-head">操作</th>
              </tr>
            </thead>
            <tbody>
              {snapshot.equipment.map((rt) => {
                const offline = rt.state.commStatus === 'offline'
                return (
                  <tr key={rt.config.id} className="transition hover:bg-white/[0.02]">
                    <td className="table-cell">
                      <div className="flex items-center gap-2">
                        <span className="text-slate-200">{rt.config.shortName}</span>
                        <span className="mono text-[10px] text-muted">{rt.config.code}</span>
                      </div>
                    </td>
                    <td className="table-cell mono">
                      {rt.config.modbus.host}:{rt.config.modbus.port}
                    </td>
                    <td className="table-cell mono">{rt.config.modbus.unitId}</td>
                    <td className="table-cell mono">{rt.config.modbus.pollIntervalMs} ms</td>
                    <td className="table-cell">
                      <Badge tone={offline ? 'danger' : rt.state.commStatus === 'degraded' ? 'warn' : 'ok'} dot>
                        {offline ? '中断' : rt.state.commStatus === 'degraded' ? '质量下降' : '正常'}
                      </Badge>
                    </td>
                    <td className="table-cell mono">
                      {rt.state.lastCommAt ? `${formatTime(rt.state.lastCommAt)}（${relativeTime(rt.state.lastCommAt, now)}）` : '--'}
                    </td>
                    <td className="table-cell mono">{rt.state.latencyMs != null ? `${rt.state.latencyMs} ms` : '--'}</td>
                    <td className="table-cell">
                      <div className="flex flex-wrap gap-1">
                        {rt.points.map((p) => {
                          const ps = rt.state.points[p.id]
                          return (
                            <span
                              key={p.id}
                              className={`mono rounded border px-1 py-0.5 text-[10px] ${
                                ps?.active
                                  ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                                  : 'border-edge text-muted'
                              }`}
                              title={p.name}
                            >
                              {p.channel}:{ps?.level ?? 0}
                            </span>
                          )
                        })}
                      </div>
                    </td>
                    <td className="table-cell">
                      <div className="flex gap-1">
                        {canDemo ? (
                          <button
                            type="button"
                            className="btn h-[24px] !px-1.5 text-[10px]"
                            onClick={() => demo?.setComm(rt.config.id, offline ? 'online' : 'offline')}
                          >
                            {offline ? '恢复' : '模拟中断'}
                          </button>
                        ) : null}
                        <button type="button" className="btn h-[24px] !px-1.5 text-[10px]" onClick={() => setSelectedId(rt.config.id)}>
                          配置
                        </button>
                      </div>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </Panel>

      <div className="grid grid-cols-1 gap-3 xl:grid-cols-12">
        <div className="space-y-3 xl:col-span-8">
          <Panel
            title={`${runtime.config.name} · 点位映射`}
            subtitle="DI 与传感器映射由配置定义，数量不固定；演示新增点位默认未绑定真实传感器"
            right={
              <div className="flex items-center gap-2">
                <Badge tone="muted">{runtime.points.length} 路</Badge>
                {canDemo ? (
                  <button
                    type="button"
                    data-testid="restore-points"
                    className="btn h-[26px] text-[11px]"
                    onClick={() => {
                      demo?.restorePoints(runtime.config.id)
                      notify('已恢复临时点位列（未写入设备配置）', 'warn')
                    }}
                  >
                    <Icon name="refresh" size={11} />
                    恢复默认
                  </button>
                ) : null}
              </div>
            }
            noBodyPad
          >
            <div className="overflow-x-auto">
              <table className="w-full min-w-[880px] border-collapse">
                <thead>
                  <tr>
                    <th className="table-head">通道</th>
                    <th className="table-head">点位名称</th>
                    <th className="table-head">传感器 / 说明</th>
                    <th className="table-head">寄存器 @ 地址</th>
                    <th className="table-head">有效电平</th>
                    <th className="table-head">触发边沿</th>
                    <th className="table-head">角色</th>
                    <th className="table-head">状态</th>
                    <th className="table-head">实时</th>
                    <th className="table-head">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {runtime.points.map((p) => {
                    const ps = runtime.state.points[p.id]
                    return (
                      <tr key={p.id} data-testid="point-row" data-point-id={p.id} className="transition hover:bg-white/[0.02]">
                        <td className="table-cell mono text-slate-300">{p.channel}</td>
                        <td className="table-cell">
                          {editingId === p.id ? (
                            <div className="flex items-center gap-1">
                              <input
                                autoFocus
                                className="field h-7 w-[130px]"
                                value={editingName}
                                onChange={(e) => setEditingName(e.target.value)}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') commitEdit()
                                  if (e.key === 'Escape') setEditingId(null)
                                }}
                              />
                              <button type="button" className="btn h-7 w-7 !px-0" onClick={commitEdit}>
                                <Icon name="check" size={12} className="text-emerald-400" />
                              </button>
                              <button type="button" className="btn h-7 w-7 !px-0" onClick={() => setEditingId(null)}>
                                <Icon name="close" size={12} />
                              </button>
                            </div>
                          ) : (
                            <span className="text-slate-200">{p.name}</span>
                          )}
                        </td>
                        <td className="table-cell max-w-[220px] truncate text-[10.5px] text-muted">{p.sensorName}</td>
                        <td className="table-cell mono text-[10.5px]">
                          {p.registerType === 'discrete-input' ? 'DI' : p.registerType} @ {p.address}
                        </td>
                        <td className="table-cell mono">{p.activeLevel}</td>
                        <td className="table-cell text-[10.5px] text-muted">
                          {p.triggerEdge === 'both' ? '双沿' : p.triggerEdge === 'rising' ? '上升沿' : '下降沿'}
                        </td>
                        <td className="table-cell text-[10.5px] text-muted">{ROLE_LABEL[p.role]}</td>
                        <td className="table-cell">
                          <div className="flex flex-wrap gap-1">
                            {p.simulated && <Badge tone="info">演示新增</Badge>}
                            {!p.verified && <Badge tone="warn">待核实</Badge>}
                            {p.verified && <Badge tone="ok">已确认</Badge>}
                          </div>
                        </td>
                        <td className="table-cell">
                          <span className={`mono ${ps?.active ? 'text-emerald-400' : 'text-slate-500'}`}>
                            {ps?.level ?? 0}
                          </span>
                          <span className="ml-1 text-[10px] text-muted">{ps?.active ? '有效' : '无效'}</span>
                        </td>
                        <td className="table-cell">
                          <div className="flex gap-1">
                            {canDemo ? (
                              <>
                                <button type="button" className="btn h-[24px] w-[24px] !px-0" title="重命名" onClick={() => startEdit(p)}>
                                  <Icon name="edit" size={11} />
                                </button>
                                {p.simulated && (
                                  <button
                                    type="button"
                                    className="btn h-[24px] w-[24px] !px-0 hover:border-red-500/40 hover:text-red-300"
                                    title="删除演示点位"
                                    onClick={() => {
                                      demo?.removePoint(runtime.config.id, p.id)
                                      notify(`已删除模拟点位 ${p.channel}`)
                                    }}
                                  >
                                    <Icon name="trash" size={11} />
                                  </button>
                                )}
                              </>
                            ) : null}
                          </div>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>

            <div className="flex flex-wrap items-end gap-2 border-t border-edge px-3 py-2.5">
              <div>
                <div className="mb-1 text-[10px] text-muted">新增通道</div>
                <input
                  data-testid="new-point-channel"
                  className="field w-[110px]"
                  placeholder={`DI-${String(runtime.points.length + 1).padStart(2, '0')}`}
                  value={newChannel}
                  onChange={(e) => setNewChannel(e.target.value)}
                />
              </div>
              <div>
                <div className="mb-1 text-[10px] text-muted">点位名称</div>
                <input
                  data-testid="new-point-name"
                  className="field w-[170px]"
                  placeholder="例如：上模温度（模拟）"
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && addPoint()}
                />
              </div>
              {canDemo ? (
                <button type="button" data-testid="add-point" className="btn btn-primary h-8" onClick={addPoint}>
                  <Icon name="plus" size={12} />
                  新增模拟点位
                </button>
              ) : null}
              <span className="text-[10px] text-muted">
                新增点位仅用于演示配置验证，不会产生真实信号，也不会影响其他设备。
              </span>
            </div>
          </Panel>

          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            <Panel title="最近信号变化" subtitle="原始 DI 边沿事件（本设备）" noBodyPad>
              <div className="max-h-[280px] overflow-y-auto">
                {signalEvents.length === 0 ? (
                  <Empty>暂无信号变化</Empty>
                ) : (
                  <ul className="divide-y divide-edge/60">
                    {signalEvents.slice(0, 14).map((ev) => {
                      if (ev.kind !== 'signal') return null
                      return (
                        <li key={ev.id} className="flex items-center justify-between gap-2 px-3 py-1.5">
                          <div className="flex min-w-0 items-center gap-2">
                            <span className="mono w-[64px] shrink-0 text-[10px] text-muted">{formatTime(ev.ts)}</span>
                            <span className="mono rounded bg-white/[0.05] px-1 text-[10px] text-slate-300">{ev.channel}</span>
                            <span className="truncate text-[11px] text-slate-300">{pointName(ev.pointId)}</span>
                          </div>
                          <div className="flex shrink-0 items-center gap-1.5">
                            <span className={`mono text-[10.5px] ${ev.level === 1 ? 'text-emerald-400' : 'text-slate-500'}`}>
                              {ev.edge === 'rising' ? '↑' : '↓'} {ev.level}
                            </span>
                            <span
                              className={`text-[10px] ${
                                ev.quality === 'good' ? 'text-muted' : ev.quality === 'uncertain' ? 'text-amber-400' : 'text-red-400'
                              }`}
                            >
                              {QUALITY_LABEL[ev.quality]}
                            </span>
                          </div>
                        </li>
                      )
                    })}
                  </ul>
                )}
              </div>
            </Panel>

            <Panel title="通信异常记录" subtitle="连接中断 / 质量下降 / 恢复" noBodyPad>
              <div className="max-h-[280px] overflow-y-auto">
                {commEvents.length === 0 ? (
                  <Empty>无通信异常记录</Empty>
                ) : (
                  <ul className="divide-y divide-edge/60">
                    {commEvents.slice(0, 12).map((ev) => {
                      if (ev.kind !== 'comm') return null
                      return (
                        <li key={ev.id} className="px-3 py-1.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className="flex items-center gap-1.5 text-[11px]">
                              <Dot tone={ev.status === 'offline' ? 'danger' : ev.status === 'degraded' ? 'warn' : 'ok'} />
                              <span className={ev.status === 'offline' ? 'text-red-300' : ev.status === 'degraded' ? 'text-amber-300' : 'text-emerald-300'}>
                                {ev.status === 'offline' ? '通信中断' : ev.status === 'degraded' ? '质量下降' : '通信恢复'}
                              </span>
                            </span>
                            <span className="mono text-[10px] text-muted">{formatDateTime(ev.ts)}</span>
                          </div>
                          <div className="mt-0.5 text-[10px] text-muted">{ev.detail}</div>
                        </li>
                      )
                    })}
                  </ul>
                )}
              </div>
            </Panel>
          </div>
        </div>

        <div className="space-y-3 xl:col-span-4">
          <Panel
            title="Modbus 模块信息"
            subtitle={`${runtime.config.name} · 采集通道`}
            right={<Badge tone={runtime.state.commStatus === 'offline' ? 'danger' : 'ok'} dot>{runtime.state.commStatus === 'offline' ? '离线' : '在线'}</Badge>}
          >
            <KeyValue
              columns={2}
              items={[
                { key: 'IP 地址', value: runtime.config.modbus.host },
                { key: '端口', value: runtime.config.modbus.port },
                { key: 'Unit ID', value: runtime.config.modbus.unitId },
                { key: '轮询周期', value: `${runtime.config.modbus.pollIntervalMs} ms` },
                { key: '超时', value: `${runtime.config.modbus.timeoutMs} ms` },
                { key: '寄存器类型', value: 'Discrete Input' },
                { key: '最后成功通信', value: runtime.state.lastCommAt ? formatTime(runtime.state.lastCommAt) : '--' },
                { key: '往返耗时', value: runtime.state.latencyMs != null ? `${runtime.state.latencyMs} ms` : '--' },
              ]}
            />
          </Panel>

          <Panel
            title="当前阶段规则"
            subtitle={`${runtime.rule.version}`}
            right={<Badge tone={runtime.rule.verified ? 'ok' : 'warn'}>{runtime.rule.verified ? '已核实' : '待现场核实'}</Badge>}
          >
            <dl className="space-y-1.5 text-[10.5px]">
              {describeRule(runtime.rule).map((item) => (
                <div key={item.key} className="flex items-center justify-between gap-2 border-b border-edge/40 pb-1">
                  <dt className="text-muted">{item.key}</dt>
                  <dd className="mono text-right text-slate-300">{item.value}</dd>
                </div>
              ))}
            </dl>
            <div className="mt-2.5 rounded-md border border-amber-500/20 bg-amber-500/[0.06] px-2 py-1.5 text-[10px] leading-relaxed text-amber-200/80">
              规则中的有效电平、触发边沿与到底/回位判定条件均来自可编辑配置，现场核实后需更新规则版本号。
            </div>
          </Panel>

          <Panel title="对接真实采集服务接口清单" subtitle="替换 Mock Provider 所需的数据契约" noBodyPad>
            <div className="max-h-[300px] overflow-y-auto">
              <table className="w-full border-collapse">
                <thead>
                  <tr>
                    <th className="table-head">用途</th>
                    <th className="table-head">接口</th>
                  </tr>
                </thead>
                <tbody>
                  {INTERFACES.map((i) => (
                    <tr key={i.api}>
                      <td className="table-cell text-[10.5px]">{i.purpose}</td>
                      <td className="table-cell">
                        <div className="mono text-[10px] text-accent-soft">{i.api}</div>
                        <div className="mt-0.5 text-[10px] text-muted">{i.note}</div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Panel>
        </div>
      </div>

      {message && (
        <div
          className={`fixed bottom-5 left-1/2 z-50 -translate-x-1/2 rounded-lg border px-4 py-2 text-[12px] shadow-xl ${
            message.tone === 'ok'
              ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-200'
              : 'border-amber-500/40 bg-amber-500/10 text-amber-200'
          }`}
        >
          {message.text}
        </div>
      )}
      <div className="mt-4 grid grid-cols-1 gap-4 xl:grid-cols-2">
        <DeliveryDiagnosticsPanel equipmentIds={snapshot.equipment.map((entry) => entry.config.id)} />
        <ConfigRuntimeStatus />
      </div>
    </div>
  )
}
