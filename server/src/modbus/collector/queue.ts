import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { EquipmentEvent } from '../../../../src/models/types'
import { eventDedupeKey } from '../../../../src/models/contract'
import { log } from '../../observability/logger'
import { METRIC, inc } from '../../observability/metrics'

/**
 * 有界、可恢复的事件缓存（P003 / P003.1 F01+F02）。
 *
 * 确认语义（F01）：
 *  - 出队只按**事件标识**进行（`dedupeKey ?? id`），不按数量；
 *  - 调用方必须提供服务端逐条确认结果，未确认的事件一律保留；
 *  - 重复（duplicate）同样是"已可靠存储"，可以出队。
 *
 * 损坏保护（F02）：
 *  - 队列文件无法解析时**隔离（rename）为 .corrupt-<ts>**，不覆盖、不静默清空；
 *  - 隔离失败时进入只读故障态（不再写盘），继续保留内存数据与告警；
 *  - `salvage()` 提供人工恢复入口，`stats()` 暴露 corrupted / corruptPath / persistFailures。
 */

export function eventKey(ev: EquipmentEvent): string {
  return ev.dedupeKey ?? eventDedupeKey(ev)
}

export interface QueueCorruption {
  detectedAt: number
  originalPath: string
  quarantinePath: string | null
  reason: string
}

export interface QueueStats {
  size: number
  capacity: number
  overflowPolicy: 'drop-oldest' | 'reject'
  enqueued: number
  acked: number
  discarded: number
  dropped: number
  rejected: number
  persisted: boolean
  persistFailures: number
  lastPersistError: string | null
  corrupted: boolean
  corruption: QueueCorruption | null
  path: string
}

export interface QueueOptions {
  path: string
  maxEvents: number
  overflow: 'drop-oldest' | 'reject'
  /** 是否把队列落盘（测试可关闭） */
  persist?: boolean
}

interface PersistedShape {
  version: 1
  events: EquipmentEvent[]
}

export class PersistentEventQueue {
  private events: EquipmentEvent[] = []
  private enqueued = 0
  private acked = 0
  private discarded = 0
  private dropped = 0
  private rejected = 0
  private persistFailures = 0
  private lastPersistError: string | null = null
  private corruption: QueueCorruption | null = null
  private writable: boolean
  private readonly path: string
  private readonly persist: boolean
  private lockPath: string | null = null

  constructor(private readonly opts: QueueOptions) {
    this.path = resolve(opts.path)
    this.persist = opts.persist ?? true
    this.writable = this.persist
    /**
     * 单写者保护（P017）：同一个队列文件只允许一个进程写。
     *
     * 事故复盘：两个 collector 进程先后持同一队列文件时，后启动的一方用**自己的内存快照**
     * 覆盖文件（进程 A 尚未 ack 的事件被抹掉，服务端从未收到）——表现为"队列变空但没有入库"。
     * 现在第二个进程会**拒绝写盘**并保持只读告警状态，原队列内容不被覆盖。
     */
    this.writable = this.persist && this.acquireOwnership()
    this.load()
  }

  /**
   * 原子独占队列文件（`O_CREAT|O_EXCL`，即 `open(path,'wx')`）——**唯一**的所有权来源。
   *
   * 安全原则（不再自动接管残留锁）：
   *  1. 只有 `wx` 创建成功的进程才算持有；不覆盖、不搬走、不删除任何已存在的锁文件
   *     （`rename` 覆盖也可能抢走另一个进程刚建立的所有权，属于禁止动作）；
   *  2. 锁文件存在但 PID 尚未写入（他进程刚创建）→ 等待重读，仍不可读则拒绝启动；
   *  3. 锁文件存在且 PID 存活 → 冲突，拒绝启动；
   *  4. 锁文件存在但 PID 已不存在（残留锁）→ **同样拒绝启动**，由受控运维流程确认后人工清理。
   *     自动判定"死进程"在跨容器/重启/重启后 PID 复用的环境里不可靠，宁可拒绝也不冒险接管。
   */
  private acquireOwnership(): boolean {
    const lockPath = `${this.path}.owner`
    try {
      const fd = openSync(lockPath, 'wx')
      try {
        writeSync(fd, `${process.pid}\n`)
      } finally {
        closeSync(fd)
      }
      this.lockPath = lockPath
      return true
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
        log().error('queue.owner_lock_failed', '队列所有权获取失败：进入只读保护', {
          component: 'queue',
          errorCode: 'QUEUE_OWNER_LOCK_FAILED',
          err,
        })
        return false
      }
    }

    const observed = this.readOwnerPid(lockPath)
    const readable = observed ?? this.waitForOwnerPid(lockPath, 250)
    if (readable == null) {
      // 锁存在但读不到 PID（可能正在写入）：拒绝启动，且不删除锁文件
      log().error('queue.owner_lock_unreadable', '队列所有权锁存在但无法读取持有者 PID：拒绝启动（不删除锁文件）', {
        component: 'queue',
        errorCode: 'QUEUE_OWNER_LOCK_UNREADABLE',
        path: this.path,
        lockPath,
      })
      return false
    }
    if (readable === process.pid || this.isAlive(readable)) {
      log().error('queue.owner_conflict', '队列文件已被其他 collector 进程持有：本进程只读，绝不覆盖队列', {
        component: 'queue',
        errorCode: 'QUEUE_OWNER_CONFLICT',
        path: this.path,
        ownerPid: readable,
      })
      return false
    }
    // 残留锁（PID 已不存在）：不自动接管，交由受控运维流程处理
    log().error('queue.owner_stale_lock', '检测到残留队列所有权锁：拒绝启动，请按运维手册确认后人工清理锁文件', {
      component: 'queue',
      errorCode: 'QUEUE_OWNER_STALE_LOCK',
      path: this.path,
      lockPath,
      stalePid: readable,
    })
    return false
  }

  /** 轮询读取持有者 PID；超时仍不可解析返回 null（调用方据此拒绝启动） */
  private waitForOwnerPid(lockPath: string, timeoutMs: number): number | null {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const pid = this.readOwnerPid(lockPath)
      if (pid != null) return pid
      if (!existsSync(lockPath)) return null
      if (Date.now() >= deadline) return null
      const until = Date.now() + 10
      while (Date.now() < until) {
        // 短暂忙等（仅几十毫秒级，避免引入异步侵入；构造函数是同步 API）
      }
    }
  }

  private readOwnerPid(lockPath: string): number | null {
    try {
      const pid = Number(readFileSync(lockPath, 'utf8').trim())
      return Number.isFinite(pid) && pid > 0 ? pid : null
    } catch {
      return null
    }
  }

  private isAlive(pid: number): boolean {
    try {
      process.kill(pid, 0)
      return true
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'EPERM'
    }
  }

  /** 是否持有队列所有权（未持有 → 只读，禁止任何写盘/隔离/删除） */
  ownsQueue(): boolean {
    return this.lockPath != null
  }

  /** 释放所有权（进程正常退出时调用；只删除属于本进程的锁）；释放后立即变为只读 */
  releaseOwnership(): void {
    if (!this.lockPath) return
    try {
      if (this.readOwnerPid(this.lockPath) === process.pid) unlinkSync(this.lockPath)
    } catch {
      // 忽略：残留锁会被 pid 存活检测识别
    }
    this.lockPath = null
    this.writable = false
  }

  /** 只读模式原因（未获得所有权时为 `QUEUE_OWNER_CONFLICT`/`QUEUE_OWNER_LOCK_FAILED`） */
  readOnlyReason(): string | null {
    return this.writable ? null : 'QUEUE_OWNER_CONFLICT'
  }

  /* ---------------- 载入与损坏保护 ---------------- */

  private load(): void {
    if (!this.persist || !existsSync(this.path)) return
    try {
      const raw = JSON.parse(readFileSync(this.path, 'utf8')) as PersistedShape | EquipmentEvent[]
      const events = Array.isArray(raw) ? raw : raw?.events
      if (!Array.isArray(events)) throw new Error('队列文件缺少 events 数组')
      const invalid = events.filter((e) => !e || typeof e !== 'object' || typeof (e as EquipmentEvent).id !== 'string')
      if (invalid.length > 0) throw new Error(`队列文件含 ${invalid.length} 条非法事件`)
      this.events = events
    } catch (err) {
      this.quarantine(err)
    }
  }

  /** 隔离损坏文件：绝不覆盖原始数据，并进入告警状态 */
  private quarantine(err: unknown): void {
    if (!this.writable) {
      // 未持有所有权：只报告，绝不移动/复制/覆盖队列文件
      log().error('queue.corrupted_readonly', '队列文件异常，但本进程无所有权 → 只读告警，不做隔离动作', {
        component: 'queue',
        errorCode: 'QUEUE_OWNER_CONFLICT',
        path: this.path,
        err,
      })
      this.corruption = {
        detectedAt: Date.now(),
        originalPath: this.path,
        quarantinePath: null,
        reason: String(err),
      }
      return
    }
    const detectedAt = Date.now()
    const quarantinePath = `${this.path}.corrupt-${detectedAt}`
    let moved: string | null = null
    try {
      renameSync(this.path, quarantinePath)
      moved = quarantinePath
    } catch {
      // rename 失败时退化为复制 + 保留原文件；再失败则停止写盘
      try {
        copyFileSync(this.path, quarantinePath)
        moved = quarantinePath
      } catch {
        moved = null
        this.writable = false
      }
    }
    log().error('queue.corrupted', '队列文件损坏，已隔离', {
      component: 'queue',
      errorCode: 'QUEUE_CORRUPTED',
      path: this.path,
      quarantinePath: moved,
      err,
    })
    this.corruption = {
      detectedAt,
      originalPath: this.path,
      quarantinePath: moved,
      reason: String(err instanceof Error ? err.message : err),
    }
    // 不自动清空磁盘上的损坏文件；内存从空队列开始，但保持告警
    this.events = moved ? [] : this.salvageUnsafe(this.path)
  }

  /** 损坏文件的解析结果（尽量恢复，不做静默丢弃） */
  salvage(): { events: EquipmentEvent[]; source: string | null } {
    const source = this.corruption?.quarantinePath ?? (existsSync(this.path) ? this.path : null)
    if (!source) return { events: [], source: null }
    return { events: this.salvageUnsafe(source), source }
  }

  /**
   * 人工恢复：把可解析的事件重新入队（幂等，不会重复计算容量上限之外的数据）。
   * **只有持有所有权的实例才能恢复**：非持有者恢复会让"只读实例"重新开始写盘并覆盖他人在用队列。
   */
  restore(events: EquipmentEvent[]): { accepted: number; dropped: number; rejected: number } {
    if (!this.ownsQueue() || !this.persist) {
      log().error('queue.restore_refused', '未持有队列所有权：拒绝恢复（不写盘、不覆盖队列）', {
        component: 'queue',
        errorCode: this.persist ? 'QUEUE_OWNER_CONFLICT' : 'QUEUE_PERSIST_FAILED',
        path: this.path,
      })
      return { accepted: 0, dropped: 0, rejected: events.length }
    }
    const result = this.push(events)
    this.corruption = null
    this.writable = true
    return result
  }

  private salvageUnsafe(path: string): EquipmentEvent[] {
    try {
      const raw = JSON.parse(readFileSync(path, 'utf8')) as PersistedShape | EquipmentEvent[]
      const events = Array.isArray(raw) ? raw : raw?.events
      if (Array.isArray(events)) {
        return events.filter((e): e is EquipmentEvent => !!e && typeof (e as EquipmentEvent).id === 'string')
      }
    } catch {
      /* fall through：尝试逐行恢复 */
    }
    try {
      const lines = readFileSync(path, 'utf8').split('\n')
      const recovered: EquipmentEvent[] = []
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed) continue
        try {
          const ev = JSON.parse(trimmed) as EquipmentEvent
          if (ev && typeof ev.id === 'string') recovered.push(ev)
        } catch {
          /* 单行损坏跳过，保留其余 */
        }
      }
      return recovered
    } catch {
      return []
    }
  }

  /* ---------------- 写盘 ---------------- */

  private flush(): void {
    // 写盘必须同时满足：持久化开启 + 当前持有所有权（释放所有权/未获得时一律不写）
    if (!this.persist || !this.writable || !this.ownsQueue()) return
    const tmp = `${this.path}.tmp`
    const payload: PersistedShape = { version: 1, events: this.events }
    try {
      mkdirSync(dirname(this.path), { recursive: true })
      writeFileSync(tmp, JSON.stringify(payload), 'utf8')
      renameSync(tmp, this.path)
      this.lastPersistError = null
    } catch (err) {
      this.persistFailures += 1
      this.lastPersistError = String(err instanceof Error ? err.message : err)
      log().error('queue.persist_failed', '队列写盘失败', {
        component: 'queue',
        errorCode: 'QUEUE_PERSIST_FAILED',
        path: this.path,
        persistFailures: this.persistFailures,
        err,
      })
      try {
        rmSync(tmp, { force: true })
      } catch {
        /* ignore */
      }
    }
  }

  /* ---------------- 入队 / 出队 ---------------- */

  push(events: EquipmentEvent[]): { accepted: number; dropped: number; rejected: number } {
    let accepted = 0
    let dropped = 0
    let rejected = 0
    for (const ev of events) {
      if (this.events.length >= this.opts.maxEvents) {
        if (this.opts.overflow === 'reject') {
          rejected += 1
          this.rejected += 1
          continue
        }
        this.events.shift()
        this.dropped += 1
        dropped += 1
        inc(METRIC.queueDropped, 1)
        log().warn('queue.overflow', '队列溢出，丢弃最旧事件', {
          component: 'queue',
          errorCode: 'QUEUE_OVERFLOW',
          path: this.path,
          droppedTotal: this.dropped,
        })
      }
      this.events.push(ev)
      this.enqueued += 1
      accepted += 1
    }
    this.flush()
    return { accepted, dropped, rejected }
  }

  take(n: number): EquipmentEvent[] {
    return this.events.slice(0, n)
  }

  keys(events: EquipmentEvent[]): string[] {
    return events.map(eventKey)
  }

  /**
   * 按事件标识确认出队（F01）：只移除服务端确认 persisted/duplicate 的事件。
   * 返回实际移除条数。
   */
  ackKeys(keys: Iterable<string>): number {
    if (!this.ownsQueue()) return 0
    const set = new Set(keys)
    if (set.size === 0) return 0
    const before = this.events.length
    this.events = this.events.filter((e) => !set.has(eventKey(e)))
    const removed = before - this.events.length
    this.acked += removed
    this.flush()
    return removed
  }

  /** 服务端明确拒绝的事件出队（计入 discarded，需调用方记录原因） */
  discardKeys(keys: Iterable<string>): number {
    const set = new Set(keys)
    if (set.size === 0) return 0
    const before = this.events.length
    this.events = this.events.filter((e) => !set.has(eventKey(e)))
    const removed = before - this.events.length
    this.discarded += removed
    this.flush()
    return removed
  }

  size(): number {
    return this.events.length
  }

  has(key: string): boolean {
    return this.events.some((e) => eventKey(e) === key)
  }

  pendingKeys(): string[] {
    return this.events.map(eventKey)
  }

  stats(): QueueStats {
    return {
      size: this.events.length,
      capacity: this.opts.maxEvents,
      overflowPolicy: this.opts.overflow,
      enqueued: this.enqueued,
      acked: this.acked,
      discarded: this.discarded,
      dropped: this.dropped,
      rejected: this.rejected,
      persisted: this.persist,
      persistFailures: this.persistFailures,
      lastPersistError: this.lastPersistError,
      corrupted: this.corruption != null,
      corruption: this.corruption,
      path: this.path,
    }
  }
}
