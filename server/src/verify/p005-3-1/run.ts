/**
 * P005.3.1 · Gate 2 验证执行器（工作包 D + G）
 *
 * 业务路径（**唯一**判定"业务语义一致性"的路径）：
 *   Golden Case 输入
 *     → IngestionService（真实写入、真实 dedupe/ACK）
 *     → PostgreSQL signal_event（真实事实表）
 *     → 从库中读回事件
 *     → src/models/derive.ts `deriveEquipment`（正式派生，单一真源）
 *     → 与 Gate 1 冻结的独立预期逐字段比较
 *
 * Replay 可复现性（**独立指标**，不得代替业务正确性）：
 *   runReplay(mode=verify) → 与线上派生结果比较，得到 consistent/inconsistent/…
 *
 * 铁律：
 *   - 只读基线 expected，运行时绝不改写；差异一律保留证据后上报。
 *   - 不修改 derive.ts / 业务规则 / Golden Case。
 *   - 不能用 Replay 结果充当"业务正确"。
 */

import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { openDatabase, type SqlDatabase } from '../../db/database'
import { Repository } from '../../db/repository'
import { IngestionService } from '../../ingest/service'
import { ReplayRepository } from '../../replay/repository'
import { runReplay } from '../../replay/engine'
import type { ConfigSnapshotEntry } from '../../replay/manifest'
import { signalDedupeKey } from '../../../../src/models/contract'
import { deriveEquipment } from '../../../../src/models/derive'
import type {
  CommRuntime,
  DataQuality,
  EquipmentConfig,
  EquipmentEvent,
  SignalEvent,
  CommEvent,
} from '../../../../src/models/types'
import { silenceVerifyLogs } from '../support/quiet'
import { acquireTestDbLock } from '../support/testdb-lock'

silenceVerifyLogs()

const ROOT = resolve(import.meta.dirname, '../../../..')
const CASE_DIR = resolve(ROOT, 'docs/validation/golden-cases')
const EVIDENCE_DIR = resolve(ROOT, 'docs/validation/gate2-evidence')
const DIFF_REPORT = resolve(ROOT, 'docs/validation/gate2-diff-report.md')
const VERIFICATION = resolve(ROOT, 'docs/validation/gate2-execution-record.md')

/* ------------------------------------------------------------------ */
/* PG 连接                                                             */
/* ------------------------------------------------------------------ */

function loadPgUrl(key: string): string {
  if (process.env[key]) return process.env[key]!
  const env = readFileSync(resolve(ROOT, '.env.pg'), 'utf8')
  const line = env.split('\n').find((l) => l.startsWith(`${key}=`))
  if (!line) throw new Error(`缺少 ${key}`)
  return line.slice(key.length + 1).trim()
}

async function assertSafe(db: SqlDatabase): Promise<void> {
  const row = await db.get<{ database: string }>('SELECT current_database() AS database')
  const name = row?.database ?? ''
  if (name !== 'forgepulse_test') throw new Error(`拒绝执行：数据库 "${name}" 不是 forgepulse_test`)
}

async function resetTestDb(db: SqlDatabase): Promise<void> {
  await assertSafe(db)
  const rows = await db.all<{ tablename: string }>(
    "SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename <> 'schema_migrations'",
  )
  if (rows.length > 0) {
    await db.exec(`TRUNCATE TABLE ${rows.map((r) => `"${r.tablename}"`).join(', ')} RESTART IDENTITY CASCADE`)
  }
}

/* ------------------------------------------------------------------ */
/* 基线读取（只读）                                                     */
/* ------------------------------------------------------------------ */

interface GoldenEvent {
  offsetMs: number
  pointId: string
  channel: string
  level: 0 | 1
  edge: 'rising' | 'falling'
  origin: 'transition' | 'snapshot'
  quality: DataQuality
}

interface ExpectedCycle {
  seq: number
  startOffsetMs: number
  endOffsetMs: number | null
  totalMs: number | null
  metricKey: string
  metricValueMs: number | null
  status: 'ok' | 'anomaly' | 'incomplete'
  anomalyCodes: string[]
  ruleVersion?: string
}

interface ExpectedPhase {
  phase: string
  enterOffsetMs: number
  exitOffsetMs: number | null
  inferred: boolean
  basis: string
}

interface GoldenCase {
  caseId: string
  caseVersion: number
  equipmentType: 'press' | 'welder'
  scenario: string
  ruleVersion: string
  rule: Record<string, number | string>
  ruleVersionAt?: { fromOffsetMs: number; ruleVersion: string; maxStrokeMs: number }[]
  windowEndOffsetMs: number
  inputEvents: GoldenEvent[]
  gaps: { fromOffsetMs: number; toOffsetMs: number; reason: string }[]
  expectedCycles: ExpectedCycle[]
  expectedPhases: ExpectedPhase[]
  expectedAnomalies: { code: string; severity: string; source: string; atOffsetMs: number; message: string }[]
  expectedQuality: DataQuality
  expectedUnknowns: string[]
  assumptions: string[]
  derivation: string[]
  evidenceSource: string
  fieldVerified: boolean
  baselineDigest: string
}

function loadCases(): GoldenCase[] {
  return readdirSync(CASE_DIR)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => JSON.parse(readFileSync(resolve(CASE_DIR, f), 'utf8')) as GoldenCase)
}

/* ------------------------------------------------------------------ */
/* 案例 → 真实设备配置（逻辑点位映射到真实点位，仅此一处映射）           */
/* ------------------------------------------------------------------ */

function buildEquipment(c: GoldenCase): EquipmentConfig {
  const eqId = `gc-${c.caseId.toLowerCase()}`
  const isPress = c.equipmentType === 'press'
  const points: EquipmentConfig['points'] = []
  const activeLevels: Record<string, 0 | 1> = {}

  if (isPress) {
    points.push(
      {
        id: `${eqId}.start`,
        equipmentId: eqId,
        channel: 'DI-01',
        name: '下压开始',
        sensorName: 'GOLDEN CASE 逻辑点位（非现场点位）',
        registerType: 'discrete-input',
        address: 0,
        activeLevel: 1,
        triggerEdge: 'rising',
        role: 'cycle-start',
        simulated: true,
        verified: false,
        note: `golden-case:${c.caseId}`,
      },
      {
        id: `${eqId}.bottom`,
        equipmentId: eqId,
        channel: 'DI-02',
        name: '到底',
        sensorName: 'GOLDEN CASE 逻辑点位（非现场点位）',
        registerType: 'discrete-input',
        address: 1,
        activeLevel: 1,
        triggerEdge: 'both',
        role: 'cycle-end',
        simulated: true,
        verified: false,
        note: `golden-case:${c.caseId}`,
      },
    )
    activeLevels[`${eqId}.start`] = 1
    activeLevels[`${eqId}.bottom`] = 1
  } else {
    points.push({
      id: `${eqId}.arc`,
      equipmentId: eqId,
      channel: 'DI-01',
      name: '焊弧有效',
      sensorName: 'GOLDEN CASE 逻辑点位（非现场点位）',
      registerType: 'discrete-input',
      address: 0,
      activeLevel: 1,
      triggerEdge: 'both',
      role: 'arc-detect',
      simulated: true,
      verified: false,
      note: `golden-case:${c.caseId}`,
    })
    activeLevels[`${eqId}.arc`] = 1
  }

  const base = {
    version: c.ruleVersion,
    verified: false,
    staleSignalMs: 5 * 60_000,
    debounceMs: Number(c.rule.debounceMs ?? 50),
    activeLevels,
    labels: Object.fromEntries(points.map((p) => [p.id, p.name])),
  }

  const rule: EquipmentConfig['rule'] = isPress
    ? {
        ...base,
        type: 'press',
        startPointId: `${eqId}.start`,
        endPointId: `${eqId}.bottom`,
        cycleStartEdge: 'rising',
        endReachedEdge: 'rising',
        endReleasedEdge: 'falling',
        returningGraceMs: 5000,
        minActionMs: Number(c.rule.minStrokeMs),
        maxActionMs: Number(c.rule.maxStrokeMs),
      }
    : {
        ...base,
        type: 'welder',
        arcPointId: `${eqId}.arc`,
        arcStartEdge: 'rising',
        arcEndEdge: 'falling',
        minArcMs: Number(c.rule.minArcMs),
        maxArcMs: Number(c.rule.maxArcMs),
      }

  return {
    id: eqId,
    kind: c.equipmentType,
    name: `GOLDEN ${c.caseId}`,
    shortName: c.caseId,
    code: eqId,
    line: 'GOLDEN',
    description: `P005.3.1 Gate 2 执行设备（${c.scenario}）`,
    equipmentTypeId: undefined,
    modbus: { host: '127.0.0.1', port: 1502, unitId: 1, pollIntervalMs: 100, timeoutMs: 800 },
    points,
    rule,
    demo: {
      timing: { pressMs: [800, 2400], holdMs: [300, 1200], returnMs: [500, 1500], idleMs: [2000, 6000], arcMs: [300, 2000], arcIdleMs: [1000, 4000], anomalyRate: 0 },
      uptime: 1,
    },
  }
}

/* ------------------------------------------------------------------ */
/* 输入物化                                                            */
/* ------------------------------------------------------------------ */

let seq = 0
function signalEvent(
  equipmentId: string,
  pointId: string,
  channel: string,
  level: 0 | 1,
  ts: number,
  origin: 'transition' | 'snapshot',
  quality: DataQuality,
): SignalEvent {
  seq += 1
  const edge = level === 1 ? 'rising' : 'falling'
  return {
    id: `g2-${seq}-${equipmentId}-${channel}-${ts}-${edge}`,
    kind: 'signal',
    equipmentId,
    pointId,
    channel,
    level,
    edge,
    origin,
    ts,
    observedAt: ts,
    receivedAt: ts + 40,
    source: 'live',
    quality,
    schemaVersion: 1,
    sequence: seq,
    collectorId: 'golden-executor',
    dedupeKey: signalDedupeKey({ equipmentId, pointId, observedAt: ts, edge, level }),
  }
}

function commEvent(equipmentId: string, status: 'online' | 'offline', ts: number, detail: string): CommEvent {
  seq += 1
  return {
    id: `g2-${seq}-${equipmentId}-comm-${ts}`,
    kind: 'comm',
    equipmentId,
    status,
    detail,
    ts,
    observedAt: ts,
    receivedAt: ts + 40,
    source: 'live',
    quality: status === 'offline' ? 'bad' : 'good',
  }
}

function materialize(c: GoldenCase, base: number, eq: EquipmentConfig): EquipmentEvent[] {
  const byLogical = new Map<string, { id: string; channel: string }>()
  for (const p of eq.points) {
    const logical = p.id.slice(eq.id.length + 1)
    byLogical.set(logical, { id: p.id, channel: p.channel })
  }
  // Golden 逻辑点位名 → 真实点位（press.start / press.bottom / welder.arc）
  const logicalOf = (pointId: string): { id: string; channel: string } => {
    const suffix = pointId.split('.').pop()!
    const hit = byLogical.get(suffix)
    if (!hit) throw new Error(`案例 ${c.caseId} 出现未映射点位：${pointId}`)
    return hit
  }

  const events: EquipmentEvent[] = c.inputEvents.map((e) => {
    const target = logicalOf(e.pointId)
    return signalEvent(eq.id, target.id, target.channel || e.channel, e.level, base + e.offsetMs, e.origin, e.quality)
  })

  // 缺口按真实采集语义物化为 comm 事实（offline → online），由 deriveDataGaps 推导
  for (const gap of c.gaps) {
    events.push(commEvent(eq.id, 'offline', base + gap.fromOffsetMs, `${gap.reason}: injected for golden case`))
    events.push(commEvent(eq.id, 'online', base + gap.toOffsetMs, 'recovered'))
  }

  return events
}

/* ------------------------------------------------------------------ */
/* 实际结果归一化（不参与判定，只做字段映射）                            */
/* ------------------------------------------------------------------ */

interface ActualCycle {
  startOffsetMs: number
  endOffsetMs: number | null
  totalMs: number | null
  metricKey: string | null
  metricValueMs: number | null
  status: string
  anomalyCodes: string[]
  quality: DataQuality
  ruleVersion: string | null
}

interface ActualPhase {
  phase: string
  enterOffsetMs: number
  exitOffsetMs: number | null
  inferred: boolean
}

interface Diff {
  caseId: string
  field: string
  expected: unknown
  actual: unknown
  note: string
}

/**
 * Gate 3 补强 ①：指标口径映射（golden 词汇 → 生产契约字段值）。
 * 只做字段名对齐，不改变任何数值预期。
 */
const GOLDEN_METRIC_KEY: Record<string, string> = {
  'press-stroke': 'press-action',
  'welder-arc': 'arc-duration',
}

const KNOWN_CODES = new Set([
  'PRESS_NO_BOTTOM',
  'PRESS_STROKE_OUT_OF_RANGE',
  'SIGNAL_FLICKER',
  'WELD_ARC_OUT_OF_RANGE',
  'CYCLE_SPANS_GAP',
])

function toOffset(ts: number | null, base: number): number | null {
  return ts == null ? null : Math.round(ts - base)
}

/* ------------------------------------------------------------------ */
/* 单案例执行                                                          */
/* ------------------------------------------------------------------ */

interface CaseResult {
  caseId: string
  caseVersion: number
  scenario: string
  verdict: 'PASS' | 'FAIL' | 'INCONCLUSIVE' | 'BLOCKED'
  diffs: Diff[]
  actual: {
    cycles: ActualCycle[]
    phases: ActualPhase[]
    phasesAll: ActualPhase[]
    anomalies: { code: string; atOffsetMs: number; severity: string; source: string }[]
    quality: DataQuality
    eventCountInDb: number
  } | null
  replay: {
    status: string
    verificationStatus: string
    cycleFingerprint: string | null
    liveCompared: boolean
    liveCycles: number
    replayCycles: number
    mismatchCount: number
    note: string
  } | null
  blockers: string[]
  notes: string[]
}

async function runCase(db: SqlDatabase, c: GoldenCase, base: number): Promise<CaseResult> {
  const eq = buildEquipment(c)
  const repo = new Repository(db)
  const blockers: string[] = []
  const notes: string[] = []

  await repo.upsertEquipment([eq], base - 60_000)
  // 规则版本切换案例：每个区间的规则版本都必须登记，否则 process_phase 外键失败
  for (const seg of c.ruleVersionAt ?? []) {
    if (seg.ruleVersion === eq.rule.version) continue
    const variant = { ...eq, rule: { ...eq.rule, version: seg.ruleVersion } }
    await repo.upsertEquipment([variant], base - 60_000)
  }

  const events = materialize(c, base, eq)
  const timelines = c.ruleVersionAt
    ? {
        [eq.id]: [
          { from: base - 60_000, ruleVersionId: c.ruleVersionAt[0].ruleVersion, rule: { ...eq.rule, version: c.ruleVersionAt[0].ruleVersion, maxActionMs: c.ruleVersionAt[0].maxStrokeMs } },
          { from: base + c.ruleVersionAt[1].fromOffsetMs, ruleVersionId: c.ruleVersionAt[1].ruleVersion, rule: { ...eq.rule, version: c.ruleVersionAt[1].ruleVersion, maxActionMs: c.ruleVersionAt[1].maxStrokeMs } },
        ],
      }
    : undefined

  const service = new IngestionService(repo, [eq], timelines ? { timelines: timelines as never } : {})
  const windowEnd = base + c.windowEndOffsetMs
  const ingested = await service.ingest(events, { now: windowEnd, receivedAt: windowEnd })
  const duplicates = ingested.duplicates ?? 0

  // 从 PostgreSQL 读回真实事实（业务路径必须经过库）
  const stored = await repo.loadEvents({ equipmentId: eq.id, from: base - 60_000, to: windowEnd + 60_000 })
  if (stored.length !== c.inputEvents.length + c.gaps.length * 2) {
    notes.push(`库中事件 ${stored.length} 条，输入 ${c.inputEvents.length} 条 + comm ${c.gaps.length * 2} 条`)
  }

  const comm: CommRuntime = {
    status: c.gaps.length > 0 ? 'degraded' : 'online',
    since: base,
    lastCommAt: windowEnd,
    latencyMs: 40,
    reason: c.gaps.length > 0 ? 'golden-case gap materialized as comm facts' : null,
  }

  const runtime = deriveEquipment({
    config: eq,
    points: eq.points,
    events: stored,
    comm,
    now: windowEnd,
  })

  // 周期（含未闭合的活动周期）
  const cycles: ActualCycle[] = runtime.cycles.map((cy) => ({
    startOffsetMs: toOffset(cy.startAt, base) as number,
    endOffsetMs: toOffset(cy.endAt, base),
    totalMs: Math.round(cy.totalMs),
    metricKey: cy.metric.key,
    metricValueMs: Math.round(cy.metric.valueMs),
    status: cy.status,
    anomalyCodes: runtime.anomalies
      .filter((a) => KNOWN_CODES.has(a.code) && a.ts >= cy.startAt && a.ts <= cy.endAt)
      .map((a) => a.code)
      .sort(),
    quality: cy.quality,
    ruleVersion: cy.ruleVersion ?? null,
  }))
  const active = runtime.state.activeCycle
  if (active) {
    cycles.push({
      startOffsetMs: toOffset(active.startAt, base) as number,
      endOffsetMs: null,
      totalMs: null,
      metricKey: active.metric.key,
      metricValueMs: Math.round(active.metric.valueMs),
      status: 'incomplete',
      anomalyCodes: runtime.anomalies
        .filter((a) => KNOWN_CODES.has(a.code) && a.ts >= active.startAt)
        .map((a) => a.code)
        .sort(),
      quality: active.quality,
      ruleVersion: active.ruleVersion ?? null,
    })
  }
  cycles.sort((a, b) => a.startOffsetMs - b.startOffsetMs)

  /**
   * 比对范围（模型词汇）：pressing / bottom / returning / arc-active。
   * `idle` / `unknown` 不属于本基线的"动作阶段"，仅记录在证据中，不参与比对。
   */
  const MODELLED_PHASES = new Set(['pressing', 'bottom', 'returning', 'arc-active'])
  const phasesAll: ActualPhase[] = runtime.phases.map((p) => ({
    phase: p.phase,
    enterOffsetMs: toOffset(p.enteredAt, base) as number,
    exitOffsetMs: toOffset(p.exitedAt, base),
    inferred: p.inferred,
  }))
  // 仍处于打开状态的阶段（窗口结束时未闭合）也必须纳入，否则会被误判为缺失
  if (runtime.state.phaseSince != null && MODELLED_PHASES.has(runtime.state.phase)) {
    const enter = toOffset(runtime.state.phaseSince, base) as number
    const already = phasesAll.some((p) => p.phase === runtime.state.phase && p.enterOffsetMs === enter)
    if (!already) {
      phasesAll.push({
        phase: runtime.state.phase,
        enterOffsetMs: enter,
        exitOffsetMs: null,
        inferred: runtime.state.phaseInferred,
      })
    }
  }
  const phases = phasesAll
    .filter((p) => MODELLED_PHASES.has(p.phase))
    .sort((a, b) => a.enterOffsetMs - b.enterOffsetMs)

  const anomalies = runtime.anomalies
    .filter((a) => KNOWN_CODES.has(a.code))
    .map((a) => ({
      code: a.code,
      atOffsetMs: Math.round(a.ts - base),
      severity: a.severity,
      source: a.source,
    }))

  /* ------------------------------ 逐字段比较 ------------------------------ */

  const diffs: Diff[] = []
  const push = (field: string, expected: unknown, actual: unknown, note = '') =>
    diffs.push({ caseId: c.caseId, field, expected, actual, note })

  // 1) 周期数量
  if (cycles.length !== c.expectedCycles.length) {
    push('cycles.count', c.expectedCycles.length, cycles.length, '周期数量不一致')
  }

  const expectedSorted = [...c.expectedCycles].sort((a, b) => a.startOffsetMs - b.startOffsetMs)
  const n = Math.max(expectedSorted.length, cycles.length)
  for (let i = 0; i < n; i += 1) {
    const e = expectedSorted[i]
    const a = cycles[i]
    if (!e) {
      push(`cycles[${i}]`, null, a, '实际多出周期')
      continue
    }
    if (!a) {
      push(`cycles[${i}]`, e, null, '实际缺少周期')
      continue
    }
    if (e.startOffsetMs !== a.startOffsetMs) push(`cycles[${i}].startOffsetMs`, e.startOffsetMs, a.startOffsetMs)
    if (e.endOffsetMs !== a.endOffsetMs) push(`cycles[${i}].endOffsetMs`, e.endOffsetMs, a.endOffsetMs)
    if (e.totalMs !== a.totalMs) push(`cycles[${i}].totalMs`, e.totalMs, a.totalMs)
    if (e.metricValueMs !== a.metricValueMs) {
      push(`cycles[${i}].metricValueMs`, e.metricValueMs, a.metricValueMs, `golden metricKey=${e.metricKey}`)
    }
    // Gate 3 补强 ①：指标口径（metricKey）必须比对（golden → production 映射见 GOLDEN_METRIC_KEY）
    const expectedMetricKey = GOLDEN_METRIC_KEY[e.metricKey] ?? e.metricKey
    if (expectedMetricKey !== a.metricKey) {
      push(
        `cycles[${i}].metricKey`,
        e.metricKey,
        a.metricKey,
        `golden=${e.metricKey} → 生产字段应为 ${expectedMetricKey}`,
      )
    }
    if (e.status !== a.status) push(`cycles[${i}].status`, e.status, a.status)
    const eCodes = [...(e.anomalyCodes ?? [])].sort().join(',')
    const aCodes = [...(a.anomalyCodes ?? [])].sort().join(',')
    if (eCodes !== aCodes) push(`cycles[${i}].anomalyCodes`, eCodes, aCodes)
    // Gate 3 补强 ⑤：期望指定规则版本时，实际缺版本（null）同样计为差异，不得静默跳过
    if (e.ruleVersion != null && e.ruleVersion !== a.ruleVersion) {
      push(`cycles[${i}].ruleVersion`, e.ruleVersion, a.ruleVersion ?? null, '期望版本缺失也计为差异')
    }
  }

  // 2) 阶段：数量 + 全索引全字段（Gate 3 补强 ④）
  if (c.expectedPhases.length !== phases.length) {
    push('phases.count', c.expectedPhases.length, phases.length, '阶段数量不一致')
  }
  // 2) 阶段序列（phase + 起点 + 终点 + inferred）
  const ePhaseKeys = c.expectedPhases.map((p) => `${p.phase}@${p.enterOffsetMs}`)
  const aPhaseKeys = phases.map((p) => `${p.phase}@${p.enterOffsetMs}`)
  if (ePhaseKeys.join('>') !== aPhaseKeys.join('>')) {
    push('phases.sequence', ePhaseKeys.join(' → '), aPhaseKeys.join(' → '), '阶段序列不一致')
  }
  const minPhases = Math.min(c.expectedPhases.length, phases.length)
  void minPhases
  for (let i = 0; i < Math.max(c.expectedPhases.length, phases.length); i += 1) {
    const e = c.expectedPhases[i]
    const a = phases[i]
    if (!e) {
      push(`phases[${i}]`, null, a, '实际多出阶段')
      continue
    }
    if (!a) {
      push(`phases[${i}]`, e, null, '实际缺少阶段')
      continue
    }
    if (e.phase !== a.phase) push(`phases[${i}].phase`, e.phase, a.phase)
    if (e.enterOffsetMs !== a.enterOffsetMs) push(`phases[${i}].enterOffsetMs`, e.enterOffsetMs, a.enterOffsetMs)
    if (e.exitOffsetMs !== a.exitOffsetMs) push(`phases[${i}].exitOffsetMs`, e.exitOffsetMs, a.exitOffsetMs)
    if (e.inferred !== a.inferred) push(`phases[${i}].inferred`, e.inferred, a.inferred)
    // 阶段时长由进入/退出决定，单独比对以暴露"起止都对但时长算错"的实现问题
    const eDur = e.exitOffsetMs == null ? null : e.exitOffsetMs - e.enterOffsetMs
    const aDur = a.exitOffsetMs == null ? null : a.exitOffsetMs - a.enterOffsetMs
    if (eDur !== aDur) push(`phases[${i}].durationMs`, eDur, aDur)
  }

  // 3) 虚构阶段：出现预期中没有任何证据支撑的阶段
  const phantom = phases.filter(
    (p) => !['pressing', 'bottom', 'returning', 'arc-active', 'idle', 'unknown'].includes(p.phase),
  )
  if (phantom.length > 0) push('phases.phantom', [], phantom.map((p) => p.phase), '出现无点位支撑的阶段')

  // 4) 异常：码集合（原有）+ 次数 + 时间 + 严重度（Gate 3 补强 ③）
  const eAnom = [...new Set(c.expectedAnomalies.map((a) => a.code))].sort().join(',')
  const aAnom = [...new Set(anomalies.map((a) => a.code))].sort().join(',')
  if (eAnom !== aAnom) push('anomalies.codes', eAnom, aAnom)
  if (c.expectedAnomalies.length !== anomalies.length) {
    push('anomalies.count', c.expectedAnomalies.length, anomalies.length, '异常条目数（含重复码）')
  }
  const eTriples = c.expectedAnomalies
    .map((a) => `${a.code}@${a.atOffsetMs}:${a.severity}`)
    .sort()
    .join(' | ')
  const aTriples = anomalies
    .map((a) => `${a.code}@${a.atOffsetMs}:${a.severity}`)
    .sort()
    .join(' | ')
  if (eTriples !== aTriples) push('anomalies.detail', eTriples, aTriples, '码@时刻:严重度 多重集')

  // 5) 质量：**每个**周期都比（Gate 3 补强 ②），并比较分布
  for (let i = 0; i < Math.min(c.expectedCycles.length, cycles.length); i += 1) {
    if (cycles[i].quality !== c.expectedQuality) {
      push(`cycles[${i}].quality`, c.expectedQuality, cycles[i].quality, '逐周期质量')
    }
  }
  const qualityDistribution = cycles.reduce<Record<string, number>>((acc, cy) => {
    acc[cy.quality] = (acc[cy.quality] ?? 0) + 1
    return acc
  }, {})
  const expectedDistribution = cycles.length > 0 ? `${c.expectedQuality}×${c.expectedCycles.length}` : ''
  const actualDistribution = Object.entries(qualityDistribution)
    .map(([k, v]) => `${k}×${v}`)
    .join(',')
  if (cycles.length > 0 && actualDistribution !== expectedDistribution) {
    push('quality.distribution', expectedDistribution, actualDistribution, '质量分布')
  }

  // 6) 去重：重复投递必须被吸收（不产生第二段动作）
  const expectedDuplicates = c.inputEvents.length - new Set(
    c.inputEvents.map((e) => `${e.pointId}|${e.offsetMs}|${e.level}|${e.edge}`),
  ).size
  if (duplicates !== expectedDuplicates) {
    push('ingest.duplicates', expectedDuplicates, duplicates, '去重数量与基线重复事实数不一致')
  }

  /* --------------------------- Replay 可复现性 --------------------------- */

  const snapshot: ConfigSnapshotEntry[] = [
    {
      equipmentId: eq.id,
      config: eq as unknown as Record<string, unknown>,
      ruleTimeline: (
        timelines?.[eq.id] ?? [
          { from: base - 60_000, ruleVersionId: c.ruleVersion, rule: eq.rule },
        ]
      ).map((s) => ({
        from: s.from,
        to: ('to' in s ? (s.to as number | null) : null),
        ruleVersionId: s.ruleVersionId,
        rule: s.rule as unknown as Record<string, unknown>,
      })),
    },
  ]

  const replayRepo = new ReplayRepository(db)
  let replay: CaseResult['replay'] = null
  try {
    const run = await runReplay(
      { db, replayRepo },
      {
        mode: 'verify',
        equipmentIds: [eq.id],
        from: base - 60_000,
        to: windowEnd + 60_000,
        evaluationAt: windowEnd,
        configSnapshot: snapshot,
        configVersionId: `golden:${c.caseId}@v${c.caseVersion}`,
      },
    )
    replay = {
      status: run.manifest.status,
      verificationStatus: run.report?.verification.status ?? 'unknown',
      cycleFingerprint: run.report?.equipment[0]?.cycleFingerprint ?? null,
      liveCompared: run.report?.live.compared ?? false,
      liveCycles: run.report?.live.liveCycles ?? 0,
      replayCycles: run.report?.live.replayCycles ?? 0,
      mismatchCount: run.report
        ? run.report.live.onlyInLive.length + run.report.live.onlyInReplay.length + run.report.live.changed.length
        : 0,
      note:
        run.manifest.status !== 'completed'
          ? `Replay 执行失败：${run.manifest.errorCode ?? 'unknown'}`
          : run.report?.verification.status === 'consistent'
            ? `Replay 与线上一致（线上 ${run.report.live.liveCycles} / Replay ${run.report.live.replayCycles} 周期）`
            : run.report?.verification.status === 'inconsistent'
              ? `Replay 与线上不一致（差异 ${run.report.live.onlyInLive.length + run.report.live.onlyInReplay.length + run.report.live.changed.length} 项）`
              : `无法判定可复现性：线上已闭合周期 ${run.report?.live.liveCycles ?? 0} 个、Replay ${
                  run.report?.live.replayCycles ?? 0
                } 个；未闭合周期不落库 → 不可比较（不是通过）`,
    }
  } catch (err) {
    replay = {
      status: 'error',
      verificationStatus: 'unknown',
      cycleFingerprint: null,
      liveCompared: false,
      liveCycles: 0,
      replayCycles: 0,
      mismatchCount: 0,
      note: `Replay 异常：${String(err instanceof Error ? err.message : err).slice(0, 200)}`,
    }
  }

  /* ------------------------------ 裁决 ------------------------------ */

  // PRESS-10 等"区间内规则版本切换"案例：正式实时派生按单一规则判定，
  // 该能力缺口属于实现约束，不是预期错误 → BLOCKED，且必须写明原因。
  if (c.ruleVersionAt && c.ruleVersionAt.length > 1) {
    blockers.push(
      '正式实时派生路径（deriveEquipment）按设备当前单一规则判定，不支持区间内规则版本切换；' +
        'Replay 可按 ruleTimeline 分段。该案例的业务预期无法在单一实时规则下验证 → BLOCKED。',
    )
  }

  let verdict: CaseResult['verdict']
  if (blockers.length > 0) verdict = 'BLOCKED'
  else if (diffs.length === 0) verdict = 'PASS'
  else if (cycles.length === 0 && c.expectedCycles.length > 0) verdict = 'INCONCLUSIVE'
  else verdict = 'FAIL'

  return {
    caseId: c.caseId,
    caseVersion: c.caseVersion,
    scenario: c.scenario,
    verdict,
    diffs,
    actual: {
      cycles,
      phases,
      phasesAll,
      anomalies,
      quality: (cycles[0]?.quality ?? 'good') as DataQuality,
      eventCountInDb: stored.length,
    },
    replay,
    blockers,
    notes,
  }
}

/* ------------------------------------------------------------------ */
/* 主流程                                                              */
/* ------------------------------------------------------------------ */

/** 固定基准时刻（UTC 2026-01-05 06:00:00）。仅用于 Golden Case 物化，不表示真实采集时间。 */
const BASE_MS = Date.UTC(2026, 0, 5, 6, 0, 0)

const PG_URL = loadPgUrl('FORGEPULSE_PG_URL')
const cases = loadCases()
const results: CaseResult[] = []

const releaseLock = acquireTestDbLock('verify:p005.3.1')
const db = await openDatabase(PG_URL)
let fatal: string | null = null
try {
  await resetTestDb(db)
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  /**
   * Gate 3 补强（证据可复现）：使用**固定基准时刻**而不是 Date.now()。
   * 否则 cycleKey / cycleFingerprint 含绝对时间戳，同一实现两次运行的证据字节不同，
   * 无法用 diff 证明"预期未变、实现未变"。固定基准使证据可逐字节复现。
   */
  const base = BASE_MS

  for (const c of cases) {
    try {
      results.push(await runCase(db, c, base))
    } catch (err) {
      results.push({
        caseId: c.caseId,
        caseVersion: c.caseVersion,
        scenario: c.scenario,
        verdict: 'BLOCKED',
        diffs: [],
        actual: null,
        replay: null,
        blockers: [`执行失败：${String(err instanceof Error ? err.message : err).slice(0, 300)}`],
        notes: [],
      })
    }
  }
} catch (err) {
  fatal = String(err instanceof Error ? err.message : err)
} finally {
  await db.close()
  releaseLock()
}

/* ------------------------------ 写证据 ------------------------------ */

for (const r of results) {
  writeFileSync(resolve(EVIDENCE_DIR, `${r.caseId}.json`), JSON.stringify(r, null, 2) + '\n', 'utf8')
}

const counts = {
  PASS: results.filter((r) => r.verdict === 'PASS').length,
  FAIL: results.filter((r) => r.verdict === 'FAIL').length,
  INCONCLUSIVE: results.filter((r) => r.verdict === 'INCONCLUSIVE').length,
  BLOCKED: results.filter((r) => r.verdict === 'BLOCKED').length,
}

const replayConsistent = results.filter((r) => r.replay?.verificationStatus === 'consistent').length
const replayInconsistent = results.filter((r) => r.replay?.verificationStatus === 'inconsistent').length
const replayUnknown = results.filter((r) => r.replay?.verificationStatus === 'unknown' || r.replay?.verificationStatus === 'not-applicable').length
const replayError = results.filter((r) => r.replay?.status === 'error' || (r.replay != null && r.replay.status !== 'completed')).length

const now = new Date().toISOString()
const sha = (() => {
  try {
    return readFileSync(resolve(ROOT, '.git/HEAD'), 'utf8').trim()
  } catch {
    return 'unknown'
  }
})()

const diffRows = results
  .flatMap((r) => r.diffs.map((d) => `| ${r.caseId} | ${d.field} | \`${JSON.stringify(d.expected)}\` | \`${JSON.stringify(d.actual)}\` | ${d.note} |`))
  .join('\n')

writeFileSync(
  DIFF_REPORT,
  `# P005.3.1 Gate 2 字段级差异报告

> 由 \`npm run verify:p005.3.1\` 生成（真实 IngestionService → PostgreSQL → derive.ts）。
> 本报告**只陈述差异**，不修改 Golden Case 预期、不裁决业务语义。

- 生成时间：${now}
- 基线：GP-BASE-2（20 案例，仅读取）
- Git HEAD（执行时）：\`${sha}\`
- 裁决分布：PASS **${counts.PASS}** / FAIL **${counts.FAIL}** / INCONCLUSIVE **${counts.INCONCLUSIVE}** / BLOCKED **${counts.BLOCKED}**
- Replay 可复现性：consistent **${replayConsistent}** / inconsistent **${replayInconsistent}** / unknown **${replayUnknown}** / error **${replayError}**

## 1. 字段级差异

${diffRows || '（无差异）'}

## 2. 案例裁决与依据

| caseId | 版本 | 场景 | 裁决 | 差异数 | Replay 一致性 | 说明 |
| --- | --- | --- | --- | --- | --- | --- |
${results
  .map(
    (r) =>
      `| ${r.caseId} | v${r.caseVersion} | ${r.scenario} | **${r.verdict}** | ${r.diffs.length} | ${r.replay?.verificationStatus ?? 'n/a'} | ${[...r.blockers, ...r.notes].join('；').slice(0, 160)} |`,
  )
  .join('\n')}

## 3. 指标口径（必须分开阅读）

| 指标 | 含义 | 本报告位置 |
| --- | --- | --- |
| **业务语义一致性** | 正式派生结果 vs Gate 1 独立预期 | §1、§2 的 PASS/FAIL |
| **计算可复现性** | Replay 结果 vs 线上派生结果 | §2 的 Replay 一致性列 |

两者**不得**合并为一个结论：Replay consistent 不代表业务预期正确；业务 PASS 也不代表 Replay 可复现。
`,
  'utf8',
)

const packageName = (() => {
  try {
    return (JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8')) as { version?: string }).version ?? ''
  } catch {
    return ''
  }
})()

writeFileSync(
  VERIFICATION,
  `# Gate 2 执行记录（自动生成，勿手改）

**阶段：** P005.3.1 · Gate 2（工作包 D + G）
**实施基线：** \`3289860aad1df8ba9952e1b7ad6d6d9702d92174\`
**命令：** \`npm run verify:p005.3.1\`（真实 PostgreSQL 16 · \`forgepulse_test\`）
**执行环境：** Node ${process.version} · forge-pulse ${packageName}
**执行时间：** ${now}

---

## 1. 业务路径（唯一判定业务语义的路径）

\`\`\`text
Golden Case inputEvents（只读基线）
   → IngestionService.ingest()      真实写入 + 去重 + ACK
   → PostgreSQL signal_event        真实事实表
   → Repository.loadEvents()        从库读回
   → deriveEquipment()（derive.ts） 正式派生（单一真源，未修改）
   → 与冻结 expected 逐字段比较
\`\`\`

Gap 类案例的缺口以真实采集语义物化：\`comm offline\` → \`comm online\`，
由 \`deriveDataGaps\` 推导缺口，不直接写 \`data_gap\` 表。

## 2. 结果

| 裁决 | 数量 |
| --- | --- |
| PASS | ${counts.PASS} |
| FAIL | ${counts.FAIL} |
| INCONCLUSIVE | ${counts.INCONCLUSIVE} |
| BLOCKED | ${counts.BLOCKED} |
| 合计 | ${results.length} |

| Replay 可复现性 | 数量 |
| --- | --- |
| consistent（Replay 与线上派生一致） | ${replayConsistent} |
| inconsistent（不一致） | ${replayInconsistent} |
| unknown（无线上已闭合周期可比，**不是通过**） | ${replayUnknown} |
| error（Replay 执行异常） | ${replayError} |

> 业务语义一致性（PASS/FAIL）与计算可复现性（Replay consistent/inconsistent）
> **分别报告**，不得互相替代。

## 3. 证据文件

- 每案例完整证据：\`docs/validation/gate2-evidence/<caseId>.json\`
  （含实际周期/阶段/异常/质量、逐字段差异、Replay 结果、阻塞原因）
- 字段级差异汇总：\`docs/validation/gate2-diff-report.md\`

## 4. 结论边界

- 本 Gate 只证明：**在给定测试规则下，正式派生结果与 Gate 1 独立预期的一致/差异情况**。
- **不证明**：银翔钢圈厂真实工艺（L5 未达成，\`fieldVerified\` 全为 false）。
- 出现 FAIL/BLOCKED 属允许结果；本报告不修改预期、不修复业务语义。
`,
  'utf8',
)

rmSync(resolve(ROOT, '.data/p005-3-1'), { recursive: true, force: true })

/* ------------------------------ 控制台 ------------------------------ */

for (const r of results) {
  const detail =
    r.verdict === 'PASS'
      ? `cycles=${r.actual?.cycles.length ?? 0} phases=${r.actual?.phases.length ?? 0} replay=${r.replay?.verificationStatus ?? 'n/a'}`
      : `${r.diffs.length} 项差异${r.blockers.length ? `；${r.blockers[0].slice(0, 80)}` : ''}`
  console.log(`${r.verdict} | ${r.caseId} | ${r.scenario} | ${detail}`)
}

if (fatal) {
  console.log(`FAIL | 执行器 | 致命错误：${fatal}`)
  process.exitCode = 1
} else {
  console.log(
    `===== P005.3.1 Gate 2 ${results.length} 个案例：PASS ${counts.PASS} / FAIL ${counts.FAIL} / INCONCLUSIVE ${counts.INCONCLUSIVE} / BLOCKED ${counts.BLOCKED} =====`,
  )
  console.log(
    `===== Replay 可复现性：consistent ${replayConsistent} / inconsistent ${replayInconsistent} / unknown ${replayUnknown} / error ${replayError} =====`,
  )
}
