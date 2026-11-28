import type { PressRuleConfig, RuleConfig, WelderRuleConfig } from '../types'
import type { RuleImplementation } from './rules'

/**
 * 规则实现注册表（P004 §6）。
 *
 * 现有两套实现包装为 `press-v1` / `welder-v1`，复用 P001–P003.1 已验证的规则结构与参数，
 * **不重写任何阶段算法**。新增设备工艺只需注册新的 RuleImplementation，
 * 采集器与 derive.ts 不需要改动。
 */

export interface ImplementationBuildInput {
  ruleVersionId: string
  parameters: Record<string, unknown>
  resolveRole: (role: string) => string | null
  roleLevels: Record<string, 0 | 1>
}

export type ImplementationBuildResult =
  | { ok: true; rule: RuleConfig }
  | { ok: false; error: string }

const num = (p: Record<string, unknown>, key: string, fallback: number): number =>
  typeof p[key] === 'number' && Number.isFinite(p[key]) ? (p[key] as number) : fallback

const str = <T extends string>(p: Record<string, unknown>, key: string, fallback: T): T =>
  typeof p[key] === 'string' ? (p[key] as T) : fallback

const pressImplementation: RuleImplementation = {
  key: 'press-v1',
  equipmentTypeCodes: ['hydraulic-press', 'press'],
  description: '两信号压力机动作识别（起点 / 到底 / 回位），复用 P001 已验证规则',
  requiredRoles: ['start', 'bottom'],
  build({ ruleVersionId, parameters, resolveRole, roleLevels }): ImplementationBuildResult {
    const start = resolveRole('start')
    const bottom = resolveRole('bottom')
    if (!start) return { ok: false, error: 'press-v1 缺少必需角色绑定：start' }
    if (!bottom) return { ok: false, error: 'press-v1 缺少必需角色绑定：bottom' }

    const rule: PressRuleConfig = {
      type: 'press',
      version: ruleVersionId,
      verified: parameters.verified === true,
      startPointId: start,
      endPointId: bottom,
      cycleStartEdge: str(parameters, 'startEdge', 'rising' as const),
      endReachedEdge: str(parameters, 'bottomEdge', 'rising' as const),
      endReleasedEdge: str(parameters, 'releasedEdge', 'falling' as const),
      returningGraceMs: num(parameters, 'returningGraceMs', 1500),
      minActionMs: num(parameters, 'minActionMs', 500),
      maxActionMs: num(parameters, 'maxActionMs', 2400),
      staleSignalMs: num(parameters, 'staleSignalMs', 45_000),
      debounceMs: num(parameters, 'debounceMs', 40),
      activeLevels: { [start]: roleLevels[start] ?? 1, [bottom]: roleLevels[bottom] ?? 1 },
      labels: {
        idle: '待机',
        pressing: '下压中',
        bottom: '到底',
        returning: '回位（推断）',
        unknown: '状态未知',
      },
    }
    return { ok: true, rule }
  },
}

const welderImplementation: RuleImplementation = {
  key: 'welder-v1',
  equipmentTypeCodes: ['butt-welder', 'welder'],
  description: '焊弧有效区间计时，复用 P001 已验证规则',
  requiredRoles: ['arc'],
  build({ ruleVersionId, parameters, resolveRole, roleLevels }): ImplementationBuildResult {
    const arc = resolveRole('arc')
    if (!arc) return { ok: false, error: 'welder-v1 缺少必需角色绑定：arc' }

    const rule: WelderRuleConfig = {
      type: 'welder',
      version: ruleVersionId,
      verified: parameters.verified === true,
      arcPointId: arc,
      arcStartEdge: str(parameters, 'arcStartEdge', 'rising' as const),
      arcEndEdge: str(parameters, 'arcEndEdge', 'falling' as const),
      minArcMs: num(parameters, 'minArcMs', 300),
      maxArcMs: num(parameters, 'maxArcMs', 1500),
      debounceMs: num(parameters, 'debounceMs', 60),
      staleSignalMs: num(parameters, 'staleSignalMs', 60_000),
      activeLevels: { [arc]: roleLevels[arc] ?? 1 },
      labels: { idle: '无焊弧', 'arc-active': '焊弧有效', unknown: '状态未知' },
    }
    return { ok: true, rule }
  },
}

const registry = new Map<string, RuleImplementation>()

export function registerRuleImplementation(impl: RuleImplementation): void {
  registry.set(impl.key, impl)
}

export function getRuleImplementation(key: string): RuleImplementation | undefined {
  return registry.get(key)
}

export function listRuleImplementations(): { key: string; description: string; requiredRoles: string[] }[] {
  return [...registry.values()].map((i) => ({
    key: i.key,
    description: i.description,
    requiredRoles: i.requiredRoles,
  }))
}

// 内置实现（P001–P003.1 已验证规则）
registerRuleImplementation(pressImplementation)
registerRuleImplementation(welderImplementation)
