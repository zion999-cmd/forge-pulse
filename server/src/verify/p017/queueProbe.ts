/**
 * 队列所有权探针（供多进程测验用）：按给定路径构造队列，打印是否持有所有权，然后按指令驻留或退出。
 * 直接复用生产 `PersistentEventQueue`，不模拟实现。
 */
import { PersistentEventQueue } from '../../modbus/collector/queue'

const path = process.argv[2]
const holdMs = Number(process.argv[3] ?? 0)
if (!path) {
  console.error('usage: queueProbe <path> [holdMs]')
  process.exit(2)
}
const queue = new PersistentEventQueue({ path, maxEvents: 5000, overflow: 'drop-oldest' })
const owns = queue.ownsQueue()
const stats = queue.stats()
console.log(JSON.stringify({ pid: process.pid, owns, size: queue.size(), stats: { enqueued: stats.enqueued, acked: stats.acked, persistFailures: stats.persistFailures } }))
if (!owns) process.exit(0)
setTimeout(() => {
  queue.releaseOwnership()
  process.exit(0)
}, holdMs)
