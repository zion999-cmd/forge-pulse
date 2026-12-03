/**
 * P011 W4 · 外部集成 Adapter 契约（v1，来源中立）
 *
 * 设计原则：
 *  - **一套契约覆盖 MES / QMS / ERPNext**：来源差异只体现在 `SOURCE_PROFILES` 的字段映射、单位与时间转换，
 *    不分别实现三套业务逻辑；
 *  - 外部身份 = `(source, externalId, externalVersion)`，幂等身份 = 由三者派生的稳定键；
 *  - 时间一律要求**显式** epoch 毫秒（或带单位的 ISO 字符串，由契约显式转换），禁止服务端读系统时间充当业务时间；
 *  - 单位显式声明（`unit`），仅允许契约内的受控集合，避免"秒当毫秒"之类的静默错位；
 *  - 内容摘要 = 规范化 JSON 的 SHA-256（用于同键异内容检测与对账）。
 *
 * **禁止**：Adapter 直接写 `business_fact`、直接改正式产量或质量计数、自动确认。
 */

import { createHash } from 'node:crypto'
import { canonicalStringify } from '../../../src/models/process/canonical'
import type { FactKind } from '../../../src/models/operations'
import type { BusinessFactEnvelope } from '../../../src/models/operations'

export const ADAPTER_CONTRACT_VERSION = 'external-adapter@1'

/** 允许外部来源提交的事实类型（`production.count` 永不开放：正式产量必须经 B6 周期确认） */
export const INTEGRATION_KINDS: readonly FactKind[] = [
  'production.context',
  'quality.count',
  'planned.stop',
  'operating.state',
  'shift.occurrence',
  'ideal.cycle',
]

export type IntegrationSourceId = 'mes' | 'qms' | 'erpnext'

/** 来源画像：版本化的字段映射与受控单位/时间转换（不是新的业务逻辑） */
export interface SourceProfile {
  source: IntegrationSourceId
  adapterVersion: string
  /** 外部业务类型 → 内部 FactKind */
  kindMap: Readonly<Record<string, FactKind>>
  /** 外部时间字段 → 单位；仅允许 'epoch_ms' | 'iso8601' */
  timeFormat: 'epoch_ms' | 'iso8601'
  /** 允许的数量单位（受控集合；缺失即拒绝，不做猜测） */
  unitMap: Readonly<Record<string, number>>
  /** 外部载荷 → 内部 payload 的字段映射（必需字段缺失即拒绝） */
  fieldMap: Readonly<Record<string, string>>
}

export const SOURCE_PROFILES: Readonly<Record<IntegrationSourceId, SourceProfile>> = {
  mes: {
    source: 'mes',
    adapterVersion: 'mes-adapter@1',
    kindMap: { work_order: 'production.context', planned_downtime: 'planned.stop' },
    timeFormat: 'iso8601',
    unitMap: { hour: 3_600_000, minute: 60_000 },
    fieldMap: { workOrderId: 'workOrderId', productId: 'productId', plannedQuantity: 'plannedQuantity' },
  },
  qms: {
    source: 'qms',
    adapterVersion: 'qms-adapter@1',
    kindMap: { inspection_lot: 'quality.count' },
    timeFormat: 'epoch_ms',
    unitMap: { piece: 1 },
    fieldMap: { good: 'good', scrap: 'scrap', rework: 'rework', total: 'total' },
  },
  erpnext: {
    source: 'erpnext',
    adapterVersion: 'erpnext-adapter@1',
    kindMap: { work_order: 'production.context', quality_inspection: 'quality.count' },
    timeFormat: 'iso8601',
    unitMap: { hour: 3_600_000, piece: 1 },
    fieldMap: { name: 'workOrderId', item_code: 'productId', qty: 'plannedQuantity', good: 'good', scrap: 'scrap', rework: 'rework' },
  },
}

export interface ExternalRecordInput {
  /** 外部系统记录 ID（幂等身份的一部分） */
  externalId: string
  /** 外部业务类型（由来源画像映射到内部 FactKind） */
  externalKind: string
  /** 外部版本（同一 ID 的更正必须递增版本） */
  externalVersion: string
  /** 外部设备标识（映射到内部 equipmentId 由调用方显式给出） */
  equipmentId: string
  effectiveFrom: string | number
  effectiveTo?: string | number | null
  /** 受控单位（来源画像内）；用于时间/数量单位换算校验 */
  unit?: string
  payload: Record<string, unknown>
  /** 可选：外部记录当前状态（仅用于对账分类，不参与事实写入） */
  state?: string | null
}

export interface NormalizedRecord {
  source: IntegrationSourceId
  adapterVersion: string
  externalId: string
  externalKind: string
  externalVersion: string
  equipmentId: string
  kind: FactKind
  effectiveFrom: number
  effectiveTo: number | null
  payload: Record<string, unknown>
  sourceRef: string
  idempotencyKey: string
  contentDigest: string
  evidenceRefs: readonly string[]
  rawState: string | null
}

export type ContractIssue = { code: string; path: string; message: string }

export const CONTRACT_ERRORS = {
  UNKNOWN_SOURCE: 'INTEGRATION_SOURCE_UNKNOWN',
  SOURCE_DISABLED: 'INTEGRATION_SOURCE_DISABLED',
  FIELD_INVALID: 'INTEGRATION_FIELD_INVALID',
  KIND_UNSUPPORTED: 'INTEGRATION_KIND_UNSUPPORTED',
  KIND_NOT_IMPORTABLE: 'INTEGRATION_KIND_NOT_IMPORTABLE',
  TIME_INVALID: 'INTEGRATION_TIME_INVALID',
  UNIT_INVALID: 'INTEGRATION_UNIT_INVALID',
  CONTENT_IDENTITY_CONFLICT: 'INTEGRATION_IDENTITY_CONFLICT',
  CONTENT_DIGEST_MISMATCH: 'INTEGRATION_CONTENT_MISMATCH',
} as const

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

/** 幂等身份（跨来源唯一；不含业务内容，因此"同键异内容"可被识别为冲突） */
export function identityKeyOf(input: { source: string; externalId: string; externalVersion: string }): string {
  return `ext:${input.source}:${input.externalId}@${input.externalVersion}`
}

export function sourceRefOf(input: { source: string; externalId: string; externalVersion: string }): string {
  return identityKeyOf(input)
}

function parseTime(input: string | number | undefined, format: 'epoch_ms' | 'iso8601', path: string, issues: ContractIssue[]): number | null {
  if (input === undefined || input === null || input === '') {
    issues.push({ code: CONTRACT_ERRORS.TIME_INVALID, path, message: '必须提供显式业务时间（禁止服务端以系统时间代替）' })
    return null
  }
  if (format === 'epoch_ms') {
    const value = typeof input === 'number' ? input : Number(input)
    if (!Number.isFinite(value)) {
      issues.push({ code: CONTRACT_ERRORS.TIME_INVALID, path, message: `epoch_ms 时间必须是有限数值（收到 ${String(input)}）` })
      return null
    }
    return Math.round(value)
  }
  const value = typeof input === 'string' ? Date.parse(input) : input
  if (!Number.isFinite(value)) {
    issues.push({ code: CONTRACT_ERRORS.TIME_INVALID, path, message: `ISO-8601 时间无法解析（收到 ${String(input)}）` })
    return null
  }
  return Math.round(value as number)
}

/** 受控单位换算（只允许 profile.unitMap 中的单位；缺失单位则要求原始值已是基本单位） */
function applyUnit(value: unknown, unit: string | undefined, profile: SourceProfile, path: string, issues: ContractIssue[]): number | null {
  const numeric = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(numeric)) {
    issues.push({ code: CONTRACT_ERRORS.FIELD_INVALID, path, message: `数量必须是有限数值（收到 ${String(value)}）` })
    return null
  }
  if (unit === undefined) return numeric
  const factor = profile.unitMap[unit]
  if (factor === undefined) {
    issues.push({
      code: CONTRACT_ERRORS.UNIT_INVALID,
      path,
      message: `单位 ${unit} 不在来源 ${profile.source} 的受控单位集合内（${Object.keys(profile.unitMap).join(', ')}）`,
    })
    return null
  }
  return numeric * factor
}

/**
 * 契约校验 + 归一化（纯函数，无 I/O、无时钟）：
 * 返回 `{ ok:true, record }` 或 `{ ok:false, issues }`；任何错误都不产生副作用。
 */
export function normalizeExternalRecord(
  source: string,
  input: ExternalRecordInput,
): { ok: true; record: NormalizedRecord } | { ok: false; issues: readonly ContractIssue[] } {
  const profile = (SOURCE_PROFILES as Record<string, SourceProfile | undefined>)[source]
  const issues: ContractIssue[] = []
  if (!profile) {
    return { ok: false, issues: [{ code: CONTRACT_ERRORS.UNKNOWN_SOURCE, path: 'source', message: `未知来源 ${source}` }] }
  }
  const externalId = typeof input.externalId === 'string' ? input.externalId.trim() : ''
  if (externalId.length === 0) issues.push({ code: CONTRACT_ERRORS.FIELD_INVALID, path: 'externalId', message: 'externalId 必须是非空字符串' })
  const externalVersion = typeof input.externalVersion === 'string' ? input.externalVersion.trim() : ''
  if (externalVersion.length === 0) {
    issues.push({ code: CONTRACT_ERRORS.FIELD_INVALID, path: 'externalVersion', message: 'externalVersion 必须是非空字符串' })
  }
  const equipmentId = typeof input.equipmentId === 'string' ? input.equipmentId.trim() : ''
  if (equipmentId.length === 0) issues.push({ code: CONTRACT_ERRORS.FIELD_INVALID, path: 'equipmentId', message: 'equipmentId 必须是非空字符串' })

  const kind = profile.kindMap[input.externalKind]
  if (kind === undefined) {
    issues.push({
      code: CONTRACT_ERRORS.KIND_UNSUPPORTED,
      path: 'externalKind',
      message: `来源 ${profile.source} 不支持外部类型 ${input.externalKind}（支持：${Object.keys(profile.kindMap).join(', ')}）`,
    })
  } else if (!INTEGRATION_KINDS.includes(kind)) {
    issues.push({ code: CONTRACT_ERRORS.KIND_NOT_IMPORTABLE, path: 'externalKind', message: `类型 ${kind} 不允许经集成入口导入` })
  }

  const effectiveFrom = parseTime(input.effectiveFrom, profile.timeFormat, 'effectiveFrom', issues)
  const effectiveTo = input.effectiveTo === undefined || input.effectiveTo === null
    ? null
    : parseTime(input.effectiveTo, profile.timeFormat, 'effectiveTo', issues)
  if (effectiveFrom !== null && effectiveTo !== null && effectiveTo <= effectiveFrom) {
    issues.push({ code: CONTRACT_ERRORS.TIME_INVALID, path: 'effectiveTo', message: 'effectiveTo 必须晚于 effectiveFrom（半开区间）' })
  }

  const payload: Record<string, unknown> = {}
  for (const [externalField, internalField] of Object.entries(profile.fieldMap)) {
    if (!(externalField in input.payload)) continue
    payload[internalField] = input.payload[externalField]
  }
  if (kind === 'quality.count') {
    for (const field of ['good', 'scrap', 'rework']) {
      if (!(field in payload)) {
        issues.push({ code: CONTRACT_ERRORS.FIELD_INVALID, path: `payload.${field}`, message: `quality.count 缺少必需字段 ${field}` })
        continue
      }
      const converted = applyUnit(payload[field], input.unit, profile, `payload.${field}`, issues)
      if (converted !== null) payload[field] = converted
    }
    if (payload.total !== undefined) {
      const converted = applyUnit(payload.total, input.unit, profile, 'payload.total', issues)
      if (converted !== null) payload.total = converted
    }
  } else if (kind === 'production.context') {
    for (const field of ['workOrderId', 'productId']) {
      if (typeof payload[field] !== 'string' || String(payload[field]).trim().length === 0) {
        issues.push({ code: CONTRACT_ERRORS.FIELD_INVALID, path: `payload.${field}`, message: `production.context 缺少必需字段 ${field}` })
      }
    }
    if (payload.plannedQuantity !== undefined) {
      const converted = applyUnit(payload.plannedQuantity, input.unit, profile, 'payload.plannedQuantity', issues)
      if (converted !== null) payload.plannedQuantity = converted
    }
  }

  // `production.count` 永不开放（无论来源画像如何配置）
  if (kind === 'production.count') {
    issues.push({ code: CONTRACT_ERRORS.KIND_NOT_IMPORTABLE, path: 'externalKind', message: '正式产量必须经 B6 周期确认，集成入口不得导入' })
  }

  if (issues.length > 0) return { ok: false, issues }

  const identity = identityKeyOf({ source: profile.source, externalId, externalVersion })
  const evidenceRefs = [
    `${ADAPTER_CONTRACT_VERSION}/${profile.adapterVersion}`,
    identity,
  ]
  const contentForDigest = {
    contract: ADAPTER_CONTRACT_VERSION,
    adapterVersion: profile.adapterVersion,
    source: profile.source,
    externalId,
    externalVersion,
    equipmentId,
    kind,
    effectiveFrom,
    effectiveTo,
    payload,
  }
  return {
    ok: true,
    record: {
      source: profile.source,
      adapterVersion: profile.adapterVersion,
      externalId,
      externalKind: input.externalKind,
      externalVersion,
      equipmentId,
      kind: kind as FactKind,
      effectiveFrom: effectiveFrom as number,
      effectiveTo: effectiveTo ?? null,
      payload,
      sourceRef: sourceRefOf({ source: profile.source, externalId, externalVersion }),
      idempotencyKey: identity,
      contentDigest: sha256Hex(canonicalStringify(contentForDigest)),
      evidenceRefs,
      rawState: typeof input.state === 'string' ? input.state : null,
    },
  }
}

/**
 * 外部内容摘要（与导入**同一口径**）：只有字段齐备时才可计算，
 * 否则返回错误 → 对账侧分类为 `UNCOMPARABLE`（绝不把"不可比较"误判成"内容不一致"）。
 */
export function externalContentDigestOf(
  source: string,
  input: {
    externalId: string
    externalVersion: string
    externalKind?: string
    equipmentId?: string
    effectiveFrom?: string | number
    effectiveTo?: string | number | null
    unit?: string
    payload?: Record<string, unknown>
  },
): { ok: true; digest: string } | { ok: false; code: string; message: string } {
  if (input.externalKind === undefined || input.equipmentId === undefined || input.effectiveFrom === undefined || input.payload === undefined) {
    return {
      ok: false,
      code: 'INTEGRATION_DIGEST_UNCOMPARABLE',
      message: '缺少可比较字段（externalKind/equipmentId/effectiveFrom/payload）：无法按 Adapter 口径计算摘要',
    }
  }
  const normalized = normalizeExternalRecord(source, {
    externalId: input.externalId,
    externalVersion: input.externalVersion,
    externalKind: input.externalKind,
    equipmentId: input.equipmentId,
    effectiveFrom: input.effectiveFrom,
    effectiveTo: input.effectiveTo ?? null,
    ...(input.unit === undefined ? {} : { unit: input.unit }),
    payload: input.payload,
  })
  if (!normalized.ok) {
    return {
      ok: false,
      code: normalized.issues[0]?.code ?? 'INTEGRATION_DIGEST_UNCOMPARABLE',
      message: normalized.issues[0]?.message ?? '内容无法归一化',
    }
  }
  return { ok: true, digest: normalized.record.contentDigest }
}

/** 校验客户端声明的摘要：格式（64 hex）与契约版本必须一致 */
export function validateProvidedDigest(
  digest: string,
  contract?: string,
): { ok: true } | { ok: false; code: string; message: string } {
  if (!/^[0-9a-f]{64}$/i.test(digest)) {
    return {
      ok: false,
      code: 'INTEGRATION_DIGEST_INVALID',
      message: `contentDigest 必须是 64 位十六进制 SHA-256（收到 ${String(digest).slice(0, 16)}…）`,
    }
  }
  if (contract !== undefined && contract !== ADAPTER_CONTRACT_VERSION) {
    return {
      ok: false,
      code: 'INTEGRATION_DIGEST_CONTRACT_UNSUPPORTED',
      message: `不支持的摘要契约 ${contract}（当前支持 ${ADAPTER_CONTRACT_VERSION}）`,
    }
  }
  return { ok: true }
}

/** 事实来源枚举（B2 契约） */
export function factSourceOf(source: IntegrationSourceId): BusinessFactEnvelope['source'] {
  return source === 'qms' ? 'QMS' : source === 'erpnext' ? 'OTHER_SYSTEM' : 'MES'
}
