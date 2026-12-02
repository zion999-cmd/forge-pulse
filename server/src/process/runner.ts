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
import { derivedKeyOf as derivedKeyOfShared } from './derivedIntegrity'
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
  /** F04：工艺结果内容摘要（跨 mode 可比） */
  resultDigest: string | null
  /** F04：运行审计摘要（含 mode/runId/状态，不与结果摘要混用） */
  auditDigest: string | null
  provenance: Record<string, unknown>
  persisted: boolean
}

/**
 * 统一事实摘要：**按 eventId 去重**后再规范化（重复投递不改变摘要），
 * 覆盖数值、枚举、缺口、质量与 origin 等所有影响 P008 计算的字段。
 */
export function evidenceDigest(events: readonly ProcessEvidence[]): string {
  const unique = new Map<string, ProcessEvidence>()
  for (const event of events) unique.set(event.eventId, event)
  return sha256Hex(
    canonicalStringify(
      [...unique.values()]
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

/**
 * F04：**工艺结果内容摘要**——只包含会改变工艺语义的内容：
 * 设备/版本/计划摘要/策略摘要/引擎与排序版本/输入摘要/时间边界 + 派生实例（稳定排序）。
 * 不含 mode、runId、审计时间等运行期元数据，保证 Shadow 与 Replay 同输入同版本时摘要一致。
 */
function processResultDigest(
  derived: RunProcessOutput['derived'],
  semantics: Record<string, unknown>,
): string {
  const key = (item: unknown) => {
    const record = item as Record<string, unknown>
    return String(record.instanceId ?? record.anomalyId ?? '')
  }
  const sorted = (list: readonly unknown[]) =>
    [...list].map((p) => p as Record<string, unknown>).sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0))
  return sha256Hex(
    canonicalStringify({
      semantics,
      phases: sorted(derived.phases),
      actions: sorted(derived.actions),
      cycles: sorted(derived.cycles),
      anomalies: sorted(derived.anomalies),
    }),
  )
}

/** F04：**运行审计摘要**——包含 mode/runId/状态/诊断等运行期信息，不与结果摘要混用 */
function runAuditDigest(provenance: Record<string, unknown>, derived: RunProcessOutput['derived']): string {
  return sha256Hex(
    canonicalStringify({
      provenance,
      counts: {
        phases: derived.phases.length,
        actions: derived.actions.length,
        cycles: derived.cycles.length,
        anomalies: derived.anomalies.length,
      },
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
  const semanticBase: Record<string, unknown> = {
    equipmentId: snapshot.equipmentId,
    profileVersionId: snapshot.profileVersionId,
    planDigest: snapshot.planDigest,
    policyDigest: snapshot.policyDigest,
    policyVersion: snapshot.policyVersion,
    engineVersion: snapshot.engineVersion,
    orderingVersion: snapshot.orderingVersion,
    inputDigest,
    from,
    to,
    evaluationAt,
    watermark: input.watermark,
  }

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
    auditDigest: null,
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
    watermark: input.watermark,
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
    watermark: input.watermark,
    evaluationAt,
  })

  const derived = {
    phases: result.state.phases.closed,
    actions: result.state.actions.closed,
    cycles: result.state.cycles.closed,
    anomalies: result.state.anomalies,
  }
  /**
   * F02：没有可信 watermark 时永远不能标记 COMPLETE（时间窗口未终结）。
   * F04：结果摘要只依赖工艺语义；审计摘要才包含 mode/runId/状态。
   */
  const hasTrustedWatermark = input.watermark !== null
  const status: ProcessRunStatus =
    !hasTrustedWatermark
      ? 'PROVISIONAL'
      : result.diagnostics.some((d) => d.code === 'LATE_BEYOND_FINALIZATION')
        ? 'PROVISIONAL'
        : Object.keys(result.state.phases.active).length > 0 ||
            Object.keys(result.state.actions.active).length > 0 ||
            Object.keys(result.state.cycles.active).length > 0
          ? 'PROVISIONAL'
          : 'COMPLETE'
  const provenance = { ...provenanceBase, status, diagnostics: result.diagnostics.map((d) => d.code).slice(0, 20) }
  const resultDigest = processResultDigest(derived, semanticBase)
  const auditDigest = runAuditDigest(provenance, derived)

  if (input.persist === false) {
    return {
      runId,
      status,
      errorCode: null,
      derived,
      state: result.state,
      inputDigest,
      resultDigest,
      auditDigest,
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
        await appendDerivedRevision(tx, runId, snapshot, 'phase', phase as unknown as Record<string, unknown>)
      }
      for (const action of derived.actions) {
        await appendDerivedRevision(tx, runId, snapshot, 'action', action as unknown as Record<string, unknown>)
      }
      for (const cycle of derived.cycles) {
        await appendDerivedRevision(tx, runId, snapshot, 'cycle', cycle as unknown as Record<string, unknown>)
      }
      for (const anomaly of derived.anomalies) {
        await appendDerivedRevision(tx, runId, snapshot, 'anomaly', anomaly as unknown as Record<string, unknown>)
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
    auditDigest,
    provenance,
    persisted: true,
  }
}

/**
 * F03：稳定派生身份 = 设备 + Profile + Policy + Engine + 定义 + 起点。
 * B6-R01-F01：公式收敛到 `derivedIntegrity.derivedKeyOf()`（单一权威入口，行为不变），
 * 使"写入口径"与"下游校验口径"永远同源。
 */
function derivedKeyOf(snapshot: ProcessExecutionSnapshot, kind: string, definitionId: string, startAt: number): string {
  return derivedKeyOfShared({
    equipmentId: snapshot.equipmentId,
    profileVersionId: snapshot.profileVersionId,
    policyDigest: snapshot.policyDigest,
    engineVersion: snapshot.engineVersion,
    kind,
    definitionId,
    startAt,
  })
}

async function appendDerivedRevision(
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
  const contentDigest = sha256Hex(canonicalStringify(instance))
  const derivedKey = derivedKeyOf(snapshot, kind, definitionId, startAt)

  const latest = await tx.get<{ revision: number; content_digest: string }>(
    'SELECT revision, content_digest FROM process_derived_revision WHERE derived_key = ? ORDER BY revision DESC LIMIT 1',
    [derivedKey],
  )
  if (latest && latest.content_digest === contentDigest) return // 幂等：同一内容不追加新 revision
  const nextRevision = Number(latest?.revision ?? 0) + 1

  await tx.run(
    `INSERT INTO process_derived_revision (derived_key, revision, run_id, equipment_id, profile_version_id, policy_digest,
       engine_version, kind, definition_id, start_at_ms, end_at_ms, lifecycle_status, evaluation_status, count_candidate,
       payload_json, content_digest, recorded_at_ms)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [
      derivedKey,
      nextRevision,
      runId,
      snapshot.equipmentId,
      snapshot.profileVersionId,
      snapshot.policyDigest,
      snapshot.engineVersion,
      kind,
      definitionId,
      startAt,
      endAt,
      String(instance.lifecycleStatus ?? 'unknown'),
      String(instance.evaluationStatus ?? 'undetermined'),
      instance.countCandidate === undefined || instance.countCandidate === null ? null : Number(instance.countCandidate),
      JSON.stringify(instance),
      contentDigest,
      Date.now(),
    ],
  )
  void instanceId
}

/** 读取某设备某类实例的最新 revision（确定性） */
export async function latestDerived(
  db: SqlDatabase,
  equipmentId: string,
  kind: 'phase' | 'action' | 'cycle' | 'anomaly',
): Promise<Record<string, unknown>[]> {
  const rows = await db.all<{ payload_json: unknown }>(
    `SELECT r.payload_json FROM process_derived_revision r
      WHERE r.equipment_id = ? AND r.kind = ?
        AND r.revision = (SELECT MAX(x.revision) FROM process_derived_revision x WHERE x.derived_key = r.derived_key)
      ORDER BY r.start_at_ms, r.derived_key`,
    [equipmentId, kind],
  )
  return rows.map((row) => (typeof row.payload_json === 'string' ? JSON.parse(row.payload_json) : row.payload_json))
}
