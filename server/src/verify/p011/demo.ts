#!/usr/bin/env tsx
/**
 * P011 / R03 · 正式演示入口（`npm run demo`）启动回归
 *
 * 覆盖内容（全部走**正式入口**，不用 `startDemoStack()` 直调代替）：
 *  D0 入口守卫：`node scripts/demo.mjs` 在 Node 22（strip-only TS）下给出明确指引并非零退出
 *  D1 一键启动：`npm run demo`（sim → api → collector → ui）就绪，健康 200、采集真实流动、心跳推进
 *  D2 Dashboard 页面核查：真实 Chromium 打开 6 个既有页面 + OEE 面板，截图、控制台错误、API 一致性
 *  D3 无 Mock 回退：杀掉 API 后页面必须显示"正式数据源离线…页面不显示 Mock 数据"
 *  D4 Ctrl+C：SIGINT 到进程组 → 主进程退出、所有端口释放、无残留子进程
 *  D5 启动失败：API 端口被占用 → 非零退出并点名组件
 *
 * 纪律：不断言"看起来正常"，每项均为可被反例击穿的观察；不修改验收断言来凑绿。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '../../../..')
const REPORT = resolve(ROOT, 'docs/p011-demo-verification.md')
const SHOTS = resolve(ROOT, 'docs/screenshots')
// 演示栈端口：避开开发者常用端口（可经环境变量覆盖）
const API_PORT = Number(process.env.DEMO_API_PORT ?? 8190)
const UI_PORT = Number(process.env.DEMO_UI_PORT ?? 5273)
const SIM_PORTS = [15021, 15022, 15023, 15024]
const apiBase = `http://127.0.0.1:${API_PORT}`

type Verdict = 'PASS' | 'FAIL' | 'BLOCKED' | 'NOT VERIFIED'
interface Row {
  id: string
  name: string
  ok: boolean
  verdict: Verdict
  detail: string
}
const rows: Row[] = []

function record(id: string, name: string, ok: boolean, detail: string): void {
  const verdict: Verdict = ok
    ? detail.startsWith('BLOCKED:')
      ? 'BLOCKED'
      : detail.startsWith('NOT VERIFIED:')
        ? 'NOT VERIFIED'
        : 'PASS'
    : 'FAIL'
  rows.push({ id, name, ok, verdict, detail })
  console.log(`${verdict} | ${id} | ${name} | ${detail}`.slice(0, 400))
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}
function assertEq<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) throw new Error(`${message}：期望 ${String(expected)}，实际 ${String(actual)}`)
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const ONLY = process.env.FORGEPULSE_VERIFY_ONLY?.split(',').map((entry) => entry.trim()).filter((e) => e.length > 0) ?? []

async function scenario(id: string, name: string, fn: () => Promise<string> | string): Promise<void> {
  if (ONLY.length > 0 && !ONLY.some((entry) => id.includes(entry) || name.includes(entry))) return
  try {
    record(id, name, true, (await fn()) ?? '')
  } catch (err) {
    record(id, name, false, String(err instanceof Error ? err.message : err).slice(0, 700))
  }
}

async function waitFor(fn: () => Promise<boolean> | boolean, timeoutMs: number, label: string): Promise<void> {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    if (await fn()) return
    await sleep(250)
  }
  throw new Error(`等待超时：${label}`)
}

async function httpStatus(url: string): Promise<number> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(2_500) })
    return response.status
  } catch {
    return 0
  }
}

function portListening(port: number): Promise<boolean> {
  return new Promise((resolvePromise) => {
    import('node:net').then(({ connect }) => {
      const socket = connect({ host: '127.0.0.1', port })
      socket.setTimeout(500)
      const done = (value: boolean) => {
        socket.destroy()
        resolvePromise(value)
      }
      socket.once('connect', () => done(true))
      socket.once('error', () => done(false))
      socket.once('timeout', () => done(false))
    })
  })
}

/* ---------------- 正式入口进程 ---------------- */

interface DemoRun {
  child: ChildProcess
  output: () => string
  exited: () => { code: number | null; signal: NodeJS.Signals | null } | null
  waitExit: (timeoutMs: number) => Promise<{ code: number | null; signal: NodeJS.Signals | null }>
}

/** 用**正式 npm 入口**启动；`detached` 以便模拟 Ctrl+C（整个进程组收到 SIGINT） */
function startNpmDemo(args: string[]): DemoRun {
  const child = spawn('npm', ['run', 'demo', '--', ...args], {
    cwd: ROOT,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, FORGEPULSE_VERIFY_NO_DOC: '1', DEMO_API_PORT: String(API_PORT), DEMO_UI_PORT: String(UI_PORT) },
  })
  let buffer = ''
  child.on('error', (err) => (buffer += `\n[spawn error] ${String(err)}\n`))
  child.on('spawn', () => (buffer += `[spawned pid=${String(child.pid)}]\n`))
  child.stdout?.on('data', (chunk: Buffer) => (buffer += String(chunk)))
  child.stderr?.on('data', (chunk: Buffer) => (buffer += String(chunk)))
  let exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null
  child.once('exit', (code, signal) => {
    exitInfo = { code, signal }
  })
  return {
    child,
    output: () => buffer,
    exited: () => exitInfo,
    waitExit: async (timeoutMs: number) => {
      const startedAt = Date.now()
      while (Date.now() - startedAt < timeoutMs) {
        if (exitInfo) return exitInfo
        await sleep(200)
      }
      throw new Error(`进程未在 ${timeoutMs}ms 内退出；最后输出：${buffer.slice(-400)}`)
    },
  }
}

async function killPortOwner(port: number): Promise<number[]> {
  // macOS：按监听端口找到进程（API 是 npm → tsx → node 的孙进程，只能按端口定位）
  const listed = spawn('lsof', ['-ti', `tcp:${port}`, '-sTCP:LISTEN'])
  let out = ''
  listed.stdout?.on('data', (chunk: Buffer) => (out += String(chunk)))
  await new Promise((r) => listed.once('exit', r))
  const pids = out
    .split('\n')
    .map((line) => Number(line.trim()))
    .filter((pid) => Number.isFinite(pid) && pid > 0)
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGTERM')
    } catch {
      // 已退出
    }
  }
  return pids
}

async function releaseAll(): Promise<void> {
  for (const port of [API_PORT, UI_PORT, ...SIM_PORTS]) await killPortOwner(port)
  await sleep(800)
}

/* ---------------- 主流程 ---------------- */

const nodeVersion = process.version
console.log(`[p011.demo] node=${nodeVersion} platform=${process.platform}`)

// 前置：端口必须空闲（否则无法区分"我们启动的"与"别人占用"）
{
  const occupied: number[] = []
  for (const port of [API_PORT, UI_PORT, ...SIM_PORTS]) if (await portListening(port)) occupied.push(port)
  if (occupied.length > 0) {
    console.log(`[p011.demo] 端口被占用，先清理：${occupied.join(',')}`)
    await releaseAll()
  }
  const stillOccupied: number[] = []
  for (const port of [API_PORT, UI_PORT, ...SIM_PORTS]) if (await portListening(port)) stillOccupied.push(port)
  if (stillOccupied.length > 0) {
    console.error(`[p011.demo] 端口仍被占用，无法进行启动验证：${stillOccupied.join(',')}`)
    process.exit(3)
  }
}

mkdirSync(SHOTS, { recursive: true })

/* D0 入口守卫：直接用 node 运行必须给出明确指引（Node 22 strip-only TS 限制） */
await scenario('D0', '入口守卫：node scripts/demo.mjs 给出明确指引并非零退出', async () => {
  const child = spawn(process.execPath, ['scripts/demo.mjs', '--headless'], { cwd: ROOT })
  let out = ''
  child.stdout?.on('data', (chunk: Buffer) => (out += String(chunk)))
  child.stderr?.on('data', (chunk: Buffer) => (out += String(chunk)))
  const code = await new Promise<number | null>((r) => child.once('exit', (c) => r(c)))
  assert(code !== 0, `绕过正式入口直接运行必须非零退出（实际 ${String(code)}）`)
  assert(/npm run demo/.test(out), `错误信息必须指向正式入口（实际输出：${out.slice(-200)}）`)
  assert(!/ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX/.test(out), '不应把加载器堆栈直接抛给用户')
  return `node ${nodeVersion} 直接执行 scripts/demo.mjs → exit=${String(code)}，提示"${out.split('\n').find((l) => l.includes('npm run demo'))?.trim().slice(0, 80)}…"`
})

/* D1 一键启动（正式入口） */
let demo: DemoRun | null = null
let httpEvidence = ''
await scenario('D1', 'npm run demo 一键启动（sim→api→collector→ui）并真实采集', async () => {
  console.log('[p011.demo] starting: npm run demo (foreground 正式入口)')
  demo = startNpmDemo([])
  const run = demo
  const progress = setInterval(() => {
    console.log(`[p011.demo] …waiting ready（output ${run.output().length} chars, exit=${JSON.stringify(run.exited())}）`)
  }, 15_000)
  try {
    await waitFor(
      () => {
        // 进程提前退出 → 立即失败（不再空等 180s，且必须把真实错误带出来）
        const exit = run.exited()
        if (exit !== null && !/链路已就绪/.test(run.output())) {
          throw new Error(
            `npm run demo 启动失败（exit=${String(exit.code)} signal=${String(exit.signal)}）：${run.output().slice(-500)}`,
          )
        }
        return /链路已就绪（components=sim→api→collector→ui）/.test(run.output())
      },
      180_000,
      `npm run demo 就绪（最后输出：${run.output().slice(-600)}）`,
    )
  } finally {
    clearInterval(progress)
  }
  const health = await fetch(`${apiBase}/api/v1/health`)
  assertEq(health.status, 200, 'API /api/v1/health 必须 200')
  const healthBody = (await health.json()) as {
    data?: { status?: string; counts?: Record<string, number>; equipment?: { equipmentId: string; commStatus?: string }[] }
  }
  const equipmentIds = (healthBody.data?.equipment ?? []).map((entry) => entry.equipmentId)
  assertEq(equipmentIds.length, 4, `演示默认设备数必须为 4（实际 ${equipmentIds.join(',')}）`)
  assert(
    (healthBody.data?.equipment ?? []).every((entry) => entry.commStatus === 'online'),
    '全部设备通信必须 online',
  )
  for (const port of SIM_PORTS) assert(await portListening(port), `模拟从站端口 ${port} 必须监听`)
  assert(await portListening(UI_PORT), `Dashboard 端口 ${UI_PORT} 必须监听`)

  // 真实采集：事件计数必须增长（不是固定 sleep 后的静态快照）
  const countsBefore = healthBody.data?.counts ?? {}
  const signalBefore = Number(countsBefore.signal_event ?? 0)
  const stateUrl = `${apiBase}/api/v1/equipment/press01/state`
  const heartbeat1 = ((await (await fetch(stateUrl)).json()) as { data?: { lastCommAt?: { epochMs?: number } } }).data?.lastCommAt
    ?.epochMs
  await sleep(13_000)
  const healthAfter = (await (await fetch(`${apiBase}/api/v1/health`)).json()) as { data?: { counts?: Record<string, number> } }
  const signalAfter = Number(healthAfter.data?.counts?.signal_event ?? 0)
  const heartbeat2 = ((await (await fetch(stateUrl)).json()) as { data?: { lastCommAt?: { epochMs?: number } } }).data?.lastCommAt
    ?.epochMs
  assert(signalAfter > signalBefore, `13s 内信号事件必须增长（${signalBefore} → ${signalAfter}）`)
  assert(
    typeof heartbeat1 === 'number' && typeof heartbeat2 === 'number' && heartbeat2 > heartbeat1,
    `周期心跳必须推进（${String(heartbeat1)} → ${String(heartbeat2)}）`,
  )
  const uiStatus = await httpStatus(`http://127.0.0.1:${UI_PORT}/`)
  assertEq(uiStatus, 200, 'Dashboard HTTP 必须 200')
  httpEvidence = `health=200、设备 ${equipmentIds.join('/')} 全部 online、信号事件 ${signalBefore}→${signalAfter}（13s）、心跳 ${String(
    heartbeat1,
  )}→${String(heartbeat2)}、从站端口 15021-15024 监听、Dashboard 5173=200`
  return `node ${nodeVersion} + npm run demo：${httpEvidence}`
})

/* D2 Dashboard 页面核查（真实 Chromium） */
await scenario('D2', '真实 Chromium 打开既有 6 个页面 + OEE 面板（截图 / 控制台 / API 一致性）', async () => {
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
    return 'BLOCKED: 本机未找到 Chromium（可用 FORGEPULSE_CHROME_PATH 指定）——Dashboard 未获得渲染证据，不得计为 PASS'
  }
  const { chromium } = await import('playwright')
  const browser = await chromium.launch({ executablePath: chromePath, headless: true })
  const pages: { id: string; path: string; expect: RegExp[]; shot: string }[] = [
    { id: 'overview', path: '/#/', expect: [/设备总览|设备概览|PRS-01/], shot: 'p011-demo-01-overview.png' },
    { id: 'press', path: '/#/press/press01', expect: [/压力机|PRS-01/], shot: 'p011-demo-02-press.png' },
    { id: 'welder', path: '/#/welder/welder01', expect: [/对焊机|WLD-01/], shot: 'p011-demo-03-welder.png' },
    { id: 'history', path: '/#/history', expect: [/历史/], shot: 'p011-demo-04-history.png' },
    { id: 'diagnostics', path: '/#/diagnostics', expect: [/采集诊断|诊断/], shot: 'p011-demo-05-diagnostics.png' },
    { id: 'config', path: '/#/config', expect: [/配置|工作台/], shot: 'p011-demo-06-config.png' },
  ]
  /** 滚动到指定面板并截图（元素级特写：验收人需要看清面板内容） */
  const shotPanel = async (
    page: import('playwright').Page,
    text: string,
    file: string,
    minBytes = 15_000,
  ): Promise<string> => {
    const locator = page.getByText(text, { exact: false }).first()
    await locator.waitFor({ state: 'attached', timeout: 15_000 })
    // 把**整个面板**滚到视口中央（只滚到"可见"会让面板贴在画面下缘，截不全）
    await locator.evaluate((el) => {
      const container = el.closest('section') ?? el.parentElement ?? el
      container.scrollIntoView({ block: 'center' })
    })
    await page.waitForTimeout(1_800)
    const path = join(SHOTS, file)
    await page.screenshot({ path, fullPage: false })
    const size = statSync(path).size
    assert(size >= minBytes, `${file} 截图疑似空白（${size} bytes < ${minBytes}）`)
    return `${file}(${Math.round(size / 1024)}KB)`
  }
  const collected: string[] = []
  let apiRequests = 0
  const pageErrors: string[] = []
  const consoleErrors: string[] = []
  let sourceBadgeOk = false
  let oeeState = ''
  let currentPage = 'overview'
  try {
    const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } })
    page.on('pageerror', (err) => pageErrors.push(String(err)))
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(`[${currentPage}] ${msg.text()}`)
      if (msg.type() === 'error' && /Received NaN/.test(msg.text())) {
        void Promise.all(msg.args().map((arg) => arg.jsonValue().catch(() => '<unserializable>'))).then((values) => {
          console.log('[p011.demo] NaN 诊断：', JSON.stringify(values).slice(0, 1500))
        })
      }
    })
    page.on('request', (request) => {
      // 正式数据源必须走到 API（证明不是本地 Mock）
      if (request.url().startsWith(apiBase)) apiRequests += 1
    })
    for (const target of pages) {
      currentPage = target.id
      await page.goto(`http://127.0.0.1:${UI_PORT}${target.path}`, { waitUntil: 'domcontentloaded' })
      await page.waitForTimeout(3_500)
      const body = (await page.textContent('body')) ?? ''
      assert(body.trim().length > 500, `${target.id} 页面不得为空白（正文 ${body.trim().length} 字符）`)
      // 页面不得把 NaN/undefined 渲染成可见文本（真实数据缺失时必须显示 UNKNOWN/--）
      const badTexts = (await page.evaluate(() =>
        Array.from(document.querySelectorAll('*'))
          .filter((el) => el.children.length === 0 && /\bNaN\b|\bundefined\b/.test(el.textContent ?? ''))
          .slice(0, 5)
          .map((el) => `${(el.textContent ?? '').trim().slice(0, 40)} @${el.className || el.tagName}`),
      )) as string[]
      assertEq(badTexts.length, 0, `${target.id} 页面不得渲染 NaN/undefined（${badTexts.join(' | ')}）`)
      for (const pattern of target.expect) assert(pattern.test(body), `${target.id} 页面缺少预期内容 ${String(pattern)}`)
      const shotPath = join(SHOTS, target.shot)
      // 整页截图（验收人需要看到 OEE 面板/趋势等折叠区内容）
      await page.screenshot({ path: shotPath, fullPage: true })
      collected.push(`${target.id}(${body.trim().length}字符)→${target.shot}`)
      if (target.id === 'overview') {
        sourceBadgeOk = /模拟数据/.test(body) && /未经现场验证/.test(body) && /正式 API/.test(body)
        assert(sourceBadgeOk, '设备总览必须标注"模拟数据 / 未经现场验证 / 数据源：正式 API"')
        const oee = body.includes('OEE') || body.includes('综合评价')
        assert(oee, '设备总览必须包含 OEE 面板标题')
        oeeState = /INSUFFICIENT_DATA/.test(body)
          ? 'INSUFFICIENT_DATA（数据不足，符合演示库无计划/质量事实）'
          : /缺少业务凭据/.test(body)
            ? '缺少业务凭据（OEE 需 fact.read 认证，页面如实提示）'
            : 'UNKNOWN（未识别到明确状态）'
        assert(oeeState !== 'UNKNOWN（未识别到明确状态）', `OEE 面板必须显示可解释状态（实际正文片段：${body.slice(0, 200)}）`)
      }
      if (target.id === 'press') assert(/采集|通信/.test(body), '压力机详情必须展示通信/采集信息')
      if (target.id === 'diagnostics') assert(/Modbus|通信/.test(body), '采集诊断必须展示 Modbus/通信信息')
      if (target.id === 'config') assert(/草稿|版本|校验/.test(body), '配置工作台必须展示草稿/版本/校验入口')
    }
    // 关键业务面板特写（同一浏览器会话，正式 Live 数据）
    await page.goto(`http://127.0.0.1:${UI_PORT}/#/`, { waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(2_500)
    collected.push(await shotPanel(page, '正式 OEE', 'p011-demo-08-oee-panel.png'))
    await page.goto(`http://127.0.0.1:${UI_PORT}/#/press/press01`, { waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(2_500)
    collected.push(await shotPanel(page, '业务事实', 'p011-demo-09-business-facts.png'))
    await page.goto(`http://127.0.0.1:${UI_PORT}/#/diagnostics`, { waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(2_500)
    collected.push(await shotPanel(page, '采集诊断（正式 API）', 'p011-demo-10-acquisition-diagnostics.png'))
    collected.push(await shotPanel(page, '配置发布状态', 'p011-demo-11-config-runtime.png'))
    assert(apiRequests > 0, '页面必须向正式 API 发起请求（否则可能是 Mock 数据源）')
    assertEq(pageErrors.length, 0, `不得出现页面级运行时异常（${pageErrors.join(' | ')}）`)
    const fatal = consoleErrors.filter((line) => !/favicon|404 \(Not Found\)/i.test(line))
    assertEq(fatal.length, 0, `控制台不得有阻断性错误（${fatal.join(' | ')}）`)
    const version = browser.version()
    return (
      `Chromium ${version}（headless）+ 正式 Live 数据源：${collected.join('、')}；` +
      `页面请求命中 API ${apiRequests} 次；来源徽标=模拟数据/未经现场验证/正式 API；OEE 面板=${oeeState}；` +
      `pageerror ${pageErrors.length}、控制台阻断错误 ${fatal.length}；截图目录 docs/screenshots/`
    )
  } finally {
    await browser.close()
  }
})

/* D3 无 Mock 回退：停掉 API 后页面必须如实显示离线，且不编造数据 */
await scenario('D3', '无 Mock 回退：API 停止后页面显示"正式数据源离线…不显示 Mock 数据"', async () => {
  const pids = await killPortOwner(API_PORT)
  assert(pids.length > 0, '必须能定位到 API 进程（按 8090 端口）')
  await waitFor(async () => (await httpStatus(`${apiBase}/api/v1/health`)) === 0, 20_000, 'API 端口关闭')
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
  if (chromePath === null) return 'BLOCKED: 本机未找到 Chromium——离线行为未获得渲染证据'
  const { chromium } = await import('playwright')
  const browser = await chromium.launch({ executablePath: chromePath, headless: true })
  try {
    const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } })
    await page.goto(`http://127.0.0.1:${UI_PORT}/#/`, { waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(6_000)
    const body = (await page.textContent('body')) ?? ''
    const shotPath = join(SHOTS, 'p011-demo-07-offline-no-mock.png')
    await page.screenshot({ path: shotPath, fullPage: true })
    assert(/正式数据源离线|正式数据源降级/.test(body), `页面必须显示正式数据源离线/降级提示（正文片段：${body.slice(0, 300)}）`)
    assert(/页面不显示 Mock/.test(body), '离线提示必须声明不显示 Mock 数据')
    return `停止 API（pid ${pids.join(',')}）后：页面出现"正式数据源离线…页面不显示 Mock 数据"；截图 p011-demo-07-offline-no-mock.png`
  } finally {
    await browser.close()
  }
})

/* D4 Ctrl+C：SIGINT 到进程组 → 全部退出并释放端口 */
await scenario('D4', 'Ctrl+C（SIGINT）结束：主进程退出且 8090/5173/15021-15024 全部释放', async () => {
  const run = demo
  assert(run !== null, '前提：D1 已通过正式入口启动')
  assert(run.exited() === null, '清空前主进程应仍在运行')
  const pgid = run.child.pid
  assert(typeof pgid === 'number', '必须记录进程组 id')
  process.kill(-pgid, 'SIGINT')
  const exit = await run.waitExit(45_000)
  assert(exit.code === 0 || exit.signal === 'SIGINT', `主进程应正常退出（code=${String(exit.code)} signal=${String(exit.signal)}）`)
  let released = false
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    const listening: number[] = []
    for (const port of [API_PORT, UI_PORT, ...SIM_PORTS]) if (await portListening(port)) listening.push(port)
    if (listening.length === 0) {
      released = true
      break
    }
    await sleep(500)
  }
  assert(released, 'Ctrl+C 后所有端口必须释放（无残留子进程占用）')
  const residue = await (async () => {
    const listed = spawn('ps', ['-o', 'pid=,command=', '-g', String(pgid)])
    let out = ''
    listed.stdout?.on('data', (chunk: Buffer) => (out += String(chunk)))
    await new Promise((r) => listed.once('exit', r))
    return out.split('\n').filter((line) => line.trim().length > 0)
  })()
  assertEq(residue.length, 0, `进程组内不得有残留进程（${residue.join(' | ').slice(0, 200)}）`)
  return `SIGINT 到进程组 ${pgid}：主进程 code=${String(exit.code)} signal=${String(exit.signal)}；8090/5173/15021-15024 均释放；进程组无残留`
})

/* D5 启动失败必须非零 + 点名组件 */
await scenario('D5', '启动失败语义：API 端口被占用 → 非零退出并点名组件', async () => {
  console.log('[D5] 绑定占位端口', API_PORT)
  // 用回 503 的 HTTP 服务占位（真实"端口被别的服务占用"场景）
  const blocker = createServer((_req, res) => {
    res.writeHead(503, { 'content-type': 'application/json' })
    res.end('{"error":{"code":"occupied"}}')
  })
  await new Promise<void>((r) => blocker.listen(API_PORT, '127.0.0.1', () => r()))
  console.log('[D5] 占位端口已绑定，启动 npm run demo')
  try {
    const run = startNpmDemo(['--headless'])
    const exit = await run.waitExit(120_000)
    console.log('[D5] 退出：', JSON.stringify(exit), '输出长度', run.output().length)
    const out = run.output()
    assert(exit.code !== 0, `启动失败必须非零退出（实际 ${String(exit.code)}）`)
    assert(/启动失败：组件=api/.test(out), `必须点名失败组件（实际输出：${out.slice(-400)}）`)
    assert(!/链路已就绪/.test(out), '失败时不得声称已就绪')
    return `占用 8090 → npm run demo 退出码 ${String(exit.code)}，输出"${out.split('\n').find((l) => l.includes('启动失败'))?.trim().slice(0, 90)}…"`
  } finally {
    await new Promise<void>((r) => blocker.close(() => r()))
    await releaseAll()
  }
})

/* ---------------- 报告 ---------------- */

const failed = rows.filter((row) => row.verdict === 'FAIL')
const passed = rows.filter((row) => row.verdict === 'PASS').length
const blocked = rows.filter((row) => row.verdict === 'BLOCKED').length
const notVerified = rows.filter((row) => row.verdict === 'NOT VERIFIED').length
const table = rows
  .map((row) => `| ${row.id} | ${row.name} | ${row.verdict} | ${row.detail.replace(/\|/g, '\\|')} |`)
  .join('\n')

console.log('')
console.log('='.repeat(80))
console.log(
  `P011 演示启动验证 PASS ${passed} / FAIL ${failed.length} / BLOCKED ${blocked} / NOT VERIFIED ${notVerified}（共 ${rows.length} 项，node ${nodeVersion}）`,
)
console.log('='.repeat(80))

if (process.env.FORGEPULSE_VERIFY_NO_DOC !== '1') {
  writeFileSync(
    REPORT,
    [
      '# P011 演示启动验证记录（`npm run demo`）',
      '',
      `- 执行时间：${new Date().toISOString()}`,
      `- Node.js：\`${nodeVersion}\`（${process.platform}）`,
      '- 命令：`npm run verify:p011.demo`（内部通过**正式入口** `npm run demo` 启动，不直调 `startDemoStack()`）',
      `- 结果：**PASS ${passed} / FAIL ${failed.length} / BLOCKED ${blocked} / NOT VERIFIED ${notVerified}**（共 ${rows.length} 项）`,
      `- 运行指纹：\`${createHash('sha256').update(table).digest('hex').slice(0, 16)}\``,
      '',
      '| 编号 | 内容 | 结果 | 证据 |',
      '| --- | --- | --- | --- |',
      table,
      '',
      '## 证据文件',
      '',
      '| 文件 | 内容 |',
      '| --- | --- |',
      '| `docs/screenshots/p011-demo-01-overview.png` | 设备总览（来源徽标 + OEE 面板） |',
      '| `docs/screenshots/p011-demo-02-press.png` | 压力机详情 |',
      '| `docs/screenshots/p011-demo-03-welder.png` | 对焊机详情 |',
      '| `docs/screenshots/p011-demo-04-history.png` | 历史查询 |',
      '| `docs/screenshots/p011-demo-05-diagnostics.png` | 采集诊断 |',
      '| `docs/screenshots/p011-demo-06-config.png` | 配置管理与业务操作入口 |',
      '| `docs/screenshots/p011-demo-07-offline-no-mock.png` | 停 API 后"正式数据源离线…不显示 Mock 数据" |',
      '| `docs/screenshots/p011-demo-08-oee-panel.png` | OEE 面板特写（正式评价 API + readiness/原因码） |',
      '| `docs/screenshots/p011-demo-09-business-facts.png` | 业务事实面板特写（DRAFT 录入 / 独立确认入口） |',
      '| `docs/screenshots/p011-demo-10-acquisition-diagnostics.png` | 采集诊断面板特写（采集健康/投递/质量） |',
      '| `docs/screenshots/p011-demo-11-config-runtime.png` | 配置发布状态特写（运行版本/生效区间/Collector） |',
      '',
      '> 说明：截图由真实 Chromium（headless）打开 `http://127.0.0.1:5173` 产生；数据来自正式 Live Provider（页面请求命中 `/api/v1`）。',
      '',
    ].join('\n'),
  )
}

if (failed.length > 0) process.exit(1)
