/**
 * P010 · W1 验证：业务事实与身份契约（纯 TS 负例）
 *
 * 只验证 §4/§6 的不变量与拒绝路径；不涉及数据库、OEE 计算或能力网关。
 */

import { writeFileSync, readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { createHash } from 'node:crypto'
import {
  FactLedger,
  OEE_FORMULA,
  OEE_REASON,
  aggregateProduction,
  aggregateQuality,
  buildProductionCountConfirmation,
  candidatesToProduction,
  evaluateOee,
  metricInputIdentityDigest,
  METRIC_IDENTITY_VERSION,
  resolveIdealCycle,
  resolveProductionContext,
  type CycleCandidate,
  type CycleConfirmationMapping,
  type EvaluateOeeInput,
  type IdealCycleApprovalPolicy,
  type OeeEstimationPolicy,
  type ShiftOccurrence,
  deriveDowntimeCandidates,
  deriveOperatingState,
  detectOccurrenceOverlaps,
  detectPlannedStopOverlaps,
  materializeOccurrence,
  plannedProduction,
  resolveDowntime,
  type ConflictPolicy as PolicyType,
  type ShiftTemplateInput,
} from '../../../../src/models/operations/index'
import {
  FACT_DIGEST_EXCLUDED_FIELDS,
  FACT_DIGEST_INCLUDED_FIELDS,
  assertScope,
  classifyOverlaps,
  factContentDigest,
  metricInputSetDigest,
  nextRevision,
  validateConflictPolicy,
  validateFactEnvelope,
  type BusinessFactEnvelope,
  type ConflictPolicy,
  type DigestProvider,
  type PermissionContext,
} from '../../../../src/models/operations/index'

/** 与 P007 一致：摘要能力注入（共享模块不依赖 node:crypto） */
const digestProvider: DigestProvider = {
  sha256Hex: (bytes: Uint8Array) => createHash('sha256').update(Buffer.from(bytes)).digest('hex'),
}

const ROOT = resolve(import.meta.dirname, '../../../..')
const REPORT = resolve(ROOT, 'docs/p010-verification.md')

const results: { id: string; group: string; name: string; ok: boolean; detail: string }[] = []
function record(id: string, group: string, name: string, ok: boolean, detail: string): void {
  results.push({ id, group, name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${id} | ${name} | ${detail}`)
}
function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message)
}
async function scenario(group: string, id: string, name: string, fn: () => string | Promise<string>): Promise<void> {
  try {
    record(id, group, name, true, (await fn()) ?? '')
  } catch (err) {
    record(id, group, name, false, String(err instanceof Error ? err.message : err).slice(0, 300))
  }
}

const T = 1_000_000

function fact(overrides: Partial<BusinessFactEnvelope> = {}): BusinessFactEnvelope {
  return {
    factId: 'fact-1',
    kind: 'production.count',
    equipmentId: 'eq-1',
    effectiveFrom: T,
    effectiveTo: T + 3_600_000,
    payload: { quantity: 10, unit: 'pcs' },
    source: 'MANUAL',
    sourceRef: 'operator-sheet-1',
    recordedAt: T + 10,
    recordedBy: 'operator-a',
    confirmedAt: T + 20,
    confirmedBy: 'supervisor-b',
    status: 'CONFIRMED',
    revision: 1,
    replacesFactId: null,
    reason: '人工盘点录入',
    evidenceRefs: ['sheet://1'],
    idempotencyKey: 'idem-1',
      ...overrides,
  }
}

const codesOf = (issues: readonly { code: string }[]): string[] => issues.map((i) => i.code)

/* ================================================================== */
/* V-W1-1 · 必填与枚举                                                 */
/* ================================================================== */

await scenario('W1', 'W1-1', '合法事实通过校验', () => {
  const result = validateFactEnvelope(fact())
  assert(result.ok, `应通过，实际 ${codesOf(result.issues).join(',')}`)
  return '合法 CONFIRMED 事实通过'
})

await scenario('W1', 'W1-2', '缺失必填字段 / 未知枚举被拒绝', () => {
  for (const field of ['factId', 'equipmentId', 'recordedBy', 'idempotencyKey'] as const) {
    const broken = { ...fact(), [field]: '' }
    const result = validateFactEnvelope(broken)
    assert(!result.ok && codesOf(result.issues).includes('FACT_FIELD_INVALID'), `${field} 缺失应拒绝`)
  }
  assert(codesOf(validateFactEnvelope({ ...fact(), kind: 'unknown.kind' }).issues).includes('FACT_KIND_UNSUPPORTED'), '未知 kind 应拒绝')
  assert(codesOf(validateFactEnvelope({ ...fact(), source: 'FAKE' }).issues).includes('FACT_SOURCE_UNSUPPORTED'), '未知 source 应拒绝')
  assert(codesOf(validateFactEnvelope({ ...fact(), status: 'DONE' }).issues).includes('FACT_STATUS_UNSUPPORTED'), '未知 status 应拒绝')
  return '必填 4 项 + kind/source/status 三类枚举均被拒绝'
})

/* ================================================================== */
/* V-W1-2 · 时间语义                                                   */
/* ================================================================== */

await scenario('W1', 'W1-3', '半开区间非法（to <= from）被拒绝', () => {
  const equal = validateFactEnvelope(fact({ effectiveFrom: T, effectiveTo: T }))
  assert(!equal.ok && codesOf(equal.issues).includes('FACT_INTERVAL_INVALID'), 'to==from 应拒绝')
  const reversed = validateFactEnvelope(fact({ effectiveFrom: T + 1000, effectiveTo: T }))
  assert(!reversed.ok && codesOf(reversed.issues).includes('FACT_INTERVAL_INVALID'), 'to<from 应拒绝')
  const open = validateFactEnvelope(fact({ effectiveTo: null }))
  assert(open.ok, '开区间应允许')
  return 'to==from / to<from 拒绝；null 开区间允许'
})

await scenario('W1', 'W1-4', 'recordedAt 与 effectiveFrom 分离（不按录入时间归属）', () => {
  // 补录：录入时间晚于生效区间，但事实仍归属业务区间
  const late = fact({ effectiveFrom: T, effectiveTo: T + 1000, recordedAt: T + 86_400_000 })
  assert(validateFactEnvelope(late).ok, '补录事实应合法')
  return 'recordedAt 晚于 effectiveFrom 仍合法（业务归属按 effective 区间）'
})

/* ================================================================== */
/* V-W1-3 · 确认与主体诚实性                                           */
/* ================================================================== */

await scenario('W1', 'W1-5', 'CONFIRMED 缺少确认人/时间被拒绝', () => {
  const noConfirmer = validateFactEnvelope(fact({ confirmedBy: null }))
  assert(!noConfirmer.ok && codesOf(noConfirmer.issues).includes('FACT_CONFIRMATION_REQUIRED'), '缺 confirmedBy 应拒绝')
  const noTime = validateFactEnvelope(fact({ confirmedAt: null }))
  assert(!noTime.ok && codesOf(noTime.issues).includes('FACT_CONFIRMATION_REQUIRED'), '缺 confirmedAt 应拒绝')
  return 'CONFIRMED 必须有 confirmedBy + confirmedAt'
})

await scenario('W1', 'W1-6', 'system 不得冒充人工录入或确认', () => {
  const asRecorder = validateFactEnvelope({ ...fact(), recordedBy: 'system' })
  assert(!asRecorder.ok && codesOf(asRecorder.issues).includes('FACT_ACTOR_FABRICATED'), 'system 录入人工事实应拒绝')
  const asConfirmer = validateFactEnvelope(fact({ confirmedBy: 'system' }))
  assert(!asConfirmer.ok && codesOf(asConfirmer.issues).includes('FACT_ACTOR_FABRICATED'), 'system 确认应拒绝')
  // 派生事实允许 system 录入
  const derived = validateFactEnvelope(
    fact({
      kind: 'operating.state',
      source: 'RULE_DERIVED',
      recordedBy: 'system',
      payload: { state: 'RUNNING', derivedFromProcess: true },
      status: 'DRAFT',
      confirmedBy: null,
      confirmedAt: null,
    }),
  )
  assert(derived.ok, `派生事实应允许 system：${codesOf(derived.issues).join(',')}`)
  return '人工/system 混用被拒；RULE_DERIVED 允许 system'
})

/* ================================================================== */
/* V-W1-4 · 修订与取代                                                 */
/* ================================================================== */

await scenario('W1', 'W1-7', '修订必须声明取代关系（不就地覆盖）', () => {
  const badRevision = validateFactEnvelope(fact({ revision: 2, replacesFactId: null }))
  assert(!badRevision.ok && codesOf(badRevision.issues).includes('FACT_SUPERSESSION_INVALID'), 'revision>1 缺 replaces 应拒绝')
  const selfReplace = validateFactEnvelope(fact({ revision: 2, replacesFactId: 'fact-1' }))
  assert(!selfReplace.ok && codesOf(selfReplace.issues).includes('FACT_SUPERSESSION_INVALID'), '自我取代应拒绝')
  const firstWithReplace = validateFactEnvelope(fact({ revision: 1, replacesFactId: 'fact-0' }))
  assert(!firstWithReplace.ok && codesOf(firstWithReplace.issues).includes('FACT_SUPERSESSION_INVALID'), 'revision=1 取代应拒绝')
  return 'revision>1 无 replaces / 自我取代 / revision=1 取代 三类均拒绝'
})

await scenario('W1', 'W1-8', 'nextRevision 追加新 revision 且指向旧事实', () => {
  const original = fact()
  const revised = nextRevision(original, {
    factId: 'fact-2',
    payload: { quantity: 12, unit: 'pcs' },
    recordedAt: T + 100,
    recordedBy: 'operator-c',
    reason: '盘点更正',
    status: 'CONFIRMED',
    confirmedAt: T + 120,
    confirmedBy: 'supervisor-b',
  })
  assert(revised.revision === 2, `revision=${revised.revision}`)
  assert(revised.replacesFactId === 'fact-1', '未指向旧事实')
  assert(revised.idempotencyKey !== original.idempotencyKey, '幂等键应随 revision 变化')
  assert(original.revision === 1 && (original.payload as { quantity: number }).quantity === 10, '原事实被就地修改')
  assert(validateFactEnvelope(revised).ok, '修订事实应通过校验')
  return 'revision=2 指向 fact-1，原事实保持 10 件不变'
})

await scenario('W1', 'W1-9', '幂等键相同视为同一事实（不双记）', () => {
  const a = fact({ factId: 'fact-a', idempotencyKey: 'same-key' })
  const b = fact({ factId: 'fact-b', idempotencyKey: 'same-key' })
  // 契约层：幂等键是事实身份的一部分，相同键不允许同时存在为两个有效事实
  const keys = new Map<string, string>()
  const register = (f: BusinessFactEnvelope) => {
    const existing = keys.get(f.idempotencyKey)
    if (existing !== undefined && existing !== f.factId) {
      throw new Error(`幂等键 ${f.idempotencyKey} 已存在（${existing}）`)
    }
    keys.set(f.idempotencyKey, f.factId)
  }
  register(a)
  let rejected = false
  try {
    register(b)
  } catch {
    rejected = true
  }
  assert(rejected, '相同幂等键的第二条事实应被拒绝')
  return '同 idempotencyKey 第二条事实被拒绝'
})

/* ================================================================== */
/* V-W1-5 · 域载荷不变量                                                */
/* ================================================================== */

await scenario('W1', 'W1-10', '产量/质量计数不变量（负数与良品>总量）', () => {
  const negative = validateFactEnvelope(fact({ kind: 'production.count', payload: { quantity: -1, unit: 'pcs' } }))
  assert(!negative.ok && codesOf(negative.issues).includes('FACT_COUNT_NEGATIVE'), '负产量应拒绝')
  const overQuality = validateFactEnvelope(
    fact({ kind: 'quality.count', payload: { good: 10, scrap: 2, rework: 0, total: 11 } }),
  )
  assert(!overQuality.ok && codesOf(overQuality.issues).includes('FACT_QUALITY_ORDER_INVALID'), 'good+scrap>total 应拒绝')
  const missingQuality = validateFactEnvelope(fact({ kind: 'quality.count', payload: { good: 8, scrap: 1, rework: 1, total: 10 } }))
  assert(missingQuality.ok, '一致的质量计数应通过')
  return '负产量拒绝；good+scrap+rework>total 拒绝；一致数据通过'
})

await scenario('W1', 'W1-11', '运行状态枚举与"派生标记"来源约束', () => {
  const badState = validateFactEnvelope(fact({ kind: 'operating.state', payload: { state: 'WORKING' } }))
  assert(!badState.ok && codesOf(badState.issues).includes('FACT_FIELD_INVALID'), '非标准状态应拒绝')
  const fakeDerived = validateFactEnvelope(
    fact({ kind: 'operating.state', source: 'MANUAL', payload: { state: 'RUNNING', derivedFromProcess: true } }),
  )
  assert(!fakeDerived.ok, 'MANUAL 不得声称 derivedFromProcess')
  const unknown = validateFactEnvelope(fact({ kind: 'operating.state', payload: { state: 'UNKNOWN' } }))
  assert(unknown.ok, 'UNKNOWN 必须可作为一等状态')
  return '非标准状态拒绝；MANUAL+derived 拒绝；UNKNOWN 允许'
})

/* ================================================================== */
/* V-W1-6 · 冲突检测与权限作用域                                       */
/* ================================================================== */

await scenario('W1', 'W1-12', 'R03 冲突分类：计数可并存、状态冲突、配置按业务身份', () => {
  // 同设备同窗口两个合法产量记录 → 不得误报冲突
  const countA = fact({ factId: 'count-a', kind: 'production.count', payload: { quantity: 10, unit: 'pcs' }, source: 'MANUAL', sourceRef: 'sheet-a' })
  const countB = fact({ factId: 'count-b', kind: 'production.count', payload: { quantity: 12, unit: 'pcs' }, source: 'MES', sourceRef: 'mes-b' })
  const counts = classifyOverlaps([countA, countB])
  assert(counts.length === 1 && counts[0].state === 'COEXIST', `产量记录应可并存，实际 ${JSON.stringify(counts.map((c) => c.state))}`)

  // 同设备同窗口 RUNNING 与 STOPPED → 必须识别冲突
  const running = fact({ factId: 'st-run', kind: 'operating.state', payload: { state: 'RUNNING' }, source: 'MANUAL', sourceRef: 'op-1' })
  const stopped = fact({ factId: 'st-stop', kind: 'operating.state', payload: { state: 'STOPPED' }, source: 'PLC', sourceRef: 'plc-1' })
  const states = classifyOverlaps([running, stopped])
  assert(states.length === 1 && states[0].state === 'UNRESOLVED_CONFLICT', `RUNNING/STOPPED 必须冲突，实际 ${JSON.stringify(states)}`)

  // 配置类不同业务身份 → 不可比较（可并存）
  const ctxA = fact({ factId: 'ctx-a', kind: 'production.context', payload: { productRef: 'P-A' }, source: 'MANUAL', sourceRef: 'wo-a' })
  const ctxB = fact({ factId: 'ctx-b', kind: 'production.context', payload: { productRef: 'P-B' }, source: 'MANUAL', sourceRef: 'wo-b' })
  const ctx = classifyOverlaps([ctxA, ctxB])
  assert(ctx.length === 1 && ctx[0].state === 'NOT_COMPARABLE', `不同产品上下文应不可比较，实际 ${JSON.stringify(ctx.map((c) => c.state))}`)
  return '产量并存 / 状态冲突 / 上下文不可比较 三类判定正确'
})

await scenario('W1', 'W1-13', 'R01 未批准的优先级不得决定权威；批准策略才可裁决', () => {
  const manual = fact({ factId: 'prio-manual', kind: 'operating.state', payload: { state: 'RUNNING' }, source: 'MANUAL', sourceRef: 'op' })
  const plc = fact({ factId: 'prio-plc', kind: 'operating.state', payload: { state: 'STOPPED' }, source: 'PLC', sourceRef: 'plc' })

  // 事实自带 priority 不被接受
  const withPriority = validateFactEnvelope({ ...manual, priority: 999 })
  assert(!withPriority.ok, '事实自带 priority 应被拒绝')

  // DRAFT 策略不能裁决
  const draftPolicy: ConflictPolicy = {
    policyId: 'policy-state',
    version: 'v1',
    approvedBy: null,
    approvedAt: null,
    status: 'DRAFT',
    scope: { kinds: ['operating.state'], equipmentIds: ['eq-1'] },
    precedence: [
      { source: 'PLC', rank: 10 },
      { source: 'MANUAL', rank: 5 },
    ],
  }
  assert(validateConflictPolicy(draftPolicy).ok, 'DRAFT 策略结构应合法')
  const draftResult = classifyOverlaps([manual, plc], draftPolicy)
  assert(draftResult[0].state === 'UNRESOLVED_CONFLICT', `未批准策略不得裁决，实际 ${draftResult[0].state}`)

  // 经批准策略 → 保留裁决证据
  const approvedPolicy: ConflictPolicy = { ...draftPolicy, status: 'APPROVED', approvedBy: 'plant-owner', approvedAt: T }
  const resolved = classifyOverlaps([manual, plc], approvedPolicy)
  assert(resolved[0].state === 'POLICY_RESOLVED', `批准策略应裁决，实际 ${resolved[0].state}`)
  assert(resolved[0].winnerFactId === 'prio-plc', `PLC 应胜出，实际 ${String(resolved[0].winnerFactId)}`)
  assert(resolved[0].basis?.policyRef?.approvedBy === 'plant-owner', '缺少批准人证据')
  assert(resolved[0].basis?.ranks !== undefined, '缺少优先级证据')

  // 作用域外的设备不受该策略影响
  const otherDevice = classifyOverlaps(
    [{ ...manual, equipmentId: 'eq-2' }, { ...plc, equipmentId: 'eq-2' }],
    approvedPolicy,
  )
  assert(otherDevice[0].state === 'UNRESOLVED_CONFLICT', '策略作用域外不应裁决')
  return '事实自带 priority 被拒；DRAFT 策略不裁决；批准策略裁决并留证据；作用域外不生效'
})

await scenario('W1', 'W1-14', 'R03 DRAFT 不得覆盖已确认事实', () => {
  const confirmed = fact({ factId: 'conf-1', kind: 'operating.state', status: 'CONFIRMED', payload: { state: 'RUNNING' }, source: 'MANUAL', sourceRef: 'op' })
  const draft = fact({
    factId: 'draft-1',
    kind: 'operating.state',
    status: 'DRAFT',
    payload: { state: 'STOPPED' },
    source: 'PLC',
    sourceRef: 'plc',
    confirmedBy: null,
    confirmedAt: null,
  })
  const result = classifyOverlaps([confirmed, draft])
  assert(result[0].state === 'POLICY_RESOLVED', `应为策略已裁决，实际 ${result[0].state}`)
  assert(result[0].winnerFactId === 'conf-1', `已确认事实应胜出，实际 ${String(result[0].winnerFactId)}`)
  assert(result[0].basis?.rule === 'CONFIRMED_OVER_DRAFT', '裁决规则应为 CONFIRMED_OVER_DRAFT')
  return 'DRAFT 与 CONFIRMED 冲突 → 已确认胜出（规则留痕）'
})

/* ================================================================== */
/* V-W1-7 · 摘要可复算                                                */
/* ================================================================== */

await scenario('W1', 'W1-15', 'R02 单事实内容摘要：纳入/排除字段规则与反例', () => {
  const base = fact()
  const digestOf = (f: BusinessFactEnvelope) => factContentDigest(f, digestProvider)

  // 同内容 → 同摘要
  assert(digestOf(base) === digestOf(fact()), '同内容摘要应一致')
  // 排除字段：recordedAt/recordedBy 变化不改变摘要
  assert(digestOf(base) === digestOf({ ...base, recordedAt: base.recordedAt + 5000 }), 'recordedAt 不应纳入摘要')
  assert(digestOf(base) === digestOf({ ...base, recordedBy: 'another-operator' }), 'recordedBy 不应纳入摘要')
  // 纳入字段：sourceRef / 证据 / 载荷 / 区间 / 状态 / 修订 均改变摘要
  assert(digestOf(base) !== digestOf({ ...base, sourceRef: 'sheet-2' }), 'sourceRef 应纳入摘要')
  assert(digestOf(base) !== digestOf({ ...base, evidenceRefs: ['sheet://2'] }), 'evidenceRefs 应纳入摘要')
  assert(digestOf(base) !== digestOf({ ...base, payload: { quantity: 11, unit: 'pcs' } }), 'payload 应纳入摘要')
  assert(digestOf(base) !== digestOf({ ...base, effectiveTo: T + 1_800_000 }), '区间应纳入摘要')
  assert(digestOf(base) !== digestOf({ ...base, status: 'DRAFT' }), 'status 应纳入摘要')
  assert(digestOf(base) !== digestOf({ ...base, confirmedBy: 'supervisor-c' }), '确认信息应纳入摘要')
  assert(digestOf(base) !== digestOf({ ...base, revision: 2, replacesFactId: 'fact-0' }), '修订信息应纳入摘要')
  // 文档化清单非空
  assert(FACT_DIGEST_INCLUDED_FIELDS.length >= 10, '纳入字段清单缺失')
  assert(FACT_DIGEST_EXCLUDED_FIELDS.some((f) => f.field === 'recordedAt'), '排除清单缺 recordedAt')
  return '同内容一致；recordedAt/recordedBy 不纳入；sourceRef/证据/载荷/区间/状态/确认/修订均纳入'
})

await scenario('W1', 'W1-16', 'R02 指标输入集合摘要：与单事实摘要分离且顺序无关', () => {
  const a = fact({ factId: 'in-a' })
  const b = fact({ factId: 'in-b', payload: { quantity: 20, unit: 'pcs' } })
  const digestA = factContentDigest(a, digestProvider)
  const digestB = factContentDigest(b, digestProvider)
  const input = {
    metricKey: 'availability',
    definitionVersion: 'avail-v1',
    equipmentId: 'eq-1',
    window: { from: T, to: T + 3_600_000 },
    contextRef: null,
  }
  const x = metricInputSetDigest({ ...input, facts: [{ fact: a, contentDigest: digestA }, { fact: b, contentDigest: digestB }] }, digestProvider)
  const y = metricInputSetDigest({ ...input, facts: [{ fact: b, contentDigest: digestB }, { fact: a, contentDigest: digestA }] }, digestProvider)
  assert(x === y, '输入集合摘要应与事实顺序无关')
  const changedDefinition = metricInputSetDigest({ ...input, definitionVersion: 'avail-v2', facts: [{ fact: a, contentDigest: digestA }] }, digestProvider)
  const single = metricInputSetDigest({ ...input, facts: [{ fact: a, contentDigest: digestA }] }, digestProvider)
  assert(changedDefinition !== single, '口径版本变化应改变输入集合摘要')
  const removed = metricInputSetDigest({ ...input, facts: [{ fact: a, contentDigest: digestA }] }, digestProvider)
  const both = metricInputSetDigest({ ...input, facts: [{ fact: a, contentDigest: digestA }, { fact: b, contentDigest: digestB }] }, digestProvider)
  assert(removed !== both, '事实集合变化应改变输入集合摘要')
  assert(removed !== digestA, '输入集合摘要必须与单事实摘要不同（边界冻结）')
  return '输入集合摘要：顺序无关、版本/集合敏感、与单事实摘要分离'
})

await scenario('W1', 'W1-17', '权限作用域：越权设备/事实类型被拒绝（W1 最小基础）', () => {
  const ctx: PermissionContext = {
    subject: 'operator-a',
    roles: ['recorder'],
    equipmentScopes: ['eq-1'],
    writableKinds: ['production.count', 'quality.count'],
  }
  assert(assertScope(ctx, 'eq-1', 'production.count').ok, '授权范围内应通过')
  const otherDevice = assertScope(ctx, 'eq-2', 'production.count')
  assert(!otherDevice.ok && otherDevice.issues.some((i) => i.code === 'FACT_SCOPE_FORBIDDEN'), '越权设备应拒绝')
  const otherKind = assertScope(ctx, 'eq-1', 'operating.state')
  assert(!otherKind.ok && otherKind.issues.some((i) => i.code === 'FACT_SCOPE_FORBIDDEN'), '越权事实类型应拒绝')
  return '设备作用域 + 事实类型作用域均生效'
})

await scenario('W1', 'W1-18', 'R04 策略授权闭环：批准信息不完整/非法策略不得裁决', () => {
  const manual = fact({ factId: 'r04-manual', kind: 'operating.state', payload: { state: 'RUNNING' }, source: 'MANUAL', sourceRef: 'op' })
  const plc = fact({ factId: 'r04-plc', kind: 'operating.state', payload: { state: 'STOPPED' }, source: 'PLC', sourceRef: 'plc' })
  const basePolicy: ConflictPolicy = {
    policyId: 'policy-r04',
    version: 'v1',
    approvedBy: 'plant-owner',
    approvedAt: T,
    status: 'APPROVED',
    scope: { kinds: ['operating.state'], equipmentIds: ['eq-1'] },
    precedence: [
      { source: 'PLC', rank: 10 },
      { source: 'MANUAL', rank: 5 },
    ],
  }
  // 合法策略可裁决（对照）
  assert(classifyOverlaps([manual, plc], basePolicy)[0].state === 'POLICY_RESOLVED', '合法策略应裁决')

  const invalidCases: { label: string; policy: ConflictPolicy }[] = [
    { label: 'approvedBy 缺失', policy: { ...basePolicy, approvedBy: null } },
    { label: 'approvedAt 缺失', policy: { ...basePolicy, approvedAt: null } },
    { label: 'precedence 为空', policy: { ...basePolicy, precedence: [] } },
    { label: 'precedence.rank 非有限数值', policy: { ...basePolicy, precedence: [{ source: 'PLC', rank: Number.NaN }, { source: 'MANUAL', rank: 5 }] } },
    { label: 'precedence 含未知来源', policy: { ...basePolicy, precedence: [{ source: 'FAKE' as never, rank: 9 }, { source: 'MANUAL', rank: 5 }] } },
    { label: 'scope 未包含该 kind', policy: { ...basePolicy, scope: { kinds: ['production.count'], equipmentIds: ['eq-1'] } } },
  ]
  for (const item of invalidCases) {
    // scope 未命中属"结构合法但不适用"，其余为结构非法 → 两者都不得裁决
    if (item.label !== 'scope 未包含该 kind') {
      assert(!validateConflictPolicy(item.policy).ok, `${item.label} 应被 validateConflictPolicy 拒绝`)
    }
    const result = classifyOverlaps([manual, plc], item.policy)
    assert(result[0].state === 'UNRESOLVED_CONFLICT', `${item.label} 不得裁决，实际 ${result[0].state}`)
    assert(result[0].winnerFactId === undefined, `${item.label} 不得产生权威事实`)
  }
  return `合法策略裁决；${invalidCases.length} 类非法/不完整策略均不得裁决`
})

await scenario('W1', 'W1-19', 'R05 业务身份：不同工单同产品不可比较；身份缺失不裁决', () => {
  const approvedPolicy: ConflictPolicy = {
    policyId: 'policy-r05',
    version: 'v1',
    approvedBy: 'plant-owner',
    approvedAt: T,
    status: 'APPROVED',
    scope: { kinds: ['production.context', 'ideal.cycle'], equipmentIds: ['eq-1'] },
    precedence: [
      { source: 'MES', rank: 10 },
      { source: 'MANUAL', rank: 5 },
    ],
  }
  // 同产品不同工单 → 两个不同业务对象，不得误判为同一对象（更不能裁决）
  const ctxWoA = fact({
    factId: 'r05-wo-a',
    kind: 'production.context',
    payload: { workOrderRef: 'WO-A', productRef: 'P-1', plannedCycleMs: 1000 },
    source: 'MANUAL',
    sourceRef: 'wo-a',
  })
  const ctxWoB = fact({
    factId: 'r05-wo-b',
    kind: 'production.context',
    payload: { workOrderRef: 'WO-B', productRef: 'P-1', plannedCycleMs: 1200 },
    source: 'MES',
    sourceRef: 'wo-b',
  })
  const sameProduct = classifyOverlaps([ctxWoA, ctxWoB], approvedPolicy)
  assert(sameProduct[0].state === 'NOT_COMPARABLE', `不同工单应不可比较，实际 ${sameProduct[0].state}`)
  assert(sameProduct[0].winnerFactId === undefined, '不可比较时不得产生权威')

  // 身份缺失（缺 workOrderRef）→ 不得比较、不得裁决
  const missingIdentity = fact({ factId: 'r05-no-wo', kind: 'production.context', payload: { productRef: 'P-1' }, source: 'MES', sourceRef: 'mes-x' })
  const incomplete = classifyOverlaps([ctxWoA, missingIdentity], approvedPolicy)
  assert(incomplete[0].state === 'NOT_COMPARABLE', `身份不完整应不可比较，实际 ${incomplete[0].state}`)
  assert(/身份不完整/.test(incomplete[0].reason), `原因应说明身份不完整：${incomplete[0].reason}`)

  // 同一工单 + 同一产品 → 才是同一业务对象（可裁决）
  const sameWoMes = fact({
    factId: 'r05-same-mes',
    kind: 'production.context',
    payload: { workOrderRef: 'WO-A', productRef: 'P-1', plannedCycleMs: 1200 },
    source: 'MES',
    sourceRef: 'mes-a',
  })
  const comparable = classifyOverlaps([ctxWoA, sameWoMes], approvedPolicy)
  assert(comparable[0].state === 'POLICY_RESOLVED', `同工单同产品应可裁决，实际 ${comparable[0].state}`)
  assert(comparable[0].winnerFactId === 'r05-same-mes', 'MES rank 更高应胜出')

  // 节拍：不同产品 → 不可比较
  const cycleP1 = fact({ factId: 'r05-c1', kind: 'ideal.cycle', payload: { productRef: 'P-1', idealCycleMs: 1000 }, source: 'MANUAL', sourceRef: 'a' })
  const cycleP2 = fact({ factId: 'r05-c2', kind: 'ideal.cycle', payload: { productRef: 'P-2', idealCycleMs: 2000 }, source: 'MANUAL', sourceRef: 'b' })
  assert(classifyOverlaps([cycleP1, cycleP2])[0].state === 'NOT_COMPARABLE', '不同产品节拍应不可比较')
  return '不同工单同产品 → 不可比较；身份缺失 → 不可比较；同工单同产品 → 可裁决；不同产品节拍 → 不可比较'
})

/* ================================================================== */
/* W2 · 设备运营状态（与工艺阶段分离）                                */
/* ================================================================== */

const W2 = { from: T, to: T + 3_600_000 }

const stateFact = (overrides: Partial<BusinessFactEnvelope> = {}) =>
  fact({
    factId: 'st-1',
    kind: 'operating.state',
    payload: { state: 'RUNNING' },
    source: 'MANUAL',
    sourceRef: 'op-1',
    confirmedBy: 'supervisor',
    confirmedAt: T,
    effectiveFrom: W2.from,
    effectiveTo: W2.to,
    ...overrides,
  })

await scenario('W2', 'W2-1', '单源已确认状态 → RUNNING 完整区间', () => {
  const result = deriveOperatingState({ equipmentId: 'eq-1', window: W2, facts: [stateFact()] })
  assert(result.intervals.length === 1, `区间数 ${result.intervals.length} ≠ 1`)
  const interval = result.intervals[0]
  assert(interval.state === 'RUNNING', `状态 ${interval.state}`)
  assert(interval.completeness === 'complete' && interval.evaluation === 'ok', '完整度/评价不符')
  assert(interval.factIds.includes('st-1'), '缺少证据事实 ID')
  return 'RUNNING / complete / ok，携带来源事实'
})

await scenario('W2', 'W2-2', '无运行状态事实 → UNKNOWN（不复用工艺阶段）', () => {
  const result = deriveOperatingState({ equipmentId: 'eq-1', window: W2, facts: [fact({ kind: 'production.count' })] })
  assert(result.intervals.length === 1 && result.intervals[0].state === 'UNKNOWN', '缺证据应为 UNKNOWN')
  assert(result.intervals[0].source === 'NO_TRUSTED_SOURCE', `来源 ${result.intervals[0].source}`)
  // 结构上没有接收工艺阶段/周期派生结果的入口（不把 phase 当状态）
  const signature = deriveOperatingState.toString()
  assert(!/phase|cycle|process_derived|deriveProcess/.test(signature), '状态派生不得读取工艺派生结果')
  return '无状态事实 → UNKNOWN；派生函数不接触工艺阶段'
})

await scenario('W2', 'W2-3', '多来源冲突未裁决 → UNKNOWN/UNRESOLVED（不猜）', () => {
  const running = stateFact({ factId: 'st-run', payload: { state: 'RUNNING' }, source: 'MANUAL' })
  const stopped = stateFact({ factId: 'st-stop', payload: { state: 'STOPPED' }, source: 'PLC' })
  const result = deriveOperatingState({ equipmentId: 'eq-1', window: W2, facts: [running, stopped] })
  assert(result.unresolved.length === 1, `未裁决冲突数 ${result.unresolved.length} ≠ 1`)
  assert(result.intervals.every((i) => i.state === 'UNKNOWN'), '未裁决时应为 UNKNOWN')
  assert(result.intervals[0].source === 'CONFLICT_UNRESOLVED', `来源 ${result.intervals[0].source}`)
  return 'RUNNING/STOPPED 未裁决 → UNKNOWN + unresolved 证据'
})

await scenario('W2', 'W2-4', '经批准策略裁决 → 采用胜出来源', () => {
  const running = stateFact({ factId: 'st-run', payload: { state: 'RUNNING' }, source: 'MANUAL' })
  const stopped = stateFact({ factId: 'st-stop', payload: { state: 'STOPPED' }, source: 'PLC' })
  const approvedPolicy: PolicyType = {
    policyId: 'policy-state-w2',
    version: 'v1',
    approvedBy: 'plant-owner',
    approvedAt: T,
    status: 'APPROVED',
    scope: { kinds: ['operating.state'], equipmentIds: ['eq-1'] },
    precedence: [
      { source: 'PLC', rank: 10 },
      { source: 'MANUAL', rank: 5 },
    ],
  }
  const result = deriveOperatingState({ equipmentId: 'eq-1', window: W2, facts: [running, stopped], policy: approvedPolicy })
  assert(result.intervals.length === 1, `区间数 ${result.intervals.length}`)
  assert(result.intervals[0].state === 'STOPPED', `应采纳 PLC STOPPED，实际 ${result.intervals[0].state}`)
  assert(result.intervals[0].factIds.includes('st-stop'), '缺少胜出事实证据')
  return '批准策略裁决 → PLC STOPPED 生效'
})

await scenario('W2', 'W2-5', '仅 DRAFT 状态事实 → UNKNOWN（未确认不得当状态）', () => {
  const draft = stateFact({ factId: 'st-draft', status: 'DRAFT', confirmedBy: null, confirmedAt: null })
  const result = deriveOperatingState({ equipmentId: 'eq-1', window: W2, facts: [draft] })
  assert(result.intervals[0].state === 'UNKNOWN', `DRAFT 应为 UNKNOWN，实际 ${result.intervals[0].state}`)
  assert(/未确认/.test(result.intervals[0].reason), `原因：${result.intervals[0].reason}`)
  return 'DRAFT → UNKNOWN（不得视为运行）'
})

await scenario('W2', 'W2-6', '缺口相交 / 陈旧 → UNKNOWN（不虚构完整区间）', () => {
  const gapResult = deriveOperatingState({
    equipmentId: 'eq-1',
    window: W2,
    facts: [stateFact()],
    gaps: [{ fromAt: T + 600_000, toAt: T + 1_200_000 }],
  })
  const gapInterval = gapResult.intervals.find((i) => i.startAt === T + 600_000)
  assert(gapInterval !== undefined && gapInterval.state === 'UNKNOWN', '缺口区间应为 UNKNOWN')
  assert(gapInterval?.completeness === 'incomplete', `完整度 ${String(gapInterval?.completeness)}`)
  const staleResult = deriveOperatingState({
    equipmentId: 'eq-1',
    window: W2,
    facts: [stateFact({ effectiveTo: null, recordedAt: T, confirmedAt: T })],
    staleAfterMs: 60_000,
  })
  assert(staleResult.intervals.some((i) => i.source === 'STALE'), '陈旧状态应标记 STALE')
  return '缺口 → incomplete/UNKNOWN；陈旧 → STALE/UNKNOWN'
})

/* ================================================================== */
/* W2 · 停机候选与确认分离                                            */
/* ================================================================== */

await scenario('W2', 'W2-7', '状态派生停机候选：confirmed 恒为 false', () => {
  const stopInterval = {
    startAt: T + 600_000,
    endAt: T + 1_200_000,
    state: 'STOPPED' as const,
    source: 'FACT' as const,
    completeness: 'complete' as const,
    evaluation: 'ok' as const,
    factIds: ['st-stop'],
    reason: '来源 PLC',
  }
  const candidates = deriveDowntimeCandidates([stopInterval])
  assert(candidates.length === 1, `候选数 ${candidates.length}`)
  assert(candidates[0].confirmed === false, '候选不得自动确认')
  assert(candidates[0].durationMs === 600_000, `时长 ${candidates[0].durationMs}`)
  const tooShort = deriveDowntimeCandidates([{ ...stopInterval, endAt: T + 600_100 }])
  assert(tooShort.length === 0, '过短区间不应成为候选')
  return '候选 confirmed=false；低于阈值不产生候选'
})

await scenario('W2', 'W2-8', '候选不自动升级；无确认事实时 confirmed 为空', () => {
  const candidates = deriveDowntimeCandidates([
    { startAt: T, endAt: T + 3_600_000, state: 'STOPPED', source: 'FACT', completeness: 'complete', evaluation: 'ok', factIds: ['st-x'], reason: 'x' },
  ])
  const resolution = resolveDowntime({ equipmentId: 'eq-1', candidates, facts: [], window: W2 })
  assert(resolution.confirmed.length === 0, `不应有已确认停机，实际 ${resolution.confirmed.length}`)
  assert(resolution.candidates.length === 1, '候选应保留')
  return '长时候选也不会自动确认'
})

await scenario('W2', 'W2-9', '确认停机缺原因 → reasonRef=null / lossCategory=UNKNOWN（不自动故障）', () => {
  const confirmedNoReason = fact({
    factId: 'dt-1',
    kind: 'downtime.event',
    payload: { reasonRef: null, lossCategory: 'UNPLANNED' },
    effectiveFrom: T,
    effectiveTo: T + 600_000,
  })
  const resolution = resolveDowntime({ equipmentId: 'eq-1', candidates: [], facts: [confirmedNoReason], window: W2 })
  assert(resolution.confirmed.length === 1, '应识别 1 条已确认停机')
  assert(resolution.confirmed[0].reasonRef === null, '原因应为 null')
  assert(resolution.confirmed[0].lossCategory === 'UNKNOWN', `损失类别应 UNKNOWN，实际 ${resolution.confirmed[0].lossCategory}`)
  return '无原因 → null + UNKNOWN（不猜测故障）'
})

await scenario('W2', 'W2-10', '已确认停机与 RUNNING 冲突 → 保留双方证据', () => {
  const downtimeFact = fact({
    factId: 'dt-conflict',
    kind: 'downtime.event',
    payload: { reasonRef: 'R-PLAN', lossCategory: 'PLANNED' },
    effectiveFrom: T,
    effectiveTo: T + 600_000,
  })
  const stateIntervals = deriveOperatingState({ equipmentId: 'eq-1', window: W2, facts: [stateFact()] }).intervals
  const resolution = resolveDowntime({
    equipmentId: 'eq-1',
    candidates: [],
    facts: [downtimeFact],
    stateIntervals,
    window: W2,
  })
  assert(resolution.conflicts.length === 1, `冲突数 ${resolution.conflicts.length} ≠ 1`)
  assert(resolution.conflicts[0].downtimeFactIds.includes('dt-conflict'), '冲突证据缺失')
  assert(resolution.confirmed.length === 1, '冲突时不得丢弃已确认停机')
  return '停机 vs RUNNING → 冲突证据保留（不静默择一）'
})

await scenario('W2', 'W2-11', '两条停机重叠且原因不同 → 未裁决 / 策略裁决', () => {
  const a = fact({ factId: 'dt-a', kind: 'downtime.event', payload: { reasonRef: 'R-1', lossCategory: 'UNPLANNED' }, effectiveFrom: T, effectiveTo: T + 600_000, source: 'MANUAL' })
  const b = fact({ factId: 'dt-b', kind: 'downtime.event', payload: { reasonRef: 'R-2', lossCategory: 'PLANNED' }, effectiveFrom: T + 300_000, effectiveTo: T + 900_000, source: 'MES' })
  const unresolved = resolveDowntime({ equipmentId: 'eq-1', candidates: [], facts: [a, b], window: W2 })
  assert(unresolved.unresolved.length === 1, `未裁决数 ${unresolved.unresolved.length}`)
  assert(unresolved.confirmed.length === 0, '未裁决时不得发布停机事实')
  const policy: PolicyType = {
    policyId: 'policy-dt',
    version: 'v1',
    approvedBy: 'plant-owner',
    approvedAt: T,
    status: 'APPROVED',
    scope: { kinds: ['downtime.event'], equipmentIds: ['eq-1'] },
    precedence: [
      { source: 'MES', rank: 10 },
      { source: 'MANUAL', rank: 5 },
    ],
  }
  const resolved = resolveDowntime({ equipmentId: 'eq-1', candidates: [], facts: [a, b], window: W2, policy })
  assert(resolved.confirmed.length === 1 && resolved.confirmed[0].factIds.includes('dt-b'), '应按策略采纳 MES')
  return '重叠停机：未裁决 → 空；批准策略 → MES 胜出'
})

/* ================================================================== */
/* W2 · 班次 / 休息 / 计划停机                                        */
/* ================================================================== */

const dayShift: ShiftTemplateInput = {
  templateId: 'tpl-day',
  code: 'DAY',
  name: '白班',
  timezone: 'Asia/Shanghai',
  startTime: '08:00',
  endTime: '20:00',
  breaks: [{ start: '12:00', end: '12:30', label: '午休' }],
}

const nightShift: ShiftTemplateInput = {
  templateId: 'tpl-night',
  code: 'NIGHT',
  name: '夜班',
  timezone: 'Asia/Shanghai',
  startTime: '20:00',
  endTime: '08:00',
  breaks: [],
}

const DAY0 = Date.UTC(2026, 0, 5) // 2026-01-05T00:00Z
const TZ = 480 // Asia/Shanghai (UTC+8)

await scenario('W2', 'W2-12', '班次半开区间与跨午夜（+24h）', () => {
  const day = materializeOccurrence({ template: dayShift, scopeId: 'line-1', dayEpochMs: DAY0, timezoneOffsetMinutes: TZ })
  assert(day.endAt - day.startAt === 12 * 3_600_000, `白班时长 ${day.endAt - day.startAt}`)
  assert(day.crossesMidnight === false, '白班不应跨午夜')
  const night = materializeOccurrence({ template: nightShift, scopeId: 'line-1', dayEpochMs: DAY0, timezoneOffsetMinutes: TZ })
  assert(night.crossesMidnight === true, '夜班应跨午夜')
  assert(night.endAt - night.startAt === 12 * 3_600_000, `夜班时长 ${night.endAt - night.startAt}`)
  assert(night.endAt > night.startAt, '跨午夜后端点必须大于起点（半开区间）')
  return `白班 ${day.endAt - day.startAt}ms；夜班跨午夜 ${night.endAt - night.startAt}ms`
})

await scenario('W2', 'W2-13', '计划生产时间 = 班次 − 休息 − 已确认计划停机', () => {
  const day = materializeOccurrence({ template: dayShift, scopeId: 'line-1', dayEpochMs: DAY0, timezoneOffsetMinutes: TZ })
  const window = { from: day.startAt, to: day.endAt }
  const noStops = plannedProduction({ window, occurrences: [day], plannedStops: [], scopeId: 'line-1' })
  assert(noStops.plannedProductionMs === 12 * 3_600_000 - 30 * 60_000, `扣休息后 ${noStops.plannedProductionMs}`)
  const confirmedStop = { stopId: 'ps-1', scopeId: 'line-1', fromAt: day.startAt, toAt: day.startAt + 3_600_000, reasonRef: 'R-PLAN', confirmed: true }
  const withStop = plannedProduction({ window, occurrences: [day], plannedStops: [confirmedStop], scopeId: 'line-1' })
  assert(withStop.plannedProductionMs === noStops.plannedProductionMs - 3_600_000, `扣停工后 ${withStop.plannedProductionMs}`)
  const draftStop = { ...confirmedStop, stopId: 'ps-draft', confirmed: false }
  const withDraftStop = plannedProduction({ window, occurrences: [day], plannedStops: [draftStop], scopeId: 'line-1' })
  assert(withDraftStop.plannedProductionMs === noStops.plannedProductionMs, '未确认计划停机不得扣除')
  assert(withDraftStop.diagnostics.some((d) => d.code === 'PLANNED_STOP_UNCONFIRMED'), '缺少未确认提示')
  return `扣休息 ${noStops.plannedProductionMs}ms；扣停工 ${withStop.plannedProductionMs}ms；未确认不扣`
})

await scenario('W2', 'W2-14', '班次/计划停机重叠必须暴露（不静默合并）', () => {
  const day1 = materializeOccurrence({ template: dayShift, scopeId: 'line-1', dayEpochMs: DAY0, timezoneOffsetMinutes: TZ })
  const day2 = materializeOccurrence({ template: dayShift, scopeId: 'line-1', dayEpochMs: DAY0, timezoneOffsetMinutes: TZ })
  const shiftOverlap = detectOccurrenceOverlaps([{ ...day1, occurrenceId: 'o1' }, { ...day2, occurrenceId: 'o2' }])
  assert(shiftOverlap.length === 1, `班次重叠数 ${shiftOverlap.length}`)
  const stops = [
    { stopId: 'ps-a', scopeId: 'line-1', fromAt: day1.startAt, toAt: day1.startAt + 3_600_000, reasonRef: 'R1', confirmed: true },
    { stopId: 'ps-b', scopeId: 'line-1', fromAt: day1.startAt + 1_800_000, toAt: day1.startAt + 5_400_000, reasonRef: 'R2', confirmed: true },
  ]
  const stopOverlap = detectPlannedStopOverlaps(stops)
  assert(stopOverlap.length === 1, `停工重叠数 ${stopOverlap.length}`)
  assert(stopOverlap[0].reason.includes('重叠'), '重叠原因缺失')
  return '班次重叠与计划停机重叠均被显式报告'
})

await scenario('W2', 'W2-15', '窗口裁剪：部分覆盖与零计划时间告警', () => {
  const day = materializeOccurrence({ template: dayShift, scopeId: 'line-1', dayEpochMs: DAY0, timezoneOffsetMinutes: TZ })
  const halfWindow = { from: day.startAt + 6 * 3_600_000, to: day.endAt }
  const clipped = plannedProduction({ window: halfWindow, occurrences: [day], plannedStops: [], scopeId: 'line-1' })
  assert(clipped.plannedProductionMs === 6 * 3_600_000, `裁剪后 ${clipped.plannedProductionMs}`)
  const emptyWindow = { from: day.endAt, to: day.endAt + 3_600_000 }
  const empty = plannedProduction({ window: emptyWindow, occurrences: [day], plannedStops: [], scopeId: 'line-1' })
  assert(empty.plannedProductionMs === 0, '窗口外应为 0')
  assert(empty.diagnostics.some((d) => d.code === 'PLANNED_TIME_ZERO'), '零计划时间应有告警（不得据此算 Availability）')
  return '部分覆盖正确裁剪；零计划时间产生告警'
})

await scenario('W2', 'W2-16', 'F01 跨午夜夜班的休息归属次日凌晨', () => {
  const nightWithBreak: ShiftTemplateInput = {
    ...nightShift,
    breaks: [{ start: '01:00', end: '01:30', label: '夜宵' }],
  }
  const night = materializeOccurrence({ template: nightWithBreak, scopeId: 'line-1', dayEpochMs: DAY0, timezoneOffsetMinutes: TZ })
  assert(night.crossesMidnight, '夜班应跨午夜')
  assert(night.breaks.length === 1, `休息数 ${night.breaks.length} ≠ 1`)
  const brk = night.breaks[0]

  // 1) 绝对时间：次日 01:00–01:30（本地 UTC+8）
  const expectedFrom = Date.UTC(2026, 0, 6, 1, 0) - TZ * 60_000
  assert(brk.from === expectedFrom, `休息起点 ${new Date(brk.from).toISOString()} ≠ 次日 01:00`)
  assert(brk.to - brk.from === 30 * 60_000, `休息时长 ${brk.to - brk.from}`)
  // 2) 覆盖关系：休息必须在班次区间内，且晚于班次起点
  assert(brk.from >= night.startAt && brk.to <= night.endAt, '休息必须落在班次区间内')
  assert(brk.from > night.startAt, '次日凌晨休息应晚于当晚 20:00 起点')
  // 3) 扣除后的计划生产时间
  const result = plannedProduction({ window: { from: night.startAt, to: night.endAt }, occurrences: [night], plannedStops: [], scopeId: 'line-1' })
  assert(result.computable, '应可计算')
  assert(result.plannedProductionMs === 12 * 3_600_000 - 30 * 60_000, `扣除后 ${result.plannedProductionMs}`)
  const segments = result.segments
  assert(segments.length === 2, `扣除后应分成 2 段，实际 ${segments.length}`)
  assert(segments[1].from === brk.to, '第二段应从休息结束开始')
  return `夜宵休息 ${new Date(brk.from).toISOString()}（次日）→ 计划 ${result.plannedProductionMs}ms / ${segments.length} 段`
})

await scenario('W2', 'W2-17', 'F01 不在班次内的非法休息：报告且不扣除', () => {
  const badBreak: ShiftTemplateInput = {
    ...nightShift,
    // 夜班 20:00–08:00，13:00 属于班次外
    breaks: [{ start: '13:00', end: '13:30', label: '非法休息' }],
  }
  const night = materializeOccurrence({ template: badBreak, scopeId: 'line-1', dayEpochMs: DAY0, timezoneOffsetMinutes: TZ })
  assert(night.breaks.length === 0, `非法休息不应进入扣除列表，实际 ${night.breaks.length}`)
  assert(night.invalidBreaks.length === 1, `应记录 1 条非法休息，实际 ${night.invalidBreaks.length}`)
  assert(/不在班次区间内/.test(night.invalidBreaks[0].reason), `原因：${night.invalidBreaks[0].reason}`)
  const result = plannedProduction({ window: { from: night.startAt, to: night.endAt }, occurrences: [night], plannedStops: [], scopeId: 'line-1' })
  assert(result.plannedProductionMs === 12 * 3_600_000, `非法休息不应扣除，实际 ${result.plannedProductionMs}`)
  assert(result.diagnostics.some((d) => d.code === 'INVALID_BREAK_OUTSIDE_SHIFT'), '缺少非法休息诊断')
  return '非法休息：列入 invalidBreaks + 诊断，不扣除'
})

await scenario('W2', 'W2-18', 'F02 重叠班次不得重复累计（12h 窗口不得返回 24h）', () => {
  const day = materializeOccurrence({ template: dayShift, scopeId: 'line-1', dayEpochMs: DAY0, timezoneOffsetMinutes: TZ })
  const duplicate = { ...day, occurrenceId: `${day.occurrenceId}|dup` }
  const window = { from: day.startAt, to: day.startAt + 12 * 3_600_000 }
  const result = plannedProduction({ window, occurrences: [day, duplicate], plannedStops: [], scopeId: 'line-1' })
  assert(result.computable === false, '重叠班次应标记为不可计算')
  assert(result.plannedProductionMs === 0, `重叠班次不得累计，实际 ${result.plannedProductionMs}`)
  assert(result.segments.length === 0, '不可计算时不应产出分母区间')
  assert(result.diagnostics.some((d) => d.code === 'SHIFT_OVERLAP'), '缺少重叠诊断')
  // 非重叠对照仍可计算
  const single = plannedProduction({ window, occurrences: [day], plannedStops: [], scopeId: 'line-1' })
  assert(single.computable && single.plannedProductionMs === 12 * 3_600_000 - 30 * 60_000, `单班次 ${single.plannedProductionMs}`)
  return '完全重叠的两条班次 → computable=false / 0ms；单班次正常'
})

/* ================================================================== */
/* W3 · 生产上下文与标准节拍                                          */
/* ================================================================== */

const ctxFact = (overrides: Partial<BusinessFactEnvelope> = {}) =>
  fact({
    factId: 'ctx-1',
    kind: 'production.context',
    payload: { workOrderRef: 'WO-1', productRef: 'P-1' },
    source: 'MANUAL',
    sourceRef: 'wo-sheet-1',
    effectiveFrom: T,
    effectiveTo: T + 3_600_000,
    ...overrides,
  })

const cycleStdFact = (overrides: Partial<BusinessFactEnvelope> = {}) =>
  fact({
    factId: 'std-1',
    kind: 'ideal.cycle',
    payload: { productRef: 'P-1', idealCycleMs: 1200, unit: 'ms', approvedBy: 'process-owner' },
    source: 'MANUAL',
    sourceRef: 'std-sheet-1',
    effectiveFrom: T,
    effectiveTo: T + 3_600_000,
    ...overrides,
  })

/** 决策 2：已批准的标准节拍批准策略（来源绑定 + 业务批准才算授权） */
const standardApprovalPolicy = (overrides: Partial<IdealCycleApprovalPolicy> = {}): IdealCycleApprovalPolicy => ({
  policyId: 'std-approval',
  version: 'v1',
  status: 'APPROVED',
  approvedBy: 'plant-owner',
  approvedAt: T,
  bindings: [
    { source: 'MANUAL', sourceRef: 'std-sheet-1', approvalRef: 'APR-STD-MANUAL-1' },
    { source: 'MES', sourceRef: 'std-sheet-1', approvalRef: 'APR-STD-MES-1' },
  ],
  ...overrides,
})

/** 已批准的来源优先级策略（W1 `ConflictPolicy`） */
const precedencePolicy = (
  kinds: PolicyType['scope']['kinds'],
  precedence: PolicyType['precedence'],
): PolicyType => ({
  policyId: 'policy-w3',
  version: 'v1',
  approvedBy: 'plant-owner',
  approvedAt: T,
  status: 'APPROVED',
  scope: { kinds, equipmentIds: ['eq-1'] },
  precedence,
})

await scenario('W3', 'W3-1', '生产上下文：按设备×工单×产品解析，不同工单不混淆', () => {
  const a = ctxFact({ factId: 'ctx-wo1', payload: { workOrderRef: 'WO-1', productRef: 'P-1' } })
  const b = ctxFact({ factId: 'ctx-wo2', payload: { workOrderRef: 'WO-2', productRef: 'P-1' }, effectiveFrom: T + 3_600_000, effectiveTo: T + 7_200_000 })
  const at1 = resolveProductionContext({ equipmentId: 'eq-1', at: T + 1000, facts: [a, b] })
  assert(at1.context?.workOrderRef === 'WO-1', `应命中 WO-1，实际 ${String(at1.context?.workOrderRef)}`)
  const at2 = resolveProductionContext({ equipmentId: 'eq-1', at: T + 3_600_000, facts: [a, b] })
  assert(at2.context?.workOrderRef === 'WO-2', `半开区间边界应命中 WO-2，实际 ${String(at2.context?.workOrderRef)}`)
  const other = resolveProductionContext({ equipmentId: 'eq-2', at: T, facts: [a] })
  assert(other.context === null, '其它设备不应命中上下文')
  return '半开区间切换正确；设备隔离生效'
})

await scenario('W3', 'W3-2', '上下文缺失/冲突未裁决 → null（不填默认产品）', () => {
  const missing = resolveProductionContext({ equipmentId: 'eq-1', at: T, facts: [] })
  assert(missing.context === null && /不得填默认/.test(missing.reason ?? ''), '缺上下文应返回 null + 原因')
  const a = ctxFact({ factId: 'ctx-a', payload: { workOrderRef: 'WO-1', productRef: 'P-1' }, source: 'MANUAL' })
  const b = ctxFact({ factId: 'ctx-b', payload: { workOrderRef: 'WO-1', productRef: 'P-2' }, source: 'MES' })
  const conflict = resolveProductionContext({ equipmentId: 'eq-1', at: T + 1000, facts: [a, b] })
  assert(conflict.context === null, '冲突未裁决应为 null')
  assert((conflict.conflicts ?? []).length > 0, '应暴露冲突证据')
  return '缺上下文 / 冲突 → null + 原因'
})

await scenario('W3', 'W3-3', '标准节拍独立于上下文，需批准来源，版本冲突显式', () => {
  const ctx = ctxFact()
  const std = cycleStdFact()
  const approval = standardApprovalPolicy()
  // 只给上下文，没有标准节拍 → 不可用（不得用默认）
  const noStd = resolveIdealCycle({ equipmentId: 'eq-1', productRef: 'P-1', at: T + 1000, facts: [ctx] })
  assert(noStd.standard === null && /不得用默认值/.test(noStd.reason ?? ''), '缺标准节拍应 null')
  // 人工录入但未声明批准人 → 不可用
  const unapproved = cycleStdFact({ factId: 'std-unapproved', payload: { productRef: 'P-1', idealCycleMs: 900, unit: 'ms' } })
  const noApproval = resolveIdealCycle({ equipmentId: 'eq-1', productRef: 'P-1', at: T + 1000, facts: [unapproved], approvalPolicy: approval })
  assert(noApproval.standard === null && /批准来源/.test(noApproval.reason ?? ''), `缺批准人应 null，实际 ${noApproval.reason}`)
  // 决策 2：MES 来源字符串本身不授予权威
  const mesFact = cycleStdFact({
    factId: 'std-mes',
    source: 'MES',
    sourceRef: 'mes-if-99',
    payload: { productRef: 'P-1', idealCycleMs: 900, unit: 'ms', approvedBy: 'mes-owner' },
  })
  const mesUnbound = resolveIdealCycle({ equipmentId: 'eq-1', productRef: 'P-1', at: T + 1000, facts: [mesFact], approvalPolicy: approval })
  assert(mesUnbound.standard === null && /批准来源/.test(mesUnbound.reason ?? ''), `MES 未登记绑定不应可用：${mesUnbound.reason}`)
  const mesNoPolicy = resolveIdealCycle({
    equipmentId: 'eq-1',
    productRef: 'P-1',
    at: T + 1000,
    facts: [cycleStdFact({ factId: 'std-mes-2', source: 'MES', payload: { productRef: 'P-1', idealCycleMs: 900, unit: 'ms', approvedBy: 'mes-owner' } })],
  })
  assert(mesNoPolicy.standard === null && /批准来源/.test(mesNoPolicy.reason ?? ''), '无批准策略时 MES 来源不得授权')
  // 有批准来源绑定 + 业务批准 → 可用（保留授权证据）
  const ok = resolveIdealCycle({ equipmentId: 'eq-1', productRef: 'P-1', at: T + 1000, facts: [std], approvalPolicy: approval })
  assert(ok.standard?.idealCycleMs === 1200, `标准节拍 ${String(ok.standard?.idealCycleMs)}`)
  assert(ok.standard?.approval.approvalRef === 'APR-STD-MANUAL-1' && ok.standard.approval.policyId === 'std-approval', '必须保留来源绑定与策略证据')
  // 批准人 = 录入人 → 拒绝（职责分离）
  const selfApproved = cycleStdFact({ factId: 'std-self', payload: { productRef: 'P-1', idealCycleMs: 1000, unit: 'ms', approvedBy: 'operator-a' } })
  const duty = resolveIdealCycle({ equipmentId: 'eq-1', productRef: 'P-1', at: T + 1000, facts: [selfApproved], approvalPolicy: approval })
  assert(duty.standard === null && /职责分离/.test(duty.reason ?? ''), '自我批准应拒绝')
  // 不同产品互不影响
  const otherProduct = resolveIdealCycle({ equipmentId: 'eq-1', productRef: 'P-2', at: T + 1000, facts: [std], approvalPolicy: approval })
  assert(otherProduct.standard === null, '不同产品不应套用其它产品节拍')
  return '标准节拍独立；来源字符串不授权，需绑定 + 业务批准；按产品隔离'
})

await scenario('W3', 'W3-4', '标准节拍版本冲突：未裁决不可用，策略裁决后生效', () => {
  const approval = standardApprovalPolicy()
  const v1 = cycleStdFact({ factId: 'std-v1', payload: { productRef: 'P-1', idealCycleMs: 1200, unit: 'ms', approvedBy: 'a' }, source: 'MANUAL' })
  const v2 = cycleStdFact({ factId: 'std-v2', payload: { productRef: 'P-1', idealCycleMs: 1500, unit: 'ms', approvedBy: 'b' }, source: 'MES' })
  const unresolved = resolveIdealCycle({ equipmentId: 'eq-1', productRef: 'P-1', at: T + 1000, facts: [v1, v2], approvalPolicy: approval })
  assert(unresolved.standard === null, '冲突未裁决应为 null')
  const policy = precedencePolicy(['ideal.cycle'], [{ source: 'MES', rank: 10 }])
  const resolved = resolveIdealCycle({ equipmentId: 'eq-1', productRef: 'P-1', at: T + 1000, facts: [v1, v2], approvalPolicy: approval, policy })
  assert(resolved.standard?.idealCycleMs === 1500, `应按策略采纳 MES 1500，实际 ${String(resolved.standard?.idealCycleMs)}`)
  assert(resolved.standard?.approval.source === 'MES' && resolved.standard.approval.approvalRef === 'APR-STD-MES-1', '裁决后仍须保留来源绑定证据')
  return '未裁决 → null；批准策略 → MES 节拍生效（含绑定证据）'
})

/* ================================================================== */
/* W3 · 产量 / 质量 / 周期候选分离                                    */
/* ================================================================== */

await scenario('W3', 'W3-5', '正式产量：仅确认事实、按 slot 汇总、矛盾显式', () => {
  // 注：每条事实使用独立 idempotencyKey（W1 契约：同键即同一事实；不同事实共用键 ⇒ 幂等冲突）
  const s1 = fact({ factId: 'pc-1', idempotencyKey: 'pc-key-1', kind: 'production.count', payload: { quantity: 10, unit: 'pcs', countSlotId: 'shift-A' }, effectiveFrom: T, effectiveTo: T + 3_600_000 })
  const s2 = fact({ factId: 'pc-2', idempotencyKey: 'pc-key-2', kind: 'production.count', payload: { quantity: 12, unit: 'pcs', countSlotId: 'shift-B' }, effectiveFrom: T, effectiveTo: T + 3_600_000 })
  const draft = fact({ factId: 'pc-draft', idempotencyKey: 'pc-key-draft', kind: 'production.count', status: 'DRAFT', payload: { quantity: 99, unit: 'pcs', countSlotId: 'shift-C' }, effectiveFrom: T, effectiveTo: T + 3_600_000, confirmedBy: null, confirmedAt: null })
  const ok = aggregateProduction({ equipmentId: 'eq-1', window: { from: T, to: T + 3_600_000 }, facts: [s1, s2, draft] })
  assert(ok.total === 22, `总产量 ${String(ok.total)} ≠ 22`)
  assert(ok.excluded.length === 1 && ok.excluded[0].factId === 'pc-draft', 'DRAFT 应被排除并说明')

  // 同一 slot 矛盾 → total=null 且暴露冲突
  const conflictB = fact({ factId: 'pc-3', idempotencyKey: 'pc-key-3', kind: 'production.count', payload: { quantity: 15, unit: 'pcs', countSlotId: 'shift-A' }, effectiveFrom: T, effectiveTo: T + 3_600_000 })
  const conflict = aggregateProduction({ equipmentId: 'eq-1', window: { from: T, to: T + 3_600_000 }, facts: [s1, conflictB] })
  assert(conflict.total === null, '槽内矛盾时总产量应为 null')
  assert(conflict.conflicts.length === 1 && conflict.conflicts[0].slotId === 'shift-A', '冲突应定位到 slot')

  // 单位不一致不得相加
  const kg = fact({ factId: 'pc-kg', idempotencyKey: 'pc-key-kg', kind: 'production.count', payload: { quantity: 5, unit: 'kg', countSlotId: 'shift-K' }, effectiveFrom: T, effectiveTo: T + 3_600_000 })
  const mixed = aggregateProduction({ equipmentId: 'eq-1', window: { from: T, to: T + 3_600_000 }, facts: [s1, kg] })
  assert(mixed.total === null && /单位不一致/.test(mixed.reason ?? ''), '混单位不得相加')
  return '按 slot 汇总 22；槽内矛盾 → null；混单位 → null'
})

await scenario('W3', 'W3-6', '周期候选永不转为正式产量（含已批准映射也仅待确认）', () => {
  const candidates: CycleCandidate[] = [
    { instanceId: 'cyc-1', equipmentId: 'eq-1', startAt: T, countCandidate: 1 },
    { instanceId: 'cyc-2', equipmentId: 'eq-1', startAt: T + 1000, countCandidate: 1 },
    { instanceId: 'cyc-3', equipmentId: 'eq-1', startAt: T + 2000, countCandidate: 1 },
    { instanceId: 'cyc-4', equipmentId: 'eq-1', startAt: T + 3000, countCandidate: null },
  ]
  const noMapping = candidatesToProduction({ candidates })
  assert(noMapping.officialProduction === null, '无映射不得产生正式产量')
  assert(noMapping.proposedQuantity === null, '无映射不得给出数量')
  assert(/不得转为正式产量/.test(noMapping.reason), `原因：${noMapping.reason}`)
  const withMapping = candidatesToProduction({
    candidates,
    mapping: { quantityPerCandidate: 2, approvedBy: 'plant-owner', approvedAt: T },
  })
  assert(withMapping.officialProduction === null, '即使有映射也不得直接成为正式产量')
  assert(withMapping.proposedQuantity === 6, `待确认数量 ${String(withMapping.proposedQuantity)} ≠ 6`)
  assert(withMapping.requiresConfirmation === true, '必须标记需人工确认')
  return '4 个周期（3 个有候选）→ 正式产量恒 null；批准映射 → 待确认 6 件'
})

await scenario('W3', 'W3-7', '质量计数：缺字段保持 null、不一致显式报告', () => {
  const q1 = fact({ factId: 'q-1', kind: 'quality.count', payload: { good: 8, scrap: 1, rework: 1, total: 10 }, effectiveFrom: T, effectiveTo: T + 3_600_000 })
  const ok = aggregateQuality({ equipmentId: 'eq-1', window: { from: T, to: T + 3_600_000 }, facts: [q1] })
  assert(ok.consistent && ok.good === 8 && ok.total === 10, `质量汇总 ${JSON.stringify(ok)}`)
  const missingTotal = fact({ factId: 'q-2', kind: 'quality.count', payload: { good: 8, scrap: 1, rework: 1 }, effectiveFrom: T, effectiveTo: T + 3_600_000 })
  const missing = aggregateQuality({ equipmentId: 'eq-1', window: { from: T, to: T + 3_600_000 }, facts: [missingTotal] })
  assert(missing.total === null && !missing.consistent, '缺 total 应 null 且不一致')
  assert(missing.issues.some((i) => /缺少总产量/.test(i)), '应提示缺总产量')
  const overCount = fact({ factId: 'q-3', kind: 'quality.count', payload: { good: 9, scrap: 2, rework: 0, total: 10 }, effectiveFrom: T, effectiveTo: T + 3_600_000 })
  const over = aggregateQuality({ equipmentId: 'eq-1', window: { from: T, to: T + 3_600_000 }, facts: [overCount] })
  assert(!over.consistent && over.issues.some((i) => /大于 total/.test(i)), 'good+scrap>total 应报告')
  return '一致通过；缺 total → null；超总量 → 不一致'
})

/* ================================================================== */
/* W3 · 修订链（expectedRevision / 幂等 / 职责分离 / 历史）           */
/* ================================================================== */

const testCtx: PermissionContext = {
  subject: 'test:operator-a',
  roles: ['recorder', 'confirmer'],
  equipmentScopes: ['eq-1'],
  writableKinds: ['production.count', 'quality.count', 'production.context', 'ideal.cycle'],
}

await scenario('W3', 'W3-8', '并发修订：expectedRevision 不符 → REVISION_CONFLICT', () => {
  const ledger = new FactLedger(digestProvider)
  const first = fact({ factId: 'rev-1', kind: 'production.count', payload: { quantity: 10, unit: 'pcs', countSlotId: 'S1' }, revision: 1, effectiveFrom: T, effectiveTo: T + 1000 })
  assert(ledger.apply({ fact: first, ctx: testCtx, appliedAt: T }).ok, '首次写入失败')
  const revision = ledger.revise({
    factId: 'rev-1',
    ctx: testCtx,
    expectedRevision: 1,
    patch: { factId: 'rev-1-r2', payload: { quantity: 12, unit: 'pcs', countSlotId: 'S1' }, recordedAt: T + 10, recordedBy: 'test:operator-b', reason: '更正', status: 'CONFIRMED', confirmedAt: T + 20, confirmedBy: 'test:supervisor' },
    appliedAt: T + 20,
  })
  assert(revision.ok, `修订失败：${revision.issues.map((i) => i.code).join(',')}`)
  // 并用陈旧 expectedRevision 再次修订 → 冲突
  const stale = ledger.revise({
    factId: 'rev-1',
    ctx: testCtx,
    expectedRevision: 1,
    patch: { factId: 'rev-1-r3', payload: { quantity: 13, unit: 'pcs', countSlotId: 'S1' }, recordedAt: T + 30, recordedBy: 'test:operator-c', reason: '并发更正', status: 'DRAFT' },
    appliedAt: T + 30,
  })
  assert(!stale.ok && stale.issues.some((i) => i.code === 'REVISION_CONFLICT'), '陈旧 revision 应冲突')
  return 'expectedRevision 一致才可修订；陈旧写入被拒绝'
})

await scenario('W3', 'W3-9', '修订链保留历史且当前版本可确定性取得', () => {
  const ledger = new FactLedger(digestProvider)
  const v1 = fact({ factId: 'hist-1', kind: 'production.count', payload: { quantity: 10, unit: 'pcs', countSlotId: 'S1' }, effectiveFrom: T, effectiveTo: T + 1000 })
  ledger.apply({ fact: v1, ctx: testCtx, appliedAt: T })
  ledger.revise({ factId: 'hist-1', ctx: testCtx, expectedRevision: 1, patch: { factId: 'hist-2', payload: { quantity: 12, unit: 'pcs', countSlotId: 'S1' }, recordedAt: T + 10, recordedBy: 'test:b', reason: '更正', status: 'CONFIRMED', confirmedAt: T + 20, confirmedBy: 'test:supervisor' }, appliedAt: T + 20 })
  const history = ledger.history('hist-1')
  assert(history.length === 2, `历史 revision 数 ${history.length} ≠ 2`)
  assert(history[0].fact.revision === 1, '旧 revision 应保留')
  assert(history[0].supersededByRevision === 2, '旧 revision 应通过 supersededByRevision 标记被取代')
  assert(history[0].fact.status === 'CONFIRMED', '旧 revision 原始内容不得被改写（status 保持 CONFIRMED）')
  assert(history[1].fact.revision === 2, '新 revision 应为 2')
  assert(ledger.current('hist-1')?.revision === 2, 'current 应返回最新 revision')
  return `历史 ${history.length} 条（v1 原始内容保留 + supersededByRevision / v2 当前）`
})

await scenario('W3', 'W3-10', '幂等键：同内容幂等复用、异内容冲突', () => {
  const ledger = new FactLedger(digestProvider)
  const base = fact({ factId: 'idem-1', kind: 'production.count', payload: { quantity: 10, unit: 'pcs', countSlotId: 'S1' }, idempotencyKey: 'key-A', effectiveFrom: T, effectiveTo: T + 1000 })
  assert(ledger.apply({ fact: base, ctx: testCtx, appliedAt: T }).ok, '首次写入失败')
  const same = ledger.apply({ fact: { ...base, factId: 'idem-1' }, ctx: testCtx, appliedAt: T + 1 })
  assert(same.ok && same.idempotentReplay, '同内容应幂等复用')
  const different = ledger.apply({
    fact: { ...base, payload: { quantity: 11, unit: 'pcs', countSlotId: 'S1' } },
    ctx: testCtx,
    appliedAt: T + 2,
  })
  assert(!different.ok && different.issues.some((i) => i.code === 'IDEMPOTENCY_CONFLICT'), '同键异内容应冲突')
  return '同键同内容幂等；同键异内容 → IDEMPOTENCY_CONFLICT'
})

await scenario('W3', 'W3-11', '职责分离与测试主体限制', () => {
  const ledger = new FactLedger(digestProvider)
  // 录入人 = 确认人 → 拒绝
  const selfConfirm = fact({ factId: 'duty-1', kind: 'production.count', payload: { quantity: 10, unit: 'pcs', countSlotId: 'S1' }, recordedBy: 'test:op', confirmedBy: 'test:op', effectiveFrom: T, effectiveTo: T + 1000 })
  const duty = ledger.apply({ fact: selfConfirm, ctx: testCtx, appliedAt: T })
  assert(!duty.ok && duty.issues.some((i) => i.code === 'DUTY_SEPARATION_VIOLATION'), '自我确认应拒绝')
  // 非测试主体（生产写入未开放）→ 拒绝
  const prodCtx: PermissionContext = { ...testCtx, subject: 'operator-a' }
  const prod = ledger.apply({ fact: { ...selfConfirm, confirmedBy: 'test:supervisor' }, ctx: prodCtx, appliedAt: T })
  assert(!prod.ok && prod.issues.some((i) => i.code === 'PRODUCTION_WRITE_DISABLED'), '生产主体写入应被拒绝')
  // 越权设备 → 拒绝
  const outOfScope = ledger.apply({ fact: { ...selfConfirm, equipmentId: 'eq-2', confirmedBy: 'test:supervisor' }, ctx: testCtx, appliedAt: T })
  assert(!outOfScope.ok && outOfScope.issues.some((i) => i.code === 'SCOPE_FORBIDDEN'), '越权设备应拒绝')
  return '自我确认 / 生产主体 / 越权设备 三类均拒绝'
})

await scenario('W3', 'W3-12', '重复投递不双记：同幂等键返回同一事实', () => {
  const ledger = new FactLedger(digestProvider)
  const event = fact({ factId: 'dup-1', kind: 'production.count', payload: { quantity: 10, unit: 'pcs', countSlotId: 'S1' }, idempotencyKey: 'dup-key', effectiveFrom: T, effectiveTo: T + 1000 })
  const first = ledger.apply({ fact: event, ctx: testCtx, appliedAt: T })
  const second = ledger.apply({ fact: event, ctx: testCtx, appliedAt: T + 5 })
  assert(first.ok && second.ok && second.idempotentReplay, '重复投递应幂等')
  const total = aggregateProduction({ equipmentId: 'eq-1', window: { from: T, to: T + 1000 }, facts: [ledger.current('dup-1')!] })
  assert(total.total === 10, `去重后总产量 ${String(total.total)} ≠ 10`)
  return '重复投递返回同一事实，产量不双记'
})

await scenario('W3', 'W3-13', 'F01 修订不改变旧版本原始内容；幂等重投仍返回 v1', () => {
  const ledger = new FactLedger(digestProvider)
  const v1 = fact({ factId: 'f01-1', kind: 'production.count', payload: { quantity: 10, unit: 'pcs', countSlotId: 'S1' }, idempotencyKey: 'f01-key', effectiveFrom: T, effectiveTo: T + 1000 })
  assert(ledger.apply({ fact: v1, ctx: testCtx, appliedAt: T }).ok, 'v1 首次写入失败')
  const digestBefore = factContentDigest(v1, digestProvider)
  assert(ledger.history('f01-1').length === 1, 'v1 写入后历史应为 1 条')
  const revised = ledger.revise({
    factId: 'f01-1',
    ctx: testCtx,
    expectedRevision: 1,
    patch: { factId: 'f01-2', payload: { quantity: 12, unit: 'pcs', countSlotId: 'S1' }, recordedAt: T + 10, recordedBy: 'test:b', reason: '更正', status: 'CONFIRMED', confirmedAt: T + 20, confirmedBy: 'test:supervisor' },
    appliedAt: T + 20,
  })
  assert(revised.ok, `v2 修订失败：${revised.issues.map((i) => i.code).join(',')}`)
  const history = ledger.history('f01-1')
  assert(history.length === 2, `追加 v2 后历史应为 2 条，实际 ${history.length}`)
  assert(history[0].supersededByRevision === 2, 'v1 应由 supersededByRevision 标记被取代')
  assert(history[0].fact.status === 'CONFIRMED', 'v1 原始内容不得被改写（status 保持 CONFIRMED）')
  assert(
    factContentDigest(history[0].fact, digestProvider) === digestBefore,
    '重算 v1 历史摘要必须与写入时一致（旧版本原始内容不可变）',
  )
  assert(history[0].contentDigest === digestBefore, 'v1 记录的 contentDigest 必须保持写入时的值')
  const v1Payload = history[0].fact.payload as { quantity: number; unit: string }
  assert(v1Payload.quantity === 10 && v1Payload.unit === 'pcs', 'v1 载荷不得被改写')
  assert(history[0].fact.confirmedBy === v1.confirmedBy && history[0].fact.reason === v1.reason, 'v1 确认信息与说明不得被改写')
  assert(Object.isFrozen(history[0].fact) && Object.isFrozen(history[0].fact.payload), '历史事实必须是冻结的不可变对象')
  try {
    ;(history[0].fact as { status: string }).status = 'SUPERSEDED'
  } catch {
    // 冻结即抛错，符合预期
  }
  assert(ledger.history('f01-1')[0].fact.status === 'CONFIRMED', '即使尝试改写，历史内容也不得变化')
  const integrity = ledger.verifyIntegrity('f01-1')
  assert(integrity.ok && integrity.checked === 2, `历史完整性校验失败：${JSON.stringify(integrity.mismatches)}`)
  // v1 原始幂等请求重投：返回 v1（不得与 v2 比较）
  const replay = ledger.apply({ fact: { ...v1 }, ctx: testCtx, appliedAt: T + 30 })
  assert(replay.ok && replay.idempotentReplay, 'v1 原始幂等请求重投应幂等成功')
  assert(
    replay.fact?.factId === 'f01-1' && replay.fact.revision === 1,
    `重投应返回 v1（f01-1@r1），实际 ${String(replay.fact?.factId)}@r${String(replay.fact?.revision)}`,
  )
  assert(ledger.history('f01-1').length === 2, '重投不得追加重发 v1')
  assert(ledger.current('f01-1')?.factId === 'f01-2', '当前版本仍应为 v2')
  // 同键异内容仍必须与**该键原始事实**比较 → IDEMPOTENCY_CONFLICT
  const conflictingReplay = ledger.apply({
    fact: { ...v1, payload: { quantity: 99, unit: 'pcs', countSlotId: 'S1' } },
    ctx: testCtx,
    appliedAt: T + 40,
  })
  assert(
    !conflictingReplay.ok && conflictingReplay.issues.some((i) => i.code === 'IDEMPOTENCY_CONFLICT'),
    '同键异内容必须与原始事实比较后拒绝',
  )
  return '历史摘要重算一致且冻结；重投返回 v1（f01-1@r1）而非 v2；异内容仍冲突'
})

await scenario('W3', 'W3-14', 'F02 同产品不同工单同时有效 → null（不得静默选最新）', () => {
  const a = ctxFact({ factId: 'f02-wo1', payload: { workOrderRef: 'WO-1', productRef: 'P-1' } })
  // 更新的一条也在有效期内：旧逻辑会静默取最新，故选 effectiveFrom 更晚的一条作为反例
  const b = ctxFact({ factId: 'f02-wo2', payload: { workOrderRef: 'WO-2', productRef: 'P-1' }, effectiveFrom: T + 10 })
  const res = resolveProductionContext({ equipmentId: 'eq-1', at: T + 1000, facts: [a, b] })
  assert(res.context === null, `同产品不同工单同时有效应返回 null，实际 ${String(res.context?.workOrderRef)}`)
  assert(/多个工单/.test(res.reason ?? ''), `应说明互斥工单，实际 ${res.reason}`)
  assert(/WO-1/.test(res.reason ?? '') && /WO-2/.test(res.reason ?? ''), '冲突说明应点名互斥工单')
  const evidence = res.conflicts.flatMap((entry) => entry.factIds)
  assert(evidence.includes('f02-wo1') && evidence.includes('f02-wo2'), `应同时暴露双方 factIds，实际 ${evidence.join('/')}`)
  assert(res.conflicts.length === 2 && res.conflicts.every((entry) => /互斥上下文/.test(entry.reason)), '每个互斥上下文都应带自己的事实证据')
  // 来源优先级策略不得替业务决定「在产的是哪个工单」
  const policy = precedencePolicy(['production.context'], [{ source: 'MANUAL', rank: 10 }])
  const withPolicy = resolveProductionContext({ equipmentId: 'eq-1', at: T + 1000, facts: [a, b], policy })
  assert(withPolicy.context === null && /多个工单/.test(withPolicy.reason ?? ''), '策略不得把不同工单静默择一')
  // 同产品同工单（同一业务身份）重复记录仍应唯一解析
  const sameWo = resolveProductionContext({ equipmentId: 'eq-1', at: T + 1000, facts: [a, { ...a, factId: 'f02-wo1-dup' }] })
  assert(
    sameWo.context?.workOrderRef === 'WO-1' && sameWo.context.factIds.length === 2,
    '同工单同内容的重复记录应解析为同一上下文（保留双方 factIds 作证据）',
  )
  // 已被取代的旧上下文不得造成假互斥
  const replaced = { ...a, factId: 'f02-wo1-r2', revision: 2, replacesFactId: 'f02-wo1', payload: { workOrderRef: 'WO-1', productRef: 'P-1' } }
  const afterRevision = resolveProductionContext({ equipmentId: 'eq-1', at: T + 1000, facts: [a, replaced] })
  assert(afterRevision.context?.contextId === 'f02-wo1-r2', '修正后的上下文应唯一生效（旧 revision 不参与）')
  return '同产品不同工单互斥 → null + 双方证据；策略不越权；同工单/修订后唯一解析'
})

await scenario('W3', 'W3-15', 'F03 质量按槽/修订链/幂等去重，冲突不重复累计', () => {
  const mk = (factId: string, payload: Record<string, unknown>, extra: Partial<BusinessFactEnvelope> = {}) =>
    fact({ factId, kind: 'quality.count', payload, effectiveFrom: T, effectiveTo: T + 3_600_000, ...extra })
  const q = (good: number, scrap: number, rework: number, total: number) => ({ good, scrap, rework, total, countSlotId: 'slot-Q' })
  const v1 = mk('f03-q1', q(8, 1, 1, 10), { idempotencyKey: 'f03-key-1' })
  const dupV1 = mk('f03-q1', q(8, 1, 1, 10), { idempotencyKey: 'f03-key-1' })
  const v2 = mk('f03-q1-r2', q(9, 1, 0, 10), { idempotencyKey: 'f03-key-1#r2', revision: 2, replacesFactId: 'f03-q1' })
  // 不同 factId / 不同幂等键但同槽同值的重复记录
  const dupSameSlot = mk('f03-q1-dup', q(9, 1, 0, 10), { idempotencyKey: 'f03-key-3' })
  const chainOnly = aggregateQuality({ equipmentId: 'eq-1', window: { from: T, to: T + 3_600_000 }, facts: [v1, dupV1, v2, dupSameSlot] })
  assert(chainOnly.good === 9, `修订链只计最新 v2（9 良品，不得累加 17/18），实际 ${String(chainOnly.good)}`)
  assert(chainOnly.scrap === 1 && chainOnly.rework === 0, `scrap/rework 应取 v2，实际 ${String(chainOnly.scrap)}/${String(chainOnly.rework)}`)
  assert(chainOnly.total === 10, `total 应 10，实际 ${String(chainOnly.total)}`)
  assert(chainOnly.consistent, `修订链去重后应一致：${chainOnly.issues.join(';')}`)
  assert(chainOnly.factIds.length === 1 && chainOnly.factIds[0] === 'f03-q1-r2', `只应计入最新 revision，实际 ${chainOnly.factIds.join('/')}`)
  assert(chainOnly.excluded.some((e) => e.factId === 'f03-q1' && /取代/.test(e.reason)), '被取代的 v1 应进 excluded 留痕')
  // 同槽异值 → 冲突；不得以「部分和」输出可被误用的数字
  const conflicting = mk('f03-q2', q(7, 2, 1, 10), { idempotencyKey: 'f03-key-2' })
  const conflictRes = aggregateQuality({ equipmentId: 'eq-1', window: { from: T, to: T + 3_600_000 }, facts: [v1, v2, conflicting] })
  assert(conflictRes.conflicts.some((c) => c.slotId === 'slot-Q'), '同槽冲突应显式报告')
  assert(conflictRes.good === null && conflictRes.total === null, `冲突槽不得输出任何总量（good/total 应 null），实际 ${String(conflictRes.good)}/${String(conflictRes.total)}`)
  assert(!conflictRes.consistent, '存在冲突时不得标记 consistent')
  // 不同槽且无冲突时仍能正常汇总
  const otherSlot = mk('f03-q3', { ...q(3, 0, 0, 3), countSlotId: 'slot-R' }, { idempotencyKey: 'f03-key-4' })
  const mixed = aggregateQuality({ equipmentId: 'eq-1', window: { from: T, to: T + 3_600_000 }, facts: [conflicting, otherSlot] })
  assert(mixed.good === 10 && mixed.total === 13 && mixed.conflicts.length === 0, `不同槽应正常相加，实际 ${String(mixed.good)}/${String(mixed.total)}`)
  assert(mixed.consistent, `无冲突时应一致：${mixed.issues.join(';')}`)
  return '修订链/同槽去重后 9；同槽冲突 → 全 null；无冲突时正常汇总'
})

await scenario('W3', 'W3-16', 'F03 同槽等值但单位不同 → 产量不可相加', () => {
  const pcs = fact({ factId: 'f03-p1', idempotencyKey: 'f03-p1-key', kind: 'production.count', payload: { quantity: 10, unit: 'pcs', countSlotId: 'slot-P' }, effectiveFrom: T, effectiveTo: T + 3_600_000 })
  const kg = fact({ factId: 'f03-p2', idempotencyKey: 'f03-p2-key', kind: 'production.count', payload: { quantity: 10, unit: 'kg', countSlotId: 'slot-P' }, effectiveFrom: T, effectiveTo: T + 3_600_000 })
  const res = aggregateProduction({ equipmentId: 'eq-1', window: { from: T, to: T + 3_600_000 }, facts: [pcs, kg] })
  assert(res.total === null, `同槽同值异单位应不可相加，实际 ${String(res.total)}`)
  assert(res.conflicts.some((c) => /单位不一致/.test(c.reason)), '应报告单位不一致冲突')
  assert(res.contributions.length === 0, '混单位槽不得贡献任何数量')
  // 同槽同值同单位（重复记录）：只计一次，单位必须进入汇总
  const dupPcs = fact({ factId: 'f03-p1-dup', idempotencyKey: 'f03-p1-dup-key', kind: 'production.count', payload: { quantity: 10, unit: 'pcs', countSlotId: 'slot-P' }, effectiveFrom: T, effectiveTo: T + 3_600_000 })
  const single = aggregateProduction({ equipmentId: 'eq-1', window: { from: T, to: T + 3_600_000 }, facts: [pcs, dupPcs] })
  assert(single.total === 10 && single.contributions.length === 1, `同槽等值同单位应只计一次，实际 ${String(single.total)}/${single.contributions.length}`)
  assert(single.unit === 'pcs', `等值分支也不得丢失单位，实际 ${String(single.unit)}`)
  return '同槽等值异单位 → total=null + 单位冲突；同值同单位只计一次且保留单位'
})

await scenario('W3', 'W3-17', 'F03 幂等身份：同键同内容去重、同键异内容冲突且不累计', () => {
  const mk = (factId: string, good: number, key: string) =>
    fact({
      factId,
      kind: 'quality.count',
      payload: { good, scrap: 1, rework: 0, total: good + 1, countSlotId: 'slot-I' },
      idempotencyKey: key,
      effectiveFrom: T,
      effectiveTo: T + 3_600_000,
    })
  const base = mk('f03-i1', 5, 'shared-key')
  const replay = mk('f03-i2', 5, 'shared-key')
  const deduped = aggregateQuality({ equipmentId: 'eq-1', window: { from: T, to: T + 3_600_000 }, facts: [base, replay] })
  assert(deduped.good === 5, `同幂等键同内容应只计一次（5），实际 ${String(deduped.good)}`)
  assert(deduped.excluded.some((e) => e.factId === 'f03-i2' && /幂等键/.test(e.reason)), '同键重复应进 excluded 留痕')
  const conflict = mk('f03-i3', 6, 'shared-key')
  const conflicted = aggregateQuality({ equipmentId: 'eq-1', window: { from: T, to: T + 3_600_000 }, facts: [base, conflict] })
  assert(conflicted.conflicts.some((c) => /幂等键/.test(c.reason)), `同键异内容应显式冲突，实际 ${JSON.stringify(conflicted.conflicts)}`)
  assert(conflicted.good === null && conflicted.total === null, `幂等冲突不得累计（应 null），实际 ${String(conflicted.good)}`)
  return '同键同内容 5（只计一次）；同键异内容冲突且总量 null'
})

await scenario('W3', 'W3-18', 'F03 修订链三版只计最新；同 revision 分叉 → 冲突', () => {
  const mk = (factId: string, payload: Record<string, unknown>, extra: Partial<BusinessFactEnvelope> = {}) =>
    fact({ factId, kind: 'quality.count', payload, effectiveFrom: T, effectiveTo: T + 3_600_000, ...extra })
  const slot = (good: number, scrap: number, rework: number) => ({ good, scrap, rework, total: 10, countSlotId: 'slot-B' })
  const r1 = mk('chain-1', slot(8, 1, 1), { idempotencyKey: 'chain-key' })
  const r2 = mk('chain-2', slot(9, 1, 0), { idempotencyKey: 'chain-key#r2', revision: 2, replacesFactId: 'chain-1' })
  const r3 = mk('chain-3', slot(7, 2, 1), { idempotencyKey: 'chain-key#r3', revision: 3, replacesFactId: 'chain-2' })
  const chained = aggregateQuality({ equipmentId: 'eq-1', window: { from: T, to: T + 3_600_000 }, facts: [r1, r2, r3] })
  assert(chained.good === 7 && chained.scrap === 2 && chained.rework === 1, `三版链只应计 r3，实际 ${String(chained.good)}/${String(chained.scrap)}/${String(chained.rework)}`)
  assert(chained.factIds.length === 1 && chained.factIds[0] === 'chain-3', `只应计入 chain-3，实际 ${chained.factIds.join('/')}`)
  assert(chained.excluded.filter((e) => /取代/.test(e.reason)).length === 2, 'r1/r2 均应留痕为被取代')
  const forkA = mk('fork-a', slot(5, 1, 0), { idempotencyKey: 'fork-key-a', revision: 2, replacesFactId: 'chain-1' })
  const forkB = mk('fork-b', slot(6, 1, 0), { idempotencyKey: 'fork-key-b', revision: 2, replacesFactId: 'chain-1' })
  const forked = aggregateQuality({ equipmentId: 'eq-1', window: { from: T, to: T + 3_600_000 }, facts: [r1, forkA, forkB] })
  assert(forked.conflicts.some((c) => /分叉/.test(c.reason)), `同 revision 分叉应显式冲突，实际 ${JSON.stringify(forked.conflicts)}`)
  assert(forked.good === null, `分叉链不得择一累计，实际 ${String(forked.good)}`)
  return '三版链只计 r3（r1/r2 留痕）；同 revision 分叉 → 冲突不累计'
})

await scenario('W3', 'W3-19', 'F02 同产品多模具同时有效 → null（不静默取最新）', () => {
  const approval = standardApprovalPolicy()
  const moldA = cycleStdFact({
    factId: 'std-mold-a',
    payload: { productRef: 'P-1', moldRef: 'M-1', idealCycleMs: 1200, unit: 'ms', approvedBy: 'process-owner' },
  })
  const moldB = cycleStdFact({
    factId: 'std-mold-b',
    payload: { productRef: 'P-1', moldRef: 'M-2', idealCycleMs: 1300, unit: 'ms', approvedBy: 'process-owner' },
    effectiveFrom: T + 10,
  })
  const res = resolveIdealCycle({ equipmentId: 'eq-1', productRef: 'P-1', at: T + 1000, facts: [moldA, moldB], approvalPolicy: approval })
  assert(res.standard === null, `同产品多模具互斥应 null，实际 ${String(res.standard?.moldRef)}`)
  assert(/模具/.test(res.reason ?? '') && /互斥/.test(res.reason ?? ''), `应说明模具互斥，实际 ${res.reason}`)
  const evidence = res.conflicts.flatMap((entry) => entry.factIds)
  assert(evidence.includes('std-mold-a') && evidence.includes('std-mold-b'), '应暴露双方事实证据')
  const single = resolveIdealCycle({ equipmentId: 'eq-1', productRef: 'P-1', at: T + 1000, facts: [moldA], approvalPolicy: approval })
  assert(single.standard?.moldRef === 'M-1', '单一模具应正常解析')
  return '同产品多模具互斥 → null + 双方证据；单模具正常'
})

await scenario('W3', 'W3-20', '决策 4：W1–W4 纯 TS 不触达数据库；P010 迁移严格由 W5-B 落地 012/013', () => {
  const opsDir = resolve(ROOT, 'src/models/operations')
  const files = readdirSync(opsDir).filter((file) => file.endsWith('.ts'))
  assert(files.length > 0, '未找到 operations 模块')
  for (const file of files) {
    const source = readFileSync(resolve(opsDir, file), 'utf8')
    assert(!/from ['"]pg['"]|SqlDatabase|INSERT INTO|CREATE TABLE/i.test(source), `${file} 不得触达数据库`)
  }
  // 决策 4 的执行语义（W5-B1 后收紧）：
  //  - W1–W4 纯 TS 层永不建表（上面已断言）；
  //  - P010 的表**只能**来自 W5-B 设计的两条迁移（012 账本 / 013 身份与评价），
  //    且版本号必须 >= 012（不得被塞进更早的迁移里）。
  const migrations = readFileSync(resolve(ROOT, 'server/src/db/migrations/index.ts'), 'utf8')
  const blocks = [...migrations.matchAll(/version:\s*'([0-9]{3})_([a-z0-9_]+)'/g)].map((m) => ({ version: m[1], name: m[2] }))
  for (const marker of ['business_fact', 'business_policy', 'business_principal', 'metric_evaluation']) {
    const firstUse = migrations.indexOf(marker)
    assert(firstUse >= 0, `迁移中缺少 ${marker}（W5-B1 未落地）`)
    const beforeMarker = migrations.slice(0, firstUse)
    const versionsBefore = [...beforeMarker.matchAll(/version:\s*'([0-9]{3})_/g)].map((m) => m[1])
    assert(
      versionsBefore.every((version) => version >= '012'),
      `${marker} 出现在 012 之前的迁移块（版本 ${versionsBefore.join(',')}）`,
    )
    assert(/'012_business_fact_ledger'|'013_business_identity_and_metric_evaluation'/.test(blocks.map((b) => `'${b.version}_${b.name}'`).join('|')), '缺少 012/013 版本号')
  }
  const p010Tables = [...migrations.matchAll(/P010_W5A_[A-Z_]+/g)].map((m) => m[0])
  assert(p010Tables.length > 0, 'W5-B1 表清单常量缺失')
  return `${files.length} 个纯 TS 模块无 DB 依赖；P010 表仅由 012/013 迁移引入`
})

/* ================================================================== */
/* W3 · F04 产量修订链收敛（与质量侧同一语义）                       */
/* ================================================================== */

await scenario('W3', 'W3-21', 'F04 产量修订链：只计有效 revision（同槽/三版链）', () => {
  const mk = (factId: string, quantity: number, extra: Partial<BusinessFactEnvelope> = {}) =>
    fact({
      factId,
      idempotencyKey: `${factId}-key`,
      kind: 'production.count',
      payload: { quantity, unit: 'pcs', countSlotId: 'slot-R' },
      effectiveFrom: T,
      effectiveTo: T + 3_600_000,
      ...extra,
    })
  const v1 = mk('prod-1', 10)
  const v2 = mk('prod-2', 12, { revision: 2, replacesFactId: 'prod-1' })
  const res = aggregateProduction({ equipmentId: 'eq-1', window: { from: T, to: T + 3_600_000 }, facts: [v1, v2] })
  assert(res.total === 12, `只应计 v2=12（不得 22/10），实际 ${String(res.total)}`)
  assert(res.conflicts.length === 0 && res.reason === null, `链收敛后不应有冲突：${JSON.stringify(res.conflicts)}`)
  assert(res.contributions.length === 1 && res.contributions[0].factId === 'prod-2' && res.contributions[0].revision === 2, `只应有 1 条贡献且为 v2，实际 ${JSON.stringify(res.contributions)}`)
  assert(res.excluded.some((e) => e.factId === 'prod-1' && /取代/.test(e.reason)), 'v1 应进 excluded 留痕为被取代')
  const v3 = mk('prod-3', 11, { revision: 3, replacesFactId: 'prod-2' })
  const chained = aggregateProduction({ equipmentId: 'eq-1', window: { from: T, to: T + 3_600_000 }, facts: [v1, v2, v3] })
  assert(chained.total === 11, `三版链只应计 r3=11，实际 ${String(chained.total)}`)
  assert(chained.excluded.filter((e) => /取代/.test(e.reason)).length === 2, 'v1/v2 均应留痕为被取代')
  // 与 aggregateQuality() 的修订链语义一致：同样只计最高 revision，低版本均入 excluded
  const q = (factId: string, good: number, extra: Partial<BusinessFactEnvelope> = {}) =>
    fact({
      factId,
      idempotencyKey: `${factId}-key`,
      kind: 'quality.count',
      payload: { good, scrap: 1, rework: 0, total: 10, countSlotId: 'slot-R' },
      effectiveFrom: T,
      effectiveTo: T + 3_600_000,
      ...extra,
    })
  const quality = aggregateQuality({
    equipmentId: 'eq-1',
    window: { from: T, to: T + 3_600_000 },
    facts: [q('qual-1', 8), q('qual-2', 9, { revision: 2, replacesFactId: 'qual-1' })],
  })
  assert(quality.good === 9 && quality.total === 10, `质量侧只应计 r2（9/10），实际 ${String(quality.good)}/${String(quality.total)}`)
  assert(quality.excluded.some((e) => e.factId === 'qual-1' && /取代/.test(e.reason)), '质量侧也应把 r1 留痕为被取代')
  return '10→12 只计 12；10→12→11 只计 11；质量侧同语义（8→9 只计 9）'
})

await scenario('W3', 'W3-22', 'F04 修订换槽：不得把 v1/v2 双计（顺序无关）', () => {
  const v1 = fact({ factId: 'slot-shift-1', idempotencyKey: 'slot-shift-1-key', kind: 'production.count', payload: { quantity: 10, unit: 'pcs', countSlotId: 'slot-A' }, effectiveFrom: T, effectiveTo: T + 3_600_000 })
  // v2 更换了 countSlotId（口径修正），仍取代 v1
  const v2 = fact({ factId: 'slot-shift-2', idempotencyKey: 'slot-shift-2-key', kind: 'production.count', payload: { quantity: 12, unit: 'pcs', countSlotId: 'slot-B' }, effectiveFrom: T, effectiveTo: T + 3_600_000, revision: 2, replacesFactId: 'slot-shift-1' })
  const forward = aggregateProduction({ equipmentId: 'eq-1', window: { from: T, to: T + 3_600_000 }, facts: [v1, v2] })
  assert(forward.total === 12, `换槽后只应计 v2=12（不得 22），实际 ${String(forward.total)}`)
  assert(forward.contributions.length === 1 && forward.contributions[0].slotId === 'slot-B', `只应贡献新槽 slot-B，实际 ${JSON.stringify(forward.contributions)}`)
  assert(forward.conflicts.length === 0, `换槽不构成槽内冲突：${JSON.stringify(forward.conflicts)}`)
  const reversed = aggregateProduction({ equipmentId: 'eq-1', window: { from: T, to: T + 3_600_000 }, facts: [v2, v1] })
  assert(reversed.total === 12 && reversed.contributions[0].factId === 'slot-shift-2', `输入顺序不改变结果（应 12/slot-shift-2），实际 ${String(reversed.total)}`)
  // 对照：无 replacesFactId 的两条不同槽事实仍按既有规则相加（不得因“槽不同”误吞）
  const plainA = fact({ factId: 'plain-a', idempotencyKey: 'plain-a-key', kind: 'production.count', payload: { quantity: 10, unit: 'pcs', countSlotId: 'slot-A' }, effectiveFrom: T, effectiveTo: T + 3_600_000 })
  const plainB = fact({ factId: 'plain-b', idempotencyKey: 'plain-b-key', kind: 'production.count', payload: { quantity: 12, unit: 'pcs', countSlotId: 'slot-B' }, effectiveFrom: T, effectiveTo: T + 3_600_000 })
  const additive = aggregateProduction({ equipmentId: 'eq-1', window: { from: T, to: T + 3_600_000 }, facts: [plainA, plainB] })
  assert(additive.total === 22, `无修订关系的不同槽仍应相加 22，实际 ${String(additive.total)}`)
  return '换槽只计 v2=12（正/反序一致）；无修订关系的不同槽仍相加 22'
})

await scenario('W3', 'W3-23', 'F04 修订链并发分叉 → 冲突（不得选更高 revision 或最后一条）', () => {
  const v1 = fact({ factId: 'fork-1', idempotencyKey: 'fork-1-key', kind: 'production.count', payload: { quantity: 10, unit: 'pcs', countSlotId: 'slot-F' }, effectiveFrom: T, effectiveTo: T + 3_600_000 })
  const forkA = fact({ factId: 'fork-a', idempotencyKey: 'fork-a-key', kind: 'production.count', payload: { quantity: 12, unit: 'pcs', countSlotId: 'slot-F' }, effectiveFrom: T, effectiveTo: T + 3_600_000, revision: 2, replacesFactId: 'fork-1' })
  const forkB = fact({ factId: 'fork-b', idempotencyKey: 'fork-b-key', kind: 'production.count', payload: { quantity: 13, unit: 'pcs', countSlotId: 'slot-G' }, effectiveFrom: T, effectiveTo: T + 3_600_000, revision: 2, replacesFactId: 'fork-1' })
  const forked = aggregateProduction({ equipmentId: 'eq-1', window: { from: T, to: T + 3_600_000 }, facts: [v1, forkA, forkB] })
  assert(forked.total === null, `分叉应 total=null（不得 12/13/25），实际 ${String(forked.total)}`)
  assert(forked.unit === null, '分叉时不得输出单位')
  assert(forked.conflicts.some((c) => /分叉/.test(c.reason)), `应暴露分叉冲突，实际 ${JSON.stringify(forked.conflicts)}`)
  const forkEvidence = forked.conflicts.flatMap((c) => c.factIds)
  assert(forkEvidence.includes('fork-a') && forkEvidence.includes('fork-b'), `冲突应包含双方 factIds，实际 ${forkEvidence.join('/')}`)
  assert(forked.contributions.length === 0, '分叉链不得贡献任何数量（不输出可被误用的部分和）')
  // 同 revision 分叉但内容一致 → 属重复记录，去重后只计一次
  const twin = fact({ factId: 'fork-a-twin', idempotencyKey: 'fork-a-twin-key', kind: 'production.count', payload: { quantity: 12, unit: 'pcs', countSlotId: 'slot-F' }, effectiveFrom: T, effectiveTo: T + 3_600_000, revision: 2, replacesFactId: 'fork-1' })
  const twinned = aggregateProduction({ equipmentId: 'eq-1', window: { from: T, to: T + 3_600_000 }, facts: [v1, forkA, twin] })
  assert(twinned.total === 12 && twinned.conflicts.length === 0, `同内容分叉应去重后计 12，实际 ${String(twinned.total)}/${JSON.stringify(twinned.conflicts)}`)
  // 质量侧同构分叉也必须冲突（语义一致）
  const q = (factId: string, good: number, extra: Partial<BusinessFactEnvelope> = {}) =>
    fact({ factId, idempotencyKey: `${factId}-key`, kind: 'quality.count', payload: { good, scrap: 1, rework: 0, total: 10, countSlotId: 'slot-Q' }, effectiveFrom: T, effectiveTo: T + 3_600_000, ...extra })
  const qFork = aggregateQuality({
    equipmentId: 'eq-1',
    window: { from: T, to: T + 3_600_000 },
    facts: [q('qf-1', 8), q('qf-a', 9, { revision: 2, replacesFactId: 'qf-1' }), q('qf-b', 7, { revision: 2, replacesFactId: 'qf-1' })],
  })
  assert(qFork.good === null && qFork.conflicts.some((c) => /分叉/.test(c.reason)), '质量侧同构分叉也应冲突且不择一')
  return '分叉 → total=null + 双方证据 + 零贡献；同内容分叉去重=12；质量侧同语义'
})

await scenario('W3', 'W3-24', 'F04 保留既有规则：槽相加/幂等/DRAFT，冲突不出部分和', () => {
  const mk = (factId: string, quantity: number, slot: string, extra: Partial<BusinessFactEnvelope> = {}) =>
    fact({
      factId,
      idempotencyKey: `${factId}-key`,
      kind: 'production.count',
      payload: { quantity, unit: 'pcs', countSlotId: slot },
      effectiveFrom: T,
      effectiveTo: T + 3_600_000,
      ...extra,
    })
  // (a) 同幂等键同内容（不同 factId）→ 只计一次
  const replay = aggregateProduction({
    equipmentId: 'eq-1',
    window: { from: T, to: T + 3_600_000 },
    facts: [
      fact({ factId: 'idem-p1', idempotencyKey: 'prod-shared-key', kind: 'production.count', payload: { quantity: 7, unit: 'pcs', countSlotId: 'slot-I' }, effectiveFrom: T, effectiveTo: T + 3_600_000 }),
      fact({ factId: 'idem-p2', idempotencyKey: 'prod-shared-key', kind: 'production.count', payload: { quantity: 7, unit: 'pcs', countSlotId: 'slot-I' }, effectiveFrom: T, effectiveTo: T + 3_600_000 }),
    ],
  })
  assert(replay.total === 7, `同幂等键同内容只应计一次（7），实际 ${String(replay.total)}`)
  assert(replay.excluded.some((e) => e.factId === 'idem-p2' && /幂等键/.test(e.reason)), '重复投递应进 excluded 留痕')
  // (b) 同幂等键异内容 → 冲突，total=null
  const idemConflict = aggregateProduction({
    equipmentId: 'eq-1',
    window: { from: T, to: T + 3_600_000 },
    facts: [
      fact({ factId: 'idem-q1', idempotencyKey: 'prod-shared-key-2', kind: 'production.count', payload: { quantity: 7, unit: 'pcs', countSlotId: 'slot-J' }, effectiveFrom: T, effectiveTo: T + 3_600_000 }),
      fact({ factId: 'idem-q2', idempotencyKey: 'prod-shared-key-2', kind: 'production.count', payload: { quantity: 8, unit: 'pcs', countSlotId: 'slot-J' }, effectiveFrom: T, effectiveTo: T + 3_600_000 }),
    ],
  })
  assert(idemConflict.total === null && idemConflict.conflicts.some((c) => /幂等键/.test(c.reason)), `同键异内容应冲突且 total=null，实际 ${String(idemConflict.total)}`)
  // (c) DRAFT 修订不得覆盖已确认 v1，也不得因未被计入而丢失提示
  const draftRevision = aggregateProduction({
    equipmentId: 'eq-1',
    window: { from: T, to: T + 3_600_000 },
    facts: [
      mk('draft-1', 10, 'slot-D'),
      mk('draft-2', 12, 'slot-D', { revision: 2, replacesFactId: 'draft-1', status: 'DRAFT', confirmedBy: null, confirmedAt: null }),
    ],
  })
  assert(draftRevision.total === 10, `DRAFT 修订不得覆盖已确认 v1（应 10），实际 ${String(draftRevision.total)}`)
  assert(draftRevision.excluded.some((e) => e.factId === 'draft-2' && /DRAFT/.test(e.reason)), 'DRAFT 应被排除并说明')
  // (d) 冲突未裁决时不得输出可被误用的部分和：干净槽 + 冲突槽 → total/unit 均 null
  const mixedConflict = aggregateProduction({
    equipmentId: 'eq-1',
    window: { from: T, to: T + 3_600_000 },
    facts: [mk('mixed-clean', 20, 'slot-K'), mk('mixed-a', 5, 'slot-L'), mk('mixed-b', 6, 'slot-L')],
  })
  assert(mixedConflict.total === null && mixedConflict.unit === null, `任一槽冲突时不得输出部分和或单位，实际 ${String(mixedConflict.total)}/${String(mixedConflict.unit)}`)
  assert(mixedConflict.reason !== null && /不可确定/.test(mixedConflict.reason), `应说明不可确定，实际 ${mixedConflict.reason}`)
  // (e) 跨槽无冲突仍然相加（保留既有规则）
  const additive = aggregateProduction({ equipmentId: 'eq-1', window: { from: T, to: T + 3_600_000 }, facts: [mk('sum-a', 20, 'slot-M'), mk('sum-b', 5, 'slot-N')] })
  assert(additive.total === 25 && additive.unit === 'pcs', `不同槽应相加 25，实际 ${String(additive.total)}/${String(additive.unit)}`)
  return '同键同内容=7；同键异内容冲突；DRAFT 不覆盖 v1；冲突不出部分和；跨槽仍相加'
})

/* ================================================================== */
/* W4 · OEE readiness / 指标计算 / 输入快照与可复算性                 */
/* ================================================================== */

const W4_T = 4_000_000
const W4_HOUR = 3_600_000
const W4_WINDOW = { from: W4_T, to: W4_T + W4_HOUR }

const w4Occurrence = (from = W4_T, to = W4_T + W4_HOUR, occurrenceId = 'w4-occ-1'): ShiftOccurrence => ({
  occurrenceId,
  templateId: 'w4-tpl-1',
  scopeId: 'eq-1',
  startAt: from,
  endAt: to,
  breaks: [],
  invalidBreaks: [],
  crossesMidnight: false,
})

/** 决策 2：标准节拍来源绑定 + 业务批准 */
const w4ApprovalPolicy = (): IdealCycleApprovalPolicy => ({
  policyId: 'w4-std-approval',
  version: 'v1',
  status: 'APPROVED',
  approvedBy: 'plant-owner',
  approvedAt: W4_T,
  bindings: [{ source: 'MANUAL', sourceRef: 'std-sheet-1', approvalRef: 'APR-STD-1' }],
})

const w4Context = (factId: string, productRef: string, workOrderRef: string, from: number, to: number) =>
  fact({
    factId,
    idempotencyKey: `${factId}-key`,
    kind: 'production.context',
    payload: { productRef, workOrderRef },
    source: 'MANUAL',
    sourceRef: 'wo-sheet-1',
    effectiveFrom: from,
    effectiveTo: to,
  })

const w4Standard = (factId: string, productRef: string, idealCycleMs: number, from: number, to: number) =>
  fact({
    factId,
    idempotencyKey: `${factId}-key`,
    kind: 'ideal.cycle',
    payload: { productRef, idealCycleMs, unit: 'ms', approvedBy: 'process-owner' },
    source: 'MANUAL',
    sourceRef: 'std-sheet-1',
    effectiveFrom: from,
    effectiveTo: to,
  })

const w4State = (factId: string, state: string, from: number, to: number) =>
  fact({
    factId,
    idempotencyKey: `${factId}-key`,
    kind: 'operating.state',
    payload: { state },
    source: 'PLC',
    sourceRef: 'plc-1',
    effectiveFrom: from,
    effectiveTo: to,
    confirmedBy: 'test:supervisor',
  })

const w4Count = (
  factId: string,
  quantity: number,
  from: number,
  to: number,
  slotId = 'w4-slot-1',
  extra: Partial<BusinessFactEnvelope> = {},
) =>
  fact({
    factId,
    idempotencyKey: `${factId}-key`,
    kind: 'production.count',
    payload: { quantity, unit: 'pcs', countSlotId: slotId },
    effectiveFrom: from,
    effectiveTo: to,
    ...extra,
  })

const w4Quality = (factId: string, good: number, scrap: number, rework: number, total: number, from: number, to: number) =>
  fact({
    factId,
    idempotencyKey: `${factId}-key`,
    kind: 'quality.count',
    payload: { good, scrap, rework, total, countSlotId: 'w4-q-slot-1' },
    effectiveFrom: from,
    effectiveTo: to,
  })

/** 基线：1h 班次（无休息）、RUNNING 3000s + STOPPED 600s、节拍 1000ms/pcs、产量 2700、良品 2600 */
const w4Baseline = (): BusinessFactEnvelope[] => [
  w4Context('w4-ctx-1', 'P-1', 'WO-1', W4_T, W4_T + W4_HOUR),
  w4Standard('w4-std-1', 'P-1', 1000, W4_T, W4_T + W4_HOUR),
  w4State('w4-state-run', 'RUNNING', W4_T, W4_T + 3_000_000),
  w4State('w4-state-stop', 'STOPPED', W4_T + 3_000_000, W4_T + W4_HOUR),
  w4Count('w4-count-1', 2700, W4_T, W4_T + W4_HOUR),
  w4Quality('w4-q-1', 2600, 100, 0, 2700, W4_T, W4_T + W4_HOUR),
]

const w4Evaluate = (facts: readonly BusinessFactEnvelope[], overrides: Partial<EvaluateOeeInput> = {}) =>
  evaluateOee({
    equipmentId: 'eq-1',
    window: W4_WINDOW,
    evaluationAt: W4_T + W4_HOUR,
    facts,
    occurrences: [w4Occurrence()],
    policies: { approval: w4ApprovalPolicy() },
    digest: digestProvider,
    ...overrides,
  })

const assertApprox = (actual: number | null, expected: number, label: string, eps = 1e-9): void => {
  assert(actual !== null && Math.abs(actual - expected) <= eps, `${label}：期望 ${expected}，实际 ${String(actual)}`)
}

await scenario('W4', 'W4-1', '四态 readiness：完整输入 → A/P/Q/OEE 均 READY', () => {
  const evaluation = w4Evaluate(w4Baseline())
  for (const key of ['availability', 'performance', 'quality', 'oee'] as const) {
    const metric = evaluation.metrics[key]
    assert(metric.readiness === 'READY', `${key} 应 READY，实际 ${metric.readiness}：${metric.reasonCodes.join(',')}`)
    assert(metric.value !== null, `${key} 应有数值`)
    assert(metric.definitionVersion === OEE_FORMULA.definitionVersion, `${key} 公式版本应为 ${OEE_FORMULA.definitionVersion}`)
    assert(metric.reasonCodes.length === 0, `${key} 不应有 reason code：${metric.reasonCodes.join(',')}`)
    assert(metric.requiredInputs.length > 0, `${key} 必须声明 requiredInputs`)
    assert(metric.missingInputs.length === 0, `${key} 不应有 missingInputs`)
    assert(/^[0-9a-f]{64}$/.test(metric.inputDigest), `${key} inputDigest 应为 SHA-256`)
    assert(/^[0-9a-f]{64}$/.test(metric.resultDigest), `${key} resultDigest 应为 SHA-256`)
    assert(metric.evaluationAt === W4_T + W4_HOUR, `${key} 必须使用显式 evaluationAt`)
  }
  return 'A/P/Q/OEE 四态均 READY，公式版本与摘要齐备'
})

await scenario('W4', 'W4-2', 'A/P/Q/OEE 正常值（含 measures 与分段证据）', () => {
  const evaluation = w4Evaluate(w4Baseline())
  assertApprox(evaluation.metrics.availability.value, 3_000_000 / 3_600_000, 'Availability')
  assertApprox(evaluation.metrics.performance.value, 2_700_000 / 3_000_000, 'Performance')
  assertApprox(evaluation.metrics.quality.value, 2600 / 2700, 'Quality')
  assertApprox(
    evaluation.metrics.oee.value,
    (3_000_000 / 3_600_000) * (2_700_000 / 3_000_000) * (2600 / 2700),
    'OEE',
  )
  const measures = evaluation.metrics.oee.measures
  assert(measures.plannedProductionMs === 3_600_000, `planned=${String(measures.plannedProductionMs)}`)
  assert(measures.runTimeMs === 3_000_000, `runTime=${String(measures.runTimeMs)}`)
  assert(measures.unverifiedMs === 0, `unverified=${String(measures.unverifiedMs)}`)
  assert(measures.idealProductionMs === 2_700_000, `ideal=${String(measures.idealProductionMs)}`)
  assert(measures.productionTotalCount === 2700, `productionTotal=${String(measures.productionTotalCount)}`)
  assert(measures.qualityGoodCount === 2600 && measures.qualityTotalCount === 2700, 'quality 计数')
  assert(measures.estimated === false && measures.uncertainty === null, 'READY 不得标记估算')
  assert(evaluation.segments.length === 1, `分段数 ${evaluation.segments.length}`)
  const segment = evaluation.segments[0]
  assert(segment.productRef === 'P-1' && segment.workOrderRef === 'WO-1', '分段必须带产品/工单上下文')
  assert(segment.idealCycleMs === 1000 && segment.productionTotal === 2700, '分段节拍/产量')
  assert(segment.standardApprovalRef === 'APR-STD-1', '分段必须带标准节拍批准引用')
  assert(evaluation.basis.statisticalBasis === 'PLANNED_PRODUCTION', '统计基应为计划生产区间')
  return 'A=0.8333 P=0.9 Q=0.9630 OEE=0.7222；分段带产品/工单/节拍批准'
})

await scenario('W4', 'W4-3', '缺班次 → Availability/Performance INSUFFICIENT_DATA，Quality 独立可用', () => {
  const evaluation = w4Evaluate(w4Baseline(), { occurrences: [] })
  const availability = evaluation.metrics.availability
  assert(availability.readiness === 'INSUFFICIENT_DATA' && availability.value === null, '缺班次不得产出 Availability')
  assert(availability.reasonCodes.includes(OEE_REASON.SHIFT_MISSING), `应标记 SHIFT_MISSING：${availability.reasonCodes.join(',')}`)
  assert(availability.missingInputs.includes('plannedProduction'), 'missingInputs 应含 plannedProduction')
  assert(evaluation.metrics.performance.readiness === 'INSUFFICIENT_DATA', 'Performance 也应不可用')
  assert(evaluation.metrics.quality.readiness === 'READY', 'Quality 不依赖班次，应仍 READY')
  assert(evaluation.metrics.oee.readiness === 'INSUFFICIENT_DATA' && evaluation.metrics.oee.value === null, 'OEE 不得生成数值')
  return '缺班次 → A/P/OEE 不可用；Q 独立 READY（因子 readiness 分离）'
})

await scenario('W4', 'W4-4', '缺标准节拍 → Performance INSUFFICIENT_DATA（不默认节拍）', () => {
  const facts = w4Baseline().filter((entry) => entry.kind !== 'ideal.cycle')
  const evaluation = w4Evaluate(facts)
  const performance = evaluation.metrics.performance
  assert(performance.readiness === 'INSUFFICIENT_DATA' && performance.value === null, '缺节拍不得产出 Performance')
  assert(performance.reasonCodes.includes(OEE_REASON.IDEAL_CYCLE_MISSING), `应标记 IDEAL_CYCLE_MISSING：${performance.reasonCodes.join(',')}`)
  assert(performance.missingInputs.includes('idealCycle'), 'missingInputs 应含 idealCycle')
  assert(evaluation.metrics.availability.readiness === 'READY', 'Availability 不受节拍影响')
  assert(evaluation.metrics.oee.value === null, 'OEE 不得生成数值')
  return '缺节拍 → Performance 不可用（无默认节拍）；A 保持 READY'
})

await scenario('W4', 'W4-5', '缺正式产量 → Performance INSUFFICIENT_DATA（不用周期数补）', () => {
  const facts = w4Baseline().filter((entry) => entry.kind !== 'production.count')
  const evaluation = w4Evaluate(facts)
  const performance = evaluation.metrics.performance
  assert(performance.readiness === 'INSUFFICIENT_DATA', `缺产量不得产出 Performance：${performance.reasonCodes.join(',')}`)
  assert(performance.reasonCodes.includes(OEE_REASON.PRODUCTION_COUNT_MISSING), 'should PRODUCTION_COUNT_MISSING')
  assert(performance.missingInputs.includes('productionCount'), 'missingInputs 应含 productionCount')
  assert(evaluation.metrics.quality.readiness === 'READY', 'Quality 不受产量事实影响')
  return '缺产量 → Performance 不可用（周期候选不能顶替正式产量）'
})

await scenario('W4', 'W4-6', '缺质量 → Quality INSUFFICIENT_DATA，A 仍 READY，OEE 不可用', () => {
  const facts = w4Baseline().filter((entry) => entry.kind !== 'quality.count')
  const evaluation = w4Evaluate(facts)
  const quality = evaluation.metrics.quality
  assert(quality.readiness === 'INSUFFICIENT_DATA' && quality.value === null, '缺质量不得产出 Quality')
  assert(quality.reasonCodes.includes(OEE_REASON.QUALITY_COUNT_MISSING), `应标记 QUALITY_COUNT_MISSING：${quality.reasonCodes.join(',')}`)
  assert(quality.missingInputs.includes('qualityCount'), 'missingInputs 应含 qualityCount')
  assert(evaluation.metrics.availability.readiness === 'READY', 'Availability 应仍 READY（可单独发布）')
  assert(evaluation.metrics.oee.readiness === 'INSUFFICIENT_DATA' && evaluation.metrics.oee.value === null, 'OEE 不得生成数值')
  assert(evaluation.metrics.oee.reasonCodes.includes(OEE_REASON.OEE_FACTOR_UNAVAILABLE), 'OEE 应说明因子不可用')
  return '缺质量 → Q/OEE 不可用，A 单独 READY（V05）'
})

await scenario('W4', 'W4-7', 'UNKNOWN 运行状态 → Run Time 不可验证（不假定正常运行）', () => {
  // 后 600s 没有任何状态事实 → UNKNOWN
  const facts = w4Baseline().filter((entry) => entry.factId !== 'w4-state-stop')
  const evaluation = w4Evaluate(facts)
  const availability = evaluation.metrics.availability
  assert(availability.readiness === 'INSUFFICIENT_DATA' && availability.value === null, '不可验证区间不得产出 Availability')
  assert(availability.reasonCodes.includes(OEE_REASON.RUN_TIME_UNVERIFIED), `应标记 RUN_TIME_UNVERIFIED：${availability.reasonCodes.join(',')}`)
  assert(availability.measures.unverifiedMs === 600_000, `unverified=${String(availability.measures.unverifiedMs)}`)
  assert(evaluation.snapshot.unverifiedIntervals.length === 1, '快照应记录不可验证区间')
  assert(evaluation.snapshot.unverifiedIntervals[0].to - evaluation.snapshot.unverifiedIntervals[0].from === 600_000, '不可验证区间长度应为 600s')
  return 'UNKNOWN 区间 → Run Time 不可验证（600s），不假定运行'
})

await scenario('W4', 'W4-8', '采集缺口 → 不可验证 + DATA_GAP_PRESENT', () => {
  const gaps = [{ fromAt: W4_T + 1_000_000, toAt: W4_T + 1_300_000 }]
  const evaluation = w4Evaluate(w4Baseline(), { gaps })
  const availability = evaluation.metrics.availability
  assert(availability.readiness === 'INSUFFICIENT_DATA' && availability.value === null, '缺口不得产出 Availability')
  assert(availability.reasonCodes.includes(OEE_REASON.RUN_TIME_UNVERIFIED), '应标记 RUN_TIME_UNVERIFIED')
  assert(availability.reasonCodes.includes(OEE_REASON.DATA_GAP_PRESENT), `应标记 DATA_GAP_PRESENT：${availability.reasonCodes.join(',')}`)
  assert(availability.measures.unverifiedMs === 300_000, `unverified=${String(availability.measures.unverifiedMs)}`)
  return '缺口 300s → 不可验证 + 显式缺口原因'
})

await scenario('W4', 'W4-9', '停机冲突 → Run Time 不得自行择一（保留双方证据）', () => {
  const downtime = fact({
    factId: 'w4-downtime-1',
    idempotencyKey: 'w4-downtime-1-key',
    kind: 'downtime.event',
    payload: { reasonRef: 'reason-1', lossCategory: 'UNPLANNED' },
    source: 'MANUAL',
    sourceRef: 'downtime-sheet-1',
    effectiveFrom: W4_T + 1_000_000,
    effectiveTo: W4_T + 1_200_000,
  })
  const evaluation = w4Evaluate([...w4Baseline(), downtime])
  const availability = evaluation.metrics.availability
  assert(availability.readiness === 'INSUFFICIENT_DATA' && availability.value === null, '停机冲突不得产出 Availability')
  assert(
    availability.reasonCodes.includes(OEE_REASON.DOWNTIME_STATE_CONFLICT),
    `应标记 DOWNTIME_STATE_CONFLICT：${availability.reasonCodes.join(',')}`,
  )
  assert(availability.evidenceRefs.includes('w4-downtime-1'), '证据必须包含停机事实')
  assert(availability.evidenceRefs.includes('w4-state-run'), '证据必须包含相关 RUNNING 状态事实')
  return '已确认停机 ∩ RUNNING → 冲突留证，Run Time 不可用'
})

await scenario('W4', 'W4-10', '班次重叠 → computable=false 不得当 0ms 分母', () => {
  const evaluation = w4Evaluate(w4Baseline(), {
    occurrences: [w4Occurrence(), w4Occurrence(W4_T, W4_T + W4_HOUR, 'w4-occ-overlap')],
  })
  const availability = evaluation.metrics.availability
  assert(availability.readiness === 'INSUFFICIENT_DATA' && availability.value === null, '班次重叠不得产出 Availability')
  assert(
    availability.reasonCodes.includes(OEE_REASON.PLANNED_PRODUCTION_NOT_COMPUTABLE),
    `应标记 PLANNED_PRODUCTION_NOT_COMPUTABLE：${availability.reasonCodes.join(',')}`,
  )
  assert(availability.measures.plannedProductionMs === null, '不可计算时 plannedProductionMs 必须为 null（不得是 0）')
  assert(evaluation.snapshot.plannedProduction.computable === false, '快照应记录 computable=false')
  assert(evaluation.diagnostics.some((entry) => entry.code === 'SHIFT_OVERLAP'), '应带 SHIFT_OVERLAP 诊断')
  return '班次重叠 → computable=false，分母不可用（非 0ms）'
})

await scenario('W4', 'W4-11', '零分母（班次被计划停机完全占用）→ INVALID', () => {
  const plannedStop = fact({
    factId: 'w4-planned-stop-1',
    idempotencyKey: 'w4-planned-stop-1-key',
    kind: 'planned.stop',
    payload: { reasonRef: 'maintenance' },
    source: 'MANUAL',
    sourceRef: 'plan-1',
    effectiveFrom: W4_T,
    effectiveTo: W4_T + W4_HOUR,
  })
  const evaluation = w4Evaluate([...w4Baseline(), plannedStop])
  const availability = evaluation.metrics.availability
  assert(availability.readiness === 'INVALID' && availability.value === null, `计划时间为 0 应 INVALID，实际 ${availability.readiness}`)
  assert(availability.reasonCodes.includes(OEE_REASON.ZERO_DENOMINATOR), '应标记 ZERO_DENOMINATOR')
  assert(availability.reasonCodes.includes(OEE_REASON.PLANNED_PRODUCTION_ZERO), '应标记 PLANNED_PRODUCTION_ZERO')
  assert(evaluation.metrics.oee.readiness === 'INVALID' && evaluation.metrics.oee.value === null, 'OEE 应 INVALID')
  return '零计划生产时间 → INVALID（不补 0/100%，无 NaN/Infinity）'
})

await scenario('W4', 'W4-12', '多产品分段：按产品分别取节拍，跨上下文事实不得混算', () => {
  const facts: BusinessFactEnvelope[] = [
    w4Context('w4-ctx-p1', 'P-1', 'WO-1', W4_T, W4_T + 1_800_000),
    w4Context('w4-ctx-p2', 'P-2', 'WO-2', W4_T + 1_800_000, W4_T + W4_HOUR),
    w4Standard('w4-std-p1', 'P-1', 1000, W4_T, W4_T + W4_HOUR),
    w4Standard('w4-std-p2', 'P-2', 2000, W4_T, W4_T + W4_HOUR),
    w4State('w4-state-run', 'RUNNING', W4_T, W4_T + W4_HOUR),
    w4Count('w4-count-p1', 1000, W4_T, W4_T + 1_800_000, 'w4-slot-p1'),
    w4Count('w4-count-p2', 500, W4_T + 1_800_000, W4_T + W4_HOUR, 'w4-slot-p2'),
    w4Quality('w4-q-p', 1400, 100, 0, 1500, W4_T, W4_T + W4_HOUR),
  ]
  const evaluation = w4Evaluate(facts)
  assert(evaluation.segments.length === 2, `应按产品分 2 段，实际 ${evaluation.segments.length}`)
  assert(evaluation.segments[0].productRef === 'P-1' && evaluation.segments[0].idealCycleMs === 1000, '分段 1 = P-1/1000ms')
  assert(evaluation.segments[1].productRef === 'P-2' && evaluation.segments[1].idealCycleMs === 2000, '分段 2 = P-2/2000ms')
  assert(evaluation.metrics.performance.readiness === 'READY', `多产品分段应可算：${evaluation.metrics.performance.reasonCodes.join(',')}`)
  assertApprox(evaluation.metrics.performance.value, (1000 * 1000 + 500 * 2000) / 3_600_000, 'Performance（分段加权）')
  assert(evaluation.metrics.oee.contextRef === null, '多上下文时 contextRef 必须为 null')

  // 同一条产量事实跨越两个产品上下文 → 不可归段，不得混算
  const spanning = facts.filter((entry) => entry.kind !== 'production.count')
  spanning.push(w4Count('w4-count-span', 1500, W4_T, W4_T + W4_HOUR, 'w4-slot-span'))
  const spanned = w4Evaluate(spanning)
  assert(spanned.metrics.performance.readiness === 'INSUFFICIENT_DATA', '跨上下文事实不得产出 Performance')
  assert(
    spanned.metrics.performance.reasonCodes.includes(OEE_REASON.COUNT_SPANS_MULTIPLE_CONTEXTS),
    `应标记 COUNT_SPANS_MULTIPLE_CONTEXTS：${spanned.metrics.performance.reasonCodes.join(',')}`,
  )
  return '多产品分段加权 0.5556；单事实跨两产品 → 不可归段'
})

await scenario('W4', 'W4-13', '多工单分段：同产品不同工单分段，不混算', () => {
  const facts: BusinessFactEnvelope[] = [
    w4Context('w4-ctx-wo1', 'P-1', 'WO-1', W4_T, W4_T + 1_800_000),
    w4Context('w4-ctx-wo2', 'P-1', 'WO-2', W4_T + 1_800_000, W4_T + W4_HOUR),
    w4Standard('w4-std-1', 'P-1', 1000, W4_T, W4_T + W4_HOUR),
    w4State('w4-state-run', 'RUNNING', W4_T, W4_T + W4_HOUR),
    w4Count('w4-count-wo1', 900, W4_T, W4_T + 1_800_000, 'w4-slot-wo1'),
    w4Count('w4-count-wo2', 300, W4_T + 1_800_000, W4_T + W4_HOUR, 'w4-slot-wo2'),
    w4Quality('w4-q-wo', 1100, 100, 0, 1200, W4_T, W4_T + W4_HOUR),
  ]
  const evaluation = w4Evaluate(facts)
  assert(evaluation.segments.length === 2, `应按工单分 2 段，实际 ${evaluation.segments.length}`)
  assert(evaluation.segments[0].workOrderRef === 'WO-1' && evaluation.segments[1].workOrderRef === 'WO-2', '分段工单')
  assert(evaluation.segments[0].contextFactId !== evaluation.segments[1].contextFactId, '分段应引用不同上下文事实')
  assertApprox(evaluation.metrics.performance.value, (900 + 300) * 1000 / 3_600_000, 'Performance（两工单加权）')
  return '同产品两工单 → 2 段，性能按段加权 0.3333'
})

await scenario('W4', 'W4-14', '标准节拍版本切换：分段使用当期版本，未授权节拍不可用', () => {
  const facts: BusinessFactEnvelope[] = [
    w4Context('w4-ctx-1', 'P-1', 'WO-1', W4_T, W4_T + W4_HOUR),
    w4Standard('w4-std-v1', 'P-1', 1000, W4_T, W4_T + 1_800_000),
    w4Standard('w4-std-v2', 'P-1', 1500, W4_T + 1_800_000, W4_T + W4_HOUR),
    w4State('w4-state-run', 'RUNNING', W4_T, W4_T + W4_HOUR),
    w4Count('w4-count-a', 1000, W4_T, W4_T + 1_800_000, 'w4-slot-a'),
    w4Count('w4-count-b', 1000, W4_T + 1_800_000, W4_T + W4_HOUR, 'w4-slot-b'),
    w4Quality('w4-q-v', 1900, 100, 0, 2000, W4_T, W4_T + W4_HOUR),
  ]
  const evaluation = w4Evaluate(facts)
  assert(evaluation.segments.length === 2, `节拍版本切换应分 2 段，实际 ${evaluation.segments.length}`)
  assert(evaluation.segments[0].idealCycleMs === 1000 && evaluation.segments[1].idealCycleMs === 1500, '分段节拍版本')
  assertApprox(evaluation.metrics.performance.value, (1000 * 1000 + 1000 * 1500) / 3_600_000, 'Performance（版本加权）')

  // 移除批准策略 → 来源声明不授权 → 节拍不可用
  const unauthorized = w4Evaluate(facts, { policies: {} })
  assert(unauthorized.metrics.performance.readiness === 'INSUFFICIENT_DATA', '未授权节拍不得产出 Performance')
  assert(
    unauthorized.metrics.performance.reasonCodes.includes(OEE_REASON.IDEAL_CYCLE_UNAUTHORIZED),
    `应标记 IDEAL_CYCLE_UNAUTHORIZED：${unauthorized.metrics.performance.reasonCodes.join(',')}`,
  )
  return '节拍 v1→v2 分段加权 0.6944；未批准绑定 → 不可用'
})

await scenario('W4', 'W4-15', '部分窗口数据不得冒充完整统计（产量/质量覆盖校验）', () => {
  const partialCount = [
    ...w4Baseline().filter((entry) => entry.kind !== 'production.count' && entry.kind !== 'quality.count'),
    w4Count('w4-count-half', 1000, W4_T, W4_T + 1_800_000),
    w4Quality('w4-q-half', 900, 100, 0, 1000, W4_T, W4_T + 1_800_000),
  ]
  const evaluation = w4Evaluate(partialCount)
  assert(
    evaluation.metrics.performance.reasonCodes.includes(OEE_REASON.PRODUCTION_COVERAGE_INCOMPLETE),
    `产量未覆盖整段应标记 PRODUCTION_COVERAGE_INCOMPLETE：${evaluation.metrics.performance.reasonCodes.join(',')}`,
  )
  assert(evaluation.metrics.performance.readiness === 'INSUFFICIENT_DATA', '部分产量不得产出 Performance')
  assert(
    evaluation.metrics.quality.reasonCodes.includes(OEE_REASON.QUALITY_COVERAGE_INCOMPLETE),
    `质量未覆盖整段应标记 QUALITY_COVERAGE_INCOMPLETE：${evaluation.metrics.quality.reasonCodes.join(',')}`,
  )
  assert(evaluation.metrics.quality.readiness === 'INSUFFICIENT_DATA', '部分质量不得产出 Quality')
  assert(evaluation.metrics.quality.reasonCodes.includes(OEE_REASON.PARTIAL_WINDOW_DATA), '应标记 PARTIAL_WINDOW_DATA')
  return '半窗产量/质量 → A 保持不变，P/Q 不可用（局部不得代表整段）'
})

await scenario('W4', 'W4-16', '历史修订后确定性重算（产量 v1→v2 只计有效版本）', () => {
  const baseline = w4Baseline()
  const revised = baseline.map((entry) =>
    entry.factId === 'w4-count-1'
      ? w4Count('w4-count-1', 2700, W4_T, W4_T + W4_HOUR, 'w4-slot-1')
      : entry,
  )
  const v2 = w4Count('w4-count-2', 2400, W4_T, W4_T + W4_HOUR, 'w4-slot-1', {
    revision: 2,
    replacesFactId: 'w4-count-1',
    idempotencyKey: 'w4-count-1-key#r2',
  })
  const before = w4Evaluate(revised)
  const after = w4Evaluate([...revised, v2])
  assertApprox(before.metrics.performance.value, 2_700_000 / 3_000_000, '修订前 Performance')
  assertApprox(after.metrics.performance.value, 2_400_000 / 3_000_000, '修订后 Performance（只计 v2）')
  assert(after.metrics.performance.inputDigest !== before.metrics.performance.inputDigest, '输入集合变化必须改变摘要')
  assert(after.metrics.performance.resultDigest !== before.metrics.performance.resultDigest, '结果变化必须改变结果摘要')
  assert(
    after.snapshot.excludedFacts.some((entry) => entry.factId === 'w4-count-1' && /取代/.test(entry.reason)),
    'v1 应作为被取代事实进入 excluded',
  )
  // 重复评价同一集合 → 完全一致（可复算）
  const again = w4Evaluate([...revised, v2].reverse())
  assert(again.snapshotDigest === after.snapshotDigest, '同一事实集合（顺序不同）快照摘要必须一致')
  assert(again.metrics.oee.resultDigest === after.metrics.oee.resultDigest, '同一事实集合 OEE 结果摘要必须一致')
  return 'v1→v2 后 Performance 0.9→0.8，摘要随输入变化且重算一致'
})

await scenario('W4', 'W4-17', '相同事实集合顺序无关（摘要与结果稳定）', () => {
  const facts = w4Baseline()
  const forward = w4Evaluate(facts)
  const reversed = w4Evaluate([...facts].reverse())
  const rotated = w4Evaluate([...facts.slice(3), ...facts.slice(0, 3)])
  for (const key of ['availability', 'performance', 'quality', 'oee'] as const) {
    assert(forward.metrics[key].inputDigest === reversed.metrics[key].inputDigest, `${key} 输入摘要应顺序无关`)
    assert(forward.metrics[key].resultDigest === reversed.metrics[key].resultDigest, `${key} 结果摘要应顺序无关`)
    assert(forward.metrics[key].inputDigest === rotated.metrics[key].inputDigest, `${key} 轮转顺序输入摘要应一致`)
    assert(forward.metrics[key].value === rotated.metrics[key].value, `${key} 数值应一致`)
  }
  assert(forward.snapshotDigest === reversed.snapshotDigest && forward.snapshotDigest === rotated.snapshotDigest, '快照摘要应顺序无关')
  return '正序/逆序/轮转 → 四个指标摘要与快照摘要完全一致'
})

await scenario('W4', 'W4-18', '输入事实变化 / 指标口径变化 → 摘要相应变化', () => {
  const base = w4Evaluate(w4Baseline())
  const changed = w4Evaluate(
    w4Baseline().map((entry) =>
      entry.factId === 'w4-count-1' ? w4Count('w4-count-1', 2701, W4_T, W4_T + W4_HOUR) : entry,
    ),
  )
  assert(changed.metrics.performance.inputDigest !== base.metrics.performance.inputDigest, '产量变化必须改变 Performance 输入摘要')
  assert(changed.metrics.performance.resultDigest !== base.metrics.performance.resultDigest, '产量变化必须改变结果摘要')
  assert(changed.metrics.availability.inputDigest === base.metrics.availability.inputDigest, '产量不在 Availability 输入集合内，摘要不得变化')
  assert(changed.snapshotDigest !== base.snapshotDigest, '快照摘要应随采纳事实变化')

  const v2Formula = { ...OEE_FORMULA, definitionVersion: 'oee-formula@2' }
  const redefined = w4Evaluate(w4Baseline(), { formula: v2Formula })
  assert(redefined.metrics.oee.definitionVersion === 'oee-formula@2', '口径版本应随公式定义改变')
  assert(redefined.metrics.oee.inputDigest !== base.metrics.oee.inputDigest, '口径变化必须改变输入摘要')
  assert(redefined.metrics.oee.resultDigest !== base.metrics.oee.resultDigest, '口径变化必须改变结果摘要')
  assert(redefined.snapshotDigest !== base.snapshotDigest, '快照应记录口径版本')
  return '事实变化只影响相关指标；口径版本变化 → 输入/结果/快照摘要全变'
})

await scenario('W4', 'W4-19', '输入摘要对应实际采纳事实集合（DRAFT 不入摘要）', () => {
  const draft = w4Count('w4-count-draft', 999, W4_T, W4_T + W4_HOUR, 'w4-slot-1', {
    status: 'DRAFT',
    confirmedBy: null,
    confirmedAt: null,
  })
  const evaluation = w4Evaluate([...w4Baseline(), draft])
  const adoptedIds = evaluation.snapshot.adoptedFacts.map((entry) => entry.factId)
  assert(!adoptedIds.includes('w4-count-draft'), 'DRAFT 事实不得进入采纳集合')
  assert(
    evaluation.snapshot.excludedFacts.some((entry) => entry.factId === 'w4-count-draft' && /DRAFT/.test(entry.reason)),
    'DRAFT 事实必须进入 excluded 并说明原因',
  )
  assertApprox(evaluation.metrics.performance.value, 0.9, 'DRAFT 不得影响 Performance')

  const factsById = new Map([...w4Baseline(), draft].map((entry) => [`${entry.factId}#${entry.revision}`, entry]))
  const recompute = (metricKey: 'availability' | 'performance' | 'quality') => {
    const adopted = evaluation.snapshot.adoptedFacts
      .filter((entry) => entry.usedBy.includes(metricKey))
      .map((entry) => ({ fact: factsById.get(`${entry.factId}#${entry.revision}`) as BusinessFactEnvelope, contentDigest: entry.contentDigest }))
    return metricInputSetDigest(
      {
        metricKey,
        definitionVersion: OEE_FORMULA.definitionVersion,
        equipmentId: 'eq-1',
        window: W4_WINDOW,
        contextRef: evaluation.metrics[metricKey].contextRef,
        facts: adopted,
      },
      digestProvider,
    )
  }
  // F02：`inputFactsDigest` 是 W1 事实分量；`inputDigest` 还须绑定计算依据版本
  assert(recompute('availability') === evaluation.metrics.availability.inputFactsDigest, 'Availability 事实分量必须能由采纳快照复算')
  assert(recompute('performance') === evaluation.metrics.performance.inputFactsDigest, 'Performance 事实分量必须能由采纳快照复算')
  assert(recompute('quality') === evaluation.metrics.quality.inputFactsDigest, 'Quality 事实分量必须能由采纳快照复算')
  for (const key of ['availability', 'performance', 'quality'] as const) {
    const metric = evaluation.metrics[key]
    const identityDigest = metricInputIdentityDigest(
      {
        identityVersion: METRIC_IDENTITY_VERSION,
        metricKey: key,
        definitionVersion: metric.definitionVersion,
        equipmentId: 'eq-1',
        window: W4_WINDOW,
        contextRef: metric.contextRef,
        statisticalBasis: evaluation.snapshot.statisticalBasis,
        factsDigest: metric.inputFactsDigest,
        dependencies: metric.dependencies,
      },
      digestProvider,
    )
    assert(identityDigest === metric.inputDigest, `${key} 有效输入身份必须能由事实分量 + 计算依据独立复算`)
    assert(metric.inputDigest !== metric.inputFactsDigest, `${key} 输入身份不得等于事实分量（必须绑定计算依据）`)
  }
  return 'excluded 记录 DRAFT；事实分量与有效输入身份均可由快照独立复算一致'
})

await scenario('W4', 'W4-20', 'ESTIMATED：必须显式已批准策略，且不假定缺口正常运行', () => {
  // 已验证 3000s（RUNNING 2400s + STOPPED 600s），后续 600s 无状态事实
  const facts = [
    w4Context('w4-ctx-1', 'P-1', 'WO-1', W4_T, W4_T + W4_HOUR),
    w4Standard('w4-std-1', 'P-1', 1000, W4_T, W4_T + W4_HOUR),
    w4State('w4-state-run', 'RUNNING', W4_T, W4_T + 2_400_000),
    w4State('w4-state-stop', 'STOPPED', W4_T + 2_400_000, W4_T + 3_000_000),
    w4Count('w4-count-1', 2700, W4_T, W4_T + W4_HOUR),
    w4Quality('w4-q-1', 2600, 100, 0, 2700, W4_T, W4_T + W4_HOUR),
  ]
  const policy = (overrides: Partial<OeeEstimationPolicy> = {}): OeeEstimationPolicy => ({
    policyId: 'w4-estimation',
    version: 'v1',
    status: 'APPROVED',
    approvedBy: 'plant-owner',
    approvedAt: W4_T,
    method: 'VERIFIED_RATIO_PRORATE',
    maxUnverifiedRatio: 0.25,
    ...overrides,
  })

  const noPolicy = w4Evaluate(facts)
  assert(noPolicy.metrics.availability.readiness === 'INSUFFICIENT_DATA', '无策略不得自动估算')
  assert(
    noPolicy.metrics.availability.reasonCodes.includes(OEE_REASON.ESTIMATION_POLICY_MISSING_OR_UNAPPROVED),
    '应标记 ESTIMATION_POLICY_MISSING_OR_UNAPPROVED',
  )
  const draftPolicy = w4Evaluate(facts, { estimationPolicy: policy({ status: 'DRAFT', approvedBy: null, approvedAt: null }) })
  assert(draftPolicy.metrics.availability.readiness === 'INSUFFICIENT_DATA', 'DRAFT 策略不得用于估算')
  const tooStrict = w4Evaluate(facts, { estimationPolicy: policy({ maxUnverifiedRatio: 0.1 }) })
  assert(tooStrict.metrics.availability.readiness === 'INSUFFICIENT_DATA', '超上限不得估算')
  assert(tooStrict.metrics.availability.reasonCodes.includes(OEE_REASON.ESTIMATION_RATIO_EXCEEDED), '应标记 ESTIMATION_RATIO_EXCEEDED')

  const estimated = w4Evaluate(facts, { estimationPolicy: policy() })
  const availability = estimated.metrics.availability
  assert(availability.readiness === 'ESTIMATED', `应 ESTIMATED，实际 ${availability.readiness}`)
  assert(availability.reasonCodes.includes(OEE_REASON.RUN_TIME_ESTIMATED), '应标记 RUN_TIME_ESTIMATED')
  assert(availability.measures.estimated === true, 'measures 必须标记估算')
  assertApprox(availability.measures.uncertainty, 600_000 / 3_600_000, '不确定度=不可验证占比')
  assertApprox(availability.measures.runTimeMs, (2_400_000 * 3_600_000) / 3_000_000, '等比放大后的 Run Time')
  assertApprox(availability.value, 0.8, 'Availability（估算）')
  assert(estimated.metrics.performance.readiness === 'ESTIMATED', 'Performance 也应 ESTIMATED')
  assert(estimated.metrics.quality.readiness === 'READY', 'Quality 不因 Run Time 估算降级')
  assert(estimated.metrics.oee.readiness === 'ESTIMATED', 'OEE 应 ESTIMATED')
  assert(estimated.snapshot.estimationPolicyRef?.policyId === 'w4-estimation', '快照应记录估算策略版本')
  return '无/DRAFT/超上限 → INSUFFICIENT；批准后 A/P/OEE=ESTIMATED（不确定度 1/6）'
})

await scenario('W4', 'W4-21', 'OEE 组合规则：任一因子不可用不得生成正式数值', () => {
  const ready = w4Evaluate(w4Baseline())
  assert(ready.metrics.oee.readiness === 'READY' && ready.metrics.oee.value !== null, '全因子可用 → OEE READY')

  const missingQuality = w4Evaluate(w4Baseline().filter((entry) => entry.kind !== 'quality.count'))
  assert(missingQuality.metrics.oee.readiness === 'INSUFFICIENT_DATA', '因子缺数据 → OEE INSUFFICIENT_DATA')
  assert(missingQuality.metrics.oee.value === null, '因子缺数据 → OEE value 必须 null')
  assert(missingQuality.metrics.oee.reasonCodes.includes(OEE_REASON.OEE_FACTOR_UNAVAILABLE), '应说明因子不可用')

  const zeroDenominator = w4Evaluate(w4Baseline(), {
    occurrences: [w4Occurrence()],
  })
  assert(zeroDenominator.metrics.oee.readiness === 'READY', '对照：正常分母应 READY')

  const invalidQuality = w4Evaluate(
    w4Baseline().map((entry) =>
      entry.kind === 'quality.count' ? w4Quality('w4-q-1', 2800, 0, 0, 2700, W4_T, W4_T + W4_HOUR) : entry,
    ),
  )
  assert(invalidQuality.metrics.quality.readiness === 'INVALID', '良品>总量应 INVALID')
  assert(invalidQuality.metrics.quality.reasonCodes.includes(OEE_REASON.QUALITY_ABOVE_TOTAL), '应标记 QUALITY_ABOVE_TOTAL')
  assert(invalidQuality.metrics.oee.readiness === 'INVALID' && invalidQuality.metrics.oee.value === null, '有 INVALID 因子 → OEE INVALID')
  return 'READY / INSUFFICIENT_DATA / INVALID 三种组合均按因子聚合，value 随之为 null'
})

await scenario('W4', 'W4-22', '越界不 clamp：Performance>1 与 OEE>1 只标记不修正', () => {
  const facts: BusinessFactEnvelope[] = [
    w4Context('w4-ctx-1', 'P-1', 'WO-1', W4_T, W4_T + W4_HOUR),
    w4Standard('w4-std-1', 'P-1', 1000, W4_T, W4_T + W4_HOUR),
    w4State('w4-state-run', 'RUNNING', W4_T, W4_T + W4_HOUR),
    w4Count('w4-count-1', 4320, W4_T, W4_T + W4_HOUR),
    w4Quality('w4-q-1', 2700, 300, 0, 3000, W4_T, W4_T + W4_HOUR),
  ]
  const evaluation = w4Evaluate(facts)
  assertApprox(evaluation.metrics.availability.value, 1, 'Availability')
  assertApprox(evaluation.metrics.performance.value, 1.2, 'Performance 不得被 clamp 到 1')
  assert(evaluation.metrics.performance.readiness === 'READY', 'Performance 超出标准仍为 READY（显式标记）')
  assert(
    evaluation.metrics.performance.reasonCodes.includes(OEE_REASON.PERFORMANCE_ABOVE_STANDARD),
    `应标记 PERFORMANCE_ABOVE_STANDARD：${evaluation.metrics.performance.reasonCodes.join(',')}`,
  )
  assertApprox(evaluation.metrics.oee.value, 1.2 * 0.9, 'OEE 不得被 clamp 到 1')
  assert(evaluation.metrics.oee.reasonCodes.includes(OEE_REASON.OEE_ABOVE_ONE), '应标记 OEE_ABOVE_ONE')

  const zeroQuality = w4Evaluate(
    facts.map((entry) => (entry.kind === 'quality.count' ? w4Quality('w4-q-1', 0, 0, 0, 0, W4_T, W4_T + W4_HOUR) : entry)),
  )
  assert(zeroQuality.metrics.quality.readiness === 'INVALID', '总产量为 0 → INVALID')
  assert(zeroQuality.metrics.quality.reasonCodes.includes(OEE_REASON.ZERO_DENOMINATOR), '应标记 ZERO_DENOMINATOR')
  assert(zeroQuality.metrics.quality.value === null, 'INVALID 必须 value=null（不得 NaN/Infinity）')
  return 'Performance=1.2 / OEE=1.08 原样输出并标记；零质量分母 → INVALID(null)'
})

await scenario('W4', 'W4-23', '周期候选与正式产量分离 + 确认契约冻结', () => {
  const candidates: CycleCandidate[] = [
    { instanceId: 'w4-cyc-1', equipmentId: 'eq-1', startAt: W4_T, countCandidate: 1 },
    { instanceId: 'w4-cyc-2', equipmentId: 'eq-1', startAt: W4_T + 1000, countCandidate: 1 },
    { instanceId: 'w4-cyc-3', equipmentId: 'eq-1', startAt: W4_T + 2000, countCandidate: null },
  ]
  const mapping: CycleConfirmationMapping = {
    mappingId: 'w4-cycle-map',
    version: 'v1',
    quantityPerCandidate: 2,
    unit: 'pcs',
    countSlotId: 'w4-confirmed-slot',
    approvedBy: 'plant-owner',
    approvedAt: W4_T,
  }
  const confirmation = { subject: 'test:planner', confirmedBy: 'test:supervisor', confirmedAt: W4_T + W4_HOUR, reason: '班末确认候选产量' }

  // 候选本身永不成为正式产量：没有 production.count 事实施时 Performance 不可确定
  const candidatesOnly = w4Evaluate(w4Baseline().filter((entry) => entry.kind !== 'production.count'))
  assert(candidatesOnly.metrics.performance.readiness === 'INSUFFICIENT_DATA', '候选不得顶替正式产量')
  assert(candidatesToProduction({ candidates }).officialProduction === null, 'officialProduction 恒为 null')

  const noMapping = buildProductionCountConfirmation({ candidates, countWindow: W4_WINDOW, mapping: null, confirmation, digest: digestProvider })
  assert(!noMapping.ok && noMapping.issues.some((issue) => issue.code === 'MAPPING_NOT_APPROVED'), '无批准映射应拒绝')
  const unapproved = buildProductionCountConfirmation({
    candidates,
    countWindow: W4_WINDOW,
    mapping: { ...mapping, approvedBy: null, approvedAt: null },
    confirmation,
    digest: digestProvider,
  })
  assert(!unapproved.ok && unapproved.issues.some((issue) => issue.code === 'MAPPING_NOT_APPROVED'), '未批准映射应拒绝')
  const selfApprove = buildProductionCountConfirmation({
    candidates,
    countWindow: W4_WINDOW,
    mapping,
    confirmation: { ...confirmation, confirmedBy: 'plant-owner' },
    digest: digestProvider,
  })
  assert(
    !selfApprove.ok && selfApprove.issues.some((issue) => issue.code === 'DUTY_SEPARATION_VIOLATION'),
    '确认人=映射批准人应拒绝',
  )
  const systemConfirm = buildProductionCountConfirmation({
    candidates,
    countWindow: W4_WINDOW,
    mapping,
    confirmation: { ...confirmation, confirmedBy: 'system' },
    digest: digestProvider,
  })
  assert(systemConfirm.issues.some((issue) => issue.code === 'DUTY_SEPARATION_VIOLATION'), 'system 不得冒充确认人')

  const built = buildProductionCountConfirmation({ candidates, countWindow: W4_WINDOW, mapping, confirmation, digest: digestProvider })
  assert(built.ok && built.fact !== null, `确认应成功：${built.issues.map((issue) => issue.code).join(',')}`)
  const confirmedFact = built.fact as BusinessFactEnvelope
  assert(confirmedFact.kind === 'production.count', '确认产物必须是 production.count 事实')
  assert(confirmedFact.revision === 1 && confirmedFact.replacesFactId === null, '确认产物为 r1 且不取代既有事实')
  assert(confirmedFact.status === 'CONFIRMED' && confirmedFact.confirmedBy === 'test:supervisor', '确认产物必须为已确认事实')
  assert(confirmedFact.payload.quantity === 4 && confirmedFact.payload.unit === 'pcs', `数量应为 4 件（2 个有计数候选 × 2），实际 ${String(confirmedFact.payload.quantity)}`)
  assert(confirmedFact.evidenceRefs.includes('w4-cyc-1') && confirmedFact.evidenceRefs.includes('w4-cyc-2'), '证据应包含候选 instanceId')
  assert(!confirmedFact.evidenceRefs.includes('w4-cyc-3'), '无计数候选不得计入证据/数量')
  assert(confirmedFact.payload.fromCycleCandidate === true, '必须标注来自周期候选（W1 payload 契约字段）')
  assert(validateFactEnvelope(confirmedFact).ok, '确认产物必须通过 W1 契约校验')
  assert(built.persistence.owner === 'W5' && built.persistence.applied === false, 'W4 只产契约，不持久化')

  const rebuilt = buildProductionCountConfirmation({ candidates, countWindow: W4_WINDOW, mapping, confirmation, digest: digestProvider })
  assert(rebuilt.idempotencyKey === built.idempotencyKey && rebuilt.fact?.factId === confirmedFact.factId, '同输入重放必须幂等（同键同 factId）')
  const mutated = buildProductionCountConfirmation({
    candidates: candidates.map((candidate) => (candidate.instanceId === 'w4-cyc-1' ? { ...candidate, countCandidate: 2 } : candidate)),
    countWindow: W4_WINDOW,
    mapping,
    confirmation,
    digest: digestProvider,
  })
  assert(mutated.idempotencyKey !== built.idempotencyKey, '候选产量变化必须改变幂等键')
  assert(mutated.fact?.payload.quantity === 6, `变化后数量应为 6，实际 ${String(mutated.fact?.payload.quantity)}`)

  // 确认后的事实进入正式产量汇总（W5 持久化后的读路径）
  const total = aggregateProduction({ equipmentId: 'eq-1', window: W4_WINDOW, facts: [confirmedFact] })
  assert(total.total === 4 && total.unit === 'pcs', `确认产量应可汇总为 4，实际 ${String(total.total)}`)
  return '候选恒不转产量；确认需已批准映射 + 非批准人确认；产物 4 件 r1 CONFIRMED，幂等键稳定'
})

/* ================================================================== */
/* W4 复审定点整改：F01 上下文裁决 / F02 输入身份 / F03 确认幂等       */
/* ================================================================== */

await scenario('W4', 'W4-24', 'F01 同产品同工单不同内容的上下文：不得按 factId 择一', () => {
  const ctxA = w4Context('w4-ctx-a', 'P-1', 'WO-1', W4_T, W4_T + W4_HOUR)
  const ctxB = fact({
    ...w4Context('w4-ctx-b', 'P-1', 'WO-1', W4_T, W4_T + W4_HOUR),
    source: 'MES',
    sourceRef: 'mes-wo-1',
    payload: { productRef: 'P-1', workOrderRef: 'WO-1', targetQuantity: 200 },
  })
  const facts: BusinessFactEnvelope[] = [
    fact({ ...ctxA, payload: { productRef: 'P-1', workOrderRef: 'WO-1', targetQuantity: 100 } }),
    ctxB,
    w4Standard('w4-std-1', 'P-1', 1000, W4_T, W4_T + W4_HOUR),
    w4State('w4-state-run', 'RUNNING', W4_T, W4_T + W4_HOUR),
    w4Count('w4-count-1', 2700, W4_T, W4_T + W4_HOUR),
    w4Quality('w4-q-1', 2600, 100, 0, 2700, W4_T, W4_T + W4_HOUR),
  ]

  // 无批准上下文策略 → 无法唯一裁决（不得择一）
  const unresolved = w4Evaluate(facts)
  assert(unresolved.metrics.performance.readiness === 'INSUFFICIENT_DATA', `未裁决不得产出 Performance：${unresolved.metrics.performance.readiness}`)
  assert(
    unresolved.metrics.performance.reasonCodes.includes(OEE_REASON.CONTEXT_CONFLICT),
    `应标记 CONTEXT_CONFLICT：${unresolved.metrics.performance.reasonCodes.join(',')}`,
  )
  assert(unresolved.metrics.performance.evidenceRefs.includes('w4-ctx-a'), '证据必须包含 ctx-a')
  assert(unresolved.metrics.performance.evidenceRefs.includes('w4-ctx-b'), '证据必须包含 ctx-b')
  assert(unresolved.segments.length === 0, '未裁决时不得产出分段')

  // 经批准上下文策略（MES 优先）→ 唯一裁决，且记录策略版本
  const contextPolicy = precedencePolicy(['production.context'], [{ source: 'MES', rank: 10 }, { source: 'MANUAL', rank: 1 }])
  const resolved = w4Evaluate(facts, { policies: { approval: w4ApprovalPolicy(), context: contextPolicy } })
  assert(resolved.metrics.performance.readiness === 'READY', `策略裁决后应 READY：${resolved.metrics.performance.reasonCodes.join(',')}`)
  assert(resolved.segments.length === 1 && resolved.segments[0].contextFactId === 'w4-ctx-b', `应采纳 MES 上下文，实际 ${JSON.stringify(resolved.segments.map((segment) => segment.contextFactId))}`)
  assert(resolved.snapshot.policyRefs.context?.policyId === 'policy-w3', '快照必须记录上下文策略')

  // 正例：同内容重复记录（不同 factId）不构成冲突，可唯一解析
  const duplicate = fact({ ...ctxA, factId: 'w4-ctx-a-dup', idempotencyKey: 'w4-ctx-a-dup-key', payload: { productRef: 'P-1', workOrderRef: 'WO-1', targetQuantity: 100 } })
  const sameContent = w4Evaluate([
    fact({ ...ctxA, payload: { productRef: 'P-1', workOrderRef: 'WO-1', targetQuantity: 100 } }),
    duplicate,
    w4Standard('w4-std-1', 'P-1', 1000, W4_T, W4_T + W4_HOUR),
    w4State('w4-state-run', 'RUNNING', W4_T, W4_T + W4_HOUR),
    w4Count('w4-count-1', 2700, W4_T, W4_T + W4_HOUR),
    w4Quality('w4-q-1', 2600, 100, 0, 2700, W4_T, W4_T + W4_HOUR),
  ])
  assert(sameContent.metrics.performance.readiness === 'READY', `同内容重复应可解析：${sameContent.metrics.performance.reasonCodes.join(',')}`)
  assert(sameContent.segments[0].contextFactId === 'w4-ctx-a', '同内容重复应确定性取同一上下文')
  return '同身份异内容 → CONTEXT_CONFLICT + 双方证据；批准策略后 MES 生效；同内容重复不误报'
})

await scenario('W4', 'W4-25', 'F02 仅更换状态/批准策略版本 → 对应指标输入身份变化', () => {
  const base = w4Evaluate(w4Baseline())
  const statePolicy = (version: string): PolicyType => ({ ...precedencePolicy(['operating.state'], [{ source: 'PLC', rank: 10 }]), version })
  const withStateV1 = w4Evaluate(w4Baseline(), { policies: { approval: w4ApprovalPolicy(), state: statePolicy('v1') } })
  const withStateV2 = w4Evaluate(w4Baseline(), { policies: { approval: w4ApprovalPolicy(), state: statePolicy('v2') } })

  assert(withStateV1.metrics.availability.inputDigest !== withStateV2.metrics.availability.inputDigest, '仅改状态策略版本也必须改变 Availability 输入身份')
  assert(withStateV1.metrics.performance.inputDigest !== withStateV2.metrics.performance.inputDigest, 'Performance 也依赖状态策略版本')
  assert(withStateV1.metrics.quality.inputDigest === withStateV2.metrics.quality.inputDigest, 'Quality 不使用状态策略，输入身份不得变化')
  assert(withStateV1.metrics.availability.value === withStateV2.metrics.availability.value, '策略内容相同 → 数值不变（只有身份变）')
  assert(withStateV1.snapshot.policyRefs.state?.version === 'v1' && withStateV2.snapshot.policyRefs.state?.version === 'v2', '快照必须记录策略版本')

  const approvalV1 = w4ApprovalPolicy()
  const approvalV2: IdealCycleApprovalPolicy = { ...approvalV1, version: 'v2' }
  const withApprovalV2 = w4Evaluate(w4Baseline(), { policies: { approval: approvalV2 } })
  assert(withApprovalV2.metrics.performance.inputDigest !== base.metrics.performance.inputDigest, '仅改标准节拍批准策略版本也必须改变 Performance 输入身份')
  assert(withApprovalV2.metrics.availability.inputDigest === base.metrics.availability.inputDigest, 'Availability 不依赖批准策略，身份不得变化')
  assert(withApprovalV2.metrics.quality.inputDigest === base.metrics.quality.inputDigest, 'Quality 不依赖批准策略，身份不得变化')
  assert(withApprovalV2.snapshot.approvalPolicyRef?.version === 'v2', '快照必须记录批准策略版本')
  return '状态策略 v1→v2 只改 A/P 身份；批准策略 v1→v2 只改 P 身份；数值与事实分量不变'
})

await scenario('W4', 'W4-26', 'F02 仅修改班次依据 → 输入身份变化（事实不变）', () => {
  const base = w4Evaluate(w4Baseline())
  const shorter = w4Evaluate(w4Baseline(), { occurrences: [w4Occurrence(W4_T, W4_T + W4_HOUR - 60_000)] })
  assert(shorter.metrics.availability.inputDigest !== base.metrics.availability.inputDigest, '班次依据变化必须改变 Availability 输入身份')
  assert(shorter.metrics.performance.inputDigest !== base.metrics.performance.inputDigest, '班次依据变化必须改变 Performance 输入身份')
  assert(shorter.metrics.quality.inputDigest !== base.metrics.quality.inputDigest, '班次依据决定统计基，Quality 输入身份也必须变化')
  assert(shorter.metrics.availability.inputFactsDigest === base.metrics.availability.inputFactsDigest, '事实分量不应因班次变化而变')
  assert(shorter.snapshot.basisDigest !== base.snapshot.basisDigest, '快照必须记录班次依据摘要')
  assertApprox(shorter.metrics.availability.value, 3_000_000 / 3_540_000, 'Availability 随计划时间变化')
  return '班次 3600s→3540s：A/P/Q 输入身份与快照依据均变化，事实分量不变'
})

await scenario('W4', 'W4-27', 'F02 相同输入重算一致；未采纳事实不影响指标输入身份', () => {
  const facts = w4Baseline()
  const first = w4Evaluate(facts)
  const second = w4Evaluate([...facts])
  for (const key of ['availability', 'performance', 'quality', 'oee'] as const) {
    assert(first.metrics[key].inputFactsDigest === second.metrics[key].inputFactsDigest, `${key} 事实分量重算必须一致`)
    assert(first.metrics[key].inputDigest === second.metrics[key].inputDigest, `${key} 有效输入身份重算必须一致`)
    assert(first.metrics[key].resultDigest === second.metrics[key].resultDigest, `${key} 结果身份重算必须一致`)
  }
  assert(first.snapshotDigest === second.snapshotDigest, '相同输入快照摘要必须一致')

  // 追加一条被排除的事实（DRAFT，内容不同）：不得影响任何指标有效输入身份
  const draft = w4Count('w4-count-draft-2', 123, W4_T, W4_T + W4_HOUR, 'w4-slot-9', {
    status: 'DRAFT',
    confirmedBy: null,
    confirmedAt: null,
  })
  const withDraft = w4Evaluate([...facts, draft])
  for (const key of ['availability', 'performance', 'quality', 'oee'] as const) {
    assert(withDraft.metrics[key].inputFactsDigest === first.metrics[key].inputFactsDigest, `${key} 未采纳事实不得改变事实分量`)
    assert(withDraft.metrics[key].inputDigest === first.metrics[key].inputDigest, `${key} 未采纳事实不得改变有效输入身份`)
    assert(withDraft.metrics[key].resultDigest === first.metrics[key].resultDigest, `${key} 未采纳事实不得改变结果身份`)
  }
  assert(withDraft.snapshotDigest !== first.snapshotDigest, '审计快照摘要应反映 excluded 事实（职责不同）')
  return '重算全一致；DRAFT 只进审计快照，不影响任何指标输入/结果身份'
})

await scenario('W4', 'W4-28', 'F03 确认幂等：候选集合 + 映射内容 + 确认窗口', () => {
  const candidates: CycleCandidate[] = [
    { instanceId: 'w4-cyc-1', equipmentId: 'eq-1', startAt: W4_T, countCandidate: 1 },
    { instanceId: 'w4-cyc-2', equipmentId: 'eq-1', startAt: W4_T + 1000, countCandidate: 1 },
  ]
  const mapping: CycleConfirmationMapping = {
    mappingId: 'w4-cycle-map',
    version: 'v1',
    quantityPerCandidate: 2,
    unit: 'pcs',
    countSlotId: 'w4-confirmed-slot',
    approvedBy: 'plant-owner',
    approvedAt: W4_T,
  }
  const confirmation = { subject: 'test:planner', confirmedBy: 'test:supervisor', confirmedAt: W4_T + W4_HOUR, reason: '班末确认' }
  const build = (overrides: { candidates?: CycleCandidate[]; mapping?: CycleConfirmationMapping; window?: { from: number; to: number } } = {}) =>
    buildProductionCountConfirmation({
      candidates: overrides.candidates ?? candidates,
      countWindow: overrides.window ?? W4_WINDOW,
      mapping: overrides.mapping ?? mapping,
      confirmation,
      digest: digestProvider,
    })

  const first = build()
  const replay = build()
  assert(first.ok && replay.ok, '基础确认应成功')
  assert(first.idempotencyKey === replay.idempotencyKey, '同候选/同映射/同窗口重放必须同键')
  assert(first.fact?.factId === replay.fact?.factId, '同键必须同 factId')
  assert(first.identity !== null && first.identity.digest.length === 64, '必须暴露身份组成摘要')

  // 映射内容变化（同 mappingId@version）→ 不得复用原键
  const changedMapping = build({ mapping: { ...mapping, quantityPerCandidate: 3 } })
  assert(changedMapping.ok, '映射内容变化仍应可确认')
  assert(changedMapping.idempotencyKey !== first.idempotencyKey, '映射内容变化不得静默复用原键')
  assert(changedMapping.fact?.factId !== first.fact?.factId, '映射内容变化必须产生新 factId')
  assert(changedMapping.fact?.payload.quantity === 6, `数量应为 6，实际 ${String(changedMapping.fact?.payload.quantity)}`)
  assert(changedMapping.identity?.mappingDigest !== first.identity?.mappingDigest, '映射内容摘要必须变化')

  // 确认窗口变化 → 不得复用原键（且生效区间随之变化）
  const shiftedWindow = build({ window: { from: W4_T + 1, to: W4_T + W4_HOUR } })
  assert(shiftedWindow.idempotencyKey !== first.idempotencyKey, '确认窗口变化不得静默复用原键')
  assert(shiftedWindow.fact?.effectiveFrom === W4_T + 1, '窗口变化必须体现在事故事实区间')
  assert(shiftedWindow.identity?.windowDigest !== first.identity?.windowDigest, '窗口摘要必须变化')

  // 重复 instanceId 同内容 → 只计一次
  const duplicated = build({
    candidates: [candidates[0], candidates[0], candidates[1]],
  })
  assert(duplicated.ok, '重复 instanceId 同内容应可确认')
  assert(duplicated.fact?.payload.quantity === 4, `重复 instanceId 不得重复累计（应 4），实际 ${String(duplicated.fact?.payload.quantity)}`)
  assert(duplicated.candidateIds.length === 2, `候选身份必须去重，实际 ${duplicated.candidateIds.join('/')}`)
  assert(duplicated.idempotencyKey === first.idempotencyKey, '重复投递不得改变幂等身份')

  // 重复 instanceId 异内容 → 冲突，不静默择一
  const conflicting = build({
    candidates: [candidates[0], { ...candidates[0], countCandidate: 5 }, candidates[1]],
  })
  assert(!conflicting.ok, '重复 instanceId 异内容必须拒绝')
  assert(
    conflicting.issues.some((issue) => issue.code === 'CANDIDATE_DUPLICATE_CONFLICT'),
    `应标记 CANDIDATE_DUPLICATE_CONFLICT：${conflicting.issues.map((issue) => issue.code).join(',')}`,
  )
  assert(conflicting.fact === null && conflicting.idempotencyKey === null, '冲突时不得产生事实/幂等键')
  return '同输入同键同 factId；映射内容或窗口变化即换键；重复 instanceId 去重/异内容拒绝'
})

/* ------------------------------------------------------------------ */
/* 报告                                                              */

/* ------------------------------------------------------------------ */

const failed = results.filter((r) => !r.ok)
const passed = results.length - failed.length
writeFileSync(
  REPORT,
  `# P010 验证记录（W1–W4，进行中）

- 执行时间：${new Date().toISOString()}
- 命令：\`npm run verify:p010\`
- 结果：**${passed}/${results.length} 通过，${failed.length} 失败**
- 范围：W1 契约 + W2 状态/停机/班次 + W3 上下文/计数/修订链 + W4 OEE readiness/指标计算/输入快照/周期候选确认契约（纯 TS 负例）；W5–W6 尚未实施

| 分组 | 编号 | 内容 | 结果 | 说明 |
| --- | --- | --- | --- | --- |
${results.map((r) => `| ${r.group} | ${r.id} | ${r.name} | ${r.ok ? 'PASS' : 'FAIL'} | ${r.detail.replace(/\|/g, '\\|')} |`).join('\n')}
`,
  'utf8',
)

console.log(`===== P010 验证 ${passed}/${results.length} 通过，${failed.length} 失败（W1–W4，进行中） =====`)
if (failed.length > 0) process.exitCode = 1
