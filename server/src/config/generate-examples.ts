import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { buildPocPlant, buildMultiPlant } from '../verify/p004/fixtures'
import { validatePlantConfig } from '../../../src/models/domain/plantConfig'

/**
 * 生成正式配置样例（避免手写 JSON 与代码夹具漂移）：
 *   npm run config:examples
 */
const root = resolve(import.meta.dirname, '../../..')
const targets: [string, ReturnType<typeof buildPocPlant>][] = [
  ['server/config/plant.poc.json', buildPocPlant()],
  ['server/config/plant.multi.json', buildMultiPlant()],
]

for (const [file, plant] of targets) {
  const errors = validatePlantConfig(plant).filter((i) => i.severity === 'error')
  if (errors.length) {
    console.error(`配置样例 ${file} 校验失败：`)
    for (const e of errors) console.error(`  [${e.code}] ${e.message}`)
    process.exit(1)
  }
  writeFileSync(resolve(root, file), JSON.stringify(plant, null, 2) + '\n', 'utf8')
  console.log(`已生成 ${file}（设备 ${plant.equipment.length}，点位 ${plant.points.length}，规则版本 ${plant.ruleVersions.length}）`)
}
