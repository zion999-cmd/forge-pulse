#!/usr/bin/env node
/**
 * 生成本地联调用 Collector 配置（保证与正式设备配置一致，仅把连接地址指向模拟从站）
 *
 * 输入：
 *  - 正式配置包（PLANT_CONFIG，默认 `server/config/plant.poc.json`）：设备 ID、端点 unitId/poll/timeout、通道寄存器地址
 *  - 模拟器配置（SIMULATOR_CONFIG，默认 `server/config/simulator.example.json`）：本地 host/port
 *  - `INGEST_URL`：API 实际投递地址（由调用方注入，不允许隐式固定端口）
 *
 * 输出：`.run/collector.local.json`
 *
 * 纪律：设备身份、unitId、寄存器地址、去抖与轮询参数**一律取自正式配置**，只有 host/port 换成模拟从站，
 * 避免出现"联调参数与正式配置各写一套"的漂移。
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'

const plantPath = process.env.PLANT_CONFIG ?? 'server/config/plant.poc.json'
const simulatorPath = process.env.SIMULATOR_CONFIG ?? 'server/config/simulator.example.json'
const outPath = process.env.COLLECTOR_CONFIG_OUT ?? '.run/collector.local.json'
const ingestUrl = (process.env.INGEST_URL ?? '').trim()
const ingestToken = (process.env.INGEST_TOKEN ?? '').trim()
if (ingestUrl.length === 0) {
  console.error('[gen-collector-local] 需要 INGEST_URL（例如 http://127.0.0.1:8104/api/v1/ingest）')
  process.exit(2)
}

const plant = JSON.parse(readFileSync(plantPath, 'utf8'))
const simulator = JSON.parse(readFileSync(simulatorPath, 'utf8'))

const slaveByEquipment = new Map(simulator.slaves.map((slave) => [slave.equipmentId, slave]))
const endpointById = new Map((plant.endpoints ?? []).map((endpoint) => [endpoint.endpointId, endpoint]))
const channelById = new Map((plant.channels ?? []).map((channel) => [channel.channelId, channel]))
const bindings = plant.bindings ?? []
const points = plant.points ?? []

const devices = (plant.equipment ?? []).map((equipment) => {
  const slave = slaveByEquipment.get(equipment.equipmentId)
  if (!slave) throw new Error(`模拟器缺少设备 ${equipment.equipmentId} 的从站定义`)
  const binding = bindings.find((entry) => entry.pointId.startsWith(`${equipment.equipmentId}.`))
  const endpoint = binding ? endpointById.get(channelById.get(binding.channelId)?.endpointId) : undefined
  const devicePoints = points
    .filter((point) => point.equipmentId === equipment.equipmentId)
    .map((point) => {
      const deviceBinding = bindings.find((entry) => entry.pointId === point.pointId)
      const channel = deviceBinding ? channelById.get(deviceBinding.channelId) : undefined
      if (!channel) throw new Error(`设备 ${equipment.equipmentId} 的点位 ${point.pointId} 缺少通道绑定`)
      return {
        pointId: point.pointId,
        channel: point.code,
        registerType: channel.registerType,
        address: channel.address,
        activeLevel: channel.activeLevel,
        debounceMs: channel.debounceMs,
      }
    })
  if (devicePoints.length === 0) throw new Error(`设备 ${equipment.equipmentId} 在正式配置中没有任何点位`)
  return {
    equipmentId: equipment.equipmentId,
    // 只有连接地址来自模拟器；unitId / 轮询 / 超时取自正式配置端点
    host: slave.host,
    port: slave.port,
    unitId: slave.unitId,
    pollIntervalMs: endpoint?.pollIntervalMs ?? 200,
    timeoutMs: endpoint?.timeoutMs ?? 1000,
    reconnectDelayMs: 500,
    failureThreshold: 3,
    points: devicePoints,
  }
})

const config = {
  collectorId: `collector-local-${process.pid}`,
  ingestUrl,
  ingestToken,
  flushIntervalMs: 400,
  maxBatchSize: 200,
  retry: { maxAttempts: 5, baseDelayMs: 200, maxDelayMs: 3000 },
  queue: { path: '.data/collector-local-queue.json', maxEvents: 5000, overflow: 'drop-oldest' },
  devices,
}
mkdirSync(outPath.replace(/\/[^/]+$/, ''), { recursive: true })
writeFileSync(outPath, JSON.stringify(config, null, 2) + '\n')
console.log(
  `[gen-collector-local] ${outPath}：设备 ${devices.length} 台，投递 ${ingestUrl}；` +
    `unitId=${devices.map((d) => `${d.equipmentId}:${d.unitId}@${d.host}:${d.port}`).join(', ')}`,
)
