/**
 * P010 W5-B6（014）· 已批准计数映射的**持久化来源**与受控发布
 *
 * 背景：Handoff §2.14.6（D-B6-2）。012/013 没有任何表能表达"每候选数量 + 单位 + 计数槽位 +
 * 设备/候选适用范围 + 批准证据"，故由**前向迁移 014**新增 `business_count_mapping`
 * （只新增，不改历史迁移与既有表）。
 *
 * 关键约束：
 *  - **版本不可变**：`(mapping_id, version)` 一行一内容；同键异内容 → `CYCLE_MAPPING_PUBLISH_CONFLICT`；
 *    同键同内容重复发布 → 幂等（不新增行、不重复审计）；
 *  - **批准证据必须持久化**：`APPROVED` 行必须同时具备 `approved_by` / `approved_at_ms` / `approval_ref`
 *    （DDL CHECK 兜底 + 服务层前置校验）；
 *  - **内容摘要重算**：读取时用 `countMappingContentDigest()` 重算并比对（拒绝被改写的映射）；
 *  - **授权与审计**：发布走 B3 `policy.publish`（approver）+ B4 `business.count_mapping.publish`
 *    **同一受控事务**；
 *  - **双方言同源**：DDL 来自 `server/db/schema.{postgres,sqlite}.sql`（014 迁移提取，无手写漂移）。
 */

import type { SqlDatabase } from '../db/database'
import { canonicalStringify } from '../../../src/models/process/canonical'
import type { DigestProvider } from '../../../src/models/operations'
import {
  IdentityRepository,
  type AuthenticatedActor,
  type TestGateRuntimeConfig,
} from './identity'
import { BusinessAuditService } from './audit'
import { withFactTransaction } from './factRepository'
import {
  countMappingContentDigest,
  type CountMappingRecord,
  type CountMappingSource,
  type CountMappingSourceResult,
} from './cycleConfirmation'

/** 发布操作（审计 operation，冻结设计 §4.6 的扩展项） */
export const COUNT_MAPPING_PUBLISH_OPERATION = 'business.count_mapping.publish'

export type CountMappingPublishCode =
  | 'COUNT_MAPPING_AUTH_FAILED'
  | 'COUNT_MAPPING_INVALID'
  | 'COUNT_MAPPING_PUBLISH_CONFLICT'
  | 'BUSINESS_AUDIT_FAILED'

export interface CountMappingPublishInput {
  token: string
  /** 受控会话 actor（Cookie 模式）：与 token 二选一，禁止同时提供 */
  actor?: AuthenticatedActor
  /** Cookie 会话的认证时刻（authorize 要求 actor.authenticatedAt === at） */
  authAt?: number
  at: number
  runtime?: TestGateRuntimeConfig
  mapping: {
    mappingId: string
    version: string
    /** 十进制字符串或数字（双方言统一按十进制归一化，避免浮点误差） */
    quantityPerCandidate: string | number
    unit: string
    countSlotId: string
    status: 'APPROVED' | 'DRAFT' | 'RETIRED'
    approvedBy: string | null
    approvedAt: number | null
    approvalRef: string | null
    equipmentIds: readonly string[]
    candidateScope: readonly string[]
  }
}

export interface CountMappingPublishResult {
  ok: boolean
  code: CountMappingPublishCode | null
  issues: readonly { code: string; path: string; message: string }[]
  mapping: CountMappingRecord | null
  /** 是否为本已存在的同内容发布（幂等，未新增行） */
  idempotentReplay: boolean
  auditId: string | null
  auditDegraded: boolean
}

interface MappingRow {
  mapping_id: string
  version: string
  quantity_per_candidate: number | string
  unit: string
  count_slot_id: string
  status: string
  approved_by: string | null
  approved_at_ms: number | string | null
  approval_ref: string | null
  equipment_ids_json: string
  candidate_scope_json: string
  content_digest: string
}

/**
 * 十进制数量归一化：双方言（PG NUMERIC / SQLite REAL）统一用**十进制字符串**
 * 参与摘要与比较，避免 `0.1 + 0.2` 之类的二进制浮点差异导致摘要不一致。
 */
export function normaliseQuantityPerCandidate(value: string | number): { ok: true; value: number; canonical: string } | { ok: false; reason: string } {
  const raw = typeof value === 'number' ? String(value) : String(value ?? '').trim()
  if (raw.length === 0) return { ok: false, reason: 'quantityPerCandidate 不能为空' }
  if (!/^[0-9]+(?:\.[0-9]{1,6})?$/.test(raw)) {
    return { ok: false, reason: `quantityPerCandidate 必须是正的十进制数（最多 6 位小数，收到 ${raw}）` }
  }
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed <= 0) return { ok: false, reason: `quantityPerCandidate 必须为正（收到 ${raw}）` }
  return { ok: true, value: parsed, canonical: raw.replace(/\.0*$/, '').replace(/(\.\d*?)0+$/, '$1') }
}

/** 映射内容摘要（**唯一口径**；`cycleConfirmation` 的读取校验复用同一函数） */
export function mappingContentDigest(mapping: Omit<CountMappingRecord, 'contentDigest'>, digest: DigestProvider): string {
  return countMappingContentDigest(mapping, digest)
}

function rowToRecord(row: MappingRow): CountMappingRecord {
  const parseArray = (raw: string): readonly string[] => {
    try {
      const parsed = JSON.parse(raw) as unknown
      return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === 'string') : []
    } catch {
      return []
    }
  }
  const qty = normaliseQuantityPerCandidate(row.quantity_per_candidate)
  return {
    mappingId: row.mapping_id,
    version: row.version,
    quantityPerCandidate: qty.ok ? qty.value : Number.NaN,
    unit: row.unit,
    countSlotId: row.count_slot_id,
    status: row.status as CountMappingRecord['status'],
    approvedBy: row.approved_by,
    approvedAt: row.approved_at_ms === null ? null : Number(row.approved_at_ms),
    approvalRef: row.approval_ref ?? '',
    equipmentIds: parseArray(row.equipment_ids_json),
    candidateScope: parseArray(row.candidate_scope_json),
    contentDigest: row.content_digest,
  }
}

/* ------------------------------------------------------------------ */
/* 读取适配器（生产实现）                                              */
/* ------------------------------------------------------------------ */

/**
 * **数据库来源适配器**：生产实现，读 `business_count_mapping`。
 *
 * 返回前**重算内容摘要**；不匹配即 `CYCLE_MAPPING_CONTENT_MISMATCH`（拒绝被改写的映射）。
 * 不在此处做授权判定（授权由 B3 在确认事务内完成）。
 */
export class SqlCountMappingSource implements CountMappingSource {
  private readonly digest: DigestProvider

  constructor(deps: { digest: DigestProvider }) {
    this.digest = deps.digest
  }

  async resolveMapping(
    db: SqlDatabase,
    input: { equipmentId: string; mappingRef: { mappingId: string; version: string; countSlotId: string }; at: number },
  ): Promise<CountMappingSourceResult> {
    const row = await db.get<MappingRow>(
      `SELECT mapping_id, version, quantity_per_candidate, unit, count_slot_id, status, approved_by,
              approved_at_ms, approval_ref, equipment_ids_json, candidate_scope_json, content_digest
         FROM business_count_mapping WHERE mapping_id = ? AND version = ?`,
      [input.mappingRef.mappingId, input.mappingRef.version],
    )
    if (!row) {
      return {
        ok: false,
        mapping: null,
        issues: [
          {
            code: 'CYCLE_MAPPING_NOT_FOUND',
            path: 'mappingRef',
            message: `映射 ${input.mappingRef.mappingId}@${input.mappingRef.version} 不存在（未批准的映射不得生成正式产量）`,
          },
        ],
      }
    }
    const record = rowToRecord(row)
    const qty = normaliseQuantityPerCandidate(row.quantity_per_candidate)
    if (!qty.ok) {
      return { ok: false, mapping: null, issues: [{ code: 'CYCLE_MAPPING_INVALID', path: 'mapping.quantityPerCandidate', message: qty.reason }] }
    }
    const recomputed = mappingContentDigest(record, this.digest)
    if (recomputed !== record.contentDigest) {
      return {
        ok: false,
        mapping: null,
        issues: [
          {
            code: 'CYCLE_MAPPING_CONTENT_MISMATCH',
            path: 'mapping.contentDigest',
            message: `映射 ${record.mappingId}@${record.version} 内容与其固化摘要不一致（禁止使用被改写的映射）`,
          },
        ],
      }
    }
    return { ok: true, mapping: record, issues: [] }
  }
}

/* ------------------------------------------------------------------ */
/* 发布（B3 授权 + B4 审计 + 同事务）                                  */
/* ------------------------------------------------------------------ */

export interface CountMappingPublisherDeps {
  identity?: IdentityRepository
  audit?: BusinessAuditService
  digest: DigestProvider
}

/**
 * 发布/登记计数映射。
 *
 * 事务拓扑（单事务）：
 *   B3 `authenticate()` → `authorize('policy.publish')`（设备 scope，approver）
 *   → 内容校验 + 摘要固化 → 版本不可变检查（同键同内容幂等/异内容冲突）
 *   → `INSERT business_count_mapping` → B4 `recordSuccessWrite`（`business.count_mapping.publish`）
 * 任一步失败整体回滚（不产生映射行、不产生成功审计）。
 */
export class CountMappingPublisher {
  private readonly identity: IdentityRepository
  private readonly audit: BusinessAuditService
  private readonly digest: DigestProvider

  constructor(deps: CountMappingPublisherDeps) {
    this.identity = deps.identity ?? new IdentityRepository()
    this.audit = deps.audit ?? new BusinessAuditService()
    this.digest = deps.digest
  }

  async publish(db: SqlDatabase, input: CountMappingPublishInput): Promise<CountMappingPublishResult> {
    const reject = (
      code: CountMappingPublishCode,
      issues: readonly { code: string; path: string; message: string }[],
    ): CountMappingPublishResult => ({ ok: false, code, issues, mapping: null, idempotentReplay: false, auditId: null, auditDegraded: false })

    const qty = normaliseQuantityPerCandidate(input.mapping.quantityPerCandidate)
    if (!qty.ok) return reject('COUNT_MAPPING_INVALID', [{ code: 'COUNT_MAPPING_INVALID', path: 'mapping.quantityPerCandidate', message: qty.reason }])
    for (const field of ['mappingId', 'version', 'unit', 'countSlotId'] as const) {
      if (typeof input.mapping[field] !== 'string' || input.mapping[field].trim().length === 0) {
        return reject('COUNT_MAPPING_INVALID', [{ code: 'COUNT_MAPPING_INVALID', path: `mapping.${field}`, message: `${field} 必须是非空字符串` }])
      }
    }
    if (input.mapping.equipmentIds.length === 0) {
      return reject('COUNT_MAPPING_INVALID', [{ code: 'COUNT_MAPPING_INVALID', path: 'mapping.equipmentIds', message: '映射必须声明适用设备（不得隐式全局生效）' }])
    }
    if (input.mapping.candidateScope.length === 0) {
      return reject('COUNT_MAPPING_INVALID', [{ code: 'COUNT_MAPPING_INVALID', path: 'mapping.candidateScope', message: '映射必须声明候选适用范围（`*` 表示不限）' }])
    }
    const approved = input.mapping.status === 'APPROVED'
    if (approved) {
      if (!input.mapping.approvedBy || !Number.isFinite(input.mapping.approvedAt) || !input.mapping.approvalRef) {
        return reject('COUNT_MAPPING_INVALID', [
          { code: 'COUNT_MAPPING_INVALID', path: 'mapping.approvedBy', message: 'APPROVED 映射必须同时提供批准人/批准时间/审批证据引用' },
        ])
      }
    }

    const record: Omit<CountMappingRecord, 'contentDigest'> = {
      mappingId: input.mapping.mappingId,
      version: input.mapping.version,
      quantityPerCandidate: qty.value,
      unit: input.mapping.unit,
      countSlotId: input.mapping.countSlotId,
      status: input.mapping.status,
      approvedBy: input.mapping.approvedBy,
      approvedAt: input.mapping.approvedAt,
      approvalRef: input.mapping.approvalRef ?? '',
      equipmentIds: [...input.mapping.equipmentIds].sort(),
      candidateScope: [...input.mapping.candidateScope].sort(),
    }
    const contentDigest = mappingContentDigest(record, this.digest)

    // 用持有对象而非局部 let：闭包内赋值不会被 TS 控制流收窄成 never
    const state: { rejected: { code: CountMappingPublishCode; issues: readonly { code: string; path: string; message: string }[] } | null } = { rejected: null }
    let outcome: { idempotentReplay: boolean; auditId: string } | null = null
    try {
      outcome = await withFactTransaction(db, async (tx) => {
        const exec = tx.db
        // ① B3 认证 + 授权（设备 scope，`policy.publish` → approver）
        // 身份来源：受控 actor（Cookie 会话）或显式 Bearer；两者同时提供视为混用而拒绝
        if (input.actor && input.token.length > 0) {
          state.rejected = { code: 'COUNT_MAPPING_AUTH_FAILED', issues: [{ code: 'AUTH_CREDENTIAL_AMBIGUOUS', path: 'token', message: '不得同时使用会话与 Bearer 凭据' }] }
          return null
        }
        const decisionAt = input.actor ? Number(input.authAt ?? input.at) : input.at
        const auth = input.actor
          ? { actor: input.actor, issues: [] as readonly { code: string; path: string; message: string }[] }
          : await this.identity.authenticate(exec, { token: input.token, at: input.at, runtime: input.runtime })
        if (!auth.actor) {
          state.rejected = { code: 'COUNT_MAPPING_AUTH_FAILED', issues: auth.issues.map((issue) => ({ code: issue.code, path: issue.path, message: issue.message })) }
          return null
        }
        const actor: AuthenticatedActor = auth.actor
        const decisions = await Promise.all(
          record.equipmentIds.map((equipmentId) => this.identity.authorize(exec, { actor, action: 'policy.publish', equipmentId, at: decisionAt })),
        )
        const denied = decisions.filter((decision) => !decision.ok)[0]
        if (denied !== undefined) {
          state.rejected = { code: 'COUNT_MAPPING_AUTH_FAILED', issues: denied.issues.map((issue) => ({ code: issue.code, path: issue.path, message: issue.message })) }
          return null
        }

        // ② 版本不可变：同键同内容 → 幂等；同键异内容 → 冲突
        const existing = await exec.get<MappingRow>(
          `SELECT mapping_id, version, quantity_per_candidate, unit, count_slot_id, status, approved_by,
                  approved_at_ms, approval_ref, equipment_ids_json, candidate_scope_json, content_digest
             FROM business_count_mapping WHERE mapping_id = ? AND version = ?`,
          [record.mappingId, record.version],
        )
        if (existing) {
          if (existing.content_digest !== contentDigest) {
            state.rejected = {
              code: 'COUNT_MAPPING_PUBLISH_CONFLICT',
              issues: [
                {
                  code: 'COUNT_MAPPING_PUBLISH_CONFLICT',
                  path: 'mapping',
                  message: `映射 ${record.mappingId}@${record.version} 已存在且内容不同（版本不可变；请发布新 version）`,
                },
              ],
            }
            return null
          }
          return { idempotentReplay: true, auditId: '' }
        }
        await exec.run(
          `INSERT INTO business_count_mapping (mapping_id, version, quantity_per_candidate, unit, count_slot_id, status,
             approved_by, approved_at_ms, approval_ref, equipment_ids_json, candidate_scope_json, content_digest, created_at_ms)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [
            record.mappingId,
            record.version,
            qty.ok ? qty.canonical : String(record.quantityPerCandidate),
            record.unit,
            record.countSlotId,
            record.status,
            record.approvedBy,
            record.approvedAt,
            record.approvalRef,
            JSON.stringify(record.equipmentIds),
            JSON.stringify(record.candidateScope),
            contentDigest,
            input.at,
          ],
        )

        // ③ B4 成功审计（同事务；失败 → BusinessAuditError → 整体回滚）
        const audit = await this.audit.recordSuccessWrite(tx, {
          operation: COUNT_MAPPING_PUBLISH_OPERATION,
          targetKind: 'business_count_mapping',
          targetId: `${record.mappingId}@${record.version}`,
          fromVersion: null,
          toVersion: record.version,
          scopeEquipmentId: record.equipmentIds[0] ?? null,
          actor,
          detail: {
            status: record.status,
            contentDigest,
            approvedBy: record.approvedBy,
            approvalRef: record.approvalRef,
            equipmentCount: record.equipmentIds.length,
            countSlotId: record.countSlotId,
          },
        })
        return { idempotentReplay: false, auditId: audit.auditId ?? '' }
      })
    } catch (err) {
      const auditFailed = (err as Error)?.name === 'BusinessAuditError'
      const code: CountMappingPublishCode = auditFailed ? 'BUSINESS_AUDIT_FAILED' : 'COUNT_MAPPING_PUBLISH_CONFLICT'
      return reject(code, [{ code, path: '$', message: String((err as Error)?.message ?? err).slice(0, 200) }])
    }

    if (state.rejected !== null) {
      const rejected = state.rejected
      return { ok: false, code: rejected.code, issues: rejected.issues, mapping: null, idempotentReplay: false, auditId: null, auditDegraded: false }
    }
    if (!outcome) return reject('COUNT_MAPPING_PUBLISH_CONFLICT', [{ code: 'COUNT_MAPPING_PUBLISH_CONFLICT', path: '$', message: '发布未产生结果（事务未提交）' }])
    return {
      ok: true,
      code: null,
      issues: [],
      mapping: { ...record, contentDigest },
      idempotentReplay: outcome.idempotentReplay,
      auditId: outcome.auditId || null,
      auditDegraded: false,
    }
  }
}

/** 供测试/工具使用：读取已发布映射（不含授权，纯只读） */
export async function readCountMapping(
  db: SqlDatabase,
  input: { mappingId: string; version: string },
): Promise<CountMappingRecord | null> {
  const row = await db.get<MappingRow>(
    `SELECT mapping_id, version, quantity_per_candidate, unit, count_slot_id, status, approved_by,
            approved_at_ms, approval_ref, equipment_ids_json, candidate_scope_json, content_digest
       FROM business_count_mapping WHERE mapping_id = ? AND version = ?`,
    [input.mappingId, input.version],
  )
  return row ? rowToRecord(row) : null
}

/** 供审计 detail 引用（避免散落字符串） */
export const COUNT_MAPPING_AUDIT_DETAIL_KEYS = ['status', 'contentDigest', 'approvedBy', 'approvalRef', 'countSlotId'] as const

export { canonicalStringify }
