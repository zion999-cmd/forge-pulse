/**
 * P009 · 派生修订（`process_derived_revision`）完整性权威校验
 *
 * 背景（B6-R01-F01）：`process_derived_revision` 的 `content_digest` 由 P009 在写入时固化：
 *
 *   contentDigest = sha256Hex(canonicalStringify(instance))
 *   payload_json  = JSON.stringify(instance)
 *   derived_key   = sha256Hex([equipmentId, profileVersionId, policyDigest, engineVersion,
 *                              kind, definitionId, String(startAt)].join('|'))
 *
 * 本模块把上述**P009 已有算法**抽成单一权威入口（公式与 P009 写入侧逐字一致），
 * 供下游（W5-B6 周期确认）**重新核验**候选内容与身份，避免各模块自造摘要。
 * **不改变任何派生逻辑/状态机**：`runner.ts` 直接复用本模块的 `derivedKeyOf()`，
 * 保证"写入口径"与"校验口径"永远同源。
 */

import { createHash } from 'node:crypto'
import { canonicalStringify } from '../../../src/models/process/canonical'

/** P009 统一的 SHA-256 十六进制摘要（与 `store.sha256Hex` 等价） */
export const processSha256Hex = (input: string): string =>
  createHash('sha256').update(input).digest('hex')

/** 派生内容摘要（P009 权威公式：规范化实例的 SHA-256） */
export function processDerivedContentDigest(instance: unknown): string {
  return processSha256Hex(canonicalStringify(instance))
}

/** 稳定派生身份（P009 权威公式：设备 + Profile + Policy + Engine + 定义 + 起点） */
export function derivedKeyOf(input: {
  equipmentId: string
  profileVersionId: string
  policyDigest: string
  engineVersion: string
  kind: string
  definitionId: string
  startAt: number
}): string {
  return processSha256Hex(
    [
      input.equipmentId,
      input.profileVersionId,
      input.policyDigest,
      input.engineVersion,
      input.kind,
      input.definitionId,
      String(input.startAt),
    ].join('|'),
  )
}

export type ProcessDerivedIntegrityCode =
  /** 摘要字段为空/缺失 → 无法证明内容未被改写 */
  | 'DERIVED_DIGEST_MISSING'
  /** 摘要不是 64 位小写十六进制 */
  | 'DERIVED_DIGEST_MALFORMED'
  /** 内容与固化摘要不一致（payload 被改写） */
  | 'DERIVED_CONTENT_TAMPERED'
  /** 行身份字段与 payload 不一致，或 derived_key 与身份字段不符 */
  | 'DERIVED_IDENTITY_MISMATCH'
  /** payload 无法反序列化 */
  | 'DERIVED_PAYLOAD_UNREADABLE'

export interface ProcessDerivedIntegrityIssue {
  code: ProcessDerivedIntegrityCode
  path: string
  message: string
}

export interface ProcessDerivedRow {
  derived_key: string
  revision: number
  equipment_id: string
  profile_version_id: string
  policy_digest: string
  engine_version: string
  kind: string
  definition_id: string
  start_at_ms: number
  end_at_ms: number | null
  lifecycle_status: string
  evaluation_status: string
  count_candidate: number | string | null
  payload_json: unknown
  content_digest: string | null
}

export type ProcessDerivedVerification =
  | { ok: true; payload: Record<string, unknown>; instanceId: string; issues: readonly [] }
  | { ok: false; payload: null; instanceId: null; issues: readonly ProcessDerivedIntegrityIssue[] }

const HEX64 = /^[0-9a-f]{64}$/

/**
 * 重新核验一行派生修订：摘要缺失/畸形 → 拒绝；内容与摘要不符 → 拒绝；
 * 身份字段（derived_key / 设备 / 时间 / 状态 / 计数值 / instanceId）与 payload 不一致 → 拒绝。
 *
 * **fail-closed**：任何一项无法证明即 `ok=false`，不返回 payload 供下游使用。
 */
export function verifyProcessDerivedRevision(row: ProcessDerivedRow): ProcessDerivedVerification {
  const issues: ProcessDerivedIntegrityIssue[] = []
  const fail = (): ProcessDerivedVerification => ({ ok: false, payload: null, instanceId: null, issues })

  const storedDigest = typeof row.content_digest === 'string' ? row.content_digest.trim() : ''
  if (storedDigest.length === 0) {
    issues.push({ code: 'DERIVED_DIGEST_MISSING', path: 'content_digest', message: '派生修订缺少内容摘要：无法证明内容未被改写' })
    return fail()
  }
  if (!HEX64.test(storedDigest)) {
    issues.push({ code: 'DERIVED_DIGEST_MALFORMED', path: 'content_digest', message: '内容摘要不是 64 位小写十六进制 SHA-256' })
    return fail()
  }

  let payload: Record<string, unknown>
  try {
    payload = (
      typeof row.payload_json === 'string' ? JSON.parse(row.payload_json) : JSON.parse(JSON.stringify(row.payload_json ?? null))
    ) as Record<string, unknown>
  } catch (err) {
    issues.push({ code: 'DERIVED_PAYLOAD_UNREADABLE', path: 'payload_json', message: `payload 无法反序列化：${String((err as Error)?.message ?? err)}` })
    return fail()
  }
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    issues.push({ code: 'DERIVED_PAYLOAD_UNREADABLE', path: 'payload_json', message: 'payload 必须是对象' })
    return fail()
  }

  // ① 内容摘要（P009 权威公式）
  const recomputed = processDerivedContentDigest(payload)
  if (recomputed !== storedDigest) {
    issues.push({
      code: 'DERIVED_CONTENT_TAMPERED',
      path: 'content_digest',
      message: `内容摘要不一致（存储 ${storedDigest.slice(0, 12)}… / 重算 ${recomputed.slice(0, 12)}…）`,
    })
    return fail()
  }

  // ② 派生身份（P009 权威公式）
  const expectedKey = derivedKeyOf({
    equipmentId: row.equipment_id,
    profileVersionId: row.profile_version_id,
    policyDigest: row.policy_digest,
    engineVersion: row.engine_version,
    kind: row.kind,
    definitionId: row.definition_id,
    startAt: Number(row.start_at_ms),
  })
  if (expectedKey !== row.derived_key) {
    issues.push({
      code: 'DERIVED_IDENTITY_MISMATCH',
      path: 'derived_key',
      message: '派生键与身份字段（设备/Profile/Policy/Engine/定义/起点）不一致（身份字段可能被改写）',
    })
  }

  // ③ 行字段 ↔ payload 一致（列被单独改写时能检出）
  const instanceId = typeof payload.instanceId === 'string' ? payload.instanceId : null
  if (instanceId === null || instanceId.length === 0) {
    issues.push({ code: 'DERIVED_IDENTITY_MISMATCH', path: 'payload.instanceId', message: 'payload 缺少 instanceId（候选业务身份不可得）' })
  }
  const compare = (path: string, actual: unknown, expected: unknown) => {
    if (String(actual) !== String(expected)) {
      issues.push({
        code: 'DERIVED_IDENTITY_MISMATCH',
        path,
        message: `列与 payload 不一致：列 ${String(actual)} / payload ${String(expected)}`,
      })
    }
  }
  compare('equipment_id', row.equipment_id, payload.equipmentId)
  compare('start_at_ms', Number(row.start_at_ms), payload.startAt)
  compare('end_at_ms', row.end_at_ms === null ? null : Number(row.end_at_ms), payload.endAt ?? null)
  compare('lifecycle_status', String(row.lifecycle_status), payload.lifecycleStatus)
  compare('evaluation_status', String(row.evaluation_status), payload.evaluationStatus)
  compare(
    'count_candidate',
    row.count_candidate === null ? null : Number(row.count_candidate),
    payload.countCandidate ?? null,
  )
  if (row.kind === 'cycle') {
    compare('definition_id', row.definition_id, payload.cycleId)
  }

  if (issues.length > 0 || instanceId === null) return fail()
  return { ok: true, payload, instanceId, issues: [] }
}

/** P009 权威"可信证据"判定（仅生命周期 complete + 评价 ok + 未被缺口相交） */
export function isTrustedProcessInstance(instance: {
  equipmentId?: unknown
  lifecycleStatus?: unknown
  evaluationStatus?: unknown
  gapIntersected?: unknown
}): boolean {
  return (
    instance.lifecycleStatus === 'complete' &&
    instance.evaluationStatus === 'ok' &&
    instance.gapIntersected !== true
  )
}
