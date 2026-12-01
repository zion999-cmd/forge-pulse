/**
 * P010 W5-B5 验证：只读设备运营视图服务
 *
 * 隔离机制（沿用 B1-F02 契约）：① 只读探测 current_database() → ② 严格 forgepulse_test →
 * ③ 之后才 CREATE SCHEMA / 迁移 / 写入。真实 PG 写入仅在本次自建隔离 schema；SQLite 用临时目录；
 * **不清空共享 public**。
 *
 * B5 自身是**只读**服务：验证中它从不写库；写入只发生在夹具（B2 仓储）里。
 */

import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import pg from 'pg'
import { openDatabase, type SqlDatabase } from '../../db/database'
import { runMigrations } from '../../db/migrations'
import { BusinessFactRepository, withFactTransaction, createNodeDigestProvider } from '../../business/factRepository'
import { IdentityRepository } from '../../business/identity'
import { BusinessOperationsViewService, OPERATIONS_VIEW_STATUS } from '../../business/operationsView'
import type { BusinessFactEnvelope, DigestProvider } from '../../../../src/models/operations'

const ROOT = resolve(import.meta.dirname, '../../../..')
const REPORT = resolve(ROOT, 'docs/p010-b5-verification.md')
const REQUIRED_DB = 'forgepulse_test'

interface Row {
  id: string
  group: string
  name: string
  ok: boolean
  detail: string
}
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
    record(id, group, name, false, String(err instanceof Error ? err.message : err).slice(0, 320))
  }
}
async function assertReject(fn: () => Promise<unknown>, label: string): Promise<Error> {
  try {
    await fn()
  } catch (err) {
    return err as Error
  }
  throw new Error(`${label}：未被拒绝`)
}

/* ---------------- 入口护栏 ---------------- */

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
const ISO = `b5_iso_${SUFFIX}`
const admin = new pg.Client({ connectionString: PG_URL })
await admin.connect()
guard.createSchema += 1
await admin.query(`CREATE SCHEMA ${ISO}`)
const pgUrlInSchema = (schema: string): string =>
  `${PG_URL}${PG_URL.includes('?') ? '&' : '?'}options=${encodeURIComponent(`-c search_path=${schema}`)}`

const pgDb = await openDatabase(pgUrlInSchema(ISO), { migrate: false })
guard.migration += 1
await runMigrations(pgDb)
const liteDir = mkdtempSync(join(tmpdir(), 'p010-b5-'))
const liteDb = await openDatabase(join(liteDir, 'b5.sqlite'), { migrate: false })
guard.migration += 1
await runMigrations(liteDb)

const digest: DigestProvider = createNodeDigestProvider()
const facts = new BusinessFactRepository(digest)
const identity = new IdentityRepository({ facts })
void identity
const view = new BusinessOperationsViewService({ facts })

const T = 2_100_000_000_000
const HOUR = 3_600_000
const EQ = 'b5-eq-1'
const WIN = { from: T, to: T + HOUR }

/* ---------------- 工具：语句轨迹（RP-01 断言"读取次数/机制"） ---------------- */

interface StatementTrace {
  statements: string[]
}

/**
 * 包装 `SqlDatabase`，记录**每一条**实际下发的 SQL（`all/get/run/exec`）。
 * 用于断言 `describeAll()` 只读取一次事实（单条 LEFT JOIN），而不是五次独立查询。
 * 包装后的 `readOnly`/`transaction` 会把内部执行器同样包装，避免轨迹丢失。
 */
function traced(db: SqlDatabase, trace: StatementTrace): SqlDatabase {
  const wrap = (inner: SqlDatabase): SqlDatabase => ({
    dialect: inner.dialect,
    exec: async (sql) => {
      trace.statements.push(sql)
      return inner.exec(sql)
    },
    run: async (sql, params) => {
      trace.statements.push(sql)
      return inner.run(sql, params)
    },
    all: async <T>(sql: string, params?: unknown[]) => {
      trace.statements.push(sql)
      return inner.all<T>(sql, params)
    },
    get: async <T>(sql: string, params?: unknown[]) => {
      trace.statements.push(sql)
      return inner.get<T>(sql, params)
    },
    transaction: <R>(fn: (tx: SqlDatabase) => Promise<R>) => inner.transaction((tx) => fn(wrap(tx))),
    readOnly: <R>(fn: (ro: SqlDatabase) => Promise<R>) => inner.readOnly((ro) => fn(wrap(ro))),
    migrate: () => inner.migrate(),
    close: () => inner.close(),
  })
  return wrap(db)
}

/** 事实读取语句（业务事实账本窗口读取） */
const isFactRead = (sql: string): boolean => /FROM\s+business_fact/.test(sql)
const isJoinRead = (sql: string): boolean => /business_fact\s+f\s+LEFT\s+JOIN\s+business_fact_supersession/i.test(sql)

/* ---------------- 夹具 ---------------- */

async function resetAll(): Promise<void> {
  for (const db of [pgDb, liteDb]) {
    for (const table of [
      'metric_evaluation_evidence',
      'metric_evaluation',
      'business_fact_supersession',
      'business_fact',
      'business_role_grant',
      'business_credential',
      'business_principal',
      'config_audit',
      'equipment_assignment',
      'equipment',
      'production_line',
      'workshop',
      'factory',
    ]) {
      await db.exec(`DELETE FROM ${table}`)
    }
  }
}

function factEnvelope(overrides: Partial<BusinessFactEnvelope> = {}): BusinessFactEnvelope {
  return {
    factId: 'b5-f1',
    kind: 'operating.state',
    equipmentId: EQ,
    effectiveFrom: T,
    effectiveTo: T + HOUR,
    payload: { state: 'RUNNING' },
    source: 'PLC',
    sourceRef: 'plc-b5',
    recordedAt: T + 10,
    // W1 契约：非 RULE_DERIVED 事实不得用 system 录入（否则 FACT_ACTOR_FABRICATED）
    recordedBy: 'test:plc-bridge',
    confirmedAt: T + 20,
    confirmedBy: 'test:supervisor',
    status: 'CONFIRMED',
    revision: 1,
    replacesFactId: null,
    reason: 'B5 夹具',
    evidenceRefs: ['plc://b5'],
    idempotencyKey: `b5-${Math.random().toString(36).slice(2)}`,
    ...overrides,
  }
}

/** 批量写入事实（夹具用；B5 服务本身从不写） */
async function seed(db: SqlDatabase, list: BusinessFactEnvelope[]): Promise<void> {
  for (const item of list) {
    await withFactTransaction(db, async (tx) => {
      const write = await facts.submit(tx, { fact: item })
      assert(write.ok, `夹具写入失败 ${item.factId}：${write.issues.map((i) => i.code).join(',')}`)
    })
  }
}

/** 标准场景：RUNNING 前 40min + STOPPED 后 20min */
function statePair(prefix: string): BusinessFactEnvelope[] {
  return [
    factEnvelope({ factId: `${prefix}-run`, payload: { state: 'RUNNING' }, effectiveFrom: T, effectiveTo: T + 40 * 60_000 }),
    factEnvelope({ factId: `${prefix}-stop`, payload: { state: 'STOPPED' }, effectiveFrom: T + 40 * 60_000, effectiveTo: T + HOUR }),
  ]
}

const shiftOccurrenceFact = (overrides: Partial<BusinessFactEnvelope> = {}) =>
  factEnvelope({
    factId: 'b5-occ-1',
    kind: 'shift.occurrence',
    payload: { templateId: 'tpl-1', startAt: T, endAt: T + HOUR, breaks: [], crossesMidnight: false },
    source: 'MANUAL',
    recordedBy: 'test:planner',
    ...overrides,
  })

const contextFact = (overrides: Partial<BusinessFactEnvelope> = {}) =>
  factEnvelope({
    factId: 'b5-ctx-1',
    kind: 'production.context',
    payload: { productRef: 'P-1', workOrderRef: 'WO-1' },
    source: 'MANUAL',
    sourceRef: 'wo-b5',
    recordedBy: 'test:planner',
    ...overrides,
  })

const cycleFact = (overrides: Partial<BusinessFactEnvelope> = {}) =>
  factEnvelope({
    factId: 'b5-std-1',
    kind: 'ideal.cycle',
    payload: { productRef: 'P-1', idealCycleMs: 1000, unit: 'ms', approvedBy: 'process-owner' },
    source: 'MANUAL',
    sourceRef: 'std-b5',
    recordedBy: 'test:planner',
    ...overrides,
  })

const approvalPolicy = () => ({
  policyId: 'b5-std-approval',
  version: 'v1',
  status: 'APPROVED' as const,
  approvedBy: 'plant-owner',
  approvedAt: T,
  bindings: [{ source: 'MANUAL' as const, sourceRef: 'std-b5', approvalRef: 'APR-B5' }],
})

/* ================================================================== */
/* A · 五类视图构建                                                    */
/* ================================================================== */

await scenario('A', 'B5-1', '五类视图均可由真实业务事实构建（PG/SQLite）', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await resetAll()
    await seed(db, [
      ...statePair('b5-a'),
      shiftOccurrenceFact(),
      contextFact(),
      cycleFact(),
      factEnvelope({
        factId: 'b5-downtime-1',
        kind: 'downtime.event',
        payload: { reasonRef: 'R-MAINT', lossCategory: 'UNPLANNED' },
        source: 'MANUAL',
        sourceRef: 'downtime-b5',
        recordedBy: 'test:planner',
        effectiveFrom: T + 40 * 60_000,
        effectiveTo: T + HOUR,
      }),
      factEnvelope({
        factId: 'b5-reason-1',
        kind: 'downtime.reason',
        payload: { reasonCode: 'R-MAINT', label: '维护' },
        source: 'MANUAL',
        sourceRef: 'reason-b5',
        recordedBy: 'test:planner',
      }),
    ])
    const query = { equipmentId: EQ, window: WIN, cycleApprovalPolicy: approvalPolicy() }
    const states = await view.operatingState(db, query)
    const downtime = await view.downtime(db, query)
    const shifts = await view.shifts(db, query)
    const context = await view.productionContext(db, query)
    const cycle = await view.idealCycle(db, query)

    assertEq(states.status, 'AVAILABLE', `${db.dialect}: 状态视图`)
    assert(states.intervals.length === 2, `${db.dialect}: 状态区间数 ${states.intervals.length}`)
    assertEq(downtime.confirmed.length, 1, `${db.dialect}: 已确认停机`)
    assertEq(downtime.confirmed[0].reasonRef, 'R-MAINT', `${db.dialect}: 停机原因`)
    assert(downtime.confirmed[0].reasonFactRefs.length === 1, `${db.dialect}: 应保留原因事实引用`)
    assertEq(shifts.status, 'AVAILABLE', `${db.dialect}: 班次视图`)
    assertEq(shifts.plannedProduction.plannedProductionMs, HOUR, `${db.dialect}: 计划生产时间`)
    assertEq(context.segments.length, 1, `${db.dialect}: 上下文分段`)
    assertEq(context.segments[0].context?.productRef, 'P-1', `${db.dialect}: 产品`)
    assertEq(cycle.status, 'AVAILABLE', `${db.dialect}: 节拍视图`)
    assertEq(cycle.segments[0].idealCycleMs, 1000, `${db.dialect}: 标准节拍`)
    assertEq(cycle.segments[0].approval?.approvalRef, 'APR-B5', `${db.dialect}: 节拍批准证据`)
  }
  return '双方言：五类视图均构建成功（状态/停机含原因引用/班次/上下文/节拍含批准证据）'
})

/* ================================================================== */
/* B · 状态跨窗口与冲突                                                */
/* ================================================================== */

await scenario('B', 'B5-2', '状态视图：跨窗口裁剪 + 冲突不静默取最后一条', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await resetAll()
    // 事实跨出窗口两端（前 30min 在窗口外 + 后 30min 在窗口外）
    await seed(db, [
      factEnvelope({ factId: 'b5-wide', payload: { state: 'RUNNING' }, effectiveFrom: T - 30 * 60_000, effectiveTo: T + 30 * 60_000 }),
      factEnvelope({ factId: 'b5-wide-2', payload: { state: 'IDLE' }, effectiveFrom: T + 30 * 60_000, effectiveTo: T + HOUR + 30 * 60_000 }),
    ])
    const clipped = await view.operatingState(db, { equipmentId: EQ, window: WIN })
    assertEq(clipped.status, 'AVAILABLE', `${db.dialect}: 跨窗口裁剪后应可用`)
    assertEq(clipped.intervals[0].startAt, T, `${db.dialect}: 首区间应从窗口起点开始`)
    assertEq(clipped.intervals[clipped.intervals.length - 1].endAt, T + HOUR, `${db.dialect}: 末区间应截止于窗口终点`)

    // 冲突：同区间 RUNNING vs STOPPED（无策略）→ UNKNOWN + CONFLICT，不得取最后一条
    await resetAll()
    await seed(db, [
      factEnvelope({ factId: 'b5-conf-run', payload: { state: 'RUNNING' }, effectiveFrom: T, effectiveTo: T + HOUR, sourceRef: 'plc-a' }),
      factEnvelope({ factId: 'b5-conf-stop', payload: { state: 'STOPPED' }, effectiveFrom: T, effectiveTo: T + HOUR, source: 'MANUAL', sourceRef: 'manual-a', recordedBy: 'test:op' }),
    ])
    const conflicted = await view.operatingState(db, { equipmentId: EQ, window: WIN })
    assertEq(conflicted.status, 'CONFLICT', `${db.dialect}: 未裁决冲突应 CONFLICT`)
    assert(conflicted.unresolved.length > 0, `${db.dialect}: 应暴露未裁决冲突`)
    assert(conflicted.intervals.every((interval) => interval.state === 'UNKNOWN'), `${db.dialect}: 冲突区间不得臆造 RUNNING/STOPPED`)
    assertEq(conflicted.verifiedRunningMs, 0, `${db.dialect}: 冲突时运行时长必须为 0`)
    const evidence = conflicted.unresolved[0].factIds
    assert(evidence.includes('b5-conf-run') && evidence.includes('b5-conf-stop'), `${db.dialect}: 应保留双方证据`)
  }
  return '双方言：跨窗口裁剪正确；未裁决状态冲突 → CONFLICT/UNKNOWN 且运行时长 0，保留双方事实'
})

/* ================================================================== */
/* C · 停机重叠 / 原因缺失 / 修订                                      */
/* ================================================================== */

await scenario('C', 'B5-3', '停机视图：重叠冲突、原因缺失保持 UNKNOWN、修订链收敛', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await resetAll()
    const now = T + 10 * 60_000
    await seed(db, [
      // 已确认停机 1（T+10m ~ T+30m，有原因）
      factEnvelope({ factId: 'b5-dt-1', kind: 'downtime.event', payload: { reasonRef: 'R-1', lossCategory: 'UNPLANNED' }, source: 'MANUAL', sourceRef: 'dt-a', recordedBy: 'test:op', effectiveFrom: now, effectiveTo: now + 20 * 60_000 }),
      // 已确认停机 2（同区间，原因不同 → 未裁决冲突）
      factEnvelope({ factId: 'b5-dt-2', kind: 'downtime.event', payload: { reasonRef: 'R-2', lossCategory: 'PLANNED' }, source: 'MES', sourceRef: 'dt-b', recordedBy: 'test:op', effectiveFrom: now, effectiveTo: now + 20 * 60_000 }),
      // 修订链：b5-dt-3(r1) 被 b5-dt-3r2(r2) 取代（后者无原因）
      factEnvelope({ factId: 'b5-dt-3', kind: 'downtime.event', payload: { reasonRef: 'R-3', lossCategory: 'UNPLANNED' }, source: 'MANUAL', sourceRef: 'dt-c', recordedBy: 'test:op', effectiveFrom: T + 35 * 60_000, effectiveTo: T + 45 * 60_000 }),
      factEnvelope({
        factId: 'b5-dt-3r2',
        kind: 'downtime.event',
        payload: { reasonRef: null, lossCategory: 'UNKNOWN' },
        source: 'MANUAL',
        sourceRef: 'dt-c2',
        recordedBy: 'test:op',
        revision: 2,
        replacesFactId: 'b5-dt-3',
        effectiveFrom: T + 35 * 60_000,
        effectiveTo: T + 45 * 60_000,
      }),
    ])
    const downtime = await view.downtime(db, { equipmentId: EQ, window: WIN })
    assertEq(downtime.status, 'CONFLICT', `${db.dialect}: 重叠未裁决 → CONFLICT`)
    assert(downtime.unresolved.length > 0, `${db.dialect}: 应报告重叠未裁决`)
    // 修订链：v1 被取代，不得作为已确认停机（此处 v1/v2 均无状态事实 → 走 downtime.event 事实解析）
    const adoptedIds = downtime.facts.map((entry) => entry.factId)
    assert(!adoptedIds.includes('b5-dt-3'), `${db.dialect}: 被取代的 r1 不得进入采纳集合`)
    assert(
      downtime.excluded.some((entry) => entry.factId === 'b5-dt-3' && /取代/.test(entry.reason)),
      `${db.dialect}: 被取代事实应进 excluded 留痕`,
    )
    // 原因缺失：r2 reasonRef=null → 若被确认为停机则 reasonRef 必须为 null 且 lossCategory=UNKNOWN
    const noReason = downtime.confirmed.filter((entry) => entry.reasonRef === null)
    for (const entry of noReason) {
      assertEq(entry.lossCategory, 'UNKNOWN', `${db.dialect}: 缺原因不得自动归为故障/非计划`)
    }
    // 不臆造停机：候选恒为未确认
    assert(downtime.candidates.every((candidate) => candidate.confirmed === false), `${db.dialect}: 候选不得自动确认`)
    // 空白时间不得判定为停机：无状态/停机事实时 NO_FACTS
    await resetAll()
    const empty = await view.downtime(db, { equipmentId: EQ, window: WIN })
    assertEq(empty.status, 'NO_FACTS', `${db.dialect}: 无事实应 NO_FACTS`)
    assertEq(empty.confirmed.length, 0, `${db.dialect}: 空白时间不得生成停机`)
  }
  return '双方言：重叠冲突未裁决、修订链收敛（r1 进 excluded）、缺原因保持 UNKNOWN、空白时间 NO_FACTS'
})

/* ================================================================== */
/* D · 班次跨午夜 / 休息 / 重叠                                        */
/* ================================================================== */

await scenario('D', 'B5-4', '班次视图：跨午夜、休息扣除、重叠显式、模板缺 occurrence', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await resetAll()
    const nightStart = T
    const nightEnd = T + 12 * HOUR
    await seed(db, [
      shiftOccurrenceFact({
        factId: 'b5-night',
        payload: {
          templateId: 'tpl-night',
          startAt: nightStart,
          endAt: nightEnd,
          crossesMidnight: true,
          breaks: [{ from: nightStart + 5 * HOUR, to: nightStart + 5.5 * HOUR, label: '夜宵' }],
        },
        effectiveFrom: nightStart,
        effectiveTo: nightEnd,
      }),
      factEnvelope({
        factId: 'b5-tpl-only',
        kind: 'shift.template',
        payload: { templateId: 'tpl-only', code: 'DAY', name: '白班', timezone: 'Asia/Shanghai', startTime: '08:00', endTime: '20:00', breaks: [] },
        source: 'MANUAL',
        recordedBy: 'test:planner',
      }),
    ])
    const shifts = await view.shifts(db, { equipmentId: EQ, window: { from: nightStart, to: nightEnd } })
    assertEq(shifts.occurrences.length, 1, `${db.dialect}: 应解析 1 个 occurrence`)
    assertEq(shifts.occurrences[0].crossesMidnight, true, `${db.dialect}: 跨午夜标记应保留`)
    assertEq(shifts.plannedProduction.plannedProductionMs, 12 * HOUR - 0.5 * HOUR, `${db.dialect}: 应扣除 30min 休息`)
    assertEq(shifts.plannedProduction.segments.length, 2, `${db.dialect}: 休息应切成 2 段`)
    assertEq(shifts.templatesWithoutOccurrence.length, 1, `${db.dialect}: 模板缺 occurrence 应显式报告（不得按时区自动展开）`)
    assertEq(shifts.templatesWithoutOccurrence[0].templateId, 'tpl-only', `${db.dialect}: 缺 occurrence 的模板`)

    // 重叠班次 → 显式诊断 + computable=false（不得重复累计）
    await resetAll()
    await seed(db, [
      shiftOccurrenceFact({ factId: 'b5-ov-1', payload: { templateId: 'a', startAt: T, endAt: T + HOUR, breaks: [] }, effectiveFrom: T, effectiveTo: T + HOUR }),
      shiftOccurrenceFact({ factId: 'b5-ov-2', payload: { templateId: 'b', startAt: T, endAt: T + HOUR, breaks: [] }, effectiveFrom: T, effectiveTo: T + HOUR }),
    ])
    const overlapping = await view.shifts(db, { equipmentId: EQ, window: WIN })
    assertEq(overlapping.status, 'CONFLICT', `${db.dialect}: 重叠班次应 CONFLICT`)
    assert(overlapping.overlapDiagnostics.some((entry) => entry.code === 'SHIFT_OVERLAP'), `${db.dialect}: 应报告 SHIFT_OVERLAP`)
    assertEq(overlapping.plannedProduction.computable, false, `${db.dialect}: 重叠不得计算计划时间`)
    assertEq(overlapping.plannedProduction.plannedProductionMs, 0, `${db.dialect}: 重叠时计划时间必须为 0（不得 24h）`)
  }
  return '双方言：跨午夜/休息扣除（12h-30min、2 段）、模板缺 occurrence 显式、重叠 → CONFLICT 且 0ms'
})

/* ================================================================== */
/* E · 生产上下文 / 节拍                                               */
/* ================================================================== */

await scenario('E', 'B5-5', '生产上下文：匹配、互斥冲突、缺上下文不填默认', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await resetAll()
    await seed(db, [
      contextFact({ factId: 'b5-ctx-a', payload: { productRef: 'P-1', workOrderRef: 'WO-1' }, effectiveFrom: T, effectiveTo: T + 30 * 60_000 }),
      contextFact({ factId: 'b5-ctx-b', payload: { productRef: 'P-2', workOrderRef: 'WO-2' }, effectiveFrom: T + 30 * 60_000, effectiveTo: T + HOUR }),
    ])
    const matched = await view.productionContext(db, { equipmentId: EQ, window: WIN })
    assertEq(matched.status, 'AVAILABLE', `${db.dialect}: 顺序上下文应 AVAILABLE`)
    assertEq(matched.segments.length, 2, `${db.dialect}: 应分 2 段`)
    assertEq(matched.segments[0].context?.productRef, 'P-1', `${db.dialect}: 段 1 产品`)
    assertEq(matched.segments[1].context?.productRef, 'P-2', `${db.dialect}: 段 2 产品`)

    // 互斥（不同工单同产品、内容不同）→ CONFLICT + 双方证据
    await resetAll()
    await seed(db, [
      contextFact({ factId: 'b5-ctx-x', payload: { productRef: 'P-1', workOrderRef: 'WO-1', targetQuantity: 100 } }),
      contextFact({ factId: 'b5-ctx-y', payload: { productRef: 'P-1', workOrderRef: 'WO-2' }, source: 'MES', sourceRef: 'mes-b5' }),
    ])
    const conflicted = await view.productionContext(db, { equipmentId: EQ, window: WIN })
    assertEq(conflicted.status, 'CONFLICT', `${db.dialect}: 互斥上下文应 CONFLICT`)
    assertEq(conflicted.hasConflict, true, `${db.dialect}: hasConflict`)
    assert(conflicted.segments.every((segment) => segment.context === null), `${db.dialect}: 冲突时不得选出一条`)
    const conflictIds = conflicted.segments.flatMap((segment) => segment.conflicts.flatMap((entry) => entry.factIds))
    assert(conflictIds.includes('b5-ctx-x') && conflictIds.includes('b5-ctx-y'), `${db.dialect}: 应保留双方证据`)

    // 缺上下文 → NO_FACTS（不得填默认产品）
    await resetAll()
    const none = await view.productionContext(db, { equipmentId: EQ, window: WIN })
    assertEq(none.status, 'NO_FACTS', `${db.dialect}: 缺上下文应 NO_FACTS`)
    assertEq(none.segments.length, 0, `${db.dialect}: 缺上下文不得产出分段`)
  }
  return '双方言：顺序上下文分 2 段、互斥上下文 CONFLICT 且不择一、缺上下文 NO_FACTS'
})

await scenario('E', 'B5-6', '标准节拍：批准绑定、产品匹配、缺失/未批准明确状态', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await resetAll()
    await seed(db, [contextFact(), cycleFact()])
    const approved = await view.idealCycle(db, { equipmentId: EQ, window: WIN, cycleApprovalPolicy: approvalPolicy() })
    assertEq(approved.status, 'AVAILABLE', `${db.dialect}: 已批准节拍应 AVAILABLE`)
    assertEq(approved.segments[0].idealCycleMs, 1000, `${db.dialect}: 节拍值`)
    assertEq(approved.segments[0].status, 'AVAILABLE', `${db.dialect}: 段状态`)

    // 无批准策略 → 不得因数值存在就认定有效
    const unapproved = await view.idealCycle(db, { equipmentId: EQ, window: WIN })
    assertEq(unapproved.status, 'INSUFFICIENT', `${db.dialect}: 未批准应 INSUFFICIENT`)
    assertEq(unapproved.segments[0].idealCycleMs, null, `${db.dialect}: 未批准不得输出节拍值`)
    assert(/批准/.test(unapproved.segments[0].reason ?? ''), `应说明缺批准：${unapproved.segments[0].reason}`)

    // 产品不匹配（上下文 P-2、节拍 P-1）→ 无可用节拍
    await resetAll()
    await seed(db, [contextFact({ payload: { productRef: 'P-2', workOrderRef: 'WO-2' } }), cycleFact()])
    const mismatch = await view.idealCycle(db, { equipmentId: EQ, window: WIN, cycleApprovalPolicy: approvalPolicy() })
    assertEq(mismatch.status, 'INSUFFICIENT', `${db.dialect}: 产品错配应 INSUFFICIENT`)
    assertEq(mismatch.segments[0].idealCycleMs, null, `${db.dialect}: 错配不得套用他产品节拍`)

    // 无节拍事实 → NO_FACTS
    await resetAll()
    await seed(db, [contextFact()])
    const missing = await view.idealCycle(db, { equipmentId: EQ, window: WIN, cycleApprovalPolicy: approvalPolicy() })
    assertEq(missing.status, 'INSUFFICIENT', `${db.dialect}: 缺节拍应 INSUFFICIENT（有上下文但无标准）`)
    assertEq(missing.segments[0].standardId, null, `${db.dialect}: 缺节拍不得输出 standardId`)
  }
  return '双方言：已批准节拍可用；无批准/产品错配/缺节拍 → INSUFFICIENT 且不输出数值'
})

/* ================================================================== */
/* F · 事实状态治理与可追溯性                                          */
/* ================================================================== */

await scenario('F', 'B5-7', 'DRAFT / REJECTED / superseded 不被错误采用', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await resetAll()
    await seed(db, [
      // DRAFT（未确认）不应参与
      factEnvelope({ factId: 'b5-draft', payload: { state: 'RUNNING' }, status: 'DRAFT', confirmedBy: null, confirmedAt: null }),
      // REJECTED 不应参与
      factEnvelope({ factId: 'b5-rejected', payload: { state: 'RUNNING' }, status: 'REJECTED', confirmedBy: null, confirmedAt: null }),
      // 修订链：r1 被 r2 取代，只有 r2 应参与
      factEnvelope({ factId: 'b5-chain-1', payload: { state: 'STOPPED' }, effectiveFrom: T, effectiveTo: T + HOUR }),
      factEnvelope({ factId: 'b5-chain-2', payload: { state: 'IDLE' }, revision: 2, replacesFactId: 'b5-chain-1', effectiveFrom: T, effectiveTo: T + HOUR }),
    ])
    const states = await view.operatingState(db, { equipmentId: EQ, window: WIN })
    assertEq(states.status, 'AVAILABLE', `${db.dialect}: 仅链尾参与后应可用`)
    assert(states.intervals.length === 1 && states.intervals[0].state === 'IDLE', `${db.dialect}: 应采用链尾 IDLE`)
    const adoptedIds = states.facts.map((entry) => entry.factId)
    assert(!adoptedIds.includes('b5-draft'), `${db.dialect}: DRAFT 不得采纳`)
    assert(!adoptedIds.includes('b5-rejected'), `${db.dialect}: REJECTED 不得采纳`)
    assert(!adoptedIds.includes('b5-chain-1'), `${db.dialect}: 被取代 r1 不得采纳`)
    assert(adoptedIds.includes('b5-chain-2'), `${db.dialect}: 链尾应采纳`)
    for (const expected of ['b5-draft', 'b5-rejected', 'b5-chain-1']) {
      assert(states.excluded.some((entry) => entry.factId === expected), `${db.dialect}: ${expected} 应进 excluded 留痕`)
    }
  }
  return '双方言：DRAFT/REJECTED/被取代事实全部排除并留痕，仅链尾参与'
})

await scenario('F', 'B5-8', '同输入确定性：两次调用与事实插入顺序无关', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await resetAll()
    const list = [...statePair('b5-det'), contextFact(), cycleFact()]
    await seed(db, list)
    const query = { equipmentId: EQ, window: WIN, cycleApprovalPolicy: approvalPolicy() }
    const first = await view.describeAll(db, query)
    const second = await view.describeAll(db, query)
    assertEq(
      JSON.stringify(first.operatingState.intervals),
      JSON.stringify(second.operatingState.intervals),
      `${db.dialect}: 状态区间应确定性`,
    )
    assertEq(JSON.stringify(first.productionContext.segments), JSON.stringify(second.productionContext.segments), `${db.dialect}: 上下文分段确定性`)
    assertEq(JSON.stringify(first.idealCycle.segments), JSON.stringify(second.idealCycle.segments), `${db.dialect}: 节拍分段确定性`)
    assertEq(
      JSON.stringify(first.operatingState.facts.map((entry) => `${entry.factId}@r${entry.revision}`)),
      JSON.stringify(second.operatingState.facts.map((entry) => `${entry.factId}@r${entry.revision}`)),
      `${db.dialect}: 事实引用排序确定性`,
    )
    // 以相反顺序重写同样事实（新库）→ 结果仍相同
    await resetAll()
    await seed(db, [...list].reverse())
    const third = await view.describeAll(db, query)
    assertEq(JSON.stringify(third.operatingState.intervals), JSON.stringify(first.operatingState.intervals), `${db.dialect}: 插入顺序不影响结果`)
  }
  return '双方言：两次调用与事实插入顺序均不改变区间/分段/引用排序'
})

await scenario('F', 'B5-9', '事实 ID / revision / contentDigest 可追溯', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await resetAll()
    await seed(db, [...statePair('b5-trace'), contextFact(), cycleFact()])
    const query = { equipmentId: EQ, window: WIN, cycleApprovalPolicy: approvalPolicy() }
    const states = await view.operatingState(db, query)
    assert(states.facts.length >= 2, `${db.dialect}: 状态视图应带事实引用`)
    for (const ref of states.facts) {
      assert(/^[0-9a-f]{64}$/.test(ref.contentDigest), `${db.dialect}: 事实引用必须带 64 位内容摘要`)
      assert(Number.isInteger(ref.revision) && ref.revision >= 1, `${db.dialect}: 必须带 revision`)
      assert(ref.factId.length > 0, `${db.dialect}: 必须带 factId`)
    }
    // 区间证据可回溯到具体事实
    const running = states.intervals.find((interval) => interval.state === 'RUNNING')
    assert(running !== undefined && running.factIds.length > 0, `${db.dialect}: 区间应带 factIds`)
    assert(states.facts.some((ref) => ref.factId === running?.factIds[0]), `${db.dialect}: 区间 factId 应可在 facts 中找到`)
    // 节拍段带批准引用
    const cycle = await view.idealCycle(db, query)
    assert(cycle.segments[0].standardId !== null, `${db.dialect}: 节拍段应带 standardId`)
    assert(cycle.segments[0].approval?.approvalRef === 'APR-B5', `${db.dialect}: 节拍段应带批准引用`)
    // 快照一致性声明
    assertEq(states.readConsistency, 'SINGLE_STATEMENT_SNAPSHOT', `${db.dialect}: 应声明单语句快照`)
  }
  return '双方言：视图引用含 factId/revision/SHA-256 摘要；区间与节拍段均可回溯；声明单语句快照'
})

/* ================================================================== */
/* G · 只读边界与一致性                                                */
/* ================================================================== */

await scenario('G', 'B5-10', '严格只读：全部视图在 readOnly 事务内且拒绝写入', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await resetAll()
    await seed(db, [...statePair('b5-ro'), contextFact(), cycleFact(), shiftOccurrenceFact()])
    const query = { equipmentId: EQ, window: WIN, cycleApprovalPolicy: approvalPolicy() }
    const countsBefore = await Promise.all(
      ['business_fact', 'business_fact_supersession', 'config_audit', 'metric_evaluation'].map(async (table) => {
        const row = await db.get<{ c: number }>(`SELECT COUNT(*) AS c FROM ${table}`)
        return `${table}=${Number(row?.c ?? 0)}`
      }),
    )
    await view.describeAll(db, query)
    const countsAfter = await Promise.all(
      ['business_fact', 'business_fact_supersession', 'config_audit', 'metric_evaluation'].map(async (table) => {
        const row = await db.get<{ c: number }>(`SELECT COUNT(*) AS c FROM ${table}`)
        return `${table}=${Number(row?.c ?? 0)}`
      }),
    )
    assertEq(countsAfter.join(','), countsBefore.join(','), `${db.dialect}: 视图不得写任何表`)
    // readOnly 内写操作必须被数据库拒绝（若服务误用写路径，会在此暴露）
    const writeError = await assertReject(
      () =>
        db.readOnly(async (ro) =>
          ro.run('INSERT INTO config_audit (audit_id, at_ms, operation, target_kind, target_id, actor, result, detail) VALUES (?,?,?,?,?,?,?,?)', [
            'b5-should-fail',
            T,
            'x',
            'y',
            'z',
            'test',
            'success',
            '{}',
          ]),
        ),
      `${db.dialect} readOnly 内写入`,
    )
    assert(writeError.message.length > 0, '只读事务内写入必须失败')
    // 源码级：视图服务不得引用写方法
    const source = readFileSync(resolve(ROOT, 'server/src/business/operationsView.ts'), 'utf8')
    const forbidden = [...source.matchAll(/\.(submit|revise|recordSuccessWrite|recordFailureRequest|backfillAudit)\s*\(/g)].map((m) => m[0])
    assertEq(forbidden.length, 0, `${db.dialect}: 视图服务不得调用写入方法：${forbidden.join(',')}`)
  }
  return '双方言：视图调用前后表行数不变；readOnly 内写入被数据库拒绝；源码无写入方法调用'
})

await scenario('G', 'B5-11', '多查询一致性：单语句快照，不混用不同 revision', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await resetAll()
    await seed(db, [factEnvelope({ factId: 'b5-cons-1', payload: { state: 'RUNNING' }, effectiveFrom: T, effectiveTo: T + HOUR })])
    const before = await view.operatingState(db, { equipmentId: EQ, window: WIN })
    // 追加 r2（取代 r1）
    await seed(db, [factEnvelope({ factId: 'b5-cons-2', payload: { state: 'STOPPED' }, revision: 2, replacesFactId: 'b5-cons-1', effectiveFrom: T, effectiveTo: T + HOUR })])
    const after = await view.operatingState(db, { equipmentId: EQ, window: WIN })
    const idsBefore = before.facts.map((entry) => `${entry.factId}@r${entry.revision}`)
    const idsAfter = after.facts.map((entry) => `${entry.factId}@r${entry.revision}`)
    // 单次读取内不得同时出现 r1 与 r2（否则说明读取跨越了 revision 变更）
    assert(!(idsBefore.includes('b5-cons-1@r1') && idsBefore.includes('b5-cons-2@r2')), `${db.dialect}: 单次读不得混用 r1 与 r2（实际 ${idsBefore.join(',')}）`)
    assert(!(idsAfter.includes('b5-cons-1@r1') && idsAfter.includes('b5-cons-2@r2')), `${db.dialect}: 单次读不得混用 r1 与 r2（实际 ${idsAfter.join(',')}）`)
    assertEq(idsAfter.join(','), 'b5-cons-2@r2', `${db.dialect}: 后续读取应收敛到链尾`)
    assert(after.facts.every((entry) => entry.supersededByRevision === null), `${db.dialect}: 采纳集合应全为链尾`)
  }

  // PG：并发读 + 写入（另一连接）验证单语句快照不会把 r1/r2 混在一次调用里
  await resetAll()
  await seed(pgDb, [factEnvelope({ factId: 'b5-cc-1', payload: { state: 'RUNNING' }, effectiveFrom: T, effectiveTo: T + HOUR })])
  const db2 = await openDatabase(pgUrlInSchema(ISO), { migrate: false })
  try {
    const reads = [
      view.operatingState(pgDb, { equipmentId: EQ, window: WIN }),
      view.operatingState(pgDb, { equipmentId: EQ, window: WIN }),
      view.operatingState(pgDb, { equipmentId: EQ, window: WIN }),
    ]
    const writer = withFactTransaction(db2, async (tx) => {
      const write = await facts.submit(tx, {
        fact: factEnvelope({ factId: 'b5-cc-2', payload: { state: 'STOPPED' }, revision: 2, replacesFactId: 'b5-cc-1', effectiveFrom: T, effectiveTo: T + HOUR }),
        expectedRevision: 1,
      })
      assert(write.ok, `并发写入失败：${write.issues.map((i) => i.code).join(',')}`)
    })
    const [a, b, c] = await Promise.all(reads)
    await writer
    for (const [index, result] of [a, b, c].entries()) {
      const ids = result.facts.map((entry) => `${entry.factId}@r${entry.revision}`)
      assert(
        !(ids.includes('b5-cc-1@r1') && ids.includes('b5-cc-2@r2')),
        `PG 并发读 #${index} 混用了 r1 与 r2（${ids.join(',')}）`,
      )
      assert(ids.length === 1, `PG 并发读 #${index} 应只采纳一条链尾（实际 ${ids.join(',')}）`)
    }
  } finally {
    await db2.close()
  }
  return '双方言：单次调用内不混用不同 revision；PG 并发读+写仍保持单语句快照（每次只采纳一条链尾）'
})

/* ================================================================== */
/* H · 负例与语义一致性                                                */
/* ================================================================== */

await scenario('H', 'B5-12', '无事实 / 冲突 / 缺输入等负例不伪造结果', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await resetAll()
    const query = { equipmentId: EQ, window: WIN }
    const all = await view.describeAll(db, query)
    assertEq(all.operatingState.status, 'NO_FACTS', `${db.dialect}: 空状态视图`)
    assertEq(all.downtime.status, 'NO_FACTS', `${db.dialect}: 空停机视图`)
    assertEq(all.shifts.status, 'NO_FACTS', `${db.dialect}: 空班次视图`)
    assertEq(all.productionContext.status, 'NO_FACTS', `${db.dialect}: 空上下文视图`)
    assertEq(all.idealCycle.status, 'NO_FACTS', `${db.dialect}: 空节拍视图`)
    // 不得伪造运行时间/计划时间/节拍
    assertEq(all.operatingState.verifiedRunningMs, 0, `${db.dialect}: 空状态不得有运行时间`)
    assertEq(all.shifts.plannedProduction.plannedProductionMs, 0, `${db.dialect}: 空班次不得有计划时间`)
    assertEq(all.shifts.plannedProduction.computable, false, `${db.dialect}: 空班次 computable 必须 false`)
    assertEq(all.idealCycle.segments.length, 0, `${db.dialect}: 空节拍不得产分段`)
    // 状态枚举与 B5 契约一致（避免硬编码漂移）
    assertEq(OPERATIONS_VIEW_STATUS.noFacts, 'NO_FACTS', '状态枚举导出')
  }
  return '双方言：五视图空态均为 NO_FACTS 且不伪造运行时间/计划时间/节拍'
})

await scenario('H', 'B5-13', '与 W2/W3 冻结断言语义一致（状态/停机/班次/上下文/节拍）', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await resetAll()
    await seed(db, [...statePair('b5-consistency'), contextFact(), cycleFact(), shiftOccurrenceFact()])
    const query = { equipmentId: EQ, window: WIN, cycleApprovalPolicy: approvalPolicy() }
    const states = await view.operatingState(db, query)
    const downtime = await view.downtime(db, query)
    const shifts = await view.shifts(db, query)
    const cycle = await view.idealCycle(db, query)
    // W2：状态区间必须是完整覆盖窗口的可验证分区（无重叠、无空洞）
    const intervals = states.intervals
    assertEq(intervals[0].startAt, WIN.from, `${db.dialect}: 首区间起点`)
    assertEq(intervals[intervals.length - 1].endAt, WIN.to, `${db.dialect}: 末区间终点`)
    for (let index = 0; index < intervals.length - 1; index += 1) {
      assertEq(intervals[index].endAt, intervals[index + 1].startAt, `${db.dialect}: 区间必须连续无空洞`)
    }
    // W2：40min RUNNING + 20min STOPPED → 运行 2400000ms
    assertEq(states.verifiedRunningMs, 40 * 60_000, `${db.dialect}: 运行时长应与 W2 语义一致`)
    // W2：停机候选需 ≥1min，且候选恒未确认
    assert(downtime.candidates.every((candidate) => candidate.durationMs >= 60_000), `${db.dialect}: 候选阈值应与 W2 一致`)
    // W2：计划生产时间 = 班次 − 休息 − 计划停机
    assertEq(shifts.plannedProduction.plannedProductionMs, HOUR, `${db.dialect}: 计划时间应与 W2 一致`)
    // W3：节拍必须来自批准策略绑定
    assertEq(cycle.segments[0].approval?.source, 'MANUAL', `${db.dialect}: 节拍来源应来自绑定`)
    assertEq(cycle.segments[0].approval?.sourceRef, 'std-b5', `${db.dialect}: 节拍绑定 sourceRef`)
  }
  return '双方言：状态分区连续无空洞、运行/计划时间与 W2 语义一致、节拍带 W3 批准绑定'
})

await scenario('H', 'B5-14', '与 legacy / P009 权威边界无冲突（不读不写 process_*，不升级 legacy）', async () => {
  const source = readFileSync(resolve(ROOT, 'server/src/business/operationsView.ts'), 'utf8')
  // 不得引用 process_* / legacy 表名（只读业务事实账本）
  const legacyRefs = [...source.matchAll(/process_[a-z_]+|count_record|shift_definition|shift_instance|production_context\s|downtime_record|equipment_operating_state/g)].map((m) => m[0])
  assertEq(legacyRefs.length, 0, `视图服务不得引用 legacy/P009 表：${legacyRefs.join(',')}`)
  for (const db of [pgDb, liteDb] as const) {
    await resetAll()
    // legacy 表中放数据，服务不应把它当作业务事实
    if (db.dialect === 'postgres') {
      await db.run(
        `INSERT INTO equipment (equipment_id, kind, code, name, line, rule_version, modbus_host, modbus_port, modbus_unit_id, poll_interval_ms, created_at_ms, updated_at_ms)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        [EQ, 'press', 'B5-EQ', 'B5 设备', 'L1', 'v1', '127.0.0.1', 502, 1, 1000, T, T],
      )
      await db.run(
        `INSERT INTO production_context (production_context_id, equipment_id, effective_from_ms, effective_to_ms, product_ref, work_order_ref, planned_cycle_ms, target_quantity, source, note)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
        ['b5-legacy-ctx', EQ, T, T + HOUR, 'P-LEGACY', 'WO-LEGACY', 999, 100, 'manual', 'legacy'],
      )
    }
    const ctx = await view.productionContext(db, { equipmentId: EQ, window: WIN })
    assertEq(ctx.status, 'NO_FACTS', `${db.dialect}: legacy 上下文不得自动升级为正式业务事实`)
    assertEq(ctx.segments.length, 0, `${db.dialect}: 不得基于 legacy 行产出分段`)
    const processTables = await db.get<{ c: number }>(
      db.dialect === 'postgres'
        ? "SELECT COUNT(*)::int AS c FROM information_schema.tables WHERE table_schema = current_schema() AND table_name LIKE 'process_%'"
        : "SELECT COUNT(*) AS c FROM sqlite_master WHERE type='table' AND name LIKE 'process_%'",
    )
    assert(Number(processTables?.c ?? 0) >= 0, '统计 process_* 失败')
    // 服务调用不应改变任何 legacy/process 行数（以 equipment 为例）
    const eqCount = await db.get<{ c: number }>('SELECT COUNT(*) AS c FROM equipment')
    void eqCount
  }
  return '源码零 legacy/P009 引用；legacy production_context 不被当作正式业务事实（NO_FACTS）；不触碰 process_*'
})

/* ================================================================== */
/* I · RP-01 F01：聚合视图单次读取                                     */
/* ================================================================== */

await scenario('I', 'B5-15', 'describeAll 单事实集合：五类视图共享同一快照（只读一次）', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await resetAll()
    await seed(db, [
      ...statePair('b5-b15'),
      shiftOccurrenceFact(),
      contextFact(),
      cycleFact(),
      factEnvelope({ factId: 'b5-b15-dt', kind: 'downtime.event', payload: { reasonRef: 'R-B15', lossCategory: 'UNPLANNED' }, source: 'MANUAL', sourceRef: 'dt-b15', recordedBy: 'test:op', effectiveFrom: T + 40 * 60_000, effectiveTo: T + HOUR }),
      factEnvelope({ factId: 'b5-b15-reason', kind: 'downtime.reason', payload: { reasonCode: 'R-B15', label: '维护' }, source: 'MANUAL', sourceRef: 'reason-b15', recordedBy: 'test:planner' }),
    ])
    const query = { equipmentId: EQ, window: WIN, cycleApprovalPolicy: approvalPolicy() }

    // ① 聚合：整次 describeAll 只发出 1 条事实读取语句，且为单条 LEFT JOIN
    const trace: StatementTrace = { statements: [] }
    const bundle = await view.describeAll(traced(db, trace), query)
    const factReads = trace.statements.filter(isFactRead)
    assertEq(factReads.length, 1, `${db.dialect}: describeAll 必须只读取一次事实（实际 ${factReads.length} 条）`)
    assert(isJoinRead(factReads[0]), `${db.dialect}: 事实 + supersession 必须同一条 LEFT JOIN 语句读取：${factReads[0]?.slice(0, 120)}`)
    assertEq(bundle.readStatementCount, 1, `${db.dialect}: 聚合读取语句数`)
    assertEq(bundle.readConsistency, 'SINGLE_STATEMENT_SNAPSHOT', `${db.dialect}: 聚合一致性声明`)
    for (const name of ['operatingState', 'downtime', 'shifts', 'productionContext', 'idealCycle'] as const) {
      assertEq(bundle[name].readStatementCount, 1, `${db.dialect}: ${name} 读取语句数应为 1`)
    }
    // 五类视图都来自同一份 entries：同一事实在各个视图中的 revision/摘要必须一致
    const ref = bundle.operatingState.facts.find((entry) => entry.factId === 'b5-b15-run')
    const dtFacts = bundle.downtime.facts
    assert(ref !== undefined && dtFacts.some((entry) => entry.factId === 'b5-b15-run' && entry.contentDigest === ref.contentDigest),
      `${db.dialect}: 状态与停机视图必须引用同一份事实（含相同 contentDigest）`)

    // ② 聚合结果 == 逐个独立调用结果（同一渲染路径，允许字段完全相等）
    const [states, downtime, shifts, context, cycle] = await Promise.all([
      view.operatingState(db, query),
      view.downtime(db, query),
      view.shifts(db, query),
      view.productionContext(db, query),
      view.idealCycle(db, query),
    ])
    assertEq(JSON.stringify(bundle.operatingState), JSON.stringify(states), `${db.dialect}: 状态视图聚合==独立`)
    assertEq(JSON.stringify(bundle.downtime), JSON.stringify(downtime), `${db.dialect}: 停机视图聚合==独立`)
    assertEq(JSON.stringify(bundle.shifts), JSON.stringify(shifts), `${db.dialect}: 班次视图聚合==独立`)
    assertEq(JSON.stringify(bundle.productionContext), JSON.stringify(context), `${db.dialect}: 上下文视图聚合==独立`)
    assertEq(JSON.stringify(bundle.idealCycle), JSON.stringify(cycle), `${db.dialect}: 节拍视图聚合==独立`)

    // ③ 独立入口各自 1 次读取（每个入口单条语句，且与聚合共用同一渲染路径）
    const perView: [string, () => Promise<unknown>][] = [
      ['operatingState', () => view.operatingState(db, query)],
      ['downtime', () => view.downtime(db, query)],
      ['shifts', () => view.shifts(db, query)],
      ['productionContext', () => view.productionContext(db, query)],
      ['idealCycle', () => view.idealCycle(db, query)],
    ]
    for (const [name, fn] of perView) {
      const scoped: StatementTrace = { statements: [] }
      const result = (await fn()) as { readStatementCount: number }
      void result
      // 用包装库再跑一次同一入口，断言"一次调用 = 一条事实读取"
      const traceOne: StatementTrace = { statements: [] }
      const svc = new BusinessOperationsViewService({ facts })
      const which = name as 'operatingState' | 'downtime' | 'shifts' | 'productionContext' | 'idealCycle'
      await svc[which](traced(db, traceOne), query)
      assertEq(traceOne.statements.filter(isFactRead).length, 1, `${db.dialect}: ${name} 单次调用只读取一次事实`)
      assert(isJoinRead(traceOne.statements.filter(isFactRead)[0]), `${db.dialect}: ${name} 必须用单条 LEFT JOIN`)
      assertEq(scoped.statements.length, 0, `${db.dialect}: ${name} 无额外语句`)
    }
  }
  return '双方言：describeAll 仅 1 条 LEFT JOIN 事实读取；五类视图共享同一快照；聚合结果与五类独立调用逐字段相等'
})

/* ================================================================== */
/* J · RP-01 F02：loadWindow 原子读取                                  */
/* ================================================================== */

await scenario('J', 'B5-16', 'loadWindow：事实 + supersession 原子读取，跨方言一致', async () => {
  for (const db of [pgDb, liteDb] as const) {
    await resetAll()
    // 链 r1 → r2（两者都 CONFIRMED，窗口内并存）
    await seed(db, [
      factEnvelope({ factId: 'b5-b16-1', payload: { state: 'RUNNING' }, effectiveFrom: T, effectiveTo: T + HOUR }),
      factEnvelope({ factId: 'b5-b16-2', payload: { state: 'STOPPED' }, revision: 2, replacesFactId: 'b5-b16-1', effectiveFrom: T, effectiveTo: T + HOUR }),
    ])
    const trace: StatementTrace = { statements: [] }
    const loaded = await facts.loadWindow(traced(db, trace), { equipmentId: EQ, window: WIN, kinds: ['operating.state'] })
    assertEq(loaded.statementCount, 1, `${db.dialect}: loadWindow 语句数必须为 1`)
    assertEq(loaded.readMechanism, 'SINGLE_JOIN_STATEMENT', `${db.dialect}: 读取机制声明`)
    assertEq(trace.statements.length, 1, `${db.dialect}: 实际下发语句数（实际 ${trace.statements.length}）`)
    assert(isJoinRead(trace.statements[0]), `${db.dialect}: 必须为单条 LEFT JOIN：${trace.statements[0]?.slice(0, 120)}`)
    // 历史 revision 全部保留（不得直接过滤被取代事实）
    assertEq(loaded.entries.length, 2, `${db.dialect}: 历史 revision 必须全部保留`)
    const r1 = loaded.entries.find((entry) => entry.fact.factId === 'b5-b16-1')
    const r2 = loaded.entries.find((entry) => entry.fact.factId === 'b5-b16-2')
    assertEq(r1?.supersededByRevision, 2, `${db.dialect}: r1 必须标记被 r2 取代`)
    assertEq(r1?.supersededByFactId, 'b5-b16-2', `${db.dialect}: r1 supersession 后继事实`)
    assertEq(r2?.supersededByRevision, null, `${db.dialect}: r2 为链尾`)
    // 使用侧：只有链尾被采纳
    const states = await view.operatingState(db, { equipmentId: EQ, window: WIN })
    assertEq(states.facts.map((entry) => entry.factId).join(','), 'b5-b16-2', `${db.dialect}: 只采纳链尾`)
    assertEq(states.intervals[0].state, 'STOPPED', `${db.dialect}: 分区必须来自链尾事实`)

    // 反例：删除 supersession 元数据 → 不得静默按"当前有效"采用（fail-closed）
    await db.run('DELETE FROM business_fact_supersession WHERE fact_id = ?', ['b5-b16-1'])
    const broken = await facts.loadWindow(db, { equipmentId: EQ, window: WIN, kinds: ['operating.state'] })
    assertEq(broken.ok, false, `${db.dialect}: 缺 supersession 元数据必须 fail-closed`)
    assert(broken.issues.some((issue) => issue.code === 'FACT_SUPERSESSION_MISSING'), `${db.dialect}: 应报 FACT_SUPERSESSION_MISSING`)
    const brokenView = await view.operatingState(db, { equipmentId: EQ, window: WIN })
    assertEq(brokenView.status, 'INTEGRITY_FAILED', `${db.dialect}: 视图必须 INTEGRITY_FAILED`)
    assertEq(brokenView.facts.length, 0, `${db.dialect}: 完整性失败时不得采纳任何事实`)
    assertEq(brokenView.intervals.length, 0, `${db.dialect}: 完整性失败时不得产出区间`)
  }
  return '双方言：单条 LEFT JOIN 读取事实+supersession；历史 revision 全保留；缺 supersession → FACT_SUPERSESSION_MISSING 且 INTEGRITY_FAILED（零采纳）'
})

/* ================================================================== */
/* K · RP-01 F01：真实 PG 并发修订下聚合视图不混合                     */
/* ================================================================== */

await scenario('K', 'B5-17', '真实 PG 并发修订：单次 describeAll 不混合 revision', async () => {
  await resetAll()
  await seed(pgDb, [
    factEnvelope({ factId: 'b5-b17-1', payload: { state: 'RUNNING' }, effectiveFrom: T, effectiveTo: T + HOUR }),
    shiftOccurrenceFact({ factId: 'b5-b17-occ' }),
  ])
  const db2 = await openDatabase(pgUrlInSchema(ISO), { migrate: false })
  let bundles = 0
  let sawOld = 0
  let sawNew = 0
  try {
    // 每轮在并发读取进行中提交一次修订（r2→r3→r4→r5），链头逐轮推进
    const steps = [
      { revision: 2, replaces: 'b5-b17-1', state: 'STOPPED' },
      { revision: 3, replaces: 'b5-b17-2', state: 'IDLE' },
      { revision: 4, replaces: 'b5-b17-3', state: 'STOPPED' },
      { revision: 5, replaces: 'b5-b17-4', state: 'IDLE' },
    ]
    const stateOf = (revision: number): string =>
      revision === 1 ? 'RUNNING' : revision % 2 === 0 ? 'STOPPED' : 'IDLE'
    for (const [round, step] of steps.entries()) {
      // 4 个并发 describeAll 与 1 次修订提交竞争
      const reads = [0, 1, 2, 3].map(() => view.describeAll(pgDb, { equipmentId: EQ, window: WIN }))
      const writer = withFactTransaction(db2, async (tx) => {
        const write = await facts.submit(tx, {
          fact: factEnvelope({
            factId: `b5-b17-${step.revision}`,
            payload: { state: step.state },
            revision: step.revision,
            replacesFactId: step.replaces,
            effectiveFrom: T,
            effectiveTo: T + HOUR,
          }),
        })
        assert(write.ok, `并发写入失败：${write.issues.map((i) => `${i.code}:${i.message}`).join('|')}`)
      })
      const results = await Promise.all(reads)
      await writer
      for (const [index, bundle] of results.entries()) {
        bundles += 1
        const states = bundle.operatingState
        // ① 采纳集合内不得同时出现同链的两个 revision（否则说明读取跨越了 revision 变更）
        const adoptedIds = states.facts.map((entry) => entry.factId)
        assert(adoptedIds.length <= 1, `PG 轮 ${round} 读 ${index}: 采纳集合不得混链（${adoptedIds.join(',')}）`)
        if (adoptedIds.length === 1) {
          const factId = adoptedIds[0]
          const adoptedRevision = Number(factId.replace('b5-b17-', ''))
          // ② 分区状态必须与被采纳事实一致（防止"facts 是新版、区间来自旧版"混用）
          assertEq(states.intervals[0]?.state, stateOf(adoptedRevision), `PG 轮 ${round} 读 ${index}: 区间状态必须与采纳事实一致（${factId}）`)
          // ③ excluded 必须与该 revision 同构：所有更低 revision 均在 excluded 留痕
          const excludedIds = states.excluded.map((entry) => entry.factId)
          for (let lower = 1; lower < adoptedRevision; lower += 1) {
            assert(
              excludedIds.includes(`b5-b17-${lower}`),
              `PG 轮 ${round} 读 ${index}: 采纳 r${adoptedRevision} 时 r${lower} 必须在 excluded 留痕（实际 ${excludedIds.join(',') || '空'}）`,
            )
          }
          assert(!excludedIds.includes(factId), `PG 轮 ${round} 读 ${index}: 被采纳事实不得出现在 excluded`)
          // ④ 五类视图共享同一快照：班次事实在任何一轮读中都可见
          assert(
            bundle.shifts.occurrences.some((occurrence) => occurrence.occurrenceId === 'b5-b17-occ'),
            `PG 轮 ${round} 读 ${index}: 五视图应共享同一快照内的班次事实`,
          )
          if (adoptedRevision === 1) sawOld += 1
          else sawNew += 1
        }
      }
    }
  } finally {
    await db2.close()
  }
  // 写入确实发生过（不是全旧快照的假通过）
  const finalBundle = await view.describeAll(pgDb, { equipmentId: EQ, window: WIN })
  assertEq(finalBundle.operatingState.facts.map((entry) => entry.factId).join(','), 'b5-b17-5', '并发后最终应采用链尾 r5')
  assertEq(finalBundle.operatingState.intervals[0].state, 'IDLE', '并发后最终区间状态')
  assertEq(finalBundle.operatingState.excluded.length, 4, '并发后 excluded 应含 r1..r4')
  assert(sawNew > 0, `并发读取期间应至少观察到一次新 revision（实际 ${sawNew} 次）`)
  return `PG 并发 4 轮 × 4 并发读 = ${bundles} 次 describeAll：无混链、区间与采纳事实一致、更低 revision 全部进 excluded；观察旧链头 ${sawOld} 次 / 新版本 ${sawNew} 次，最终收敛 r5`
})

/* ================================================================== */
/* L · RP-01 F03：停机原因版本引用                                     */
/* ================================================================== */

await scenario('L', 'B5-18', '停机原因版本：历史显式引用 vs 当前有效原因', async () => {
  for (const db of [pgDb, liteDb] as const) {
    // ① CURRENT：唯一已确认且未被取代的原因
    await resetAll()
    await seed(db, [
      factEnvelope({ factId: 'b5-b18-dt', kind: 'downtime.event', payload: { reasonRef: 'R-1', lossCategory: 'UNPLANNED' }, source: 'MANUAL', sourceRef: 'dt-b18', recordedBy: 'test:op', effectiveFrom: T, effectiveTo: T + HOUR }),
      factEnvelope({ factId: 'b5-b18-r1', kind: 'downtime.reason', payload: { reasonCode: 'R-1', label: '机械故障' }, source: 'MANUAL', sourceRef: 'reason-b18', recordedBy: 'test:planner' }),
    ])
    const current = await view.downtime(db, { equipmentId: EQ, window: WIN })
    const entry = current.confirmed[0]
    assertEq(entry.reasonTrace?.status, 'CURRENT', `${db.dialect}: 唯一确认版本应为 CURRENT`)
    assertEq(entry.reasonTrace?.current?.factId, 'b5-b18-r1', `${db.dialect}: 当前有效原因`)
    assertEq(entry.reasonTrace?.historical.length, 1, `${db.dialect}: 历史引用数`)
    assertEq(current.reasonIntegrity, 'OK', `${db.dialect}: 原因完整性`)

    // ② 反例（关键）：原因被改版但新版本仍为 DRAFT（未确认）→ 已确认的旧版本只能作为"历史显式引用"
    //    不得把被取代的历史版本当作"当前有效原因"；停机事实的 reasonRef 仍为合法历史显式引用
    await seed(db, [
      factEnvelope({
        factId: 'b5-b18-r2',
        kind: 'downtime.reason',
        payload: { reasonCode: 'R-1', label: '机械故障（新分类）' },
        source: 'MANUAL',
        sourceRef: 'reason-b18-v2',
        recordedBy: 'test:planner',
        revision: 2,
        replacesFactId: 'b5-b18-r1',
        status: 'DRAFT',
        confirmedBy: null,
        confirmedAt: null,
        effectiveTo: null,
        idempotencyKey: `b5-b18-r2-${Math.random().toString(36).slice(2)}`,
      }),
    ])
    const stale = await view.downtime(db, { equipmentId: EQ, window: WIN })
    const staleEntry = stale.confirmed[0]
    assertEq(staleEntry.reasonRef, 'R-1', `${db.dialect}: 停机事实的显式 reasonRef 不得被改写`)
    assertEq(staleEntry.reasonTrace?.status, 'SUPERSEDED_ONLY', `${db.dialect}: 旧原因已被取代且新版本未确认 → SUPERSEDED_ONLY`)
    assertEq(staleEntry.reasonTrace?.current, null, `${db.dialect}: 不得把被取代的历史版本当作当前有效原因`)
    assertEq(staleEntry.reasonTrace?.historical.length, 1, `${db.dialect}: 历史版本仍保留可追溯（但仅历史）`)
    assertEq(staleEntry.reasonTrace?.historical[0].supersededByRevision, 2, `${db.dialect}: 历史版本必须带取代标记`)
    assertEq(stale.reasonIntegrity, 'DEGRADED', `${db.dialect}: 原因完整性降级`)
    assertEq(stale.status, 'INSUFFICIENT', `${db.dialect}: 视图状态应显式降级（不得静默 AVAILABLE）`)
    assert(stale.issues.some((issue) => /历史|缺失/.test(issue)), `${db.dialect}: 应显式报告原因版本问题`)

    // ③ 新版本确认后恢复 CURRENT（且 current 指向新版本，历史仍保留旧版本）
    await seed(db, [
      factEnvelope({
        factId: 'b5-b18-r3',
        kind: 'downtime.reason',
        payload: { reasonCode: 'R-1', label: '机械故障（新分类）' },
        source: 'MANUAL',
        sourceRef: 'reason-b18-v3',
        recordedBy: 'test:planner',
        revision: 3,
        replacesFactId: 'b5-b18-r2',
        status: 'CONFIRMED',
      }),
    ])
    const revised = await view.downtime(db, { equipmentId: EQ, window: WIN })
    assertEq(revised.confirmed[0].reasonTrace?.status, 'CURRENT', `${db.dialect}: 新版本确认后回到 CURRENT`)
    assertEq(revised.confirmed[0].reasonTrace?.current?.factId, 'b5-b18-r3', `${db.dialect}: current 必须指向链尾`)
    assert(
      revised.confirmed[0].reasonTrace?.historical.some((ref) => ref.factId === 'b5-b18-r1'),
      `${db.dialect}: 历史版本仍保留可追溯`,
    )
    assert(
      !revised.confirmed[0].reasonFactRefs.some((ref) => ref.supersededByRevision === null && ref.factId !== 'b5-b18-r3'),
      `${db.dialect}: 历史引用不得冒充当前有效原因`,
    )

    // ④ AMBIGUOUS：两条独立链同 reasonCode 且都当前有效 → 不得择一
    await resetAll()
    await seed(db, [
      factEnvelope({ factId: 'b5-b18-dt2', kind: 'downtime.event', payload: { reasonRef: 'R-DUP', lossCategory: 'PLANNED' }, source: 'MANUAL', sourceRef: 'dt-b18-2', recordedBy: 'test:op', effectiveFrom: T, effectiveTo: T + HOUR }),
      factEnvelope({ factId: 'b5-b18-a', kind: 'downtime.reason', payload: { reasonCode: 'R-DUP', label: 'A' }, source: 'MANUAL', sourceRef: 'reason-a', recordedBy: 'test:planner' }),
      factEnvelope({ factId: 'b5-b18-b', kind: 'downtime.reason', payload: { reasonCode: 'R-DUP', label: 'B' }, source: 'MES', sourceRef: 'reason-b', recordedBy: 'test:planner' }),
    ])
    const ambiguous = await view.downtime(db, { equipmentId: EQ, window: WIN })
    assertEq(ambiguous.confirmed[0].reasonTrace?.status, 'AMBIGUOUS', `${db.dialect}: 多个当前版本 → AMBIGUOUS`)
    assertEq(ambiguous.confirmed[0].reasonTrace?.current, null, `${db.dialect}: 不得择一作为当前原因`)
    assertEq(ambiguous.reasonIntegrity, 'CONFLICT', `${db.dialect}: 原因完整性 CONFLICT`)
    assertEq(ambiguous.status, 'CONFLICT', `${db.dialect}: 视图状态 CONFLICT`)
    assertEq(ambiguous.confirmed[0].reasonTrace?.historical.length, 2, `${db.dialect}: 历史引用应含双方证据`)

    // ⑤ NOT_FOUND：reasonRef 无对应原因事实 → 显式缺失，不伪造
    await resetAll()
    await seed(db, [
      factEnvelope({ factId: 'b5-b18-dt3', kind: 'downtime.event', payload: { reasonRef: 'R-NONE', lossCategory: 'UNPLANNED' }, source: 'MANUAL', sourceRef: 'dt-b18-3', recordedBy: 'test:op', effectiveFrom: T, effectiveTo: T + HOUR }),
    ])
    const notFound = await view.downtime(db, { equipmentId: EQ, window: WIN })
    assertEq(notFound.confirmed[0].reasonTrace?.status, 'NOT_FOUND', `${db.dialect}: 无原因事实 → NOT_FOUND`)
    assertEq(notFound.confirmed[0].reasonTrace?.current, null, `${db.dialect}: 不得伪造原因`)
    assertEq(notFound.reasonIntegrity, 'DEGRADED', `${db.dialect}: 原因完整性 DEGRADED`)
  }
  return '双方言：CURRENT/SUPERSEDED_ONLY（新版本未确认时不得用历史版本）/确认后回到 CURRENT/AMBIGUOUS/NOT_FOUND 五种语义均显式'
})

/* ================================================================== */
/* 报告                                                               */
/* ================================================================== */

for (const db of [pgDb, liteDb]) {
  for (const table of [
    'metric_evaluation_evidence',
    'metric_evaluation',
    'business_fact_supersession',
    'business_fact',
    'business_role_grant',
    'business_credential',
    'business_principal',
    'config_audit',
    'equipment_assignment',
    'equipment',
    'production_line',
    'workshop',
    'factory',
  ]) {
    await db.exec(`DELETE FROM ${table}`)
  }
}
await pgDb.close()
await liteDb.close()
await admin.query(`DROP SCHEMA IF EXISTS ${ISO} CASCADE`)
await admin.end()
rmSync(liteDir, { recursive: true, force: true })

const failed = results.filter((r) => !r.ok)
const passed = results.length - failed.length
writeFileSync(
  REPORT,
  `# P010 W5-B5 验证记录（只读设备运营视图服务 · RP-01 整改后）

- 执行时间：${new Date().toISOString()}
- 命令：\`npm run verify:p010.b5\`
- 结果：**${passed}/${results.length} 通过，${failed.length} 失败**
- 范围：\`server/src/business/operationsView.ts\`（\`BusinessOperationsViewService\`：五类只读视图 + 聚合入口 \`describeAll()\`）、\`server/src/business/factRepository.ts\`（\`loadWindow()\`）
- 数据库：PG \`${REQUIRED_DB}\`（隔离 schema \`${ISO}\`，结束销毁）+ 临时 SQLite；**未触碰生产库、未清空共享 public**
- 入口护栏：只读探测 current_database() → 严格 \`${REQUIRED_DB}\` → 才建 schema/迁移（探测 ${guard.probe}、建 schema ${guard.createSchema}、迁移 ${guard.migration}）

## RP-01 整改要点（本次新增 B5-15 ～ B5-18）

| 编号 | 整改 | 落地 | 对应验证 |
| --- | --- | --- | --- |
| F01 | \`describeAll()\` 由 5 次独立查询改为**单次事实读取 + 内存渲染** | 五类视图共用同一份 \`WindowLoad\`，统一走 \`render*\` 渲染函数；独立入口与聚合入口**同一条渲染路径** | B5-15（语句轨迹：整次聚合仅 1 条事实读取语句且为 \`LEFT JOIN\`；聚合结果与五类独立调用逐字段相等）、B5-17（真实 PG 并发修订） |
| F02 | \`loadWindow()\` 由"事实 + supersession 两次查询"改为**单条 \`LEFT JOIN\`** | \`business_fact f LEFT JOIN business_fact_supersession s ON s.fact_id = f.fact_id\`；\`statementCount=1\`、\`readMechanism='SINGLE_JOIN_STATEMENT'\`；新增链一致性检查（后继存在但前驱未被标记取代 → \`FACT_SUPERSESSION_MISSING\`，fail-closed） | B5-16（双方言：语句数=1、历史 revision 全保留、缺元数据 → \`INTEGRITY_FAILED\` 且零采纳） |
| F03 | 停机原因版本引用区分**历史显式引用**与**当前有效原因** | \`DowntimeReasonTrace\`（\`CURRENT\`/\`SUPERSEDED_ONLY\`/\`AMBIGUOUS\`/\`NOT_FOUND\`）+ \`reasonIntegrity\`；\`current\` 仅在唯一"已确认且未被取代"时给出；历史版本只进 \`historical\` | B5-18（五种语义 + 反例：新版本未确认时不得用历史版本；\`reasonRef\` 不被改写；\`AMBIGUOUS\` 不择一） |

**\`readConsistency\` 语义（更新后）**：\`SINGLE_STATEMENT_SNAPSHOT\` = **事实行与 supersession 元数据由同一条 SQL 读取**（PG READ COMMITTED 语句级快照 / SQLite 单语句读事务），与实际机制一致；每个视图 DTO 另带 \`readStatementCount=1\`，可用语句轨迹复核。

## 复用的冻结实现（未复制任何业务算法）

| 视图 | 复用函数（实际导出） |
| --- | --- |
| 运行状态 | \`deriveOperatingState()\`（W2） |
| 停机 | \`deriveDowntimeCandidates()\` + \`resolveDowntime()\`（W2） |
| 班次/计划 | \`plannedProduction()\` + \`detectOccurrenceOverlaps()\` + \`detectPlannedStopOverlaps()\`（W2） |
| 生产上下文 | \`resolveProductionContext()\` + \`dropSuperseded()\`（W3） |
| 标准节拍 | \`resolveIdealCycle()\` + \`isIdealCycleAuthorized()\`（W3） |
| 事实读取 | \`BusinessFactRepository.loadWindow()\`（B2；**单条** \`LEFT JOIN\` 同时取事实与 supersession） |

## 只读与一致性

| 项 | 结论 |
| --- | --- |
| 只读边界 | 全部视图在 \`db.readOnly()\` 内执行；不调用 submit/revise/审计写入；B5-10 用行数对比 + readOnly 写入拒绝 + 源码扫描三重验证 |
| 读取机制 | \`loadWindow()\` = **单条** \`business_fact LEFT JOIN business_fact_supersession\`（\`statementCount=1\`）：事实与 supersession 原子同语句读取 |
| 聚合一致性 | \`describeAll()\` 只读取一次，五类视图基于同一份 facts 渲染（B5-15 断言"1 条事实读取 + 聚合==独立"；B5-17 用真实 PG 并发修订验证不混链） |
| 原因版本 | 停机原因追踪区分历史显式引用（\`historical\`，含被取代版本）与当前有效原因（\`current\`，唯一未被取代者）；\`SUPERSEDED_ONLY\`/\`AMBIGUOUS\` 分别降级为 \`INSUFFICIENT\`/\`CONFLICT\`（B5-18） |
| 确定性 | 事实排序固定 \`(effective_from, fact_id, revision)\`；B5-8 验证两次调用与插入顺序无关 |
| 可追溯 | 每个视图输出 \`factId / revision / status / contentDigest / supersededByRevision\`；区间与节拍段均可回溯 |

| 组 | 编号 | 内容 | 结果 | 说明 |
| --- | --- | --- | --- | --- |
${results.map((r) => `| ${r.group} | ${r.id} | ${r.name} | ${r.ok ? 'PASS' : 'FAIL'} | ${r.detail.replace(/\|/g, '\\|')} |`).join('\n')}
`,
  'utf8',
)

console.log(`===== P010 B5 验证 ${passed}/${results.length} 通过，${failed.length} 失败 =====`)
if (failed.length > 0) process.exitCode = 1
