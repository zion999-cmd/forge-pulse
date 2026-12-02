/**
 * P011 W1 · Demo 演示种子（**显式、幂等、不覆盖既有配置**）
 *
 * 背景（W0-G3 实测）：`Repository.upsertEquipment()` 每次启动都会把既有设备行（含 `rule_version`）
 * 覆盖回 Demo 值，与"不得每次启动覆盖已批准配置"冲突。
 *
 * 本模块的规则：
 *  1. **演示必须显式**：仅当 `FORGEPULSE_DEMO_SEED=1`（或显式传入 `allowDemo: true`）才装载；
 *  2. **生产不得自动装载**：PostgreSQL + 未显式开启 → 直接拒绝（返回 `DEMO_REFUSED_PRODUCTION`）；
 *  3. **空库才初始化**：`equipment` 已有任何行 → 跳过（`DEMO_SKIPPED_EXISTING`），绝不覆盖；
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

export type DemoSeedStatus = 'SEEDED' | 'SKIPPED_EXISTING' | 'REFUSED_PRODUCTION' | 'DISABLED'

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

  const existing = await db.get<{ c: number }>('SELECT COUNT(*) AS c FROM equipment')
  const existingCount = Number(existing?.c ?? 0)
  if (existingCount > 0) {
    emit({ code: 'DEMO_SKIPPED_EXISTING', message: `equipment 表已有 ${existingCount} 行：不覆盖既有设备/规则版本/绑定（仅补齐缺失的采集点位投影）` })
  }

  const inserted: string[] = []
  const skipped: { equipmentId: string; reason: string }[] = []
  // `equipment` 表没有 metadata 列（P004 扩展只在 signal_point/signal_binding 有）：
  // 因此来源声明不写设备行，而是作为**返回值 + 日志/编排**的一部分；W2 迁移后再落库。

  for (const config of configs) {
    // INSERT ... DO NOTHING：绝不覆盖既有行（并发启动同样安全）
    if (existingCount > 0) {
      skipped.push({ equipmentId: config.id, reason: '已存在设备（不覆盖）' })
    }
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
      emit({ code: 'DEMO_SEED_SKIPPED_ROW', message: `设备 ${config.id} 已存在：跳过（未覆盖）`, equipmentId: config.id })
    }
  }
  // 派生投影：`cycle_record.rule_version` 有外键 → 必须同时装载规则定义行（幂等、不覆盖）
  let rulesInserted = 0
  for (const config of configs) {
    const result = await db.run(
      `INSERT INTO rule_definition (rule_version, equipment_kind, definition, verified, created_at_ms)
       VALUES (?,?,?,?,?)
       ON CONFLICT (rule_version) DO NOTHING`,
      [config.rule.version, config.kind, JSON.stringify(config.rule), 0, now],
    )
    if (Number(result.changes) > 0) rulesInserted += 1
  }

  // 采集投影：`signal_event.point_id` 有外键 → 演示环境必须同时装载点位行（幂等、不覆盖）
  let pointsInserted = 0
  for (const config of configs) {
    for (const point of config.points) {
      const result = await db.run(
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
      if (Number(result.changes) > 0) pointsInserted += 1
    }
  }

  const message =
    inserted.length === 0
      ? `演示种子未插入新设备（跳过 ${skipped.length} 台已存在设备；点位新增 ${pointsInserted}）`
      : `演示种子装载 ${inserted.length} 台设备（${inserted.join(',')}）+ 点位 ${pointsInserted}；来源=${declaration.mode}/fieldVerified=${declaration.fieldVerified}`
  return { status: inserted.length > 0 ? 'SEEDED' : 'SKIPPED_EXISTING', inserted, skipped, dataSource: declaration, message }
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
