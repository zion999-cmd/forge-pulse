#!/usr/bin/env node
/**
 * 正式 UI 合法写操作验证（Chromium + 真实 API + **一次性克隆库**）
 *
 * 目的：确认具备写权限的正式账号在正式界面里仍能完成合法写操作（事实 DRAFT），
 * 同时**不修改**任何既有验收库数据。
 *
 * 做法：把源库 pg_dump → 还原到 `forgepulse_p012_uiwrite_<nonce>`，API/UI 指向该克隆库；
 * 页面里以 confirmer 账号提交一条 DRAFT 事实（不产生正式产量），断言 HTTP 201 且库内出现该行；
 * 结束后删除克隆库与临时账号会话。
 *
 * 用法（凭据只从环境读取）：
 *   ACCEPT_CONFIRM=isolated-test ACCEPT_PASSWORD=... node scripts/verify-ui-write.mjs
 */
import { chromium } from 'playwright'
import { execFile, spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'

const CONFIRM = process.env.ACCEPT_CONFIRM
if (CONFIRM !== 'isolated-test') {
  console.error('拒绝执行：需要 ACCEPT_CONFIRM=isolated-test')
  process.exit(2)
}
const SOURCE = process.env.COPILOT_SOURCE_DB ?? 'forgepulse_p012_chain_4'
const SUBJECT = process.env.ACCEPT_SUBJECT ?? 'acct:confirmer'
const PASSWORD = process.env.ACCEPT_PASSWORD ?? ''
if (PASSWORD.length === 0) {
  console.error('需要 ACCEPT_PASSWORD（克隆库中具备写权限的账号口令）')
  process.exit(2)
}
const NONCE = `${process.pid}${Date.now().toString(36)}`
const CLONE = `forgepulse_p012_uiwrite_${NONCE}`
const API_PORT = Number(process.env.WRITE_API_PORT ?? 8112)
const UI_PORT = Number(process.env.WRITE_UI_PORT ?? 5286)
const API = `http://127.0.0.1:${API_PORT}`
const UI = `http://127.0.0.1:${UI_PORT}`
const ORIGIN = UI
const DB_URL = `postgres://postgres:postgres@localhost:5433/${CLONE}`

const results = []
const ok = (id, name, pass, detail) => {
  results.push({ id, pass })
  console.log(`${pass ? 'PASS' : 'FAIL'} ${id} ${name}${detail ? ` — ${detail}` : ''}`)
}
const psql = (db, sql) =>
  new Promise((resolve) => {
    execFile('docker', ['exec', 'postgres', 'psql', '-U', 'postgres', '-d', db, '-t', '-A', '-c', sql], (err, out, stderr) =>
      resolve(err ? `ERR:${(stderr || err.message).slice(0, 160)}` : String(out).trim()),
    )
  })
const admin = (sql) => psql('postgres', sql)

let api = null
let ui = null
let created = false
const logs = []
try {
  // 1) 克隆源库
  const dumpPath = `/tmp/${CLONE}.dump`
  const dumped = await new Promise((resolve) => {
    execFile('docker', ['exec', 'postgres', 'pg_dump', '-U', 'postgres', '-Fc', '-d', SOURCE, '-f', dumpPath], (err, _o, e) =>
      resolve(!err ? 'ok' : `ERR:${(e || err.message).slice(0, 160)}`),
    )
  })
  if (dumped !== 'ok') throw new Error(`pg_dump 失败：${dumped}`)
  const create = await admin(`CREATE DATABASE ${CLONE}`)
  if (create.startsWith('ERR')) throw new Error(`创建克隆库失败：${create}`)
  created = true
  const restored = await new Promise((resolve) => {
    execFile('docker', ['exec', 'postgres', 'pg_restore', '-U', 'postgres', '-d', CLONE, '--no-owner', dumpPath], (err, _o, e) =>
      resolve(!err ? 'ok' : `ERR:${(e || err.message).slice(0, 160)}`),
    )
  })
  if (restored !== 'ok') throw new Error(`pg_restore 失败：${restored}`)
  ok('W0', '一次性克隆库就绪（源库只读）', true, CLONE)

  // 2) 启动 API + UI 指向克隆库
  const env = {
    ...process.env,
    DATABASE_URL: DB_URL,
    PORT: String(API_PORT),
    HOST: '127.0.0.1',
    INGEST_TOKEN: 'ui-write-token',
    PLANT_CONFIG: process.env.PLANT_CONFIG ?? 'server/config/plant.poc.json',
    FORGEPULSE_COOKIE_AUTH: '1',
    FORGEPULSE_ALLOWED_ORIGINS: `${ORIGIN},http://127.0.0.1:${UI_PORT}`,
    FORGEPULSE_COOKIE_SECURE: '0',
  }
  api = spawn('npm', ['run', 'server'], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  ui = spawn('npm', ['exec', 'vite', '--', '--host', '127.0.0.1', '--port', String(UI_PORT), '--strictPort'], {
    env: { ...process.env, VITE_API_BASE: API, VITE_DATA_SOURCE: 'live' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  for (const child of [api, ui]) {
    child.stdout?.on('data', (c) => logs.push(String(c)))
    child.stderr?.on('data', (c) => logs.push(String(c)))
  }
  const ready = async (url, ms = 120_000) => {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      try {
        if ((await fetch(url)).ok) return true
      } catch {}
      await sleep(500)
    }
    return false
  }
  if (!(await ready(`${API}/api/v1/health`))) throw new Error('API 未就绪')
  if (!(await ready(UI))) throw new Error('UI 未就绪')

  // 3) Chromium：登录 → 生产业务 → 选择设备 → 提交 DRAFT 事实
  const cache = `${process.env.HOME}/Library/Caches/ms-playwright`
  const exe = ['chromium-1234', 'chromium-1223', 'chromium-1217']
    .map((name) => `${cache}/${name}/chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`)
    .find((path) => existsSync(path))
  const browser = await chromium.launch({ ...(exe ? { executablePath: exe } : {}), headless: true })
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  const page = await context.newPage()
  const writes = []
  page.on('response', (response) => {
    if (/\/api\/v1\/business\/facts/.test(response.url()) && response.request().method() === 'POST') {
      writes.push({ status: response.status(), at: new Date().toISOString() })
    }
  })
  await page.goto(`${UI}/#/login`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('[data-testid=login-subject]')
  await page.fill('[data-testid=login-subject]', SUBJECT)
  await page.fill('[data-testid=login-password]', PASSWORD)
  await page.click('[data-testid=login-submit]')
  await page.waitForTimeout(3000)
  ok('W1', '具备写权限的账号登录成功', page.url().includes('#/overview'), page.url())

  await page.goto(`${UI}/#/production`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('[data-testid=production-device-select]', { timeout: 20_000 })
  await page.selectOption('[data-testid=production-device-select]', 'press01')
  await page.waitForTimeout(1500)
  const denied = await page.locator('[data-testid="write-denied-fact.submit"]').count()
  ok('W2', '写按钮对具备权限的账号可用（无禁用提示）', denied === 0, `denied banners=${denied}`)

  const before = await psql(CLONE, 'select count(*) from business_fact')
  const submit = page.locator('button', { hasText: '提交 DRAFT' }).first()
  const disabled = await submit.isDisabled()
  if (disabled) throw new Error('提交按钮被禁用（应可用）')
  await submit.click()
  await page.waitForTimeout(3500)
  const after = await psql(CLONE, 'select count(*) from business_fact')
  const posted = writes.at(-1)
  ok('W3', '页面提交 DRAFT 事实返回 201 且写入克隆库', posted?.status === 201 && Number(after) === Number(before) + 1,
    `POST=${posted?.status ?? 'none'} facts ${before} → ${after}`)

  const audit = await psql(CLONE, "select count(*)||'|'||coalesce(max(actor),'-') from config_audit where operation like 'business.fact%' and actor='" + SUBJECT + "'")
  ok('W4', '业务写入产生审计（主体可追溯）', /^[1-9]/.test(audit), audit)
  await page.screenshot({ path: 'docs/screenshots/ui-write-verified.png', fullPage: false })
  await browser.close()
} catch (error) {
  ok('WX', '执行未完成', false, String(error?.message ?? error))
} finally {
  let cleanup = null
  try {
    api?.kill('SIGTERM')
    ui?.kill('SIGTERM')
    await sleep(2500)
    if (created) {
      // 先强制断开仍连接的会话（API 刚被终止时连接可能还在），否则 DROP DATABASE 会失败
      await admin(`select pg_terminate_backend(pid) from pg_stat_activity where datname='${CLONE}'`)
      await sleep(800)
      const dropped = await admin(`DROP DATABASE IF EXISTS ${CLONE}`)
      const still = await admin(`select count(*) from pg_database where datname='${CLONE}'`)
      cleanup = `drop=${dropped} exists=${still}`
      if (String(still).trim() !== '0') throw new Error(`克隆库删除失败：${CLONE}`)
    }
  } catch (error) {
    cleanup = `CLEANUP FAILED: ${String(error?.message ?? error)}`
  }
  ok('W5', '一次性克隆库已清理（源库未改）', cleanup !== null && !String(cleanup).startsWith('CLEANUP FAILED'), cleanup ?? 'no db created')
  const bad = results.filter((entry) => !entry.pass)
  console.log(`\n=== ${results.length - bad.length}/${results.length} PASS ===`)
  process.exit(bad.length === 0 ? 0 : 1)
}
