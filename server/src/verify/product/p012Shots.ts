#!/usr/bin/env tsx
/**
 * P012/W0 · UI 原型截图（真实 Chromium，file:// 打开静态原型，不连任何后端）
 *
 * 运行：`npm run verify:product.p012`
 * 产物：`docs/product/screenshots/p012-*.png` + `docs/product/screenshots/p012-manifest.json`
 *
 * 原型本身是纯静态 HTML（`docs/product/prototype/index.html`），**不调用任何正式业务写接口**，
 * 数据全部是隔离的示例数据，页面顶部固定标注"设计原型"。
 */
import { existsSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const ROOT = resolve(import.meta.dirname, '../../../..')
const PROTO = resolve(ROOT, 'docs/product/prototype/index.html')
const SHOTS = resolve(ROOT, 'docs/product/screenshots')

interface Shot {
  id: string
  title: string
  file: string
  note: string
}
const shots: Shot[] = []

if (!existsSync(PROTO)) {
  console.error('[p012] 原型不存在：docs/product/prototype/index.html')
  process.exit(1)
}

const chromePath = (() => {
  const explicit = process.env.FORGEPULSE_CHROME_PATH
  if (explicit && existsSync(explicit)) return explicit
  const cacheRoot = join(process.env.HOME ?? '', 'Library/Caches/ms-playwright')
  for (const name of ['chromium-1234', 'chromium-1223', 'chromium-1217']) {
    const candidate = join(
      cacheRoot,
      name,
      'chrome-mac-x64',
      'Google Chrome for Testing.app',
      'Contents',
      'MacOS',
      'Google Chrome for Testing',
    )
    if (existsSync(candidate)) return candidate
  }
  return null
})()
if (chromePath === null) {
  console.error('[p012] 未找到 Chromium（可用 FORGEPULSE_CHROME_PATH 指定）')
  process.exit(2)
}

const { chromium } = await import('playwright')
const browser = await chromium.launch({ executablePath: chromePath, headless: true })
const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } })
const page = await context.newPage()
const errors: string[] = []
page.on('pageerror', (err) => errors.push(`pageerror: ${String(err)}`))
page.on('console', (msg) => {
  if (msg.type() === 'error') errors.push(`console: ${msg.text()}`)
})

const url = pathToFileURL(PROTO).href

async function capture(id: string, title: string, file: string, route: string, prep?: () => Promise<void>): Promise<void> {
  await page.goto(`${url}#/${route}`, { waitUntil: 'load' })
  await page.evaluate(() => document.querySelectorAll('.modal').forEach((m) => m.remove()))
  await page.waitForTimeout(500)
  if (prep) await prep()
  await page.waitForTimeout(600)
  const path = join(SHOTS, file)
  await page.screenshot({ path, fullPage: true })
  const size = statSync(path).size
  if (size < 15_000) throw new Error(`${file} 疑似空白（${size} bytes）`)
  shots.push({ id, title, file, note: `${Math.round(size / 1024)}KB · route #/${route}` })
  console.log(`[p012] ${id} ${file} (${Math.round(size / 1024)}KB)`)
}

try {
  await capture('P01', '登录与会话（替代手工粘贴 Token）', 'p012-01-login.png', 'login')
  await capture('P02', '运行总览（工厂/产线/设备 + 就绪与待办）', 'p012-02-overview.png', 'overview')
  await capture('P03', '设备与采集（统一设备模型 · 端点与点位）', 'p012-03-equipment-endpoints.png', 'equipment', async () => {
    await page.click('.tabs button[data-tab="endpoints"]')
  })
  await capture('P04', '设备与采集（第三类未归类设备 · 采集诊断）', 'p012-04-equipment-unclassified.png', 'equipment', async () => {
    await page.evaluate(() => {
      const link = Array.from(document.querySelectorAll('.tree .node')).find((n) => n.textContent?.includes('清洗槽'))
      ;(link as HTMLElement | undefined)?.click()
    })
    await page.waitForTimeout(400)
    await page.click('.tabs button[data-tab="diagnostics"]')
  })
  await capture('P05', '生产业务（就绪清单 + 周期确认 + 事实）', 'p012-05-production.png', 'production')
  await capture('P06', '生产业务（确认周期后状态变化）', 'p012-06-production-confirmed.png', 'production', async () => {
    await page.click('button:has-text("批量确认")')
    await page.waitForTimeout(400)
  })
  await capture('P07', '配置与治理（发布五态进度）', 'p012-07-governance-publish.png', 'governance')
  await capture('P08', '配置与治理（运行状态与版本/回滚）', 'p012-08-governance-runtime.png', 'governance', async () => {
    await page.evaluate(() => {
      window.scrollTo(0, document.body.scrollHeight * 0.45)
    })
  })
  await capture('P09', '配置与治理（审计记录弹窗）', 'p012-09-governance-audit.png', 'governance', async () => {
    await page.click('button:has-text("查看审计")')
    await page.waitForTimeout(400)
  })
  await capture('P10', '系统集成（来源/收据/对账）', 'p012-10-integrations.png', 'integrations')
  await capture('P11', 'AI Copilot（能力发现 + 只读调用，写操作不可用）', 'p012-11-copilot.png', 'copilot', async () => {
    await page.click('button:has-text("发起只读调用")')
    await page.waitForTimeout(300)
  })
  await capture('P12', '工艺与分析（OEE 模块 + 规划中模块占位）', 'p012-12-analysis.png', 'analysis')
  await capture('P13', '旧 Dashboard 迁移映射', 'p012-13-migration.png', 'migration')

  writeFileSync(
    join(SHOTS, 'p012-manifest.json'),
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        node: process.version,
        prototype: 'docs/product/prototype/index.html',
        viewport: '1600x1000（fullPage 截图）',
        dataSource: '静态示例数据（不连接任何后端接口）',
        chrome: browser.version(),
        consoleErrors: errors,
        shots,
      },
      null,
      2,
    ),
    'utf8',
  )
  console.log(`[p012] 完成 ${shots.length} 张截图；控制台错误 ${errors.length} 条`)
  if (errors.length > 0) console.log(errors.slice(0, 5).join('\n'))
} finally {
  await browser.close()
}
