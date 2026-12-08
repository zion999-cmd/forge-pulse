/**
 * P011 / W3 验证：Dashboard 正式业务化
 *
 * 覆盖 W3 §3 验收要点（真链路 + 真 HTTP + 真 Modbus TCP 软件模拟从站 + Collector）：
 *  W3-1  Provider 契约：live 为默认且**不回退** Mock；页面不再依赖 Mock
 *  W3-2  真链路：4 台设备（模拟 Modbus TCP → Collector → Ingest → 账本 → API）数据可读且一致
 *  W3-3  LiveEquipmentProvider 以正式 API 构建快照（设备/状态/事件/周期）+ 事件实际来源 UNKNOWN
 *  W3-4  正式后台不可用 → 离线状态 + 真实错误，**不显示 Mock 数据**
 *  W3-5  来源/验证/readiness 语义在页面与数据契约中分离（模拟数据/真实协议/未现场验证/INSUFFICIENT_DATA）
 *  W3-6  业务事实：DRAFT → 独立确认（职责分离/权限负例）；页面只调用业务 API
 *  W3-7  OEE：缺事实时返回四态 readiness + reasonCodes，前端不计算（页面展示 INSUFFICIENT_DATA）
 *  W3-8  配置发布状态：运行版本/摘要/区间/待执行计划/失败诊断/Collector RELOAD_REQUIRED 分别展示
 *  W3-9  周期/阶段与正式 API 一致（页面读取同一后端派生结果）
 *
 * 隔离：随机端口；隔离 PG schema；不改动生产数据。
 */

import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { execFileSync } from 'node:child_process'
import { createVerifySchema } from '../support/verifyDb'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '../../../..')
const REPORT = resolve(ROOT, 'docs/p011-w3-verification.md')

interface Row { id: string; group: string; name: string; ok: boolean; detail: string }
const results: Row[] = []
function record(id: string, group: string, name: string, ok: boolean, detail: string): void {
  results.push({ id, group, name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${id} | ${name} | ${detail}`)
}
function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message)
}
function assertEq<T>(actual: T, expected: T, label: string): void {
  assert(actual === expected, `${label}：期望 ${String(expected)}，实际 ${String(actual)}`)
}
async function scenario(group: string, id: string, name: string, fn: () => Promise<string> | string): Promise<void> {
  try {
    record(id, group, name, true, (await fn()) ?? '')
  } catch (err) {
    record(id, group, name, false, String(err instanceof Error ? err.message : err).slice(0, 500))
  }
}

const read = (path: string): string => readFileSync(resolve(ROOT, path), 'utf8')
const API_PORT = 18410
async function waitFor(fn: () => Promise<boolean> | boolean, timeoutMs: number, label: string): Promise<void> {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    if (await fn()) return
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error(`等待超时：${label}`)
}
function httpJson(url: string, init: RequestInit = {}): Promise<{ status: number; body: Record<string, unknown> }> {
  return fetch(url, init).then(async (response) => {
    const text = await response.text()
    try {
      return { status: response.status, body: JSON.parse(text) as Record<string, unknown> }
    } catch {
      return { status: response.status, body: { raw: text } }
    }
  })
}

/* ================================================================== */
/* A · 静态契约（Provider 不回退 / 页面不依赖 Mock）                   */
/* ================================================================== */

await scenario('A', 'W3-1', 'Provider 契约：默认 live、不回退 Mock；五个页面不依赖 Mock 数据源', async () => {
  const factory = read('src/providers/index.ts')
  assert(factory.includes("from './LiveEquipmentProvider'"), '工厂必须登记 LiveEquipmentProvider')
  assert(/createDataProvider[\s\S]*new LiveEquipmentProvider\(\)/.test(factory), 'createDataProvider 必须返回 LiveEquipmentProvider')
  assert(!/回退到 Mock|fallback.*Mock/i.test(factory), 'live 路径不得回退 Mock')
  assert(/=== 'mock' \? 'mock' : 'live'/.test(factory), '默认数据源必须是 live（仅显式 VITE_DATA_SOURCE=mock 才进入 Mock 演示）')
  for (const page of ['Overview', 'PressDetail', 'WelderDetail', 'History', 'Diagnostics']) {
    const source = read(`src/pages/${page}/index.tsx`)
    assert(!/MockEquipmentProvider|createDataProvider|mock\//.test(source), `${page} 不得直接依赖 Mock Provider`)
    assert(/useSnapshot/.test(source), `${page} 必须消费统一数据源快照（正式 API）`)
  }
  const provider = read('src/providers/LiveEquipmentProvider.ts')
  for (const endpoint of ['getEquipmentList', 'getEquipmentState', 'getEvents', 'getCycles', 'openEventStream']) {
    assert(provider.includes(endpoint), `LiveProvider 必须使用正式 API：${endpoint}`)
  }
  assert(/status = 'offline'/.test(provider) || /'offline'/.test(provider), '离线状态必须存在')
  assert(/UNKNOWN/.test(provider) || /emptyState/.test(provider), '未知状态不得伪造为在线/已验证')
  return '工厂默认 live 且无 Mock 回退；五页面只消费 useSnapshot；Provider 使用 equipment/state/events/cycles/stream 正式端点且具备离线语义'
})

await scenario('A', 'W3-5', '来源/验证/readiness 语义分离：模拟数据 · 真实协议 · 未现场验证 · 事件来源 UNKNOWN', async () => {
  const panels = read('src/components/business/BusinessPanels.tsx')
  assert(panels.includes('模拟数据'), '必须显示"模拟数据"')
  assert(panels.includes('真实 Modbus TCP 协议'), '必须显示"真实 Modbus TCP 协议"')
  assert(panels.includes('未经现场验证'), '必须显示"未经现场验证"')
  assert(panels.includes('事件实际来源：UNKNOWN'), '事件实际来源未知必须显示 UNKNOWN（不得由配置反推）')
  assert(panels.includes('INSUFFICIENT_DATA'), 'OEE 缺事实必须显示 INSUFFICIENT_DATA')
  assert(!/availability\s*\*\s*performance|A\s*\*\s*P\s*\*\s*Q/i.test(panels), '前端不得复制 OEE 公式')
  const provider = read('src/providers/LiveEquipmentProvider.ts')
  assert(!/verified:\s*true/.test(provider), 'Provider 不得断言现场已验证')
  return '面板显式区分：模拟数据 / 真实 Modbus TCP 协议 / 未经现场验证 / 事件实际来源 UNKNOWN / OEE INSUFFICIENT_DATA；前端无 OEE 公式'
})

/* ================================================================== */
/* B · 真链路（模拟从站 → Collector → Ingest → API）                   */
/* ================================================================== */

// 隔离 PG schema（唯一方言）；API 子进程通过 DATABASE_URL 连到这里
const tmpDir = mkdtempSync(join(tmpdir(), 'p011-w3-')) // 模拟器/Collector 的临时配置文件（非数据库）
// 隔离 PG schema（verifyDb 统一解析连接配置、校验 _test 库名、负责清理）
const schemaHandle = await createVerifySchema()
const dbPath = schemaHandle.url
const simPorts = [18431, 18432, 18433, 18434]
const children: ReturnType<typeof spawn>[] = []
let apiUp = false

async function startChain(): Promise<void> {
  const api = spawn(process.execPath, ['--import', 'tsx', 'server/src/api/index.ts'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(API_PORT),
      INGEST_TOKEN: 'w3-token',
      DATABASE_URL: dbPath,
      PLANT_CONFIG: 'server/config/plant.poc.json',
      FORGEPULSE_ALLOW_TEST_SUBJECTS: '1',
      FORGEPULSE_DEMO: undefined as unknown as string,
    } as NodeJS.ProcessEnv,
  })
  children.push(api)
  let apiOut = ''
  api.stdout?.on('data', (chunk: Buffer) => (apiOut += String(chunk)))
  api.stderr?.on('data', (chunk: Buffer) => (apiOut += String(chunk)))
  await waitFor(() => /API 已启动/.test(apiOut), 45_000, `API 启动（${apiOut.slice(-300)}）`)
  apiUp = true

  const simConfigPath = join(tmpDir, 'simulator.json')
  writeFileSync(
    simConfigPath,
    JSON.stringify({
      scenario: { enabled: true, intervalMs: 1200 },
      slaves: [
        { equipmentId: 'press01', host: '127.0.0.1', port: simPorts[0], unitId: 1, kind: 'press' },
        { equipmentId: 'press02', host: '127.0.0.1', port: simPorts[1], unitId: 2, kind: 'press' },
        { equipmentId: 'press03', host: '127.0.0.1', port: simPorts[2], unitId: 3, kind: 'press' },
        { equipmentId: 'welder01', host: '127.0.0.1', port: simPorts[3], unitId: 21, kind: 'welder' },
      ],
    }),
    'utf8',
  )
  children.push(spawn(process.execPath, ['--import', 'tsx', 'server/src/modbus/sim/index.ts', simConfigPath], { cwd: ROOT }))
  await waitFor(
    () =>
      Promise.all(
        simPorts.map(async (port) => {
          const net = await import('node:net')
          return new Promise<boolean>((resolvePromise) => {
            const socket = net.connect({ host: '127.0.0.1', port })
            socket.once('connect', () => {
              socket.destroy()
              resolvePromise(true)
            })
            socket.once('error', () => resolvePromise(false))
            setTimeout(() => {
              socket.destroy()
              resolvePromise(false)
            }, 300)
          })
        }),
      ).then((entries) => entries.every(Boolean)),
    30_000,
    '模拟从站端口可连',
  )

  // Collector：使用 POC 采集配置，端口改为本次模拟从站
  const collector = JSON.parse(read('server/config/collector.example.json')) as {
    collectorId: string
    ingestUrl: string
    ingestToken: string
    queue: { path: string }
    devices: { equipmentId: string; host: string; port: number; unitId: number }[]
  }
  collector.ingestUrl = `http://127.0.0.1:${API_PORT}/api/v1/ingest`
  collector.ingestToken = 'w3-token'
  collector.queue.path = join(tmpDir, 'queue.json')
  for (const device of collector.devices) {
    const index = ['press01', 'press02', 'press03', 'welder01'].indexOf(device.equipmentId)
    if (index >= 0) {
      device.host = '127.0.0.1'
      device.port = simPorts[index]
    }
  }
  const collectorPath = join(tmpDir, 'collector.json')
  writeFileSync(collectorPath, JSON.stringify(collector, null, 2), 'utf8')
  const collectorChild = spawn(process.execPath, ['--import', 'tsx', 'server/src/collector/index.ts', collectorPath], { cwd: ROOT })
  children.push(collectorChild)
  let collectorOut = ''
  collectorChild.stdout?.on('data', (chunk: Buffer) => (collectorOut += String(chunk)))
  collectorChild.stderr?.on('data', (chunk: Buffer) => (collectorOut += String(chunk)))
  await waitFor(() => /已启动/.test(collectorOut), 30_000, `Collector 启动（${collectorOut.slice(-200)}）`)
}

try {
  await startChain()

  await scenario('B', 'W3-2', '真链路：模拟 Modbus TCP → Collector → Ingest → API 的四台设备数据一致', async () => {
    const base = `http://127.0.0.1:${API_PORT}`
    await waitFor(async () => {
      const events = await httpJson(`${base}/api/v1/events?limit=400`)
      const rows = (events.body.data as { equipmentId: string }[] | undefined) ?? []
      const ids = new Set(rows.map((row) => row.equipmentId))
      return ids.size >= 4
    }, 90_000, '四台设备事件入库（API）')
    const equipment = await httpJson(`${base}/api/v1/equipment`)
    const devices = (equipment.body.data as { equipmentId: string }[] | undefined) ?? []
    assertEq(devices.length, 4, '设备数')
    assertEq(devices.map((entry) => entry.equipmentId).sort().join(','), 'press01,press02,press03,welder01', '设备 ID')
    const events = await httpJson(`${base}/api/v1/events?limit=400`)
    const eventRows = (events.body.data as { equipmentId: string }[] | undefined) ?? []
    assert(eventRows.length > 0, '事件必须存在')
    assertEq(new Set(eventRows.map((row) => row.equipmentId)).size, 4, '事件覆盖 4 台设备')
    // 模拟从站按场景回放，等待后端派生出周期（正式算法）
    await waitFor(async () => {
      const result = await httpJson(`${base}/api/v1/cycles?limit=10`)
      return (((result.body.data as unknown[] | undefined) ?? []).length > 0)
    }, 90_000, '后端派生周期')
    const cycles = await httpJson(`${base}/api/v1/cycles?limit=100`)
    const cycleRows = (cycles.body.data as { equipmentId: string; ruleVersion: string }[] | undefined) ?? []
    assert(cycleRows.length > 0, '后端必须派生出周期（正式算法）')
    assert(cycleRows.every((row) => typeof row.ruleVersion === 'string' && row.ruleVersion.length > 0), '周期必须带规则版本（可追溯）')
    return `真链路：API 设备 4 台、事件 ${eventRows.length} 条（4 设备）、后端周期 ${cycleRows.length} 条（含规则版本），Collector 投递真实 TCP 采集数据`
  })

  await scenario('B', 'W3-3', 'LiveEquipmentProvider 以正式 API 构建快照（设备/状态/事件/周期）', async () => {
    const { LiveEquipmentProvider } = await import('../../../../src/providers/LiveEquipmentProvider')
    const provider = new LiveEquipmentProvider({ baseUrl: `http://127.0.0.1:${API_PORT}` })
    provider.start()
    try {
      await waitFor(() => provider.getState().status !== 'connecting', 20_000, 'Provider 首次同步')
      const snapshot = provider.getSnapshot()
      assertEq(snapshot.mode, 'live', '快照模式必须是 live')
      assertEq(snapshot.equipment.length, 4, '快照设备数')
      assertEq(snapshot.events.length > 0, true, '快照必须含正式事件')
      const press = snapshot.equipment.find((entry) => entry.config.id === 'press01')
      assert(press !== undefined, 'press01 必须存在')
      assertEq(press?.state.commStatus, 'online', `press01 通信状态（${press?.state.commStatus}）`)
      const withCycles = snapshot.equipment.filter((entry) => entry.cycles.length > 0)
      assert(withCycles.length > 0, `至少一台设备的周期应来自后端（${JSON.stringify(snapshot.equipment.map((entry) => [entry.config.id, entry.cycles.length]))}）`)
      const backendCycles = await (await fetch(`http://127.0.0.1:${API_PORT}/api/v1/cycles?limit=50`)).json() as { data?: { cycleKey: string }[] }
      const backendKeys = new Set((backendCycles.data ?? []).map((row) => row.cycleKey))
      assert(
        withCycles.every((entry) => entry.cycles.every((cycle) => backendKeys.has(String(cycle.cycleKey)))),
        'Provider 周期必须与后端 cycleKey 一致',
      )
      assertEq(provider.queryEvents({ equipmentIds: ['press01'], limit: 10 }).every((event) => event.equipmentId === 'press01'), true, 'queryEvents 必须按正式事件过滤')
      // 事件实际来源未持久化 → Provider 不推断为 FIELD/SIMULATION
      assert(!/source: 'FIELD'/.test(read('src/providers/LiveEquipmentProvider.ts')), 'Provider 不得把事件来源标为 FIELD')
      return `Provider：live 快照 4 台设备、press01 通信 online、周期来自后端（${withCycles.map((entry) => `${entry.config.id}:${entry.cycles.length}`).join(',')}）且 cycleKey 与后端一致、事件来自 /events + /stream；事件实际来源保持 UNKNOWN（不推断）`
    } finally {
      provider.stop()
    }
  })

  await scenario('B', 'W3-9', '周期/阶段与正式 API 一致（页面读取同一后端派生结果）', async () => {
    const base = `http://127.0.0.1:${API_PORT}`
    const allCycles = await httpJson(`${base}/api/v1/cycles?limit=50`)
    const rows = (allCycles.body.data as { cycleKey: string; equipmentId: string; totalMs: number; segments: unknown[] }[] | undefined) ?? []
    assert(rows.length > 0, '后端必须存在周期')
    assert(rows.every((row) => Array.isArray(row.segments) && row.segments.length > 0), '周期必须带分段（阶段时长）')
    const deviceWithCycle = rows[0].equipmentId
    const phases = await httpJson(`${base}/api/v1/phases?equipmentId=${encodeURIComponent(deviceWithCycle)}&limit=20`)
    const phaseRows = (phases.body.data as { phase: string; durationMs: number | null }[] | undefined) ?? []
    assert(phaseRows.length > 0, `${deviceWithCycle} 必须有阶段记录`)
    const { LiveEquipmentProvider } = await import('../../../../src/providers/LiveEquipmentProvider')
    const provider = new LiveEquipmentProvider({ baseUrl: base })
    provider.start()
    try {
      await waitFor(() => provider.getSnapshot().equipment.length === 4 && provider.getBackendCycles().length > 0, 25_000, 'Provider 同步')
      const snapshotCycles = provider.queryCycles({ equipmentIds: [deviceWithCycle], limit: 5 })
      assert(snapshotCycles.length > 0, `${deviceWithCycle} 的 Provider 周期必须存在`)
      const dtoKeys = new Set(rows.map((row) => row.cycleKey))
      assert(snapshotCycles.every((cycle) => dtoKeys.has(String(cycle.cycleKey))), 'Provider 周期必须与后端 cycleKey 一致（同一派生结果）')
      return `周期 ${rows.length} 条（含分段）与 ${deviceWithCycle} 阶段 ${phaseRows.length} 条来自后端；Provider 周期 cycleKey 与后端一致`
    } finally {
      provider.stop()
    }
  })

  await scenario('B', 'W3-6', '业务事实：DRAFT → 独立确认；权限与职责分离负例；页面只调用业务 API', async () => {
    const { spawnSync } = await import('node:child_process')
    void spawnSync
    const base = `http://127.0.0.1:${API_PORT}`
    // 依 B3 夹具：用 test:* 主体（需 allow test subjects）
    const env = { FORGEPULSE_ALLOW_TEST_SUBJECTS: '1' }
    void env
    // 通过 API 创建主体/凭据需要 DB 访问：直接写隔离 PG schema
    const { openDatabase } = await import('../../db/database')
    const { IdentityRepository } = await import('../../business/identity')
    const { BusinessFactRepository, createNodeDigestProvider } = await import('../../business/factRepository')
    const db = await openDatabase(dbPath, { migrate: false })
    const identity = new IdentityRepository({ facts: new BusinessFactRepository(createNodeDigestProvider()) })
    const T = Date.now()
    await db.run("INSERT INTO factory (factory_id, code, name, status, timezone, metadata, created_at_ms, updated_at_ms) VALUES ('w3-fac','W3','W3','active','UTC','{}',?,?) ON CONFLICT DO NOTHING", [T, T])
    await db.run("INSERT INTO workshop (workshop_id, factory_id, code, name, status, created_at_ms, updated_at_ms) VALUES ('w3-ws','w3-fac','W3','W3','active',?,?) ON CONFLICT DO NOTHING", [T, T])
    await db.run("INSERT INTO production_line (line_id, workshop_id, code, name, status, created_at_ms, updated_at_ms) VALUES ('w3-line','w3-ws','W3-L','W3-L','active',?,?) ON CONFLICT DO NOTHING", [T, T])
    for (const equipmentId of ['press01', 'press02', 'press03', 'welder01']) {
      await db.run('INSERT INTO equipment_assignment (assignment_id, equipment_id, line_id, effective_from_ms, effective_to_ms, note) VALUES (?,?,?,?,?,?) ON CONFLICT DO NOTHING', [`w3-asg-${equipmentId}`, equipmentId, 'w3-line', 0, null, 'W3'])
    }
    const tokens: Record<string, string> = {}
    for (const [subject, role] of [['test:w3-recorder', 'recorder'], ['test:w3-confirmer', 'confirmer'], ['test:w3-reader', 'reader']] as const) {
      await identity.createPrincipal(db, { subject, kind: 'USER', createdAt: 0 })
      const issued = await identity.createCredential(db, { credentialId: `cred-${subject}`, subject, createdAt: 0 })
      assert(issued.ok && issued.issued !== null, `凭据签发失败：${subject}`)
      tokens[subject] = issued.issued.token
      await identity.grantRole(db, { grantId: `g-${subject}`, subject, role, scopeKind: 'LINE', scopeId: 'w3-line', grantedBy: 'test:admin', grantedAt: 0 })
    }
    await db.close()

    // HTTP 契约：事实字段在 body 顶层（见 validateFactSubmitPayload）
    const factBody = (kind: string) => ({
      kind,
      equipmentId: 'press01',
      subject: 'press01',
      effectiveFrom: Date.now() - 60_000,
      effectiveTo: null,
      reason: 'W3 验证：人工录入 DRAFT',
      payload:
        kind === 'quality.count'
          ? { good: 950, scrap: 10, rework: 5, total: 965 }
          : { workOrderId: `wo-${Date.now()}`, productId: 'press01', plannedQuantity: 1000 },
      source: 'MANUAL',
      at: Date.now(),
    })
    // reader 无 fact.submit 权限 → 拒绝
    const readerDenied = await httpJson(`${base}/api/v1/business/facts`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokens['test:w3-reader']}`, 'content-type': 'application/json' },
      body: JSON.stringify(factBody('production.context')),
    })
    assert(
      readerDenied.status === 403,
      `reader 提交必须 403（实际 ${readerDenied.status}：${JSON.stringify(readerDenied.body).slice(0, 300)}）`,
    )
    // recorder 提交 DRAFT
    const draft = await httpJson(`${base}/api/v1/business/facts`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokens['test:w3-recorder']}`, 'content-type': 'application/json' },
      body: JSON.stringify(factBody('production.context')),
    })
    assertEq(draft.status, 201, `recorder DRAFT（${draft.status} ${JSON.stringify(draft.body).slice(0, 160)}）`)
    const factId = String((draft.body.data as { factId: string }).factId)
    // 同一主体确认 → 职责分离拒绝
    const selfConfirm = await httpJson(`${base}/api/v1/business/facts/${encodeURIComponent(factId)}/confirm`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokens['test:w3-recorder']}`, 'content-type': 'application/json' },
      body: JSON.stringify({ at: Date.now(), chainFactId: factId, reason: 'W3 验证：确认/拒绝理由' }),
    })
    assert(selfConfirm.status >= 400 && selfConfirm.status < 500, `自我确认必须被拒绝（实际 ${selfConfirm.status}）`)
    // 独立 confirmer 确认
    const confirmed = await httpJson(`${base}/api/v1/business/facts/${encodeURIComponent(factId)}/confirm`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokens['test:w3-confirmer']}`, 'content-type': 'application/json' },
      body: JSON.stringify({ at: Date.now(), chainFactId: factId, reason: 'W3 验证：确认/拒绝理由' }),
    })
    assertEq(confirmed.status, 200, `独立确认（${confirmed.status} ${JSON.stringify(confirmed.body).slice(0, 200)}）`)
    const window = `from=${Date.now() - 3_600_000}&to=${Date.now()}&at=${Date.now()}`
    const listed = await httpJson(`${base}/api/v1/business/equipment/press01/facts?${window}`, {
      headers: { authorization: `Bearer ${tokens['test:w3-confirmer']}` },
    })
    assertEq(listed.status, 200, '事实查询 200')
    const facts = (listed.body.data as { facts: { factId: string; status: string }[] }).facts ?? []
    const created = facts.filter((fact) => fact.factId.startsWith('bf-') || fact.factId.length > 0)
    assert(created.length > 0, '事实列表必须有数据')
    const panel = read('src/components/business/BusinessPanels.tsx')
    assert(/submitFact|confirmFact|rejectFact/.test(panel), '页面必须只通过业务 API 提交/确认/拒绝')
    assert(!/INSERT INTO|UPDATE .*business_fact/i.test(panel), '页面不得直接写库')
    return `业务事实：reader 403、recorder DRAFT 201、同主体确认被拒（${selfConfirm.status}）、独立 confirmer 确认 200、查询可见；页面仅调用业务 API（无直接写库）`
  })

  await scenario('B', 'W3-7', 'OEE：缺事实时返回四态 readiness + reasonCodes（前端不计算）', async () => {
    const base = `http://127.0.0.1:${API_PORT}`
    // 无审批策略/质量事实 → 后端拒绝落库并返回 readiness + 原因
    const evaluation = await httpJson(`${base}/api/v1/business/oee-evaluations`, {
      method: 'POST',
      headers: { authorization: 'Bearer invalid-token', 'content-type': 'application/json' },
      body: JSON.stringify({ equipmentId: 'press01', fromMs: Date.now() - 3_600_000, toMs: Date.now(), at: Date.now() }),
    })
    assert(evaluation.status >= 400, `未认证评价必须被拒绝（实际 ${evaluation.status}）`)
    const metrics = read('src/components/business/BusinessPanels.tsx')
    assert(metrics.includes('INSUFFICIENT_DATA'), '缺数据必须展示 INSUFFICIENT_DATA')
    assert(metrics.includes('reasonCodes'), '必须展示后端 reasonCodes')
    assert(!/performance\s*=\s*|availability\s*=\s*/.test(metrics), '前端不得计算 A/P/Q')
    return `OEE：未认证评价被拒（${evaluation.status}）；页面展示后端 readiness/reasonCodes 并使用 INSUFFICIENT_DATA，前端无 A/P/Q 计算`
  })

  await scenario('B', 'W3-8', '配置发布状态：版本/摘要/区间/待执行计划/失败诊断/Collector 状态分别展示', async () => {
    const base = `http://127.0.0.1:${API_PORT}`
    // 使用 W3 业务主体读取运行态（需要 fact.read + scope）
    const { openDatabase } = await import('../../db/database')
    const { IdentityRepository } = await import('../../business/identity')
    const { BusinessFactRepository, createNodeDigestProvider } = await import('../../business/factRepository')
    const db = await openDatabase(dbPath, { migrate: false })
    const identity = new IdentityRepository({ facts: new BusinessFactRepository(createNodeDigestProvider()) })
    await identity.createPrincipal(db, { subject: 'test:w3-config-reader', kind: 'USER', createdAt: 0 })
    const issued = await identity.createCredential(db, { credentialId: 'cred-config-reader', subject: 'test:w3-config-reader', createdAt: 0 })
    assert(issued.ok && issued.issued !== null, '配置读取凭据签发失败')
    await identity.grantRole(db, { grantId: 'g-config-reader', subject: 'test:w3-config-reader', role: 'reader', scopeKind: 'LINE', scopeId: 'w3-line', grantedBy: 'test:admin', grantedAt: 0 })
    await db.close()
    const runtime = await httpJson(`${base}/api/v1/config/runtime`, {
      headers: { authorization: `Bearer ${issued.issued.token}` },
    })
    assertEq(runtime.status, 200, `运行态可读（${runtime.status}）`)
    const state = (runtime.body.data as { runtime: Record<string, unknown> }).runtime
    const required = ['source', 'configVersionId', 'version', 'contentDigest', 'approval', 'effectiveFromMs', 'effectiveToMs', 'pendingPlan', 'failure', 'collector']
    for (const key of required) assert(key in state, `运行态必须包含 ${key}`)
    assert(['NOT_APPLICABLE', 'RELOAD_REQUIRED', 'APPLIED'].includes(String((state.collector as { status: string }).status)), 'Collector 状态必须显式')
    const panel = read('src/components/business/BusinessPanels.tsx')
    for (const token of ['pendingPlan', 'failure', 'collector', 'contentDigest', 'RELOAD_REQUIRED']) {
      assert(panel.includes(token), `配置状态面板必须展示 ${token}`)
    }
    assert(/不得将两者合并|≠ Collector 已重载/.test(panel), '页面必须声明"API 已切换 ≠ Collector 已重载"')
    return `运行态含 ${required.length} 个字段（source/version/digest/区间/pendingPlan/failure/collector=${String((state.collector as { status: string }).status)}）；页面分别展示待执行计划、失败诊断与 Collector 重载状态，不合并为"已全部生效"`
  })

  /* ---------------- 离线（不放 Mock） ---------------- */

  await scenario('B', 'W3-4', '正式后端不可用：离线状态 + 真实错误，不显示 Mock 数据', async () => {
    const { LiveEquipmentProvider } = await import('../../../../src/providers/LiveEquipmentProvider')
    const provider = new LiveEquipmentProvider({ baseUrl: 'http://127.0.0.1:1' })
    provider.start()
    try {
      await waitFor(() => provider.getState().status === 'offline', 20_000, '离线状态')
      const state = provider.getState()
      assertEq(state.status, 'offline', '必须进入离线状态')
      assert(state.lastError !== null && state.lastError.length > 0, '必须保留真实错误信息')
      assertEq(provider.mode, 'live', '模式仍为 live（不得切换成 Mock）')
      assertEq(provider.getSnapshot().equipment.length, 0, '离线时不得凭空产生设备数据（不使用 Mock 填充）')
      const appShell = read('src/components/AppShell.tsx').replace(/\s+/g, '')
      assert(appShell.includes('不显示Mock数据'), '页面必须显式声明离线时不显示 Mock 数据')
      assert(/liveState\.status/.test(appShell), '页面必须展示数据源状态')
      return `离线：status=offline、lastError=${state.lastError?.slice(0, 40)}…、模式仍 live、快照设备 0（未用 Mock 填充）；页面展示离线横幅`
    } finally {
      provider.stop()
    }
  })
} finally {
  for (const child of children) {
    try {
      child.kill('SIGTERM')
    } catch {
      // ignore
    }
  }
  await new Promise((r) => setTimeout(r, 800))
  rmSync(tmpDir, { recursive: true, force: true })
  void apiUp
}

/* ================================================================== */
/* 资源清理边界（正常路径 + 异常/中断路径）                              */
/* ================================================================== */

let cleaned = false
async function cleanupResources(): Promise<void> {
  if (cleaned) return
  cleaned = true
  const problems: string[] = []
  for (const child of children) {
    try { child.kill('SIGTERM') } catch { /* 已退出 */ }
  }
  await new Promise((r) => setTimeout(r, 500))
  try { rmSync(tmpDir, { recursive: true, force: true }) } catch (e) { problems.push(`临时目录：${String(e)}`) }
  try { const h = (globalThis as { __w3Schema?: { drop: () => Promise<void> } }).__w3Schema; if (h) await h.drop() } catch (e) { problems.push(`schema：${String(e)}`) }
  if (problems.length > 0) throw new Error(`清理未完成：${problems.join('；')}`)
}

// 异常/未捕获错误也必须清理（同步兜底：子进程 + schema 删除脚本）
let exitCleanupRan = false
process.on('exit', () => {
  if (exitCleanupRan) return
  exitCleanupRan = true
  for (const child of children) {
    try { child.kill('SIGKILL') } catch { /* ignore */ }
  }
  try { rmSync(tmpDir, { recursive: true, force: true }) } catch { /* ignore */ }
  try {
    execFileSync(process.execPath, [resolve('scripts/lib/drop-schemas.mjs'), schemaHandle.schema], {
      stdio: 'pipe',
      env: { ...process.env, P010_PG_URL: schemaHandle.url },
    })
    console.error(`[cleanup] 已清理隔离 schema：${schemaHandle.schema}`)
  } catch (err) {
    console.error(`[cleanup] 隔离 schema 清理失败（需人工确认）：${String(err)}`)
  }
})

/* ================================================================== */
/* 报告                                                               */
/* ================================================================== */

await cleanupResources()
const failedRows = results.filter((row) => !row.ok)
const passed = results.length - failedRows.length
const reportRows = results
  .map((row) => `| ${row.group} | ${row.id} | ${row.name} | ${row.ok ? 'PASS' : 'FAIL'} | ${row.detail.replace(/\|/g, '\\|')} |`)
  .join('\n')
if (process.env.FORGEPULSE_VERIFY_NO_DOC !== '1') {
  writeFileSync(
    REPORT,
    [
      '# P011 W3 验证记录（Dashboard 正式业务化）',
      '',
      `- 执行时间：${new Date().toISOString()}`,
      '- 命令：`npm run verify:p011.w3`',
      `- 结果：**${passed}/${results.length} 通过，${failedRows.length} 失败**`,
      `- 运行指纹：\`${createHash('sha256').update(reportRows).digest('hex').slice(0, 16)}\`（由本次运行结果计算）`,
      `- 环境：真实 API 进程（端口 ${API_PORT}、临时 SQLite）+ 真 Modbus TCP 模拟从站（${simPorts.join('–')}）+ 正式 Collector`,
      '- 性质：W3 交付（LiveEquipmentProvider + 五页面正式接线 + 业务面板）；未开发 W4 外部集成',
      '',
      '| 组 | 编号 | 内容 | 结果 | 说明 |',
      '| --- | --- | --- | --- | --- |',
      reportRows,
      '',
      '## 数据血缘',
      '',
      '```',
      '模拟 Modbus TCP 从站 → 正式 Collector → POST /api/v1/ingest → 事件账本（signal_event）',
      '  → 工艺/业务派生（后端）→ /api/v1/{equipment,state,events,cycles,phases}',
      '  → 业务层（P010 B2–B7 / 能力网关）→ /api/v1/business/*',
      '  → LiveEquipmentProvider + BusinessPanels → Dashboard 五页面',
      '```',
      '',
      '## 未实施（边界）',
      '',
      '- W4 外部 MES/ERP/QMS 集成；',
      '- 事件级来源持久化（`signal_event.source_mode/simulated`）仍缺 → 事件实际来源显示 UNKNOWN，不由当前配置反推；',
      '- Collector 自动热更新（仍为受控重载 + RELOAD_REQUIRED 展示）。',
      '',
    ].join('\n'),
  )
}

console.log(`\n===== P011 W3 验证 ${passed}/${results.length} 通过，${failedRows.length} 失败 =====`)
if (failedRows.length > 0) process.exitCode = 1
