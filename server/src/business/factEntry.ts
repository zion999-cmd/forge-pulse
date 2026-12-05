/**
 * P010 W7-R01 · 受控业务事实录入服务（无 MES 人工录入闭环）
 *
 * 目的：把 B2 仓储 + B3 授权 + B4 审计 + W1 校验组合成**真实用户可用的业务录入闭环**
 * （提交 / 追加修订 / 确认 / 拒绝 / 按权限查询），供 Dashboard 与自动化客户端使用。
 *
 * 硬约束（全部由既有实现兜底，不在此重新实现）：
 *  - **不信任客户端自称**：`recordedBy` / `confirmedBy` 一律取 B3 `authenticate()` 签发的主体；
 *  - **职责分离**：确认人 ≠ 录入人（B3 `authorizeWrite` 以库内 `recordedBy` 判定）；
 *  - **不得绕过审批**：提交/修订只允许 `DRAFT`；`CONFIRMED` 只能经 `confirm` 产生；
 *  - **正式产量不走本入口**：`production.count` 必须经 B6 周期确认（否则可绕过候选/映射/claim 约束）；
 *  - **同一事务**：事实写入 + 修订关系 + 成功审计；失败整体回滚（无半成品、无孤儿成功审计）；
 *  - **幂等/冲突/跨设备**：`UNIQUE(idempotency_key)`、`UNIQUE(replaces_fact_id)`、
 *    `PK(root_fact_id, revision)`、`FACT_CHAIN_IDENTITY_MISMATCH` 全由 B2/数据库保证。
 */

import type { SqlDatabase } from '../db/database'
import {
  BusinessFactRepository,
  createNodeDigestProvider,
  withFactTransaction,
  type FactHistoryEntry,
} from './factRepository'
import { IdentityRepository, type AuthzIssue, type AuthenticatedActor, type TestGateRuntimeConfig } from './identity'
import { BusinessAuditService } from './audit'
import { canonicalStringify } from '../../../src/models/process/canonical'
import type { BusinessFactEnvelope, DigestProvider, FactKind } from '../../../src/models/operations'

/* ------------------------------------------------------------------ */
/* 契约常量                                                            */
/* ------------------------------------------------------------------ */

/** 允许经本服务录入的事实类型（`production.count` **不在**其中：必须走 B6 周期确认） */
export const ENTRY_FACT_KINDS: readonly FactKind[] = [
  'shift.template',
  'shift.occurrence',
  'operating.state',
  'downtime.event',
  'downtime.reason',
  'production.context',
  'ideal.cycle',
  'quality.count',
  'planned.stop',
]

/** 审计操作名（§4.6 冻结设计） */
export const FACT_AUDIT_OPERATION = {
  submit: 'business.fact.submit',
  revise: 'business.fact.revise',
  confirm: 'business.fact.confirm',
  reject: 'business.fact.reject',
  replay: 'business.fact.idempotent_replay',
} as const

export type FactEntryErrorCode =
  | 'FACT_ENTRY_AUTH_FAILED'
  | 'FACT_ENTRY_KIND_NOT_ALLOWED'
  | 'FACT_ENTRY_INVALID'
  | 'FACT_ENTRY_CONFLICT'
  | 'FACT_ENTRY_NOT_FOUND'
  | 'FACT_ENTRY_STATE_INVALID'
  | 'BUSINESS_AUDIT_FAILED'

export interface FactEntryIssue {
  code: string
  path: string
  message: string
}

/**
 * 录入输入（客户端**只**提供业务内容；身份/状态/时间由服务端决定）：
 *  - `kind` + `payload`（W1 契约）；
 *  - `effectiveFrom` / `effectiveTo`（半开区间）；
 *  - `source` / `sourceRef` / `reason` / `evidenceRefs`（可追溯）；
 *  - `window` 仅用于 idempotencyKey 之外的业务描述（此处不重复）。
 */
export interface FactSubmitInput {
  equipmentId: string
  kind: FactKind
  effectiveFrom: number
  effectiveTo: number | null
  payload: Record<string, unknown>
  source?: BusinessFactEnvelope['source']
  sourceRef?: string
  reason: string
  evidenceRefs?: readonly string[]
  /** 客户端可提供幂等键；缺省由服务端按内容派生（同一内容重投 → 幂等） */
  idempotencyKey?: string
}

export interface FactEntryResult {
  ok: boolean
  code: FactEntryErrorCode | null
  issues: readonly FactEntryIssue[]
  fact: {
    factId: string
    rootFactId: string
    revision: number
    kind: FactKind
    status: BusinessFactEnvelope['status']
    equipmentId: string
    recordedBy: string
    confirmedBy: string | null
    effectiveFrom: number
    effectiveTo: number | null
    idempotencyKey: string
  } | null
  idempotentReplay: boolean
  audit: { operation: string; auditId: string | null; auditDegraded: boolean }
}

export interface FactQueryInput {
  equipmentId: string
  window: { from: number; to: number }
  kinds?: readonly FactKind[]
  /** 授权与查询的显式时刻 */
  at: number
}

export interface FactQueryResult {
  ok: boolean
  code: FactEntryErrorCode | null
  issues: readonly FactEntryIssue[]
  facts: readonly {
    factId: string
    rootFactId: string
    revision: number
    kind: FactKind
    status: BusinessFactEnvelope['status']
    recordedBy: string
    /** 录入时刻（P012/W1 只读 DTO 增补） */
    recordedAt: number
    /** 确认时刻 / 确认主体（未确认时为 null） */
    confirmedAt: number | null
    /** 事实来源与来源引用（MANUAL/PLC/MES/...；不改变存储契约） */
    source: BusinessFactEnvelope['source']
    sourceRef: string
    /** 录入/修订理由 */
    reason: string | null
    confirmedBy: string | null
    effectiveFrom: number
    effectiveTo: number | null
    contentDigest: string
    supersededByRevision: number | null
    payload: Record<string, unknown>
  }[]
}

/* ------------------------------------------------------------------ */
/* 服务                                                               */
/* ------------------------------------------------------------------ */

export interface FactEntryDeps {
  facts?: BusinessFactRepository
  identity?: IdentityRepository
  audit?: BusinessAuditService
  digest?: DigestProvider
}

interface HeadInfo {
  factId: string
  rootFactId: string
  revision: number
  equipmentId: string
  kind: FactKind
  status: BusinessFactEnvelope['status']
  recordedBy: string
  confirmedBy: string | null
  payload: Record<string, unknown>
  source: BusinessFactEnvelope['source']
  sourceRef: string
  effectiveFrom: number
  effectiveTo: number | null
  reason: string
  evidenceRefs: readonly string[]
  recordedAt: number
}

export class BusinessFactEntryService {
  private readonly facts: BusinessFactRepository
  private readonly identity: IdentityRepository
  private readonly audit: BusinessAuditService
  private readonly digest: DigestProvider

  constructor(deps: FactEntryDeps = {}) {
    this.digest = deps.digest ?? createNodeDigestProvider()
    this.facts = deps.facts ?? new BusinessFactRepository(this.digest)
    this.identity = deps.identity ?? new IdentityRepository({ facts: this.facts })
    this.audit = deps.audit ?? new BusinessAuditService()
  }

  private sha(value: unknown): string {
    return this.digest.sha256Hex(new TextEncoder().encode(String(value)))
  }

  private toDto(fact: BusinessFactEnvelope, rootFactId: string): FactEntryResult['fact'] {
    return {
      factId: fact.factId,
      rootFactId,
      revision: fact.revision,
      kind: fact.kind,
      status: fact.status,
      equipmentId: fact.equipmentId,
      recordedBy: fact.recordedBy,
      confirmedBy: fact.confirmedBy,
      effectiveFrom: fact.effectiveFrom,
      effectiveTo: fact.effectiveTo,
      idempotencyKey: fact.idempotencyKey,
    }
  }

  private empty(
    code: FactEntryErrorCode | null,
    issues: readonly FactEntryIssue[],
    operation: string = FACT_AUDIT_OPERATION.submit,
  ): FactEntryResult {
    return {
      ok: false,
      code,
      issues,
      fact: null,
      idempotentReplay: false,
      audit: { operation, auditId: null, auditDegraded: false },
    }
  }

  /* ---------------- 提交（DRAFT） ---------------- */

  /** P012/W2-2：Cookie 会话已由 HTTP 层签发 actor → 此处只接受 brand actor，不再二次信任 token */
  private async authOf(
    db: SqlDatabase,
    input: { token?: string; actor?: unknown; at: number; runtime?: TestGateRuntimeConfig },
  ): Promise<{ actor: AuthenticatedActor | null; issues: readonly AuthzIssue[] }> {
    if (input.actor) return { actor: input.actor as AuthenticatedActor, issues: [] }
    return this.identity.authenticate(db, { token: input.token ?? '', at: input.at, ...(input.runtime ? { runtime: input.runtime } : {}) })
  }

  async submit(
    db: SqlDatabase,
    input: { token: string; actor?: AuthenticatedActor; at: number; authAt?: number; runtime?: TestGateRuntimeConfig; fact: FactSubmitInput },
  ): Promise<FactEntryResult> {
    const operation = FACT_AUDIT_OPERATION.submit
    if (!ENTRY_FACT_KINDS.includes(input.fact.kind)) {
      return this.empty('FACT_ENTRY_KIND_NOT_ALLOWED', [
        {
          code: 'FACT_ENTRY_KIND_NOT_ALLOWED',
          path: 'fact.kind',
          message:
            input.fact.kind === 'production.count'
              ? '正式产量必须经 B6 周期确认（候选 + 已批准映射 + claim），不得经业务录入直接写入'
              : `事实类型 ${String(input.fact.kind)} 不允许经本入口录入`,
        },
      ], operation)
    }
    if (!Number.isFinite(input.fact.effectiveFrom) || (input.fact.effectiveTo !== null && !Number.isFinite(input.fact.effectiveTo))) {
      return this.empty('FACT_ENTRY_INVALID', [{ code: 'FACT_ENTRY_INVALID', path: 'fact.effectiveFrom', message: '生效区间必须是有限数值（effectiveTo 可为 null）' }], operation)
    }

    type Outcome =
      | { rejected: true; code: FactEntryErrorCode; issues: readonly FactEntryIssue[] }
      | { rejected: false; fact: BusinessFactEnvelope; rootFactId: string; idempotentReplay: boolean; auditId: string | null; auditDegraded: boolean }

    let outcome: Outcome
    try {
      outcome = await withFactTransaction(db, async (tx) => {
        const exec = tx.db
        // ① 认证（actor 的 subject 是唯一可信的 recordedBy 来源）
        const auth = await this.authOf(exec, input as { token?: string; actor?: unknown; at: number; runtime?: TestGateRuntimeConfig })
        if (!auth.actor) return { rejected: true as const, code: 'FACT_ENTRY_AUTH_FAILED' as const, issues: auth.issues.map(toIssue) }
        const actor = auth.actor
        // ② B3 写授权（DRAFT、recordedBy=actor、confirmedBy=null、recordedBy 与 actor 一致）
        const decision = await this.identity.authorizeWrite({
          // 已持有受控 Actor 时不再透传 Bearer（避免身份歧义；actor 已通过 brand 校验）
          token: actor ? '' : input.token,
          ...(actor ? { actor } : {}),
          db: exec,
          at: actor.authenticatedAt,
          action: 'fact.submit',
          equipmentId: input.fact.equipmentId,
          fact: { status: 'DRAFT', recordedBy: actor.subject, confirmedBy: null },
          runtime: input.runtime,
          inTransaction: true,
        })
        if (!decision.ok) return { rejected: true as const, code: 'FACT_ENTRY_AUTH_FAILED' as const, issues: decision.issues.map(toIssue) }

        // ③ 幂等键：只由**业务内容**派生（不含 `at`/recordedAt 等易变时间字段）
        const idempotencyKey =
          input.fact.idempotencyKey ??
          `fact:${this.sha(
            JSON.stringify({
              equipmentId: input.fact.equipmentId,
              kind: input.fact.kind,
              effectiveFrom: input.fact.effectiveFrom,
              effectiveTo: input.fact.effectiveTo,
              payload: input.fact.payload,
              source: input.fact.source ?? 'MANUAL',
              sourceRef: input.fact.sourceRef ?? `manual:${actor.subject}`,
              reason: input.fact.reason,
              evidenceRefs: [...(input.fact.evidenceRefs ?? [])],
              recordedBy: actor.subject,
            }),
          ).slice(0, 40)}`

        // ③-b **重试幂等（W7-R02）**：同键已有事实时，按**业务内容**比对（忽略 recordedAt 等服务端时间）
        //      · 内容一致 → 直接复用首次提交的事实（不重新生成时间相关内容、不新增事实/审计）；
        //      · 内容不同 → 显式 409 冲突（不得误判为成功）；
        //      · 属于其他主体 → 拒绝（禁止通过共享幂等键获取他人事实）。
        const existing = await this.facts.readByIdempotencyKey(exec, idempotencyKey)
        if (!existing.ok) {
          return {
            rejected: true as const,
            code: 'FACT_ENTRY_CONFLICT' as const,
            issues: existing.issues.map((issue) => ({ code: issue.code, path: issue.path, message: issue.message })),
          }
        }
        if (existing.fact !== null) {
          const prior = existing.fact as BusinessFactEnvelope
          if (prior.recordedBy !== actor.subject) {
            return {
              rejected: true as const,
              code: 'FACT_ENTRY_CONFLICT' as const,
              issues: [
                {
                  code: 'FACT_ENTRY_CONFLICT',
                  path: 'idempotencyKey',
                  message: `幂等键 ${idempotencyKey} 已属于其他主体：不得复用他人事实`,
                },
              ],
            }
          }
          const sameBusinessContent =
            prior.kind === input.fact.kind &&
            prior.equipmentId === input.fact.equipmentId &&
            prior.effectiveFrom === input.fact.effectiveFrom &&
            prior.effectiveTo === input.fact.effectiveTo &&
            prior.source === (input.fact.source ?? 'MANUAL') &&
            prior.sourceRef === (input.fact.sourceRef ?? `manual:${actor.subject}`) &&
            prior.reason === input.fact.reason &&
            JSON.stringify(prior.evidenceRefs) === JSON.stringify([...(input.fact.evidenceRefs ?? [])]) &&
            canonicalStringify(prior.payload) === canonicalStringify(input.fact.payload)
          if (!sameBusinessContent) {
            return {
              rejected: true as const,
              code: 'FACT_ENTRY_CONFLICT' as const,
              issues: [
                {
                  code: 'FACT_ENTRY_CONFLICT',
                  path: 'idempotencyKey',
                  message: `幂等键 ${idempotencyKey} 已用于不同业务内容（同键异内容必须拒绝，不得误判为成功）`,
                },
              ],
            }
          }
          // 内容一致 → 复用首次提交（重试安全：即使服务端时间已变化）
          const replayAudit = await this.existingAuditId(exec, prior.factId, operation)
          return {
            rejected: false as const,
            fact: prior,
            rootFactId: existing.rootFactId ?? prior.factId,
            idempotentReplay: true,
            auditId: replayAudit,
            auditDegraded: false,
          }
        }

        const factId = `fact-${this.sha(`${idempotencyKey}#r1`).slice(0, 32)}`
        const fact: BusinessFactEnvelope = {
          factId,
          kind: input.fact.kind,
          equipmentId: input.fact.equipmentId,
          effectiveFrom: input.fact.effectiveFrom,
          effectiveTo: input.fact.effectiveTo,
          payload: input.fact.payload,
          source: input.fact.source ?? 'MANUAL',
          sourceRef: input.fact.sourceRef ?? `manual:${actor.subject}`,
          recordedAt: input.at,
          recordedBy: actor.subject,
          confirmedAt: null,
          confirmedBy: null,
          status: 'DRAFT',
          revision: 1,
          replacesFactId: null,
          reason: input.fact.reason,
          evidenceRefs: [...(input.fact.evidenceRefs ?? [])],
          idempotencyKey,
        }
        const write = await this.facts.submit(tx, { fact })
        if (!write.ok || write.fact === null) {
          const conflict = write.issues.some((issue) => issue.code === 'FACT_IDEMPOTENCY_CONFLICT' || issue.code === 'FACT_REVISION_CONFLICT' || issue.code === 'FACT_FORK_REJECTED')
          return {
            rejected: true as const,
            code: conflict ? ('FACT_ENTRY_CONFLICT' as const) : ('FACT_ENTRY_INVALID' as const),
            issues: write.issues.map((issue) => ({ code: issue.code, path: issue.path, message: issue.message })),
          }
        }
        // ④ 成功审计（同一事务）
        const audit = write.idempotentReplay
          ? { auditId: await this.existingAuditId(exec, write.fact.factId, operation), auditDegraded: false }
          : await this.audit.recordSuccessWrite(tx, {
              operation,
              targetKind: 'business_fact',
              targetId: write.fact.factId,
              fromVersion: null,
              toVersion: `r${write.fact.revision}`,
              scopeEquipmentId: write.fact.equipmentId,
              actor,
              detail: {
                kind: write.fact.kind,
                status: write.fact.status,
                source: write.fact.source,
                recordedBy: write.fact.recordedBy,
                effectiveFrom: write.fact.effectiveFrom,
                effectiveTo: write.fact.effectiveTo,
                factId: write.fact.factId,
                revision: write.fact.revision,
              },
            })
        return {
          rejected: false as const,
          fact: write.fact,
          rootFactId: write.rootFactId ?? write.fact.factId,
          idempotentReplay: write.idempotentReplay,
          auditId: audit.auditId,
          auditDegraded: audit.auditDegraded,
        }
      })
    } catch (err) {
      const auditFailed = (err as { code?: string })?.code === 'BUSINESS_AUDIT_FAILED' || (err as Error)?.name === 'BusinessAuditError'
      const code: FactEntryErrorCode = auditFailed ? 'BUSINESS_AUDIT_FAILED' : 'FACT_ENTRY_INVALID'
      return this.empty(code, [{ code, path: '$', message: String((err as Error)?.message ?? err).slice(0, 240) }], operation)
    }

    if (outcome.rejected) return this.empty(outcome.code, outcome.issues, operation)
    return {
      ok: true,
      code: null,
      issues: [],
      fact: this.toDto(outcome.fact, outcome.rootFactId),
      idempotentReplay: outcome.idempotentReplay,
      audit: { operation, auditId: outcome.auditId, auditDegraded: outcome.auditDegraded },
    }
  }

  /* ---------------- 修订（追加 revision，仍为 DRAFT） ---------------- */

  async revise(
    db: SqlDatabase,
    input: {
      token: string
      actor?: AuthenticatedActor
      at: number
      authAt?: number
      chainFactId: string
      expectedRevision: number
      payload?: Record<string, unknown>
      effectiveFrom?: number
      effectiveTo?: number | null
      reason: string
      evidenceRefs?: readonly string[]
      runtime?: TestGateRuntimeConfig
    },
  ): Promise<FactEntryResult> {
    const operation = FACT_AUDIT_OPERATION.revise
    const head = await this.readHead(db, input.chainFactId)
    if (!head.ok) return this.empty(head.code, head.issues, operation)
    const current = head.head

    type Outcome =
      | { rejected: true; code: FactEntryErrorCode; issues: readonly FactEntryIssue[] }
      | { rejected: false; fact: BusinessFactEnvelope; rootFactId: string; idempotentReplay: boolean; auditId: string | null; auditDegraded: boolean }

    let outcome: Outcome
    try {
      outcome = await withFactTransaction(db, async (tx) => {
        const exec = tx.db
        const auth = await this.authOf(exec, input as { token?: string; actor?: unknown; at: number; runtime?: TestGateRuntimeConfig })
        if (!auth.actor) return { rejected: true as const, code: 'FACT_ENTRY_AUTH_FAILED' as const, issues: auth.issues.map(toIssue) }
        const actor = auth.actor
        const decision = await this.identity.authorizeWrite({
          // 已持有受控 Actor 时不再透传 Bearer（避免身份歧义；actor 已通过 brand 校验）
          token: actor ? '' : input.token,
          ...(actor ? { actor } : {}),
          db: exec,
          at: actor.authenticatedAt,
          action: 'fact.revise',
          equipmentId: current.equipmentId,
          fact: { status: 'DRAFT', recordedBy: actor.subject, confirmedBy: null },
          runtime: input.runtime,
          inTransaction: true,
        })
        if (!decision.ok) return { rejected: true as const, code: 'FACT_ENTRY_AUTH_FAILED' as const, issues: decision.issues.map(toIssue) }
        // 修订只允许 DRAFT 链尾（CONFIRMED/REJECTED 不可改写：正式记录不可被覆盖）
        if (current.status !== 'DRAFT') {
          return {
            rejected: true as const,
            code: 'FACT_ENTRY_STATE_INVALID' as const,
            issues: [{ code: 'FACT_ENTRY_STATE_INVALID', path: 'chainFactId', message: `链尾状态为 ${current.status}：只有 DRAFT 可修订（已确认记录不可覆盖）` }],
          }
        }
        const nextRevision = current.revision + 1
        const idempotencyKey = `revise:${current.rootFactId}:r${nextRevision}`
        const fact: BusinessFactEnvelope = {
          factId: `fact-${this.sha(`${current.rootFactId}#r${nextRevision}`).slice(0, 32)}`,
          kind: current.kind,
          equipmentId: current.equipmentId,
          effectiveFrom: input.effectiveFrom ?? current.effectiveFrom,
          effectiveTo: input.effectiveTo === undefined ? current.effectiveTo : input.effectiveTo,
          payload: input.payload ?? current.payload,
          source: current.source,
          sourceRef: current.sourceRef,
          recordedAt: input.at,
          recordedBy: actor.subject,
          confirmedAt: null,
          confirmedBy: null,
          status: 'DRAFT',
          revision: nextRevision,
          replacesFactId: current.factId,
          reason: input.reason,
          evidenceRefs: [...(input.evidenceRefs ?? current.evidenceRefs)],
          idempotencyKey,
        }
        const write = await this.facts.submit(tx, { fact, expectedRevision: input.expectedRevision })
        if (!write.ok || write.fact === null) {
          const conflict = write.issues.some((issue) => ['FACT_REVISION_CONFLICT', 'FACT_FORK_REJECTED', 'FACT_IDEMPOTENCY_CONFLICT'].includes(issue.code))
          return {
            rejected: true as const,
            code: conflict ? ('FACT_ENTRY_CONFLICT' as const) : ('FACT_ENTRY_INVALID' as const),
            issues: write.issues.map((issue) => ({ code: issue.code, path: issue.path, message: issue.message })),
          }
        }
        const audit = await this.audit.recordSuccessWrite(tx, {
          operation,
          targetKind: 'business_fact',
          targetId: write.fact.factId,
          fromVersion: `r${current.revision}`,
          toVersion: `r${write.fact.revision}`,
          scopeEquipmentId: write.fact.equipmentId,
          actor,
          detail: {
            kind: write.fact.kind,
            status: write.fact.status,
            expectedRevision: input.expectedRevision,
            reason: input.reason,
            factId: write.fact.factId,
            revision: write.fact.revision,
          },
        })
        return {
          rejected: false as const,
          fact: write.fact,
          rootFactId: write.rootFactId ?? current.rootFactId,
          idempotentReplay: write.idempotentReplay,
          auditId: audit.auditId,
          auditDegraded: audit.auditDegraded,
        }
      })
    } catch (err) {
      const auditFailed = (err as { code?: string })?.code === 'BUSINESS_AUDIT_FAILED' || (err as Error)?.name === 'BusinessAuditError'
      const code: FactEntryErrorCode = auditFailed ? 'BUSINESS_AUDIT_FAILED' : 'FACT_ENTRY_INVALID'
      return this.empty(code, [{ code, path: '$', message: String((err as Error)?.message ?? err).slice(0, 240) }], operation)
    }
    if (outcome.rejected) return this.empty(outcome.code, outcome.issues, operation)
    return {
      ok: true,
      code: null,
      issues: [],
      fact: this.toDto(outcome.fact, outcome.rootFactId),
      idempotentReplay: outcome.idempotentReplay,
      audit: { operation, auditId: outcome.auditId, auditDegraded: outcome.auditDegraded },
    }
  }

  /* ---------------- 确认 / 拒绝（DRAFT → 新 revision） ---------------- */

  async decide(
    db: SqlDatabase,
    input: { token: string; actor?: AuthenticatedActor; at: number; authAt?: number; chainFactId: string; reason: string; decision: 'CONFIRMED' | 'REJECTED'; runtime?: TestGateRuntimeConfig },
  ): Promise<FactEntryResult> {
    const operation = input.decision === 'CONFIRMED' ? FACT_AUDIT_OPERATION.confirm : FACT_AUDIT_OPERATION.reject
    const head = await this.readHead(db, input.chainFactId)
    if (!head.ok) return this.empty(head.code, head.issues, operation)
    const current = head.head

    type Outcome =
      | { rejected: true; code: FactEntryErrorCode; issues: readonly FactEntryIssue[] }
      | { rejected: false; fact: BusinessFactEnvelope; rootFactId: string; idempotentReplay: boolean; auditId: string | null; auditDegraded: boolean }

    let outcome: Outcome
    try {
      outcome = await withFactTransaction(db, async (tx) => {
        const exec = tx.db
        const auth = await this.authOf(exec, input as { token?: string; actor?: unknown; at: number; runtime?: TestGateRuntimeConfig })
        if (!auth.actor) return { rejected: true as const, code: 'FACT_ENTRY_AUTH_FAILED' as const, issues: auth.issues.map(toIssue) }
        const actor = auth.actor
        // B3：确认/拒绝以库内真值为准（链尾 DRAFT、设备一致、recordedBy≠actor）
        const decision = await this.identity.authorizeWrite({
          // 已持有受控 Actor 时不再透传 Bearer（避免身份歧义；actor 已通过 brand 校验）
          token: actor ? '' : input.token,
          ...(actor ? { actor } : {}),
          db: exec,
          at: actor.authenticatedAt,
          action: input.decision === 'CONFIRMED' ? 'fact.confirm' : 'fact.reject',
          equipmentId: current.equipmentId,
          fact: { status: current.status, recordedBy: current.recordedBy, confirmedBy: actor.subject },
          chainFactId: input.chainFactId,
          runtime: input.runtime,
          inTransaction: true,
        })
        if (!decision.ok) {
          const duty = decision.issues.some((issue) => issue.code === 'AUTH_DUTY_SEPARATION')
          return {
            rejected: true as const,
            code: (duty ? 'FACT_ENTRY_AUTH_FAILED' : 'FACT_ENTRY_AUTH_FAILED') as FactEntryErrorCode,
            issues: decision.issues.map(toIssue),
          }
        }
        const nextRevision = current.revision + 1
        const idempotencyKey = `${input.decision === 'CONFIRMED' ? 'confirm' : 'reject'}:${current.rootFactId}:r${nextRevision}`
        const fact: BusinessFactEnvelope = {
          factId: `fact-${this.sha(`${current.rootFactId}#r${nextRevision}`).slice(0, 32)}`,
          kind: current.kind,
          equipmentId: current.equipmentId,
          effectiveFrom: current.effectiveFrom,
          effectiveTo: current.effectiveTo,
          payload: current.payload,
          source: current.source,
          sourceRef: current.sourceRef,
          recordedAt: current.recordedAt,
          // 确认/拒绝是**独立操作**：链上仍保留原录入人，确认人记录在 confirmedBy（W1 职责分离）
          recordedBy: current.recordedBy,
          confirmedAt: input.at,
          confirmedBy: actor.subject,
          status: input.decision,
          revision: nextRevision,
          replacesFactId: current.factId,
          reason: input.reason,
          evidenceRefs: [...current.evidenceRefs],
          idempotencyKey,
        }
        const write = await this.facts.submit(tx, { fact })
        if (!write.ok || write.fact === null) {
          const conflict = write.issues.some((issue) => ['FACT_REVISION_CONFLICT', 'FACT_FORK_REJECTED', 'FACT_IDEMPOTENCY_CONFLICT'].includes(issue.code))
          return {
            rejected: true as const,
            code: conflict ? ('FACT_ENTRY_CONFLICT' as const) : ('FACT_ENTRY_INVALID' as const),
            issues: write.issues.map((issue) => ({ code: issue.code, path: issue.path, message: issue.message })),
          }
        }
        const audit = await this.audit.recordSuccessWrite(tx, {
          operation,
          targetKind: 'business_fact',
          targetId: write.fact.factId,
          fromVersion: `r${current.revision}`,
          toVersion: `r${write.fact.revision}`,
          scopeEquipmentId: write.fact.equipmentId,
          actor,
          detail: {
            kind: write.fact.kind,
            status: write.fact.status,
            confirmedBy: write.fact.confirmedBy,
            recordedBy: write.fact.recordedBy,
            reason: input.reason,
            factId: write.fact.factId,
          revision: write.fact.revision,
          },
        })
        return {
          rejected: false as const,
          fact: write.fact,
          rootFactId: write.rootFactId ?? current.rootFactId,
          idempotentReplay: write.idempotentReplay,
          auditId: audit.auditId,
          auditDegraded: audit.auditDegraded,
        }
      })
    } catch (err) {
      const auditFailed = (err as { code?: string })?.code === 'BUSINESS_AUDIT_FAILED' || (err as Error)?.name === 'BusinessAuditError'
      const code: FactEntryErrorCode = auditFailed ? 'BUSINESS_AUDIT_FAILED' : 'FACT_ENTRY_INVALID'
      return this.empty(code, [{ code, path: '$', message: String((err as Error)?.message ?? err).slice(0, 240) }], operation)
    }
    if (outcome.rejected) return this.empty(outcome.code, outcome.issues, operation)
    return {
      ok: true,
      code: null,
      issues: [],
      fact: this.toDto(outcome.fact, outcome.rootFactId),
      idempotentReplay: outcome.idempotentReplay,
      audit: { operation, auditId: outcome.auditId, auditDegraded: outcome.auditDegraded },
    }
  }

  /* ---------------- 查询（按设备 + 权限） ---------------- */

  async list(db: SqlDatabase, input: FactQueryInput): Promise<FactQueryResult> {
    return db.readOnly(async (ro) => {
      const auth = await this.identity.authenticate(ro, { token: input.at > 0 ? '' : '', at: input.at })
      void auth
      return this.listIn(ro, input)
    })
  }

  /** 供 HTTP 层在已认证上下文内调用（避免重复认证） */
  async listIn(db: SqlDatabase, input: FactQueryInput & { token?: string; actor?: AuthenticatedActor }): Promise<FactQueryResult> {
    const empty: FactQueryResult = { ok: false, code: null, issues: [], facts: [] }
    const auth = await this.authOf(db, input as { token?: string; actor?: unknown; at: number })
    if (!auth.actor) return { ...empty, code: 'FACT_ENTRY_AUTH_FAILED', issues: auth.issues.map(toIssue) }
    const decision = await this.identity.authorize(db, {
      actor: auth.actor,
      action: 'fact.read',
      equipmentId: input.equipmentId,
      at: auth.actor.authenticatedAt,
    })
    if (!decision.ok) return { ...empty, code: 'FACT_ENTRY_AUTH_FAILED', issues: decision.issues.map(toIssue) }
    const loaded = await this.facts.loadWindow(db, {
      equipmentId: input.equipmentId,
      window: input.window,
      kinds: input.kinds ?? ENTRY_FACT_KINDS,
    })
    if (!loaded.ok) {
      return {
        ...empty,
        code: 'FACT_ENTRY_INVALID',
        issues: loaded.issues.map((issue) => ({ code: issue.code, path: issue.path, message: issue.message })),
      }
    }
    return { ok: true, code: null, issues: [], facts: loaded.entries.map(entryToDto) }
  }

  /* ---------------- 内部 ---------------- */

  private async existingAuditId(exec: SqlDatabase, factId: string, operation: string): Promise<string | null> {
    const row = await exec.get<{ audit_id: string }>(
      `SELECT audit_id FROM config_audit WHERE target_kind = 'business_fact' AND target_id = ? AND operation = ? AND result = 'success' ORDER BY audit_id ASC LIMIT 1`,
      [factId, operation],
    )
    return row?.audit_id ?? null
  }

  /** 读取链尾（含 payload 等，用于修订/确认；fail-closed） */
  private async readHead(
    db: SqlDatabase,
    anyFactId: string,
  ): Promise<{ ok: true; head: HeadInfo } | { ok: false; code: FactEntryErrorCode; issues: readonly FactEntryIssue[] }> {
    const resolved = await this.facts.resolveChainHead(db, anyFactId)
    if (!resolved.ok || resolved.head === null) {
      return {
        ok: false,
        code: 'FACT_ENTRY_NOT_FOUND',
        issues: resolved.issues.map((issue) => ({ code: issue.code, path: issue.path, message: issue.message })),
      }
    }
    const row = await db.get<{
      payload_json: unknown
      source: string
      source_ref: string
      effective_from_ms: number
      effective_to_ms: number | null
      reason: string
      evidence_refs: string
      recorded_at_ms: number
    }>('SELECT payload_json, source, source_ref, effective_from_ms, effective_to_ms, reason, evidence_refs, recorded_at_ms FROM business_fact WHERE fact_id = ?', [resolved.head.factId])
    if (!row) {
      return { ok: false, code: 'FACT_ENTRY_NOT_FOUND', issues: [{ code: 'FACT_ENTRY_NOT_FOUND', path: 'chainFactId', message: `事实 ${resolved.head.factId} 不可读` }] }
    }
    const payload = (typeof row.payload_json === 'string' ? JSON.parse(row.payload_json) : row.payload_json) as Record<string, unknown>
    const evidence = (typeof row.evidence_refs === 'string' ? JSON.parse(row.evidence_refs) : row.evidence_refs) as string[]
    return {
      ok: true,
      head: {
        factId: resolved.head.factId,
        rootFactId: resolved.head.rootFactId,
        revision: resolved.head.revision,
        equipmentId: resolved.head.equipmentId,
        kind: resolved.head.kind,
        status: resolved.head.status,
        recordedBy: resolved.head.recordedBy,
        confirmedBy: resolved.head.confirmedBy,
        payload,
        source: row.source as BusinessFactEnvelope['source'],
        sourceRef: row.source_ref,
        effectiveFrom: Number(row.effective_from_ms),
        effectiveTo: row.effective_to_ms === null ? null : Number(row.effective_to_ms),
        reason: row.reason,
        evidenceRefs: Array.isArray(evidence) ? evidence : [],
        recordedAt: Number(row.recorded_at_ms),
      },
    }
  }
}

/* ------------------------------------------------------------------ */
/* 辅助                                                               */
/* ------------------------------------------------------------------ */

function toIssue(issue: { code: string; path: string; message: string }): FactEntryIssue {
  return { code: issue.code, path: issue.path, message: issue.message }
}

function entryToDto(entry: FactHistoryEntry): FactQueryResult['facts'][number] {
  return {
    factId: entry.fact.factId,
    /** 真实链根（此前恒等于 factId，导致修订链无法聚合——P012/W1-R01 修复） */
    rootFactId: entry.rootFactId,
    revision: entry.fact.revision,
    kind: entry.fact.kind,
    status: entry.fact.status,
    recordedBy: entry.fact.recordedBy,
    /** P012/W1：只读 DTO 增补（不改变存储契约）——用于界面展示"谁在何时、以什么来源提交/确认、理由是什么" */
    recordedAt: entry.fact.recordedAt,
    confirmedAt: entry.fact.confirmedAt,
    confirmedBy: entry.fact.confirmedBy,
    source: entry.fact.source,
    sourceRef: entry.fact.sourceRef,
    reason: entry.fact.reason,
    effectiveFrom: entry.fact.effectiveFrom,
    effectiveTo: entry.fact.effectiveTo,
    contentDigest: entry.contentDigest,
    supersededByRevision: entry.supersededByRevision,
    payload: entry.fact.payload as Record<string, unknown>,
  }
}
