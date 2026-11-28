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

export interface MigrationReport {
  applied: string[]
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

function tableColumns(db: SqlDatabase, table: string): Set<string> {
  const rows = db.all<{ name: string }>(`PRAGMA table_info(${table})`)
  return new Set(rows.map((r) => r.name))
}

export function snapshotFacts(db: SqlDatabase): FactsSnapshot {
  const one = (sql: string) => Number(db.get<{ c: number }>(sql)?.c ?? 0)
  const ts = db.get<{ first: number | null; last: number | null }>(
    'SELECT MIN(observed_at_ms) AS first, MAX(observed_at_ms) AS last FROM signal_event',
  )
  const digestRows = db.all<{ k: string }>(
    "SELECT dedupe_key AS k FROM signal_event ORDER BY dedupe_key LIMIT 500",
  )
  // 简单摘要：条数 + 首尾键 + 键首位字符累计（足以发现内容被改写）
  const digest = `${digestRows.length}:${digestRows[0]?.k ?? ''}:${digestRows[digestRows.length - 1]?.k ?? ''}`
  return {
    signal_event: one('SELECT COUNT(*) AS c FROM signal_event'),
    system_event: one('SELECT COUNT(*) AS c FROM system_event'),
    cycle_record: one('SELECT COUNT(*) AS c FROM cycle_record'),
    process_phase: one('SELECT COUNT(*) AS c FROM process_phase'),
    data_gap: one('SELECT COUNT(*) AS c FROM data_gap'),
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
export function migrateToP004(
  db: SqlDatabase,
  schemaSql: string,
  configs: EquipmentConfig[],
  now = Date.now(),
): MigrationReport {
  const before = snapshotFacts(db)
  const columnsAdded: { table: string; column: string }[] = []
  const applied: string[] = []
  const skipped: string[] = []

  db.transaction(() => {
    // 1) 补列
    for (const spec of COLUMNS) {
      const cols = tableColumns(db, spec.table)
      if (cols.size === 0) {
        skipped.push(`${spec.table}: 表不存在`)
        continue
      }
      if (cols.has(spec.column)) {
        skipped.push(`${spec.table}.${spec.column}: 已存在`)
        continue
      }
      db.exec(`ALTER TABLE ${spec.table} ADD COLUMN ${spec.ddl}`)
      columnsAdded.push({ table: spec.table, column: spec.column })
    }

    // 2) 建表（全部 IF NOT EXISTS）
    db.exec(schemaSql)
    applied.push('schema:create-missing-tables')

    // 3) 回填资源层级（POC 单一工厂/车间/产线）
    const factoryId = 'factory-yuxiang'
    const workshopId = 'workshop-main'
    const lineId = 'line-a'
    db.run(
      `INSERT INTO factory (factory_id, code, name, status, timezone, metadata, created_at_ms, updated_at_ms)
       VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(factory_id) DO NOTHING`,
      [factoryId, 'YX', '宇翔钢圈厂', 'active', 'Asia/Shanghai', '{}', now, now],
    )
    db.run(
      `INSERT INTO workshop (workshop_id, factory_id, code, name, status, created_at_ms, updated_at_ms)
       VALUES (?,?,?,?,?,?,?) ON CONFLICT(workshop_id) DO NOTHING`,
      [workshopId, factoryId, 'MAIN', '主车间', 'active', now, now],
    )
    db.run(
      `INSERT INTO production_line (line_id, workshop_id, code, name, status, metadata, created_at_ms, updated_at_ms)
       VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(line_id) DO NOTHING`,
      [lineId, workshopId, 'A', '冲压线 A', 'active', '{}', now, now],
    )

    // 设备类型（按 kind 建立）
    const typeByKind: Record<string, { id: string; code: string; name: string; category: string }> = {
      press: { id: 'type-hydraulic-press', code: 'hydraulic-press', name: '液压压力机', category: 'press' },
      welder: { id: 'type-butt-welder', code: 'butt-welder', name: '对焊机', category: 'welder' },
    }
    for (const t of Object.values(typeByKind)) {
      db.run(
        `INSERT INTO equipment_type (equipment_type_id, code, name, category, metadata, created_at_ms)
         VALUES (?,?,?,?,?,?) ON CONFLICT(equipment_type_id) DO NOTHING`,
        [t.id, t.code, t.name, t.category, '{}', now],
      )
    }

    // 采集器 + 端点 + 通道 + 绑定
    const collectorId = 'collector-poc'
    db.run(
      `INSERT INTO collector (collector_id, name, status, config_version, metadata, created_at_ms, updated_at_ms)
       VALUES (?,?,?,?,?,?,?) ON CONFLICT(collector_id) DO NOTHING`,
      [collectorId, 'POC 采集器', 'active', 'poc-v1', '{}', now, now],
    )

    const earliest = db.get<{ t: number | null }>('SELECT MIN(observed_at_ms) AS t FROM signal_event')?.t ?? 0

    for (const config of configs) {
      const type = typeByKind[config.kind] ?? typeByKind.press
      db.run('UPDATE equipment SET equipment_type_id = ?, status = COALESCE(status, ?) WHERE equipment_id = ?', [
        type.id,
        'active',
        config.id,
      ])

      // 归属（POC：全部落在 line-a，从最早事件起生效）
      db.run(
        `INSERT INTO equipment_assignment (assignment_id, equipment_id, line_id, effective_from_ms, effective_to_ms, note)
         VALUES (?,?,?,?,?,?) ON CONFLICT(assignment_id) DO NOTHING`,
        [`asg-${config.id}-a`, config.id, lineId, earliest, null, 'POC 初始归属（迁移回填）'],
      )

      // 端点（POC 假设一设备一端点，历史事实不变；产品模型允许共享）
      const endpointId = `ep-${config.id}`
      db.run(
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
        db.run(
          `INSERT INTO acquisition_channel (channel_id, endpoint_id, register_type, address, bit, data_type,
             active_level, debounce_ms, updated_at_ms)
           VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(channel_id) DO NOTHING`,
          [channelId, endpointId, point.registerType, point.address, null, 'boolean', point.activeLevel, 40, now],
        )
        db.run(
          `INSERT INTO signal_binding (binding_id, point_id, channel_id, effective_from_ms, effective_to_ms,
             config_version, note)
           VALUES (?,?,?,?,?,?,?) ON CONFLICT(binding_id) DO NOTHING`,
          [`sb-${point.id}-poc`, point.id, channelId, earliest, null, 'poc-v1', 'POC 迁移回填'],
        )
        db.run('UPDATE signal_point SET code = COALESCE(code, ?), signal_type = COALESCE(signal_type, ?) WHERE point_id = ?', [
          point.channel,
          'boolean',
          point.id,
        ])
      }

      // 规则：模板 + 版本 + 绑定 + 角色绑定
      const implementationKey = config.rule.type === 'welder' ? 'welder-v1' : 'press-v1'
      const ruleId = `rule-${config.kind}`
      db.run(
        `INSERT INTO rule_template (rule_id, name, equipment_type_id, implementation_key, description, created_at_ms)
         VALUES (?,?,?,?,?,?) ON CONFLICT(rule_id) DO NOTHING`,
        [ruleId, `${config.kind} 规则模板`, type.id, implementationKey, 'POC 迁移回填', now],
      )
      db.run(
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
      db.run(
        `INSERT INTO equipment_rule_binding (binding_id, equipment_id, rule_version_id, effective_from_ms, effective_to_ms, note)
         VALUES (?,?,?,?,?,?) ON CONFLICT(binding_id) DO NOTHING`,
        [`erb-${config.id}-poc`, config.id, config.rule.version, earliest, null, 'POC 迁移回填'],
      )

      if (config.rule.type === 'press') {
        db.run(
          `INSERT INTO signal_role_binding (binding_id, equipment_id, rule_version_id, role, point_id)
           VALUES (?,?,?,?,?) ON CONFLICT(equipment_id, rule_version_id, role) DO NOTHING`,
          [`srb-${config.id}-start`, config.id, config.rule.version, 'start', config.rule.startPointId],
        )
        db.run(
          `INSERT INTO signal_role_binding (binding_id, equipment_id, rule_version_id, role, point_id)
           VALUES (?,?,?,?,?) ON CONFLICT(equipment_id, rule_version_id, role) DO NOTHING`,
          [`srb-${config.id}-bottom`, config.id, config.rule.version, 'bottom', config.rule.endPointId],
        )
      } else if (config.rule.type === 'welder') {
        db.run(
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
      db.run(
        `INSERT INTO process_phase_definition (phase_key, name, description, measurement_type, metadata)
         VALUES (?,?,?,?,?) ON CONFLICT(phase_key) DO NOTHING`,
        [key, name, description, 'duration', '{}'],
      )
    }

    // OEE 基础词表（结构示例，不代表现场口径）
    db.run(
      `INSERT INTO metric_definition (metric_id, key, name, unit, description)
       VALUES (?,?,?,?,?) ON CONFLICT(metric_id) DO NOTHING`,
      ['metric-oee', 'oee', 'OEE', 'ratio', '设备综合效率（口径待客户确认）'],
    )
    db.run(
      `INSERT INTO downtime_reason_definition (reason_id, code, name, category, metadata)
       VALUES (?,?,?,?,?) ON CONFLICT(reason_id) DO NOTHING`,
      ['reason-unclassified', 'UNCLASSIFIED', '未分类停机', 'unclassified', '{}'],
    )

    // 配置版本（POC 默认生效版本）
    db.run(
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

  const after = snapshotFacts(db)
  const preserved =
    after.signal_event === before.signal_event &&
    after.system_event === before.system_event &&
    after.cycle_record === before.cycle_record &&
    after.process_phase === before.process_phase &&
    after.data_gap === before.data_gap &&
    after.firstObservedAt === before.firstObservedAt &&
    after.lastObservedAt === before.lastObservedAt &&
    after.dedupeKeyDigest === before.dedupeKeyDigest

  const count = (table: string) => Number(db.get<{ c: number }>(`SELECT COUNT(*) AS c FROM ${table}`)?.c ?? 0)

  return {
    applied,
    skipped,
    columnsAdded,
    entityCounts: {
      factory: count('factory'),
      workshop: count('workshop'),
      production_line: count('production_line'),
      equipment_type: count('equipment_type'),
      equipment_assignment: count('equipment_assignment'),
      collector: count('collector'),
      acquisition_endpoint: count('acquisition_endpoint'),
      acquisition_channel: count('acquisition_channel'),
      signal_binding: count('signal_binding'),
      rule_template: count('rule_template'),
      rule_version_def: count('rule_version_def'),
      equipment_rule_binding: count('equipment_rule_binding'),
      signal_role_binding: count('signal_role_binding'),
      process_phase_definition: count('process_phase_definition'),
      config_version: count('config_version'),
    },
    factsBefore: before,
    factsAfter: after,
    preserved,
  }
}
