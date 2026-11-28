import type {
  CommRuntime,
  CycleRecord,
  CycleSegment,
  DailyStats,
  DataQuality,
  DerivedAnomaly,
  EquipmentConfig,
  EquipmentEvent,
  EquipmentRuntime,
  EquipmentState,
  PhaseId,
  PointRuntimeState,
  ProcessPhaseRecord,
  SignalPointConfig,
  TimelineEntry,
  TrendPoint,
} from './types'
import { evaluatePhase, isActivePhase, isPointActive, labelOf } from './rules'
import { cycleIntersectsGap, deriveDataGaps, isSnapshotEvent } from './contract'
import { formatDuration, formatTime, startOfDay } from '../services/format'

interface DeriveInput {
  config: EquipmentConfig
  points: SignalPointConfig[]
  events: EquipmentEvent[]
  comm: CommRuntime
  now: number
  /** 趋势分桶粒度 */
  bucketMs?: number
}

interface OpenPressCycle {
  id: string
  seq: number
  startAt: number
  startEventId: string
  endEventId: string | null
  bottomAt: number | null
  bottomEventId: string | null
  releasedAt: number | null
  releaseEventId: string | null
  quality: DataQuality
  hasBadSignal: boolean
}

interface OpenArcCycle {
  id: string
  seq: number
  startAt: number
  startEventId: string
  endEventId: string | null
  quality: DataQuality
}

/**
 * 单一真源派生：所有页面读取的结果都来自同一份事件日志。
 * 事件日志（signal / comm / anomaly / info）→ 电平状态 → 动作阶段 → 周期 → 统计/趋势/时间轴。
 */
export function deriveEquipment(input: DeriveInput): EquipmentRuntime {
  const { config, points, events, comm, now } = input
  const bucketMs = input.bucketMs ?? 5 * 60 * 1000
  const rule = config.rule
  const pointMap = new Map(points.map((p) => [p.id, p]))
  // 通信缺口（由 comm 事件推出）：跨缺口的周期不能算作完整可信周期
  const gaps = deriveDataGaps(events, config.id)

  const levels: Record<string, 0 | 1> = {}
  const pointSince: Record<string, number | null> = {}
  const pointQuality: Record<string, DataQuality> = {}
  points.forEach((p) => {
    levels[p.id] = 0
    pointSince[p.id] = null
    pointQuality[p.id] = 'good'
  })

  let phase: PhaseId = 'idle'
  let phaseSince: number | null = null
  let lastEndReleaseAt: number | null = null
  const lastFlickerCheck: Record<string, { ts: number; level: 0 | 1 }> = {}

  let openPress: OpenPressCycle | null = null
  let openArc: OpenArcCycle | null = null

  const cycles: CycleRecord[] = []
  const phases: ProcessPhaseRecord[] = []
  const anomalies: DerivedAnomaly[] = []
  const timeline: TimelineEntry[] = []
  let seq = 0
  let activityMs = 0
  let signalEventCount = 0

  const pushTimeline = (entry: TimelineEntry) => {
    timeline.push(entry)
    if (timeline.length > 500) timeline.shift()
  }

  let phaseEnteredAt: number | null = null
  let phaseEnterEventId: string | null = null

  const setPhase = (next: PhaseId, ts: number, evidenceEventId?: string) => {
    if (next === phase) return
    if (isActivePhase(phase) && phaseSince != null) {
      activityMs += Math.max(0, ts - phaseSince)
    }
    if (phaseSince != null && phaseEnteredAt != null) {
      phases.push({
        id: `${config.id}|phase|${Math.round(phaseEnteredAt)}`,
        equipmentId: config.id,
        phase,
        enteredAt: phaseEnteredAt,
        exitedAt: ts,
        durationMs: Math.max(0, ts - phaseEnteredAt),
        inferred: phase === 'returning',
        ruleVersion: rule.version,
        evidenceEventIds: [phaseEnterEventId, evidenceEventId].filter((x): x is string => !!x),
        quality: 'good',
      })
    }
    phase = next
    phaseSince = ts
    phaseEnteredAt = ts
    phaseEnterEventId = evidenceEventId ?? null
  }

  const pushAnomaly = (
    a: Omit<DerivedAnomaly, 'equipmentId' | 'source'> & { source?: DerivedAnomaly['source'] },
  ) => {
    anomalies.push({
      equipmentId: config.id,
      source: a.source ?? 'cycle-rule',
      ...a,
    })
  }

  const buildPressSegments = (open: OpenPressCycle, endAt: number): CycleSegment[] => {
    const segments: CycleSegment[] = []
    if (open.bottomAt == null) {
      segments.push({
        key: 'pressing',
        label: '下压（未到到底）',
        startAt: open.startAt,
        endAt,
        durationMs: Math.max(0, endAt - open.startAt),
      })
      return segments
    }
    segments.push({
      key: 'pressing',
      label: '下压段',
      startAt: open.startAt,
      endAt: open.bottomAt,
      durationMs: Math.max(0, open.bottomAt - open.startAt),
    })
    const release = open.releasedAt ?? endAt
    segments.push({
      key: 'bottom',
      label: '到底保持',
      startAt: open.bottomAt,
      endAt: release,
      durationMs: Math.max(0, release - open.bottomAt),
    })
    if (endAt > release) {
      segments.push({
        key: 'return',
        label: '回位 / 待机',
        startAt: release,
        endAt,
        durationMs: Math.max(0, endAt - release),
      })
    }
    return segments
  }

  const closePress = (open: OpenPressCycle, endAt: number, endEventId?: string) => {
    open.endEventId = endEventId ?? open.endEventId
    const rulePress = rule.type === 'press' ? rule : null
    if (!rulePress) return
    const segments = buildPressSegments(open, endAt)
    const pressSegment = segments[0]
    const actionMs = pressSegment.durationMs
    const completed = open.bottomAt != null

    let status: CycleRecord['status'] = 'ok'
    let statusNote: string | undefined
    if (!completed) {
      status = 'incomplete'
      statusNote = '未检测到“到底”信号'
      pushAnomaly({
        id: `${open.id}-A`,
        ts: endAt,
        code: 'PRESS_NO_BOTTOM',
        message: '下压动作未检测到到底信号，动作周期不完整',
        severity: 'error',
      })
    } else if (actionMs < rulePress.minActionMs || actionMs > rulePress.maxActionMs) {
      status = 'anomaly'
      statusNote =
        actionMs < rulePress.minActionMs
          ? `下压段耗时低于下限 ${rulePress.minActionMs}ms`
          : `下压段耗时超过上限 ${rulePress.maxActionMs}ms`
      pushAnomaly({
        id: `${open.id}-A`,
        ts: endAt,
        code: 'PRESS_STROKE_OUT_OF_RANGE',
        message: statusNote,
        severity: 'warning',
      })
    }

    const gap = cycleIntersectsGap(open.startAt, endAt, gaps)
    if (gap) {
      status = 'incomplete'
      statusNote = `跨通信缺口（${formatDuration(gap.fromAt)}–${gap.toAt ? formatDuration(gap.toAt) : '进行中'}），周期不可信`
      pushAnomaly({
        id: `${open.id}-G`,
        ts: endAt,
        code: 'CYCLE_SPANS_GAP',
        message: '动作周期跨越通信缺口，期间的信号无法观测，不能作为正常周期',
        severity: 'error',
      })
    }

    const record: CycleRecord = {
      id: open.id,
      equipmentId: config.id,
      kind: 'press',
      seq: open.seq,
      startAt: open.startAt,
      endAt,
      totalMs: Math.max(0, endAt - open.startAt),
      metric: {
        key: 'press-action',
        label: '下压段耗时',
        valueMs: actionMs,
      },
      segments,
      status,
      statusNote,
      quality: gap ? 'bad' : open.hasBadSignal ? 'bad' : open.quality,
      cycleKey: `${config.id}|${Math.round(open.startAt)}|${rulePress.version}`,
      ruleVersion: rulePress.version,
      evidenceEventIds: [open.startEventId, open.bottomEventId, open.releaseEventId, open.endEventId].filter(
        (x): x is string => !!x,
      ),
    }
    cycles.push(record)
    pushTimeline({
      id: `${record.id}-t`,
      ts: endAt,
      type: 'cycle',
      title: `${config.code} 周期 #${record.seq} ${status === 'ok' ? '完成' : '异常'}`,
      detail: `${record.metric.label} ${formatDuration(record.metric.valueMs)} · 周期合计 ${formatDuration(record.totalMs)}`,
      tone: status === 'ok' ? 'ok' : status === 'anomaly' ? 'warn' : 'danger',
      meta: statusNote,
    })
  }

  const closeArc = (open: OpenArcCycle, endAt: number, endEventId?: string) => {
    open.endEventId = endEventId ?? open.endEventId
    if (rule.type !== 'welder') return
    const durationMs = Math.max(0, endAt - open.startAt)
    let status: CycleRecord['status'] = 'ok'
    let statusNote: string | undefined
    if (durationMs < rule.minArcMs) {
      status = 'anomaly'
      statusNote = `焊接时长低于下限 ${rule.minArcMs}ms`
    } else if (durationMs > rule.maxArcMs) {
      status = 'anomaly'
      statusNote = `焊接时长超过上限 ${rule.maxArcMs}ms`
    }
    const gap = cycleIntersectsGap(open.startAt, endAt, gaps)
    if (gap) {
      status = 'incomplete'
      statusNote = `跨通信缺口（焊弧区间被中断），焊接时长不可信`
      pushAnomaly({
        id: `${open.id}-G`,
        ts: endAt,
        code: 'CYCLE_SPANS_GAP',
        message: '焊接过程跨越通信缺口，焊弧时长不能作为正常焊接记录',
        severity: 'error',
      })
    } else if (status === 'anomaly') {
      pushAnomaly({
        id: `${open.id}-A`,
        ts: endAt,
        code: 'WELD_ARC_OUT_OF_RANGE',
        message: statusNote ?? '焊接时长异常',
        severity: 'warning',
      })
    }
    const record: CycleRecord = {
      id: open.id,
      equipmentId: config.id,
      kind: 'welder',
      seq: open.seq,
      startAt: open.startAt,
      endAt,
      totalMs: durationMs,
      metric: { key: 'arc-duration', label: '焊弧持续时间', valueMs: durationMs },
      segments: [
        {
          key: 'arc',
          label: '焊弧有效',
          startAt: open.startAt,
          endAt,
          durationMs,
        },
      ],
      status,
      statusNote,
      quality: gap ? 'bad' : open.quality,
      cycleKey: `${config.id}|${Math.round(open.startAt)}|${rule.version}`,
      ruleVersion: rule.version,
      evidenceEventIds: [open.startEventId, open.endEventId].filter((x): x is string => !!x),
    }
    cycles.push(record)
    pushTimeline({
      id: `${record.id}-t`,
      ts: endAt,
      type: 'cycle',
      title: `${config.code} 焊接记录 #${record.seq} ${status === 'ok' ? '完成' : '时长异常'}`,
      detail: `焊弧持续时间 ${formatDuration(durationMs)}`,
      tone: status === 'ok' ? 'ok' : 'warn',
      meta: statusNote,
    })
  }

  for (const ev of events) {
    if (ev.ts > now) break
    if (ev.kind === 'signal') {
      signalEventCount += 1
      const point = pointMap.get(ev.pointId)

      // 抖动检测：同一采集点在去抖窗口内来回跳变
      const prevFlicker = lastFlickerCheck[ev.pointId]
      const isFlicker =
        prevFlicker != null &&
        prevFlicker.level !== ev.level &&
        ev.ts - prevFlicker.ts <= rule.debounceMs * 2
      if (isFlicker) {
        pushAnomaly({
          id: `${config.id}-flicker-${ev.id}`,
          ts: ev.ts,
          code: 'SIGNAL_FLICKER',
          message: `${point?.channel ?? ev.pointId} 信号在 ${rule.debounceMs * 2}ms 内反复跳变，已按去抖处理`,
          severity: 'warning',
          source: 'signal-rule',
        })
        pointQuality[ev.pointId] = 'uncertain'
      }
      lastFlickerCheck[ev.pointId] = { ts: ev.ts, level: ev.level }

      levels[ev.pointId] = ev.level
      pointSince[ev.pointId] = ev.ts
      if (ev.quality === 'bad') pointQuality[ev.pointId] = 'bad'
      else if (ev.quality === 'uncertain' && pointQuality[ev.pointId] !== 'bad')
        pointQuality[ev.pointId] = 'uncertain'
      else if (pointQuality[ev.pointId] !== 'bad') pointQuality[ev.pointId] = 'good'

      pushTimeline({
        id: `${ev.id}-t`,
        ts: ev.ts,
        type: 'signal',
        title: `${ev.channel} ${point?.name ?? '未知点位'} → ${ev.level === 1 ? '高电平' : '低电平'}`,
        detail: `${ev.edge === 'rising' ? '上升沿' : '下降沿'} · ${formatTime(ev.ts)}`,
        tone:
          ev.quality === 'bad'
            ? 'danger'
            : ev.quality === 'uncertain'
              ? 'warn'
              : ev.level === 1
                ? 'info'
                : 'muted',
        meta: ev.quality !== 'good' ? `数据质量：${ev.quality === 'bad' ? '坏' : '存疑'}` : undefined,
      })

      // P004：未配置规则实现的设备只记录原始事件
      if (rule.type === 'unconfigured') {
        // 不产生阶段/周期，保持电平与质量跟踪
      } else if (isSnapshotEvent(ev)) {
        pushTimeline({
          id: `${ev.id}-snapshot`,
          ts: ev.ts,
          type: 'signal',
          title: `${ev.channel} ${point?.name ?? '未知点位'} 状态快照 → ${ev.level === 1 ? '高电平' : '低电平'}`,
          detail: `${ev.quality === 'uncertain' ? '通信恢复同步' : '首次采集同步'} · ${formatTime(ev.ts)}`,
          tone: ev.quality === 'uncertain' ? 'warn' : 'muted',
          meta: '快照事件不参与动作与周期识别',
        })
      } else if (rule.type === 'press') {
        const isStart = ev.pointId === rule.startPointId
        const isEnd = ev.pointId === rule.endPointId

        if (isStart && ev.edge === rule.cycleStartEdge) {
          if (openPress) closePress(openPress, ev.ts, ev.id)
          seq += 1
          openPress = {
            id: `${config.id}-C${seq}`,
            seq,
            startAt: ev.ts,
            startEventId: ev.id,
            endEventId: null,
            bottomAt: null,
            bottomEventId: null,
            releasedAt: null,
            releaseEventId: null,
            quality: ev.quality,
            hasBadSignal: ev.quality === 'bad',
          }
          setPhase('pressing', ev.ts, ev.id)
        } else if (isStart && ev.edge !== rule.cycleStartEdge) {
          // 下压信号复位 => 本次动作结束（回位完成），闭合周期
          if (openPress) {
            closePress(openPress, ev.ts, ev.id)
            openPress = null
          }
          setPhase('idle', ev.ts, ev.id)
        }

        if (isEnd && openPress) {
          if (ev.edge === rule.endReachedEdge && openPress.bottomAt == null) {
            openPress.bottomAt = ev.ts
            openPress.bottomEventId = ev.id
            setPhase('bottom', ev.ts, ev.id)
          } else if (ev.edge === rule.endReleasedEdge && openPress.bottomAt != null) {
            openPress.releasedAt = ev.ts
            openPress.releaseEventId = ev.id
            lastEndReleaseAt = ev.ts
            setPhase('returning', ev.ts, ev.id)
          }
          if (ev.quality === 'bad') openPress.hasBadSignal = true
        } else if (isEnd) {
          if (ev.edge === rule.endReleasedEdge) lastEndReleaseAt = ev.ts
        }
      } else {
        if (ev.pointId === rule.arcPointId) {
          if (ev.edge === rule.arcStartEdge) {
            if (openArc) closeArc(openArc, ev.ts, ev.id)
            seq += 1
            openArc = {
              id: `${config.id}-C${seq}`,
              seq,
              startAt: ev.ts,
              startEventId: ev.id,
              endEventId: null,
              quality: ev.quality,
            }
            setPhase('arc-active', ev.ts, ev.id)
          } else if (ev.edge === rule.arcEndEdge && openArc) {
            closeArc(openArc, ev.ts, ev.id)
            openArc = null
            setPhase('idle', ev.ts, ev.id)
          }
        }
      }
    } else if (ev.kind === 'anomaly') {
      pushAnomaly({
        id: ev.id,
        ts: ev.ts,
        code: ev.code,
        message: ev.message,
        severity: ev.severity,
        source: 'injected',
      })
      pushTimeline({
        id: `${ev.id}-t`,
        ts: ev.ts,
        type: 'anomaly',
        title: ev.message,
        detail: `异常代码 ${ev.code}`,
        tone: ev.severity === 'error' ? 'danger' : 'warn',
      })
    } else if (ev.kind === 'comm') {
      pushTimeline({
        id: `${ev.id}-t`,
        ts: ev.ts,
        type: 'comm',
        title: ev.status === 'offline' ? 'Modbus TCP 通信中断' : ev.status === 'degraded' ? '通信质量下降' : 'Modbus TCP 通信恢复',
        detail: ev.detail,
        tone: ev.status === 'offline' ? 'danger' : ev.status === 'degraded' ? 'warn' : 'ok',
        meta: ev.latencyMs != null ? `往返 ${ev.latencyMs}ms` : undefined,
      })
    } else if (ev.kind === 'info') {
      pushTimeline({
        id: `${ev.id}-t`,
        ts: ev.ts,
        type: 'info',
        title: ev.message,
        detail: '系统消息',
        tone: 'info',
      })
    }
  }

  /* ---------------- 实时状态 ---------------- */

  const commOffline = comm.status === 'offline'
  const stale =
    !commOffline && comm.lastCommAt != null && now - comm.lastCommAt > rule.staleSignalMs

  const live = commOffline
    ? { phase: 'unknown' as PhaseId, inferred: true }
    : evaluatePhase(config, levels, lastEndReleaseAt, now)

  let quality: DataQuality = 'good'
  let qualityReason: string | null = null

  if (rule.type === 'unconfigured') {
    quality = 'uncertain'
    qualityReason = `设备类型未配置规则实现（${rule.equipmentTypeCode ?? 'unknown'}）：仅记录原始事件，不派生阶段与周期`
  } else if (commOffline) {
    quality = 'bad'
    qualityReason = 'Modbus TCP 通信中断，界面展示的是最后一次已知状态'
  } else if (stale) {
    quality = 'bad'
    qualityReason = `超过 ${rule.staleSignalMs} ms 未收到通信心跳，数据可能已过期`
  } else if (live.phase === 'unknown') {
    quality = 'bad'
    qualityReason = '信号组合不合理（仅检测到底/焊弧信号而无起始信号）'
  } else if (comm.status === 'degraded') {
    quality = 'uncertain'
    qualityReason = '通信延迟升高，采样周期可能不稳定'
  }

  // 实时超时异常（进行中动作超过规则上限）
  if (rule.type === 'press' && live.phase === 'pressing' && phaseSince != null) {
    if (now - phaseSince > rule.maxActionMs) {
      if (quality === 'good') quality = 'uncertain'
      qualityReason =
        qualityReason ??
        `下压已持续 ${formatDuration(now - phaseSince)}，超过规则上限 ${rule.maxActionMs} ms 仍未检测到到底信号`
    }
  }
  if (rule.type === 'welder' && live.phase === 'arc-active' && phaseSince != null) {
    if (now - phaseSince > rule.maxArcMs) {
      if (quality === 'good') quality = 'uncertain'
      qualityReason =
        qualityReason ?? `焊弧已持续 ${formatDuration(now - phaseSince)}，超过规则上限 ${rule.maxArcMs} ms`
    }
  }

  const pointsState: Record<string, PointRuntimeState> = {}
  points.forEach((p) => {
    const level = levels[p.id] ?? 0
    pointsState[p.id] = {
      level,
      active: isPointActive(rule, p.id, level),
      since: pointSince[p.id] ?? null,
      quality: pointQuality[p.id] ?? 'good',
    }
  })

  let activeCycle: CycleRecord | null = null
  const cycleVisible =
    live.phase === 'pressing' || live.phase === 'bottom' || live.phase === 'returning'
  if (openPress && cycleVisible) {
    const segments = buildPressSegments(openPress, now)
    activeCycle = {
      id: openPress.id,
      equipmentId: config.id,
      kind: 'press',
      seq: openPress.seq,
      startAt: openPress.startAt,
      endAt: now,
      totalMs: Math.max(0, now - openPress.startAt),
      metric: {
        key: 'press-action',
        label: '下压段耗时',
        valueMs: segments[0].durationMs,
      },
      segments,
      status: 'ok',
      quality: openPress.quality,
    }
  } else if (openArc && live.phase === 'arc-active') {
    activeCycle = {
      id: openArc.id,
      equipmentId: config.id,
      kind: 'welder',
      seq: openArc.seq,
      startAt: openArc.startAt,
      endAt: now,
      totalMs: Math.max(0, now - openArc.startAt),
      metric: {
        key: 'arc-duration',
        label: '焊弧持续时间',
        valueMs: Math.max(0, now - openArc.startAt),
      },
      segments: [
        {
          key: 'arc',
          label: '焊弧有效',
          startAt: openArc.startAt,
          endAt: now,
          durationMs: Math.max(0, now - openArc.startAt),
        },
      ],
      status: 'ok',
      quality: openArc.quality,
    }
  }

  const phaseLabel = rule.type === 'unconfigured'
    ? '规则未配置 · 状态未知'
    : commOffline
    ? '通信中断 · 状态未知'
    : live.phase === 'unknown'
      ? '状态未知'
      : labelOf(rule, live.phase)

  const state: EquipmentState = {
    commStatus: comm.status,
    lastCommAt: comm.lastCommAt,
    latencyMs: comm.latencyMs,
    commSince: comm.since,
    phase: commOffline ? 'unknown' : live.phase,
    phaseLabel,
    phaseSince: phaseSince ?? (commOffline ? null : now),
    phaseInferred: live.inferred,
    points: pointsState,
    quality,
    qualityReason,
    stale,
    activeCycle,
  }

  /* ---------------- 统计 / 趋势 ---------------- */

  const firstEventTs = events.length > 0 ? events[0].ts : now
  const windowStart = Math.max(startOfDay(now), firstEventTs)
  const windowMs = Math.max(1, now - windowStart)

  const cyclesInWindow = cycles.filter((c) => c.startAt >= windowStart)
  const metricValues = cyclesInWindow.map((c) => c.metric.valueMs)
  const anomaliesInWindow = anomalies.filter((a) => a.ts >= windowStart)

  const stats: DailyStats = {
    signalEvents: signalEventCount,
    cycles: cyclesInWindow.length,
    anomalies: anomaliesInWindow.length,
    metricAvg: metricValues.length ? metricValues.reduce((a, b) => a + b, 0) / metricValues.length : null,
    metricMin: metricValues.length ? Math.min(...metricValues) : null,
    metricMax: metricValues.length ? Math.max(...metricValues) : null,
    activityRatioDemo: Math.min(1, activityMs / windowMs),
    windowStart,
    windowEnd: now,
  }

  const buckets = new Map<number, TrendPoint>()
  const bucketOf = (ts: number) => Math.floor(ts / bucketMs) * bucketMs
  for (let b = bucketOf(windowStart); b <= now; b += bucketMs) {
    buckets.set(b, { ts: b, events: 0, cycles: 0, anomalies: 0, metricAvg: null, activityMs: 0 })
  }
  const bucketMetrics = new Map<number, number[]>()
  for (const ev of events) {
    if (ev.kind !== 'signal') continue
    const bucket = buckets.get(bucketOf(ev.ts))
    if (!bucket) continue
    bucket.events += 1
  }
  for (const c of cyclesInWindow) {
    const bucket = buckets.get(bucketOf(c.startAt))
    if (!bucket) continue
    bucket.cycles += 1
    const list = bucketMetrics.get(bucket.ts) ?? []
    list.push(c.metric.valueMs)
    bucketMetrics.set(bucket.ts, list)
    const activeSegments = c.segments.filter((s) => s.key === 'arc' || s.key === 'pressing' || s.key === 'bottom')
    bucket.activityMs += activeSegments.reduce((a, s) => a + s.durationMs, 0)
  }
  for (const a of anomaliesInWindow) {
    const bucket = buckets.get(bucketOf(a.ts))
    if (!bucket) continue
    bucket.anomalies += 1
  }
  bucketMetrics.forEach((values, ts) => {
    const bucket = buckets.get(ts)
    if (!bucket) return
    bucket.metricAvg = values.reduce((a, b) => a + b, 0) / values.length
  })

  const trend = Array.from(buckets.values()).sort((a, b) => a.ts - b.ts)
  const timelineSorted = [...timeline].sort((a, b) => b.ts - a.ts).slice(0, 80)
  const anomaliesSorted = [...anomalies].sort((a, b) => b.ts - a.ts)

  return {
    config,
    points,
    rule,
    state,
    phases,
    cycles: [...cycles].sort((a, b) => b.startAt - a.startAt),
    anomalies: anomaliesSorted,
    timeline: timelineSorted,
    stats,
    trend,
  }
}
