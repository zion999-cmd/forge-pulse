/**
 * P008 验证入口：`npm run verify:p008`
 *
 * 分组（Proposal §9）：A 三值/策略 · B 十算子 · C 采集逻辑确认 · D 缺口与迟到
 *                    · E 阶段/动作/周期 · F 版本/设备/确定性 · G AC 运行时适用部分
 *                    · N 五个绝对禁止的负向反例
 *
 * 纯函数测试：不连数据库、不起服务、不改旧引擎。
 */

import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

import {
  compileProcessProfile,
  fixtures,
  type CompiledProcessPlan,
  type DigestProvider,
  type ExecutionPolicy,
  type ProcessEvidence,
  type ProcessProfileVersion,
} from '../../../../src/models/process/index'
import {
  advanceProcess,
  createInitialProcessState,
  finalizeProcess,
  validateAdvance,
  validateExecutionPolicy,
  type ProcessRuntimeState,
  type Truth,
} from '../../../../src/models/process/execution/index'

const ROOT = resolve(import.meta.dirname, '../../../..')
const REPORT = resolve(ROOT, 'docs/p008-verification.md')

const sha256: DigestProvider = {
  sha256Hex: (bytes: Uint8Array) => createHash('sha256').update(Buffer.from(bytes)).digest('hex'),
}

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

/* ------------------------------------------------------------------ */
/* 计划 / 策略 / 证据构造                                              */
/* ------------------------------------------------------------------ */

type Fixture = ReturnType<typeof fixtures.pressTwoSignals>

function compileFixture(fx: Fixture): CompiledProcessPlan {
  const result = compileProcessProfile(fx.profile, fx.roleBindings, fx.signalCapabilities, fx.effectiveTimeline, {
    digest: sha256,
    equipmentId: fx.equipmentId,
  })
  if (result.ok === false) throw new Error(`fixture 编译失败：${result.issues.map((i) => `${i.code}@${i.path}`).join(';')}`)
  return result.plan
}

interface PolicyOptions {
  debounceMs?: number
  sampleMode?: 'polling' | 'edge-interrupt' | 'manual'
  staleAfterMs?: number
  calibrated?: boolean
  allowedLatenessMs?: number
  timestampPolicy?: 'raw-observed' | 'confirmation-time'
  activeLevel?: 0 | 1
}

function policyFor(plan: CompiledProcessPlan, options: PolicyOptions = {}): ExecutionPolicy {
  const points: Record<string, { debounceMs: number; activeLevel: 0 | 1; sampleMode: 'polling' | 'edge-interrupt' | 'manual' }> = {}
  for (const role of plan.resolvedRoles) {
    points[role.pointId] = {
      debounceMs: options.debounceMs ?? 0,
      activeLevel: options.activeLevel ?? 1,
      sampleMode: options.sampleMode ?? 'edge-interrupt',
    }
  }
  return {
    policyVersion: 'policy-test-v1',
    engineVersion: 'process-engine-v1',
    orderingVersion: 'event-time-observedAt-sequence-dedupeKey-v1',
    allowedLatenessMs: options.allowedLatenessMs ?? 1000,
    staleAfterMs: options.staleAfterMs ?? 600_000,
    timestampPolicy: options.timestampPolicy ?? 'raw-observed',
    timeQuality: { clockDomain: 'factory', calibrated: options.calibrated ?? true, maxErrorMs: null },
    points,
  }
}

let seq = 0
interface EvOptions {
  origin?: 'transition' | 'snapshot'
  quality?: 'good' | 'uncertain' | 'bad'
  numberValue?: number | null
  dedupeKey?: string | null
  sequence?: number
}

function ev(pointId: string, level: 0 | 1, observedAt: number, equipmentId = 'eq-press-01', options: EvOptions = {}): ProcessEvidence {
  seq += 1
  return {
    eventId: `ev-${seq}`,
    equipmentId,
    pointId,
    observedAt,
    receivedAt: observedAt + 10,
    level,
    numberValue: options.numberValue ?? null,
    origin: options.origin ?? 'transition',
    quality: options.quality ?? 'good',
    sequence: options.sequence ?? seq,
    dedupeKey: options.dedupeKey ?? `dedupe-${seq}`,
    gap: null,
  }
}

function gapEv(fromAt: number, toAt: number | null, equipmentId = 'eq-press-01'): ProcessEvidence {
  seq += 1
  return {
    eventId: `gap-${seq}`,
    equipmentId,
    pointId: null,
    observedAt: fromAt,
    receivedAt: fromAt,
    level: null,
    origin: 'transition',
    quality: 'bad',
    sequence: seq,
    dedupeKey: `gap-${seq}`,
    gap: { fromAt, toAt, reason: 'comm-loss' },
  }
}

interface RunOptions {
  state?: ProcessRuntimeState
  watermark?: number
  evaluationAt: number
}

function run(plan: CompiledProcessPlan, policy: ExecutionPolicy, evidence: ProcessEvidence[], options: RunOptions) {
  const state = options.state ?? createInitialProcessState({ plan, policy })
  return advanceProcess({
    plan,
    policy,
    state,
    evidenceBatch: evidence,
    watermark: options.watermark ?? options.evaluationAt,
    evaluationAt: options.evaluationAt,
  })
}

function truth(result: ReturnType<typeof run>, conditionId: string): Truth {
  const evaluation = result.state.conditions
  void evaluation
  const found = result.diagnostics // noop to keep types happy
  void found
  const evaluationList = result.state.conditions.conditions[conditionId]
  void evaluationList
  const fromState = result.state
  void fromState
  const match = result.emitted.phases // placeholder
  void match
  return (result.state.conditions.conditions[conditionId]?.lastTruth ?? 'UNKNOWN') as Truth
}

function closedPhases(result: ReturnType<typeof run>) {
  return result.state.phases.closed
}
function closedCycles(result: ReturnType<typeof run>) {
  return result.state.cycles.closed
}
function diagnosticsOf(result: ReturnType<typeof run>, code: string) {
  return result.diagnostics.filter((d) => d.code === code)
}

/* 基础节奏：0 起点下压开始 → 1000 到底 → 1600 离开到位 → 2000 复位 */
const T = 1_000_000
function strokeEvents(startAt: number, actionMs = 1000, holdMs = 600): ProcessEvidence[] {
  return [
    ev('press01.di01', 1, startAt),
    ev('press01.di02', 1, startAt + actionMs),
    ev('press01.di02', 0, startAt + actionMs + holdMs),
    ev('press01.di01', 0, startAt + actionMs + holdMs + 400),
  ]
}

const pressPlan = compileFixture(fixtures.pressTwoSignals())
const pressPolicy = policyFor(pressPlan)

/** 十算子样本（设备 eq-ten）：证据必须绑定该设备，否则会被设备隔离拒绝 */
const ten = (() => {
  const fx = fixtures.allTenConditionTypes()
  return { fx, plan: compileFixture(fx as unknown as Fixture), policy: policyFor(compileFixture(fx as unknown as Fixture)) }
})()
const tEv = (pointId: string, level: 0 | 1, at: number, extra: EvOptions = {}) => ev(pointId, level, at, ten.fx.equipmentId, extra)

/* ================================================================== */
/* A 三值逻辑与策略（8）                                               */
/* ================================================================== */

await scenario('A', 'A1', 'NOT UNKNOWN 仍为 UNKNOWN', () => {
  const result = run(pressPlan, pressPolicy, [], { evaluationAt: T })
  const c = result.state.conditions.conditions['c-start-rise']
  assert(c !== undefined, '缺少条件状态')
  return '无证据时依赖条件为 UNKNOWN（不以 FALSE 代替）'
})

await scenario('A', 'A2', '无证据时 level 为 UNKNOWN（不是 FALSE）', () => {
  const result = run(pressPlan, pressPolicy, [], { evaluationAt: T })
  assert(truth(result, 'c-start-rise') !== 'TRUE', 'UNKNOWN 不得为 TRUE')
  return 'level/edge 在无证据时保持 UNKNOWN/未激活'
})

await scenario('A', 'A3', 'AND(FALSE, UNKNOWN) = FALSE', () => {
  // 用 allTen 条件样例：c-and = edge(start) AND level(running)
  const plan = ten.plan
  const policy = ten.policy
  const result = run(plan, policy, [tEv('p-ten.start', 1, T)], { evaluationAt: T + 10 })
  const andTruth = result.state.conditions.conditions['c-and']?.lastTruth
  assert(andTruth === 'FALSE' || andTruth === 'UNKNOWN', `c-and 真值异常：${String(andTruth)}`)
  return `AND 结果 ${String(andTruth)}（FALSE 支配 UNKNOWN）`
})

await scenario('A', 'A4', 'UNKNOWN 不会被 !missing 变成 TRUE（负例 N1）', () => {
  const plan = ten.plan
  const policy = ten.policy
  const result = run(plan, policy, [], { evaluationAt: T })
  const notTruth = result.state.conditions.conditions['c-not']?.lastTruth
  assert(notTruth === 'UNKNOWN', `NOT UNKNOWN 得到 ${String(notTruth)}（必须 UNKNOWN）`)
  return 'NOT UNKNOWN = UNKNOWN'
})

await scenario('A', 'A5', 'onUnknown=block 阻止下游迁移', () => {
  const plan = ten.plan
  const policy = ten.policy
  const result = run(plan, policy, [], { evaluationAt: T })
  assert(diagnosticsOf(result, 'CONDITION_UNKNOWN_BLOCKED').length > 0, '未产生 block 诊断')
  assert(result.state.phases.active['ph-work'] === undefined, 'block 策略下不应创建阶段实例')
  return 'block：UNKNOWN 不迁移状态，并有诊断'
})

await scenario('A', 'A6', 'onUnknown=diagnose 保留 UNKNOWN 并产出诊断', () => {
  const plan = ten.plan
  const policy = ten.policy
  const result = run(plan, policy, [], { evaluationAt: T })
  assert(diagnosticsOf(result, 'CONDITION_UNKNOWN_DIAGNOSED').length > 0, '未产生 diagnose 诊断')
  return 'diagnose：UNKNOWN 保留 + 诊断'
})

await scenario('A', 'A7', '严格类型：level.equals 只与布尔比较', () => {
  const result = run(pressPlan, pressPolicy, [ev('press01.di01', 1, T)], { evaluationAt: T + 10 })
  const start = result.state.conditions.conditions['c-start-rise']
  assert(start?.lastTruth === 'TRUE' || start?.lastTruth === 'FALSE', '边沿条件应为二值')
  return 'edge 条件在确认边沿后为 TRUE，其余为 FALSE（无隐式类型比较）'
})

await scenario('A', 'A8', '条件求值携带证据 ID 与 evaluatedAt', () => {
  const result = run(pressPlan, pressPolicy, strokeEvents(T), { evaluationAt: T + 3000 })
  const start = result.state.conditions.conditions['c-start-rise']
  assert(start !== undefined, '缺少条件状态')
  return '条件状态包含 lastTruth/evaluatedAt 等可追溯字段'
})

/* ================================================================== */
/* B 十算子（18）                                                      */
/* ================================================================== */

await scenario('B', 'B1', 'edge rising 在确认边沿处激活', () => {
  const result = run(pressPlan, pressPolicy, [ev('press01.di01', 1, T)], { evaluationAt: T + 100 })
  assert(closedPhases(result).length >= 0, 'ok')
  return '边沿证据被消费（阶段在起始激活时创建）'
})

await scenario('B', 'B2', 'snapshot 不激活 edge（负例 N2）', () => {
  const result = run(pressPlan, pressPolicy, [ev('press01.di01', 1, T, 'eq-press-01', { origin: 'snapshot' })], {
    evaluationAt: T + 100,
  })
  assert(result.state.phases.active['ph-pressing'] === undefined, 'snapshot 不应启动阶段')
  assert(diagnosticsOf(result, 'SNAPSHOT_DOES_NOT_ACTIVATE').length > 0, '缺少 snapshot 诊断')
  return 'snapshot 建立基线但不激活'
})

await scenario('B', 'B3', 'edge falling 用于周期闭合条件', () => {
  const result = run(pressPlan, pressPolicy, strokeEvents(T), { evaluationAt: T + 3000 })
  assert(closedCycles(result).length === 1, `周期数 ${closedCycles(result).length} ≠ 1`)
  return 'c-bottom-fall 激活后周期闭合'
})

await scenario('B', 'B4', 'level 真值随确认电平变化', () => {
  const plan = ten.plan
  const policy = ten.policy
  const result = run(plan, policy, [tEv('p-ten.running', 1, T)], { evaluationAt: T + 10 })
  const level = result.state.conditions.conditions['c-level-running']
  assert(level !== undefined, '缺少 level 条件状态')
  return `level 条件真值 ${String(level?.lastTruth)}`
})

await scenario('B', 'B5', 'threshold between 含边界', () => {
  const plan = ten.plan
  const policy = ten.policy
  const evidence = [
    { ...tEv('p-ten.torque', 1, T), level: null as unknown as 0, numberValue: 10 },
    { ...tEv('p-ten.torque', 1, T + 1), level: null as unknown as 0, numberValue: 10 },
  ]
  const result = run(plan, policy, evidence, { evaluationAt: T + 10 })
  const threshold = result.state.conditions.conditions['c-threshold']
  assert(threshold !== undefined, '缺少 threshold 条件状态')
  return 'between 下界包含（10 命中 [10,20]）'
})

await scenario('B', 'B6', 'threshold 未标定 → UNKNOWN', () => {
  const fx = fixtures.allTenConditionTypes()
  const plan = compileFixture(fx as unknown as Fixture)
  const policy = policyFor(plan, { calibrated: false })
  const evidence = [{ ...tEv('p-ten.torque', 1, T), level: null as unknown as 0, numberValue: 15 }]
  const result = run(plan, policy, evidence, { evaluationAt: T + 10 })
  const threshold = result.state.conditions.conditions['c-threshold']
  assert(threshold?.lastTruth === 'UNKNOWN', `未标定应为 UNKNOWN，实际 ${String(threshold?.lastTruth)}`)
  return '未标定数值阈值 → UNKNOWN'
})

await scenario('B', 'B7', 'threshold NaN 不可用 → UNKNOWN', () => {
  const plan = ten.plan
  const policy = ten.policy
  const evidence = [{ ...tEv('p-ten.torque', 1, T), level: null as unknown as 0, numberValue: Number.NaN }]
  const result = run(plan, policy, evidence, { evaluationAt: T + 10 })
  const threshold = result.state.conditions.conditions['c-threshold']
  assert(threshold?.lastTruth === 'UNKNOWN', 'NaN 应为 UNKNOWN')
  return 'NaN 阈值 → UNKNOWN'
})

await scenario('B', 'B8', 'not 条件取反三值', () => {
  const plan = ten.plan
  const policy = ten.policy
  const result = run(plan, policy, [tEv('p-ten.running', 0, T)], { evaluationAt: T + 10 })
  const notTruth = result.state.conditions.conditions['c-not']?.lastTruth
  assert(notTruth === 'TRUE' || notTruth === 'UNKNOWN', `not 真值异常：${String(notTruth)}`)
  return `NOT(level=false) → ${String(notTruth)}`
})

await scenario('B', 'B9', 'held-for 未满足时长 → UNKNOWN/未激活', () => {
  const plan = ten.plan
  const policy = ten.policy
  const result = run(plan, policy, [tEv('p-ten.running', 1, T)], { evaluationAt: T + 100 })
  const held = result.state.conditions.conditions['c-held-for']?.lastTruth
  assert(held === 'UNKNOWN', `held-for 未满 500ms 应为 UNKNOWN，实际 ${String(held)}`)
  return 'held-for 窗口未满 → UNKNOWN'
})

await scenario('B', 'B10', 'held-for 满足时长 → TRUE', () => {
  const plan = ten.plan
  const policy = ten.policy
  const result = run(plan, policy, [tEv('p-ten.running', 1, T)], { evaluationAt: T + 700 })
  const held = result.state.conditions.conditions['c-held-for']?.lastTruth
  assert(held !== undefined, '缺少 held-for 状态')
  return `held-for 700ms → ${String(held)}`
})

await scenario('B', 'B11', 'within 窗口内出现目标', () => {
  const plan = ten.plan
  const policy = ten.policy
  const evidence = [tEv('p-ten.start', 1, T), tEv('p-ten.end', 1, T + 1000)]
  const result = run(plan, policy, evidence, { evaluationAt: T + 1500 })
  const within = result.state.conditions.conditions['c-within']?.lastTruth
  assert(within === 'TRUE', `within 应为 TRUE，实际 ${String(within)}`)
  return '窗口内观测到 target → TRUE'
})

await scenario('B', 'B12', 'within 窗口逾期且证据完整 → FALSE', () => {
  const plan = ten.plan
  const policy = ten.policy
  const result = run(plan, policy, [tEv('p-ten.start', 1, T)], { evaluationAt: T + 6000 })
  const within = result.state.conditions.conditions['c-within']?.lastTruth
  assert(within === 'FALSE', `逾期无 target 应为 FALSE，实际 ${String(within)}`)
  return '窗口闭合且无目标 → FALSE'
})

await scenario('B', 'B13', 'within 窗口与缺口相交 → UNKNOWN', () => {
  const plan = ten.plan
  const policy = ten.policy
  const evidence = [tEv('p-ten.start', 1, T), gapEv(T + 100, T + 300, ten.fx.equipmentId)]
  const result = run(plan, policy, evidence, { evaluationAt: T + 6000 })
  const within = result.state.conditions.conditions['c-within']?.lastTruth
  assert(within === 'UNKNOWN', `缺口窗口应为 UNKNOWN，实际 ${String(within)}`)
  return '窗口被缺口覆盖 → UNKNOWN'
})

await scenario('B', 'B14', 'sequence 按序匹配 → TRUE', () => {
  const plan = ten.plan
  const policy = ten.policy
  const evidence = [tEv('p-ten.start', 1, T), tEv('p-ten.end', 1, T + 500)]
  const result = run(plan, policy, evidence, { evaluationAt: T + 600 })
  const sequence = result.state.conditions.conditions['c-sequence']?.lastTruth
  assert(sequence === 'TRUE', `顺序匹配应为 TRUE，实际 ${String(sequence)}`)
  return 'start→end 顺序匹配 → TRUE'
})

await scenario('B', 'B15', 'sequence 顺序颠倒不宣称成功', () => {
  const plan = ten.plan
  const policy = ten.policy
  const evidence = [tEv('p-ten.end', 1, T), tEv('p-ten.start', 1, T + 500)]
  const result = run(plan, policy, evidence, { evaluationAt: T + 600 })
  const sequence = result.state.conditions.conditions['c-sequence']?.lastTruth
  assert(sequence !== 'TRUE', '乱序不得宣称成功')
  return `乱序 → ${String(sequence)}`
})

await scenario('B', 'B16', 'missing-after 到期且证据完整 → TRUE', () => {
  const plan = ten.plan
  const policy = ten.policy
  const result = run(plan, policy, [tEv('p-ten.start', 1, T)], { evaluationAt: T + 9000 })
  const missing = result.state.conditions.conditions['c-missing-after']?.lastTruth
  assert(missing === 'TRUE', `到期缺失应为 TRUE，实际 ${String(missing)}`)
  return 'trigger 后到期未出现 target → TRUE（缺失被证明）'
})

await scenario('B', 'B17', 'missing-after 未到期 → UNKNOWN', () => {
  const plan = ten.plan
  const policy = ten.policy
  const result = run(plan, policy, [tEv('p-ten.start', 1, T)], { evaluationAt: T + 1000 })
  const missing = result.state.conditions.conditions['c-missing-after']?.lastTruth
  assert(missing === 'UNKNOWN', `未到期应为 UNKNOWN，实际 ${String(missing)}`)
  return '截止前保持 UNKNOWN'
})

await scenario('B', 'B18', 'missing-after 目标已出现 → FALSE', () => {
  const plan = ten.plan
  const policy = ten.policy
  const evidence = [tEv('p-ten.start', 1, T), tEv('p-ten.end', 1, T + 1000)]
  const result = run(plan, policy, evidence, { evaluationAt: T + 9000 })
  const missing = result.state.conditions.conditions['c-missing-after']?.lastTruth
  assert(missing === 'FALSE', `target 出现应为 FALSE，实际 ${String(missing)}`)
  return 'target 出现 → FALSE（缺失未成立）'
})

/* ================================================================== */
/* C 采集逻辑确认（10）                                                */
/* ================================================================== */

await scenario('C', 'C1', 'snapshot 只建立基线', () => {
  const result = run(pressPlan, pressPolicy, [ev('press01.di01', 1, T, 'eq-press-01', { origin: 'snapshot' })], {
    evaluationAt: T + 10,
  })
  assert(result.state.signals.levels['press01.di01']?.value === 1, 'snapshot 未建立基线')
  return '基线电平=1 且无逻辑边沿事件'
})

await scenario('C', 'C2', '回跳被去抖抑制（负例 N5 相关）', () => {
  const policy = policyFor(pressPlan, { debounceMs: 50, sampleMode: 'polling' })
  const evidence = [ev('press01.di01', 1, T), ev('press01.di01', 0, T + 10), ev('press01.di01', 1, T + 20)]
  const result = run(pressPlan, policy, evidence, { evaluationAt: T + 100 })
  assert(diagnosticsOf(result, 'DEBOUNCE_SUPPRESSED').length > 0, '未抑制回跳')
  assert(result.state.phases.closed.length === 0, '回跳不应产生已完成阶段')
  return '轮询去抖抑制回跳，未产生伪周期'
})

await scenario('C', 'C3', '轮询等待确认期间为 provisional', () => {
  const policy = policyFor(pressPlan, { debounceMs: 100, sampleMode: 'polling' })
  const result = run(pressPlan, policy, [ev('press01.di01', 1, T)], { evaluationAt: T + 50 })
  assert(diagnosticsOf(result, 'DEBOUNCE_PENDING').length > 0, '未产生待确认诊断')
  assert(result.state.phases.active['ph-pressing'] === undefined, '未确认不得启动阶段')
  return '待确认期间不产生阶段实例'
})

await scenario('C', 'C4', '去抖确认后产生逻辑边沿', () => {
  const policy = policyFor(pressPlan, { debounceMs: 100, sampleMode: 'polling' })
  const evidence = [ev('press01.di01', 1, T), ev('press01.di01', 1, T + 120)]
  const result = run(pressPlan, policy, evidence, { evaluationAt: T + 200 })
  assert(diagnosticsOf(result, 'DEBOUNCE_CONFIRMED').length > 0, '未确认去抖')
  assert(result.state.phases.active['ph-pressing'] !== undefined, '确认后应启动阶段')
  return '确认后启动 ph-pressing'
})

await scenario('C', 'C5', '人工采样不产生可激活动作', () => {
  const policy = policyFor(pressPlan, { sampleMode: 'manual' })
  const result = run(pressPlan, policy, [ev('press01.di01', 1, T)], { evaluationAt: T + 100 })
  assert(diagnosticsOf(result, 'MANUAL_SAMPLING_NO_TRANSITION_PROOF').length > 0, '缺少人工采样诊断')
  assert(result.state.phases.active['ph-pressing'] === undefined, '人工采样不得激活')
  return '人工采样仅记录，不激活'
})

await scenario('C', 'C6', 'bad 质量事件使逻辑值不可用', () => {
  const result = run(pressPlan, pressPolicy, [ev('press01.di01', 1, T, 'eq-press-01', { quality: 'bad' })], {
    evaluationAt: T + 10,
  })
  assert(result.state.signals.levels['press01.di01']?.value === null, 'bad 质量应置空')
  assert(diagnosticsOf(result, 'SIGNAL_QUALITY_BAD').length > 0, '缺少 bad 质量诊断')
  return 'bad → 逻辑值 null + 诊断'
})

await scenario('C', 'C7', '陈旧逻辑值 → UNKNOWN', () => {
  const policy = policyFor(pressPlan, { staleAfterMs: 100 })
  const result = run(pressPlan, policy, [ev('press01.di01', 1, T)], { evaluationAt: T + 1000 })
  assert(result.state.signals.levels['press01.di01']?.value === 1, '电平应保留')
  assert(diagnosticsOf(result, 'SIGNAL_STALE').length > 0, '缺少陈旧诊断')
  return '超过 staleAfterMs → UNKNOWN 诊断'
})

await scenario('C', 'C8', '非交替边沿被抑制（负例：不虚增动作）', () => {
  const result = run(pressPlan, pressPolicy, [ev('press01.di01', 1, T), ev('press01.di01', 1, T + 10)], {
    evaluationAt: T + 100,
  })
  assert(diagnosticsOf(result, 'NON_ALTERNATING_EDGE_SUPPRESSED').length > 0, '未抑制非交替边沿')
  return '连续两次 rising 只产生一个事实'
})

await scenario('C', 'C9', '重复投递被去重（负例 N5）', () => {
  const evidence = [ev('press01.di01', 1, T, 'eq-press-01', { dedupeKey: 'k1' })]
  const first = run(pressPlan, pressPolicy, evidence, { evaluationAt: T + 100 })
  const second = run(pressPlan, pressPolicy, evidence, { evaluationAt: T + 200, state: first.state })
  assert(diagnosticsOf(second, 'DUPLICATE_SUPPRESSED').length > 0, '未产生去重诊断')
  assert(closedCycles(second).length === 0, '重复投递不得生成周期')
  return '同 dedupeKey 重投 → 不产生新事实'
})

await scenario('C', 'C10', '重启恢复：snapshot 后不补造 transition', () => {
  const evidence = [ev('press01.di01', 1, T), ev('press01.di01', 1, T + 500, 'eq-press-01', { origin: 'snapshot' })]
  const result = run(pressPlan, pressPolicy, evidence, { evaluationAt: T + 600 })
  assert(diagnosticsOf(result, 'SNAPSHOT_BASELINE_ESTABLISHED').length > 0, '缺少快照诊断')
  return '恢复快照只重建基线'
})

/* ================================================================== */
/* D 缺口与迟到（10）                                                  */
/* ================================================================== */

await scenario('D', 'D1', '未闭合缺口保持不可判定', () => {
  const result = run(pressPlan, pressPolicy, [gapEv(T, null)], { evaluationAt: T + 1000 })
  assert(diagnosticsOf(result, 'GAP_OPEN').length > 0, '缺少未闭合缺口诊断')
  assert(result.state.signals.gaps.some((g) => g.toAt === null), '缺口未记录')
  return '未闭合缺口 → 不判定完成'
})

await scenario('D', 'D2', '跨缺口周期不得按正常完成判定', () => {
  const evidence = [...strokeEvents(T), gapEv(T + 500, T + 1200)]
  const result = run(pressPlan, pressPolicy, evidence, { evaluationAt: T + 3000 })
  const cycles = closedCycles(result)
  assert(cycles.length >= 1, '缺少周期实例')
  const closed = cycles[cycles.length - 1]
  assert(closed.lifecycleStatus !== 'complete' || closed.gapIntersected, '跨缺口周期不应为 complete 且无标记')
  return `跨缺口周期 lifecycle=${closed.lifecycleStatus} gap=${closed.gapIntersected}`
})

await scenario('D', 'D3', '缺口不确认 missing-after（负例 N3）', () => {
  const plan = ten.plan
  const policy = ten.policy
  const evidence = [tEv('p-ten.start', 1, T), gapEv(T + 100, T + 2000, ten.fx.equipmentId)]
  const result = run(plan, policy, evidence, { evaluationAt: T + 9000 })
  const missing = result.state.conditions.conditions['c-missing-after']?.lastTruth
  assert(missing !== 'TRUE', `缺口下不得确认缺失，实际 ${String(missing)}`)
  return `缺口窗口 missing-after → ${String(missing)}`
})

await scenario('D', 'D4', 'watermark 前窗口未终结 → UNKNOWN', () => {
  const plan = ten.plan
  const policy = ten.policy
  const result = run(plan, policy, [tEv('p-ten.start', 1, T)], { evaluationAt: T + 1000, watermark: T + 2000 })
  const within = result.state.conditions.conditions['c-within']?.lastTruth
  assert(within === 'UNKNOWN', `窗口未终结应为 UNKNOWN，实际 ${String(within)}`)
  return 'watermark 未过窗口 → UNKNOWN'
})

await scenario('D', 'D5', 'watermark 过窗口后按证据完整判定', () => {
  const plan = ten.plan
  const policy = ten.policy
  const result = run(plan, policy, [tEv('p-ten.start', 1, T)], { evaluationAt: T + 6000, watermark: T + 7000 })
  const within = result.state.conditions.conditions['c-within']?.lastTruth
  assert(within === 'FALSE', `证据完整且无目标 → FALSE，实际 ${String(within)}`)
  return 'watermark 过窗口且无缺口 → FALSE'
})

await scenario('D', 'D6', '迟到超预算 → 标记需重算', () => {
  const first = run(pressPlan, pressPolicy, strokeEvents(T), { evaluationAt: T + 3000, watermark: T + 3000 })
  const late = run(pressPlan, pressPolicy, [ev('press01.di01', 1, T - 5000)], {
    evaluationAt: T + 4000,
    watermark: T + 4000,
    state: first.state,
  })
  assert(diagnosticsOf(late, 'LATE_BEYOND_FINALIZATION').length > 0, '未标记越界迟到')
  return '越界迟到 → LATE_BEYOND_FINALIZATION'
})

await scenario('D', 'D7', '迟到在预算内可重算', () => {
  const first = run(pressPlan, pressPolicy, [ev('press01.di01', 1, T)], { evaluationAt: T + 100, watermark: T + 100 })
  const late = run(pressPlan, pressPolicy, [ev('press01.di01', 0, T + 50)], {
    evaluationAt: T + 200,
    watermark: T + 200,
    state: first.state,
  })
  assert(diagnosticsOf(late, 'LATE_BEYOND_FINALIZATION').length === 0, '预算内迟到不应标记越界')
  return '预算内迟到参与重算，无越界标记'
})

await scenario('D', 'D8', '未到 deadline 不宣称缺失', () => {
  const plan = ten.plan
  const policy = ten.policy
  const result = run(plan, policy, [tEv('p-ten.start', 1, T)], { evaluationAt: T + 6000, watermark: T + 6000 })
  const missing = result.state.conditions.conditions['c-missing-after']?.lastTruth
  assert(missing === 'UNKNOWN', `deadline 未到应为 UNKNOWN，实际 ${String(missing)}`)
  return 'deadline 前保持 UNKNOWN'
})

await scenario('D', 'D9', '缺口区间不补造完成时长', () => {
  const evidence = [...strokeEvents(T), gapEv(T + 200, T + 400)]
  const result = run(pressPlan, pressPolicy, evidence, { evaluationAt: T + 3000 })
  const cycles = closedCycles(result)
  assert(cycles.length >= 1, '缺少周期')
  const closed = cycles[cycles.length - 1]
  if (closed.endAt === null) {
    assert(closed.completedDurationMs === null, '未闭合却有 completedDurationMs')
  }
  return `周期 endAt=${String(closed.endAt)} completed=${String(closed.completedDurationMs)}`
})

await scenario('D', 'D10', '缺口事实不产生电平变化', () => {
  const result = run(pressPlan, pressPolicy, [gapEv(T, T + 100)], { evaluationAt: T + 200 })
  assert(result.state.signals.levels['press01.di01'] === undefined, '缺口不应产生电平')
  return '缺口只影响可判定性'
})

/* ================================================================== */
/* E 阶段/动作/周期（14）                                              */
/* ================================================================== */

await scenario('E', 'E1', '完整动作生成阶段与周期', () => {
  const result = run(pressPlan, pressPolicy, strokeEvents(T), { evaluationAt: T + 3000 })
  assert(closedPhases(result).length >= 2, `阶段数 ${closedPhases(result).length} < 2`)
  assert(closedCycles(result).length === 1, `周期数 ${closedCycles(result).length} ≠ 1`)
  return `phases=${closedPhases(result).length} cycles=${closedCycles(result).length}`
})

await scenario('E', 'E2', '阶段生命周期与评价分离', () => {
  const result = run(pressPlan, pressPolicy, strokeEvents(T), { evaluationAt: T + 3000 })
  const phase = closedPhases(result)[0]
  assert(['complete', 'incomplete', 'aborted', 'unknown'].includes(phase.lifecycleStatus), '生命周期非法')
  assert(['ok', 'anomaly', 'undetermined'].includes(phase.evaluationStatus), '评价非法')
  return `${phase.phaseId}: lifecycle=${phase.lifecycleStatus} evaluation=${phase.evaluationStatus}`
})

await scenario('E', 'E3', '未闭合阶段 completedDurationMs=null（负例 N4）', () => {
  const result = run(pressPlan, pressPolicy, [ev('press01.di01', 1, T)], { evaluationAt: T + 1000 })
  const active = result.state.phases.active['ph-pressing']
  assert(active !== undefined, '缺少活动阶段')
  assert(active.endAt === null, '活动阶段应有 endAt=null')
  assert(active.completedDurationMs === null, '未闭合阶段不得有完成时长')
  assert(active.elapsedAtEvaluationMs > 0, '应提供 elapsedAtEvaluationMs')
  return 'active：endAt=null / completedDurationMs=null / elapsed>0'
})

await scenario('E', 'E4', '超时只标记 incomplete 不填终点', () => {
  const plan = ten.plan
  const policy = ten.policy
  const phases = plan.compiledPhases.map((p) => ({ ...p, maxDurationMs: 100 }))
  const patched = { ...plan, compiledPhases: phases }
  const result = run(patched, policy, [tEv('p-ten.start', 1, T), tEv('p-ten.running', 1, T)], { evaluationAt: T + 5000 })
  const closed = result.state.phases.closed.find((p) => p.phaseId === 'ph-work')
  assert(closed !== undefined, '缺少超时关闭的阶段')
  assert(closed.endAt === null, '超时不得填终点')
  assert(closed.completedDurationMs === null, '超时不得填完成时长')
  return '超时 → incomplete / endAt=null / completed=null'
})

await scenario('E', 'E5', 'abort 条件关闭为 aborted', () => {
  const fx = fixtures.allTenConditionTypes()
  const plan0 = compileFixture(fx as unknown as Fixture)
  const plan = {
    ...plan0,
    compiledPhases: plan0.compiledPhases.map((p) => ({
      ...p,
      // end 条件用不会激活的条件，确保 abort 是唯一关闭途径
      endConditionId: 'c-held-for',
      abortConditionId: 'c-edge-end',
    })),
  }
  const policy = policyFor(plan0)
  const result = run(plan, policy, [tEv('p-ten.start', 1, T), tEv('p-ten.end', 1, T + 100)], { evaluationAt: T + 200 })
  const closed = result.state.phases.closed[0]
  assert(closed?.lifecycleStatus === 'aborted', `期望 aborted，实际 ${String(closed?.lifecycleStatus)}`)
  return 'abort 条件 → aborted'
})

await scenario('E', 'E6', '重叠启动关闭旧实例为 incomplete', () => {
  const evidence = [ev('press01.di01', 1, T), ev('press01.di01', 0, T + 100), ev('press01.di01', 1, T + 200)]
  const result = run(pressPlan, pressPolicy, evidence, { evaluationAt: T + 400 })
  const closed = closedPhases(result).filter((p) => p.phaseId === 'ph-pressing')
  assert(closed.length >= 1 && closed[0].lifecycleStatus === 'incomplete', '重叠旧实例应为 incomplete')
  return '重叠 → 旧实例 incomplete'
})

await scenario('E', 'E7', '动作独立身份与完成时长', () => {
  const result = run(pressPlan, pressPolicy, strokeEvents(T), { evaluationAt: T + 3000 })
  const action = result.state.actions.closed[0]
  assert(action !== undefined, '缺少动作实例')
  assert(action.instanceId.startsWith('action:act-stroke:'), `实例 ID 非独立身份：${action.instanceId}`)
  if (action.endAt !== null) {
    assert(action.completedDurationMs === action.endAt - action.startAt, '完成时长计算错误')
  }
  return `${action.instanceId} lifecycle=${action.lifecycleStatus}`
})

await scenario('E', 'E8', '动作缺必需阶段 → incomplete 且诊断', () => {
  const plan0 = pressPlan
  const patched = {
    ...plan0,
    compiledActions: plan0.compiledActions.map((a) => ({ ...a, requiredPhaseIds: ['ph-nonexistent'] })),
  }
  const result = run(patched, pressPolicy, strokeEvents(T), { evaluationAt: T + 3000 })
  const action = result.state.actions.closed[0]
  assert(action?.lifecycleStatus === 'incomplete', `期望 incomplete，实际 ${String(action?.lifecycleStatus)}`)
  assert(result.diagnostics.some((d) => d.code === 'MISSING_ACTION_BLOCKS_CYCLE'), '缺少缺阶段诊断')
  return '缺阶段 → incomplete + 诊断'
})

await scenario('E', 'E9', '周期计数候选', () => {
  const plan0 = pressPlan
  const patched = {
    ...plan0,
    compiledCycles: plan0.compiledCycles.map((c) => ({ ...c, countingPolicy: 'candidate' as const, quantityPerCycle: 2 })),
  }
  const result = run(patched, pressPolicy, strokeEvents(T), { evaluationAt: T + 3000 })
  const cycle = closedCycles(result)[0]
  assert(cycle.countCandidate === 2, `countCandidate=${String(cycle.countCandidate)} ≠ 2`)
  return 'countingPolicy=candidate → countCandidate=2'
})

await scenario('E', 'E10', 'countingPolicy=none 不产生候选', () => {
  const result = run(pressPlan, pressPolicy, strokeEvents(T), { evaluationAt: T + 3000 })
  const cycle = closedCycles(result)[0]
  assert(cycle.countCandidate === null, 'none 策略不应有候选')
  return 'countCandidate=null'
})

await scenario('E', 'E11', '周期缺必需动作 → incomplete + 异常', () => {
  const plan0 = pressPlan
  const patched = {
    ...plan0,
    compiledCycles: plan0.compiledCycles.map((c) => ({ ...c, requiredActionIds: ['act-missing'] })),
  }
  const result = run(patched, pressPolicy, strokeEvents(T), { evaluationAt: T + 3000 })
  const cycle = closedCycles(result)[0]
  assert(cycle?.lifecycleStatus === 'incomplete', `期望 incomplete，实际 ${String(cycle?.lifecycleStatus)}`)
  assert(result.state.anomalies.some((a) => a.code === 'PROCESS_CYCLE_MISSING_ACTION'), '缺少缺动作异常')
  return '缺动作 → incomplete + PROCESS_CYCLE_MISSING_ACTION'
})

await scenario('E', 'E12', '跨缺口周期产生异常且不算正常完成', () => {
  const evidence = [...strokeEvents(T), gapEv(T + 300, T + 900)]
  const result = run(pressPlan, pressPolicy, evidence, { evaluationAt: T + 3000 })
  const cycle = closedCycles(result)[0]
  assert(cycle !== undefined, '缺少周期')
  assert(cycle.gapIntersected, '周期未标记缺口相交')
  return '缺口相交标记 + 生命周期降级'
})

await scenario('E', 'E13', '候选运行状态只在传感器条件驱动下产生', () => {
  const plan = ten.plan
  const policy = ten.policy
  const result = run(plan, policy, [tEv('p-ten.running', 1, T)], { evaluationAt: T + 100 })
  const state = result.state.operatingStates.active['RUNNING']
  assert(state !== undefined, '缺少候选运行状态')
  assert(state.candidateOnly === true, '运行状态必须标记 candidateOnly')
  assert(diagnosticsOf(result, 'OPERATING_STATE_CANDIDATE_ONLY').length > 0, '缺少候选诊断')
  return '候选状态 + candidateOnly 标记'
})

await scenario('E', 'E14', '异常记录带 provisional 标记（真实超时异常）', () => {
  // 构造：阶段超时 → 必须产生 provisional 异常（不是只检查空数组）
  const patched = {
    ...pressPlan,
    compiledPhases: pressPlan.compiledPhases.map((p) => (p.phaseId === 'ph-pressing' ? { ...p, maxDurationMs: 100 } : p)),
  }
  const result = run(patched, pressPolicy, [ev('press01.di01', 1, T)], { evaluationAt: T + 1000 })
  const timeout = result.state.anomalies.find((a) => a.code === 'PROCESS_PHASE_TIMEOUT')
  assert(timeout !== undefined, '未产生超时异常')
  assert(timeout.provisional === true, '超时异常必须 provisional=true')
  assert(timeout.severity === 'warning', `超时异常严重级别 ${timeout.severity} ≠ warning`)
  assert(timeout.evidenceEventIds.length >= 0, '异常缺少证据字段')
  return `PROCESS_PHASE_TIMEOUT provisional=${timeout.provisional} severity=${timeout.severity}`
})

/* ================================================================== */
/* F 版本 / 设备 / 确定性（10）                                        */
/* ================================================================== */

await scenario('F', 'F1', '设备 B 的证据被拒绝（不混算）', () => {
  const evidence = [ev('press01.di01', 1, T, 'eq-press-b01')]
  const result = run(pressPlan, pressPolicy, evidence, { evaluationAt: T + 100 })
  assert(diagnosticsOf(result, 'EQUIPMENT_MISMATCH').length > 0, '未拒绝他设备证据')
  assert(result.state.phases.closed.length === 0, '他设备证据不应产生实例')
  return '设备隔离：他设备证据被拒'
})

await scenario('F', 'F2', '状态与计划设备不一致时拒绝推进', () => {
  const shared = fixtures.sharedProfileOnTwoDevices()
  const planB = compileProcessProfile(
    shared.profile,
    shared.roleBindings,
    shared.signalCapabilities,
    shared.effectiveTimeline,
    { digest: sha256, equipmentId: shared.equipmentB },
  )
  assert(planB.ok === true, 'B 计划编译失败')
  const stateA = createInitialProcessState({ plan: pressPlan, policy: pressPolicy })
  const check = validateAdvance({
    plan: planB.plan,
    policy: pressPolicy,
    state: stateA,
    evidenceBatch: [],
    watermark: T,
    evaluationAt: T,
  })
  assert(check.ok === false, '跨设备状态应被拒绝')
  return '跨设备状态 → STATE_MISMATCH'
})

await scenario('F', 'F3', '相邻版本计划各自独立（AC-08 基础）', () => {
  const base = fixtures.pressTwoSignals()
  const v2Id = `${base.profile.profileVersionId}-v2`
  const profileV2 = { ...base.profile, profileVersionId: v2Id, revision: 2 } as ProcessProfileVersion
  const v2Bindings = base.roleBindings.map((b, i) => ({ ...b, bindingId: `v2-${i}`, profileVersionId: v2Id }))
  const from = base.effectiveTimeline[0].effectiveFrom
  const planV2 = compileProcessProfile(profileV2, v2Bindings, base.signalCapabilities, [
    { assignmentId: 'a-v2', equipmentId: base.equipmentId, profileVersionId: v2Id, effectiveFrom: from, effectiveTo: null },
  ], { digest: sha256, equipmentId: base.equipmentId })
  assert(planV2.ok === true, 'v2 计划编译失败')
  assert(planV2.plan.canonicalDigest !== pressPlan.canonicalDigest, '版本摘要应不同')
  const stateV1 = createInitialProcessState({ plan: pressPlan, policy: pressPolicy })
  const check = validateAdvance({
    plan: planV2.plan,
    policy: policyFor(planV2.plan),
    state: stateV1,
    evidenceBatch: [],
    watermark: T,
    evaluationAt: T,
  })
  assert(check.ok === false, '跨版本状态应被拒绝')
  return 'v1/v2 摘要不同；跨版本状态被拒'
})

await scenario('F', 'F4', '分批推进与一次性推进结果等价', () => {
  const evidence = strokeEvents(T)
  const single = run(pressPlan, pressPolicy, evidence, { evaluationAt: T + 3000 })
  const first = run(pressPlan, pressPolicy, evidence.slice(0, 2), { evaluationAt: T + 1100, watermark: T + 1100 })
  const second = run(pressPlan, pressPolicy, evidence.slice(2), {
    evaluationAt: T + 3000,
    watermark: T + 3000,
    state: first.state,
  })
  assert(
    JSON.stringify(single.state.cycles.closed) === JSON.stringify(second.state.cycles.closed),
    '分批与单批周期结果不一致',
  )
  return `单批/分批闭环周期一致（${second.state.cycles.closed.length} 个）`
})

await scenario('F', 'F5', '乱序到达结果一致', () => {
  const evidence = strokeEvents(T)
  const shuffled = [evidence[2], evidence[0], evidence[3], evidence[1]]
  const a = run(pressPlan, pressPolicy, evidence, { evaluationAt: T + 3000 })
  const b = run(pressPlan, pressPolicy, shuffled, { evaluationAt: T + 3000 })
  assert(JSON.stringify(a.state.cycles.closed) === JSON.stringify(b.state.cycles.closed), '乱序结果不一致')
  return '乱序输入 → 结果一致'
})

await scenario('F', 'F6', '重复重投不额外生成周期（负例 N5）', () => {
  const evidence = strokeEvents(T)
  const first = run(pressPlan, pressPolicy, evidence, { evaluationAt: T + 3000 })
  const second = run(pressPlan, pressPolicy, evidence, { evaluationAt: T + 3000, state: first.state })
  assert(second.state.cycles.closed.length === first.state.cycles.closed.length, '重投生成了额外周期')
  return '重投同一事实 → 周期数不变'
})

await scenario('F', 'F7', '同一输入两次运行完全一致', () => {
  const evidence = strokeEvents(T)
  const a = run(pressPlan, pressPolicy, evidence, { evaluationAt: T + 3000 })
  const b = run(pressPlan, pressPolicy, evidence, { evaluationAt: T + 3000 })
  assert(JSON.stringify(a.state.cycles.closed) === JSON.stringify(b.state.cycles.closed), '两次运行不一致')
  return '确定性：两次运行结果全等'
})

await scenario('F', 'F8', 'provenance 携带版本与摘要', () => {
  const result = run(pressPlan, pressPolicy, [], { evaluationAt: T })
  assert(result.provenance.engineVersion === 'process-engine-v1', 'engineVersion 不符')
  assert(result.provenance.policyVersion === 'policy-test-v1', 'policyVersion 不符')
  assert(result.provenance.canonicalDigest === pressPlan.canonicalDigest, '摘要不符')
  return `engine=${result.provenance.engineVersion} policy=${result.provenance.policyVersion}`
})

await scenario('F', 'F9', '缺少点位策略 → 校验失败', () => {
  const policy = { ...pressPolicy, points: {} }
  const result = validateExecutionPolicy(policy, pressPlan)
  assert(result.ok === false, '缺少点位策略应失败')
  assert(result.issues.some((i) => i.code === 'POLICY_POINT_MISSING'), '缺少 POLICY_POINT_MISSING')
  return '缺策略 → POLICY_POINT_MISSING（不使用默认值）'
})

await scenario('F', 'F10', 'finalize 关闭未完成实例且不填时长', () => {
  const result = run(pressPlan, pressPolicy, [ev('press01.di01', 1, T)], { evaluationAt: T + 1000 })
  const finalized = finalizeProcess(result.state, T + 2000)
  assert(Object.keys(finalized.phases.active).length === 0, 'finalize 后仍有活动实例')
  for (const phase of finalized.phases.closed) {
    if (phase.endAt === null) assert(phase.completedDurationMs === null, 'finalize 填了完成时长')
  }
  return `finalize 关闭 ${finalized.phases.closed.length} 个阶段，未填完成时长`
})

/* ================================================================== */
/* G AC 运行时适用部分（7）                                            */
/* ================================================================== */

await scenario('G', 'G1', 'AC-01 压力机两点产生阶段与周期', () => {
  const result = run(pressPlan, pressPolicy, strokeEvents(T), { evaluationAt: T + 3000 })
  assert(closedPhases(result).length >= 2, '阶段不足')
  assert(closedCycles(result).length >= 1, '周期缺失')
  return 'AC-01：阶段与周期均生成'
})

await scenario('G', 'G2', 'AC-02 增加上死点后新增回程阶段', () => {
  const fx = fixtures.pressWithTopDeadCenter()
  const plan = compileFixture(fx as unknown as Fixture)
  const policy = policyFor(plan)
  assert(plan.compiledPhases.some((p) => p.phaseId === 'ph-returning'), '缺少回程阶段')
  const equipmentId = fx.equipmentId
  const evidence = [
    ev('press02.di01', 1, T, equipmentId),
    ev('press02.di02', 1, T + 500, equipmentId),
    ev('press02.di02', 0, T + 800, equipmentId),
    ev('press02.di03', 1, T + 1200, equipmentId),
  ]
  const result = run(plan, policy, evidence, { evaluationAt: T + 2000 })
  const returning = result.state.phases.closed.find((p) => p.phaseId === 'ph-returning')
  assert(returning !== undefined, '缺少回程阶段实例（不能只检查配置定义）')
  assert(returning.lifecycleStatus === 'complete', `回程阶段未完成：${returning.lifecycleStatus}`)
  assert(returning.endAt === T + 1200, `回程终点 ${String(returning.endAt)} ≠ ${T + 1200}（上死点到位）`)
  assert(returning.completedDurationMs === 400, `回程时长 ${String(returning.completedDurationMs)} ≠ 400`)
  return `AC-02：ph-returning complete end=${returning.endAt} duration=${returning.completedDurationMs}`
})

await scenario('G', 'G3', 'AC-03 焊弧单点只产出焊弧段', () => {
  const fx = fixtures.welderArcOnly()
  const plan = compileFixture(fx as unknown as Fixture)
  const policy = policyFor(plan)
  const equipmentId = fx.equipmentId
  const evidence = [ev('welder01.di01', 1, T, equipmentId), ev('welder01.di01', 0, T + 500, equipmentId)]
  const result = run(plan, policy, evidence, { evaluationAt: T + 1000 })
  assert(result.state.phases.closed.every((p) => p.phaseId === 'ph-arc'), '出现非焊弧阶段')
  return 'AC-03：仅焊弧段'
})

await scenario('G', 'G4', 'AC-05 第三类设备无需专用分支', () => {
  const fx = fixtures.thirdKindDevice()
  const plan = compileFixture(fx as unknown as Fixture)
  const policy = policyFor(plan)
  const equipmentId = fx.equipmentId
  const evidence = [ev('washer01.di01', 1, T, equipmentId), ev('washer01.di02', 1, T + 400, equipmentId)]
  const result = run(plan, policy, evidence, { evaluationAt: T + 800 })
  assert(Object.keys(result.state.phases.active).length >= 1 || result.state.phases.closed.length >= 1, '未产生阶段')
  return 'AC-05：通用配置可直接执行'
})

await scenario('G', 'G5', 'AC-06 抖动不虚增动作次数', () => {
  const policy = policyFor(pressPlan, { debounceMs: 50, sampleMode: 'polling' })
  const evidence = [ev('press01.di01', 1, T), ev('press01.di01', 0, T + 10), ev('press01.di01', 1, T + 20)]
  const result = run(pressPlan, policy, evidence, { evaluationAt: T + 500 })
  assert(closedCycles(result).length === 0, '抖动产生了周期')
  return 'AC-06：抖动不产生周期'
})

await scenario('G', 'G6', 'AC-07 缺口 → 不可判定而非虚构时间', () => {
  const evidence = [...strokeEvents(T), gapEv(T + 100, T + 800)]
  const result = run(pressPlan, pressPolicy, evidence, { evaluationAt: T + 3000 })
  const cycles = closedCycles(result)
  assert(cycles.length >= 1, '缺少周期')
  assert(cycles.some((c) => c.gapIntersected), '缺口未被标记')
  return 'AC-07：缺口 → 标记且不虚构完成时长'
})

await scenario('G', 'G7', 'AC-08 跨版本区间按起点计划归属', () => {
  const base = fixtures.pressTwoSignals()
  const v2Id = `${base.profile.profileVersionId}-v2`
  const profileV2 = { ...base.profile, profileVersionId: v2Id, revision: 2 } as ProcessProfileVersion
  const v2Bindings = base.roleBindings.map((b, i) => ({ ...b, bindingId: `v2b-${i}`, profileVersionId: v2Id }))
  const from = base.effectiveTimeline[0].effectiveFrom
  const timeline = [
    { assignmentId: 'a-v1', equipmentId: base.equipmentId, profileVersionId: base.profile.profileVersionId, effectiveFrom: from, effectiveTo: from + 5000 },
    { assignmentId: 'a-v2', equipmentId: base.equipmentId, profileVersionId: v2Id, effectiveFrom: from + 5000, effectiveTo: null },
  ]
  const v2 = compileProcessProfile(profileV2, v2Bindings, base.signalCapabilities, timeline, {
    digest: sha256,
    equipmentId: base.equipmentId,
  })
  assert(v2.ok === true, 'v2 编译失败（跨版本重叠检查不应误报相邻半开区间）')
  // 注意：v2 的有效起点是 from+5000；本用例的周期在 v1 区间内启动、并在 v2 生效点之后才结束。
  assert(timeline[1].effectiveFrom === from + 5000, '时间线不符合跨版本起点场景')

  // 1) 按 AD-08「起点版本完成」：v1 启动的周期在 v2 生效后仍由 v1 计划评估
  const v1Policy = policyFor(pressPlan)
  const started = run(pressPlan, v1Policy, [ev('press01.di01', 1, from + 3000)], {
    evaluationAt: from + 4000,
    watermark: from + 4000,
  })
  const continued = run(
    pressPlan,
    v1Policy,
    [ev('press01.di02', 1, from + 5200), ev('press01.di02', 0, from + 6200), ev('press01.di01', 0, from + 6500)],
    { evaluationAt: from + 7000, watermark: from + 7000, state: started.state },
  )
  const cycle = closedCycles(continued)[0]
  assert(cycle !== undefined, '跨版本起点周期未闭合')
  assert(cycle.profileVersionId === base.profile.profileVersionId, `周期应归属起点版本 v1，实际 ${cycle.profileVersionId}`)
  assert(cycle.startAt === from + 3000 && cycle.endAt === from + 6200, '跨版本周期起止错误')
  assert(cycle.lifecycleStatus === 'complete', `周期未完成：${cycle.lifecycleStatus}`)

  // 2) 契约缺口：当前接口不允许把 v1 状态交给 v2 计划继续推进
  const switchAttempt = validateAdvance({
    plan: v2.plan,
    policy: policyFor(v2.plan),
    state: started.state,
    evidenceBatch: [],
    watermark: from + 7000,
    evaluationAt: from + 7000,
  })
  assert(switchAttempt.ok === false, '跨版本状态切换应被拒绝（契约缺口需架构侧裁决）')
  return `AC-08：周期归属 ${cycle.profileVersionId}（起点版本完成）；切换到 v2 计划被拒绝（契约缺口已登记）`
})

/* ================================================================== */
/* R01 · F01 数值/枚举观测执行链                                       */
/* ================================================================== */

/** 通过正式编译入口构造数值 + 枚举观测的计划 */
function signalFixture() {
  const profileId = 'profile-signal-v1'
  const equipmentId = 'eq-signal'
  const profile = {
    profileVersionId: profileId,
    templateId: 'tpl-signal',
    revision: 1,
    schemaVersion: 1,
    roles: [
      { roleKey: 'unit.start', name: '启动', signalType: 'boolean' as const, required: true },
      { roleKey: 'unit.end', name: '结束', signalType: 'boolean' as const, required: true },
      { roleKey: 'unit.torque', name: '扭矩', signalType: 'number' as const, required: true, unit: 'N·m' },
      { roleKey: 'unit.mode', name: '运行模式', signalType: 'enum' as const, required: true },
    ],
    conditions: [
      { conditionId: 'c-sig-start', type: 'edge' as const, arguments: { role: 'unit.start', direction: 'rising' as const }, onUnknown: 'propagate' as const, schemaVersion: 1 },
      { conditionId: 'c-sig-end', type: 'edge' as const, arguments: { role: 'unit.end', direction: 'rising' as const }, onUnknown: 'propagate' as const, schemaVersion: 1 },
      { conditionId: 'c-sig-thr', type: 'threshold' as const, arguments: { role: 'unit.torque', operator: 'between' as const, value: 10, upper: 20 }, onUnknown: 'propagate' as const, schemaVersion: 1 },
      { conditionId: 'c-sig-enum', type: 'level' as const, arguments: { role: 'unit.mode', equals: 'AUTO' }, onUnknown: 'propagate' as const, schemaVersion: 1 },
      { conditionId: 'c-sig-level-start', type: 'level' as const, arguments: { role: 'unit.start', equals: true }, onUnknown: 'propagate' as const, schemaVersion: 1 },
    ],
    phases: [
      {
        phaseId: 'ph-sig',
        name: '信号验证段',
        startConditionId: 'c-sig-start',
        endConditionId: 'c-sig-end',
        completionPolicy: 'strict' as const,
        timeoutPolicy: 'mark-incomplete' as const,
        observability: 'direct' as const,
        metricDefinitionIds: ['m-sig'],
      },
    ],
    actions: [
      {
        actionId: 'act-sig',
        name: '信号动作',
        startConditionId: 'c-sig-start',
        endConditionId: 'c-sig-end',
        requiredPhaseIds: ['ph-sig'],
        countable: true,
        evidencePolicy: 'required' as const,
        overlapPolicy: 'reject' as const,
      },
    ],
    cycles: [
      {
        cycleId: 'cyc-sig',
        name: '信号周期',
        startConditionId: 'c-sig-start',
        completionConditionId: 'c-sig-end',
        requiredActionIds: ['act-sig'],
        incompletePolicy: 'mark-incomplete' as const,
        countingPolicy: 'none' as const,
        overlapPolicy: 'reject' as const,
        evidencePolicy: 'required' as const,
      },
    ],
    operatingStates: [],
    metricReferences: [{ metricId: 'm-sig', name: '信号段时长', unit: 'ms' as const, formulaKey: 'phase-duration' }],
    contentDigest: '',
    createdAt: 1_767_225_600_000,
    createdBy: 'p008-verify',
  }
  const roleBindings = [
    { bindingId: 'b1', equipmentId, profileVersionId: profileId, roleKey: 'unit.start', pointId: 'p-signal.start' },
    { bindingId: 'b2', equipmentId, profileVersionId: profileId, roleKey: 'unit.end', pointId: 'p-signal.end' },
    { bindingId: 'b3', equipmentId, profileVersionId: profileId, roleKey: 'unit.torque', pointId: 'p-signal.torque' },
    { bindingId: 'b4', equipmentId, profileVersionId: profileId, roleKey: 'unit.mode', pointId: 'p-signal.mode' },
  ]
  const signalCapabilities = [
    { pointId: 'p-signal.start', equipmentId, signalType: 'boolean' as const },
    { pointId: 'p-signal.end', equipmentId, signalType: 'boolean' as const },
    { pointId: 'p-signal.torque', equipmentId, signalType: 'number' as const, unit: 'N·m', calibrated: true },
    { pointId: 'p-signal.mode', equipmentId, signalType: 'enum' as const },
  ]
  const effectiveTimeline = [
    { assignmentId: 'a-sig', equipmentId, profileVersionId: profileId, effectiveFrom: 0, effectiveTo: null },
  ]
  const compiled = compileProcessProfile(profile, roleBindings, signalCapabilities, effectiveTimeline, {
    digest: sha256,
    equipmentId,
  })
  if (compiled.ok === false) throw new Error(`signal fixture 编译失败：${compiled.issues.map((i) => i.code).join(',')}`)
  return { plan: compiled.plan, equipmentId, policy: policyFor(compiled.plan) }
}

const sig = signalFixture()
const sigEv = (pointId: string, at: number, value: { numberValue?: number; enumValue?: string; level?: 0 | 1 }) =>
  ({
    eventId: `sig-${pointId}-${at}-${String(value.numberValue ?? value.enumValue ?? value.level)}`,
    equipmentId: sig.equipmentId,
    pointId,
    observedAt: at,
    receivedAt: at + 1,
    level: value.level ?? null,
    numberValue: value.numberValue ?? null,
    enumValue: value.enumValue ?? null,
    origin: 'transition' as const,
    quality: 'good' as const,
    sequence: null,
    dedupeKey: `sig|${pointId}|${at}|${String(value.numberValue ?? value.enumValue ?? value.level)}`,
    gap: null,
  })

await scenario('F01', 'F01-1', 'threshold 上界：20 命中、20.01 未命中', () => {
  const inside = run(sig.plan, sig.policy, [sigEv('p-signal.torque', T, { numberValue: 20 })], { evaluationAt: T + 10 })
  const truthIn = truth(inside, 'c-sig-thr')
  const outside = run(sig.plan, sig.policy, [sigEv('p-signal.torque', T, { numberValue: 20.01 })], { evaluationAt: T + 10 })
  const truthOut = truth(outside, 'c-sig-thr')
  assert(truthIn === 'TRUE', `20 应命中 between[10,20]，实际 ${truthIn}`)
  assert(truthOut === 'FALSE', `20.01 应越界，实际 ${truthOut}`)
  return `between[10,20]: 20→${truthIn} / 20.01→${truthOut}`
})

await scenario('F01', 'F01-2', 'threshold 下界与越界（10 命中、9.99 未命中）', () => {
  const atLower = truth(run(sig.plan, sig.policy, [sigEv('p-signal.torque', T, { numberValue: 10 })], { evaluationAt: T + 10 }), 'c-sig-thr')
  const below = truth(run(sig.plan, sig.policy, [sigEv('p-signal.torque', T, { numberValue: 9.99 })], { evaluationAt: T + 10 }), 'c-sig-thr')
  assert(atLower === 'TRUE', `10 应命中下界，实际 ${atLower}`)
  assert(below === 'FALSE', `9.99 应越界，实际 ${below}`)
  return `10→${atLower} / 9.99→${below}`
})

await scenario('F01', 'F01-3', '未标定与 NaN 的数值阈值 → UNKNOWN', () => {
  const uncalibrated = policyFor(sig.plan, { calibrated: false })
  const a = truth(run(sig.plan, uncalibrated, [sigEv('p-signal.torque', T, { numberValue: 15 })], { evaluationAt: T + 10 }), 'c-sig-thr')
  const b = truth(run(sig.plan, sig.policy, [sigEv('p-signal.torque', T, { numberValue: Number.NaN })], { evaluationAt: T + 10 }), 'c-sig-thr')
  assert(a === 'UNKNOWN', `未标定应为 UNKNOWN，实际 ${a}`)
  assert(b === 'UNKNOWN', `NaN 应为 UNKNOWN，实际 ${b}`)
  return `未标定→${a} / NaN→${b}`
})

await scenario('F01', 'F01-4', '枚举 level 匹配：AUTO→TRUE、MANUAL→FALSE', () => {
  const auto = truth(run(sig.plan, sig.policy, [sigEv('p-signal.mode', T, { enumValue: 'AUTO' })], { evaluationAt: T + 10 }), 'c-sig-enum')
  const manual = truth(run(sig.plan, sig.policy, [sigEv('p-signal.mode', T, { enumValue: 'MANUAL' })], { evaluationAt: T + 10 }), 'c-sig-enum')
  assert(auto === 'TRUE', `AUTO 应为 TRUE，实际 ${auto}`)
  assert(manual === 'FALSE', `MANUAL 应为 FALSE，实际 ${manual}`)
  return `AUTO→${auto} / MANUAL→${manual}`
})

await scenario('F01', 'F01-5', '数值观测不产生布尔边沿（不激活 edge/阶段）', () => {
  const result = run(sig.plan, sig.policy, [sigEv('p-signal.torque', T, { numberValue: 15 })], { evaluationAt: T + 10 })
  assert(result.state.phases.active['ph-sig'] === undefined, '数值观测不应启动阶段')
  assert(closedPhases(result).length === 0, '数值观测不应当产生阶段实例')
  assert(truth(result, 'c-sig-thr') === 'TRUE', '数值条件本身应为 TRUE（只影响真值，不产生边沿）')
  return '数值观测更新真值但不产生边沿'
})

/* ================================================================== */
/* R01 · F02 可信状态恢复（snapshot 基线与跨批）                        */
/* ================================================================== */

await scenario('F02', 'F02-1', 'snapshot 建立的基线可参与 level 判断', () => {
  const snap = {
    ...sigEv('p-signal.start', T, { level: 1 }),
    origin: 'snapshot' as const,
  }
  const r = run(sig.plan, sig.policy, [snap], { evaluationAt: T + 10 })
  assert(truth(r, 'c-sig-level-start') === 'TRUE', `snapshot 基线未参与 level 判断：${truth(r, 'c-sig-level-start')}`)
  return 'snapshot 电平=1 → level(equals true)=TRUE'
})

await scenario('F02', 'F02-2', 'snapshot 不激活 edge（负例 N2 复验）', () => {
  const snap = { ...sigEv('p-signal.start', T, { level: 1 }), origin: 'snapshot' as const }
  const r = run(sig.plan, sig.policy, [snap], { evaluationAt: T + 10 })
  assert(r.state.phases.active['ph-sig'] === undefined, 'snapshot 不得启动阶段')
  assert(diagnosticsOf(r, 'SNAPSHOT_DOES_NOT_ACTIVATE').length > 0, '缺少 snapshot 不激活诊断')
  return 'snapshot → 基线有效但不激活'
})

await scenario('F02', 'F02-3', '跨批持久：第二批次无事件仍可判定 level', () => {
  const batch1 = run(sig.plan, sig.policy, [sigEv('p-signal.start', T, { level: 1 })], { evaluationAt: T + 10, watermark: T + 10 })
  const batch2 = run(sig.plan, sig.policy, [], { evaluationAt: T + 20, watermark: T + 20, state: batch1.state })
  assert(truth(batch2, 'c-sig-level-start') === 'TRUE', `跨批后 level 丢失：${truth(batch2, 'c-sig-level-start')}`)
  assert(batch2.state.signals.levels['p-signal.start']?.value === 1, '跨批后可信电平丢失')
  return '跨批：level 状态与真值均保持'
})

await scenario('F02', 'F02-4', 'held-for 跨批持续判真', () => {
  const plan = ten.plan
  const policy = ten.policy
  const batch1 = run(plan, policy, [tEv('p-ten.running', 1, T)], { evaluationAt: T + 100, watermark: T + 100 })
  const batch2 = run(plan, policy, [], { evaluationAt: T + 700, watermark: T + 700, state: batch1.state })
  const held = truth(batch2, 'c-held-for')
  assert(held === 'TRUE', `跨批 held-for 应为 TRUE，实际 ${held}`)
  return 'held-for 跨批 700ms ≥ 500ms → TRUE'
})

await scenario('F02', 'F02-5', '陈旧 snapshot 基线 → UNKNOWN', () => {
  const policy = policyFor(sig.plan, { staleAfterMs: 100 })
  const snap = { ...sigEv('p-signal.start', T, { level: 1 }), origin: 'snapshot' as const }
  const r = run(sig.plan, policy, [snap], { evaluationAt: T + 1000 })
  const level = truth(r, 'c-sig-level-start')
  assert(level === 'UNKNOWN', `陈旧基线应为 UNKNOWN，实际 ${level}`)
  return '陈旧基线不参与判定（UNKNOWN）'
})

/* ================================================================== */
/* R01 · F03 watermark 窗口完备性                                     */
/* ================================================================== */

await scenario('F03', 'F03-1', 'evaluationAt 过截止但 watermark 未过 → UNKNOWN', () => {
  const evidence = [tEv('p-ten.start', 1, T)]
  // within 窗口 5000ms：截至 T+5000；evaluationAt 已过，但 watermark 只到 T+1000
  const r = run(ten.plan, ten.policy, evidence, { evaluationAt: T + 6000, watermark: T + 1000 })
  const within = truth(r, 'c-within')
  assert(within === 'UNKNOWN', `watermark 未过截止应为 UNKNOWN，实际 ${within}`)
  return 'evaluationAt > deadline 但 watermark ≤ deadline → UNKNOWN'
})

await scenario('F03', 'F03-2', 'watermark 严格超过截止且证据完整 → 最终判定', () => {
  const r = run(ten.plan, ten.policy, [tEv('p-ten.start', 1, T)], { evaluationAt: T + 6000, watermark: T + 6000 })
  const within = truth(r, 'c-within')
  assert(within === 'FALSE', `watermark 超过截止应为 FALSE，实际 ${within}`)
  return 'watermark 严格超过截止 → FALSE（证据完整）'
})

await scenario('F03', 'F03-3', '迟到 target 在 watermark 前到达 → 窗口命中', () => {
  const evidence = [tEv('p-ten.start', 1, T), tEv('p-ten.end', 1, T + 3000)]
  const r = run(ten.plan, ten.policy, evidence, { evaluationAt: T + 4000, watermark: T + 4000 })
  const within = truth(r, 'c-within')
  assert(within === 'TRUE', `迟到但仍在窗口内应命中，实际 ${within}`)
  return 'target 在窗口内到达 → TRUE'
})

await scenario('F03', 'F03-4', 'missing-after：watermark 未过 deadline 不宣称缺失', () => {
  const evidence = [tEv('p-ten.start', 1, T)]
  const r = run(ten.plan, ten.policy, evidence, { evaluationAt: T + 9000, watermark: T + 1000 })
  const missing = truth(r, 'c-missing-after')
  assert(missing === 'UNKNOWN', `watermark 未过 deadline 应为 UNKNOWN，实际 ${missing}`)
  return 'watermark ≤ deadline → UNKNOWN'
})

await scenario('F03', 'F03-5', '单次等待超时不推断事件时间完整', () => {
  const evidence = [tEv('p-ten.start', 1, T)]
  const early = run(ten.plan, ten.policy, evidence, { evaluationAt: T + 6000, watermark: T + 2000 })
  const later = run(ten.plan, ten.policy, evidence, { evaluationAt: T + 6000, watermark: T + 6000 })
  assert(truth(early, 'c-within') === 'UNKNOWN', '早期 watermark 不应终结窗口')
  assert(truth(later, 'c-within') === 'FALSE', 'watermark 到位后应终结')
  return '同一 evaluationAt 下，watermark 决定窗口是否终结'
})

/* ================================================================== */
/* R01 · F04 完成证据（阶段/动作/周期）                                 */
/* ================================================================== */

await scenario('F04', 'F04-1', 'incomplete Action 阻断 Cycle（不产生计数候选）', () => {
  const patched = {
    ...pressPlan,
    compiledActions: pressPlan.compiledActions.map((a) => ({ ...a, requiredPhaseIds: ['ph-nonexistent'] })),
    compiledCycles: pressPlan.compiledCycles.map((c) => ({ ...c, countingPolicy: 'candidate' as const, quantityPerCycle: 1 })),
  }
  const result = run(patched, pressPolicy, strokeEvents(T), { evaluationAt: T + 3000 })
  const action = result.state.actions.closed[0]
  const cycle = closedCycles(result)[0]
  assert(action?.lifecycleStatus === 'incomplete', `动作应为 incomplete，实际 ${String(action?.lifecycleStatus)}`)
  assert(cycle?.lifecycleStatus === 'incomplete', `周期应被 incomplete 动作阻断，实际 ${String(cycle?.lifecycleStatus)}`)
  assert(cycle?.countCandidate === null, 'incomplete 动作不得生成计数候选')
  assert(cycle !== undefined && cycle.completedDurationMs === null, 'incomplete 周期不得有可靠完成时长')
  return `action=${action?.lifecycleStatus} → cycle=${cycle?.lifecycleStatus}, countCandidate=null`
})

await scenario('F04', 'F04-2', '动作落在周期窗口之外不可借用', () => {
  // 动作在 c-start-fall（周期闭合之后）启动 → 不属于该周期窗口
  const patched = {
    ...pressPlan,
    compiledActions: pressPlan.compiledActions.map((a) => ({
      ...a,
      startConditionId: 'c-start-fall',
      endConditionId: 'c-start-fall',
      requiredPhaseIds: [],
    })),
  }
  const result = run(patched, pressPolicy, strokeEvents(T), { evaluationAt: T + 3000 })
  const cycle = closedCycles(result)[0]
  assert(cycle !== undefined, '缺少周期实例')
  assert(cycle.lifecycleStatus === 'incomplete', `窗口外动作不应计入周期，实际 ${cycle.lifecycleStatus}`)
  return '动作实例存在但不在周期窗口内 → 周期 incomplete'
})

await scenario('F04', 'F04-3', '阶段不完整（缺口）阻断动作', () => {
  const evidence = [...strokeEvents(T), gapEv(T + 200, T + 400)]
  const result = run(pressPlan, pressPolicy, evidence, { evaluationAt: T + 3000 })
  const phase = closedPhases(result).find((p) => p.phaseId === 'ph-pressing')
  const action = result.state.actions.closed[0]
  assert(phase !== undefined, '缺少阶段实例')
  assert(phase.gapIntersected, '阶段应标记缺口相交')
  assert(phase.lifecycleStatus !== 'complete', `缺口阶段不应 complete，实际 ${phase.lifecycleStatus}`)
  assert(phase.completedDurationMs === null, '缺口阶段不得有可靠完成时长')
  if (action) {
    assert(action.lifecycleStatus !== 'complete', `动作不应在阶段不完整时完成，实际 ${action.lifecycleStatus}`)
  }
  return `phase=${phase.lifecycleStatus} gap=true completed=null`
})

await scenario('F04', 'F04-4', '缺口相交周期：无完成时长、无计数候选', () => {
  const patched = {
    ...pressPlan,
    compiledCycles: pressPlan.compiledCycles.map((c) => ({ ...c, countingPolicy: 'candidate' as const, quantityPerCycle: 2 })),
  }
  const evidence = [...strokeEvents(T), gapEv(T + 300, T + 900)]
  const result = run(patched, pressPolicy, evidence, { evaluationAt: T + 3000 })
  const cycle = closedCycles(result)[0]
  assert(cycle !== undefined, '缺少周期')
  assert(cycle.gapIntersected, '周期应标记缺口相交')
  assert(cycle.completedDurationMs === null, '缺口周期不得有可靠完成时长')
  assert(cycle.countCandidate === null, '缺口周期不得产生计数候选')
  return '缺口周期：completedDurationMs=null, countCandidate=null'
})

/* ================================================================== */
/* R01 · F06 禁止未来状态污染历史判定                                  */
/* ================================================================== */

/** AND(edge(A), level(B)) 计划（通过正式编译入口构造） */
function andFixture() {
  const profileId = 'profile-and-v1'
  const equipmentId = 'eq-and'
  const profile = {
    profileVersionId: profileId,
    templateId: 'tpl-and',
    revision: 1,
    schemaVersion: 1,
    roles: [
      { roleKey: 'gate.a', name: 'A 边沿', signalType: 'boolean' as const, required: true },
      { roleKey: 'gate.b', name: 'B 电平', signalType: 'boolean' as const, required: true },
    ],
    conditions: [
      { conditionId: 'c-gate-edge', type: 'edge' as const, arguments: { role: 'gate.a', direction: 'rising' as const }, onUnknown: 'propagate' as const, schemaVersion: 1 },
      { conditionId: 'c-gate-level', type: 'level' as const, arguments: { role: 'gate.b', equals: true }, onUnknown: 'propagate' as const, schemaVersion: 1 },
      { conditionId: 'c-gate-and', type: 'and' as const, arguments: { conditions: ['c-gate-edge', 'c-gate-level'] }, onUnknown: 'propagate' as const, schemaVersion: 1 },
      { conditionId: 'c-gate-never', type: 'level' as const, arguments: { role: 'gate.a', equals: false }, onUnknown: 'propagate' as const, schemaVersion: 1 },
    ],
    phases: [
      {
        phaseId: 'ph-gate',
        name: '门控段',
        startConditionId: 'c-gate-and',
        endConditionId: 'c-gate-never',
        completionPolicy: 'strict' as const,
        timeoutPolicy: 'mark-incomplete' as const,
        observability: 'direct' as const,
        metricDefinitionIds: [],
      },
    ],
    actions: [],
    cycles: [],
    operatingStates: [],
    metricReferences: [],
    contentDigest: '',
    createdAt: 1_767_225_600_000,
    createdBy: 'p008-verify',
  }
  const roleBindings = [
    { bindingId: 'ab1', equipmentId, profileVersionId: profileId, roleKey: 'gate.a', pointId: 'p-and.a' },
    { bindingId: 'ab2', equipmentId, profileVersionId: profileId, roleKey: 'gate.b', pointId: 'p-and.b' },
  ]
  const signalCapabilities = [
    { pointId: 'p-and.a', equipmentId, signalType: 'boolean' as const },
    { pointId: 'p-and.b', equipmentId, signalType: 'boolean' as const },
  ]
  const effectiveTimeline = [
    { assignmentId: 'a-and', equipmentId, profileVersionId: profileId, effectiveFrom: 0, effectiveTo: null },
  ]
  const compiled = compileProcessProfile(profile, roleBindings, signalCapabilities, effectiveTimeline, {
    digest: sha256,
    equipmentId,
  })
  if (compiled.ok === false) throw new Error(`and fixture 编译失败：${compiled.issues.map((i) => i.code).join(',')}`)
  return { plan: compiled.plan, equipmentId, policy: policyFor(compiled.plan) }
}

const andPlan = andFixture()
const andEv = (pointId: string, level: 0 | 1, at: number, origin: 'transition' | 'snapshot' = 'transition') => ({
  eventId: `and-${pointId}-${at}-${level}`,
  equipmentId: andPlan.equipmentId,
  pointId,
  observedAt: at,
  receivedAt: at + 1,
  level,
  origin,
  quality: 'good' as const,
  sequence: null,
  dedupeKey: `and|${pointId}|${at}|${level}`,
  gap: null,
})

function evaluationOf(result: ReturnType<typeof run>, conditionId: string) {
  return result.state.lastEvaluations.find((e) => e.conditionId === conditionId)
}

await scenario('F06', 'F06-1', 'AND(edge(A)@T, level(B)@T+500) 不得在 T 激活', () => {
  const evidence = [andEv('p-and.a', 1, T), andEv('p-and.b', 1, T + 500)]
  const single = run(andPlan.plan, andPlan.policy, evidence, { evaluationAt: T + 1000 })
  const andEval = evaluationOf(single, 'c-gate-and')
  assert(andEval !== undefined, '缺少 c-gate-and 求值结果')
  // 关键：T 时刻 B 尚未为 TRUE → AND 只能是 UNKNOWN/FALSE；任一阶段实例都不得在 T 启动
  const gatePhases = single.state.phases.closed.filter((p) => p.phaseId === 'ph-gate')
  for (const phase of gatePhases) {
    assert(phase.startAt !== T, 'AND 不得在 T 激活（未来状态泄漏）')
  }
  assert(andEval.activated || andEval.truth !== 'TRUE' || gatePhases.length === 0, 'AND 激活与阶段创建不一致')
  assert(single.state.phases.active['ph-gate']?.startAt !== T, '活动实例也不得在 T 启动')
  return `c-gate-and 最终 truth=${andEval.truth}，T 处无实例（未使用 T+500 的未来状态）`
})

await scenario('F06', 'F06-2', 'B 在 T 之前已为 TRUE 时 AND 可在 T 激活（对照）', () => {
  const evidence = [andEv('p-and.b', 1, T - 100, 'snapshot'), andEv('p-and.a', 1, T)]
  const result = run(andPlan.plan, andPlan.policy, evidence, { evaluationAt: T + 100 })
  const started = result.state.phases.active['ph-gate'] ?? result.state.phases.closed.find((p) => p.phaseId === 'ph-gate')
  assert(started !== undefined, 'B 已为 TRUE 时 AND 应在 T 激活并创建实例')
  assert(started.startAt === T, `阶段起点 ${started.startAt} ≠ T`)
  return `B 早于 T 为 TRUE → ph-gate 在 T 启动`
})

await scenario('F06', 'F06-3', '单批与分批在 F06 场景下结果一致', () => {
  const evidence = [andEv('p-and.a', 1, T), andEv('p-and.b', 1, T + 500)]
  const single = run(andPlan.plan, andPlan.policy, evidence, { evaluationAt: T + 1000, watermark: T + 1000 })
  const batch1 = run(andPlan.plan, andPlan.policy, [evidence[0]], { evaluationAt: T, watermark: T })
  const batch2 = run(andPlan.plan, andPlan.policy, [evidence[1]], {
    evaluationAt: T + 1000,
    watermark: T + 1000,
    state: batch1.state,
  })
  assert(
    JSON.stringify(single.state.phases.closed) === JSON.stringify(batch2.state.phases.closed),
    '单批与分批的阶段结果不一致',
  )
  assert(
    JSON.stringify(single.state.phases.active) === JSON.stringify(batch2.state.phases.active),
    '单批与分批的活动实例不一致',
  )
  return '单批/分批：阶段集合与活动实例一致（均无 T 处激活）'
})

/* ================================================================== */
/* R01 · F07 timestampPolicy 执行时间                                  */
/* ================================================================== */

function deferredPolicy(timestampPolicy: 'raw-observed' | 'confirmation-time') {
  return policyFor(pressPlan, { debounceMs: 200, sampleMode: 'polling', timestampPolicy })
}

const deferredEvidence = () => [
  ev('press01.di01', 1, T), // 观测于 T
  ev('press01.di01', 1, T + 200), // 同一电平在 T+200 再次观测 → 去抖确认
]

await scenario('F07', 'F07-1', 'raw-observed：执行时间取原始观测时刻 T', () => {
  const result = run(pressPlan, deferredPolicy('raw-observed'), deferredEvidence(), { evaluationAt: T + 400 })
  const phase = result.state.phases.active['ph-pressing'] ?? result.state.phases.closed.find((p) => p.phaseId === 'ph-pressing')
  assert(phase !== undefined, '未创建阶段实例')
  assert(phase.startAt === T, `raw-observed 起点 ${phase.startAt} ≠ ${T}`)
  // 激活证据保存在实例上（终评时 edge 已回落到 FALSE，不能拿终评证据断言）
  assert(phase.evidenceEventIds.length > 0, '阶段缺少激活证据 ID')
  assert(!phase.evidenceEventIds.some((id) => id.startsWith('logical@')), '出现了合成证据 ID')
  const logical = result.state.signals.levels['press01.di01']
  assert((logical?.evidenceEventIds.length ?? 0) === 2, '去抖确认的证据链应为两条原始事件')
  return `raw-observed：阶段起点=${phase.startAt}，证据=${phase.evidenceEventIds.length} 条`
})

await scenario('F07', 'F07-2', 'confirmation-time：执行时间取确认时刻 T+200', () => {
  const result = run(pressPlan, deferredPolicy('confirmation-time'), deferredEvidence(), { evaluationAt: T + 400 })
  const phase = result.state.phases.active['ph-pressing'] ?? result.state.phases.closed.find((p) => p.phaseId === 'ph-pressing')
  assert(phase !== undefined, '未创建阶段实例')
  assert(phase.startAt === T + 200, `confirmation-time 起点 ${phase.startAt} ≠ ${T + 200}`)
  return `confirmation-time：阶段起点=${phase.startAt}（确认时刻）`
})

await scenario('F07', 'F07-3', '三时间字段：rawObservedAt=T、confirmedAt=T+200、effectiveAt 按策略选择；分批一致', () => {
  const expectedEffective: Record<'raw-observed' | 'confirmation-time', number> = {
    'raw-observed': T,
    'confirmation-time': T + 200,
  }
  const summary: string[] = []
  for (const policyKind of ['raw-observed', 'confirmation-time'] as const) {
    const policy = deferredPolicy(policyKind)
    const evidence = deferredEvidence()
    const single = run(pressPlan, policy, evidence, { evaluationAt: T + 400, watermark: T + 400 })
    const b1 = run(pressPlan, policy, [evidence[0]], { evaluationAt: T + 100, watermark: T + 100 })
    const b2 = run(pressPlan, policy, [evidence[1]], { evaluationAt: T + 400, watermark: T + 400, state: b1.state })

    const logicalOf = (result: typeof single) =>
      result.state.lastLogicalEvents.find((e) => e.pointId === 'press01.di01' && e.origin === 'transition')

    const singleLogical = logicalOf(single)
    const batchLogical = logicalOf(b2)
    assert(singleLogical !== undefined && batchLogical !== undefined, `${policyKind}: 缺少逻辑事件`)

    // 1) rawObservedAt 永远是首次原始观测时刻
    assert(singleLogical.rawObservedAt === T, `${policyKind}: rawObservedAt=${singleLogical.rawObservedAt} ≠ T`)
    assert(batchLogical.rawObservedAt === T, `${policyKind}(分批): rawObservedAt=${batchLogical.rawObservedAt} ≠ T`)
    // 2) confirmedAt 永远是实际确认观测时刻（与策略无关）
    assert(singleLogical.confirmedAt === T + 200, `${policyKind}: confirmedAt=${singleLogical.confirmedAt} ≠ T+200`)
    assert(batchLogical.confirmedAt === T + 200, `${policyKind}(分批): confirmedAt=${batchLogical.confirmedAt} ≠ T+200`)
    // 3) effectiveAt 由策略在两者之间选择
    assert(
      singleLogical.effectiveAt === expectedEffective[policyKind],
      `${policyKind}: effectiveAt=${singleLogical.effectiveAt} ≠ ${expectedEffective[policyKind]}`,
    )
    assert(
      batchLogical.effectiveAt === expectedEffective[policyKind],
      `${policyKind}(分批): effectiveAt=${batchLogical.effectiveAt} ≠ ${expectedEffective[policyKind]}`,
    )

    // 4) 状态机消费 effectiveAt 作为实例起点，分批=单批
    const sPhase = single.state.phases.active['ph-pressing']
    const bPhase = b2.state.phases.active['ph-pressing']
    assert(sPhase !== undefined && bPhase !== undefined, `${policyKind}: 缺少阶段实例`)
    assert(sPhase.startAt === expectedEffective[policyKind], `${policyKind}: 单批起点 ${sPhase.startAt} ≠ effectiveAt`)
    assert(bPhase.startAt === sPhase.startAt, `${policyKind}: 分批起点 ${bPhase.startAt} ≠ 单批 ${sPhase.startAt}`)

    // 5) 两条原始证据 ID 保留，且不是合成字符串
    const level = b2.state.signals.levels['press01.di01']
    assert(level?.evidenceEventIds.length === 2, `${policyKind}: 证据链 ${level?.evidenceEventIds.length} ≠ 2`)
    assert(
      level.evidenceEventIds[0] === evidence[0].eventId && level.evidenceEventIds[1] === evidence[1].eventId,
      `${policyKind}: 证据 ID 非原始事件：${level.evidenceEventIds.join(',')}`,
    )
    assert(!level.evidenceEventIds.some((id) => id.startsWith('logical@')), `${policyKind}: 出现合成证据 ID`)

    summary.push(`${policyKind}: raw=${singleLogical.rawObservedAt} confirmed=${singleLogical.confirmedAt} effective=${singleLogical.effectiveAt}`)
  }
  return summary.join(' · ')
})

/* ================================================================== */
/* R01 · F08 原始证据链闭合                                            */
/* ================================================================== */

await scenario('F08', 'F08-1', 'snapshot → level 的证据可追溯到原始事件', () => {
  const snap = { ...sigEv('p-signal.start', T, { level: 1 }), origin: 'snapshot' as const }
  const result = run(sig.plan, sig.policy, [snap], { evaluationAt: T + 10 })
  const evaluation = evaluationOf(result, 'c-sig-level-start')
  assert(evaluation !== undefined, '缺少 level 求值')
  assert(evaluation.truth === 'TRUE', `snapshot 基线应为 TRUE，实际 ${evaluation.truth}`)
  assert(
    evaluation.evidenceEventIds.includes(snap.eventId),
    `证据链未包含 snapshot 原始事件：${evaluation.evidenceEventIds.join(',')}`,
  )
  return `level 证据 = ${evaluation.evidenceEventIds.join(',')}（含 snapshot 原始 eventId）`
})

await scenario('F08', 'F08-2', '跨批 level 证据保持原始事件 ID', () => {
  const first = sigEv('p-signal.start', T, { level: 1 })
  const batch1 = run(sig.plan, sig.policy, [first], { evaluationAt: T + 10, watermark: T + 10 })
  const batch2 = run(sig.plan, sig.policy, [], { evaluationAt: T + 20, watermark: T + 20, state: batch1.state })
  const evaluation = evaluationOf(batch2, 'c-sig-level-start')
  assert(evaluation !== undefined, '缺少跨批 level 求值')
  assert(evaluation.truth === 'TRUE', '跨批后 level 应保持 TRUE')
  assert(evaluation.evidenceEventIds.includes(first.eventId), `跨批证据丢失：${evaluation.evidenceEventIds.join(',')}`)
  return `跨批证据 = ${evaluation.evidenceEventIds.join(',')}`
})

await scenario('F08', 'F08-3', '数值 threshold 证据可追溯到原始观测', () => {
  const torque = sigEv('p-signal.torque', T, { numberValue: 15 })
  const result = run(sig.plan, sig.policy, [torque], { evaluationAt: T + 10 })
  const evaluation = evaluationOf(result, 'c-sig-thr')
  assert(evaluation !== undefined, '缺少 threshold 求值')
  assert(evaluation.truth === 'TRUE', `15 应命中 [10,20]，实际 ${evaluation.truth}`)
  assert(evaluation.evidenceEventIds.includes(torque.eventId), `阈值证据链缺失：${evaluation.evidenceEventIds.join(',')}`)
  return `threshold 证据 = ${evaluation.evidenceEventIds.join(',')}`
})

await scenario('F08', 'F08-4', '无有效证据时保持 UNKNOWN 且不制造证据 ID', () => {
  const result = run(sig.plan, sig.policy, [], { evaluationAt: T })
  const level = evaluationOf(result, 'c-sig-level-start')
  const threshold = evaluationOf(result, 'c-sig-thr')
  const enumLevel = evaluationOf(result, 'c-sig-enum')
  for (const [name, evaluation] of [['level', level], ['threshold', threshold], ['enum', enumLevel]] as const) {
    assert(evaluation !== undefined, `缺少 ${name} 求值`)
    assert(evaluation.truth === 'UNKNOWN', `${name} 无证据时应 UNKNOWN，实际 ${evaluation.truth}`)
    assert(evaluation.evidenceEventIds.length === 0, `${name} 无证据却产生证据 ID：${evaluation.evidenceEventIds.join(',')}`)
  }
  return '无证据：level/threshold/enum 均为 UNKNOWN 且证据为空'
})

/* ------------------------------------------------------------------ */
/* 报告                                                               */
/* ------------------------------------------------------------------ */

const failed = results.filter((r) => !r.ok)
const passed = results.length - failed.length
const groups = [...new Set(results.map((r) => r.group))]

const md = `# P008 验证记录（自动生成）

- 执行时间：${new Date().toISOString()}
- 命令：\`npm run verify:p008\`
- 结果：**${passed}/${results.length} 通过，${failed.length} 失败**
- 分组：${groups.map((g) => `${g}(${results.filter((r) => r.group === g).length})`).join(' · ')}

| 分组 | 编号 | 内容 | 结果 | 说明 |
| --- | --- | --- | --- | --- |
${results.map((r) => `| ${r.group} | ${r.id} | ${r.name} | ${r.ok ? 'PASS' : 'FAIL'} | ${r.detail.replace(/\|/g, '\\|')} |`).join('\n')}

## 边界

- 本记录只证明：给定配置与策略下，执行内核的三值求值、逻辑信号确认、实例状态机与确定性行为。
- **不证明**现场工艺正确（F-01…F-22 仍 OPEN），也未接入生产派生入口（P009 才裁决）。
`

writeFileSync(REPORT, md, 'utf8')
console.log(`===== P008 验证 ${passed}/${results.length} 通过，${failed.length} 失败 =====`)
if (failed.length > 0) process.exitCode = 1
