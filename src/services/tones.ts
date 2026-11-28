import type { EquipmentRuntime } from '../models/types'

export type UiTone = 'ok' | 'warn' | 'danger' | 'info' | 'muted' | 'accent'

/** 设备当前状态对应的界面色调（通信中断优先于动作阶段） */
export function phaseToneOf(runtime: EquipmentRuntime): UiTone {
  if (runtime.state.commStatus === 'offline') return 'danger'
  switch (runtime.state.phase) {
    case 'pressing':
    case 'returning':
      return 'info'
    case 'bottom':
    case 'arc-active':
      return 'ok'
    case 'unknown':
      return 'danger'
    default:
      return 'muted'
  }
}
