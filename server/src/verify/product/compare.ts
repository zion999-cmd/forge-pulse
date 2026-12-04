#!/usr/bin/env tsx
/**
 * P011 · 产品审查：P001 基线 vs 当前版本 并排对比图合成
 *
 * 运行：`npm run verify:product.compare`（需先跑 `npm run verify:product.ui` 生成当前截图）
 * 产物：`docs/product/screenshots/compare-<page>.png`（左=P001 基线，右=当前版本，同宽同场景）
 *
 * 说明：P001 截图来自 `docs/screenshots/01–06*.png`（P001 演示期 1920 宽整页）；当前截图来自
 * `docs/product/screenshots/01–05*.png`（同样 1920 宽整页、真实 Live 数据源）。合成只做等比缩放与并排，
 * 不做任何美化或内容修改。
 */
import { existsSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '../../../..')
const OUT = resolve(ROOT, 'docs/product/screenshots')

interface Pair {
  readonly id: string
  readonly title: string
  readonly baseline: string
  readonly current: string
}

const pairs: Pair[] = [
  { id: 'overview', title: '设备总览', baseline: 'docs/screenshots/01-overview.png', current: 'docs/product/screenshots/01-overview.png' },
  {
    id: 'press-detail',
    title: '压力机 01 详情',
    baseline: 'docs/screenshots/02-press-detail.png',
    current: 'docs/product/screenshots/02-press-detail.png',
  },
  {
    id: 'welder-detail',
    title: '对焊机 01 详情',
    baseline: 'docs/screenshots/04-welder-detail.png',
    current: 'docs/product/screenshots/03-welder-detail.png',
  },
  { id: 'history', title: '历史查询与分析', baseline: 'docs/screenshots/05-history.png', current: 'docs/product/screenshots/04-history.png' },
  {
    id: 'diagnostics',
    title: '采集诊断与点位配置',
    baseline: 'docs/screenshots/06-diagnostics.png',
    current: 'docs/product/screenshots/05-diagnostics.png',
  },
]

const missing = pairs.flatMap((pair) =>
  [pair.baseline, pair.current].filter((file) => !existsSync(resolve(ROOT, file))).map((file) => `${pair.id}: ${file}`),
)
if (missing.length > 0) {
  console.error(`[compare] 缺少截图（请先运行 npm run verify:product.ui）：\n- ${missing.join('\n- ')}`)
  process.exit(1)
}

const { chromium } = await import('playwright')
const chromePath = (() => {
  const explicit = process.env.FORGEPULSE_CHROME_PATH
  if (explicit && existsSync(explicit)) return explicit
  const cacheRoot = join(process.env.HOME ?? '', 'Library/Caches/ms-playwright')
  for (const name of ['chromium-1234', 'chromium-1223', 'chromium-1217']) {
    const candidate = join(cacheRoot, name, 'chrome-mac-x64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing')
    if (existsSync(candidate)) return candidate
  }
  return null
})()
if (chromePath === null) {
  console.error('[compare] 未找到 Chromium（可用 FORGEPULSE_CHROME_PATH 指定）')
  process.exit(2)
}

const browser = await chromium.launch({ executablePath: chromePath, headless: true })
try {
  let index = 0
  for (const pair of pairs) {
    index += 1
    const html = `<!doctype html><html><body style="margin:0;background:#0b0f16;font-family:-apple-system,'PingFang SC',sans-serif">
      <div style="display:flex;gap:16px;padding:16px">
        <div style="flex:1">
          <div style="color:#9aa4b2;font-size:13px;margin-bottom:8px">P001 基线（Mock 数据源 · 2026-11 · 演示期截图）</div>
          <div style="height:1150px;overflow:hidden;border:1px solid #1f2937"><img src="file://${resolve(ROOT, pair.baseline)}" style="width:100%;display:block" /></div>
        </div>
        <div style="flex:1">
          <div style="color:#e2e8f0;font-size:13px;margin-bottom:8px">当前 main（正式 Live API · 真实 Modbus TCP 模拟从站 · Node v22.23.2）</div>
          <div style="height:1150px;overflow:hidden;border:1px solid #1f2937"><img src="file://${resolve(ROOT, pair.current)}" style="width:100%;display:block" /></div>
        </div>
      </div>
      <div style="color:#9aa4b2;font-size:12px;padding:0 16px 16px">页面：${pair.title} · 两侧均为 1920 宽整页截图，等比缩放到同宽并排展示（未做内容修改；为便于并排，各截取页面上部 1150px 视区）。<br/>
        右图数据量较小是因为当前截图取自**全新临时演示库（运行数十秒）**，左侧 P001 为演示期已累积数据的快照——差异属数据条件，不是界面能力差异。</div>
    </body></html>`
    const htmlPath = resolve(OUT, `.compare-${pair.id}.html`)
    writeFileSync(htmlPath, html, 'utf8')
    const context = await browser.newContext({ viewport: { width: 1920, height: 1200 } })
    const page = await context.newPage()
    await page.goto(`file://${htmlPath}`, { waitUntil: 'load' })
    await page.waitForTimeout(800)
    const target = resolve(OUT, `compare-${String(index).padStart(2, '0')}-${pair.id}.png`)
    await page.screenshot({ path: target, fullPage: true })
    await context.close()
    console.log(`[compare] ${pair.title} → compare-${String(index).padStart(2, '0')}-${pair.id}.png`)
  }
} finally {
  await browser.close()
}
