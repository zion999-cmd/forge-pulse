#!/usr/bin/env node
/**
 * 登录闭环验证（Chromium + 真实 HTTP + 真实数据库）
 *
 * 覆盖：
 *  A0  页面实际请求的 API 地址 == 运行时配置 `fp-runtime.json`（不再是旧构建端口）
 *  A1  正确凭据 → POST /auth/login 200，且请求打到运行时配置的端口
 *  A2  获得正式 Cookie 会话（HttpOnly）
 *  A3  刷新后 /auth/session 200，仍在工作区（会话可恢复）
 *  A4  只读账号作用域：已授权设备非 403、越权设备 403、业务写 403
 *  B1  账号不存在/口令错误 → 401，提示"账号或密码不正确"（不再误报网络故障）
 *  C1  `--expect-down`：API 停掉时提示"后端不可达"，且**不**误报为跨域问题
 *  C2  `--expect-cors`：页面 Origin 不在白名单时提示"跨域被拦截"
 *
 * 用法：
 *   UI_BASE=http://localhost:5279 UI_SUBJECT=acct:demo-viewer UI_PASSWORD=... node scripts/verify-login-closure.mjs
 *   UI_BASE=http://localhost:5279 node scripts/verify-login-closure.mjs --expect-down
 *
 * 说明：脚本只做登录与只读查询 + 一次被拒的写请求（403 反例），不写业务数据。
 */
import { chromium } from 'playwright'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'

const UI = process.env.UI_BASE ?? 'http://localhost:5279'
const SUBJECT = process.env.UI_SUBJECT ?? 'acct:demo-viewer'
const PASSWORD = process.env.UI_PASSWORD ?? (existsSync('.run/local-viewer-password.txt') ? readFileSync('.run/local-viewer-password.txt', 'utf8').trim() : '')
const SHOT_DIR = process.env.UI_SHOT_DIR ?? 'docs/screenshots'
const mode = process.argv.includes('--expect-down') ? 'down' : process.argv.includes('--expect-cors') ? 'cors' : 'normal'
mkdirSync(SHOT_DIR, { recursive: true })

const results = []
const ok = (id, name, pass, detail) => {
  results.push({ id, pass })
  console.log(`${pass ? 'PASS' : 'FAIL'} ${id} ${name}${detail ? ` — ${detail}` : ''}`)
}

const cache = `${process.env.HOME}/Library/Caches/ms-playwright`
const exe = ['chromium-1234', 'chromium-1223', 'chromium-1217']
  .map((name) => `${cache}/${name}/chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`)
  .find((path) => existsSync(path))

const browser = await chromium.launch({ ...(exe ? { executablePath: exe } : {}), headless: true })
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
const page = await context.newPage()
const api = []
page.on('request', (request) => {
  if (/\/api\/v1\//.test(request.url())) api.push(`${request.method()} ${request.url()}`)
})
page.on('response', (response) => {
  if (/\/api\/v1\//.test(response.url())) api.push(`  → ${response.status()} ${response.url().replace(/^http:\/\/[^/]+/, '')}`)
})
page.on('requestfailed', (request) => {
  if (/\/api\/v1\//.test(request.url())) api.push(`  ✗ ${request.url()} ${request.failure()?.errorText ?? ''}`)
})

const errorBox = async () => ((await page.textContent('[data-testid=login-error]').catch(() => '')) ?? '').trim()

try {
  await page.goto(`${UI}/#/login`, { waitUntil: 'domcontentloaded' })
  await page.waitForTimeout(1500)

  if (mode === 'down') {
    await page.fill('[data-testid=login-subject]', SUBJECT)
    await page.fill('[data-testid=login-password]', 'x'.repeat(12))
    await page.click('[data-testid=login-submit]')
    await page.waitForTimeout(4000)
    const text = await errorBox()
    ok('C1', 'API 不可用 → 提示"后端不可达"（不误报跨域）', /不可达/.test(text) && !/跨域/.test(text), text.slice(0, 110))
    await page.screenshot({ path: `${SHOT_DIR}/login-diag-api-down.png` })
  } else if (mode === 'cors') {
    await page.fill('[data-testid=login-subject]', SUBJECT)
    await page.fill('[data-testid=login-password]', 'x'.repeat(12))
    await page.click('[data-testid=login-submit]')
    await page.waitForTimeout(4000)
    const text = await errorBox()
    ok('C2', '来源不在白名单 → 提示"跨域被拦截"并给出地址建议', /跨域被拦截/.test(text) && /127\.0\.0\.1/.test(text), text.slice(0, 120))
    await page.screenshot({ path: `${SHOT_DIR}/login-diag-cors.png` })
  } else {
    // A0 运行时 API 地址
    const runtime = await page.evaluate(async () => {
      try {
        const response = await fetch('/fp-runtime.json', { cache: 'no-store' })
        if (!response.ok || !/json/.test(response.headers.get('content-type') ?? '')) return { apiBase: '' }
        return await response.json()
      } catch {
        return { apiBase: '' }
      }
    })
    const runtimeBase = typeof runtime?.apiBase === 'string' ? runtime.apiBase : ''
    const runtimePort = runtimeBase.match(/:(\d+)$/)?.[1] ?? ''
    const observedHosts = [...new Set(api.filter((line) => line.startsWith('GET') || line.startsWith('POST')).map((line) => line.split(' ')[1].replace(/\/api\/v1\/.*/, '')))]
    ok('A0', 'UI 请求地址 == 运行时配置（不受旧构建端口影响）',
      runtimePort.length > 0 && observedHosts.length > 0 && observedHosts.every((host) => host.endsWith(`:${runtimePort}`)),
      `runtime=${runtimeBase} 观察到=${observedHosts.join(',')}`)

    // B1 错误凭据在前（避免先登录）
    await page.fill('[data-testid=login-subject]', SUBJECT)
    await page.fill('[data-testid=login-password]', 'deliberately-wrong-password')
    await page.click('[data-testid=login-submit]')
    await page.waitForSelector('[data-testid=login-error]', { timeout: 20_000 })
    const bad = await errorBox()
    ok('B1', '错误凭据 → 401 且提示"账号或密码不正确"', /账号或密码不正确/.test(bad) && api.some((line) => /→ 401 .*auth\/login/.test(line)), bad.slice(0, 40))
    await page.screenshot({ path: `${SHOT_DIR}/login-diag-bad-credentials.png` })

    // A1–A4 正确凭据
    if (PASSWORD.length === 0) throw new Error('缺少 UI_PASSWORD 或 .run/local-viewer-password.txt')
    await page.fill('[data-testid=login-password]', PASSWORD)
    await page.click('[data-testid=login-submit]')
    await page.waitForTimeout(4000)
    ok('A1', '正确凭据登录 200 并进入工作区',
      api.some((line) => /→ 200 .*auth\/login/.test(line)) && page.url().includes('#/overview'),
      `${api.filter((line) => /→ .*auth\/login/.test(line)).pop() ?? ''} url=${page.url()}`)
    ok('A2', '获得正式 Cookie 会话', (await context.cookies()).some((cookie) => cookie.name === 'forgepulse_session'),
      (await context.cookies()).map((cookie) => cookie.name).join(','))

    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(2500)
    ok('A3', '刷新后会话恢复（/auth/session 200）',
      api.some((line) => /→ 200 .*auth\/session/.test(line)) && !page.url().includes('#/login'), page.url())

    const scope = await page.evaluate(async () => {
      const host = location.hostname
      const runtime = await (await fetch('/fp-runtime.json', { cache: 'no-store' })).json()
      // 与前端 getApiBase() 的环回别名对齐规则一致：页面与 API 都是环回时用页面 Host（同站才带 Strict Cookie）
      let raw = typeof runtime?.apiBase === 'string' ? runtime.apiBase : ''
      if (raw.length === 0) {
        // 运行时配置缺失（例如 dist 刚被重建）：退回同源猜测不可靠，直接用页面已发出的请求目标
        raw = `http://${host}:${location.port === '5279' ? 8104 : location.port}`
      }
      const loopback = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
      const base = (() => {
        try {
          const url = new URL(raw)
          if (loopback.has(url.hostname) && loopback.has(host) && url.hostname !== host) url.hostname = host
          return url.toString().replace(/\/+$/, '')
        } catch {
          return raw
        }
      })()
      const at = Date.now()
      return {
        granted: (await fetch(`${base}/api/v1/business/equipment/press01/oee-evaluations?at=${at}`, { credentials: 'include' })).status,
        forbidden: (await fetch(`${base}/api/v1/business/equipment/press02/oee-evaluations?at=${at}`, { credentials: 'include' })).status,
        write: (await fetch(`${base}/api/v1/business/facts`, {
          method: 'POST', credentials: 'include',
          headers: { 'content-type': 'application/json', 'x-forgepulse-csrf': '1' },
          body: JSON.stringify({ equipmentId: 'press01', kind: 'shift.occurrence', payload: { shiftId: 's1', startsAt: at - 1000, endsAt: at }, effectiveFrom: at - 1000, effectiveTo: null, reason: 'login-closure 只读反例' }),
        })).status,
      }
    })
    ok('A4', '只读账号：已授权设备非 403 / 越权 403 / 写 403',
      scope.granted !== 403 && scope.forbidden === 403 && scope.write === 403, JSON.stringify(scope))
    await page.screenshot({ path: `${SHOT_DIR}/login-fixed-overview.png` })
  }
} catch (error) {
  ok('X', '执行未完成', false, String(error?.message ?? error))
} finally {
  await browser.close()
  const bad = results.filter((entry) => !entry.pass)
  console.log(`\n=== ${results.length - bad.length}/${results.length} PASS (mode=${mode}) ===`)
  process.exit(bad.length === 0 ? 0 : 1)
}
