#!/usr/bin/env node
/**
 * 启动配置来源验证（隔离库；不触碰既有验收库）
 *
 * 场景：
 *  S1 PostgreSQL 已有 active 配置 → 按既有版本恢复机制启动（不重写、不改版本）
 *  S2 PostgreSQL 空库且无 PLANT_CONFIG → **拒绝启动**（退出码≠0），且零设备写入
 *  S3 空库 + 显式 PLANT_CONFIG（合法配置包）→ 启动成功并按正式配置包加载
 *  S4 旧 `FORGEPULSE_DEMO=1` 不再开启另一套运行模式（与 S2 完全一致地拒绝）
 *  S5 SQLite 本地库（无 PLANT_CONFIG）→ 内置起始配置，运行来源标记为 BUILTIN（非 DEMO）
 *
 * 用法：ACCEPT_CONFIRM=isolated-test node scripts/verify-startup-paths.mjs
 */
import { execFile, spawn } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'

if (process.env.ACCEPT_CONFIRM !== 'isolated-test') {
  console.error('拒绝执行：需要 ACCEPT_CONFIRM=isolated-test')
  process.exit(2)
}
const SOURCE_DB = process.env.STARTUP_SOURCE_DB ?? 'forgepulse_p012_chain_4'
const PLANT = process.env.PLANT_CONFIG ?? 'server/config/plant.poc.json'
const NONCE = `${process.pid}${Date.now().toString(36)}`
const EMPTY_DB = `forgepulse_p012_boot_empty_${NONCE}`
const RESTORE_DB = `forgepulse_p012_boot_restore_${NONCE}`
const PG = (db) => `postgres://postgres:postgres@localhost:5433/${db}`

const results = []
const ok = (id, name, pass, detail) => {
  results.push({ id, pass })
  console.log(`${pass ? 'PASS' : 'FAIL'} ${id} ${name}${detail ? ` — ${detail}` : ''}`)
}
const psql = (db, sql) =>
  new Promise((resolve) => {
    execFile('docker', ['exec', 'postgres', 'psql', '-U', 'postgres', '-d', db, '-t', '-A', '-c', sql], (err, out, stderr) =>
      resolve(err ? `ERR:${(stderr || err.message).slice(0, 160)}` : String(out).trim()),
    )
  })
const admin = (sql) => psql('postgres', sql)

async function runServer(env, { expectExit = null, waitMs = 12_000 } = {}) {
  // 用随机端口避免与本机运行实例冲突
  const port = String(8300 + Math.floor(Math.random() * 200))
  const child = spawn('node_modules/.bin/tsx', ['server/src/api/index.ts'], {
    env: { ...process.env, PORT: port, HOST: '127.0.0.1', INGEST_TOKEN: 'boot-check', FORGEPULSE_COOKIE_AUTH: '0', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let log = ''
  child.stdout.on('data', (c) => (log += String(c)))
  child.stderr.on('data', (c) => (log += String(c)))
  let exited = null
  const exitPromise = new Promise((resolve) => child.on('exit', (code) => { exited = code; resolve(code) }))
  if (expectExit !== null) {
    const timer = setTimeout(() => child.kill('SIGKILL'), waitMs)
    const code = await exitPromise
    clearTimeout(timer)
    return { code, log }
  }
  // 等待健康检查
  const deadline = Date.now() + waitMs
  let healthy = false
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/v1/health`)
      if (res.ok) { healthy = true; break }
    } catch {}
    if (exited !== null) break
    await sleep(300)
  }
  child.kill('SIGTERM')
  await exitPromise.catch(() => {})
  return { healthy, code: exited, log }
}

let restoreCreated = false
let emptyCreated = false
try {
  // ---------- S1：已有 active 配置（克隆验收库）----------
  const dump = `/tmp/${RESTORE_DB}.dump`
  await new Promise((resolve, reject) => {
    execFile('docker', ['exec', 'postgres', 'pg_dump', '-U', 'postgres', '-Fc', '-d', SOURCE_DB, '-f', dump], (err) => (err ? reject(err) : resolve()))
  })
  if ((await admin(`CREATE DATABASE ${RESTORE_DB}`)).startsWith('ERR')) throw new Error('创建 S1 克隆库失败')
  restoreCreated = true
  await new Promise((resolve, reject) => {
    execFile('docker', ['exec', 'postgres', 'pg_restore', '-U', 'postgres', '-d', RESTORE_DB, '--no-owner', dump], (err) => (err ? reject(err) : resolve()))
  })
  const versionBefore = await psql(RESTORE_DB, "select config_version_id||'|'||status from config_version where kind='plant' and status='active' limit 1")
  const s1 = await runServer({ DATABASE_URL: PG(RESTORE_DB) })
  const versionAfter = await psql(RESTORE_DB, "select config_version_id||'|'||status from config_version where kind='plant' and status='active' limit 1")
  ok('S1', 'PostgreSQL 已有 active 配置 → 正常恢复启动（版本未改写）',
    s1.healthy === true && /已从数据库恢复生效配置/.test(s1.log) && versionBefore === versionAfter && versionBefore.length > 0,
    `healthy=${s1.healthy} version=${versionBefore} 恢复日志=${/已从数据库恢复生效配置/.test(s1.log)}`)

  // ---------- S2：空库且无 PLANT_CONFIG ----------
  if ((await admin(`CREATE DATABASE ${EMPTY_DB}`)).startsWith('ERR')) throw new Error('创建空库失败')
  emptyCreated = true
  const s2 = await runServer({ DATABASE_URL: PG(EMPTY_DB) }, { expectExit: 0 })
  const equipmentRows = await psql(EMPTY_DB, "select count(*) from equipment")
  ok('S2', 'PG 无配置且无 PLANT_CONFIG → 拒绝启动且零设备写入',
    s2.code !== 0 && /拒绝启动/.test(s2.log) && String(equipmentRows).trim() === '0',
    `exit=${s2.code} equipment=${equipmentRows} 提示=${(s2.log.match(/拒绝启动[^\\n]{0,60}/) ?? ['无'])[0]}`)

  // ---------- S3：空库 + 显式 PLANT_CONFIG ----------
  const s3 = await runServer({ DATABASE_URL: PG(EMPTY_DB), PLANT_CONFIG: PLANT })
  const loaded = await psql(EMPTY_DB, "select count(*) from equipment")
  ok('S3', '空库 + 合法 PLANT_CONFIG → 按正式配置包启动',
    s3.healthy === true && /已加载配置/.test(s3.log) && Number(loaded) > 0,
    `healthy=${s3.healthy} equipment=${loaded}`)

  // ---------- S4：旧 FORGEPULSE_DEMO=1 不再另开运行模式 ----------
  const blankDb = `forgepulse_p012_boot_demo_${NONCE}`
  if ((await admin(`CREATE DATABASE ${blankDb}`)).startsWith('ERR')) throw new Error('创建 S4 空库失败')
  const s4 = await runServer({ DATABASE_URL: PG(blankDb), FORGEPULSE_DEMO: '1' }, { expectExit: 0 })
  const demoRows = await psql(blankDb, 'select count(*) from equipment')
  ok('S4', 'FORGEPULSE_DEMO=1 不再开启演示运行（仍拒绝启动、零写入）',
    s4.code !== 0 && /拒绝启动/.test(s4.log) && String(demoRows).trim() === '0',
    `exit=${s4.code} equipment=${demoRows}`)
  await admin(`select pg_terminate_backend(pid) from pg_stat_activity where datname='${blankDb}'`)
  await admin(`DROP DATABASE IF EXISTS ${blankDb}`)

  // ---------- S5：未配置 DATABASE_URL → 拒绝启动（不再有 SQLite 本地库）----------
  const sqlitePath = `/tmp/forgepulse-boot-${NONCE}.sqlite`
  const s5 = await runServer({ DATABASE_URL: '', P002_DB: sqlitePath }, { expectExit: 0 })
  const { existsSync } = await import('node:fs')
  ok('S5', '未配置 DATABASE_URL → 明确拒绝启动，且不创建 SQLite 文件',
    s5.code !== 0 && /DATABASE_URL/.test(s5.log) && !existsSync(sqlitePath),
    `exit=${s5.code} sqliteCreated=${existsSync(sqlitePath)} 提示=${(s5.log.match(/拒绝启动[^\\n]{0,50}/) ?? [''])[0]}`)

} catch (error) {
  ok('X', '执行未完成', false, String(error?.message ?? error))
} finally {
  for (const db of [EMPTY_DB, RESTORE_DB]) {
    await admin(`select pg_terminate_backend(pid) from pg_stat_activity where datname='${db}'`)
    await sleep(400)
    await admin(`DROP DATABASE IF EXISTS ${db}`)
  }
  const leftover = await admin("select string_agg(datname,',') from pg_database where datname like 'forgepulse_p012_boot_%'")
  ok('C1', '隔离库已清理（既有验收库未触碰）', leftover === '' || leftover === 'ERR' || leftover === null, `leftover=${leftover === '' ? 'none' : leftover}`)
  const bad = results.filter((r) => !r.pass)
  console.log(`\n=== ${results.length - bad.length}/${results.length} PASS ===`)
  process.exit(bad.length === 0 ? 0 : 1)
}
