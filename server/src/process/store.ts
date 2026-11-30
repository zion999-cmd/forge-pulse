/**
 * P009 · W1 发布快照仓储
 *
 * 规则：
 *  - 发布对象不可变：同 (equipmentId, profileVersionId, policyDigest) 不允许覆盖内容；
 *  - 内容摘要与编译计划摘要必须与传入内容一致（拒绝伪造）；
 *  - 同设备生效区间在**数据库事务内**串行化并重新检查，冲突即回滚（相邻半开区间合法）；
 *  - 未显式批准（approvedBy）的快照只能用于 SHADOW，不得成为 PRIMARY。
 */

import { createHash } from 'node:crypto'
import type { SqlDatabase } from '../db/database'
import { compileProcessProfile, type DigestProvider } from '../../../src/models/process/index'
import { canonicalStringify } from '../../../src/models/process/canonical'
import { validateExecutionPolicy } from '../../../src/models/process/execution/index'
import { PROCESS_ERRORS, type ProcessExecutionSnapshot } from './types'

export const sha256Hex = (input: string): string => createHash('sha256').update(input).digest('hex')

export const digestProvider: DigestProvider = {
  sha256Hex: (bytes: Uint8Array) => createHash('sha256').update(Buffer.from(bytes)).digest('hex'),
}

export interface PublishSnapshotInput {
  equipmentId: string
  profile: Parameters<typeof compileProcessProfile>[0]
  roleBindings: Parameters<typeof compileProcessProfile>[1]
  signalCapabilities: Parameters<typeof compileProcessProfile>[2]
  effectiveFrom: number
  effectiveTo: number | null
  policy: Parameters<typeof validateExecutionPolicy>[0]
  approvedBy: string | null
  publishedAt: number
  snapshotId?: string
}

export interface PublishResult {
  ok: boolean
  snapshot?: ProcessExecutionSnapshot
  errorCode?: (typeof PROCESS_ERRORS)[keyof typeof PROCESS_ERRORS]
  message?: string
}

interface SnapshotRow {
  snapshot_id: string
  equipment_id: string
  profile_version_id: string
  profile_json: string
  plan_json: string
  bindings_json: string
  capabilities_json: string
  plan_digest: string
  policy_json: string
  policy_digest: string
  policy_version: string
  engine_version: string
  ordering_version: string
  effective_from_ms: number
  effective_to_ms: number | null
  approved_by: string | null
  published_at_ms: number
  content_digest: string
}

const parseJson = <T>(value: unknown): T => (typeof value === 'string' ? (JSON.parse(value) as T) : (value as T))

function toSnapshot(row: SnapshotRow): ProcessExecutionSnapshot {
  return {
    snapshotId: row.snapshot_id,
    equipmentId: row.equipment_id,
    profileVersionId: row.profile_version_id,
    profileSnapshot: parseJson(row.profile_json),
    plan: parseJson(row.plan_json),
    planDigest: row.plan_digest,
    policy: parseJson(row.policy_json),
    policyDigest: row.policy_digest,
    policyVersion: row.policy_version,
    engineVersion: row.engine_version,
    orderingVersion: row.ordering_version,
    effectiveTimeline: [
      {
        assignmentId: row.snapshot_id,
        equipmentId: row.equipment_id,
        profileVersionId: row.profile_version_id,
        effectiveFrom: Number(row.effective_from_ms),
        effectiveTo: row.effective_to_ms === null ? null : Number(row.effective_to_ms),
      },
    ],
    publishedAt: Number(row.published_at_ms),
    approvedBy: row.approved_by,
    contentDigest: row.content_digest,
  }
}

export const SNAPSHOT_COLUMNS =
  'snapshot_id, equipment_id, profile_version_id, profile_json, plan_json, bindings_json, capabilities_json, plan_digest, policy_json, policy_digest, policy_version, engine_version, ordering_version, effective_from_ms, effective_to_ms, approved_by, published_at_ms, content_digest'

/**
 * F01：SQLite 为单写库，进程内按设备串行化发布事务（PG 使用事务级 advisory lock）。
 * 目的：让"检查区间 → 插入"在**数据库层面**串行，而不是仅依赖 SELECT 后 INSERT。
 */
const sqlitePublishChains = new Map<string, Promise<unknown>>()
async function withSqliteDeviceLock<T>(equipmentId: string, fn: () => Promise<T>): Promise<T> {
  const previous = sqlitePublishChains.get(equipmentId) ?? Promise.resolve()
  const run = previous.then(fn, fn)
  sqlitePublishChains.set(
    equipmentId,
    run.catch(() => undefined),
  )
  try {
    return await run
  } finally {
    if (sqlitePublishChains.get(equipmentId) === run) sqlitePublishChains.delete(equipmentId)
  }
}

export class SnapshotStore {
  constructor(private readonly db: SqlDatabase) {}

  /**
   * 发布不可变快照。
   * 事务内完成：生效区间冲突检查（同设备）→ 内容/计划/策略摘要校验 → 插入。
   */
  async publish(input: PublishSnapshotInput): Promise<PublishResult> {
    const snapshotId = input.snapshotId ?? `snap-${input.equipmentId}-${input.policy.policyVersion}-${input.publishedAt}`
    const effectiveFrom = input.effectiveFrom
    const effectiveTo = input.effectiveTo
    if (effectiveTo !== null && effectiveTo <= effectiveFrom) {
      return { ok: false, errorCode: PROCESS_ERRORS.SNAPSHOT_INVALID, message: `生效区间 [${effectiveFrom}, ${effectiveTo}) 非法` }
    }

    const compiled = compileProcessProfile(input.profile, input.roleBindings, input.signalCapabilities, [
      {
        assignmentId: snapshotId,
        equipmentId: input.equipmentId,
        profileVersionId: input.profile.profileVersionId,
        effectiveFrom,
        effectiveTo,
      },
    ], { digest: digestProvider, equipmentId: input.equipmentId })
    if (compiled.ok === false) {
      return {
        ok: false,
        errorCode: PROCESS_ERRORS.SNAPSHOT_INVALID,
        message: compiled.issues.map((i) => `${i.code}@${i.path}`).join('; ').slice(0, 300),
      }
    }
    const policyCheck = validateExecutionPolicy(input.policy, compiled.plan)
    if (policyCheck.ok === false) {
      return {
        ok: false,
        errorCode: PROCESS_ERRORS.SNAPSHOT_INVALID,
        message: policyCheck.issues.map((i) => `${i.code}@${i.path}`).join('; ').slice(0, 300),
      }
    }

    const planDigest = compiled.plan.canonicalDigest
    const policyDigest = sha256Hex(canonicalStringify(input.policy))
    const contentDigest = sha256Hex(
      canonicalStringify({
        equipmentId: input.equipmentId,
        profile: input.profile,
        planDigest,
        policyDigest,
        effectiveFrom,
        effectiveTo,
      }),
    )

    const existing = await this.get(snapshotId)
    if (existing) {
      // P009 §4.2：不允许原位覆盖；同 ID 且内容完全一致时视为幂等重发
      if (existing.contentDigest === contentDigest) return { ok: true, snapshot: existing }
      return { ok: false, errorCode: PROCESS_ERRORS.SNAPSHOT_IMMUTABLE, message: `快照 ${snapshotId} 已存在且内容不同，禁止覆盖` }
    }

    const publishTx = async (): Promise<void> => {
      await this.db.transaction(async (tx) => {
        if (tx.dialect === 'postgres') {
          // 事务级 advisory lock：同设备的发布在同一事务锁上串行（提交自动释放）
          await tx.get<{ locked: boolean }>('SELECT pg_advisory_xact_lock(hashtext(?))::text AS locked', [
            `process_snapshot:${input.equipmentId}`,
          ])
        }
        // 事务内重新检查同设备区间冲突（相邻半开区间合法）
        const rows = await tx.all<{ snapshot_id: string; effective_from_ms: number; effective_to_ms: number | null }>(
          `SELECT snapshot_id, effective_from_ms, effective_to_ms FROM process_snapshot
            WHERE equipment_id = ? AND effective_from_ms < ? AND (effective_to_ms IS NULL OR effective_to_ms > ?)`,
          [input.equipmentId, effectiveTo ?? Number.MAX_SAFE_INTEGER, effectiveFrom],
        )
        if (rows.length > 0) {
          throw new Error(`${PROCESS_ERRORS.SNAPSHOT_OVERLAP}: 与既有快照 ${rows.map((r) => r.snapshot_id).join(',')} 区间重叠`)
        }
        await tx.run(
          `INSERT INTO process_snapshot (${SNAPSHOT_COLUMNS}) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [
            snapshotId,
            input.equipmentId,
            input.profile.profileVersionId,
            JSON.stringify(input.profile),
            JSON.stringify(compiled.plan),
            JSON.stringify(input.roleBindings),
            JSON.stringify(input.signalCapabilities),
            planDigest,
            JSON.stringify(input.policy),
            policyDigest,
            input.policy.policyVersion,
            input.policy.engineVersion ?? 'process-engine-v1',
            input.policy.orderingVersion ?? 'event-time-observedAt-sequence-dedupeKey-v1',
            effectiveFrom,
            effectiveTo,
            input.approvedBy,
            input.publishedAt,
            contentDigest,
          ],
        )
      })
    }

    try {
      if (this.db.dialect === 'postgres') await publishTx()
      else await withSqliteDeviceLock(input.equipmentId, publishTx)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      const code = message.includes(PROCESS_ERRORS.SNAPSHOT_OVERLAP)
        ? PROCESS_ERRORS.SNAPSHOT_OVERLAP
        : PROCESS_ERRORS.SNAPSHOT_INVALID
      return { ok: false, errorCode: code, message: message.slice(0, 300) }
    }

    const snapshot = await this.get(snapshotId)
    return snapshot ? { ok: true, snapshot } : { ok: false, errorCode: PROCESS_ERRORS.SNAPSHOT_NOT_FOUND }
  }

  async get(snapshotId: string): Promise<ProcessExecutionSnapshot | null> {
    const row = await this.db.get<SnapshotRow>(
      `SELECT ${SNAPSHOT_COLUMNS} FROM process_snapshot WHERE snapshot_id = ?`,
      [snapshotId],
    )
    return row ? toSnapshot(row) : null
  }

  /** 取设备在时间点 at 生效的快照（半开区间） */
  async effectiveAt(equipmentId: string, at: number): Promise<ProcessExecutionSnapshot | null> {
    const row = await this.db.get<SnapshotRow>(
      `SELECT ${SNAPSHOT_COLUMNS} FROM process_snapshot
        WHERE equipment_id = ? AND effective_from_ms <= ? AND (effective_to_ms IS NULL OR effective_to_ms > ?)
        ORDER BY effective_from_ms DESC LIMIT 1`,
      [equipmentId, at, at],
    )
    return row ? toSnapshot(row) : null
  }

  /** 校验快照内容未被篡改（重算 profile/plan 摘要） */
  async verifyIntegrity(snapshotId: string): Promise<{ ok: boolean; errorCode?: string; message?: string }> {
    const snapshot = await this.get(snapshotId)
    if (!snapshot) return { ok: false, errorCode: PROCESS_ERRORS.SNAPSHOT_NOT_FOUND, message: snapshotId }
    // P009 §4.1：发布时的绑定与信号能力必须一并保存，重算摘要才能逐字节复核
    const raw = await this.db.get<{ bindings_json: unknown; capabilities_json: unknown }>(
      'SELECT bindings_json, capabilities_json FROM process_snapshot WHERE snapshot_id = ?',
      [snapshotId],
    )
    const roleBindings = parseJson<Parameters<typeof compileProcessProfile>[1]>(raw?.bindings_json ?? [])
    const signalCapabilities = parseJson<Parameters<typeof compileProcessProfile>[2]>(raw?.capabilities_json ?? [])
    const recomputed = compileProcessProfile(snapshot.profileSnapshot, roleBindings, signalCapabilities, snapshot.effectiveTimeline, {
      digest: digestProvider,
      equipmentId: snapshot.equipmentId,
    })
    if (recomputed.ok === false) {
      return { ok: false, errorCode: PROCESS_ERRORS.SNAPSHOT_PLAN_MISMATCH, message: recomputed.issues[0]?.message ?? 'compile failed' }
    }
    if (recomputed.plan.canonicalDigest !== snapshot.planDigest) {
      return { ok: false, errorCode: PROCESS_ERRORS.SNAPSHOT_PLAN_MISMATCH, message: 'plan digest 不一致（重编译）' }
    }
    // 快照内保存的 plan 必须与摘要列一致（防止仅篡改 JSON 内容）
    if (snapshot.plan.canonicalDigest !== snapshot.planDigest) {
      return { ok: false, errorCode: PROCESS_ERRORS.SNAPSHOT_PLAN_MISMATCH, message: '快照内 plan digest 与登记值不一致（疑似篡改）' }
    }
    const policyDigest = sha256Hex(canonicalStringify(snapshot.policy))
    if (policyDigest !== snapshot.policyDigest) {
      return { ok: false, errorCode: PROCESS_ERRORS.SNAPSHOT_DIGEST_MISMATCH, message: 'policy digest 不一致' }
    }
    return { ok: true }
  }
}
