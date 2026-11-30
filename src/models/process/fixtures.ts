/**
 * P007 · 配置样例（AC-01/02/03/04/05/11/12）
 *
 * 目的：证明冻结 M1–M5 的**结构表达能力**，不证明任何现场工艺口径。
 * 所有样例都是设备无关的配置数据；不含 press/welder 专用代码分支。
 */

import {
  PROCESS_SCHEMA_VERSION,
  type ActionDefinition,
  type ConditionDefinition,
  type EquipmentProcessAssignment,
  type MetricReference,
  type OperatingStateDefinition,
  type ProcessCycleDefinition,
  type ProcessPhaseDefinition,
  type ProcessProfileVersion,
  type ProcessSignalRole,
  type RoleBinding,
  type SignalCapability,
} from './schema'

export interface ProcessFixture {
  /** 验收项编号（AC-01 …） */
  acceptance: string
  title: string
  /** F02：样例对应的目标设备（编译必须显式指定） */
  equipmentId: string
  profile: ProcessProfileVersion
  roleBindings: RoleBinding[]
  signalCapabilities: SignalCapability[]
  effectiveTimeline: EquipmentProcessAssignment[]
}

const PROFILE_ID = (code: string) => `profile-${code}-v1`

function edge(id: string, role: string, direction: 'rising' | 'falling'): ConditionDefinition {
  return {
    conditionId: id,
    type: 'edge',
    arguments: { role, direction },
    onUnknown: 'propagate',
    schemaVersion: PROCESS_SCHEMA_VERSION,
  }
}

function level(id: string, role: string, equals: boolean | number | string): ConditionDefinition {
  return {
    conditionId: id,
    type: 'level',
    arguments: { role, equals },
    onUnknown: 'propagate',
    schemaVersion: PROCESS_SCHEMA_VERSION,
  }
}

function and(id: string, conditions: string[]): ConditionDefinition {
  return {
    conditionId: id,
    type: 'and',
    arguments: { conditions },
    onUnknown: 'propagate',
    schemaVersion: PROCESS_SCHEMA_VERSION,
  }
}

/** 十类条件全量样例（V05 使用）：结构合法、引用闭合 */
export function allTenConditionTypes(): ProcessFixture {
  const profileId = PROFILE_ID('ten-conditions')
  const conditions: ConditionDefinition[] = [
    edge('c-edge-start', 'unit.start', 'rising'),
    edge('c-edge-end', 'unit.end', 'rising'),
    level('c-level-running', 'unit.running', true),
    {
      conditionId: 'c-threshold',
      type: 'threshold',
      arguments: { role: 'unit.torque', operator: 'between', value: 10, upper: 20 },
      onUnknown: 'diagnose',
      schemaVersion: PROCESS_SCHEMA_VERSION,
    },
    and('c-and', ['c-edge-start', 'c-level-running']),
    {
      conditionId: 'c-or',
      type: 'or',
      arguments: { conditions: ['c-edge-end', 'c-threshold'] },
      onUnknown: 'propagate',
      schemaVersion: PROCESS_SCHEMA_VERSION,
    },
    {
      conditionId: 'c-not',
      type: 'not',
      arguments: { condition: 'c-level-running' },
      onUnknown: 'block',
      schemaVersion: PROCESS_SCHEMA_VERSION,
    },
    {
      conditionId: 'c-held-for',
      type: 'held-for',
      arguments: { condition: 'c-level-running', durationMs: 500 },
      onUnknown: 'propagate',
      schemaVersion: PROCESS_SCHEMA_VERSION,
    },
    {
      conditionId: 'c-within',
      type: 'within',
      arguments: { trigger: 'c-edge-start', target: 'c-edge-end', windowMs: 5000 },
      onUnknown: 'propagate',
      schemaVersion: PROCESS_SCHEMA_VERSION,
    },
    {
      conditionId: 'c-sequence',
      type: 'sequence',
      arguments: { conditions: ['c-edge-start', 'c-edge-end'], windowMs: 10000 },
      onUnknown: 'propagate',
      schemaVersion: PROCESS_SCHEMA_VERSION,
    },
    {
      conditionId: 'c-missing-after',
      type: 'missing-after',
      arguments: { trigger: 'c-edge-start', target: 'c-edge-end', deadlineMs: 8000 },
      onUnknown: 'diagnose',
      schemaVersion: PROCESS_SCHEMA_VERSION,
    },
  ]

  const phases: ProcessPhaseDefinition[] = [
    {
      phaseId: 'ph-work',
      name: '作业段',
      startConditionId: 'c-edge-start',
      endConditionId: 'c-edge-end',
      completionPolicy: 'strict',
      timeoutPolicy: 'mark-incomplete',
      observability: 'direct',
      maxDurationMs: 60000,
      requiredEvidenceRoles: ['unit.start', 'unit.end'],
      metricDefinitionIds: ['m-work'],
    },
  ]

  const actions: ActionDefinition[] = [
    {
      actionId: 'act-work',
      name: '一次作业动作',
      startConditionId: 'c-edge-start',
      endConditionId: 'c-edge-end',
      requiredPhaseIds: ['ph-work'],
      countable: true,
      evidencePolicy: 'required',
      overlapPolicy: 'reject',
    },
  ]

  const cycles: ProcessCycleDefinition[] = [
    {
      cycleId: 'cyc-work',
      name: '作业循环',
      startConditionId: 'c-edge-start',
      completionConditionId: 'c-edge-end',
      requiredActionIds: ['act-work'],
      optionalActionIds: [],
      incompletePolicy: 'mark-incomplete',
      countingPolicy: 'candidate',
      quantityPerCycle: 1,
      overlapPolicy: 'reject',
      evidencePolicy: 'required',
    },
  ]

  const operatingStates: OperatingStateDefinition[] = [
    {
      stateKey: 'RUNNING',
      name: '运行',
      entryConditionId: 'c-level-running',
      exitConditionId: 'c-not',
      priority: 10,
      sourcePolicy: 'report-conflict',
      unknownPolicy: 'unknown',
      evidenceRequirement: { requiredRoles: ['unit.running'] },
    },
  ]

  return fixture({
    acceptance: 'M1-ALL',
    title: '十类条件全量结构样例',
    code: 'ten-conditions',
    profileId,
    roles: [
      { roleKey: 'unit.start', name: '启动信号', signalType: 'boolean', required: true },
      { roleKey: 'unit.end', name: '结束信号', signalType: 'boolean', required: true },
      { roleKey: 'unit.running', name: '运行信号', signalType: 'boolean', required: true },
      { roleKey: 'unit.torque', name: '扭矩', signalType: 'number', required: false, unit: 'N·m' },
    ],
    conditions,
    phases,
    actions,
    cycles,
    operatingStates,
    metrics: [{ metricId: 'm-work', name: '作业段时长', unit: 'ms', formulaKey: 'phase-duration' }],
    equipmentId: 'eq-ten',
    bindings: [
      ['unit.start', 'p-ten.start', 'boolean'],
      ['unit.end', 'p-ten.end', 'boolean'],
      ['unit.running', 'p-ten.running', 'boolean'],
      ['unit.torque', 'p-ten.torque', 'number:N·m'],
    ],
  })
}

interface FixtureSpec {
  acceptance: string
  title: string
  code: string
  profileId: string
  roles: readonly ProcessSignalRole[]
  conditions: readonly ConditionDefinition[]
  phases: readonly ProcessPhaseDefinition[]
  actions: readonly ActionDefinition[]
  cycles: readonly ProcessCycleDefinition[]
  operatingStates: readonly OperatingStateDefinition[]
  metrics: readonly MetricReference[]
  equipmentId: string
  /** [roleKey, pointId, capability] */
  bindings: [string, string, 'boolean' | 'number' | string][]
}

function fixture(spec: FixtureSpec): ProcessFixture {
  const createdAt = 1_767_225_600_000 // 固定时间戳（2026-01-01T00:00:00Z），保证样例确定性
  const profile: ProcessProfileVersion = {
    profileVersionId: spec.profileId,
    templateId: `tpl-${spec.code}`,
    revision: 1,
    schemaVersion: PROCESS_SCHEMA_VERSION,
    roles: spec.roles,
    conditions: spec.conditions,
    phases: spec.phases,
    actions: spec.actions,
    cycles: spec.cycles,
    operatingStates: spec.operatingStates,
    metricReferences: spec.metrics,
    contentDigest: '', // 由编译器计算并交叉核对；样例不预置值
    createdAt,
    createdBy: 'p007-fixtures',
  }

  const roleBindings: RoleBinding[] = spec.bindings.map(([roleKey, pointId], index) => ({
    bindingId: `bind-${spec.code}-${index + 1}`,
    equipmentId: spec.equipmentId,
    profileVersionId: spec.profileId,
    roleKey,
    pointId,
  }))

  const signalCapabilities: SignalCapability[] = spec.bindings.map(([, pointId, capability]) => {
    if (capability === 'boolean') {
      return { pointId, equipmentId: spec.equipmentId, signalType: 'boolean', sampleMode: 'polling' }
    }
    if (capability === 'number') {
      return { pointId, equipmentId: spec.equipmentId, signalType: 'number', sampleMode: 'polling', calibrated: true }
    }
    const [, unit] = capability.split(':')
    return {
      pointId,
      equipmentId: spec.equipmentId,
      signalType: 'number',
      unit,
      sampleMode: 'polling',
      // F03：数值阈值条件要求已声明标定；样例显式声明
      calibrated: true,
    }
  })

  const effectiveTimeline: EquipmentProcessAssignment[] = [
    {
      assignmentId: `assign-${spec.code}-1`,
      equipmentId: spec.equipmentId,
      profileVersionId: spec.profileId,
      effectiveFrom: createdAt,
      effectiveTo: null,
    },
  ]

  return {
    acceptance: spec.acceptance,
    title: spec.title,
    equipmentId: spec.equipmentId,
    profile,
    roleBindings,
    signalCapabilities,
    effectiveTimeline,
  }
}

/* ------------------------------------------------------------------ */
/* AC-01 … AC-05 / AC-11 / AC-12                                       */
/* ------------------------------------------------------------------ */

/** AC-01：压力机两个逻辑信号 → 下压 / 到底 两个阶段 + 动作 + 周期 */
export function pressTwoSignals(): ProcessFixture {
  const code = 'press-2pt'
  return fixture({
    acceptance: 'AC-01',
    title: '压力机两个逻辑信号（下压/到底）',
    code,
    profileId: PROFILE_ID(code),
    roles: [
      { roleKey: 'press.start', name: '下压开始', signalType: 'boolean', required: true },
      { roleKey: 'press.bottom', name: '到底到位', signalType: 'boolean', required: true },
    ],
    conditions: [
      edge('c-start-rise', 'press.start', 'rising'),
      edge('c-start-fall', 'press.start', 'falling'),
      edge('c-bottom-rise', 'press.bottom', 'rising'),
      edge('c-bottom-fall', 'press.bottom', 'falling'),
    ],
    phases: [
      {
        phaseId: 'ph-pressing',
        name: '下压段',
        startConditionId: 'c-start-rise',
        endConditionId: 'c-bottom-rise',
        completionPolicy: 'strict',
        timeoutPolicy: 'mark-incomplete',
        observability: 'direct',
        metricDefinitionIds: ['m-stroke'],
      },
      {
        phaseId: 'ph-bottom',
        name: '到底保持',
        startConditionId: 'c-bottom-rise',
        endConditionId: 'c-bottom-fall',
        completionPolicy: 'strict',
        timeoutPolicy: 'mark-incomplete',
        observability: 'direct',
        metricDefinitionIds: [],
      },
    ],
    actions: [
      {
        actionId: 'act-stroke',
        name: '一次下压动作',
        startConditionId: 'c-start-rise',
        endConditionId: 'c-bottom-rise',
        requiredPhaseIds: ['ph-pressing'],
        countable: true,
        evidencePolicy: 'required',
        overlapPolicy: 'reject',
      },
    ],
    cycles: [
      {
        cycleId: 'cyc-stroke',
        name: '下压动作区间',
        startConditionId: 'c-start-rise',
        // 闭合条件由配置提供（不是设备类型默认值）
        completionConditionId: 'c-bottom-fall',
        requiredActionIds: ['act-stroke'],
        incompletePolicy: 'mark-incomplete',
        countingPolicy: 'none',
        overlapPolicy: 'reject',
        evidencePolicy: 'required',
      },
    ],
    operatingStates: [],
    metrics: [{ metricId: 'm-stroke', name: '下压段时长', unit: 'ms', formulaKey: 'phase-duration' }],
    equipmentId: 'eq-press-01',
    bindings: [
      ['press.start', 'press01.di01', 'boolean'],
      ['press.bottom', 'press01.di02', 'boolean'],
    ],
  })
}

/** AC-02：压力机增加上死点信号 → 仅新增角色/条件/阶段 */
export function pressWithTopDeadCenter(): ProcessFixture {
  const base = pressTwoSignals()
  const code = 'press-3pt'
  const profileId = PROFILE_ID(code)
  return fixture({
    acceptance: 'AC-02',
    title: '压力机增加上死点信号（第三个角色）',
    code,
    profileId,
    roles: [...base.profile.roles, { roleKey: 'press.top', name: '上死点', signalType: 'boolean', required: true }],
    conditions: [...base.profile.conditions, edge('c-top-rise', 'press.top', 'rising')],
    phases: [
      ...base.profile.phases,
      {
        phaseId: 'ph-returning',
        name: '回程段（上死点到位）',
        startConditionId: 'c-bottom-fall',
        endConditionId: 'c-top-rise',
        completionPolicy: 'strict',
        timeoutPolicy: 'mark-incomplete',
        observability: 'direct',
        metricDefinitionIds: [],
      },
    ],
    actions: base.profile.actions,
    cycles: [
      {
        ...(base.profile.cycles[0] as ProcessCycleDefinition),
        cycleId: 'cyc-stroke',
        completionConditionId: 'c-top-rise',
      },
    ],
    operatingStates: [],
    metrics: base.profile.metricReferences ?? [],
    equipmentId: 'eq-press-02',
    bindings: [
      ['press.start', 'press02.di01', 'boolean'],
      ['press.bottom', 'press02.di02', 'boolean'],
      ['press.top', 'press02.di03', 'boolean'],
    ],
  })
}

/** AC-03：对焊机仅焊弧一个信号 → 只有可观测弧段，不虚构装夹阶段 */
export function welderArcOnly(): ProcessFixture {
  const code = 'welder-arc'
  return fixture({
    acceptance: 'AC-03',
    title: '对焊机仅焊弧信号',
    code,
    profileId: PROFILE_ID(code),
    roles: [{ roleKey: 'weld.arc', name: '焊弧有效', signalType: 'boolean', required: true }],
    conditions: [edge('c-arc-rise', 'weld.arc', 'rising'), edge('c-arc-fall', 'weld.arc', 'falling')],
    phases: [
      {
        phaseId: 'ph-arc',
        name: '焊弧段',
        startConditionId: 'c-arc-rise',
        endConditionId: 'c-arc-fall',
        completionPolicy: 'strict',
        timeoutPolicy: 'mark-incomplete',
        observability: 'direct',
        metricDefinitionIds: ['m-arc'],
      },
    ],
    actions: [
      {
        actionId: 'act-arc',
        name: '一次焊弧动作',
        startConditionId: 'c-arc-rise',
        endConditionId: 'c-arc-fall',
        requiredPhaseIds: ['ph-arc'],
        countable: true,
        evidencePolicy: 'required',
        overlapPolicy: 'reject',
      },
    ],
    cycles: [
      {
        cycleId: 'cyc-arc',
        name: '焊弧区间',
        startConditionId: 'c-arc-rise',
        completionConditionId: 'c-arc-fall',
        requiredActionIds: ['act-arc'],
        incompletePolicy: 'mark-incomplete',
        countingPolicy: 'none',
        overlapPolicy: 'reject',
        evidencePolicy: 'required',
      },
    ],
    operatingStates: [],
    metrics: [{ metricId: 'm-arc', name: '焊弧时长', unit: 'ms', formulaKey: 'phase-duration' }],
    equipmentId: 'eq-welder-01',
    bindings: [['weld.arc', 'welder01.di01', 'boolean']],
  })
}

/** AC-04：对焊机增加门位/盖板信号 → 追加阶段，不改设备类型 */
export function welderWithDoors(): ProcessFixture {
  const base = welderArcOnly()
  const code = 'welder-arc-door'
  const profileId = PROFILE_ID(code)
  return fixture({
    acceptance: 'AC-04',
    title: '对焊机增加门位/盖板信号',
    code,
    profileId,
    roles: [
      ...base.profile.roles,
      { roleKey: 'weld.door', name: '门位关闭', signalType: 'boolean', required: true },
      { roleKey: 'weld.cover', name: '盖板到位', signalType: 'boolean', required: false },
    ],
    conditions: [
      ...base.profile.conditions,
      edge('c-door-close', 'weld.door', 'rising'),
      level('c-door-open', 'weld.door', false),
      edge('c-cover-close', 'weld.cover', 'rising'),
    ],
    phases: [
      {
        phaseId: 'ph-loading',
        name: '装夹（门位关闭）',
        startConditionId: 'c-cover-close',
        endConditionId: 'c-door-close',
        completionPolicy: 'allow-inferred-end',
        timeoutPolicy: 'mark-incomplete',
        observability: 'direct',
        metricDefinitionIds: [],
      },
      ...base.profile.phases,
      {
        phaseId: 'ph-unloading',
        name: '取件（门位打开）',
        startConditionId: 'c-door-open',
        endConditionId: 'c-door-close',
        completionPolicy: 'allow-inferred-end',
        timeoutPolicy: 'mark-incomplete',
        observability: 'direct',
        metricDefinitionIds: [],
      },
    ],
    actions: base.profile.actions,
    cycles: base.profile.cycles,
    operatingStates: [],
    metrics: base.profile.metricReferences ?? [],
    equipmentId: 'eq-welder-02',
    bindings: [
      ['weld.arc', 'welder02.di01', 'boolean'],
      ['weld.door', 'welder02.di02', 'boolean'],
      ['weld.cover', 'welder02.di03', 'boolean'],
    ],
  })
}

/**
 * AC-05（硬性验收）：第三类设备，仅启动/结束两个逻辑信号。
 * 该样例与压力机/对焊机**无任何代码共享分支**：只用通用角色/条件/阶段/动作/周期。
 */
export function thirdKindDevice(): ProcessFixture {
  const code = 'third-kind'
  return fixture({
    acceptance: 'AC-05',
    title: '第三类设备（清洗槽：启动/结束两点）',
    code,
    profileId: PROFILE_ID(code),
    roles: [
      { roleKey: 'unit.start', name: '启动', signalType: 'boolean', required: true },
      { roleKey: 'unit.end', name: '结束', signalType: 'boolean', required: true },
    ],
    conditions: [edge('c-run-start', 'unit.start', 'rising'), edge('c-run-end', 'unit.end', 'rising')],
    phases: [
      {
        phaseId: 'ph-wash',
        name: '清洗段',
        startConditionId: 'c-run-start',
        endConditionId: 'c-run-end',
        completionPolicy: 'strict',
        timeoutPolicy: 'mark-incomplete',
        observability: 'direct',
        metricDefinitionIds: ['m-wash'],
      },
    ],
    actions: [
      {
        actionId: 'act-wash',
        name: '一次清洗动作',
        startConditionId: 'c-run-start',
        endConditionId: 'c-run-end',
        requiredPhaseIds: ['ph-wash'],
        countable: true,
        evidencePolicy: 'required',
        overlapPolicy: 'reject',
      },
    ],
    cycles: [
      {
        cycleId: 'cyc-wash',
        name: '清洗循环',
        startConditionId: 'c-run-start',
        completionConditionId: 'c-run-end',
        requiredActionIds: ['act-wash'],
        incompletePolicy: 'mark-incomplete',
        countingPolicy: 'requires-confirmation',
        overlapPolicy: 'reject',
        evidencePolicy: 'required',
      },
    ],
    operatingStates: [
      {
        stateKey: 'RUNNING',
        name: '运行',
        entryConditionId: 'c-run-start',
        exitConditionId: 'c-run-end',
        priority: 100,
        sourcePolicy: 'prefer-confirmed',
        unknownPolicy: 'unknown',
        evidenceRequirement: { requiredRoles: ['unit.start'] },
      },
    ],
    metrics: [{ metricId: 'm-wash', name: '清洗段时长', unit: 'ms', formulaKey: 'phase-duration' }],
    equipmentId: 'eq-washer-01',
    bindings: [
      ['unit.start', 'washer01.di01', 'boolean'],
      ['unit.end', 'washer01.di02', 'boolean'],
    ],
  })
}

/** AC-11：更换 I/O 模块 → 逻辑角色不变，仅物理点位绑定改变 */
export function pressTwoSignalsAfterModuleSwap(): ProcessFixture {
  const base = pressTwoSignals()
  return {
    ...base,
    acceptance: 'AC-11',
    title: '压力机更换 I/O 模块（逻辑身份不变）',
    roleBindings: base.roleBindings.map((binding) =>
      binding.roleKey === 'press.start'
        ? { ...binding, bindingId: `${binding.bindingId}-swapped`, pointId: 'press01.di11' }
        : { ...binding, bindingId: `${binding.bindingId}-swapped`, pointId: 'press01.di12' },
    ),
    signalCapabilities: base.signalCapabilities.map((capability) =>
      capability.pointId === 'press01.di01'
        ? { ...capability, pointId: 'press01.di11' }
        : { ...capability, pointId: 'press01.di12' },
    ),
  }
}

/** AC-12：错误配置（结构合法但引用缺失），编译必须明确失败并定位 */
export function invalidProfile(): ProcessFixture {
  const base = pressTwoSignals()
  return {
    ...base,
    acceptance: 'AC-12',
    title: '错误配置（阶段引用不存在的条件）',
    profile: {
      ...base.profile,
      phases: [
        {
          ...(base.profile.phases[0] as ProcessPhaseDefinition),
          startConditionId: 'c-does-not-exist',
        },
        base.profile.phases[1] as ProcessPhaseDefinition,
      ],
    },
  }
}

/* ------------------------------------------------------------------ */
/* F02 · 双设备 / 跨设备错绑（同一 Profile 被多台设备复用）              */
/* ------------------------------------------------------------------ */

/**
 * 同一 Profile 绑定到两台设备（A：press-a01，B：press-b01）。
 * 每台设备各有自己的角色绑定与信号能力；编译必须按目标设备隔离。
 */
export function sharedProfileOnTwoDevices(): {
  profile: ProcessProfileVersion
  roleBindings: RoleBinding[]
  signalCapabilities: SignalCapability[]
  effectiveTimeline: EquipmentProcessAssignment[]
  equipmentA: string
  equipmentB: string
  pointsA: Record<string, string>
  pointsB: Record<string, string>
} {
  const base = pressTwoSignals()
  const equipmentA = 'eq-press-a01'
  const equipmentB = 'eq-press-b01'
  const pointsA = { 'press.start': 'pressA01.di01', 'press.bottom': 'pressA01.di02' }
  const pointsB = { 'press.start': 'pressB01.di01', 'press.bottom': 'pressB01.di02' }

  const roleBindings: RoleBinding[] = [
    ...base.roleBindings.map((binding, index) => ({
      ...binding,
      bindingId: `bind-a-${index + 1}`,
      equipmentId: equipmentA,
      pointId: pointsA[binding.roleKey as keyof typeof pointsA],
    })),
    ...base.roleBindings.map((binding, index) => ({
      ...binding,
      bindingId: `bind-b-${index + 1}`,
      equipmentId: equipmentB,
      pointId: pointsB[binding.roleKey as keyof typeof pointsB],
    })),
  ]

  const signalCapabilities: SignalCapability[] = [
    ...Object.values(pointsA).map((pointId) => ({ pointId, equipmentId: equipmentA, signalType: 'boolean' as const })),
    ...Object.values(pointsB).map((pointId) => ({ pointId, equipmentId: equipmentB, signalType: 'boolean' as const })),
  ]

  const from = base.effectiveTimeline[0].effectiveFrom
  const effectiveTimeline: EquipmentProcessAssignment[] = [
    { assignmentId: 'assign-a', equipmentId: equipmentA, profileVersionId: base.profile.profileVersionId, effectiveFrom: from, effectiveTo: null },
    { assignmentId: 'assign-b', equipmentId: equipmentB, profileVersionId: base.profile.profileVersionId, effectiveFrom: from, effectiveTo: null },
  ]

  return { profile: base.profile, roleBindings, signalCapabilities, effectiveTimeline, equipmentA, equipmentB, pointsA, pointsB }
}

/** F02 反例：设备 A 的绑定指向设备 B 的点位（跨设备错绑） */
export function crossDeviceMisbinding(): {
  profile: ProcessProfileVersion
  roleBindings: RoleBinding[]
  signalCapabilities: SignalCapability[]
  effectiveTimeline: EquipmentProcessAssignment[]
  equipmentA: string
} {
  const shared = sharedProfileOnTwoDevices()
  const roleBindings = shared.roleBindings.map((binding) =>
    binding.equipmentId === shared.equipmentA && binding.roleKey === 'press.bottom'
      ? { ...binding, pointId: shared.pointsB['press.bottom'] }
      : binding,
  )
  return {
    profile: shared.profile,
    roleBindings,
    signalCapabilities: shared.signalCapabilities,
    effectiveTimeline: shared.effectiveTimeline,
    equipmentA: shared.equipmentA,
  }
}
