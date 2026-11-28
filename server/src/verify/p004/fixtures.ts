import type { PlantConfig } from '../../../../src/models/domain/plantConfig'
import { DEFAULT_EQUIPMENT } from '../../../../src/mock/equipmentConfig'

/**
 * P004 配置夹具（同时用于生成 `server/config/*.json` 示例与自动化验证）
 *
 * T0/T1：用于设备迁移与规则版本切换的时间分界（演示用固定常量）。
 */
export const T0 = Date.UTC(2026, 0, 1, 0, 0, 0)
export const T1 = Date.UTC(2026, 5, 1, 0, 0, 0)
export const T2 = Date.UTC(2026, 8, 1, 0, 0, 0)

const PRESS_RULE_V1 = {
  startEdge: 'rising',
  bottomEdge: 'rising',
  releasedEdge: 'falling',
  returningGraceMs: 1500,
  minActionMs: 500,
  maxActionMs: 2400,
  staleSignalMs: 45000,
  debounceMs: 40,
  verified: false,
}
const PRESS_RULE_V2 = { ...PRESS_RULE_V1, maxActionMs: 3000, minActionMs: 400, staleSignalMs: 60000 }
const WELDER_RULE_V1 = {
  arcStartEdge: 'rising',
  arcEndEdge: 'falling',
  minArcMs: 300,
  maxArcMs: 1500,
  debounceMs: 60,
  staleSignalMs: 60000,
  verified: false,
}

/* ------------------------------------------------------------------ */
/* POC 兼容配置（4 设备 / 7 点位，作为产品默认示例）                     */
/* ------------------------------------------------------------------ */

export function buildPocPlant(): PlantConfig {
  const factoryId = 'factory-yuxiang'
  const workshopId = 'ws-main'
  // 与迁移推导规则一致：按产线名称排序生成 line-1 / line-2
  const pressLineId = 'line-1'
  const welderLineId = 'line-2'
  const points = DEFAULT_EQUIPMENT.flatMap((e) =>
    e.points.map((p) => ({
      pointId: p.id,
      equipmentId: e.id,
      code: p.channel,
      name: p.name,
      signalType: 'boolean' as const,
      role: p.role,
      verified: p.verified,
      metadata: { sensorName: p.sensorName },
    })),
  )

  return {
    configVersion: 'poc-v1',
    createdAt: T0,
    note: 'POC 默认配置：3 台压力机 + 1 台对焊机，共 7 个采集点',
    factories: [
      { factoryId, code: 'YX', name: '宇翔钢圈厂', status: 'active', timezone: 'Asia/Shanghai' },
    ],
    workshops: [{ workshopId, factoryId, code: 'MAIN', name: '主车间', status: 'active' }],
    lines: [
      { lineId: pressLineId, workshopId, code: 'L1', name: '冲压线 A', status: 'active' },
      { lineId: welderLineId, workshopId, code: 'L2', name: '焊接单元 B', status: 'active' },
    ],
    equipmentTypes: [
      { equipmentTypeId: 'type-hydraulic-press', code: 'hydraulic-press', name: '液压压力机', category: 'press' },
      { equipmentTypeId: 'type-butt-welder', code: 'butt-welder', name: '对焊机', category: 'welder' },
    ],
    equipment: DEFAULT_EQUIPMENT.map((e) => ({
      equipmentId: e.id,
      equipmentTypeId: e.kind === 'welder' ? 'type-butt-welder' : 'type-hydraulic-press',
      code: e.code,
      name: e.name,
      status: 'active' as const,
    })),
    assignments: DEFAULT_EQUIPMENT.map((e) => ({
      assignmentId: `asg-${e.id}-poc`,
      equipmentId: e.id,
      lineId: e.kind === 'welder' ? welderLineId : pressLineId,
      effectiveFrom: T0,
      effectiveTo: null,
      note: 'POC 初始归属（按设备实际产线）',
    })),
    collectors: [
      { collectorId: 'collector-poc', name: 'POC 采集器', status: 'active', configVersion: 'poc-v1' },
    ],
    endpoints: DEFAULT_EQUIPMENT.map((e) => ({
      endpointId: `ep-${e.id}`,
      collectorId: 'collector-poc',
      protocol: 'modbus-tcp' as const,
      host: e.modbus.host,
      port: e.modbus.port,
      unitId: e.modbus.unitId,
      pollIntervalMs: e.modbus.pollIntervalMs,
      timeoutMs: e.modbus.timeoutMs,
      status: 'active' as const,
      note: 'POC 一设备一端点（产品模型允许共享/拆分）',
    })),
    channels: DEFAULT_EQUIPMENT.flatMap((e) =>
      e.points.map((p) => ({
        channelId: `ch-${p.id}`,
        endpointId: `ep-${e.id}`,
        registerType: p.registerType,
        address: p.address,
        bit: undefined,
        dataType: 'boolean' as const,
        activeLevel: p.activeLevel,
        debounceMs: 40,
      })),
    ),
    points,
    bindings: points.map((p) => ({
      bindingId: `sb-${p.pointId}-poc`,
      pointId: p.pointId,
      channelId: `ch-${p.pointId}`,
      effectiveFrom: T0,
      effectiveTo: null,
      configVersion: 'poc-v1',
    })),
    ruleDefinitions: [
      {
        ruleId: 'rule-press',
        name: '压力机两信号动作识别',
        equipmentTypeId: 'type-hydraulic-press',
        implementationKey: 'press-v1',
        description: '起点 + 到底/回位',
      },
      {
        ruleId: 'rule-welder',
        name: '对焊机焊弧计时',
        equipmentTypeId: 'type-butt-welder',
        implementationKey: 'welder-v1',
        description: '焊弧有效区间',
      },
    ],
    ruleVersions: [
      {
        ruleVersionId: 'PRESS-RULE-v0.1-demo',
        ruleId: 'rule-press',
        version: 'v0.1-demo',
        schemaVersion: 1,
        parameters: PRESS_RULE_V1,
        verified: false,
        createdAt: T0,
      },
      {
        ruleVersionId: 'WELDER-RULE-v0.1-demo',
        ruleId: 'rule-welder',
        version: 'v0.1-demo',
        schemaVersion: 1,
        parameters: WELDER_RULE_V1,
        verified: false,
        createdAt: T0,
      },
    ],
    equipmentRuleBindings: DEFAULT_EQUIPMENT.map((e) => ({
      bindingId: `erb-${e.id}-poc`,
      equipmentId: e.id,
      ruleVersionId: e.kind === 'welder' ? 'WELDER-RULE-v0.1-demo' : 'PRESS-RULE-v0.1-demo',
      effectiveFrom: T0,
      effectiveTo: null,
      note: 'POC 绑定',
    })),
    roleBindings: DEFAULT_EQUIPMENT.flatMap((e) => {
      if (e.rule.type === 'press') {
        return [
          { bindingId: `srb-${e.id}-start`, equipmentId: e.id, ruleVersionId: e.rule.version, role: 'start', pointId: e.rule.startPointId },
          { bindingId: `srb-${e.id}-bottom`, equipmentId: e.id, ruleVersionId: e.rule.version, role: 'bottom', pointId: e.rule.endPointId },
        ]
      }
      if (e.rule.type === 'welder') {
        return [{ bindingId: `srb-${e.id}-arc`, equipmentId: e.id, ruleVersionId: e.rule.version, role: 'arc', pointId: e.rule.arcPointId }]
      }
      return []
    }),
    phaseDefinitions: [
      { phaseKey: 'pressing', name: '下压中', description: 'DI-01 有效、DI-02 无效', measurementType: 'duration' },
      { phaseKey: 'bottom', name: '到底', description: '两路同时有效', measurementType: 'duration' },
      { phaseKey: 'returning', name: '回位（推断）', description: '到底信号释放后的推断阶段', measurementType: 'duration' },
      { phaseKey: 'arc-active', name: '焊弧有效', description: '焊弧检测有效区间', measurementType: 'duration' },
    ],
  }
}

/* ------------------------------------------------------------------ */
/* 多工厂/多产线/多采集源配置（V1–V7/V10 夹具）                         */
/* ------------------------------------------------------------------ */

export function buildMultiPlant(): PlantConfig {
  const f1 = 'factory-yuxiang'
  const f2 = 'factory-yuxiang-2'
  const w1 = 'ws-f1-main'
  const w2 = 'ws-f2-main'
  const lineA = 'line-f1-a'
  const lineB = 'line-f1-b'
  const lineC = 'line-f2-c'
  const lineD = 'line-f2-d'

  return {
    configVersion: 'plant-v2',
    createdAt: T0,
    note: '多工厂多产线：共享采集端点、单设备双端点、三点位压力机、未配置规则的输送机',
    factories: [
      { factoryId: f1, code: 'YX', name: '宇翔钢圈厂', status: 'active', timezone: 'Asia/Shanghai' },
      { factoryId: f2, code: 'YX2', name: '宇翔二厂', status: 'active', timezone: 'Asia/Shanghai' },
    ],
    workshops: [
      { workshopId: w1, factoryId: f1, code: 'MAIN', name: '一厂主车间', status: 'active' },
      { workshopId: w2, factoryId: f2, code: 'MAIN', name: '二厂主车间', status: 'active' },
    ],
    lines: [
      { lineId: lineA, workshopId: w1, code: 'A', name: '冲压线 A', status: 'active' },
      { lineId: lineB, workshopId: w1, code: 'B', name: '冲压线 B', status: 'active' },
      { lineId: lineC, workshopId: w2, code: 'C', name: '冲压线 C', status: 'active' },
      { lineId: lineD, workshopId: w2, code: 'D', name: '焊接线 D', status: 'active' },
    ],
    equipmentTypes: [
      { equipmentTypeId: 'type-hydraulic-press', code: 'hydraulic-press', name: '液压压力机', category: 'press' },
      { equipmentTypeId: 'type-butt-welder', code: 'butt-welder', name: '对焊机', category: 'welder' },
      { equipmentTypeId: 'type-conveyor', code: 'conveyor', name: '输送机', category: 'conveyor' },
    ],
    equipment: [
      { equipmentId: 'press01', equipmentTypeId: 'type-hydraulic-press', code: 'PRS-01', name: '压力机 01', status: 'active' },
      { equipmentId: 'press02', equipmentTypeId: 'type-hydraulic-press', code: 'PRS-02', name: '压力机 02', status: 'active' },
      { equipmentId: 'press03', equipmentTypeId: 'type-hydraulic-press', code: 'PRS-03', name: '压力机 03', status: 'active' },
      { equipmentId: 'welder01', equipmentTypeId: 'type-butt-welder', code: 'WLD-01', name: '对焊机 01', status: 'active' },
      { equipmentId: 'conveyor01', equipmentTypeId: 'type-conveyor', code: 'CNV-01', name: '输送机 01', status: 'active' },
    ],
    // V7：press02 在 T1 从 A 线迁到 B 线（历史归属仍为 A）
    assignments: [
      { assignmentId: 'asg-press01-a', equipmentId: 'press01', lineId: lineA, effectiveFrom: T0, effectiveTo: null },
      { assignmentId: 'asg-press02-a', equipmentId: 'press02', lineId: lineA, effectiveFrom: T0, effectiveTo: T1, note: '迁移前归属' },
      { assignmentId: 'asg-press02-b', equipmentId: 'press02', lineId: lineB, effectiveFrom: T1, effectiveTo: null, note: 'T1 迁入 B 线' },
      { assignmentId: 'asg-press03-c', equipmentId: 'press03', lineId: lineC, effectiveFrom: T0, effectiveTo: null },
      { assignmentId: 'asg-welder01-d', equipmentId: 'welder01', lineId: lineD, effectiveFrom: T0, effectiveTo: null },
      { assignmentId: 'asg-conveyor01-a', equipmentId: 'conveyor01', lineId: lineA, effectiveFrom: T0, effectiveTo: null },
    ],
    collectors: [
      { collectorId: 'collector-01', name: '一厂采集器', status: 'active', configVersion: 'plant-v2' },
      { collectorId: 'collector-02', name: '二厂采集器', status: 'active', configVersion: 'plant-v2' },
    ],
    endpoints: [
      // V2：一个端点承载 press01 + press02（不同地址段）
      {
        endpointId: 'ep-shared-1',
        collectorId: 'collector-01',
        protocol: 'modbus-tcp',
        host: '127.0.0.1',
        port: 15121,
        unitId: 1,
        pollIntervalMs: 100,
        timeoutMs: 500,
        status: 'active',
        note: '同模块承载 press01(0/1) 与 press02(2/3)',
      },
      // V3：press03 的两个信号来自两个不同端点
      {
        endpointId: 'ep-press03-a',
        collectorId: 'collector-02',
        protocol: 'modbus-tcp',
        host: '127.0.0.1',
        port: 15122,
        unitId: 3,
        pollIntervalMs: 100,
        timeoutMs: 500,
        status: 'active',
        note: 'press03 DI-01',
      },
      {
        endpointId: 'ep-press03-b',
        collectorId: 'collector-02',
        protocol: 'modbus-tcp',
        host: '127.0.0.1',
        port: 15123,
        unitId: 4,
        pollIntervalMs: 120,
        timeoutMs: 600,
        status: 'active',
        note: 'press03 DI-02',
      },
      {
        endpointId: 'ep-welder01',
        collectorId: 'collector-02',
        protocol: 'modbus-tcp',
        host: '127.0.0.1',
        port: 15124,
        unitId: 21,
        pollIntervalMs: 100,
        timeoutMs: 500,
        status: 'active',
      },
      {
        endpointId: 'ep-conveyor01',
        collectorId: 'collector-01',
        protocol: 'modbus-tcp',
        host: '127.0.0.1',
        port: 15125,
        unitId: 31,
        pollIntervalMs: 200,
        timeoutMs: 500,
        status: 'active',
      },
    ],
    channels: [
      { channelId: 'ch-p1-start', endpointId: 'ep-shared-1', registerType: 'discrete-input', address: 0, dataType: 'boolean', activeLevel: 1, debounceMs: 40 },
      { channelId: 'ch-p1-bottom', endpointId: 'ep-shared-1', registerType: 'discrete-input', address: 1, dataType: 'boolean', activeLevel: 1, debounceMs: 40 },
      // V4：press01 扩到 3 DI（新增辅助点位，不影响既有两点位身份）
      { channelId: 'ch-p1-aux', endpointId: 'ep-shared-1', registerType: 'discrete-input', address: 2, dataType: 'boolean', activeLevel: 1, debounceMs: 40 },
      { channelId: 'ch-p2-start', endpointId: 'ep-shared-1', registerType: 'discrete-input', address: 3, dataType: 'boolean', activeLevel: 1, debounceMs: 40 },
      { channelId: 'ch-p2-bottom', endpointId: 'ep-shared-1', registerType: 'discrete-input', address: 4, dataType: 'boolean', activeLevel: 1, debounceMs: 40 },
      { channelId: 'ch-p3-start', endpointId: 'ep-press03-a', registerType: 'discrete-input', address: 0, dataType: 'boolean', activeLevel: 1, debounceMs: 40 },
      { channelId: 'ch-p3-bottom', endpointId: 'ep-press03-b', registerType: 'discrete-input', address: 0, dataType: 'boolean', activeLevel: 1, debounceMs: 40 },
      { channelId: 'ch-w1-arc', endpointId: 'ep-welder01', registerType: 'discrete-input', address: 0, dataType: 'boolean', activeLevel: 1, debounceMs: 60 },
      { channelId: 'ch-c1-run', endpointId: 'ep-conveyor01', registerType: 'discrete-input', address: 0, dataType: 'boolean', activeLevel: 1, debounceMs: 50 },
      { channelId: 'ch-c1-jam', endpointId: 'ep-conveyor01', registerType: 'discrete-input', address: 1, dataType: 'boolean', activeLevel: 1, debounceMs: 50 },
    ],
    points: [
      { pointId: 'press01.di01', equipmentId: 'press01', code: 'DI-01', name: '开始下压', signalType: 'boolean', role: 'cycle-start', verified: false },
      { pointId: 'press01.di02', equipmentId: 'press01', code: 'DI-02', name: '到底/回位', signalType: 'boolean', role: 'cycle-end', verified: false },
      { pointId: 'press01.di03', equipmentId: 'press01', code: 'DI-03', name: '上模到位（新增）', signalType: 'boolean', role: 'aux', verified: false },
      { pointId: 'press02.di01', equipmentId: 'press02', code: 'DI-01', name: '开始下压', signalType: 'boolean', role: 'cycle-start', verified: false },
      { pointId: 'press02.di02', equipmentId: 'press02', code: 'DI-02', name: '到底/回位', signalType: 'boolean', role: 'cycle-end', verified: false },
      { pointId: 'press03.di01', equipmentId: 'press03', code: 'DI-01', name: '开始下压', signalType: 'boolean', role: 'cycle-start', verified: false },
      { pointId: 'press03.di02', equipmentId: 'press03', code: 'DI-02', name: '到底/回位', signalType: 'boolean', role: 'cycle-end', verified: false },
      { pointId: 'welder01.di01', equipmentId: 'welder01', code: 'DI-01', name: '焊弧检测', signalType: 'boolean', role: 'arc-detect', verified: false },
      { pointId: 'conveyor01.di01', equipmentId: 'conveyor01', code: 'DI-01', name: '运行中', signalType: 'boolean', role: 'aux', verified: false },
      { pointId: 'conveyor01.di02', equipmentId: 'conveyor01', code: 'DI-02', name: '堵料', signalType: 'boolean', role: 'aux', verified: false },
    ],
    bindings: [
      { bindingId: 'b-p1-start', pointId: 'press01.di01', channelId: 'ch-p1-start', effectiveFrom: T0, effectiveTo: null, configVersion: 'plant-v2' },
      { bindingId: 'b-p1-bottom', pointId: 'press01.di02', channelId: 'ch-p1-bottom', effectiveFrom: T0, effectiveTo: null, configVersion: 'plant-v2' },
      // V4：新增点位在 T2 之后才接入（旧历史不受影响）
      { bindingId: 'b-p1-aux', pointId: 'press01.di03', channelId: 'ch-p1-aux', effectiveFrom: T2, effectiveTo: null, configVersion: 'plant-v2' },
      { bindingId: 'b-p2-start', pointId: 'press02.di01', channelId: 'ch-p2-start', effectiveFrom: T0, effectiveTo: null, configVersion: 'plant-v2' },
      { bindingId: 'b-p2-bottom', pointId: 'press02.di02', channelId: 'ch-p2-bottom', effectiveFrom: T0, effectiveTo: null, configVersion: 'plant-v2' },
      { bindingId: 'b-p3-start', pointId: 'press03.di01', channelId: 'ch-p3-start', effectiveFrom: T0, effectiveTo: null, configVersion: 'plant-v2' },
      { bindingId: 'b-p3-bottom', pointId: 'press03.di02', channelId: 'ch-p3-bottom', effectiveFrom: T0, effectiveTo: null, configVersion: 'plant-v2' },
      { bindingId: 'b-w1-arc', pointId: 'welder01.di01', channelId: 'ch-w1-arc', effectiveFrom: T0, effectiveTo: null, configVersion: 'plant-v2' },
      { bindingId: 'b-c1-run', pointId: 'conveyor01.di01', channelId: 'ch-c1-run', effectiveFrom: T0, effectiveTo: null, configVersion: 'plant-v2' },
      { bindingId: 'b-c1-jam', pointId: 'conveyor01.di02', channelId: 'ch-c1-jam', effectiveFrom: T0, effectiveTo: null, configVersion: 'plant-v2' },
    ],
    ruleDefinitions: [
      { ruleId: 'rule-press', name: '压力机两信号动作识别', equipmentTypeId: 'type-hydraulic-press', implementationKey: 'press-v1' },
      { ruleId: 'rule-welder', name: '对焊机焊弧计时', equipmentTypeId: 'type-butt-welder', implementationKey: 'welder-v1' },
      // 输送机：只有类型，没有规则实现 → 仅采集（V5）
    ],
    ruleVersions: [
      { ruleVersionId: 'PRESS-RULE-v1', ruleId: 'rule-press', version: 'v1', schemaVersion: 1, parameters: PRESS_RULE_V1, verified: false, createdAt: T0 },
      { ruleVersionId: 'PRESS-RULE-v2', ruleId: 'rule-press', version: 'v2', schemaVersion: 1, parameters: PRESS_RULE_V2, verified: false, createdAt: T2 },
      { ruleVersionId: 'WELDER-RULE-v1', ruleId: 'rule-welder', version: 'v1', schemaVersion: 1, parameters: WELDER_RULE_V1, verified: false, createdAt: T0 },
    ],
    // V6：press03 在 T2 切换到 v2；press01/02 一直 v1
    equipmentRuleBindings: [
      { bindingId: 'erb-p1-v1', equipmentId: 'press01', ruleVersionId: 'PRESS-RULE-v1', effectiveFrom: T0, effectiveTo: null },
      { bindingId: 'erb-p2-v1', equipmentId: 'press02', ruleVersionId: 'PRESS-RULE-v1', effectiveFrom: T0, effectiveTo: null },
      { bindingId: 'erb-p3-v1', equipmentId: 'press03', ruleVersionId: 'PRESS-RULE-v1', effectiveFrom: T0, effectiveTo: T2, note: '切换前' },
      { bindingId: 'erb-p3-v2', equipmentId: 'press03', ruleVersionId: 'PRESS-RULE-v2', effectiveFrom: T2, effectiveTo: null, note: 'T2 切换规则版本' },
      { bindingId: 'erb-w1-v1', equipmentId: 'welder01', ruleVersionId: 'WELDER-RULE-v1', effectiveFrom: T0, effectiveTo: null },
    ],
    roleBindings: [
      // press01 / press02 共用 v1，但角色绑定按设备各自解析
      { bindingId: 'rb-p1-v1-start', equipmentId: 'press01', ruleVersionId: 'PRESS-RULE-v1', role: 'start', pointId: 'press01.di01' },
      { bindingId: 'rb-p1-v1-bottom', equipmentId: 'press01', ruleVersionId: 'PRESS-RULE-v1', role: 'bottom', pointId: 'press01.di02' },
      { bindingId: 'rb-p2-v1-start', equipmentId: 'press02', ruleVersionId: 'PRESS-RULE-v1', role: 'start', pointId: 'press02.di01' },
      { bindingId: 'rb-p2-v1-bottom', equipmentId: 'press02', ruleVersionId: 'PRESS-RULE-v1', role: 'bottom', pointId: 'press02.di02' },
      { bindingId: 'rb-p3-v1-start', equipmentId: 'press03', ruleVersionId: 'PRESS-RULE-v1', role: 'start', pointId: 'press03.di01' },
      { bindingId: 'rb-p3-v1-bottom', equipmentId: 'press03', ruleVersionId: 'PRESS-RULE-v1', role: 'bottom', pointId: 'press03.di02' },
      { bindingId: 'rb-p3-v2-start', equipmentId: 'press03', ruleVersionId: 'PRESS-RULE-v2', role: 'start', pointId: 'press03.di01' },
      { bindingId: 'rb-p3-v2-bottom', equipmentId: 'press03', ruleVersionId: 'PRESS-RULE-v2', role: 'bottom', pointId: 'press03.di02' },
      { bindingId: 'rb-w1-v1-arc', equipmentId: 'welder01', ruleVersionId: 'WELDER-RULE-v1', role: 'arc', pointId: 'welder01.di01' },
    ],
    phaseDefinitions: [
      { phaseKey: 'pressing', name: '下压中', description: '起点有效、到底无效', measurementType: 'duration' },
      { phaseKey: 'bottom', name: '到底', description: '两路同时有效', measurementType: 'duration' },
      { phaseKey: 'returning', name: '回位（推断）', description: '到底释放后的推断', measurementType: 'duration' },
      { phaseKey: 'arc-active', name: '焊弧有效', description: '焊弧检测有效区间', measurementType: 'duration' },
    ],
    oee: {
      shifts: [
        {
          shiftDefinitionId: 'shift-day',
          lineId: lineA,
          code: 'DAY',
          name: '白班',
          startTime: '08:00',
          endTime: '20:00',
          crossesMidnight: false,
          breaks: [{ start: '12:00', end: '13:00', label: '午休' }],
        },
        {
          shiftDefinitionId: 'shift-night',
          lineId: lineA,
          code: 'NIGHT',
          name: '夜班',
          startTime: '20:00',
          endTime: '08:00',
          crossesMidnight: true,
        },
      ],
      shiftInstances: [
        {
          shiftInstanceId: 'si-day-20261128',
          shiftDefinitionId: 'shift-day',
          lineId: lineA,
          startedAt: T2,
          endedAt: T2 + 12 * 3600_000,
        },
      ],
      productionContexts: [
        {
          productionContextId: 'pc-press01-1',
          equipmentId: 'press01',
          effectiveFrom: T2,
          effectiveTo: null,
          productRef: 'RIM-17-A',
          workOrderRef: 'WO-20261128-01',
          plannedCycleMs: 4000,
          targetQuantity: 1800,
          source: 'manual',
        },
      ],
      operatingStates: [
        { stateId: 'os-press01-1', equipmentId: 'press01', state: 'running', source: 'sensor', startedAt: T2, endedAt: T2 + 4 * 3600_000 },
        { stateId: 'os-press01-2', equipmentId: 'press01', state: 'stopped', source: 'manual', startedAt: T2 + 4 * 3600_000, endedAt: T2 + 4.5 * 3600_000, note: '换模' },
      ],
      downtimeReasons: [
        { reasonId: 'dr-changeover', code: 'CHANGEOVER', name: '换模', category: 'planned' },
        { reasonId: 'dr-fault', code: 'FAULT', name: '设备故障', category: 'unplanned' },
      ],
      downtimes: [
        {
          downtimeId: 'dt-press01-1',
          equipmentId: 'press01',
          reasonId: 'dr-changeover',
          startedAt: T2 + 4 * 3600_000,
          endedAt: T2 + 4.5 * 3600_000,
          source: 'manual',
          confirmed: true,
          note: '计划换模',
        },
      ],
      counts: [
        {
          countId: 'cnt-press01-production',
          equipmentId: 'press01',
          kind: 'production',
          quantity: 1200,
          startedAt: T2,
          endedAt: T2 + 8 * 3600_000,
          source: 'plc',
          productionContextId: 'pc-press01-1',
        },
        {
          countId: 'cnt-press01-good',
          equipmentId: 'press01',
          kind: 'good',
          quantity: 1180,
          startedAt: T2,
          endedAt: T2 + 8 * 3600_000,
          source: 'plc',
          productionContextId: 'pc-press01-1',
        },
      ],
      metrics: [
        { metricId: 'metric-oee', key: 'oee', name: 'OEE', unit: 'ratio', description: '设备综合效率（口径待客户确认）' },
        { metricId: 'metric-availability', key: 'availability', name: '时间开动率', unit: 'ratio', description: '运行时间 / 计划时间' },
      ],
      metricRuleVersions: [
        {
          metricRuleVersionId: 'mrv-oee-1',
          metricId: 'metric-oee',
          version: 'v1',
          requires: ['shift', 'operating-state', 'count', 'planned-time'],
          formula: 'availability × performance × quality（口径需与客户确认）',
          verified: false,
          effectiveFrom: T0,
          effectiveTo: null,
        },
      ],
    },
  }
}
