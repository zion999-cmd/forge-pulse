import type {
  CommRuntime,
  CommStatus,
  CycleRecord,
  DataQuality,
  EquipmentEvent,
  MetricDefinition,
  ProcessPhaseRecord,
  SignalEvent,
} from './types'

/**
 * P002 统一事件契约（wire / storage 共用）
 *
 * 设计要点：
 * 1. 原始事实不可变：signal / comm / anomaly / info 事件一经写入不得修改，修正通过新事件表达。
 * 2. 幂等：同一条事实重复投递必须得到同一 dedupeKey，存储层以唯一约束去重。
 * 3. 时间语义：observedAt 为采集侧观测时刻（Modbus 无硬件时间戳时即轮询时刻），
 *    receivedAt 为业务层接收时刻；两者不得混用以表述“物理动作发生的精确时间”。
 * 4. 单一权威：阶段与周期只能由 src/models/derive.ts 产出，服务端与前端共用同一实现。
 */

export const CONTRACT_VERSION = 1 as const

/** 数据来源标识（采集端 / 模拟端），写入事件与幂等键，避免多源串号 */
export type CollectorId = string

/* ------------------------------------------------------------------ */
/* 时间与幂等                                                          */
/* ------------------------------------------------------------------ */

/** 观测时间：优先 observedAt，回退 ts */
export function observedAtOf(ev: Pick<EquipmentEvent, 'ts' | 'observedAt'>): number {
  return ev.observedAt ?? ev.ts
}

/** 接收时间：缺失时退化为观测时间（历史数据/模拟数据的常见情况） */
export function receivedAtOf(ev: Pick<EquipmentEvent, 'ts' | 'observedAt' | 'receivedAt'>): number {
  return ev.receivedAt ?? observedAtOf(ev)
}

/**
 * 信号事件幂等键：设备 + 点位 + 观测时刻 + 边沿 + 电平
 * 不含自增序号，因此重放、重启、重复投递都得到相同键。
 */
export function signalDedupeKey(input: {
  equipmentId: string
  pointId: string
  observedAt: number
  edge: 'rising' | 'falling'
  level: 0 | 1
}): string {
  return `${input.equipmentId}|${input.pointId}|${Math.round(input.observedAt)}|${input.edge}|${input.level}`
}

/** 任意事件的幂等键：信号按事实三元组，其余按 kind+ts+语义键 */
export function eventDedupeKey(ev: EquipmentEvent): string {
  switch (ev.kind) {
    case 'signal':
      return signalDedupeKey({
        equipmentId: ev.equipmentId,
        pointId: ev.pointId,
        observedAt: observedAtOf(ev),
        edge: ev.edge,
        level: ev.level,
      })
    case 'comm':
      return `${ev.equipmentId}|comm|${Math.round(observedAtOf(ev))}|${ev.status}`
    case 'anomaly':
      return `${ev.equipmentId}|anomaly|${Math.round(observedAtOf(ev))}|${ev.code}`
    case 'cycle':
      return `${ev.equipmentId}|cycle|${ev.cycleId}`
    case 'phase':
      return `${ev.equipmentId}|phase|${Math.round(observedAtOf(ev))}|${ev.phase}|${ev.action}`
    case 'info':
      return `${ev.equipmentId}|info|${Math.round(observedAtOf(ev))}|${ev.message}`
  }
}

/** 规范化：补齐观测/接收时间与幂等键（写入前调用一次，之后视为不可变） */
export function normalizeEvent(
  ev: EquipmentEvent,
  ctx: { receivedAt: number; collectorId: CollectorId; sequence?: number },
): EquipmentEvent {
  const observedAt = observedAtOf(ev)
  // R03：幂等键由服务端按事实重算，客户端传入值一律忽略（防止伪造/复用导致错误合并）
  const dedupeKey = eventDedupeKey(ev)
  return {
    ...ev,
    schemaVersion: ev.schemaVersion ?? CONTRACT_VERSION,
    observedAt,
    receivedAt: ev.receivedAt ?? ctx.receivedAt,
    sequence: ev.sequence ?? ctx.sequence,
    collectorId: ev.collectorId ?? ctx.collectorId,
    dedupeKey,
  }
}

/**
 * 稳定排序：observedAt 升序，同一时刻按 sequence、再按幂等键，保证乱序输入得到相同结果。
 */
export function sortEventsDeterministic(events: EquipmentEvent[]): EquipmentEvent[] {
  return [...events].sort((a, b) => {
    const d = observedAtOf(a) - observedAtOf(b)
    if (d !== 0) return d
    const sa = a.sequence ?? Number.MAX_SAFE_INTEGER
    const sb = b.sequence ?? Number.MAX_SAFE_INTEGER
    if (sa !== sb) return sa - sb
    return (a.dedupeKey ?? a.id).localeCompare(b.dedupeKey ?? b.id)
  })
}

/** 乱序检测：返回按到达顺序“观测时间倒退”的事件（用于诊断，不改写事实） */
export function findOutOfOrder(events: EquipmentEvent[]): EquipmentEvent[] {
  const out: EquipmentEvent[] = []
  let max = Number.NEGATIVE_INFINITY
  for (const ev of events) {
    const t = observedAtOf(ev)
    if (t < max) out.push(ev)
    else max = t
  }
  return out
}

/* ------------------------------------------------------------------ */
/* 周期键 / 指标定义                                                    */
/* ------------------------------------------------------------------ */

/**
 * 跨重算稳定的周期键。
 * 不使用自增序号（重算顺序变化会漂移），使用设备 + 起点观测时刻 + 规则版本。
 */
export function cycleKeyOf(input: {
  equipmentId: string
  startAt: number
  ruleVersion: string
}): string {
  return `${input.equipmentId}|${Math.round(input.startAt)}|${input.ruleVersion}`
}

export function withCycleKey(record: CycleRecord, ruleVersion: string): CycleRecord {
  return {
    ...record,
    ruleVersion: record.ruleVersion ?? ruleVersion,
    cycleKey: record.cycleKey ?? cycleKeyOf({ equipmentId: record.equipmentId, startAt: record.startAt, ruleVersion }),
  }
}

/** 指标定义：指标含义按设备类型区分，禁止跨设备合并 */
export const METRIC_DEFINITIONS: MetricDefinition[] = [
  {
    key: 'press-action',
    label: '下压段耗时',
    equipmentKind: 'press',
    unit: 'ms',
    formula: 'DI-02 到底边沿时间 − DI-01 起点边沿时间',
    version: 'press-action@1',
  },
  {
    key: 'arc-duration',
    label: '焊弧持续时间',
    equipmentKind: 'welder',
    unit: 'ms',
    formula: '焊弧检测下降沿时间 − 上升沿时间',
    version: 'arc-duration@1',
  },
]

export function metricDefinitionOf(key: string): MetricDefinition | undefined {
  return METRIC_DEFINITIONS.find((m) => m.key === key)
}

/* ------------------------------------------------------------------ */
/* 采集健康 / 数据缺口                                                  */
/* ------------------------------------------------------------------ */

export type GapReason = 'comm-loss' | 'ingest-failure' | 'db-unavailable'

/**
 * 数据缺口：软件无法凭自身恢复的事实缺口，只能标记。
 * 缺口期间不允许生成任何动作事件或周期（禁止虚构数据填补）。
 */
export interface DataGap {
  id: string
  equipmentId: string
  fromAt: number
  /** null 表示缺口在进行中 */
  toAt: number | null
  reason: GapReason
  /** 缺口期间的数据质量标记 */
  quality: DataQuality
  note: string
}

export interface AcquisitionHealthRecord {
  equipmentId: string
  commStatus: CommStatus
  lastSuccessAt: number | null
  lastSignalAt: number | null
  latencyMs: number | null
  consecutiveFailures: number
  quality: DataQuality
  /** 进行中的缺口起点 */
  gapStartedAt: number | null
  updatedAt: number
}

/* ------------------------------------------------------------------ */
/* API 传输对象                                                        */
/* ------------------------------------------------------------------ */

export interface ApiMeta {
  contractVersion: number
  generatedAt: string
  count?: number
  nextCursor?: string | null
}

export interface ApiSuccess<T> {
  data: T
  meta: ApiMeta
}

export interface ApiError {
  error: {
    code: ApiErrorCode
    message: string
    details?: Record<string, unknown>
  }
  meta: ApiMeta
}

export type ApiErrorCode =
  | 'invalid_argument'
  | 'not_found'
  | 'range_too_large'
  | 'unsupported_query'
  | 'internal'
  // P010 W5-B7：业务能力（只读运营视图 / 正式生产计数确认）的稳定错误码
  | 'unauthenticated'
  | 'forbidden'
  | 'business_conflict'
  | 'business_rejected'
  | 'integrity_failed'

/** 时间传输格式：毫秒时间戳（数值，无时区歧义）+ ISO-8601 UTC 字符串（人读） */
export interface TimePair {
  epochMs: number
  iso: string
}

export function timePair(epochMs: number): TimePair {
  return { epochMs, iso: new Date(epochMs).toISOString() }
}

export interface SignalEventDto {
  eventId: string
  dedupeKey: string
  equipmentId: string
  pointId: string
  channel: string
  level: 0 | 1
  edge: 'rising' | 'falling'
  observedAt: TimePair
  receivedAt: TimePair
  sequence: number | null
  quality: DataQuality
  collectorId: string | null
  schemaVersion: number
}

export interface CycleDto {
  cycleKey: string
  equipmentId: string
  kind: 'press' | 'welder'
  metric: { key: string; label: string; valueMs: number; unit: 'ms'; definitionVersion: string }
  startedAt: TimePair
  endedAt: TimePair
  totalMs: number
  segments: {
    key: string
    label: string
    startAt: TimePair
    endAt: TimePair
    durationMs: number
  }[]
  status: CycleRecord['status']
  statusNote: string | null
  quality: DataQuality
  ruleVersion: string
  evidenceEventIds: string[]
}

export interface PhaseDto {
  phaseId: string
  equipmentId: string
  phase: ProcessPhaseRecord['phase']
  enteredAt: TimePair
  exitedAt: TimePair | null
  durationMs: number
  inferred: boolean
  ruleVersion: string
  evidenceEventIds: string[]
  quality: DataQuality
}

export interface EquipmentStateDto {
  equipmentId: string
  commStatus: CommStatus
  phase: string
  phaseLabel: string
  phaseSince: TimePair | null
  phaseInferred: boolean
  points: { pointId: string; channel: string; name: string; level: 0 | 1; active: boolean; quality: DataQuality }[]
  quality: DataQuality
  qualityReason: string | null
  lastCommAt: TimePair | null
  evaluatedAt: TimePair
  activeCycle: { cycleKey: string; startedAt: TimePair; elapsedMs: number } | null
  /** 状态记录是否已过期（采集停止）：true 时不得显示为"通信正常" */
  stale?: boolean
  /** 距最近一次通信的毫秒数（无记录时为 null） */
  ageMs?: number | null
}

export interface HealthDto {
  equipmentId: string
  /** unknown 表示"没有采集健康记录"，不得与 online/good 混为一谈（P005.3 F04） */
  commStatus: CommStatus | 'unknown'
  lastSuccessAt: number | null
  lastSignalAt: number | null
  latencyMs: number | null
  consecutiveFailures: number
  quality: DataQuality | 'unknown'
  gapStartedAt: number | null
  updatedAt: number
  updatedAtIso: string
  gap: { id: string; fromAt: string; toAt: string | null; reason: GapReason } | null
  /** record：有真实采集健康记录；none：未知（未上报） */
  healthSource: 'record' | 'none'
  /**
   * 健康记录是否已过期（采集停止）。
   * `true` 时记录中的 `online` 只是**历史状态**，页面不得显示为"设备通信正常"。
   */
  stale?: boolean
  /** 距最近一次**成功通信**（Collector 心跳/轮询）的毫秒数（无记录时为 null） */
  ageMs?: number | null
  /** 距最近一次**信号变化**的毫秒数；设备静止时该值会持续增大，不代表通信中断 */
  signalAgeMs?: number | null
  unknownReason?: string
}

/**
 * 从事件序列重建通信状态（纯函数；与 Provider 的内存状态口径一致）。
 * asOf 为求值时刻：晚于该时刻的事件不得影响历史快照（as-of 语义）。
 */
export function deriveCommFromEvents(
  events: EquipmentEvent[],
  equipmentId: string,
  fallbackNow: number,
  asOf: number = Number.POSITIVE_INFINITY,
): CommRuntime {
  let status: CommStatus = 'online'
  let since = fallbackNow
  let lastCommAt: number | null = null
  let latencyMs: number | null = null
  let reason: string | null = null

  for (const ev of events) {
    if (ev.equipmentId !== equipmentId) continue
    if (ev.kind !== 'comm') continue
    const t = observedAtOf(ev)
    if (t > asOf) continue
    status = ev.status
    since = t
    reason = ev.status === 'offline' ? ev.detail : null
    if (ev.status !== 'offline') {
      lastCommAt = t
      latencyMs = ev.latencyMs ?? null
    }
  }
  return { status, since, lastCommAt, latencyMs, reason }
}

/** 由信号事件汇总采集健康（不替代 comm 事件，仅补足心跳/缺口信息） */
export function buildAcquisitionHealth(input: {
  equipmentId: string
  comm: CommRuntime
  events: EquipmentEvent[]
  now: number
  staleSignalMs: number
  consecutiveFailures?: number
}): AcquisitionHealthRecord {
  const { equipmentId, comm, events, now, staleSignalMs } = input
  let lastSignalAt: number | null = null
  for (const ev of events) {
    if (ev.equipmentId !== equipmentId || ev.kind !== 'signal') continue
    const t = observedAtOf(ev)
    if (lastSignalAt == null || t > lastSignalAt) lastSignalAt = t
  }

  const offline = comm.status === 'offline'
  const stale = !offline && comm.lastCommAt != null && now - comm.lastCommAt > staleSignalMs

  let quality: DataQuality = 'good'
  if (offline || stale) quality = 'bad'
  else if (comm.status === 'degraded') quality = 'uncertain'

  const gapStartedAt = offline ? comm.since : null

  return {
    equipmentId,
    commStatus: comm.status,
    lastSuccessAt: comm.lastCommAt,
    lastSignalAt,
    latencyMs: comm.latencyMs,
    consecutiveFailures: input.consecutiveFailures ?? (offline ? 3 : 0),
    quality,
    gapStartedAt,
    updatedAt: now,
  }
}

/** 由通信事件推导缺口列表（offline → online 之间为一段缺口） */
export function deriveDataGaps(events: EquipmentEvent[], equipmentId: string): DataGap[] {
  const commEvents = events
    .filter((ev) => ev.equipmentId === equipmentId && ev.kind === 'comm')
    .map((ev) => ({ ev, t: observedAtOf(ev) }))
    .sort((a, b) => a.t - b.t)

  const gaps: DataGap[] = []
  let openAt: number | null = null
  let openDetail = ''

  for (const { ev, t } of commEvents) {
    if (ev.kind !== 'comm') continue
    if (ev.status === 'offline' && openAt == null) {
      openAt = t
      openDetail = ev.detail
    } else if (ev.status !== 'offline' && openAt != null) {
      gaps.push({
        id: `${equipmentId}|gap|${Math.round(openAt)}`,
        equipmentId,
        fromAt: openAt,
        toAt: t,
        reason: 'comm-loss',
        quality: 'bad',
        note: openDetail,
      })
      openAt = null
    }
  }
  if (openAt != null) {
    gaps.push({
      id: `${equipmentId}|gap|${Math.round(openAt)}`,
      equipmentId,
      fromAt: openAt,
      toAt: null,
      reason: 'comm-loss',
      quality: 'bad',
      note: openDetail,
    })
  }
  return gaps
}

/** 是否为电平快照事件（首次同步/恢复同步），不参与动作识别 */
export function isSnapshotEvent(ev: EquipmentEvent): boolean {
  return ev.kind === 'signal' && ev.origin === 'snapshot'
}

/**
 * 周期是否与通信缺口相交（P003.1 F04）。
 * 相交周期的起止跨越了未知区间，不得作为完整、可信的正常周期。
 */
export function cycleIntersectsGap(startAt: number, endAt: number, gaps: DataGap[]): DataGap | null {
  for (const gap of gaps) {
    const gapEnd = gap.toAt ?? Number.POSITIVE_INFINITY
    if (startAt <= gapEnd && endAt >= gap.fromAt) return gap
  }
  return null
}

/** 判断事件是否落在缺口区间内（缺口内不得派生周期） */
export function isWithinGap(ts: number, gaps: DataGap[]): boolean {
  return gaps.some((g) => ts >= g.fromAt && (g.toAt == null || ts <= g.toAt))
}

export type { SignalEvent }
