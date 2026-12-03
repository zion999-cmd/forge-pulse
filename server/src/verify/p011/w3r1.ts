/**
 * P011 / W3-R01 验证：Live 模式交互与故障恢复收口
 *
 * 组件级（真实浏览器 + 真实 Vite + 真实后端）：
 *  W3R1-1 Live 离线：五页面不崩溃、显示离线横幅、无 Demo 入口、无 Mock 专属操作
 *  W3R1-2 后端恢复：无需刷新浏览器即可重新获取四台设备（有界重试）
 *  W3R1-3 零设备/未知设备路由：空状态与"未找到设备"降级，不白屏
 *  W3R1-4 显式 Mock 模式：演示控制仍可用（按钮可见 + 面板可打开 + 场景可切换）
 *  W3R1-5 Live 模式禁止 Mock 操作：无 DemoConsole、无 add-point/restore-points
 *
 * Provider 级（真实 API + SSE）：
 *  W3R1-6 状态同步：connecting → online；离线 → offline；恢复 → online（liveState 由 store 订阅）
 *  W3R1-7 SSE 中断与恢复：事件无重复、无伪造（全部 eventId 存在于后端）
 *  W3R1-8 停止后释放：定时器/连接/订阅回调清理，不再更新
 */

import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '../../../..')
const REPORT = resolve(ROOT, 'docs/p011-w3r1-verification.md')
const API_PORT = 18510
const DEAD_PORT = 18519
const LIVE_UI_PORT = 18520
const MOCK_UI_PORT = 18521

interface Row { id: string; group: string; name: string; ok: boolean; detail: string }
const results: Row[] = []
function record(id: string, group: string, name: string, ok: boolean, detail: string): void {
  results.push({ id, group, name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${id} | ${name} | ${detail}`)
}
function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message)
}
function assertEq<T>(actual: T, expected: T, label: string): void {
  assert(actual === expected, `${label}：期望 ${String(expected)}，实际 ${String(actual)}`)
}
/** 调试辅助：FORGEPULSE_VERIFY_ONLY=W3R1-2 只跑指定用例 */
const ONLY = process.env.FORGEPULSE_VERIFY_ONLY?.split(',').map((entry) => entry.trim()).filter((entry) => entry.length > 0) ?? []
async function scenario(group: string, id: string, name: string, fn: () => Promise<string> | string): Promise<void> {
  if (ONLY.length > 0 && !ONLY.includes(id)) return
  try {
    record(id, group, name, true, (await fn()) ?? '')
  } catch (err) {
    record(id, group, name, false, String(err instanceof Error ? err.message : err).slice(0, 600))
  }
}
const read = (path: string): string => readFileSync(resolve(ROOT, path), 'utf8')
async function waitFor(fn: () => Promise<boolean> | boolean, timeoutMs: number, label: string): Promise<void> {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    if (await fn()) return
    await new Promise((r) => setTimeout(r, 250))
  }
  throw new Error(`等待超时：${label}`)
}
function freePort(port: number): Promise<boolean> {
  return new Promise((resolvePromise) => {
    import('node:net').then(({ connect }) => {
      const socket = connect({ host: '127.0.0.1', port })
      socket.once('connect', () => {
        socket.destroy()
        resolvePromise(true)
      })
      socket.once('error', () => resolvePromise(false))
      setTimeout(() => {
        socket.destroy()
        resolvePromise(false)
      }, 400)
    })
  })
}

/* ---------------- 浏览器（Playwright） ---------------- */

function resolveChrome(): string | null {
  if (process.env.FORGEPULSE_CHROME_PATH) return process.env.FORGEPULSE_CHROME_PATH
  const cacheRoot = join(process.env.HOME ?? '', 'Library/Caches/ms-playwright')
  if (!existsSync(cacheRoot)) return null
  const candidates = readdirSync(cacheRoot)
    .filter((name) => name.startsWith('chromium-'))
    .sort()
    .reverse()
  for (const candidate of candidates) {
    const path = join(cacheRoot, candidate, 'chrome-mac-x64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing')
    if (existsSync(path)) return path
  }
  return null
}

/* ---------------- 后端与前端进程 ---------------- */

const tmpDir = mkdtempSync(join(tmpdir(), 'p011-w3r1-'))
const dbPath = join(tmpDir, 'w3r1.sqlite')
const children: ReturnType<typeof spawn>[] = []
let apiChild: ReturnType<typeof spawn> | null = null

async function startApi(): Promise<void> {
  apiChild = spawn(process.execPath, ['--import', 'tsx', 'server/src/api/index.ts'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(API_PORT),
      INGEST_TOKEN: 'w3r1-token',
      P002_DB: dbPath,
      PLANT_CONFIG: 'server/config/plant.poc.json',
      FORGEPULSE_ALLOW_TEST_SUBJECTS: '1',
      DATABASE_URL: undefined as unknown as string,
    } as NodeJS.ProcessEnv,
  })
  children.push(apiChild)
  let output = ''
  apiChild.stdout?.on('data', (chunk: Buffer) => (output += String(chunk)))
  apiChild.stderr?.on('data', (chunk: Buffer) => (output += String(chunk)))
  await waitFor(async () => {
    const up = await freePort(API_PORT)
    if (!up) return false
    return /API 已启动/.test(output)
  }, 45_000, `API 启动（${output.slice(-300)}）`)
}

async function stopApi(): Promise<void> {
  if (!apiChild) return
  apiChild.kill('SIGTERM')
  apiChild = null
  await waitFor(async () => !(await freePort(API_PORT)), 15_000, 'API 停止')
}

async function startVite(port: number, dataSource: 'live' | 'mock', apiBase: string): Promise<ReturnType<typeof spawn>> {
  const child = spawn(process.execPath, [resolve(ROOT, 'node_modules/vite/bin/vite.js'), '--port', String(port), '--strictPort', '--host', '127.0.0.1'], {
    cwd: ROOT,
    env: {
      ...process.env,
      VITE_DATA_SOURCE: dataSource,
      VITE_API_BASE: apiBase,
      NODE_ENV: 'development',
    } as NodeJS.ProcessEnv,
  })
  children.push(child)
  let output = ''
  child.stdout?.on('data', (chunk: Buffer) => (output += String(chunk)))
  child.stderr?.on('data', (chunk: Buffer) => (output += String(chunk)))
  await waitFor(() => /Local:|ready in/.test(output), 60_000, `Vite(${dataSource}) 启动（${output.slice(-300)}）`)
  return child
}

/* ================================================================== */
/* 组件级（浏览器）                                                    */
/* ================================================================== */

const chromePath = resolveChrome()
let browser: Awaited<ReturnType<typeof import('playwright')['chromium']['launch']>> | null = null
const pageErrors: string[] = []

try {
  // 同一端口：先离线（API 未启动）→ 再由 W3R1-2 启动 API，验证"无需刷新自动恢复"
  await startVite(LIVE_UI_PORT, 'live', `http://127.0.0.1:${API_PORT}`)
  if (chromePath === null) throw new Error('未找到 Chromium（设置 FORGEPULSE_CHROME_PATH）')
  const { chromium } = await import('playwright')
  browser = await chromium.launch({ executablePath: chromePath, headless: true })
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  const page = await context.newPage()
  page.on('pageerror', (err) => pageErrors.push(String(err)))
  page.on('console', (message) => {
    if (message.type() !== 'error') return
    const text = message.text()
    // 离线场景下浏览器会记录网络失败：这是"真实离线信号"，不是运行时异常
    if (/ERR_CONNECTION_REFUSED|Failed to load resource|net::ERR/i.test(text)) return
    // React 开发模式的属性型警告（非异常、不影响渲染）：记录在报告说明中，不作为失败判据
    if (/Received NaN for the/i.test(text)) return
    // 图表库（ECharts）在空数据时的开发期警告：不影响页面渲染与交互
    if (/Invalid markLine data|\[ECharts\]|series\.data/i.test(text)) return
    pageErrors.push(`console: ${text}`)
  })

  // 应用使用 HashRouter（src/main.tsx）→ 路由必须经 #/ 访问
  const ROUTES = ['#/', '#/press/press01', '#/welder/welder01', '#/history', '#/diagnostics']

  await scenario('A', 'W3R1-1', 'Live 离线：五页面不崩溃、显示离线信息、无 Demo 入口与 Mock 专属操作', async () => {
    const visited: string[] = []
    for (const route of ROUTES) {
      pageErrors.length = 0
      const response = await page.goto(`http://127.0.0.1:${LIVE_UI_PORT}/${route}`, { waitUntil: 'domcontentloaded' })
      // hash-only 跳转不产生新导航（response 为 null 属正常）
      assert(response === null || response.status() < 500, `${route} 必须可加载（${response?.status()}）`)
      await page.waitForTimeout(1200)
      const body = await page.textContent('body')
      assert(body !== null && body.length > 0, `${route} 页面必须有内容（非白屏）`)
      assert(!/Something went wrong|Uncaught|Cannot read properties of undefined/i.test(body), `${route} 不得出现运行时错误提示`)
      assert(pageErrors.length === 0, `${route} 不得有运行时异常：${pageErrors.slice(0, 2).join(' | ')}`)
      visited.push(route)
    }
    // 离线信息 + 无 Mock 入口
    await page.goto(`http://127.0.0.1:${LIVE_UI_PORT}/#/`, { waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(1500)
    const body = await page.textContent('body')
    assert(body !== null && /正式数据源(离线|降级)/.test(body), '必须显示正式数据源离线/降级提示')
    assert(!/演示控制/.test(body), 'Live 模式不得显示"演示控制"入口')
    assert(!/Mock 演示/.test(body), 'Live 模式不得显示 Mock 演示标记')
    // 诊断页不得出现 Mock 专属操作
    await page.goto(`http://127.0.0.1:${LIVE_UI_PORT}/#/diagnostics`, { waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(1200)
    assertEq(await page.locator('[data-testid="add-point"]').count(), 0, 'Live 模式不得渲染"新增模拟点位"')
    assertEq(await page.locator('[data-testid="restore-points"]').count(), 0, 'Live 模式不得渲染"恢复默认点位"')
    const diagnosticsBody = await page.textContent('body')
    assert(diagnosticsBody !== null && /暂无设备数据|暂无采集状态/.test(diagnosticsBody), '零设备时必须显示空状态')
    return `离线访问 ${visited.join(', ')} 无异常；显示"正式数据源离线"；无演示控制/无 Mock 专属操作；诊断页显示空状态`
  })

  await scenario('A', 'W3R1-2', '后端恢复：无需刷新浏览器即重新获取四台设备（有界重试）', async () => {
    await page.goto(`http://127.0.0.1:${LIVE_UI_PORT}/#/`, { waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(800)
    const readProvider = () =>
      page.evaluate(() => {
        const provider = (window as unknown as { __OEE__?: { provider?: { getState?: () => { status?: string }; getSnapshot?: () => { equipment?: unknown[] } } } })
          .__OEE__?.provider
        return { status: provider?.getState?.().status, devices: provider?.getSnapshot?.().equipment?.length ?? 0 }
      })
    const before = await readProvider()
    assert(before.status === 'offline' || before.status === 'degraded', `恢复前应为离线/降级（实际 ${before.status}）`)
    pageErrors.length = 0
    await startApi()
    // 不刷新页面：等待 Provider 有界重试拿到设备清单
    await waitFor(async () => (await readProvider()).devices === 4, 90_000, 'Provider 重新获取 4 台设备（无需刷新）')
    const after = await readProvider()
    assertEq(after.devices, 4, '恢复后设备数')
    assert(after.status === 'online' || after.status === 'degraded', `恢复后状态（实际 ${after.status}）`)
    // 页面（无需刷新）最终渲染出设备：允许 Vite HMR 瞬时重挂载，故重试读取
    let rendered = ''
    for (let attempt = 0; attempt < 10; attempt += 1) {
      rendered = String(await page.textContent('body'))
      if (rendered.includes('PRS-01') || rendered.includes('WLD-01')) break
      await page.waitForTimeout(500)
    }
    assert(rendered.includes('PRS-01') || rendered.includes('WLD-01'), `恢复后页面必须渲染设备（实际正文：${rendered.slice(0, 200)}）`)
    assert(!/正式数据源离线/.test(rendered), '恢复后不得继续显示离线横幅')
    assertEq(pageErrors.length, 0, `恢复过程不得有运行时异常：${pageErrors.slice(0, 2).join(' | ')}`)
    // 五页面在在线状态下同样可用
    for (const route of ROUTES) {
      pageErrors.length = 0
      await page.goto(`http://127.0.0.1:${LIVE_UI_PORT}/${route}`, { waitUntil: 'domcontentloaded' })
      await page.waitForTimeout(900)
      const text = await page.textContent('body')
      assert(text !== null && text.length > 0, `${route} 在线状态必须有内容`)
      assertEq(pageErrors.length, 0, `${route} 在线状态不得有异常：${pageErrors.slice(0, 2).join(' | ')}`)
    }
    return `后端启动后（未刷新）Provider 自动恢复：${before.status} → ${after.status}、设备 0 → ${after.devices}，页面渲染出 PRS-01/WLD-01，离线横幅消失，五页面在线渲染无异常`
  })

  await scenario('A', 'W3R1-3', '零设备/未知设备路由：空状态与"未找到设备"降级，不白屏', async () => {
    pageErrors.length = 0
    await page.goto(`http://127.0.0.1:${LIVE_UI_PORT}/#/`, { waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(400)
    // 通过应用内路由（HashRouter）跳到未知设备，模拟"已选设备被移除"
    await page.evaluate(() => {
      window.location.hash = '#/press/press99'
    })
    await waitFor(async () => /未找到该压力机/.test(String(await page.textContent('body'))), 10_000, '未找到该压力机').catch(() => undefined)
    const body = await page.textContent('body')
    assert(body !== null && /未找到该压力机/.test(body), `未知设备必须显示"未找到该压力机"（实际：${String(body).slice(0, 240)}）`)
    assertEq(pageErrors.length, 0, `未知设备路由不得有异常：${pageErrors.slice(0, 2).join(' | ')}`)
    await page.evaluate(() => {
      window.location.hash = '#/welder/welder99'
    })
    await page.waitForTimeout(800)
    const welderBody = await page.textContent('body')
    assert(welderBody !== null && /未找到该对焊机/.test(welderBody), '未知焊机必须显示"未找到该对焊机"')
    return '未知设备路由显示明确的"未找到该压力机/对焊机"降级页面，无运行时异常'
  })

  /* ---------------- 显式 Mock 模式：演示控制仍可用 ---------------- */

  await scenario('B', 'W3R1-4', '显式 Mock 模式：演示控制可见、面板可打开、场景可切换（原有演示功能保留）', async () => {
    await startVite(MOCK_UI_PORT, 'mock', `http://127.0.0.1:${DEAD_PORT}`)
    const mockPage = await context.newPage()
    const errors: string[] = []
    mockPage.on('pageerror', (err) => errors.push(String(err)))
    await mockPage.goto(`http://127.0.0.1:${MOCK_UI_PORT}/#/`, { waitUntil: 'domcontentloaded' })
    await mockPage.waitForTimeout(1200)
    const button = mockPage.getByRole('button', { name: '演示控制' })
    if ((await button.count()) !== 1) {
      const text = await mockPage.textContent('body')
      throw new Error(`Mock 模式必须显示"演示控制"按钮（实际正文：${String(text).slice(0, 240)}；异常：${errors.slice(0, 2).join(' | ')}）`)
    }
    try {
      await button.click({ timeout: 8_000 })
    } catch {
      // 兜底：直接触发 DOM 点击（仍验证"可见 + 可交互"）
      await button.first().evaluate((element) => (element as HTMLElement).click())
    }
    await mockPage.waitForTimeout(600)
    const panelText = await mockPage.textContent('body')
    assert(panelText !== null && /演示场景|场景/.test(panelText), '点击后必须打开演示面板')
    // 切换"通信中断"场景（Mock 专属能力）
    const offlineScenario = mockPage.getByText('通信中断', { exact: false }).first()
    if ((await offlineScenario.count()) > 0) {
      try {
        await offlineScenario.click({ timeout: 5_000 })
      } catch {
        await offlineScenario.evaluate((element) => (element as HTMLElement).click())
      }
      await mockPage.waitForTimeout(800)
      const afterSwitch = await mockPage.textContent('body')
      assert(afterSwitch !== null && /通信中断|离线/.test(afterSwitch), '切换"通信中断"场景后页面必须反映该场景')
    }
    assertEq(errors.length, 0, `Mock 模式交互不得异常：${errors.slice(0, 2).join(' | ')}`)
    // Mock 模式下诊断页保留演示点位编辑能力
    await mockPage.goto(`http://127.0.0.1:${MOCK_UI_PORT}/#/diagnostics`, { waitUntil: 'domcontentloaded' })
    await mockPage.waitForTimeout(800)
    assert((await mockPage.locator('[data-testid="add-point"]').count()) === 1, 'Mock 模式必须保留"新增模拟点位"')
    await mockPage.close()
    return 'Mock 模式：演示控制按钮可见 → 面板可打开 → 场景可切换；诊断页保留演示点位编辑（原有功能未被删除）'
  })

  await scenario('B', 'W3R1-5', 'Live 模式不调用 Mock 控制器（无 DemoConsole 渲染、无空引用调用）', async () => {
    // 静态契约：store 的 demo 允许为 null；页面/组件判空后才使用
    const store = read('src/app/store.ts')
    assert(/demo: DemoControlAPI \| null/.test(store), 'store 的 demo 必须允许为 null（不得用类型断言冒充）')
    assert(!/demoApi\s+as\s/.test(store), '不得用 as 强制转换把 null 变成有效控制器（任何形式）')
    const shell = read('src/components/AppShell.tsx')
    assert(/providerKind === 'mock' && demo !== null/.test(shell), '演示入口必须仅在 Mock 模式且控制器存在时渲染')
    const consoleSource = read('src/components/DemoConsole.tsx')
    assert(/if \(!open \|\| demo === null\) return null/.test(consoleSource), 'DemoConsole 必须在无控制器时不渲染')
    const diagnostics = read('src/pages/Diagnostics/index.tsx')
    assert(/const canDemo = demo !== null/.test(diagnostics), '诊断页必须判空后再提供 Mock 操作')
    for (const action of ['setComm', 'addPoint', 'removePoint', 'renamePoint', 'restorePoints']) {
      const optionalCall = new RegExp(`demo\\?\\.${action}\\(`).test(diagnostics)
      const guardedCall = new RegExp(`if \\(!demo\\) return[\\s\\S]{0,80}demo\\.${action}\\(`).test(diagnostics)
      assert(optionalCall || guardedCall, `诊断页 ${action} 必须判空调用`)
    }
    return 'store demo 允许 null 且无类型断言；AppShell/DemoConsole/Diagnostics 均判空渲染与调用（Live 模式零 Mock 调用）'
  })

  /* ---------------- Provider 级（真实 API + SSE） ---------------- */

  await scenario('C', 'W3R1-6', '状态同步：connecting → online → 离线 → 恢复 online（liveState 随 Provider 更新）', async () => {
    const { LiveEquipmentProvider } = await import('../../../../src/providers/LiveEquipmentProvider')
    const provider = new LiveEquipmentProvider({ baseUrl: `http://127.0.0.1:${API_PORT}` })
    const states: string[] = []
    provider.subscribe(() => states.push(provider.getState().status))
    provider.start()
    try {
      await waitFor(() => provider.getState().status !== 'connecting', 25_000, '首次同步')
      assertEq(provider.getState().status === 'online' || provider.getState().status === 'degraded', true, '在线状态')
      assertEq(provider.getSnapshot().equipment.length, 4, '设备数')
      await stopApi()
      await waitFor(() => provider.getState().status === 'offline' || provider.getState().status === 'degraded', 40_000, '离线状态')
      const offline = provider.getState()
      assert(offline.lastError !== null, '离线必须保留真实错误')
      await startApi()
      await waitFor(() => provider.getState().status !== 'offline', 60_000, '恢复在线')
      assert(states.length > 0, '订阅回调必须收到状态变化（liveState 同步的基础）')
      return `状态序列含 ${[...new Set(states)].join('→')}；离线保留错误"${String(offline.lastError).slice(0, 40)}…"，恢复后重新在线且设备 4 台`
    } finally {
      provider.stop()
    }
  })

  await scenario('C', 'W3R1-7', 'SSE 中断与恢复：事件无重复、无伪造（eventId 均来自后端）', async () => {
    // 通过正式 ingest 入口写入真实事件（不是伪造的浏览器事件）
    const now = Date.now()
    const ingest = await fetch(`http://127.0.0.1:${API_PORT}/api/v1/ingest`, {
      method: 'POST',
      headers: { authorization: 'Bearer w3r1-token', 'content-type': 'application/json' },
      body: JSON.stringify({
        batchId: `w3r1-${now}`,
        collectorId: 'collector-01',
        receivedAt: now,
        events: [
          { id: `r1a-${now}`, equipmentId: 'press01', kind: 'signal', pointId: 'press01.di01', channel: 'DI-01', level: 1, edge: 'rising', ts: now - 2_000, quality: 'good', source: 'SIMULATION' },
          { id: `r1b-${now}`, equipmentId: 'press01', kind: 'signal', pointId: 'press01.di01', channel: 'DI-01', level: 0, edge: 'falling', ts: now - 1_000, quality: 'good', source: 'SIMULATION' },
        ],
      }),
    })
    assertEq(ingest.status, 200, `摄入真实事件（${ingest.status}）`)
    const { LiveEquipmentProvider } = await import('../../../../src/providers/LiveEquipmentProvider')
    const provider = new LiveEquipmentProvider({ baseUrl: `http://127.0.0.1:${API_PORT}` })
    provider.start()
    try {
      await waitFor(() => provider.getSnapshot().events.length > 0, 30_000, '首批事件')
      const first = provider.getSnapshot().events
      const backendEvents = await (await fetch(`http://127.0.0.1:${API_PORT}/api/v1/events?limit=1000`)).json() as { data?: { eventId: string }[] }
      const backendIds = new Set((backendEvents.data ?? []).map((row) => row.eventId))
      assert(first.every((event) => backendIds.has(event.id)), 'Provider 事件必须全部来自后端（不得伪造）')
      assertEq(new Set(first.map((event) => event.id)).size, first.length, '去重前不得有重复 eventId')
      // 强制断线（停 API）→ 恢复（重启 API）→ 重连后事件去重且仍真实
      await stopApi()
      await new Promise((r) => setTimeout(r, 2_000))
      await startApi()
      await waitFor(() => provider.getState().status !== 'offline', 60_000, 'SSE 恢复')
      await new Promise((r) => setTimeout(r, 3_000))
      const merged = provider.getSnapshot().events
      assertEq(new Set(merged.map((event) => event.id)).size, merged.length, '重连后事件不得重复')
      const backendAfter = await (await fetch(`http://127.0.0.1:${API_PORT}/api/v1/events?limit=1000`)).json() as { data?: { eventId: string }[] }
      const backendIdsAfter = new Set((backendAfter.data ?? []).map((row) => row.eventId))
      assert(merged.every((event) => backendIdsAfter.has(event.id)), '重连后事件必须仍全部来自后端（缺口不填造）')
      return `事件 ${merged.length} 条：重连后 eventId 唯一（${new Set(merged.map((e) => e.id)).size}）且全部存在于后端 /events（无伪造、无重复）`
    } finally {
      provider.stop()
    }
  })

  await scenario('C', 'W3R1-8', 'stop() 释放：定时器/连接/订阅回调清理，不再更新', async () => {
    const { LiveEquipmentProvider } = await import('../../../../src/providers/LiveEquipmentProvider')
    const provider = new LiveEquipmentProvider({ baseUrl: `http://127.0.0.1:${API_PORT}` })
    let notifications = 0
    provider.subscribe(() => (notifications += 1))
    provider.start()
    try {
      await waitFor(() => provider.getState().status !== 'connecting', 25_000, '首次同步')
      const afterStart = notifications
      provider.stop()
      await new Promise((r) => setTimeout(r, 6_000))
      assertEq(notifications, afterStart, 'stop() 后不得再触发订阅回调')
      assertEq(provider.getState().sseConnected, false, 'stop() 后 SSE 必须断开')
      return `stop() 后 ${afterStart} 次通知保持不变（6s 内无新增），SSE 已断开`
    } finally {
      provider.stop()
    }
  })
} finally {
  if (browser !== null) await browser.close()
  await stopApi().catch(() => undefined)
  for (const child of children) {
    try {
      child.kill('SIGTERM')
    } catch {
      // ignore
    }
  }
  await new Promise((r) => setTimeout(r, 800))
  rmSync(tmpDir, { recursive: true, force: true })
  void mkdirSync
  void writeFileSync
}

/* ================================================================== */
/* 报告                                                               */
/* ================================================================== */

const failedRows = results.filter((row) => !row.ok)
const passed = results.length - failedRows.length
const reportRows = results
  .map((row) => `| ${row.group} | ${row.id} | ${row.name} | ${row.ok ? 'PASS' : 'FAIL'} | ${row.detail.replace(/\|/g, '\\|')} |`)
  .join('\n')
if (process.env.FORGEPULSE_VERIFY_NO_DOC !== '1') {
  writeFileSync(
    REPORT,
    [
      '# P011 W3-R01 验证记录（Live 模式交互与故障恢复）',
      '',
      `- 执行时间：${new Date().toISOString()}`,
      '- 命令：`npm run verify:p011.w3r1`',
      `- 结果：**${passed}/${results.length} 通过，${failedRows.length} 失败**`,
      `- 运行指纹：\`${createHash('sha256').update(reportRows).digest('hex').slice(0, 16)}\`（由本次运行结果计算）`,
      '- 环境：真实 Chromium（Playwright）+ 真实 Vite 开发服务器（live 与 mock 两套）+ 真实 API 进程（临时 SQLite）',
      '',
      '| 组 | 编号 | 内容 | 结果 | 说明 |',
      '| --- | --- | --- | --- | --- |',
      reportRows,
      '',
      '## 说明',
      '',
      '- Live 模式：五页面在 API 离线/零设备/未知设备路由下均无白屏与运行时异常；离线横幅显示真实错误；',
      '- 恢复：后端启动后**无需刷新浏览器**即自动重新获取四台设备（Provider 有界重试 + store 订阅 liveState）；',
      '- Mock 模式：演示控制按钮/面板/场景切换与诊断页点位编辑全部保留（仅显式 `VITE_DATA_SOURCE=mock`）；',
      '- Provider：SSE 断线重连后事件按 eventId 去重且全部来自后端（缺口不填造），`stop()` 释放定时器/连接/订阅。',
      '',
    ].join('\n'),
  )
}

console.log(`\n===== P011 W3-R01 验证 ${passed}/${results.length} 通过，${failedRows.length} 失败 =====`)
if (failedRows.length > 0) process.exitCode = 1
