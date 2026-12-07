import type { EquipmentConfig, EquipmentRuntime } from '../../../src/models/types'
import type {
  AcquisitionHealthRecord,
  CycleDto,
  DataGap,
  EquipmentStateDto,
  HealthDto,
  PhaseDto,
  SignalEventDto,
} from '../../../src/models/contract'
import { metricDefinitionOf, observedAtOf, receivedAtOf, timePair } from '../../../src/models/contract'

export function signalEventToDto(ev: Extract<import('../../../src/models/types').EquipmentEvent, { kind: 'signal' }>): SignalEventDto {
  return {
    eventId: ev.id,
    dedupeKey: ev.dedupeKey ?? ev.id,
    equipmentId: ev.equipmentId,
    pointId: ev.pointId,
    channel: ev.channel,
    level: ev.level,
    edge: ev.edge,
    observedAt: timePair(observedAtOf(ev)),
    receivedAt: timePair(receivedAtOf(ev)),
    sequence: ev.sequence ?? null,
    quality: ev.quality,
    collectorId: ev.collectorId ?? null,
    schemaVersion: ev.schemaVersion ?? 1,
  }
}

export function cycleToDto(c: EquipmentRuntime['cycles'][number]): CycleDto {
  const def = metricDefinitionOf(c.metric.key)
  return {
    cycleKey: c.cycleKey ?? `${c.equipmentId}|${Math.round(c.startAt)}|${c.ruleVersion ?? 'unknown'}`,
    equipmentId: c.equipmentId,
    kind: c.kind,
    metric: {
      key: c.metric.key,
      label: c.metric.label,
      valueMs: Math.round(c.metric.valueMs),
      unit: 'ms',
      definitionVersion: def?.version ?? 'v1',
    },
    startedAt: timePair(c.startAt),
    endedAt: timePair(c.endAt),
    totalMs: Math.round(c.totalMs),
    segments: c.segments.map((s) => ({
      key: s.key,
      label: s.label,
      startAt: timePair(s.startAt),
      endAt: timePair(s.endAt),
      durationMs: Math.round(s.durationMs),
    })),
    status: c.status,
    statusNote: c.statusNote ?? null,
    quality: c.quality,
    ruleVersion: c.ruleVersion ?? 'unknown',
    evidenceEventIds: c.evidenceEventIds ?? [],
  }
}

export function phaseToDto(p: EquipmentRuntime['phases'][number]): PhaseDto {
  return {
    phaseId: p.id,
    equipmentId: p.equipmentId,
    phase: p.phase,
    enteredAt: timePair(p.enteredAt),
    exitedAt: p.exitedAt == null ? null : timePair(p.exitedAt),
    durationMs: Math.round(p.durationMs),
    inferred: p.inferred,
    ruleVersion: p.ruleVersion,
    evidenceEventIds: p.evidenceEventIds,
    quality: p.quality,
  }
}

export function stateToDto(runtime: EquipmentRuntime): EquipmentStateDto {
  const { state, config } = runtime
  // 设备状态来自持久化记录：`lastCommAt` 过旧说明采集已停止，记录里的 online 属历史状态
  const ageMs = state.lastCommAt == null ? null : Date.now() - state.lastCommAt
  const stale = ageMs === null ? state.commStatus !== 'offline' : ageMs > COMM_STALE_MS
  return {
    equipmentId: config.id,
    commStatus: state.commStatus,
    stale,
    ageMs,
    phase: state.phase,
    phaseLabel: state.phaseLabel,
    phaseSince: state.phaseSince == null ? null : timePair(state.phaseSince),
    phaseInferred: state.phaseInferred,
    points: runtime.points.map((p) => {
      const ps = state.points[p.id]
      return {
        pointId: p.id,
        channel: p.channel,
        name: p.name,
        level: ps?.level ?? 0,
        active: ps?.active ?? false,
        quality: ps?.quality ?? 'good',
      }
    }),
    quality: state.quality,
    qualityReason: state.qualityReason,
    lastCommAt: state.lastCommAt == null ? null : timePair(state.lastCommAt),
    evaluatedAt: timePair(runtime.stats.windowEnd),
    activeCycle: state.activeCycle
      ? {
          cycleKey:
            state.activeCycle.cycleKey ??
            `${state.activeCycle.equipmentId}|${Math.round(state.activeCycle.startAt)}|${runtime.rule.version}`,
          startedAt: timePair(state.activeCycle.startAt),
          elapsedMs: Math.round(state.activeCycle.totalMs),
        }
      : null,
  }
}

/**
 * 采集健康 DTO。
 * `health === null` 表示**没有采集健康记录**（Collector 未上报 / 服务刚启动）：
 * 此时必须返回 unknown，不得默认 online/good（P005.3 F04）。
 *
 * **新鲜度**：健康记录是 Collector 上报的**最后状态**；若其信号/更新时间超过阈值，说明采集已停止，
 * 记录里的 `online` 属于历史状态。DTO 增加 `stale` / `ageMs`，UI 不得把过期记录当成"设备通信正常"。
 */
const COMM_STALE_MS = Number(process.env.FORGEPULSE_COMM_STALE_MS ?? 120_000)

export function healthToDto(
  health: AcquisitionHealthRecord | null,
  gaps: DataGap[],
  unknown?: { equipmentId: string; reason: string },
): HealthDto {
  const openGap = gaps.find((g) => g.toAt == null) ?? null
  if (!health) {
    return {
      equipmentId: unknown?.equipmentId ?? '',
      commStatus: 'unknown',
      lastSuccessAt: null,
      lastSignalAt: null,
      latencyMs: null,
      consecutiveFailures: 0,
      quality: 'unknown',
      gapStartedAt: null,
      updatedAt: 0,
      updatedAtIso: new Date(0).toISOString(),
      gap: null,
      healthSource: 'none',
      stale: true,
      ageMs: null,
      signalAgeMs: null,
      unknownReason: unknown?.reason ?? '尚无采集健康记录',
    }
  }
  // 新鲜度只看**通信**（Collector 心跳/轮询成功的 lastSuccessAt，其次健康上报时间 updatedAt），
  // 与"最近信号变化 lastSignalAt"分开：设备静止但轮询正常时，lastSignalAt 很旧也不代表通信中断。
  const newestComm = health.lastSuccessAt ?? health.updatedAt
  const ageMs = Number.isFinite(newestComm) && newestComm > 0 ? Date.now() - newestComm : null
  const signalAgeMs = health.lastSignalAt === null ? null : Date.now() - health.lastSignalAt
  return {
    ...health,
    updatedAtIso: new Date(health.updatedAt).toISOString(),
    stale: ageMs === null ? true : ageMs > COMM_STALE_MS,
    ageMs,
    signalAgeMs,
    gap: openGap
      ? {
          id: openGap.id,
          fromAt: new Date(openGap.fromAt).toISOString(),
          toAt: null,
          reason: openGap.reason,
        }
      : null,
    healthSource: 'record',
  }
}

export function equipmentToDto(config: EquipmentConfig) {
  return {
    equipmentId: config.id,
    kind: config.kind,
    code: config.code,
    name: config.name,
    line: config.line,
    modbus: {
      host: config.modbus.host,
      port: config.modbus.port,
      unitId: config.modbus.unitId,
      pollIntervalMs: config.modbus.pollIntervalMs,
      timeoutMs: config.modbus.timeoutMs,
    },
    ruleVersion: config.rule.version,
    ruleVerified: config.rule.verified,
    points: config.points.map((p) => ({
      pointId: p.id,
      channel: p.channel,
      name: p.name,
      sensorName: p.sensorName,
      registerType: p.registerType,
      address: p.address,
      activeLevel: p.activeLevel,
      triggerEdge: p.triggerEdge,
      role: p.role,
      verified: p.verified,
      simulated: p.simulated,
    })),
  }
}
