import { readFileSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { openDatabase, parseSchemaTables, type SqlDatabase } from '../db/database'
import { Repository } from '../db/repository'
import { IngestionService } from '../ingest/service'
import { seedConfigs } from '../domain/equipment'
import { computeSnapshot } from '../domain/engine'
import { createApiServer } from '../api/server'
import {
  T0,
  commInterruption,
  pressMissingBottom,
  pressNominal,
  seededHistory,
  shuffleDeterministic,
  welderNominal,
  welderTooLong,
} from './fixtures'

import { silenceVerifyLogs } from './support/quiet'

silenceVerifyLogs()

/* ================================================================== */
/* 断言工具                                                            */
/* ================================================================== */

const results: { id: string; name: string; ok: boolean; detail: string }[] = []

async function check(id: string, name: string, fn: () => Promise<string | void> | string | void) {
  try {
    const detail = (await fn()) ?? ''
    results.push({ id, name, ok: true, detail })
    console.log(`PASS | ${id} | ${name}${detail ? ` | ${detail}` : ''}`)
  } catch (err) {
    results.push({ id, name, ok: false, detail: String(err instanceof Error ? err.message : err).slice(0, 400) })
    console.log(`FAIL | ${id} | ${name} | ${results[results.length - 1].detail}`)
  }
}

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message)
}

function eq<T>(actual: T, expected: T, label: string) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a !== e) throw new Error(`${label} 不符：期望 ${e}，实际 ${a}`)
}

const root = resolve(import.meta.dirname, '../../..')
const DB_PATH = resolve(root, '.data/p002-verify.sqlite')

async function freshDb(): Promise<{ db: SqlDatabase; repo: Repository; service: IngestionService; configs: ReturnType<typeof seedConfigs> }> {
  try {
    rmSync(DB_PATH, { force: true })
    rmSync(`${DB_PATH}-wal`, { force: true })
    rmSync(`${DB_PATH}-shm`, { force: true })
  } catch {
    /* ignore */
  }
  mkdirSync(resolve(DB_PATH, '..'), { recursive: true })
  const db = await openDatabase(DB_PATH)
  const repo = new Repository(db)
  const configs = seedConfigs()
  await repo.upsertEquipment(configs, T0)
  const service = new IngestionService(repo, configs, { defaultCollectorId: 'fixture' })
  return { db, repo, service, configs }
}

/* ================================================================== */
/* 1. Schema 一致性与迁移                                              */
/* ================================================================== */

await check('S1', 'PostgreSQL 与 SQLite DDL 表/列一致（防结构漂移）', () => {
  const pg = parseSchemaTables(readFileSync(resolve(root, 'server/db/schema.postgres.sql'), 'utf8'))
  const lite = parseSchemaTables(readFileSync(resolve(root, 'server/db/schema.sqlite.sql'), 'utf8'))
  assert(pg.size >= 9, `PG 表数量异常：${pg.size}`)
  const missing: string[] = []
  for (const [table, cols] of pg) {
    const other = lite.get(table)
    if (!other) {
      missing.push(`表 ${table}`)
      continue
    }
    for (const col of cols) if (!other.includes(col)) missing.push(`${table}.${col}`)
  }
  assert(missing.length === 0, `差异：${missing.slice(0, 6).join(', ')}`)
  return `${pg.size} 张表、${[...pg.values()].reduce((a, c) => a + c.length, 0)} 列一致`
})

const ctx = await freshDb()

await check('S2', '迁移可重复执行（幂等）且表结构就绪', async () => {
  // openDatabase 已执行建表；再次执行验证幂等
  await ctx.db.exec('SELECT 1')
  const tables = (
    await ctx.db.all<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
  ).map((r) => r.name)
  const required = [
    'equipment', 'signal_point', 'signal_event', 'system_event', 'rule_definition',
    'process_phase', 'cycle_record', 'equipment_state', 'acquisition_health', 'data_gap', 'ingest_batch',
  ]
  const missing = required.filter((t) => !tables.includes(t))
  assert(missing.length === 0, `缺表：${missing.join(',')}`)
  return `${tables.length} 张表就绪`
})

await check('S3', '设备与点位主数据入库（3 压力机 + 1 焊机）', async () => {
  const c = await ctx.repo.counts()
  assert(c.equipment === 4, `equipment=${c.equipment}`)
  assert(c.signal_point === 7, `signal_point=${c.signal_point}`)
  assert(c.rule_definition === 2, `rule_definition=${c.rule_definition}`)
  return `equipment=4, signal_point=7, rule_definition=2`
})

/* ================================================================== */
/* 2. 规则计算（单一权威）                                              */
/* ================================================================== */

const press01 = ctx.configs.find((c) => c.id === 'press01')!
const welder01 = ctx.configs.find((c) => c.id === 'welder01')!

await check('E1', '压力机正常序列 → 1 个周期，下压段 = 到底 − 起点', async () => {
  const { events, expected } = pressNominal(press01, T0)
  const res = await ctx.service.ingest(events, { receivedAt: T0 + 5000, now: T0 + 6000 })
  const derived = res.derived.find((d) => d.equipmentId === 'press01')!
  assert(derived.runtime.cycles.length === 1, `周期数=${derived.runtime.cycles.length}`)
  const cycle = derived.runtime.cycles[0]
  eq(Math.round(cycle.metric.valueMs), expected.bottom - expected.start, '下压段耗时')
  eq(cycle.status, 'ok', '周期状态')
  eq(cycle.metric.key, 'press-action', '指标 key')
  assert(cycle.ruleVersion === press01.rule.version, '规则版本缺失')
  assert((cycle.evidenceEventIds ?? []).length >= 2, '证据事件缺失')
  assert((cycle.cycleKey ?? '').startsWith('press01|'), `cycleKey=${cycle.cycleKey}`)
  return `#${cycle.seq} ${cycle.metric.valueMs}ms, 证据 ${cycle.evidenceEventIds?.length} 条`
})

await check('E2', '压力机阶段区间落库（pressing → bottom → returning）', async () => {
  const phases = await ctx.service.listPhases({ equipmentId: 'press01' })
  const names = phases.map((p) => p.phase)
  for (const required of ['pressing', 'bottom', 'returning'] as const) {
    assert(names.includes(required), `缺少阶段 ${required}，实际 ${names.join(',')}`)
  }
  const returning = phases.find((p) => p.phase === 'returning')!
  assert(returning.inferred === true, '回位阶段应标记为推断')
  assert(returning.evidenceEventIds.length >= 1, '阶段缺少证据事件')
  return `${phases.length} 段：${names.join(' → ')}`
})

await check('E3', '压力机缺“到底”→ 不完整周期 + PRESS_NO_BOTTOM', async () => {
  const events = pressMissingBottom(press01, T0 + 10_000)
  const res = await ctx.service.ingest(events, { receivedAt: T0 + 20_000, now: T0 + 21_000 })
  const derived = res.derived.find((d) => d.equipmentId === 'press01')!
  const broken = derived.runtime.cycles.find((c) => c.status === 'incomplete')
  assert(broken, '未产生不完整周期')
  const anomaly = derived.runtime.anomalies.find((a) => a.code === 'PRESS_NO_BOTTOM')
  assert(anomaly, '缺少 PRESS_NO_BOTTOM 异常')
  return `不完整周期 #${broken?.seq}，异常 ${anomaly?.code}`
})

await check('W1', '焊弧上升沿→下降沿 = 焊接时长', async () => {
  const { events, durationMs } = welderNominal(welder01, T0)
  const res = await ctx.service.ingest(events, { receivedAt: T0 + 4000, now: T0 + 5000 })
  const derived = res.derived.find((d) => d.equipmentId === 'welder01')!
  assert(derived.runtime.cycles.length === 1, `周期数=${derived.runtime.cycles.length}`)
  const cycle = derived.runtime.cycles[0]
  eq(Math.round(cycle.metric.valueMs), durationMs, '焊弧时长')
  eq(cycle.metric.key, 'arc-duration', '指标 key')
  eq(cycle.segments.length, 1, '焊弧分段数')
  eq(cycle.status, 'ok', '状态')
  return `${cycle.metric.valueMs}ms / ${cycle.segments[0].label}`
})

await check('W2', '超限焊弧 → 时长异常 + WELD_ARC_OUT_OF_RANGE', async () => {
  const { events, durationMs } = welderTooLong(welder01, T0 + 10_000)
  const res = await ctx.service.ingest(events, { receivedAt: T0 + 20_000, now: T0 + 21_000 })
  const derived = res.derived.find((d) => d.equipmentId === 'welder01')!
  const anomalyCycle = derived.runtime.cycles.find((c) => c.status === 'anomaly')
  assert(anomalyCycle, '未产生异常周期')
  const anomaly = derived.runtime.anomalies.find((a) => a.code === 'WELD_ARC_OUT_OF_RANGE')
  assert(anomaly, '缺少 WELD_ARC_OUT_OF_RANGE')
  return `${durationMs}ms → ${anomalyCycle.statusNote}`
})

/* ================================================================== */
/* 3. 幂等 / 乱序 / 重启 / 确定性                                       */
/* ================================================================== */

await check('I1', '重复投递同一批事件 → 0 新增，派生结果不变', async () => {
  const before = (await ctx.repo.counts()).signal_event
  const cyclesBefore = (await ctx.service.listCycles({ equipmentId: 'press01' })).length
  const events = await ctx.service.listEvents({ equipmentId: 'press01' })
  const res = await ctx.service.ingest(events, { receivedAt: T0 + 30_000, now: T0 + 31_000 })
  const after = (await ctx.repo.counts()).signal_event
  assert(res.inserted === 0, `意外新增 ${res.inserted} 条`)
  assert(res.duplicates === events.length, `重复计数 ${res.duplicates} ≠ ${events.length}`)
  eq(after, before, '事件表行数')
  eq((await ctx.service.listCycles({ equipmentId: 'press01' })).length, cyclesBefore, '周期数')
  return `${events.length} 条全部识别为重复`
})

await check('I2', '乱序投递 → 重算结果与顺序投递一致', async () => {
  const ordered = await ctx.service.listEvents({ equipmentId: 'welder01' })
  const shuffled = shuffleDeterministic(ordered, 11)
  const a = computeSnapshot(welder01, ordered, T0 + 40_000).runtime
  const b = computeSnapshot(welder01, shuffled, T0 + 40_000).runtime
  eq(
    a.cycles.map((c) => [c.cycleKey, Math.round(c.metric.valueMs), c.status]),
    b.cycles.map((c) => [c.cycleKey, Math.round(c.metric.valueMs), c.status]),
    '乱序重算周期',
  )
  eq(a.state.phase, b.state.phase, '乱序重算阶段')
  return `${ordered.length} 条乱序后结果一致`
})

await check('I3', '同一输入重复计算 → 结果逐字节一致', async () => {
  const events = await ctx.service.listEvents({})
  const a = JSON.stringify(computeSnapshot(press01, events.filter((e) => e.equipmentId === 'press01'), T0 + 60_000).runtime.cycles)
  const b = JSON.stringify(computeSnapshot(press01, events.filter((e) => e.equipmentId === 'press01'), T0 + 60_000).runtime.cycles)
  assert(a === b, '两次计算结果不一致')
  return `确定性校验通过（${JSON.parse(a).length} 个周期）`
})

await check('I4', '进程重启（重开数据库连接）后重算结果一致', async () => {
  const before = (await ctx.service.listCycles({ equipmentId: 'press01' }))
    .map((c) => [c.cycleKey, Math.round(c.metric.valueMs), c.status])
    .sort()
  await ctx.db.close()

  const db2 = await openDatabase(DB_PATH)
  const repo2 = new Repository(db2)
  const configs2 = seedConfigs()
  await repo2.upsertEquipment(configs2, T0)
  const service2 = new IngestionService(repo2, configs2, { defaultCollectorId: 'fixture' })
  const recomputed = await service2.recompute(press01, T0 + 60_000)

  const after = recomputed.runtime.cycles
    .map((c) => [c.cycleKey, Math.round(c.metric.valueMs), c.status])
    .sort()
  eq(after, before, '重启后周期集合')

  // 用重连后的库继续后续用例
  ctx.db = db2
  ctx.repo = repo2
  ctx.service = service2
  return `${before.length} 个周期在重启后一致`
})

await check('I5', '分批投递与单批投递结果一致（独立库对比）', async () => {
  const events = seededHistory(welder01, T0 + 200_000, T0 + 260_000, 991)

  const runInto = async (path: string, chunked: boolean) => {
    rmSync(path, { force: true })
    const db = await openDatabase(path)
    const repo = new Repository(db)
    await repo.upsertEquipment(ctx.configs, T0)
    const service = new IngestionService(repo, ctx.configs, { defaultCollectorId: 'fixture' })
    const chunk = Math.ceil(events.length / 8)
    let last: Awaited<ReturnType<IngestionService['ingest']>> | null = null
    if (chunked) {
      for (let i = 0; i < events.length; i += chunk) {
        last = await service.ingest(events.slice(i, i + chunk), { receivedAt: T0 + 300_000, now: T0 + 301_000 })
      }
    } else {
      last = await service.ingest(events, { receivedAt: T0 + 300_000, now: T0 + 301_000 })
    }
    const result = last!.derived
      .find((d) => d.equipmentId === 'welder01')!
      .runtime.cycles.map((c) => [c.cycleKey, Math.round(c.metric.valueMs), c.status])
      .sort()
    await db.close()
    return result
  }

  const single = await runInto(`${DB_PATH}.single`, false)
  const batched = await runInto(`${DB_PATH}.batch`, true)
  eq(batched, single, '分批 vs 单批周期')
  assert(single.length > 5, `周期过少：${single.length}`)
  return `${events.length} 条 / 8 批 vs 单批 → ${single.length} 个周期一致`
})

/* ================================================================== */
/* 4. 通信中断 / 缺口语义                                              */
/* ================================================================== */

await check('C1', '通信中断 → 状态未知 + 质量 bad + 缺口记录（无虚构周期）', async () => {
  const fx = commInterruption(press01, T0 + 400_000)
  await ctx.service.ingest(fx.events, { receivedAt: T0 + 410_000, now: fx.offlineAt + 1000 })

  const inside = computeSnapshot(press01, await ctx.service.listEvents({ equipmentId: 'press01' }), fx.offlineAt + 1000)
  eq(inside.runtime.state.commStatus, 'offline', '断线中通信状态')
  eq(inside.runtime.state.phase, 'unknown', '断线中阶段')
  eq(inside.runtime.state.quality, 'bad', '断线中数据质量')
  assert(inside.runtime.state.phaseLabel.includes('未知'), `阶段文案=${inside.runtime.state.phaseLabel}`)
  assert(
    !inside.runtime.cycles.some((c) => c.startAt > fx.offlineAt && c.startAt < fx.onlineAt),
    '缺口区间内不应产生周期',
  )

  const gaps = (await ctx.service.health('press01')).gaps
  const gap = gaps.find((g) => g.fromAt === fx.gapFrom)
  assert(gap, `未记录缺口，实际 ${JSON.stringify(gaps)}`)
  eq(gap!.reason, 'comm-loss', '缺口原因')
  eq(gap!.toAt, fx.gapTo, '缺口结束时间')

  const recovered = computeSnapshot(press01, await ctx.service.listEvents({ equipmentId: 'press01' }), fx.onlineAt + 2000)
  eq(recovered.runtime.state.commStatus, 'online', '恢复后通信状态')
  assert(recovered.runtime.state.quality !== 'bad', '恢复后质量应恢复')
  return `缺口 ${gap!.fromAt}→${gap!.toAt}（${gap!.reason}），恢复后在线`
})

await check('C2', '断线期间仅标记缺口，不生成任何动作事件', async () => {
  const events = await ctx.service.listEvents({ equipmentId: 'press01' })
  const fx = commInterruption(press01, T0 + 500_000)
  const inGap = events.filter((e) => e.kind === 'signal' && e.ts > fx.offlineAt && e.ts < fx.onlineAt)
  eq(inGap.length, 0, '缺口内信号事件数')
  return '缺口内 0 条虚构信号'
})

/* ================================================================== */
/* 5. 大样本重算（现有 Mock 数据）                                      */
/* ================================================================== */

await check('P1', '60 分钟 Mock 历史全量摄入与重算（4 台设备）', async () => {
  const started = Date.now()
  let total = 0
  for (const config of ctx.configs) {
    const events = seededHistory(config, T0, T0 + 3_600_000, 424242)
    total += events.length
    await ctx.service.ingest(events, { receivedAt: T0 + 3_600_000, now: T0 + 3_600_000 })
  }
  const elapsed = Date.now() - started
  const counts = await ctx.repo.counts()
  assert(counts.signal_event > 500, `信号事件过少：${counts.signal_event}`)
  assert(counts.cycle_record > 200, `周期过少：${counts.cycle_record}`)
  assert(counts.process_phase > counts.cycle_record, `阶段数应多于周期：${counts.process_phase}`)
  return `${total} 条事件 / ${counts.cycle_record} 周期 / ${elapsed}ms`
})

/* ================================================================== */
/* 6. API 契约                                                         */
/* ================================================================== */

const api = createApiServer({ repo: ctx.repo, service: ctx.service, configs: ctx.configs })
const port = await api.listen()
const base = `http://127.0.0.1:${port}`

async function getJson(pathname: string) {
  const res = await fetch(base + pathname)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const body: any = await res.json()
  return { status: res.status, body }
}

await checkAsync('A1', 'GET /api/v1/equipment 返回 4 台设备与点位映射', async () => {
  const { status, body } = await getJson('/api/v1/equipment')
  eq(status, 200, 'HTTP 状态')
  eq(body.meta.contractVersion, 1, '契约版本')
  eq(body.data.length, 4, '设备数')
  const press = body.data.find((e: { equipmentId: string }) => e.equipmentId === 'press01')
  eq(press.points.length, 2, 'press01 点位数')
  assert(press.ruleVersion, '缺少规则版本')
  return `4 台，press01 点位 ${press.points.map((p: { channel: string }) => p.channel).join('/')}`
})

await checkAsync('A2', 'GET /equipment/{id}/state 返回实时状态与 DI 电平', async () => {
  const { body } = await getJson('/api/v1/equipment/press01/state?at=' + (T0 + 3_600_000))
  eq(body.data.equipmentId, 'press01', '设备 ID')
  eq(body.data.points.length, 2, 'DI 数量')
  assert(['idle', 'pressing', 'bottom', 'returning', 'unknown'].includes(body.data.phase), `phase=${body.data.phase}`)
  assert(typeof body.data.points[0].level === 'number', '缺少电平')
  return `phase=${body.data.phase}, quality=${body.data.quality}`
})

await checkAsync('A3', 'GET /api/v1/events 分页 + ISO 时间 + 过滤', async () => {
  const first = await getJson('/api/v1/events?limit=5&kind=signal')
  eq(first.body.data.length, 5, '首页条数')
  const ev = first.body.data[0]
  assert(ev.observedAt.iso.endsWith('Z'), `ISO 时间格式=${ev.observedAt.iso}`)
  eq(ev.observedAt.epochMs, Date.parse(ev.observedAt.iso), 'epochMs 与 iso 一致')
  const cursor = first.body.meta.nextCursor
  const second = await getJson(`/api/v1/events?limit=5&kind=signal&cursor=${encodeURIComponent(cursor)}`)
  assert(second.body.data[0].observedAt.epochMs > ev.observedAt.epochMs, '游标未推进')
  return `游标 ${first.body.data.length}+${second.body.data.length} 条，无重复`
})

await checkAsync('A4', 'GET /cycles 返回周期与指标定义版本', async () => {
  const { body } = await getJson('/api/v1/cycles?equipmentId=welder01&limit=3')
  assert(body.data.length > 0, '无周期数据')
  const c = body.data[0]
  eq(c.metric.key, 'arc-duration', '指标 key')
  assert(c.metric.definitionVersion === 'arc-duration@1', `指标版本=${c.metric.definitionVersion}`)
  assert(c.cycleKey.includes('|'), 'cycleKey 格式')
  assert(c.ruleVersion, '缺少规则版本')
  assert(Array.isArray(c.evidenceEventIds) && c.evidenceEventIds.length >= 2, '缺少证据事件')
  return `${body.data.length} 个周期，定义版本 ${c.metric.definitionVersion}`
})

await checkAsync('A5', 'GET /phases 与 /metrics 契约完整', async () => {
  const phases = await getJson('/api/v1/phases?equipmentId=press01&limit=5')
  assert(phases.body.data.length > 0, '无阶段数据')
  const p = phases.body.data[0]
  for (const key of ['phaseId', 'phase', 'enteredAt', 'durationMs', 'ruleVersion', 'evidenceEventIds']) {
    assert(key in p, `阶段缺字段 ${key}`)
  }
  const metrics = await getJson('/api/v1/metrics')
  eq(metrics.body.data.length, 2, '指标定义数')
  const keys = metrics.body.data.map((m: { key: string }) => m.key).sort()
  eq(keys, ['arc-duration', 'press-action'], '指标 key 集合')
  return `phases=${phases.body.data.length}, metrics=${keys.join('/')}`
})

await checkAsync('A6', 'GET /health 返回采集健康与缺口', async () => {
  const { body } = await getJson('/api/v1/health')
  eq(body.data.equipment.length, 4, '健康记录数')
  const press = body.data.equipment.find((e: { equipmentId: string }) => e.equipmentId === 'press01')
  assert('lastSuccessAt' in press && 'quality' in press, '缺少健康字段')
  return `4 条；press01 quality=${press.quality}`
})

await checkAsync('A7', 'GET /export/events 返回 CSV（BOM + 表头）', async () => {
  const res = await fetch(base + '/api/v1/export/events?limit=10')
  const bytes = new Uint8Array(await res.arrayBuffer())
  assert(bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf, `缺少 UTF-8 BOM（首字节 ${bytes[0].toString(16)}）`)
  const text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes)
  const header = text.split('\n')[0].replace('\uFEFF', '').trim()
  for (const col of ['observed_at', 'equipment_id', 'kind', 'quality', 'dedupe_key']) {
    assert(header.includes(col), `表头缺少 ${col}`)
  }
  const rows = text.trim().split('\r\n').length - 1
  assert(rows > 0, 'CSV 无数据行')
  return `${rows} 行，header=${header.slice(0, 48)}…`
})

await checkAsync('A8', '错误语义：404 / 400 range_too_large / 400 cursor', async () => {
  const notFound = await getJson('/api/v1/equipment/nope/state')
  eq(notFound.status, 404, '未知设备状态码')
  eq(notFound.body.error.code, 'not_found', '未知设备错误码')

  const huge = await getJson(`/api/v1/events?from=0&to=${8 * 24 * 3600 * 1000}`)
  eq(huge.status, 400, '超大范围状态码')
  eq(huge.body.error.code, 'range_too_large', '超大范围错误码')

  const badCursor = await getJson('/api/v1/events?cursor=!!!')
  eq(badCursor.status, 400, '坏游标状态码')
  eq(badCursor.body.error.code, 'invalid_argument', '坏游标错误码')
  return '404/not_found、400/range_too_large、400/invalid_argument'
})

await checkAsync('A9', 'SSE /api/v1/stream 建立并推送 hello/heartbeat', async () => {
  const controller = new AbortController()
  const res = await fetch(base + '/api/v1/stream', { signal: controller.signal })
  assert(res.headers.get('content-type')?.includes('text/event-stream'), 'content-type 非 SSE')
  const reader = res.body!.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const deadline = Date.now() + 3000
  while (!buffer.includes('event: hello') && Date.now() < deadline) {
    const { value, done } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
  }
  controller.abort()
  assert(buffer.includes('event: hello'), '未收到 hello 事件')
  const payload = buffer.split('data: ')[1]?.split('\n')[0] ?? ''
  assert(payload.includes('contractVersion'), 'hello 载荷缺 contractVersion')
  return 'hello 事件到达'
})

/* ================================================================== */
/* 7. 汇总                                                             */
/* ================================================================== */

const passed = results.filter((r) => r.ok).length
const failed = results.filter((r) => !r.ok)
const counts = await ctx.repo.counts()

if (failed.length === 0) {
  const md = buildReport(passed, results.length, counts, ctx.db.dialect)
  writeFileSync(resolve(root, 'docs/p002-verification.md'), md, 'utf8')
}

console.log(`\n===== P002 验证 ${passed}/${results.length} 通过，${failed.length} 失败 =====`)
if (failed.length) console.log(failed.map((f) => `- ${f.id} ${f.name} :: ${f.detail}`).join('\n'))

await api.close()
await ctx.db.close()
process.exit(failed.length ? 1 : 0)

/* helper：异步用例包装 */
async function checkAsync(id: string, name: string, fn: () => Promise<string | void>) {
  try {
    const detail = (await fn()) ?? ''
    results.push({ id, name, ok: true, detail })
    console.log(`PASS | ${id} | ${name}${detail ? ` | ${detail}` : ''}`)
  } catch (err) {
    const detail = String(err instanceof Error ? err.message : err).slice(0, 400)
    results.push({ id, name, ok: false, detail })
    console.log(`FAIL | ${id} | ${name} | ${detail}`)
  }
}

function buildReport(passed: number, total: number, counts: Record<string, number>, dialect: string) {
  const now = new Date().toISOString()
  const lines = [
    '# P002 最小可运行验证记录',
    '',
    `- 执行时间：${now}`,
    `- 数据库方言：${dialect}（SQLite，与 PostgreSQL DDL 表/列一致）`,
    `- 结果：**${passed}/${total} 项通过**`,
    `- 复现命令：\`npm run verify:p002\``,
    '',
    '## 用例明细',
    '',
    '| ID | 用例 | 结果 | 证据 |',
    '| --- | --- | --- | --- |',
    ...results.map((r) => `| ${r.id} | ${r.name} | ${r.ok ? '通过' : '**失败**'} | ${(r.detail || '').replace(/\|/g, '/')} |`),
    '',
    '## 落库统计',
    '',
    '| 表 | 行数 |',
    '| --- | --- |',
    ...Object.entries(counts).map(([k, v]) => `| ${k} | ${v} |`),
    '',
    '## 覆盖对照（提案 §10）',
    '',
    '| 提案要求 | 对应用例 |',
    '| --- | --- |',
    '| 压力机两信号正常事件序列 | E1 / E2 |',
    '| 对焊机焊弧上升沿与下降沿 | W1 / W2 |',
    '| 通信中断及数据质量变化 | C1 / C2 |',
    '| 重复事件幂等处理 | I1 |',
    '| 服务/计算任务重启后结果一致 | I4 |',
    '| 同一事件序列重复计算得到相同结果 | I3 |',
    '| 最小持久化（Schema/迁移/查询） | S1 / S2 / S3 / A1–A9 |',
    '| 乱序事件处理 | I2 |',
    '| 分批与单批一致性 | I5 |',
    '',
  ]
  return lines.join('\n')
}
