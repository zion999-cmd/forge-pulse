/**
 * P011 W1 · 配置工作台服务（**草稿/验证/查询**；不含审批·生效·仿真·回滚）
 *
 * 边界（W1 契约，W0 §5.1）：
 *  - 复用 P004 `PlantConfig` 与 `validatePlantConfig` / `compilePlant`（不新建校验器/编译器）；
 *  - 复用 P007 `compileProcessProfile` 对可选工艺 Profile 做静态校验（调用，不复制）；
 *  - 复用 B3 `authenticate()` + 对象级 `authorize()`（草稿写入需 `policy.publish`，读取需 `fact.read`）；
 *  - 复用 B4 `config_audit`：草稿写入 + 审计**同一事务**（审计失败整体回滚）；
 *  - 复用 `config_version` 表存草稿（`status='draft'` / 校验不通过 `rejected`），**不新增表/迁移**；
 *  - **本服务没有 `activate()` / `rollback()` / `simulate()`**：W1 草稿 API 无法触发运行态变更；
 *  - 草稿**不写** `equipment` / `signal_binding` / 采集端点等运行表 → 不影响 Collector 与正式工艺执行。
 *
 * 并发保护：草稿写入必须声明 `baseActiveConfigVersionId`（当前生效配置版本 ID 或 `null`）。
 * 若库中 active 版本已变化 → `CONFIG_DRAFT_STALE_BASE`（409），避免基于过期基线编辑覆盖。
 */

import type { SqlDatabase } from '../db/database'
import { IdentityRepository, type TestGateRuntimeConfig, type AuthenticatedActor } from '../business/identity'
import { ConfigAuditRepository } from '../replay/repository'
import { newId } from '../observability/logger'
import { createHash } from 'node:crypto'

const createHashRef = () => createHash('sha256')
import {
  compilePlant,
  validatePlantConfig,
  type CompiledEquipment,
  type PlantConfig,
  type ValidationIssue,
} from '../../../src/models/domain/plantConfig'
import { resolveDataSourceDeclaration, type DataSourceDeclaration } from '../../../src/models/domain/dataSource'
import { compileProcessProfile } from '../../../src/models/process/compiler'
import type { EquipmentConfig } from '../../../src/models/types'

export type ConfigWorkbenchErrorCode =
  | 'CONFIG_AUTH_FAILED'
  | 'CONFIG_INVALID'
  | 'CONFIG_SCOPE_INSUFFICIENT'
  | 'CONFIG_VERSION_NOT_FOUND'
  | 'CONFIG_DRAFT_STALE_BASE'
  | 'CONFIG_PROCESS_PROFILE_INVALID'
  | 'CONFIG_AUDIT_FAILED'

export interface ConfigIssue {
  severity: 'error' | 'warning'
  code: string
  message: string
  path?: string
}

export interface ConfigWorkbenchResult {
  ok: boolean
  code: ConfigWorkbenchErrorCode | null
  issues: readonly ConfigIssue[]
  configVersionId: string | null
  status: 'draft' | 'rejected' | null
  contentDigest: string | null
  /** 配置身份（稳定 ID 列表 + 版本），供 W2 生效区间校验复用 */
  identity: ConfigIdentity | null
  dataSource: DataSourceDeclaration | null
  warnings: readonly string[]
  /** 编译结果（仅内存返回，**不落库**；用于界面展示设备/点位解析结果） */
  compiled?: { equipment: readonly { equipmentId: string; ruleVersion: string; pointCount: number }[] }
}

/** 配置身份（W2 需要：`kind` + 生效区间 + 摘要；W1 仅记录身份与摘要） */
export interface ConfigIdentity {
  kind: 'plant'
  configVersion: string
  factoryIds: readonly string[]
  lineIds: readonly string[]
  equipmentIds: readonly string[]
  pointIds: readonly string[]
  collectorIds: readonly string[]
  endpointIds: readonly string[]
  ruleVersionIds: readonly string[]
  /** 内容摘要（规范化 JSON 的 SHA-256；W2 生效区间校验与审计引用） */
  contentDigest: string
  dataSource: DataSourceDeclaration
  /** W2 最小字段需求（W1 仅声明，不实施） */
  w2Fields: readonly string[]
}

export interface ConfigVersionDto {
  configVersionId: string
  kind: string
  version: string
  status: string
  createdAt: number
  activatedAt: number | null
  note: string
  issues: readonly ConfigIssue[]
  contentDigest: string
  dataSource: DataSourceDeclaration
  payload?: PlantConfig
}

export interface ConfigWorkbenchDeps {
  identity?: IdentityRepository
}

export class ConfigWorkbenchService {
  private readonly identity: IdentityRepository

  constructor(deps: ConfigWorkbenchDeps = {}) {
    this.identity = deps.identity ?? new IdentityRepository()
  }

  /* ---------------- 内部：摘要与身份 ---------------- */

  private async digestOf(_db: SqlDatabase, config: PlantConfig): Promise<string> {
    const { canonicalStringify } = await import('../../../src/models/process/canonical')
    return createHash('sha256').update(canonicalStringify(config)).digest('hex')
  }

  private identityOf(config: PlantConfig, contentDigest: string, dataSource: DataSourceDeclaration): ConfigIdentity {
    return {
      kind: 'plant',
      configVersion: config.configVersion,
      factoryIds: [...config.factories.map((entry) => entry.factoryId)].sort(),
      lineIds: [...config.lines.map((entry) => entry.lineId)].sort(),
      equipmentIds: [...config.equipment.map((entry) => entry.equipmentId)].sort(),
      pointIds: [...config.points.map((entry) => entry.pointId)].sort(),
      collectorIds: [...config.collectors.map((entry) => entry.collectorId)].sort(),
      endpointIds: [...config.endpoints.map((entry) => entry.endpointId)].sort(),
      ruleVersionIds: [...config.ruleVersions.map((entry) => entry.ruleVersionId)].sort(),
      contentDigest,
      dataSource,
      // W2 需要的最小字段（W1 只声明，不落库、不实施）
      w2Fields: ['effective_from_ms', 'effective_to_ms', 'approved_by', 'approved_at_ms', 'content_digest', 'simulation_mode'],
    }
  }

  /* ---------------- 校验 ---------------- */

  /**
   * 静态校验（**只读**，不写库、不发审计）：
   *  - P004 `validatePlantConfig`（结构/引用完整性）；
   *  - P004 `compilePlant`（编译到运行时 `EquipmentConfig`，失败即错误）；
   *  - 可选 P007 `compileProcessProfile`（工艺 Profile 静态校验）；
   *  - 数据来源声明（未知 mode / SIMULATION+fieldVerified → warning，且 fail-closed 解析）。
   */
  validate(input: {
    config: unknown
    processProfile?: { profile: unknown; roleBindings?: unknown; signalCapabilities?: unknown; effectiveTimeline?: unknown }
  }): { ok: boolean; issues: ConfigIssue[]; compiled: ConfigWorkbenchResult['compiled']; dataSource: DataSourceDeclaration; warnings: string[]; identity: Omit<ConfigIdentity, 'contentDigest'> | null } {
    const issues: ConfigIssue[] = []
    const warnings: string[] = []
    const config = input.config as PlantConfig | null
    if (!config || typeof config !== 'object') {
      return {
        ok: false,
        issues: [{ severity: 'error', code: 'CONFIG_INVALID', message: '配置必须是 PlantConfig 对象' }],
        compiled: undefined,
        dataSource: resolveDataSourceDeclaration({}).declaration,
        warnings,
        identity: null,
      }
    }
    // ① P004 结构校验
    for (const issue of validatePlantConfig(config) as ValidationIssue[]) {
      issues.push({ severity: issue.severity, code: issue.code, message: issue.message, ...(issue.path ? { path: issue.path } : {}) })
    }
    // ② 数据来源声明
    const source = resolveDataSourceDeclaration({
      mode: config.dataSource?.mode,
      fieldVerified: config.dataSource?.fieldVerified,
      basis: config.dataSource?.basis,
    })
    for (const warning of source.warnings) warnings.push(warning)
    if (config.dataSource?.mode === undefined) {
      warnings.push('未声明 dataSource：按 SIMULATION + 未现场验证处理（保守默认）')
    }
    // ②-b W1 附加规则：有规则绑定的设备必须至少有一个有效点位绑定（缺失绑定 → 拒绝）
    const ruleBoundEquipment = new Set(config.equipmentRuleBindings.map((entry) => entry.equipmentId))
    const pointEquipment = new Map(config.points.map((entry) => [entry.pointId, entry.equipmentId]))
    const boundEquipment = new Set(
      config.bindings
        .map((entry) => pointEquipment.get(entry.pointId))
        .filter((equipmentId): equipmentId is string => typeof equipmentId === 'string'),
    )
    for (const equipmentId of ruleBoundEquipment) {
      if (!boundEquipment.has(equipmentId)) {
        issues.push({
          severity: 'error',
          code: 'CONFIG_BINDING_MISSING',
          message: `设备 ${equipmentId} 已声明规则绑定但没有任何信号点位绑定（缺失绑定）`,
          path: `equipment.${equipmentId}`,
        })
      }
    }

    // ③ P004 编译（运行时投影）
    let compiled: { equipment: { equipmentId: string; ruleVersion: string; pointCount: number }[] } | undefined
    try {
      const built = compilePlant(config, { at: Date.now() }) as { equipment: CompiledEquipment[] }
      compiled = {
        equipment: built.equipment.map((entry: CompiledEquipment) => ({
          equipmentId: entry.config.id,
          ruleVersion: entry.config.rule.version,
          pointCount: entry.config.points.length,
        })),
      }
    } catch (err) {
      issues.push({ severity: 'error', code: 'CONFIG_COMPILE_FAILED', message: `配置编译失败：${String((err as Error)?.message ?? err)}` })
    }
    // ④ 可选 P007 工艺 Profile 静态校验
    if (input.processProfile) {
      try {
        // P012/W1-R03：校验必须使用**绑定声明/调用方声明的设备**，不能硬编码占位设备
        // （此前用 'w1-validate' 会让所有真实绑定被判为"缺失绑定"，属校验装配缺陷）。
        const declaredEquipmentId =
          (typeof (input.processProfile as { equipmentId?: unknown }).equipmentId === 'string'
            ? String((input.processProfile as { equipmentId?: string }).equipmentId)
            : undefined) ??
          (Array.isArray(input.processProfile.roleBindings)
            ? (input.processProfile.roleBindings as { equipmentId?: string }[]).map((b) => b?.equipmentId).find((id) => typeof id === 'string')
            : undefined) ??
          'w1-validate'
        const result = compileProcessProfile(
          input.processProfile.profile as never,
          (input.processProfile.roleBindings ?? []) as never,
          (input.processProfile.signalCapabilities ?? []) as never,
          (input.processProfile.effectiveTimeline ?? []) as never,
          {
            // P012/W1-R03：compileProcessProfile 期望 DigestProvider.sha256Hex（契约形状），
            // 此前传入 {update().digest()} 会在编译期抛 `options.digest.sha256Hex is not a function`。
            digest: { sha256Hex: (bytes: Uint8Array) => createHashRef().update(Buffer.from(bytes)).digest('hex') },
            equipmentId: declaredEquipmentId,
          } as never,
        ) as { ok: boolean; issues?: readonly { code: string; severity: string; message: string; path?: string }[]; plan?: unknown }
        if (!result.ok || result.plan === undefined || result.plan === null) {
          for (const issue of result.issues ?? []) {
            issues.push({
              severity: issue.severity === 'warning' ? 'warning' : 'error',
              code: 'CONFIG_PROCESS_PROFILE_INVALID',
              message: `工艺 Profile 校验失败：${issue.code} ${issue.message}`,
              ...(issue.path ? { path: issue.path } : {}),
            })
          }
          if ((result.issues ?? []).length === 0) {
            issues.push({ severity: 'error', code: 'CONFIG_PROCESS_PROFILE_INVALID', message: '工艺 Profile 校验失败（未返回可执行计划）' })
          }
        }
      } catch (err) {
        issues.push({
          severity: 'error',
          code: 'CONFIG_PROCESS_PROFILE_INVALID',
          message: `工艺 Profile 校验失败：${String((err as Error)?.message ?? err)}`,
        })
      }
    }
    // ⑤ 身份（不含摘要，避免在校验阶段做 I/O）
    const identityBase: Omit<ConfigIdentity, 'contentDigest'> | null = config.configVersion
      ? {
          kind: 'plant',
          configVersion: config.configVersion,
          factoryIds: [...config.factories.map((entry) => entry.factoryId)].sort(),
          lineIds: [...config.lines.map((entry) => entry.lineId)].sort(),
          equipmentIds: [...config.equipment.map((entry) => entry.equipmentId)].sort(),
          pointIds: [...config.points.map((entry) => entry.pointId)].sort(),
          collectorIds: [...config.collectors.map((entry) => entry.collectorId)].sort(),
          endpointIds: [...config.endpoints.map((entry) => entry.endpointId)].sort(),
          ruleVersionIds: [...config.ruleVersions.map((entry) => entry.ruleVersionId)].sort(),
          dataSource: source.declaration,
          w2Fields: ['effective_from_ms', 'effective_to_ms', 'approved_by', 'approved_at_ms', 'content_digest', 'simulation_mode'],
        }
      : null
    const ok = issues.every((issue) => issue.severity !== 'error')
    return { ok, issues, compiled, dataSource: source.declaration, warnings, identity: identityBase }
  }

  /* ---------------- 草稿保存（审计同事务） ---------------- */

  async saveDraft(
    db: SqlDatabase,
    input: {
      token: string
      at: number
      runtime?: TestGateRuntimeConfig
      config: PlantConfig
      note: string
      /** 并发保护：草稿基线（当前 active 版本 ID；无 active 传 null） */
      baseActiveConfigVersionId: string | null
      processProfile?: { profile: unknown; roleBindings?: unknown; signalCapabilities?: unknown; effectiveTimeline?: unknown }
    },
  ): Promise<ConfigWorkbenchResult> {
    const fail = (code: ConfigWorkbenchErrorCode, issues: readonly ConfigIssue[] = [], extra: Partial<ConfigWorkbenchResult> = {}): ConfigWorkbenchResult => ({
      ok: false,
      code,
      issues,
      configVersionId: null,
      status: null,
      contentDigest: null,
      identity: null,
      dataSource: null,
      warnings: [],
      ...extra,
    })

    const actorIn = (input as { actor?: AuthenticatedActor }).actor
    // Cookie 会话：认证与授权使用服务端可信 authAt（= actor.authenticatedAt）；Bearer 保持原 at
    const authAt = actorIn?.authenticatedAt ?? input.at
    const auth = await this.identity.resolveActorFor(db, { token: input.token, actor: actorIn, at: authAt, ...(input.runtime ? { runtime: input.runtime } : {}) })
    if (!auth.actor) return fail('CONFIG_AUTH_FAILED', auth.issues.map(toIssue))
    const actor = auth.actor

    const validation = this.validate({ config: input.config, processProfile: input.processProfile })
    if (!validation.ok) {
      return fail('CONFIG_INVALID', validation.issues, { warnings: validation.warnings, dataSource: validation.dataSource })
    }

    // 权限：配置草稿写入需 `policy.publish`（approver）+ 配置涉及**每一台设备**的 scope
    const equipmentIds = input.config.equipment.map((entry) => entry.equipmentId)
    if (equipmentIds.length === 0) {
      return fail('CONFIG_INVALID', [{ severity: 'error', code: 'CONFIG_INVALID', message: '配置必须至少包含一台设备' }])
    }
    for (const equipmentId of equipmentIds) {
      const decision = await this.identity.authorize(db, { actor, action: 'policy.publish', equipmentId, at: ((input as { actor?: AuthenticatedActor }).actor?.authenticatedAt ?? input.at) })
      if (!decision.ok) {
        return fail('CONFIG_SCOPE_INSUFFICIENT', [
          { severity: 'error', code: 'CONFIG_SCOPE_INSUFFICIENT', message: `主体 ${actor.subject} 无权在设备 ${equipmentId} 上写入配置草稿`, path: 'config.equipment' },
          ...decision.issues.map(toIssue),
        ])
      }
    }

    const contentDigest = await this.digestOf(db, input.config)
    const identity = this.identityOf(input.config, contentDigest, validation.dataSource)

    try {
      const outcome = await db.transaction(async (tx) => {
        // 并发保护：基线 active 版本必须仍是当前 active
        const active = await tx.get<{ config_version_id: string }>(
          "SELECT config_version_id FROM config_version WHERE kind = 'plant' AND status = 'active' ORDER BY activated_at_ms DESC LIMIT 1",
        )
        const activeId = active?.config_version_id ?? null
        if (activeId !== input.baseActiveConfigVersionId) {
          return {
            conflict: true as const,
            activeId,
          }
        }
        const now = input.at
        const id = `cv-plant-draft-${newId('wb')}`
        await tx.run(
          `INSERT INTO config_version (config_version_id, kind, version, status, payload, issues, created_at_ms, activated_at_ms, note,
             submitted_by, content_digest, data_source_mode, field_verified, origin, process_profile_json)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [
            id,
            'plant',
            input.config.configVersion,
            'draft',
            JSON.stringify(input.config),
            JSON.stringify(validation.issues),
            now,
            null,
            input.note,
            // P011 W2：提交者由 B3 认证主体写入（审批时据此做职责分离，不信任客户端声明）
            actor.subject,
            contentDigest,
            validation.dataSource.mode,
            tx.dialect === 'postgres' ? validation.dataSource.fieldVerified : (validation.dataSource.fieldVerified ? 1 : 0),
            'submit',
            input.processProfile === undefined ? null : JSON.stringify(input.processProfile),
          ],
        )
        // P011 W2：作用域投影（逐设备），供生效区间重叠校验（无 FK：与 config_version 同事务写入）
        for (const equipmentId of equipmentIds) {
          await tx.run(
            'INSERT INTO config_version_scope (config_version_id, equipment_id) VALUES (?,?) ON CONFLICT DO NOTHING',
            [id, equipmentId],
          )
        }
        // 审计与草稿写入同一事务：审计失败 → 草稿回滚
        await new ConfigAuditRepository(tx).record({
          auditId: newId('audit'),
          at: now,
          operation: 'config.draft',
          targetKind: 'plant',
          targetId: 'plant',
          fromVersion: null,
          toVersion: input.config.configVersion,
          actor: actor.subject,
          result: 'success',
          errorCode: null,
          detail: {
            configVersionId: id,
            contentDigest,
            dataSource: validation.dataSource.mode,
            fieldVerified: validation.dataSource.fieldVerified,
            equipmentIds,
            baseActiveConfigVersionId: input.baseActiveConfigVersionId,
            issueCount: validation.issues.length,
            warningCount: validation.warnings.length,
          },
        })
        return { conflict: false as const, id }
      })
      if (outcome.conflict) {
        return fail('CONFIG_DRAFT_STALE_BASE', [
          {
            severity: 'error',
            code: 'CONFIG_DRAFT_STALE_BASE',
            message: `草稿基线已过期：当前生效版本为 ${outcome.activeId ?? '(无)'}，草稿基于 ${input.baseActiveConfigVersionId ?? '(无)'}；请重新加载后再保存`,
            path: 'baseActiveConfigVersionId',
          },
        ])
      }
      return {
        ok: true,
        code: null,
        issues: validation.issues,
        configVersionId: outcome.id,
        status: 'draft',
        contentDigest,
        identity,
        dataSource: validation.dataSource,
        warnings: validation.warnings,
        ...(validation.compiled ? { compiled: validation.compiled } : {}),
      }
    } catch (err) {
      return fail('CONFIG_AUDIT_FAILED', [{ severity: 'error', code: 'CONFIG_AUDIT_FAILED', message: `草稿写入失败（事务已回滚）：${String((err as Error)?.message ?? err)}` }])
    }
  }

  /* ---------------- 查询（按权限） ---------------- */

  async listVersions(
    db: SqlDatabase,
    input: { token: string; at: number; kind?: string; runtime?: TestGateRuntimeConfig },
  ): Promise<{ ok: boolean; code: ConfigWorkbenchErrorCode | null; issues: readonly ConfigIssue[]; versions: readonly ConfigVersionDto[] }> {
    const actorIn = (input as { actor?: AuthenticatedActor }).actor
    // Cookie 会话：认证与授权使用服务端可信 authAt（= actor.authenticatedAt）；Bearer 保持原 at
    const authAt = actorIn?.authenticatedAt ?? input.at
    const auth = await this.identity.resolveActorFor(db, { token: input.token, actor: actorIn, at: authAt, ...(input.runtime ? { runtime: input.runtime } : {}) })
    if (!auth.actor) return { ok: false, code: 'CONFIG_AUTH_FAILED', issues: auth.issues.map(toIssue), versions: [] }
    const kind = input.kind ?? 'plant'
    const rows = await db.all<Record<string, unknown>>(
      'SELECT config_version_id, kind, version, status, payload, issues, created_at_ms, activated_at_ms, note FROM config_version WHERE kind = ? ORDER BY created_at_ms DESC LIMIT 50',
      [kind],
    )
    const versions: ConfigVersionDto[] = []
    for (const row of rows) {
      const payload = parseJson<PlantConfig>(row.payload)
      if (payload === null) continue
      // 读取权限：需要配置涉及的每一台设备的 `fact.read`
      for (const entry of payload.equipment ?? []) {
        const decision = await this.identity.authorize(db, { actor: auth.actor, action: 'fact.read', equipmentId: entry.equipmentId, at: ((input as { actor?: AuthenticatedActor }).actor?.authenticatedAt ?? input.at) })
        if (!decision.ok) {
          return { ok: false, code: 'CONFIG_SCOPE_INSUFFICIENT', issues: decision.issues.map(toIssue), versions: [] }
        }
      }
      const digest = await this.digestOf(db, payload)
      const source = resolveDataSourceDeclaration({
        mode: payload.dataSource?.mode,
        fieldVerified: payload.dataSource?.fieldVerified,
        basis: payload.dataSource?.basis,
      })
      versions.push({
        configVersionId: String(row.config_version_id),
        kind: String(row.kind),
        version: String(row.version),
        status: String(row.status),
        createdAt: Number(row.created_at_ms),
        activatedAt: row.activated_at_ms === null ? null : Number(row.activated_at_ms),
        note: String(row.note ?? ''),
        issues: parseJson<ConfigIssue[]>(row.issues) ?? [],
        contentDigest: digest,
        dataSource: source.declaration,
      })
    }
    return { ok: true, code: null, issues: [], versions }
  }

  async getVersion(
    db: SqlDatabase,
    input: { token: string; at: number; configVersionId: string; runtime?: TestGateRuntimeConfig },
  ): Promise<{ ok: boolean; code: ConfigWorkbenchErrorCode | null; issues: readonly ConfigIssue[]; version: ConfigVersionDto | null }> {
    const actorIn = (input as { actor?: AuthenticatedActor }).actor
    // Cookie 会话：认证与授权使用服务端可信 authAt（= actor.authenticatedAt）；Bearer 保持原 at
    const authAt = actorIn?.authenticatedAt ?? input.at
    const auth = await this.identity.resolveActorFor(db, { token: input.token, actor: actorIn, at: authAt, ...(input.runtime ? { runtime: input.runtime } : {}) })
    if (!auth.actor) return { ok: false, code: 'CONFIG_AUTH_FAILED', issues: auth.issues.map(toIssue), version: null }
    const row = await db.get<Record<string, unknown>>(
      'SELECT config_version_id, kind, version, status, payload, issues, created_at_ms, activated_at_ms, note FROM config_version WHERE config_version_id = ?',
      [input.configVersionId],
    )
    if (!row) {
      return { ok: false, code: 'CONFIG_VERSION_NOT_FOUND', issues: [{ severity: 'error', code: 'CONFIG_VERSION_NOT_FOUND', message: `配置版本 ${input.configVersionId} 不存在` }], version: null }
    }
    const payload = parseJson<PlantConfig>(row.payload)
    if (payload === null) {
      return { ok: false, code: 'CONFIG_INVALID', issues: [{ severity: 'error', code: 'CONFIG_INVALID', message: '版本载荷不可解析' }], version: null }
    }
    for (const entry of payload.equipment ?? []) {
      const decision = await this.identity.authorize(db, { actor: auth.actor, action: 'fact.read', equipmentId: entry.equipmentId, at: ((input as { actor?: AuthenticatedActor }).actor?.authenticatedAt ?? input.at) })
      if (!decision.ok) return { ok: false, code: 'CONFIG_SCOPE_INSUFFICIENT', issues: decision.issues.map(toIssue), version: null }
    }
    const digest = await this.digestOf(db, payload)
    const source = resolveDataSourceDeclaration({
      mode: payload.dataSource?.mode,
      fieldVerified: payload.dataSource?.fieldVerified,
      basis: payload.dataSource?.basis,
    })
    return {
      ok: true,
      code: null,
      issues: [],
      version: {
        configVersionId: String(row.config_version_id),
        kind: String(row.kind),
        version: String(row.version),
        status: String(row.status),
        createdAt: Number(row.created_at_ms),
        activatedAt: row.activated_at_ms === null ? null : Number(row.activated_at_ms),
        note: String(row.note ?? ''),
        issues: parseJson<ConfigIssue[]>(row.issues) ?? [],
        contentDigest: digest,
        dataSource: source.declaration,
        payload,
      },
    }
  }

  /** 当前生效配置版本 ID（草稿基线用；只读） */
  async activeConfigVersionId(db: SqlDatabase): Promise<string | null> {
    const row = await db.get<{ config_version_id: string }>(
      "SELECT config_version_id FROM config_version WHERE kind = 'plant' AND status = 'active' ORDER BY activated_at_ms DESC LIMIT 1",
    )
    return row?.config_version_id ?? null
  }
}

/* ---------------- 辅助 ---------------- */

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

export type { EquipmentConfig }
