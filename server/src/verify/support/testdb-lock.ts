/**
 * 测试库串行化闸门（Gate 3 审计 F-07）
 *
 * 背景：`verify:p005.*` 各套件共用 `forgepulse_test` 且每个场景都会 TRUNCATE 全库。
 * 若两个套件并发运行，会互相清表，产生**假失败**（实测：并发时 Gate 2 得到
 * PASS 4 / FAIL 11 / BLOCKED 5，P005.3 得到 24/26；串行则为 5/14/1 与 26/26）。
 *
 * 本模块用一个带 PID 存活的锁文件，让并发运行**立即失败并给出可操作的提示**，
 * 而不是产生难以定位的假失败。
 */

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

const LOCK = resolve(import.meta.dirname, '../../../../.data/verify-testdb.lock')

function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

export function acquireTestDbLock(suite: string): () => void {
  mkdirSync(dirname(LOCK), { recursive: true })
  try {
    const raw = readFileSync(LOCK, 'utf8').trim()
    const [pidText, owner] = raw.split('|')
    const pid = Number(pidText)
    if (alive(pid) && pid !== process.pid) {
      throw new Error(
        `测试库 forgepulse_test 正被 ${owner || '另一套件'}(pid ${pid}) 使用。` +
          `各套件会 TRUNCATE 同一数据库，必须串行运行：请等待其结束后重试（不要并发执行 verify:*）。`,
      )
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes('正被')) throw err
    // 文件不存在或内容损坏 → 视为无锁
  }

  writeFileSync(LOCK, `${process.pid}|${suite}`, 'utf8')
  let released = false
  const release = () => {
    if (released) return
    released = true
    try {
      const raw = readFileSync(LOCK, 'utf8').trim()
      if (Number(raw.split('|')[0]) === process.pid) rmSync(LOCK, { force: true })
    } catch {
      // 已被清理
    }
  }
  process.on('exit', release)
  return release
}
