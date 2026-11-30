/**
 * P007 · 工艺配置编译器（R01：F01–F04 整改后）
 *
 * 唯一入口：
 *   compileProcessProfile(profile, roleBindings, signalCapabilities, effectiveTimeline, options)
 *   options = { digest, equipmentId }
 *
 * 编译过程固定为 P007 §5.1 的十步；纯函数：
 *  - 不读数据库/文件/网络，不用 Date.now()/随机数/隐藏全局状态；
 *  - 不修改入参（调用方可用 Object.freeze 验证）；
 *  - 失败时只返回结构化 issues，绝不返回"部分可执行"的 plan，也不抛出非预期异常。
 *
 * R01 整改点：
 *  - F01：Profile（M2–M4）与三类外部输入的**完整结构校验**；异常统一转成 issues。
 *  - F02：以 `options.equipmentId` 作为目标设备锚点，绑定/信号能力按设备隔离，
 *         并校验点位归属（跨设备错绑 → `SIGNAL_POINT_NOT_OWNED`）。
 *  - F03：条件与角色类型的严格语义（edge→boolean、level.equals 类型一致、
 *         threshold→number + 单位/标定），且被引用的 optional 角色必须有绑定。
 *  - F04：定义数组按稳定 ID 规范化为计划顺序，摘要对集合语义数组不敏感、
 *         对 `sequence` 顺序敏感。
 */

import {
  ISSUE_CODES,
  conditionDependencies,
  conditionRoles,
  processValidationUtils,
  validateEffectiveTimelineInput,
  validateProcessProfile,
  validateRoleBindingsInput,
  validateSignalCapabilitiesInput,
  type ActionDefinition,
  type CompileResult,
  type CompiledAction,
  type CompiledCondition,
  type CompiledCycle,
  type CompiledOperatingState,
  type CompiledPhase,
  type CompiledProcessPlan,
  type ConditionDefinition,
  type EquipmentProcessAssignment,
  type IssueCode,
  type ProcessCycleDefinition,
  type ProcessPhaseDefinition,
  type ProcessProfileVersion,
  type ResolvedRole,
  type RoleBinding,
  type SignalCapability,
  type ValidationIssue,
} from './schema'
import { buildDigestInput, type DigestProvider } from './canonical'

export interface CompileOptions {
  /** 摘要能力注入：共享模块不直接依赖 node:crypto */
  digest: DigestProvider
  /**
   * F02：本次编译的目标设备身份。
   * 同一 Profile 可被多台设备复用，编译必须锚定到唯一设备，避免角色绑定跨设备混合解析。
   * 与 P006 冻结业务语义无关（只是编译输入），不改变任何 M1–M5 定义。
   */
  equipmentId: string
}

const { isNonEmptyString } = processValidationUtils

/* ------------------------------------------------------------------ */
/* 局部工具                                                            */
/* ------------------------------------------------------------------ */

class Issues {
  readonly list: ValidationIssue[] = []

  push(code: IssueCode, path: string, message: string, entityId?: string, relatedIds?: string[]): void {
    this.list.push({
      code,
      severity: 'error',
      path,
      message,
      ...(entityId === undefined ? {} : { entityId }),
      ...(relatedIds === undefined ? {} : { relatedIds }),
    })
  }

  absorb(issues: readonly ValidationIssue[]): void {
    for (const issue of issues) {
      if (issue.severity !== 'error') continue
      this.list.push({ ...issue, relatedIds: issue.relatedIds ? [...issue.relatedIds] : undefined })
    }
  }

  get hasError(): boolean {
    return this.list.length > 0
  }

  /** 稳定排序：先 path，再 code，保证同一非法配置返回可比较的错误集合 */
  sorted(): readonly ValidationIssue[] {
    return [...this.list].sort((a, b) => {
      if (a.path !== b.path) return a.path < b.path ? -1 : 1
      if (a.code !== b.code) return a.code < b.code ? -1 : 1
      return a.message < b.message ? -1 : a.message > b.message ? 1 : 0
    })
  }
}

const byKeyAsc = <T>(keyOf: (item: T) => string) =>
  (a: T, b: T): number => {
    const ka = keyOf(a)
    const kb = keyOf(b)
    return ka < kb ? -1 : ka > kb ? 1 : 0
  }

/* ------------------------------------------------------------------ */
/* 步骤 3：角色                                                       */
/* ------------------------------------------------------------------ */

function validateRoles(profile: ProcessProfileVersion, issues: Issues): Map<string, ProcessProfileVersion['roles'][number]> {
  const byKey = new Map<string, ProcessProfileVersion['roles'][number]>()
  profile.roles.forEach((role, index) => {
    if (byKey.has(role.roleKey)) {
      issues.push(ISSUE_CODES.PROFILE_DUPLICATE_ID, `roles[${index}].roleKey`, `roleKey 重复：${role.roleKey}`, role.roleKey)
      return
    }
    byKey.set(role.roleKey, role)
  })
  return byKey
}

/* ------------------------------------------------------------------ */
/* 步骤 4：设备实例绑定（F02 隔离 + F03 引用必绑定）                     */
/* ------------------------------------------------------------------ */

/** 被实际引用的角色：条件引用 + 阶段所需证据 + 运行状态证据 */
function referencedRoles(profile: ProcessProfileVersion): Set<string> {
  const referenced = new Set<string>()
  for (const condition of profile.conditions) {
    for (const role of conditionRoles(condition)) referenced.add(role)
  }
  for (const phase of profile.phases) {
    for (const role of phase.requiredEvidenceRoles ?? []) referenced.add(role)
  }
  for (const state of profile.operatingStates) {
    for (const role of state.evidenceRequirement.requiredRoles) referenced.add(role)
  }
  return referenced
}

function validateBindings(
  profile: ProcessProfileVersion,
  roleIndex: Map<string, ProcessProfileVersion['roles'][number]>,
  bindings: readonly RoleBinding[],
  capabilities: readonly SignalCapability[],
  targetEquipmentId: string,
  issues: Issues,
): Map<string, ResolvedRole> {
  // F02：只使用目标设备的信号能力，其余设备的点位不参与本次编译
  const capabilityIndex = new Map<string, SignalCapability>()
  capabilities.forEach((capability, index) => {
    if (capability.equipmentId !== targetEquipmentId) return
    if (capabilityIndex.has(capability.pointId)) {
      issues.push(
        ISSUE_CODES.SIGNAL_POINT_NOT_FOUND,
        `signalCapabilities[${index}].pointId`,
        `目标设备 ${targetEquipmentId} 重复声明点位 ${capability.pointId}`,
        capability.pointId,
      )
      return
    }
    capabilityIndex.set(capability.pointId, capability)
  })

  // F02 + F05：只使用「目标设备 + 目标 Profile 版本」的绑定；
  // 其它设备或其它版本的绑定被忽略（不得进入 resolvedRoles，也不得误判为冲突）
  const byRole = new Map<string, RoleBinding[]>()
  bindings.forEach((binding, index) => {
    if (binding.equipmentId !== targetEquipmentId) return
    if (binding.profileVersionId !== profile.profileVersionId) return
    const path = `roleBindings[${index}]`
    if (!roleIndex.has(binding.roleKey)) {
      issues.push(ISSUE_CODES.ROLE_NOT_FOUND, `${path}.roleKey`, `绑定了 Profile 中不存在的角色 ${binding.roleKey}`, binding.roleKey)
      return
    }
    const list = byRole.get(binding.roleKey) ?? []
    list.push(binding)
    byRole.set(binding.roleKey, list)
  })

  const referenced = referencedRoles(profile)
  const resolved = new Map<string, ResolvedRole>()

  for (const [roleKey, role] of roleIndex) {
    const candidates = byRole.get(roleKey) ?? []
    if (candidates.length === 0) {
      // F03：必需角色、以及被实际条件/证据引用的可选角色，都必须有有效绑定
      if (role.required || referenced.has(roleKey)) {
        issues.push(
          ISSUE_CODES.ROLE_BINDING_MISSING,
          `roles.${roleKey}`,
          role.required
            ? `必需角色 ${roleKey} 没有有效绑定`
            : `可选角色 ${roleKey} 被条件/证据实际引用，但没有有效绑定`,
          roleKey,
        )
      }
      continue
    }
    if (candidates.length > 1) {
      issues.push(
        ISSUE_CODES.ROLE_BINDING_CONFLICT,
        `roles.${roleKey}`,
        `角色 ${roleKey} 在设备 ${targetEquipmentId} 上存在 ${candidates.length} 个生效绑定`,
        roleKey,
        candidates.map((c) => c.bindingId),
      )
    }
    const binding = candidates[0]
    const capability = capabilityIndex.get(binding.pointId)
    if (!capability) {
      // F02：点位要么不存在，要么属于其它设备
      const foreign = capabilities.find((c) => c.pointId === binding.pointId)
      if (foreign) {
        issues.push(
          ISSUE_CODES.SIGNAL_POINT_NOT_OWNED,
          `roles.${roleKey}.pointId`,
          `点位 ${binding.pointId} 属于设备 ${foreign.equipmentId}，不属于目标设备 ${targetEquipmentId}`,
          roleKey,
          [binding.pointId, foreign.equipmentId],
        )
      } else {
        issues.push(
          ISSUE_CODES.SIGNAL_POINT_NOT_FOUND,
          `roles.${roleKey}.pointId`,
          `绑定点位 ${binding.pointId} 不存在于目标设备 ${targetEquipmentId} 的信号能力清单`,
          roleKey,
          [binding.pointId],
        )
      }
      continue
    }
    if (capability.signalType !== role.signalType) {
      issues.push(
        ISSUE_CODES.SIGNAL_TYPE_MISMATCH,
        `roles.${roleKey}.signalType`,
        `角色 ${roleKey} 要求 ${role.signalType}，点位 ${binding.pointId} 为 ${capability.signalType}`,
        roleKey,
        [binding.pointId],
      )
    }
    const roleUnit = role.unit ?? null
    const pointUnit = capability.unit ?? null
    if (role.signalType === 'number' && roleUnit !== pointUnit) {
      issues.push(
        ISSUE_CODES.SIGNAL_UNIT_MISMATCH,
        `roles.${roleKey}.unit`,
        `单位不匹配：角色 ${roleUnit ?? '未声明'} vs 点位 ${pointUnit ?? '未声明'}`,
        roleKey,
        [binding.pointId],
      )
    }
    resolved.set(roleKey, {
      roleKey,
      name: role.name,
      signalType: role.signalType,
      ...(roleUnit === null ? {} : { unit: roleUnit }),
      required: role.required,
      pointId: binding.pointId,
      equipmentId: binding.equipmentId,
      ...(capability.sampleMode === undefined ? {} : { sampleMode: capability.sampleMode }),
    })
  }

  return resolved
}

/* ------------------------------------------------------------------ */
/* 步骤 5–6：条件参数、语义类型、引用、DAG（F03）                        */
/* ------------------------------------------------------------------ */

function validateConditionSemantics(
  conditions: readonly ConditionDefinition[],
  roleIndex: Map<string, ProcessProfileVersion['roles'][number]>,
  resolved: Map<string, ResolvedRole>,
  calibration: ReadonlyMap<string, boolean>,
  issues: Issues,
): void {
  conditions.forEach((condition, index) => {
    const path = `conditions[${index}].arguments`
    const roleOf = (roleKey: string) => roleIndex.get(roleKey)

    switch (condition.type) {
      case 'edge': {
        const role = roleOf(condition.arguments.role)
        if (role && role.signalType !== 'boolean') {
          issues.push(
            ISSUE_CODES.SIGNAL_TYPE_MISMATCH,
            `${path}.role`,
            `edge 只能用于 boolean 角色，${role.roleKey} 为 ${role.signalType}`,
            condition.conditionId,
            [role.roleKey],
          )
        }
        break
      }
      case 'level': {
        const role = roleOf(condition.arguments.role)
        if (!role) break
        const equals = condition.arguments.equals
        const expected = role.signalType === 'boolean' ? 'boolean' : role.signalType === 'number' ? 'number' : 'string'
        const actual =
          typeof equals === 'boolean' ? 'boolean' : typeof equals === 'number' ? 'number' : typeof equals === 'string' ? 'string' : 'invalid'
        if (actual !== expected) {
          issues.push(
            ISSUE_CODES.CONDITION_ARGUMENT_INVALID,
            `${path}.equals`,
            `level.equals 类型为 ${actual}，角色 ${role.roleKey} 要求 ${expected}（禁止隐式转换）`,
            condition.conditionId,
            [role.roleKey],
          )
        }
        break
      }
      case 'threshold': {
        const role = roleOf(condition.arguments.role)
        if (!role) break
        if (role.signalType !== 'number') {
          issues.push(
            ISSUE_CODES.SIGNAL_TYPE_MISMATCH,
            `${path}.role`,
            `threshold 只能用于 number 角色，${role.roleKey} 为 ${role.signalType}`,
            condition.conditionId,
            [role.roleKey],
          )
          break
        }
        if (!role.unit) {
          issues.push(
            ISSUE_CODES.SIGNAL_UNIT_MISMATCH,
            `${path}.role`,
            `threshold 引用的数值角色 ${role.roleKey} 未声明单位`,
            condition.conditionId,
            [role.roleKey],
          )
        }
        const capability = resolved.get(role.roleKey)
        if (capability) {
          const calibrated = calibration.get(capability.pointId) === true
          if (!calibrated) {
            issues.push(
              ISSUE_CODES.SIGNAL_UNIT_MISMATCH,
              `${path}.role`,
              `threshold 引用的点位 ${capability.pointId} 未声明已标定（calibrated=true）`,
              condition.conditionId,
              [capability.pointId],
            )
          }
        }
        break
      }
      default:
        break
    }
  })
}

function validateConditions(
  profile: ProcessProfileVersion,
  roleIndex: Map<string, ProcessProfileVersion['roles'][number]>,
  resolved: Map<string, ResolvedRole>,
  calibration: ReadonlyMap<string, boolean>,
  issues: Issues,
): { compiled: CompiledCondition[]; order: string[] } {
  const byId = new Map<string, ConditionDefinition>()
  profile.conditions.forEach((condition) => byId.set(condition.conditionId, condition))

  profile.conditions.forEach((condition, index) => {
    for (const roleKey of conditionRoles(condition)) {
      if (!roleIndex.has(roleKey)) {
        issues.push(
          ISSUE_CODES.ROLE_NOT_FOUND,
          `conditions[${index}].arguments.role`,
          `条件 ${condition.conditionId} 引用不存在的角色 ${roleKey}`,
          condition.conditionId,
          [roleKey],
        )
      }
    }
    for (const dependency of conditionDependencies(condition)) {
      if (!byId.has(dependency)) {
        issues.push(
          ISSUE_CODES.CONDITION_REFERENCE_MISSING,
          `conditions[${index}].arguments`,
          `条件 ${condition.conditionId} 引用不存在的条件 ${dependency}`,
          condition.conditionId,
          [dependency],
        )
      }
    }
  })

  // F03：类型与语义约束
  validateConditionSemantics(profile.conditions, roleIndex, resolved, calibration, issues)

  // DAG 环检测（含自引用）；遍历顺序固定为 conditionId 升序，保证拓扑序稳定
  const state = new Map<string, 'visiting' | 'done'>()
  const order: string[] = []
  let cycleReported = false

  const visit = (id: string, stack: string[]): void => {
    if (cycleReported) return
    const current = state.get(id)
    if (current === 'done') return
    if (current === 'visiting') {
      cycleReported = true
      const start = stack.indexOf(id)
      const cycle = [...stack.slice(start >= 0 ? start : 0), id]
      issues.push(
        ISSUE_CODES.CONDITION_CYCLE_DETECTED,
        `conditions.${id}`,
        `条件 DAG 存在循环：${cycle.join(' → ')}`,
        id,
        cycle,
      )
      return
    }
    state.set(id, 'visiting')
    const condition = byId.get(id)
    if (condition) {
      for (const dependency of [...conditionDependencies(condition)].sort()) {
        if (byId.has(dependency)) visit(dependency, [...stack, id])
      }
    }
    state.set(id, 'done')
    order.push(id)
  }

  for (const id of [...byId.keys()].sort()) visit(id, [])

  // F04：计划中的条件按 conditionId 稳定排序（定义数组的排列不影响计划）
  const compiled: CompiledCondition[] = [...profile.conditions]
    .sort(byKeyAsc((condition) => condition.conditionId))
    .map((condition) => ({
      conditionId: condition.conditionId,
      type: condition.type,
      dependsOn: [...conditionDependencies(condition)],
      referencedRoles: [...conditionRoles(condition)],
      arguments: condition.arguments as unknown as Readonly<Record<string, unknown>>,
      onUnknown: condition.onUnknown,
      qualityRequirement:
        condition.qualityRequirement === undefined
          ? null
          : { minQuality: condition.qualityRequirement.minQuality ?? 'uncertain' },
      clockDomain: condition.clockDomain ?? null,
    }))

  return { compiled, order }
}

/* ------------------------------------------------------------------ */
/* 步骤 7：阶段 / 动作 / 周期 / 状态引用                                */
/* ------------------------------------------------------------------ */

function validateProcessRefs(
  profile: ProcessProfileVersion,
  issues: Issues,
): {
  phases: CompiledPhase[]
  actions: CompiledAction[]
  cycles: CompiledCycle[]
  states: CompiledOperatingState[]
} {
  const conditionIds = new Set(profile.conditions.map((c) => c.conditionId))
  const phaseIds = new Set(profile.phases.map((p) => p.phaseId))
  const actionIds = new Set(profile.actions.map((a) => a.actionId))
  const metricIds = new Set((profile.metricReferences ?? []).map((m) => m.metricId))
  const roleKeys = new Set(profile.roles.map((r) => r.roleKey))

  const needCondition = (id: string, path: string, owner: string) => {
    if (!conditionIds.has(id)) {
      issues.push(ISSUE_CODES.PROCESS_REFERENCE_MISSING, path, `${owner} 引用不存在的条件 ${id}`, owner, [id])
    }
  }

  const phases: CompiledPhase[] = [...profile.phases]
    .sort(byKeyAsc((phase: ProcessPhaseDefinition) => phase.phaseId))
    .map((phase) => {
      const index = profile.phases.indexOf(phase)
      const base = `phases[${index}]`
      needCondition(phase.startConditionId, `${base}.startConditionId`, phase.phaseId)
      needCondition(phase.endConditionId, `${base}.endConditionId`, phase.phaseId)
      if (phase.abortConditionId !== undefined) {
        needCondition(phase.abortConditionId, `${base}.abortConditionId`, phase.phaseId)
      }
      phase.metricDefinitionIds.forEach((metricId, mIndex) => {
        if (!metricIds.has(metricId)) {
          issues.push(
            ISSUE_CODES.PROCESS_REFERENCE_MISSING,
            `${base}.metricDefinitionIds[${mIndex}]`,
            `阶段 ${phase.phaseId} 引用不存在的指标 ${metricId}`,
            phase.phaseId,
            [metricId],
          )
        }
      })
      ;(phase.requiredEvidenceRoles ?? []).forEach((roleKey, rIndex) => {
        if (!roleKeys.has(roleKey)) {
          issues.push(
            ISSUE_CODES.ROLE_NOT_FOUND,
            `${base}.requiredEvidenceRoles[${rIndex}]`,
            `阶段 ${phase.phaseId} 引用不存在的角色 ${roleKey}`,
            phase.phaseId,
            [roleKey],
          )
        }
      })
      return {
        phaseId: phase.phaseId,
        name: phase.name,
        startConditionId: phase.startConditionId,
        endConditionId: phase.endConditionId,
        abortConditionId: phase.abortConditionId ?? null,
        completionPolicy: phase.completionPolicy,
        timeoutPolicy: phase.timeoutPolicy,
        observability: phase.observability,
        maxDurationMs: phase.maxDurationMs ?? null,
        // F04：集合字段稳定排序
        requiredEvidenceRoles: [...(phase.requiredEvidenceRoles ?? [])].sort(),
        metricDefinitionIds: [...phase.metricDefinitionIds].sort(),
      }
    })

  const actions: CompiledAction[] = [...profile.actions]
    .sort(byKeyAsc((action: ActionDefinition) => action.actionId))
    .map((action) => {
      const index = profile.actions.indexOf(action)
      const base = `actions[${index}]`
      needCondition(action.startConditionId, `${base}.startConditionId`, action.actionId)
      needCondition(action.endConditionId, `${base}.endConditionId`, action.actionId)
      const seen = new Set<string>()
      action.requiredPhaseIds.forEach((phaseId, pIndex) => {
        if (!phaseIds.has(phaseId)) {
          issues.push(
            ISSUE_CODES.PROCESS_REFERENCE_MISSING,
            `${base}.requiredPhaseIds[${pIndex}]`,
            `动作 ${action.actionId} 引用不存在的阶段 ${phaseId}`,
            action.actionId,
            [phaseId],
          )
        }
        if (seen.has(phaseId)) {
          issues.push(ISSUE_CODES.PROFILE_DUPLICATE_ID, `${base}.requiredPhaseIds[${pIndex}]`, `阶段重复引用 ${phaseId}`, action.actionId, [phaseId])
        }
        seen.add(phaseId)
      })
      return {
        actionId: action.actionId,
        name: action.name,
        startConditionId: action.startConditionId,
        endConditionId: action.endConditionId,
        requiredPhaseIds: [...action.requiredPhaseIds].sort(),
        countable: action.countable,
        evidencePolicy: action.evidencePolicy,
        overlapPolicy: action.overlapPolicy,
      }
    })

  const cycles: CompiledCycle[] = [...profile.cycles]
    .sort(byKeyAsc((cycle: ProcessCycleDefinition) => cycle.cycleId))
    .map((cycle) => {
      const index = profile.cycles.indexOf(cycle)
      const base = `cycles[${index}]`
      needCondition(cycle.startConditionId, `${base}.startConditionId`, cycle.cycleId)
      needCondition(cycle.completionConditionId, `${base}.completionConditionId`, cycle.cycleId)

      const seen = new Set<string>()
      cycle.requiredActionIds.forEach((actionId, aIndex) => {
        if (!actionIds.has(actionId)) {
          issues.push(
            ISSUE_CODES.PROCESS_REFERENCE_MISSING,
            `${base}.requiredActionIds[${aIndex}]`,
            `周期 ${cycle.cycleId} 引用不存在的动作 ${actionId}`,
            cycle.cycleId,
            [actionId],
          )
        }
        if (seen.has(actionId)) {
          issues.push(ISSUE_CODES.PROFILE_DUPLICATE_ID, `${base}.requiredActionIds[${aIndex}]`, `动作重复引用 ${actionId}`, cycle.cycleId, [actionId])
        }
        seen.add(actionId)
      })
      ;(cycle.optionalActionIds ?? []).forEach((actionId, aIndex) => {
        if (!actionIds.has(actionId)) {
          issues.push(
            ISSUE_CODES.PROCESS_REFERENCE_MISSING,
            `${base}.optionalActionIds[${aIndex}]`,
            `周期 ${cycle.cycleId} 引用不存在的可选动作 ${actionId}`,
            cycle.cycleId,
            [actionId],
          )
        }
        if (seen.has(actionId)) {
          issues.push(ISSUE_CODES.PROCESS_POLICY_INVALID, `${base}.optionalActionIds[${aIndex}]`, `动作 ${actionId} 同时出现在必需与可选集合`, cycle.cycleId, [actionId])
        }
      })

      if (cycle.quantityPerCycle !== undefined && cycle.countingPolicy === 'none') {
        issues.push(
          ISSUE_CODES.PROCESS_POLICY_INVALID,
          `${base}.quantityPerCycle`,
          `countingPolicy=none 时不得配置 quantityPerCycle（周期不等于产量）`,
          cycle.cycleId,
        )
      }

      return {
        cycleId: cycle.cycleId,
        name: cycle.name,
        startConditionId: cycle.startConditionId,
        completionConditionId: cycle.completionConditionId,
        requiredActionIds: [...cycle.requiredActionIds].sort(),
        optionalActionIds: [...(cycle.optionalActionIds ?? [])].sort(),
        incompletePolicy: cycle.incompletePolicy,
        countingPolicy: cycle.countingPolicy,
        quantityPerCycle: cycle.quantityPerCycle ?? null,
        overlapPolicy: cycle.overlapPolicy,
        evidencePolicy: cycle.evidencePolicy,
      }
    })

  const states: CompiledOperatingState[] = [...profile.operatingStates]
    .sort(byKeyAsc((state) => state.stateKey))
    .map((state) => {
      const index = profile.operatingStates.indexOf(state)
      const base = `operatingStates[${index}]`
      needCondition(state.entryConditionId, `${base}.entryConditionId`, state.stateKey)
      needCondition(state.exitConditionId, `${base}.exitConditionId`, state.stateKey)
      state.evidenceRequirement.requiredRoles.forEach((roleKey, rIndex) => {
        if (!roleKeys.has(roleKey)) {
          issues.push(
            ISSUE_CODES.ROLE_NOT_FOUND,
            `${base}.evidenceRequirement.requiredRoles[${rIndex}]`,
            `运行状态 ${state.stateKey} 引用不存在的角色 ${roleKey}`,
            state.stateKey,
            [roleKey],
          )
        }
      })
      return {
        stateKey: state.stateKey,
        name: state.name,
        entryConditionId: state.entryConditionId,
        exitConditionId: state.exitConditionId,
        priority: state.priority,
        sourcePolicy: state.sourcePolicy,
        unknownPolicy: state.unknownPolicy,
        requiredRoles: [...state.evidenceRequirement.requiredRoles].sort(),
      }
    })

  return { phases, actions, cycles, states }
}

/* ------------------------------------------------------------------ */
/* 步骤 8：生效时间线                                                   */
/* ------------------------------------------------------------------ */

function validateTimeline(
  profile: ProcessProfileVersion,
  timeline: readonly EquipmentProcessAssignment[],
  targetEquipmentId: string,
  issues: Issues,
): EquipmentProcessAssignment[] {
  /**
   * F05 + F06：计划与摘要只使用「目标设备 + 目标 Profile 版本」的条目；
   * 其它设备或其它版本的条目既不是错误，也不进入本次计划与摘要。
   */
  const ownRows = timeline.filter(
    (row) => row.equipmentId === targetEquipmentId && row.profileVersionId === profile.profileVersionId,
  )

  /**
   * F08：区间合法性与冲突检测必须覆盖**目标设备的全部 ProfileVersion**。
   * 同一设备在任一时刻只能有一个生效版本，因此跨版本重叠同样非法。
   * 其它设备的时间线不参与（不同设备互不影响）。
   *
   * 边界：本函数只能验证**本次入参提供的时间线**；无法验证尚未提供的数据库全局发布状态。
   * 正式发布流程仍需要「完整时间线 + 事务级冲突保护」。
   */
  const deviceRows = timeline.filter((row) => row.equipmentId === targetEquipmentId)
  deviceRows.forEach((row) => {
    const inputIndex = timeline.indexOf(row)
    const path = `effectiveTimeline[${inputIndex}]`
    if (row.effectiveTo !== null && row.effectiveTo <= row.effectiveFrom) {
      issues.push(
        ISSUE_CODES.EFFECTIVE_INTERVAL_INVALID,
        path,
        `半开区间 [${row.effectiveFrom}, ${row.effectiveTo}) 非法：to 必须大于 from`,
        row.assignmentId,
      )
    }
  })

  // 冲突检测：目标设备内跨全部版本，按开始时间升序比较半开区间 [from, to)
  const sortedDeviceRows = [...deviceRows].sort((a, b) => {
    if (a.effectiveFrom !== b.effectiveFrom) return a.effectiveFrom - b.effectiveFrom
    return a.assignmentId < b.assignmentId ? -1 : a.assignmentId > b.assignmentId ? 1 : 0
  })
  for (let i = 1; i < sortedDeviceRows.length; i += 1) {
    const prev = sortedDeviceRows[i - 1]
    const current = sortedDeviceRows[i]
    const prevTo = prev.effectiveTo ?? Number.POSITIVE_INFINITY
    if (current.effectiveFrom < prevTo) {
      const crossVersion = prev.profileVersionId !== current.profileVersionId
      issues.push(
        ISSUE_CODES.EFFECTIVE_INTERVAL_OVERLAP,
        `effectiveTimeline.${targetEquipmentId}`,
        `设备 ${targetEquipmentId} 的生效区间重叠${
          crossVersion ? '（跨 Profile 版本）' : ''
        }：${prev.profileVersionId} [${prev.effectiveFrom}, ${prevTo}) 与 ${
          current.profileVersionId
        } [${current.effectiveFrom}, ${current.effectiveTo ?? '∞'})`,
        targetEquipmentId,
        [prev.assignmentId, current.assignmentId],
      )
    }
  }

  // 计划只包含目标（设备 + 版本）的条目
  return ownRows.sort((a, b) => a.effectiveFrom - b.effectiveFrom)
}

/* ------------------------------------------------------------------ */
/* 主入口                                                             */
/* ------------------------------------------------------------------ */

export function compileProcessProfile(
  rawProfile: ProcessProfileVersion,
  rawRoleBindings: readonly RoleBinding[],
  rawSignalCapabilities: readonly SignalCapability[],
  rawEffectiveTimeline: readonly EquipmentProcessAssignment[],
  options: CompileOptions,
): CompileResult {
  try {
    return compileInternal(rawProfile, rawRoleBindings, rawSignalCapabilities, rawEffectiveTimeline, options)
  } catch (err) {
    // F01：任何非预期异常都转成结构化 issue，绝不向外抛出，也不返回部分计划
    return {
      ok: false,
      issues: [
        {
          code: ISSUE_CODES.PROFILE_FIELD_INVALID,
          severity: 'error',
          path: '$',
          message: `编译期间出现非预期异常（输入结构未被正确校验）：${err instanceof Error ? err.message : String(err)}`,
        },
      ],
    }
  }
}

function compileInternal(
  rawProfile: ProcessProfileVersion,
  rawRoleBindings: readonly RoleBinding[],
  rawSignalCapabilities: readonly SignalCapability[],
  rawEffectiveTimeline: readonly EquipmentProcessAssignment[],
  options: CompileOptions,
): CompileResult {
  const issues = new Issues()

  // F02：目标设备身份必须显式提供
  if (!isNonEmptyString(options?.equipmentId)) {
    issues.push(ISSUE_CODES.EQUIPMENT_ID_MISSING, 'options.equipmentId', '编译必须指定目标设备 equipmentId')
    return { ok: false, issues: issues.sorted() }
  }
  const targetEquipmentId = options.equipmentId

  // 步骤 1–2：Profile 结构、字段类型与 ID 唯一性（运行时校验）
  const validated = validateProcessProfile(rawProfile)
  issues.absorb(validated.issues)

  // F01：三类外部输入的结构校验（元素非对象、字段类型错误都不得抛异常）
  const bindingsValidation = validateRoleBindingsInput(rawRoleBindings)
  issues.absorb(bindingsValidation.issues)
  const capabilitiesValidation = validateSignalCapabilitiesInput(rawSignalCapabilities)
  issues.absorb(capabilitiesValidation.issues)
  const timelineValidation = validateEffectiveTimelineInput(rawEffectiveTimeline)
  issues.absorb(timelineValidation.issues)

  if (!validated.profile || !bindingsValidation.items || !capabilitiesValidation.items || !timelineValidation.items || issues.hasError) {
    return { ok: false, issues: issues.sorted() }
  }
  const profile = validated.profile

  // 步骤 3–4：角色与设备实例绑定（按目标设备隔离）
  const roleIndex = validateRoles(profile, issues)

  // 标定信息索引（局部变量，供条件语义校验；不进入计划、不跨调用共享）
  const calibration = new Map<string, boolean>()
  for (const capability of capabilitiesValidation.items) {
    if (capability.equipmentId === targetEquipmentId) {
      calibration.set(capability.pointId, capability.calibrated === true)
    }
  }

  const resolvedRoles = validateBindings(
    profile,
    roleIndex,
    bindingsValidation.items,
    capabilitiesValidation.items,
    targetEquipmentId,
    issues,
  )

  // 步骤 5–6：条件参数、语义类型（F03）、引用与 DAG
  const { compiled: compiledConditions, order } = validateConditions(profile, roleIndex, resolvedRoles, calibration, issues)

  // 步骤 7：阶段 / 动作 / 周期 / 状态
  const { phases, actions, cycles, states } = validateProcessRefs(profile, issues)

  // 步骤 8：生效时间线
  const sortedTimeline = validateTimeline(profile, timelineValidation.items, targetEquipmentId, issues)

  if (issues.hasError) {
    return { ok: false, issues: issues.sorted() }
  }

  // 步骤 9–10：稳定排序的编译结果 + 规范化摘要（F04：摘要含目标设备身份）
  const resolvedRolesSorted = [...resolvedRoles.values()].sort(byKeyAsc((role) => role.roleKey))
  /**
   * F06：设备实例摘要隔离。
   * 只纳入与本次编译计划相关的输入子集：
   *  - 绑定：目标设备 + 目标 Profile 版本；
   *  - 信号能力：目标设备且被本次解析使用的点位；
   *  - 时间线：目标设备 + 目标 Profile 版本（即计划内的 effectiveTimeline）。
   * 其它设备/版本的新增、删除或调整不会改变本设备的摘要。
   */
  const relevantBindings = bindingsValidation.items.filter(
    (binding) => binding.equipmentId === targetEquipmentId && binding.profileVersionId === profile.profileVersionId,
  )
  const usedPointIds = new Set([...resolvedRoles.values()].map((role) => role.pointId))
  const relevantCapabilities = capabilitiesValidation.items.filter(
    (capability) => capability.equipmentId === targetEquipmentId && usedPointIds.has(capability.pointId),
  )

  const canonicalDigest = options.digest.sha256Hex(
    new TextEncoder().encode(
      buildDigestInput({
        equipmentId: targetEquipmentId,
        profile,
        roleBindings: relevantBindings,
        signalCapabilities: relevantCapabilities,
        effectiveTimeline: sortedTimeline,
      }),
    ),
  )

  const plan: CompiledProcessPlan = {
    profileVersionId: profile.profileVersionId,
    templateId: profile.templateId,
    equipmentId: targetEquipmentId,
    schemaVersion: profile.schemaVersion,
    resolvedRoles: resolvedRolesSorted,
    compiledConditions,
    compiledPhases: phases,
    compiledActions: actions,
    compiledCycles: cycles,
    compiledOperatingStates: states,
    effectiveTimeline: sortedTimeline,
    evaluationOrder: order,
    canonicalDigest,
  }

  return { ok: true, plan, warnings: [] }
}
