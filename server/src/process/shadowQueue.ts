/**
 * P009 · F06 影子任务身份与持久化队列
 *
 * 要求：
 *  - 任务身份不能只看 (equipment, from, to)：必须包含**输入事实摘要 + 快照身份 + 计算边界**；
 *  - 迟到事件（同上界、不同输入摘要）→ 视为**修订**（revision+1），不得被旧任务静默吞掉；
 *  - 队列状态持久化到 `process_shadow_job`，重启后可从数据库恢复，不依赖内存 Map；
 *  - 有界容量 + 背压状态；失败记录 `last_error`/`attempts`，并提供人工恢复动作。
 */

import type { SqlDatabase } from '../db/database'
import { PROCESS_ERRORS, type ProcessExecutionSnapshot } from './types'
import { evidenceDigest, loadCheckpoint, runProcess } from './runner'
import { SnapshotStore, sha256Hex } from './store'
import { gauge, inc, observe, METRIC } from '../observability/metrics'
import { log } from '../observability/logger'
import { canonicalStringify } from '../../../src/models/process/canonical'
import type { ProcessEvidence } from '../../../src/models/process/execution/index'

export type ShadowJobStatus = 'QUEUED' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'BACKPRESSURE' | 'NEEDS_ATTENTION'

export interface ShadowJob {
  jobKey: string
  equipmentId: string
  snapshotId: string
  /** F12：任务的事实集合身份（按 eventId 持久化，恢复时据此精确重取） */
  eventIds: readonly string[]
  inputDigest: string
  from: number
  to: number
  evaluationAt: number
  watermark: number | null
  status: ShadowJobStatus
  attempts: number
  maxAttempts: number
  lastError: string | null
  revision: number
  runId: string | null
  createdAt: number
  updatedAt: number
}

export interface ShadowQueueConfig {
  enabledEquipmentIds: readonly string[]
  /** 有界容量：达到上限后新任务标记 BACKPRESSURE（不丢弃事实） */
  capacity: number
  maxAttempts: number
}

/** 任务身份：输入事实摘要 + 快照身份 + 计算边界（迟到/换快照会得到不同 key） */
export function shadowJobKey(input: {
  equipmentId: string
  snapshotId: string
  inputDigest: string
  from: number
  to: number
  evaluationAt: number
  watermark: number | null
}): string {
  return `shadow|${sha256Hex(
    canonicalStringify({
      equipmentId: input.equipmentId,
      snapshotId: input.snapshotId,
      inputDigest: input.inputDigest,
      from: input.from,
      to: input.to,
      evaluationAt: input.evaluationAt,
      watermark: input.watermark,
    }),
  ).slice(0, 32)}`
}

/**
 * F10：任务身份/恢复校验必须与**实际计算**使用同一事实规范化口径。
 * 因此直接复用 Runner 的 `evidenceDigest()`（含数值、枚举、缺口、质量、origin 等字段），
 * 不再维护一份字段不全的本地实现。
 */
export { evidenceDigest as evidenceInputDigest } from './runner'


export class ShadowQueue {
  constructor(
    private readonly db: SqlDatabase,
    private readonly config: ShadowQueueConfig,
    private readonly store = new SnapshotStore(db),
  ) {}

  private async loadJob(jobKey: string): Promise<ShadowJob | null> {
    const row = await this.db.get<Record<string, unknown>>('SELECT * FROM process_shadow_job WHERE job_key = ?', [jobKey])
    if (!row) return null
    return {
      jobKey: String(row.job_key),
      equipmentId: String(row.equipment_id),
      snapshotId: String(row.snapshot_id),
      eventIds: row.event_ids_json == null ? [] : (typeof row.event_ids_json === 'string' ? JSON.parse(row.event_ids_json) : row.event_ids_json) as string[],
      inputDigest: String(row.input_digest),
      from: Number(row.from_ms),
      to: Number(row.to_ms),
      evaluationAt: Number(row.evaluation_at_ms),
      watermark: row.watermark_ms === null ? null : Number(row.watermark_ms),
      status: String(row.status) as ShadowJobStatus,
      attempts: Number(row.attempts),
      maxAttempts: Number(row.max_attempts),
      lastError: row.last_error === null ? null : String(row.last_error),
      revision: Number(row.revision),
      runId: row.run_id === null ? null : String(row.run_id),
      createdAt: Number(row.created_at_ms),
      updatedAt: Number(row.updated_at_ms),
    }
  }

  private async saveJob(job: ShadowJob): Promise<void> {
    await this.db.run(
      `INSERT INTO process_shadow_job (job_key, equipment_id, snapshot_id, event_ids_json, input_digest, from_ms, to_ms, evaluation_at_ms,
         watermark_ms, status, attempts, max_attempts, last_error, revision, run_id, created_at_ms, updated_at_ms)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(job_key) DO UPDATE SET
         status = excluded.status, attempts = excluded.attempts, last_error = excluded.last_error,
         revision = excluded.revision, run_id = excluded.run_id, updated_at_ms = excluded.updated_at_ms`,
      [
        job.jobKey,
        job.equipmentId,
        job.snapshotId,
        JSON.stringify([...job.eventIds]),
        job.inputDigest,
        job.from,
        job.to,
        job.evaluationAt,
        job.watermark,
        job.status,
        job.attempts,
        job.maxAttempts,
        job.lastError,
        job.revision,
        job.runId,
        job.createdAt,
        job.updatedAt,
      ],
    )
  }

  /** 队列深度（持久化统计，不依赖内存） */
  async depth(): Promise<{ queued: number; running: number; failed: number; backpressure: number; needsAttention: number }> {
    const rows = await this.db.all<{ status: string; c: number }>(
      'SELECT status, COUNT(*) AS c FROM process_shadow_job GROUP BY status',
    )
    const byStatus = new Map(rows.map((r) => [r.status, Number(r.c)]))
    return {
      queued: byStatus.get('QUEUED') ?? 0,
      running: byStatus.get('RUNNING') ?? 0,
      failed: byStatus.get('FAILED') ?? 0,
      backpressure: byStatus.get('BACKPRESSURE') ?? 0,
      needsAttention: byStatus.get('NEEDS_ATTENTION') ?? 0,
    }
  }

  /**
   * 入队 + 执行。同一 jobKey 已 SUCCEEDED → 幂等复用；
   * 输入摘要不同（迟到/补录）会得到不同 jobKey → 走修订（revision+1 由派生表体现）。
   */
  async submit(input: {
    equipmentId: string
    events: readonly ProcessEvidence[]
    from: number
    to: number
    evaluationAt: number
    watermark: number | null
    now: number
  }): Promise<{ status: ShadowJobStatus; job: ShadowJob | null; errorCode?: string; message?: string }> {
    if (!this.config.enabledEquipmentIds.includes(input.equipmentId)) {
      return { status: 'QUEUED', job: null, errorCode: PROCESS_ERRORS.SHADOW_DISABLED, message: '未启用影子' }
    }
    const snapshot = await this.store.effectiveAt(input.equipmentId, input.evaluationAt)
    if (!snapshot) {
      return { status: 'FAILED', job: null, errorCode: PROCESS_ERRORS.MISSING_SNAPSHOT, message: '没有生效快照' }
    }

    const inputDigest = evidenceDigest(input.events)
    const eventIds = [...new Set(input.events.map((event) => event.eventId))].sort()
    const jobKey = shadowJobKey({
      equipmentId: input.equipmentId,
      snapshotId: snapshot.snapshotId,
      inputDigest,
      from: input.from,
      to: input.to,
      evaluationAt: input.evaluationAt,
      watermark: input.watermark,
    })

    const existing = await this.loadJob(jobKey)
    if (existing && existing.status === 'SUCCEEDED') {
      return { status: 'SUCCEEDED', job: existing, message: '同一任务已完成（幂等）' }
    }

    const depth = await this.depth()
    const activeQueue = depth.queued + depth.running
    if (!existing && activeQueue >= this.config.capacity) {
      const blocked: ShadowJob = {
        jobKey,
        equipmentId: input.equipmentId,
        snapshotId: snapshot.snapshotId,
        eventIds,
        inputDigest,
        from: input.from,
        to: input.to,
        evaluationAt: input.evaluationAt,
        watermark: input.watermark,
        status: 'BACKPRESSURE',
        attempts: 0,
        maxAttempts: this.config.maxAttempts,
        lastError: PROCESS_ERRORS.SHADOW_BACKPRESSURE,
        revision: 1,
        runId: null,
        createdAt: input.now,
        updatedAt: input.now,
      }
      await this.saveJob(blocked)
      inc(METRIC.shadowBackpressure, 1, { equipmentId: input.equipmentId })
      log().warn('process.shadow.backpressure', '影子队列已满，任务持久化为 BACKPRESSURE', {
        component: 'process',
        equipmentId: input.equipmentId,
        jobKey,
      })
      return { status: 'BACKPRESSURE', job: blocked, errorCode: PROCESS_ERRORS.SHADOW_BACKPRESSURE, message: '队列已满，任务持久化为 BACKPRESSURE' }
    }

    const job: ShadowJob = existing ?? {
      jobKey,
      equipmentId: input.equipmentId,
      snapshotId: snapshot.snapshotId,
      eventIds,
      inputDigest,
      from: input.from,
      to: input.to,
      evaluationAt: input.evaluationAt,
      watermark: input.watermark,
      status: 'QUEUED',
      attempts: 0,
      maxAttempts: this.config.maxAttempts,
      lastError: null,
      revision: 1,
      runId: null,
      createdAt: input.now,
      updatedAt: input.now,
    }
    job.status = 'RUNNING'
    job.updatedAt = input.now
    await this.saveJob(job)

    return this.runJob(job, snapshot, input.events, input.now)
  }

  private async runJob(
    job: ShadowJob,
    snapshot: ProcessExecutionSnapshot,
    events: readonly ProcessEvidence[],
    now: number,
  ): Promise<{ status: ShadowJobStatus; job: ShadowJob; errorCode?: string; message?: string }> {
    while (job.attempts < job.maxAttempts) {
      job.attempts += 1
      const checkpoint = await loadCheckpoint(this.db, job.equipmentId, snapshot.profileVersionId, snapshot.policyDigest)
      const run = await runProcess({
        db: this.db,
        snapshot,
        mode: 'SHADOW',
        from: job.from,
        to: job.to,
        evaluationAt: job.evaluationAt,
        watermark: job.watermark,
        events,
        checkpoint,
        retryCount: job.attempts - 1,
        runId: `shadow-${job.jobKey}-${job.attempts}`,
      })
      if (run.status !== 'FAILED') {
        job.status = 'SUCCEEDED'
        job.runId = run.runId
        job.lastError = null
        job.updatedAt = now
        await this.saveJob(job)
        observe(METRIC.shadowJobDuration, Math.max(0, now - job.createdAt), { equipmentId: job.equipmentId })
        observe(METRIC.shadowLag, Math.max(0, now - job.to), { equipmentId: job.equipmentId })
        void this.recordDepth()
        return { status: 'SUCCEEDED', job }
      }
      job.lastError = run.errorCode ?? PROCESS_ERRORS.RUN_FAILED
      if (job.lastError === PROCESS_ERRORS.CHECKPOINT_STATE_MISMATCH) break
    }
    job.status = job.attempts >= job.maxAttempts ? 'NEEDS_ATTENTION' : 'FAILED'
    job.updatedAt = now
    await this.saveJob(job)
    inc(METRIC.shadowJobsFailed, 1, { equipmentId: job.equipmentId, status: job.status })
    if (job.status === 'NEEDS_ATTENTION') {
      log().error('process.shadow.needs_attention', '影子任务重试耗尽，需人工恢复', {
        component: 'process',
        equipmentId: job.equipmentId,
        jobKey: job.jobKey,
        errorCode: 'PROCESS_SHADOW_NEEDS_ATTENTION',
      })
    }
    void this.recordDepth()
    return {
      status: job.status,
      job,
      errorCode: 'PROCESS_SHADOW_NEEDS_ATTENTION',
      message: `重试 ${job.attempts} 次后失败（已持久化，需人工恢复）`,
    }
  }

  /**
   * 人工恢复（F07）：必须校验传入证据的 inputDigest 与任务身份一致；
   * 不匹配时拒绝执行并保持原状态（不得用别的证据"救活"旧任务）。
   */
  async recover(jobKey: string, events: readonly ProcessEvidence[], now: number): Promise<{ status: ShadowJobStatus; job: ShadowJob | null; message?: string }> {
    const job = await this.loadJob(jobKey)
    if (!job) return { status: 'FAILED', job: null, message: '任务不存在' }
    const wantedIds = new Set(job.eventIds)
    const selected = job.eventIds.length === 0 ? events : events.filter((event) => wantedIds.has(event.eventId))
    const suppliedDigest = evidenceDigest(selected)
    if (suppliedDigest !== job.inputDigest) {
      job.status = 'NEEDS_ATTENTION'
      job.lastError = PROCESS_ERRORS.SHADOW_INPUT_MISMATCH
      job.updatedAt = now
      await this.saveJob(job)
      return { status: job.status, job, message: '恢复证据与任务 inputDigest 不一致，拒绝执行' }
    }
    const snapshot = await this.store.get(job.snapshotId)
    if (!snapshot) return { status: 'FAILED', job, message: '快照缺失' }
    job.status = 'QUEUED'
    job.attempts = 0
    job.lastError = null
    job.updatedAt = now
    await this.saveJob(job)
    return this.runJob(job, snapshot, selected, now)
  }

  /**
   * F07：从**不可变事实源**恢复执行（重启闭环）。
   * `loadFacts` 由调用方从数据库读取同一设备/区间的原始事实；
   * 重新计算 inputDigest 并与任务身份比对，不匹配即拒绝（不覆盖、不跳算）。
   */
  async resumeFromFacts(
    jobKey: string,
    loadFacts: (job: {
      equipmentId: string
      eventIds: readonly string[]
      from: number
      to: number
    }) => Promise<readonly ProcessEvidence[]>,
    now: number,
  ): Promise<{ status: ShadowJobStatus; job: ShadowJob | null; message?: string; digestVerified: boolean }> {
    const job = await this.loadJob(jobKey)
    if (!job) return { status: 'FAILED', job: null, message: '任务不存在', digestVerified: false }
    // F12：只取该任务**持久化的事实集合**（按 eventId），窗口内新增的迟到事实属于新任务
    const loaded = await loadFacts({ equipmentId: job.equipmentId, eventIds: job.eventIds, from: job.from, to: job.to })
    const wanted = new Set(job.eventIds)
    const events = job.eventIds.length === 0 ? loaded : loaded.filter((event) => wanted.has(event.eventId))
    const digest = evidenceDigest(events)
    if (job.eventIds.length > 0 && events.length !== job.eventIds.length) {
      job.status = 'NEEDS_ATTENTION'
      job.lastError = PROCESS_ERRORS.SHADOW_INPUT_MISMATCH
      job.updatedAt = now
      await this.saveJob(job)
      return { status: job.status, job, message: '事实账本缺少任务记录的事件，拒绝恢复', digestVerified: false }
    }
    if (digest !== job.inputDigest) {
      job.status = 'NEEDS_ATTENTION'
      job.lastError = PROCESS_ERRORS.SHADOW_INPUT_MISMATCH
      job.updatedAt = now
      await this.saveJob(job)
      return { status: job.status, job, message: '事实源摘要与任务身份不一致，拒绝恢复', digestVerified: false }
    }
    const snapshot = await this.store.get(job.snapshotId)
    if (!snapshot) {
      job.status = 'NEEDS_ATTENTION'
      job.lastError = PROCESS_ERRORS.MISSING_SNAPSHOT
      job.updatedAt = now
      await this.saveJob(job)
      return { status: job.status, job, message: '快照缺失', digestVerified: false }
    }
    job.status = 'QUEUED'
    job.attempts = 0
    job.lastError = null
    job.updatedAt = now
    await this.saveJob(job)
    const result = await this.runJob(job, snapshot, events, now)
    inc(METRIC.shadowJobsRecovered, 1, { equipmentId: job.equipmentId, status: result.status })
    log().info('process.shadow.recovered', '影子任务已从事实源恢复', {
      component: 'process',
      equipmentId: job.equipmentId,
      jobKey: job.jobKey,
      status: result.status,
      digestVerified: true,
    })
    return { ...result, digestVerified: true }
  }

  /** 重启恢复：把中断的 RUNNING 任务置回 QUEUED（不依赖内存态） */
  async requeueInterrupted(now: number): Promise<number> {
    const rows = await this.db.all<{ job_key: string }>(
      "SELECT job_key FROM process_shadow_job WHERE status IN ('RUNNING','BACKPRESSURE')",
    )
    for (const row of rows) {
      await this.db.run(
        "UPDATE process_shadow_job SET status = 'QUEUED', updated_at_ms = ? WHERE job_key = ?",
        [now, row.job_key],
      )
    }
    return rows.length
  }

  /** 把队列深度写入指标（诊断用，不参与业务判定） */
  private async recordDepth(): Promise<void> {
    try {
      const depth = await this.depth()
      gauge(METRIC.shadowQueueDepth, depth.queued + depth.running, { status: 'active' })
      gauge(METRIC.shadowQueueDepth, depth.backpressure, { status: 'backpressure' })
      gauge(METRIC.shadowQueueDepth, depth.needsAttention, { status: 'needs_attention' })
    } catch {
      // 指标失败不影响任务
    }
  }

  /**
   * 设备级影子诊断（Proposal §5.8）：最后成功任务/快照、队列深度、失败与背压计数。
   * 仅用于诊断，**不**参与任何业务判定或读数。
   */
  async diagnostics(equipmentId: string): Promise<{
    equipmentId: string
    lastSuccess: { jobKey: string; snapshotId: string; runId: string | null; finishedAt: number; revision: number } | null
    depth: { queued: number; running: number; failed: number; backpressure: number; needsAttention: number }
    failedJobs: number
    needsAttentionJobs: number
    lastError: string | null
  }> {
    const row = await this.db.get<{
      job_key: string
      snapshot_id: string
      run_id: string | null
      updated_at_ms: number
      revision: number
    }>(
      `SELECT job_key, snapshot_id, run_id, updated_at_ms, revision FROM process_shadow_job
        WHERE equipment_id = ? AND status = 'SUCCEEDED'
        ORDER BY updated_at_ms DESC LIMIT 1`,
      [equipmentId],
    )
    const rows = await this.db.all<{ status: string; c: number }>(
      'SELECT status, COUNT(*) AS c FROM process_shadow_job WHERE equipment_id = ? GROUP BY status',
      [equipmentId],
    )
    const byStatus = new Map(rows.map((r) => [r.status, Number(r.c)]))
    const lastErrorRow = await this.db.get<{ last_error: string | null }>(
      `SELECT last_error FROM process_shadow_job WHERE equipment_id = ? AND last_error IS NOT NULL
        ORDER BY updated_at_ms DESC LIMIT 1`,
      [equipmentId],
    )
    return {
      equipmentId,
      lastSuccess: row
        ? {
            jobKey: row.job_key,
            snapshotId: row.snapshot_id,
            runId: row.run_id,
            finishedAt: Number(row.updated_at_ms),
            revision: Number(row.revision),
          }
        : null,
      depth: {
        queued: byStatus.get('QUEUED') ?? 0,
        running: byStatus.get('RUNNING') ?? 0,
        failed: byStatus.get('FAILED') ?? 0,
        backpressure: byStatus.get('BACKPRESSURE') ?? 0,
        needsAttention: byStatus.get('NEEDS_ATTENTION') ?? 0,
      },
      failedJobs: byStatus.get('FAILED') ?? 0,
      needsAttentionJobs: byStatus.get('NEEDS_ATTENTION') ?? 0,
      lastError: lastErrorRow?.last_error ?? null,
    }
  }

  /**
   * 服务启动恢复流程（受控）：
   *  1) `requeueInterrupted()` 把 RUNNING/BACKPRESSURE 置回 QUEUED（持久化，不依赖内存）；
   *  2) 对每个 QUEUED 任务**从原始事实账本重建输入**并校验 digest/版本/检查点，
   *     通过 `resumeFromFacts()` 执行（内部再做 digest 校验与 CAS 检查点提交）；
   *  3) 失败只标记 `NEEDS_ATTENTION` 并写日志，不抛异常、不影响 Legacy 与启动。
   */
  async recoverOnStartup(
    loadFacts: (job: { equipmentId: string; from: number; to: number }) => Promise<readonly ProcessEvidence[]>,
    now: number,
  ): Promise<{ requeued: number; recovered: number; needsAttention: number; details: readonly string[] }> {
    const requeued = await this.requeueInterrupted(now)
    const details: string[] = []
    let recovered = 0
    let needsAttention = 0
    const pending = await this.list('QUEUED')
    for (const job of pending) {
      try {
        const result = await this.resumeFromFacts(job.jobKey, loadFacts, now)
        if (result.status === 'SUCCEEDED') {
          recovered += 1
          details.push(`${job.jobKey}: recovered`)
        } else {
          needsAttention += 1
          details.push(`${job.jobKey}: ${result.status}${result.message ? ` (${result.message})` : ''}`)
        }
      } catch (err) {
        needsAttention += 1
        details.push(`${job.jobKey}: throw ${err instanceof Error ? err.message : String(err)}`)
        try {
          await this.db.run(
            "UPDATE process_shadow_job SET status = 'NEEDS_ATTENTION', last_error = ?, updated_at_ms = ? WHERE job_key = ?",
            [PROCESS_ERRORS.SHADOW_NEEDS_ATTENTION, now, job.jobKey],
          )
        } catch {
          // 标记失败也不阻塞启动
        }
      }
    }
    if (requeued > 0 || pending.length > 0) {
      log().info('process.shadow.startup_recovery', '启动时影子任务恢复完成', {
        component: 'process',
        requeued,
        pending: pending.length,
        recovered,
        needsAttention,
      })
    }
    return { requeued, recovered, needsAttention, details }
  }

  async list(status?: ShadowJobStatus): Promise<ShadowJob[]> {
    const rows = await this.db.all<{ job_key: string }>(
      status ? 'SELECT job_key FROM process_shadow_job WHERE status = ? ORDER BY created_at_ms' : 'SELECT job_key FROM process_shadow_job ORDER BY created_at_ms',
      status ? [status] : [],
    )
    const jobs: ShadowJob[] = []
    for (const row of rows) {
      const job = await this.loadJob(row.job_key)
      if (job) jobs.push(job)
    }
    return jobs
  }
}
