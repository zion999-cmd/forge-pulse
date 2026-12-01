/**
 * P010 · W1 业务事实与身份契约（纯 TS，无持久化、无计算）
 *
 * 依据：P010 §6（BusinessFactEnvelope 概念接口）、§4（九组对象与不变量）、§3.1（强制原则）。
 *
 * 本模块只提供**契约与校验**，不写数据库、不实现 OEE、不做状态机：
 *  - 事实来源（MANUAL/PLC/SENSOR/RULE_DERIVED/MES/QMS/OTHER_SYSTEM）与确认状态显式；
 *  - 时间统一 `[effectiveFrom, effectiveTo)`，区分 recordedAt / confirmedAt；
 *  - 修订采用 revision + supersession（不就地覆盖已发布事实）；
 *  - 幂等键、证据引用、审计字段必备；
 *  - 与 P004 `domain/oee.ts` 既有对象比对后收敛字段（见 Handoff §W0 Gap Map）。
 */

/* ------------------------------------------------------------------ */
/* 枚举                                                                */
/* ------------------------------------------------------------------ */

export const FACT_KINDS = [
  'shift.template',
  'shift.occurrence',
  'planned.stop',
  'production.context',
  'ideal.cycle',
  'production.count',
  'quality.count',
  'operating.state',
  'downtime.event',
  'downtime.reason',
] as const
export type FactKind = (typeof FACT_KINDS)[number]

export const FACT_SOURCES = ['MANUAL', 'PLC', 'SENSOR', 'RULE_DERIVED', 'MES', 'QMS', 'OTHER_SYSTEM'] as const
export type FactSource = (typeof FACT_SOURCES)[number]

export const FACT_STATUSES = ['DRAFT', 'CONFIRMED', 'SUPERSEDED', 'REJECTED'] as const
export type FactStatus = (typeof FACT_STATUSES)[number]

export const OPERATING_STATES = ['RUNNING', 'IDLE', 'STOPPED', 'FAULT', 'UNKNOWN'] as const
export type OperatingStateValue = (typeof OPERATING_STATES)[number]

/* ------------------------------------------------------------------ */
/* 契约                                                                */
/* ------------------------------------------------------------------ */

export interface BusinessFactEnvelope<T = Record<string, unknown>> {
  factId: string
  kind: FactKind
  equipmentId: string
  /** 业务生效区间 `[effectiveFrom, effectiveTo)`；`null` 表示开区间 */
  effectiveFrom: number
  effectiveTo: number | null
  payload: T
  source: FactSource
  sourceRef: string
  /** 录入时刻与录入主体（无认证系统时不得虚构真实个人身份） */
  recordedAt: number
  recordedBy: string
  confirmedAt: number | null
  confirmedBy: string | null
  status: FactStatus
  revision: number
  replacesFactId: string | null
  reason: string
  evidenceRefs: readonly string[]
  idempotencyKey: string
  /**
   * R01：**事实本身不携带优先级**。
   * 权威由「经批准的版本化冲突策略」解析（见 `ConflictPolicy`），
   * 单条事实无法通过填写数值取得权威。
   */
}

export interface FactIssue {
  code: FactIssueCode
  path: string
  message: string
}

export const FACT_ISSUE_CODES = {
  FACT_FIELD_INVALID: 'FACT_FIELD_INVALID',
  FACT_KIND_UNSUPPORTED: 'FACT_KIND_UNSUPPORTED',
  FACT_SOURCE_UNSUPPORTED: 'FACT_SOURCE_UNSUPPORTED',
  FACT_STATUS_UNSUPPORTED: 'FACT_STATUS_UNSUPPORTED',
  FACT_INTERVAL_INVALID: 'FACT_INTERVAL_INVALID',
  FACT_CONFIRMATION_REQUIRED: 'FACT_CONFIRMATION_REQUIRED',
  FACT_ACTOR_FABRICATED: 'FACT_ACTOR_FABRICATED',
  FACT_IDEMPOTENCY_MISSING: 'FACT_IDEMPOTENCY_MISSING',
  FACT_REVISION_INVALID: 'FACT_REVISION_INVALID',
  FACT_SUPERSESSION_INVALID: 'FACT_SUPERSESSION_INVALID',
  FACT_QUALITY_ORDER_INVALID: 'FACT_QUALITY_ORDER_INVALID',
  FACT_COUNT_NEGATIVE: 'FACT_COUNT_NEGATIVE',
  FACT_CONFLICT_UNRESOLVED: 'FACT_CONFLICT_UNRESOLVED',
  FACT_SCOPE_FORBIDDEN: 'FACT_SCOPE_FORBIDDEN',
} as const
export type FactIssueCode = (typeof FACT_ISSUE_CODES)[keyof typeof FACT_ISSUE_CODES]

/* ------------------------------------------------------------------ */
/* 载荷（仅 W1 需要的最小结构；后续工作包扩展）                        */
/* ------------------------------------------------------------------ */

export interface OperatingStatePayload {
  state: OperatingStateValue
  /** 细分类（行业模板可扩展），上层必须能映射到标准五态之一 */
  detail?: string
  /** 该区间是否由工艺派生（仅 RULE_DERIVED 允许） */
  derivedFromProcess?: boolean
}

export interface ProductionCountPayload {
  quantity: number
  unit: string
  /** 该计数是否来自周期候选（true 时必须经确认才可视为产量） */
  fromCycleCandidate?: boolean
}

export interface QualityCountPayload {
  good: number
  scrap: number
  rework: number
  /** 总产量（若提供则必须 ≥ good+scrap+rework） */
  total?: number
}

export interface DowntimeEventPayload {
  /** 原因未确认时为 null，不得默认填 "fault" */
  reasonRef: string | null
  lossCategory: 'PLANNED' | 'UNPLANNED' | 'SPEED' | 'QUALITY' | 'UNKNOWN'
  /** 候选说明（自动识别产生） */
  candidate?: boolean
}

export type FactPayload = Record<string, unknown>

/* ------------------------------------------------------------------ */
/* 校验                                                                */
/* ------------------------------------------------------------------ */

const isNonEmpty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0
const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
const oneOf = <T extends string>(values: readonly T[], value: unknown): value is T =>
  typeof value === 'string' && (values as readonly string[]).includes(value)

/** 禁止把 `system` 当成真人确认（无认证系统时只能保留未确认） */
const FABRICATED_ACTORS = new Set(['system', 'SYSTEM', 'root', 'admin'])

export interface FactValidationResult {
  ok: boolean
  issues: readonly FactIssue[]
}

export function validateFactEnvelope(raw: unknown): FactValidationResult {
  const issues: FactIssue[] = []
  const push = (code: FactIssueCode, path: string, message: string) => issues.push({ code, path, message })
  if (typeof raw !== 'object' || raw === null) {
    return { ok: false, issues: [{ code: 'FACT_FIELD_INVALID', path: '$', message: '事实必须是对象' }] }
  }
  const fact = raw as Partial<BusinessFactEnvelope>

  for (const field of ['factId', 'equipmentId', 'sourceRef', 'recordedBy', 'reason', 'idempotencyKey'] as const) {
    if (!isNonEmpty(fact[field])) push('FACT_FIELD_INVALID', field, `${field} 必须是非空字符串`)
  }
  if (!oneOf(FACT_KINDS, fact.kind)) push('FACT_KIND_UNSUPPORTED', 'kind', `未知事实类型 ${String(fact.kind)}`)
  if (!oneOf(FACT_SOURCES, fact.source)) push('FACT_SOURCE_UNSUPPORTED', 'source', `未知来源 ${String(fact.source)}`)
  if (!oneOf(FACT_STATUSES, fact.status)) push('FACT_STATUS_UNSUPPORTED', 'status', `未知状态 ${String(fact.status)}`)

  // 时间：统一半开区间
  if (!isFiniteNumber(fact.effectiveFrom)) {
    push('FACT_FIELD_INVALID', 'effectiveFrom', 'effectiveFrom 必须是有限数值')
  } else if (fact.effectiveTo !== null && fact.effectiveTo !== undefined) {
    if (!isFiniteNumber(fact.effectiveTo)) push('FACT_FIELD_INVALID', 'effectiveTo', 'effectiveTo 必须是有限数值或 null')
    else if (fact.effectiveTo <= fact.effectiveFrom) {
      push('FACT_INTERVAL_INVALID', 'effectiveTo', `半开区间 [${fact.effectiveFrom}, ${fact.effectiveTo}) 非法`)
    }
  }
  if (!isFiniteNumber(fact.recordedAt)) push('FACT_FIELD_INVALID', 'recordedAt', 'recordedAt 必须是有限数值')

  // 修订与取代
  if (!Number.isInteger(fact.revision) || (fact.revision as number) < 1) {
    push('FACT_REVISION_INVALID', 'revision', 'revision 必须是 ≥1 的整数')
  }
  if (fact.revision === 1 && fact.replacesFactId != null) {
    push('FACT_SUPERSESSION_INVALID', 'replacesFactId', 'revision=1 不应取代既有事实')
  }
  if ((fact.revision as number) > 1 && !isNonEmpty(fact.replacesFactId)) {
    push('FACT_SUPERSESSION_INVALID', 'replacesFactId', 'revision>1 必须声明被取代的 factId')
  }
  if (fact.replacesFactId != null && fact.replacesFactId === fact.factId) {
    push('FACT_SUPERSESSION_INVALID', 'replacesFactId', '不得自我取代')
  }

  // 确认与主体
  if (fact.status === 'CONFIRMED') {
    if (!isNonEmpty(fact.confirmedBy) || !isFiniteNumber(fact.confirmedAt)) {
      push('FACT_CONFIRMATION_REQUIRED', 'confirmedBy', 'CONFIRMED 事实必须记录 confirmedBy 与 confirmedAt')
    }
  }
  if (fact.status === 'CONFIRMED' && FABRICATED_ACTORS.has(String(fact.confirmedBy))) {
    push('FACT_ACTOR_FABRICATED', 'confirmedBy', `不得使用 ${String(fact.confirmedBy)} 冒充人工确认`)
  }
  if (FABRICATED_ACTORS.has(String(fact.recordedBy)) && fact.source !== 'RULE_DERIVED') {
    push('FACT_ACTOR_FABRICATED', 'recordedBy', '非派生事实不得由 system 录入（无认证时保留未确认即可）')
  }
  if (fact.status === 'SUPERSEDED' && !isNonEmpty(fact.reason)) {
    push('FACT_FIELD_INVALID', 'reason', 'SUPERSEDED 必须说明原因')
  }

  // 证据与幂等
  if (!Array.isArray(fact.evidenceRefs)) push('FACT_FIELD_INVALID', 'evidenceRefs', 'evidenceRefs 必须是数组')
  if ((fact as Record<string, unknown>).priority !== undefined) {
    push('FACT_FIELD_INVALID', 'priority', '事实不得自带 priority：权威必须由经批准的冲突策略解析')
  }

  // 载荷不变量
  const payload = (fact.payload ?? {}) as Record<string, unknown>
  if (fact.kind === 'production.count') {
    const qty = payload.quantity
    if (!isFiniteNumber(qty) || qty < 0) push('FACT_COUNT_NEGATIVE', 'payload.quantity', '产量必须是非负有限数值')
  }
  if (fact.kind === 'quality.count') {
    const good = payload.good
    const scrap = payload.scrap
    const rework = payload.rework
    if (!isFiniteNumber(good) || good < 0) push('FACT_COUNT_NEGATIVE', 'payload.good', '良品数必须是非负有限数值')
    if (!isFiniteNumber(scrap) || scrap < 0) push('FACT_COUNT_NEGATIVE', 'payload.scrap', '报废数必须是非负有限数值')
    if (!isFiniteNumber(rework) || rework < 0) push('FACT_COUNT_NEGATIVE', 'payload.rework', '返工数必须是非负有限数值')
    if (payload.total !== undefined) {
      if (!isFiniteNumber(payload.total) || payload.total < 0) {
        push('FACT_COUNT_NEGATIVE', 'payload.total', '总数必须是非负有限数值')
      } else if (isFiniteNumber(good) && isFiniteNumber(scrap) && isFiniteNumber(rework) && good + scrap + rework > payload.total) {
        push('FACT_QUALITY_ORDER_INVALID', 'payload.total', 'good+scrap+rework 不得大于 total')
      }
    }
  }
  if (fact.kind === 'operating.state') {
    if (!oneOf(OPERATING_STATES, payload.state)) {
      push('FACT_FIELD_INVALID', 'payload.state', `运行状态必须是 ${OPERATING_STATES.join('/')}`)
    }
    if (payload.derivedFromProcess === true && fact.source !== 'RULE_DERIVED') {
      push('FACT_FIELD_INVALID', 'payload.derivedFromProcess', 'derivedFromProcess 仅允许 RULE_DERIVED 来源')
    }
  }
  if (fact.kind === 'downtime.event') {
    if (!oneOf(['PLANNED', 'UNPLANNED', 'SPEED', 'QUALITY', 'UNKNOWN'] as const, payload.lossCategory)) {
      push('FACT_FIELD_INVALID', 'payload.lossCategory', 'lossCategory 非法')
    }
  }

  return { ok: issues.length === 0, issues }
}

/* ------------------------------------------------------------------ */
/* R01：冲突策略（版本化、需批准）                                     */
/* ------------------------------------------------------------------ */

export interface ConflictPolicy {
  policyId: string
  version: string
  /** 批准人（无认证系统时保留为空 → 策略不可用于裁决） */
  approvedBy: string | null
  approvedAt: number | null
  status: 'APPROVED' | 'DRAFT'
  /** 适用范围：仅对列出的 kind/设备生效（空数组=不适用任何设备） */
  scope: {
    kinds: readonly FactKind[]
    equipmentIds: readonly string[]
  }
  /** 来源优先级（rank 越大越权威）；未列出的来源 rank=0 */
  precedence: readonly { source: FactSource; rank: number }[]
}

export function validateConflictPolicy(raw: unknown): FactValidationResult {
  const issues: FactIssue[] = []
  const push = (code: FactIssueCode, path: string, message: string) => issues.push({ code, path, message })
  if (typeof raw !== 'object' || raw === null) {
    return { ok: false, issues: [{ code: 'FACT_FIELD_INVALID', path: '$', message: '策略必须是对象' }] }
  }
  const policy = raw as Partial<ConflictPolicy>
  if (!isNonEmpty(policy.policyId)) push('FACT_FIELD_INVALID', 'policyId', 'policyId 必须是非空字符串')
  if (!isNonEmpty(policy.version)) push('FACT_FIELD_INVALID', 'version', 'version 必须是非空字符串')
  if (policy.status !== 'APPROVED' && policy.status !== 'DRAFT') {
    push('FACT_FIELD_INVALID', 'status', "status 必须是 APPROVED 或 DRAFT")
  }
  if (policy.status === 'APPROVED') {
    if (!isNonEmpty(policy.approvedBy) || !isFiniteNumber(policy.approvedAt)) {
      push('FACT_CONFIRMATION_REQUIRED', 'approvedBy', 'APPROVED 策略必须记录 approvedBy 与 approvedAt')
    }
  }
  const scope = policy.scope
  if (!scope || !Array.isArray(scope.kinds) || !Array.isArray(scope.equipmentIds)) {
    push('FACT_FIELD_INVALID', 'scope', 'scope 必须包含 kinds 与 equipmentIds 数组')
  }
  if (!Array.isArray(policy.precedence) || policy.precedence.length === 0) {
    push('FACT_FIELD_INVALID', 'precedence', 'precedence 至少包含一个来源')
  } else {
    for (const entry of policy.precedence) {
      if (!oneOf(FACT_SOURCES, entry.source)) push('FACT_SOURCE_UNSUPPORTED', 'precedence.source', `未知来源 ${String(entry.source)}`)
      if (!isFiniteNumber(entry.rank)) push('FACT_FIELD_INVALID', 'precedence.rank', 'rank 必须是有限数值')
    }
  }
  return { ok: issues.length === 0, issues }
}

/* ------------------------------------------------------------------ */
/* 修订与冲突                                                          */
/* ------------------------------------------------------------------ */

/** 由既有事实派生下一 revision（不就地覆盖） */
export function nextRevision(previous: BusinessFactEnvelope, patch: {
  factId: string
  payload: FactPayload
  recordedAt: number
  recordedBy: string
  reason: string
  status?: FactStatus
  confirmedAt?: number | null
  confirmedBy?: string | null
  effectiveFrom?: number
  effectiveTo?: number | null
}): BusinessFactEnvelope {
  return {
    ...previous,
    factId: patch.factId,
    payload: patch.payload,
    effectiveFrom: patch.effectiveFrom ?? previous.effectiveFrom,
    effectiveTo: patch.effectiveTo === undefined ? previous.effectiveTo : patch.effectiveTo,
    recordedAt: patch.recordedAt,
    recordedBy: patch.recordedBy,
    confirmedAt: patch.confirmedAt ?? null,
    confirmedBy: patch.confirmedBy ?? null,
    status: patch.status ?? 'DRAFT',
    revision: previous.revision + 1,
    replacesFactId: previous.factId,
    reason: patch.reason,
    idempotencyKey: `${previous.idempotencyKey}#r${previous.revision + 1}`,
  }
}

/* ------------------------------------------------------------------ */
/* R02：内容摘要（单事实）与指标输入集合摘要（W4）的边界              */
/* ------------------------------------------------------------------ */

/** 摘要能力注入（与 P007 一致：共享模块不直接依赖 node:crypto） */
export interface DigestProvider {
  sha256Hex(bytes: Uint8Array): string
}

import { canonicalStringify } from '../process/canonical'

/**
 * **单条完整事实的内容摘要**（W1 实现）：用于事实身份、审计与输入快照项。
 *
 * 纳入（任何变化都必须改变摘要）：
 *   factId, kind, equipmentId, effectiveFrom, effectiveTo, payload,
 *   source, sourceRef, status, revision, replacesFactId,
 *   confirmedAt, confirmedBy, evidenceRefs（排序后）
 *
 * 不纳入（显式排除，附理由）：
 *   - `recordedAt` / `recordedBy`：录入元数据，补录同一业务事实不应改变其内容身份；
 *   - 任何诊断/展示派生字段（如 reason 文本仅用于审计说明）；
 *   - 冲突裁决结果（`ConflictResolution`）：裁决是策略的产物，不能回写到事实内容身份里。
 * 反例：仅修改 `recordedAt` → 摘要不变；仅修改 `sourceRef` 或证据引用 → 摘要改变。
 */
export function factContentDigest(fact: BusinessFactEnvelope, digest: DigestProvider): string {
  return digest.sha256Hex(new TextEncoder().encode(canonicalStringify(FACT_DIGEST_INCLUDED_OF(fact))))
}

function FACT_DIGEST_INCLUDED_OF(fact: BusinessFactEnvelope): Record<string, unknown> {
  return {
    factId: fact.factId,
    kind: fact.kind,
    equipmentId: fact.equipmentId,
    effectiveFrom: fact.effectiveFrom,
    effectiveTo: fact.effectiveTo,
    payload: fact.payload,
    source: fact.source,
    sourceRef: fact.sourceRef,
    status: fact.status,
    revision: fact.revision,
    replacesFactId: fact.replacesFactId,
    confirmedAt: fact.confirmedAt,
    confirmedBy: fact.confirmedBy,
    evidenceRefs: [...fact.evidenceRefs].sort(),
  }
}

/** 摘要纳入字段清单（供文档与测试引用；顺序即规范化前的语义顺序） */
export const FACT_DIGEST_INCLUDED_FIELDS = [
  'factId',
  'kind',
  'equipmentId',
  'effectiveFrom',
  'effectiveTo',
  'payload',
  'source',
  'sourceRef',
  'status',
  'revision',
  'replacesFactId',
  'confirmedAt',
  'confirmedBy',
  'evidenceRefs',
] as const

/** 摘要显式排除字段（附理由，禁止"顺手纳入"） */
export const FACT_DIGEST_EXCLUDED_FIELDS: readonly { field: string; reason: string }[] = [
  { field: 'recordedAt', reason: '录入元数据：补录同一业务事实不应改变内容身份' },
  { field: 'recordedBy', reason: '录入主体属于审计属性，不改变事实内容' },
  { field: 'reason', reason: '更正说明文本，属于审计描述' },
  { field: 'idempotencyKey', reason: '幂等键属于写入协议，不属于业务内容' },
  { field: 'conflictResolution', reason: '裁决是策略产物，不得回写事实内容身份' },
]

/**
 * **指标有效输入集合摘要**（W4 实现；W1 仅冻结边界与规范化形态）。
 *
 * 定义：对同一（设备, 指标, 口径版本, 上下文, 闭合窗口）内**被采纳的事实集合**，
 * 按 `(factId, revision, factContentDigest)` 排序后与指标定义版本一起做 SHA-256。
 * 显式排除：`evaluationAt`、诊断/展示字段、裁决过程（改用被采纳事实表示）。
 */
export function metricInputSetDigest(
  input: {
    metricKey: string
    definitionVersion: string
    equipmentId: string
    window: { from: number; to: number }
    contextRef: string | null
    facts: readonly { fact: BusinessFactEnvelope; contentDigest: string }[]
  },
  digest: DigestProvider,
): string {
  const payload = {
    metricKey: input.metricKey,
    definitionVersion: input.definitionVersion,
    equipmentId: input.equipmentId,
    window: input.window,
    contextRef: input.contextRef,
    facts: [...input.facts]
      .map((entry) => ({ factId: entry.fact.factId, revision: entry.fact.revision, contentDigest: entry.contentDigest }))
      .sort((a, b) => (a.factId === b.factId ? a.revision - b.revision : a.factId < b.factId ? -1 : 1)),
  }
  return digest.sha256Hex(new TextEncoder().encode(canonicalStringify(payload)))
}

/* ------------------------------------------------------------------ */
/* R03：冲突分类（可并存 / 未解决 / 策略已裁决 / 不可比较）           */
/* ------------------------------------------------------------------ */

export type OverlapState = 'COEXIST' | 'UNRESOLVED_CONFLICT' | 'POLICY_RESOLVED' | 'NOT_COMPARABLE'

/** 计数类事实是"各自贡献"，同一窗口可以有多条（不得据此报冲突） */
const ADDITIVE_KINDS = new Set<FactKind>(['production.count', 'quality.count'])
/** 独占状态类事实：同一设备重叠区间内取值不同即冲突 */
const EXCLUSIVE_STATE_KINDS = new Set<FactKind>(['operating.state'])
/** 配置/区间类事实：按**业务身份**比较（如产品/工单/班次键），不同身份可并存 */
const CONFIG_KINDS = new Set<FactKind>([
  'shift.template',
  'shift.occurrence',
  'planned.stop',
  'production.context',
  'ideal.cycle',
  'downtime.event',
  'downtime.reason',
])

export interface OverlapEntry {
  kind: FactKind
  equipmentId: string
  factIds: readonly string[]
  state: OverlapState
  reason: string
  /** 被策略裁决出的权威事实（仅 POLICY_RESOLVED） */
  winnerFactId?: string
  /** 裁决依据（供审计） */
  basis?: {
    rule: 'CONFIRMED_OVER_DRAFT' | 'PRECEDENCE' | 'CONFLICT_UNRESOLVED' | 'NOT_COMPARABLE' | 'ADDITIVE'
    ranks?: Record<string, number>
    policyRef?: { policyId: string; version: string; approvedBy: string; approvedAt: number }
    businessKey?: string | null
  }
}

/**
 * R05：按 `FactKind` 定义**可比较业务身份**（组合字段），不再"取第一个非空字段"。
 *  - `fields`：参与身份比较的字段（组合键，含 null 占位）；
 *  - `required`：必须全部存在的字段；任一缺失 → 身份不完整，**不得比较**（不能凭巧合字段决定权威）。
 */
export const FACT_BUSINESS_IDENTITY: Partial<Record<FactKind, { fields: readonly string[]; required: readonly string[] }>> = {
  'production.context': { fields: ['workOrderRef', 'productRef'], required: ['workOrderRef', 'productRef'] },
  'ideal.cycle': { fields: ['productRef', 'moldRef'], required: ['productRef'] },
  'shift.template': { fields: ['code'], required: ['code'] },
  'shift.occurrence': { fields: ['shiftId', 'lineId'], required: ['shiftId'] },
  'planned.stop': { fields: ['lineId', 'reasonRef'], required: ['lineId'] },
  'downtime.reason': { fields: ['reasonCode'], required: ['reasonCode'] },
  // 停机事件按设备级时间轴比较：同一区间出现不同原因即冲突
  'downtime.event': { fields: [], required: [] },
  'operating.state': { fields: [], required: [] },
  'production.count': { fields: ['countSlotId', 'unit'], required: [] },
  'quality.count': { fields: ['countSlotId'], required: [] },
}

export interface BusinessIdentity {
  kind: FactKind
  /** 完整身份键（规范化字符串）；身份不完整时为 null */
  key: string | null
  fields: readonly string[]
  missing: readonly string[]
}

/** 计算某事实的业务身份（不比较、不裁决，只做身份构造） */
export function businessIdentityOf(fact: BusinessFactEnvelope): BusinessIdentity {
  const spec = FACT_BUSINESS_IDENTITY[fact.kind]
  if (!spec || spec.fields.length === 0) return { kind: fact.kind, key: null, fields: [], missing: [] }
  const payload = fact.payload as Record<string, unknown>
  const read = (field: string): string | null => {
    const value = payload[field]
    return typeof value === 'string' && value.trim().length > 0 ? value : null
  }
  const missing = spec.required.filter((field) => read(field) === null)
  const values = Object.fromEntries(spec.fields.map((field) => [field, read(field)]))
  return {
    kind: fact.kind,
    key: missing.length > 0 ? null : canonicalStringify(values),
    fields: spec.fields,
    missing,
  }
}

function valueOf(fact: BusinessFactEnvelope): string {
  const payload = fact.payload as Record<string, unknown>
  if (fact.kind === 'operating.state') return String(payload.state ?? '')
  if (fact.kind === 'production.count' || fact.kind === 'quality.count') {
    return `${String(payload.unit ?? '')}|${String(payload.quantity ?? `${String(payload.good ?? '')}/${String(payload.scrap ?? '')}/${String(payload.rework ?? '')}`)}`
  }
  if (fact.kind === 'downtime.event') return `${String(payload.reasonRef ?? '')}|${String(payload.lossCategory ?? '')}`
  return canonicalStringify(payload)
}

/**
 * R04：策略授权校验闭环。
 * 只有**通过 validateConflictPolicy()**、`status=APPROVED`、批准主体/时间有效、
 * 且作用域命中的策略才可以裁决；不完整/非法的策略一律不得取得权威。
 */
function policyApplies(
  policy: ConflictPolicy | null,
  kind: FactKind,
  equipmentId: string,
): policy is ConflictPolicy {
  if (policy === null) return false
  if (!validateConflictPolicy(policy).ok) return false
  if (policy.status !== 'APPROVED') return false
  if (!isNonEmpty(policy.approvedBy) || !isFiniteNumber(policy.approvedAt)) return false
  return policy.scope.kinds.includes(kind) && policy.scope.equipmentIds.includes(equipmentId)
}

function rankOf(policy: ConflictPolicy, source: FactSource): number {
  return policy.precedence.find((entry) => entry.source === source)?.rank ?? 0
}

/**
 * R03：按**事实类型与业务身份**比较重叠事实，输出四态分类。
 *  - ADDITIVE（计数类）：默认 COEXIST；仅当声明了同一 `countSlotId` 且值不同才冲突；
 *  - 独占状态类：重叠且取值不同 → 冲突（再按确认状态/策略裁决）；
 *  - 配置类：业务身份不同 → NOT_COMPARABLE（可并存）。
 */
export function classifyOverlaps(
  facts: readonly BusinessFactEnvelope[],
  policy: ConflictPolicy | null = null,
): OverlapEntry[] {
  const entries: OverlapEntry[] = []
  const active = facts.filter((fact) => fact.status === 'CONFIRMED' || fact.status === 'DRAFT')
  for (let i = 0; i < active.length; i += 1) {
    for (let j = i + 1; j < active.length; j += 1) {
      const a = active[i]
      const b = active[j]
      if (a.kind !== b.kind || a.equipmentId !== b.equipmentId) continue
      if (a.replacesFactId === b.factId || b.replacesFactId === a.factId) continue
      const aTo = a.effectiveTo ?? Number.POSITIVE_INFINITY
      const bTo = b.effectiveTo ?? Number.POSITIVE_INFINITY
      if (!(a.effectiveFrom < bTo && b.effectiveFrom < aTo)) continue

      const base = { kind: a.kind, equipmentId: a.equipmentId, factIds: [a.factId, b.factId] as const }

      // 1) 计数类：各自贡献，可并存
      if (ADDITIVE_KINDS.has(a.kind)) {
        const slotA = (a.payload as Record<string, unknown>).countSlotId
        const slotB = (b.payload as Record<string, unknown>).countSlotId
        if (typeof slotA === 'string' && slotA === slotB && valueOf(a) !== valueOf(b)) {
          entries.push({ ...base, state: 'UNRESOLVED_CONFLICT', reason: `同一计数口径位(${slotA})取值不同`, basis: { rule: 'CONFLICT_UNRESOLVED' } })
        } else {
          entries.push({ ...base, state: 'COEXIST', reason: '计数类事实各自贡献，可并存', basis: { rule: 'ADDITIVE' } })
        }
        continue
      }

      // 2) 配置类：按业务身份比较（R05）
      if (CONFIG_KINDS.has(a.kind)) {
        const identityA = businessIdentityOf(a)
        const identityB = businessIdentityOf(b)
        const equipmentWide = identityA.fields.length === 0 && identityB.fields.length === 0
        if (equipmentWide) {
          // 设备级事实（如停机事件）：直接按时间重叠比较，进入冲突/裁决流程
        } else if (identityA.key === null || identityB.key === null) {
          // 身份不完整 → 不得比较（禁止凭巧合字段决定权威）
          const missing = [...new Set([...identityA.missing, ...identityB.missing])]
          entries.push({
            ...base,
            state: 'NOT_COMPARABLE',
            reason: `业务身份不完整（缺少 ${missing.join('/') || '必要字段'}），无法比较`,
            basis: { rule: 'NOT_COMPARABLE', businessKey: null },
          })
          continue
        } else if (identityA.key !== identityB.key) {
          // 不同业务对象（如不同工单/产品/班次）→ 不可比较，可并存
          entries.push({
            ...base,
            state: 'NOT_COMPARABLE',
            reason: `业务身份不同（${identityA.key} vs ${identityB.key}），不构成冲突`,
            basis: { rule: 'NOT_COMPARABLE', businessKey: `${identityA.key}|${identityB.key}` },
          })
          continue
        }
      }

      // 3) 取值相同 → 一致，无冲突（保留为可并存）
      if (valueOf(a) === valueOf(b)) {
        entries.push({ ...base, state: 'COEXIST', reason: '取值一致，无需裁决', basis: { rule: 'ADDITIVE' } })
        continue
      }

      // 4) DRAFT 不得覆盖已确认事实
      if (a.status === 'CONFIRMED' && b.status === 'DRAFT') {
        entries.push({
          ...base,
          state: 'POLICY_RESOLVED',
          winnerFactId: a.factId,
          reason: 'DRAFT 不得覆盖已确认事实',
          basis: { rule: 'CONFIRMED_OVER_DRAFT' },
        })
        continue
      }
      if (b.status === 'CONFIRMED' && a.status === 'DRAFT') {
        entries.push({
          ...base,
          state: 'POLICY_RESOLVED',
          winnerFactId: b.factId,
          reason: 'DRAFT 不得覆盖已确认事实',
          basis: { rule: 'CONFIRMED_OVER_DRAFT' },
        })
        continue
      }

      // 5) 独占状态类（配置类同身份重叠且值不同也走此路径）：需要经批准的策略
      if (!EXCLUSIVE_STATE_KINDS.has(a.kind) && !CONFIG_KINDS.has(a.kind)) {
        entries.push({ ...base, state: 'UNRESOLVED_CONFLICT', reason: '重叠且取值不同，缺少适用的冲突语义', basis: { rule: 'CONFLICT_UNRESOLVED' } })
        continue
      }
      if (!policyApplies(policy, a.kind, a.equipmentId)) {
        entries.push({
          ...base,
          state: 'UNRESOLVED_CONFLICT',
          reason: '缺少经批准且适用的冲突策略（未批准的优先级不得决定权威）',
          basis: { rule: 'CONFLICT_UNRESOLVED' },
        })
        continue
      }
      const ranks = { [a.factId]: rankOf(policy, a.source), [b.factId]: rankOf(policy, b.source) }
      const policyRef = {
        policyId: policy.policyId,
        version: policy.version,
        approvedBy: policy.approvedBy as string,
        approvedAt: policy.approvedAt as number,
      }
      if (ranks[a.factId] === ranks[b.factId]) {
        entries.push({
          ...base,
          state: 'UNRESOLVED_CONFLICT',
          reason: `策略 ${policy.policyId}@${policy.version} 对 ${a.source}/${b.source} 给出相同优先级`,
          basis: { rule: 'CONFLICT_UNRESOLVED', ranks, policyRef },
        })
        continue
      }
      const winnerFactId = ranks[a.factId] > ranks[b.factId] ? a.factId : b.factId
      entries.push({
        ...base,
        state: 'POLICY_RESOLVED',
        winnerFactId,
        reason: `按经批准策略 ${policy.policyId}@${policy.version} 裁决`,
        basis: { rule: 'PRECEDENCE', ranks, policyRef },
      })
    }
  }
  return entries
}

/**
 * 权限上下文（W1 只定义形状；真实认证在 W5 服务层实现）：
 * 设备/产线级作用域，AI 能力同样走此处，不允许绕过。
 */
export interface PermissionContext {
  subject: string
  roles: readonly string[]
  /** 明确授权的设备集合；空集表示未授权任何设备 */
  equipmentScopes: readonly string[]
  /** 允许的事实类型（写操作） */
  writableKinds: readonly FactKind[]
}

export function assertScope(ctx: PermissionContext, equipmentId: string, kind: FactKind): FactValidationResult {
  const issues: FactIssue[] = []
  if (!ctx.equipmentScopes.includes(equipmentId)) {
    issues.push({ code: 'FACT_SCOPE_FORBIDDEN', path: 'equipmentId', message: `主体无权访问设备 ${equipmentId}` })
  }
  if (!ctx.writableKinds.includes(kind)) {
    issues.push({ code: 'FACT_SCOPE_FORBIDDEN', path: 'kind', message: `主体无权写入事实类型 ${kind}` })
  }
  return { ok: issues.length === 0, issues }
}
