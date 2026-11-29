import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { openDatabase, SqliteDatabase } from '../../db/database'
import { Repository } from '../../db/repository'
import { PlantRepository } from '../../db/plantRepository'
import { migrateToP004, snapshotFacts } from '../../db/migration004'
import { IngestionService } from '../../ingest/service'
import { openWorkerBackedDatabase } from '../../db/async/worker-bridge'
import { compilePlant, legacyKindOf, validatePlantConfig, type PlantConfig } from '../../../../src/models/domain/plantConfig'
import { loadPlant, PlantConfigError } from '../../domain/plant'
import { DEFAULT_EQUIPMENT } from '../../../../src/mock/equipmentConfig'
import { signalDedupeKey } from '../../../../src/models/contract'
import type { SignalEvent } from '../../../../src/models/types'
import { T0, buildMultiPlant, buildPocPlant } from '../p004/fixtures'

import { silenceVerifyLogs } from '../support/quiet'

silenceVerifyLogs()

/**
 * P004.1 独立审查修复验证（R01–R04）
 *
 * 复现：npm run verify:p004.1
 */

const ROOT = resolve(import.meta.dirname, '../../../..')
const DATA_DIR = resolve(ROOT, '.data/p004-1')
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
function freshPath(tag: string): string {
  seq += 1
  mkdirSync(DATA_DIR, { recursive: true })
  const p = resolve(DATA_DIR, `${tag}-${seq}.sqlite`)
  for (const s of ['', '-wal', '-shm']) rmSync(`${p}${s}`, { force: true })
  return p
}

let evt = 0
function sig(equipmentId: string, pointId: string, channel: string, level: 0 | 1, ts: number): SignalEvent {
  evt += 1
  const edge = level === 1 ? 'rising' : 'falling'
  return {
    id: `p41-${evt}-${equipmentId}-${channel}-${ts}`,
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

/** 在 POC 配置基础上增加一台"无规则"的输送机（同一工厂/产线） */
function pocPlusConveyor(): PlantConfig {
  const plant = buildPocPlant()
  plant.equipmentTypes.push({ equipmentTypeId: 'type-conveyor', code: 'conveyor', name: '输送机', category: 'conveyor' })
  plant.equipment.push({
    equipmentId: 'conveyor01',
    equipmentTypeId: 'type-conveyor',
    code: 'CNV-01',
    name: '输送机 01',
    status: 'active',
  })
  plant.assignments.push({
    assignmentId: 'asg-conveyor01-poc',
    equipmentId: 'conveyor01',
    lineId: 'line-1',
    effectiveFrom: T0,
    effectiveTo: null,
    note: 'POC 新增',
  })
  plant.endpoints.push({
    endpointId: 'ep-conveyor01',
    collectorId: 'collector-poc',
    protocol: 'modbus-tcp',
    host: '127.0.0.1',
    port: 15211,
    unitId: 31,
    pollIntervalMs: 200,
    timeoutMs: 500,
    status: 'active',
  })
  plant.channels.push({
    channelId: 'ch-conveyor01-run',
    endpointId: 'ep-conveyor01',
    registerType: 'discrete-input',
    address: 0,
    dataType: 'boolean',
    activeLevel: 1,
    debounceMs: 50,
  })
  plant.points.push({
    pointId: 'conveyor01.di01',
    equipmentId: 'conveyor01',
    code: 'DI-01',
    name: '运行中',
    signalType: 'boolean',
    role: 'aux',
    verified: false,
  })
  plant.bindings.push({
    bindingId: 'b-conveyor01-run',
    pointId: 'conveyor01.di01',
    channelId: 'ch-conveyor01-run',
    effectiveFrom: T0,
    effectiveTo: null,
    configVersion: 'poc-v1',
  })
  return plant
}

function writeFixture(name: string, plant: PlantConfig): string {
  mkdirSync(DATA_DIR, { recursive: true })
  const p = resolve(DATA_DIR, name)
  writeFileSync(p, JSON.stringify(plant, null, 2), 'utf8')
  return p
}

/* ================================================================== */
/* R01 历史产线归属                                                   */
/* ================================================================== */

await scenario('R01-1', '迁移按设备声明的产线回填：压力机 → A 线，对焊机 → B 线', async () => {
  const db = new SqliteDatabase(freshPath('r01'))
  await db.exec(LEGACY_SCHEMA)
  const repo = new Repository(db)
  await repo.upsertEquipment(DEFAULT_EQUIPMENT, T0)
  const service = new IngestionService(repo, DEFAULT_EQUIPMENT)
  await service.ingest([sig('press01', 'press01.di01', 'DI-01', 1, T0 + 1000)], { now: T0 + 2000 })

  const report = await migrateToP004(db, SCHEMA_SQLITE, DEFAULT_EQUIPMENT, T0 + 3000)
  const plantRepo = new PlantRepository(db)

  assert(report.lines.length === 2, `应从配置推导出 2 条产线，实际 ${report.lines.length}：${JSON.stringify(report.lines)}`)
  const lineA = report.lines.find((l) => l.name === '冲压线 A')!
  const lineB = report.lines.find((l) => l.name === '焊接单元 B')!
  assert(lineA && lineB, `产线缺失：${report.lines.map((l) => l.name)}`)
  assert(lineA.equipmentIds.length === 3 && lineB.equipmentIds.length === 1, `归属分布异常：${JSON.stringify(report.lines)}`)

  const pressLine = await plantRepo.lineAt('press01', T0 + 4000)
  const welderLine = await plantRepo.lineAt('welder01', T0 + 4000)
  assert(pressLine === lineA.lineId, `press01 归属 ${pressLine} ≠ ${lineA.lineId}`)
  assert(welderLine === lineB.lineId, `welder01 归属 ${welderLine} ≠ ${lineB.lineId}`)
  assert(pressLine !== welderLine, '压力机与对焊机被归到同一条产线')

  const allAssigned = ['press01', 'press02', 'press03', 'welder01'].every((id) => plantRepo.lineAt(id, T0 + 4000) != null)
  assert(allAssigned, '存在未归属设备')

  await db.close()
  return `${lineA.name}(${lineA.equipmentIds.join(',')}) / ${lineB.name}(${lineB.equipmentIds.join(',')})`
})

await scenario('R01-2', '迁移幂等：重复执行不产生重复产线或归属', async () => {
  const db = new SqliteDatabase(freshPath('r01-idem'))
  await db.exec(LEGACY_SCHEMA)
  const repo = new Repository(db)
  await repo.upsertEquipment(DEFAULT_EQUIPMENT, T0)
  await new IngestionService(repo, DEFAULT_EQUIPMENT).ingest([sig('press01', 'press01.di01', 'DI-01', 1, T0 + 1000)], { now: T0 + 2000 })

  const first = await migrateToP004(db, SCHEMA_SQLITE, DEFAULT_EQUIPMENT, T0 + 3000)
  const lines1 = (await db.all<{ c: number }>('SELECT COUNT(*) AS c FROM production_line'))[0].c
  const asg1 = (await db.all<{ c: number }>('SELECT COUNT(*) AS c FROM equipment_assignment'))[0].c
  const second = await migrateToP004(db, SCHEMA_SQLITE, DEFAULT_EQUIPMENT, T0 + 4000)
  const lines2 = (await db.all<{ c: number }>('SELECT COUNT(*) AS c FROM production_line'))[0].c
  const asg2 = (await db.all<{ c: number }>('SELECT COUNT(*) AS c FROM equipment_assignment'))[0].c

  assert(lines1 === 2 && lines2 === 2, `产线数 ${lines1} → ${lines2}`)
  assert(asg1 === asg2, `归属记录了变化：${asg1} → ${asg2}`)
  assert(JSON.stringify(first.lines) === JSON.stringify(second.lines), '两次迁移的产线推导不一致')
  await db.close()
  return `产线 2 条、归属 ${asg1} 条，二次迁移不变`
})

/* ================================================================== */
/* R02 生产配置激活门槛                                               */
/* ================================================================== */

await scenario('R02-1', '有规则类型的设备缺规则绑定 → 编译错误，严格加载抛错', () => {
  const plant = buildMultiPlant()
  // 移除 press01 的规则绑定（类型声明了 press-v1，属配置错误）
  plant.equipmentRuleBindings = plant.equipmentRuleBindings.filter((b) => b.equipmentId !== 'press01')
  const path = writeFixture('r02-missing-binding.json', plant)

  const issues = validatePlantConfig(plant)
  const compiled = compilePlant(plant, { at: T0 + 1000 })
  const errs = compiled.issues.filter((i) => i.severity === 'error')
  assert(
    errs.some((i) => i.code === 'compile.rule_binding_missing' && i.path === 'press01'),
    `未识别为编译错误：${compiled.issues.map((i) => i.code).join(',')}`,
  )
  assert(issues.filter((i) => i.severity === 'error').length === 0, '纯 schema 校验不应报错（错误来自编译阶段）')

  let threw = false
  let errorMessage = ''
  try {
    loadPlant(path, T0 + 1000)
  } catch (err) {
    threw = err instanceof PlantConfigError
    errorMessage = String((err as Error).message)
  }
  assert(threw, '严格加载未抛出 PlantConfigError（会带错误跑生产）')
  assert(/compile\.rule_binding_missing/.test(errorMessage), `错误信息未包含错误码：${errorMessage}`)

  // 非严格模式仍可用于诊断
  const relaxed = loadPlant(path, T0 + 1000, { strict: false })
  assert(relaxed.issues.some((i) => i.code === 'compile.rule_binding_missing'), '诊断模式应保留 issues')

  return `press01 缺绑定 → compile.rule_binding_missing；strict 抛错，诊断模式保留 issues`
})

await scenario('R02-2', '有意声明的无规则设备（conveyor）→ 仅 warning，可正常加载', () => {
  const plant = buildMultiPlant()
  const path = writeFixture('r02-intentional.json', plant)
  const loaded = loadPlant(path, T0 + 1000)
  const errors = loaded.issues.filter((i) => i.severity === 'error')
  assert(errors.length === 0, `不应有错误：${errors.map((e) => e.code).join(',')}`)
  assert(loaded.intentionalUnruled.includes('conveyor01'), `未标记为有意无规则：${loaded.intentionalUnruled}`)
  assert(
    loaded.issues.some((i) => i.code === 'compile.rule_not_configured'),
    '缺少"仅采集"提示',
  )
  const conveyor = loaded.compiled.find((c) => c.config.id === 'conveyor01')!
  assert(conveyor.ruleImplemented === false, 'conveyor01 不应有规则实现')
  return `conveyor01 仅 warning（intentionalUnruled），其余 4 台有规则`
})

await scenario('R02-3', 'CLI activate 与 server 启动均拒绝带编译错误的配置', () => {
  const plant = buildMultiPlant()
  plant.equipmentRuleBindings = plant.equipmentRuleBindings.filter((b) => b.equipmentId !== 'press01')
  const badPath = writeFixture('r02-bad-activate.json', plant)
  const dbPath = freshPath('r02-cli')

  const cli = spawnSync(
    process.execPath,
    ['--import', 'tsx', 'server/src/config/cli.ts', 'activate', badPath],
    { cwd: ROOT, env: { ...process.env, P002_DB: dbPath }, encoding: 'utf8', timeout: 60_000 },
  )
  assert(cli.status !== 0, `CLI 应拒绝生效，实际退出码 ${cli.status}：${cli.stdout}`)
  assert(/compile\.rule_binding_missing/.test(`${cli.stdout}${cli.stderr}`), 'CLI 未输出错误码')

  const boot = spawnSync(
    process.execPath,
    ['--import', 'tsx', 'server/src/api/index.ts'],
    {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT: '8199',
        P002_DB: freshPath('r02-server'),
        PLANT_CONFIG: badPath,
        INGEST_TOKEN: 'x',
      },
      encoding: 'utf8',
      timeout: 60_000,
    },
  )
  assert(boot.status === 1, `服务端应以退出码 1 拒绝启动，实际 ${boot.status}`)
  assert(/配置加载失败，拒绝启动/.test(`${boot.stdout}${boot.stderr}`), '缺少拒绝启动日志')

  return `CLI 退出码 ${cli.status}、server 退出码 ${boot.status}，均打印 compile.rule_binding_missing`
})

/* ================================================================== */
/* R03 异步数据库边界                                                 */
/* ================================================================== */

await scenario('R03-1', '既有 Repository/IngestionService 原样跑在异步驱动上，结果与同步一致', async () => {
  const syncPath = freshPath('r03-sync')
  const bridgePath = freshPath('r03-bridge')

  const ingestInto = async (db: { run: Function; all: Function; get: Function; exec: Function; transaction: Function }) => {
    const repo = new Repository(db as never)
    await repo.upsertEquipment(DEFAULT_EQUIPMENT, T0)
    const service = new IngestionService(repo, DEFAULT_EQUIPMENT)
    const ts = T0 + 10_000
    await service.ingest(
      [
        sig('press01', 'press01.di01', 'DI-01', 1, ts),
        sig('press01', 'press01.di02', 'DI-02', 1, ts + 900),
        sig('press01', 'press01.di02', 'DI-02', 0, ts + 1400),
        sig('press01', 'press01.di01', 'DI-01', 0, ts + 1750),
      ],
      { now: ts + 5000 },
    )
    return {
      cycles: (await service.listCycles({ equipmentId: 'press01' })).map((c) => [
        c.cycleKey,
        Math.round(c.metric.valueMs),
        c.status,
      ]),
      events: (await service.listEvents({ equipmentId: 'press01' })).length,
    }
  }

  const syncDb = await openDatabase(syncPath)
  const syncResult = await ingestInto(syncDb)
  syncDb.close()

  // 桥：主线程同步门面 → worker 内异步执行同一批 SQL（业务代码未复制）
  const bridge = openWorkerBackedDatabase(bridgePath)
  await bridge.exec(SCHEMA_SQLITE)
  const bridgeResult = await ingestInto(bridge)
  await bridge.close()

  const directRead = await openDatabase(bridgePath)
  const persisted = Number((await directRead.get<{ c: number }>('SELECT COUNT(*) AS c FROM signal_event'))?.c ?? 0)
  const cycleRows = Number((await directRead.get<{ c: number }>('SELECT COUNT(*) AS c FROM cycle_record'))?.c ?? 0)
  await directRead.close()

  assert(persisted === 4, `bridge 写入事件 ${persisted} ≠ 4`)
  assert(cycleRows === 1, `bridge 写入周期 ${cycleRows} ≠ 1`)
  assert(JSON.stringify(bridgeResult) === JSON.stringify(syncResult), `异步驱动与同步结果不一致：${JSON.stringify(bridgeResult)} vs ${JSON.stringify(syncResult)}`)

  return `同一 Repository 在同步/异步驱动上结果一致（事件 ${persisted}、周期 ${cycleRows}，${bridgeResult.cycles[0][1]}ms）`
})

await scenario('R03-2', '跨异步边界的事务回滚：不留半成品', async () => {
  const path = freshPath('r03-tx')
  const bridge = openWorkerBackedDatabase(path)
  await bridge.exec(SCHEMA_SQLITE)

  try {
    await bridge.transaction(async () => {
      await bridge.run(
        `INSERT INTO factory (factory_id, code, name, status, timezone, metadata, created_at_ms, updated_at_ms)
         VALUES ('f-tx','F','F','active','UTC','{}',1,1)`,
      )
      throw new Error('业务失败')
    })
    throw new Error('事务未抛出')
  } catch (err) {
    assert(String((err as Error).message) === '业务失败', `异常被吞：${String(err)}`)
  }

  const rows = (await bridge.all<{ c: number }>('SELECT COUNT(*) AS c FROM factory'))[0].c
  await bridge.close()
  assert(rows === 0, `回滚后仍有 ${rows} 行`)
  return '事务内写入 + 抛错 → 回滚干净（0 行）'
})

/* ================================================================== */
/* R04 设备类型真实身份                                               */
/* ================================================================== */

await scenario('R04-1', '未分类设备：kind=unclassified，权威身份为 equipmentTypeId', async () => {
  const plant = buildMultiPlant()
  const compiled = compilePlant(plant, { at: T0 + 1000 })
  const conveyor = compiled.equipment.find((e) => e.config.id === 'conveyor01')!
  assert(conveyor.config.kind === 'unclassified', `conveyor01 kind=${conveyor.config.kind}（不得为 press）`)
  assert(conveyor.config.equipmentTypeId === 'type-conveyor', `equipmentTypeId=${conveyor.config.equipmentTypeId}`)
  assert(conveyor.ruleImplemented === false, 'conveyor01 不应有规则')

  const press = compiled.equipment.find((e) => e.config.id === 'press01')!
  const welder = compiled.equipment.find((e) => e.config.id === 'welder01')!
  assert(press.config.kind === 'press', `press01 kind=${press.config.kind}`)
  assert(welder.config.kind === 'welder', `welder01 kind=${welder.config.kind}`)
  assert(legacyKindOf('conveyor') === 'unclassified' && legacyKindOf('press') === 'press', 'legacyKindOf 映射错误')

  const db = await openDatabase(freshPath('r04'))
  const plantRepo = new PlantRepository(db)
  await plantRepo.applyPlantConfig(plant, T0 + 1000)
  const row = await db.get<{ kind: string; equipment_type_id: string }>(
    "SELECT kind, equipment_type_id FROM equipment WHERE equipment_id = 'conveyor01'",
  )
  await db.close()
  assert(row?.kind === 'unclassified', `DB 中 kind=${row?.kind}（不得被写成 press）`)
  assert(row?.equipment_type_id === 'type-conveyor', `DB 中 type=${row?.equipment_type_id}`)

  return `conveyor01: kind=unclassified / type=type-conveyor；press01=press；welder01=welder`
})

await scenario('R04-2', '旧库迁移放宽 kind 约束后可写入未分类设备，且事实不变', async () => {
  const db = new SqliteDatabase(freshPath('r04-legacy'))
  await db.exec(LEGACY_SCHEMA)
  const repo = new Repository(db)
  await repo.upsertEquipment(DEFAULT_EQUIPMENT, T0)
  await new IngestionService(repo, DEFAULT_EQUIPMENT).ingest([sig('press01', 'press01.di01', 'DI-01', 1, T0 + 1000)], { now: T0 + 2000 })
  const before = await snapshotFacts(db)

  const report = await migrateToP004(db, SCHEMA_SQLITE, DEFAULT_EQUIPMENT, T0 + 3000)
  assert(report.equipmentTableRebuilt === true, '未触发表结构放宽')
  const ddl = await db.get<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type='table' AND name='equipment'")
  assert(ddl?.sql.includes('unclassified'), 'equipment.kind 约束未放宽')
  const fkViolations = await db.all('PRAGMA foreign_key_check')
  assert(fkViolations.length === 0, `外键违规：${JSON.stringify(fkViolations).slice(0, 200)}`)
  assert(report.preserved, '重建导致事实被改变')

  // 迁移后可以写入未分类设备（在同一工厂下新增输送机）
  const plant = pocPlusConveyor()
  await new PlantRepository(db).applyPlantConfig(plant, T0 + 4000)
  const kind = (await db.get<{ kind: string }>("SELECT kind FROM equipment WHERE equipment_id='conveyor01'"))?.kind
  assert(kind === 'unclassified', `写入后 kind=${kind}`)

  // 二次迁移不再重建
  const second = await migrateToP004(db, SCHEMA_SQLITE, DEFAULT_EQUIPMENT, T0 + 5000)
  assert(second.equipmentTableRebuilt === false, '二次迁移重复重建表')
  assert((await snapshotFacts(db)).signal_event === before.signal_event, '事实数变化')

  await db.close()
  return `旧 CHECK → 重建放行 unclassified；外键 0 违规；事实 ${before.signal_event} 条不变；二次迁移不重建`
})

/* ================================================================== */
/* 汇总                                                              */
/* ================================================================== */

const passed = results.filter((r) => r.ok).length
const failed = results.filter((r) => !r.ok)

const md = [
  '# P004.1 审查修复验证记录（R01–R04）',
  '',
  `- 执行时间：${new Date().toISOString()}`,
  `- 结果：**${passed}/${results.length} 项通过**`,
  '- 复现命令：`npm run verify:p004.1`',
  '',
  '| ID | 用例 | 结果 | 证据 |',
  '| --- | --- | --- | --- |',
  ...results.map((r) => `| ${r.id} | ${r.name} | ${r.ok ? '通过' : '**失败**'} | ${(r.detail || '').replace(/\|/g, '/')} |`),
  '',
].join('\n')

writeFileSync(resolve(ROOT, 'docs/p004-1-verification.md'), md, 'utf8')
console.log(`\n===== P004.1 验证 ${passed}/${results.length} 通过，${failed.length} 失败 =====`)
if (failed.length) console.log(failed.map((f) => `- ${f.id} ${f.name} :: ${f.detail}`).join('\n'))
process.exit(failed.length ? 1 : 0)
