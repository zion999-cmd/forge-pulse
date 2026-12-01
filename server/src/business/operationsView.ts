/**
 * P010 W5-B5 · 只读设备运营视图服务（BusinessOperationsViewService）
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
 *  - **严格只读**：只用 `BusinessFactRepository.loadWindow()`（单语句快照）与 `db.readOnly()`；
 *    绝不调用 `submit/revise`，不写 `business_fact` / `business_fact_supersession` /
 *    `metric_evaluation` / `config_audit` / legacy / `process_*`；
 *  - **一致性**：一次调用只读一次事实集合，五类视图共享同一集合（不会混用不同 revision）；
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
 *  - `INTEGRITY_FAILED` 事实完整性校验失败（内容与固化摘要不一致等）
 */
export type OperationsViewStatus = 'AVAILABLE' | 'NO_FACTS' | 'INSUFFICIENT' | 'CONFLICT' | 'INTEGRITY_FAILED'

/** 事实来源引用（可追溯：ID / revision / 状态 / 内容摘要） */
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
  /** 是否在同一只读快照内读取（B5 一致性证据） */
  readConsistency: 'SINGLE_STATEMENT_SNAPSHOT'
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
    /** 原因事实（downtime.reason）引用，可追溯版本 */
    reasonFactRefs: readonly OperationsFactRef[]
  }[]
  conflicts: readonly { from: number; to: number; stateFactIds: readonly string[]; downtimeFactIds: readonly string[]; reason: string }[]
  unresolved: readonly { factIds: readonly string[]; reason: string }[]
  diagnostics: readonly { code: string; at: number; message: string }[]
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

/* ------------------------------------------------------------------ */
/* 服务                                                                */
/* ------------------------------------------------------------------ */

export class BusinessOperationsViewService {
  private readonly facts: BusinessFactRepository

  constructor(deps: { facts?: BusinessFactRepository } = {}) {
    this.facts = deps.facts ?? new BusinessFactRepository(createNodeDigestProvider())
  }

  /* ---------------- 内部：单次读取 + 分类 ---------------- */

  private async load(
    db: SqlDatabase,
    query: OperationsQuery,
    kinds: readonly FactKind[],
  ): Promise<
    | { ok: true; entries: FactHistoryEntry[] }
    | { ok: false; issues: readonly { code: string; path: string; message: string }[] }
  > {
    const loaded = await this.facts.loadWindow(db, { equipmentId: query.equipmentId, window: query.window, kinds })
    if (!loaded.ok) return { ok: false, issues: loaded.issues }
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

  /** 采纳集合：CONFIRMED 且未被取代（撤销/草稿/被取代 → excluded 留痕） */
  private adopt(entries: readonly FactHistoryEntry[]): {
    facts: BusinessFactEnvelope[]
    adopted: FactHistoryEntry[]
    excluded: { factId: string; revision: number; reason: string }[]
  } {
    const excluded: { factId: string; revision: number; reason: string }[] = []
    const adopted: FactHistoryEntry[] = []
    for (const entry of entries) {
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
    }
  }

  /* ---------------- 视图：运行状态（W2） ---------------- */

  async operatingState(
    db: SqlDatabase,
    query: OperationsQuery,
    deps: { staleAfterMs?: number } = {},
  ): Promise<OperatingStateView> {
    return db.readOnly(async (ro) => {
      const empty: Omit<OperatingStateView, keyof OperationsViewBase> = {
        intervals: [],
        unresolved: [],
        diagnostics: [],
        verifiedRunningMs: 0,
        unverifiedIntervals: [],
      }
      const loaded = await this.load(ro, query, ['operating.state'])
      if (!loaded.ok) {
        return {
          ...this.base(query, 'INTEGRITY_FAILED', loaded.issues.map((issue) => `${issue.code}@${issue.path}: ${issue.message}`), [], []),
          ...empty,
        }
      }
      const entries = loaded.entries
      const { facts, adopted, excluded } = this.adopt(entries)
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
    })
  }

  /* ---------------- 视图：停机（W2） ---------------- */

  async downtime(db: SqlDatabase, query: OperationsQuery): Promise<DowntimeView> {
    return db.readOnly(async (ro) => {
      const empty: Omit<DowntimeView, keyof OperationsViewBase> = {
        candidates: [],
        confirmed: [],
        conflicts: [],
        unresolved: [],
        diagnostics: [],
      }
      const loaded = await this.load(ro, query, ['operating.state', 'downtime.event', 'downtime.reason'])
      if (!loaded.ok) {
        return {
          ...this.base(query, 'INTEGRITY_FAILED', loaded.issues.map((issue) => `${issue.code}@${issue.path}: ${issue.message}`), [], []),
          ...empty,
        }
      }
      const { facts, adopted, excluded } = this.adopt(loaded.entries)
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
      // 原因事实引用（按 reasonRef 匹配 downtime.reason 事实，保留版本）
      const reasonEntries = loaded.entries.filter((entry) => entry.fact.kind === 'downtime.reason' && entry.fact.status === 'CONFIRMED')
      const reasonRefsOf = (reasonRef: string | null): OperationsFactRef[] => {
        if (!reasonRef) return []
        return reasonEntries
          .filter((entry) => {
            const payload = entry.fact.payload as Record<string, unknown>
            return payload.reasonCode === reasonRef || payload.reasonId === reasonRef || entry.fact.factId === reasonRef
          })
          .map((entry) => this.refsOf([entry])[0])
      }
      const issues: string[] = []
      if (resolution.unresolved.length > 0) issues.push(`${resolution.unresolved.length} 组停机事实重叠且未裁决`)
      if (resolution.conflicts.length > 0) issues.push(`${resolution.conflicts.length} 处停机与 RUNNING 状态冲突（保留双方证据）`)
      const missingReason = resolution.confirmed.filter((entry) => entry.reasonRef === null)
      if (missingReason.length > 0) issues.push(`${missingReason.length} 条已确认停机缺原因（保持 UNKNOWN，不自动归为故障）`)
      const status: OperationsViewStatus =
        resolution.unresolved.length > 0 || resolution.conflicts.length > 0
          ? 'CONFLICT'
          : resolution.confirmed.length === 0 && candidates.length === 0
            ? 'NO_FACTS'
            : missingReason.length > 0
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
        confirmed: resolution.confirmed.map((entry) => ({
          startAt: entry.startAt,
          endAt: entry.endAt,
          reasonRef: entry.reasonRef,
          lossCategory: entry.lossCategory,
          factIds: entry.factIds,
          confirmedBy: entry.confirmedBy,
          confirmedAt: entry.confirmedAt,
          status: 'CONFIRMED' as const,
          reasonFactRefs: reasonRefsOf(entry.reasonRef),
        })),
        conflicts: resolution.conflicts.map((conflict) => ({
          from: conflict.from,
          to: conflict.to,
          stateFactIds: conflict.stateFactIds,
          downtimeFactIds: conflict.downtimeFactIds,
          reason: conflict.reason,
        })),
        unresolved: resolution.unresolved.map((entry) => ({ factIds: entry.factIds, reason: entry.reason })),
        diagnostics: resolution.diagnostics.map((entry) => ({ code: entry.code, at: entry.at, message: entry.message })),
      }
    })
  }

  /* ---------------- 视图：班次（W2） ---------------- */

  async shifts(db: SqlDatabase, query: OperationsQuery): Promise<ShiftView> {
    return db.readOnly(async (ro) => {
      const loaded = await this.load(ro, query, ['shift.template', 'shift.occurrence', 'planned.stop'])
      const emptyPlanned: PlannedProductionResult = {
        computable: false,
        plannedProductionMs: 0,
        segments: [],
        excluded: { breaks: [], plannedStops: [] },
        diagnostics: [{ code: 'NO_OCCURRENCE', at: query.window.from, message: '窗口内没有已物化班次 occurrence' }],
      }
      if (!loaded.ok) {
        return {
          ...this.base(query, 'INTEGRITY_FAILED', loaded.issues.map((issue) => `${issue.code}@${issue.path}: ${issue.message}`), [], []),
          occurrences: [],
          plannedStops: [],
          overlapDiagnostics: [],
          plannedProduction: emptyPlanned,
          templatesWithoutOccurrence: [],
        }
      }
      const { adopted, excluded } = this.adopt(loaded.entries)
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
          invalidBreaks: Array.isArray(payload.invalidBreaks)
            ? (payload.invalidBreaks as ShiftOccurrence['invalidBreaks'])
            : [],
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
      const planned = occurrences.length === 0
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
    })
  }

  /* ---------------- 视图：生产上下文（W3） ---------------- */

  async productionContext(db: SqlDatabase, query: OperationsQuery): Promise<ProductionContextViewResult> {
    return db.readOnly(async (ro) => {
      const loaded = await this.load(ro, query, ['production.context'])
      if (!loaded.ok) {
        return {
          ...this.base(query, 'INTEGRITY_FAILED', loaded.issues.map((issue) => `${issue.code}@${issue.path}: ${issue.message}`), [], []),
          segments: [],
          hasConflict: false,
        }
      }
      const { facts, adopted, excluded } = this.adopt(loaded.entries)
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
        ...this.base(
          query,
          status,
          hasConflict ? ['窗口内存在互斥/未裁决的生产上下文（保留双方证据）'] : [],
          adopted,
          excluded,
        ),
        segments,
        hasConflict,
      }
    })
  }

  /* ---------------- 视图：标准节拍（W3） ---------------- */

  async idealCycle(db: SqlDatabase, query: OperationsQuery): Promise<IdealCycleView> {
    return db.readOnly(async (ro) => {
      const loaded = await this.load(ro, query, ['production.context', 'ideal.cycle'])
      if (!loaded.ok) {
        return {
          ...this.base(query, 'INTEGRITY_FAILED', loaded.issues.map((issue) => `${issue.code}@${issue.path}: ${issue.message}`), [], []),
          segments: [],
        }
      }
      const { facts, adopted, excluded } = this.adopt(loaded.entries)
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
      const status: OperationsViewStatus = anyConflict
        ? 'CONFLICT'
        : anyInsufficient
          ? 'INSUFFICIENT'
          : 'AVAILABLE'
      return { ...this.base(query, status, issues, adopted, excluded), segments }
    })
  }

  /**
   * **一次性读取、五视图共享同一事实集合**（B5-11 一致性证据）：
   * 单条 SELECT 快照 + 同一内存事实集驱动全部分段，避免"不同查询混用不同 revision"。
   */
  async describeAll(
    db: SqlDatabase,
    query: OperationsQuery,
  ): Promise<{
    operatingState: OperatingStateView
    downtime: DowntimeView
    shifts: ShiftView
    productionContext: ProductionContextViewResult
    idealCycle: IdealCycleView
  }> {
    const [operatingState, downtime, shifts, productionContext, idealCycle] = await Promise.all([
      this.operatingState(db, query),
      this.downtime(db, query),
      this.shifts(db, query),
      this.productionContext(db, query),
      this.idealCycle(db, query),
    ])
    return { operatingState, downtime, shifts, productionContext, idealCycle }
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
