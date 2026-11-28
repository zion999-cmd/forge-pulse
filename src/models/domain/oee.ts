/**
 * P004 — OEE 领域模型（仅数据结构与数据质量要求，不做生产级 OEE 计算）
 *
 * 关键主张（提案 §8）：
 *  - 设备动作阶段（process phase）≠ 设备运行状态（operating state）；
 *  - 运行状态必须带来源（PLC 声明 / 传感器观测 / 规则派生 / 人工确认），不同来源不得静默混用；
 *  - 产量、合格数必须带来源，没有可靠数据时不允许虚构；
 *  - 周期数量 ≠ 合格产量（同一动作周期可能产出 0..n 件）。
 */

export type OperatingState = 'running' | 'idle' | 'stopped' | 'fault' | 'unknown'

export type StateSource = 'plc' | 'sensor' | 'rule-derived' | 'manual'

export interface ShiftDefinition {
  shiftDefinitionId: string
  lineId?: string
  code: string
  name: string
  /** 本地时间 HH:mm，按工厂时区解释 */
  startTime: string
  endTime: string
  crossesMidnight: boolean
  breaks?: { start: string; end: string; label: string }[]
}

export interface ShiftInstance {
  shiftInstanceId: string
  shiftDefinitionId: string
  lineId: string
  startedAt: number
  endedAt: number
  note?: string
}

/** 生产上下文：一段时间内设备在做什么（产品/工单/节拍/目标产量） */
export interface ProductionContext {
  productionContextId: string
  equipmentId: string
  effectiveFrom: number
  effectiveTo: number | null
  productRef?: string
  workOrderRef?: string
  plannedCycleMs?: number
  targetQuantity?: number
  source: 'manual' | 'mes' | 'import'
  note?: string
}

/** 设备运行状态记录：必须声明来源，禁止把动作阶段当作运行状态 */
export interface EquipmentOperatingState {
  stateId: string
  equipmentId: string
  state: OperatingState
  source: StateSource
  startedAt: number
  endedAt: number | null
  /** 同一时刻可能存在多来源状态，需显式区分 */
  note?: string
  evidence?: string[]
}

export interface DowntimeReasonDefinition {
  reasonId: string
  code: string
  name: string
  category: string
  /** 工厂可自定义分类，不在代码中硬编码唯一体系 */
  metadata?: Record<string, unknown>
}

export interface DowntimeRecord {
  downtimeId: string
  equipmentId: string
  reasonId: string | null
  startedAt: number
  endedAt: number | null
  source: StateSource
  /** 已确认 / 待确认：未经确认的停机时长不得直接用于正式报表 */
  confirmed: boolean
  evidence?: string[]
  note?: string
}

/** 计数记录：必须带来源；数量与设备动作周期无固定换算关系 */
export interface CountRecord {
  countId: string
  equipmentId: string
  kind: 'production' | 'good' | 'scrap' | 'rework'
  quantity: number
  startedAt: number
  endedAt: number
  source: 'plc' | 'sensor' | 'manual' | 'mes'
  productionContextId?: string
  evidence?: string[]
}

export type MetricKey = 'availability' | 'performance' | 'quality' | 'oee' | 'custom'

export interface MetricDefinition {
  metricId: string
  key: MetricKey
  name: string
  unit: 'ratio' | 'count' | 'ms'
  description: string
}

/** 指标口径版本：同一指标不同口径不得无声明合并 */
export interface MetricRuleVersion {
  metricRuleVersionId: string
  metricId: string
  version: string
  /** 计算所需数据要求，用于判定"当前是否具备计算条件" */
  requires: ('shift' | 'operating-state' | 'count' | 'downtime' | 'planned-time')[]
  /** 口径说明（公式文字描述） */
  formula: string
  verified: boolean
  effectiveFrom: number
  effectiveTo: number | null
}

/**
 * 数据完备性判定：只有全部必需数据具备时才允许计算该指标。
 * P004 只提供判定，不实现数值计算。
 */
export function metricReadiness(
  metric: MetricRuleVersion,
  available: Partial<Record<'shift' | 'operating-state' | 'count' | 'downtime' | 'planned-time', boolean>>,
): { ready: boolean; missing: string[] } {
  const missing = metric.requires.filter((r) => !available[r])
  return { ready: missing.length === 0, missing }
}
