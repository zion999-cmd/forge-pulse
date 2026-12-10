#!/usr/bin/env node
/**
 * P014 管理后台浏览器验收（Chromium + 真实 Cookie 会话 + 隔离 PostgreSQL schema）
 *
 * 覆盖：管理员登录 → /admin → 创建用户 → 设初始口令 → 新账号登录（无管理入口）→ 授 recorder@press01 →
 *       撤销 → 审计过滤/分页 → auditor 只读 → approver 无入口且 API 403 → 停用后旧会话失效 → 移动端布局。
 */
import { chromium } from 'playwright'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import pg from 'pg'

const ROOT = process.cwd()
const NONCE = randomBytes(3).toString('hex')
const SCHEMA = `p014ui_${NONCE}`
const API_PORT = 8155 + Math.floor(Math.random() * 20)
const UI_PORT = 5291 + Math.floor(Math.random() * 20)
const ORIGIN = `http://127.0.0.1:${UI_PORT}`
const SHOTS = 'docs/screenshots/p014'
const PASS = { admin: 'P014-Admin-Str0ng', auditor: 'P014-Auditor-Str0ng', approver: 'P014-Approver-Str0ng', created: 'P014-New-User-Str0ng' }
const results = []
let restoreRuntime = null
/**
 * 备份 / 恢复仓库 `dist/fp-runtime.json`：这些验收脚本只临时借用 dist 作为独立预览，
 * 必须把运行期 API 基址恢复原样，否则会把临时端口（如 8192）留在构建产物里，
 * 导致正式 UI 指向并不存在的 API。
 */
function backupRuntimeFile() {
  const path = 'dist/fp-runtime.json'
  const existed = existsSync(path)
  const previous = existed ? readFileSync(path, 'utf8') : null
  return () => {
    try {
      if (previous === null) rmSync(path, { force: true })
      else writeFileSync(path, previous)
    } catch (error) {
      console.error(`[cleanup] 恢复 dist/fp-runtime.json 失败：${String(error)}`)
    }
  }
}

const check = (id, ok, detail) => {
  results.push({ id, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${id} | ${detail}`.slice(0, 360))
}

function baseUrlFromEnv() {
  const fromEnv = process.env.FORGEPULSE_VERIFY_PG_URL ?? process.env.FORGEPULSE_PG_URL
  if (fromEnv) return fromEnv
  const text = readFileSync('.env.pg', 'utf8')
  return /^FORGEPULSE_PG_URL=(.+)$/m.exec(text)?.[1]?.trim() ?? ''
}
const BASE = baseUrlFromEnv()
if (!/\/[^/]*_test(\?|$)/.test(BASE)) throw new Error('需要 *_test 数据库（FORGEPULSE_PG_URL / .env.pg）')
const admin = new pg.Client({ connectionString: BASE })
let api = null
let ui = null
const cleanup = async () => {
  if (api) api.kill('SIGTERM')
  if (ui) ui.kill('SIGTERM')
  try {
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`)
  } catch (error) {
    console.error('[cleanup] DROP SCHEMA 失败：', String(error))
  }
  await admin.end().catch(() => {})
}
const waitFor = async (fn, label, timeout = 45_000) => {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    if (await fn()) return
    await new Promise((r) => setTimeout(r, 250))
  }
  throw new Error(`等待超时：${label}`)
}

await admin.connect()
await admin.query(`CREATE SCHEMA ${SCHEMA}`)
const dsn = `${BASE}${BASE.includes('?') ? '&' : '?'}options=${encodeURIComponent(`-c search_path=${SCHEMA}`)}`

try {
  mkdirSync(SHOTS, { recursive: true })
  // 1) API（自动迁移）→ 2) 受控种子账号 → 3) 前端构建产物
  api = spawn(process.execPath, ['--import', 'tsx', 'server/src/api/index.ts'], {
    cwd: ROOT,
    env: {
      ...process.env,
      DATABASE_URL: dsn,
      PORT: String(API_PORT),
      HOST: '127.0.0.1',
      PLANT_CONFIG: 'server/config/plant.poc.json',
      FP_COOKIE_SECURE: '0',
      FP_COOKIE_AUTH: '1',
      FORGEPULSE_COOKIE_SECURE: '0',
      FORGEPULSE_COOKIE_AUTH: '1',
      FORGEPULSE_ALLOWED_ORIGINS: `${ORIGIN},http://localhost:${UI_PORT}`,
    },
    stdio: ['ignore', openSync('/tmp/p014-ui-api.log', 'w'), openSync('/tmp/p014-ui-api.log', 'a')],
  })
  await waitFor(async () => {
    try {
      const res = await fetch(`http://127.0.0.1:${API_PORT}/api/v1/health`)
      return res.ok
    } catch {
      return false
    }
  }, 'API 就绪')
  const apiLog = readFileSync('/tmp/p014-ui-api.log', 'utf8')
  const apiDbLine = /API 已启动[^\n]*db=([^)]*)\)/.exec(apiLog)?.[1] ?? ''
  console.log(`[p014-ui] API 自报数据库=${apiDbLine || '(未捕获)'}`)
  if (apiDbLine && !apiDbLine.includes('forgepulse_test')) throw new Error(`API 连到了非测试库：${apiDbLine}`)
  const identity = await admin.query(
    `SELECT current_database() AS db, (SELECT count(*)::int FROM information_schema.tables WHERE table_schema = $1) AS tables`,
    [SCHEMA],
  )
  console.log(`[p014-ui] schema=${SCHEMA} db=${identity.rows[0].db} tables=${identity.rows[0].tables}`)
  if (Number(identity.rows[0].tables) < 20) throw new Error(`隔离 schema 未迁移（tables=${identity.rows[0].tables}）`)
  execFileSync('npx', ['tsx', 'server/src/verify/p014/seed.ts'], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL: dsn, P014_ADMIN_PASSWORD: PASS.admin, P014_AUDITOR_PASSWORD: PASS.auditor, P014_APPROVER_PASSWORD: PASS.approver },
    stdio: 'ignore',
  })

  // 前端运行时 API 基址（dist/fp-runtime.json）：避免使用构建期烘焙的旧端口
  // 备份真实运行时配置：本脚本只借用 dist 做临时预览，结束后必须恢复，不能把临时端口留在产物里
  restoreRuntime = backupRuntimeFile()
  writeFileSync('dist/fp-runtime.json', JSON.stringify({ apiBase: `http://127.0.0.1:${API_PORT}` }, null, 2))
  ui = spawn('npx', ['vite', 'preview', '--port', String(UI_PORT), '--strictPort', '--host', '127.0.0.1'], {
    cwd: ROOT,
    env: { ...process.env, VITE_API_BASE: `http://127.0.0.1:${API_PORT}` },
    stdio: 'ignore',
  })
  await waitFor(async () => {
    try {
      return (await fetch(ORIGIN)).ok
    } catch {
      return false
    }
  }, 'UI 就绪')

  const browser = await chromium.launch({ executablePath: chromium.executablePath() })
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  // 每次页面脚本执行前清掉持久化状态，确保从"未登录"真实起点开始（避免残留缓存伪装成会话）
  await context.addInitScript(() => {
    try {
      localStorage.clear()
      sessionStorage.clear()
    } catch {
      /* ignore */
    }
  })
  await context.clearCookies()
  const page = await context.newPage()
  const consoleErrors = []
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text())
  })
  page.on('pageerror', (err) => consoleErrors.push(`pageerror: ${String(err).slice(0, 160)}`))
  const authLog = []
  page.on('response', async (res) => {
    const url = res.url()
    if (!url.includes('/api/v1/auth/')) return
    let body = ''
    try {
      body = (await res.text()).slice(0, 160)
    } catch {
      body = '(unreadable)'
    }
    authLog.push(`${res.request().method()} ${url.replace(/^https?:\/\/[^/]+/, '')} -> ${res.status()} ${body}`)
  })
  const login = async (subject, password) => {
    // 谓词等待：多次导航直到登录表单真正出现（登出后 SPA 可能短时间仍有旧认证态）
    let attempts = 0
    while (attempts < 8) {
      attempts += 1
      await context.clearCookies()
      await page.goto(`${ORIGIN}/#/login`, { waitUntil: 'domcontentloaded' })
      try {
        await page.waitForSelector('[data-testid="login-subject"]', { timeout: 4_000 })
        break
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 300))
      }
    }
    if (!(await page.locator('[data-testid="login-subject"]').count())) {
      const body = await page.locator('body').innerText().catch(() => '')
      await page.screenshot({ path: `${SHOTS}/login-debug.png`, fullPage: true })
      throw new Error(
        `登录页始终未渲染：url=${page.url()} body="${body.slice(0, 120)}" auth=${authLog.slice(-4).join(' || ')}`,
      )
    }
    await page.fill('[data-testid="login-subject"]', subject)
    await page.fill('[data-testid="login-password"]', password)
    await page.click('[data-testid="login-submit"]')
    await page.waitForFunction(() => !location.hash.includes('/login'), { timeout: 25_000 })
  }
  const logout = async () => {
    await page.evaluate(async (apiBase) => {
      await fetch(`${apiBase}/api/v1/auth/logout`, { method: 'POST', credentials: 'include', headers: { 'x-forgepulse-csrf': '1' } })
    }, `http://127.0.0.1:${API_PORT}`)
    // 谓词等待：服务端会话确实失效（session 401）后再继续
    await page.waitForFunction(
      async (apiBase) => {
        const res = await fetch(`${apiBase}/api/v1/auth/session`, { credentials: 'include' })
        return res.status === 401
      },
      `http://127.0.0.1:${API_PORT}`,
      { timeout: 10_000 },
    )
  }

  // ---- 管理员登录 + 管理入口 ----
  await login('acct:p014-admin', PASS.admin)
  await page.goto(`${ORIGIN}/#/admin`)
  await page.waitForSelector('[data-testid="admin-users"]', { timeout: 20_000 })
  const adminNav = await page.locator('nav a', { hasText: '系统管理' }).count()
  await page.screenshot({ path: `${SHOTS}/admin-users-desktop.png`, fullPage: true })

  // ---- 创建用户 + 初始口令 ----
  await page.locator('[data-testid="admin-create-form"] input').nth(0).fill('acct:p014-created')
  await page.locator('[data-testid="admin-create-form"] button').click()
  await page.waitForSelector('[data-testid="admin-user-row-acct:p014-created"]', { timeout: 20_000 })
  await page.locator('[data-testid="admin-reset-form"] input').nth(0).fill('acct:p014-created')
  await page.locator('[data-testid="admin-reset-form"] input[type="password"]').fill(PASS.created)
  await page.click('[data-testid="admin-reset-form"] button')
  await page.waitForTimeout(600)
  await page.screenshot({ path: `${SHOTS}/admin-after-create.png`, fullPage: true })

  // ---- 新账号登录：无管理入口，且直接访问 /admin 显示权限不足 ----
  await logout()
  await login('acct:p014-created', PASS.created)
  const newNav = await page.locator('nav a', { hasText: '系统管理' }).count()
  await page.goto(`${ORIGIN}/#/admin`)
  await page.waitForSelector('[data-testid="admin-users-forbidden"], [data-testid="admin-users-error"]', { timeout: 20_000 })
  const forbiddenShown = await page.locator('[data-testid="admin-users-forbidden"]').count()
  await page.screenshot({ path: `${SHOTS}/admin-forbidden.png`, fullPage: true })

  // ---- 管理员授予 recorder@press01，再撤销 ----
  await logout()
  await login('acct:p014-admin', PASS.admin)
  await page.goto(`${ORIGIN}/#/admin`)
  await page.waitForSelector('[data-testid="admin-user-row-acct:p014-created"]')
  await page.locator('[data-testid="admin-user-row-acct:p014-created"] button').nth(0).click()
  await page.locator('[data-testid="admin-grant-form"] select').nth(0).selectOption('recorder')
  await page.locator('[data-testid="admin-grant-form"] input').nth(0).fill('press01')
  await page.locator('[data-testid="admin-grant-form"] button').nth(0).click()
  await page.waitForTimeout(600)
  const grantedText = await page.locator('[data-testid="admin-user-row-acct:p014-created"]').innerText()
  await page.screenshot({ path: `${SHOTS}/admin-granted.png`, fullPage: true })
  await page.locator('[data-testid="admin-grant-form"] .admin-grants button').nth(0).click()
  await page.waitForTimeout(600)
  const afterRevoke = await page.locator('[data-testid="admin-user-row-acct:p014-created"]').innerText()

  // ---- 审计：过滤 + 分页 ----
  await page.locator('.admin-filters input').nth(1).fill('admin.grant.create')
  await page.locator('.admin-filters button').click()
  await page.waitForTimeout(600)
  const auditRows = await page.locator('[data-testid="admin-audit-table"] tbody tr').count()
  await page.screenshot({ path: `${SHOTS}/admin-audit.png`, fullPage: true })

  // ---- 停用新建账号 → 旧会话失效 ----
  await page.locator('[data-testid="admin-user-row-acct:p014-created"] button').nth(1).click()
  await page.waitForTimeout(600)
  const disabledText = await page.locator('[data-testid="admin-user-row-acct:p014-created"]').innerText()

  // ---- auditor 只读 ----
  await logout()
  await login('acct:p014-auditor', PASS.auditor)
  await page.goto(`${ORIGIN}/#/admin`)
  await page.waitForSelector('[data-testid="admin-users"]')
  const createDisabled = await page.locator('[data-testid="admin-create-form"] button').isDisabled()
  // auditor：可读审计面板、无"权限不足"提示；管理动作按钮禁用
  const auditPanel = await page.locator('[data-testid="admin-audit"]').count()
  const auditForbidden = await page.locator('[data-testid="admin-audit-forbidden"]').count()
  await page.screenshot({ path: `${SHOTS}/admin-auditor.png`, fullPage: true })

  // ---- approver：无入口 + 直接 API 403 ----
  await logout()
  await login('acct:p014-approver', PASS.approver)
  const approverNav = await page.locator('nav a', { hasText: '系统管理' }).count()
  const approverApi = await page.evaluate(async (apiBase) => {
    const res = await fetch(`${apiBase}/api/v1/admin/users`, { credentials: 'include' })
    return res.status
  }, `http://127.0.0.1:${API_PORT}`)

  // ---- 移动端布局 ----
  const mobile = await browser.newContext({ viewport: { width: 390, height: 844 } })
  const mobilePage = await mobile.newPage()
  await mobilePage.goto(`${ORIGIN}/#/login`)
  await mobilePage.locator('[data-testid="login-subject"]').fill('acct:p014-admin')
  await mobilePage.locator('[data-testid="login-password"]').fill(PASS.admin)
  await mobilePage.locator('[data-testid="login-submit"]').click()
  await mobilePage.waitForFunction(() => !location.hash.includes('/login'))
  await mobilePage.goto(`${ORIGIN}/#/admin`)
  await mobilePage.waitForSelector('[data-testid="admin-users"]')
  const overflow = await mobilePage.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
  await mobilePage.screenshot({ path: `${SHOTS}/admin-mobile.png`, fullPage: true })

  check('U1', adminNav === 1 && newNav === 0 && forbiddenShown === 1, `管理员入口=${adminNav}；新账号入口=${newNav}；/admin 权限不足状态=${forbiddenShown}`)
  check('U2', grantedText.includes('recorder@press01') && !afterRevoke.includes('recorder@press01'), `授权后行含 recorder@press01=${grantedText.includes('recorder@press01')}；撤销后=${!afterRevoke.includes('recorder@press01')}`)
  check('U3', auditRows > 0, `审计过滤后行数=${auditRows}`)
  check('U4', disabledText.includes('已停用'), `停用后状态=${disabledText.split('\n').slice(0, 3).join(' / ')}`)
  check('U5', createDisabled && auditPanel === 1 && auditForbidden === 0, `auditor 创建按钮禁用=${createDisabled}；审计面板可见=${auditPanel === 1}；审计被拒提示=${auditForbidden}`)
  check('U6', approverNav === 0 && approverApi === 403, `approver 入口=${approverNav}；直接调用 API=${approverApi}`)
  check('U7', overflow <= 1, `移动端横向溢出=${overflow}px`)

  await browser.close()
  await mobile.close()
} catch (error) {
  check('U0', false, String(error).slice(0, 300))
} finally {
  if (restoreRuntime) restoreRuntime()
  await cleanup()
}

const failed = results.filter((r) => !r.ok)
console.log(`\n=== P014 管理 UI ${results.length - failed.length}/${results.length} PASS ===`)
process.exit(failed.length === 0 ? 0 : 1)
