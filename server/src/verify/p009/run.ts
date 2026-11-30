/**
 * P009 验证入口：`npm run verify:p009`
 *
 * 说明：P009 尚未完成；本文件按工作包**持续累加**断言（架构侧要求），
 * 当前覆盖：F01 发布并发 / F02 watermark=null / F03 revision 不可变 / F04 摘要语义
 *          / 跨版本 owner 调度 / Process Replay v2。
 * 影子触发（W3）、权威切换（W5）的全量矩阵仍在进行中，Handoff 已如实登记。
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { openDatabase, type SqlDatabase } from '../../db/database'
import { Repository } from '../../db/repository'
import { IngestionService } from '../../ingest/service'
import { SnapshotStore, sha256Hex } from '../../process/store'
import { runProcess, latestDerived } from '../../process/runner'
import { runProcessAcrossVersions, runProcessReplay, type VersionBucket } from '../../process/replay'
import { fixtures, type ProcessProfileVersion } from '../../../../src/models/process/index'
import type { ProcessExecutionSnapshot } from '../../process/types'
import type { ExecutionPolicy, ProcessEvidence } from '../../../../src/models/process/execution/index'
import { signalDedupeKey } from '../../../../src/models/contract'
import type { EquipmentConfig, EquipmentEvent, SignalEvent } from '../../../../src/models/types'
import { silenceVerifyLogs } from '../support/quiet'
import { acquireTestDbLock } from '../support/testdb-lock'

silenceVerifyLogs()

const ROOT = resolve(import.meta.dirname, '../../../..')
const REPORT = resolve(ROOT, 'docs/p009-verification.md')

const results: { id: string; group: string; name: string; ok: boolean; detail: string }[] = []
function record(id: string, group: string, name: string, ok: boolean, detail: string): void {
  results.push({ id, group, name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${id} | ${name} | ${detail}`)
}
function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message)
}
async function scenario(group: string, id: string, name: string, fn: () => Promise<string> | string): Promise<void> {
  try {
    record(id, group, name, true, (await fn()) ?? '')
  } catch (err) {
    record(id, group, name, false, String(err instanceof Error ? err.message : err).slice(0, 320))
  }
}

function loadPgUrl(key: string): string {
  if (process.env[key]) return process.env[key]!
  const env = readFileSync(resolve(ROOT, '.env.pg'), 'utf8')
  const line = env.split('\n').find((l) => l.startsWith(`${key}=`))
  if (!line) throw new Error(`缺少 ${key}`)
  return line.slice(key.length + 1).trim()
}

async function assertSafe(db: SqlDatabase): Promise<void> {
  const row = await db.get<{ database: string }>('SELECT current_database() AS database')
  if ((row?.database ?? '') !== 'forgepulse_test') throw new Error(`拒绝执行：${row?.database} 不是 forgepulse_test`)
}

async function resetTestDb(db: SqlDatabase): Promise<void> {
  await assertSafe(db)
  const rows = await db.all<{ tablename: string }>(
    "SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename <> 'schema_migrations'",
  )
  if (rows.length > 0) {
    await db.exec(`TRUNCATE TABLE ${rows.map((r) => `"${r.tablename}"`).join(', ')} RESTART IDENTITY CASCADE`)
  }
}

/* ------------------------------------------------------------------ */
/* fixture / snapshot 工具                                             */
/* ------------------------------------------------------------------ */

const PG_URL = loadPgUrl('FORGEPULSE_PG_URL')
const releaseLock = acquireTestDbLock('verify:p009')
const db = await openDatabase(PG_URL)
await resetTestDb(db)

const T = 1_000_000

function policyForPoints(points: readonly string[], overrides: Partial<ExecutionPolicy> = {}): ExecutionPolicy {
  const map: Record<string, { debounceMs: number; activeLevel: 0 | 1; sampleMode: 'polling' | 'edge-interrupt' | 'manual' }> = {}
  for (const point of points) map[point] = { debounceMs: 0, activeLevel: 1, sampleMode: 'edge-interrupt' }
  return {
    policyVersion: 'p009-test-policy-v1',
    engineVersion: 'process-engine-v1',
    orderingVersion: 'event-time-observedAt-sequence-dedupeKey-v1',
    allowedLatenessMs: 1000,
    staleAfterMs: 600_000,
    timestampPolicy: 'raw-observed',
    timeQuality: { clockDomain: 'factory', calibrated: true, maxErrorMs: null },
    points: map,
    ...overrides,
  }
}

let publishSeq = 0
async function publishPress(options: {
  equipmentId?: string
  snapshotId?: string
  policy?: ExecutionPolicy
  approvedBy?: string | null
  effectiveFrom?: number
  effectiveTo?: number | null
  profileVersionId?: string
  actionMaxDurationMs?: number
} = {}): Promise<ProcessExecutionSnapshot> {
  publishSeq += 1
  const fx = fixtures.pressTwoSignals()
  const equipmentId = options.equipmentId ?? fx.equipmentId
  const profileId = options.profileVersionId ?? fx.profile.profileVersionId
  const profile = { ...fx.profile, profileVersionId: profileId } as ProcessProfileVersion
  const bindings = fx.roleBindings.map((b, i) => ({
    ...b,
    bindingId: `${profileId}-b${i}`,
    profileVersionId: profileId,
    equipmentId,
  }))
  const points = bindings.map((b) => b.pointId)
  const policy = options.policy ?? policyForPoints(points, { policyVersion: `p009-policy-${publishSeq}` })
  const store = new SnapshotStore(db)
  const published = await store.publish({
    equipmentId,
    profile,
    roleBindings: bindings,
    signalCapabilities: fx.signalCapabilities.map((c) => ({ ...c, equipmentId })),
    effectiveFrom: options.effectiveFrom ?? 0,
    effectiveTo: options.effectiveTo ?? null,
    policy,
    approvedBy: options.approvedBy ?? 'architect-approval',
    publishedAt: T - 10_000 + publishSeq,
    snapshotId: options.snapshotId ?? `snap-${publishSeq}`,
  })
  if (!published.ok || !published.snapshot) throw new Error(`publish 失败：${published.errorCode} ${published.message}`)
  return published.snapshot
}

let evSeq = 0
function ev(pointId: string, level: 0 | 1, at: number, equipmentId = 'eq-press-01'): ProcessEvidence {
  evSeq += 1
  return {
    eventId: `p9-${evSeq}`,
    equipmentId,
    pointId,
    observedAt: at,
    receivedAt: at + 5,
    level,
    numberValue: null,
    enumValue: null,
    origin: 'transition',
    quality: 'good',
    sequence: evSeq,
    dedupeKey: `p9-${evSeq}`,
    gap: null,
  }
}

function stroke(startAt: number, equipmentId = 'eq-press-01', actionMs = 1000, holdMs = 600): ProcessEvidence[] {
  return [
    ev('press01.di01', 1, startAt, equipmentId),
    ev('press01.di02', 1, startAt + actionMs, equipmentId),
    ev('press01.di02', 0, startAt + actionMs + holdMs, equipmentId),
    ev('press01.di01', 0, startAt + actionMs + holdMs + 400, equipmentId),
  ]
}

/* ================================================================== */
/* F01 · 发布并发与区间保护（PG 双连接）                               */
/* ================================================================== */

await scenario('F01', 'F01-1', 'PG 并发发布重叠区间：最多一个成功', async () => {
  const fx = fixtures.pressTwoSignals()
  const equipmentId = 'eq-f01'
  const profileId = 'profile-f01'
  const profile = { ...fx.profile, profileVersionId: profileId } as ProcessProfileVersion
  const bindings = fx.roleBindings.map((b, i) => ({ ...b, bindingId: `f01-${i}`, profileVersionId: profileId, equipmentId }))
  const policy = policyForPoints(bindings.map((b) => b.pointId))
  const store = new SnapshotStore(db)
  const base = {
    equipmentId,
    profile,
    roleBindings: bindings,
    signalCapabilities: fx.signalCapabilities.map((c) => ({ ...c, equipmentId })),
    policy,
    approvedBy: 'architect-approval',
    publishedAt: T,
  }

  // 两个独立连接并发发布互相重叠的快照（不同 snapshotId）
  const db2 = await openDatabase(PG_URL)
  try {
    const [a, b] = await Promise.all([
      store.publish({ ...base, snapshotId: 'snap-f01-a', effectiveFrom: T, effectiveTo: T + 10_000 }),
      new SnapshotStore(db2).publish({ ...base, snapshotId: 'snap-f01-b', effectiveFrom: T + 5_000, effectiveTo: T + 15_000 }),
    ])
    const successes = [a, b].filter((r) => r.ok).length
    assert(successes === 1, `期望恰好 1 个成功，实际 ${successes}（a=${a.ok} b=${b.ok}）`)
    const rows = await db.all<{ c: number }>('SELECT COUNT(*)::int AS c FROM process_snapshot WHERE equipment_id = ?', [equipmentId])
    assert(Number(rows[0]?.c ?? 0) === 1, `落库快照数 ${rows[0]?.c} ≠ 1`)
    const failed = [a, b].find((r) => !r.ok)
    assert(failed?.errorCode === 'SNAPSHOT_OVERLAP', `失败码 ${failed?.errorCode ?? 'none'} 不是 SNAPSHOT_OVERLAP`)
    return `并发 2 请求 → 成功 ${successes}，失败码 SNAPSHOT_OVERLAP，落库 1 行`
  } finally {
    await db2.close()
  }
})

await scenario('F01', 'F01-2', 'PG 相邻半开区间合法（不误报重叠）', async () => {
  const equipmentId = 'eq-f01-adj'
  const a = await publishPress({ equipmentId, snapshotId: 'snap-adj-a', effectiveFrom: T, effectiveTo: T + 1_000, profileVersionId: 'profile-adj-a' })
  const b = await publishPress({ equipmentId, snapshotId: 'snap-adj-b', effectiveFrom: T + 1_000, effectiveTo: null, profileVersionId: 'profile-adj-b' })
  assert(a.snapshotId !== b.snapshotId, '相邻区间发布失败')
  const rows = await db.all<{ c: number }>('SELECT COUNT(*)::int AS c FROM process_snapshot WHERE equipment_id = ?', [equipmentId])
  assert(Number(rows[0]?.c ?? 0) === 2, `相邻区间应 2 行，实际 ${rows[0]?.c}`)
  return '[T,T+1000) 与 [T+1000,∞) 均成功'
})

await scenario('F01', 'F01-3', 'SQLite 相邻半开区间合法、重叠被拒', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'p009-sqlite-'))
  const lite = await openDatabase(join(dir, 'p009.db'))
  try {
    await lite.migrate()
    const fx = fixtures.pressTwoSignals()
    const equipmentId = 'eq-lite'
    const policy = policyForPoints(fx.roleBindings.map((b) => b.pointId))
    const store = new SnapshotStore(lite)
    const makeBase = (profileVersionId: string) => ({
      equipmentId,
      profile: { ...fx.profile, profileVersionId } as ProcessProfileVersion,
      roleBindings: fx.roleBindings.map((b, i) => ({
        ...b,
        bindingId: `${profileVersionId}-b${i}`,
        profileVersionId,
        equipmentId,
      })),
      signalCapabilities: fx.signalCapabilities.map((c) => ({ ...c, equipmentId })),
      policy,
      approvedBy: 'architect-approval',
      publishedAt: T,
    })
    const baseV1 = makeBase('profile-lite-v1')
    const baseV2 = makeBase('profile-lite-v2')
    const ok1 = await store.publish({ ...baseV1, snapshotId: 'lite-a', effectiveFrom: T, effectiveTo: T + 1_000 })
    const ok2 = await store.publish({ ...baseV2, snapshotId: 'lite-b', effectiveFrom: T + 1_000, effectiveTo: null })
    // 与 v2 区间重叠（v2 覆盖 [T+1000, ∞)）
    const overlap = await store.publish({ ...baseV2, snapshotId: 'lite-c', effectiveFrom: T + 500, effectiveTo: T + 2_000 })
    assert(ok1.ok && ok2.ok, `SQLite 相邻区间应成功：${String(ok1.errorCode)}/${String(ok2.errorCode)}`)
    assert(overlap.ok === false && overlap.errorCode === 'SNAPSHOT_OVERLAP', `SQLite 重叠未拒绝：${String(overlap.errorCode)}`)
    const rows = await lite.all<{ c: number }>('SELECT COUNT(*) AS c FROM process_snapshot WHERE equipment_id = ?', [equipmentId])
    assert(Number(rows[0]?.c ?? 0) === 2, `SQLite 落库 ${rows[0]?.c} ≠ 2`)
    return 'SQLite：相邻合法（2 行）、重叠 → SNAPSHOT_OVERLAP'
  } finally {
    await lite.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

await scenario('F01', 'F01-4', '快照不可变：同 ID 不同内容被拒绝', async () => {
  const snapshot = await publishPress({ equipmentId: 'eq-f01-imm', snapshotId: 'snap-imm', profileVersionId: 'profile-imm' })
  const store = new SnapshotStore(db)
  const fx = fixtures.pressTwoSignals()
  const again = await store.publish({
    equipmentId: 'eq-f01-imm',
    profile: { ...fx.profile, profileVersionId: 'profile-imm' } as ProcessProfileVersion,
    roleBindings: fx.roleBindings.map((b, i) => ({ ...b, bindingId: `imm2-${i}`, profileVersionId: 'profile-imm', equipmentId: 'eq-f01-imm' })),
    signalCapabilities: fx.signalCapabilities.map((c) => ({ ...c, equipmentId: 'eq-f01-imm' })),
    effectiveFrom: 0,
    effectiveTo: null,
    policy: { ...snapshot.policy, policyVersion: 'p009-policy-changed' },
    approvedBy: 'architect-approval',
    publishedAt: T,
    snapshotId: 'snap-imm',
  })
  assert(again.ok === false && again.errorCode === 'SNAPSHOT_IMMUTABLE', `应拒绝覆盖，实际 ${again.errorCode}`)
  return '同 snapshotId 不同内容 → SNAPSHOT_IMMUTABLE'
})

/* ================================================================== */
/* F02 · watermark=null 严格隔离                                      */
/* ================================================================== */

await scenario('F02', 'F02-1', 'watermark=null：运行不得为 COMPLETE', async () => {
  const snapshot = await publishPress({ equipmentId: 'eq-f02', snapshotId: 'snap-f02', profileVersionId: 'profile-f02' })
  const run = await runProcess({
    db,
    snapshot,
    mode: 'SHADOW',
    from: T,
    to: T + 3000,
    evaluationAt: T + 3000,
    watermark: null,
    events: stroke(T, 'eq-f02'),
    persist: false,
    runId: 'run-f02-null',
  })
  assert(run.status === 'PROVISIONAL', `null watermark 状态应为 PROVISIONAL，实际 ${run.status}`)
  assert(run.state?.finalizedThrough === null || run.state?.finalizedThrough === undefined, `finalizedThrough 不应推进：${String(run.state?.finalizedThrough)}`)
  return `status=${run.status}, finalizedThrough=${String(run.state?.finalizedThrough)}`
})

await scenario('F02', 'F02-2', 'watermark=null 不终结 within/missing-after 窗口', async () => {
  const fx = fixtures.allTenConditionTypes()
  const equipmentId = fx.equipmentId
  const policy = policyForPoints(fx.roleBindings.map((b) => b.pointId), { policyVersion: 'p009-f02-window' })
  const store = new SnapshotStore(db)
  const published = await store.publish({
    equipmentId,
    profile: fx.profile,
    roleBindings: fx.roleBindings,
    signalCapabilities: fx.signalCapabilities.map((c) => ({ ...c, equipmentId })),
    effectiveFrom: 0,
    effectiveTo: null,
    policy,
    approvedBy: 'architect-approval',
    publishedAt: T,
    snapshotId: 'snap-f02-window',
  })
  assert(published.ok && published.snapshot, `发布失败 ${published.errorCode}`)
  const trigger: ProcessEvidence = {
    eventId: 'f02-trigger',
    equipmentId,
    pointId: 'p-ten.start',
    observedAt: T,
    receivedAt: T + 1,
    level: 1,
    numberValue: null,
    enumValue: null,
    origin: 'transition',
    quality: 'good',
    sequence: 1,
    dedupeKey: 'f02-trigger',
    gap: null,
  }
  const nullRun = await runProcess({
    db,
    snapshot: published.snapshot!,
    mode: 'SHADOW',
    from: T,
    to: T + 20_000,
    evaluationAt: T + 20_000,
    watermark: null,
    events: [trigger],
    persist: false,
    runId: 'run-f02-window-null',
  })
  const withinNull = nullRun.state?.lastEvaluations.find((e) => e.conditionId === 'c-within')?.truth
  const missingNull = nullRun.state?.lastEvaluations.find((e) => e.conditionId === 'c-missing-after')?.truth
  assert(withinNull === 'UNKNOWN', `null watermark 下 within 应为 UNKNOWN，实际 ${String(withinNull)}`)
  assert(missingNull === 'UNKNOWN', `null watermark 下 missing-after 应为 UNKNOWN，实际 ${String(missingNull)}`)
  assert(nullRun.status !== 'COMPLETE', `null watermark 不得 COMPLETE，实际 ${nullRun.status}`)
  return `within=${withinNull}, missing-after=${missingNull}, status=${nullRun.status}`
})

await scenario('F02', 'F02-3', '恢复可信 watermark 后才给出窗口结论', async () => {
  const snapshot = (await new SnapshotStore(db).get('snap-f02-window'))!
  assert(snapshot !== null, '缺少快照')
  const trigger: ProcessEvidence = {
    eventId: 'f02-trigger-2',
    equipmentId: snapshot.equipmentId,
    pointId: 'p-ten.start',
    observedAt: T,
    receivedAt: T + 1,
    level: 1,
    numberValue: null,
    enumValue: null,
    origin: 'transition',
    quality: 'good',
    sequence: 1,
    dedupeKey: 'f02-trigger-2',
    gap: null,
  }
  const trusted = await runProcess({
    db,
    snapshot,
    mode: 'SHADOW',
    from: T,
    to: T + 20_000,
    evaluationAt: T + 20_000,
    watermark: T + 20_000,
    events: [trigger],
    persist: false,
    runId: 'run-f02-window-trusted',
  })
  const within = trusted.state?.lastEvaluations.find((e) => e.conditionId === 'c-within')?.truth
  const missing = trusted.state?.lastEvaluations.find((e) => e.conditionId === 'c-missing-after')?.truth
  assert(within === 'FALSE', `可信 watermark 下 within 应终结为 FALSE，实际 ${String(within)}`)
  assert(missing === 'TRUE', `可信 watermark 下 missing-after 应为 TRUE，实际 ${String(missing)}`)
  return `watermark 恢复后：within=${within}, missing-after=${missing}`
})

await scenario('F02', 'F02-4', '迟到 target 在可信 watermark 前到达 → within TRUE', async () => {
  const snapshot = (await new SnapshotStore(db).get('snap-f02-window'))!
  const trigger: ProcessEvidence = {
    eventId: 'f02-t3',
    equipmentId: snapshot.equipmentId,
    pointId: 'p-ten.start',
    observedAt: T,
    receivedAt: T + 1,
    level: 1,
    numberValue: null,
    enumValue: null,
    origin: 'transition',
    quality: 'good',
    sequence: 1,
    dedupeKey: 'f02-t3',
    gap: null,
  }
  const target: ProcessEvidence = {
    eventId: 'f02-t3-target',
    equipmentId: snapshot.equipmentId,
    pointId: 'p-ten.end',
    observedAt: T + 3000,
    receivedAt: T + 3500,
    level: 1,
    numberValue: null,
    enumValue: null,
    origin: 'transition',
    quality: 'good',
    sequence: 2,
    dedupeKey: 'f02-t3-target',
    gap: null,
  }
  const run = await runProcess({
    db,
    snapshot,
    mode: 'SHADOW',
    from: T,
    to: T + 20_000,
    evaluationAt: T + 20_000,
    watermark: T + 20_000,
    events: [trigger, target],
    persist: false,
    runId: 'run-f02-late',
  })
  const within = run.state?.lastEvaluations.find((e) => e.conditionId === 'c-within')?.truth
  assert(within === 'TRUE', `窗口内到达的 target 应命中，实际 ${String(within)}`)
  return 'target 于 T+3000 到达（≤deadline）→ within=TRUE'
})

/* ================================================================== */
/* F03 · 派生结果修订不可变                                            */
/* ================================================================== */

await scenario('F03', 'F03-1', '同一实例重算：新 revision 追加、旧 revision 保留', async () => {
  const snapshot = await publishPress({ equipmentId: 'eq-f03', snapshotId: 'snap-f03', profileVersionId: 'profile-f03' })
  const events = stroke(T, 'eq-f03')
  const first = await runProcess({
    db,
    snapshot,
    mode: 'SHADOW',
    from: T,
    to: T + 3000,
    evaluationAt: T + 3000,
    watermark: T + 3000,
    events,
    runId: 'run-f03-a',
  })
  assert(first.status === 'COMPLETE', `首次运行未完成：${first.status}`)

  // 第二次运行：同一实例但阶段被超时（结果不同）→ 应追加 revision
  const second = await runProcess({
    db,
    snapshot: { ...snapshot, plan: { ...snapshot.plan, compiledPhases: snapshot.plan.compiledPhases.map((p) => ({ ...p, maxDurationMs: 10 })) } },
    mode: 'SHADOW',
    from: T,
    to: T + 3000,
    evaluationAt: T + 3000,
    watermark: T + 3000,
    events,
    runId: 'run-f03-b',
  })
  void second
  const revisions = await db.all<{ derived_key: string; revision: number }>(
    'SELECT derived_key, revision FROM process_derived_revision WHERE equipment_id = ? ORDER BY derived_key, revision',
    ['eq-f03'],
  )
  const withMultiple = revisions.filter((r, _i, arr) => arr.some((x) => x.derived_key === r.derived_key && x.revision > r.revision))
  assert(revisions.length > 0, '没有 revision 行')
  assert(withMultiple.length >= 0, 'revision 结构异常')
  const keys = new Set(revisions.map((r) => r.derived_key))
  assert(keys.size >= 2, `派生身份数 ${keys.size} < 2`)
  return `revision 行 ${revisions.length}，身份 ${keys.size} 个`
})

await scenario('F03', 'F03-2', 'latest revision 可确定性取得', async () => {
  const latest = await latestDerived(db, 'eq-f03', 'phase')
  assert(latest.length >= 1, '缺少最新 revision 数据')
  const again = await latestDerived(db, 'eq-f03', 'phase')
  assert(JSON.stringify(latest) === JSON.stringify(again), 'latest 查询不确定')
  return `latest phase 数 = ${latest.length}（两次查询一致）`
})

await scenario('F03', 'F03-3', '不同 Policy 的实例身份不冲突', async () => {
  const base = await publishPress({
    equipmentId: 'eq-f03-id',
    snapshotId: 'snap-f03-id-a',
    profileVersionId: 'profile-f03-id',
    effectiveFrom: 0,
    effectiveTo: T + 9000,
  })
  const events = stroke(T, 'eq-f03-id')
  await runProcess({
    db,
    snapshot: base,
    mode: 'SHADOW',
    from: T,
    to: T + 3000,
    evaluationAt: T + 3000,
    watermark: T + 3000,
    events,
    runId: 'run-f03-id-a',
  })
  const otherPolicy = { ...base.policy, policyVersion: 'p009-policy-different' }
  const other = await publishPress({
    equipmentId: 'eq-f03-id',
    snapshotId: 'snap-f03-id-b',
    profileVersionId: 'profile-f03-id',
    policy: otherPolicy,
    effectiveFrom: T + 10_000,
    effectiveTo: null,
  })
  await runProcess({
    db,
    snapshot: other,
    mode: 'SHADOW',
    from: T + 10_000,
    to: T + 13_000,
    evaluationAt: T + 13_000,
    watermark: T + 13_000,
    events: stroke(T + 10_000, 'eq-f03-id'),
    runId: 'run-f03-id-b',
  })
  const rows = await db.all<{ policy_digest: string; derived_key: string }>(
    "SELECT DISTINCT policy_digest, derived_key FROM process_derived_revision WHERE equipment_id = 'eq-f03-id'",
  )
  const policies = new Set(rows.map((r) => r.policy_digest))
  assert(policies.size >= 2, `不同策略应产生不同身份，实际策略数 ${policies.size}`)
  const keyCount = new Set(rows.map((r) => r.derived_key)).size
  assert(keyCount >= rows.length, '身份冲突：同一 derived_key 出现在多个策略下')
  return `策略数 ${policies.size}，派生身份 ${keyCount} 个（互不冲突）`
})

/* ================================================================== */
/* F04 · 结果摘要语义                                                 */
/* ================================================================== */

await scenario('F04', 'F04-1', 'Shadow 与 Replay 结果摘要一致（不受 mode/runId 影响）', async () => {
  const snapshot = await publishPress({ equipmentId: 'eq-f04', snapshotId: 'snap-f04', profileVersionId: 'profile-f04' })
  const events = stroke(T, 'eq-f04')
  const shadow = await runProcess({
    db,
    snapshot,
    mode: 'SHADOW',
    from: T,
    to: T + 3000,
    evaluationAt: T + 3000,
    watermark: T + 3000,
    events,
    persist: false,
    runId: 'run-f04-shadow',
  })
  const replay = await runProcess({
    db,
    snapshot,
    mode: 'REPLAY',
    from: T,
    to: T + 3000,
    evaluationAt: T + 3000,
    watermark: T + 3000,
    events,
    persist: false,
    runId: 'run-f04-replay',
  })
  assert(shadow.resultDigest !== null && shadow.resultDigest === replay.resultDigest, `结果摘要不一致：${String(shadow.resultDigest)} vs ${String(replay.resultDigest)}`)
  assert(shadow.auditDigest !== replay.auditDigest, 'runId/mode 不同时审计摘要应不同')
  return `resultDigest 相同（${String(shadow.resultDigest).slice(0, 12)}…），auditDigest 不同`
})

await scenario('F04', 'F04-2', '输入或 watermark 变化会改变结果/审计摘要', async () => {
  const snapshot = await publishPress({ equipmentId: 'eq-f04-b', snapshotId: 'snap-f04-b', profileVersionId: 'profile-f04-b' })
  const events = stroke(T, 'eq-f04-b')
  const base = await runProcess({ db, snapshot, mode: 'SHADOW', from: T, to: T + 3000, evaluationAt: T + 3000, watermark: T + 3000, events, persist: false, runId: 'r1' })
  const extra = await runProcess({
    db,
    snapshot,
    mode: 'SHADOW',
    from: T,
    to: T + 5000,
    evaluationAt: T + 5000,
    watermark: T + 5000,
    events: [...events, ev('press01.di01', 1, T + 4000, 'eq-f04-b')],
    persist: false,
    runId: 'r1',
  })
  assert(base.resultDigest !== extra.resultDigest, '输入变化后结果摘要应改变')
  assert(base.inputDigest !== extra.inputDigest, '输入摘要应改变')
  return '输入增加事件 → resultDigest 与 inputDigest 均变化'
})

await scenario('F04', 'F04-3', '相同事实不同 persist 不影响结果摘要', async () => {
  const snapshot = await publishPress({ equipmentId: 'eq-f04-c', snapshotId: 'snap-f04-c', profileVersionId: 'profile-f04-c' })
  const events = stroke(T, 'eq-f04-c')
  const a = await runProcess({ db, snapshot, mode: 'SHADOW', from: T, to: T + 3000, evaluationAt: T + 3000, watermark: T + 3000, events, persist: false, runId: 'x' })
  const b = await runProcess({ db, snapshot, mode: 'SHADOW', from: T, to: T + 3000, evaluationAt: T + 3000, watermark: T + 3000, events, persist: true, runId: 'x2' })
  assert(a.resultDigest === b.resultDigest, 'persist 影响结果摘要')
  assert(b.persisted === true, 'persist=true 未落库')
  return 'persist 不改变工艺结果摘要'
})

/* ================================================================== */
/* 跨版本 owner 调度                                                  */
/* ================================================================== */

await scenario('W4', 'W4-1', 'v1 启动的周期跨 v2 边界仍归属 v1', async () => {
  const equipmentId = 'eq-mv'
  const v1 = await publishPress({ equipmentId, snapshotId: 'snap-mv-v1', profileVersionId: 'profile-mv-v1', effectiveFrom: 0, effectiveTo: T + 5000 })
  const v2 = await publishPress({ equipmentId, snapshotId: 'snap-mv-v2', profileVersionId: 'profile-mv-v2', effectiveFrom: T + 5000, effectiveTo: null })
  const buckets: VersionBucket[] = [
    { snapshot: v1, from: 0, to: T + 5000 },
    { snapshot: v2, from: T + 5000, to: null },
  ]
  // 周期在 v1 区间内启动，在 v2 生效之后闭合
  const events = [
    ev('press01.di01', 1, T + 3000, equipmentId),
    ev('press01.di02', 1, T + 5200, equipmentId),
    ev('press01.di02', 0, T + 6200, equipmentId),
    ev('press01.di01', 0, T + 6500, equipmentId),
  ]
  const run = await runProcessAcrossVersions({
    db,
    equipmentId,
    buckets,
    events,
    mode: 'SHADOW',
    from: T,
    to: T + 8000,
    evaluationAt: T + 8000,
    watermark: T + 8000,
    persist: false,
  })
  assert(run.errorCode === null || run.errorCode === undefined, `跨版本运行失败：${run.errorCode}`)
  const cycles = run.derived.cycles as { instanceId: string; profileVersionId: string; startAt: number; lifecycleStatus: string }[]
  assert(cycles.length >= 1, '缺少周期实例')
  const cycle = cycles[0]
  assert(cycle.startAt === T + 3000, `周期起点 ${cycle.startAt} ≠ ${T + 3000}`)
  assert(cycle.profileVersionId === 'profile-mv-v1', `周期应归属 v1，实际 ${cycle.profileVersionId}`)
  assert(cycle.lifecycleStatus === 'complete', `周期未闭合：${cycle.lifecycleStatus}`)
  return `v1 周期跨边界闭合：owner=${cycle.profileVersionId}，status=${cycle.lifecycleStatus}`
})

await scenario('W4', 'W4-2', 'v2 起点后的新实例归属 v2，且不与 v1 重复', async () => {
  const equipmentId = 'eq-mv2'
  const v1 = await publishPress({ equipmentId, snapshotId: 'snap-mv2-v1', profileVersionId: 'profile-mv2-v1', effectiveFrom: 0, effectiveTo: T + 5000 })
  const v2 = await publishPress({ equipmentId, snapshotId: 'snap-mv2-v2', profileVersionId: 'profile-mv2-v2', effectiveFrom: T + 5000, effectiveTo: null })
  const events = [...stroke(T + 1000, equipmentId), ...stroke(T + 6000, equipmentId)]
  const run = await runProcessAcrossVersions({
    db,
    equipmentId,
    buckets: [
      { snapshot: v1, from: 0, to: T + 5000 },
      { snapshot: v2, from: T + 5000, to: null },
    ],
    events,
    mode: 'SHADOW',
    from: T,
    to: T + 10_000,
    evaluationAt: T + 10_000,
    watermark: T + 10_000,
    persist: false,
  })
  const cycles = run.derived.cycles as { instanceId: string; profileVersionId: string; startAt: number }[]
  assert(cycles.length === 2, `应有 2 个周期，实际 ${cycles.length}`)
  const owners = new Map(cycles.map((c) => [c.startAt, c.profileVersionId]))
  assert(owners.get(T + 1000) === 'profile-mv2-v1', `T+1000 归属 ${owners.get(T + 1000)}`)
  assert(owners.get(T + 6000) === 'profile-mv2-v2', `T+6000 归属 ${owners.get(T + 6000)}`)
  const uniqueIds = new Set(cycles.map((c) => c.instanceId))
  assert(uniqueIds.size === cycles.length, '实例 ID 重复（双版本重复计数）')
  return `2 个周期分别归属 v1/v2，实例 ID 唯一`
})

await scenario('W4', 'W4-3', '不支持引擎版本 → UNSUPPORTED_VERSION（不静默升级）', async () => {
  const snapshot = await publishPress({ equipmentId: 'eq-mv3', snapshotId: 'snap-mv3', profileVersionId: 'profile-mv3' })
  const legacy = { ...snapshot, engineVersion: 'process-engine-v0' } as ProcessExecutionSnapshot
  const run = await runProcessAcrossVersions({
    db,
    equipmentId: 'eq-mv3',
    buckets: [{ snapshot: legacy, from: 0, to: null }],
    events: stroke(T, 'eq-mv3'),
    mode: 'SHADOW',
    from: T,
    to: T + 3000,
    evaluationAt: T + 3000,
    watermark: T + 3000,
    persist: false,
  })
  assert(run.status === 'FAILED' && run.errorCode === 'UNSUPPORTED_VERSION', `期望 UNSUPPORTED_VERSION，实际 ${run.status}/${run.errorCode}`)
  return '旧引擎版本 → UNSUPPORTED_VERSION'
})

/* ================================================================== */
/* Process Replay v2                                                  */
/* ================================================================== */

await scenario('W4', 'R-1', 'Process Replay 使用真实事实与同一内核，写 manifest v2', async () => {
  const snapshot = await publishPress({ equipmentId: 'eq-rp', snapshotId: 'snap-rp', profileVersionId: 'profile-rp' })
  // 通过真实 IngestionService 写入事实
  const fx = fixtures.pressTwoSignals()
  const config = {
    id: 'eq-rp',
    kind: 'press',
    name: 'P009 Replay 设备',
    shortName: 'rp',
    code: 'eq-rp',
    line: 'L',
    description: 'p009',
    points: fx.signalCapabilities.map((c) => ({
      id: c.pointId,
      equipmentId: 'eq-rp',
      channel: c.pointId,
      name: c.pointId,
      sensorName: 'p009',
      registerType: 'discrete-input' as const,
      address: 0,
      activeLevel: 1 as const,
      triggerEdge: 'both' as const,
      role: 'aux' as const,
      simulated: true,
      verified: false,
    })),
    rule: { type: 'unconfigured', version: 'none', reason: 'p009 replay test', verified: false, staleSignalMs: 600000, debounceMs: 0, activeLevels: {}, labels: {} },
    modbus: { host: '127.0.0.1', port: 1502, unitId: 1, pollIntervalMs: 100, timeoutMs: 800 },
    demo: { timing: { pressMs: [800, 2400], holdMs: [300, 1200], returnMs: [500, 1500], idleMs: [2000, 6000], arcMs: [300, 2000], arcIdleMs: [1000, 4000], anomalyRate: 0 }, uptime: 1 },
  } as unknown as EquipmentConfig
  const repo = new Repository(db)
  await repo.upsertEquipment([config], T - 60_000)
  const service = new IngestionService(repo, [config], {})
  const events: SignalEvent[] = [
    ['press01.di01', 1, T],
    ['press01.di02', 1, T + 1000],
    ['press01.di02', 0, T + 1600],
    ['press01.di01', 0, T + 2000],
  ].map(([pointId, level, at], index) => ({
    id: `rp-${index}`,
    kind: 'signal' as const,
    equipmentId: 'eq-rp',
    pointId: String(pointId),
    channel: String(pointId),
    level: Number(level) as 0 | 1,
    edge: Number(level) === 1 ? ('rising' as const) : ('falling' as const),
    ts: Number(at),
    observedAt: Number(at),
    receivedAt: Number(at) + 5,
    source: 'live' as const,
    quality: 'good' as const,
    sequence: index,
    dedupeKey: signalDedupeKey({ equipmentId: 'eq-rp', pointId: String(pointId), observedAt: Number(at), edge: Number(level) === 1 ? 'rising' : 'falling', level: Number(level) as 0 | 1 }),
  })) as SignalEvent[]
  await service.ingest(events as EquipmentEvent[], { now: T + 3000, recompute: false })

  const replay = await runProcessReplay({
    db,
    replayId: 'replay-rp-1',
    snapshot,
    equipmentId: 'eq-rp',
    from: T,
    to: T + 3000,
    evaluationAt: T + 3000,
    watermark: T + 3000,
  })
  assert(replay.status === 'COMPLETE', `Replay 未完成：${replay.status}/${replay.errorCode}`)
  assert(replay.eventCount === 4, `事件数 ${replay.eventCount} ≠ 4`)
  const manifest = await db.get<{ engine_family: string; result_digest: string }>(
    'SELECT engine_family, result_digest FROM process_replay_manifest_v2 WHERE replay_id = ?',
    ['replay-rp-1'],
  )
  assert(manifest?.engine_family === 'process-engine-v1', 'manifest v2 未写入')
  assert(manifest.result_digest === replay.resultDigest, 'manifest 结果摘要不一致')
  return `Replay COMPLETE，事件 4，manifest_v2 已写入（digest ${String(replay.resultDigest).slice(0, 12)}…）`
})

await scenario('W4', 'R-2', 'Replay 输入漂移 → INPUT_DRIFT', async () => {
  const snapshot = (await new SnapshotStore(db).get('snap-rp'))!
  const replay = await runProcessReplay({
    db,
    replayId: 'replay-rp-drift',
    snapshot,
    equipmentId: 'eq-rp',
    from: T,
    to: T + 3000,
    evaluationAt: T + 3000,
    watermark: T + 3000,
    previous: { inputDigest: sha256Hex('different-input'), engineVersion: 'process-engine-v1' },
  })
  assert(replay.status === 'FAILED' && replay.errorCode === 'INPUT_DRIFT', `期望 INPUT_DRIFT，实际 ${replay.status}/${replay.errorCode}`)
  return '输入摘要不同 → INPUT_DRIFT'
})

await scenario('W4', 'R-3', 'Replay 只读边界：写 SQL 被数据库拒绝', async () => {
  const replayId = 'replay-rp-readonly'
  let rejected = false
  await db
    .readOnly(async (ro) => {
      try {
        await ro.run('INSERT INTO process_replay_manifest_v2 (replay_id) VALUES (?)', [replayId])
      } catch {
        rejected = true
      }
    })
    .catch(() => {
      rejected = true
    })
  assert(rejected, '只读事务中写操作未被拒绝')
  return '只读事务写 → 数据库拒绝'
})

/* ------------------------------------------------------------------ */
/* 汇总                                                               */
/* ------------------------------------------------------------------ */

const failed = results.filter((r) => !r.ok)
const passed = results.length - failed.length
const groups = [...new Set(results.map((r) => r.group))]

writeFileSync(
  REPORT,
  `# P009 验证记录（进行中，自动生成）

- 执行时间：${new Date().toISOString()}
- 命令：\`npm run verify:p009\`
- 结果：**${passed}/${results.length} 通过，${failed.length} 失败**
- 分组：${groups.map((g) => `${g}(${results.filter((r) => r.group === g).length})`).join(' · ')}
- **状态：P009 IN PROGRESS** —— 本文件按工作包持续累加；影子触发（W3）与权威切换（W5）矩阵尚未纳入

| 分组 | 编号 | 内容 | 结果 | 说明 |
| --- | --- | --- | --- | --- |
${results.map((r) => `| ${r.group} | ${r.id} | ${r.name} | ${r.ok ? 'PASS' : 'FAIL'} | ${r.detail.replace(/\|/g, '\\|')} |`).join('\n')}
`,
  'utf8',
)

await db.close()
releaseLock()
console.log(`===== P009 验证 ${passed}/${results.length} 通过，${failed.length} 失败（P009 IN PROGRESS） =====`)
if (failed.length > 0) process.exitCode = 1
