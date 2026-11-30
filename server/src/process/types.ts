/**
 * P009 · 版本化工艺内核接线（快照 / Runner / 影子 / Replay / 权威 / 对照）
 *
 * 边界（P009 §2）：
 *  - 只有**一个**新计算内核：`advanceProcess()`（P008）；本模块只做编排、持久化与调度。
 *  - 不写旧派生表（`cycle_record`/`process_phase`/`equipment_state`），不接管旧读路径。
 *  - legacy（`computeWithRuleTimeline` + `derive.ts`）仍是默认生产真源；新路径默认关闭。
 */

import type {
  CompiledProcessPlan,
  EquipmentProcessAssignment,
  ExecutionPolicy,
  ProcessProfileVersion,
} from '../../../src/models/process/index'

export type CalculationAuthority = 'LEGACY_PRIMARY' | 'PROCESS_PRIMARY'
export type ProcessRunMode = 'SHADOW' | 'REPLAY' | 'PRIMARY_VALIDATION'
export type ProcessRunStatus = 'COMPLETE' | 'PROVISIONAL' | 'INDETERMINATE' | 'FAILED'

export interface ProcessExecutionSnapshot {
  snapshotId: string
  equipmentId: string
  profileVersionId: string
  profileSnapshot: ProcessProfileVersion
  plan: CompiledProcessPlan
  planDigest: string
  policy: ExecutionPolicy
  policyDigest: string
  policyVersion: string
  engineVersion: string
  orderingVersion: string
  effectiveTimeline: readonly EquipmentProcessAssignment[]
  publishedAt: number
  approvedBy: string | null
  contentDigest: string
}

export interface ProcessRunRecord {
  runId: string
  mode: ProcessRunMode
  equipmentId: string
  snapshotId: string
  from: number
  to: number
  evaluationAt: number
  watermark: number | null
  inputDigest: string
  status: ProcessRunStatus
  errorCode: string | null
  resultDigest: string | null
  evidenceDigest: string | null
  provenance: Record<string, unknown>
  startedAt: number
  finishedAt: number | null
  retryCount: number
}

export interface SerializedProcessCheckpoint {
  equipmentId: string
  profileVersionId: string
  policyDigest: string
  state: unknown
  stateDigest: string
  cursor: number
  finalizedThrough: number | null
  updatedAt: number
}

export interface AuthorityAssignment {
  authorityId: string
  equipmentId: string
  authority: CalculationAuthority
  effectiveFrom: number
  approvedBy: string | null
  reason: string
  createdAt: number
}

export const PROCESS_ERRORS = {
  SNAPSHOT_IMMUTABLE: 'SNAPSHOT_IMMUTABLE',
  SNAPSHOT_DIGEST_MISMATCH: 'SNAPSHOT_DIGEST_MISMATCH',
  SNAPSHOT_PLAN_MISMATCH: 'SNAPSHOT_PLAN_MISMATCH',
  SNAPSHOT_OVERLAP: 'SNAPSHOT_OVERLAP',
  SNAPSHOT_INVALID: 'SNAPSHOT_INVALID',
  SNAPSHOT_NOT_FOUND: 'SNAPSHOT_NOT_FOUND',
  SNAPSHOT_UNAPPROVED: 'SNAPSHOT_UNAPPROVED',
  CHECKPOINT_CAS_CONFLICT: 'CHECKPOINT_CAS_CONFLICT',
  CHECKPOINT_STATE_MISMATCH: 'CHECKPOINT_STATE_MISMATCH',
  CHECKPOINT_INCOMPLETE_CONTEXT: 'CHECKPOINT_INCOMPLETE_CONTEXT',
  WATERMARK_REQUIRED: 'WATERMARK_REQUIRED',
  RUN_FAILED: 'RUN_FAILED',
  UNSUPPORTED_VERSION: 'UNSUPPORTED_VERSION',
  MISSING_SNAPSHOT: 'MISSING_SNAPSHOT',
  INPUT_DRIFT: 'INPUT_DRIFT',
  NOT_REPRODUCIBLE: 'NOT_REPRODUCIBLE',
  REPLAY_REQUEST_MISMATCH: 'REPLAY_REQUEST_MISMATCH',
  SHADOW_BACKPRESSURE: 'SHADOW_BACKPRESSURE',
  SHADOW_NEEDS_ATTENTION: 'SHADOW_NEEDS_ATTENTION',
  SHADOW_INPUT_MISMATCH: 'SHADOW_INPUT_MISMATCH',
  REPLAY_REQUEST_UNVERIFIABLE: 'REPLAY_REQUEST_UNVERIFIABLE',
  VERSION_OWNERSHIP_AMBIGUOUS: 'VERSION_OWNERSHIP_AMBIGUOUS',
  AUTHORITY_UNAPPROVED: 'AUTHORITY_UNAPPROVED',
  AUTHORITY_NOT_EFFECTIVE: 'AUTHORITY_NOT_EFFECTIVE',
  SHADOW_DISABLED: 'SHADOW_DISABLED',
  LEGACY_CONFIG_NOT_MAPPABLE: 'LEGACY_CONFIG_NOT_MAPPABLE',
} as const

export type ProcessErrorCode = (typeof PROCESS_ERRORS)[keyof typeof PROCESS_ERRORS]

export type Comparability = 'COMPARABLE' | 'PARTIAL' | 'NOT_COMPARABLE'

export interface ComparisonReport {
  comparisonId: string
  equipmentId: string
  runId: string
  comparability: Comparability
  matched: number
  mismatched: number
  notComparable: number
  reasons: readonly string[]
  payload: Record<string, unknown>
}
