/**
 * 领域模型定义 —— 设备 / 采集点 / 事件 / 状态 / 周期
 *
 * 设计约束（对应任务书）：
 * 1. 设备类型可扩展（kind 联合类型 + 配置驱动规则）；
 * 2. 采集点数量不固定，DI 映射全部来自配置；
 * 3. 不同设备拥有不同的动作模型（PressRuleConfig / WelderRuleConfig）；
 * 4. 所有页面读取同一份事件日志派生的运行时数据，禁止页面内写死数值。
 */

export type DataSourceMode = 'mock' | 'live'

/** 数据质量：好 / 存疑 / 坏 */
export type DataQuality = 'good' | 'uncertain' | 'bad'

/** 触发边沿 */
export type Edge = 'rising' | 'falling' | 'both'

/**
 * 运行时/展示用的设备类别。
 * - `press` / `welder`：存在对应规则实现的既有类别；
 * - `unclassified`：产品模型中存在、但**没有**对应规则实现的设备类型（P004.1 R04）。
 *   权威身份是 `equipment_type_id`，此字段仅为旧 Dashboard/图表适配，禁止据此推断工艺。
 */
export type EquipmentKind = 'press' | 'welder' | 'unclassified'

/** 仅用于确有专用算法的类别（周期只能来自有规则的设备） */
export type LegacyEquipmentKind = 'press' | 'welder'

/** 采集点在动作识别中承担的角色 */
export type SignalRole = 'cycle-start' | 'cycle-end' | 'arc-detect' | 'aux'

export type CommStatus = 'online' | 'degraded' | 'offline'

/** 设备阶段（动作识别结果，非工艺虚构） */
export type PhaseId = 'unknown' | 'idle' | 'pressing' | 'bottom' | 'returning' | 'arc-active'

/* ------------------------------------------------------------------ */
/* 配置                                                                */
/* ------------------------------------------------------------------ */

export interface ModbusChannelConfig {
  host: string
  port: number
  unitId: number
  /** 轮询周期（ms） */
  pollIntervalMs: number
  /** 通信超时（ms） */
  timeoutMs: number
}

export interface SignalPointConfig {
  /** 全局唯一，例如 press01.di01 */
  id: string
  equipmentId: string
  /** 通道标识，例如 DI-01 */
  channel: string
  /** 业务点位名称（演示中可修改） */
  name: string
  /** 现场传感器名称（待核实） */
  sensorName: string
  /** Modbus 寄存器类型 */
  registerType: 'discrete-input' | 'coil' | 'input-register' | 'holding-register'
  /** 寄存器地址（0 基） */
  address: number
  /** 有效电平（待现场核实） */
  activeLevel: 0 | 1
  /** 关注边沿（待现场核实） */
  triggerEdge: Edge
  role: SignalRole
  /** 是否由演示配置新增（非现场确认点位） */
  simulated: boolean
  /** 点位状态标记 */
  verified: boolean
  note?: string
}

interface RuleBase {
  version: string
  /** 现场是否已核实；false 时界面必须显著提示 */
  verified: boolean
  /** 信号有效期，超过即判定数据陈旧 */
  staleSignalMs: number
  /** 去抖时间，用于识别信号抖动异常 */
  debounceMs: number
  /** 点位 -> 有效电平 */
  activeLevels: Record<string, 0 | 1>
  labels: Record<string, string>
}

/** 压力机动作识别规则（配置驱动，未核实前不得写死） */
export interface PressRuleConfig extends RuleBase {
  type: 'press'
  /** 开始下压信号 */
  startPointId: string
  /** 到底/回位信号 */
  endPointId: string
  /** 周期起点边沿 */
  cycleStartEdge: Exclude<Edge, 'both'>
  /** “到底”判定边沿 */
  endReachedEdge: Exclude<Edge, 'both'>
  /** “回位”判定边沿 */
  endReleasedEdge: Exclude<Edge, 'both'>
  /** 到底信号消失后推断为“回位”的窗口，超过则视为待机 */
  returningGraceMs: number
  /** 下压段耗时下限（ms），低于视为异常 */
  minActionMs: number
  /** 下压段耗时上限（ms），高于视为异常 */
  maxActionMs: number
}

/** 对焊机动作识别规则：以焊弧有效区间为唯一定义 */
export interface WelderRuleConfig extends RuleBase {
  type: 'welder'
  arcPointId: string
  arcStartEdge: Exclude<Edge, 'both'>
  arcEndEdge: Exclude<Edge, 'both'>
  /** 过短焊接判定（ms） */
  minArcMs: number
  /** 过长焊接判定（ms） */
  maxArcMs: number
}

/**
 * 未配置规则实现（P004）：只采集原始事件，不产生阶段与周期。
 * 明确区别于"待机"——未知 ≠ 无事发生。
 */
export interface NoRuleConfig extends RuleBase {
  type: 'unconfigured'
  reason: string
  /** 设备类型（便于诊断） */
  equipmentTypeCode?: string
}

export type RuleConfig = PressRuleConfig | WelderRuleConfig | NoRuleConfig

/** 演示模拟参数（明确标记为模拟数据） */
export interface DemoTiming {
  /** 下压段耗时范围 */
  pressMs: [number, number]
  /** 到底保持范围 */
  holdMs: [number, number]
  /** 回位范围 */
  returnMs: [number, number]
  /** 待机间隔范围 */
  idleMs: [number, number]
  /** 焊弧持续范围 */
  arcMs: [number, number]
  /** 焊接间隔范围 */
  arcIdleMs: [number, number]
  /** 异常焊接注入概率 */
  anomalyRate: number
}

export interface EquipmentConfig {
  id: string
  kind: EquipmentKind
  name: string
  shortName: string
  code: string
  line: string
  description: string
  /** 产品级身份（P004.1 R04）：设备类型权威 ID；`kind` 仅作兼容展示 */
  equipmentTypeId?: string
  modbus: ModbusChannelConfig
  points: SignalPointConfig[]
  rule: RuleConfig
  demo: {
    timing: DemoTiming
    /** 长期在线率（模拟） */
    uptime: number
  }
}

/* ------------------------------------------------------------------ */
/* 事件                                                                */
/* ------------------------------------------------------------------ */

export interface EventBase {
  id: string
  equipmentId: string
  /** 观测时间（设备/采集侧），毫秒时间戳。无硬件时间戳时为轮询观测时刻，非物理动作发生时刻 */
  ts: number
  source: DataSourceMode
  quality: DataQuality

  /* ---- P002 统一事件契约字段（可选，向后兼容） ---- */
  /** 契约版本 */
  schemaVersion?: number
  /** 设备侧观测时间，缺省回退到 ts */
  observedAt?: number
  /** 服务端/业务层接收时间（用于时延与缺口判定） */
  receivedAt?: number
  /** 设备内单调序号，用于乱序检测与稳定排序 */
  sequence?: number
  /** 幂等键，同一事实重复投递必须得到同一 dedupeKey */
  dedupeKey?: string
  /** 采集端标识（collector-01 / mock 等） */
  collectorId?: string
  /** 产生该事件时生效的规则版本（仅派生类事件） */
  ruleVersion?: string
}

export interface SignalEvent extends EventBase {
  kind: 'signal'
  pointId: string
  channel: string
  level: 0 | 1
  edge: 'rising' | 'falling'
  /**
   * 事件来源语义（P003.1 F03）：
   *  - `transition`（默认）：观测到真实电平变化，可参与动作/周期识别；
   *  - `snapshot`：首次采集或通信恢复时的电平快照，**不代表期间发生过动作**，
   *    只用于建立电平与质量基线，禁止据此开启/闭合周期。
   */
  origin?: 'transition' | 'snapshot'
}

export interface PhaseEvent extends EventBase {
  kind: 'phase'
  phase: PhaseId
  action: 'enter' | 'exit'
  durationMs?: number
}

export interface CycleEvent extends EventBase {
  kind: 'cycle'
  cycleId: string
  durationMs: number
}

export interface CommEvent extends EventBase {
  kind: 'comm'
  status: CommStatus
  detail: string
  latencyMs?: number
}

export interface AnomalyEvent extends EventBase {
  kind: 'anomaly'
  code: string
  message: string
  severity: 'warning' | 'error'
}

export interface InfoEvent extends EventBase {
  kind: 'info'
  message: string
}

export type EquipmentEvent =
  | SignalEvent
  | PhaseEvent
  | CycleEvent
  | CommEvent
  | AnomalyEvent
  | InfoEvent

/* ------------------------------------------------------------------ */
/* 周期 / 统计                                                         */
/* ------------------------------------------------------------------ */

export type CycleStatus = 'ok' | 'anomaly' | 'incomplete'

export interface CycleSegment {
  key: string
  label: string
  startAt: number
  endAt: number
  durationMs: number
}

export interface CycleRecord {
  id: string
  equipmentId: string
  kind: LegacyEquipmentKind
  seq: number
  startAt: number
  endAt: number
  totalMs: number
  /** 该设备类型的主工艺指标（压力机=下压段耗时，对焊机=焊弧时长） */
  metric: {
    key: string
    label: string
    valueMs: number
  }
  segments: CycleSegment[]
  status: CycleStatus
  statusNote?: string
  quality: DataQuality

  /* ---- P002 可追溯性字段（可选） ---- */
  /** 跨重算稳定的周期键：equipmentId|起点观测时间|规则版本 */
  cycleKey?: string
  /** 产生该周期的规则版本 */
  ruleVersion?: string
  /** 证据事件 ID（原始事实，可回溯） */
  evidenceEventIds?: string[]
}

/** 指标定义：同一 key 在不同设备类型下含义不同，禁止跨类型合并统计 */
export interface MetricDefinition {
  key: string
  label: string
  equipmentKind: LegacyEquipmentKind
  unit: 'ms' | 'count'
  formula: string
  version: string
}

/** 阶段区间记录：由 derive.ts 产出，可追溯到触发事件与规则版本 */
export interface ProcessPhaseRecord {
  id: string
  equipmentId: string
  phase: PhaseId
  enteredAt: number
  /** null 表示流程结束时该阶段仍未闭合 */
  exitedAt: number | null
  durationMs: number
  /** 该阶段是否属于推断（如“回位”） */
  inferred: boolean
  ruleVersion: string
  evidenceEventIds: string[]
  quality: DataQuality
}

export interface DerivedAnomaly {
  id: string
  equipmentId: string
  ts: number
  code: string
  message: string
  severity: 'warning' | 'error'
  source: 'cycle-rule' | 'signal-rule' | 'injected'
}

/* ------------------------------------------------------------------ */
/* 运行时派生状态                                                      */
/* ------------------------------------------------------------------ */

export interface PointRuntimeState {
  level: 0 | 1
  active: boolean
  since: number | null
  quality: DataQuality
}

export interface EquipmentState {
  commStatus: CommStatus
  /** 最后一次成功通信时间 */
  lastCommAt: number | null
  /** 最近一次通信往返耗时 */
  latencyMs: number | null
  /** 通信状态持续时间起点 */
  commSince: number
  /** 当前动作阶段 */
  phase: PhaseId
  phaseLabel: string
  phaseSince: number | null
  /** 该阶段是否属于推断（非直接测量） */
  phaseInferred: boolean
  points: Record<string, PointRuntimeState>
  /** 数据质量 */
  quality: DataQuality
  qualityReason: string | null
  /**
   * 是否处于数据陈旧状态（采集停止 / 记录过期）。
   * `commStatus` 是持久化记录里的最后值；`stale=true` 时它只是历史状态，
   * 界面必须显示"通信中断 / 数据过期"，不得显示为设备通信正常。
   */
  stale: boolean
  /** 当前进行中的周期（未闭合） */
  activeCycle: CycleRecord | null
}

export interface DailyStats {
  signalEvents: number
  cycles: number
  anomalies: number
  /** 主指标平均/最小/最大耗时（ms） */
  metricAvg: number | null
  metricMin: number | null
  metricMax: number | null
  /** 演示口径活动时长占比（0-1），null 表示不适用 */
  activityRatioDemo: number | null
  windowStart: number
  windowEnd: number
}

export interface TrendPoint {
  ts: number
  events: number
  cycles: number
  anomalies: number
  metricAvg: number | null
  activityMs: number
}

export type TimelineType = 'signal' | 'cycle' | 'anomaly' | 'comm' | 'info'

export interface TimelineEntry {
  id: string
  ts: number
  type: TimelineType
  title: string
  detail: string
  tone: 'ok' | 'warn' | 'danger' | 'info' | 'muted'
  meta?: string
}

export interface EquipmentRuntime {
  config: EquipmentConfig
  points: SignalPointConfig[]
  rule: RuleConfig
  state: EquipmentState
  /** 已闭合的阶段区间（与周期同源派生，供持久化与审计） */
  phases: ProcessPhaseRecord[]
  cycles: CycleRecord[]
  anomalies: DerivedAnomaly[]
  timeline: TimelineEntry[]
  stats: DailyStats
  trend: TrendPoint[]
}

/* ------------------------------------------------------------------ */
/* 场景 / 演示控制                                                     */
/* ------------------------------------------------------------------ */

export type ScenarioId = 'normal' | 'idle' | 'comm-loss' | 'anomaly'

export interface ScenarioDefinition {
  id: ScenarioId
  label: string
  description: string
  tone: 'ok' | 'warn' | 'danger' | 'info'
}

export interface CommRuntime {
  status: CommStatus
  since: number
  lastCommAt: number | null
  latencyMs: number | null
  reason: string | null
}

export interface ProviderSnapshot {
  revision: number
  generatedAt: number
  mode: DataSourceMode
  demo: {
    scenarioId: ScenarioId
    scenarioLabel: string
    startedAt: number
    note: string
  }
  scenarios: ScenarioDefinition[]
  equipment: EquipmentRuntime[]
  /** 全局事件日志（升序），历史查询基于此数组 */
  events: EquipmentEvent[]
  /**
   * 服务端数据库累计计数（来自 `/api/v1/health` 的 `counts`，含历史数据）。
   * 与 `equipment[].stats`（本页缓冲/观测窗口口径）**不是同一个口径**，界面必须分别标注。
   */
  dbCounts?: Record<string, number>
}

/* ------------------------------------------------------------------ */
/* 查询入参                                                            */
/* ------------------------------------------------------------------ */

export interface EventQuery {
  equipmentIds?: string[]
  from?: number
  to?: number
  kinds?: EquipmentEvent['kind'][]
  pointIds?: string[]
  qualities?: DataQuality[]
  cycleStatus?: CycleStatus[]
  limit?: number
}
