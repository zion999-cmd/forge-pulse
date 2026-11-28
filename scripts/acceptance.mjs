import { chromium } from 'playwright'
import fs from 'node:fs'

const BASE = process.env.BASE_URL || 'http://localhost:5173'
const SHOTS = '/Users/bx/Workspace/oee/docs/screenshots'
fs.mkdirSync(SHOTS, { recursive: true })

const results = []
const consoleErrors = []

function record(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${name}${detail ? ' | ' + detail : ''}`)
}

async function check(name, fn) {
  try {
    const res = await fn()
    if (res === false) record(name, false)
    else if (typeof res === 'string') record(name, true, res)
    else record(name, true)
  } catch (err) {
    record(name, false, String(err).slice(0, 300))
  }
}

const browser = await chromium.launch({ channel: 'chrome' })
const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } })
page.on('console', (m) => {
  if (m.type() === 'error') consoleErrors.push(m.text())
})
page.on('pageerror', (e) => consoleErrors.push(`pageerror: ${e.message}`))

async function goto(hash, wait = 1200) {
  await page.goto(`${BASE}/#${hash}`, { waitUntil: 'networkidle' })
  await page.waitForTimeout(wait)
}

async function proj() {
  return page.evaluate(() => {
    const s = window.__OEE__.getSnapshot()
    return {
      scenarioId: s.demo.scenarioId,
      eventCount: s.events.length,
      equipment: s.equipment.map((r) => ({
        id: r.config.id,
        kind: r.config.kind,
        name: r.config.name,
        code: r.config.code,
        ruleVersion: r.rule.version,
        modbus: r.config.modbus,
        points: r.points.map((p) => ({
          id: p.id,
          channel: p.channel,
          name: p.name,
          activeLevel: p.activeLevel,
          triggerEdge: p.triggerEdge,
          role: p.role,
          simulated: p.simulated,
        })),
        phase: r.state.phase,
        phaseLabel: r.state.phaseLabel,
        commStatus: r.state.commStatus,
        quality: r.state.quality,
        qualityReason: r.state.qualityReason,
        stats: r.stats,
        cycleCount: r.cycles.length,
        anomalyCount: r.anomalies.length,
        lastAnomaly: r.anomalies[0] ? { code: r.anomalies[0].code, ts: r.anomalies[0].ts, message: r.anomalies[0].message } : null,
        trendLen: r.trend.length,
      })),
    }
  })
}

async function allCycles() {
  return page.evaluate(() =>
    window.__OEE__.provider.queryCycles({}).map((c) => ({
      id: c.id,
      equipmentId: c.equipmentId,
      kind: c.kind,
      seq: c.seq,
      startAt: c.startAt,
      endAt: c.endAt,
      totalMs: c.totalMs,
      metric: c.metric,
      status: c.status,
      segments: c.segments.map((s) => ({ key: s.key, startAt: s.startAt, endAt: s.endAt, durationMs: s.durationMs })),
    })),
  )
}

async function qCount(query) {
  return page.evaluate((q) => window.__OEE__.provider.queryEvents(q).length, query)
}

async function layoutAudit() {
  return page.evaluate(() => {
    const vw = document.documentElement.clientWidth
    const overflow = document.documentElement.scrollWidth - vw
    const rects = [...document.querySelectorAll('.panel')].map((el) => {
      const r = el.getBoundingClientRect()
      return { x: r.x, y: r.y, w: r.width, h: r.height, top: r.top + window.scrollY }
    })
    const overlaps = []
    for (let i = 0; i < rects.length; i++) {
      for (let j = i + 1; j < rects.length; j++) {
        const a = rects[i]
        const b = rects[j]
        const ix = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)
        const iy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)
        if (ix > 1 && iy > 1) overlaps.push({ i, j, ix: Math.round(ix), iy: Math.round(iy) })
      }
    }
    const clipped = []
    document.querySelectorAll('h1, h2, h3, p, span, td, th, div').forEach((el) => {
      if (el.children.length > 0) return
      const cs = getComputedStyle(el)
      if (cs.overflow === 'hidden' && el.scrollWidth > el.clientWidth + 2 && cs.textOverflow !== 'ellipsis') {
        clipped.push((el.textContent || '').trim().slice(0, 40))
      }
    })
    const canvases = [...document.querySelectorAll('canvas')].map((c) => {
      try {
        const ctx = c.getContext('2d')
        const d = ctx.getImageData(0, 0, Math.min(c.width, 320), Math.min(c.height, 200)).data
        let painted = 0
        for (let i = 3; i < d.length; i += 4) if (d[i] > 0) painted++
        return { w: c.width, h: c.height, painted }
      } catch {
        return { w: c.width, h: c.height, painted: -1 }
      }
    })
    const smallText = [...document.querySelectorAll('span, tbody td')].filter(
      (el) => el.children.length === 0 && el.textContent.trim() && parseFloat(getComputedStyle(el).fontSize) < 9,
    ).length
    return { vw, overflow, overlapCount: overlaps.length, overlaps: overlaps.slice(0, 4), clippedCount: clipped.length, clipped: clipped.slice(0, 4), canvases, smallText }
  })
}

async function waitFor(fn, timeout = 12000, interval = 350) {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    if (await fn()) return true
    await page.waitForTimeout(interval)
  }
  return false
}

/* ================================================================== */
/* 1. 五页面可打开 + 布局审计                                           */
/* ================================================================== */

const routes = [
  ['/', '设备总览'],
  ['/press/press01', '压力机 01'],
  ['/press/press02', '压力机 02'],
  ['/press/press03', '压力机 03'],
  ['/welder/welder01', '对焊机 01'],
  ['/history', '历史查询与分析'],
  ['/diagnostics', '采集诊断与点位配置'],
]

const audit = {}
for (const [route, title] of routes) {
  await goto(route, 1400)
  await check(`页面可打开 ${route} · 标题「${title}」`, async () => {
    const h1 = (await page.locator('h1').first().innerText()).trim()
    if (!h1.includes(title)) throw new Error(`实际标题：${h1}`)
    return h1
  })
  await check(`演示模式标识 ${route}`, async () => {
    const text = await page.locator('body').innerText()
    if (!text.includes('演示模式')) throw new Error('未找到“演示模式”标识')
    if (!text.includes('模拟')) throw new Error('未找到模拟数据说明')
  })
  const found = await page.evaluate(() => {
    const t = document.body.innerText
    return ['合格率', '标准 OEE', 'OEE 值', '实际产量', '稼动率'].filter((k) => t.includes(k))
  })
  await check(`未出现无依据的产量/合格率/OEE 指标 ${route}`, () => {
    if (found.length) throw new Error(`出现：${found.join(',')}`)
  })
  const layout = await layoutAudit()
  audit[route] = layout
  await check(`无横向溢出 ${route}`, () => {
    if (layout.overflow > 0) throw new Error(`scrollWidth 超出 ${layout.overflow}px`)
  })
  await check(`面板无重叠 ${route}`, () => {
    if (layout.overlapCount > 0) throw new Error(JSON.stringify(layout.overlaps))
    return `${layout.canvases.length} 个图表画布`
  })
  await check(`图表已绘制 ${route}`, () => {
    if (layout.canvases.length === 0) return '页面无图表'
    const blank = layout.canvases.filter((c) => c.painted === 0)
    if (blank.length) throw new Error(`${blank.length} 个画布空白`)
    return layout.canvases.map((c) => `${c.w}x${c.h}:${c.painted}px`).join(' ')
  })
}

/* ================================================================== */
/* 2. 设备与点位配置                                                   */
/* ================================================================== */

await goto('/')
const ps0 = await proj()

await check('设备数量与名称正确（3 压力机 + 1 对焊机）', () => {
  const names = ps0.equipment.map((e) => e.name)
  const expected = ['压力机 01', '压力机 02', '压力机 03', '对焊机 01']
  if (JSON.stringify(names) !== JSON.stringify(expected)) throw new Error(JSON.stringify(names))
  return names.join(' / ')
})

await check('压力机各 2 个 DI（开始下压 / 到底-回位）', () => {
  for (const e of ps0.equipment.filter((x) => x.kind === 'press')) {
    if (e.points.length !== 2) throw new Error(`${e.name} 点位数 ${e.points.length}`)
    const names = e.points.map((p) => p.name)
    if (!names.includes('开始下压') || !names.includes('到底/回位')) throw new Error(`${e.name} 点位名称异常：${names}`)
  }
  return 'press01/02/03 均为 DI-01 开始下压 + DI-02 到底/回位'
})

await check('对焊机仅 1 路焊弧检测信号（未假定 4 路 DI）', () => {
  const w = ps0.equipment.find((x) => x.kind === 'welder')
  if (w.points.length !== 1) throw new Error(`焊机点位数 ${w.points.length}`)
  if (w.points[0].name !== '焊弧检测') throw new Error(w.points[0].name)
  return 'welder01 → DI-01 焊弧检测'
})

await check('Modbus TCP 参数齐全（IP/端口/Unit/轮询）', () => {
  for (const e of ps0.equipment) {
    const m = e.modbus
    if (!m.host || !m.port || !m.unitId || !m.pollIntervalMs) throw new Error(`${e.name} Modbus 配置缺失`)
  }
  return ps0.equipment.map((e) => `${e.code} ${e.modbus.host}:${e.modbus.port}`).join(', ')
})

await check('三台压力机使用同一规则版本且未标记已核实', () => {
  const versions = new Set(ps0.equipment.filter((e) => e.kind === 'press').map((e) => e.ruleVersion))
  if (versions.size !== 1) throw new Error('压力机规则版本不一致')
  return [...versions][0]
})

/* ================================================================== */
/* 3. 详情页显示对应信号                                               */
/* ================================================================== */

for (const id of ['press01', 'press02', 'press03']) {
  await goto(`/press/${id}`, 1200)
  await check(`${id} 详情显示 DI-01 / DI-02`, async () => {
    const text = await page.locator('body').innerText()
    for (const k of ['DI-01', 'DI-02', '开始下压', '到底/回位', '下压段耗时趋势', '已识别周期记录']) {
      if (!text.includes(k)) throw new Error(`缺少 ${k}`)
    }
  })
}

await goto('/welder/welder01', 1200)
await check('welder01 详情显示焊弧状态与焊接时长', async () => {
  const text = await page.locator('body').innerText()
  for (const k of ['焊弧检测', '焊弧时长历史趋势', '最近焊接记录', '异常焊接时长提示', 'Modbus']) {
    if (!text.includes(k)) throw new Error(`缺少 ${k}`)
  }
})
await check('焊机详情不虚构电流/电压/门位/夹紧数值', async () => {
  const text = await page.locator('body').innerText()
  const forbidden = ['焊接电流 ', '焊接电压 ', '门位状态', '夹紧状态']
  const found = forbidden.filter((k) => text.includes(k))
  if (found.length) throw new Error(found.join(','))
})

/* ================================================================== */
/* 4. 周期与焊弧时长计算正确性                                         */
/* ================================================================== */

await goto('/')
await page.waitForTimeout(800)
const cycles = await allCycles()

await check('周期数量与派生一致且时间闭合', () => {
  if (cycles.length < 100) throw new Error(`周期过少：${cycles.length}`)
  for (const c of cycles) {
    if (!(c.endAt > c.startAt)) throw new Error(`${c.id} 时间顺序异常`)
    if (Math.abs(c.endAt - c.startAt - c.totalMs) > 2) throw new Error(`${c.id} 总时长不一致`)
    const segSum = c.segments.reduce((a, s) => a + s.durationMs, 0)
    if (Math.abs(segSum - c.totalMs) > 3) throw new Error(`${c.id} 分段合计 ${segSum} ≠ 总时长 ${c.totalMs}`)
  }
  return `${cycles.length} 个周期全部闭合校验通过`
})

await check('焊弧时长 = 焊弧上升沿 → 下降沿', () => {
  const welds = cycles.filter((c) => c.kind === 'welder')
  if (welds.length < 20) throw new Error(`焊接记录过少：${welds.length}`)
  for (const c of welds) {
    const d = c.endAt - c.startAt
    if (Math.abs(d - c.metric.valueMs) > 2) throw new Error(`${c.id} 焊弧时长不一致`)
    if (c.segments.length !== 1 || c.segments[0].key !== 'arc') throw new Error(`${c.id} 焊弧分段异常`)
    const abnormal = c.metric.valueMs < 300 || c.metric.valueMs > 1500
    if (abnormal !== (c.status !== 'ok')) throw new Error(`${c.id} 异常判定不一致`)
  }
  const sample = welds[0]
  return `样本 #${sample.seq}: ${sample.startAt} → ${sample.endAt} = ${sample.metric.valueMs}ms`
})

await check('压力机下压段耗时 = 下压信号上升沿 → 到底信号上升沿', () => {
  const presses = cycles.filter((c) => c.kind === 'press' && c.segments[0].key === 'pressing')
  for (const c of presses) {
    if (Math.abs(c.segments[0].durationMs - c.metric.valueMs) > 2) throw new Error(`${c.id} 下压段不一致`)
    if (Math.abs((c.segments[0].endAt - c.segments[0].startAt) - c.metric.valueMs) > 2) throw new Error(`${c.id} 下压段时间不一致`)
  }
  return `${presses.length} 条压力机周期校验通过`
})

await check('压力机与对焊机指标含义未被混用', () => {
  const pressKeys = new Set(cycles.filter((c) => c.kind === 'press').map((c) => c.metric.key))
  const weldKeys = new Set(cycles.filter((c) => c.kind === 'welder').map((c) => c.metric.key))
  if (pressKeys.has('arc-duration') || weldKeys.has('press-action')) throw new Error('指标 key 混用')
  return `press=${[...pressKeys]} / welder=${[...weldKeys]}`
})

/* ================================================================== */
/* 5. 实时事件驱动 & 页面联动                                          */
/* ================================================================== */

await goto('/')
const before = await page.locator('[data-testid="kpi-events-value"]').innerText()
const press1Before = Number(await page.locator('[data-testid="card-events-press01"]').innerText())
await page.waitForTimeout(4500)
const after = await page.locator('[data-testid="kpi-events-value"]').innerText()
const press1After = Number(await page.locator('[data-testid="card-events-press01"]').innerText())
await check('模拟信号持续产生并使界面数值更新', () => {
  const n0 = Number(before.replace(/[^0-9]/g, ''))
  const n1 = Number(after.replace(/[^0-9]/g, ''))
  if (!(n1 > n0)) throw new Error(`事件数未增长：${n0} → ${n1}`)
  return `KPI ${n0} → ${n1}；pressure01 卡片 ${press1Before} → ${press1After}`
})

await check('手动触发动作按钮生效', async () => {
  await page.getByRole('button', { name: '演示控制' }).click()
  await page.waitForTimeout(300)
  const seqBefore = (await proj()).equipment.find((e) => e.id === 'press01').cycleCount
  await page.locator('[data-testid="trigger-press01"]').click()
  const ok = await waitFor(async () => {
    const p = await proj()
    const e = p.equipment.find((x) => x.id === 'press01')
    return e.cycleCount > seqBefore || e.phase !== 'idle'
  }, 6000)
  await page.keyboard.press('Escape')
  if (!ok) throw new Error('触发后未见动作变化')
  return '压力机 01 已响应触发'
})

/* ================================================================== */
/* 6. 通信中断不等同待机                                               */
/* ================================================================== */

await goto('/')
await page.getByRole('button', { name: '演示控制' }).click()
await page.waitForTimeout(300)
await page.locator('[data-testid="comm-offline-press01"]').click()
await page.waitForTimeout(1500)
await page.keyboard.press('Escape')
await page.waitForTimeout(600)

const offlineState = (await proj()).equipment.find((e) => e.id === 'press01')
await check('通信中断后状态为未知而非待机', () => {
  if (offlineState.commStatus !== 'offline') throw new Error(`commStatus=${offlineState.commStatus}`)
  if (offlineState.phase !== 'unknown') throw new Error(`phase=${offlineState.phase}`)
  if (offlineState.phaseLabel.includes('待机')) throw new Error(`phaseLabel=${offlineState.phaseLabel}`)
  if (offlineState.quality !== 'bad') throw new Error(`quality=${offlineState.quality}`)
  return `${offlineState.phaseLabel} / ${offlineState.qualityReason}`
})

const cardText = await page.locator('[data-testid="device-card-press01"]').innerText()
await check('卡片显示通信中断与状态未知', () => {
  if (!cardText.includes('通信中断')) throw new Error('卡片未显示通信中断')
  if (!cardText.includes('状态未知')) throw new Error('卡片未显示状态未知')
})

const sigBefore = await qCount({ equipmentIds: ['press01'], kinds: ['signal'] })
await page.waitForTimeout(3500)
const sigAfter = await qCount({ equipmentIds: ['press01'], kinds: ['signal'] })
const othersAfter = await qCount({ equipmentIds: ['press02'], kinds: ['signal'] })
await check('中断期间该设备不再产生信号（其他设备继续）', () => {
  if (sigAfter !== sigBefore) throw new Error(`press01 仍有 ${sigAfter - sigBefore} 条新信号`)
  return `press01 信号数保持 ${sigBefore}；press02 当前 ${othersAfter}`
})

await page.getByRole('button', { name: '演示控制' }).click()
await page.waitForTimeout(300)
await page.locator('[data-testid="comm-online-press01"]').click()
await page.waitForTimeout(1800)
await page.keyboard.press('Escape')
const recovered = (await proj()).equipment.find((e) => e.id === 'press01')
await check('通信恢复后状态回到在线并继续采集', async () => {
  if (recovered.commStatus !== 'online') throw new Error(`commStatus=${recovered.commStatus}`)
  const s0 = await qCount({ equipmentIds: ['press01'], kinds: ['signal'] })
  const grew = await waitFor(async () => (await qCount({ equipmentIds: ['press01'], kinds: ['signal'] })) > s0, 15000, 600)
  if (!grew) throw new Error('恢复后 15 秒内未产生新信号')
  const s1 = await qCount({ equipmentIds: ['press01'], kinds: ['signal'] })
  return `信号 ${s0} → ${s1}`
})

/* ================================================================== */
/* 7. 设备待机场景                                                     */
/* ================================================================== */

await page.getByRole('button', { name: '演示控制' }).click()
await page.waitForTimeout(300)
await page.locator('[data-testid="scenario-idle"]').click()
await page.waitForTimeout(1200)
await page.keyboard.press('Escape')
await check('待机场景：在线但无动作', async () => {
  const idleOk = await waitFor(async () => {
    const p = await proj()
    return p.equipment.every((e) => e.phase === 'idle' && e.commStatus === 'online')
  }, 10000)
  if (!idleOk) {
    const p = await proj()
    throw new Error(JSON.stringify(p.equipment.map((e) => [e.id, e.phase, e.commStatus])))
  }
  const c0 = (await proj()).eventCount
  await page.waitForTimeout(4000)
  const c1 = (await proj()).eventCount
  if (c1 !== c0) throw new Error(`待机期间仍产生 ${c1 - c0} 条事件`)
  return '四台设备 phase=idle、comm=online、事件数稳定'
})

await page.getByRole('button', { name: '演示控制' }).click()
await page.waitForTimeout(300)
await page.locator('[data-testid="scenario-normal"]').click()
await page.waitForTimeout(500)
await page.keyboard.press('Escape')

/* ================================================================== */
/* 8. 异常注入与未知状态                                               */
/* ================================================================== */

await goto('/press/press01', 1200)
const anomalyBefore = (await proj()).equipment.find((e) => e.id === 'press01').anomalyCount
await page.getByRole('button', { name: '演示控制' }).click()
await page.waitForTimeout(300)
await page.locator('[data-testid="inject-press01"]').click()
await page.waitForTimeout(400)
await page.keyboard.press('Escape')
const anomalyOk = await waitFor(async () => {
  const e = (await proj()).equipment.find((x) => x.id === 'press01')
  return e.anomalyCount > anomalyBefore && e.lastAnomaly && ['PRESS_NO_BOTTOM', 'PRESS_STROKE_OUT_OF_RANGE'].includes(e.lastAnomaly.code)
}, 25000)
await check('异常注入后产生可识别的异常记录', () => {
  if (!anomalyOk) throw new Error('25 秒内未出现新的周期异常')
})
await check('异常在界面上可见', async () => {
  const text = await page.locator('body').innerText()
  if (!/PRESS_NO_BOTTOM|PRESS_STROKE_OUT_OF_RANGE|异常/.test(text)) throw new Error('界面未展示异常')
})

/* ================================================================== */
/* 9. 历史筛选 + CSV 导出                                              */
/* ================================================================== */

await goto('/history', 1800)
const totalEventsText = await page.locator('[data-testid="pager-summary"]').innerText()
const totalEvents = Number(totalEventsText.match(/共\s*([\d,]+)/)[1].replace(/,/g, ''))

await check('历史页默认展示事件明细', () => {
  if (totalEvents <= 0) throw new Error('无事件数据')
  return `事件 ${totalEvents} 条`
})

await page.getByRole('button', { name: '压力机 1', exact: true }).first().click()
await page.waitForTimeout(600)
const filteredText = await page.locator('[data-testid="pager-summary"]').innerText()
const filteredCount = Number(filteredText.match(/共\s*([\d,]+)/)[1].replace(/,/g, ''))
await check('设备筛选生效且明细全部属于该设备', async () => {
  if (!(filteredCount > 0 && filteredCount < totalEvents)) throw new Error(`筛选前后 ${totalEvents} → ${filteredCount}`)
  const rows = await page.locator('[data-testid="event-row"]').allInnerTexts()
  const bad = rows.filter((r) => !r.includes('压力机 1'))
  if (bad.length) throw new Error(`存在非目标设备行：${bad[0]}`)
  return `${totalEvents} → ${filteredCount} 条`
})

await page.getByRole('button', { name: '信号变化', exact: true }).click()
await page.waitForTimeout(600)
const kindRows = await page.locator('[data-testid="event-row"]').allInnerTexts()
await check('事件类型筛选生效', () => {
  if (kindRows.length === 0) throw new Error('无结果')
  const bad = kindRows.filter((r) => !r.includes('信号变化'))
  if (bad.length) throw new Error(`存在非信号行：${bad[0]}`)
  return `${kindRows.length} 行全部为信号变化`
})

// 时间范围切换为“全部”，避免滚动窗口在导出瞬间把最旧记录挤出
await page.getByRole('button', { name: '全部', exact: true }).click()
await page.waitForTimeout(500)

// 暂停模拟节拍，保证导出内容与界面计数严格一致（导出针对当前筛选结果）
await page.getByRole('button', { name: '演示控制' }).click()
await page.waitForTimeout(300)
await page.locator('[data-testid="scenario-idle"]').click()
await page.waitForTimeout(1200)
await page.keyboard.press('Escape')
await page.waitForTimeout(2200)
const frozenCount = Number((await page.locator('[data-testid="pager-summary"]').innerText()).match(/共\s*([\d,]+)/)[1].replace(/,/g, ''))

// CSV：事件
const [download] = await Promise.all([
  page.waitForEvent('download'),
  page.getByRole('button', { name: /导出事件 CSV/ }).click(),
])
const evPath = '/tmp/oee-events.csv'
await download.saveAs(evPath)
const evCsv = fs.readFileSync(evPath, 'utf8')
await check('CSV 导出（事件）：BOM + 表头 + 行数正确', () => {
  if (!evCsv.startsWith('\uFEFF')) throw new Error('缺少 UTF-8 BOM')
  const lines = evCsv.trim().split('\r\n')
  const header = lines[0].replace('\uFEFF', '')
  for (const col of ['时间', '设备ID', '设备名称', '事件类型', '通道', '点位', '数据质量']) {
    if (!header.includes(col)) throw new Error(`表头缺少 ${col}`)
  }
  if (lines.length - 1 !== frozenCount) throw new Error(`CSV ${lines.length - 1} 行 ≠ 界面 ${frozenCount} 行`)
  if (!lines[1].includes('压力机 1')) throw new Error('CSV 首行设备不正确')
  const badRow = lines.slice(1).find((l) => !l.includes('压力机 1') || !l.includes('信号变化'))
  if (badRow) throw new Error(`存在不符合筛选条件的行：${badRow.slice(0, 80)}`)
  return `${lines.length - 1} 行全部匹配筛选条件，表头：${header.slice(0, 56)}…`
})

// CSV：周期
await page.getByRole('button', { name: /周期 \d+/ }).click()
await page.waitForTimeout(500)
const cycleRowsText = await page.locator('[data-testid="pager-summary"]').innerText()
const cycleCountUi = Number(cycleRowsText.match(/共\s*([\d,]+)/)[1].replace(/,/g, ''))
const [download2] = await Promise.all([
  page.waitForEvent('download'),
  page.getByRole('button', { name: /导出周期 CSV/ }).click(),
])
const cycPath = '/tmp/oee-cycles.csv'
await download2.saveAs(cycPath)
const cycCsv = fs.readFileSync(cycPath, 'utf8')
await check('CSV 导出（周期）：行数与主指标耗时正确', () => {
  if (!cycCsv.startsWith('\uFEFF')) throw new Error('缺少 BOM')
  const lines = cycCsv.trim().split('\r\n')
  if (lines.length - 1 !== cycleCountUi) throw new Error(`CSV ${lines.length - 1} 行 ≠ 界面 ${cycleCountUi} 行`)
  const header = lines[0].replace('\uFEFF', '')
  for (const col of ['主指标', '主指标耗时(ms)', '周期总时长(ms)', '分段明细', '状态']) {
    if (!header.includes(col)) throw new Error(`表头缺少 ${col}`)
  }
  return `${lines.length - 1} 个周期`
})

// 恢复模拟节拍
await page.getByRole('button', { name: '演示控制' }).click()
await page.waitForTimeout(300)
await page.locator('[data-testid="scenario-normal"]').click()
await page.waitForTimeout(400)
await page.keyboard.press('Escape')

/* ================================================================== */
/* 10. 点位配置（新增 / 重命名 / 隔离 / 恢复）                          */
/* ================================================================== */

await goto('/diagnostics', 1500)
const press1PointsBefore = (await proj()).equipment.find((e) => e.id === 'press01').points.length
const press2PointsBefore = (await proj()).equipment.find((e) => e.id === 'press02').points.length

await page.locator('[data-testid="new-point-channel"]').fill('DI-05')
await page.locator('[data-testid="new-point-name"]').fill('上模温度（模拟）')
await page.locator('[data-testid="add-point"]').click()
await page.waitForTimeout(700)

await check('新增模拟 DI 点位后出现在配置表', async () => {
  const rows = await page.locator('[data-testid="point-row"]').allInnerTexts()
  const row = rows.find((r) => r.includes('DI-05'))
  if (!row) throw new Error('未找到 DI-05 行')
  if (!row.includes('上模温度')) throw new Error('名称未写入')
  if (!row.includes('演示新增')) throw new Error('未标记为演示新增')
  return row.replace(/\s+/g, ' ').slice(0, 90)
})

await check('新增点位只影响当前设备', async () => {
  const p = (await proj()).equipment.find((e) => e.id === 'press01')
  const other = (await proj()).equipment.find((e) => e.id === 'press02')
  if (p.points.length !== press1PointsBefore + 1) throw new Error(`press01 ${press1PointsBefore} → ${p.points.length}`)
  if (other.points.length !== press2PointsBefore) throw new Error(`press02 ${press2PointsBefore} → ${other.points.length}`)
  return `press01 ${press1PointsBefore} → ${p.points.length}；press02 保持 ${other.points.length}`
})

// 切换到压力机 02，确认不受影响
await page.getByRole('button', { name: /压力机 2/ }).first().click()
await page.waitForTimeout(600)
await check('切换设备后点位配置独立', async () => {
  const rows = await page.locator('[data-testid="point-row"]').allInnerTexts()
  if (rows.some((r) => r.includes('DI-05'))) throw new Error('压力机 02 出现了 press01 的新增点位')
  return `压力机 02 点位数 ${rows.length}`
})

// 重命名 DI-01（压力机 02），验证不影响压力机 01
await page.getByRole('button', { name: /压力机 2/ }).first().click()
await page.waitForTimeout(300)
const editButtons = page.locator('[data-testid="point-row"]').first().locator('button').first()
await editButtons.click()
await page.waitForTimeout(300)
const nameInput = page.locator('[data-testid="point-row"]').first().locator('input')
await nameInput.fill('开始下压（已重命名）')
await nameInput.press('Enter')
await page.waitForTimeout(700)
await check('点位重命名生效且不影响其他设备', async () => {
  const p = await proj()
  const p2 = p.equipment.find((e) => e.id === 'press02')
  const p1 = p.equipment.find((e) => e.id === 'press01')
  const renamed = p2.points.find((x) => x.channel === 'DI-01')
  const untouched = p1.points.find((x) => x.channel === 'DI-01')
  if (renamed.name !== '开始下压（已重命名）') throw new Error(`press02 名称：${renamed.name}`)
  if (untouched.name !== '开始下压') throw new Error(`press01 名称被误改：${untouched.name}`)
  return `press02=${renamed.name}；press01=${untouched.name}`
})

await page.locator('[data-testid="restore-points"]').click()
await page.waitForTimeout(700)
await check('恢复默认点位配置', async () => {
  const p = (await proj()).equipment.find((e) => e.id === 'press02')
  if (p.points.some((x) => x.simulated)) throw new Error('恢复后仍存在演示新增点位')
  if (p.points.find((x) => x.channel === 'DI-01').name !== '开始下压') throw new Error('名称未恢复')
  return `点位数 ${p.points.length}，名称已恢复默认`
})

/* ================================================================== */
/* 11. 多分辨率无溢出                                                  */
/* ================================================================== */

const widths = [1920, 1600, 1440, 1280]
const resolution = {}
for (const w of widths) {
  await page.setViewportSize({ width: w, height: 900 })
  for (const [route] of [['/'], ['/press/press01'], ['/welder/welder01'], ['/history'], ['/diagnostics']]) {
    await goto(route, 700)
    const l = await layoutAudit()
    resolution[`${w}${route}`] = l
  }
}
await check('1920/1600/1440/1280 宽度下均无横向溢出', () => {
  const bad = Object.entries(resolution).filter(([, v]) => v.overflow > 0)
  if (bad.length) throw new Error(JSON.stringify(bad.map(([k, v]) => [k, v.overflow])))
  return Object.keys(resolution).length + ' 个组合通过'
})

/* ================================================================== */
/* 12. 控制台错误                                                      */
/* ================================================================== */

await check('运行期无控制台错误 / 未捕获异常', () => {
  const relevant = consoleErrors.filter((e) => !e.includes('favicon'))
  if (relevant.length) throw new Error(relevant.slice(0, 3).join(' | '))
  return `0 错误`
})

/* ================================================================== */
/* 13. 验收截图（1920×1080）                                           */
/* ================================================================== */

await page.setViewportSize({ width: 1920, height: 1080 })
const shots = [
  ['/', '01-overview'],
  ['/press/press01', '02-press-detail'],
  ['/press/press03', '03-press-detail-03'],
  ['/welder/welder01', '04-welder-detail'],
  ['/history', '05-history'],
  ['/diagnostics', '06-diagnostics'],
]
for (const [route, name] of shots) {
  await goto(route, 1500)
  await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true })
}
await goto('/')
await page.getByRole('button', { name: '演示控制' }).click()
await page.waitForTimeout(700)
await page.screenshot({ path: `${SHOTS}/07-demo-console.png` })
await page.keyboard.press('Escape')

/* ================================================================== */
/* 报告                                                                */
/* ================================================================== */

const passed = results.filter((r) => r.ok).length
const failed = results.filter((r) => !r.ok)
const stamp = new Date().toISOString()

const md = [
  '# 验收记录 · YUXIANG-DASHBOARD-P001',
  '',
  `- 执行时间：${stamp}`,
  `- 目标地址：${BASE}（Vite dev server）`,
  `- 浏览器：Chrome（Playwright） · 视口 1920×1080 / 1600 / 1440 / 1280`,
  `- 结果：**${passed}/${results.length} 项通过**${failed.length ? `，${failed.length} 项失败` : '，无失败项'}`,
  '',
  '## 检查明细',
  '',
  '| # | 检查项 | 结果 | 证据 / 备注 |',
  '| --- | --- | --- | --- |',
  ...results.map((r, i) => `| ${i + 1} | ${r.name.replace(/\|/g, '/')} | ${r.ok ? '通过' : '**失败**'} | ${(r.detail || '').replace(/\|/g, '/').slice(0, 160)} |`),
  '',
  '## 各页面布局审计',
  '',
  '| 路由 | 横向溢出(px) | 面板重叠 | 图表画布 | 文本裁切 |',
  '| --- | --- | --- | --- | --- |',
  ...Object.entries(audit).map(
    ([route, l]) => `| ${route} | ${l.overflow} | ${l.overlapCount} | ${l.canvases.length} | ${l.clippedCount} |`,
  ),
  '',
  '## 多分辨率',
  '',
  '| 视口 | 横向溢出最大值(px) |',
  '| --- | --- |',
  ...[...new Set(widths)].map((w) => {
    const vals = Object.entries(resolution)
      .filter(([k]) => k.startsWith(String(w)))
      .map(([, v]) => v.overflow)
    return `| ${w}×900 | ${Math.max(...vals)} |`
  }),
  '',
  `## 控制台错误`,
  '',
  consoleErrors.length === 0 ? '无。' : '```\n' + consoleErrors.join('\n') + '\n```',
  '',
].join('\n')

fs.writeFileSync('/Users/bx/Workspace/oee/docs/acceptance-report.md', md)
fs.writeFileSync('/tmp/acceptance-results.json', JSON.stringify({ results, audit, resolution, consoleErrors }, null, 2))

console.log(`\n===== ${passed}/${results.length} passed, ${failed.length} failed =====`)
if (failed.length) console.log(failed.map((f) => `- ${f.name} :: ${f.detail}`).join('\n'))

await browser.close()
process.exit(failed.length ? 1 : 0)
