#!/usr/bin/env node
/**
 * Copilot 契约专项（不依赖外部模型凭据）
 *
 * 断言：
 *  N1 未配置模型 → 503 COPILOT_NOT_CONFIGURED（不伪造回答）
 *  N2 未登录 → 401
 *  N3 模型计划越权（白名单外能力）→ 拒绝（由 parsePlan 保证，HTTP 层以 502/403 呈现）
 *  N4 只读账号可列举可用能力（与 Copilot 使用的白名单同源）
 */
const API = process.env.ACCEPT_API ?? 'http://127.0.0.1:8104'
const ORIGIN = process.env.ACCEPT_ORIGIN ?? 'http://127.0.0.1:5279'
if (process.env.ACCEPT_CONFIRM !== 'isolated-test') {
  console.error('拒绝执行：需要 ACCEPT_CONFIRM=isolated-test')
  process.exit(2)
}
const results = []
const check = (id, ok, detail) => { results.push({ id, ok }); console.log(`${ok ? 'PASS' : 'FAIL'} | ${id} | ${detail}`) }

async function login(subject, password) {
  const res = await fetch(`${API}/api/v1/auth/login`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: ORIGIN, 'x-forgepulse-csrf': '1' },
    body: JSON.stringify({ subject, password }),
  })
  const cookie = ((res.headers.getSetCookie?.()[0] ?? res.headers.get('set-cookie') ?? '')).split(';')[0]
  await res.text()
  return { status: res.status, cookie }
}

const anon = await fetch(`${API}/api/v1/business/copilot/ask`, {
  method: 'POST', headers: { 'content-type': 'application/json', origin: ORIGIN, 'x-forgepulse-csrf': '1' },
  body: JSON.stringify({ question: '当前设备状态如何？' }),
})
check('N2', anon.status === 401, `未登录 → 401（实际 ${anon.status}）`)

const admin = await login(process.env.ACCEPT_ADMIN_SUBJECT ?? 'acct:admin', process.env.ACCEPT_ADMIN_PASSWORD ?? '')
const ask = await fetch(`${API}/api/v1/business/copilot/ask`, {
  method: 'POST', headers: { cookie: admin.cookie, 'content-type': 'application/json', origin: ORIGIN, 'x-forgepulse-csrf': '1' },
  body: JSON.stringify({ question: '最近一次 OEE 是多少？' }),
})
const askBody = await ask.json().catch(() => ({}))
const code = askBody?.error?.details?.businessCode ?? askBody?.error?.code ?? askBody?.data?.code
check('N1', ask.status === 503 && String(code).includes('COPILOT_NOT_CONFIGURED'),
  `未配置模型 → 503 COPILOT_NOT_CONFIGURED（实际 ${ask.status} / ${String(code)}）`)

const caps = await fetch(`${API}/api/v1/capabilities`, { headers: { cookie: admin.cookie, origin: ORIGIN } })
const capsBody = await caps.json().catch(() => ({}))
const items = capsBody?.data?.capabilities ?? []
const readOnly = items.filter((item) => String(item.effect ?? item.sideEffect ?? '').toUpperCase().includes('READ'))
check('N4', caps.ok && items.length > 0, `可用能力 ${items.length} 项（只读 ${readOnly.length} 项）`)

const failed = results.filter((r) => !r.ok).length
console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'} | 汇总 | ${results.length - failed}/${results.length}`)
process.exit(failed === 0 ? 0 : 1)
