/**
 * Copilot 业务执行层（只读）
 *
 * 纪律（与 AGENTS.md / P012 一致）：
 *  - 能力发现只使用**正式能力注册表**（`capabilityRegistry`）+ 当前主体的 B3 授权结果，
 *    不在此文件维护第二份业务能力清单；
 *  - 计划参数在**执行前**做严格校验（未知能力 / 未知字段 / 类型 / 必填 / 设备作用域），失败即拒绝；
 *  - 执行一律经 `CapabilityGateway.invoke()`：Gateway 内部重新鉴权/授权、走正式业务服务、写 B4 调用审计；
 *  - 不直接读写数据库、不拼 SQL、不执行写操作；模型输出永远只是"计划"，不是业务结果。
 */
import type { AuthenticatedActor, IdentityRepository } from '../business/identity'
import type { BusinessAuditService } from '../business/audit'
import { capabilityRegistry, validateAgainstSchema, type CapabilityDefinition } from '../capabilities/registry'
import type { CapabilityGateway, GatewayResponse } from '../capabilities/gateway'
import type { SqlDatabase } from '../db/database'

export interface DiscoveredCapability {
  id: string
  title: string
  description: string
  version: string
  /** 当前主体在该能力所需动作下**确实有权**的设备（作用域交集结果） */
  equipmentIds: readonly string[]  /** 输入 Schema（提示给模型，实际校验以注册表为准） */
  inputSchema?: unknown
}

export interface CopilotCallFailure {
  capabilityId: string
  code: string
  message: string
}

export interface CopilotExecution {
  capabilityId: string
  equipmentId: string | null
  ok: boolean
  code: string | null
  /** 正式业务服务返回的数据（不含审计字段） */
  result: Record<string, unknown> | null
  readiness: string | null
  reasonCodes: readonly string[]
  auditId: string | null
  auditDegraded: boolean
  issues: readonly { code: string; path: string; message: string }[]
}

export interface CopilotOutcome {
  explanation: string
  discovered: readonly DiscoveredCapability[]
  executions: readonly CopilotExecution[]
  rejections: readonly CopilotCallFailure[]
}

/** 只读能力（Registry 判定，不另建白名单） */
export function readOnlyCapabilities(): readonly CapabilityDefinition[] {
  return capabilityRegistry.list().filter((capability) => capability.effect === 'READ_ONLY')
}

/**
 * 权限化能力发现：对每个只读能力，用 B3 授权逐一判定当前主体可见的设备，
 * 一个设备都不可见的能力**不提供给模型**（也不在响应中暴露为可执行能力）。
 */
export async function discoverCapabilities(input: {
  identity: IdentityRepository
  db: SqlDatabase
  actor: AuthenticatedActor
  at: number
  candidateEquipmentIds: readonly string[]
}): Promise<DiscoveredCapability[]> {
  const discovered: DiscoveredCapability[] = []
  for (const capability of readOnlyCapabilities()) {
    const equipmentIds: string[] = []
    for (const equipmentId of input.candidateEquipmentIds) {
      const decision = await input.identity.authorize(input.db, {
        actor: input.actor,
        action: capability.permission.action,
        equipmentId,
        at: input.at,
      })
      if (decision.ok) equipmentIds.push(equipmentId)
    }
    if (equipmentIds.length > 0) {
      discovered.push({
        id: capability.id,
        title: capability.title,
        description: capability.description,
        version: capability.version,
        equipmentIds,
        // 让模型按真实 Schema 填写参数（不再"猜字段"）；校验仍以注册表为准
        inputSchema: capability.inputSchema,
      })
    }
  }
  return discovered
}

export interface PlanValidationResult {
  ok: boolean
  accepted: readonly { capability: CapabilityDefinition; payload: Record<string, unknown> }[]
  rejections: readonly CopilotCallFailure[]
}

/**
 * 计划严格校验（执行前）：能力必须已被发现、payload 必须通过注册表 Schema（含未知字段拒绝）、
 * equipmentId 必须在当前主体的作用域内。任一调用不合规则整份计划拒绝（不"猜参数"继续执行）。
 */
export function validatePlanCalls(
  calls: readonly { capabilityId: string; payload: Record<string, unknown> }[],
  discovered: readonly DiscoveredCapability[],
): PlanValidationResult {
  const byId = new Map(discovered.map((entry) => [entry.id, entry]))
  const rejections: CopilotCallFailure[] = []
  const accepted: { capability: CapabilityDefinition; payload: Record<string, unknown> }[] = []
  const seen = new Set<string>()
  for (const call of calls) {
    const visible = byId.get(call.capabilityId)
    const capability = capabilityRegistry.get(call.capabilityId)
    if (!capability || capability.effect !== 'READ_ONLY') {
      rejections.push({ capabilityId: call.capabilityId, code: 'COPILOT_TOOL_NOT_ALLOWED', message: `能力 ${call.capabilityId || '(空)'} 未注册或不是只读能力` })
      continue
    }
    if (!visible) {
      rejections.push({ capabilityId: call.capabilityId, code: 'COPILOT_TOOL_NOT_ALLOWED', message: `当前主体不可发现能力 ${call.capabilityId}（无任何设备授权）` })
      continue
    }
    if (seen.has(call.capabilityId)) {
      rejections.push({ capabilityId: call.capabilityId, code: 'COPILOT_PLAN_INVALID', message: `计划中重复调用能力 ${call.capabilityId}` })
      continue
    }
    const validation = validateAgainstSchema(call.payload, capability.inputSchema)
    if (!validation.ok) {
      const detail = validation.issues.map((issue) => `${issue.path}: ${issue.message}`).join('; ').slice(0, 240)
      rejections.push({ capabilityId: call.capabilityId, code: 'COPILOT_PLAN_INVALID', message: `参数校验失败（${detail}）` })
      continue
    }
    const equipmentId = String((validation.value as Record<string, unknown>).equipmentId)
    if (!visible.equipmentIds.includes(equipmentId)) {
      rejections.push({ capabilityId: call.capabilityId, code: 'COPILOT_SCOPE_FORBIDDEN', message: `设备 ${equipmentId} 不在当前主体对该能力的作用域内` })
      continue
    }
    seen.add(call.capabilityId)
    accepted.push({ capability, payload: validation.value as Record<string, unknown> })
  }
  return { ok: rejections.length === 0, accepted, rejections }
}

function toExecution(capabilityId: string, equipmentId: string | null, response: GatewayResponse): CopilotExecution {
  const issues = (response.issues ?? []).map((issue) => ({ code: String(issue.code), path: String(issue.path), message: String(issue.message) }))
  if (response.ok && response.result !== null) {
    const result = response.result
    return {
      capabilityId,
      equipmentId,
      ok: true,
      code: null,
      result: result.data as Record<string, unknown>,
      readiness: result.readiness,
      reasonCodes: result.reasonCodes,
      auditId: response.audit.auditId,
      auditDegraded: response.audit.auditDegraded,
      issues,
    }
  }
  return {
    capabilityId,
    equipmentId,
    ok: false,
    code: response.code,
    result: null,
    readiness: null,
    reasonCodes: [],
    auditId: response.audit.auditId,
    auditDegraded: response.audit.auditDegraded,
    issues,
  }
}

/**
 * 执行已校验的计划：一律经 Gateway（内部重新认证/授权 + 正式业务服务 + B4 审计）。
 * Gateway 的拒绝/冲突/执行失败原样返回，不降级为"成功"。
 */
export async function executePlan(input: {
  gateway: CapabilityGateway
  accepted: readonly { capability: CapabilityDefinition; payload: Record<string, unknown> }[]
  /** Gateway 凭据（服务端已认证主体；token 与 actor 严格二选一，与 HTTP 入口一致） */
  credentials: { token?: string; actor?: AuthenticatedActor }
}): Promise<CopilotExecution[]> {
  const executions: CopilotExecution[] = []
  for (const call of input.accepted) {
    const equipmentId = String(call.payload.equipmentId)
    const response = await input.gateway.invoke({
      capabilityId: call.capability.id,
      input: call.payload,
      token: input.credentials.token ?? '',
      ...(input.credentials.actor !== undefined ? { actor: input.credentials.actor } : {}),
    })
    executions.push(toExecution(call.capability.id, equipmentId, response))
  }
  return executions
}

/* ------------------------------------------------------------------ */
/* 结果驱动解释（确定性生成，只读 Gateway 真实返回）                  */
/* ------------------------------------------------------------------ */

const CAPABILITY_LABEL: Record<string, string> = {
  'forgepulse.equipment.status.get': '设备运行状态',
  'forgepulse.process.cycles.query': '工艺周期',
  'forgepulse.diagnostics.explain': '采集诊断',
  'forgepulse.oee.evaluate': 'OEE 只读评价',
}

function pickNumbers(data: Record<string, unknown> | null): string[] {
  if (!data) return []
  const parts: string[] = []
  for (const [key, value] of Object.entries(data)) {
    if (typeof value === 'number' && Number.isFinite(value)) parts.push(`${key}=${value}`)
    else if (typeof value === 'string' && value.length > 0 && value.length <= 40) parts.push(`${key}=${value}`)
    if (parts.length >= 4) break
  }
  return parts
}

/**
 * 面向用户的回答：**全部来自** Gateway 返回的 data/readiness/reasonCodes，
 * 不含模型生成内容，缺失即明说"数据不足"，绝不推测停机原因或指标。
 */
export function composeAnswer(executions: readonly CopilotExecution[]): string {
  if (executions.length === 0) return '本次没有执行业务查询（模型判断无需调用能力）。'
  const lines: string[] = []
  for (const execution of executions) {
    const label = CAPABILITY_LABEL[execution.capabilityId] ?? execution.capabilityId
    const device = execution.equipmentId ?? '未指定设备'
    if (!execution.ok) {
      lines.push(`${label}（${device}）：查询未完成（${execution.code ?? '未知错误'}）。${execution.issues[0]?.message ?? ''}`.trim())
      continue
    }
    if (execution.readiness !== 'READY') {
      const reasons = execution.reasonCodes.length > 0 ? `原因码：${execution.reasonCodes.join('、')}` : '未给出原因码'
      lines.push(`${label}（${device}）：数据不足（readiness=${execution.readiness ?? 'UNKNOWN'}，${reasons}），不给出结论。`)
      continue
    }
    const numbers = pickNumbers(execution.result)
    lines.push(`${label}（${device}）：${numbers.length > 0 ? numbers.join('，') : '查询成功，返回结构见下方原始结果'}。`)
  }
  return lines.join('\n')
}

/** 计划拒绝的审计（B4；只记录结构信息，不记录模型输出原文与任何密钥） */
export async function auditPlanRejection(input: {
  audit: BusinessAuditService
  db: SqlDatabase
  actor: AuthenticatedActor
  requestId: string | null
  traceId: string | null
  code: string
  message: string
  discovered: readonly DiscoveredCapability[]
  rejections: readonly CopilotCallFailure[]
}): Promise<{ auditId: string | null; auditDegraded: boolean }> {
  const result = await input.audit.recordReplayReadOnly(input.db, {
    operation: 'copilot.plan.rejected',
    targetKind: 'copilot',
    targetId: 'copilot.ask',
    scopeEquipmentId: null,
    actor: input.actor,
    errorCode: input.code,
    detail: {
      code: input.code,
      reason: input.message.slice(0, 200),
      rejections: input.rejections.map((entry) => ({ capabilityId: entry.capabilityId, code: entry.code })),
      discovered: input.discovered.map((entry) => entry.id),
    },
    requestId: input.requestId,
    traceId: input.traceId,
  })
  return { auditId: result.auditId, auditDegraded: result.auditDegraded }
}
