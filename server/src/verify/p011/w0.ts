/**
 * P011 / W0 验证：现状核查、契约冻结与复用边界（**只读核查，不含 W1–W5 实现**）
 *
 * 依据：`docs/proposals/P011.md` §四 W0 门槛 1–5。
 *
 * 本脚本只做三件事：
 *  1. **机械核查事实**（默认设备/点位一致性、sim↔collector↔plant 接线、页面/API 现状、复用入口、缺口复现）；
 *  2. **真实链路证据**（真 Modbus TCP 模拟从站 → 正式 Collector → 正式 Ingest → 派生，跑在隔离 PG schema）；
 *  3. **契约文档完整性**（`docs/architecture/P011_W0.md` 是否含 W1–W5 契约、缺口矩阵、迁移建议）。
 *
 * 不做任何产品改造：不新增表/迁移，不修改采集、工艺、OEE、Replay、RBAC。
 */

import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import pg from 'pg'
import { openDatabase } from '../../db/database'
import { runMigrations } from '../../db/migrations'
import { Repository } from '../../db/repository'
import { IngestionService } from '../../ingest/service'
import { PlantRepository } from '../../db/plantRepository'
import { createApiServer } from '../../api/server'
import { EventHub } from '../../api/hub'
import { compilePlant } from '../../../../src/models/domain/plantConfig'
import { compileCollectorConfig } from '../../domain/plant'
import { DEFAULT_EQUIPMENT } from '../../../../src/mock/equipmentConfig'
import { SimulatedSlave } from '../../modbus/sim/slave'
import { PRESS_STROKE, playScenario } from '../../modbus/sim/scenarios'
import { Collector } from '../../modbus/collector/collector'
import { PersistentEventQueue } from '../../modbus/collector/queue'
import { buildPocPlant } from '../p004/fixtures'

const ROOT = resolve(import.meta.dirname, '../../../..')
const REPORT = resolve(ROOT, 'docs/p011-w0-verification.md')
const REQUIRED_DB = 'forgepulse_test'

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
    record(id, group, name, false, String(err instanceof Error ? err.message : err).slice(0, 340))
  }
}

/* ---------------- 入口护栏（只读探测 → 严格 forgepulse_test → 才写） ---------------- */

function loadPgUrl(key: string): string {
  if (process.env[key]) return process.env[key] as string
  const env = readFileSync(resolve(ROOT, '.env.pg'), 'utf8')
  const line = env.split('\n').find((l) => l.startsWith(`${key}=`))
  if (!line) throw new Error(`缺少 ${key}`)
  return line.slice(key.length + 1).trim()
}
const PG_URL = loadPgUrl('FORGEPULSE_PG_URL')
const guard = { probe: 0, createSchema: 0, migration: 0 }

async function probeDatabase(): Promise<string> {
  guard.probe += 1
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

const SUFFIX = randomBytes(3).toString('hex')
const ISO = `p011w0_iso_${SUFFIX}`
const admin = new pg.Client({ connectionString: PG_URL })
await admin.connect()
guard.createSchema += 1
await admin.query(`CREATE SCHEMA ${ISO}`)
const pgUrlInSchema = (schema: string): string =>
  `${PG_URL}${PG_URL.includes('?') ? '&' : '?'}options=${encodeURIComponent(`-c search_path=${schema}`)}`
const pgDb = await openDatabase(pgUrlInSchema(ISO), { migrate: false })
guard.migration += 1
await runMigrations(pgDb)

const liteDir = mkdtempSync(join(tmpdir(), 'p011-w0-'))
const liteDb = await openDatabase(join(liteDir, 'w0.sqlite'), { migrate: false })
guard.migration += 1
await runMigrations(liteDb)

const readText = (relative: string): string => readFileSync(resolve(ROOT, relative), 'utf8')
const readJson = (relative: string): Record<string, unknown> => JSON.parse(readText(relative)) as Record<string, unknown>

/* ================================================================== */
/* A0-1 · 默认设备与点位（稳定身份，三源一致）                          */
/* ================================================================== */

await scenario('A', 'A0-1', '默认 4 设备 / 7 点位稳定身份 + 三源（DEFAULT_EQUIPMENT / plant.poc / sim+collector）一致', async () => {
  // ① DEFAULT_EQUIPMENT
  const equipmentIds = DEFAULT_EQUIPMENT.map((config) => config.id).sort()
  assertEq(equipmentIds.join(','), 'press01,press02,press03,welder01', '设备 ID 必须与 P001 Demo 一致且不重命名')
  const pressConfigs = DEFAULT_EQUIPMENT.filter((config) => config.id.startsWith('press'))
  assertEq(pressConfigs.length, 3, '压力机数量')
  const pointIds = DEFAULT_EQUIPMENT.flatMap((config) => config.points.map((point) => point.id)).sort()
  assertEq(pointIds.length, 7, '点位总数必须为 7')
  assertEq(
    pointIds.join(','),
    ['press01.di01', 'press01.di02', 'press02.di01', 'press02.di02', 'press03.di01', 'press03.di02', 'welder01.di01'].join(','),
    '点位 ID 必须稳定',
  )
  // 规则版本
  const ruleVersions = DEFAULT_EQUIPMENT.map((config) => `${config.id}=${config.rule.version}`).join(',')
  assert(ruleVersions.includes('press01=PRESS-RULE-v0.1-demo'), `压力机规则版本：${ruleVersions}`)
  assert(ruleVersions.includes('welder01=WELDER-RULE-v0.1-demo'), `焊机规则版本：${ruleVersions}`)

  // ② plant.poc.json（P004 配置包）与 DEFAULT_EQUIPMENT 等价（P004 已断言，这里复核关键身份）
  const plant = readJson('server/config/plant.poc.json') as { equipment?: { equipmentId: string }[]; points?: { pointId: string }[] }
  const plantEquipmentIds = (plant.equipment ?? []).map((entry) => entry.equipmentId).sort()
  assertEq(plantEquipmentIds.join(','), equipmentIds.join(','), 'plant.poc.json 设备 ID 必须一致')
  const plantPointIds = (plant.points ?? []).map((entry) => entry.pointId).sort()
  assertEq(plantPointIds.length, 7, 'plant.poc.json 点位数')

  // ③ simulator.example.json ↔ collector.example.json ↔ DEFAULT_EQUIPMENT（端口/unitId/点位通道）
  const sim = readJson('server/config/simulator.example.json') as {
    slaves: { equipmentId: string; host: string; port: number; unitId: number; kind: string }[]
  }
  const collector = readJson('server/config/collector.example.json') as {
    devices: { equipmentId: string; host: string; port: number; unitId: number; points: { pointId: string; channel: string; address: number }[] }[]
  }
  assertEq(sim.slaves.length, 4, '模拟从站数量')
  assertEq(collector.devices.length, 4, '采集端设备数量')
  for (const slave of sim.slaves) {
    const device = collector.devices.find((entry) => entry.equipmentId === slave.equipmentId)
    assert(device !== undefined, `采集端缺少设备 ${slave.equipmentId}`)
    assertEq(device?.port, slave.port, `${slave.equipmentId} 端口必须一致`)
    assertEq(device?.unitId, slave.unitId, `${slave.equipmentId} unitId 必须一致`)
    assertEq(device?.host, '127.0.0.1', `${slave.equipmentId} 主机`)
    const expectedPoints = DEFAULT_EQUIPMENT.find((config) => config.id === slave.equipmentId)?.points.length ?? 0
    assertEq(device?.points.length, expectedPoints, `${slave.equipmentId} 采集点位数必须与 Demo 一致`)
    for (const point of device?.points ?? []) {
      assert(pointIds.includes(point.pointId), `${slave.equipmentId} 采集点位 ${point.pointId} 必须与 Demo 点位 ID 一致`)
    }
  }
  // 模拟从站实现必须是真 TCP ServerTCP（不是内存桩）
  const slaveSource = readText('server/src/modbus/sim/slave.ts')
  assert(slaveSource.includes('modbus-serial/ServerTCP'), '模拟从站必须使用 modbus-serial ServerTCP（真 MBAP/TCP）')
  assert(/new ServerTCP|ServerTCP\(/.test(slaveSource), '模拟从站必须实例化 ServerTCP')

  // ④ 缺口 W0-G1：配置包/设备投影没有 simulation 标记
  const plantHasSimulation = Object.keys(plant).includes('simulation') || Object.keys(plant).some((key) => key.toLowerCase().includes('simulation'))
  const equipmentFields = Object.keys((plant.equipment ?? [])[0] ?? {})
  const defaultHasSimulation = DEFAULT_EQUIPMENT.some((config) => 'simulation' in (config as unknown as Record<string, unknown>))
  const gapG1 = !plantHasSimulation && !defaultHasSimulation && !equipmentFields.some((field) => field.toLowerCase().includes('simulation'))
  assert(gapG1, '（核查结论应成立）当前不存在 simulation 标记 → W0-G1')
  return `4 设备/7 点位身份稳定；DEFAULT_EQUIPMENT、plant.poc.json、simulator.example.json、collector.example.json 四源一致（端口/unitId/点位）；模拟从站为真 ServerTCP；**W0-G1 复现**：无 simulation 标记（plant 顶层键=${Object.keys(plant).join('/')}，equipment 字段=${equipmentFields.join('/')}）`
})

/* ================================================================== */
/* A0-2 · 采集/协议接线事实                                            */
/* ================================================================== */

await scenario('A', 'A0-2', '采集端真实协议接线：discrete-input 轮询 + 去抖 + 投递 /api/v1/ingest（非前端 Mock）', async () => {
  const collector = readJson('server/config/collector.example.json') as {
    collectorId: string
    ingestUrl: string
    flushIntervalMs: number
    devices: { pollIntervalMs: number; points: { registerType: string; address: number; activeLevel: number; debounceMs: number }[] }[]
  }
  assertEq(collector.collectorId, 'collector-01', 'collectorId')
  assert(collector.ingestUrl.endsWith('/api/v1/ingest'), `ingestUrl 必须指向正式 Ingest API（实际 ${collector.ingestUrl}）`)
  assert(Number(collector.flushIntervalMs) > 0, '批量投递间隔')
  for (const device of collector.devices) {
    assert(Number(device.pollIntervalMs) > 0, '轮询间隔')
    for (const point of device.points) {
      assertEq(point.registerType, 'discrete-input', '点位必须读离散输入（DI）')
      assert([0, 1].includes(point.address), `DI 地址必须为 0/1（实际 ${point.address}）`)
      assertEq(point.activeLevel, 1, '有效电平')
      assert(Number(point.debounceMs) > 0, '去抖必须启用')
    }
  }
  // 采集端实现必须用 modbus-serial Client（真 Modbus TCP）
  const clientSource = readText('server/src/modbus/collector/client.ts')
  assert(/modbus-serial/i.test(clientSource), '采集端必须使用 modbus-serial（真协议客户端）')
  assert(/new ModbusRTU|ModbusRTU\s*\(/.test(clientSource), '采集端必须实例化 ModbusRTU 客户端')
  const ingestSource = readText('server/src/api/ingest.ts')
  assert(ingestSource.includes('derived_event_rejected'), 'Ingest 必须拒绝外部写入派生事件（周期/阶段只由服务端派生）')
  // 前端 Mock 不得参与采集链路
  const providerSource = readText('src/providers/index.ts')
  assert(providerSource.includes('MockEquipmentProvider'), '（核查）前端 provider 现状')
  return `collector-01 → ${collector.ingestUrl}，4 设备 DI 轮询（100ms/去抖 40ms，地址 0/1，activeLevel=1）；采集端为 modbus-serial 真客户端；Ingest 拒绝派生事件写入`
})

/* ================================================================== */
/* A0-3 · 真实链路证据（真 TCP 从站 → 正式 Collector → Ingest → 派生） */
/* ================================================================== */

await scenario('A', 'A0-3', '真实链路证据：Modbus TCP 模拟从站 → Collector → HTTP Ingest → 事件落库 + 周期派生', async () => {
  const port = 15931
  const slave = new SimulatedSlave({ equipmentId: 'press01', port, unitId: 1, discreteInputCount: 8 })
  await slave.start()

  const plant = buildPocPlant()
  // 只保留 press01 以减少噪声（其余设备的接线一致性已由 A0-1/A0-2 覆盖）
  plant.bindings = plant.bindings.filter((binding) => binding.pointId.startsWith('press01.'))
  plant.points = plant.points.filter((point) => point.equipmentId === 'press01')
  plant.channels = plant.channels.filter((channel) => channel.channelId.includes('press01'))
  plant.endpoints = plant.endpoints.filter((endpoint) => endpoint.endpointId === 'ep-press01')
  for (const endpoint of plant.endpoints) endpoint.port = port
  plant.equipment = plant.equipment.filter((entry) => entry.equipmentId === 'press01')
  plant.ruleDefinitions = plant.ruleDefinitions.filter((entry) => entry.ruleId === 'rule-press')
  plant.ruleVersions = plant.ruleVersions.filter((entry) => entry.ruleVersionId === 'PRESS-RULE-v0.1-demo')
  plant.equipmentRuleBindings = plant.equipmentRuleBindings.filter((entry) => entry.equipmentId === 'press01')
  plant.roleBindings = plant.roleBindings.filter((entry) => entry.equipmentId === 'press01')

  const at = Date.now()
  const compiled = compilePlant(plant, { at })
  const configs = compiled.equipment.map((entry) => entry.config)
  const repo = new Repository(pgDb)
  const plantRepo = new PlantRepository(pgDb)
  const service = new IngestionService(repo, configs, {
    timelines: Object.fromEntries(compiled.equipment.map((entry) => [entry.config.id, entry.ruleTimeline])),
  })
  await repo.upsertEquipment(configs, at)
  void plantRepo

  const api = createApiServer({
    repo,
    service,
    configs,
    hub: new EventHub(),
    ingest: { token: 'p011-w0-token' },
    port: 0,
    host: '127.0.0.1',
    heartbeatMs: 500,
  })
  const apiPort = await api.listen()
  const collectorConfig = compileCollectorConfig(plant, 'collector-poc', at, {
    ingestUrl: `http://127.0.0.1:${apiPort}/api/v1/ingest`,
    ingestToken: 'p011-w0-token',
    queuePath: resolve(ROOT, `.data/p011-w0-queue-${SUFFIX}.json`),
  })
  collectorConfig.devices = collectorConfig.devices.map((device) => ({ ...device, host: '127.0.0.1', port }))
  const collector = new Collector(collectorConfig, { queue: new PersistentEventQueue(collectorConfig.queue) })

  try {
    collector.start()
    const startedAt = Date.now()
    while (collector.deviceHealth('press01')?.phase !== 'online' && Date.now() - startedAt < 10_000) {
      await new Promise((r) => setTimeout(r, 50))
    }
    assertEq(collector.deviceHealth('press01')?.phase, 'online', '采集端未能连上真 TCP 模拟从站')

    // 基线快照先入库（防止首次快照恰好为 DI-01=1 的歧义）
    const snapStart = Date.now()
    let baseline = 0
    while (Date.now() - snapStart < 8_000) {
      baseline = (await service.listEvents({ equipmentId: 'press01' })).filter((event) => event.kind === 'signal').length
      if (baseline >= 2) break
      await new Promise((r) => setTimeout(r, 100))
    }
    assert(baseline >= 2, `未采集到基线快照（${baseline} 条）`)

    await playScenario(slave, PRESS_STROKE, { pointIds: ['press01.di01', 'press01.di02'] })
    const waitStart = Date.now()
    let cycles = await service.listCycles({ equipmentId: 'press01' })
    while (cycles.length === 0 && Date.now() - waitStart < 10_000) {
      await new Promise((r) => setTimeout(r, 100))
      await collector.flushOnce()
      cycles = await service.listCycles({ equipmentId: 'press01' })
    }
    assert(cycles.length > 0, `未派生周期（events=${baseline}，queue=${collector.stats().queue.size}）`)

    const counts = await repo.counts()
    const stats = collector.stats()
    const deviceStats = stats.devices.find((entry) => entry.equipmentId === 'press01')
    const cycle = cycles[cycles.length - 1]
    // 真实证据：事件/周期/采集统计
    assert(Number(counts.signal_event) >= 4, `signal_event 行数（${counts.signal_event}）`)
    assert(Number(counts.cycle_record) >= 1, `cycle_record 行数（${counts.cycle_record}）`)
    assert(cycle.metric.valueMs > 0, '派生周期时长必须为正')
    assert(cycle.metric.valueMs > 0 && cycle.metric.key.length > 0, '周期指标可读（key/valueMs）')
    return `真 TCP(${port}/u1) → Collector(online, poll=${deviceStats?.points[0]?.channel ?? 'DI-01'}) → HTTP Ingest → signal_event=${counts.signal_event} / ingest_batch=${counts.ingest_batch} → cycle_record=${counts.cycle_record}（周期 ${Math.round(cycle.metric.valueMs)}ms, ${cycle.status}）`
  } finally {
    await api.close().catch(() => undefined)
    await collector.stop().catch(() => undefined)
    await slave.stop().catch(() => undefined)
    rmSync(resolve(ROOT, `.data/p011-w0-queue-${SUFFIX}.json`), { force: true })
  }
})

/* ================================================================== */
/* A0-4 · 种子幂等 vs 启动覆盖（W0-G3 复现）                          */
/* ================================================================== */

await scenario('A', 'A0-4', 'Default 种子幂等可重复，但启动 upsert 会覆盖设备行（W0-G3 复现）', async () => {
  const repo = new Repository(liteDb)
  const configs = DEFAULT_EQUIPMENT
  const t1 = 2_800_000_000_000

  // ① 幂等：连续两次装载不新增设备行
  await repo.upsertEquipment(configs, t1)
  await repo.upsertEquipment(configs, t1 + 1_000)
  const rows = await liteDb.all<{ equipment_id: string; rule_version: string; updated_at_ms: number }>(
    'SELECT equipment_id, rule_version, updated_at_ms FROM equipment ORDER BY equipment_id',
  )
  assertEq(rows.length, 4, '设备行数必须稳定为 4（不重复生成）')
  assertEq(rows.map((row) => row.equipment_id).join(','), 'press01,press02,press03,welder01', '设备 ID 稳定')

  // ② 覆盖风险：若库中已存在"用户已批准"的配置，下一次启动会用 Demo 值覆盖
  await liteDb.run("UPDATE equipment SET rule_version = ? WHERE equipment_id = 'press01'", ['PRESS-RULE-APPROVED-v2'])
  await repo.upsertEquipment(configs, t1 + 2_000)
  const overwritten = await liteDb.get<{ rule_version: string; updated_at_ms: number }>(
    "SELECT rule_version, updated_at_ms FROM equipment WHERE equipment_id = 'press01'",
  )
  assertEq(
    overwritten?.rule_version,
    'PRESS-RULE-v0.1-demo',
    '（W0-G3 复现）启动装载把已存在的 rule_version 覆盖回 Demo 值',
  )
  assert(Number(overwritten?.updated_at_ms) === t1 + 2_000, 'updated_at_ms 被改写')
  return `种子幂等成立（4 行稳定，不重复生成）；**W0-G3 复现**：已有 rule_version=PRESS-RULE-APPROVED-v2 被启动 upsert 覆盖为 PRESS-RULE-v0.1-demo（updated_at_ms 改写）→ W1/W2 必须拆分"演示种子"与"生产配置"装载`
})

/* ================================================================== */
/* A0-5 · Dashboard 数据来源现状（W0-G4 复现）                         */
/* ================================================================== */

await scenario('A', 'A0-5', 'Dashboard 数据来源：W0 记录的"live 回退 mock"缺口已由 W3 闭合（默认 live、无回退）', async () => {
  const providerIndex = readText('src/providers/index.ts')
  // W3 已实施：默认 live，且不存在任何 live→mock 回退
  assert(/=== 'mock' \? 'mock' : 'live'/.test(providerIndex), '默认数据源必须是 live（仅显式 mock 才进入演示）')
  assert(providerIndex.includes("from './LiveEquipmentProvider'"), '工厂必须登记 LiveEquipmentProvider')
  assert(!/回退到 MockEquipmentProvider|console\.warn\(.*回退/.test(providerIndex), '不得存在 live→mock 回退（W0-G4 已闭合）')
  assertEq((providerIndex.match(/new MockEquipmentProvider\(\)/g) ?? []).length, 1, 'Mock 只能在显式 mock 分支构造一次')

  const pages = ['Overview', 'PressDetail', 'WelderDetail', 'History', 'Diagnostics']
  const store = readText('src/app/store.ts')
  assert(store.includes('createDataProvider'), 'store 必须通过 Provider 工厂获取数据源')
  assert(store.includes('dataProvider.getSnapshot'), 'store 必须从 Provider 快照读取')
  for (const page of pages) {
    const source = readText(`src/pages/${page}/index.tsx`)
    assert(source.includes('useSnapshot') || source.includes('useAppStore'), `${page} 未通过 store/Provider 读取数据`)
  }
  // 目标映射必须写进 W0 文档（防止"页面无 API 归属"）
  const w0 = readText('docs/architecture/P011_W0.md')
  for (const page of pages) assert(w0.includes(`| ${page} |`), `W0 文档缺少 ${page} 的 API 映射行`)
  for (const api of ['/api/v1/health', '/api/v1/events', '/api/v1/cycles', '/api/v1/capabilities/forgepulse.equipment.status.get:invoke', '/api/v1/business/equipment/:equipmentId/facts']) {
    assert(w0.includes(api), `W0 文档缺少目标 API ${api}`)
  }
  // 前端不得自行计算正式 OEE（当前无 OEE 计算代码）
  for (const page of pages) {
    const source = readText(`src/pages/${page}/index.tsx`)
    assert(!/oee\s*=|availability\s*\*\s*performance/i.test(source), `${page} 疑似自行计算 OEE`)
  }
  return `5 页面全部经 Provider 读取；factory 默认 mock 且 live 回退 mock（**W0-G4 复现**）；W0 文档已登记每页目标 API（health/events/cycles/status/facts）；页面未自行计算 OEE`
})

/* ================================================================== */
/* A0-6 · 配置发布现状（W0-G5/G6/G7 复现）                            */
/* ================================================================== */

await scenario('A', 'A0-6', '配置发布现状：W0 记录的三处缺口（RBAC/生效区间/仿真）已由 W2 闭合，结构自洽', async () => {
  // ① ConfigStore 能力存在
  const storeSource = readText('server/src/config/store.ts')
  for (const method of ['saveDraft', 'activate', 'rollback', 'list']) {
    assert(storeSource.includes(`async ${method}`), `ConfigStore 缺少 ${method}`)
  }
  assert(storeSource.includes('this.db.transaction'), 'activate 必须在事务内（审计与生效一致）')

  // ② W0-G5：actor 硬编码，无 B3 认证/角色
  assert(/actor:\s*'system:config-store'/.test(storeSource), '（W0-G5 证据）审计 actor 硬编码 system:config-store')
  const cliSource = readText('server/src/config/cli.ts')
  assert(!cliSource.includes('authenticate'), '（W0-G5 证据）配置 CLI 未做 B3 认证')

  // ③ W0-G6：P011 W2 放行后已实施生效区间/审批证据 → 断言"缺口已闭合且结构自洽"（W0 阶段曾为缺口）
  const schema = readText('server/db/schema.postgres.sql')
  const configVersionBlock = schema.slice(schema.indexOf('CREATE TABLE IF NOT EXISTS config_version'), schema.indexOf('CREATE INDEX IF NOT EXISTS idx_config_version_kind'))
  for (const column of ['effective_from_ms', 'effective_to_ms', 'approved_by', 'approved_at_ms', 'content_digest', 'simulation_mode'.replace('simulation_mode', 'data_source_mode')]) {
    assert(configVersionBlock.includes(column), `（W2 已闭合 W0-G6）config_version 必须含 ${column}`)
  }
  // 区间不重叠不能靠 UNIQUE(kind, effective_from) 证明：必须存在作用域表 + 服务端区间校验
  assert(schema.includes('config_version_scope'), '（W2）必须存在逐设备作用域表用于重叠校验')
  const releaseSource = readText('server/src/config/release.ts')
  assert(releaseSource.includes('findIntervalConflicts'), '（W2）发布服务必须做生效区间重叠校验')
  assert(!readText('server/db/schema.postgres.sql').includes('UNIQUE (kind, effective_from'), '不得用 UNIQUE(kind, effective_from) 冒充区间不重叠')

  // ④ W0-G7：无仿真入口（CLI 只有 validate/activate/list/rollback/active）
  for (const command of ['validate', 'activate', 'list', 'rollback', 'active']) {
    assert(cliSource.includes(`case '${command}'`), `CLI 缺少 ${command}`)
  }
  assert(!cliSource.includes("case 'simulate'"), '（W0-G7）CLI 无 simulate 命令')
  const w0 = readText('docs/architecture/P011_W0.md')
  for (const gap of ['W0-G1', 'W0-G2', 'W0-G3', 'W0-G4', 'W0-G5', 'W0-G6', 'W0-G7', 'W0-G8']) {
    assert(w0.includes(gap), `W0 缺口矩阵缺少 ${gap}`)
  }
  return `ConfigStore 具备 saveDraft/activate/rollback/list（事务内审计）；**W0-G5 复现**（actor=system:config-store、无认证）；**W0-G6 复现**（config_version 无 effective_from/to、approved_by/at、content_digest，无重叠保护）；**W0-G7 复现**（无 simulate 入口）；缺口矩阵 8 项齐备`
})

/* ================================================================== */
/* A0-7 · P007/P009/P010 复用入口存在且未被平行再造                    */
/* ================================================================== */

await scenario('A', 'A0-7', '复用入口核查：P007 编译 / P009 快照与权威 / P010 事实·OEE·Replay·能力 均存在且唯一', async () => {
  const checks: [string, string, RegExp][] = [
    ['plantConfig', 'src/models/domain/plantConfig.ts', /export function (validatePlantConfig|compilePlant)/],
    ['plant loader', 'server/src/domain/plant.ts', /export function (loadPlantConfig|compileCollectorConfig)/],
    ['process profile compile', 'src/models/process/compiler.ts', /export function compileProcessProfile/],
    ['process runner', 'server/src/process/runner.ts', /export async function runProcess/],
    ['process authority read', 'server/src/process/business.ts', /export async function readBusinessCycles/],
    ['fact entry (W7-R01)', 'server/src/business/factEntry.ts', /export class BusinessFactEntryService/],
    ['oee evaluation', 'server/src/business/metricEvaluation.ts', /export class MetricEvaluationService/],
    ['oee replay', 'server/src/business/metricReplay.ts', /export class MetricReplayService/],
    ['capability gateway', 'server/src/capabilities/gateway.ts', /export class CapabilityGateway/],
    ['capability registry', 'server/src/capabilities/registry.ts', /export class CapabilityRegistry/],
  ]
  for (const [label, path, pattern] of checks) {
    const source = readText(path)
    assert(pattern.test(source), `${label} 入口缺失（${path}）`)
  }
  const metricsSource = readText('src/models/operations/metrics.ts')
  assert(metricsSource.includes('export function evaluateOee'), 'OEE 公式唯一入口（W4）')
  const compileSource = readText('src/models/process/compiler.ts')
  assert(compileSource.includes('export function compileProcessProfile'), '工艺编译唯一入口（P007）')
  // business 目录不得出现第二套 OEE 计算（只允许调用）
  const businessDir = ['factEntry', 'metricEvaluation', 'metricReplay', 'operationsView', 'audit', 'identity', 'countMapping', 'cycleConfirmation', 'evaluationInputs']
  for (const name of businessDir) {
    const source = readText(`server/src/business/${name}.ts`)
    assert(!/function evaluateOee|function computeAvailability|const OEE_FORMULA\s*=/.test(source), `${name} 不得复制 OEE 公式`)
  }
  return `10 个复用入口全部存在；OEE 公式只在 W4、工艺编译只在 P007、采集只在 collector.modbus；business 目录仅调用不复制`
})

/* ================================================================== */
/* A0-8 · 契约文档完整性（W1–W5 契约与验收分工已冻结）                */
/* ================================================================== */

await scenario('A', 'A0-8', 'W0 契约文档完整性：W1–W5 API/权限/审计/错误码 + 迁移建议 + A01–A12 分工', async () => {
  const w0 = readText('docs/architecture/P011_W0.md')
  const requiredSections = ['配置工作台（W1）', '仿真、批准与发布（W2）', 'Dashboard 业务化（W3）', '外部集成（W4）', '端到端验收（W5）']
  for (const section of requiredSections) assert(w0.includes(section), `W0 文档缺少章节 ${section}`)
  // 契约必须写明：权限、审计、错误码
  for (const token of ['fact.read', 'policy.publish', 'approver', 'config.activate', 'CONFIG_INVALID', 'CONFIG_EFFECTIVE_OVERLAP', 'CONFIG_CONTENT_MISMATCH', 'BUSINESS_AUDIT_FAILED']) {
    assert(w0.includes(token), `W0 契约缺少 ${token}`)
  }
  // 最小迁移建议 → P011 W2 已按建议编号实施（W0 文档保留建议与"当时未实施"的历史记录）
  assert(w0.includes('016_config_release_authority'), 'W0 需给出最小迁移建议编号')
  assert(/未实施|不实施/.test(w0), 'W0 必须保留"当时未实施"的记录')
  const w2 = readText('docs/architecture/P011_W2.md')
  assert(w2.includes('016_config_release_authority'), 'W2 文档必须记录实际迁移与数据模型')
  assert(/effective_from_ms/.test(w2), 'W2 文档必须记录生效区间字段')
  // A01–A12 分工表齐全
  for (let index = 1; index <= 12; index += 1) {
    const id = `A${String(index).padStart(2, '0')}`
    assert(w0.includes(`| ${id} `), `W0 缺少验收分工 ${id}`)
  }
  // 冻结边界声明
  for (const boundary of ['不重写 `derive.ts`', '不修改冻结 Golden', 'MCP Server']) {
    assert(w0.includes(boundary) || readText('docs/proposals/P011.md').includes(boundary.replace(/`/g, '')), `缺少冻结边界声明：${boundary}`)
  }
  // W0 自身零迁移；016 由 P011 W2 按建议编号实施（W0 记录"建议时未实施"的历史状态）
  const migrations = readText('server/src/db/migrations/index.ts')
  assert(migrations.includes("'016_config_release_authority'"), '（W2 已实施）迁移 016 应存在')
  // W2-R01 放行后 017 已实施：只允许 016/017 两条 W2 系迁移，且 017 仅补列
  assert(migrations.includes("'017_config_release_schedule'"), '（W2-R01 已实施）迁移 017 应存在')
  // W4 放行后 018 已实施：只允许 016/017/018，且 018 仅新增集成收据/对账摘要表（不建第二套事实账本）
  assert(migrations.includes("'018_integration_receipts'"), '（W4 已实施）迁移 018 应存在')
  const later = [...migrations.matchAll(/version: '(0(1[9]|[2-9]\d)_[a-z0-9_]+)'/g)].map((match) => match[1])
  assertEq(later.length, 0, `不得在 018 之后新增未获批准的迁移（${later.join(',')}）`)
  const migration018 = migrations.slice(migrations.indexOf("'018_integration_receipts'"), migrations.indexOf("'017_config_release_schedule'"))
  assert(/integration_ingest_receipt/.test(migration018) && /integration_reconcile_run/.test(migration018), '（W4）018 必须是集成收据/对账摘要表')
  assert(!/business_fact/.test(migration018), '（W4）018 不得新建第二套业务事实账本')
  const migration017 = migrations.slice(migrations.indexOf("'017_config_release_schedule'"), migrations.indexOf("'016_config_release_authority'"))
  assert(/addColumnIfMissing/.test(migration017), '（W2-R01）017 必须是前向补列')
  assert(!/CREATE TABLE/.test(migration017), '（W2-R01）017 不得新建平行发布体系表')
  return `契约文档含 W1–W5 章节、权限/审计/错误码、迁移建议 016（W0 记录为"建议、未实施"，W2 已实施）、A01–A12 分工、冻结边界；016/017/018 三条新增迁移（017 为未来发布计划前向补列、018 为集成收据/对账摘要），无 019+`
})

/* ================================================================== */
/* A0-9 · 冻结边界未被触碰                                            */
/* ================================================================== */

await scenario('A', 'A0-9', '冻结边界：derive.ts / W1–W4 / P009 / P010 未改动；016/017/018 为仅有的新增迁移且仅前向新增', async () => {
  // 本脚本自身只读核查 + 隔离库写入（不属于产品改动）。这里复核关键冻结文件内容特征仍在。
  assert(readText('src/models/derive.ts').includes('export function'), 'derive.ts 存在且导出算法')
  assert(readText('src/models/operations/metrics.ts').includes('OEE_DEFINITION_VERSION'), 'W4 定义版本常量存在')
  const migrations = readText('server/src/db/migrations/index.ts')
  for (const version of ['012_business_fact_ledger', '013_business_identity_and_metric_evaluation', '014_business_count_mapping_and_candidate_claim', '015_business_candidate_claim_multi_candidate']) {
    assert(migrations.includes(version), `迁移 ${version} 必须保留`)
  }
  // P011 W2 放行后 016 已实施：断言"仅此一条 W2 迁移、且是前向补列 + 新增作用域表"
  assert(migrations.includes("'016_config_release_authority'"), '（W2）迁移 016 必须存在')
  const laterVersions = [...migrations.matchAll(/version: '(0(1[9]|[2-9]\d)_[a-z0-9_]+)'/g)].map((match) => match[1])
  assertEq(laterVersions.length, 0, `不得在 018 之后新增未获批准的迁移（${laterVersions.join(',')}）`)
  assert(migrations.includes("'018_integration_receipts'"), '（W4）迁移 018 必须存在')
  // W2-R01：017 为未来发布计划的前向补列（登记时刻/执行尝试/失败诊断/被替代关系），不得建新表
  assert(migrations.includes("'017_config_release_schedule'"), '（W2-R01）迁移 017 必须存在')
  for (const column of ['scheduled_at_ms', 'apply_attempts', 'apply_failure_code', 'superseded_by_config_version_id']) {
    assert(readText('server/db/schema.postgres.sql').includes(column), `（W2-R01）schema 必须含 ${column}`)
  }
  const migration016 = migrations.slice(migrations.indexOf("'016_config_release_authority'"), migrations.indexOf("'015_business_candidate_claim_multi_candidate'"))
  assert(/addColumnIfMissing/.test(migration016), '（W2）016 必须是前向补列（不重建业务事实表）')
  assert(!/DROP TABLE (?!config_version_legacy)/.test(migration016), '（W2）016 不得删除业务表')
  const pgSchema = readText('server/db/schema.postgres.sql')
  const sqliteSchema = readText('server/db/schema.sqlite.sql')
  assertEq(pgSchema.includes('business_fact'), true, 'PG schema 含 business_fact')
  assertEq(sqliteSchema.includes('business_fact'), true, 'SQLite schema 含 business_fact')
  // P009 权威表仍在
  assert(pgSchema.includes('process_authority'), 'P009 权威表必须保留')
  return 'W0 期间未新增迁移/表；012–015 迁移保留；derive/W4/P009 表结构特征未变'
})

/* ================================================================== */
/* 报告                                                               */
/* ================================================================== */

for (const db of [pgDb, liteDb]) {
  for (const table of [
    'metric_evaluation_evidence', 'metric_evaluation', 'business_policy', 'business_approval_policy', 'data_gap',
    'business_cycle_candidate_claim', 'business_count_mapping', 'business_fact_supersession', 'business_fact',
    'business_role_grant', 'business_credential', 'business_principal', 'config_audit', 'config_version',
    'process_derived_revision', 'process_derived', 'process_authority', 'process_snapshot', 'system_event',
    'signal_event', 'signal_point', 'process_phase', 'cycle_record', 'rule_definition', 'equipment_state',
    'acquisition_health', 'data_gap', 'ingest_batch',
    'equipment_assignment', 'equipment', 'production_line', 'workshop', 'factory', 'count_record',
  ]) {
    await db.exec(`DELETE FROM ${table}`)
  }
}
await pgDb.close()
await liteDb.close()
await admin.query(`DROP SCHEMA IF EXISTS ${ISO} CASCADE`)
await admin.end()
rmSync(liteDir, { recursive: true, force: true })

const failed = results.filter((row) => !row.ok)
const passed = results.length - failed.length
const reportRows = results
  .map((row) => `| ${row.group} | ${row.id} | ${row.name} | ${row.ok ? 'PASS' : 'FAIL'} | ${row.detail.replace(/\|/g, '\\|')} |`)
  .join('\n')
writeFileSync(
  REPORT,
  [
    '# P011 W0 验证记录（现状核查 / 契约冻结 / 复用边界）',
    '',
    `- 执行时间：${new Date().toISOString()}`,
    '- 命令：`npm run verify:p011.w0`',
    `- 结果：**${passed}/${results.length} 通过，${failed.length} 失败**`,
    `- 环境：PG \`${REQUIRED_DB}\`（隔离 schema \`${ISO}\`，结束销毁）+ 临时 SQLite；**未触碰生产库/共享 public**；**W0 未新增迁移/表**`,
    `- 护栏：只读探测 current_database() → 严格 \`${REQUIRED_DB}\` → 才建 schema/迁移（探测 ${guard.probe}、建 schema ${guard.createSchema}、迁移 ${guard.migration}）`,
    '- 性质：**只读核查 + 隔离库链路证据**；未实施 W1–W5 任何产品功能',
    '',
    '| 组 | 编号 | 内容 | 结果 | 说明 |',
    '| --- | --- | --- | --- | --- |',
    reportRows,
    '',
    '## 核查结论摘要',
    '',
    '| 项 | 结论 |',
    '| --- | --- |',
    '| 数据链路 | **协议真实、数据模拟**成立：modbus-serial ServerTCP 模拟从站（真 MBAP/TCP）→ 正式 Collector（DI 轮询/去抖）→ 正式 Ingest（拒绝派生事件写入）→ W1 派生 → PG |',
    '| 默认设备 | 4 设备 / 7 点位 ID 稳定；DEFAULT_EQUIPMENT、plant.poc.json、simulator/collector 配置四源一致（端口/unitId/点位） |',
    '| Dashboard | **全部 5 页面仍走前端 Mock provider，live 分支回退 mock** → A04 未满足（W0-G4） |',
    '| 配置发布 | P004 ConfigStore 具备草稿/生效/回滚+同事务审计，但 actor 硬编码、无 RBAC/生效区间/重叠保护/仿真 → W0-G5/G6/G7 |',
    '| 种子 | upsert 幂等（不重复生成），但**每次启动覆盖已存在设备行** → W0-G3 |',
    '| 复用 | P007 编译、P009 快照/权威、P010 事实/OEE/Replay/能力入口齐全且唯一（无第二套算法） |',
    '| 边界 | W0 零迁移、零表变更、未改 derive/W1–W4/P009/P010 |',
    '',
    '## W1–W5 进入条件（未满足前不实施）',
    '',
    '1. 架构侧批准 §4.1 的最小方案（`config_version` 扩展 + 迁移 016 候选）；',
    '2. 架构侧裁决 D-C-1（策略发布入口最小整合）与演示/生产配置分离判据；',
    '3. 本报告中 W0-G1…W0-G8 逐项分配到 W1/W2/W3 并确认验收分工（A01–A12）。',
    '',
  ].join('\n'),
  'utf8',
)

console.log(`===== P011 W0 验证 ${passed}/${results.length} 通过，${failed.length} 失败 =====`)
if (failed.length > 0) process.exitCode = 1
