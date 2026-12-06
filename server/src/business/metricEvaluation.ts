/**
 * P010 W5-C · OEE 正式评价闭环（计算 → 证据 → 身份 → 幂等落库 → 查询）
 *
 * 设计依据：`docs/architecture/p010-business-service.md`
 *  - §2.5a 评价身份完整性（`evaluationIdentityDigest`，F02）
 *  - §2.5b Evaluated Fact Set（受检事实集合，F05 / D-11）
 *  - §3 `metric_evaluation` / `metric_evaluation_evidence` DDL（本服务**不需要新迁移**）
 *  - §4.6 审计 `business.metric.persist`
 *  - §5.3 事务拓扑（评价 + 证据 + 成功审计同一受控事务）
 *
 * 硬约束：
 *  - **不复制/不修改 W4 公式**：数值、四态 readiness、分段、快照与 `inputDigest`/`resultDigest`
 *    全部由 `evaluateOee()` 产出；本模块只做"输入收集 → 受检集合 → 身份 → 持久化"。
 *  - **正式产量只取已确认 `production.count` 事实**：`count_candidate` 永不直接计入（W4 的事实过滤已保证，
 *    本模块不引入任何候选→产量的旁路）。
 *  - **不得伪造数值**：readiness 非 `READY`/`ESTIMATED` → `METRIC_NOT_COMPUTABLE` 拒绝落库（零行、零成功审计），
 *    并把四态 readiness + 原因 + 证据返回给调用方。
 *  - 历史不可覆盖：只追加 `revision`；同身份不同结果 → `METRIC_IDENTITY_RESULT_MISMATCH`（不覆盖、不新增）。
 */

import type { SqlDatabase } from '../db/database'
import {
  BusinessFactRepository,
  createNodeDigestProvider,
  withFactTransaction,
  type FactHistoryEntry,
  type FactTransaction,
} from './factRepository'
import { IdentityRepository, type AuthenticatedActor, type TestGateRuntimeConfig } from './identity'
import { BusinessAuditService } from './audit'
import { canonicalStringify } from '../../../src/models/process/canonical'
import {
  estimationPolicySource,
  loadApprovalPolicy,
  loadConflictPolicies,
  loadGaps,
  occurrencesFromLedger,
  type EvaluationInputIssue,
  type EvaluationPolicyRefs,
} from './evaluationInputs'
import {
  evaluateOee,
  factContentDigest,
  OEE_DEFINITION_VERSION,
  METRIC_SNAPSHOT_VERSION,
  type BusinessFactEnvelope,
  type DigestProvider,
  type FactKind,
  type MetricEvaluation,
  type MetricKey,
  type OeeEvaluation,
  type OeePolicies,
  type OeeEstimationPolicy,
  type ShiftOccurrence,
  type TimeGap,
  type IdealCycleApprovalPolicy,
} from '../../../src/models/operations'

/* ------------------------------------------------------------------ */
/* 常量与类型                                                          */
/* ------------------------------------------------------------------ */

/** 身份契约版本（§2.5a） */
export const EVALUATION_IDENTITY_VERSION = 'w5-evaluation-identity@1'
/** 受检集合中的角色（§2.5b：用途必须分开，禁止混用） */
export type EvaluatedFactRoleLike = 'consulted' | 'adopted' | 'excluded' | 'conflict_evidence'

/** 受检集合版本（§2.5b） */
export const EVALUATED_FACT_SET_VERSION = 'evaluated-fact-set@1'
/** 审计操作（§4.6） */
export const METRIC_PERSIST_OPERATION = 'business.metric.persist'

/** W4 实际消费的事实类型（`consulted` 的 kind 过滤条件，§2.5b） */
export const CONSUMED_FACT_KINDS: readonly FactKind[] = [
  'operating.state',
  'production.context',
  'ideal.cycle',
  'production.count',
  'quality.count',
  'planned.stop',
  'downtime.event',
  // W5-C-R01：班次是 W4 的 `occurrences` 权威来源（B2 账本），因此必须进入受检集合
  'shift.template',
  'shift.occurrence',
]

const METRIC_KEYS: readonly MetricKey[] = ['availability', 'performance', 'quality', 'oee']

export type MetricEvaluationErrorCode =
  | 'METRIC_AUTH_FAILED'
  | 'METRIC_WINDOW_INVALID'
  | 'METRIC_FACT_SET_INCOMPLETE'
  | 'METRIC_NOT_COMPUTABLE'
  | 'METRIC_IDENTITY_RESULT_MISMATCH'
  | 'METRIC_EVALUATION_NOT_FOUND'
  | 'METRIC_FACT_INTEGRITY_FAILED'
  /** 客户端声明了必须由服务端权威来源决定的输入（策略/估算/班次/缺口） */
  | 'METRIC_INPUT_CLIENT_DECLARED'
  /** 引用的策略不存在 / 未批准 / 内容不符 / 设备范围不符 */
  | 'METRIC_POLICY_REJECTED'
  /** 输入来源不可用（估算策略无持久化来源） */
  | 'METRIC_INPUT_SOURCE_UNAVAILABLE'
  /** 班次事实不满足物化契约 */
  | 'METRIC_SHIFT_FACT_INVALID'
  | 'BUSINESS_AUDIT_FAILED'

export interface MetricEvaluationIssue {
  code: string
  path: string
  message: string
}

/* ---------------- 受检事实集合（§2.5b） ---------------- */

export interface EvaluatedFactRef {
  factId: string
  revision: number
  contentDigest: string
  kind: FactKind
  status: BusinessFactEnvelope['status']
  roles: readonly EvaluatedFactRoleLike[]
  note?: string
}

export interface EvaluatedFactSet {
  setVersion: typeof EVALUATED_FACT_SET_VERSION
  equipmentId: string
  window: { from: number; to: number }
  setDigest: string
  rolePartitionDigest: string
  facts: readonly EvaluatedFactRef[]
  counts: { consulted: number; adopted: number; excluded: number; conflict_evidence: number; unclassified: number }
}

/* ---------------- 身份（§2.5a） ---------------- */

export interface EvaluationIdentity {
  identityContractVersion: typeof EVALUATION_IDENTITY_VERSION
  /** 逐指标复用 W4 冻结摘要（不改其定义） */
  perMetric: Record<MetricKey, { inputDigest: string; inputFactsDigest: string; resultDigest: string }>
  evaluationAt: number
  gapsDigest: string
  evaluatedFactSetDigest: string
  occurrencesDigest: string
  plannedStopsDigest: string
  formulaDigest: string
  policyContentDigests: Record<string, string | null>
  digestVersions: { identity: string; snapshot: string; formula: string }
  /** 组合身份摘要（进入 `metric_evaluation.identity_digest`） */
  digest: string
}

/* ---------------- 请求 / 结果 ---------------- */

/**
 * 正式 OEE 评价请求（W5-C-R01 后）。
 *
 * **只接受"引用"，不接受"内容"**：
 *  - `policyRefs`：冲突/批准策略的 `(policyId, version)`，内容与批准状态由
 *    `business_policy` / `business_approval_policy` 加载并核验（见 `evaluationInputs.ts`）；
 *  - 班次由 B2 事实账本的 `shift.occurrence` 投影；采集缺口由 `data_gap` 裁剪加载；
 *  - **估算策略**无持久化来源 → 正式 `ESTIMATED` 落库路径不可达（fail-closed）。
 *
 * 请求体中出现 `policies`/`estimationPolicy`/`occurrences`/`gaps` 内容字段 → 直接拒绝
 * （`METRIC_INPUT_CLIENT_DECLARED`）。
 */
export interface OeeEvaluationRequest {
  equipmentId: string
  window: { from: number; to: number }
  /** 显式评价时刻（Replay 纪律：不得使用当前时间） */
  evaluationAt: number
  token: string
  /**
   * P012/W2-2：HTTP 层已认证的**可信 Actor**（Cookie 会话）。
   * 只接受本模块签发且快照未篡改的对象；与 `token` 并存 → 拒绝（不回退）。
   */
  actor?: AuthenticatedActor
  /**
   * 服务端可信认证时刻（`actor.authenticatedAt`）。认证与**权限判定**使用它，
   * 评价窗口与 `evaluationAt` 的业务语义保持不变。
   */
  authAt?: number
  /** 策略引用（只引用，不带内容） */
  policyRefs?: EvaluationPolicyRefs
  /** 是否请求使用估算（只能在存在持久化估算策略时才可能成立 → 目前恒拒绝） */
  requestEstimation?: boolean
  /**
   * 评价基准模式（§2.5a / D-10）：
   *  - `ORIGINAL`（默认）：首次正式评价；
   *  - `CURRENT`：**当前重评**（R-C2），新 revision 标记 `basis_mode=CURRENT`，
   *    绝不冒充原始复核（身份相同时幂等、不新增 revision）。
   */
  basisMode?: 'ORIGINAL' | 'CURRENT'
  contextRef?: string | null
  runtime?: TestGateRuntimeConfig
}

export interface MetricEvaluationDto {
  metricKey: MetricKey
  evaluationId: string
  revision: number
  value: number | null
  readiness: MetricEvaluation['readiness']
  reasonCodes: readonly string[]
  reasons: readonly string[]
  missingInputs: readonly string[]
  resultDigest: string
  inputDigest: string
  identityDigest: string
  factSetDigest: string
  evaluationAt: number
  snapshotDigest: string
  replayability: 'COMPLETE' | 'PARTIAL' | 'IRRECOVERABLE'
  basisMode: 'ORIGINAL' | 'CURRENT'
}

export interface OeeEvaluationResult {
  ok: boolean
  code: MetricEvaluationErrorCode | null
  issues: readonly MetricEvaluationIssue[]
  equipmentId: string
  window: { from: number; to: number }
  evaluationAt: number
  /** 四态 readiness + 原因（未落库时也返回，便于 UI/Copilot 解释） */
  metrics: Record<MetricKey, {
    metricKey: MetricKey
    value: number | null
    readiness: MetricEvaluation['readiness']
    reasonCodes: readonly string[]
    reasons: readonly string[]
    missingInputs: readonly string[]
    evidenceRefs: readonly string[]
  }>
  segments: OeeEvaluation['segments']
  diagnostics: OeeEvaluation['diagnostics']
  basis: OeeEvaluation['basis']
  evaluatedFacts: EvaluatedFactSet | null
  identity: EvaluationIdentity | null
  snapshotDigest: string | null
  /** 落库结果（未落库为空数组） */
  persisted: readonly MetricEvaluationDto[]
  idempotentReplay: boolean
  audit: { operation: string; auditId: string | null; auditDegraded: boolean }
}

/* ------------------------------------------------------------------ */
/* 摘要工具                                                            */
/* ------------------------------------------------------------------ */

function sha(digest: DigestProvider, value: unknown): string {
  return digest.sha256Hex(new TextEncoder().encode(canonicalStringify(value)))
}

const sortedByFact = <T extends { factId: string; revision: number }>(list: readonly T[]): T[] =>
  [...list].sort((a, b) => (a.factId === b.factId ? a.revision - b.revision : a.factId < b.factId ? -1 : 1))

/* ------------------------------------------------------------------ */
/* 受检事实集合构建（纯函数；可单测与 Replay 复用）                     */
/* ------------------------------------------------------------------ */

/**
 * 由"传入 W4 的事实集合 + W4 快照的角色信息"构建完整受检集合（§2.5b）。
 *
 * 角色判定顺序：
 *  1. W4 `snapshot.adoptedFacts`（真正参与数值计算）→ `adopted`
 *  2. W4 `snapshot.excludedFacts`（DRAFT/被取代/幂等冲突）→ `excluded`
 *  3. 出现在任一指标 `evidenceRefs`（裸 factId，冲突双方等）→ `conflict_evidence`
 *  4. 其余 → `consulted` + `note`（受检但不影响本次决策，如业务身份不匹配）
 *
 * 每个条目恒含 `consulted`；`unclassified` 统计"既无 adopted/excluded/conflict 也无 note"的条目
 * （按上述构造为 0；若为正值说明分类逻辑被破坏 → 调用方拒绝落库）。
 */
export function buildEvaluatedFactSet(input: {
  equipmentId: string
  window: { from: number; to: number }
  entries: readonly FactHistoryEntry[]
  evaluation: OeeEvaluation
  digest: DigestProvider
}): EvaluatedFactSet {
  const { equipmentId, window } = input
  const toEnd = (fact: BusinessFactEnvelope): number => fact.effectiveTo ?? Number.POSITIVE_INFINITY
  const consumed = new Set<string>(CONSUMED_FACT_KINDS)

  const consultedEntries = input.entries
    .filter((entry) => entry.fact.equipmentId === equipmentId)
    .filter((entry) => consumed.has(entry.fact.kind))
    .filter((entry) => entry.fact.effectiveFrom < window.to && toEnd(entry.fact) > window.from)

  const adoptedKeys = new Set(input.evaluation.snapshot.adoptedFacts.map((entry) => `${entry.factId}#${entry.revision}`))
  const excludedReason = new Map(
    input.evaluation.snapshot.excludedFacts.map((entry) => [`${entry.factId}#${entry.revision}`, entry.reason]),
  )
  // 冲突证据：任一指标把该 factId 列进 evidenceRefs（W4 只在冲突/解释场景这样写）
  const evidenceIds = new Set<string>()
  for (const key of METRIC_KEYS) {
    for (const ref of input.evaluation.metrics[key].evidenceRefs) evidenceIds.add(ref)
  }

  const facts: EvaluatedFactRef[] = []
  let unclassified = 0
  for (const entry of sortedByFact(consultedEntries.map((e) => ({ ...e, factId: e.fact.factId, revision: e.fact.revision })))) {
    const key = `${entry.fact.factId}#${entry.fact.revision}`
    const roles: EvaluatedFactRoleLike[] = ['consulted']
    let note: string | undefined
    if (adoptedKeys.has(key)) {
      roles.push('adopted')
    } else if (excludedReason.has(key)) {
      roles.push('excluded')
      note = excludedReason.get(key)
    } else if (evidenceIds.has(entry.fact.factId)) {
      roles.push('conflict_evidence')
      note = '参与冲突判断但未被采纳（保留双方证据）'
    } else {
      note = '窗口内受检但未参与本次指标解析（业务身份不匹配或未被采纳）'
    }
    const hasPartition = roles.includes('adopted') || roles.includes('excluded') || roles.includes('conflict_evidence')
    if (!hasPartition && note === undefined) unclassified += 1
    facts.push({
      factId: entry.fact.factId,
      revision: entry.fact.revision,
      contentDigest: entry.contentDigest,
      kind: entry.fact.kind,
      status: entry.fact.status,
      roles,
      ...(note === undefined ? {} : { note }),
    })
  }

  // 同一 (factId, revision) 出现不同摘要 → 事实层完整性异常，计入 unclassified 并拒绝落库
  const seen = new Map<string, string>()
  for (const ref of facts) {
    const key = `${ref.factId}#${ref.revision}`
    const existing = seen.get(key)
    if (existing !== undefined && existing !== ref.contentDigest) unclassified += 1
    seen.set(key, ref.contentDigest)
  }

  const setDigest = sha(input.digest, {
    setVersion: EVALUATED_FACT_SET_VERSION,
    equipmentId,
    window: { from: window.from, to: window.to },
    facts: facts.map((ref) => ({
      factId: ref.factId,
      revision: ref.revision,
      contentDigest: ref.contentDigest,
      kind: ref.kind,
      status: ref.status,
    })),
  })
  const rolePartitionDigest = sha(input.digest, {
    setVersion: EVALUATED_FACT_SET_VERSION,
    roles: facts.map((ref) => ({ factId: ref.factId, revision: ref.revision, roles: [...ref.roles].sort(), note: ref.note ?? null })),
  })

  const count = (role: EvaluatedFactRoleLike): number => facts.filter((ref) => ref.roles.includes(role)).length
  return {
    setVersion: EVALUATED_FACT_SET_VERSION,
    equipmentId,
    window: { from: window.from, to: window.to },
    setDigest,
    rolePartitionDigest,
    facts,
    counts: {
      consulted: facts.length,
      adopted: count('adopted'),
      excluded: count('excluded'),
      conflict_evidence: count('conflict_evidence'),
      unclassified,
    },
  }
}

/* ------------------------------------------------------------------ */
/* 评价身份（§2.5a）                                                   */
/* ------------------------------------------------------------------ */

export function buildEvaluationIdentity(input: {
  evaluation: OeeEvaluation
  evaluatedFacts: EvaluatedFactSet
  gaps: readonly TimeGap[]
  occurrences: readonly ShiftOccurrence[]
  plannedStops: readonly { stopId: string; fromAt: number; toAt: number; reasonRef: string | null; confirmed: boolean; factId: string; revision: number; contentDigest: string }[]
  policies: OeePolicies
  estimationPolicy: OeeEstimationPolicy | null
  digest: DigestProvider
}): EvaluationIdentity {
  const { digest } = input
  const perMetric = Object.fromEntries(
    METRIC_KEYS.map((key) => {
      const metric = input.evaluation.metrics[key]
      return [key, { inputDigest: metric.inputDigest, inputFactsDigest: metric.inputFactsDigest, resultDigest: metric.resultDigest }]
    }),
  ) as EvaluationIdentity['perMetric']

  const gapsDigest = sha(digest, [...input.gaps].map((gap) => ({ from: gap.fromAt, to: gap.toAt })).sort((a, b) => a.from - b.from || (a.to ?? 0) - (b.to ?? 0)))
  const occurrencesDigest = sha(
    digest,
    [...input.occurrences]
      .map((occurrence) => ({
        occurrenceId: occurrence.occurrenceId,
        templateId: occurrence.templateId,
        scopeId: occurrence.scopeId,
        startAt: occurrence.startAt,
        endAt: occurrence.endAt,
        crossesMidnight: occurrence.crossesMidnight,
        breaks: occurrence.breaks.map((entry) => ({ from: entry.from, to: entry.to, label: entry.label })),
        invalidBreaks: occurrence.invalidBreaks.map((entry) => ({ start: entry.start, end: entry.end, label: entry.label, reason: entry.reason })),
      }))
      .sort((a, b) => (a.occurrenceId < b.occurrenceId ? -1 : a.occurrenceId > b.occurrenceId ? 1 : 0)),
  )
  const plannedStopsDigest = sha(
    digest,
    [...input.plannedStops]
      .map((stop) => ({
        stopId: stop.stopId,
        fromAt: stop.fromAt,
        toAt: stop.toAt,
        reasonRef: stop.reasonRef,
        confirmed: stop.confirmed,
        factId: stop.factId,
        revision: stop.revision,
        contentDigest: stop.contentDigest,
      }))
      .sort((a, b) => (a.stopId < b.stopId ? -1 : a.stopId > b.stopId ? 1 : 0)),
  )
  // 公式与策略内容摘要：即使 definitionVersion 相同，内容变化也必须改变身份
  const formulaDigest = sha(digest, {
    definitionVersion: input.evaluation.definitionVersion,
    snapshotVersion: input.evaluation.snapshot.snapshotVersion,
    metrics: input.evaluation.snapshot.measures,
    definition: OEE_DEFINITION_VERSION,
  })
  const policyContentDigests = {
    state: input.policies.state ? sha(digest, input.policies.state) : null,
    downtime: input.policies.downtime ? sha(digest, input.policies.downtime) : null,
    context: input.policies.context ? sha(digest, input.policies.context) : null,
    cycle: input.policies.cycle ? sha(digest, input.policies.cycle) : null,
    approval: input.policies.approval ? sha(digest, input.policies.approval) : null,
    estimation: input.estimationPolicy ? sha(digest, input.estimationPolicy) : null,
  }
  const body = {
    identityContractVersion: EVALUATION_IDENTITY_VERSION as typeof EVALUATION_IDENTITY_VERSION,
    perMetric,
    evaluationAt: input.evaluation.evaluationAt,
    gapsDigest,
    evaluatedFactSetDigest: input.evaluatedFacts.setDigest,
    occurrencesDigest,
    plannedStopsDigest,
    formulaDigest,
    policyContentDigests,
    digestVersions: {
      identity: EVALUATION_IDENTITY_VERSION,
      snapshot: METRIC_SNAPSHOT_VERSION,
      formula: input.evaluation.definitionVersion,
    },
  }
  return { ...body, digest: sha(digest, body) }
}

/* ------------------------------------------------------------------ */
/* 服务                                                                */
/* ------------------------------------------------------------------ */

export interface MetricEvaluationDeps {
  facts?: BusinessFactRepository
  identity?: IdentityRepository
  audit?: BusinessAuditService
  digest?: DigestProvider
}

interface PersistRow {
  evaluationKey: string
  metricKey: MetricKey
  evaluationId: string
  revision: number
}

export class MetricEvaluationService {
  private readonly facts: BusinessFactRepository
  private readonly identity: IdentityRepository
  private readonly audit: BusinessAuditService
  private readonly digest: DigestProvider

  constructor(deps: MetricEvaluationDeps = {}) {
    this.digest = deps.digest ?? createNodeDigestProvider()
    this.facts = deps.facts ?? new BusinessFactRepository(this.digest)
    this.identity = deps.identity ?? new IdentityRepository({ facts: this.facts })
    this.audit = deps.audit ?? new BusinessAuditService()
  }

  /* ---------------- 身份键 ---------------- */

  /** 评价业务身份（设备/指标/窗口/统计基/上下文）——不含输入身份 */
  private evaluationKeyOf(input: { equipmentId: string; metricKey: MetricKey; window: { from: number; to: number }; statisticalBasis: string; contextRef: string | null }): string {
    return sha(this.digest, {
      contract: 'metric-evaluation-key@1',
      equipmentId: input.equipmentId,
      metricKey: input.metricKey,
      window: { from: input.window.from, to: input.window.to },
      statisticalBasis: input.statisticalBasis,
      contextRef: input.contextRef,
    })
  }

  private evaluationIdOf(evaluationKey: string, identityDigest: string): string {
    return `mev-${sha(this.digest, { evaluationKey, identityDigest }).slice(0, 32)}`
  }

  /** 设备级受控串行化（PG advisory xact lock；SQLite 单写者） */
  private async serialise(tx: SqlDatabase, equipmentId: string): Promise<void> {
    if (tx.dialect !== 'postgres') return
    const hex = sha(this.digest, `forgepulse.metric.persist\u0000${equipmentId}`)
    await tx.get('SELECT pg_advisory_xact_lock(?, ?) AS locked', [Number.parseInt(hex.slice(0, 7), 16), Number.parseInt(hex.slice(7, 14), 16)])
  }

  /* ---------------- 计算 + 落库 ---------------- */

  /**
   * 正式评价（会落库）：写 `metric_evaluation` + 证据 + 成功审计（同一事务）。
   */
  async evaluate(db: SqlDatabase, request: OeeEvaluationRequest): Promise<OeeEvaluationResult> {
    return this.runEvaluation(db, request, 'persist')
  }

  /**
   * **只读预览**（W6 `forgepulse.oee.evaluate`）：用与正式评价**完全相同**的权威输入加载与 W4 计算，
   * 但**不写任何表**（不写 `metric_evaluation` / 证据 / 审计），也不要求 `metric.persist`（只需设备读权限）。
   *
   * 目的：只读能力不得通过"会落库的 HTTP POST"冒充，也不能因此产生正式评价记录。
   */
  async preview(
    db: SqlDatabase,
    request: OeeEvaluationRequest,
    options: { preAuthorized?: AuthenticatedActor } = {},
  ): Promise<OeeEvaluationResult> {
    return this.runEvaluation(db, request, 'preview', options)
  }

  private async runEvaluation(
    db: SqlDatabase,
    request: OeeEvaluationRequest,
    mode: 'persist' | 'preview',
    options: { preAuthorized?: AuthenticatedActor } = {},
  ): Promise<OeeEvaluationResult> {
    const base = (overrides: Partial<OeeEvaluationResult> & { ok: boolean; code: MetricEvaluationErrorCode | null; issues: readonly MetricEvaluationIssue[] }): OeeEvaluationResult => ({
      equipmentId: request.equipmentId,
      window: request.window,
      evaluationAt: request.evaluationAt,
      metrics: emptyMetrics(),
      segments: [],
      diagnostics: [],
      basis: { statisticalBasis: 'WINDOW', runTimeDefinition: '' },
      evaluatedFacts: null,
      identity: null,
      snapshotDigest: null,
      persisted: [],
      idempotentReplay: false,
      audit: { operation: METRIC_PERSIST_OPERATION, auditId: null, auditDegraded: false },
      ...overrides,
    })

    if (!Number.isFinite(request.window?.from) || !Number.isFinite(request.window?.to) || request.window.to <= request.window.from) {
      return base({
        ok: false,
        code: 'METRIC_WINDOW_INVALID',
        issues: [{ code: 'METRIC_WINDOW_INVALID', path: 'window', message: '评价窗口必须是非空半开区间 [from, to)' }],
      })
    }
    if (!Number.isFinite(request.evaluationAt)) {
      return base({
        ok: false,
        code: 'METRIC_WINDOW_INVALID',
        issues: [{ code: 'METRIC_WINDOW_INVALID', path: 'evaluationAt', message: '必须显式提供评价时刻（不得使用当前时间）' }],
      })
    }

    type Outcome =
      | { rejected: true; code: MetricEvaluationErrorCode; issues: readonly MetricEvaluationIssue[]; computed?: OeeEvaluation; factSet?: EvaluatedFactSet; identity?: EvaluationIdentity }
      | { rejected: false; computed: OeeEvaluation; factSet: EvaluatedFactSet; identity: EvaluationIdentity; persisted: readonly MetricEvaluationDto[]; idempotentReplay: boolean; auditId: string | null; auditDegraded: boolean }

    let outcome: Outcome
    try {
      // 注意：不能用 `'db' in tx` 判定（SqliteDatabase 内部也有私有字段 db），因此显式传两个参数
      const run = async (exec: SqlDatabase, tx?: FactTransaction): Promise<Outcome> => {
        // 只读预览不参与写并发串行化（不写库，无需设备级锁）
        if (mode === 'persist') await this.serialise(exec, request.equipmentId)

        // ① 认证 + 授权（正式评价需 `metric.persist`；只读预览只需设备读权限）
        //    只读预览可由**已授权**的上层（W6 Gateway，已完成 B3 认证与对象级授权）传入 preAuthorized actor，
        //    避免"已授权还要有凭据"的重复校验；actor 带 B3 私有 brand，无法被外部伪造。
        // 认证时刻：Cookie 会话必须用**服务端可信 authAt**（客户端 evaluationAt 不得影响授权）；
        // Bearer 路径保持原语义（at = evaluationAt）。
        const authAt = request.actor !== undefined ? (request.authAt ?? request.actor.authenticatedAt) : request.evaluationAt
        const auth = options.preAuthorized !== undefined
          ? { actor: options.preAuthorized, issues: [] as const }
          : await this.identity.resolveActorFor(exec, {
              token: request.token,
              ...(request.actor !== undefined ? { actor: request.actor } : {}),
              at: authAt,
              ...(request.runtime ? { runtime: request.runtime } : {}),
            })
        if (!auth.actor) {
          return { rejected: true as const, code: 'METRIC_AUTH_FAILED' as const, issues: auth.issues.map(toIssue) }
        }
        const actor: AuthenticatedActor = auth.actor
        const decision = options.preAuthorized !== undefined
          ? { ok: true as const, issues: [] as const }
          : await this.identity.authorize(exec, {
              actor,
              action: mode === 'persist' ? 'metric.persist' : 'fact.read',
              equipmentId: request.equipmentId,
              at: authAt,
            })
        if (!decision.ok) {
          return { rejected: true as const, code: 'METRIC_AUTH_FAILED' as const, issues: decision.issues.map(toIssue) }
        }

        // ② 读取业务事实（B2 单条 JOIN 语句；历史 revision 全保留，交由 W4 判定角色）
        const loaded = await this.facts.loadWindow(exec, {
          equipmentId: request.equipmentId,
          window: request.window,
          kinds: CONSUMED_FACT_KINDS,
        })
        if (!loaded.ok) {
          return {
            rejected: true as const,
            code: 'METRIC_FACT_INTEGRITY_FAILED' as const,
            issues: loaded.issues.map((issue) => ({ code: issue.code, path: issue.path, message: issue.message })),
          }
        }

        // ③ 权威输入（W5-C-R01）：策略按引用加载核验；班次/缺口来自持久化来源；估算策略 fail-closed
        const inputIssueCodes: Record<EvaluationInputIssue['code'], MetricEvaluationErrorCode> = {
          METRIC_INPUT_CLIENT_DECLARED: 'METRIC_INPUT_CLIENT_DECLARED',
          METRIC_INPUT_SOURCE_UNAVAILABLE: 'METRIC_INPUT_SOURCE_UNAVAILABLE',
          METRIC_SHIFT_FACT_INVALID: 'METRIC_SHIFT_FACT_INVALID',
          METRIC_POLICY_NOT_FOUND: 'METRIC_POLICY_REJECTED',
          METRIC_POLICY_NOT_APPROVED: 'METRIC_POLICY_REJECTED',
          METRIC_POLICY_CONTENT_MISMATCH: 'METRIC_POLICY_REJECTED',
          METRIC_POLICY_SCOPE_FORBIDDEN: 'METRIC_POLICY_REJECTED',
          METRIC_POLICY_INVALID: 'METRIC_POLICY_REJECTED',
        }
        const rejectWith = (issues: readonly EvaluationInputIssue[]) => {
          const code = inputIssueCodes[issues[0].code]
          return {
            rejected: true as const,
            code,
            issues: issues.map((issue) => ({ code: issue.code, path: issue.path, message: issue.message })),
          }
        }

        const policyRefs = request.policyRefs ?? {}
        const conflictPolicies = await loadConflictPolicies(exec, {
          equipmentId: request.equipmentId,
          refs: policyRefs,
          digest: this.digest,
        })
        if (!conflictPolicies.ok) return rejectWith(conflictPolicies.issues)

        let approvalPolicy: IdealCycleApprovalPolicy | null = null
        if (policyRefs.approval) {
          const loadedApproval = await loadApprovalPolicy(exec, { ref: policyRefs.approval, path: 'policyRefs.approval', digest: this.digest })
          if (!loadedApproval.ok) return rejectWith(loadedApproval.issues)
          approvalPolicy = loadedApproval.value
        }

        // 估算策略：无持久化权威来源 → 请求估算即 fail-closed（ESTIMATED 在正式路径不可达）
        if (request.requestEstimation === true) {
          const estimation = estimationPolicySource()
          return rejectWith(estimation.ok ? [] : estimation.issues)
        }

        // 班次：来自 B2 事实账本（不接受客户端声明）
        const occurrencesLoaded = occurrencesFromLedger(loaded.entries, { equipmentId: request.equipmentId })
        if (!occurrencesLoaded.ok) return rejectWith(occurrencesLoaded.issues)

        // 采集缺口：来自 data_gap（不接受客户端声明）
        const gapsLoaded = await loadGaps(exec, { equipmentId: request.equipmentId, window: request.window })
        if (!gapsLoaded.ok) return rejectWith(gapsLoaded.issues)

        const policies: OeePolicies = {
          state: conflictPolicies.value.state,
          downtime: conflictPolicies.value.downtime,
          context: conflictPolicies.value.context,
          cycle: conflictPolicies.value.cycle,
          approval: approvalPolicy,
        }

        // ④ W4 冻结计算（不复制公式）
        const computed = evaluateOee({
          equipmentId: request.equipmentId,
          window: request.window,
          evaluationAt: request.evaluationAt,
          facts: loaded.entries.map((entry) => entry.fact),
          occurrences: occurrencesLoaded.value,
          gaps: gapsLoaded.value,
          policies,
          // 正式路径不提供估算策略（无持久化权威来源）
          estimationPolicy: null,
          digest: this.digest,
          contextRef: request.contextRef ?? null,
        })

        // ④ 受检集合（F05）
        const factSet = buildEvaluatedFactSet({
          equipmentId: request.equipmentId,
          window: request.window,
          entries: loaded.entries,
          evaluation: computed,
          digest: this.digest,
        })
        if (factSet.counts.unclassified > 0) {
          return {
            rejected: true as const,
            code: 'METRIC_FACT_SET_INCOMPLETE' as const,
            issues: [
              {
                code: 'METRIC_FACT_SET_INCOMPLETE',
                path: 'evaluatedFacts',
                message: `受检集合存在 ${factSet.counts.unclassified} 条无法归类的事实：拒绝落库（不得半可信）`,
              },
            ],
            computed,
            factSet,
          }
        }

        // ⑤ 身份（§2.5a）
        const plannedStops = loaded.entries
          .filter((entry) => entry.fact.kind === 'planned.stop')
          .map((entry) => ({
            stopId: entry.fact.factId,
            fromAt: entry.fact.effectiveFrom,
            toAt: entry.fact.effectiveTo ?? request.window.to,
            reasonRef: typeof (entry.fact.payload as Record<string, unknown>).reasonRef === 'string'
              ? ((entry.fact.payload as Record<string, unknown>).reasonRef as string)
              : null,
            confirmed: entry.fact.status === 'CONFIRMED',
            factId: entry.fact.factId,
            revision: entry.fact.revision,
            contentDigest: entry.contentDigest,
          }))
        const identity = buildEvaluationIdentity({
          evaluation: computed,
          evaluatedFacts: factSet,
          gaps: gapsLoaded.value,
          occurrences: occurrencesLoaded.value,
          plannedStops,
          policies,
          estimationPolicy: null,
          digest: this.digest,
        })

        // ⑥ 不可计算 → 拒绝落库（保留四态 readiness 与原因）
        const notComputable = METRIC_KEYS.filter((key) => !['READY', 'ESTIMATED'].includes(computed.metrics[key].readiness))
        if (notComputable.length > 0) {
          return {
            rejected: true as const,
            code: 'METRIC_NOT_COMPUTABLE' as const,
            issues: notComputable.map((key) => ({
              code: 'METRIC_NOT_COMPUTABLE',
              path: `metrics.${key}.readiness`,
              message: `${key} readiness=${computed.metrics[key].readiness}（${computed.metrics[key].reasons.join('；') || computed.metrics[key].reasonCodes.join(',')}）：禁止落库为正式值`,
            })),
            computed,
            factSet,
            identity,
          }
        }

        // 只读预览：返回计算结果与证据，**不写库、不写审计**
        if (mode === 'preview') {
          return {
            rejected: false as const,
            computed,
            factSet,
            identity,
            persisted: [],
            idempotentReplay: false,
            auditId: null,
            auditDegraded: false,
          }
        }

        // ⑦ 持久化（幂等 / 追加 revision / 同身份异结果拒绝）
        const persisted = await this.persist(tx as FactTransaction, {
          actor,
          request,
          computed,
          factSet,
          identity,
          gaps: gapsLoaded.value,
          occurrences: occurrencesLoaded.value,
          policies,
        })
        if ('conflict' in persisted) {
          return {
            rejected: true as const,
            code: 'METRIC_IDENTITY_RESULT_MISMATCH' as const,
            issues: persisted.conflict,
            computed,
            factSet,
            identity,
          }
        }

        // ⑧ 成功审计（同一事务；失败抛 BusinessAuditError → 整体回滚）
        const isCurrent = request.basisMode === 'CURRENT'
        const persistOperation = isCurrent ? 'business.metric.re_evaluate' : METRIC_PERSIST_OPERATION
        const auditDetail = {
          equipmentId: request.equipmentId,
          window: request.window,
          evaluationAt: request.evaluationAt,
          identityDigest: identity.digest,
          factSetDigest: factSet.setDigest,
          snapshotDigest: computed.snapshotDigest,
          basisMode: isCurrent ? 'CURRENT' : 'ORIGINAL',
          metrics: METRIC_KEYS.map((key) => ({
            metricKey: key,
            value: computed.metrics[key].value,
            readiness: computed.metrics[key].readiness,
            resultDigest: computed.metrics[key].resultDigest,
          })),
          evaluatedFacts: factSet.counts,
        }
        const audit = persisted.idempotentReplay
          ? { auditId: await this.replayAuditId(exec, persistOperation, persisted.rows[0]?.evaluationId ?? ''), auditDegraded: false }
          : isCurrent
            ? await this.audit.recordReEvaluation(tx as FactTransaction, {
                operation: persistOperation,
                targetKind: 'metric_evaluation',
                targetId: persisted.rows.find((row) => row.metricKey === 'oee')?.evaluationId ?? persisted.rows[0]?.evaluationId ?? '',
                fromVersion: persisted.rows[0]?.revision === undefined ? null : `r${Math.max(1, (persisted.rows[0]?.revision ?? 1) - 1)}`,
                toVersion: `r${persisted.rows[0]?.revision ?? 1}`,
                scopeEquipmentId: request.equipmentId,
                actor,
                detail: auditDetail,
              })
            : await this.audit.recordSuccessWrite(tx as FactTransaction, {
              operation: persistOperation,
              targetKind: 'metric_evaluation',
              targetId: persisted.rows.find((row) => row.metricKey === 'oee')?.evaluationId ?? persisted.rows[0]?.evaluationId ?? '',
              fromVersion: null,
              toVersion: `r${persisted.rows[0]?.revision ?? 1}`,
              scopeEquipmentId: request.equipmentId,
              actor,
              detail: auditDetail,
            })

        return {
          rejected: false as const,
          computed,
          factSet,
          identity,
          persisted: persisted.rows.map(toDto(computed, identity, request.basisMode === 'CURRENT' ? 'CURRENT' : 'ORIGINAL')),
          idempotentReplay: persisted.idempotentReplay,
          auditId: audit.auditId,
          auditDegraded: audit.auditDegraded,
        }
      }
      outcome =
        mode === 'persist'
          ? await withFactTransaction(db, async (tx) => run(tx.db, tx))
          : await db.readOnly(async (ro) => run(ro))
    } catch (err) {
      const auditFailed = (err as Error)?.name === 'BusinessAuditError' || (err as { code?: string })?.code === 'BUSINESS_AUDIT_FAILED'
      const code: MetricEvaluationErrorCode = auditFailed ? 'BUSINESS_AUDIT_FAILED' : 'METRIC_FACT_INTEGRITY_FAILED'
      return base({
        ok: false,
        code,
        issues: [{ code, path: '$', message: String((err as Error)?.message ?? err).slice(0, 240) }],
      })
    }

    if (outcome.rejected) {
      return base({
        ok: false,
        code: outcome.code,
        issues: outcome.issues,
        ...(outcome.computed === undefined ? {} : metricsOf(outcome.computed)),
        ...(outcome.computed === undefined
          ? {}
          : { segments: outcome.computed.segments, diagnostics: outcome.computed.diagnostics, basis: outcome.computed.basis, snapshotDigest: outcome.computed.snapshotDigest }),
        evaluatedFacts: outcome.factSet ?? null,
        identity: outcome.identity ?? null,
      })
    }
    return base({
      ok: true,
      code: null,
      issues: [],
      ...metricsOf(outcome.computed),
      segments: outcome.computed.segments,
      diagnostics: outcome.computed.diagnostics,
      basis: outcome.computed.basis,
      evaluatedFacts: outcome.factSet,
      identity: outcome.identity,
      snapshotDigest: outcome.computed.snapshotDigest,
      persisted: outcome.persisted,
      idempotentReplay: outcome.idempotentReplay,
      audit: { operation: request.basisMode === 'CURRENT' ? 'business.metric.re_evaluate' : METRIC_PERSIST_OPERATION, auditId: outcome.auditId, auditDegraded: outcome.auditDegraded },
    })
  }

  /** 重放审计（同目标已有成功审计 → 复用，避免无限堆积） */
  private async replayAuditId(exec: SqlDatabase, operation: string, evaluationId: string): Promise<string | null> {
    const row = await exec.get<{ audit_id: string }>(
      `SELECT audit_id FROM config_audit WHERE target_kind = 'metric_evaluation' AND target_id = ? AND operation = ? AND result = 'success' ORDER BY audit_id ASC LIMIT 1`,
      [evaluationId, operation],
    )
    return row?.audit_id ?? null
  }

  /* ---------------- 持久化细节 ---------------- */

  private async persist(
    tx: FactTransaction,
    input: {
      actor: AuthenticatedActor
      request: OeeEvaluationRequest
      computed: OeeEvaluation
      factSet: EvaluatedFactSet
      identity: EvaluationIdentity
      gaps: readonly TimeGap[]
      occurrences: readonly ShiftOccurrence[]
      policies: OeePolicies
    },
  ): Promise<{ rows: PersistRow[]; idempotentReplay: boolean } | { conflict: readonly MetricEvaluationIssue[] }> {
    const exec = tx.db
    const { computed, factSet, identity, request, actor, gaps, occurrences, policies } = input
    const rows: PersistRow[] = []
    let idempotentReplay = false

    for (const metricKey of METRIC_KEYS) {
      const metric = computed.metrics[metricKey]
      const evaluationKey = this.evaluationKeyOf({
        equipmentId: request.equipmentId,
        metricKey,
        window: request.window,
        statisticalBasis: computed.basis.statisticalBasis,
        contextRef: request.contextRef ?? null,
      })
      const evaluationId = this.evaluationIdOf(evaluationKey, identity.digest)

      const existing = await exec.get<{ revision: number; result_digest: string; snapshot_digest: string; evaluation_id: string }>(
        'SELECT revision, result_digest, snapshot_digest, evaluation_id FROM metric_evaluation WHERE evaluation_key = ? AND identity_digest = ?',
        [evaluationKey, identity.digest],
      )
      if (existing) {
        // 同身份：结果/快照必须完全一致，否则视为非确定性 → 拒绝（不覆盖、不新增）
        if (existing.result_digest !== metric.resultDigest || existing.snapshot_digest !== computed.snapshotDigest) {
          return {
            conflict: [
              {
                code: 'METRIC_IDENTITY_RESULT_MISMATCH',
                path: `metrics.${metricKey}`,
                message: `同评价身份但结果不一致（既有 ${existing.result_digest.slice(0, 12)}…/${existing.snapshot_digest.slice(0, 12)}…，本次 ${metric.resultDigest.slice(0, 12)}…/${computed.snapshotDigest.slice(0, 12)}…）：拒绝落库`,
              },
            ],
          }
        }
        idempotentReplay = true
        rows.push({ evaluationKey, metricKey, evaluationId: existing.evaluation_id, revision: Number(existing.revision) })
        continue
      }

      const latest = await exec.get<{ revision: number }>('SELECT MAX(revision) AS revision FROM metric_evaluation WHERE evaluation_key = ?', [evaluationKey])
      const revision = Number(latest?.revision ?? 0) + 1
      const snapshotJson = JSON.stringify(computed.snapshot)
      const replayInput = JSON.stringify({
        replayInputVersion: 'replay-input@1',
        equipmentId: request.equipmentId,
        window: request.window,
        evaluationAt: request.evaluationAt,
        statisticalBasis: computed.basis.statisticalBasis,
        contextRef: request.contextRef ?? null,
        // W5-C-R01：Replay 输入只记录**权威来源解析后**的实际输入（策略内容 + 班次 + 缺口）
        gaps: gaps.map((gap) => ({ from: gap.fromAt, to: gap.toAt })),
        occurrences,
        policies,
        estimationPolicy: null,
        evaluatedFacts: factSet.facts.map((ref) => ({
          factId: ref.factId,
          revision: ref.revision,
          contentDigest: ref.contentDigest,
          kind: ref.kind,
          status: ref.status,
          roles: [...ref.roles].sort(),
        })),
        evaluatedFactSetDigest: factSet.setDigest,
        rolePartitionDigest: factSet.rolePartitionDigest,
        formula: { definitionVersion: computed.definitionVersion, snapshotVersion: METRIC_SNAPSHOT_VERSION },
        identity: identity.digest,
        resultDigests: Object.fromEntries(METRIC_KEYS.map((key) => [key, computed.metrics[key].resultDigest])),
        snapshotDigest: computed.snapshotDigest,
      })

      await exec.run(
        `INSERT INTO metric_evaluation (
           evaluation_key, revision, evaluation_id, metric_key, equipment_id, window_from_ms, window_to_ms, context_ref,
           definition_version, statistical_basis, value, readiness, reason_codes, missing_inputs, input_facts_digest,
           input_digest, identity_digest, fact_set_digest, result_digest, snapshot_json, snapshot_digest, replay_input_json,
           replay_input_digest, replayability, basis_mode, evaluation_at_ms, created_at_ms, recorded_by)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [
          evaluationKey,
          revision,
          evaluationId,
          metricKey,
          request.equipmentId,
          request.window.from,
          request.window.to,
          request.contextRef ?? null,
          computed.definitionVersion,
          computed.basis.statisticalBasis,
          metric.value,
          metric.readiness,
          JSON.stringify(metric.reasonCodes),
          JSON.stringify(metric.missingInputs),
          metric.inputFactsDigest,
          metric.inputDigest,
          identity.digest,
          factSet.setDigest,
          metric.resultDigest,
          snapshotJson,
          computed.snapshotDigest,
          replayInput,
          sha(this.digest, JSON.parse(replayInput)),
          // R-C1 原始恢复能力：受检集合每条都带 contentDigest → COMPLETE
          'COMPLETE',
          request.basisMode === 'CURRENT' ? 'CURRENT' : 'ORIGINAL',
          request.evaluationAt,
          request.evaluationAt,
          actor.subject,
        ],
      )
      // 证据（覆盖整个受检集合，含角色）
      for (const ref of factSet.facts) {
        await exec.run(
          `INSERT INTO metric_evaluation_evidence (evaluation_key, revision, fact_id, fact_revision, content_digest, roles, used_by)
           VALUES (?,?,?,?,?,?,?)`,
          [
            evaluationKey,
            revision,
            ref.factId,
            ref.revision,
            ref.contentDigest,
            JSON.stringify([...ref.roles].sort()),
            JSON.stringify(ref.roles.includes('adopted') ? [metricKey] : []),
          ],
        )
      }
      rows.push({ evaluationKey, metricKey, evaluationId, revision })
    }
    return { rows, idempotentReplay }
  }

  /* ---------------- 查询（只读） ---------------- */

  async latest(db: SqlDatabase, input: OeeQueryRequest): Promise<OeeQueryResult> {
    return this.query(db, input, 'latest')
  }

  async history(db: SqlDatabase, input: OeeQueryRequest): Promise<OeeQueryResult> {
    return this.query(db, input, 'history')
  }

  /**
   * 最近一次正式评价（**只读**，不改变评价公式）：不要求调用方知道评价窗口，
   * 取该设备 `evaluation_at_ms` 最新的一组指标，并如实返回其**实际**评价窗口。
   */
  async latestAny(db: SqlDatabase, input: Omit<OeeQueryRequest, 'window'> & { window?: OeeQueryRequest['window'] }): Promise<OeeQueryResult> {
    return db.readOnly(async (ro) => {
      const empty: OeeQueryResult = {
        ok: false, code: null, issues: [], equipmentId: input.equipmentId,
        window: { from: 0, to: 0 }, metrics: [], history: [], idempotentReplay: false,
        audit: { operation: METRIC_PERSIST_OPERATION, auditId: null, auditDegraded: false },
      }
      const auth = await this.identity.resolveActorFor(ro, { token: input.token, actor: (input as { actor?: AuthenticatedActor }).actor, at: ((input as { actor?: AuthenticatedActor }).actor?.authenticatedAt ?? input.at), ...(input.runtime ? { runtime: input.runtime } : {}) })
      if (!auth.actor) return { ...empty, code: 'METRIC_AUTH_FAILED', issues: auth.issues.map(toIssue) }
      const decision = await this.identity.authorize(ro, { actor: auth.actor, action: 'fact.read', equipmentId: input.equipmentId, at: input.at })
      if (!decision.ok) return { ...empty, code: 'METRIC_AUTH_FAILED', issues: decision.issues.map(toIssue) }
      const newest = await ro.get<{ window_from_ms: number; window_to_ms: number }>(
        `SELECT window_from_ms, window_to_ms FROM metric_evaluation WHERE equipment_id = ?
          ORDER BY evaluation_at_ms DESC, revision DESC LIMIT 1`,
        [input.equipmentId],
      )
      if (!newest) return { ...empty, code: 'METRIC_EVALUATION_NOT_FOUND', issues: [{ code: 'METRIC_EVALUATION_NOT_FOUND', message: '该设备暂无正式评价', path: 'window' } as never] }
      return this.query(ro, { ...input, window: { from: Number(newest.window_from_ms), to: Number(newest.window_to_ms) } }, 'latest')
    })
  }

  private async query(db: SqlDatabase, input: OeeQueryRequest, mode: 'latest' | 'history'): Promise<OeeQueryResult> {
    const empty: OeeQueryResult = {
      ok: false,
      code: null,
      issues: [],
      equipmentId: input.equipmentId,
      window: input.window,
      metrics: [],
      history: [],
      idempotentReplay: false,
      audit: { operation: METRIC_PERSIST_OPERATION, auditId: null, auditDegraded: false },
    }
    return db.readOnly(async (ro) => {
      const auth = await this.identity.resolveActorFor(ro, { token: input.token, actor: (input as { actor?: AuthenticatedActor }).actor, at: ((input as { actor?: AuthenticatedActor }).actor?.authenticatedAt ?? input.at), ...(input.runtime ? { runtime: input.runtime } : {}) })
      if (!auth.actor) {
        return { ...empty, code: 'METRIC_AUTH_FAILED', issues: auth.issues.map(toIssue) }
      }
      const decision = await this.identity.authorize(ro, { actor: auth.actor, action: 'fact.read', equipmentId: input.equipmentId, at: input.at })
      if (!decision.ok) {
        return { ...empty, code: 'METRIC_AUTH_FAILED', issues: decision.issues.map(toIssue) }
      }
      const rows = await ro.all<Record<string, unknown>>(
        `SELECT revision, evaluation_id, metric_key, value, readiness, reason_codes, missing_inputs, input_digest,
                identity_digest, fact_set_digest, result_digest, snapshot_digest, replayability, basis_mode, evaluation_at_ms
           FROM metric_evaluation
          WHERE equipment_id = ? AND window_from_ms = ? AND window_to_ms = ?
          ORDER BY metric_key ASC, revision DESC`,
        [input.equipmentId, input.window.from, input.window.to],
      )
      const parse = (raw: unknown): unknown => {
        if (typeof raw !== 'string') return raw
        try {
          return JSON.parse(raw)
        } catch {
          return raw
        }
      }
      const mapped = rows.map((row) => ({
        revision: Number(row.revision),
        evaluationId: String(row.evaluation_id),
        metricKey: String(row.metric_key) as MetricKey,
        value: row.value === null || row.value === undefined ? null : Number(row.value),
        readiness: String(row.readiness) as MetricEvaluation['readiness'],
        reasonCodes: parse(row.reason_codes) as string[],
        // 历史行只持久化 reasonCodes（稳定码）；人类可读 reasons 属于当次计算 DTO，不落库以免文案漂移
        reasons: [] as string[],
        missingInputs: parse(row.missing_inputs) as string[],
        inputDigest: String(row.input_digest),
        identityDigest: String(row.identity_digest),
        factSetDigest: String(row.fact_set_digest),
        resultDigest: String(row.result_digest),
        snapshotDigest: String(row.snapshot_digest),
        replayability: String(row.replayability) as 'COMPLETE' | 'PARTIAL' | 'IRRECOVERABLE',
        basisMode: String(row.basis_mode) as 'ORIGINAL' | 'CURRENT',
        evaluationAt: Number(row.evaluation_at_ms),
      }))
      if (mapped.length === 0) {
        return { ...empty, code: 'METRIC_EVALUATION_NOT_FOUND', issues: [{ code: 'METRIC_EVALUATION_NOT_FOUND', path: 'evaluation', message: '该设备/窗口尚无正式 OEE 评价' }] }
      }
      const latest = mode === 'latest' ? mapped.filter((row, index) => mapped.findIndex((other) => other.metricKey === row.metricKey) === index) : []
      return {
        ...empty,
        ok: true,
        metrics: latest,
        history: mode === 'history' ? mapped : [],
      }
    })
  }
}

export interface OeeQueryRequest {
  equipmentId: string
  window: { from: number; to: number }
  at: number
  token: string
  runtime?: TestGateRuntimeConfig
}

export interface OeeQueryResult {
  ok: boolean
  code: MetricEvaluationErrorCode | null
  issues: readonly MetricEvaluationIssue[]
  equipmentId: string
  window: { from: number; to: number }
  metrics: readonly MetricEvaluationDto[]
  history: readonly MetricEvaluationDto[]
  idempotentReplay: boolean
  audit: { operation: string; auditId: string | null; auditDegraded: boolean }
}

/* ------------------------------------------------------------------ */
/* 辅助                                                                */
/* ------------------------------------------------------------------ */

function toIssue(issue: { code: string; path: string; message: string }): MetricEvaluationIssue {
  return { code: issue.code, path: issue.path, message: issue.message }
}

function emptyMetrics(): OeeEvaluationResult['metrics'] {
  return Object.fromEntries(
    METRIC_KEYS.map((key) => [
      key,
      { metricKey: key, value: null, readiness: 'INSUFFICIENT_DATA' as const, reasonCodes: [], reasons: [], missingInputs: [], evidenceRefs: [] },
    ]),
  ) as unknown as OeeEvaluationResult['metrics']
}

function metricsOf(computed: OeeEvaluation): Pick<OeeEvaluationResult, 'metrics'> {
  return {
    metrics: Object.fromEntries(
      METRIC_KEYS.map((key) => {
        const metric = computed.metrics[key]
        return [
          key,
          {
            metricKey: key,
            value: metric.value,
            readiness: metric.readiness,
            reasonCodes: metric.reasonCodes,
            reasons: metric.reasons,
            missingInputs: metric.missingInputs,
            evidenceRefs: metric.evidenceRefs,
          },
        ]
      }),
    ) as OeeEvaluationResult['metrics'],
  }
}

function toDto(computed: OeeEvaluation, identity: EvaluationIdentity, basisMode: 'ORIGINAL' | 'CURRENT'): (row: PersistRow) => MetricEvaluationDto {
  return (row) => {
    const metric = computed.metrics[row.metricKey]
    return {
      metricKey: row.metricKey,
      evaluationId: row.evaluationId,
      revision: row.revision,
      value: metric.value,
      readiness: metric.readiness,
      reasonCodes: metric.reasonCodes,
      reasons: metric.reasons,
      missingInputs: metric.missingInputs,
      resultDigest: metric.resultDigest,
      inputDigest: metric.inputDigest,
      identityDigest: identity.digest,
      factSetDigest: identity.evaluatedFactSetDigest,
      evaluationAt: computed.evaluationAt,
      snapshotDigest: computed.snapshotDigest,
      replayability: 'COMPLETE',
      basisMode,
    }
  }
}

export { factContentDigest }
