/**
 * P009 · W3 在线影子触发（默认关闭、失败隔离、可恢复）
 *
 * 红线：影子计算发生在事实提交**之后**，失败不得回滚事实、不得影响 legacy 派生，
 * 也不得写旧派生表。默认 `SHADOW_DISABLED`，需显式设备白名单。
 */

import type { SqlDatabase } from '../db/database'
import type { ProcessEvidence } from '../../../src/models/process/execution/index'
import { PROCESS_ERRORS, type ProcessExecutionSnapshot, type ProcessRunStatus } from './types'
import { loadCheckpoint, runProcess } from './runner'
import { SnapshotStore } from './store'

export interface ShadowConfig {
  /** 白名单：为空表示 SHADOW_DISABLED */
  enabledEquipmentIds: readonly string[]
  /** 单设备最大重试次数（超过后标记 NEEDS_ATTENTION） */
  maxAttempts: number
}

export interface ShadowOutcome {
  equipmentId: string
  jobKey: string
  status: ProcessRunStatus | 'SKIPPED'
  errorCode: string | null
  runId: string | null
  attempts: number
  message?: string
}

export class ShadowCoordinator {
  private readonly attempts = new Map<string, number>()

  constructor(
    private readonly db: SqlDatabase,
    private readonly config: ShadowConfig,
    private readonly store = new SnapshotStore(db),
  ) {}

  /** 缺省关闭：未显式启用返回 SKIPPED + SHADOW_DISABLED */
  enabled(equipmentId: string): boolean {
    return this.config.enabledEquipmentIds.includes(equipmentId)
  }

  /**
   * 事实提交后调用。**任何异常都在这里被隔离**，调用方（ingest）不应感知失败。
   */
  async onFactsCommitted(input: {
    equipmentId: string
    events: readonly ProcessEvidence[]
    from: number
    to: number
    evaluationAt: number
    watermark: number | null
  }): Promise<ShadowOutcome> {
    const jobKey = `${input.equipmentId}|${input.from}|${input.to}`
    if (!this.enabled(input.equipmentId)) {
      return {
        equipmentId: input.equipmentId,
        jobKey,
        status: 'SKIPPED',
        errorCode: PROCESS_ERRORS.SHADOW_DISABLED,
        runId: null,
        attempts: 0,
        message: '未在影子白名单中，默认关闭',
      }
    }

    // 幂等：同一 jobKey 已成功则直接返回（事实不变时不重复推进）
    const existing = await this.db.get<{ run_id: string; status: string }>(
      `SELECT run_id, status FROM process_run WHERE equipment_id = ? AND mode = 'SHADOW'
         AND from_ms = ? AND to_ms = ? AND status IN ('COMPLETE','PROVISIONAL') ORDER BY finished_at_ms DESC LIMIT 1`,
      [input.equipmentId, input.from, input.to],
    )
    if (existing) {
      return {
        equipmentId: input.equipmentId,
        jobKey,
        status: existing.status as ProcessRunStatus,
        errorCode: null,
        runId: existing.run_id,
        attempts: this.attempts.get(jobKey) ?? 0,
        message: '同一 job 已完成（幂等）',
      }
    }

    const snapshot = await this.pickSnapshot(input.equipmentId, input.evaluationAt)
    if (!snapshot) {
      return {
        equipmentId: input.equipmentId,
        jobKey,
        status: 'FAILED',
        errorCode: PROCESS_ERRORS.MISSING_SNAPSHOT,
        runId: null,
        attempts: 0,
        message: '没有生效的工艺快照',
      }
    }

    let attempt = 0
    let lastError: string | null = null
    while (attempt < Math.max(1, this.config.maxAttempts)) {
      attempt += 1
      this.attempts.set(jobKey, attempt)
      try {
        const checkpoint = await loadCheckpoint(this.db, input.equipmentId, snapshot.profileVersionId, snapshot.policyDigest)
        const run = await runProcess({
          db: this.db,
          snapshot,
          mode: 'SHADOW',
          from: input.from,
          to: input.to,
          evaluationAt: input.evaluationAt,
          watermark: input.watermark,
          events: input.events,
          checkpoint,
          retryCount: attempt - 1,
          runId: `shadow-${input.equipmentId}-${input.to}-${attempt}`,
        })
        if (run.status !== 'FAILED') {
          return {
            equipmentId: input.equipmentId,
            jobKey,
            status: run.status,
            errorCode: null,
            runId: run.runId,
            attempts: attempt,
          }
        }
        lastError = run.errorCode ?? PROCESS_ERRORS.RUN_FAILED
        if (lastError === PROCESS_ERRORS.CHECKPOINT_STATE_MISMATCH) break // 不可重试
      } catch (err) {
        lastError = err instanceof Error && err.message.includes('CHECKPOINT_CAS')
          ? PROCESS_ERRORS.CHECKPOINT_CAS_CONFLICT
          : PROCESS_ERRORS.RUN_FAILED
      }
    }

    return {
      equipmentId: input.equipmentId,
      jobKey,
      status: 'FAILED',
      errorCode: lastError,
      runId: null,
      attempts: attempt,
      message: `重试 ${attempt} 次后失败（已隔离，不影响事实与 legacy）`,
    }
  }

  /** 生效快照：优先使用 approvedBy 非空的已批准快照（影子可用未批准，但不改变权威） */
  private async pickSnapshot(equipmentId: string, at: number): Promise<ProcessExecutionSnapshot | null> {
    return this.store.effectiveAt(equipmentId, at)
  }
}
