import { loadCollectorConfig } from '../modbus/collector/config'
import { createLogger, setRootLogger } from '../observability/logger'

setRootLogger(createLogger({ service: 'collector' }))
import { Collector } from '../modbus/collector/collector'

/**
 * 采集端入口（P003）。
 *
 *   INGEST_TOKEN=xxx npm run collector -- server/config/collector.example.json
 *
 * 采集端只负责「读寄存器 → 边沿识别 → 去抖 → 事件 → 投递」，
 * 不做阶段/周期计算（规则引擎唯一权威在服务端）。
 */
const configPath = process.argv[2] ?? 'server/config/collector.example.json'
const config = loadCollectorConfig(configPath)
if (!config.ingestToken) config.ingestToken = process.env.INGEST_TOKEN ?? ''

const collector = new Collector(config, { onLog: (line) => console.log(`[collector] ${line}`) })
collector.start()
console.log(`[collector] ${config.collectorId} 已启动，设备 ${config.devices.length} 台，投递至 ${config.ingestUrl}`)

const report = setInterval(() => {
  const s = collector.stats()
  console.log(
    `[collector] queue=${s.queue.size}/${s.queue.capacity} flushed=${s.flushedBatches} failed=${s.failedBatches} retries=${s.retries} dropped=${s.queue.dropped}`,
  )
  for (const d of s.devices) {
    console.log(`  - ${d.equipmentId} ${d.phase} latency=${d.lastLatencyMs ?? '-'}ms fails=${d.consecutiveFailures} ${d.lastError ?? ''}`)
  }
}, 10_000)

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, async () => {
    clearInterval(report)
    await collector.stop()
    process.exit(0)
  })
}
