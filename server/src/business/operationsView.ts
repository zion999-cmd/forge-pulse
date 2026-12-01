/**
 * P010 W5-B5（RP-01 整改后）· 只读设备运营视图服务（BusinessOperationsViewService）
 *
 * 设计依据：docs/architecture/p010-business-service.md §4.1/§4.2（服务层契约）、§3.3（事务边界）、§6（OEE 输入边界）
 *
 * 定位：在**业务事实账本（B2）** 与 **W2/W3 冻结纯函数**之间做**只读编排**，
 * 为 W5-C 的 OEE 评价提供业务输入。**不重新实现任何业务推导**：
 *   状态      → `deriveOperatingState()`（W2）
 *   停机      → `deriveDowntimeCandidates()` + `resolveDowntime()`（W2）
 *   班次/计划 → `plannedProduction()` + `detectOccurrenceOverlaps()`/`detectPlannedStopOverlaps()`（W2）
 *   生产上下文 → `resolveProductionContext()` + `dropSuperseded()`（W3）
 *   标准节拍  → `resolveIdealCycle()` + `isIdealCycleAuthorized()`（W3）
 *
 * 硬约束：
 *  - **严格只读**：只用 `BusinessFactRepository.loadWindow()`（单条 `LEFT JOIN` 语句）与 `db.readOnly()`；
 *    绝不调用 `submit/revise`，不写 `business_fact` / `business_fact_supersession` /
 *    `metric_evaluation` / `config_audit` / legacy / `process_*`；
 *  - **一次读取**：每个公共方法都只触发**一次**窗口读取（单条 SQL，事实 + supersession 同语句），
 *    随后五类视图全部**在内存中**基于同一次读取结果渲染（RP-01 F01：`describeAll()` 不再并发多查）；
 *  - **单一渲染路径**：独立视图入口与 `describeAll()` 共用同一批 `render*()` 纯渲染函数，
 *    保证"聚合结果 == 逐个调用结果"，不存在两套编排；
 *  - **确定性**：事实排序由仓储固定；视图输出的分段/区间均按时间与 ID 稳定排序；
 *  - **不伪造**：无事实 / 不满足采用条件 / 冲突 / 完整性失败分别返回可解释状态，
 *    绝不返回"看起来成功"的空结果或默认值；
 *  - **权限**：本服务是**内部可信调用**面；B7 对外暴露时必须叠加 B3 目标设备 scope 授权，
 *    不得把本服务直接作为无鉴权公网 API。
 */

import type { SqlDatabase } from '../db/database'
import {
  BusinessFactRepository,
  createNodeDigestProvider,
  type FactHistoryEntry,
  type FactStoreIssue,
} from './factRepository'
import {
  classifyOverlaps,
  type BusinessFactEnvelope,
  type ConflictPolicy,
  type FactKind,
} from '../../../src/models/operations'
import { deriveOperatingState, type TimeGap, type OperatingStateDerivation } from '../../../src/models/operations'
import { deriveDowntimeCandidates, resolveDowntime, type DowntimeResolution } from '../../../src/models/operations'
import {
  detectOccurrenceOverlaps,
  detectPlannedStopOverlaps,
  plannedProduction,
  type PlannedProductionResult,
  type PlannedStop,
  type ShiftOccurrence,
} from '../../../src/models/operations'
import {
  dropSuperseded,
  isIdealCycleAuthorized,
  resolveIdealCycle,
  resolveProductionContext,
  type IdealCycleApprovalPolicy,
  type IdealCycleResolution,
  type ProductionContextView,
} from '../../../src/models/operations'

/* ------------------------------------------------------------------ */
/* 统一契约                                                            */
/* ------------------------------------------------------------------ */

/**
 * 视图状态（B5 要求明确区分的情形）：
 *  - `AVAILABLE`        事实可用，结果确定
 *  - `NO_FACTS`         没有相关事实
 *  - `INSUFFICIENT`     有事实，但不满足采用条件（未确认/缺原因/缺批准/缺模板…）
 *  - `CONFLICT`         多条事实冲突且未裁决（保留双方证据）
 *  - `INTEGRITY_FAILED` 事实完整性校验失败（内容与固化摘要不一致、缺 supersession 元数据等）
 */
export type OperationsViewStatus = 'AVAILABLE' | 'NO_FACTS' | 'INSUFFICIENT' | 'CONFLICT' | 'INTEGRITY_FAILED'

/** 事实来源引用（可追溯：ID / revision / 状态 / 内容摘要 / 取代关系） */
export interface OperationsFactRef {
  factId: string
  revision: number
  kind: FactKind
  status: BusinessFactEnvelope['status']
  contentDigest: string
  supersededByRevision: number | null
  effectiveFrom: number
  effectiveTo: number | null
}

/**
 * 读取一致性声明：
 *  - `SINGLE_STATEMENT_SNAPSHOT`：本视图的**全部事实行与 supersession 元数据**来自
 *    **一条** `business_fact LEFT JOIN business_fact_supersession` 语句（PG READ COMMITTED 下即
 *    语句级快照；SQLite 单语句亦在同一读事务内完成）。不再存在"先查事实、再查 supersession"的第二段读。
 */
export type OperationsReadConsistency = 'SINGLE_STATEMENT_SNAPSHOT'

export interface OperationsViewBase {
  equipmentId: string
  window: { from: number; to: number }
  status: OperationsViewStatus
  /** 稳定排序的业务异常/拒绝原因（不是异常堆栈） */
  issues: readonly string[]
  /** 本视图实际使用的已确认事实（含 revision 与摘要） */
  facts: readonly OperationsFactRef[]
  /** 参与解析但**未被采纳**的事实及原因（DRAFT/REJECTED/被取代/冲突败方） */
  excluded: readonly { factId: string; revision: number; reason: string }[]
  /** 读取一致性证据（见 `OperationsReadConsistency`） */
  readConsistency: OperationsReadConsistency
  /** 单次渲染所用的读取语句数（恒为 1；供验证断言） */
  readStatementCount: number
}

export interface OperationsQuery {
  equipmentId: string
  /** 半开窗口 `[from, to)` */
  window: { from: number; to: number }
  /** 状态冲突裁决策略（未提供 → W2 按"未裁决 → UNKNOWN"处理） */
  statePolicy?: ConflictPolicy | null
  /** 停机冲突裁决策略 */
  downtimePolicy?: ConflictPolicy | null
  /** 生产上下文冲突裁决策略 */
  contextPolicy?: ConflictPolicy | null
  /** 标准节拍版本冲突策略 */
  cyclePolicy?: ConflictPolicy | null
  /** 标准节拍批准策略（决策 2：来源绑定 + 业务批准） */
  cycleApprovalPolicy?: IdealCycleApprovalPolicy | null
  /** 采集缺口（来自采集侧诊断，不由本服务臆造） */
  gaps?: readonly TimeGap[]
}

/* ---------------- 视图 DTO ---------------- */

export interface OperatingStateView extends OperationsViewBase {
  intervals: readonly {
    startAt: number
    endAt: number | null
    state: string
    source: string
    completeness: string
    evaluation: string
    factIds: readonly string[]
    reason: string
  }[]
  unresolved: readonly { startAt: number; endAt: number; factIds: readonly string[]; reason: string }[]
  diagnostics: readonly { code: string; at: number; message: string }[]
  /** RUNNING 区间总时长（仅统计 `complete` + `ok` 的区间；不含任何估算） */
  verifiedRunningMs: number
  /** 不可验证区间（UNKNOWN/缺口/陈旧/冲突），下游不得当作运行时间 */
  unverifiedIntervals: readonly { from: number; to: number }[]
}

/**
 * 停机原因引用追踪（RP-01 F03）
 *
 * W2 语义：`reasonRef` 是**已确认停机事实内容中的不可变显式引用**（历史合法引用，永不改写）。
 * 本服务额外提供**原因事实版本**追踪，必须区分：
 *  - `current`      ：该引用对应的**当前有效**原因版本（同为 `CONFIRMED` 且**未被取代**，且唯一）；
 *  - `historical`   ：匹配到的全部版本（含**已被取代**的历史版本），仅用于可追溯，**不得**当作当前有效原因；
 *  - `status`       ：`CURRENT`（有唯一当前版本）／`SUPERSEDED_ONLY`（只有历史版本，元数据过期）／
 *                     `AMBIGUOUS`（多个当前版本并存，需人工裁决）／`NOT_FOUND`（窗口内没有对应原因事实）。
 */
export interface DowntimeReasonTrace {
  reasonRef: string
  historical: readonly OperationsFactRef[]
  current: OperationsFactRef | null
  status: 'CURRENT' | 'SUPERSEDED_ONLY' | 'AMBIGUOUS' | 'NOT_FOUND'
}

export interface DowntimeView extends OperationsViewBase {
  /** 由状态派生的**候选**停机（恒为未确认，绝不自动升级） */
  candidates: readonly {
    startAt: number
    endAt: number | null
    state: string
    durationMs: number
    confirmed: false
    factIds: readonly string[]
    note: string
  }[]
  confirmed: readonly {
    startAt: number
    endAt: number | null
    reasonRef: string | null
    lossCategory: string
    factIds: readonly string[]
    confirmedBy: string
    confirmedAt: number
    status: 'CONFIRMED'
    /** 原因事实的**历史显式引用**（含被取代版本；当前有效版本见 `reasonTrace.current`） */
    reasonFactRefs: readonly OperationsFactRef[]
    /** 原因版本追踪（F03：历史合法引用 vs 当前有效原因） */
    reasonTrace: DowntimeReasonTrace | null
  }[]
  conflicts: readonly { from: number; to: number; stateFactIds: readonly string[]; downtimeFactIds: readonly string[]; reason: string }[]
  unresolved: readonly { factIds: readonly string[]; reason: string }[]
  diagnostics: readonly { code: string; at: number; message: string }[]
  /** 视图中原因元数据的完整性（F03）：OK / DEGRADED（仅历史或被取代版本）/ CONFLICT（多个当前版本） */
  reasonIntegrity: 'OK' | 'DEGRADED' | 'CONFLICT'
}

export interface ShiftView extends OperationsViewBase {
  occurrences: readonly ShiftOccurrence[]
  plannedStops: readonly (PlannedStop & { factRef: OperationsFactRef | null })[]
  overlapDiagnostics: readonly { code: 'SHIFT_OVERLAP' | 'PLANNED_STOP_OVERLAP'; message: string }[]
  plannedProduction: PlannedProductionResult
  /** 仅声明模板、缺少已物化 occurrence 时的说明（不得自行按当前时区展开） */
  templatesWithoutOccurrence: readonly { factId: string; templateId: string; reason: string }[]
}

export interface ProductionContextSegment {
  from: number
  to: number
  /** 解析结果（互斥/冲突时为 null，并带原因） */
  context: Pick<ProductionContextView, 'contextId' | 'productRef' | 'workOrderRef' | 'source'> | null
  reason: string | null
  conflicts: readonly { factIds: readonly string[]; reason: string }[]
}

export interface ProductionContextViewResult extends OperationsViewBase {
  segments: readonly ProductionContextSegment[]
  /** 窗口内是否存在未裁决的上下文冲突 */
  hasConflict: boolean
}

export interface IdealCycleSegment {
  from: number
  to: number
  productRef: string
  standardId: string | null
  idealCycleMs: number | null
  unit: string | null
  moldRef: string | null
  approval: IdealCycleResolution['standard'] extends null ? null : { policyId: string; version: string; source: string; sourceRef: string; approvalRef: string; approvedBy: string } | null
  reason: string | null
  conflicts: readonly { factIds: readonly string[]; reason: string }[]
  status: Extract<OperationsViewStatus, 'AVAILABLE' | 'INSUFFICIENT' | 'CONFLICT' | 'NO_FACTS'>
}

export interface IdealCycleView extends OperationsViewBase {
  segments: readonly IdealCycleSegment[]
}

export interface OperationsViewsBundle {
  operatingState: OperatingStateView
  downtime: DowntimeView
  shifts: ShiftView
  productionContext: ProductionContextViewResult
  idealCycle: IdealCycleView
  /** 聚合一致性证据：五类视图共用**同一次**窗口读取（语句数恒为 1） */
  readStatementCount: number
  readConsistency: OperationsReadConsistency
}

/* ------------------------------------------------------------------ */
/* 视图 → 需要的业务事实种类（单一来源，聚合读取用其并集）              */
/* ------------------------------------------------------------------ */

const VIEW_KINDS = {
  operatingState: ['operating.state'],
  downtime: ['operating.state', 'downtime.event', 'downtime.reason'],
  shifts: ['shift.template', 'shift.occurrence', 'planned.stop'],
  productionContext: ['production.context'],
  idealCycle: ['production.context', 'ideal.cycle'],
} as const satisfies Record<string, readonly FactKind[]>

/** 聚合读取的 kind 并集（顺序固定，保证 SQL 参数确定） */
export const OPERATIONS_VIEW_KINDS: readonly FactKind[] = [
  'operating.state',
  'downtime.event',
  'downtime.reason',
  'shift.template',
  'shift.occurrence',
  'planned.stop',
  'production.context',
  'ideal.cycle',
]

/** 一次窗口读取的结果（公共入参：五类渲染器共享同一份） */
type WindowLoad = { ok: true; entries: FactHistoryEntry[] } | { ok: false; entries: []; issues: readonly FactStoreIssue[] }

interface ViewFacts {
  facts: BusinessFactEnvelope[]
  adopted: FactHistoryEntry[]
  excluded: { factId: string; revision: number; reason: string }[]
}

/* ------------------------------------------------------------------ */
/* 服务                                                                */
/* ------------------------------------------------------------------ */

export class BusinessOperationsViewService {
  private readonly facts: BusinessFactRepository

  constructor(deps: { facts?: BusinessFactRepository } = {}) {
    this.facts = deps.facts ?? new BusinessFactRepository(createNodeDigestProvider())
  }

  /* ---------------- 内部：单次读取 ---------------- */

  private async load(db: SqlDatabase, query: OperationsQuery, kinds: readonly FactKind[]): Promise<WindowLoad> {
    const loaded = await this.facts.loadWindow(db, { equipmentId: query.equipmentId, window: query.window, kinds })
    if (!loaded.ok) return { ok: false, entries: [], issues: loaded.issues }
    return { ok: true, entries: loaded.entries }
  }

  /** 事实引用（稳定排序：时间 → factId → revision） */
  private refsOf(entries: readonly FactHistoryEntry[]): OperationsFactRef[] {
    return [...entries]
      .sort((a, b) =>
        a.fact.effectiveFrom === b.fact.effectiveFrom
          ? a.fact.factId === b.fact.factId
            ? a.fact.revision - b.fact.revision
            : a.fact.factId < b.fact.factId
              ? -1
              : 1
          : a.fact.effectiveFrom - b.fact.effectiveFrom,
      )
      .map((entry) => ({
        factId: entry.fact.factId,
        revision: entry.fact.revision,
        kind: entry.fact.kind,
        status: entry.fact.status,
        contentDigest: entry.contentDigest,
        supersededByRevision: entry.supersededByRevision,
        effectiveFrom: entry.fact.effectiveFrom,
        effectiveTo: entry.fact.effectiveTo,
      }))
  }

  /** 裁剪到本节视图所需 kind，再按**权威规则**做采纳/排除（DRAFT、REJECTED、被取代者一律排除并留痕） */
  private prepare(entries: readonly FactHistoryEntry[], kinds: readonly FactKind[]): ViewFacts {
    const relevant = entries.filter((entry) => kinds.includes(entry.fact.kind))
    const excluded: { factId: string; revision: number; reason: string }[] = []
    const adopted: FactHistoryEntry[] = []
    for (const entry of relevant) {
      if (entry.fact.status !== 'CONFIRMED') {
        excluded.push({ factId: entry.fact.factId, revision: entry.fact.revision, reason: `状态 ${entry.fact.status} 不参与视图采纳` })
        continue
      }
      if (entry.supersededByRevision !== null) {
        excluded.push({ factId: entry.fact.factId, revision: entry.fact.revision, reason: `已被 r${entry.supersededByRevision} 取代` })
        continue
      }
      adopted.push(entry)
    }
    // dropSuperseded 作为二次保险（W3 冻结语义）：同链只保留链尾
    const facts = dropSuperseded(adopted.map((entry) => entry.fact))
    const keptIds = new Set(facts.map((fact) => fact.factId))
    for (const entry of adopted) {
      if (!keptIds.has(entry.fact.factId)) {
        excluded.push({ factId: entry.fact.factId, revision: entry.fact.revision, reason: '被同链更高 revision 取代' })
      }
    }
    return { facts, adopted: adopted.filter((entry) => keptIds.has(entry.fact.factId)), excluded }
  }

  private base(
    query: OperationsQuery,
    status: OperationsViewStatus,
    issues: readonly string[],
    adopted: readonly FactHistoryEntry[],
    excluded: readonly { factId: string; revision: number; reason: string }[],
  ): OperationsViewBase {
    return {
      equipmentId: query.equipmentId,
      window: { from: query.window.from, to: query.window.to },
      status,
      issues: [...issues],
      facts: this.refsOf(adopted),
      excluded: [...excluded],
      readConsistency: 'SINGLE_STATEMENT_SNAPSHOT',
      readStatementCount: 1,
    }
  }

  private integrityIssues(issues: readonly FactStoreIssue[]): string[] {
    return issues.map((issue) => `${issue.code}@${issue.path}: ${issue.message}`)
  }

  /* ---------------- 渲染：运行状态（W2） ---------------- */

  private renderOperatingState(query: OperationsQuery, loaded: WindowLoad, deps: { staleAfterMs?: number } = {}): OperatingStateView {
    const empty: Omit<OperatingStateView, keyof OperationsViewBase> = {
      intervals: [],
      unresolved: [],
      diagnostics: [],
      verifiedRunningMs: 0,
      unverifiedIntervals: [],
    }
    if (!loaded.ok) {
      return { ...this.base(query, 'INTEGRITY_FAILED', this.integrityIssues(loaded.issues), [], []), ...empty }
    }
    const { facts, adopted, excluded } = this.prepare(loaded.entries, VIEW_KINDS.operatingState)
    if (facts.length === 0) {
      return {
        ...this.base(query, 'NO_FACTS', ['窗口内没有已确认且未被取代的 operating.state 事实'], adopted, excluded),
        ...empty,
      }
    }
    const derivation: OperatingStateDerivation = deriveOperatingState({
      equipmentId: query.equipmentId,
      window: query.window,
      facts,
      policy: query.statePolicy ?? null,
      gaps: query.gaps ?? [],
      staleAfterMs: deps.staleAfterMs,
    })
    const trusted = derivation.intervals.filter(
      (interval) => interval.completeness === 'complete' && interval.evaluation === 'ok',
    )
    const verifiedRunningMs = trusted
      .filter((interval) => interval.state === 'RUNNING')
      .reduce((sum, interval) => sum + ((interval.endAt ?? query.window.to) - interval.startAt), 0)
    const unverifiedIntervals = derivation.intervals
      .filter((interval) => !(interval.completeness === 'complete' && interval.evaluation === 'ok'))
      .map((interval) => ({ from: interval.startAt, to: interval.endAt ?? query.window.to }))
    const issues: string[] = []
    if (derivation.unresolved.length > 0) issues.push(`${derivation.unresolved.length} 个区间状态来源冲突未裁决 → UNKNOWN`)
    if (unverifiedIntervals.length > 0) issues.push(`${unverifiedIntervals.length} 个区间不可验证（不得计入运行时间）`)
    const status: OperationsViewStatus =
      derivation.unresolved.length > 0 ? 'CONFLICT' : unverifiedIntervals.length > 0 ? 'INSUFFICIENT' : 'AVAILABLE'
    return {
      ...this.base(query, status, issues, adopted, excluded),
      intervals: derivation.intervals.map((interval) => ({
        startAt: interval.startAt,
        endAt: interval.endAt,
        state: interval.state,
        source: interval.source,
        completeness: interval.completeness,
        evaluation: interval.evaluation,
        factIds: interval.factIds,
        reason: interval.reason,
      })),
      unresolved: derivation.unresolved.map((entry) => ({
        startAt: entry.startAt,
        endAt: entry.endAt,
        factIds: entry.factIds,
        reason: entry.reason,
      })),
      diagnostics: derivation.diagnostics.map((entry) => ({ code: entry.code, at: entry.at, message: entry.message })),
      verifiedRunningMs,
      unverifiedIntervals,
    }
  }

  /* ---------------- 渲染：停机（W2 + F03 原因版本追踪） ---------------- */

  /**
   * 原因引用解析（F03）：
   *  - **只按 W2 冻结语义**：停机事实的 `payload.reasonRef` 是不可变显式引用，服务不去改写它；
   *  - 匹配 `downtime.reason` 事实（`payload.reasonCode` / `payload.reasonId` / `factId` 命中），
   *    并保留**全部**匹配版本（含被取代者）作为历史可追溯；
   *  - `current` 仅在"同为 CONFIRMED 且**未被取代**、且唯一"时给出；
   *    只有历史版本 → `SUPERSEDED_ONLY`（不得当作当前有效原因），多版本并存 → `AMBIGUOUS`（需人工裁决）。
   */
  private reasonTraceOf(reasonRef: string | null, entries: readonly FactHistoryEntry[]): DowntimeReasonTrace | null {
    if (!reasonRef) return null
    const matched = entries
      .filter((entry) => entry.fact.kind === 'downtime.reason' && entry.fact.status === 'CONFIRMED')
      .filter((entry) => {
        const payload = entry.fact.payload as Record<string, unknown>
        return payload.reasonCode === reasonRef || payload.reasonId === reasonRef || entry.fact.factId === reasonRef
      })
    const historical = this.refsOf(matched)
    const currentEntries = matched.filter((entry) => entry.supersededByRevision === null)
    if (currentEntries.length > 1) {
      return { reasonRef, historical, current: null, status: 'AMBIGUOUS' }
    }
    if (currentEntries.length === 1) {
      return { reasonRef, historical, current: this.refsOf(currentEntries)[0], status: 'CURRENT' }
    }
    return { reasonRef, historical, current: null, status: matched.length > 0 ? 'SUPERSEDED_ONLY' : 'NOT_FOUND' }
  }

  private renderDowntime(query: OperationsQuery, loaded: WindowLoad): DowntimeView {
    const empty: Omit<DowntimeView, keyof OperationsViewBase> = {
      candidates: [],
      confirmed: [],
      conflicts: [],
      unresolved: [],
      diagnostics: [],
      reasonIntegrity: 'OK',
    }
    if (!loaded.ok) {
      return { ...this.base(query, 'INTEGRITY_FAILED', this.integrityIssues(loaded.issues), [], []), ...empty }
    }
    const { facts, adopted, excluded } = this.prepare(loaded.entries, VIEW_KINDS.downtime)
    const stateDerivation = deriveOperatingState({
      equipmentId: query.equipmentId,
      window: query.window,
      facts,
      policy: query.statePolicy ?? null,
      gaps: query.gaps ?? [],
    })
    const candidates = deriveDowntimeCandidates(stateDerivation.intervals)
    const resolution: DowntimeResolution = resolveDowntime({
      equipmentId: query.equipmentId,
      candidates,
      facts,
      stateIntervals: stateDerivation.intervals,
      policy: query.downtimePolicy ?? null,
      window: query.window,
    })
    if (facts.length === 0 && candidates.length === 0) {
      return {
        ...this.base(query, 'NO_FACTS', ['窗口内没有已确认的状态/停机事实（不得把空白时间判定为停机）'], adopted, excluded),
        ...empty,
      }
    }
    const confirmed = resolution.confirmed.map((entry) => {
      const trace = this.reasonTraceOf(entry.reasonRef, loaded.entries)
      return {
        startAt: entry.startAt,
        endAt: entry.endAt,
        reasonRef: entry.reasonRef,
        lossCategory: entry.lossCategory,
        factIds: entry.factIds,
        confirmedBy: entry.confirmedBy,
        confirmedAt: entry.confirmedAt,
        status: 'CONFIRMED' as const,
        reasonFactRefs: trace?.historical ?? [],
        reasonTrace: trace,
      }
    })
    const ambiguous = confirmed.filter((entry) => entry.reasonTrace?.status === 'AMBIGUOUS')
    const stale = confirmed.filter(
      (entry) => entry.reasonTrace?.status === 'SUPERSEDED_ONLY' || entry.reasonTrace?.status === 'NOT_FOUND',
    )
    const reasonIntegrity: 'OK' | 'DEGRADED' | 'CONFLICT' =
      ambiguous.length > 0 ? 'CONFLICT' : stale.length > 0 ? 'DEGRADED' : 'OK'
    const issues: string[] = []
    if (resolution.unresolved.length > 0) issues.push(`${resolution.unresolved.length} 组停机事实重叠且未裁决`)
    if (resolution.conflicts.length > 0) issues.push(`${resolution.conflicts.length} 处停机与 RUNNING 状态冲突（保留双方证据）`)
    const missingReason = resolution.confirmed.filter((entry) => entry.reasonRef === null)
    if (missingReason.length > 0) issues.push(`${missingReason.length} 条已确认停机缺原因（保持 UNKNOWN，不自动归为故障）`)
    if (ambiguous.length > 0) issues.push(`${ambiguous.length} 条停机的原因存在多个当前有效版本（需人工裁决，不得择一）`)
    if (stale.length > 0) {
      issues.push(`${stale.length} 条停机仅有历史/缺失的原因版本（保留历史显式引用，不得当作当前有效原因）`)
    }
    const status: OperationsViewStatus =
      resolution.unresolved.length > 0 || resolution.conflicts.length > 0 || ambiguous.length > 0
        ? 'CONFLICT'
        : resolution.confirmed.length === 0 && candidates.length === 0
          ? 'NO_FACTS'
          : missingReason.length > 0 || stale.length > 0
            ? 'INSUFFICIENT'
            : 'AVAILABLE'
    return {
      ...this.base(query, status, issues, adopted, excluded),
      candidates: candidates.map((candidate) => ({
        startAt: candidate.startAt,
        endAt: candidate.endAt,
        state: candidate.state,
        durationMs: candidate.durationMs,
        confirmed: false as const,
        factIds: candidate.factIds,
        note: candidate.note,
      })),
      confirmed,
      conflicts: resolution.conflicts.map((conflict) => ({
        from: conflict.from,
        to: conflict.to,
        stateFactIds: conflict.stateFactIds,
        downtimeFactIds: conflict.downtimeFactIds,
        reason: conflict.reason,
      })),
      unresolved: resolution.unresolved.map((entry) => ({ factIds: entry.factIds, reason: entry.reason })),
      diagnostics: resolution.diagnostics.map((entry) => ({ code: entry.code, at: entry.at, message: entry.message })),
      reasonIntegrity,
    }
  }

  /* ---------------- 渲染：班次（W2） ---------------- */

  private renderShifts(query: OperationsQuery, loaded: WindowLoad): ShiftView {
    const emptyPlanned: PlannedProductionResult = {
      computable: false,
      plannedProductionMs: 0,
      segments: [],
      excluded: { breaks: [], plannedStops: [] },
      diagnostics: [{ code: 'NO_OCCURRENCE', at: query.window.from, message: '窗口内没有已物化班次 occurrence' }],
    }
    if (!loaded.ok) {
      return {
        ...this.base(query, 'INTEGRITY_FAILED', this.integrityIssues(loaded.issues), [], []),
        occurrences: [],
        plannedStops: [],
        overlapDiagnostics: [],
        plannedProduction: emptyPlanned,
        templatesWithoutOccurrence: [],
      }
    }
    const { adopted, excluded } = this.prepare(loaded.entries, VIEW_KINDS.shifts)
    // 已物化 occurrence：payload 必须自带绝对时间（不按当前时区推导）
    const occurrenceEntries = adopted.filter((entry) => entry.fact.kind === 'shift.occurrence')
    const occurrences: ShiftOccurrence[] = []
    const issues: string[] = []
    for (const entry of occurrenceEntries) {
      const payload = entry.fact.payload as Record<string, unknown>
      const startAt = Number.isFinite(payload.startAt) ? Number(payload.startAt) : entry.fact.effectiveFrom
      const endAt = Number.isFinite(payload.endAt) ? Number(payload.endAt) : Number(entry.fact.effectiveTo)
      if (!Number.isFinite(startAt) || !Number.isFinite(endAt) || endAt <= startAt) {
        issues.push(`occurrence ${entry.fact.factId} 的绝对区间非法（不得按当前时区推导）`)
        continue
      }
      const breaks = Array.isArray(payload.breaks)
        ? (payload.breaks as { from: number; to: number; label?: string }[]).map((item) => ({
            from: Number(item.from),
            to: Number(item.to),
            label: String(item.label ?? ''),
          }))
        : []
      occurrences.push({
        occurrenceId: entry.fact.factId,
        templateId: String(payload.templateId ?? ''),
        scopeId: query.equipmentId,
        startAt,
        endAt,
        breaks,
        invalidBreaks: Array.isArray(payload.invalidBreaks) ? (payload.invalidBreaks as ShiftOccurrence['invalidBreaks']) : [],
        crossesMidnight: payload.crossesMidnight === true,
      })
    }
    const plannedStopFacts = adopted.filter((entry) => entry.fact.kind === 'planned.stop')
    const plannedStops: (PlannedStop & { factRef: OperationsFactRef | null })[] = plannedStopFacts.map((entry) => {
      const payload = entry.fact.payload as Record<string, unknown>
      return {
        stopId: entry.fact.factId,
        scopeId: query.equipmentId,
        fromAt: entry.fact.effectiveFrom,
        toAt: entry.fact.effectiveTo ?? query.window.to,
        reasonRef: typeof payload.reasonRef === 'string' ? payload.reasonRef : null,
        confirmed: true,
        factRef: this.refsOf([entry])[0] ?? null,
      }
    })
    const templatesWithoutOccurrence = adopted
      .filter((entry) => entry.fact.kind === 'shift.template')
      .filter((entry) => !occurrences.some((occurrence) => occurrence.templateId === String((entry.fact.payload as Record<string, unknown>).templateId ?? '')))
      .map((entry) => ({
        factId: entry.fact.factId,
        templateId: String((entry.fact.payload as Record<string, unknown>).templateId ?? ''),
        reason: '只有模板事实、缺少已物化的 shift.occurrence：不得按服务器当前时区自动展开',
      }))
    const overlapDiagnostics: { code: 'SHIFT_OVERLAP' | 'PLANNED_STOP_OVERLAP'; message: string }[] = []
    for (const overlap of detectOccurrenceOverlaps(occurrences)) {
      overlapDiagnostics.push({ code: 'SHIFT_OVERLAP', message: overlap.reason })
    }
    for (const overlap of detectPlannedStopOverlaps(plannedStops)) {
      overlapDiagnostics.push({ code: 'PLANNED_STOP_OVERLAP', message: overlap.reason })
    }
    const planned =
      occurrences.length === 0
        ? emptyPlanned
        : plannedProduction({ window: query.window, occurrences, plannedStops, scopeId: query.equipmentId })
    if (templatesWithoutOccurrence.length > 0) issues.push(`${templatesWithoutOccurrence.length} 个班次模板缺少已物化 occurrence`)
    if (overlapDiagnostics.length > 0) issues.push(`${overlapDiagnostics.length} 处班次/计划停机重叠（已显式报告）`)
    const status: OperationsViewStatus =
      occurrences.length === 0
        ? 'NO_FACTS'
        : overlapDiagnostics.length > 0 || !planned.computable
          ? 'CONFLICT'
          : 'AVAILABLE'
    return {
      ...this.base(query, status, issues, adopted, excluded),
      occurrences,
      plannedStops,
      overlapDiagnostics,
      plannedProduction: planned,
      templatesWithoutOccurrence,
    }
  }

  /* ---------------- 渲染：生产上下文（W3） ---------------- */

  private renderProductionContext(query: OperationsQuery, loaded: WindowLoad): ProductionContextViewResult {
    if (!loaded.ok) {
      return {
        ...this.base(query, 'INTEGRITY_FAILED', this.integrityIssues(loaded.issues), [], []),
        segments: [],
        hasConflict: false,
      }
    }
    const { facts, adopted, excluded } = this.prepare(loaded.entries, VIEW_KINDS.productionContext)
    if (facts.length === 0) {
      return {
        ...this.base(query, 'NO_FACTS', ['窗口内没有已确认且未被取代的 production.context 事实（不得填默认产品/工单）'], adopted, excluded),
        segments: [],
        hasConflict: false,
      }
    }
    // 分段刻度：窗口端点 + 各上下文事实端点（裁剪到窗口），保证确定性
    const boundaries = new Set<number>([query.window.from, query.window.to])
    for (const fact of facts) {
      const from = Math.max(fact.effectiveFrom, query.window.from)
      const to = Math.min(fact.effectiveTo ?? query.window.to, query.window.to)
      if (to > from) {
        boundaries.add(from)
        boundaries.add(to)
      }
    }
    const points = [...boundaries].sort((a, b) => a - b)
    const segments: ProductionContextSegment[] = []
    let hasConflict = false
    for (let index = 0; index < points.length - 1; index += 1) {
      const from = points[index]
      const to = points[index + 1]
      if (to <= from) continue
      const resolution = resolveProductionContext({
        equipmentId: query.equipmentId,
        at: from,
        facts,
        policy: query.contextPolicy ?? null,
      })
      if (resolution.context === null) {
        const missing = /没有已确认的生产上下文/.test(resolution.reason ?? '')
        if (!missing) hasConflict = true
        segments.push({
          from,
          to,
          context: null,
          reason: resolution.reason,
          conflicts: resolution.conflicts.map((conflict) => ({ factIds: conflict.factIds, reason: conflict.reason })),
        })
        continue
      }
      segments.push({
        from,
        to,
        context: {
          contextId: resolution.context.contextId,
          productRef: resolution.context.productRef,
          workOrderRef: resolution.context.workOrderRef,
          source: resolution.context.source,
        },
        reason: null,
        conflicts: [],
      })
    }
    const status: OperationsViewStatus = hasConflict
      ? 'CONFLICT'
      : segments.length > 0 && segments.every((segment) => segment.context !== null)
        ? 'AVAILABLE'
        : 'INSUFFICIENT'
    return {
      ...this.base(query, hasConflict ? 'CONFLICT' : status, hasConflict ? ['窗口内存在互斥/未裁决的生产上下文（保留双方证据）'] : [], adopted, excluded),
      segments,
      hasConflict,
    }
  }

  /* ---------------- 渲染：标准节拍（W3） ---------------- */

  private renderIdealCycle(query: OperationsQuery, loaded: WindowLoad): IdealCycleView {
    if (!loaded.ok) {
      return { ...this.base(query, 'INTEGRITY_FAILED', this.integrityIssues(loaded.issues), [], []), segments: [] }
    }
    const { facts, adopted, excluded } = this.prepare(loaded.entries, VIEW_KINDS.idealCycle)
    const contextFacts = facts.filter((fact) => fact.kind === 'production.context')
    if (contextFacts.length === 0) {
      return {
        ...this.base(query, 'NO_FACTS', ['窗口内没有生产上下文：标准节拍无法与产品匹配（不得套用任意节拍）'], adopted, excluded),
        segments: [],
      }
    }
    // 分段：窗口端点 + 上下文端点 + 已授权节拍端点（版本切换必须分段）
    const boundaries = new Set<number>([query.window.from, query.window.to])
    for (const fact of facts) {
      const from = Math.max(fact.effectiveFrom, query.window.from)
      const to = Math.min(fact.effectiveTo ?? query.window.to, query.window.to)
      if (to > from) {
        boundaries.add(from)
        boundaries.add(to)
      }
    }
    for (const fact of facts.filter((item) => item.kind === 'ideal.cycle')) {
      if (!isIdealCycleAuthorized(fact, query.cycleApprovalPolicy ?? null)) continue
      const from = Math.max(fact.effectiveFrom, query.window.from)
      const to = Math.min(fact.effectiveTo ?? query.window.to, query.window.to)
      if (to > from) {
        boundaries.add(from)
        boundaries.add(to)
      }
    }
    const points = [...boundaries].sort((a, b) => a - b)
    const segments: IdealCycleSegment[] = []
    for (let index = 0; index < points.length - 1; index += 1) {
      const from = points[index]
      const to = points[index + 1]
      if (to <= from) continue
      const context = resolveProductionContext({
        equipmentId: query.equipmentId,
        at: from,
        facts,
        policy: query.contextPolicy ?? null,
      })
      if (context.context === null) {
        segments.push({
          from,
          to,
          productRef: '',
          standardId: null,
          idealCycleMs: null,
          unit: null,
          moldRef: null,
          approval: null,
          reason: `生产上下文不可用：${context.reason ?? ''}`,
          conflicts: context.conflicts.map((conflict) => ({ factIds: conflict.factIds, reason: conflict.reason })),
          status: /没有已确认的生产上下文/.test(context.reason ?? '') ? 'NO_FACTS' : 'CONFLICT',
        })
        continue
      }
      const resolution = resolveIdealCycle({
        equipmentId: query.equipmentId,
        productRef: context.context.productRef,
        at: from,
        facts,
        policy: query.cyclePolicy ?? null,
        approvalPolicy: query.cycleApprovalPolicy ?? null,
      })
      if (resolution.standard === null) {
        const unauthorized = /批准来源|授权|绑定|职责分离/.test(resolution.reason ?? '')
        segments.push({
          from,
          to,
          productRef: context.context.productRef,
          standardId: null,
          idealCycleMs: null,
          unit: null,
          moldRef: null,
          approval: null,
          reason: resolution.reason,
          conflicts: resolution.conflicts.map((conflict) => ({ factIds: conflict.factIds, reason: conflict.reason })),
          status: resolution.conflicts.length > 0 ? 'CONFLICT' : unauthorized ? 'INSUFFICIENT' : 'NO_FACTS',
        })
        continue
      }
      const standard = resolution.standard
      segments.push({
        from,
        to,
        productRef: context.context.productRef,
        standardId: standard.standardId,
        idealCycleMs: standard.idealCycleMs,
        unit: standard.unit,
        moldRef: standard.moldRef,
        approval: {
          policyId: standard.approval.policyId,
          version: standard.approval.version,
          source: standard.approval.source,
          sourceRef: standard.approval.sourceRef,
          approvalRef: standard.approval.approvalRef,
          approvedBy: standard.approval.approvedBy,
        },
        reason: null,
        conflicts: [],
        status: 'AVAILABLE',
      })
    }
    const issues: string[] = []
    const anyConflict = segments.some((segment) => segment.status === 'CONFLICT')
    const anyInsufficient = segments.some((segment) => segment.status === 'INSUFFICIENT' || segment.status === 'NO_FACTS')
    if (anyConflict) issues.push('存在未裁决的节拍/上下文冲突（保留证据）')
    if (anyInsufficient) issues.push('存在未批准/缺失/错配的节拍分段（不得直接认定其有效）')
    const status: OperationsViewStatus = anyConflict ? 'CONFLICT' : anyInsufficient ? 'INSUFFICIENT' : 'AVAILABLE'
    return { ...this.base(query, status, issues, adopted, excluded), segments }
  }

  /* ---------------- 公共入口：五类独立视图（各 1 次读取） ---------------- */

  async operatingState(
    db: SqlDatabase,
    query: OperationsQuery,
    deps: { staleAfterMs?: number } = {},
  ): Promise<OperatingStateView> {
    return db.readOnly(async (ro) => this.renderOperatingState(query, await this.load(ro, query, VIEW_KINDS.operatingState), deps))
  }

  async downtime(db: SqlDatabase, query: OperationsQuery): Promise<DowntimeView> {
    return db.readOnly(async (ro) => this.renderDowntime(query, await this.load(ro, query, VIEW_KINDS.downtime)))
  }

  async shifts(db: SqlDatabase, query: OperationsQuery): Promise<ShiftView> {
    return db.readOnly(async (ro) => this.renderShifts(query, await this.load(ro, query, VIEW_KINDS.shifts)))
  }

  async productionContext(db: SqlDatabase, query: OperationsQuery): Promise<ProductionContextViewResult> {
    return db.readOnly(async (ro) => this.renderProductionContext(query, await this.load(ro, query, VIEW_KINDS.productionContext)))
  }

  async idealCycle(db: SqlDatabase, query: OperationsQuery): Promise<IdealCycleView> {
    return db.readOnly(async (ro) => this.renderIdealCycle(query, await this.load(ro, query, VIEW_KINDS.idealCycle)))
  }

  /**
   * **聚合视图（RP-01 F01）**：**只读取一次**覆盖五类视图所需 kind 的完整事实集合
   * （单条 `LEFT JOIN` 语句，事实 + supersession 同语句），随后五类视图全部在**内存中**
   * 基于**同一份已完成完整性校验的事实集合**渲染，**不再**各自查询数据库，
   * 因此单次 `describeAll()` 不可能混用新旧 revision。
   *
   * 语义与逐视图调用完全一致：`describeAll()` 的每个成员与对应独立方法在相同输入下等价
   * （同一 `render*()` 路径 + 同一 kind 裁剪），差异仅在读取次数。
   */
  async describeAll(
    db: SqlDatabase,
    query: OperationsQuery,
    deps: { staleAfterMs?: number } = {},
  ): Promise<OperationsViewsBundle> {
    return db.readOnly(async (ro) => {
      const loaded = await this.load(ro, query, OPERATIONS_VIEW_KINDS)
      return {
        operatingState: this.renderOperatingState(query, loaded, deps),
        downtime: this.renderDowntime(query, loaded),
        shifts: this.renderShifts(query, loaded),
        productionContext: this.renderProductionContext(query, loaded),
        idealCycle: this.renderIdealCycle(query, loaded),
        readStatementCount: 1,
        readConsistency: 'SINGLE_STATEMENT_SNAPSHOT',
      }
    })
  }
}

/** 供 B7/B5 使用：枚举导出（避免调用方硬编码字符串） */
export const OPERATIONS_VIEW_STATUS = {
  available: 'AVAILABLE',
  noFacts: 'NO_FACTS',
  insufficient: 'INSUFFICIENT',
  conflict: 'CONFLICT',
  integrityFailed: 'INTEGRITY_FAILED',
} as const satisfies Record<string, OperationsViewStatus>

/** 冲突分类再导出（供 B5 调用方判断，不复制 W1 逻辑） */
export { classifyOverlaps }
