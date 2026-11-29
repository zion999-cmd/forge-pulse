import { workerData } from 'node:worker_threads'
import { DatabaseSync } from 'node:sqlite'

/**
 * 异步执行器进程（R03 边界验证用）
 *
 * 持有数据库连接的 worker 线程：所有 SQL 在这里被**异步**执行（node:sqlite 的同步调用
 * 被包成 Promise），主线程通过 worker-bridge 以同步语义调用。
 *
 * 目的：证明"业务逻辑（Repository/IngestionService）不需要复制"就能跑在异步驱动上；
 * P005 接 PostgreSQL 时，把这里的 DatabaseSync 换成 `pg.Pool` 即可，协议不变。
 */

const { port, signal } = workerData
const flag = new Int32Array(signal)

const db = new DatabaseSync(workerData.file)
db.exec('PRAGMA journal_mode = WAL')
db.exec('PRAGMA foreign_keys = ON')

/** 与 SqliteDatabase 适配器保持一致：boolean → 0/1，undefined → null */
function normalizeParams(params = []) {
  return params.map((p) => {
    if (p === undefined) return null
    if (typeof p === 'boolean') return p ? 1 : 0
    return p
  })
}

async function run(op, payload) {
  const params = normalizeParams(payload?.params)
  switch (op) {
    case 'exec':
      db.exec(payload.sql)
      return null
    case 'run': {
      const stmt = db.prepare(payload.sql)
      const info = stmt.run(...params)
      return { changes: Number(info.changes) }
    }
    case 'all': {
      const stmt = db.prepare(payload.sql)
      return stmt.all(...params)
    }
    case 'get': {
      const stmt = db.prepare(payload.sql)
      return stmt.get(...params)
    }
    case 'begin':
      db.exec('BEGIN IMMEDIATE')
      return null
    case 'commit':
      db.exec('COMMIT')
      return null
    case 'rollback':
      db.exec('ROLLBACK')
      return null
    case 'close':
      db.close()
      return null
    default:
      throw new Error(`unknown op: ${op}`)
  }
}

port.on('message', async (msg) => {
  const { id, op, payload } = msg
  try {
    const result = await run(op, payload)
    port.postMessage({ id, ok: true, result })
  } catch (err) {
    port.postMessage({ id, ok: false, error: String(err?.message ?? err) })
  } finally {
    Atomics.store(flag, 0, 1)
    Atomics.notify(flag, 0)
  }
})

port.postMessage({ id: 0, ok: true, result: 'ready' })
Atomics.store(flag, 0, 1)
Atomics.notify(flag, 0)
