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
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '../../../..')
const SHOTS = resolve(ROOT, 'docs/product/screenshots')
// UI 端口可配置；默认 5173。若被其他进程占用，改为 W2NAV_UI_PORT 指定空闲端口
const UI_PORT = Number(process.env.W2NAV_UI_PORT ?? 5173)
const UI = `http://127.0.0.1:${UI_PORT}`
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
const workDir = mkdtempSync(join(tmpdir(), 'w2nav-'))
const dbPath = join(workDir, 'w2nav.sqlite')
// 在 POC 配置基础上追加"未归类设备"（washer01）：无工艺规则绑定 → 编译为 unclassified（A09b 边界）
const plantBase = JSON.parse(readFileSync(resolve(ROOT, 'server/config/plant.poc.json'), 'utf8')) as Record<string, any[]>
plantBase.equipmentTypes.push({ equipmentTypeId: 'type-washer', code: 'washer', name: '清洗槽', category: 'washer' })
plantBase.equipment.push({ equipmentId: 'washer01', equipmentTypeId: 'type-washer', code: 'WSH-01', name: '清洗槽 01', status: 'active' })
plantBase.endpoints.push({ endpointId: 'ep-washer01', collectorId: 'collector-poc', protocol: 'modbus-tcp', host: '127.0.0.1', port: 15999, unitId: 41, pollIntervalMs: 200, timeoutMs: 1000, status: 'active', note: 'W2-1 未归类设备边界用例' })
plantBase.points.push(
  { pointId: 'washer01.di01', equipmentId: 'washer01', code: 'DI-01', name: '加注开始', signalType: 'boolean', role: 'cycle-start', verified: false, metadata: { sensorName: '液位开关' } },
  { pointId: 'washer01.di02', equipmentId: 'washer01', code: 'DI-02', name: '液位', signalType: 'boolean', role: 'cycle-end', verified: false, metadata: { sensorName: '液位开关 2' } },
)
const plantPath = join(workDir, 'plant.w2nav.json')
writeFileSync(plantPath, JSON.stringify(plantBase, null, 2), 'utf8')
const children: ChildProcess[] = []
const api = spawn(process.execPath, ['--import', 'tsx', 'server/src/api/index.ts'], {
  cwd: ROOT,
  env: {
    ...process.env,
    PORT: '8090',
    HOST: '127.0.0.1',
    INGEST_TOKEN: 'w2nav-token',
    P002_DB: dbPath,
    PLANT_CONFIG: plantPath,
    FORGEPULSE_ALLOW_TEST_SUBJECTS: '1',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
})
children.push(api)
let apiOut = ''
api.stdout?.on('data', (c: Buffer) => (apiOut += String(c)))
api.stderr?.on('data', (c: Buffer) => (apiOut += String(c)))
const ui = spawn(process.execPath, [resolve(ROOT, 'node_modules/vite/bin/vite.js'), '--host', '127.0.0.1', '--port', String(UI_PORT), '--strictPort'], {
  cwd: ROOT,
  // 显式声明旧 Bearer 兼容模式（本套件验证的是导航骨架，API 未启用 Cookie 认证）
      env: { ...process.env, VITE_DATA_SOURCE: 'live', VITE_API_BASE: API, VITE_LEGACY_AUTH: '1', NODE_ENV: 'development' },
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

  await scenario('N4', '生产业务（设备必须显式选择，未选择时不伪造任何设备结果）', async () => {
    // 页面结构变更：生产业务必须先选设备（不再静默回退 press01），因此未认证/未选择时
    // 断言"设备选择入口 + 明确指引"，而不是旧的固定面板标题。
    shots.push(await visit('/production', [/当前设备|生产业务数据准备/, /请选择设备|请先.*选择设备/], 'p012-w2-05-production.png'))
    return `截图 ${shots.at(-1)}`
  })

  await scenario('N5', '配置与治理（配置工作台）', async () => {
    shots.push(await visit('/governance', [/配置工作台|配置包/, /受控发布|版本/], 'p012-w2-06-governance.png'))
    return `截图 ${shots.at(-1)}`
  })

  // P012/W2-3：系统集成与 AI Copilot 已从"规划中"升级为真实工作区（只读）；
  // 断言改为：真实工作区标题存在、不再出现"规划中/未上线"、且不出现伪造的写入口
  await scenario('N6', '系统集成 / AI Copilot 已上线为真实只读工作区（不再显示规划中）', async () => {
    shots.push(await visit('/integrations', [/系统集成/], 'p012-w2-07-integrations.png'))
    const integrationBody = (await page.textContent('body')) ?? ''
    if (/规划中|未上线/.test(integrationBody)) throw new Error('系统集成工作区不应再显示"规划中/未上线"')
    if (!/后端缺口|来源健康/.test(integrationBody)) throw new Error('系统集成工作区缺少只读查询或缺口说明')
    shots.push(await visit('/copilot', [/AI Copilot/], 'p012-w2-08-copilot.png'))
    const copilotBody = (await page.textContent('body')) ?? ''
    if (/规划中|未上线/.test(copilotBody)) throw new Error('Copilot 工作区不应再显示"规划中/未上线"')
    if (!/READ_ONLY/.test(copilotBody)) throw new Error('Copilot 未展示 READ_ONLY 能力标记')
    if (/确认产量|提交事实|审批配置/.test(copilotBody)) throw new Error('Copilot 不得出现写操作入口')
    return `系统集成 / AI Copilot 均为真实只读工作区；截图 ${shots.slice(-2).join(' / ')}`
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

  await scenario('N10', '正式 #/overview + 根路由兼容 + 高亮', async () => {
    await page.goto(`${UI}/#/overview`, { waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(3_000)
    const body = (await page.textContent('body')) ?? ''
    if (!/设备总览|运行总览/.test(body)) throw new Error('/overview 未渲染运行总览')
    const activeOverview = await page.locator('nav a', { hasText: '运行总览' }).first().getAttribute('class')
    if (!(activeOverview ?? '').includes('bg-accent/15')) throw new Error('/overview 时"运行总览"未高亮')
    await page.goto(`${UI}/#/`, { waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(3_000)
    if (!/#\/overview/.test(page.url())) throw new Error(`根路由未重定向到 /overview（实际 ${page.url()}）`)
    const activeAfterRedirect = await page.locator('nav a', { hasText: '运行总览' }).first().getAttribute('class')
    if (!(activeAfterRedirect ?? '').includes('bg-accent/15')) throw new Error('根路由重定向后"运行总览"未高亮')
    await page.screenshot({ path: join(SHOTS, 'p012-w2-11-overview-route.png'), fullPage: true })
    return `#/overview 渲染并高亮；#/ 重定向到 #/overview 且高亮保持一致；截图 p012-w2-11-overview-route.png`
  })

  await scenario('N11', '刷新 + 浏览器前进/后退保持正确页面', async () => {
    await page.goto(`${UI}/#/equipment`, { waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(2_000)
    await page.goto(`${UI}/#/analysis`, { waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(2_000)
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(2_500)
    if (!/历史/.test((await page.textContent('body')) ?? '')) throw new Error('刷新后未停留在 /analysis')
    await page.goBack()
    await page.waitForTimeout(2_500)
    if (!/#\/equipment/.test(page.url())) throw new Error(`后退未回到 /equipment（实际 ${page.url()}）`)
    await page.goForward()
    await page.waitForTimeout(2_500)
    if (!/#\/analysis/.test(page.url())) throw new Error(`前进未回到 /analysis（实际 ${page.url()}）`)
    return `刷新停留在当前路由；后退 → /equipment、前进 → /analysis 均正确`
  })

  await scenario('N12', '未知路由与未知设备显式提示（不冒充业务页面）', async () => {
    await page.goto(`${UI}/#/no-such-workspace`, { waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(2_500)
    const body = (await page.textContent('body')) ?? ''
    if (!/页面不存在/.test(body)) throw new Error(`未知路由必须显示"页面不存在"（实际首 120 字：${body.replace(/\s+/g, ' ').slice(0, 120)}）`)
    await page.screenshot({ path: join(SHOTS, 'p012-w2-12-not-found.png'), fullPage: true })
    await page.goto(`${UI}/#/equipment/ghost-device`, { waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(2_500)
    const deviceBody = (await page.textContent('body')) ?? ''
    if (!/未找到设备/.test(deviceBody)) throw new Error('未知设备必须显示"未找到设备"')
    return `未知路由 → "页面不存在"；未知设备 → "未找到设备"；截图 p012-w2-12-not-found.png`
  })

  await scenario('N13', '未归类设备不复用压力机工艺视图', async () => {
    await page.goto(`${UI}/#/equipment/washer01`, { waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(3_000)
    const body = (await page.textContent('body')) ?? ''
    if (!/未归类设备/.test(body)) throw new Error('未归类设备页必须标注"未归类设备"')
    if (!/不展示动作、周期或工艺结论/.test(body)) throw new Error('未归类设备页必须声明不展示工艺结论')
    for (const forbidden of ['开始下压', '周期记录', '阶段分解', '下压段耗时']) {
      if (body.includes(forbidden)) throw new Error(`未归类设备不得出现压力机工艺内容「${forbidden}」`)
    }
    await page.screenshot({ path: join(SHOTS, 'p012-w2-13-unclassified.png'), fullPage: true })
    return `washer01 显示设备信息/采集状态，明确"未绑定工艺规则"，且不含压力机动作/周期/阶段内容；截图 p012-w2-13-unclassified.png`
  })

  await scenario('N14', '窄屏（820×900）导航可访问且不遮挡关键操作', async () => {
    await page.setViewportSize({ width: 820, height: 900 })
    await page.goto(`${UI}/#/overview`, { waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(3_000)
    await page.locator('nav a', { hasText: '设备与采集' }).first().click()
    await page.waitForTimeout(2_500)
    if (!/#\/equipment/.test(page.url())) throw new Error('窄屏下无法通过导航进入 设备与采集')
    await page.screenshot({ path: join(SHOTS, 'p012-w2-14-narrow.png'), fullPage: false })
    await page.setViewportSize({ width: 1680, height: 1000 })
    return `820×900 下导航可点击进入 /equipment；截图 p012-w2-14-narrow.png`
  })

  await scenario('N15', 'Live API 离线不回退 Mock（页面如实报错）', async () => {
    await page.goto(`${UI}/#/overview`, { waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(2_500)
    const apiChild = children[0]
    try { apiChild?.kill('SIGTERM') } catch { /* gone */ }
    await waitFor(async () => (await http(`${API}/api/v1/health`)) === 0, 20_000, 'API 端口关闭')
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(6_000)
    const body = (await page.textContent('body')) ?? ''
    if (!/正式数据源离线|正式数据源降级/.test(body)) throw new Error(`离线时必须显示正式数据源离线提示（首 160 字：${body.replace(/\s+/g, ' ').slice(0, 160)}）`)
    if (!/页面不显示 Mock/.test(body)) throw new Error('离线提示必须声明"页面不显示 Mock"')
    if (/演示模式 · Mock 数据/.test(body)) throw new Error('离线时不得切换到 Mock 数据源')
    await page.screenshot({ path: join(SHOTS, 'p012-w2-15-live-offline.png'), fullPage: false })
    return `停止 API 后页面显示"正式数据源离线…页面不显示 Mock 数据"，未回退 Mock；截图 p012-w2-15-live-offline.png`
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
  for (const port of [8090, UI_PORT]) {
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
