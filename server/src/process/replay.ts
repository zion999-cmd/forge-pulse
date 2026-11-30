/**
 * P009 · W4 跨版本调度 + Process Replay v2（同一个 Runner / 同一个 P008 内核）
 *
 * AD-08「按起点版本完成」的实现方式：
 *  - 每个（设备, Profile 版本, 策略）拥有**独立**的检查点与运行态（身份含 profile+policy）；
 *  - 每个版本桶在**完整事件窗口**上评估，使其已启动实例能跨生效边界继续到闭环；
 *  - 输出按**实例起点**归属到唯一版本桶（startAt ∈ [from,to)）后合并；
 *  - 同一起点被两个版本桶同时产出 → `VERSION_OWNERSHIP_AMBIGUOUS`（不发布双份候选）。
 */

import type { SqlDatabase } from '../db/database'
import { Repository } from '../db/repository'
import { PROCESS_ENGINE_VERSION, type ProcessEvidence } from '../../../src/models/process/execution/index'
import { adaptEvents } from '../../../src/models/process/execution/evidence'
import { PROCESS_ERRORS, type ProcessExecutionSnapshot, type ProcessRunMode, type ProcessRunStatus } from './types'
import { sha256Hex } from './store'
import { evidenceDigest, loadCheckpoint, runProcess, type RunProcessOutput } from './runner'
import { canonicalStringify } from '../../../src/models/process/canonical'

export interface VersionBucket {
  snapshot: ProcessExecutionSnapshot
  from: number
  to: number | null
}

export interface MultiVersionRunInput {
  db: SqlDatabase
  equipmentId: string
  buckets: readonly VersionBucket[]
  events: readonly ProcessEvidence[]
  mode: ProcessRunMode
  from: number
  to: number
  evaluationAt: number
  watermark: number | null
  persist?: boolean
}

export interface MultiVersionRunOutput {
  status: ProcessRunStatus
  errorCode: string | null
  message?: string
  runs: readonly RunProcessOutput[]
  derived: {
    phases: unknown[]
    actions: unknown[]
    cycles: unknown[]
    anomalies: unknown[]
  }
  ownership: readonly { instanceId: string; profileVersionId: string }[]
  resultDigest: string
  inputDigest: string
  ambiguous: readonly string[]
}

function startAtOf(item: unknown): number {
  const record = item as Record<string, unknown>
  return Number(record.startAt ?? record.occurredAt ?? 0)
}

const instanceIdOf = (item: unknown): string => {
  const record = item as Record<string, unknown>
  return String(record.instanceId ?? record.anomalyId ?? '')
}

/** 只保留起点落在该版本桶半开区间内的实例 */
function ownsInstance(bucket: VersionBucket, item: unknown): boolean {
  const startAt = startAtOf(item)
  const from = bucket.from
  const to = bucket.to ?? Number.POSITIVE_INFINITY
  return startAt >= from && startAt < to
}

export async function runProcessAcrossVersions(input: MultiVersionRunInput): Promise<MultiVersionRunOutput> {
  const buckets = [...input.buckets].sort((a, b) => a.from - b.from)
  if (buckets.length === 0) {
    return {
      status: 'FAILED',
      errorCode: PROCESS_ERRORS.MISSING_SNAPSHOT,
      message: '没有任何生效版本桶',
      runs: [],
      derived: { phases: [], actions: [], cycles: [], anomalies: [] },
      ownership: [],
      resultDigest: sha256Hex(''),
      inputDigest: evidenceDigest(input.events),
      ambiguous: [],
    }
  }

  const runs: RunProcessOutput[] = []
  const owned: { instanceId: string; profileVersionId: string }[] = []
  const ambiguous: string[] = []
  const ownerByStart = new Map<string, string>()

  const merged: MultiVersionRunOutput['derived'] = { phases: [], actions: [], cycles: [], anomalies: [] }

  for (const bucket of buckets) {
    // 版本/引擎门禁：不支持的引擎版本直接拒绝，不静默使用当前算法
    if (bucket.snapshot.engineVersion !== PROCESS_ENGINE_VERSION) {
      return {
        status: 'FAILED',
        errorCode: PROCESS_ERRORS.UNSUPPORTED_VERSION,
        message: `快照引擎版本 ${bucket.snapshot.engineVersion} 不受支持`,
        runs,
        derived: { phases: [], actions: [], cycles: [], anomalies: [] },
        ownership: [],
        resultDigest: sha256Hex(''),
        inputDigest: evidenceDigest(input.events),
        ambiguous: [],
      }
    }

    // 版本桶覆盖完整窗口（使旧版本实例能跨边界继续），但只输出起点归属于自己的实例
    const checkpoint = await loadCheckpoint(
      input.db,
      input.equipmentId,
      bucket.snapshot.profileVersionId,
      bucket.snapshot.policyDigest,
    )
    const run = await runProcess({
      db: input.db,
      snapshot: bucket.snapshot,
      mode: input.mode,
      from: input.from,
      to: input.to,
      evaluationAt: input.evaluationAt,
      watermark: input.watermark,
      events: input.events,
      checkpoint,
      persist: input.persist ?? true,
      runId: `run-${input.mode.toLowerCase()}-${bucket.snapshot.profileVersionId}-${input.evaluationAt}`,
    })
    runs.push(run)

    for (const kind of ['phases', 'actions', 'cycles', 'anomalies'] as const) {
      for (const item of run.derived[kind]) {
        if (!ownsInstance(bucket, item)) continue
        const instanceId = instanceIdOf(item)
        const owner = ownerByStart.get(instanceId)
        if (owner !== undefined && owner !== bucket.snapshot.profileVersionId) {
          if (!ambiguous.includes(instanceId)) ambiguous.push(instanceId)
          continue
        }
        ownerByStart.set(instanceId, bucket.snapshot.profileVersionId)
        ;(merged[kind] as unknown[]).push(item)
        owned.push({ instanceId, profileVersionId: bucket.snapshot.profileVersionId })
      }
    }
  }

  if (ambiguous.length > 0) {
    return {
      status: 'FAILED',
      errorCode: PROCESS_ERRORS.VERSION_OWNERSHIP_AMBIGUOUS,
      message: `同一起点被多个版本产出：${ambiguous.slice(0, 5).join(',')}`,
      runs,
      derived: { phases: [], actions: [], cycles: [], anomalies: [] },
      ownership: [],
      resultDigest: sha256Hex(''),
      inputDigest: evidenceDigest(input.events),
      ambiguous,
    }
  }

  const inputDigest = evidenceDigest(input.events)
  const status: ProcessRunStatus = runs.some((r) => r.status === 'FAILED')
    ? 'FAILED'
    : input.watermark === null || runs.some((r) => r.status === 'PROVISIONAL')
      ? 'PROVISIONAL'
      : 'COMPLETE'
  const resultDigest = sha256Hex(
    canonicalStringify({
      equipmentId: input.equipmentId,
      inputDigest,
      from: input.from,
      to: input.to,
      evaluationAt: input.evaluationAt,
      watermark: input.watermark,
      buckets: buckets.map((b) => ({
        profileVersionId: b.snapshot.profileVersionId,
        planDigest: b.snapshot.planDigest,
        policyDigest: b.snapshot.policyDigest,
        from: b.from,
        to: b.to,
      })),
      phases: (merged.phases as Record<string, unknown>[]).sort((a, b) => (instanceIdOf(a) < instanceIdOf(b) ? -1 : 1)),
      actions: (merged.actions as Record<string, unknown>[]).sort((a, b) => (instanceIdOf(a) < instanceIdOf(b) ? -1 : 1)),
      cycles: (merged.cycles as Record<string, unknown>[]).sort((a, b) => (instanceIdOf(a) < instanceIdOf(b) ? -1 : 1)),
      anomalies: (merged.anomalies as Record<string, unknown>[]).sort((a, b) => (instanceIdOf(a) < instanceIdOf(b) ? -1 : 1)),
      ownership: [...owned].sort((a, b) => (a.instanceId < b.instanceId ? -1 : 1)),
    }),
  )

  return {
    status,
    errorCode: runs.find((r) => r.errorCode)?.errorCode ?? null,
    runs,
    derived: merged,
    ownership: owned,
    resultDigest,
    inputDigest,
    ambiguous: [],
  }
}

/* ------------------------------------------------------------------ */
/* Process Replay v2                                                  */
/* ------------------------------------------------------------------ */

/** F05：完整不可变计算请求签名（任一关键输入变化都必须拒绝） */
export function replayRequestSignature(input: {
  equipmentId: string
  snapshot: ProcessExecutionSnapshot
  from: number
  to: number
  evaluationAt: number
  watermark: number | null
  inputDigest: string
}): string {
  return sha256Hex(
    canonicalStringify({
      equipmentId: input.equipmentId,
      snapshotId: input.snapshot.snapshotId,
      profileVersionId: input.snapshot.profileVersionId,
      planDigest: input.snapshot.planDigest,
      policyDigest: input.snapshot.policyDigest,
      policyVersion: input.snapshot.policyVersion,
      engineVersion: input.snapshot.engineVersion,
      orderingVersion: input.snapshot.orderingVersion,
      from: input.from,
      to: input.to,
      evaluationAt: input.evaluationAt,
      watermark: input.watermark,
      inputDigest: input.inputDigest,
    }),
  )
}

export interface ProcessReplayInput {
  db: SqlDatabase
  replayId: string
  snapshot: ProcessExecutionSnapshot
  equipmentId: string
  from: number
  to: number
  evaluationAt: number
  watermark: number | null
  /** 已有 manifest（用于输入漂移检测）；无则视为首次 */
  previous?: { inputDigest: string; engineVersion: string } | null
}

export interface ProcessReplayOutput {
  replayId: string
  status: ProcessRunStatus
  errorCode: string | null
  eventCount: number
  inputDigest: string
  resultDigest: string | null
  manifestWritten: boolean
}

/**
 * Process Replay：只读事务读取事实 → 同一个 Runner（P008 内核）→ 独立事务写 manifest v2。
 * 不读写旧 `replay_manifest`，不改旧 Replay 语义。
 */
export async function runProcessReplay(input: ProcessReplayInput): Promise<ProcessReplayOutput> {
  const { db, snapshot } = input
  if (snapshot.engineVersion !== PROCESS_ENGINE_VERSION) {
    return {
      replayId: input.replayId,
      status: 'FAILED',
      errorCode: PROCESS_ERRORS.UNSUPPORTED_VERSION,
      eventCount: 0,
      inputDigest: sha256Hex(''),
      resultDigest: null,
      manifestWritten: false,
    }
  }

  // 只读读取事实（数据库级只读事务）
  const events = await db.readOnly(async (ro) => {
    const repo = new Repository(ro)
    const rows = await repo.loadEvents({ equipmentId: input.equipmentId, from: input.from, to: input.to })
    return adaptEvents(rows)
  })
  const inputDigest = evidenceDigest(events)

  // 既有 manifest：同输入幂等重放；不同输入 → INPUT_DRIFT（不覆盖历史）
  const requestDigest = replayRequestSignature({
    equipmentId: input.equipmentId,
    snapshot,
    from: input.from,
    to: input.to,
    evaluationAt: input.evaluationAt,
    watermark: input.watermark,
    inputDigest,
  })

  const existingManifest = await db.get<{
    input_digest: string
    status: string
    result_digest: string | null
    request_digest: string | null
  }>('SELECT input_digest, status, result_digest, request_digest FROM process_replay_manifest_v2 WHERE replay_id = ?', [
    input.replayId,
  ])
  if (existingManifest) {
    /**
     * F05：复用必须校验**完整不可变请求**。
     * 旧记录（request_digest 为空）以 input_digest 为最低可用判据，但仍要求区间/版本一致。
     */
    let storedSignature = existingManifest.request_digest
    if (storedSignature === null) {
      /**
       * F08：历史记录没有 request_digest，**不得仅凭 inputDigest 复用**。
       * 只有在能从持久化内容完整重建签名时，才允许比较；否则拒绝（不覆盖原记录）。
       */
      storedSignature = await reconstructLegacySignature(db, input.replayId, inputDigest)
      if (storedSignature === null) {
        return {
          replayId: input.replayId,
          status: 'FAILED',
          errorCode: PROCESS_ERRORS.REPLAY_REQUEST_UNVERIFIABLE,
          eventCount: events.length,
          inputDigest,
          resultDigest: null,
          manifestWritten: false,
        }
      }
    }
    const compatible = storedSignature === requestDigest
    if (!compatible) {
      // 事实内容不同 → INPUT_DRIFT；同一事实但区间/版本/水位不同 → REPLAY_REQUEST_MISMATCH
      const code =
        existingManifest.input_digest !== inputDigest
          ? PROCESS_ERRORS.INPUT_DRIFT
          : PROCESS_ERRORS.REPLAY_REQUEST_MISMATCH
      return {
        replayId: input.replayId,
        status: 'FAILED',
        errorCode: code,
        eventCount: events.length,
        inputDigest,
        resultDigest: null,
        manifestWritten: false,
      }
    }
    return {
      replayId: input.replayId,
      status: existingManifest.status as ProcessRunStatus,
      errorCode: null,
      eventCount: events.length,
      inputDigest,
      resultDigest: existingManifest.result_digest,
      manifestWritten: false,
    }
  }

  if (input.previous && input.previous.inputDigest !== inputDigest) {
    await writeManifest(db, {
      replayId: input.replayId,
      requestDigest,
      snapshot,
      equipmentId: input.equipmentId,
      from: input.from,
      to: input.to,
      evaluationAt: input.evaluationAt,
      watermark: input.watermark,
      eventCount: events.length,
      inputDigest,
      status: 'FAILED',
      errorCode: PROCESS_ERRORS.INPUT_DRIFT,
      resultDigest: null,
    })
    return {
      replayId: input.replayId,
      status: 'FAILED',
      errorCode: PROCESS_ERRORS.INPUT_DRIFT,
      eventCount: events.length,
      inputDigest,
      resultDigest: null,
      manifestWritten: true,
    }
  }

  const run = await runProcess({
    db,
    snapshot,
    mode: 'REPLAY',
    from: input.from,
    to: input.to,
    evaluationAt: input.evaluationAt,
    watermark: input.watermark,
    events: events as ProcessEvidence[],
    persist: false,
    runId: `replay-${input.replayId}`,
  })

  await writeManifest(db, {
    replayId: input.replayId,
    requestDigest,
    snapshot,
    equipmentId: input.equipmentId,
    from: input.from,
    to: input.to,
    evaluationAt: input.evaluationAt,
    watermark: input.watermark,
    eventCount: events.length,
    inputDigest,
    status: run.status,
    errorCode: run.errorCode,
    resultDigest: run.resultDigest,
  })

  return {
    replayId: input.replayId,
    status: run.status,
    errorCode: run.errorCode,
    eventCount: events.length,
    inputDigest,
    resultDigest: run.resultDigest,
    manifestWritten: true,
  }
}

interface ManifestInput {
  replayId: string
  requestDigest?: string
  snapshot: ProcessExecutionSnapshot
  equipmentId: string
  from: number
  to: number
  evaluationAt: number
  watermark: number | null
  eventCount: number
  inputDigest: string
  status: ProcessRunStatus
  errorCode: string | null
  resultDigest: string | null
}

/**
 * F08：从既有 manifest 记录重建请求签名。
 * 需要：设备、快照（plan/policy 摘要与版本）、区间、evaluationAt、watermark、inputDigest。
 * 任一缺失 → 返回 null（调用方拒绝复用）。
 */
async function reconstructLegacySignature(
  db: SqlDatabase,
  replayId: string,
  inputDigest: string,
): Promise<string | null> {
  const row = await db.get<{
    equipment_id: string
    snapshot_id: string
    from_ms: number
    to_ms: number
    watermark_ms: number | null
    evaluation_at_ms: number
    input_digest: string
    output_json: unknown
    engine_family: string
  }>(
    `SELECT equipment_id, snapshot_id, from_ms, to_ms, watermark_ms, evaluation_at_ms, input_digest, output_json, engine_family
       FROM process_replay_manifest_v2 WHERE replay_id = ?`,
    [replayId],
  )
  if (!row) return null
  const payload = typeof row.output_json === 'string' ? JSON.parse(row.output_json) : (row.output_json as Record<string, unknown> | null)
  const planDigest = typeof payload?.planDigest === 'string' ? payload.planDigest : null
  const policyDigest = typeof payload?.policyDigest === 'string' ? payload.policyDigest : null
  if (!planDigest || !policyDigest) return null
  if (row.input_digest !== inputDigest) return null

  const snapshot = await db.get<{
    profile_version_id: string
    policy_version: string
    engine_version: string
    ordering_version: string
  }>(
    `SELECT profile_version_id, policy_version, engine_version, ordering_version FROM process_snapshot WHERE snapshot_id = ?`,
    [row.snapshot_id],
  )
  if (!snapshot) return null

  return replayRequestSignature({
    equipmentId: row.equipment_id,
    snapshot: {
      snapshotId: row.snapshot_id,
      equipmentId: row.equipment_id,
      profileVersionId: snapshot.profile_version_id,
      planDigest,
      policyDigest,
      policyVersion: snapshot.policy_version,
      engineVersion: snapshot.engine_version,
      orderingVersion: snapshot.ordering_version,
    } as ProcessExecutionSnapshot,
    from: Number(row.from_ms),
    to: Number(row.to_ms),
    evaluationAt: Number(row.evaluation_at_ms),
    watermark: row.watermark_ms === null ? null : Number(row.watermark_ms),
    inputDigest,
  })
}

async function writeManifest(db: SqlDatabase, input: ManifestInput): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.run(
      `INSERT INTO process_replay_manifest_v2 (replay_id, engine_family, equipment_id, snapshot_id, from_ms, to_ms,
         event_count, input_digest, watermark_ms, evaluation_at_ms, status, error_code, result_digest, output_json, created_at_ms, request_digest)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        input.replayId,
        'process-engine-v1',
        input.equipmentId,
        input.snapshot.snapshotId,
        input.from,
        input.to,
        input.eventCount,
        input.inputDigest,
        input.watermark,
        input.evaluationAt,
        input.status,
        input.errorCode,
        input.resultDigest,
        JSON.stringify({ resultDigest: input.resultDigest, planDigest: input.snapshot.planDigest, policyDigest: input.snapshot.policyDigest }),
        input.evaluationAt,
        input.requestDigest ?? null,
      ],
    )
  })
}
