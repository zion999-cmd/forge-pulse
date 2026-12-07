/**
 * 组件渲染断言：DeviceCard 在 stale=true + commStatus=online 时，四处状态文案（顶部徽标 / 动作区标题 /
 * 时长说明 / 底部通信行）必须一致表达"数据过期"，且不得出现"Modbus 通信正常"。
 *
 * 运行：npm run verify:p013.deviceCard
 */
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router-dom'
import { DeviceCard } from '../../../../src/components/DeviceCard'
import type { EquipmentRuntime } from '../../../../src/models/types'

const NOW = 1_700_000_000_000
let failures = 0
const check = (name: string, pass: boolean, detail: string) => {
  if (!pass) failures += 1
  console.log(`${pass ? 'PASS' : 'FAIL'} | ${name} | ${detail}`)
}

function makeRuntime(state: Partial<EquipmentRuntime['state']>): EquipmentRuntime {
  return {
    config: {
      id: 'press01', kind: 'press', code: 'PRS-01', name: '压力机 01', shortName: 'P1', line: '冲压线 A',
      description: '测试设备', modbus: { host: '127.0.0.1', port: 15021, unitId: 1, pollIntervalMs: 200, timeoutMs: 1000 },
      points: [], rule: { version: 'test-rule', verified: false },
    },
    points: [],
    rule: { version: 'test-rule', verified: false },
    state: {
      commStatus: 'online', lastCommAt: NOW - 300_000, latencyMs: 2, commSince: NOW - 300_000,
      phase: 'idle', phaseLabel: '待机', phaseSince: NOW - 60_000, phaseInferred: false, points: {},
      quality: 'good', qualityReason: null, stale: false, activeCycle: null, ...state,
    },
    phases: [], cycles: [], anomalies: [], timeline: [],
    stats: {
      windowStart: NOW - 3_600_000, windowEnd: NOW, signalEvents: 10, cycles: 2, anomalies: 0,
      metricAvg: null, metricMin: null, metricMax: null, activityRatioDemo: null,
    },
    trend: [],
  } as unknown as EquipmentRuntime
}

const render = (runtime: EquipmentRuntime) =>
  renderToStaticMarkup(createElement(MemoryRouter, null, createElement(DeviceCard, { runtime, now: NOW })))

const staleHtml = render(makeRuntime({ stale: true, commStatus: 'online' }))
const staleBadge = /通信中断 · 数据过期/g.test(staleHtml) ? (staleHtml.match(/通信中断 · 数据过期/g) ?? []).length : 0
check('R1', 'stale+online：渲染结果中出现至少 4 处「通信中断 · 数据过期」', staleBadge >= 4, `出现次数=${staleBadge}`)
check('R2', 'stale+online：不出现「Modbus 通信正常」', !staleHtml.includes('Modbus 通信正常'), '底部通信行已统一')
check('R3', 'stale+online：不出现「在线 · 待机」', !staleHtml.includes('在线 · 待机'), '无矛盾文案')
const footer = (staleHtml.match(/data-testid="card-comm-footer-press01"[^>]*>([^<]*)</) ?? [])[1] ?? ''
check('R4', 'stale+online：底部通信行文案为「Modbus 通信中断 · 数据过期」', footer === 'Modbus 通信中断 · 数据过期', footer || '(未取到)')

const onlineHtml = render(makeRuntime({ stale: false, commStatus: 'online' }))
check('R5', '正常态：显示「在线 · 待机」与「Modbus 通信正常」',
  onlineHtml.includes('在线 · 待机') && onlineHtml.includes('Modbus 通信正常') && !onlineHtml.includes('数据过期'), '正常文案保持')

console.log(`\n=== ${5 - failures}/5 PASS ===`)
process.exit(failures === 0 ? 0 : 1)
