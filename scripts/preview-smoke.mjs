import { chromium } from 'playwright'
import fs from 'node:fs'

const BASE = process.env.BASE_URL || 'http://localhost:4173'
const SHOTS = '/Users/bx/Workspace/oee/docs/screenshots'
fs.mkdirSync(SHOTS, { recursive: true })

const browser = await chromium.launch({ channel: 'chrome' })
const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } })
const errors = []
page.on('console', (m) => m.type() === 'error' && errors.push(m.text()))
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))

const routes = [
  ['/', '设备总览', 'prod-01-overview'],
  ['/press/press01', '压力机 01', 'prod-02-press'],
  ['/welder/welder01', '对焊机 01', 'prod-03-welder'],
  ['/history', '历史查询与分析', 'prod-04-history'],
  ['/diagnostics', '采集诊断与点位配置', 'prod-05-diagnostics'],
]

const rows = []
let failed = 0
for (const [route, title, shot] of routes) {
  await page.goto(`${BASE}/#${route}`, { waitUntil: 'networkidle' })
  await page.waitForTimeout(1800)
  const info = await page.evaluate(() => {
    const vw = document.documentElement.clientWidth
    return {
      h1: document.querySelector('h1')?.textContent?.trim() ?? '',
      overflow: document.documentElement.scrollWidth - vw,
      canvases: [...document.querySelectorAll('canvas')].map((c) => c.width * c.height),
      demoBadge: document.body.innerText.includes('演示模式'),
      height: document.documentElement.scrollHeight,
    }
  })
  await page.screenshot({ path: `${SHOTS}/${shot}.png`, fullPage: true })
  const ok = info.h1.includes(title) && info.overflow <= 0 && info.demoBadge
  if (!ok) failed++
  rows.push({ route, ...info, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${route} h1=${info.h1} overflow=${info.overflow} canvas=${info.canvases.length} height=${info.height}`)
}

await page.goto(`${BASE}/#/`, { waitUntil: 'networkidle' })
await page.getByRole('button', { name: '演示控制' }).click()
await page.waitForTimeout(600)
await page.screenshot({ path: `${SHOTS}/prod-06-demo-console.png` })
const panelVisible = await page.getByText('演示控制台').isVisible()
console.log(`${panelVisible ? 'PASS' : 'FAIL'} 演示控制台可打开`)

const realErrors = errors.filter((e) => !e.includes('favicon'))
console.log(`${realErrors.length === 0 ? 'PASS' : 'FAIL'} 生产构建控制台错误 ${realErrors.length}`)
if (realErrors.length) console.log(realErrors.slice(0, 3))

fs.writeFileSync(
  '/tmp/prod-smoke.json',
  JSON.stringify({ rows, errors: realErrors, panelVisible }, null, 2),
)

await browser.close()
process.exit(failed || realErrors.length || !panelVisible ? 1 : 0)
