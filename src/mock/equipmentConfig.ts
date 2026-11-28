import type { EquipmentConfig, SignalPointConfig } from '../models/types'

/** 演示时间参数统一在此集中定义，全部标记为模拟数据 */
export const DEMO_CONSTANTS = {
  /** 生成的历史演示数据窗口（ms） */
  HISTORY_WINDOW_MS: 60 * 60 * 1000,
  /** 趋势分桶粒度 */
  TREND_BUCKET_MS: 5 * 60 * 1000,
  /** 模拟器推进节拍 */
  TICK_MS: 400,
  /** 通信心跳间隔 */
  HEARTBEAT_MS: 3000,
  /** 事件日志上限 */
  MAX_EVENTS: 24000,
  /** 历史查询默认范围 */
  DEFAULT_QUERY_WINDOW_MS: 30 * 60 * 1000,
} as const

const pressTiming = {
  pressMs: [900, 1600] as [number, number],
  holdMs: [350, 900] as [number, number],
  returnMs: [280, 520] as [number, number],
  idleMs: [3400, 7600] as [number, number],
  arcMs: [500, 1000] as [number, number],
  arcIdleMs: [6000, 12000] as [number, number],
  anomalyRate: 0.03,
}

const welderTiming = {
  ...pressTiming,
  arcMs: [520, 1180] as [number, number],
  arcIdleMs: [5200, 11500] as [number, number],
  anomalyRate: 0.05,
}

function pressPoints(
  id: string,
  sensorA: string,
  sensorB: string,
): SignalPointConfig[] {
  return [
    {
      id: `${id}.di01`,
      equipmentId: id,
      channel: 'DI-01',
      name: '开始下压',
      sensorName: sensorA,
      registerType: 'discrete-input',
      address: 0,
      activeLevel: 1,
      triggerEdge: 'rising',
      role: 'cycle-start',
      simulated: false,
      verified: false,
      note: '有效电平与触发边沿待现场核实',
    },
    {
      id: `${id}.di02`,
      equipmentId: id,
      channel: 'DI-02',
      name: '到底/回位',
      sensorName: sensorB,
      registerType: 'discrete-input',
      address: 1,
      activeLevel: 1,
      triggerEdge: 'both',
      role: 'cycle-end',
      simulated: false,
      verified: false,
      note: '“到底”与“回位”的判定条件待现场核实',
    },
  ]
}

function pressConfig(
  index: number,
  name: string,
  host: string,
  sensorA: string,
  sensorB: string,
): EquipmentConfig {
  const id = `press0${index}`
  return {
    id,
    kind: 'press',
    name,
    shortName: `压力机 ${index}`,
    code: `PRS-0${index}`,
    line: '冲压线 A',
    description: '通过两个观测点识别下压动作与到底/回位状态',
    modbus: {
      host,
      port: 502,
      unitId: index,
      pollIntervalMs: 200,
      timeoutMs: 1000,
    },
    points: pressPoints(id, sensorA, sensorB),
    rule: {
      type: 'press',
      version: 'PRESS-RULE-v0.1-demo',
      verified: false,
      startPointId: `${id}.di01`,
      endPointId: `${id}.di02`,
      cycleStartEdge: 'rising',
      endReachedEdge: 'rising',
      endReleasedEdge: 'falling',
      returningGraceMs: 1500,
      minActionMs: 500,
      maxActionMs: 2400,
      staleSignalMs: 45000,
      debounceMs: 40,
      activeLevels: {
        [`${id}.di01`]: 1,
        [`${id}.di02`]: 1,
      },
      labels: {
        idle: '待机',
        pressing: '下压中',
        bottom: '到底',
        returning: '回位（推断）',
        unknown: '状态未知',
      },
    },
    demo: { timing: pressTiming, uptime: 0.99 },
  }
}

const welder: EquipmentConfig = {
  id: 'welder01',
  kind: 'welder',
  name: '对焊机 01',
  shortName: '对焊机 01',
  code: 'WLD-01',
  line: '焊接单元 B',
  description: '以焊弧检测信号的有效起止区间计算焊接持续时间',
  modbus: {
    host: '192.168.10.21',
    port: 502,
    unitId: 21,
    pollIntervalMs: 200,
    timeoutMs: 1000,
  },
  points: [
    {
      id: 'welder01.di01',
      equipmentId: 'welder01',
      channel: 'DI-01',
      name: '焊弧检测',
      sensorName: '焊弧检测模块（待确认型号）',
      registerType: 'discrete-input',
      address: 0,
      activeLevel: 1,
      triggerEdge: 'both',
      role: 'arc-detect',
      simulated: false,
      verified: false,
      note: '其余通道数量未确认，当前仅确认焊弧检测一路信号',
    },
  ],
  rule: {
    type: 'welder',
    version: 'WELDER-RULE-v0.1-demo',
    verified: false,
    arcPointId: 'welder01.di01',
    arcStartEdge: 'rising',
    arcEndEdge: 'falling',
    minArcMs: 300,
    maxArcMs: 1500,
    debounceMs: 60,
    staleSignalMs: 60000,
    activeLevels: { 'welder01.di01': 1 },
    labels: {
      idle: '无焊弧',
      'arc-active': '焊弧有效',
      unknown: '状态未知',
    },
  },
  demo: { timing: welderTiming, uptime: 0.98 },
}

/**
 * 当前 POC 的四台设备（三台压力机 + 一台对焊机）。
 * 压力机复用同一套配置模板，通过参数生成，便于后续增删设备。
 */
export const DEFAULT_EQUIPMENT: EquipmentConfig[] = [
  pressConfig(1, '压力机 01', '192.168.10.11', '下压到位接近开关 A', '到底限位开关 B'),
  pressConfig(2, '压力机 02', '192.168.10.12', '下压到位接近开关 A', '到底限位开关 B'),
  pressConfig(3, '压力机 03', '192.168.10.13', '下压到位接近开关 A', '到底限位开关 B'),
  welder,
]

export const PRESS_IDS = ['press01', 'press02', 'press03']
export const WELDER_IDS = ['welder01']
