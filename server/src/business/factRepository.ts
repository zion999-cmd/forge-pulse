/**
 * P010 W5-B2 · BusinessFact Repository（真实数据库追加式修订链）
 *
 * 设计依据：docs/architecture/p010-business-service.md §2.2/§2.3/§3.2/§3.3/§4.1（W5-A 冻结设计）
 *
 * 硬约束（本文件必须始终满足）：
 *  - **只 INSERT**：事实行永不 UPDATE/DELETE；被取代关系写 `business_fact_supersession`（元数据）；
 *  - 新 revision 用**新 factId** + `replaces_fact_id` 指向前一事实；
 *  - 幂等键唯一：同键同内容 → 幂等返回既有事实；同键异内容 → `FACT_IDEMPOTENCY_CONFLICT`；
 *  - `expectedRevision` CAS：校验 root/当前 revision/前驱 factId/单调 +1；**数据库 PK/UNIQUE 是最终并发保护**
 *    （读只用于给出精确错误码，绝不作为并发正确性依据）；
 *  - 同一前驱只能被一个后继取代（可空 UNIQUE `replaces_fact_id`）→ 分叉必须拒绝；
 *  - PG/SQLite **共用同一领域判定**（本文件的判定与 SQL 形状完全一致，无方言分支的业务逻辑）；
 *  - 写入前统一 `validateFactEnvelope()` + `canonicalStringify()` + `factContentDigest()`，
 *    **禁止** SQLite TEXT 接收未经业务验证的 payload；
 *  - 读回必须重算内容摘要并复核 Envelope，异常时**不得静默返回可信事实**；
 *  - 事务由**调用方**控制：本模块所有方法接受 `SqlDatabase`（可为事务执行器），
 *    **绝不在内部 COMMIT**（`withFactTransaction()` 只是显式的事务包装，供调用方使用）。
 */

import { createHash } from 'node:crypto'
import type { SqlDatabase } from '../db/database'
import { canonicalStringify } from '../../../src/models/process/canonical'
import {
  factContentDigest,
  validateFactEnvelope,
  type BusinessFactEnvelope,
  type DigestProvider,
  type FactKind,
  type FactStatus,
} from '../../../src/models/operations'

/* ------------------------------------------------------------------ */
/* 错误码（W5-A §4.5；均已在 ERROR_CATALOG 声明 retryable/affectsData/needsHuman） */
/* ------------------------------------------------------------------ */

export type FactStoreErrorCode =
  | 'FACT_INVALID'
  | 'FACT_NOT_FOUND'
  | 'FACT_IDEMPOTENCY_CONFLICT'
  | 'FACT_REVISION_CONFLICT'
  | 'FACT_FORK_REJECTED'
  | 'FACT_ID_REUSED'
  | 'FACT_PREVIOUS_NOT_FOUND'
  | 'FACT_CHAIN_IDENTITY_MISMATCH'
  | 'FACT_CONTENT_TAMPERED'
  | 'FACT_SUPERSESSION_MISSING'

/** 写入口误用（编程错误，直接抛错而非返回 ok=false） */
export class FactWriteContractError extends Error {
  readonly code: 'FACT_WRITE_REQUIRES_TRANSACTION'
  constructor(message: string) {
    super(message)
    this.name = 'FactWriteContractError'
    this.code = 'FACT_WRITE_REQUIRES_TRANSACTION'
  }
}

/**
 * **写后完整性故障（F04）**：业务 SQL 已产生写入之后发现回读缺失/内容不一致时必须抛出，
 * 让 `withFactTransaction()` 整体回滚。**绝不允许**用 `return ok:false` 正常结束事务
 * （那会导致"事实已落库但调用方被告知失败"的半提交）。
 */
export class FactIntegrityError extends Error {
  readonly code: 'FACT_WRITE_INTEGRITY_FAILED'
  readonly issues: readonly FactStoreIssue[]
  constructor(message: string, issues: readonly FactStoreIssue[] = []) {
    super(message)
    this.name = 'FactIntegrityError'
    this.code = 'FACT_WRITE_INTEGRITY_FAILED'
    this.issues = issues
  }
}

export interface FactStoreIssue {
  code: FactStoreErrorCode
  path: string
  message: string
}

/* ------------------------------------------------------------------ */
/* 结果类型                                                            */
/* ------------------------------------------------------------------ */

export interface FactWriteResult {
  ok: boolean
  fact: BusinessFactEnvelope | null
  /** 同幂等键同内容重投（未新增行） */
  idempotentReplay: boolean
  rootFactId: string | null
  revision: number | null
  /** 本次修订取代的前一事实（新建时为 null） */
  supersededFactId: string | null
  issues: readonly FactStoreIssue[]
}

export interface FactHistoryEntry {
  fact: BusinessFactEnvelope
  /** 链根（`business_fact.root_fact_id`）——修订链聚合与展示用；不改变不可变修订规则 */
  rootFactId: string
  contentDigest: string
  /** 被取代关系（来自 business_fact_supersession；未取代为 null） */
  supersededByRevision: number | null
  supersededByFactId: string | null
  appliedAt: number
}

export interface FactReadResult {
  ok: boolean
  fact: BusinessFactEnvelope | null
  contentDigest: string | null
  rootFactId: string | null
  issues: readonly FactStoreIssue[]
}

export interface FactFilter {
  equipmentId: string
  /** 显式时间区间（半开），与设计 §9「所有读请求显式时间区间」一致 */
  window: { from: number; to: number }
  kind?: FactKind
  status?: FactStatus
  limit?: number
}

/* ------------------------------------------------------------------ */
/* 行结构（DB → 领域）                                                 */
/* ------------------------------------------------------------------ */

interface FactRow {
  root_fact_id: string
  revision: number
  fact_id: string
  kind: string
  equipment_id: string
  effective_from_ms: number
  effective_to_ms: number | null
  payload_json: unknown
  source: string
  source_ref: string
  recorded_at_ms: number
  recorded_by: string
  confirmed_at_ms: number | null
  confirmed_by: string | null
  status: string
  replaces_fact_id: string | null
  reason: string
  evidence_refs: string
  idempotency_key: string
  content_digest: string
  applied_at_ms: number
}

const FACT_SELECT = `SELECT root_fact_id, revision, fact_id, kind, equipment_id, effective_from_ms, effective_to_ms,
  payload_json, source, source_ref, recorded_at_ms, recorded_by, confirmed_at_ms, confirmed_by, status,
  replaces_fact_id, reason, evidence_refs, idempotency_key, content_digest, applied_at_ms FROM business_fact`

const FACT_COLUMNS = [
  'root_fact_id',
  'revision',
  'fact_id',
  'kind',
  'equipment_id',
  'effective_from_ms',
  'effective_to_ms',
  'payload_json',
  'source',
  'source_ref',
  'recorded_at_ms',
  'recorded_by',
  'confirmed_at_ms',
  'confirmed_by',
  'status',
  'replaces_fact_id',
  'reason',
  'evidence_refs',
  'idempotency_key',
  'content_digest',
  'applied_at_ms',
] as const

const parseJson = (value: unknown): unknown => (typeof value === 'string' ? JSON.parse(value) : value)

/** 行 → 领域事实（payload/evidence 反序列化；不在此处判定完整性） */
function rowToEnvelope(row: FactRow): BusinessFactEnvelope {
  const evidence = parseJson(row.evidence_refs)
  return {
    factId: row.fact_id,
    kind: row.kind as FactKind,
    equipmentId: row.equipment_id,
    effectiveFrom: Number(row.effective_from_ms),
    effectiveTo: row.effective_to_ms === null ? null : Number(row.effective_to_ms),
    payload: parseJson(row.payload_json) as Record<string, unknown>,
    source: row.source as BusinessFactEnvelope['source'],
    sourceRef: row.source_ref,
    recordedAt: Number(row.recorded_at_ms),
    recordedBy: row.recorded_by,
    confirmedAt: row.confirmed_at_ms === null ? null : Number(row.confirmed_at_ms),
    confirmedBy: row.confirmed_by,
    status: row.status as FactStatus,
    revision: Number(row.revision),
    replacesFactId: row.replaces_fact_id,
    reason: row.reason,
    evidenceRefs: (Array.isArray(evidence) ? evidence : []).map(String),
    idempotencyKey: row.idempotency_key,
  }
}

/* ------------------------------------------------------------------ */
/* 事务包装（显式；供调用方把事实 + supersession + 审计放进同一事务）    */
/* ------------------------------------------------------------------ */

/**
 * **受控事务句柄**（F03）。
 *
 * 事实写入**只能**通过本函数创建的句柄执行：
 *  - 类型层：`submit()` 只接受 `FactTransaction`，普通 `SqlDatabase` 传不进去；
 *  - 运行层：句柄带不可伪造的 brand（Symbol，模块私有）+ 结算状态，跨事务复用/事务结束后使用会被拒绝。
 *
 * `fn` 内可依次执行事实插入、supersession、**后续审计（B4）** 等，全部同事务提交/回滚；
 * Repository 自身绝不 COMMIT，也绝不吞异常。
 */
const FACT_TX_BRAND: unique symbol = Symbol('forgepulse.business.fact-tx')

export interface FactTransaction {
  readonly [FACT_TX_BRAND]: true
  /** 事务执行器（所有 SQL 必须走它，保证同一连接/同一事务） */
  readonly db: SqlDatabase
}

interface FactTxState {
  settled: boolean
}

const factTxStates = new WeakMap<FactTransaction, FactTxState>()

export function assertControlledTransaction(tx: FactTransaction): void {
  if (typeof tx !== 'object' || tx === null || (tx as { [FACT_TX_BRAND]?: unknown })[FACT_TX_BRAND] !== true) {
    throw new FactWriteContractError(
      '事实写入必须在受控事务内执行：请使用 withFactTransaction(db, tx => repo.submit(tx, …))（禁止直接传 SqlDatabase）',
    )
  }
  const state = factTxStates.get(tx)
  if (!state) throw new FactWriteContractError('事务句柄不属于本模块（禁止伪造/跨模块复用）')
  if (state.settled) throw new FactWriteContractError('事务句柄已结算（提交或回滚后不可复用）')
}

/**
 * 显式事务边界 + 受控句柄。
 * `wrapExecutor` 仅供**故障注入测试**（在事实写入后、supersession 写入前制造失败），生产调用不得使用。
 */
export async function withFactTransaction<T>(
  db: SqlDatabase,
  fn: (tx: FactTransaction) => Promise<T>,
  options: { wrapExecutor?: (exec: SqlDatabase) => SqlDatabase } = {},
): Promise<T> {
  return db.transaction(async (exec) => {
    const handle: FactTransaction = Object.freeze({
      [FACT_TX_BRAND]: true as const,
      db: options.wrapExecutor ? options.wrapExecutor(exec) : exec,
    })
    const state: FactTxState = { settled: false }
    factTxStates.set(handle, state)
    try {
      const result = await fn(handle)
      state.settled = true
      return result
    } catch (err) {
      state.settled = true // 事务已回滚；句柄不可复用
      throw err
    }
  })
}

/* ------------------------------------------------------------------ */
/* Repository                                                          */
/* ------------------------------------------------------------------ */

export class BusinessFactRepository {
  private readonly digest: DigestProvider

  constructor(digest: DigestProvider) {
    this.digest = digest
  }

  /* ---------------- 写入：提交 / 修订 ---------------- */

  /**
   * 提交事实（新增 `revision=1` 或追加修订 `revision>1`）。
   *
   * `expectedRevision`：修订时声明的"前驱应为当前链尾 revision"；**仅用于精确报错**，
   * 并发正确性由 `PK(root_fact_id,revision)` / `UNIQUE(fact_id)` / 可空 `UNIQUE(replaces_fact_id)` 保证。
   */
  async submit(
    tx: FactTransaction,
    input: { fact: BusinessFactEnvelope; expectedRevision?: number; appliedAt?: number },
  ): Promise<FactWriteResult> {
    // F03：未受控入口直接抛错（不得"看起来成功"或半写）
    assertControlledTransaction(tx)
    const exec = tx.db
    const issues: FactStoreIssue[] = []
    const fail = (code: FactStoreErrorCode, path: string, message: string): FactWriteResult => {
      issues.push({ code, path, message })
      return { ok: false, fact: null, idempotentReplay: false, rootFactId: null, revision: null, supersededFactId: null, issues }
    }

    // 1) Envelope 业务校验（W1 契约；14 类错误码）
    const validation = validateFactEnvelope(input.fact)
    if (!validation.ok) {
      for (const issue of validation.issues) fail('FACT_INVALID', issue.path, `${issue.code}: ${issue.message}`)
      return { ok: false, fact: null, idempotentReplay: false, rootFactId: null, revision: null, supersededFactId: null, issues }
    }

    // 2) payload 必须可规范化序列化（SQLite TEXT 不得接收未经业务验证的载荷）
    let payloadCanonical: string
    try {
      payloadCanonical = canonicalStringify(input.fact.payload)
    } catch (err) {
      return fail('FACT_INVALID', 'payload', `payload 无法规范化序列化：${String((err as Error).message ?? err)}`)
    }

    // 3) 内容摘要（写入即固化）
    const contentDigest = factContentDigest(input.fact, this.digest)
    const appliedAt = input.appliedAt ?? input.fact.recordedAt
    const evidenceJson = JSON.stringify([...input.fact.evidenceRefs])

    // 4) 幂等键：同键同内容 → 幂等；同键异内容 → 冲突
    const existingByKey = await this.findRowBy(db => this.selectByKey(db, input.fact.idempotencyKey), exec)
    if (existingByKey) {
      if (existingByKey.content_digest === contentDigest) {
        const replay = await this.verifyRow(exec, existingByKey)
        if (!replay.ok) return { ok: false, fact: null, idempotentReplay: false, rootFactId: null, revision: null, supersededFactId: null, issues: replay.issues }
        return {
          ok: true,
          fact: replay.fact,
          idempotentReplay: true,
          rootFactId: existingByKey.root_fact_id,
          revision: Number(existingByKey.revision),
          supersededFactId: null,
          issues: [],
        }
      }
      return fail(
        'FACT_IDEMPOTENCY_CONFLICT',
        'idempotencyKey',
        `幂等键 ${input.fact.idempotencyKey} 已用于不同内容（既有摘要 ${existingByKey.content_digest.slice(0, 12)}…）`,
      )
    }

    // 5) 修订链身份校验（root / 前驱 / 单调 +1 / expectedRevision）
    let rootFactId = input.fact.factId
    let supersededPrevious: FactRow | null = null
    if (input.fact.revision > 1) {
      const previousFactId = input.fact.replacesFactId as string
      const previous = await this.findRowBy(db => this.selectByFactId(db, previousFactId), exec)
      if (!previous) return fail('FACT_PREVIOUS_NOT_FOUND', 'replacesFactId', `前驱事实 ${previousFactId} 不存在`)
      rootFactId = previous.root_fact_id
      const head = await this.selectChainHead(exec, rootFactId)
      if (!head || head.fact_id !== previousFactId) {
        return fail(
          'FACT_REVISION_CONFLICT',
          'replacesFactId',
          `前驱 ${previousFactId} 不是链 ${rootFactId} 的当前版本（当前为 ${head?.fact_id ?? '(空)'} r${String(head?.revision ?? '-')}）`,
        )
      }
      if (input.expectedRevision !== undefined && input.expectedRevision !== Number(previous.revision)) {
        return fail(
          'FACT_REVISION_CONFLICT',
          'expectedRevision',
          `期望 revision=${input.expectedRevision}，当前链尾为 ${Number(previous.revision)}`,
        )
      }
      if (Number(input.fact.revision) !== Number(previous.revision) + 1) {
        return fail(
          'FACT_REVISION_CONFLICT',
          'revision',
          `新 revision 必须为 ${Number(previous.revision) + 1}，收到 ${Number(input.fact.revision)}（禁止跳号）`,
        )
      }
      // F02：同一 root 链的 revision 不得改变设备或事实类型（禁止借 replacesFactId 占有他设备链）
      if (previous.equipment_id !== input.fact.equipmentId) {
        return fail(
          'FACT_CHAIN_IDENTITY_MISMATCH',
          'equipmentId',
          `修订不得改变设备：链 ${rootFactId} 属于 ${previous.equipment_id}，收到 ${input.fact.equipmentId}（如需他设备事实请新建独立链）`,
        )
      }
      if (previous.kind !== input.fact.kind) {
        return fail(
          'FACT_CHAIN_IDENTITY_MISMATCH',
          'kind',
          `修订不得改变事实类型：链 ${rootFactId} 为 ${previous.kind}，收到 ${input.fact.kind}`,
        )
      }
      supersededPrevious = previous
    } else if (input.expectedRevision !== undefined && input.expectedRevision !== 1) {
      return fail('FACT_REVISION_CONFLICT', 'expectedRevision', `新增事实的 expectedRevision 必须为 1，收到 ${input.expectedRevision}`)
    }

    // 6) 插入（不使用显式冲突目标：由数据库唯一约束做最终保护，失败后回读精确归类）
    // ── 分界点：`inserted === false` 之前的所有失败都属于"未产生写入的业务拒绝"（返回 ok:false 安全）；
    //    一旦插入成功（inserted === true），后续任何失败都必须抛出 FactIntegrityError 以整体回滚。
    const inserted = await this.insertRow(exec, {
      rootFactId,
      fact: input.fact,
      contentDigest,
      payloadJson: payloadCanonical,
      evidenceJson,
      appliedAt,
    })
    if (!inserted) {
      const byKey = await this.selectByKey(exec, input.fact.idempotencyKey)
      if (byKey) {
        if (byKey.content_digest === contentDigest) {
          const replay = await this.verifyRow(exec, byKey)
          if (!replay.ok) return { ok: false, fact: null, idempotentReplay: false, rootFactId: null, revision: null, supersededFactId: null, issues: replay.issues }
          return {
            ok: true,
            fact: replay.fact,
            idempotentReplay: true,
            rootFactId: byKey.root_fact_id,
            revision: Number(byKey.revision),
            supersededFactId: null,
            issues: [],
          }
        }
        return fail('FACT_IDEMPOTENCY_CONFLICT', 'idempotencyKey', `并发下幂等键 ${input.fact.idempotencyKey} 命中不同内容`)
      }
      const byFactId = await this.selectByFactId(exec, input.fact.factId)
      if (byFactId) return fail('FACT_ID_REUSED', 'factId', `事实 ID ${input.fact.factId} 已被使用（修订必须新 factId）`)
      if (input.fact.revision > 1) {
        const claimed = await this.selectByReplaces(exec, input.fact.replacesFactId as string)
        if (claimed) {
          return fail(
            'FACT_FORK_REJECTED',
            'replacesFactId',
            `前驱 ${input.fact.replacesFactId} 已被 ${claimed.fact_id}（r${Number(claimed.revision)}）取代，禁止分叉`,
          )
        }
      }
      const slot = await this.selectByRootRevision(exec, rootFactId, Number(input.fact.revision))
      if (slot) {
        return fail('FACT_REVISION_CONFLICT', 'revision', `链 ${rootFactId} 的 revision ${Number(input.fact.revision)} 已存在（${slot.fact_id}）`)
      }
      return fail('FACT_REVISION_CONFLICT', 'revision', '插入被数据库约束拒绝（未归类冲突）')
    }

    // 7) supersession 元数据（与事实同事务；不改写历史行）
    if (supersededPrevious) {
      await exec.run(
        'INSERT INTO business_fact_supersession (fact_id, superseded_by_revision, superseded_by_fact_id, superseded_at_ms) VALUES (?,?,?,?)',
        [supersededPrevious.fact_id, Number(input.fact.revision), input.fact.factId, appliedAt],
      )
    }

    // F04：**写入已发生**。此后任何完整性异常都必须抛出（触发整体回滚），不得返回 ok:false
    const stored = await this.selectByFactId(exec, input.fact.factId)
    if (!stored) {
      throw new FactIntegrityError(`写入后回读缺失：factId ${input.fact.factId} 未查到（事务必须回滚）`, [
        { code: 'FACT_CONTENT_TAMPERED', path: 'factId', message: '写入后回读缺失' },
      ])
    }
    const verified = await this.verifyRow(exec, stored)
    if (!verified.ok) {
      throw new FactIntegrityError(
        `写入后内容校验失败：${verified.issues.map((issue) => `${issue.code}@${issue.path}`).join(',')}（事务必须回滚）`,
        verified.issues,
      )
    }
    return {
      ok: true,
      fact: verified.fact,
      idempotentReplay: false,
      rootFactId,
      revision: Number(input.fact.revision),
      supersededFactId: supersededPrevious?.fact_id ?? null,
      issues: [],
    }
  }

  /* ---------------- 写入辅助（全部经 exec，绝不 COMMIT） ---------------- */

  private async findRowBy(loader: (db: SqlDatabase) => Promise<FactRow | undefined>, exec: SqlDatabase): Promise<FactRow | null> {
    return (await loader(exec)) ?? null
  }

  private selectByKey(db: SqlDatabase, key: string): Promise<FactRow | undefined> {
    return db.get<FactRow>(`${FACT_SELECT} WHERE idempotency_key = ?`, [key])
  }

  private selectByFactId(db: SqlDatabase, factId: string): Promise<FactRow | undefined> {
    return db.get<FactRow>(`${FACT_SELECT} WHERE fact_id = ?`, [factId])
  }

  private selectByReplaces(db: SqlDatabase, replacesFactId: string): Promise<FactRow | undefined> {
    return db.get<FactRow>(`${FACT_SELECT} WHERE replaces_fact_id = ?`, [replacesFactId])
  }

  private selectByRootRevision(db: SqlDatabase, rootFactId: string, revision: number): Promise<FactRow | undefined> {
    return db.get<FactRow>(`${FACT_SELECT} WHERE root_fact_id = ? AND revision = ?`, [rootFactId, revision])
  }

  private selectChainHead(db: SqlDatabase, rootFactId: string): Promise<FactRow | undefined> {
    return db.get<FactRow>(`${FACT_SELECT} WHERE root_fact_id = ? ORDER BY revision DESC LIMIT 1`, [rootFactId])
  }

  private async insertRow(
    exec: SqlDatabase,
    input: {
      rootFactId: string
      fact: BusinessFactEnvelope
      contentDigest: string
      payloadJson: string
      evidenceJson: string
      appliedAt: number
    },
  ): Promise<boolean> {
    const fact = input.fact
    const result = await exec.run(
      `INSERT INTO business_fact (${FACT_COLUMNS.join(',')})
       VALUES (${FACT_COLUMNS.map(() => '?').join(',')})
       ON CONFLICT DO NOTHING`,
      [
        input.rootFactId,
        fact.revision,
        fact.factId,
        fact.kind,
        fact.equipmentId,
        fact.effectiveFrom,
        fact.effectiveTo,
        input.payloadJson,
        fact.source,
        fact.sourceRef,
        fact.recordedAt,
        fact.recordedBy,
        fact.confirmedAt,
        fact.confirmedBy,
        fact.status,
        fact.replacesFactId,
        fact.reason,
        input.evidenceJson,
        fact.idempotencyKey,
        input.contentDigest,
        input.appliedAt,
      ],
    )
    return result.changes > 0
  }

  /* ---------------- 读回校验（不静默信任） ---------------- */

  private async verifyRow(_db: SqlDatabase, row: FactRow): Promise<FactReadResult> {
    let envelope: BusinessFactEnvelope
    try {
      envelope = rowToEnvelope(row)
    } catch (err) {
      return {
        ok: false,
        fact: null,
        contentDigest: null,
        rootFactId: row.root_fact_id,
        issues: [{ code: 'FACT_CONTENT_TAMPERED', path: 'payload', message: `行内容无法反序列化：${String((err as Error).message ?? err)}` }],
      }
    }
    const validation = validateFactEnvelope(envelope)
    const recomputed = factContentDigest(envelope, this.digest)
    const issues: FactStoreIssue[] = []
    if (recomputed !== row.content_digest) {
      issues.push({
        code: 'FACT_CONTENT_TAMPERED',
        path: 'contentDigest',
        message: `内容摘要不一致（存储 ${row.content_digest.slice(0, 12)}… / 重算 ${recomputed.slice(0, 12)}…）`,
      })
    }
    if (!validation.ok) {
      for (const issue of validation.issues) {
        issues.push({ code: 'FACT_CONTENT_TAMPERED', path: issue.path, message: `${issue.code}: ${issue.message}` })
      }
    }
    if (issues.length > 0) {
      return { ok: false, fact: null, contentDigest: null, rootFactId: row.root_fact_id, issues }
    }
    return { ok: true, fact: envelope, contentDigest: recomputed, rootFactId: row.root_fact_id, issues: [] }
  }

  /* ---------------- 确认目标解析（F03/F04，供 B3 确认/拒绝使用） ---------------- */

  /**
   * **只读按幂等键读取（W7-R02）**：供业务录入判断"同键是否已有事实"。
   *
   * 只做读取与完整性校验（fail-closed），不参与写入判定；B2 内部写入仍以
   * `UNIQUE(idempotency_key)` + 内容摘要比较为准（冻结规则未改）。
   */
  async readByIdempotencyKey(
    db: SqlDatabase,
    idempotencyKey: string,
  ): Promise<{ ok: boolean; fact: BusinessFactEnvelope | null; contentDigest: string | null; rootFactId: string | null; issues: readonly FactStoreIssue[] }> {
    const row = await this.selectByKey(db, idempotencyKey)
    if (!row) return { ok: true, fact: null, contentDigest: null, rootFactId: null, issues: [] }
    const verified = await this.verifyRow(db, row)
    if (!verified.ok || verified.fact === null) {
      return { ok: false, fact: null, contentDigest: null, rootFactId: row.root_fact_id, issues: verified.issues }
    }
    return { ok: true, fact: verified.fact, contentDigest: verified.contentDigest, rootFactId: verified.rootFactId, issues: [] }
  }

  /**
   * **只读单版本读取（W5-C Replay）**：按 `(factId, revision)` 精确读取并做完整性校验。
   *
   * 用途：R-C1 原始重放必须按**历史版本**恢复受检集合（不得用链尾冒充），
   * 因此不能用"链尾解析"接口。读取为单条 SQL，不写库。
   */
  async readRevision(
    db: SqlDatabase,
    input: { factId: string; revision: number },
  ): Promise<{ ok: boolean; fact: BusinessFactEnvelope | null; contentDigest: string | null; issues: readonly FactStoreIssue[] }> {
    const row = await db.get<FactRow>(`${FACT_SELECT} WHERE fact_id = ? AND revision = ?`, [input.factId, input.revision])
    if (!row) {
      return {
        ok: false,
        fact: null,
        contentDigest: null,
        issues: [{ code: 'FACT_NOT_FOUND', path: 'factId', message: `事实 ${input.factId}@r${input.revision} 不存在` }],
      }
    }
    const verified = await this.verifyRow(db, row)
    if (!verified.ok || verified.fact === null) {
      return { ok: false, fact: null, contentDigest: null, issues: verified.issues }
    }
    return { ok: true, fact: verified.fact, contentDigest: verified.contentDigest, issues: [] }
  }

  /**
   * **只读窗口加载（B5 / RP-01-F02）**：**单条 `LEFT JOIN` 语句**取回与窗口相交的全部事实
   * （含历史 revision）**与其次序元数据（supersession）**，逐条做 Envelope + 内容摘要校验。
   *
   * 关键点（与声称的机制必须一致，见 `docs/p010-b5-verification.md`）：
   *  - **不分页**（B5 需要完整集合才能保证视图确定性），因此不使用 `query()` 的 LIMIT；
   *  - **事实 + supersession 由同一条 SQL 读取**（`business_fact f LEFT JOIN business_fact_supersession s`），
   *     PostgreSQL 在 READ COMMITTED 下单语句即语句级快照；SQLite 单语句亦在同一读事务内完成，
   *     **不存在"先查事实、再查 supersession"导致的两段读竞态**；
   *  - 历史 revision **全部保留**（被取代的行不会在此被过滤，交由调用方按元数据判定）；
   *  - **缺 metadata 不静默**：链内出现 `revision >= 2` 的后继，但前驱未被标记取代时，
   *     报 `FACT_SUPERSESSION_MISSING` 并使本次读取 `ok=false`（fail-closed）；
   *  - 不写库（调用方仍套 `readOnly()`）；
   *  - 排序固定为 `(effective_from_ms, fact_id, revision)`，不依赖数据库返回顺序。
   */
  async loadWindow(
    db: SqlDatabase,
    input: { equipmentId: string; window: { from: number; to: number }; kinds?: readonly FactKind[] },
  ): Promise<{
    ok: boolean
    entries: FactHistoryEntry[]
    issues: readonly FactStoreIssue[]
    /** 实际读取机制（供验证与文档对齐；恒为单条 join 语句） */
    readMechanism: 'SINGLE_JOIN_STATEMENT'
    /** 本次读取的语句数（恒为 1；测试断言用） */
    statementCount: number
  }> {
    const conditions: string[] = [
      'f.equipment_id = ?',
      'f.effective_from_ms < ?',
      '(f.effective_to_ms IS NULL OR f.effective_to_ms > ?)',
    ]
    const params: unknown[] = [input.equipmentId, input.window.to, input.window.from]
    if (input.kinds && input.kinds.length > 0) {
      conditions.push(`f.kind IN (${input.kinds.map(() => '?').join(',')})`)
      params.push(...input.kinds)
    }
    const rows = await db.all<FactRow & { superseded_by_revision: number | null; superseded_by_fact_id: string | null }>(
      `SELECT f.root_fact_id, f.revision, f.fact_id, f.kind, f.equipment_id, f.effective_from_ms, f.effective_to_ms,
              f.payload_json, f.source, f.source_ref, f.recorded_at_ms, f.recorded_by, f.confirmed_at_ms, f.confirmed_by,
              f.status, f.replaces_fact_id, f.reason, f.evidence_refs, f.idempotency_key, f.content_digest, f.applied_at_ms,
              s.superseded_by_revision AS superseded_by_revision,
              s.superseded_by_fact_id AS superseded_by_fact_id
         FROM business_fact f
         LEFT JOIN business_fact_supersession s ON s.fact_id = f.fact_id
        WHERE ${conditions.join(' AND ')}
        ORDER BY f.effective_from_ms ASC, f.fact_id ASC, f.revision ASC`,
      params,
    )
    const entries: FactHistoryEntry[] = []
    const issues: FactStoreIssue[] = []
    for (const row of rows) {
      const verified = await this.verifyRow(db, row)
      if (!verified.ok || verified.fact === null) {
        issues.push(...verified.issues)
        continue
      }
      entries.push({
        fact: verified.fact,
        rootFactId: String(row.root_fact_id),
        contentDigest: verified.contentDigest as string,
        supersededByRevision: row.superseded_by_revision === null ? null : Number(row.superseded_by_revision),
        supersededByFactId: row.superseded_by_fact_id,
        appliedAt: Number(row.applied_at_ms),
      })
    }
    // 链完整性（缺 metadata 不静默）：后继 revision 存在时，前驱必须被标记为本后继取代
    const byFactId = new Map(entries.map((entry) => [entry.fact.factId, entry]))
    for (const entry of entries) {
      const replaces = entry.fact.replacesFactId
      if (!replaces) continue
      const previous = byFactId.get(replaces)
      if (!previous) continue // 前驱不在本次窗口集合内（可能落在窗口外），无法在此判定
      if (previous.supersededByFactId !== entry.fact.factId || previous.supersededByRevision !== entry.fact.revision) {
        issues.push({
          code: 'FACT_SUPERSESSION_MISSING',
          path: `supersession:${replaces}`,
          message: `事实 ${replaces} 被 r${entry.fact.revision}（${entry.fact.factId}）取代，但缺少对应的 supersession 元数据`,
        })
      }
    }
    return { ok: issues.length === 0, entries, issues, readMechanism: 'SINGLE_JOIN_STATEMENT', statementCount: 1 }
  }

  /**
   * 由**任意有效 factId** 解析修订链并返回**当前链尾**（F04）：
   *  - `chainFactId` 语义 = 任意 `fact_id`（历史 revision 亦可）；
   *  - 内部先按 `fact_id` 定位 `root_fact_id`，再读取该 root 的链尾，
   *    **绝不**把任意 factId 直接当作 rootFactId；
   *  - 请求指向历史 revision 时仍返回当前链尾（`isChainHead=false`），
   *    调用方不得对旧 revision 独立确认；
   *  - 锚点与链尾都要通过 Envelope + 内容摘要校验（fail-closed）。
   */
  async resolveChainHead(
    db: SqlDatabase,
    anyFactId: string,
  ): Promise<{
    ok: boolean
    requestedFactId: string
    /** 请求的 factId 是否就是当前链尾 */
    isChainHead: boolean
    head: {
      factId: string
      rootFactId: string
      revision: number
      equipmentId: string
      kind: FactKind
      status: FactStatus
      recordedBy: string
      confirmedBy: string | null
      contentDigest: string
    } | null
    issues: readonly FactStoreIssue[]
  }> {
    const anchor = await this.selectByFactId(db, anyFactId)
    if (!anchor) {
      return {
        ok: false,
        requestedFactId: anyFactId,
        isChainHead: false,
        head: null,
        issues: [{ code: 'FACT_NOT_FOUND', path: 'chainFactId', message: `事实 ${anyFactId} 不存在` }],
      }
    }
    const headRow = await this.selectChainHead(db, anchor.root_fact_id)
    if (!headRow) {
      return {
        ok: false,
        requestedFactId: anyFactId,
        isChainHead: false,
        head: null,
        issues: [{ code: 'FACT_NOT_FOUND', path: 'chainFactId', message: `链 ${anchor.root_fact_id} 没有可读版本` }],
      }
    }
    // 锚点与链尾都必须通过完整性校验（防止历史被改写后仍被确认）
    const anchorCheck = await this.verifyRow(db, anchor)
    if (!anchorCheck.ok) {
      return { ok: false, requestedFactId: anyFactId, isChainHead: false, head: null, issues: anchorCheck.issues }
    }
    const headCheck = headRow.fact_id === anchor.fact_id ? anchorCheck : await this.verifyRow(db, headRow)
    if (!headCheck.ok || headCheck.fact === null) {
      return { ok: false, requestedFactId: anyFactId, isChainHead: false, head: null, issues: headCheck.issues }
    }
    return {
      ok: true,
      requestedFactId: anyFactId,
      isChainHead: headRow.fact_id === anchor.fact_id,
      head: {
        factId: headRow.fact_id,
        rootFactId: headRow.root_fact_id,
        revision: Number(headRow.revision),
        equipmentId: headRow.equipment_id,
        kind: headRow.kind as FactKind,
        status: headRow.status as FactStatus,
        recordedBy: headRow.recorded_by,
        confirmedBy: headRow.confirmed_by,
        contentDigest: headCheck.contentDigest as string,
      },
      issues: [],
    }
  }

  /* ---------------- 读取接口 ---------------- */

  /** 按事实 ID 读取**该 revision**（精确，不解析到链尾） */
  async findByFactId(db: SqlDatabase, factId: string): Promise<FactReadResult> {
    const row = await this.selectByFactId(db, factId)
    if (!row) {
      return { ok: false, fact: null, contentDigest: null, rootFactId: null, issues: [{ code: 'FACT_NOT_FOUND', path: 'factId', message: `事实 ${factId} 不存在` }] }
    }
    return this.verifyRow(db, row)
  }

  /** 按事实 ID 读取**当前版本**（该 ID 所属链的链尾） */
  async findCurrent(db: SqlDatabase, factId: string): Promise<FactReadResult> {
    const row = await this.selectByFactId(db, factId)
    if (!row) {
      return { ok: false, fact: null, contentDigest: null, rootFactId: null, issues: [{ code: 'FACT_NOT_FOUND', path: 'factId', message: `事实 ${factId} 不存在` }] }
    }
    const head = await this.selectChainHead(db, row.root_fact_id)
    if (!head) {
      return { ok: false, fact: null, contentDigest: null, rootFactId: row.root_fact_id, issues: [{ code: 'FACT_NOT_FOUND', path: 'factId', message: `链 ${row.root_fact_id} 没有可读版本` }] }
    }
    return this.verifyRow(db, head)
  }

  /** 完整历史（按 revision 升序；含 supersession 元数据；逐条做完整性校验） */
  async history(db: SqlDatabase, factId: string): Promise<{ ok: boolean; entries: FactHistoryEntry[]; issues: FactStoreIssue[] }> {
    const anchor = await this.selectByFactId(db, factId)
    if (!anchor) {
      return { ok: false, entries: [], issues: [{ code: 'FACT_NOT_FOUND', path: 'factId', message: `事实 ${factId} 不存在` }] }
    }
    const rows = await db.all<FactRow>(`${FACT_SELECT} WHERE root_fact_id = ? ORDER BY revision ASC`, [anchor.root_fact_id])
    // F01：supersession 只查本链范围（禁止无界扫描全表）
    const supersessions = await db.all<{ fact_id: string; superseded_by_revision: number; superseded_by_fact_id: string }>(
      `SELECT fact_id, superseded_by_revision, superseded_by_fact_id FROM business_fact_supersession
        WHERE fact_id IN (SELECT fact_id FROM business_fact WHERE root_fact_id = ?)`,
      [anchor.root_fact_id],
    )
    const byFactId = new Map(supersessions.map((row) => [row.fact_id, row]))
    const entries: FactHistoryEntry[] = []
    const issues: FactStoreIssue[] = []
    for (const row of rows) {
      const verified = await this.verifyRow(db, row)
      if (!verified.ok) {
        issues.push(...verified.issues)
        continue
      }
      const supersession = byFactId.get(row.fact_id)
      entries.push({
        fact: verified.fact as BusinessFactEnvelope,
        rootFactId: String(row.root_fact_id),
        contentDigest: verified.contentDigest as string,
        supersededByRevision: supersession ? Number(supersession.superseded_by_revision) : null,
        supersededByFactId: supersession ? supersession.superseded_by_fact_id : null,
        appliedAt: Number(row.applied_at_ms),
      })
    }
    return { ok: issues.length === 0, entries, issues }
  }

  /**
   * 按 设备 / kind / 窗口 / status 查询（窗口为半开区间；默认只返回各链的当前版本）。
   *
   * F01：`currentOnly` **下推到 SQL**（`NOT EXISTS(supersession)`），`LIMIT` 作用于**最终**结果集，
   * 因此旧 revision 再多也不会把当前有效事实挤出分页。
   */
  async query(
    db: SqlDatabase,
    filter: FactFilter & { currentOnly?: boolean },
  ): Promise<{ ok: boolean; entries: FactHistoryEntry[]; issues: FactStoreIssue[] }> {
    const conditions: string[] = [
      'f.equipment_id = ?',
      'f.effective_from_ms < ?',
      '(f.effective_to_ms IS NULL OR f.effective_to_ms > ?)',
    ]
    const params: unknown[] = [filter.equipmentId, filter.window.to, filter.window.from]
    if (filter.kind) {
      conditions.push('f.kind = ?')
      params.push(filter.kind)
    }
    if (filter.status) {
      conditions.push('f.status = ?')
      params.push(filter.status)
    }
    if (filter.currentOnly !== false) {
      // 只保留尚未被任何后继取代的事实（下推到 SQL，而非取回后过滤）
      conditions.push(
        'NOT EXISTS (SELECT 1 FROM business_fact_supersession s WHERE s.fact_id = f.fact_id)',
      )
    }
    const limit = Math.min(Math.max(filter.limit ?? 200, 1), 1000)
    const rows = await db.all<FactRow>(
      `${FACT_SELECT.replace('FROM business_fact', 'FROM business_fact f')} WHERE ${conditions.join(' AND ')}
       ORDER BY f.effective_from_ms ASC, f.revision ASC LIMIT ?`,
      [...params, limit],
    )
    // F01：supersession 只按本次返回的事实 ID 查询（有界，不扫全表）
    const factIds = rows.map((row) => row.fact_id)
    const supersessions = factIds.length
      ? await db.all<{ fact_id: string; superseded_by_revision: number; superseded_by_fact_id: string }>(
          `SELECT fact_id, superseded_by_revision, superseded_by_fact_id FROM business_fact_supersession
            WHERE fact_id IN (${factIds.map(() => '?').join(',')})`,
          factIds,
        )
      : []
    const byFactId = new Map(supersessions.map((row) => [row.fact_id, row]))
    const entries: FactHistoryEntry[] = []
    const issues: FactStoreIssue[] = []
    for (const row of rows) {
      const verified = await this.verifyRow(db, row)
      if (!verified.ok) {
        issues.push(...verified.issues)
        continue
      }
      const supersession = byFactId.get(row.fact_id)
      entries.push({
        fact: verified.fact as BusinessFactEnvelope,
        rootFactId: String(row.root_fact_id),
        contentDigest: verified.contentDigest as string,
        supersededByRevision: supersession ? Number(supersession.superseded_by_revision) : null,
        supersededByFactId: supersession ? supersession.superseded_by_fact_id : null,
        appliedAt: Number(row.applied_at_ms),
      })
    }
    return { ok: issues.length === 0, entries, issues }
  }
}

/** node:crypto 摘要提供者（服务端；与 `src/models/operations` 的注入式摘要约定一致） */
export function createNodeDigestProvider(): DigestProvider {
  return {
    sha256Hex: (bytes: Uint8Array) => createHash('sha256').update(Buffer.from(bytes)).digest('hex'),
  }
}
