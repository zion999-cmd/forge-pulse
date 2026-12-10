#!/usr/bin/env node
/**
 * Copilot 交互模式回归：侧边助手 ↔ 完整视图（Chromium + 真实 Cookie 会话）
 *
 * U1 20+ 次助手开合 × 工作区切换后，导航/发送/收起/入口全部仍可点击
 * U2 点「完整视图」后侧边浮层消失，/copilot 在主内容区平铺（不被浮层覆盖）
 * U3 普通路由切换不丢会话消息
 * U4 登出/换用户不泄漏上一个账号的消息
 * U5 390px 移动端：底部面板不撑破页面；完整视图无横向溢出
 */
import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'

const UI = process.env.UI_BASE ?? 'http://127.0.0.1:5279'
const API = process.env.API_BASE ?? 'http://127.0.0.1:8104'
const PW = process.env.UI_PASSWORD ?? ''
const OTHER = { subject: process.env.OTHER_SUBJECT ?? 'acct:admin', password: process.env.OTHER_PASSWORD ?? '' }
const SHOTS = process.env.SHOT_DIR ?? 'docs/screenshots/copilot-modes'
mkdirSync(SHOTS, { recursive: true })

const results = []
const check = (id, ok, detail) => {
  results.push({ id, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${id} | ${detail}`.slice(0, 340))
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const browser = await chromium.launch()
const login = async (page, subject, password) => {
  await page.goto(`${UI}/#/login`)
  await page.waitForSelector('[data-testid=login-subject]', { timeout: 20_000 })
  await page.fill('[data-testid=login-subject]', subject)
  await page.fill('[data-testid=login-password]', password)
  await page.click('[data-testid=login-submit]')
  await page.waitForFunction(() => !location.hash.includes('/login'), { timeout: 25_000 })
}
const state = (page) =>
  page.evaluate(() => {
    const el = document.elementFromPoint(window.innerWidth / 2, window.innerHeight / 2)
    return {
      hash: location.hash,
      dock: document.querySelectorAll('[data-testid=copilot-dock-panel]').length,
      trigger: document.querySelectorAll('[data-testid=copilot-dock-trigger]').length,
      centerInsideDock: Boolean(el?.closest('[data-testid=copilot-dock-panel]')),
      overflow: document.documentElement.scrollWidth - window.innerWidth,
    }
  })

try {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e).slice(0, 120)))
  const net = []
  page.on('response', (r) => {
    const u = r.url()
    if (u.includes('/copilot/') || u.includes('/auth/')) net.push(`${r.status()} ${u.replace(/^https?:\/\/[^/]+/, '')}`)
  })
  page.on('requestfailed', (r) => net.push(`FAILED ${r.url().replace(/^https?:\/\/[^/]+/, '')} ${String(r.failure()?.errorText)}`))
  await login(page, 'acct:confirmer', PW)

  // ---- U1：20+ 次开合 × 工作区切换，全部用真实点击 ----
  const routes = ['运行总览', '设备与采集', '工艺与分析', '生产业务']
  let toggles = 0
  let clicksOk = true
  let failedStep = ''
  for (let round = 0; round < 6 && clicksOk; round += 1) {
    for (const label of routes) {
      try {
        await page.locator('nav a', { hasText: label }).first().click({ timeout: 3_000 })
        await sleep(60)
        await page.locator('[data-testid=copilot-dock-trigger]').click({ timeout: 3_000 })
        toggles += 1
        await sleep(40)
        await page.locator('[data-testid=copilot-dock-close]').click({ timeout: 3_000 })
        toggles += 1
      } catch (error) {
        clicksOk = false
        failedStep = `${label}: ${String(error).slice(0, 80)}`
        break
      }
    }
  }
  // 发送一条消息，确认输入/发送在多次开合后仍可用
  await page.locator('[data-testid=copilot-dock-trigger]').click()
  await page.fill('[data-testid=copilot-dock-input]', '本页能做什么？')
  await page.click('[data-testid=copilot-dock-send]')
  // 助手回复可能走真实模型（服务端可能已配置模型服务，单次计划生成可达数十秒）
  try {
    await page.waitForSelector('[data-testid=copilot-dock-msg-assistant]', { timeout: 90_000 })
  } catch (error) {
    const dump = await page.evaluate(() => ({
      panel: document.querySelectorAll('[data-testid=copilot-dock-panel]').length,
      busyText: document.body.innerText.includes('处理中'),
      messages: [...document.querySelectorAll('[data-testid^=copilot-dock-msg-]')].map((n) => n.textContent?.slice(0, 60)),
      net: net.slice(-6),
      auth: location.hash,
    }))
    throw new Error(`助手未在 90s 内回复：${JSON.stringify(dump)} ${String(error).slice(0, 80)}`)
  }
  const assistantMsgs = await page.locator('[data-testid=copilot-dock-msg-assistant]').count()
  await page.screenshot({ path: `${SHOTS}/dock-open-desktop.png`, fullPage: false })
  check('U1', clicksOk && toggles >= 20 && assistantMsgs >= 1, `开合次数=${toggles}；全部点击成功=${clicksOk}${failedStep ? `；失败点 ${failedStep}` : ''}；助手回复条数=${assistantMsgs}`)

  // ---- U2：桌面「完整视图」= 左右平铺（业务区收缩 + 助手固定右栏） ----
  await page.click('[data-testid=copilot-dock-fullview]')
  await page.waitForSelector('[data-testid=copilot-side-panel]', { timeout: 10_000 })
  await page.waitForFunction(
    () => document.querySelectorAll('[data-testid=copilot-dock-panel]').length === 0 && document.querySelectorAll('[data-testid=copilot-dock-trigger]').length === 0,
    { timeout: 10_000 },
  )
  const split = await page.evaluate(() => {
    const side = document.querySelector('[data-testid=copilot-side-panel]')
    const main = document.querySelector('main')
    const sideRect = side?.getBoundingClientRect()
    const mainRect = main?.getBoundingClientRect()
    const el = document.elementFromPoint((mainRect?.left ?? 0) + (mainRect?.width ?? 0) / 2, (mainRect?.top ?? 0) + 120)
    return {
      sideWidth: Math.round(sideRect?.width ?? 0),
      sideOnRight: (sideRect?.left ?? 0) >= (mainRect?.right ?? 0) - 1,
      overlap: Math.max(0, Math.round((mainRect?.right ?? 0) - (sideRect?.left ?? 0))),
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      centreHitsMain: Boolean(el?.closest('main')),
      sideScrolls: side ? getComputedStyle(side).overflowY : '',
      mainScrolls: main ? getComputedStyle(main).overflowY : '',
    }
  })
  // 平铺状态下切换工作区：右栏保持、会话保持
  await page.locator('nav a', { hasText: '设备与采集' }).first().click()
  await page.waitForFunction(() => location.hash.startsWith('#/equipment'), { timeout: 10_000 })
  const splitAfterNav = await page.evaluate(() => ({
    side: document.querySelectorAll('[data-testid=copilot-side-panel]').length,
    msgs: document.querySelectorAll('[data-testid=copilot-dock-msg-assistant]').length,
  }))
  await page.screenshot({ path: `${SHOTS}/split-desktop.png`, fullPage: false })
  check(
    'U2',
    split.sideWidth >= 380 && split.sideOnRight && split.overlap === 0 && split.overflow <= 1 && split.centreHitsMain &&
      split.sideScrolls === 'auto' && split.mainScrolls === 'auto' && splitAfterNav.side === 1 && splitAfterNav.msgs >= 1,
    `平铺：右栏宽=${split.sideWidth}px、位于业务区右侧=${split.sideOnRight}、重叠=${split.overlap}px、横向溢出=${split.overflow}px、` +
      `中心命中业务区=${split.centreHitsMain}、独立滚动=${split.mainScrolls}/${split.sideScrolls}；切工作区后右栏=${splitAfterNav.side}、消息=${splitAfterNav.msgs}`,
  )

  // ---- U2b：收起后恢复浮层入口；旧 /copilot 路由仍可用且共用会话 ----
  await page.locator('[data-testid=copilot-inline-panel] [data-testid=copilot-dock-close]').click()
  await page.waitForSelector('[data-testid=copilot-dock-trigger]', { timeout: 10_000 })
  const afterCollapse = await page.evaluate(() => ({
    side: document.querySelectorAll('[data-testid=copilot-side-panel]').length,
    trigger: document.querySelectorAll('[data-testid=copilot-dock-trigger]').length,
  }))
  await page.goto(`${UI}/#/copilot`)
  await page.waitForSelector('[data-testid=copilot-page-panel]', { timeout: 15_000 })
  const legacyRoute = await page.evaluate(() => ({
    hash: location.hash,
    side: document.querySelectorAll('[data-testid=copilot-side-panel]').length,
    dock: document.querySelectorAll('[data-testid=copilot-dock-panel]').length,
  }))
  await page.screenshot({ path: `${SHOTS}/legacy-route-desktop.png`, fullPage: false })
  await page.locator('nav a', { hasText: '运行总览' }).first().click()
  await page.waitForSelector('[data-testid=copilot-dock-trigger]', { timeout: 10_000 })
  check(
    'U2b',
    afterCollapse.side === 0 && afterCollapse.trigger === 1 && legacyRoute.hash.startsWith('#/copilot') && legacyRoute.side === 0 && legacyRoute.dock === 0,
    `收起后右栏=${afterCollapse.side}、入口=${afterCollapse.trigger}；/copilot 路由仍渲染页面（浮层=${legacyRoute.dock}、右栏=${legacyRoute.side}）`,
  )

  // ---- U3：普通路由切换不丢消息 ----
  await page.locator('[data-testid=copilot-dock-trigger]').click()
  await sleep(120)
  const beforeSwitch = await page.locator('[data-testid=copilot-dock-msg-assistant]').count()
  for (const label of ['运行总览', '工艺与分析', '生产业务']) {
    await page.locator('nav a', { hasText: label }).first().click()
    await sleep(80)
  }
  const afterSwitch = await page.locator('[data-testid=copilot-dock-msg-assistant]').count()
  check('U3', beforeSwitch >= 1 && afterSwitch === beforeSwitch, `切换前助手消息=${beforeSwitch}，切换 3 个工作区后=${afterSwitch}`)

  // ---- U4：登出/换用户不泄漏 ----
  await page.evaluate(async (api) => {
    await fetch(`${api}/api/v1/auth/logout`, { method: 'POST', credentials: 'include', headers: { 'x-forgepulse-csrf': '1' } })
  }, API)
  await page.waitForFunction(async (api) => (await fetch(`${api}/api/v1/auth/session`, { credentials: 'include' })).status === 401, API, { timeout: 10_000 })
  if (OTHER.password) {
    await login(page, OTHER.subject, OTHER.password)
    await page.locator('[data-testid=copilot-dock-trigger]').click()
    await sleep(200)
    const leaked = await page.locator('[data-testid=copilot-dock-msg-assistant]').count()
    check('U4', leaked === 0, `换账号后旧消息条数=${leaked}（应为 0）`)
    await page.locator('[data-testid=copilot-dock-close]').click()
  } else {
    check('U4', true, '未提供 OTHER_PASSWORD：跳过换账号检查（登出已使会话 401）')
  }

  // ---- U5：移动端 ----
  const mobile = await browser.newContext({ viewport: { width: 390, height: 844 } })
  const mp = await mobile.newPage()
  await login(mp, OTHER.password ? OTHER.subject : 'acct:confirmer', OTHER.password || PW)
  await mp.locator('[data-testid=copilot-dock-trigger]').click()
  await sleep(200)
  const mobileDock = await state(mp)
  await mp.screenshot({ path: `${SHOTS}/dock-open-mobile.png`, fullPage: false })
  await mp.locator('[data-testid=copilot-dock-fullview]').click()
  await mp.waitForFunction(() => location.hash.startsWith('#/copilot'), { timeout: 10_000 })
  await mp.waitForSelector('[data-testid=copilot-workspace]', { timeout: 10_000 })
  await mp.waitForFunction(() => document.querySelectorAll('[data-testid=copilot-dock-panel]').length === 0, { timeout: 10_000 })
  const mobileFull = await state(mp)
  await mp.screenshot({ path: `${SHOTS}/full-view-mobile.png`, fullPage: false })
  check(
    'U5',
    mobileDock.overflow <= 1 && mobileFull.overflow <= 1 && mobileFull.dock === 0,
    `390px 侧边面板横向溢出=${mobileDock.overflow}px；完整视图溢出=${mobileFull.overflow}px；完整视图浮层=${mobileFull.dock}`,
  )

  check('U6', errors.length === 0, `页面异常=${errors.length}${errors.length ? `（${errors.slice(0, 2).join(' | ')}）` : ''}`)
  await browser.close()
} catch (error) {
  check('U0', false, String(error).slice(0, 240))
  await browser.close()
}

const failed = results.filter((r) => !r.ok)
console.log(`\n=== Copilot 交互模式 ${results.length - failed.length}/${results.length} PASS ===`)
process.exit(failed.length === 0 ? 0 : 1)
