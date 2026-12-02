/**
 * P010 W5-C-R01 · 正式评价的**权威输入来源**（不信任 HTTP 客户端声明）
 *
 * 背景（W5-C-R01 核查结论）：
 *
 * | 输入 | 客户端声明是否可信 | 权威持久化来源 | 本模块处理 |
 * | --- | --- | --- | --- |
 * | `policies.*`（冲突裁决策略） | ✗（可伪造 APPROVED/批准人/内容） | `business_policy`（012，含 status/approved_by/approved_at/scope/content_digest） | 按 `(policyId, version)` 加载 + 重算内容摘要 + 校验批准状态、批准人/时间、设备适用范围 |
 * | `policies.approval`（标准节拍批准策略） | ✗ | `business_approval_policy`（012） | 同上（bindings + content_digest） |
 * | `occurrences`（班次） | ✗（可伪造班次/休息/跨午夜） | **B2 事实账本** `shift.occurrence`（B5 已用同一来源） | 由本次已加载的事实集合投影，忽略客户端声明 |
 * | `gaps`（采集缺口） | ✗（可伪造/抹掉缺口以获取 READY） | `data_gap`（采集侧权威记录，P004/P005 写入） | 按设备 + 窗口裁剪加载，忽略客户端声明 |
 * | `estimationPolicy`（估算策略） | ✗ | **无任何持久化来源** | **fail-closed**：正式评价不接受估算策略 → `ESTIMATED` 在正式落库路径不可达，返回 `METRIC_INPUT_SOURCE_UNAVAILABLE`（登记决策点，不新建策略管理体系） |
 *
 * 摘要口径（本模块声明并固化的存储校验口径，用于检测"同 `policyId@version` 换内容"）：
 *  - `business-policy-content@1`：`sha256(canonical({contract, policyId, version, kind, status, approvedBy, approvedAt, scopeKinds, scopeEquipmentIds, precedence}))`
 *  - `business-approval-policy-content@1`：`sha256(canonical({contract, policyId, version, status, approvedBy, approvedAt, bindings}))`
 *
 * 注意：`business_policy` / `business_approval_policy` 目前**没有应用内发布入口**（治理/配置流程负责写入）。
 * 本模块只做**读取与核验**，不新增写入路径、不新建策略管理体系。
 */

import type { SqlDatabase } from '../db/database'
import { canonicalStringify } from '../../../src/models/process/canonical'
import type {
  ConflictPolicy,
  DigestProvider,
  FactKind,
  FactSource,
  IdealCycleApprovalPolicy,
  ShiftOccurrence,
} from '../../../src/models/operations'
import type { FactHistoryEntry } from './factRepository'

/* ------------------------------------------------------------------ */
/* 类型                                                                */
/* ------------------------------------------------------------------ */

export type EvaluationInputErrorCode =
  /** 客户端声明了不得由客户端决定的输入（policies/estimationPolicy/occurrences/gaps） */
  | 'METRIC_INPUT_CLIENT_DECLARED'
  /** 引用的策略在持久化来源中不存在 */
  | 'METRIC_POLICY_NOT_FOUND'
  /** 策略存在但未批准 / 缺批准人 / 缺批准时间 */
  | 'METRIC_POLICY_NOT_APPROVED'
  /** 策略内容与其固化摘要不一致（被改写） */
  | 'METRIC_POLICY_CONTENT_MISMATCH'
  /** 策略不适用于本设备 */
  | 'METRIC_POLICY_SCOPE_FORBIDDEN'
  /** 策略行结构非法（JSON 损坏/scope 为空/未知 kind） */
  | 'METRIC_POLICY_INVALID'
  /** 输入来源不可用（如估算策略无持久化来源） */
  | 'METRIC_INPUT_SOURCE_UNAVAILABLE'
  /** 班次事实不满足物化契约（绝对时间非法） */
  | 'METRIC_SHIFT_FACT_INVALID'

export interface EvaluationInputIssue {
  code: EvaluationInputErrorCode
  path: string
  message: string
}

export type Loaded<T> = { ok: true; value: T; issues: readonly EvaluationInputIssue[] } | { ok: false; value: null; issues: readonly EvaluationInputIssue[] }

export interface PolicyRefInput {
  policyId: string
  version: string
}

/** 允许由客户端指定的**引用**（只引用，不指定内容） */
export interface EvaluationPolicyRefs {
  state?: PolicyRefInput | null
  downtime?: PolicyRefInput | null
  context?: PolicyRefInput | null
  cycle?: PolicyRefInput | null
  approval?: PolicyRefInput | null
}

/** 客户端请求体中**禁止**出现的字段（必须来自持久化权威来源） */
export const CLIENT_FORBIDDEN_INPUT_KEYS = ['policies', 'estimationPolicy', 'occurrences', 'gaps'] as const

/* ------------------------------------------------------------------ */
/* 摘要口径                                                            */
/* ------------------------------------------------------------------ */

const POLICY_DIGEST_CONTRACT = 'business-policy-content@1'
const APPROVAL_POLICY_DIGEST_CONTRACT = 'business-approval-policy-content@1'

function sha(digest: DigestProvider, value: unknown): string {
  return digest.sha256Hex(new TextEncoder().encode(canonicalStringify(value)))
}

export interface PolicyRow {
  policy_id: string
  version: string
  kind: string
  status: string
  approved_by: string | null
  approved_at_ms: number | string | null
  scope_kinds: string
  scope_equipment_ids: string
  precedence_json: string
  content_digest: string
}

export interface ApprovalPolicyRow {
  policy_id: string
  version: string
  status: string
  approved_by: string | null
  approved_at_ms: number | string | null
  bindings_json: string
  content_digest: string
}

function parseArray<T>(raw: string): T[] {
  try {
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? (parsed as T[]) : []
  } catch {
    return []
  }
}

/** 冲突策略内容摘要（校验口径，检测同 policyId@version 换内容） */
export function conflictPolicyContentDigest(row: PolicyRow, digest: DigestProvider): string {
  return sha(digest, {
    contract: POLICY_DIGEST_CONTRACT,
    policyId: row.policy_id,
    version: row.version,
    kind: row.kind,
    status: row.status,
    approvedBy: row.approved_by,
    approvedAt: row.approved_at_ms === null ? null : Number(row.approved_at_ms),
    scopeKinds: parseArray<string>(row.scope_kinds),
    scopeEquipmentIds: parseArray<string>(row.scope_equipment_ids),
    precedence: parseArray<{ source: string; rank: number }>(row.precedence_json),
  })
}

/** 标准节拍批准策略内容摘要 */
export function approvalPolicyContentDigest(row: ApprovalPolicyRow, digest: DigestProvider): string {
  return sha(digest, {
    contract: APPROVAL_POLICY_DIGEST_CONTRACT,
    policyId: row.policy_id,
    version: row.version,
    status: row.status,
    approvedBy: row.approved_by,
    approvedAt: row.approved_at_ms === null ? null : Number(row.approved_at_ms),
    bindings: parseArray<{ source: string; sourceRef: string; approvalRef: string }>(row.bindings_json),
  })
}

/* ------------------------------------------------------------------ */
/* 策略加载（business_policy / business_approval_policy）              */
/* ------------------------------------------------------------------ */

const KNOWN_FACT_SOURCES: readonly FactSource[] = ['MANUAL', 'PLC', 'SENSOR', 'RULE_DERIVED', 'MES', 'QMS', 'OTHER_SYSTEM']

/**
 * 按引用加载并核验一条冲突裁决策略。
 *
 * 核验顺序：存在性 → APPROVED + 批准人/时间 → 内容摘要重算 → 设备适用范围。
 * 任何一项不满足即 fail-closed（不返回可用于计算的策略对象）。
 */
export async function loadConflictPolicy(
  db: SqlDatabase,
  input: { equipmentId: string; ref: PolicyRefInput; path: string; digest: DigestProvider },
): Promise<Loaded<ConflictPolicy>> {
  const row = await db.get<PolicyRow>(
    `SELECT policy_id, version, kind, status, approved_by, approved_at_ms, scope_kinds, scope_equipment_ids,
            precedence_json, content_digest
       FROM business_policy WHERE policy_id = ? AND version = ?`,
    [input.ref.policyId, input.ref.version],
  )
  const fail = (code: EvaluationInputErrorCode, message: string): Loaded<ConflictPolicy> => ({
    ok: false,
    value: null,
    issues: [{ code, path: input.path, message }],
  })
  if (!row) {
    return fail('METRIC_POLICY_NOT_FOUND', `策略 ${input.ref.policyId}@${input.ref.version} 不存在（不得由客户端声明代替）`)
  }
  if (row.status !== 'APPROVED' || row.approved_by === null || row.approved_at_ms === null) {
    return fail(
      'METRIC_POLICY_NOT_APPROVED',
      `策略 ${row.policy_id}@${row.version} 状态=${row.status}、批准人=${String(row.approved_by)}、批准时间=${String(row.approved_at_ms)}：未批准的策略不得用于正式评价`,
    )
  }
  const recomputed = conflictPolicyContentDigest(row, input.digest)
  if (recomputed !== row.content_digest) {
    return fail(
      'METRIC_POLICY_CONTENT_MISMATCH',
      `策略 ${row.policy_id}@${row.version} 内容与其固化摘要不一致（存储 ${row.content_digest.slice(0, 12)}… / 重算 ${recomputed.slice(0, 12)}…）`,
    )
  }
  const scopeKinds = parseArray<string>(row.scope_kinds)
  const scopeEquipmentIds = parseArray<string>(row.scope_equipment_ids)
  if (scopeEquipmentIds.length === 0) {
    return fail('METRIC_POLICY_INVALID', `策略 ${row.policy_id}@${row.version} 未声明适用设备（不得隐式全局生效）`)
  }
  if (!scopeEquipmentIds.includes(input.equipmentId)) {
    return fail('METRIC_POLICY_SCOPE_FORBIDDEN', `策略 ${row.policy_id}@${row.version} 未授权用于设备 ${input.equipmentId}`)
  }
  const unknownKind = scopeKinds.find((kind) => !KNOWN_FACT_SOURCES.includes(kind as FactSource) && kind.length === 0)
  if (unknownKind !== undefined) {
    return fail('METRIC_POLICY_INVALID', `策略 ${row.policy_id}@${row.version} 的 scope_kinds 非法`)
  }
  const precedence = parseArray<{ source: string; rank: number }>(row.precedence_json).map((entry) => ({
    source: entry.source as FactSource,
    rank: Number(entry.rank),
  }))
  if (precedence.some((entry) => !KNOWN_FACT_SOURCES.includes(entry.source) || !Number.isFinite(entry.rank))) {
    return fail('METRIC_POLICY_INVALID', `策略 ${row.policy_id}@${row.version} 的来源优先级非法`)
  }
  return {
    ok: true,
    issues: [],
    value: {
      policyId: row.policy_id,
      version: row.version,
      status: 'APPROVED',
      approvedBy: row.approved_by,
      approvedAt: Number(row.approved_at_ms),
      scope: { kinds: scopeKinds as FactKind[], equipmentIds: scopeEquipmentIds },
      precedence,
    },
  }
}

/** 按引用加载并核验标准节拍批准策略（`business_approval_policy`） */
export async function loadApprovalPolicy(
  db: SqlDatabase,
  input: { ref: PolicyRefInput; path: string; digest: DigestProvider },
): Promise<Loaded<IdealCycleApprovalPolicy>> {
  const row = await db.get<ApprovalPolicyRow>(
    `SELECT policy_id, version, status, approved_by, approved_at_ms, bindings_json, content_digest
       FROM business_approval_policy WHERE policy_id = ? AND version = ?`,
    [input.ref.policyId, input.ref.version],
  )
  const fail = (code: EvaluationInputErrorCode, message: string): Loaded<IdealCycleApprovalPolicy> => ({
    ok: false,
    value: null,
    issues: [{ code, path: input.path, message }],
  })
  if (!row) return fail('METRIC_POLICY_NOT_FOUND', `批准策略 ${input.ref.policyId}@${input.ref.version} 不存在`)
  if (row.status !== 'APPROVED' || row.approved_by === null || row.approved_at_ms === null) {
    return fail('METRIC_POLICY_NOT_APPROVED', `批准策略 ${row.policy_id}@${row.version} 未批准（status=${row.status}）`)
  }
  const recomputed = approvalPolicyContentDigest(row, input.digest)
  if (recomputed !== row.content_digest) {
    return fail('METRIC_POLICY_CONTENT_MISMATCH', `批准策略 ${row.policy_id}@${row.version} 内容与其固化摘要不一致`)
  }
  const bindings = parseArray<{ source: string; sourceRef: string; approvalRef: string }>(row.bindings_json)
  if (bindings.some((entry) => !KNOWN_FACT_SOURCES.includes(entry.source as FactSource) || !entry.sourceRef || !entry.approvalRef)) {
    return fail('METRIC_POLICY_INVALID', `批准策略 ${row.policy_id}@${row.version} 的 bindings 非法`)
  }
  return {
    ok: true,
    issues: [],
    value: {
      policyId: row.policy_id,
      version: row.version,
      status: 'APPROVED',
      approvedBy: row.approved_by,
      approvedAt: Number(row.approved_at_ms),
      bindings: bindings.map((entry) => ({ source: entry.source as FactSource, sourceRef: entry.sourceRef, approvalRef: entry.approvalRef })),
    },
  }
}

/** 批量按引用加载冲突策略（顺序固定：state/downtime/context/cycle） */
export async function loadConflictPolicies(
  db: SqlDatabase,
  input: { equipmentId: string; refs: EvaluationPolicyRefs; digest: DigestProvider },
): Promise<Loaded<{ state: ConflictPolicy | null; downtime: ConflictPolicy | null; context: ConflictPolicy | null; cycle: ConflictPolicy | null }>> {
  const out: { state: ConflictPolicy | null; downtime: ConflictPolicy | null; context: ConflictPolicy | null; cycle: ConflictPolicy | null } = {
    state: null,
    downtime: null,
    context: null,
    cycle: null,
  }
  for (const key of ['state', 'downtime', 'context', 'cycle'] as const) {
    const ref = input.refs[key]
    if (!ref) continue
    const loaded = await loadConflictPolicy(db, { equipmentId: input.equipmentId, ref, path: `policyRefs.${key}`, digest: input.digest })
    if (!loaded.ok) return { ok: false, value: null, issues: loaded.issues }
    out[key] = loaded.value
  }
  return { ok: true, value: out, issues: [] }
}

/* ------------------------------------------------------------------ */
/* 班次（来自 B2 事实账本 `shift.occurrence`）                        */
/* ------------------------------------------------------------------ */

/**
 * 由**已加载的事实集合**投影班次（权威来源 = 事实账本，与 B5 `shifts()` 同源）。
 *
 * 规则（与 B5 一致）：
 *  - 只取 `CONFIRMED` 且未被取代的 `shift.occurrence`（DRAFT/REJECTED/被取代不参与计划时间）；
 *  - 绝对时间必须来自 payload（`startAt`/`endAt`），**不得按服务器时区推导**；
 *  - 绝对时间非法 → fail-closed（`METRIC_SHIFT_FACT_INVALID`），不静默跳过。
 */
export function occurrencesFromLedger(
  entries: readonly FactHistoryEntry[],
  input: { equipmentId: string },
): Loaded<readonly ShiftOccurrence[]> {
  const issues: EvaluationInputIssue[] = []
  const occurrences: ShiftOccurrence[] = []
  for (const entry of entries) {
    if (entry.fact.kind !== 'shift.occurrence') continue
    if (entry.fact.status !== 'CONFIRMED') continue
    if (entry.supersededByRevision !== null) continue
    const payload = entry.fact.payload as Record<string, unknown>
    const startAt = Number(payload.startAt ?? entry.fact.effectiveFrom)
    const endAt = Number(payload.endAt ?? entry.fact.effectiveTo)
    if (!Number.isFinite(startAt) || !Number.isFinite(endAt) || endAt <= startAt) {
      issues.push({
        code: 'METRIC_SHIFT_FACT_INVALID',
        path: `shift.occurrence:${entry.fact.factId}`,
        message: `班次事实 ${entry.fact.factId} 的绝对区间非法（payload.startAt/endAt 必须是有限数值且 endAt > startAt）`,
      })
      continue
    }
    const breaks = Array.isArray(payload.breaks)
      ? (payload.breaks as { from: number; to: number; label?: string }[]).map((item) => ({
          from: Number(item.from),
          to: Number(item.to),
          label: String(item.label ?? ''),
        }))
      : []
    if (breaks.some((item) => !Number.isFinite(item.from) || !Number.isFinite(item.to) || item.to <= item.from)) {
      issues.push({
        code: 'METRIC_SHIFT_FACT_INVALID',
        path: `shift.occurrence:${entry.fact.factId}`,
        message: `班次事实 ${entry.fact.factId} 的休息区间非法`,
      })
      continue
    }
    occurrences.push({
      occurrenceId: entry.fact.factId,
      templateId: String(payload.templateId ?? ''),
      scopeId: input.equipmentId,
      startAt,
      endAt,
      breaks,
      invalidBreaks: Array.isArray(payload.invalidBreaks) ? (payload.invalidBreaks as ShiftOccurrence['invalidBreaks']) : [],
      crossesMidnight: payload.crossesMidnight === true,
    })
  }
  // 确定性排序：起点 → occurrenceId
  occurrences.sort((a, b) => (a.startAt === b.startAt ? (a.occurrenceId < b.occurrenceId ? -1 : 1) : a.startAt - b.startAt))
  return issues.length > 0 ? { ok: false, value: null, issues } : { ok: true, value: occurrences, issues: [] }
}

/* ------------------------------------------------------------------ */
/* 采集缺口（来自 `data_gap`）                                        */
/* ------------------------------------------------------------------ */

const GAP_REASONS = new Set(['comm-loss', 'ingest-failure', 'db-unavailable'])

/**
 * 从采集侧权威记录加载缺口并按窗口裁剪。
 *
 * - 只取本设备、与窗口相交的缺口（`from_at_ms < window.to AND (to_at_ms IS NULL OR to_at_ms > window.from)`）；
 * - 裁剪到窗口（半开区间），并做确定性排序；
 * - `reason` 不在允许集合 → fail-closed（说明记录被改写）。
 */
export async function loadGaps(
  db: SqlDatabase,
  input: { equipmentId: string; window: { from: number; to: number } },
): Promise<Loaded<readonly { fromAt: number; toAt: number | null }[]>> {
  const rows = await db.all<{ from_at_ms: number; to_at_ms: number | null; reason: string }>(
    `SELECT from_at_ms, to_at_ms, reason FROM data_gap
      WHERE equipment_id = ? AND from_at_ms < ? AND (to_at_ms IS NULL OR to_at_ms > ?)
      ORDER BY from_at_ms ASC`,
    [input.equipmentId, input.window.to, input.window.from],
  )
  const issues: EvaluationInputIssue[] = []
  const gaps: { fromAt: number; toAt: number | null }[] = []
  for (const row of rows) {
    if (!GAP_REASONS.has(String(row.reason))) {
      issues.push({
        code: 'METRIC_INPUT_SOURCE_UNAVAILABLE',
        path: `data_gap:${String(row.from_at_ms)}`,
        message: `采集缺口记录 reason=${String(row.reason)} 非法（记录可能被改写）：拒绝按不可信缺口评价`,
      })
      continue
    }
    const fromAt = Math.max(Number(row.from_at_ms), input.window.from)
    const toAtRaw = row.to_at_ms === null ? null : Math.min(Number(row.to_at_ms), input.window.to)
    if (toAtRaw !== null && toAtRaw <= fromAt) continue
    gaps.push({ fromAt, toAt: toAtRaw })
  }
  return issues.length > 0 ? { ok: false, value: null, issues } : { ok: true, value: gaps, issues: [] }
}

/* ------------------------------------------------------------------ */
/* 估算策略（无持久化来源 → fail-closed）                             */
/* ------------------------------------------------------------------ */

/**
 * 正式评价的估算策略来源**不存在**（`business_*` 无 estimation policy 表，冻结设计亦未登记）。
 *
 * 因此：
 *  - 客户端声明的 `estimationPolicy` 一律拒绝（`METRIC_INPUT_CLIENT_DECLARED`）；
 *  - 正式的 `ESTIMATED` 落库路径不可达：调用方若请求估算，返回 `METRIC_INPUT_SOURCE_UNAVAILABLE`；
 *  - 由此产生的 `INSUFFICIENT_DATA` 就是**真实**缺失输入的结果（不得用客户端构造的假 ESTIMATED 掩盖）。
 *
 * 如需启用正式估算，必须先由架构侧裁决估算策略的持久化来源与批准流程（不在本轮范围）。
 */
export function estimationPolicySource(): Loaded<null> {
  return {
    ok: false,
    value: null,
    issues: [
      {
        code: 'METRIC_INPUT_SOURCE_UNAVAILABLE',
        path: 'estimationPolicy',
        message:
          '正式评价没有估算策略的持久化权威来源（无 estimation policy 表）：ESTIMATED 在正式落库路径不可达；如需启用需架构侧裁决策略来源',
      },
    ],
  }
}

/** 客户端是否声明了禁止字段（用于请求层 fail-closed） */
export function clientDeclaredInputs(payload: Record<string, unknown>): string[] {
  return CLIENT_FORBIDDEN_INPUT_KEYS.filter((key) => payload[key] !== undefined)
}
