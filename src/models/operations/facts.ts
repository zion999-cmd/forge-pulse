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
  /** 来源中立：同一时刻多来源冲突时使用的显式优先级（数字越大越优先） */
  priority: number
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
  if (!isFiniteNumber(fact.priority)) push('FACT_FIELD_INVALID', 'priority', 'priority 必须是有限数值')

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

/** 事实内容摘要（用于指标输入快照与可复算性） */
export function factDigest(fact: BusinessFactEnvelope): string {
  // 使用稳定序列化（键排序）避免字段顺序影响摘要
  const canonical = (value: unknown): string => {
    if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
    if (value && typeof value === 'object') {
      return `{${Object.entries(value as Record<string, unknown>)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
        .join(',')}}`
    }
    return JSON.stringify(value) ?? 'null'
  }
  const body = canonical({
    factId: fact.factId,
    kind: fact.kind,
    equipmentId: fact.equipmentId,
    effectiveFrom: fact.effectiveFrom,
    effectiveTo: fact.effectiveTo,
    payload: fact.payload,
    source: fact.source,
    status: fact.status,
    revision: fact.revision,
    confirmedBy: fact.confirmedBy,
    evidenceRefs: [...fact.evidenceRefs].sort(),
  })
  return body
}

export interface ConflictResult {
  conflicts: readonly { kind: FactKind; equipmentId: string; factIds: readonly string[]; reason: string }[]
}

/**
 * 多来源/多事实冲突检测：
 *  - 同一设备、同一事实类型、区间重叠且优先级相同 → 冲突必须显式暴露（不静默择一）；
 *  - 优先级不同 → 记录为"已裁决"，但仍保留全部事实与证据。
 */
export function detectConflicts(facts: readonly BusinessFactEnvelope[]): ConflictResult {
  const conflicts: { kind: FactKind; equipmentId: string; factIds: readonly string[]; reason: string }[] = []
  const active = facts.filter((fact) => fact.status === 'CONFIRMED' || fact.status === 'DRAFT')
  for (let i = 0; i < active.length; i += 1) {
    for (let j = i + 1; j < active.length; j += 1) {
      const a = active[i]
      const b = active[j]
      if (a.kind !== b.kind || a.equipmentId !== b.equipmentId) continue
      if (a.replacesFactId === b.factId || b.replacesFactId === a.factId) continue
      const aTo = a.effectiveTo ?? Number.POSITIVE_INFINITY
      const bTo = b.effectiveTo ?? Number.POSITIVE_INFINITY
      const overlap = a.effectiveFrom < bTo && b.effectiveFrom < aTo
      if (!overlap) continue
      if (a.priority === b.priority) {
        conflicts.push({
          kind: a.kind,
          equipmentId: a.equipmentId,
          factIds: [a.factId, b.factId],
          reason: `同优先级(${a.priority})的 ${a.source} 与 ${b.source} 事实区间重叠，需人工裁决`,
        })
      }
    }
  }
  return { conflicts }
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
