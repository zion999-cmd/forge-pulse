/**
 * 定点回归：设备卡状态文案（stale + online 的上下一致性）
 *
 * 缺陷背景：`stale=true` 且持久化 `commStatus='online'` 时，顶部徽标显示"通信中断 · 数据过期"，
 * 底部说明却显示"通信中断，非待机"（未表达"数据过期"），同一张卡出现两种说法。
 * 现在文案由 `src/components/deviceStatus.ts` 单一提供，本测试锁定该行为。
 *
 * 运行：npm run verify:p013.deviceCard
 */
import { commBadgeLabel, commBadgeTone, durationCaption, phaseHeadline } from '../../../../src/components/deviceStatus'

let failures = 0
const check = (name: string, pass: boolean, detail: string) => {
  if (!pass) failures += 1
  console.log(`${pass ? 'PASS' : 'FAIL'} | ${name} | ${detail}`)
}

const staleOnline = { commStatus: 'online', stale: true, phase: 'idle', phaseLabel: '待机' } as const
const onlineIdle = { commStatus: 'online', stale: false, phase: 'idle', phaseLabel: '待机' } as const
const offline = { commStatus: 'offline', stale: false, phase: 'idle', phaseLabel: '状态未知' } as const
const degraded = { commStatus: 'degraded', stale: false, phase: 'idle', phaseLabel: '运行中' } as const

check(
  'S1 stale+online：顶部徽标 = 通信中断 · 数据过期',
  commBadgeLabel(staleOnline) === '通信中断 · 数据过期',
  commBadgeLabel(staleOnline),
)
check(
  'S2 stale+online：动作区标题与底部说明同为「通信中断 · 数据过期」',
  phaseHeadline(staleOnline) === '通信中断 · 数据过期' && durationCaption(staleOnline, '1 分') === '通信中断 · 数据过期',
  `${phaseHeadline(staleOnline)} / ${durationCaption(staleOnline, '1 分')}`,
)
check(
  'S3 stale+online：徽标为 danger 且不再出现「在线 · 待机」',
  commBadgeTone(staleOnline) === 'danger' && !JSON.stringify([commBadgeLabel(staleOnline), phaseHeadline(staleOnline), durationCaption(staleOnline, '1 分')]).includes('在线'),
  commBadgeTone(staleOnline),
)
check(
  'S4 online 且未过期：显示「在线 · 待机」与待机时长',
  commBadgeLabel(onlineIdle) === '在线 · 待机' && durationCaption(onlineIdle, '3 分') === '已待机 3 分' && commBadgeTone(onlineIdle) === 'ok',
  `${commBadgeLabel(onlineIdle)} / ${durationCaption(onlineIdle, '3 分')}`,
)
check(
  'S5 offline 且非 stale：显示「通信中断」且不标"数据过期"（两种异常区分）',
  commBadgeLabel(offline) === '通信中断' && durationCaption(offline, '-') === '通信中断，非待机' && !commBadgeLabel(offline).includes('数据过期'),
  commBadgeLabel(offline),
)
check(
  'S6 degraded：显示「通信质量下降」且 tone=warn（不与中断混淆）',
  commBadgeLabel(degraded) === '通信质量下降' && commBadgeTone(degraded) === 'warn',
  commBadgeLabel(degraded),
)

console.log(`\n=== ${6 - failures}/6 PASS ===`)
process.exit(failures === 0 ? 0 : 1)
