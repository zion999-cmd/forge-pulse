// PostgreSQL 连接自检（scripts/runtime-lib.sh check_db 调用）
// 输出一行：OK <db> <user> <addr>:<port> <version>   或   ERR <sqlstate|code> <message>
// 只读：不建表、不写数据、不回退 SQLite。
const dsn = process.env.DATABASE_URL ?? ''
if (!dsn) {
  console.log('ERR NO_DSN 未配置 DATABASE_URL')
  process.exit(1)
}
const { default: pg } = await import('pg')
const pool = new pg.Pool({ connectionString: dsn, connectionTimeoutMillis: 5000, max: 1 })
try {
  const r = await pool.query(
    'select current_database() as db, current_user as usr, inet_server_addr()::text as addr, inet_server_port() as port, version() as v',
  )
  const row = r.rows[0]
  const version = String(row.v).split(' ').slice(0, 2).join(' ')
  console.log(`OK ${row.db} ${row.usr} ${row.addr ?? 'local'}:${row.port ?? 0} ${version}`)
} catch (e) {
  console.log(`ERR ${e.code ?? 'UNKNOWN'} ${String(e.message).replace(/\s+/g, ' ')}`)
  process.exitCode = 1
} finally {
  await pool.end().catch(() => {})
}
