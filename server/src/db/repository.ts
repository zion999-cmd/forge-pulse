import type {
  CycleRecord,
  CycleStatus,
  DataQuality,
  EquipmentConfig,
  EquipmentEvent,
  ProcessPhaseRecord,
  SignalPointConfig,
} from '../../../src/models/types'
import { CONTRACT_VERSION, observedAtOf, receivedAtOf } from '../../../src/models/contract'
import type { AcquisitionHealthRecord, DataGap } from '../../../src/models/contract'
import type { SqlDatabase } from './database'
import { observe, METRIC } from '../observability/metrics'

/**
 * Repository：事实写入 + 派生结果 UPSERT + 查询。
 * 所有 SQL 保持 SQLite / PostgreSQL 可移植（毫秒整数 + JSON 文本）。
 */

/**
 * 分批多行插入（性能修复：把 N 次 `db.run` 合并为每批一行语句）。
 *
 * 语义保持不变：同一条 SQL 模板、同样的 ON CONFLICT 子句、同样的参数顺序，
 * 仍在调用方事务内执行（幂等键/唯一约束冲突处理不受影响）。
 */
const WRITE_BATCH_ROWS = 500

/** 按主键去重（保留最后一条）：派生结果在同一主键上出现多次时只写最终状态 */
function dedupeByKey<T>(items: T[], keyOf: (item: T) => string): T[] {
  if (items.length < 2) return items
  const byKey = new Map<string, T>()
  for (const item of items) byKey.set(keyOf(item), item)
  return [...byKey.values()]
}

export async function insertMany(
  db: SqlDatabase,
  prefix: string,
  suffix: string,
  rows: readonly unknown[][],
  /** 主键列下标：同一批内重复键必须按"后者覆盖前者"收敛，否则 PostgreSQL 会报
   *  `ON CONFLICT DO UPDATE command cannot affect row a second time`（逐行写入时不存在该问题）。 */
  keyIndex = 0,
): Promise<void> {
  if (rows.length === 0) return
  const cols = rows[0].length
  const tuple = `(${Array.from({ length: cols }, () => '?').join(',')})`
  // 批内重复主键：多行 `ON CONFLICT` 无法在同一语句里二次命中同一行，行为会与逐行写入不同。
  // 派生引擎保证同批周期键/阶段键/gap 键唯一，因此这里把"同批重复键"当作**显式约束违反**拒绝，
  // 而不是静默选一条（静默收敛可能改变历史结果，也让调用方无从察觉）。
  const seen = new Set<unknown>()
  const duplicates = new Set<unknown>()
  for (const row of rows) {
    const key = row[keyIndex]
    if (seen.has(key)) duplicates.add(key)
    seen.add(key)
  }
  if (duplicates.size > 0) {
    throw new Error(
      `BATCH_DUPLICATE_KEY: 同一批次内出现重复主键 ${[...duplicates].slice(0, 3).join(',')}` +
        `${duplicates.size > 3 ? ` 等 ${duplicates.size} 个` : ''}（批量写入要求批内键唯一）`,
    )
  }
  for (let start = 0; start < rows.length; start += WRITE_BATCH_ROWS) {
    const chunk = rows.slice(start, start + WRITE_BATCH_ROWS)
    const values = chunk.map(() => tuple).join(',')
    await db.run(`${prefix} VALUES ${values} ${suffix}`, chunk.flat())
  }
}


/* ---------------- 派生行构造与内容签名（"只写变化"判定的唯一口径） ---------------- */

function cycleRecordToRow(record: CycleRecord, ruleVersion: string): unknown[] {
  return [
    record.cycleKey ?? `${record.equipmentId}|${Math.round(record.startAt)}|${record.ruleVersion ?? ruleVersion}`,
    record.equipmentId,
    record.kind,
    record.seq,
    Math.round(record.startAt),
    Math.round(record.endAt),
    Math.round(record.totalMs),
    record.metric.key,
    record.metric.label,
    Math.round(record.metric.valueMs),
    'v1',
    record.status,
    record.statusNote ?? null,
    record.quality,
    record.ruleVersion ?? ruleVersion,
    JSON.stringify(record.segments ?? []),
    JSON.stringify(record.evidenceEventIds ?? []),
  ]
}

function phaseRecordToRow(phase: ProcessPhaseRecord): unknown[] {
  return [
    phase.id,
    phase.equipmentId,
    phase.phase,
    Math.round(phase.enteredAt),
    phase.exitedAt == null ? null : Math.round(phase.exitedAt),
    Math.round(phase.durationMs),
    phase.inferred,
    phase.ruleVersion,
    phase.quality,
    JSON.stringify(phase.evidenceEventIds),
  ]
}

const signatureOf = (values: readonly unknown[]): string =>
  values.map((value) => (value === null || value === undefined ? '\u0000' : String(value))).join('\u0001')

function cycleRowSignatureFromValues(values: readonly unknown[]): string {
  return signatureOf(values)
}

function phaseRowSignatureFromValues(values: readonly unknown[]): string {
  return signatureOf(values)
}

/** 从数据库行构造与写入值同口径的签名（列顺序必须与 INSERT 一致） */
function cycleRowSignature(row: Record<string, unknown>): string {
  return signatureOf([
    row.cycle_key, row.equipment_id, row.kind, row.seq, row.started_at_ms, row.ended_at_ms, row.total_ms,
    row.metric_key, row.metric_label, row.metric_value_ms, row.metric_version, row.status, row.status_note,
    row.quality, row.rule_version,
    typeof row.segments === 'string' ? row.segments : JSON.stringify(row.segments ?? []),
    typeof row.evidence_event_ids === 'string' ? row.evidence_event_ids : JSON.stringify(row.evidence_event_ids ?? []),
  ])
}

function phaseRowSignature(row: Record<string, unknown>): string {
  return signatureOf([
    row.phase_id, row.equipment_id, row.phase, row.entered_at_ms, row.exited_at_ms, row.duration_ms,
    row.inferred, row.rule_version, row.quality,
    typeof row.evidence_event_ids === 'string' ? row.evidence_event_ids : JSON.stringify(row.evidence_event_ids ?? []),
  ])
}

export class Repository {
  constructor(private readonly db: SqlDatabase) {}

  /** 暴露底层执行器（同一事务连接）——派生任务登记必须与事实写入同事务 */
  get database(): SqlDatabase {
    return this.db
  }

  /* ---------------- 元数据 ---------------- */

  async upsertEquipment(configs: EquipmentConfig[], now: number): Promise<void> {
    for (const c of configs) {
      await this.db.run(
        `INSERT INTO equipment (equipment_id, kind, code, name, line, rule_version,
           modbus_host, modbus_port, modbus_unit_id, poll_interval_ms, created_at_ms, updated_at_ms)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(equipment_id) DO UPDATE SET
           kind=excluded.kind, code=excluded.code, name=excluded.name, line=excluded.line,
           rule_version=excluded.rule_version, modbus_host=excluded.modbus_host,
           modbus_port=excluded.modbus_port, modbus_unit_id=excluded.modbus_unit_id,
           poll_interval_ms=excluded.poll_interval_ms, updated_at_ms=excluded.updated_at_ms`,
        [
          c.id,
          c.kind,
          c.code,
          c.name,
          c.line,
          c.rule.version,
          c.modbus.host,
          c.modbus.port,
          c.modbus.unitId,
          c.modbus.pollIntervalMs,
          now,
          now,
        ],
      )

      await this.db.run(
        `INSERT INTO rule_definition (rule_version, equipment_kind, definition, verified, created_at_ms)
         VALUES (?,?,?,?,?)
         ON CONFLICT(rule_version) DO UPDATE SET
           definition=excluded.definition, verified=excluded.verified`,
        [c.rule.version, c.kind, JSON.stringify(c.rule), c.rule.verified, now],
      )

      for (const p of c.points) {
        await this.db.run(
          `INSERT INTO signal_point (point_id, equipment_id, channel, name, sensor_name,
             register_type, address, active_level, trigger_edge, role, verified, simulated,
             created_at_ms, updated_at_ms)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT(point_id) DO UPDATE SET
             channel=excluded.channel, name=excluded.name, sensor_name=excluded.sensor_name,
             register_type=excluded.register_type, address=excluded.address,
             active_level=excluded.active_level, trigger_edge=excluded.trigger_edge,
             role=excluded.role, verified=excluded.verified, simulated=excluded.simulated,
             updated_at_ms=excluded.updated_at_ms`,
          [
            p.id,
            c.id,
            p.channel,
            p.name,
            p.sensorName,
            p.registerType,
            p.address,
            p.activeLevel,
            p.triggerEdge,
            p.role,
            p.verified,
            p.simulated,
            now,
            now,
          ],
        )
      }
    }
  }

  /* ---------------- 事实写入（幂等） ---------------- */

  /**
   * 写入一批事件，返回实际插入与重复条数。
   * 依赖 signal_event.dedupe_key / system_event.dedupe_key 唯一约束实现幂等，
   * 使用 `ON CONFLICT DO NOTHING` + 逐条 changes 计数（方言均支持）。
   */
  async insertEvents(events: EquipmentEvent[]): Promise<{
    inserted: number
    duplicates: number
    insertedEvents: EquipmentEvent[]
  }> {
    let inserted = 0
    let duplicates = 0
    const insertedEvents: EquipmentEvent[] = []

    for (const ev of events) {
      const dedupeKey = ev.dedupeKey ?? ev.id
      const observed = observedAtOf(ev)
      const received = receivedAtOf(ev)

      if (ev.kind === 'signal') {
        const res = await this.db.run(
          `INSERT INTO signal_event (event_id, dedupe_key, schema_version, equipment_id, point_id,
             channel, level, edge, observed_at_ms, received_at_ms, sequence, quality, collector_id, rule_version, event_origin)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT(dedupe_key) DO NOTHING`,
          [
            ev.id,
            dedupeKey,
            ev.schemaVersion ?? CONTRACT_VERSION,
            ev.equipmentId,
            ev.pointId,
            ev.channel,
            ev.level,
            ev.edge,
            observed,
            received,
            ev.sequence ?? null,
            ev.quality,
            ev.collectorId ?? null,
            ev.ruleVersion ?? null,
            ev.origin ?? 'transition',
          ],
        )
        if (res.changes > 0) {
          inserted += 1
          insertedEvents.push(ev)
        } else duplicates += 1
      } else if (ev.kind === 'comm' || ev.kind === 'anomaly' || ev.kind === 'info') {
        const res = await this.db.run(
          `INSERT INTO system_event (event_id, dedupe_key, schema_version, equipment_id, kind,
             observed_at_ms, received_at_ms, sequence, quality, status, code, severity, message,
             latency_ms, collector_id)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT(dedupe_key) DO NOTHING`,
          [
            ev.id,
            dedupeKey,
            ev.schemaVersion ?? CONTRACT_VERSION,
            ev.equipmentId,
            ev.kind,
            observed,
            received,
            ev.sequence ?? null,
            ev.quality,
            ev.kind === 'comm' ? ev.status : null,
            ev.kind === 'anomaly' ? ev.code : null,
            ev.kind === 'anomaly' ? ev.severity : null,
            ev.kind === 'comm' ? ev.detail : ev.kind === 'anomaly' ? ev.message : ev.message,
            ev.kind === 'comm' ? (ev.latencyMs ?? null) : null,
            ev.collectorId ?? null,
          ],
        )
        if (res.changes > 0) {
          inserted += 1
          insertedEvents.push(ev)
        } else duplicates += 1
      } else {
        // cycle / phase 事件属于派生内容，不作为原始事实入库（避免与派生表重复）
        duplicates++
      }
    }

    return { inserted, duplicates, insertedEvents }
  }

  async recordBatch(input: {
    batchId: string
    collectorId: string
    receivedAt: number
    eventCount: number
    insertedCount: number
    duplicateCount: number
    outOfOrderCount: number
    note?: string
  }): Promise<void> {
    await this.db.run(
      `INSERT INTO ingest_batch (batch_id, collector_id, received_at_ms, event_count,
         inserted_count, duplicate_count, out_of_order_count, note)
       VALUES (?,?,?,?,?,?,?,?)
       ON CONFLICT(batch_id) DO NOTHING`,
      [
        input.batchId,
        input.collectorId,
        input.receivedAt,
        input.eventCount,
        input.insertedCount,
        input.duplicateCount,
        input.outOfOrderCount,
        input.note ?? '',
      ],
    )
  }

  /* ---------------- 派生结果（UPSERT，可重算） ---------------- */

  /**
   * 同设备派生写入的**事务级**串行锁：拿到锁之后再读取事实快照，
   * 避免并发批次用旧快照覆盖新结果；不同设备互不阻塞。
   */
  async acquireDeviceDerivationLock(equipmentId: string): Promise<void> {
    // hashtext 稳定 32 位整数；单个参数即事务级 advisory lock（事务结束自动释放）
    await this.db.get('SELECT pg_advisory_xact_lock(hashtext(?)) AS locked', [`derive:${equipmentId}`])
  }

  /** 读取该设备已存在的周期行（用于"只写变化"判定） */
  private async existingCycles(equipmentId: string, keys: readonly string[]): Promise<Map<string, string>> {
    const map = new Map<string, string>()
    // 只读**本次要写的主键**：不随历史规模增长（此前按设备全量读取，10 万事件时单批 1s+）
    for (let index = 0; index < keys.length; index += 500) {
      const chunk = keys.slice(index, index + 500)
      const rows = await this.db.all<Record<string, unknown>>(
        `SELECT cycle_key, equipment_id, kind, seq, started_at_ms, ended_at_ms, total_ms, metric_key,
                metric_label, metric_value_ms, metric_version, status, status_note, quality, rule_version,
                segments, evidence_event_ids
           FROM cycle_record WHERE equipment_id = ? AND cycle_key = ANY(?)`,
        [equipmentId, chunk],
      )
      for (const row of rows) map.set(String(row.cycle_key), cycleRowSignature(row))
    }
    return map
  }

  /** 读取该设备已存在的阶段行（用于"只写变化"判定） */
  private async existingPhases(equipmentId: string, ids: readonly string[]): Promise<Map<string, string>> {
    const map = new Map<string, string>()
    // 同上：只读本次要写的主键，避免"每批扫全设备阶段"（阶段行数是周期行的 4 倍）
    for (let index = 0; index < ids.length; index += 500) {
      const chunk = ids.slice(index, index + 500)
      const rows = await this.db.all<Record<string, unknown>>(
        `SELECT phase_id, equipment_id, phase, entered_at_ms, exited_at_ms, duration_ms, inferred,
                rule_version, quality, evidence_event_ids
           FROM process_phase WHERE equipment_id = ? AND phase_id = ANY(?)`,
        [equipmentId, chunk],
      )
      for (const row of rows) map.set(String(row.phase_id), phaseRowSignature(row))
    }
    return map
  }

  async upsertCycles(records: CycleRecord[], ruleVersion: string): Promise<void> {
    const rows = dedupeByKey(records, (record) => String(record.cycleKey)).map((record) => cycleRecordToRow(record, ruleVersion))
    await insertMany(
      this.db,
      `INSERT INTO cycle_record (cycle_key, equipment_id, kind, seq, started_at_ms, ended_at_ms,
         total_ms, metric_key, metric_label, metric_value_ms, metric_version, status, status_note,
         quality, rule_version, segments, evidence_event_ids)`,
      `ON CONFLICT(cycle_key) DO UPDATE SET
         seq=excluded.seq, started_at_ms=excluded.started_at_ms, ended_at_ms=excluded.ended_at_ms,
         total_ms=excluded.total_ms, metric_value_ms=excluded.metric_value_ms,
         status=excluded.status, status_note=excluded.status_note, quality=excluded.quality,
         rule_version=excluded.rule_version, segments=excluded.segments,
         evidence_event_ids=excluded.evidence_event_ids
       WHERE cycle_record.seq IS DISTINCT FROM excluded.seq
          OR cycle_record.started_at_ms IS DISTINCT FROM excluded.started_at_ms
          OR cycle_record.ended_at_ms IS DISTINCT FROM excluded.ended_at_ms
          OR cycle_record.total_ms IS DISTINCT FROM excluded.total_ms
          OR cycle_record.metric_value_ms IS DISTINCT FROM excluded.metric_value_ms
          OR cycle_record.status IS DISTINCT FROM excluded.status
          OR cycle_record.status_note IS DISTINCT FROM excluded.status_note
          OR cycle_record.quality IS DISTINCT FROM excluded.quality
          OR cycle_record.rule_version IS DISTINCT FROM excluded.rule_version
          OR cycle_record.segments IS DISTINCT FROM excluded.segments
          OR cycle_record.evidence_event_ids IS DISTINCT FROM excluded.evidence_event_ids`,
      rows,
    )
  }

  /**
   * 只写变化的周期（P0 整改）：与库内既有行比较，未变化的行不重复 UPDATE。
   * 语义与 `upsertCycles` 完全一致（新增/变化都写），只是跳过无变化的行。
   */
  async upsertCyclesIfChanged(
    input: CycleRecord[],
    ruleVersion: string,
  ): Promise<{ inserted: number; updated: number; unchanged: number }> {
    // 同一主键在一批里出现多次（例如同毫秒事件让派生在同一毫秒开合两次）→ 保留最后一条，
    // 批量写入要求批内键唯一（BATCH_DUPLICATE_KEY），且"最后一条"才是该主键的最终状态。
    const records = dedupeByKey(input, (record) => String(record.cycleKey))
    if (records.length === 0) return { inserted: 0, updated: 0, unchanged: 0 }
    const existing = await this.existingCycles(
      records[0].equipmentId,
      records.map((record) => String(record.cycleKey)),
    )
    const changed: CycleRecord[] = []
    let unchanged = 0
    let inserted = 0
    let updated = 0
    for (const record of records) {
      const row = cycleRecordToRow(record, ruleVersion)
      const key = String(row[0])
      const signature = cycleRowSignatureFromValues(row)
      const previous = existing.get(key)
      if (previous === undefined) {
        inserted += 1
        changed.push(record)
      } else if (previous !== signature) {
        updated += 1
        changed.push(record)
      } else {
        unchanged += 1
      }
    }
    if (changed.length > 0) await this.upsertCycles(changed, ruleVersion)
    observe(METRIC.derivationCycleWrites, inserted + updated, { kind: 'inserted+updated' })
    observe(METRIC.derivationCycleUnchanged, unchanged, { kind: 'unchanged' })
    return { inserted, updated, unchanged }
  }

  /** 只写变化的阶段（同上） */
  async upsertPhasesIfChanged(
    phases: ProcessPhaseRecord[],
  ): Promise<{ inserted: number; updated: number; unchanged: number }> {
    if (phases.length === 0) return { inserted: 0, updated: 0, unchanged: 0 }
    const existing = await this.existingPhases(
      phases[0].equipmentId,
      phases.map((phase) => String(phase.id)),
    )
    const changed: ProcessPhaseRecord[] = []
    let unchanged = 0
    let inserted = 0
    let updated = 0
    for (const phase of phases) {
      const row = phaseRecordToRow(phase)
      const key = String(row[0])
      const signature = phaseRowSignatureFromValues(row)
      const previous = existing.get(key)
      if (previous === undefined) {
        inserted += 1
        changed.push(phase)
      } else if (previous !== signature) {
        updated += 1
        changed.push(phase)
      } else {
        unchanged += 1
      }
    }
    if (changed.length > 0) await this.upsertPhases(changed)
    return { inserted, updated, unchanged }
  }

  async upsertPhases(phases: ProcessPhaseRecord[]): Promise<void> {
    const rows = dedupeByKey(phases, (phase) => String(phase.id)).map((phase) => phaseRecordToRow(phase))
    await insertMany(
      this.db,
      `INSERT INTO process_phase (phase_id, equipment_id, phase, entered_at_ms, exited_at_ms,
         duration_ms, inferred, rule_version, quality, evidence_event_ids)`,
      `ON CONFLICT(phase_id) DO UPDATE SET
         exited_at_ms=excluded.exited_at_ms, duration_ms=excluded.duration_ms,
         inferred=excluded.inferred, quality=excluded.quality,
         evidence_event_ids=excluded.evidence_event_ids
       WHERE process_phase.exited_at_ms IS DISTINCT FROM excluded.exited_at_ms
          OR process_phase.duration_ms IS DISTINCT FROM excluded.duration_ms
          OR process_phase.inferred IS DISTINCT FROM excluded.inferred
          OR process_phase.quality IS DISTINCT FROM excluded.quality
          OR process_phase.evidence_event_ids IS DISTINCT FROM excluded.evidence_event_ids`,
      rows,
    )
  }

  async upsertState(input: {
    equipmentId: string
    commStatus: string
    phase: string
    phaseSince: number | null
    phaseInferred: boolean
    quality: DataQuality
    qualityReason: string | null
    activeCycleKey: string | null
    lastSuccessAt: number | null
    updatedAt: number
  }): Promise<void> {
    await this.db.run(
      `INSERT INTO equipment_state (equipment_id, comm_status, phase, phase_since_ms, phase_inferred,
         quality, quality_reason, active_cycle_key, last_success_at_ms, updated_at_ms)
       VALUES (?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(equipment_id) DO UPDATE SET
         comm_status=excluded.comm_status, phase=excluded.phase, phase_since_ms=excluded.phase_since_ms,
         phase_inferred=excluded.phase_inferred, quality=excluded.quality,
         quality_reason=excluded.quality_reason, active_cycle_key=excluded.active_cycle_key,
         last_success_at_ms=excluded.last_success_at_ms, updated_at_ms=excluded.updated_at_ms`,
      [
        input.equipmentId,
        input.commStatus,
        input.phase,
        input.phaseSince,
        input.phaseInferred,
        input.quality,
        input.qualityReason,
        input.activeCycleKey,
        input.lastSuccessAt,
        input.updatedAt,
      ],
    )
  }

  async upsertHealth(h: AcquisitionHealthRecord): Promise<void> {
    await this.db.run(
      `INSERT INTO acquisition_health (equipment_id, comm_status, last_success_at_ms, last_signal_at_ms,
         latency_ms, consecutive_failures, quality, gap_started_at_ms, updated_at_ms)
       VALUES (?,?,?,?,?,?,?,?,?)
       ON CONFLICT(equipment_id) DO UPDATE SET
         comm_status=excluded.comm_status, last_success_at_ms=excluded.last_success_at_ms,
         last_signal_at_ms=excluded.last_signal_at_ms, latency_ms=excluded.latency_ms,
         consecutive_failures=excluded.consecutive_failures, quality=excluded.quality,
         gap_started_at_ms=excluded.gap_started_at_ms, updated_at_ms=excluded.updated_at_ms`,
      [
        h.equipmentId,
        h.commStatus,
        h.lastSuccessAt,
        h.lastSignalAt,
        h.latencyMs,
        h.consecutiveFailures,
        h.quality,
        h.gapStartedAt,
        h.updatedAt,
      ],
    )
  }

  async replaceGaps(equipmentId: string, gaps: DataGap[]): Promise<void> {
    await this.db.run(`DELETE FROM data_gap WHERE equipment_id = ?`, [equipmentId])
    await insertMany(
      this.db,
      `INSERT INTO data_gap (gap_id, equipment_id, from_at_ms, to_at_ms, reason, quality, note)`,
      '',
      gaps.map((g) => [g.id, g.equipmentId, g.fromAt, g.toAt, g.reason, g.quality, g.note]),
    )
  }

  /* ---------------- 查询 ---------------- */

  private eventsFromRows(signals: Record<string, any>[], systems: Record<string, any>[]): EquipmentEvent[] {
    return [
      ...signals.map((row) => ({
        id: String(row.event_id),
        dedupeKey: String(row.dedupe_key),
        schemaVersion: Number(row.schema_version),
        equipmentId: String(row.equipment_id),
        ts: Number(row.observed_at_ms),
        observedAt: Number(row.observed_at_ms),
        receivedAt: Number(row.received_at_ms),
        sequence: row.sequence == null ? undefined : Number(row.sequence),
        source: 'live' as const,
        quality: row.quality as DataQuality,
        collectorId: row.collector_id ?? undefined,
        kind: 'signal' as const,
        pointId: String(row.point_id),
        channel: String(row.channel),
        level: Number(row.level) as 0 | 1,
        edge: row.edge as 'rising' | 'falling',
        origin: (row.event_origin ?? 'transition') as 'transition' | 'snapshot',
      })),
      ...systems.map((row) => {
        const base = {
          id: String(row.event_id),
          dedupeKey: String(row.dedupe_key),
          schemaVersion: Number(row.schema_version),
          equipmentId: String(row.equipment_id),
          ts: Number(row.observed_at_ms),
          observedAt: Number(row.observed_at_ms),
          receivedAt: Number(row.received_at_ms),
          sequence: row.sequence == null ? undefined : Number(row.sequence),
          source: 'live' as const,
          quality: row.quality as DataQuality,
          collectorId: row.collector_id ?? undefined,
        }
        if (row.kind === 'comm') {
          return {
            ...base,
            kind: 'comm' as const,
            status: row.status,
            detail: row.message,
            latencyMs: row.latency_ms ?? undefined,
          }
        }
        if (row.kind === 'anomaly') {
          return {
            ...base,
            kind: 'anomaly' as const,
            code: row.code,
            message: row.message,
            severity: row.severity,
          }
        }
        return { ...base, kind: 'info' as const, message: row.message }
      }),
    ]
  }

  /** 水位之后的新事实（`ORDER BY observed_at_ms, event_id` 的严格后继）——增量派生的唯一读取口径 */
  async loadEventsAfter(
    equipmentId: string,
    observedAt: number,
    eventId: string,
    limit: number,
  ): Promise<EquipmentEvent[]> {
    const signals = await this.db.all<Record<string, any>>(
      `SELECT * FROM signal_event
        WHERE equipment_id = ? AND (observed_at_ms > ? OR (observed_at_ms = ? AND event_id > ?))
        ORDER BY observed_at_ms ASC, event_id ASC LIMIT ?`,
      [equipmentId, observedAt, observedAt, eventId, limit],
    )
    const systems = await this.db.all<Record<string, any>>(
      `SELECT * FROM system_event
        WHERE equipment_id = ? AND (observed_at_ms > ? OR (observed_at_ms = ? AND event_id > ?))
        ORDER BY observed_at_ms ASC, event_id ASC LIMIT ?`,
      [equipmentId, observedAt, observedAt, eventId, limit],
    )
    return [...this.eventsFromRows(signals, []) , ...this.eventsFromRows([], systems)].sort(
      (a, b) => Number(a.observedAt ?? a.ts ?? 0) - Number(b.observedAt ?? b.ts ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    )
  }

  /**
   * 迟到区间读取（有界）：`observed_at` 在 [from, to] 内的事件，按 (observed_at, event_id) 升序。
   * 迟到回填同样必须受单次读取上限约束，否则一次大范围修正会退化成全历史读取。
   */
  async loadEventsRange(
    equipmentId: string,
    fromObservedAt: number,
    toObservedAt: number,
    limit: number,
  ): Promise<EquipmentEvent[]> {
    const signals = await this.db.all<Record<string, any>>(
      `SELECT * FROM signal_event
        WHERE equipment_id = ? AND observed_at_ms >= ? AND observed_at_ms <= ?
        ORDER BY observed_at_ms ASC, event_id ASC LIMIT ?`,
      [equipmentId, fromObservedAt, toObservedAt, limit],
    )
    const systems = await this.db.all<Record<string, any>>(
      `SELECT * FROM system_event
        WHERE equipment_id = ? AND observed_at_ms >= ? AND observed_at_ms <= ?
        ORDER BY observed_at_ms ASC, event_id ASC LIMIT ?`,
      [equipmentId, fromObservedAt, toObservedAt, limit],
    )
    return [...this.eventsFromRows(signals, []), ...this.eventsFromRows([], systems)].sort(
      (a, b) => Number(a.observedAt ?? a.ts ?? 0) - Number(b.observedAt ?? b.ts ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    )
  }

  /**
   * 迟到区间**分页**读取（严格前进的完整排序键游标）：
   * `(observed_at, event_id) > (fromTs, fromId)` 且 `(observed_at, event_id) <= (toTs, toId)`。
   *
   * 不能用 `observed_at >= from` 的闭区间：同毫秒可能有多条事件，闭区间会让续跑重复读取边界事件，
   * 永远前进不了（同毫秒事件数 > 单批上限时尤其明显）。
   */
  async loadEventsRangeAfter(
    equipmentId: string,
    fromTs: number,
    fromId: string,
    toTs: number,
    toId: string,
    limit: number,
  ): Promise<EquipmentEvent[]> {
    const after = `(observed_at_ms > ? OR (observed_at_ms = ? AND event_id > ?))`
    const until = `(observed_at_ms < ? OR (observed_at_ms = ? AND event_id <= ?))`
    const params = [equipmentId, fromTs, fromTs, fromId, toTs, toTs, toId, limit]
    const signals = await this.db.all<Record<string, any>>(
      `SELECT * FROM signal_event WHERE equipment_id = ? AND ${after} AND ${until}
        ORDER BY observed_at_ms ASC, event_id ASC LIMIT ?`,
      params,
    )
    const systems = await this.db.all<Record<string, any>>(
      `SELECT * FROM system_event WHERE equipment_id = ? AND ${after} AND ${until}
        ORDER BY observed_at_ms ASC, event_id ASC LIMIT ?`,
      params,
    )
    return [...this.eventsFromRows(signals, []), ...this.eventsFromRows([], systems)].sort(
      (a, b) => Number(a.observedAt ?? a.ts ?? 0) - Number(b.observedAt ?? b.ts ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    )
  }

  /** 迟到区间读取（**含**游标本身）：用于任务登记的初始下界 */
  async loadEventsRangeFrom(
    equipmentId: string,
    fromTs: number,
    fromId: string,
    toTs: number,
    toId: string,
    limit: number,
  ): Promise<EquipmentEvent[]> {
    const since = `(observed_at_ms > ? OR (observed_at_ms = ? AND event_id >= ?))`
    const until = `(observed_at_ms < ? OR (observed_at_ms = ? AND event_id <= ?))`
    const params = [equipmentId, fromTs, fromTs, fromId, toTs, toTs, toId, limit]
    const signals = await this.db.all<Record<string, any>>(
      `SELECT * FROM signal_event WHERE equipment_id = ? AND ${since} AND ${until}
        ORDER BY observed_at_ms ASC, event_id ASC LIMIT ?`,
      params,
    )
    const systems = await this.db.all<Record<string, any>>(
      `SELECT * FROM system_event WHERE equipment_id = ? AND ${since} AND ${until}
        ORDER BY observed_at_ms ASC, event_id ASC LIMIT ?`,
      params,
    )
    return [...this.eventsFromRows(signals, []), ...this.eventsFromRows([], systems)].sort(
      (a, b) => Number(a.observedAt ?? a.ts ?? 0) - Number(b.observedAt ?? b.ts ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    )
  }

  /**
   * 历史修正后的**受控清理**：在给定窗口内删除"本次重算不再产生"的周期/阶段。
   * 只删 `started_at/entered_at >= fromMs` 的行，且只删本次未生成的键——
   * 迟到事件改变周期边界时，旧键否则会永久残留（与全量重放不一致）。
   */
  async reconcileDerivedRows(
    equipmentId: string,
    fromMs: number,
    cycleKeys: readonly string[],
    phaseIds: readonly string[],
  ): Promise<{ cyclesRemoved: number; phasesRemoved: number }> {
    const cycleList = cycleKeys.length > 0 ? cycleKeys : ['']
    const phaseList = phaseIds.length > 0 ? phaseIds : ['']
    const cycles = await this.db.run(
      `DELETE FROM cycle_record
        WHERE equipment_id = ? AND started_at_ms >= ? AND NOT (cycle_key = ANY(?))`,
      [equipmentId, fromMs, cycleList],
    )
    const phases = await this.db.run(
      `DELETE FROM process_phase
        WHERE equipment_id = ? AND entered_at_ms >= ? AND NOT (phase_id = ANY(?))`,
      [equipmentId, fromMs, phaseList],
    )
    return { cyclesRemoved: Number(cycles.changes ?? 0), phasesRemoved: Number(phases.changes ?? 0) }
  }

  /** 缺口按 id 追加/更新（增量路径不能用 replaceGaps 清空历史缺口证据） */
  async upsertGaps(equipmentId: string, gaps: DataGap[]): Promise<void> {
    if (gaps.length === 0) return
    await insertMany(
      this.db,
      `INSERT INTO data_gap (gap_id, equipment_id, from_at_ms, to_at_ms, reason, quality, note)`,
      `ON CONFLICT(gap_id) DO UPDATE SET from_at_ms=excluded.from_at_ms, to_at_ms=excluded.to_at_ms,
         reason=excluded.reason, quality=excluded.quality, note=excluded.note`,
      gaps.map((g) => [g.id, equipmentId, g.fromAt, g.toAt, g.reason, g.quality, g.note]),
    )
  }

  async loadEvents(filter: {
    equipmentId?: string
    from?: number
    to?: number
    pointId?: string
    limit?: number
  } = {}): Promise<EquipmentEvent[]> {
    const baseWhere: string[] = []
    const baseParams: unknown[] = []
    if (filter.equipmentId) {
      baseWhere.push('equipment_id = ?')
      baseParams.push(filter.equipmentId)
    }
    if (filter.from != null) {
      baseWhere.push('observed_at_ms >= ?')
      baseParams.push(filter.from)
    }
    if (filter.to != null) {
      baseWhere.push('observed_at_ms <= ?')
      baseParams.push(filter.to)
    }

    const signalWhere = [...baseWhere]
    const signalParams = [...baseParams]
    if (filter.pointId) {
      signalWhere.push('point_id = ?')
      signalParams.push(filter.pointId)
    }

    const signals = await this.db.all<Record<string, any>>(
      `SELECT * FROM signal_event ${signalWhere.length ? `WHERE ${signalWhere.join(' AND ')}` : ''}
       ORDER BY observed_at_ms ASC, event_id ASC`,
      signalParams,
    )
    // 系统事件没有 point_id，按点位过滤时不返回
    const systems = filter.pointId
      ? []
      : await this.db.all<Record<string, any>>(
          `SELECT * FROM system_event ${baseWhere.length ? `WHERE ${baseWhere.join(' AND ')}` : ''}
           ORDER BY observed_at_ms ASC, event_id ASC`,
          baseParams,
        )

    const events: EquipmentEvent[] = this.eventsFromRows(signals, systems)

    const sorted = events.sort((a, b) => {
      const d = observedAtOf(a) - observedAtOf(b)
      if (d !== 0) return d
      return a.id.localeCompare(b.id)
    })
    return filter.limit ? sorted.slice(-filter.limit) : sorted
  }

  async loadCycles(filter: { equipmentId?: string; from?: number; to?: number; limit?: number } = {}): Promise<CycleRecord[]> {
    const where: string[] = []
    const params: unknown[] = []
    if (filter.equipmentId) {
      where.push('equipment_id = ?')
      params.push(filter.equipmentId)
    }
    if (filter.from != null) {
      where.push('started_at_ms >= ?')
      params.push(filter.from)
    }
    if (filter.to != null) {
      where.push('started_at_ms <= ?')
      params.push(filter.to)
    }
    const sql = `SELECT * FROM cycle_record ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY started_at_ms DESC LIMIT ${filter.limit ?? 1000}`
    const rows = await this.db.all<Record<string, any>>(sql, params)
    return rows.map((row) => ({
      id: String(row.cycle_key),
      cycleKey: String(row.cycle_key),
      equipmentId: String(row.equipment_id),
      kind: row.kind as 'press' | 'welder',
      seq: Number(row.seq ?? 0),
      startAt: Number(row.started_at_ms),
      endAt: Number(row.ended_at_ms),
      totalMs: Number(row.total_ms),
      metric: {
        key: String(row.metric_key),
        label: String(row.metric_label),
        valueMs: Number(row.metric_value_ms),
      },
      segments: JSON.parse(String(row.segments)),
      status: row.status as CycleStatus,
      statusNote: row.status_note ?? undefined,
      quality: row.quality as DataQuality,
      ruleVersion: String(row.rule_version),
      evidenceEventIds: JSON.parse(String(row.evidence_event_ids)),
    }))
  }

  async loadPhases(filter: { equipmentId?: string; limit?: number } = {}): Promise<ProcessPhaseRecord[]> {
    const where = filter.equipmentId ? 'WHERE equipment_id = ?' : ''
    const params = filter.equipmentId ? [filter.equipmentId] : []
    const rows = await this.db.all<Record<string, any>>(
      `SELECT * FROM process_phase ${where} ORDER BY entered_at_ms DESC LIMIT ${filter.limit ?? 1000}`,
      params,
    )
    return rows.map((row) => ({
        id: String(row.phase_id),
        equipmentId: String(row.equipment_id),
        phase: row.phase,
        enteredAt: Number(row.entered_at_ms),
        exitedAt: row.exited_at_ms == null ? null : Number(row.exited_at_ms),
        durationMs: Number(row.duration_ms),
        inferred: Number(row.inferred) === 1,
        ruleVersion: String(row.rule_version),
        evidenceEventIds: JSON.parse(String(row.evidence_event_ids)),
        quality: row.quality as DataQuality,
      }))
  }

  async loadHealth(equipmentId?: string): Promise<AcquisitionHealthRecord[]> {
    const rows = await this.db.all<Record<string, any>>(
      `SELECT * FROM acquisition_health ${equipmentId ? 'WHERE equipment_id = ?' : ''} ORDER BY equipment_id`,
      equipmentId ? [equipmentId] : [],
    )
    return rows.map((row) => ({
      equipmentId: String(row.equipment_id),
      commStatus: row.comm_status,
      lastSuccessAt: row.last_success_at_ms == null ? null : Number(row.last_success_at_ms),
      lastSignalAt: row.last_signal_at_ms == null ? null : Number(row.last_signal_at_ms),
      latencyMs: row.latency_ms == null ? null : Number(row.latency_ms),
      consecutiveFailures: Number(row.consecutive_failures),
      quality: row.quality as DataQuality,
      gapStartedAt: row.gap_started_at_ms == null ? null : Number(row.gap_started_at_ms),
      updatedAt: Number(row.updated_at_ms),
    }))
  }

  async loadGaps(equipmentId?: string): Promise<DataGap[]> {
    const rows = await this.db.all<Record<string, any>>(
      `SELECT * FROM data_gap ${equipmentId ? 'WHERE equipment_id = ?' : ''} ORDER BY from_at_ms`,
      equipmentId ? [equipmentId] : [],
    )
    return rows.map((row) => ({
      id: String(row.gap_id),
      equipmentId: String(row.equipment_id),
      fromAt: Number(row.from_at_ms),
      toAt: row.to_at_ms == null ? null : Number(row.to_at_ms),
      reason: row.reason,
      quality: row.quality as DataQuality,
      note: String(row.note ?? ''),
    }))
  }

  async listEquipment(): Promise<EquipmentConfig[]> {
    const rows = await this.db.all<Record<string, any>>('SELECT * FROM equipment ORDER BY code')
    const points = await this.db.all<Record<string, any>>('SELECT * FROM signal_point ORDER BY equipment_id, address')
    const rules = await this.db.all<Record<string, any>>('SELECT * FROM rule_definition')
    return rows.map((row) => {
      const rule = rules.find((r) => r.rule_version === row.rule_version)
      return {
        id: String(row.equipment_id),
        kind: row.kind,
        name: String(row.name),
        shortName: String(row.name),
        code: String(row.code),
        line: String(row.line),
        description: '',
        modbus: {
          host: String(row.modbus_host),
          port: Number(row.modbus_port),
          unitId: Number(row.modbus_unit_id),
          pollIntervalMs: Number(row.poll_interval_ms),
          timeoutMs: 1000,
        },
        points: points
          .filter((p) => p.equipment_id === row.equipment_id)
          .map<SignalPointConfig>((p) => ({
            id: String(p.point_id),
            equipmentId: String(p.equipment_id),
            channel: String(p.channel),
            name: String(p.name),
            sensorName: String(p.sensor_name ?? ''),
            registerType: p.register_type,
            address: Number(p.address),
            activeLevel: Number(p.active_level) as 0 | 1,
            triggerEdge: p.trigger_edge,
            role: p.role,
            simulated: Number(p.simulated) === 1,
            verified: Number(p.verified) === 1,
          })),
        rule: rule ? JSON.parse(String(rule.definition)) : undefined,
        demo: { timing: { pressMs: [0, 0], holdMs: [0, 0], returnMs: [0, 0], idleMs: [0, 0], arcMs: [0, 0], arcIdleMs: [0, 0], anomalyRate: 0 } },
      } as EquipmentConfig
    })
  }

  async loadState(equipmentId: string): Promise<Record<string, unknown> | undefined> {
    return this.db.get<Record<string, unknown>>(
      'SELECT * FROM equipment_state WHERE equipment_id = ?',
      [equipmentId],
    )
  }

  async counts(): Promise<Record<string, number>> {
    const one = async (sql: string) => Number((await this.db.get<{ c: number }>(sql))?.c ?? 0)
    return {
      equipment: await one('SELECT COUNT(*) AS c FROM equipment'),
      signal_point: await one('SELECT COUNT(*) AS c FROM signal_point'),
      signal_event: await one('SELECT COUNT(*) AS c FROM signal_event'),
      system_event: await one('SELECT COUNT(*) AS c FROM system_event'),
      process_phase: await one('SELECT COUNT(*) AS c FROM process_phase'),
      cycle_record: await one('SELECT COUNT(*) AS c FROM cycle_record'),
      data_gap: await one('SELECT COUNT(*) AS c FROM data_gap'),
      ingest_batch: await one('SELECT COUNT(*) AS c FROM ingest_batch'),
      equipment_state: await one('SELECT COUNT(*) AS c FROM equipment_state'),
      acquisition_health: await one('SELECT COUNT(*) AS c FROM acquisition_health'),
      rule_definition: await one('SELECT COUNT(*) AS c FROM rule_definition'),
    }
  }

  /**
   * 事务：回调收到绑定到同一连接的新 Repository（PG 上是一个 Client），
   * 保证事务内所有 SQL 不分散到不同连接。
   */
  async transaction<T>(fn: (repo: Repository) => Promise<T>): Promise<T> {
    const Ctor = this.constructor as new (db: SqlDatabase) => Repository
    return this.db.transaction(async (tx) => fn(new Ctor(tx)))
  }
}
