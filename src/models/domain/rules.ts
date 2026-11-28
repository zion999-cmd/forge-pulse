/**
 * P004 — 规则架构（设备类型 / 规则定义 / 规则版本 / 设备绑定 / 信号角色绑定 / 阶段定义）
 *
 * 稳定契约（提案 §7.6）：
 *   设备类型 → 规则实现 → 规则版本 → 信号角色绑定 → 阶段/周期输出
 *
 * 约束：
 *  - 规则实现通过注册表扩展，采集器与 derive.ts 不感知具体工艺；
 *  - 未知设备类型**不得**自动套用压力机/焊机规则；
 *  - 规则版本不可变，设备可在时间轴上切换版本，历史派生记录保留当时的版本。
 */

import type { SignalRole } from './acquisition'

export type RuleId = string
export type RuleVersionId = string

export interface RuleDefinition {
  ruleId: RuleId
  name: string
  equipmentTypeId: string
  /** 实现键，例如 press-v1 / welder-v1；必须已在注册表中登记 */
  implementationKey: string
  description?: string
}

/** 不可变的规则版本：parameters 的结构由实现键决定 */
export interface RuleVersion {
  ruleVersionId: RuleVersionId
  ruleId: RuleId
  version: string
  schemaVersion: number
  parameters: Record<string, unknown>
  verified: boolean
  createdAt: number
}

/** 规则版本 → 设备的生效绑定 */
export interface EquipmentRuleBinding {
  bindingId: string
  equipmentId: string
  ruleVersionId: RuleVersionId
  effectiveFrom: number
  effectiveTo: number | null
  note?: string
}

export function ruleVersionBindingAt(
  bindings: EquipmentRuleBinding[],
  equipmentId: string,
  ts: number,
): EquipmentRuleBinding | null {
  return (
    bindings
      .filter((b) => b.equipmentId === equipmentId)
      .filter((b) => ts >= b.effectiveFrom && (b.effectiveTo == null || ts < b.effectiveTo))
      .sort((a, b) => b.effectiveFrom - a.effectiveFrom)[0] ?? null
  )
}

/**
 * 规则输入角色 → 逻辑信号点。
 * 规则按角色取值，不依赖 DI 序号（三点压力机可增加 released 角色）。
 */
export interface SignalRoleBinding {
  bindingId: string
  /** 角色绑定属于**设备**（同一规则版本可被多台设备复用，但各自绑定自己的点位） */
  equipmentId: string
  ruleVersionId: RuleVersionId
  role: SignalRole | string
  pointId: string
}

export interface ProcessPhaseDefinition {
  phaseKey: string
  name: string
  description: string
  measurementType: 'duration' | 'state'
  metadata?: Record<string, unknown>
}

/** 统一规则实现接口（派生结果仍由 src/models/derive.ts 产出，实现只负责"规则参数 → RuleConfig"） */
export interface RuleImplementation<P = Record<string, unknown>> {
  key: string
  /** 该实现适用的设备类型 code（用于校验与提示，不做强制绑定） */
  equipmentTypeCodes: string[]
  /** 实现说明，写入文档与诊断 */
  description: string
  /**
   * 由规则版本参数 + 角色→点位解析结果构造运行时规则。
   * 返回 null 表示参数不合法（配置校验期就会报错）。
   */
  build(params: {
    ruleVersionId: string
    parameters: P
    resolveRole: (role: string) => string | null
    roleLevels: Record<string, 0 | 1>
  }): { ok: true; rule: import('../types').RuleConfig } | { ok: false; error: string }
  /** 该实现需要哪些角色（用于配置校验） */
  requiredRoles: string[]
}
