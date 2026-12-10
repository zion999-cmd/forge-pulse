import type { DataQuality, EquipmentConfig, EquipmentEvent, EquipmentRuntime } from '../../../src/models/types'
import { enqueueTask } from '../derivation/store'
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
import { computeWithRuleTimeline } from '../domain/engine'
import { METRIC, observe } from '../observability/metrics'

export interface IngestResult {
  batchId: string
  receivedAt: number
  eventCount: number
  inserted: number
  duplicates: number
  outOfOrderCount: number
  /** 本次真正写入的新事件（供 SSE 精确推送，重复事件不推送） */
  insertedEvents: EquipmentEvent[]
  /** 同步派生结果（仅 `recompute: true` 时非空）；为空**不代表派生失败** */
  derived: RecomputeResult[]
  /** 派生排队状态（P017）：任务已随事实事务落库，由执行器增量推进 */
  derivation: { queued: boolean; inline: boolean; equipmentIds: string[] }
}

export interface RecomputeResult {
  equipmentId: string
  runtime: EquipmentRuntime
  health: AcquisitionHealthRecord
  gaps: DataGap[]
  storedCycles: number
  storedPhases: number
  /** P0：写放大观测——本次实际写入 / 因内容未变化被跳过的行数 */
  writeStats?: {
    cyclesInserted: number
    cyclesUpdated: number
    cyclesUnchanged: number
    phasesInserted: number
    phasesUpdated: number
  }
}

export interface IngestOptions {
  collectorId?: string
  /** 显式要求全量重算（配置发布/规则变更后使用）；默认只重算本批受影响的设备 */
  fullRecompute?: boolean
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
    private configs: EquipmentConfig[],
    private readonly options: {
      defaultCollectorId?: string
      /** 事件成功持久化后的回调（API 层用于 SSE 推送；失败不影响写入） */
      onPersisted?: (events: EquipmentEvent[], info: { batchId: string; receivedAt: number }) => void
      /** 设备规则版本时间线：历史周期按"起点所在区间"的版本计算（P005 §7） */
      timelines?: Record<string, RuleTimelineEntry[]>
      /**
       * P009 W3：事实提交后的影子计算钩子。
       * 仅在事实与批次账本**提交成功之后**调用；任何失败都在这里隔离，
       * 不得回滚事实、不得影响 legacy 派生或 API。
       */
      onFactsCommitted?: (info: {
        equipmentIds: readonly string[]
        events: readonly EquipmentEvent[]
        receivedAt: number
        insertedCount: number
      }) => void | Promise<void>
    } = {},
  ) {}

  /**
   * P011 W2：受控发布后替换运行配置（配置版本生效的唯一内存入口）。
   * 只在发布事务**提交成功后**调用；同时替换规则时间线，历史周期仍按其起点所在版本计算。
   */
  setRuntimeConfig(configs: EquipmentConfig[], timelines: Record<string, RuleTimelineEntry[]>): void {
    this.configs = configs
    this.options.timelines = timelines
  }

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
      // P017：派生任务与事实同事务登记 → 事实提交即任务可见（进程退出也不丢），派生不阻塞确认
      if (result.insertedEvents.length > 0) {
        for (const equipmentId of new Set(result.insertedEvents.map((event) => event.equipmentId))) {
          const own = result.insertedEvents.filter((event) => event.equipmentId === equipmentId)
          // 下界必须用完整排序键 (observed_at, event_id)：同毫秒下更小的 event_id 才是真正更早的事实
          const earliest = own.reduce((min, event) => {
            const ts = Number(event.observedAt ?? event.ts ?? receivedAt)
            if (min == null) return { ts, id: event.id }
            if (ts < min.ts || (ts === min.ts && event.id < min.id)) return { ts, id: event.id }
            return min
          }, null as { ts: number; id: string } | null)
          await enqueueTask(repo.database, {
            equipmentId,
            dirtyFromObservedAt: earliest?.ts ?? receivedAt,
            dirtyFromEventId: earliest?.id,
            reason: 'ingest',
            now: receivedAt,
          })
        }
      }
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

    /**
     * 派生默认**不在请求路径**上执行（P017）：任务已随事实事务落库，由 `DerivationWorker`
     * 按设备增量推进。`recompute: true` 仍保留同步路径（验证脚本/受控重算需要即时结果），
     * 但生产调用方不得依赖它保证派生完成——`derived` 为空表示"已排队"，不是"派生成功"。
     */
    const affectedEquipmentIds = [...new Set(insertedEvents.map((event) => event.equipmentId))]
    const inline = opts.recompute === true
    const derived = inline
      ? opts.fullRecompute === true
        ? await this.recomputeAll(opts.now ?? receivedAt)
        : await this.recomputeForIngest(affectedEquipmentIds, opts.now ?? receivedAt)
      : []

    // P009 W3：影子钩子在事实提交后异步触发（失败隔离，不影响本方法返回）
    if (insertedEvents.length > 0 && this.options.onFactsCommitted) {
      try {
        const equipmentIds = [...new Set(insertedEvents.map((e) => e.equipmentId))]
        const result = this.options.onFactsCommitted({
          equipmentIds,
          events: insertedEvents,
          receivedAt,
          insertedCount: insertedEvents.length,
        })
        if (result && typeof (result as Promise<void>).catch === 'function') {
          void (result as Promise<void>).catch(() => undefined)
        }
      } catch {
        // 影子失败绝不冒泡到 ingest
      }
    }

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
      derivation: {
        queued: insertedEvents.length > 0,
        inline,
        equipmentIds: affectedEquipmentIds,
      },
    }
  }

  /**
   * 只重算**本批有新事实**的设备；其余设备按"时间推进"周期兜底重算。
   *
   * - 有事件的设备：立即重算（语义与原 `recomputeAll` 相同）。
   * - 无事件的设备：不做全历史重算（84k 事件 × 4 设备会拖垮采集），
   *   但会在 `staleSignalMs/3`（下限 5s）内至少重算一次，保证"设备停发 → 通信中断/数据过期"
   *   的判定仍在阈值内生效，不会因为跳过重算而永久显示在线。
   * - 配置发布 / 规则变更 / 显式全量仍走 `recomputeAll()`。
   */
  private lastRecomputeAt = new Map<string, number>()

  async recomputeForIngest(affectedEquipmentIds: readonly string[], now: number): Promise<RecomputeResult[]> {
    const affected = new Set(affectedEquipmentIds)
    const results: RecomputeResult[] = []
    for (const config of this.configs) {
      const last = this.lastRecomputeAt.get(config.id) ?? 0
      const interval = Math.max(5_000, Math.floor((config.rule.staleSignalMs ?? 60_000) / 3))
      const due = affected.has(config.id) || now - last >= interval
      if (!due) continue
      results.push(await this.recompute(config, now))
      this.lastRecomputeAt.set(config.id, now)
    }
    return results
  }

  /** 全量重算（配置发布 / 规则变更 / 显式重放时使用） */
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
    const startedAt = Date.now()
    /**
     * P0 整改：同设备派生写入串行化 + 只写变化。
     *
     * - 先取**事务级 advisory lock**（按设备），再在锁内读取事实快照 → 计算 → 写入；
     *   并发批次因此不会用旧快照覆盖新结果，也不会互相等待行锁。
     * - 周期/阶段与库内既有行比较，内容未变化的行不再 UPDATE（消除写放大）。
     * - 不同设备使用不同锁键，跨设备不互相阻塞。
     */
    type Computation = ReturnType<typeof computeWithRuleTimeline>
    let runtime!: Computation['runtime']
    let comm!: Computation['comm']
    let health!: AcquisitionHealthRecord
    let gaps!: DataGap[]
    let writeStats = { cyclesInserted: 0, cyclesUpdated: 0, cyclesUnchanged: 0, phasesInserted: 0, phasesUpdated: 0 }
    await this.repo.transaction(async (repo) => {
      await repo.acquireDeviceDerivationLock(config.id)
      // 锁内读取事实快照（必需顺序：先锁后读，避免旧快照覆盖新结果）
      const events = await repo.loadEvents({ equipmentId: config.id })
      const computed = computeWithRuleTimeline(config, events, now, this.options.timelines?.[config.id] ?? [])
      runtime = computed.runtime
      comm = computed.comm
      health = buildAcquisitionHealth({
        equipmentId: config.id,
        comm,
        now,
        events,
        staleSignalMs: config.rule.staleSignalMs,
        consecutiveFailures: comm.status === 'offline' ? 3 : 0,
      })
      gaps = deriveDataGaps(events, config.id)

      const cycleStats = await repo.upsertCyclesIfChanged(runtime.cycles, config.rule.version)
      const phaseStats = await repo.upsertPhasesIfChanged(runtime.phases)
      writeStats = {
        cyclesInserted: cycleStats.inserted,
        cyclesUpdated: cycleStats.updated,
        cyclesUnchanged: cycleStats.unchanged,
        phasesInserted: phaseStats.inserted,
        phasesUpdated: phaseStats.updated,
      }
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

    observe(METRIC.recomputeDuration, Date.now() - startedAt, { equipmentId: config.id })
    return {
      equipmentId: config.id,
      runtime,
      health,
      gaps,
      storedCycles: runtime.cycles.length,
      storedPhases: runtime.phases.length,
      writeStats,
    }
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
