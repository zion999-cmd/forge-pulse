// 用**与测试目标相同**的连接配置删除隔离 schema（供 p010/db.ts 的异常清理使用）。
// 用法：node scripts/lib/drop-schemas.mjs schema1 schema2 ...
// 连接串来源：P010_PG_URL / FORGEPULSE_PG_URL / FORGEPULSE_VERIFY_PG_URL（不读 DATABASE_URL）。
const dsn = process.env.P010_PG_URL ?? process.env.FORGEPULSE_VERIFY_PG_URL ?? process.env.FORGEPULSE_PG_URL ?? ''
const schemas = process.argv.slice(2).filter((s) => /^[a-z0-9_]+$/i.test(s))
if (!dsn) {
  console.error('[drop-schemas] 未提供连接串（P010_PG_URL / FORGEPULSE_PG_URL）')
  process.exit(2)
}
if (schemas.length === 0) process.exit(0)
const { default: pg } = await import('pg')
const client = new pg.Client({ connectionString: dsn })
try {
  await client.connect()
  for (const schema of schemas) await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
  console.error(`[drop-schemas] 已清理：${schemas.join(',')}`)
} catch (err) {
  console.error(`[drop-schemas] 清理失败（需人工确认）：${String(err)}`)
  process.exitCode = 1
} finally {
  await client.end().catch(() => {})
}
