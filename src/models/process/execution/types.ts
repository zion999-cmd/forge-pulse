/**
 * P008 · 执行核心类型（纯 TS、设备无关、确定性）
 *
 * 边界（P008 §2）：
 *  - 不修改旧 `derive.ts` / `RuleConfig` / API / DB / 正式 Replay；
 *  - 无 `Date.now()`、无随机数、无模块级可变单例、无定时器、无脚本执行；
 *  - 全部状态显式、可序列化，供一次性重算与分批推进共用。
 */

import type {
  CompiledProcessPlan,
  EquipmentProcessAssignment,
  OnUnknownPolicy,
} from '../schema'

/** 语义版本：结果 provenance 必须携带，避免跨版本结果被默认可比 */
export const PROCESS_ENGINE_VERSION = 'process-engine-v1' as const
export const PROCESS_ORDERING_VERSION = 'event-time-observedAt-sequence-dedupeKey-v1' as const

/* ------------------------------------------------------------------ */
/* 三值                                                               */
/* ------------------------------------------------------------------ */

export type Truth = 'TRUE' | 'FALSE' | 'UNKNOWN'

/* ------------------------------------------------------------------ */
/* 输入证据（只读规范化；适配自现有事件，不改变其语义）                 */
/* ------------------------------------------------------------------ */

export interface EvidenceGap {
  fromAt: number
  toAt: number | null
  reason: 'comm-loss' | 'ingest-failure' | 'db-unavailable' | 'unknown'
}

export interface ProcessEvidence {
  /** 原始事实 ID（必须保留，用于证据链） */
  eventId: string
  equipmentId: string
  pointId: string | null
  /** 观测时刻（事件时间），不是物理动作精确时刻 */
  observedAt: number
  /** 服务端接收时刻 */
  receivedAt: number
  /** 布尔信号电平（DI 语义不变） */
  level: 0 | 1 | null
  /** 数值/枚举观测（类型化 fixture 进入；DI 事件不会填此字段） */
  numberValue?: number | null
  enumValue?: string | null
  origin: 'transition' | 'snapshot'
  quality: 'good' | 'uncertain' | 'bad'
  sequence?: number | null
  dedupeKey?: string | null
  /** 通信/缺口事实（pointId 为 null） */
  gap?: EvidenceGap | null
}

/* ------------------------------------------------------------------ */
/* 执行策略（显式版本化输入；不预填现场阈值）                           */
/* ------------------------------------------------------------------ */

export interface PointInterpretationPolicy {
  /** 去抖窗口（0 表示不要求去抖） */
  debounceMs: number
  /** 有效电平（1 或 0） */
  activeLevel: 0 | 1
  /** 采样能力：轮询无法在两个采样点之间作断言 */
  sampleMode: 'polling' | 'edge-interrupt' | 'manual'
}

export interface ExecutionPolicy {
  policyVersion: string
  engineVersion?: string
  orderingVersion?: string
  /** 事件时间允许乱序预算；超出后不得静默改写已终结窗口 */
  allowedLatenessMs: number
  /** 逻辑状态陈旧阈值（超过即 UNKNOWN） */
  staleAfterMs: number
  /** 有效边沿时间策略 */
  timestampPolicy: 'raw-observed' | 'confirmation-time'
  timeQuality: {
    clockDomain: string
    calibrated: boolean
    maxErrorMs: number | null
  }
  /** 每个逻辑点位的解释策略（缺失 → 校验错误，不猜默认值） */
  points: Readonly<Record<string, PointInterpretationPolicy>>
}

/* ------------------------------------------------------------------ */
/* 诊断与校验                                                          */
/* ------------------------------------------------------------------ */

export type DiagnosticCode =
  | 'SNAPSHOT_BASELINE_ESTABLISHED'
  | 'SNAPSHOT_DOES_NOT_ACTIVATE'
  | 'DEBOUNCE_SUPPRESSED'
  | 'DEBOUNCE_PENDING'
  | 'DEBOUNCE_CONFIRMED'
  | 'OBSERVABILITY_INSUFFICIENT'
  | 'MANUAL_SAMPLING_NO_TRANSITION_PROOF'
  | 'SIGNAL_STALE'
  | 'SIGNAL_QUALITY_BAD'
  | 'SIGNAL_QUALITY_BELOW_REQUIREMENT'
  | 'CLOCK_DOMAIN_MISMATCH'
  | 'GAP_INTERSECTS_INTERVAL'
  | 'GAP_OPEN'
  | 'CONDITION_UNKNOWN_BLOCKED'
  | 'CONDITION_UNKNOWN_DIAGNOSED'
  | 'WINDOW_OPEN'
  | 'WINDOW_COMPLETED'
  | 'WINDOW_LATE_BEYOND_FINALIZATION'
  | 'LATE_BEYOND_FINALIZATION'
  | 'DUPLICATE_SUPPRESSED'
  | 'OUT_OF_ORDER_ACCEPTED'
  | 'INSTANCE_OVERLAP_REJECTED'
  | 'TIMEOUT_DOES_NOT_PROVE_END'
  | 'MISSING_ACTION_BLOCKS_CYCLE'
  | 'OPERATING_STATE_CONFLICT'
  | 'OPERATING_STATE_CANDIDATE_ONLY'
  | 'EQUIPMENT_MISMATCH'
  | 'NON_ALTERNATING_EDGE_SUPPRESSED'
  | 'SIGNAL_NO_VALUE'
  | 'SIGNAL_UNCALIBRATED'
  | 'WINDOW_EXPIRED_NO_TARGET'
  | 'TARGET_PRESENT'

export interface Diagnostic {
  code: DiagnosticCode
  at: number
  message: string
  entityId?: string
  evidenceEventIds?: readonly string[]
}

export type PolicyIssueCode =
  | 'POLICY_FIELD_INVALID'
  | 'POLICY_POINT_MISSING'
  | 'POLICY_POINT_INVALID'
  | 'POLICY_TIME_QUALITY_UNSUPPORTED'
  | 'PLAN_EQUIPMENT_MISMATCH'
  | 'PLAN_PROFILE_MISMATCH'

export interface PolicyIssue {
  code: PolicyIssueCode
  path: string
  message: string
}

/* ------------------------------------------------------------------ */
/* 逻辑信号确认                                                        */
/* ------------------------------------------------------------------ */

export type ObservationKind = 'boolean' | 'number' | 'enum'

export interface LogicalEvent {
  /** 逻辑事件 ID（稳定：设备|点位|时刻|方向/值|序号） */
  logicalEventId: string
  pointId: string
  equipmentId: string
  /** 观测类型：布尔（DI）为 transition；数值/枚举为 measurement（不产生方向语义） */
  observationKind: ObservationKind
  /** F08：事实来源（snapshot 只建立基线，绝不产生边沿激活） */
  origin: 'transition' | 'snapshot'
  /**
   * F07：由 `timestampPolicy` 决定的**执行时间**。
   * raw-observed → rawObservedAt；confirmation-time → confirmedAt。
   * 条件解释器与状态机必须使用该时间，不得无条件使用 rawObservedAt。
   */
  effectiveAt: number
  /** 原始观测时刻（原样保留，不回写） */
  rawObservedAt: number
  /** 实际确认观测时刻（与 timestampPolicy 无关；策略只影响 effectiveAt） */
  confirmedAt: number
  /** 布尔电平；数值/枚举测量为 null（不改 DI 语义） */
  level: 0 | 1 | null
  direction: 'rising' | 'falling' | null
  /** 数值观测（类型化 fixture / 适配层），布尔与枚举为 null */
  numberValue: number | null
  /** 枚举观测，布尔与数值为 null */
  enumValue: string | null
  /** 是否已通过去抖确认（未确认只能作为 provisional 证据） */
  confirmed: boolean
  timestampPolicy: 'raw-observed' | 'confirmation-time'
  timeQuality: { calibrated: boolean; maxErrorMs: number | null }
  quality: 'good' | 'uncertain' | 'bad'
  evidenceEventIds: readonly string[]
}

export interface PendingTransition {
  pointId: string
  level: 0 | 1
  rawObservedAt: number
  evidenceEventId: string
  requiredStableMs: number
}

export interface ObservedValue {
  /** F08：该可信值对应的原始事实 ID（可追溯；不得用合成字符串代替） */
  evidenceEventIds: readonly string[]
  /** 布尔电平（DI）；数值/枚举观测为 null */
  value: 0 | 1 | null
  /** 数值观测值（非数值点位为 null） */
  numberValue: number | null
  /** 枚举观测值（非枚举点位为 null） */
  enumValue: string | null
  kind: ObservationKind
  at: number | null
  quality: 'good' | 'uncertain' | 'bad'
}

export interface SignalConfirmationState {
  /** 每个点位的最后可靠观测：布尔电平 / 数值 / 枚举，跨批次持久 */
  levels: Record<string, ObservedValue>
  pending: Record<string, PendingTransition>
  /** 已处理的 dedupeKey（去重，不产生第二次事实） */
  seenDedupeKeys: readonly string[]
  /** 已见缺口（半开区间） */
  gaps: readonly EvidenceGap[]
  lastObservedAt: number | null
  diagnostics: readonly Diagnostic[]
}

export interface ConfirmResult {
  logicalEvents: readonly LogicalEvent[]
  diagnostics: readonly Diagnostic[]
  uncertaintyRanges: readonly { pointId: string; fromAt: number; toAt: number | null; reason: string }[]
  nextState: SignalConfirmationState
}

/* ------------------------------------------------------------------ */
/* 条件求值                                                           */
/* ------------------------------------------------------------------ */

export interface ConditionEvaluation {
  conditionId: string
  truth: Truth
  /** 本次求值是否产生"激活"（可触发状态迁移） */
  activated: boolean
  evaluatedAt: number
  reasonCodes: readonly string[]
  evidenceEventIds: readonly string[]
  onUnknown: OnUnknownPolicy
  /** onUnknown=block 且 UNKNOWN 时为 true（禁止下游迁移） */
  blocked: boolean
  provisional: boolean
}

export interface ConditionActivationRecord {
  at: number
  evidenceEventIds: readonly string[]
}

export interface ConditionWindowRecord {
  kind: 'within' | 'missing-after'
  triggerAt: number
  deadlineAt: number
  triggerEvidenceId: string
  /** 窗口是否已判定（TRUE/FALSE/UNKNOWN 之一已产生） */
  consumed: boolean
}

export interface ConditionWindowState {
  /** 上一次求值真值（用于 activation 判定） */
  lastTruth: Truth
  /** 该条件的历史激活（窗口算子消费它；保留有界数量） */
  activations: readonly ConditionActivationRecord[]
  /** 已被窗口消费的激活数量 */
  consumedActivations: number
  /** held-for：连续为真的起点 */
  heldSince: number | null
  /** within / missing-after：等待中的触发窗口 */
  windows: readonly ConditionWindowRecord[]
  /** sequence：已匹配的位置与时间 */
  sequenceProgress: { matched: number; firstAt: number | null; lastAt: number | null }
}

export interface ConditionEvaluationInputsState {
  /** 逻辑信号确认后的可信基线（snapshot 建立、跨批持久） */
  signals: SignalConfirmationState
}

export interface ConditionEvaluationState {
  /** 每个条件的上一真值与窗口上下文 */
  conditions: Record<string, ConditionWindowState>
  lastEvaluatedAt: number | null
  diagnostics: readonly Diagnostic[]
}

export interface ConditionActivation {
  conditionId: string
  at: number
  evidenceEventIds: readonly string[]
}

export interface EvaluateConditionsResult {
  evaluations: readonly ConditionEvaluation[]
  /** 本次推进中发生过的激活（按时间与 conditionId 稳定排序），供状态机使用 */
  activationTimeline: readonly ConditionActivation[]
  activations: readonly string[]
  nextState: ConditionEvaluationState
  diagnostics: readonly Diagnostic[]
}

/* ------------------------------------------------------------------ */
/* 工艺实例（P008 独立对象，不并入旧 CycleRecord）                      */
/* ------------------------------------------------------------------ */

export type LifecycleStatus = 'active' | 'complete' | 'aborted' | 'incomplete' | 'unknown'
export type EvaluationStatus = 'ok' | 'anomaly' | 'undetermined'

export interface IntervalBase {
  instanceId: string
  equipmentId: string
  startAt: number
  endAt: number | null
  /** 任何 endAt=null 时 completedDurationMs 必须为 null */
  completedDurationMs: number | null
  elapsedAtEvaluationMs: number
  lifecycleStatus: LifecycleStatus
  evaluationStatus: EvaluationStatus
  inferred: boolean
  profileVersionId: string
  engineVersion: string
  evidenceEventIds: readonly string[]
  /** 交叉缺口（未闭合或质量不足） */
  gapIntersected: boolean
}

export interface PhaseInterval extends IntervalBase {
  phaseId: string
}

export interface ActionInterval extends IntervalBase {
  actionId: string
}

export interface CycleInstance extends IntervalBase {
  cycleId: string
  /** 仅在 countingPolicy 允许时产生；不代表已确认产量 */
  countCandidate: number | null
}

export interface AnomalyRecord {
  anomalyId: string
  equipmentId: string
  code: string
  severity: 'warning' | 'error'
  occurredAt: number
  ruleVersionId: string
  relatedInstanceIds: readonly string[]
  evidenceEventIds: readonly string[]
  provisional: boolean
}

export interface OperatingStateInterval {
  intervalId: string
  equipmentId: string
  stateKey: string
  startAt: number
  endAt: number | null
  lifecycleStatus: LifecycleStatus
  evaluationStatus: EvaluationStatus
  candidateOnly: true
  evidenceEventIds: readonly string[]
}

/* ------------------------------------------------------------------ */
/* 运行状态（显式、可序列化）                                           */
/* ------------------------------------------------------------------ */

export interface ProcessRuntimeState {
  engineVersion: string
  policyVersion: string
  orderingVersion: string
  equipmentId: string
  profileVersionId: string
  canonicalDigest: string
  signals: SignalConfirmationState
  conditions: ConditionEvaluationState
  phases: { active: Record<string, PhaseInterval>; closed: readonly PhaseInterval[] }
  actions: { active: Record<string, ActionInterval>; closed: readonly ActionInterval[] }
  cycles: { active: Record<string, CycleInstance>; closed: readonly CycleInstance[] }
  operatingStates: { active: Record<string, OperatingStateInterval>; closed: readonly OperatingStateInterval[] }
  anomalies: readonly AnomalyRecord[]
  /** 已终结窗口的时间水位（窗口终结不可回退） */
  finalizedThrough: number | null
  lastEvaluatedAt: number | null
  /** 最近一次条件求值结果（含证据 ID，供可追溯性与测试使用） */
  lastEvaluations: readonly ConditionEvaluation[]
  /** 最近一批逻辑事件（保留 rawObservedAt / confirmedAt / effectiveAt 三个时间字段） */
  lastLogicalEvents: readonly LogicalEvent[]
  diagnostics: readonly Diagnostic[]
}

export interface DeriveResult {
  phases: readonly PhaseInterval[]
  actions: readonly ActionInterval[]
  cycles: readonly CycleInstance[]
  operatingStates: readonly OperatingStateInterval[]
  anomalies: readonly AnomalyRecord[]
  conditionEvidence: readonly ConditionEvaluation[]
  derivationId: string
  nextState: ProcessRuntimeState
  diagnostics: readonly Diagnostic[]
}

export interface AdvanceInput {
  plan: CompiledProcessPlan
  policy: ExecutionPolicy
  state: ProcessRuntimeState
  evidenceBatch: readonly ProcessEvidence[]
  /**
   * 事件时间完备边界（执行方显式声明，不由墙上时钟推断）。
   * `null` = 没有可信完备边界：时间窗口一律不得终结，结果只能是 PROVISIONAL。
   */
  watermark: number | null
  evaluationAt: number
  /** 该设备的历史时间线（用于版本归属；仅入参提供，不读库） */
  effectiveTimeline?: readonly EquipmentProcessAssignment[]
}

export interface AdvanceResult {
  state: ProcessRuntimeState
  emitted: {
    phases: readonly PhaseInterval[]
    actions: readonly ActionInterval[]
    cycles: readonly CycleInstance[]
    operatingStates: readonly OperatingStateInterval[]
    anomalies: readonly AnomalyRecord[]
  }
  diagnostics: readonly Diagnostic[]
  provenance: {
    engineVersion: string
    policyVersion: string
    orderingVersion: string
    equipmentId: string
    profileVersionId: string
    canonicalDigest: string
    watermark: number | null
    evaluationAt: number
    evidenceCount: number
  }
}
