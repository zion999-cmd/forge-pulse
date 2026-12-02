import type { SqlDatabase } from './database'
import { legacyKindOf, type PlantConfig } from '../../../src/models/domain/plantConfig'

/**
 * P004 产品级实体的持久化（资源层级 / 采集资源 / 规则编排 / OEE 基础）。
 *
 * 与 P002 的 Repository 分离：后者只管事实与派生，这里只管"配置与主数据"。
 * 所有写入幂等（ON CONFLICT DO NOTHING / UPDATE），可按配置版本反复应用。
 */
export class PlantRepository {
  constructor(private readonly db: SqlDatabase) {}

  async applyPlantConfig(plant: PlantConfig, now = Date.now()): Promise<void> {
    await this.db.transaction(async (tx) => {
      await this.applyPlantConfigIn(tx, plant, now)
    })
  }

  /**
   * P011 W2：在**调用方事务**内应用配置投影（配置发布与状态变更必须同一事务）。
   * 与 `applyPlantConfig` 完全同一份实现，只去掉内层事务边界。
   */
  async applyPlantConfigTx(tx: SqlDatabase, plant: PlantConfig, now = Date.now()): Promise<void> {
    await this.applyPlantConfigIn(tx, plant, now)
  }

  private async applyPlantConfigIn(tx: SqlDatabase, plant: PlantConfig, now: number): Promise<void> {
    {
      for (const f of plant.factories) {
        await tx.run(
          `INSERT INTO factory (factory_id, code, name, status, timezone, metadata, created_at_ms, updated_at_ms)
           VALUES (?,?,?,?,?,?,?,?)
           ON CONFLICT(factory_id) DO UPDATE SET code=excluded.code, name=excluded.name, status=excluded.status,
             timezone=excluded.timezone, metadata=excluded.metadata, updated_at_ms=excluded.updated_at_ms`,
          [f.factoryId, f.code, f.name, f.status, f.timezone, JSON.stringify(f.metadata ?? {}), now, now],
        )
      }
      for (const w of plant.workshops) {
        await tx.run(
          `INSERT INTO workshop (workshop_id, factory_id, code, name, status, created_at_ms, updated_at_ms)
           VALUES (?,?,?,?,?,?,?)
           ON CONFLICT(workshop_id) DO UPDATE SET factory_id=excluded.factory_id, code=excluded.code,
             name=excluded.name, status=excluded.status, updated_at_ms=excluded.updated_at_ms`,
          [w.workshopId, w.factoryId, w.code, w.name, w.status, now, now],
        )
      }
      for (const l of plant.lines) {
        await tx.run(
          `INSERT INTO production_line (line_id, workshop_id, code, name, status, metadata, created_at_ms, updated_at_ms)
           VALUES (?,?,?,?,?,?,?,?)
           ON CONFLICT(line_id) DO UPDATE SET workshop_id=excluded.workshop_id, code=excluded.code,
             name=excluded.name, status=excluded.status, metadata=excluded.metadata, updated_at_ms=excluded.updated_at_ms`,
          [l.lineId, l.workshopId, l.code, l.name, l.status, JSON.stringify(l.metadata ?? {}), now, now],
        )
      }
      for (const t of plant.equipmentTypes) {
        await tx.run(
          `INSERT INTO equipment_type (equipment_type_id, code, name, category, metadata, created_at_ms)
           VALUES (?,?,?,?,?,?)
           ON CONFLICT(equipment_type_id) DO UPDATE SET code=excluded.code, name=excluded.name,
             category=excluded.category, metadata=excluded.metadata`,
          [t.equipmentTypeId, t.code, t.name, t.category, JSON.stringify(t.metadata ?? {}), now],
        )
      }
      for (const e of plant.equipment) {
        await tx.run(
          `INSERT INTO equipment (equipment_id, kind, code, name, line, rule_version, modbus_host, modbus_port,
             modbus_unit_id, poll_interval_ms, created_at_ms, updated_at_ms, equipment_type_id, status)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT(equipment_id) DO UPDATE SET code=excluded.code, name=excluded.name,
             equipment_type_id=excluded.equipment_type_id, status=excluded.status, updated_at_ms=excluded.updated_at_ms`,
          [
            e.equipmentId,
            // R04：未知类别落为 unclassified，绝不推断为 press/welder
            legacyKindOf(plant.equipmentTypes.find((t) => t.equipmentTypeId === e.equipmentTypeId)?.category),
            e.code,
            e.name,
            '',
            '',
            '0.0.0.0',
            502,
            1,
            200,
            now,
            now,
            e.equipmentTypeId,
            e.status,
          ],
        )
      }
      for (const a of plant.assignments) {
        await tx.run(
          `INSERT INTO equipment_assignment (assignment_id, equipment_id, line_id, effective_from_ms, effective_to_ms, note)
           VALUES (?,?,?,?,?,?)
           ON CONFLICT(assignment_id) DO UPDATE SET line_id=excluded.line_id,
             effective_from_ms=excluded.effective_from_ms, effective_to_ms=excluded.effective_to_ms, note=excluded.note`,
          [a.assignmentId, a.equipmentId, a.lineId, a.effectiveFrom, a.effectiveTo, a.note ?? ''],
        )
      }
      for (const c of plant.collectors) {
        await tx.run(
          `INSERT INTO collector (collector_id, name, status, config_version, metadata, created_at_ms, updated_at_ms)
           VALUES (?,?,?,?,?,?,?)
           ON CONFLICT(collector_id) DO UPDATE SET name=excluded.name, status=excluded.status,
             config_version=excluded.config_version, metadata=excluded.metadata, updated_at_ms=excluded.updated_at_ms`,
          [c.collectorId, c.name, c.status, c.configVersion, JSON.stringify(c.metadata ?? {}), now, now],
        )
      }
      for (const ep of plant.endpoints) {
        await tx.run(
          `INSERT INTO acquisition_endpoint (endpoint_id, collector_id, protocol, host, port, unit_id,
             poll_interval_ms, timeout_ms, status, note, updated_at_ms)
           VALUES (?,?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT(endpoint_id) DO UPDATE SET collector_id=excluded.collector_id, protocol=excluded.protocol,
             host=excluded.host, port=excluded.port, unit_id=excluded.unit_id,
             poll_interval_ms=excluded.poll_interval_ms, timeout_ms=excluded.timeout_ms,
             status=excluded.status, note=excluded.note, updated_at_ms=excluded.updated_at_ms`,
          [
            ep.endpointId,
            ep.collectorId,
            ep.protocol,
            ep.host,
            ep.port,
            ep.unitId,
            ep.pollIntervalMs,
            ep.timeoutMs,
            ep.status,
            ep.note ?? '',
            now,
          ],
        )
      }
      for (const ch of plant.channels) {
        await tx.run(
          `INSERT INTO acquisition_channel (channel_id, endpoint_id, register_type, address, bit, data_type,
             active_level, debounce_ms, updated_at_ms)
           VALUES (?,?,?,?,?,?,?,?,?)
           ON CONFLICT(channel_id) DO UPDATE SET endpoint_id=excluded.endpoint_id,
             register_type=excluded.register_type, address=excluded.address, bit=excluded.bit,
             data_type=excluded.data_type, active_level=excluded.active_level,
             debounce_ms=excluded.debounce_ms, updated_at_ms=excluded.updated_at_ms`,
          [ch.channelId, ch.endpointId, ch.registerType, ch.address, ch.bit ?? null, ch.dataType, ch.activeLevel, ch.debounceMs, now],
        )
      }
      for (const p of plant.points) {
        await tx.run(
          `UPDATE signal_point SET code=?, signal_type=?, unit=?, verified=? WHERE point_id=?`,
          [p.code, p.signalType, p.unit ?? null, p.verified, p.pointId],
        )
        await tx.run(
          `INSERT INTO signal_point (point_id, equipment_id, channel, name, sensor_name, register_type, address,
             active_level, trigger_edge, role, simulated, verified, created_at_ms, updated_at_ms, code, signal_type, unit, metadata)
           SELECT ?,?,?,?,?,COALESCE(c.register_type,'discrete-input'),COALESCE(c.address,0),
                  COALESCE(c.active_level,1),'both',?,FALSE,?,?,?,?,?,?,?
           FROM (SELECT 1) AS dummy
           LEFT JOIN acquisition_channel c ON c.channel_id = (
             SELECT channel_id FROM signal_binding WHERE point_id = ? ORDER BY effective_from_ms DESC LIMIT 1
           )
           WHERE NOT EXISTS (SELECT 1 FROM signal_point WHERE point_id = ?)`,
          [
            p.pointId,
            p.equipmentId,
            p.code,
            p.name,
            String(p.metadata?.sensorName ?? ''),
            p.role,
            p.verified,
            now,
            now,
            p.code,
            p.signalType,
            p.unit ?? null,
            JSON.stringify(p.metadata ?? {}),
            p.pointId,
            p.pointId,
          ],
        )
      }
      for (const b of plant.bindings) {
        await tx.run(
          `INSERT INTO signal_binding (binding_id, point_id, channel_id, effective_from_ms, effective_to_ms, config_version, note)
           VALUES (?,?,?,?,?,?,?)
           ON CONFLICT(binding_id) DO UPDATE SET channel_id=excluded.channel_id,
             effective_from_ms=excluded.effective_from_ms, effective_to_ms=excluded.effective_to_ms,
             config_version=excluded.config_version, note=excluded.note`,
          [b.bindingId, b.pointId, b.channelId, b.effectiveFrom, b.effectiveTo, b.configVersion, b.note ?? ''],
        )
      }
      for (const rd of plant.ruleDefinitions) {
        await tx.run(
          `INSERT INTO rule_template (rule_id, name, equipment_type_id, implementation_key, description, created_at_ms)
           VALUES (?,?,?,?,?,?)
           ON CONFLICT(rule_id) DO UPDATE SET name=excluded.name, equipment_type_id=excluded.equipment_type_id,
             implementation_key=excluded.implementation_key, description=excluded.description`,
          [rd.ruleId, rd.name, rd.equipmentTypeId, rd.implementationKey, rd.description ?? '', now],
        )
      }
      for (const rv of plant.ruleVersions) {
        // 兼容表 rule_definition 供 cycle_record.rule_version 外键引用（历史周期可能需要旧版本）
        const template = plant.ruleDefinitions.find((rd) => rd.ruleId === rv.ruleId)
        const kind = plant.equipmentTypes.find((t) => t.equipmentTypeId === template?.equipmentTypeId)?.category
        await tx.run(
          `INSERT INTO rule_definition (rule_version, equipment_kind, definition, verified, created_at_ms)
           VALUES (?,?,?,?,?) ON CONFLICT(rule_version) DO NOTHING`,
          [rv.ruleVersionId, kind === 'welder' ? 'welder' : 'press', JSON.stringify(rv.parameters), rv.verified, now],
        )
        await tx.run(
          `INSERT INTO rule_version_def (rule_version_id, rule_id, version, schema_version, parameters, verified, created_at_ms)
           VALUES (?,?,?,?,?,?,?)
           ON CONFLICT(rule_version_id) DO UPDATE SET parameters=excluded.parameters, verified=excluded.verified`,
          [rv.ruleVersionId, rv.ruleId, rv.version, rv.schemaVersion, JSON.stringify(rv.parameters), rv.verified, rv.createdAt],
        )
      }
      for (const b of plant.equipmentRuleBindings) {
        await tx.run(
          `INSERT INTO equipment_rule_binding (binding_id, equipment_id, rule_version_id, effective_from_ms, effective_to_ms, note)
           VALUES (?,?,?,?,?,?)
           ON CONFLICT(binding_id) DO UPDATE SET rule_version_id=excluded.rule_version_id,
             effective_from_ms=excluded.effective_from_ms, effective_to_ms=excluded.effective_to_ms, note=excluded.note`,
          [b.bindingId, b.equipmentId, b.ruleVersionId, b.effectiveFrom, b.effectiveTo, b.note ?? ''],
        )
      }
      for (const rb of plant.roleBindings) {
        // P011 W2：发布可能改变规则版本 → 同一角色绑定换了 binding_id 时，
        // 主键冲突不会被 (equipment_id, rule_version_id, role) 的 ON CONFLICT 捕获。
        // 先清掉同一 (设备, 规则版本, 角色) 的其它 binding_id 行，再按主键 upsert（幂等）。
        await tx.run('DELETE FROM signal_role_binding WHERE equipment_id = ? AND rule_version_id = ? AND role = ? AND binding_id <> ?', [
          rb.equipmentId,
          rb.ruleVersionId,
          rb.role,
          rb.bindingId,
        ])
        await tx.run(
          `INSERT INTO signal_role_binding (binding_id, equipment_id, rule_version_id, role, point_id)
           VALUES (?,?,?,?,?)
           ON CONFLICT(binding_id) DO UPDATE SET equipment_id=excluded.equipment_id,
             rule_version_id=excluded.rule_version_id, role=excluded.role, point_id=excluded.point_id`,
          [rb.bindingId, rb.equipmentId, rb.ruleVersionId, rb.role, rb.pointId],
        )
      }
      for (const ph of plant.phaseDefinitions) {
        await tx.run(
          `INSERT INTO process_phase_definition (phase_key, name, description, measurement_type, metadata)
           VALUES (?,?,?,?,?)
           ON CONFLICT(phase_key) DO UPDATE SET name=excluded.name, description=excluded.description,
             measurement_type=excluded.measurement_type, metadata=excluded.metadata`,
          [ph.phaseKey, ph.name, ph.description, ph.measurementType, JSON.stringify(ph.metadata ?? {})],
        )
      }
      if (plant.oee) await this.applyOee(tx, plant.oee, now)
    }
  }

  private async applyOee(db: SqlDatabase, oee: NonNullable<PlantConfig['oee']>, now: number): Promise<void> {
    for (const s of oee.shifts) {
      db.run(
        `INSERT INTO shift_definition (shift_definition_id, line_id, code, name, start_time, end_time, crosses_midnight, breaks, created_at_ms)
         VALUES (?,?,?,?,?,?,?,?,?)
         ON CONFLICT(shift_definition_id) DO UPDATE SET code=excluded.code, name=excluded.name,
           start_time=excluded.start_time, end_time=excluded.end_time,
           crosses_midnight=excluded.crosses_midnight, breaks=excluded.breaks`,
        [s.shiftDefinitionId, s.lineId ?? null, s.code, s.name, s.startTime, s.endTime, s.crossesMidnight, JSON.stringify(s.breaks ?? []), now],
      )
    }
    for (const si of oee.shiftInstances) {
      db.run(
        `INSERT INTO shift_instance (shift_instance_id, shift_definition_id, line_id, started_at_ms, ended_at_ms, note)
         VALUES (?,?,?,?,?,?) ON CONFLICT(shift_instance_id) DO UPDATE SET started_at_ms=excluded.started_at_ms,
           ended_at_ms=excluded.ended_at_ms, note=excluded.note`,
        [si.shiftInstanceId, si.shiftDefinitionId, si.lineId, si.startedAt, si.endedAt, si.note ?? ''],
      )
    }
    for (const pc of oee.productionContexts) {
      db.run(
        `INSERT INTO production_context (production_context_id, equipment_id, effective_from_ms, effective_to_ms,
           product_ref, work_order_ref, planned_cycle_ms, target_quantity, source, note)
         VALUES (?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(production_context_id) DO UPDATE SET effective_from_ms=excluded.effective_from_ms,
           effective_to_ms=excluded.effective_to_ms, product_ref=excluded.product_ref,
           work_order_ref=excluded.work_order_ref, planned_cycle_ms=excluded.planned_cycle_ms,
           target_quantity=excluded.target_quantity, source=excluded.source, note=excluded.note`,
        [
          pc.productionContextId,
          pc.equipmentId,
          pc.effectiveFrom,
          pc.effectiveTo,
          pc.productRef ?? null,
          pc.workOrderRef ?? null,
          pc.plannedCycleMs ?? null,
          pc.targetQuantity ?? null,
          pc.source,
          pc.note ?? '',
        ],
      )
    }
    for (const os of oee.operatingStates) {
      db.run(
        `INSERT INTO equipment_operating_state (state_id, equipment_id, state, source, started_at_ms, ended_at_ms, note, evidence)
         VALUES (?,?,?,?,?,?,?,?)
         ON CONFLICT(state_id) DO UPDATE SET state=excluded.state, source=excluded.source,
           started_at_ms=excluded.started_at_ms, ended_at_ms=excluded.ended_at_ms,
           note=excluded.note, evidence=excluded.evidence`,
        [os.stateId, os.equipmentId, os.state, os.source, os.startedAt, os.endedAt, os.note ?? '', JSON.stringify(os.evidence ?? [])],
      )
    }
    for (const r of oee.downtimeReasons) {
      db.run(
        `INSERT INTO downtime_reason_definition (reason_id, code, name, category, metadata)
         VALUES (?,?,?,?,?) ON CONFLICT(reason_id) DO UPDATE SET code=excluded.code, name=excluded.name,
           category=excluded.category, metadata=excluded.metadata`,
        [r.reasonId, r.code, r.name, r.category, JSON.stringify(r.metadata ?? {})],
      )
    }
    for (const d of oee.downtimes) {
      db.run(
        `INSERT INTO downtime_record (downtime_id, equipment_id, reason_id, started_at_ms, ended_at_ms, source, confirmed, evidence, note)
         VALUES (?,?,?,?,?,?,?,?,?)
         ON CONFLICT(downtime_id) DO UPDATE SET reason_id=excluded.reason_id, started_at_ms=excluded.started_at_ms,
           ended_at_ms=excluded.ended_at_ms, source=excluded.source, confirmed=excluded.confirmed,
           evidence=excluded.evidence, note=excluded.note`,
        [
          d.downtimeId,
          d.equipmentId,
          d.reasonId ?? null,
          d.startedAt,
          d.endedAt,
          d.source,
          d.confirmed,
          JSON.stringify(d.evidence ?? []),
          d.note ?? '',
        ],
      )
    }
    for (const c of oee.counts) {
      db.run(
        `INSERT INTO count_record (count_id, equipment_id, kind, quantity, started_at_ms, ended_at_ms, source, production_context_id, evidence)
         VALUES (?,?,?,?,?,?,?,?,?)
         ON CONFLICT(count_id) DO UPDATE SET quantity=excluded.quantity, started_at_ms=excluded.started_at_ms,
           ended_at_ms=excluded.ended_at_ms, source=excluded.source,
           production_context_id=excluded.production_context_id, evidence=excluded.evidence`,
        [
          c.countId,
          c.equipmentId,
          c.kind,
          c.quantity,
          c.startedAt,
          c.endedAt,
          c.source,
          c.productionContextId ?? null,
          JSON.stringify(c.evidence ?? []),
        ],
      )
    }
    for (const m of oee.metrics) {
      db.run(
        `INSERT INTO metric_definition (metric_id, key, name, unit, description)
         VALUES (?,?,?,?,?) ON CONFLICT(metric_id) DO UPDATE SET key=excluded.key, name=excluded.name,
           unit=excluded.unit, description=excluded.description`,
        [m.metricId, m.key, m.name, m.unit, m.description],
      )
    }
    for (const mv of oee.metricRuleVersions) {
      db.run(
        `INSERT INTO metric_rule_version (metric_rule_version_id, metric_id, version, requires, formula, verified, effective_from_ms, effective_to_ms)
         VALUES (?,?,?,?,?,?,?,?)
         ON CONFLICT(metric_rule_version_id) DO UPDATE SET requires=excluded.requires, formula=excluded.formula,
           verified=excluded.verified, effective_from_ms=excluded.effective_from_ms,
           effective_to_ms=excluded.effective_to_ms`,
        [
          mv.metricRuleVersionId,
          mv.metricId,
          mv.version,
          JSON.stringify(mv.requires),
          mv.formula,
          mv.verified,
          mv.effectiveFrom,
          mv.effectiveTo,
        ],
      )
    }
  }

  /* ---------------- 时间点解析（历史归属/历史规则） ---------------- */

  async lineAt(equipmentId: string, ts: number): Promise<string | null> {
    const row = await this.db.get<{ line_id: string }>(
      `SELECT line_id FROM equipment_assignment
       WHERE equipment_id = ? AND effective_from_ms <= ? AND (effective_to_ms IS NULL OR ? < effective_to_ms)
       ORDER BY effective_from_ms DESC LIMIT 1`,
      [equipmentId, ts, ts],
    )
    return row?.line_id ?? null
  }

  async ruleVersionAt(equipmentId: string, ts: number): Promise<string | null> {
    const row = await this.db.get<{ rule_version_id: string }>(
      `SELECT rule_version_id FROM equipment_rule_binding
       WHERE equipment_id = ? AND effective_from_ms <= ? AND (effective_to_ms IS NULL OR ? < effective_to_ms)
       ORDER BY effective_from_ms DESC LIMIT 1`,
      [equipmentId, ts, ts],
    )
    return row?.rule_version_id ?? null
  }

  /** 按产线与时间段统计周期数（历史归属不随当前产线漂移） */
  async cycleCountByLine(lineId: string, from: number, to: number): Promise<number> {
    const row = await this.db.get<{ c: number }>(
        `SELECT COUNT(*) AS c
         FROM cycle_record c
         JOIN equipment_assignment a
           ON a.equipment_id = c.equipment_id
          AND a.effective_from_ms <= c.started_at_ms
          AND (a.effective_to_ms IS NULL OR c.started_at_ms < a.effective_to_ms)
         WHERE a.line_id = ? AND c.started_at_ms >= ? AND c.started_at_ms <= ?`,
      [lineId, from, to],
    )
    return Number(row?.c ?? 0)
  }

  async equipmentInLine(lineId: string, ts: number): Promise<string[]> {
    const rows = await this.db.all<{ equipment_id: string }>(
        `SELECT equipment_id FROM equipment_assignment
         WHERE line_id = ? AND effective_from_ms <= ? AND (effective_to_ms IS NULL OR ? < effective_to_ms)
         ORDER BY equipment_id`,
      [lineId, ts, ts],
    )
    return rows.map((r) => r.equipment_id)
  }

  async counts(): Promise<Record<string, number>> {
    const one = async (table: string) =>
      Number((await this.db.get<{ c: number }>(`SELECT COUNT(*) AS c FROM ${table}`))?.c ?? 0)
    return {
      factory: await one('factory'),
      production_line: await one('production_line'),
      equipment_type: await one('equipment_type'),
      equipment_assignment: await one('equipment_assignment'),
      acquisition_endpoint: await one('acquisition_endpoint'),
      acquisition_channel: await one('acquisition_channel'),
      signal_binding: await one('signal_binding'),
      rule_template: await one('rule_template'),
      rule_version_def: await one('rule_version_def'),
      equipment_rule_binding: await one('equipment_rule_binding'),
      signal_role_binding: await one('signal_role_binding'),
      config_version: await one('config_version'),
      count_record: await one('count_record'),
      downtime_record: await one('downtime_record'),
      equipment_operating_state: await one('equipment_operating_state'),
      metric_rule_version: await one('metric_rule_version'),
    }
  }
}
