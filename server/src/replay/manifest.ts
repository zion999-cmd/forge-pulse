import { createHash } from 'node:crypto'
import type { CycleRecord, EquipmentEvent, EquipmentRuntime } from '../../../src/models/types'

/**
 * Replay Manifest（P005.3 工作包 D）
 *
 * 约束：
 *  - 输入必须是**不可变引用**：配置快照 JSON + 规则版本 ID + 事件摘要，而不是文件路径；
 *  - 时间语义分离：observedAt（设备/采集观测）、receivedAt（服务端接收）、
 *    evaluationAt（Replay 求值时刻）、startedAt/finishedAt（Replay 执行时间）；
 *  - 输出采用稳定排序 + 规范 JSON 后再摘要，保证相同输入得到相同 digest。
 */

export type ReplayMode = 'verify' | 'compare'

export type ReplayStatus = 'created' | 'running' | 'completed' | 'failed' | 'cancelled'

export const CALCULATOR_VERSION = 'derive-v1'
export const ORDERING_VERSION = 'sort-observedAt-sequence-dedupeKey-v1'
export const REPORT_SCHEMA_VERSION = 1

export interface RuleSnapshotSegment {
  from: number
  to: number | null
  ruleVersionId: string
  rule: Record<string, unknown>
}

/** 配置快照：编译后的设备配置 + 规则时间线（不可变引用，随 manifest 一起保存） */
export interface ConfigSnapshotEntry {
  equipmentId: string
  equipmentTypeId?: string
  config: Record<string, unknown>
  ruleTimeline: RuleSnapshotSegment[]
}

export interface ReplayManifest {
  replayId: string
  createdAt: number
  source: string
  mode: ReplayMode
  equipmentIds: string[]
  rangeFrom: number
  rangeTo: number
  eventCount: number
  eventDigest: string
  configVersionId: string | null
  configSnapshot: ConfigSnapshotEntry[]
  ruleVersions: string[]
  calculatorVersion: string
  orderingVersion: string
  evaluationAt: number
  status: ReplayStatus
  startedAt: number | null
  finishedAt: number | null
  durationMs: number | null
  errorCode: string | null
  errorMessage: string | null
  report: ReplayReport | null
  reportDigest: string | null
  /** 验证结论（冗余到列上，便于查询；权威值在 report.verification.status） */
  verificationStatus: VerificationStatus
  /** 若本次是"按既有 Manifest 重放"，记录原始 replayId（不覆盖原记录） */
  driftOf: string | null
  /** compare 模式的不可变请求参数（R12：重跑必须能恢复，不猜测） */
  compareBaselineRule: string | null
  compareCandidateRule: string | null
  /**
   * 输入快照建立时间（R15）：
   * null = 快照尚未建立（事件未加载），与"快照为 0 条事件"必须区分。
   */
  inputSnapshotAt: number | null
  actor: string
}

/* ------------------------------------------------------------------ */
/* 规范序列化与摘要                                                     */
/* ------------------------------------------------------------------ */

/** 稳定 JSON：对象键排序、忽略 undefined，用于摘要（不受字段插入顺序影响） */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null)
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`)
  return `{${entries.join(',')}}`
}

export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** 事件的事实部分（不含内存态字段），用于输入摘要 */
export function eventFactKey(ev: EquipmentEvent): Record<string, unknown> {
  const base: Record<string, unknown> = {
    id: ev.id,
    equipmentId: ev.equipmentId,
    kind: ev.kind,
    ts: ev.ts,
    observedAt: ev.observedAt ?? ev.ts,
    receivedAt: ev.receivedAt ?? null,
    quality: ev.quality,
  }
  switch (ev.kind) {
    case 'signal':
      return {
        ...base,
        pointId: ev.pointId,
        channel: ev.channel,
        level: ev.level,
        edge: ev.edge,
        origin: ev.origin ?? 'transition',
        dedupeKey: ev.dedupeKey ?? null,
      }
    case 'comm':
      return { ...base, status: ev.status, detail: ev.detail, latencyMs: ev.latencyMs ?? null }
    case 'anomaly':
      return { ...base, code: ev.code, message: ev.message, severity: ev.severity }
    case 'info':
      return { ...base, message: ev.message }
    default:
      return base
  }
}

export function digestEvents(events: EquipmentEvent[]): string {
  const facts = events.map(eventFactKey).sort((a, b) => {
    const at = Number(a.observedAt)
    const bt = Number(b.observedAt)
    if (at !== bt) return at - bt
    const ai = String(a.id)
    const bi = String(b.id)
    return ai < bi ? -1 : ai > bi ? 1 : 0
  })
  return sha256(canonicalJson({ orderingVersion: ORDERING_VERSION, events: facts }))
}

/* ------------------------------------------------------------------ */
/* Report                                                             */
/* ------------------------------------------------------------------ */

export interface QualityDistribution {
  good: number
  uncertain: number
  bad: number
}

export interface EquipmentReplayResult {
  equipmentId: string
  eventCount: number
  cycles: number
  completeCycles: number
  incompleteCycles: number
  anomalies: number
  quality: QualityDistribution
  activeCycleKeys: string[]
  cycleKeys: string[]
  ruleVersionSummary: { ruleVersion: string; cycles: number; avgMs: number; minMs: number; maxMs: number }[]
  cycleFingerprint: string
}

export interface LiveComparison {
  compared: boolean
  /** 线上对比是否可判定（无线上派生数据时为 unknown） */
  status: 'consistent' | 'inconsistent' | 'unknown' | 'not-compared'
  liveCycles: number
  replayCycles: number
  matched: number
  onlyInLive: string[]
  onlyInReplay: string[]
  changed: { cycleKey: string; field: string; live: unknown; replay: unknown }[]
}

export interface CompareModeResult {
  baselineRuleVersion: string
  candidateRuleVersion: string
  differences: { cycleKey: string; field: string; baseline: unknown; candidate: unknown }[]
  onlyInBaseline: string[]
  onlyInCandidate: string[]
  baselineCycles: number
  candidateCycles: number
}

export interface ReplayError {
  code: string
  message: string
  evidence?: Record<string, unknown>
}

export type VerificationStatus = 'consistent' | 'inconsistent' | 'not-applicable' | 'unknown'

export interface VerificationResult {
  /** 验证结论（与作业执行状态分离）：执行成功不代表验证一致 */
  status: VerificationStatus
  /** 是否真的与线上派生结果做了比对（compare 模式为 not-applicable） */
  compared: boolean
  mismatchCount: number
  onlyInLive: string[]
  onlyInReplay: string[]
  changed: { cycleKey: string; field: string; live: unknown; replay: unknown }[]
  note: string
}

export interface ReplayReport {
  schemaVersion: number
  mode: ReplayMode
  status: ReplayStatus
  input: {
    equipmentIds: string[]
    rangeFrom: number
    rangeTo: number
    eventCount: number
    eventDigest: string
    evaluationAt: number
    calculatorVersion: string
    orderingVersion: string
    configVersionId: string | null
    ruleVersions: string[]
  }
  equipment: EquipmentReplayResult[]
  live: LiveComparison
  verification: VerificationResult
  compare: CompareModeResult | null
  timeQuality: {
    observedAtRange: { first: number | null; last: number | null }
    receivedAtRange: { first: number | null; last: number | null }
    maxReceiveLagMs: number | null
    clockSource: string
    trusted: boolean
    note: string
  }
  errors: ReplayError[]
  /** 确定性摘要（排除时间戳/replayId 等易变字段） */
  digest: string
}

export function summarizeCycles(runtime: EquipmentRuntime): EquipmentReplayResult {
  const cycles = runtime.cycles
  const complete = cycles.filter((c) => c.status !== 'incomplete')
  const incomplete = cycles.filter((c) => c.status === 'incomplete')
  const quality: QualityDistribution = { good: 0, uncertain: 0, bad: 0 }
  for (const c of cycles) quality[c.quality] += 1

  const byRule = new Map<string, number[]>()
  for (const c of cycles) {
    const version = c.ruleVersion ?? 'unknown'
    const list = byRule.get(version) ?? []
    list.push(Math.round(c.metric.valueMs))
    byRule.set(version, list)
  }

  const ruleVersionSummary = [...byRule.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([ruleVersion, values]) => ({
      ruleVersion,
      cycles: values.length,
      avgMs: Math.round(values.reduce((a, b) => a + b, 0) / values.length),
      minMs: Math.min(...values),
      maxMs: Math.max(...values),
    }))

  const sortedCycles = [...cycles].sort((a, b) => (a.cycleKey ?? a.id).localeCompare(b.cycleKey ?? b.id))

  return {
    equipmentId: runtime.config.id,
    eventCount: runtime.cycles.length,
    cycles: cycles.length,
    completeCycles: complete.length,
    incompleteCycles: incomplete.length,
    anomalies: runtime.anomalies.length,
    quality,
    activeCycleKeys: runtime.state.activeCycle ? [runtime.state.activeCycle.cycleKey ?? runtime.state.activeCycle.id] : [],
    cycleKeys: sortedCycles.map((c) => c.cycleKey ?? c.id),
    ruleVersionSummary,
    cycleFingerprint: sha256(
      canonicalJson(
        sortedCycles.map((c) => ({
          key: c.cycleKey ?? c.id,
          metric: Math.round(c.metric.valueMs),
          total: Math.round(c.totalMs),
          status: c.status,
          quality: c.quality,
          ruleVersion: c.ruleVersion ?? null,
          segments: c.segments.map((s) => [s.key, Math.round(s.durationMs)]),
        })),
      ),
    ),
  }
}

export function compareCycleSets(
  live: CycleRecord[],
  replay: CycleRecord[],
): LiveComparison {
  const keyOf = (c: CycleRecord) => c.cycleKey ?? c.id
  const liveMap = new Map(live.map((c) => [keyOf(c), c]))
  const replayMap = new Map(replay.map((c) => [keyOf(c), c]))
  const onlyInLive: string[] = []
  const onlyInReplay: string[] = []
  const changed: LiveComparison['changed'] = []
  let matched = 0

  for (const [key, liveCycle] of liveMap) {
    const replayCycle = replayMap.get(key)
    if (!replayCycle) {
      onlyInLive.push(key)
      continue
    }
    matched += 1
    const fields: [string, unknown, unknown][] = [
      ['metricMs', Math.round(liveCycle.metric.valueMs), Math.round(replayCycle.metric.valueMs)],
      ['totalMs', Math.round(liveCycle.totalMs), Math.round(replayCycle.totalMs)],
      ['status', liveCycle.status, replayCycle.status],
      ['quality', liveCycle.quality, replayCycle.quality],
      ['ruleVersion', liveCycle.ruleVersion ?? null, replayCycle.ruleVersion ?? null],
    ]
    for (const [field, a, b] of fields) {
      if (canonicalJson(a) !== canonicalJson(b)) changed.push({ cycleKey: key, field, live: a, replay: b })
    }
  }
  for (const key of replayMap.keys()) {
    if (!liveMap.has(key)) onlyInReplay.push(key)
  }

  const mismatch = onlyInLive.length + onlyInReplay.length + changed.length
  return {
    compared: true,
    status: mismatch === 0 ? 'consistent' : 'inconsistent',
    liveCycles: live.length,
    replayCycles: replay.length,
    matched,
    onlyInLive: onlyInLive.sort(),
    onlyInReplay: onlyInReplay.sort(),
    changed: changed.sort((a, b) => (a.cycleKey + a.field).localeCompare(b.cycleKey + b.field)),
  }
}
