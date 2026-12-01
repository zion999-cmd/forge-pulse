/**
 * P010 · W3 生产上下文与标准节拍
 *
 * 约束（P010 §4 B05-02/03、§6）：
 *  - `ProductionContext` 只表达"设备 × 产品/工单引用 × 生效区间"，不是完整工单执行系统；
 *  - `IdealCycleStandard` **独立**于上下文：按设备 × 产品（可选模具）版本化，需批准来源；
 *  - 缺上下文或标准时返回 `null` + 明确原因，**不得填默认值**；
 *  - 版本冲突按 W1 `ConflictPolicy` 裁决；未裁决 → 不可用。
 */

import { classifyOverlaps, type BusinessFactEnvelope, type ConflictPolicy } from './facts'

export interface ProductionContextView {
  contextId: string
  equipmentId: string
  productRef: string
  workOrderRef: string
  effectiveFrom: number
  effectiveTo: number | null
  factIds: readonly string[]
  source: BusinessFactEnvelope['source']
}

export interface ContextResolution {
  /** 不可用时为 null（缺事实 / 冲突未裁决 / 未确认） */
  context: ProductionContextView | null
  reason: string | null
  conflicts: readonly { factIds: readonly string[]; reason: string }[]
}

const toEnd = (fact: BusinessFactEnvelope): number => fact.effectiveTo ?? Number.POSITIVE_INFINITY

/**
 * 解析某设备在时间点 `at` 生效的生产上下文。
 * 只采纳 CONFIRMED 事实；多来源冲突按策略裁决，未裁决 → `context=null`。
 */
export function resolveProductionContext(input: {
  equipmentId: string
  at: number
  facts: readonly BusinessFactEnvelope[]
  policy?: ConflictPolicy | null
}): ContextResolution {
  const candidates = input.facts
    .filter((fact) => fact.kind === 'production.context' && fact.equipmentId === input.equipmentId)
    .filter((fact) => fact.status === 'CONFIRMED')
    .filter((fact) => fact.effectiveFrom <= input.at && toEnd(fact) > input.at)

  if (candidates.length === 0) {
    return { context: null, reason: '该时刻没有已确认的生产上下文事实（不得填默认产品/工单）', conflicts: [] }
  }

  const overlaps = classifyOverlaps(candidates, input.policy ?? null)
  const unresolved = overlaps.filter((entry) => entry.state === 'UNRESOLVED_CONFLICT')
  if (unresolved.length > 0) {
    return {
      context: null,
      reason: `生产上下文冲突未裁决：${unresolved[0].reason}`,
      conflicts: unresolved.map((entry) => ({ factIds: entry.factIds, reason: entry.reason })),
    }
  }
  const loserIds = new Set(
    overlaps
      .filter((entry) => entry.state === 'POLICY_RESOLVED' && entry.winnerFactId)
      .flatMap((entry) => entry.factIds.filter((id) => id !== entry.winnerFactId)),
  )
  const usable = candidates.filter((fact) => !loserIds.has(fact.factId))
  const distinctProducts = new Set(usable.map((fact) => String((fact.payload as Record<string, unknown>).productRef ?? '')))
  if (distinctProducts.size > 1) {
    return {
      context: null,
      reason: `同一时刻存在多个产品上下文（${[...distinctProducts].join('/')}），需人工裁决`,
      conflicts: [{ factIds: usable.map((fact) => fact.factId), reason: '多产品上下文并存' }],
    }
  }

  const latest = usable.reduce((prev, fact) => (fact.effectiveFrom >= prev.effectiveFrom ? fact : prev))
  const payload = latest.payload as Record<string, unknown>
  return {
    context: {
      contextId: latest.factId,
      equipmentId: latest.equipmentId,
      productRef: String(payload.productRef ?? ''),
      workOrderRef: String(payload.workOrderRef ?? ''),
      effectiveFrom: latest.effectiveFrom,
      effectiveTo: latest.effectiveTo,
      factIds: usable.map((fact) => fact.factId),
      source: latest.source,
    },
    reason: null,
    conflicts: [],
  }
}

export interface IdealCycleStandardView {
  standardId: string
  equipmentId: string
  productRef: string
  moldRef: string | null
  idealCycleMs: number
  unit: string
  factIds: readonly string[]
  source: BusinessFactEnvelope['source']
  approvedSource: boolean
}

export interface IdealCycleResolution {
  standard: IdealCycleStandardView | null
  reason: string | null
  conflicts: readonly { factIds: readonly string[]; reason: string }[]
}

/**
 * 解析标准节拍（独立于生产上下文）。
 * 规则：
 *  - 只采纳 CONFIRMED，且**必须声明批准来源**（`payload.approvedBy` 或来源为 MES/PLC 等可信系统）；
 *  - 同设备同产品（含模具）多版本冲突 → 按策略裁决，未裁决不可用；
 *  - 缺标准 → `null`（性能指标不得用默认节拍）。
 */
export function resolveIdealCycle(input: {
  equipmentId: string
  productRef: string
  at: number
  facts: readonly BusinessFactEnvelope[]
  policy?: ConflictPolicy | null
}): IdealCycleResolution {
  const candidates = input.facts
    .filter((fact) => fact.kind === 'ideal.cycle' && fact.equipmentId === input.equipmentId)
    .filter((fact) => fact.status === 'CONFIRMED')
    .filter((fact) => String((fact.payload as Record<string, unknown>).productRef ?? '') === input.productRef)
    .filter((fact) => fact.effectiveFrom <= input.at && toEnd(fact) > input.at)

  if (candidates.length === 0) {
    return {
      standard: null,
      reason: `产品 ${input.productRef || '(缺失)'} 在该时刻没有已确认的标准节拍（不得用默认值）`,
      conflicts: [],
    }
  }

  const approved = candidates.filter((fact) => {
    const payload = fact.payload as Record<string, unknown>
    const declaredApproval = typeof payload.approvedBy === 'string' && payload.approvedBy.trim().length > 0
    const trustedSource = fact.source === 'MES' || fact.source === 'PLC' || fact.source === 'QMS'
    return declaredApproval || trustedSource
  })
  if (approved.length === 0) {
    return {
      standard: null,
      reason: '标准节拍未声明批准来源（人工录入需 approvedBy，或来自 MES/PLC/QMS）',
      conflicts: [],
    }
  }

  const overlaps = classifyOverlaps(approved, input.policy ?? null)
  const unresolved = overlaps.filter((entry) => entry.state === 'UNRESOLVED_CONFLICT')
  if (unresolved.length > 0) {
    return {
      standard: null,
      reason: `标准节拍版本冲突未裁决：${unresolved[0].reason}`,
      conflicts: unresolved.map((entry) => ({ factIds: entry.factIds, reason: entry.reason })),
    }
  }
  const loserIds = new Set(
    overlaps
      .filter((entry) => entry.state === 'POLICY_RESOLVED' && entry.winnerFactId)
      .flatMap((entry) => entry.factIds.filter((id) => id !== entry.winnerFactId)),
  )
  const usable = approved.filter((fact) => !loserIds.has(fact.factId))
  const latest = usable.reduce((prev, fact) => (fact.effectiveFrom >= prev.effectiveFrom ? fact : prev))
  const payload = latest.payload as Record<string, unknown>
  const idealCycleMs = Number(payload.idealCycleMs)
  if (!Number.isFinite(idealCycleMs) || idealCycleMs <= 0) {
    return { standard: null, reason: '标准节拍数值非法（必须为正数毫秒）', conflicts: [] }
  }
  const unit = typeof payload.unit === 'string' && payload.unit.length > 0 ? payload.unit : 'ms'
  if (unit !== 'ms') {
    return { standard: null, reason: `标准节拍单位必须为 ms，实际 ${unit}`, conflicts: [] }
  }

  return {
    standard: {
      standardId: latest.factId,
      equipmentId: latest.equipmentId,
      productRef: input.productRef,
      moldRef: typeof payload.moldRef === 'string' && payload.moldRef.length > 0 ? payload.moldRef : null,
      idealCycleMs,
      unit,
      factIds: usable.map((fact) => fact.factId),
      source: latest.source,
      approvedSource: true,
    },
    reason: null,
    conflicts: [],
  }
}
