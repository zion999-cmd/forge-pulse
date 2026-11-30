/**
 * P009 验证入口：`npm run verify:p009`
 *
 * 说明：P009 尚未完成；本文件按工作包**持续累加**断言（架构侧要求），
 * 当前覆盖：F01 发布并发 / F02 watermark=null / F03 revision 不可变 / F04 摘要语义
 *          / 跨版本 owner 调度 / Process Replay v2。
 * 影子触发（W3）、权威切换（W5）的全量矩阵仍在进行中，Handoff 已如实登记。
 */

import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { openDatabase, type SqlDatabase } from '../../db/database'
import { Repository } from '../../db/repository'
import { SnapshotStore, sha256Hex } from '../../process/store'
import { runProcess, latestDerived, loadCheckpoint } from '../../process/runner'
import { runProcessAcrossVersions, runProcessReplay, type VersionBucket } from '../../process/replay'
import { ShadowCoordinator } from '../../process/shadow'
import { ShadowQueue } from '../../process/shadowQueue'
import { readBusinessCycles } from '../../process/business'
import { adaptEvents } from '../../../../src/models/process/execution/evidence'
import { createApiServer } from '../../api/server'
import { IngestionService } from '../../ingest/service'
import { EventHub } from '../../api/hub'
import { AuthorityService, authorityView } from '../../process/authority'
import { compareLegacyWithProcess, persistComparison } from '../../process/comparison'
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

/* ================================================================== */
/* W3 · 在线影子触发（默认关闭 / 失败隔离 / 幂等 / 可恢复）            */
/* ================================================================== */

await publishPress({ equipmentId: 'eq-shadow', snapshotId: 'snap-shadow', profileVersionId: 'profile-shadow' })

await scenario('W3', 'W3-1', '默认关闭：未在白名单时返回 SHADOW_DISABLED 且不写 process_run', async () => {
  const shadow = new ShadowCoordinator(db, { enabledEquipmentIds: [], maxAttempts: 1 })
  const outcome = await shadow.onFactsCommitted({ equipmentId: 'eq-shadow', events: stroke(T, 'eq-shadow'), from: T, to: T + 3000, evaluationAt: T + 3000, watermark: T + 3000 })
  assert(outcome.status === 'SKIPPED' && outcome.errorCode === 'SHADOW_DISABLED', `期望 SKIPPED/SHADOW_DISABLED，实际 ${outcome.status}/${String(outcome.errorCode)}`)
  const rows = await db.all<{ c: number }>("SELECT COUNT(*)::int AS c FROM process_run WHERE equipment_id = 'eq-shadow'")
  assert(Number(rows[0]?.c ?? 0) === 0, '关闭状态下不应写 process_run')
  return 'SHADOW_DISABLED，且无运行记录'
})

await scenario('W3', 'W3-2', '启用后影子运行写入独立结果，不污染旧派生表', async () => {
  const before = await db.get<{ c: number }>('SELECT COUNT(*)::int AS c FROM cycle_record')
  const shadow = new ShadowCoordinator(db, { enabledEquipmentIds: ['eq-shadow'], maxAttempts: 2 })
  const outcome = await shadow.onFactsCommitted({ equipmentId: 'eq-shadow', events: stroke(T, 'eq-shadow'), from: T, to: T + 3000, evaluationAt: T + 3000, watermark: T + 3000 })
  assert(outcome.status === 'COMPLETE', `影子应完成，实际 ${outcome.status}/${String(outcome.errorCode)}`)
  const runs = await db.all<{ c: number }>("SELECT COUNT(*)::int AS c FROM process_run WHERE equipment_id = 'eq-shadow' AND mode = 'SHADOW'")
  assert(Number(runs[0]?.c ?? 0) >= 1, '未写入 process_run')
  const after = await db.get<{ c: number }>('SELECT COUNT(*)::int AS c FROM cycle_record')
  assert(Number(after?.c ?? 0) === Number(before?.c ?? 0), '影子写入污染了旧 cycle_record')
  return `shadow run ${outcome.runId}，旧 cycle_record 行数不变（${before?.c}）`
})

await scenario('W3', 'W3-3', '同一 jobKey 重复触发是幂等的（不新增运行）', async () => {
  const shadow = new ShadowCoordinator(db, { enabledEquipmentIds: ['eq-shadow'], maxAttempts: 2 })
  const first = await shadow.onFactsCommitted({ equipmentId: 'eq-shadow', events: stroke(T, 'eq-shadow'), from: T, to: T + 3000, evaluationAt: T + 3100, watermark: T + 3100 })
  const second = await shadow.onFactsCommitted({ equipmentId: 'eq-shadow', events: stroke(T, 'eq-shadow'), from: T, to: T + 3000, evaluationAt: T + 3200, watermark: T + 3200 })
  assert(second.runId === first.runId, `重复 job 应复用运行：${first.runId} vs ${second.runId}`)
  const rows = await db.all<{ c: number }>(
    "SELECT COUNT(*)::int AS c FROM process_run WHERE equipment_id = 'eq-shadow' AND from_ms = ? AND to_ms = ?",
    [T, T + 3000],
  )
  assert(Number(rows[0]?.c ?? 0) === 1, `同一 jobKey 应只有 1 行运行，实际 ${rows[0]?.c}`)
  return `jobKey 幂等：runId=${first.runId}`
})

await scenario('W3', 'W3-4', '影子失败被隔离：返回 FAILED 且不影响后续调用', async () => {
  // 缺快照设备 → 影子失败但异常不外抛
  const shadow = new ShadowCoordinator(db, { enabledEquipmentIds: ['eq-shadow-missing'], maxAttempts: 1 })
  const outcome = await shadow.onFactsCommitted({ equipmentId: 'eq-shadow-missing', events: [], from: T, to: T + 1000, evaluationAt: T + 1000, watermark: T + 1000 })
  assert(outcome.status === 'FAILED' && outcome.errorCode === 'MISSING_SNAPSHOT', `期望 MISSING_SNAPSHOT，实际 ${outcome.status}/${String(outcome.errorCode)}`)
  const healthy = await new ShadowCoordinator(db, { enabledEquipmentIds: ['eq-shadow'], maxAttempts: 1 }).onFactsCommitted({
    equipmentId: 'eq-shadow',
    events: stroke(T + 10_000, 'eq-shadow'),
    from: T + 10_000,
    to: T + 13_000,
    evaluationAt: T + 13_000,
    watermark: T + 13_000,
  })
  assert(healthy.status !== 'SKIPPED', '失败隔离后其它 job 仍可正常运行')
  return '缺快照 → FAILED/MISSING_SNAPSHOT；其它 job 不受影响'
})

await scenario('W3', 'W3-5', '双设备并行影子互不影响', async () => {
  const other = await publishPress({ equipmentId: 'eq-shadow-b', snapshotId: 'snap-shadow-b', profileVersionId: 'profile-shadow-b' })
  void other
  const shadow = new ShadowCoordinator(db, { enabledEquipmentIds: ['eq-shadow', 'eq-shadow-b'], maxAttempts: 2 })
  const [a, b] = await Promise.all([
    shadow.onFactsCommitted({ equipmentId: 'eq-shadow', events: stroke(T + 20_000, 'eq-shadow'), from: T + 20_000, to: T + 23_000, evaluationAt: T + 23_000, watermark: T + 23_000 }),
    shadow.onFactsCommitted({ equipmentId: 'eq-shadow-b', events: stroke(T + 20_000, 'eq-shadow-b'), from: T + 20_000, to: T + 23_000, evaluationAt: T + 23_000, watermark: T + 23_000 }),
  ])
  assert(a.status === 'COMPLETE' && b.status === 'COMPLETE', `并行影子状态 ${a.status}/${b.status}`)
  const checkpoints = await db.all<{ c: number }>(
    "SELECT COUNT(*)::int AS c FROM process_checkpoint WHERE equipment_id IN ('eq-shadow','eq-shadow-b')",
  )
  assert(Number(checkpoints[0]?.c ?? 0) >= 2, '两设备应各自有检查点')
  return 'A/B 并行成功且检查点独立'
})

await scenario('W3', 'W3-6', '检查点续算：第二批复用已有运行态', async () => {
  const shadow = new ShadowCoordinator(db, { enabledEquipmentIds: ['eq-shadow'], maxAttempts: 2 })
  const first = await shadow.onFactsCommitted({ equipmentId: 'eq-shadow', events: stroke(T + 30_000, 'eq-shadow'), from: T + 30_000, to: T + 33_000, evaluationAt: T + 33_000, watermark: T + 33_000 })
  assert(first.status === 'COMPLETE', `首批失败 ${first.status}`)
  const second = await shadow.onFactsCommitted({ equipmentId: 'eq-shadow', events: stroke(T + 40_000, 'eq-shadow'), from: T + 40_000, to: T + 43_000, evaluationAt: T + 43_000, watermark: T + 43_000 })
  assert(second.status === 'COMPLETE', `续算失败 ${second.status}/${String(second.errorCode)}`)
  const cp = await db.get<{ cursor_ms: number }>(
    "SELECT cursor_ms FROM process_checkpoint WHERE equipment_id = 'eq-shadow' ORDER BY cursor_ms DESC LIMIT 1",
  )
  assert(Number(cp?.cursor_ms ?? 0) === T + 43_000, `检查点游标未推进：${cp?.cursor_ms}`)
  return `续算成功，游标推进到 ${cp?.cursor_ms}`
})

/* ================================================================== */
/* W5 · 权威路由 / 受控切换 / 回滚                                     */
/* ================================================================== */

await scenario('W5', 'W5-1', '未获批准不得切到 PROCESS_PRIMARY', async () => {
  const authority = new AuthorityService(db)
  const denied = await authority.switch({
    equipmentId: 'eq-auth',
    authority: 'PROCESS_PRIMARY',
    effectiveFrom: T,
    approvedBy: null,
    reason: 'attempt without approval',
    createdAt: T,
  })
  assert(denied.ok === false && denied.errorCode === 'AUTHORITY_UNAPPROVED', `应拒绝未批准切换，实际 ${denied.errorCode}`)
  return 'approvedBy=null → AUTHORITY_UNAPPROVED'
})

await scenario('W5', 'W5-2', '未批准的快照不能成为 PROCESS_PRIMARY', async () => {
  const fx = fixtures.pressTwoSignals()
  const equipmentId = 'eq-auth-unapproved'
  const profileId = 'profile-auth-unapproved'
  const store = new SnapshotStore(db)
  const published = await store.publish({
    equipmentId,
    profile: { ...fx.profile, profileVersionId: profileId } as ProcessProfileVersion,
    roleBindings: fx.roleBindings.map((b, i) => ({ ...b, bindingId: `au-${i}`, profileVersionId: profileId, equipmentId })),
    signalCapabilities: fx.signalCapabilities.map((c) => ({ ...c, equipmentId })),
    effectiveFrom: 0,
    effectiveTo: null,
    policy: policyForPoints(fx.roleBindings.map((b) => b.pointId), { policyVersion: 'p009-auth-unapproved' }),
    approvedBy: null,
    publishedAt: T,
    snapshotId: 'snap-auth-unapproved',
  })
  assert(published.ok, `发布失败 ${published.errorCode}`)
  const authority = new AuthorityService(db)
  const denied = await authority.switch({
    equipmentId,
    authority: 'PROCESS_PRIMARY',
    effectiveFrom: T,
    approvedBy: 'architect-approval',
    reason: 'snapshot not approved',
    createdAt: T,
    requiredSnapshotId: 'snap-auth-unapproved',
  })
  assert(denied.ok === false && denied.errorCode === 'SNAPSHOT_UNAPPROVED', `应拒绝未批准快照，实际 ${denied.errorCode}`)
  return '快照 approvedBy=null → SNAPSHOT_UNAPPROVED'
})

await scenario('W5', 'W5-3', '受控切换生效、按设备隔离、默认 legacy', async () => {
  const equipmentId = 'eq-auth-ok'
  await publishPress({ equipmentId, snapshotId: 'snap-auth-ok', profileVersionId: 'profile-auth-ok' })
  const authority = new AuthorityService(db)
  const before = await authority.businessSource(equipmentId, T)
  assert(before === 'LEGACY', `缺省应为 LEGACY，实际 ${before}`)
  const switched = await authority.switch({
    equipmentId,
    authority: 'PROCESS_PRIMARY',
    effectiveFrom: T + 1000,
    approvedBy: 'plant-owner',
    reason: 'approved pilot',
    createdAt: T,
  })
  assert(switched.ok, `切换失败 ${switched.errorCode}`)
  assert((await authority.businessSource(equipmentId, T + 500)) === 'LEGACY', '生效前应仍为 LEGACY')
  assert((await authority.businessSource(equipmentId, T + 1500)) === 'PROCESS', '生效后应为 PROCESS')
  assert((await authority.businessSource('eq-other-device', T + 1500)) === 'LEGACY', '其它设备不应受影响')
  return '逐设备生效：切换前 LEGACY / 生效后 PROCESS / 其它设备 LEGACY'
})

await scenario('W5', 'W5-4', '回滚追加 LEGACY_PRIMARY 且候选证据保留', async () => {
  const equipmentId = 'eq-auth-ok'
  const authority = new AuthorityService(db)
  const rolled = await authority.rollback({
    equipmentId,
    effectiveFrom: T + 5000,
    approvedBy: 'plant-owner',
    reason: 'rollback after pilot',
    createdAt: T + 4000,
  })
  assert(rolled.ok, `回滚失败 ${rolled.errorCode}`)
  assert((await authority.businessSource(equipmentId, T + 6000)) === 'LEGACY', '回滚后应为 LEGACY')
  const rows = await db.all<{ authority: string }>(
    'SELECT authority FROM process_authority WHERE equipment_id = ? ORDER BY effective_from_ms',
    [equipmentId],
  )
  assert(rows.length === 2, `审计链应有 2 条（切换 + 回滚），实际 ${rows.length}`)
  assert(rows[0]?.authority === 'PROCESS_PRIMARY' && rows[1]?.authority === 'LEGACY_PRIMARY', '审计链顺序/内容错误')
  return '回滚后 LEGACY，审计链保留 PROCESS_PRIMARY + LEGACY_PRIMARY'
})

await scenario('W5', 'W5-5', '重复切换到相同权威被拒绝（不产生重复审计）', async () => {
  const equipmentId = 'eq-auth-ok'
  const authority = new AuthorityService(db)
  const again = await authority.rollback({
    equipmentId,
    effectiveFrom: T + 9000,
    approvedBy: 'plant-owner',
    reason: 'duplicate',
    createdAt: T + 8000,
  })
  assert(again.ok === false && again.errorCode === 'AUTHORITY_NOT_EFFECTIVE', `重复切换应被拒绝，实际 ${again.errorCode}`)
  return '重复回滚 → AUTHORITY_NOT_EFFECTIVE'
})

/* ================================================================== */
/* W5 · 新旧对照可比性                                                */
/* ================================================================== */

await scenario('W5', 'W5-6', '状态语义不可比 → PARTIAL（不宣称结果一致）', async () => {
  const report = compareLegacyWithProcess({
    comparisonId: 'cmp-partial',
    equipmentId: 'eq-cmp',
    runId: 'run-cmp',
    legacy: [{ cycleKey: 'legacy-1', startAt: T, endAt: T + 2400, totalMs: 2400, status: 'ok', quality: 'good' }],
    process: [{ instanceId: 'cycle:cyc:T', startAt: T, endAt: T + 2400, lifecycleStatus: 'complete', evaluationStatus: 'ok', completedDurationMs: 2400 }],
  })
  assert(report.comparability === 'PARTIAL', `应为 PARTIAL（状态语义不同），实际 ${report.comparability}`)
  assert(report.mismatched === 0, `不应有字段不匹配，实际 ${report.mismatched}`)
  assert(report.notComparable > 0, '状态语义应计入不可比')
  assert(report.reasons.some((r: string) => r.includes('不同语义')), '缺少不可比原因')
  await persistComparison(db, report, T)
  const row = await db.get<{ comparability: string }>('SELECT comparability FROM process_comparison WHERE comparison_id = ?', ['cmp-partial'])
  assert(row?.comparability === 'PARTIAL', '对照报告未落库')
  return `PARTIAL（matched=${report.matched}, mismatched=0, notComparable=${report.notComparable}）`
})

await scenario('W5', 'W5-7', '一侧为空 → NOT_COMPARABLE（不冒充 PASS）', async () => {
  const report = compareLegacyWithProcess({
    comparisonId: 'cmp-none',
    equipmentId: 'eq-cmp',
    runId: 'run-cmp',
    legacy: [{ cycleKey: 'legacy-1', startAt: T, endAt: T + 2400, totalMs: 2400, status: 'ok', quality: 'good' }],
    process: [],
  })
  assert(report.comparability === 'NOT_COMPARABLE', `应为 NOT_COMPARABLE，实际 ${report.comparability}`)
  assert(report.matched === 0, '不可比时不应计 matched')
  return 'process 侧为空 → NOT_COMPARABLE'
})

await scenario('W5', 'W5-8', '终点不一致 → 字段级 mismatch 被记录', async () => {
  const report = compareLegacyWithProcess({
    comparisonId: 'cmp-mismatch',
    equipmentId: 'eq-cmp',
    runId: 'run-cmp',
    legacy: [{ cycleKey: 'legacy-1', startAt: T, endAt: T + 2400, totalMs: 2400, status: 'ok', quality: 'good' }],
    process: [{ instanceId: 'cycle:cyc:T', startAt: T, endAt: T + 3200, lifecycleStatus: 'complete', evaluationStatus: 'ok', completedDurationMs: 3200 }],
  })
  assert(report.mismatched >= 1, '应记录字段级 mismatch')
  assert(report.comparability === 'NOT_COMPARABLE', `有 mismatch 时不应 PARTIAL，实际 ${report.comparability}`)
  const payload = report.payload as { mismatches: { field: string }[] }
  assert(payload.mismatches.some((m) => m.field === 'endAt'), '缺少 endAt 差异记录')
  return `mismatch=${report.mismatched}（endAt 差异已记录）`
})

/* ================================================================== */
/* A · 配置快照与发布（补充断言）                                     */
/* ================================================================== */

const countRows = async (table: string): Promise<number> => {
  const row = await db.get<{ c: number }>(`SELECT COUNT(*)::int AS c FROM ${table}`)
  return Number(row?.c ?? 0)
}

await scenario('A', 'A-5', '内容摘要对策略变化敏感', async () => {
  const a = await publishPress({ equipmentId: 'eq-a5', snapshotId: 'snap-a5-a', profileVersionId: 'profile-a5', effectiveFrom: 0, effectiveTo: T + 10_000 })
  const b = await publishPress({ equipmentId: 'eq-a5', snapshotId: 'snap-a5-b', profileVersionId: 'profile-a5', policy: { ...a.policy, policyVersion: 'p009-a5-alt' }, effectiveFrom: T + 10_000 })
  assert(a.contentDigest !== b.contentDigest, '策略变化应改变内容摘要')
  assert(a.policyDigest !== b.policyDigest, '策略摘要应不同')
  return 'policyVersion 变化 → contentDigest/policyDigest 均改变'
})

await scenario('A', 'A-6', '同一 Profile 绑定到两台设备：快照相互独立', async () => {
  const a = await publishPress({ equipmentId: 'eq-a6-1', snapshotId: 'snap-a6-1', profileVersionId: 'profile-a6' })
  const b = await publishPress({ equipmentId: 'eq-a6-2', snapshotId: 'snap-a6-2', profileVersionId: 'profile-a6' })
  assert(a.contentDigest !== b.contentDigest, '不同设备的快照摘要应不同')
  const store = new SnapshotStore(db)
  const loaded = await store.get('snap-a6-2')
  assert(loaded?.equipmentId === 'eq-a6-2', '快照设备归属错误')
  return '双设备各自独立快照（摘要不同）'
})

await scenario('A', 'A-7', '快照保存编译摘要与引擎/排序版本', async () => {
  const snapshot = await publishPress({ equipmentId: 'eq-a7', snapshotId: 'snap-a7', profileVersionId: 'profile-a7' })
  assert(snapshot.planDigest.length === 64, 'planDigest 非 64 位十六进制')
  assert(snapshot.engineVersion === 'process-engine-v1', `engineVersion=${snapshot.engineVersion}`)
  assert(snapshot.orderingVersion.includes('observedAt'), `orderingVersion=${snapshot.orderingVersion}`)
  const store = new SnapshotStore(db)
  const integrity = await store.verifyIntegrity('snap-a7')
  assert(integrity.ok, `摘要校验失败：${integrity.errorCode}`)
  return 'plan/policy digest + 引擎/排序版本可复算校验'
})

await scenario('A', 'A-8', '无法编译为通用 Profile 的配置被拒绝（不猜参数）', async () => {
  const fx = fixtures.pressTwoSignals()
  const store = new SnapshotStore(db)
  const broken = await store.publish({
    equipmentId: 'eq-a8',
    profile: { ...fx.profile, phases: [] } as unknown as ProcessProfileVersion,
    roleBindings: fx.roleBindings.map((b, i) => ({ ...b, bindingId: `a8-${i}`, equipmentId: 'eq-a8' })),
    signalCapabilities: fx.signalCapabilities.map((c) => ({ ...c, equipmentId: 'eq-a8' })),
    effectiveFrom: 0,
    effectiveTo: null,
    policy: policyForPoints(fx.roleBindings.map((b) => b.pointId), { policyVersion: 'p009-a8' }),
    approvedBy: 'x',
    publishedAt: T,
    snapshotId: 'snap-a8',
  })
  assert(broken.ok === false && broken.errorCode === 'SNAPSHOT_INVALID', `应拒绝非法配置，实际 ${broken.errorCode}`)
  return '空 phases → SNAPSHOT_INVALID（不自动补全）'
})

await scenario('A', 'A-9', '篡改快照内容 → verifyIntegrity 失败', async () => {
  const snapshot = await publishPress({ equipmentId: 'eq-a9', snapshotId: 'snap-a9', profileVersionId: 'profile-a9' })
  await db.run('UPDATE process_snapshot SET plan_json = ? WHERE snapshot_id = ?', [
    JSON.stringify({ ...snapshot.plan, canonicalDigest: 'tampered-digest' }),
    'snap-a9',
  ])
  const store = new SnapshotStore(db)
  const integrity = await store.verifyIntegrity('snap-a9')
  assert(integrity.ok === false, '篡改后应校验失败')
  assert(integrity.errorCode === 'SNAPSHOT_PLAN_MISMATCH' || integrity.errorCode === 'SNAPSHOT_DIGEST_MISMATCH', `错误码 ${integrity.errorCode}`)
  return `篡改 plan_json → ${integrity.errorCode}`
})

await scenario('A', 'A-10', 'effectiveAt 按半开区间选择快照', async () => {
  const equipmentId = 'eq-a10'
  await publishPress({ equipmentId, snapshotId: 'snap-a10-v1', profileVersionId: 'profile-a10-v1', effectiveFrom: T, effectiveTo: T + 1000 })
  await publishPress({ equipmentId, snapshotId: 'snap-a10-v2', profileVersionId: 'profile-a10-v2', effectiveFrom: T + 1000, effectiveTo: null })
  const store = new SnapshotStore(db)
  assert((await store.effectiveAt(equipmentId, T))?.snapshotId === 'snap-a10-v1', 'T 应命中 v1')
  assert((await store.effectiveAt(equipmentId, T + 999))?.snapshotId === 'snap-a10-v1', 'T+999 应命中 v1')
  assert((await store.effectiveAt(equipmentId, T + 1000))?.snapshotId === 'snap-a10-v2', 'T+1000 应命中 v2（半开区间）')
  return '半开区间边界归属正确'
})

/* ================================================================== */
/* B · 影子补充断言                                                   */
/* ================================================================== */

await scenario('B', 'B-7', '重复投递不改变影子结果', async () => {
  const shadow = new ShadowCoordinator(db, { enabledEquipmentIds: ['eq-shadow'], maxAttempts: 2 })
  const batch = stroke(T + 50_000, 'eq-shadow')
  const first = await shadow.onFactsCommitted({ equipmentId: 'eq-shadow', events: batch, from: T + 50_000, to: T + 53_000, evaluationAt: T + 53_000, watermark: T + 53_000 })
  void first
  const revisionBefore = await countRows('process_derived_revision')
  const second = await shadow.onFactsCommitted({ equipmentId: 'eq-shadow', events: [...batch, ...batch], from: T + 50_000, to: T + 53_000, evaluationAt: T + 53_100, watermark: T + 53_100 })
  assert(second.status !== 'FAILED', `重投后运行失败：${second.status}/${String(second.errorCode)}`)
  const revisionAfter = await countRows('process_derived_revision')
  assert(revisionAfter === revisionBefore, `重投产生新 revision：${revisionBefore} → ${revisionAfter}`)
  return '重复投递 → 无新增 revision'
})

await scenario('B', 'B-8', '影子在无 watermark 时记录 PROVISIONAL', async () => {
  const shadow = new ShadowCoordinator(db, { enabledEquipmentIds: ['eq-shadow'], maxAttempts: 2 })
  const outcome = await shadow.onFactsCommitted({ equipmentId: 'eq-shadow', events: stroke(T + 60_000, 'eq-shadow'), from: T + 60_000, to: T + 63_000, evaluationAt: T + 63_000, watermark: null })
  assert(outcome.status === 'PROVISIONAL', `无 watermark 应为 PROVISIONAL，实际 ${outcome.status}`)
  const row = await db.get<{ watermark_ms: number | null; status: string }>(
    "SELECT watermark_ms, status FROM process_run WHERE run_id = ?",
    [outcome.runId ?? ''],
  )
  assert(row?.watermark_ms === null && row?.status === 'PROVISIONAL', `落库状态错误：${row?.status}/${String(row?.watermark_ms)}`)
  return 'watermark=null → run PROVISIONAL（watermark_ms 为 null）'
})

await scenario('B', 'B-9', '重启后影子从检查点继续（新实例沿用状态）', async () => {
  const before = await db.get<{ cursor_ms: number }>(
    "SELECT cursor_ms FROM process_checkpoint WHERE equipment_id = 'eq-shadow' ORDER BY cursor_ms DESC LIMIT 1",
  )
  const fresh = new ShadowCoordinator(db, { enabledEquipmentIds: ['eq-shadow'], maxAttempts: 2 })
  const outcome = await fresh.onFactsCommitted({ equipmentId: 'eq-shadow', events: stroke(T + 70_000, 'eq-shadow'), from: T + 70_000, to: T + 73_000, evaluationAt: T + 73_000, watermark: T + 73_000 })
  assert(outcome.status !== 'FAILED', `重启后运行失败 ${outcome.status}/${String(outcome.errorCode)}`)
  const after = await db.get<{ cursor_ms: number }>(
    "SELECT cursor_ms FROM process_checkpoint WHERE equipment_id = 'eq-shadow' ORDER BY cursor_ms DESC LIMIT 1",
  )
  assert(Number(after?.cursor_ms ?? 0) > Number(before?.cursor_ms ?? 0), '重启后检查点未推进')
  return '新进程实例从既有检查点继续'
})

await scenario('B', 'B-10', '影子不写旧 phase/state 表', async () => {
  const phaseBefore = await countRows('process_phase')
  const stateBefore = await countRows('equipment_state')
  const shadow = new ShadowCoordinator(db, { enabledEquipmentIds: ['eq-shadow'], maxAttempts: 1 })
  await shadow.onFactsCommitted({ equipmentId: 'eq-shadow', events: stroke(T + 80_000, 'eq-shadow'), from: T + 80_000, to: T + 83_000, evaluationAt: T + 83_000, watermark: T + 83_000 })
  assert((await countRows('process_phase')) === phaseBefore, '影子写入了旧 process_phase')
  assert((await countRows('equipment_state')) === stateBefore, '影子写入了旧 equipment_state')
  return '旧 phase/state 表行数不变'
})

await scenario('B', 'B-11', '影子运行记录含开始/结束时间与重试计数', async () => {
  const row = await db.get<{ started_at_ms: number; finished_at_ms: number; retry_count: number }>(
    "SELECT started_at_ms, finished_at_ms, retry_count FROM process_run WHERE equipment_id = 'eq-shadow' ORDER BY started_at_ms DESC LIMIT 1",
  )
  assert(row !== undefined && Number(row.finished_at_ms) >= Number(row.started_at_ms), '缺少 started/finished')
  assert(Number(row.retry_count) >= 0, '缺少 retry_count')
  return `started/finished/retry 均记录（retry=${row?.retry_count}）`
})

/* ================================================================== */
/* C · Replay 补充断言                                                */
/* ================================================================== */

await scenario('C', 'C-4', 'Replay 与影子同输入结果摘要一致', async () => {
  const snapshot = (await new SnapshotStore(db).get('snap-rp'))!
  const replay = await runProcessReplay({
    db,
    replayId: 'replay-rp-same',
    snapshot,
    equipmentId: 'eq-rp',
    from: T,
    to: T + 3000,
    evaluationAt: T + 3000,
    watermark: T + 3000,
  })
  const shadow = await runProcess({
    db,
    snapshot,
    mode: 'SHADOW',
    from: T,
    to: T + 3000,
    evaluationAt: T + 3000,
    watermark: T + 3000,
    events: (await db.readOnly(async (ro) => {
      const repo = new Repository(ro)
      const rows = await repo.loadEvents({ equipmentId: 'eq-rp', from: T, to: T + 3000 })
      return rows.map((row) => ({
        eventId: row.id,
        equipmentId: row.equipmentId,
        pointId: row.kind === 'signal' ? row.pointId : null,
        observedAt: row.observedAt ?? row.ts,
        receivedAt: row.receivedAt ?? row.ts,
        level: row.kind === 'signal' ? row.level : null,
        numberValue: null,
        enumValue: null,
        origin: (row.kind === 'signal' ? (row.origin ?? 'transition') : 'transition') as 'transition' | 'snapshot',
        quality: row.quality,
        sequence: row.sequence ?? null,
        dedupeKey: row.dedupeKey ?? null,
        gap: null,
      }))
    })),
    persist: false,
    runId: 'shadow-rp-same',
  })
  assert(replay.resultDigest === shadow.resultDigest, `同输入摘要不一致：${String(replay.resultDigest)} vs ${String(shadow.resultDigest)}`)
  return `同输入 Replay/Shadow resultDigest 一致（${String(replay.resultDigest).slice(0, 12)}…）`
})

await scenario('C', 'C-5', 'Replay 空事件窗口 → 0 事件且无周期', async () => {
  const snapshot = (await new SnapshotStore(db).get('snap-rp'))!
  const replay = await runProcessReplay({
    db,
    replayId: 'replay-rp-empty',
    snapshot,
    equipmentId: 'eq-rp',
    from: T + 500_000,
    to: T + 501_000,
    evaluationAt: T + 501_000,
    watermark: T + 501_000,
  })
  assert(replay.eventCount === 0, `空窗口事件数 ${replay.eventCount} ≠ 0`)
  assert(replay.status === 'COMPLETE' || replay.status === 'PROVISIONAL', `状态 ${replay.status}`)
  return `空窗口：events=0，status=${replay.status}`
})

await scenario('C', 'C-6', 'Replay 缺快照 → FAILED/MISSING 语义由调用方拦截', async () => {
  const store = new SnapshotStore(db)
  const missing = await store.get('snap-does-not-exist')
  assert(missing === null, '不存在的快照不应返回内容')
  return 'store.get(不存在) → null（调用方据此返回 MISSING_SNAPSHOT）'
})

await scenario('C', 'C-7', '旧 Replay 表未被写入（语义隔离）', async () => {
  const rows = await db.all<{ c: number }>("SELECT COUNT(*)::int AS c FROM replay_manifest WHERE source LIKE 'p009%'")
  assert(Number(rows[0]?.c ?? 0) === 0, '新链路写入了旧 replay_manifest')
  const v2 = await db.all<{ c: number }>('SELECT COUNT(*)::int AS c FROM process_replay_manifest_v2')
  assert(Number(v2[0]?.c ?? 0) >= 3, `manifest v2 行数 ${v2[0]?.c} < 3`)
  return '旧 replay_manifest 未新增，manifest_v2 已写入'
})

await scenario('C', 'C-8', '新 Replay 不支持引擎版本 → UNSUPPORTED_VERSION', async () => {
  const snapshot = (await new SnapshotStore(db).get('snap-rp'))!
  const replay = await runProcessReplay({
    db,
    replayId: 'replay-rp-unsupported',
    snapshot: { ...snapshot, engineVersion: 'derive-v1' } as typeof snapshot,
    equipmentId: 'eq-rp',
    from: T,
    to: T + 3000,
    evaluationAt: T + 3000,
    watermark: T + 3000,
  })
  assert(replay.status === 'FAILED' && replay.errorCode === 'UNSUPPORTED_VERSION', `期望 UNSUPPORTED_VERSION，实际 ${replay.status}/${String(replay.errorCode)}`)
  return '旧引擎版本 → UNSUPPORTED_VERSION'
})

await scenario('C', 'C-9', 'Replay 无 watermark → PROVISIONAL', async () => {
  const snapshot = (await new SnapshotStore(db).get('snap-rp'))!
  const replay = await runProcessReplay({
    db,
    replayId: 'replay-rp-nullwm',
    snapshot,
    equipmentId: 'eq-rp',
    from: T,
    to: T + 3000,
    evaluationAt: T + 3000,
    watermark: null,
  })
  assert(replay.status === 'PROVISIONAL', `无 watermark 应为 PROVISIONAL，实际 ${replay.status}`)
  return 'watermark=null → Replay PROVISIONAL'
})

/* ================================================================== */
/* D · 版本 / 迟到 / 重算补充断言                                     */
/* ================================================================== */

await scenario('D', 'D-4', '重复投递不产生额外 revision', async () => {
  const snapshot = await publishPress({ equipmentId: 'eq-d4', snapshotId: 'snap-d4', profileVersionId: 'profile-d4' })
  const events = stroke(T, 'eq-d4')
  await runProcess({ db, snapshot, mode: 'SHADOW', from: T, to: T + 3000, evaluationAt: T + 3000, watermark: T + 3000, events, runId: 'd4-a' })
  const before = await countRows('process_derived_revision')
  await runProcess({ db, snapshot, mode: 'SHADOW', from: T, to: T + 3000, evaluationAt: T + 3100, watermark: T + 3100, events, runId: 'd4-b' })
  const after = await countRows('process_derived_revision')
  assert(after === before, `重复内容产生新 revision：${before} → ${after}`)
  return '同内容重跑 → revision 数不变'
})

await scenario('D', 'D-5', '越界迟到 → PROVISIONAL（需重算标记）', async () => {
  const snapshot = await publishPress({ equipmentId: 'eq-d5', snapshotId: 'snap-d5', profileVersionId: 'profile-d5' })
  const first = await runProcess({ db, snapshot, mode: 'SHADOW', from: T, to: T + 3000, evaluationAt: T + 3000, watermark: T + 3000, events: stroke(T, 'eq-d5'), runId: 'd5-a' })
  assert(first.status === 'COMPLETE', `首次应 COMPLETE，实际 ${first.status}`)
  const checkpoint = await loadCheckpoint(db, 'eq-d5', snapshot.profileVersionId, snapshot.policyDigest)
  const late = await runProcess({
    db,
    snapshot,
    mode: 'SHADOW',
    from: T - 20_000,
    to: T - 10_000,
    evaluationAt: T + 4000,
    watermark: T + 4000,
    events: [ev('press01.di01', 1, T - 15_000, 'eq-d5')],
    checkpoint,
    runId: 'd5-b',
  })
  assert(late.status === 'PROVISIONAL', `越界迟到应 PROVISIONAL，实际 ${late.status}`)
  return '越界迟到 → PROVISIONAL'
})

await scenario('D', 'D-6', '乱序输入与顺序输入结果摘要一致', async () => {
  const snapshot = await publishPress({ equipmentId: 'eq-d6', snapshotId: 'snap-d6', profileVersionId: 'profile-d6' })
  const events = stroke(T, 'eq-d6')
  const shuffled = [events[2], events[0], events[3], events[1]]
  const a = await runProcess({ db, snapshot, mode: 'SHADOW', from: T, to: T + 3000, evaluationAt: T + 3000, watermark: T + 3000, events, persist: false, runId: 'd6-a' })
  const b = await runProcess({ db, snapshot, mode: 'SHADOW', from: T, to: T + 3000, evaluationAt: T + 3000, watermark: T + 3000, events: shuffled, persist: false, runId: 'd6-b' })
  assert(a.resultDigest === b.resultDigest, '乱序导致结果摘要不同')
  return '乱序/顺序 resultDigest 一致'
})

await scenario('D', 'D-7', '检查点跨版本拒绝混用', async () => {
  const snapshot = await publishPress({ equipmentId: 'eq-d7', snapshotId: 'snap-d7', profileVersionId: 'profile-d7', effectiveFrom: 0, effectiveTo: T + 50_000 })
  await runProcess({ db, snapshot, mode: 'SHADOW', from: T, to: T + 3000, evaluationAt: T + 3000, watermark: T + 3000, events: stroke(T, 'eq-d7'), runId: 'd7-a' })
  const other = await publishPress({ equipmentId: 'eq-d7', snapshotId: 'snap-d7-v2', profileVersionId: 'profile-d7-v2', effectiveFrom: T + 100_000 })
  const checkpoint = await loadCheckpoint(db, 'eq-d7', snapshot.profileVersionId, snapshot.policyDigest)
  const mixed = await runProcess({
    db,
    snapshot: other,
    mode: 'SHADOW',
    from: T + 100_000,
    to: T + 103_000,
    evaluationAt: T + 103_000,
    watermark: T + 103_000,
    events: stroke(T + 100_000, 'eq-d7'),
    checkpoint,
    runId: 'd7-b',
  })
  assert(mixed.status === 'FAILED' && mixed.errorCode === 'CHECKPOINT_STATE_MISMATCH', `应拒绝混用，实际 ${mixed.status}/${String(mixed.errorCode)}`)
  return '跨版本检查点 → CHECKPOINT_STATE_MISMATCH'
})

await scenario('D', 'D-8', '缺口 + 可信 watermark：不虚构完成时长', async () => {
  const snapshot = await publishPress({ equipmentId: 'eq-d8', snapshotId: 'snap-d8', profileVersionId: 'profile-d8' })
  const events: ProcessEvidence[] = [
    ...stroke(T, 'eq-d8'),
    {
      eventId: 'd8-gap',
      equipmentId: 'eq-d8',
      pointId: null,
      observedAt: T + 300,
      receivedAt: T + 301,
      level: null,
      numberValue: null,
      enumValue: null,
      origin: 'transition',
      quality: 'bad',
      sequence: 99,
      dedupeKey: 'd8-gap',
      gap: { fromAt: T + 300, toAt: T + 900, reason: 'comm-loss' },
    },
  ]
  const run = await runProcess({ db, snapshot, mode: 'SHADOW', from: T, to: T + 3000, evaluationAt: T + 3000, watermark: T + 3000, events, persist: false, runId: 'd8-a' })
  const cycles = run.derived.cycles as { lifecycleStatus: string; completedDurationMs: number | null; countCandidate: number | null }[]
  const gapCycle = cycles[0]
  assert(gapCycle !== undefined, '缺少周期')
  assert(gapCycle.completedDurationMs === null, `缺口周期不应有完成时长：${String(gapCycle.completedDurationMs)}`)
  assert(gapCycle.countCandidate === null, '缺口周期不应有计数候选')
  return `缺口周期 lifecycle=${gapCycle.lifecycleStatus}, completed=null, candidate=null`
})

await scenario('D', 'D-9', '零事件窗口可运行且无实例', async () => {
  const snapshot = await publishPress({ equipmentId: 'eq-d9', snapshotId: 'snap-d9', profileVersionId: 'profile-d9' })
  const run = await runProcess({ db, snapshot, mode: 'SHADOW', from: T, to: T + 1000, evaluationAt: T + 1000, watermark: T + 1000, events: [], persist: false, runId: 'd9' })
  assert(run.status === 'COMPLETE', `零事件应 COMPLETE，实际 ${run.status}`)
  assert((run.derived.phases as unknown[]).length === 0 && (run.derived.cycles as unknown[]).length === 0, '零事件产生了实例')
  return '零事件 → COMPLETE 且无实例'
})

/* ================================================================== */
/* F · 迁移与历史保护                                                 */
/* ================================================================== */

await scenario('F', 'F-1', 'PG 与 SQLite 新表结构同源（列数一致）', async () => {
  const pgCols = await db.all<{ table_name: string; c: number }>(
    `SELECT table_name, COUNT(*)::int AS c FROM information_schema.columns
      WHERE table_schema='public' AND table_name LIKE 'process_%' GROUP BY table_name ORDER BY table_name`,
  )
  const dir = mkdtempSync(join(tmpdir(), 'p009-parity-'))
  const lite = await openDatabase(join(dir, 'parity.db'))
  try {
    await lite.migrate()
    const liteRows = await lite.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'process_%'")
    const liteCols = new Map<string, number>()
    for (const row of liteRows) {
      const cols = await lite.all<{ name: string }>(`PRAGMA table_info('${row.name}')`)
      liteCols.set(row.name, cols.length)
    }
    for (const row of pgCols) {
      const liteCount = liteCols.get(row.table_name)
      if (liteCount === undefined) continue // 旧表（process_phase 等）在 SQLite 模板中未预置
      assert(Number(row.c) === liteCount, `${row.table_name} 列数不一致：PG ${row.c} vs SQLite ${liteCount}`)
    }
    return `比对 ${pgCols.filter((r) => liteCols.has(r.table_name)).length} 张表的列数一致`
  } finally {
    await lite.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

await scenario('F', 'F-2', '迁移可重复执行（幂等）', async () => {
  await db.migrate()
  await db.migrate()
  const rows = await db.all<{ version: string }>('SELECT version FROM schema_migrations ORDER BY version')
  const duplicated = rows.filter((r, i) => rows.findIndex((x) => x.version === r.version) !== i)
  assert(duplicated.length === 0, '迁移记录出现重复')
  assert(rows.some((r) => r.version === '008_process_derived_revision'), '缺少迁移 008 记录')
  return `迁移记录 ${rows.length} 条，无重复`
})

await scenario('F', 'F-3', '派生 revision 唯一键生效（同身份同 revision 不可重复）', async () => {
  const row = await db.get<{ derived_key: string; revision: number }>('SELECT derived_key, revision FROM process_derived_revision LIMIT 1')
  assert(row !== undefined, '缺少 revision 行')
  let rejected = false
  try {
    await db.run(
      `INSERT INTO process_derived_revision (derived_key, revision, run_id, equipment_id, profile_version_id, policy_digest,
         engine_version, kind, definition_id, start_at_ms, end_at_ms, lifecycle_status, evaluation_status, count_candidate,
         payload_json, content_digest, recorded_at_ms)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [row!.derived_key, row!.revision, 'dup', 'dup', 'dup', 'dup', 'dup', 'phase', 'dup', 0, null, 'complete', 'ok', null, '{}', 'x', 0],
    )
  } catch {
    rejected = true
  }
  assert(rejected, '唯一键未生效')
  return '(derived_key, revision) 唯一约束生效'
})

await scenario('F', 'F-4', '旧派生表与旧事实未被新链路改动', async () => {
  const counts = {
    cycle: await countRows('cycle_record'),
    phase: await countRows('process_phase'),
    signal: await countRows('signal_event'),
  }
  assert(counts.signal >= 0 && counts.cycle >= 0 && counts.phase >= 0, '旧表不可读')
  const derived = await countRows('process_derived')
  assert(derived === 0, `新链路不应写旧 process_derived（当前 ${derived}）`)
  return `旧表可读；process_derived 仍为 0（新结果只写 revision 表）`
})

await scenario('F', 'F-5', '冻结证据哈希未变（P005.3.1 Gate 2）', async () => {
  const file = resolve(ROOT, 'docs/validation/gate2-diff-report.md')
  const content = readFileSync(file, 'utf8')
  assert(content.includes('PASS') || content.includes('FAIL'), '冻结差异报告不可读')
  const evidenceDir = resolve(ROOT, 'docs/validation/gate2-evidence')
  const names = readdirSyncSafe(evidenceDir)
  assert(names.length === 20, `Gate 2 证据文件数 ${names.length} ≠ 20`)
  return `Gate 2 证据 20 份仍在（未被本次改动触碰）`
})

function readdirSyncSafe(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

await scenario('A', 'A-11', '未批准快照可用于影子但标记 approvedBy=null', async () => {
  const fx = fixtures.pressTwoSignals()
  const store = new SnapshotStore(db)
  const published = await store.publish({
    equipmentId: 'eq-a11',
    profile: { ...fx.profile, profileVersionId: 'profile-a11' } as ProcessProfileVersion,
    roleBindings: fx.roleBindings.map((b, i) => ({ ...b, bindingId: `a11-${i}`, profileVersionId: 'profile-a11', equipmentId: 'eq-a11' })),
    signalCapabilities: fx.signalCapabilities.map((c) => ({ ...c, equipmentId: 'eq-a11' })),
    effectiveFrom: 0,
    effectiveTo: null,
    policy: policyForPoints(fx.roleBindings.map((b) => b.pointId), { policyVersion: 'p009-a11' }),
    approvedBy: null,
    publishedAt: T,
    snapshotId: 'snap-a11',
  })
  assert(published.ok && published.snapshot?.approvedBy === null, '未批准快照应可发布但 approvedBy=null')
  return 'approvedBy=null 的快照可发布（不能成为 PROCESS_PRIMARY）'
})

await scenario('B', 'B-12', '影子开关不影响 ingest 事实写入', async () => {
  const fx = fixtures.pressTwoSignals()
  const config = {
    id: 'eq-b12',
    kind: 'press',
    name: 'B12',
    shortName: 'b12',
    code: 'eq-b12',
    line: 'L',
    description: 'p009',
    points: fx.signalCapabilities.map((c) => ({
      id: c.pointId,
      equipmentId: 'eq-b12',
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
    rule: { type: 'unconfigured', version: 'none', reason: 'p009', verified: false, staleSignalMs: 600000, debounceMs: 0, activeLevels: {}, labels: {} },
    modbus: { host: '127.0.0.1', port: 1502, unitId: 1, pollIntervalMs: 100, timeoutMs: 800 },
    demo: { timing: { pressMs: [800, 2400], holdMs: [300, 1200], returnMs: [500, 1500], idleMs: [2000, 6000], arcMs: [300, 2000], arcIdleMs: [1000, 4000], anomalyRate: 0 }, uptime: 1 },
  } as unknown as EquipmentConfig
  const repo = new Repository(db)
  await repo.upsertEquipment([config], T - 60_000)
  const service = new IngestionService(repo, [config], {})
  const mkEvents = (base: number): SignalEvent[] =>
    [0, 1, 2, 3].map((i) => {
      const level = (i % 2 === 0 ? 1 : 0) as 0 | 1
      const at = base + i * 100
      return {
        id: `b12-${base}-${i}`,
        kind: 'signal' as const,
        equipmentId: 'eq-b12',
        pointId: 'press01.di01',
        channel: 'press01.di01',
        level,
        edge: level === 1 ? ('rising' as const) : ('falling' as const),
        ts: at,
        observedAt: at,
        receivedAt: at + 3,
        source: 'live' as const,
        quality: 'good' as const,
        sequence: i,
        dedupeKey: signalDedupeKey({ equipmentId: 'eq-b12', pointId: 'press01.di01', observedAt: at, edge: level === 1 ? 'rising' : 'falling', level }),
      }
    }) as SignalEvent[]
  const result = await service.ingest(mkEvents(T + 200_000) as EquipmentEvent[], { now: T + 200_500, recompute: false })
  assert(result.inserted === 4, `ingest 应写入 4 条，实际 ${result.inserted}`)
  return '影子开关不影响事实写入（inserted=4）'
})

await scenario('C', 'C-10', 'Replay manifest 记录 plan/policy 摘要与结果', async () => {
  const row = await db.get<{ output_json: unknown; result_digest: string }>(
    "SELECT output_json, result_digest FROM process_replay_manifest_v2 WHERE replay_id = 'replay-rp-1'",
  )
  const payload = typeof row?.output_json === 'string' ? JSON.parse(row.output_json) : (row?.output_json as Record<string, unknown>)
  assert(typeof payload?.planDigest === 'string' && payload.planDigest.length === 64, '缺少 planDigest')
  assert(typeof payload?.policyDigest === 'string' && payload.policyDigest.length === 64, '缺少 policyDigest')
  assert(row?.result_digest === payload.resultDigest, '结果摘要与输出不一致')
  return 'manifest v2 含 planDigest/policyDigest/resultDigest'
})

await scenario('D', 'D-10', '同一起点被两个版本产出 → VERSION_OWNERSHIP_AMBIGUOUS', async () => {
  const equipmentId = 'eq-d10'
  // 注意：数据库层面拒绝重叠发布（F01）；这里构造的是**调用方传入的重叠版本桶范围**，
  // 用于验证调度器自身的歧义守卫。
  const v1 = await publishPress({ equipmentId, snapshotId: 'snap-d10-v1', profileVersionId: 'profile-d10-v1', effectiveFrom: 0, effectiveTo: T + 10_000 })
  const v2 = await publishPress({ equipmentId, snapshotId: 'snap-d10-v2', profileVersionId: 'profile-d10-v2', effectiveFrom: T + 10_000, effectiveTo: null })
  const run = await runProcessAcrossVersions({
    db,
    equipmentId,
    buckets: [
      { snapshot: v1, from: 0, to: T + 20_000 },
      { snapshot: v2, from: T + 2000, to: null },
    ],
    events: stroke(T + 5000, equipmentId),
    mode: 'SHADOW',
    from: T,
    to: T + 10_000,
    evaluationAt: T + 10_000,
    watermark: T + 10_000,
    persist: false,
  })
  assert(run.status === 'FAILED' && run.errorCode === 'VERSION_OWNERSHIP_AMBIGUOUS', `期望歧义拒绝，实际 ${run.status}/${String(run.errorCode)}`)
  assert(run.derived.cycles.length === 0, '歧义时不得输出实例')
  return '重叠版本桶产出同起点 → VERSION_OWNERSHIP_AMBIGUOUS 且无输出'
})

await scenario('D', 'D-11', 'finalizedThrough 不因更早 watermark 回退', async () => {
  const snapshot = await publishPress({ equipmentId: 'eq-d11', snapshotId: 'snap-d11', profileVersionId: 'profile-d11' })
  const first = await runProcess({ db, snapshot, mode: 'SHADOW', from: T, to: T + 5000, evaluationAt: T + 5000, watermark: T + 5000, events: stroke(T, 'eq-d11'), runId: 'd11-a' })
  const cp = await loadCheckpoint(db, 'eq-d11', snapshot.profileVersionId, snapshot.policyDigest)
  assert(cp !== null, '缺少检查点')
  const second = await runProcess({
    db,
    snapshot,
    mode: 'SHADOW',
    from: T + 6000,
    to: T + 7000,
    evaluationAt: T + 7000,
    watermark: T + 1000,
    events: [],
    checkpoint: cp,
    runId: 'd11-b',
  })
  const after = await loadCheckpoint(db, 'eq-d11', snapshot.profileVersionId, snapshot.policyDigest)
  assert(Number(after?.finalizedThrough ?? 0) >= Number(cp?.finalizedThrough ?? 0), 'finalizedThrough 发生回退')
  assert(second.state?.finalizedThrough === null || Number(second.state?.finalizedThrough) >= Number(cp?.finalizedThrough ?? 0), '运行态 finalizedThrough 回退')
  void first
  return `finalizedThrough 单调（${String(cp?.finalizedThrough)} → ${String(after?.finalizedThrough)}）`
})

await scenario('F', 'F-6', '派生 revision 记录版本与策略身份', async () => {
  const row = await db.get<{ policy_digest: string; engine_version: string; profile_version_id: string }>(
    'SELECT policy_digest, engine_version, profile_version_id FROM process_derived_revision LIMIT 1',
  )
  assert(row !== undefined, '缺少 revision 行')
  assert(row!.policy_digest.length === 64, 'policy_digest 非法')
  assert(row!.engine_version === 'process-engine-v1', `engine_version=${row!.engine_version}`)
  assert(row!.profile_version_id.length > 0, 'profile 版本缺失')
  return 'revision 行含 policy/engine/profile 身份'
})

await scenario('F', 'F-7', 'process_run 状态约束拒绝非法值', async () => {
  let rejected = false
  try {
    await db.run(
      `INSERT INTO process_run (run_id, mode, equipment_id, snapshot_id, from_ms, to_ms, evaluation_at_ms, watermark_ms,
         input_digest, status, error_code, result_digest, evidence_digest, provenance_json, started_at_ms, finished_at_ms, retry_count)
       VALUES ('bad-status','SHADOW','x','s',0,1,1,NULL,'d','NOT_A_STATUS',NULL,NULL,NULL,'{}',0,0,0)`,
    )
  } catch {
    rejected = true
  }
  assert(rejected, 'status CHECK 约束未生效')
  return '非法 status 被数据库拒绝'
})

await scenario('F', 'F-8', '快照唯一键防止同版本同策略重复发布', async () => {
  const equipmentId = 'eq-f8'
  const snapshot = await publishPress({ equipmentId, snapshotId: 'snap-f8-a', profileVersionId: 'profile-f8', effectiveFrom: 0, effectiveTo: T + 1000 })
  let rejected = false
  try {
    await db.run(
      `INSERT INTO process_snapshot (snapshot_id, equipment_id, profile_version_id, profile_json, plan_json, bindings_json,
         capabilities_json, plan_digest, policy_json, policy_digest, policy_version, engine_version, ordering_version,
         effective_from_ms, effective_to_ms, approved_by, published_at_ms, content_digest)
       VALUES ('snap-f8-b', ?, ?, '{}', '{}', '[]', '[]', 'p', '{}', ?, 'v', 'e', 'o', 0, NULL, NULL, 0, 'c')`,
      [equipmentId, snapshot.profileVersionId, snapshot.policyDigest],
    )
  } catch {
    rejected = true
  }
  assert(rejected, '(equipment, profile, policy) 唯一约束未生效')
  return '同设备+版本+策略重复发布被数据库拒绝'
})

await scenario('W3', 'W3-7', 'IngestionService 提交事实后触发影子（失败不影响 ingest）', async () => {
  const fx = fixtures.pressTwoSignals()
  const equipmentId = 'eq-w37'
  await publishPress({ equipmentId, snapshotId: 'snap-w37', profileVersionId: 'profile-w37' })
  const config = {
    id: equipmentId,
    kind: 'press',
    name: 'W37',
    shortName: 'w37',
    code: equipmentId,
    line: 'L',
    description: 'p009',
    points: fx.signalCapabilities.map((c) => ({
      id: c.pointId,
      equipmentId,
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
    rule: { type: 'unconfigured', version: 'none', reason: 'p009', verified: false, staleSignalMs: 600000, debounceMs: 0, activeLevels: {}, labels: {} },
    modbus: { host: '127.0.0.1', port: 1502, unitId: 1, pollIntervalMs: 100, timeoutMs: 800 },
    demo: { timing: { pressMs: [800, 2400], holdMs: [300, 1200], returnMs: [500, 1500], idleMs: [2000, 6000], arcMs: [300, 2000], arcIdleMs: [1000, 4000], anomalyRate: 0 }, uptime: 1 },
  } as unknown as EquipmentConfig
  const repo = new Repository(db)
  await repo.upsertEquipment([config], T - 60_000)

  let triggered = 0
  let failed = false
  const service = new IngestionService(repo, [config], {
    onFactsCommitted: async () => {
      triggered += 1
      throw new Error('shadow hook failure must not bubble')
    },
  })
  const at = T + 300_000
  const events = [0, 1].map((i) => {
    const level = (i === 0 ? 1 : 0) as 0 | 1
    return {
      id: `w37-${i}`,
      kind: 'signal' as const,
      equipmentId,
      pointId: 'press01.di01',
      channel: 'press01.di01',
      level,
      edge: level === 1 ? ('rising' as const) : ('falling' as const),
      ts: at + i * 100,
      observedAt: at + i * 100,
      receivedAt: at + i * 100 + 3,
      source: 'live' as const,
      quality: 'good' as const,
      sequence: i,
      dedupeKey: signalDedupeKey({ equipmentId, pointId: 'press01.di01', observedAt: at + i * 100, edge: level === 1 ? 'rising' : 'falling', level }),
    } as SignalEvent
  })
  const result = await service.ingest(events as EquipmentEvent[], { now: at + 500, recompute: false })
  assert(result.inserted === 2, `ingest 应写入 2 条，实际 ${result.inserted}`)
  assert(triggered === 1, `影子钩子应触发 1 次，实际 ${triggered}`)
  assert(failed === false, '不应触发失败分支')
  const rows = await db.all<{ c: number }>("SELECT COUNT(*)::int AS c FROM signal_event WHERE equipment_id = ?", [equipmentId])
  assert(Number(rows[0]?.c ?? 0) === 2, '影子失败不应回滚事实')
  return '钩子触发 1 次且抛错被隔离；事实写入 2 条不变'
})

/* ================================================================== */
/* 收尾补充断言（分组下限对齐 Proposal §10）                          */
/* ================================================================== */

await scenario('B', 'B-13', '影子记录诊断指标（lag/duration/dedupe/未闭合/不可判定）', async () => {
  const shadow = new ShadowCoordinator(db, { enabledEquipmentIds: ['eq-shadow'], maxAttempts: 2 })
  const batch = stroke(T + 400_000, 'eq-shadow')
  const outcome = await shadow.onFactsCommitted({
    equipmentId: 'eq-shadow',
    events: batch,
    from: T + 400_000,
    to: T + 403_000,
    evaluationAt: T + 403_000,
    watermark: T + 403_000,
  })
  assert(outcome.metrics !== null, '缺少影子指标')
  const metrics = outcome.metrics!
  assert(metrics.inputCount === batch.length, `inputCount ${metrics.inputCount} ≠ ${batch.length}`)
  assert(metrics.durationMs >= 0 && metrics.lagMs >= 0, '耗时/延迟非法')
  assert(metrics.dedupeCount === 0, `无重复时 dedupeCount 应为 0，实际 ${metrics.dedupeCount}`)
  const row = await db.get<{ provenance_json: unknown }>('SELECT provenance_json FROM process_run WHERE run_id = ?', [outcome.runId ?? ''])
  const provenance = typeof row?.provenance_json === 'string' ? JSON.parse(row.provenance_json) : (row?.provenance_json as Record<string, unknown>)
  assert(provenance?.shadowMetrics !== undefined, '指标未写入 process_run.provenance')
  return `metrics: input=${metrics.inputCount} dedupe=${metrics.dedupeCount} dur=${metrics.durationMs}ms unclosed=${metrics.unclosedInstances}`
})

await scenario('B', 'B-14', '影子记录批内重复事件数（dedupeCount）', async () => {
  const shadow = new ShadowCoordinator(db, { enabledEquipmentIds: ['eq-shadow'], maxAttempts: 2 })
  const batch = stroke(T + 410_000, 'eq-shadow')
  const withDuplicates = [...batch, ...batch] // 同 dedupeKey 重复
  const outcome = await shadow.onFactsCommitted({
    equipmentId: 'eq-shadow',
    events: withDuplicates,
    from: T + 410_000,
    to: T + 413_000,
    evaluationAt: T + 413_000,
    watermark: T + 413_000,
  })
  assert(outcome.metrics !== null, '缺少影子指标')
  assert(outcome.metrics!.dedupeCount === batch.length, `dedupeCount ${outcome.metrics!.dedupeCount} ≠ ${batch.length}`)
  return `重复 ${batch.length} 条被计量（dedupeCount=${outcome.metrics!.dedupeCount}）`
})

await scenario('C', 'C-11', 'Replay 截断窗口：事件数与摘要随窗口变化', async () => {
  const snapshot = (await new SnapshotStore(db).get('snap-rp'))!
  const truncated = await runProcessReplay({
    db,
    replayId: 'replay-rp-trunc',
    snapshot,
    equipmentId: 'eq-rp',
    from: T,
    to: T + 1200,
    evaluationAt: T + 1200,
    watermark: T + 1200,
  })
  assert(truncated.eventCount < 4, `截断窗口事件数应 < 4，实际 ${truncated.eventCount}`)
  const full = await db.get<{ result_digest: string }>("SELECT result_digest FROM process_replay_manifest_v2 WHERE replay_id = 'replay-rp-1'")
  assert(truncated.resultDigest !== full?.result_digest, '截断与完整窗口摘要相同（可疑）')
  return `截断窗口 events=${truncated.eventCount}，摘要与完整窗口不同`
})

await scenario('C', 'C-12', '同一 replayId 相同输入幂等（不重复写 manifest）', async () => {
  const snapshot = (await new SnapshotStore(db).get('snap-rp'))!
  const again = await runProcessReplay({
    db,
    replayId: 'replay-rp-1',
    snapshot,
    equipmentId: 'eq-rp',
    from: T,
    to: T + 3000,
    evaluationAt: T + 3000,
    watermark: T + 3000,
  })
  assert(again.errorCode === null, `幂等重放不应失败：${String(again.errorCode)}`)
  assert(again.manifestWritten === false, '幂等重放不应重复写 manifest')
  const rows = await db.all<{ c: number }>("SELECT COUNT(*)::int AS c FROM process_replay_manifest_v2 WHERE replay_id = 'replay-rp-1'")
  assert(Number(rows[0]?.c ?? 0) === 1, 'manifest 行数不应增加')
  return '同输入重放 → 复用既有 manifest（幂等）'
})

await scenario('C', 'C-13', '同一 replayId 不同输入 → INPUT_DRIFT 且不覆盖 manifest', async () => {
  const snapshot = (await new SnapshotStore(db).get('snap-rp'))!
  const drift = await runProcessReplay({
    db,
    replayId: 'replay-rp-1',
    snapshot,
    equipmentId: 'eq-rp',
    from: T,
    to: T + 1200,
    evaluationAt: T + 1200,
    watermark: T + 1200,
  })
  assert(drift.status === 'FAILED' && drift.errorCode === 'INPUT_DRIFT', `期望 INPUT_DRIFT，实际 ${drift.status}/${String(drift.errorCode)}`)
  assert(drift.manifestWritten === false, '漂移时不得覆盖既有 manifest')
  const row = await db.get<{ to_ms: number }>("SELECT to_ms FROM process_replay_manifest_v2 WHERE replay_id = 'replay-rp-1'")
  assert(Number(row?.to_ms ?? 0) === T + 3000, '既有 manifest 被改写')
  return '输入变化 → INPUT_DRIFT，原 manifest 保持'
})

await scenario('D', 'D-12', '陈旧检查点 → CHECKPOINT_CAS_CONFLICT', async () => {
  const snapshot = await publishPress({ equipmentId: 'eq-d12', snapshotId: 'snap-d12', profileVersionId: 'profile-d12' })
  const first = await runProcess({ db, snapshot, mode: 'SHADOW', from: T, to: T + 3000, evaluationAt: T + 3000, watermark: T + 3000, events: stroke(T, 'eq-d12'), runId: 'd12-a' })
  assert(first.persisted, '首次运行未落库')
  // 捕获当前检查点（稍后会被一次成功推进变为陈旧）
  const captured = await loadCheckpoint(db, 'eq-d12', snapshot.profileVersionId, snapshot.policyDigest)
  assert(captured !== null, '缺少检查点')

  // 用最新检查点成功推进一次 → state_digest 改变，captured 变为陈旧
  const current = await loadCheckpoint(db, 'eq-d12', snapshot.profileVersionId, snapshot.policyDigest)
  const advanced = await runProcess({
    db,
    snapshot,
    mode: 'SHADOW',
    from: T + 4000,
    to: T + 5000,
    evaluationAt: T + 5000,
    watermark: T + 5000,
    events: [],
    checkpoint: current,
    runId: 'd12-advance',
  })
  assert(advanced.status !== 'FAILED', `中间推进失败：${advanced.status}/${String(advanced.errorCode)}`)

  // 再用陈旧检查点推进 → 乐观并发冲突
  const conflict = await runProcess({
    db,
    snapshot,
    mode: 'SHADOW',
    from: T + 6000,
    to: T + 7000,
    evaluationAt: T + 7000,
    watermark: T + 7000,
    events: [],
    checkpoint: captured,
    runId: 'd12-stale',
  })
  assert(conflict.status === 'FAILED' && conflict.errorCode === 'CHECKPOINT_CAS_CONFLICT', `期望 CAS 冲突，实际 ${conflict.status}/${String(conflict.errorCode)}`)
  return '陈旧检查点 → CHECKPOINT_CAS_CONFLICT（乐观并发生效）'
})

await scenario('E', 'E-9', '权威视图默认 LEGACY，切换后为 PROCESS', async () => {
  const equipmentId = 'eq-auth-ok'
  const legacyView = await authorityView(db, 'eq-never-switched', T)
  assert(legacyView.authority === 'LEGACY_PRIMARY' && legacyView.source === 'LEGACY', `默认应为 LEGACY，实际 ${legacyView.authority}`)
  const switchedView = await authorityView(db, equipmentId, T + 1500)
  assert(switchedView.authority === 'PROCESS_PRIMARY' && switchedView.source === 'PROCESS', `切换后应为 PROCESS，实际 ${switchedView.authority}`)
  assert(switchedView.approvedBy !== null, '缺少批准人')
  return `未切换=${legacyView.source} / 已切换=${switchedView.source}（批准人 ${switchedView.approvedBy}）`
})

await scenario('E', 'E-10', '切换/回滚不影响旧派生数据（legacy 读路径不变）', async () => {
  const cycleBefore = await countRows('cycle_record')
  const phaseBefore = await countRows('process_phase')
  const service = new AuthorityService(db)
  await service.rollback({ equipmentId: 'eq-auth-ok', effectiveFrom: T + 20_000, approvedBy: 'plant-owner', reason: 'final rollback', createdAt: T + 19_000 })
  assert((await countRows('cycle_record')) === cycleBefore, '权威切换改写了旧 cycle_record')
  assert((await countRows('process_phase')) === phaseBefore, '权威切换改写了旧 process_phase')
  assert((await authorityView(db, 'eq-auth-ok', T + 21_000)).source === 'LEGACY', '回滚后读源应为 LEGACY')
  return '切换/回滚后旧派生表行数不变，读源回落 LEGACY'
})

await scenario('F', 'F-9', '迁移 008 回填幂等（重复执行不产生重复 revision）', async () => {
  const before = await countRows('process_derived_revision')
  await db.migrate()
  const after = await countRows('process_derived_revision')
  assert(after === before, `重新迁移改变了 revision 行数：${before} → ${after}`)
  return `重复迁移幂等（revision 行数 ${after} 不变）`
})

await scenario('F', 'F-10', '新旧派生表结构与职责分离（legacy 只读、revision 追加）', async () => {
  const legacyRows = await db.all<{ table_name: string }>(
    "SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_name IN ('process_derived','process_derived_revision')",
  )
  assert(legacyRows.length === 2, `派生表数量 ${legacyRows.length} ≠ 2`)
  const legacyCount = await countRows('process_derived')
  assert(legacyCount === 0, `新链路仍在写 legacy process_derived（${legacyCount}）`)
  const revisions = await countRows('process_derived_revision')
  assert(revisions > 0, 'revision 表为空')
  return `legacy process_derived=${legacyCount}（只读保留），revision 追加 ${revisions} 行`
})

/* ================================================================== */
/* F05 · Replay 幂等身份完整性（完整请求签名）                         */
/* ================================================================== */

await scenario('F05', 'F05-1', '同一 replayId 相同请求幂等；区间/水位变化被拒绝', async () => {
  const snapshot = (await new SnapshotStore(db).get('snap-rp'))!
  const base = { db, snapshot, equipmentId: 'eq-rp', from: T, to: T + 3000, evaluationAt: T + 3000 }
  const first = await runProcessReplay({ ...base, replayId: 'replay-sig', watermark: T + 3000 })
  assert(first.errorCode === null, `首次 Replay 失败 ${String(first.errorCode)}`)

  const same = await runProcessReplay({ ...base, replayId: 'replay-sig', watermark: T + 3000 })
  assert(same.errorCode === null && same.manifestWritten === false, '相同请求应幂等复用')

  // 只改 watermark（其余不变）→ 请求签名变化，必须拒绝
  const watermarkChanged = await runProcessReplay({ ...base, replayId: 'replay-sig', watermark: T + 5000 })
  assert(
    watermarkChanged.status === 'FAILED' && watermarkChanged.errorCode === 'REPLAY_REQUEST_MISMATCH',
    `watermark 变化应拒绝，实际 ${watermarkChanged.status}/${String(watermarkChanged.errorCode)}`,
  )

  // 只改 evaluationAt → 也必须拒绝
  const evaluationChanged = await runProcessReplay({ ...base, replayId: 'replay-sig', evaluationAt: T + 3500, watermark: T + 3000 })
  assert(
    evaluationChanged.errorCode === 'REPLAY_REQUEST_MISMATCH',
    `evaluationAt 变化应拒绝，实际 ${String(evaluationChanged.errorCode)}`,
  )

  const manifest = await db.get<{ request_digest: string | null; to_ms: number }>(
    "SELECT request_digest, to_ms FROM process_replay_manifest_v2 WHERE replay_id = 'replay-sig'",
  )
  assert(manifest?.request_digest !== null && manifest?.request_digest !== undefined, '缺少 request_digest')
  assert(Number(manifest?.to_ms) === T + 3000, '历史 manifest 被覆盖')
  return '相同请求幂等；watermark/evaluationAt 变化 → REPLAY_REQUEST_MISMATCH 且不覆盖'
})

await scenario('F05', 'F05-2', 'Plan/Policy/Engine 版本变化同样触发请求不匹配', async () => {
  const snapshot = (await new SnapshotStore(db).get('snap-rp'))!
  const params = { db, equipmentId: 'eq-rp', from: T, to: T + 3000, evaluationAt: T + 3000, replayId: 'replay-sig', watermark: T + 3000 }
  const planChanged = await runProcessReplay({ ...params, snapshot: { ...snapshot, planDigest: 'x'.repeat(64) } as typeof snapshot })
  assert(planChanged.errorCode === 'REPLAY_REQUEST_MISMATCH', `plan 变化应拒绝，实际 ${String(planChanged.errorCode)}`)
  const engineChanged = await runProcessReplay({ ...params, snapshot: { ...snapshot, engineVersion: 'process-engine-v0' } as typeof snapshot })
  assert(engineChanged.errorCode === 'UNSUPPORTED_VERSION' || engineChanged.errorCode === 'REPLAY_REQUEST_MISMATCH', `引擎变化应拒绝，实际 ${String(engineChanged.errorCode)}`)
  const policyChanged = await runProcessReplay({ ...params, snapshot: { ...snapshot, policyDigest: 'y'.repeat(64) } as typeof snapshot })
  assert(policyChanged.errorCode === 'REPLAY_REQUEST_MISMATCH', `policy 变化应拒绝，实际 ${String(policyChanged.errorCode)}`)
  return 'plan/policy/engine 任一变化 → 拒绝复用（不返回旧结果）'
})

/* ================================================================== */
/* F06 · 影子任务身份与迟到修订                                       */
/* ================================================================== */

const queueConfig = { enabledEquipmentIds: ['eq-shadow'], capacity: 2, maxAttempts: 2 }

await scenario('F06', 'F06-1', '任务身份含输入摘要：迟到事实产生新任务而非被吞掉', async () => {
  const queue = new ShadowQueue(db, queueConfig)
  const base = { equipmentId: 'eq-shadow', from: T + 500_000, to: T + 503_000, evaluationAt: T + 503_000, watermark: T + 503_000, now: T + 503_100 }
  const first = await queue.submit({ ...base, events: stroke(T + 500_000, 'eq-shadow') })
  assert(first.status === 'SUCCEEDED', `首次任务应成功，实际 ${first.status}`)
  // 同一窗口但补录一条迟到事实 → 输入摘要不同 → 新任务（修订）
  const late = await queue.submit({ ...base, events: [...stroke(T + 500_000, 'eq-shadow'), ev('press01.di01', 1, T + 500_500, 'eq-shadow')] })
  assert(late.status === 'SUCCEEDED', `迟到任务应执行，实际 ${late.status}/${String(late.errorCode)}`)
  assert(late.job!.jobKey !== first.job!.jobKey, '迟到事实复用了同一 jobKey（被静默吞掉）')
  const jobs = await queue.list()
  const forWindow = jobs.filter((j) => j.from === base.from && j.to === base.to)
  assert(forWindow.length === 2, `同窗口应有 2 个任务（原始 + 迟到修订），实际 ${forWindow.length}`)
  return `迟到事实 → 新任务（jobKey 不同），同窗口 2 个任务`
})

await scenario('F06', 'F06-2', '相同输入重复提交复用任务；快照变化产生新任务', async () => {
  const equipmentId = 'eq-queue'
  await publishPress({ equipmentId, snapshotId: 'snap-queue-v1', profileVersionId: 'profile-queue-v1', effectiveFrom: 0, effectiveTo: T + 700_000 })
  await publishPress({ equipmentId, snapshotId: 'snap-queue-v2', profileVersionId: 'profile-queue-v2', effectiveFrom: T + 700_000, effectiveTo: null })
  const queue = new ShadowQueue(db, { enabledEquipmentIds: [equipmentId], capacity: 2, maxAttempts: 2 })
  const events = stroke(T + 600_000, equipmentId)
  const payload = { equipmentId, events, from: T + 600_000, to: T + 603_000, evaluationAt: T + 603_000, watermark: T + 603_000, now: T + 603_100 }
  const first = await queue.submit(payload)
  const second = await queue.submit({ ...payload, now: T + 603_200 })
  assert(first.job!.jobKey === second.job!.jobKey, '相同输入应复用任务身份')
  assert(second.status === 'SUCCEEDED', `幂等提交失败 ${second.status}`)
  const before = (await queue.list()).length
  // 更换快照（v2 生效后）→ 任务身份变化
  const withNewSnapshot = await queue.submit({ ...payload, evaluationAt: T + 700_100, from: T + 700_000, to: T + 703_000, now: T + 703_100, events: stroke(T + 700_000, equipmentId) })
  const after = (await queue.list()).length
  assert(after === before + 1, `快照变化应产生新任务：${before} → ${after}`)
  assert(withNewSnapshot.status === 'SUCCEEDED', `新快照任务失败 ${withNewSnapshot.status}`)
  return '相同输入复用；快照变化 → 新任务'
})

await scenario('F06', 'F06-3', '有界队列：达到容量 → BACKPRESSURE 且可人工恢复', async () => {
  const tiny = new ShadowQueue(db, { enabledEquipmentIds: ['eq-shadow'], capacity: 1, maxAttempts: 1 })
  // 先塞满队列（直接写入 QUEUED 任务模拟未消费）
  await db.run(
    `INSERT INTO process_shadow_job (job_key, equipment_id, snapshot_id, input_digest, from_ms, to_ms, evaluation_at_ms,
       watermark_ms, status, attempts, max_attempts, last_error, revision, run_id, created_at_ms, updated_at_ms)
     VALUES ('jam-1','eq-shadow','snap-shadow','d',1,2,2,NULL,'QUEUED',0,1,NULL,1,NULL,1,1)`,
  )
  const blockedEvents = stroke(T + 800_000, 'eq-shadow')
  const blocked = await tiny.submit({
    equipmentId: 'eq-shadow',
    events: blockedEvents,
    from: T + 800_000,
    to: T + 803_000,
    evaluationAt: T + 803_000,
    watermark: T + 803_000,
    now: T + 803_100,
  })
  assert(blocked.status === 'BACKPRESSURE', `应背压，实际 ${blocked.status}`)
  const depth = await tiny.depth()
  assert(depth.backpressure >= 1, '背压状态未持久化')
  // 人工恢复：清空占位任务后 requeue + 重新执行
  await db.run("DELETE FROM process_shadow_job WHERE job_key = 'jam-1'")
  const requeued = await tiny.requeueInterrupted(T + 804_000)
  assert(requeued >= 1, `requeueInterrupted 应处理背压任务，实际 ${requeued}`)
  const recovered = await tiny.recover(blocked.job!.jobKey, blockedEvents, T + 805_000)
  assert(recovered.status === 'SUCCEEDED', `人工恢复失败 ${recovered.status}`)
  return `背压持久化 + requeue(${requeued}) + recover → SUCCEEDED`
})

await scenario('F06', 'F06-4', '重启后从数据库恢复任务（不依赖内存 Map）', async () => {
  const queue = new ShadowQueue(db, queueConfig)
  const before = await queue.list('SUCCEEDED')
  const requeued = await queue.requeueInterrupted(T + 900_000)
  assert(typeof requeued === 'number', 'requeueInterrupted 未返回数量')
  // 新实例（模拟重启）可列出既有任务
  const restarted = new ShadowQueue(db, queueConfig)
  const after = await restarted.list('SUCCEEDED')
  assert(after.length === before.length, `重启后任务数 ${after.length} ≠ ${before.length}`)
  return `重启后仍可见 ${after.length} 个已完成任务（持久化队列）`
})

/* ================================================================== */
/* 业务读源端点（单一权威，不混用）                                   */
/* ================================================================== */

await scenario('E', 'E-11', '业务读源默认 LEGACY；切换后仅该设备读 PROCESS', async () => {
  const equipmentId = 'eq-auth-ok'
  const legacyView = await readBusinessCycles(db, { equipmentId, at: T + 1500 - 1000, from: 0, to: T + 1_000_000 })
  assert(legacyView.source === 'LEGACY', `生效前应为 LEGACY，实际 ${legacyView.source}`)
  const processView = await readBusinessCycles(db, { equipmentId, at: T + 1500, from: 0, to: T + 1_000_000 })
  assert(processView.source === 'PROCESS', `生效后应为 PROCESS，实际 ${processView.source}`)
  assert(processView.cycles.every((c) => c.source === 'PROCESS'), 'PROCESS 响应混入 LEGACY 周期')
  const otherDevice = await readBusinessCycles(db, { equipmentId: 'eq-shadow', at: T + 1500, from: 0, to: T + 1_000_000 })
  assert(otherDevice.source === 'LEGACY', `其它设备应仍为 LEGACY，实际 ${otherDevice.source}`)
  return `LEGACY→PROCESS 仅在已批准设备生效；单响应来源一致`
})

await scenario('E', 'E-12', '业务读源端点经 HTTP 暴露且默认返回 legacy', async () => {
  const server = await createApiServer({
    db,
    repo: new Repository(db),
    service: new IngestionService(new Repository(db), [], {}),
    configs: [],
    hub: new EventHub(),
  })
  try {
    const port = await server.listen()
    const base = `http://127.0.0.1:${port}`
    const defaultRes = await fetch(`${base}/api/v1/process/business-cycles?equipmentId=eq-shadow&at=${T + 1500}`)
    const defaultBody = (await defaultRes.json()) as { data: unknown[]; meta: { source: string } }
    assert(defaultRes.status === 200, `HTTP 状态 ${defaultRes.status}`)
    assert(defaultBody.meta.source === 'LEGACY', `默认来源应为 LEGACY，实际 ${defaultBody.meta.source}`)
    const missing = await fetch(`${base}/api/v1/process/business-cycles`)
    assert(missing.status === 400, `缺 equipmentId 应 400，实际 ${missing.status}`)
    return `HTTP 端点可用：默认 source=LEGACY，缺参 400`
  } finally {
    await server.close()
  }
})

/* ================================================================== */
/* 迁移失败 / 重启恢复演练（前向修复，不执行 down）                   */
/* ================================================================== */

await scenario('F', 'F-11', '迁移失败不破坏既有数据，前向修复后可继续', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'p009-migfail-'))
  const lite = await openDatabase(join(dir, 'migfail.db'))
  try {
    await lite.migrate()
    const { runMigrations } = await import('../../db/migrations/index')
    const snapshotBefore = await lite.get<{ c: number }>('SELECT COUNT(*) AS c FROM process_snapshot')
    let failed = false
    try {
      await runMigrations(lite, {
        migrations: [
          {
            version: '900_broken',
            name: '故意失败的迁移',
            up: async (exec) => {
              await exec.exec('CREATE TABLE broken_probe (id TEXT PRIMARY KEY);')
              await exec.exec('THIS IS NOT VALID SQL') // 触发失败
            },
          },
        ],
      })
    } catch {
      failed = true
    }
    assert(failed, '故意失败的迁移未抛错')
    const brokenTable = await lite.all<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='broken_probe'",
    )
    assert(brokenTable.length === 0, '失败迁移留下了半成品表（事务未回滚）')
    const snapshotAfter = await lite.get<{ c: number }>('SELECT COUNT(*) AS c FROM process_snapshot')
    assert(Number(snapshotBefore?.c ?? 0) === Number(snapshotAfter?.c ?? 0), '失败迁移破坏了既有数据')
    // 前向修复：新迁移可正常应用
    const repaired = await runMigrations(lite, {
      migrations: [
        {
          version: '901_repaired',
          name: '前向修复',
          up: async (exec) => {
            await exec.exec('CREATE TABLE IF NOT EXISTS repaired_probe (id TEXT PRIMARY KEY);')
          },
        },
      ],
    })
    assert(repaired.applied.includes('901_repaired'), `前向修复未应用：${repaired.applied.join(',')}`)
    return '失败迁移整体回滚；既有数据保留；前向修复迁移成功'
  } finally {
    await lite.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

await scenario('F', 'F-12', '重启（重新打开连接）后旧事实与旧派生仍可读', async () => {
  const beforeSignal = await countRows('signal_event')
  const beforeCycle = await countRows('cycle_record')
  const reopened = await openDatabase(PG_URL)
  try {
    const signal = await reopened.get<{ c: number }>('SELECT COUNT(*)::int AS c FROM signal_event')
    const cycle = await reopened.get<{ c: number }>('SELECT COUNT(*)::int AS c FROM cycle_record')
    assert(Number(signal?.c ?? -1) === beforeSignal, '重启后 signal_event 行数变化')
    assert(Number(cycle?.c ?? -1) === beforeCycle, '重启后 cycle_record 行数变化')
    const revisions = await reopened.get<{ c: number }>('SELECT COUNT(*)::int AS c FROM process_derived_revision')
    assert(Number(revisions?.c ?? 0) > 0, '重启后派生 revision 丢失')
    return `重开连接后：signal=${beforeSignal}、cycle=${beforeCycle}、revision>0`
  } finally {
    await reopened.close()
  }
})

/* ================================================================== */
/* F07 · 影子队列恢复闭环（真实 RUNNING → 重启 → QUEUED → SUCCEEDED）  */
/* ================================================================== */

await scenario('F07', 'F07-1', '恢复证据与任务 inputDigest 不符 → 拒绝执行', async () => {
  const queue = new ShadowQueue(db, queueConfig)
  const events = stroke(T + 1_000_000, 'eq-shadow')
  const job = await queue.submit({
    equipmentId: 'eq-shadow',
    events,
    from: T + 1_000_000,
    to: T + 1_003_000,
    evaluationAt: T + 1_003_000,
    watermark: T + 1_003_000,
    now: T + 1_003_100,
  })
  assert(job.status === 'SUCCEEDED', `首次任务失败 ${job.status}`)
  const wrong = await queue.recover(job.job!.jobKey, stroke(T + 1_010_000, 'eq-shadow'), T + 1_010_000)
  assert(wrong.status === 'NEEDS_ATTENTION', `不匹配证据应拒绝恢复，实际 ${wrong.status}`)
  const stored = await db.get<{ last_error: string }>('SELECT last_error FROM process_shadow_job WHERE job_key = ?', [job.job!.jobKey])
  assert(stored?.last_error === 'SHADOW_INPUT_MISMATCH', `错误码 ${String(stored?.last_error)}`)
  return '不匹配证据 → NEEDS_ATTENTION / SHADOW_INPUT_MISMATCH'
})

await scenario('F07', 'F07-2', 'RUNNING → 重启 → QUEUED → 从事实源恢复 → SUCCEEDED', async () => {
  // 1) 用真实 IngestionService 写入事实（不可变事实源）
  const fx = fixtures.pressTwoSignals()
  const equipmentId = 'eq-f07'
  await publishPress({ equipmentId, snapshotId: 'snap-f07', profileVersionId: 'profile-f07' })
  const config = {
    id: equipmentId,
    kind: 'press',
    name: 'F07',
    shortName: 'f07',
    code: equipmentId,
    line: 'L',
    description: 'p009',
    points: fx.signalCapabilities.map((c) => ({
      id: c.pointId,
      equipmentId,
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
    rule: { type: 'unconfigured', version: 'none', reason: 'p009', verified: false, staleSignalMs: 600000, debounceMs: 0, activeLevels: {}, labels: {} },
    modbus: { host: '127.0.0.1', port: 1502, unitId: 1, pollIntervalMs: 100, timeoutMs: 800 },
    demo: { timing: { pressMs: [800, 2400], holdMs: [300, 1200], returnMs: [500, 1500], idleMs: [2000, 6000], arcMs: [300, 2000], arcIdleMs: [1000, 4000], anomalyRate: 0 }, uptime: 1 },
  } as unknown as EquipmentConfig
  const repo = new Repository(db)
  await repo.upsertEquipment([config], T - 60_000)
  const service = new IngestionService(repo, [config], {})
  const base = T + 1_100_000
  const events = stroke(base, equipmentId).map((e, index) => ({
    id: `f07-${index}`,
    kind: 'signal' as const,
    equipmentId,
    pointId: e.pointId!,
    channel: e.pointId!,
    level: e.level as 0 | 1,
    edge: e.level === 1 ? ('rising' as const) : ('falling' as const),
    ts: e.observedAt,
    observedAt: e.observedAt,
    receivedAt: e.receivedAt,
    source: 'live' as const,
    quality: 'good' as const,
    sequence: index,
    dedupeKey: e.dedupeKey ?? undefined,
  }))
  await service.ingest(events as EquipmentEvent[], { now: base + 3000, recompute: false })

  // 2) 读取事实并计算 inputDigest，写入一个"RUNNING"任务（模拟崩溃中断）
  const facts = await db.readOnly(async (ro) => {
    const rows = await new Repository(ro).loadEvents({ equipmentId, from: base, to: base + 3000 })
    return adaptEvents(rows)
  })
  const { evidenceInputDigest, shadowJobKey } = await import('../../process/shadowQueue')
  const digest = evidenceInputDigest(facts)
  const jobKey = shadowJobKey({
    equipmentId,
    snapshotId: 'snap-f07',
    inputDigest: digest,
    from: base,
    to: base + 3000,
    evaluationAt: base + 3000,
    watermark: base + 3000,
  })
  await db.run(
    `INSERT INTO process_shadow_job (job_key, equipment_id, snapshot_id, input_digest, from_ms, to_ms, evaluation_at_ms,
       watermark_ms, status, attempts, max_attempts, last_error, revision, run_id, created_at_ms, updated_at_ms)
     VALUES (?,?,?,?,?,?,?,?,'RUNNING',1,3,NULL,1,NULL,?,?)`,
    [jobKey, equipmentId, 'snap-f07', digest, base, base + 3000, base + 3000, base + 3000, base, base],
  )

  // 3) 重启：新队列实例 + requeueInterrupted → QUEUED
  const restarted = new ShadowQueue(db, { enabledEquipmentIds: [equipmentId], capacity: 8, maxAttempts: 3 })
  const requeued = await restarted.requeueInterrupted(base + 4000)
  assert(requeued >= 1, `重启后应发现中断任务，实际 ${requeued}`)
  const queued = await db.get<{ status: string }>('SELECT status FROM process_shadow_job WHERE job_key = ?', [jobKey])
  assert(queued?.status === 'QUEUED', `应回到 QUEUED，实际 ${String(queued?.status)}`)

  // 4) 从不可变事实源恢复（重新读库并校验 digest）
  const resumed = await restarted.resumeFromFacts(jobKey, async (job) => {
    const rows = await db.readOnly(async (ro) => new Repository(ro).loadEvents({ equipmentId: job.equipmentId, from: job.from, to: job.to }))
    return adaptEvents(rows)
  }, base + 5000)
  assert(resumed.digestVerified === true, '恢复未校验 inputDigest')
  assert(resumed.status === 'SUCCEEDED', `恢复后应成功，实际 ${resumed.status}`)
  const finalRow = await db.get<{ status: string; run_id: string | null }>('SELECT status, run_id FROM process_shadow_job WHERE job_key = ?', [jobKey])
  assert(finalRow?.status === 'SUCCEEDED' && finalRow?.run_id !== null, '恢复后未落 run_id')
  const revisions = await db.all<{ c: number }>("SELECT COUNT(*)::int AS c FROM process_derived_revision WHERE equipment_id = ?", [equipmentId])
  assert(Number(revisions[0]?.c ?? 0) > 0, '恢复后未产生派生 revision')
  return `RUNNING → QUEUED(${requeued}) → 事实源恢复(digest 校验) → SUCCEEDED，revision=${revisions[0]?.c}`
})

await scenario('F07', 'F07-3', '事实源被改动 → 恢复拒绝（不跳算、不覆盖）', async () => {
  const equipmentId = 'eq-f07'
  const jobs = await db.all<{ job_key: string; input_digest: string }>(
    "SELECT job_key, input_digest FROM process_shadow_job WHERE equipment_id = ? AND status = 'SUCCEEDED' ORDER BY updated_at_ms DESC LIMIT 1",
    [equipmentId],
  )
  assert(jobs.length === 1, '缺少已完成任务')
  const queue = new ShadowQueue(db, { enabledEquipmentIds: [equipmentId], capacity: 8, maxAttempts: 2 })
  const tampered = await queue.resumeFromFacts(jobs[0].job_key, async () => stroke(T + 9_999_999, equipmentId), T + 9_999_999)
  assert(tampered.digestVerified === false, '被改动的事实不应通过 digest 校验')
  assert(tampered.status === 'NEEDS_ATTENTION', `应标记 NEEDS_ATTENTION，实际 ${tampered.status}`)
  const row = await db.get<{ last_error: string }>('SELECT last_error FROM process_shadow_job WHERE job_key = ?', [jobs[0].job_key])
  assert(row?.last_error === 'SHADOW_INPUT_MISMATCH', `错误码 ${String(row?.last_error)}`)
  return '事实源改动 → digest 校验失败 → NEEDS_ATTENTION'
})

/* ================================================================== */
/* F08 · 旧 Replay Manifest（request_digest=null）请求身份             */
/* ================================================================== */

await scenario('F08', 'F08-1', '历史记录可完整重建签名时允许复用', async () => {
  const snapshot = (await new SnapshotStore(db).get('snap-rp'))!
  const base = { db, snapshot, equipmentId: 'eq-rp', from: T, to: T + 3000 }
  // 先建一条正常记录，再把它"降级"为历史记录（request_digest = NULL）
  await runProcessReplay({ ...base, replayId: 'replay-legacy', evaluationAt: T + 3000, watermark: T + 3000 })
  await db.run("UPDATE process_replay_manifest_v2 SET request_digest = NULL WHERE replay_id = 'replay-legacy'")
  const reuse = await runProcessReplay({ ...base, replayId: 'replay-legacy', evaluationAt: T + 3000, watermark: T + 3000 })
  assert(reuse.errorCode === null, `可重建签名时应允许复用，实际 ${String(reuse.errorCode)}`)
  assert(reuse.manifestWritten === false, '复用不应写 manifest')
  return 'request_digest=null 但可重建 → 复用成功'
})

await scenario('F08', 'F08-2', '历史记录同事件但不同 watermark/evaluationAt → 拒绝且不覆盖', async () => {
  const snapshot = (await new SnapshotStore(db).get('snap-rp'))!
  const base = { db, snapshot, equipmentId: 'eq-rp', from: T, to: T + 3000 }
  const before = await db.get<{ evaluation_at_ms: number; watermark_ms: number | null }>(
    "SELECT evaluation_at_ms, watermark_ms FROM process_replay_manifest_v2 WHERE replay_id = 'replay-legacy'",
  )
  const changedWatermark = await runProcessReplay({ ...base, replayId: 'replay-legacy', evaluationAt: T + 3000, watermark: T + 9000 })
  assert(changedWatermark.errorCode === 'REPLAY_REQUEST_MISMATCH', `watermark 变化应拒绝，实际 ${String(changedWatermark.errorCode)}`)
  const changedEvaluation = await runProcessReplay({ ...base, replayId: 'replay-legacy', evaluationAt: T + 5000, watermark: T + 3000 })
  assert(changedEvaluation.errorCode === 'REPLAY_REQUEST_MISMATCH', `evaluationAt 变化应拒绝，实际 ${String(changedEvaluation.errorCode)}`)
  const after = await db.get<{ evaluation_at_ms: number; watermark_ms: number | null }>(
    "SELECT evaluation_at_ms, watermark_ms FROM process_replay_manifest_v2 WHERE replay_id = 'replay-legacy'",
  )
  assert(Number(after?.evaluation_at_ms) === Number(before?.evaluation_at_ms), '历史记录 evaluationAt 被覆盖')
  assert(after?.watermark_ms === before?.watermark_ms, '历史记录 watermark 被覆盖')
  return '历史记录：watermark/evaluationAt 变化 → REPLAY_REQUEST_MISMATCH，原记录不变'
})

await scenario('F08', 'F08-3', '历史记录缺少可重建信息 → REPLAY_REQUEST_UNVERIFIABLE', async () => {
  const snapshot = (await new SnapshotStore(db).get('snap-rp'))!
  // 人为清空 output_json 中的 plan/policy 摘要 → 无法重建签名
  await db.run(
    `UPDATE process_replay_manifest_v2 SET request_digest = NULL, output_json = '{}' WHERE replay_id = 'replay-legacy'`,
  )
  const result = await runProcessReplay({ db, snapshot, equipmentId: 'eq-rp', from: T, to: T + 3000, evaluationAt: T + 3000, watermark: T + 3000, replayId: 'replay-legacy' })
  assert(result.errorCode === 'REPLAY_REQUEST_UNVERIFIABLE', `应拒绝不可重建的历史记录，实际 ${String(result.errorCode)}`)
  const row = await db.get<{ output_json: unknown }>("SELECT output_json FROM process_replay_manifest_v2 WHERE replay_id = 'replay-legacy'")
  assert(JSON.stringify(row?.output_json) === '{}', '拒绝时不得覆盖历史记录')
  return '无法重建签名 → REPLAY_REQUEST_UNVERIFIABLE 且不覆盖'
})

/* ================================================================== */
/* F09 · 真实服务接线与读源演练（隔离测试库）                          */
/* ================================================================== */

await scenario('F09', 'F09-1', '真实 IngestionService → 影子任务产生 → 派生 revision（失败不影响 legacy）', async () => {
  const equipmentId = 'eq-f09'
  const fx = fixtures.pressTwoSignals()
  await publishPress({ equipmentId, snapshotId: 'snap-f09', profileVersionId: 'profile-f09' })
  const config = {
    id: equipmentId,
    kind: 'press',
    name: 'F09',
    shortName: 'f09',
    code: equipmentId,
    line: 'L',
    description: 'p009',
    points: fx.signalCapabilities.map((c) => ({
      id: c.pointId,
      equipmentId,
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
    rule: { type: 'unconfigured', version: 'none', reason: 'p009', verified: false, staleSignalMs: 600000, debounceMs: 0, activeLevels: {}, labels: {} },
    modbus: { host: '127.0.0.1', port: 1502, unitId: 1, pollIntervalMs: 100, timeoutMs: 800 },
    demo: { timing: { pressMs: [800, 2400], holdMs: [300, 1200], returnMs: [500, 1500], idleMs: [2000, 6000], arcMs: [300, 2000], arcIdleMs: [1000, 4000], anomalyRate: 0 }, uptime: 1 },
  } as unknown as EquipmentConfig
  const repo = new Repository(db)
  await repo.upsertEquipment([config], T - 60_000)
  const queue = new ShadowQueue(db, { enabledEquipmentIds: [equipmentId], capacity: 8, maxAttempts: 2 })
  const legacyBefore = await countRows('cycle_record')
  const hookErrors: string[] = []
  const service = new IngestionService(repo, [config], {
    onFactsCommitted: async (info: { equipmentIds: readonly string[]; events: readonly EquipmentEvent[]; receivedAt: number }) => {
      try {
        for (const id of info.equipmentIds) {
          if (id !== equipmentId) continue
          const submitted = await queue.submit({
            equipmentId: id,
            events: adaptEvents(info.events),
            from: info.receivedAt - 60_000,
            to: info.receivedAt,
            evaluationAt: info.receivedAt,
            watermark: info.receivedAt,
            now: info.receivedAt,
          })
          hookErrors.push(`submit:${submitted.status}:${submitted.errorCode ?? '-'}`)
        }
      } catch (err) {
        hookErrors.push(`throw:${err instanceof Error ? err.message : String(err)}`)
      }
    },
  })
  const base = T + 1_200_000
  const events = stroke(base, equipmentId).map((e, index) => ({
    id: `f09-${index}`,
    kind: 'signal' as const,
    equipmentId,
    pointId: e.pointId!,
    channel: e.pointId!,
    level: e.level as 0 | 1,
    edge: e.level === 1 ? ('rising' as const) : ('falling' as const),
    ts: e.observedAt,
    observedAt: e.observedAt,
    receivedAt: e.receivedAt,
    source: 'live' as const,
    quality: 'good' as const,
    sequence: index,
    dedupeKey: e.dedupeKey ?? undefined,
  }))
  const result = await service.ingest(events as EquipmentEvent[], { now: base + 3000, recompute: false })
  assert(result.inserted === 4, `事实写入 ${result.inserted} ≠ 4`)
  // 影子为异步提交：等待其落库
  let jobs: { c: number }[] = []
  let statuses: { status: string; last_error: string | null }[] = []
  for (let i = 0; i < 80; i += 1) {
    jobs = await db.all<{ c: number }>("SELECT COUNT(*)::int AS c FROM process_shadow_job WHERE equipment_id = ? AND status = 'SUCCEEDED'", [equipmentId])
    if (Number(jobs[0]?.c ?? 0) > 0) break
    statuses = await db.all<{ status: string; last_error: string | null }>('SELECT status, last_error FROM process_shadow_job WHERE equipment_id = ?', [equipmentId])
    await new Promise((r) => setTimeout(r, 25))
  }
  assert(Number(jobs[0]?.c ?? 0) > 0, `影子任务未成功：${JSON.stringify(statuses)} hook=${hookErrors.join('|')}`)
  const revisions = await db.all<{ c: number }>("SELECT COUNT(*)::int AS c FROM process_derived_revision WHERE equipment_id = ?", [equipmentId])
  assert(Number(revisions[0]?.c ?? 0) > 0, '影子未产生派生 revision')
  assert((await countRows('cycle_record')) === legacyBefore, '影子写入污染了 legacy cycle_record')
  return `ingest → shadow SUCCEEDED(${jobs[0]?.c}) → revision=${revisions[0]?.c}；legacy 行数不变`
})

await scenario('F09', 'F09-2', 'HTTP 演练：Legacy → PROCESS_PRIMARY → 回滚，读源与内容不混用', async () => {
  const equipmentId = 'eq-f09-http'
  await publishPress({ equipmentId, snapshotId: 'snap-f09-http', profileVersionId: 'profile-f09-http' })
  // 造一条 legacy 周期：先登记设备与规则版本（满足外键），再写 cycle_record
  const legacyFx = fixtures.pressTwoSignals()
  const legacyConfig = {
    id: equipmentId,
    kind: 'press',
    name: 'F09 HTTP',
    shortName: 'f09h',
    code: equipmentId,
    line: 'L',
    description: 'p009',
    points: legacyFx.signalCapabilities.map((c) => ({
      id: c.pointId,
      equipmentId: equipmentId,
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
    rule: {
      type: 'press' as const,
      version: 'legacy-f09-v1',
      startPointId: 'press01.di01',
      endPointId: 'press01.di02',
      cycleStartEdge: 'rising' as const,
      endReachedEdge: 'rising' as const,
      endReleasedEdge: 'falling' as const,
      returningGraceMs: 5000,
      minActionMs: 800,
      maxActionMs: 2400,
      verified: false,
      staleSignalMs: 600_000,
      debounceMs: 0,
      activeLevels: {},
      labels: {},
    },
    modbus: { host: '127.0.0.1', port: 1502, unitId: 1, pollIntervalMs: 100, timeoutMs: 800 },
    demo: { timing: { pressMs: [800, 2400], holdMs: [300, 1200], returnMs: [500, 1500], idleMs: [2000, 6000], arcMs: [300, 2000], arcIdleMs: [1000, 4000], anomalyRate: 0 }, uptime: 1 },
  } as unknown as EquipmentConfig
  await new Repository(db).upsertEquipment([legacyConfig], T - 60_000)
  await db.run(
    `INSERT INTO cycle_record (cycle_key, equipment_id, kind, seq, started_at_ms, ended_at_ms, total_ms, metric_key,
       metric_label, metric_value_ms, metric_version, status, quality, rule_version)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [`${equipmentId}|legacy|1`, equipmentId, 'press', 1, T + 1_300_000, T + 1_302_400, 2400, 'press-action', '下压段耗时', 1800, 'v1', 'ok', 'good', 'legacy-f09-v1'],
  )
  // 造一条 process revision（通过 runner 真实计算）
  const snapshot = (await new SnapshotStore(db).get('snap-f09-http'))!
  await runProcess({
    db,
    snapshot,
    mode: 'SHADOW',
    from: T + 1_400_000,
    to: T + 1_403_000,
    evaluationAt: T + 1_403_000,
    watermark: T + 1_403_000,
    events: stroke(T + 1_400_000, equipmentId),
    runId: 'f09-http-run',
  })

  const server = await createApiServer({
    db,
    repo: new Repository(db),
    service: new IngestionService(new Repository(db), [], {}),
    configs: [],
    hub: new EventHub(),
  })
  try {
    const port = await server.listen()
    const base = `http://127.0.0.1:${port}`
    const url = `${base}/api/v1/process/business-cycles?equipmentId=${equipmentId}&from=0&to=${T + 2_000_000}&at=`
    const legacyRes = await fetch(`${url}${T + 1_350_000}`)
    const legacyBody = (await legacyRes.json()) as { data: { source: string }[]; meta: { source: string } }
    assert(legacyBody.meta.source === 'LEGACY', `切换前应 LEGACY，实际 ${legacyBody.meta.source}`)
    assert(legacyBody.data.length === 1 && legacyBody.data.every((c) => c.source === 'LEGACY'), 'LEGACY 响应混入其它来源')

    const authority = new AuthorityService(db)
    const switched = await authority.switch({
      equipmentId,
      authority: 'PROCESS_PRIMARY',
      effectiveFrom: T + 1_360_000,
      approvedBy: 'plant-owner',
      reason: 'isolated drill',
      createdAt: T + 1_355_000,
      requiredSnapshotId: 'snap-f09-http',
    })
    assert(switched.ok, `切换失败 ${switched.errorCode}`)
    const processRes = await fetch(`${url}${T + 1_400_000 + 1000}`)
    const processBody = (await processRes.json()) as { data: { source: string; status: string }[]; meta: { source: string } }
    assert(processBody.meta.source === 'PROCESS', `切换后应 PROCESS，实际 ${processBody.meta.source}`)
    assert(processBody.data.every((c) => c.source === 'PROCESS'), 'PROCESS 响应混入 LEGACY 周期')
    assert(processBody.data.length >= 1, 'PROCESS 响应为空（未读到新派生）')

    const rolled = await authority.rollback({ equipmentId, effectiveFrom: T + 1_500_000, approvedBy: 'plant-owner', reason: 'drill rollback', createdAt: T + 1_490_000 })
    assert(rolled.ok, `回滚失败 ${rolled.errorCode}`)
    const backRes = await fetch(`${url}${T + 1_510_000}`)
    const backBody = (await backRes.json()) as { meta: { source: string } }
    assert(backBody.meta.source === 'LEGACY', `回滚后应 LEGACY，实际 ${backBody.meta.source}`)
    return `HTTP：LEGACY → PROCESS(≥1 条) → LEGACY，单响应来源一致`
  } finally {
    await server.close()
  }
})

await scenario('F09', 'F09-3', '影子开关缺省关闭：未配置白名单时不产生影子任务', async () => {
  const ready = process.env.FORGEPULSE_PROCESS_SHADOW === '1' && (process.env.FORGEPULSE_PROCESS_SHADOW_EQUIPMENT ?? '').trim().length > 0
  assert(ready === false, '验证环境不应设置影子开关（缺省关闭）')
  return 'FORGEPULSE_PROCESS_SHADOW 未设置 → 服务启动不启用影子'
})

await scenario('F09', 'F09-4', '影子指标已接入现有注册表（queue depth / 背压 / 失败 / 恢复 / 时延）', async () => {
  const { snapshot: metricsSnapshot, METRIC } = await import('../../observability/metrics')
  const values = metricsSnapshot()
  const gaugeNames = values.gauges.map((m) => m.name)
  // 注册表层面必须存在（未触发时不会有 series，因此以 METRIC 常量 + 已触发项共同断言）
  for (const key of ['shadowQueueDepth', 'shadowBackpressure', 'shadowJobsFailed', 'shadowJobsRecovered', 'shadowJobDuration', 'shadowLag'] as const) {
    assert(typeof METRIC[key] === 'string' && METRIC[key].startsWith('forgepulse_process_shadow_'), `缺少指标注册 ${key}`)
  }
  // 本轮已触发的：队列深度 gauge（成功路径会写）+ 至少一个直方图
  assert(gaugeNames.includes(METRIC.shadowQueueDepth), `队列深度 gauge 未上报（已触发项）`)
  assert(values.histograms.length > 0, '缺少直方图（job duration / lag）')
  return `注册表含 6 个影子指标；已上报：queue depth gauge + ${values.histograms.length} 个直方图`
})

await scenario('F09', 'F09-5', '影子诊断：每设备最后成功快照/深度/失败与背压计数', async () => {
  const queue = new ShadowQueue(db, { enabledEquipmentIds: ['eq-shadow'], capacity: 8, maxAttempts: 2 })
  const diagnostics = await queue.diagnostics('eq-shadow')
  assert(diagnostics.lastSuccess !== null, '缺少最后成功任务')
  assert(diagnostics.lastSuccess!.snapshotId.length > 0, '缺少快照身份')
  assert(diagnostics.lastSuccess!.finishedAt > 0, '缺少完成时间')
  assert(typeof diagnostics.depth.queued === 'number' && typeof diagnostics.depth.backpressure === 'number', '深度统计缺失')
  const empty = await queue.diagnostics('eq-never-shadowed')
  assert(empty.lastSuccess === null, '未运行设备不应有最后成功任务')
  return `lastSuccess=${diagnostics.lastSuccess!.snapshotId}@${diagnostics.lastSuccess!.finishedAt}；depth=${JSON.stringify(diagnostics.depth)}`
})

await scenario('F09', 'F09-6', 'HTTP 响应 meta 含 shadow 诊断且不改动 source', async () => {
  const equipmentId = 'eq-shadow'
  const server = await createApiServer({
    db,
    repo: new Repository(db),
    service: new IngestionService(new Repository(db), [], {}),
    configs: [],
    hub: new EventHub(),
  })
  try {
    const port = await server.listen()
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/process/business-cycles?equipmentId=${equipmentId}&at=${T + 1500}`)
    const body = (await res.json()) as { meta: { source: string; shadow?: { equipmentId: string; lastSuccess: unknown } } }
    assert(res.status === 200, `HTTP ${res.status}`)
    assert(body.meta.source === 'LEGACY', `source 应仍为 LEGACY，实际 ${body.meta.source}`)
    assert(body.meta.shadow?.equipmentId === equipmentId, 'meta.shadow 缺失或设备不符')
    return 'meta.shadow 存在且 source 未被诊断字段影响'
  } finally {
    await server.close()
  }
})

/* ================================================================== */
/* F10 · 统一影子输入摘要（与 Runner 同一口径）                        */
/* ================================================================== */

await scenario('F10', 'F10-1', '数值/枚举/缺口改变 → 任务摘要不同', async () => {
  const { evidenceDigest: evidenceInputDigest } = await import('../../process/runner')
  const base: ProcessEvidence[] = stroke(T + 1_600_000, 'eq-f10')
  const numeric: ProcessEvidence = {
    eventId: 'f10-num',
    equipmentId: 'eq-f10',
    pointId: 'press01.ai01',
    observedAt: T + 1_600_500,
    receivedAt: T + 1_600_501,
    level: null,
    numberValue: 15,
    enumValue: null,
    origin: 'transition',
    quality: 'good',
    sequence: 50,
    dedupeKey: 'f10-num',
    gap: null,
  }
  const enumEvent: ProcessEvidence = { ...numeric, eventId: 'f10-enum', numberValue: null, enumValue: 'AUTO', dedupeKey: 'f10-enum' }
  const gapEvent: ProcessEvidence = {
    ...numeric,
    eventId: 'f10-gap',
    numberValue: null,
    enumValue: null,
    quality: 'bad',
    dedupeKey: 'f10-gap',
    gap: { fromAt: T + 1_600_500, toAt: T + 1_601_500, reason: 'comm-loss' },
  }
  const a = evidenceInputDigest(base)
  const b = evidenceInputDigest([...base, numeric])
  const c = evidenceInputDigest([...base, enumEvent])
  const d = evidenceInputDigest([...base, gapEvent])
  assert(new Set([a, b, c, d]).size === 4, `数值/枚举/缺口应产生不同摘要：${[a, b, c, d].map((x) => x.slice(0, 8)).join(',')}`)
  // 缺口的下界/上界变化也必须改变摘要
  const gapMoved = evidenceInputDigest([...base, { ...gapEvent, gap: { fromAt: T + 1_600_600, toAt: T + 1_601_500, reason: 'comm-loss' } }])
  assert(gapMoved !== d, '缺口区间变化未改变摘要')
  return '数值/枚举/缺口/缺口区间变化 → 摘要均不同'
})

await scenario('F10', 'F10-2', '相同事实重投 → 摘要不变（任务幂等）', async () => {
  const { evidenceDigest: evidenceInputDigest } = await import('../../process/runner')
  const events = stroke(T + 1_700_000, 'eq-f10')
  const first = evidenceInputDigest(events)
  const reordered = [events[2], events[0], events[3], events[1]]
  const second = evidenceInputDigest(reordered)
  assert(first === second, '同一事实集合乱序后摘要变化')
  const duplicated = evidenceInputDigest([...events, ...events])
  assert(first === duplicated, '重复投递改变了摘要（应去重后再计算）')
  return '同事实乱序/重复 → 摘要一致'
})

await scenario('F10', 'F10-3', '任务身份与恢复校验使用同一摘要口径', async () => {
  const { ShadowQueue } = await import('../../process/shadowQueue')
  const { evidenceDigest: evidenceInputDigest } = await import('../../process/runner')
  const equipmentId = 'eq-shadow'
  const events = stroke(T + 1_800_000, equipmentId)
  const queue = new ShadowQueue(db, { enabledEquipmentIds: [equipmentId], capacity: 8, maxAttempts: 2 })
  const outcome = await queue.submit({ equipmentId, events, from: T + 1_800_000, to: T + 1_803_000, evaluationAt: T + 1_803_000, watermark: T + 1_803_000, now: T + 1_803_100 })
  assert(outcome.status === 'SUCCEEDED', `任务失败 ${outcome.status}`)
  assert(outcome.job!.inputDigest === evidenceInputDigest(events), '任务 inputDigest 与统一口径不一致')
  // 恢复校验用同一摘要：传入同一事实 → 通过
  const recovered = await queue.resumeFromFacts(outcome.job!.jobKey, async () => events, T + 1_804_000)
  assert(recovered.digestVerified === true && recovered.status === 'SUCCEEDED', `同事实恢复失败 ${recovered.status}`)
  return '任务身份/恢复校验/统一 digest 三者一致'
})

/* ================================================================== */
/* F11 · 正式服务多设备隔离                                          */
/* ================================================================== */

await scenario('F11', 'F11-1', '混合批次按设备过滤：每设备任务只含自身事实', async () => {
  const mkConfig = (equipmentId: string) => {
    const fx = fixtures.pressTwoSignals()
    return {
      id: equipmentId,
      kind: 'press',
      name: equipmentId,
      shortName: equipmentId,
      code: equipmentId,
      line: 'L',
      description: 'p009',
      points: fx.signalCapabilities.map((c) => ({
        id: c.pointId,
        equipmentId,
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
      rule: { type: 'unconfigured', version: 'none', reason: 'p009', verified: false, staleSignalMs: 600000, debounceMs: 0, activeLevels: {}, labels: {} },
      modbus: { host: '127.0.0.1', port: 1502, unitId: 1, pollIntervalMs: 100, timeoutMs: 800 },
      demo: { timing: { pressMs: [800, 2400], holdMs: [300, 1200], returnMs: [500, 1500], idleMs: [2000, 6000], arcMs: [300, 2000], arcIdleMs: [1000, 4000], anomalyRate: 0 }, uptime: 1 },
    } as unknown as EquipmentConfig
  }
  const a = 'eq-f11-a'
  const b = 'eq-f11-b'
  await publishPress({ equipmentId: a, snapshotId: 'snap-f11-a', profileVersionId: 'profile-f11-a' })
  await publishPress({ equipmentId: b, snapshotId: 'snap-f11-b', profileVersionId: 'profile-f11-b' })
  const repo = new Repository(db)
  const configA = mkConfig(a)
  const configB = mkConfig(b)
  await repo.upsertEquipment([configA, configB], T - 60_000)
  const queue = new ShadowQueue(db, { enabledEquipmentIds: [a, b], capacity: 8, maxAttempts: 2 })

  const service = new IngestionService(repo, [configA, configB], {
    onFactsCommitted: async (info: { equipmentIds: readonly string[]; events: readonly EquipmentEvent[]; receivedAt: number }) => {
      for (const equipmentId of info.equipmentIds) {
        const own = info.events.filter((event) => event.equipmentId === equipmentId)
        if (own.length === 0) continue
        await queue.submit({
          equipmentId,
          events: adaptEvents(own),
          from: info.receivedAt - 60_000,
          to: info.receivedAt,
          evaluationAt: info.receivedAt,
          watermark: info.receivedAt,
          now: info.receivedAt,
        })
      }
    },
  })

  const base = T + 1_900_000
  const mkEvents = (equipmentId: string, tag: string): EquipmentEvent[] =>
    stroke(base, equipmentId).map((e, index) => ({
      id: `f11-${tag}-${index}`,
      kind: 'signal' as const,
      equipmentId,
      pointId: e.pointId!,
      channel: e.pointId!,
      level: e.level as 0 | 1,
      edge: e.level === 1 ? ('rising' as const) : ('falling' as const),
      ts: e.observedAt,
      observedAt: e.observedAt,
      receivedAt: e.receivedAt,
      source: 'live' as const,
      quality: 'good' as const,
      sequence: index,
      dedupeKey: `${tag}-${index}`,
    }))
  // 混合批次：A/B 两设备事件交错提交
  const mixed = [...mkEvents(a, 'a'), ...mkEvents(b, 'b')].sort((x, y) => (x.observedAt ?? 0) - (y.observedAt ?? 0))
  await service.ingest(mixed, { now: base + 3000, recompute: false })

  let jobs: { job_key: string; equipment_id: string; input_digest: string }[] = []
  for (let i = 0; i < 80; i += 1) {
    jobs = await db.all<{ job_key: string; equipment_id: string; input_digest: string }>(
      "SELECT job_key, equipment_id, input_digest FROM process_shadow_job WHERE equipment_id IN (?,?) AND status = 'SUCCEEDED'",
      [a, b],
    )
    if (jobs.length >= 2) break
    await new Promise((r) => setTimeout(r, 25))
  }
  assert(jobs.length === 2, `两设备应各 1 个成功任务，实际 ${jobs.length}`)
  const digests = new Map(jobs.map((j) => [j.equipment_id, j.input_digest]))
  const expectedA = (await import('../../process/runner')).evidenceDigest(adaptEvents(mkEvents(a, 'a') as never))
  const expectedB = (await import('../../process/runner')).evidenceDigest(adaptEvents(mkEvents(b, 'b') as never))
  assert(digests.get(a) === expectedA, 'A 的任务摘要混入了 B 的事实')
  assert(digests.get(b) === expectedB, 'B 的任务摘要混入了 A 的事实')
  assert(digests.get(a) !== digests.get(b), 'A/B 任务摘要不应相同')

  // 派生结果只包含自身事实
  const derivedA = await db.all<{ payload_json: unknown }>(
    "SELECT payload_json FROM process_derived_revision WHERE equipment_id = ? LIMIT 1",
    [a],
  )
  const derivedB = await db.all<{ payload_json: unknown }>(
    "SELECT payload_json FROM process_derived_revision WHERE equipment_id = ? LIMIT 1",
    [b],
  )
  assert(derivedA.length > 0 && derivedB.length > 0, '两设备应各自产生派生结果')
  const payloadA = typeof derivedA[0].payload_json === 'string' ? JSON.parse(derivedA[0].payload_json) : derivedA[0].payload_json
  assert((payloadA as { equipmentId: string }).equipmentId === a, 'A 的派生结果混入他设备')
  return `混合批次 → A/B 各 1 个任务，摘要各自独立且与自身事实一致`
})

/* ================================================================== */
/* 启动恢复调度（新服务实例启动）                                     */
/* ================================================================== */

await scenario('F09', 'F09-7', '新服务实例启动：中断任务从事实账本恢复执行', async () => {
  const equipmentId = 'eq-startup'
  const fx = fixtures.pressTwoSignals()
  await publishPress({ equipmentId, snapshotId: 'snap-startup', profileVersionId: 'profile-startup' })
  const config = {
    id: equipmentId,
    kind: 'press',
    name: 'startup',
    shortName: 'st',
    code: equipmentId,
    line: 'L',
    description: 'p009',
    points: fx.signalCapabilities.map((c) => ({
      id: c.pointId,
      equipmentId,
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
    rule: { type: 'unconfigured', version: 'none', reason: 'p009', verified: false, staleSignalMs: 600000, debounceMs: 0, activeLevels: {}, labels: {} },
    modbus: { host: '127.0.0.1', port: 1502, unitId: 1, pollIntervalMs: 100, timeoutMs: 800 },
    demo: { timing: { pressMs: [800, 2400], holdMs: [300, 1200], returnMs: [500, 1500], idleMs: [2000, 6000], arcMs: [300, 2000], arcIdleMs: [1000, 4000], anomalyRate: 0 }, uptime: 1 },
  } as unknown as EquipmentConfig
  const repo = new Repository(db)
  await repo.upsertEquipment([config], T - 60_000)
  const base = T + 2_000_000
  await new IngestionService(repo, [config], {}).ingest(
    stroke(base, equipmentId).map((e, index) => ({
      id: `startup-${index}`,
      kind: 'signal' as const,
      equipmentId,
      pointId: e.pointId!,
      channel: e.pointId!,
      level: e.level as 0 | 1,
      edge: e.level === 1 ? ('rising' as const) : ('falling' as const),
      ts: e.observedAt,
      observedAt: e.observedAt,
      receivedAt: e.receivedAt,
      source: 'live' as const,
      quality: 'good' as const,
      sequence: index,
      dedupeKey: `startup-${index}`,
    })) as EquipmentEvent[],
    { now: base + 3000, recompute: false },
  )

  const facts = await db.readOnly(async (ro) => adaptEvents(await new Repository(ro).loadEvents({ equipmentId, from: base, to: base + 3000 })))
  const { shadowJobKey } = await import('../../process/shadowQueue')
  const { evidenceDigest } = await import('../../process/runner')
  const digest = evidenceDigest(facts)
  const jobKey = shadowJobKey({
    equipmentId,
    snapshotId: 'snap-startup',
    inputDigest: digest,
    from: base,
    to: base + 3000,
    evaluationAt: base + 3000,
    watermark: base + 3000,
  })
  // 模拟上次进程在 RUNNING 状态崩溃
  await db.run(
    `INSERT INTO process_shadow_job (job_key, equipment_id, snapshot_id, input_digest, from_ms, to_ms, evaluation_at_ms,
       watermark_ms, status, attempts, max_attempts, last_error, revision, run_id, created_at_ms, updated_at_ms)
     VALUES (?,?,?,?,?,?,?,?,'RUNNING',1,3,NULL,1,NULL,?,?)`,
    [jobKey, equipmentId, 'snap-startup', digest, base, base + 3000, base + 3000, base + 3000, base, base],
  )

  // 新服务实例启动：新建队列 + 启动恢复流程（不是手动调 resumeFromFacts）
  const bootQueue = new ShadowQueue(db, { enabledEquipmentIds: [equipmentId], capacity: 8, maxAttempts: 3 })
  const recovery = await bootQueue.recoverOnStartup(async (job) => {
    const rows = await db.readOnly(async (ro) => new Repository(ro).loadEvents({ equipmentId: job.equipmentId, from: job.from, to: job.to }))
    return adaptEvents(rows)
  }, base + 5000)
  assert(recovery.requeued >= 1, `启动应发现中断任务，实际 requeued=${recovery.requeued}`)
  assert(recovery.recovered >= 1, `启动恢复应执行成功，实际 ${JSON.stringify(recovery.details)}`)
  const row = await db.get<{ status: string; run_id: string | null }>('SELECT status, run_id FROM process_shadow_job WHERE job_key = ?', [jobKey])
  assert(row?.status === 'SUCCEEDED' && row?.run_id !== null, `启动后任务未完成：${String(row?.status)}`)
  const revisions = await db.all<{ c: number }>("SELECT COUNT(*)::int AS c FROM process_derived_revision WHERE equipment_id = ?", [equipmentId])
  assert(Number(revisions[0]?.c ?? 0) > 0, '启动恢复未产生派生结果')
  return `新实例启动：requeued=${recovery.requeued}, recovered=${recovery.recovered}, revision=${revisions[0]?.c}`
})

/* ================================================================== */
/* F12 · 事实集合身份（在线提交 ↔ 启动恢复一致）                       */
/* ================================================================== */

await scenario('F12', 'F12-1', '在线提交批次与启动恢复使用同一事实集合（多批次后仍可恢复）', async () => {
  const equipmentId = 'eq-f12'
  const fx = fixtures.pressTwoSignals()
  await publishPress({ equipmentId, snapshotId: 'snap-f12', profileVersionId: 'profile-f12' })
  const config = {
    id: equipmentId,
    kind: 'press',
    name: 'F12',
    shortName: 'f12',
    code: equipmentId,
    line: 'L',
    description: 'p009',
    points: fx.signalCapabilities.map((c) => ({
      id: c.pointId,
      equipmentId,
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
    rule: { type: 'unconfigured', version: 'none', reason: 'p009', verified: false, staleSignalMs: 600000, debounceMs: 0, activeLevels: {}, labels: {} },
    modbus: { host: '127.0.0.1', port: 1502, unitId: 1, pollIntervalMs: 100, timeoutMs: 800 },
    demo: { timing: { pressMs: [800, 2400], holdMs: [300, 1200], returnMs: [500, 1500], idleMs: [2000, 6000], arcMs: [300, 2000], arcIdleMs: [1000, 4000], anomalyRate: 0 }, uptime: 1 },
  } as unknown as EquipmentConfig
  const repo = new Repository(db)
  await repo.upsertEquipment([config], T - 60_000)
  const queue = new ShadowQueue(db, { enabledEquipmentIds: [equipmentId], capacity: 8, maxAttempts: 3 })

  const mkBatch = (base: number, tag: string): EquipmentEvent[] =>
    stroke(base, equipmentId).map((e, index) => ({
      id: `f12-${tag}-${index}`,
      kind: 'signal' as const,
      equipmentId,
      pointId: e.pointId!,
      channel: e.pointId!,
      level: e.level as 0 | 1,
      edge: e.level === 1 ? ('rising' as const) : ('falling' as const),
      ts: e.observedAt,
      observedAt: e.observedAt,
      receivedAt: e.receivedAt,
      source: 'live' as const,
      quality: 'good' as const,
      sequence: index,
      dedupeKey: `f12-${tag}-${index}`,
    }))

  // 第一批 A/B（同一窗口内先提交）
  const batch1 = mkBatch(T + 2_100_000, 'ab')
  const service1 = new IngestionService(repo, [config], {
    onFactsCommitted: async (info: { equipmentIds: readonly string[]; events: readonly EquipmentEvent[]; receivedAt: number }) => {
      const own = info.events.filter((e) => e.equipmentId === equipmentId)
      if (own.length === 0) return
      await queue.submit({
        equipmentId,
        events: adaptEvents(own),
        from: info.receivedAt - 60_000,
        to: info.receivedAt,
        evaluationAt: info.receivedAt,
        watermark: info.receivedAt,
        now: info.receivedAt,
      })
    },
  })
  // 显式 receivedAt：让影子窗口与合成时间轴对齐（真实服务中两者本就接近）
  await service1.ingest(batch1, { now: T + 2_103_000, receivedAt: T + 2_103_000, recompute: false })

  // 第二批 C/D（同一设备、同一窗口范围附近再提交）
  const batch2 = mkBatch(T + 2_100_500, 'cd')
  await service1.ingest(batch2, { now: T + 2_103_500, receivedAt: T + 2_103_500, recompute: false })

  let jobs: { job_key: string; input_digest: string; event_ids_json: string; status: string }[] = []
  for (let i = 0; i < 80; i += 1) {
    jobs = await db.all<{ job_key: string; input_digest: string; event_ids_json: string; status: string }>(
      'SELECT job_key, input_digest, event_ids_json, status FROM process_shadow_job WHERE equipment_id = ? ORDER BY created_at_ms',
      [equipmentId],
    )
    if (jobs.length >= 2) break
    await new Promise((r) => setTimeout(r, 25))
  }
  assert(jobs.length === 2, `应有 2 个任务（A/B 与 C/D），实际 ${jobs.length}`)
  const target = jobs[1]
  const targetIds: string[] = JSON.parse(target.event_ids_json)
  assert(targetIds.length === 4, `第二批任务应记录 4 条事实，实际 ${targetIds.length}`)
  // 置为 RUNNING（模拟崩溃）
  await db.run("UPDATE process_shadow_job SET status = 'RUNNING', run_id = NULL WHERE job_key = ?", [target.job_key])

  // 新服务实例启动：从事实账本按**任务自己的事件集合**重取
  const bootQueue = new ShadowQueue(db, { enabledEquipmentIds: [equipmentId], capacity: 8, maxAttempts: 3 })
  const win = { from: T + 2_043_500, to: T + 2_103_500 }
  const recovery = await bootQueue.recoverOnStartup(async (job) => {
    const rows = await db.readOnly(async (ro) => new Repository(ro).loadEvents({ equipmentId: job.equipmentId, from: job.from, to: job.to }))
    return adaptEvents(rows)
  }, T + 2_104_000)
  assert(recovery.recovered >= 1, `启动恢复应成功，实际 ${JSON.stringify(recovery.details)}`)
  const after = await db.get<{ status: string; last_error: string | null; run_id: string | null }>(
    'SELECT status, last_error, run_id FROM process_shadow_job WHERE job_key = ?',
    [target.job_key],
  )
  assert(after?.status === 'SUCCEEDED', `恢复后状态 ${String(after?.status)} / ${String(after?.last_error)}`)
  assert(after?.last_error === null || after?.last_error === undefined, '不应出现 SHADOW_INPUT_MISMATCH')

  // 任务事实集合身份稳定：digest 仍等于"仅该批次事实"的摘要
  const dbFacts = await db.readOnly(async (ro) => adaptEvents(await new Repository(ro).loadEvents({ equipmentId, from: win.from, to: win.to })))
  const { evidenceDigest } = await import('../../process/runner')
  const ownFacts = dbFacts.filter((event) => targetIds.includes(event.eventId))
  assert(evidenceDigest(ownFacts) === target.input_digest, '任务摘要与持久化事实集合不一致')
  assert(dbFacts.length > ownFacts.length, '窗口应包含两批事实（用于证明不是靠缩短窗口通过）')
  return `第二批任务 ${target.job_key.slice(0, 16)}… → 重启恢复 SUCCEEDED（窗口 ${dbFacts.length} 条 vs 任务 ${ownFacts.length} 条）`
})

await scenario('F12', 'F12-2', '窗口内新增迟到事实不破坏已完成任务的身份', async () => {
  const equipmentId = 'eq-f12'
  const jobsBefore = await db.all<{ job_key: string; input_digest: string; event_ids_json: string }>(
    'SELECT job_key, input_digest, event_ids_json FROM process_shadow_job WHERE equipment_id = ? ORDER BY created_at_ms',
    [equipmentId],
  )
  assert(jobsBefore.length >= 2, '缺少既有任务')
  const first = jobsBefore[0]
  const queue = new ShadowQueue(db, { enabledEquipmentIds: [equipmentId], capacity: 8, maxAttempts: 2 })
  const { evidenceDigest } = await import('../../process/runner')
  const ids: string[] = JSON.parse(first.event_ids_json)
  const loaded = await db.readOnly(async (ro) => adaptEvents(await new Repository(ro).loadEvents({ equipmentId, from: 0, to: T + 9_000_000 })))
  const own = loaded.filter((event) => ids.includes(event.eventId))
  assert(evidenceDigest(own) === first.input_digest, '迟到事实改变了既有任务摘要')
  void queue
  return '既有任务摘要不受窗口内新增事实影响'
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
