/**
 * P009 · W5 新旧结果对照与可比性分级
 *
 * 关键点：旧 `CycleRecord.status`（ok/anomaly/incomplete）与新
 * `lifecycleStatus` + `evaluationStatus` **不是同一语义**，不能直接相等比较。
 * 只有口径可映射的字段才计入 matched/mismatched；其余计入 notComparable 并给出原因。
 */

import { createHash } from 'node:crypto'
import type { SqlDatabase } from '../db/database'
import { canonicalStringify } from '../../../src/models/process/canonical'
import type { Comparability, ComparisonReport } from './types'

export interface LegacyCycleLike {
  cycleKey?: string
  startAt: number
  endAt: number | null
  totalMs: number
  status: string
  quality: string
}

export interface ProcessCycleLike {
  instanceId: string
  startAt: number
  endAt: number | null
  lifecycleStatus: string
  evaluationStatus: string
  completedDurationMs: number | null
}

export interface ComparisonInput {
  comparisonId: string
  equipmentId: string
  runId: string
  legacy: readonly LegacyCycleLike[]
  process: readonly ProcessCycleLike[]
}

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex')

/**
 * 逐字段对照：
 *  - 起点/终点：两者都闭合时可比较（`startAt` 相等 + 终点差 ≤ 允许容差 0）；
 *  - 周期时长：旧 `totalMs` vs 新 `completedDurationMs`（新未闭合 → 不可比）；
 *  - 状态：旧 `status` 与新 `lifecycleStatus/evaluationStatus` **不可比**（不同语义）。
 */
export function compareLegacyWithProcess(input: ComparisonInput): ComparisonReport {
  const reasons: string[] = []
  const matchedMatches: string[] = []
  const mismatches: { key: string; field: string; legacy: unknown; process: unknown }[] = []
  let notComparable = 0

  if (input.legacy.length === 0 || input.process.length === 0) {
    reasons.push(
      input.legacy.length === 0 ? 'legacy 侧无已闭合周期' : 'process 侧无实例',
      '一侧为空时无法判断语义等价',
    )
    return {
      comparisonId: input.comparisonId,
      equipmentId: input.equipmentId,
      runId: input.runId,
      comparability: 'NOT_COMPARABLE',
      matched: 0,
      mismatched: 0,
      notComparable: Math.max(input.legacy.length, input.process.length),
      reasons,
      payload: { legacy: input.legacy.length, process: input.process.length },
    }
  }

  const used = new Set<string>()
  let matched = 0
  for (const legacyCycle of input.legacy) {
    const candidate = input.process.find((p) => !used.has(p.instanceId) && p.startAt === legacyCycle.startAt)
    if (!candidate) {
      mismatches.push({ key: legacyCycle.cycleKey ?? `legacy@${legacyCycle.startAt}`, field: 'startAt', legacy: legacyCycle.startAt, process: null })
      continue
    }
    used.add(candidate.instanceId)

    // 起点可比较（已按 startAt 匹配）
    matchedMatches.push(`${candidate.instanceId}.startAt`)

    // 终点：仅当新实例闭合时可比
    if (legacyCycle.endAt === null || candidate.endAt === null) {
      notComparable += 1
      reasons.push(`${candidate.instanceId}: 至少一侧终点未闭合（endAt=null），终点/时长不可比`)
    } else if (legacyCycle.endAt !== candidate.endAt) {
      mismatches.push({ key: candidate.instanceId, field: 'endAt', legacy: legacyCycle.endAt, process: candidate.endAt })
    } else {
      matchedMatches.push(`${candidate.instanceId}.endAt`)
    }

    // 时长：新侧必须 complete 才可信
    if (candidate.lifecycleStatus === 'complete' && candidate.completedDurationMs !== null && legacyCycle.endAt !== null) {
      if (legacyCycle.totalMs !== candidate.completedDurationMs) {
        mismatches.push({
          key: candidate.instanceId,
          field: 'completedDurationMs',
          legacy: legacyCycle.totalMs,
          process: candidate.completedDurationMs,
        })
      } else {
        matchedMatches.push(`${candidate.instanceId}.completedDurationMs`)
      }
    } else {
      notComparable += 1
      reasons.push(`${candidate.instanceId}: 新侧 ${candidate.lifecycleStatus} 无可靠完成时长，时长不可比`)
    }

    // 状态语义不可比（始终计入不可比，避免"0 mismatch"掩盖语义差异）
    notComparable += 1
    reasons.push(
      `${candidate.instanceId}: 旧 status=${legacyCycle.status} 与 lifecycle=${candidate.lifecycleStatus}/evaluation=${candidate.evaluationStatus} 属不同语义`,
    )
    matched += 1
  }

  const comparability: Comparability =
    mismatches.length === 0 && notComparable === 0 ? 'COMPARABLE' : matched > 0 && mismatches.length === 0 ? 'PARTIAL' : 'NOT_COMPARABLE'

  return {
    comparisonId: input.comparisonId,
    equipmentId: input.equipmentId,
    runId: input.runId,
    comparability,
    matched,
    mismatched: mismatches.length,
    notComparable,
    reasons,
    payload: {
      matchedFields: matchedMatches.length,
      mismatches,
      legacyCount: input.legacy.length,
      processCount: input.process.length,
      digest: sha256(canonicalStringify({ matched: matchedMatches, mismatches })),
    },
  }
}

export async function persistComparison(db: SqlDatabase, report: ComparisonReport, createdAt: number): Promise<void> {
  await db.run(
    `INSERT INTO process_comparison (comparison_id, equipment_id, run_id, comparability, matched, mismatched, not_comparable, payload_json, created_at_ms)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    [
      report.comparisonId,
      report.equipmentId,
      report.runId,
      report.comparability,
      report.matched,
      report.mismatched,
      report.notComparable,
      JSON.stringify(report.payload),
      createdAt,
    ],
  )
}
