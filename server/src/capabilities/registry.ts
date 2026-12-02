/**
 * P010 W6 · Capability Registry（AI-Ready 只读能力目录）
 *
 * 设计依据：P010 §8.3（四项只读能力）、B7 能力目录（`BUSINESS_CAPABILITIES`）、W5-C 可信评价服务。
 *
 * 定位：在**不重复建立能力目录**的前提下，把已有业务能力登记为**可发现、可校验、可授权、可审计**的
 * 只读能力（`effect` 恒为 `READ_ONLY`）。本模块只描述"能力是什么"，不实现业务规则。
 *
 * 硬约束：
 *  - **只允许 `READ_ONLY`**：任何 `MUTATION` / `EXTERNAL_ACTION` 的注册**直接抛错**（注册期拒绝）；
 *  - 输入/输出 Schema 显式声明（轻量 JSON-Schema 子集，由 `validateAgainstSchema()` 执行）；
 *  - 权限与设备作用域显式声明（B3 动作 + object scope = 设备）；
 *  - 审计与证据策略显式声明（调用审计与业务执行分离，见 gateway）。
 */

import type { BusinessAction } from '../business/identity'

/* ------------------------------------------------------------------ */
/* 轻量 Schema（JSON-Schema 子集，足够表达本阶段只读能力）             */
/* ------------------------------------------------------------------ */

export type SchemaType = 'object' | 'string' | 'number' | 'integer' | 'boolean' | 'array'

export interface PropertySchema {
  type: SchemaType
  description: string
  /** 数值下界（含） */
  minimum?: number
  /** 数值上界（含） */
  maximum?: number
  /** 字符串非空 */
  minLength?: number
  /** 枚举（字符串） */
  enum?: readonly string[]
  /** 数组元素 Schema */
  items?: PropertySchema
  /** 对象字段 Schema */
  properties?: Readonly<Record<string, PropertySchema>>
  /** 对象必填字段 */
  required?: readonly string[]
  /** 数组长度上限 */
  maxItems?: number
}

export interface InputSchema extends PropertySchema {
  type: 'object'
  properties: Readonly<Record<string, PropertySchema>>
  required: readonly string[]
}

export interface OutputFieldSpec {
  field: string
  type: string
  description: string
}

export interface OutputSchema {
  /** 结果信封固定字段（所有能力一致） */
  envelope: readonly OutputFieldSpec[]
  /** 各能力的业务数据字段 */
  data: readonly OutputFieldSpec[]
}

/** 能力效果：本阶段**只允许** READ_ONLY */
export type CapabilityEffect = 'READ_ONLY' | 'MUTATION' | 'EXTERNAL_ACTION'

export interface CapabilityAuditPolicy {
  /** 调用成功审计操作名（独立事务，失败不影响结果） */
  successOperation: string
  /** 调用失败审计操作名（独立事务，失败仅降级） */
  failureOperation: string
  /** 记录的关键字段（脱敏后入库） */
  detailKeys: readonly string[]
}

export interface CapabilityEvidencePolicy {
  /** 必须随结果返回的证据引用类型 */
  kinds: readonly ('fact' | 'policy' | 'authority' | 'gap' | 'version')[]
  /** 证据引用必须包含的字段 */
  fields: readonly string[]
}

export interface CapabilityDefinition {
  /** 稳定 ID（`forgepulse.<domain>.<action>`） */
  id: string
  /** 能力契约版本 */
  version: string
  title: string
  description: string
  effect: CapabilityEffect
  permission: { action: BusinessAction; scope: 'EQUIPMENT' }
  inputSchema: InputSchema
  outputSchema: OutputSchema
  audit: CapabilityAuditPolicy
  evidence: CapabilityEvidencePolicy
  /** 实现的业务服务入口（仅描述，不在此调用） */
  service: string
}

/* ------------------------------------------------------------------ */
/* Schema 校验                                                        */
/* ------------------------------------------------------------------ */

export interface SchemaIssue {
  code: 'SCHEMA_TYPE' | 'SCHEMA_REQUIRED' | 'SCHEMA_RANGE' | 'SCHEMA_ENUM' | 'SCHEMA_UNKNOWN_FIELD' | 'SCHEMA_LENGTH'
  path: string
  message: string
}

export type SchemaValidation = { ok: true; value: Record<string, unknown> } | { ok: false; issues: readonly SchemaIssue[] }

const typeOf = (value: unknown): SchemaType | 'null' => {
  if (value === null || value === undefined) return 'null'
  if (Array.isArray(value)) return 'array'
  if (typeof value === 'number') return Number.isInteger(value as number) ? 'integer' : 'number'
  if (typeof value === 'object') return 'object'
  return typeof value as SchemaType
}

function validateValue(value: unknown, schema: PropertySchema, path: string, issues: SchemaIssue[]): void {
  const actual = typeOf(value)
  const expected = schema.type
  // integer 接受 number 且为整数；number 接受 integer
  const typeOk =
    actual === expected || (expected === 'number' && actual === 'integer') || (expected === 'integer' && actual === 'number')
  if (!typeOk) {
    issues.push({ code: 'SCHEMA_TYPE', path, message: `${path} 期望 ${expected}，实际 ${actual}` })
    return
  }
  if (expected === 'string') {
    const text = value as string
    if (schema.minLength !== undefined && text.length < schema.minLength) {
      issues.push({ code: 'SCHEMA_LENGTH', path, message: `${path} 长度必须 ≥ ${schema.minLength}` })
    }
    if (schema.enum !== undefined && !schema.enum.includes(text)) {
      issues.push({ code: 'SCHEMA_ENUM', path, message: `${path} 必须是 ${schema.enum.join('/')} 之一` })
    }
    return
  }
  if (expected === 'number' || expected === 'integer') {
    const num = value as number
    if (!Number.isFinite(num)) {
      issues.push({ code: 'SCHEMA_TYPE', path, message: `${path} 必须是有限数值` })
      return
    }
    if (schema.minimum !== undefined && num < schema.minimum) {
      issues.push({ code: 'SCHEMA_RANGE', path, message: `${path} 必须 ≥ ${schema.minimum}` })
    }
    if (schema.maximum !== undefined && num > schema.maximum) {
      issues.push({ code: 'SCHEMA_RANGE', path, message: `${path} 必须 ≤ ${schema.maximum}` })
    }
    return
  }
  if (expected === 'array') {
    const list = value as unknown[]
    if (schema.maxItems !== undefined && list.length > schema.maxItems) {
      issues.push({ code: 'SCHEMA_LENGTH', path, message: `${path} 最多 ${schema.maxItems} 项` })
    }
    if (schema.items) {
      list.forEach((item, index) => validateValue(item, schema.items as PropertySchema, `${path}[${index}]`, issues))
    }
    return
  }
  if (expected === 'object') {
    const object = value as Record<string, unknown>
    // 未知字段一律拒绝（避免调用方以为传了生效的参数）
    const allowed = new Set(Object.keys(schema.properties ?? {}))
    for (const key of Object.keys(object)) {
      if (!allowed.has(key)) {
        issues.push({ code: 'SCHEMA_UNKNOWN_FIELD', path: `${path}.${key}`, message: `未知字段 ${key}（能力不接受该参数）` })
      }
    }
    for (const key of schema.required ?? []) {
      if (object[key] === undefined || object[key] === null) {
        issues.push({ code: 'SCHEMA_REQUIRED', path: `${path}.${key}`, message: `缺少必填字段 ${key}` })
      }
    }
    for (const [key, spec] of Object.entries(schema.properties ?? {})) {
      if (object[key] === undefined || object[key] === null) continue
      validateValue(object[key], spec, `${path}.${key}`, issues)
    }
  }
}

/** 校验调用输入（未知字段拒绝、必填校验、类型/范围/枚举） */
export function validateAgainstSchema(input: unknown, schema: InputSchema): SchemaValidation {
  if (typeOf(input) !== 'object') {
    return { ok: false, issues: [{ code: 'SCHEMA_TYPE', path: '$', message: '输入必须是 JSON 对象' }] }
  }
  const issues: SchemaIssue[] = []
  validateValue(input, schema, '$', issues)
  // 跨字段语义（Schema 子集无法表达）：窗口必须满足 to > from（半开区间）
  const window = (input as Record<string, unknown>).window as { from?: number; to?: number } | undefined
  if (window !== undefined && issues.every((issue) => !issue.path.startsWith('$.window'))) {
    const from = Number(window.from)
    const to = Number(window.to)
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) {
      issues.push({ code: 'SCHEMA_RANGE', path: '$.window', message: 'window 必须满足 to > from（半开区间 [from, to)）' })
    }
  }
  return issues.length > 0 ? { ok: false, issues } : { ok: true, value: input as Record<string, unknown> }
}

/* ------------------------------------------------------------------ */
/* Registry                                                           */
/* ------------------------------------------------------------------ */

export const CAPABILITY_EFFECT = {
  readOnly: 'READ_ONLY',
  mutation: 'MUTATION',
  externalAction: 'EXTERNAL_ACTION',
} as const

/** 结果信封字段（所有能力一致，便于 Dashboard/Copilot 统一渲染） */
const ENVELOPE_FIELDS: readonly OutputFieldSpec[] = [
  { field: 'capabilityId', type: 'string', description: '能力 ID' },
  { field: 'capabilityVersion', type: 'string', description: '能力契约版本' },
  { field: 'effect', type: 'READ_ONLY', description: '能力效果（本阶段恒为 READ_ONLY）' },
  { field: 'data', type: 'object', description: '业务数据（各能力自有 Schema）' },
  { field: 'readiness', type: 'READY|ESTIMATED|INSUFFICIENT_DATA|INVALID', description: '四态 readiness' },
  { field: 'reasonCodes', type: 'string[]', description: '稳定原因码（禁止自由文本代替）' },
  { field: 'reasons', type: 'string[]', description: '人可读原因（与 reasonCodes 一一对应）' },
  { field: 'evidenceRefs', type: 'string[]', description: '证据引用（factId@rN / policy@version / authority / gap）' },
  { field: 'definitionVersion', type: 'string', description: '业务定义版本（如 oee-formula@1 / process-engine 版本）' },
  { field: 'correlation', type: 'object', description: '关联标识 {requestId, traceId}' },
  { field: 'audit', type: 'object', description: '调用审计状态 {operation, auditId, auditDegraded}' },
]

const diagnostic = (scope: 'read' | 'write') =>
  scope === 'read'
    ? { action: 'fact.read' as BusinessAction, scope: 'EQUIPMENT' as const }
    : { action: 'metric.persist' as BusinessAction, scope: 'EQUIPMENT' as const }

/* ---------------- 四项只读能力 ---------------- */

const EQUIPMENT_STATUS: CapabilityDefinition = {
  id: 'forgepulse.equipment.status.get',
  version: '1.0.0',
  title: '设备运行状态',
  description: '按设备与半开窗口返回运行状态区间（含冲突/不可验证区间与事实证据），复用 B5 运营视图服务。',
  effect: 'READ_ONLY',
  permission: diagnostic('read'),
  inputSchema: {
    type: 'object',
    description: '设备 + 窗口',
    properties: {
      equipmentId: { type: 'string', description: '设备 ID', minLength: 1 },
      window: {
        type: 'object',
        description: '半开窗口 [from, to)',
        required: ['from', 'to'],
        properties: {
          from: { type: 'integer', description: '窗口起点（epoch ms）', minimum: 0 },
          to: { type: 'integer', description: '窗口终点（epoch ms）', minimum: 1 },
        },
      },
      at: { type: 'integer', description: '授权/查询时刻（epoch ms）', minimum: 0 },
    },
    required: ['equipmentId', 'window', 'at'],
  },
  outputSchema: {
    envelope: ENVELOPE_FIELDS,
    data: [
      { field: 'status', type: 'AVAILABLE|NO_FACTS|INSUFFICIENT|CONFLICT|INTEGRITY_FAILED', description: '视图状态' },
      { field: 'intervals', type: 'array', description: '状态区间（含 completeness/evaluation/factIds）' },
      { field: 'verifiedRunningMs', type: 'number', description: '仅可验证 RUNNING 时长' },
      { field: 'unverifiedIntervals', type: 'array', description: '不可验证区间' },
      { field: 'facts', type: 'array', description: '事实引用（factId/revision/contentDigest）' },
      { field: 'excluded', type: 'array', description: '未采纳事实及原因' },
    ],
  },
  audit: {
    successOperation: 'capability.equipment.status.get',
    failureOperation: 'capability.equipment.status.get_failed',
    detailKeys: ['equipmentId', 'window', 'status', 'intervalCount'],
  },
  evidence: { kinds: ['fact', 'version'], fields: ['factId', 'revision', 'contentDigest'] },
  service: 'BusinessOperationsViewService.operatingState',
}

const PROCESS_CYCLES: CapabilityDefinition = {
  id: 'forgepulse.process.cycles.query',
  version: '1.0.0',
  title: '工艺周期查询',
  description: '按 P009 权威（PROCESS / LEGACY）读取设备周期，尊重权威切换与设备作用域。',
  effect: 'READ_ONLY',
  permission: diagnostic('read'),
  inputSchema: {
    type: 'object',
    description: '设备 + 窗口 + 权威判定时刻',
    properties: {
      equipmentId: { type: 'string', description: '设备 ID', minLength: 1 },
      window: {
        type: 'object',
        description: '半开窗口 [from, to)',
        required: ['from', 'to'],
        properties: {
          from: { type: 'integer', description: '窗口起点（epoch ms）', minimum: 0 },
          to: { type: 'integer', description: '窗口终点（epoch ms）', minimum: 1 },
        },
      },
      at: { type: 'integer', description: '权威判定时刻（epoch ms；不得默认当前时间）', minimum: 0 },
      limit: { type: 'integer', description: '最多返回条数（1..500）', minimum: 1, maximum: 500 },
    },
    required: ['equipmentId', 'window', 'at'],
  },
  outputSchema: {
    envelope: ENVELOPE_FIELDS,
    data: [
      { field: 'source', type: 'PROCESS|LEGACY', description: '本次读取的权威来源' },
      { field: 'authority', type: 'object', description: '权威视图（含切换时刻与原因）' },
      { field: 'cycles', type: 'array', description: '周期（instanceId/startAt/endAt/durationMs/status）' },
    ],
  },
  audit: {
    successOperation: 'capability.process.cycles.query',
    failureOperation: 'capability.process.cycles.query_failed',
    detailKeys: ['equipmentId', 'window', 'source', 'cycleCount'],
  },
  evidence: { kinds: ['authority', 'version'], fields: ['source', 'authority', 'engineVersion'] },
  service: 'readBusinessCycles (P009 权威读源)',
}

const DIAGNOSTICS_EXPLAIN: CapabilityDefinition = {
  id: 'forgepulse.diagnostics.explain',
  version: '1.0.0',
  title: '采集诊断解释',
  description: '汇总采集缺口、通信/数据质量状态与规则/引擎版本证据，用于解释"为什么数据不可用"。',
  effect: 'READ_ONLY',
  permission: diagnostic('read'),
  inputSchema: {
    type: 'object',
    description: '设备 + 窗口',
    properties: {
      equipmentId: { type: 'string', description: '设备 ID', minLength: 1 },
      window: {
        type: 'object',
        description: '半开窗口 [from, to)',
        required: ['from', 'to'],
        properties: {
          from: { type: 'integer', description: '窗口起点（epoch ms）', minimum: 0 },
          to: { type: 'integer', description: '窗口终点（epoch ms）', minimum: 1 },
        },
      },
      at: { type: 'integer', description: '查询时刻（epoch ms）', minimum: 0 },
    },
    required: ['equipmentId', 'window', 'at'],
  },
  outputSchema: {
    envelope: ENVELOPE_FIELDS,
    data: [
      { field: 'gaps', type: 'array', description: '采集缺口（from/to/reason/quality）' },
      { field: 'acquisition', type: 'object', description: '最近观测时间与接收滞后（无记录时为 null）' },
      { field: 'versions', type: 'array', description: '规则/Profile/引擎版本证据' },
      { field: 'explanations', type: 'array', description: '稳定解释（code + message）' },
    ],
  },
  audit: {
    successOperation: 'capability.diagnostics.explain',
    failureOperation: 'capability.diagnostics.explain_failed',
    detailKeys: ['equipmentId', 'window', 'gapCount', 'explanations'],
  },
  evidence: { kinds: ['gap', 'version'], fields: ['fromAt', 'toAt', 'reason', 'ruleVersion'] },
  service: 'diagnostics composition (data_gap / signal_event / equipment / process_snapshot)',
}

const OEE_EVALUATE: CapabilityDefinition = {
  id: 'forgepulse.oee.evaluate',
  version: '1.0.0',
  title: 'OEE 只读评价',
  description:
    '用 W4 冻结公式与 W5-C 权威输入（策略引用、班次事实、data_gap）做**只读**评价：不写正式评价记录、不写证据、不写业务事实。',
  effect: 'READ_ONLY',
  permission: diagnostic('read'),
  inputSchema: {
    type: 'object',
    description: '设备 + 窗口 + 评价时刻（策略只接受引用）',
    properties: {
      equipmentId: { type: 'string', description: '设备 ID', minLength: 1 },
      window: {
        type: 'object',
        description: '半开窗口 [from, to)',
        required: ['from', 'to'],
        properties: {
          from: { type: 'integer', description: '窗口起点（epoch ms）', minimum: 0 },
          to: { type: 'integer', description: '窗口终点（epoch ms）', minimum: 1 },
        },
      },
      evaluationAt: { type: 'integer', description: '显式评价时刻（epoch ms）', minimum: 0 },
      at: { type: 'integer', description: '授权时刻（epoch ms）', minimum: 0 },
      policyRefs: {
        type: 'object',
        description: '策略**引用**（内容与批准状态由持久化策略表决定）',
        properties: {
          state: { type: 'object', description: '{policyId, version}', required: ['policyId', 'version'], properties: { policyId: { type: 'string', description: '策略 ID', minLength: 1 }, version: { type: 'string', description: '策略版本', minLength: 1 } } },
          downtime: { type: 'object', description: '{policyId, version}', required: ['policyId', 'version'], properties: { policyId: { type: 'string', description: '策略 ID', minLength: 1 }, version: { type: 'string', description: '策略版本', minLength: 1 } } },
          context: { type: 'object', description: '{policyId, version}', required: ['policyId', 'version'], properties: { policyId: { type: 'string', description: '策略 ID', minLength: 1 }, version: { type: 'string', description: '策略版本', minLength: 1 } } },
          cycle: { type: 'object', description: '{policyId, version}', required: ['policyId', 'version'], properties: { policyId: { type: 'string', description: '策略 ID', minLength: 1 }, version: { type: 'string', description: '策略版本', minLength: 1 } } },
          approval: { type: 'object', description: '{policyId, version}', required: ['policyId', 'version'], properties: { policyId: { type: 'string', description: '策略 ID', minLength: 1 }, version: { type: 'string', description: '策略版本', minLength: 1 } } },
        },
      },
      contextRef: { type: 'string', description: '业务上下文标签（可选）' },
    },
    required: ['equipmentId', 'window', 'evaluationAt', 'at'],
  },
  outputSchema: {
    envelope: ENVELOPE_FIELDS,
    data: [
      { field: 'metrics', type: 'object', description: 'A/P/Q/OEE（value/readiness/reasonCodes/missingInputs）' },
      { field: 'evaluatedFacts', type: 'object', description: '受检集合（counts + facts[roles]）' },
      { field: 'identity', type: 'object', description: '评价身份分量（可复算；未落库）' },
      { field: 'basis', type: 'object', description: '统计基与 Run Time 定义' },
    ],
  },
  audit: {
    successOperation: 'capability.oee.evaluate',
    failureOperation: 'capability.oee.evaluate_failed',
    detailKeys: ['equipmentId', 'window', 'evaluationAt', 'readiness', 'identityDigest'],
  },
  evidence: { kinds: ['fact', 'policy', 'version'], fields: ['factId', 'revision', 'contentDigest', 'policyId', 'version'] },
  service: 'MetricEvaluationService.preview (W4 evaluateOee + W5-C 权威输入加载)',
}

export const CORE_READ_ONLY_CAPABILITIES: readonly CapabilityDefinition[] = [
  EQUIPMENT_STATUS,
  PROCESS_CYCLES,
  DIAGNOSTICS_EXPLAIN,
  OEE_EVALUATE,
]

export class CapabilityRegistrationError extends Error {
  readonly code = 'CAPABILITY_EFFECT_FORBIDDEN' as const
  constructor(message: string) {
    super(message)
    this.name = 'CapabilityRegistrationError'
  }
}

/** 能力注册表（只读目录；注册期即拒绝非 READ_ONLY） */
export class CapabilityRegistry {
  private readonly capabilities = new Map<string, CapabilityDefinition>()

  constructor(initial: readonly CapabilityDefinition[] = CORE_READ_ONLY_CAPABILITIES) {
    for (const capability of initial) this.register(capability)
  }

  register(capability: CapabilityDefinition): void {
    if (capability.effect !== 'READ_ONLY') {
      // 拒绝一切 MUTATION / EXTERNAL_ACTION（注册期即失败，不留运行期入口）
      throw new CapabilityRegistrationError(
        `拒绝注册能力 ${capability.id}：effect=${capability.effect}；W6 只允许 READ_ONLY 能力`,
      )
    }
    if (!/^forgepulse\.[a-z0-9]+(\.[a-z0-9]+)+$/.test(capability.id)) {
      throw new CapabilityRegistrationError(`能力 ID 必须形如 forgepulse.<domain>.<action>（收到 ${capability.id}）`)
    }
    if (!/^\d+\.\d+\.\d+$/.test(capability.version)) {
      throw new CapabilityRegistrationError(`能力版本必须是语义化版本（收到 ${capability.version}）`)
    }
    if (this.capabilities.has(capability.id)) {
      throw new CapabilityRegistrationError(`能力 ${capability.id} 已注册（禁止重复注册）`)
    }
    this.capabilities.set(capability.id, capability)
  }

  get(id: string): CapabilityDefinition | null {
    return this.capabilities.get(id) ?? null
  }

  list(): readonly CapabilityDefinition[] {
    return [...this.capabilities.values()].sort((a, b) => (a.id < b.id ? -1 : 1))
  }
}

/** 进程级默认注册表（只读能力目录） */
export const capabilityRegistry = new CapabilityRegistry()
