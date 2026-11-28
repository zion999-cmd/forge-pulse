import { openDatabase } from '../db/database'
import { Repository } from '../db/repository'
import { IngestionService } from '../ingest/service'
import { seedConfigs } from '../domain/equipment'
import { createApiServer } from './server'

/**
 * 后端服务入口（P002 最小实现）。
 *   npm run server            # 默认 127.0.0.1:8090
 *   PORT=8090 P002_DB=.data/p002.sqlite npm run server
 */
const port = Number(process.env.PORT ?? 8090)
const host = process.env.HOST ?? '127.0.0.1'
const dbFile = process.env.P002_DB ?? '.data/p002.sqlite'

const db = openDatabase(dbFile)
const repo = new Repository(db)
const configs = seedConfigs()
repo.upsertEquipment(configs, Date.now())
const service = new IngestionService(repo, configs, { defaultCollectorId: 'collector-01' })

const api = createApiServer({ repo, service, configs, port, host })
const actual = await api.listen()
console.log(`[forge-pulse] API 已启动 http://${host}:${actual}  (db=${dbFile})`)
console.log('[forge-pulse] 端点：/api/v1/equipment /equipment/{id}/state /events /cycles /phases /metrics /health /export/events /stream')

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, async () => {
    await api.close()
    db.close()
    process.exit(0)
  })
}
