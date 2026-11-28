import { readFileSync } from 'node:fs'
import type { EquipmentConfig } from '../../../src/models/types'
import {
  assertValidPlantConfig,
  compilePlant,
  validatePlantConfig,
  type CompiledEquipment,
  type PlantConfig,
  type ValidationIssue,
} from '../../../src/models/domain/plantConfig'
import type { CollectorDeviceConfig, CollectorPointConfig } from '../modbus/collector/config'

/**
 * 正式设备配置加载（P004 §10）
 *
 * 职责：
 *  - 读取 JSON 配置包 → 严格校验（错误即失败，不静默降级）；
 *  - 编译为现有运行时 `EquipmentConfig[]`（derive.ts / ingest / API 共用，无第二套算法）；
 *  - 编译为采集端设备清单（支持"一设备多端点""一端点多设备"）。
 *
 * mock 配置仅作为 POC 演示数据，不再充当生产注册中心。
 */

export interface LoadedPlant {
  plant: PlantConfig
  compiled: CompiledEquipment[]
  equipment: EquipmentConfig[]
  issues: ValidationIssue[]
}

export function loadPlantConfig(path: string): PlantConfig {
  const raw = JSON.parse(readFileSync(path, 'utf8')) as PlantConfig
  const issues = validatePlantConfig(raw)
  const errors = issues.filter((i) => i.severity === 'error')
  if (errors.length > 0) {
    throw new Error(
      `设备配置校验失败（${errors.length} 项，文件 ${path}）：\n- ${errors.map((e) => `[${e.code}] ${e.message}`).join('\n- ')}`,
    )
  }
  return raw
}

export function loadPlant(path: string, at = Date.now()): LoadedPlant {
  const plant = loadPlantConfig(path)
  const compiled = compilePlant(plant, { at })
  return {
    plant,
    compiled: compiled.equipment,
    equipment: compiled.equipment.map((c) => c.config),
    issues: [...validatePlantConfig(plant), ...compiled.issues],
  }
}

export function compileCollectorDevices(
  plant: PlantConfig,
  collectorId: string,
  at: number,
  options: { pollIntervalMs?: number; timeoutMs?: number } = {},
): CollectorDeviceConfig[] {
  const endpoints = plant.endpoints.filter((e) => e.collectorId === collectorId && e.status === 'active')
  const devices: CollectorDeviceConfig[] = []

  for (const endpoint of endpoints) {
    const channels = plant.channels.filter((c) => c.endpointId === endpoint.endpointId)
    const channelIds = new Set(channels.map((c) => c.channelId))
    const activeBindings = plant.bindings.filter(
      (b) => channelIds.has(b.channelId) && at >= b.effectiveFrom && (b.effectiveTo == null || at < b.effectiveTo),
    )

    // 端点可以承载多台设备的通道：按 equipmentId 分组 → 每组一个轮询实例
    const byEquipment = new Map<string, { point: CollectorPointConfig }[]>()
    for (const binding of activeBindings) {
      const point = plant.points.find((p) => p.pointId === binding.pointId)
      const channel = channels.find((c) => c.channelId === binding.channelId)
      if (!point || !channel) continue
      const list = byEquipment.get(point.equipmentId) ?? []
      list.push({
        point: {
          pointId: point.pointId,
          channel: point.code,
          registerType: channel.registerType,
          address: channel.address,
          bit: channel.bit,
          activeLevel: channel.activeLevel,
          debounceMs: channel.debounceMs,
          quality: 'good',
        },
      })
      byEquipment.set(point.equipmentId, list)
    }

    for (const [equipmentId, entries] of byEquipment) {
      devices.push({
        equipmentId,
        // 同一设备可能来自多个端点：以 instanceId 区分轮询器，但事件仍归属同一 equipmentId
        instanceId: `${equipmentId}@${endpoint.endpointId}`,
        host: endpoint.host,
        port: endpoint.port,
        unitId: endpoint.unitId,
        pollIntervalMs: options.pollIntervalMs ?? endpoint.pollIntervalMs,
        timeoutMs: options.timeoutMs ?? endpoint.timeoutMs,
        reconnectDelayMs: 500,
        failureThreshold: 3,
        points: entries.map((e) => e.point),
      })
    }
  }

  return devices
}

export function compileCollectorConfig(
  plant: PlantConfig,
  collectorId: string,
  at: number,
  options: { ingestUrl: string; ingestToken: string; queuePath: string },
) {
  return {
    collectorId,
    ingestUrl: options.ingestUrl,
    ingestToken: options.ingestToken,
    flushIntervalMs: 400,
    maxBatchSize: 200,
    retry: { maxAttempts: 5, baseDelayMs: 200, maxDelayMs: 3000 },
    queue: { path: options.queuePath, maxEvents: 5000, overflow: 'drop-oldest' as const },
    devices: compileCollectorDevices(plant, collectorId, at),
  }
}

/** 供 CLI/测试使用：只校验不抛错 */
export function checkPlantConfig(path: string): ValidationIssue[] {
  const plant = JSON.parse(readFileSync(path, 'utf8')) as PlantConfig
  return [...validatePlantConfig(plant), ...compilePlant(plant, { at: Date.now() }).issues]
}

export { assertValidPlantConfig }
