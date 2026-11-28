import type { DataQuality, EquipmentConfig, EquipmentEvent, EquipmentRuntime } from '../../../src/models/types'
import {
  buildAcquisitionHealth,
  deriveDataGaps,
  findOutOfOrder,
  normalizeEvent,
  observedAtOf,
  sortEventsDeterministic,
} from '../../../src/models/contract'
import type { AcquisitionHealthRecord, DataGap } from '../../../src/models/contract'
import type { Repository } from '../db/repository'
import { computeSnapshot } from '../domain/engine'

export interface IngestResult {
  batchId: string
  receivedAt: number
  eventCount: number
  inserted: number
  duplicates: number
  outOfOrderCount: number
  /** 本次真正写入的新事件（供 SSE 精确推送，重复事件不推送） */
  insertedEvents: EquipmentEvent[]
  derived: RecomputeResult[]
}

export interface RecomputeResult {
  equipmentId: string
  runtime: EquipmentRuntime
  health: AcquisitionHealthRecord
  gaps: DataGap[]
  storedCycles: number
  storedPhases: number
}

export interface IngestOptions {
  collectorId?: string
  receivedAt?: number
  batchId?: string
  /** 摄入后是否立即重算并落库派生结果（默认 true） */
  recompute?: boolean
  now?: number
}

/**
 * 采集摄入服务（P002 最小实现）。
 *
 * 职责边界：
 *   - 只做「规范化 → 幂等写入事实 → 触发重算 → 落库派生结果」；
 *   - 不实现任何阶段/周期算法（唯一入口是 domain/engine.ts）；
 *   - 不虚构事件：断线期间只记录缺口，不生成动作。
 */
export class IngestionService {
  private batchSeq = 0

  constructor(
    private readonly repo: Repository,
    private readonly configs: EquipmentConfig[],
    private readonly options: {
      defaultCollectorId?: string
      /** 事件成功持久化后的回调（API 层用于 SSE 推送；失败不影响写入） */
      onPersisted?: (events: EquipmentEvent[], info: { batchId: string; receivedAt: number }) => void
    } = {},
  ) {}

  /** 写入一批事件（幂等），可选立即重算 */
  ingest(events: EquipmentEvent[], opts: IngestOptions = {}): IngestResult {
    const receivedAt = opts.receivedAt ?? Date.now()
    const collectorId = opts.collectorId ?? this.options.defaultCollectorId ?? 'collector-01'
    this.batchSeq += 1
    const batchId = opts.batchId ?? `batch-${receivedAt}-${this.batchSeq}`

    const normalized = events.map((ev, index) =>
      normalizeEvent(ev, { receivedAt, collectorId, sequence: ev.sequence ?? index }),
    )
    const outOfOrder = findOutOfOrder(normalized)

    const { inserted, duplicates, insertedEvents } = this.repo.transaction(() => this.repo.insertEvents(normalized))

    this.repo.recordBatch({
      batchId,
      collectorId,
      receivedAt,
      eventCount: normalized.length,
      insertedCount: inserted,
      duplicateCount: duplicates,
      outOfOrderCount: outOfOrder.length,
      note: outOfOrder.length ? '存在乱序事件，已按 observedAt 稳定排序重算' : '',
    })

    const derived = opts.recompute === false ? [] : this.recomputeAll(opts.now ?? receivedAt)

    if (insertedEvents.length > 0 && this.options.onPersisted) {
      try {
        this.options.onPersisted(insertedEvents, { batchId, receivedAt })
      } catch {
        // 推送失败不影响已持久化事实
      }
    }

    return {
      batchId,
      receivedAt,
      eventCount: normalized.length,
      inserted,
      duplicates,
      outOfOrderCount: outOfOrder.length,
      insertedEvents,
      derived,
    }
  }

  /** 全量重算（从数据库读事实，保证"重启后一致"） */
  recomputeAll(now: number): RecomputeResult[] {
    return this.configs.map((config) => this.recompute(config, now))
  }

  recompute(config: EquipmentConfig, now: number): RecomputeResult {
    const events = this.repo.loadEvents({ equipmentId: config.id })
    const { runtime, comm } = computeSnapshot(config, events, now)

    const health = buildAcquisitionHealth({
      equipmentId: config.id,
      comm,
      events,
      now,
      staleSignalMs: config.rule.staleSignalMs,
      consecutiveFailures: comm.status === 'offline' ? 3 : 0,
    })
    const gaps = deriveDataGaps(events, config.id)

    this.repo.transaction(() => {
      this.repo.upsertCycles(runtime.cycles, config.rule.version)
      this.repo.upsertPhases(runtime.phases)
      this.repo.upsertState({
        equipmentId: config.id,
        commStatus: runtime.state.commStatus,
        phase: runtime.state.phase,
        phaseSince: runtime.state.phaseSince,
        phaseInferred: runtime.state.phaseInferred,
        quality: runtime.state.quality,
        qualityReason: runtime.state.qualityReason,
        activeCycleKey: runtime.state.activeCycle?.cycleKey ?? null,
        lastSuccessAt: runtime.state.lastCommAt,
        updatedAt: now,
      })
      this.repo.upsertHealth(health)
      this.repo.replaceGaps(config.id, gaps)
    })

    return {
      equipmentId: config.id,
      runtime,
      health,
      gaps,
      storedCycles: runtime.cycles.length,
      storedPhases: runtime.phases.length,
    }
  }

  /* ---------------- 查询（供 API 与验证脚本） ---------------- */

  listEvents(filter: { equipmentId?: string; from?: number; to?: number; pointId?: string; limit?: number }) {
    return sortEventsDeterministic(this.repo.loadEvents(filter))
  }

  listCycles(filter: { equipmentId?: string; from?: number; to?: number; limit?: number }) {
    return this.repo.loadCycles(filter)
  }

  listPhases(filter: { equipmentId?: string; limit?: number }) {
    return this.repo.loadPhases(filter)
  }

  health(equipmentId: string): { health: AcquisitionHealthRecord | undefined; gaps: DataGap[] } {
    return {
      health: this.repo.loadHealth(equipmentId)[0],
      gaps: this.repo.loadGaps(equipmentId),
    }
  }

  /** 事件质量分布（用于健康检查与验证） */
  qualityBreakdown(equipmentId?: string): Record<DataQuality, number> {
    const events = this.repo.loadEvents({ equipmentId })
    const counter: Record<DataQuality, number> = { good: 0, uncertain: 0, bad: 0 }
    for (const ev of events) counter[ev.quality] += 1
    return counter
  }

  lastObservedAt(equipmentId: string): number | null {
    const events = this.repo.loadEvents({ equipmentId, limit: 1 })
    if (events.length === 0) return null
    return observedAtOf(events[events.length - 1])
  }
}
