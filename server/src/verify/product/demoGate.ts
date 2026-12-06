/**
 * `verify:product.demo` — Demo 自动会话门禁与只授权限（无网络依赖，纯服务端断言）
 *
 * 覆盖：正式部署负例（生产/非隔离/未显式启用/非回环/未启 Cookie 认证）必须拒绝；
 * 演示条件全部满足才允许；演示主体只获得 reader（只读）授权，不获得任何写角色。
 */
import { demoSessionDecision, ensureDemoPrincipal, isIsolatedDemoDatabase, DEMO_SUBJECT } from '../../auth/demoSession'
import { clearDemoDatabase, isSqliteDatabaseFile, resolveDemoDbPath } from '../../domain/demoIsolation'
import { mkdtempSync, writeFileSync, symlinkSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { IdentityRepository } from '../../business/identity'
import { openVerifyDatabase } from '../support/verifyDb'

let failures = 0
const results: string[] = []
function check(id: string, ok: boolean, detail: string): void {
  if (!ok) failures += 1
  results.push(`${ok ? 'PASS' : 'FAIL'} | ${id} | ${detail}`)
}

const demoEnv = {
  FORGEPULSE_DEMO_AUTO_SESSION: '1',
  FORGEPULSE_DEMO_ISOLATED: '1',
  NODE_ENV: 'development',
} as NodeJS.ProcessEnv

async function main(): Promise<void> {
  // D1 全部条件满足 + 回环 → 允许
  const allowed = demoSessionDecision(demoEnv, '127.0.0.1', true, { dbTarget: '.data/demo/factory-demo.sqlite', listenHost: '127.0.0.1' })
  check('D1', allowed.allowed, '显式演示 + 隔离库 + 非生产 + 回环 + Cookie 认证 → 允许')

  // D2 生产环境必须拒绝（正式部署负例）
  const prod = demoSessionDecision({ ...demoEnv, NODE_ENV: 'production' } as NodeJS.ProcessEnv, '127.0.0.1', true, { dbTarget: '.data/demo/factory-demo.sqlite', listenHost: '127.0.0.1' })
  check('D2', !prod.allowed && prod.code === 'DEMO_PRODUCTION_REFUSED', `NODE_ENV=production → 拒绝（${prod.code}）`)

  // D3 未声明隔离库 → 拒绝
  const notIsolated = demoSessionDecision({ ...demoEnv, FORGEPULSE_DEMO_ISOLATED: '0' } as NodeJS.ProcessEnv, '127.0.0.1', true, { dbTarget: '.data/demo/factory-demo.sqlite', listenHost: '127.0.0.1' })
  check('D3', !notIsolated.allowed && notIsolated.code === 'DEMO_NOT_ISOLATED', `未标记隔离库 → 拒绝（${notIsolated.code}）`)

  // D4 未显式启用 → 拒绝（默认关闭）
  const unset = demoSessionDecision({ FORGEPULSE_DEMO_ISOLATED: '1' } as NodeJS.ProcessEnv, '127.0.0.1', true, { dbTarget: '.data/demo/factory-demo.sqlite', listenHost: '127.0.0.1' })
  check('D4', !unset.allowed && unset.code === 'DEMO_AUTO_SESSION_DISABLED', `未设 FORGEPULSE_DEMO_AUTO_SESSION → 拒绝（${unset.code}）`)

  // D5 非回环地址 → 拒绝
  const remote = demoSessionDecision(demoEnv, '10.20.30.40', true, { dbTarget: '.data/demo/factory-demo.sqlite', listenHost: '127.0.0.1' })
  check('D5', !remote.allowed && remote.code === 'DEMO_NON_LOOPBACK', `非回环地址 → 拒绝（${remote.code}）`)

  // D6 Cookie 认证未启用 → 拒绝（不得退回免认证）
  const noCookie = demoSessionDecision(demoEnv, '127.0.0.1', false, { dbTarget: '.data/demo/factory-demo.sqlite', listenHost: '127.0.0.1' })
  check('D6', !noCookie.allowed && noCookie.code === 'DEMO_COOKIE_AUTH_REQUIRED', `Cookie 认证未启用 → 拒绝（${noCookie.code}）`)

  // D7-D10 运行态绑定：不只看布尔标志（数据库与监听地址必须真隔离）
  const runtimeAllowed = demoSessionDecision(demoEnv, '127.0.0.1', true, { dbTarget: '.data/demo/factory-demo.sqlite', listenHost: '127.0.0.1' })
  check('D7a', runtimeAllowed.allowed, '实际演示库路径 + 回环监听 → 允许')
  const prodDb = demoSessionDecision(demoEnv, '127.0.0.1', true, { dbTarget: '.data/p002.sqlite', listenHost: '127.0.0.1' })
  check('D7b', !prodDb.allowed && prodDb.code === 'DEMO_DB_NOT_ISOLATED', `实际库非演示库 → 拒绝（${prodDb.code}）`)
  const pgDb = demoSessionDecision(demoEnv, '127.0.0.1', true, { dbTarget: 'postgres://user@host:5432/forgepulse', listenHost: '127.0.0.1' })
  check('D7c', !pgDb.allowed && pgDb.code === 'DEMO_DB_NOT_ISOLATED', `实际库为 PG 连接串 → 拒绝（${pgDb.code}）`)
  const extCfg = demoSessionDecision({ ...demoEnv, DATABASE_URL: 'postgres://prod' } as NodeJS.ProcessEnv, '127.0.0.1', true, { dbTarget: '.data/demo/x.sqlite', listenHost: '127.0.0.1' })
  check('D7d', !extCfg.allowed && extCfg.code === 'DEMO_EXTERNAL_DB_CONFIGURED', `存在 DATABASE_URL → 拒绝（${extCfg.code}）`)
  const lanListen = demoSessionDecision(demoEnv, '127.0.0.1', true, { dbTarget: '.data/demo/x.sqlite', listenHost: '0.0.0.0' })
  check('D7e', !lanListen.allowed && lanListen.code === 'DEMO_LISTEN_NOT_LOOPBACK', `监听 0.0.0.0 → 拒绝（${lanListen.code}）`)
  check('D7f', isIsolatedDemoDatabase('.data/demo/factory-demo.sqlite'), '隔离演示目录路径被识别为演示库')
  check('D7g', !isIsolatedDemoDatabase('.data/production.sqlite'), '生产库路径不满足演示隔离口径')

  // D11 演示主体只读授权：仅 reader，且幂等
  const handle = await openVerifyDatabase({ sqliteName: 'demo-gate.sqlite' })
  try {
    const identity = new IdentityRepository()
    const at = 1_800_000_000_000
    const first = await ensureDemoPrincipal(handle.db, { identity, equipmentIds: ['press01', 'welder01'], at })
    const second = await ensureDemoPrincipal(handle.db, { identity, equipmentIds: ['press01', 'welder01'], at: at + 1000 })
    const grants = await handle.db.all<{ role: string; scope_id: string }>(
      'SELECT role, scope_id FROM business_role_grant WHERE subject = ? ORDER BY role, scope_id',
      [DEMO_SUBJECT],
    )
    const roles = [...new Set(grants.map((grant) => grant.role))]
    check('D11', first.created && first.grants === 2 && second.created === false && second.grants === 0, '首次创建 2 条授权，重复调用幂等（0 新增）')
    check('D12', roles.length === 1 && roles[0] === 'reader', `演示主体角色仅 reader（实际 ${roles.join(',') || '无'}）`)
    check(
      'D13',
      !grants.some((grant: { role: string }) => ['recorder', 'confirmer', 'approver'].includes(grant.role)),
      '演示主体无 recorder/confirmer/approver（不可写事实、不可自我确认、不可审批配置）',
    )
  } finally {
    await handle.cleanup()
  }

  // D14-D20 路径隔离负例：目录逃逸 / 路径穿越 / 符号链接逃逸 / 文件类型 / 清理安全
  const root = mkdtempSync(join(tmpdir(), 'demo-root-'))
  mkdirSync(join(root, '.data', 'demo'), { recursive: true })
  const okPath = resolveDemoDbPath(root, '.data/demo/factory-demo.sqlite')
  check('D14', okPath.ok, '合法的 .data/demo/ 路径通过校验')

  const outside = resolveDemoDbPath(root, '.data/other/factory-demo.sqlite')
  check('D15', !outside.ok && outside.code === 'DEMO_PATH_OUTSIDE', `目录外路径被拒绝（${outside.code}）`)

  const traversal = resolveDemoDbPath(root, '.data/demo/../../../etc/passwd.sqlite')
  check('D16', !traversal.ok && traversal.code === 'DEMO_PATH_OUTSIDE', `路径穿越被拒绝（${traversal.code}）`)

  // 文件名含 demo 但不在 demo 目录：必须拒绝（不以文件名判定隔离）
  const demoNamed = resolveDemoDbPath(root, '.data/production-demo.sqlite')
  check('D17', !demoNamed.ok && demoNamed.code === 'DEMO_PATH_OUTSIDE', `文件名含 demo 但不在演示目录 → 拒绝（${demoNamed.code}）`)

  // 符号链接逃逸：.data/demo/link -> /tmp（目录外）
  const escapeTarget = mkdtempSync(join(tmpdir(), 'demo-escape-'))
  writeFileSync(join(escapeTarget, 'evil.sqlite'), 'SQLite format 3\u0000fake', 'latin1')
  try {
    symlinkSync(escapeTarget, join(root, '.data', 'demo', 'link'), 'dir')
    const linked = resolveDemoDbPath(root, '.data/demo/link/evil.sqlite')
    check('D18', !linked.ok && linked.code === 'DEMO_PATH_SYMLINK_ESCAPE', `符号链接目录逃逸被拒绝（${linked.code}）`)
  } catch (error) {
    check('D18', false, `符号链接用例无法执行：${String(error)}`)
  }

  // 文件类型：扩展名 .sqlite 但内容不是 SQLite → 门禁不认
  writeFileSync(join(root, '.data', 'demo', 'fake.sqlite'), 'not a database', 'utf8')
  check('D19', !isIsolatedDemoDatabase('.data/demo/fake.sqlite', root), '扩展名伪装（非 SQLite 头）不被判为演示库')
  // D19b：真实 SQLite 文件必须被识别（正向），伪装文件必须被拒绝（已在 D19 覆盖反向）
  const realSqlitePath = join(root, '.data', 'demo', 'real.sqlite')
  {
    // 用真实 SQLite 引擎建库，避免"自己写文件头再自己识别"的循环论证
    const { DatabaseSync } = await import('node:sqlite')
    const probe = new DatabaseSync(realSqlitePath)
    probe.exec('CREATE TABLE probe (id INTEGER PRIMARY KEY, note TEXT)')
    probe.exec("INSERT INTO probe (note) VALUES ('demo-gate')")
    probe.close()
  }
  check('D19b', existsSync(realSqlitePath) && isSqliteDatabaseFile(realSqlitePath), '真实 SQLite 文件被正确识别')

  // 清理安全：越界路径必须先拒绝、且不得删除目录外文件
  const victim = join(root, 'victim.sqlite')
  writeFileSync(victim, 'do not delete', 'utf8')
  let refused = false
  try {
    clearDemoDatabase(root, '../victim.sqlite')
  } catch {
    refused = true
  }
  check('D20', refused && existsSync(victim) && readFileSync(victim, 'utf8') === 'do not delete', '--fresh 清理越界路径被拒绝且未删除目录外文件')

  // 正常清理：只删受控演示库
  writeFileSync(join(root, '.data', 'demo', 'factory-demo.sqlite'), 'SQLite format 3\u0000x', 'latin1')
  const cleared = clearDemoDatabase(root, '.data/demo/factory-demo.sqlite')
  check('D21', cleared.removed.length === 1 && !existsSync(join(root, '.data', 'demo', 'factory-demo.sqlite')) && existsSync(victim), '受控演示库被清理，目录外文件保留')

  for (const line of results) console.log(line)
  console.log(`\n${failures === 0 ? 'PASS' : 'FAIL'} | 汇总 | ${results.length - failures}/${results.length} 通过`)
  process.exit(failures === 0 ? 0 : 1)
}

void main()
