#!/usr/bin/env node
/**
 * Copilot 完整执行链验证（受控模型替身 + 真实 Gateway + 真实 PostgreSQL）
 *
 * 隔离纪律（P012 最终验收收口）：
 *  1. 在**独立验证库**中运行：脚本自己从源库 `pg_dump` 出结构+数据并 `pg_restore` 到
 *     `forgepulse_p012_copilotverify_<nonce>`。源库只读，绝不修改其授权记录。
 *  2. 执行前校验**实际连接身份**：current_database / current_user / inet_server_addr 与目标一致，
 *     并写入随机 nonce 标记表；再用"仅存在于验证库的测试主体"完成 API 登录，
 *     以功能证据证明 API 确实连到验证库（不只靠环境变量或库名正则）。
 *  3. 撤权只针对**本次创建的 grant_id**（精确 where），不批量清空历史 revoked_at_ms。
 *  4. 竞态使用**确定性同步点**：替身收到计划请求后挂起等待释放，测试在此期间撤权，再释放执行。
 *  5. 无论成功/失败/中断：finally 清理测试主体（principal/credential/password/grant）、
 *     标记表与验证库；清理失败 → 非零退出并打印诊断。
 *
 * 覆盖：
 *  C0 隔离证明（连接身份 + 标记 + 仅验证库存在的测试主体可登录）
 *  C0b 源库未被改写（facts/eval/audit/授权 快照前后一致）
 *  C1 权限化能力发现 · C2 与正式能力 API 一致 · C3 未注册能力 · C4 未知字段 · C5 类型错误
 *  C6 重复调用 · C7 作用域外设备 · C8 作用域过滤 · C8b 跨设备拒绝 · C9 未登录
 *  C10 模型失败 · C11 审计可追溯 · C12 只读边界 · C13 撤权后不可发现
 *  C14 数据不足如实返回 · C15 审计无密钥 · C16–C20 计划结构非法
 *  C21 结果驱动回答 · C22 计划拒绝审计 · C23 执行前撤权（确定性同步点）
 *
 * 用法：
 *   ACCEPT_CONFIRM=isolated-test COPILOT_SOURCE_DB_URL=postgres://…/forgepulse_p012_chain_4 \
 *   node scripts/verify-copilot-chain.mjs
 */
import { execFile, spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { setTimeout as sleep } from 'node:timers/promises'

const CONFIRM = process.env.ACCEPT_CONFIRM
if (CONFIRM !== 'isolated-test') {
  console.error('拒绝执行：需要 ACCEPT_CONFIRM=isolated-test（隔离环境显式确认）')
  process.exit(2)
}
const SOURCE_URL = process.env.COPILOT_SOURCE_DB_URL ?? 'postgres://postgres:postgres@localhost:5433/forgepulse_p012_chain_4'
const SOURCE_DB = SOURCE_URL.split('/').pop()
if (!/^forgepulse_p012_(accept|chain)(_\d+)?$/.test(SOURCE_DB)) {
  console.error(`拒绝执行：源库必须是验收库 forgepulse_p012_(accept|chain)*，当前 ${SOURCE_DB}`)
  process.exit(2)
}
const NONCE = `${process.pid}${Date.now().toString(36)}`
const VERIFY_DB = `forgepulse_p012_copilotverify_${NONCE}`
const PG_HOST = process.env.COPILOT_PG_HOST ?? 'localhost'
const PG_PORT = process.env.COPILOT_PG_PORT ?? '5433'
const PG_USER = process.env.COPILOT_PG_USER ?? 'postgres'
const PG_PASSWORD = process.env.COPILOT_PG_PASSWORD ?? 'postgres'
const VERIFY_URL = `postgres://${PG_USER}:${PG_PASSWORD}@${PG_HOST}:${PG_PORT}/${VERIFY_DB}`
const API_PORT = Number(process.env.COPILOT_API_PORT ?? 8106)
const ORIGIN = process.env.COPILOT_ORIGIN ?? 'http://127.0.0.1:5279'
const API = `http://127.0.0.1:${API_PORT}`
const STUB_PORT = Number(process.env.COPILOT_STUB_PORT ?? 8199)
const ACCEPT_SUBJECT = process.env.ACCEPT_SUBJECT ?? 'acct:confirmer'
// 凭据只从环境读取（不在代码/文档中保存任何口令）
const ACCEPT_PASSWORD = process.env.ACCEPT_PASSWORD ?? ''
const TEST_SUBJECT = `acct:copilot-verify-${NONCE}`
const TEST_PASSWORD = `Copilot-Verify-${NONCE}-Str0ng`
const TEST_GRANT_ID = `copilot-verify-${NONCE}-press01`

const results = []
const record = (id, name, ok, detail) => {
  results.push({ id, name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${id} ${name}${detail ? ` — ${detail}` : ''}`)
}

/* ---------------- psql 辅助 ---------------- */
const psql = (sql, db = VERIFY_DB) =>
  new Promise((resolve) => {
    execFile(
      'docker',
      ['exec', 'postgres', 'psql', '-U', PG_USER, '-d', db, '-t', '-A', '-c', sql],
      (err, stdout, stderr) => resolve(err ? `ERR:${(stderr || err.message).slice(0, 200)}` : String(stdout).trim()),
    )
  })
const admin = (sql) =>
  new Promise((resolve) => {
    execFile('docker', ['exec', 'postgres', 'psql', '-U', PG_USER, '-d', 'postgres', '-t', '-A', '-c', sql], (err, stdout, stderr) =>
      resolve(err ? `ERR:${(stderr || err.message).slice(0, 200)}` : String(stdout).trim()),
    )
  })
const snapshot = async (db) =>
  psql(
    "select (select count(*) from business_fact)||'|'||(select count(*) from metric_evaluation)||'|'||(select count(*) from config_audit)||'|'||(select count(*) from business_role_grant where revoked_at_ms is null)||'|'||(select count(*) from business_principal)",
    db,
  )

/* ---------------- 受控模型替身（含确定性同步点） ---------------- */
let stubPlan = { explanation: '', toolCalls: [] }
let stubMode = 'ok' // ok | http500
let stubRaw = null
let holdMode = false
let heldResponse = null
let planRequested = false
const stub = createServer((req, res) => {
  let body = ''
  req.on('data', (chunk) => (body += chunk))
  req.on('end', () => {
    if (req.url === '/__plan' && req.method === 'POST') {
      const parsed = JSON.parse(body || '{}')
      if (parsed.plan !== undefined) stubPlan = parsed.plan
      if (parsed.mode) stubMode = parsed.mode
      if (parsed.raw !== undefined) stubRaw = parsed.raw
      if (parsed.hold !== undefined) holdMode = Boolean(parsed.hold)
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}')
      return
    }
    if (req.url === '/__status') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ planRequested }))
      return
    }
    if (req.url === '/__release') {
      planRequested = false
      if (heldResponse) {
        const send = heldResponse
        heldResponse = null
        send()
      }
      res.writeHead(200).end('{"released":true}')
      return
    }
    if (req.url?.endsWith('/chat/completions')) {
      planRequested = true
      if (stubMode === 'http500') {
        planRequested = false
        res.writeHead(500, { 'content-type': 'application/json' }).end('{"error":"stub failure"}')
        return
      }
      const content = stubRaw !== null ? String(stubRaw) : JSON.stringify(stubPlan)
      const send = () => {
        planRequested = false
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { content } }] }))
      }
      if (holdMode) heldResponse = send
      else send()
      return
    }
    res.writeHead(404).end('{}')
  })
})
await new Promise((resolve) => stub.listen(STUB_PORT, '127.0.0.1', resolve))
const setStub = async (patch) => {
  await fetch(`http://127.0.0.1:${STUB_PORT}/__plan`, { method: 'POST', body: JSON.stringify(patch) })
}
const stubStatus = async () => (await (await fetch(`http://127.0.0.1:${STUB_PORT}/__status`)).json())
const stubRelease = async () => fetch(`http://127.0.0.1:${STUB_PORT}/__release`, { method: 'POST' })

/* ---------------- 独立验证库：从源库克隆（源库只读） ---------------- */
let api = null
let createdDb = false
let testSubjectCreated = false
const logs = []

async function provisionVerifyDb() {
  const existing = await admin(`select count(*) from pg_database where datname='${VERIFY_DB}'`)
  if (String(existing).trim() !== '0') throw new Error(`验证库已存在（非本次创建）：${VERIFY_DB}`)
  const dumpPath = `/tmp/${VERIFY_DB}.dump`
  const dump = await new Promise((resolve) => {
    execFile('docker', ['exec', 'postgres', 'pg_dump', '-U', PG_USER, '-Fc', '-d', SOURCE_DB, '-f', dumpPath], (err, _out, stderr) =>
      resolve(err ? `ERR:${(stderr || err.message).slice(0, 200)}` : 'ok'),
    )
  })
  if (dump !== 'ok') throw new Error(`pg_dump 失败：${dump}`)
  const create = await admin(`CREATE DATABASE ${VERIFY_DB}`)
  if (create.startsWith('ERR')) throw new Error(`创建验证库失败：${create}`)
  createdDb = true
  const restore = await new Promise((resolve) => {
    execFile('docker', ['exec', 'postgres', 'pg_restore', '-U', PG_USER, '-d', VERIFY_DB, '--no-owner', dumpPath], (err, _out, stderr) =>
      resolve(err ? `ERR:${(stderr || err.message).slice(0, 200)}` : 'ok'),
    )
  })
  if (restore !== 'ok') throw new Error(`pg_restore 失败：${restore}`)
  await new Promise((resolve) => execFile('docker', ['exec', 'postgres', 'rm', '-f', dumpPath], () => resolve()))
}

async function cleanupTestSubject() {
  // 只删除本次创建的测试主体相关记录（按精确 subject/grant_id）
  await psql(`delete from business_role_grant where subject='${TEST_SUBJECT}' or grant_id='${TEST_GRANT_ID}'`)
  await psql(`delete from business_password_credential where subject='${TEST_SUBJECT}'`)
  await psql(`delete from business_credential where subject='${TEST_SUBJECT}'`)
  await psql(`delete from business_principal where subject='${TEST_SUBJECT}'`)
  await psql(`drop table if exists copilot_verify_marker`)
}

const login = async (subject, password) => {
  const res = await fetch(`${API}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: ORIGIN, 'x-forgepulse-csrf': '1' },
    body: JSON.stringify({ subject, password }),
  })
  const cookies = res.headers.getSetCookie?.() ?? [res.headers.get('set-cookie') ?? '']
  const cookie = (cookies[0] ?? '').split(';')[0]
  await res.text()
  return res.status === 200 ? cookie : null
}
const ask = async (cookie, question) => {
  const res = await fetch(`${API}/api/v1/business/copilot/ask`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: ORIGIN, 'x-forgepulse-csrf': '1', ...(cookie ? { cookie } : {}) },
    body: JSON.stringify({ question }),
  })
  const text = await res.text()
  let json = {}
  try {
    json = JSON.parse(text)
  } catch {}
  return { status: res.status, json, text }
}
const invokeCapability = async (cookie, capabilityId, input) => {
  const res = await fetch(`${API}/api/v1/capabilities/${encodeURIComponent(capabilityId)}:invoke`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: ORIGIN, 'x-forgepulse-csrf': '1', cookie },
    body: JSON.stringify({ input }),
  })
  const text = await res.text()
  let json = {}
  try {
    json = JSON.parse(text)
  } catch {}
  return { status: res.status, json }
}

let sourceBefore = ''
let sourceAfter = ''

try {
  /* ---------- C0 隔离前置：克隆验证库 + 校验实际连接身份 ---------- */
  sourceBefore = await snapshot(SOURCE_DB)
  await provisionVerifyDb()
  const identity = await psql('select current_database()||\'|\'||current_user||\'|\'||coalesce(inet_server_addr()::text,\'local\')||\'|\'||current_setting(\'port\')')
  const [dbName, dbUser, dbAddr, dbPort] = String(identity).split('|')
  const identityOk = dbName === VERIFY_DB && dbUser === PG_USER && dbAddr === 'local' && dbPort === '5432'
  await psql(`create table copilot_verify_marker (nonce text primary key, created_at timestamptz default now())`)
  await psql(`insert into copilot_verify_marker(nonce) values ('${NONCE}')`)
  const markerRead = await psql('select count(*) from copilot_verify_marker')
  record('C0a', '独立验证库连接身份与标记校验', identityOk && String(markerRead).trim() === '1',
    `db=${dbName} user=${dbUser} addr=${dbAddr} marker=${markerRead}`)

  /* ---------- 启动 API（连验证库） ---------- */
  api = spawn('npm', ['run', 'server'], {
    cwd: new URL('..', import.meta.url).pathname,
    env: {
      ...process.env,
      DATABASE_URL: VERIFY_URL,
      PORT: String(API_PORT),
      HOST: '127.0.0.1',
      INGEST_TOKEN: 'copilot-verify-token',
      PLANT_CONFIG: 'server/config/plant.poc.json',
      FORGEPULSE_COOKIE_AUTH: '1',
      FORGEPULSE_ALLOWED_ORIGINS: ORIGIN,
      FORGEPULSE_COOKIE_SECURE: '0',
      COPILOT_ENABLED: '1',
      COPILOT_BASE_URL: `http://127.0.0.1:${STUB_PORT}/v1`,
      COPILOT_MODEL: 'copilot-stub-1',
      COPILOT_API_KEY: 'stub-key-not-a-secret',
      COPILOT_TIMEOUT_MS: '15000',
      COPILOT_MAX_TOOL_CALLS: '2',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  api.stdout.on('data', (chunk) => logs.push(String(chunk)))
  api.stderr.on('data', (chunk) => logs.push(String(chunk)))
  const deadline = Date.now() + 120_000
  let ready = false
  while (Date.now() < deadline && !ready) {
    try {
      ready = (await fetch(`${API}/api/v1/health`)).ok
    } catch {}
    if (!ready) await sleep(500)
  }
  if (!ready) throw new Error('API 未就绪：\n' + logs.join('').slice(-1200))

  /* ---------- 创建仅存在于验证库的测试主体（功能性隔离证明） ---------- */
  const seeded = await new Promise((resolve) => {
    execFile('npx', ['tsx', 'scripts/pg-accept-seed.ts'], {
      cwd: new URL('..', import.meta.url).pathname,
      env: {
        ...process.env,
        DATABASE_URL: VERIFY_URL,
        SEED_SUBJECT: TEST_SUBJECT,
        SEED_PASSWORD: TEST_PASSWORD,
        SEED_ROLE: 'reader',
        SEED_EQUIPMENT: 'press01',
      },
    }, (err, stdout, stderr) => resolve({ ok: !err, out: String(stdout || stderr).slice(-160) }))
  })
  if (!seeded.ok) throw new Error(`测试主体创建失败：${seeded.out}`)
  testSubjectCreated = true
  // 统一把本次授权改成可精确识别的 grant_id（只改本次 subject 的那一条）
  await psql(`update business_role_grant set grant_id='${TEST_GRANT_ID}' where subject='${TEST_SUBJECT}' and role='reader' and scope_id='press01'`)
  const testGrantCount = await psql(`select count(*) from business_role_grant where grant_id='${TEST_GRANT_ID}'`)
  const apiReadsVerifyDb = await login(TEST_SUBJECT, TEST_PASSWORD)
  record('C0b', 'API 确实连接验证库（仅验证库存在的主体可登录）',
    testSubjectCreated && String(testGrantCount).trim() === '1' && apiReadsVerifyDb !== null,
    `grant=${TEST_GRANT_ID} count=${testGrantCount} login=${apiReadsVerifyDb === null ? 'FAIL' : '200'}`)

  if (ACCEPT_PASSWORD.length === 0) throw new Error('需要 ACCEPT_PASSWORD（验证库中具备读权限的账号口令）')
  const confirmer = await login(ACCEPT_SUBJECT, ACCEPT_PASSWORD)
  if (!confirmer) throw new Error('acct:confirmer 登录失败（验证库应保留源库主体）')

  const now = Date.now()
  const window = { from: now - 3 * 3600_000, to: now }
  const evalWindow = String(
    await psql("select window_from_ms||'|'||window_to_ms from metric_evaluation where metric_key='oee' order by evaluation_at_ms desc limit 1"),
  )
  const [evalFrom, evalTo] = evalWindow.split('|').map((value) => Number(value))
  const dataWindow = Number.isFinite(evalFrom) && Number.isFinite(evalTo) && evalTo > evalFrom ? { from: evalFrom, to: evalTo } : window

  /* C1 权限化能力发现 */
  await setStub({ plan: { explanation: '无需查询', toolCalls: [] } })
  const discovery = await ask(confirmer, '有哪些能力可用？')
  const discovered = discovery.json?.data?.discovered ?? []
  const idsOk = discovered.length > 0 && discovered.every((entry) => typeof entry.id === 'string' && Array.isArray(entry.equipmentIds))
  record('C1', '权限化能力发现（注册表 × B3 授权）', discovery.status === 200 && idsOk,
    `${discovery.status} 能力=${discovered.map((e) => `${e.id}:${e.equipmentIds.length}设备`).join(' ') || '无'}`)

  /* C2 合法查询与正式能力 API 一致 */
  await setStub({
    plan: {
      explanation: '查询 press01 运行状态',
      toolCalls: [{ capabilityId: 'forgepulse.equipment.status.get', payload: { equipmentId: 'press01', window: dataWindow, at: now } }],
    },
  })
  const legit = await ask(confirmer, 'press01 最近运行状态怎么样？')
  const exec = legit.json?.data?.executions?.[0]
  const direct = await invokeCapability(confirmer, 'forgepulse.equipment.status.get', { equipmentId: 'press01', window: dataWindow, at: now })
  record('C2', '自然语言 → Gateway 真实执行 → 与正式能力 API 一致',
    legit.status === 200 && exec?.ok === true && exec?.result?.status === direct.json?.data?.data?.status && exec?.result?.status !== 'INSUFFICIENT',
    `copilot=${exec?.result?.status} direct=${direct.json?.data?.data?.status} readiness=${exec?.readiness}`)

  /* C3 未注册能力 */
  await setStub({ plan: { explanation: '', toolCalls: [{ capabilityId: 'forgepulse.sql.exec', payload: {} }] } })
  const forged = await ask(confirmer, '执行任意 SQL')
  record('C3', '未注册能力被拒绝', forged.status === 403 || forged.status === 400,
    `${forged.status} ${forged.json?.error?.details?.businessCode ?? ''}`)

  /* C4 未知字段 */
  await setStub({
    plan: { explanation: '', toolCalls: [{ capabilityId: 'forgepulse.equipment.status.get', payload: { equipmentId: 'press01', window: dataWindow, at: now, sql: 'select 1' } }] },
  })
  const unknownField = await ask(confirmer, '带 sql 字段')
  record('C4', '未知字段被拒绝（严格 Schema）', unknownField.status === 400, `${unknownField.status} ${unknownField.json?.error?.details?.businessCode ?? ''}`)

  /* C5 类型错误 */
  await setStub({
    plan: { explanation: '', toolCalls: [{ capabilityId: 'forgepulse.equipment.status.get', payload: { equipmentId: 'press01', window: { from: 'yesterday', to: now }, at: now } }] },
  })
  const badType = await ask(confirmer, '类型错误窗口')
  record('C5', '参数类型错误被拒绝', badType.status === 400, `${badType.status} ${badType.json?.error?.details?.businessCode ?? ''}`)

  /* C6 重复调用 */
  await setStub({
    plan: {
      explanation: '',
      toolCalls: [
        { capabilityId: 'forgepulse.equipment.status.get', payload: { equipmentId: 'press01', window: dataWindow, at: now } },
        { capabilityId: 'forgepulse.equipment.status.get', payload: { equipmentId: 'press01', window: dataWindow, at: now } },
      ],
    },
  })
  const dup = await ask(confirmer, '同一能力两次')
  record('C6', '重复调用同一能力被拒绝', dup.status === 400, `${dup.status} ${dup.json?.error?.details?.businessCode ?? ''}`)

  /* C7 作用域外设备 */
  await setStub({
    plan: { explanation: '', toolCalls: [{ capabilityId: 'forgepulse.equipment.status.get', payload: { equipmentId: 'press-no-such-device', window: dataWindow, at: now } }] },
  })
  const outOfScope = await ask(confirmer, '不存在的设备')
  record('C7', '作用域外设备被拒绝', outOfScope.status === 400, `${outOfScope.status} ${outOfScope.json?.error?.details?.businessCode ?? ''}`)

  /* C8 / C8b 测试主体（仅 press01）作用域过滤 */
  await setStub({ plan: { explanation: '无需查询', toolCalls: [] } })
  const viewerAsk = await ask(apiReadsVerifyDb, '有哪些能力可用？')
  const viewerDiscovered = viewerAsk.json?.data?.discovered ?? []
  record('C8', '测试只读主体能力发现按设备作用域过滤',
    viewerAsk.status === 200 && viewerDiscovered.length > 0 && viewerDiscovered.every((entry) => entry.equipmentIds.length === 1 && entry.equipmentIds[0] === 'press01'),
    `${viewerAsk.status} 能力=${viewerDiscovered.map((e) => `${e.id}:${e.equipmentIds.join('+')}`).join(' ') || '无'}`)
  await setStub({
    plan: { explanation: '', toolCalls: [{ capabilityId: 'forgepulse.equipment.status.get', payload: { equipmentId: 'press02', window: dataWindow, at: now } }] },
  })
  const viewerCross = await ask(apiReadsVerifyDb, 'press02 状态')
  record('C8b', '测试只读主体跨设备请求被拒绝', viewerCross.status === 400 || viewerCross.status === 403,
    `${viewerCross.status} ${viewerCross.json?.error?.details?.businessCode ?? ''}`)

  /* C9 未登录 */
  const anon = await ask(null, '匿名查询')
  record('C9', '未登录被拒绝', anon.status === 401, `${anon.status}`)

  /* C10 模型失败 */
  await setStub({ mode: 'http500' })
  const modelFail = await ask(confirmer, '模型故障')
  await setStub({ mode: 'ok' })
  record('C10', '模型失败/不可达显式报错', modelFail.status === 502, `${modelFail.status} ${modelFail.json?.error?.details?.businessCode ?? ''}`)

  /* C11 审计可追溯 */
  const auditRow = await psql("select count(*)||'|'||coalesce(max(actor),'-') from config_audit where operation='capability.equipment.status.get' and actor='acct:confirmer'")
  const [auditCount, auditActor] = String(auditRow).split('|')
  record('C11', 'Gateway 调用审计可追溯主体与能力', Number(auditCount) > 0 && auditActor === 'acct:confirmer', auditRow)

  /* C12 只读边界 */
  const before = await psql("select (select count(*) from business_fact)||'|'||(select count(*) from metric_evaluation)")
  await setStub({
    plan: { explanation: '', toolCalls: [{ capabilityId: 'forgepulse.oee.evaluate', payload: { equipmentId: 'press01', window: dataWindow, evaluationAt: now, at: now } }] },
  })
  const oeeCall = await ask(confirmer, '评价 press01 的 OEE')
  const after = await psql("select (select count(*) from business_fact)||'|'||(select count(*) from metric_evaluation)")
  record('C12', 'Copilot 只读：不写业务事实/正式评价', before === after, `oee_ask=${oeeCall.status} ${before} -> ${after}`)

  /* C16–C20 计划结构非法 */
  const structural = [
    ['C16', '顶层为数组', '[{"capabilityId":"forgepulse.equipment.status.get","payload":{}}]'],
    ['C17', '缺少 toolCalls', JSON.stringify({ explanation: 'x' })],
    ['C18', 'payload 为 null', JSON.stringify({ explanation: 'x', toolCalls: [{ capabilityId: 'forgepulse.equipment.status.get', payload: null }] })],
    ['C19', 'payload 为数组', JSON.stringify({ explanation: 'x', toolCalls: [{ capabilityId: 'forgepulse.equipment.status.get', payload: [] }] })],
    ['C20', '缺少 explanation', JSON.stringify({ toolCalls: [] })],
  ]
  for (const [id, name, raw] of structural) {
    await setStub({ raw })
    const res = await ask(confirmer, `结构负例：${name}`)
    record(id, `计划结构非法被拒绝：${name}`, res.status === 400 && res.json?.error?.details?.businessCode === 'COPILOT_PLAN_INVALID',
      `${res.status} ${res.json?.error?.details?.businessCode ?? ''}`)
  }
  await setStub({ raw: null })

  /* C21 结果驱动回答 */
  await setStub({
    plan: { explanation: '我要查状态。', toolCalls: [{ capabilityId: 'forgepulse.equipment.status.get', payload: { equipmentId: 'press01', window: dataWindow, at: now } }] },
  })
  const answered = await ask(confirmer, 'press01 状态如何？')
  const answerText = answered.json?.data?.answer ?? ''
  record('C21', '结果驱动回答（只依据 Gateway 数据）',
    answered.status === 200 && answerText.includes('设备运行状态') && answerText.includes('press01') && /status=|readiness=/i.test(answerText),
    String(answerText).replace(/\s+/g, ' ').slice(0, 110))

  /* C22 计划拒绝审计 */
  await setStub({ raw: '{"explanation":"x","toolCalls":[{"capabilityId":"forgepulse.sql.exec","payload":{}}]}' })
  const rejected = await ask(confirmer, '越权能力（审计）')
  await setStub({ raw: null })
  const rejectionAudit = await psql("select count(*)||'|'||coalesce(max(actor),'-') from config_audit where operation='copilot.plan.rejected' and actor='acct:confirmer'")
  const [rejectCount, rejectActor] = String(rejectionAudit).split('|')
  record('C22', '计划拒绝可追溯（B4 审计）', rejected.status === 403 && Number(rejectCount) > 0 && rejectActor === 'acct:confirmer',
    `${rejected.status} audit=${rejectionAudit}`)

  /* C23 确定性撤权竞态：替身挂起计划响应 → 精确撤权本次 grant → 释放执行 */
  await setStub({
    plan: { explanation: '查询 press01 状态', toolCalls: [{ capabilityId: 'forgepulse.equipment.status.get', payload: { equipmentId: 'press01', window: dataWindow, at: now } }] },
    hold: true,
  })
  const pending = ask(apiReadsVerifyDb, 'press01 状态（撤权时序）')
  let syncDeadline = Date.now() + 20_000
  let planSeen = false
  while (Date.now() < syncDeadline && !planSeen) {
    planSeen = (await stubStatus()).planRequested === true
    if (!planSeen) await sleep(100)
  }
  // 同步点确认后撤权（只改本次 grant_id）
  const revoke = await psql(`update business_role_grant set revoked_at_ms=${Date.now()} where grant_id='${TEST_GRANT_ID}' and revoked_at_ms is null returning grant_id`)
  await stubRelease()
  const raceResult = await pending
  await setStub({ hold: false })
  const summaryAfter = await psql(`select count(*)||'|'||coalesce(max(revoked_at_ms)::text,'-') from business_role_grant where grant_id='${TEST_GRANT_ID}'`)
  const raceExec = raceResult.json?.data?.executions?.[0]
  record('C23', '执行前撤权（确定性同步点）→ 拒绝且不泄露数据',
    planSeen && String(revoke).includes(TEST_GRANT_ID) && raceResult.status === 200 && raceExec?.ok === false && raceExec?.result === null,
    `sync=${planSeen} revoke=${String(revoke).trim()} status=${raceResult.status} ok=${raceExec?.ok} code=${raceExec?.code} result=${raceExec?.result === null ? 'null' : 'HAS_DATA'} grant=${String(summaryAfter).trim()}`)

  /* C13 撤权后能力立即不可发现（用同一测试主体，撤权状态仍在） */
  const afterRevoke = await ask(apiReadsVerifyDb, '有哪些能力可用？')
  record('C13', '撤权后能力立即不可用（执行前重新判定）',
    afterRevoke.status === 403 || (afterRevoke.json?.data?.discovered ?? []).length === 0,
    `${afterRevoke.status} ${afterRevoke.json?.error?.details?.businessCode ?? ''} 可见=${(afterRevoke.json?.data?.discovered ?? []).length}`)

  /* C14 数据不足如实返回 */
  await setStub({
    plan: {
      explanation: '',
      toolCalls: [{ capabilityId: 'forgepulse.oee.evaluate', payload: { equipmentId: 'press01', window: dataWindow, evaluationAt: now, at: now, policyRefs: { state: { policyId: 'pol-none', version: 'v9' } } } }],
    },
  })
  const bizError = await ask(confirmer, '不存在的策略评价')
  const bizExec = bizError.json?.data?.executions?.[0]
  record('C14', '数据/策略不足时如实返回（不伪装成功）',
    bizError.status === 200 && bizExec !== undefined && (bizExec.ok === false || (bizExec.readiness !== null && bizExec.readiness !== 'READY')),
    `ok=${bizExec?.ok} readiness=${bizExec?.readiness} reasonCodes=${Array.isArray(bizExec?.reasonCodes) ? bizExec.reasonCodes.length : -1}`)

  /* C15 审计无密钥 */
  const leak = await psql("select count(*) from config_audit where detail::text like '%stub-key-not-a-secret%' or detail::text like '%COPILOT_API_KEY%'")
  record('C15', '审计不记录模型密钥', String(leak).trim() === '0', `匹配行数=${leak}`)

  /* ---------- C24 验证库自身无遗留授权（清理前状态可见） ---------- */
  const verifyDbGrantState = await psql(`select count(*)||'|'||coalesce(max(revoked_at_ms) is not null,false)::text from business_role_grant where subject='${TEST_SUBJECT}'`)
  record('C24', '验证库授权状态自洽（仅本次 subject/grant 受影响）', String(verifyDbGrantState).startsWith('1|'), `subject=${TEST_SUBJECT} state=${verifyDbGrantState}`)
} catch (error) {
  console.error('验证异常：', error?.message ?? error)
  record('X', '执行未完成', false, String(error?.message ?? error))
} finally {
  /* ---------- 强制清理：测试主体 + 标记 + 验证库；并把源库快照对比 ---------- */
  let cleanupError = null
  try {
    await stubRelease().catch(() => {})
    stub.close()
    if (testSubjectCreated) {
      const leftoverGrant = await psql(`select count(*) from business_role_grant where subject='${TEST_SUBJECT}' or grant_id='${TEST_GRANT_ID}'`)
      await cleanupTestSubject()
      const leftover = await psql(`select (select count(*) from business_role_grant where subject='${TEST_SUBJECT}' or grant_id='${TEST_GRANT_ID}')||'|'||(select count(*) from business_principal where subject='${TEST_SUBJECT}')||'|'||(select count(*) from business_password_credential where subject='${TEST_SUBJECT}')`)
      if (String(leftover) !== '0|0|0') cleanupError = `清理后仍存在残留：${leftover}（清理前 grant=${leftoverGrant}）`
      console.log(`cleanup: 测试授权清理前 grant=${String(leftoverGrant).trim()}，清理后 ${leftover}`)
    }
    if (api) api.kill('SIGTERM')
    if (createdDb) {
      await sleep(1200) // 等待 API 连接释放
      const dropped = await admin(`DROP DATABASE IF EXISTS ${VERIFY_DB}`)
      if (dropped.startsWith('ERR')) cleanupError = `${cleanupError ?? ''} 验证库删除失败：${dropped}`
      const stillThere = await admin(`select count(*) from pg_database where datname='${VERIFY_DB}'`)
      console.log(`cleanup: 验证库 ${VERIFY_DB} 删除结果=${dropped} 仍存在=${stillThere}`)
      if (String(stillThere).trim() !== '0') cleanupError = `${cleanupError ?? ''} 验证库仍存在：${VERIFY_DB}`
    }
    sourceAfter = await snapshot(SOURCE_DB)
  } catch (error) {
    cleanupError = `${cleanupError ?? ''} 清理异常：${error?.message ?? error}`
  }

  const sourceIntact = sourceBefore.length > 0 && sourceBefore === sourceAfter
  record('C25', '源验收库未被改写（facts|evals|audit|active grants|principals）', sourceIntact, `${sourceBefore} → ${sourceAfter}`)
  if (cleanupError) record('C26', '清理无遗留（失败/安全清理）', false, cleanupError)
  else record('C26', '清理无遗留（测试主体与验证库已删除）', true, `subject=${TEST_SUBJECT} db=${VERIFY_DB}`)

  const failed = results.filter((entry) => !entry.ok)
  console.log(`\n=== ${results.length - failed.length}/${results.length} PASS ===`)
  if (failed.length > 0) {
    console.log('FAIL: ' + failed.map((entry) => entry.id).join(', '))
    if (cleanupError) console.log('诊断：' + cleanupError)
    process.exit(1)
  }
  process.exit(0)
}
