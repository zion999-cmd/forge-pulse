/**
 * P010 · W4 OEE readiness、指标计算、输入快照与可复算性
 *
 * 强制约束（P010 §7、§11；已批准决策 1–4）：
 *  - 公式**版本化**（`OEE_FORMULA`），A/P/Q/OEE 只在本模块计算；HTTP/Dashboard/后续 Capability 必须复用本模块；
 *  - 四态 readiness：`READY` / `ESTIMATED` / `INSUFFICIENT_DATA` / `INVALID`；
 *    任何不可正式计算的指标 `value=null`，并给出 `reasonCodes` + `missingInputs`；
 *  - 复用 W2（`deriveOperatingState` / `resolveDowntime` / `plannedProduction`）与
 *    W3（上下文 / 标准节拍 / 产量 / 质量）的既有实现，**不写第二套算法**；
 *  - 复用 W1 `factContentDigest` / `metricInputSetDigest` 形成输入快照，
 *    `inputDigest` 只对应**实际采纳**的事实集合（DRAFT/窗口外/被取代的事实进 `excluded`）；
 *  - 禁止补数：不用周期数补正式产量、不用默认节拍/默认良率/默认停机原因补事实；
 *  - 禁止 clamp：分母为零、非有限值、越界一律显式判定，不用 min/max 掩盖。
 *
 * Run Time 定义（本版本冻结，`oee-formula@1`）：
 *   Run Time = 计划生产区间内，运行状态为 **RUNNING** 且 `completeness='complete'`、`evaluation='ok'`
 *   的区间长度之和。因此：
 *   - `UNKNOWN` / 缺口 / 陈旧 / 未裁决冲突 / 仅有 DRAFT → **不计入 Run Time，且使区间"不可验证"**；
 *   - 已确认的**计划停机**在 `plannedProduction()` 已从分母扣除，不重复进入分子；
 *   - **未确认停机（候选）**不扣减 Run Time（候选不是事实），其占用时间因状态非 RUNNING 自然不计入；
 *   - 已确认停机与 RUNNING 区间相交 → 视为可信度冲突（`DOWNTIME_STATE_CONFLICT`），不得自行择一；
 *   - 不可验证区间 > 0 时：默认 `INSUFFICIENT_DATA`；**只有存在显式已批准的估算策略**才可 `ESTIMATED`。
 */

import { canonicalStringify } from '../process/canonical'
import {
  factContentDigest,
  metricInputSetDigest,
  validateFactEnvelope,
  type BusinessFactEnvelope,
  type ConflictPolicy,
  type DigestProvider,
  type FactSource,
} from './facts'
import { deriveOperatingState, type OperatingStateInterval, type TimeGap } from './operatingState'
import { deriveDowntimeCandidates, resolveDowntime, type DowntimeResolution } from './downtime'
import { plannedProduction, type PlannedProductionResult, type PlannedStop, type ShiftOccurrence } from './schedule'
import {
  dropSuperseded,
  isIdealCycleAuthorized,
  resolveIdealCycle,
  resolveProductionContext,
  type IdealCycleApprovalPolicy,
} from './context'
import {
  aggregateProduction,
  aggregateQuality,
  candidatesToProduction,
  type CycleCandidate,
  type ProductionTotal,
  type QualityTotals,
} from './counts'

/* ------------------------------------------------------------------ */
/* 版本化公式定义                                                      */
/* ------------------------------------------------------------------ */

export const OEE_DEFINITION_VERSION = 'oee-formula@1'
export const METRIC_SNAPSHOT_VERSION = 'metric-input-snapshot@1'
export const CYCLE_CONFIRMATION_VERSION = 'cycle-confirmation@1'

export type MetricKey = 'availability' | 'performance' | 'quality' | 'oee'
export type Readiness = 'READY' | 'ESTIMATED' | 'INSUFFICIENT_DATA' | 'INVALID'

/** 指标必需输入键（用于 `requiredInputs` / `missingInputs`，禁止用自由文本代替） */
export const METRIC_INPUT = {
  plannedProduction: 'plannedProduction',
  operatingState: 'operatingState',
  productionContext: 'productionContext',
  idealCycle: 'idealCycle',
  productionCount: 'productionCount',
  qualityCount: 'qualityCount',
  downtime: 'downtime',
  estimationPolicy: 'estimationPolicy',
} as const
export type MetricInputKey = (typeof METRIC_INPUT)[keyof typeof METRIC_INPUT]

export interface MetricFormulaDefinition {
  expression: string
  requiredInputs: readonly MetricInputKey[]
}

export interface OeeFormulaDefinition {
  definitionVersion: string
  /** 正式产量与标准节拍的单位口径（不一致即不可计算，不做隐式换算） */
  countUnit: string
  metrics: Record<MetricKey, MetricFormulaDefinition>
  /** 处理策略：显式冻结，任何分支都不得静默 clamp */
  policies: {
    zeroDenominator: 'INVALID'
    nonFiniteResult: 'INVALID'
    availabilityOutOfRange: 'INVALID'
    qualityAboveOne: 'INVALID'
    performanceAboveStandard: 'FLAG_NO_CLAMP'
    oeeAboveOne: 'FLAG_NO_CLAMP'
    unverifiedRunTime: 'INSUFFICIENT_DATA'
    estimationRequiresApprovedPolicy: true
    partialCoverage: 'INSUFFICIENT_DATA'
  }
}

export const OEE_FORMULA: OeeFormulaDefinition = {
  definitionVersion: OEE_DEFINITION_VERSION,
  countUnit: 'pcs',
  metrics: {
    availability: {
      expression: 'RunTime / PlannedProductionTime',
      requiredInputs: [METRIC_INPUT.plannedProduction, METRIC_INPUT.operatingState, METRIC_INPUT.downtime],
    },
    performance: {
      expression: 'IdealProductionTime / RunTime（IdealProductionTime = Σ 分段标准节拍 × 该分段正式产量）',
      requiredInputs: [
        METRIC_INPUT.plannedProduction,
        METRIC_INPUT.operatingState,
        METRIC_INPUT.downtime,
        METRIC_INPUT.productionContext,
        METRIC_INPUT.idealCycle,
        METRIC_INPUT.productionCount,
      ],
    },
    quality: {
      expression: 'GoodCount / TotalCount',
      requiredInputs: [METRIC_INPUT.qualityCount],
    },
    oee: {
      expression: 'Availability × Performance × Quality',
      requiredInputs: [
        METRIC_INPUT.plannedProduction,
        METRIC_INPUT.operatingState,
        METRIC_INPUT.downtime,
        METRIC_INPUT.productionContext,
        METRIC_INPUT.idealCycle,
        METRIC_INPUT.productionCount,
        METRIC_INPUT.qualityCount,
      ],
    },
  },
  policies: {
    zeroDenominator: 'INVALID',
    nonFiniteResult: 'INVALID',
    availabilityOutOfRange: 'INVALID',
    qualityAboveOne: 'INVALID',
    performanceAboveStandard: 'FLAG_NO_CLAMP',
    oeeAboveOne: 'FLAG_NO_CLAMP',
    unverifiedRunTime: 'INSUFFICIENT_DATA',
    estimationRequiresApprovedPolicy: true,
    partialCoverage: 'INSUFFICIENT_DATA',
  },
}

/** 稳定的 reason code（对外契约；不得用自由文本代替） */
export const OEE_REASON = {
  SHIFT_MISSING: 'SHIFT_MISSING',
  PLANNED_PRODUCTION_NOT_COMPUTABLE: 'PLANNED_PRODUCTION_NOT_COMPUTABLE',
  PLANNED_PRODUCTION_ZERO: 'PLANNED_PRODUCTION_ZERO',
  RUN_TIME_UNVERIFIED: 'RUN_TIME_UNVERIFIED',
  RUN_TIME_ESTIMATED: 'RUN_TIME_ESTIMATED',
  ESTIMATION_POLICY_MISSING_OR_UNAPPROVED: 'ESTIMATION_POLICY_MISSING_OR_UNAPPROVED',
  ESTIMATION_RATIO_EXCEEDED: 'ESTIMATION_RATIO_EXCEEDED',
  DATA_GAP_PRESENT: 'DATA_GAP_PRESENT',
  DOWNTIME_STATE_CONFLICT: 'DOWNTIME_STATE_CONFLICT',
  DOWNTIME_UNRESOLVED: 'DOWNTIME_UNRESOLVED',
  CONTEXT_MISSING: 'CONTEXT_MISSING',
  CONTEXT_COVERAGE_INCOMPLETE: 'CONTEXT_COVERAGE_INCOMPLETE',
  CONTEXT_CONFLICT: 'CONTEXT_CONFLICT',
  IDEAL_CYCLE_MISSING: 'IDEAL_CYCLE_MISSING',
  IDEAL_CYCLE_UNAUTHORIZED: 'IDEAL_CYCLE_UNAUTHORIZED',
  IDEAL_CYCLE_COVERAGE_INCOMPLETE: 'IDEAL_CYCLE_COVERAGE_INCOMPLETE',
  PRODUCTION_COUNT_MISSING: 'PRODUCTION_COUNT_MISSING',
  PRODUCTION_COVERAGE_INCOMPLETE: 'PRODUCTION_COVERAGE_INCOMPLETE',
  PRODUCTION_SLOT_CONFLICT: 'PRODUCTION_SLOT_CONFLICT',
  PRODUCTION_UNIT_MISMATCH: 'PRODUCTION_UNIT_MISMATCH',
  COUNT_SPANS_MULTIPLE_CONTEXTS: 'COUNT_SPANS_MULTIPLE_CONTEXTS',
  QUALITY_COUNT_MISSING: 'QUALITY_COUNT_MISSING',
  QUALITY_COVERAGE_INCOMPLETE: 'QUALITY_COVERAGE_INCOMPLETE',
  QUALITY_SLOT_CONFLICT: 'QUALITY_SLOT_CONFLICT',
  QUALITY_ABOVE_TOTAL: 'QUALITY_ABOVE_TOTAL',
  ZERO_DENOMINATOR: 'ZERO_DENOMINATOR',
  NON_FINITE_RESULT: 'NON_FINITE_RESULT',
  RESULT_OUT_OF_RANGE: 'RESULT_OUT_OF_RANGE',
  PERFORMANCE_ABOVE_STANDARD: 'PERFORMANCE_ABOVE_STANDARD',
  OEE_ABOVE_ONE: 'OEE_ABOVE_ONE',
  OEE_FACTOR_UNAVAILABLE: 'OEE_FACTOR_UNAVAILABLE',
  PARTIAL_WINDOW_DATA: 'PARTIAL_WINDOW_DATA',
} as const
export type OeeReasonCode = (typeof OEE_REASON)[keyof typeof OEE_REASON]

/* ------------------------------------------------------------------ */
/* 估算策略（ESTIMATED 的唯一入口）                                    */
/* ------------------------------------------------------------------ */

/**
 * Run Time 估算策略：**唯一支持**的方法是「按可验证占比等比放大」
 * （`runTime = verifiedRunTime × planned / verifiedState`）。
 * 明确禁止「把缺口当正常运行」这类默认假设；无批准策略 → 永远 `INSUFFICIENT_DATA`。
 */
export interface OeeEstimationPolicy {
  policyId: string
  version: string
  status: 'APPROVED' | 'DRAFT'
  approvedBy: string | null
  approvedAt: number | null
  method: 'VERIFIED_RATIO_PRORATE'
  /** 不可验证占比上限；超过则拒绝估算，保持 INSUFFICIENT_DATA */
  maxUnverifiedRatio: number
}

const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0

function usableEstimationPolicy(policy: OeeEstimationPolicy | null | undefined): policy is OeeEstimationPolicy {
  if (!policy) return false
  if (policy.status !== 'APPROVED') return false
  if (policy.method !== 'VERIFIED_RATIO_PRORATE') return false
  if (!isNonEmptyString(policy.policyId) || !isNonEmptyString(policy.version)) return false
  if (!isNonEmptyString(policy.approvedBy) || typeof policy.approvedAt !== 'number') return false
  return Number.isFinite(policy.maxUnverifiedRatio) && policy.maxUnverifiedRatio >= 0 && policy.maxUnverifiedRatio <= 1
}

/* ------------------------------------------------------------------ */
/* 契约类型                                                            */
/* ------------------------------------------------------------------ */

export interface Interval {
  from: number
  to: number
}

export interface OeePolicies {
  /** 运行状态冲突裁决（W2 deriveOperatingState） */
  state?: ConflictPolicy | null
  /** 停机冲突裁决（W2 resolveDowntime） */
  downtime?: ConflictPolicy | null
  /** 生产上下文冲突裁决（W3 resolveProductionContext，F01 统一裁决） */
  context?: ConflictPolicy | null
  /** 标准节拍版本冲突裁决（W3 resolveIdealCycle） */
  cycle?: ConflictPolicy | null
  /** 标准节拍来源绑定 + 业务批准（W3 决策 2） */
  approval?: IdealCycleApprovalPolicy | null
}

export interface EvaluateOeeInput {
  equipmentId: string
  window: { from: number; to: number }
  /** 显式评价时刻（Replay 纪律：不得使用当前时间） */
  evaluationAt: number
  facts: readonly BusinessFactEnvelope[]
  /** W2 `materializeOccurrence()` 的产物（班次物化归上层） */
  occurrences: readonly ShiftOccurrence[]
  gaps?: readonly TimeGap[]
  policies?: OeePolicies
  estimationPolicy?: OeeEstimationPolicy | null
  digest: DigestProvider
  /** 可选口径覆盖（仅用于验证"口径变化 → 摘要变化"，默认 `OEE_FORMULA`） */
  formula?: OeeFormulaDefinition
  /** 外部上下文标签（如工单/批次），写入指标与快照 */
  contextRef?: string | null
}

export interface OeeMeasures {
  plannedProductionMs: number | null
  verifiedStateMs: number | null
  runTimeMs: number | null
  unverifiedMs: number | null
  idealProductionMs: number | null
  /** 正式产量合计（Performance 分子依据） */
  productionTotalCount: number | null
  /** 良品数（Quality 分子） */
  qualityGoodCount: number | null
  /** 总产量（Quality 分母） */
  qualityTotalCount: number | null
  /** 是否使用了估算（ESTIMATED 的机械证据） */
  estimated: boolean
  /** 估算引入的不确定度（不可验证占比，0–1）；未估算为 null */
  uncertainty: number | null
  segmentCount: number
}

export interface MetricEvaluation {
  metricKey: MetricKey
  definitionVersion: string
  equipmentId: string
  window: { from: number; to: number }
  contextRef: string | null
  value: number | null
  readiness: Readiness
  reasonCodes: readonly OeeReasonCode[]
  reasons: readonly string[]
  requiredInputs: readonly MetricInputKey[]
  missingInputs: readonly MetricInputKey[]
  evidenceRefs: readonly string[]
  /** F02：W1 `metricInputSetDigest` 的**事实分量**（只含实际采纳事实） */
  inputFactsDigest: string
  /**
   * F02：**指标有效输入身份** = 事实分量 + 计算依据（公式版本/策略版本/批准策略/班次依据/统计基）。
   * 仅改变计算依据版本时此摘要必须变化；未采纳事实变化不得影响它。
   */
  inputDigest: string
  /** F02：本次实际参与计算的依据版本（可审计、可与 inputDigest 独立复算） */
  dependencies: MetricDependencies
  /** 结果身份 = 输入身份 + value/readiness/reasonCodes/missingInputs */
  resultDigest: string
  evaluationAt: number
  measures: OeeMeasures
}

/** 策略版本引用（身份证据，不含策略内容） */
export interface PolicyRef {
  policyId: string
  version: string
}

/** F02：参与计算的依据版本（只有**实际参与**该指标计算的依据才会出现在这里） */
export interface MetricDependencies {
  /** 统计基依据（班次 occurrence + 已确认计划停机）；`statisticalBasis=WINDOW` 时为 null */
  basisDigest: string | null
  statePolicy: PolicyRef | null
  downtimePolicy: PolicyRef | null
  contextPolicy: PolicyRef | null
  cyclePolicy: PolicyRef | null
  approvalPolicy: PolicyRef | null
  /** 仅当真正使用估算时非 null */
  estimationPolicy: PolicyRef | null
}

/** F02：指标有效输入身份（`metric-input-identity@1`） */
export interface MetricInputIdentity {
  identityVersion: string
  metricKey: MetricKey
  definitionVersion: string
  equipmentId: string
  window: Interval
  contextRef: string | null
  statisticalBasis: 'PLANNED_PRODUCTION' | 'WINDOW'
  /** 事实分量（W1 metricInputSetDigest） */
  factsDigest: string
  dependencies: MetricDependencies
}

export const METRIC_IDENTITY_VERSION = 'metric-input-identity@1'

/**
 * F02：把事实集合身份与**计算依据**组合成指标有效输入身份。
 *
 * 三/四个摘要的职责边界（禁止混用）：
 *  - `metricInputSetDigest`（W1）：**只**回答"哪些事实被采纳"；未采纳事实不影响它；
 *  - `inputDigest`（本函数）：指标**有效输入身份**= 事实分量 + 计算依据版本；仅更换策略/批准/班次依据也会变化；
 *  - `resultDigest`：结果身份 = 输入身份 + 数值/readiness/reasonCodes/missingInputs；
 *  - `snapshotDigest`：**审计级**快照（另含 excluded 事实、不可验证区间、分段、measures），不作为指标输入身份。
 */
export function metricInputIdentityDigest(identity: MetricInputIdentity, digest: DigestProvider): string {
  return digest.sha256Hex(new TextEncoder().encode(canonicalStringify(identity)))
}

export interface OeeSegment {
  from: number
  to: number
  contextFactId: string
  productRef: string
  workOrderRef: string
  standardFactId: string
  idealCycleMs: number
  standardApprovalRef: string
  productionTotal: number
  productionFactIds: readonly string[]
  plannedMs: number
  runMs: number
}

export interface MetricInputSnapshot {
  snapshotVersion: string
  equipmentId: string
  window: { from: number; to: number }
  evaluationAt: number
  definitionVersion: string
  /** 统计基：计划生产区间（可计算时）或统计窗口 */
  statisticalBasis: 'PLANNED_PRODUCTION' | 'WINDOW'
  policyRefs: Record<'state' | 'downtime' | 'cycle' | 'context', PolicyRef | null>
  approvalPolicyRef: PolicyRef | null
  estimationPolicyRef: PolicyRef | null
  /** 统计基（班次/计划停机）依据摘要；`statisticalBasis=WINDOW` 时为 null */
  basisDigest: string | null
  occurrences: readonly { occurrenceId: string; startAt: number; endAt: number }[]
  /** 实际采纳的事实集合（含 revision 与内容摘要） */
  adoptedFacts: readonly { factId: string; revision: number; kind: string; status: string; contentDigest: string; usedBy: readonly MetricKey[] }[]
  /** 未采纳的事实及原因（DRAFT / 窗口外 / 被取代 / 冲突败方 / 不可比） */
  excludedFacts: readonly { factId: string; revision: number; reason: string }[]
  unverifiedIntervals: readonly Interval[]
  segments: readonly OeeSegment[]
  plannedProduction: { computable: boolean; plannedProductionMs: number }
  measures: OeeMeasures
}

export interface OeeEvaluation {
  equipmentId: string
  window: { from: number; to: number }
  evaluationAt: number
  definitionVersion: string
  metrics: Record<MetricKey, MetricEvaluation>
  segments: readonly OeeSegment[]
  diagnostics: readonly { code: string; at: number; message: string }[]
  /** Run Time 等口径的显式说明（供审计与前端解释） */
  basis: { statisticalBasis: 'PLANNED_PRODUCTION' | 'WINDOW'; runTimeDefinition: string }
  snapshot: MetricInputSnapshot
  snapshotDigest: string
}

/* ------------------------------------------------------------------ */
/* 区间工具（半开区间）                                                */
/* ------------------------------------------------------------------ */

const toEnd = (fact: BusinessFactEnvelope): number => fact.effectiveTo ?? Number.POSITIVE_INFINITY
const payloadOf = (fact: BusinessFactEnvelope): Record<string, unknown> => fact.payload as Record<string, unknown>
const textField = (fact: BusinessFactEnvelope, key: string): string => {
  const value = payloadOf(fact)[key]
  return typeof value === 'string' ? value : ''
}

function clip(interval: Interval, base: Interval): Interval | null {
  const from = Math.max(interval.from, base.from)
  const to = Math.min(interval.to, base.to)
  return to > from ? { from, to } : null
}

/** 区间集合对 base 的覆盖：返回覆盖时长与未覆盖空洞（确定性：按起点排序） */
export function coverageOf(base: Interval, pieces: readonly Interval[]): { coveredMs: number; gaps: Interval[] } {
  const clipped = pieces
    .map((piece) => clip(piece, base))
    .filter((piece): piece is Interval => piece !== null)
    .sort((a, b) => a.from - b.from || a.to - b.to)
  let coveredMs = 0
  const gaps: Interval[] = []
  let cursor = base.from
  for (const piece of clipped) {
    if (piece.from > cursor) gaps.push({ from: cursor, to: piece.from })
    if (piece.to > cursor) {
      coveredMs += piece.to - Math.max(cursor, piece.from)
      cursor = piece.to
    }
  }
  if (cursor < base.to) gaps.push({ from: cursor, to: base.to })
  return { coveredMs, gaps }
}

function finite(value: number): boolean {
  return Number.isFinite(value)
}

/* ------------------------------------------------------------------ */
/* 指标构造                                                            */
/* ------------------------------------------------------------------ */

interface ReasonEntry {
  code: OeeReasonCode
  message: string
}

interface MetricDraft {
  metricKey: MetricKey
  definitionVersion: string
  requiredInputs: readonly MetricInputKey[]
  equipmentId: string
  window: Interval
  contextRef: string | null
  statisticalBasis: 'PLANNED_PRODUCTION' | 'WINDOW'
  dependencies: MetricDependencies
  value: number | null
  readiness: Readiness
  reasons: ReasonEntry[]
  missingInputs: MetricInputKey[]
  evidenceRefs: string[]
  adopted: readonly { fact: BusinessFactEnvelope; contentDigest: string }[]
  measures: OeeMeasures
  evaluationAt: number
  digest: DigestProvider
}

/** 按 (factId, revision) 去重，保证同一事实集合的摘要与顺序无关 */
function dedupeAdopted(
  entries: readonly { fact: BusinessFactEnvelope; contentDigest: string }[],
): { fact: BusinessFactEnvelope; contentDigest: string }[] {
  const map = new Map<string, { fact: BusinessFactEnvelope; contentDigest: string }>()
  for (const entry of entries) map.set(`${entry.fact.factId}#${entry.fact.revision}`, entry)
  return [...map.values()].sort((a, b) =>
    a.fact.factId === b.fact.factId ? a.fact.revision - b.fact.revision : a.fact.factId < b.fact.factId ? -1 : 1,
  )
}

function buildMetric(draft: MetricDraft): MetricEvaluation {
  const reasonCodes = [...new Set(draft.reasons.map((entry) => entry.code))]
  const adopted = dedupeAdopted(draft.adopted)
  // 事实分量（W1）：只反映实际采纳事实
  const inputFactsDigest = metricInputSetDigest(
    {
      metricKey: draft.metricKey,
      definitionVersion: draft.definitionVersion,
      equipmentId: draft.equipmentId,
      window: draft.window,
      contextRef: draft.contextRef,
      facts: adopted.map((entry) => ({ fact: entry.fact, contentDigest: entry.contentDigest })),
    },
    draft.digest,
  )
  // 指标有效输入身份（W4/F02）：事实分量 + 计算依据版本
  const inputDigest = metricInputIdentityDigest(
    {
      identityVersion: METRIC_IDENTITY_VERSION,
      metricKey: draft.metricKey,
      definitionVersion: draft.definitionVersion,
      equipmentId: draft.equipmentId,
      window: draft.window,
      contextRef: draft.contextRef,
      statisticalBasis: draft.statisticalBasis,
      factsDigest: inputFactsDigest,
      dependencies: draft.dependencies,
    },
    draft.digest,
  )
  const resultDigest = draft.digest.sha256Hex(
    new TextEncoder().encode(
      canonicalStringify({
        metricKey: draft.metricKey,
        definitionVersion: draft.definitionVersion,
        equipmentId: draft.equipmentId,
        window: draft.window,
        contextRef: draft.contextRef,
        value: draft.value,
        readiness: draft.readiness,
        reasonCodes,
        missingInputs: [...new Set(draft.missingInputs)].sort(),
        inputDigest,
      }),
    ),
  )
  return {
    metricKey: draft.metricKey,
    definitionVersion: draft.definitionVersion,
    equipmentId: draft.equipmentId,
    window: draft.window,
    contextRef: draft.contextRef,
    value: draft.value,
    readiness: draft.readiness,
    reasonCodes,
    reasons: draft.reasons.map((entry) => entry.message),
    requiredInputs: draft.requiredInputs,
    missingInputs: [...new Set(draft.missingInputs)].sort() as MetricInputKey[],
    evidenceRefs: [...new Set(draft.evidenceRefs)].sort(),
    inputFactsDigest,
    inputDigest,
    dependencies: draft.dependencies,
    resultDigest,
    evaluationAt: draft.evaluationAt,
    measures: draft.measures,
  }
}

/* ------------------------------------------------------------------ */
/* 分段（上下文 × 计划生产区间）                                       */
/* ------------------------------------------------------------------ */

interface SegmentBuildResult {
  segments: OeeSegment[]
  reasons: ReasonEntry[]
  missingInputs: MetricInputKey[]
  evidenceRefs: string[]
  /** 仅包含**实际被分段引用**的上下文事实（快照/摘要不得把全部查询结果当作采纳输入） */
  contextFacts: BusinessFactEnvelope[]
  cycleFacts: BusinessFactEnvelope[]
}

/**
 * 以计划生产区间为基，按「生产上下文 × 标准节拍」分段。
 * 同产品/工单但节拍版本切换 → 拆成不同分段；不同产品/工单绝不混算。
 */
function buildSegments(input: {
  equipmentId: string
  window: Interval
  planned: PlannedProductionResult
  facts: readonly BusinessFactEnvelope[]
  policies: OeePolicies
  digest: DigestProvider
}): SegmentBuildResult {
  const reasons: ReasonEntry[] = []
  const missingInputs: MetricInputKey[] = []
  const evidenceRefs: string[] = []
  const segments: OeeSegment[] = []
  const cycleFacts: BusinessFactEnvelope[] = []
  const usedContextFacts = new Map<string, BusinessFactEnvelope>()
  const usedCycleFacts = new Map<string, BusinessFactEnvelope>()

  const contextCandidates = dropSuperseded(
    input.facts.filter(
      (fact) => fact.kind === 'production.context' && fact.equipmentId === input.equipmentId && fact.status === 'CONFIRMED',
    ),
  )
  if (contextCandidates.length === 0) {
    reasons.push({ code: OEE_REASON.CONTEXT_MISSING, message: '窗口内没有已确认的生产上下文（产品/工单）' })
    missingInputs.push(METRIC_INPUT.productionContext)
    return { segments, reasons, missingInputs, evidenceRefs, contextFacts: [], cycleFacts }
  }
  const cycleCandidates = dropSuperseded(
    input.facts.filter(
      (fact) => fact.kind === 'ideal.cycle' && fact.equipmentId === input.equipmentId && fact.status === 'CONFIRMED',
    ),
  )

  for (const plannedSegment of input.planned.segments) {
    // 1) 上下文刻度：计划区间被上下文事实切成若干子段
    const contextBoundaries = new Set<number>([plannedSegment.from, plannedSegment.to])
    for (const fact of contextCandidates) {
      const from = Math.max(fact.effectiveFrom, plannedSegment.from)
      const to = Math.min(toEnd(fact), plannedSegment.to)
      if (to > from) {
        contextBoundaries.add(from)
        contextBoundaries.add(to)
      }
    }
    const contextPoints = [...contextBoundaries].sort((a, b) => a - b)
    const contextPieces: { from: number; to: number; contextFact: BusinessFactEnvelope }[] = []
    for (let i = 0; i < contextPoints.length - 1; i += 1) {
      const from = contextPoints[i]
      const to = contextPoints[i + 1]
      if (to <= from) continue
      const covering = contextCandidates.filter((fact) => fact.effectiveFrom <= from && toEnd(fact) >= to)
      if (covering.length === 0) {
        reasons.push({
          code: OEE_REASON.CONTEXT_COVERAGE_INCOMPLETE,
          message: `计划生产区间 [${from}, ${to}) 未被任何生产上下文覆盖，不得把局部事实当作整段统计`,
        })
        missingInputs.push(METRIC_INPUT.productionContext)
        continue
      }
      // F01：统一使用 W3 已冻结的生产上下文裁决语义（互斥分组 / 批准策略 / NOT_COMPARABLE），
      // 不得在同产品同工单但内容不同的已确认上下文之间仅按 factId 择一。
      const resolution = resolveProductionContext({
        equipmentId: input.equipmentId,
        at: from,
        facts: input.facts,
        policy: input.policies.context ?? null,
      })
      if (resolution.context === null) {
        const noFacts = /没有已确认的生产上下文/.test(resolution.reason ?? '')
        reasons.push({
          code: noFacts ? OEE_REASON.CONTEXT_MISSING : OEE_REASON.CONTEXT_CONFLICT,
          message: `[${from}, ${to}) 生产上下文无法唯一确定：${resolution.reason ?? ''}`,
        })
        missingInputs.push(METRIC_INPUT.productionContext)
        if (!noFacts) evidenceRefs.push(...resolution.conflicts.flatMap((entry) => entry.factIds))
        continue
      }
      const contextFact = input.facts.find((fact) => fact.factId === resolution.context?.contextId)
      if (!contextFact || contextFact.effectiveFrom > from || toEnd(contextFact) < to) {
        reasons.push({
          code: OEE_REASON.CONTEXT_COVERAGE_INCOMPLETE,
          message: `[${from}, ${to}) 的上下文 ${resolution.context.contextId} 未完整覆盖该段，不得外推`,
        })
        missingInputs.push(METRIC_INPUT.productionContext)
        evidenceRefs.push(...resolution.context.factIds)
        continue
      }
      contextPieces.push({ from, to, contextFact })
    }

    // 2) 每个上下文子段再按「已授权标准节拍版本」边界切分（版本切换必须分段，不得用最后配置覆盖历史）
    for (const piece of contextPieces) {
      const productRef = textField(piece.contextFact, 'productRef')
      const workOrderRef = textField(piece.contextFact, 'workOrderRef')
      const boundaries = new Set<number>([piece.from, piece.to])
      for (const fact of cycleCandidates) {
        if (textField(fact, 'productRef') !== productRef) continue
        if (!isIdealCycleAuthorized(fact, input.policies.approval ?? null)) continue
        const from = Math.max(fact.effectiveFrom, piece.from)
        const to = Math.min(toEnd(fact), piece.to)
        if (to > from) {
          boundaries.add(from)
          boundaries.add(to)
        }
      }
      const points = [...boundaries].sort((a, b) => a - b)
      for (let i = 0; i < points.length - 1; i += 1) {
        const from = points[i]
        const to = points[i + 1]
        if (to <= from) continue
        const resolution = resolveIdealCycle({
          equipmentId: input.equipmentId,
          productRef,
          at: from,
          facts: input.facts,
          policy: input.policies.cycle ?? null,
          approvalPolicy: input.policies.approval ?? null,
        })
        if (resolution.standard === null) {
          const unauthorized = /批准来源|授权|绑定|职责分离/.test(resolution.reason ?? '')
          reasons.push({
            code: unauthorized ? OEE_REASON.IDEAL_CYCLE_UNAUTHORIZED : OEE_REASON.IDEAL_CYCLE_MISSING,
            message: `产品 ${productRef} 在 ${from} 无可用标准节拍：${resolution.reason ?? ''}`,
          })
          missingInputs.push(METRIC_INPUT.idealCycle)
          evidenceRefs.push(...resolution.conflicts.flatMap((entry) => entry.factIds))
          continue
        }
        const standard = resolution.standard
        const standardFact = input.facts.find((fact) => fact.factId === standard.standardId)
        if (!standardFact) {
          reasons.push({
            code: OEE_REASON.IDEAL_CYCLE_COVERAGE_INCOMPLETE,
            message: `标准节拍 ${standard.standardId} 在输入事实集合中不可解析，无法验证覆盖范围`,
          })
          missingInputs.push(METRIC_INPUT.idealCycle)
          continue
        }
        if (standardFact.effectiveFrom > from || toEnd(standardFact) < to) {
          reasons.push({
            code: OEE_REASON.IDEAL_CYCLE_COVERAGE_INCOMPLETE,
            message: `标准节拍 ${standard.standardId} 未覆盖 [${from}, ${to})，不得外推到整段`,
          })
          missingInputs.push(METRIC_INPUT.idealCycle)
          continue
        }
        cycleFacts.push(standardFact)
        usedCycleFacts.set(standardFact.factId, standardFact)
        usedContextFacts.set(piece.contextFact.factId, piece.contextFact)

        // 3) 合并相邻同上下文同节拍子段（不跨上下文/版本合并）
        const previous = segments[segments.length - 1]
        if (
          previous &&
          previous.to === from &&
          previous.contextFactId === piece.contextFact.factId &&
          previous.standardFactId === standard.standardId &&
          previous.idealCycleMs === standard.idealCycleMs
        ) {
          segments[segments.length - 1] = { ...previous, to }
          continue
        }
        segments.push({
          from,
          to,
          contextFactId: piece.contextFact.factId,
          productRef,
          workOrderRef,
          standardFactId: standard.standardId,
          idealCycleMs: standard.idealCycleMs,
          standardApprovalRef: standard.approval.approvalRef,
          productionTotal: 0,
          productionFactIds: [],
          plannedMs: 0,
          runMs: 0,
        })
      }
    }
  }

  return {
    segments,
    reasons,
    missingInputs,
    evidenceRefs,
    contextFacts: [...usedContextFacts.values()].sort((a, b) => (a.factId < b.factId ? -1 : 1)),
    cycleFacts: [...usedCycleFacts.values()].sort((a, b) => (a.factId < b.factId ? -1 : 1)),
  }
}

/* ------------------------------------------------------------------ */
/* 主入口                                                              */
/* ------------------------------------------------------------------ */

export function evaluateOee(input: EvaluateOeeInput): OeeEvaluation {
  const digest = input.digest
  const definition = input.formula ?? OEE_FORMULA
  const equipmentId = input.equipmentId
  const window: Interval = { from: input.window.from, to: input.window.to }
  const evaluationAt = input.evaluationAt
  const policies: OeePolicies = input.policies ?? {}

  const contentDigestOf = new Map<string, string>()
  for (const fact of input.facts) contentDigestOf.set(`${fact.factId}#${fact.revision}`, factContentDigest(fact, digest))
  const adoptedFact = (fact: BusinessFactEnvelope) => ({
    fact,
    contentDigest: contentDigestOf.get(`${fact.factId}#${fact.revision}`) ?? factContentDigest(fact, digest),
  })

  const factsInWindow = [...input.facts]
    .filter((fact) => fact.equipmentId === equipmentId && fact.effectiveFrom < window.to && toEnd(fact) > window.from)
    .sort((a, b) => (a.factId === b.factId ? a.revision - b.revision : a.factId < b.factId ? -1 : 1))

  const excludedFacts: { factId: string; revision: number; reason: string }[] = []
  const recordExcluded = (fact: BusinessFactEnvelope, reason: string) => {
    excludedFacts.push({ factId: fact.factId, revision: fact.revision, reason })
  }
  // 未确认事实（DRAFT/REJECTED/SUPERSEDED）一律不参与指标计算，但必须留痕
  const computedKinds = new Set([
    'operating.state',
    'production.context',
    'ideal.cycle',
    'production.count',
    'quality.count',
    'planned.stop',
    'downtime.event',
  ])
  for (const fact of factsInWindow) {
    if (fact.status === 'CONFIRMED') continue
    if (!computedKinds.has(fact.kind)) continue
    recordExcluded(fact, `状态 ${fact.status} 不参与指标计算`)
  }
  // 修订链：已被取代的事实不进入计算，也不进入采纳集合（决策 3）
  const replacedIds = new Set(
    input.facts.map((fact) => fact.replacesFactId).filter((id): id is string => typeof id === 'string'),
  )
  for (const fact of factsInWindow) {
    if (replacedIds.has(fact.factId)) recordExcluded(fact, '被修订链更高 revision 取代')
  }

  /* ---------------- 计划生产时间（W2） ---------------- */
  const plannedStopFacts = factsInWindow.filter((fact) => fact.kind === 'planned.stop')
  const plannedStops: PlannedStop[] = plannedStopFacts.map((fact) => ({
    stopId: fact.factId,
    scopeId: equipmentId,
    fromAt: fact.effectiveFrom,
    toAt: Math.min(toEnd(fact), window.to),
    reasonRef: textField(fact, 'reasonRef') || null,
    confirmed: fact.status === 'CONFIRMED',
  }))
  const planned = plannedProduction({
    window,
    occurrences: input.occurrences,
    plannedStops,
    scopeId: equipmentId,
  })
  const diagnostics: { code: string; at: number; message: string }[] = [...planned.diagnostics]
  const statisticalBasis: 'PLANNED_PRODUCTION' | 'WINDOW' =
    planned.computable && planned.plannedProductionMs > 0 ? 'PLANNED_PRODUCTION' : 'WINDOW'
  const basisPieces: Interval[] =
    statisticalBasis === 'PLANNED_PRODUCTION' ? planned.segments.map((segment) => ({ ...segment })) : [{ ...window }]

  /* ---------------- 计算依据身份（F02：策略/批准/班次依据进入指标有效输入身份） ---------------- */
  const refOf = (policy: { policyId: string; version: string } | null | undefined): PolicyRef | null =>
    policy ? { policyId: policy.policyId, version: policy.version } : null
  const basisOccurrences = [...input.occurrences]
    .filter((occurrence) => occurrence.startAt < window.to && occurrence.endAt > window.from)
    .map((occurrence) => ({
      occurrenceId: occurrence.occurrenceId,
      templateId: occurrence.templateId,
      scopeId: occurrence.scopeId,
      startAt: occurrence.startAt,
      endAt: occurrence.endAt,
      breaks: [...occurrence.breaks].sort((a, b) => a.from - b.from || a.to - b.to),
      invalidBreaks: [...occurrence.invalidBreaks].sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0)),
    }))
    .sort((a, b) => a.startAt - b.startAt || (a.occurrenceId < b.occurrenceId ? -1 : 1))
  const basisPlannedStops = plannedStopFacts
    .filter((fact) => fact.status === 'CONFIRMED')
    .map((fact) => ({ factId: fact.factId, revision: fact.revision, contentDigest: adoptedFact(fact).contentDigest }))
    .sort((a, b) => (a.factId === b.factId ? a.revision - b.revision : a.factId < b.factId ? -1 : 1))
  const basisDigest =
    statisticalBasis === 'PLANNED_PRODUCTION'
      ? digest.sha256Hex(
          new TextEncoder().encode(
            canonicalStringify({ statisticalBasis, occurrences: basisOccurrences, plannedStops: basisPlannedStops }),
          ),
        )
      : null

  /* ---------------- 运行状态与停机（W2） ---------------- */
  const derivation = deriveOperatingState({
    equipmentId,
    window,
    facts: input.facts,
    policy: policies.state ?? null,
    gaps: input.gaps ?? [],
  })
  const downtime: DowntimeResolution = resolveDowntime({
    equipmentId,
    candidates: deriveDowntimeCandidates(derivation.intervals),
    facts: input.facts,
    stateIntervals: derivation.intervals,
    policy: policies.downtime ?? null,
    window,
  })
  diagnostics.push(...derivation.diagnostics, ...downtime.diagnostics)

  const trustworthy: (OperatingStateInterval & { endAt: number })[] = derivation.intervals.filter(
    (interval): interval is OperatingStateInterval & { endAt: number } =>
      interval.endAt !== null && interval.completeness === 'complete' && interval.evaluation === 'ok',
  )

  let verifiedStateMs = 0
  let runMs = 0
  const unverifiedIntervals: Interval[] = []
  const runningFactIds = new Set<string>()
  const stateFactIds = new Set<string>()
  for (const segment of planned.segments) {
    const coverage = coverageOf(
      segment,
      trustworthy.map((interval) => ({ from: interval.startAt, to: interval.endAt })),
    )
    verifiedStateMs += coverage.coveredMs
    unverifiedIntervals.push(...coverage.gaps)
    for (const interval of trustworthy) {
      const overlap = clip({ from: interval.startAt, to: interval.endAt }, segment)
      if (!overlap) continue
      for (const id of interval.factIds) stateFactIds.add(id)
      if (interval.state === 'RUNNING') {
        runMs += overlap.to - overlap.from
        for (const id of interval.factIds) runningFactIds.add(id)
      }
    }
  }
  const plannedMs = planned.plannedProductionMs
  const unverifiedMs = planned.computable ? Math.max(0, plannedMs - verifiedStateMs) : 0

  // 缺口事实（诊断用，不参与计算）
  const gapHitsPlanned = (input.gaps ?? []).some((gap) => {
    const end = gap.toAt ?? Number.POSITIVE_INFINITY
    return planned.segments.some((segment) => gap.fromAt < segment.to && segment.from < end)
  })

  const downtimeConflictsInPlanned = downtime.conflicts.filter((conflict) =>
    planned.segments.some((segment) => conflict.from < segment.to && segment.from < conflict.to),
  )

  /* ---------------- Availability ---------------- */
  const availabilityReasons: ReasonEntry[] = []
  const availabilityMissing: MetricInputKey[] = []
  const availabilityEvidence = new Set<string>([...stateFactIds, ...plannedStopFacts.map((fact) => fact.factId)])
  let availabilityValue: number | null = null
  let availabilityReadiness: Readiness = 'INSUFFICIENT_DATA'
  let runTimeMs: number | null = null
  let estimated = false
  let uncertainty: number | null = null

  const shiftPresent = input.occurrences.some(
    (occurrence) => occurrence.scopeId === equipmentId && occurrence.startAt < window.to && occurrence.endAt > window.from,
  )
  if (!shiftPresent) {
    availabilityReasons.push({ code: OEE_REASON.SHIFT_MISSING, message: '窗口内没有班次区间，计划生产时间不可确定' })
    availabilityMissing.push(METRIC_INPUT.plannedProduction)
    availabilityReadiness = 'INSUFFICIENT_DATA'
  } else if (!planned.computable && planned.diagnostics.some((entry) => entry.code === 'PLANNED_TIME_ZERO')) {
    // 分母确定为零（班次被休息/计划停机完全扣除，或窗口内无有效班次）
    availabilityReasons.push({ code: OEE_REASON.PLANNED_PRODUCTION_ZERO, message: '计划生产时间为 0（无有效班次或被完全扣除）' })
    availabilityReasons.push({ code: OEE_REASON.ZERO_DENOMINATOR, message: 'Availability 分母为零 → 不可计算（不得补 0 或 100%）' })
    availabilityMissing.push(METRIC_INPUT.plannedProduction)
    availabilityReadiness = 'INVALID'
  } else if (!planned.computable) {
    availabilityReasons.push({
      code: OEE_REASON.PLANNED_PRODUCTION_NOT_COMPUTABLE,
      message: 'plannedProduction().computable=false（如班次重叠）：0ms 不是合法分母，不得当作 0 计划时间',
    })
    availabilityMissing.push(METRIC_INPUT.plannedProduction)
    availabilityReadiness = 'INSUFFICIENT_DATA'
  } else if (plannedMs === 0) {
    availabilityReasons.push({ code: OEE_REASON.PLANNED_PRODUCTION_ZERO, message: '计划生产时间为 0（班次被休息/计划停机完全占用）' })
    availabilityReasons.push({ code: OEE_REASON.ZERO_DENOMINATOR, message: 'Availability 分母为零 → 不可计算（不得补 0 或 100%）' })
    availabilityMissing.push(METRIC_INPUT.plannedProduction)
    availabilityReadiness = 'INVALID'
  } else if (downtime.unresolved.length > 0) {
    availabilityReasons.push({
      code: OEE_REASON.DOWNTIME_UNRESOLVED,
      message: `停机事实冲突未裁决（${downtime.unresolved.map((entry) => entry.factIds.join('/')).join(';')}）`,
    })
    availabilityReasons.push({ code: OEE_REASON.RUN_TIME_UNVERIFIED, message: 'Run Time 不可确定' })
    availabilityMissing.push(METRIC_INPUT.downtime)
    availabilityReadiness = 'INSUFFICIENT_DATA'
    for (const entry of downtime.unresolved) for (const id of entry.factIds) availabilityEvidence.add(id)
  } else if (downtimeConflictsInPlanned.length > 0) {
    availabilityReasons.push({
      code: OEE_REASON.DOWNTIME_STATE_CONFLICT,
      message: `已确认停机与 RUNNING 状态相交（${downtimeConflictsInPlanned
        .flatMap((conflict) => [...conflict.downtimeFactIds])
        .join('/')}）：Run Time 不得自行择一`,
    })
    availabilityReasons.push({ code: OEE_REASON.RUN_TIME_UNVERIFIED, message: 'Run Time 不可确定' })
    availabilityMissing.push(METRIC_INPUT.downtime)
    availabilityReadiness = 'INSUFFICIENT_DATA'
    for (const conflict of downtimeConflictsInPlanned) {
      for (const id of conflict.downtimeFactIds) availabilityEvidence.add(id)
      for (const id of conflict.stateFactIds) availabilityEvidence.add(id)
    }
  } else if (unverifiedMs > 0) {
    const ratio = plannedMs === 0 ? 1 : unverifiedMs / plannedMs
    const estimationPolicy = usableEstimationPolicy(input.estimationPolicy) ? input.estimationPolicy : null
    availabilityReasons.push({
      code: OEE_REASON.RUN_TIME_UNVERIFIED,
      message: `Run Time 有 ${unverifiedMs}ms 不可验证（UNKNOWN/缺口/陈旧/未裁决），不得假定正常运行`,
    })
    if (gapHitsPlanned) availabilityReasons.push({ code: OEE_REASON.DATA_GAP_PRESENT, message: '计划生产区间与采集缺口相交' })
    availabilityMissing.push(METRIC_INPUT.operatingState)
    if (!estimationPolicy) {
      availabilityReasons.push({
        code: OEE_REASON.ESTIMATION_POLICY_MISSING_OR_UNAPPROVED,
        message: '缺少已批准的估算策略：不得自动降级为 ESTIMATED',
      })
      availabilityReadiness = 'INSUFFICIENT_DATA'
    } else if (ratio > estimationPolicy.maxUnverifiedRatio) {
      availabilityReasons.push({
        code: OEE_REASON.ESTIMATION_RATIO_EXCEEDED,
        message: `不可验证占比 ${ratio.toFixed(4)} 超过策略上限 ${estimationPolicy.maxUnverifiedRatio}`,
      })
      availabilityReadiness = 'INSUFFICIENT_DATA'
    } else if (verifiedStateMs === 0) {
      availabilityReadiness = 'INSUFFICIENT_DATA'
    } else {
      // 唯一估算方法：按可验证占比等比放大（不假定缺口期间正常运行）
      runTimeMs = (runMs * plannedMs) / verifiedStateMs
      estimated = true
      uncertainty = ratio
      availabilityReasons.push({
        code: OEE_REASON.RUN_TIME_ESTIMATED,
        message: `按已批准策略 ${estimationPolicy.policyId}@${estimationPolicy.version} 等比估算 Run Time：verified ${runMs}/${verifiedStateMs}ms，不可验证 ${unverifiedMs}ms`,
      })
      availabilityReadiness = 'ESTIMATED'
    }
  } else {
    runTimeMs = runMs
    availabilityReadiness = 'READY'
  }

  if (runTimeMs !== null && plannedMs > 0) {
    const raw = runTimeMs / plannedMs
    if (!finite(raw)) {
      availabilityReasons.push({ code: OEE_REASON.NON_FINITE_RESULT, message: 'Availability 非有限值' })
      availabilityReadiness = 'INVALID'
      runTimeMs = null
    } else if (raw < 0 || raw > 1 + 1e-9) {
      availabilityReasons.push({
        code: OEE_REASON.RESULT_OUT_OF_RANGE,
        message: `Availability=${String(raw)} 超出 [0,1]（未做 clamp，按异常处理）`,
      })
      availabilityReadiness = 'INVALID'
      runTimeMs = null
    } else {
      availabilityValue = raw
    }
  }

  /* ---------------- 分段与产量（W3） ---------------- */
  const segmentBuild = planned.computable
    ? buildSegments({ equipmentId, window, planned, facts: input.facts, policies, digest })
    : {
        segments: [] as OeeSegment[],
        reasons: [
          {
            code: OEE_REASON.PLANNED_PRODUCTION_NOT_COMPUTABLE,
            message: '计划生产时间不可计算：无法建立上下文×节拍分段',
          },
        ] as ReasonEntry[],
        missingInputs: [METRIC_INPUT.plannedProduction] as MetricInputKey[],
        evidenceRefs: [] as string[],
        contextFacts: [] as BusinessFactEnvelope[],
        cycleFacts: [] as BusinessFactEnvelope[],
      }

  const segmentReasons: ReasonEntry[] = [...segmentBuild.reasons]
  const segmentMissing: MetricInputKey[] = [...segmentBuild.missingInputs]
  const segmentEvidence = new Set<string>(segmentBuild.evidenceRefs)
  const productionFactIds = new Set<string>()
  let idealProductionMs: number | null = segmentBuild.segments.length > 0 ? 0 : null
  let productionTotalCount: number | null = segmentBuild.segments.length > 0 ? 0 : null

  for (const segment of segmentBuild.segments) {
    const segmentWindow: Interval = { from: segment.from, to: segment.to }
    segment.plannedMs = segment.to - segment.from
    segment.runMs = trustworthy
      .filter((interval) => interval.state === 'RUNNING')
      .map((interval) => clip({ from: interval.startAt, to: interval.endAt }, segmentWindow))
      .reduce((sum, piece) => sum + (piece ? piece.to - piece.from : 0), 0)
    const total: ProductionTotal = aggregateProduction({ equipmentId, window: segmentWindow, facts: input.facts })
    if (total.total === null) {
      const code = total.conflicts.length > 0
        ? OEE_REASON.PRODUCTION_SLOT_CONFLICT
        : /单位不一致/.test(total.reason ?? '')
          ? OEE_REASON.PRODUCTION_UNIT_MISMATCH
          : OEE_REASON.PRODUCTION_COUNT_MISSING
      segmentReasons.push({
        code,
        message: `分段 [${segment.from}, ${segment.to}) 正式产量不可确定：${total.reason ?? ''}`,
      })
      segmentMissing.push(METRIC_INPUT.productionCount)
      for (const conflict of total.conflicts) {
        for (const id of conflict.factIds) segmentEvidence.add(id)
      }
      idealProductionMs = null
      productionTotalCount = null
      continue
    }
    if (total.unit !== definition.countUnit) {
      segmentReasons.push({
        code: OEE_REASON.PRODUCTION_UNIT_MISMATCH,
        message: `分段 [${segment.from}, ${segment.to}) 产量单位 ${String(total.unit)} ≠ 公式口径 ${definition.countUnit}`,
      })
      segmentMissing.push(METRIC_INPUT.productionCount)
      idealProductionMs = null
      productionTotalCount = null
      continue
    }
    const adoptedFacts = total.contributions
      .map((contribution) => input.facts.find((fact) => fact.factId === contribution.factId))
      .filter((fact): fact is BusinessFactEnvelope => fact !== undefined)
    // 统计覆盖：分段必须被采纳事实完整覆盖，局部事实不得代表整段
    const coverage = coverageOf(
      segmentWindow,
      adoptedFacts.map((fact) => ({ from: fact.effectiveFrom, to: Math.min(toEnd(fact), segment.to) })),
    )
    if (coverage.gaps.length > 0) {
      segmentReasons.push({
        code: OEE_REASON.PRODUCTION_COVERAGE_INCOMPLETE,
        message: `分段 [${segment.from}, ${segment.to}) 产量事实未完整覆盖（缺 ${coverage.gaps
          .map((gap) => `${gap.from}-${gap.to}`)
          .join(',')}ms）`,
      })
      segmentMissing.push(METRIC_INPUT.productionCount)
      idealProductionMs = null
      productionTotalCount = null
      continue
    }
    // 跨分段事实：一条事实覆盖多个上下文/节拍 → 不可拆分，不得混算
    const spans = adoptedFacts.filter((fact) => fact.effectiveFrom < segment.from || toEnd(fact) > segment.to)
    if (spans.length > 0) {
      segmentReasons.push({
        code: OEE_REASON.COUNT_SPANS_MULTIPLE_CONTEXTS,
        message: `产量事实 ${spans.map((fact) => fact.factId).join('/')} 跨越多个上下文区间，无法归属到单一产品/工单`,
      })
      segmentMissing.push(METRIC_INPUT.productionCount)
      for (const fact of spans) segmentEvidence.add(fact.factId)
      idealProductionMs = null
      productionTotalCount = null
      continue
    }
    segment.productionTotal = total.total
    segment.productionFactIds = total.contributions.map((contribution) => contribution.factId)
    for (const id of segment.productionFactIds) productionFactIds.add(id)
    if (idealProductionMs !== null) idealProductionMs += segment.idealCycleMs * total.total
    if (productionTotalCount !== null) productionTotalCount += total.total
  }

  /* ---------------- Quality（W3） ---------------- */
  const quality: QualityTotals = aggregateQuality({ equipmentId, window, facts: input.facts })
  const qualityReasons: ReasonEntry[] = []
  const qualityMissing: MetricInputKey[] = []
  const qualityEvidence = new Set<string>()
  let qualityValue: number | null = null
  let qualityReadiness: Readiness = 'INSUFFICIENT_DATA'
  let goodCount: number | null = quality.good
  let qualityTotalCount: number | null = quality.total

  const qualityAdopted = quality.factIds
    .map((factId) => input.facts.find((fact) => fact.factId === factId))
    .filter((fact): fact is BusinessFactEnvelope => fact !== undefined)
  if (quality.conflicts.length > 0) {
    qualityReasons.push({ code: OEE_REASON.QUALITY_SLOT_CONFLICT, message: '质量计数槽存在未裁决矛盾' })
    qualityMissing.push(METRIC_INPUT.qualityCount)
    for (const conflict of quality.conflicts) for (const id of conflict.factIds) qualityEvidence.add(id)
    qualityReadiness = 'INSUFFICIENT_DATA'
  } else if (qualityTotalCount === null || goodCount === null) {
    qualityReasons.push({ code: OEE_REASON.QUALITY_COUNT_MISSING, message: '缺少良品或总产量（不得按 100% 良率假定）' })
    qualityMissing.push(METRIC_INPUT.qualityCount)
    qualityReadiness = 'INSUFFICIENT_DATA'
  } else if (qualityTotalCount === 0) {
    qualityReasons.push({ code: OEE_REASON.ZERO_DENOMINATOR, message: 'Quality 分母（总产量）为 0 → 不可计算' })
    qualityMissing.push(METRIC_INPUT.qualityCount)
    qualityReadiness = 'INVALID'
  } else if (goodCount > qualityTotalCount) {
    qualityReasons.push({
      code: OEE_REASON.QUALITY_ABOVE_TOTAL,
      message: `良品 ${goodCount} 大于总产量 ${qualityTotalCount}（不做 clamp）`,
    })
    qualityReadiness = 'INVALID'
  } else {
    const coverageGaps: Interval[] = []
    for (const piece of basisPieces) {
      const coverage = coverageOf(
        piece,
        qualityAdopted.map((fact) => ({ from: fact.effectiveFrom, to: Math.min(toEnd(fact), piece.to) })),
      )
      coverageGaps.push(...coverage.gaps)
    }
    if (coverageGaps.length > 0) {
      qualityReasons.push({
        code: OEE_REASON.QUALITY_COVERAGE_INCOMPLETE,
        message: `质量事实未覆盖完整统计窗口/计划生产区间（缺 ${coverageGaps
          .map((gap) => `${gap.from}-${gap.to}`)
          .join(',')}ms），局部数据不得冒充整段`,
      })
      qualityReasons.push({ code: OEE_REASON.PARTIAL_WINDOW_DATA, message: '质量输入为部分窗口数据' })
      qualityMissing.push(METRIC_INPUT.qualityCount)
      qualityReadiness = 'INSUFFICIENT_DATA'
    } else {
      const raw = goodCount / qualityTotalCount
      if (!finite(raw)) {
        qualityReasons.push({ code: OEE_REASON.NON_FINITE_RESULT, message: 'Quality 非有限值' })
        qualityReadiness = 'INVALID'
      } else if (raw < 0 || raw > 1) {
        qualityReasons.push({ code: OEE_REASON.RESULT_OUT_OF_RANGE, message: `Quality=${String(raw)} 超出 [0,1]` })
        qualityReadiness = 'INVALID'
      } else {
        qualityValue = raw
        qualityReadiness = 'READY'
      }
    }
  }
  for (const fact of qualityAdopted) qualityEvidence.add(fact.factId)

  /* ---------------- Performance ---------------- */
  const performanceReasons: ReasonEntry[] = []
  const performanceMissing: MetricInputKey[] = []
  // 证据 = 分段依据（上下文/节拍/冲突双方）+ 采纳产量事实；F01 要求冲突时暴露双方 factIds
  const performanceEvidence = new Set<string>([
    ...productionFactIds,
    ...segmentBuild.contextFacts.map((fact) => fact.factId),
    ...segmentBuild.cycleFacts.map((fact) => fact.factId),
    ...segmentEvidence,
  ])
  let performanceValue: number | null = null
  let performanceReadiness: Readiness = 'INSUFFICIENT_DATA'

  if (!planned.computable) {
    performanceReasons.push({
      code: OEE_REASON.PLANNED_PRODUCTION_NOT_COMPUTABLE,
      message: '计划生产时间不可计算（computable=false），不得用 0ms 代替分母',
    })
    performanceMissing.push(METRIC_INPUT.plannedProduction)
  } else if (runTimeMs === null) {
    performanceReasons.push({
      code: OEE_REASON.RUN_TIME_UNVERIFIED,
      message: 'Run Time 不可用（不可验证或不可计算），Performance 不可确定',
    })
    performanceMissing.push(METRIC_INPUT.operatingState)
  } else if (runTimeMs === 0) {
    performanceReasons.push({ code: OEE_REASON.ZERO_DENOMINATOR, message: 'Run Time 为 0 → Performance 分母为零' })
    performanceMissing.push(METRIC_INPUT.operatingState)
    performanceReadiness = 'INVALID'
  } else if (segmentReasons.length > 0 || idealProductionMs === null || segmentBuild.segments.length === 0) {
    for (const reason of segmentReasons) performanceReasons.push(reason)
    for (const missing of segmentMissing) performanceMissing.push(missing)
    if (segmentBuild.segments.length === 0 && segmentReasons.length === 0) {
      performanceReasons.push({ code: OEE_REASON.CONTEXT_MISSING, message: '没有可用的生产上下文分段' })
      performanceMissing.push(METRIC_INPUT.productionContext)
    }
  } else {
    const raw = idealProductionMs / runTimeMs
    if (!finite(raw)) {
      performanceReasons.push({ code: OEE_REASON.NON_FINITE_RESULT, message: 'Performance 非有限值' })
      performanceReadiness = 'INVALID'
    } else if (raw < 0) {
      performanceReasons.push({ code: OEE_REASON.RESULT_OUT_OF_RANGE, message: `Performance=${String(raw)} < 0` })
      performanceReadiness = 'INVALID'
    } else {
      performanceValue = raw
      performanceReadiness = availabilityReadiness === 'ESTIMATED' ? 'ESTIMATED' : 'READY'
      if (availabilityReadiness === 'ESTIMATED') {
        performanceReasons.push({
          code: OEE_REASON.RUN_TIME_ESTIMATED,
          message: 'Performance 分母（Run Time）来自已批准估算，结果只能标为 ESTIMATED',
        })
      }
      if (raw > 1) {
        performanceReasons.push({
          code: OEE_REASON.PERFORMANCE_ABOVE_STANDARD,
          message: `Performance=${raw.toFixed(4)} > 1（产量或节拍可能失真；不 clamp、不静默修正）`,
        })
      }
    }
  }

  /* ---------------- OEE ---------------- */
  const factors: { key: MetricKey; readiness: Readiness; value: number | null; missing: readonly MetricInputKey[]; reasons: readonly ReasonEntry[] }[] = [
    { key: 'availability', readiness: availabilityReadiness, value: availabilityValue, missing: availabilityMissing, reasons: availabilityReasons },
    { key: 'performance', readiness: performanceReadiness, value: performanceValue, missing: performanceMissing, reasons: performanceReasons },
    { key: 'quality', readiness: qualityReadiness, value: qualityValue, missing: qualityMissing, reasons: qualityReasons },
  ]

  const oeeReasons: ReasonEntry[] = []
  const oeeMissing: MetricInputKey[] = []
  let oeeValue: number | null = null
  let oeeReadiness: Readiness = 'READY'
  let oeeUncertainty: number | null = null

  for (const factor of factors) {
    for (const missing of factor.missing) oeeMissing.push(missing)
    if (factor.readiness === 'INVALID') oeeReadiness = 'INVALID'
    else if (factor.readiness === 'INSUFFICIENT_DATA' && oeeReadiness !== 'INVALID') oeeReadiness = 'INSUFFICIENT_DATA'
    else if (factor.readiness === 'ESTIMATED' && oeeReadiness === 'READY') oeeReadiness = 'ESTIMATED'
    if (factor.readiness === 'INVALID' || factor.readiness === 'INSUFFICIENT_DATA') {
      oeeReasons.push({
        code: OEE_REASON.OEE_FACTOR_UNAVAILABLE,
        message: `${factor.key} 不可用（${factor.readiness}）：OEE 不得生成正式数值`,
      })
    }
  }
  // 依赖 INVALID 的原因也要带到 OEE 上（便于诊断）
  for (const factor of factors) {
    for (const reason of factor.reasons) {
      if (reason.code === OEE_REASON.ZERO_DENOMINATOR || reason.code === OEE_REASON.NON_FINITE_RESULT || reason.code === OEE_REASON.RESULT_OUT_OF_RANGE) {
        oeeReasons.push({ code: reason.code, message: `${factor.key}: ${reason.message}` })
      }
    }
  }

  if (oeeReadiness === 'READY' || oeeReadiness === 'ESTIMATED') {
    const product = (availabilityValue as number) * (performanceValue as number) * (qualityValue as number)
    if (!finite(product)) {
      oeeReasons.push({ code: OEE_REASON.NON_FINITE_RESULT, message: 'OEE 非有限值' })
      oeeReadiness = 'INVALID'
    } else {
      oeeValue = product
      if (product > 1) {
        oeeReasons.push({
          code: OEE_REASON.OEE_ABOVE_ONE,
          message: `OEE=${product.toFixed(4)} > 1（因子越界已各自标记；不 clamp）`,
        })
      }
      if (oeeReadiness === 'ESTIMATED') oeeUncertainty = uncertainty
    }
  }

  /* ---------------- 指标对象 ---------------- */
  const availabilityAdopted = [
    ...[...stateFactIds].map((id) => input.facts.find((fact) => fact.factId === id)).filter((fact): fact is BusinessFactEnvelope => fact !== undefined),
    ...plannedStopFacts.filter((fact) => fact.status === 'CONFIRMED'),
  ].map(adoptedFact)
  const performanceAdopted = [
    ...availabilityAdopted,
    ...segmentBuild.contextFacts.map(adoptedFact),
    ...segmentBuild.cycleFacts.map(adoptedFact),
    ...[...productionFactIds]
      .map((id) => input.facts.find((fact) => fact.factId === id))
      .filter((fact): fact is BusinessFactEnvelope => fact !== undefined)
      .map(adoptedFact),
  ]
  const qualityAdoptedEntries = qualityAdopted.map(adoptedFact)

  const metricsMeasures: OeeMeasures = {
    plannedProductionMs: planned.computable ? plannedMs : null,
    verifiedStateMs: planned.computable ? verifiedStateMs : null,
    runTimeMs,
    unverifiedMs: planned.computable ? unverifiedMs : null,
    idealProductionMs,
    productionTotalCount,
    qualityGoodCount: goodCount,
    qualityTotalCount,
    estimated,
    uncertainty,
    segmentCount: segmentBuild.segments.length,
  }

  const estimationPolicyRef: PolicyRef | null = estimated && input.estimationPolicy ? refOf(input.estimationPolicy) : null
  const availabilityDeps: MetricDependencies = {
    basisDigest,
    statePolicy: refOf(policies.state),
    downtimePolicy: refOf(policies.downtime),
    contextPolicy: null,
    cyclePolicy: null,
    approvalPolicy: null,
    estimationPolicy: estimationPolicyRef,
  }
  const performanceDeps: MetricDependencies = {
    ...availabilityDeps,
    contextPolicy: refOf(policies.context),
    cyclePolicy: refOf(policies.cycle),
    approvalPolicy: refOf(policies.approval),
  }
  const qualityDeps: MetricDependencies = {
    basisDigest,
    statePolicy: null,
    downtimePolicy: null,
    contextPolicy: null,
    cyclePolicy: null,
    approvalPolicy: null,
    estimationPolicy: null,
  }

  const availability = buildMetric({
    metricKey: 'availability',
    definitionVersion: definition.definitionVersion,
    requiredInputs: definition.metrics.availability.requiredInputs,
    equipmentId,
    window,
    contextRef: input.contextRef ?? null,
    statisticalBasis,
    dependencies: availabilityDeps,
    value: availabilityValue,
    readiness: availabilityReadiness,
    reasons: availabilityReasons,
    missingInputs: availabilityMissing,
    evidenceRefs: [...availabilityEvidence],
    adopted: availabilityAdopted,
    measures: metricsMeasures,
    evaluationAt,
    digest,
  })
  const performance = buildMetric({
    metricKey: 'performance',
    definitionVersion: definition.definitionVersion,
    requiredInputs: definition.metrics.performance.requiredInputs,
    equipmentId,
    window,
    contextRef: input.contextRef ?? (segmentBuild.segments.length === 1 ? segmentBuild.segments[0].contextFactId : null),
    statisticalBasis,
    dependencies: performanceDeps,
    value: performanceValue,
    readiness: performanceReadiness,
    reasons: performanceReasons,
    missingInputs: performanceMissing,
    evidenceRefs: [...performanceEvidence],
    adopted: performanceAdopted,
    measures: metricsMeasures,
    evaluationAt,
    digest,
  })
  const qualityMetric = buildMetric({
    metricKey: 'quality',
    definitionVersion: definition.definitionVersion,
    requiredInputs: definition.metrics.quality.requiredInputs,
    equipmentId,
    window,
    contextRef: input.contextRef ?? null,
    statisticalBasis,
    dependencies: qualityDeps,
    value: qualityValue,
    readiness: qualityReadiness,
    reasons: qualityReasons,
    missingInputs: qualityMissing,
    evidenceRefs: [...qualityEvidence],
    adopted: qualityAdoptedEntries,
    measures: { ...metricsMeasures, uncertainty: null },
    evaluationAt,
    digest,
  })
  const oeeMetric = buildMetric({
    metricKey: 'oee',
    definitionVersion: definition.definitionVersion,
    requiredInputs: definition.metrics.oee.requiredInputs,
    equipmentId,
    window,
    contextRef: performance.contextRef,
    statisticalBasis,
    dependencies: performanceDeps,
    value: oeeValue,
    readiness: oeeReadiness,
    reasons: oeeReasons,
    missingInputs: oeeMissing,
    evidenceRefs: [...availability.evidenceRefs, ...performance.evidenceRefs, ...qualityMetric.evidenceRefs],
    adopted: [
      ...availabilityAdopted,
      ...segmentBuild.contextFacts.map(adoptedFact),
      ...segmentBuild.cycleFacts.map(adoptedFact),
      ...qualityAdoptedEntries,
      ...[...productionFactIds]
        .map((id) => input.facts.find((fact) => fact.factId === id))
        .filter((fact): fact is BusinessFactEnvelope => fact !== undefined)
        .map(adoptedFact),
    ],
    measures: { ...metricsMeasures, uncertainty: oeeUncertainty, estimated: oeeReadiness === 'ESTIMATED' },
    evaluationAt,
    digest,
  })

  const oeeMetricAdopted = [
    ...availabilityAdopted,
    ...segmentBuild.contextFacts.map(adoptedFact),
    ...segmentBuild.cycleFacts.map(adoptedFact),
    ...qualityAdoptedEntries,
    ...[...productionFactIds]
      .map((id) => input.facts.find((fact) => fact.factId === id))
      .filter((fact): fact is BusinessFactEnvelope => fact !== undefined)
      .map(adoptedFact),
  ]

  /* ---------------- 快照 ---------------- */
  const usedBy = new Map<string, { fact: BusinessFactEnvelope; contentDigest: string; usedBy: MetricKey[] }>()
  const registerUsed = (entries: readonly { fact: BusinessFactEnvelope; contentDigest: string }[], metricKey: MetricKey) => {
    for (const entry of entries) {
      const key = `${entry.fact.factId}#${entry.fact.revision}`
      const existing = usedBy.get(key)
      if (existing) {
        if (!existing.usedBy.includes(metricKey)) existing.usedBy.push(metricKey)
      } else {
        usedBy.set(key, { ...entry, usedBy: [metricKey] })
      }
    }
  }
  registerUsed(availabilityAdopted, 'availability')
  registerUsed(performanceAdopted, 'performance')
  registerUsed(qualityAdoptedEntries, 'quality')
  registerUsed(oeeMetricAdopted, 'oee')

  const snapshot: MetricInputSnapshot = {
    snapshotVersion: METRIC_SNAPSHOT_VERSION,
    equipmentId,
    window,
    evaluationAt,
    definitionVersion: definition.definitionVersion,
    statisticalBasis,
    policyRefs: {
      state: policies.state ? { policyId: policies.state.policyId, version: policies.state.version } : null,
      downtime: policies.downtime ? { policyId: policies.downtime.policyId, version: policies.downtime.version } : null,
      cycle: policies.cycle ? { policyId: policies.cycle.policyId, version: policies.cycle.version } : null,
      context: policies.context ? { policyId: policies.context.policyId, version: policies.context.version } : null,
    },
    approvalPolicyRef: policies.approval ? { policyId: policies.approval.policyId, version: policies.approval.version } : null,
    estimationPolicyRef,
    basisDigest,
    occurrences: [...input.occurrences]
      .filter((occurrence) => occurrence.startAt < window.to && occurrence.endAt > window.from)
      .map((occurrence) => ({ occurrenceId: occurrence.occurrenceId, startAt: occurrence.startAt, endAt: occurrence.endAt }))
      .sort((a, b) => a.startAt - b.startAt || (a.occurrenceId < b.occurrenceId ? -1 : 1)),
    adoptedFacts: [...usedBy.values()]
      .sort((a, b) =>
        a.fact.factId === b.fact.factId ? a.fact.revision - b.fact.revision : a.fact.factId < b.fact.factId ? -1 : 1,
      )
      .map((entry) => ({
        factId: entry.fact.factId,
        revision: entry.fact.revision,
        kind: entry.fact.kind,
        status: entry.fact.status,
        contentDigest: entry.contentDigest,
        usedBy: [...entry.usedBy].sort(),
      })),
    excludedFacts: [...excludedFacts].sort((a, b) =>
      a.factId === b.factId ? a.revision - b.revision : a.factId < b.factId ? -1 : 1,
    ),
    unverifiedIntervals: [...unverifiedIntervals].sort((a, b) => a.from - b.from || a.to - b.to),
    segments: segmentBuild.segments.map((segment) => ({ ...segment })),
    plannedProduction: { computable: planned.computable, plannedProductionMs: plannedMs },
    measures: { ...metricsMeasures, uncertainty: oeeUncertainty, estimated: oeeReadiness === 'ESTIMATED' },
  }
  const snapshotDigest = digest.sha256Hex(new TextEncoder().encode(canonicalStringify(snapshot)))

  return {
    equipmentId,
    window,
    evaluationAt,
    definitionVersion: definition.definitionVersion,
    metrics: { availability, performance, quality: qualityMetric, oee: oeeMetric },
    segments: segmentBuild.segments.map((segment) => ({ ...segment })),
    diagnostics,
    basis: {
      statisticalBasis,
      runTimeDefinition:
        'Run Time = 计划生产区间内 completeness=complete 且 evaluation=ok 的 RUNNING 区间长度；UNKNOWN/缺口/陈旧/冲突不计入并使区间不可验证；计划停机已在分母扣除',
    },
    snapshot,
    snapshotDigest,
  }
}

/* ------------------------------------------------------------------ */
/* 周期候选确认契约（W4 冻结，W5 落库）                                */
/* ------------------------------------------------------------------ */

export interface CycleConfirmationMapping {
  mappingId: string
  version: string
  quantityPerCandidate: number
  unit: string
  countSlotId: string
  approvedBy: string | null
  approvedAt: number | null
}

export interface ProductionCountConfirmationInput {
  candidates: readonly CycleCandidate[]
  countWindow: Interval
  mapping: CycleConfirmationMapping | null
  confirmation: { subject: string; confirmedBy: string; confirmedAt: number; reason: string }
  /** 幂等键身份摘要（SHA-256，注入式，与 W1 一致） */
  digest: DigestProvider
}

export type ConfirmationIssueCode =
  | 'MAPPING_NOT_APPROVED'
  | 'MAPPING_INVALID'
  | 'NO_QUANTIFIED_CANDIDATES'
  | 'CANDIDATE_DUPLICATE_CONFLICT'
  | 'CANDIDATE_EQUIPMENT_MIXED'
  | 'DUTY_SEPARATION_VIOLATION'
  | 'CONFIRMATION_INCOMPLETE'
  | 'FACT_INVALID'

export interface ConfirmationIssue {
  code: ConfirmationIssueCode
  path: string
  message: string
}

export interface ProductionCountConfirmation {
  ok: boolean
  /** 概念契约：确认后生成的 **production.count 业务事实**（`r1`，无 `replacesFactId`） */
  fact: BusinessFactEnvelope | null
  issues: readonly ConfirmationIssue[]
  candidateIds: readonly string[]
  proposedQuantity: number | null
  /** 幂等身份（候选集合 + 映射身份与内容 + 确认窗口；见 `identity`） */
  idempotencyKey: string | null
  /** F03：请求幂等身份的组成证据（可审计、可独立复算） */
  identity: {
    version: string
    candidateSetDigest: string
    mappingDigest: string | null
    windowDigest: string
    /** 组合摘要（幂等键与 factId 由它派生） */
    digest: string
  } | null
  /** 语义冻结：W4 只产出事实对象，持久化与唯一约束归 W5 */
  persistence: { owner: 'W5'; applied: false }
}

/**
 * 冻结「周期候选经授权确认后成为 `production.count` 事实」的契约（决策 1 的后续语义）：
 *  - 必须存在**已批准**计数映射（批准人 + 批准时间 + 正的数量/单位/槽位）；
 *  - 只有 `countCandidate !== null` 的候选参与；正式产量 = Σ 候选 × 每候选数量（复用 W3 `candidatesToProduction`）；
 *  - 确认人必须是授权主体，且**不得是映射批准人**（approval ≠ confirmation），也不得是 `system`；
 *  - 生成事实为 `RULE_DERIVED`（数量由候选 + 已批准映射派生）、`revision=1`、`CONFIRMED`；
 *  - `evidenceRefs` 携带候选 instanceId 与映射引用，`idempotencyKey` 由候选集合摘要决定（重投幂等）；
 *  - **本函数不入库、不写账本**，返回对象交 W5 受控持久化。
 */
/**
 * 确认主体的信任策略（**版本化契约的唯一差异点**）：
 *  - `TEST_ONLY`：W4 冻结契约（`cycle-confirmation@1`）—— 仅接受显式测试主体 `test:*`；
 *  - `AUTHENTICATED`：生产契约（`cycle-confirmation@2`）—— 接受 **B3 已认证的真实主体**
 *    （USER/SERVICE），由调用方（W5-B6）保证 `confirmedBy === 认证主体` 且职责分离。
 *
 * 数量、候选去重、映射、窗口、幂等身份与职责分离规则在两种策略下**完全相同**：
 * 策略只决定"谁有资格成为确认主体"，不改变任何算术或身份公式。
 */
export type ConfirmationSubjectPolicy = 'TEST_ONLY' | 'AUTHENTICATED'

/** 生产契约版本（W5-B6 使用；旧 `cycle-confirmation@1` 保持不变） */
export const CYCLE_CONFIRMATION_VERSION_V2 = 'cycle-confirmation@2'

/** W4 冻结契约（保持原行为：仅 `test:*` 主体） */
export function buildProductionCountConfirmation(input: ProductionCountConfirmationInput): ProductionCountConfirmation {
  return buildCountConfirmation(input, 'TEST_ONLY')
}

/**
 * 生产契约 V2：与 V1 **同一实现**，仅把"确认主体策略"参数化为 `AUTHENTICATED`。
 * 旧函数、旧常量、旧 Golden 均保持不变；V2 不复制任何算术/去重/身份逻辑。
 */
export function buildProductionCountConfirmationV2(
  input: ProductionCountConfirmationInput,
  policy: ConfirmationSubjectPolicy = 'AUTHENTICATED',
): ProductionCountConfirmation {
  return buildCountConfirmation(input, policy)
}

function buildCountConfirmation(
  input: ProductionCountConfirmationInput,
  subjectPolicy: ConfirmationSubjectPolicy,
): ProductionCountConfirmation {
  const issues: ConfirmationIssue[] = []
  const push = (code: ConfirmationIssueCode, path: string, message: string) => issues.push({ code, path, message })
  const persistence = { owner: 'W5' as const, applied: false as const }

  const mapping = input.mapping
  const mappingApproved =
    mapping !== null &&
    isNonEmptyString(mapping.approvedBy) &&
    typeof mapping.approvedAt === 'number' &&
    Number.isFinite(mapping.approvedAt)
  if (!mapping) {
    push('MAPPING_NOT_APPROVED', 'mapping', '缺少计数映射：周期候选不得转为正式产量')
  } else if (!mappingApproved) {
    push('MAPPING_NOT_APPROVED', 'mapping.approvedBy', '计数映射缺少批准人/批准时间：不得据以生成正式产量')
  } else if (
    !(mapping.quantityPerCandidate > 0) ||
    !isNonEmptyString(mapping.unit) ||
    !isNonEmptyString(mapping.countSlotId) ||
    !isNonEmptyString(mapping.mappingId) ||
    !isNonEmptyString(mapping.version)
  ) {
    push('MAPPING_INVALID', 'mapping', '计数映射的数量/单位/槽位/版本必须有效')
  }

  // F03：instanceId 是候选的业务身份——重复 instanceId 不得重复累计；同键异内容必须显式冲突
  const byInstance = new Map<string, CycleCandidate>()
  for (const candidate of input.candidates) {
    const existing = byInstance.get(candidate.instanceId)
    if (!existing) {
      byInstance.set(candidate.instanceId, candidate)
      continue
    }
    if (
      existing.startAt !== candidate.startAt ||
      existing.countCandidate !== candidate.countCandidate ||
      existing.equipmentId !== candidate.equipmentId
    ) {
      push(
        'CANDIDATE_DUPLICATE_CONFLICT',
        'candidates',
        `instanceId ${candidate.instanceId} 重复且内容不一致（不得静默择一/累计）`,
      )
    }
  }
  const uniqueCandidates = [...byInstance.values()].sort((a, b) => (a.instanceId < b.instanceId ? -1 : 1))
  const quantified = uniqueCandidates.filter((candidate) => candidate.countCandidate !== null)
  if (quantified.length === 0) {
    push('NO_QUANTIFIED_CANDIDATES', 'candidates', '没有任何带计数的周期候选：不得生成正式产量')
  }
  const equipmentIds = new Set(uniqueCandidates.map((candidate) => candidate.equipmentId))
  if (equipmentIds.size > 1) {
    push('CANDIDATE_EQUIPMENT_MIXED', 'candidates.equipmentId', '候选来自多个设备：必须按设备分别确认')
  }

  if (!isNonEmptyString(input.confirmation.confirmedBy) || !Number.isFinite(input.confirmation.confirmedAt) || !isNonEmptyString(input.confirmation.reason)) {
    push('CONFIRMATION_INCOMPLETE', 'confirmation', '确认人/确认时间/理由必须齐备')
  }
  const confirmedBy = input.confirmation.confirmedBy
  const fabricated = new Set(['system', 'SYSTEM', 'root', 'admin'])
  if (fabricated.has(confirmedBy)) {
    push('DUTY_SEPARATION_VIOLATION', 'confirmation.confirmedBy', '不得用 system 冒充人工确认')
  }
  if (mapping && isNonEmptyString(mapping.approvedBy) && mapping.approvedBy === confirmedBy) {
    push('DUTY_SEPARATION_VIOLATION', 'confirmation.confirmedBy', '确认人不得与映射批准人相同（approval ≠ confirmation）')
  }
  // 主体策略（V1: TEST_ONLY / V2: AUTHENTICATED）——唯一差异点；其余规则完全共享
  if (subjectPolicy === 'TEST_ONLY') {
    if (!input.confirmation.subject.startsWith('test:')) {
      push('CONFIRMATION_INCOMPLETE', 'confirmation.subject', 'W5 前仅接受显式测试主体（test:*）')
    }
  } else {
    // 生产策略：确认主体必须与确认人一致（真实主体由 B3 authenticate() 签发，此处做一致性兜底）
    if (!isNonEmptyString(input.confirmation.confirmedBy) || input.confirmation.subject !== input.confirmation.confirmedBy) {
      push('DUTY_SEPARATION_VIOLATION', 'confirmation.subject', '生产契约要求确认主体与确认人一致（不得冒称他人）')
    }
  }

  const mapped = candidatesToProduction({
    candidates: uniqueCandidates,
    mapping: mapping ? { quantityPerCandidate: mapping.quantityPerCandidate, approvedBy: mapping.approvedBy, approvedAt: mapping.approvedAt } : null,
  })

  const candidateIds = quantified.map((candidate) => candidate.instanceId).sort()
  const sha = (value: unknown): string => input.digest.sha256Hex(new TextEncoder().encode(canonicalStringify(value)))
  const candidateSetDigest = sha({
    contract: CYCLE_CONFIRMATION_VERSION,
    equipmentId: [...equipmentIds][0] ?? '',
    candidates: quantified.map((candidate) => ({
      instanceId: candidate.instanceId,
      startAt: candidate.startAt,
      count: candidate.countCandidate,
    })),
  })
  // F03：映射身份**与内容**、确认窗口共同进入幂等身份（仅改内容/窗口也不得复用原键）
  const mappingDigest = mapping
    ? sha({
        mappingId: mapping.mappingId,
        version: mapping.version,
        quantityPerCandidate: mapping.quantityPerCandidate,
        unit: mapping.unit,
        countSlotId: mapping.countSlotId,
        approvedBy: mapping.approvedBy,
        approvedAt: mapping.approvedAt,
      })
    : null
  const windowDigest = sha({ from: input.countWindow.from, to: input.countWindow.to })
  const identityDigest = sha({
    contract: 'cycle-confirmation-identity@1',
    candidateSetDigest,
    mappingDigest,
    windowDigest,
  })
  const identity = {
    version: 'cycle-confirmation-identity@1',
    candidateSetDigest,
    mappingDigest,
    windowDigest,
    digest: identityDigest,
  }

  if (issues.length > 0 || mapped.proposedQuantity === null || !mapping) {
    return {
      ok: false,
      fact: null,
      issues,
      candidateIds,
      proposedQuantity: mapped.proposedQuantity,
      idempotencyKey: null,
      identity: null,
      persistence,
    }
  }

  const idempotencyKey = `cycle-confirm:${mapping.mappingId}@${mapping.version}:${identityDigest.slice(0, 32)}`

  const fact: BusinessFactEnvelope = {
    factId: `production-count:${idempotencyKey.slice('cycle-confirm:'.length)}`,
    kind: 'production.count',
    equipmentId: [...equipmentIds][0] as string,
    effectiveFrom: input.countWindow.from,
    effectiveTo: input.countWindow.to,
    payload: {
      quantity: mapped.proposedQuantity,
      unit: mapping.unit,
      countSlotId: mapping.countSlotId,
      fromCycleCandidate: true,
      confirmationContract: CYCLE_CONFIRMATION_VERSION,
      mappingRef: `${mapping.mappingId}@${mapping.version}`,
      candidateCount: candidateIds.length,
    },
    source: 'RULE_DERIVED' as FactSource,
    sourceRef: `cycle-confirmation:${mapping.mappingId}@${mapping.version}`,
    recordedAt: input.confirmation.confirmedAt,
    recordedBy: 'system',
    confirmedAt: input.confirmation.confirmedAt,
    confirmedBy: input.confirmation.confirmedBy,
    status: 'CONFIRMED',
    revision: 1,
    replacesFactId: null,
    reason: input.confirmation.reason,
    evidenceRefs: [...candidateIds, `mapping:${mapping.mappingId}@${mapping.version}`],
    idempotencyKey,
  }

  const validation = validateFactEnvelope(fact)
  if (!validation.ok) {
    for (const issue of validation.issues) push('FACT_INVALID', issue.path, `${issue.code}: ${issue.message}`)
    return { ok: false, fact: null, issues, candidateIds, proposedQuantity: mapped.proposedQuantity, idempotencyKey, identity, persistence }
  }

  return { ok: true, fact, issues, candidateIds, proposedQuantity: mapped.proposedQuantity, idempotencyKey, identity, persistence }
}
