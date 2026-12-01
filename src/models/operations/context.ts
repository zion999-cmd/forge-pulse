/**
 * P010 · W3 生产上下文与标准节拍
 *
 * 约束（P010 §4 B05-02/03、§6；已批准决策 2/3）：
 *  - `ProductionContext` 只表达"设备 × 产品/工单引用 × 生效区间"，不是完整工单执行系统；
 *  - **互斥上下文**（同一时刻多个工单 / 多个产品）必须显式失败：返回 `null` + 冲突说明 + 事实证据，
 *    不得静默择一；来源优先级策略只裁决**同一业务对象**的来源冲突，不能替业务决定"在产的是哪个工单"；
 *  - `IdealCycleStandard` **独立**于上下文：按设备 × 产品（可选模具）版本化；
 *  - **来源声明不等于批准**：人工与 MES/PLC/QMS 一律需要「可验证的来源绑定 + 经批准的业务批准策略」，
 *    `source` 字符串本身不授予权威（已批准决策 2）；
 *  - 缺上下文或标准时返回 `null` + 明确原因，**不得填默认值**；
 *  - 修订链（新 factId + `replacesFactId`）中已被取代的事实不参与解析。
 */

import { classifyOverlaps, type BusinessFactEnvelope, type ConflictPolicy, type FactSource } from './facts'
import { canonicalStringify } from '../process/canonical'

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
  /** 不可用时为 null（缺事实 / 互斥上下文 / 冲突未裁决 / 未确认） */
  context: ProductionContextView | null
  reason: string | null
  conflicts: readonly { factIds: readonly string[]; reason: string }[]
}

const toEnd = (fact: BusinessFactEnvelope): number => fact.effectiveTo ?? Number.POSITIVE_INFINITY

/**
 * 修订链收敛：若 v2 通过 `replacesFactId` 取代 v1，且两者都在输入集合中，
 * 则 v1 已被取代，不得再参与解析（决策 3：追加式修订链）。
 */
export function dropSuperseded(facts: readonly BusinessFactEnvelope[]): BusinessFactEnvelope[] {
  const replaced = new Set(facts.map((fact) => fact.replacesFactId).filter((id): id is string => typeof id === 'string'))
  return facts.filter((fact) => !replaced.has(fact.factId))
}

const textOf = (fact: BusinessFactEnvelope, field: string): string => {
  const value = (fact.payload as Record<string, unknown>)[field]
  return typeof value === 'string' ? value : ''
}

/** 事实内容的规范化签名（用于识别「完全相同的重复记录」） */
const signatureOf = (fact: BusinessFactEnvelope): string =>
  `${fact.effectiveFrom}|${fact.effectiveTo}|${canonicalStringify(fact.payload)}`

/**
 * 同业务身份下**内容完全一致**的重复记录合并为一条（保留全部 factId 作为证据）。
 * 内容不同 → 返回 `null`（互斥/歧义，不得择一）。
 */
function collapseIdentical(facts: readonly BusinessFactEnvelope[]): { primary: BusinessFactEnvelope; factIds: string[] } | null {
  const signatures = new Set(facts.map(signatureOf))
  if (signatures.size !== 1) return null
  const sorted = [...facts].sort((a, b) => (a.factId < b.factId ? -1 : a.factId > b.factId ? 1 : 0))
  return { primary: sorted[0], factIds: sorted.map((fact) => fact.factId) }
}

/**
 * F02：把候选上下文按「产品 + 工单」业务身份分组。
 * 分组数 > 1 即表示同一时刻并存多个**互斥**上下文——此时没有任何计算可以自行择一。
 */
function groupContexts(facts: readonly BusinessFactEnvelope[]): Map<
  string,
  { productRef: string; workOrderRef: string; factIds: string[] }
> {
  const groups = new Map<string, { productRef: string; workOrderRef: string; factIds: string[] }>()
  for (const fact of facts) {
    const productRef = textOf(fact, 'productRef')
    const workOrderRef = textOf(fact, 'workOrderRef')
    const key = `${productRef}\u0000${workOrderRef}`
    const group = groups.get(key) ?? { productRef, workOrderRef, factIds: [] }
    group.factIds.push(fact.factId)
    groups.set(key, group)
  }
  return groups
}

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
  const active = dropSuperseded(
    input.facts.filter(
      (fact) =>
        fact.kind === 'production.context' &&
        fact.equipmentId === input.equipmentId &&
        fact.status === 'CONFIRMED' &&
        fact.effectiveFrom <= input.at &&
        toEnd(fact) > input.at,
    ),
  )

  if (active.length === 0) {
    return { context: null, reason: '该时刻没有已确认的生产上下文事实（不得填默认产品/工单）', conflicts: [] }
  }

  // F02：互斥上下文先于来源裁决判定——策略只能裁决同一业务对象的来源冲突。
  const groups = groupContexts(active)
  if (groups.size > 1) {
    const products = [...new Set([...groups.values()].map((group) => group.productRef))].filter(Boolean)
    const workOrders = [...new Set([...groups.values()].map((group) => group.workOrderRef))].filter(Boolean)
    const reason =
      products.length > 1
        ? `同一时刻存在多个产品上下文（${products.join('/')}），互斥，需人工裁决`
        : `同一产品（${products[0] ?? '(缺失)'}）存在多个工单同时有效（${workOrders.join('/') || '(缺失)'}），互斥，需人工裁决`
    return {
      context: null,
      reason,
      conflicts: [...groups.values()].map((group) => ({
        factIds: group.factIds,
        reason: `互斥上下文：产品 ${group.productRef || '(缺失)'} / 工单 ${group.workOrderRef || '(缺失)'}，与其它 ${groups.size - 1} 个同时有效的上下文并存`,
      })),
    }
  }

  const overlaps = classifyOverlaps(active, input.policy ?? null)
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
  const usable = active.filter((fact) => !loserIds.has(fact.factId))
  let primary: BusinessFactEnvelope
  let factIds: string[]
  if (usable.length === 1) {
    primary = usable[0]
    factIds = [usable[0].factId]
  } else {
    const collapsed = collapseIdentical(usable)
    if (!collapsed) {
      return {
        context: null,
        reason: `生产上下文无法唯一裁决（候选 ${usable.map((fact) => fact.factId).join('/')}），需人工裁决`,
        conflicts: [{ factIds: usable.map((fact) => fact.factId), reason: '同一业务对象存在多个不同内容的可用上下文' }],
      }
    }
    primary = collapsed.primary
    factIds = collapsed.factIds
  }

  const payload = primary.payload as Record<string, unknown>
  return {
    context: {
      contextId: primary.factId,
      equipmentId: primary.equipmentId,
      productRef: String(payload.productRef ?? ''),
      workOrderRef: String(payload.workOrderRef ?? ''),
      effectiveFrom: primary.effectiveFrom,
      effectiveTo: primary.effectiveTo,
      factIds,
      source: primary.source,
    },
    reason: null,
    conflicts: [],
  }
}

/* ------------------------------------------------------------------ */
/* 标准节拍：来源绑定 + 业务批准策略（决策 2）                        */
/* ------------------------------------------------------------------ */

/**
 * 已批准的标准节拍批准策略。
 * 只有**已批准**策略中显式登记的 `(source, sourceRef)` 绑定才被授权；
 * MES/PLC/QMS 同样如此——`source` 字符串本身不授予权威。
 */
export interface IdealCycleApprovalPolicy {
  policyId: string
  version: string
  status: 'APPROVED' | 'DRAFT'
  approvedBy: string | null
  approvedAt: number | null
  bindings: readonly { source: FactSource; sourceRef: string; approvalRef: string }[]
}

const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0

function approvalPolicyUsable(policy: IdealCycleApprovalPolicy | null | undefined): policy is IdealCycleApprovalPolicy {
  if (!policy) return false
  if (policy.status !== 'APPROVED') return false
  if (!isNonEmptyString(policy.policyId) || !isNonEmptyString(policy.version)) return false
  if (!isNonEmptyString(policy.approvedBy) || typeof policy.approvedAt !== 'number' || !Number.isFinite(policy.approvedAt)) return false
  return Array.isArray(policy.bindings) && policy.bindings.length > 0
}

interface Authorization {
  ok: boolean
  reason: string | null
  binding: { source: FactSource; sourceRef: string; approvalRef: string } | null
  policyRef: { policyId: string; version: string } | null
}

/**
 * 决策 2 的公开判定：某条标准节拍事实是否获得「可验证来源绑定 + 业务批准」。
 * W4 用它计算节拍版本边界（与 `resolveIdealCycle()` 内部完全同一套判定）。
 */
export function isIdealCycleAuthorized(
  fact: BusinessFactEnvelope,
  policy: IdealCycleApprovalPolicy | null | undefined,
): boolean {
  return authorizeIdealCycle(fact, policy).ok
}

/** 判定某条标准节拍事实是否获得「可验证来源绑定 + 业务批准」（决策 2） */
function authorizeIdealCycle(
  fact: BusinessFactEnvelope,
  policy: IdealCycleApprovalPolicy | null | undefined,
): Authorization {
  if (!approvalPolicyUsable(policy)) {
    return {
      ok: false,
      reason: '标准节拍缺少批准来源：未提供经批准的业务批准策略（source 字符串本身不构成批准）',
      binding: null,
      policyRef: null,
    }
  }
  const binding = policy.bindings.find((entry) => entry.source === fact.source && entry.sourceRef === fact.sourceRef)
  if (!binding || !isNonEmptyString(binding.approvalRef)) {
    return {
      ok: false,
      reason: `标准节拍缺少批准来源：${fact.source}/${fact.sourceRef} 未在已批准策略 ${policy.policyId}@${policy.version} 中登记来源绑定`,
      binding: null,
      policyRef: { policyId: policy.policyId, version: policy.version },
    }
  }
  const payload = fact.payload as Record<string, unknown>
  const approvedBy = payload.approvedBy
  if (!isNonEmptyString(approvedBy)) {
    return {
      ok: false,
      reason: '标准节拍缺少批准来源：未声明业务批准人 approvedBy（来源声明不构成批准）',
      binding: null,
      policyRef: { policyId: policy.policyId, version: policy.version },
    }
  }
  if (approvedBy === fact.recordedBy) {
    return {
      ok: false,
      reason: '标准节拍缺少批准来源：批准人不得与录入人相同（职责分离）',
      binding: null,
      policyRef: { policyId: policy.policyId, version: policy.version },
    }
  }
  return {
    ok: true,
    reason: null,
    binding,
    policyRef: { policyId: policy.policyId, version: policy.version },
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
  /** 恒为 true：只有通过「来源绑定 + 业务批准」判定的事实才会出现在这里 */
  approvedSource: boolean
  /** 授权证据（策略版本 + 来源绑定 + 业务批准引用） */
  approval: {
    policyId: string
    version: string
    source: FactSource
    sourceRef: string
    approvalRef: string
    approvedBy: string
  }
}

export interface IdealCycleResolution {
  standard: IdealCycleStandardView | null
  reason: string | null
  conflicts: readonly { factIds: readonly string[]; reason: string }[]
}

/**
 * 解析标准节拍（独立于生产上下文）。
 * 规则：
 *  - 只采纳 CONFIRMED 且未被取代的事实；
 *  - 每条事实必须同时满足：已批准策略 + 登记过的 `(source, sourceRef)` 绑定 + 业务批准人（≠ 录入人）；
 *  - 同一业务身份（产品 + 模具）多版本冲突 → 按策略裁决，未裁决不可用；
 *  - 同产品多个模具同时有效 → 互斥，返回 `null`（不静默取最新）；
 *  - 缺标准 → `null`（性能指标不得用默认节拍）。
 */
export function resolveIdealCycle(input: {
  equipmentId: string
  productRef: string
  at: number
  facts: readonly BusinessFactEnvelope[]
  policy?: ConflictPolicy | null
  approvalPolicy?: IdealCycleApprovalPolicy | null
}): IdealCycleResolution {
  const candidates = dropSuperseded(
    input.facts.filter(
      (fact) =>
        fact.kind === 'ideal.cycle' &&
        fact.equipmentId === input.equipmentId &&
        fact.status === 'CONFIRMED' &&
        String((fact.payload as Record<string, unknown>).productRef ?? '') === input.productRef &&
        fact.effectiveFrom <= input.at &&
        toEnd(fact) > input.at,
    ),
  )

  if (candidates.length === 0) {
    return {
      standard: null,
      reason: `产品 ${input.productRef || '(缺失)'} 在该时刻没有已确认的标准节拍（不得用默认值）`,
      conflicts: [],
    }
  }

  const authorized: { fact: BusinessFactEnvelope; authorization: Authorization }[] = []
  const rejectionReasons: string[] = []
  for (const fact of candidates) {
    const authorization = authorizeIdealCycle(fact, input.approvalPolicy)
    if (authorization.ok) authorized.push({ fact, authorization })
    else if (authorization.reason) rejectionReasons.push(`${fact.factId}: ${authorization.reason}`)
  }
  if (authorized.length === 0) {
    return {
      standard: null,
      reason: rejectionReasons[0] ?? '标准节拍缺少批准来源',
      conflicts: [],
    }
  }

  const authorizedFacts = authorized.map((entry) => entry.fact)
  // 同产品多模具（不同业务身份）→ 互斥：无法判定在产模具时不得择一
  const molds = new Set(authorizedFacts.map((fact) => String((fact.payload as Record<string, unknown>).moldRef ?? '')))
  if (molds.size > 1) {
    const groups = new Map<string, string[]>()
    for (const fact of authorizedFacts) {
      const mold = String((fact.payload as Record<string, unknown>).moldRef ?? '')
      groups.set(mold, [...(groups.get(mold) ?? []), fact.factId])
    }
    return {
      standard: null,
      reason: `产品 ${input.productRef} 同时存在多个模具的标准节拍（${[...molds].map((mold) => mold || '(未声明模具)').join('/')}），互斥，需人工裁决`,
      conflicts: [...groups.entries()].map(([mold, factIds]) => ({
        factIds,
        reason: `互斥标准：产品 ${input.productRef} / 模具 ${mold || '(未声明)'}`,
      })),
    }
  }

  const overlaps = classifyOverlaps(authorizedFacts, input.policy ?? null)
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
  const usable = authorized.filter((entry) => !loserIds.has(entry.fact.factId))
  let chosen: { fact: BusinessFactEnvelope; authorization: Authorization }
  let standardFactIds: string[]
  if (usable.length === 1) {
    chosen = usable[0]
    standardFactIds = [usable[0].fact.factId]
  } else {
    const collapsed = collapseIdentical(usable.map((entry) => entry.fact))
    const match = collapsed ? usable.find((entry) => entry.fact.factId === collapsed.primary.factId) : undefined
    if (!collapsed || !match) {
      return {
        standard: null,
        reason: `标准节拍无法唯一裁决（候选 ${usable.map((entry) => entry.fact.factId).join('/')}），需人工裁决`,
        conflicts: [{ factIds: usable.map((entry) => entry.fact.factId), reason: '同一业务对象存在多个不同内容的可用标准' }],
      }
    }
    chosen = match
    standardFactIds = collapsed.factIds
  }

  const { fact: resolved, authorization } = chosen
  const payload = resolved.payload as Record<string, unknown>
  const idealCycleMs = Number(payload.idealCycleMs)
  if (!Number.isFinite(idealCycleMs) || idealCycleMs <= 0) {
    return { standard: null, reason: '标准节拍数值非法（必须为正数毫秒）', conflicts: [] }
  }
  const unit = typeof payload.unit === 'string' && payload.unit.length > 0 ? payload.unit : 'ms'
  if (unit !== 'ms') {
    return { standard: null, reason: `标准节拍单位必须为 ms，实际 ${unit}`, conflicts: [] }
  }

  const binding = authorization.binding as NonNullable<Authorization['binding']>
  const policyRef = authorization.policyRef as NonNullable<Authorization['policyRef']>
  return {
    standard: {
      standardId: resolved.factId,
      equipmentId: resolved.equipmentId,
      productRef: input.productRef,
      moldRef: typeof payload.moldRef === 'string' && payload.moldRef.length > 0 ? payload.moldRef : null,
      idealCycleMs,
      unit,
      factIds: standardFactIds,
      source: resolved.source,
      approvedSource: true,
      approval: {
        policyId: policyRef.policyId,
        version: policyRef.version,
        source: binding.source,
        sourceRef: binding.sourceRef,
        approvalRef: binding.approvalRef,
        approvedBy: String(payload.approvedBy),
      },
    },
    reason: null,
    conflicts: [],
  }
}
