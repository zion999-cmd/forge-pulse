/**
 * P007 验证入口：`npm run verify:p007`
 *
 * 覆盖 P007 Proposal §8 的 V01–V26 断言矩阵 + §7 的 AC-01/02/03/04/05/11/12 配置表达验收。
 * 全部为纯函数测试：不连接数据库、不启动服务、不写生产数据。
 */

import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

import {
  compileProcessProfile,
  type CompileResult,
  type DigestProvider,
  type ProcessProfileVersion,
  type RoleBinding,
  type SignalCapability,
  type EquipmentProcessAssignment,
} from '../../../../src/models/process/index'
import * as fixtures from '../../../../src/models/process/fixtures'
import { PROCESS_SCHEMA_VERSION, type ValidationIssue } from '../../../../src/models/process/schema'

const ROOT = resolve(import.meta.dirname, '../../../..')
const REPORT = resolve(ROOT, 'docs/p007-verification.md')

/* ------------------------------------------------------------------ */
/* 摘要适配器（测试侧使用真实 SHA-256；共享模块不依赖 node:crypto）      */
/* ------------------------------------------------------------------ */

const sha256: DigestProvider = {
  sha256Hex: (bytes: Uint8Array) => createHash('sha256').update(Buffer.from(bytes)).digest('hex'),
}

/* ------------------------------------------------------------------ */
/* 断言与结果收集                                                       */
/* ------------------------------------------------------------------ */

const results: { id: string; name: string; ok: boolean; detail: string }[] = []

function record(id: string, name: string, ok: boolean, detail: string): void {
  results.push({ id, name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${id} | ${name}${detail ? ` | ${detail}` : ''}`)
}

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message)
}

async function scenario(id: string, name: string, fn: () => string | Promise<string>): Promise<void> {
  try {
    record(id, name, true, (await fn()) ?? '')
  } catch (err) {
    record(id, name, false, String(err instanceof Error ? err.message : err).slice(0, 400))
  }
}

/* ------------------------------------------------------------------ */
/* 工具                                                               */
/* ------------------------------------------------------------------ */

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value as object)) {
      deepFreeze((value as Record<string, unknown>)[key])
    }
    Object.freeze(value)
  }
  return value
}

const clone = <T>(value: T): T => structuredClone(value)

interface CompileInput {
  profile: ProcessProfileVersion
  roleBindings: readonly RoleBinding[]
  signalCapabilities: readonly SignalCapability[]
  effectiveTimeline: readonly EquipmentProcessAssignment[]
}

/** F02：编译必须锚定目标设备；未显式传入时使用样例设备 */
function compile(input: CompileInput, equipmentId = 'eq-press-01'): CompileResult {
  return compileProcessProfile(input.profile, input.roleBindings, input.signalCapabilities, input.effectiveTimeline, {
    digest: sha256,
    equipmentId,
  })
}

const codesOf = (issues: readonly ValidationIssue[] = []): string[] => issues.map((i) => i.code)
const pathsOf = (issues: readonly ValidationIssue[] = []): string[] => issues.map((i) => i.path)

function expectFail(result: CompileResult, code: string, pathHint?: string): readonly ValidationIssue[] {
  assert(result.ok === false, `期望编译失败，实际成功（code 期望 ${code}）`)
  const codes = codesOf(result.issues)
  assert(codes.includes(code as never), `期望错误码 ${code}，实际 ${codes.join(',') || '(空)'}`)
  if (pathHint !== undefined) {
    assert(
      pathsOf(result.issues).some((p) => p.includes(pathHint)),
      `期望错误定位包含 ${pathHint}，实际 ${pathsOf(result.issues).join(' | ')}`,
    )
  }
  return result.issues
}

function expectOk(result: CompileResult) {
  if (result.ok === false) {
    throw new Error(`期望编译成功，实际失败：${result.issues.map((i) => `${i.code}@${i.path}`).join(' ; ')}`)
  }
  return result
}

/** 提供一份可修改的合法输入（深拷贝，避免污染样例常量） */
function pressInput() {
  const fx = fixtures.pressTwoSignals()
  return {
    profile: clone(fx.profile) as ProcessProfileVersion,
    roleBindings: clone(fx.roleBindings) as RoleBinding[],
    signalCapabilities: clone(fx.signalCapabilities) as SignalCapability[],
    effectiveTimeline: clone(fx.effectiveTimeline) as EquipmentProcessAssignment[],
  }
}

/* ================================================================== */
/* 摘要适配器自检                                                      */
/* ================================================================== */

await scenario('H1', '摘要适配器为真实 SHA-256（已知向量）', () => {
  const digest = sha256.sha256Hex(new TextEncoder().encode('abc'))
  assert(
    digest === 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    `SHA-256("abc") 不匹配：${digest}`,
  )
  return `SHA-256("abc") = ${digest.slice(0, 16)}…`
})

/* ================================================================== */
/* V01–V04 Schema                                                      */
/* ================================================================== */

await scenario('V01', '正常 Profile 编译成功并产出计划', () => {
  const input = pressInput()
  const result = expectOk(compile(input))
  assert(result.plan.compiledPhases.length === 2, `阶段数 ${result.plan.compiledPhases.length} ≠ 2`)
  assert(result.plan.compiledCycles.length === 1, `周期数 ${result.plan.compiledCycles.length} ≠ 1`)
  assert(result.plan.canonicalDigest.length === 64, '摘要长度不是 64 位十六进制')
  return `plan: phases=${result.plan.compiledPhases.length} cycles=${result.plan.compiledCycles.length} digest=${result.plan.canonicalDigest.slice(0, 12)}…`
})

await scenario('V02', '未知 schemaVersion 被阻断', () => {
  const input = pressInput()
  const bad = { ...input.profile, schemaVersion: 99 } as ProcessProfileVersion
  const result = compile({ ...input, profile: bad })
  expectFail(result, 'PROFILE_SCHEMA_UNSUPPORTED', 'schemaVersion')
  return 'schemaVersion=99 → PROFILE_SCHEMA_UNSUPPORTED'
})

await scenario('V03', '重复 ID 被阻断（roleKey / conditionId / phaseId）', () => {
  const input = pressInput()
  const profile = input.profile as unknown as Record<string, unknown>
  const roles = [...input.profile.roles] as unknown as Record<string, unknown>[]
  roles.push({ ...roles[0] })
  const conditions = [...input.profile.conditions] as unknown as Record<string, unknown>[]
  conditions.push({ ...conditions[0] })
  const phases = [...input.profile.phases] as unknown as Record<string, unknown>[]
  phases.push({ ...phases[0] })
  const result = compile({ ...input, profile: { ...profile, roles, conditions, phases } as unknown as ProcessProfileVersion })
  const issues = expectFail(result, 'PROFILE_DUPLICATE_ID')
  assert(issues.length >= 3, `重复项检出 ${issues.length} < 3`)
  return `重复项检出 ${issues.length} 条 PROFILE_DUPLICATE_ID`
})

await scenario('V04', '非法枚举与缺失字段被阻断', () => {
  const input = pressInput()
  const profile = {
    ...input.profile,
    roles: [{ ...input.profile.roles[0], signalType: 'textbook' }],
  } as unknown as ProcessProfileVersion
  const result = compile({ ...input, profile })
  const issues = expectFail(result, 'PROFILE_FIELD_INVALID')
  assert(issues.some((i) => i.path.includes('signalType')), '未定位到 signalType')
  // 缺失字段：即使绕开 TS 静态类型，运行时校验也必须阻断
  const missing = { ...input.profile } as Record<string, unknown>
  delete missing.createdBy
  const missingResult = compile({ ...input, profile: missing as unknown as ProcessProfileVersion })
  expectFail(missingResult, 'PROFILE_FIELD_INVALID', 'createdBy')
  return '非法枚举 + 缺失 createdBy 均被阻断并定位'
})

/* ================================================================== */
/* V05–V08 条件 AST                                                    */
/* ================================================================== */

await scenario('V05', 'M1 十类条件全部被接受', () => {
  const fx = fixtures.allTenConditionTypes()
  const result = expectOk(
    compile(
      {
        profile: clone(fx.profile),
        roleBindings: clone(fx.roleBindings),
        signalCapabilities: clone(fx.signalCapabilities),
        effectiveTimeline: clone(fx.effectiveTimeline),
      },
      fx.equipmentId,
    ),
  )
  const types = new Set(result.plan.compiledConditions.map((c) => c.type))
  const expected = [
    'edge',
    'level',
    'threshold',
    'and',
    'or',
    'not',
    'held-for',
    'within',
    'sequence',
    'missing-after',
  ]
  for (const type of expected) assert(types.has(type as never), `缺少条件类型 ${type}`)
  return `条件 ${result.plan.compiledConditions.length} 个，覆盖 ${types.size} 类算子`
})

await scenario('V06', '条件参数非法被阻断（held-for 时长 / threshold between）', () => {
  const input = pressInput()
  const conditions = input.profile.conditions.map((c) =>
    c.conditionId === 'c-start-rise'
      ? ({
          conditionId: 'c-held',
          type: 'held-for',
          arguments: { condition: 'c-start-rise', durationMs: 0 },
          onUnknown: 'propagate',
          schemaVersion: PROCESS_SCHEMA_VERSION,
        } as never)
      : c,
  )
  const result = compile({ ...input, profile: { ...input.profile, conditions } as ProcessProfileVersion })
  expectFail(result, 'CONDITION_ARGUMENT_INVALID', 'durationMs')

  const input2 = pressInput()
  const conditions2 = input2.profile.conditions.map((c) =>
    c.conditionId === 'c-start-rise'
      ? ({
          conditionId: 'c-start-rise',
          type: 'threshold',
          arguments: { role: 'press.start', operator: 'between', value: 10 },
          onUnknown: 'propagate',
          schemaVersion: PROCESS_SCHEMA_VERSION,
        } as never)
      : c,
  )
  const result2 = compile({ ...input2, profile: { ...input2.profile, conditions: conditions2 } as ProcessProfileVersion })
  expectFail(result2, 'CONDITION_ARGUMENT_INVALID', 'upper')
  return 'durationMs=0 与 between 缺 upper 均返回 CONDITION_ARGUMENT_INVALID'
})

await scenario('V07', '条件引用不存在被阻断', () => {
  const input = pressInput()
  const conditions = input.profile.conditions.map((c) =>
    c.conditionId === 'c-start-fall'
      ? ({ ...c, arguments: { role: 'press.start', direction: 'rising' }, onUnknown: 'propagate' } as never)
      : c,
  )
  void conditions
  const profile = {
    ...input.profile,
    conditions: input.profile.conditions.map((c) =>
      c.conditionId === 'c-bottom-rise'
        ? ({
            conditionId: 'c-bottom-rise',
            type: 'not',
            arguments: { condition: 'c-missing' },
            onUnknown: 'propagate',
            schemaVersion: PROCESS_SCHEMA_VERSION,
          } as never)
        : c,
    ),
  } as ProcessProfileVersion
  const result = compile({ ...input, profile })
  const issues = expectFail(result, 'CONDITION_REFERENCE_MISSING')
  const issue = issues.find((i) => i.code === 'CONDITION_REFERENCE_MISSING')
  assert(issue !== undefined, '未返回 CONDITION_REFERENCE_MISSING')
  assert(issue.relatedIds?.includes('c-missing') === true, `引用证据缺失：${JSON.stringify(issue.relatedIds)}`)
  assert(issue.path.startsWith('conditions['), `错误定位不在条件集合：${issue.path}`)
  return `not → c-missing：${issue.code} @ ${issue.path}（relatedIds=${(issue.relatedIds ?? []).join(',')}）`
})

await scenario('V08', '条件 DAG 环被检测', () => {
  const input = pressInput()
  const profile = {
    ...input.profile,
    conditions: [
      { conditionId: 'c-a', type: 'and', arguments: { conditions: ['c-b', 'c-b2'] }, onUnknown: 'propagate', schemaVersion: PROCESS_SCHEMA_VERSION },
      { conditionId: 'c-b', type: 'or', arguments: { conditions: ['c-a', 'c-b2'] }, onUnknown: 'propagate', schemaVersion: PROCESS_SCHEMA_VERSION },
      { conditionId: 'c-b2', type: 'edge', arguments: { role: 'press.start', direction: 'rising' }, onUnknown: 'propagate', schemaVersion: PROCESS_SCHEMA_VERSION },
    ],
  } as unknown as ProcessProfileVersion
  const result = compile({ ...input, profile })
  const issues = expectFail(result, 'CONDITION_CYCLE_DETECTED')
  const cycleIssue = issues.find((i) => i.code === 'CONDITION_CYCLE_DETECTED')
  assert(cycleIssue?.relatedIds?.includes('c-a'), '环证据未包含参与条件')
  return `环被检出：${cycleIssue?.message ?? ''}`.slice(0, 80)
})

/* ================================================================== */
/* V09–V12 信号绑定                                                    */
/* ================================================================== */

await scenario('V09', '角色解析到逻辑点位（不含物理通道）', () => {
  const input = pressInput()
  const result = expectOk(compile(input))
  const roles = result.plan.resolvedRoles
  assert(roles.length === 2, `解析角色数 ${roles.length} ≠ 2`)
  assert(roles.every((r) => r.pointId.startsWith('press01.')), '解析结果缺少 pointId')
  const serialized = JSON.stringify(roles)
  assert(!serialized.includes('registerType') && !serialized.includes('address'), '编译结果不应包含物理通道地址')
  return roles.map((r) => `${r.roleKey}→${r.pointId}`).join(', ')
})

await scenario('V10', '必需角色缺少绑定被阻断', () => {
  const input = pressInput()
  const roleBindings = input.roleBindings.filter((b) => b.roleKey !== 'press.bottom')
  const result = compile({ ...input, roleBindings })
  expectFail(result, 'ROLE_BINDING_MISSING', 'press.bottom')
  return '缺少 press.bottom 绑定 → ROLE_BINDING_MISSING'
})

await scenario('V11', '信号类型与单位不匹配被阻断', () => {
  const input = pressInput()
  const typeMismatch = input.signalCapabilities.map((c) =>
    c.pointId === 'press01.di01' ? { ...c, signalType: 'number' as const, unit: 'N' } : c,
  )
  expectFail(compile({ ...input, signalCapabilities: typeMismatch }), 'SIGNAL_TYPE_MISMATCH', 'press.start')

  const numeric = pressInput()
  const numericProfile = {
    ...numeric.profile,
    roles: numeric.profile.roles.map((r) => (r.roleKey === 'press.start' ? { ...r, signalType: 'number' as const, unit: 'mm' } : r)),
  } as unknown as ProcessProfileVersion
  const numericCaps = numeric.signalCapabilities.map((c) =>
    c.pointId === 'press01.di01' ? { ...c, signalType: 'number' as const, unit: 'N·m' } : c,
  )
  expectFail(
    compile({ ...numeric, profile: numericProfile, signalCapabilities: numericCaps }),
    'SIGNAL_UNIT_MISMATCH',
    'press.start',
  )
  return '类型不匹配与单位不匹配均被阻断'
})

await scenario('V12', '同一角色绑定冲突被阻断', () => {
  const input = pressInput()
  const roleBindings = [
    ...input.roleBindings,
    {
      bindingId: 'bind-duplicate',
      equipmentId: 'eq-press-01',
      profileVersionId: input.profile.profileVersionId,
      roleKey: 'press.start',
      pointId: 'press01.di01',
    },
  ]
  const result = compile({ ...input, roleBindings })
  const issues = expectFail(result, 'ROLE_BINDING_CONFLICT', 'press.start')
  const issue = issues.find((i) => i.code === 'ROLE_BINDING_CONFLICT')
  assert((issue?.relatedIds?.length ?? 0) === 2, '冲突证据应包含两条绑定 ID')
  return '重复绑定 → ROLE_BINDING_CONFLICT（含两条绑定证据）'
})

/* ================================================================== */
/* V13–V16 工艺定义                                                    */
/* ================================================================== */

await scenario('V13', '阶段引用不存在的条件被阻断', () => {
  const input = pressInput()
  const phases = input.profile.phases.map((p, i) => (i === 0 ? { ...p, startConditionId: 'c-ghost' } : p))
  expectFail(compile({ ...input, profile: { ...input.profile, phases } as ProcessProfileVersion }), 'PROCESS_REFERENCE_MISSING', 'phases[0]')
  return 'phases[0].startConditionId=c-ghost → PROCESS_REFERENCE_MISSING'
})

await scenario('V14', '动作引用不存在的阶段被阻断', () => {
  const input = pressInput()
  const actions = input.profile.actions.map((a) => ({ ...a, requiredPhaseIds: ['ph-ghost'] }))
  expectFail(compile({ ...input, profile: { ...input.profile, actions } as ProcessProfileVersion }), 'PROCESS_REFERENCE_MISSING', 'actions[0]')
  return 'requiredPhaseIds=[ph-ghost] → PROCESS_REFERENCE_MISSING'
})

await scenario('V15', '周期引用不存在的动作被阻断', () => {
  const input = pressInput()
  const cycles = input.profile.cycles.map((c) => ({ ...c, requiredActionIds: ['act-ghost'] }))
  expectFail(compile({ ...input, profile: { ...input.profile, cycles } as ProcessProfileVersion }), 'PROCESS_REFERENCE_MISSING', 'cycles[0]')
  return 'requiredActionIds=[act-ghost] → PROCESS_REFERENCE_MISSING'
})

await scenario('V16', '策略取值与组合非法被阻断', () => {
  const input = pressInput()
  const states = [
    {
      stateKey: 'RUNNING',
      name: '运行',
      entryConditionId: 'c-start-rise',
      exitConditionId: 'c-start-fall',
      priority: 1,
      sourcePolicy: 'whoever-wins',
      unknownPolicy: 'unknown',
      evidenceRequirement: { requiredRoles: ['press.start'] },
    },
  ]
  const withBadState = { ...input.profile, operatingStates: states } as unknown as ProcessProfileVersion
  // 枚举取值非法由结构校验拦截（F01 后结构校验更严格）
  expectFail(compile({ ...input, profile: withBadState }), 'PROFILE_FIELD_INVALID', 'operatingStates[0].sourcePolicy')

  const withBadCounting = {
    ...input.profile,
    cycles: [{ ...(input.profile.cycles[0] as object), countingPolicy: 'none', quantityPerCycle: 2 }],
  } as unknown as ProcessProfileVersion
  expectFail(compile({ ...input, profile: withBadCounting }), 'PROCESS_POLICY_INVALID', 'quantityPerCycle')
  return '非法 sourcePolicy 与 countingPolicy=none+quantityPerCycle 均被阻断'
})

/* ================================================================== */
/* V17–V19 时间版本                                                    */
/* ================================================================== */

await scenario('V17', '半开区间相邻不重叠可编译', () => {
  const input = pressInput()
  const from = input.effectiveTimeline[0].effectiveFrom
  const effectiveTimeline: EquipmentProcessAssignment[] = [
    { ...input.effectiveTimeline[0], assignmentId: 'a-1', effectiveFrom: from, effectiveTo: from + 1000 },
    { ...input.effectiveTimeline[0], assignmentId: 'a-2', effectiveFrom: from + 1000, effectiveTo: null },
  ]
  const result = expectOk(compile({ ...input, effectiveTimeline }))
  assert(result.plan.effectiveTimeline.length === 2, '时间线条目数不符')
  return '[from,from+1000) 与 [from+1000,∞) 相邻合法'
})

await scenario('V18', '无效区间被阻断', () => {
  const input = pressInput()
  const from = input.effectiveTimeline[0].effectiveFrom
  const effectiveTimeline: EquipmentProcessAssignment[] = [
    { ...input.effectiveTimeline[0], effectiveFrom: from, effectiveTo: from },
  ]
  expectFail(compile({ ...input, effectiveTimeline }), 'EFFECTIVE_INTERVAL_INVALID', 'effectiveTimeline[0]')
  return 'to==from → EFFECTIVE_INTERVAL_INVALID'
})

await scenario('V19', '生效区间重叠被阻断', () => {
  const input = pressInput()
  const from = input.effectiveTimeline[0].effectiveFrom
  const effectiveTimeline: EquipmentProcessAssignment[] = [
    { ...input.effectiveTimeline[0], assignmentId: 'a-1', effectiveFrom: from, effectiveTo: from + 2000 },
    { ...input.effectiveTimeline[0], assignmentId: 'a-2', effectiveFrom: from + 1000, effectiveTo: null },
  ]
  const issues = expectFail(compile({ ...input, effectiveTimeline }), 'EFFECTIVE_INTERVAL_OVERLAP')
  const issue = issues.find((i) => i.code === 'EFFECTIVE_INTERVAL_OVERLAP')
  assert((issue?.relatedIds?.length ?? 0) === 2, '重叠证据应包含两条 assignment')
  return '重叠区间 → EFFECTIVE_INTERVAL_OVERLAP（含两条 assignment 证据）'
})

/* ================================================================== */
/* V20–V22 确定性                                                      */
/* ================================================================== */

await scenario('V20', '相同输入两次编译摘要与计划完全一致', () => {
  const input = pressInput()
  const first = expectOk(compile(input))
  const second = expectOk(compile(input))
  assert(first.plan.canonicalDigest === second.plan.canonicalDigest, '两次编译摘要不一致')
  assert(JSON.stringify(first.plan) === JSON.stringify(second.plan), '两次编译计划 JSON 不一致')
  return `digest=${first.plan.canonicalDigest.slice(0, 16)}…（两次一致）`
})

await scenario('V21', '仅对象键顺序不同不改变摘要', () => {
  const input = pressInput()
  const reordered = Object.fromEntries(Object.entries(input.profile).reverse()) as unknown as ProcessProfileVersion
  const a = expectOk(compile(input))
  const b = expectOk(compile({ ...input, profile: reordered }))
  assert(a.plan.canonicalDigest === b.plan.canonicalDigest, '键顺序影响了摘要')
  return 'profile 键顺序反转后摘要不变'
})

await scenario('V22', '有业务意义的顺序改变会改变摘要（sequence / and 集合语义）', () => {
  const input = pressInput()

  const withSequence = (reversed: boolean): ProcessProfileVersion => {
    const conditions = [
      ...input.profile.conditions,
      {
        conditionId: 'c-seq',
        type: 'sequence',
        arguments: { conditions: reversed ? ['c-bottom-rise', 'c-start-rise'] : ['c-start-rise', 'c-bottom-rise'], windowMs: 5000 },
        onUnknown: 'propagate',
        schemaVersion: PROCESS_SCHEMA_VERSION,
      },
      {
        conditionId: 'c-and',
        type: 'and',
        arguments: { conditions: reversed ? ['c-start-rise', 'c-bottom-rise'] : ['c-bottom-rise', 'c-start-rise'] },
        onUnknown: 'propagate',
        schemaVersion: PROCESS_SCHEMA_VERSION,
      },
    ]
    return { ...input.profile, conditions } as unknown as ProcessProfileVersion
  }

  const normal = expectOk(compile({ ...input, profile: withSequence(false) })).plan.canonicalDigest
  const sequenceReversed = expectOk(compile({ ...input, profile: withSequence(true) })).plan.canonicalDigest
  assert(normal !== sequenceReversed, 'sequence 顺序改变后摘要未变化')

  // and 的操作数是集合：把两侧顺序对调后，sequence 与 and 同时变化 → 需单独隔离 and
  const andOnly = (conditionsOrder: string[]): ProcessProfileVersion =>
    ({
      ...input.profile,
      conditions: [
        ...input.profile.conditions,
        { conditionId: 'c-and', type: 'and', arguments: { conditions: conditionsOrder }, onUnknown: 'propagate', schemaVersion: PROCESS_SCHEMA_VERSION },
      ],
    }) as unknown as ProcessProfileVersion
  const andA = expectOk(compile({ ...input, profile: andOnly(['c-start-rise', 'c-bottom-rise']) })).plan.canonicalDigest
  const andB = expectOk(compile({ ...input, profile: andOnly(['c-bottom-rise', 'c-start-rise']) })).plan.canonicalDigest
  assert(andA === andB, 'and 操作数为集合，顺序变化不应改变摘要')
  return 'sequence 顺序变化→摘要变化；and 操作数顺序变化→摘要不变'
})

/* ================================================================== */
/* V23–V26 设备无关与隔离                                              */
/* ================================================================== */

await scenario('V23', 'AC-05 第三类设备零专用代码编译成功', () => {
  const fx = fixtures.thirdKindDevice()
  const result = expectOk(
    compile(
      {
        profile: clone(fx.profile),
        roleBindings: clone(fx.roleBindings),
        signalCapabilities: clone(fx.signalCapabilities),
        effectiveTimeline: clone(fx.effectiveTimeline),
      },
      fx.equipmentId,
    ),
  )
  const source = readProcessSources()
  const forbidden = ['press', 'welder', "from './derive'", 'EquipmentKind', 'RuleConfig']
  for (const token of forbidden) {
    assert(!source.includes(token), `process 模块出现设备专用/旧引擎引用：${token}`)
  }
  return `第三类设备编译成功：phases=${result.plan.compiledPhases.length} cycles=${result.plan.compiledCycles.length}；process 模块无 press/welder/derive 引用`
})

await scenario('V24', 'AC-11 更换物理点位不改变逻辑角色身份', () => {
  const base = fixtures.pressTwoSignals()
  const swapped = fixtures.pressTwoSignalsAfterModuleSwap()
  const a = expectOk(
    compile({
      profile: clone(base.profile),
      roleBindings: clone(base.roleBindings),
      signalCapabilities: clone(base.signalCapabilities),
      effectiveTimeline: clone(base.effectiveTimeline),
    }),
  )
  const b = expectOk(
    compile({
      profile: clone(swapped.profile),
      roleBindings: clone(swapped.roleBindings),
      signalCapabilities: clone(swapped.signalCapabilities),
      effectiveTimeline: clone(swapped.effectiveTimeline),
    }),
  )
  const keysA = a.plan.resolvedRoles.map((r) => r.roleKey).sort()
  const keysB = b.plan.resolvedRoles.map((r) => r.roleKey).sort()
  assert(keysA.join() === keysB.join(), '角色身份发生变化')
  assert(
    a.plan.resolvedRoles.map((r) => r.pointId).join() !== b.plan.resolvedRoles.map((r) => r.pointId).join(),
    '物理点位未变化，AC-11 未真正验证',
  )
  assert(a.plan.canonicalDigest !== b.plan.canonicalDigest, '绑定变化后摘要应改变（摘要包含绑定范围）')
  return `角色身份不变（${keysA.join(',')}），pointId 由 press01.di0x → press01.di1x，摘要随之变化`
})

await scenario('V25', '与旧引擎严格隔离（不引用 derive/RuleConfig，不产出运行时结果）', () => {
  const source = readProcessSources()
  for (const token of ["from '../../models/derive'", 'deriveEquipment', 'computeReplayForEquipment', 'RuleConfig', 'IngestionService']) {
    assert(!source.includes(token), `process 模块引用了旧引擎符号：${token}`)
  }
  const input = pressInput()
  const plan = expectOk(compile(input)).plan
  const keys = Object.keys(plan).sort().join(',')
  const expected = [
    'canonicalDigest',
    'compiledActions',
    'compiledConditions',
    'compiledCycles',
    'compiledOperatingStates',
    'compiledPhases',
    'effectiveTimeline',
    'equipmentId',
    'evaluationOrder',
    'profileVersionId',
    'resolvedRoles',
    'schemaVersion',
    'templateId',
  ]
    .sort()
    .join(',')
  assert(keys === expected, `计划字段与契约不符：${keys}`)
  assert(!('phases' in plan) && !('cycles' in plan), '计划中不得包含运行时阶段/周期结果')
  return '计划仅含编译产物（无 phases/cycles 实例），模块无旧引擎导入'
})

await scenario('V26', '纯函数：输入不被修改、无隐藏状态、不触达外部系统', () => {
  const input = pressInput()
  const before = JSON.stringify(input)
  deepFreeze(input)
  const first = expectOk(compile(input))
  const second = expectOk(compile(input))
  const after = JSON.stringify(input)
  assert(before === after, '编译过程修改了输入')
  assert(first.plan.canonicalDigest === second.plan.canonicalDigest, '冻结输入后两次编译结果不同')

  const source = readProcessSources()
  for (const token of ['node:fs', 'node:crypto', 'fetch(', 'process.env', 'Date.now(', 'Math.random(']) {
    assert(!source.includes(token), `process 模块出现非纯函数依赖：${token}`)
  }
  return '输入冻结且未被修改；两次编译一致；模块无 fs/crypto/fetch/env/Date.now/random'
})

/* ================================================================== */
/* R01 · F01 完整运行时结构校验（负向反例）                              */
/* ================================================================== */

await scenario('F01-1', '缺少 requiredPhaseIds / requiredActionIds 被结构化阻断', () => {
  const input = pressInput()
  const actions = [{ ...(input.profile.actions[0] as unknown as Record<string, unknown>) }]
  delete actions[0].requiredPhaseIds
  const missingPhaseRefs = compile({ ...input, profile: { ...input.profile, actions } as unknown as ProcessProfileVersion })
  expectFail(missingPhaseRefs, 'PROFILE_FIELD_INVALID', 'actions[0].requiredPhaseIds')

  const cycles = [{ ...(input.profile.cycles[0] as unknown as Record<string, unknown>) }]
  delete cycles[0].requiredActionIds
  const missingActionRefs = compile({ ...input, profile: { ...input.profile, cycles } as unknown as ProcessProfileVersion })
  expectFail(missingActionRefs, 'PROFILE_FIELD_INVALID', 'cycles[0].requiredActionIds')
  return '缺少 requiredPhaseIds / requiredActionIds → PROFILE_FIELD_INVALID（定位到字段）'
})

await scenario('F01-2', 'metricDefinitionIds / requiredRoles 元素类型错误被阻断', () => {
  const input = pressInput()

  // metricDefinitionIds 元素非字符串
  const phases = input.profile.phases.map((phase, index) =>
    index === 0 ? ({ ...phase, metricDefinitionIds: ['m-stroke', 42] } as unknown as typeof phase) : phase,
  )
  expectFail(
    compile({ ...input, profile: { ...input.profile, phases } as ProcessProfileVersion }),
    'PROFILE_FIELD_INVALID',
    'phases[0].metricDefinitionIds',
  )

  // metricDefinitionIds 不是数组
  const phases2 = input.profile.phases.map((phase, index) =>
    index === 0 ? ({ ...phase, metricDefinitionIds: 'm-stroke' } as unknown as typeof phase) : phase,
  )
  expectFail(
    compile({ ...input, profile: { ...input.profile, phases: phases2 } as ProcessProfileVersion }),
    'PROFILE_FIELD_INVALID',
    'phases[0].metricDefinitionIds',
  )

  // 运行状态 requiredRoles 不是字符串数组
  const states = [
    {
      stateKey: 'RUNNING',
      name: '运行',
      entryConditionId: 'c-start-rise',
      exitConditionId: 'c-start-fall',
      priority: 1,
      sourcePolicy: 'prefer-confirmed',
      unknownPolicy: 'unknown',
      evidenceRequirement: { requiredRoles: 'press.start' },
    },
  ]
  expectFail(
    compile({ ...input, profile: { ...input.profile, operatingStates: states } as unknown as ProcessProfileVersion }),
    'PROFILE_FIELD_INVALID',
    'operatingStates[0].evidenceRequirement.requiredRoles',
  )
  return 'metricDefinitionIds / requiredRoles 的类型错误均被阻断（元素类型 + 数组类型）'
})

await scenario('F01-3', '非法时间线 / 绑定 / 能力结构不抛异常且返回结构化错误', () => {
  const input = pressInput()

  // 时间线不是数组
  const notArray = compile({ ...input, effectiveTimeline: 'nope' as unknown as EquipmentProcessAssignment[] })
  assert(notArray.ok === false, '时间线非数组应失败')
  expectFail(notArray, 'PROFILE_FIELD_INVALID', 'effectiveTimeline')

  // 时间线元素缺 equipmentId、effectiveFrom 非数值
  const badRows = compile({
    ...input,
    effectiveTimeline: [{ assignmentId: 'a1', profileVersionId: input.profile.profileVersionId, effectiveFrom: 'x' }] as unknown as EquipmentProcessAssignment[],
  })
  assert(badRows.ok === false, '时间线字段非法应失败')
  expectFail(badRows, 'PROFILE_FIELD_INVALID', 'effectiveTimeline[0]')

  // 绑定元素非对象
  const badBindings = compile({ ...input, roleBindings: [null as unknown as RoleBinding] })
  expectFail(badBindings, 'PROFILE_FIELD_INVALID', 'roleBindings[0]')

  // 信号能力缺 signalType
  const badCaps = compile({
    ...input,
    signalCapabilities: [{ pointId: 'press01.di01', equipmentId: 'eq-press-01' }] as unknown as SignalCapability[],
  })
  expectFail(badCaps, 'PROFILE_FIELD_INVALID', 'signalCapabilities[0].signalType')

  return '时间线/绑定/能力三类非法结构均返回 ok:false + PROFILE_FIELD_INVALID（无异常抛出）'
})

await scenario('F01-4', '恶意/残缺输入不抛异常（null 元素、非对象、缺失 ID）', () => {
  const input = pressInput()
  const cases: { name: string; result: CompileResult }[] = [
    { name: 'conditions 含 null', result: compile({ ...input, profile: { ...input.profile, conditions: [null] } as unknown as ProcessProfileVersion }) },
    { name: 'phases 含数字', result: compile({ ...input, profile: { ...input.profile, phases: [7] } as unknown as ProcessProfileVersion }) },
    { name: 'actions 缺 actionId', result: compile({ ...input, profile: { ...input.profile, actions: [{ name: 'x' }] } as unknown as ProcessProfileVersion }) },
    { name: 'profile 为 null', result: compile({ ...input, profile: null as unknown as ProcessProfileVersion }) },
    { name: 'profile 为字符串', result: compile({ ...input, profile: 'nope' as unknown as ProcessProfileVersion }) },
  ]
  for (const item of cases) {
    assert(item.result.ok === false, `${item.name} 应失败而不是成功`)
    assert(
      item.result.issues.every((issue) => typeof issue.code === 'string' && typeof issue.path === 'string'),
      `${item.name} 返回了非结构化错误`,
    )
    assert(!('plan' in item.result), `${item.name} 失败结果携带了 plan`)
  }
  return `${cases.length} 类恶意/残缺输入均返回结构化失败（无异常、无部分计划）`
})

/* ================================================================== */
/* R01 · F02 设备实例绑定隔离                                          */
/* ================================================================== */

await scenario('F02-1', '同一 Profile 用于设备 A/B：角色解析互不混合', () => {
  const shared = fixtures.sharedProfileOnTwoDevices()
  const a = expectOk(
    compile(
      {
        profile: clone(shared.profile),
        roleBindings: clone(shared.roleBindings),
        signalCapabilities: clone(shared.signalCapabilities),
        effectiveTimeline: clone(shared.effectiveTimeline),
      },
      shared.equipmentA,
    ),
  )
  const b = expectOk(
    compile(
      {
        profile: clone(shared.profile),
        roleBindings: clone(shared.roleBindings),
        signalCapabilities: clone(shared.signalCapabilities),
        effectiveTimeline: clone(shared.effectiveTimeline),
      },
      shared.equipmentB,
    ),
  )
  assert(a.plan.equipmentId === shared.equipmentA, '计划未记录目标设备 A')
  assert(b.plan.equipmentId === shared.equipmentB, '计划未记录目标设备 B')
  const pointsA = a.plan.resolvedRoles.map((r) => r.pointId)
  const pointsB = b.plan.resolvedRoles.map((r) => r.pointId)
  assert(pointsA.every((p) => p.startsWith('pressA01.')), `设备 A 解析到异设备点位：${pointsA.join(',')}`)
  assert(pointsB.every((p) => p.startsWith('pressB01.')), `设备 B 解析到异设备点位：${pointsB.join(',')}`)
  assert(
    a.plan.resolvedRoles.map((r) => r.roleKey).join() === b.plan.resolvedRoles.map((r) => r.roleKey).join(),
    '同一 Profile 在 A/B 上的角色集合应一致',
  )
  assert(a.plan.canonicalDigest !== b.plan.canonicalDigest, '不同设备摘要应不同')
  return `A→${pointsA.join(',')} / B→${pointsB.join(',')}；摘要不同`
})

await scenario('F02-2', '不同设备同 roleKey 不再误报绑定冲突', () => {
  const shared = fixtures.sharedProfileOnTwoDevices()
  const result = expectOk(
    compile(
      {
        profile: clone(shared.profile),
        roleBindings: clone(shared.roleBindings),
        signalCapabilities: clone(shared.signalCapabilities),
        effectiveTimeline: clone(shared.effectiveTimeline),
      },
      shared.equipmentA,
    ),
  )
  assert(result.plan.resolvedRoles.length === 2, `角色数 ${result.plan.resolvedRoles.length} ≠ 2`)
  return 'A/B 各有同名角色绑定 → 编译 A 时无 ROLE_BINDING_CONFLICT'
})

await scenario('F02-3', '跨设备错绑被识别为点位不属于目标设备', () => {
  const bad = fixtures.crossDeviceMisbinding()
  const result = compile(
    {
      profile: clone(bad.profile),
      roleBindings: clone(bad.roleBindings),
      signalCapabilities: clone(bad.signalCapabilities),
      effectiveTimeline: clone(bad.effectiveTimeline),
    },
    bad.equipmentA,
  )
  const issues = expectFail(result, 'SIGNAL_POINT_NOT_OWNED', 'roles.press.bottom.pointId')
  const issue = issues.find((i) => i.code === 'SIGNAL_POINT_NOT_OWNED')
  assert(issue !== undefined, '未返回 SIGNAL_POINT_NOT_OWNED')
  assert((issue.relatedIds ?? []).includes('pressB01.di02'), '证据未包含被错绑的点位')
  return `跨设备错绑 → ${issue.code}（点位 ${(issue.relatedIds ?? []).join(',')}）`
})

await scenario('F02-4', '未指定目标设备或绑定指向不存在点位被阻断', () => {
  const input = pressInput()
  const noEquipment = compileProcessProfile(input.profile, input.roleBindings, input.signalCapabilities, input.effectiveTimeline, {
    digest: sha256,
    equipmentId: '',
  })
  expectFail(noEquipment, 'EQUIPMENT_ID_MISSING', 'options.equipmentId')

  const ghostPoint = compile({
    ...input,
    roleBindings: input.roleBindings.map((binding) =>
      binding.roleKey === 'press.bottom' ? { ...binding, pointId: 'press01.di99' } : binding,
    ),
  })
  expectFail(ghostPoint, 'SIGNAL_POINT_NOT_FOUND', 'roles.press.bottom.pointId')
  return '空 equipmentId → EQUIPMENT_ID_MISSING；不存在点位 → SIGNAL_POINT_NOT_FOUND（两种错误可区分）'
})

/* ================================================================== */
/* R01 · F03 严格类型与条件语义                                        */
/* ================================================================== */

await scenario('F03-1', 'edge / threshold 的角色类型受限', () => {
  const input = pressInput()

  // edge 用于 number 角色
  const numericRole = {
    ...input.profile,
    roles: input.profile.roles.map((role) =>
      role.roleKey === 'press.start' ? { ...role, signalType: 'number' as const, unit: 'mm' } : role,
    ),
  } as unknown as ProcessProfileVersion
  const numericCaps = input.signalCapabilities.map((capability) =>
    capability.pointId === 'press01.di01'
      ? { ...capability, signalType: 'number' as const, unit: 'mm', calibrated: true }
      : capability,
  )
  expectFail(
    compile({ ...input, profile: numericRole, signalCapabilities: numericCaps }),
    'SIGNAL_TYPE_MISMATCH',
    'conditions[0].arguments.role',
  )

  // threshold 用于 boolean 角色
  const thresholdOnBoolean = input.profile.conditions.map((condition) =>
    condition.conditionId === 'c-start-rise'
      ? ({
          conditionId: 'c-start-rise',
          type: 'threshold',
          arguments: { role: 'press.start', operator: 'gt', value: 1 },
          onUnknown: 'propagate',
          schemaVersion: PROCESS_SCHEMA_VERSION,
        } as never)
      : condition,
  )
  expectFail(
    compile({ ...input, profile: { ...input.profile, conditions: thresholdOnBoolean } as ProcessProfileVersion }),
    'SIGNAL_TYPE_MISMATCH',
    'conditions[0].arguments.role',
  )
  return 'edge↛number、threshold↛boolean 均返回 SIGNAL_TYPE_MISMATCH'
})

await scenario('F03-2', 'level.equals 与角色类型不一致被阻断（禁止隐式转换）', () => {
  const input = pressInput()
  const conditions = input.profile.conditions.map((condition) =>
    condition.conditionId === 'c-bottom-rise'
      ? ({
          conditionId: 'c-bottom-rise',
          type: 'level',
          arguments: { role: 'press.bottom', equals: 'true' },
          onUnknown: 'propagate',
          schemaVersion: PROCESS_SCHEMA_VERSION,
        } as never)
      : condition,
  )
  const issues = expectFail(
    compile({ ...input, profile: { ...input.profile, conditions } as ProcessProfileVersion }),
    'CONDITION_ARGUMENT_INVALID',
    '.arguments.equals',
  )
  const issue = issues.find((i) => i.code === 'CONDITION_ARGUMENT_INVALID')
  assert(issue !== undefined && /boolean/.test(issue.message), `错误信息未说明类型要求：${issue?.message}`)
  return 'boolean 角色 + equals="true" → CONDITION_ARGUMENT_INVALID（要求 boolean）'
})

await scenario('F03-3', 'threshold 需要已声明单位且点位已标定', () => {
  const input = pressInput()
  const numericProfile = {
    ...input.profile,
    roles: [
      ...input.profile.roles,
      { roleKey: 'press.torque', name: '扭矩', signalType: 'number' as const, required: false, unit: 'N·m' },
    ],
    conditions: [
      ...input.profile.conditions,
      {
        conditionId: 'c-torque',
        type: 'threshold',
        arguments: { role: 'press.torque', operator: 'gt', value: 10 },
        onUnknown: 'propagate',
        schemaVersion: PROCESS_SCHEMA_VERSION,
      },
    ],
  } as unknown as ProcessProfileVersion

  const bindings = [
    ...input.roleBindings,
    {
      bindingId: 'bind-torque',
      equipmentId: 'eq-press-01',
      profileVersionId: input.profile.profileVersionId,
      roleKey: 'press.torque',
      pointId: 'press01.ai01',
    },
  ]

  const uncalibrated = compile({
    ...input,
    profile: numericProfile,
    roleBindings: bindings,
    signalCapabilities: [
      ...input.signalCapabilities,
      { pointId: 'press01.ai01', equipmentId: 'eq-press-01', signalType: 'number', unit: 'N·m', calibrated: false },
    ],
  })
  const issues = expectFail(uncalibrated, 'SIGNAL_UNIT_MISMATCH', 'conditions[4].arguments.role')
  assert(
    issues.some((i) => /标定/.test(i.message)),
    `未提示标定要求：${issues.map((i) => i.message).join(' | ')}`,
  )

  const calibrated = expectOk(
    compile({
      ...input,
      profile: numericProfile,
      roleBindings: bindings,
      signalCapabilities: [
        ...input.signalCapabilities,
        { pointId: 'press01.ai01', equipmentId: 'eq-press-01', signalType: 'number', unit: 'N·m', calibrated: true },
      ],
    }),
  )
  assert(calibrated.plan.compiledConditions.some((c) => c.conditionId === 'c-torque'), '标定后 threshold 未被接受')
  return '未标定 → SIGNAL_UNIT_MISMATCH（含"标定"提示）；已标定 → 编译通过'
})

await scenario('F03-4', '被条件引用的 optional 角色必须有绑定', () => {
  const input = pressInput()
  // 把 press.bottom 改为可选角色，但仍被条件引用
  const profile = {
    ...input.profile,
    roles: input.profile.roles.map((role) => (role.roleKey === 'press.bottom' ? { ...role, required: false } : role)),
  } as unknown as ProcessProfileVersion
  const roleBindings = input.roleBindings.filter((binding) => binding.roleKey !== 'press.bottom')
  const issues = expectFail(compile({ ...input, profile, roleBindings }), 'ROLE_BINDING_MISSING', 'roles.press.bottom')
  const issue = issues.find((i) => i.code === 'ROLE_BINDING_MISSING')
  assert(issue !== undefined && /被条件\/证据实际引用/.test(issue.message), `消息未说明"被引用"：${issue?.message}`)
  return 'optional 角色被条件引用但无绑定 → ROLE_BINDING_MISSING（消息标注引用原因）'
})

/* ================================================================== */
/* R01 · F04 规范化与计划确定性                                        */
/* ================================================================== */

await scenario('F04-1', '定义数组重排不改变计划与摘要', () => {
  const input = pressInput()
  const reordered = {
    ...input.profile,
    roles: [...input.profile.roles].reverse(),
    conditions: [...input.profile.conditions].reverse(),
    phases: [...input.profile.phases].reverse(),
    actions: [...input.profile.actions].reverse(),
    cycles: [...input.profile.cycles].reverse(),
  } as unknown as ProcessProfileVersion

  const before = expectOk(compile(input))
  const after = expectOk(compile({ ...input, profile: reordered }))
  assert(before.plan.canonicalDigest === after.plan.canonicalDigest, '数组重排后摘要变化（应为集合语义）')
  assert(JSON.stringify(before.plan) === JSON.stringify(after.plan), '数组重排后计划不一致')
  return 'roles/conditions/phases/actions/cycles 逆序 → 计划与摘要完全一致'
})

await scenario('F04-2', '条件乱序不改变稳定拓扑序', () => {
  const input = pressInput()
  const withChain = (reverse: boolean): ProcessProfileVersion => {
    const chain = [
      { conditionId: 'c-chain-1', type: 'edge', arguments: { role: 'press.start', direction: 'rising' }, onUnknown: 'propagate', schemaVersion: PROCESS_SCHEMA_VERSION },
      { conditionId: 'c-chain-2', type: 'not', arguments: { condition: 'c-chain-1' }, onUnknown: 'propagate', schemaVersion: PROCESS_SCHEMA_VERSION },
      { conditionId: 'c-chain-3', type: 'held-for', arguments: { condition: 'c-chain-2', durationMs: 100 }, onUnknown: 'propagate', schemaVersion: PROCESS_SCHEMA_VERSION },
    ] as never[]
    const merged = reverse ? [...chain, ...input.profile.conditions] : [...input.profile.conditions, ...chain]
    return { ...input.profile, conditions: merged } as unknown as ProcessProfileVersion
  }
  const forward = expectOk(compile({ ...input, profile: withChain(false) }))
  const backward = expectOk(compile({ ...input, profile: withChain(true) }))
  assert(
    forward.plan.evaluationOrder.join(',') === backward.plan.evaluationOrder.join(','),
    `拓扑序不一致：${forward.plan.evaluationOrder.join(',')} vs ${backward.plan.evaluationOrder.join(',')}`,
  )
  assert(forward.plan.canonicalDigest === backward.plan.canonicalDigest, '乱序导致摘要变化')
  const order = forward.plan.evaluationOrder
  assert(order.indexOf('c-chain-1') < order.indexOf('c-chain-2'), '依赖顺序错误：chain-1 应在 chain-2 之前')
  assert(order.indexOf('c-chain-2') < order.indexOf('c-chain-3'), '依赖顺序错误：chain-2 应在 chain-3 之前')
  return `拓扑序稳定：${order.slice(0, 3).join(' → ')} …（含 ${order.length} 个条件）`
})

await scenario('F04-3', 'sequence 顺序改变与语义变化都必须改变摘要', () => {
  const input = pressInput()
  const withSequence = (order: string[]): ProcessProfileVersion =>
    ({
      ...input.profile,
      conditions: [
        ...input.profile.conditions,
        {
          conditionId: 'c-seq',
          type: 'sequence',
          arguments: { conditions: order, windowMs: 5000 },
          onUnknown: 'propagate',
          schemaVersion: PROCESS_SCHEMA_VERSION,
        },
      ],
    }) as unknown as ProcessProfileVersion

  const a = expectOk(compile({ ...input, profile: withSequence(['c-start-rise', 'c-bottom-rise']) }))
  const b = expectOk(compile({ ...input, profile: withSequence(['c-bottom-rise', 'c-start-rise']) }))
  assert(a.plan.canonicalDigest !== b.plan.canonicalDigest, 'sequence 顺序变化未改变摘要')

  // 不同语义：修改 phase.maxDurationMs
  const phases = input.profile.phases.map((phase, index) => (index === 0 ? { ...phase, maxDurationMs: 12345 } : phase))
  const c = expectOk(compile({ ...input, profile: { ...input.profile, phases } as ProcessProfileVersion }))
  assert(a.plan.canonicalDigest !== c.plan.canonicalDigest, '语义变化（maxDurationMs）未改变摘要')
  return 'sequence 改序与 maxDurationMs 变更均改变摘要（无摘要碰撞）'
})

/* ================================================================== */
/* R01 · F05 Profile 版本隔离                                          */
/* ================================================================== */

function twoVersionInput() {
  const base = fixtures.pressTwoSignals()
  const equipmentId = base.equipmentId
  const v1Id = base.profile.profileVersionId
  const v2Id = `${v1Id}-v2`
  const from = base.effectiveTimeline[0].effectiveFrom

  const profileV2 = { ...base.profile, profileVersionId: v2Id, revision: 2 } as ProcessProfileVersion

  // v1 绑定指向不存在的点位（若被误用会触发 SIGNAL_POINT_NOT_FOUND）
  const staleV1Bindings: RoleBinding[] = base.roleBindings.map((binding, index) => ({
    ...binding,
    bindingId: `v1-stale-${index + 1}`,
    pointId: `press01.di9${index + 1}`,
  }))

  const v2Bindings: RoleBinding[] = base.roleBindings.map((binding, index) => ({
    ...binding,
    bindingId: `v2-${index + 1}`,
    profileVersionId: v2Id,
    pointId: index === 0 ? 'press01.di21' : 'press01.di22',
  }))

  const signalCapabilities: SignalCapability[] = [
    ...base.signalCapabilities,
    { pointId: 'press01.di21', equipmentId, signalType: 'boolean', sampleMode: 'polling' },
    { pointId: 'press01.di22', equipmentId, signalType: 'boolean', sampleMode: 'polling' },
  ]

  const effectiveTimeline: EquipmentProcessAssignment[] = [
    { assignmentId: 'a-v1', equipmentId, profileVersionId: v1Id, effectiveFrom: from, effectiveTo: from + 1000 },
    { assignmentId: 'a-v2', equipmentId, profileVersionId: v2Id, effectiveFrom: from + 1000, effectiveTo: null },
  ]

  return { base, equipmentId, v1Id, v2Id, profileV2, staleV1Bindings, v2Bindings, signalCapabilities, effectiveTimeline }
}

await scenario('F05-1', '同设备多版本：只解析目标版本的绑定与时间线', () => {
  const t = twoVersionInput()
  const result = expectOk(
    compile(
      {
        profile: t.profileV2,
        roleBindings: [...t.staleV1Bindings, ...t.v2Bindings],
        signalCapabilities: t.signalCapabilities,
        effectiveTimeline: t.effectiveTimeline,
      },
      t.equipmentId,
    ),
  )
  const points = result.plan.resolvedRoles.map((role) => role.pointId).sort()
  assert(points.join() === 'press01.di21,press01.di22', `解析到非目标版本点位：${points.join()}`)
  assert(result.plan.effectiveTimeline.length === 1, `时间线条目 ${result.plan.effectiveTimeline.length} ≠ 1`)
  assert(result.plan.effectiveTimeline[0].assignmentId === 'a-v2', '计划时间线未限定到目标版本')
  return `v2 解析 ${points.join(',')}；时间线仅 a-v2（v1 旧绑定被忽略，未触发 SIGNAL_POINT_NOT_FOUND）`
})

await scenario('F05-2', '同设备同角色跨版本不误判绑定冲突', () => {
  const t = twoVersionInput()
  const v1Bindings: RoleBinding[] = t.base.roleBindings.map((binding, index) => ({
    ...binding,
    bindingId: `v1-ok-${index + 1}`,
  }))
  const result = expectOk(
    compile(
      {
        profile: t.profileV2,
        roleBindings: [...v1Bindings, ...t.v2Bindings],
        signalCapabilities: t.signalCapabilities,
        effectiveTimeline: t.effectiveTimeline,
      },
      t.equipmentId,
    ),
  )
  assert(result.plan.resolvedRoles.length === 2, `角色数 ${result.plan.resolvedRoles.length} ≠ 2`)
  return 'v1 + v2 同角色绑定共存 → 无 ROLE_BINDING_CONFLICT（各自版本独立）'
})

await scenario('F05-3', '旧版本绑定不得被借用来补新版本缺口', () => {
  const t = twoVersionInput()
  const result = compile(
    {
      profile: t.profileV2,
      roleBindings: t.staleV1Bindings, // 只有 v1 绑定
      signalCapabilities: t.signalCapabilities,
      effectiveTimeline: t.effectiveTimeline,
    },
    t.equipmentId,
  )
  expectFail(result, 'ROLE_BINDING_MISSING', 'roles.press.start')
  return '仅存在 v1 绑定时编译 v2 → ROLE_BINDING_MISSING（不回退旧版本）'
})

/* ================================================================== */
/* R01 · F06 设备实例摘要隔离                                          */
/* ================================================================== */

await scenario('F06-1', '设备 B 的增删改不影响设备 A 的计划与摘要', () => {
  const shared = fixtures.sharedProfileOnTwoDevices()
  const onlyA = {
    profile: clone(shared.profile),
    roleBindings: shared.roleBindings.filter((b) => b.equipmentId === shared.equipmentA).map(clone),
    signalCapabilities: shared.signalCapabilities.filter((c) => c.equipmentId === shared.equipmentA).map(clone),
    effectiveTimeline: shared.effectiveTimeline.filter((a) => a.equipmentId === shared.equipmentA).map(clone),
  }
  const withB = {
    profile: clone(shared.profile),
    roleBindings: clone(shared.roleBindings),
    signalCapabilities: clone(shared.signalCapabilities),
    effectiveTimeline: clone(shared.effectiveTimeline),
  }
  const a1 = expectOk(compile(onlyA, shared.equipmentA))
  const a2 = expectOk(compile(withB, shared.equipmentA))
  assert(a1.plan.canonicalDigest === a2.plan.canonicalDigest, 'B 的存在改变了 A 的摘要')
  assert(JSON.stringify(a1.plan) === JSON.stringify(a2.plan), 'B 的存在改变了 A 的计划')

  // 设备 B 大幅变化（换点位 + 换能力 + 换时间线）后，A 的摘要仍不变
  const bChanged = {
    profile: clone(shared.profile),
    roleBindings: clone(shared.roleBindings).map((b) =>
      b.equipmentId === shared.equipmentB ? { ...b, pointId: `pressB01.di1${b.roleKey === 'press.start' ? 1 : 2}` } : b,
    ),
    signalCapabilities: clone(shared.signalCapabilities).map((c) =>
      c.equipmentId === shared.equipmentB
        ? { ...c, pointId: `pressB01.di1${c.pointId.endsWith('01') ? 1 : 2}`, sampleMode: 'edge-interrupt' as const }
        : c,
    ),
    effectiveTimeline: clone(shared.effectiveTimeline).map((row) =>
      row.equipmentId === shared.equipmentB ? { ...row, effectiveFrom: row.effectiveFrom + 5000 } : row,
    ),
  }
  const a3 = expectOk(compile(bChanged, shared.equipmentA))
  assert(a3.plan.canonicalDigest === a1.plan.canonicalDigest, 'B 的实质变化影响了 A 的摘要')
  return 'B 缺席 / 存在 / 实质变更 → A 的计划与摘要完全一致'
})

await scenario('F06-2', '设备 A 的有效绑定/能力/时间线变化必须改变摘要', () => {
  const shared = fixtures.sharedProfileOnTwoDevices()
  const baseInput = {
    profile: clone(shared.profile),
    roleBindings: clone(shared.roleBindings),
    signalCapabilities: clone(shared.signalCapabilities),
    effectiveTimeline: clone(shared.effectiveTimeline),
  }
  const base = expectOk(compile(baseInput, shared.equipmentA)).plan.canonicalDigest

  // (a) 绑定点位变化（同时提供对应能力，保证可编译）
  const rebind = clone(baseInput)
  rebind.roleBindings = rebind.roleBindings.map((b) =>
    b.equipmentId === shared.equipmentA && b.roleKey === 'press.bottom' ? { ...b, pointId: 'pressA01.di12' } : b,
  )
  rebind.signalCapabilities = [
    ...rebind.signalCapabilities,
    { pointId: 'pressA01.di12', equipmentId: shared.equipmentA, signalType: 'boolean' },
  ]
  const rebound = expectOk(compile(rebind, shared.equipmentA)).plan.canonicalDigest
  assert(rebound !== base, '绑定变化未改变摘要')

  // (b) 已使用能力的属性变化
  const capChanged = clone(baseInput)
  capChanged.signalCapabilities = capChanged.signalCapabilities.map((c) =>
    c.equipmentId === shared.equipmentA && c.pointId === 'pressA01.di01'
      ? { ...c, sampleMode: 'edge-interrupt' as const }
      : c,
  )
  const capDigest = expectOk(compile(capChanged, shared.equipmentA)).plan.canonicalDigest
  assert(capDigest !== base, '能力属性变化未改变摘要')

  // (c) 生效区间变化
  const timelineChanged = clone(baseInput)
  timelineChanged.effectiveTimeline = timelineChanged.effectiveTimeline.map((row) =>
    row.equipmentId === shared.equipmentA ? { ...row, effectiveFrom: row.effectiveFrom + 1 } : row,
  )
  const timelineDigest = expectOk(compile(timelineChanged, shared.equipmentA)).plan.canonicalDigest
  assert(timelineDigest !== base, '生效区间变化未改变摘要')

  return 'A 的绑定 / 已用能力 / 生效区间变化 → 摘要分别改变'
})

await scenario('F06-3', '设备 A 未参与计划的点位噪声不进入摘要', () => {
  const shared = fixtures.sharedProfileOnTwoDevices()
  const baseInput = {
    profile: clone(shared.profile),
    roleBindings: clone(shared.roleBindings),
    signalCapabilities: clone(shared.signalCapabilities),
    effectiveTimeline: clone(shared.effectiveTimeline),
  }
  const base = expectOk(compile(baseInput, shared.equipmentA)).plan.canonicalDigest

  const withNoise = clone(baseInput)
  withNoise.signalCapabilities = [
    ...withNoise.signalCapabilities,
    { pointId: 'pressA01.ai99', equipmentId: shared.equipmentA, signalType: 'number', unit: 'N·m', calibrated: true },
  ]
  const noiseDigest = expectOk(compile(withNoise, shared.equipmentA)).plan.canonicalDigest
  assert(noiseDigest === base, '未参与计划的点位噪声改变了摘要')
  return '额外未绑定点位不影响摘要（摘要只含计划相关输入）'
})

/* ================================================================== */
/* R01 · F07 可选字段结构校验                                          */
/* ================================================================== */

await scenario('F07-1', 'metricReferences 缺省时按可选字段处理', () => {
  const input = pressInput()
  // 阶段不再引用指标 → 指标定义整体成为可选字段
  const phases = input.profile.phases.map((phase) => ({ ...phase, metricDefinitionIds: [] }))
  const withoutMetrics = { ...input.profile, phases } as Record<string, unknown>
  delete withoutMetrics.metricReferences
  const result = expectOk(compile({ ...input, profile: withoutMetrics as unknown as ProcessProfileVersion }))
  assert(result.plan.compiledPhases.length === 2, '缺省 metricReferences 时编译结果异常')
  return 'metricReferences 缺省（阶段不引用指标）→ 编译通过（可选字段）'
})

await scenario('F07-2', 'metricReferences 显式错误类型必须结构化报错', () => {
  const input = pressInput()
  const badShapes: { label: string; value: unknown }[] = [
    { label: '对象', value: { metricId: 'm-x' } },
    { label: '字符串', value: 'm-x' },
    { label: '数字', value: 42 },
    { label: 'null', value: null },
  ]
  for (const shape of badShapes) {
    const result = compile({
      ...input,
      profile: { ...input.profile, metricReferences: shape.value } as unknown as ProcessProfileVersion,
    })
    expectFail(result, 'PROFILE_FIELD_INVALID', 'metricReferences')
  }
  // 数组元素类型错误同样要报错，而不是静默丢弃
  const badElement = compile({
    ...input,
    profile: { ...input.profile, metricReferences: [{ metricId: 'm-x' }] } as unknown as ProcessProfileVersion,
  })
  expectFail(badElement, 'PROFILE_FIELD_INVALID', 'metricReferences[0].name')
  return `${badShapes.length} 类错误容器 + 1 类错误元素 → PROFILE_FIELD_INVALID（不静默转空数组）`
})

/* ================================================================== */
/* R01 · F08 跨 Profile 版本时间线冲突                                  */
/* ================================================================== */

await scenario('F08-1', '同一设备跨版本区间重叠被阻断（含两条 assignment）', () => {
  const t = twoVersionInput()
  const from = t.effectiveTimeline[0].effectiveFrom
  const overlapping: EquipmentProcessAssignment[] = [
    { assignmentId: 'v1-wide', equipmentId: t.equipmentId, profileVersionId: t.v1Id, effectiveFrom: from, effectiveTo: from + 2000 },
    { assignmentId: 'v2-overlap', equipmentId: t.equipmentId, profileVersionId: t.v2Id, effectiveFrom: from + 1000, effectiveTo: null },
  ]
  const result = compile(
    {
      profile: t.profileV2,
      roleBindings: t.v2Bindings,
      signalCapabilities: t.signalCapabilities,
      effectiveTimeline: overlapping,
    },
    t.equipmentId,
  )
  const issues = expectFail(result, 'EFFECTIVE_INTERVAL_OVERLAP', 'effectiveTimeline')
  const issue = issues.find((i) => i.code === 'EFFECTIVE_INTERVAL_OVERLAP')
  assert(issue !== undefined, '未返回 EFFECTIVE_INTERVAL_OVERLAP')
  const related = issue.relatedIds ?? []
  assert(related.includes('v1-wide') && related.includes('v2-overlap'), `证据缺少 assignment：${related.join(',')}`)
  assert(/跨 Profile 版本/.test(issue.message), `消息未标明跨版本：${issue.message}`)
  return `v1[from, from+2000) 与 v2[from+1000, ∞) 重叠 → EFFECTIVE_INTERVAL_OVERLAP（${related.join(' + ')}）`
})

await scenario('F08-2', '跨版本相邻半开区间合法且不进入他人计划', () => {
  const t = twoVersionInput()
  // twoVersionInput 本身即是 [from, from+1000) v1 与 [from+1000, ∞) v2 的相邻半开区间
  const result = expectOk(
    compile(
      {
        profile: t.profileV2,
        roleBindings: [...t.staleV1Bindings, ...t.v2Bindings],
        signalCapabilities: t.signalCapabilities,
        effectiveTimeline: t.effectiveTimeline,
      },
      t.equipmentId,
    ),
  )
  assert(result.plan.effectiveTimeline.length === 1, `计划时间线 ${result.plan.effectiveTimeline.length} ≠ 1`)
  assert(result.plan.effectiveTimeline[0].profileVersionId === t.v2Id, '计划混入其它版本的时间线')
  return 'v1 与 v2 相邻半开区间 → 编译通过；plan.effectiveTimeline 仅含 v2'
})

await scenario('F08-3', '不同设备的时间线互不影响（含他设备内部重叠）', () => {
  const shared = fixtures.sharedProfileOnTwoDevices()
  const from = shared.effectiveTimeline[0].effectiveFrom
  const timeline: EquipmentProcessAssignment[] = [
    // A：单一版本、无冲突
    { assignmentId: 'a-1', equipmentId: shared.equipmentA, profileVersionId: shared.profile.profileVersionId, effectiveFrom: from, effectiveTo: null },
    // B：自身跨版本重叠（不属于 A 的编译上下文）
    { assignmentId: 'b-v1', equipmentId: shared.equipmentB, profileVersionId: shared.profile.profileVersionId, effectiveFrom: from, effectiveTo: from + 2000 },
    { assignmentId: 'b-v2', equipmentId: shared.equipmentB, profileVersionId: `${shared.profile.profileVersionId}-v2`, effectiveFrom: from + 1000, effectiveTo: null },
  ]
  const resultA = expectOk(
    compile(
      {
        profile: clone(shared.profile),
        roleBindings: clone(shared.roleBindings),
        signalCapabilities: clone(shared.signalCapabilities),
        effectiveTimeline: timeline,
      },
      shared.equipmentA,
    ),
  )
  assert(resultA.plan.effectiveTimeline.every((row) => row.equipmentId === shared.equipmentA), '计划混入他设备时间线')
  // B 的重叠只在编译 B 时才会被发现（本次仅提供 B 的 profileVersionId 为 v1 的绑定，故只验证冲突可检出）
  const resultB = compile(
    {
      profile: clone(shared.profile),
      roleBindings: clone(shared.roleBindings),
      signalCapabilities: clone(shared.signalCapabilities),
      effectiveTimeline: timeline,
    },
    shared.equipmentB,
  )
  expectFail(resultB, 'EFFECTIVE_INTERVAL_OVERLAP', 'effectiveTimeline')
  return '编译 A 时 B 的重叠不影响；编译 B 时同设备跨版本重叠被检出'
})

/* ================================================================== */
/* AC 配置表达验收                                                     */
/* ================================================================== */

const AC_CASES: { id: string; build: () => fixtures.ProcessFixture; expect: (planSummary: string) => string }[] = [
  { id: 'AC-01', build: fixtures.pressTwoSignals, expect: (s) => `压力机两点：${s}` },
  { id: 'AC-02', build: fixtures.pressWithTopDeadCenter, expect: (s) => `增加上死点：${s}` },
  { id: 'AC-03', build: fixtures.welderArcOnly, expect: (s) => `焊弧单点：${s}` },
  { id: 'AC-04', build: fixtures.welderWithDoors, expect: (s) => `增加门位/盖板：${s}` },
  { id: 'AC-05', build: fixtures.thirdKindDevice, expect: (s) => `第三类设备：${s}` },
  { id: 'AC-11', build: fixtures.pressTwoSignalsAfterModuleSwap, expect: (s) => `更换 I/O 模块：${s}` },
]

for (const item of AC_CASES) {
  await scenario(item.id, `配置表达验收 ${item.id}`, () => {
    const fx = item.build()
    const result = expectOk(
      compile(
        {
          profile: clone(fx.profile),
          roleBindings: clone(fx.roleBindings),
          signalCapabilities: clone(fx.signalCapabilities),
          effectiveTimeline: clone(fx.effectiveTimeline),
        },
        fx.equipmentId,
      ),
    )
    const summary = `phases=${result.plan.compiledPhases.length} actions=${result.plan.compiledActions.length} cycles=${result.plan.compiledCycles.length}`
    return `${fx.title} → ${summary}`
  })
}

await scenario('AC-12', '错误配置编译失败并定位（不产出部分计划）', () => {
  // (a) 引用缺失
  const fx = fixtures.invalidProfile()
  const reference = compile({
    profile: clone(fx.profile),
    roleBindings: clone(fx.roleBindings),
    signalCapabilities: clone(fx.signalCapabilities),
    effectiveTimeline: clone(fx.effectiveTimeline),
  })
  assert(reference.ok === false, '引用缺失配置不应编译成功')
  assert(!('plan' in reference), '失败结果不得携带部分计划')
  const refIssue = reference.issues.find((i) => i.code === 'PROCESS_REFERENCE_MISSING')
  assert(refIssue, `缺少 PROCESS_REFERENCE_MISSING：${codesOf(reference.issues).join(',')}`)
  assert(refIssue.path.includes('phases[0].startConditionId'), `定位不准确：${refIssue.path}`)

  // (b) 条件参数非法
  const base = pressInput()
  const badArgs = compile({
    ...base,
    profile: {
      ...base.profile,
      conditions: base.profile.conditions.map((c) =>
        c.conditionId === 'c-start-rise'
          ? ({
              conditionId: 'c-start-rise',
              type: 'threshold',
              arguments: { role: 'press.start', operator: 'between', value: 10 },
              onUnknown: 'propagate',
              schemaVersion: PROCESS_SCHEMA_VERSION,
            } as never)
          : c,
      ),
    } as ProcessProfileVersion,
  })
  assert(badArgs.ok === false, '参数非法配置不应编译成功')
  assert(!('plan' in badArgs), '失败结果不得携带部分计划')
  const argIssue = badArgs.issues.find((i) => i.code === 'CONDITION_ARGUMENT_INVALID')
  assert(argIssue, `缺少 CONDITION_ARGUMENT_INVALID：${codesOf(badArgs.issues).join(',')}`)
  assert(argIssue.path.includes('upper'), `定位不准确：${argIssue.path}`)

  return `AC-12 阻断并定位：${refIssue.code}@${refIssue.path}；${argIssue.code}@${argIssue.path}`
})

/* ------------------------------------------------------------------ */
/* 静态扫描与报告                                                      */
/* ------------------------------------------------------------------ */

/** 去掉块注释与行注释，避免"注释里提到禁止符号"被误判为真实依赖 */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1')
}

/**
 * 读取 process 模块源码用于静态隔离检查。
 * 排除 `fixtures.ts`：它是**样例数据**（含 press.start 这类业务角色名），不是设备专用代码分支。
 */
function readProcessSources(options: { includeFixtures?: boolean } = {}): string {
  const dir = resolve(ROOT, 'src/models/process')
  return readdirSync(dir)
    .filter((f) => f.endsWith('.ts'))
    .filter((f) => options.includeFixtures === true || f !== 'fixtures.ts')
    .map((f) => stripComments(readFileSync(resolve(dir, f), 'utf8')))
    .join('\n')
}

const failed = results.filter((r) => !r.ok)
const passed = results.length - failed.length

const md = `# P007 验证记录（自动生成）

- 执行时间：${new Date().toISOString()}
- 命令：\`npm run verify:p007\`
- 结果：**${passed}/${results.length} 通过，${failed.length} 失败**
- 覆盖：H1 摘要适配器自检、V01–V26 断言矩阵、AC-01/02/03/04/05/11/12 配置表达验收

| 检查 | 内容 | 结果 | 说明 |
| --- | --- | --- | --- |
${results.map((r) => `| ${r.id} | ${r.name} | ${r.ok ? 'PASS' : 'FAIL'} | ${r.detail.replace(/\|/g, '\\|')} |`).join('\n')}

## 边界

- 本记录只证明**配置可编译**：结构、引用、DAG、时间线、确定性与设备无关性。
- **不证明**工艺可执行（无条件求值/状态机），也**不证明**现场工艺正确（L5 未达成）。
- 未运行任何在线派生、未写数据库、未修改既有 Golden Case 预期。
`

writeFileSync(REPORT, md, 'utf8')

console.log(`===== P007 验证 ${passed}/${results.length} 通过，${failed.length} 失败 =====`)
if (failed.length > 0) process.exitCode = 1
