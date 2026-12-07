#!/usr/bin/env node
/**
 * 生成本地联调用 Collector 配置（保证与正式设备配置一致，仅把连接地址指向模拟从站）
 *
 * 输入（权威顺序）：
 *  - **API 当前有效设备配置** `GET /api/v1/equipment`（= 运行中 API 已加载的生效配置版本或配置包，
 *    绝不读取可能过期的本地配置文件）：equipmentId、unitId、poll/timeout、点位寄存器地址/有效电平
 *  - 模拟器配置（SIMULATOR_CONFIG）：**仅提供本地 host/port**
 *  - `INGEST_URL`：API 实际投递地址（由调用方注入，不允许隐式固定端口）
 *
 * 校验：模拟器与 API 的设备身份必须完全一致（双向），unitId 必须相同；缺失任一正式字段即失败，
 * 不用默认值掩盖缺失（debounceMs 除外：该字段不在运行态契约中，可用 SIM_DEBOUNCE_MS 指定，缺省 40ms 并打印说明）。
 *
 * 输出：`.run/collector.local.json`
 *
 * 纪律：设备身份、unitId、寄存器地址、去抖与轮询参数**一律取自正式配置**，只有 host/port 换成模拟从站，
 * 避免出现"联调参数与正式配置各写一套"的漂移。
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'

const apiBase = (process.env.API_BASE ?? `http://127.0.0.1:${process.env.PORT ?? '8104'}`).replace(/\/+$/, '')
const simulatorPath = process.env.SIMULATOR_CONFIG ?? 'server/config/simulator.example.json'
const outPath = process.env.COLLECTOR_CONFIG_OUT ?? '.run/collector.local.json'
const ingestUrl = (process.env.INGEST_URL ?? '').trim()
const ingestToken = (process.env.INGEST_TOKEN ?? '').trim()
const debounceMs = Number(process.env.SIM_DEBOUNCE_MS ?? 40)
if (ingestUrl.length === 0) {
  console.error('[gen-collector-local] 需要 INGEST_URL（例如 http://127.0.0.1:8104/api/v1/ingest）')
  process.exit(2)
}
if (!Number.isFinite(debounceMs) || debounceMs < 0) {
  console.error('[gen-collector-local] SIM_DEBOUNCE_MS 必须是 ≥0 的数值')
  process.exit(2)
}

const simulator = JSON.parse(readFileSync(simulatorPath, 'utf8'))
const slaves = Array.isArray(simulator.slaves) ? simulator.slaves : []
if (slaves.length === 0) {
  console.error(`[gen-collector-local] 模拟器配置 ${simulatorPath} 没有任何从站`)
  process.exit(3)
}
const slaveByEquipment = new Map(slaves.map((slave) => [slave.equipmentId, slave]))

// ---- 权威来源：运行中 API 的**当前有效**设备配置 ----
const response = await fetch(`${apiBase}/api/v1/equipment`)
if (!response.ok) {
  console.error(`[gen-collector-local] 读取 API 设备配置失败：HTTP ${response.status}（${apiBase}/api/v1/equipment）`)
  process.exit(4)
}
const body = await response.json()
const equipmentList = Array.isArray(body?.data) ? body.data : []
if (equipmentList.length === 0) {
  console.error('[gen-collector-local] API 返回空设备列表：无法生成 Collector 配置（拒绝用默认值兜底）')
  process.exit(4)
}

// ---- 校验 1：设备身份双向一致 ----
const apiIds = new Set(equipmentList.map((entry) => entry.equipmentId))
const simIds = new Set(slaves.map((slave) => slave.equipmentId))
const missingInSim = [...apiIds].filter((id) => !simIds.has(id))
const extraInSim = [...simIds].filter((id) => !apiIds.has(id))
if (missingInSim.length > 0 || extraInSim.length > 0) {
  console.error(
    `[gen-collector-local] 设备身份不一致，拒绝启动：` +
      `模拟器缺少 ${missingInSim.join(',') || '(无)'}；模拟器多出 ${extraInSim.join(',') || '(无)'}`,
  )
  process.exit(3)
}

const devices = equipmentList.map((equipment) => {
  const slave = slaveByEquipment.get(equipment.equipmentId)
  const modbus = equipment.modbus ?? {}
  const missing = []
  for (const key of ['unitId', 'pollIntervalMs', 'timeoutMs']) {
    if (!Number.isFinite(Number(modbus[key]))) missing.push(`modbus.${key}`)
  }
  // ---- 校验 2：unitId 必须与运行中配置一致 ----
  if (Number(modbus.unitId) !== Number(slave.unitId)) {
    console.error(
      `[gen-collector-local] Unit ID 不一致，拒绝启动：设备 ${equipment.equipmentId} ` +
        `API=${String(modbus.unitId)} / 模拟器=${String(slave.unitId)}`,
    )
    process.exit(3)
  }
  const points = Array.isArray(equipment.points) ? equipment.points : []
  if (points.length === 0) {
    console.error(`[gen-collector-local] 设备 ${equipment.equipmentId} 在运行配置中没有任何点位（拒绝用默认值兜底）`)
    process.exit(3)
  }
  const devicePoints = points.map((point) => {
    for (const key of ['registerType', 'address', 'activeLevel']) {
      if (point[key] === undefined || point[key] === null) missing.push(`${point.pointId}.${key}`)
    }
    return {
      pointId: point.pointId,
      channel: point.channel,
      registerType: point.registerType,
      address: Number(point.address),
      activeLevel: Number(point.activeLevel),
      debounceMs,
    }
  })
  if (missing.length > 0) {
    console.error(
      `[gen-collector-local] 设备 ${equipment.equipmentId} 缺少正式字段：${missing.join(', ')}（拒绝启动）`,
    )
    process.exit(3)
  }
  return {
    equipmentId: equipment.equipmentId,
    // 只有连接地址来自模拟器；unitId / 轮询 / 超时来自 API 当前有效配置
    host: slave.host,
    port: Number(slave.port),
    unitId: Number(modbus.unitId),
    pollIntervalMs: Number(modbus.pollIntervalMs),
    timeoutMs: Number(modbus.timeoutMs),
    reconnectDelayMs: 500,
    failureThreshold: 3,
    points: devicePoints,
  }
})
console.warn(`[gen-collector-local] debounceMs=${debounceMs}ms（运行态契约未暴露该字段；可用 SIM_DEBOUNCE_MS 指定）`)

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
  `[gen-collector-local] ${outPath}：权威来源 ${apiBase}/api/v1/equipment；设备 ${devices.length} 台，投递 ${ingestUrl}；` +
    `unitId=${devices.map((d) => `${d.equipmentId}:${d.unitId}@${d.host}:${d.port}`).join(', ')}`,
)
