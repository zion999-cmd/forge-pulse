import type { SqlDatabase } from '../db/database'
import type { EquipmentEvent } from '../../../src/models/types'
import type { CheckpointState } from './incremental'

/**
 * 派生进度持久化：待派生任务 + 每设备检查点。
 *
 * 语义：
 *  - 任务与「事实 + 批次账本」在**同一事务**登记 → 事实持久化成功即任务可见（进程退出不丢）；
 *  - 检查点与对应的周期/阶段/状态写入在**同一事务**提交 → 不存在"水位已前进但结果未提交"；
 *  - 任务表是唯一的工作队列（数据库驱动，不依赖进程内内存或外部中间件）。
 */

export interface DerivationTask {
  equipmentId: string
  dirtyFromObservedAt: number
  dirtyFromEventId: string
  reason: string
  attempts: number
  nextAttemptAt: number
  lastError: string | null
  fullRecompute: boolean
}

export interface CheckpointRow extends CheckpointState {
  equipmentId: string
  version: number
  lastSuccessAt: number | null
  lastError: string | null
  failedAttempts: number
  updatedAt: number
}

export const BEGINNING_EVENT_ID = ''

export async function enqueueTask(
  db: SqlDatabase,
  input: {
    equipmentId: string
    /** 需要重算的事件时间下界；正常采集只需新事件的实际下界 */
    dirtyFromObservedAt: number
    dirtyFromEventId?: string
    reason: string
    fullRecompute?: boolean
    now: number
  },
): Promise<void> {
  // 同一设备多次登记 → 合并为"更早的下界"，避免重复任务与漏算
  await db.run(
    `INSERT INTO derivation_task (equipment_id, dirty_from_observed_at_ms, dirty_from_event_id, reason,
        attempts, next_attempt_at_ms, last_error, full_recompute, created_at_ms, updated_at_ms)
     VALUES (?,?,?,?,0,?,NULL,?,?,?)
     ON CONFLICT(equipment_id) DO UPDATE SET
       dirty_from_observed_at_ms = LEAST(derivation_task.dirty_from_observed_at_ms, EXCLUDED.dirty_from_observed_at_ms),
       dirty_from_event_id = CASE
          WHEN EXCLUDED.dirty_from_observed_at_ms < derivation_task.dirty_from_observed_at_ms THEN EXCLUDED.dirty_from_event_id
          ELSE derivation_task.dirty_from_event_id END,
       full_recompute = derivation_task.full_recompute OR EXCLUDED.full_recompute,
       reason = CASE WHEN derivation_task.full_recompute OR EXCLUDED.full_recompute THEN 'full' ELSE derivation_task.reason END,
       next_attempt_at_ms = LEAST(derivation_task.next_attempt_at_ms, EXCLUDED.next_attempt_at_ms),
       updated_at_ms = EXCLUDED.updated_at_ms`,
    [
      input.equipmentId,
      input.dirtyFromObservedAt,
      input.dirtyFromEventId ?? BEGINNING_EVENT_ID,
      input.fullRecompute ? 'full' : input.reason,
      input.now,
      input.fullRecompute === true,
      input.now,
      input.now,
    ],
  )
}

export async function claimDueTasks(db: SqlDatabase, now: number, limit: number): Promise<DerivationTask[]> {
  const rows = await db.all<Record<string, unknown>>(
    `SELECT * FROM derivation_task
      WHERE next_attempt_at_ms <= ?
      ORDER BY next_attempt_at_ms ASC
      LIMIT ?`,
    [now, limit],
  )
  return rows.map((row) => ({
    equipmentId: String(row.equipment_id),
    dirtyFromObservedAt: Number(row.dirty_from_observed_at_ms),
    dirtyFromEventId: String(row.dirty_from_event_id ?? ''),
    reason: String(row.reason ?? 'ingest'),
    attempts: Number(row.attempts ?? 0),
    nextAttemptAt: Number(row.next_attempt_at_ms),
    lastError: row.last_error == null ? null : String(row.last_error),
    fullRecompute: row.full_recompute === true,
  }))
}

export async function loadTask(db: SqlDatabase, equipmentId: string): Promise<DerivationTask | null> {
  const rows = await db.all<Record<string, unknown>>('SELECT * FROM derivation_task WHERE equipment_id = ?', [
    equipmentId,
  ])
  const row = rows[0]
  if (!row) return null
  return {
    equipmentId: String(row.equipment_id),
    dirtyFromObservedAt: Number(row.dirty_from_observed_at_ms),
    dirtyFromEventId: String(row.dirty_from_event_id ?? ''),
    reason: String(row.reason ?? 'ingest'),
    attempts: Number(row.attempts ?? 0),
    nextAttemptAt: Number(row.next_attempt_at_ms),
    lastError: row.last_error == null ? null : String(row.last_error),
    fullRecompute: row.full_recompute === true,
  }
}

export async function countDueTasks(db: SqlDatabase, now: number): Promise<number> {
  const row = await db.get<{ c: number }>(
    'SELECT COUNT(*)::int AS c FROM derivation_task WHERE next_attempt_at_ms <= ?',
    [now],
  )
  return Number(row?.c ?? 0)
}

export async function deleteTask(db: SqlDatabase, equipmentId: string): Promise<void> {
  await db.run('DELETE FROM derivation_task WHERE equipment_id = ?', [equipmentId])
}

export async function markTaskFailed(
  db: SqlDatabase,
  equipmentId: string,
  error: string,
  nextAttemptAt: number,
  now: number,
): Promise<void> {
  await db.run(
    `UPDATE derivation_task
        SET attempts = attempts + 1, last_error = ?, next_attempt_at_ms = ?, updated_at_ms = ?
      WHERE equipment_id = ?`,
    [error.slice(0, 500), nextAttemptAt, now, equipmentId],
  )
}

export async function listTasks(db: SqlDatabase): Promise<DerivationTask[]> {
  const rows = await db.all<Record<string, unknown>>('SELECT * FROM derivation_task ORDER BY equipment_id')
  return rows.map((row) => ({
    equipmentId: String(row.equipment_id),
    dirtyFromObservedAt: Number(row.dirty_from_observed_at_ms),
    dirtyFromEventId: String(row.dirty_from_event_id ?? ''),
    reason: String(row.reason ?? 'ingest'),
    attempts: Number(row.attempts ?? 0),
    nextAttemptAt: Number(row.next_attempt_at_ms),
    lastError: row.last_error == null ? null : String(row.last_error),
    fullRecompute: row.full_recompute === true,
  }))
}

export async function loadCheckpoint(db: SqlDatabase, equipmentId: string): Promise<CheckpointRow | null> {
  const row = await db.get<Record<string, unknown>>('SELECT * FROM derivation_checkpoint WHERE equipment_id = ?', [
    equipmentId,
  ])
  if (!row) return null
  const raw = row.context_events
  const contextEvents = (typeof raw === 'string' ? JSON.parse(raw) : raw) as EquipmentEvent[]
  return {
    equipmentId: String(row.equipment_id),
    coveredObservedAt: Number(row.covered_observed_at_ms),
    coveredEventId: String(row.covered_event_id ?? ''),
    contextFrom: Number(row.context_from_ms),
    contextEvents: Array.isArray(contextEvents) ? contextEvents : [],
    ruleVersionId: row.rule_version_id == null ? null : String(row.rule_version_id),
    version: Number(row.version ?? 0),
    lastSuccessAt: row.last_success_at_ms == null ? null : Number(row.last_success_at_ms),
    lastError: row.last_error == null ? null : String(row.last_error),
    failedAttempts: Number(row.failed_attempts ?? 0),
    updatedAt: Number(row.updated_at_ms),
  }
}

export async function saveCheckpoint(
  db: SqlDatabase,
  equipmentId: string,
  state: CheckpointState,
  now: number,
  ruleVersionId: string | null,
): Promise<void> {
  const payload = JSON.stringify(state.contextEvents)
  await db.run(
    `INSERT INTO derivation_checkpoint (equipment_id, covered_observed_at_ms, covered_event_id, context_from_ms,
        context_events, rule_version_id, version, last_success_at_ms, last_error, failed_attempts, updated_at_ms)
     VALUES (?,?,?,?,?::jsonb,?,1,?,NULL,0,?)
     ON CONFLICT(equipment_id) DO UPDATE SET
       covered_observed_at_ms = EXCLUDED.covered_observed_at_ms,
       covered_event_id = EXCLUDED.covered_event_id,
       context_from_ms = EXCLUDED.context_from_ms,
       context_events = EXCLUDED.context_events,
       rule_version_id = EXCLUDED.rule_version_id,
       version = derivation_checkpoint.version + 1,
       last_success_at_ms = EXCLUDED.last_success_at_ms,
       last_error = NULL,
       failed_attempts = 0,
       updated_at_ms = EXCLUDED.updated_at_ms`,
    [
      equipmentId,
      state.coveredObservedAt,
      state.coveredEventId,
      state.contextFrom,
      payload,
      ruleVersionId,
      now,
      now,
    ],
  )
}

export async function recordCheckpointFailure(
  db: SqlDatabase,
  equipmentId: string,
  error: string,
  now: number,
): Promise<void> {
  await db.run(
    `UPDATE derivation_checkpoint
        SET last_error = ?, failed_attempts = failed_attempts + 1, updated_at_ms = ?
      WHERE equipment_id = ?`,
    [error.slice(0, 500), now, equipmentId],
  )
}

export async function listCheckpoints(db: SqlDatabase): Promise<{ equipmentId: string; version: number; updatedAt: number; lastSuccessAt: number | null; contextEvents: number }[]> {
  const rows = await db.all<Record<string, unknown>>(
    `SELECT equipment_id, version, updated_at_ms, last_success_at_ms,
            CASE WHEN jsonb_typeof(context_events) = 'array' THEN jsonb_array_length(context_events) ELSE 0 END AS ctx
       FROM derivation_checkpoint ORDER BY equipment_id`,
  )
  return rows.map((row) => ({
    equipmentId: String(row.equipment_id),
    version: Number(row.version ?? 0),
    updatedAt: Number(row.updated_at_ms),
    lastSuccessAt: row.last_success_at_ms == null ? null : Number(row.last_success_at_ms),
    contextEvents: Number(row.ctx ?? 0),
  }))
}
