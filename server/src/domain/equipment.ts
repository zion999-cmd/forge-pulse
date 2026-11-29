import { DEFAULT_EQUIPMENT } from '../../../src/mock/equipmentConfig'
import type { EquipmentConfig } from '../../../src/models/types'
import type { Repository } from '../db/repository'

/**
 * 设备主数据来源。
 *
 * 阶段一（P002）：与前端共用 src/mock/equipmentConfig.ts 的同一份定义，
 * 保证 Mock、后端、Dashboard 的设备/点位/规则完全一致，避免"两份配置漂移"。
 * P003 接入真实 Modbus 后，点位扩展仍走同一结构；P004 起可由数据库承载并做版本化下发。
 */
export function seedConfigs(): EquipmentConfig[] {
  return DEFAULT_EQUIPMENT
}

export function configById(configs: EquipmentConfig[], id: string): EquipmentConfig | undefined {
  return configs.find((c) => c.id === id)
}

/** 从数据库读回设备定义（用于"重启后一致性"验证） */
export async function loadConfigsFromDb(repo: Repository): Promise<EquipmentConfig[]> {
  const configs = await repo.listEquipment()
  return configs.map((c) => ({
    ...c,
    // DB 中只存规则主体；demo 时序参数仅服务于前端模拟，服务端不需要
    demo: { timing: { pressMs: [0, 0], holdMs: [0, 0], returnMs: [0, 0], idleMs: [0, 0], arcMs: [0, 0], arcIdleMs: [0, 0], anomalyRate: 0 }, uptime: 1 },
  }))
}
