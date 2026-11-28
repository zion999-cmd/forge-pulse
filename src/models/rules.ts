import type {
  EquipmentConfig,
  PhaseId,
  PressRuleConfig,
  RuleConfig,
  SignalPointConfig,
  WelderRuleConfig,
} from './types'

export type Levels = Record<string, 0 | 1>

export function pointById(points: SignalPointConfig[], id: string) {
  return points.find((p) => p.id === id)
}

/** 依据配置的有效电平判定点位是否“有效/动作中” */
export function isPointActive(rule: RuleConfig, pointId: string, level: 0 | 1): boolean {
  const activeLevel = rule.activeLevels[pointId]
  if (activeLevel == null) return level === 1
  return level === activeLevel
}

export function isLevelActive(point: SignalPointConfig, level: 0 | 1): boolean {
  return level === point.activeLevel
}

export interface PhaseResult {
  phase: PhaseId
  inferred: boolean
}

/**
 * 压力机阶段识别 —— 完全由配置中声明的两个信号推导：
 *  - 只有下压信号有效           -> 下压中
 *  - 下压 + 到底信号同时有效    -> 到底
 *  - 到底信号刚消失且在回位窗口  -> 回位（推断，非直接测量）
 *  - 两个信号均无效             -> 待机
 * 不使用任何未实际观测到的加压/保压/抬升阶段。
 */
export function evaluatePressPhase(
  rule: PressRuleConfig,
  levels: Levels,
  lastEndReleaseAt: number | null,
  now: number,
): PhaseResult {
  const startActive = isPointActive(rule, rule.startPointId, levels[rule.startPointId] ?? 0)
  const endActive = isPointActive(rule, rule.endPointId, levels[rule.endPointId] ?? 0)

  if (startActive && endActive) return { phase: 'bottom', inferred: false }
  if (startActive && !endActive) {
    const inReturnWindow =
      lastEndReleaseAt != null && now - lastEndReleaseAt <= rule.returningGraceMs
    if (inReturnWindow) return { phase: 'returning', inferred: true }
    return { phase: 'pressing', inferred: false }
  }
  if (!startActive && endActive) {
    // 只有到底信号而无开始下压信号：信号组合不合理
    return { phase: 'unknown', inferred: false }
  }
  return { phase: 'idle', inferred: false }
}

export function evaluateWelderPhase(rule: WelderRuleConfig, levels: Levels): PhaseResult {
  const arcActive = isPointActive(rule, rule.arcPointId, levels[rule.arcPointId] ?? 0)
  return arcActive
    ? { phase: 'arc-active', inferred: false }
    : { phase: 'idle', inferred: false }
}

export function evaluatePhase(
  config: EquipmentConfig,
  levels: Levels,
  lastEndReleaseAt: number | null,
  now: number,
): PhaseResult {
  if (config.rule.type === 'unconfigured') {
    return { phase: 'unknown', inferred: true }
  }
  if (config.rule.type === 'press') {
    return evaluatePressPhase(config.rule, levels, lastEndReleaseAt, now)
  }
  return evaluateWelderPhase(config.rule, levels)
}

export function labelOf(rule: RuleConfig, phase: PhaseId): string {
  return rule.labels[phase] ?? phase
}

/** 判断某阶段是否属于“设备处于动作中”（用于活动时长口径） */
export function isActivePhase(phase: PhaseId): boolean {
  return phase === 'pressing' || phase === 'bottom' || phase === 'arc-active'
}

/** 规则摘要，用于界面展示“当前阶段规则版本” */
export function describeRule(rule: RuleConfig): { key: string; value: string }[] {
  if (rule.type === 'unconfigured') {
    return [
      { key: '规则状态', value: '未配置规则实现' },
      { key: '设备类型', value: rule.equipmentTypeCode ?? '未知' },
      { key: '说明', value: rule.reason },
      { key: '数据处理', value: '仅记录原始事件，不派生阶段/周期' },
    ]
  }
  if (rule.type === 'press') {
    return [
      { key: '规则类型', value: '两信号动作识别（下压 / 到底-回位）' },
      { key: '开始下压边沿', value: rule.cycleStartEdge === 'rising' ? '上升沿' : '下降沿' },
      { key: '到底判定', value: rule.endReachedEdge === 'rising' ? 'DI-02 上升沿' : 'DI-02 下降沿' },
      { key: '回位判定', value: rule.endReleasedEdge === 'rising' ? 'DI-02 上升沿' : 'DI-02 下降沿' },
      { key: '回位推断窗口', value: `${rule.returningGraceMs} ms` },
      { key: '下压段正常区间', value: `${rule.minActionMs} ~ ${rule.maxActionMs} ms` },
      { key: '信号有效期', value: `${rule.staleSignalMs} ms` },
    ]
  }
  return [
    { key: '规则类型', value: '焊弧有效区间计时' },
    { key: '焊弧起始', value: rule.arcStartEdge === 'rising' ? '上升沿' : '下降沿' },
    { key: '焊弧结束', value: rule.arcEndEdge === 'rising' ? '上升沿' : '下降沿' },
    { key: '去抖时间', value: `${rule.debounceMs} ms` },
    { key: '正常焊接区间', value: `${rule.minArcMs} ~ ${rule.maxArcMs} ms` },
    { key: '信号有效期', value: `${rule.staleSignalMs} ms` },
  ]
}

export function ruleVersionOf(rule: RuleConfig): string {
  return rule.version
}
