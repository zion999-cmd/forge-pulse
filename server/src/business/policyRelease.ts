/**
 * P011 W2 · D-C-1：既有业务策略的**最小受控发布**
 *
 * 边界（严格）
 *  - 只服务**已存在**的策略结构：`business_policy`（冲突裁决 / 来源优先级）与
 *    `business_approval_policy`（标准节拍批准），**不新增策略类型**；
 *  - 不新增估算规则、不改 OEE 公式、不开放 `ESTIMATED`（D-C-2 边界不变）；
 *  - 权限复用 B3 `policy.publish` + 对象作用域；审计复用 B4 成功写审计（与写入同事务）；
 *  - 内容摘要复用 `evaluationInputs` 已冻结的摘要契约（`business-policy-content@1` /
 *    `business-approval-policy-content@1`），因此发布后 P010 评价加载器可直接核验；
 *  - 追加写：同 `(policyId, version)` 不可换内容；已有相同内容 → 幂等返回，不重复审计。
 */

import type { SqlDatabase } from '../db/database'
import { IdentityRepository, type TestGateRuntimeConfig } from '../business/identity'
import type { AuthenticatedActor } from './identity'
import { BusinessAuditService, type AuditEntryInput } from '../business/audit'
import { withFactTransaction, BusinessFactRepository, createNodeDigestProvider } from '../business/factRepository'
import {
  conflictPolicyContentDigest,
  approvalPolicyContentDigest,
  type PolicyRow,
  type ApprovalPolicyRow,
} from '../business/evaluationInputs'
import { log } from '../observability/logger'

export type PolicyReleaseErrorCode =
  | 'POLICY_AUTH_FAILED'
  | 'POLICY_SCOPE_INSUFFICIENT'
  | 'POLICY_INVALID'
  | 'POLICY_VERSION_CONFLICT'
  | 'POLICY_AUDIT_FAILED'

export interface PolicyReleaseResult {
  ok: boolean
  code: PolicyReleaseErrorCode | null
  issues: readonly { code: string; message: string; path: string }[]
  policy: Record<string, unknown> | null
  idempotentReplay: boolean
  contentDigest: string | null
}

const KNOWN_FACT_SOURCES = ['MANUAL', 'PLC', 'SENSOR', 'RULE_DERIVED', 'MES', 'QMS', 'OTHER_SYSTEM'] as const

const fail = (code: PolicyReleaseErrorCode, message: string, path = 'policy'): PolicyReleaseResult => ({
  ok: false,
  code,
  issues: [{ code, message, path }],
  policy: null,
  idempotentReplay: false,
  contentDigest: null,
})

export class PolicyReleaseService {
  private readonly identity: IdentityRepository
  private readonly audit: BusinessAuditService
  private readonly digest = createNodeDigestProvider()
  private readonly facts: BusinessFactRepository

  constructor(deps: { identity?: IdentityRepository; audit?: BusinessAuditService; facts?: BusinessFactRepository } = {}) {
    this.identity = deps.identity ?? new IdentityRepository()
    this.audit = deps.audit ?? new BusinessAuditService()
    this.facts = deps.facts ?? new BusinessFactRepository(this.digest)
  }

  /** 策略历史（追加写的版本序列；只读） */
  async list(
    db: SqlDatabase,
    input: {
      token: string
      at: number
      /** P012/W2-2：HTTP 层已认证的可信 Actor（Cookie 会话）；与 token 并存 → 拒绝 */
      actor?: AuthenticatedActor
      policyId?: string
      runtime?: TestGateRuntimeConfig
    },
  ): Promise<{ ok: boolean; code: PolicyReleaseErrorCode | null; policies: Record<string, unknown>[] }> {
    // Cookie：认证与授权时刻取服务端可信 authAt；Bearer：保持原 at 语义
    const authAt = input.actor?.authenticatedAt ?? input.at
    const auth = await this.identity.resolveActorFor(db, {
      token: input.token,
      ...(input.actor !== undefined ? { actor: input.actor } : {}),
      at: authAt,
      ...(input.runtime ? { runtime: input.runtime } : {}),
    })
    if (!auth.actor) return { ok: false, code: 'POLICY_AUTH_FAILED', policies: [] }
    const rows = input.policyId
      ? await db.all<Record<string, unknown>>('SELECT * FROM business_policy WHERE policy_id = ? ORDER BY created_at_ms DESC', [input.policyId])
      : await db.all<Record<string, unknown>>('SELECT * FROM business_policy ORDER BY created_at_ms DESC LIMIT 200', [])
    return {
      ok: true,
      code: null,
      policies: rows.map((row) => ({
        policyId: String(row.policy_id),
        version: String(row.version),
        kind: String(row.kind),
        status: String(row.status),
        approvedBy: row.approved_by == null ? null : String(row.approved_by),
        approvedAtMs: row.approved_at_ms == null ? null : Number(row.approved_at_ms),
        scopeKinds: JSON.parse(String(row.scope_kinds ?? '[]')) as unknown,
        scopeEquipmentIds: JSON.parse(String(row.scope_equipment_ids ?? '[]')) as unknown,
        precedence: JSON.parse(String(row.precedence_json ?? '[]')) as unknown,
        contentDigest: String(row.content_digest),
        createdAtMs: Number(row.created_at_ms),
      })),
    }
  }

  /**
   * 发布冲突裁决策略（`business_policy`）。
   *
   * 校验：kind = `conflict_precedence`、作用域非空且合法、来源优先级为受控枚举、设备作用域逐台授权、
   * 同 (policyId, version) 内容不可变（相同内容 → 幂等；不同内容 → 409）。
   */
  async publishConflictPolicy(
    db: SqlDatabase,
    input: {
      token: string
      /** 受控会话 actor（Cookie 模式）；与 token 二选一 */
      actor?: AuthenticatedActor
      authAt?: number
      at: number
      policy: {
        policyId: string
        version: string
        kind?: string
        scopeKinds: readonly string[]
        scopeEquipmentIds: readonly string[]
        precedence: readonly { source: string; rank: number }[]
      }
      runtime?: TestGateRuntimeConfig
    },
  ): Promise<PolicyReleaseResult> {
    if (input.actor && input.token.length > 0) return fail('POLICY_AUTH_FAILED', '不得同时使用会话与 Bearer 凭据')
    const decisionAt = input.actor ? Number(input.authAt ?? input.at) : input.at
    const auth = input.actor ? { actor: input.actor } : await this.identity.authenticate(db, { token: input.token, at: input.at, runtime: input.runtime })
    if (!auth.actor) return fail('POLICY_AUTH_FAILED', '认证失败：策略发布必须经 B3 认证主体')
    const actor = auth.actor
    const policy = input.policy
    if (!policy.policyId || !policy.version) return fail('POLICY_INVALID', 'policyId/version 必填')
    const kind = policy.kind ?? 'conflict_precedence'
    if (kind !== 'conflict_precedence') {
      return fail('POLICY_INVALID', `不支持的策略类型 ${kind}（D-C-1 仅开放既有冲突裁决策略）`)
    }
    // 形状护栏：缺失/非数组一律 POLICY_INVALID（此前会抛 TypeError → HTTP 500）
    if (!Array.isArray(policy.scopeEquipmentIds) || policy.scopeEquipmentIds.length === 0) {
      return fail('POLICY_INVALID', '必须显式声明适用设备（不得隐式全局生效）')
    }
    if (policy.scopeKinds !== undefined && !Array.isArray(policy.scopeKinds)) return fail('POLICY_INVALID', 'scopeKinds 必须是数组')
    if (Array.isArray(policy.scopeKinds) && policy.scopeKinds.some((value) => !KNOWN_FACT_SOURCES.includes(value as never) && String(value).length > 0)) {
      return fail('POLICY_INVALID', `scopeKinds 含非法来源：${policy.scopeKinds.join(',')}`)
    }
    if (!Array.isArray(policy.precedence) || policy.precedence.length === 0) return fail('POLICY_INVALID', 'precedence 不能为空')
    if (policy.precedence.some((entry) => !KNOWN_FACT_SOURCES.includes(entry?.source as never) || !Number.isFinite(entry?.rank))) {
      return fail('POLICY_INVALID', 'precedence 必须使用受控来源枚举与数值 rank')
    }
    for (const equipmentId of policy.scopeEquipmentIds) {
      const decision = await this.identity.authorize(db, { actor, action: 'policy.publish', equipmentId, at: decisionAt })
      if (!decision.ok) return fail('POLICY_SCOPE_INSUFFICIENT', `主体 ${actor.subject} 无权在设备 ${equipmentId} 上发布策略`)
    }

    const candidateRow: PolicyRow = {
      policy_id: policy.policyId,
      version: policy.version,
      kind,
      status: 'APPROVED',
      approved_by: actor.subject,
      approved_at_ms: input.at,
      scope_kinds: JSON.stringify([...policy.scopeKinds]),
      scope_equipment_ids: JSON.stringify([...policy.scopeEquipmentIds]),
      precedence_json: JSON.stringify(policy.precedence.map((entry) => ({ source: entry.source, rank: Number(entry.rank) }))),
      content_digest: '',
    }
    const contentDigest = conflictPolicyContentDigest(candidateRow, this.digest)

    const existing = await db.get<PolicyRow>(
      'SELECT policy_id, version, kind, status, approved_by, approved_at_ms, scope_kinds, scope_equipment_ids, precedence_json, content_digest FROM business_policy WHERE policy_id = ? AND version = ?',
      [policy.policyId, policy.version],
    )
    if (existing) {
      // 幂等判定按**业务内容**（不含审批人与审批时刻）：重投不得因时间不同而变成"换内容"
      const sameContent = businessContentKey(existing) === businessContentKey(candidateRow)
      if (sameContent && existing.status === 'APPROVED') {
        return {
          ok: true,
          code: null,
          issues: [],
          policy: { ...toPolicyDto(existing) },
          idempotentReplay: true,
          contentDigest,
        }
      }
      return fail(
        'POLICY_VERSION_CONFLICT',
        `策略 ${policy.policyId}@${policy.version} 已存在且内容不同（策略版本不可变，请发布新版本）`,
        'policy.version',
      )
    }

    try {
      await withFactTransaction(db, async (tx) => {
        await tx.db.run(
          `INSERT INTO business_policy (policy_id, version, kind, status, approved_by, approved_at_ms,
             scope_kinds, scope_equipment_ids, precedence_json, content_digest, created_at_ms)
           VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
          [
            policy.policyId,
            policy.version,
            kind,
            'APPROVED',
            actor.subject,
            input.at,
            candidateRow.scope_kinds,
            candidateRow.scope_equipment_ids,
            candidateRow.precedence_json,
            contentDigest,
            input.at,
          ],
        )
        // B4 成功写审计与策略写入**同一事务**：审计失败 → 整体回滚
        const entry: AuditEntryInput = {
          operation: 'business.policy.publish',
          targetKind: 'BUSINESS_POLICY',
          targetId: `${policy.policyId}@${policy.version}`,
          fromVersion: null,
          toVersion: policy.version,
          scopeEquipmentId: policy.scopeEquipmentIds[0] ?? null,
          actor,
          detail: {
            policyId: policy.policyId,
            version: policy.version,
            kind,
            contentDigest,
            scopeEquipmentIds: [...policy.scopeEquipmentIds],
            scopeKinds: [...policy.scopeKinds],
            precedence: policy.precedence.map((item) => ({ source: item.source, rank: Number(item.rank) })),
          },
        }
        await this.audit.recordSuccessWrite(tx, entry)
      })
    } catch (err) {
      log().error('business.policy.publish_failed', '策略发布失败（事务已回滚）', {
        component: 'business.policy',
        event: 'business.policy.publish_failed',
        err,
      })
      return fail('POLICY_AUDIT_FAILED', `策略发布失败（事务已回滚）：${err instanceof Error ? err.message : String(err)}`)
    }
    void this.facts

    const stored = await db.get<PolicyRow>(
      'SELECT policy_id, version, kind, status, approved_by, approved_at_ms, scope_kinds, scope_equipment_ids, precedence_json, content_digest FROM business_policy WHERE policy_id = ? AND version = ?',
      [policy.policyId, policy.version],
    )
    return {
      ok: true,
      code: null,
      issues: [],
      policy: stored ? toPolicyDto(stored) : null,
      idempotentReplay: false,
      contentDigest,
    }
  }

  /** 发布标准节拍批准策略（`business_approval_policy`）——同样最小受控写入 */
  async publishApprovalPolicy(
    db: SqlDatabase,
    input: {
      token: string
      /** 受控会话 actor（Cookie 模式）；与 token 二选一 */
      actor?: AuthenticatedActor
      authAt?: number
      at: number
      policy: { policyId: string; version: string; bindings: readonly { source: string; sourceRef: string; approvalRef: string }[]; scopeEquipmentIds: readonly string[] }
      runtime?: TestGateRuntimeConfig
    },
  ): Promise<PolicyReleaseResult> {
    if (input.actor && input.token.length > 0) return fail('POLICY_AUTH_FAILED', '不得同时使用会话与 Bearer 凭据')
    const decisionAt = input.actor ? Number(input.authAt ?? input.at) : input.at
    const auth = input.actor ? { actor: input.actor } : await this.identity.authenticate(db, { token: input.token, at: input.at, runtime: input.runtime })
    if (!auth.actor) return fail('POLICY_AUTH_FAILED', '认证失败：策略发布必须经 B3 认证主体')
    const actor = auth.actor
    const policy = input.policy
    if (!policy.policyId || !policy.version) return fail('POLICY_INVALID', 'policyId/version 必填')
    if (!Array.isArray(policy.scopeEquipmentIds) || policy.scopeEquipmentIds.length === 0) {
      return fail('POLICY_INVALID', '必须显式声明适用设备')
    }
    if (!Array.isArray(policy.bindings) || policy.bindings.length === 0) return fail('POLICY_INVALID', 'bindings 不能为空')
    for (const equipmentId of policy.scopeEquipmentIds) {
      const decision = await this.identity.authorize(db, { actor, action: 'policy.publish', equipmentId, at: decisionAt })
      if (!decision.ok) return fail('POLICY_SCOPE_INSUFFICIENT', `主体 ${actor.subject} 无权在设备 ${equipmentId} 上发布批准策略`)
    }
    const candidate: ApprovalPolicyRow = {
      policy_id: policy.policyId,
      version: policy.version,
      status: 'APPROVED',
      approved_by: actor.subject,
      approved_at_ms: input.at,
      bindings_json: JSON.stringify(policy.bindings),
      content_digest: '',
    }
    const contentDigest = approvalPolicyContentDigest(candidate, this.digest)
    const existing = await db.get<ApprovalPolicyRow>(
      'SELECT policy_id, version, status, approved_by, approved_at_ms, bindings_json, content_digest FROM business_approval_policy WHERE policy_id = ? AND version = ?',
      [policy.policyId, policy.version],
    )
    if (existing) {
      if (existing.content_digest === contentDigest && existing.status === 'APPROVED') {
        return { ok: true, code: null, issues: [], policy: { ...toApprovalPolicyDto(existing) }, idempotentReplay: true, contentDigest }
      }
      return fail('POLICY_VERSION_CONFLICT', `批准策略 ${policy.policyId}@${policy.version} 已存在且内容不同`, 'policy.version')
    }
    try {
      await withFactTransaction(db, async (tx) => {
        await tx.db.run(
          `INSERT INTO business_approval_policy (policy_id, version, status, approved_by, approved_at_ms, bindings_json, content_digest, created_at_ms)
           VALUES (?,?,?,?,?,?,?,?)`,
          [policy.policyId, policy.version, 'APPROVED', actor.subject, input.at, candidate.bindings_json, contentDigest, input.at],
        )
        await this.audit.recordSuccessWrite(tx, {
          operation: 'business.approval_policy.publish',
          targetKind: 'BUSINESS_APPROVAL_POLICY',
          targetId: `${policy.policyId}@${policy.version}`,
          fromVersion: null,
          toVersion: policy.version,
          scopeEquipmentId: policy.scopeEquipmentIds[0] ?? null,
          actor,
          detail: { policyId: policy.policyId, version: policy.version, contentDigest, bindings: policy.bindings },
        })
      })
    } catch (err) {
      return fail('POLICY_AUDIT_FAILED', `批准策略发布失败（事务已回滚）：${err instanceof Error ? err.message : String(err)}`)
    }
    return { ok: true, code: null, issues: [], policy: null, idempotentReplay: false, contentDigest }
  }
}

function businessContentKey(row: PolicyRow): string {
  return JSON.stringify({
    policyId: row.policy_id,
    version: row.version,
    kind: row.kind,
    scopeKinds: JSON.parse(row.scope_kinds),
    scopeEquipmentIds: JSON.parse(row.scope_equipment_ids),
    precedence: JSON.parse(row.precedence_json),
  })
}

function toPolicyDto(row: PolicyRow): Record<string, unknown> {
  return {
    policyId: row.policy_id,
    version: row.version,
    kind: row.kind,
    status: row.status,
    approvedBy: row.approved_by,
    approvedAtMs: row.approved_at_ms === null ? null : Number(row.approved_at_ms),
    scopeKinds: JSON.parse(row.scope_kinds),
    scopeEquipmentIds: JSON.parse(row.scope_equipment_ids),
    precedence: JSON.parse(row.precedence_json),
    contentDigest: row.content_digest,
  }
}

function toApprovalPolicyDto(row: ApprovalPolicyRow): Record<string, unknown> {
  return {
    policyId: row.policy_id,
    version: row.version,
    status: row.status,
    approvedBy: row.approved_by,
    approvedAtMs: row.approved_at_ms === null ? null : Number(row.approved_at_ms),
    bindings: JSON.parse(row.bindings_json),
    contentDigest: row.content_digest,
  }
}
