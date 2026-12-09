#!/usr/bin/env tsx
/**
 * P016 专项：Copilot 模型接入契约（本地受控 OpenAI 兼容服务）
 * M1 请求契约 / M2 响应契约 / M3 未配置 / M4 模型 5xx-4xx / M5 计划非法与越权 / M6 超时 / M7 密钥不泄漏
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { copilotConfigFromEnv, copilotReady, CopilotError, requestPlan, type CopilotConfig } from '../../copilot/model'

const rows: { id: string; ok: boolean; detail: string }[] = []
const check = (id: string, ok: boolean, detail: string) => {
  rows.push({ id, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${id} | ${detail}`.slice(0, 360))
}

const ALLOWED = [{ id: 'forgepulse.equipment.status.get', description: '设备当前状态' }]
const QUESTION = 'press01 现在什么状态？'
type Captured = { method: string; url: string; authorization: string; body: Record<string, unknown> }
const captured: Captured[] = []
let respond: (res: ServerResponse) => void = (res) => {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ choices: [{ message: { content: '{"explanation":"ok","toolCalls":[]}' } }] }))
}

const server = createServer((req: IncomingMessage, res: ServerResponse) => {
  const chunks: Buffer[] = []
  req.on('data', (chunk) => chunks.push(chunk as Buffer))
  req.on('end', () => {
    let body: Record<string, unknown> = {}
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
    } catch {
      body = {}
    }
    captured.push({ method: req.method ?? '', url: req.url ?? '', authorization: String(req.headers.authorization ?? ''), body })
    respond(res)
  })
})
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = (server.address() as { port: number }).port
const base = `http://127.0.0.1:${port}`

const config = (overrides: Partial<CopilotConfig> = {}): CopilotConfig => ({
  enabled: true, baseUrl: base, model: 'local-stub-model', apiKey: 'sk-local-test-key-123', timeoutMs: 2_000, maxToolCalls: 3, ...overrides,
})
const ask = (overrides: Partial<CopilotConfig> = {}) =>
  requestPlan(config(overrides), { question: QUESTION, actor: null as never, allowedCapabilities: ALLOWED })
const errorCode = async (fn: () => Promise<unknown>): Promise<string> => {
  try {
    await fn()
    return 'NO_ERROR'
  } catch (error) {
    return error instanceof CopilotError ? error.code : `UNEXPECTED:${String(error).slice(0, 60)}`
  }
}

try {
  respond = (res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        id: 'chatcmpl-local-1', object: 'chat.completion',
        choices: [
          {
            index: 0, finish_reason: 'stop',
            message: {
              role: 'assistant',
              content: JSON.stringify({
                explanation: '查询 press01 当前状态',
                toolCalls: [{ capabilityId: 'forgepulse.equipment.status.get', payload: { equipmentId: 'press01' } }],
              }),
            },
          },
        ],
      }),
    )
  }
  const plan = await ask()
  const last = captured[captured.length - 1]
  const messages = (last?.body.messages ?? []) as { role?: string; content?: string }[]
  check(
    'M1',
    last?.method === 'POST' && last.url.startsWith('/chat/completions') &&
      last.authorization === 'Bearer sk-local-test-key-123' &&
      last.body.model === 'local-stub-model' && last.body.temperature === 0 &&
      messages.some((m) => m.role === 'system') &&
      messages.some((m) => m.role === 'user' && (m.content ?? '').includes('forgepulse.equipment.status.get')),
    `POST ${last?.url} auth=${last?.authorization.replace(/sk-[^ ]+/, 'sk-***')} model=${String(last?.body.model)} messages=${messages.length}`,
  )
  check(
    'M2',
    plan.toolCalls.length === 1 && plan.toolCalls[0].capabilityId === 'forgepulse.equipment.status.get' &&
      plan.toolCalls[0].payload.equipmentId === 'press01' && plan.explanation.includes('press01'),
    `calls=${plan.toolCalls.length} capability=${plan.toolCalls[0]?.capabilityId} payload=${JSON.stringify(plan.toolCalls[0]?.payload)}`,
  )

  const envCases = [
    copilotConfigFromEnv({} as NodeJS.ProcessEnv),
    copilotConfigFromEnv({ COPILOT_ENABLED: '1', COPILOT_BASE_URL: base, COPILOT_MODEL: 'm' } as NodeJS.ProcessEnv),
    copilotConfigFromEnv({ COPILOT_BASE_URL: base, COPILOT_MODEL: 'm', COPILOT_API_KEY: 'k' } as NodeJS.ProcessEnv),
  ]
  const codes = [
    await errorCode(() => requestPlan(envCases[0], { question: QUESTION, actor: null as never, allowedCapabilities: ALLOWED })),
    await errorCode(() => requestPlan(envCases[1], { question: QUESTION, actor: null as never, allowedCapabilities: ALLOWED })),
    await errorCode(() => requestPlan(envCases[2], { question: QUESTION, actor: null as never, allowedCapabilities: ALLOWED })),
  ]
  check(
    'M3',
    codes.every((code) => code === 'COPILOT_NOT_CONFIGURED') && envCases.every((cfg) => copilotReady(cfg) === false),
    `未启用/缺 Key/缺开关 → ${codes.join(' / ')}`,
  )

  respond = (res) => {
    res.writeHead(429, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'rate limited' } }))
  }
  check('M4', (await errorCode(ask)) === 'COPILOT_MODEL_ERROR', '模型 429 → COPILOT_MODEL_ERROR')

  respond = (res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ message: { content: 'not-json' } }] }))
  }
  const notJson = await errorCode(ask)
  respond = (res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ message: { content: '{"explanation":"x"}' } }] }))
  }
  const noCalls = await errorCode(ask)
  respond = (res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ explanation: 'x', toolCalls: [{ capabilityId: 'forgepulse.oee.evaluate', payload: {} }] }) } }],
      }),
    )
  }
  const notAllowed = await errorCode(ask)
  check(
    'M5',
    notJson === 'COPILOT_PLAN_INVALID' && noCalls === 'COPILOT_PLAN_INVALID' && notAllowed === 'COPILOT_TOOL_NOT_ALLOWED',
    `非 JSON=${notJson}；缺 toolCalls=${noCalls}；越权能力=${notAllowed}`,
  )

  respond = () => {
    /* 故意不响应 */
  }
  check('M6', (await errorCode(() => ask({ timeoutMs: 300 }))) === 'COPILOT_TIMEOUT', '超时 300ms → COPILOT_TIMEOUT')

  respond = (res) => {
    res.writeHead(500, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'boom' } }))
  }
  let message = ''
  try {
    await ask()
  } catch (error) {
    message = String((error as Error).message)
  }
  check('M7', !message.includes('sk-local-test-key-123'), `错误消息含密钥=${message.includes('sk-local-test-key-123')}（消息：${message.slice(0, 60)}）`)
} finally {
  await new Promise<void>((resolve) => server.close(() => resolve()))
}

const failed = rows.filter((row) => !row.ok)
console.log(`\n=== P016 模型接入契约 ${rows.length - failed.length}/${rows.length} PASS ===`)
process.exit(failed.length === 0 ? 0 : 1)
