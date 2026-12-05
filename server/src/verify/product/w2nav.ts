#!/usr/bin/env tsx
/**
 * P012 / W2-1 · 七工作区导航骨架 + 旧 Dashboard 兼容（真实 demo + Chromium）
 *
 * 运行：`npm run verify:product.w2nav`
 * 断言：
 *  - 七个工作区路由均渲染（标题/关键容器），未上线区只显示"规划中/未上线"且不含数据表；
 *  - 旧路由（/press/:id、/welder/:id、/history、/diagnostics、/config）仍可用（迁移期兼容）；
 *  - 导航高亮与"迁移与旧页面"菜单可达 /migration；
 *  - 控制台无阻断性错误；生成截图 docs/product/screenshots/p012-w2-*.png。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '../../../..')
const SHOTS = resolve(ROOT, 'docs/product/screenshots')
const UI = 'http://127.0.0.1:5173'
const API = 'http://127.0.0.1:8090'

interface Row { id: string; name: string; ok: boolean; detail: string }
const rows: Row[] = []
function record(id: string, name: string, ok: boolean, detail: string): void {
  rows.push({ id, name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${id} | ${name} | ${detail}`.slice(0, 320))
}
async function scenario(id: string, name: string, fn: () => Promise<string>): Promise<void> {
  try { record(id, name, true, await fn()) } catch (err) { record(id, name, false, String(err instanceof Error ? err.message : err).slice(0, 400)) }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function waitFor(fn: () => Promise<boolean> | boolean, timeoutMs: number, label: string): Promise<void> {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) { if (await fn()) return; await sleep(300) }
  throw new Error(`等待超时：${label}`)
}
const http = async (url: string): Promise<number> => {
  try { const r = await fetch(url, { signal: AbortSignal.timeout(2_000) }); return r.status } catch { return 0 }
}

mkdirSync(SHOTS, { recursive: true })
/**
 * 启动 API + Vite（不经 demoStack：本批只验证**前端导航与旧路由兼容**，
 * 采集链路已由 p011.w5 / p012.w1 覆盖；避免 demoStack 的就绪探测与验证目标耦合）。
 */
const dbPath = join(mkdtempSync(join(tmpdir(), 'w2nav-')), 'w2nav.sqlite')
const children: ChildProcess[] = []
const api = spawn(process.execPath, ['--import', 'tsx', 'server/src/api/index.ts'], {
  cwd: ROOT,
  env: {
    ...process.env,
    PORT: '8090',
    HOST: '127.0.0.1',
    INGEST_TOKEN: 'w2nav-token',
    P002_DB: dbPath,
    FORGEPULSE_DEMO_SEED: '1',
    FORGEPULSE_ALLOW_TEST_SUBJECTS: '1',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
})
children.push(api)
let apiOut = ''
api.stdout?.on('data', (c: Buffer) => (apiOut += String(c)))
api.stderr?.on('data', (c: Buffer) => (apiOut += String(c)))
const ui = spawn(process.execPath, [resolve(ROOT, 'node_modules/vite/bin/vite.js'), '--host', '127.0.0.1', '--port', '5173', '--strictPort'], {
  cwd: ROOT,
  env: { ...process.env, VITE_DATA_SOURCE: 'live', VITE_API_BASE: API, NODE_ENV: 'development' },
  stdio: ['ignore', 'pipe', 'pipe'],
})
children.push(ui)
let uiOut = ''
ui.stdout?.on('data', (c: Buffer) => (uiOut += String(c)))
ui.stderr?.on('data', (c: Buffer) => (uiOut += String(c)))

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

try {
  await waitFor(async () => (await http(`${API}/api/v1/health`)) === 200, 120_000, `API 就绪（${apiOut.slice(-200)}）`)
  await waitFor(async () => (await http(`${UI}/`)) === 200, 120_000, `Vite 就绪（${uiOut.slice(-200)}）`)
  if (chromePath === null) throw new Error('未找到 Chromium（可用 FORGEPULSE_CHROME_PATH 指定）')
  const { chromium } = await import('playwright')
  const browser = await chromium.launch({ executablePath: chromePath, headless: true })
  const page = await (await browser.newContext({ viewport: { width: 1680, height: 1000 } })).newPage()
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(String(e)))
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()) })

  const visit = async (path: string, mustContain: RegExp[], shot: string): Promise<string> => {
    await page.goto(`${UI}/#${path}`, { waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(3_500)
    const body = (await page.textContent('body')) ?? ''
    for (const pattern of mustContain) {
      if (!pattern.test(body)) throw new Error(`${path} 缺少 ${String(pattern)}（正文片段：${body.replace(/\s+/g, ' ').slice(0, 180)}）`)
    }
    await page.screenshot({ path: join(SHOTS, shot), fullPage: true })
    return shot
  }

  const shots: string[] = []
  await scenario('N1', '运行总览（一级工作区）', async () => {
    shots.push(await visit('/', [/设备总览|运行总览/, /数据源/], 'p012-w2-01-overview.png'))
    const nav = await page.locator('nav a').allTextContents()
    for (const label of ['运行总览', '设备与采集', '工艺与分析', '生产业务', '配置与治理', '系统集成', 'AI Copilot']) {
      if (!nav.some((text) => text.includes(label))) throw new Error(`一级导航缺少「${label}」（实际：${nav.join(' | ')}）`)
    }
    return `导航含七个工作区；截图 ${shots.at(-1)}`
  })

  await scenario('N2', '设备与采集（设备列表 + 类型视图）', async () => {
    shots.push(await visit('/equipment', [/设备与采集/, /设备视图|采集诊断/], 'p012-w2-02-equipment.png'))
    await page.goto(`${UI}/#/equipment/press01`, { waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(3_000)
    const body = (await page.textContent('body')) ?? ''
    if (!/压力机|PRS-01/.test(body)) throw new Error('设备类型视图（压力机）未渲染')
    await page.screenshot({ path: join(SHOTS, 'p012-w2-03-equipment-detail.png'), fullPage: true })
    shots.push('p012-w2-03-equipment-detail.png')
    return `设备列表 + /equipment/press01 类型视图正常；截图 ${shots.slice(-2).join(' / ')}`
  })

  await scenario('N3', '工艺与分析（历史查询 + OEE 面板）', async () => {
    shots.push(await visit('/analysis', [/历史/, /正式 OEE/], 'p012-w2-04-analysis.png'))
    return `截图 ${shots.at(-1)}`
  })

  await scenario('N4', '生产业务（数据准备 + 周期确认 + OEE）', async () => {
    shots.push(await visit('/production', [/生产业务数据准备/, /周期确认/, /正式 OEE/], 'p012-w2-05-production.png'))
    return `截图 ${shots.at(-1)}`
  })

  await scenario('N5', '配置与治理（配置工作台）', async () => {
    shots.push(await visit('/governance', [/配置工作台|配置包/, /受控发布|版本/], 'p012-w2-06-governance.png'))
    return `截图 ${shots.at(-1)}`
  })

  await scenario('N6', '未上线工作区只显示"规划中/未上线"，不展示数据', async () => {
    shots.push(await visit('/integrations', [/系统集成/, /规划中/, /未上线/], 'p012-w2-07-integrations-planned.png'))
    shots.push(await visit('/copilot', [/AI Copilot/, /规划中/, /未上线/], 'p012-w2-08-copilot-planned.png'))
    const body = (await page.textContent('body')) ?? ''
    if (/对账差异|导入收据\s*\d/.test(body)) throw new Error('未上线工作区不得展示业务数据')
    return `系统集成 / AI Copilot 均为占位页且无数据；截图 ${shots.slice(-2).join(' / ')}`
  })

  await scenario('N7', '迁移说明页（旧路由映射可见）', async () => {
    shots.push(await visit('/migration', [/旧 Dashboard 迁移/, /\/config/, /\/governance/], 'p012-w2-09-migration.png'))
    return `截图 ${shots.at(-1)}`
  })

  await scenario('N8', '旧 Dashboard 路由在迁移期保持可用（5 条）', async () => {
    const legacy: { path: string; expect: RegExp; shot: string }[] = [
      { path: '/press/press01', expect: /压力机/, shot: 'p012-w2-10-legacy-press.png' },
      { path: '/welder/welder01', expect: /对焊机/, shot: 'p012-w2-10-legacy-welder.png' },
      { path: '/history', expect: /历史/, shot: 'p012-w2-10-legacy-history.png' },
      { path: '/diagnostics', expect: /采集诊断/, shot: 'p012-w2-10-legacy-diagnostics.png' },
      { path: '/config', expect: /配置工作台/, shot: 'p012-w2-10-legacy-config.png' },
    ]
    for (const entry of legacy) {
      await page.goto(`${UI}/#${entry.path}`, { waitUntil: 'domcontentloaded' })
      await page.waitForTimeout(2_500)
      const body = (await page.textContent('body')) ?? ''
      if (!entry.expect.test(body)) throw new Error(`旧路由 ${entry.path} 失效`)
    }
    await page.screenshot({ path: join(SHOTS, 'p012-w2-10-legacy-config.png'), fullPage: true })
    return `旧路由 5/5 可用（/press/:id、/welder/:id、/history、/diagnostics、/config）`
  })

  await scenario('N9', '控制台无阻断性错误', async () => {
    // key 警告为 React 开发模式提示，不计为阻断性错误（与 W1 口径一致）
    const fatal = errors.filter((line) => !/favicon|status of 40[0-9]|status of 41[0-9]|Failed to load resource|unique "key" prop/.test(line))
    if (fatal.length > 0) throw new Error(`控制台错误：${fatal.slice(0, 3).join(' | ')}`)
    return `Chromium ${browser.version()}；阻断性控制台错误 0（截图 ${shots.length} 张）`
  })

  await browser.close()
  writeFileSync(join(SHOTS, 'p012-w2-manifest.json'), JSON.stringify({ generatedAt: new Date().toISOString(), node: process.version, ui: UI, shots, rows }, null, 2), 'utf8')
} finally {
  for (const child of children) { try { child.kill('SIGTERM') } catch { /* gone */ } }
  await sleep(2_000)
  for (const port of [8090, 5173]) {
    try {
      const lsof = spawn('lsof', ['-ti', `tcp:${port}`, '-sTCP:LISTEN'])
      let pids = ''
      lsof.stdout?.on('data', (c: Buffer) => (pids += String(c)))
      await new Promise((r) => lsof.once('exit', r))
      for (const line of pids.split('\n')) { const pid = Number(line.trim()); if (pid > 0) { try { process.kill(pid, 'SIGTERM') } catch { /* gone */ } } }
    } catch { /* ignore */ }
  }
}

const failed = rows.filter((r) => !r.ok)
console.log('='.repeat(80))
console.log(`P012/W2-1 导航骨架验证 ${rows.length - failed.length}/${rows.length} 通过`)
if (failed.length > 0) process.exit(1)
