/**
 * P010 · W3 事实修订链（expectedRevision / 幂等 / 并发 / 职责分离）
 *
 * 约束（P010 §6.1、§6.2、§9；已批准决策 3）：
 *  - 追加修订，不就地覆盖；历史 revision 保留可查，且**原始内容不可变**
 *    （`supersededByRevision` 为独立元数据，`contentDigest` 恒为写入时值）；
 *  - 修订链采用**新 factId + `replacesFactId`**：每个 revision 是新事实，旧事实不被改写；
 *  - `expectedRevision` 乐观并发：与当前最新 revision 不符 → `REVISION_CONFLICT`；
 *  - `idempotencyKey` 唯一：同键同内容 → 幂等返回已有事实；同键异内容 → `IDEMPOTENCY_CONFLICT`；
 *  - 职责分离：录入人 ≠ 确认人；
 *  - W5 前无正式认证体系：**只接受明确标识的测试主体**（`test:` 前缀），生产写接口不开放。
 */

import {
  factContentDigest,
  nextRevision,
  validateFactEnvelope,
  assertScope,
  type BusinessFactEnvelope,
  type DigestProvider,
  type FactIssue,
  type PermissionContext,
} from './facts'

export const TEST_SUBJECT_PREFIX = 'test:'

export type LedgerIssueCode =
  | 'FACT_INVALID'
  | 'PRODUCTION_WRITE_DISABLED'
  | 'REVISION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'DUTY_SEPARATION_VIOLATION'
  | 'SCOPE_FORBIDDEN'
  | 'PREVIOUS_FACT_NOT_FOUND'

export interface LedgerIssue {
  code: LedgerIssueCode
  path: string
  message: string
}

export interface ApplyResult {
  ok: boolean
  fact: BusinessFactEnvelope | null
  idempotentReplay: boolean
  issues: readonly LedgerIssue[]
}

interface StoredFact {
  /** 写入时的**不可变**原始事实内容（深冻结，任何 revision 都不得改写它） */
  fact: BusinessFactEnvelope
  /** 写入时计算的单事实内容摘要（后续 revision 追加不改变它） */
  contentDigest: string
  appliedAt: number
  /** 被取代关系：由后续 revision 填写；这是**元数据**，与被取代事实的原始内容分离 */
  supersededByRevision: number | null
}

/**
 * F01：深拷贝 + 深冻结。
 * 账本持有自己的不可变快照，追加 revision 时**只写元数据**，不改写旧版本内容；
 * 调用方事后修改入参对象也不会污染已写入的历史事实。
 */
function cloneAndFreeze<T>(value: T): T {
  if (Array.isArray(value)) {
    return Object.freeze(value.map((item) => cloneAndFreeze(item))) as unknown as T
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) out[key] = cloneAndFreeze(item)
    return Object.freeze(out) as T
  }
  return value
}

/**
 * 内存事实账本（纯 TS）：W3 只做契约与并发语义验证；真实持久化按消费路径在 W5 设计迁移。
 */
export class FactLedger {
  /** 以**修订链根事实 ID** 为键存储全部 revision（追加式，历史保留） */
  private readonly chains = new Map<string, StoredFact[]>()
  /** factId → 链根 factId（新 revision 使用新 factId，通过 replacesFactId 归链） */
  private readonly rootOf = new Map<string, string>()
  private readonly byIdempotencyKey = new Map<string, StoredFact>()

  private rootOfId(factId: string): string {
    return this.rootOf.get(factId) ?? factId
  }

  /** 显式字段（避免参数属性：app tsconfig 启用 erasableSyntaxOnly） */
  private readonly digest: DigestProvider

  constructor(digest: DigestProvider, initial: readonly BusinessFactEnvelope[] = []) {
    this.digest = digest
    for (const fact of initial) this.store(fact, fact.recordedAt)
  }

  private store(fact: BusinessFactEnvelope, appliedAt: number, rootId?: string): StoredFact {
    const root = rootId ?? this.rootOfId(fact.factId)
    const list = this.chains.get(root) ?? []
    const stored = cloneAndFreeze(fact)
    const entry: StoredFact = {
      fact: stored,
      contentDigest: factContentDigest(stored, this.digest),
      appliedAt,
      supersededByRevision: null,
    }
    list.push(entry)
    list.sort((a, b) => a.fact.revision - b.fact.revision)
    this.chains.set(root, list)
    this.rootOf.set(stored.factId, root)
    // 幂等键 → 该键**对应写入的原始事实**（不是链尾），供 F01 重投使用
    this.byIdempotencyKey.set(stored.idempotencyKey, entry)
    return entry
  }

  /** 当前（最新 revision）事实：任意 revision 的 factId 都会解析到链尾 */
  current(factId: string): BusinessFactEnvelope | null {
    const list = this.chains.get(this.rootOfId(factId))
    return list ? list[list.length - 1].fact : null
  }

  /**
   * 历史（全部 revision，按 revision 升序；含被取代记录）。
   * `fact` 为**不可变的原始事实内容**（不因被后续 revision 取代而改写 status/内容），
   * 被取代关系由 `supersededByRevision` 单独表示；`contentDigest` 恒为写入时的原始摘要。
   */
  history(factId: string): readonly { fact: BusinessFactEnvelope; contentDigest: string; supersededByRevision: number | null }[] {
    return (this.chains.get(this.rootOfId(factId)) ?? []).map((entry) =>
      Object.freeze({
        fact: entry.fact,
        contentDigest: entry.contentDigest,
        supersededByRevision: entry.supersededByRevision,
      }),
    )
  }

  /**
   * F01：重算并校验全部（或指定链）历史条目的内容摘要。
   * 任何就地改写旧版本内容都会使 `contentDigest` 与重算值不一致 → `ok=false`。
   */
  verifyIntegrity(factId?: string): {
    ok: boolean
    checked: number
    mismatches: readonly { factId: string; revision: number; expectedDigest: string; actualDigest: string }[]
  } {
    const chains =
      factId === undefined ? [...this.chains.values()] : [this.chains.get(this.rootOfId(factId)) ?? []]
    const mismatches: { factId: string; revision: number; expectedDigest: string; actualDigest: string }[] = []
    let checked = 0
    for (const list of chains) {
      for (const entry of list) {
        checked += 1
        const actual = factContentDigest(entry.fact, this.digest)
        if (actual !== entry.contentDigest) {
          mismatches.push({
            factId: entry.fact.factId,
            revision: entry.fact.revision,
            expectedDigest: entry.contentDigest,
            actualDigest: actual,
          })
        }
      }
    }
    return { ok: mismatches.length === 0, checked, mismatches }
  }

  findByFactId(factId: string): BusinessFactEnvelope | null {
    return this.current(factId)
  }

  /**
   * 幂等查询：返回**该幂等键写入时的原始事实**。
   * F01：不得沿修订链取最新版本，否则旧请求重投会被错误地与 v2 比较。
   */
  byIdempotency(key: string): BusinessFactEnvelope | null {
    return this.byIdempotencyKey.get(key)?.fact ?? null
  }

  /**
   * 写入事实（新增或修订）。
   * `expectedRevision`：修订时必须等于当前最新 revision（乐观并发）。
   */
  apply(input: {
    fact: BusinessFactEnvelope
    ctx: PermissionContext
    expectedRevision?: number
    appliedAt: number
  }): ApplyResult {
    const issues: LedgerIssue[] = []
    const push = (code: LedgerIssueCode, path: string, message: string) => issues.push({ code, path, message })

    // W5 前只允许测试主体（无正式认证体系，不开放生产写接口）
    if (!input.ctx.subject.startsWith(TEST_SUBJECT_PREFIX)) {
      push('PRODUCTION_WRITE_DISABLED', 'ctx.subject', `W5 前仅允许测试主体（${TEST_SUBJECT_PREFIX}*）写入，收到 ${input.ctx.subject}`)
      return { ok: false, fact: null, idempotentReplay: false, issues }
    }

    const validation = validateFactEnvelope(input.fact)
    if (!validation.ok) {
      for (const issue of validation.issues as readonly FactIssue[]) {
        push('FACT_INVALID', issue.path, `${issue.code}: ${issue.message}`)
      }
      return { ok: false, fact: null, idempotentReplay: false, issues }
    }

    const scope = assertScope(input.ctx, input.fact.equipmentId, input.fact.kind)
    if (!scope.ok) {
      for (const issue of scope.issues) push('SCOPE_FORBIDDEN', issue.path, issue.message)
      return { ok: false, fact: null, idempotentReplay: false, issues }
    }

    // 职责分离：录入人 ≠ 确认人
    if (input.fact.status === 'CONFIRMED' && input.fact.confirmedBy && input.fact.confirmedBy === input.fact.recordedBy) {
      push('DUTY_SEPARATION_VIOLATION', 'confirmedBy', '确认人不得与录入人相同（职责分离）')
      return { ok: false, fact: null, idempotentReplay: false, issues }
    }

    // 幂等键
    const existingIdempotent = this.byIdempotencyKey.get(input.fact.idempotencyKey)
    if (existingIdempotent !== undefined) {
      // F01：幂等比对必须针对「该幂等键对应的原始事实」，而不是修订链的最新版本
      const sameContent = existingIdempotent.contentDigest === factContentDigest(input.fact, this.digest)
      if (sameContent) {
        return { ok: true, fact: existingIdempotent.fact, idempotentReplay: true, issues: [] }
      }
      push('IDEMPOTENCY_CONFLICT', 'idempotencyKey', `幂等键 ${input.fact.idempotencyKey} 已用于不同内容的事实`)
      return { ok: false, fact: null, idempotentReplay: false, issues }
    }

    if (input.fact.revision > 1) {
      const replaces = input.fact.replacesFactId
      if (!replaces) {
        push('FACT_INVALID', 'replacesFactId', 'revision>1 必须声明被取代事实')
        return { ok: false, fact: null, idempotentReplay: false, issues }
      }
      const previous = this.current(replaces)
      if (!previous) {
        push('PREVIOUS_FACT_NOT_FOUND', 'replacesFactId', `被取代事实 ${replaces} 不存在`)
        return { ok: false, fact: null, idempotentReplay: false, issues }
      }
      if (input.expectedRevision !== undefined && input.expectedRevision !== previous.revision) {
        push(
          'REVISION_CONFLICT',
          'expectedRevision',
          `期望 revision=${input.expectedRevision}，当前为 ${previous.revision}（并发冲突）`,
        )
        return { ok: false, fact: null, idempotentReplay: false, issues }
      }
      if (input.fact.revision !== previous.revision + 1) {
        push(
          'REVISION_CONFLICT',
          'revision',
          `新 revision 必须为 ${previous.revision + 1}，收到 ${input.fact.revision}`,
        )
        return { ok: false, fact: null, idempotentReplay: false, issues }
      }
      const root = this.rootOfId(replaces)
      const list = this.chains.get(root) ?? []
      const target = list[list.length - 1]
      // F01：只记录被取代关系，绝不就地改写旧版本原始事实内容（status/内容摘要必须保持原值）
      target.supersededByRevision = input.fact.revision
      const entry = this.store(input.fact, input.appliedAt, root)
      return { ok: true, fact: entry.fact, idempotentReplay: false, issues: [] }
    } else if (this.chains.has(this.rootOfId(input.fact.factId))) {
      push('REVISION_CONFLICT', 'revision', `事实 ${input.fact.factId} 已存在，新增必须 revision>1 并声明取代`)
      return { ok: false, fact: null, idempotentReplay: false, issues }
    }

    const entry = this.store(input.fact, input.appliedAt)
    return { ok: true, fact: entry.fact, idempotentReplay: false, issues: [] }
  }

  /** 便捷修订：基于当前事实生成下一 revision（不改旧对象） */
  revise(input: {
    factId: string
    ctx: PermissionContext
    expectedRevision: number
    patch: {
      factId: string
      payload: Record<string, unknown>
      recordedAt: number
      recordedBy: string
      reason: string
      status?: BusinessFactEnvelope['status']
      confirmedAt?: number | null
      confirmedBy?: string | null
      effectiveFrom?: number
      effectiveTo?: number | null
    }
    appliedAt: number
  }): ApplyResult {
    const previous = this.current(input.factId)
    if (!previous) {
      return {
        ok: false,
        fact: null,
        idempotentReplay: false,
        issues: [{ code: 'PREVIOUS_FACT_NOT_FOUND', path: 'factId', message: `事实 ${input.factId} 不存在` }],
      }
    }
    const next = nextRevision(previous, input.patch)
    return this.apply({ fact: next, ctx: input.ctx, expectedRevision: input.expectedRevision, appliedAt: input.appliedAt })
  }
}
