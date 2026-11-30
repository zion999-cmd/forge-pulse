/**
 * P007 · 工艺配置编译器
 *
 * 唯一入口：`compileProcessProfile(profile, roleBindings, signalCapabilities, effectiveTimeline, options)`
 *
 * 编译过程固定为 P007 §5.1 的十步；纯函数：
 *  - 不读数据库/文件/网络，不用 Date.now()/随机数/隐藏全局状态；
 *  - 不修改入参（调用方可用 Object.freeze 验证）；
 *  - 失败时只返回结构化 issues，绝不返回"部分可执行"的 plan。
 *
 * 本模块**不做条件求值**，只校验结构、引用与时间线，并产出确定性执行计划。
 */

import {
  ISSUE_CODES,
  conditionDependencies,
  conditionRoles,
  processValidationUtils,
  validateProcessProfile,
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
}

const { isObject, isNonEmptyString, isPositiveInt, isFiniteNumber, oneOf } = processValidationUtils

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

/* ------------------------------------------------------------------ */
/* 步骤 1–3：结构、ID、角色                                            */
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
/* 步骤 4：设备实例角色绑定                                             */
/* ------------------------------------------------------------------ */

function validateBindings(
  profile: ProcessProfileVersion,
  roleIndex: Map<string, ProcessProfileVersion['roles'][number]>,
  bindings: readonly RoleBinding[],
  capabilities: readonly SignalCapability[],
  issues: Issues,
): Map<string, ResolvedRole> {
  const capabilityIndex = new Map<string, SignalCapability>()
  capabilities.forEach((capability, index) => {
    if (!isNonEmptyString(capability?.pointId)) {
      issues.push(ISSUE_CODES.SIGNAL_POINT_NOT_FOUND, `signalCapabilities[${index}].pointId`, '信号能力缺少 pointId')
      return
    }
    capabilityIndex.set(capability.pointId, capability)
  })

  const appliable = bindings.filter((binding) => binding.profileVersionId === profile.profileVersionId)
  const byRole = new Map<string, RoleBinding[]>()
  appliable.forEach((binding, index) => {
    const path = `roleBindings[${index}]`
    if (!isNonEmptyString(binding.roleKey)) {
      issues.push(ISSUE_CODES.ROLE_NOT_FOUND, `${path}.roleKey`, 'roleKey 缺失')
      return
    }
    if (!roleIndex.has(binding.roleKey)) {
      issues.push(ISSUE_CODES.ROLE_NOT_FOUND, `${path}.roleKey`, `绑定了 Profile 中不存在的角色 ${binding.roleKey}`, binding.roleKey)
      return
    }
    if (!isNonEmptyString(binding.pointId)) {
      issues.push(ISSUE_CODES.SIGNAL_POINT_NOT_FOUND, `${path}.pointId`, 'pointId 缺失')
      return
    }
    const list = byRole.get(binding.roleKey) ?? []
    list.push(binding)
    byRole.set(binding.roleKey, list)
  })

  const resolved = new Map<string, ResolvedRole>()

  for (const [roleKey, role] of roleIndex) {
    const candidates = byRole.get(roleKey) ?? []
    if (candidates.length === 0) {
      if (role.required) {
        issues.push(
          ISSUE_CODES.ROLE_BINDING_MISSING,
          `roles.${roleKey}`,
          `必需角色 ${roleKey} 没有有效绑定`,
          roleKey,
        )
      }
      continue
    }
    if (candidates.length > 1) {
      issues.push(
        ISSUE_CODES.ROLE_BINDING_CONFLICT,
        `roles.${roleKey}`,
        `角色 ${roleKey} 存在 ${candidates.length} 个生效绑定`,
        roleKey,
        candidates.map((c) => c.bindingId),
      )
    }
    const binding = candidates[0]
    const capability = capabilityIndex.get(binding.pointId)
    if (!capability) {
      issues.push(
        ISSUE_CODES.SIGNAL_POINT_NOT_FOUND,
        `roles.${roleKey}.pointId`,
        `绑定点位 ${binding.pointId} 不存在于信号能力清单`,
        roleKey,
        [binding.pointId],
      )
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
/* 步骤 5–6：条件参数与引用、DAG                                        */
/* ------------------------------------------------------------------ */

function validateConditions(
  profile: ProcessProfileVersion,
  roleIndex: Map<string, ProcessProfileVersion['roles'][number]>,
  issues: Issues,
): { compiled: CompiledCondition[]; order: string[] } {
  const byId = new Map<string, ConditionDefinition>()
  profile.conditions.forEach((condition) => byId.set(condition.conditionId, condition))

  // 角色引用 & 引用存在性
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
    if (condition.onUnknown !== undefined && !oneOf(['propagate', 'block', 'diagnose'] as const, condition.onUnknown)) {
      issues.push(
        ISSUE_CODES.CONDITION_ARGUMENT_INVALID,
        `conditions[${index}].onUnknown`,
        `onUnknown 非法：${String(condition.onUnknown)}`,
        condition.conditionId,
      )
    }
  })

  // DAG 环检测（含自引用）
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
      const deps = [...conditionDependencies(condition)].sort()
      for (const dependency of deps) {
        if (byId.has(dependency)) visit(dependency, [...stack, id])
      }
    }
    state.set(id, 'done')
    order.push(id)
  }

  for (const id of [...byId.keys()].sort()) visit(id, [])

  const compiled: CompiledCondition[] = profile.conditions.map((condition) => ({
    conditionId: condition.conditionId,
    type: condition.type,
    dependsOn: [...conditionDependencies(condition)],
    referencedRoles: [...conditionRoles(condition)],
    arguments: condition.arguments as unknown as Readonly<Record<string, unknown>>,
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

  const phases: CompiledPhase[] = profile.phases.map((phase: ProcessPhaseDefinition, index) => {
    const base = `phases[${index}]`
    needCondition(phase.startConditionId, `${base}.startConditionId`, phase.phaseId)
    needCondition(phase.endConditionId, `${base}.endConditionId`, phase.phaseId)
    if (phase.abortConditionId !== undefined) {
      needCondition(phase.abortConditionId, `${base}.abortConditionId`, phase.phaseId)
    }
    if (!oneOf(['strict', 'allow-inferred-end'] as const, phase.completionPolicy)) {
      issues.push(ISSUE_CODES.PROCESS_POLICY_INVALID, `${base}.completionPolicy`, `completionPolicy 非法`, phase.phaseId)
    }
    if (!oneOf(['mark-incomplete', 'raise-provisional-anomaly'] as const, phase.timeoutPolicy)) {
      issues.push(ISSUE_CODES.PROCESS_POLICY_INVALID, `${base}.timeoutPolicy`, `timeoutPolicy 非法`, phase.phaseId)
    }
    if (!oneOf(['direct', 'inferred', 'unobservable'] as const, phase.observability)) {
      issues.push(ISSUE_CODES.PROCESS_POLICY_INVALID, `${base}.observability`, `observability 非法`, phase.phaseId)
    }
    if (phase.maxDurationMs !== undefined && !isPositiveInt(phase.maxDurationMs)) {
      issues.push(ISSUE_CODES.PROCESS_POLICY_INVALID, `${base}.maxDurationMs`, `maxDurationMs 必须是正整数`, phase.phaseId)
    }
    if (!Array.isArray(phase.metricDefinitionIds)) {
      issues.push(ISSUE_CODES.PROCESS_POLICY_INVALID, `${base}.metricDefinitionIds`, `metricDefinitionIds 必须是数组`, phase.phaseId)
    } else {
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
    }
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
      requiredEvidenceRoles: [...(phase.requiredEvidenceRoles ?? [])],
      metricDefinitionIds: [...phase.metricDefinitionIds],
    }
  })

  const actions: CompiledAction[] = profile.actions.map((action: ActionDefinition, index) => {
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
    if (typeof action.countable !== 'boolean') {
      issues.push(ISSUE_CODES.PROCESS_POLICY_INVALID, `${base}.countable`, `countable 必须是 boolean`, action.actionId)
    }
    if (!oneOf(['required', 'optional'] as const, action.evidencePolicy)) {
      issues.push(ISSUE_CODES.PROCESS_POLICY_INVALID, `${base}.evidencePolicy`, `evidencePolicy 非法`, action.actionId)
    }
    if (!oneOf(['reject', 'mark-ambiguous', 'allow-distinct-instance'] as const, action.overlapPolicy)) {
      issues.push(ISSUE_CODES.PROCESS_POLICY_INVALID, `${base}.overlapPolicy`, `overlapPolicy 非法`, action.actionId)
    }
    return {
      actionId: action.actionId,
      name: action.name,
      startConditionId: action.startConditionId,
      endConditionId: action.endConditionId,
      requiredPhaseIds: [...action.requiredPhaseIds],
      countable: action.countable,
      evidencePolicy: action.evidencePolicy,
      overlapPolicy: action.overlapPolicy,
    }
  })

  const cycles: CompiledCycle[] = profile.cycles.map((cycle: ProcessCycleDefinition, index) => {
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

    if (!oneOf(['none', 'candidate', 'requires-confirmation'] as const, cycle.countingPolicy)) {
      issues.push(ISSUE_CODES.PROCESS_POLICY_INVALID, `${base}.countingPolicy`, `countingPolicy 非法`, cycle.cycleId)
    }
    if (!oneOf(['mark-incomplete', 'raise-provisional-anomaly'] as const, cycle.incompletePolicy)) {
      issues.push(ISSUE_CODES.PROCESS_POLICY_INVALID, `${base}.incompletePolicy`, `incompletePolicy 非法`, cycle.cycleId)
    }
    if (!oneOf(['reject', 'mark-ambiguous', 'allow-distinct-instance'] as const, cycle.overlapPolicy)) {
      issues.push(ISSUE_CODES.PROCESS_POLICY_INVALID, `${base}.overlapPolicy`, `overlapPolicy 非法`, cycle.cycleId)
    }
    if (!oneOf(['required', 'optional'] as const, cycle.evidencePolicy)) {
      issues.push(ISSUE_CODES.PROCESS_POLICY_INVALID, `${base}.evidencePolicy`, `evidencePolicy 非法`, cycle.cycleId)
    }

    if (cycle.quantityPerCycle !== undefined) {
      if (!isFiniteNumber(cycle.quantityPerCycle) || cycle.quantityPerCycle < 0) {
        issues.push(ISSUE_CODES.PROCESS_POLICY_INVALID, `${base}.quantityPerCycle`, `quantityPerCycle 必须是非负有限数值`, cycle.cycleId)
      }
      if (cycle.countingPolicy === 'none') {
        issues.push(
          ISSUE_CODES.PROCESS_POLICY_INVALID,
          `${base}.quantityPerCycle`,
          `countingPolicy=none 时不得配置 quantityPerCycle（周期不等于产量）`,
          cycle.cycleId,
        )
      }
    }

    return {
      cycleId: cycle.cycleId,
      name: cycle.name,
      startConditionId: cycle.startConditionId,
      completionConditionId: cycle.completionConditionId,
      requiredActionIds: [...cycle.requiredActionIds],
      optionalActionIds: [...(cycle.optionalActionIds ?? [])],
      incompletePolicy: cycle.incompletePolicy,
      countingPolicy: cycle.countingPolicy,
      quantityPerCycle: cycle.quantityPerCycle ?? null,
      overlapPolicy: cycle.overlapPolicy,
      evidencePolicy: cycle.evidencePolicy,
    }
  })

  const states: CompiledOperatingState[] = profile.operatingStates.map((state, index) => {
    const base = `operatingStates[${index}]`
    needCondition(state.entryConditionId, `${base}.entryConditionId`, state.stateKey)
    needCondition(state.exitConditionId, `${base}.exitConditionId`, state.stateKey)
    if (!isFiniteNumber(state.priority)) {
      issues.push(ISSUE_CODES.PROCESS_POLICY_INVALID, `${base}.priority`, `priority 必须是有限数值`, state.stateKey)
    }
    if (!oneOf(['authoritative', 'prefer-confirmed', 'report-conflict'] as const, state.sourcePolicy)) {
      issues.push(ISSUE_CODES.PROCESS_POLICY_INVALID, `${base}.sourcePolicy`, `sourcePolicy 非法`, state.stateKey)
    }
    if (!oneOf(['unknown', 'hold-with-stale-flag'] as const, state.unknownPolicy)) {
      issues.push(ISSUE_CODES.PROCESS_POLICY_INVALID, `${base}.unknownPolicy`, `unknownPolicy 非法`, state.stateKey)
    }
    const requirement = state.evidenceRequirement
    if (!isObject(requirement) || !Array.isArray(requirement.requiredRoles)) {
      issues.push(
        ISSUE_CODES.PROCESS_POLICY_INVALID,
        `${base}.evidenceRequirement`,
        `evidenceRequirement 必须包含 requiredRoles: string[]`,
        state.stateKey,
      )
    } else {
      requirement.requiredRoles.forEach((roleKey, rIndex) => {
        if (!isNonEmptyString(roleKey) || !roleKeys.has(roleKey)) {
          issues.push(
            ISSUE_CODES.ROLE_NOT_FOUND,
            `${base}.evidenceRequirement.requiredRoles[${rIndex}]`,
            `运行状态 ${state.stateKey} 引用不存在的角色 ${String(roleKey)}`,
            state.stateKey,
            [String(roleKey)],
          )
        }
      })
    }
    return {
      stateKey: state.stateKey,
      name: state.name,
      entryConditionId: state.entryConditionId,
      exitConditionId: state.exitConditionId,
      priority: state.priority,
      sourcePolicy: state.sourcePolicy,
      unknownPolicy: state.unknownPolicy,
      requiredRoles: [...(requirement.requiredRoles as string[])],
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
  issues: Issues,
): EquipmentProcessAssignment[] {
  const rows = [...timeline]
  rows.forEach((row, index) => {
    const path = `effectiveTimeline[${index}]`
    if (!isNonEmptyString(row?.assignmentId)) issues.push(ISSUE_CODES.PROFILE_FIELD_INVALID, `${path}.assignmentId`, 'assignmentId 缺失')
    if (!isNonEmptyString(row?.equipmentId)) issues.push(ISSUE_CODES.PROFILE_FIELD_INVALID, `${path}.equipmentId`, 'equipmentId 缺失')
    if (row?.profileVersionId !== profile.profileVersionId) {
      issues.push(
        ISSUE_CODES.PROCESS_REFERENCE_MISSING,
        `${path}.profileVersionId`,
        `时间线引用的 Profile ${String(row?.profileVersionId)} 与编译目标不一致`,
        row?.assignmentId,
      )
    }
    if (!isFiniteNumber(row?.effectiveFrom)) {
      issues.push(ISSUE_CODES.EFFECTIVE_INTERVAL_INVALID, `${path}.effectiveFrom`, 'effectiveFrom 必须是有限数值')
      return
    }
    if (row.effectiveTo !== null && !isFiniteNumber(row.effectiveTo)) {
      issues.push(ISSUE_CODES.EFFECTIVE_INTERVAL_INVALID, `${path}.effectiveTo`, 'effectiveTo 必须是有限数值或 null')
      return
    }
    if (row.effectiveTo !== null && row.effectiveTo <= row.effectiveFrom) {
      issues.push(
        ISSUE_CODES.EFFECTIVE_INTERVAL_INVALID,
        `${path}`,
        `半开区间 [${row.effectiveFrom}, ${row.effectiveTo}) 非法：to 必须大于 from`,
        row.assignmentId,
      )
    }
  })

  // 同设备重叠检测（半开区间：[from, to)）
  const byEquipment = new Map<string, EquipmentProcessAssignment[]>()
  for (const row of rows) {
    const list = byEquipment.get(row.equipmentId) ?? []
    list.push(row)
    byEquipment.set(row.equipmentId, list)
  }
  for (const [equipmentId, list] of byEquipment) {
    const sorted = [...list].sort((a, b) => a.effectiveFrom - b.effectiveFrom)
    for (let i = 1; i < sorted.length; i += 1) {
      const prev = sorted[i - 1]
      const current = sorted[i]
      const prevTo = prev.effectiveTo ?? Number.POSITIVE_INFINITY
      if (current.effectiveFrom < prevTo) {
        issues.push(
          ISSUE_CODES.EFFECTIVE_INTERVAL_OVERLAP,
          `effectiveTimeline.${equipmentId}`,
          `设备 ${equipmentId} 的生效区间重叠：[${prev.effectiveFrom}, ${prevTo}) 与 [${current.effectiveFrom}, ${current.effectiveTo ?? '∞'})`,
          equipmentId,
          [prev.assignmentId, current.assignmentId],
        )
      }
    }
  }

  return rows.sort((a, b) =>
    a.equipmentId === b.equipmentId ? a.effectiveFrom - b.effectiveFrom : a.equipmentId < b.equipmentId ? -1 : 1,
  )
}

/* ------------------------------------------------------------------ */
/* 主入口                                                             */
/* ------------------------------------------------------------------ */

export function compileProcessProfile(
  rawProfile: ProcessProfileVersion,
  roleBindings: readonly RoleBinding[],
  signalCapabilities: readonly SignalCapability[],
  effectiveTimeline: readonly EquipmentProcessAssignment[],
  options: CompileOptions,
): CompileResult {
  const issues = new Issues()

  // 步骤 1–2：Schema 与结构、ID 唯一性（运行时校验，不仅依赖 TS 类型）
  const validated = validateProcessProfile(rawProfile)
  for (const issue of validated.issues) {
    if (issue.severity === 'error') {
      issues.push(issue.code, issue.path, issue.message, issue.entityId, issue.relatedIds ? [...issue.relatedIds] : undefined)
    }
  }
  if (!validated.profile || issues.hasError) {
    return { ok: false, issues: issues.sorted() }
  }
  const profile = validated.profile

  // 步骤 3–4：角色与设备实例绑定
  const roleIndex = validateRoles(profile, issues)
  const resolvedRoles = validateBindings(profile, roleIndex, roleBindings, signalCapabilities, issues)

  // 步骤 5–6：条件参数、引用与 DAG
  const { compiled: compiledConditions, order } = validateConditions(profile, roleIndex, issues)

  // 步骤 7：阶段 / 动作 / 周期 / 状态
  const { phases, actions, cycles, states } = validateProcessRefs(profile, issues)

  // 步骤 8：生效时间线
  const sortedTimeline = validateTimeline(profile, effectiveTimeline, issues)

  if (issues.hasError) {
    return { ok: false, issues: issues.sorted() }
  }

  // 步骤 9–10：稳定排序的编译结果 + 规范化摘要
  const resolvedRolesSorted = [...resolvedRoles.values()].sort((a, b) => (a.roleKey < b.roleKey ? -1 : 1))
  const canonicalDigest = options.digest.sha256Hex(
    new TextEncoder().encode(
      buildDigestInput({ profile, roleBindings, signalCapabilities, effectiveTimeline: sortedTimeline }),
    ),
  )

  const plan: CompiledProcessPlan = {
    profileVersionId: profile.profileVersionId,
    templateId: profile.templateId,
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
