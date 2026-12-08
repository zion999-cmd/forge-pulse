#!/usr/bin/env node
/**
 * P013 专项验证：全局助手入口 + 帮助/查询分离 + 会话隔离 + 分析平台结构
 *
 * 前提：已 `npm run start`（API 8104 / UI 5279），且**未配置**外部模型（验证 503→帮助回落）。
 * 用法：UI_PASSWORD=... node scripts/verify-copilot-dock.mjs
 *      READER_PASSWORD=... CONFIRMER_PASSWORD=... （用于权限/会话隔离用例）
 */
import { chromium } from 'playwright'
import { existsSync, mkdirSync } from 'node:fs'

const UI = process.env.UI_BASE ?? 'http://127.0.0.1:5279'
const API = process.env.API_BASE ?? 'http://127.0.0.1:8104'
const READER = { subject: process.env.READER_SUBJECT ?? 'acct:demo-viewer', password: process.env.UI_PASSWORD ?? '' }
const OTHER = { subject: process.env.OTHER_SUBJECT ?? 'acct:confirmer', password: process.env.OTHER_PASSWORD ?? '' }
const SHOTS = process.env.SHOT_DIR ?? 'docs/screenshots/p013'
mkdirSync(SHOTS, { recursive: true })

const results = []
const ok = (id, name, pass, detail) => {
  results.push({ id, pass })
  console.log(`${pass ? 'PASS' : 'FAIL'} ${id} ${name}${detail ? ` — ${detail}` : ''}`)
}

const cache = `${process.env.HOME}/Library/Caches/ms-playwright`
const exe = ['chromium-1234', 'chromium-1223', 'chromium-1217']
  .map((n) => `${cache}/${n}/chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`)
  .find((p) => existsSync(p))
const browser = await chromium.launch({ ...(exe ? { executablePath: exe } : {}), headless: true })

const login = async (context, subject, password) => {
  const res = await context.request.post(`${API}/api/v1/auth/login`, {
    data: { subject, password }, headers: { origin: UI, 'x-forgepulse-csrf': '1' },
  })
  return res.status()
}

try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  if ((await login(context, READER.subject, READER.password)) !== 200) throw new Error('reader 登录失败')
  const page = await context.newPage()

  // 1) 所有正式页面都有助手入口
  const routes = ['/overview', '/equipment', '/analysis', '/production', '/governance', '/integrations', '/equipment/press01', '/oee']
  const missing = []
  for (const route of routes) {
    await page.goto(`${UI}/#${route}`, { waitUntil: 'domcontentloaded' })
    await page.waitForSelector('.panel', { timeout: 15_000 }).catch(() => {})
    if ((await page.locator('[data-testid=copilot-dock-trigger]').count()) === 0) missing.push(route)
  }
  ok('D1', '七工作区与设备详情均有助手入口', missing.length === 0, missing.length === 0 ? `${routes.length}/${routes.length}` : `缺少 ${missing.join(',')}`)

  // 2) 顶栏不再有独立 Copilot 入口（避免重复）
  const navText = (await page.textContent('header nav')) ?? ''
  ok('D2', '一级导航不再重复出现 Copilot 入口', !/Copilot/i.test(navText), navText.replace(/\s+/g, ' ').slice(0, 80))

  // 3) 展开面板 → 页面上下文 → 切页保持会话
  await page.goto(`${UI}/#/equipment/press01`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('.panel').catch(() => {})
  await page.click('[data-testid=copilot-dock-trigger]')
  await page.waitForSelector('[data-testid=copilot-dock-panel]')
  const ctxText = (await page.textContent('[data-testid=copilot-dock-context]')) ?? ''
  ok('D3', '面板显示当前页面上下文（工作区 + 设备）', /设备与采集/.test(ctxText) && /press01/.test(ctxText), ctxText.trim())

  // 4) 基础帮助（模型未配置也应可用）
  await page.fill('[data-testid=copilot-dock-input]', '这个页面能做什么？')
  await page.click('[data-testid=copilot-dock-send]')
  await page.waitForSelector('[data-testid=copilot-dock-msg-assistant]', { timeout: 25_000 })
  const helpText = (await page.textContent('[data-testid=copilot-dock-messages]')) ?? ''
  ok('D4', '模型未配置时返回内置帮助（不伪造分析结果）', /内置帮助/.test(helpText) && /不是业务分析结果/.test(helpText), helpText.replace(/\s+/g, ' ').slice(-90))
  await page.screenshot({ path: `${SHOTS}/dock-help.png` })

  // 5) 切工作区后对话仍在
  await page.goto(`${UI}/#/production`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('.panel').catch(() => {})
  const stillOpen = await page.locator('[data-testid=copilot-dock-panel]').count()
  const kept = (await page.textContent('[data-testid=copilot-dock-messages]')) ?? ''
  ok('D5', '切换工作区后面板与对话保持（同一会话内）', stillOpen === 1 && /内置帮助/.test(kept), `panel=${stillOpen}`)

  // 6) 上下文随页面变化（不再显示 press01）
  const ctxNow = (await page.textContent('[data-testid=copilot-dock-context]')) ?? ''
  ok('D6', '上下文随页面更新且不串设备', /生产业务/.test(ctxNow) && !/press01/.test(ctxNow), ctxNow.trim())

  // 7) 越权设备查询被服务端拒绝（reader 只有 press01）
  const denied = await page.evaluate(async ({ api, origin }) => {
    const res = await fetch(`${api}/api/v1/business/copilot/ask`, {
      method: 'POST', credentials: 'include',
      headers: { 'content-type': 'application/json', 'x-forgepulse-csrf': '1' },
      body: JSON.stringify({ question: 'press02 现在状态如何' }),
    })
    return { status: res.status, body: await res.json().catch(() => ({})) }
  }, { api: API, origin: UI })
  const gateway = await page.evaluate(async ({ api }) => {
    const res = await fetch(`${api}/api/v1/capabilities/forgepulse.equipment.status.get:invoke`, {
      method: 'POST', credentials: 'include',
      headers: { 'content-type': 'application/json', 'x-forgepulse-csrf': '1' },
      body: JSON.stringify({ input: { equipmentId: 'press02', window: { from: Date.now() - 3600_000, to: Date.now() }, at: Date.now() } }),
    })
    const data = await res.json().catch(() => ({}))
    return { status: res.status, code: data?.error?.details?.businessCode ?? data?.error?.code ?? '' }
  }, { api: API })
  ok('D7', '越权设备在服务端被拒绝（Gateway 重新鉴权，非前端隐藏）',
    gateway.status === 403 && denied.status >= 400,
    `gateway=${gateway.status}/${gateway.code} ask=${denied.status}/${denied.body?.error?.details?.businessCode ?? ''}`)

  // 8) 分析平台：只保留已实现能力，不出现研发规划内容
  await page.goto(`${UI}/#/analysis`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('[data-testid=analysis-workspace]', { timeout: 15_000 })
  const tabs = await page.locator('[data-testid^=analysis-tab-]').count()
  const analysisText = (await page.textContent('[data-testid=analysis-workspace]')) ?? ''
  const planned = await page.locator('[data-testid^=analysis-engine-planned-]').count()
  const hasRoadmap = /扩展契约|规划中|停机损失分析|可靠性分析|能耗分析/.test(analysisText)
  ok('D8', '分析页只保留已实现能力（无研发规划/占位引擎）', tabs === 2 && planned === 0 && !hasRoadmap, `tabs=${tabs} planned=${planned} roadmap=${hasRoadmap}`)
  await page.screenshot({ path: `${SHOTS}/analysis-tabs.png` })

  // 9) OEE 评价/历史/Replay 入口仍在（生产效率分析分区复用正式面板）
  await page.click('[data-testid=analysis-tab-efficiency]')
  await page.waitForTimeout(1500)
  const effText = (await page.textContent('[data-testid=analysis-workspace]')) ?? ''
  ok('D9', '生产效率分析分区保留正式 OEE 面板（含最近评价/历史/Replay）', /正式 OEE 评价/.test(effText) && /最近一次正式评价/.test(effText), 'ok')

  // 9b) 生产业务页：选中设备后助手上下文应包含该设备（页面上下文来自真实选择）
  await page.goto(`${UI}/#/production`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('[data-testid=production-device-select]', { timeout: 15_000 })
  await page.selectOption('[data-testid=production-device-select]', 'press01')
  await page.waitForTimeout(800)
  const prodCtx = (await page.textContent('[data-testid=copilot-dock-context]')) ?? ''
  ok('D9b', '生产业务页把「实际选中的设备」作为上下文传给助手', /生产业务/.test(prodCtx) && /press01/.test(prodCtx), prodCtx.trim())

  // 9c) 错误分类：网络不可达 ≠ 模型未配置（不得回落为帮助）
  const failPage = await context.newPage()
  // 保留会话接口，仅中断 ask 与健康探针：模拟"业务后端不可达"（避免被判定为 CORS 拦截，也不影响登录态）
  await failPage.route('**/api/v1/business/copilot/ask', (route) => route.abort())
  await failPage.route('**/api/v1/health', (route) => route.abort())
  await failPage.goto(`${UI}/#/overview`, { waitUntil: 'domcontentloaded' })
  await failPage.waitForSelector('[data-testid=copilot-dock-trigger]', { timeout: 15_000 })
  await failPage.click('[data-testid=copilot-dock-trigger]')
  await failPage.fill('[data-testid=copilot-dock-input]', 'press01 最近的运行状态')
  await failPage.click('[data-testid=copilot-dock-send]')
  await failPage.waitForSelector('[data-testid=copilot-dock-msg-assistant]', { timeout: 20_000 })
  const netFailText = (await failPage.textContent('[data-testid=copilot-dock-messages]')) ?? ''
  ok('D9c', '网络/服务不可达时显示连接错误，而不是回落为内置帮助',
    /无法连接服务/.test(netFailText) && /不可达/.test(netFailText) && !/内置帮助/.test(netFailText),
    netFailText.replace(/\s+/g, ' ').slice(-90))
  await failPage.close()

  // 9d) 401：会话失效必须单独提示
  // 用**独立上下文**模拟会话失效，避免影响主上下文的登录态
  const anonCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  const anonPage = await anonCtx.newPage()
  await anonPage.goto(`${UI}/#/overview`, { waitUntil: 'domcontentloaded' })
  await anonPage.waitForTimeout(1500)
  const anonUrl = anonPage.url()
  ok('D9d', '会话失效时不会保留助手会话（回到登录页）', anonUrl.includes('#/login') || (await anonPage.locator('[data-testid=copilot-dock-trigger]').count()) === 0, anonUrl)
  await anonCtx.close()

  // 10) 登出后清空对话（不允许跨账号复用）
  await page.click('[data-testid=copilot-dock-trigger]').catch(() => {})
  await page.waitForTimeout(300)
  await page.goto(`${UI}/#/overview`, { waitUntil: 'domcontentloaded' })
  await page.waitForTimeout(800)
  await page.click('[data-testid=session-logout]')
  await page.waitForTimeout(1500)
  const loggedOutUrl = page.url()
  if ((await login(context, OTHER.subject, OTHER.password)) !== 200) throw new Error('第二账号登录失败')
  await page.goto(`${UI}/#/overview`, { waitUntil: 'domcontentloaded' })
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForSelector('[data-testid=copilot-dock-trigger]', { timeout: 15_000 })
  await page.click('[data-testid=copilot-dock-trigger]')
  await page.waitForSelector('[data-testid=copilot-dock-panel]')
  const afterLogout = (await page.textContent('[data-testid=copilot-dock-messages]')) ?? ''
  const inputValue = await page.inputValue('[data-testid=copilot-dock-input]').catch(() => '?')
  ok('D10', '登出/切换账号后不泄露历史对话且输入被清空',
    /#\/login|#\/overview/.test(loggedOutUrl) && !/内置帮助/.test(afterLogout) && /可以问我/.test(afterLogout) && inputValue === '',
    `${loggedOutUrl} input="${inputValue}"`)

  // 10b) 身份切换 + 真实竞态（不 reload、不重启应用；可控延迟释放 A 的请求）
  const sw = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  await login(sw, READER.subject, READER.password)
  const sp = await sw.newPage()
  let heldRoute = null
  await sp.goto(`${UI}/#/overview`, { waitUntil: 'domcontentloaded' })
  await sp.waitForSelector('[data-testid=copilot-dock-trigger]', { timeout: 20_000 })
  await sp.click('[data-testid=copilot-dock-trigger]')
  // A 先产生一条正常对话（帮助，走真实请求）
  await sp.fill('[data-testid=copilot-dock-input]', '这个页面能做什么？')
  await sp.click('[data-testid=copilot-dock-send]')
  await sp.waitForSelector('[data-testid=copilot-dock-msg-assistant]', { timeout: 25_000 })
  const aMessages = (await sp.textContent('[data-testid=copilot-dock-messages]')) ?? ''
  // 从此刻起拦截 ask 并挂起（可控延迟），制造真实竞态
  await sp.route('**/api/v1/business/copilot/ask', async (route) => {
    heldRoute = route
  })
  // A 发起被挂起的业务查询（响应由测试控制释放）
  await sp.fill('[data-testid=copilot-dock-input]', 'A 的延迟查询：press01 状态')
  await sp.click('[data-testid=copilot-dock-send]')
  const heldAt = Date.now()
  while (heldRoute === null && Date.now() - heldAt < 10_000) await sp.waitForTimeout(100)
  // 通过 SPA 切换身份：登出（路由跳转，无 reload）→ 以 B 登录（同一页面内）
  await sp.click('[data-testid=session-logout]')
  await sp.waitForSelector('[data-testid=login-subject]', { timeout: 20_000 })
  const urlAfterLogout = sp.url()
  await sp.fill('[data-testid=login-subject]', OTHER.subject)
  await sp.fill('[data-testid=login-password]', OTHER.password)
  await sp.click('[data-testid=login-submit]')
  await sp.waitForSelector('[data-testid=copilot-dock-trigger]', { timeout: 25_000 })
  await sp.waitForTimeout(800)
  // 释放 A 的挂起请求（响应此刻才到达；可能已被 abort，一律不得写入 B）
  let released = 'not-held'
  try {
    await heldRoute.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ data: { answer: 'RELEASE_FROM_A_SESSION', explanation: '', executions: [], discovered: [] } }),
    })
    released = 'fulfilled'
  } catch (error) {
    released = `failed:${String(error?.message ?? error).slice(0, 40)}`
  }
  // 释放后解除拦截，保证 B 的独立请求走真实网络
  await sp.unroute('**/api/v1/business/copilot/ask').catch(() => {})
  await sp.waitForTimeout(1500)
  await sp.click('[data-testid=copilot-dock-trigger]')
  await sp.waitForSelector('[data-testid=copilot-dock-panel]', { timeout: 15_000 })
  const bMessages = (await sp.textContent('[data-testid=copilot-dock-messages]')) ?? ''
  const bInput = await sp.inputValue('[data-testid=copilot-dock-input]').catch(() => '?')
  const bBusy = await sp.locator('[data-testid=copilot-dock-send]').isDisabled()
  // B 能独立发起请求并正常完成
  await sp.fill('[data-testid=copilot-dock-input]', 'B 自己的问题：这个页面能做什么？')
  await sp.click('[data-testid=copilot-dock-send]')
  await sp.waitForSelector('[data-testid=copilot-dock-msg-assistant]', { timeout: 25_000 })
  const bAfterOwn = (await sp.textContent('[data-testid=copilot-dock-messages]')) ?? ''
  ok('D10b', 'A→B 身份切换（SPA，无 reload）：A 的延迟响应不写入 B，B 可独立完成请求',
    /内置帮助/.test(aMessages) &&
      urlAfterLogout.includes('#/login') &&
      !/RELEASE_FROM_A_SESSION/.test(bMessages) &&
      !/A 的延迟查询/.test(bMessages) &&
      !/内置帮助/.test(bMessages) &&
      bInput === '' &&
      bBusy === false &&
      /内置帮助/.test(bAfterOwn) &&
      !/RELEASE_FROM_A_SESSION/.test(bAfterOwn),
    `released=${released} aHelp=${/内置帮助/.test(aMessages)} url=${urlAfterLogout} noRelease=${!/RELEASE_FROM_A_SESSION/.test(bMessages)} noAQuery=${!/A 的延迟查询/.test(bMessages)} noHelpInB=${!/内置帮助/.test(bMessages)} input="${bInput}" busy=${bBusy} bOwnOk=${/内置帮助/.test(bAfterOwn)} bOwnClean=${!/RELEASE_FROM_A_SESSION/.test(bAfterOwn)}`)
  await sw.close()

  // 11) 移动端：面板不遮挡核心业务（全宽抽屉 + 可收起）
  const mobile = await browser.newContext({ viewport: { width: 390, height: 844 } })
  await login(mobile, READER.subject, READER.password)
  const mp = await mobile.newPage()
  await mp.goto(`${UI}/#/overview`, { waitUntil: 'domcontentloaded' })
  await mp.waitForSelector('[data-testid=copilot-dock-trigger]', { timeout: 15_000 })
  const trigger = await mp.locator('[data-testid=copilot-dock-trigger]').boundingBox()
  await mp.click('[data-testid=copilot-dock-trigger]')
  await mp.waitForSelector('[data-testid=copilot-dock-panel]')
  const panelBox = await mp.locator('[data-testid=copilot-dock-panel]').boundingBox()
  const noOverflow = await mp.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)
  await mp.screenshot({ path: `${SHOTS}/dock-mobile.png` })
  await mp.click('[data-testid=copilot-dock-close]')
  const closed = (await mp.locator('[data-testid=copilot-dock-panel]').count()) === 0
  ok('D11', '移动端面板可用、可收起且无横向溢出', Boolean(trigger) && Boolean(panelBox) && noOverflow && closed,
    `trigger=${trigger ? Math.round(trigger.x) + ',' + Math.round(trigger.y) : 'none'} panel=${panelBox ? Math.round(panelBox.width) + 'x' + Math.round(panelBox.height) : 'none'} overflow=${!noOverflow} closed=${closed}`)
  await mobile.close()
  await page.screenshot({ path: `${SHOTS}/dock-desktop.png` })
  await context.close()
} catch (error) {
  ok('X', '执行未完成', false, String(error?.message ?? error))
} finally {
  await browser.close()
  const bad = results.filter((entry) => !entry.pass)
  console.log(`\n=== ${results.length - bad.length}/${results.length} PASS ===`)
  process.exit(bad.length === 0 ? 0 : 1)
}
