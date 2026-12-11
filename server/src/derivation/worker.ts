import type { SqlDatabase } from '../db/database'
import { Repository } from '../db/repository'
import type { EquipmentConfig, EquipmentEvent } from '../../../src/models/types'
import { buildAcquisitionHealth, deriveDataGaps } from '../../../src/models/contract'
import type { RuleTimelineSegment } from '../domain/engine'
import { computeWithRuleTimeline } from '../domain/engine'
import { inc, METRIC, observe } from '../observability/metrics'
import { log } from '../observability/logger'
import { runWithContext } from '../observability/logger'
import { deriveIncremental, buildContext, type CheckpointState } from './incremental'
import {
  claimDueTasks,
  countDueTasks,
  deleteTask,
  deleteTaskIfUnchanged,
  enqueueTask,
  keepTaskForContinuation,
  loadCheckpoint,
  loadTask,
  setBucketBacklog,
  markTaskFailed,
  recordCheckpointFailure,
  saveCheckpoint,
} from './store'
import { computeBuckets, upsertBuckets } from './buckets'

/**
 * 派生执行器（P017）。
 *
 * - **数据库驱动**：工作队列是 `derivation_task`，任务在事实事务内登记；
 *   进程崩溃/重启后，未完成任务仍在表里，下一轮 tick 自动继续（不依赖内存回调）。
 * - **同设备互斥**：每台设备一个事务级 advisory lock，不同设备可并行推进；
 *   同一设备绝不并发派生，也就不存在"结果倒退"。
 * - **失败重试**：指数退避（上限 30s），错误留在 `derivation_task.last_error` 与检查点；
 *   事实已提交的内容不会因为派生失败而丢失。
 * - **有界**：上下文只保留未闭合结构所需的事件尾巴；缺失检查点时**不自动**做全库重算，
 *   必须由受控初始化（`npm run derive:init`）建立。
 */

/**
 * 单次任务最多重算的统计桶数（192 × 15min = 2 天）。
 * 正常采集时区间只有"最后一个开放周期到 now"，远小于此；只有历史回填/时钟偏移才会超界，
 * 超界部分由 `npm run derive:buckets -- --from --to` 显式补算（不在采集热路径上无界扩张）。
 */
const MAX_BUCKETS_PER_RUN = 192

export interface DerivationWorkerOptions {
  /** 返回当前生效的设备配置（支持配置热更新） */
  getEquipment: () => { configs: EquipmentConfig[]; timelines: Record<string, RuleTimelineSegment[]> }
  /** 单轮最多处理的任务数 */
  batchSize?: number
  /** tick 间隔 */
  intervalMs?: number
  /** 单次任务最多读取的新事件数（超出则分批，任务保留） */
  maxEventsPerRun?: number
  /** 注入时钟（测试用） */
  clock?: () => number
}

export class DerivationWorker {
  private timer: ReturnType<typeof setInterval> | null = null
  private running = false
  /** 未显式 start 时也允许 tick（测试/CLI 直接驱动）；stop 后禁止 */
  private stopped = false
  private readonly lastRefreshAt = new Map<string, number>()
  private readonly options: Required<Omit<DerivationWorkerOptions, 'clock'>> & { clock: () => number }

  constructor(
    private readonly db: SqlDatabase,
    options: DerivationWorkerOptions,
  ) {
    this.options = {
      getEquipment: options.getEquipment,
      batchSize: options.batchSize ?? 4,
      intervalMs: options.intervalMs ?? 500,
      maxEventsPerRun: options.maxEventsPerRun ?? 20_000,
      clock: options.clock ?? (() => Date.now()),
    }
  }

  start(): void {
    if (this.timer) return
    this.stopped = false
    this.timer = setInterval(() => void this.tick(), this.options.intervalMs)
    this.timer.unref?.()
    log().info('derivation.worker_started', '派生执行器已启动（数据库驱动，按设备互斥）', { component: 'derivation' })
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    // 等待进行中的一轮结束，避免停止后仍写库（不使用固定 sleep 判据）
    for (let i = 0; i < 200 && this.running; i += 1) await new Promise((r) => setTimeout(r, 10))
    log().info('derivation.worker_stopped', '派生执行器已停止', { component: 'derivation' })
  }

  /** 单轮：调度刷新任务 → 处理到期任务。测试可直接调用。 */
  async tick(): Promise<number> {
    if (this.running || this.stopped) return 0
    this.running = true
    try {
      const now = this.options.clock()
      await this.scheduleRefresh(now)
      const tasks = await claimDueTasks(this.db, now, this.options.batchSize)
      for (const task of tasks) {
        if (this.stopped) break
        await this.runTask(task.equipmentId, now, task.attempts)
      }
      // 历史修正的桶待办：每轮推进一步（有界），不依赖下一次采集
      const { configs } = this.options.getEquipment()
      for (const config of configs) {
        if (this.stopped) break
        try {
          await this.drainBucketBacklog(config.id, this.options.clock())
        } catch (err) {
          inc(METRIC.derivationTickErrors, 1)
          log().error('derivation.bucket_backlog_failed', '统计桶待办推进失败（已隔离，下轮重试）', {
            component: 'derivation',
            equipmentId: config.id,
            err,
          })
        }
      }
      const due = await countDueTasks(this.db, this.options.clock())
      observe(METRIC.derivationBacklog, due, {})
      inc(METRIC.derivationTicks, 1)
      return tasks.length
    } catch (err) {
      inc(METRIC.derivationTickErrors, 1)
      log().error('derivation.tick_failed', '派生调度失败（已隔离，下轮重试）', { component: 'derivation', err })
      return 0
    } finally {
      this.running = false
    }
  }

  /** 无新事件的设备也需要按阈值推进通信/过期判定（不能等下一个统计桶关闭） */
  private async scheduleRefresh(now: number): Promise<void> {
    const { configs } = this.options.getEquipment()
    for (const config of configs) {
      const last = this.lastRefreshAt.get(config.id) ?? 0
      const interval = Math.max(5_000, Math.floor((config.rule.staleSignalMs ?? 60_000) / 3))
      if (now - last < interval) continue
      // 已有待处理任务时不需要刷新任务：刷新只是"无事件设备的时间推进"，
      // 合并进真实任务会篡改 dirty_from 语义（也会干扰并发登记计数）
      const pending = await loadTask(this.db, config.id)
      if (pending) {
        this.lastRefreshAt.set(config.id, now)
        continue
      }
      this.lastRefreshAt.set(config.id, now)
      await enqueueTask(this.db, {
        equipmentId: config.id,
        dirtyFromObservedAt: now,
        reason: 'refresh',
        now,
      })
    }
  }

  private async runTask(equipmentId: string, now: number, attempts = 0): Promise<void> {
    const started = this.options.clock()
    const { configs, timelines } = this.options.getEquipment()
    const config = configs.find((c) => c.id === equipmentId)
    if (!config) {
      // 配置里已没有这台设备（配置变更）→ 任务作废，避免无主任务永久堆积
      await deleteTask(this.db, equipmentId)
      log().warn('derivation.equipment_missing', '派发任务对应的设备已不在当前配置中，任务作废', {
        component: 'derivation',
        equipmentId,
      })
      return
    }
    return runWithContext({ equipmentId, traceId: `derive-${equipmentId}-${started}` }, async () => {
      try {
        await this.db.transaction(async (tx) => {
          const repo = new Repository(tx)
          // 同设备串行：锁在事务内获取，成功/失败都随事务释放
          await repo.acquireDeviceDerivationLock(equipmentId)
          const task = await loadTask(tx, equipmentId)
          if (!task) return
          const checkpointRow = await loadCheckpoint(tx, equipmentId)
          const ruleVersionId = timelineId(timelines[equipmentId] ?? [])
          const ruleChanged = checkpointRow?.ruleVersionId != null && checkpointRow.ruleVersionId !== ruleVersionId
          const full = task.fullRecompute || !checkpointRow || ruleChanged

          let outcome: 'ok' | 'full-required' | 'more-pending' = 'ok'
          let lastProcessed: { ts: number; id: string } | null = null
          if (full) {
            await this.runFull(tx, repo, config, timelines[equipmentId] ?? [], equipmentId, now, ruleVersionId)
          } else {
            const result = await this.runIncremental(
              tx,
              repo,
              config,
              timelines[equipmentId] ?? [],
              checkpointRow!,
              task,
              now,
            )
            outcome = result.outcome
            lastProcessed = result.lastProcessed
            // 增量无法安全覆盖时，本事务已登记"受控全量"任务 → **不能**把它删掉
            if (outcome === 'full-required') return
          }
          // 本轮达到单次读取上限：保留任务并立即再次到期（不依赖周期 refresh 补救）
          if (outcome === 'more-pending') {
            await keepTaskForContinuation(
              tx,
              equipmentId,
              task.generation,
              now,
              lastProcessed?.ts,
              lastProcessed?.id,
            )
            inc(METRIC.derivationContinuations, 1)
            return
          }
          // 只删除"本轮读到的那一代"：期间新登记的任务（generation 自增）必须保留
          const removed = await deleteTaskIfUnchanged(tx, equipmentId, task.generation)
          if (!removed) inc(METRIC.derivationTaskSuperseded, 1)
        })
        observe(METRIC.derivationDuration, this.options.clock() - started, { equipmentId })
        inc(METRIC.derivationTasksDone, 1)
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        const retryIn = Math.min(30_000, 500 * 2 ** Math.min(6, attempts))
        await markTaskFailed(this.db, equipmentId, message, this.options.clock() + retryIn, this.options.clock())
        await recordCheckpointFailure(this.db, equipmentId, message, this.options.clock())
        inc(METRIC.derivationTasksFailed, 1)
        log().error('derivation.task_failed', '派生任务失败（事实已持久化，稍后重试）', {
          component: 'derivation',
          equipmentId,
          err,
        })
      }
    })
  }

  /** 受控全量重算：只在首次建立检查点 / 规则变更 / 迟到事件超出上下文时使用 */
  private async runFull(
    tx: SqlDatabase,
    repo: Repository,
    config: EquipmentConfig,
    timeline: RuleTimelineSegment[],
    equipmentId: string,
    now: number,
    ruleVersionId: string | null,
  ): Promise<void> {
    const events = await repo.loadEvents({ equipmentId })
    inc(METRIC.derivationFullRuns, 1)
    const computed = computeWithRuleTimeline(config, events, now, timeline)
    const health = buildAcquisitionHealth({
      equipmentId,
      comm: computed.comm,
      events,
      now,
      staleSignalMs: config.rule.staleSignalMs ?? 60_000,
    })
    const gaps = deriveDataGaps(events, equipmentId)
    await repo.upsertCyclesIfChanged(computed.runtime.cycles, config.rule.version)
    await repo.upsertPhasesIfChanged(computed.runtime.phases)
    await this.writeState(repo, config, computed.runtime, now)
    await repo.upsertHealth(health)
    await repo.replaceGaps(equipmentId, gaps)
    const state = checkpointFrom(events, computed.runtime)
    // 全量重算覆盖全部历史 → 统计桶受影响范围从最早事件开始；超出单次上限的部分记入持久化待办
    const oldest = events.length > 0 ? Number(events[0].observedAt ?? events[0].ts ?? now) : now
    const previous = (await loadCheckpoint(tx, equipmentId))?.bucketBacklogFromMs ?? null
    const from = Math.min(state.contextFrom, oldest)
    const bucketLimit = MAX_BUCKETS_PER_RUN * 15 * 60_000
    const bucketFrom = Math.max(from, now - bucketLimit)
    const backlog = bucketFrom > from ? from : null
    const mergedBacklog = backlog == null ? previous : previous == null ? backlog : Math.min(previous, backlog)
    await saveCheckpoint(tx, equipmentId, state, now, ruleVersionId, mergedBacklog)
    const buckets = await computeBuckets(tx, {
      equipmentId,
      fromMs: bucketFrom,
      toMs: now,
      now,
    })
    observe(METRIC.derivationBucketsComputed, buckets.length, { equipmentId })
    observe(METRIC.statBucketWrites, await upsertBuckets(tx, buckets, now), { equipmentId })
    observe(METRIC.derivationEventsScanned, events.length, { equipmentId, mode: 'full' })
  }

  private async runIncremental(
    tx: SqlDatabase,
    repo: Repository,
    config: EquipmentConfig,
    timeline: RuleTimelineSegment[],
    checkpoint: CheckpointState & { equipmentId: string; bucketBacklogFromMs?: number | null },
    task: { dirtyFromObservedAt: number; dirtyFromEventId: string; generation: number; dirtyFromInclusive: boolean },
    now: number,
  ): Promise<{
    outcome: 'ok' | 'full-required' | 'more-pending'
    lastProcessed: { ts: number; id: string } | null
  }> {
    const tLoad = this.options.clock()
    /**
     * 迟到事件必须显式读取：水位之后的读取（`loadEventsAfter`）看不到"时间在水位之前"的新事实。
     *  - 落在上下文区间内 → 并入上下文重算（有界修正）；
     *  - 早于上下文起点 → 受控全量（不做固定回看猜测）。
     */
    // 迟到判断用完整排序键 (observed_at, event_id)：同毫秒下更小的 event_id 同样属于"水位之前"
    const behindWatermark =
      task.dirtyFromObservedAt < checkpoint.coveredObservedAt ||
      (task.dirtyFromObservedAt === checkpoint.coveredObservedAt &&
        task.dirtyFromEventId < checkpoint.coveredEventId)
    if (behindWatermark && task.dirtyFromObservedAt < checkpoint.contextFrom) {
      await enqueueTask(tx, {
        equipmentId: checkpoint.equipmentId,
        dirtyFromObservedAt: 0,
        reason: 'late',
        fullRecompute: true,
        now,
      })
      inc(METRIC.derivationFullFallbacks, 1)
      log().warn('derivation.full_fallback', '迟到事实早于可重建上下文，转受控全量重算', {
        component: 'derivation',
        equipmentId: checkpoint.equipmentId,
        reason: 'late-outside-context',
      })
      return { outcome: 'full-required', lastProcessed: null }
    }
    /**
     * 读取顺序（本轮）：
     *  1) 迟到区间用**完整排序键游标**分页（严格前进，同毫秒多事件也不会卡住）；
     *  2) 迟到区间读完后，同一轮继续读取水位之后的新事实（"迟到 + 正常新增混合"不会拖到下一轮/被漏掉）。
     * 任一段达到单批上限 → 保留任务续跑（不依赖周期 refresh）。
     */
    const limit = this.options.maxEventsPerRun
    const lateCursorId = task.dirtyFromEventId || ''
    let newEvents: EquipmentEvent[] = []
    let lateRemaining = false
    if (behindWatermark) {
      const lateChunk = task.dirtyFromInclusive
        ? await repo.loadEventsRangeFrom(
            checkpoint.equipmentId,
            task.dirtyFromObservedAt,
            lateCursorId,
            checkpoint.coveredObservedAt,
            checkpoint.coveredEventId,
            limit,
          )
        : await repo.loadEventsRangeAfter(
            checkpoint.equipmentId,
            task.dirtyFromObservedAt,
            lateCursorId,
            checkpoint.coveredObservedAt,
            checkpoint.coveredEventId,
            limit,
          )
      newEvents = lateChunk
      const tail = lateChunk[lateChunk.length - 1]
      // 迟到区间是否还有剩余：最后一条尚未到达水位终点（含"恰好等于上限但没到终点"）
      lateRemaining =
        lateChunk.length === 0
          ? false
          : lateChunk.length >= limit &&
            (Number(tail.observedAt ?? tail.ts ?? 0) < checkpoint.coveredObservedAt ||
              (Number(tail.observedAt ?? tail.ts ?? 0) === checkpoint.coveredObservedAt &&
                tail.id < checkpoint.coveredEventId))
    }
    let afterRemaining = false
    if (!lateRemaining) {
      const remaining = Math.max(1, limit - newEvents.length)
      const afterChunk = await repo.loadEventsAfter(
        checkpoint.equipmentId,
        checkpoint.coveredObservedAt,
        checkpoint.coveredEventId,
        remaining,
      )
      newEvents = [...newEvents, ...afterChunk]
      afterRemaining = afterChunk.length >= remaining
    }
    // 任一段仍未读完 → 本轮后保留任务继续
    const truncated = lateRemaining || afterRemaining
    observe(METRIC.derivationLoadMs, this.options.clock() - tLoad, { equipmentId: checkpoint.equipmentId })
    const tCompute = this.options.clock()
    const result = deriveIncremental({
      config,
      timeline,
      checkpoint,
      newEvents,
      now,
    })
    if (result.needsFullRecompute) {
      // 迟到事件超出可重建上下文 → 受控全量（保留任务，标记为 full，下一轮执行）
      await enqueueTask(tx, {
        equipmentId: checkpoint.equipmentId,
        dirtyFromObservedAt: 0,
        reason: result.reason === 'late-outside-context' ? 'late' : 'context',
        fullRecompute: true,
        now,
      })
      inc(METRIC.derivationFullFallbacks, 1)
      log().warn('derivation.full_fallback', '增量无法安全覆盖，转受控全量重算', {
        component: 'derivation',
        equipmentId: checkpoint.equipmentId,
        reason: result.reason,
      })
      return { outcome: 'full-required', lastProcessed: null }
    }
    const merged = [...checkpoint.contextEvents, ...newEvents]
    observe(METRIC.derivationComputeMs, this.options.clock() - tCompute, { equipmentId: checkpoint.equipmentId })
    const tWrite = this.options.clock()
    await repo.upsertCyclesIfChanged(result.cycles, config.rule.version)
    await repo.upsertPhasesIfChanged(result.phases)
    // 迟到修正可能改变周期/阶段边界：清理窗口内"本次不再产生"的旧键（只在本设备/本窗口内）
    const reconcileFrom = Math.max(0, result.next.contextFrom)
    const removed = await repo.reconcileDerivedRows(
      checkpoint.equipmentId,
      reconcileFrom,
      result.cycles.map((cycle) => String(cycle.cycleKey)),
      result.phases.map((phase) => String(phase.id)),
    )
    if (removed.cyclesRemoved > 0 || removed.phasesRemoved > 0) {
      log().info('derivation.reconciled', '历史修正后清理过期派生行', {
        component: 'derivation',
        equipmentId: checkpoint.equipmentId,
        cyclesRemoved: removed.cyclesRemoved,
        phasesRemoved: removed.phasesRemoved,
      })
    }
    await this.writeState(repo, config, result.runtime, now)
    await repo.upsertHealth(
      buildAcquisitionHealth({
        equipmentId: checkpoint.equipmentId,
        comm: result.comm,
        events: merged,
        now,
        staleSignalMs: config.rule.staleSignalMs ?? 60_000,
      }),
    )
    // 缺口按"上下文 + 新事件"计算后**按 id 追加/更新**（不清空历史缺口，避免丢历史缺口证据）
    await repo.upsertGaps(checkpoint.equipmentId, deriveDataGaps(merged, checkpoint.equipmentId))
    observe(METRIC.derivationWriteMs, this.options.clock() - tWrite, { equipmentId: checkpoint.equipmentId })
    const tBucket = this.options.clock()
    const from = Math.min(
      result.next.contextFrom,
      ...result.cycles.map((c) => c.startAt).filter((v) => Number.isFinite(v)),
    )
    const bucketLimit = MAX_BUCKETS_PER_RUN * 15 * 60_000
    const bucketFrom = Math.max(from, now - bucketLimit)
    // 修正范围早于单次上限 → 记录持久化待办（下一轮/后台继续写桶，不静默留下过期统计）
    const backlog = bucketFrom > from ? from : null
    const previousBacklog = checkpoint.bucketBacklogFromMs ?? null
    const mergedBacklog = backlog == null ? previousBacklog : previousBacklog == null ? backlog : Math.min(previousBacklog, backlog)
    const buckets = await computeBuckets(tx, {
      equipmentId: checkpoint.equipmentId,
      fromMs: bucketFrom,
      toMs: now,
      now,
    })
    observe(METRIC.derivationBucketsComputed, buckets.length, { equipmentId: checkpoint.equipmentId })
    if (buckets.length > 400) {
      log().warn('derivation.bucket_range_wide', '统计桶重算区间过宽（性能风险）', {
        component: 'derivation',
        equipmentId: checkpoint.equipmentId,
        from,
        now,
        buckets: buckets.length,
      })
    }
    observe(METRIC.statBucketWrites, await upsertBuckets(tx, buckets, now), { equipmentId: checkpoint.equipmentId })
    observe(METRIC.derivationEventsScanned, newEvents.length, { equipmentId: checkpoint.equipmentId, mode: 'incremental' })
    observe(METRIC.derivationContextSize, result.mergedEvents, { equipmentId: checkpoint.equipmentId })
    observe(METRIC.derivationBucketMs, this.options.clock() - tBucket, { equipmentId: checkpoint.equipmentId })
    // 待办桶进度：与检查点同事务落库（进程退出后可从指针继续）
    await saveCheckpoint(tx, checkpoint.equipmentId, result.next, now, checkpoint.ruleVersionId, mergedBacklog)
    if (mergedBacklog != null) observe(METRIC.derivationBucketBacklogMs, now - mergedBacklog, { equipmentId: checkpoint.equipmentId })
    const tail = newEvents[newEvents.length - 1]
    return {
      outcome: truncated ? 'more-pending' : 'ok',
      lastProcessed: tail
        ? { ts: Number(tail.observedAt ?? tail.ts ?? 0), id: tail.id }
        : null,
    }
    observe(METRIC.derivationBucketMs, this.options.clock() - tBucket, { equipmentId: checkpoint.equipmentId })
  }

  /**
   * 历史修正超出单次桶上限时，按窗口推进持久化待办（每轮最多 192 桶）。
   * 进度写在 `derivation_checkpoint.bucket_backlog_from_ms`，进程退出后可继续。
   */
  async drainBucketBacklog(equipmentId: string, now: number): Promise<number> {
    const checkpoint = await loadCheckpoint(this.db, equipmentId)
    const from = checkpoint?.bucketBacklogFromMs ?? null
    if (from == null) return 0
    const windowMs = MAX_BUCKETS_PER_RUN * 15 * 60_000
    const toMs = Math.min(from + windowMs, now)
    let written = 0
    const startedAt = this.options.clock()
    await this.db.transaction(async (tx) => {
      const buckets = await computeBuckets(tx, { equipmentId, fromMs: from, toMs, now })
      written = await upsertBuckets(tx, buckets, now)
      await setBucketBacklog(tx, equipmentId, toMs >= now - windowMs ? null : toMs)
    })
    observe(METRIC.derivationBacklogDrainMs, this.options.clock() - startedAt, { equipmentId })
    if (written > 0) observe(METRIC.statBucketWrites, written, { equipmentId, mode: 'backlog' })
    return written
  }

  private async writeState(
    repo: Repository,
    config: EquipmentConfig,
    runtime: ReturnType<typeof computeWithRuleTimeline>['runtime'],
    now: number,
  ): Promise<void> {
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
  }
}

export function checkpointFrom(
  events: EquipmentEvent[],
  runtime: ReturnType<typeof computeWithRuleTimeline>['runtime'],
): CheckpointState {
  const last = events[events.length - 1]
  const lastTs = last ? Number(last.observedAt ?? last.ts ?? 0) : 0
  let from = lastTs
  for (const cycle of runtime.cycles) if (cycle.endAt == null) from = Math.min(from, cycle.startAt)
  for (const phase of runtime.phases) if (phase.exitedAt == null) from = Math.min(from, phase.enteredAt)
  // 迟到宽限（与 deriveIncremental 一致）：上下文起点向前保留 2 分钟，吸收正常乱序
  from -= 120_000
  const contextEvents = buildContext(events, from)
  const sameTs = contextEvents.filter((event) => Number(event.observedAt ?? event.ts ?? 0) === lastTs)
  return {
    coveredObservedAt: lastTs,
    coveredEventId: sameTs.reduce((max, event) => (event.id > max ? event.id : max), ''),
    contextFrom: from,
    contextEvents,
    ruleVersionId: null,
  }
}

/** 规则时间线指纹：版本集合变化时必须受控重算（不能用最新规则偷偷重算历史） */
export function timelineId(timeline: RuleTimelineSegment[]): string {
  if (timeline.length === 0) return 'default'
  return timeline
    .map((segment) => `${segment.from}:${segment.to ?? ''}:${segment.ruleVersionId}`)
    .sort()
    .join('|')
}

export { computeBuckets }
