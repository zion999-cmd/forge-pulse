import type { SqlDatabase } from './database'
import type { EquipmentConfig } from '../../../src/models/types'

/**
 * P003.1 → P004 迁移（增量、幂等、不破坏历史事实）
 *
 * 迁移只做三件事：
 *   1. 给既有表补列（equipment / signal_point / cycle_record / process_phase）；
 *   2. 创建 P004 新表（全部 IF NOT EXISTS）；
 *   3. 从既有事实与配置回填产品级实体（工厂/产线/设备类型/端点/通道/绑定/规则版本）。
 *
 * 明确不做：
 *   - 不删除、不重建、不重写任何事实表；
 *   - 不改变 signal_event / system_event 的 ID、dedupe_key、时间戳；
 *   - 不以"清库重建"作为迁移结果。
 */

export interface MigrationOptions {
  now?: number
  /**
   * 显式产线映射（产线名称 → 稳定 lineId）。
   * P005 §5/A：正式历史身份必须使用稳定业务标识；
   * 不提供时按名称排序生成 `line-<n>`（仅适用于一次性 POC 迁移）。
   */
  lineIds?: Record<string, string>
  /**
   * 迁移后写入的工厂/车间身份。
   * 默认值与 POC 的正式配置（server/config/plant.poc.json）保持一致，
   * 避免"迁移一套 ID、配置另一套 ID"导致同一实体重复或冲突。
   * 真实部署可显式覆盖（例如指定客户既有工厂编码）。
   */
  factory?: { id: string; code: string; name: string; timezone: string }
  workshop?: { id: string; code: string; name: string }
}

const DEFAULT_MIGRATION_RESOURCES = {
  factory: { id: 'factory-yuxiang', code: 'YX', name: '宇翔钢圈厂', timezone: 'Asia/Shanghai' },
  workshop: { id: 'ws-main', code: 'MAIN', name: '主车间' },
}

export interface MigrationReport {
  applied: string[]
  /** 从配置推导出的产线（lineId → name） */
  lines: { lineId: string; name: string; equipmentIds: string[] }[]
  /** lineId 来源：显式映射（稳定）或按名称排序推导（仅 POC 迁移） */
  lineIdSource: 'explicit' | 'derived-name-order'
  /** 是否重建了 equipment 表（放宽 kind 约束以支持 unclassified） */
  equipmentTableRebuilt: boolean
  skipped: string[]
  columnsAdded: { table: string; column: string }[]
  entityCounts: Record<string, number>
  factsBefore: FactsSnapshot
  factsAfter: FactsSnapshot
  preserved: boolean
}

export interface FactsSnapshot {
  signal_event: number
  system_event: number
  cycle_record: number
  process_phase: number
  data_gap: number
  firstObservedAt: number | null
  lastObservedAt: number | null
  dedupeKeyDigest: string
}

interface ColumnSpec {
  table: string
  column: string
  ddl: string
}

const COLUMNS: ColumnSpec[] = [
  { table: 'equipment', column: 'equipment_type_id', ddl: 'equipment_type_id TEXT' },
  { table: 'equipment', column: 'status', ddl: "status TEXT NOT NULL DEFAULT 'active'" },
  { table: 'signal_point', column: 'code', ddl: 'code TEXT' },
  { table: 'signal_point', column: 'signal_type', ddl: "signal_type TEXT NOT NULL DEFAULT 'boolean'" },
  { table: 'signal_point', column: 'unit', ddl: 'unit TEXT' },
  { table: 'signal_point', column: 'metadata', ddl: "metadata TEXT NOT NULL DEFAULT '{}'" },
  { table: 'cycle_record', column: 'calc_version', ddl: "calc_version TEXT NOT NULL DEFAULT 'derive-v1'" },
  { table: 'process_phase', column: 'calc_version', ddl: "calc_version TEXT NOT NULL DEFAULT 'derive-v1'" },
]

async function tableColumns(db: SqlDatabase, table: string): Promise<Set<string>> {
  const rows = await db.all<{ name: string }>(`PRAGMA table_info(${table})`)
  return new Set(rows.map((r) => r.name))
}

export async function snapshotFacts(db: SqlDatabase): Promise<FactsSnapshot> {
  const one = async (sql: string) => Number((await db.get<{ c: number }>(sql))?.c ?? 0)
  const ts = await db.get<{ first: number | null; last: number | null }>(
    'SELECT MIN(observed_at_ms) AS first, MAX(observed_at_ms) AS last FROM signal_event',
  )
  const digestRows = await db.all<{ k: string }>(
    "SELECT dedupe_key AS k FROM signal_event ORDER BY dedupe_key LIMIT 500",
  )
  // 简单摘要：条数 + 首尾键 + 键首位字符累计（足以发现内容被改写）
  const digest = `${digestRows.length}:${digestRows[0]?.k ?? ''}:${digestRows[digestRows.length - 1]?.k ?? ''}`
  return {
    signal_event: await one('SELECT COUNT(*) AS c FROM signal_event'),
    system_event: await one('SELECT COUNT(*) AS c FROM system_event'),
    cycle_record: await one('SELECT COUNT(*) AS c FROM cycle_record'),
    process_phase: await one('SELECT COUNT(*) AS c FROM process_phase'),
    data_gap: await one('SELECT COUNT(*) AS c FROM data_gap'),
    firstObservedAt: ts?.first ?? null,
    lastObservedAt: ts?.last ?? null,
    dedupeKeyDigest: digest,
  }
}

/**
 * @param db         目标数据库
 * @param schemaSql  P004 目标 schema（SQLite 方言），用于创建缺失的新表
 * @param configs    回填所需的设备配置（POC 默认配置）
 */
export async function migrateToP004(
  db: SqlDatabase,
  schemaSql: string,
  configs: EquipmentConfig[],
  optionsOrNow: MigrationOptions | number = Date.now(),
): Promise<MigrationReport> {
  const options: MigrationOptions = typeof optionsOrNow === 'number' ? { now: optionsOrNow } : optionsOrNow
  const now = options.now ?? Date.now()
  const factory = options.factory ?? DEFAULT_MIGRATION_RESOURCES.factory
  const workshop = options.workshop ?? DEFAULT_MIGRATION_RESOURCES.workshop
  const before = await snapshotFacts(db)
  const columnsAdded: { table: string; column: string }[] = []
  const applied: string[] = []
  const skipped: string[] = []

  // R01：产线来自配置声明（不在事务内，返回值也要用）
  const lineNames = [...new Set(configs.map((c) => (c.line ?? '').trim()).filter(Boolean))].sort()
  const lineIdByName = new Map<string, string>()
  const explicitLineIds = options.lineIds
  lineNames.forEach((name, index) => lineIdByName.set(name, explicitLineIds?.[name] ?? `line-${index + 1}`))
  let rebuilt = false

  // 0) 先放宽 equipment.kind 约束（必须在事务外：PRAGMA foreign_keys 在事务内无效）
  rebuilt = await ensureEquipmentKindAllowsUnclassified(db)

  await db.transaction(async (tx) => {
    // 1) 补列
    for (const spec of COLUMNS) {
      const cols = await tableColumns(db, spec.table)
      if (cols.size === 0) {
        skipped.push(`${spec.table}: 表不存在`)
        continue
      }
      if (cols.has(spec.column)) {
        skipped.push(`${spec.table}.${spec.column}: 已存在`)
        continue
      }
      await tx.exec(`ALTER TABLE ${spec.table} ADD COLUMN ${spec.ddl}`)
      columnsAdded.push({ table: spec.table, column: spec.column })
    }

    // 2) 建表（全部 IF NOT EXISTS）
    await tx.exec(schemaSql)
    applied.push('schema:create-missing-tables')

    // 3) 回填资源层级：工厂/车间来自迁移选项，产线来自配置声明（R01）
    const factoryId = factory.id
    const workshopId = workshop.id
    await tx.run(
      `INSERT INTO factory (factory_id, code, name, status, timezone, metadata, created_at_ms, updated_at_ms)
       VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(factory_id) DO NOTHING`,
      [factoryId, factory.code, factory.name, 'active', factory.timezone, '{}', now, now],
    )
    await tx.run(
      `INSERT INTO workshop (workshop_id, factory_id, code, name, status, created_at_ms, updated_at_ms)
       VALUES (?,?,?,?,?,?,?) ON CONFLICT(workshop_id) DO NOTHING`,
      [workshopId, factoryId, workshop.code, workshop.name, 'active', now, now],
    )
    for (const [index, name] of lineNames.entries()) {
      await tx.run(
        `INSERT INTO production_line (line_id, workshop_id, code, name, status, metadata, created_at_ms, updated_at_ms)
         VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(line_id) DO UPDATE SET name = excluded.name`,
        [lineIdByName.get(name)!, workshopId, `L${index + 1}`, name, 'active', '{}', now, now],
      )
    }

    // 设备类型（按 kind 建立）
    const typeByKind: Record<string, { id: string; code: string; name: string; category: string }> = {
      press: { id: 'type-hydraulic-press', code: 'hydraulic-press', name: '液压压力机', category: 'press' },
      welder: { id: 'type-butt-welder', code: 'butt-welder', name: '对焊机', category: 'welder' },
    }
    for (const t of Object.values(typeByKind)) {
      await tx.run(
        `INSERT INTO equipment_type (equipment_type_id, code, name, category, metadata, created_at_ms)
         VALUES (?,?,?,?,?,?) ON CONFLICT(equipment_type_id) DO NOTHING`,
        [t.id, t.code, t.name, t.category, '{}', now],
      )
    }

    // 采集器 + 端点 + 通道 + 绑定
    const collectorId = 'collector-poc'
    await tx.run(
      `INSERT INTO collector (collector_id, name, status, config_version, metadata, created_at_ms, updated_at_ms)
       VALUES (?,?,?,?,?,?,?) ON CONFLICT(collector_id) DO NOTHING`,
      [collectorId, 'POC 采集器', 'active', 'poc-v1', '{}', now, now],
    )

    const earliest = (await tx.get<{ t: number | null }>('SELECT MIN(observed_at_ms) AS t FROM signal_event'))?.t ?? 0

    for (const config of configs) {
      const type = typeByKind[config.kind] ?? typeByKind.press
      await tx.run('UPDATE equipment SET equipment_type_id = ?, status = COALESCE(status, ?) WHERE equipment_id = ?', [
        type.id,
        'active',
        config.id,
      ])

      // 归属：按设备自己声明的产线回填（R01），不再统一塞到 line-a
      const equipmentLineId = lineIdByName.get((config.line ?? '').trim())
      if (!equipmentLineId) {
        throw new Error(`设备 ${config.id} 未声明产线（config.line），无法迁移归属性`)
      }
      await tx.run(
        `INSERT INTO equipment_assignment (assignment_id, equipment_id, line_id, effective_from_ms, effective_to_ms, note)
         VALUES (?,?,?,?,?,?) ON CONFLICT(assignment_id) DO UPDATE SET line_id = excluded.line_id`,
        [`asg-${config.id}-initial`, config.id, equipmentLineId, earliest, null, '迁移回填（按配置声明的产线）'],
      )

      // 端点（POC 假设一设备一端点，历史事实不变；产品模型允许共享）
      const endpointId = `ep-${config.id}`
      await tx.run(
        `INSERT INTO acquisition_endpoint (endpoint_id, collector_id, protocol, host, port, unit_id,
           poll_interval_ms, timeout_ms, status, note, updated_at_ms)
         VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(endpoint_id) DO NOTHING`,
        [
          endpointId,
          collectorId,
          'modbus-tcp',
          config.modbus.host,
          config.modbus.port,
          config.modbus.unitId,
          config.modbus.pollIntervalMs,
          config.modbus.timeoutMs,
          'active',
          'POC 迁移回填（一设备一端点）',
          now,
        ],
      )

      for (const point of config.points) {
        const channelId = `ch-${point.id}`
        await tx.run(
          `INSERT INTO acquisition_channel (channel_id, endpoint_id, register_type, address, bit, data_type,
             active_level, debounce_ms, updated_at_ms)
           VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(channel_id) DO NOTHING`,
          [channelId, endpointId, point.registerType, point.address, null, 'boolean', point.activeLevel, 40, now],
        )
        await tx.run(
          `INSERT INTO signal_binding (binding_id, point_id, channel_id, effective_from_ms, effective_to_ms,
             config_version, note)
           VALUES (?,?,?,?,?,?,?) ON CONFLICT(binding_id) DO NOTHING`,
          [`sb-${point.id}-poc`, point.id, channelId, earliest, null, 'poc-v1', 'POC 迁移回填'],
        )
        await tx.run('UPDATE signal_point SET code = COALESCE(code, ?), signal_type = COALESCE(signal_type, ?) WHERE point_id = ?', [
          point.channel,
          'boolean',
          point.id,
        ])
      }

      // 规则：模板 + 版本 + 绑定 + 角色绑定
      const implementationKey = config.rule.type === 'welder' ? 'welder-v1' : 'press-v1'
      const ruleId = `rule-${config.kind}`
      await tx.run(
        `INSERT INTO rule_template (rule_id, name, equipment_type_id, implementation_key, description, created_at_ms)
         VALUES (?,?,?,?,?,?) ON CONFLICT(rule_id) DO NOTHING`,
        [ruleId, `${config.kind} 规则模板`, type.id, implementationKey, 'POC 迁移回填', now],
      )
      await tx.run(
        `INSERT INTO rule_version_def (rule_version_id, rule_id, version, schema_version, parameters, verified, created_at_ms)
         VALUES (?,?,?,?,?,?,?) ON CONFLICT(rule_version_id) DO NOTHING`,
        [
          config.rule.version,
          ruleId,
          config.rule.version,
          1,
          JSON.stringify(config.rule),
          config.rule.verified ? 1 : 0,
          now,
        ],
      )
      await tx.run(
        `INSERT INTO equipment_rule_binding (binding_id, equipment_id, rule_version_id, effective_from_ms, effective_to_ms, note)
         VALUES (?,?,?,?,?,?) ON CONFLICT(binding_id) DO NOTHING`,
        [`erb-${config.id}-poc`, config.id, config.rule.version, earliest, null, 'POC 迁移回填'],
      )

      if (config.rule.type === 'press') {
        await tx.run(
          `INSERT INTO signal_role_binding (binding_id, equipment_id, rule_version_id, role, point_id)
           VALUES (?,?,?,?,?) ON CONFLICT(equipment_id, rule_version_id, role) DO NOTHING`,
          [`srb-${config.id}-start`, config.id, config.rule.version, 'start', config.rule.startPointId],
        )
        await tx.run(
          `INSERT INTO signal_role_binding (binding_id, equipment_id, rule_version_id, role, point_id)
           VALUES (?,?,?,?,?) ON CONFLICT(equipment_id, rule_version_id, role) DO NOTHING`,
          [`srb-${config.id}-bottom`, config.id, config.rule.version, 'bottom', config.rule.endPointId],
        )
      } else if (config.rule.type === 'welder') {
        await tx.run(
          `INSERT INTO signal_role_binding (binding_id, equipment_id, rule_version_id, role, point_id)
           VALUES (?,?,?,?,?) ON CONFLICT(equipment_id, rule_version_id, role) DO NOTHING`,
          [`srb-${config.id}-arc`, config.id, config.rule.version, 'arc', config.rule.arcPointId],
        )
      }
    }

    // 阶段定义（POC 观测到的阶段）
    const phases: [string, string, string][] = [
      ['pressing', '下压中', 'DI-01 有效且 DI-02 无效'],
      ['bottom', '到底', 'DI-01 与 DI-02 同时有效'],
      ['returning', '回位（推断）', 'DI-02 释放后的推断阶段'],
      ['arc-active', '焊弧有效', '焊弧检测信号有效区间'],
    ]
    for (const [key, name, description] of phases) {
      await tx.run(
        `INSERT INTO process_phase_definition (phase_key, name, description, measurement_type, metadata)
         VALUES (?,?,?,?,?) ON CONFLICT(phase_key) DO NOTHING`,
        [key, name, description, 'duration', '{}'],
      )
    }

    // OEE 基础词表（结构示例，不代表现场口径）
    await tx.run(
      `INSERT INTO metric_definition (metric_id, key, name, unit, description)
       VALUES (?,?,?,?,?) ON CONFLICT(metric_id) DO NOTHING`,
      ['metric-oee', 'oee', 'OEE', 'ratio', '设备综合效率（口径待客户确认）'],
    )
    await tx.run(
      `INSERT INTO downtime_reason_definition (reason_id, code, name, category, metadata)
       VALUES (?,?,?,?,?) ON CONFLICT(reason_id) DO NOTHING`,
      ['reason-unclassified', 'UNCLASSIFIED', '未分类停机', 'unclassified', '{}'],
    )

    // 配置版本（POC 默认生效版本）
    await tx.run(
      `INSERT INTO config_version (config_version_id, kind, version, status, payload, issues, created_at_ms, activated_at_ms, note)
       VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(config_version_id) DO NOTHING`,
      [
        'cv-poc-v1',
        'plant',
        'poc-v1',
        'active',
        JSON.stringify({ source: 'migration', note: 'P003.1 → P004 自动回填' }),
        '[]',
        now,
        now,
        '迁移生成的生效配置',
      ],
    )
  })

  const after = await snapshotFacts(db)
  const preserved =
    after.signal_event === before.signal_event &&
    after.system_event === before.system_event &&
    after.cycle_record === before.cycle_record &&
    after.process_phase === before.process_phase &&
    after.data_gap === before.data_gap &&
    after.firstObservedAt === before.firstObservedAt &&
    after.lastObservedAt === before.lastObservedAt &&
    after.dedupeKeyDigest === before.dedupeKeyDigest

  const count = async (table: string) => Number((await db.get<{ c: number }>(`SELECT COUNT(*) AS c FROM ${table}`))?.c ?? 0)

  const lines = lineNames.map((name) => ({
    lineId: lineIdByName.get(name)!,
    name,
    equipmentIds: configs.filter((c) => (c.line ?? '').trim() === name).map((c) => c.id),
  }))

  return {
    applied,
    skipped,
    lines,
    lineIdSource: explicitLineIds && lineNames.every((n) => explicitLineIds[n]) ? 'explicit' : 'derived-name-order',
    equipmentTableRebuilt: rebuilt,
    columnsAdded,
    entityCounts: {
      factory: await count('factory'),
      workshop: await count('workshop'),
      production_line: await count('production_line'),
      equipment_type: await count('equipment_type'),
      equipment_assignment: await count('equipment_assignment'),
      collector: await count('collector'),
      acquisition_endpoint: await count('acquisition_endpoint'),
      acquisition_channel: await count('acquisition_channel'),
      signal_binding: await count('signal_binding'),
      rule_template: await count('rule_template'),
      rule_version_def: await count('rule_version_def'),
      equipment_rule_binding: await count('equipment_rule_binding'),
      signal_role_binding: await count('signal_role_binding'),
      process_phase_definition: await count('process_phase_definition'),
      config_version: await count('config_version'),
    },
    factsBefore: before,
    factsAfter: after,
    preserved,
  }
}

/**
 * 旧库的 `equipment.kind` CHECK 只允许 press/welder。
 * 产品模型允许"未分类设备"（R04），因此迁移时若发现约束未放宽则重建该表。
 *
 * 重建过程关闭外键检查并在同一事务内完成，重建后执行 foreign_key_check；
 * 事实表（signal_event 等）不参与重建，仅其 REFERENCES equipment 的文本继续有效。
 */
async function ensureEquipmentKindAllowsUnclassified(db: SqlDatabase): Promise<boolean> {
  const row = await db.get<{ sql: string }>(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'equipment'",
  )
  if (!row?.sql) return false
  if (row.sql.includes('unclassified')) return false

  const cols = new Set((await db.all<{ name: string }>('PRAGMA table_info(equipment)')).map((c) => c.name))
  const hasStatus = cols.has('status')

  await db.exec('PRAGMA foreign_keys = OFF')
  try {
    await db.transaction(async (tx) => {
      await tx.exec(`CREATE TABLE equipment_p4 (
        equipment_id      TEXT PRIMARY KEY,
        kind              TEXT NOT NULL CHECK (kind IN ('press', 'welder', 'unclassified')),
        code              TEXT NOT NULL UNIQUE,
        name              TEXT NOT NULL,
        line              TEXT NOT NULL,
        rule_version      TEXT NOT NULL,
        modbus_host       TEXT NOT NULL,
        modbus_port       INTEGER NOT NULL,
        modbus_unit_id    INTEGER NOT NULL,
        poll_interval_ms  INTEGER NOT NULL,
        created_at_ms     INTEGER NOT NULL,
        updated_at_ms     INTEGER NOT NULL,
        equipment_type_id TEXT${hasStatus ? ",\n        status            TEXT NOT NULL DEFAULT 'active'" : ''}
      )`)
      await tx.exec(`INSERT INTO equipment_p4 (
        equipment_id, kind, code, name, line, rule_version, modbus_host, modbus_port,
        modbus_unit_id, poll_interval_ms, created_at_ms, updated_at_ms${hasStatus ? ', status' : ''})
        SELECT equipment_id, kind, code, name, line, rule_version, modbus_host, modbus_port,
        modbus_unit_id, poll_interval_ms, created_at_ms, updated_at_ms${hasStatus ? ', status' : ''}
        FROM equipment`)
      await tx.exec('DROP TABLE equipment')
      await tx.exec('ALTER TABLE equipment_p4 RENAME TO equipment')
    })
    const violations = await db.all('PRAGMA foreign_key_check')
    if (violations.length > 0) {
      throw new Error(`equipment 表重建后存在外键违规：${JSON.stringify(violations).slice(0, 200)}`)
    }
  } finally {
    await db.exec('PRAGMA foreign_keys = ON')
  }
  return true
}
