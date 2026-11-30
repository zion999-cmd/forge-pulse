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
import { loadCheckpoint, runProcess } from './runner'
import { SnapshotStore, sha256Hex } from './store'
import { canonicalStringify } from '../../../src/models/process/canonical'
import type { ProcessEvidence } from '../../../src/models/process/execution/index'

export type ShadowJobStatus = 'QUEUED' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'BACKPRESSURE' | 'NEEDS_ATTENTION'

export interface ShadowJob {
  jobKey: string
  equipmentId: string
  snapshotId: string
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

export function evidenceInputDigest(events: readonly ProcessEvidence[]): string {
  return sha256Hex(
    canonicalStringify(
      [...events]
        .map((e) => ({ id: e.eventId, at: e.observedAt, point: e.pointId, level: e.level, origin: e.origin, quality: e.quality }))
        .sort((a, b) => (a.at !== b.at ? a.at - b.at : a.id < b.id ? -1 : 1)),
    ),
  )
}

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
      `INSERT INTO process_shadow_job (job_key, equipment_id, snapshot_id, input_digest, from_ms, to_ms, evaluation_at_ms,
         watermark_ms, status, attempts, max_attempts, last_error, revision, run_id, created_at_ms, updated_at_ms)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(job_key) DO UPDATE SET
         status = excluded.status, attempts = excluded.attempts, last_error = excluded.last_error,
         revision = excluded.revision, run_id = excluded.run_id, updated_at_ms = excluded.updated_at_ms`,
      [
        job.jobKey,
        job.equipmentId,
        job.snapshotId,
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

    const inputDigest = evidenceInputDigest(input.events)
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
      return { status: 'BACKPRESSURE', job: blocked, errorCode: PROCESS_ERRORS.SHADOW_BACKPRESSURE, message: '队列已满，任务持久化为 BACKPRESSURE' }
    }

    const job: ShadowJob = existing ?? {
      jobKey,
      equipmentId: input.equipmentId,
      snapshotId: snapshot.snapshotId,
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
        return { status: 'SUCCEEDED', job }
      }
      job.lastError = run.errorCode ?? PROCESS_ERRORS.RUN_FAILED
      if (job.lastError === PROCESS_ERRORS.CHECKPOINT_STATE_MISMATCH) break
    }
    job.status = job.attempts >= job.maxAttempts ? 'NEEDS_ATTENTION' : 'FAILED'
    job.updatedAt = now
    await this.saveJob(job)
    return {
      status: job.status,
      job,
      errorCode: job.lastError ?? PROCESS_ERRORS.SHADOW_NEEDS_ATTENTION,
      message: `重试 ${job.attempts} 次后失败（已持久化，需人工恢复）`,
    }
  }

  /** 人工恢复：把失败/背压任务重新排队并立即执行 */
  async recover(jobKey: string, events: readonly ProcessEvidence[], now: number): Promise<{ status: ShadowJobStatus; job: ShadowJob | null; message?: string }> {
    const job = await this.loadJob(jobKey)
    if (!job) return { status: 'FAILED', job: null, message: '任务不存在' }
    const snapshot = await this.store.get(job.snapshotId)
    if (!snapshot) return { status: 'FAILED', job, message: '快照缺失' }
    job.status = 'QUEUED'
    job.attempts = 0
    job.lastError = null
    job.updatedAt = now
    await this.saveJob(job)
    return this.runJob(job, snapshot, events, now)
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
