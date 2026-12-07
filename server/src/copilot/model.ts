/**
 * Copilot 服务端模型适配（可选、默认关闭）
 *
 * 纪律：
 *  - 只做"自然语言 → 只读能力调用意图"的翻译，不执行写操作、不访问数据库、不访问任意 URL；
 *  - 能力白名单来自 Registry 的 READ_ONLY 能力，调用一律经 Capability Gateway（沿用调用者的 Cookie actor）；
 *  - 密钥仅从服务端环境变量读取，不落日志、不回传前端；
 *  - 未配置模型服务时明确返回 COPILOT_NOT_CONFIGURED，绝不伪造回答。
 */
import type { AuthenticatedActor } from '../business/identity'

export interface CopilotConfig {
  enabled: boolean
  baseUrl: string
  model: string
  apiKey: string
  timeoutMs: number
  maxToolCalls: number
}

export function copilotConfigFromEnv(env: NodeJS.ProcessEnv = process.env): CopilotConfig {
  return {
    enabled: env.COPILOT_ENABLED === '1',
    baseUrl: (env.COPILOT_BASE_URL ?? '').trim(),
    model: (env.COPILOT_MODEL ?? '').trim(),
    apiKey: (env.COPILOT_API_KEY ?? '').trim(),
    timeoutMs: Number(env.COPILOT_TIMEOUT_MS ?? 20_000),
    maxToolCalls: Math.min(Number(env.COPILOT_MAX_TOOL_CALLS ?? 3), 5),
  }
}

/** 配置是否足以发起真实调用（缺任一项都视为未配置） */
export function copilotReady(config: CopilotConfig): boolean {
  return config.enabled && config.baseUrl.length > 0 && config.model.length > 0 && config.apiKey.length > 0
}

export interface CopilotAskInput {
  question: string
  actor: AuthenticatedActor
  /** 当前主体可调用的只读能力（Registry + RBAC 过滤后传入；模型不得扩展此集合） */
  allowedCapabilities: readonly { id: string; description: string }[]
}

export interface CopilotToolCall {
  capabilityId: string
  payload: Record<string, unknown>
}

export interface CopilotPlan {
  explanation: string
  toolCalls: readonly CopilotToolCall[]
}

export type CopilotErrorCode =
  | 'COPILOT_NOT_CONFIGURED'
  | 'COPILOT_TIMEOUT'
  | 'COPILOT_MODEL_ERROR'
  | 'COPILOT_PLAN_INVALID'
  | 'COPILOT_TOOL_NOT_ALLOWED'

export class CopilotError extends Error {
  constructor(readonly code: CopilotErrorCode, message: string) {
    super(message)
  }
}

const PLAN_SYSTEM_PROMPT = [
  '你是工厂设备数据平台的只读查询助手。',
  '只能从给定的只读能力列表中选择能力并填写参数，禁止编造任何业务数字。',
  '只输出 JSON：{"explanation": string, "toolCalls": [{"capabilityId": string, "payload": object}]}。',
  'toolCalls 最多 MAX 条；不需要调用时返回空数组。',
].join(' ')

/** 解析模型输出 → 计划；只接受白名单能力，越界一律拒绝（不静默过滤） */
export function parsePlan(raw: string, allowedIds: ReadonlySet<string>, maxToolCalls: number): CopilotPlan {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new CopilotError('COPILOT_PLAN_INVALID', '模型输出不是合法 JSON 计划')
  }
  const record = parsed as { explanation?: unknown; toolCalls?: unknown }
  const explanation = typeof record.explanation === 'string' ? record.explanation.trim() : ''
  const calls = Array.isArray(record.toolCalls) ? record.toolCalls : []
  if (calls.length > maxToolCalls) {
    throw new CopilotError('COPILOT_PLAN_INVALID', `计划中的能力调用数 ${calls.length} 超过上限 ${maxToolCalls}`)
  }
  const toolCalls: CopilotToolCall[] = []
  for (const entry of calls) {
    const call = entry as { capabilityId?: unknown; payload?: unknown }
    const capabilityId = typeof call.capabilityId === 'string' ? call.capabilityId : ''
    if (!allowedIds.has(capabilityId)) {
      throw new CopilotError('COPILOT_TOOL_NOT_ALLOWED', `能力 ${capabilityId || '(空)'} 不在当前主体的只读白名单内`)
    }
    const payload = call.payload !== null && typeof call.payload === 'object' ? (call.payload as Record<string, unknown>) : {}
    toolCalls.push({ capabilityId, payload })
  }
  return { explanation, toolCalls }
}

/** 调用模型服务（OpenAI 兼容 /chat/completions）；超时/失败一律显式报错 */
export async function requestPlan(
  config: CopilotConfig,
  input: CopilotAskInput,
  fetchImpl: typeof fetch = fetch,
): Promise<CopilotPlan> {
  if (!copilotReady(config)) {
    throw new CopilotError('COPILOT_NOT_CONFIGURED', 'Copilot 模型服务未配置（需要 COPILOT_ENABLED=1、BaseURL、模型名与 API Key）')
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), config.timeoutMs)
  const capabilityList = input.allowedCapabilities.map((capability) => `- ${capability.id}: ${capability.description}`).join('\n')
  try {
    const res = await fetchImpl(`${config.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${config.apiKey}` },
      signal: controller.signal,
      body: JSON.stringify({
        model: config.model,
        temperature: 0,
        messages: [
          { role: 'system', content: PLAN_SYSTEM_PROMPT.replace('MAX', String(config.maxToolCalls)) },
          { role: 'user', content: `可用只读能力：\n${capabilityList}\n\n用户问题：${input.question}` },
        ],
      }),
    })
    if (!res.ok) throw new CopilotError('COPILOT_MODEL_ERROR', `模型服务返回 ${res.status}`)
    const body = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> }
    const content = body.choices?.[0]?.message?.content ?? ''
    return parsePlan(content, new Set(input.allowedCapabilities.map((capability) => capability.id)), config.maxToolCalls)
  } catch (error) {
    if (error instanceof CopilotError) throw error
    if ((error as { name?: string }).name === 'AbortError') {
      throw new CopilotError('COPILOT_TIMEOUT', `模型调用超时（${config.timeoutMs}ms）`)
    }
    throw new CopilotError('COPILOT_MODEL_ERROR', `模型调用失败：${error instanceof Error ? error.message : String(error)}`)
  } finally {
    clearTimeout(timer)
  }
}
