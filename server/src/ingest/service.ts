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
import type { RuleTimelineEntry } from '../../../src/models/domain/plantConfig'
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
      /** 设备规则版本时间线：历史周期按"起点所在区间"的版本计算（P005 §7） */
      timelines?: Record<string, RuleTimelineEntry[]>
    } = {},
  ) {}

  /** 写入一批事件（幂等），可选立即重算 */
  async ingest(events: EquipmentEvent[], opts: IngestOptions = {}): Promise<IngestResult> {
    const receivedAt = opts.receivedAt ?? Date.now()
    const collectorId = opts.collectorId ?? this.options.defaultCollectorId ?? 'collector-01'
    this.batchSeq += 1
    const batchId = opts.batchId ?? `batch-${receivedAt}-${this.batchSeq}`

    const normalized = events.map((ev, index) =>
      normalizeEvent(ev, { receivedAt, collectorId, sequence: ev.sequence ?? index }),
    )
    const outOfOrder = findOutOfOrder(normalized)

    /**
     * R04：事实写入与批次账本在**同一事务**内完成。
     * 账本写入失败 → 事实一并回滚（不会出现"有事实、无账本"的半成品）。
     * 派生计算仍在独立事务中（可重放），不参与事实事务。
     */
    const { inserted, duplicates, insertedEvents } = await this.repo.transaction(async (repo) => {
      const result = await repo.insertEvents(normalized)
      await repo.recordBatch({
        batchId,
        collectorId,
        receivedAt,
        eventCount: normalized.length,
        insertedCount: result.inserted,
        duplicateCount: result.duplicates,
        outOfOrderCount: outOfOrder.length,
        note: outOfOrder.length ? '存在乱序事件，已按 observedAt 稳定排序重算' : '',
      })
      return result
    })

    const derived = opts.recompute === false ? [] : await this.recomputeAll(opts.now ?? receivedAt)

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
  /**
   * 全量重算：**串行**执行。
   * SQLite 是单连接，并行事务会互相冲突；PG 上串行也便于失败定位，
   * 每台设备的重算事务彼此独立。
   */
  async recomputeAll(now: number): Promise<RecomputeResult[]> {
    const results: RecomputeResult[] = []
    for (const config of this.configs) {
      results.push(await this.recompute(config, now))
    }
    return results
  }

  async recompute(config: EquipmentConfig, now: number): Promise<RecomputeResult> {
    const events = await this.repo.loadEvents({ equipmentId: config.id })
    const { runtime, comm } = this.computeWithTimeline(config, events, now)

    const health = buildAcquisitionHealth({
      equipmentId: config.id,
      comm,
      events,
      now,
      staleSignalMs: config.rule.staleSignalMs,
      consecutiveFailures: comm.status === 'offline' ? 3 : 0,
    })
    const gaps = deriveDataGaps(events, config.id)

    await this.repo.transaction(async (repo) => {
      await repo.upsertCycles(runtime.cycles, config.rule.version)
      await repo.upsertPhases(runtime.phases)
      await repo.upsertState({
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
      await repo.upsertHealth(health)
      await repo.replaceGaps(config.id, gaps)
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

  /**
   * 按规则版本时间线计算（P005 §7，消除版本漂移）：
   *  - 每个版本区间用**当时的规则**跑同一套 derive.ts（无第二套算法）；
   *  - 周期/阶段按"起点所在区间"归属，因此跨版本周期不会套用最新版本；
   *  - 状态（当前阶段/质量）取最后一个区间（当前生效版本）。
   */
  private computeWithTimeline(config: EquipmentConfig, events: EquipmentEvent[], now: number) {
    const timeline = this.options.timelines?.[config.id]?.filter((t) => t.rule.type !== 'unconfigured') ?? []
    if (timeline.length <= 1) return computeSnapshot(config, events, now)

    const sorted = [...timeline].sort((a, b) => a.from - b.from)
    type Snapshot = ReturnType<typeof computeSnapshot>
    const cycles: Snapshot['runtime']['cycles'] = []
    const phases: Snapshot['runtime']['phases'] = []
    const anomalies: Snapshot['runtime']['anomalies'] = []
    let lastRuntime: ReturnType<typeof computeSnapshot>['runtime'] | null = null
    let comm: ReturnType<typeof computeSnapshot>['comm'] | null = null

    for (const [index, segment] of sorted.entries()) {
      const segmentConfig: EquipmentConfig = { ...config, rule: segment.rule }
      const snapshot = computeSnapshot(segmentConfig, events, now)
      const from = segment.from
      const to = segment.to ?? Number.POSITIVE_INFINITY
      const nextFrom = sorted[index + 1]?.from ?? Number.POSITIVE_INFINITY
      const upper = Math.min(to, nextFrom)
      for (const cycle of snapshot.runtime.cycles) {
        if (cycle.startAt >= from && cycle.startAt < upper) cycles.push(cycle)
      }
      for (const phase of snapshot.runtime.phases) {
        if (phase.enteredAt >= from && phase.enteredAt < upper) phases.push(phase)
      }
      anomalies.push(...snapshot.runtime.anomalies)
      lastRuntime = snapshot.runtime
      comm = snapshot.comm
    }

    if (!lastRuntime || !comm) return computeSnapshot(config, events, now)

    // 去重（同一条异常可能被多个区间重复产出）
    const seen = new Set<string>()
    const dedupedAnomalies = anomalies.filter((a) => (seen.has(a.id) ? false : (seen.add(a.id), true)))

    const runtime: typeof lastRuntime = {
      ...lastRuntime,
      cycles: [...cycles].sort((a, b) => b.startAt - a.startAt),
      phases,
      anomalies: dedupedAnomalies.sort((a, b) => b.ts - a.ts),
    }
    return { runtime, comm }
  }

  /* ---------------- 查询（供 API 与验证脚本） ---------------- */

  async listEvents(filter: { equipmentId?: string; from?: number; to?: number; pointId?: string; limit?: number }) {
    return sortEventsDeterministic(await this.repo.loadEvents(filter))
  }

  async listCycles(filter: { equipmentId?: string; from?: number; to?: number; limit?: number }) {
    return this.repo.loadCycles(filter)
  }

  async listPhases(filter: { equipmentId?: string; limit?: number }) {
    return this.repo.loadPhases(filter)
  }

  async health(equipmentId: string): Promise<{ health: AcquisitionHealthRecord | undefined; gaps: DataGap[] }> {
    const health = await this.repo.loadHealth(equipmentId)
    const gaps = await this.repo.loadGaps(equipmentId)
    return { health: health[0], gaps }
  }

  /** 事件质量分布（用于健康检查与验证） */
  async qualityBreakdown(equipmentId?: string): Promise<Record<DataQuality, number>> {
    const events = await this.repo.loadEvents({ equipmentId })
    const counter: Record<DataQuality, number> = { good: 0, uncertain: 0, bad: 0 }
    for (const ev of events) counter[ev.quality] += 1
    return counter
  }

  async lastObservedAt(equipmentId: string): Promise<number | null> {
    const events = await this.repo.loadEvents({ equipmentId, limit: 1 })
    if (events.length === 0) return null
    return observedAtOf(events[events.length - 1])
  }
}
