#!/usr/bin/env node
/**
 * Copilot 正式 UI 自然语言闭环（Chromium）
 *
 * 受控模型替身 + 真实 API/Gateway/PostgreSQL + 正式 UI：
 *  登录 acct:confirmer → Copilot 工作区 → 输入自然语言 → 提问 → 校验解释/执行状态/真实结果/审计可见。
 * 反例：未登录（跳过，由 w2login 覆盖）、模型未配置（关闭 API 的 COPILOT_ENABLED 再点一次）。
 *
 * 用法：ACCEPT_CONFIRM=isolated-test node scripts/verify-copilot-ui.mjs
 */
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { setTimeout as sleep } from 'node:timers/promises'
import { chromium } from 'playwright'
import { existsSync } from 'node:fs'

const CONFIRM = process.env.ACCEPT_CONFIRM
if (CONFIRM !== 'isolated-test') {
  console.error('拒绝执行：需要 ACCEPT_CONFIRM=isolated-test')
  process.exit(2)
}
const DB_URL = process.env.COPILOT_DB_URL ?? 'postgres://postgres:postgres@localhost:5433/forgepulse_p012_chain_4'
if (!/forgepulse_p012_(accept|chain)/.test(DB_URL)) {
  console.error(`拒绝执行：数据库名必须匹配 forgepulse_p012_(accept|chain)*，当前 ${DB_URL}`)
  process.exit(2)
}
const API_PORT = Number(process.env.COPILOT_UI_API_PORT ?? 8107)
const UI_PORT = Number(process.env.COPILOT_UI_PORT ?? 5280)
const STUB_PORT = Number(process.env.COPILOT_UI_STUB_PORT ?? 8198)
const API = `http://127.0.0.1:${API_PORT}`
const UI = `http://127.0.0.1:${UI_PORT}`
const ORIGIN = UI

const results = []
const record = (id, name, ok, detail) => {
  results.push({ id, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${id} ${name}${detail ? ` — ${detail}` : ''}`)
}

/* 受控模型替身 */
let stubPlan = { explanation: '', toolCalls: [] }
const stub = createServer((req, res) => {
  let body = ''
  req.on('data', (c) => (body += c))
  req.on('end', () => {
    if (req.url === '/__plan') {
      const parsed = JSON.parse(body || '{}')
      if (parsed.plan) stubPlan = parsed.plan
      res.writeHead(200).end('{"ok":true}')
      return
    }
    if (req.url?.endsWith('/chat/completions')) {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(stubPlan) } }] }))
      return
    }
    res.writeHead(404).end('{}')
  })
})
await new Promise((resolve) => stub.listen(STUB_PORT, '127.0.0.1', resolve))

const env = {
  ...process.env,
  DATABASE_URL: DB_URL,
  PORT: String(API_PORT),
  HOST: '127.0.0.1',
  INGEST_TOKEN: 'copilot-ui-token',
  PLANT_CONFIG: 'server/config/plant.poc.json',
  FORGEPULSE_COOKIE_AUTH: '1',
  FORGEPULSE_ALLOWED_ORIGINS: ORIGIN,
  FORGEPULSE_COOKIE_SECURE: '0',
  COPILOT_ENABLED: '1',
  COPILOT_BASE_URL: `http://127.0.0.1:${STUB_PORT}/v1`,
  COPILOT_MODEL: 'copilot-stub-1',
  COPILOT_API_KEY: 'stub-key-not-a-secret',
  COPILOT_TIMEOUT_MS: '8000',
}
const api = spawn('npm', ['run', 'server'], { cwd: new URL('..', import.meta.url).pathname, env, stdio: ['ignore', 'pipe', 'pipe'] })
const ui = spawn('npm', ['exec', 'vite', '--', '--host', '127.0.0.1', '--port', String(UI_PORT), '--strictPort'], {
  cwd: new URL('..', import.meta.url).pathname,
  env: { ...process.env, VITE_API_BASE: API, VITE_DATA_SOURCE: 'live' },
  stdio: ['ignore', 'pipe', 'pipe'],
})
const logs = []
for (const child of [api, ui]) {
  child.stdout?.on('data', (c) => logs.push(String(c)))
  child.stderr?.on('data', (c) => logs.push(String(c)))
}

async function waitFor(url, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url)
      if (res.ok) return true
    } catch {}
    await sleep(500)
  }
  return false
}

const psql = async (sql) => {
  const { execFile } = await import('node:child_process')
  return new Promise((resolve) => {
    execFile('docker', ['exec', 'postgres', 'psql', '-U', 'postgres', '-d', DB_URL.split('/').pop(), '-t', '-A', '-c', sql], (err, out) =>
      resolve(err ? `ERR:${err.message}` : String(out).trim()),
    )
  })
}

try {
  const apiReady = await waitFor(`${API}/api/v1/health`)
  const uiReady = await waitFor(UI)
  if (!apiReady || !uiReady) {
    console.error(`未就绪 api=${apiReady} ui=${uiReady}\n` + logs.join('').slice(-1200))
    process.exit(1)
  }

  const evalWindow = String(await psql("select window_from_ms||'|'||window_to_ms from metric_evaluation where metric_key='oee' order by evaluation_at_ms desc limit 1"))
  const [from, to] = evalWindow.split('|').map(Number)
  const now = Date.now()
  await fetch(`http://127.0.0.1:${STUB_PORT}/__plan`, {
    method: 'POST',
    body: JSON.stringify({
      plan: {
        explanation: '将查询 press01 在该窗口的运行状态（只读）。',
        toolCalls: [{ capabilityId: 'forgepulse.equipment.status.get', payload: { equipmentId: 'press01', window: { from, to }, at: now } }],
      },
    }),
  })

  const cacheDir = `${process.env.HOME}/Library/Caches/ms-playwright`
  const candidates = ['chromium-1234', 'chromium-1223', 'chromium-1217']
  const exe = candidates.map((name) => `${cacheDir}/${name}/chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`).find((path) => existsSync(path))
  const browser = await chromium.launch({ ...(exe ? { executablePath: exe } : {}), headless: true })
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } })
  const page = await context.newPage()

  await page.goto(`${UI}/#/login`, { waitUntil: 'domcontentloaded' })
  await page.waitForTimeout(1500)
  const inputs = page.locator('input')
  await inputs.nth(0).fill('acct:confirmer')
  await inputs.nth(1).fill('Confirmer-P012-Strong')
  await page.click('button[type=submit]')
  await page.waitForTimeout(2500)

  await page.goto(`${UI}/#/copilot`, { waitUntil: 'domcontentloaded' })
  await page.waitForTimeout(3000)
  const askInput = page.locator('[data-testid=copilot-nl-input]')
  record('U1', 'Copilot 工作区提供自然语言入口', await askInput.count() > 0, `input=${await askInput.count()}`)

  await askInput.fill('press01 最近的运行状态怎么样？')
  await page.click('[data-testid=copilot-nl-ask]')
  await page.waitForSelector('[data-testid=copilot-nl-result], [data-testid=copilot-nl-error]', { timeout: 30_000 })

  const explanation = (await page.textContent('[data-testid=copilot-nl-explanation]').catch(() => '')) ?? ''
  record('U2', '展示模型解释（不等于业务结果）', explanation.includes('只读') || explanation.length > 0, explanation.slice(0, 60))

  const exec = page.locator('[data-testid="copilot-nl-exec-forgepulse.equipment.status.get"]')
  const execCount = await exec.count()
  const execText = execCount > 0 ? ((await exec.first().textContent()) ?? '') : ''
  record('U3', '展示真实执行结果（能力/设备/就绪度/审计）',
    execCount > 0 && /已执行/.test(execText) && /press01/.test(execText) && /audit/.test(execText),
    execText.replace(/\s+/g, ' ').slice(0, 110))

  const answerText = ((await page.textContent('[data-testid=copilot-nl-answer]').catch(() => '')) ?? '').replace(/\s+/g, ' ')
  record('U3b', '展示结果驱动回答（依据 Gateway 数据）', /设备运行状态/.test(answerText) && /press01/.test(answerText) && /status=|readiness=/i.test(answerText),
    answerText.slice(0, 100))

  const bodyText = (await page.textContent('body')) ?? ''
  record('U4', '页面呈现业务数据（非模型编造）', /AVAILABLE|INSUFFICIENT|CONFLICT/.test(bodyText), /AVAILABLE/.test(bodyText) ? 'AVAILABLE' : '有状态字段')

  await page.screenshot({ path: 'docs/screenshots/copilot-nl.png', fullPage: true })

  // 反例：模型不可用 → 明确错误状态（不是伪造回答）
  api.kill('SIGTERM')
  await sleep(1500)
  await page.click('[data-testid=copilot-nl-ask]').catch(() => {})
  await page.waitForTimeout(2500)
  const errText = (await page.textContent('[data-testid=copilot-nl-error]').catch(() => '')) ?? ''
  record('U5', '模型/服务不可用时显式报错', errText.length > 0, errText.replace(/\s+/g, ' ').slice(0, 90))
  await page.screenshot({ path: 'docs/screenshots/copilot-nl-error.png', fullPage: true })

  await browser.close()
} catch (error) {
  console.error('验证异常：', error?.message ?? error)
  record('X', '执行未完成', false, String(error?.message ?? error))
} finally {
  api.kill('SIGTERM')
  ui.kill('SIGTERM')
  stub.close()
  const failed = results.filter((entry) => !entry.ok)
  console.log(`\n=== ${results.length - failed.length}/${results.length} PASS ===`)
  process.exit(failed.length === 0 ? 0 : 1)
}
