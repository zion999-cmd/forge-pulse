import type { SqlDatabase } from '../db/database'
import { ConfigAuditRepository, type AuditOperation } from '../replay/repository'
import { log, currentContext, newId } from '../observability/logger'
import { inc, METRIC } from '../observability/metrics'

/**
 * 配置生命周期（P004 §10）：草稿 → 校验 → 生效 → 历史版本 → 回滚
 *
 * 规则：
 *  - 同一 kind 同时只有一个 active 版本（激活时把旧的置为 archived）；
 *  - 版本记录不可变形（payload 只读入库），回滚 = 把历史版本重新置为 active；
 *  - 校验结果（issues）随版本一起保存，便于追溯"当时为什么被拒绝/放行"。
 */

export type ConfigKind = 'plant' | 'collector' | 'rules'
export type ConfigStatus = 'draft' | 'approved' | 'active' | 'archived' | 'rejected'

export interface ConfigVersionRecord {
  configVersionId: string
  kind: ConfigKind
  version: string
  status: ConfigStatus
  payload: unknown
  issues: { severity: string; code: string; message: string }[]
  createdAt: number
  activatedAt: number | null
  note: string
}

export class ConfigStore {
  constructor(private readonly db: SqlDatabase) {}

  /** 审计写入（失败抛出，由调用方决定是否阻止生效） */
  protected async audit(input: {
    operation: AuditOperation
    targetId: string
    fromVersion?: string | null
    toVersion?: string | null
    actor: string
    result: 'success' | 'failure'
    errorCode?: string | null
    detail?: Record<string, unknown>
    db?: SqlDatabase
  }): Promise<void> {
    const repo = new ConfigAuditRepository(input.db ?? this.db)
    await repo.record({
      auditId: newId('audit'),
      at: Date.now(),
      operation: input.operation,
      targetKind: 'plant',
      targetId: input.targetId,
      fromVersion: input.fromVersion ?? null,
      toVersion: input.toVersion ?? null,
      actor: input.actor,
      result: input.result,
      errorCode: input.errorCode ?? null,
      detail: input.detail ?? {},
      requestId: (currentContext().requestId as string) ?? null,
      traceId: (currentContext().traceId as string) ?? null,
    })
  }

  async saveDraft(input: {
    kind: ConfigKind
    version: string
    payload: unknown
    issues?: { severity: string; code: string; message: string }[]
    note?: string
  }): Promise<ConfigVersionRecord> {
    const now = Date.now()
    const id = `cv-${input.kind}-${input.version}-${now.toString(36)}`
    const hasErrors = (input.issues ?? []).some((i) => i.severity === 'error')
    await this.db.run(
      `INSERT INTO config_version (config_version_id, kind, version, status, payload, issues, created_at_ms, activated_at_ms, note)
       VALUES (?,?,?,?,?,?,?,?,?)`,
      [
        id,
        input.kind,
        input.version,
        hasErrors ? 'rejected' : 'draft',
        JSON.stringify(input.payload),
        JSON.stringify(input.issues ?? []),
        now,
        null,
        input.note ?? '',
      ],
    )
    const created = await this.get(id)
    if (!created) throw new Error(`配置版本写入失败：${id}`)
    try {
      await this.audit({
        operation: hasErrors ? 'config.validate' : 'config.draft',
        targetId: input.kind,
        toVersion: input.version,
        actor: input.note?.includes('system') ? input.note : 'system:config-store',
        result: hasErrors ? 'failure' : 'success',
        errorCode: hasErrors ? 'CONFIG_INVALID' : null,
        detail: { configVersionId: id, issues: (input.issues ?? []).length },
      })
    } catch (err) {
      // 审计失败不回滚草稿，但必须留下可观测证据
      inc(METRIC.dbTxFailed, 1)
      log().error('config.audit_failed', '草稿审计写入失败', {
        component: 'config',
        errorCode: 'CONFIG_AUDIT_FAILED',
        configVersionId: id,
        err,
      })
    }
    return created
  }

  async get(id: string): Promise<ConfigVersionRecord | null> {
    const row = await this.db.get<Record<string, unknown>>('SELECT * FROM config_version WHERE config_version_id = ?', [id])
    return row ? this.map(row) : null
  }

  async active(kind: ConfigKind): Promise<ConfigVersionRecord | null> {
    const row = await this.db.get<Record<string, unknown>>(
      "SELECT * FROM config_version WHERE kind = ? AND status = 'active' ORDER BY activated_at_ms DESC LIMIT 1",
      [kind],
    )
    return row ? this.map(row) : null
  }

  async list(kind: ConfigKind): Promise<ConfigVersionRecord[]> {
    const rows = await this.db.all<Record<string, unknown>>(
      'SELECT * FROM config_version WHERE kind = ? ORDER BY created_at_ms DESC',
      [kind],
    )
    return rows.map((r) => this.map(r))
  }

  /** 生效：旧 active 归档，目标版本置为 active（同一事务） */
  async activate(id: string): Promise<ConfigVersionRecord> {
    return this.db.transaction(async (tx) => {
      const store = new ConfigStore(tx)
      const record = await store.get(id)
      if (!record) throw new Error(`配置版本不存在：${id}`)
      if (record.status === 'rejected') throw new Error(`该版本校验未通过，不能生效：${id}`)
      const now = Date.now()
      // 审计与生效在同一事务：审计写失败 → 生效回滚（不允许静默丢失审计证据）
      await this.audit({
        operation: 'config.activate',
        targetId: record.kind,
        fromVersion: record.version,
        toVersion: record.version,
        actor: 'system:config-store',
        result: 'success',
        detail: { configVersionId: id, previousStatus: record.status },
        db: tx,
      })
      await tx.run("UPDATE config_version SET status = 'archived' WHERE kind = ? AND status = 'active'", [record.kind])
      await tx.run("UPDATE config_version SET status = 'active', activated_at_ms = ? WHERE config_version_id = ?", [now, id])
      const updated = await store.get(id)
      if (!updated) throw new Error(`配置版本在激活后丢失：${id}`)
      return updated
    })
  }

  /** 回滚：把历史版本重新生效（语义与 activate 相同，单独命名以表达意图） */
  /**
   * 回滚：把历史版本重新激活。
   *
   * F05：
   *  - 审计类型必须是 `config.rollback`（而不是复用 activate 的审计）；
   *  - 审计记录**实际的前一激活版本**与目标版本；
   *  - 审计写入与状态切换在**同一事务**：审计失败 → 整体失败，配置保持原状。
   */
  async rollback(id: string): Promise<ConfigVersionRecord> {
    return this.db.transaction(async (tx) => {
      const store = new ConfigStore(tx)
      const target = await store.get(id)
      if (!target) throw new Error(`配置版本不存在：${id}`)
      if (target.status === 'rejected') throw new Error(`该版本校验未通过，不能回滚：${id}`)

      const currentRow = await tx.get<{ config_version_id: string; version: string }>(
        "SELECT config_version_id, version FROM config_version WHERE kind = ? AND status = 'active' LIMIT 1",
        [target.kind],
      )
      if (currentRow?.config_version_id === id) {
        // 已是当前激活版本：不改变状态，但仍留一条审计（幂等回滚）
        await this.audit({
          operation: 'config.rollback',
          targetId: target.kind,
          fromVersion: currentRow.version,
          toVersion: target.version,
          actor: 'system:config-store',
          result: 'success',
          detail: { configVersionId: id, noop: true },
          db: tx,
        })
        const same = await store.get(id)
        if (!same) throw new Error(`配置版本丢失：${id}`)
        return same
      }

      const now = Date.now()
      await this.audit({
        operation: 'config.rollback',
        targetId: target.kind,
        fromVersion: currentRow?.version ?? null,
        toVersion: target.version,
        actor: 'system:config-store',
        result: 'success',
        detail: { configVersionId: id, fromConfigVersionId: currentRow?.config_version_id ?? null },
        db: tx,
      })
      await tx.run("UPDATE config_version SET status = 'archived' WHERE kind = ? AND status = 'active'", [target.kind])
      await tx.run("UPDATE config_version SET status = 'active', activated_at_ms = ? WHERE config_version_id = ?", [now, id])

      const updated = await store.get(id)
      if (!updated) throw new Error(`配置版本在回滚后丢失：${id}`)
      log().info('config.rollback', '配置已回滚', {
        component: 'config',
        configVersionId: id,
        event: 'config.rollback',
        fromVersion: currentRow?.version ?? null,
        toVersion: target.version,
      })
      return updated
    })
  }

  async markRejected(id: string, issues: { severity: string; code: string; message: string }[]): Promise<void> {
    await this.db.run(
      "UPDATE config_version SET status = 'rejected', issues = ? WHERE config_version_id = ?",
      [JSON.stringify(issues), id],
    )
  }

  private map(row: Record<string, unknown>): ConfigVersionRecord {
    return {
      configVersionId: String(row.config_version_id),
      kind: row.kind as ConfigKind,
      version: String(row.version),
      status: row.status as ConfigStatus,
      payload: JSON.parse(String(row.payload)),
      issues: JSON.parse(String(row.issues ?? '[]')),
      createdAt: Number(row.created_at_ms),
      activatedAt: row.activated_at_ms == null ? null : Number(row.activated_at_ms),
      note: String(row.note ?? ''),
    }
  }
}
