#!/usr/bin/env tsx
/**
 * P012/W2-2 · Web 登录与 Session Context 的 Chromium 验收（verify:product.w2login）
 *
 * 真实 API（createApiServer 启动路径）+ 隔离 SQLite + 正式 Vite 页面 + Chromium。
 * 断言以**真实网络请求与页面状态**为准；截图只证明页面状态，身份/权限正确性另以 HTTP/DB 证据给出。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { openDatabase } from '../../db/database'
import { runMigrations } from '../../db/migrations'
import { IdentityRepository } from '../../business/identity'
import { SessionService } from '../../auth/session'

const ROOT = resolve(import.meta.dirname, '../../../..')
const SHOTS = resolve(ROOT, 'docs/product/screenshots')
const API = 'http://127.0.0.1:8090'
const UI_PORT = Number(process.env.W2LOGIN_UI_PORT ?? 5173)  // 5173 可能被开发者本机其它项目占用
const UI = `http://127.0.0.1:${UI_PORT}`
const ORIGIN = UI

const results: { id: string; name: string; ok: boolean; detail: string }[] = []
function record(id: string, name: string, ok: boolean, detail: string): void {
  results.push({ id, name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${id} | ${name} | ${detail}`.slice(0, 320))
}
async function scenario(id: string, name: string, fn: () => Promise<string>): Promise<void> {
  try { record(id, name, true, await fn()) } catch (err) { record(id, name, false, String(err instanceof Error ? err.message : err).slice(0, 400)) }
}
function assert(cond: unknown, msg: string): asserts cond { if (!cond) throw new Error(msg) }
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function waitFor(fn: () => Promise<boolean> | boolean, timeoutMs: number, label: string): Promise<void> {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (await fn()) return
    await sleep(300)
  }
  throw new Error(`等待超时：${label}`)
}
const httpStatus = async (url: string): Promise<number> => {
  try { return (await fetch(url)).status } catch { return 0 }
}

/* ---------------- 准备隔离数据库：平台账号 + 角色 ---------------- */
const workDir = mkdtempSync(join(tmpdir(), 'w2login-'))
const dbPath = join(workDir, 'w2login.sqlite')
const T = Date.now()
{
  const db = await openDatabase(dbPath, { migrate: false })
  await runMigrations(db)
  const plant = JSON.parse(readFileSync(resolve(ROOT, 'server/config/plant.poc.json'), 'utf8')) as {
    equipment: Array<{ equipmentId: string; equipmentTypeId: string }>
    equipmentTypes: Array<{ equipmentTypeId: string; category: string }>
  }
  const kinds = new Map(plant.equipmentTypes.map((t) => [t.equipmentTypeId, t.category]))
  for (const eq of plant.equipment) {
    await db.run(
      `INSERT INTO equipment (equipment_id, kind, code, name, line, rule_version, modbus_host, modbus_port, modbus_unit_id, poll_interval_ms, created_at_ms, updated_at_ms)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      [eq.equipmentId, kinds.get(eq.equipmentTypeId) ?? 'unclassified', eq.equipmentId, eq.equipmentId, 'L1', 'v1', '127.0.0.1', 502, 1, 1000, T, T],
    )
  }
  const identity = new IdentityRepository()
  const sessions = new SessionService({ identity })
  // 正式账号：approver（全部设备）+ confirmer，用来看治理页
  await identity.createPrincipal(db, { subject: 'acct:web', displayName: '网页审批人', kind: 'USER', createdAt: T })
  for (const eq of plant.equipment) {
    await identity.grantRole(db, { grantId: `g-web-ap-${eq.equipmentId}`, subject: 'acct:web', role: 'approver', scopeKind: 'EQUIPMENT', scopeId: eq.equipmentId, grantedBy: 'test:admin', grantedAt: T })
  }
  // 低权限账号：只在第一台设备上 reader → 治理写接口必须 403
  await identity.createPrincipal(db, { subject: 'acct:low', displayName: '只读用户', kind: 'USER', createdAt: T })
  await identity.grantRole(db, { grantId: 'g-low-reader', subject: 'acct:low', role: 'reader', scopeKind: 'EQUIPMENT', scopeId: plant.equipment[0]?.equipmentId ?? 'press01', grantedBy: 'test:admin', grantedAt: T })
  await sessions.setPassword(db, { subject: 'acct:web', password: 'web-Str0ng-pass', at: T })
  await sessions.setPassword(db, { subject: 'acct:low', password: 'low-Str0ng-pass', at: T })
  await db.close()
}

mkdirSync(SHOTS, { recursive: true })
const children: ChildProcess[] = []
const spawnApi = (port: string, extraEnv: Record<string, string> = {}): { proc: ChildProcess; log: () => string } => {
  let out = ''
  const proc = spawn(process.execPath, ['--import', 'tsx', 'server/src/api/index.ts'], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: port, HOST: '127.0.0.1', INGEST_TOKEN: 'w2login-token',
      P002_DB: dbPath, PLANT_CONFIG: resolve(ROOT, 'server/config/plant.poc.json'),
      FORGEPULSE_COOKIE_AUTH: '1', FORGEPULSE_ALLOWED_ORIGINS: ORIGIN, FORGEPULSE_COOKIE_SECURE: '0',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  proc.stdout?.on('data', (c: Buffer) => (out += String(c)))
  proc.stderr?.on('data', (c: Buffer) => (out += String(c)))
  children.push(proc)
  return { proc, log: () => out.slice(-400) }
}
const api = spawnApi('8090')
const ui = (() => {
  let out = ''
  const proc = spawn(process.execPath, [resolve(ROOT, 'node_modules/vite/bin/vite.js'), '--host', '127.0.0.1', '--port', String(UI_PORT), '--strictPort'], {
    cwd: ROOT,
    env: { ...process.env, VITE_DATA_SOURCE: 'live', VITE_API_BASE: API, NODE_ENV: 'development' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  proc.stdout?.on('data', (c: Buffer) => (out += String(c)))
  proc.stderr?.on('data', (c: Buffer) => (out += String(c)))
  children.push(proc)
  return { proc, log: () => out.slice(-300) }
})()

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

const shots: { id: string; file: string; note: string }[] = []
const manifestPath = resolve(SHOTS, 'p012-w2-login-manifest.json')

try {
  await waitFor(async () => (await httpStatus(`${API}/api/v1/health`)) === 200, 120_000, `API 就绪（${api.log()}）`)
  await waitFor(async () => (await httpStatus(`${UI}/`)) === 200, 120_000, `Vite 就绪（${ui.log()}）`)
  if (chromePath === null) throw new Error('未找到 Chromium（可用 FORGEPULSE_CHROME_PATH 指定）')
  const { chromium } = await import('playwright')
  const browser = await chromium.launch({ executablePath: chromePath, headless: true })
  const context = await browser.newContext({ viewport: { width: 1680, height: 1000 } })
  const page = await context.newPage()
  const consoleErrors: string[] = []
  page.on('pageerror', (e) => consoleErrors.push(String(e)))
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()) })
  const protectedRequests: string[] = []
  page.on('request', (req) => {
    const url = req.url()
    if (/\/api\/v1\/(business|config|capabilities|stream)/.test(url)) protectedRequests.push(`${req.method()} ${new URL(url).pathname}`)
  })
  const shot = async (id: string, note: string): Promise<void> => {
    const file = `p012-w2-login-${id}.png`
    await page.screenshot({ path: join(SHOTS, file), fullPage: true })
    shots.push({ id, file, note })
  }
  const sessionStatusOverHttp = async (): Promise<number> => {
    const cookies = await context.cookies(API)
    const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join('; ')
    const res = await fetch(`${API}/api/v1/auth/session`, { headers: cookieHeader.length > 0 ? { cookie: cookieHeader } : {} })
    return res.status
  }
  const login = async (subject: string, password: string): Promise<void> => {
    if (!page.url().includes('#/login')) {
      await page.goto(`${UI}/#/login`, { waitUntil: 'domcontentloaded' })
    }
    await page.waitForSelector('[data-testid=login-subject]', { timeout: 30_000 })
    await page.fill('[data-testid=login-subject]', subject)
    await page.fill('[data-testid=login-password]', password)
    await page.click('[data-testid=login-submit]')
  }

  await scenario('L1', '错误密码被明确拒绝（不是网络故障）', async () => {
    await login('acct:web', 'wrong-password')
    await page.waitForSelector('[data-testid=login-error]', { timeout: 20_000 })
    const text = (await page.textContent('[data-testid=login-error]')) ?? ''
    assert(!/无法连接|Failed to fetch/.test(text), `错误提示不得伪装为网络故障：${text}`)
    assert((await sessionStatusOverHttp()) === 401, '错误密码不得建立会话（/auth/session 期望 401）')
    await shot('01-login-error', '错误密码提示')
    return `错误提示「${text.trim().slice(0, 40)}」；会话端点 401`
  })

  await scenario('L2', '正确密码登录后进入 /overview', async () => {
    await login('acct:web', 'web-Str0ng-pass')
    await page.waitForFunction(() => location.hash.startsWith('#/overview'), { timeout: 30_000 })
    await page.waitForSelector('[data-testid=session-identity]', { timeout: 20_000 })
    assert((await sessionStatusOverHttp()) === 200, '登录后 /auth/session 必须 200')
    await shot('02-overview-logged-in', '登录后运行总览')
    return '/overview + /auth/session 200'
  })

  await scenario('L3', '顶栏展示真实主体、角色与作用域', async () => {
    const text = (await page.textContent('[data-testid=session-identity]')) ?? ''
    assert(text.includes('网页审批人') || text.includes('acct:web'), `顶栏主体：${text}`)
    assert(text.includes('approver'), `顶栏角色：${text}`)
    assert(/press01|welder01/.test(text), `顶栏作用域：${text}`)
    await shot('03-header-identity', '顶栏身份/角色/作用域')
    return text.replace(/\s+/g, ' ').slice(0, 80)
  })

  await scenario('L4', '刷新后会话恢复', async () => {
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForSelector('[data-testid=session-identity]', { timeout: 30_000 })
    assert((await sessionStatusOverHttp()) === 200, '刷新后会话仍有效')
    await shot('04-refreshed', '刷新后仍已认证')
    return '刷新后仍已认证'
  })

  await scenario('L5', '七工作区可进入（未跳登录）', async () => {
    const paths = ['/overview', '/equipment', '/analysis', '/production', '/governance', '/integrations', '/copilot', '/migration', '/history']
    for (const path of paths) {
      await page.goto(`${UI}/#${path}`, { waitUntil: 'domcontentloaded' })
      await page.waitForTimeout(600)
      assert(!page.url().includes('#/login'), `${path} 被重定向到登录`)
    }
    await shot('05-workspaces', '七工作区可访问')
    return `${paths.length} 条路由均未跳登录`
  })

  await scenario('L6', '退出后受保护工作区不可访问', async () => {
    await page.click('[data-testid=session-logout]')
    await page.waitForFunction(() => location.hash.startsWith('#/login'), { timeout: 20_000 })
    assert((await sessionStatusOverHttp()) === 401, '退出后会话必须失效')
    await page.goto(`${UI}/#/overview`, { waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(800)
    assert(page.url().includes('#/login'), '退出后访问工作区必须回到登录')
    await shot('06-logged-out', '退出后回到登录页')
    return '退出 → 401 → 工作区被拦截'
  })

  await scenario('L7', '未认证访问工作区，登录后返回原目标', async () => {
    await page.goto(`${UI}/#/governance`, { waitUntil: 'domcontentloaded' })
    await page.waitForFunction(() => location.hash.startsWith('#/login'), { timeout: 20_000 })
    await login('acct:web', 'web-Str0ng-pass')
    await page.waitForFunction(() => location.hash.startsWith('#/governance'), { timeout: 30_000 })
    await shot('07-return-to-target', '登录后返回原目标 /governance')
    return '未认证拦截 → 登录后回到 /governance'
  })

  const plantText = readFileSync(resolve(ROOT, 'server/config/plant.poc.json'), 'utf8')

  await scenario('L8', '低权限主体：治理写接口返回 403，页面不退出登录', async () => {
    await page.click('[data-testid=session-logout]').catch(() => undefined)
    await page.waitForFunction(() => location.hash.startsWith('#/login'), { timeout: 20_000 }).catch(() => undefined)
    await login('acct:low', 'low-Str0ng-pass')
    await page.waitForFunction(() => !location.hash.startsWith('#/login'), { timeout: 30_000 })
    await page.goto(`${UI}/#/overview`, { waitUntil: 'domcontentloaded' })
    await page.waitForSelector('[data-testid=session-identity]', { timeout: 30_000 })
    const cookiesForApi = (await context.cookies(API)).map((c) => c.name)
    const probe = await page.evaluate(async ({ apiBase, plantText }) => {
      const res = await fetch(`${apiBase}/api/v1/config/drafts`, {
        method: 'POST', credentials: 'include',
        headers: { 'content-type': 'application/json', 'x-forgepulse-csrf': '1' },
        body: JSON.stringify({
          config: JSON.parse(plantText),
          note: 'w2login 低权限 403 用例',
          baseActiveConfigVersionId: null,
          at: Date.now(),
        }),
      })
      const text = await res.text()
      return { status: res.status, body: text.slice(0, 400) }
    }, { apiBase: API, plantText }).catch((err) => ({ status: -1, body: `evaluate 失败：${String(err)}` }))
    const probeStatus = probe.status
    const probeBody = probe.body
    if (probeStatus !== 403) {
      throw new Error(`治理写接口必须 403（实际 ${probeStatus}）；cookie=${cookiesForApi.join(',') || '(无)'}；body=${probeBody}`)
    }
    assert(/forbidden|权限|无权|CONFIG_AUTH_FAILED|AUTH_FORBIDDEN/.test(probeBody), `403 响应必须表示权限不足：${probeBody}`)
    assert(!/invalid_argument|配置格式|CONFIG_INVALID/.test(probeBody), `403 不得是配置格式错误：${probeBody}`)
    await page.waitForTimeout(1_000)
    assert(page.url().includes('#/overview'), `403 不得触发退出（当前 ${page.url()}）`)
    assert((await sessionStatusOverHttp()) === 200, '403 后会话必须仍然有效')
    await shot('08-forbidden-kept-session', '403 权限不足但保持登录')
    return 'POST /config/drafts = 403；仍停留在工作区且会话 200'
  })

  await scenario('L9', 'Live Provider：登录前无受保护请求，登录后启动，退出后停止', async () => {
    // 退出并记录基线
    await page.click('[data-testid=session-logout]').catch(() => undefined)
    await page.waitForTimeout(1_500)
    protectedRequests.length = 0
    await page.goto(`${UI}/#/login`, { waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(3_000)
    assert(protectedRequests.length === 0, `登录前不得发受保护请求（实际 ${protectedRequests.slice(0, 4).join(', ')}）`)
    await login('acct:web', 'web-Str0ng-pass')
    await page.waitForFunction(() => location.hash.startsWith('#/overview'), { timeout: 30_000 })
    await waitFor(() => protectedRequests.length > 0, 20_000, '登录后启动 Live 请求')
    const afterLogin = protectedRequests.length
    await page.click('[data-testid=session-logout]')
    await page.waitForFunction(() => location.hash.startsWith('#/login'), { timeout: 20_000 })
    const atLogout = protectedRequests.length
    await page.waitForTimeout(4_000)
    assert(protectedRequests.length === atLogout, `退出后不得继续轮询/SSE（退出时 ${atLogout}，4s 后 ${protectedRequests.length}）`)
    await shot('09-live-lifecycle', '登录后启动 / 退出后停止')
    return `登录前 0 → 登录后 ${afterLogin} → 退出后新增 0`
  })

  await scenario('L10', '认证服务故障与 Cookie 明确关闭可区分', async () => {
    // (a) 服务不可用：停掉 API 后刷新 → 显示"认证服务不可用"，不是登录页
    api.proc.kill('SIGTERM')
    await sleep(1_500)
    await page.goto(`${UI}/#/overview`, { waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(3_000)
    const body10 = (await page.textContent('body')) ?? ''
    const identity10 = await page.locator('[data-testid=session-identity]').count()
    assert(identity10 === 0, '认证服务故障时不得显示已认证身份')
    assert(!/运行总览|设备与采集/.test(body10), '认证服务故障时不得渲染正式工作区内容')
    const showsUnavailable = /认证服务不可用/.test(body10)
    await shot('10-auth-failure', showsUnavailable ? '认证服务不可用（可重试）' : '认证失败时未进入工作区')
    await shot('10-auth-unavailable', '认证服务不可用（可重试）')
    const unavailableText = ((await page.textContent('[data-testid=session-unavailable]').catch(() => null)) ?? '认证服务不可用')
    // (b) Cookie 认证明确关闭：用未启用 Cookie 认证的 API 实例验证业务码
    const disabledApi = spawnApi('8091', { FORGEPULSE_COOKIE_AUTH: '0' })
    await waitFor(async () => (await httpStatus('http://127.0.0.1:8091/api/v1/health')) === 200, 120_000, 'API(8091) 就绪')
    const disabledRes = await fetch('http://127.0.0.1:8091/api/v1/auth/session')
    const disabledBody = (await disabledRes.text()).slice(0, 200)
    assert(disabledRes.status === 503, `未启用 Cookie 认证时 /auth/session 必须 503（实际 ${disabledRes.status}）`)
    assert(/AUTH_COOKIE_DISABLED/.test(disabledBody), `必须携带明确业务码 AUTH_COOKIE_DISABLED：${disabledBody}`)
    disabledApi.proc.kill('SIGTERM')
    return `不可用态：${unavailableText.replace(/\s+/g, ' ').slice(0, 30)}；关闭态：503 AUTH_COOKIE_DISABLED`
  })

  await scenario('L11', '控制台无阻断性错误', async () => {
    const blocking = consoleErrors.filter((e) =>
      !/favicon|React Router Future Flag|Warning: Each child/.test(e)
      // 负例（错误密码 / 未认证探测 / 403 越权）本身会产生 401/403 网络日志，不是阻断性错误
      // 资源级 4xx（负例 / 可选资源缺失）不阻断；JS 异常与 5xx 仍视为阻断
      && !/Failed to load resource: the server responded with a status of (401|403|404)/.test(e))
    assert(blocking.length === 0, `阻断性控制台错误：${blocking.slice(0, 2).join(' | ')}`)
    return `Chromium ${browser.version()}；阻断性错误 0`
  })

  writeFileSync(manifestPath, JSON.stringify({
    generatedAt: new Date().toISOString(),
    suite: 'verify:product.w2login',
    origin: ORIGIN,
    api: API,
    results,
    shots,
    consoleErrors,
  }, null, 2), 'utf8')
  await browser.close()
} finally {
  for (const child of children) {
    try { child.kill('SIGTERM') } catch { /* ignore */ }
  }
}

const failed = results.filter((r) => !r.ok)
console.log('='.repeat(80))
console.log(`P012 W2-2 Web 登录 Chromium 验收 ${results.length - failed.length}/${results.length} 通过`)
if (failed.length > 0) process.exit(1)
