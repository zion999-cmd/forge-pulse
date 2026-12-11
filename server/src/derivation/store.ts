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
  /** 任务版本：每次登记自增。Worker 只删除自己读到的那一代 */
  generation: number
  /** dirty_from 语义：true = 含首条（新登记）；false = 严格其后（迟到分页续跑游标） */
  dirtyFromInclusive: boolean
}

export interface CheckpointRow extends CheckpointState {
  equipmentId: string
  version: number
  lastSuccessAt: number | null
  lastError: string | null
  failedAttempts: number
  updatedAt: number
  /** 超出单次桶重算上限的历史修正起点（NULL = 无待办） */
  bucketBacklogFromMs: number | null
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
        attempts, next_attempt_at_ms, last_error, full_recompute, generation, dirty_from_inclusive,
        created_at_ms, updated_at_ms)
     VALUES (?,?,?,?,0,?,NULL,?,0,TRUE,?,?)
     ON CONFLICT(equipment_id) DO UPDATE SET
       -- 合并下界必须用完整排序键 (observed_at, event_id)：同毫秒下更小的 event_id 才是真正更早的事实
       generation = derivation_task.generation + 1,
       -- 新登记的事实下界是"含首条"的；若已有续跑游标且新下界更晚，则保留严格游标语义
       dirty_from_inclusive = CASE
          WHEN EXCLUDED.dirty_from_observed_at_ms < derivation_task.dirty_from_observed_at_ms
            OR (EXCLUDED.dirty_from_observed_at_ms = derivation_task.dirty_from_observed_at_ms
                AND EXCLUDED.dirty_from_event_id < derivation_task.dirty_from_event_id) THEN TRUE
          ELSE derivation_task.dirty_from_inclusive END,
       dirty_from_event_id = CASE
          WHEN EXCLUDED.dirty_from_observed_at_ms < derivation_task.dirty_from_observed_at_ms THEN EXCLUDED.dirty_from_event_id
          WHEN EXCLUDED.dirty_from_observed_at_ms = derivation_task.dirty_from_observed_at_ms
               AND EXCLUDED.dirty_from_event_id < derivation_task.dirty_from_event_id THEN EXCLUDED.dirty_from_event_id
          ELSE derivation_task.dirty_from_event_id END,
       dirty_from_observed_at_ms = LEAST(derivation_task.dirty_from_observed_at_ms, EXCLUDED.dirty_from_observed_at_ms),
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
    generation: Number(row.generation ?? 0),
    dirtyFromInclusive: row.dirty_from_inclusive !== false,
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
    generation: Number(row.generation ?? 0),
    dirtyFromInclusive: row.dirty_from_inclusive !== false,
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

/**
 * 条件删除：只有"本轮读到的那一代"仍是当前版本时才删除。
 * 若期间 ingest 又登记了新事实（generation 自增），任务保留 → 下一轮继续派生，绝不误删。
 */
export async function deleteTaskIfUnchanged(
  db: SqlDatabase,
  equipmentId: string,
  generation: number,
): Promise<boolean> {
  const result = await db.run('DELETE FROM derivation_task WHERE equipment_id = ? AND generation = ?', [
    equipmentId,
    generation,
  ])
  return Number(result.changes ?? 0) > 0
}

/** 本轮达到单次读取上限：保留任务并让它立即再次到期（不等待周期刷新） */
export async function keepTaskForContinuation(
  db: SqlDatabase,
  equipmentId: string,
  generation: number,
  now: number,
  /** 本轮处理到的最后一个事实（完整排序键）：下一轮从它之后继续，避免重复读同一批 */
  nextDirtyFromObservedAt?: number,
  nextDirtyFromEventId?: string,
): Promise<void> {
  // 续跑游标一律"严格其后"：下一轮不会重复读取刚处理过的边界事件。
  // 注意：不能用 `CASE WHEN ? IS NULL`（PostgreSQL 无法推断裸参数类型），按是否有游标分别拼装。
  const advanceCursor = nextDirtyFromObservedAt != null && nextDirtyFromEventId != null
  await db.run(
    advanceCursor
      ? `UPDATE derivation_task
            SET generation = generation + 1, attempts = 0, next_attempt_at_ms = ?, last_error = NULL, updated_at_ms = ?,
                dirty_from_observed_at_ms = ?, dirty_from_event_id = ?, dirty_from_inclusive = FALSE
          WHERE equipment_id = ? AND generation = ?`
      : `UPDATE derivation_task
            SET generation = generation + 1, attempts = 0, next_attempt_at_ms = ?, last_error = NULL, updated_at_ms = ?
          WHERE equipment_id = ? AND generation = ?`,
    advanceCursor
      ? [now, now, nextDirtyFromObservedAt, nextDirtyFromEventId, equipmentId, generation]
      : [now, now, equipmentId, generation],
  )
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
    generation: Number(row.generation ?? 0),
    dirtyFromInclusive: row.dirty_from_inclusive !== false,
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
    bucketBacklogFromMs: row.bucket_backlog_from_ms == null ? null : Number(row.bucket_backlog_from_ms),
  }
}

export async function saveCheckpoint(
  db: SqlDatabase,
  equipmentId: string,
  state: CheckpointState,
  now: number,
  ruleVersionId: string | null,
  bucketBacklogFromMs: number | null = null,
): Promise<void> {
  const payload = JSON.stringify(state.contextEvents)
  await db.run(
    `INSERT INTO derivation_checkpoint (equipment_id, covered_observed_at_ms, covered_event_id, context_from_ms,
        context_events, rule_version_id, version, last_success_at_ms, last_error, failed_attempts,
        bucket_backlog_from_ms, updated_at_ms)
     VALUES (?,?,?,?,?::jsonb,?,1,?,NULL,0,?,?)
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
       bucket_backlog_from_ms = EXCLUDED.bucket_backlog_from_ms,
       updated_at_ms = EXCLUDED.updated_at_ms`,
    [
      equipmentId,
      state.coveredObservedAt,
      state.coveredEventId,
      state.contextFrom,
      payload,
      ruleVersionId,
      now,
      bucketBacklogFromMs,
      now,
    ],
  )
}

/** 只更新桶回填进度指针（与派生结果同事务） */
export async function setBucketBacklog(
  db: SqlDatabase,
  equipmentId: string,
  backlogFromMs: number | null,
): Promise<void> {
  await db.run('UPDATE derivation_checkpoint SET bucket_backlog_from_ms = ? WHERE equipment_id = ?', [
    backlogFromMs,
    equipmentId,
  ])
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
