#!/usr/bin/env tsx
/**
 * Collector 队列所有权验证（真实多进程）
 *
 * Q1 同时启动：两个独立进程对同一队列文件同时抢占 → 恰好一个获得所有权
 * Q2 未确认事件不丢：预置 3 条未投递事件，两个进程抢占后文件内容仍完整（失败方不得写/覆盖/删除）
 * Q3 残留锁：死 pid 的残留锁 → 拒绝启动（不自动接管、不删除），人工清理后才可启动
 * Q4 重复启动：同一进程重复 start() 不会再次抢占所有权，也不会释放他人所有权
 * Q5 异常退出后重启：SIGKILL 持有者 → 新进程拒绝启动（锁仍在、事件不丢）；人工清理后启动成功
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

  /* ---------------- Q3 残留锁：拒绝启动，人工清理后才可启动 ---------------- */
  writeFileSync(`${QUEUE}.owner`, '999999\n', 'utf8')
  const stale = await spawnProbe(QUEUE, 100)
  const staleLockSurvived = existsSync(`${QUEUE}.owner`) && readFileSync(`${QUEUE}.owner`, 'utf8').trim() === '999999'
  rmSync(`${QUEUE}.owner`, { force: true }) // 受控运维：确认进程已退出后人工清理
  const afterManualCleanup = await spawnProbe(QUEUE, 100)
  check(
    'Q3',
    stale.owns === false && staleLockSurvived && queueSize() === 3 && afterManualCleanup.owns === true,
    `残留锁（死 pid 999999）：启动被拒=${!stale.owns}、锁文件未被改写=${staleLockSurvived}、队列仍 ${queueSize()} 条；` +
      `人工清理后启动成功=${afterManualCleanup.owns}`,
  )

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

  /* ---------------- Q5 异常退出后重启：拒绝 → 人工清理 → 成功 ---------------- */
  seed(4)
  rmSync(`${QUEUE}.owner`, { force: true })
  const crash = spawn(process.execPath, ['--import', 'tsx', PROBE, QUEUE, '60000'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] })
  await new Promise((r) => setTimeout(r, 1500))
  const lockBeforeKill = existsSync(`${QUEUE}.owner`)
  crash.kill('SIGKILL')
  await new Promise((r) => setTimeout(r, 300))
  const afterCrash = await spawnProbe(QUEUE, 100)
  const queueIntact = queueSize() === 4
  rmSync(`${QUEUE}.owner`, { force: true }) // 受控运维：人工清理
  const afterCleanup = await spawnProbe(QUEUE, 100)
  check(
    'Q5',
    lockBeforeKill && afterCrash.owns === false && queueIntact && afterCleanup.owns === true,
    `SIGKILL 后残留锁（存在=${lockBeforeKill}）：新进程拒绝启动=${!afterCrash.owns}、事件 ${queueSize()} 条（应为 4，不被清空）；` +
      `人工清理后启动成功=${afterCleanup.owns}`,
  )

  /* ---------------- Q6 多进程面对同一残留锁：全部拒绝，锁与队列都不被改动 ---------------- */
  seed(5)
  rmSync(`${QUEUE}.owner`, { force: true })
  writeFileSync(`${QUEUE}.owner`, '999998\n', 'utf8') // 死 pid 的残留锁
  const contenders = await Promise.all([spawnProbe(QUEUE, 200), spawnProbe(QUEUE, 200), spawnProbe(QUEUE, 200)])
  const anyOwner = contenders.filter((row) => row.owns).length
  const lockUntouched = existsSync(`${QUEUE}.owner`) && readFileSync(`${QUEUE}.owner`, 'utf8').trim() === '999998'
  rmSync(`${QUEUE}.owner`, { force: true }) // 受控运维：人工清理
  const afterCleanupProbes = await Promise.all([spawnProbe(QUEUE, 800), spawnProbe(QUEUE, 800)])
  const winnersAfterCleanup = afterCleanupProbes.filter((row) => row.owns).length
  check(
    'Q6',
    anyOwner === 0 && lockUntouched && queueSize() === 5 && winnersAfterCleanup === 1,
    `3 进程面对残留锁：自动接管 ${anyOwner} 个（应 0）、锁文件未被改写=${lockUntouched}、队列仍 ${queueSize()} 条（应 5）；` +
      `人工清理后同时启动成功 ${winnersAfterCleanup} 个（应 1）`,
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

  /* ---------------- Q8 不产生任何"搬走/替换"痕迹（禁止 rename 覆盖他人所有权文件） ---------------- */
  const stashLeftovers = execFileSync('find', [DIR, '-name', '*.stale-*'], { encoding: 'utf8' }).trim()
  const ownerBackups = execFileSync('find', [DIR, '-name', '*.owner.*'], { encoding: 'utf8' }).trim()
  check(
    'Q8',
    stashLeftovers === '' && ownerBackups === '',
    `目录中不存在残留锁搬运/备份文件（stale=${stashLeftovers || '无'}，owner.*=${ownerBackups || '无'}）`,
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
