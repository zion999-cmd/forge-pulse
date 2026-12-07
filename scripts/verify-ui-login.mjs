#!/usr/bin/env node
/**
 * 正式 UI 登录与样式回归（Chromium）
 *
 * 前置：已用 `npm run start` 启动（UI 5279 / API 8104），且目标库有可用账号。
 *
 * 校验：
 *  L1  CSS 资源 200 且被页面加载
 *  L2  登录卡/输入框/按钮样式实际生效（尺寸/圆角/背景）
 *  L3  品牌标识渲染
 *  L4  错误态样式 + 可行动文案（账号或密码不正确）
 *  L5  窄屏（390）无横向溢出
 *  W0  登录成功进入工作区
 *  W-*  总览 / OEE / 生产业务 / Copilot 面板样式正常、无溢出
 *  X1  无 CSS/静态资源加载失败   X2 无脚本控制台错误
 *
 * 用法：
 *   UI_BASE=http://127.0.0.1:5279 UI_SUBJECT=acct:demo-viewer UI_PASSWORD=... node scripts/verify-ui-login.mjs
 * 账号需与**当前运行的数据源**匹配：SQLite 本地库用 §8 初始化的账号，PostgreSQL 用库内已有主体。
 * 截图输出：docs/screenshots/{login-desktop,login-error,login-mobile,ui-check-*}.png
 */
import { chromium } from 'playwright'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'

const UI = process.env.UI_BASE ?? 'http://127.0.0.1:5279'
const SUBJECT = process.env.UI_SUBJECT ?? 'acct:demo-viewer'
const PASSWORD = process.env.UI_PASSWORD ?? (existsSync('.run/local-viewer-password.txt') ? readFileSync('.run/local-viewer-password.txt', 'utf8').trim() : '')
const SHOT_DIR = process.env.UI_SHOT_DIR ?? 'docs/screenshots'
if (PASSWORD.length === 0) {
  console.error('需要 UI_PASSWORD（可用账号口令；脚本不会打印口令）')
  process.exit(2)
}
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
const cssRequests = []
const failed = []
const consoleErrors = []
page.on('response', (response) => {
  const url = response.url()
  if (/\.css(\?|$)/.test(url)) cssRequests.push({ url, status: response.status() })
  if (response.status() >= 400 && !/\/api\/v1\//.test(url)) failed.push(`HTTP ${response.status()} ${url}`)
})
page.on('requestfailed', (request) => {
  if (!/\/api\/v1\//.test(request.url())) failed.push(`FAILED ${request.resourceType()} ${request.url()}`)
})
page.on('console', (message) => {
  if (message.type() === 'error' && !/\/api\/v1\/|Failed to load resource/.test(message.text())) consoleErrors.push(message.text().slice(0, 140))
})

try {
  await page.goto(`${UI}/#/login`, { waitUntil: 'networkidle' })
  await page.waitForSelector('[data-testid=login-subject]', { timeout: 20_000 })
  ok('L1', 'CSS 资源加载成功', cssRequests.length > 0 && cssRequests.every((entry) => entry.status === 200),
    cssRequests.map((entry) => `${entry.status} ${entry.url.split('/').pop()}`).join(', '))

  const card = await page.locator('.login-card').boundingBox()
  const inputStyle = await page.locator('[data-testid=login-subject]').evaluate((el) => {
    const style = getComputedStyle(el)
    return { height: style.height, radius: style.borderRadius, bg: style.backgroundColor }
  })
  const buttonStyle = await page.locator('[data-testid=login-submit]').evaluate((el) => {
    const rect = el.getBoundingClientRect()
    return { width: Math.round(rect.width), height: Math.round(rect.height), bg: getComputedStyle(el).backgroundColor }
  })
  ok('L2', '登录卡/输入框/按钮样式生效',
    card !== null && card.width >= 400 && card.width <= 440 && inputStyle.height === '40px' && inputStyle.radius !== '0px' && buttonStyle.height === 40 && buttonStyle.width > 300,
    `card=${Math.round(card?.width ?? 0)}x${Math.round(card?.height ?? 0)} input=${inputStyle.height} btn=${buttonStyle.width}x${buttonStyle.height}`)

  const brand = await page.locator('.login-brand-mark').evaluate((el) => {
    const style = getComputedStyle(el)
    return { width: style.width, height: style.height, radius: style.borderRadius }
  })
  ok('L3', '品牌标识渲染', brand.width === '36px' && brand.height === '36px', JSON.stringify(brand))
  await page.screenshot({ path: `${SHOT_DIR}/login-desktop.png`, fullPage: true })

  await page.fill('[data-testid=login-subject]', SUBJECT)
  await page.fill('[data-testid=login-password]', 'deliberately-wrong-password')
  await page.click('[data-testid=login-submit]')
  await page.waitForSelector('[data-testid=login-error]', { timeout: 20_000 })
  const errorText = ((await page.textContent('[data-testid=login-error]')) ?? '').trim()
  const errorStyle = await page.locator('[data-testid=login-error]').evaluate((el) => {
    const style = getComputedStyle(el)
    return { bg: style.backgroundColor, radius: style.borderRadius }
  })
  ok('L4', '错误态样式与可行动文案', /账号或密码不正确/.test(errorText) && errorStyle.radius === '8px',
    `${errorText.slice(0, 24)} | bg=${errorStyle.bg}`)
  await page.screenshot({ path: `${SHOT_DIR}/login-error.png`, fullPage: true })

  const narrow = await context.newPage()
  await narrow.setViewportSize({ width: 390, height: 844 })
  await narrow.goto(`${UI}/#/login`, { waitUntil: 'networkidle' })
  await narrow.waitForSelector('[data-testid=login-subject]', { timeout: 20_000 })
  const narrowInfo = await narrow.evaluate(() => {
    const box = document.querySelector('.login-card').getBoundingClientRect()
    return { width: Math.round(box.width), overflow: document.documentElement.scrollWidth > window.innerWidth }
  })
  ok('L5', '窄屏布局（无横向溢出）', !narrowInfo.overflow && narrowInfo.width > 320 && narrowInfo.width <= 390,
    `card=${narrowInfo.width} @390 overflow=${narrowInfo.overflow}`)
  await narrow.screenshot({ path: `${SHOT_DIR}/login-mobile.png`, fullPage: true })

  await page.fill('[data-testid=login-subject]', SUBJECT)
  await page.fill('[data-testid=login-password]', PASSWORD)
  await page.click('[data-testid=login-submit]')
  await page.waitForTimeout(4000)
  ok('W0', '登录成功进入工作区', page.url().includes('#/overview'), page.url())

  for (const [name, hash] of [['overview', '#/overview'], ['oee', '#/oee'], ['production', '#/production'], ['copilot', '#/copilot']]) {
    await page.goto(`${UI}/${hash}`, { waitUntil: 'networkidle' })
    await page.waitForTimeout(2500)
    const state = await page.evaluate(() => {
      const panel = document.querySelector('.panel')
      const nav = document.querySelector('header nav')
      return {
        panelRadius: panel ? getComputedStyle(panel).borderRadius : null,
        sheets: document.styleSheets.length,
        navItems: nav ? [...nav.querySelectorAll('a')].length : 0,
        navVisible: nav
          ? (() => {
              const box = nav.getBoundingClientRect()
              return [...nav.querySelectorAll('a')].filter((a) => {
                const rect = a.getBoundingClientRect()
                return rect.left >= box.left - 1 && rect.right <= box.right + 1
              }).length
            })()
          : 0,
        overflow: document.documentElement.scrollWidth > window.innerWidth,
      }
    })
    ok(`W-${name}`, `${name} 页面样式与导航正常`,
      state.panelRadius === '12px' && state.sheets >= 1 && !state.overflow && state.navItems === 7 && state.navVisible === 7,
      `panel.r=${state.panelRadius} sheets=${state.sheets} nav=${state.navVisible}/${state.navItems} overflow=${state.overflow}`)
    await page.screenshot({ path: `${SHOT_DIR}/ui-check-${name}.png`, fullPage: false })
  }

  ok('X1', '无 CSS/静态资源加载失败', failed.length === 0, failed.slice(0, 3).join(' | ') || 'none')
  ok('X2', '无脚本控制台错误', consoleErrors.length === 0, consoleErrors.slice(0, 3).join(' | ') || 'none')
} catch (error) {
  ok('X', '执行未完成', false, String(error?.message ?? error))
} finally {
  await browser.close()
  const bad = results.filter((entry) => !entry.pass)
  console.log(`\n=== ${results.length - bad.length}/${results.length} PASS ===`)
  process.exit(bad.length === 0 ? 0 : 1)
}
