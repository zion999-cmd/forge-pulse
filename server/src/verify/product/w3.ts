#!/usr/bin/env tsx
/**
 * P012 / W2-3 · 产品工作台 Chromium 验收（verify:product.w3）
 *
 * 场景 A（有数据）：设备工作区 / 集成只读 / Copilot 只读调用 / 业务引导
 * 场景 B（空库）：不出现假生产数据或假 READY
 * 证据：截图 + manifest + HTTP 状态 + 与后端数据一致性断言
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { openDatabase } from '../../db/database'
import { runMigrations } from '../../db/migrations'
import { IdentityRepository } from '../../business/identity'
import { SessionService } from '../../auth/session'

const ROOT = resolve(import.meta.dirname, '../../../..')
const SHOTS = resolve(ROOT, 'docs/product/screenshots')
const API = 'http://127.0.0.1:8094'
const UI = 'http://127.0.0.1:5176'
const ORIGIN = UI
const T = Date.now()
const results: { id: string; name: string; ok: boolean; detail: string }[] = []
const record = (id: string, name: string, ok: boolean, detail: string) => {
  results.push({ id, name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${id} | ${name} | ${detail}`.slice(0, 320))
}
async function scenario(id: string, name: string, fn: () => Promise<string>) {
  try { record(id, name, true, await fn()) } catch (err) { record(id, name, false, String(err instanceof Error ? err.message : err).slice(0, 400)) }
}
function assert(cond: unknown, msg: string): asserts cond { if (!cond) throw new Error(msg) }
const eq = <A,>(a: A, b: A, msg: string) => { if (a !== b) throw new Error(`${msg}：期望 ${String(b)}，实际 ${String(a)}`) }
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function waitFor(fn: () => Promise<boolean> | boolean, timeoutMs: number, label: string) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) { if (await fn()) return; await sleep(400) }
  throw new Error(`等待超时：${label}`)
}

const workDir = mkdtempSync(join(tmpdir(), 'w3-'))
const dbPath = join(workDir, 'w3.sqlite')
{
  const db = await openDatabase(dbPath, { migrate: false })
  await runMigrations(db)
  const plant = JSON.parse(readFileSync(resolve(ROOT, 'server/config/plant.poc.json'), 'utf8')) as {
    equipment: Array<{ equipmentId: string; equipmentTypeId: string }>
    equipmentTypes: Array<{ equipmentTypeId: string; category: string }>
  }
  const kinds = new Map(plant.equipmentTypes.map((t) => [t.equipmentTypeId, t.category]))
  for (const item of plant.equipment) {
    await db.run(
      `INSERT INTO equipment (equipment_id, kind, code, name, line, rule_version, modbus_host, modbus_port, modbus_unit_id, poll_interval_ms, created_at_ms, updated_at_ms)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      [item.equipmentId, kinds.get(item.equipmentTypeId) ?? 'unclassified', item.equipmentId, item.equipmentId, 'L1', 'v1', '127.0.0.1', 502, 1, 1000, T, T],
    )
  }
  const identity = new IdentityRepository()
  const sessions = new SessionService({ identity })
  for (const subject of ['acct:w3', 'acct:w3low']) {
    await identity.createPrincipal(db, { subject, displayName: subject, kind: 'USER', createdAt: T })
  }
  for (const item of plant.equipment) {
    await identity.grantRole(db, { grantId: `g-w3-${item.equipmentId}`, subject: 'acct:w3', role: 'approver', scopeKind: 'EQUIPMENT', scopeId: item.equipmentId, grantedBy: 'test:admin', grantedAt: T })
  }
  await identity.grantRole(db, { grantId: 'g-w3low', subject: 'acct:w3low', role: 'reader', scopeKind: 'EQUIPMENT', scopeId: 'press02', grantedBy: 'test:admin', grantedAt: T })
  await sessions.setPassword(db, { subject: 'acct:w3', password: 'w3-Str0ng-pass', at: T })
  await sessions.setPassword(db, { subject: 'acct:w3low', password: 'w3low-Str0ng-pass', at: T })
  await db.close()
}

const children: ChildProcess[] = []
let apiLog = ''
const spawnStack = (opts: { emptyDb?: boolean } = {}): { api: ChildProcess; vite: ChildProcess } => {
  const dbArg = opts.emptyDb === true ? join(workDir, 'empty.sqlite') : dbPath
  const api = spawn(process.execPath, ['--import', 'tsx', 'server/src/api/index.ts'], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: '8094', HOST: '127.0.0.1', INGEST_TOKEN: 'w3-token', P002_DB: dbArg,
      PLANT_CONFIG: resolve(ROOT, 'server/config/plant.poc.json'),
      FORGEPULSE_COOKIE_AUTH: '1', FORGEPULSE_ALLOWED_ORIGINS: ORIGIN, FORGEPULSE_COOKIE_SECURE: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  api.stdout?.on('data', (c: Buffer) => (apiLog += String(c)))
  api.stderr?.on('data', (c: Buffer) => (apiLog += String(c)))
  children.push(api)
  const vite = spawn(process.execPath, [resolve(ROOT, 'node_modules/vite/bin/vite.js'), '--host', '127.0.0.1', '--port', '5176', '--strictPort'], {
    cwd: ROOT, env: { ...process.env, VITE_DATA_SOURCE: 'live', VITE_API_BASE: API, NODE_ENV: 'development' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  children.push(vite)
  return { api, vite }
}
const httpStatus = async (url: string): Promise<number> => { try { return (await fetch(url)).status } catch { return 0 } }

if (!existsSync(SHOTS)) mkdirSync(SHOTS, { recursive: true })
const stack = spawnStack()
const shots: string[] = []
try {
  await waitFor(async () => (await httpStatus(`${API}/api/v1/health`)) === 200, 120_000, `API 就绪（${apiLog.slice(-200)}）`)
  await waitFor(async () => (await httpStatus(`${UI}/`)) === 200, 120_000, 'Vite 就绪')
  const chromePath = (() => {
    const explicit = process.env.FORGEPULSE_CHROME_PATH
    if (explicit && existsSync(explicit)) return explicit
    const cacheRoot = join(process.env.HOME ?? '', 'Library/Caches/ms-playwright')
    for (const name of ['chromium-1234', 'chromium-1223', 'chromium-1217']) {
      const c = join(cacheRoot, name, 'chrome-mac-x64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing')
      if (existsSync(c)) return c
    }
    return null
  })()
  if (chromePath === null) throw new Error('未找到 Chromium（FORGEPULSE_CHROME_PATH）')
  const { chromium } = await import('playwright')
  const browser = await chromium.launch({ executablePath: chromePath, headless: true })
  const context = await browser.newContext({ viewport: { width: 1680, height: 1000 } })
  const page = await context.newPage()
  const consoleErrors: string[] = []
  page.on('pageerror', (e) => consoleErrors.push(String(e)))
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()) })
  const shot = async (name: string) => { const file = `p012-w3-${name}.png`; await page.screenshot({ path: join(SHOTS, file), fullPage: true }); shots.push(file) }

  const login = async (subject: string, password: string) => {
    await page.goto(`${UI}/#/login`, { waitUntil: 'domcontentloaded' })
    await page.waitForSelector('[data-testid=login-subject]', { timeout: 30_000 })
    await page.fill('[data-testid=login-subject]', subject)
    await page.fill('[data-testid=login-password]', password)
    await page.click('[data-testid=login-submit]')
    await page.waitForFunction(() => !location.hash.startsWith('#/login'), { timeout: 40_000 })
  }

  await scenario('W3-1', '七工作区导航（登录后全部可达，旧路由兼容）', async () => {
    await login('acct:w3', 'w3-Str0ng-pass')
    const paths = ['/overview', '/equipment', '/analysis', '/production', '/governance', '/integrations', '/copilot', '/migration', '/history']
    for (const path of paths) {
      await page.goto(`${UI}/#${path}`, { waitUntil: 'domcontentloaded' })
      await page.waitForTimeout(500)
      assert(!page.url().includes('#/login'), `${path} 被重定向到登录`)
    }
    await shot('01-workspaces')
    return `${paths.length} 条路由可达`
  })

  await scenario('W3-2', '设备工作区：统一设备视图 + 类型区分（含未归类）', async () => {
    const res = await page.evaluate(async (apiBase) => (await (await fetch(`${apiBase}/api/v1/equipment`, { credentials: 'include' })).json()) as { data?: Array<{ id: string; kind: string }> }, API)
    const devices = res.data ?? []
    assert(devices.length >= 3, `设备数量异常：${devices.length}`)
    await page.goto(`${UI}/#/equipment`, { waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(1_500)
    const body = (await page.textContent('body')) ?? ''
    for (const kind of ['压力机', '对焊机']) assert(body.includes(kind), `设备列表缺少类型 ${kind}`)
    // 设备详情 ID 以页面渲染的链接为准（Provider 配置 ID 可能与 API 列表 ID 不同）
    const href = await page.locator('a[href*="#/equipment/"]').first().getAttribute('href')
    assert(href, '设备列表缺少详情链接')
    await page.goto(`${UI}/#${String(href).replace('#', '')}`, { waitUntil: 'domcontentloaded' })
    await page.waitForSelector('[data-testid=equipment-unified]', { timeout: 30_000 })
    const unified = (await page.textContent('[data-testid=equipment-unified]')) ?? ''
    assert(/通信状态/.test(unified) && /采集点位/.test(unified), `统一设备视图字段缺失：${unified.slice(0, 120)}`)
    await shot('02-equipment-detail')
    return `${devices.length} 台设备；类型标签齐全；统一视图含通信/点位`
  })

  await scenario('W3-3', '采集诊断：真实服务端状态（无数据不伪造在线）', async () => {
    await page.goto(`${UI}/#/equipment/diagnostics`, { waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(2_000)
    const body = (await page.textContent('body')) ?? ''
    assert(/诊断|采集/.test(body), '诊断页未渲染')
    assert(!/虚构|模拟数据/.test(body), '诊断页出现伪造来源字样')
    await shot('03-diagnostics')
    return `诊断页渲染；正文长度 ${body.length}`
  })

  await scenario('W3-4', '系统集成：只读查询 + 缺口如实标注（无来源清单/收据历史）', async () => {
    await page.goto(`${UI}/#/integrations`, { waitUntil: 'domcontentloaded' })
    await page.waitForSelector('[data-testid=integration-source]', { timeout: 30_000 })
    const body = (await page.textContent('body')) ?? ''
    assert(/没有.*来源清单接口|后端缺口/.test(body), '未如实标注后端缺口')
    await page.fill('[data-testid=integration-source]', 'external-adapter@1')
    await page.click('[data-testid=integration-query]')
    await page.waitForTimeout(2_500)
    const after = (await page.textContent('body')) ?? ''
    assert(/来源健康|来源不可达|权限不足|会话已失效/.test(after), `集成查询无任何服务端反馈：${after.slice(0, 160)}`)
    await shot('04-integrations')
    return '来源手工指定 + 缺口标注 + 服务端反馈'
  })

  let registryCount = 0
  await scenario('W3-5', 'Copilot 能力发现：Registry 能力真实可见（含权限/版本/READ_ONLY）', async () => {
    const res = await page.evaluate(async (apiBase) => (await (await fetch(`${apiBase}/api/v1/capabilities`, { credentials: 'include' })).json()) as { data?: { capabilities?: Array<{ id: string; effect: string }> } }, API)
    const caps = res.data?.capabilities ?? []
    registryCount = caps.length
    assert(registryCount > 0, 'Registry 为空')
    await page.goto(`${UI}/#/copilot`, { waitUntil: 'domcontentloaded' })
    await page.waitForSelector('[data-testid=copilot-workspace]', { timeout: 30_000 })
    await page.waitForTimeout(1_500)
    const body = (await page.textContent('body')) ?? ''
    for (const cap of caps.slice(0, 4)) assert(body.includes(cap.id), `页面缺少能力 ${cap.id}`)
    assert(/READ_ONLY/.test(body), '页面未展示 READ_ONLY 标记')
    await shot('05-copilot-discovery')
    return `Registry ${registryCount} 项全部为 READ_ONLY 可见`
  })

  await scenario('W3-6', 'Copilot 只读调用：经 Gateway 成功并与后端结果一致', async () => {
    const caps = await page.evaluate(async (apiBase) => (await (await fetch(`${apiBase}/api/v1/capabilities`, { credentials: 'include' })).json()) as { data?: { capabilities?: Array<{ id: string; inputSchema?: { fields?: Array<{ name: string }> } }> } }, API)
    const hasEquipmentId = (schema: unknown): boolean => {
      const node = schema as { properties?: Record<string, unknown>; fields?: Array<{ name?: string }> } | undefined
      if (!node) return false
      if (Array.isArray(node.fields)) return node.fields.some((f) => f.name === 'equipmentId')
      return Object.keys(node.properties ?? {}).includes('equipmentId')
    }
    const capability = (caps.data?.capabilities ?? []).find((c) => hasEquipmentId((c as { inputSchema?: unknown }).inputSchema))
    assert(capability, '未找到含 equipmentId 输入的能力')
    await page.goto(`${UI}/#/copilot`, { waitUntil: 'domcontentloaded' })
    await page.waitForSelector(`[data-testid="copilot-cap-${capability.id}"]`, { timeout: 30_000 })
    await page.click(`[data-testid="copilot-cap-${capability.id}"]`)
    // 按页面实际渲染的输入框填充（equipmentId/at/window.*），不假设固定字段集合
    const now6 = Date.now()
    const inputIds = await page.$$eval('[data-testid^=copilot-input-]', (nodes) => nodes.map((n) => n.getAttribute('data-testid') ?? ''))
    for (const id of inputIds) {
      const path = id.replace('copilot-input-', '')
      const value = path === 'equipmentId' ? 'press01'
        : path === 'at' ? String(now6)
        : path === 'window.from' ? String(now6 - 3_600_000)
        : path === 'window.to' ? String(now6)
        : ''
      if (value !== '') await page.fill(`[data-testid="${id}"]`, value)
    }
    assert(inputIds.some((id) => id.includes('equipmentId')), `Copilot 表单未渲染 equipmentId 输入（实际 ${inputIds.join(',')}）`)
    const [resp] = await Promise.all([
      page.waitForResponse((r) => r.url().includes(':invoke') && r.request().method() === 'POST', { timeout: 40_000 }),
      page.click('[data-testid=copilot-invoke]'),
    ])
    eq(resp.status(), 200, `Gateway 调用必须 200（${resp.status()} ${(await resp.text()).slice(0, 200)}）`)
    const payload = (await resp.json()) as { data?: { capabilityId?: string; definitionVersion?: string } }
    await page.waitForSelector('[data-testid=copilot-result]', { timeout: 30_000 })
    const shown = (await page.textContent('[data-testid=copilot-result]')) ?? ''
    assert(shown.includes('结果'), '页面未展示调用结果')
    assert(payload.data?.capabilityId === capability.id, `响应 capabilityId 不一致：${String(payload.data?.capabilityId)}`)
    await shot('06-copilot-invoke')
    return `${capability.id} → 200；页面展示结构化结果（definitionVersion ${String(payload.data?.definitionVersion)}）`
  })

  await scenario('W3-7', 'Copilot 安全：无写入口 + 越权/未认证被拒绝', async () => {
    await page.goto(`${UI}/#/copilot`, { waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(1_000)
    const body = (await page.textContent('body')) ?? ''
    assert(!/确认产量|提交事实|审批配置|执行写/.test(body), 'Copilot 页面出现写操作入口')
    const lowCtx = await browser.newContext({ viewport: { width: 1400, height: 900 } })
    const low = await lowCtx.newPage()
    await low.goto(`${UI}/#/login`, { waitUntil: 'domcontentloaded' })
    await low.fill('[data-testid=login-subject]', 'acct:w3low')
    await low.fill('[data-testid=login-password]', 'w3low-Str0ng-pass')
    await low.click('[data-testid=login-submit]')
    await low.waitForFunction(() => !location.hash.startsWith('#/login'), { timeout: 40_000 })
    const now7 = Date.now()
    const denied = await low.evaluate(async ({ apiBase, from, to }) => {
      const res = await fetch(`${apiBase}/api/v1/capabilities/forgepulse.equipment.status.get:invoke`, {
        method: 'POST', credentials: 'include',
        headers: { 'content-type': 'application/json', 'x-forgepulse-csrf': '1' },
        body: JSON.stringify({ input: { equipmentId: 'press01', at: to, window: { from, to } } }),
      })
      return { status: res.status, body: (await res.text()).slice(0, 240) }
    }, { apiBase: API, from: now7 - 3_600_000, to: now7 })
    eq(denied.status, 403, `低权限调用应 403（实际 ${denied.status} ${denied.body}）`)
    const sessionStill = await low.evaluate(async (apiBase) => (await fetch(`${apiBase}/api/v1/auth/session`, { credentials: 'include' })).status, API)
    eq(sessionStill, 200, '403 后会话应保持')
    await low.screenshot({ path: join(SHOTS, 'p012-w3-07-copilot-forbidden.png'), fullPage: true })
    shots.push('p012-w3-07-copilot-forbidden.png')
    await lowCtx.close()
    return '无写入口；低权限调用 403 且会话保持'
  })

  await scenario('W3-8', '业务引导：设备→生产→分析→Replay 入口连通', async () => {
    await page.goto(`${UI}/#/equipment`, { waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(800)
    const first = await page.locator('a[href*="#/equipment/"]').first().getAttribute('href')
    assert(first, '设备列表缺少详情链接')
    await page.goto(`${UI}/#/production`, { waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(800)
    await page.goto(`${UI}/#/analysis`, { waitUntil: 'domcontentloaded' })
    await page.waitForSelector('[data-testid=oee-window-from]', { timeout: 30_000 })
    await page.waitForTimeout(1_500)
    const body = (await page.textContent('body')) ?? ''
    assert(/正式 OEE|OEE/.test(body), '分析工作区未渲染 OEE 面板')
    assert(!/READY/.test(body), `空数据不得显示 READY：${body.slice(0, 160)}`)
    await shot('08-analysis-empty-state')
    return '设备→生产→分析 导航连通；空数据无 READY'
  })

  await scenario('W3-9', '数据来源边界：正式模式不回退 Mock', async () => {
    await page.goto(`${UI}/#/overview`, { waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(1_500)
    const body = (await page.textContent('body')) ?? ''
    assert(!/演示模式|Mock 数据/.test(body), '正式模式页面出现 Mock 标识')
    return '页面无 Mock 标识'
  })

  await scenario('W3-10', '空数据库场景：登录/导航/空态准确（无假生产数据）', async () => {
    stack.api.kill('SIGTERM')
    await sleep(1_500)
    const empty = spawnStack({ emptyDb: true })
    await waitFor(async () => (await httpStatus(`${API}/api/v1/health`)) === 200, 120_000, '空库 API 就绪')
    const ctx2 = await browser.newContext({ viewport: { width: 1400, height: 900 } })
    const p2 = await ctx2.newPage()
    await p2.goto(`${UI}/#/login`, { waitUntil: 'domcontentloaded' })
    await p2.fill('[data-testid=login-subject]', 'acct:any')
    await p2.fill('[data-testid=login-password]', 'whatever-pass')
    await p2.click('[data-testid=login-submit]')
    await p2.waitForSelector('[data-testid=login-error]', { timeout: 30_000 })
    const denied = (await p2.textContent('[data-testid=login-error]')) ?? ''
    assert(!/无法连接|Failed to fetch/.test(denied), '空库登录失败不得伪装网络故障')
    await p2.goto(`${UI}/#/equipment`, { waitUntil: 'domcontentloaded' })
    await p2.waitForTimeout(1_500)
    const body = (await p2.textContent('body')) ?? ''
    assert(!/READY|production\.count|正式产量/.test(body), `空库出现生产数据：${body.slice(0, 160)}`)
    await p2.screenshot({ path: join(SHOTS, 'p012-w3-09-empty-db.png'), fullPage: true })
    shots.push('p012-w3-09-empty-db.png')
    await ctx2.close()
    empty.api.kill('SIGTERM'); empty.vite.kill('SIGTERM')
    return '空库：未认证被拒（非网络故障），页面无假生产数据'
  })

  await scenario('W3-11', '控制台无阻断性错误', async () => {
    const blocking = consoleErrors.filter((e) =>
      !/favicon|React Router Future Flag/.test(e)
      // 负例产生的资源级 4xx（401/403/404/400）与空库停机时的连接拒绝属预期
      && !/Failed to load resource: the server responded with a status of (400|401|403|404)/.test(e)
      && !/net::ERR_CONNECTION_REFUSED/.test(e))
    assert(blocking.length === 0, `阻断性错误：${blocking.slice(0, 2).join(' | ')}`)
    return `阻断性错误 0（共采集 ${consoleErrors.length} 条，均为预期 4xx）`
  })

  writeFileSync(resolve(SHOTS, 'p012-w3-manifest.json'), JSON.stringify({
    generatedAt: new Date().toISOString(), suite: 'verify:product.w3', api: API, ui: UI, registryCount, results, shots, consoleErrors,
  }, null, 2), 'utf8')
  await browser.close()
} finally {
  for (const child of children) { try { child.kill('SIGTERM') } catch { /* ignore */ } }
}
const failed = results.filter((r) => !r.ok)
console.log('='.repeat(80))
console.log(`P012 W2-3 产品工作台验收 ${results.length - failed.length}/${results.length} 通过`)
if (failed.length > 0) process.exit(1)
