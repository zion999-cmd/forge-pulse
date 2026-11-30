/**
 * P009 · W5 计算权威路由、受控切换与回滚
 *
 * 规则（P009 §9）：
 *  - 默认 `LEGACY_PRIMARY`；未获批准不得切到 `PROCESS_PRIMARY`；
 *  - 切换/回滚按设备事务化写入 `process_authority`（只追加，不覆盖历史）；
 *  - 单一解析器按（设备, 时间）决定权威，避免双真源；
 *  - 新引擎只在被批准的设备上作为读源，旧路径始终保留。
 */

import type { SqlDatabase } from '../db/database'
import { PROCESS_ERRORS, type AuthorityAssignment, type CalculationAuthority } from './types'
import { SnapshotStore } from './store'

export interface SwitchInput {
  equipmentId: string
  authority: CalculationAuthority
  effectiveFrom: number
  approvedBy: string | null
  reason: string
  createdAt: number
  /** 目标设备当前是否有已批准快照（PROCESS_PRIMARY 的前置条件） */
  requiredSnapshotId?: string
}

export interface SwitchResult {
  ok: boolean
  errorCode?: string
  assignment?: AuthorityAssignment
  message?: string
}

export class AuthorityService {
  constructor(
    private readonly db: SqlDatabase,
    private readonly store = new SnapshotStore(db),
  ) {}

  /** 解析某设备在时间点 at 的计算权威（缺省 LEGACY_PRIMARY） */
  async resolve(equipmentId: string, at: number): Promise<{ authority: CalculationAuthority; assignment: AuthorityAssignment | null }> {
    const row = await this.db.get<{
      authority_id: string
      equipment_id: string
      authority: CalculationAuthority
      effective_from_ms: number
      approved_by: string | null
      reason: string
      created_at_ms: number
    }>(
      `SELECT authority_id, equipment_id, authority, effective_from_ms, approved_by, reason, created_at_ms
         FROM process_authority WHERE equipment_id = ? AND effective_from_ms <= ?
         ORDER BY effective_from_ms DESC, created_at_ms DESC LIMIT 1`,
      [equipmentId, at],
    )
    if (!row) return { authority: 'LEGACY_PRIMARY', assignment: null }
    return {
      authority: row.authority,
      assignment: {
        authorityId: row.authority_id,
        equipmentId: row.equipment_id,
        authority: row.authority,
        effectiveFrom: Number(row.effective_from_ms),
        approvedBy: row.approved_by,
        reason: row.reason,
        createdAt: Number(row.created_at_ms),
      },
    }
  }

  /**
   * 受控切换。要求：
   *  - `approvedBy` 非空（无审批系统时只能是测试/架构 actor，不能冒充正式审批）；
   *  - 切到 `PROCESS_PRIMARY` 时必须存在**已批准**快照（approvedBy 非空）；
   *  - 同设备事务内串行（advisory lock / 设备锁），只追加记录。
   */
  async switch(input: SwitchInput): Promise<SwitchResult> {
    if (!input.approvedBy || input.approvedBy.trim().length === 0) {
      return { ok: false, errorCode: PROCESS_ERRORS.AUTHORITY_UNAPPROVED, message: '切换必须提供批准人' }
    }
    if (!input.reason || input.reason.trim().length === 0) {
      return { ok: false, errorCode: PROCESS_ERRORS.AUTHORITY_UNAPPROVED, message: '切换必须提供理由' }
    }

    if (input.authority === 'PROCESS_PRIMARY') {
      const snapshot = input.requiredSnapshotId
        ? await this.store.get(input.requiredSnapshotId)
        : await this.store.effectiveAt(input.equipmentId, input.effectiveFrom)
      if (!snapshot) {
        return { ok: false, errorCode: PROCESS_ERRORS.MISSING_SNAPSHOT, message: '没有可用的工艺快照' }
      }
      if (!snapshot.approvedBy) {
        return { ok: false, errorCode: PROCESS_ERRORS.SNAPSHOT_UNAPPROVED, message: `快照 ${snapshot.snapshotId} 未获批准` }
      }
    }

    const authorityId = `auth-${input.equipmentId}-${input.authority}-${input.effectiveFrom}`
    try {
      await this.db.transaction(async (tx) => {
        if (tx.dialect === 'postgres') {
          await tx.get('SELECT pg_advisory_xact_lock(hashtext(?))::text AS locked', [
            `process_authority:${input.equipmentId}`,
          ])
        }
        const current = await tx.get<{ authority: string }>(
          `SELECT authority FROM process_authority WHERE equipment_id = ? AND effective_from_ms <= ?
             ORDER BY effective_from_ms DESC, created_at_ms DESC LIMIT 1`,
          [input.equipmentId, input.effectiveFrom],
        )
        if ((current?.authority ?? 'LEGACY_PRIMARY') === input.authority) {
          throw new Error(`${PROCESS_ERRORS.AUTHORITY_NOT_EFFECTIVE}: 已经是 ${input.authority}`)
        }
        await tx.run(
          `INSERT INTO process_authority (authority_id, equipment_id, authority, effective_from_ms, approved_by, reason, created_at_ms)
             VALUES (?,?,?,?,?,?,?)`,
          [authorityId, input.equipmentId, input.authority, input.effectiveFrom, input.approvedBy, input.reason, input.createdAt],
        )
      })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      return {
        ok: false,
        errorCode: message.includes('AUTHORITY_NOT_EFFECTIVE') ? PROCESS_ERRORS.AUTHORITY_NOT_EFFECTIVE : PROCESS_ERRORS.RUN_FAILED,
        message: message.slice(0, 200),
      }
    }

    return {
      ok: true,
      assignment: {
        authorityId,
        equipmentId: input.equipmentId,
        authority: input.authority,
        effectiveFrom: input.effectiveFrom,
        approvedBy: input.approvedBy,
        reason: input.reason,
        createdAt: input.createdAt,
      },
    }
  }

  /** 回滚 = 追加一条 LEGACY_PRIMARY（保留既有候选与变更证据） */
  async rollback(input: { equipmentId: string; effectiveFrom: number; approvedBy: string | null; reason: string; createdAt: number }): Promise<SwitchResult> {
    return this.switch({ ...input, authority: 'LEGACY_PRIMARY' })
  }

  /** 读源解析：API 侧必须经由此处取权威，避免新旧值混用 */
  async businessSource(equipmentId: string, at: number): Promise<'LEGACY' | 'PROCESS'> {
    const { authority } = await this.resolve(equipmentId, at)
    return authority === 'PROCESS_PRIMARY' ? 'PROCESS' : 'LEGACY'
  }
}

/** 只读权威视图（供 API 暴露"当前读源"，不参与旧派生计算） */
export interface AuthorityView {
  equipmentId: string
  at: number
  authority: CalculationAuthority
  source: 'LEGACY' | 'PROCESS'
  approvedBy: string | null
}

export async function authorityView(db: SqlDatabase, equipmentId: string, at: number): Promise<AuthorityView> {
  const service = new AuthorityService(db)
  const { authority, assignment } = await service.resolve(equipmentId, at)
  return {
    equipmentId,
    at,
    authority,
    source: authority === 'PROCESS_PRIMARY' ? 'PROCESS' : 'LEGACY',
    approvedBy: assignment?.approvedBy ?? null,
  }
}
