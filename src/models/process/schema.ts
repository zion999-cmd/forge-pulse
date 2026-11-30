/**
 * P007 · 通用工艺配置契约（类型 + 运行时结构校验）
 *
 * 权威依据：P006 Gate 1 冻结的 `process-configuration-metamodel.md` M1–M5 与
 * `product-capability-model.md`（B03），以及 `P006-GATE4-Implementation-Architecture.md` §2。
 *
 * 边界（P007 Proposal §3.2）：
 *  - 只有类型、结构校验与编译；**不做条件求值、不做状态机、不产生阶段/周期结果**。
 *  - 不引用 `derive.ts`、不引用 `EquipmentKind`/`RuleConfig`，不引入任何设备专用分支。
 *  - 不读数据库/文件/网络，不使用 Date.now()/随机数。
 */

export const PROCESS_SCHEMA_VERSION = 1 as const

/* ------------------------------------------------------------------ */
/* 基础枚举（用 const 数组 + 联合类型，避免 TS enum，兼容 erasableSyntaxOnly） */
/* ------------------------------------------------------------------ */

export const CONDITION_TYPES = [
  'edge',
  'level',
  'threshold',
  'and',
  'or',
  'not',
  'held-for',
  'within',
  'sequence',
  'missing-after',
] as const
export type ConditionType = (typeof CONDITION_TYPES)[number]

export const ON_UNKNOWN_POLICIES = ['propagate', 'block', 'diagnose'] as const
export type OnUnknownPolicy = (typeof ON_UNKNOWN_POLICIES)[number]

export const SIGNAL_TYPES = ['boolean', 'number', 'enum'] as const
export type SignalType = (typeof SIGNAL_TYPES)[number]

export const SAMPLE_MODES = ['polling', 'edge-interrupt', 'manual'] as const
export type SampleMode = (typeof SAMPLE_MODES)[number]

export const COMPLETION_POLICIES = ['strict', 'allow-inferred-end'] as const
export type CompletionPolicy = (typeof COMPLETION_POLICIES)[number]

export const TIMEOUT_POLICIES = ['mark-incomplete', 'raise-provisional-anomaly'] as const
export type TimeoutPolicy = (typeof TIMEOUT_POLICIES)[number]

export const OBSERVABILITY_KINDS = ['direct', 'inferred', 'unobservable'] as const
export type ObservabilityKind = (typeof OBSERVABILITY_KINDS)[number]

export const OVERLAP_POLICIES = ['reject', 'mark-ambiguous', 'allow-distinct-instance'] as const
export type OverlapPolicy = (typeof OVERLAP_POLICIES)[number]

export const COUNTING_POLICIES = ['none', 'candidate', 'requires-confirmation'] as const
export type CountingPolicy = (typeof COUNTING_POLICIES)[number]

export const EVIDENCE_POLICIES = ['required', 'optional'] as const
export type EvidencePolicy = (typeof EVIDENCE_POLICIES)[number]

export const SOURCE_POLICIES = ['authoritative', 'prefer-confirmed', 'report-conflict'] as const
export type SourcePolicy = (typeof SOURCE_POLICIES)[number]

export const STATE_UNKNOWN_POLICIES = ['unknown', 'hold-with-stale-flag'] as const
export type StateUnknownPolicy = (typeof STATE_UNKNOWN_POLICIES)[number]

export const METRIC_UNITS = ['ms', 'count', 'ratio', 'percent'] as const
export type MetricUnit = (typeof METRIC_UNITS)[number]

/* ------------------------------------------------------------------ */
/* 错误契约（P007 §6：稳定、可机器识别、带字段定位）                    */
/* ------------------------------------------------------------------ */

export const ISSUE_CODES = {
  PROFILE_SCHEMA_UNSUPPORTED: 'PROFILE_SCHEMA_UNSUPPORTED',
  PROFILE_DUPLICATE_ID: 'PROFILE_DUPLICATE_ID',
  /** P007 细化：Profile 层字段缺失/枚举非法/类型错误（M1–M5 未提供专门错误码） */
  PROFILE_FIELD_INVALID: 'PROFILE_FIELD_INVALID',
  ROLE_NOT_FOUND: 'ROLE_NOT_FOUND',
  ROLE_BINDING_MISSING: 'ROLE_BINDING_MISSING',
  ROLE_BINDING_CONFLICT: 'ROLE_BINDING_CONFLICT',
  SIGNAL_POINT_NOT_FOUND: 'SIGNAL_POINT_NOT_FOUND',
  SIGNAL_TYPE_MISMATCH: 'SIGNAL_TYPE_MISMATCH',
  SIGNAL_UNIT_MISMATCH: 'SIGNAL_UNIT_MISMATCH',
  CONDITION_TYPE_UNSUPPORTED: 'CONDITION_TYPE_UNSUPPORTED',
  CONDITION_ARGUMENT_INVALID: 'CONDITION_ARGUMENT_INVALID',
  CONDITION_REFERENCE_MISSING: 'CONDITION_REFERENCE_MISSING',
  CONDITION_CYCLE_DETECTED: 'CONDITION_CYCLE_DETECTED',
  PROCESS_REFERENCE_MISSING: 'PROCESS_REFERENCE_MISSING',
  PROCESS_POLICY_INVALID: 'PROCESS_POLICY_INVALID',
  EFFECTIVE_INTERVAL_INVALID: 'EFFECTIVE_INTERVAL_INVALID',
  EFFECTIVE_INTERVAL_OVERLAP: 'EFFECTIVE_INTERVAL_OVERLAP',
  /** F02：编译未指定目标设备身份 */
  EQUIPMENT_ID_MISSING: 'EQUIPMENT_ID_MISSING',
  /** F02：绑定点位存在但不属于目标设备（跨设备错绑） */
  SIGNAL_POINT_NOT_OWNED: 'SIGNAL_POINT_NOT_OWNED',
} as const

export type IssueCode = (typeof ISSUE_CODES)[keyof typeof ISSUE_CODES]

export type IssueSeverity = 'error' | 'warning'

export interface ValidationIssue {
  code: IssueCode
  severity: IssueSeverity
  /** 定位到具体字段或集合项，例如 `conditions[2].arguments.durationMs` */
  path: string
  message: string
  entityId?: string
  relatedIds?: readonly string[]
}

/* ------------------------------------------------------------------ */
/* 定义对象                                                            */
/* ------------------------------------------------------------------ */

export interface ProcessTemplate {
  templateId: string
  code: string
  name: string
  description?: string
  schemaVersion: number
  metadata?: Readonly<Record<string, string>>
}

/** M1 · 条件定义（判别联合，禁止用 Record<string, unknown> 承载业务结构） */
interface ConditionBase {
  conditionId: string
  onUnknown: OnUnknownPolicy
  schemaVersion: number
  description?: string
  /**
   * P006 M1 允许的可选质量要求。P008 需要它来决定"质量不足时是否可判定"。
   * 结构在 M1 未细化，P008 采用最小可校验形态：`minQuality` 为允许的最低事件质量。
   */
  qualityRequirement?: { minQuality?: 'good' | 'uncertain' }
  /** P006 M1 允许的可选时钟域；与执行策略声明不一致时执行期返回 UNKNOWN。 */
  clockDomain?: string
}

export interface EdgeCondition extends ConditionBase {
  type: 'edge'
  arguments: { role: string; direction: 'rising' | 'falling' }
}

export interface LevelCondition extends ConditionBase {
  type: 'level'
  arguments: { role: string; equals: boolean | number | string }
}

export interface ThresholdCondition extends ConditionBase {
  type: 'threshold'
  arguments: {
    role: string
    operator: 'gt' | 'gte' | 'lt' | 'lte' | 'between'
    value: number
    upper?: number
  }
}

export interface AndCondition extends ConditionBase {
  type: 'and'
  arguments: { conditions: readonly string[] }
}

export interface OrCondition extends ConditionBase {
  type: 'or'
  arguments: { conditions: readonly string[] }
}

export interface NotCondition extends ConditionBase {
  type: 'not'
  arguments: { condition: string }
}

export interface HeldForCondition extends ConditionBase {
  type: 'held-for'
  arguments: { condition: string; durationMs: number }
}

export interface WithinCondition extends ConditionBase {
  type: 'within'
  arguments: { trigger: string; target: string; windowMs: number }
}

export interface SequenceCondition extends ConditionBase {
  type: 'sequence'
  arguments: {
    /** 顺序即语义：不得排序、不得去重 */
    conditions: readonly string[]
    windowMs: number
  }
}

export interface MissingAfterCondition extends ConditionBase {
  type: 'missing-after'
  arguments: { trigger: string; target: string; deadlineMs: number }
}

export type ConditionDefinition =
  | EdgeCondition
  | LevelCondition
  | ThresholdCondition
  | AndCondition
  | OrCondition
  | NotCondition
  | HeldForCondition
  | WithinCondition
  | SequenceCondition
  | MissingAfterCondition

export interface ProcessSignalRole {
  roleKey: string
  name: string
  signalType: SignalType
  required: boolean
  unit?: string
  description?: string
}

/** M2 · 阶段定义 */
export interface ProcessPhaseDefinition {
  phaseId: string
  name: string
  startConditionId: string
  endConditionId: string
  abortConditionId?: string
  completionPolicy: CompletionPolicy
  timeoutPolicy: TimeoutPolicy
  observability: ObservabilityKind
  maxDurationMs?: number
  requiredEvidenceRoles?: readonly string[]
  metricDefinitionIds: readonly string[]
}

/** M3 · 动作定义 */
export interface ActionDefinition {
  actionId: string
  name: string
  startConditionId: string
  endConditionId: string
  requiredPhaseIds: readonly string[]
  countable: boolean
  evidencePolicy: EvidencePolicy
  overlapPolicy: OverlapPolicy
}

/** M3 · 工艺周期定义（与动作区间、产量不是同一个对象） */
export interface ProcessCycleDefinition {
  cycleId: string
  name: string
  startConditionId: string
  completionConditionId: string
  requiredActionIds: readonly string[]
  optionalActionIds?: readonly string[]
  incompletePolicy: TimeoutPolicy
  countingPolicy: CountingPolicy
  quantityPerCycle?: number
  overlapPolicy: OverlapPolicy
  evidencePolicy: EvidencePolicy
}

/** M4 · 运行状态定义 */
export interface OperatingStateDefinition {
  stateKey: string
  name: string
  entryConditionId: string
  exitConditionId: string
  priority: number
  sourcePolicy: SourcePolicy
  unknownPolicy: StateUnknownPolicy
  /**
   * M4 只规定字段名 `evidenceRequirement`，未细化内部结构。
   * P007 采用最小可校验形态：必需证据角色列表（用于静态存在性校验）。
   */
  evidenceRequirement: { requiredRoles: readonly string[] }
}

/** M5 · P007 只定义指标引用与静态边界，不实现求值 */
export interface MetricReference {
  metricId: string
  name: string
  unit: MetricUnit
  formulaKey: string
}

export interface ProcessProfileVersion {
  profileVersionId: string
  templateId: string
  revision: number
  schemaVersion: number
  roles: readonly ProcessSignalRole[]
  conditions: readonly ConditionDefinition[]
  phases: readonly ProcessPhaseDefinition[]
  actions: readonly ActionDefinition[]
  cycles: readonly ProcessCycleDefinition[]
  operatingStates: readonly OperatingStateDefinition[]
  metricReferences?: readonly MetricReference[]
  /** 内容摘要由编译器生成并校验；Profile 自带值仅作交叉核对 */
  contentDigest: string
  createdAt: number
  createdBy: string
}

/* ------------------------------------------------------------------ */
/* 设备实例侧输入                                                       */
/* ------------------------------------------------------------------ */

export interface RoleBinding {
  bindingId: string
  equipmentId: string
  profileVersionId: string
  roleKey: string
  pointId: string
}

/** 逻辑信号点的能力描述（不是物理通道地址） */
export interface SignalCapability {
  pointId: string
  equipmentId: string
  signalType: SignalType
  unit?: string
  sampleMode?: SampleMode
  calibrated?: boolean
}

/** 设备与工艺版本的生效区间：`[effectiveFrom, effectiveTo)`，`null` 表示无终止 */
export interface EquipmentProcessAssignment {
  assignmentId: string
  equipmentId: string
  profileVersionId: string
  effectiveFrom: number
  effectiveTo: number | null
}

/* ------------------------------------------------------------------ */
/* 编译结果                                                            */
/* ------------------------------------------------------------------ */

export interface ResolvedRole {
  roleKey: string
  name: string
  signalType: SignalType
  unit?: string
  required: boolean
  pointId: string
  equipmentId: string
  sampleMode?: SampleMode
}

export interface CompiledCondition {
  conditionId: string
  type: ConditionType
  /** 该条件直接依赖的条件 ID（顺序对 `sequence` 有意义） */
  dependsOn: readonly string[]
  referencedRoles: readonly string[]
  /** 规范化后的参数（已通过结构校验） */
  arguments: Readonly<Record<string, unknown>>
  /** P008：UNKNOWN 处理策略必须进入执行计划（P006 M1 必需字段） */
  onUnknown: OnUnknownPolicy
  /** P008：M1 可选质量要求（未声明时为 null） */
  qualityRequirement: { minQuality: 'good' | 'uncertain' } | null
  /** P008：M1 可选时钟域（未声明时为 null） */
  clockDomain: string | null
}

export interface CompiledPhase {
  phaseId: string
  name: string
  startConditionId: string
  endConditionId: string
  abortConditionId: string | null
  completionPolicy: CompletionPolicy
  timeoutPolicy: TimeoutPolicy
  observability: ObservabilityKind
  maxDurationMs: number | null
  requiredEvidenceRoles: readonly string[]
  metricDefinitionIds: readonly string[]
}

export interface CompiledAction {
  actionId: string
  name: string
  startConditionId: string
  endConditionId: string
  requiredPhaseIds: readonly string[]
  countable: boolean
  evidencePolicy: EvidencePolicy
  overlapPolicy: OverlapPolicy
}

export interface CompiledCycle {
  cycleId: string
  name: string
  startConditionId: string
  completionConditionId: string
  requiredActionIds: readonly string[]
  optionalActionIds: readonly string[]
  incompletePolicy: TimeoutPolicy
  countingPolicy: CountingPolicy
  quantityPerCycle: number | null
  overlapPolicy: OverlapPolicy
  evidencePolicy: EvidencePolicy
}

export interface CompiledOperatingState {
  stateKey: string
  name: string
  entryConditionId: string
  exitConditionId: string
  priority: number
  sourcePolicy: SourcePolicy
  unknownPolicy: StateUnknownPolicy
  requiredRoles: readonly string[]
}

export interface CompiledProcessPlan {
  profileVersionId: string
  templateId: string
  /** F02：本次编译的目标设备身份（设备实例隔离的锚点） */
  equipmentId: string
  schemaVersion: number
  /** 已解析的设备身份与角色→逻辑点位绑定（不含物理通道地址） */
  resolvedRoles: readonly ResolvedRole[]
  compiledConditions: readonly CompiledCondition[]
  compiledPhases: readonly CompiledPhase[]
  compiledActions: readonly CompiledAction[]
  compiledCycles: readonly CompiledCycle[]
  compiledOperatingStates: readonly CompiledOperatingState[]
  /** 生效区间按 (equipmentId, effectiveFrom) 稳定排序 */
  effectiveTimeline: readonly EquipmentProcessAssignment[]
  /** 条件 DAG 的确定性拓扑序（同一层按 conditionId 排序） */
  evaluationOrder: readonly string[]
  /** SHA-256（规范化字节），由注入的摘要能力计算 */
  canonicalDigest: string
}

export type CompileResult =
  | { ok: true; plan: CompiledProcessPlan; warnings: readonly ValidationIssue[] }
  | { ok: false; issues: readonly ValidationIssue[] }

/* ------------------------------------------------------------------ */
/* 运行时结构校验                                                      */
/* ------------------------------------------------------------------ */

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0

const isPositiveInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value > 0

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

const oneOf = <T extends string>(values: readonly T[], value: unknown): value is T =>
  typeof value === 'string' && (values as readonly string[]).includes(value)

class IssueCollector {
  readonly issues: ValidationIssue[] = []

  error(code: IssueCode, path: string, message: string, entityId?: string, relatedIds?: string[]): void {
    this.issues.push({
      code,
      severity: 'error',
      path,
      message,
      ...(entityId === undefined ? {} : { entityId }),
      ...(relatedIds === undefined ? {} : { relatedIds }),
    })
  }

  warn(code: IssueCode, path: string, message: string, entityId?: string): void {
    this.issues.push({ code, severity: 'warning', path, message, ...(entityId === undefined ? {} : { entityId }) })
  }

  get failed(): boolean {
    return this.issues.some((i) => i.severity === 'error')
  }
}

/** 供编译器复用的最小工具（不导出实现细节） */
export const processValidationUtils = { isObject, isNonEmptyString, isPositiveInt, isFiniteNumber, oneOf }

/* ------------------------------ 条件校验 ------------------------------ */

const CONDITION_ARGUMENT_KEYS: Record<ConditionType, readonly string[]> = {
  edge: ['role', 'direction'],
  level: ['role', 'equals'],
  threshold: ['role', 'operator', 'value', 'upper'],
  and: ['conditions'],
  or: ['conditions'],
  not: ['condition'],
  'held-for': ['condition', 'durationMs'],
  within: ['trigger', 'target', 'windowMs'],
  sequence: ['conditions', 'windowMs'],
  'missing-after': ['trigger', 'target', 'deadlineMs'],
}

function validateCondition(raw: unknown, path: string, out: IssueCollector): ConditionDefinition | null {
  if (!isObject(raw)) {
    out.error(ISSUE_CODES.PROFILE_FIELD_INVALID, path, '条件必须是对象')
    return null
  }
  const id = isNonEmptyString(raw.conditionId) ? raw.conditionId : null
  if (id === null) out.error(ISSUE_CODES.PROFILE_FIELD_INVALID, `${path}.conditionId`, 'conditionId 缺失或非法')

  if (!oneOf(CONDITION_TYPES, raw.type)) {
    out.error(
      ISSUE_CODES.CONDITION_TYPE_UNSUPPORTED,
      `${path}.type`,
      `条件类型 ${String(raw.type)} 不属于冻结 M1 的十类`,
      id ?? undefined,
    )
    return null
  }
  const type = raw.type
  const onUnknownOk = oneOf(ON_UNKNOWN_POLICIES, raw.onUnknown)
  if (!onUnknownOk) {
    out.error(
      ISSUE_CODES.CONDITION_ARGUMENT_INVALID,
      `${path}.onUnknown`,
      `onUnknown 必须是 ${ON_UNKNOWN_POLICIES.join('/')}`,
      id ?? undefined,
    )
  }
  if (raw.schemaVersion !== PROCESS_SCHEMA_VERSION) {
    out.error(
      ISSUE_CODES.PROFILE_SCHEMA_UNSUPPORTED,
      `${path}.schemaVersion`,
      `条件 schemaVersion ${String(raw.schemaVersion)} 不受支持`,
      id ?? undefined,
    )
  }

  // P008：M1 可选字段的结构校验（不丢失、不放宽）
  if (raw.qualityRequirement !== undefined) {
    if (!isObject(raw.qualityRequirement)) {
      out.error(
        ISSUE_CODES.CONDITION_ARGUMENT_INVALID,
        `${path}.qualityRequirement`,
        'qualityRequirement 必须是对象（如 { minQuality: "good" }）',
        id ?? undefined,
      )
    } else {
      const minQuality = raw.qualityRequirement.minQuality
      if (minQuality !== undefined && !oneOf(['good', 'uncertain'] as const, minQuality)) {
        out.error(
          ISSUE_CODES.CONDITION_ARGUMENT_INVALID,
          `${path}.qualityRequirement.minQuality`,
          'minQuality 必须是 good 或 uncertain',
          id ?? undefined,
        )
      }
    }
  }
  if (raw.clockDomain !== undefined && !isNonEmptyString(raw.clockDomain)) {
    out.error(
      ISSUE_CODES.CONDITION_ARGUMENT_INVALID,
      `${path}.clockDomain`,
      'clockDomain 必须是非空字符串',
      id ?? undefined,
    )
  }

  const args = raw.arguments
  if (!isObject(args)) {
    out.error(ISSUE_CODES.CONDITION_ARGUMENT_INVALID, `${path}.arguments`, 'arguments 必须是对象', id ?? undefined)
    return null
  }

  const allowed = CONDITION_ARGUMENT_KEYS[type]
  for (const key of Object.keys(args)) {
    if (!allowed.includes(key)) {
      out.error(
        ISSUE_CODES.CONDITION_ARGUMENT_INVALID,
        `${path}.arguments.${key}`,
        `条件类型 ${type} 不接受参数 ${key}`,
        id ?? undefined,
      )
    }
  }

  const argErr = (key: string, message: string) =>
    out.error(ISSUE_CODES.CONDITION_ARGUMENT_INVALID, `${path}.arguments.${key}`, message, id ?? undefined)

  switch (type) {
    case 'edge': {
      if (!isNonEmptyString(args.role)) argErr('role', 'role 必须是非空字符串')
      if (!oneOf(['rising', 'falling'] as const, args.direction)) argErr('direction', 'direction 必须是 rising/falling')
      break
    }
    case 'level': {
      if (!isNonEmptyString(args.role)) argErr('role', 'role 必须是非空字符串')
      const equals = args.equals
      const ok = typeof equals === 'boolean' || typeof equals === 'string' || isFiniteNumber(equals)
      if (!ok) argErr('equals', 'equals 必须是 boolean/string/有限数值（禁止隐式类型转换）')
      break
    }
    case 'threshold': {
      if (!isNonEmptyString(args.role)) argErr('role', 'role 必须是非空字符串')
      if (!oneOf(['gt', 'gte', 'lt', 'lte', 'between'] as const, args.operator)) {
        argErr('operator', 'operator 必须是 gt/gte/lt/lte/between')
      }
      if (!isFiniteNumber(args.value)) argErr('value', 'value 必须是有限数值')
      if (args.operator === 'between') {
        if (!isFiniteNumber(args.upper)) argErr('upper', 'between 需要有限数值 upper')
        else if (isFiniteNumber(args.value) && args.upper < args.value) argErr('upper', 'upper 必须 ≥ value')
      } else if (args.upper !== undefined) {
        argErr('upper', 'upper 仅用于 between')
      }
      break
    }
    case 'and':
    case 'or': {
      const list = args.conditions
      if (!Array.isArray(list) || list.length < 2) argErr('conditions', '至少引用两个条件')
      else if (!list.every(isNonEmptyString)) argErr('conditions', 'conditions 只能包含条件 ID 字符串')
      else if (new Set(list).size !== list.length) argErr('conditions', 'conditions 不得重复引用同一条件')
      break
    }
    case 'not': {
      if (!isNonEmptyString(args.condition)) argErr('condition', 'condition 必须是非空字符串')
      break
    }
    case 'held-for': {
      if (!isNonEmptyString(args.condition)) argErr('condition', 'condition 必须是非空字符串')
      if (!isPositiveInt(args.durationMs)) argErr('durationMs', 'durationMs 必须是正整数毫秒')
      break
    }
    case 'within': {
      if (!isNonEmptyString(args.trigger)) argErr('trigger', 'trigger 必须是非空字符串')
      if (!isNonEmptyString(args.target)) argErr('target', 'target 必须是非空字符串')
      if (!isPositiveInt(args.windowMs)) argErr('windowMs', 'windowMs 必须是正整数毫秒')
      break
    }
    case 'sequence': {
      const list = args.conditions
      if (!Array.isArray(list) || list.length < 2) argErr('conditions', 'sequence 至少引用两个条件')
      else if (!list.every(isNonEmptyString)) argErr('conditions', 'conditions 只能包含条件 ID 字符串')
      else if (new Set(list).size !== list.length) argErr('conditions', 'sequence 不得重复引用同一条件')
      if (!isPositiveInt(args.windowMs)) argErr('windowMs', 'windowMs 必须是正整数毫秒')
      break
    }
    case 'missing-after': {
      if (!isNonEmptyString(args.trigger)) argErr('trigger', 'trigger 必须是非空字符串')
      if (!isNonEmptyString(args.target)) argErr('target', 'target 必须是非空字符串')
      if (!isPositiveInt(args.deadlineMs)) argErr('deadlineMs', 'deadlineMs 必须是正整数毫秒')
      break
    }
  }

  if (out.failed && id === null) return null
  return raw as unknown as ConditionDefinition
}

/** 条件的直接依赖（`and`/`or` 为集合，`sequence` 为有序列表） */
export function conditionDependencies(condition: ConditionDefinition): readonly string[] {
  switch (condition.type) {
    case 'and':
    case 'or':
      return condition.arguments.conditions
    case 'sequence':
      return condition.arguments.conditions
    case 'not':
    case 'held-for':
      return [condition.arguments.condition]
    case 'within':
    case 'missing-after':
      return [condition.arguments.trigger, condition.arguments.target]
    default:
      return []
  }
}

/** 条件直接引用的业务角色 */
export function conditionRoles(condition: ConditionDefinition): readonly string[] {
  switch (condition.type) {
    case 'edge':
    case 'level':
    case 'threshold':
      return [condition.arguments.role]
    default:
      return []
  }
}

/* ---------------------------- Profile 校验 ---------------------------- */

export interface ProfileValidationResult {
  profile: ProcessProfileVersion | null
  issues: readonly ValidationIssue[]
}

/**
 * 运行时结构校验：外部 JSON 进入编译器的唯一入口。
 * 只做结构与引用层面的校验，不求值、不推断业务含义。
 */
export function validateProcessProfile(raw: unknown): ProfileValidationResult {
  const out = new IssueCollector()

  if (!isObject(raw)) {
    out.error(ISSUE_CODES.PROFILE_FIELD_INVALID, '', 'Profile 必须是对象')
    return { profile: null, issues: out.issues }
  }

  if (raw.schemaVersion !== PROCESS_SCHEMA_VERSION) {
    out.error(
      ISSUE_CODES.PROFILE_SCHEMA_UNSUPPORTED,
      'schemaVersion',
      `仅支持 schemaVersion=${PROCESS_SCHEMA_VERSION}，收到 ${String(raw.schemaVersion)}`,
    )
    return { profile: null, issues: out.issues }
  }

  for (const field of ['profileVersionId', 'templateId'] as const) {
    if (!isNonEmptyString(raw[field])) {
      out.error(ISSUE_CODES.PROFILE_FIELD_INVALID, field, `${field} 必须是非空字符串`)
    }
  }
  if (!isPositiveInt(raw.revision)) out.error(ISSUE_CODES.PROFILE_FIELD_INVALID, 'revision', 'revision 必须是正整数')
  if (!isFiniteNumber(raw.createdAt)) out.error(ISSUE_CODES.PROFILE_FIELD_INVALID, 'createdAt', 'createdAt 必须是数值')
  if (!isNonEmptyString(raw.createdBy)) {
    out.error(ISSUE_CODES.PROFILE_FIELD_INVALID, 'createdBy', 'createdBy 必须是非空字符串')
  }
  if (typeof raw.contentDigest !== 'string') {
    out.error(ISSUE_CODES.PROFILE_FIELD_INVALID, 'contentDigest', 'contentDigest 必须是字符串')
  }

  for (const field of ['roles', 'conditions', 'phases', 'actions', 'cycles', 'operatingStates'] as const) {
    if (!Array.isArray(raw[field])) {
      out.error(ISSUE_CODES.PROFILE_FIELD_INVALID, field, `${field} 必须是数组`)
    }
  }
  if (out.failed) return { profile: null, issues: out.issues }

  const roles = raw.roles as unknown[]
  const conditionsRaw = raw.conditions as unknown[]
  const phases = raw.phases as unknown[]
  const actions = raw.actions as unknown[]
  const cycles = raw.cycles as unknown[]
  const states = raw.operatingStates as unknown[]
  /**
   * F07：`metricReferences` 是可选字段。
   *  - 缺失（undefined）→ 允许，按空集合处理；
   *  - 数组 → 逐项校验；
   *  - 显式给出其它类型（对象/字符串/数字/null）→ `PROFILE_FIELD_INVALID`，不得静默转为空数组。
   */
  let metricRefs: unknown[] = []
  if (raw.metricReferences !== undefined) {
    if (!Array.isArray(raw.metricReferences)) {
      out.error(
        ISSUE_CODES.PROFILE_FIELD_INVALID,
        'metricReferences',
        `metricReferences 必须是数组（可选字段缺失可省略），收到 ${raw.metricReferences === null ? 'null' : typeof raw.metricReferences}`,
      )
    } else {
      metricRefs = raw.metricReferences as unknown[]
    }
  }

  /* 角色 */
  const roleKeys = new Map<string, number>()
  roles.forEach((entry, index) => {
    const path = `roles[${index}]`
    if (!isObject(entry)) {
      out.error(ISSUE_CODES.PROFILE_FIELD_INVALID, path, '角色必须是对象')
      return
    }
    const key = entry.roleKey
    if (!isNonEmptyString(key)) {
      out.error(ISSUE_CODES.PROFILE_FIELD_INVALID, `${path}.roleKey`, 'roleKey 必须是非空字符串')
    } else if (roleKeys.has(key)) {
      out.error(ISSUE_CODES.PROFILE_DUPLICATE_ID, `${path}.roleKey`, `roleKey 重复：${key}`, key, [key])
      roleKeys.set(key, roleKeys.get(key)! + 1)
    } else {
      roleKeys.set(key, 1)
    }
    if (!isNonEmptyString(entry.name)) {
      out.error(ISSUE_CODES.PROFILE_FIELD_INVALID, `${path}.name`, 'name 必须是非空字符串')
    }
    if (!oneOf(SIGNAL_TYPES, entry.signalType)) {
      out.error(ISSUE_CODES.PROFILE_FIELD_INVALID, `${path}.signalType`, `signalType 必须是 ${SIGNAL_TYPES.join('/')}`)
    }
    if (typeof entry.required !== 'boolean') {
      out.error(ISSUE_CODES.PROFILE_FIELD_INVALID, `${path}.required`, 'required 必须是 boolean')
    }
    if (entry.unit !== undefined && !isNonEmptyString(entry.unit)) {
      out.error(ISSUE_CODES.PROFILE_FIELD_INVALID, `${path}.unit`, 'unit 必须是非空字符串')
    }
    if (entry.signalType === 'number' && entry.unit === undefined) {
      out.warn(ISSUE_CODES.PROFILE_FIELD_INVALID, `${path}.unit`, `数值角色 ${String(key)} 未声明单位`)
    }
  })

  /* 条件 */
  const collected: ConditionDefinition[] = []
  const conditionIds = new Map<string, number>()
  conditionsRaw.forEach((entry, index) => {
    const path = `conditions[${index}]`
    const parsed = validateCondition(entry, path, out)
    if (!parsed) return
    const id = parsed.conditionId
    if (conditionIds.has(id)) {
      out.error(ISSUE_CODES.PROFILE_DUPLICATE_ID, `${path}.conditionId`, `conditionId 重复：${id}`, id, [id])
      return
    }
    conditionIds.set(id, index)
    collected.push(parsed)
  })

  /* ID 唯一性：阶段/动作/周期/状态 */
  const idsOf = (list: readonly unknown[], field: string, label: string, pathBase: string) => {
    const seen = new Map<string, number>()
    list.forEach((entry, index) => {
      const path = `${pathBase}[${index}].${field}`
      if (!isObject(entry)) {
        out.error(ISSUE_CODES.PROFILE_FIELD_INVALID, `${pathBase}[${index}]`, `${label} 必须是对象`)
        return
      }
      const id = entry[field]
      if (!isNonEmptyString(id)) {
        out.error(ISSUE_CODES.PROFILE_FIELD_INVALID, path, `${field} 必须是非空字符串`)
        return
      }
      if (seen.has(id)) {
        out.error(ISSUE_CODES.PROFILE_DUPLICATE_ID, path, `${field} 重复：${id}`, id, [id])
      } else {
        seen.set(id, index)
      }
    })
    return seen
  }

  idsOf(phases, 'phaseId', '阶段', 'phases')
  idsOf(actions, 'actionId', '动作', 'actions')
  idsOf(cycles, 'cycleId', '周期', 'cycles')
  idsOf(states, 'stateKey', '运行状态', 'operatingStates')

  // F01：M2–M4 必需字段与数组元素类型的完整校验（不仅检查 ID）
  phases.forEach((entry, index) => validatePhaseFields(entry, `phases[${index}]`, out))
  actions.forEach((entry, index) => validateActionFields(entry, `actions[${index}]`, out))
  cycles.forEach((entry, index) => validateCycleFields(entry, `cycles[${index}]`, out))
  states.forEach((entry, index) => validateOperatingStateFields(entry, `operatingStates[${index}]`, out))
  metricRefs.forEach((entry, index) => validateMetricReferenceFields(entry, `metricReferences[${index}]`, out))

  if (out.failed) return { profile: null, issues: out.issues }

  return { profile: raw as unknown as ProcessProfileVersion, issues: out.issues }
}

/* ------------------------------------------------------------------ */
/* F01 · 字段级校验                                                    */
/* ------------------------------------------------------------------ */

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string' && item.trim().length > 0)

function validatePhaseFields(raw: unknown, path: string, out: IssueCollector): void {
  if (!isObject(raw)) return // 对象性已在 idsOf 中报错
  const field = (name: string, ok: boolean, message: string) => {
    if (!ok) out.error(ISSUE_CODES.PROFILE_FIELD_INVALID, `${path}.${name}`, message)
  }
  field('name', isNonEmptyString(raw.name), 'name 必须是非空字符串')
  field('startConditionId', isNonEmptyString(raw.startConditionId), 'startConditionId 必须是非空字符串')
  field('endConditionId', isNonEmptyString(raw.endConditionId), 'endConditionId 必须是非空字符串')
  if (raw.abortConditionId !== undefined) {
    field('abortConditionId', isNonEmptyString(raw.abortConditionId), 'abortConditionId 必须是非空字符串')
  }
  field('completionPolicy', oneOf(COMPLETION_POLICIES, raw.completionPolicy), `completionPolicy 必须是 ${COMPLETION_POLICIES.join('/')}`)
  field('timeoutPolicy', oneOf(TIMEOUT_POLICIES, raw.timeoutPolicy), `timeoutPolicy 必须是 ${TIMEOUT_POLICIES.join('/')}`)
  field('observability', oneOf(OBSERVABILITY_KINDS, raw.observability), `observability 必须是 ${OBSERVABILITY_KINDS.join('/')}`)
  if (raw.maxDurationMs !== undefined) {
    field('maxDurationMs', isPositiveInt(raw.maxDurationMs), 'maxDurationMs 必须是正整数毫秒')
  }
  if (raw.requiredEvidenceRoles !== undefined) {
    field('requiredEvidenceRoles', isStringArray(raw.requiredEvidenceRoles), 'requiredEvidenceRoles 必须是非空字符串数组')
  }
  field('metricDefinitionIds', isStringArray(raw.metricDefinitionIds), 'metricDefinitionIds 必须是非空字符串数组（可为空数组）')
  if (Array.isArray(raw.metricDefinitionIds) && !raw.metricDefinitionIds.every((m) => typeof m === 'string')) {
    out.error(ISSUE_CODES.PROFILE_FIELD_INVALID, `${path}.metricDefinitionIds`, 'metricDefinitionIds 元素必须是字符串')
  }
}

function validateActionFields(raw: unknown, path: string, out: IssueCollector): void {
  if (!isObject(raw)) return
  const field = (name: string, ok: boolean, message: string) => {
    if (!ok) out.error(ISSUE_CODES.PROFILE_FIELD_INVALID, `${path}.${name}`, message)
  }
  field('name', isNonEmptyString(raw.name), 'name 必须是非空字符串')
  field('startConditionId', isNonEmptyString(raw.startConditionId), 'startConditionId 必须是非空字符串')
  field('endConditionId', isNonEmptyString(raw.endConditionId), 'endConditionId 必须是非空字符串')
  field('requiredPhaseIds', isStringArray(raw.requiredPhaseIds), 'requiredPhaseIds 必须是非空字符串数组')
  field('countable', typeof raw.countable === 'boolean', 'countable 必须是 boolean')
  field('evidencePolicy', oneOf(EVIDENCE_POLICIES, raw.evidencePolicy), `evidencePolicy 必须是 ${EVIDENCE_POLICIES.join('/')}`)
  field('overlapPolicy', oneOf(OVERLAP_POLICIES, raw.overlapPolicy), `overlapPolicy 必须是 ${OVERLAP_POLICIES.join('/')}`)
}

function validateCycleFields(raw: unknown, path: string, out: IssueCollector): void {
  if (!isObject(raw)) return
  const field = (name: string, ok: boolean, message: string) => {
    if (!ok) out.error(ISSUE_CODES.PROFILE_FIELD_INVALID, `${path}.${name}`, message)
  }
  field('name', isNonEmptyString(raw.name), 'name 必须是非空字符串')
  field('startConditionId', isNonEmptyString(raw.startConditionId), 'startConditionId 必须是非空字符串')
  field('completionConditionId', isNonEmptyString(raw.completionConditionId), 'completionConditionId 必须是非空字符串')
  field('requiredActionIds', isStringArray(raw.requiredActionIds), 'requiredActionIds 必须是非空字符串数组')
  if (raw.optionalActionIds !== undefined) {
    field('optionalActionIds', isStringArray(raw.optionalActionIds), 'optionalActionIds 必须是非空字符串数组')
  }
  field('incompletePolicy', oneOf(TIMEOUT_POLICIES, raw.incompletePolicy), `incompletePolicy 必须是 ${TIMEOUT_POLICIES.join('/')}`)
  field('countingPolicy', oneOf(COUNTING_POLICIES, raw.countingPolicy), `countingPolicy 必须是 ${COUNTING_POLICIES.join('/')}`)
  if (raw.quantityPerCycle !== undefined) {
    field('quantityPerCycle', isFiniteNumber(raw.quantityPerCycle) && raw.quantityPerCycle >= 0, 'quantityPerCycle 必须是非负有限数值')
  }
  field('overlapPolicy', oneOf(OVERLAP_POLICIES, raw.overlapPolicy), `overlapPolicy 必须是 ${OVERLAP_POLICIES.join('/')}`)
  field('evidencePolicy', oneOf(EVIDENCE_POLICIES, raw.evidencePolicy), `evidencePolicy 必须是 ${EVIDENCE_POLICIES.join('/')}`)
}

function validateOperatingStateFields(raw: unknown, path: string, out: IssueCollector): void {
  if (!isObject(raw)) return
  const field = (name: string, ok: boolean, message: string) => {
    if (!ok) out.error(ISSUE_CODES.PROFILE_FIELD_INVALID, `${path}.${name}`, message)
  }
  field('name', isNonEmptyString(raw.name), 'name 必须是非空字符串')
  field('entryConditionId', isNonEmptyString(raw.entryConditionId), 'entryConditionId 必须是非空字符串')
  field('exitConditionId', isNonEmptyString(raw.exitConditionId), 'exitConditionId 必须是非空字符串')
  field('priority', isFiniteNumber(raw.priority), 'priority 必须是有限数值')
  field('sourcePolicy', oneOf(SOURCE_POLICIES, raw.sourcePolicy), `sourcePolicy 必须是 ${SOURCE_POLICIES.join('/')}`)
  field('unknownPolicy', oneOf(STATE_UNKNOWN_POLICIES, raw.unknownPolicy), `unknownPolicy 必须是 ${STATE_UNKNOWN_POLICIES.join('/')}`)
  field('evidenceRequirement', isObject(raw.evidenceRequirement), 'evidenceRequirement 必须是对象')
  if (isObject(raw.evidenceRequirement)) {
    const requirement = raw.evidenceRequirement
    field(
      'evidenceRequirement.requiredRoles',
      isStringArray(requirement.requiredRoles),
      'evidenceRequirement.requiredRoles 必须是非空字符串数组',
    )
  }
}

function validateMetricReferenceFields(raw: unknown, path: string, out: IssueCollector): void {
  if (!isObject(raw)) {
    out.error(ISSUE_CODES.PROFILE_FIELD_INVALID, path, '指标引用必须是对象')
    return
  }
  const field = (name: string, ok: boolean, message: string) => {
    if (!ok) out.error(ISSUE_CODES.PROFILE_FIELD_INVALID, `${path}.${name}`, message)
  }
  field('metricId', isNonEmptyString(raw.metricId), 'metricId 必须是非空字符串')
  field('name', isNonEmptyString(raw.name), 'name 必须是非空字符串')
  field('unit', oneOf(METRIC_UNITS, raw.unit), `unit 必须是 ${METRIC_UNITS.join('/')}`)
  field('formulaKey', isNonEmptyString(raw.formulaKey), 'formulaKey 必须是非空字符串')
}

/* ------------------------------------------------------------------ */
/* F01 · 外部输入结构校验（roleBindings / signalCapabilities / 时间线）  */
/* ------------------------------------------------------------------ */

export interface StructureValidationResult<T> {
  items: readonly T[] | null
  issues: readonly ValidationIssue[]
}

function validateArray<T>(
  raw: unknown,
  label: string,
  perItem: (entry: unknown, path: string, out: IssueCollector) => boolean,
): StructureValidationResult<T> {
  const out = new IssueCollector()
  if (!Array.isArray(raw)) {
    out.error(ISSUE_CODES.PROFILE_FIELD_INVALID, label, `${label} 必须是数组`)
    return { items: null, issues: out.issues }
  }
  const items: T[] = []
  raw.forEach((entry, index) => {
    const path = `${label}[${index}]`
    if (!isObject(entry)) {
      out.error(ISSUE_CODES.PROFILE_FIELD_INVALID, path, `${label} 元素必须是对象`)
      return
    }
    if (perItem(entry, path, out)) items.push(entry as T)
  })
  return out.failed ? { items: null, issues: out.issues } : { items, issues: out.issues }
}

const nonEmptyStringField = (entry: Record<string, unknown>, name: string, path: string, out: IssueCollector): void => {
  if (!isNonEmptyString(entry[name])) {
    out.error(ISSUE_CODES.PROFILE_FIELD_INVALID, `${path}.${name}`, `${name} 必须是非空字符串`)
  }
}

export function validateRoleBindingsInput(raw: unknown): StructureValidationResult<RoleBinding> {
  return validateArray<RoleBinding>(raw, 'roleBindings', (entry, path, out) => {
    const record = entry as Record<string, unknown>
    for (const field of ['bindingId', 'equipmentId', 'profileVersionId', 'roleKey', 'pointId'] as const) {
      nonEmptyStringField(record, field, path, out)
    }
    return true
  })
}

export function validateSignalCapabilitiesInput(raw: unknown): StructureValidationResult<SignalCapability> {
  return validateArray<SignalCapability>(raw, 'signalCapabilities', (entry, path, out) => {
    const record = entry as Record<string, unknown>
    nonEmptyStringField(record, 'pointId', path, out)
    nonEmptyStringField(record, 'equipmentId', path, out)
    if (!oneOf(SIGNAL_TYPES, record.signalType)) {
      out.error(ISSUE_CODES.PROFILE_FIELD_INVALID, `${path}.signalType`, `signalType 必须是 ${SIGNAL_TYPES.join('/')}`)
    }
    if (record.unit !== undefined && !isNonEmptyString(record.unit)) {
      out.error(ISSUE_CODES.PROFILE_FIELD_INVALID, `${path}.unit`, 'unit 必须是非空字符串')
    }
    if (record.sampleMode !== undefined && !oneOf(SAMPLE_MODES, record.sampleMode)) {
      out.error(ISSUE_CODES.PROFILE_FIELD_INVALID, `${path}.sampleMode`, `sampleMode 必须是 ${SAMPLE_MODES.join('/')}`)
    }
    if (record.calibrated !== undefined && typeof record.calibrated !== 'boolean') {
      out.error(ISSUE_CODES.PROFILE_FIELD_INVALID, `${path}.calibrated`, 'calibrated 必须是 boolean')
    }
    return true
  })
}

export function validateEffectiveTimelineInput(raw: unknown): StructureValidationResult<EquipmentProcessAssignment> {
  return validateArray<EquipmentProcessAssignment>(raw, 'effectiveTimeline', (entry, path, out) => {
    const record = entry as Record<string, unknown>
    for (const field of ['assignmentId', 'equipmentId', 'profileVersionId'] as const) {
      nonEmptyStringField(record, field, path, out)
    }
    if (!isFiniteNumber(record.effectiveFrom)) {
      out.error(ISSUE_CODES.PROFILE_FIELD_INVALID, `${path}.effectiveFrom`, 'effectiveFrom 必须是有限数值')
    }
    if (record.effectiveTo !== null && record.effectiveTo !== undefined && !isFiniteNumber(record.effectiveTo)) {
      out.error(ISSUE_CODES.PROFILE_FIELD_INVALID, `${path}.effectiveTo`, 'effectiveTo 必须是有限数值或 null')
    }
    return true
  })
}
