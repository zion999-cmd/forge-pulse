#!/usr/bin/env node
/**
 * Copilot 完整执行链验证（受控模型替身 + 真实 Gateway + 真实 PostgreSQL）
 *
 * 覆盖：
 *  C1  权限化能力发现（注册表 × B3 授权，按设备作用域过滤）
 *  C2  合法自然语言查询 → Gateway 真实执行 → 结果与正式能力 API 一致
 *  C3  未注册能力被拒绝
 *  C4  未知字段被拒绝（严格 Schema）
 *  C5  参数类型错误被拒绝
 *  C6  重复调用同一能力被拒绝
 *  C7  越权设备（作用域外）被拒绝
 *  C8  只读主体无诊断授权 → 能力不可发现（403 COPILOT_NO_CAPABILITY）
 *  C9  未登录 → 401
 *  C10 模型不可达 → 502（不伪造结果）
 *  C11 Gateway 执行审计落库（主体/能力/设备/结果）
 *  C12 Copilot 不写业务事实/评价（只读边界）
 *
 * 用法：ACCEPT_CONFIRM=isolated-test node scripts/verify-copilot-chain.mjs
 */
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { setTimeout as sleep } from 'node:timers/promises'

const CONFIRM = process.env.ACCEPT_CONFIRM
if (CONFIRM !== 'isolated-test') {
  console.error('拒绝执行：需要 ACCEPT_CONFIRM=isolated-test（防止误连非隔离数据库）')
  process.exit(2)
}
const DB_URL = process.env.COPILOT_DB_URL ?? 'postgres://postgres:postgres@localhost:5433/forgepulse_p012_chain_4'
if (!/forgepulse_p012_(accept|chain)/.test(DB_URL)) {
  console.error(`拒绝执行：数据库名必须匹配 forgepulse_p012_(accept|chain)*，当前 ${DB_URL}`)
  process.exit(2)
}
const API_PORT = Number(process.env.COPILOT_API_PORT ?? 8106)
const ORIGIN = process.env.COPILOT_ORIGIN ?? 'http://127.0.0.1:5279'
const API = `http://127.0.0.1:${API_PORT}`
const STUB_PORT = Number(process.env.COPILOT_STUB_PORT ?? 8199)

const results = []
function record(id, name, ok, detail) {
  results.push({ id, name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${id} ${name}${detail ? ` — ${detail}` : ''}`)
}

/* ---------------- 受控模型替身（OpenAI 兼容，仅 /chat/completions） ---------------- */
let stubPlan = { explanation: '', toolCalls: [] }
let stubMode = 'ok' // ok | badjson | http500
let stubDelayMs = 0
let stubRaw = null
const stub = createServer((req, res) => {
  let body = ''
  req.on('data', (chunk) => (body += chunk))
  req.on('end', () => {
    if (req.url === '/__plan' && req.method === 'POST') {
      const parsed = JSON.parse(body || '{}')
      if (parsed.plan !== undefined) stubPlan = parsed.plan
      if (parsed.mode) stubMode = parsed.mode
      if (parsed.delayMs !== undefined) stubDelayMs = Number(parsed.delayMs)
      if (parsed.raw !== undefined) stubRaw = parsed.raw
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}')
      return
    }
    if (req.url?.endsWith('/chat/completions')) {
      if (stubMode === 'http500') {
        res.writeHead(500, { 'content-type': 'application/json' }).end('{"error":"stub failure"}')
        return
      }
      const content = stubRaw !== null ? String(stubRaw) : stubMode === 'badjson' ? '这不是 JSON' : JSON.stringify(stubPlan)
      const send = () => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { content } }] }))
      if (stubDelayMs > 0) setTimeout(send, stubDelayMs)
      else send()
      return
    }
    res.writeHead(404).end('{}')
  })
})
await new Promise((resolve) => stub.listen(STUB_PORT, '127.0.0.1', resolve))

/* ---------------- 启动受控 API 实例 ---------------- */
const logFd = []
const api = spawn('npm', ['run', 'server'], {
  cwd: new URL('..', import.meta.url).pathname,
  env: {
    ...process.env,
    DATABASE_URL: DB_URL,
    PORT: String(API_PORT),
    HOST: '127.0.0.1',
    INGEST_TOKEN: 'copilot-verify-token',
    PLANT_CONFIG: 'server/config/plant.poc.json',
    FORGEPULSE_COOKIE_AUTH: '1',
    FORGEPULSE_ALLOWED_ORIGINS: ORIGIN,
    FORGEPULSE_COOKIE_SECURE: '0',
    COPILOT_ENABLED: '1',
    COPILOT_BASE_URL: `http://127.0.0.1:${STUB_PORT}/v1`,
    COPILOT_MODEL: 'copilot-stub-1',
    COPILOT_API_KEY: 'stub-key-not-a-secret',
    COPILOT_TIMEOUT_MS: '8000',
    COPILOT_MAX_TOOL_CALLS: '2',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
})
api.stdout.on('data', (chunk) => logFd.push(String(chunk)))
api.stderr.on('data', (chunk) => logFd.push(String(chunk)))

async function waitReady(timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${API}/api/v1/health`)
      if (res.ok) return true
    } catch {}
    await sleep(500)
  }
  return false
}

const login = async (subject, password) => {
  const res = await fetch(`${API}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: ORIGIN, 'x-forgepulse-csrf': '1' },
    body: JSON.stringify({ subject, password }),
  })
  const cookies = res.headers.getSetCookie?.() ?? [res.headers.get('set-cookie') ?? '']
  const cookie = (cookies[0] ?? '').split(';')[0]
  await res.text()
  return res.status === 200 ? cookie : null
}
const ask = async (cookie, question) => {
  const res = await fetch(`${API}/api/v1/business/copilot/ask`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: ORIGIN, 'x-forgepulse-csrf': '1', ...(cookie ? { cookie } : {}) },
    body: JSON.stringify({ question }),
  })
  const text = await res.text()
  let json = {}
  try {
    json = JSON.parse(text)
  } catch {}
  return { status: res.status, json, text }
}
const invokeCapability = async (cookie, capabilityId, input) => {
  const res = await fetch(`${API}/api/v1/capabilities/${encodeURIComponent(capabilityId)}:invoke`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: ORIGIN, 'x-forgepulse-csrf': '1', cookie },
    body: JSON.stringify({ input }),
  })
  const text = await res.text()
  let json = {}
  try {
    json = JSON.parse(text)
  } catch {}
  return { status: res.status, json }
}
const setStub = async (patch) => {
  await fetch(`http://127.0.0.1:${STUB_PORT}/__plan`, { method: 'POST', body: JSON.stringify(patch) })
}

const psql = async (sql) => {
  const { execFile } = await import('node:child_process')
  return new Promise((resolve) => {
    execFile('docker', ['exec', 'postgres', 'psql', '-U', 'postgres', '-d', DB_URL.split('/').pop(), '-t', '-A', '-c', sql], (err, stdout) =>
      resolve(err ? `ERR:${err.message}` : String(stdout).trim()),
    )
  })
}

try {
  const ready = await waitReady()
  if (!ready) {
    console.error('API 未就绪，日志尾部：\n' + logFd.join('').slice(-1500))
    process.exit(1)
  }

  const confirmer = await login('acct:confirmer', 'Confirmer-P012-Strong')
  if (!confirmer) throw new Error('acct:confirmer 登录失败')

  const now = Date.now()
  const window = { from: now - 3 * 3600_000, to: now }
  // 真实数据窗口：用库里既有业务事实的时间范围（证明 Copilot 读到真实 PG 数据，而不是空窗口）
  const evalWindow = String(
    await psql("select window_from_ms||'|'||window_to_ms from metric_evaluation where metric_key='oee' order by evaluation_at_ms desc limit 1"),
  )
  const [evalFrom, evalTo] = evalWindow.split('|').map((value) => Number(value))
  const dataWindow = Number.isFinite(evalFrom) && Number.isFinite(evalTo) && evalTo > evalFrom ? { from: evalFrom, to: evalTo } : window

  // 前置：只读演示账号的 press01 reader 授权必须有效（上一轮 C13 会撤销，这里复位以保证可重复运行）
  await psql("update business_role_grant set revoked_at_ms=null where subject='acct:demo-viewer' and role='reader' and scope_id='press01'")

  /* C1 权限化能力发现 */
  await setStub({ plan: { explanation: '无需查询', toolCalls: [] } })
  const discovery = await ask(confirmer, '有哪些能力可用？')
  const discovered = discovery.json?.data?.discovered ?? []
  const idsOk = discovered.length > 0 && discovered.every((entry) => typeof entry.id === 'string' && Array.isArray(entry.equipmentIds))
  const scopedOk = discovered.every((entry) => entry.equipmentIds.every((id) => typeof id === 'string' && id.length > 0))
  record('C1', '权限化能力发现（注册表 × B3 授权）', discovery.status === 200 && idsOk && scopedOk,
    `${discovery.status} 能力=${discovered.map((e) => `${e.id}:${e.equipmentIds.length}设备`).join(' ') || '无'}`)

  /* C2 合法查询 → Gateway 真实执行，与正式能力 API 一致 */
  await setStub({
    plan: {
      explanation: '查询 press01 最近 3 小时运行状态',
      toolCalls: [{ capabilityId: 'forgepulse.equipment.status.get', payload: { equipmentId: 'press01', window: dataWindow, at: now } }],
    },
  })
  const legit = await ask(confirmer, 'press01 最近三小时运行状态怎么样？')
  const exec = legit.json?.data?.executions?.[0]
  const direct = await invokeCapability(confirmer, 'forgepulse.equipment.status.get', { equipmentId: 'press01', window: dataWindow, at: now })
  const copilotStatus = exec?.result?.status
  const directStatus = direct.json?.data?.data?.status
  record('C2', '自然语言 → Gateway 真实执行 → 与正式能力 API 一致',
    legit.status === 200 && exec?.ok === true && typeof copilotStatus === 'string' && copilotStatus === directStatus && copilotStatus !== 'INSUFFICIENT',
    `copilot=${legit.status}/${copilotStatus} direct=${direct.status}/${directStatus} readiness=${exec?.readiness} window=${JSON.stringify(dataWindow)}`)

  /* C3 未注册能力 */
  await setStub({ plan: { explanation: '', toolCalls: [{ capabilityId: 'forgepulse.sql.exec', payload: {} }] } })
  const forged = await ask(confirmer, '执行任意 SQL')
  record('C3', '未注册能力被拒绝', forged.status === 403 || forged.status === 400,
    `${forged.status} ${forged.json?.error?.details?.businessCode ?? forged.json?.error?.code}`)

  /* C4 未知字段 */
  await setStub({
    plan: {
      explanation: '',
      toolCalls: [{ capabilityId: 'forgepulse.equipment.status.get', payload: { equipmentId: 'press01', window, at: now, sql: 'select 1' } }],
    },
  })
  const unknownField = await ask(confirmer, '带 sql 字段的请求')
  record('C4', '未知字段被拒绝（严格 Schema）', unknownField.status === 400,
    `${unknownField.status} ${unknownField.json?.error?.details?.businessCode ?? ''}`)

  /* C5 类型错误 */
  await setStub({
    plan: {
      explanation: '',
      toolCalls: [{ capabilityId: 'forgepulse.equipment.status.get', payload: { equipmentId: 'press01', window: { from: 'yesterday', to: now }, at: now } }],
    },
  })
  const badType = await ask(confirmer, '类型错误的窗口')
  record('C5', '参数类型错误被拒绝', badType.status === 400, `${badType.status} ${badType.json?.error?.details?.businessCode ?? ''}`)

  /* C6 重复调用同一能力 */
  await setStub({
    plan: {
      explanation: '',
      toolCalls: [
        { capabilityId: 'forgepulse.equipment.status.get', payload: { equipmentId: 'press01', window, at: now } },
        { capabilityId: 'forgepulse.equipment.status.get', payload: { equipmentId: 'press01', window, at: now } },
      ],
    },
  })
  const dup = await ask(confirmer, '同一能力调两次')
  record('C6', '重复调用同一能力被拒绝', dup.status === 400, `${dup.status} ${dup.json?.error?.details?.businessCode ?? ''}`)

  /* C7 越权设备（作用域外） */
  await setStub({
    plan: {
      explanation: '',
      toolCalls: [{ capabilityId: 'forgepulse.equipment.status.get', payload: { equipmentId: 'press-no-such-device', window, at: now } }],
    },
  })
  const outOfScope = await ask(confirmer, '查询不存在的设备')
  record('C7', '作用域外设备被拒绝', outOfScope.status === 400,
    `${outOfScope.status} ${outOfScope.json?.error?.details?.businessCode ?? ''} ${String(outOfScope.json?.error?.message ?? '').slice(0, 60)}`)

  /* C8 只读演示账号（reader，仅 press01）：能力发现按设备作用域过滤，跨设备请求被拒 */
  const viewer = await login('acct:demo-viewer', 'Demo-Viewer-P012-Str0ng')
  await setStub({ plan: { explanation: '无需查询', toolCalls: [] } })
  const viewerAsk = viewer ? await ask(viewer, '有哪些能力可用？') : { status: 0, json: {} }
  const viewerDiscovered = viewerAsk.json?.data?.discovered ?? []
  const scopeFiltered =
    viewer !== null &&
    viewerAsk.status === 200 &&
    viewerDiscovered.length > 0 &&
    viewerDiscovered.every((entry) => entry.equipmentIds.length === 1 && entry.equipmentIds[0] === 'press01')
  record('C8', '只读账号能力发现按设备作用域过滤', scopeFiltered,
    viewer === null ? 'demo-viewer 登录失败' : `${viewerAsk.status} 能力=${viewerDiscovered.map((e) => `${e.id}:${e.equipmentIds.join('+')}`).join(' ') || '无'}`)

  /* C8b 同一只读账号请求作用域外设备（press02）→ 拒绝 */
  await setStub({
    plan: {
      explanation: '',
      toolCalls: [{ capabilityId: 'forgepulse.equipment.status.get', payload: { equipmentId: 'press02', window, at: now } }],
    },
  })
  const viewerCross = viewer ? await ask(viewer, 'press02 运行状态') : { status: 0, json: {} }
  record('C8b', '只读账号跨设备请求被拒绝', viewerCross.status === 400 || viewerCross.status === 403,
    `${viewerCross.status} ${viewerCross.json?.error?.details?.businessCode ?? ''}`)

  /* C9 未登录 */
  const anon = await ask(null, '匿名查询')
  record('C9', '未登录被拒绝', anon.status === 401, `${anon.status}`)

  /* C10 模型不可达 → 502（不伪造） */
  const apiHealthy = await fetch(`${API}/api/v1/health`).then((r) => r.status)
  await setStub({ mode: 'http500' })
  const modelFail = await ask(confirmer, '模型故障时')
  await setStub({ mode: 'ok' })
  record('C10', '模型失败/不可达显式报错', modelFail.status === 502, `${modelFail.status} api=${apiHealthy} ${modelFail.json?.error?.details?.businessCode ?? ''}`)

  /* C11 Gateway 执行审计落库 */
  const audit = await psql(
    "select count(*)||'|'||coalesce(max(actor),'-') from config_audit where operation='capability.equipment.status.get' and actor='acct:confirmer'",
  )
  const [auditCount, auditActor] = String(audit).split('|')
  record('C11', 'Gateway 调用审计可追溯主体与能力', Number(auditCount) > 0 && auditActor === 'acct:confirmer', `${audit}`)

  /* C12 只读边界：Copilot 不写业务事实/评价 */
  const before = await psql("select (select count(*) from business_fact)||'|'||(select count(*) from metric_evaluation)")
  await setStub({
    plan: {
      explanation: '',
      toolCalls: [{ capabilityId: 'forgepulse.oee.evaluate', payload: { equipmentId: 'press01', window, evaluationAt: now, at: now } }],
    },
  })
  const oeeCall = await ask(confirmer, '评价 press01 的 OEE')
  const after = await psql("select (select count(*) from business_fact)||'|'||(select count(*) from metric_evaluation)")
  record('C12', 'Copilot 只读：不写业务事实/正式评价', before === after,
    `oee_ask=${oeeCall.status} facts|evals ${before} -> ${after}`)

  /* C16–C20 计划结构严格校验（不得静默降级为 0 次调用） */
  const structural = [
    ['C16', '顶层为数组', '[{"capabilityId":"forgepulse.equipment.status.get","payload":{}}]'],
    ['C17', '缺少 toolCalls', JSON.stringify({ explanation: 'x' })],
    ['C18', 'payload 为 null', JSON.stringify({ explanation: 'x', toolCalls: [{ capabilityId: 'forgepulse.equipment.status.get', payload: null }] })],
    ['C19', 'payload 为数组', JSON.stringify({ explanation: 'x', toolCalls: [{ capabilityId: 'forgepulse.equipment.status.get', payload: [] }] })],
    ['C20', '缺少 explanation', JSON.stringify({ toolCalls: [] })],
  ]
  for (const [id, name, raw] of structural) {
    await setStub({ raw })
    const res = await ask(confirmer, `结构负例：${name}`)
    record(id, `计划结构非法被拒绝：${name}`, res.status === 400 && (res.json?.error?.details?.businessCode === 'COPILOT_PLAN_INVALID'),
      `${res.status} ${res.json?.error?.details?.businessCode ?? ''} — ${String(res.json?.error?.message ?? '').slice(0, 60)}`)
  }
  await setStub({ raw: null })

  /* C21 回答由 Gateway 真实数据生成（含 readiness/状态，非模型措辞） */
  await setStub({
    plan: {
      explanation: '模型说明：我要查一下状态。',
      toolCalls: [{ capabilityId: 'forgepulse.equipment.status.get', payload: { equipmentId: 'press01', window: dataWindow, at: now } }],
    },
  })
  const answered = await ask(confirmer, 'press01 状态如何？')
  const answerText = answered.json?.data?.answer ?? ''
  const answerGrounded =
    answered.status === 200 &&
    typeof answerText === 'string' &&
    answerText.includes('设备运行状态') &&
    answerText.includes('press01') &&
    /status=|readiness=/i.test(answerText)
  record('C21', '结果驱动回答（只依据 Gateway 数据）', answerGrounded, String(answerText).replace(/\s+/g, ' ').slice(0, 120))

  /* C22 计划拒绝写入 B4 审计 */
  await setStub({ raw: '{"explanation":"x","toolCalls":[{"capabilityId":"forgepulse.sql.exec","payload":{}}]}' })
  const rejected = await ask(confirmer, '越权能力（审计检查）')
  await setStub({ raw: null })
  const rejectionAudit = await psql(
    "select count(*)||'|'||coalesce(max(actor),'-') from config_audit where operation='copilot.plan.rejected' and actor='acct:confirmer'",
  )
  const [rejectCount, rejectActor] = String(rejectionAudit).split('|')
  record('C22', '计划拒绝可追溯（B4 审计）', rejected.status === 403 && Number(rejectCount) > 0 && rejectActor === 'acct:confirmer',
    `${rejected.status} audit=${rejectionAudit}`)

  /* C23 执行前撤权：发现/计划完成后、Gateway 执行前撤销授权 → 拒绝且无数据泄露 */
  await setStub({
    plan: {
      explanation: '查询 press01 状态',
      toolCalls: [{ capabilityId: 'forgepulse.equipment.status.get', payload: { equipmentId: 'press01', window: dataWindow, at: now } }],
    },
    delayMs: 4000,
  })
  const pending = ask(viewer ?? '', 'press01 状态（撤权时序）')
  await sleep(1200)
  await psql("update business_role_grant set revoked_at_ms=" + Date.now() + " where subject='acct:demo-viewer' and role='reader' and scope_id='press01' and revoked_at_ms is null")
  const raceResult = await pending
  await setStub({ delayMs: 0 })
  await psql("update business_role_grant set revoked_at_ms=null where subject='acct:demo-viewer' and role='reader' and scope_id='press01'")
  const raceExec = raceResult.json?.data?.executions?.[0]
  const noLeak = raceExec === undefined || raceExec.result === null
  const executed = raceExec?.ok === false
  record('C23', '执行时撤权 → 拒绝且不泄露数据', raceResult.status === 200 && executed && noLeak,
    `${raceResult.status} ok=${raceExec?.ok} code=${raceExec?.code} result=${raceExec?.result === null ? 'null' : 'HAS_DATA'}`)

  /* C13 执行时重新授权：撤销授权后即使能力已发现也无法执行 */
  await psql("update business_role_grant set revoked_at_ms=" + Date.now() + " where subject='acct:demo-viewer' and role='reader' and scope_id='press01' and revoked_at_ms is null")
  const viewerAfterRevoke = await login('acct:demo-viewer', 'Demo-Viewer-P012-Str0ng')
  const afterRevoke = viewerAfterRevoke ? await ask(viewerAfterRevoke, '有哪些能力可用？') : { status: 0, json: {} }
  const revokeBlocksDiscovery = afterRevoke.status === 403 || (afterRevoke.json?.data?.discovered ?? []).length === 0
  record('C13', '授权撤销后能力立即不可用（执行前重新判定）', revokeBlocksDiscovery,
    `${afterRevoke.status} ${afterRevoke.json?.error?.details?.businessCode ?? ''} 可见=${(afterRevoke.json?.data?.discovered ?? []).length}`)
  // 复位（保持验收库状态稳定，供重复运行与后续验证）
  await psql("update business_role_grant set revoked_at_ms=null where subject='acct:demo-viewer' and role='reader' and scope_id='press01'")

  /* C14 业务错误不被包装成成功（未知策略引用 → Gateway 明确失败） */
  await setStub({
    plan: {
      explanation: '',
      toolCalls: [
        {
          capabilityId: 'forgepulse.oee.evaluate',
          payload: { equipmentId: 'press01', window: dataWindow, evaluationAt: now, at: now, policyRefs: { state: { policyId: 'pol-none', version: 'v9' } } },
        },
      ],
    },
  })
  const bizError = await ask(confirmer, '用不存在的策略评价')
  const bizExec = bizError.json?.data?.executions?.[0]
  // 业务层可以"成功执行但结论为数据不足"，但不允许把不足包装成 AVAILABLE/READY
  const notFabricated = bizExec !== undefined && (bizExec.ok === false || (bizExec.readiness !== null && bizExec.readiness !== 'READY'))
  const reasons = Array.isArray(bizExec?.reasonCodes) ? bizExec.reasonCodes.length : -1
  record('C14', '数据/策略不足时如实返回（不伪装成功）', bizError.status === 200 && notFabricated,
    `${bizError.status} ok=${bizExec?.ok} code=${bizExec?.code} readiness=${bizExec?.readiness} reasonCodes=${reasons}`)

  /* C15 审计不含模型密钥 */
  const leak = await psql("select count(*) from config_audit where detail::text like '%stub-key-not-a-secret%' or detail::text like '%COPILOT_API_KEY%'")
  record('C15', '审计不记录模型密钥', String(leak).trim() === '0', `匹配行数=${leak}`)
} catch (error) {
  console.error('验证异常：', error?.message ?? error)
  record('X', '执行未完成', false, String(error?.message ?? error))
} finally {
  api.kill('SIGTERM')
  stub.close()
  const failed = results.filter((entry) => !entry.ok)
  console.log(`\n=== ${results.length - failed.length}/${results.length} PASS ===`)
  if (failed.length > 0) {
    console.log('FAIL: ' + failed.map((entry) => entry.id).join(', '))
    process.exit(1)
  }
  process.exit(0)
}
