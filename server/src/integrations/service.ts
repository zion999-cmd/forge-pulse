/**
 * P011 W4 · 外部集成服务（导入收据 / 来源健康 / 差异对账）
 *
 * 复用边界（不新建业务逻辑、不建第二套事实账本）：
 *  - 身份与作用域：B3 `authenticate()` + `authorize()`（`fact.submit` / `fact.read`）；
 *  - 事实写入：P010 W7-R01 `BusinessFactEntryService.submit()`（DRAFT + 修订链 + 同事务成功审计 + 幂等/冲突）；
 *  - 收据与对账：仅 `integration_ingest_receipt` / `integration_reconcile_run`（外部身份 ↔ 事实的对应与处理结果）。
 *
 * 硬约束：
 *  - 外部记录**永不**直接成为 `CONFIRMED`；确认仍需独立主体经 `confirm`（B3 职责分离）；
 *  - 同 `(source, externalId, externalVersion)` 重复投递 → 幂等重放（不产生第二份事实）；
 *  - 同幂等身份不同内容 → 冲突（附既有摘要/事实证据），不覆盖；
 *  - 对账只读：只发现/解释差异，不自动覆盖已确认事实。
 */

import type { SqlDatabase } from '../db/database'
import { IdentityRepository, type AuthenticatedActor, type TestGateRuntimeConfig } from '../business/identity'
import { BusinessFactEntryService, type FactEntryResult } from '../business/factEntry'
import { BusinessFactRepository, createNodeDigestProvider } from '../business/factRepository'
import { canonicalStringify } from '../../../src/models/process/canonical'
import { newId } from '../observability/logger'
import {
  ADAPTER_CONTRACT_VERSION,
  CONTRACT_ERRORS,
  SOURCE_PROFILES,
  factSourceOf,
  externalContentDigestOf,
  normalizeExternalRecord,
  validateProvidedDigest,
  sha256Hex,
  identityKeyOf,
  type ExternalRecordInput,
} from './contract'

export type IntegrationErrorCode =
  | 'INTEGRATION_AUTH_FAILED'
  | 'INTEGRATION_SOURCE_UNKNOWN'
  | 'INTEGRATION_SOURCE_DISABLED'
  | 'INTEGRATION_SOURCE_FORBIDDEN'
  | 'INTEGRATION_FIELD_INVALID'
  | 'INTEGRATION_KIND_UNSUPPORTED'
  | 'INTEGRATION_KIND_NOT_IMPORTABLE'
  | 'INTEGRATION_TIME_INVALID'
  | 'INTEGRATION_UNIT_INVALID'
  | 'INTEGRATION_IDENTITY_CONFLICT'
  | 'INTEGRATION_SCOPE_INSUFFICIENT'
  | 'INTEGRATION_AUDIT_FAILED'

export interface IntegrationIssue {
  code: string
  path: string
  message: string
}

export interface IntegrationImportResult {
  ok: boolean
  code: IntegrationErrorCode | null
  issues: readonly IntegrationIssue[]
  /** 每条外部记录的处理结果（顺序与输入一致） */
  results: readonly {
    externalId: string
    externalVersion: string
    identityKey: string
    result: 'IMPORTED' | 'IDEMPOTENT_REPLAY' | 'CONFLICT' | 'REJECTED' | 'FAILED'
    errorCode: string | null
    message: string | null
    factId: string | null
    rootFactId: string | null
    revision: number | null
    contentDigest: string | null
    evidenceRefs: readonly string[]
  }[]
  receiptIds: readonly string[]
  correlationId: string
}

export interface ReconcileClassification {
  reasonCode:
    | 'PENDING_CONFIRMATION'
    | 'CONFIRMED'
    | 'REVISED'
    | 'REJECTED'
    | 'EXTERNAL_ONLY'
    | 'INTERNAL_ONLY'
    | 'CONTENT_MISMATCH'
    | 'UNCOMPARABLE'
    | 'UNMATCHED'
  externalId: string
  externalVersion: string
  identityKey: string
  equipmentId: string | null
  internalFactId: string | null
  internalRevision: number | null
  internalStatus: string | null
  internalDigest: string | null
  externalDigest: string | null
  evidenceRefs: readonly string[]
  message: string
}

const fail = (code: IntegrationErrorCode, message: string, path = 'integration'): IntegrationImportResult => ({
  ok: false,
  code,
  issues: [{ code, path, message }],
  results: [],
  receiptIds: [],
  correlationId: newId('corr'),
})

export class IntegrationService {
  private readonly identity: IdentityRepository
  private readonly facts: BusinessFactEntryService

  constructor(deps: { identity?: IdentityRepository; facts?: BusinessFactEntryService } = {}) {
    const digest = createNodeDigestProvider()
    this.identity = deps.identity ?? new IdentityRepository({ facts: new BusinessFactRepository(digest) })
    this.facts = deps.facts ?? new BusinessFactEntryService({ identity: this.identity })
  }

  /**
   * 来源主体映射：外部来源必须映射到**已注册的 B3 主体**。
   * 注册表由部署配置提供（`FORGEPULSE_INTEGRATION_SUBJECTS="mes=svc:mes,qms=svc:qms"`），
   * 默认拒绝（fail-closed）：未注册来源不得导入。
   */
  static sourceSubjects(env: Record<string, string | undefined> = process.env): Record<string, string> {
    const raw = env.FORGEPULSE_INTEGRATION_SUBJECTS ?? ''
    const out: Record<string, string> = {}
    for (const chunk of raw.split(',')) {
      const [source, subject] = chunk.split('=').map((entry) => entry.trim())
      if (source && subject) out[source] = subject
    }
    return out
  }

  /* ---------------- 导入 ---------------- */

  async ingest(
    db: SqlDatabase,
    input: {
      source: string
      token: string
      at: number
      correlationId?: string
      records: readonly ExternalRecordInput[]
      runtime?: TestGateRuntimeConfig
      subjects?: Record<string, string>
      attempts?: number
    },
  ): Promise<IntegrationImportResult> {
    const correlationId = input.correlationId ?? newId('corr')
    const profile = (SOURCE_PROFILES as Record<string, { adapterVersion: string } | undefined>)[input.source]
    if (!profile) return { ...fail(CONTRACT_ERRORS.UNKNOWN_SOURCE, `未知来源 ${input.source}`), correlationId }

    const auth = await this.identity.authenticate(db, { token: input.token, at: input.at, runtime: input.runtime })
    if (!auth.actor) {
      return {
        ...fail('INTEGRATION_AUTH_FAILED', `来源 ${input.source} 认证失败：必须提供 B3 凭据`),
        correlationId,
        issues: auth.issues.map((issue) => ({ code: issue.code, path: issue.path, message: issue.message })),
      }
    }
    const actor = auth.actor
    // 来源 ↔ 主体映射：主体必须是该来源注册的服务主体（不信任请求自报）
    const subjects = input.subjects ?? IntegrationService.sourceSubjects()
    const expectedSubject = subjects[input.source]
    if (!expectedSubject) {
      return {
        ...fail('INTEGRATION_SOURCE_DISABLED', `来源 ${input.source} 未注册主体（未启用），拒绝导入`),
        correlationId,
      }
    }
    if (expectedSubject !== actor.subject) {
      return {
        ...fail('INTEGRATION_SOURCE_FORBIDDEN', `主体 ${actor.subject} 未获授权代表来源 ${input.source}（需 ${expectedSubject}）`),
        correlationId,
      }
    }

    const results: IntegrationImportResult['results'][number][] = []
    const receiptIds: string[] = []
    for (const [index, raw] of input.records.entries()) {
      const normalized = normalizeExternalRecord(input.source, raw)
      if (!normalized.ok) {
        const first = normalized.issues[0]
        const receiptId = await this.recordReceipt(db, {
          source: input.source,
          adapterVersion: profile.adapterVersion,
          externalId: String(raw.externalId ?? ''),
          externalVersion: String(raw.externalVersion ?? ''),
          externalKind: String(raw.externalKind ?? ''),
          equipmentId: String(raw.equipmentId ?? ''),
          contentDigest: '',
          identityKey: identityKeyOf({
            source: input.source,
            externalId: String(raw.externalId ?? ''),
            externalVersion: String(raw.externalVersion ?? ''),
          }),
          result: 'REJECTED',
          errorCode: first.code,
          errorMessage: first.message,
          factId: null,
          rootFactId: null,
          revision: null,
          reasonCode: 'CONTRACT_REJECTED',
          evidenceRefs: [`index:${index}`],
          attempts: input.attempts ?? 1,
          correlationId,
          at: input.at,
        })
        receiptIds.push(receiptId)
        results.push({
          externalId: String(raw.externalId ?? ''),
          externalVersion: String(raw.externalVersion ?? ''),
          identityKey: identityKeyOf({ source: input.source, externalId: String(raw.externalId ?? ''), externalVersion: String(raw.externalVersion ?? '') }),
          result: 'REJECTED',
          errorCode: first.code,
          message: first.message,
          factId: null,
          rootFactId: null,
          revision: null,
          contentDigest: null,
          evidenceRefs: [`receipt:${receiptId}`],
        })
        continue
      }
      const record = normalized.record

      // 设备作用域：复用 B3 逐设备授权（fact.submit）
      const decision = await this.identity.authorize(db, {
        actor,
        action: 'fact.submit',
        equipmentId: record.equipmentId,
        at: input.at,
      })
      if (!decision.ok) {
        const receiptId = await this.recordReceipt(db, {
          ...record,
          identityKey: record.idempotencyKey,
          result: 'REJECTED',
          errorCode: 'INTEGRATION_SCOPE_INSUFFICIENT',
          errorMessage: `主体 ${actor.subject} 无权在设备 ${record.equipmentId} 导入事实`,
          factId: null,
          rootFactId: null,
          revision: null,
          reasonCode: 'SCOPE_FORBIDDEN',
          attempts: input.attempts ?? 1,
          correlationId,
          at: input.at,
        })
        receiptIds.push(receiptId)
        results.push({
          externalId: record.externalId,
          externalVersion: record.externalVersion,
          identityKey: record.idempotencyKey,
          result: 'REJECTED',
          errorCode: 'INTEGRATION_SCOPE_INSUFFICIENT',
          message: `主体 ${actor.subject} 无权在设备 ${record.equipmentId} 导入事实`,
          factId: null,
          rootFactId: null,
          revision: null,
          contentDigest: record.contentDigest,
          evidenceRefs: [`receipt:${receiptId}`],
        })
        continue
      }

      /**
       * 同幂等身份不同内容 → 冲突（附既有证据，不覆盖）。
       * 注意：`business_fact.content_digest` 是 B2 事实口径（不含外部身份字段），
       * 因此外部内容一致性以**导入收据**的 `content_digest`（Adapter 口径）为准。
       */
      const priorReceipt = await db.get<{ content_digest: string; fact_id: string | null; root_fact_id: string | null; revision: number | null }>(
        `SELECT content_digest, fact_id, root_fact_id, revision FROM integration_ingest_receipt
          WHERE identity_key = ? AND result IN ('IMPORTED','IDEMPOTENT_REPLAY') ORDER BY at_ms DESC LIMIT 1`,
        [record.idempotencyKey],
      )
      const existing = priorReceipt === undefined
        ? await db.get<{ fact_id: string; root_fact_id: string; revision: number; content_digest: string; status: string }>(
            'SELECT fact_id, root_fact_id, revision, content_digest, status FROM business_fact WHERE idempotency_key = ? ORDER BY revision DESC LIMIT 1',
            [record.idempotencyKey],
          )
        : undefined
      const priorDigest = priorReceipt?.content_digest
      if (priorDigest !== undefined && priorDigest !== '' && priorDigest !== record.contentDigest) {
        const conflictEvidence = [
          ...(priorReceipt?.fact_id ? [`fact:${priorReceipt.fact_id}`] : existing ? [`fact:${existing.fact_id}`] : []),
          `identity:${record.idempotencyKey}`,
        ]
        const receiptId = await this.recordReceipt(db, {
          ...record,
          evidenceRefs: conflictEvidence,
          identityKey: record.idempotencyKey,
          result: 'CONFLICT',
          errorCode: CONTRACT_ERRORS.CONTENT_DIGEST_MISMATCH,
          errorMessage: `同幂等身份 ${record.idempotencyKey} 命中不同内容（既有 ${priorDigest.slice(0, 12)}… / 本次 ${record.contentDigest.slice(0, 12)}…）`,
          factId: priorReceipt?.fact_id ?? existing?.fact_id ?? null,
          rootFactId: priorReceipt?.root_fact_id ?? existing?.root_fact_id ?? null,
          revision: priorReceipt?.revision ?? (existing ? Number(existing.revision) : null),
          reasonCode: 'CONTENT_MISMATCH',
          attempts: input.attempts ?? 1,
          correlationId,
          at: input.at,
        })
        receiptIds.push(receiptId)
        results.push({
          externalId: record.externalId,
          externalVersion: record.externalVersion,
          identityKey: record.idempotencyKey,
          result: 'CONFLICT',
          errorCode: CONTRACT_ERRORS.CONTENT_DIGEST_MISMATCH,
          message: `同幂等身份不同内容（既有 ${priorReceipt?.fact_id ?? existing?.fact_id ?? '未知事实'}）`,
          factId: priorReceipt?.fact_id ?? existing?.fact_id ?? null,
          rootFactId: priorReceipt?.root_fact_id ?? existing?.root_fact_id ?? null,
          revision: priorReceipt?.revision ?? (existing ? Number(existing.revision) : null),
          contentDigest: record.contentDigest,
          evidenceRefs: [
            ...(priorReceipt?.fact_id ? [`fact:${priorReceipt.fact_id}`] : existing ? [`fact:${existing.fact_id}`] : []),
            `receipt:${receiptId}`,
          ],
        })
        continue
      }

      // 复用 W7-R01 事实录入（DRAFT + 幂等 + 同事务审计 + 修订链）
      // 并发/串行化冲突（如 SQLite 单连接）：有界重试后仍失败则明确标记，不产生重复事实
      const submitOnce = async (): Promise<FactEntryResult> => this.facts.submit(db, {
        token: input.token,
        at: input.at,
        ...(input.runtime === undefined ? {} : { runtime: input.runtime }),
        fact: {
          equipmentId: record.equipmentId,
          kind: record.kind,
          effectiveFrom: record.effectiveFrom,
          effectiveTo: record.effectiveTo,
          payload: record.payload,
          source: factSourceOf(record.source),
          sourceRef: record.sourceRef,
          reason: `外部集成导入（${record.source} ${record.adapterVersion}）`,
          // correlationId 只进收据（可观测），不进事实内容：否则同内容重投会被误判为"异内容"
          evidenceRefs: [...record.evidenceRefs],
          idempotencyKey: record.idempotencyKey,
        },
      })
      let submitted: FactEntryResult = await submitOnce()
      for (let attempt = 0; attempt < 2 && !submitted.ok; attempt += 1) {
        const message = String(submitted.issues[0]?.message ?? '')
        if (!/database is locked|cannot start a transaction|busy|deadlock|could not serialize/i.test(message)) break
        await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)))
        submitted = await submitOnce()
      }

      const factIdempotencyConflict = !submitted.ok && submitted.issues.some((issue) => issue.code === 'FACT_IDEMPOTENCY_CONFLICT')
      const conflictFact = factIdempotencyConflict
        ? await db.get<{ fact_id: string; root_fact_id: string; revision: number }>(
            'SELECT fact_id, root_fact_id, revision FROM business_fact WHERE idempotency_key = ? ORDER BY revision DESC LIMIT 1',
            [record.idempotencyKey],
          )
        : undefined
      const resultKind: IntegrationImportResult['results'][number]['result'] = submitted.ok
        ? submitted.idempotentReplay
          ? 'IDEMPOTENT_REPLAY'
          : 'IMPORTED'
        : factIdempotencyConflict
          ? 'CONFLICT'
          : 'FAILED'
      const receiptId = await this.recordReceipt(db, {
        ...record,
        identityKey: record.idempotencyKey,
        result: resultKind,
        errorCode: submitted.ok ? null : factIdempotencyConflict ? CONTRACT_ERRORS.CONTENT_DIGEST_MISMATCH : submitted.code,
        errorMessage: submitted.ok ? null : (submitted.issues[0]?.message ?? '导入失败'),
        factId: submitted.fact?.factId ?? conflictFact?.fact_id ?? null,
        rootFactId: submitted.fact?.rootFactId ?? conflictFact?.root_fact_id ?? null,
        revision: submitted.fact?.revision ?? (conflictFact ? Number(conflictFact.revision) : null),
        reasonCode: submitted.ok ? 'IMPORTED_DRAFT' : factIdempotencyConflict ? 'CONTENT_MISMATCH' : (submitted.code ?? 'IMPORT_FAILED'),
        attempts: input.attempts ?? 1,
        correlationId,
        at: input.at,
      })
      receiptIds.push(receiptId)
      results.push({
        externalId: record.externalId,
        externalVersion: record.externalVersion,
        identityKey: record.idempotencyKey,
        result: resultKind,
        errorCode: submitted.ok ? null : factIdempotencyConflict ? CONTRACT_ERRORS.CONTENT_DIGEST_MISMATCH : submitted.code,
        message: submitted.ok ? null : (submitted.issues[0]?.message ?? null),
        factId: submitted.fact?.factId ?? conflictFact?.fact_id ?? null,
        rootFactId: submitted.fact?.rootFactId ?? conflictFact?.root_fact_id ?? null,
        revision: submitted.fact?.revision ?? (conflictFact ? Number(conflictFact.revision) : null),
        contentDigest: record.contentDigest,
        evidenceRefs: [
          `receipt:${receiptId}`,
          ...(submitted.fact ? [`fact:${submitted.fact.factId}`] : conflictFact ? [`fact:${conflictFact.fact_id}`] : []),
        ],
      })
    }

    const hardFailure = results.length > 0 && results.every((entry) => entry.result === 'REJECTED' || entry.result === 'FAILED')
    return {
      ok: !hardFailure,
      code: hardFailure ? 'INTEGRATION_FIELD_INVALID' : null,
      issues: hardFailure
        ? results.map((entry) => ({ code: entry.errorCode ?? 'INTEGRATION_FIELD_INVALID', path: entry.externalId, message: entry.message ?? '' }))
        : [],
      results,
      receiptIds,
      correlationId,
    }
  }

  /* ---------------- 健康 ---------------- */

  async health(
    db: SqlDatabase,
    input: { source: string; token: string; at: number; runtime?: TestGateRuntimeConfig; subjects?: Record<string, string> },
  ): Promise<{
    ok: boolean
    code: IntegrationErrorCode | null
    issues: readonly IntegrationIssue[]
    health: Record<string, unknown> | null
  }> {
    if (!(input.source in SOURCE_PROFILES)) {
      return { ok: false, code: CONTRACT_ERRORS.UNKNOWN_SOURCE as IntegrationErrorCode, issues: [{ code: CONTRACT_ERRORS.UNKNOWN_SOURCE, path: 'source', message: `未知来源 ${input.source}` }], health: null }
    }
    const auth = await this.identity.authenticate(db, { token: input.token, at: input.at, runtime: input.runtime })
    if (!auth.actor) {
      return {
        ok: false,
        code: 'INTEGRATION_AUTH_FAILED',
        issues: auth.issues.map((issue) => ({ code: issue.code, path: issue.path, message: issue.message })),
        health: null,
      }
    }
    const subjects = input.subjects ?? IntegrationService.sourceSubjects()
    const expectedSubject = subjects[input.source]
    if (!expectedSubject) {
      return {
        ok: false,
        code: 'INTEGRATION_SOURCE_DISABLED',
        issues: [{ code: 'INTEGRATION_SOURCE_DISABLED', path: 'source', message: `来源 ${input.source} 未注册主体（未启用）` }],
        health: null,
      }
    }
    if (expectedSubject !== auth.actor.subject) {
      return {
        ok: false,
        code: 'INTEGRATION_SOURCE_FORBIDDEN',
        issues: [{ code: 'INTEGRATION_SOURCE_FORBIDDEN', path: 'subject', message: `主体 ${auth.actor.subject} 未获授权代表来源 ${input.source}` }],
        health: null,
      }
    }
    const counts = await db.all<{ result: string; c: number }>(
      'SELECT result, COUNT(*) AS c FROM integration_ingest_receipt WHERE source = ? GROUP BY result',
      [input.source],
    )
    const last = await db.get<Record<string, unknown>>(
      'SELECT result, error_code, identity_key, fact_id, at_ms, correlation_id FROM integration_ingest_receipt WHERE source = ? ORDER BY at_ms DESC LIMIT 1',
      [input.source],
    )
    const lastRun = await db.get<Record<string, unknown>>(
      'SELECT run_id, at_ms, external_count, summary_digest, actor FROM integration_reconcile_run WHERE source = ? ORDER BY at_ms DESC LIMIT 1',
      [input.source],
    )
    return {
      ok: true,
      code: null,
      issues: [],
      health: {
        source: input.source,
        adapterVersion: (SOURCE_PROFILES as Record<string, { adapterVersion: string }>)[input.source].adapterVersion,
        contractVersion: ADAPTER_CONTRACT_VERSION,
        subject: auth.actor.subject,
        counts: Object.fromEntries(counts.map((row) => [row.result, Number(row.c)])),
        lastReceipt: last
          ? {
              result: String(last.result),
              errorCode: last.error_code == null ? null : String(last.error_code),
              identityKey: String(last.identity_key),
              factId: last.fact_id == null ? null : String(last.fact_id),
              atMs: Number(last.at_ms),
              correlationId: last.correlation_id == null ? null : String(last.correlation_id),
            }
          : null,
        lastReconcile: lastRun
          ? {
              runId: String(lastRun.run_id),
              atMs: Number(lastRun.at_ms),
              externalCount: Number(lastRun.external_count),
              summaryDigest: String(lastRun.summary_digest),
              actor: String(lastRun.actor),
            }
          : null,
      },
    }
  }

  /* ---------------- 对账（只读） ---------------- */

  async reconcile(
    db: SqlDatabase,
    input: {
      source: string
      token: string
      at: number
      records: readonly {
        externalId: string
        externalVersion: string
        equipmentId?: string
        externalKind?: string
        effectiveFrom?: string | number
        effectiveTo?: string | number | null
        unit?: string
        contentDigest?: string
        /** 声明摘要契约（缺省 = external-adapter@1） */
        contentDigestContract?: string
        payload?: Record<string, unknown>
      }[]
      runtime?: TestGateRuntimeConfig
      subjects?: Record<string, string>
      persist?: boolean
    },
  ): Promise<{
    ok: boolean
    code: IntegrationErrorCode | null
    issues: readonly IntegrationIssue[]
    report: {
      source: string
      at: number
      runId: string | null
      externalCount: number
      counts: Record<string, number>
      /** 因对象级授权被安全排除的条数（只计数，不泄露设备/身份/证据） */
      excludedUnauthorized: number
      items: readonly ReconcileClassification[]
      summaryDigest: string
    } | null
  }> {
    const profile = (SOURCE_PROFILES as Record<string, { adapterVersion: string } | undefined>)[input.source]
    if (!profile) {
      return { ok: false, code: CONTRACT_ERRORS.UNKNOWN_SOURCE as IntegrationErrorCode, issues: [{ code: CONTRACT_ERRORS.UNKNOWN_SOURCE, path: 'source', message: `未知来源 ${input.source}` }], report: null }
    }
    const auth = await this.identity.authenticate(db, { token: input.token, at: input.at, runtime: input.runtime })
    if (!auth.actor) {
      return { ok: false, code: 'INTEGRATION_AUTH_FAILED', issues: auth.issues.map((issue) => ({ code: issue.code, path: issue.path, message: issue.message })), report: null }
    }
    /**
     * 对账的授权模型（W4-R01）：
     *  - 需要**已认证主体**；
     *  - 不要求主体必须是该来源登记的服务主体（来源主体可只拥有部分设备读权限）；
     *  - 每条内部事实/收据/证据都必须通过 B3 `fact.read` 的对象级校验，
     *    越权条目被安全排除（只保留计数），因此不会泄露未授权设备信息。
     */
    for (const record of input.records) {
      if (record.equipmentId === undefined) continue
      const decision = await this.identity.authorize(db, { actor: auth.actor, action: 'fact.read', equipmentId: record.equipmentId, at: input.at })
      if (!decision.ok) {
        return {
          ok: false,
          code: 'INTEGRATION_SCOPE_INSUFFICIENT',
          issues: [
            {
              code: 'INTEGRATION_SCOPE_INSUFFICIENT',
              path: record.externalId,
              message: `主体无权读取该外部记录对应的设备（${record.externalId}@${record.externalVersion}）`,
            },
          ],
          report: null,
        }
      }
    }
    /**
     * **对象级读取授权**（W4-R01）：请求里的 `equipmentId` 只是声明，
     * 真正的边界是"数据库里实际匹配到的事实属于哪台设备"。
     * 任何无法确认授权的内部事实/收据/证据都不得出现在报告里（安全排除，只保留计数）。
     */
    const authorized = new Map<string, boolean>()
    const isEquipmentReadable = async (equipmentId: string | null): Promise<boolean> => {
      if (equipmentId === null || equipmentId.length === 0) return false
      const cached = authorized.get(equipmentId)
      if (cached !== undefined) return cached
      const decision = await this.identity.authorize(db, { actor: auth.actor as AuthenticatedActor, action: 'fact.read', equipmentId, at: input.at })
      authorized.set(equipmentId, decision.ok)
      return decision.ok
    }

    const facts = await db.all<{
      fact_id: string
      root_fact_id: string
      revision: number
      idempotency_key: string
      source_ref: string
      content_digest: string
      status: string
      equipment_id: string
      effective_from_ms: number
      replaces_fact_id: string | null
    }>(
      'SELECT fact_id, root_fact_id, revision, idempotency_key, source_ref, content_digest, status, equipment_id, effective_from_ms, replaces_fact_id FROM business_fact WHERE source_ref LIKE ? ORDER BY root_fact_id, revision',
      [`ext:${input.source}:%`],
    )
    const receipts = await db.all<{ identity_key: string; content_digest: string; fact_id: string | null; revision: number | null; external_id: string; external_version: string }>(
      `SELECT identity_key, content_digest, fact_id, revision, external_id, external_version
         FROM integration_ingest_receipt
        WHERE source = ? AND result IN ('IMPORTED','IDEMPOTENT_REPLAY')
        ORDER BY at_ms ASC`,
      [input.source],
    )
    const receiptByIdentity = new Map<string, (typeof receipts)[number]>()
    for (const receipt of receipts) receiptByIdentity.set(receipt.identity_key, receipt)
    // 外部身份以 source_ref 为准（`ext:<source>:<id>@<version>`）：
    // 确认/修订会追加 revision 且幂等键随内容变化，因此不能按 idempotency_key 归组。
    const byIdentity = new Map<string, typeof facts>()
    for (const fact of facts) {
      const list = byIdentity.get(fact.source_ref) ?? []
      list.push(fact)
      byIdentity.set(fact.source_ref, list)
    }

    const items: ReconcileClassification[] = []
    const seenIdentities = new Set<string>()
    let excludedUnauthorized = 0
    for (const record of input.records) {
      const identityKey = identityKeyOf({ source: input.source, externalId: record.externalId, externalVersion: record.externalVersion })
      seenIdentities.add(identityKey)
      const matched = byIdentity.get(identityKey) ?? []
      const head = matched[matched.length - 1]
      /**
       * 摘要口径（W4-R01）：与导入同一 Adapter 归一化 + canonical
       *  - 显式 `contentDigest`：先校验格式与契约，再作为"外部声明摘要"；
       *  - 仅 payload：按 Adapter 归一化计算；字段不足 → 不可比较（不误判为差异）。
       */
      let externalDigest: string | null = null
      let digestUncomparable: string | null = null
      if (record.contentDigest !== undefined) {
        const valid = validateProvidedDigest(record.contentDigest, record.contentDigestContract)
        if (!valid.ok) {
          return {
            ok: false,
            code: 'INTEGRATION_FIELD_INVALID',
            issues: [{ code: valid.code, path: `${record.externalId}.contentDigest`, message: valid.message }],
            report: null,
          }
        }
        externalDigest = record.contentDigest.toLowerCase()
      } else if (record.payload !== undefined) {
        const computed = externalContentDigestOf(input.source, {
          externalId: record.externalId,
          externalVersion: record.externalVersion,
          ...(record.externalKind === undefined ? {} : { externalKind: record.externalKind }),
          ...(record.equipmentId === undefined ? {} : { equipmentId: record.equipmentId }),
          ...(record.effectiveFrom === undefined ? {} : { effectiveFrom: record.effectiveFrom }),
          ...(record.effectiveTo === undefined ? {} : { effectiveTo: record.effectiveTo }),
          ...(record.unit === undefined ? {} : { unit: record.unit }),
          payload: record.payload,
        })
        if (computed.ok) externalDigest = computed.digest
        else digestUncomparable = computed.message
      }
      if (!head) {
        items.push({
          reasonCode: 'EXTERNAL_ONLY',
          externalId: record.externalId,
          externalVersion: record.externalVersion,
          identityKey,
          equipmentId: record.equipmentId ?? null,
          internalFactId: null,
          internalRevision: null,
          internalStatus: null,
          internalDigest: null,
          externalDigest,
          evidenceRefs: [`external:${record.externalId}@${record.externalVersion}`],
          message: '外部有、内部缺：尚未导入（或已导入但事实被拒绝/回滚）',
        })
        continue
      }
      const revised = matched.length > 1
      const reasonCode: ReconcileClassification['reasonCode'] =
        head.status === 'DRAFT'
          ? 'PENDING_CONFIRMATION'
          : head.status === 'CONFIRMED'
            ? revised
              ? 'REVISED'
              : 'CONFIRMED'
            : head.status === 'REJECTED'
              ? 'REJECTED'
              : 'CONFIRMED'
      // 内部事实所属设备必须可读；不可读 → 安全排除（不泄露身份/设备/摘要/证据）
      if (!(await isEquipmentReadable(head.equipment_id))) {
        excludedUnauthorized += 1
        seenIdentities.add(identityKey)
        continue
      }
      const receipt = receiptByIdentity.get(identityKey)
      const internalDigest = receipt?.content_digest ?? null
      if (externalDigest !== null && internalDigest !== null && internalDigest !== externalDigest) {
        items.push({
          reasonCode: 'CONTENT_MISMATCH',
          externalId: record.externalId,
          externalVersion: record.externalVersion,
          identityKey,
          equipmentId: head.equipment_id,
          internalFactId: head.fact_id,
          internalRevision: Number(head.revision),
          internalStatus: head.status,
          internalDigest,
          externalDigest,
          evidenceRefs: [
            `fact:${head.fact_id}`,
            ...(receipt ? [`receipt:${identityKey}`] : []),
            `identity:${identityKey}`,
          ],
          message: `同身份内容不一致（内部导入摘要 ${internalDigest.slice(0, 12)}… / 外部 ${externalDigest.slice(0, 12)}…）：需人工核对，系统不自动覆盖`,
        })
        continue
      }
      if (digestUncomparable !== null) {
        items.push({
          reasonCode: 'UNCOMPARABLE',
          externalId: record.externalId,
          externalVersion: record.externalVersion,
          identityKey,
          equipmentId: head.equipment_id,
          internalFactId: head.fact_id,
          internalRevision: Number(head.revision),
          internalStatus: head.status,
          internalDigest,
          externalDigest: null,
          evidenceRefs: [`fact:${head.fact_id}`],
          message: `内容不可比较（${digestUncomparable}）：未计算摘要差异，需补充字段后重试`,
        })
        continue
      }
      items.push({
        reasonCode,
        externalId: record.externalId,
        externalVersion: record.externalVersion,
        identityKey,
        equipmentId: head.equipment_id,
        internalFactId: head.fact_id,
        internalRevision: Number(head.revision),
        internalStatus: head.status,
        internalDigest,
        externalDigest,
        evidenceRefs: [`fact:${head.fact_id}`, ...(receipt ? [`receipt:${identityKey}`] : []), ...(revised ? [`root:${head.root_fact_id}`] : [])],
        message:
          reasonCode === 'PENDING_CONFIRMATION'
            ? '外部资料已导入为 DRAFT，等待独立主体确认（未参与正式评价）'
            : reasonCode === 'REVISED'
              ? '已导入并存在修订链（历史版本保留）'
              : reasonCode === 'REJECTED'
                ? '内部事实已被拒绝（不覆盖外部资料，仅报告差异）'
                : '内部与外部一致（已确认）',
      })
    }
    // 内部有、外部缺（该来源在内部存在但本次外部清单未提供）
    for (const [identityKey, list] of byIdentity.entries()) {
      if (seenIdentities.has(identityKey)) continue
      const head = list[list.length - 1]
      if (!(await isEquipmentReadable(head.equipment_id))) {
        excludedUnauthorized += 1
        continue
      }
      items.push({
        reasonCode: 'INTERNAL_ONLY',
        externalId: identityKey.split(':')[2]?.split('@')[0] ?? '',
        externalVersion: identityKey.split('@')[1] ?? '',
        identityKey,
        equipmentId: head.equipment_id,
        internalFactId: head.fact_id,
        internalRevision: Number(head.revision),
        internalStatus: head.status,
        internalDigest: receiptByIdentity.get(identityKey)?.content_digest ?? null,
        externalDigest: null,
        evidenceRefs: [`fact:${head.fact_id}`, `identity:${identityKey}`],
        message: '内部有、外部缺：本次外部清单未包含该记录（不删除内部事实，仅报告）',
      })
    }
    // 无法可靠匹配：外部记录缺少设备映射
    for (const record of input.records) {
      if (record.equipmentId !== undefined) continue
      const identityKey = identityKeyOf({ source: input.source, externalId: record.externalId, externalVersion: record.externalVersion })
      if (!items.some((item) => item.identityKey === identityKey && item.reasonCode === 'EXTERNAL_ONLY')) continue
      items.push({
        reasonCode: 'UNMATCHED',
        externalId: record.externalId,
        externalVersion: record.externalVersion,
        identityKey,
        equipmentId: null,
        internalFactId: null,
        internalRevision: null,
        internalStatus: null,
        internalDigest: null,
        externalDigest: null,
        evidenceRefs: [`external:${record.externalId}@${record.externalVersion}`],
        message: '外部记录缺少设备映射，无法可靠匹配到内部事实',
      })
    }

    const counts: Record<string, number> = {}
    for (const item of items) counts[item.reasonCode] = (counts[item.reasonCode] ?? 0) + 1
    const summaryDigest = sha256Hex(
      canonicalStringify({
        source: input.source,
        at: input.at,
        counts,
        excludedUnauthorized,
        items: items.map((item) => [item.identityKey, item.reasonCode, item.internalDigest, item.externalDigest]),
      }),
    )
    let runId: string | null = null
    if (input.persist !== false) {
      runId = newId('recon')
      await db.run(
        `INSERT INTO integration_reconcile_run (run_id, source, at_ms, external_count, summary_json, summary_digest, actor)
         VALUES (?,?,?,?,?,?,?)`,
        [runId, input.source, input.at, input.records.length, JSON.stringify({ counts, excludedUnauthorized, items }), summaryDigest, auth.actor.subject],
      )
    }
    return {
      ok: true,
      code: null,
      issues: [],
      report: {
        source: input.source,
        at: input.at,
        runId,
        externalCount: input.records.length,
        counts,
        excludedUnauthorized,
        items,
        summaryDigest,
      },
    }
  }

  /* ---------------- 收据 ---------------- */

  private async recordReceipt(
    db: SqlDatabase,
    input: {
      source: string
      adapterVersion: string
      externalId: string
      externalVersion: string
      externalKind: string
      equipmentId: string
      contentDigest: string
      identityKey: string
      result: 'IMPORTED' | 'IDEMPOTENT_REPLAY' | 'CONFLICT' | 'REJECTED' | 'FAILED'
      errorCode: string | null
      errorMessage: string | null
      factId: string | null
      rootFactId: string | null
      revision: number | null
      reasonCode: string
      evidenceRefs: readonly string[]
      attempts: number
      correlationId: string
      at: number
    },
  ): Promise<string> {
    const receiptId = newId('ir')
    await db.run(
      `INSERT INTO integration_ingest_receipt (
         receipt_id, source, adapter_version, external_id, external_version, external_kind, equipment_id,
         content_digest, identity_key, result, error_code, error_message, fact_id, root_fact_id, revision,
         reason_code, evidence_refs, attempts, correlation_id, at_ms)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        receiptId,
        input.source,
        input.adapterVersion,
        input.externalId,
        input.externalVersion,
        input.externalKind,
        input.equipmentId,
        input.contentDigest,
        input.identityKey,
        input.result,
        input.errorCode,
        input.errorMessage,
        input.factId,
        input.rootFactId,
        input.revision,
        input.reasonCode,
        JSON.stringify(input.evidenceRefs),
        input.attempts,
        input.correlationId,
        input.at,
      ],
    )
    return receiptId
  }
}

export type { AuthenticatedActor }
