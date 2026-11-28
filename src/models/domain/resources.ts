/**
 * P004 产品领域模型 — 资源层级与身份
 *
 * 设计原则（对应 P004 提案 §3/§4）：
 *  - 设备是业务对象；采集器/端点/通道是技术资源，两者通过可追溯的绑定关系关联；
 *  - 归属与绑定都带生效时间，历史统计不随"当前归属"漂移；
 *  - 一律使用稳定 ID 关联，不依赖名称或 DI 序号。
 */

export type FactoryId = string
export type WorkshopId = string
export type ProductionLineId = string
export type EquipmentId = string
export type EquipmentTypeId = string

export type ResourceStatus = 'active' | 'inactive'

export interface Factory {
  factoryId: FactoryId
  code: string
  name: string
  status: ResourceStatus
  /** IANA 时区，用于班次与报表口径 */
  timezone: string
  metadata?: Record<string, unknown>
}

export interface Workshop {
  workshopId: WorkshopId
  factoryId: FactoryId
  code: string
  name: string
  status: ResourceStatus
}

export interface ProductionLine {
  lineId: ProductionLineId
  workshopId: WorkshopId
  code: string
  name: string
  status: ResourceStatus
  metadata?: Record<string, unknown>
}

/** 设备类型身份与规则实现分离：类型存在 ≠ 已有规则算法 */
export interface EquipmentType {
  equipmentTypeId: EquipmentTypeId
  code: string
  name: string
  category: string
  metadata?: Record<string, unknown>
}

export interface Equipment {
  equipmentId: EquipmentId
  equipmentTypeId: EquipmentTypeId
  code: string
  name: string
  status: ResourceStatus
  metadata?: Record<string, unknown>
}

/**
 * 设备归属（时间区间）。
 * 迁线后旧事件仍按当时的归属统计：查询历史时必须用 ts 命中区间，而不是读当前归属。
 */
export interface EquipmentAssignment {
  assignmentId: string
  equipmentId: EquipmentId
  lineId: ProductionLineId
  /** 生效起点（毫秒），含 */
  effectiveFrom: number
  /** 生效终点（毫秒），null 表示至今 */
  effectiveTo: number | null
  note?: string
}

export function assignmentAt(
  assignments: EquipmentAssignment[],
  equipmentId: EquipmentId,
  ts: number,
): EquipmentAssignment | null {
  return (
    assignments
      .filter((a) => a.equipmentId === equipmentId)
      .filter((a) => ts >= a.effectiveFrom && (a.effectiveTo == null || ts < a.effectiveTo))
      .sort((a, b) => b.effectiveFrom - a.effectiveFrom)[0] ?? null
  )
}

/** 解析某设备在某时刻所属产线（用于历史归属统计） */
export function lineAt(
  assignments: EquipmentAssignment[],
  equipmentId: EquipmentId,
  ts: number,
): ProductionLineId | null {
  return assignmentAt(assignments, equipmentId, ts)?.lineId ?? null
}
