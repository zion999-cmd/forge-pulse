/**
 * P009 · W2/W3/W4 单一 Process Runner
 *
 * 在线影子与 Process Replay 都调用这里；这里只做：
 *   证据加载 → 版本/检查点校验 → `advanceProcess()`（P008 唯一内核）→ 结果/检查点持久化。
 * 不实现第二套条件、去抖或状态机。
 */

import type { SqlDatabase } from '../db/database'
import {
  advanceProcess,
  createInitialProcessState,
  validateAdvance,
  type ExecutionPolicy,
  type ProcessEvidence,
  type ProcessRuntimeState,
} from '../../../src/models/process/execution/index'
import { canonicalStringify } from '../../../src/models/process/canonical'
import { PROCESS_ERRORS, type ProcessExecutionSnapshot, type ProcessRunMode, type ProcessRunStatus, type SerializedProcessCheckpoint } from './types'
import { sha256Hex } from './store'

export interface RunProcessInput {
  db: SqlDatabase
  snapshot: ProcessExecutionSnapshot
  mode: ProcessRunMode
  from: number
  to: number
  evaluationAt: number
  /** null = 没有可信完备边界 → 结果只能是 PROVISIONAL */
  watermark: number | null
  events: readonly ProcessEvidence[]
  checkpoint?: SerializedProcessCheckpoint | null
  persist?: boolean
  runId?: string
  retryCount?: number
}

export interface RunProcessOutput {
  runId: string
  status: ProcessRunStatus
  errorCode: string | null
  message?: string
  derived: {
    phases: readonly unknown[]
    actions: readonly unknown[]
    cycles: readonly unknown[]
    anomalies: readonly unknown[]
  }
  state: ProcessRuntimeState | null
  inputDigest: string
  resultDigest: string | null
  provenance: Record<string, unknown>
  persisted: boolean
}

export function evidenceDigest(events: readonly ProcessEvidence[]): string {
  return sha256Hex(
    canonicalStringify(
      [...events]
        .map((e) => ({
          id: e.eventId,
          at: e.observedAt,
          point: e.pointId,
          level: e.level,
          number: e.numberValue ?? null,
          enumValue: e.enumValue ?? null,
          origin: e.origin,
          quality: e.quality,
          gap: e.gap ?? null,
        }))
        .sort((a, b) => (a.at !== b.at ? a.at - b.at : a.id < b.id ? -1 : 1)),
    ),
  )
}

function derivedDigest(derived: RunProcessOutput['derived'], provenance: Record<string, unknown>): string {
  const key = (item: unknown) => {
    const record = item as Record<string, unknown>
    return String(record.instanceId ?? record.anomalyId ?? '')
  }
  return sha256Hex(
    canonicalStringify({
      provenance,
      phases: [...derived.phases].map((p) => p as Record<string, unknown>).sort((a, b) => (key(a) < key(b) ? -1 : 1)),
      actions: [...derived.actions].map((p) => p as Record<string, unknown>).sort((a, b) => (key(a) < key(b) ? -1 : 1)),
      cycles: [...derived.cycles].map((p) => p as Record<string, unknown>).sort((a, b) => (key(a) < key(b) ? -1 : 1)),
      anomalies: [...derived.anomalies].map((p) => p as Record<string, unknown>).sort((a, b) => (key(a) < key(b) ? -1 : 1)),
    }),
  )
}

export async function loadCheckpoint(
  db: SqlDatabase,
  equipmentId: string,
  profileVersionId: string,
  policyDigest: string,
): Promise<SerializedProcessCheckpoint | null> {
  const row = await db.get<{
    equipment_id: string
    profile_version_id: string
    policy_digest: string
    state_json: string
    state_digest: string
    cursor_ms: number
    finalized_through_ms: number | null
    updated_at_ms: number
  }>(
    `SELECT equipment_id, profile_version_id, policy_digest, state_json, state_digest, cursor_ms, finalized_through_ms, updated_at_ms
       FROM process_checkpoint WHERE equipment_id = ? AND profile_version_id = ? AND policy_digest = ?`,
    [equipmentId, profileVersionId, policyDigest],
  )
  if (!row) return null
  return {
    equipmentId: row.equipment_id,
    profileVersionId: row.profile_version_id,
    policyDigest: row.policy_digest,
    state: typeof row.state_json === 'string' ? JSON.parse(row.state_json) : row.state_json,
    stateDigest: row.state_digest,
    cursor: Number(row.cursor_ms),
    finalizedThrough: row.finalized_through_ms === null ? null : Number(row.finalized_through_ms),
    updatedAt: Number(row.updated_at_ms),
  }
}

export async function runProcess(input: RunProcessInput): Promise<RunProcessOutput> {
  const { db, snapshot, mode, from, to, evaluationAt, events } = input
  const runId = input.runId ?? `run-${mode.toLowerCase()}-${snapshot.snapshotId}-${evaluationAt}`
  const inputDigest = evidenceDigest(events)
  const provenanceBase: Record<string, unknown> = {
    engineVersion: snapshot.engineVersion,
    policyVersion: snapshot.policyVersion,
    policyDigest: snapshot.policyDigest,
    orderingVersion: snapshot.orderingVersion,
    profileVersionId: snapshot.profileVersionId,
    planDigest: snapshot.planDigest,
    snapshotId: snapshot.snapshotId,
    equipmentId: snapshot.equipmentId,
    inputDigest,
    mode,
    from,
    to,
    evaluationAt,
    watermark: input.watermark,
  }

  const fail = (errorCode: string, message: string): RunProcessOutput => ({
    runId,
    status: 'FAILED',
    errorCode,
    message,
    derived: { phases: [], actions: [], cycles: [], anomalies: [] },
    state: null,
    inputDigest,
    resultDigest: null,
    provenance: provenanceBase,
    persisted: false,
  })

  // 检查点身份校验：跨版本/跨策略的 state 不得混用
  if (input.checkpoint) {
    if (
      input.checkpoint.profileVersionId !== snapshot.profileVersionId ||
      input.checkpoint.policyDigest !== snapshot.policyDigest
    ) {
      return fail(PROCESS_ERRORS.CHECKPOINT_STATE_MISMATCH, '检查点属于不同的 profile/policy 版本，不能混用')
    }
    const stateDigest = sha256Hex(canonicalStringify(input.checkpoint.state))
    if (stateDigest !== input.checkpoint.stateDigest) {
      return fail(PROCESS_ERRORS.CHECKPOINT_STATE_MISMATCH, '检查点状态摘要不匹配（可能被篡改）')
    }
  }

  const policy = snapshot.policy as ExecutionPolicy
  const state =
    (input.checkpoint?.state as ProcessRuntimeState | undefined) ??
    createInitialProcessState({ plan: snapshot.plan, policy })

  const precheck = validateAdvance({
    plan: snapshot.plan,
    policy,
    state,
    evidenceBatch: events,
    watermark: input.watermark ?? evaluationAt,
    evaluationAt,
  })
  if (!precheck.ok) {
    return fail(PROCESS_ERRORS.RUN_FAILED, precheck.issues.map((i) => `${i.code}@${i.path}`).join('; ').slice(0, 300))
  }

  const result = advanceProcess({
    plan: snapshot.plan,
    policy,
    state,
    evidenceBatch: events,
    watermark: input.watermark ?? evaluationAt,
    evaluationAt,
  })

  const derived = {
    phases: result.state.phases.closed,
    actions: result.state.actions.closed,
    cycles: result.state.cycles.closed,
    anomalies: result.state.anomalies,
  }
  const status: ProcessRunStatus =
    result.diagnostics.some((d) => d.code === 'LATE_BEYOND_FINALIZATION')
      ? 'PROVISIONAL'
      : input.watermark === null
        ? 'PROVISIONAL'
        : result.state.phases.active && Object.keys(result.state.phases.active).length > 0
          ? 'PROVISIONAL'
          : 'COMPLETE'
  const provenance = { ...provenanceBase, status, diagnostics: result.diagnostics.map((d) => d.code).slice(0, 20) }
  const resultDigest = derivedDigest(derived, provenance)

  if (input.persist === false) {
    return {
      runId,
      status,
      errorCode: null,
      derived,
      state: result.state,
      inputDigest,
      resultDigest,
      provenance,
      persisted: false,
    }
  }

  // 持久化：run + 派生 + 检查点（状态 CAS）
  try {
    await db.transaction(async (tx) => {
      await tx.run(
        `INSERT INTO process_run (run_id, mode, equipment_id, snapshot_id, from_ms, to_ms, evaluation_at_ms, watermark_ms,
           input_digest, status, error_code, result_digest, evidence_digest, provenance_json, started_at_ms, finished_at_ms, retry_count)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [
          runId,
          mode,
          snapshot.equipmentId,
          snapshot.snapshotId,
          from,
          to,
          evaluationAt,
          input.watermark,
          inputDigest,
          status,
          null,
          resultDigest,
          inputDigest,
          JSON.stringify(provenance),
          evaluationAt,
          evaluationAt,
          input.retryCount ?? 0,
        ],
      )
      for (const phase of derived.phases) {
        await upsertDerived(tx, runId, snapshot, 'phase', phase as unknown as Record<string, unknown>)
      }
      for (const action of derived.actions) {
        await upsertDerived(tx, runId, snapshot, 'action', action as unknown as Record<string, unknown>)
      }
      for (const cycle of derived.cycles) {
        await upsertDerived(tx, runId, snapshot, 'cycle', cycle as unknown as Record<string, unknown>)
      }
      for (const anomaly of derived.anomalies) {
        await upsertDerived(tx, runId, snapshot, 'anomaly', anomaly as unknown as Record<string, unknown>)
      }

      const stateDigest = sha256Hex(canonicalStringify(result.state))
      const cursor = evaluationAt
      if (input.checkpoint) {
        const updated = await tx.run(
          `UPDATE process_checkpoint SET state_json = ?, state_digest = ?, cursor_ms = ?, finalized_through_ms = ?, updated_at_ms = ?
             WHERE equipment_id = ? AND profile_version_id = ? AND policy_digest = ? AND state_digest = ?`,
          [
            JSON.stringify(result.state),
            stateDigest,
            cursor,
            result.state.finalizedThrough,
            evaluationAt,
            snapshot.equipmentId,
            snapshot.profileVersionId,
            snapshot.policyDigest,
            input.checkpoint.stateDigest,
          ],
        )
        if (updated.changes === 0) throw new Error(`${PROCESS_ERRORS.CHECKPOINT_CAS_CONFLICT}: 检查点已被并发更新`)
      } else {
        await tx.run(
          `INSERT INTO process_checkpoint (equipment_id, profile_version_id, policy_digest, state_json, state_digest, cursor_ms, finalized_through_ms, updated_at_ms)
             VALUES (?,?,?,?,?,?,?,?)`,
          [
            snapshot.equipmentId,
            snapshot.profileVersionId,
            snapshot.policyDigest,
            JSON.stringify(result.state),
            stateDigest,
            cursor,
            result.state.finalizedThrough,
            evaluationAt,
          ],
        )
      }
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return fail(
      message.includes(PROCESS_ERRORS.CHECKPOINT_CAS_CONFLICT)
        ? PROCESS_ERRORS.CHECKPOINT_CAS_CONFLICT
        : PROCESS_ERRORS.RUN_FAILED,
      message.slice(0, 300),
    )
  }

  return {
    runId,
    status,
    errorCode: null,
    derived,
    state: result.state,
    inputDigest,
    resultDigest,
    provenance,
    persisted: true,
  }
}

async function upsertDerived(
  tx: SqlDatabase,
  runId: string,
  snapshot: ProcessExecutionSnapshot,
  kind: 'phase' | 'action' | 'cycle' | 'anomaly',
  instance: Record<string, unknown>,
): Promise<void> {
  const isAnomaly = kind === 'anomaly'
  const instanceId = String(isAnomaly ? instance.anomalyId : instance.instanceId)
  const definitionId = String(
    isAnomaly ? instance.code : kind === 'phase' ? instance.phaseId : kind === 'action' ? instance.actionId : instance.cycleId,
  )
  const startAt = Number(isAnomaly ? instance.occurredAt : instance.startAt)
  const endAt = isAnomaly ? null : (instance.endAt as number | null)
  const payloadDigest = sha256Hex(canonicalStringify(instance))
  const existing = await tx.get<{ payload_json: string; revision: number }>(
    'SELECT payload_json, revision FROM process_derived WHERE instance_id = ?',
    [instanceId],
  )
  if (existing) {
    const previous = typeof existing.payload_json === 'string' ? JSON.parse(existing.payload_json) : existing.payload_json
    if (sha256Hex(canonicalStringify(previous)) === payloadDigest) return // 幂等：同一结果不追加
    await tx.run(
      `UPDATE process_derived SET run_id = ?, payload_json = ?, result_digest = ?, revision = revision + 1, recorded_at_ms = ?
         WHERE instance_id = ?`,
      [runId, JSON.stringify(instance), payloadDigest, Date.now(), instanceId],
    )
    return
  }
  await tx.run(
    `INSERT INTO process_derived (instance_id, run_id, equipment_id, profile_version_id, kind, definition_id,
       start_at_ms, end_at_ms, lifecycle_status, evaluation_status, count_candidate, payload_json, result_digest, revision, recorded_at_ms)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [
      instanceId,
      runId,
      snapshot.equipmentId,
      snapshot.profileVersionId,
      kind,
      definitionId,
      startAt,
      endAt,
      String(instance.lifecycleStatus ?? 'unknown'),
      String(instance.evaluationStatus ?? 'undetermined'),
      instance.countCandidate === undefined || instance.countCandidate === null ? null : Number(instance.countCandidate),
      JSON.stringify(instance),
      payloadDigest,
      1,
      Date.now(),
    ],
  )
}
