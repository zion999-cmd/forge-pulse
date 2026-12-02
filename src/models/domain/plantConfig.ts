import type { EquipmentConfig, SignalPointConfig } from '../types'
import {
  findActiveBindingConflicts,
  type AcquisitionChannel,
  type AcquisitionEndpoint,
  type Collector,
  type SignalBinding,
  type SignalPoint,
} from './acquisition'
import type {
  EquipmentRuleBinding,
  ProcessPhaseDefinition,
  RuleDefinition,
  RuleVersion,
  SignalRoleBinding,
} from './rules'
import {
  lineAt,
  ruleVersionBindingAt,
  type Equipment,
  type EquipmentAssignment,
  type EquipmentType,
  type Factory,
  type ProductionLine,
  type Workshop,
} from './index'
import { getRuleImplementation } from './ruleRegistry'
import type {
  CountRecord,
  DowntimeReasonDefinition,
  DowntimeRecord,
  EquipmentOperatingState,
  MetricDefinition,
  MetricRuleVersion,
  ProductionContext,
  ShiftDefinition,
  ShiftInstance,
} from './oee'

/**
 * P004 — 产品级配置包（Plant Config）
 *
 * 一份配置描述：资源层级 + 采集资源 + 规则绑定 + （可选）OEE 基础数据。
 * 配置带 `configVersion`，可整体校验、生效、回滚；设备/点位/绑定的**身份不随配置版本变化**。
 */

export interface OeeSampleBundle {
  shifts: ShiftDefinition[]
  shiftInstances: ShiftInstance[]
  productionContexts: ProductionContext[]
  operatingStates: EquipmentOperatingState[]
  downtimeReasons: DowntimeReasonDefinition[]
  downtimes: DowntimeRecord[]
  counts: CountRecord[]
  metrics: MetricDefinition[]
  metricRuleVersions: MetricRuleVersion[]
}

export interface PlantConfig {
  configVersion: string
  createdAt: number
  note?: string
  factories: Factory[]
  workshops: Workshop[]
  lines: ProductionLine[]
  equipmentTypes: EquipmentType[]
  equipment: Equipment[]
  assignments: EquipmentAssignment[]
  collectors: Collector[]
  endpoints: AcquisitionEndpoint[]
  channels: AcquisitionChannel[]
  points: SignalPoint[]
  bindings: SignalBinding[]
  ruleDefinitions: RuleDefinition[]
  ruleVersions: RuleVersion[]
  equipmentRuleBindings: EquipmentRuleBinding[]
  roleBindings: SignalRoleBinding[]
  phaseDefinitions: ProcessPhaseDefinition[]
  /**
   * P011 W1：配置期数据来源声明（**可选**，向后兼容）。
   * 缺省按 `SIMULATION` + 未现场验证处理（见 `dataSource.ts`）。
   */
  dataSource?: {
    mode?: string
    fieldVerified?: boolean
    basis?: string
  }
  oee?: OeeSampleBundle
}

export interface ValidationIssue {
  severity: 'error' | 'warning'
  code: string
  message: string
  path?: string
}

const err = (code: string, message: string, path?: string): ValidationIssue => ({
  severity: 'error',
  code,
  message,
  path,
})
const warn = (code: string, message: string, path?: string): ValidationIssue => ({
  severity: 'warning',
  code,
  message,
  path,
})

/* ------------------------------------------------------------------ */
/* 校验                                                               */
/* ------------------------------------------------------------------ */

export function validatePlantConfig(plant: PlantConfig): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  const idSets: [string, { id: string }[]][] = [
    ['factory', plant.factories.map((f) => ({ id: f.factoryId }))],
    ['workshop', plant.workshops.map((w) => ({ id: w.workshopId }))],
    ['line', plant.lines.map((l) => ({ id: l.lineId }))],
    ['equipmentType', plant.equipmentTypes.map((t) => ({ id: t.equipmentTypeId }))],
    ['equipment', plant.equipment.map((e) => ({ id: e.equipmentId }))],
    ['collector', plant.collectors.map((c) => ({ id: c.collectorId }))],
    ['endpoint', plant.endpoints.map((e) => ({ id: e.endpointId }))],
    ['channel', plant.channels.map((c) => ({ id: c.channelId }))],
    ['point', plant.points.map((p) => ({ id: p.pointId }))],
    ['ruleDefinition', plant.ruleDefinitions.map((r) => ({ id: r.ruleId }))],
    ['ruleVersion', plant.ruleVersions.map((r) => ({ id: r.ruleVersionId }))],
    ['assignment', plant.assignments.map((a) => ({ id: a.assignmentId }))],
    ['binding', plant.bindings.map((b) => ({ id: b.bindingId }))],
    ['roleBinding', plant.roleBindings.map((b) => ({ id: b.bindingId }))],
    ['equipmentRuleBinding', plant.equipmentRuleBindings.map((b) => ({ id: b.bindingId }))],
  ]
  for (const [label, items] of idSets) {
    const seen = new Set<string>()
    for (const item of items) {
      if (!item.id) issues.push(err(`${label}.missing_id`, `${label} 存在空 ID`))
      else if (seen.has(item.id)) issues.push(err(`${label}.duplicate_id`, `${label} ID 重复：${item.id}`, item.id))
      seen.add(item.id)
    }
  }

  const factoryIds = new Set(plant.factories.map((f) => f.factoryId))
  const workshopIds = new Set(plant.workshops.map((w) => w.workshopId))
  const lineIds = new Set(plant.lines.map((l) => l.lineId))
  const typeIds = new Set(plant.equipmentTypes.map((t) => t.equipmentTypeId))
  const equipmentIds = new Set(plant.equipment.map((e) => e.equipmentId))
  const collectorIds = new Set(plant.collectors.map((c) => c.collectorId))
  const endpointIds = new Set(plant.endpoints.map((e) => e.endpointId))
  const channelIds = new Set(plant.channels.map((c) => c.channelId))
  const pointIds = new Set(plant.points.map((p) => p.pointId))
  const ruleIds = new Set(plant.ruleDefinitions.map((r) => r.ruleId))
  const ruleVersionIds = new Set(plant.ruleVersions.map((r) => r.ruleVersionId))

  // 资源层级
  for (const w of plant.workshops) {
    if (!factoryIds.has(w.factoryId)) issues.push(err('workshop.factory_missing', `车间 ${w.workshopId} 的工厂不存在`, w.workshopId))
  }
  for (const l of plant.lines) {
    if (!workshopIds.has(l.workshopId)) issues.push(err('line.workshop_missing', `产线 ${l.lineId} 的车间不存在`, l.lineId))
  }
  for (const e of plant.equipment) {
    if (!typeIds.has(e.equipmentTypeId)) {
      issues.push(err('equipment.type_missing', `设备 ${e.equipmentId} 的设备类型 ${e.equipmentTypeId} 不存在`, e.equipmentId))
    }
  }
  for (const a of plant.assignments) {
    if (!equipmentIds.has(a.equipmentId)) issues.push(err('assignment.equipment_missing', `归属的设备不存在：${a.equipmentId}`, a.assignmentId))
    if (!lineIds.has(a.lineId)) issues.push(err('assignment.line_missing', `归属的产线不存在：${a.lineId}`, a.assignmentId))
    if (a.effectiveTo != null && a.effectiveTo <= a.effectiveFrom) {
      issues.push(err('assignment.time_order', `归属区间非法：${a.assignmentId}`, a.assignmentId))
    }
  }
  // 同一设备归属区间不得重叠
  const byEquipment = new Map<string, EquipmentAssignment[]>()
  for (const a of plant.assignments) {
    const list = byEquipment.get(a.equipmentId) ?? []
    list.push(a)
    byEquipment.set(a.equipmentId, list)
  }
  for (const [equipmentId, list] of byEquipment) {
    const sorted = [...list].sort((x, y) => x.effectiveFrom - y.effectiveFrom)
    for (let i = 1; i < sorted.length; i++) {
      const prevEnd = sorted[i - 1].effectiveTo ?? Number.POSITIVE_INFINITY
      if (sorted[i].effectiveFrom < prevEnd) {
        issues.push(err('assignment.overlap', `设备 ${equipmentId} 的归属区间重叠`, equipmentId))
      }
    }
  }

  // 采集资源
  for (const ep of plant.endpoints) {
    if (!collectorIds.has(ep.collectorId)) {
      issues.push(err('endpoint.collector_missing', `端点 ${ep.endpointId} 的采集器不存在`, ep.endpointId))
    }
    if (!Number.isInteger(ep.port) || ep.port <= 0) {
      issues.push(err('endpoint.invalid_port', `端点 ${ep.endpointId} 端口非法`, ep.endpointId))
    }
  }
  for (const ch of plant.channels) {
    if (!endpointIds.has(ch.endpointId)) {
      issues.push(err('channel.endpoint_missing', `通道 ${ch.channelId} 的端点不存在`, ch.channelId))
    }
    if (ch.address < 0) issues.push(err('channel.invalid_address', `通道 ${ch.channelId} 地址非法`, ch.channelId))
    const needsBit = ch.registerType === 'input-register' || ch.registerType === 'holding-register'
    if (needsBit && (ch.bit == null || ch.bit < 0 || ch.bit > 15)) {
      issues.push(err('channel.invalid_bit', `通道 ${ch.channelId} 为寄存器类型，bit 必须在 0-15`, ch.channelId))
    }
  }
  for (const p of plant.points) {
    if (!equipmentIds.has(p.equipmentId)) {
      issues.push(err('point.equipment_missing', `逻辑点位 ${p.pointId} 的设备不存在`, p.pointId))
    }
  }
  // 同设备内 code 唯一
  const codeSeen = new Map<string, Set<string>>()
  for (const p of plant.points) {
    const set = codeSeen.get(p.equipmentId) ?? new Set<string>()
    if (set.has(p.code)) issues.push(err('point.duplicate_code', `设备 ${p.equipmentId} 点位 code 重复：${p.code}`, p.pointId))
    set.add(p.code)
    codeSeen.set(p.equipmentId, set)
  }
  for (const b of plant.bindings) {
    if (!pointIds.has(b.pointId)) issues.push(err('binding.point_missing', `绑定 ${b.bindingId} 的点位不存在`, b.bindingId))
    if (!channelIds.has(b.channelId)) issues.push(err('binding.channel_missing', `绑定 ${b.bindingId} 的通道不存在`, b.bindingId))
    if (b.effectiveTo != null && b.effectiveTo <= b.effectiveFrom) {
      issues.push(err('binding.time_order', `绑定区间非法：${b.bindingId}`, b.bindingId))
    }
  }
  for (const conflict of findActiveBindingConflicts(plant.bindings)) {
    issues.push(err('binding.conflict', `点位存在重叠的活动绑定：${conflict}`))
  }

  // 规则
  for (const rd of plant.ruleDefinitions) {
    if (!typeIds.has(rd.equipmentTypeId)) {
      issues.push(err('ruleDefinition.type_missing', `规则定义 ${rd.ruleId} 的设备类型不存在`, rd.ruleId))
    }
    if (!getRuleImplementation(rd.implementationKey)) {
      issues.push(
        err(
          'ruleDefinition.implementation_unknown',
          `规则定义 ${rd.ruleId} 使用了未注册的实现：${rd.implementationKey}`,
          rd.ruleId,
        ),
      )
    }
  }
  for (const rv of plant.ruleVersions) {
    if (!ruleIds.has(rv.ruleId)) issues.push(err('ruleVersion.rule_missing', `规则版本 ${rv.ruleVersionId} 的规则定义不存在`, rv.ruleVersionId))
  }
  for (const b of plant.equipmentRuleBindings) {
    if (!equipmentIds.has(b.equipmentId)) issues.push(err('ruleBinding.equipment_missing', `规则绑定 ${b.bindingId} 的设备不存在`, b.bindingId))
    if (!ruleVersionIds.has(b.ruleVersionId)) issues.push(err('ruleBinding.version_missing', `规则绑定 ${b.bindingId} 的规则版本不存在`, b.bindingId))
    if (b.effectiveTo != null && b.effectiveTo <= b.effectiveFrom) {
      issues.push(err('ruleBinding.time_order', `规则绑定区间非法：${b.bindingId}`, b.bindingId))
    }
  }
  const ruleByEquipment = new Map<string, EquipmentRuleBinding[]>()
  for (const b of plant.equipmentRuleBindings) {
    const list = ruleByEquipment.get(b.equipmentId) ?? []
    list.push(b)
    ruleByEquipment.set(b.equipmentId, list)
  }
  for (const [equipmentId, list] of ruleByEquipment) {
    const sorted = [...list].sort((x, y) => x.effectiveFrom - y.effectiveFrom)
    for (let i = 1; i < sorted.length; i++) {
      const prevEnd = sorted[i - 1].effectiveTo ?? Number.POSITIVE_INFINITY
      if (sorted[i].effectiveFrom < prevEnd) {
        issues.push(err('ruleBinding.overlap', `设备 ${equipmentId} 的规则版本区间重叠`, equipmentId))
      }
    }
  }
  const roleKeySeen = new Set<string>()
  for (const rb of plant.roleBindings) {
    if (!ruleVersionIds.has(rb.ruleVersionId)) {
      issues.push(err('roleBinding.version_missing', `角色绑定 ${rb.bindingId} 的规则版本不存在`, rb.bindingId))
    }
    if (!pointIds.has(rb.pointId)) {
      issues.push(err('roleBinding.point_missing', `角色绑定 ${rb.bindingId} 的点位不存在`, rb.bindingId))
    }
    if (!equipmentIds.has(rb.equipmentId)) {
      issues.push(err('roleBinding.equipment_missing', `角色绑定 ${rb.bindingId} 的设备不存在`, rb.bindingId))
    }
    const key = `${rb.equipmentId}|${rb.ruleVersionId}|${rb.role}`
    if (roleKeySeen.has(key)) {
      issues.push(err('roleBinding.duplicate_role', `同一设备/版本的重复角色绑定：${key}`, rb.bindingId))
    }
    roleKeySeen.add(key)
  }

  // 角色完整性：按「设备 × 其生效规则版本」检查必需角色
  for (const binding of plant.equipmentRuleBindings) {
    const rv = plant.ruleVersions.find((v) => v.ruleVersionId === binding.ruleVersionId)
    const def = rv ? plant.ruleDefinitions.find((d) => d.ruleId === rv.ruleId) : undefined
    const impl = def ? getRuleImplementation(def.implementationKey) : undefined
    if (!rv || !impl) continue
    const bound = new Set(
      plant.roleBindings
        .filter((b) => b.equipmentId === binding.equipmentId && b.ruleVersionId === rv.ruleVersionId)
        .map((b) => b.role),
    )
    const missing = impl.requiredRoles.filter((r) => !bound.has(r))
    if (missing.length > 0) {
      issues.push(
        err(
          'roleBinding.missing_roles',
          `设备 ${binding.equipmentId} 的规则版本 ${rv.ruleVersionId} 缺少必需角色：${missing.join(', ')}`,
          binding.equipmentId,
        ),
      )
    }
  }

  // 设备未被规则覆盖只做提示（允许"仅采集"）
  for (const e of plant.equipment) {
    const type = plant.equipmentTypes.find((t) => t.equipmentTypeId === e.equipmentTypeId)
    const hasImpl = plant.ruleDefinitions.some(
      (rd) => rd.equipmentTypeId === e.equipmentTypeId && !!getRuleImplementation(rd.implementationKey),
    )
    if (!hasImpl) {
      issues.push(
        warn(
          'equipment.rule_not_configured',
          `设备 ${e.equipmentId}（${type?.code ?? 'unknown'}）尚无规则实现：将只采集原始事件`,
          e.equipmentId,
        ),
      )
    }
  }

  // 时区
  for (const f of plant.factories) {
    if (!f.timezone) issues.push(err('factory.timezone_missing', `工厂 ${f.factoryId} 缺少时区`, f.factoryId))
  }

  return issues
}

export function assertValidPlantConfig(plant: PlantConfig): void {
  const errors = validatePlantConfig(plant).filter((i) => i.severity === 'error')
  if (errors.length > 0) {
    throw new Error(`配置校验失败（${errors.length} 项）：\n- ${errors.map((e) => `[${e.code}] ${e.message}`).join('\n- ')}`)
  }
}

/* ------------------------------------------------------------------ */
/* 编译：配置包 → 现有运行时设备模型                                     */
/* ------------------------------------------------------------------ */

/**
 * 显式旧类别适配（P004.1 R04）
 *
 * 产品级身份是 `equipmentTypeId`；`kind` 只是为了旧 Dashboard/图表能渲染。
 * 未知类别**不得**被推断为 press（或 welder），必须落为 `unclassified`。
 */
export function legacyKindOf(category: string | undefined): 'press' | 'welder' | 'unclassified' {
  switch (category) {
    case 'press':
      return 'press'
    case 'welder':
      return 'welder'
    default:
      return 'unclassified'
  }
}

export interface CompiledEquipment {
  config: EquipmentConfig
  /** 规则版本时间线（升序）；用于历史重算时按起点选版本 */
  ruleTimeline: RuleTimelineEntry[]
  equipmentTypeId: string
  equipmentTypeCode: string
  ruleImplemented: boolean
  ruleVersionId: string | null
  implementationKey: string | null
  /** 角色 → 逻辑点位（规则可追溯） */
  rolePointIds: Record<string, string>
  /** 该设备涉及的采集端点（可多个） */
  endpointIds: string[]
}

/** 规则版本时间线：周期必须使用"起点所在区间"的版本（P005 §7） */
export interface RuleTimelineEntry {
  /** 生效起点（含） */
  from: number
  /** 生效终点（不含），null 表示至今 */
  to: number | null
  ruleVersionId: string
  rule: EquipmentConfig['rule']
}

export interface CompileResult {
  equipment: CompiledEquipment[]
  issues: ValidationIssue[]
}

/**
 * 编译为现有 EquipmentConfig（derive.ts / ingest / API 共用），
 * 因此 P004 不引入第二套运行时模型或第二套算法。
 */
export function compilePlant(plant: PlantConfig, options: { at: number }): CompileResult {
  const issues: ValidationIssue[] = []
  const at = options.at
  const compiled: CompiledEquipment[] = []

  for (const equipment of plant.equipment) {
    const type = plant.equipmentTypes.find((t) => t.equipmentTypeId === equipment.equipmentTypeId)
    const points = plant.points.filter((p) => p.equipmentId === equipment.equipmentId)
    const lineId = lineAt(plant.assignments, equipment.equipmentId, at)
    const line = plant.lines.find((l) => l.lineId === lineId)

    const resolvedPoints: { point: SignalPoint; channel: AcquisitionChannel; endpoint: AcquisitionEndpoint; binding: SignalBinding }[] = []
    for (const point of points) {
      const binding =
        plant.bindings
          .filter((b) => b.pointId === point.pointId)
          .filter((b) => at >= b.effectiveFrom && (b.effectiveTo == null || at < b.effectiveTo))
          .sort((a, b) => b.effectiveFrom - a.effectiveFrom)[0] ?? null
      if (!binding) {
        issues.push(warn('compile.point_unbound', `点位 ${point.pointId} 在 ${at} 无活动绑定，采集端不会读取它`, point.pointId))
        continue
      }
      const channel = plant.channels.find((c) => c.channelId === binding.channelId)
      const endpoint = channel ? plant.endpoints.find((e) => e.endpointId === channel.endpointId) : undefined
      if (!channel || !endpoint) {
        issues.push(err('compile.binding_broken', `点位 ${point.pointId} 的绑定无法解析到通道/端点`, point.pointId))
        continue
      }
      resolvedPoints.push({ point, channel, endpoint, binding })
    }

    const endpointIds = [...new Set(resolvedPoints.map((r) => r.endpoint.endpointId))]
    const primary = resolvedPoints[0]?.endpoint

    const pointConfigs: SignalPointConfig[] = resolvedPoints.map(({ point, channel }) => ({
      id: point.pointId,
      equipmentId: equipment.equipmentId,
      channel: point.code,
      name: point.name,
      sensorName: String(point.metadata?.sensorName ?? ''),
      registerType: channel.registerType,
      address: channel.address,
      activeLevel: channel.activeLevel,
      triggerEdge: 'both',
      role: point.role,
      simulated: false,
      verified: point.verified,
      note: point.metadata?.note as string | undefined,
    }))

    // 规则解析
    const ruleBinding = ruleVersionBindingAt(plant.equipmentRuleBindings, equipment.equipmentId, at)
    const ruleVersion = ruleBinding ? plant.ruleVersions.find((v) => v.ruleVersionId === ruleBinding.ruleVersionId) : undefined
    const ruleDef = ruleVersion ? plant.ruleDefinitions.find((d) => d.ruleId === ruleVersion.ruleId) : undefined
    const impl = ruleDef ? getRuleImplementation(ruleDef.implementationKey) : undefined

    /**
     * R02：区分「有意声明的无规则设备」与「意外编译失败」。
     * - 该设备类型没有任何规则模板 → 只采集（warning，属声明式意图）
     * - 该类型有规则模板/版本，却编译不出规则 → error（配置错误，必须阻断）
     */
    const typeHasRuleTemplate = plant.ruleDefinitions.some((rd) => rd.equipmentTypeId === equipment.equipmentTypeId)

    const rolePointIds: Record<string, string> = {}
    if (ruleVersion) {
      for (const rb of plant.roleBindings.filter(
        (b) => b.ruleVersionId === ruleVersion.ruleVersionId && b.equipmentId === equipment.equipmentId,
      )) {
        rolePointIds[rb.role] = rb.pointId
      }
    }
    const roleLevels: Record<string, 0 | 1> = {}
    for (const [role, pointId] of Object.entries(rolePointIds)) {
      const resolved = resolvedPoints.find((r) => r.point.pointId === pointId)
      if (resolved) roleLevels[pointId] = resolved.channel.activeLevel
      else issues.push(warn('compile.role_point_unbound', `角色 ${role} 绑定的点位 ${pointId} 无活动采集绑定`))
    }

    let rule: EquipmentConfig['rule']
    let ruleImplemented = false
    if (!ruleVersion || !ruleDef || !impl) {
      rule = {
        type: 'unconfigured',
        version: ruleVersion?.ruleVersionId ?? 'unconfigured',
        verified: false,
        staleSignalMs: 60_000,
        debounceMs: 50,
        activeLevels: {},
        labels: { unknown: '状态未知' },
        reason: !ruleVersion
          ? '设备未绑定规则版本'
          : !ruleDef
            ? '规则定义缺失'
            : `规则实现 ${ruleDef.implementationKey} 未注册`,
        equipmentTypeCode: type?.code,
      }
      if (typeHasRuleTemplate) {
        issues.push(
          err(
            'compile.rule_binding_missing',
            `设备 ${equipment.equipmentId} 的类型已声明规则实现，但缺少可用的规则绑定/版本：${rule.reason}`,
            equipment.equipmentId,
          ),
        )
      } else {
        issues.push(warn('compile.rule_not_configured', `设备 ${equipment.equipmentId} 未声明规则实现，将只采集原始事件`, equipment.equipmentId))
      }
    } else {
      const built = impl.build({
        ruleVersionId: ruleVersion.ruleVersionId,
        parameters: ruleVersion.parameters,
        resolveRole: (role) => rolePointIds[role] ?? null,
        roleLevels,
      })
      if (built.ok) {
        rule = built.rule
        ruleImplemented = true
      } else {
        rule = {
          type: 'unconfigured',
          version: ruleVersion.ruleVersionId,
          verified: false,
          staleSignalMs: 60_000,
          debounceMs: 50,
          activeLevels: {},
          labels: { unknown: '状态未知' },
          reason: built.error,
          equipmentTypeCode: type?.code,
        }
        issues.push(err('compile.rule_build_failed', `设备 ${equipment.equipmentId} 规则构造失败：${built.error}`, equipment.equipmentId))
      }
    }

    // 规则版本时间线：同一设备所有绑定区间
    const timeline: RuleTimelineEntry[] = []
    for (const binding of plant.equipmentRuleBindings
      .filter((b) => b.equipmentId === equipment.equipmentId)
      .sort((a, b) => a.effectiveFrom - b.effectiveFrom)) {
      const version = plant.ruleVersions.find((v) => v.ruleVersionId === binding.ruleVersionId)
      const def = version ? plant.ruleDefinitions.find((d) => d.ruleId === version.ruleId) : undefined
      const impl = def ? getRuleImplementation(def.implementationKey) : undefined
      if (!version || !impl) continue
      const points: Record<string, string> = {}
      for (const rb of plant.roleBindings.filter(
        (b) => b.ruleVersionId === version.ruleVersionId && b.equipmentId === equipment.equipmentId,
      )) {
        points[rb.role] = rb.pointId
      }
      const levels: Record<string, 0 | 1> = {}
      for (const pointId of Object.values(points)) {
        const resolved = resolvedPoints.find((r) => r.point.pointId === pointId)
        if (resolved) levels[pointId] = resolved.channel.activeLevel
      }
      const built = impl.build({
        ruleVersionId: version.ruleVersionId,
        parameters: version.parameters,
        resolveRole: (role) => points[role] ?? null,
        roleLevels: levels,
      })
      if (!built.ok) continue
      timeline.push({
        from: binding.effectiveFrom,
        to: binding.effectiveTo,
        ruleVersionId: version.ruleVersionId,
        rule: built.rule,
      })
    }

    compiled.push({
      ruleTimeline: timeline,
      equipmentTypeId: equipment.equipmentTypeId,
      equipmentTypeCode: type?.code ?? 'unknown',
      ruleImplemented,
      ruleVersionId: ruleVersion?.ruleVersionId ?? null,
      implementationKey: ruleDef?.implementationKey ?? null,
      rolePointIds,
      endpointIds,
      config: {
        id: equipment.equipmentId,
        kind: legacyKindOf(type?.category),
        name: equipment.name,
        shortName: equipment.name,
        code: equipment.code,
        line: line?.name ?? '未分配产线',
        description: `${type?.name ?? '未知类型'}（${type?.code ?? '-'}）`,
        equipmentTypeId: equipment.equipmentTypeId,
        modbus: {
          host: primary?.host ?? '127.0.0.1',
          port: primary?.port ?? 502,
          unitId: primary?.unitId ?? 1,
          pollIntervalMs: primary?.pollIntervalMs ?? 200,
          timeoutMs: primary?.timeoutMs ?? 1000,
        },
        points: pointConfigs,
        rule,
        demo: {
          timing: {
            pressMs: [0, 0],
            holdMs: [0, 0],
            returnMs: [0, 0],
            idleMs: [0, 0],
            arcMs: [0, 0],
            arcIdleMs: [0, 0],
            anomalyRate: 0,
          },
          uptime: 1,
        },
      },
    })
  }

  return { equipment: compiled, issues }
}
