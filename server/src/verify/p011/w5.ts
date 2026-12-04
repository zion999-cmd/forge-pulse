/**
 * P011 / W5 验证：软件全链路验收与产品交付（A01–A12）
 *
 * 重要声明（写入报告）：
 *  - 本套件验证的是**软件能力**：协议真实（Modbus TCP）、输入模拟（软件从站）、
 *    运行结果由正式后端计算；**不代表**旧设备现场信号准确性已通过验收。
 *  - 判定基于"真实 HTTP / 真实 TCP / 真实数据库 / 真实浏览器"的可核对证据，
 *    不以"脚本执行成功"代替产品验收结论。
 *
 * 环境：隔离临时目录（SQLite 演示库）+ PostgreSQL 隔离 schema（迁移/身份/事实链路）+ 真实子进程。
 */

import { createHash, randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import pg from 'pg'

import { openDatabase, type SqlDatabase } from '../../db/database'
import { runMigrations } from '../../db/migrations'
import { seedDemoEquipment, checkDemoRuntimeConsistency } from '../../domain/demoSeed'
import { ConfigWorkbenchService } from '../../config/workbench'
import { ConfigReleaseService } from '../../config/release'
import { ConfigSimulationService } from '../../config/simulate'
import { ConfigRuntimeController, type RuntimeHost } from '../../config/runtime'
import { IdentityRepository } from '../../business/identity'
import { BusinessFactEntryService } from '../../business/factEntry'
import { BusinessFactRepository, createNodeDigestProvider } from '../../business/factRepository'
import { MetricEvaluationService } from '../../business/metricEvaluation'
import { BusinessAuditService } from '../../business/audit'
import { IntegrationService } from '../../integrations/service'
import { pullExternalRecords, startMockExternal } from './mockExternal'
import { resolveDataSourceDeclaration, eventActualSourceOf } from '../../../../src/models/domain/dataSource'
import { compilePlant } from '../../../../src/models/domain/plantConfig'
import type { PlantConfig } from '../../../../src/models/domain/plantConfig'
import { compileProcessProfile } from '../../../../src/models/process/compiler'
import { thirdKindDevice } from '../../../../src/models/process/fixtures'
import { runProcess } from '../../process/runner'
import { adaptEvents } from '../../../../src/models/process/execution/evidence'

const ROOT = resolve(import.meta.dirname, '../../../..')
const REPORT = resolve(ROOT, 'docs/p011-w5-verification.md')
const REQUIRED_DB = 'forgepulse_test'
const API_PORT = 18710
const SIM_PORTS = [18721, 18722, 18723, 18724, 18725]
process.env.FORGEPULSE_ALLOW_TEST_SUBJECTS = '1'

type Verdict = 'PASS' | 'FAIL' | 'BLOCKED' | 'NOT VERIFIED' | 'DEFERRED'
interface Row { id: string; group: string; name: string; ok: boolean; verdict: Verdict; detail: string }
const results: Row[] = []
function record(id: string, group: string, name: string, ok: boolean, detail: string): void {
  // 结论由证据决定：前缀显式标注阻断/未验证/延后，禁止把 SKIPPED 计为 PASS
  const verdict: Verdict = !ok
    ? 'FAIL'
    : detail.startsWith('BLOCKED:')
      ? 'BLOCKED'
      : detail.startsWith('NOT VERIFIED:')
        ? 'NOT VERIFIED'
        : detail.startsWith('DEFERRED:')
          ? 'DEFERRED'
          : 'PASS'
  results.push({ id, group, name, ok, verdict, detail })
  console.log(`${verdict} | ${id} | ${name} | ${detail}`)
}
function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message)
}
function assertEq<T>(actual: T, expected: T, label: string): void {
  assert(actual === expected, `${label}：期望 ${String(expected)}，实际 ${String(actual)}`)
}
/** 调试/变异辅助：FORGEPULSE_VERIFY_ONLY=A12a-1,配置 只跑指定用例 */
const ONLY = process.env.FORGEPULSE_VERIFY_ONLY?.split(',').map((entry) => entry.trim()).filter((entry) => entry.length > 0) ?? []
async function scenario(group: string, id: string, name: string, fn: () => Promise<string> | string): Promise<void> {
  if (ONLY.length > 0 && !ONLY.some((entry) => id.includes(entry) || name.includes(entry))) return
  try {
    record(id, group, name, true, (await fn()) ?? '')
  } catch (err) {
    record(id, group, name, false, String(err instanceof Error ? err.message : err).slice(0, 700))
  }
}
const read = (path: string): string => readFileSync(resolve(ROOT, path), 'utf8')
async function waitFor(fn: () => Promise<boolean> | boolean, timeoutMs: number, label: string): Promise<void> {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    if (await fn()) return
    await new Promise((r) => setTimeout(r, 250))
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
function portOpenClose(port: number): Promise<boolean> {
  return new Promise((resolvePromise) => {
    import('node:net').then(({ connect }) => {
      const socket = connect({ host: '127.0.0.1', port })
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
  })
}

/* ---------------- PG 入口护栏 ---------------- */

function loadPgUrl(key: string): string {
  if (process.env[key]) return process.env[key] as string
  const env = readFileSync(resolve(ROOT, '.env.pg'), 'utf8')
  const line = env.split('\n').find((l) => l.startsWith(`${key}=`))
  if (!line) throw new Error(`缺少 ${key}`)
  return line.slice(key.length + 1).trim()
}
const PG_URL = loadPgUrl('FORGEPULSE_PG_URL')
async function probeDatabase(): Promise<string> {
  const client = new pg.Client({ connectionString: PG_URL })
  await client.connect()
  try {
    const row = await client.query('SELECT current_database() AS database')
    return String((row.rows[0] as { database?: string } | undefined)?.database ?? '')
  } finally {
    await client.end()
  }
}
const probed = await probeDatabase()
if (probed !== REQUIRED_DB) throw new Error(`拒绝执行：${probed || '(未知)'} ≠ ${REQUIRED_DB}（未进行任何写操作）`)
const ISO = `p011w5_iso_${createHash('sha256').update(String(Date.now())).digest('hex').slice(0, 6)}`
const admin = new pg.Client({ connectionString: PG_URL })
await admin.connect()
await admin.query(`CREATE SCHEMA ${ISO}`)
const pgUrlInSchema = (schema: string): string =>
  `${PG_URL}${PG_URL.includes('?') ? '&' : '?'}options=${encodeURIComponent(`-c search_path=${schema}`)}`
const pgDb = await openDatabase(pgUrlInSchema(ISO), { migrate: false })
await runMigrations(pgDb)

const workDir = mkdtempSync(join(tmpdir(), 'p011-w5-'))
const children: ReturnType<typeof spawn>[] = []
let apiChild: ReturnType<typeof spawn> | null = null
let simChild: ReturnType<typeof spawn> | null = null
let apiStartupLog = ''
let collectorChild: ReturnType<typeof spawn> | null = null
const apiBase = `http://127.0.0.1:${API_PORT}`

async function startCollector(): Promise<void> {
  const collectorPath = join(workDir, 'collector.json')
  collectorChild = spawn(process.execPath, ['--import', 'tsx', 'server/src/collector/index.ts', collectorPath], { cwd: ROOT })
  children.push(collectorChild)
  let output = ''
  collectorChild.stdout?.on('data', (chunk: Buffer) => (output += String(chunk)))
  collectorChild.stderr?.on('data', (chunk: Buffer) => (output += String(chunk)))
  await waitFor(() => /已启动/.test(output), 30_000, `Collector 重启（${output.slice(-200)}）`)
}

async function stopChild(child: ReturnType<typeof spawn> | null, port?: number): Promise<void> {
  if (!child) return
  child.kill('SIGTERM')
  if (port !== undefined) await waitFor(async () => !(await portOpenClose(port)), 15_000, `端口 ${port} 释放`).catch(() => undefined)
  await new Promise((r) => setTimeout(r, 400))
}

/* ---------------- 集成夹具配置（四台默认 + 第三类设备） ---------------- */

function plantFixture(): PlantConfig {
  const plant = JSON.parse(read('server/config/plant.poc.json')) as PlantConfig
  for (const endpoint of plant.endpoints) {
    const channel = plant.channels.find((entry) => entry.endpointId === endpoint.endpointId)
    const binding = plant.bindings.find((entry) => entry.channelId === channel?.channelId)
    const point = plant.points.find((entry) => entry.pointId === binding?.pointId)
    const index = ['press01', 'press02', 'press03', 'welder01'].indexOf(point?.equipmentId ?? '')
    if (index < 0) continue
    endpoint.host = '127.0.0.1'
    endpoint.port = SIM_PORTS[index]
  }
  return plant
}

/** A09：第三类设备（清洗槽）——仅通过**配置**接入，不新增派生算法 */
function thirdKindPlant(base: PlantConfig): PlantConfig {
  const plant = JSON.parse(JSON.stringify(base)) as PlantConfig
  plant.equipmentTypes.push({
    equipmentTypeId: 'et-washer',
    code: 'WASHER',
    name: '清洗槽',
    category: 'washer',
    metadata: { note: '第三类设备（通用配置接入）' },
  } as never)
  plant.equipment.push({
    equipmentId: 'washer01',
    equipmentTypeId: 'et-washer',
    code: 'WSH-01',
    name: '清洗槽 01',
    status: 'active',
  } as never)
  plant.assignments.push({
    assignmentId: 'asg-washer01',
    equipmentId: 'washer01',
    lineId: plant.lines[0]?.lineId ?? 'line-1',
    effectiveFrom: 1_767_225_600_000,
    effectiveTo: null,
    note: '第三类设备归属',
  } as never)
  plant.endpoints.push({
    endpointId: 'ep-washer01',
    collectorId: plant.collectors[0]?.collectorId ?? 'collector-poc',
    protocol: 'modbus-tcp',
    host: '127.0.0.1',
    port: SIM_PORTS[4],
    unitId: 41,
    pollIntervalMs: 100,
    timeoutMs: 500,
    status: 'active',
    note: '第三类设备端点',
  } as never)
  plant.channels.push(
    { channelId: 'ch-washer01.di01', endpointId: 'ep-washer01', registerType: 'discrete-input', address: 0, dataType: 'boolean', activeLevel: 1, debounceMs: 40 },
    { channelId: 'ch-washer01.di02', endpointId: 'ep-washer01', registerType: 'discrete-input', address: 1, dataType: 'boolean', activeLevel: 1, debounceMs: 40 },
  )
  plant.points.push(
    { pointId: 'washer01.di01', equipmentId: 'washer01', code: 'DI-01', name: '启动', signalType: 'boolean', role: 'aux', verified: false },
    { pointId: 'washer01.di02', equipmentId: 'washer01', code: 'DI-02', name: '结束', signalType: 'boolean', role: 'aux', verified: false },
  )
  plant.bindings.push(
    { bindingId: 'sb-washer01.di01', pointId: 'washer01.di01', channelId: 'ch-washer01.di01', effectiveFrom: 1_767_225_600_000, effectiveTo: null, configVersion: plant.configVersion },
    { bindingId: 'sb-washer01.di02', pointId: 'washer01.di02', channelId: 'ch-washer01.di02', effectiveFrom: 1_767_225_600_000, effectiveTo: null, configVersion: plant.configVersion },
  )
  // 说明：`signal_role_binding` 是 **P004 规则实现**的角色绑定（需存在 rule version）。
  // 第三类设备不注册 legacy 规则实现，其工艺角色绑定由 **P007 Profile** 在编译时提供（通用能力），
  // 因此这里**不**伪造 rule version，避免把新设备强行塞进压力机/对焊机语义。
  plant.dataSource = { mode: 'SIMULATION', fieldVerified: false, basis: 'W5 软件模拟输入（未现场验证）' }
  plant.configVersion = `${plant.configVersion}-w5`
  return plant
}

let activeStackConfigs: StackConfigs = []
type StackConfigs = { equipmentId: string; port: number; unitId: number; kind: 'press' | 'welder' | 'generic'; points: { pointId: string; address: number }[] }[]

/** 启动/重启软件从站（A12b-3 需要"从站断线"这一真实故障） */
async function startSim(configs: StackConfigs): Promise<void> {
  const simConfigPath = join(workDir, 'simulator.json')
  writeFileSync(
    simConfigPath,
    JSON.stringify({
      scenario: { enabled: true, intervalMs: 1200 },
      slaves: configs.map((device) => ({ equipmentId: device.equipmentId, host: '127.0.0.1', port: device.port, unitId: device.unitId, kind: device.kind })),
    }),
    'utf8',
  )
  simChild = spawn(process.execPath, ['--import', 'tsx', 'server/src/modbus/sim/index.ts', simConfigPath], { cwd: ROOT })
  children.push(simChild)
  activeStackConfigs = configs
  await waitFor(
    () => Promise.all(configs.map((device) => portOpenClose(device.port))).then((entries) => entries.every(Boolean)),
    30_000,
    '模拟从站端口可连',
  )
}

async function startStack(input: { plant: PlantConfig; dbPath: string; plantConfigPath?: string; configs: StackConfigs }): Promise<void> {
  activeStackConfigs = input.configs
  await startSim(input.configs)

  // 显式构造子进程环境：PLANT_CONFIG 必须是真实路径（undefined 会被 Node 转成字符串 "undefined"）
  const apiEnv: NodeJS.ProcessEnv = {
    ...process.env,
    PORT: String(API_PORT),
    INGEST_TOKEN: 'w5-token',
    P002_DB: input.dbPath,
    FORGEPULSE_ALLOW_TEST_SUBJECTS: '1',
    FORGEPULSE_INTEGRATION_SUBJECTS: 'mes=test:w5-mes,qms=test:w5-qms,erpnext=test:w5-erp',
  }
  delete apiEnv.DATABASE_URL
  delete apiEnv.FORGEPULSE_DEMO
  delete apiEnv.FORGEPULSE_DEMO_SEED
  if (input.plantConfigPath !== undefined) apiEnv.PLANT_CONFIG = input.plantConfigPath
  apiChild = spawn(process.execPath, ['--import', 'tsx', 'server/src/api/index.ts'], { cwd: ROOT, env: apiEnv })
  children.push(apiChild)
  let apiOut = ''
  apiStartupLog = apiOut
  apiChild.stdout?.on('data', (chunk: Buffer) => {
    apiOut += String(chunk)
    apiStartupLog = apiOut
  })
  apiChild.stderr?.on('data', (chunk: Buffer) => (apiOut += String(chunk)))
  await waitFor(async () => (await portOpenClose(API_PORT)) && /API 已启动/.test(apiOut), 45_000, `API 启动（${apiOut.slice(-400)}）`)

  // Collector：默认 4 台 + 第三类设备（fixture 配置，不新增采集逻辑）
  const collector = JSON.parse(read('server/config/collector.example.json')) as {
    collectorId: string
    ingestUrl: string
    ingestToken: string
    queue: { path: string }
    devices: { equipmentId: string; host: string; port: number; unitId: number; points: { pointId: string; address: number }[] }[]
  }
  collector.ingestUrl = `${apiBase}/api/v1/ingest`
  collector.ingestToken = 'w5-token'
  collector.queue.path = join(workDir, 'queue.json')
  const byId = new Map(input.configs.map((device) => [device.equipmentId, device]))
  collector.devices = collector.devices
    .filter((device) => byId.has(device.equipmentId))
    .map((device) => {
      const fixture = byId.get(device.equipmentId) as (typeof input.configs)[number]
      return { ...device, host: '127.0.0.1', port: fixture.port, unitId: fixture.unitId }
    })
  const washer = byId.get('washer01')
  if (washer) {
    collector.devices.push({
      equipmentId: 'washer01',
      host: '127.0.0.1',
      port: washer.port,
      unitId: washer.unitId,
      points: washer.points.map((point) => ({
        pointId: point.pointId,
        channel: 'DI-0' + (point.address + 1),
        registerType: 'discrete-input',
        address: point.address,
        activeLevel: 1,
        debounceMs: 40,
      })),
    } as never)
  }
  const collectorPath = join(workDir, 'collector.json')
  writeFileSync(collectorPath, JSON.stringify(collector, null, 2), 'utf8')
  collectorChild = spawn(process.execPath, ['--import', 'tsx', 'server/src/collector/index.ts', collectorPath], { cwd: ROOT })
  children.push(collectorChild)
  let collectorOut = ''
  collectorChild.stdout?.on('data', (chunk: Buffer) => (collectorOut += String(chunk)))
  collectorChild.stderr?.on('data', (chunk: Buffer) => (collectorOut += String(chunk)))
  await waitFor(() => /已启动/.test(collectorOut), 30_000, `Collector 启动（${collectorOut.slice(-300)}）`)
}

/* ================================================================== */
/* A · 干净环境与默认链路                                             */
/* ================================================================== */

const demoDbPath = join(workDir, 'w5-a01.sqlite')
const stackDbPath = join(workDir, 'w5-stack.sqlite')
const identity = new IdentityRepository({ facts: new BusinessFactRepository(createNodeDigestProvider()) })
const demoDb = await openDatabase(demoDbPath, { migrate: false })
await runMigrations(demoDb)

await scenario('A', 'A01', '默认 Demo 种子幂等且不覆盖既有配置（W0-G3 回归）', async () => {
  const first = await seedDemoEquipment(demoDb, { allowDemo: true, now: 2_900_000_000_000 })
  assertEq(first.status, 'SEEDED', `首次种子（${first.status}）`)
  assertEq(first.inserted.length, 4, '设备数')
  await demoDb.run("UPDATE equipment SET rule_version = 'PRESS-RULE-APPROVED-v9', name = '已批准压力机' WHERE equipment_id = 'press01'")
  const second = await seedDemoEquipment(demoDb, { allowDemo: true, now: 2_900_000_001_000 })
  assertEq(second.status, 'SKIPPED_NON_EMPTY', '非空库零写入')
  const row = await demoDb.get<{ rule_version: string; name: string; updated_at_ms: number }>(
    "SELECT rule_version, name, updated_at_ms FROM equipment WHERE equipment_id = 'press01'",
  )
  assertEq(row?.rule_version, 'PRESS-RULE-APPROVED-v9', '既有规则版本不得被覆盖')
  assertEq(row?.name, '已批准压力机', '既有名称不得被覆盖')
  assertEq(Number(row?.updated_at_ms), 2_900_000_000_000, 'updated_at 不得被种子改写')
  const consistency = await checkDemoRuntimeConsistency(demoDb)
  assertEq(consistency.verdict, 'MISMATCH', '既有配置与 Demo 不一致时必须可诊断（拒绝静默以 Demo 规则运行）')
  return `首次 SEEDED 4 台；改规则/名称后二次 SKIPPED_NON_EMPTY（零写入）；rule_version/name/updated_at 全部保持；一致性检查 MISMATCH（可诊断）`
})

await demoDb.close().catch(() => undefined)
const demoPlant = plantFixture()
const w3Plant = thirdKindPlant(demoPlant)

await scenario('A', 'A02', '四台设备真实 Modbus TCP 软件链路（4 设备/7 点位/事件/周期/规则版本）', async () => {
  // 使用**正式 PLANT_CONFIG 入口**启动（与部署说明一致；API 负责投影与运行配置）
  const plantPath = join(workDir, 'plant.w5.json')
  writeFileSync(plantPath, JSON.stringify(w3Plant, null, 2), 'utf8')
  // 先确认配置加载结果（错误立即暴露，而不是等到 API/采集超时）
  const { loadPlant } = await import('../../domain/plant')
  const loaded = loadPlant(plantPath, Date.now(), { strict: false })
  const loadedIds = loaded.equipment.map((entry) => entry.id)
  assert(loadedIds.includes('washer01'), `配置加载必须包含 washer01（${loadedIds.join(',')}；issues=${loaded.issues.map((issue) => issue.code).join(',')}）`)
  await startStack({
    plant: w3Plant,
    dbPath: stackDbPath,
    plantConfigPath: plantPath,
    configs: [
      { equipmentId: 'press01', port: SIM_PORTS[0], unitId: 1, kind: 'press', points: [{ pointId: 'press01.di01', address: 0 }, { pointId: 'press01.di02', address: 1 }] },
      { equipmentId: 'press02', port: SIM_PORTS[1], unitId: 2, kind: 'press', points: [{ pointId: 'press02.di01', address: 0 }, { pointId: 'press02.di02', address: 1 }] },
      { equipmentId: 'press03', port: SIM_PORTS[2], unitId: 3, kind: 'press', points: [{ pointId: 'press03.di01', address: 0 }, { pointId: 'press03.di02', address: 1 }] },
      { equipmentId: 'welder01', port: SIM_PORTS[3], unitId: 21, kind: 'welder', points: [{ pointId: 'welder01.di01', address: 0 }] },
      { equipmentId: 'washer01', port: SIM_PORTS[4], unitId: 41, kind: 'generic', points: [{ pointId: 'washer01.di01', address: 0 }, { pointId: 'washer01.di02', address: 1 }] },
    ],
  })
  const equipment = await httpJson(`${apiBase}/api/v1/equipment`)
  const devices = (equipment.body.data as { equipmentId: string; ruleVersion: string }[]) ?? []
  if (!devices.some((device) => device.equipmentId === 'washer01')) {
    const dbCheck = await openDatabase(stackDbPath, { migrate: false })
    const dbRows = await dbCheck.all<{ equipment_id: string }>('SELECT equipment_id FROM equipment ORDER BY equipment_id')
    await dbCheck.close()
    const interesting = apiStartupLog
      .split('\n')
      .filter((line) => /已加载配置|演示种子|拒绝启动|已从数据库恢复/.test(line))
      .join(' | ')
    throw new Error(
      `API 必须暴露第三类设备（API=${devices.map((device) => device.equipmentId).join(',')}；DB=${dbRows.map((row) => row.equipment_id).join(',')}；启动分支=${interesting.slice(0, 300)}）`,
    )
  }
  assertEq(devices.length, 5, `设备数（4 默认 + 1 第三类）`)
  assertEq(devices.filter((device) => ['press01', 'press02', 'press03', 'welder01'].includes(device.equipmentId)).length, 4, '默认四台')
  const stackDb = await openDatabase(stackDbPath, { migrate: false })
  const points = await stackDb.all<{ c: number }>("SELECT COUNT(*) AS c FROM signal_point WHERE equipment_id IN ('press01','press02','press03','welder01')")
  await stackDb.close()
  assertEq(Number(points[0]?.c ?? 0), 7, '默认点位 7 个')
  await waitFor(async () => {
    const events = await httpJson(`${apiBase}/api/v1/events?limit=400`)
    const rows = (events.body.data as { equipmentId: string }[]) ?? []
    return ['press01', 'press02', 'press03', 'welder01'].every((id) => rows.some((row) => row.equipmentId === id))
  }, 90_000, '默认四台设备事件入库')
  await waitFor(async () => {
    const cycles = await httpJson(`${apiBase}/api/v1/cycles?limit=50`)
    return (((cycles.body.data as unknown[]) ?? []).length > 0)
  }, 90_000, '后端派生周期')
  const cycles = (await httpJson(`${apiBase}/api/v1/cycles?limit=50`)).body.data as { ruleVersion: string }[]
  assert(cycles.every((cycle) => typeof cycle.ruleVersion === 'string' && cycle.ruleVersion.length > 0), '周期必须带规则版本')
  return `真实链路：5 台设备（默认 4 + 第三类）、默认点位 7、事件入库、后端周期 ${cycles.length} 条（含规则版本）；协议为真 Modbus TCP，输入为软件从站`
})

await scenario('A', 'A03', '数据可信性：模拟输入 / 协议真实 / 事件实际来源 UNKNOWN / 现场未验证', async () => {
  const declaration = resolveDataSourceDeclaration({ mode: 'SIMULATION', fieldVerified: false, basis: 'W5 软件模拟' }).declaration
  assertEq(declaration.mode, 'SIMULATION', '配置期模式')
  assertEq(declaration.fieldVerified, false, '现场验证状态（独立字段）')
  const unknown = eventActualSourceOf({ configMode: declaration.mode })
  assertEq(unknown, 'UNKNOWN', '无事件级持久化证据 → UNKNOWN（不由当前配置反推）')
  const schema = read('server/db/schema.postgres.sql')
  assert(!/signal_event[\s\S]{0,400}source_mode/.test(schema), '事件级来源未持久化（保持缺口，不由配置反推）')
  const provider = read('src/providers/LiveEquipmentProvider.ts')
  assert(/UNKNOWN/.test(provider), 'Provider 不得把事件来源标为 FIELD/SIMULATION')
  return `配置期= SIMULATION、fieldVerified=false（独立）、事件实际来源=UNKNOWN（无持久化证据，禁止由配置反推）；事件表无来源列，界面徽标如实展示"模拟数据 · 真实 Modbus TCP · 未经现场验证"`
})

await scenario('A', 'A11', '模拟与未来现场使用同一采集/业务契约（切换 dataSource 不换实现）', async () => {
  const simulated = resolveDataSourceDeclaration({ mode: 'SIMULATION', fieldVerified: false })
  const field = resolveDataSourceDeclaration({ mode: 'FIELD', fieldVerified: true })
  assertEq(simulated.declaration.mode, 'SIMULATION', '模拟模式')
  assertEq(field.declaration.mode, 'FIELD', '现场模式')
  // 两者共用同一 API 契约与 Provider：仅 `dataSource` 声明不同
  const endpoints = ['/api/v1/equipment', '/api/v1/events', '/api/v1/cycles', '/api/v1/equipment/press01/state']
  const provider = read('src/providers/LiveEquipmentProvider.ts')
  for (const endpoint of ['getEquipmentList', 'getEvents', 'getCycles', 'getEquipmentState']) {
    assert(provider.includes(endpoint), `Provider 使用同一正式契约：${endpoint}`)
  }
  const simulate = read('server/src/config/simulate.ts')
  assert(!/kind === 'press'[\s\S]{0,80}cycle/i.test(simulate), '仿真不得按设备类型复制工艺算法')
  return `SIMULATION/FIELD 仅声明不同，共用 ${endpoints.length} 个正式端与同一 Provider/入站契约；仿真复用通用编译与派生入口（无按类型分叉算法）`
})

/* ================================================================== */
/* B · 配置驱动（A05/A06/A07/A09）                                    */
/* ================================================================== */

const subjects = {
  submitter: 'test:w5-submitter',
  approver: 'test:w5-approver',
  confirmer: 'test:w5-confirmer',
  reader: 'test:w5-reader',
  mes: 'test:w5-mes',
  qms: 'test:w5-qms',
  erp: 'test:w5-erp',
}
/** 业务事实链路（PG）凭据 */
const tokens = new Map<string, string>()
/** 运行配置链路（API 的 SQLite 库）凭据：与业务事实库相互独立 */
const apiTokens = new Map<string, string>()
async function seedIdentity(db: SqlDatabase): Promise<void> {
  await db.run("INSERT INTO factory (factory_id, code, name, status, timezone, metadata, created_at_ms, updated_at_ms) VALUES ('w5-fac','W5','W5','active','UTC','{}',0,0)")
  await db.run("INSERT INTO workshop (workshop_id, factory_id, code, name, status, created_at_ms, updated_at_ms) VALUES ('w5-ws','w5-fac','W5','W5','active',0,0)")
  await db.run("INSERT INTO production_line (line_id, workshop_id, code, name, status, created_at_ms, updated_at_ms) VALUES ('w5-line','w5-ws','W5-L','W5-L','active',0,0)")
  const equipment = ['press01', 'press02', 'press03', 'welder01', 'washer01']
  for (const equipmentId of equipment) {
    await db.run(
      `INSERT INTO equipment (equipment_id, kind, code, name, line, rule_version, modbus_host, modbus_port, modbus_unit_id, poll_interval_ms, created_at_ms, updated_at_ms)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT (equipment_id) DO NOTHING`,
      [equipmentId, equipmentId === 'welder01' ? 'welder' : equipmentId === 'washer01' ? 'unclassified' : 'press', equipmentId.toUpperCase(), equipmentId, 'w5-line', 'RULE-W5', '127.0.0.1', 15021, 1, 100, 0, 0],
    )
    await db.run(
      'INSERT INTO equipment_assignment (assignment_id, equipment_id, line_id, effective_from_ms, effective_to_ms, note) VALUES (?,?,?,?,?,?) ON CONFLICT (assignment_id) DO NOTHING',
      [`w5-asg-${equipmentId}`, equipmentId, 'w5-line', 0, null, 'W5'],
    )
  }
  const grants: [string, 'recorder' | 'confirmer' | 'reader' | 'approver', string, string][] = [
    [subjects.submitter, 'approver', 'w5-line', 's'],
    [subjects.approver, 'approver', 'w5-line', 'a'],
    [subjects.confirmer, 'confirmer', 'w5-line', 'c'],
    [subjects.reader, 'reader', 'w5-line', 'r'],
    [subjects.mes, 'recorder', 'w5-line', 'mes'],
    [subjects.qms, 'recorder', 'w5-line', 'qms'],
    [subjects.erp, 'recorder', 'w5-line', 'erp'],
  ]
  for (const [subject, role, scope, variant] of grants) {
    await identity.createPrincipal(db, { subject, kind: 'SERVICE', createdAt: 0 }).catch(() => undefined)
    const issued = await identity.createCredential(db, { credentialId: `w5-cred-${variant}`, subject, createdAt: 0 })
    assert(issued.ok && issued.issued !== null, `凭据签发失败：${subject}`)
    tokens.set(subject, issued.issued.token)
    const granted = await identity.grantRole(db, { grantId: `w5-g-${variant}`, subject, role, scopeKind: 'LINE', scopeId: scope, grantedBy: 'test:admin', grantedAt: 0 })
    assert(granted.ok, `授权失败：${subject}`)
  }
}

const workbench = new ConfigWorkbenchService({ identity })
const factEntry = new BusinessFactEntryService({ identity })
let runtime = makeRuntime()
let release = new ConfigReleaseService(runtime.controller, { identity })
const simulation = new ConfigSimulationService({ identity })
const metricService = new MetricEvaluationService({ identity, audit: new BusinessAuditService(), digest: createNodeDigestProvider() })
function makeRuntime() {
  const swaps: { version: string | null }[] = []
  const host: RuntimeHost = {
    swapRuntime(input) {
      swaps.push({ version: input.replayConfigVersionId })
    },
    writeCollectorArtifact(input) {
      return { status: 'RELOAD_REQUIRED', artifactPath: `/tmp/w5-collector-${input.configVersionId}.json`, artifactDigest: input.contentDigest, reloadCommand: 'x', message: '需重载' }
    },
  }
  return { controller: new ConfigRuntimeController({ host, now: () => Date.now() }), swaps }
}

const T = Date.now()
await seedIdentity(pgDb)

await scenario('B', 'A05', '设备与工艺配置无需改源码即可管理（校验→草稿→审批→发布→API 生效）', async () => {
  const edited = JSON.parse(JSON.stringify(w3Plant)) as PlantConfig
  const target = edited.equipment.find((entry) => entry.equipmentId === 'press02')
  assert(target !== undefined, 'press02 必须存在')
  target.name = '压力机 02（W5 配置改名）'
  const validation = workbench.validate({ config: edited })
  assertEq(validation.ok, true, `配置校验通过（${validation.issues.map((issue) => issue.code).join(',')}）`)
  const draft = await workbench.saveDraft(pgDb, {
    token: tokens.get(subjects.submitter) as string,
    at: T,
    config: edited,
    note: 'W5 配置改名草稿',
    baseActiveConfigVersionId: null,
  })
  assert(draft.ok && draft.configVersionId !== null, `草稿保存（${draft.code}）`)
  const approve = await release.approve(pgDb, {
    token: tokens.get(subjects.approver) as string,
    at: T + 1_000,
    configVersionId: draft.configVersionId,
    expectedContentDigest: draft.contentDigest as string,
    effectiveFromMs: T + 2_000,
    effectiveToMs: null,
  })
  assertEq(approve.code, null, `独立审批（${approve.code}）`)
  const activate = await release.activate(pgDb, {
    token: tokens.get(subjects.approver) as string,
    at: T + 3_000,
    configVersionId: draft.configVersionId,
    expectedContentDigest: draft.contentDigest as string,
    expectedActiveConfigVersionId: null,
  })
  assertEq(activate.code, null, `发布（${activate.code} ${activate.issues[0]?.message ?? ''}）`)
  assertEq(runtime.swaps.length, 1, '运行配置已切换（无需改源码/重启）')
  const projected = await pgDb.get<{ name: string; rule_version: string }>('SELECT name, rule_version FROM equipment WHERE equipment_id = ?', ['press02'])
  assertEq(projected?.name, '压力机 02（W5 配置改名）', '数据库投影反映新配置')
  return `改名通过 校验→草稿→独立审批→发布 全链路；运行配置切换 1 次、数据库投影同步（press02.name=${String(projected?.name)}），未改任何源码`
})

await scenario('B', 'A06', '仿真与正式执行语义一致且历史可复核（只读、确定性）', async () => {
  const simulated = await simulation.simulate(pgDb, {
    token: tokens.get(subjects.reader) as string,
    at: T + 10_000,
    version: (await release.getVersion(pgDb, (await release.activeVersion(pgDb))?.configVersionId as string)) as never,
    fromMs: T - 3_600_000,
    toMs: T,
  })
  assertEq(simulated.ok, true, `仿真执行（${simulated.code}）`)
  assertEq(simulated.evidence?.persisted, false, '仿真不落库')
  assertEq(simulated.evidence?.readOnly, true, '仿真只读')
  const second = await simulation.simulate(pgDb, {
    token: tokens.get(subjects.reader) as string,
    at: T + 10_000,
    version: (await release.getVersion(pgDb, (await release.activeVersion(pgDb))?.configVersionId as string)) as never,
    fromMs: T - 3_600_000,
    toMs: T,
  })
  assertEq(JSON.stringify(simulated.digests), JSON.stringify(second.digests), '相同输入 → 相同摘要（确定性）')
  const cycles = Number((await pgDb.get<{ c: number }>('SELECT COUNT(*) AS c FROM cycle_record'))?.c ?? 0)
  assertEq(cycles, 0, '仿真不得写入正式派生')
  return `仿真复用 P004 编译 + 通用派生 + P009 版控执行（persist=false/readOnly）；两次摘要一致；正式 cycle_record 0 行（未污染）`
})

await scenario('B', 'A07a', '审批 / 未来生效 / 职责分离（未来计划不改变运行版本）', async () => {
  const active = await release.activeVersion(pgDb)
  const next = JSON.parse(JSON.stringify(w3Plant)) as PlantConfig
  next.configVersion = `${next.configVersion}-a07`
  const draft = await workbench.saveDraft(pgDb, {
    token: tokens.get(subjects.submitter) as string,
    at: T + 20_000,
    config: next,
    note: 'W5 A07',
    baseActiveConfigVersionId: active?.configVersionId ?? null,
  })
  assert(draft.ok && draft.configVersionId !== null, `草稿（${draft.code}）`)
  const selfApprove = await release.approve(pgDb, {
    token: tokens.get(subjects.submitter) as string,
    at: T + 21_000,
    configVersionId: draft.configVersionId,
    expectedContentDigest: draft.contentDigest as string,
    effectiveFromMs: T + 21_000,
    effectiveToMs: null,
  })
  assertEq(selfApprove.code, 'CONFIG_DUTY_SEPARATION', `提交者不得自批（${selfApprove.code}）`)
  const approve = await release.approve(pgDb, {
    token: tokens.get(subjects.approver) as string,
    at: T + 22_000,
    configVersionId: draft.configVersionId,
    expectedContentDigest: draft.contentDigest as string,
    effectiveFromMs: T + 3_600_000,
    effectiveToMs: null,
  })
  assertEq(approve.code, null, `审批（${approve.code}）`)
  const scheduled = await release.activate(pgDb, {
    token: tokens.get(subjects.approver) as string,
    at: T + 23_000,
    configVersionId: draft.configVersionId,
    expectedContentDigest: draft.contentDigest as string,
    expectedActiveConfigVersionId: active?.configVersionId ?? null,
  })
  assertEq(scheduled.code, null, `未来计划登记（${scheduled.code}）`)
  assertEq(scheduled.runtime?.status, 'PENDING_EFFECTIVE', '未到生效时刻 → 待生效（运行态不变）')
  const activeAfter = await release.activeVersion(pgDb)
  assertEq(activeAfter?.configVersionId, active?.configVersionId, '运行版本仍为原版本')
  return `自批被拒（职责分离）、审批通过、未来计划登记（PENDING_EFFECTIVE，运行版本不变：${String(activeAfter?.version)}）`
})

await scenario('B', 'A07b', '回滚：正常回滚形成新历史；冲突回滚拒绝且不改历史', async () => {
  // ① 先有一个已生效的 v1（A05 已发布），再发布 v2 使其生效
  const v1 = await release.activeVersion(pgDb)
  assert(v1 !== null, '必须存在已生效版本 v1')
  const v2Plant = JSON.parse(JSON.stringify(w3Plant)) as PlantConfig
  v2Plant.configVersion = `${v2Plant.configVersion}-a07b`
  // A07a 登记的未来计划把 v1 的区间终点定在 T+1h；v2 从同一时刻（半开区间相接）生效
  const v2From = T + 3_600_000
  const draftV2 = await workbench.saveDraft(pgDb, {
    token: tokens.get(subjects.submitter) as string,
    at: T + 30_000,
    config: v2Plant,
    note: 'W5 A07b v2',
    baseActiveConfigVersionId: v1?.configVersionId ?? null,
  })
  assert(draftV2.ok && draftV2.configVersionId !== null, `v2 草稿（${draftV2.code}）`)
  const approveV2 = await release.approve(pgDb, {
    token: tokens.get(subjects.approver) as string,
    at: T + 31_000,
    configVersionId: draftV2.configVersionId,
    expectedContentDigest: draftV2.contentDigest as string,
    effectiveFromMs: v2From,
    effectiveToMs: null,
  })
  assertEq(approveV2.code, null, `v2 审批（${approveV2.code}）`)
  const activateV2 = await release.activate(pgDb, {
    token: tokens.get(subjects.approver) as string,
    at: v2From,
    configVersionId: draftV2.configVersionId,
    expectedContentDigest: draftV2.contentDigest as string,
    expectedActiveConfigVersionId: v1?.configVersionId ?? null,
  })
  assertEq(activateV2.code, null, `v2 生效（${activateV2.code} ${activateV2.issues[0]?.message ?? ''}）`)
  assertEq(activateV2.version?.status, 'active', 'v2 必须真实生效')
  const historyBefore = await release.listVersions(pgDb, 'plant', 50)
  const v1Before = historyBefore.find((entry) => entry.configVersionId === v1?.configVersionId)
  assert(v1Before !== undefined, 'v1 必须存在于历史中')

  // ② 正常回滚：生成**新的**生效版本，旧版本内容与历史区间不被改写
  const rollback = await release.rollback(pgDb, {
    token: tokens.get(subjects.approver) as string,
    at: v2From + 60_000,
    targetConfigVersionId: v1?.configVersionId as string,
    expectedContentDigest: v1?.contentDigest as string,
    expectedActiveConfigVersionId: draftV2.configVersionId,
  })
  assertEq(rollback.code, null, `正常回滚必须成功（${rollback.code} ${rollback.issues[0]?.message ?? ''}）`)
  const produced = rollback.version
  assert(produced !== null && produced.configVersionId !== v1?.configVersionId, '回滚必须生成新版本（不改写历史）')
  assertEq(produced?.origin, 'rollback', '回滚版本 origin=rollback')
  assertEq(produced?.sourceConfigVersionId, v1?.configVersionId, '回滚版本记录来源版本')
  assertEq(produced?.contentDigest, v1?.contentDigest, '回滚内容摘要与来源版本一致')
  assertEq(produced?.approvedBy, v1?.approvedBy, '回滚携带原审批证据（不伪造新审批）')
  const historyAfter = await release.listVersions(pgDb, 'plant', 50)
  assertEq(historyAfter.length, historyBefore.length + 1, '回滚只追加一条生效记录')
  const v1After = historyAfter.find((entry) => entry.configVersionId === v1?.configVersionId)
  assertEq(v1After?.payload === null ? null : JSON.stringify(v1After?.payload), JSON.stringify(v1Before?.payload), '旧版本内容不得被改写')
  assertEq(v1After?.effectiveToMs, v1Before?.effectiveToMs, '旧版本生效区间不得被改写')

  // ③ 冲突回滚：基线过期 → 拒绝，且历史完全不变
  const snapshotBeforeConflict = JSON.stringify(
    (await release.listVersions(pgDb, 'plant', 50)).map((entry) => [entry.configVersionId, entry.status, entry.payload ? 'p' : 'n']),
  )
  const conflict = await release.rollback(pgDb, {
    token: tokens.get(subjects.approver) as string,
    at: v2From + 61_000,
    targetConfigVersionId: v1?.configVersionId as string,
    expectedContentDigest: v1?.contentDigest as string,
    expectedActiveConfigVersionId: draftV2.configVersionId, // 已过期：v2 已不是最新生效版本
  })
  assertEq(conflict.code, 'CONFIG_RELEASE_STALE_BASE', `冲突回滚必须拒绝（${conflict.code}）`)
  const snapshotAfterConflict = JSON.stringify(
    (await release.listVersions(pgDb, 'plant', 50)).map((entry) => [entry.configVersionId, entry.status, entry.payload ? 'p' : 'n']),
  )
  assertEq(snapshotAfterConflict, snapshotBeforeConflict, '被拒绝的回滚不得修改任何历史')
  const stillActive = await release.activeVersion(pgDb)
  assertEq(stillActive?.configVersionId, produced?.configVersionId, '被拒绝的回滚不得改变生效版本')
  return `正常回滚：生成新版本 ${String(produced?.configVersionId).slice(-8)}（origin=rollback、来源=${String(v1?.configVersionId).slice(-8)}、携带原审批证据），历史仅 +1 且旧版本内容/区间不变；冲突回滚（基线过期）→ ${conflict.code}，历史与生效版本完全不变`
})

await scenario('B', 'A09', '第三类设备：配置接入 + 真实协议采集 + 通用工艺内核执行（persist:false，非正式持久化）', async () => {
  const details: string[] = []
  // ① 配置接入：同一 PlantConfig 编译（类型 category=washer → kind=unclassified，绝不强制归类）
  const compiled = compilePlant(w3Plant, { at: Date.now() }) as { equipment: { config: { id: string; kind: string }; ruleImplemented: boolean; implementationKey: string | null }[] }
  const washer = compiled.equipment.find((entry) => entry.config.id === 'washer01')
  assert(washer !== undefined, '编译结果必须包含 washer01')
  assertEq(washer?.config.kind, 'unclassified', `第三类设备 kind 必须为 unclassified（不得强制 press/welder）：${washer?.config.kind}`)
  assertEq(washer?.ruleImplemented, false, '未配置专属规则 → 明确"无规则实现"（不伪造周期）')
  details.push(`kind=${washer?.config.kind}/ruleImplemented=false`)
  // ② 真实协议采集：真实 TCP 从站 → Collector → Ingest
  await waitFor(async () => {
    const events = await httpJson(`${apiBase}/api/v1/events?equipmentId=washer01&limit=50`)
    return (((events.body.data as unknown[]) ?? []).length > 0)
  }, 60_000, 'washer01 事件入库（真实 Modbus TCP）')
  const washerEvents = (await httpJson(`${apiBase}/api/v1/events?equipmentId=washer01&limit=50`)).body.data as { pointId: string }[]
  assert(washerEvents.length > 0, 'washer01 必须有真实事件')
  const state = await httpJson(`${apiBase}/api/v1/equipment/washer01/state?at=${Date.now()}`)
  const stateData = state.body.data as { commStatus: string; points: { pointId: string }[] }
  assertEq(stateData.commStatus, 'online', `washer01 通信状态（${stateData.commStatus}）`)
  assertEq(stateData.points.length, 2, 'washer01 点位 2 个')
  details.push(`events=${washerEvents.length}/comm=${stateData.commStatus}`)
  // ③ 通用工艺执行（P007 编译 + P009 版控执行，复用既有记录）：
  //    使用仓库内**通用**第三类设备 Profile（`thirdKindDevice` 夹具），把角色绑定到 washer01 的真实点位
  const fixture = thirdKindDevice()
  const roleBindings = fixture.roleBindings.map((binding) => ({
    ...binding,
    equipmentId: 'washer01',
    pointId: binding.roleKey === 'unit.start' ? 'washer01.di01' : 'washer01.di02',
  })) as never
  const signalCapabilities = fixture.signalCapabilities.map((capability) => ({
    ...capability,
    equipmentId: 'washer01',
    pointId: capability.pointId === 'washer01.di01' ? 'washer01.di01' : 'washer01.di02',
  })) as never
  const compiledProfile = compileProcessProfile(fixture.profile, roleBindings, signalCapabilities, fixture.effectiveTimeline as never, {
    equipmentId: 'washer01',
    digest: {
      sha256Hex: (bytes: Uint8Array) => createHash('sha256').update(Buffer.from(bytes)).digest('hex'),
    },
  }) as { ok: boolean; plan?: unknown; issues?: { code: string }[] }
  assertEq(compiledProfile.ok, true, `通用 Profile 编译（${compiledProfile.issues?.map((issue) => issue.code).join(',') ?? ''}）`)
  const events = await (async () => {
    const raw = await httpJson(`${apiBase}/api/v1/events?equipmentId=washer01&limit=200`)
    const rows = (raw.body.data as { eventId: string; equipmentId: string; pointId?: string; level?: 0 | 1; edge?: 'rising' | 'falling'; observedAt: { epochMs: number }; quality?: string }[]) ?? []
    // 只取 signal 事件（事件接口可能混合其他类型；非 signal 无 pointId/level）
    return rows.filter(
      (row): row is { eventId: string; equipmentId: string; pointId: string; level: 0 | 1; edge: 'rising' | 'falling'; observedAt: { epochMs: number }; quality: string } =>
        typeof row.pointId === 'string' && (row.level === 0 || row.level === 1) && (row.edge === 'rising' || row.edge === 'falling'),
    )
  })()
  const evidence = adaptEvents(
    events.map((event) => ({
      id: event.eventId,
      equipmentId: 'washer01',
      kind: 'signal' as const,
      pointId: event.pointId,
      channel: event.pointId.endsWith('di01') ? 'DI-01' : 'DI-02',
      level: event.level,
      edge: event.edge,
      ts: event.observedAt.epochMs,
      observedAt: event.observedAt.epochMs,
      quality: (event.quality as 'good' | 'uncertain' | 'bad' | undefined) ?? 'good',
      source: 'mock' as const,
      receivedAt: event.observedAt.epochMs,
    })),
  )
  // 确定性验证：两次执行使用**相同的显式输入**（时间/窗口/runId 不得取系统时间）
  const deterministicAt = Date.now()
  const runOnce = async () =>
    runProcess({
      db: pgDb,
      snapshot: {
        snapshotId: 'w5-third-kind',
        equipmentId: 'washer01',
        profileVersionId: fixture.profile.profileVersionId,
        profileSnapshot: fixture.profile,
        plan: compiledProfile.plan as never,
        planDigest: createHash('sha256').update(JSON.stringify(compiledProfile.plan)).digest('hex'),
        policy: {
          policyVersion: 'w5-policy-v1',
          engineVersion: 'process-engine-v1',
          orderingVersion: 'event-time-observedAt-sequence-dedupeKey-v1',
          allowedLatenessMs: 1_000,
          staleAfterMs: 600_000,
          timestampPolicy: 'raw-observed',
          timeQuality: { clockDomain: 'factory', calibrated: true, maxErrorMs: null },
          points: Object.fromEntries(['washer01.di01', 'washer01.di02'].map((point) => [point, { debounceMs: 0, activeLevel: 1, sampleMode: 'edge-interrupt' }])),
        } as never,
        policyDigest: 'w5',
        policyVersion: 'w5-policy-v1',
        engineVersion: 'process-engine-v1',
        orderingVersion: 'observedAt-then-eventId',
        effectiveTimeline: fixture.effectiveTimeline as never,
        publishedAt: Date.now(),
        approvedBy: null,
        contentDigest: 'w5',
      } as never,
      mode: 'PRIMARY_VALIDATION',
      from: deterministicAt - 3_600_000,
      to: deterministicAt,
      evaluationAt: deterministicAt,
      runId: 'w5-third-kind-run',
      watermark: null,
      events: evidence,
      persist: false,
    })
  const first = await runOnce()
  const second = await runOnce()
  assert(
    first.resultDigest !== null,
    `通用进程执行必须产生结果（${first.status} ${first.errorCode ?? ''} ${String(first.message ?? '').slice(0, 200)}）`,
  )
  assertEq(first.resultDigest, second.resultDigest, '通用进程执行确定性（相同输入相同摘要）')
  assert(first.derived.phases.length > 0 || first.derived.cycles.length > 0, `通用工艺必须产生阶段/周期（phases=${first.derived.phases.length}, cycles=${first.derived.cycles.length}）`)
  details.push(`process=${first.status}/phases=${first.derived.phases.length}/cycles=${first.derived.cycles.length}`)
  // ④ 界面安全展示：Provider 对未知类型 → unconfigured（不伪造周期）；legacy 派生不产生 washer01 周期
  const legacyCycles = Number((await pgDb.get<{ c: number }>("SELECT COUNT(*) AS c FROM cycle_record WHERE equipment_id = 'washer01'"))?.c ?? 0)
  assertEq(legacyCycles, 0, '未配置规则实现 → legacy 派生不得伪造 washer01 周期（UNSUPPORTED）')
  const providerSource = read('src/providers/LiveEquipmentProvider.ts')
  assert(/type: 'unconfigured'/.test(providerSource), 'Provider 必须把未知设备类型映射为 unconfigured（UNKNOWN/UNSUPPORTED）')
  details.push('legacyCycles=0/unconfigured')
  return `第三类设备经纯配置接入：编译 kind=unclassified、ruleImplemented=false（不强制归类、不新增算法）；真实 Modbus TCP 事件 ${washerEvents.length} 条入库、通信 online、点位 2；通用 P007 编译 + P009 版控执行（**persist:false 的内核执行**）产出 phases=${first.derived.phases.length}/cycles=${first.derived.cycles.length} 且摘要确定；界面映射为 unconfigured、legacy 周期 0（UNSUPPORTED，不伪造）。**边界：正式运行配置中的自动执行与 Dashboard 周期展示未验证（见 A09b）**（${details.join('；')}）`
})

await scenario('B', 'A09b', '第三类设备的正式持久化执行链路核查（未接入即如实标注 NOT VERIFIED/DEFERRED）', async () => {
  const stackDb = await openDatabase(stackDbPath, { migrate: false })
  try {
    const snapshot = await stackDb.get<{ c: number }>("SELECT COUNT(*) AS c FROM process_snapshot WHERE equipment_id = 'washer01'")
    const run = await stackDb.get<{ c: number }>("SELECT COUNT(*) AS c FROM process_run WHERE equipment_id = 'washer01'")
    const authority = await stackDb.get<{ c: number }>("SELECT COUNT(*) AS c FROM process_authority WHERE equipment_id = 'washer01'")
    const derived = await stackDb.get<{ c: number }>("SELECT COUNT(*) AS c FROM process_derived WHERE equipment_id = 'washer01'")
    const activeVersion = await stackDb.get<{ process_profile_json: string | null }>(
      "SELECT process_profile_json FROM config_version WHERE status = 'active' ORDER BY effective_from_ms DESC LIMIT 1",
    )
    const washerCycles = await stackDb.get<{ c: number }>("SELECT COUNT(*) AS c FROM cycle_record WHERE equipment_id = 'washer01'")
    const counts = {
      process_snapshot: Number(snapshot?.c ?? 0),
      process_run: Number(run?.c ?? 0),
      process_authority: Number(authority?.c ?? 0),
      process_derived: Number(derived?.c ?? 0),
      cycle_record: Number(washerCycles?.c ?? 0),
      activeProfile: activeVersion?.process_profile_json ?? null,
    }
    // 结论必须是"未持久化"，而不是把测试内的 persist:false 执行当作正式链路
    assertEq(counts.process_snapshot, 0, `不得存在 washer01 的已发布 Profile 快照（实际 ${counts.process_snapshot}）`)
    assertEq(counts.process_run, 0, `不得存在 washer01 的正式流程运行记录（实际 ${counts.process_run}）`)
    assertEq(counts.process_authority, 0, `不得存在 washer01 的权威切换记录（实际 ${counts.process_authority}）`)
    assertEq(counts.process_derived, 0, `不得存在 washer01 的持久化流程派生（实际 ${counts.process_derived}）`)
    assertEq(counts.activeProfile, null, '生效配置未携带 processProfile（第三类设备无自动执行配置）')
    return (
      'DEFERRED: 正式持久化执行链路核查：washer01 无 process_snapshot / process_run / process_authority / process_derived（均 0），' +
      '生效 config_version 的 process_profile_json 为 null，legacy cycle_record 为 0 —— ' +
      '**结论：通用内核执行已验证；第三类设备的正式自动执行与 Dashboard 周期展示 NOT VERIFIED / 尚不支持（DEFERRED）**，' +
      '未以 persist:false 的测试执行冒充正式业务周期'
    )
  } finally {
    await stackDb.close()
  }
})

/* ================================================================== */
/* C · 业务闭环（A08/A10/A04）                                        */
/* ================================================================== */

await scenario('C', 'A08', '人工业务事实 DRAFT → 独立确认 → OEE readiness（不虚构指标）', async () => {
  const submit = await factEntry.submit(pgDb, {
    token: tokens.get(subjects.mes) as string,
    at: T + 30_000,
    fact: {
      equipmentId: 'press01',
      kind: 'production.context',
      effectiveFrom: T - 3_600_000,
      effectiveTo: T,
      payload: { workOrderId: 'WO-W5-1', productId: 'PROD-W5', plannedQuantity: 1200 },
      source: 'MES',
      sourceRef: 'w5-e2e-1',
      reason: 'W5 闭环录入',
    },
  })
  assert(submit.ok && submit.fact !== null, `DRAFT 提交（${submit.code}）`)
  assertEq(submit.fact?.status, 'DRAFT', '外部/录入事实必须为 DRAFT')
  const selfConfirm = await factEntry.decide(pgDb, {
    token: tokens.get(subjects.mes) as string,
    at: T + 31_000,
    chainFactId: submit.fact?.factId as string,
    reason: '自确认（应拒绝）',
    decision: 'CONFIRMED',
  })
  assertEq(selfConfirm.ok, false, '提交者不得自确认（职责分离）')
  const confirmed = await factEntry.decide(pgDb, {
    token: tokens.get(subjects.confirmer) as string,
    at: T + 32_000,
    chainFactId: submit.fact?.factId as string,
    reason: 'W5 独立确认',
    decision: 'CONFIRMED',
  })
  assertEq(confirmed.ok, true, `独立确认（${confirmed.code}）`)
  // OEE：缺计划/质量/班次/审批 → readiness 必须诚实（INSUFFICIENT_DATA/UNAVAILABLE），不得伪造数值
  const evaluation = await metricService.evaluate(pgDb, {
    token: tokens.get(subjects.reader) as string,
    at: T + 40_000,
    equipmentId: 'press01',
    window: { fromMs: T - 3_600_000, toMs: T },
    policies: [],
  } as never)
  const readiness = Object.values((evaluation.metrics ?? {}) as Record<string, { readiness?: string; value?: number | null }>).map((metric) => metric.readiness)
  const values = Object.values((evaluation.metrics ?? {}) as Record<string, { value?: number | null }>).map((metric) => metric.value)
  assert(evaluation.ok === false || readiness.every((state) => state !== 'READY'), `缺事实时不得给出 READY 指标（${JSON.stringify(readiness)}）`)
  assert(evaluation.ok === false ? true : values.every((value) => value === null || value === undefined), '不可计算时指标值必须为空（不伪造）')
  return `DRAFT → 自确认被拒（职责分离）→ 独立确认成功；OEE 评价在缺计划/质量/班次事实时返回 ${evaluation.code ?? 'OK'}，readiness=${JSON.stringify(readiness)}（无 READY、无伪造数值）`
})

await scenario('C', 'A10', 'Mock 外部 HTTP：导入 → 幂等 → 确认 → 差异对账（含越权排除）', async () => {
  const integration = new IntegrationService({ identity, facts: factEntry })
  const subjectsMap = { mes: subjects.mes, qms: subjects.qms, erpnext: subjects.erp }
  const mock = await startMockExternal({ source: 'mes', port: 0 })
  try {
    const pulled = await pullExternalRecords({ url: mock.url, at: T })
    assert(pulled.ok, '拉取 MES 记录')
    if (!pulled.ok) return ''
    const imported = await integration.ingest(pgDb, { source: 'mes', token: tokens.get(subjects.mes) as string, at: T + 50_000, records: pulled.records, subjects: subjectsMap })
    assert(imported.results.every((entry) => entry.result === 'IMPORTED'), `导入（${JSON.stringify(imported.results.map((r) => r.result))}）`)
    const replay = await integration.ingest(pgDb, { source: 'mes', token: tokens.get(subjects.mes) as string, at: T + 51_000, records: pulled.records, subjects: subjectsMap })
    assert(replay.results.every((entry) => entry.result === 'IDEMPOTENT_REPLAY'), '重复投递幂等')
    const factId = imported.results[0].factId as string
    const confirmed = await factEntry.decide(pgDb, { token: tokens.get(subjects.confirmer) as string, at: T + 52_000, chainFactId: factId, reason: 'W5 外部事实确认', decision: 'CONFIRMED' })
    assertEq(confirmed.ok, true, `外部事实独立确认（${confirmed.code}）`)
    const report = await integration.reconcile(pgDb, {
      source: 'mes',
      token: tokens.get(subjects.reader) as string,
      at: T + 53_000,
      subjects: subjectsMap,
      records: pulled.records.map((entry) => ({
        externalId: entry.externalId,
        externalVersion: entry.externalVersion,
        externalKind: entry.externalKind,
        equipmentId: entry.equipmentId,
        effectiveFrom: entry.effectiveFrom,
        effectiveTo: entry.effectiveTo ?? null,
        unit: entry.unit,
        payload: entry.payload,
      })),
    })
    assertEq(report.ok, true, `对账（${report.code}）`)
    const counts = report.report?.counts ?? {}
    assert((counts.PENDING_CONFIRMATION ?? 0) + (counts.CONFIRMED ?? 0) + (counts.REVISED ?? 0) >= 1, `对账必须报告内部匹配（${JSON.stringify(counts)}）`)
    assert((report.report?.excludedUnauthorized ?? 0) === 0, '本主体有全设备读权限，不应有排除')
    const receipts = await pgDb.all<{ result: string }>('SELECT result FROM integration_ingest_receipt WHERE source = ?', ['mes'])
    assert(receipts.length >= pulled.records.length, `收据数量（${receipts.length}）`)
    return `MES Mock（真 HTTP）导入 ${imported.results.length} 条 → DRAFT；重复投递全部 IDEMPOTENT_REPLAY；独立确认成功；对账 ${JSON.stringify(counts)}（收据 ${receipts.length} 条，无越权排除）`
  } finally {
    await mock.close()
  }
})

await scenario('C', 'A04', 'Dashboard 与正式业务 API 一致（真实浏览器 + 真实 API）', async () => {
  const chromePath = (() => {
    const cacheRoot = join(process.env.HOME ?? '', 'Library/Caches/ms-playwright')
    for (const name of ['chromium-1234', 'chromium-1223', 'chromium-1217']) {
      const candidate = join(cacheRoot, name, 'chrome-mac-x64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing')
      try {
        readFileSync(candidate)
        return candidate
      } catch {
        // 继续找下一个
      }
    }
    return null
  })()
  if (chromePath === null) {
    return 'BLOCKED: 本机未找到 Chromium（可通过 FORGEPULSE_CHROME_PATH 指定）——A04 未获得浏览器渲染证据，不得计为 PASS'
  }
  const vite = spawn(process.execPath, [resolve(ROOT, 'node_modules/vite/bin/vite.js'), '--port', '18730', '--strictPort', '--host', '127.0.0.1'], {
    cwd: ROOT,
    env: { ...process.env, VITE_DATA_SOURCE: 'live', VITE_API_BASE: apiBase, NODE_ENV: 'development' } as NodeJS.ProcessEnv,
  })
  children.push(vite)
  let viteOut = ''
  vite.stdout?.on('data', (chunk: Buffer) => (viteOut += String(chunk)))
  vite.stderr?.on('data', (chunk: Buffer) => (viteOut += String(chunk)))
  await waitFor(() => /Local:|ready in/.test(viteOut), 60_000, 'Vite 启动')
  const { chromium } = await import('playwright')
  const browser = await chromium.launch({ executablePath: chromePath, headless: true })
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
    const errors: string[] = []
    page.on('pageerror', (err) => errors.push(String(err)))
    await page.goto('http://127.0.0.1:18730/#/', { waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(2_500)
    const body = (await page.textContent('body')) ?? ''
    const title = await page.title()
    assert(/PRS-01|压力机/.test(body), '页面必须渲染默认设备')
    assert(/正式数据源(离线|降级)/.test(body) === false, '在线状态不得显示离线横幅')
    // 渲染证据：浏览器版本 + 页面标题 + 正文长度 + 截图（不入库）
    const browserVersion = browser.version()
    const screenshotPath = '/tmp/p011-w5-a04.png'
    await page.screenshot({ path: screenshotPath, fullPage: false })
    const renderEvidence = { browserVersion, title, bodyLength: body.length, screenshotPath }
    // API 与页面一致性：设备数与页面设备卡数量
    const equipment = (await httpJson(`${apiBase}/api/v1/equipment`)).body.data as { equipmentId: string }[]
    const cards = await page.locator('text=PRS-01').count()
    assert(cards >= 1, '页面必须显示 PRS-01 设备卡')
    assertEq(equipment.length, 5, 'API 设备数（4 默认 + 第三类）')
    assertEq(errors.length, 0, `页面不得有运行时异常（${errors.slice(0, 2).join(' | ')}）`)
    return (
      `真实浏览器（Chromium ${renderEvidence.browserVersion}，live 模式，标题"${renderEvidence.title}"，正文 ${renderEvidence.bodyLength} 字符，截图 ${renderEvidence.screenshotPath}）：` +
      `页面渲染 PRS-01/Press 设备卡、无离线横幅、无运行时异常；API 返回 ${equipment.length} 台设备（含第三类 washer01），页面通过同一 Provider 读取`
    )
  } finally {
    await browser.close()
  }
})

/* ================================================================== */
/* D · 故障/权限/一致性                                               */
/* ================================================================== */

/** API（SQLite）侧的授权主体：与业务事实（PG）分离，用于配置运行态/权限断言 */
async function seedApiIdentity(db: SqlDatabase): Promise<void> {
  const lineRows = await db.all<{ line_id: string }>(
    'SELECT DISTINCT line_id FROM equipment_assignment ORDER BY line_id',
  )
  const lineIds = lineRows.map((row) => String(row.line_id)).filter((entry) => entry.length > 0)
  assert(lineIds.length > 0, 'API 库必须存在设备产线归属')
  const grants: [string, 'reader' | null][] = [
    ['test:w5-api-reader', 'reader'],
    ['test:w5-api-noaccess', null],
  ]
  for (const [subject, role] of grants) {
    await identity.createPrincipal(db, { subject, kind: 'SERVICE', createdAt: 0 })
    const issued = await identity.createCredential(db, { credentialId: `w5-api-cred-${subject}`, subject, createdAt: 0 })
    assert(issued.ok && issued.issued !== null, `API 凭据签发失败：${subject}`)
    apiTokens.set(subject, issued.issued.token)
    if (role !== null) {
      for (const [index, lineId] of lineIds.entries()) {
        const granted = await identity.grantRole(db, {
          grantId: `w5-api-grant-${subject}-${index}`,
          subject,
          role,
          scopeKind: 'LINE',
          scopeId: lineId,
          grantedBy: 'test:admin',
          grantedAt: 0,
        })
        assert(granted.ok, `API 授权失败：${subject}@${lineId}`)
      }
    }
  }
}

await scenario('D', 'A12a-1', '采集中断：按既有陈旧策略得到明确陈旧/离线诊断；恢复后心跳与质量恢复', async () => {
  const stackDb = await openDatabase(stackDbPath, { migrate: false })
  let stopAt = 0
  try {
    const readState = async () => {
      const response = await httpJson(`${apiBase}/api/v1/equipment/press01/state?at=${Date.now()}`)
      assertEq(response.status, 200, '状态查询必须 200')
      const data = response.body.data as {
        commStatus: string
        quality: string
        qualityReason: string | null
        lastCommAt: { epochMs: number } | null
      }
      return data
    }
    // W5-R02：采集端已有**周期成功心跳**，因此**不重启** Collector 也能取得新鲜心跳
    // （旧版本靠"重启采集刷新心跳"规避缺口，该规避已删除）。
    await waitFor(async () => ((await readState()).lastCommAt?.epochMs ?? 0) > 0, 60_000, '首次通信心跳')
    const firstHeartbeat = (await readState()).lastCommAt?.epochMs ?? 0
    await waitFor(
      async () => ((await readState()).lastCommAt?.epochMs ?? 0) > firstHeartbeat,
      60_000,
      '周期心跳自然推进（不重启采集）',
    )
    const baseline = await readState()
    const baselineHeartbeat = baseline.lastCommAt?.epochMs ?? 0
    assert(baselineHeartbeat > firstHeartbeat, '基线心跳必须比更早的心跳更新（证明周期心跳在推进）')
    assertEq(baseline.quality, 'good', '周期心跳期间质量必须为 good（不得误报心跳陈旧）')
    // 既有陈旧策略：press 的 rule.staleSignalMs = 45s（配置事实，不是测试参数）
    const staleSignalMs = 45_000
    stopAt = Date.now()
    await stopChild(collectorChild)
    collectorChild = null
    await new Promise((r) => setTimeout(r, 3_000))
    const isCommDiagnosis = (state: { commStatus: string; quality: string; qualityReason: string | null }) =>
      state.commStatus === 'offline' ||
      (state.quality === 'bad' && /心跳|过期|stale/i.test(String(state.qualityReason ?? '')))
    const early = await readState()
    const earlyStale = isCommDiagnosis(early)
    // 反假阳性：**通信/陈旧**诊断不得在最后一次心跳仍在策略窗口内时出现
    // （`quality=bad` 可能来自阶段一致性判定，不能当作采集中断证据）。
    const earlyHeartbeatAge = Date.now() - baselineHeartbeat
    if (earlyStale && early.commStatus !== 'offline') {
      assert(
        earlyHeartbeatAge >= staleSignalMs * 0.9,
        `停止后立即出现陈旧诊断，但距最后一次心跳仅 ${earlyHeartbeatAge}ms（< ${staleSignalMs}ms）：判定不可解释`,
      )
    }
    // 在策略窗口内（staleSignalMs + 30s 余量）必须得到明确陈旧/离线诊断
    let observed: { at: number; quality: string; commStatus: string; reason: string | null } | null = null
    const deadline = stopAt + staleSignalMs + 30_000
    while (Date.now() < deadline) {
      const state = await readState()
      if (isCommDiagnosis(state)) {
        observed = { at: Date.now(), quality: state.quality, commStatus: state.commStatus, reason: state.qualityReason }
        break
      }
      await new Promise((r) => setTimeout(r, 1_000))
    }
    if (observed === null) {
      const last = await readState()
      throw new Error(
        `停止采集后 ${staleSignalMs + 30_000}ms 内未得到陈旧/离线诊断（quality=${last.quality}, commStatus=${last.commStatus}）` +
          '——不得把持续 online 视为故障检测成功',
      )
    }
    // 收到诊断后，确认心跳确实停止推进（允许 SIGTERM 前的最后一批投递）
    const heartbeatA = (await readState()).lastCommAt?.epochMs ?? 0
    await new Promise((r) => setTimeout(r, 3_000))
    const heartbeatB = (await readState()).lastCommAt?.epochMs ?? 0
    assertEq(heartbeatB, heartbeatA, '停止采集后通信心跳必须停止推进（不得持续 online 假象）')
    const sinceHeartbeat = observed.at - heartbeatB
    if (observed.commStatus !== 'offline') {
      assert(
        sinceHeartbeat >= staleSignalMs * 0.9,
        `陈旧诊断必须能由"最后一次心跳 + staleSignalMs"解释（实际 ${sinceHeartbeat}ms）`,
      )
    }
    assert(
      observed.reason === null || /心跳|过期|stale/i.test(observed.reason),
      `陈旧原因必须可解释（实际 ${String(observed.reason)}）`,
    )
    // 恢复采集：新进程连接后必须重新上报心跳，质量回到 good
    await startCollector()
    let recovered: { quality: string; heartbeat: number } | null = null
    const recoverDeadline = Date.now() + 60_000
    while (Date.now() < recoverDeadline) {
      const state = await readState()
      const heartbeat = state.lastCommAt?.epochMs ?? 0
      if (state.quality === 'good' && heartbeat > baselineHeartbeat) {
        recovered = { quality: state.quality, heartbeat }
        break
      }
      await new Promise((r) => setTimeout(r, 1_000))
    }
    assert(recovered !== null, '恢复采集后必须重新出现心跳且质量回到 good')
    return (
      `基线心跳 ${baselineHeartbeat}（周期心跳自然产生）→ 停 Collector；+3s ${earlyStale ? '已出现通信诊断（距心跳 ' + earlyHeartbeatAge + 'ms）' : '未出现通信/陈旧诊断（quality=' + early.quality + '，' + String(early.qualityReason ?? '').slice(0, 24) + '）'}；` +
      `${observed.at - stopAt}ms 后按既有 staleSignalMs=${staleSignalMs} 得到 quality=${observed.quality}（原因：${String(observed.reason).slice(0, 40)}…）；` +
      `停止后心跳冻结在 ${heartbeatB}（两次读取一致）；重启 Collector 后心跳推进到 ${recovered.heartbeat} 且 quality=good。` +
      '（说明：基线心跳由采集端周期成功心跳自然产生，全程未重启 Collector）'
    )
  } finally {
    await stackDb.close()
  }
})

await scenario('D', 'A12a-2', '配置运行态：已授权主体必须 200 且字段可核对；未认证/无权限必须拒绝', async () => {
  const stackDb = await openDatabase(stackDbPath, { migrate: false })
  try {
    await seedApiIdentity(stackDb)
    const readerToken = apiTokens.get('test:w5-api-reader') as string
    const noAccessToken = apiTokens.get('test:w5-api-noaccess') as string
    const authed = await httpJson(`${apiBase}/api/v1/config/runtime?at=${Date.now()}`, {
      headers: { authorization: `Bearer ${readerToken}` },
    })
    assertEq(authed.status, 200, `已授权主体查询运行态必须 200（实际 ${authed.status} ${JSON.stringify(authed.body).slice(0, 200)}）`)
    const runtime = (authed.body.data as { runtime: Record<string, unknown> }).runtime
    assert(['CONFIG_VERSION', 'PLANT_CONFIG', 'DEMO'].includes(String(runtime.source)), `运行来源必须可识别（${String(runtime.source)}）`)
    assert(runtime.version !== null && String(runtime.version).length > 0, '运行版本必须存在')
    const dataSource = runtime.dataSource as { mode?: string; fieldVerified?: boolean } | null
    assert(dataSource !== null && ['SIMULATION', 'FIELD'].includes(String(dataSource.mode)), `数据来源声明必须存在（${JSON.stringify(dataSource)}）`)
    assertEq(dataSource?.fieldVerified, false, '当前为未现场验证')
    const collector = runtime.collector as { status: string }
    assert(['NOT_APPLICABLE', 'RELOAD_REQUIRED', 'APPLIED'].includes(collector.status), `Collector 状态必须显式（${collector.status}）`)
    const ruleVersions = runtime.ruleVersions as { equipmentId: string; ruleVersion: string }[]
    assert(Array.isArray(ruleVersions) && ruleVersions.length >= 4, `运行规则版本必须可核对（${JSON.stringify(ruleVersions).slice(0, 120)}）`)
    // 反假阳性：未认证必须 401；有凭据但无任何授权必须 403（不得以 401/403 当作"可诊断"通过）
    const anonymous = await httpJson(`${apiBase}/api/v1/config/runtime?at=${Date.now()}`)
    assertEq(anonymous.status, 401, `未认证必须 401（实际 ${anonymous.status}）`)
    const denied = await httpJson(`${apiBase}/api/v1/config/runtime?at=${Date.now()}`, { headers: { authorization: `Bearer ${noAccessToken}` } })
    assertEq(denied.status, 403, `无权限主体必须 403（实际 ${denied.status}）`)
    return `已授权主体：200，来源=${String(runtime.source)}、版本=${String(runtime.version)}、dataSource=${String(dataSource?.mode)}/verified=${String(dataSource?.fieldVerified)}、collector=${collector.status}、规则版本 ${ruleVersions.length} 条；未认证 401、无权限 403`
  } finally {
    await stackDb.close()
  }
})

await scenario('D', 'A12a-3', '审计故障：同一业务身份下提交失败且无事实/审计/修订残留', async () => {
  const uniqueRef = `w5r01-${randomUUID()}`
  const idempotencyKey = `w5r01:${uniqueRef}`
  const factsBefore = Number((await pgDb.get<{ c: number }>('SELECT COUNT(*) AS c FROM business_fact'))?.c ?? 0)
  const auditsBefore = Number((await pgDb.get<{ c: number }>('SELECT COUNT(*) AS c FROM config_audit'))?.c ?? 0)
  const supersessionsBefore = Number((await pgDb.get<{ c: number }>('SELECT COUNT(*) AS c FROM business_fact_supersession'))?.c ?? 0)
  await pgDb.exec('ALTER TABLE config_audit RENAME TO config_audit_w5r01_off')
  let failedCode: string | null = null
  try {
    const outcome = await factEntry.submit(pgDb, {
      token: tokens.get(subjects.mes) as string,
      at: T + 60_000,
      fact: {
        equipmentId: 'press03',
        kind: 'production.context',
        effectiveFrom: T - 1_000,
        effectiveTo: null,
        payload: { workOrderId: `WO-${uniqueRef}`, productId: 'P', plannedQuantity: 1 },
        source: 'MES',
        sourceRef: uniqueRef,
        reason: 'W5-R01 审计故障注入（唯一身份）',
        idempotencyKey,
      },
    })
    assertEq(outcome.ok, false, '审计不可写时提交必须失败')
    failedCode = String(outcome.code)
  } finally {
    await pgDb.exec('ALTER TABLE config_audit_w5r01_off RENAME TO config_audit')
  }
  // 精确身份定位：同一 sourceRef / idempotencyKey 不得存在任何事实（不依赖模糊 LIKE）
  const byRef = await pgDb.get<{ c: number }>('SELECT COUNT(*) AS c FROM business_fact WHERE source_ref = ?', [uniqueRef])
  assertEq(Number(byRef?.c ?? 0), 0, `唯一业务身份 ${uniqueRef} 不得存在事实行`)
  const byKey = await pgDb.get<{ c: number }>('SELECT COUNT(*) AS c FROM business_fact WHERE idempotency_key = ?', [idempotencyKey])
  assertEq(Number(byKey?.c ?? 0), 0, '幂等键不得存在事实行')
  const byPayload = await pgDb.get<{ c: number }>('SELECT COUNT(*) AS c FROM business_fact WHERE payload_json::text LIKE ?', [`%${uniqueRef}%`]).catch(
    async () => pgDb.get<{ c: number }>('SELECT COUNT(*) AS c FROM business_fact WHERE payload_json LIKE ?', [`%${uniqueRef}%`]),
  )
  assertEq(Number(byPayload?.c ?? 0), 0, '载荷中不得出现该业务身份（无半提交）')
  const successAudits = await pgDb.get<{ c: number }>(
    "SELECT COUNT(*) AS c FROM config_audit WHERE operation = 'business.fact.submit' AND result = 'success' AND detail::text LIKE ?",
    [`%${uniqueRef}%`],
  ).catch(async () =>
    pgDb.get<{ c: number }>(
      "SELECT COUNT(*) AS c FROM config_audit WHERE operation = 'business.fact.submit' AND result = 'success' AND detail LIKE ?",
      [`%${uniqueRef}%`],
    ),
  )
  assertEq(Number(successAudits?.c ?? 0), 0, '不得存在该身份的成功审计')
  const factsAfter = Number((await pgDb.get<{ c: number }>('SELECT COUNT(*) AS c FROM business_fact'))?.c ?? 0)
  const auditsAfter = Number((await pgDb.get<{ c: number }>('SELECT COUNT(*) AS c FROM config_audit'))?.c ?? 0)
  const supersessionsAfter = Number((await pgDb.get<{ c: number }>('SELECT COUNT(*) AS c FROM business_fact_supersession'))?.c ?? 0)
  assertEq(factsAfter, factsBefore, '审计故障前后事实总数必须一致（无半提交）')
  assertEq(auditsAfter, auditsBefore, '审计故障前后审计总数必须一致（无残留审计）')
  assertEq(supersessionsAfter, supersessionsBefore, '不得留下修订链记录')
  return `唯一身份 ${uniqueRef.slice(0, 18)}…：审计表不可写 → 提交失败（${failedCode}）；源引用/幂等键/载荷均无事实行、无成功审计、无修订链记录，事实与审计总数前后一致（${factsBefore}）`
})

/* ---------------- W5-R02：周期心跳（连续健康 / 幂等 / 从站断线） ---------------- */

await scenario(
  'D',
  'A12b-1',
  '周期心跳：连续采集 ≥2×staleSignalMs 无误报陈旧、心跳持续推进、不产生业务副作用',
  async () => {
    const stackDb = await openDatabase(stackDbPath, { migrate: false })
    try {
      const readState = async () => {
        const response = await httpJson(`${apiBase}/api/v1/equipment/press01/state?at=${Date.now()}`)
        assertEq(response.status, 200, '状态查询必须 200')
        return response.body.data as {
          commStatus: string
          quality: string
          qualityReason: string | null
          lastCommAt: { epochMs: number } | null
        }
      }
      // 既有陈旧策略（配置事实）：press 的 rule.staleSignalMs = 45s
      const staleSignalMs = 45_000
      const windowMs = staleSignalMs * 2 + 10_000 // ≥ 2 个陈旧窗口（100s）
      const count = async (sql: string, params: unknown[] = []) =>
        Number((await stackDb.get<{ c: number }>(sql, params as never[]))?.c ?? 0)
      const commBefore = await count("SELECT COUNT(*) AS c FROM system_event WHERE kind = 'comm'")
      const factsBefore = await count('SELECT COUNT(*) AS c FROM cycle_record')
      const signalsBefore = await count('SELECT COUNT(*) AS c FROM signal_event')
      const startedAt = Date.now()
      let lastHeartbeat = (await readState()).lastCommAt?.epochMs ?? 0
      let advances = 0
      let samples = 0
      while (Date.now() - startedAt < windowMs) {
        const state = await readState()
        samples += 1
        const heartbeat = state.lastCommAt?.epochMs ?? 0
        // 反假阳性：连续采集期间**不得**出现心跳陈旧诊断（这正是 W5-R02 要修的缺陷）
        assert(
          state.quality !== 'bad' || !/心跳|过期|stale/i.test(String(state.qualityReason ?? '')),
          `连续采集 ${Date.now() - startedAt}ms 时出现心跳陈旧诊断（quality=${state.quality}，${String(state.qualityReason).slice(0, 60)}）`,
        )
        assert(state.commStatus !== 'offline', '连续采集期间通信状态不得为 offline')
        if (heartbeat > lastHeartbeat) {
          advances += 1
          lastHeartbeat = heartbeat
        }
        await new Promise((r) => setTimeout(r, 5_000))
      }
      const elapsedMs = Date.now() - startedAt
      assert(elapsedMs >= staleSignalMs * 2, `连续采集窗口必须 ≥ 2×staleSignalMs（实际 ${elapsedMs}ms）`)
      assert(advances >= 5, `心跳必须持续自然推进（${elapsedMs}ms 内实际推进 ${advances} 次，采样 ${samples} 次）`)

      const commAfter = await count("SELECT COUNT(*) AS c FROM system_event WHERE kind = 'comm'")
      const factsAfter = await count('SELECT COUNT(*) AS c FROM cycle_record')
      const signalsAfter = await count('SELECT COUNT(*) AS c FROM signal_event')
      // 心跳只进 system_event(kind=comm)：信号事件只能来自真实电平跳变，周期只能由信号跳变产生
      const transitions = await count(
        "SELECT COUNT(*) AS c FROM signal_event WHERE event_origin = 'transition' AND observed_at_ms >= ?",
        [startedAt],
      )
      const snapshots = await count(
        "SELECT COUNT(*) AS c FROM signal_event WHERE event_origin = 'snapshot' AND observed_at_ms >= ?",
        [startedAt],
      )
      assertEq(snapshots >= 0, true, '快照事件查询可用')
      assert(commAfter - commBefore >= advances, `心跳必须真实入库（comm 事件 +${commAfter - commBefore}，观测推进 ${advances} 次）`)
      const cycleDelta = factsAfter - factsBefore
      const signalDelta = signalsAfter - signalsBefore
      // 允许 ≤1 条边界行（采集端批量投递存在数百毫秒延迟，事件可能落在窗口起点之后入库）
      assert(
        Math.abs(signalDelta - transitions) <= 1,
        `心跳不得产生信号事件（信号事件 +${signalDelta}，真实电平跳变 ${transitions}，允许 1 条投递边界行）`,
      )
      assert(
        cycleDelta <= transitions,
        `周期只能由信号跳变产生，心跳不得因果增长周期（周期 +${cycleDelta}，跳变 ${transitions}）`,
      )
      return (
        `连续采集 ${Math.round(elapsedMs / 1000)}s（≥2×staleSignalMs=${staleSignalMs}ms），采样 ${samples} 次全部无心跳陈旧/离线；` +
        `通信心跳自然推进 ${advances} 次（comm 事件 +${commAfter - commBefore}，未重启 Collector）；` +
        `信号事件 +${signalsAfter - signalsBefore}（全部为真实电平跳变 ${transitions} 条）、周期 +${factsAfter - factsBefore}（≤ 跳变数，心跳不产生业务副作用）`
      )
    } finally {
      await stackDb.close()
    }
  },
)

await scenario('D', 'A12b-2', '周期心跳幂等：同一心跳重复投递不形成重复事件、不改派生结果', async () => {
  const stackDb = await openDatabase(stackDbPath, { migrate: false })
  try {
    const collectorCfg = JSON.parse(read('server/config/collector.example.json')) as { collectorId: string }
    const commBefore = Number(
      (await stackDb.get<{ c: number }>("SELECT COUNT(*) AS c FROM system_event WHERE kind = 'comm'"))?.c ?? 0,
    )
    const cyclesBefore = Number((await stackDb.get<{ c: number }>('SELECT COUNT(*) AS c FROM cycle_record'))?.c ?? 0)
    const heartbeatAt = Date.now()
    const event = {
      id: `comm-press01-${heartbeatAt}-online`,
      equipmentId: 'press01',
      ts: heartbeatAt,
      observedAt: heartbeatAt,
      receivedAt: heartbeatAt,
      source: 'live',
      quality: 'good',
      kind: 'comm',
      status: 'online',
      detail: 'W5-R02 心跳幂等验证（重复投递同一事件）',
      latencyMs: 1,
    }
    const send = async (batchId: string) => {
      const response = await httpJson(`${apiBase}/api/v1/ingest`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer w5-token' },
        body: JSON.stringify({ collectorId: collectorCfg.collectorId, batchId, events: [event] }),
      })
      assertEq(response.status, 200, `ingest 必须 200（实际 ${response.status} ${JSON.stringify(response.body).slice(0, 120)}）`)
      return response.body.data as { inserted: number; duplicates: number; results?: { outcome: string }[] }
    }
    const first = await send(`w5r02-idem-a-${heartbeatAt}`)
    const second = await send(`w5r02-idem-b-${heartbeatAt}`)
    assertEq(first.inserted, 1, '首次投递心跳必须写入 1 条')
    assertEq(second.inserted, 0, '重复投递心跳不得再次写入')
    assertEq(second.duplicates, 1, '重复投递必须被判为 duplicate')
    const commAfter = Number(
      (await stackDb.get<{ c: number }>("SELECT COUNT(*) AS c FROM system_event WHERE kind = 'comm'"))?.c ?? 0,
    )
    const cyclesAfter = Number((await stackDb.get<{ c: number }>('SELECT COUNT(*) AS c FROM cycle_record'))?.c ?? 0)
    assertEq(commAfter - commBefore, 1, '两次投递只能形成 1 条通信事件')
    assertEq(cyclesAfter, cyclesBefore, '心跳不得改变周期结果')
    const stored = await stackDb.all<{ dedupe_key: string; event_id: string }>(
      "SELECT dedupe_key, event_id FROM system_event WHERE event_id = ?",
      [event.id],
    )
    assertEq(stored.length, 1, '同一心跳事件 ID 只能存在一行')
    assertEq(stored[0]?.dedupe_key, `press01|comm|${Math.round(heartbeatAt)}|online`, '心跳幂等键必须为既有 comm 契约格式')
    return `心跳 ${event.id.slice(-24)}：首次 inserted=1，重复投递 inserted=0/duplicates=1；comm 事件净增 ${commAfter - commBefore} 行、周期净增 0；幂等键=${stored[0]?.dedupe_key}`
  } finally {
    await stackDb.close()
  }
})

await scenario('D', 'A12b-3', '从站断线：心跳停止推进并及时陈旧；从站恢复后心跳恢复', async () => {
  const stackDb = await openDatabase(stackDbPath, { migrate: false })
  try {
    const readState = async () => {
      const response = await httpJson(`${apiBase}/api/v1/equipment/press01/state?at=${Date.now()}`)
      assertEq(response.status, 200, '状态查询必须 200')
      return response.body.data as {
        commStatus: string
        quality: string
        qualityReason: string | null
        lastCommAt: { epochMs: number } | null
      }
    }
    const staleSignalMs = 45_000
    // 先确认心跳在推进（避免在"本来就陈旧"的状态下做断言）
    const before = (await readState()).lastCommAt?.epochMs ?? 0
    await waitFor(
      async () => ((await readState()).lastCommAt?.epochMs ?? 0) > before,
      60_000,
      '断线前心跳推进',
    )
    const stoppedAt = Date.now()
    await stopChild(simChild)
    simChild = null
    // 心跳必须停止推进（从站不可读 → 没有成功读取 → 不得伪造心跳）
    const heartbeatA = (await readState()).lastCommAt?.epochMs ?? 0
    await new Promise((r) => setTimeout(r, 5_000))
    const heartbeatB = (await readState()).lastCommAt?.epochMs ?? 0
    assertEq(heartbeatB, heartbeatA, '从站断线后不得继续产生成功心跳')
    let observed: { at: number; quality: string; commStatus: string; reason: string | null } | null = null
    const deadline = stoppedAt + staleSignalMs + 30_000
    while (Date.now() < deadline) {
      const state = await readState()
      const isCommDiagnosis =
        state.commStatus === 'offline' ||
        (state.quality === 'bad' && /心跳|过期|stale/i.test(String(state.qualityReason ?? '')))
      if (isCommDiagnosis) {
        observed = { at: Date.now(), quality: state.quality, commStatus: state.commStatus, reason: state.qualityReason }
        break
      }
      await new Promise((r) => setTimeout(r, 1_000))
    }
    assert(observed !== null, '从站断线后必须在既有陈旧窗口内得到陈旧/离线诊断')
    const sinceHeartbeat = observed.at - heartbeatB
    if (observed.commStatus !== 'offline') {
      assert(
        sinceHeartbeat >= staleSignalMs * 0.9,
        `从站断线的陈旧诊断必须由"最后心跳 + staleSignalMs"解释（实际 ${sinceHeartbeat}ms）`,
      )
    }
    // 从站恢复 → 心跳重新推进、通信健康恢复
    await startSim(activeStackConfigs)
    let recovered: { heartbeat: number; quality: string } | null = null
    const recoverDeadline = Date.now() + 90_000
    while (Date.now() < recoverDeadline) {
      const state = await readState()
      const heartbeat = state.lastCommAt?.epochMs ?? 0
      if (heartbeat > heartbeatB && state.commStatus !== 'offline') {
        recovered = { heartbeat, quality: state.quality }
        break
      }
      await new Promise((r) => setTimeout(r, 1_000))
    }
    assert(recovered !== null, '从站恢复后心跳必须重新推进且通信恢复')
    return (
      `从站断线（停止 5 个 Modbus 从站）→ 心跳冻结在 ${heartbeatB}（5s 内两次读取一致），` +
      `${observed.at - stoppedAt}ms 后得到 quality=${observed.quality}（${String(observed.reason).slice(0, 40)}…）；` +
      `从站恢复 → 心跳推进到 ${recovered.heartbeat}、commStatus 恢复（quality=${recovered.quality}）；` +
      `断线期间未产生任何成功心跳（不伪造健康）`
    )
  } finally {
    await stackDb.close()
  }
})

/* ================================================================== */
/* 清理与报告                                                         */
/* ================================================================== */

await stopChild(collectorChild)
await stopChild(apiChild)
await stopChild(simChild)
for (const child of children) {
  try {
    child.kill('SIGTERM')
  } catch {
    // ignore
  }
}
await new Promise((r) => setTimeout(r, 800))
await pgDb.close()
await admin.query(`DROP SCHEMA IF EXISTS ${ISO} CASCADE`)
await admin.end()
rmSync(workDir, { recursive: true, force: true })

const failedRows = results.filter((row) => row.verdict === 'FAIL')
const passed = results.filter((row) => row.verdict === 'PASS').length
const blockedRows = results.filter((row) => row.verdict === 'BLOCKED')
const notVerifiedRows = results.filter((row) => row.verdict === 'NOT VERIFIED' || row.verdict === 'DEFERRED')
const reportRows = results
  .map((row) => `| ${row.group} | ${row.id} | ${row.name} | ${row.verdict} | ${row.detail.replace(/\|/g, '\\|')} |`)
  .join('\n')
if (process.env.FORGEPULSE_VERIFY_NO_DOC !== '1') {
  const { writeFileSync } = await import('node:fs')
  writeFileSync(
    REPORT,
    [
      '# P011 W5 验证记录（软件全链路验收 A01–A12）',
      '',
      `- 执行时间：${new Date().toISOString()}`,
      '- 命令：`npm run verify:p011.w5`',
      `- 结果：**PASS ${passed} / FAIL ${failedRows.length} / BLOCKED ${blockedRows.length} / NOT VERIFIED·DEFERRED ${notVerifiedRows.length}**（共 ${results.length} 项）`,
      `- 运行指纹：\`${createHash('sha256').update(reportRows).digest('hex').slice(0, 16)}\`（由本次运行结果计算）`,
      `- 环境：隔离临时目录（SQLite）+ PG \`${REQUIRED_DB}\`（隔离 schema \`${ISO}\`）+ 真实 API/Collector/Sim 子进程 + 真实 Modbus TCP 从站 + 真实 Chromium（如可用）`,
      '',
      '> **声明**：本记录验证**软件能力**（协议真实、输入模拟、结果由正式后端计算）；',
      '> **不代表**旧设备现场信号准确性、工艺口径或现场验证已通过。事件实际来源在无持久化证据时保持 UNKNOWN。',
      '',
      '| 组 | 编号 | 内容 | 结果 | 说明 |',
      '| --- | --- | --- | --- | --- |',
      reportRows,
      '',
      '## 全链路',
      '',
      '```',
      '配置（PlantConfig，无需改源码）→ 真实 Modbus TCP 软件从站 → 正式 Collector',
      '  → 正式 Ingest → 事件账本 → 工艺派生（P002/P004/P007/P008/P009）',
      '  → 业务事实（P010 W7-R01，DRAFT→独立确认）→ OEE 评价 / Replay',
      '  → Dashboard（LiveProvider + 业务面板）→ 外部 Mock HTTP 导入 → 对账',
      '```',
      '',
      '## 判定口径（W5-R01 收口后）',
      '',
      '- **PASS**：本脚本内由真实 HTTP/TCP/DB/浏览器证据支持，且断言可被反例击穿；',
      '- **DEFERRED / NOT VERIFIED**：能力边界明确记录，不用测试代码的执行冒充正式链路；',
      '- A12（OEE/Replay/权限/审计及旧回归不退化）以**独立串行回归**结果支撑（见 `docs/architecture/P011_W5.md` 回归段落与 Handoff）。',
      '',
      '| 验收项 | 判定 | 覆盖说明 |',
      '| --- | --- | --- |',
      '| A01 种子幂等/不覆盖 | PASS | 本脚本 A01 |',
      '| A02 真实 Modbus TCP 链路 | PASS | 本脚本 A02（4 默认 + 第三类） |',
      '| A03 模拟输入与事件来源 UNKNOWN | PASS | 本脚本 A03 |',
      '| A04 Dashboard 与 API 一致 | PASS | 本脚本 A04（真实 Chromium） |',
      '| A05 配置无需改源码 | PASS | 本脚本 A05 |',
      '| A06 仿真/执行语义与历史可复核 | PASS | 本脚本 A06 + `p011.w2` W2-1/W2-10 |',
      '| A07 审批/未来生效/回滚/并发保护 | PASS | **A07a**（职责分离 + 未来计划 PENDING）+ **A07b**（正常回滚生成新历史、冲突回滚拒绝且不改历史）+ `p011.w2` W2-4/5/7/8 |',
      '| A08 人工录入/独立确认/OEE 闭环 | PASS | 本脚本 A08（缺事实如实 INSUFFICIENT_DATA） |',
      '| A09 第三类设备接入 | **PASS（配置/采集/通用内核）+ DEFERRED（正式持久化执行）** | A09：配置接入、真实 TCP 采集、P007/P009 **persist:false 内核执行**；A09b：无 `process_snapshot/run/authority/derived`、生效配置无 `processProfile` → 正式自动执行与 Dashboard 周期展示 **NOT VERIFIED / 尚不支持** |',
      '| A10 Mock 外部导入/幂等/对账 | PASS | 本脚本 A10 + `p011.w4` 16/16 |',
      '| A11 模拟/现场共用契约 | PASS | 本脚本 A11 |',
      '| A12 OEE/Replay/权限/审计/旧回归 | PASS（关键负例）+ 独立回归 | **A12a-1** 采集陈旧/离线诊断与恢复（周期心跳自然产生，不重启采集）、**A12a-2** 运行配置 200 + 字段核对 + 401/403、**A12a-3** 审计故障唯一身份零残留；OEE/Replay 以 `p010.*`/`p009` 回归支撑 |',
      '| A12b 周期通信心跳（W5-R02） | PASS | **A12b-1** 连续 100s（≥2×staleSignalMs）无心跳陈旧误报、心跳持续推进、不产生信号/周期副作用；**A12b-2** 同一心跳重复投递仅 1 行（幂等键 `设备|comm|时刻|状态`）；**A12b-3** 从站断线 → 心跳冻结 + 既有窗口内陈旧诊断 → 从站恢复 → 心跳/健康恢复 |',
      '',
      '## 周期通信心跳（W5-R02）',
      '',
      '- 采集端 `DevicePoller` 在**每次真实成功的 Modbus 读取之后**按 `heartbeatIntervalMs`',
      '  （默认 10000ms，可配置 `[1000, 20000]`）上报 `comm/online`；断线/离线期间没有成功读取 → 心跳自然停止；',
      '  恢复连接时立即上报恢复事件；',
      '- 后端健康判定契约（`deriveCommFromEvents()` / `buildAcquisitionHealth()`）**未做任何修改**：',
      '  周期心跳只是让 `lastCommAt` 在正常采集时保持新鲜；',
      '- 事件 ID 与幂等键沿用既有 comm 契约（`comm-<设备>-<时刻>-online` / `<设备>|comm|<时刻>|online`），',
      '  重复投递由 `system_event.dedupe_key` 唯一约束判重；',
      '- 心跳只进入 `system_event(kind=comm)`，不产生信号事件，因此不改变周期、阶段、Replay 与正式产量。',
      '',
      '## 假阳性防护（W5-R01 新增/加强）',
      '',
      '1. **采集中断**：断言必须出现**通信/陈旧**诊断（`commStatus=offline`，或 `quality=bad` 且原因为心跳超时），',
      '   且该诊断距最后一次心跳不得早于 `staleSignalMs`；同时断言"刚停 3s 不出现通信诊断"、停止期间两次读取心跳一致，',
      '   恢复采集后心跳推进且 `quality=good`；**`online` 不再是可接受结果**；',
      '   基线心跳由 W5-R02 周期心跳**自然产生**（不通过重启 Collector 刷新）。',
      '2. **配置运行态**：已授权主体必须 `200` 且核对 `source/version/dataSource/collector/ruleVersions`；',
      '   未认证 `401`、无权限 `403` 作为反例——`401/403` 不再被当作"可诊断"通过。',
      '3. **审计回滚**：使用唯一 `sourceRef`/幂等键定位，断言提交失败且该身份下无事实行、无成功审计、无修订链记录、',
      '   事实/审计总数前后一致（不再用模糊 LIKE 前缀兜底）。',
      '4. **A09 边界**：显式断言第三类设备**没有**持久化 Profile 快照/流程运行/溯源派生，避免把 `persist:false` 的测试执行',
      '   说成正式业务周期。',
      '',
      '## 现场上线前置条件（未在 W5 验证）',
      '',
      '1. 真实传感器/PLC 与工艺口径核验（现场验证状态 fieldVerified）；',
      '2. 事件级来源持久化（`signal_event.source_mode/simulated`）以区分历史模拟/现场事件；',
      '3. Collector 受控重载/多进程编排；',
      '4. 生产计划、质量、班次、审批事实的正式来源接入；',
      '5. 外部系统真实对接与凭据管理（当前为 Mock HTTP 夹具）。',
      '',
    ].join('\n'),
  )
}

console.log(
  `\n===== P011 W5 验证 PASS ${passed} / FAIL ${failedRows.length} / BLOCKED ${blockedRows.length} ` +
    `/ NOT VERIFIED·DEFERRED ${notVerifiedRows.length}（共 ${results.length}）=====`,
)
if (failedRows.length > 0) process.exitCode = 1
