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
    // F03：槽内单位一致性必须检查（与数量是否相同无关）；混单位不得相加
    const slotUnits = new Set(slotFacts.map((fact) => String((fact.payload as Record<string, unknown>).unit ?? '')))
    if (slotUnits.size > 1) {
      conflicts.push({
        slotId: String(slotId || '(无 slotId)'),
        factIds: slotFacts.map((fact) => fact.factId),
        reason: `同一计数槽单位不一致（${[...slotUnits].join('/')}），不得相加`,
      })
      continue
    }
    if (slotFacts.length === 1) {
      const fact = slotFacts[0]
      contributions.push(contributionOf(String(slotId || fact.factId), fact))
      units.add(String((fact.payload as Record<string, unknown>).unit ?? ''))
      continue
    }
    // 槽内多事实、单位一致：同值视为重复记录，异值走 W1 冲突判定
    const distinctValues = new Set(slotFacts.map((fact) => Number((fact.payload as Record<string, unknown>).quantity)))
    if (distinctValues.size === 1) {
      const fact = slotFacts.reduce((prev, current) => (current.revision >= prev.revision ? current : prev))
      contributions.push(contributionOf(String(slotId || fact.factId), fact))
      units.add(String((fact.payload as Record<string, unknown>).unit ?? ''))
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
  /** 是否满足 good+scrap+rework <= total 且无未裁决冲突/重复 */
  consistent: boolean
  issues: readonly string[]
  /** 实际计入汇总的事实（已按槽/修订链/幂等身份去重） */
  factIds: readonly string[]
  /** 同一计数槽的矛盾事实（显式暴露，不并入汇总） */
  conflicts: readonly { slotId: string; factIds: readonly string[]; reason: string }[]
  /** 未计入汇总的事实及原因（重复投递 / 被取代 / 幂等冲突） */
  excluded: readonly { factId: string; reason: string }[]
}

/** 质量事实的内容签名（用于同槽重复/冲突判定） */
function qualitySignature(fact: BusinessFactEnvelope): string {
  const payload = fact.payload as Record<string, unknown>
  const num = (key: string): number | null => {
    const raw = payload[key]
    return typeof raw === 'number' && Number.isFinite(raw) ? raw : null
  }
  return `${String(num('good'))}/${String(num('scrap'))}/${String(num('rework'))}|${String(num('total'))}`
}

const slotOf = (fact: BusinessFactEnvelope): string =>
  String((fact.payload as Record<string, unknown>).countSlotId ?? '')

/**
 * 汇总质量计数：不自动补 0，缺字段保持 null 并说明。
 *
 * F03：按「计数槽 → 修订链 → 幂等身份」三层去重，任何重复投递只计一次；
 * 同槽/同链/同幂等键出现矛盾时**显式冲突**，且此时四个总量一律返回 `null`
 * （不得以「干净的槽」拼出可被误用的部分和）；被丢弃的事实进 `excluded` 留痕。
 */
export function aggregateQuality(input: {
  equipmentId: string
  window: { from: number; to: number }
  facts: readonly BusinessFactEnvelope[]
}): QualityTotals {
  const relevant = input.facts
    .filter((fact) => fact.kind === 'quality.count' && fact.equipmentId === input.equipmentId)
    .filter((fact) => fact.status === 'CONFIRMED')
    .filter((fact) => fact.effectiveFrom < input.window.to && toEnd(fact) > input.window.from)

  const excluded: { factId: string; reason: string }[] = []
  const empty = (issues: string[]): QualityTotals => ({
    good: null,
    scrap: null,
    rework: null,
    total: null,
    consistent: false,
    issues,
    factIds: [],
    conflicts: [],
    excluded,
  })
  if (relevant.length === 0) return empty(['窗口内没有已确认的质量事实'])

  // 1) 同 factId 去重：同 factId 只保留最高 revision（重复投递不双记）
  const byId = new Map<string, BusinessFactEnvelope>()
  for (const fact of relevant) {
    const existing = byId.get(fact.factId)
    if (existing === undefined) {
      byId.set(fact.factId, fact)
      continue
    }
    if (fact.revision > existing.revision) byId.set(fact.factId, fact)
    excluded.push({ factId: fact.factId, reason: '同 factId 重复投递已去重' })
  }

  // 2) 修订链收敛：同一链只计最高 revision；同 revision 分叉或分叉内容不同 → 冲突
  const chainRootOf = (fact: BusinessFactEnvelope): string => {
    let current = fact
    const visited = new Set<string>()
    while (current.replacesFactId !== null && byId.has(current.replacesFactId) && !visited.has(current.factId)) {
      visited.add(current.factId)
      current = byId.get(current.replacesFactId) as BusinessFactEnvelope
    }
    return current.factId
  }
  const chains = new Map<string, BusinessFactEnvelope[]>()
  for (const fact of byId.values()) {
    const root = chainRootOf(fact)
    chains.set(root, [...(chains.get(root) ?? []), fact])
  }

  const conflicts: { slotId: string; factIds: readonly string[]; reason: string }[] = []
  const heads: BusinessFactEnvelope[] = []
  for (const chain of chains.values()) {
    const maxRevision = Math.max(...chain.map((fact) => fact.revision))
    const chainHeads = chain.filter((fact) => fact.revision === maxRevision)
    const signatures = new Set(chainHeads.map(qualitySignature))
    if (signatures.size > 1) {
      conflicts.push({
        slotId: String(slotOf(chainHeads[0]) || '(无 slotId)'),
        factIds: chainHeads.map((fact) => fact.factId),
        reason: `同一修订链在 r${maxRevision} 分叉且内容不同，未计入汇总`,
      })
      continue
    }
    heads.push(chainHeads[0])
    for (const fact of chain) {
      if (fact.factId === chainHeads[0].factId) continue
      excluded.push({
        factId: fact.factId,
        reason:
          fact.revision === maxRevision
            ? '同修订链同 revision 同内容重复记录已去重'
            : `被修订链中更高 revision（r${maxRevision} @ ${chainHeads[0].factId}）取代，不参与汇总`,
      })
    }
  }

  // 3) 幂等身份去重：同 idempotencyKey 视为同一事实；异内容 → 显式冲突（不累计）
  const byKey = new Map<string, BusinessFactEnvelope>()
  const deduped: BusinessFactEnvelope[] = []
  for (const fact of heads) {
    const existing = byKey.get(fact.idempotencyKey)
    if (existing === undefined) {
      byKey.set(fact.idempotencyKey, fact)
      deduped.push(fact)
      continue
    }
    if (qualitySignature(existing) === qualitySignature(fact)) {
      excluded.push({ factId: fact.factId, reason: '同幂等键同内容重复投递已去重' })
      continue
    }
    conflicts.push({
      slotId: String(slotOf(fact) || '(无 slotId)'),
      factIds: [existing.factId, fact.factId],
      reason: `幂等键 ${fact.idempotencyKey} 对应不同质量内容，未计入汇总`,
    })
  }

  // 4) 按 countSlotId 分槽：同槽同值 → 重复；同槽异值 → 冲突（不得重复累计）
  const bySlot = new Map<string, BusinessFactEnvelope[]>()
  for (const fact of deduped) {
    const slot = slotOf(fact)
    bySlot.set(slot, [...(bySlot.get(slot) ?? []), fact])
  }

  const adopted: BusinessFactEnvelope[] = []
  for (const [slotId, slotFacts] of bySlot) {
    const signatures = new Set(slotFacts.map(qualitySignature))
    if (signatures.size > 1) {
      conflicts.push({
        slotId: String(slotId || '(无 slotId)'),
        factIds: slotFacts.map((fact) => fact.factId),
        reason: '同一质量计数槽取值不同，未计入汇总（不得重复累计）',
      })
      continue
    }
    const latest = slotFacts.reduce((prev, current) => (current.revision >= prev.revision ? current : prev))
    adopted.push(latest)
    for (const fact of slotFacts) {
      if (fact.factId !== latest.factId) excluded.push({ factId: fact.factId, reason: '同槽同值重复记录已去重' })
    }
  }

  const issues: string[] = []
  let good: number | null = null
  let scrap: number | null = null
  let rework: number | null = null
  let total: number | null = null

  for (const fact of adopted) {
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
  for (const conflict of conflicts) issues.push(`槽 ${conflict.slotId || '(无 slotId)'} 存在未裁决矛盾，未计入汇总`)

  const conflicted = conflicts.length > 0
  if (conflicted) {
    // 存在未裁决矛盾：不得以其它干净槽拼出可被误用的部分和
    issues.push('存在未裁决冲突/重复矛盾，质量汇总不可确定（四个总量一律为 null）')
    good = null
    scrap = null
    rework = null
    total = null
  }

  return {
    good,
    scrap,
    rework,
    total,
    consistent: !conflicted && issues.length === 0,
    issues,
    factIds: adopted.map((fact) => fact.factId),
    conflicts,
    excluded,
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
