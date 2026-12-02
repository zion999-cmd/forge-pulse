/**
 * P011 W1 · Demo 演示种子（**显式、幂等、不覆盖既有配置**）
 *
 * 背景（W0-G3 实测）：`Repository.upsertEquipment()` 每次启动都会把既有设备行（含 `rule_version`）
 * 覆盖回 Demo 值，与"不得每次启动覆盖已批准配置"冲突。
 *
 * 本模块的规则：
 *  1. **演示必须显式**：仅当 `FORGEPULSE_DEMO_SEED=1`（或显式传入 `allowDemo: true`）才装载；
 *  2. **生产不得自动装载**：PostgreSQL + 未显式开启 → 直接拒绝（返回 `DEMO_REFUSED_PRODUCTION`）；
 *  3. **空库才初始化**：`equipment` 已有任何行 → `SKIPPED_NON_EMPTY`（零写入，不补设备/规则/点位）；
 *     库中已有任何 `config_version` → `SKIPPED_CONFIG_PRESENT`（不得与已发布/生效配置混合）；
 *  4. **不重复设备**：统一用 `insert-if-missing`（不是 upsert），并额外记录本次装载结果；
 *  5. **标注来源**：`equipment` 表当前**没有** metadata 列（W0 已记录），因此来源声明随
 *     `DemoSeedResult.dataSource` 返回并进入启动日志；**不在 W1 擅自加列**（事件/设备级来源持久化归 W2）；
 *  6. 不写 `config_version`（演示种子不是"已发布配置"，发布归 W2）。
 */

import type { SqlDatabase } from '../db/database'
import type { EquipmentConfig } from '../../../src/models/types'
import { DEFAULT_EQUIPMENT } from '../../../src/mock/equipmentConfig'
import {
  DEFAULT_DATA_SOURCE_DECLARATION,
  resolveDataSourceDeclaration,
  type DataSourceDeclaration,
} from '../../../src/models/domain/dataSource'

export const DEMO_SEED_ENV = 'FORGEPULSE_DEMO_SEED'

export type DemoSeedStatus =
  | 'SEEDED'
  /** 库中已有设备 → **不做任何写入**（不补设备/规则/点位） */
  | 'SKIPPED_NON_EMPTY'
  /** 库中存在配置版本（已发布/生效）→ 不得装载 Demo 种子 */
  | 'SKIPPED_CONFIG_PRESENT'
  | 'REFUSED_PRODUCTION'
  | 'DISABLED'

export interface DemoSeedResult {
  status: DemoSeedStatus
  inserted: readonly string[]
  skipped: readonly { equipmentId: string; reason: string }[]
  dataSource: DataSourceDeclaration
  /** 说明（写入日志/审计用；不含敏感信息） */
  message: string
}

export interface DemoSeedOptions {
  /** 显式允许（测试/演示编排使用）；否则读环境变量 */
  allowDemo?: boolean
  /** 测试可注入的设备列表（默认 DEFAULT_EQUIPMENT） */
  configs?: readonly EquipmentConfig[]
  now?: number
  /** 记录观测（默认 console.info 包装到 logger 外层由调用方处理） */
  onEvent?: (event: { code: string; message: string; equipmentId?: string }) => void
}

function demoEnabled(options: DemoSeedOptions): boolean {
  if (options.allowDemo === true) return true
  return process.env[DEMO_SEED_ENV] === '1'
}

/**
 * 装载演示设备（幂等）。
 *
 * 与 `upsertEquipment()` 的关键差异：**never update existing rows**。
 */
export async function seedDemoEquipment(db: SqlDatabase, options: DemoSeedOptions = {}): Promise<DemoSeedResult> {
  const configs = options.configs ?? DEFAULT_EQUIPMENT
  const now = options.now ?? Date.now()
  const emit = options.onEvent ?? (() => undefined)
  const declaration = resolveDataSourceDeclaration({
    mode: 'SIMULATION',
    fieldVerified: false,
    basis: 'P011 Demo 种子（软件模拟 Modbus TCP 从站输入）',
  }).declaration

  if (!demoEnabled(options)) {
    if (db.dialect === 'postgres') {
      const message = `演示种子未启用（需 ${DEMO_SEED_ENV}=1 或显式 allowDemo）；PostgreSQL 生产环境不得自动装载 Demo 配置`
      emit({ code: 'DEMO_DISABLED', message })
      return { status: 'DISABLED', inserted: [], skipped: [], dataSource: declaration, message }
    }
    // SQLite 是**本地开发/演示**库（见 W0 §1）：允许装载演示设备，但状态与日志明确标注"本地演示"，
    // 且仍走 INSERT ... DO NOTHING（绝不覆盖既有行）。
    emit({ code: 'DEMO_LOCAL_DEV', message: `SQLite 本地演示库：装载演示设备（${DEMO_SEED_ENV} 未设置，仅限本地/CI）` })
  }
  if (db.dialect === 'postgres' && options.allowDemo !== true && process.env.FORGEPULSE_DEMO !== '1') {
    const message = 'PostgreSQL 环境下装载演示种子需显式 FORGEPULSE_DEMO=1（或编排器显式 allowDemo）：已拒绝'
    emit({ code: 'DEMO_REFUSED_PRODUCTION', message })
    return { status: 'REFUSED_PRODUCTION', inserted: [], skipped: [], dataSource: declaration, message }
  }

  /**
   * **R01 前置检查（写入前完成，任一不满足即零写入）**：
   *  1. 已显式启用 Demo（上文已判定）；
   *  2. `equipment` 为空（否则说明已有配置/设备，**不得部分补写**）；
   *  3. 不存在任何 `config_version`（草稿/已发布/生效均视为"已有配置"，不得混入 Demo 种子）。
   */
  const existing = await db.get<{ c: number }>('SELECT COUNT(*) AS c FROM equipment')
  const existingCount = Number(existing?.c ?? 0)
  if (existingCount > 0) {
    const message = `equipment 已有 ${existingCount} 行：拒绝 Demo 种子（不补设备/规则/点位，避免与既有配置混合）；如需正式配置请使用 PLANT_CONFIG`
    emit({ code: 'DEMO_SKIPPED_NON_EMPTY', message })
    return { status: 'SKIPPED_NON_EMPTY', inserted: [], skipped: [], dataSource: declaration, message }
  }
  const configRows = await db.all<{ config_version_id: string; status: string }>(
    'SELECT config_version_id, status FROM config_version ORDER BY created_at_ms ASC',
  )
  if (configRows.length > 0) {
    const active = configRows.filter((row) => row.status === 'active').length
    const message =
      `库中已有 ${configRows.length} 个配置版本（active ${active} 个）：拒绝装载 Demo 种子（不得与已发布/生效配置混合）` +
      '；请使用正式 PLANT_CONFIG 配置入口'
    emit({ code: 'DEMO_SKIPPED_CONFIG_PRESENT', message })
    return { status: 'SKIPPED_CONFIG_PRESENT', inserted: [], skipped: [], dataSource: declaration, message }
  }

  const inserted: string[] = []
  const skipped: { equipmentId: string; reason: string }[] = []

  for (const config of configs) {
    const result = await db.run(
      `INSERT INTO equipment (equipment_id, kind, code, name, line, rule_version,
         modbus_host, modbus_port, modbus_unit_id, poll_interval_ms, created_at_ms, updated_at_ms)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT (equipment_id) DO NOTHING`,
      [
        config.id,
        config.kind,
        config.code,
        config.name,
        config.line,
        config.rule.version,
        config.modbus.host,
        config.modbus.port,
        config.modbus.unitId,
        config.modbus.pollIntervalMs,
        now,
        now,
      ],
    )
    if (Number(result.changes) > 0) {
      inserted.push(config.id)
      emit({ code: 'DEMO_SEEDED', message: `演示设备已装载：${config.id}`, equipmentId: config.id })
    } else {
      skipped.push({ equipmentId: config.id, reason: '设备 ID 冲突（未覆盖）' })
      emit({ code: 'DEMO_SEED_SKIPPED_ROW', message: `设备 ${config.id} 已存在：跳过（未覆盖）`, equipmentId: config.id })
    }
  }
  // 派生投影：`cycle_record.rule_version` 有外键 → 必须同时装载规则定义行（幂等、不覆盖）
  for (const config of configs) {
    await db.run(
      `INSERT INTO rule_definition (rule_version, equipment_kind, definition, verified, created_at_ms)
       VALUES (?,?,?,?,?)
       ON CONFLICT (rule_version) DO NOTHING`,
      [config.rule.version, config.kind, JSON.stringify(config.rule), 0, now],
    )
  }
  // 采集投影：`signal_event.point_id` 有外键 → 演示环境必须同时装载点位行（幂等、不覆盖）
  for (const config of configs) {
    for (const point of config.points) {
      await db.run(
        `INSERT INTO signal_point (point_id, equipment_id, channel, name, sensor_name, register_type, address,
           active_level, trigger_edge, role, verified, simulated, created_at_ms, updated_at_ms)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT (point_id) DO NOTHING`,
        [
          point.id,
          config.id,
          point.channel,
          point.name,
          point.sensorName,
          point.registerType,
          point.address,
          point.activeLevel,
          point.triggerEdge,
          point.role,
          point.verified ? 1 : 0,
          point.simulated ? 1 : 0,
          now,
          now,
        ],
      )
    }
  }

  const message =
    inserted.length === 0
      ? '演示种子未插入新设备（空库检查通过但设备 ID 全部冲突）'
      : `演示种子装载 ${inserted.length} 台设备（${inserted.join(',')}）+ 规则 ${configs.length} 组 + 点位 ${configs.reduce((sum, config) => sum + config.points.length, 0)}；来源=${declaration.mode}/fieldVerified=${declaration.fieldVerified}`
  return { status: inserted.length > 0 ? 'SEEDED' : 'SKIPPED_NON_EMPTY', inserted, skipped, dataSource: declaration, message }
}

/**
 * **运行配置一致性检查（R01）**：Demo 模式下不得"悄悄"用 `seedConfigs()` 覆盖库中不同配置。
 *
 * 判定（**只读**）：
 *  - 库中无设备且无配置版本 → `EMPTY_OK`（允许首次初始化演示库）；
 *  - 库中设备集合与 Demo 默认**完全一致**（ID/kind/rule_version/modbus host/port/unit）
 *    且不存在配置版本 → `CONSISTENT_DEMO`（正常以 Demo 规则运行）；
 *  - 其它情况 → `MISMATCH`（**拒绝以 Demo 模式启动**，提示使用正式 `PLANT_CONFIG`）。
 *
 * 该函数不写库、不改配置装载体系；拒绝由调用方（`api/index.ts`）执行退出。
 */
export type DemoRuntimeConsistencyVerdict = 'EMPTY_OK' | 'CONSISTENT_DEMO' | 'MISMATCH'

export interface DemoRuntimeConsistencyResult {
  verdict: DemoRuntimeConsistencyVerdict
  issues: readonly string[]
  message: string
}

export async function checkDemoRuntimeConsistency(
  db: SqlDatabase,
  options: { configs?: readonly EquipmentConfig[] } = {},
): Promise<DemoRuntimeConsistencyResult> {
  const configs = options.configs ?? DEFAULT_EQUIPMENT
  const rows = await db.all<{
    equipment_id: string
    kind: string
    rule_version: string
    modbus_host: string
    modbus_port: number
    modbus_unit_id: number
  }>('SELECT equipment_id, kind, rule_version, modbus_host, modbus_port, modbus_unit_id FROM equipment ORDER BY equipment_id')
  const configRows = await db.all<{ config_version_id: string; status: string }>('SELECT config_version_id, status FROM config_version')

  if (rows.length === 0 && configRows.length === 0) {
    return { verdict: 'EMPTY_OK', issues: [], message: '空演示库：允许首次初始化 4 台默认设备' }
  }
  const issues: string[] = []
  if (configRows.length > 0) {
    const active = configRows.filter((row) => row.status === 'active').length
    issues.push(`库中存在 ${configRows.length} 个配置版本（active ${active}）：应使用正式 PLANT_CONFIG 运行，而不是 Demo 默认规则`)
  }
  const expected = new Map(configs.map((config) => [config.id, config]))
  const actualIds = rows.map((row) => row.equipment_id)
  const missing = [...expected.keys()].filter((id) => !actualIds.includes(id)).sort()
  const extra = actualIds.filter((id) => !expected.has(id)).sort()
  if (missing.length > 0) issues.push(`库中缺少 Demo 设备：${missing.join(',')}（Demo 模式不会补写）`)
  if (extra.length > 0) issues.push(`库中存在非 Demo 设备：${extra.join(',')}`)
  for (const row of rows) {
    const config = expected.get(row.equipment_id)
    if (!config) continue
    if (row.kind !== config.kind) issues.push(`设备 ${row.equipment_id} 的 kind 与 Demo 不一致（库 ${row.kind} / Demo ${config.kind}）`)
    if (row.rule_version !== config.rule.version) {
      issues.push(`设备 ${row.equipment_id} 的规则版本与 Demo 不一致（库 ${row.rule_version} / Demo ${config.rule.version}）`)
    }
    if (row.modbus_host !== config.modbus.host || Number(row.modbus_port) !== config.modbus.port || Number(row.modbus_unit_id) !== config.modbus.unitId) {
      issues.push(`设备 ${row.equipment_id} 的采集端点与 Demo 不一致（库 ${row.modbus_host}:${row.modbus_port}/u${row.modbus_unit_id}）`)
    }
  }
  if (issues.length === 0) {
    return { verdict: 'CONSISTENT_DEMO', issues: [], message: '库中设备与 Demo 默认完全一致：以 Demo 规则运行' }
  }
  return {
    verdict: 'MISMATCH',
    issues,
    message:
      '拒绝以 Demo 模式启动：数据库已有配置/设备与 Demo 默认规则不一致。' +
      '请使用正式配置入口 `PLANT_CONFIG=<plant.json>`（并显式 FORGEPULSE_DEMO=1 仅在演示库使用），' +
      '或清空演示库后重启。Demo 模式不会覆盖或补写既有配置。',
  }
}

/** 只读：当前库是否已装载演示设备（用于启动编排与 UI 提示；不写库） */
export async function demoSeedState(
  db: SqlDatabase,
): Promise<{ seeded: boolean; equipmentIds: readonly string[]; dataSource: DataSourceDeclaration }> {
  const rows = await db.all<{ equipment_id: string }>(
    `SELECT equipment_id FROM equipment WHERE equipment_id IN (?,?,?,?) ORDER BY equipment_id`,
    ['press01', 'press02', 'press03', 'welder01'],
  )
  return {
    seeded: rows.length === DEFAULT_EQUIPMENT.length,
    equipmentIds: rows.map((row) => row.equipment_id),
    dataSource: DEFAULT_DATA_SOURCE_DECLARATION,
  }
}
