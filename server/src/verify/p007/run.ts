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

function compile(input: {
  profile: ProcessProfileVersion
  roleBindings: readonly RoleBinding[]
  signalCapabilities: readonly SignalCapability[]
  effectiveTimeline: readonly EquipmentProcessAssignment[]
}): CompileResult {
  return compileProcessProfile(input.profile, input.roleBindings, input.signalCapabilities, input.effectiveTimeline, {
    digest: sha256,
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
    compile({
      profile: clone(fx.profile),
      roleBindings: clone(fx.roleBindings),
      signalCapabilities: clone(fx.signalCapabilities),
      effectiveTimeline: clone(fx.effectiveTimeline),
    }),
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
  expectFail(compile({ ...input, profile: withBadState }), 'PROCESS_POLICY_INVALID', 'operatingStates[0].sourcePolicy')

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
    compile({
      profile: clone(fx.profile),
      roleBindings: clone(fx.roleBindings),
      signalCapabilities: clone(fx.signalCapabilities),
      effectiveTimeline: clone(fx.effectiveTimeline),
    }),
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
    'evaluationOrder',
    'profileVersionId',
    'resolvedRoles',
    'schemaVersion',
    'templateId',
  ].join(',')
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
      compile({
        profile: clone(fx.profile),
        roleBindings: clone(fx.roleBindings),
        signalCapabilities: clone(fx.signalCapabilities),
        effectiveTimeline: clone(fx.effectiveTimeline),
      }),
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
