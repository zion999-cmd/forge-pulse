import { openDatabase } from '../db/database'
import { Repository } from '../db/repository'
import { IngestionService } from '../ingest/service'
import { seedConfigs } from '../domain/equipment'
import { loadPlant } from '../domain/plant'
import { PlantRepository } from '../db/plantRepository'
import { EventHub } from './hub'
import { createApiServer } from './server'

/**
 * 后端服务入口。
 *
 *   npm run server                                   # 默认 127.0.0.1:8090
 *   PORT=8090 P002_DB=.data/p002.sqlite INGEST_TOKEN=xxx npm run server
 *
 * INGEST_TOKEN 未设置时 POST /api/v1/ingest 返回 503（写入接口关闭），
 * 避免在无认证情况下暴露写入面。
 */
const port = Number(process.env.PORT ?? 8090)
const host = process.env.HOST ?? '127.0.0.1'
const dbFile = process.env.P002_DB ?? '.data/p002.sqlite'
const ingestToken = process.env.INGEST_TOKEN ?? ''

const plantConfigPath = process.env.PLANT_CONFIG ?? ''

const db = openDatabase(dbFile)
const repo = new Repository(db)

/**
 * 设备配置来源（P004）：
 *  - 设置 PLANT_CONFIG 时从正式配置包加载（严格校验，失败即退出）；
 *  - 未设置时使用 POC 默认配置（`src/mock/equipmentConfig.ts`，仅作演示默认）。
 */
let configs
if (plantConfigPath) {
  const loaded = loadPlant(plantConfigPath, Date.now())
  const plantRepo = new PlantRepository(db)
  plantRepo.applyPlantConfig(loaded.plant, Date.now())
  configs = loaded.equipment
  repo.upsertEquipment(configs, Date.now())
  const unimplemented = loaded.compiled.filter((c) => !c.ruleImplemented).map((c) => c.config.id)
  console.log(
    `[forge-pulse] 已加载配置 ${loaded.plant.configVersion}（${plantConfigPath}）：设备 ${configs.length} 台` +
      (unimplemented.length ? `；仅采集（无规则）：${unimplemented.join(',')}` : ''),
  )
} else {
  configs = seedConfigs()
  repo.upsertEquipment(configs, Date.now())
}

const hub = new EventHub()
const service = new IngestionService(repo, configs, {
  defaultCollectorId: 'collector-01',
  onPersisted: (events, info) => {
    hub.publish(events)
    void info
  },
})

const api = createApiServer({ repo, service, configs, hub, ingest: { token: ingestToken }, port, host })
const actual = await api.listen()
console.log(`[forge-pulse] API 已启动 http://${host}:${actual}  (db=${dbFile})`)
console.log(`[forge-pulse] 写入接口：${ingestToken ? '已启用（Bearer Token）' : '已关闭（未设置 INGEST_TOKEN）'}`)

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, async () => {
    await api.close()
    db.close()
    process.exit(0)
  })
}
