#!/usr/bin/env node
/**
 * ForgePulse 部署验收（真实 HTTPS → Nginx → API → PostgreSQL）
 *
 * 用法：node deploy/scripts/verify-deploy.mjs
 * 前置：deploy/.env 已配置；docker compose up 完成；已执行 seed-admin.ts
 * 环境：VERIFY_HTTPS_PORT（默认 8443）、VERIFY_SUBJECT / VERIFY_PASSWORD / VERIFY_LOW_SUBJECT / VERIFY_LOW_PASSWORD
 */
import https from 'node:https'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const DIR = join(dirname(fileURLToPath(import.meta.url)), '..')
const env = Object.fromEntries(
  readFileSync(join(DIR, '.env'), 'utf8').split('\n').filter((l) => l.includes('=') && !l.trim().startsWith('#')).map((l) => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim()]),
)
const PORT = process.env.VERIFY_HTTPS_PORT ?? env.HTTPS_PORT ?? '8443'
const ORIGIN = env.PUBLIC_ORIGIN ?? `https://localhost:${PORT}`
const BASE = `https://localhost:${PORT}`
const SUBJECT = process.env.VERIFY_SUBJECT ?? 'acct:admin'
const PASSWORD = process.env.VERIFY_PASSWORD ?? ''
const LOW_SUBJECT = process.env.VERIFY_LOW_SUBJECT ?? 'acct:low'
const LOW_PASSWORD = process.env.VERIFY_LOW_PASSWORD ?? ''

const results = []
const seen = new Set()
/** 每个测试 ID 只允许一条最终记录（PASS / FAIL / NOT VERIFIED 三态互斥） */
function record(id, name, status, detail) {
  if (seen.has(id)) throw new Error(`重复记账：${id} 已存在最终记录`)
  seen.add(id)
  results.push({ id, name, status, detail })
  console.log(`${status} | ${id} | ${name} | ${detail}`.slice(0, 320))
}
async function scenario(id, name, fn) {
  try { record(id, name, 'PASS', await fn()) } catch (err) { record(id, name, 'FAIL', String(err?.message ?? err).slice(0, 400)) }
}
/** 未执行/证据不足：显式 NOT VERIFIED，不计入 PASS */
function notVerified(id, name, detail) {
  record(id, name, 'NOT VERIFIED', detail)
}

/* ---------------- 破坏性环境安全门 ---------------- */
// 本脚本会撤销会话、写入事实、停库、重启 API —— 只允许在显式授权的隔离验收环境执行
if (process.env.FORGEPULSE_DEPLOY_VERIFY_CONFIRM !== 'isolated-test') {
  console.error('[verify-deploy] 拒绝执行：这是**破坏性**验收脚本（撤销会话/写事实/停库/重启）。')
  console.error('[verify-deploy] 如确认在隔离测试环境，请设置 FORGEPULSE_DEPLOY_VERIFY_CONFIRM=isolated-test')
  process.exit(3)
}
const DISPOSABLE = process.env.FORGEPULSE_DEPLOY_VERIFY_DISPOSABLE === '1'
if (!DISPOSABLE) {
  console.error('[verify-deploy] 拒绝执行：必须声明 FORGEPULSE_DEPLOY_VERIFY_DISPOSABLE=1（确认该部署库可丢弃/可重置）')
  process.exit(3)
}

/** 直连 HTTPS（本地自签名证书，仅验证用） */
function rawHttps(method, path, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      { host: 'localhost', port: Number(PORT), path, method, rejectUnauthorized: false, headers },
      (res) => {
        let text = ''
        res.on('data', (c) => (text += String(c)))
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }))
      },
    )
    req.on('error', reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}
const json = (text) => { try { return JSON.parse(text) } catch { return {} } }
const cookies = new Map()
function cookieHeader() { return [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ') }
function absorb(res) {
  const raw = res.headers['set-cookie'] ?? []
  for (const line of raw) {
    const [pair] = line.split(';')
    const i = pair.indexOf('=')
    if (i > 0) cookies.set(pair.slice(0, i), pair.slice(i + 1))
  }
}
async function api(method, path, { body, origin = ORIGIN, csrf = true } = {}) {
  const headers = { 'content-type': 'application/json' }
  const c = cookieHeader()
  if (c.length > 0) headers.cookie = c
  if (origin) headers.origin = origin
  if (csrf && method !== 'GET') headers['x-forgepulse-csrf'] = '1'
  const res = await rawHttps(method, path, { headers, body: body === undefined ? undefined : JSON.stringify(body) })
  absorb(res)
  return { ...res, json: json(res.text) }
}
const compose = (args, opts = {}) => execFileSync('docker', ['compose', '--env-file', join(DIR, '.env'), ...args], { cwd: DIR, encoding: 'utf8', ...opts })
let dbContainer = ''
const dbCid = () => {
  if (dbContainer.length === 0) {
    // 该环境的 compose(v1) 会忽略服务过滤，改用 label 精确选择 db 容器
    // 项目名：显式 env → compose 配置 → 部署目录名（compose v1 默认）。绝不从任意容器反推。
    let project = process.env.COMPOSE_PROJECT_NAME ?? env.COMPOSE_PROJECT_NAME ?? ''
    if (!project) {
      try {
        const cfg = compose(['config', '--format', 'json'])
        project = JSON.parse(cfg).name ?? ''
      } catch { project = '' }
    }
    if (!project) project = basename(DIR)
    dbContainer = execFileSync('docker', [
      'ps', '--filter', `label=com.docker.compose.project=${project}`,
      '--filter', 'label=com.docker.compose.service=db', '-q',
    ], { cwd: DIR, encoding: 'utf8' }).trim().split('\n')[0]
  }
  return dbContainer
}
const pgQuery = (sql, db = env.POSTGRES_DB) => {
  try {
    return execFileSync('docker', ['exec', dbCid(), 'psql', '-U', env.POSTGRES_USER, '-d', db, '-tAc', sql], { encoding: 'utf8' }).trim()
  } catch (err) {
    dbContainer = '' // 容器可能已重建，刷新后重试一次
    return execFileSync('docker', ['exec', dbCid(), 'psql', '-U', env.POSTGRES_USER, '-d', db, '-tAc', sql], { encoding: 'utf8' }).trim()
  }
}

/** 等待 API 通过 HTTPS 健康（用于停机/重启后） */
async function waitApiReady(label, timeoutMs = 120_000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    try {
      const res = await rawHttps('GET', '/api/v1/health')
      if (res.status === 200) return
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 2000))
  }
  throw new Error(`等待 API 就绪超时：${label}`)
}

/* ---------------- 1. HTTPS 与登录 ---------------- */
await scenario('D1', 'HTTPS 健康检查（Nginx → API）', async () => {
  const res = await rawHttps('GET', '/api/v1/health')
  if (res.status !== 200) throw new Error(`HTTP ${res.status}`)
  return `GET https://localhost:${PORT}/api/v1/health → 200`
})

await scenario('D2', 'HTTPS 页面可访问（静态前端）', async () => {
  const res = await rawHttps('GET', '/')
  if (res.status !== 200) throw new Error(`HTTP ${res.status}`)
  if (!/<div id="root"/.test(res.text)) throw new Error('返回内容不是应用入口')
  return 'index.html 200，含 #root 挂载点'
})

await scenario('D3', 'HTTPS 登录并检查 Cookie 安全属性', async () => {
  if (PASSWORD.length === 0) throw new Error('未提供 VERIFY_PASSWORD')
  const res = await api('POST', '/api/v1/auth/login', { body: { subject: SUBJECT, password: PASSWORD } })
  if (res.status !== 200) throw new Error(`登录失败 ${res.status} ${res.text.slice(0, 160)}`)
  const raw = String((res.headers['set-cookie'] ?? []).join(';'))
  for (const attr of ['HttpOnly', 'SameSite=Strict', 'Secure', 'Path=/']) {
    if (!raw.includes(attr)) throw new Error(`Set-Cookie 缺少 ${attr}`)
  }
  if (/forgepulse_session=[^;]{20,}/.test(res.text)) throw new Error('响应体泄露会话 token')
  return '登录 200；Cookie 含 HttpOnly/Secure/SameSite=Strict/Path=/；响应体无 token'
})

await scenario('D4', 'Cookie 会话可读业务接口（真实 PG）', async () => {
  const res = await api('GET', '/api/v1/config/versions?at=' + Date.now())
  if (res.status !== 200) throw new Error(`业务查询 ${res.status} ${res.text.slice(0, 200)}`)
  return `GET /api/v1/config/versions → 200（数据库版本行数 ${pgQuery('SELECT count(*) FROM config_version')}）`
})

await scenario('D5', '未授权设备 → 403（保持会话）', async () => {
  if (LOW_PASSWORD.length === 0) throw new Error('未提供 VERIFY_LOW_PASSWORD（低权限账号）')
  const saved = new Map(cookies)
  cookies.clear()
  const login = await api('POST', '/api/v1/auth/login', { body: { subject: LOW_SUBJECT, password: LOW_PASSWORD } })
  if (login.status !== 200) throw new Error(`低权限登录失败 ${login.status}`)
  const forbidden = await api('GET', `/api/v1/business/equipment/${env.SEED_EQUIPMENT ?? 'press01'}/facts?from=${Date.now() - 3600000}&to=${Date.now()}&at=${Date.now()}`)
  const session = await api('GET', '/api/v1/auth/session')
  cookies.clear(); for (const [k, v] of saved) cookies.set(k, v)
  if (forbidden.status !== 403) throw new Error(`期望 403，实际 ${forbidden.status}`)
  if (session.status !== 200) throw new Error(`403 后会话失效（${session.status}）`)
  return '未授权业务查询 403，且 /auth/session 仍 200'
})

await scenario('D6', '撤销会话 → 401（不再可用）', async () => {
  const subject = SUBJECT.replace(/'/g, "''")
  pgQuery(`UPDATE business_session SET revoked_at_ms = ${Date.now()} WHERE subject = '${subject}' AND revoked_at_ms IS NULL`)
  const res = await api('GET', '/api/v1/config/versions?at=' + Date.now())
  if (res.status !== 401) throw new Error(`期望 401，实际 ${res.status}`)
  return '撤销后业务请求 401'
})

await scenario('D7', '通过部署 API 写入业务事实并落到 PostgreSQL', async () => {
  // 重新登录（D6 已撤销会话）
  const login = await api('POST', '/api/v1/auth/login', { body: { subject: SUBJECT, password: PASSWORD } })
  if (login.status !== 200) throw new Error(`重新登录失败 ${login.status}`)
  const now = Date.now()
  const submit = await api('POST', '/api/v1/business/facts', { body: {
    kind: 'quality.count', equipmentId: env.SEED_EQUIPMENT ?? 'press01',
    effectiveFrom: now - 3_600_000, effectiveTo: now, payload: { good: 100, scrap: 5, rework: 5, total: 110 },
    reason: '部署验收：写入事实', source: 'MANUAL', at: now } })
  if (submit.status !== 201) throw new Error(`事实提交失败 ${submit.status} ${submit.text.slice(0, 160)}`)
  const factId = String(submit.json.data?.factId ?? '')
  await new Promise((r) => setTimeout(r, 500))
  const row = pgQuery(`SELECT status || '|' || recorded_by FROM business_fact WHERE fact_id = '${factId}'`)
  if (!row.includes('DRAFT')) throw new Error(`DB 未落库 DRAFT：${row || '(空)'}`)
  const counts = {
    facts: pgQuery('SELECT count(*) FROM business_fact'),
    audits: pgQuery('SELECT count(*) FROM config_audit'),
  }
  return `API 提交事实 ${factId.slice(-8)} → DB ${row}；business_fact=${counts.facts}、config_audit=${counts.audits}`
})

{
  const oee = Number(pgQuery("SELECT count(*) FROM metric_evaluation WHERE metric_key = 'oee'") || '0')
  if (oee === 0) {
    notVerified('D7b', 'OEE READY / ORIGINAL Replay（部署库）',
      '部署库为新库，未重复编排 OEE 链；替代证据：verify:p012.s24 在真实 PostgreSQL 上验证 READY + ORIGINAL Replay（REPRODUCED、原评价不变）')
  } else {
    record('D7b', 'OEE READY / ORIGINAL Replay（部署库）', 'PASS', `部署库已有 OEE 评价 ${oee} 条（恢复对比见 D10）`)
  }
}

/* ---------------- 2. 数据库故障与不静默回退 ---------------- */
await scenario('D8', '数据库不可用 → 明确失败（不回退 SQLite）', async () => {
  compose(['stop', 'db'])
  try {
    await new Promise((r) => setTimeout(r, 4000))
    const res = await rawHttps('GET', '/api/v1/health')
    const text = res.text ?? ''
    if (res.status === 200 && /"status"\s*:\s*"ok"/.test(text)) throw new Error('数据库停机后仍报告健康（疑似静默回退）')
    // 不得出现"回退到 SQLite 运行"的迹象（node 的 ExperimentalWarning 与本判断无关）
    const log = compose(['logs', '--tail', '80', 'api'])
    if (/fallback.*sqlite|回退.*sqlite|switching to sqlite/i.test(log)) throw new Error('日志出现 SQLite 回退迹象')
    return `db 停机后 /health → HTTP ${res.status}（未报告 ok）`
  } finally {
    compose(['start', 'db'])
    dbContainer = ''
    for (let i = 0; i < 40; i += 1) {
      try { if (pgQuery('SELECT 1') === '1') break } catch { dbContainer = '' }
      await new Promise((r) => setTimeout(r, 2000))
    }
    // API 在数据库回归后可能自愈或需要重启：确保后续用例看到健康状态
    try { await waitApiReady('db 恢复后') } catch { compose(['restart', 'api']); await waitApiReady('db 恢复后(restart)') }
  }
})

/* ---------------- 3. 重启恢复 ---------------- */
await scenario('D9', 'API 重启后已提交事实与配置仍在（不丢数据）', async () => {
  const before = { facts: pgQuery('SELECT count(*) FROM business_fact'), versions: pgQuery('SELECT count(*) FROM config_version') }
  compose(['restart', 'api'])
  await waitApiReady('API 重启后')
  const after = { facts: pgQuery('SELECT count(*) FROM business_fact'), versions: pgQuery('SELECT count(*) FROM config_version') }
  if (before.facts !== after.facts || before.versions !== after.versions) throw new Error(`数据变化：${JSON.stringify({ before, after })}`)
  return `重启前后 fact=${after.facts}、config_version=${after.versions} 不变`
})

/* ---------------- 4. 备份/恢复 ---------------- */
await scenario('D10', '备份 → 独立库恢复 → 指纹级一致（事实/配置/审计/身份会话/评价）', async () => {
  const out = execFileSync('bash', [join(DIR, 'scripts', 'backup.sh')], { encoding: 'utf8' })
  const file = /完成：(.*?)（/.exec(out)?.[1]?.trim() ?? ''
  if (!file) throw new Error(`备份未产出文件：${out.slice(0, 200)}`)
  execFileSync('bash', [join(DIR, 'scripts', 'restore.sh'), file, `${env.POSTGRES_DB}_restore_test`], {
    encoding: 'utf8', env: { ...process.env, FORGEPULSE_RESTORE_CONFIRM: 'isolated-test' },
  })
  const TARGET = `${env.POSTGRES_DB}_restore_test`
  const q = (sql) => pgQuery(sql, TARGET)
  // 指纹：行数 + 关键身份/摘要的确定性聚合（不依赖随机 ID 排序）
  const fingerprints = {
    facts: "SELECT count(*) || '/' || coalesce(sum(hashtext(fact_id || ':' || coalesce(content_digest,''))),0) FROM business_fact",
    config_versions: "SELECT count(*) || '/' || coalesce(sum(hashtext(config_version_id || ':' || coalesce(content_digest,''))),0) FROM config_version",
    audits: "SELECT count(*) || '/' || coalesce(sum(hashtext(audit_id)),0) FROM config_audit",
    principals: "SELECT count(*) || '/' || coalesce(sum(hashtext(subject || ':' || status)),0) FROM business_principal",
    grants: "SELECT count(*) || '/' || coalesce(sum(hashtext(grant_id)),0) FROM business_role_grant",
    sessions: "SELECT count(*) || '/' || coalesce(sum(hashtext(token_digest)),0) FROM business_session",
    evaluations: "SELECT count(*) || '/' || coalesce(sum(hashtext(evaluation_id || ':' || coalesce(result_digest,'') || ':' || readiness)),0) FROM metric_evaluation",
  }
  const mismatches = []
  const detail = []
  for (const [name, sql] of Object.entries(fingerprints)) {
    const live = pgQuery(sql)
    const restored = q(sql)
    detail.push(`${name}=${restored}`)
    if (live !== restored) mismatches.push(`${name}(live=${live} restored=${restored})`)
  }
  if (mismatches.length > 0) throw new Error(`恢复指纹不一致：${mismatches.join('；')}`)
  const evalRows = Number((q("SELECT count(*) FROM metric_evaluation WHERE metric_key = 'oee'") || '0'))
  if (evalRows === 0) {
    notVerified('D10b', '恢复库具备 OEE 历史查询 / ORIGINAL Replay 数据',
      '部署库无 OEE 评价行，无法在恢复库验证 Replay；替代证据：verify:p012.s24（PG）已覆盖 Replay 只读且原评价不变')
  } else {
    record('D10b', '恢复库具备 OEE 历史查询 / ORIGINAL Replay 数据', 'PASS', `恢复库 OEE 评价 ${evalRows} 条，evaluation_id/readiness/result_digest 指纹一致`)
  }
  return `恢复库 ${TARGET} 指纹一致：${detail.join('、')}`
})

const pass = results.filter((r) => r.status === 'PASS')
const fail = results.filter((r) => r.status === 'FAIL')
const nv = results.filter((r) => r.status === 'NOT VERIFIED')
console.log('='.repeat(80))
console.log(`ForgePulse 部署验收：PASS ${pass.length} / FAIL ${fail.length} / NOT VERIFIED ${nv.length}（共 ${results.length} 项，${ORIGIN}）`)
for (const r of nv) console.log(`  NOT VERIFIED | ${r.id} | ${r.detail}`)
if (fail.length > 0) process.exit(1)
