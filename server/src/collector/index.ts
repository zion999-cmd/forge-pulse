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
const configPath = process.argv[2] ?? process.env.COLLECTOR_CONFIG ?? 'server/config/collector.example.json'
const config = loadCollectorConfig(configPath)
if (!config.ingestToken) config.ingestToken = process.env.INGEST_TOKEN ?? ''
// 投递地址必须来自**明确的运行配置**：显式 INGEST_URL > 配置文件里的 ingestUrl
// （不用隐式固定端口；chain 脚本会按实际 API 端口注入 INGEST_URL）
const ingestUrlFromEnv = (process.env.INGEST_URL ?? '').trim()
if (ingestUrlFromEnv.length > 0) config.ingestUrl = ingestUrlFromEnv

const collector = new Collector(config, { onLog: (line) => console.log(`[collector] ${line}`) })

/**
 * 启动即校验队列文件所有权（原子独占 `O_CREAT|O_EXCL`）：
 * 拿不到所有权 → 直接 exit 3，**不进入采集与投递生命周期**，也不触碰队列文件。
 */
try {
  collector.start()
  console.log(`[collector] ${config.collectorId} 已启动，设备 ${config.devices.length} 台，投递至 ${config.ingestUrl}`)
} catch (err) {
  const code = (err as { errorCode?: string }).errorCode ?? 'QUEUE_OWNER_CONFLICT'
  console.error(`[collector] 启动失败（${code}）：${(err as Error).message}`)
  if (code === 'QUEUE_OWNER_STALE_LOCK' || code === 'QUEUE_OWNER_LOCK_UNREADABLE') {
    console.error(
      '[collector] 所有权锁未自动接管。请按运维手册确认持有进程已退出后，人工删除锁文件再启动：\n' +
        `  rm -f "${config.queue.path}.owner"`,
    )
  }
  process.exit(3)
}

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
