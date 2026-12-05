/**
 * P011 W2 · 配置受控发布（审批 → 生效 → 回滚）
 *
 * 契约（P011_W0 §5.3 / W1 §6.3，W2 实施）：
 *  - 复用 `config_version`（**不新建平行发布体系**）+ `config_audit`；
 *  - 审批主体来自 B3 `authenticate()`，**不信任客户端声明的审批人**；
 *  - 提交者与审批者职责分离（同一主体不得自批自发）；
 *  - 发布时重算内容摘要，与 `approved_digest` / 请求声明的摘要比对（防"审后改内容"）；
 *  - 半开生效区间 `[effective_from_ms, effective_to_ms)`，**同作用域不得重叠**；
 *  - 状态变更 + 投影写入 + B4 审计在**同一事务**（审计失败 → 全部回滚，无半发布状态）；
 *  - 幂等重投不重复发布、不重复审计；
 *  - 回滚**不覆盖历史**：生成新的受控生效版本，携带原版本的审批证据与来源引用。
 *
 * 状态机：`draft --approve--> approved --activate--> active --(新版本生效)--> archived`
 *         `draft/approved --reject--> rejected`（`rejected` 不可发布）
 * 历史行（migration 016 之前）`approved_by IS NULL` → 视为 `LEGACY_UNVERIFIED`，**不可回滚到它**、也不会被自动批准。
 */

import { createHash } from 'node:crypto'
import type { SqlDatabase } from '../db/database'
import { IdentityRepository, type AuthenticatedActor, type TestGateRuntimeConfig } from '../business/identity'
import { ConfigAuditRepository } from '../replay/repository'
import { PlantRepository } from '../db/plantRepository'
import { ConfigWorkbenchService, type ConfigIssue } from './workbench'
import { resolveDataSourceDeclaration, type DataSourceDeclaration } from '../../../src/models/domain/dataSource'
import type { CompiledEquipment, PlantConfig } from '../../../src/models/domain/plantConfig'
import { compilePlant } from '../../../src/models/domain/plantConfig'
import { canonicalStringify } from '../../../src/models/process/canonical'
import { newId } from '../observability/logger'
import type { RuntimeApplyOutcome, RuntimeConfigSink } from './runtime'

export type ConfigReleaseErrorCode =
  | 'CONFIG_AUTH_FAILED'
  | 'CONFIG_SCOPE_INSUFFICIENT'
  | 'CONFIG_VERSION_NOT_FOUND'
  | 'CONFIG_STATUS_INVALID'
  | 'CONFIG_DIGEST_MISMATCH'
  | 'CONFIG_APPROVAL_MISSING'
  | 'CONFIG_DUTY_SEPARATION'
  | 'CONFIG_EFFECTIVE_INTERVAL_INVALID'
  | 'CONFIG_EFFECTIVE_OVERLAP'
  | 'CONFIG_RELEASE_STALE_BASE'
  | 'CONFIG_RELEASE_CONFLICT'
  | 'CONFIG_AUDIT_FAILED'
  | 'CONFIG_NOT_EFFECTIVE_YET'

export type ConfigReleaseStatus = 'draft' | 'approved' | 'active' | 'archived' | 'rejected'

export type ApprovalState = 'SIGNED' | 'LEGACY_UNVERIFIED' | 'UNSIGNED'

export interface ConfigVersionRecordV2 {
  configVersionId: string
  kind: string
  version: string
  status: ConfigReleaseStatus
  contentDigest: string | null
  submittedBy: string | null
  approvedBy: string | null
  approvedAtMs: number | null
  approvedDigest: string | null
  approval: ApprovalState
  effectiveFromMs: number | null
  effectiveToMs: number | null
  activatedAtMs: number | null
  activatedBy: string | null
  dataSource: DataSourceDeclaration | null
  origin: string
  sourceConfigVersionId: string | null
  /** P011 W2-R01：未来发布计划登记时刻 / 执行尝试 / 失败诊断 / 被替代关系 */
  scheduledAtMs: number | null
  applyAttempts: number
  applyFailure: { code: string; atMs: number; detail: string | null } | null
  supersededByConfigVersionId: string | null
  equipmentIds: readonly string[]
  createdAtMs: number
  note: string
  issues: readonly ConfigIssue[]
  payload: PlantConfig | null
  /** 可选的 P007 工艺 Profile（草稿时随版本保存；仿真复用其编译结果） */
  processProfile: unknown | null
}

export interface ReleaseIssues {
  ok: boolean
  code: ConfigReleaseErrorCode | null
  issues: readonly ConfigIssue[]
  version: ConfigVersionRecordV2 | null
  runtime: RuntimeApplyOutcome | null
  warnings: readonly string[]
  /** 数据库已切换但内存运行配置应用失败（不得报告 APPLIED） */
  runtimeFailure: { code: string; message: string } | null
}

const fail = (
  code: ConfigReleaseErrorCode,
  message: string,
  extra: Partial<ReleaseIssues> = {},
): ReleaseIssues => ({
  ok: false,
  code,
  issues: [{ severity: 'error', code, message }],
  version: null,
  runtime: null,
  warnings: [],
  runtimeFailure: null,
  ...extra,
})

interface Row {
  [key: string]: unknown
}

export class ConfigReleaseService {
  private readonly identity: IdentityRepository
  private readonly workbench: ConfigWorkbenchService

  constructor(
    private readonly runtime: RuntimeConfigSink,
    deps: { identity?: IdentityRepository; workbench?: ConfigWorkbenchService } = {},
  ) {
    this.identity = deps.identity ?? new IdentityRepository()
    this.workbench = deps.workbench ?? new ConfigWorkbenchService({ identity: this.identity })
  }

  /* ---------------- 读取 ---------------- */

  contentDigestOf(plant: PlantConfig): string {
    return createHash('sha256').update(canonicalStringify(plant)).digest('hex')
  }

  async getVersion(db: SqlDatabase, configVersionId: string): Promise<ConfigVersionRecordV2 | null> {
    const row = await db.get<Row>('SELECT * FROM config_version WHERE config_version_id = ?', [configVersionId])
    if (!row) return null
    return this.map(db, row)
  }

  async listVersions(db: SqlDatabase, kind = 'plant', limit = 100): Promise<ConfigVersionRecordV2[]> {
    const rows = await db.all<Row>(
      'SELECT * FROM config_version WHERE kind = ? ORDER BY created_at_ms DESC LIMIT ?',
      [kind, limit],
    )
    const out: ConfigVersionRecordV2[] = []
    for (const row of rows) out.push(await this.map(db, row))
    return out
  }

  /** 当前生效（按显式时刻）的配置版本：`effective_from <= at < (effective_to ?? ∞)` */
  async effectiveAt(db: SqlDatabase, at: number, kind = 'plant'): Promise<ConfigVersionRecordV2 | null> {
    const row = await db.get<Row>(
      `SELECT * FROM config_version
        WHERE kind = ? AND status = 'active'
          AND effective_from_ms IS NOT NULL AND effective_from_ms <= ?
          AND (effective_to_ms IS NULL OR effective_to_ms > ?)
        ORDER BY effective_from_ms DESC LIMIT 1`,
      [kind, at, at],
    )
    if (!row) return null
    return this.map(db, row)
  }

  async activeVersion(db: SqlDatabase, kind = 'plant'): Promise<ConfigVersionRecordV2 | null> {
    const row = await db.get<Row>(
      "SELECT * FROM config_version WHERE kind = ? AND status = 'active' ORDER BY effective_from_ms DESC NULLS LAST, created_at_ms DESC LIMIT 1",
      [kind],
    )
    if (!row) return null
    return this.map(db, row)
  }

  /* ---------------- 审批 ---------------- */

  async approve(
    db: SqlDatabase,
    input: {
      token: string
      at: number
      configVersionId: string
      expectedContentDigest: string
      /**
       * 生效区间起点。**省略 = 本次请求的权威时间 `input.at`**（服务端时钟）。
       * 客户端不应自行推算时间（浏览器时钟与服务端存在毫秒级偏差，会被
       * `validateInterval` 以"早于审批时刻"拒绝）；P012/W1 起以服务端时间为准。
       */
      effectiveFromMs?: number
      effectiveToMs: number | null
      note?: string
      runtime?: TestGateRuntimeConfig
    },
  ): Promise<ReleaseIssues> {
    const actorIn = (input as { actor?: AuthenticatedActor }).actor
    // Cookie 会话：认证与授权使用服务端可信 authAt（= actor.authenticatedAt）；Bearer 保持原 at
    const authAt = actorIn?.authenticatedAt ?? input.at
    const auth = await this.identity.resolveActorFor(db, { token: input.token, actor: actorIn, at: authAt, ...(input.runtime ? { runtime: input.runtime } : {}) })
    if (!auth.actor) {
      return { ...fail('CONFIG_AUTH_FAILED', '认证失败：审批主体必须由 B3 认证'), issues: auth.issues.map(toIssue) }
    }
    const actor = auth.actor
    const version = await this.getVersion(db, input.configVersionId)
    if (!version) return fail('CONFIG_VERSION_NOT_FOUND', `配置版本 ${input.configVersionId} 不存在`)
    if (version.status !== 'draft') {
      return fail('CONFIG_STATUS_INVALID', `只有 draft 版本可以审批（当前 ${version.status}）`, { version })
    }
    if (!version.payload) return fail('CONFIG_STATUS_INVALID', '版本载荷不可解析', { version })

    // 提交者与审批者职责分离：B3 主体身份不可多角色自批（不信任客户端声明）
    if (version.submittedBy && version.submittedBy === actor.subject) {
      return fail('CONFIG_DUTY_SEPARATION', `主体 ${actor.subject} 是本次配置的提交者，不得自审自批（职责分离）`, { version })
    }

    // 重新校验配置（审后改内容 / 内容非法都要拒绝）
    const validation = this.workbench.validate({ config: version.payload })
    if (!validation.ok) {
      return { ...fail('CONFIG_DIGEST_MISMATCH', '配置内容未通过静态校验，不能审批'), issues: validation.issues, version }
    }
    const digest = this.contentDigestOf(version.payload)
    if (digest !== input.expectedContentDigest) {
      return fail('CONFIG_DIGEST_MISMATCH', `配置内容摘要与请求声明不一致（期望 ${input.expectedContentDigest}，实际 ${digest}）`, { version })
    }
    if (version.contentDigest && version.contentDigest !== digest) {
      return fail('CONFIG_DIGEST_MISMATCH', '配置内容在保存后被修改（入库摘要与内容不符），拒绝审批', { version })
    }
    // 省略起点 → 服务端 input.at（审批时刻本身）；显式给值仍按原约束校验（不得早于审批时刻）
    const effectiveFromMs = input.effectiveFromMs ?? input.at
    const interval = this.validateInterval(effectiveFromMs, input.effectiveToMs, version.effectiveFromMs)
    if (!interval.ok) return { ...fail('CONFIG_EFFECTIVE_INTERVAL_INVALID', interval.message), version }

    const equipmentIds = equipmentIdsOf(version.payload)
    for (const equipmentId of equipmentIds) {
      const decision = await this.identity.authorize(db, { actor, action: 'policy.publish', equipmentId, at: ((input as { actor?: AuthenticatedActor }).actor?.authenticatedAt ?? input.at) })
      if (!decision.ok) {
        return {
          ...fail('CONFIG_SCOPE_INSUFFICIENT', `主体 ${actor.subject} 无权审批设备 ${equipmentId} 的配置`),
          issues: decision.issues.map(toIssue),
          version,
        }
      }
    }

    const source = resolveDataSourceDeclaration({
      mode: version.payload.dataSource?.mode,
      fieldVerified: version.payload.dataSource?.fieldVerified,
      basis: version.payload.dataSource?.basis,
    })

    try {
      await db.transaction(async (tx) => {
        await this.lockForRelease(tx)
        const current = await loadRow(tx, input.configVersionId)
        if (!current) throw new Error('版本在事务内消失')
        if (String(current.status) !== 'draft') throw new ReleaseConflict('版本状态在并发中被改变')
        const claim = await tx.run(
          `UPDATE config_version SET status = 'approved', approved_by = ?, approved_at_ms = ?, approved_digest = ?,
             effective_from_ms = ?, effective_to_ms = ?, content_digest = ?,
             data_source_mode = ?, field_verified = ?, note = ?
           WHERE config_version_id = ? AND status = 'draft'`,
          [
            actor.subject,
            input.at,
            digest,
            effectiveFromMs,
            input.effectiveToMs,
            digest,
            source.declaration.mode,
            tx.dialect === 'postgres' ? source.declaration.fieldVerified : (source.declaration.fieldVerified ? 1 : 0),
            input.note ?? String(current.note ?? ''),
            input.configVersionId,
          ],
        )
        if (Number(claim.changes) !== 1) throw new ReleaseConflict('版本状态在并发中被改变（审批未生效）')
        // 审计与状态变更同一事务：审计写失败 → 审批回滚（不留半审批状态）
        await new ConfigAuditRepository(tx).record({
          auditId: newId('audit'),
          at: input.at,
          operation: 'config.approve',
          targetKind: 'plant',
          targetId: 'plant',
          fromVersion: null,
          toVersion: version.version,
          actor: actor.subject,
          result: 'success',
          errorCode: null,
          detail: {
            configVersionId: input.configVersionId,
            contentDigest: digest,
            effectiveFromMs,
            effectiveToMs: input.effectiveToMs,
            submittedBy: version.submittedBy,
            equipmentIds,
            dataSourceMode: source.declaration.mode,
            fieldVerified: source.declaration.fieldVerified,
            scopeEquipmentId: equipmentIds[0] ?? null,
          },
          requestId: null,
          traceId: null,
        })
      })
    } catch (err) {
      if (err instanceof ReleaseConflict) return fail('CONFIG_RELEASE_CONFLICT', err.message)
      return fail('CONFIG_AUDIT_FAILED', `审批失败（事务已回滚）：${messageOf(err)}`)
    }
    const approved = await this.getVersion(db, input.configVersionId)
    return { ok: true, code: null, issues: [], version: approved, runtime: null, warnings: [], runtimeFailure: null }
  }

  /* ---------------- 生效 ---------------- */

  async activate(
    db: SqlDatabase,
    input: {
      token: string
      at: number
      configVersionId: string
      expectedContentDigest: string
      expectedActiveConfigVersionId: string | null
      effectiveFromMs?: number
      idempotencyKey?: string
      runtime?: TestGateRuntimeConfig
    },
  ): Promise<ReleaseIssues> {
    const actorIn = (input as { actor?: AuthenticatedActor }).actor
    // Cookie 会话：认证与授权使用服务端可信 authAt（= actor.authenticatedAt）；Bearer 保持原 at
    const authAt = actorIn?.authenticatedAt ?? input.at
    const auth = await this.identity.resolveActorFor(db, { token: input.token, actor: actorIn, at: authAt, ...(input.runtime ? { runtime: input.runtime } : {}) })
    if (!auth.actor) {
      return { ...fail('CONFIG_AUTH_FAILED', '认证失败：发布主体必须由 B3 认证'), issues: auth.issues.map(toIssue) }
    }
    const actor = auth.actor
    const existing = await this.getVersion(db, input.configVersionId)
    if (!existing) return fail('CONFIG_VERSION_NOT_FOUND', `配置版本 ${input.configVersionId} 不存在`)

    // 幂等：已经是当前 active 且摘要一致 → 直接返回，不重复审计
    if (existing.status === 'active' && existing.contentDigest === input.expectedContentDigest) {
      return {
        ok: true,
        code: null,
        issues: [],
        version: existing,
        runtime: this.runtime.describeOutcome(),
        warnings: ['幂等重投：该版本已生效，未重复发布/重复审计'],
        runtimeFailure: null,
      }
    }
    if (existing.status !== 'approved') {
      return fail('CONFIG_STATUS_INVALID', `只有 approved 版本可以生效（当前 ${existing.status}）`, { version: existing })
    }
    if (!existing.payload) return fail('CONFIG_STATUS_INVALID', '版本载荷不可解析', { version: existing })
    if (existing.approval !== 'SIGNED') {
      return fail('CONFIG_APPROVAL_MISSING', '该版本缺少可验证的审批证据（历史版本不得自动批准）', { version: existing })
    }
    const digest = this.contentDigestOf(existing.payload)
    if (digest !== input.expectedContentDigest) {
      return fail('CONFIG_DIGEST_MISMATCH', `配置内容摘要与请求声明不一致（期望 ${input.expectedContentDigest}，实际 ${digest}）`, { version: existing })
    }
    if (existing.approvedDigest && existing.approvedDigest !== digest) {
      return fail('CONFIG_DIGEST_MISMATCH', '配置内容在审批后被修改（审批摘要与内容不符），发布拒绝', { version: existing })
    }
    const from = input.effectiveFromMs ?? existing.effectiveFromMs ?? input.at
    const to = existing.effectiveToMs
    const interval = this.validateInterval(from, to, existing.approvedAtMs)
    if (!interval.ok) return { ...fail('CONFIG_EFFECTIVE_INTERVAL_INVALID', interval.message), version: existing }

    const equipmentIds = equipmentIdsOf(existing.payload)
    for (const equipmentId of equipmentIds) {
      const decision = await this.identity.authorize(db, { actor, action: 'policy.publish', equipmentId, at: ((input as { actor?: AuthenticatedActor }).actor?.authenticatedAt ?? input.at) })
      if (!decision.ok) {
        return {
          ...fail('CONFIG_SCOPE_INSUFFICIENT', `主体 ${actor.subject} 无权发布设备 ${equipmentId} 的配置`),
          issues: decision.issues.map(toIssue),
          version: existing,
        }
      }
    }

    const validation = this.workbench.validate({ config: existing.payload })
    if (!validation.ok) {
      return { ...fail('CONFIG_DIGEST_MISMATCH', '配置内容未通过静态校验，不能发布'), issues: validation.issues, version: existing }
    }

    /**
     * P011 W2-R01：**未来发布（effective_from > at）不切换运行态**，只登记"已批准的未来发布计划"：
     *  - 不改写 `equipment/signal_point/signal_binding/...` 运行投影（现在运行的仍是旧版）；
     *  - 不归档旧 active（旧版在到期前保持运行资格），只把它的 `effective_to_ms` 记为计划起点
     *    （区间可查询、无重叠、无空洞）；
     *  - 计划本身保持 `approved` + `scheduled_at_ms`，由调度器/启动恢复在到期时执行切换。
     */
    if (from > input.at) {
      return this.registerFuturePlan(db, {
        actor,
        at: input.at,
        version: existing,
        digest,
        from,
        to,
        equipmentIds,
        idempotencyKey: input.idempotencyKey ?? null,
      })
    }

    let closed: { configVersionId: string; version: string; effectiveToMs: number }[] = []
    try {
      closed = await db.transaction(async (tx) => {
        // 并发保护：发布临界区串行化（PG advisory xact lock / SQLite BEGIN IMMEDIATE）
        await this.lockForRelease(tx)
        const currentRows = await tx.all<Row>(
          "SELECT config_version_id, version, submitted_by, approved_digest, content_digest, status FROM config_version WHERE kind = 'plant' AND status = 'active'",
        )
        const currentActiveIds = currentRows.map((row) => String(row.config_version_id))
        const expected = input.expectedActiveConfigVersionId
        const actualActive = currentActiveIds.length === 1 ? currentActiveIds[0] : currentActiveIds[0] ?? null
        if (expected !== actualActive && !(expected === null && currentActiveIds.length === 0)) {
          throw new ReleaseConflict(
            `发布基线已过期：当前生效版本为 ${actualActive ?? '(无)'}，请求基于 ${expected ?? '(无)'}；请重新加载后再发布`,
          )
        }
        // 生效区间重叠校验（同作用域；逐设备）
        for (const row of currentRows) {
          const other = await tx.get<Row>('SELECT * FROM config_version WHERE config_version_id = ?', [String(row.config_version_id)])
          if (!other) continue
        }
        // 立即生效接管时间线：同作用域内**未执行**的未来计划一律作废（不得事后由旧定时器覆盖）
        await this.supersedePlans(tx, {
          equipmentIds,
          byConfigVersionId: input.configVersionId,
          at: input.at,
          reason: '被立即生效版本接管',
        })
        const overlaps = await this.findIntervalConflicts(tx, {
          configVersionId: input.configVersionId,
          equipmentIds,
          from,
          to,
        })
        if (overlaps.length > 0) {
          throw new ReleaseOverlap(
            `生效区间冲突：设备 ${overlaps[0].equipmentId} 的配置 ${overlaps[0].configVersionId} 已占用 ` +
              `[${overlaps[0].effectiveFromMs}, ${overlaps[0].effectiveToMs ?? '∞'})，与本次 [${from}, ${to ?? '∞'}) 重叠`,
          )
        }
        // 关闭被新版本接替的 active 版本（半开区间：newFrom 成为旧版本终点），不改写其历史内容
        const closedRows: { configVersionId: string; version: string; effectiveToMs: number }[] = []
        for (const row of currentRows) {
          const id = String(row.config_version_id)
          const scopeRows = await tx.all<{ equipment_id: string }>(
            'SELECT equipment_id FROM config_version_scope WHERE config_version_id = ?',
            [id],
          )
          const shareScope = scopeRows.some((entry) => equipmentIds.includes(entry.equipment_id))
          if (!shareScope) continue
          const record = await tx.get<Row>('SELECT effective_from_ms, effective_to_ms FROM config_version WHERE config_version_id = ?', [id])
          const otherFrom = record?.effective_from_ms == null ? null : Number(record.effective_from_ms)
          const otherTo = record?.effective_to_ms == null ? null : Number(record.effective_to_ms)
          if (otherFrom !== null && otherFrom > from) {
            // 旧版本起点晚于新版本起点：区间顺序颠倒，不允许（会被重叠检查拦住）
            continue
          }
          await tx.run(
            "UPDATE config_version SET status = 'archived', effective_to_ms = ? WHERE config_version_id = ? AND status = 'active'",
            [from, id],
          )
          closedRows.push({ configVersionId: id, version: String(row.version), effectiveToMs: from })
          void otherTo
        }
        // 投影写入（设备/点位/采集端点/规则绑定）与状态变更同一事务
        await new PlantRepository(tx).applyPlantConfigTx(tx, existing.payload as PlantConfig, input.at)
        await tx.run(
          `UPDATE config_version SET status = 'active', activated_at_ms = ?, activated_by = ?,
             effective_from_ms = ?, effective_to_ms = ?, content_digest = ?
           WHERE config_version_id = ? AND status = 'approved'`,
          [input.at, actor.subject, from, to, digest, input.configVersionId],
        )
        const confirm = await tx.get<Row>('SELECT status FROM config_version WHERE config_version_id = ?', [input.configVersionId])
        if (String(confirm?.status) !== 'active') throw new ReleaseConflict('版本状态在并发中被改变（发布未生效）')
        await this.auditRelease(tx, {
          operation: 'config.activate',
          at: input.at,
          actor,
          version: existing,
          digest,
          from,
          to,
          equipmentIds,
          closed: closedRows,
          idempotencyKey: input.idempotencyKey ?? null,
        })
        return closedRows
      })
    } catch (err) {
      if (err instanceof ReleaseOverlap) return fail('CONFIG_EFFECTIVE_OVERLAP', err.message)
      if (err instanceof ReleaseConflict) return fail('CONFIG_RELEASE_STALE_BASE', err.message)
      // 并发写入争用（SQLite BEGIN IMMEDIATE / PG 锁冲突）：属于并发发布冲突，不是审计故障
      if (/database is locked|busy|deadlock|could not serialize|lock timeout/i.test(messageOf(err))) {
        return fail('CONFIG_RELEASE_CONFLICT', `并发发布冲突（事务已回滚，无半发布状态）：${messageOf(err)}`)
      }
      return fail('CONFIG_AUDIT_FAILED', `发布失败（事务已回滚，无半发布状态）：${messageOf(err)}`)
    }

    const activated = await this.getVersion(db, input.configVersionId)
    const runtime = await this.applyRuntime(existing, digest, from, to, input.at)
    if (runtime.status !== 'APPLIED') {
      this.runtime.markApplyFailure('CONFIG_RUNTIME_APPLY_FAILED', runtime.message)
    }
    return {
      ok: true,
      code: null,
      issues: [],
      version: activated,
      runtime,
      warnings: closed.map((entry) => `已归档旧版本 ${entry.version}（生效终点 ${entry.effectiveToMs}）`),
      runtimeFailure: runtime.status === 'APPLIED' ? null : { code: 'CONFIG_RUNTIME_APPLY_FAILED', message: runtime.message },
    }
  }

  /* ---------------- P011 W2-R01：未来发布计划 ---------------- */

  /**
   * 登记未来发布计划（**不切换运行态**）。
   *
   * 不变量：
   *  1. 旧 active 保持 `status='active'`（到期前仍是运行版本），仅把 `effective_to_ms` 记为计划起点；
   *  2. 不写任何运行投影（设备/点位/绑定/规则绑定）；
   *  3. 同作用域只允许**一个待执行计划**：新计划取代更早的计划（旧计划标记
   *     `superseded_by_config_version_id` 并留审计），因此旧定时器到点执行时会被拒绝；
   *  4. 计划保持 `approved` + `scheduled_at_ms`，到期由 `applyDuePlans()` 切换。
   */
  private async registerFuturePlan(
    db: SqlDatabase,
    input: {
      actor: AuthenticatedActor
      at: number
      version: ConfigVersionRecordV2
      digest: string
      from: number
      to: number | null
      equipmentIds: readonly string[]
      idempotencyKey: string | null
    },
  ): Promise<ReleaseIssues> {
    // 幂等：同一计划重复登记 → 直接返回（不重复审计）
    if (input.version.scheduledAtMs !== null && input.version.scheduledAtMs !== undefined) {
      return {
        ok: true,
        code: null,
        issues: [],
        version: input.version,
        runtime: {
          status: 'PENDING_EFFECTIVE',
          source: 'CONFIG_VERSION',
          configVersionId: input.version.configVersionId,
          message: `该未来发布计划已登记（生效起点 ${String(input.version.effectiveFromMs)}），未重复登记`,
          collector: { status: 'NOT_APPLICABLE' },
        },
        warnings: ['幂等重投：计划已存在，未重复登记/重复审计'],
        runtimeFailure: null,
      }
    }
    let superseded: string[] = []
    try {
      superseded = await db.transaction(async (tx) => {
        await this.lockForRelease(tx)
        const current = await loadRow(tx, input.version.configVersionId)
        if (!current) throw new ReleaseConflict('版本在事务内消失')
        if (String(current.status) !== 'approved') throw new ReleaseConflict('版本状态在并发中被改变（计划未登记）')
        // 计划起点必须仍然是未来（否则应走立即生效路径）
        if (input.from <= input.at) throw new ReleaseConflict('计划起点已到期：请直接发布生效')
        const conflicts = await this.findIntervalConflicts(tx, {
          configVersionId: input.version.configVersionId,
          equipmentIds: input.equipmentIds,
          from: input.from,
          to: input.to,
        })
        // 与"已生效版本"的非接替重叠仍然拒绝（未执行计划由 supersedePlans 处理）
        if (conflicts.length > 0) {
          throw new ReleaseOverlap(
            `生效区间冲突：设备 ${conflicts[0].equipmentId} 的配置 ${conflicts[0].configVersionId} 已占用 ` +
              `[${conflicts[0].effectiveFromMs}, ${conflicts[0].effectiveToMs ?? '∞'})，与计划 [${input.from}, ${input.to ?? '∞'}) 重叠`,
          )
        }
        const replaced = await this.supersedePlans(tx, {
          equipmentIds: input.equipmentIds,
          excludeConfigVersionId: input.version.configVersionId,
          byConfigVersionId: input.version.configVersionId,
          at: input.at,
          reason: '被更新的未来发布计划取代',
        })
        // 旧 active 保持运行资格，仅把区间终点记为计划起点（半开区间、无重叠、无空洞）
        const activeRows = await tx.all<Row>(
          "SELECT config_version_id, version, effective_from_ms, effective_to_ms FROM config_version WHERE kind = 'plant' AND status = 'active'",
        )
        for (const row of activeRows) {
          const id = String(row.config_version_id)
          const scopeRows = await tx.all<{ equipment_id: string }>(
            'SELECT equipment_id FROM config_version_scope WHERE config_version_id = ?',
            [id],
          )
          if (!scopeRows.some((entry) => input.equipmentIds.includes(entry.equipment_id))) continue
          const otherFrom = row.effective_from_ms == null ? null : Number(row.effective_from_ms)
          const otherTo = row.effective_to_ms == null ? null : Number(row.effective_to_ms)
          if (otherFrom !== null && otherFrom > input.from) continue
          if (otherTo !== null && otherTo <= input.from) continue
          await tx.run('UPDATE config_version SET effective_to_ms = ? WHERE config_version_id = ? AND status = ?', [
            input.from,
            id,
            'active',
          ])
        }
        const claim = await tx.run(
          "UPDATE config_version SET scheduled_at_ms = ?, apply_attempts = 0, apply_failure_code = NULL, apply_failure_at_ms = NULL, apply_failure_detail = NULL WHERE config_version_id = ? AND status = 'approved'",
          [input.at, input.version.configVersionId],
        )
        if (Number(claim.changes) !== 1) throw new ReleaseConflict('计划登记失败（并发状态变更）')
        await new ConfigAuditRepository(tx).record({
          auditId: newId('audit'),
          at: input.at,
          operation: 'config.schedule',
          targetKind: 'plant',
          targetId: 'plant',
          fromVersion: null,
          toVersion: input.version.version,
          actor: input.actor.subject,
          result: 'success',
          errorCode: null,
          detail: {
            configVersionId: input.version.configVersionId,
            contentDigest: input.digest,
            effectiveFromMs: input.from,
            effectiveToMs: input.to,
            scheduledAtMs: input.at,
            supersededConfigVersionIds: replaced,
            equipmentIds: [...input.equipmentIds],
            idempotencyKey: input.idempotencyKey,
            scopeEquipmentId: input.equipmentIds[0] ?? null,
          },
          requestId: null,
          traceId: null,
        })
        return replaced
      })
    } catch (err) {
      if (err instanceof ReleaseOverlap) return fail('CONFIG_EFFECTIVE_OVERLAP', err.message)
      if (err instanceof ReleaseConflict) return fail('CONFIG_RELEASE_STALE_BASE', err.message)
      if (/database is locked|busy|deadlock|could not serialize|lock timeout/i.test(messageOf(err))) {
        return fail('CONFIG_RELEASE_CONFLICT', `并发登记冲突（事务已回滚）：${messageOf(err)}`)
      }
      return fail('CONFIG_AUDIT_FAILED', `计划登记失败（事务已回滚）：${messageOf(err)}`)
    }
    const plan = await this.getVersion(db, input.version.configVersionId)
    // 只登记 + 建任务：运行配置与运行投影保持不变
    this.runtime.registerPlan({
      configVersionId: input.version.configVersionId,
      version: input.version.version,
      effectiveFromMs: input.from,
    })
    return {
      ok: true,
      code: null,
      issues: [],
      version: plan,
      runtime: {
        status: 'PENDING_EFFECTIVE',
        source: 'CONFIG_VERSION',
        configVersionId: input.version.configVersionId,
        message: `已登记未来发布计划（生效起点 ${input.from}）；到期前运行配置保持 ${'当前生效版本'} 不变`,
        collector: { status: 'NOT_APPLICABLE', message: '未到生效时刻，未生成新的采集运行配置' },
      },
      warnings: [
        `未来发布计划已登记：${input.version.configVersionId} 于 ${input.from} 起生效；运行态未提前切换`,
        ...superseded.map((id) => `已取代更早的未来计划 ${id}`),
      ],
      runtimeFailure: null,
    }
  }

  /** 待执行计划（同一作用域的最早未执行计划） */
  async pendingPlans(
    db: SqlDatabase,
    at: number,
  ): Promise<ConfigVersionRecordV2[]> {
    const rows = await db.all<Row>(
      `SELECT * FROM config_version
        WHERE kind = 'plant' AND status = 'approved' AND scheduled_at_ms IS NOT NULL
          AND effective_from_ms IS NOT NULL
        ORDER BY effective_from_ms ASC, scheduled_at_ms ASC`,
    )
    const out: ConfigVersionRecordV2[] = []
    for (const row of rows) out.push(await this.map(db, row))
    void at
    return out
  }

  /**
   * 执行到期的未来计划（**幂等**、可由定时器/启动恢复调用）。
   *
   * 逐条在独立事务内：校验计划仍 approved、内容摘要与审批一致、基线 active 与登记时一致、
   * 区间无重叠 → 写运行投影 + 计划置 active + 旧 active 归档 + 审计 `config.activate`
   * （detail.scheduled=true，actor=system:config-scheduler，记录计划登记人与审批人）。
   * 失败：记录 `apply_failure_code/detail`、plan 保持 approved（可重试），不虚报 APPLIED。
   */
  async applyDuePlans(
    db: SqlDatabase,
    input: { at: number; trigger: 'TIMER' | 'STARTUP' | 'MANUAL'; configVersionId?: string },
  ): Promise<{ applied: ConfigVersionRecordV2[]; failed: { configVersionId: string; code: string; message: string }[]; pending: ConfigVersionRecordV2[] }> {
    const applied: ConfigVersionRecordV2[] = []
    const failed: { configVersionId: string; code: string; message: string }[] = []
    const candidates = (await this.pendingPlans(db, input.at)).filter(
      (plan) =>
        (input.configVersionId === undefined || plan.configVersionId === input.configVersionId) &&
        plan.effectiveFromMs !== null &&
        plan.effectiveFromMs <= input.at,
    )
    for (const plan of candidates) {
      const outcome = await this.applyPlan(db, plan, input)
      if (outcome.ok && outcome.version) applied.push(outcome.version)
      else failed.push({ configVersionId: plan.configVersionId, code: String(outcome.code), message: outcome.issues[0]?.message ?? '' })
    }
    return { applied, failed, pending: await this.pendingPlans(db, input.at) }
  }

  private async applyPlan(
    db: SqlDatabase,
    plan: ConfigVersionRecordV2,
    input: { at: number; trigger: 'TIMER' | 'STARTUP' | 'MANUAL' },
  ): Promise<ReleaseIssues> {
    if (!plan.payload) return fail('CONFIG_STATUS_INVALID', '计划载荷不可解析', { version: plan })
    const digest = this.contentDigestOf(plan.payload)
    if (plan.approvedDigest !== null && plan.approvedDigest !== digest) {
      return this.recordApplyFailure(db, plan, 'CONFIG_DIGEST_MISMATCH', `计划内容与其审批摘要不符（${digest.slice(0, 12)}…）`, input.at)
    }
    if (plan.effectiveFromMs === null) return this.recordApplyFailure(db, plan, 'CONFIG_STATUS_INVALID', '计划缺少生效起点', input.at)
    const from = plan.effectiveFromMs
    const to = plan.effectiveToMs
    const equipmentIds = plan.equipmentIds.length > 0 ? [...plan.equipmentIds] : []
    if (equipmentIds.length === 0) return this.recordApplyFailure(db, plan, 'CONFIG_STATUS_INVALID', '计划缺少设备作用域', input.at)
    let closed: { configVersionId: string; version: string; effectiveToMs: number }[] = []
    try {
      closed = await db.transaction(async (tx) => {
        await this.lockForRelease(tx)
        const current = await loadRow(tx, plan.configVersionId)
        if (!current) throw new ReleaseConflict('计划在事务内消失')
        if (String(current.status) !== 'approved') throw new ReleaseConflict('计划已被取代或撤销（不再执行）')
        if (current.scheduled_at_ms == null) throw new ReleaseConflict('计划缺少登记证据（不执行）')
        if (current.superseded_by_config_version_id != null) throw new ReleaseConflict('计划已被更新的发布取代')
        // 计划必须仍是同作用域的最早计划（旧定时器不得越过更新的决定）
        const earlier = await tx.all<Row>(
          `SELECT config_version_id FROM config_version
            WHERE kind = 'plant' AND status = 'approved' AND scheduled_at_ms IS NOT NULL
              AND effective_from_ms IS NOT NULL AND effective_from_ms <= ?
            ORDER BY effective_from_ms ASC, scheduled_at_ms ASC`,
          [input.at],
        )
        if (earlier.length > 0 && String(earlier[0].config_version_id) !== plan.configVersionId) {
          throw new ReleaseConflict(`存在更早的待执行计划 ${String(earlier[0].config_version_id)}：本次不执行`)
        }
        const overlaps = await this.findIntervalConflicts(tx, { configVersionId: plan.configVersionId, equipmentIds, from, to })
        if (overlaps.length > 0) {
          throw new ReleaseOverlap(
            `执行时区间冲突：设备 ${overlaps[0].equipmentId} 的 ${overlaps[0].configVersionId} 占用到 ${overlaps[0].effectiveToMs ?? '∞'}`,
          )
        }
        const closedRows: { configVersionId: string; version: string; effectiveToMs: number }[] = []
        for (const row of await tx.all<Row>("SELECT config_version_id, version FROM config_version WHERE kind = 'plant' AND status = 'active'")) {
          const id = String(row.config_version_id)
          const scopeRows = await tx.all<{ equipment_id: string }>('SELECT equipment_id FROM config_version_scope WHERE config_version_id = ?', [id])
          if (!scopeRows.some((entry) => equipmentIds.includes(entry.equipment_id))) continue
          await tx.run("UPDATE config_version SET status = 'archived' WHERE config_version_id = ? AND status = 'active'", [id])
          if (!closedRows.some((entry) => entry.configVersionId === id)) {
            closedRows.push({ configVersionId: id, version: String(row.version), effectiveToMs: from })
          }
        }
        // 运行投影只在**真正生效时刻**写入
        await new PlantRepository(tx).applyPlantConfigTx(tx, plan.payload as PlantConfig, input.at)
        const claim = await tx.run(
          `UPDATE config_version SET status = 'active', activated_at_ms = ?, activated_by = COALESCE(?, approved_by),
             apply_attempts = apply_attempts + 1, apply_failure_code = NULL, apply_failure_at_ms = NULL, apply_failure_detail = NULL
           WHERE config_version_id = ? AND status = 'approved'`,
          [input.at, plan.approvedBy, plan.configVersionId],
        )
        if (Number(claim.changes) !== 1) throw new ReleaseConflict('计划状态在并发中被改变（未生效）')
        await new ConfigAuditRepository(tx).record({
          auditId: newId('audit'),
          at: input.at,
          operation: 'config.activate',
          targetKind: 'plant',
          targetId: 'plant',
          fromVersion: closedRows[0]?.version ?? null,
          toVersion: plan.version,
          // 调度执行是系统动作：审计不伪装成人工操作，同时记录计划登记人与审批人
          actor: 'system:config-scheduler',
          result: 'success',
          errorCode: null,
          detail: {
            configVersionId: plan.configVersionId,
            contentDigest: digest,
            scheduled: true,
            trigger: input.trigger,
            scheduledAtMs: plan.scheduledAtMs,
            plannedBy: plan.submittedBy,
            approvedBy: plan.approvedBy,
            approvedAtMs: plan.approvedAtMs,
            effectiveFromMs: from,
            effectiveToMs: to,
            closedConfigVersionIds: closedRows.map((entry) => entry.configVersionId),
            equipmentIds,
            scopeEquipmentId: equipmentIds[0] ?? null,
          },
          requestId: null,
          traceId: null,
        })
        return closedRows
      })
    } catch (err) {
      if (err instanceof ReleaseOverlap) {
        return this.recordApplyFailure(db, plan, 'CONFIG_EFFECTIVE_OVERLAP', err.message, input.at)
      }
      if (err instanceof ReleaseConflict) {
        return this.recordApplyFailure(db, plan, 'CONFIG_RELEASE_CONFLICT', err.message, input.at)
      }
      return this.recordApplyFailure(db, plan, 'CONFIG_APPLY_FAILED', messageOf(err), input.at)
    }
    const updated = await this.getVersion(db, plan.configVersionId)
    const runtime = await this.applyRuntime(updated ?? plan, digest, from, to, input.at)
    if (runtime.status !== 'APPLIED') {
      // 数据库已切换但内存运行配置未生效：保留诊断（运行态仍为旧版），不虚报 APPLIED
      this.runtime.markApplyFailure('CONFIG_RUNTIME_APPLY_FAILED', runtime.message)
    }
    return {
      ok: true,
      code: null,
      issues: [],
      version: updated,
      runtime,
      warnings: closed.map((entry) => `已归档旧版本 ${entry.version}（生效终点 ${entry.effectiveToMs}）`),
      runtimeFailure: runtime.status === 'APPLIED' ? null : { code: 'CONFIG_RUNTIME_APPLY_FAILED', message: runtime.message },
    }
  }

  /** 到期执行失败：写诊断列（可发现、可重试），plan 保持 approved，不虚报 APPLIED */
  private async recordApplyFailure(
    db: SqlDatabase,
    plan: ConfigVersionRecordV2,
    code: string,
    message: string,
    at: number,
  ): Promise<ReleaseIssues> {
    try {
      await db.transaction(async (tx) => {
        await tx.run(
          `UPDATE config_version SET apply_attempts = apply_attempts + 1, apply_failure_code = ?, apply_failure_at_ms = ?, apply_failure_detail = ?
            WHERE config_version_id = ? AND status = 'approved'`,
          [code, at, message.slice(0, 500), plan.configVersionId],
        )
        await new ConfigAuditRepository(tx).record({
          auditId: newId('audit'),
          at,
          operation: 'config.activate',
          targetKind: 'plant',
          targetId: 'plant',
          fromVersion: null,
          toVersion: plan.version,
          actor: 'system:config-scheduler',
          result: 'failure',
          errorCode: code,
          detail: { configVersionId: plan.configVersionId, scheduled: true, failure: message.slice(0, 300) },
          requestId: null,
          traceId: null,
        })
      })
    } catch {
      // 诊断写失败不得掩盖原始错误
    }
    return fail(
      code as ConfigReleaseErrorCode,
      `到期切换失败（计划保留、可重试）：${message}`,
      { version: await this.getVersion(db, plan.configVersionId) },
    )
  }

  /** 作废同作用域内**未执行**的未来计划（新决定优先；旧定时器到点会被拒绝） */
  private async supersedePlans(
    tx: SqlDatabase,
    input: {
      equipmentIds: readonly string[]
      byConfigVersionId: string
      at: number
      reason: string
      excludeConfigVersionId?: string
    },
  ): Promise<string[]> {
    const rows = await tx.all<Row>(
      "SELECT config_version_id, version FROM config_version WHERE kind = 'plant' AND status = 'approved' AND scheduled_at_ms IS NOT NULL",
    )
    const replaced: string[] = []
    for (const row of rows) {
      const id = String(row.config_version_id)
      if (id === input.byConfigVersionId || id === input.excludeConfigVersionId) continue
      const scopeRows = await tx.all<{ equipment_id: string }>('SELECT equipment_id FROM config_version_scope WHERE config_version_id = ?', [id])
      if (!scopeRows.some((entry) => input.equipmentIds.includes(entry.equipment_id))) continue
      await tx.run(
        "UPDATE config_version SET status = 'archived', superseded_by_config_version_id = ? WHERE config_version_id = ? AND status = 'approved'",
        [input.byConfigVersionId, id],
      )
      await new ConfigAuditRepository(tx).record({
        auditId: newId('audit'),
        at: input.at,
        operation: 'config.schedule.superseded',
        targetKind: 'plant',
        targetId: 'plant',
        fromVersion: String(row.version),
        toVersion: null,
        actor: 'system:config-scheduler',
        result: 'success',
        errorCode: null,
        detail: { configVersionId: id, supersededByConfigVersionId: input.byConfigVersionId, reason: input.reason },
        requestId: null,
        traceId: null,
      })
      replaced.push(id)
    }
    return replaced
  }

  /* ---------------- 回滚 ---------------- */

  async rollback(
    db: SqlDatabase,
    input: {
      token: string
      at: number
      /** 要恢复的历史版本 */
      targetConfigVersionId: string
      expectedContentDigest: string
      expectedActiveConfigVersionId: string | null
      effectiveFromMs?: number
      idempotencyKey?: string
      runtime?: TestGateRuntimeConfig
    },
  ): Promise<ReleaseIssues> {
    const actorIn = (input as { actor?: AuthenticatedActor }).actor
    // Cookie 会话：认证与授权使用服务端可信 authAt（= actor.authenticatedAt）；Bearer 保持原 at
    const authAt = actorIn?.authenticatedAt ?? input.at
    const auth = await this.identity.resolveActorFor(db, { token: input.token, actor: actorIn, at: authAt, ...(input.runtime ? { runtime: input.runtime } : {}) })
    if (!auth.actor) {
      return { ...fail('CONFIG_AUTH_FAILED', '认证失败：回滚主体必须由 B3 认证'), issues: auth.issues.map(toIssue) }
    }
    const actor = auth.actor
    const source = await this.getVersion(db, input.targetConfigVersionId)
    if (!source) return fail('CONFIG_VERSION_NOT_FOUND', `目标配置版本 ${input.targetConfigVersionId} 不存在`)
    if (!source.payload) return fail('CONFIG_STATUS_INVALID', '目标版本载荷不可解析', { version: source })
    if (source.approval !== 'SIGNED') {
      return fail('CONFIG_APPROVAL_MISSING', '目标版本缺少可验证审批证据（历史行不得自动批准），不能作为回滚目标', { version: source })
    }
    const digest = this.contentDigestOf(source.payload)
    if (digest !== input.expectedContentDigest) {
      return fail('CONFIG_DIGEST_MISMATCH', `目标版本摘要与请求声明不一致（期望 ${input.expectedContentDigest}，实际 ${digest}）`, { version: source })
    }
    if (source.approvedDigest && source.approvedDigest !== digest) {
      return fail('CONFIG_DIGEST_MISMATCH', '目标版本内容与其审批摘要不符，回滚拒绝', { version: source })
    }
    const equipmentIds = equipmentIdsOf(source.payload)
    for (const equipmentId of equipmentIds) {
      const decision = await this.identity.authorize(db, { actor, action: 'policy.publish', equipmentId, at: ((input as { actor?: AuthenticatedActor }).actor?.authenticatedAt ?? input.at) })
      if (!decision.ok) {
        return {
          ...fail('CONFIG_SCOPE_INSUFFICIENT', `主体 ${actor.subject} 无权在设备 ${equipmentId} 上回滚配置`),
          issues: decision.issues.map(toIssue),
          version: source,
        }
      }
    }
    const from = input.effectiveFromMs ?? input.at
    const interval = this.validateInterval(from, null, source.approvedAtMs)
    if (!interval.ok) return { ...fail('CONFIG_EFFECTIVE_INTERVAL_INVALID', interval.message), version: source }

    const newIdValue = `cv-plant-rollback-${newId('rb')}`
    const newVersionLabel = `${source.version}+rollback.${new Date(input.at).toISOString()}`
    let closed: { configVersionId: string; version: string; effectiveToMs: number }[] = []
    try {
      closed = await db.transaction(async (tx) => {
        await this.lockForRelease(tx)
        const currentRows = await tx.all<Row>(
          "SELECT config_version_id, version FROM config_version WHERE kind = 'plant' AND status = 'active'",
        )
        const actualActive = currentRows.length > 0 ? String(currentRows[0].config_version_id) : null
        if (input.expectedActiveConfigVersionId !== actualActive) {
          throw new ReleaseConflict(
            `回滚基线已过期：当前生效版本为 ${actualActive ?? '(无)'}，请求基于 ${input.expectedActiveConfigVersionId ?? '(无)'}`,
          )
        }
        // 回滚是新的有效决定：作废同作用域未执行的未来计划（避免旧定时器事后覆盖）
        await this.supersedePlans(tx, {
          equipmentIds,
          byConfigVersionId: newIdValue,
          at: input.at,
          reason: '被回滚决定取代',
        })
        const overlaps = await this.findIntervalConflicts(tx, { configVersionId: newIdValue, equipmentIds, from, to: null })
        if (overlaps.length > 0) {
          throw new ReleaseOverlap(
            `回滚区间与已有生效版本重叠：设备 ${overlaps[0].equipmentId} 的 ${overlaps[0].configVersionId} 占用到 ${overlaps[0].effectiveToMs ?? '∞'}`,
          )
        }
        const closedRows: { configVersionId: string; version: string; effectiveToMs: number }[] = []
        for (const row of currentRows) {
          const id = String(row.config_version_id)
          const scopeRows = await tx.all<{ equipment_id: string }>(
            'SELECT equipment_id FROM config_version_scope WHERE config_version_id = ?',
            [id],
          )
          if (!scopeRows.some((entry) => equipmentIds.includes(entry.equipment_id))) continue
          await tx.run("UPDATE config_version SET status = 'archived', effective_to_ms = ? WHERE config_version_id = ? AND status = 'active'", [from, id])
          closedRows.push({ configVersionId: id, version: String(row.version), effectiveToMs: from })
        }
        // 回滚 = **新版本**（内容 = 历史版本内容），保留原版本与历史区间不被改写
        await tx.run(
          `INSERT INTO config_version (config_version_id, kind, version, status, payload, issues, created_at_ms, activated_at_ms, note,
             submitted_by, approved_by, approved_at_ms, approved_digest, content_digest, effective_from_ms, effective_to_ms,
             data_source_mode, field_verified, activated_by, origin, source_config_version_id)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [
            newIdValue,
            'plant',
            newVersionLabel,
            'approved',
            JSON.stringify(source.payload),
            JSON.stringify(source.issues),
            input.at,
            null,
            `回滚到 ${source.configVersionId}（${source.version}）`,
            actor.subject,
            source.approvedBy,
            source.approvedAtMs,
            digest,
            digest,
            null,
            null,
            source.dataSource?.mode ?? null,
            tx.dialect === 'postgres' ? (source.dataSource?.fieldVerified ?? null) : (source.dataSource?.fieldVerified ? 1 : 0),
            null,
            'rollback',
            source.configVersionId,
          ],
        )
        for (const equipmentId of equipmentIds) {
          await tx.run('INSERT INTO config_version_scope (config_version_id, equipment_id) VALUES (?,?) ON CONFLICT DO NOTHING', [newIdValue, equipmentId])
        }
        await new PlantRepository(tx).applyPlantConfigTx(tx, source.payload as PlantConfig, input.at)
        await tx.run(
          `UPDATE config_version SET status = 'active', activated_at_ms = ?, activated_by = ?, effective_from_ms = ?, effective_to_ms = NULL
           WHERE config_version_id = ? AND status = 'approved'`,
          [input.at, actor.subject, from, newIdValue],
        )
        const confirm = await tx.get<Row>('SELECT status FROM config_version WHERE config_version_id = ?', [newIdValue])
        if (String(confirm?.status) !== 'active') throw new ReleaseConflict('回滚版本未生效')
        // 审计 `config.rollback`：记录执行人、审批证据来源版本、被归档版本与新版本
        await new ConfigAuditRepository(tx).record({
          auditId: newId('audit'),
          at: input.at,
          operation: 'config.rollback',
          targetKind: 'plant',
          targetId: 'plant',
          fromVersion: closedRows[0]?.version ?? null,
          toVersion: source.version,
          actor: actor.subject,
          result: 'success',
          errorCode: null,
          detail: {
            configVersionId: newIdValue,
            restoredFromConfigVersionId: source.configVersionId,
            originalApprovedBy: source.approvedBy,
            originalApprovedAtMs: source.approvedAtMs,
            contentDigest: digest,
            effectiveFromMs: from,
            closedConfigVersionIds: closedRows.map((entry) => entry.configVersionId),
            equipmentIds,
            idempotencyKey: input.idempotencyKey ?? null,
            scopeEquipmentId: equipmentIds[0] ?? null,
          },
          requestId: null,
          traceId: null,
        })
        return closedRows
      })
    } catch (err) {
      if (err instanceof ReleaseOverlap) return fail('CONFIG_EFFECTIVE_OVERLAP', err.message)
      if (err instanceof ReleaseConflict) return fail('CONFIG_RELEASE_STALE_BASE', err.message)
      if (/database is locked|busy|deadlock|could not serialize|lock timeout/i.test(messageOf(err))) {
        return fail('CONFIG_RELEASE_CONFLICT', `并发回滚冲突（事务已回滚）：${messageOf(err)}`)
      }
      return fail('CONFIG_AUDIT_FAILED', `回滚失败（事务已回滚）：${messageOf(err)}`)
    }
    const created = await this.getVersion(db, newIdValue)
    const runtime = await this.applyRuntime(created ?? source, digest, from, null, input.at)
    return {
      ok: true,
      code: null,
      issues: [],
      version: created,
      runtime,
      warnings: [
        `回滚生成新版本 ${newIdValue}（内容取自 ${source.configVersionId}）；历史版本与历史区间未被改写`,
        ...closed.map((entry) => `已归档 ${entry.version}（生效终点 ${entry.effectiveToMs}）`),
      ],
      runtimeFailure: runtime.status === 'APPLIED' ? null : { code: 'CONFIG_RUNTIME_APPLY_FAILED', message: runtime.message },
    }
  }

  /* ---------------- 内部 ---------------- */

  private async applyRuntime(
    version: ConfigVersionRecordV2 | null,
    digest: string,
    from: number,
    to: number | null,
    activationAt: number,
  ): Promise<RuntimeApplyOutcome> {
    if (!version?.payload) {
      return { status: 'SKIPPED', source: 'NONE', configVersionId: null, message: '无可应用载荷', collector: { status: 'NOT_APPLICABLE' } }
    }
    let compiled: { equipment: CompiledEquipment[] }
    try {
      compiled = compilePlant(version.payload, { at: Math.max(from, activationAt) }) as { equipment: CompiledEquipment[] }
    } catch (err) {
      return {
        status: 'FAILED',
        source: 'CONFIG_VERSION',
        configVersionId: version.configVersionId,
        message: `运行配置编译失败：${messageOf(err)}`,
        collector: { status: 'NOT_APPLICABLE' },
      }
    }
    return this.runtime.apply({
      plant: version.payload,
      compiled,
      configVersionId: version.configVersionId,
      version: version.version,
      contentDigest: digest,
      effectiveFromMs: from,
      effectiveToMs: to,
      approval: version.approval,
      dataSource: version.dataSource,
      activationAt,
      effectiveNow: from <= activationAt,
    })
  }

  /** 发布临界区串行化（PG 会话级事务锁 / SQLite BEGIN IMMEDIATE 已由外层事务提供） */
  private async lockForRelease(tx: SqlDatabase): Promise<void> {
    if (tx.dialect === 'postgres') {
      await tx.exec('SELECT pg_advisory_xact_lock(8417621000)')
    }
  }

  /**
   * 生效区间冲突检测（逐设备、半开区间）。
   *
   * 规则：`[aFrom, aTo) ∩ [bFrom, bTo) ≠ ∅` → 冲突；
   * 唯一允许的"相接"是被新版本**按时间顺序接替**：旧版本起点 <= 新版本起点且旧版本无终点（∞）。
   */
  private async findIntervalConflicts(
    tx: SqlDatabase,
    input: { configVersionId: string; equipmentIds: readonly string[]; from: number; to: number | null },
  ): Promise<{ equipmentId: string; configVersionId: string; effectiveFromMs: number; effectiveToMs: number | null }[]> {
    const conflicts: { equipmentId: string; configVersionId: string; effectiveFromMs: number; effectiveToMs: number | null }[] = []
    for (const equipmentId of input.equipmentIds) {
      const rows = await tx.all<Row>(
        `SELECT v.config_version_id, v.version, v.effective_from_ms, v.effective_to_ms
           FROM config_version v
           JOIN config_version_scope s ON s.config_version_id = v.config_version_id
          WHERE v.status = 'active' AND s.equipment_id = ? AND v.config_version_id <> ?`,
        [equipmentId, input.configVersionId],
      )
      for (const row of rows) {
        const otherFrom = Number(row.effective_from_ms ?? 0)
        const otherTo = row.effective_to_ms == null ? null : Number(row.effective_to_ms)
        const overlaps = (input.to === null || otherFrom < input.to) && (otherTo === null || otherTo > input.from)
        if (!overlaps) continue
        // 允许的接替：旧版本 open-ended 且起点不晚于新版本起点 → 由发布流程关闭它
        if (otherTo === null && otherFrom <= input.from) continue
        conflicts.push({
          equipmentId,
          configVersionId: String(row.config_version_id),
          effectiveFromMs: otherFrom,
          effectiveToMs: otherTo,
        })
      }
    }
    return conflicts
  }

  private validateInterval(
    from: number,
    to: number | null,
    lowerBound: number | null,
  ): { ok: true } | { ok: false; message: string } {
    if (!Number.isFinite(from)) return { ok: false, message: '生效起点必须是显式毫秒时间戳' }
    if (to !== null && !Number.isFinite(to)) return { ok: false, message: '生效终点必须是毫秒时间戳或 null' }
    if (to !== null && to <= from) return { ok: false, message: `生效区间非法：终点 ${to} 必须晚于起点 ${from}（半开区间 [from, to)）` }
    if (lowerBound !== null && from < lowerBound) {
      return { ok: false, message: `生效起点 ${from} 早于审批时刻 ${lowerBound}（不得追溯改写历史）` }
    }
    return { ok: true }
  }

  private async auditRelease(
    tx: SqlDatabase,
    input: {
      operation: 'config.activate'
      at: number
      actor: AuthenticatedActor
      version: ConfigVersionRecordV2
      digest: string
      from: number
      to: number | null
      equipmentIds: readonly string[]
      closed: readonly { configVersionId: string; version: string; effectiveToMs: number }[]
      idempotencyKey: string | null
    },
  ): Promise<void> {
    await new ConfigAuditRepository(tx).record({
      auditId: newId('audit'),
      at: input.at,
      operation: input.operation,
      targetKind: 'plant',
      targetId: 'plant',
      fromVersion: input.closed[0]?.version ?? null,
      toVersion: input.version.version,
      actor: input.actor.subject,
      result: 'success',
      errorCode: null,
      detail: {
        configVersionId: input.version.configVersionId,
        contentDigest: input.digest,
        approvedBy: input.version.approvedBy,
        approvedAtMs: input.version.approvedAtMs,
        effectiveFromMs: input.from,
        effectiveToMs: input.to,
        closedConfigVersionIds: input.closed.map((entry) => entry.configVersionId),
        equipmentIds: [...input.equipmentIds],
        idempotencyKey: input.idempotencyKey,
        scopeEquipmentId: input.equipmentIds[0] ?? null,
      },
      requestId: null,
      traceId: null,
    })
  }

  private async map(db: SqlDatabase, row: Row): Promise<ConfigVersionRecordV2> {
    const payload = parseJson<PlantConfig>(row.payload)
    const source =
      row.data_source_mode == null && payload === null
        ? null
        : resolveDataSourceDeclaration({
            mode: (row.data_source_mode ?? payload?.dataSource?.mode) as string | undefined,
            fieldVerified:
              row.field_verified == null
                ? payload?.dataSource?.fieldVerified
                : row.field_verified === true || Number(row.field_verified) === 1,
            basis: payload?.dataSource?.basis,
          }).declaration
    const scopeRows = await db.all<{ equipment_id: string }>(
      'SELECT equipment_id FROM config_version_scope WHERE config_version_id = ? ORDER BY equipment_id',
      [String(row.config_version_id)],
    )
    const equipmentIds =
      scopeRows.length > 0 ? scopeRows.map((entry) => entry.equipment_id) : payload ? equipmentIdsOf(payload) : []
    return {
      configVersionId: String(row.config_version_id),
      kind: String(row.kind),
      version: String(row.version),
      status: String(row.status) as ConfigReleaseStatus,
      contentDigest: row.content_digest == null ? null : String(row.content_digest),
      submittedBy: row.submitted_by == null ? null : String(row.submitted_by),
      approvedBy: row.approved_by == null ? null : String(row.approved_by),
      approvedAtMs: row.approved_at_ms == null ? null : Number(row.approved_at_ms),
      approvedDigest: row.approved_digest == null ? null : String(row.approved_digest),
      approval: row.approved_by == null ? (String(row.status) === 'draft' ? 'UNSIGNED' : 'LEGACY_UNVERIFIED') : 'SIGNED',
      effectiveFromMs: row.effective_from_ms == null ? null : Number(row.effective_from_ms),
      effectiveToMs: row.effective_to_ms == null ? null : Number(row.effective_to_ms),
      activatedAtMs: row.activated_at_ms == null ? null : Number(row.activated_at_ms),
      activatedBy: row.activated_by == null ? null : String(row.activated_by),
      dataSource: source,
      origin: String(row.origin ?? 'submit'),
      sourceConfigVersionId: row.source_config_version_id == null ? null : String(row.source_config_version_id),
      scheduledAtMs: row.scheduled_at_ms == null ? null : Number(row.scheduled_at_ms),
      applyAttempts: Number(row.apply_attempts ?? 0),
      applyFailure:
        row.apply_failure_code == null
          ? null
          : {
              code: String(row.apply_failure_code),
              atMs: row.apply_failure_at_ms == null ? 0 : Number(row.apply_failure_at_ms),
              detail: row.apply_failure_detail == null ? null : String(row.apply_failure_detail),
            },
      supersededByConfigVersionId:
        row.superseded_by_config_version_id == null ? null : String(row.superseded_by_config_version_id),
      equipmentIds,
      createdAtMs: Number(row.created_at_ms),
      note: String(row.note ?? ''),
      issues: parseJson<ConfigIssue[]>(row.issues) ?? [],
      payload,
      processProfile: parseJson<unknown>(row.process_profile_json),
    }
  }
}

class ReleaseConflict extends Error {}
class ReleaseOverlap extends Error {}

async function loadRow(db: SqlDatabase, id: string): Promise<Row | undefined> {
  return db.get<Row>('SELECT * FROM config_version WHERE config_version_id = ?', [id])
}

function equipmentIdsOf(plant: PlantConfig): string[] {
  return (plant.equipment ?? []).map((entry) => entry.equipmentId).filter((id): id is string => typeof id === 'string')
}

function parseJson<T>(raw: unknown): T | null {
  if (raw === null || raw === undefined) return null
  if (typeof raw === 'object') return raw as T
  try {
    return JSON.parse(String(raw)) as T
  } catch {
    return null
  }
}

function toIssue(issue: { code: string; path: string; message: string }): ConfigIssue {
  return { severity: 'error', code: issue.code, message: issue.message, path: issue.path }
}

function messageOf(err: unknown): string {
  if (err instanceof Error) return err.message
  return String(err)
}
