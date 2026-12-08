import { openDatabase } from '/Users/bx/Workspace/oee/server/src/db/database'
import { Repository } from '/Users/bx/Workspace/oee/server/src/db/repository'
const db = await openDatabase(process.env.DATABASE_URL!, { migrate: false })
const repo = new Repository(db)
for (const id of ['press01', 'print']) {
  if (id === 'print') break
  const t0 = Date.now()
  const events = await repo.loadEvents({ equipmentId: id })
  const t1 = Date.now()
  console.log(`${id}: events=${events.length} loadMs=${t1 - t0}`)
}
await db.close()
