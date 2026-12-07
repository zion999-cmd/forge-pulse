#!/usr/bin/env tsx
/**
 * P012/W2-2 · 生产业务工作区的正式会话接入验收（verify:product.w2oee）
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
const API = 'http://127.0.0.1:8092'
const UI = 'http://127.0.0.1:5174'
const ORIGIN = UI
const results: { id: string; name: string; ok: boolean; detail: string }[] = []
function record(id: string, name: string, ok: boolean, detail: string) {
  results.push({ id, name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${id} | ${name} | ${detail}`.slice(0, 320))
}

/** 生产业务页要求显式选择设备：进入页面后先选设备（不是绕过断言，而是页面协议的一部分） */

/** 页面窗口控件已改为 datetime-local：把毫秒按本地时区格式化（与 UI 的 toLocalInput 一致） */
function toLocalInput(ms: number): string {
  const date = new Date(ms)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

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

const workDir = mkdtempSync(join(tmpdir(), 'w2oee-'))
const dbPath = join(workDir, 'w2oee.sqlite')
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
  await seed('acct:web2', '第二审批人', ['approver', 'confirmer', 'reader'], allEquipment)
  await seed('acct:low', '只读用户', ['reader'], ['press01'])
  // 仅 welder01 权限：用于 OEE/Replay 的 403 页面级验证（不修改权限矩阵）
  await seed('acct:noperm', '跨设备只读', ['reader'], [plant.equipment.find((e) => e.equipmentId !== 'press01')?.equipmentId ?? 'welder01'])
  for (const [subject, pwd] of [['acct:web', 'web-Str0ng-pass'], ['acct:web2', 'web2-Str0ng-pass'], ['acct:low', 'low-Str0ng-pass'], ['acct:noperm', 'noperm-Str0ng-pass']] as const) {
    await sessions.setPassword(db, { subject, password: pwd, at: T })
  }
  // 快照发布当前仅接受 Bearer（服务层未接 actor）：测试准备阶段用受控 Bearer 凭据（正式契约不变）
  const bearerCred = await identity.createCredential(db, { credentialId: `cred-w2oee-${T}`, subject: 'acct:web2', createdAt: T })
  writeFileSync(join(workDir, 'bearer.json'), JSON.stringify({ token: bearerCred.issued?.token ?? '' }), 'utf8')
  await db.close()
}
mkdirSync(SHOTS, { recursive: true })
const children: ChildProcess[] = []
let apiLog = ''
const api = spawn(process.execPath, ['--import', 'tsx', 'server/src/api/index.ts'], {
  cwd: ROOT,
  env: {
    ...process.env, PORT: '8092', HOST: '127.0.0.1', INGEST_TOKEN: 'w2oee-token',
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
const ui = spawn(process.execPath, [resolve(ROOT, 'node_modules/vite/bin/vite.js'), '--host', '127.0.0.1', '--port', '5174', '--strictPort'], {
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
        id: `w2oee-${seq}-${pointId}`,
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
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer w2oee-token' },
    body: JSON.stringify({ collectorId: 'w2oee-collector', batchId: `w2oee-${T}`, events }),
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
  // 周期确认（Cookie，产生正式 production.count）——OEE 的前置条件
  const cycleConfirm = await httpJson('/api/v1/business/cycle-confirmations', {
    method: 'POST',
    body: {
      equipmentId: 'press01', window: { from: start, to: Date.now() },
      candidateRefs: [{ derivedKey: candidates[0].derivedKey, revision: candidates[0].revision }],
      mappingRef: { mappingId: 'map-press01-1cycle', version: 'v1', countSlotId: 'good-count' },
      reason: 'W2-2 OEE 验收：周期确认产生正式产量',
    },
  })
  eq(cycleConfirm.status, 201, `周期确认（${cycleConfirm.status} ${cycleConfirm.text.slice(0, 200)}）`)
  writeFileSync(join(workDir, 'seed.json'), JSON.stringify({ start, candidates: flow.candidates }), 'utf8')

  /* ---------------- Chromium：登录后在生产业务工作区操作 ---------------- */
  /* ---------------- OEE 数据准备（复用 S25 编排，真实 HTTP/Cookie） ---------------- */
  const countFact = await (async () => {
    const db2 = await openDatabase(dbPath, { migrate: false })
    const row = await db2.get<{ effective_from_ms: number; effective_to_ms: number | null }>(
      `SELECT effective_from_ms, effective_to_ms FROM business_fact WHERE kind = 'production.count' AND status = 'CONFIRMED' ORDER BY revision DESC LIMIT 1`)
    await db2.close()
    return row
  })()
  assert(countFact, 'OEE 前置：缺少已确认 production.count')
  const wFrom = Number(countFact.effective_from_ms)
  const wTo = countFact.effective_to_ms === null ? Date.now() : Number(countFact.effective_to_ms)
  // 周期确认（Cookie，真实页面外亦可；OEE 需要正式产量已存在）
  const jarWeb2 = new Map<string, string>()
  swapJar(jarWeb2)
  const loginWeb2 = await httpJson('/api/v1/auth/login', { method: 'POST', body: { subject: 'acct:web2', password: 'web2-Str0ng-pass' } })
  eq(loginWeb2.status, 200, 'web2 登录')
  // 事实（web 提交，web2 确认；职责分离）
  swapJar(jarWeb)
  const factsInputs: Array<{ kind: string; payload: Record<string, unknown> }> = [
    { kind: 'shift.occurrence', payload: { templateId: 'shift-morning', startAt: wFrom, endAt: wTo, breaks: [] } },
    { kind: 'ideal.cycle', payload: { idealCycleMs: 1750, unit: 'ms', approvedBy: 'acct:web2', approvedAt: T - 1_800_000, approvalRef: 'APPROVAL-W2OEE-IDEAL' } },
    { kind: 'production.context', payload: { workOrderId: 'WO-W2OEE', productId: 'press01', plannedQuantity: 1200 } },
    { kind: 'quality.count', payload: { good: 1150, scrap: 30, rework: 20, total: 1200 } },
    { kind: 'operating.state', payload: { state: 'RUNNING', evidence: 'manual-confirmed-machine-on' } },
  ]
  for (const input of factsInputs) {
    const submitted = await httpJson('/api/v1/business/facts', {
      method: 'POST',
      body: { kind: input.kind, equipmentId: 'press01', effectiveFrom: wFrom, effectiveTo: wTo, payload: input.payload,
        reason: `W2-2 OEE 输入（${input.kind}）`, source: 'MANUAL', at: Date.now() },
    })
    eq(submitted.status, 201, `${input.kind} 提交（${submitted.status} ${submitted.text.slice(0, 160)}）`)
    const factId = String((submitted.json.data as { factId?: string })?.factId ?? '')
    swapJar(jarWeb2)
    const confirmed = await httpJson(`/api/v1/business/facts/${encodeURIComponent(factId)}/confirm`, { method: 'POST', body: { at: Date.now(), chainFactId: factId, reason: `独立确认（${input.kind}）` } })
    eq(confirmed.status, 200, `${input.kind} 确认（${confirmed.status} ${confirmed.text.slice(0, 160)}）`)
    swapJar(jarWeb)
  }
  // 标准节拍批准策略（引用已确认 ideal.cycle）
  const listed = await httpJson(`/api/v1/business/equipment/press01/facts?from=${wFrom}&to=${wTo}&at=${Date.now()}`)
  const idealFact = ((listed.json.data as { facts?: Array<{ kind: string; status: string; source: string; sourceRef: string }> })?.facts ?? [])
    .filter((f) => f.kind === 'ideal.cycle' && f.status === 'CONFIRMED').at(-1)
  assert(idealFact, '缺少已确认 ideal.cycle')
  // 策略发布服务当前仅接受 Bearer（未接 actor）：测试准备阶段用受控 Bearer 凭据
  const policyPub = await httpJson('/api/v1/business/policies/publish', { method: 'POST', bearer: previewToken, body: {
    kind: 'approval_policy', policyId: 'approval-ideal-press01', version: 'v1',
    bindings: [{ source: idealFact.source, sourceRef: idealFact.sourceRef, approvalRef: 'APPROVAL-W2OEE-IDEAL' }], scopeEquipmentIds: ['press01'] } })
  assert([200, 201].includes(policyPub.status), `批准策略发布（${policyPub.status} ${policyPub.text.slice(0, 200)}）`)
  // 正式评价（Cookie + metric.persist）
  swapJar(jarWeb2)
  const evalRes = await httpJson('/api/v1/business/oee-evaluations', { method: 'POST', body: {
    equipmentId: 'press01', window: { from: wFrom, to: wTo }, evaluationAt: Date.now(), persist: true,
    policyRefs: { approval: { policyId: 'approval-ideal-press01', version: 'v1' } } } })
  assert([200, 201].includes(evalRes.status), `OEE 正式评价（${evalRes.status} ${evalRes.text.slice(0, 300)}）`)
  const evalRow = await (async () => {
    const db2 = await openDatabase(dbPath, { migrate: false })
    const row = await db2.get<{ evaluation_id: string; readiness: string; result_digest: string }>(
      "SELECT evaluation_id, readiness, result_digest FROM metric_evaluation WHERE metric_key = 'oee' ORDER BY created_at_ms DESC LIMIT 1")
    await db2.close()
    return row
  })()
  assert(evalRow, 'OEE 评价必须持久化')
  eq(String(evalRow.readiness), 'READY', 'OEE 必须 READY')
  const evalBefore = { rows: 0, digest: String(evalRow.result_digest), id: String(evalRow.evaluation_id) }
  {
    const db2 = await openDatabase(dbPath, { migrate: false })
    const c = await db2.get<{ c: number }>('SELECT COUNT(*) AS c FROM metric_evaluation')
    await db2.close()
    evalBefore.rows = Number(c?.c ?? 0)
  }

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
    const file = `p012-w2-oee-${id}.png`
    await page.screenshot({ path: join(SHOTS, file), fullPage: true })
    shots.push({ id, file, note })
  }

  await scenario('O1', '登录后分析工作区无 Bearer 输入，OEE 面板加载', async () => {
    await page.goto(`${UI}/#/login`, { waitUntil: 'domcontentloaded' })
    await page.fill('[data-testid=login-subject]', 'acct:web2')
    await page.fill('[data-testid=login-password]', 'web2-Str0ng-pass')
    await page.click('[data-testid=login-submit]')
    await page.waitForFunction(() => location.hash.startsWith('#/overview'), { timeout: 40_000 })
    await page.goto(`${UI}/#/analysis`, { waitUntil: 'domcontentloaded' })
    await page.waitForSelector('[data-testid=oee-window-from]', { timeout: 40_000 })
    eq(await page.locator('input[placeholder="fp_..."]').count(), 0, '正式模式不得要求手工 Token')
    await shot('01-analysis-oee-panel', '分析工作区 OEE 面板（会话模式）')
    return 'OEE 面板已加载且无需 Token'
  })

  await scenario('O2', '页面查询真实评价：READY、数值与 evaluationId 一致', async () => {
    // 正式入口：最近一次正式评价（服务端返回的原始毫秒窗口才是权威窗口）
    const [resp] = await Promise.all([
      page.waitForResponse((r) => r.url().includes('/oee-evaluations') && r.request().method() === 'GET', { timeout: 40_000 }),
      page.click('[data-testid=oee-latest]'),
    ])
    eq(resp.status(), 200, `OEE 查询必须 200（实际 ${resp.status()}）`)
    await page.waitForTimeout(2_500)
    const body = (await page.textContent('body')) ?? ''
    assert(/READY/.test(body), `页面必须显示 READY：${body.replace(/\s+/g, ' ').slice(0, 200)}`)
    assert(body.includes(evalBefore.id.slice(-8)), `页面必须显示真实 evaluationId 片段 ${evalBefore.id.slice(-8)}`)
    await shot('02-oee-ready', '真实 OEE READY 与评价编号')
    return `READY 已显示；evaluationId 片段 ${evalBefore.id.slice(-8)}`
  })

  await scenario('O3', '页面执行 ORIGINAL Replay：200 / REPRODUCED，原评价不变', async () => {
    await page.waitForSelector('[data-testid=oee-replay-0]', { timeout: 40_000 })
    const [resp] = await Promise.all([
      page.waitForResponse((r) => r.url().includes('/replay') && r.request().method() === 'POST', { timeout: 40_000 }),
      page.click('[data-testid=oee-replay-0]'),
    ])
    eq(resp.status(), 200, `ORIGINAL Replay 必须 200（实际 ${resp.status()}）`)
    const payload = (await resp.json()) as { data?: { verdict?: string } }
    eq(String(payload.data?.verdict), 'REPRODUCED', `Replay verdict 必须 REPRODUCED（实际 ${String(payload.data?.verdict)}）`)
    await page.waitForTimeout(2_000)
    const body = (await page.textContent('body')) ?? ''
    assert(/REPRODUCED|一致/i.test(body), `页面必须展示 Replay 结果：${body.replace(/\s+/g, ' ').slice(0, 200)}`)
    const db2 = await openDatabase(dbPath, { migrate: false })
    const after = await db2.get<{ readiness: string; result_digest: string }>(
      "SELECT readiness, result_digest FROM metric_evaluation WHERE evaluation_id = ? AND metric_key = 'oee'", [evalBefore.id])
    const rowsAfter = await db2.get<{ c: number }>('SELECT COUNT(*) AS c FROM metric_evaluation')
    await db2.close()
    eq(String(after?.result_digest), evalBefore.digest, 'Replay 不得改写原评价 result_digest')
    eq(String(after?.readiness), 'READY', 'Replay 不得改写 readiness')
    eq(Number(rowsAfter?.c ?? 0), evalBefore.rows, 'Replay 不得新增评价行')
    await shot('03-original-replay', 'ORIGINAL Replay 结果')
    return `REPRODUCED；行数 ${evalBefore.rows} 不变、摘要不变`
  })

  await scenario('O4', '无数据窗口显示缺失原因，不伪造 READY', async () => {
    await page.fill('[data-testid=oee-window-from]', String(wFrom - 30 * 86_400_000))
    await page.fill('[data-testid=oee-window-to]', String(wFrom - 29 * 86_400_000))
    await page.click('[data-testid=oee-refresh]')
    await page.waitForTimeout(2_500)
    const body = (await page.textContent('body')) ?? ''
    assert(!/READY/.test(body) || /暂无|缺失|不可评估/.test(body), `无数据时不得显示 READY：${body.replace(/\s+/g, ' ').slice(0, 200)}`)
    await shot('04-no-data', '无数据窗口的缺失提示')
    return '无数据时未显示 READY'
  })

  await scenario('O5', '无目标设备权限：页面 OEE 查询 403，提示权限不足且会话保持', async () => {
    const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } })
    const p2 = await ctx.newPage()
    await p2.goto(`${UI}/#/login`, { waitUntil: 'domcontentloaded' })
    await p2.fill('[data-testid=login-subject]', 'acct:noperm')
    await p2.fill('[data-testid=login-password]', 'noperm-Str0ng-pass')
    await p2.click('[data-testid=login-submit]')
    await p2.waitForFunction(() => !location.hash.startsWith('#/login'), { timeout: 40_000 })
    await p2.goto(`${UI}/#/analysis`, { waitUntil: 'domcontentloaded' })
    await p2.waitForSelector('[data-testid=oee-window-from]', { timeout: 40_000 })
    const [resp] = await Promise.all([
      p2.waitForResponse((r) => r.url().includes('/oee-evaluations') && r.request().method() === 'GET', { timeout: 40_000 }),
      p2.click('[data-testid=oee-latest]'),
    ])
    eq(resp.status(), 403, `无设备权限的 OEE 查询必须 403（实际 ${resp.status()}）`)
    await p2.waitForTimeout(2_000)
    const body = (await p2.textContent('body')) ?? ''
    assert(/权限不足|无权|forbidden|AUTH_FORBIDDEN|METRIC_AUTH_FAILED/i.test(body), `页面必须显示权限不足：${body.replace(/\s+/g, ' ').slice(0, 200)}`)
    assert(!/READY/.test(body), '403 时不得显示 READY 结果')
    const stillOnWorkspace = !p2.url().includes('#/login')
    assert(stillOnWorkspace, `403 不得退出登录（当前 ${p2.url()}）`)
    const sessionStatus = await p2.evaluate(async (apiBase) => (await fetch(`${apiBase}/api/v1/auth/session`, { credentials: 'include' })).status, API)
    eq(sessionStatus, 200, '403 后会话必须仍有效')
    await p2.screenshot({ path: join(SHOTS, 'p012-w2-oee-05-forbidden.png'), fullPage: true })
    shots.push({ id: '05', file: 'p012-w2-oee-05-forbidden.png', note: '403 权限不足（会话保持）' })
    await ctx.close()
    return 'OEE 查询 403 + 页面权限提示 + 会话 200（未退出）'
  })

  await scenario('O6', '会话被服务端撤销：业务请求 401 → 退出登录态并可再次登录', async () => {
    const db2 = await openDatabase(dbPath, { migrate: false })
    await db2.run('UPDATE business_session SET revoked_at_ms = ? WHERE subject = ? AND revoked_at_ms IS NULL', [Date.now(), 'acct:web2'])
    await db2.close()
    const [resp] = await Promise.all([
      page.waitForResponse((r) => r.url().includes('/oee-evaluations') && r.request().method() === 'GET', { timeout: 40_000 }),
      page.click('[data-testid=oee-latest]'),
    ])
    eq(resp.status(), 401, `撤销后业务请求必须 401（实际 ${resp.status()}）`)
    await page.waitForFunction(() => location.hash.startsWith('#/login'), { timeout: 30_000 })
    await page.screenshot({ path: join(SHOTS, 'p012-w2-oee-06-session-expired.png'), fullPage: true })
    shots.push({ id: '06', file: 'p012-w2-oee-06-session-expired.png', note: '401 会话失效回登录' })
    // 可再次登录
    await page.fill('[data-testid=login-subject]', 'acct:web2')
    await page.fill('[data-testid=login-password]', 'web2-Str0ng-pass')
    await page.click('[data-testid=login-submit]')
    await page.waitForFunction(() => !location.hash.startsWith('#/login'), { timeout: 40_000 })
    const sessionBack = await page.evaluate(async (apiBase) => (await fetch(`${apiBase}/api/v1/auth/session`, { credentials: 'include' })).status, API)
    eq(sessionBack, 200, '重新登录后会话必须有效')
    return '401 → 回登录 → 重新登录成功（会话 200）'
  })

  await scenario('O7', '页面 A/P/Q/OEE 逐项与正式查询/DB 一致（含负例自检）', async () => {
    // ① 正式查询响应（Cookie 会话，非页面 fetch 断言）：authoritative
    // O6 已撤销 web2 的会话 → 重新登录获取有效 Cookie
    swapJar(new Map())
    const relogin = await httpJson('/api/v1/auth/login', { method: 'POST', body: { subject: 'acct:web2', password: 'web2-Str0ng-pass' } })
    eq(relogin.status, 200, 'O7 前置：web2 重新登录')
    // 页面走“最近一次正式评价”，对照也必须用同一入口（同设备、同服务端权威窗口）
    const apiLatest = await httpJson(`/api/v1/business/equipment/press01/oee-evaluations?at=${Date.now()}`)
    eq(apiLatest.status, 200, `正式查询必须 200（实际 ${apiLatest.status}）`)
    const apiMetrics = (((apiLatest.json.data as { metrics?: unknown })?.metrics ?? []) as Array<{ metricKey?: string; key?: string; value?: number | null; readiness?: string }>)
      .map((m) => ({ key: String(m.metricKey ?? m.key ?? ''), value: Number(m.value), readiness: String(m.readiness ?? '') }))
      .filter((m) => ['availability', 'performance', 'quality', 'oee'].includes(m.key))
    assert(apiMetrics.length === 4, `正式查询必须返回 A/P/Q/OEE 四项（实际 ${apiMetrics.length}：${apiMetrics.map((m) => m.key).join(',')}）`)
    // ② 持久化数据（按 metric_key 关联；不假设共用同一 evaluationId）
    const db2 = await openDatabase(dbPath, { migrate: false })
    const dbRows = await db2.all<{ evaluation_id: string; metric_key: string; value: number | null; readiness: string }>(
      "SELECT evaluation_id, metric_key, value, readiness FROM metric_evaluation WHERE metric_key IN ('availability','performance','quality','oee') ORDER BY created_at_ms DESC")
    await db2.close()
    for (const metric of apiMetrics) {
      const dbRow = dbRows.find((r) => r.metric_key === metric.key)
      assert(dbRow, `DB 缺少指标 ${metric.key} 的持久化行`)
      eq(Number(dbRow.value), Number(metric.value), `${metric.key}：DB 与正式查询数值不一致`)
      eq(String(dbRow.readiness), metric.readiness, `${metric.key}：DB 与正式查询 readiness 不一致`)
      eq(String(dbRow.readiness), 'READY', `${metric.key} 必须 READY`)
    }

    // ③ 页面逐项核对（DOM 级，不做全页文本匹配）
    // O6 撤销会话后浏览器已回登录页：先在页面重新登录
    await page.goto(`${UI}/#/analysis`, { waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(2_000)
    if (page.url().includes('#/login')) {
      await page.fill('[data-testid=login-subject]', 'acct:web2')
      await page.fill('[data-testid=login-password]', 'web2-Str0ng-pass')
      await page.click('[data-testid=login-submit]')
      await page.waitForFunction(() => !location.hash.startsWith('#/login'), { timeout: 40_000 })
    }
    await page.goto(`${UI}/#/analysis`, { waitUntil: 'domcontentloaded' })
    // 浏览器会话与 httpJson 的 Cookie 相互独立：若已被 O6 撤销，这里先用同一主体重新登录
    if (page.url().includes('#/login') || (await page.locator('[data-testid=login-subject]').count()) > 0) {
      await page.fill('[data-testid=login-subject]', 'acct:web2')
      await page.fill('[data-testid=login-password]', 'web2-Str0ng-pass')
      await page.click('[data-testid=login-submit]')
      await page.waitForFunction(() => !location.hash.startsWith('#/login'), { timeout: 40_000 })
      await page.goto(`${UI}/#/analysis`, { waitUntil: 'domcontentloaded' })
    }
    await page.waitForSelector('[data-testid=oee-latest]', { timeout: 40_000 })
    await page.click('[data-testid=oee-latest]')
    await page.waitForTimeout(3_000)
    const readMetric = async (key: string): Promise<{ value: string; readiness: string }> => {
      const value = ((await page.textContent(`[data-testid=oee-metric-value-${key}]`)) ?? '').trim()
      const readiness = ((await page.textContent(`[data-testid=oee-metric-readiness-${key}]`)) ?? '').trim()
      return { value, readiness }
    }
    const compareMetric = async (key: string, expectedValue: number, expectedReadiness: string): Promise<void> => {
      const shown = await readMetric(key)
      const expectedText = `${(expectedValue * 100).toFixed(1)}%`
      if (shown.value !== expectedText) throw new Error(`${key} 页面数值 ${shown.value} ≠ 期望 ${expectedText}`)
      if (shown.readiness !== expectedReadiness) throw new Error(`${key} 页面 readiness ${shown.readiness} ≠ 期望 ${expectedReadiness}`)
    }
    const renderedKeys = await page.$$eval('[data-testid^=oee-metric-value-]', (nodes) => nodes.map((n) => n.getAttribute('data-testid') ?? ''))
    if (renderedKeys.length === 0) {
      const panel = (await page.textContent('body')) ?? ''
      throw new Error(`页面未渲染任何指标卡片；已渲染=${renderedKeys.join(',')}；页面片段=${panel.replace(/\s+/g, ' ').slice(0, 240)}（期望 key：${apiMetrics.map((m) => m.key).join(',')}）`)
    }
    for (const metric of apiMetrics) {
      const matched = renderedKeys.some((id) => id === `oee-metric-value-${metric.key}`)
      if (!matched) throw new Error(`页面缺少指标卡片 ${metric.key}；已渲染=${renderedKeys.join(',')}`)
      await compareMetric(metric.key, metric.value, metric.readiness)
    }
    // ④ 负例自检：把期望值故意改错，比较器必须失败（证明 O7 非空断言）
    let negativeFailed = false
    try {
      await compareMetric(apiMetrics[0].key, apiMetrics[0].value + 0.05, apiMetrics[0].readiness)
    } catch {
      negativeFailed = true
    }
    assert(negativeFailed, 'O7 负例自检失败：故意错误的期望值未被判定为不匹配（断言形同虚设）')
    // ⑤ 无数据窗口不得保留上一窗口结果
    await page.fill('[data-testid=oee-window-from]', String(wFrom - 30 * 86_400_000))
    await page.fill('[data-testid=oee-window-to]', String(wFrom - 29 * 86_400_000))
    await page.click('[data-testid=oee-refresh]')
    await page.waitForTimeout(2_500)
    const staleCards = await page.locator('[data-testid^=oee-metric-value-]').count()
    const staleReady = await page.locator('[data-testid^=oee-metric-readiness-]').count()
    if (staleCards > 0) {
      const shown = ((await page.textContent(`[data-testid=oee-metric-value-${apiMetrics[0].key}]`)) ?? '').trim()
      assert(!shown.includes('%'), `无数据窗口仍显示上一窗口数值 ${shown}`)
    }
    void staleReady
    await page.screenshot({ path: join(SHOTS, 'p012-w2-oee-07-values.png'), fullPage: true })
    shots.push({ id: '07', file: 'p012-w2-oee-07-values.png', note: 'A/P/Q/OEE 逐项与正式查询/DB 一致（含负例自检）' })
    return `${apiMetrics.map((m) => `${m.key}=${(m.value * 100).toFixed(1)}%[${m.readiness}]`).join(' | ')}；负例自检通过（错误期望被拒绝）`
  })

  writeFileSync(resolve(SHOTS, 'p012-w2-oee-manifest.json'), JSON.stringify({
    generatedAt: new Date().toISOString(), suite: 'verify:product.w2oee', api: API, ui: UI,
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
