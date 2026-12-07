#!/usr/bin/env node
/**
 * 正式产品 UI 全页面取证（只做取证：不改页面、不改样式、不写业务数据）
 *
 * 页面清单来源：`src/app/App.tsx` 路由表 + `src/app/workspaces.ts`（WORKSPACES / LEGACY_ROUTES）。
 * 登录方式：正式的 Cookie 会话接口（POST /api/v1/auth/login），凭据来自环境变量，不落盘、不入截图。
 *
 * 输出：
 *   docs/screenshots/ui-review/<area>/<id>.png     全页截图（1440×900 为主）
 *   docs/screenshots/ui-review/manifest.md         每张截图的元数据
 *   docs/screenshots/ui-review/raw.json            机器可读原始记录（供后续整理 observations）
 *
 * 用法：
 *   UI_BASE=http://127.0.0.1:5279 API_BASE=http://127.0.0.1:8104 \
 *   UI_SUBJECT=acct:demo-viewer UI_PASSWORD=... node scripts/capture-ui-review.mjs
 */
import { chromium } from 'playwright'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
const readFileSyncSafe = (path) => readFileSync(path, 'utf8')
import { execFileSync } from 'node:child_process'

const UI = process.env.UI_BASE ?? 'http://127.0.0.1:5279'
const API = process.env.API_BASE ?? 'http://127.0.0.1:8104'
const SUBJECT = process.env.UI_SUBJECT ?? 'acct:demo-viewer'
const PASSWORD = process.env.UI_PASSWORD ?? ''
const OUT = process.env.UI_REVIEW_DIR ?? 'docs/screenshots/ui-review'
const DESKTOP = { width: 1440, height: 900 }
const NARROW_DESKTOP = { width: 1024, height: 768 }
const WIDE = { width: 1920, height: 1080 }
const MOBILE = { width: 390, height: 844 }

if (PASSWORD.length === 0) {
  console.error('需要 UI_PASSWORD（受控环境变量，不写入仓库）')
  process.exit(2)
}
mkdirSync(OUT, { recursive: true })

const sha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
const shortSha = sha.slice(0, 7)

/* ---------------- 页面清单（由路由表与导航注册表派生） ---------------- */
const WORKSPACE_PAGES = [
  { id: 'w1-overview', area: '01-workspaces', name: '运行总览', path: '/overview' },
  { id: 'w2-equipment', area: '01-workspaces', name: '设备与采集', path: '/equipment' },
  { id: 'w3-analysis', area: '01-workspaces', name: '工艺与分析', path: '/analysis' },
  { id: 'w3b-oee', area: '01-workspaces', name: 'OEE 看板（/oee）', path: '/oee' },
  { id: 'w4-production', area: '01-workspaces', name: '生产业务', path: '/production' },
  { id: 'w5-governance', area: '01-workspaces', name: '配置与治理', path: '/governance' },
  { id: 'w6-integrations', area: '01-workspaces', name: '系统集成', path: '/integrations' },
  { id: 'w7-copilot', area: '01-workspaces', name: 'AI Copilot', path: '/copilot' },
]
const DETAIL_PAGES = [
  { id: 'd1-equipment-press01', area: '02-equipment-detail', name: '设备详情 /equipment/press01（已授权）', path: '/equipment/press01' },
  { id: 'd2-equipment-press02', area: '02-equipment-detail', name: '设备详情 /equipment/press02（未授权，预期拒绝）', path: '/equipment/press02' },
  { id: 'd3-equipment-welder01', area: '02-equipment-detail', name: '设备详情 /equipment/welder01（未授权，预期拒绝）', path: '/equipment/welder01' },
  { id: 'd4-equipment-unknown', area: '02-equipment-detail', name: '设备详情 /equipment/no-such-device（未知设备）', path: '/equipment/no-such-device' },
  { id: 'd5-equipment-diagnostics', area: '02-equipment-detail', name: '采集诊断（迁移目标）/equipment/diagnostics', path: '/equipment/diagnostics' },
]
const LEGACY_PAGES = [
  { id: 'l0-root', area: '03-legacy', name: '根路由 /（重定向到 /overview）', path: '/' },
  { id: 'l1-press-detail', area: '03-legacy', name: '压力机详情（旧）/press/press01', path: '/press/press01' },
  { id: 'l2-welder-detail', area: '03-legacy', name: '对焊机详情（旧）/welder/welder01', path: '/welder/welder01' },
  { id: 'l3-history', area: '03-legacy', name: '历史分析（旧）/history', path: '/history' },
  { id: 'l4-diagnostics', area: '03-legacy', name: '采集诊断（旧）/diagnostics', path: '/diagnostics' },
  { id: 'l5-config', area: '03-legacy', name: '配置工作台（旧）/config', path: '/config' },
  { id: 'l6-migration', area: '03-legacy', name: '迁移说明 /migration', path: '/migration' },
]
const STATE_PAGES = [
  { id: 's1-notfound', area: '04-states', name: '404 未知路由 /__no_such_route__', path: '/__no_such_route__' },
]

const results = []
const shot = async (page, area, id, { fullPage = true, note = '' } = {}) => {
  const rel = `${area}/${id}.png`
  mkdirSync(`${OUT}/${area}`, { recursive: true })
  await page.screenshot({ path: `${OUT}/${rel}`, fullPage })
  return rel
}

/**
 * 等待"页面进入稳定状态"，判据是**业务容器出现且加载态消失**（SPA 有轮询/SSE，networkidle 不可靠）：
 *  1) `.panel` 出现；2) 页面不再出现"加载中/Loading"；3) 字体就绪。每一步都有超时，超时如实记录。
 */
async function settle(page) {
  const marks = []
  try {
    await page.waitForSelector('.panel', { timeout: 10_000 })
    marks.push('panel-present')
  } catch {
    marks.push('panel-missing')
  }
  try {
    await page.waitForFunction(() => !/加载中|正在加载|Loading/i.test(document.body.innerText), null, { timeout: 8_000 })
    marks.push('no-loading')
  } catch {
    marks.push('loading-stuck')
  }
  try {
    await page.evaluate(() => document.fonts?.ready ?? true)
    marks.push('fonts-ready')
  } catch {
    marks.push('fonts-unknown')
  }
  // 内容稳定判据：连续两次采样（间隔 500ms）正文关键行一致，才算"落到稳态"，避免截到快照水合中的空态
  try {
    const sample = () => page.evaluate(() => {
      const text = document.body.innerText ?? ''
      const online = (text.match(/在线\s*\d+\/\d+/) ?? [''])[0]
      return `${text.length}|${online}`
    })
    let previous = ''
    let stable = 0
    for (let attempt = 0; attempt < 30; attempt += 1) {
      const current = await sample()
      if (current === previous) stable += 1
      else stable = 0
      previous = current
      if (stable >= 2) break
      await page.waitForTimeout(500)
    }
    marks.push(stable >= 2 ? 'content-stable' : 'content-unstable')
  } catch {
    marks.push('content-unknown')
  }
  return marks.join('+')
}

async function capturePage(context, spec, viewport, extra = {}) {
  const page = await context.newPage()
  await page.setViewportSize(viewport)
  const consoleErrors = []
  const failedRequests = []
  page.on('console', (message) => {
    if (message.type() === 'error' && !/Failed to load resource/.test(message.text())) consoleErrors.push(message.text().slice(0, 160))
  })
  page.on('response', (response) => {
    if (response.status() >= 400) failedRequests.push(`${response.status()} ${response.url().replace(/^https?:\/\/[^/]+/, '')}`)
  })
  page.on('requestfailed', (request) => failedRequests.push(`FAILED ${request.url().replace(/^https?:\/\/[^/]+/, '')}`))
  await page.goto(`${UI}/#${spec.path}`, { waitUntil: 'domcontentloaded' })
  const marks = await settle(page)
  const finalUrl = page.url().replace(`${UI}/#`, '')
  const full = ((await page.textContent('body')) ?? '').replace(/\s+/g, ' ')
  const headerEnd = full.indexOf('最近刷新')
  const body = (headerEnd > 0 ? full.slice(headerEnd) : full).slice(0, 400)
  // 只从"提示/错误区块 + 面板标题"判定状态，避免整页文本误命中（例如导航里的说明文字）
  const probes = await page.evaluate(() => {
    const alerts = [...document.querySelectorAll('[role=alert], .login-error, [data-testid$="-error"], [data-testid$="-403"], [data-testid$="-401"]')]
      .map((element) => (element.textContent ?? '').trim())
      .filter(Boolean)
      .join(' | ')
    const titles = [...document.querySelectorAll('.panel-title, .panel-head')].map((element) => (element.textContent ?? '').trim()).join(' | ')
    const empty = [...document.querySelectorAll('[class*="empty"], .text-muted')].map((element) => (element.textContent ?? '').trim()).filter((text) => text.length > 0 && text.length < 80).slice(0, 6).join(' | ')
    return { alerts: alerts.slice(0, 240), titles: titles.slice(0, 240), empty: empty.slice(0, 240) }
  })
  const file = await shot(page, spec.area, `${spec.id}${extra.suffix ?? ''}`, { fullPage: extra.fullPage !== false })
  const record = {
    id: `${spec.id}${extra.suffix ?? ''}`,
    area: spec.area,
    name: spec.name + (extra.suffix ? ` · ${extra.suffixLabel}` : ''),
    route: spec.path,
    finalUrl,
    viewport: `${viewport.width}x${viewport.height}`,
    file,
    marks,
    ...extra.meta,
    state: classify(body, probes),
    failedRequests: [...new Set(failedRequests)].slice(0, 12),
    consoleErrors: consoleErrors.slice(0, 6),
    textSample: body.slice(0, 260),
  }
  results.push(record)
  await page.close()
  return record
}

/** 页面状态分类：只看提示区块/面板标题，不做主观判断 */
function classify(text, probes) {
  const alerts = probes?.alerts ?? ''
  const titles = probes?.titles ?? ''
  if (/页面不存在/.test(text)) return '404'
  if (/未找到设备|设备不存在/.test(`${alerts} ${text}`)) return '设备不可见（页面提示未找到）'
  if (/权限不足|无权|403|FORBIDDEN|SCOPE_INSUFFICIENT|AUTH_FAILED|METRIC_AUTH_FAILED/i.test(alerts)) return '无权限/拒绝'
  if (/加载失败|不可用|无法连接|错误/.test(alerts)) return '失败/不可用'
  if (/数据不足|INSUFFICIENT|暂无|无可用数据|尚未|未实现/.test(`${titles} ${probes?.empty ?? ''}`)) return '空数据/数据不足'
  return '正常'
}

const browser = await chromium.launch({
  ...(existsSync(`${process.env.HOME}/Library/Caches/ms-playwright/chromium-1234/chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`)
    ? { executablePath: `${process.env.HOME}/Library/Caches/ms-playwright/chromium-1234/chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing` }
    : {}),
  headless: true,
})

try {
  /* ---------- 未登录状态（独立 context，不共享会话） ---------- */
  const anon = await browser.newContext({ viewport: DESKTOP })
  const loginPage = await anon.newPage()
  await loginPage.goto(`${UI}/#/login`, { waitUntil: 'domcontentloaded' })
  await loginPage.waitForSelector('[data-testid=login-subject]')
  await shot(loginPage, '04-states', 's1-login')
  const loginBody = ((await loginPage.textContent('body')) ?? '').replace(/\s+/g, ' ')
  results.push({ id: 's1-login', area: '04-states', name: '未登录登录页 /login', route: '/login', finalUrl: '/login', viewport: '1440x900', file: '04-states/s1-login.png', marks: 'login-form', state: '正常', failedRequests: [], consoleErrors: [], textSample: loginBody.slice(0, 160) })

  /* 错误口令（单次低频率，非爆破） */
  const bad = await browser.newContext({ viewport: DESKTOP })
  const badPage = await bad.newPage()
  await badPage.goto(`${UI}/#/login`, { waitUntil: 'domcontentloaded' })
  await badPage.waitForSelector('[data-testid=login-subject]')
  await badPage.fill('[data-testid=login-subject]', SUBJECT)
  await badPage.fill('[data-testid=login-password]', 'investigation-wrong-password')
  await badPage.click('[data-testid=login-submit]')
  await badPage.waitForSelector('[data-testid=login-error]', { timeout: 20_000 })
  await shot(badPage, '04-states', 's2-login-error')
  results.push({ id: 's2-login-error', area: '04-states', name: '登录失败提示（错误口令，单次）', route: '/login', finalUrl: '/login', viewport: '1440x900', file: '04-states/s2-login-error.png', marks: 'login-error', state: '正常（预期错误提示）', failedRequests: ['401 /api/v1/auth/login'], consoleErrors: [], textSample: ((await badPage.textContent('[data-testid=login-error]')) ?? '').slice(0, 120) })
  await bad.close()

  /* ---------- 手机宽度登录页 ---------- */
  const mobile = await browser.newContext({ viewport: MOBILE })
  const mobilePage = await mobile.newPage()
  await mobilePage.goto(`${UI}/#/login`, { waitUntil: 'domcontentloaded' })
  await mobilePage.waitForSelector('[data-testid=login-subject]')
  await shot(mobilePage, '05-responsive', 'r1-login-390')
  results.push({ id: 'r1-login-390', area: '05-responsive', name: '登录页（390px）', route: '/login', finalUrl: '/login', viewport: '390x844', file: '05-responsive/r1-login-390.png', marks: 'login-form', state: '正常', failedRequests: [], consoleErrors: [], textSample: '' })
  await mobile.close()
  await anon.close()

  /* ---------- 正式会话 ---------- */
  const context = await browser.newContext({ viewport: DESKTOP })
  const loginRes = await context.request.post(`${API}/api/v1/auth/login`, {
    data: { subject: SUBJECT, password: PASSWORD },
    headers: { origin: UI, 'x-forgepulse-csrf': '1' },
  })
  if (loginRes.status() !== 200) throw new Error(`登录失败：HTTP ${loginRes.status()}`)
  const cookies = (await context.cookies()).map((cookie) => cookie.name)
  // 角色的真实来源：服务端会话接口（不推断）
  let roleScope = '(未读取)'
  try {
    const sessionRes = await context.request.get(`${API}/api/v1/auth/session`, { headers: { origin: UI } })
    const body = await sessionRes.json()
    const roles = body?.data?.roles ?? []
    roleScope = roles.map((entry) => `${entry.role}/${entry.scopeKind}${entry.scopeId ? ':' + entry.scopeId : ''}`).join(', ') || '(无角色)'
  } catch {}
  process.env.__FP_ROLE_SCOPE__ = roleScope

  /* ---------- 七工作区（1440 / 1024 / 1920） ---------- */
  for (const spec of WORKSPACE_PAGES) {
    await capturePage(context, spec, DESKTOP, { meta: { note: '桌面主审查尺寸' } })
    await capturePage(context, spec, NARROW_DESKTOP, { suffix: '-1024', suffixLabel: '1024×768', meta: {} })
    await capturePage(context, spec, WIDE, { suffix: '-1920', suffixLabel: '1920×1080', meta: {} })
  }

  /* ---------- 顶栏下拉菜单（迁移与旧页面）交互 ---------- */
  {
    const page = await context.newPage()
    await page.goto(`${UI}/#/overview`, { waitUntil: 'domcontentloaded' })
    await settle(page)
    await page.click('header details summary')
    await page.waitForTimeout(600)
    const open = await page.evaluate(() => {
      const details = document.querySelector('header details')
      if (!details) return null
      const box = details.querySelector('div')?.getBoundingClientRect()
      return { open: details.hasAttribute('open'), box: box ? { x: Math.round(box.x), y: Math.round(box.y), w: Math.round(box.width), h: Math.round(box.height) } : null, viewportW: window.innerWidth, overflowX: document.documentElement.scrollWidth > window.innerWidth }
    })
    await page.screenshot({ path: `${OUT}/01-workspaces/i1-header-dropdown.png` })
    results.push({ id: 'i1-header-dropdown', area: '01-workspaces', name: '顶栏「迁移与旧页面」下拉展开（视口截图）', route: '/overview', finalUrl: '/overview', viewport: '1440x900', file: '01-workspaces/i1-header-dropdown.png', marks: 'dropdown-open', state: open?.open ? '正常' : '展开失败', failedRequests: [], consoleErrors: [], textSample: JSON.stringify(open) })
    // 点击外部是否关闭
    await page.mouse.click(40, 600)
    await page.waitForTimeout(400)
    const closed = await page.evaluate(() => !document.querySelector('header details')?.hasAttribute('open'))
    results.push({ id: 'i2-header-dropdown-close', area: '01-workspaces', name: '下拉点击外部关闭', route: '/overview', finalUrl: '/overview', viewport: '1440x900', file: '01-workspaces/i1-header-dropdown.png', marks: closed ? 'closed' : 'stayed-open', state: closed ? '正常' : '未关闭', failedRequests: [], consoleErrors: [], textSample: '' })
    await page.close()
  }

  /* ---------- 交互态（关键控件的实际结果） ---------- */
  const interaction = async (spec, label, action, suffix) => {
    const page = await context.newPage()
    await page.setViewportSize(DESKTOP)
    const consoleErrors = []
    const failedRequests = []
    page.on('console', (message) => { if (message.type() === 'error' && !/Failed to load resource/.test(message.text())) consoleErrors.push(message.text().slice(0, 160)) })
    page.on('response', (response) => { if (response.status() >= 400) failedRequests.push(`${response.status()} ${response.url().replace(/^https?:\/\/[^/]+/, '')}`) })
    await page.goto(`${UI}/#${spec.path}`, { waitUntil: 'domcontentloaded' })
    await settle(page)
    let note = 'interaction-not-run'
    try {
      note = await action(page)
    } catch (error) {
      note = `interaction-failed: ${String(error?.message ?? error).slice(0, 120)}`
    }
    const file = `${spec.area}/${spec.id}-${suffix}.png`
    await page.screenshot({ path: `${OUT}/${file}`, fullPage: true })
    results.push({
      id: `${spec.id}-${suffix}`, area: spec.area, name: `${spec.name} · ${label}`, route: spec.path,
      finalUrl: page.url().replace(`${UI}/#`, ''), viewport: '1440x900', file, marks: note,
      state: /failed/.test(note) ? '交互未完成' : '正常', failedRequests: [...new Set(failedRequests)].slice(0, 8),
      consoleErrors: consoleErrors.slice(0, 4), textSample: ((await page.textContent('body')) ?? '').replace(/\s+/g, ' ').slice(0, 200),
    })
    await page.close()
  }

  await interaction(WORKSPACE_PAGES.find((p) => p.id === 'w3b-oee'), '点击「最近一次正式评价」后的结果',
    async (page) => {
      await page.click('[data-testid=oee-board-refresh]', { timeout: 8000 })
      await page.waitForTimeout(2500)
      const text = ((await page.textContent('[data-testid=oee-board]')) ?? '').replace(/\s+/g, ' ')
      return `/oee 刷新后：${/数据不足|INSUFFICIENT/.test(text) ? '数据不足提示' : '有指标值'}`
    }, 'refresh')

  await interaction(WORKSPACE_PAGES.find((p) => p.id === 'w4-production'), '选择设备 press01 后的业务面板',
    async (page) => {
      // 明确等待控件出现（不使用固定 sleep 作为"页面就绪"判据）
      await page.waitForSelector('[data-testid=production-device-select]', { timeout: 12_000 })
      const options = await page.$$eval('[data-testid=production-device-select] option', (nodes) => nodes.map((node) => ({ value: node.value, label: node.textContent?.trim() ?? '' })))
      await page.selectOption('[data-testid=production-device-select]', 'press01')
      await page.waitForFunction(() => (document.querySelector('[data-testid=production-device-current]')?.textContent ?? '').includes('press01'), null, { timeout: 10_000 })
      const current = (await page.textContent('[data-testid=production-device-current]').catch(() => '')) ?? ''
      return `可选设备 ${options.length} 项（${options.map((option) => option.label).join(' / ')}）；已选：${current.trim().slice(0, 40)}`
    }, 'select-press01')

  await interaction(WORKSPACE_PAGES.find((p) => p.id === 'w7-copilot'), '选中第一个只读能力后的调用表单',
    async (page) => {
      // 能力表已收进“高级（工程诊断）”折叠区，交互前需展开
      const advanced = page.locator('details[data-testid=copilot-advanced]')
      if (await advanced.count() > 0 && !(await advanced.evaluate((element) => element.hasAttribute('open')))) {
        await advanced.locator('summary').click()
        await page.waitForTimeout(300)
      }
      const cap = page.locator('[data-testid^=copilot-cap-]').first()
      if (await cap.count() === 0) return '未发现可调用能力（可能无权限或注册表不可达）'
      await cap.click()
      await page.waitForTimeout(1200)
      const inputs = await page.locator('[data-testid^=copilot-input-]').count()
      return `能力表单输入项：${inputs}`
    }, 'capability')

  /* ---------- 设备详情 ---------- */
  for (const spec of DETAIL_PAGES) await capturePage(context, spec, DESKTOP, { meta: { note: '只读账号实际权限' } })

  /* ---------- 旧路由 ---------- */
  for (const spec of LEGACY_PAGES) await capturePage(context, spec, DESKTOP, { meta: { note: '迁移期兼容入口' } })

  /* ---------- 404 ---------- */
  for (const spec of STATE_PAGES) await capturePage(context, spec, DESKTOP, { meta: { note: '未知路由' } })

  /* ---------- 手机宽度：导航 + 两个核心工作区 ---------- */
  const mobileAuth = await browser.newContext({ viewport: MOBILE })
  const loginRes2 = await mobileAuth.request.post(`${API}/api/v1/auth/login`, {
    data: { subject: SUBJECT, password: PASSWORD },
    headers: { origin: UI, 'x-forgepulse-csrf': '1' },
  })
  if (loginRes2.status() !== 200) throw new Error(`手机视口登录失败：HTTP ${loginRes2.status()}`)
  for (const spec of [WORKSPACE_PAGES[0], WORKSPACE_PAGES[1]]) {
    await capturePage(mobileAuth, spec, MOBILE, { suffix: '-390', suffixLabel: '390×844', meta: { note: '手机宽度响应式检查' } })
  }
  await mobileAuth.close()

  /* ---------- API 不可用（页面级拦截，不动服务端） ---------- */
  {
    const down = await browser.newContext({ viewport: DESKTOP })
    const page = await down.newPage()
    await page.route('**/api/v1/**', (route) => route.abort())
    await page.goto(`${UI}/#/overview`, { waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(2500)
    await page.screenshot({ path: `${OUT}/04-states/s3-api-unavailable.png`, fullPage: true })
    const text = ((await page.textContent('body')) ?? '').replace(/\s+/g, ' ').slice(0, 200)
    results.push({ id: 's3-api-unavailable', area: '04-states', name: 'API 不可用（浏览器层拦截 /api/v1，非破坏服务端）', route: '/overview', finalUrl: '/overview', viewport: '1440x900', file: '04-states/s3-api-unavailable.png', marks: 'route-abort', state: /无法连接|不可用|重试/.test(text) ? '失败/不可用（预期）' : '未呈现错误态', failedRequests: ['aborted /api/v1/**'], consoleErrors: [], textSample: text })
    await down.close()
  }

  await context.close()
} finally {
  await browser.close()
}

/* ---------------- manifest + raw ---------------- */
function readDataSource() {
  try {
    const meta = existsSync('.run/api.meta') ? readFileSyncSafe('.run/api.meta') : ''
    const kind = meta.split('\n').find((line) => line.startsWith('dbKind='))?.split('=')[1] ?? ''
    const target = meta.split('\n').find((line) => line.startsWith('dbTarget='))?.split('=')[1] ?? ''
    return kind && target ? `${target}（${kind}）` : ''
  } catch {
    return ''
  }
}
const dbTarget = readDataSource()
const meta = {
  capturedAt: new Date().toISOString(),
  sha,
  shortSha,
  ui: UI,
  api: API,
  subject: SUBJECT,
  roleScope: process.env.__FP_ROLE_SCOPE__ ?? '(未读取)',
  cookieNames: 'forgepulse_session（值不记录）',
  dataSource: dbTarget || '(未读取到)',
  playwright: 'chromium (headless)',
}
writeFileSync(`${OUT}/raw.json`, JSON.stringify({ meta, pages: results }, null, 2))

const lines = []
lines.push('# 正式产品 UI 取证清单（manifest）')
lines.push('')
lines.push('> 本文件由 `scripts/capture-ui-review.mjs` 生成，仅记录可观察事实；视觉验收判断不在本轮范围。')
lines.push('')
lines.push('## 环境')
lines.push('')
lines.push('| 项 | 值 |')
lines.push('| --- | --- |')
lines.push(`| 提交 | \`${sha}\` |`)
lines.push(`| UI | ${UI}（\`vite preview\`，运行时 API 地址由 start.sh 注入） |`)
lines.push(`| API | ${API} |`)
lines.push(`| 数据源 | ${meta.dataSource || '未记录'} |`)
lines.push(`| 登录主体 | \`${SUBJECT}\`（口令不记录） |`)
lines.push(`| 角色/作用域 | ${meta.roleScope ?? '(未读取)'} |`)
lines.push(`| 会话 | Cookie 会话（名称 ${meta.cookieNames}） |`)
lines.push('| 浏览器 | Playwright Chromium，headless |')
lines.push(`| 采集时间 | ${meta.capturedAt} |`)
lines.push('')
lines.push('## 截图清单')
lines.push('')
lines.push('| # | 截图 | 路由 | 工作区/页面 | 视口 | 状态 | HTTP/控制台异常 | 备注 |')
lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |')
results.forEach((entry, index) => {
  const http = (entry.failedRequests ?? []).length > 0 ? (entry.failedRequests ?? []).slice(0, 3).join('<br>') : '—'
  const console_ = (entry.consoleErrors ?? []).length > 0 ? 'console×' + entry.consoleErrors.length : '—'
  lines.push(`| ${index + 1} | \`${entry.file}\` | \`${entry.route}\` | ${entry.name} | ${entry.viewport} | ${entry.state} | ${http}${console_ === '—' ? '' : '<br>' + console_} | ${entry.marks ?? ''} |`)
})
lines.push('')
lines.push(`**截图总数：${results.length}**（页面/状态 ${new Set(results.map((r) => r.route)).size} 个路由）`)
lines.push('')
lines.push('## 覆盖率')
lines.push('')
lines.push('路由清单来源：`src/app/App.tsx`（Route 表）+ `src/app/workspaces.ts`（WORKSPACES 7 项 / LEGACY_ROUTES 6 项）。')
lines.push('')
lines.push('| 路由 | 覆盖 |')
lines.push('| --- | --- |')
const routed = [...new Set(results.map((r) => r.route))]
const expected = [...WORKSPACE_PAGES, ...DETAIL_PAGES, ...LEGACY_PAGES, ...STATE_PAGES, { path: '/login' }].map((p) => p.path)
for (const path of expected) {
  lines.push(`| \`${path}\` | ${routed.includes(path) ? '已截图' : '未截图'} |`)
}
lines.push('')
lines.push('## 观察记录')
lines.push('')
lines.push('可观察事实与复现方式见同目录 `observations.md`（本清单只做取证，不作视觉验收判断）。')
writeFileSync(`${OUT}/manifest.md`, lines.join('\n') + '\n')

console.log(JSON.stringify({ sha, shots: results.length, routes: routed.length, out: OUT, dataSource: meta.dataSource }, null, 2))
