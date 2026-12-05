/**
 * P010 W5-B6 · 周期候选确认 → 正式 `production.count`（单事务闭环）
 *
 * 设计依据：`docs/architecture/p010-business-service.md` §4.2（`POST /business/cycle-confirmations`）、
 * §4.4（职责分离）、§4.6（`business.cycle.confirm` 审计）、§5.3（事务拓扑）、§4.1a（权威边界）。
 *
 * 业务链路（**周期候选 ≠ 正式产量**）：
 *   已持久化周期候选（P009 `process_derived_revision`，服务端读取，**不接受客户端数量**）
 *     → 已批准计数映射（经注入的持久化来源，服务端校验批准证据与内容摘要）
 *     → B3 `authenticate()` / `authorize('cycle.confirm')` / `checkCycleConfirmationDuty()`
 *     → W4 `buildProductionCountConfirmation()`（数量计算/候选去重/幂等身份**全部复用**，不复制）
 *     → B2 `withFactTransaction()` + `submit()`（`UNIQUE(idempotency_key)` 幂等/冲突）
 *     → B4 `recordSuccessWrite()`（**同一事务**；失败整体回滚）
 *
 * 硬约束：
 *  - **不复制 W4 算法**：数量、候选去重、幂等摘要一律由 `buildProductionCountConfirmation()` 产出；
 *  - **候选不可由客户端伪造**：请求只带 `{ derivedKey, revision }` 引用，候选由服务端从已持久化数据读取；
 *  - **映射必须来自持久化来源**：`CountMappingSource` 是**注入契约**，生产默认实现 `unavailableCountMappingSource`
 *    **fail-closed**（当前 012/013 冻结 DDL 没有映射表 → 见 Handoff §2.13.0 契约缺口）；
 *  - **批准证据不可由客户端声明**：请求 DTO 无 `approvedBy`/`approvedAt` 字段；
 *  - **P009 权威边界不变**：`count_candidate` 只是候选，正式产量只来自已确认 `production.count` 事实。
 */

import { createHash } from 'node:crypto'
import type { SqlDatabase } from '../db/database'
import {
  BusinessFactRepository,
  createNodeDigestProvider,
  withFactTransaction,
  type FactTransaction,
} from './factRepository'
import {
  IdentityRepository,
  type AuthzIssue,
  type AuthenticatedActor,
  type TestGateRuntimeConfig,
} from './identity'
import { BusinessAuditService, type AuditAppendResult, type AuditEntryInput } from './audit'
import { canonicalStringify } from '../../../src/models/process/canonical'
import { isTrustedProcessInstance, verifyProcessDerivedRevision } from '../process/derivedIntegrity'
import {
  buildProductionCountConfirmationV2,
  CYCLE_CONFIRMATION_VERSION_V2,
  type CycleCandidate,
  type CycleConfirmationMapping,
  type DigestProvider,
  CYCLE_CONFIRMATION_VERSION,
} from '../../../src/models/operations'

/* ------------------------------------------------------------------ */
/* 契约与类型                                                          */
/* ------------------------------------------------------------------ */

/** 周期确认操作名（审计 operation，冻结设计 §4.6） */
export const CYCLE_CONFIRM_OPERATION = 'business.cycle.confirm'
/** 幂等重放记账操作名（冻结设计 §4.6：`business.fact.idempotent_replay`） */
export const CYCLE_REPLAY_OPERATION = 'business.fact.idempotent_replay'

export type CycleConfirmationErrorCode =
  /** 认证/授权/职责分离失败（原始 AuthzIssue 保留在 issues 中） */
  | 'CYCLE_AUTH_FAILED'
  /** 候选引用在持久化数据中不存在 / 不可读 */
  | 'CYCLE_CANDIDATE_NOT_FOUND'
  /** 候选行存在但不满足契约（非 cycle、设备不符、状态不可用…） */
  | 'CYCLE_CANDIDATE_INVALID'
  /** 候选不在本次确认窗口内 */
  | 'CYCLE_CANDIDATE_OUT_OF_WINDOW'
  /** 候选缺少内容摘要（无法证明未被改写） */
  | 'CYCLE_CANDIDATE_DIGEST_MISSING'
  /** 候选摘要畸形（非 64 位小写十六进制） */
  | 'CYCLE_CANDIDATE_DIGEST_MALFORMED'
  /** 候选内容与固化摘要不一致（payload 被改写） */
  | 'CYCLE_CANDIDATE_DIGEST_MISMATCH'
  /** 候选 payload 无法反序列化 */
  | 'CYCLE_CANDIDATE_PAYLOAD_UNREADABLE'
  /** 候选身份字段与 payload / derived_key 不一致 */
  | 'CYCLE_CANDIDATE_IDENTITY_MISMATCH'
  /** 引用的不是该派生键的最新 revision（历史 revision 不得作为当前候选） */
  | 'CYCLE_CANDIDATE_STALE_REVISION'
  /** 该候选（或同一物理周期）已被另一份正式产量确认（跨请求防重） */
  | 'CYCLE_CANDIDATE_ALREADY_CONFIRMED'
  /**
   * 同一候选身份已被正式计入（数据库 claim 唯一约束拒绝）：
   * 需要走**正式更正流程**（D-B6-1，尚未启用），不得借普通确认入口重新计数。
   */
  | 'CYCLE_CORRECTION_REQUIRED'
  /** 映射来源不可用（未注入生产实现 → fail-closed） */
  | 'CYCLE_MAPPING_SOURCE_UNAVAILABLE'
  | 'CYCLE_MAPPING_NOT_FOUND'
  | 'CYCLE_MAPPING_NOT_APPROVED'
  | 'CYCLE_MAPPING_INVALID'
  /** 映射不适用于本设备 / 计数槽位 */
  | 'CYCLE_MAPPING_NOT_APPLICABLE'
  /** 映射内容与其固化摘要不一致（被篡改） */
  | 'CYCLE_MAPPING_CONTENT_MISMATCH'
  | 'CYCLE_DUTY_SEPARATION'
  /** W4 冻结契约拒绝（原始 ConfirmationIssue 代码保留在 issues 中） */
  | 'CYCLE_CONFIRMATION_REJECTED'
  /** 事实写入冲突（幂等键异内容/分叉/修订冲突） */
  | 'CYCLE_WRITE_CONFLICT'
  | 'CYCLE_WINDOW_INVALID'
  | 'BUSINESS_AUDIT_FAILED'

export interface CycleConfirmationIssue {
  code: string
  path: string
  message: string
}

/** 候选引用：**只引用**已持久化候选，请求体不得携带数量 */
export interface CycleCandidateRef {
  derivedKey: string
  revision: number
}

export interface CycleConfirmationRequest {
  equipmentId: string
  /** Bearer Token（不落日志/审计） */
  token: string
  /** P012/W2-2：HTTP 层已认证的可信 Actor（Cookie 会话） */
  actor?: AuthenticatedActor
  /**
   * 服务端可信认证时刻（`actor.authenticatedAt`）。**仅**用于认证与 `cycle.confirm` 授权判定；
   * 业务确认时间（`confirmedAt` / 事实生效 / claim 时间）仍为 `at`，不被覆盖。
   */
  authAt?: number
  /** 显式确认时刻（不读系统时间） */
  at: number
  /** 确认窗口 `[from, to)` */
  window: { from: number; to: number }
  candidateRefs: readonly CycleCandidateRef[]
  /** 映射引用（内容与批准证据由持久化来源提供） */
  mappingRef: { mappingId: string; version: string; countSlotId: string }
  reason: string
  runtime?: TestGateRuntimeConfig
}

/** 候选来源（默认实现读 P009 `process_derived_revision`） */
export interface CycleCandidateSourceResult {
  ok: boolean
  candidates: readonly CycleCandidate[]
  acceptedRefs: readonly { derivedKey: string; revision: number; contentDigest: string; instanceId: string; countCandidate: number | null }[]
  issues: readonly CycleConfirmationIssue[]
}

export interface CycleCandidateSource {
  loadCandidates(
    db: SqlDatabase,
    input: { equipmentId: string; window: { from: number; to: number }; refs: readonly CycleCandidateRef[] },
  ): Promise<CycleCandidateSourceResult>
}

/** 持久化映射记录（含批准证据）；`contentDigest` 由来源在**写入时**固化 */
export interface CountMappingRecord extends CycleConfirmationMapping {
  /** 批准单/证据引用（审计可追溯，不含敏感信息） */
  approvalRef: string
  /** 设备适用范围（空数组表示不适用任何设备） */
  equipmentIds: readonly string[]
  /** 适用候选范围（derivedKey 列表；`['*']` 表示不限） */
  candidateScope: readonly string[]
  /** 映射内容摘要（来源固化；B6 会重算比对） */
  contentDigest: string
  status: 'APPROVED' | 'DRAFT' | 'RETIRED'
}

export interface CountMappingSourceResult {
  ok: boolean
  mapping: CountMappingRecord | null
  issues: readonly CycleConfirmationIssue[]
}

export interface CountMappingSource {
  resolveMapping(
    db: SqlDatabase,
    input: { equipmentId: string; mappingRef: { mappingId: string; version: string; countSlotId: string }; at: number },
  ): Promise<CountMappingSourceResult>
}

/**
 * **生产默认映射源：fail-closed**。
 *
 * 012/013 冻结 DDL 未提供计数映射的正式持久化表（W5-A Gap Map 亦未登记），
 * 因此生产环境不得用内存/硬编码记录冒充已批准映射 —— 未注入真实来源即拒绝确认。
 */
export const unavailableCountMappingSource: CountMappingSource = {
  async resolveMapping() {
    return {
      ok: false,
      mapping: null,
      issues: [
        {
          code: 'CYCLE_MAPPING_SOURCE_UNAVAILABLE',
          path: 'mappingSource',
          message: '未配置持久化计数映射来源（冻结 DDL 无映射表）：拒绝生成正式产量',
        },
      ],
    }
  },
}

export interface CycleConfirmationResult {
  ok: boolean
  code: CycleConfirmationErrorCode | null
  issues: readonly CycleConfirmationIssue[]
  /** 正式 `production.count` 事实 ID（幂等重放时与原请求相同） */
  factId: string | null
  quantity: number | null
  /** 事实写入幂等重放（未新增事实行） */
  idempotentReplay: boolean
  candidateIds: readonly string[]
  identity: { version: string; candidateSetDigest: string; mappingDigest: string | null; windowDigest: string; digest: string } | null
  evidence: {
    candidateRefs: readonly { derivedKey: string; revision: number; contentDigest: string; instanceId: string }[]
    mappingRef: string | null
    mappingApprovalRef: string | null
    mappingApprovedBy: string | null
  }
  audit: { operation: string; auditId: string | null; auditDegraded: boolean }
}

/* ------------------------------------------------------------------ */
/* 候选来源（P009 持久化投影；不信任客户端数量）                        */
/* ------------------------------------------------------------------ */

interface DerivedRevisionRow {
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
  content_digest: string | null
  payload_json: unknown
}

/**
 * 候选来源（P009 `process_derived_revision` 的**只读**投影）。
 *
 * B6-R01 整改（fail-closed）：
 *  - **内容摘要重新核验**：复用 P009 权威公式（`derivedIntegrity.verifyProcessDerivedRevision()`：
 *    `sha256Hex(canonicalStringify(payload))` 与 `derived_key` 身份公式），**不自造摘要**；
 *  - 摘要缺失/畸形/不符、身份字段与 payload 不一致 → 拒绝（`CYCLE_CANDIDATE_DIGEST_*` / `CYCLE_CANDIDATE_IDENTITY_MISMATCH`）；
 *  - **状态权威**：只有 P009 判定为可信完成证据的组合（`lifecycle=complete` **且** `evaluation=ok`
 *    **且** `gapIntersected=false`）才可参与计数确认；删除无权威依据的宽松别名；
 *  - **revision 权威**：必须是该 `derived_key` 的**最新 revision**（P009 的读取口径恒定取最新，
 *    历史 revision 不得作为当前候选被确认）；
 *  - **计数值**：必须是正整数（P009 只在 `complete && !gap` 时写入 `quantityPerCycle ?? 1`）；
 *  - `instanceId` 只来自持久化 `payload.instanceId`，**不接受客户端声明**。
 */
export class ProcessDerivedCycleCandidateSource implements CycleCandidateSource {
  async loadCandidates(
    db: SqlDatabase,
    input: { equipmentId: string; window: { from: number; to: number }; refs: readonly CycleCandidateRef[] },
  ): Promise<CycleCandidateSourceResult> {
    const issues: CycleConfirmationIssue[] = []
    const candidates: CycleCandidate[] = []
    const acceptedRefs: { derivedKey: string; revision: number; contentDigest: string; instanceId: string; countCandidate: number | null }[] = []
    const seen = new Set<string>()
    for (const ref of input.refs) {
      const key = `${ref.derivedKey}@r${ref.revision}`
      if (seen.has(key)) continue
      seen.add(key)
      if (!Number.isInteger(ref.revision) || ref.revision < 1) {
        issues.push({ code: 'CYCLE_CANDIDATE_INVALID', path: `candidateRefs.${ref.derivedKey}`, message: `候选引用 ${key} 的 revision 必须是 ≥1 的整数` })
        continue
      }
      const row = await db.get<DerivedRevisionRow>(
        `SELECT derived_key, revision, equipment_id, profile_version_id, policy_digest, engine_version, kind,
                definition_id, start_at_ms, end_at_ms, lifecycle_status, evaluation_status, count_candidate,
                content_digest, payload_json
           FROM process_derived_revision WHERE derived_key = ? AND revision = ?`,
        [ref.derivedKey, ref.revision],
      )
      if (!row) {
        issues.push({ code: 'CYCLE_CANDIDATE_NOT_FOUND', path: `candidateRefs.${ref.derivedKey}`, message: `候选 ${key} 在持久化派生数据中不存在` })
        continue
      }
      if (row.kind !== 'cycle') {
        issues.push({ code: 'CYCLE_CANDIDATE_INVALID', path: `candidateRefs.${ref.derivedKey}`, message: `候选 ${key} 的派生类型为 ${row.kind}，只有 cycle 可作为产量候选` })
        continue
      }
      // ① 内容/身份完整性（P009 权威校验，fail-closed）
      const integrity = verifyProcessDerivedRevision(row)
      if (!integrity.ok) {
        for (const issue of integrity.issues) {
          issues.push({
            code:
              issue.code === 'DERIVED_DIGEST_MISSING'
                ? 'CYCLE_CANDIDATE_DIGEST_MISSING'
                : issue.code === 'DERIVED_DIGEST_MALFORMED'
                  ? 'CYCLE_CANDIDATE_DIGEST_MALFORMED'
                  : issue.code === 'DERIVED_CONTENT_TAMPERED'
                    ? 'CYCLE_CANDIDATE_DIGEST_MISMATCH'
                    : issue.code === 'DERIVED_PAYLOAD_UNREADABLE'
                      ? 'CYCLE_CANDIDATE_PAYLOAD_UNREADABLE'
                      : 'CYCLE_CANDIDATE_IDENTITY_MISMATCH',
            path: issue.path,
            message: `${key}：${issue.message}`,
          })
        }
        continue
      }
      const payload = integrity.payload
      const instanceId = integrity.instanceId
      if (row.equipment_id !== input.equipmentId) {
        issues.push({ code: 'CYCLE_CANDIDATE_INVALID', path: `candidateRefs.${ref.derivedKey}`, message: `候选 ${key} 属于设备 ${row.equipment_id}，与请求设备 ${input.equipmentId} 不一致` })
        continue
      }
      // ② revision 权威：必须是该派生键的最新 revision（P009 恒按最新读取）
      const latest = await db.get<{ revision: number }>(
        'SELECT MAX(revision) AS revision FROM process_derived_revision WHERE derived_key = ?',
        [row.derived_key],
      )
      const latestRevision = Number(latest?.revision ?? 0)
      if (Number(row.revision) !== latestRevision) {
        issues.push({
          code: 'CYCLE_CANDIDATE_STALE_REVISION',
          path: `candidateRefs.${ref.derivedKey}`,
          message: `候选 ${key} 不是该派生键的最新 revision（最新为 r${latestRevision}）：历史 revision 不得作为当前候选确认`,
        })
        continue
      }
      // ③ 状态权威（P009 可信完成证据）与计数值
      if (!isTrustedProcessInstance(payload)) {
        issues.push({
          code: 'CYCLE_CANDIDATE_INVALID',
          path: `candidateRefs.${ref.derivedKey}`,
          message: `候选 ${key} 不是 P009 可信完成证据（lifecycle=${row.lifecycle_status}/evaluation=${row.evaluation_status}/gapIntersected=${String(payload.gapIntersected)}）`,
        })
        continue
      }
      const rawCount = row.count_candidate === null ? null : Number(row.count_candidate)
      if (rawCount === null || !Number.isInteger(rawCount) || rawCount <= 0) {
        issues.push({
          code: 'CYCLE_CANDIDATE_INVALID',
          path: `candidateRefs.${ref.derivedKey}`,
          message: `候选 ${key} 的 count_candidate 必须是正整数（实际 ${String(row.count_candidate)}）`,
        })
        continue
      }
      const startAt = Number(row.start_at_ms)
      if (!(startAt >= input.window.from && startAt < input.window.to)) {
        issues.push({
          code: 'CYCLE_CANDIDATE_OUT_OF_WINDOW',
          path: `candidateRefs.${ref.derivedKey}`,
          message: `候选 ${key} 起始 ${startAt} 不在确认窗口 [${input.window.from}, ${input.window.to})`,
        })
        continue
      }
      candidates.push({ instanceId, equipmentId: row.equipment_id, startAt, countCandidate: rawCount })
      acceptedRefs.push({
        derivedKey: row.derived_key,
        revision: Number(row.revision),
        contentDigest: String(row.content_digest),
        instanceId,
        countCandidate: rawCount,
      })
    }
    return { ok: issues.length === 0, candidates, acceptedRefs, issues }
  }
}

/* ------------------------------------------------------------------ */
/* 服务                                                                */
/* ------------------------------------------------------------------ */

export interface CycleConfirmationDeps {
  facts?: BusinessFactRepository
  identity?: IdentityRepository
  audit?: BusinessAuditService
  candidateSource?: CycleCandidateSource
  mappingSource?: CountMappingSource
  digest?: DigestProvider
}

interface Rejection {
  code: CycleConfirmationErrorCode
  issues: readonly CycleConfirmationIssue[]
  actor: AuthenticatedActor | null
  targetId: string
  evidence: CycleConfirmationResult['evidence']
  identity: CycleConfirmationResult['identity']
  candidateIds: readonly string[]
}

export class CycleConfirmationService {
  private readonly facts: BusinessFactRepository
  private readonly identity: IdentityRepository
  private readonly audit: BusinessAuditService
  private readonly candidateSource: CycleCandidateSource
  private readonly mappingSource: CountMappingSource
  private readonly digest: DigestProvider

  constructor(deps: CycleConfirmationDeps = {}) {
    this.digest = deps.digest ?? createNodeDigestProvider()
    this.facts = deps.facts ?? new BusinessFactRepository(this.digest)
    this.identity = deps.identity ?? new IdentityRepository({ facts: this.facts })
    this.audit = deps.audit ?? new BusinessAuditService()
    this.candidateSource = deps.candidateSource ?? new ProcessDerivedCycleCandidateSource()
    // 生产默认：fail-closed（无持久化映射来源即拒绝）
    this.mappingSource = deps.mappingSource ?? unavailableCountMappingSource
  }

  /* ---------------- 内部工具 ---------------- */

  private sha(value: unknown): string {
    return this.digest.sha256Hex(new TextEncoder().encode(canonicalStringify(value)))
  }

  /**
   * 设备级受控串行化（PG `pg_advisory_xact_lock`；SQLite 由 `BEGIN IMMEDIATE` 串行化写入）。
   * 目的：让"跨请求重复候选检查 + 事实写入 + 成功审计"落在同一串行化区间。
   */
  private async serialise(tx: SqlDatabase, equipmentId: string): Promise<void> {
    if (tx.dialect !== 'postgres') return
    const hex = createHash('sha256').update(`forgepulse.cycle.confirm\u0000${equipmentId}`).digest('hex')
    const a = Number.parseInt(hex.slice(0, 7), 16)
    const b = Number.parseInt(hex.slice(7, 14), 16)
    await tx.get('SELECT pg_advisory_xact_lock(?, ?) AS locked', [a, b])
  }

  /** 已被正式计入的候选身份（只读预检；最终保证在数据库 UNIQUE 约束） */
  private async findClaimedCandidates(
    tx: SqlDatabase,
    input: { equipmentId: string; instanceIds: readonly string[] },
  ): Promise<string[]> {
    if (input.instanceIds.length === 0) return []
    const rows = await tx.all<{ candidate_instance_id: string }>(
      `SELECT candidate_instance_id FROM business_cycle_candidate_claim
        WHERE equipment_id = ? AND candidate_instance_id IN (${input.instanceIds.map(() => '?').join(',')})
        ORDER BY candidate_instance_id ASC`,
      [input.equipmentId, ...input.instanceIds],
    )
    return rows.map((row) => row.candidate_instance_id)
  }

  /** 记录幂等重放审计（同一业务操作/版本只记一次，避免无限堆积） */
  private async recordReplayAudit(tx: FactTransaction, input: { actor: AuthenticatedActor; factId: string; equipmentId: string; idempotencyKey: string }): Promise<AuditAppendResult> {
    const existing = await tx.db.get<{ audit_id: string }>(
      `SELECT audit_id FROM config_audit
        WHERE target_kind = 'business_fact' AND target_id = ? AND operation = ? AND result = 'success'
        ORDER BY audit_id ASC LIMIT 1`,
      [input.factId, CYCLE_REPLAY_OPERATION],
    )
    if (existing) return { ok: true, auditId: existing.audit_id, auditDegraded: false }
    return this.audit.recordSuccessWrite(tx, {
      operation: CYCLE_REPLAY_OPERATION,
      targetKind: 'business_fact',
      targetId: input.factId,
      fromVersion: 'r1',
      toVersion: 'r1',
      scopeEquipmentId: input.equipmentId,
      actor: input.actor,
      detail: { sameDigest: true, idempotencyKey: input.idempotencyKey },
    })
  }

  /** 失败请求审计（B4 独立受控事务；失败不覆盖原始业务错误） */
  private async recordFailure(
    db: SqlDatabase,
    input: { actor: AuthenticatedActor | null; code: CycleConfirmationErrorCode; targetId: string; issues: readonly CycleConfirmationIssue[]; equipmentId: string; at: number },
  ): Promise<{ auditId: string | null; auditDegraded: boolean }> {
    const audit = await this.audit.recordFailureRequest(db, {
      operation: CYCLE_CONFIRM_OPERATION,
      targetKind: 'business_fact',
      targetId: input.targetId,
      fromVersion: null,
      toVersion: null,
      scopeEquipmentId: input.equipmentId,
      actor: input.actor,
      errorCode: input.code,
      detail: {
        codes: input.issues.map((issue) => issue.code).slice(0, 8),
        paths: input.issues.map((issue) => issue.path).slice(0, 8),
        requestedAt: input.at,
      },
    })
    return { auditId: audit.auditId, auditDegraded: audit.auditDegraded }
  }

  private emptyEvidence(): CycleConfirmationResult['evidence'] {
    return { candidateRefs: [], mappingRef: null, mappingApprovalRef: null, mappingApprovedBy: null }
  }

  private buildResult(input: {
    ok: boolean
    code: CycleConfirmationErrorCode | null
    issues: readonly CycleConfirmationIssue[]
    factId?: string | null
    quantity?: number | null
    idempotentReplay?: boolean
    candidateIds?: readonly string[]
    identity?: CycleConfirmationResult['identity']
    evidence?: CycleConfirmationResult['evidence']
    audit?: { operation: string; auditId: string | null; auditDegraded: boolean }
  }): CycleConfirmationResult {
    return {
      ok: input.ok,
      code: input.code,
      issues: input.issues,
      factId: input.factId ?? null,
      quantity: input.quantity ?? null,
      idempotentReplay: input.idempotentReplay ?? false,
      candidateIds: input.candidateIds ?? [],
      identity: input.identity ?? null,
      evidence: input.evidence ?? this.emptyEvidence(),
      audit: input.audit ?? { operation: CYCLE_CONFIRM_OPERATION, auditId: null, auditDegraded: false },
    }
  }

  /* ---------------- 确认入口 ---------------- */

  /**
   * 周期候选确认（**单事务**）：授权 → 候选/映射校验 → W4 契约 → 事实写入 → 成功审计。
   * 任何一步失败：整体回滚（不产生事实、不产生成功审计），并按 B4 语义记录**失败审计**。
   */
  async confirm(db: SqlDatabase, request: CycleConfirmationRequest): Promise<CycleConfirmationResult> {
    const targetId = `cycle-confirm:${request.equipmentId}`
    let rejection: Rejection | null = null
    try {
      const outcome = await withFactTransaction(db, async (tx) => {
        const exec = tx.db
        await this.serialise(exec, request.equipmentId)

        // 0) 窗口/请求形状（拒绝在认证前也可记录失败审计）
        if (!Number.isFinite(request.window?.from) || !Number.isFinite(request.window?.to) || request.window.to <= request.window.from) {
          return { rejected: true as const, code: 'CYCLE_WINDOW_INVALID' as const, issues: [{ code: 'CYCLE_WINDOW_INVALID', path: 'window', message: '确认窗口必须是非空半开区间 [from, to)' }], actor: null }
        }
        if (!request.candidateRefs || request.candidateRefs.length === 0) {
          return { rejected: true as const, code: 'CYCLE_CANDIDATE_INVALID' as const, issues: [{ code: 'CYCLE_CANDIDATE_INVALID', path: 'candidateRefs', message: '必须显式引用至少一个已持久化候选' }], actor: null }
        }
        if (!request.mappingRef?.mappingId || !request.mappingRef?.version || !request.mappingRef?.countSlotId) {
          return { rejected: true as const, code: 'CYCLE_MAPPING_NOT_FOUND' as const, issues: [{ code: 'CYCLE_MAPPING_NOT_FOUND', path: 'mappingRef', message: '必须显式引用 mappingId/version/countSlotId' }], actor: null }
        }

        // 1) B3 认证 + 设备 scope 授权（`cycle.confirm`）
        const authAt = request.authAt ?? request.actor?.authenticatedAt ?? request.at
        const auth = await this.identity.resolveActorFor(exec, { token: request.token, actor: request.actor, at: authAt, ...(request.runtime ? { runtime: request.runtime } : {}) })
        if (!auth.actor) {
          return { rejected: true as const, code: 'CYCLE_AUTH_FAILED' as const, issues: auth.issues.map(toIssue), actor: null }
        }
        const actor = auth.actor
        const decision = await this.identity.authorize(exec, { actor, action: 'cycle.confirm', equipmentId: request.equipmentId, at: authAt })
        if (!decision.ok) {
          return { rejected: true as const, code: 'CYCLE_AUTH_FAILED' as const, issues: decision.issues.map(toIssue), actor }
        }

        // 2) 候选：只从持久化来源读取（不接受客户端数量）
        const loaded = await this.candidateSource.loadCandidates(exec, {
          equipmentId: request.equipmentId,
          window: request.window,
          refs: request.candidateRefs,
        })
        if (!loaded.ok) {
          const code = pickCandidateCode(loaded.issues)
          return { rejected: true as const, code, issues: loaded.issues, actor }
        }
        const candidateEvidence = loaded.acceptedRefs.map((ref) => ({
          derivedKey: ref.derivedKey,
          revision: ref.revision,
          contentDigest: ref.contentDigest,
          instanceId: ref.instanceId,
        }))

        // 3) 计数映射：持久化来源 + 批准证据 + 内容摘要 + 适用范围
        const resolved = await this.mappingSource.resolveMapping(exec, { equipmentId: request.equipmentId, mappingRef: request.mappingRef, at: request.at })
        if (!resolved.ok || resolved.mapping === null) {
          const code = pickMappingCode(resolved.issues)
          return { rejected: true as const, code, issues: resolved.issues, actor }
        }
        const mapping = resolved.mapping
        const mappingCheck = this.validateMapping({ mapping, request })
        if (!mappingCheck.ok) {
          return { rejected: true as const, code: mappingCheck.code, issues: mappingCheck.issues, actor }
        }

        // 4) 职责分离（确认人 ≠ 映射批准人；确认人 = 认证主体）
        const duty = this.identity.checkCycleConfirmationDuty({ actor, mappingApprovedBy: mapping.approvedBy, confirmedBy: actor.subject })
        if (!duty.ok) {
          return { rejected: true as const, code: 'CYCLE_DUTY_SEPARATION' as const, issues: duty.issues.map(toIssue), actor }
        }

        // 5) W4 冻结契约（数量/去重/幂等身份全部由它产出）
        const built = buildProductionCountConfirmationV2({
          candidates: loaded.candidates,
          countWindow: request.window,
          mapping: {
            mappingId: mapping.mappingId,
            version: mapping.version,
            quantityPerCandidate: mapping.quantityPerCandidate,
            unit: mapping.unit,
            countSlotId: mapping.countSlotId,
            approvedBy: mapping.approvedBy,
            approvedAt: mapping.approvedAt,
          },
          confirmation: { subject: actor.subject, confirmedBy: actor.subject, confirmedAt: request.at, reason: request.reason },
          digest: this.digest,
        })
        const identity = built.identity
        const evidence = {
          candidateRefs: candidateEvidence,
          mappingRef: `${mapping.mappingId}@${mapping.version}`,
          mappingApprovalRef: mapping.approvalRef,
          mappingApprovedBy: mapping.approvedBy,
        }
        if (!built.ok || built.fact === null) {
          return {
            rejected: true as const,
            code: 'CYCLE_CONFIRMATION_REJECTED' as const,
            issues: built.issues.map((issue) => ({ code: issue.code, path: issue.path, message: issue.message })),
            actor,
            identity,
            evidence,
            candidateIds: built.candidateIds,
          }
        }

        // 6) 候选身份 claim（**数据库唯一约束兜底**，D-B6-1）：同一 (equipmentId, instanceId)
        //    只能被正式计入一次。
        //    · 幂等重放（同 idempotencyKey 的事实已存在）→ 跳过预检，交由 submit() 判定幂等；
        //    · 其余请求：预检只为给出可解释的早期错误，真正的保证来自
        //      `business_cycle_candidate_claim` 的 UNIQUE 约束（并发/绕过服务层查询同样生效）。
        const existingByKey = await exec.get<{ fact_id: string }>('SELECT fact_id FROM business_fact WHERE idempotency_key = ?', [
          built.idempotencyKey as string,
        ])
        if (existingByKey === undefined) {
          const claimed = await this.findClaimedCandidates(exec, { equipmentId: request.equipmentId, instanceIds: built.candidateIds })
          if (claimed.length > 0) {
            return {
              rejected: true as const,
              code: 'CYCLE_CORRECTION_REQUIRED' as const,
              issues: [
                {
                  code: 'CYCLE_CORRECTION_REQUIRED',
                  path: 'candidateRefs',
                  message: `候选 ${claimed.join(',')} 已被正式计入产量：需要走正式更正流程（本阶段未启用），不得重新计数`,
                },
              ],
              actor,
              identity,
              evidence,
              candidateIds: built.candidateIds,
            }
          }
        }

        // 7) 事实写入（B2 受控事务；`UNIQUE(idempotency_key)` 幂等/冲突）
        const write = await this.facts.submit(tx, { fact: built.fact, appliedAt: request.at })
        if (!write.ok || write.fact === null) {
          const code: CycleConfirmationErrorCode = write.issues.some((issue) => issue.code === 'FACT_IDEMPOTENCY_CONFLICT' || issue.code === 'FACT_REVISION_CONFLICT' || issue.code === 'FACT_FORK_REJECTED')
            ? 'CYCLE_WRITE_CONFLICT'
            : 'CYCLE_CONFIRMATION_REJECTED'
          return {
            rejected: true as const,
            code,
            issues: write.issues.map((issue) => ({ code: issue.code, path: issue.path, message: issue.message })),
            actor,
            identity,
            evidence,
            candidateIds: built.candidateIds,
          }
        }

        // 7.5) claim 写入（与事实、审计同事务）：数据库 UNIQUE 保证"同一候选只计一次"
        const replay = write.idempotentReplay
        if (!replay) {
          try {
            for (const instanceId of built.candidateIds) {
              const ref = candidateEvidence.find((entry) => entry.instanceId === instanceId)
              await exec.run(
                `INSERT INTO business_cycle_candidate_claim (equipment_id, candidate_instance_id, fact_id, derived_key,
                   derived_revision, content_digest, claimed_at_ms) VALUES (?,?,?,?,?,?,?)`,
                [request.equipmentId, instanceId, write.fact.factId, ref?.derivedKey ?? '', ref?.revision ?? 1, ref?.contentDigest ?? '', request.at],
              )
            }
          } catch (err) {
            const message = String((err as Error)?.message ?? err)
            if (/unique|duplicate|claim_identity/i.test(message)) {
              // 唯一约束拒绝 → 整体回滚（事实不留下），返回"需要正式更正流程"
              throw new ClaimConflictError(`候选已被正式计入：${message.slice(0, 120)}`)
            }
            throw err
          }
        }

        // 8) 成功审计（同一事务；失败抛 BusinessAuditError → 整体回滚）
        const audit = replay
          ? await this.recordReplayAudit(tx, { actor, factId: write.fact.factId, equipmentId: request.equipmentId, idempotencyKey: write.fact.idempotencyKey })
          : await this.audit.recordSuccessWrite(tx, {
              operation: CYCLE_CONFIRM_OPERATION,
              targetKind: 'business_fact',
              targetId: write.fact.factId,
              fromVersion: null,
              toVersion: `r${write.fact.revision}`,
              scopeEquipmentId: request.equipmentId,
              actor,
              detail: {
                // 生产契约版本（V2 与 V1 共享算术/幂等身份，仅主体策略不同）
                contract: CYCLE_CONFIRMATION_VERSION_V2,
                legacyContract: CYCLE_CONFIRMATION_VERSION,
                candidateSetDigest: identity?.candidateSetDigest ?? null,
                mappingDigest: identity?.mappingDigest ?? null,
                windowDigest: identity?.windowDigest ?? null,
                identityDigest: identity?.digest ?? null,
                quantity: built.proposedQuantity,
                candidateCount: built.candidateIds.length,
                mappingRef: `${mapping.mappingId}@${mapping.version}`,
                mappingApprovalRef: mapping.approvalRef,
                idempotencyKey: write.fact.idempotencyKey,
              },
            })

        return {
          rejected: false as const,
          factId: write.fact.factId,
          quantity: built.proposedQuantity,
          idempotentReplay: replay,
          candidateIds: built.candidateIds,
          identity,
          evidence,
          audit: { operation: replay ? CYCLE_REPLAY_OPERATION : CYCLE_CONFIRM_OPERATION, auditId: audit.auditId, auditDegraded: audit.auditDegraded },
          actor,
        }
      })

      if (outcome.rejected) {
        rejection = {
          code: outcome.code,
          issues: outcome.issues,
          actor: outcome.actor,
          targetId,
          evidence: 'evidence' in outcome && outcome.evidence ? outcome.evidence : this.emptyEvidence(),
          identity: 'identity' in outcome && outcome.identity ? outcome.identity : null,
          candidateIds: 'candidateIds' in outcome && outcome.candidateIds ? outcome.candidateIds : [],
        }
      } else {
        return this.buildResult({
          ok: true,
          code: null,
          issues: [],
          factId: outcome.factId,
          quantity: outcome.quantity,
          idempotentReplay: outcome.idempotentReplay,
          candidateIds: outcome.candidateIds,
          identity: outcome.identity,
          evidence: outcome.evidence,
          audit: outcome.audit,
        })
      }
    } catch (err) {
      // 成功审计失败 / 事务内完整性异常 → 整体回滚（不得产生"半提交"）
      const auditFailed = (err as Error)?.name === 'BusinessAuditError' || (err as { code?: string })?.code === 'BUSINESS_AUDIT_FAILED'
      const claimConflict = (err as Error)?.name === 'ClaimConflictError'
      const code: CycleConfirmationErrorCode = auditFailed
        ? 'BUSINESS_AUDIT_FAILED'
        : claimConflict
          ? 'CYCLE_CORRECTION_REQUIRED'
          : 'CYCLE_WRITE_CONFLICT'
      rejection = {
        code,
        issues: [{ code, path: '$', message: String((err as Error)?.message ?? err).slice(0, 200) }],
        actor: null,
        targetId,
        evidence: this.emptyEvidence(),
        identity: null,
        candidateIds: [],
      }
    }

    // 失败审计（B4：独立受控事务；不得覆盖原始业务错误）
    const failed = rejection as Rejection
    const audit = await this.recordFailure(db, {
      actor: failed.actor,
      code: failed.code,
      targetId: failed.targetId,
      issues: failed.issues,
      equipmentId: request.equipmentId,
      at: request.at,
    })
    return this.buildResult({
      ok: false,
      code: failed.code,
      issues: failed.issues,
      candidateIds: failed.candidateIds,
      identity: failed.identity,
      evidence: failed.evidence,
      audit: { operation: CYCLE_CONFIRM_OPERATION, auditId: audit.auditId, auditDegraded: audit.auditDegraded },
    })
  }

  /* ---------------- 映射校验 ---------------- */

  /**
   * 映射校验（**不信任客户端**）：
   *  - 状态必须 `APPROVED` 且批准人/时间齐备；
   *  - 数量/单位/槽位/ID/版本合法（正值、非空）；
   *  - 内容摘要必须与来源固化的 `contentDigest` 一致（拒绝被篡改的映射）；
   *  - 必须适用于本设备与本次候选范围，且 `countSlotId` 与请求一致。
   */
  private validateMapping(input: {
    mapping: CountMappingRecord
    request: CycleConfirmationRequest
  }): { ok: true } | { ok: false; code: CycleConfirmationErrorCode; issues: readonly CycleConfirmationIssue[] } {
    const { mapping, request } = input
    const fail = (code: CycleConfirmationErrorCode, path: string, message: string) => ({ ok: false as const, code, issues: [{ code, path, message }] })
    if (mapping.status !== 'APPROVED') {
      return fail('CYCLE_MAPPING_NOT_APPROVED', 'mapping.status', `映射 ${mapping.mappingId}@${mapping.version} 状态为 ${mapping.status}，未批准的映射不得生成正式产量`)
    }
    if (typeof mapping.approvedBy !== 'string' || mapping.approvedBy.trim().length === 0 || !Number.isFinite(mapping.approvedAt)) {
      return fail('CYCLE_MAPPING_NOT_APPROVED', 'mapping.approvedBy', '映射缺少批准人/批准时间（不得用请求方声明代替）')
    }
    if (!(mapping.quantityPerCandidate > 0) || !Number.isFinite(mapping.quantityPerCandidate)) {
      return fail('CYCLE_MAPPING_INVALID', 'mapping.quantityPerCandidate', 'quantityPerCandidate 必须是正的有限数值')
    }
    for (const field of ['unit', 'countSlotId', 'mappingId', 'version', 'approvalRef'] as const) {
      if (typeof mapping[field] !== 'string' || mapping[field].trim().length === 0) {
        return fail('CYCLE_MAPPING_INVALID', `mapping.${field}`, `${field} 必须是非空字符串`)
      }
    }
    const recomputed = this.sha({
      mappingId: mapping.mappingId,
      version: mapping.version,
      quantityPerCandidate: mapping.quantityPerCandidate,
      unit: mapping.unit,
      countSlotId: mapping.countSlotId,
      approvedBy: mapping.approvedBy,
      approvedAt: mapping.approvedAt,
      approvalRef: mapping.approvalRef,
      equipmentIds: [...mapping.equipmentIds].sort(),
      candidateScope: [...mapping.candidateScope].sort(),
    })
    if (recomputed !== mapping.contentDigest) {
      return fail('CYCLE_MAPPING_CONTENT_MISMATCH', 'mapping.contentDigest', '映射内容与其固化摘要不一致（禁止使用被篡改的映射）')
    }
    if (!mapping.equipmentIds.includes(request.equipmentId)) {
      return fail('CYCLE_MAPPING_NOT_APPLICABLE', 'mapping.equipmentIds', `映射未授权用于设备 ${request.equipmentId}`)
    }
    if (mapping.mappingId !== request.mappingRef.mappingId || mapping.version !== request.mappingRef.version) {
      return fail('CYCLE_MAPPING_NOT_FOUND', 'mappingRef', `映射引用 ${request.mappingRef.mappingId}@${request.mappingRef.version} 与解析结果不符`)
    }
    if (mapping.countSlotId !== request.mappingRef.countSlotId) {
      return fail('CYCLE_MAPPING_NOT_APPLICABLE', 'mappingRef.countSlotId', `映射计数槽位 ${mapping.countSlotId} 与请求 ${request.mappingRef.countSlotId} 不一致`)
    }
    const scopeAll = mapping.candidateScope.includes('*')
    if (!scopeAll) {
      for (const ref of request.candidateRefs) {
        if (!mapping.candidateScope.includes(ref.derivedKey)) {
          return fail('CYCLE_MAPPING_NOT_APPLICABLE', 'mapping.candidateScope', `映射未覆盖候选 ${ref.derivedKey}`)
        }
      }
    }
    return { ok: true }
  }
}

/* ------------------------------------------------------------------ */
/* 辅助                                                                */
/* ------------------------------------------------------------------ */

/** 候选身份 claim 唯一冲突（同一候选已被正式计入 → 需要正式更正流程） */
class ClaimConflictError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ClaimConflictError'
  }
}

function toIssue(issue: AuthzIssue): CycleConfirmationIssue {
  return { code: issue.code, path: issue.path, message: issue.message }
}

function pickCandidateCode(issues: readonly CycleConfirmationIssue[]): CycleConfirmationErrorCode {
  const order: CycleConfirmationErrorCode[] = [
    'CYCLE_CANDIDATE_NOT_FOUND',
    'CYCLE_CANDIDATE_DIGEST_MISSING',
    'CYCLE_CANDIDATE_DIGEST_MALFORMED',
    'CYCLE_CANDIDATE_DIGEST_MISMATCH',
    'CYCLE_CANDIDATE_PAYLOAD_UNREADABLE',
    'CYCLE_CANDIDATE_IDENTITY_MISMATCH',
    'CYCLE_CANDIDATE_OUT_OF_WINDOW',
    'CYCLE_CANDIDATE_STALE_REVISION',
  ]
  for (const code of order) {
    if (issues.some((issue) => issue.code === code)) return code
  }
  return 'CYCLE_CANDIDATE_INVALID'
}

function pickMappingCode(issues: readonly CycleConfirmationIssue[]): CycleConfirmationErrorCode {
  for (const issue of issues) {
    if (issue.code === 'CYCLE_MAPPING_SOURCE_UNAVAILABLE') return 'CYCLE_MAPPING_SOURCE_UNAVAILABLE'
    if (issue.code === 'CYCLE_MAPPING_NOT_FOUND') return 'CYCLE_MAPPING_NOT_FOUND'
    if (issue.code === 'CYCLE_MAPPING_NOT_APPROVED') return 'CYCLE_MAPPING_NOT_APPROVED'
    if (issue.code === 'CYCLE_MAPPING_INVALID') return 'CYCLE_MAPPING_INVALID'
    if (issue.code === 'CYCLE_MAPPING_CONTENT_MISMATCH') return 'CYCLE_MAPPING_CONTENT_MISMATCH'
    if (issue.code === 'CYCLE_MAPPING_NOT_APPLICABLE') return 'CYCLE_MAPPING_NOT_APPLICABLE'
  }
  return 'CYCLE_MAPPING_NOT_FOUND'
}

/** 审计 detail 键（供测试/文档引用，避免散落字符串） */
export const CYCLE_AUDIT_DETAIL_KEYS = ['candidateSetDigest', 'mappingDigest', 'windowDigest', 'quantity'] as const

/** 计算映射内容摘要（供持久化来源在写入时固化；与 `validateMapping()` 的重算口径一致） */
export function countMappingContentDigest(
  mapping: Omit<CountMappingRecord, 'contentDigest'>,
  digest: DigestProvider,
): string {
  return digest.sha256Hex(
    new TextEncoder().encode(
      canonicalStringify({
        mappingId: mapping.mappingId,
        version: mapping.version,
        quantityPerCandidate: mapping.quantityPerCandidate,
        unit: mapping.unit,
        countSlotId: mapping.countSlotId,
        approvedBy: mapping.approvedBy,
        approvedAt: mapping.approvedAt,
        approvalRef: mapping.approvalRef,
        equipmentIds: [...mapping.equipmentIds].sort(),
        candidateScope: [...mapping.candidateScope].sort(),
      }),
    ),
  )
}

export type { AuditEntryInput }
