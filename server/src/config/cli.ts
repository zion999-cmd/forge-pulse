import { rmSync } from 'node:fs'
import { openDatabase } from '../db/database'
import { PlantRepository } from '../db/plantRepository'
import { ConfigStore } from './store'
import { checkPlantConfig, loadPlantConfig } from '../domain/plant'
import { compilePlant, validatePlantConfig } from '../../../src/models/domain/plantConfig'

/**
 * 配置命令行（P004 §10 的最小闭环，不含管理 UI）
 *
 *   npm run config -- validate server/config/plant.multi.json
 *   npm run config -- activate server/config/plant.multi.json
 *   npm run config -- list plant
 *   npm run config -- rollback <configVersionId>
 *   npm run config -- active plant
 */
const [cmd, arg] = process.argv.slice(2)
const dbFile = process.env.P002_DB ?? '.data/p002.sqlite'
const db = await openDatabase(process.env.DATABASE_URL ?? dbFile)
const store = new ConfigStore(db)

const usage = `用法：
  config validate <file>      校验配置包（不写库）
  config activate <file>      校验并生效（存档旧版本）
  config list [kind]          列出版本历史（默认 plant）
  config rollback <id>        回滚到指定版本
  config active [kind]        显示当前生效版本`

try {
  switch (cmd) {
    case 'validate': {
      if (!arg) throw new Error('缺少配置文件路径')
      const issues = checkPlantConfig(arg)
      const errors = issues.filter((i) => i.severity === 'error')
      for (const i of issues) console.log(`${i.severity === 'error' ? 'ERROR' : 'WARN '} [${i.code}] ${i.message}`)
      console.log(errors.length === 0 ? '校验通过' : `校验失败：${errors.length} 项错误`)
      process.exitCode = errors.length ? 1 : 0
      break
    }
    case 'activate': {
      if (!arg) throw new Error('缺少配置文件路径')
      const plant = loadPlantConfig(arg)
      // R02：校验 + 编译错误（含规则构造失败）共同决定能否生效
      const compiled = compilePlant(plant, { at: Date.now() })
      const issues = [...validatePlantConfig(plant), ...compiled.issues]
      const record = await store.saveDraft({ kind: 'plant', version: plant.configVersion, payload: plant, issues })
      if (record.status === 'rejected') {
        console.error('配置校验未通过，拒绝生效：')
        for (const i of record.issues.filter((x) => x.severity === 'error')) console.error(`  [${i.code}] ${i.message}`)
        process.exitCode = 1
        break
      }
      const errors = issues.filter((i) => i.severity === 'error')
      if (errors.length > 0) {
        console.error(`编译/校验存在 ${errors.length} 项错误，拒绝生效：`)
        for (const e of errors) console.error(`  [${e.code}] ${e.message}`)
        process.exitCode = 1
        break
      }
      const active = await store.activate(record.configVersionId)
      const plantRepo = new PlantRepository(db)
      await plantRepo.applyPlantConfig(plant, Date.now())
      console.log(`已生效 ${active.version}（${active.configVersionId}）；设备 ${plant.equipment.length}，点位 ${plant.points.length}`)
      break
    }
    case 'list': {
      const kind = (arg ?? 'plant') as 'plant'
      const rows = await store.list(kind)
      if (rows.length === 0) console.log('（无版本）')
      for (const r of rows) {
        console.log(`${r.status.padEnd(8)} ${r.version.padEnd(16)} ${r.configVersionId}  ${new Date(r.createdAt).toISOString()}`)
      }
      break
    }
    case 'rollback': {
      if (!arg) throw new Error('缺少版本 ID')
      const record = await store.rollback(arg)
      const plantRepo = new PlantRepository(db)
      await plantRepo.applyPlantConfig(record.payload as never, Date.now())
      console.log(`已回滚到 ${record.version}（${record.configVersionId}）`)
      break
    }
    case 'active': {
      const active = await store.active((arg ?? 'plant') as 'plant')
      if (!active) console.log('（无生效版本）')
      else console.log(`${active.version}  ${active.configVersionId}  activatedAt=${active.activatedAt}`)
      break
    }
    default:
      console.log(usage)
  }
} finally {
  await db.close()
  if (process.env.CONFIG_CLI_CLEAN === '1') rmSync('.data/config-cli.sqlite', { force: true })
}
