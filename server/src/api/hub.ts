import type { EquipmentEvent } from '../../../src/models/types'
import { observedAtOf } from '../../../src/models/contract'

/**
 * 事件推送总线（SSE 用）。
 *
 * 约束（P003 §8）：
 *  - 推送**不承担持久化职责**：事件先落库，再通知订阅者；
 *  - 客户端断线后通过 `/api/v1/events` + 游标补齐，SSE 只是加速通道；
 *  - 订阅者异常不影响写入与其它订阅者。
 */

export interface HubMessage {
  /** 游标：base64url(observedAt|eventId)，与 REST 游标一致，可直接用于补拉 */
  id: string
  event: EquipmentEvent
}

export function encodeEventCursor(ev: EquipmentEvent): string {
  return Buffer.from(`${Math.round(observedAtOf(ev))}|${ev.id}`, 'utf8').toString('base64url')
}

type Listener = (msg: HubMessage) => void

export class EventHub {
  private listeners = new Set<Listener>()
  private published = 0

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  publish(events: EquipmentEvent[]): void {
    if (events.length === 0) return
    this.published += events.length
    for (const ev of events) {
      const msg: HubMessage = { id: encodeEventCursor(ev), event: ev }
      for (const listener of this.listeners) {
        try {
          listener(msg)
        } catch {
          // 单个订阅者异常不影响其它订阅者与持久化
        }
      }
    }
  }

  stats() {
    return { subscribers: this.listeners.size, published: this.published }
  }
}
