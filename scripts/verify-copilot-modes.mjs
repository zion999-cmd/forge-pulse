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
  await page.waitForSelector('[data-testid=copilot-dock-msg-assistant]', { timeout: 25_000 })
  const assistantMsgs = await page.locator('[data-testid=copilot-dock-msg-assistant]').count()
  await page.screenshot({ path: `${SHOTS}/dock-open-desktop.png`, fullPage: false })
  check('U1', clicksOk && toggles >= 20 && assistantMsgs >= 1, `开合次数=${toggles}；全部点击成功=${clicksOk}${failedStep ? `；失败点 ${failedStep}` : ''}；助手回复条数=${assistantMsgs}`)

  // ---- U2：完整视图 ----
  await page.click('[data-testid=copilot-dock-fullview]')
  await page.waitForFunction(() => location.hash.startsWith('#/copilot'), { timeout: 10_000 })
  // 谓词等待：完整视图页面已渲染，且侧边浮层/入口确实消失（不依赖固定等待）
  await page.waitForSelector('[data-testid=copilot-workspace]', { timeout: 10_000 })
  await page.waitForFunction(
    () => document.querySelectorAll('[data-testid=copilot-dock-panel]').length === 0 && document.querySelectorAll('[data-testid=copilot-dock-trigger]').length === 0,
    { timeout: 10_000 },
  )
  const full = await state(page)
  const fullHasPage = (await page.locator('[data-testid=copilot-workspace]').count()) > 0
  await page.screenshot({ path: `${SHOTS}/full-view-desktop.png`, fullPage: false })
  // 完整视图里的主内容区可交互：点击页面内元素（若被浮层覆盖会点到浮层）
  const centerClickable = await page.evaluate(() => {
    const el = document.elementFromPoint(window.innerWidth / 2, window.innerHeight / 2)
    return !el?.closest('[data-testid=copilot-dock-panel]')
  })
  // 返回工作区后入口应重新出现
  await page.locator('nav a', { hasText: '设备与采集' }).first().click()
  await page.waitForSelector('[data-testid=copilot-dock-trigger]', { timeout: 10_000 })
  const back = await state(page)
  check(
    'U2',
    full.dock === 0 && full.trigger === 0 && full.centerInsideDock === false && centerClickable && fullHasPage && back.trigger === 1,
    `完整视图：浮层=${full.dock}、入口=${full.trigger}、中心被浮层覆盖=${full.centerInsideDock}、页面已渲染=${fullHasPage}；返回工作区后入口=${back.trigger}`,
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
