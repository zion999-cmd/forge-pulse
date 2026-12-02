/**
 * P011 W1 · 数据来源契约（配置期）
 *
 * 三个**独立**概念，禁止互相推断：
 *  1. `ConfigDataSourceMode`：**配置期**声明的采集来源模式（SIMULATION = 软件模拟从站；FIELD = 现场设备）；
 *  2. `FieldVerificationStatus`：该配置/设备是否经**现场验证**（与 mode 无关；SIMULATION 恒为未验证）；
 *  3. **事件实际来源**：某条事件在采集时刻的真实来源（历史事件不得用"当前设备模式"反推）。
 *
 * 现状（W1 核查结论）：
 *  - `signal_event` 表当前**没有**来源列（`source` / `simulated` 未持久化），因此第 3 点
 *    **尚不能**按事件精确回答；W1 只提供兼容契约与投影函数，不重构事件账本。
 *  - 事件级来源持久化属 **W2 依赖**（见 `EVENT_SOURCE_PERSISTENCE_GAP`）。
 */

export const CONFIG_DATA_SOURCE_MODES = ['SIMULATION', 'FIELD'] as const
export type ConfigDataSourceMode = (typeof CONFIG_DATA_SOURCE_MODES)[number]

export const FIELD_VERIFICATION_STATUSES = ['VERIFIED', 'NOT_VERIFIED'] as const
export type FieldVerificationStatus = (typeof FIELD_VERIFICATION_STATUSES)[number]

export interface DataSourceDeclaration {
  /** 配置期声明的来源模式 */
  mode: ConfigDataSourceMode
  /** 现场验证状态（独立于 mode） */
  fieldVerified: boolean
  /** 声明依据（可审计的自由文本，例如"P011 Demo 种子"/"现场联调单号"） */
  basis: string
}

/** 事件级实际来源（采集时刻）：与配置期模式无关，必须随事件持久化才能回答历史问题 */
export type EventActualSource = 'SIMULATION' | 'FIELD' | 'UNKNOWN'

/**
 * **已知缺口（W1 不实施）**：`signal_event` 无来源列，历史事件的实际来源无法回答。
 * 兼容规则（W1 采用）：
 *  - 配置期 `SIMULATION` 时可声明"该设备的**采集通道**为模拟"，但不得把历史事件标记为模拟；
 *  - 任何"该事件来自模拟"的断言必须来自**事件级证据**；缺口闭合前历史事件一律 `UNKNOWN`。
 */
export const EVENT_SOURCE_PERSISTENCE_GAP = {
  code: 'W1-EVENT-SOURCE-NOT-PERSISTED',
  table: 'signal_event',
  missingColumns: ['source_mode', 'simulated'],
  consequence: '历史事件的实际来源无法按事件回答；不得用当前设备模式反推',
  owner: 'W2',
  resolution: '前向迁移增加事件来源列 + 采集端写入（W2 范围内设计；W1 不擅自重构事件账本）',
} as const

/** 缺省声明：未显式声明时按"未验证的模拟"处理，避免把未知来源当成现场实测 */
export const DEFAULT_DATA_SOURCE_DECLARATION: DataSourceDeclaration = {
  mode: 'SIMULATION',
  fieldVerified: false,
  basis: '未显式声明来源（按模拟、未现场验证处理）',
}

export function isConfigDataSourceMode(value: unknown): value is ConfigDataSourceMode {
  return typeof value === 'string' && (CONFIG_DATA_SOURCE_MODES as readonly string[]).includes(value)
}

/**
 * 解析声明（fail-closed）：
 *  - 未知 mode → 视为 `SIMULATION` 且 `fieldVerified=false`（绝不默认成 FIELD）；
 *  - `SIMULATION` 恒 `fieldVerified=false`（模拟输入不可能完成现场验证）。
 */
export function resolveDataSourceDeclaration(input: {
  mode?: unknown
  fieldVerified?: unknown
  basis?: unknown
}): { declaration: DataSourceDeclaration; warnings: readonly string[] } {
  const warnings: string[] = []
  const mode = isConfigDataSourceMode(input.mode) ? input.mode : 'SIMULATION'
  if (input.mode !== undefined && !isConfigDataSourceMode(input.mode)) {
    warnings.push(`未知数据源模式 ${String(input.mode)}：按 SIMULATION 处理（禁止默认视为现场）`)
  }
  let fieldVerified = input.fieldVerified === true
  if (mode === 'SIMULATION' && fieldVerified) {
    warnings.push('SIMULATION 声明不得标记 fieldVerified=true：已强制回退为未验证')
    fieldVerified = false
  }
  const basis =
    typeof input.basis === 'string' && input.basis.trim().length > 0 ? input.basis.trim() : DEFAULT_DATA_SOURCE_DECLARATION.basis
  return { declaration: { mode, fieldVerified, basis }, warnings }
}

/** 事件来源投影：缺口未闭合前恒 `UNKNOWN`（不得用配置期 mode 反推历史事件） */
export function eventActualSourceOf(_input: { configMode: ConfigDataSourceMode }): EventActualSource {
  return 'UNKNOWN'
}

/** UI 展示标签（W3 使用）：必须同时展示 mode 与验证状态，禁止合并成"实时/真实" */
export function dataSourceLabel(declaration: DataSourceDeclaration): { mode: string; verified: string } {
  return {
    mode: declaration.mode === 'SIMULATION' ? '模拟数据' : '现场数据',
    verified: declaration.fieldVerified ? '已现场验证' : '未现场验证',
  }
}
