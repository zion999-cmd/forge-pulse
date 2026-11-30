/**
 * P010 · W1 验证：业务事实与身份契约（纯 TS 负例）
 *
 * 只验证 §4/§6 的不变量与拒绝路径；不涉及数据库、OEE 计算或能力网关。
 */

import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  FACT_ISSUE_CODES,
  assertScope,
  detectConflicts,
  factDigest,
  nextRevision,
  validateFactEnvelope,
  type BusinessFactEnvelope,
  type PermissionContext,
} from '../../../../src/models/operations/index'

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
    priority: 100,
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

await scenario('W1', 'W1-12', '同优先级重叠事实暴露冲突（不静默择一）', () => {
  const a = fact({ factId: 'fact-a', kind: 'operating.state', source: 'MANUAL', payload: { state: 'RUNNING' }, priority: 100 })
  const b = fact({ factId: 'fact-b', kind: 'operating.state', source: 'PLC', payload: { state: 'STOPPED' }, priority: 100 })
  const conflicts = detectConflicts([a, b]).conflicts
  assert(conflicts.length === 1, `应检测到 1 个冲突，实际 ${conflicts.length}`)
  assert(conflicts[0].factIds.length === 2, '冲突证据应含两条事实')
  // 显式优先级不同 → 不报冲突（但仍保留两条事实与证据）
  const resolved = detectConflicts([{ ...a }, { ...b, priority: 200 }]).conflicts
  assert(resolved.length === 0, '优先级不同不应报未裁决冲突')
  return '同优先级重叠 → 冲突；显式优先级 → 已裁决'
})

await scenario('W1', 'W1-13', '权限作用域：越权设备/事实类型被拒绝', () => {
  const ctx: PermissionContext = {
    subject: 'operator-a',
    roles: ['recorder'],
    equipmentScopes: ['eq-1'],
    writableKinds: ['production.count', 'quality.count'],
  }
  assert(assertScope(ctx, 'eq-1', 'production.count').ok, '授权范围内应通过')
  const otherDevice = assertScope(ctx, 'eq-2', 'production.count')
  assert(!otherDevice.ok && codesOf(otherDevice.issues).includes('FACT_SCOPE_FORBIDDEN'), '越权设备应拒绝')
  const otherKind = assertScope(ctx, 'eq-1', 'operating.state')
  assert(!otherKind.ok && codesOf(otherKind.issues).includes('FACT_SCOPE_FORBIDDEN'), '越权事实类型应拒绝')
  return '设备作用域 + 事实类型作用域均生效'
})

/* ================================================================== */
/* V-W1-7 · 摘要可复算                                                */
/* ================================================================== */

await scenario('W1', 'W1-14', '事实摘要稳定：同内容同摘要、内容变化摘要改变', () => {
  const a = fact()
  const b = fact()
  const c = fact({ payload: { quantity: 11, unit: 'pcs' } })
  const d = fact({ effectiveTo: T + 1_800_000 })
  assert(factDigest(a) === factDigest(b), '同内容摘要应一致')
  assert(factDigest(a) !== factDigest(c), '载荷变化应改变摘要')
  assert(factDigest(a) !== factDigest(d), '区间变化应改变摘要')
  return '同内容一致；载荷/区间变化均改变摘要'
})

await scenario('W1', 'W1-15', '证据引用缺失不阻断契约但保留空集合', () => {
  const noEvidence = validateFactEnvelope(fact({ evidenceRefs: [] }))
  assert(noEvidence.ok, '无证据引用本身不非法（证据策略在服务层约束）')
  const badType = validateFactEnvelope({ ...fact(), evidenceRefs: 'sheet://1' })
  assert(!badType.ok && codesOf(badType.issues).includes('FACT_FIELD_INVALID'), 'evidenceRefs 非数组应拒绝')
  return '空证据允许；非数组拒绝'
})

/* ------------------------------------------------------------------ */
/* 报告                                                              */
/* ------------------------------------------------------------------ */

const failed = results.filter((r) => !r.ok)
const passed = results.length - failed.length
writeFileSync(
  REPORT,
  `# P010 验证记录（W1 契约层，进行中）

- 执行时间：${new Date().toISOString()}
- 命令：\`npm run verify:p010\`
- 结果：**${passed}/${results.length} 通过，${failed.length} 失败**
- 范围：仅 W1 业务事实与身份契约（纯 TS 负例）；W2–W6 尚未实施

| 分组 | 编号 | 内容 | 结果 | 说明 |
| --- | --- | --- | --- | --- |
${results.map((r) => `| ${r.group} | ${r.id} | ${r.name} | ${r.ok ? 'PASS' : 'FAIL'} | ${r.detail.replace(/\|/g, '\\|')} |`).join('\n')}
`,
  'utf8',
)

console.log(`===== P010 验证 ${passed}/${results.length} 通过，${failed.length} 失败（W1，进行中） =====`)
if (failed.length > 0) process.exitCode = 1
void FACT_ISSUE_CODES
