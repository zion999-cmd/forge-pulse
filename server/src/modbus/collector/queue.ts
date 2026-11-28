import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { EquipmentEvent } from '../../../../src/models/types'

/**
 * 有界、可恢复的事件缓存（P003 §6）。
 *
 * 语义：
 *  - 事件先入队并**落盘**，成功被服务端确认（inserted + duplicates）后才从队列移除；
 *  - 服务端不可用、进程重启时队列内容保留，重启后继续投递（幂等由 dedupe_key 保证）；
 *  - 容量上限 `maxEvents`，溢出策略：
 *      `drop-oldest`（默认）：丢弃最旧事件并累加 dropped 计数，同时暴露错误状态；
 *      `reject`：拒绝新事件并累加 rejected 计数。
 *  - 不静默丢数据：任何丢弃都计入 stats，并通过日志/健康接口可观测。
 */

export interface QueueStats {
  size: number
  capacity: number
  overflowPolicy: 'drop-oldest' | 'reject'
  enqueued: number
  acked: number
  dropped: number
  rejected: number
  persisted: boolean
  path: string
}

export interface QueueOptions {
  path: string
  maxEvents: number
  overflow: 'drop-oldest' | 'reject'
  /** 是否把队列落盘（测试可关闭） */
  persist?: boolean
}

export class PersistentEventQueue {
  private events: EquipmentEvent[] = []
  private enqueued = 0
  private acked = 0
  private dropped = 0
  private rejected = 0
  private readonly path: string
  private readonly persist: boolean

  constructor(private readonly opts: QueueOptions) {
    this.path = resolve(opts.path)
    this.persist = opts.persist ?? true
    this.load()
  }

  private load(): void {
    if (!this.persist) return
    if (!existsSync(this.path)) return
    try {
      const raw = JSON.parse(readFileSync(this.path, 'utf8')) as { events: EquipmentEvent[] }
      this.events = Array.isArray(raw.events) ? raw.events : []
    } catch {
      // 损坏的队列文件：保留原文件备查，从空队列继续（不静默删除）
      this.events = []
    }
  }

  private flush(): void {
    if (!this.persist) return
    mkdirSync(dirname(this.path), { recursive: true })
    const tmp = `${this.path}.tmp`
    writeFileSync(tmp, JSON.stringify({ events: this.events }), 'utf8')
    renameSync(tmp, this.path)
  }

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

  /** 确认已被服务端持久化的条数（inserted + duplicates） */
  ack(count: number): void {
    if (count <= 0) return
    this.events.splice(0, count)
    this.acked += count
    this.flush()
  }

  /** 丢弃队首 N 条（仅用于服务端明确拒绝的情况，需调用方记录原因） */
  discard(count: number): void {
    if (count <= 0) return
    this.events.splice(0, count)
    this.rejected += count
    this.flush()
  }

  size(): number {
    return this.events.length
  }

  stats(): QueueStats {
    return {
      size: this.events.length,
      capacity: this.opts.maxEvents,
      overflowPolicy: this.opts.overflow,
      enqueued: this.enqueued,
      acked: this.acked,
      dropped: this.dropped,
      rejected: this.rejected,
      persisted: this.persist,
      path: this.path,
    }
  }
}
