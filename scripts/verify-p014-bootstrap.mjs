#!/usr/bin/env node
/**
 * P014 端到端：全新 PostgreSQL 库 → 受控初始化系统管理员 → 管理闭环（HTTP + Chromium）
 *
 * A1 空库初始化系统管理员（PLANT/PLANT）
 * A2 重复执行幂等（无重复授权、口令不变）
 * A3 管理员登录 Chromium 能看到「系统管理」
 * A4/A5 页面创建用户 + 设置口令（新账号可真实登录）
 * A6/A7 新用户 reader@press01 可访问 press01，press02 403
 * A8 撤销授权后新请求被拒
 * A9 停用账号后旧会话失效
 * A10 非管理员访问管理 API 403
 * A11 管理 API 授予 admin → ADMIN_GRANT_RESERVED
 * A12 管理审计可追溯、无敏感字段
 */
import { chromium } from 'playwright'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import pg from 'pg'

const NONCE = randomBytes(3).toString('hex')
const DB = `forgepulse_p014_boot_${NONCE}`
const API_PORT = 8181 + Math.floor(Math.random() * 18)
const UI_PORT = 5311 + Math.floor(Math.random() * 18)
const ORIGIN = `http://127.0.0.1:${UI_PORT}`
const API = `http://127.0.0.1:${API_PORT}`
const SHOTS = 'docs/screenshots/p014'
mkdirSync(SHOTS, { recursive: true })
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
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${id} | ${detail}`.slice(0, 380))
}
const results_file = '/tmp/p014-bootstrap-result.json'

const base = (() => {
  const env = process.env.FORGEPULSE_VERIFY_PG_URL ?? process.env.FORGEPULSE_PG_URL
  if (env) return env
  return /^FORGEPULSE_PG_URL=(.+)$/m.exec(readFileSync('.env.pg', 'utf8'))[1].trim()
})()
const adminPw = randomBytes(12).toString('base64url') + 'A1!'
const userPw = randomBytes(12).toString('base64url') + 'B2!'
const dsn = (db) => base.replace(/\/[^/?]+(\?|$)/, `/${db}$1`)
/** 建库/删库需要实例管理员：验证账号通常没有 CREATEDB 权限 → 用容器内 psql（可配置），库主设为验证账号 */
const PG_CONTAINER = process.env.FORGEPULSE_PG_CONTAINER ?? 'postgres'
const PG_SUPERUSER = process.env.FORGEPULSE_PG_SUPERUSER ?? 'postgres'
const verifyUser = decodeURIComponent(new URL(base).username)
const adminSql = (sql) =>
  execFileSync(
    'docker',
    ['exec', '-e', `PGPASSWORD=${process.env.PGPASSWORD ?? 'postgres'}`, PG_CONTAINER, 'psql', '-U', PG_SUPERUSER, '-d', 'postgres', '-t', '-A', '-v', 'ON_ERROR_STOP=1', '-c', sql],
    { encoding: 'utf8', stdio: 'pipe' },
  )
const admin = null
let api = null
let ui = null
const waitFor = async (fn, label, timeout = 45_000) => {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    if (await fn()) return true
    await new Promise((r) => setTimeout(r, 250))
  }
  throw new Error(`等待超时：${label}`)
}
const seed = (extra) =>
  execFileSync('npx', ['tsx', 'deploy/scripts/seed-admin.ts'], {
    cwd: process.cwd(),
    env: { ...process.env, DATABASE_URL: dsn(DB), SEED_ADMIN_SUBJECT: 'acct:boot-admin', ...extra },
    encoding: 'utf8',
  })

try {
  adminSql(`CREATE DATABASE ${DB} OWNER "${verifyUser}"`)

  // ---- A1：空库初始化系统管理员（同时给一个业务角色，验证两类作用域可共存） ----
  const first = seed({
    SEED_ADMIN_PASSWORD: adminPw,
    SEED_SYSTEM_ADMIN: '1',
    SEED_ROLES: 'reader',
    SEED_ADMIN_EQUIPMENT: 'press01',
  })
  const probe = new pg.Client({ connectionString: dsn(DB) })
  await probe.connect()
  const grants1 = (await probe.query("SELECT role, scope_kind, scope_id FROM business_role_grant WHERE \"subject\"='acct:boot-admin' ORDER BY 1")).rows
  const cred1 = (await probe.query("SELECT updated_at_ms FROM business_password_credential WHERE subject='acct:boot-admin'")).rows[0]
  // ---- A2：重复执行（不带密码）→ 幂等且不改口令、不撤销授权 ----
  const second = seed({ SEED_SYSTEM_ADMIN: '1', SEED_ROLES: 'reader', SEED_ADMIN_EQUIPMENT: 'press01' })
  const grants2 = (await probe.query("SELECT role, scope_kind, scope_id FROM business_role_grant WHERE \"subject\"='acct:boot-admin' ORDER BY 1")).rows
  const cred2 = (await probe.query("SELECT updated_at_ms FROM business_password_credential WHERE subject='acct:boot-admin'")).rows[0]
  check(
    'A1',
    grants1.some((g) => g.role === 'admin' && g.scope_kind === 'PLANT' && g.scope_id === 'PLANT') &&
      grants1.some((g) => g.role === 'reader' && g.scope_kind === 'EQUIPMENT' && g.scope_id === 'press01'),
    `空库初始化授权=${grants1.map((g) => `${g.role}@${g.scope_kind}:${g.scope_id}`).join(',')}`,
  )
  check(
    'A2',
    JSON.stringify(grants1) === JSON.stringify(grants2) &&
      Number(cred1.updated_at_ms) === Number(cred2.updated_at_ms) &&
      /新增授权 0/.test(second),
    `重复执行授权不变=${JSON.stringify(grants1) === JSON.stringify(grants2)}；口令未变=${Number(cred1.updated_at_ms) === Number(cred2.updated_at_ms)}；输出=${(second.split('\n')[0] ?? '').slice(0, 80)}`,
  )

  // ---- A13：审计写入被强制失败 → 主体/授权/凭据全部回滚 ----
  try {
    await probe.query(`
      CREATE OR REPLACE FUNCTION p014_fail_seed_audit() RETURNS trigger AS $$
      BEGIN
        IF NEW.actor = 'deploy:seed' THEN
          RAISE EXCEPTION 'INJECTED_AUDIT_FAILURE';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql`)
    await probe.query(`CREATE TRIGGER p014_fail_seed_audit BEFORE INSERT ON config_audit FOR EACH ROW EXECUTE FUNCTION p014_fail_seed_audit()`)
    let failedSeed = ''
    try {
      seed({ SEED_ADMIN_SUBJECT: 'acct:boot-rollback', SEED_ADMIN_PASSWORD: 'Rollback-Str0ng-Pw1', SEED_SYSTEM_ADMIN: '1', SEED_ROLES: 'reader', SEED_ADMIN_EQUIPMENT: 'press01' })
    } catch (error) {
      failedSeed = String(error.stdout ?? '') + String(error.stderr ?? '')
    }
    const rollbackProbe = await probe.query(
      `SELECT
         (SELECT count(*)::int FROM business_principal WHERE subject='acct:boot-rollback') AS principals,
         (SELECT count(*)::int FROM business_role_grant WHERE "subject"='acct:boot-rollback') AS grants,
         (SELECT count(*)::int FROM business_password_credential WHERE subject='acct:boot-rollback') AS credentials,
         (SELECT count(*)::int FROM config_audit WHERE target_id='acct:boot-rollback') AS audits`,
    )
    const r = rollbackProbe.rows[0]
    check(
      'A13',
      Number(r.principals) === 0 && Number(r.grants) === 0 && Number(r.credentials) === 0 && Number(r.audits) === 0 && failedSeed.length > 0,
      `注入审计失败 → 脚本失败=${failedSeed.length > 0}；残留 principal=${r.principals}、grant=${r.grants}、凭据=${r.credentials}、审计=${r.audits}（应全为 0）`,
    )
  } finally {
    await probe.query('DROP TRIGGER IF EXISTS p014_fail_seed_audit ON config_audit')
    await probe.query('DROP FUNCTION IF EXISTS p014_fail_seed_audit()')
  }

  // ---- A14：首次创建但**不给密码** → 明确报告"尚不可登录"，且真实登录 401 ----
  const noPasswordOut = seed({ SEED_ADMIN_SUBJECT: 'acct:boot-nopw', SEED_SYSTEM_ADMIN: '1', SEED_ROLES: '' })
  const noPwCred = await probe.query("SELECT count(*)::int AS c FROM business_password_credential WHERE subject='acct:boot-nopw'")
  // 每次成功初始化写 **1 条** admin.bootstrap 审计（不是每个授权各写一条）：此处共运行 2 次 → 2 条
  const auditCount = await probe.query("SELECT count(*)::int AS c FROM config_audit WHERE operation='admin.bootstrap' AND target_id='acct:boot-admin'")
  const grantCount = await probe.query("SELECT count(*)::int AS c FROM business_role_grant WHERE \"subject\"='acct:boot-admin' AND revoked_at_ms IS NULL")
  check(
    'A14',
    /尚不可登录/.test(noPasswordOut) &&
      Number(noPwCred.rows[0].c) === 0 &&
      Number(auditCount.rows[0].c) === 2 &&
      Number(grantCount.rows[0].c) === 2,
    `无口令创建提示=${/尚不可登录/.test(noPasswordOut)}；凭据行=${noPwCred.rows[0].c}；` +
      `两次成功初始化 → admin.bootstrap 审计=${auditCount.rows[0].c} 条（每次 1 条）；该账号实际授权=${grantCount.rows[0].c} 条（重复执行未新增）`,
  )

  // ---- 启动 API（同一库）+ UI ----
  api = spawn(process.execPath, ['--import', 'tsx', 'server/src/api/index.ts'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      DATABASE_URL: dsn(DB),
      PORT: String(API_PORT),
      HOST: '127.0.0.1',
      PLANT_CONFIG: 'server/config/plant.poc.json',
      // 服务端读取 FORGEPULSE_COOKIE_AUTH/SECURE（FP_* 是启动脚本的变量名，不参与服务端判定）
      FORGEPULSE_COOKIE_AUTH: '1',
      FORGEPULSE_COOKIE_SECURE: '0',
      FP_COOKIE_AUTH: '1',
      FP_COOKIE_SECURE: '0',
      FORGEPULSE_ALLOWED_ORIGINS: `${ORIGIN},http://localhost:${UI_PORT}`,
    },
    stdio: ['ignore', openSync('/tmp/p014-boot-api.log', 'w'), openSync('/tmp/p014-boot-api.log', 'a')],
  })
  await waitFor(async () => {
    try {
      return (await fetch(`${API}/api/v1/health`)).ok
    } catch {
      return false
    }
  }, 'API 就绪')
  // 备份真实运行时配置：本脚本只借用 dist 做临时预览，结束后必须恢复，不能把临时端口留在产物里
  restoreRuntime = backupRuntimeFile()
  writeFileSync('dist/fp-runtime.json', JSON.stringify({ apiBase: API }, null, 2))
  ui = spawn('npx', ['vite', 'preview', '--port', String(UI_PORT), '--strictPort', '--host', '127.0.0.1'], {
    cwd: process.cwd(),
    env: { ...process.env, VITE_API_BASE: API },
    stdio: 'ignore',
  })
  await waitFor(async () => {
    try {
      return (await fetch(ORIGIN)).ok
    } catch {
      return false
    }
  }, 'UI 就绪')

  const login = async (subject, password) => {
    const res = await fetch(`${API}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN, 'x-forgepulse-csrf': '1' },
      body: JSON.stringify({ subject, password }),
    })
    const cookie = ((res.headers.getSetCookie?.()[0] ?? res.headers.get('set-cookie') ?? '')).split(';')[0]
    await res.text()
    return { status: res.status, cookie }
  }
  const call = async (path, cookie, method = 'GET', body) => {
    const res = await fetch(`${API}${path}`, {
      method,
      headers: {
        cookie,
        origin: ORIGIN,
        'x-forgepulse-csrf': '1',
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
    const text = await res.text()
    return { status: res.status, text }
  }

  const adminLogin = await login('acct:boot-admin', adminPw)
  check('A1b', adminLogin.status === 200, `管理员真实登录=${adminLogin.status}`)

  // ---- A3/A4/A5：Chromium 管理页面 ----
  const browser = await chromium.launch()
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  const page = await ctx.newPage()
  await page.goto(`${ORIGIN}/#/login`)
  await page.waitForSelector('[data-testid=login-subject]')
  await page.fill('[data-testid=login-subject]', 'acct:boot-admin')
  await page.fill('[data-testid=login-password]', adminPw)
  await page.click('[data-testid=login-submit]')
  await page.waitForFunction(() => !location.hash.includes('/login'), { timeout: 25_000 })
  await page.locator('nav a', { hasText: '系统管理' }).first().click({ timeout: 15_000 })
  await page.waitForSelector('[data-testid=admin-users]', { timeout: 20_000 })
  await page.screenshot({ path: `${SHOTS}/bootstrap-admin-workspace.png`, fullPage: false })
  check('A3', true, '管理员登录后进入「系统管理」并渲染用户面板（截图 bootstrap-admin-workspace.png）')

  await page.locator('[data-testid=admin-create-form] input').nth(0).fill('acct:boot-user')
  await page.locator('[data-testid=admin-create-form] button').click()
  await page.waitForSelector('[data-testid="admin-user-row-acct:boot-user"]', { timeout: 20_000 })
  await page.locator('[data-testid=admin-reset-form] input').nth(0).fill('acct:boot-user')
  await page.locator('[data-testid=admin-reset-form] input[type=password]').fill(userPw)
  await page.locator('[data-testid=admin-reset-form] button').click()
  await page.waitForTimeout(800)
  await page.screenshot({ path: `${SHOTS}/bootstrap-user-created.png`, fullPage: false })
  check('A4', true, '页面创建 acct:boot-user 并设置初始口令（截图 bootstrap-user-created.png）')

  const userLogin = await login('acct:boot-user', userPw)
  check('A5', userLogin.status === 200, `新用户使用页面设置的口令真实登录=${userLogin.status}`)

  // ---- A6/A7：授予 reader@press01 ----
  const beforeGrant = await call('/api/v1/business/equipment/press01/facts?from=0&to=1', userLogin.cookie)
  const grant = await call('/api/v1/admin/users/acct:boot-user/grants', adminLogin.cookie, 'POST', {
    role: 'reader',
    scopeKind: 'EQUIPMENT',
    scopeId: 'press01',
    grantId: 'boot-reader-press01',
  })
  const to = Date.now()
  const afterGrant = await call(`/api/v1/business/equipment/press01/facts?from=${to - 3600000}&to=${to}`, userLogin.cookie)
  const other = await call(`/api/v1/business/equipment/press02/facts?from=${to - 3600000}&to=${to}`, userLogin.cookie)
  check(
    'A6',
    grant.status === 201 && afterGrant.status === 200,
    `授权=${grant.status}；授权前 press01=${beforeGrant.status}（无权限）；授权后 press01=${afterGrant.status}`,
  )
  // 越权响应可以提到被拒的设备名（那是指令，不是数据）；不得包含任何业务行/事实载荷/摘要
  const leaked = /"rows"|"facts"|"payload_json"|[0-9a-f]{64}/.test(other.text)
  check('A7', other.status === 403 && !leaked, `未授权 press02=${other.status}；响应含业务数据=${leaked}（body=${other.text.slice(0, 100)}）`)

  // ---- A8：撤销后立即失效 ----
  const revoke = await call('/api/v1/admin/users/acct:boot-user/grants/boot-reader-press01/revoke', adminLogin.cookie, 'POST')
  const afterRevoke = await call(`/api/v1/business/equipment/press01/facts?from=${to - 3600000}&to=${to}`, userLogin.cookie)
  check('A8', revoke.status === 200 && afterRevoke.status === 403, `撤销=${revoke.status}；撤销后 press01=${afterRevoke.status}`)

  // ---- A10/A11：非管理员 + 管理角色委派 ----
  const nonAdmin = await call('/api/v1/admin/users', userLogin.cookie)
  const delegate = await call('/api/v1/admin/users/acct:boot-user/grants', adminLogin.cookie, 'POST', {
    role: 'admin', scopeKind: 'PLANT', scopeId: 'PLANT',
  })
  check('A10', nonAdmin.status === 403, `普通用户访问管理 API=${nonAdmin.status}`)
  check('A11', delegate.status === 403 && /ADMIN_GRANT_RESERVED/.test(delegate.text), `API 委派 admin=${delegate.status} ${/ADMIN_GRANT_RESERVED/.test(delegate.text) ? 'ADMIN_GRANT_RESERVED' : ''}`)

  // ---- A12：审计可追溯、无敏感字段 ----
  const audit = await call('/api/v1/admin/audit?limit=50', adminLogin.cookie)
  const auditBody = JSON.parse(audit.text)
  const ops = (auditBody.data?.rows ?? []).map((r) => r.operation)
  const serialized = JSON.stringify(auditBody).toLowerCase()
  const leaks = [adminPw.toLowerCase(), userPw.toLowerCase(), 'salt', '"password"', 'token_digest'].filter((n) => serialized.includes(n))
  check(
    'A12',
    audit.status === 200 &&
      ['admin.user.create', 'admin.user.reset_password', 'admin.grant.create', 'admin.grant.revoke', 'admin.bootstrap'].every((op) => ops.includes(op)) &&
      leaks.length === 0,
    `审计 ${auditBody.data?.total} 条，操作类型含 create/reset/grant/revoke/bootstrap=${['admin.user.create', 'admin.user.reset_password', 'admin.grant.create', 'admin.grant.revoke', 'admin.bootstrap'].every((op) => ops.includes(op))}；敏感字段=${leaks.join(',') || '无'}`,
  )

  // ---- A9：停用后旧会话失效 ----
  const sessionBefore = await call('/api/v1/auth/session', userLogin.cookie)
  const disable = await call('/api/v1/admin/users/acct:boot-user/disable', adminLogin.cookie, 'POST')
  const sessionAfter = await call('/api/v1/auth/session', userLogin.cookie)
  check('A9', sessionBefore.status === 200 && disable.status === 200 && sessionAfter.status === 401, `停用前会话=${sessionBefore.status}、停用=${disable.status}、停用后旧会话=${sessionAfter.status}`)

  await browser.close()
  await probe.end()
} catch (error) {
  check('A0', false, String(error).slice(0, 300))
} finally {
  if (restoreRuntime) restoreRuntime()
  if (api) api.kill('SIGTERM')
  if (ui) ui.kill('SIGTERM')
  try {
    adminSql(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`)
    const leftover = adminSql("SELECT count(*) FROM pg_database WHERE datname LIKE 'forgepulse_p014_boot_%'").trim()
    check('C1', leftover === '0', `验证库已清理（残留=${leftover || '?'}）`)
  } catch (error) {
    check('C1', false, `清理失败：${String(error).slice(0, 160)}`)
  }
}

const failed = results.filter((r) => !r.ok)
writeFileSync(results_file, JSON.stringify(results, null, 2))
console.log(`\n=== P014 端到端 ${results.length - failed.length}/${results.length} PASS ===`)
process.exit(failed.length === 0 ? 0 : 1)
