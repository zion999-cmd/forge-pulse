import type { SqlDatabase } from '../db/database'

/**
 * 15 分钟基础统计桶（左闭右开 `[start, end)`）。
 *
 * 设计要点（对应任务书 §5）：
 *  - 桶里存**可合并的基础量**（运行/停机/未知时长、完成周期数、产量事实），
 *    不存 OEE 百分比 → 班次/日 OEE 仍由既有 OEE 口径用基础量聚合，避免"平均各桶百分比"。
 *  - 周期跨越多个桶时**不切割周期记录**，而是把 `total_ms` 按与桶的**重叠时长**分摊。
 *  - 产量只来自 `business_fact`（production.count）等**可证明来源**；没有可靠事实 → NULL（未知），
 *    绝不假设"产量 = 周期数"或"质量 = 全部合格"。
 *  - 桶按需重算：迟到事件/历史修正/规则变化后，只重算受影响的桶区间（有界）。
 *  - 时间边界：15 分钟整除 1 小时，与 UTC 偏移为整小时的工厂业务时区对齐；
 *    自然日/班次边界仍由既有班次规则（`src/models/shift.ts` 等）在查询侧处理。
 */

export const STAT_BUCKET_MS = 15 * 60_000

export const bucketStartOf = (ts: number) => Math.floor(ts / STAT_BUCKET_MS) * STAT_BUCKET_MS

export interface StatBucketRow {
  equipmentId: string
  bucketStart: number
  runningMs: number
  stoppedMs: number
  unknownMs: number
  completedCycles: number
  productionCount: number | null
  productionGoodCount: number | null
  integrity: 'complete' | 'gap' | 'partial'
}

interface CycleRow {
  started_at_ms: number
  ended_at_ms: number | null
  total_ms: number | null
  status: string | null
}

interface PhaseRow {
  phase: string
  entered_at_ms: number
  exited_at_ms: number | null
  duration_ms: number | null
}

/**
 * 相位到"运行/停机/未知"的映射沿用既有 OEE 口径：运行相位计为运行，
 * 停机相位计为停机，其余（换模/调试/未知）计为未知——不在桶层重定义业务含义。
 */
/**
 * 只有明确表示"空闲/停机"的阶段才计入停机；其余阶段（进给/压制/回程/焊接）本身属于周期活动，
 * 由 `cycle_record` 覆盖为运行；无法归类的一律计入未知，避免把不确定时间算成停机或运行。
 */
const STOPPED_PHASES = new Set(['idle', 'stopped', 'fault', 'setup'])

export async function computeBuckets(
  db: SqlDatabase,
  input: { equipmentId: string; fromMs: number; toMs: number; now: number },
): Promise<StatBucketRow[]> {
  const { equipmentId, fromMs, toMs, now } = input
  if (!(toMs > fromMs)) return []
  const firstStart = bucketStartOf(fromMs)
  const lastStart = bucketStartOf(toMs - 1)
  const buckets: StatBucketRow[] = []
  for (let start = firstStart; start <= lastStart; start += STAT_BUCKET_MS) {
    buckets.push({
      equipmentId,
      bucketStart: start,
      runningMs: 0,
      stoppedMs: 0,
      unknownMs: 0,
      completedCycles: 0,
      productionCount: null,
      productionGoodCount: null,
      integrity: 'complete',
    })
  }
  const byStart = new Map(buckets.map((bucket) => [bucket.bucketStart, bucket]))

  /**
   * 时长口径：
   *  - 运行 = 周期覆盖（`cycle_record` 的 [started, ended] 或未闭合至 now）；
   *  - 未知 = 数据缺口（`data_gap`）+ 无法归类的阶段活动；
   *  - 停机 = 其余已过去的时间，且只在"有阶段覆盖"的区间计入，避免把"无数据"当停机；
   *  - 若存在与 OEE 同源的 `equipment_operating_state`（RUNNING/STOPPED），优先使用它。
   * 三个量互不重叠，且不超过"该桶已过去的时间"。
   */
  const addOverlap = (fromAt: number, toAt: number, key: 'runningMs' | 'stoppedMs' | 'unknownMs') => {
    const from = Math.max(fromAt, firstStart)
    const to = Math.min(toAt, toMs)
    if (!(to > from)) return
    for (let start = bucketStartOf(from); start < to; start += STAT_BUCKET_MS) {
      const bucket = byStart.get(start)
      if (!bucket) continue
      const overlap = Math.min(to, start + STAT_BUCKET_MS) - Math.max(from, start)
      if (overlap > 0) bucket[key] += overlap
    }
  }

  const states = await db.all<{ state: string; started_at_ms: number; ended_at_ms: number | null }>(
    `SELECT state, started_at_ms, ended_at_ms FROM equipment_operating_state
      WHERE equipment_id = ? AND started_at_ms < ? AND (ended_at_ms IS NULL OR ended_at_ms > ?)
      ORDER BY started_at_ms`,
    [equipmentId, toMs, firstStart],
  )

  const cyclesForDuration = await db.all<{ started_at_ms: number; ended_at_ms: number | null }>(
    `SELECT started_at_ms, ended_at_ms FROM cycle_record
      WHERE equipment_id = ? AND started_at_ms < ? AND (ended_at_ms IS NULL OR ended_at_ms > ?)
      ORDER BY started_at_ms`,
    [equipmentId, toMs, firstStart],
  )
  const cycleIntervals = cyclesForDuration
    .map((cycle) => ({ from: Number(cycle.started_at_ms), to: Math.min(Number(cycle.ended_at_ms ?? now), toMs) }))
    .filter((interval) => interval.to > interval.from)
  for (const interval of cycleIntervals) addOverlap(interval.from, interval.to, 'runningMs')

  /**
   * 合并后的周期覆盖区间（升序、互不重叠）：
   * 之前每个阶段都遍历全部周期（阶段数 × 周期数），100 万事件下单轮可达 100 秒；
   * 现在先合并再用二分定位，单次查询 O(log n + k)。
   */
  const mergedCycles: { from: number; to: number }[] = []
  for (const interval of [...cycleIntervals].sort((a, b) => a.from - b.from)) {
    const last = mergedCycles[mergedCycles.length - 1]
    if (last && interval.from <= last.to) last.to = Math.max(last.to, interval.to)
    else mergedCycles.push({ ...interval })
  }

  /** 从区间里扣掉已覆盖部分（周期），返回残余片段：二分定位起点 + 仅遍历相交覆盖，避免 O(n²) */
  const subtract = (from: number, to: number, covered: { from: number; to: number }[]): { from: number; to: number }[] => {
    let low = 0
    let high = covered.length
    while (low < high) {
      const mid = (low + high) >> 1
      if (covered[mid].to <= from) low = mid + 1
      else high = mid
    }
    const segments: { from: number; to: number }[] = []
    let cursor = from
    for (let index = low; index < covered.length && cursor < to; index += 1) {
      const cover = covered[index]
      if (cover.from >= to) break
      if (cover.from > cursor) segments.push({ from: cursor, to: Math.min(cover.from, to) })
      cursor = Math.max(cursor, cover.to)
    }
    if (cursor < to) segments.push({ from: cursor, to })
    return segments
  }

  if (states.length > 0) {
    for (const state of states) {
      const end = Math.min(Number(state.ended_at_ms ?? now), toMs)
      const key: 'runningMs' | 'stoppedMs' | 'unknownMs' =
        state.state === 'RUNNING' ? 'runningMs' : state.state === 'STOPPED' || state.state === 'IDLE' ? 'stoppedMs' : 'unknownMs'
      addOverlap(Number(state.started_at_ms), end, key)
    }
  } else {
    /**
     * 三段**都可索引**的范围（避免 `entered_at_ms < to` 退化成全表扫）：
     *  ① 窗口内开始；② 窗口前开始但窗口之后才结束（用 exited_at_ms 索引范围）；③ 仍未闭合（部分索引）。
     */
    const phases = await db.all<PhaseRow>(
      `SELECT phase, entered_at_ms, exited_at_ms, duration_ms FROM process_phase
        WHERE equipment_id = ? AND entered_at_ms >= ? AND entered_at_ms < ?
       UNION ALL
       SELECT phase, entered_at_ms, exited_at_ms, duration_ms FROM process_phase
        WHERE equipment_id = ? AND entered_at_ms < ? AND exited_at_ms > ?
       UNION ALL
       SELECT phase, entered_at_ms, exited_at_ms, duration_ms FROM process_phase
        WHERE equipment_id = ? AND entered_at_ms < ? AND exited_at_ms IS NULL`,
      [equipmentId, firstStart, toMs, equipmentId, firstStart, firstStart, equipmentId, firstStart],
    )
    for (const phase of phases) {
      const end = Math.min(phase.exited_at_ms ?? phase.entered_at_ms + (phase.duration_ms ?? 0), toMs)
      if (!(end > phase.entered_at_ms)) continue
      // 阶段只在"没有周期覆盖"的部分计入（周期内活动已算作运行，不能重复计时）
      for (const residual of subtract(phase.entered_at_ms, end, mergedCycles)) {
        addOverlap(residual.from, residual.to, STOPPED_PHASES.has(phase.phase) ? 'stoppedMs' : 'unknownMs')
      }
    }
  }
  // 完成周期数：按**周期结束时间**归属桶（不切割周期），只有已闭合周期计入
  const cycles = await db.all<CycleRow>(
    `SELECT started_at_ms, ended_at_ms, total_ms, status FROM cycle_record
      WHERE equipment_id = ? AND ended_at_ms IS NOT NULL AND ended_at_ms >= ? AND ended_at_ms < ?`,
    [equipmentId, firstStart, toMs],
  )
  for (const cycle of cycles) {
    const bucket = byStart.get(bucketStartOf(Number(cycle.ended_at_ms)))
    if (!bucket) continue
    // `ok` = 正常完成；`incomplete` / `void` 等不计入完成周期（保持既有状态语义，不重定义）
    if (String(cycle.status ?? 'ok') === 'ok') bucket.completedCycles += 1
  }

  // 产量/质量：只认 business_fact 的可证明事实（无事实 → NULL 未知）
  // 事实在账本里：`kind` + `payload_json`（数量在 payload 中），只有**已确认**且未被取代的事实计入
  const facts = await db.all<{ kind: string; payload: unknown; at_ms: number }>(
    `SELECT kind, payload_json AS payload, effective_from_ms AS at_ms FROM business_fact
      WHERE equipment_id = ? AND kind IN ('production.count', 'production.quality')
        AND confirmed_at_ms IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM business_fact_supersession s WHERE s.fact_id = business_fact.fact_id
        )
        AND effective_from_ms >= ? AND effective_from_ms < ?`,
    [equipmentId, firstStart, toMs],
  )
  for (const fact of facts) {
    const bucket = byStart.get(bucketStartOf(Number(fact.at_ms)))
    if (!bucket) continue
    const payload = (typeof fact.payload === 'string' ? JSON.parse(fact.payload) : fact.payload) as {
      quantity?: number
      count?: number
    } | null
    const quantity = Number(payload?.quantity ?? payload?.count ?? 0)
    if (!Number.isFinite(quantity)) continue
    if (fact.kind === 'production.count') bucket.productionCount = (bucket.productionCount ?? 0) + quantity
    if (fact.kind === 'production.quality') bucket.productionGoodCount = (bucket.productionGoodCount ?? 0) + quantity
  }

  // 数据完整性：与已知缺口重叠的桶标记 gap（不伪造补齐）
  const gaps = await db.all<{ from_at_ms: number; to_at_ms: number }>(
    `SELECT from_at_ms, to_at_ms FROM data_gap WHERE equipment_id = ? AND from_at_ms < ? AND to_at_ms > ?`,
    [equipmentId, toMs, firstStart],
  )
  for (const gap of gaps) {
    for (let start = bucketStartOf(Number(gap.from_at_ms)); start < Number(gap.to_at_ms); start += STAT_BUCKET_MS) {
      const bucket = byStart.get(start)
      if (!bucket) continue
      bucket.integrity = 'gap'
    }
  }

  // 三量互斥且不超过"该桶已过去的时间"：超出部分优先从未知、再从停机扣除，绝不制造时长
  for (const bucket of buckets) {
    const elapsed = Math.max(0, Math.min(bucket.bucketStart + STAT_BUCKET_MS, now) - bucket.bucketStart)
    let excess = bucket.runningMs + bucket.stoppedMs + bucket.unknownMs - elapsed
    if (excess > 0) {
      const fromUnknown = Math.min(excess, bucket.unknownMs)
      bucket.unknownMs -= fromUnknown
      excess -= fromUnknown
    }
    if (excess > 0) {
      const fromStopped = Math.min(excess, bucket.stoppedMs)
      bucket.stoppedMs -= fromStopped
    }
  }
  return buckets
}

export async function upsertBuckets(db: SqlDatabase, buckets: StatBucketRow[], now: number, statVersion = 1): Promise<number> {
  let written = 0
  for (const bucket of buckets) {
    const result = await db.run(
      `INSERT INTO stat_bucket (equipment_id, bucket_start_ms, running_ms, stopped_ms, unknown_ms,
          completed_cycles, production_count, production_good_count, integrity, stat_version, updated_at_ms)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(equipment_id, bucket_start_ms) DO UPDATE SET
         running_ms = EXCLUDED.running_ms, stopped_ms = EXCLUDED.stopped_ms, unknown_ms = EXCLUDED.unknown_ms,
         completed_cycles = EXCLUDED.completed_cycles,
         production_count = EXCLUDED.production_count, production_good_count = EXCLUDED.production_good_count,
         integrity = EXCLUDED.integrity, stat_version = EXCLUDED.stat_version, updated_at_ms = EXCLUDED.updated_at_ms
       WHERE stat_bucket.running_ms IS DISTINCT FROM EXCLUDED.running_ms
          OR stat_bucket.stopped_ms IS DISTINCT FROM EXCLUDED.stopped_ms
          OR stat_bucket.unknown_ms IS DISTINCT FROM EXCLUDED.unknown_ms
          OR stat_bucket.completed_cycles IS DISTINCT FROM EXCLUDED.completed_cycles
          OR stat_bucket.production_count IS DISTINCT FROM EXCLUDED.production_count
          OR stat_bucket.production_good_count IS DISTINCT FROM EXCLUDED.production_good_count
          OR stat_bucket.integrity IS DISTINCT FROM EXCLUDED.integrity`,
      [
        bucket.equipmentId,
        bucket.bucketStart,
        bucket.runningMs,
        bucket.stoppedMs,
        bucket.unknownMs,
        bucket.completedCycles,
        bucket.productionCount,
        bucket.productionGoodCount,
        bucket.integrity,
        statVersion,
        now,
      ],
    )
    written += Number(result.changes ?? 0)
  }
  return written
}

export async function loadBuckets(
  db: SqlDatabase,
  equipmentId: string,
  fromMs: number,
  toMs: number,
): Promise<StatBucketRow[]> {
  const rows = await db.all<Record<string, unknown>>(
    `SELECT * FROM stat_bucket WHERE equipment_id = ? AND bucket_start_ms >= ? AND bucket_start_ms < ?
      ORDER BY bucket_start_ms`,
    [equipmentId, bucketStartOf(fromMs), bucketStartOf(toMs - 1) + STAT_BUCKET_MS],
  )
  return rows.map((row) => ({
    equipmentId: String(row.equipment_id),
    bucketStart: Number(row.bucket_start_ms),
    runningMs: Number(row.running_ms),
    stoppedMs: Number(row.stopped_ms),
    unknownMs: Number(row.unknown_ms),
    completedCycles: Number(row.completed_cycles),
    productionCount: row.production_count == null ? null : Number(row.production_count),
    productionGoodCount: row.production_good_count == null ? null : Number(row.production_good_count),
    integrity: String(row.integrity) as StatBucketRow['integrity'],
  }))
}
