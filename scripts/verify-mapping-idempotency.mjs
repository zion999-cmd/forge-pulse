#!/usr/bin/env node
/**
 * 计数映射幂等专项（需要已启动的正式 API + Cookie 会话）
 *
 *   ACCEPT_API=http://127.0.0.1:8104 ACCEPT_ADMIN_PASSWORD=... node scripts/verify-mapping-idempotency.mjs
 *
 * 断言：新映射 201 + idempotentReplay=false；同键同内容 200 + idempotentReplay=true；
 *      同键异内容 409 + businessCode=COUNT_MAPPING_PUBLISH_CONFLICT。
 */
// 隔离环境门禁：写入型验收脚本必须显式确认目标为隔离环境（不能只看端口）
if (process.env.ACCEPT_CONFIRM !== 'isolated-test') {
  console.error('拒绝执行：需要 ACCEPT_CONFIRM=isolated-test（写入型验收只能在隔离环境运行）')
  process.exit(2)
}
const API = process.env.ACCEPT_API ?? 'http://127.0.0.1:8104'
const ORIGIN = process.env.ACCEPT_ORIGIN ?? 'http://127.0.0.1:5279'
const SUBJECT = process.env.ACCEPT_ADMIN_SUBJECT ?? 'acct:admin'
const PASSWORD = process.env.ACCEPT_ADMIN_PASSWORD ?? ''

const results = []
function check(id, ok, detail) {
  results.push({ id, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${id} | ${detail}`)
}

async function login() {
  const res = await fetch(`${API}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: ORIGIN, 'x-forgepulse-csrf': '1' },
    body: JSON.stringify({ subject: SUBJECT, password: PASSWORD }),
  })
  const cookie = ((res.headers.getSetCookie?.()[0] ?? res.headers.get('set-cookie') ?? '')).split(';')[0]
  await res.text()
  if (res.status !== 200) throw new Error(`login ${res.status}`)
  return cookie
}

async function publish(cookie, mapping) {
  const res = await fetch(`${API}/api/v1/business/count-mappings`, {
    method: 'POST',
    headers: { cookie, origin: ORIGIN, 'x-forgepulse-csrf': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ mapping, reason: '幂等专项（自动化）' }),
  })
  const text = await res.text()
  let json = {}
  try { json = JSON.parse(text) } catch { json = {} }
  return { status: res.status, json }
}

const cookie = await login()
const mappingId = process.env.ACCEPT_MAPPING_ID ?? `map-idem-${Date.now()}`
const base = {
  mappingId, version: 'v1', quantityPerCandidate: 1, unit: 'pcs', countSlotId: 'good-count',
  status: 'APPROVED', approvedBy: SUBJECT, approvedAt: Date.now(), approvalRef: 'IDEM-VERIFY',
  equipmentIds: ['press01'],
}

const created = await publish(cookie, base)
const createdReplay = created.json?.data?.idempotentReplay
check('M1', created.status === 201 && createdReplay === false,
  `新映射 201 + idempotentReplay=false（实际 ${created.status} / ${String(createdReplay)}）`)

const sameContent = await publish(cookie, base)
const sameReplay = sameContent.json?.data?.idempotentReplay
check('M2', sameContent.status === 200 && sameReplay === true,
  `同键同内容 200 + idempotentReplay=true（实际 ${sameContent.status} / ${String(sameReplay)}）`)

const conflicting = await publish(cookie, { ...base, quantityPerCandidate: 2 })
const code = conflicting.json?.error?.details?.businessCode ?? conflicting.json?.error?.code
check('M3', conflicting.status === 409 && code === 'COUNT_MAPPING_PUBLISH_CONFLICT',
  `同键异内容 409 + COUNT_MAPPING_PUBLISH_CONFLICT（实际 ${conflicting.status} / ${String(code)}）`)

const failures = results.filter((r) => !r.ok).length
console.log(`\n${failures === 0 ? 'PASS' : 'FAIL'} | 汇总 | ${results.length - failures}/${results.length} | mappingId=${mappingId}`)
process.exit(failures === 0 ? 0 : 1)
