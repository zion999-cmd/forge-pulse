import { Repository } from '../db/repository'
import type { SqlDatabase } from '../db/database'
import type { EquipmentConfig, EquipmentEvent, EquipmentRuntime } from '../../../src/models/types'
import { sortEventsDeterministic } from '../../../src/models/contract'
import { computeWithRuleTimeline } from '../domain/engine'
import { METRIC, inc, observe } from '../observability/metrics'
import { log } from '../observability/logger'
import {
  CALCULATOR_VERSION,
  ORDERING_VERSION,
  REPORT_SCHEMA_VERSION,
  canonicalJson,
  compareCycleSets,
  digestEvents,
  sha256,
  summarizeCycles,
  type CompareModeResult,
  type ConfigSnapshotEntry,
  type EquipmentReplayResult,
  type ReplayError,
  type ReplayManifest,
  type ReplayMode,
  type ReplayReport,
  type VerificationResult,
} from './manifest'
import { ReplayRepository } from './repository'

/**
 * 确定性 Replay Engine（P005.3 工作包 E）
 *
 * 原则：
 *  - **唯一计算实现**：调用 `computeWithRuleTimeline`（derive.ts 的权威适配），不重写算法；
 *  - **只读隔离**：所有读取都在 `db.readOnly()` 内完成，写操作会被数据库拒绝；
 *  - **不注入当前时间**：`evaluationAt` 由请求显式给出，计算过程不读取系统时钟；
 *  - **确定性**：事件规范排序 + 规范 JSON + SHA-256 摘要；
 *  - **不写生产派生表**：Replay 只写 `replay_manifest`。
 */

/** 单次 Replay 的事件上限（有界资源） */
export const MAX_REPLAY_EVENTS = 20_000

export interface ReplayRequest {
  mode: ReplayMode
  equipmentIds: string[]
  from: number
  to: number
  /** 求值时刻（必填，避免偷偷使用当前时间） */
  evaluationAt: number
  /** compare 模式：同一事件集下的两个规则版本 */
  compare?: { baselineRuleVersion: string; candidateRuleVersion: string }
  /** 配置快照（编译结果），由调用方从正式 PlantConfig 构建 */
  configSnapshot: ConfigSnapshotEntry[]
  configVersionId?: string | null
  source?: string
  actor?: string
  /** 本次是由哪个既有 Manifest 重放而来（不覆盖原记录） */
  driftOf?: string
  /**
   * R13：已加载的事件快照。提供时，摘要校验与计算都使用**同一份**事件，
   * 避免"先校验后重查"之间发生补录导致结果与证据不一致。
   */
  preloadedEvents?: EquipmentEvent[]
  /** 测试用受控钩子：事件快照载入后、计算前调用（生产不设置） */
  hooks?: {
    afterSnapshotLoaded?: () => Promise<void> | void
    /** F01：在实际计算器调用位置注入（用于验证计算失败时输入快照仍可靠） */
    beforeCompute?: (equipmentId: string) => void
  }
}

export interface ReplayDeps {
  db: SqlDatabase
  replayRepo: ReplayRepository
  /** 时钟（仅用于记录 created/started/finished，不进入计算） */
  now?: () => number
}

export interface RunReplayResult {
  manifest: ReplayManifest
  report: ReplayReport | null
}

const MAX_RANGE_MS = 7 * 24 * 3600 * 1000

function configOf(entry: ConfigSnapshotEntry): EquipmentConfig {
  return entry.config as unknown as EquipmentConfig
}

function timelineOf(entry: ConfigSnapshotEntry) {
  return entry.ruleTimeline.map((s) => ({
    from: s.from,
    to: s.to,
    ruleVersionId: s.ruleVersionId,
    rule: s.rule as unknown as EquipmentConfig['rule'],
  }))
}

/**
 * 纯计算：不访问数据库，供 runReplay 与测试（乱序/确定性验证）共用。
 * 事件会先做规范排序，因此输入顺序不影响结果。
 */
export function computeReplayForEquipment(
  entry: ConfigSnapshotEntry,
  events: EquipmentEvent[],
  evaluationAt: number,
): EquipmentRuntime {
  const config = configOf(entry)
  const sorted = sortEventsDeterministic(events)
  const { runtime } = computeWithRuleTimeline(config, sorted, evaluationAt, timelineOf(entry))
  return runtime
}

function digestReport(report: Omit<ReplayReport, 'digest'>): string {
  return sha256(canonicalJson(report))
}

function timeQualityOf(events: EquipmentEvent[]): ReplayReport['timeQuality'] {
  const observed = events.map((e) => e.observedAt ?? e.ts)
  const received = events.map((e) => e.receivedAt ?? e.observedAt ?? e.ts)
  const lags = events.map((e) => Math.max(0, (e.receivedAt ?? e.ts) - (e.observedAt ?? e.ts)))
  return {
    observedAtRange: {
      first: observed.length ? Math.min(...observed) : null,
      last: observed.length ? Math.max(...observed) : null,
    },
    receivedAtRange: {
      first: received.length ? Math.min(...received) : null,
      last: received.length ? Math.max(...received) : null,
    },
    maxReceiveLagMs: lags.length ? Math.max(...lags) : null,
    clockSource: 'collector-host-clock (Modbus 无硬件时间戳)',
    trusted: true,
    note: 'observedAt 为轮询观测时刻，不等于物理动作发生时刻；跨端点时钟偏差需单独评估',
  }
}

/** 比较两种规则版本的输出（A/B） */
function compareVersions(
  entry: ConfigSnapshotEntry,
  events: EquipmentEvent[],
  evaluationAt: number,
  baselineRuleVersion: string,
  candidateRuleVersion: string,
): CompareModeResult {
  const pick = (version: string) => {
    const segment = entry.ruleTimeline.find((s) => s.ruleVersionId === version)
    if (!segment) return null
    return { ...entry, ruleTimeline: [{ ...segment, from: Number.MIN_SAFE_INTEGER, to: null }] }
  }
  const baselineEntry = pick(baselineRuleVersion)
  const candidateEntry = pick(candidateRuleVersion)
  if (!baselineEntry || !candidateEntry) {
    return {
      baselineRuleVersion,
      candidateRuleVersion,
      differences: [],
      onlyInBaseline: [],
      onlyInCandidate: [],
      baselineCycles: 0,
      candidateCycles: 0,
    }
  }
  const baseline = computeReplayForEquipment(baselineEntry, events, evaluationAt)
  const candidate = computeReplayForEquipment(candidateEntry, events, evaluationAt)
  // cycleKey 含规则版本，A/B 必须用"与版本无关"的动作起点作为匹配键
  const keyOf = (c: { equipmentId: string; startAt: number }) => `${c.equipmentId}@${Math.round(c.startAt)}`
  const baseMap = new Map(baseline.cycles.map((c) => [keyOf(c), c]))
  const candMap = new Map(candidate.cycles.map((c) => [keyOf(c), c]))
  const differences: CompareModeResult['differences'] = []
  const onlyInBaseline: string[] = []
  const onlyInCandidate: string[] = []

  for (const [key, baseCycle] of baseMap) {
    const candCycle = candMap.get(key)
    if (!candCycle) {
      onlyInBaseline.push(key)
      continue
    }
    const fields: [string, unknown, unknown][] = [
      ['metricMs', Math.round(baseCycle.metric.valueMs), Math.round(candCycle.metric.valueMs)],
      ['status', baseCycle.status, candCycle.status],
      ['quality', baseCycle.quality, candCycle.quality],
    ]
    for (const [field, a, b] of fields) {
      if (canonicalJson(a) !== canonicalJson(b)) {
        differences.push({ cycleKey: key, field, baseline: a, candidate: b })
      }
    }
  }
  for (const key of candMap.keys()) if (!baseMap.has(key)) onlyInCandidate.push(key)

  return {
    baselineRuleVersion,
    candidateRuleVersion,
    differences: differences.sort((a, b) => (a.cycleKey + a.field).localeCompare(b.cycleKey + b.field)),
    onlyInBaseline: onlyInBaseline.sort(),
    onlyInCandidate: onlyInCandidate.sort(),
    baselineCycles: baseline.cycles.length,
    candidateCycles: candidate.cycles.length,
  }
}

export async function runReplay(deps: ReplayDeps, request: ReplayRequest): Promise<RunReplayResult> {
  const now = deps.now ?? (() => Date.now())
  const createdAt = now()
  const replayId = `replay-${createdAt.toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  const logCtx = log().child({ component: 'replay', replayId })
  const startedAt = now()
  const timer = log().time('replay.run', { replayId, mode: request.mode })

  const manifest: ReplayManifest = {
    replayId,
    createdAt,
    source: request.source ?? 'api',
    mode: request.mode,
    equipmentIds: [...request.equipmentIds],
    rangeFrom: request.from,
    rangeTo: request.to,
    eventCount: 0,
    eventDigest: '',
    configVersionId: request.configVersionId ?? null,
    configSnapshot: request.configSnapshot,
    ruleVersions: request.configSnapshot
      .flatMap((e) => e.ruleTimeline.map((s) => s.ruleVersionId))
      .filter((v, i, arr) => arr.indexOf(v) === i)
      .sort(),
    calculatorVersion: CALCULATOR_VERSION,
    orderingVersion: ORDERING_VERSION,
    evaluationAt: request.evaluationAt,
    status: 'running',
    startedAt,
    finishedAt: null,
    durationMs: null,
    errorCode: null,
    errorMessage: null,
    report: null,
    reportDigest: null,
    verificationStatus: 'not-applicable',
    driftOf: request.driftOf ?? null,
    compareBaselineRule: request.compare?.baselineRuleVersion ?? null,
    compareCandidateRule: request.compare?.candidateRuleVersion ?? null,
    inputSnapshotAt: null,
    actor: request.actor ?? 'system:api',
  }

  // 参数校验（失败也要留下 failed 记录，作为证据）
  const invalidReason = validate(request, manifest.ruleVersions)
  await deps.replayRepo.insert(manifest)
  if (invalidReason) {
    const finishedAt = now()
    await deps.replayRepo.fail(replayId, invalidReason.code, invalidReason.message, finishedAt, null)
    logCtx.error(invalidReason.event, invalidReason.message, {
      errorCode: 'REPLAY_INVALID_REQUEST',
      event: invalidReason.event,
    })
    inc(METRIC.replayRuns, 1, { status: 'failed' })
    timer('replay failed (invalid)', { status: 'failed' })
    return {
      manifest: { ...manifest, status: 'failed', finishedAt, errorCode: invalidReason.code, errorMessage: invalidReason.message },
      report: null,
    }
  }

  await deps.replayRepo.markRunning(replayId, startedAt)
  const errors: ReplayError[] = []

  try {
    /**
     * R13：事件快照只取一次。
     * 若调用方已加载（replayFromManifest 的漂移校验），直接复用同一份数组，
     * 保证"校验用的摘要"与"计算用的输入"完全一致。
     */
    const { events, perEquipmentEvents } = request.preloadedEvents
      ? {
          events: request.preloadedEvents,
          perEquipmentEvents: Object.fromEntries(
            request.equipmentIds.map((id) => [
              id,
              request.preloadedEvents!.filter(
                (e) => e.equipmentId === id && (e.observedAt ?? e.ts) >= request.from && (e.observedAt ?? e.ts) <= request.to,
              ),
            ]),
          ),
        }
      : await deps.db.readOnly(async (ro) => {
          const repo = new Repository(ro)
          const loaded: Record<string, EquipmentEvent[]> = {}
          for (const id of request.equipmentIds) {
            loaded[id] = await repo.loadEvents({ equipmentId: id, from: request.from, to: request.to })
          }
          const merged = Object.values(loaded).flat()
          return { events: merged, perEquipmentEvents: loaded }
        })


    if (events.length > MAX_REPLAY_EVENTS) {
      const finishedAt = now()
      await deps.replayRepo.fail(
        replayId,
        'REPLAY_RANGE_TOO_LARGE',
        `事件数 ${events.length} 超过上限 ${MAX_REPLAY_EVENTS}`,
        finishedAt,
        null,
      )
      inc(METRIC.replayRuns, 1, { status: 'failed' })
      timer('replay failed (range)', { status: 'failed' })
      return {
        manifest: { ...manifest, status: 'failed', finishedAt, errorCode: 'REPLAY_RANGE_TOO_LARGE' },
        report: null,
      }
    }

    const sortedEvents = sortEventsDeterministic(events)
    const eventDigest = digestEvents(sortedEvents)
    /**
     * R15：快照一旦确定就立即落库。
     * 之后无论计算失败、超范围还是异常，input 快照都不会丢失；
     * 也不会出现"失败记录 event_count=0 → 重跑误判 INPUT_DRIFT"。
     */
    await deps.replayRepo.saveInputSnapshot(replayId, sortedEvents.length, eventDigest, now())

    // 受控并发窗口（仅测试使用）：快照已落库、计算之前
    await request.hooks?.afterSnapshotLoaded?.()
    const results: EquipmentReplayResult[] = []
    let compareResult: CompareModeResult | null = null

    for (const entry of request.configSnapshot) {
      const ownEvents = perEquipmentEvents[entry.equipmentId] ?? []
      if (!request.equipmentIds.includes(entry.equipmentId)) continue
      try {
        request.hooks?.beforeCompute?.(entry.equipmentId)
        const runtime = computeReplayForEquipment(entry, ownEvents, request.evaluationAt)
        results.push({ ...summarizeCycles(runtime), eventCount: ownEvents.length })
      } catch (err) {
        errors.push({
          code: 'REPLAY_EXEC_FAILED',
          message: `设备 ${entry.equipmentId} 计算失败：${String(err instanceof Error ? err.message : err)}`,
          evidence: { equipmentId: entry.equipmentId },
        })
      }
    }

    if (request.mode === 'compare') {
      const baseline = request.compare?.baselineRuleVersion
      const candidate = request.compare?.candidateRuleVersion
      // F03：本阶段 compare 仅支持单设备；按 equipmentIds[0] 精确取快照（不得用 configSnapshot[0] 代替）
      const targetEquipmentId = request.equipmentIds[0]
      const entry = request.configSnapshot.find((e) => e.equipmentId === targetEquipmentId)
      if (!baseline || !candidate || !entry) {
        errors.push({ code: 'REPLAY_INVALID_REQUEST', message: 'compare 模式需要 baseline/candidate 规则版本与目标设备的配置快照' })
      } else {
        compareResult = compareVersions(entry, perEquipmentEvents[targetEquipmentId] ?? [], request.evaluationAt, baseline, candidate)
      }
    }

    // verify 模式：与线上派生结果对比（只读）
    let liveComparison: ReplayReport['live'] = {
      compared: false,
      status: 'not-compared',
      liveCycles: 0,
      replayCycles: results.reduce((a, r) => a + r.cycles, 0),
      matched: 0,
      onlyInLive: [] as string[],
      onlyInReplay: [] as string[],
      changed: [] as { cycleKey: string; field: string; live: unknown; replay: unknown }[],
    }

    if (request.mode === 'verify') {
      const liveCycles = await deps.db.readOnly(async (ro) => {
        const repo = new Repository(ro)
        const all = []
        for (const id of request.equipmentIds) {
          all.push(...(await repo.loadCycles({ equipmentId: id, from: request.from, to: request.to })))
        }
        return all
      })
      // R14：只计算请求中指定的设备（快照可含其他设备，但不得参与本次校验）
      const replayCycles = request.configSnapshot
        .filter((entry) => request.equipmentIds.includes(entry.equipmentId))
        .flatMap((entry) =>
          computeReplayForEquipment(entry, perEquipmentEvents[entry.equipmentId] ?? [], request.evaluationAt).cycles,
        )
      liveComparison = compareCycleSets(liveCycles, replayCycles)
      if (liveComparison.liveCycles === 0 && liveComparison.replayCycles === 0) {
        liveComparison = { ...liveComparison, status: 'unknown' }
      }
    }

    /**
     * F01：验证结论与作业执行状态分离。
     * - completed 只表示"Replay 跑完了"，不代表"结果与线上一致"；
     * - verify 模式下若存在 onlyInLive / onlyInReplay / changed，则必须标为 inconsistent。
     */
    const verification: VerificationResult =
      request.mode === 'compare'
        ? {
            status: 'not-applicable',
            compared: false,
            mismatchCount: 0,
            onlyInLive: [],
            onlyInReplay: [],
            changed: [],
            note: 'compare 模式不校验线上派生结果，只看两个规则版本之间的差异',
          }
        : {
            status: liveComparison.status === 'not-compared' ? 'unknown' : liveComparison.status,
            compared: liveComparison.compared,
            mismatchCount: liveComparison.onlyInLive.length + liveComparison.onlyInReplay.length + liveComparison.changed.length,
            onlyInLive: liveComparison.onlyInLive,
            onlyInReplay: liveComparison.onlyInReplay,
            changed: liveComparison.changed,
            note:
              liveComparison.status === 'inconsistent'
                ? '历史周期与 Replay 结果不一致（执行成功，但验证不一致）'
                : liveComparison.status === 'unknown'
                  ? '线上与 Replay 均无周期，无法判定一致性'
                  : '历史周期与 Replay 结果一致',
          }

    const baseReport: Omit<ReplayReport, 'digest'> = {
      schemaVersion: REPORT_SCHEMA_VERSION,
      mode: request.mode,
      status: errors.length > 0 ? 'failed' : 'completed',
      input: {
        equipmentIds: request.equipmentIds,
        rangeFrom: request.from,
        rangeTo: request.to,
        eventCount: sortedEvents.length,
        eventDigest,
        evaluationAt: request.evaluationAt,
        calculatorVersion: CALCULATOR_VERSION,
        orderingVersion: ORDERING_VERSION,
        configVersionId: request.configVersionId ?? null,
        ruleVersions: manifest.ruleVersions,
      },
      equipment: results.sort((a, b) => a.equipmentId.localeCompare(b.equipmentId)),
      live: liveComparison,
      verification,
      compare: compareResult,
      timeQuality: timeQualityOf(sortedEvents),
      errors,
    }
    const report: ReplayReport = { ...baseReport, digest: digestReport(baseReport) }
    const finishedAt = now()

    if (errors.length > 0) {
      await deps.replayRepo.fail(replayId, errors[0].code, errors[0].message, finishedAt, report)
      inc(METRIC.replayRuns, 1, { status: 'failed' })
      timer('replay failed (exec)', { status: 'failed' })
      logCtx.error('replay.failed', errors[0].message, { errorCode: 'REPLAY_EXEC_FAILED' })
      return {
        manifest: { ...manifest, status: 'failed', finishedAt, durationMs: finishedAt - createdAt, report, reportDigest: report.digest, errorCode: errors[0].code, errorMessage: errors[0].message },
        report,
      }
    }

    await deps.replayRepo.complete(
      replayId,
      report,
      finishedAt,
      report.digest,
      verification.status,
      sortedEvents.length,
      eventDigest,
    )
    inc(METRIC.replayRuns, 1, { status: 'completed', mode: request.mode })
    observe(METRIC.replayDuration, finishedAt - startedAt)
    timer('replay completed', {
      status: 'completed',
      eventCount: sortedEvents.length,
      cycles: report.equipment.reduce((a, e) => a + e.cycles, 0),
    })
    logCtx.info('replay.completed', 'Replay 完成', {
      eventCount: sortedEvents.length,
      cycles: report.equipment.reduce((a, e) => a + e.cycles, 0),
      digest: report.digest.slice(0, 16),
      verificationStatus: verification.status,
      mismatchCount: verification.mismatchCount,
    })

    return {
      manifest: {
        ...manifest,
        status: 'completed',
        eventCount: sortedEvents.length,
        eventDigest,
        finishedAt,
        durationMs: finishedAt - createdAt,
        report,
        reportDigest: report.digest,
        verificationStatus: verification.status,
      },
      report,
    }
  } catch (err) {
    const finishedAt = now()
    const message = String(err instanceof Error ? err.message : err)
    const isIsolation = /readonly|read-only|query_only|cannot execute/i.test(message)
    const code = isIsolation ? 'REPLAY_ISOLATION_BROKEN' : 'REPLAY_EXEC_FAILED'
    await deps.replayRepo.fail(replayId, code, message, finishedAt, null)
    inc(METRIC.replayRuns, 1, { status: 'failed' })
    timer('replay failed (exception)', { status: 'failed' })
    logCtx.error('replay.exception', message, {
      errorCode: code,
    })
    return {
      manifest: { ...manifest, status: 'failed', finishedAt, errorCode: code, errorMessage: message },
      report: null,
    }
  }
}

function validate(
  request: ReplayRequest,
  knownRuleVersions: string[],
): { code: string; message: string; event: string } | null {
  if (!request.equipmentIds?.length) {
    return { code: 'REPLAY_INVALID_REQUEST', message: 'equipmentIds 不能为空', event: 'replay.invalid.equipment' }
  }
  if (!Number.isFinite(request.from) || !Number.isFinite(request.to) || request.to <= request.from) {
    return { code: 'REPLAY_INVALID_REQUEST', message: `事件范围非法：${request.from}..${request.to}`, event: 'replay.invalid.range' }
  }
  if (request.to - request.from > MAX_RANGE_MS) {
    return { code: 'REPLAY_RANGE_TOO_LARGE', message: '事件范围超过 7 天', event: 'replay.invalid.range' }
  }
  if (!Number.isFinite(request.evaluationAt)) {
    return { code: 'REPLAY_INVALID_REQUEST', message: '必须显式提供 evaluationAt', event: 'replay.invalid.evaluation' }
  }
  if (request.mode !== 'verify' && request.mode !== 'compare') {
    return { code: 'REPLAY_INVALID_REQUEST', message: `不支持的 mode：${String(request.mode)}`, event: 'replay.invalid.mode' }
  }
  if (request.mode === 'compare') {
    // F03：本阶段 compare 只支持单设备（避免扩大范围与交叉设备口径）
    if (request.equipmentIds.length !== 1) {
      return {
        code: 'REPLAY_INVALID_REQUEST',
        message: `compare 模式仅支持单设备，当前 ${request.equipmentIds.length} 台；请分别执行`,
        event: 'replay.invalid.compare_scope',
      }
    }
    const { baselineRuleVersion, candidateRuleVersion } = request.compare ?? {}
    if (!baselineRuleVersion || !candidateRuleVersion) {
      return {
        code: 'REPLAY_INVALID_REQUEST',
        message: 'compare 模式必须提供 baselineRuleVersion 与 candidateRuleVersion',
        event: 'replay.invalid.compare',
      }
    }
    for (const version of [baselineRuleVersion, candidateRuleVersion]) {
      if (!knownRuleVersions.includes(version)) {
        return {
          code: 'REPLAY_INVALID_REQUEST',
          message: `规则版本不在配置快照中：${version}`,
          event: 'replay.invalid.compare',
        }
      }
    }
  }
  const snapshotIds = new Set(request.configSnapshot.map((e) => e.equipmentId))
  const missing = request.equipmentIds.filter((id) => !snapshotIds.has(id))
  if (missing.length > 0) {
    return {
      code: 'REPLAY_INVALID_REQUEST',
      message: `配置快照缺少设备：${missing.join(',')}`,
      event: 'replay.invalid.snapshot',
    }
  }
  return null
}

/** 构建配置快照（由 API/CLI 从正式 PlantConfig 编译结果转换） */
export function buildConfigSnapshot(
  compiled: { config: EquipmentConfig; ruleTimeline: { from: number; to: number | null; ruleVersionId: string; rule: EquipmentConfig['rule'] }[] }[],
): ConfigSnapshotEntry[] {
  return compiled.map((item) => ({
    equipmentId: item.config.id,
    config: item.config as unknown as Record<string, unknown>,
    ruleTimeline: item.ruleTimeline.map((segment) => ({
      from: segment.from,
      to: segment.to,
      ruleVersionId: segment.ruleVersionId,
      rule: segment.rule as unknown as Record<string, unknown>,
    })),
  }))
}

/* ------------------------------------------------------------------ */
/* F02：从既有 Manifest 重新执行 + 输入漂移检测                          */
/* ------------------------------------------------------------------ */

export interface InputDrift {
  /** F03：区分"尚未检查"与"检查后无漂移" */
  checked: boolean
  detected: boolean
  expectedCount: number
  actualCount: number
  expectedDigest: string
  actualDigest: string
}

export interface ReplayFromManifestResult {
  sourceReplayId: string
  drift: InputDrift
  /** 无论是否漂移都会产生**新**的 manifest（原记录保持不变） */
  manifest: ReplayManifest
  report: ReplayReport | null
}

export class ReplayNotFoundError extends Error {
  constructor(replayId: string) {
    super(`未找到 Replay：${replayId}`)
    this.name = 'ReplayNotFoundError'
  }
}

/**
 * 按既有 Manifest 重放：
 *  1. 从 manifest 恢复输入（设备、范围、求值时刻、配置快照、模式）；
 *  2. 重新加载原始事件并核对 `eventCount` / `eventDigest`；
 *  3. 输入变化 → 返回 INPUT_DRIFT，**不修改原 Manifest / 原报告**，另记一条失败记录；
 *  4. 输入未变 → 正常重算，新记录通过 `driftOf` 指回原 Manifest。
 */
export async function replayFromManifest(
  deps: ReplayDeps,
  replayId: string,
  overrides: { actor?: string; source?: string; hooks?: { afterSnapshotLoaded?: () => Promise<void> | void } } = {},
): Promise<ReplayFromManifestResult> {
  const source = await deps.replayRepo.get(replayId)
  if (!source) throw new ReplayNotFoundError(replayId)

  /**
   * F03：复现前置检查顺序固定为
   * Manifest → calculatorVersion → orderingVersion → inputSnapshotAt → 读事件 → 摘要 → 漂移 → 计算。
   * 前置检查未通过时**不读取任何事件**，也不进入计算。
   */
  const driftNotChecked: InputDrift = {
    checked: false,
    detected: false,
    expectedCount: source.eventCount,
    actualCount: 0,
    expectedDigest: source.eventDigest,
    actualDigest: '',
  }

  /**
   * R16：引擎版本一致性。
   * Manifest 记录了 calculatorVersion / orderingVersion，但重跑必须校验——
   * 若不一致，绝不使用当前算法"冒充"历史复现。
   */
  if (source.calculatorVersion !== CALCULATOR_VERSION) {
    const now = (deps.now ?? (() => Date.now()))()
    const message =
      `计算引擎不兼容：manifest calculator=${source.calculatorVersion}/ordering=${source.orderingVersion}，` +
      `当前 calculator=${CALCULATOR_VERSION}/ordering=${ORDERING_VERSION}；不使用当前算法冒充历史复现`
    const failed: ReplayManifest = {
      ...source,
      replayId: `replay-notrepro-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      createdAt: now,
      startedAt: now,
      finishedAt: now,
      durationMs: 0,
      status: 'failed',
      errorCode: 'REPLAY_NOT_REPRODUCIBLE',
      errorMessage: message,
      report: null,
      reportDigest: null,
      verificationStatus: 'unknown',
      driftOf: replayId,
      actor: overrides.actor ?? 'system:replay-rerun',
      source: overrides.source ?? 'replay:rerun',
    }
    await deps.replayRepo.insert(failed)
    await deps.replayRepo.fail(failed.replayId, 'REPLAY_NOT_REPRODUCIBLE', message, now, null)
    inc(METRIC.replayRuns, 1, { status: 'failed', mode: source.mode })
    log().error('replay.engine_version_mismatch', '引擎版本与 Manifest 不一致，拒绝复现', {
      component: 'replay',
      replayId: failed.replayId,
      driftOf: replayId,
      errorCode: 'REPLAY_NOT_REPRODUCIBLE',
      manifestCalculatorVersion: source.calculatorVersion,
      currentCalculatorVersion: CALCULATOR_VERSION,
      manifestOrderingVersion: source.orderingVersion,
      currentOrderingVersion: ORDERING_VERSION,
    })
    return { sourceReplayId: replayId, drift: driftNotChecked, manifest: failed, report: null }
  }

  if (source.orderingVersion !== ORDERING_VERSION) {
    const now = (deps.now ?? (() => Date.now()))()
    const message =
      `排序引擎不兼容：manifest ordering=${source.orderingVersion}，当前 ordering=${ORDERING_VERSION}；` +
      `不使用当前排序冒充历史复现`
    const failed: ReplayManifest = {
      ...source,
      replayId: `replay-notrepro-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      createdAt: now,
      startedAt: now,
      finishedAt: now,
      durationMs: 0,
      status: 'failed',
      errorCode: 'REPLAY_NOT_REPRODUCIBLE',
      errorMessage: message,
      report: null,
      reportDigest: null,
      verificationStatus: 'unknown',
      driftOf: replayId,
      actor: overrides.actor ?? 'system:replay-rerun',
      source: overrides.source ?? 'replay:rerun',
    }
    await deps.replayRepo.insert(failed)
    await deps.replayRepo.fail(failed.replayId, 'REPLAY_NOT_REPRODUCIBLE', message, now, null)
    inc(METRIC.replayRuns, 1, { status: 'failed', mode: source.mode })
    log().error('replay.ordering_version_mismatch', '排序引擎与 Manifest 不一致，拒绝复现', {
      component: 'replay',
      replayId: failed.replayId,
      driftOf: replayId,
      errorCode: 'REPLAY_NOT_REPRODUCIBLE',
      manifestOrderingVersion: source.orderingVersion,
      currentOrderingVersion: ORDERING_VERSION,
    })
    return { sourceReplayId: replayId, drift: driftNotChecked, manifest: failed, report: null }
  }

  /**
   * R15：快照尚未建立（事件未加载就失败）与"输入漂移"必须区分。
   * 旧版/失败 Manifest 若没有 input_snapshot_at_ms，说明当时未确定输入，
   * 不能据此报告 INPUT_DRIFT。
   */
  if (source.inputSnapshotAt == null || !source.eventDigest) {
    const now = (deps.now ?? (() => Date.now()))()
    const message =
      `该 Manifest 未建立输入快照（input_snapshot_at 为空），无法判定是否为输入漂移；请重新执行 Replay`
    const failed: ReplayManifest = {
      ...source,
      replayId: `replay-nosnapshot-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      createdAt: now,
      startedAt: now,
      finishedAt: now,
      durationMs: 0,
      status: 'failed',
      errorCode: 'REPLAY_SNAPSHOT_UNAVAILABLE',
      errorMessage: message,
      report: null,
      reportDigest: null,
      verificationStatus: 'unknown',
      driftOf: replayId,
      actor: overrides.actor ?? 'system:replay-rerun',
      source: overrides.source ?? 'replay:rerun',
    }
    await deps.replayRepo.insert(failed)
    await deps.replayRepo.fail(failed.replayId, 'REPLAY_SNAPSHOT_UNAVAILABLE', message, now, null)
    inc(METRIC.replayRuns, 1, { status: 'failed', mode: source.mode })
    log().warn('replay.snapshot_unavailable', 'Manifest 未建立输入快照', {
      component: 'replay',
      replayId: failed.replayId,
      driftOf: replayId,
      errorCode: 'REPLAY_SNAPSHOT_UNAVAILABLE',
    })
    return { sourceReplayId: replayId, drift: driftNotChecked, manifest: failed, report: null }
  }

  // F03：前置检查（版本 / 快照）全部通过后，才读取原始事件并计算摘要
  const events = await deps.db.readOnly(async (ro) => {
    const repo = new Repository(ro)
    const all: EquipmentEvent[] = []
    for (const id of source.equipmentIds) {
      all.push(...(await repo.loadEvents({ equipmentId: id, from: source.rangeFrom, to: source.rangeTo })))
    }
    return all
  })
  const sorted = sortEventsDeterministic(events)
  const actualDigest = digestEvents(sorted)
  const drift: InputDrift = {
    checked: true,
    detected: sorted.length !== source.eventCount || actualDigest !== source.eventDigest,
    expectedCount: source.eventCount,
    actualCount: sorted.length,
    expectedDigest: source.eventDigest,
    actualDigest,
  }

  if (drift.detected) {
    const now = (deps.now ?? (() => Date.now()))()
    const failed: ReplayManifest = {
      ...source,
      replayId: `replay-drift-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      createdAt: now,
      startedAt: now,
      finishedAt: now,
      durationMs: 0,
      status: 'failed',
      errorCode: 'INPUT_DRIFT',
      errorMessage: `输入已漂移：事件数 ${source.eventCount} → ${sorted.length}，摘要 ${source.eventDigest.slice(0, 12)} → ${actualDigest.slice(0, 12)}`,
      report: null,
      reportDigest: null,
      verificationStatus: 'unknown',
      driftOf: replayId,
      actor: overrides.actor ?? 'system:replay-rerun',
      source: overrides.source ?? 'replay:rerun',
    }
    await deps.replayRepo.insert(failed)
    await deps.replayRepo.fail(failed.replayId, 'INPUT_DRIFT', failed.errorMessage!, now, null)
    inc(METRIC.replayRuns, 1, { status: 'failed', mode: source.mode })
    log().error('replay.input_drift', 'Replay 输入与 Manifest 不一致', {
      component: 'replay',
      replayId: failed.replayId,
      driftOf: replayId,
      errorCode: 'REPLAY_INPUT_DRIFT',
      expectedCount: drift.expectedCount,
      actualCount: drift.actualCount,
    })
    return { sourceReplayId: replayId, drift, manifest: failed, report: null }
  }

  /**
   * R12：compare 模式必须能恢复不可变请求参数。
   * 旧 Manifest 未持久化参数时**不得猜测**，直接返回不可复现错误。
   */
  if (source.mode === 'compare' && (!source.compareBaselineRule || !source.compareCandidateRule)) {
    const now = (deps.now ?? (() => Date.now()))()
    const notReproducible: ReplayManifest = {
      ...source,
      replayId: `replay-nonrepro-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      createdAt: now,
      startedAt: now,
      finishedAt: now,
      durationMs: 0,
      status: 'failed',
      errorCode: 'REPLAY_NOT_REPRODUCIBLE',
      errorMessage: '该 Compare Manifest 未持久化 baseline/candidate 规则版本，无法可靠复现（不猜测参数）',
      report: null,
      reportDigest: null,
      verificationStatus: 'unknown',
      driftOf: replayId,
      actor: overrides.actor ?? 'system:replay-rerun',
      source: overrides.source ?? 'replay:rerun',
    }
    await deps.replayRepo.insert(notReproducible)
    await deps.replayRepo.fail(notReproducible.replayId, 'REPLAY_NOT_REPRODUCIBLE', notReproducible.errorMessage!, now, null)
    inc(METRIC.replayRuns, 1, { status: 'failed', mode: 'compare' })
    log().error('replay.not_reproducible', 'Compare Manifest 缺少规则版本参数', {
      component: 'replay',
      replayId: notReproducible.replayId,
      driftOf: replayId,
      errorCode: 'REPLAY_NOT_REPRODUCIBLE',
    })
    return { sourceReplayId: replayId, drift, manifest: notReproducible, report: null }
  }

  const rerun = await runReplay(deps, {
    mode: source.mode,
    equipmentIds: source.equipmentIds,
    from: source.rangeFrom,
    to: source.rangeTo,
    evaluationAt: source.evaluationAt,
    configSnapshot: source.configSnapshot,
    configVersionId: source.configVersionId,
    // R12：按 Manifest 持久化的参数恢复 Compare
    compare:
      source.mode === 'compare' && source.compareBaselineRule && source.compareCandidateRule
        ? { baselineRuleVersion: source.compareBaselineRule, candidateRuleVersion: source.compareCandidateRule }
        : undefined,
    source: overrides.source ?? 'replay:rerun',
    actor: overrides.actor ?? 'system:replay-rerun',
    driftOf: replayId,
    // R13：复用漂移校验时的同一份事件快照
    preloadedEvents: sorted,
    hooks: overrides.hooks,
  })

  return { sourceReplayId: replayId, drift, manifest: rerun.manifest, report: rerun.report }
}
