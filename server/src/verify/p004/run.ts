import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { openDatabase, parseSchemaTables, type SqlDatabase } from '../../db/database'
import { Repository } from '../../db/repository'
import { PlantRepository } from '../../db/plantRepository'
import { migrateToP004, snapshotFacts } from '../../db/migration004'
import { IngestionService } from '../../ingest/service'
import { computeSnapshot as compileSnapshot } from '../../domain/engine'
import { compilePlant, validatePlantConfig, type PlantConfig } from '../../../../src/models/domain/plantConfig'
import { metricReadiness } from '../../../../src/models/domain/oee'
import { listRuleImplementations } from '../../../../src/models/domain/ruleRegistry'
import { compileCollectorDevices, loadPlantConfig } from '../../domain/plant'
import { ConfigStore } from '../../config/store'
import { DEFAULT_EQUIPMENT } from '../../../../src/mock/equipmentConfig'
import { signalDedupeKey } from '../../../../src/models/contract'
import type { EquipmentEvent, SignalEvent } from '../../../../src/models/types'
import { T0, T1, T2, buildMultiPlant, buildPocPlant } from './fixtures'

import { silenceVerifyLogs } from '../support/quiet'

silenceVerifyLogs()

/**
 * P004 架构验证（V1–V10 + 配置生命周期）
 *
 * 复现：npm run verify:p004
 * 说明：验证的是"新领域模型与配置体系在真实代码上是否成立"，
 *       不包含真实硬件、PostgreSQL 驱动与生产级 OEE 计算。
 */

const ROOT = resolve(import.meta.dirname, '../../../..')
const DATA_DIR = resolve(ROOT, '.data/p004')
const SCHEMA_SQLITE = readFileSync(resolve(ROOT, 'server/db/schema.sqlite.sql'), 'utf8')
const LEGACY_SCHEMA = readFileSync(resolve(ROOT, 'server/db/legacy/schema.p003.1.sqlite.sql'), 'utf8')

const results: { id: string; name: string; ok: boolean; detail: string }[] = []

function record(id: string, name: string, ok: boolean, detail: string) {
  results.push({ id, name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${id} | ${name}${detail ? ` | ${detail}` : ''}`)
}

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message)
}

async function scenario(id: string, name: string, fn: () => Promise<string> | string) {
  try {
    record(id, name, true, (await fn()) ?? '')
  } catch (err) {
    record(id, name, false, String(err instanceof Error ? err.message : err).slice(0, 400))
  }
}

let seq = 0
function freshDbPath(tag: string): string {
  seq += 1
  mkdirSync(DATA_DIR, { recursive: true })
  const path = resolve(DATA_DIR, `${tag}-${seq}.sqlite`)
  for (const suffix of ['', '-wal', '-shm']) rmSync(`${path}${suffix}`, { force: true })
  return path
}

interface Ctx {
  db: SqlDatabase
  repo: Repository
  plantRepo: PlantRepository
  service: IngestionService
  close: () => Promise<void>
}

async function setup(plant: PlantConfig, at: number): Promise<Ctx> {
  const db = await openDatabase(freshDbPath('p004'))
  const repo = new Repository(db)
  const plantRepo = new PlantRepository(db)
  await plantRepo.applyPlantConfig(plant, at)
  const compiled = compilePlant(plant, { at })
  const configs = compiled.equipment.map((c) => c.config)
  await repo.upsertEquipment(configs, at)
  const service = new IngestionService(repo, configs)
  return { db, repo, plantRepo, service, close: () => db.close() }
}

let evtSeq = 0
function sig(equipmentId: string, pointId: string, channel: string, level: 0 | 1, ts: number): SignalEvent {
  evtSeq += 1
  const edge = level === 1 ? 'rising' : 'falling'
  return {
    id: `p4-${evtSeq}-${equipmentId}-${channel}-${ts}`,
    kind: 'signal',
    equipmentId,
    pointId,
    channel,
    level,
    edge,
    ts,
    observedAt: ts,
    source: 'live',
    quality: 'good',
    dedupeKey: signalDedupeKey({ equipmentId, pointId, observedAt: ts, edge, level }),
  }
}

function comm(equipmentId: string, status: 'online' | 'offline', ts: number): EquipmentEvent {
  evtSeq += 1
  return {
    id: `p4-${evtSeq}-${equipmentId}-comm-${ts}`,
    kind: 'comm',
    equipmentId,
    ts,
    observedAt: ts,
    source: 'live',
    quality: 'good',
    status,
    detail: `模拟 ${status}`,
  }
}

/* ================================================================== */
/* V1 多工厂 / 多产线                                                  */
/* ================================================================== */

await scenario('V1', '多工厂多产线：资源层级完整且设备归属按时间解析、互不混淆', async () => {
  const plant = buildMultiPlant()
  const ctx = await setup(plant, T0 + 1000)
  try {
    assert(plant.factories.length === 2, `工厂数 ${plant.factories.length}`)
    assert(plant.lines.length === 4, `产线数 ${plant.lines.length}`)

    const atT0 = T0 + 1000
    const lineABefore = (await ctx.plantRepo.equipmentInLine('line-f1-a', atT0)).sort()
    const lineBBefore = (await ctx.plantRepo.equipmentInLine('line-f1-b', atT0)).sort()
    const lineC = (await ctx.plantRepo.equipmentInLine('line-f2-c', atT0)).sort()

    assert(lineABefore.includes('press01') && lineABefore.includes('press02'), `A 线早期应含 press01/02：${lineABefore}`)
    assert(lineBBefore.length === 0, `B 线早期应为空：${lineBBefore}`)
    assert(lineC.join(',') === 'press03', `C 线应只有 press03：${lineC}`)

    // 工厂↔产线↔设备 关系不串厂
    const f1Lines = new Set(plant.lines.filter((l) => l.workshopId === 'ws-f1-main').map((l) => l.lineId))
    assert(!f1Lines.has('line-f2-c'), '工厂一不应包含工厂二的产线')

    const compiled = compilePlant(plant, { at: atT0 })
    const press01 = compiled.equipment.find((e) => e.config.id === 'press01')!
    assert(press01.config.line === '冲压线 A', `press01 归属 ${press01.config.line}`)
    const press03 = compiled.equipment.find((e) => e.config.id === 'press03')!
    assert(press03.config.line === '冲压线 C', `press03 归属 ${press03.config.line}`)

    return `2 工厂 / 4 产线 / 5 设备；A 线 ${lineABefore.join(',')}；C 线 ${lineC.join(',')}`
  } finally {
    await ctx.close()
  }
})

/* ================================================================== */
/* V2 共享采集端点                                                    */
/* ================================================================== */

await scenario('V2', '一个采集端点服务两台设备：通道映射到各自逻辑点位与设备', async () => {
  const plant = buildMultiPlant()
  const ctx = await setup(plant, T0 + 1000)
  try {
    const devices = compileCollectorDevices(plant, 'collector-01', T0 + 1000)
    const shared = devices.filter((d) => d.port === 15121)
    assert(shared.length === 2, `共享端点应产出 2 个轮询实例，实际 ${shared.length}`)
    const ids = shared.map((d) => d.equipmentId).sort()
    assert(ids.join(',') === 'press01,press02', `实例设备 ${ids}`)
    const p1 = shared.find((d) => d.equipmentId === 'press01')!
    const p2 = shared.find((d) => d.equipmentId === 'press02')!
    // T0 时 aux 点位尚未接入（绑定自 T2 生效）
    assert(p1.points.length === 2, `press01 在 T0 应有 2 个有效点位，实际 ${p1.points.length}`)
    const p1Later = compileCollectorDevices(plant, 'collector-01', T2 + 1000).find((d) => d.equipmentId === 'press01')!
    assert(p1Later.points.length === 3, `press01 在 T2 后应有 3 个点位，实际 ${p1Later.points.length}`)

    // 同一端点不同地址 → 不同逻辑点位
    const p2Addrs = p2.points.map((p) => p.address).sort((a, b) => a - b)
    assert(p2Addrs.join(',') === '3,4', `press02 地址 ${p2Addrs}`)
    assert(p1.instanceId === 'press01@ep-shared-1', `实例标识 ${p1.instanceId}`)

    // 事件归属：同一端点产生的两个设备事件进入各自设备流
    await ctx.service.ingest([sig('press01', 'press01.di01', 'DI-01', 1, T0 + 2000), sig('press02', 'press02.di01', 'DI-01', 1, T0 + 2000)])
    const p1Events = await ctx.service.listEvents({ equipmentId: 'press01' })
    const p2Events = await ctx.service.listEvents({ equipmentId: 'press02' })
    assert(p1Events.length === 1 && p2Events.length === 1, `事件分流失败：${p1Events.length}/${p2Events.length}`)

    const p1Runtime = compileSnapshot(
      compilePlant(plant, { at: T0 + 2000 }).equipment.find((e) => e.config.id === 'press01')!.config,
      p1Events,
      T0 + 3000,
    ).runtime
    assert(p1Runtime.state.points['press01.di01']?.level === 1, 'press01 DI-01 电平未建立')

    return `共享端点 :15121 → press01(${p1.points.map((p) => p.channel).join('/')}) + press02(${p2.points.map((p) => p.channel).join('/')})`
  } finally {
    await ctx.close()
  }
})

/* ================================================================== */
/* V3 单设备多采集源                                                  */
/* ================================================================== */

await scenario('V3', '一台设备从两个采集端点取信号：事件进入同一设备流，各自保留质量与时间', async () => {
  const plant = buildMultiPlant()
  const ctx = await setup(plant, T0 + 1000)
  try {
    const devices = compileCollectorDevices(plant, 'collector-02', T0 + 1000)
    const instances = devices.filter((d) => d.equipmentId === 'press03')
    assert(instances.length === 2, `press03 应有 2 个轮询实例，实际 ${instances.length}`)
    assert(
      instances.map((d) => d.instanceId).sort().join(',') === 'press03@ep-press03-a,press03@ep-press03-b',
      `实例 ${instances.map((d) => d.instanceId)}`,
    )
    const ports = instances.map((d) => d.port).sort((a, b) => a - b)
    assert(ports.join(',') === '15122,15123', `端点端口 ${ports}`)

    await ctx.service.ingest([
      { ...sig('press03', 'press03.di01', 'DI-01', 1, T0 + 2000), quality: 'good' as const },
      { ...sig('press03', 'press03.di02', 'DI-02', 1, T0 + 2500), quality: 'uncertain' as const },
    ])
    const events = (await ctx.service.listEvents({ equipmentId: 'press03' })).filter((e) => e.kind === 'signal')
    assert(events.length === 2, `设备流事件数 ${events.length}`)
    assert(new Set(events.map((e) => e.pointId)).size === 2, '两个点位应进入同一设备流')
    const q = events.map((e) => e.quality).sort().join(',')
    assert(q === 'good,uncertain', `质量标记未保留：${q}`)

    return `press03 ← :15122 DI-01(good) + :15123 DI-02(uncertain)，同一事件流`
  } finally {
    await ctx.close()
  }
})

/* ================================================================== */
/* V4 传感器扩展（2 DI → 3 DI）                                        */
/* ================================================================== */

await scenario('V4', '压力机从 2 DI 扩到 3 DI：身份不变、历史可查、规则仍按原两路运行', async () => {
  const plant = buildMultiPlant()
  const before = compilePlant(plant, { at: T0 + 1000 })
  const after = compilePlant(plant, { at: T2 + 1000 })
  const ctx = await setup(plant, T2 + 1000)
  try {
    const p1Before = before.equipment.find((e) => e.config.id === 'press01')!.config
    const p1After = after.equipment.find((e) => e.config.id === 'press01')!.config
    assert(p1Before.points.length === 2, `扩展前点位数 ${p1Before.points.length}`)
    assert(p1After.points.length === 3, `扩展后点位数 ${p1After.points.length}`)
    assert(p1After.id === p1Before.id, '设备 ID 变化')
    assert(
      p1Before.points.map((p) => p.id).every((id) => p1After.points.some((p) => p.id === id)),
      '旧点位 ID 丢失',
    )
    assert(p1After.points.some((p) => p.id === 'press01.di03'), '新点位未生效')

    // 规则仍只使用 start/bottom（aux 不参与工艺阶段）
    const roleIds = Object.values(after.equipment.find((e) => e.config.id === 'press01')!.rolePointIds).sort()
    assert(roleIds.join(',') === 'press01.di01,press01.di02', `规则角色点位 ${roleIds}`)
    assert(p1After.rule.type === 'press', `规则类型 ${p1After.rule.type}`)

    // 历史事件仍可查询；新点位可采集
    const oldTs = T0 + 10_000
    await ctx.service.ingest([
      sig('press01', 'press01.di01', 'DI-01', 1, oldTs),
      sig('press01', 'press01.di02', 'DI-02', 1, oldTs + 900),
      sig('press01', 'press01.di02', 'DI-02', 0, oldTs + 1400),
      sig('press01', 'press01.di01', 'DI-01', 0, oldTs + 1750),
      sig('press01', 'press01.di03', 'DI-03', 1, T2 + 5000),
    ])
    const oldEvents = (await ctx.service.listEvents({ equipmentId: 'press01', to: T2 })).filter((e) => e.kind === 'signal')
    assert(oldEvents.length === 4, `历史事件 ${oldEvents.length} ≠ 4`)
    const newEvents = (await ctx.service.listEvents({ equipmentId: 'press01', from: T2 })).filter((e) => e.kind === 'signal')
    assert(newEvents.length === 1, `新点位事件 ${newEvents.length}`)

    const cycles = await ctx.service.listCycles({ equipmentId: 'press01' })
    assert(cycles.length === 1, `周期数 ${cycles.length}`)
    const recomputedV4 = await ctx.service.recompute(p1After, T2 + 6000)
    const phaseKeys = new Set(recomputedV4.runtime.phases.map((p) => p.phase))
    for (const key of phaseKeys) {
      assert(['pressing', 'bottom', 'returning', 'idle'].includes(key), `出现未定义阶段：${key}`)
    }

    return `点位 2 → 3（press01.di01/di02 不变，新增 di03），规则角色仍为 start/bottom，历史 4 条事件可查`
  } finally {
    await ctx.close()
  }
})

/* ================================================================== */
/* V5 新设备类型（无规则实现）                                         */
/* ================================================================== */

await scenario('V5', '未配置规则的设备类型：可注册采集、存原始事件，但明确无阶段/周期', async () => {
  const plant = buildMultiPlant()
  const at = T0 + 1000
  const ctx = await setup(plant, at)
  try {
    const compiled = compilePlant(plant, { at })
    const conveyor = compiled.equipment.find((e) => e.config.id === 'conveyor01')!
    assert(conveyor.ruleImplemented === false, 'conveyor01 不应有规则实现')
    assert(conveyor.config.rule.type === 'unconfigured', `规则类型 ${conveyor.config.rule.type}`)

    // 采集原始事件
    await ctx.service.ingest([
      sig('conveyor01', 'conveyor01.di01', 'DI-01', 1, at + 1000),
      sig('conveyor01', 'conveyor01.di02', 'DI-02', 1, at + 2000),
      sig('conveyor01', 'conveyor01.di01', 'DI-01', 0, at + 3000),
    ])
    const events = (await ctx.service.listEvents({ equipmentId: 'conveyor01' })).filter((e) => e.kind === 'signal')
    assert(events.length === 3, `原始事件 ${events.length}`)
    assert((await ctx.service.listCycles({ equipmentId: 'conveyor01' })).length === 0, '未配置规则不应产生周期')

    const runtime = compileSnapshot(conveyor.config, events, at + 4000).runtime
    assert(runtime.phases.length === 0, `阶段数 ${runtime.phases.length}（应为 0）`)
    assert(runtime.state.phase === 'unknown', `phase=${runtime.state.phase}`)
    assert(runtime.state.quality === 'uncertain', `quality=${runtime.state.quality}`)
    assert(/未配置规则/.test(runtime.state.qualityReason ?? ''), `原因：${runtime.state.qualityReason}`)
    assert(runtime.state.points['conveyor01.di02']?.level === 1, '电平仍应记录')

    return `conveyor01：${events.length} 条原始事件入库，0 周期/0 阶段，state=unknown(uncertain)，电平已记录`
  } finally {
    await ctx.close()
  }
})

/* ================================================================== */
/* V6 规则版本切换                                                    */
/* ================================================================== */

await scenario('V6', '规则版本按生效区间解析；重算结果标注所用版本（历史归属可追溯）', async () => {
  const plant = buildMultiPlant()
  const ctx = await setup(plant, T0 + 1000)
  try {
    // 时间点解析
    assert(await ctx.plantRepo.ruleVersionAt('press03', T0 + 1000) === 'PRESS-RULE-v1', 'T0 应解析到 v1')
    assert(await ctx.plantRepo.ruleVersionAt('press03', T2 + 1000) === 'PRESS-RULE-v2', 'T2 后应解析到 v2')
    assert(await ctx.plantRepo.ruleVersionAt('press01', T2 + 1000) === 'PRESS-RULE-v1', 'press01 应仍为 v1')

    const v1 = compilePlant(plant, { at: T0 + 1000 }).equipment.find((e) => e.config.id === 'press03')!.config
    const v2 = compilePlant(plant, { at: T2 + 1000 }).equipment.find((e) => e.config.id === 'press03')!.config
    assert(v1.rule.version === 'PRESS-RULE-v1', `v1 编译版本 ${v1.rule.version}`)
    assert(v2.rule.version === 'PRESS-RULE-v2', `v2 编译版本 ${v2.rule.version}`)
    if (v1.rule.type !== 'press' || v2.rule.type !== 'press') throw new Error('press03 规则类型异常')
    assert(v1.rule.maxActionMs === 2400 && v2.rule.maxActionMs === 3000, `阈值未随版本变化：${v1.rule.maxActionMs}/${v2.rule.maxActionMs}`)

    // 同一事实集合，用不同版本重算 → 派生记录标注各自版本（可追溯）
    const ts = T0 + 20_000
    const events: EquipmentEvent[] = [
      sig('press03', 'press03.di01', 'DI-01', 1, ts),
      sig('press03', 'press03.di02', 'DI-02', 1, ts + 900),
      sig('press03', 'press03.di02', 'DI-02', 0, ts + 1400),
      sig('press03', 'press03.di01', 'DI-01', 0, ts + 1750),
    ]
    await ctx.service.ingest(events, { now: ts + 3000 })
    const cyclesV1 = compileSnapshot(v1, events, ts + 3000).runtime.cycles
    const cyclesV2 = compileSnapshot(v2, events, ts + 3000).runtime.cycles
    assert(cyclesV1.length === 1 && cyclesV2.length === 1, '两版本都应算出 1 个周期')
    assert(cyclesV1[0].ruleVersion === 'PRESS-RULE-v1', `v1 标注 ${cyclesV1[0].ruleVersion}`)
    assert(cyclesV2[0].ruleVersion === 'PRESS-RULE-v2', `v2 标注 ${cyclesV2[0].ruleVersion}`)
    assert(cyclesV1[0].cycleKey !== cyclesV2[0].cycleKey, '不同规则版本的周期键应不同（避免覆盖）')

    return `press03: T0→v1、T2→v2；同一事实重算分别标注 v1/v2，cycleKey 不冲突`
  } finally {
    await ctx.close()
  }
})

/* ================================================================== */
/* V7 设备迁移                                                        */
/* ================================================================== */

await scenario('V7', '设备从 A 线迁至 B 线：历史归属不随当前产线漂移', async () => {
  const plant = buildMultiPlant()
  const ctx = await setup(plant, T0 + 1000)
  try {
    // 迁移前（T0 附近）与迁移后（T1 之后）各产生一个周期
    const beforeTs = T0 + 60_000
    const afterTs = T1 + 60_000
    const mkCycle = (base: number, seqId: number): EquipmentEvent[] => [
      sig('press02', 'press02.di01', 'DI-01', 1, base),
      sig('press02', 'press02.di02', 'DI-02', 1, base + 900),
      sig('press02', 'press02.di02', 'DI-02', 0, base + 1400),
      sig('press02', 'press02.di01', 'DI-01', 0, base + 1750),
    ].map((e) => ({ ...e, id: `${e.id}-${seqId}` }))

    await ctx.service.ingest(mkCycle(beforeTs, 1), { now: afterTs + 5000 })
    await ctx.service.ingest(mkCycle(afterTs, 2), { now: afterTs + 5000 })

    const allCycles = await ctx.service.listCycles({ equipmentId: 'press02' })
    assert(allCycles.length === 2, `周期数 ${allCycles.length}`)

    const lineABefore = await ctx.plantRepo.cycleCountByLine('line-f1-a', T0, T1 - 1)
    const lineBBefore = await ctx.plantRepo.cycleCountByLine('line-f1-b', T0, T1 - 1)
    const lineAAfter = await ctx.plantRepo.cycleCountByLine('line-f1-a', T1, T1 + 3600_000)
    const lineBAfter = await ctx.plantRepo.cycleCountByLine('line-f1-b', T1, T1 + 3600_000)

    assert(lineABefore === 1, `迁移前 A 线应计 1 个，实际 ${lineABefore}`)
    assert(lineBBefore === 0, `迁移前 B 线应计 0，实际 ${lineBBefore}`)
    assert(lineAAfter === 0, `迁移后 A 线应计 0，实际 ${lineAAfter}`)
    assert(lineBAfter === 1, `迁移后 B 线应计 1，实际 ${lineBAfter}`)

    return `press02：T0 周期→A 线（1），T1 后周期→B 线（1）；历史归属未漂移`
  } finally {
    await ctx.close()
  }
})

/* ================================================================== */
/* V8 POC 兼容性                                                      */
/* ================================================================== */

await scenario('V8', 'POC 配置（4 设备/7 点位）编译结果与原运行时配置等价', () => {
  const plant = buildPocPlant()
  const compiled = compilePlant(plant, { at: T0 + 1000 })
  const issues = validatePlantConfig(plant).filter((i) => i.severity === 'error')
  assert(issues.length === 0, `配置校验错误：${issues.map((i) => i.code).join(',')}`)
  assert(compiled.equipment.length === DEFAULT_EQUIPMENT.length, `设备数 ${compiled.equipment.length}`)

  for (const original of DEFAULT_EQUIPMENT) {
    const got = compiled.equipment.find((e) => e.config.id === original.id)
    assert(got, `缺少设备 ${original.id}`)
    assert(got.config.code === original.code, `${original.id} code=${got.config.code}`)
    assert(got.config.name === original.name, `${original.id} name=${got.config.name}`)
    assert(got.config.rule.type === original.rule.type, `${original.id} rule.type=${got.config.rule.type}`)
    assert(got.config.rule.version === original.rule.version, `${original.id} rule.version=${got.config.rule.version}`)
    assert(
      got.config.points.map((p) => p.id).sort().join(',') === original.points.map((p) => p.id).sort().join(','),
      `${original.id} 点位集合不一致`,
    )
    assert(
      got.config.points.map((p) => `${p.channel}@${p.address}`).sort().join(',') ===
        original.points.map((p) => `${p.channel}@${p.address}`).sort().join(','),
      `${original.id} 通道/地址不一致`,
    )
    if (original.rule.type === 'press' && got.config.rule.type === 'press') {
      assert(got.config.rule.startPointId === original.rule.startPointId, `${original.id} start 角色绑定不一致`)
      assert(got.config.rule.endPointId === original.rule.endPointId, `${original.id} bottom 角色绑定不一致`)
    }
    if (original.rule.type === 'welder' && got.config.rule.type === 'welder') {
      assert(got.config.rule.arcPointId === original.rule.arcPointId, `${original.id} arc 角色绑定不一致`)
    }
  }

  const loaderLoaded = loadPlantConfig(resolve(ROOT, 'server/config/plant.poc.json'))
  assert(loaderLoaded.equipment.length === 4, `JSON 样例设备数 ${loaderLoaded.equipment.length}`)

  return `4 设备 / 7 点位与原配置等价；规则版本与角色绑定一致；server/config/plant.poc.json 可加载`
})

/* ================================================================== */
/* V9 Schema 迁移（P003.1 → P004）                                     */
/* ================================================================== */

await scenario('V9', '旧库迁移：事实身份/时间戳/幂等键不变，派生可重算一致，重复迁移幂等', async () => {
  const path = freshDbPath('legacy')
  const legacy = await openDatabase(path, { migrate: false })
  await legacy.exec(LEGACY_SCHEMA)
  const legacyRepo = new Repository(legacy)
  await legacyRepo.upsertEquipment(DEFAULT_EQUIPMENT, T0)
  const legacyService = new IngestionService(legacyRepo, DEFAULT_EQUIPMENT)

  const ts = T0 + 100_000
  await legacyService.ingest(
    [
      sig('press01', 'press01.di01', 'DI-01', 1, ts),
      sig('press01', 'press01.di02', 'DI-02', 1, ts + 900),
      sig('press01', 'press01.di02', 'DI-02', 0, ts + 1400),
      sig('press01', 'press01.di01', 'DI-01', 0, ts + 1750),
      comm('press01', 'offline', ts + 2000),
      comm('press01', 'online', ts + 4000),
      sig('welder01', 'welder01.di01', 'DI-01', 1, ts + 5000),
      sig('welder01', 'welder01.di01', 'DI-01', 0, ts + 5800),
    ],
    { now: ts + 8000 },
  )

  const before = await snapshotFacts(legacy)
  const cyclesBefore = (await legacyService.listCycles({})).map((c) => [c.cycleKey, Math.round(c.metric.valueMs), c.status])
  assert(before.signal_event === 6 && before.system_event === 2, `事实数 ${before.signal_event}/${before.system_event}`)
  assert(cyclesBefore.length >= 2, `迁移前周期数 ${cyclesBefore.length}`)

  const report = await migrateToP004(legacy, SCHEMA_SQLITE, DEFAULT_EQUIPMENT, ts + 9000)
  assert(report.preserved, `事实被改变：${JSON.stringify(report.factsBefore)} → ${JSON.stringify(report.factsAfter)}`)
  assert(report.entityCounts.equipment_type === 2, `设备类型 ${report.entityCounts.equipment_type}`)
  assert(report.entityCounts.acquisition_endpoint === 4, `端点 ${report.entityCounts.acquisition_endpoint}`)
  assert(report.entityCounts.signal_binding === 7, `绑定 ${report.entityCounts.signal_binding}`)
  assert(report.entityCounts.rule_version_def >= 2, `规则版本 ${report.entityCounts.rule_version_def}`)

  // 迁移后重算与迁移前一致
  const cyclesAfter = (await legacyService.listCycles({})).map((c) => [c.cycleKey, Math.round(c.metric.valueMs), c.status])
  assert(JSON.stringify(cyclesAfter) === JSON.stringify(cyclesBefore), '迁移后周期不一致')
  const recomputed = await legacyService.recompute(DEFAULT_EQUIPMENT[0], ts + 9000)
  assert(
    recomputed.runtime.cycles.some((c) => Math.round(c.metric.valueMs) === 900),
    '迁移后重算未得到 900ms 下压段',
  )

  // 幂等：再迁移一次，实体与事实都不重复
  const counts1 = await new PlantRepository(legacy).counts()
  await migrateToP004(legacy, SCHEMA_SQLITE, DEFAULT_EQUIPMENT, ts + 10_000)
  const counts2 = await new PlantRepository(legacy).counts()
  assert(JSON.stringify(counts1) === JSON.stringify(counts2), '重复迁移产生了重复实体')
  assert((await snapshotFacts(legacy)).signal_event === before.signal_event, '重复迁移改变了事实数')

  await legacy.close()
  return `事实 ${before.signal_event}+${before.system_event} 条完好；回填 类型2/端点4/绑定7；重算周期一致；二次迁移幂等`
})

/* ================================================================== */
/* V10 OEE 模型                                                       */
/* ================================================================== */

await scenario('V10', 'OEE 基础模型可表达班次/上下文/停机/计数，且动作周期≠合格产量', async () => {
  const plant = buildMultiPlant()
  const ctx = await setup(plant, T2 + 1000)
  try {
    const counts = await ctx.plantRepo.counts()
    assert(counts.equipment_operating_state === 2, `运行状态记录 ${counts.equipment_operating_state}`)
    assert(counts.downtime_record === 1, `停机记录 ${counts.downtime_record}`)
    assert(counts.count_record === 2, `计数记录 ${counts.count_record}`)
    assert(counts.metric_rule_version === 1, `指标口径版本 ${counts.metric_rule_version}`)

    // 动作周期与产量记录是不同实体：不能互相推导
    const ts = T2 + 10_000
    await ctx.service.ingest([
      sig('press01', 'press01.di01', 'DI-01', 1, ts),
      sig('press01', 'press01.di02', 'DI-02', 1, ts + 900),
      sig('press01', 'press01.di02', 'DI-02', 0, ts + 1400),
      sig('press01', 'press01.di01', 'DI-01', 0, ts + 1750),
    ])
    const cycles = await ctx.service.listCycles({ equipmentId: 'press01' })
    assert(cycles.length === 1, `周期数 ${cycles.length}`)

    const goodRow = await ctx.db.get<{ q: number }>(
      "SELECT quantity AS q FROM count_record WHERE equipment_id = 'press01' AND kind = 'good'",
    )
    const good = goodRow!.q
    assert(good === 1180, `合格数 ${good}`)
    assert(good !== (cycles.length as number), '不得把周期数等同于合格产量')

    // 运行状态必须带来源，且与工艺阶段分离
    const states = await ctx.db.all<{ state: string; source: string }>(
      "SELECT state, source FROM equipment_operating_state WHERE equipment_id = 'press01'",
    )
    assert(states.every((s) => ['plc', 'sensor', 'rule-derived', 'manual'].includes(s.source)), '运行状态缺少合法来源')
    const phaseKeys = new Set(['pressing', 'bottom', 'returning', 'arc-active'])
    assert(states.every((s) => !phaseKeys.has(s.state)), '运行状态与工艺阶段被混用')

    // 指标就绪判定：缺计划时间时不得声称可计算
    const metric = plant.oee!.metricRuleVersions[0]
    const notReady = metricReadiness(metric, { shift: true, 'operating-state': true, count: true })
    assert(notReady.ready === false && notReady.missing.includes('planned-time'), `就绪判定 ${JSON.stringify(notReady)}`)
    const ready = metricReadiness(metric, { shift: true, 'operating-state': true, count: true, downtime: true, 'planned-time': true })
    assert(ready.ready === true, '数据齐备时应判定可计算')

    return `班次2/上下文1/运行状态2/停机1/计数2/口径1；周期1 ≠ 合格数1180；缺 planned-time 时 readiness=false`
  } finally {
    await ctx.close()
  }
})

/* ================================================================== */
/* C1 配置生命周期（草稿→校验→生效→回滚）                              */
/* ================================================================== */

await scenario('C1', '配置生命周期：非法配置拒绝生效，合法配置可生效并回滚到历史版本', async () => {
  const ctx = await setup(buildPocPlant(), T0 + 1000)
  try {
    const store = new ConfigStore(ctx.db)
    const good = buildPocPlant()
    const bad: PlantConfig = { ...buildMultiPlant(), points: [] }

    const goodRecord = await store.saveDraft({ kind: 'plant', version: 'poc-v1', payload: good, issues: [] })
    assert(goodRecord.status === 'draft', `草稿状态 ${goodRecord.status}`)

    const badIssues = validatePlantConfig(bad)
    const badRecord = await store.saveDraft({ kind: 'plant', version: 'broken-v1', payload: bad, issues: badIssues })
    assert(badRecord.status === 'rejected', `非法配置状态 ${badRecord.status}`)

    let blocked = false
    try {
      await store.activate(badRecord.configVersionId)
    } catch {
      blocked = true
    }
    assert(blocked, '非法配置竟然可以生效')

    const active = await store.activate(goodRecord.configVersionId)
    assert(active.status === 'active', `生效状态 ${active.status}`)
    assert((await store.active('plant'))?.configVersionId === goodRecord.configVersionId, '当前生效版本不正确')

    // 新版本生效 → 旧版本自动归档
    const second = await store.saveDraft({ kind: 'plant', version: 'poc-v1-1', payload: good, issues: [] })
    await store.activate(second.configVersionId)
    const archived = await store.get(goodRecord.configVersionId)
    assert(archived?.status === 'archived', `旧版本状态 ${archived?.status}`)

    // 回滚
    await store.rollback(goodRecord.configVersionId)
    assert((await store.active('plant'))?.configVersionId === goodRecord.configVersionId, '回滚未生效')
    const versions = await store.list('plant')
    assert(versions.length === 3, `版本历史 ${versions.length}`)

    return `非法版本被拒（${badIssues.filter((i) => i.severity === 'error').length} 项错误）且无法生效；生效→归档→回滚链路正确`
  } finally {
    await ctx.close()
  }
})

/* ================================================================== */
/* 汇总                                                               */
/* ================================================================== */

// schema 一致性（PG ↔ SQLite）
const pgTables = parseSchemaTables(readFileSync(resolve(ROOT, 'server/db/schema.postgres.sql'), 'utf8'))
const liteTables = parseSchemaTables(SCHEMA_SQLITE)
const missingTables = [...pgTables.keys()].filter((t) => !liteTables.has(t))
const missingCols: string[] = []
for (const [table, cols] of pgTables) {
  const other = liteTables.get(table)
  if (!other) continue
  for (const c of cols) if (!other.includes(c)) missingCols.push(`${table}.${c}`)
}
record(
  'S1',
  'PG 与 SQLite 目标 Schema 表/列一致（含 P004 新表）',
  missingTables.length === 0 && missingCols.length === 0,
  missingTables.length + missingCols.length === 0
    ? `${pgTables.size} 张表、${[...pgTables.values()].reduce((a, c) => a + c.length, 0)} 列一致`
    : `缺失表 ${missingTables.join(',')}；缺失列 ${missingCols.slice(0, 5).join(',')}`,
)

const finalPassed = results.filter((r) => r.ok).length
const finalFailed = results.filter((r) => !r.ok)
const md = [
  '# P004 架构验证记录（V1–V10 + 配置生命周期）',
  '',
  `- 执行时间：${new Date().toISOString()}`,
  `- 结果：**${finalPassed}/${results.length} 项通过**`,
  '- 复现命令：`npm run verify:p004`',
  `- 规则实现注册表：${listRuleImplementations().map((r) => r.key).join(', ')}`,
  '',
  '| ID | 用例 | 结果 | 证据 |',
  '| --- | --- | --- | --- |',
  ...results.map((r) => `| ${r.id} | ${r.name} | ${r.ok ? '通过' : '**失败**'} | ${(r.detail || '').replace(/\|/g, '/')} |`),
  '',
  '> 本阶段验证的是领域模型/配置体系在现有代码上的可行性；不含真实 PostgreSQL、真实硬件与生产级 OEE 计算。',
  '',
].join('\n')

await await import('node:fs').then((fs) => {
  fs.writeFileSync(resolve(ROOT, 'docs/p004-verification.md'), md, 'utf8')
  console.log(`\n===== P004 验证 ${finalPassed}/${results.length} 通过，${finalFailed.length} 失败 =====`)
  if (finalFailed.length) console.log(finalFailed.map((f) => `- ${f.id} ${f.name} :: ${f.detail}`).join('\n'))
  process.exit(finalFailed.length ? 1 : 0)
})
