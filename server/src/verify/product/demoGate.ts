/**
 * `verify:product.demo` — Demo 自动会话门禁与只授权限（无网络依赖，纯服务端断言）
 *
 * 覆盖：正式部署负例（生产/非隔离/未显式启用/非回环/未启 Cookie 认证）必须拒绝；
 * 演示条件全部满足才允许；演示主体只获得 reader（只读）授权，不获得任何写角色。
 */
import { demoSessionDecision, ensureDemoPrincipal, DEMO_SUBJECT } from '../../auth/demoSession'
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
  const allowed = demoSessionDecision(demoEnv, '127.0.0.1', true)
  check('D1', allowed.allowed, '显式演示 + 隔离库 + 非生产 + 回环 + Cookie 认证 → 允许')

  // D2 生产环境必须拒绝（正式部署负例）
  const prod = demoSessionDecision({ ...demoEnv, NODE_ENV: 'production' } as NodeJS.ProcessEnv, '127.0.0.1', true)
  check('D2', !prod.allowed && prod.code === 'DEMO_PRODUCTION_REFUSED', `NODE_ENV=production → 拒绝（${prod.code}）`)

  // D3 未声明隔离库 → 拒绝
  const notIsolated = demoSessionDecision({ ...demoEnv, FORGEPULSE_DEMO_ISOLATED: '0' } as NodeJS.ProcessEnv, '127.0.0.1', true)
  check('D3', !notIsolated.allowed && notIsolated.code === 'DEMO_NOT_ISOLATED', `未标记隔离库 → 拒绝（${notIsolated.code}）`)

  // D4 未显式启用 → 拒绝（默认关闭）
  const unset = demoSessionDecision({ FORGEPULSE_DEMO_ISOLATED: '1' } as NodeJS.ProcessEnv, '127.0.0.1', true)
  check('D4', !unset.allowed && unset.code === 'DEMO_AUTO_SESSION_DISABLED', `未设 FORGEPULSE_DEMO_AUTO_SESSION → 拒绝（${unset.code}）`)

  // D5 非回环地址 → 拒绝
  const remote = demoSessionDecision(demoEnv, '10.20.30.40', true)
  check('D5', !remote.allowed && remote.code === 'DEMO_NON_LOOPBACK', `非回环地址 → 拒绝（${remote.code}）`)

  // D6 Cookie 认证未启用 → 拒绝（不得退回免认证）
  const noCookie = demoSessionDecision(demoEnv, '127.0.0.1', false)
  check('D6', !noCookie.allowed && noCookie.code === 'DEMO_COOKIE_AUTH_REQUIRED', `Cookie 认证未启用 → 拒绝（${noCookie.code}）`)

  // D7 演示主体只读授权：仅 reader，且幂等
  const handle = await openVerifyDatabase({ label: 'product-demo-gate' })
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
    check('D7', first.created && first.grants === 2 && second.created === false && second.grants === 0, '首次创建 2 条授权，重复调用幂等（0 新增）')
    check('D8', roles.length === 1 && roles[0] === 'reader', `演示主体角色仅 reader（实际 ${roles.join(',') || '无'}）`)
    check(
      'D9',
      !grants.some((grant: { role: string }) => ['recorder', 'confirmer', 'approver'].includes(grant.role)),
      '演示主体无 recorder/confirmer/approver（不可写事实、不可自我确认、不可审批配置）',
    )
  } finally {
    await handle.cleanup()
  }

  for (const line of results) console.log(line)
  console.log(`\n${failures === 0 ? 'PASS' : 'FAIL'} | 汇总 | ${results.length - failures}/${results.length} 通过`)
  process.exit(failures === 0 ? 0 : 1)
}

void main()
