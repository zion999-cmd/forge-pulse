/**
 * 配置可视化编辑器（四设备七点范围内的既有 PlantConfig 契约字段）
 *
 * 纪律：
 *  - **不新增配置模型**：只编辑 `server/config/plant.poc.json` 里已存在的字段；
 *  - 编辑结果写回同一份草稿 JSON，校验/草稿/审批/生效/回滚仍由既有 API 完成；
 *  - 表单不直接调用服务端写接口，也不修改已生效配置。
 */
import { useEffect, useMemo, useState } from 'react'

export interface Endpoint { endpointId: string; collectorId?: string; protocol?: string; host?: string; port?: number; unitId?: number; pollIntervalMs?: number; timeoutMs?: number; status?: string }
export interface Channel { channelId: string; endpointId: string; registerType?: string; address?: number; dataType?: string; activeLevel?: number; debounceMs?: number }
export interface Point { pointId: string; equipmentId: string; code?: string; name?: string; signalType?: string; role?: string }
export interface Binding { bindingId: string; pointId: string; channelId: string; effectiveFrom?: number; effectiveTo?: number | null }
export interface PlantConfigShape {
  equipment?: Array<{ equipmentId: string; name?: string; code?: string; equipmentTypeId?: string }>
  endpoints?: Endpoint[]
  channels?: Channel[]
  points?: Point[]
  bindings?: Binding[]
  [key: string]: unknown
}

interface Props {
  config: PlantConfigShape
  onChange: (next: PlantConfigShape) => void
  disabled?: boolean
  /** 读取配置被服务端拒绝（403）时为 true：空列表必须说明是无权限，而不是"没有设备" */
  forbidden?: boolean
}

const toNumber = (value: string): number | null => {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

export function StructuredConfigEditor({ config, onChange, disabled = false, forbidden = false }: Props) {
  const equipment = config.equipment ?? []
  const [equipmentId, setEquipmentId] = useState<string>(equipment[0]?.equipmentId ?? '')

  // 配置异步载入后设备列表才出现：同步选中项，避免停在空字符串导致"无点位/无端点"
  useEffect(() => {
    if (equipment.length === 0) return
    if (!equipment.some((entry) => entry.equipmentId === equipmentId)) {
      setEquipmentId(equipment[0].equipmentId)
    }
  }, [equipment, equipmentId])

  const endpoint = useMemo(() => {
    const point = config.points?.find((entry) => entry.equipmentId === equipmentId)
    const binding = config.bindings?.find((entry) => entry.pointId === point?.pointId)
    const channel = config.channels?.find((entry) => entry.channelId === binding?.channelId)
    return config.endpoints?.find((entry) => entry.endpointId === channel?.endpointId) ?? null
  }, [config, equipmentId])
  const pointsOfDevice = useMemo(() => (config.points ?? []).filter((entry) => entry.equipmentId === equipmentId), [config, equipmentId])

  const patch = (updater: (draft: PlantConfigShape) => void): void => {
    const draft = JSON.parse(JSON.stringify(config)) as PlantConfigShape
    updater(draft)
    onChange(draft)
  }

  const setEndpointField = (field: keyof Endpoint, value: string | number): void => {
    if (!endpoint) return
    patch((draft) => {
      const target = draft.endpoints?.find((entry) => entry.endpointId === endpoint.endpointId)
      if (target) (target as unknown as Record<string, unknown>)[field as string] = value
    })
  }

  const setChannelField = (pointId: string, field: keyof Channel, value: string | number): void => {
    patch((draft) => {
      const binding = draft.bindings?.find((entry) => entry.pointId === pointId)
      const channel = draft.channels?.find((entry) => entry.channelId === binding?.channelId)
      if (channel) (channel as unknown as Record<string, unknown>)[field as string] = value
    })
  }

  const setPointField = (pointId: string, field: keyof Point, value: string): void => {
    patch((draft) => {
      const point = draft.points?.find((entry) => entry.pointId === pointId)
      if (point) (point as unknown as Record<string, unknown>)[field as string] = value
    })
  }

  const fieldClass = 'mt-1 w-full rounded-md border border-edge bg-base-900 px-2 py-1.5 text-[11.5px] text-slate-200 disabled:opacity-50'

  if (equipment.length === 0) {
    // 区分"确实没有设备"与"没有权限读取配置（403）"：后者不得显示成空配置
    return (
      <div className="text-[11.5px] text-muted" data-testid="structured-config-empty">
        {forbidden
          ? '权限不足（403）：当前账号无配置读权限，无法载入设备基线（不是"配置中没有任何设备"）。'
          : '配置中没有任何设备：先用工程师 JSON 编辑补齐设备基线。'}
      </div>
    )
  }

  return (
    <div className="grid gap-3" data-testid="structured-config-editor">
      <div className="flex flex-wrap items-end gap-3">
        <label className="text-[11.5px] text-muted">
          设备
          <select
            data-testid="config-device-select"
            className={fieldClass}
            value={equipmentId}
            disabled={disabled}
            onChange={(event) => setEquipmentId(event.target.value)}
          >
            {equipment.map((entry) => (
              <option key={entry.equipmentId} value={entry.equipmentId}>
                {entry.name ?? entry.equipmentId}（{entry.equipmentId}）
              </option>
            ))}
          </select>
        </label>
        <span className="text-[11px] text-muted" data-testid="config-endpoint-summary">
          {endpoint === null ? '该设备尚无端点（需先建立点位-通道-端点绑定）' : `端点 ${endpoint.endpointId}（${endpoint.protocol ?? 'modbus-tcp'}）`}
        </span>
      </div>

      {endpoint !== null && (
        <div className="rounded-lg border border-edge p-2.5">
          <div className="mb-1.5 text-[11.5px] font-medium text-slate-200">端点通信参数</div>
          <div className="grid gap-2 md:grid-cols-3">
            <label className="text-[11px] text-muted">
              Host
              <input data-testid="config-endpoint-host" className={fieldClass} disabled={disabled} value={String(endpoint.host ?? '')} onChange={(event) => setEndpointField('host', event.target.value)} />
            </label>
            <label className="text-[11px] text-muted">
              Port
              <input data-testid="config-endpoint-port" type="number" className={fieldClass} disabled={disabled} value={String(endpoint.port ?? '')} onChange={(event) => { const value = toNumber(event.target.value); if (value !== null) setEndpointField('port', value) }} />
            </label>
            <label className="text-[11px] text-muted">
              Unit ID
              <input data-testid="config-endpoint-unit" type="number" className={fieldClass} disabled={disabled} value={String(endpoint.unitId ?? '')} onChange={(event) => { const value = toNumber(event.target.value); if (value !== null) setEndpointField('unitId', value) }} />
            </label>
            <label className="text-[11px] text-muted">
              轮询周期（毫秒）
              <input data-testid="config-endpoint-poll" type="number" className={fieldClass} disabled={disabled} value={String(endpoint.pollIntervalMs ?? '')} onChange={(event) => { const value = toNumber(event.target.value); if (value !== null) setEndpointField('pollIntervalMs', value) }} />
            </label>
            <label className="text-[11px] text-muted">
              超时（毫秒）
              <input data-testid="config-endpoint-timeout" type="number" className={fieldClass} disabled={disabled} value={String(endpoint.timeoutMs ?? '')} onChange={(event) => { const value = toNumber(event.target.value); if (value !== null) setEndpointField('timeoutMs', value) }} />
            </label>
          </div>
        </div>
      )}

      <div className="rounded-lg border border-edge p-2.5">
        <div className="mb-1.5 text-[11.5px] font-medium text-slate-200">采集点位与通道参数（{pointsOfDevice.length} 个）</div>
        <div className="space-y-2">
          {pointsOfDevice.map((point) => {
            const binding = config.bindings?.find((entry) => entry.pointId === point.pointId)
            const channel = config.channels?.find((entry) => entry.channelId === binding?.channelId)
            return (
              <div key={point.pointId} className="rounded-md border border-edge/70 p-2" data-testid={`config-point-${point.pointId}`}>
                <div className="flex items-center justify-between text-[11.5px] text-slate-200">
                  <span className="mono">{point.pointId}</span>
                  <span className="text-[10.5px] text-muted">{channel?.registerType ?? '无通道'} @ {channel?.address ?? '—'}</span>
                </div>
                <div className="mt-1.5 grid gap-2 md:grid-cols-4">
                  <label className="text-[10.5px] text-muted">
                    点位名称
                    <input className={fieldClass} disabled={disabled} value={String(point.name ?? '')} onChange={(event) => setPointField(point.pointId, 'name', event.target.value)} />
                  </label>
                  <label className="text-[10.5px] text-muted">
                    寄存器地址
                    <input data-testid={`config-channel-address-${point.pointId}`} type="number" className={fieldClass} disabled={disabled || channel === undefined} value={String(channel?.address ?? '')} onChange={(event) => { const value = toNumber(event.target.value); if (value !== null) setChannelField(point.pointId, 'address', value) }} />
                  </label>
                  <label className="text-[10.5px] text-muted">
                    有效电平
                    <select data-testid={`config-channel-activeLevel-${point.pointId}`} className={fieldClass} disabled={disabled || channel === undefined} value={String(channel?.activeLevel ?? 1)} onChange={(event) => setChannelField(point.pointId, 'activeLevel', Number(event.target.value))}>
                      <option value="1">1（高电平有效）</option>
                      <option value="0">0（低电平有效）</option>
                    </select>
                  </label>
                  <label className="text-[10.5px] text-muted">
                    去抖（毫秒）
                    <input data-testid={`config-channel-debounce-${point.pointId}`} type="number" className={fieldClass} disabled={disabled || channel === undefined} value={String(channel?.debounceMs ?? '')} onChange={(event) => { const value = toNumber(event.target.value); if (value !== null) setChannelField(point.pointId, 'debounceMs', value) }} />
                  </label>
                </div>
              </div>
            )
          })}
          {pointsOfDevice.length === 0 && <div className="text-[11px] text-muted">该设备暂无点位。</div>}
        </div>
      </div>
    </div>
  )
}

/** 变更差异：只比较被编辑实体的关键字段（保存草稿前确认） */
export function configDiff(before: PlantConfigShape | null, after: PlantConfigShape): string[] {
  if (before === null) return ['（无可比较基线）']
  const changes: string[] = []
  // 实体集合本身的变化必须可见：只在新增/删除时提示，不能报"无字段变更"
  const setDiff = (label: string, beforeIds: string[], afterIds: string[]): void => {
    const added = afterIds.filter((id) => !beforeIds.includes(id))
    const removed = beforeIds.filter((id) => !afterIds.includes(id))
    if (added.length > 0) changes.push(`新增${label}：${added.join(', ')}`)
    if (removed.length > 0) changes.push(`删除${label}：${removed.join(', ')}`)
  }
  setDiff('设备', (before.equipment ?? []).map((e) => e.equipmentId), (after.equipment ?? []).map((e) => e.equipmentId))
  setDiff('端点', (before.endpoints ?? []).map((e) => e.endpointId), (after.endpoints ?? []).map((e) => e.endpointId))
  setDiff('通道', (before.channels ?? []).map((e) => e.channelId), (after.channels ?? []).map((e) => e.channelId))
  setDiff('点位', (before.points ?? []).map((e) => e.pointId), (after.points ?? []).map((e) => e.pointId))
  setDiff('绑定', (before.bindings ?? []).map((e) => e.bindingId), (after.bindings ?? []).map((e) => e.bindingId))
  const compare = (label: string, left: Record<string, unknown> | undefined, right: Record<string, unknown> | undefined, keys: string[]): void => {
    if (!left || !right) return
    for (const key of keys) {
      const a = JSON.stringify(left[key] ?? null)
      const b = JSON.stringify(right[key] ?? null)
      if (a !== b) changes.push(`${label}.${key}: ${a} → ${b}`)
    }
  }
  for (const endpoint of after.endpoints ?? []) {
    compare(`端点 ${endpoint.endpointId}`,
      before.endpoints?.find((entry) => entry.endpointId === endpoint.endpointId) as unknown as Record<string, unknown>,
      endpoint as unknown as Record<string, unknown>,
      ['host', 'port', 'unitId', 'pollIntervalMs', 'timeoutMs'])
  }
  for (const channel of after.channels ?? []) {
    compare(`通道 ${channel.channelId}`,
      before.channels?.find((entry) => entry.channelId === channel.channelId) as unknown as Record<string, unknown>,
      channel as unknown as Record<string, unknown>,
      ['address', 'activeLevel', 'debounceMs', 'registerType', 'dataType'])
  }
  for (const point of after.points ?? []) {
    compare(`点位 ${point.pointId}`,
      before.points?.find((entry) => entry.pointId === point.pointId) as unknown as Record<string, unknown>,
      point as unknown as Record<string, unknown>,
      ['name', 'code', 'signalType', 'role'])
  }
  return changes.length > 0 ? changes : ['无字段变更']
}
