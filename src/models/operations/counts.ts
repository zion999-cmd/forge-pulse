/**
 * P010 · W3 产量与质量事实（含周期候选与正式产量的严格分离）
 *
 * 约束（P010 §3.1、§4 B05-04/05）：
 *  - **物理动作 ≠ 工艺周期 ≠ 产出候选 ≠ 正式产量 ≠ 合格数量**；
 *  - 周期候选**永远不能**自动成为正式产量；只有在显式、已批准且需确认的映射下才生成"待确认产量"；
 *  - 同一 `countSlotId` 的相互矛盾事实必须显式处理（不可静默相加或择一）；
 *  - 缺质量/节拍/上下文时返回 `null` 与原因，不填默认值（OEE 由 W4 负责）。
 */

import { classifyOverlaps, type BusinessFactEnvelope, type ConflictPolicy } from './facts'

const toEnd = (fact: BusinessFactEnvelope): number => fact.effectiveTo ?? Number.POSITIVE_INFINITY

export interface CountContribution {
  factId: string
  slotId: string
  quantity: number
  source: BusinessFactEnvelope['source']
  revision: number
}

export interface ProductionTotal {
  /** 不可确定时为 null（冲突未裁决 / 无事实） */
  total: number | null
  unit: string | null
  contributions: readonly CountContribution[]
  /** 同一 slot 的矛盾事实（显式暴露，不并入 total） */
  conflicts: readonly { slotId: string; factIds: readonly string[]; reason: string }[]
  excluded: readonly { factId: string; reason: string }[]
  reason: string | null
}

/**
 * 汇总正式产量：仅 CONFIRMED 事实；按 `countSlotId` 分槽，槽内矛盾 → 该槽不可用并报告。
 * 不同槽相加（例如不同班次/工单各自的人工盘点）。
 */
export function aggregateProduction(input: {
  equipmentId: string
  window: { from: number; to: number }
  facts: readonly BusinessFactEnvelope[]
  policy?: ConflictPolicy | null
}): ProductionTotal {
  const relevant = input.facts
    .filter((fact) => fact.kind === 'production.count' && fact.equipmentId === input.equipmentId)
    .filter((fact) => fact.effectiveFrom < input.window.to && toEnd(fact) > input.window.from)

  const excluded: { factId: string; reason: string }[] = []
  const confirmed = relevant.filter((fact) => {
    if (fact.status === 'CONFIRMED') return true
    excluded.push({ factId: fact.factId, reason: `状态 ${fact.status} 不参与正式产量` })
    return false
  })

  // 幂等：同一 factId 只计一次
  const unique = new Map<string, BusinessFactEnvelope>()
  for (const fact of confirmed) {
    if (unique.has(fact.factId)) {
      excluded.push({ factId: fact.factId, reason: '重复投递（同 factId）已去重' })
      continue
    }
    unique.set(fact.factId, fact)
  }
  const facts = [...unique.values()]
  if (facts.length === 0) {
    return { total: null, unit: null, contributions: [], conflicts: [], excluded, reason: '窗口内没有已确认的产量事实' }
  }

  const bySlot = new Map<string, BusinessFactEnvelope[]>()
  for (const fact of facts) {
    const slot = String((fact.payload as Record<string, unknown>).countSlotId ?? '')
    const list = bySlot.get(slot) ?? []
    list.push(fact)
    bySlot.set(slot, list)
  }

  const conflicts: { slotId: string; factIds: readonly string[]; reason: string }[] = []
  const contributions: CountContribution[] = []
  const units = new Set<string>()

  for (const [slotId, slotFacts] of bySlot) {
    if (slotFacts.length === 1) {
      const fact = slotFacts[0]
      contributions.push(contributionOf(String(slotId || fact.factId), fact))
      units.add(String((fact.payload as Record<string, unknown>).unit ?? ''))
      continue
    }
    // 槽内多事实：同值视为重复记录，异值走 W1 冲突判定
    const distinctValues = new Set(slotFacts.map((fact) => Number((fact.payload as Record<string, unknown>).quantity)))
    if (distinctValues.size === 1) {
      const fact = slotFacts.reduce((prev, current) => (current.revision >= prev.revision ? current : prev))
      contributions.push(contributionOf(String(slotId || fact.factId), fact))
      continue
    }
    const overlaps = classifyOverlaps(slotFacts, input.policy ?? null)
    const unresolved = overlaps.filter((entry) => entry.state === 'UNRESOLVED_CONFLICT')
    if (unresolved.length > 0) {
      conflicts.push({
        slotId: String(slotId || '(无 slotId)'),
        factIds: slotFacts.map((fact) => fact.factId),
        reason: unresolved[0].reason,
      })
      continue
    }
    const loserIds = new Set(
      overlaps
        .filter((entry) => entry.state === 'POLICY_RESOLVED' && entry.winnerFactId)
        .flatMap((entry) => entry.factIds.filter((id) => id !== entry.winnerFactId)),
    )
    const winner = slotFacts.filter((fact) => !loserIds.has(fact.factId))
    if (winner.length !== 1) {
      conflicts.push({
        slotId: String(slotId || '(无 slotId)'),
        factIds: slotFacts.map((fact) => fact.factId),
        reason: '槽内多事实无法唯一裁决',
      })
      continue
    }
    contributions.push(contributionOf(String(slotId || winner[0].factId), winner[0]))
    units.add(String((winner[0].payload as Record<string, unknown>).unit ?? ''))
  }

  if (conflicts.length > 0) {
    return {
      total: null,
      unit: null,
      contributions,
      conflicts,
      excluded,
      reason: `${conflicts.length} 个计数槽存在未裁决矛盾，正式产量不可确定`,
    }
  }
  if (units.size > 1) {
    return {
      total: null,
      unit: null,
      contributions,
      conflicts,
      excluded,
      reason: `计数单位不一致（${[...units].join('/')}），不得相加`,
    }
  }
  return {
    total: contributions.reduce((sum, item) => sum + item.quantity, 0),
    unit: [...units][0] ?? null,
    contributions,
    conflicts: [],
    excluded,
    reason: null,
  }
}

function contributionOf(slotId: string, fact: BusinessFactEnvelope): CountContribution {
  return {
    factId: fact.factId,
    slotId,
    quantity: Number((fact.payload as Record<string, unknown>).quantity ?? 0),
    source: fact.source,
    revision: fact.revision,
  }
}

export interface QualityTotals {
  good: number | null
  scrap: number | null
  rework: number | null
  total: number | null
  /** 是否满足 good+scrap+rework <= total 与单位一致 */
  consistent: boolean
  issues: readonly string[]
  factIds: readonly string[]
}

/** 汇总质量计数：不自动补 0，缺字段保持 null 并说明 */
export function aggregateQuality(input: {
  equipmentId: string
  window: { from: number; to: number }
  facts: readonly BusinessFactEnvelope[]
}): QualityTotals {
  const facts = input.facts
    .filter((fact) => fact.kind === 'quality.count' && fact.equipmentId === input.equipmentId)
    .filter((fact) => fact.status === 'CONFIRMED')
    .filter((fact) => fact.effectiveFrom < input.window.to && toEnd(fact) > input.window.from)

  if (facts.length === 0) {
    return { good: null, scrap: null, rework: null, total: null, consistent: false, issues: ['窗口内没有已确认的质量事实'], factIds: [] }
  }
  const issues: string[] = []
  let good: number | null = null
  let scrap: number | null = null
  let rework: number | null = null
  let total: number | null = null

  for (const fact of facts) {
    const payload = fact.payload as Record<string, unknown>
    const value = (key: string): number | null => {
      const raw = payload[key]
      return typeof raw === 'number' && Number.isFinite(raw) ? raw : null
    }
    const g = value('good')
    const s = value('scrap')
    const r = value('rework')
    const t = value('total')
    if (g !== null) good = (good ?? 0) + g
    if (s !== null) scrap = (scrap ?? 0) + s
    if (r !== null) rework = (rework ?? 0) + r
    if (t !== null) total = (total ?? 0) + t
  }

  if (good === null) issues.push('缺少良品数量（不得按 100% 良率假定）')
  if (total === null) issues.push('缺少总产量（Quality 分母不可确定）')
  const parts = (good ?? 0) + (scrap ?? 0) + (rework ?? 0)
  if (total !== null && parts > total) issues.push(`good+scrap+rework=${parts} 大于 total=${total}`)

  return {
    good,
    scrap,
    rework,
    total,
    consistent: issues.length === 0,
    issues,
    factIds: facts.map((fact) => fact.factId),
  }
}

/* ------------------------------------------------------------------ */
/* 周期候选 → 正式产量：严格分离                                      */
/* ------------------------------------------------------------------ */

export interface CycleCandidate {
  instanceId: string
  equipmentId: string
  startAt: number
  countCandidate: number | null
}

export interface CandidateToProductionResult {
  /** **恒为 null**：本模块从不把周期候选升级为正式产量 */
  officialProduction: null
  /** 待确认产量（仅当存在已批准映射时给出；仍需人工确认） */
  proposedQuantity: number | null
  requiresConfirmation: boolean
  candidates: readonly CycleCandidate[]
  reason: string
}

/**
 * 周期候选 → 产量：**永不**直接产生正式产量。
 * - 无映射：只返回候选与说明；
 * - 有已批准映射（`mapping.approvedBy` 非空）：给出 `proposedQuantity` 且 `requiresConfirmation=true`。
 */
export function candidatesToProduction(input: {
  candidates: readonly CycleCandidate[]
  mapping?: { quantityPerCandidate: number; approvedBy: string | null; approvedAt: number | null } | null
}): CandidateToProductionResult {
  const withCandidate = input.candidates.filter((candidate) => candidate.countCandidate !== null)
  if (input.mapping && input.mapping.approvedBy && input.mapping.approvedAt !== null && input.mapping.quantityPerCandidate > 0) {
    const proposed = withCandidate.reduce((sum, candidate) => sum + (candidate.countCandidate ?? 0) * input.mapping!.quantityPerCandidate, 0)
    return {
      officialProduction: null,
      proposedQuantity: proposed,
      requiresConfirmation: true,
      candidates: withCandidate,
      reason: `按已批准映射 ${input.mapping.quantityPerCandidate} 件/候选生成待确认产量（仍需人工确认）`,
    }
  }
  return {
    officialProduction: null,
    proposedQuantity: null,
    requiresConfirmation: true,
    candidates: withCandidate,
    reason: '缺少已批准的计数映射：周期候选不得转为正式产量',
  }
}
