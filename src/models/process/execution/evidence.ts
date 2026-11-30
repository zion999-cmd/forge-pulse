/**
 * P008 · 只读证据适配：把现有事件规范化为 `ProcessEvidence`。
 *
 * 只做字段搬运，不改变旧事实语义（尤其不改 `SignalEvent.level:0|1` 的含义）。
 */

import type { DataGap } from '../../contract'
import type { EquipmentEvent } from '../../types'
import type { ProcessEvidence } from './types'

/** 从现有事件适配（signal / comm） */
export function adaptEvents(events: readonly EquipmentEvent[]): ProcessEvidence[] {
  const out: ProcessEvidence[] = []
  for (const event of events) {
    if (event.kind === 'signal') {
      out.push({
        eventId: event.id,
        equipmentId: event.equipmentId,
        pointId: event.pointId,
        observedAt: event.observedAt ?? event.ts,
        receivedAt: event.receivedAt ?? event.ts,
        level: event.level,
        origin: event.origin ?? 'transition',
        quality: event.quality,
        sequence: event.sequence ?? null,
        dedupeKey: event.dedupeKey ?? null,
        gap: null,
      })
      continue
    }
    if (event.kind === 'comm') {
      out.push({
        eventId: event.id,
        equipmentId: event.equipmentId,
        pointId: null,
        observedAt: event.observedAt ?? event.ts,
        receivedAt: event.receivedAt ?? event.ts,
        level: null,
        origin: 'transition',
        quality: event.quality,
        sequence: event.sequence ?? null,
        dedupeKey: event.dedupeKey ?? null,
        gap:
          event.status === 'offline'
            ? { fromAt: event.observedAt ?? event.ts, toAt: null, reason: 'comm-loss' }
            : { fromAt: event.observedAt ?? event.ts, toAt: event.observedAt ?? event.ts, reason: 'comm-loss' },
      })
    }
  }
  return out
}

/** 从缺口事实适配（缺口不产生电平，只影响可判定性） */
export function adaptGaps(gaps: readonly DataGap[]): ProcessEvidence[] {
  return gaps.map((gap) => ({
    eventId: `gap:${gap.id}`,
    equipmentId: gap.equipmentId,
    pointId: null,
    observedAt: gap.fromAt,
    receivedAt: gap.fromAt,
    level: null,
    origin: 'transition' as const,
    quality: gap.quality,
    sequence: null,
    dedupeKey: `gap|${gap.id}`,
    gap: {
      fromAt: gap.fromAt,
      toAt: gap.toAt,
      reason: (gap.reason === 'comm-loss' || gap.reason === 'ingest-failure' || gap.reason === 'db-unavailable'
        ? gap.reason
        : 'unknown') as 'comm-loss' | 'ingest-failure' | 'db-unavailable' | 'unknown',
    },
  }))
}
