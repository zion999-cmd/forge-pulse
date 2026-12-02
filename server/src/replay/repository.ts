import type { SqlDatabase } from '../db/database'
import type {
  ReplayError,
  ReplayManifest,
  ReplayMode,
  ReplayReport,
  ReplayStatus,
  VerificationStatus,
} from './manifest'
import { canonicalJson, sha256 } from './manifest'

/**
 * Replay 持久化（P005.3 工作包 D/F）
 *
 * 与业务事实完全分离：只写 replay_manifest（Replay 自身的记录），
 * 且 Replay 的计算过程在**只读事务**中执行（见 engine.ts），
 * 因此 replay 不会写 cycle_record / process_phase / equipment_state。
 */

export interface ReplayRepositoryContract {
  insert(manifest: ReplayManifest): Promise<void>
  markRunning(replayId: string, startedAt: number): Promise<void>
  complete(
    replayId: string,
    report: ReplayReport,
    finishedAt: number,
    digest: string,
    verificationStatus: VerificationStatus,
    eventCount: number,
    eventDigest: string,
  ): Promise<void>
  /** R15：快照确定后立即持久化，后续失败不得丢失 */
  saveInputSnapshot(replayId: string, eventCount: number, eventDigest: string, at: number): Promise<void>
  fail(replayId: string, errorCode: string, message: string, finishedAt: number, report: ReplayReport | null): Promise<void>
  get(replayId: string): Promise<ReplayManifest | null>
  list(limit: number): Promise<ReplayManifest[]>
}

function parse<T>(value: unknown, fallback: T): T {
  if (value == null) return fallback
  if (typeof value === 'object') return value as T
  try {
    return JSON.parse(String(value)) as T
  } catch {
    return fallback
  }
}

export class ReplayRepository implements ReplayRepositoryContract {
  constructor(private readonly db: SqlDatabase) {}

  async insert(manifest: ReplayManifest): Promise<void> {
    await this.db.run(
      `INSERT INTO replay_manifest (
         replay_id, created_at_ms, source, replay_mode, equipment_ids, range_from_ms, range_to_ms,
         event_count, event_digest, config_version_id, config_snapshot, rule_versions,
         calculator_version, ordering_version, evaluation_at_ms, status, started_at_ms,
         finished_at_ms, duration_ms, error_code, error_message, report, report_digest,
         verification_status, drift_of, compare_baseline_rule, compare_candidate_rule, input_snapshot_at_ms, actor)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        manifest.replayId,
        manifest.createdAt,
        manifest.source,
        manifest.mode,
        JSON.stringify(manifest.equipmentIds),
        manifest.rangeFrom,
        manifest.rangeTo,
        manifest.eventCount,
        manifest.eventDigest,
        manifest.configVersionId,
        JSON.stringify(manifest.configSnapshot),
        JSON.stringify(manifest.ruleVersions),
        manifest.calculatorVersion,
        manifest.orderingVersion,
        manifest.evaluationAt,
        manifest.status,
        manifest.startedAt,
        manifest.finishedAt,
        manifest.durationMs,
        manifest.errorCode,
        manifest.errorMessage,
        JSON.stringify(manifest.report ?? {}),
        manifest.reportDigest,
        manifest.verificationStatus,
        manifest.driftOf,
        manifest.compareBaselineRule,
        manifest.compareCandidateRule,
        manifest.inputSnapshotAt,
        manifest.actor,
      ],
    )
  }

  async markRunning(replayId: string, startedAt: number): Promise<void> {
    await this.db.run(
      "UPDATE replay_manifest SET status = 'running', started_at_ms = ? WHERE replay_id = ?",
      [startedAt, replayId],
    )
  }

  async complete(
    replayId: string,
    report: ReplayReport,
    finishedAt: number,
    digest: string,
    verificationStatus: VerificationStatus,
    eventCount: number,
    eventDigest: string,
  ): Promise<void> {
    await this.db.run(
      `UPDATE replay_manifest
       SET status = 'completed', finished_at_ms = ?, duration_ms = ? - created_at_ms,
           report = ?, report_digest = ?, verification_status = ?,
           event_count = ?, event_digest = ?,
           error_code = NULL, error_message = NULL
       WHERE replay_id = ?`,
      [finishedAt, finishedAt, JSON.stringify(report), digest, verificationStatus, eventCount, eventDigest, replayId],
    )
  }

  async saveInputSnapshot(replayId: string, eventCount: number, eventDigest: string, at: number): Promise<void> {
    await this.db.run(
      `UPDATE replay_manifest
       SET event_count = ?, event_digest = ?, input_snapshot_at_ms = ?
       WHERE replay_id = ?`,
      [eventCount, eventDigest, at, replayId],
    )
  }

  async fail(
    replayId: string,
    errorCode: string,
    message: string,
    finishedAt: number,
    report: ReplayReport | null,
  ): Promise<void> {
    await this.db.run(
      `UPDATE replay_manifest
       SET status = 'failed', finished_at_ms = ?, duration_ms = ? - created_at_ms,
           error_code = ?, error_message = ?, report = ?
       WHERE replay_id = ?`,
      [finishedAt, finishedAt, errorCode, message, JSON.stringify(report ?? {}), replayId],
    )
  }

  async get(replayId: string): Promise<ReplayManifest | null> {
    const row = await this.db.get<Record<string, unknown>>('SELECT * FROM replay_manifest WHERE replay_id = ?', [replayId])
    return row ? this.map(row) : null
  }

  async list(limit = 50): Promise<ReplayManifest[]> {
    const rows = await this.db.all<Record<string, unknown>>(
      `SELECT * FROM replay_manifest ORDER BY created_at_ms DESC LIMIT ${Math.max(1, Math.min(limit, 200))}`,
    )
    return rows.map((r) => this.map(r))
  }

  private map(row: Record<string, unknown>): ReplayManifest {
    return {
      replayId: String(row.replay_id),
      createdAt: Number(row.created_at_ms),
      source: String(row.source),
      mode: row.replay_mode as ReplayMode,
      equipmentIds: parse<string[]>(row.equipment_ids, []),
      rangeFrom: Number(row.range_from_ms),
      rangeTo: Number(row.range_to_ms),
      eventCount: Number(row.event_count),
      eventDigest: String(row.event_digest ?? ''),
      configVersionId: row.config_version_id == null ? null : String(row.config_version_id),
      configSnapshot: parse<ReplayManifest['configSnapshot']>(row.config_snapshot, []),
      ruleVersions: parse<string[]>(row.rule_versions, []),
      calculatorVersion: String(row.calculator_version),
      orderingVersion: String(row.ordering_version),
      evaluationAt: Number(row.evaluation_at_ms),
      status: row.status as ReplayStatus,
      startedAt: row.started_at_ms == null ? null : Number(row.started_at_ms),
      finishedAt: row.finished_at_ms == null ? null : Number(row.finished_at_ms),
      durationMs: row.duration_ms == null ? null : Number(row.duration_ms),
      errorCode: row.error_code == null ? null : String(row.error_code),
      errorMessage: row.error_message == null ? null : String(row.error_message),
      report: parse<ReplayReport | null>(row.report, null),
      reportDigest: row.report_digest == null ? null : String(row.report_digest),
      verificationStatus: (row.verification_status ?? 'not-applicable') as VerificationStatus,
      driftOf: row.drift_of == null ? null : String(row.drift_of),
      compareBaselineRule: row.compare_baseline_rule == null ? null : String(row.compare_baseline_rule),
      compareCandidateRule: row.compare_candidate_rule == null ? null : String(row.compare_candidate_rule),
      inputSnapshotAt: row.input_snapshot_at_ms == null ? null : Number(row.input_snapshot_at_ms),
      actor: String(row.actor ?? 'system'),
    }
  }
}

/* ------------------------------------------------------------------ */
/* 配置审计（P005.3 工作包 G）                                          */
/* ------------------------------------------------------------------ */

export type AuditOperation =
  | 'config.draft'
  | 'config.validate'
  | 'config.approve'
  | 'config.simulate'
  | 'config.schedule'
  | 'config.schedule.superseded'
  | 'config.activate'
  | 'config.rollback'
  | 'rule.version_switch'
  | 'binding.change'

export interface ConfigAuditEntry {
  auditId: string
  at: number
  operation: AuditOperation
  targetKind: 'plant' | 'collector' | 'rules' | 'binding'
  targetId: string
  fromVersion: string | null
  toVersion: string | null
  /** 明确的来源标识；无认证体系时只能是 system:<component>，不虚构操作者 */
  actor: string
  result: 'success' | 'failure'
  errorCode?: string | null
  detail?: Record<string, unknown>
  requestId?: string | null
  traceId?: string | null
}

export class ConfigAuditRepository {
  constructor(private readonly db: SqlDatabase) {}

  async record(entry: ConfigAuditEntry): Promise<void> {
    await this.db.run(
      `INSERT INTO config_audit (
         audit_id, at_ms, operation, target_kind, target_id, from_version, to_version,
         actor, result, error_code, detail, request_id, trace_id)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        entry.auditId,
        entry.at,
        entry.operation,
        entry.targetKind,
        entry.targetId,
        entry.fromVersion,
        entry.toVersion,
        entry.actor,
        entry.result,
        entry.errorCode ?? null,
        JSON.stringify(entry.detail ?? {}),
        entry.requestId ?? null,
        entry.traceId ?? null,
      ],
    )
  }

  async list(filter: { targetKind?: string; targetId?: string; limit?: number } = {}): Promise<ConfigAuditEntry[]> {
    const where: string[] = []
    const params: unknown[] = []
    if (filter.targetKind) {
      where.push('target_kind = ?')
      params.push(filter.targetKind)
    }
    if (filter.targetId) {
      where.push('target_id = ?')
      params.push(filter.targetId)
    }
    const limit = Math.max(1, Math.min(filter.limit ?? 100, 500))
    const rows = await this.db.all<Record<string, unknown>>(
      `SELECT * FROM config_audit ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY at_ms DESC LIMIT ${limit}`,
      params,
    )
    return rows.map((row) => ({
      auditId: String(row.audit_id),
      at: Number(row.at_ms),
      operation: row.operation as AuditOperation,
      targetKind: row.target_kind as ConfigAuditEntry['targetKind'],
      targetId: String(row.target_id),
      fromVersion: row.from_version == null ? null : String(row.from_version),
      toVersion: row.to_version == null ? null : String(row.to_version),
      actor: String(row.actor),
      result: row.result as 'success' | 'failure',
      errorCode: row.error_code == null ? null : String(row.error_code),
      detail: parse<Record<string, unknown>>(row.detail, {}),
      requestId: row.request_id == null ? null : String(row.request_id),
      traceId: row.trace_id == null ? null : String(row.trace_id),
    }))
  }
}

/** 审计条目摘要（供日志关联，不含敏感内容） */
export function auditSummary(entry: ConfigAuditEntry): string {
  return sha256(canonicalJson({ op: entry.operation, target: entry.targetId, to: entry.toVersion, result: entry.result })).slice(0, 16)
}

export type { ReplayError }
