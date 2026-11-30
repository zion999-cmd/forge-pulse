/**
 * P009 · W5 业务读源（单一权威，不混用新旧结果）
 *
 * 规则（Proposal §9.1）：
 *  - 由 `AuthorityService` 按（设备, 时间）解析唯一读源；
 *  - `LEGACY` → 旧 `cycle_record`（原始生产真源）；
 *  - `PROCESS` → 新派生 revision（仅该设备且已获批准切换）；
 *  - **一个响应只含一个来源**：绝不把新旧周期混在同一数组里。
 */

import type { SqlDatabase } from '../db/database'
import { Repository } from '../db/repository'
import { AuthorityService, authorityView, type AuthorityView } from './authority'

export interface BusinessCycleView {
  instanceId: string
  equipmentId: string
  startAt: number
  endAt: number | null
  /** 旧周期为 totalMs；新实例为 completedDurationMs（未闭合为 null） */
  durationMs: number | null
  /** 旧：ok/anomaly/incomplete；新：lifecycleStatus */
  status: string
  /** 新实例才有：评价状态 */
  evaluationStatus: string | null
  source: 'LEGACY' | 'PROCESS'
}

export interface BusinessCyclesResponse {
  equipmentId: string
  at: number
  source: 'LEGACY' | 'PROCESS'
  authority: AuthorityView
  cycles: BusinessCycleView[]
}

export async function readBusinessCycles(
  db: SqlDatabase,
  input: { equipmentId: string; at: number; from: number; to: number; limit?: number },
): Promise<BusinessCyclesResponse> {
  const view = await authorityView(db, input.equipmentId, input.at)
  const limit = input.limit ?? 100

  if (view.source === 'PROCESS') {
    const rows = await db.all<{
      derived_key: string
      equipment_id: string
      start_at_ms: number
      end_at_ms: number | null
      lifecycle_status: string
      evaluation_status: string
      payload_json: unknown
    }>(
      `SELECT r.derived_key, r.equipment_id, r.start_at_ms, r.end_at_ms, r.lifecycle_status, r.evaluation_status, r.payload_json
         FROM process_derived_revision r
        WHERE r.equipment_id = ? AND r.kind = 'cycle' AND r.start_at_ms >= ? AND r.start_at_ms <= ?
          AND r.revision = (SELECT MAX(x.revision) FROM process_derived_revision x WHERE x.derived_key = r.derived_key)
        ORDER BY r.start_at_ms LIMIT ?`,
      [input.equipmentId, input.from, input.to, limit],
    )
    return {
      equipmentId: input.equipmentId,
      at: input.at,
      source: 'PROCESS',
      authority: view,
      cycles: rows.map((row) => {
        const payload =
          typeof row.payload_json === 'string'
            ? (JSON.parse(row.payload_json) as Record<string, unknown>)
            : (row.payload_json as Record<string, unknown>)
        const completed = payload.completedDurationMs
        const instanceId = typeof payload.instanceId === 'string' ? payload.instanceId : row.derived_key
        return {
          instanceId,
          equipmentId: row.equipment_id,
          startAt: Number(row.start_at_ms),
          endAt: row.end_at_ms === null ? null : Number(row.end_at_ms),
          durationMs: completed === null || completed === undefined ? null : Number(completed),
          status: row.lifecycle_status,
          evaluationStatus: row.evaluation_status,
          source: 'PROCESS' as const,
        }
      }),
    }
  }

  const repo = new Repository(db)
  const legacy = await repo.loadCycles({ equipmentId: input.equipmentId, from: input.from, to: input.to, limit })
  return {
    equipmentId: input.equipmentId,
    at: input.at,
    source: 'LEGACY',
    authority: view,
    cycles: legacy.map((cycle) => ({
      instanceId: cycle.cycleKey ?? cycle.id,
      equipmentId: cycle.equipmentId,
      startAt: cycle.startAt,
      endAt: cycle.endAt,
      durationMs: cycle.totalMs,
      status: cycle.status,
      evaluationStatus: null,
      source: 'LEGACY' as const,
    })),
  }
}

/** 供 HTTP 层使用：确认解析器与业务读源一致（防止绕过权威直接读新派生） */
export async function assertSingleSource(db: SqlDatabase, equipmentId: string, at: number): Promise<'LEGACY' | 'PROCESS'> {
  const resolved = await new AuthorityService(db).businessSource(equipmentId, at)
  return resolved
}
