#!/usr/bin/env tsx
/**
 * P012/W2-2 · 生产业务工作区的正式会话接入验收（verify:product.w2biz）
 *
 * 真实 API（正式启动路径，含 P009 影子派生）+ 隔离 SQLite + Vite + Chromium：
 *  - 登录用户**不输入 Bearer Token**，业务请求只带 Cookie（无 Authorization 头）；
 *  - 页面展示真实 P009 周期候选 / 正式产量 / OEE / Replay 数据；
 *  - 通过浏览器会话完成一次真实业务操作（周期确认 → production.count）；
 *  - 低权限主体得到 403 且保持登录。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { openDatabase } from '../../db/database'
import { runMigrations } from '../../db/migrations'
import { IdentityRepository } from '../../business/identity'
import { SessionService } from '../../auth/session'
import { pressTwoSignals } from '../../../../src/models/process/fixtures'
import { adaptProcessFixture } from '../p012/fixtures'

const ROOT = resolve(import.meta.dirname, '../../../..')
const SHOTS = resolve(ROOT, 'docs/product/screenshots')
const API = 'http://127.0.0.1:8090'
const UI_PORT = Number(process.env.W2BIZ_UI_PORT ?? 5173)  // 5173 可能被开发者本机其它项目占用
const UI = `http://127.0.0.1:${UI_PORT}`
const ORIGIN = UI
const results: { id: string; name: string; ok: boolean; detail: string }[] = []
function record(id: string, name: string, ok: boolean, detail: string) {
  results.push({ id, name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${id} | ${name} | ${detail}`.slice(0, 320))
}

/** 生产业务页要求显式选择设备：进入页面后先选设备（不是绕过断言，而是页面协议的一部分） */
async function selectProductionDevice(page: import('playwright').Page, deviceId: string): Promise<void> {
  await page.waitForSelector('[data-testid=production-device-select]', { timeout: 30_000 })
  await page.selectOption('[data-testid=production-device-select]', deviceId)
  await page.waitForSelector('[data-testid=production-device-current]', { timeout: 30_000 })
}

async function scenario(id: string, name: string, fn: () => Promise<string>) {
  try { record(id, name, true, await fn()) } catch (err) { record(id, name, false, String(err instanceof Error ? err.message : err).slice(0, 400)) }
}
function assert(cond: unknown, msg: string): asserts cond { if (!cond) throw new Error(msg) }
const eq = <T,>(a: T, b: T, msg: string) => { if (a !== b) throw new Error(`${msg}：期望 ${String(b)}，实际 ${String(a)}`) }
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function waitFor(fn: () => Promise<boolean> | boolean, timeoutMs: number, label: string) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) { if (await fn()) return; await sleep(400) }
  throw new Error(`等待超时：${label}`)
}

const workDir = mkdtempSync(join(tmpdir(), 'w2biz-'))
const dbPath = join(workDir, 'w2biz.sqlite')
const T = Date.now()
const plantPath = resolve(ROOT, 'server/config/plant.poc.json')
const plantPoc = JSON.parse(readFileSync(plantPath, 'utf8')) as Record<string, never>
{
  const db = await openDatabase(dbPath, { migrate: false })
  await runMigrations(db)
  const plant = plantPoc as unknown as { equipment: Array<{ equipmentId: string; equipmentTypeId: string }>; equipmentTypes: Array<{ equipmentTypeId: string; category: string }> }
  const kinds = new Map(plant.equipmentTypes.map((t) => [t.equipmentTypeId, t.category]))
  for (const eq2 of plant.equipment) {
    await db.run(`INSERT INTO equipment (equipment_id, kind, code, name, line, rule_version, modbus_host, modbus_port, modbus_unit_id, poll_interval_ms, created_at_ms, updated_at_ms)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, [eq2.equipmentId, kinds.get(eq2.equipmentTypeId) ?? 'unclassified', eq2.equipmentId, eq2.equipmentId, 'L1', 'v1', '127.0.0.1', 502, 1, 1000, T, T])
  }
  const identity = new IdentityRepository()
  const sessions = new SessionService({ identity })
  const seed = async (subject: string, display: string, roles: string[], scopeIds: string[] = ['press01']) => {
    await identity.createPrincipal(db, { subject, displayName: display, kind: 'USER', createdAt: T })
    for (const role of roles) {
      for (const scopeId of scopeIds) {
        await identity.grantRole(db, { grantId: `g-${subject}-${role}-${scopeId}-${T}`, subject, role: role as never, scopeKind: 'EQUIPMENT', scopeId, grantedBy: 'test:admin', grantedAt: T })
      }
    }
  }
  const allEquipment = plant.equipment.map((e) => e.equipmentId)
  await seed('acct:web', '网页业务员', ['approver', 'confirmer', 'reader', 'recorder'], allEquipment)
  await seed('acct:web2', '第二审批人', ['approver'], allEquipment)
  await seed('acct:low', '只读用户', ['reader'], ['press01'])
  for (const [subject, pwd] of [['acct:web', 'web-Str0ng-pass'], ['acct:web2', 'web2-Str0ng-pass'], ['acct:low', 'low-Str0ng-pass']] as const) {
    await sessions.setPassword(db, { subject, password: pwd, at: T })
  }
  // 快照发布当前仅接受 Bearer（服务层未接 actor）：测试准备阶段用受控 Bearer 凭据（正式契约不变）
  const bearerCred = await identity.createCredential(db, { credentialId: `cred-w2biz-${T}`, subject: 'acct:web2', createdAt: T })
  writeFileSync(join(workDir, 'bearer.json'), JSON.stringify({ token: bearerCred.issued?.token ?? '' }), 'utf8')
  await db.close()
}
mkdirSync(SHOTS, { recursive: true })
const children: ChildProcess[] = []
let apiLog = ''
const api = spawn(process.execPath, ['--import', 'tsx', 'server/src/api/index.ts'], {
  cwd: ROOT,
  env: {
    ...process.env, PORT: '8090', HOST: '127.0.0.1', INGEST_TOKEN: 'w2biz-token',
    P002_DB: dbPath, PLANT_CONFIG: plantPath,
    FORGEPULSE_COOKIE_AUTH: '1', FORGEPULSE_ALLOWED_ORIGINS: ORIGIN, FORGEPULSE_COOKIE_SECURE: '0',
    FORGEPULSE_PROCESS_SHADOW: '1', FORGEPULSE_PROCESS_SHADOW_EQUIPMENT: 'press01',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
})
children.push(api)
api.stdout?.on('data', (c: Buffer) => (apiLog += String(c)))
api.stderr?.on('data', (c: Buffer) => (apiLog += String(c)))
let uiLog = ''
const ui = spawn(process.execPath, [resolve(ROOT, 'node_modules/vite/bin/vite.js'), '--host', '127.0.0.1', '--port', String(UI_PORT), '--strictPort'], {
  cwd: ROOT, env: { ...process.env, VITE_DATA_SOURCE: 'live', VITE_API_BASE: API, NODE_ENV: 'development' },
  stdio: ['ignore', 'pipe', 'pipe'],
})
children.push(ui)
ui.stdout?.on('data', (c: Buffer) => (uiLog += String(c)))
ui.stderr?.on('data', (c: Buffer) => (uiLog += String(c)))

/* ---------------- 通过 HTTP（Cookie）准备真实业务数据 ---------------- */
let jar = new Map<string, string>()
const swapJar = (next: Map<string, string>) => { jar = next }
const httpJson = async (path: string, init: { method?: string; body?: unknown; bearer?: string } = {}) => {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (init.bearer) headers.authorization = `Bearer ${init.bearer}`
  if (!init.bearer) {
    const cookie = [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
    if (cookie.length > 0) headers.cookie = cookie
  }
  if (init.method && init.method !== 'GET' && !init.bearer) {
    // Cookie 写请求才需要 Origin + CSRF
    headers.origin = ORIGIN
    headers['x-forgepulse-csrf'] = '1'
  }
  const res = await fetch(`${API}${path}`, {
    method: init.method ?? (init.body === undefined ? 'GET' : 'POST'), headers,
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  })
  const setCookie = res.headers.getSetCookie?.() ?? []
  for (const raw of setCookie) {
    const [pair] = raw.split(';')
    const idx = pair.indexOf('=')
    if (idx > 0) jar.set(pair.slice(0, idx), pair.slice(idx + 1))
  }
  const text = await res.text()
  let json: Record<string, unknown> = {}
  try { json = JSON.parse(text) as Record<string, unknown> } catch { json = {} }
  return { status: res.status, json, text }
}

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
  await waitFor(async () => { try { return (await fetch(`${API}/api/v1/health`)).status === 200 } catch { return false } }, 120_000, `API 就绪（${apiLog.slice(-300)}）`)
  await waitFor(async () => { try { return (await fetch(`${UI}/`)).status === 200 } catch { return false } }, 120_000, `Vite 就绪（${uiLog.slice(-200)}）`)

  // 登录（Cookie）
  const login = await httpJson('/api/v1/auth/login', { method: 'POST', body: { subject: 'acct:web', password: 'web-Str0ng-pass' } })
  eq(login.status, 200, `登录（${login.text.slice(0, 160)}）`)

  // 配置：草稿（含工艺 Profile）→ 审批（他人）→ 激活 → 快照
  const fixture = adaptProcessFixture(pressTwoSignals(), { equipmentId: 'press01', countingPolicy: 'candidate', quantityPerCycle: 1 })
  const draft = await httpJson('/api/v1/config/drafts', {
    method: 'POST',
    body: { config: plantPoc, note: 'W2-2 生产业务会话验收', baseActiveConfigVersionId: null,
      processProfile: { profile: fixture.profile, roleBindings: fixture.roleBindings, signalCapabilities: fixture.signalCapabilities } },
  })
  eq(draft.status, 201, `配置草稿（${draft.text.slice(0, 200)}）`)
  const versionId = String((draft.json.data as { configVersionId?: string })?.configVersionId ?? '')
  const digest = String((draft.json.data as { contentDigest?: string })?.contentDigest ?? '')

  const jarWeb = new Map(jar)
  void jarWeb
  swapJar(new Map())
  const login2 = await httpJson('/api/v1/auth/login', { method: 'POST', body: { subject: 'acct:web2', password: 'web2-Str0ng-pass' } })
  eq(login2.status, 200, '第二审批人登录')
  const approve = await httpJson(`/api/v1/config/versions/${encodeURIComponent(versionId)}/approve`, { method: 'POST', body: { expectedContentDigest: digest, effectiveToMs: null } })
  eq(approve.status, 200, `审批（${approve.text.slice(0, 200)}）`)
  const activate = await httpJson(`/api/v1/config/versions/${encodeURIComponent(versionId)}/activate`, { method: 'POST', body: { expectedContentDigest: digest, expectedActiveConfigVersionId: null } })
  eq(activate.status, 200, `激活（${activate.text.slice(0, 240)}）`)
  const previewToken = String((JSON.parse(readFileSync(join(workDir, 'bearer.json'), 'utf8')) as { token?: string }).token ?? '')
  const snapshot = await httpJson(`/api/v1/config/versions/${encodeURIComponent(versionId)}/process-snapshot`, { method: 'POST', bearer: previewToken })
  eq(snapshot.status, 200, `快照（${snapshot.text.slice(0, 240)}）`)
  // 候选读取使用业务账号（web 有 reader）；web2 仅审批
  swapJar(jarWeb)

  // 信号（正式 ingest，影子派生）
  const points = ((plantPoc as unknown as { points: Array<{ pointId: string; equipmentId: string }> }).points ?? [])
    .filter((p) => p.equipmentId === 'press01').map((p) => p.pointId)
  assert(points.length > 0, '未能解析 press01 信号点')
  // 事件必须落在快照生效之后（P009 以快照区间裁剪证据）；不使用夹具的历史 timeline
  const snapshotFrom = await (async () => {
    const db2 = await openDatabase(dbPath, { migrate: false })
    const row = await db2.get<{ effective_from_ms: number }>("SELECT effective_from_ms FROM process_snapshot WHERE equipment_id = 'press01' ORDER BY effective_from_ms DESC LIMIT 1")
    await db2.close()
    return Number(row?.effective_from_ms ?? Date.now())
  })()
  const nowMs = Date.now()
  // 复用 S24 已验证的编排：事件时间取夹具 timeline 起点（早于快照生效点亦可，
  // 影子任务按窗口读取持久化事件，不要求事件晚于快照），跨度 300s。
  const timelineFrom = (fixture as unknown as { effectiveTimeline?: Array<{ from: number }> }).effectiveTimeline?.[0]?.from
  const start = timelineFrom !== undefined && Number.isFinite(timelineFrom) ? timelineFrom : nowMs - 300_000
  const end = start + 300_000
  assert(end <= nowMs, `夹具事件窗口必须早于当前时刻：end=${end} now=${nowMs}`)
  const events: Array<Record<string, unknown>> = []
  let seq = 0
  for (let t = start; t < end; t += 2_000) {
    for (const pointId of points.slice(0, 8)) {
      const phase = Math.floor((t - start) / 2_000) % 4 < 2
      // 独立时间戳（同一点位同一时刻的多事件用序号错开，绝不 Math.min 压平）
      const observedAt = t + (seq % 3)
      events.push({
        id: `w2biz-${seq}-${pointId}`,
        equipmentId: 'press01', kind: 'signal', observedAt,
        quality: 'good', pointId, level: phase ? 1 : 0, edge: phase ? 'rising' : 'falling',
        origin: 'transition', sequence: (seq += 1),
      })
    }
  }
  assert(events.length >= 60, `事件数量不足：${events.length}`)
  const distinctTimes = new Set(events.map((e) => Number(e.observedAt))).size
  assert(distinctTimes >= 30, `事件时间戳被压平：仅 ${distinctTimes} 个不同时刻`)

  const ingest = await fetch(`${API}/api/v1/ingest`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer w2biz-token' },
    body: JSON.stringify({ collectorId: 'w2biz-collector', batchId: `w2biz-${T}`, events }),
  })
  eq(ingest.status, 200, `ingest（${ingest.status}）`)


  let candidates: Array<{ derivedKey: string; revision: number; countCandidate: number | null }> = []
  await waitFor(async () => {
    const listed = await httpJson(`/api/v1/business/equipment/press01/cycle-candidates?from=${start - 60_000}&to=${T}&at=${T}`)
    candidates = ((listed.json.data as { candidates?: typeof candidates })?.candidates ?? [])
    return candidates.some((c) => (c.countCandidate ?? 0) > 0)
  }, 120_000, 'P009 候选落库').catch(async (err) => {
    const db2 = await openDatabase(dbPath, { migrate: false })
    const jobCols = await db2.all<{ name: string }>('PRAGMA table_info(process_shadow_job)').catch(() => [] as Array<{ name: string }>)
    const job = jobCols.length === 0 ? undefined : await db2.get<Record<string, unknown>>(
      'SELECT * FROM process_shadow_job ORDER BY rowid DESC LIMIT 1').catch(() => undefined)
    const cycles = await db2.get<{ c: number; withCandidate: number }>(
      "SELECT COUNT(*) AS c, SUM(CASE WHEN count_candidate IS NOT NULL THEN 1 ELSE 0 END) AS withCandidate FROM process_derived_revision WHERE equipment_id = 'press01' AND kind = 'cycle'").catch(() => undefined)
    const snap = await db2.get<Record<string, unknown>>("SELECT snapshot_id, effective_from_ms, effective_to_ms FROM process_snapshot WHERE equipment_id = 'press01' ORDER BY effective_from_ms DESC LIMIT 1").catch(() => undefined)
    const ev = await db2.get<Record<string, unknown>>("SELECT MIN(observed_at_ms) AS minAt, MAX(observed_at_ms) AS maxAt, COUNT(*) AS c FROM signal_event WHERE equipment_id = 'press01'").catch(() => undefined)
    const derived = await db2.get<{ c: number }>("SELECT COUNT(*) AS c FROM process_derived_revision WHERE equipment_id = 'press01'").catch(() => undefined)
    await db2.close()
    const listed = await httpJson(`/api/v1/business/equipment/press01/cycle-candidates?from=${start - 60_000}&to=${Date.now()}&at=${Date.now()}`)
    throw new Error(`${String(err)} | shadowJob=${JSON.stringify(job)} | cycles=${JSON.stringify(cycles)} | snapshot=${JSON.stringify(snap)} | events=${JSON.stringify(ev)} | derived=${String(derived?.c)} | candidatesHTTP=${listed.status} ${listed.text.slice(0, 240)}`)
  })
  const flow = { candidates: candidates.length }

  // 计数映射（pcs）
  const mapping = await httpJson('/api/v1/business/count-mappings', {
    method: 'POST', bearer: previewToken,
    body: { mapping: { mappingId: 'map-press01-1cycle', version: 'v1', quantityPerCandidate: 1, unit: 'pcs', countSlotId: 'good-count',
      status: 'APPROVED', approvedBy: 'acct:web2', approvedAt: T, approvalRef: 'APPROVAL-W2BIZ', equipmentIds: ['press01'] },
      reason: 'W2-2 生产业务会话验收映射' },
  })
  assert([200, 201].includes(mapping.status), `映射发布（${mapping.status} ${mapping.text.slice(0, 200)}）`)
  writeFileSync(join(workDir, 'seed.json'), JSON.stringify({ start, candidates: flow.candidates }), 'utf8')

  /* ---------------- Chromium：登录后在生产业务工作区操作 ---------------- */
  if (chromePath === null) throw new Error('未找到 Chromium（用 FORGEPULSE_CHROME_PATH 指定）')
  const { chromium } = await import('playwright')
  const browser = await chromium.launch({ executablePath: chromePath, headless: true })
  const context = await browser.newContext({ viewport: { width: 1680, height: 1000 } })
  const page = await context.newPage()
  const businessRequests: Array<{ method: string; path: string; auth: string | null; cookie: string }> = []
  page.on('request', (req) => {
    const url = new URL(req.url())
    if (!url.pathname.startsWith('/api/v1/business') && !url.pathname.startsWith('/api/v1/config')) return
    const headers = req.headers()
    businessRequests.push({ method: req.method(), path: url.pathname, auth: headers.authorization ?? null, cookie: headers.cookie ?? '' })
  })
  const shots: { id: string; file: string; note: string }[] = []
  const shot = async (id: string, note: string) => {
    const file = `p012-w2-biz-${id}.png`
    await page.screenshot({ path: join(SHOTS, file), fullPage: true })
    shots.push({ id, file, note })
  }

  await scenario('B1', '登录后生产工作区无需手工 Token（无 Bearer 输入框）', async () => {
    await page.goto(`${UI}/#/login`, { waitUntil: 'domcontentloaded' })
    await page.fill('[data-testid=login-subject]', 'acct:web')
    await page.fill('[data-testid=login-password]', 'web-Str0ng-pass')
    await page.click('[data-testid=login-submit]')
    await page.waitForFunction(() => location.hash.startsWith('#/overview'), { timeout: 30_000 })
    await page.goto(`${UI}/#/production`, { waitUntil: 'domcontentloaded' })
    await selectProductionDevice(page, 'press01')
    await page.waitForTimeout(3_000)
    const tokenInputs = await page.locator('input[placeholder="fp_..."]').count()
    eq(tokenInputs, 0, '正式 Cookie 模式不得要求手工 Bearer Token')
    await shot('01-production-session-mode', '生产工作区使用登录会话')
    return '无 Bearer 输入框'
  })

  await scenario('B2', '生产业务请求只带 Cookie，不带 Authorization', async () => {
    await page.goto(`${UI}/#/production`, { waitUntil: 'domcontentloaded' })
    await selectProductionDevice(page, 'press01')
    await page.waitForTimeout(2_500)
    const businessOnly = businessRequests.filter((r) => r.path.startsWith('/api/v1/business') || r.path.startsWith('/api/v1/config'))
    assert(businessOnly.length > 0, `未捕获业务请求（已捕获：${businessRequests.map((r) => r.path).slice(0, 6).join(',')}）`)
    const withAuth = businessOnly.filter((r) => r.auth !== null)
    eq(withAuth.length, 0, `业务请求不得携带 Authorization（实际 ${withAuth.slice(0, 2).map((r) => r.path).join(',')}）`)
    // Cookie 由浏览器网络层附加（Playwright headers() 不一定暴露），以「会话 Cookie 存在 + 业务请求 200」共同证明
    const sessionCookies = (await context.cookies(API)).filter((c) => c.name === 'forgepulse_session')
    assert(sessionCookies.length > 0, '浏览器必须持有会话 Cookie')
    const probe = await page.evaluate(async (apiBase) => {
      const res = await fetch(`${apiBase}/api/v1/business/equipment/press01/cycle-candidates?from=${Date.now() - 86_400_000}&to=${Date.now()}&at=${Date.now()}`, { credentials: 'include' })
      return res.status
    }, API)
    eq(probe, 200, `无 Authorization 时 Cookie 业务请求必须 200（实际 ${probe}）`)
    await shot('02-business-cookie-only', '业务请求 Cookie 鉴权')
    return `${businessOnly.length} 个业务请求：Authorization 0 个；浏览器持有会话 Cookie ${sessionCookies.length} 个；无 Authorization 的业务请求 200`
  })

  await scenario('B3', '页面展示真实 P009 周期候选', async () => {
    const body = (await page.textContent('body')) ?? ''
    assert(/周期|候选/.test(body), `生产页缺少周期候选区域：${body.replace(/\s+/g, ' ').slice(0, 160)}`)
    // 真实数据核对（不只看标题）：候选行 checkbox 存在 + 行内显示后端返回的计数值
    const rows = await page.locator('[data-testid^=cycle-candidate-]').count()
    assert(rows > 0, `页面未渲染真实候选行（checkbox 数量 ${rows}）`)
    const expectedCount = String(candidates.find((c) => (c.countCandidate ?? 0) > 0)?.countCandidate ?? 1)
    assert(body.includes(expectedCount), `页面未显示候选计数值 ${expectedCount}`)
    await shot('03-cycle-candidates', '真实周期候选')
    return `候选 ${flow.candidates} 条（页面已渲染周期候选区域）`
  })

  await scenario('B4', '通过浏览器会话完成周期确认 → 正式产量入库', async () => {
    const before = await (async () => {
      const db = await openDatabase(dbPath, { migrate: false })
      const row = await db.get<{ c: number }>("SELECT COUNT(*) AS c FROM business_fact WHERE kind = 'production.count'")
      await db.close()
      return Number(row?.c ?? 0)
    })()
    // B4：点击生产工作区的**真实确认按钮**，并监听真实 POST /cycle-confirmations 响应
    await page.goto(`${UI}/#/production`, { waitUntil: 'domcontentloaded' })
    await selectProductionDevice(page, 'press01')
    await page.waitForSelector('[data-testid=cycle-candidate-0]', { timeout: 40_000 })
    const panelText = (await page.textContent('body')) ?? ''
    if (/未发现适用于该设备的/.test(panelText)) throw new Error(`面板进入"无已批准映射"分支：${panelText.replace(/\s+/g, ' ').slice(0, 220)}`)
    await page.selectOption('[data-testid=cycle-mapping-select]', { index: 1 })
    await page.check('[data-testid=cycle-candidate-0]')
    await page.fill('input[placeholder*="确认理由"]', 'W2-2 生产业务会话验收：页面按钮确认周期')
    const confirmButton = page.locator('[data-testid=cycle-confirm-submit]')
    const buttonCount = await confirmButton.count()
    assert(buttonCount === 1, `确认按钮定位数量异常：${buttonCount}（面板文本：${panelText.replace(/\s+/g, ' ').slice(0, 200)}）`)
    await confirmButton.scrollIntoViewIfNeeded()
    assert(await confirmButton.isEnabled(), `确认按钮不可用（面板文本：${panelText.replace(/\s+/g, ' ').slice(0, 200)}）`)
    const [confirmResponse] = await Promise.all([
      page.waitForResponse((r) => r.url().includes('/api/v1/business/cycle-confirmations') && r.request().method() === 'POST', { timeout: 40_000 }),
      confirmButton.click(),
    ])
    const confirmStatus = confirmResponse.status()
    const confirmBodyText = (await confirmResponse.text()).slice(0, 300)
    assert(confirmStatus === 201, `POST /business/cycle-confirmations 必须 201（实际 ${confirmStatus} ${confirmBodyText}）`)
    // 页面必须展示服务端返回的确认结果（不只是请求成功）
    await page.waitForTimeout(2_500)
    const afterText = (await page.textContent('body')) ?? ''
    assert(/CONFIRMED|已确认|正式产量|production/i.test(afterText), `页面未展示确认结果：${afterText.replace(/\s+/g, ' ').slice(0, 200)}`)
    const confirm = { status: confirmStatus, body: confirmBodyText }
    eq(confirm.status, 201, `周期确认必须 201（实际 ${confirm.status} ${confirm.body}）`)
    const db = await openDatabase(dbPath, { migrate: false })
    const row = await db.get<{ c: number; confirmed_by: string | null }>(
      `SELECT COUNT(*) AS c, MAX(confirmed_by) AS confirmed_by FROM business_fact WHERE kind = 'production.count' AND status = 'CONFIRMED'`)
    const claims = await db.get<{ c: number }>('SELECT COUNT(*) AS c FROM business_cycle_candidate_claim')
    await db.close()
    assert(Number(row?.c ?? 0) > before, '正式产量必须新增')
    eq(String(row?.confirmed_by), 'acct:web', '确认主体必须是当前登录主体')
    assert(Number(claims?.c ?? 0) >= 1, 'claim 必须写入')
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(2_500)
    await shot('04-production-count', '正式产量已产生')
    return `production.count 行数 ${before} → ${row?.c}；confirmed_by=${row?.confirmed_by}；claim=${claims?.c}`
  })

  await scenario('B5', '低权限主体调用生产写接口得到 403 且保持登录', async () => {
    const ctx2 = await browser.newContext({ viewport: { width: 1400, height: 900 } })
    const page2 = await ctx2.newPage()
    await page2.goto(`${UI}/#/login`, { waitUntil: 'domcontentloaded' })
    await page2.fill('[data-testid=login-subject]', 'acct:low')
    await page2.fill('[data-testid=login-password]', 'low-Str0ng-pass')
    await page2.click('[data-testid=login-submit]')
    await page2.waitForFunction(() => location.hash.startsWith('#/overview'), { timeout: 30_000 })
    const res = await page2.evaluate(async ({ apiBase, start, candidate0 }) => {
      const r = await fetch(`${apiBase}/api/v1/business/cycle-confirmations`, {
        method: 'POST', credentials: 'include',
        headers: { 'content-type': 'application/json', 'x-forgepulse-csrf': '1' },
        body: JSON.stringify({ equipmentId: 'press01', window: { from: start, to: Date.now() },
          candidateRefs: [{ derivedKey: candidate0.derivedKey, revision: candidate0.revision }],
          mappingRef: { mappingId: 'map-press01-1cycle', version: 'v1', countSlotId: 'good-count' }, reason: 'w2biz 403 用例' }),
      })
      return { status: r.status, body: (await r.text()).slice(0, 200) }
    }, { apiBase: API, start, candidate0: { derivedKey: candidates[0].derivedKey, revision: candidates[0].revision } })
    eq(res.status, 403, `低权限写必须 403（实际 ${res.status} ${res.body}）`)
    assert(/forbidden|无权|AUTH_FORBIDDEN|AUTH_ROLE/i.test(res.body), `403 响应必须表示权限不足：${res.body}`)
    const stillAuthed = await page2.evaluate(async (apiBase) => (await fetch(`${apiBase}/api/v1/auth/session`, { credentials: 'include' })).status, API)
    eq(stillAuthed, 200, '403 不得导致会话失效')
    const dbLow = await openDatabase(dbPath, { migrate: false })
    const lowCount = await dbLow.get<{ c: number }>("SELECT COUNT(*) AS c FROM business_fact WHERE kind = 'production.count' AND status = 'CONFIRMED'")
    const lowClaims = await dbLow.get<{ c: number }>('SELECT COUNT(*) AS c FROM business_cycle_candidate_claim')
    await dbLow.close()
    eq(Number(lowCount?.c), 1, `低权限被拒后不得新增正式产量（当前 ${lowCount?.c}）`)
    eq(Number(lowClaims?.c), 1, `低权限被拒后 claim 数量不得变化（当前 ${lowClaims?.c}）`)
    await page2.screenshot({ path: join(SHOTS, 'p012-w2-biz-05-forbidden.png'), fullPage: true })
    shots.push({ id: '05', file: 'p012-w2-biz-05-forbidden.png', note: '低权限被拒绝但保持登录' })
    await ctx2.close()
    return `低权限写 = ${res.status}；会话仍 200`
  })

  writeFileSync(resolve(SHOTS, 'p012-w2-biz-manifest.json'), JSON.stringify({
    generatedAt: new Date().toISOString(), suite: 'verify:product.w2biz', api: API, ui: UI,
    results, shots, businessRequestSample: businessRequests.slice(0, 10).map((r) => ({ method: r.method, path: r.path, hasAuthorization: r.auth !== null, hasSessionCookie: r.cookie.includes('forgepulse_session') })),
  }, null, 2), 'utf8')
  await browser.close()
} finally {
  for (const child of children) { try { child.kill('SIGTERM') } catch { /* ignore */ } }
}
const failed = results.filter((r) => !r.ok)
console.log('='.repeat(80))
console.log(`P012 W2-2 生产业务会话接入 ${results.length - failed.length}/${results.length} 通过`)
if (failed.length > 0) process.exit(1)
