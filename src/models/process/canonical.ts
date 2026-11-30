/**
 * P007 · 规范化与摘要输入生成（确定性）
 *
 * 规则（P007 §5.3）：
 *  - 对象键稳定排序；数组默认保留顺序（顺序可能有业务含义，如 `sequence.conditions`）。
 *  - 明确声明为**集合**的字段使用稳定排序（`and`/`or` 的操作数、`metricDefinitionIds` 等）。
 *  - 拒绝 NaN / Infinity / 函数 / 循环引用 / 不可序列化值。
 *  - 摘要输入不包含 `contentDigest` 自身。
 *
 * 本模块不引入 Node 专用运行时；SHA-256 由调用方注入（见 `compiler.ts`）。
 */

import type {
  ConditionDefinition,
  EquipmentProcessAssignment,
  ProcessProfileVersion,
  RoleBinding,
  SignalCapability,
} from './schema'

export class CanonicalizationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CanonicalizationError'
  }
}

/** 声明为集合（顺序无语义）的数组字段名 */
const SET_ARRAY_KEYS = new Set([
  'metricDefinitionIds',
  'requiredEvidenceRoles',
  'requiredPhaseIds',
  'requiredActionIds',
  'optionalActionIds',
  'requiredRoles',
])

type CanonicalValue = string | number | boolean | null | CanonicalValue[] | { [key: string]: CanonicalValue }

function toCanonical(value: unknown, path: string, seen: WeakSet<object>): CanonicalValue {
  if (value === null) return null
  const type = typeof value
  if (type === 'string' || type === 'boolean') return value as string | boolean
  if (type === 'number') {
    const n = value as number
    if (!Number.isFinite(n)) throw new CanonicalizationError(`${path}: 不允许 NaN/Infinity`)
    // 规范化 -0，保证数值语义一致
    return Object.is(n, -0) ? 0 : n
  }
  if (type === 'undefined') throw new CanonicalizationError(`${path}: 不允许 undefined（请显式使用 null 或省略字段）`)
  if (type === 'function' || type === 'symbol' || type === 'bigint') {
    throw new CanonicalizationError(`${path}: 不允许 ${type}`)
  }

  if (Array.isArray(value)) {
    if (seen.has(value)) throw new CanonicalizationError(`${path}: 检测到循环引用`)
    seen.add(value)
    const out = value.map((item, index) => toCanonical(item, `${path}[${index}]`, seen))
    seen.delete(value)
    return out
  }

  const obj = value as Record<string, unknown>
  if (seen.has(obj)) throw new CanonicalizationError(`${path}: 检测到循环引用`)
  seen.add(obj)
  const result: { [key: string]: CanonicalValue } = {}
  for (const key of Object.keys(obj).sort()) {
    const raw = obj[key]
    if (raw === undefined) continue // 省略等价于不存在，避免键顺序/写法差异影响摘要
    // F04：集合语义数组在任意嵌套层级都排序（`sequence.conditions` 不在此集合，保持顺序）
    const child = SET_ARRAY_KEYS.has(key) ? sortSet(raw) : raw
    result[key] = toCanonical(child, `${path}.${key}`, seen)
  }
  seen.delete(obj)
  return result
}

/** 稳定序列化：对象键排序、集合字段排序、顺序字段保留 */
export function canonicalStringify(value: unknown, path = '$'): string {
  return JSON.stringify(toCanonical(value, path, new WeakSet()))
}

function sortSet(value: unknown): unknown {
  if (!Array.isArray(value)) return value
  return [...(value as unknown[])].map(String).sort()
}

/**
 * 单个条件的规范化视图：
 * - `and` / `or` 的操作数视为集合 → 排序；
 * - `sequence` 的操作数视为有序列表 → 保留；
 * - 其余数组字段按 SET_ARRAY_KEYS 规则处理。
 */
function canonicalizeCondition(condition: ConditionDefinition): CanonicalValue {
  const asRecord: Record<string, unknown> = { ...condition }
  const args = condition.arguments as unknown as Record<string, unknown>
  const normalizedArgs: Record<string, unknown> = { ...args }
  if (condition.type === 'and' || condition.type === 'or') {
    normalizedArgs.conditions = sortSet(args.conditions)
  }
  asRecord.arguments = normalizedArgs
  return toCanonical(asRecord, `$.conditions.${condition.conditionId}`, new WeakSet())
}

function canonicalizeDefinitions<T extends object>(
  list: readonly T[],
  path: string,
  idOf: (entry: T) => string,
): CanonicalValue {
  // F04：定义数组按稳定 ID 排序（声明顺序不属于业务语义）
  return [...list]
    .sort((a, b) => {
      const ia = idOf(a)
      const ib = idOf(b)
      return ia < ib ? -1 : ia > ib ? 1 : 0
    })
    .map((entry, index) => {
      const record: Record<string, unknown> = { ...(entry as Record<string, unknown>) }
      for (const key of Object.keys(record)) {
        if (SET_ARRAY_KEYS.has(key)) record[key] = sortSet(record[key])
      }
      return toCanonical(record, `${path}[${index}]`, new WeakSet())
    })
}

export interface CanonicalInputs {
  /** F02/F04：目标设备身份参与摘要（同一 Profile 在不同设备上摘要不同） */
  equipmentId: string
  profile: ProcessProfileVersion
  roleBindings: readonly RoleBinding[]
  signalCapabilities: readonly SignalCapability[]
  effectiveTimeline: readonly EquipmentProcessAssignment[]
}

/**
 * 生成摘要输入（规范化 JSON 字符串）。
 * 范围：Profile 内容 + 已解析角色绑定 + 所需信号能力 + 生效时间配置；
 * 排除 `contentDigest` 自身。
 */
export function buildDigestInput(inputs: CanonicalInputs): string {
  const { equipmentId, profile, roleBindings, signalCapabilities, effectiveTimeline } = inputs
  const { contentDigest: _ignored, ...profileRest } = profile as unknown as Record<string, unknown>
  void _ignored

  const payload: CanonicalValue = {
    equipmentId,
    profile: {
      ...toCanonical({}, '$', new WeakSet()) as Record<string, CanonicalValue>,
      ...(toCanonical(profileRest, '$.profile', new WeakSet()) as Record<string, CanonicalValue>),
      roles: canonicalizeDefinitions(profile.roles, '$.profile.roles', (role) => role.roleKey),
      conditions: [...profile.conditions]
        .sort((a, b) => (a.conditionId < b.conditionId ? -1 : a.conditionId > b.conditionId ? 1 : 0))
        .map(canonicalizeCondition),
      phases: canonicalizeDefinitions(profile.phases, '$.profile.phases', (phase) => phase.phaseId),
      actions: canonicalizeDefinitions(profile.actions, '$.profile.actions', (action) => action.actionId),
      cycles: canonicalizeDefinitions(profile.cycles, '$.profile.cycles', (cycle) => cycle.cycleId),
      operatingStates: canonicalizeDefinitions(
        profile.operatingStates,
        '$.profile.operatingStates',
        (state) => state.stateKey,
      ),
      metricReferences: canonicalizeDefinitions(
        profile.metricReferences ?? [],
        '$.profile.metricReferences',
        (metric) => metric.metricId,
      ),
    },
    roleBindings: [...roleBindings]
      .map((binding) => ({
        bindingId: binding.bindingId,
        equipmentId: binding.equipmentId,
        profileVersionId: binding.profileVersionId,
        roleKey: binding.roleKey,
        pointId: binding.pointId,
      }))
      .sort((a, b) => (a.bindingId < b.bindingId ? -1 : a.bindingId > b.bindingId ? 1 : 0))
      .map((binding, index) => toCanonical(binding, `$.roleBindings[${index}]`, new WeakSet())),
    signalCapabilities: [...signalCapabilities]
      .map((capability) => ({
        pointId: capability.pointId,
        equipmentId: capability.equipmentId,
        signalType: capability.signalType,
        unit: capability.unit ?? null,
        sampleMode: capability.sampleMode ?? null,
        calibrated: capability.calibrated ?? null,
      }))
      .sort((a, b) => (a.pointId < b.pointId ? -1 : a.pointId > b.pointId ? 1 : 0))
      .map((capability, index) => toCanonical(capability, `$.signalCapabilities[${index}]`, new WeakSet())),
    effectiveTimeline: [...effectiveTimeline]
      .sort((a, b) =>
        a.equipmentId === b.equipmentId
          ? a.effectiveFrom - b.effectiveFrom
          : a.equipmentId < b.equipmentId
            ? -1
            : 1,
      )
      .map((assignment, index) => {
        const record: Record<string, unknown> = {
          assignmentId: assignment.assignmentId,
          equipmentId: assignment.equipmentId,
          profileVersionId: assignment.profileVersionId,
          effectiveFrom: assignment.effectiveFrom,
          effectiveTo: assignment.effectiveTo,
        }
        return toCanonical(record, `$.effectiveTimeline[${index}]`, new WeakSet())
      }),
  }

  return canonicalStringify(payload, '$')
}

/** 规范化字节（UTF-8），供注入的 SHA-256 能力使用 */
export function digestInputBytes(inputs: CanonicalInputs): Uint8Array {
  return new TextEncoder().encode(buildDigestInput(inputs))
}

/** 摘要能力注入契约（共享模块不直接依赖 node:crypto） */
export interface DigestProvider {
  /** 返回小写十六进制 SHA-256 */
  sha256Hex(bytes: Uint8Array): string
}
