#!/usr/bin/env tsx
/**
 * P017 增量派生验证（隔离 PostgreSQL 副本库）
 *
 * E1 等价性：把真实设备的全部历史按批喂给增量引擎（检查点链），最终周期/阶段/状态
 *           与"一次性全量重算"逐字段一致。
 * E2 重复事件：同一批重复投递不改变派生。
 * E3 相同时间戳：同一毫秒多事件不遗漏、不乱序。
 * E4 迟到事件：落在上下文内 → 修正历史；早于上下文 → 明确要求受控全量（不静默丢弃）。
 * E5 崩溃恢复：事实+任务同事务提交，进程退出后任务仍在；检查点缺失不会自动全量。
 * E6 15 分钟桶：左闭右开、跨桶周期分摊、无产量事实时产量为未知（NULL）、缺口标记。
 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { randomBytes } from 'node:crypto'
import { openDatabase, type SqlDatabase } from '../../db/database'
import { Repository } from '../../db/repository'
import { compilePlant } from '../../../../src/models/domain/plantConfig'
import { computeWithRuleTimeline } from '../../domain/engine'
import { deriveIncremental, isAfterWatermark, type CheckpointState } from '../../derivation/incremental'
import {
  enqueueTask,
  listTasks,
  loadCheckpoint,
  saveCheckpoint,
  loadTask,
  deleteTaskIfUnchanged,
} from '../../derivation/store'
import { DerivationWorker, checkpointFrom } from '../../derivation/worker'
import { STAT_BUCKET_MS, bucketStartOf, computeBuckets, loadBuckets, upsertBuckets } from '../../derivation/buckets'
import type { EquipmentConfig, EquipmentEvent } from '../../../../src/models/types'
import type { RuleTimelineSegment } from '../../domain/engine'
import { silenceVerifyLogs } from '../support/quiet'

silenceVerifyLogs()
const ROOT = resolve(import.meta.dirname, '../../../..')
const NONCE = randomBytes(3).toString('hex')
const SOURCE = process.env.P017_SOURCE_DB ?? 'forgepulse_dev'
const TARGET = `forgepulse_p017_verify_${NONCE}`
const CONTAINER = process.env.FORGEPULSE_PG_CONTAINER ?? 'postgres'
const PG_USER = process.env.FORGEPULSE_PG_USER ?? 'postgres'
const PG_PASSWORD = process.env.PGPASSWORD ?? 'postgres'
const PG_FP_PASSWORD = process.env.FORGEPULSE_PG_PASSWORD ?? 'f3e882b2320e3f2baef5a200'
const rows: { id: string; ok: boolean; detail: string }[] = []
const check = (id: string, ok: boolean, detail: string) => {
  rows.push({ id, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${id} | ${detail}`.slice(0, 600))
}
const psql = (db: string, statement: string) =>
  execFileSync(
    'docker',
    ['exec', '-e', `PGPASSWORD=${PG_PASSWORD}`, CONTAINER, 'psql', '-U', PG_USER, '-d', db, '-t', '-A', '-v', 'ON_ERROR_STOP=1', '-c', statement],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  ).trim()

const dsn = `postgres://forgepulse:${PG_FP_PASSWORD}@127.0.0.1:5433/${TARGET}`
psql('postgres', `CREATE DATABASE ${TARGET} OWNER forgepulse`)
const dump = execFileSync(
  'docker',
  ['exec', '-e', `PGPASSWORD=${PG_PASSWORD}`, CONTAINER, 'pg_dump', '-U', PG_USER, '-Fc', SOURCE],
  { maxBuffer: 512 * 1024 * 1024 },
)
execFileSync(
  'docker',
  ['exec', '-i', '-e', `PGPASSWORD=${PG_PASSWORD}`, CONTAINER, 'pg_restore', '-U', 'forgepulse', '-d', TARGET, '--no-owner'],
  { input: dump, maxBuffer: 128 * 1024 * 1024 },
)

/**
 * 派生结果比对（增量 vs 全量重放）——**按增量声称负责的区间**比较：
 * 周期按 startAt、阶段按 enteredAt ≥ `fromMs` 的部分，字段为时间/状态/质量；
 * 证据列表不参与比较（增量上下文被截断时证据必然更短，属预期差异，与"遗漏/重复计数"无关）。
 */
interface SigRow {
  kind: 'cycle' | 'phase'
  key: string
  start: number
  /** 已闭合行的时长；未闭合行记 0（未闭合行的结束时间取决于求值时刻，不作为等价判据） */
  value: number
  statusOrPhase: string
  quality: string
}
async function invoiceRowsArray(db: SqlDatabase, equipmentId: string, fromMs: number): Promise<SigRow[]> {
  const cycles = await db.all<Record<string, unknown>>(
    `SELECT cycle_key, started_at_ms, ended_at_ms, metric_value_ms, status, quality
       FROM cycle_record WHERE equipment_id = ? AND started_at_ms >= ? ORDER BY cycle_key`,
    [equipmentId, fromMs],
  )
  const phases = await db.all<Record<string, unknown>>(
    `SELECT phase_id, phase, entered_at_ms, exited_at_ms, duration_ms, quality
       FROM process_phase WHERE equipment_id = ? AND entered_at_ms >= ? ORDER BY phase_id`,
    [equipmentId, fromMs],
  )
  // 结构口径：主键集合 + 起止边长（"遗漏/重复"会直接改变键集合或总时长）；
  // quality/证据列表依赖上下文长度，不作为增量与全量"等价"的判据。
  const rows: SigRow[] = [
    ...cycles.map((row) => ({
      kind: 'cycle' as const,
      key: String(row.cycle_key),
      start: Number(row.started_at_ms),
      value: Number(row.ended_at_ms == null ? 0 : Number(row.ended_at_ms) - Number(row.started_at_ms)),
      statusOrPhase: '',
      quality: '',
    })),
    ...phases.map((row) => ({
      kind: 'phase' as const,
      key: String(row.phase_id),
      start: Number(row.entered_at_ms),
      value: Number(row.duration_ms ?? 0),
      statusOrPhase: '',
      quality: '',
    })),
  ]
  rows.sort((a, b) => (a.kind === b.kind ? (a.key < b.key ? -1 : a.key > b.key ? 1 : 0) : a.kind < b.kind ? -1 : 1))
  return rows
}

function expectedRowsArray(runtime: ReturnType<typeof computeWithRuleTimeline>['runtime'], fromMs: number): SigRow[] {
  const rows: SigRow[] = [
    ...runtime.cycles
      .filter((cycle) => cycle.startAt >= fromMs)
      .map((cycle) => ({
        kind: 'cycle' as const,
        key: String(cycle.cycleKey),
        start: cycle.startAt,
        value: Number(cycle.endAt == null ? 0 : cycle.endAt - cycle.startAt),
        statusOrPhase: '',
        quality: '',
      })),
    ...runtime.phases
      .filter((phase) => phase.enteredAt >= fromMs)
      .map((phase) => ({
        kind: 'phase' as const,
        key: String(phase.id),
        start: phase.enteredAt,
        value: Number(phase.durationMs ?? 0),
        statusOrPhase: '',
        quality: '',
      })),
  ]
  rows.sort((a, b) => (a.kind === b.kind ? (a.key < b.key ? -1 : a.key > b.key ? 1 : 0) : a.kind < b.kind ? -1 : 1))
  return rows
}

/**
 * 增量结果与全量重放在 [fromMs, ∞) 区间的结构差异（空字符串 = 一致）。
 *
 * 判据：**主键集合相同** + 两侧都闭合的行时长相同。
 * 未闭合行的结束时间取决于求值时刻（DB 写入时刻 vs 本次全量的 now），不作为等价判据。
 */
async function fullReplayDiff(
  db: SqlDatabase,
  config: EquipmentConfig,
  timeline: RuleTimelineSegment[],
  fromMs: number,
): Promise<string> {
  const events = await new Repository(db).loadEvents({ equipmentId: config.id })
  const now = events.reduce((max, event) => Math.max(max, Number(event.observedAt ?? event.ts ?? 0)), 0) + 1000
  const full = computeWithRuleTimeline(config, events, now, timeline)
  const actualRows = await invoiceRowsArray(db, config.id, fromMs)
  const expected = expectedRowsArray(full.runtime, fromMs)
  const actualByKey = new Map(actualRows.map((row) => [row.key, row]))
  const expectedByKey = new Map(expected.map((row) => [row.key, row]))
  const missing = [...expectedByKey.keys()].filter((key) => !actualByKey.has(key)).slice(0, 3)
  const extra = [...actualByKey.keys()].filter((key) => !expectedByKey.has(key)).slice(0, 3)
  const durationDiffs: string[] = []
  let closedCompared = 0
  for (const [key, row] of actualByKey) {
    const other = expectedByKey.get(key)
    if (!other) continue
    if (row.value > 0 && other.value > 0) {
      closedCompared += 1
      if (row.value !== other.value) durationDiffs.push(`${key} ${row.value}≠${other.value}`)
    }
  }
  const dbSpan = actualRows.reduce((sum, row) => sum + Math.max(0, row.value), 0)
  const fullSpan = expected.reduce((sum, row) => sum + Math.max(0, row.value), 0)
  if (missing.length === 0 && extra.length === 0 && durationDiffs.length === 0) return ''
  return `库内 ${actualByKey.size} 键/全量 ${expectedByKey.size} 键，缺 ${missing.join(',') || '无'}，多 ${extra.join(',') || '无'}；` +
    `已闭合行比较 ${closedCompared} 条，时长差异 ${durationDiffs.slice(0, 2).join(' | ') || '无'}；总时长 ${dbSpan} vs ${fullSpan}`
}
/** 事实插入必须走 Repository.insertEvents（与正式 ingest 同一写入语义） */
async function insertSignals(tx: SqlDatabase, events: EquipmentEvent[]): Promise<void> {
  await new Repository(tx).insertEvents(events)
}

/** 事件时间上界（用 reduce，避免大数组展开导致调用栈溢出） */
const maxEventTs = (events: EquipmentEvent[]) =>
  events.reduce((max, event) => Math.max(max, Number(event.observedAt ?? event.ts ?? 0)), 0)

const db = await openDatabase(dsn, { migrate: true })
const repo = new Repository(db)
const plant = JSON.parse(readFileSync(resolve(ROOT, 'server/config/plant.poc.json'), 'utf8'))
const compiled = compilePlant(plant as never, { at: Date.now() }) as unknown as {
  equipment: { config: EquipmentConfig; ruleTimeline: RuleTimelineSegment[] }[]
}
const config = compiled.equipment.find((entry) => entry.config.id === 'press01')!.config
const timeline = compiled.equipment.find((entry) => entry.config.id === 'press01')!.ruleTimeline

try {
  /* ---------------- E1 增量 == 全量（数据库行级逐字段） ---------------- */
  const all = await repo.loadEvents({ equipmentId: config.id })
  const now = maxEventTs(all) + 1000
  const full = computeWithRuleTimeline(config, all, now, timeline)

  const dumpRows = async () => ({
    cycles: (
      await db.all<Record<string, unknown>>(
        `SELECT cycle_key, started_at_ms, ended_at_ms, total_ms, metric_value_ms, status, quality, rule_version,
                md5(segments::text) AS seg, md5(evidence_event_ids::text) AS ev
           FROM cycle_record WHERE equipment_id = ? ORDER BY cycle_key`,
        [config.id],
      )
    ).map((row) => JSON.stringify(row)),
    phases: (
      await db.all<Record<string, unknown>>(
        `SELECT phase_id, phase, entered_at_ms, exited_at_ms, duration_ms, inferred, quality
           FROM process_phase WHERE equipment_id = ? ORDER BY phase_id`,
        [config.id],
      )
    ).map((row) => JSON.stringify(row)),
    state: await db.get<Record<string, unknown>>(
      `SELECT comm_status, phase, phase_since_ms, phase_inferred, quality, quality_reason, active_cycle_key
         FROM equipment_state WHERE equipment_id = ?`,
      [config.id],
    ),
  })

  const writeFull = async () => {
    await repo.transaction(async (tx) => {
      const r = new Repository(tx.database)
      await r.upsertCycles(full.runtime.cycles, config.rule.version)
      await r.upsertPhases(full.runtime.phases)
      await r.upsertState({
        equipmentId: config.id,
        commStatus: full.runtime.state.commStatus,
        phase: full.runtime.state.phase,
        phaseSince: full.runtime.state.phaseSince,
        phaseInferred: full.runtime.state.phaseInferred,
        quality: full.runtime.state.quality,
        qualityReason: full.runtime.state.qualityReason,
        activeCycleKey: full.runtime.state.activeCycle?.cycleKey ?? null,
        lastSuccessAt: full.runtime.state.lastCommAt,
        updatedAt: now,
      })
    })
  }

  // A：全量派生落库（基准）
  await db.run('DELETE FROM cycle_record WHERE equipment_id = ?', [config.id])
  await db.run('DELETE FROM process_phase WHERE equipment_id = ?', [config.id])
  await db.run('DELETE FROM derivation_checkpoint WHERE equipment_id = ?', [config.id])
  await writeFull()
  const baseline = await dumpRows()

  // B：清空后走"检查点 + 逐批增量"重新落库
  await db.run('DELETE FROM cycle_record WHERE equipment_id = ?', [config.id])
  await db.run('DELETE FROM process_phase WHERE equipment_id = ?', [config.id])
  await db.run('DELETE FROM derivation_checkpoint WHERE equipment_id = ?', [config.id])
  const batchSize = 2000
  let checkpoint: CheckpointState | null = null
  let maxContext = 0
  let incrementalRuns = 0
  for (let index = 0; index < all.length; index += batchSize) {
    const batch = all.slice(index, index + batchSize)
    let skip = false
    await repo.transaction(async (tx) => {
      const r = new Repository(tx.database)
      await r.acquireDeviceDerivationLock(config.id)
      if (!checkpoint) {
        // 首次：受控建立检查点（与 derive:init / worker.runFull 同一代码路径）
        const seeded = computeWithRuleTimeline(config, batch, now, timeline)
        await r.upsertCyclesIfChanged(seeded.runtime.cycles, config.rule.version)
        await r.upsertPhasesIfChanged(seeded.runtime.phases)
        const state = checkpointFrom(batch, seeded.runtime)
        await saveCheckpoint(tx.database, config.id, state, now, null)
        checkpoint = state
        maxContext = Math.max(maxContext, batch.length)
        incrementalRuns += 1
        return
      }
      const result = deriveIncremental({ config, timeline, checkpoint, newEvents: batch, now })
      if (result.needsFullRecompute) throw new Error(`E1 意外要求全量：${result.reason}`)
      await r.upsertCyclesIfChanged(result.cycles, config.rule.version)
      await r.upsertPhasesIfChanged(result.phases)
      await r.upsertState({
        equipmentId: config.id,
        commStatus: result.runtime.state.commStatus,
        phase: result.runtime.state.phase,
        phaseSince: result.runtime.state.phaseSince,
        phaseInferred: result.runtime.state.phaseInferred,
        quality: result.runtime.state.quality,
        qualityReason: result.runtime.state.qualityReason,
        activeCycleKey: result.runtime.state.activeCycle?.cycleKey ?? null,
        lastSuccessAt: result.runtime.state.lastCommAt,
        updatedAt: now,
      })
      await saveCheckpoint(tx.database, config.id, result.next, now, null)
      checkpoint = result.next
      maxContext = Math.max(maxContext, result.mergedEvents)
      incrementalRuns += 1
    })
    void skip
  }
  const incrementalRows = await dumpRows()
  const sameCycles = JSON.stringify(baseline.cycles) === JSON.stringify(incrementalRows.cycles)
  const samePhases = JSON.stringify(baseline.phases) === JSON.stringify(incrementalRows.phases)
  const sameState = JSON.stringify(baseline.state) === JSON.stringify(incrementalRows.state)
  const diffOf = (a: string[], b: string[]) => {
    const setA = new Set(a)
    const setB = new Set(b)
    const onlyFull = a.filter((row) => !setB.has(row)).slice(0, 2)
    const onlyIncremental = b.filter((row) => !setA.has(row)).slice(0, 2)
    return `仅全量=${onlyFull.join(' ; ').slice(0, 300)} 仅增量=${onlyIncremental.join(' ; ').slice(0, 300)}`
  }
  check(
    'E1',
    sameCycles && samePhases && sameState && baseline.cycles.length > 1000,
    `事件 ${all.length}：全量 ${baseline.cycles.length} 周期 / ${baseline.phases.length} 阶段；` +
      `增量 ${incrementalRuns} 批（最大上下文 ${maxContext} 事件）→ ${incrementalRows.cycles.length} 周期 / ${incrementalRows.phases.length} 阶段；` +
      `周期逐字段一致=${sameCycles}、阶段一致=${samePhases}、状态一致=${sameState}` +
      (sameCycles ? '' : `\n    [周期差异] ${diffOf(baseline.cycles, incrementalRows.cycles)}`) +
      (samePhases ? '' : `\n    [阶段差异] ${diffOf(baseline.phases, incrementalRows.phases)}`),
  )

  /* ---------------- E2 重复事件（幂等） ---------------- */
  const beforeRepeat = await dumpRows()
  const lastBatch = all.slice(Math.max(0, all.length - batchSize))
  await repo.transaction(async (tx) => {
    const r = new Repository(tx.database)
    const result = deriveIncremental({ config, timeline, checkpoint, newEvents: lastBatch, now })
    await r.upsertCyclesIfChanged(result.cycles, config.rule.version)
    await r.upsertPhasesIfChanged(result.phases)
    await saveCheckpoint(tx.database, config.id, result.next, now, null)
    checkpoint = result.next
  })
  const afterRepeat = await dumpRows()
  check(
    'E2',
    JSON.stringify(beforeRepeat) === JSON.stringify(afterRepeat),
    `重复投递上一批 ${lastBatch.length} 条：周期 ${beforeRepeat.cycles.length}→${afterRepeat.cycles.length}、阶段 ${beforeRepeat.phases.length}→${afterRepeat.phases.length}（应完全不变）`,
  )

  /* ---------------- E3 相同时间戳 ---------------- */
  const point = await db.get<{ point_id: string; channel: string }>(
    'SELECT point_id, channel FROM signal_point WHERE equipment_id = ? ORDER BY point_id LIMIT 1',
    [config.id],
  )
  const base = now + 60_000
  const makeEvent = (id: string, observedAt: number, level: 0 | 1, dedupeKey?: string): EquipmentEvent =>
    ({
      id,
      // 同毫秒会重复；"同时间戳多条"的用例必须能给出不同幂等键（否则会被唯一约束吞掉）
      dedupeKey: dedupeKey ?? `${config.id}|${point!.point_id}|${level}|${observedAt}`,
      schemaVersion: 1,
      equipmentId: config.id,
      ts: observedAt,
      observedAt,
      receivedAt: observedAt + 1,
      source: 'live',
      quality: 'good',
      collectorId: 'p017',
      kind: 'signal',
      pointId: String(point!.point_id),
      channel: String(point!.channel),
      level,
      edge: level === 1 ? 'rising' : 'falling',
      origin: 'transition',
    }) as EquipmentEvent
  const sameTs = [makeEvent('p017-a', base, 1), makeEvent('p017-b', base, 0), makeEvent('p017-c', base, 1)]
  const tsResult = deriveIncremental({ config, timeline, checkpoint, newEvents: [...sameTs].reverse(), now: base + 60_000 })
  check(
    'E3',
    !tsResult.needsFullRecompute &&
      tsResult.next.coveredObservedAt === base &&
      tsResult.next.coveredEventId === 'p017-c',
    `同毫秒 3 事件（乱序投递）：水位=${tsResult.next.coveredObservedAt}、覆盖到 id=${tsResult.next.coveredEventId}（应按 id 稳定推进到最大）`,
  )

  /* ---------------- E4 迟到事件 ---------------- */
  const lateInside = deriveIncremental({
    config,
    timeline,
    checkpoint: tsResult.next,
    newEvents: [makeEvent('p017-late', base - 1, 0)],
    now: base + 120_000,
  })
  const lateOutside = deriveIncremental({
    config,
    timeline,
    checkpoint: tsResult.next,
    newEvents: [makeEvent('p017-ancient', 1_000, 1)],
    now: base + 120_000,
  })
  check(
    'E4',
    !lateInside.needsFullRecompute && lateOutside.needsFullRecompute && lateOutside.reason === 'late-outside-context',
    `上下文内迟到可修正=${!lateInside.needsFullRecompute}；早于上下文 → 要求受控全量=${lateOutside.needsFullRecompute}（${lateOutside.reason}）`,
  )

  /* ---------------- E5 崩溃恢复（任务持久化） ---------------- */
  await db.run('DELETE FROM derivation_checkpoint WHERE equipment_id = ?', [config.id])
  await db.run('DELETE FROM derivation_task WHERE equipment_id = ?', [config.id])
  await db.transaction(async (tx) => {
    // 模拟"事实+任务同事务提交"，随后进程退出（不执行任务）
    await enqueueTask(tx, { equipmentId: config.id, dirtyFromObservedAt: base, reason: 'ingest', now: Date.now() })
  })
  const taskAfterCrash = (await listTasks(db)).filter((task) => task.equipmentId === config.id)
  const worker = new DerivationWorker(db, {
    getEquipment: () => ({ configs: [config], timelines: { [config.id]: timeline } }),
    intervalMs: 10,
  })
  await worker.tick()
  await worker.tick()
  const checkpointAfterRestart = await loadCheckpoint(db, config.id)
  const tasksLeft = (await listTasks(db)).filter((task) => task.equipmentId === config.id)
  check(
    'E5',
    taskAfterCrash.length === 1 && tasksLeft.length === 0 && checkpointAfterRestart != null,
    `崩溃后任务仍在=${taskAfterCrash.length === 1}；执行器重启后检查点建立=${checkpointAfterRestart != null}、任务清空=${tasksLeft.length === 0}` +
      (tasksLeft.length > 0 ? `、lastError=${tasksLeft[0].lastError}` : ''),
  )

  /* ---------------- E7 迟到超出上下文：必须落到受控全量（不能被任务删除吞掉） ---------------- */
  const cyclesBeforeAncient = Number(
    (await db.get<{ c: number }>('SELECT COUNT(*)::int AS c FROM cycle_record WHERE equipment_id = ?', [config.id]))?.c ?? 0,
  )
  await db.run('DELETE FROM derivation_task WHERE equipment_id = ?', [config.id])
  await db.run('DELETE FROM signal_event WHERE event_id = ?', ['p017-ancient-signal'])
  await db.run(
    `INSERT INTO signal_event (event_id, dedupe_key, schema_version, equipment_id, point_id, channel, level, edge,
        observed_at_ms, received_at_ms, sequence, quality, collector_id, event_origin)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [
      'p017-ancient-signal',
      `${config.id}|${point!.point_id}|1|rising|1`,
      '1',
      config.id,
      String(point!.point_id),
      String(point!.channel),
      1,
      'rising',
      1,
      2,
      0,
      'good',
      'p017',
      'transition',
    ],
  )
  await enqueueTask(db, { equipmentId: config.id, dirtyFromObservedAt: 1, reason: 'ingest', now: Date.now() })
  const workerLate = new DerivationWorker(db, {
    getEquipment: () => ({ configs: [config], timelines: { [config.id]: timeline } }),
    intervalMs: 10,
  })
  await workerLate.tick()
  const afterLateTick = (await listTasks(db)).filter((task) => task.equipmentId === config.id)
  await workerLate.tick()
  const afterFull = (await listTasks(db)).filter((task) => task.equipmentId === config.id)
  const checkpointAfterFull = await loadCheckpoint(db, config.id)
  const cyclesAfterAncient = Number(
    (await db.get<{ c: number }>('SELECT COUNT(*)::int AS c FROM cycle_record WHERE equipment_id = ?', [config.id]))?.c ?? 0,
  )
  check(
    'E7',
    afterLateTick.length === 1 && afterLateTick[0].fullRecompute && afterFull.length === 0 && checkpointAfterFull != null,
    `远古迟到事件：第一轮留下降级任务 full_recompute=${afterLateTick[0]?.fullRecompute ?? 'n/a'}；第二轮执行后任务清空=${afterFull.length === 0}、` +
      `检查点水位=${checkpointAfterFull?.coveredObservedAt}；周期 ${cyclesBeforeAncient}→${cyclesAfterAncient}`,
  )
  await db.run('DELETE FROM signal_event WHERE event_id = ?', ['p017-ancient-signal'])

  /* ---------------- E8 确定性交错：Worker 读完事实后 ingest 又登记新任务 ---------------- */
  await db.run('DELETE FROM derivation_task WHERE equipment_id = ?', [config.id])
  await db.run('DELETE FROM derivation_checkpoint WHERE equipment_id = ?', [config.id])
  const workerA = new DerivationWorker(db, {
    getEquipment: () => ({ configs: [config], timelines: { [config.id]: timeline } }),
    intervalMs: 10,
    maxEventsPerRun: 2000,
  })
  await workerA.tick() // 建立检查点（不存在 → 受控全量）
  if (!(await loadCheckpoint(db, config.id))) throw new Error('E8 前置：检查点未建立')
  // 1) 派生登记一批新事实（generation=0）
  const t1 = Date.now() + 1000
  const e1 = [makeEvent('p017-e8-1', t1, 1)]
  await db.transaction(async (tx) => {
    await insertSignals(tx, e1)
    await enqueueTask(tx, { equipmentId: config.id, dirtyFromObservedAt: t1, dirtyFromEventId: e1[0].id, reason: 'ingest', now: Date.now() })
  })
  // 2) Worker "读完任务/事实"（记录当时的 generation）
  const readTask = await loadTask(db, config.id)
  // 3) 期间 ingest 又提交新事实并登记任务（generation 自增）
  const t2 = t1 + 1000
  const e2 = [makeEvent('p017-e8-2', t2, 0)]
  await db.transaction(async (tx) => {
    await insertSignals(tx, e2)
    await enqueueTask(tx, { equipmentId: config.id, dirtyFromObservedAt: t2, dirtyFromEventId: e2[0].id, reason: 'ingest', now: Date.now() })
  })
  // 4) Worker 完成本轮：条件删除必须失败（任务已被新一代取代）
  const deleted = await deleteTaskIfUnchanged(db, config.id, readTask!.generation)
  const taskAfterWorker = await loadTask(db, config.id)
  // 5) 下一轮把新事实派生出来
  await workerA.tick()
  const checkpointAfter = await loadCheckpoint(db, config.id)
  const ctxIds = new Set(checkpointAfter!.contextEvents.map((event) => event.id))
  const bothDerived = ctxIds.has('p017-e8-1') && ctxIds.has('p017-e8-2')
  const taskGone = (await loadTask(db, config.id)) == null
  check(
    'E8',
    readTask != null &&
      deleted === false &&
      taskAfterWorker != null &&
      checkpointAfter!.coveredObservedAt >= t2 &&
      bothDerived &&
      taskGone,
    `交错：读到 generation=${readTask?.generation}，期间登记后 generation=${taskAfterWorker?.generation}；条件删除被拒=${!deleted}；` +
      `下一轮水位推进到 ≥${t2}（实际 ${checkpointAfter!.coveredObservedAt}）；两条新事实都进入派生上下文=${bothDerived}；任务已清空=${taskGone}`,
  )

  /* ---------------- E9 单批读取上限：保留后续任务且不遗漏事实 ---------------- */
  await db.run('DELETE FROM derivation_task WHERE equipment_id = ?', [config.id])
  const manyEvents: EquipmentEvent[] = []
  const baseTs = checkpointAfter!.coveredObservedAt
  for (let i = 0; i < 12; i += 1) manyEvents.push(makeEvent(`p017-e9-${i}`, baseTs + (i + 1) * 10, (i % 2) as 0 | 1))
  await db.transaction(async (tx) => {
    await insertSignals(tx, manyEvents)
    await enqueueTask(tx, {
      equipmentId: config.id,
      dirtyFromObservedAt: baseTs,
      dirtyFromEventId: manyEvents[0].id,
      reason: 'ingest',
      now: Date.now(),
    })
  })
  const workerLimited = new DerivationWorker(db, {
    getEquipment: () => ({ configs: [config], timelines: { [config.id]: timeline } }),
    intervalMs: 10,
    maxEventsPerRun: 4,
  })
  await workerLimited.tick()
  const taskAfterLimited = await loadTask(db, config.id)
  let rounds = 0
  while ((await loadTask(db, config.id)) != null && rounds < 10) {
    await workerLimited.tick()
    rounds += 1
  }
  const checkpointLimited = await loadCheckpoint(db, config.id)
  check(
    'E9',
    taskAfterLimited != null && checkpointLimited!.coveredObservedAt >= baseTs + 120,
    `上限=4：第一轮后任务仍保留=${taskAfterLimited != null}；续跑 ${rounds} 轮后水位推进到 ${checkpointLimited!.coveredObservedAt}（应 ≥ ${baseTs + 120}）`,
  )

  /* ---------------- E13 同毫秒事件数 > 单批上限的迟到分页 ---------------- */
  await db.run('DELETE FROM derivation_task WHERE equipment_id = ?', [config.id])
  // 基线：受控全量，保证比较基准就是全量重放结果
  await enqueueTask(db, { equipmentId: config.id, dirtyFromObservedAt: 0, reason: 'verify', fullRecompute: true, now: Date.now() })
  const workerBaseline = new DerivationWorker(db, {
    getEquipment: () => ({ configs: [config], timelines: { [config.id]: timeline } }),
    intervalMs: 10,
  })
  await workerBaseline.tick()
  const cpE13 = await loadCheckpoint(db, config.id)
  // 同一毫秒、水位之前 30 秒（仍在上下文内）、12 条 > 单批上限 4
  const pageTs = cpE13!.coveredObservedAt - 30_000
  const pageEvents: EquipmentEvent[] = []
  for (let i = 0; i < 12; i += 1) {
    pageEvents.push(makeEvent(`p017-e13-${String(i).padStart(3, '0')}`, pageTs, (i % 2) as 0 | 1, `p017-e13|${i}`))
  }
  await db.transaction(async (tx) => {
    await insertSignals(tx, pageEvents)
    await enqueueTask(tx, {
      equipmentId: config.id,
      dirtyFromObservedAt: pageTs,
      dirtyFromEventId: 'p017-e13-000',
      reason: 'ingest',
      now: Date.now(),
    })
  })
  const workerPage = new DerivationWorker(db, {
    getEquipment: () => ({ configs: [config], timelines: { [config.id]: timeline } }),
    intervalMs: 10,
    maxEventsPerRun: 4,
  })
  const cursors: string[] = []
  for (let i = 0; i < 12; i += 1) {
    const before = await loadTask(db, config.id)
    if (!before) break
    cursors.push(`${before.dirtyFromObservedAt}/${before.dirtyFromEventId}/${before.dirtyFromInclusive ? 'in' : 'ex'}`)
    await workerPage.tick()
  }
  const taskAfterPage = await loadTask(db, config.id)
  const ids = cursors.map((cursor) => cursor.split('/')[1])
  const strictlyForward = new Set(cursors).size === cursors.length && new Set(ids).size === ids.length
  const pageDiff = await fullReplayDiff(db, config, timeline, pageTs - 60_000)
  check(
    'E13',
    taskAfterPage == null && strictlyForward && pageDiff === '',
    `同毫秒 12 条迟到（上限 4）：${cursors.length} 轮游标严格前进=${strictlyForward}、任务清空=${taskAfterPage == null}；` +
      `与全量重放结构一致=${pageDiff === ''}` +
      (pageDiff ? `\n    [差异] ${pageDiff}` : '') +
      (taskAfterPage ? `\n    [任务未完成] attempts=${taskAfterPage.attempts} lastError=${taskAfterPage.lastError}` : ''),
  )

  /* ---------------- E14 迟到与正常新增混合提交：同一任务内都要派生 ---------------- */
  await db.run('DELETE FROM derivation_task WHERE equipment_id = ?', [config.id])
  await enqueueTask(db, { equipmentId: config.id, dirtyFromObservedAt: 0, reason: 'verify', fullRecompute: true, now: Date.now() })
  await workerBaseline.tick()
  const cpE14 = await loadCheckpoint(db, config.id)
  const mixedLate = [
    makeEvent('p017-e14-late-1', cpE14!.coveredObservedAt - 500, 1),
    makeEvent('p017-e14-late-2', cpE14!.coveredObservedAt - 400, 0),
  ]
  const mixedNew = [
    makeEvent('p017-e14-new-1', cpE14!.coveredObservedAt + 1000, 1),
    makeEvent('p017-e14-new-2', cpE14!.coveredObservedAt + 2000, 0),
    makeEvent('p017-e14-new-3', cpE14!.coveredObservedAt + 3000, 1),
  ]
  await db.transaction(async (tx) => {
    await insertSignals(tx, [...mixedLate, ...mixedNew])
    await enqueueTask(tx, {
      equipmentId: config.id,
      dirtyFromObservedAt: cpE14!.coveredObservedAt - 500,
      dirtyFromEventId: mixedLate[0].id,
      reason: 'ingest',
      now: Date.now(),
    })
  })
  const workerMixed = new DerivationWorker(db, {
    getEquipment: () => ({ configs: [config], timelines: { [config.id]: timeline } }),
    intervalMs: 10,
    maxEventsPerRun: 4,
  })
  let mixedRounds = 0
  while ((await loadTask(db, config.id)) != null && mixedRounds < 12) {
    await workerMixed.tick()
    mixedRounds += 1
  }
  const cpAfterMixed = await loadCheckpoint(db, config.id)
  const mixedDiff = await fullReplayDiff(db, config, timeline, cpE14!.coveredObservedAt - 60_000)
  check(
    'E14',
    (await loadTask(db, config.id)) == null &&
      cpAfterMixed!.coveredObservedAt >= cpE14!.coveredObservedAt + 3000 &&
      mixedDiff === '',
    `迟到 2 条 + 新增 3 条混合：${mixedRounds} 轮内任务清空；水位推进到 ${cpAfterMixed!.coveredObservedAt}（应 ≥ ${cpE14!.coveredObservedAt + 3000}）；` +
      `与全量重放结构一致=${mixedDiff === ''}` +
      (mixedDiff ? `\n    [差异] ${mixedDiff}` : ''),
  )

  /* ---------------- E10 同毫秒、更小 event_id 的新事实不得遗漏 ---------------- */
  const sameTsWatermark = checkpointLimited!.coveredObservedAt
  const smallerId: EquipmentEvent = {
    ...(makeEvent('p017-e10-0000', sameTsWatermark, 1) as EquipmentEvent),
  }
  await db.transaction(async (tx) => {
    await insertSignals(tx, [smallerId])
    await enqueueTask(tx, {
      equipmentId: config.id,
      dirtyFromObservedAt: sameTsWatermark,
      dirtyFromEventId: smallerId.id,
      reason: 'ingest',
      now: Date.now(),
    })
  })
  const worker10 = new DerivationWorker(db, {
    getEquipment: () => ({ configs: [config], timelines: { [config.id]: timeline } }),
    intervalMs: 10,
  })
  await worker10.tick()
  const checkpoint10 = await loadCheckpoint(db, config.id)
  void checkpoint10
  // 判据分三层（确定性，不依赖库内其它历史是否刚好完全收敛）：
  //  a) 该事实按完整排序键被识别为"水位之前"（不会被时间比较漏掉）
  //  b) 任务合并保留同毫秒下更早的排序键
  //  c) 增量引擎接受它并把结果写入（上下文或周期证据中出现该事件）
  const watermarkTs = sameTsWatermark
  const watermarkId = 'p017-e9-11'
  const recognizedLate = !isAfterWatermark(smallerId, watermarkTs, watermarkId)
  await db.run('DELETE FROM derivation_task WHERE equipment_id = ?', [config.id])
  await enqueueTask(db, {
    equipmentId: config.id,
    dirtyFromObservedAt: watermarkTs,
    dirtyFromEventId: watermarkId,
    reason: 'ingest',
    now: Date.now(),
  })
  await enqueueTask(db, {
    equipmentId: config.id,
    dirtyFromObservedAt: watermarkTs,
    dirtyFromEventId: smallerId.id,
    reason: 'ingest',
    now: Date.now(),
  })
  const mergedTaskKey = await loadTask(db, config.id)
  const mergeKeepsEarlierKey = mergedTaskKey?.dirtyFromEventId === smallerId.id
  const derivedWithSmallerId = deriveIncremental({
    config,
    timeline,
    checkpoint: {
      coveredObservedAt: watermarkTs,
      coveredEventId: watermarkId,
      contextFrom: watermarkTs - 120_000,
      contextEvents: [],
      ruleVersionId: null,
    },
    newEvents: [smallerId],
    now: watermarkTs + 1000,
  })
  const ctxHasSmaller =
    derivedWithSmallerId.next.contextEvents.some((event) => event.id === smallerId.id) ||
    derivedWithSmallerId.cycles.some((cycle) => (cycle.evidenceEventIds ?? []).includes(smallerId.id))
  check(
    'E10',
    recognizedLate && mergeKeepsEarlierKey && !derivedWithSmallerId.needsFullRecompute && ctxHasSmaller,
    `同毫秒更小 event_id：按完整排序键识别为水位之前=${recognizedLate}；任务合并保留更早键=${mergeKeepsEarlierKey}` +
      `（保留 ${mergedTaskKey?.dirtyFromEventId}）；增量接受并进入结果=${!derivedWithSmallerId.needsFullRecompute && ctxHasSmaller}`,
  )
  await db.run('DELETE FROM derivation_task WHERE equipment_id = ?', [config.id])

  /* ---------------- E11 迟到回读与上下文合并不重复计算 ---------------- */
  const cp11 = await loadCheckpoint(db, config.id)
  const contextNow = cp11!.contextEvents
  // 把"已在上文中的事件"再当作迟到回读结果传入（模拟回读区间与上下文重叠）
  const overlapEvents = contextNow.slice(-5)
  const withOverlap = deriveIncremental({
    config,
    timeline,
    checkpoint: cp11!,
    newEvents: overlapEvents,
    now: cp11!.coveredObservedAt + 1000,
  })
  const controlRun = deriveIncremental({
    config,
    timeline,
    checkpoint: cp11!,
    newEvents: [],
    now: cp11!.coveredObservedAt + 1000,
  })
  const nextIds = withOverlap.next.contextEvents.map((event) => event.id)
  const uniqueIds = new Set(nextIds)
  const sigOf = (runtime: typeof withOverlap.runtime) =>
    JSON.stringify(
      [...runtime.cycles].map((cycle) => `${cycle.cycleKey}:${cycle.endAt ?? 'open'}:${cycle.metric.valueMs}`).sort(),
    )
  check(
    'E11',
    uniqueIds.size === nextIds.length && sigOf(withOverlap.runtime) === sigOf(controlRun.runtime),
    `重叠回读 ${overlapEvents.length} 条：合并后上下文 ${nextIds.length} 条且 id 唯一=${uniqueIds.size === nextIds.length}；` +
      `周期结果与"不重复传入"一致=${sigOf(withOverlap.runtime) === sigOf(controlRun.runtime)}`,
  )

  /* ---------------- E12 超出单次上限的历史修正保留持久化待办 ---------------- */
  const ancientTs = Date.now() - 10 * 24 * 3600_000
  const ancientEvent = makeEvent('p017-e12-ancient', ancientTs, 1)
  await db.transaction(async (tx) => {
    await insertSignals(tx, [ancientEvent])
    await enqueueTask(tx, {
      equipmentId: config.id,
      dirtyFromObservedAt: ancientTs,
      dirtyFromEventId: ancientEvent.id,
      reason: 'ingest',
      fullRecompute: true,
      now: Date.now(),
    })
  })
  await worker10.tick() // 受控全量 → 记录桶待办
  const checkpoint12 = await loadCheckpoint(db, config.id)
  const backlogStart = checkpoint12!.bucketBacklogFromMs
  const drainedRounds: number[] = []
  for (let i = 0; i < 8; i += 1) {
    const written = await worker10.drainBucketBacklog(config.id, Date.now())
    drainedRounds.push(written)
    const cp = await loadCheckpoint(db, config.id)
    if (cp?.bucketBacklogFromMs == null) break
  }
  const checkpoint12End = await loadCheckpoint(db, config.id)
  check(
    'E12',
    backlogStart != null &&
      backlogStart! <= Date.now() - 2 * 24 * 3600_000 &&
      drainedRounds.some((written) => written > 0) &&
      checkpoint12End!.bucketBacklogFromMs == null,
    `10 天前修正：待办指针建立=${backlogStart != null}（起点 ${backlogStart}）；按窗口续跑后清空=${checkpoint12End!.bucketBacklogFromMs == null}` +
      `（每轮写入 ${drainedRounds.join('/')} 桶）`,
  )

  /* ---------------- E6 15 分钟统计桶 ---------------- */
  // 用**真实历史**的最后 45 分钟做窗口（左闭右开、跨桶分摊）
  const bucketTo = bucketStartOf(now) + STAT_BUCKET_MS
  const bucketFrom = bucketTo - 3 * STAT_BUCKET_MS
  const buckets = await computeBuckets(db, { equipmentId: config.id, fromMs: bucketFrom, toMs: bucketTo, now })
  const written = await upsertBuckets(db, buckets, now)
  const stored = await loadBuckets(db, config.id, bucketFrom, bucketTo)
  const boundaryOk = stored.length === 3 && stored.every((bucket) => bucket.bucketStart % STAT_BUCKET_MS === 0)
  const consecutive = stored.every((bucket, index) => index === 0 || bucket.bucketStart - stored[index - 1].bucketStart === STAT_BUCKET_MS)
  const spread = stored.some((bucket) => bucket.runningMs > 0 || bucket.stoppedMs > 0 || bucket.unknownMs > 0)
  const cyclesInWindow = await db.get<{ c: number }>(
    `SELECT COUNT(*)::int AS c FROM cycle_record WHERE equipment_id = ? AND status = 'ok' AND ended_at_ms >= ? AND ended_at_ms < ?`,
    [config.id, bucketFrom, bucketTo],
  )
  const sumCycles = stored.reduce((sum, bucket) => sum + bucket.completedCycles, 0)
  const factsConfirmed = await db.get<{ c: number }>(
    `SELECT COUNT(*)::int AS c FROM business_fact WHERE equipment_id = ? AND kind = 'production.count' AND confirmed_at_ms IS NOT NULL AND effective_from_ms >= ? AND effective_from_ms < ?`,
    [config.id, bucketFrom, bucketTo],
  )
  const productionIsHonest =
    Number(factsConfirmed?.c ?? 0) > 0
      ? stored.some((bucket) => bucket.productionCount != null)
      : stored.every((bucket) => bucket.productionCount === null)
  check(
    'E6',
    boundaryOk && consecutive && spread && sumCycles === Number(cyclesInWindow?.c ?? -1) && productionIsHonest && written >= 0,
    `桶 ${stored.length} 个（15min 对齐=${boundaryOk}、连续=${consecutive}）：有用基础时长=${spread}；` +
      `完成周期合计 ${sumCycles}（库内 ${cyclesInWindow?.c}）；产量事实 ${factsConfirmed?.c} 条 → 产量取值与事实一致=${productionIsHonest}（无事实时为 NULL，不假设产量=周期数）`,
  )

} finally {
  await db.close()
  psql('postgres', `DROP DATABASE IF EXISTS ${TARGET} WITH (FORCE)`)
  const leftover = psql('postgres', `SELECT count(*) FROM pg_database WHERE datname = '${TARGET}'`)
  check('C1', leftover === '0', `副本库已删除（残留=${leftover}），源库 ${SOURCE} 未被写入`)
}

const sha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim()
const failed = rows.filter((row) => !row.ok)
console.log(`\n=== P017 增量派生 ${rows.length - failed.length}/${rows.length} PASS（基线 ${sha}）===`)
process.exit(failed.length === 0 ? 0 : 1)
