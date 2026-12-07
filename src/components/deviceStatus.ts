/**
 * 设备卡状态文案（纯函数，单一来源）
 *
 * 背景：`stale=true` 且持久化状态仍是 `online` 时，顶部徽标与底部说明曾分别显示"通信中断 · 数据过期"与
 * "通信中断，非待机"，用户看到自相矛盾的状态。所有位置统一调用本模块，保证同一状态只有一种表述。
 */
import type { EquipmentState } from '../models/types'

export type CommTone = 'ok' | 'warn' | 'danger'

export function isCommInterrupted(state: Pick<EquipmentState, 'commStatus' | 'stale'>): boolean {
  return state.commStatus === 'offline' || state.stale === true
}

/** 顶部徽标文案 */
export function commBadgeLabel(state: Pick<EquipmentState, 'commStatus' | 'stale' | 'phase'>): string {
  if (state.stale === true) return '通信中断 · 数据过期'
  if (state.commStatus === 'offline') return '通信中断'
  if (state.commStatus === 'degraded') return '通信质量下降'
  return state.phase === 'idle' ? '在线 · 待机' : '在线 · 运行中'
}

export function commBadgeTone(state: Pick<EquipmentState, 'commStatus' | 'stale'>): CommTone {
  if (isCommInterrupted(state)) return 'danger'
  return state.commStatus === 'degraded' ? 'warn' : 'ok'
}

/** 当前动作区的大字标签（中断时不得显示 stale 的旧阶段） */
export function phaseHeadline(state: Pick<EquipmentState, 'commStatus' | 'stale' | 'phaseLabel'>): string {
  if (state.stale === true) return '通信中断 · 数据过期'
  if (state.commStatus === 'offline') return '状态未知'
  return state.phaseLabel
}

/** 底部通信状态行（与顶部徽标同一判定，禁止在 stale 时仍写"Modbus 通信正常"） */
export function footerCommLabel(state: Pick<EquipmentState, 'commStatus' | 'stale'>): string {
  if (state.stale === true) return 'Modbus 通信中断 · 数据过期'
  if (state.commStatus === 'offline') return 'Modbus 连接超时'
  if (state.commStatus === 'degraded') return '通信质量下降'
  return 'Modbus 通信正常'
}

/** 右侧时长下方的说明行 */
export function durationCaption(state: Pick<EquipmentState, 'commStatus' | 'stale' | 'phase'>, formattedDuration: string): string {
  if (state.stale === true) return '通信中断 · 数据过期'
  if (state.commStatus === 'offline') return '通信中断，非待机'
  return state.phase === 'idle' ? `已待机 ${formattedDuration}` : '持续时间'
}
