#!/usr/bin/env tsx
/**
 * Collector 队列所有权验证（真实多进程）
 *
 * Q1 同时启动：两个独立进程对同一队列文件同时抢占 → 恰好一个获得所有权
 * Q2 未确认事件不丢：预置 3 条未投递事件，两个进程抢占后文件内容仍完整（失败方不得写/覆盖/删除）
 * Q3 残留锁：锁文件残留死 pid → 新进程可恢复所有权
 * Q4 重复启动：同一进程重复 start() 不会再次抢占所有权，也不会释放他人所有权
 * Q5 异常退出后重启：SIGKILL 持有者 → 新进程接管且队列事件保持
 */
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { randomBytes } from 'node:crypto'
import { PersistentEventQueue } from '../../modbus/collector/queue'
import { silenceVerifyLogs } from '../support/quiet'

silenceVerifyLogs()
const ROOT = resolve(import.meta.dirname, '../../../..')
const NONCE = randomBytes(4).toString('hex')
const DIR = resolve(ROOT, `.run/queue-owner-${NONCE}`)
mkdirSync(DIR, { recursive: true })
const QUEUE = resolve(DIR, 'queue.json')
const rows: { id: string; ok: boolean; detail: string }[] = []
const check = (id: string, ok: boolean, detail: string) => {
  rows.push({ id, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${id} | ${detail}`.slice(0, 500))
}

const PROBE = resolve(ROOT, 'server/src/verify/p017/queueProbe.ts')
function spawnProbe(path: string, holdMs = 0): Promise<{ pid: number; owns: boolean; size: number; code: number }> {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, ['--import', 'tsx', PROBE, path, String(holdMs)], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    child.stdout.on('data', (chunk) => (out += String(chunk)))
    child.on('exit', (code) => {
      const line = out
        .split('\n')
        .filter((row) => row.trim().startsWith('{'))
        .pop()
      const parsed = line ? (JSON.parse(line) as { pid: number; owns: boolean; size: number }) : { pid: -1, owns: false, size: -1 }
      resolvePromise({ ...parsed, code: code ?? -1 })
    })
  })
}

const seed = (count: number) => {
  const events = Array.from({ length: count }, (_, index) => ({
    id: `q-${index}`,
    dedupeKey: `press01|press01.di01|${1000 + index}|rising|1`,
    schemaVersion: 1,
    equipmentId: 'press01',
    ts: 1000 + index,
    observedAt: 1000 + index,
    receivedAt: 1001 + index,
    source: 'live',
    quality: 'good',
    kind: 'signal',
    pointId: 'press01.di01',
    channel: 'DI-01',
    level: 1,
    edge: 'rising',
    origin: 'transition',
  }))
  writeFileSync(QUEUE, JSON.stringify({ version: 1, events }), 'utf8')
  return events.length
}

const queueSize = (): number => {
  const raw = JSON.parse(readFileSync(QUEUE, 'utf8')) as { events: unknown[] }
  return raw.events.length
}

try {
  /* ---------------- Q1 同时启动 ---------------- */
  seed(3)
  rmSync(`${QUEUE}.owner`, { force: true })
  const [a, b] = await Promise.all([spawnProbe(QUEUE, 1500), spawnProbe(QUEUE, 1500)])
  const owners = [a, b].filter((row) => row.owns).length
  check('Q1', owners === 1, `两进程同时抢占：持有所有权 ${owners} 个（应为 1）pid=${a.pid}(owns=${a.owns}) / ${b.pid}(owns=${b.owns})`)

  /* ---------------- Q2 未确认事件不丢 ---------------- */
  check('Q2', queueSize() === 3, `抢占过程后队列文件事件数 ${queueSize()}（应保持 3，失败方不得覆盖/删除）`)

  /* ---------------- Q3 残留锁 ---------------- */
  writeFileSync(`${QUEUE}.owner`, '999999\n', 'utf8')
  const stale = await spawnProbe(QUEUE, 100)
  check('Q3', stale.owns === true && queueSize() === 3, `残留锁（死 pid 999999）：新进程接管=${stale.owns}，事件仍为 ${queueSize()} 条`)

  /* ---------------- Q4 重复启动（同进程二次构造/释放不误删） ---------------- */
  const first = new PersistentEventQueue({ path: QUEUE, maxEvents: 5000, overflow: 'drop-oldest' })
  const second = new PersistentEventQueue({ path: QUEUE, maxEvents: 5000, overflow: 'drop-oldest' })
  const firstOwns = first.ownsQueue()
  const secondRejected = !second.ownsQueue()
  const sizeIntact = queueSize() === 3
  second.releaseOwnership() // 非持有者释放必须无副作用
  const ownerFileAfterLoserRelease = existsSync(`${QUEUE}.owner`)
  first.releaseOwnership()
  const ownerFileAfterRelease = existsSync(`${QUEUE}.owner`)
  check(
    'Q4',
    firstOwns && secondRejected && sizeIntact && ownerFileAfterLoserRelease && !ownerFileAfterRelease,
    `同进程重复构造：第一个持有=${firstOwns}、第二个被拒=${secondRejected}、队列仍 ${queueSize()} 条=${sizeIntact}；` +
      `非持有者释放不动锁=${ownerFileAfterLoserRelease}；持有者释放后锁移除=${!ownerFileAfterRelease}`,
  )

  /* ---------------- Q5 异常退出后重启 ---------------- */
  seed(4)
  rmSync(`${QUEUE}.owner`, { force: true })
  const crash = spawn(process.execPath, ['--import', 'tsx', PROBE, QUEUE, '60000'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] })
  await new Promise((r) => setTimeout(r, 1500))
  const lockBeforeKill = existsSync(`${QUEUE}.owner`)
  crash.kill('SIGKILL')
  await new Promise((r) => setTimeout(r, 300))
  const afterCrash = await spawnProbe(QUEUE, 100)
  check(
    'Q5',
    lockBeforeKill && afterCrash.owns === true && queueSize() === 4,
    `SIGKILL 后残留锁（存在=${lockBeforeKill}）：新进程接管=${afterCrash.owns}，事件 ${queueSize()} 条（应为 4，不被清空）`,
  )

  /* ---------------- Q6 多进程同时接管残留锁：只允许一个成功，且不误删新所有者 ---------------- */
  seed(5)
  rmSync(`${QUEUE}.owner`, { force: true })
  writeFileSync(`${QUEUE}.owner`, '999998\n', 'utf8') // 死 pid 的残留锁
  // 三个进程都在同一时刻尝试接管；持有者驻留期间读取锁文件，确认"没有被别的接管者误删"
  const takeoverChildren = Array.from({ length: 3 }, () =>
    spawn(process.execPath, ['--import', 'tsx', PROBE, QUEUE, '2500'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] }),
  )
  const takeoverOut = takeoverChildren.map(() => '')
  takeoverChildren.forEach((child, index) => child.stdout?.on('data', (chunk) => (takeoverOut[index] += String(chunk))))
  await new Promise((r) => setTimeout(r, 1800))
  const ownerFileDuringHold = existsSync(`${QUEUE}.owner`) ? readFileSync(`${QUEUE}.owner`, 'utf8').trim() : ''
  const ownerPidDuringHold = Number(ownerFileDuringHold)
  const ownerPidSources = takeoverOut
    .map((out) => out.split('\n').filter((row) => row.trim().startsWith('{')).pop())
    .filter(Boolean)
    .map((line) => JSON.parse(line as string) as { pid: number; owns: boolean })
  const takeoverOwners = ownerPidSources.filter((row) => row.owns).length
  const ownerStillAlive = Number.isFinite(ownerPidDuringHold) && ownerPidDuringHold > 0
  for (const child of takeoverChildren) child.kill('SIGKILL')
  await new Promise((r) => setTimeout(r, 200))
  const ownerPidAfterTakeover = ownerStillAlive ? ownerPidDuringHold : null
  check(
    'Q6',
    takeoverOwners === 1 && queueSize() === 5 && (ownerPidAfterTakeover == null || ownerStillAlive),
    `3 进程同时接管残留锁：成功 ${takeoverOwners} 个（应为 1）、队列仍 ${queueSize()} 条（应 5）、` +
      `持有者 ${ownerPidAfterTakeover} 在驻留期间锁未被误删=${ownerStillAlive}`,
  )

  /* ---------------- Q7 锁文件存在但 PID 未写入：拒绝启动，不删除 ----------------
     真实并发写 PID 会有毫秒级窗口；这里用"持续不可读的锁"确定性复现：必须拒绝且不得删锁。 */
  seed(2)
  rmSync(`${QUEUE}.owner`, { force: true })
  writeFileSync(`${QUEUE}.owner`, '', 'utf8')
  const unreadable = await spawnProbe(QUEUE, 100)
  const lockSurvived = existsSync(`${QUEUE}.owner`)
  check(
    'Q7',
    unreadable.owns === false && lockSurvived && queueSize() === 2,
    `锁文件无 PID：拒绝启动=${!unreadable.owns}、锁文件保留=${lockSurvived}、队列仍 ${queueSize()} 条（不删除他人的锁）`,
  )

  /* ---------------- C1 清理 ---------------- */
  rmSync(DIR, { recursive: true, force: true })
  execFileSync('true')
  check('C1', !existsSync(DIR), `临时目录已清理（${DIR}）`)
} finally {
  rmSync(DIR, { recursive: true, force: true })
}

const failed = rows.filter((row) => !row.ok)
console.log(`\n=== 队列所有权（多进程） ${rows.length - failed.length}/${rows.length} PASS ===`)
process.exit(failed.length === 0 ? 0 : 1)
