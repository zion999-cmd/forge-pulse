/**
 * P008 · 执行策略校验（显式、可验证；不预填现场阈值）
 */

import type { CompiledProcessPlan } from '../schema'
import {
  PROCESS_ENGINE_VERSION,
  PROCESS_ORDERING_VERSION,
  type ExecutionPolicy,
  type PolicyIssue,
} from './types'

const isNonEmpty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0
const isNonNegativeNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0

export interface PolicyValidationResult {
  ok: boolean
  issues: readonly PolicyIssue[]
}

/**
 * 校验执行策略与计划的一致性。
 * 失败必须返回可定位的 issue，绝不以"设备默认值"兜底。
 */
export function validateExecutionPolicy(
  policy: ExecutionPolicy,
  plan: CompiledProcessPlan,
): PolicyValidationResult {
  const issues: PolicyIssue[] = []
  const push = (code: PolicyIssue['code'], path: string, message: string) =>
    issues.push({ code, path, message })

  if (!isNonEmpty(policy?.policyVersion)) push('POLICY_FIELD_INVALID', 'policyVersion', 'policyVersion 必须是非空字符串')
  if (policy?.engineVersion !== undefined && !isNonEmpty(policy.engineVersion)) {
    push('POLICY_FIELD_INVALID', 'engineVersion', 'engineVersion 必须是非空字符串')
  }
  if (!isNonNegativeNumber(policy?.allowedLatenessMs)) {
    push('POLICY_FIELD_INVALID', 'allowedLatenessMs', 'allowedLatenessMs 必须是非负有限数值')
  }
  if (!isNonNegativeNumber(policy?.staleAfterMs)) {
    push('POLICY_FIELD_INVALID', 'staleAfterMs', 'staleAfterMs 必须是非负有限数值')
  }
  if (policy?.timestampPolicy !== 'raw-observed' && policy?.timestampPolicy !== 'confirmation-time') {
    push('POLICY_FIELD_INVALID', 'timestampPolicy', "timestampPolicy 必须是 raw-observed 或 confirmation-time")
  }
  const tq = policy?.timeQuality
  if (!tq || typeof tq !== 'object') {
    push('POLICY_FIELD_INVALID', 'timeQuality', 'timeQuality 必须声明 clockDomain / calibrated / maxErrorMs')
  } else {
    if (!isNonEmpty(tq.clockDomain)) push('POLICY_FIELD_INVALID', 'timeQuality.clockDomain', 'clockDomain 必须是非空字符串')
    if (typeof tq.calibrated !== 'boolean') push('POLICY_FIELD_INVALID', 'timeQuality.calibrated', 'calibrated 必须是 boolean')
    if (tq.maxErrorMs !== null && !(typeof tq.maxErrorMs === 'number' && Number.isFinite(tq.maxErrorMs) && tq.maxErrorMs >= 0)) {
      push('POLICY_TIME_QUALITY_UNSUPPORTED', 'timeQuality.maxErrorMs', 'maxErrorMs 必须是非负有限数值或 null（未知）')
    }
  }

  // 条件声明的时钟域必须与策略一致（不一致时执行期只能 UNKNOWN，不能假装可信）
  for (const condition of plan.compiledConditions) {
    if (condition.clockDomain !== null && tq && isNonEmpty(tq.clockDomain) && condition.clockDomain !== tq.clockDomain) {
      push(
        'POLICY_TIME_QUALITY_UNSUPPORTED',
        `conditions.${condition.conditionId}.clockDomain`,
        `条件声明的时钟域 ${condition.clockDomain} 与执行策略 ${tq.clockDomain} 不一致`,
      )
    }
  }

  const points = policy?.points ?? {}
  for (const role of plan.resolvedRoles) {
    const pointPolicy = points[role.pointId]
    if (!pointPolicy) {
      push(
        'POLICY_POINT_MISSING',
        `points.${role.pointId}`,
        `缺少点位 ${role.pointId} 的解释策略（debounceMs / activeLevel / sampleMode），不得使用默认值`,
      )
      continue
    }
    if (!isNonNegativeNumber(pointPolicy.debounceMs)) {
      push('POLICY_POINT_INVALID', `points.${role.pointId}.debounceMs`, 'debounceMs 必须是非负有限数值')
    }
    if (pointPolicy.activeLevel !== 0 && pointPolicy.activeLevel !== 1) {
      push('POLICY_POINT_INVALID', `points.${role.pointId}.activeLevel`, 'activeLevel 必须是 0 或 1')
    }
    if (!['polling', 'edge-interrupt', 'manual'].includes(String(pointPolicy.sampleMode))) {
      push('POLICY_POINT_INVALID', `points.${role.pointId}.sampleMode`, 'sampleMode 必须是 polling/edge-interrupt/manual')
    }
  }

  return { ok: issues.length === 0, issues }
}

export function engineVersionOf(policy: ExecutionPolicy): string {
  return policy.engineVersion ?? PROCESS_ENGINE_VERSION
}

export function orderingVersionOf(policy: ExecutionPolicy): string {
  return policy.orderingVersion ?? PROCESS_ORDERING_VERSION
}
