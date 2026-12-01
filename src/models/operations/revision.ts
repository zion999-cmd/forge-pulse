/**
 * P010 · W3 事实修订链（expectedRevision / 幂等 / 并发 / 职责分离）
 *
 * 约束（P010 §6.1、§6.2、§9）：
 *  - 追加修订，不就地覆盖；历史 revision 保留可查；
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
  fact: BusinessFactEnvelope
  contentDigest: string
  appliedAt: number
  supersededByRevision: number | null
}

/**
 * 内存事实账本（纯 TS）：W3 只做契约与并发语义验证；真实持久化按消费路径在 W5 设计迁移。
 */
export class FactLedger {
  /** 以**修订链根事实 ID** 为键存储全部 revision（追加式，历史保留） */
  private readonly chains = new Map<string, StoredFact[]>()
  /** factId → 链根 factId（新 revision 使用新 factId，通过 replacesFactId 归链） */
  private readonly rootOf = new Map<string, string>()
  private readonly byIdempotencyKey = new Map<string, string>()

  private rootOfId(factId: string): string {
    return this.rootOf.get(factId) ?? factId
  }

  /** 显式字段（避免参数属性：app tsconfig 启用 erasableSyntaxOnly） */
  private readonly digest: DigestProvider

  constructor(digest: DigestProvider, initial: readonly BusinessFactEnvelope[] = []) {
    this.digest = digest
    for (const fact of initial) this.store(fact, fact.recordedAt)
  }

  private store(fact: BusinessFactEnvelope, appliedAt: number, rootId?: string): void {
    const root = rootId ?? this.rootOfId(fact.factId)
    const list = this.chains.get(root) ?? []
    list.push({ fact, contentDigest: factContentDigest(fact, this.digest), appliedAt, supersededByRevision: null })
    list.sort((a, b) => a.fact.revision - b.fact.revision)
    this.chains.set(root, list)
    this.rootOf.set(fact.factId, root)
    this.byIdempotencyKey.set(fact.idempotencyKey, fact.factId)
  }

  /** 当前（最新 revision）事实：任意 revision 的 factId 都会解析到链尾 */
  current(factId: string): BusinessFactEnvelope | null {
    const list = this.chains.get(this.rootOfId(factId))
    return list ? list[list.length - 1].fact : null
  }

  /** 历史（全部 revision，按 revision 升序；含被取代记录） */
  history(factId: string): readonly { fact: BusinessFactEnvelope; contentDigest: string; supersededByRevision: number | null }[] {
    return (this.chains.get(this.rootOfId(factId)) ?? []).map((entry) => ({
      fact: entry.fact,
      contentDigest: entry.contentDigest,
      supersededByRevision: entry.supersededByRevision,
    }))
  }

  findByFactId(factId: string): BusinessFactEnvelope | null {
    return this.current(factId)
  }

  byIdempotency(key: string): BusinessFactEnvelope | null {
    const factId = this.byIdempotencyKey.get(key)
    return factId ? this.current(factId) : null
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
      const existing = this.current(existingIdempotent)
      if (existing) {
        const sameContent = factContentDigest(existing, this.digest) === factContentDigest(input.fact, this.digest)
        if (sameContent) {
          return { ok: true, fact: existing, idempotentReplay: true, issues: [] }
        }
        push('IDEMPOTENCY_CONFLICT', 'idempotencyKey', `幂等键 ${input.fact.idempotencyKey} 已用于不同内容的事实`)
        return { ok: false, fact: null, idempotentReplay: false, issues }
      }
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
      target.supersededByRevision = input.fact.revision
      target.fact = { ...target.fact, status: 'SUPERSEDED' }
      this.store(input.fact, input.appliedAt, root)
      return { ok: true, fact: input.fact, idempotentReplay: false, issues: [] }
    } else if (this.chains.has(this.rootOfId(input.fact.factId))) {
      push('REVISION_CONFLICT', 'revision', `事实 ${input.fact.factId} 已存在，新增必须 revision>1 并声明取代`)
      return { ok: false, fact: null, idempotentReplay: false, issues }
    }

    this.store(input.fact, input.appliedAt)
    return { ok: true, fact: input.fact, idempotentReplay: false, issues: [] }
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
