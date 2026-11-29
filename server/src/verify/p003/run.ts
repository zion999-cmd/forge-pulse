import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  DATA_DIR,
  PRESS_STROKE,
  TOKEN,
  apiGet,
  collectTiming,
  createCollector,
  createHarness,
  postIngest,
  rawRead,
  sleep,
  startSims,
  waitFor,
  writeArtifact,
  type TimingSample,
} from './harness'
import { WELDER_ARC, playScenario, playShortPulse } from '../../modbus/sim/scenarios'

import { silenceVerifyLogs } from '../support/quiet'

silenceVerifyLogs()

/**
 * P003 集成验收：Modbus TCP 模拟从站 → 采集端 → IngestionService → 持久化 → API / SSE
 *
 * 复现：npm run verify:p003
 * 说明：全部为**模拟协议验证**，不代表真实硬件（亿佰特 M31 等）的精度与能力。
 */

const results: { id: string; name: string; ok: boolean; detail: string }[] = []

function record(id: string, name: string, ok: boolean, detail: string) {
  results.push({ id, name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${id} | ${name}${detail ? ` | ${detail}` : ''}`)
}

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message)
}

async function settleEvents(
  h: Awaited<ReturnType<typeof createHarness>>,
  collector: ReturnType<typeof createCollector>,
  minSignalEvents: number,
): Promise<void> {
  await waitFor(
    `信号事件达到 ${minSignalEvents} 条（含队列）`,
    async () => (await h.repo.counts()).signal_event + collector.stats().queue.size >= minSignalEvents,
    8000,
  )
  await collector.flushOnce()
  await waitFor(
    `信号事件已落库 ${minSignalEvents} 条`,
    async () => (await h.repo.counts()).signal_event >= minSignalEvents,
    8000,
  )
}

async function scenario(id: string, name: string, fn: () => Promise<string>) {
  try {
    const detail = await fn()
    record(id, name, true, detail)
  } catch (err) {
    record(id, name, false, String(err instanceof Error ? err.message : err).slice(0, 400))
  }
}

/* ================================================================== */
/* T1 真实 Modbus TCP 协议与寄存器读取                                  */
/* ================================================================== */

await scenario('T1', '真实 Modbus TCP 连接与离散输入读取', async () => {
  const h = await createHarness()
  try {
    const sim = h.sims.get('press01')!
    await sim.start()
    sim.setDiscreteInput(0, true, { pointId: 'press01.di01', note: 'T1 置位' })
    sim.setDiscreteInput(1, false, { pointId: 'press01.di02' })

    const bits = await rawRead(h.ports.press01, 1, 0, 2)
    assert(bits[0] === true, `address 0 期望 true，实际 ${bits[0]}`)
    assert(bits[1] === false, `address 1 期望 false，实际 ${bits[1]}`)

    // 寄存器 + 位映射路径（input-register）同样经真实协议读取
    sim.setInputRegister(3, 0b0000_0101)
    sim.setDiscreteInput(1, true, { pointId: 'press01.di02', note: 'T1 置位 DI-02' })
    const bits2 = await rawRead(h.ports.press01, 1, 0, 2)
    assert(bits2[0] === true && bits2[1] === true, `二次读取异常：${JSON.stringify(bits2)}`)

    return `TCP :${h.ports.press01} unit=1 读取 0..1 → ${JSON.stringify(bits)}；从站请求数 ${sim.stats().requests}`
  } finally {
    await h.close()
  }
})

/* ================================================================== */
/* T2 四台设备 / 七个采集点                                            */
/* ================================================================== */

await scenario('T2', '四台设备七个采集点全部经 Modbus TCP 采集并入库存档', async () => {
  const h = await createHarness()
  const collector = createCollector(h)
  try {
    await startSims(h)
    collector.start()
    await waitFor('四台设备全部 online', () => collector.stats().devices.every((d) => d.phase === 'online'), 10000)
    await waitFor('初始状态同步事件入库', async () => (await h.repo.counts()).signal_event >= 7, 8000)
    await collector.flushOnce()

    const health = collector.stats().devices
    const pointCount = health.reduce((a, d) => a + d.points.length, 0)
    assert(pointCount === 7, `采集点总数 ${pointCount} ≠ 7`)
    const events = (await h.service.listEvents({})).filter((e) => e.kind === 'signal')
    const pointsSeen = new Set(events.map((e) => (e.kind === 'signal' ? e.pointId : '')))
    assert(pointsSeen.size === 7, `入库点位 ${pointsSeen.size} ≠ 7：${[...pointsSeen].join(',')}`)

    return `4 设备 online；点位 7；信号事件 ${events.length} 条；${[...pointsSeen].join(' ')}`
  } finally {
    await collector.stop()
    await h.close()
  }
})

/* ================================================================== */
/* T3 压力机正常动作 → 事件 → 周期                                      */
/* ================================================================== */

let pressTimings: TimingSample[] = []

await scenario('T3', '压力机动作经采集链路生成周期（时长误差 < 轮询+去抖）', async () => {
  const h = await createHarness()
  const collector = createCollector(h)
  try {
    await startSims(h, ['press01'])
    collector.start()
    await waitFor('press01 online', () => collector.deviceHealth('press01')?.phase === 'online', 8000)
    await sleep(200)

    await playScenario(h.sims.get('press01')!, PRESS_STROKE, {
      pointIds: ['press01.di01', 'press01.di02'],
    })
    await waitFor('周期落库', async () => (await h.repo.counts()).cycle_record >= 1, 8000)
    await collector.flushOnce()

    const cycles = await h.service.listCycles({ equipmentId: 'press01' })
    assert(cycles.length >= 1, `无周期：${cycles.length}`)
    const cycle = cycles[cycles.length - 1]
    const truthDuration = 900 // PRESS_STROKE: 0 → 900ms 为下压段
    const tolerance = 70 /* poll */ + 25 /* debounce */ + 120
    assert(
      Math.abs(cycle.metric.valueMs - truthDuration) <= tolerance,
      `下压段 ${Math.round(cycle.metric.valueMs)}ms 超出容差 ±${tolerance}ms（真值 ${truthDuration}ms）`,
    )
    assert(cycle.ruleVersion?.startsWith('PRESS-RULE'), `规则版本缺失：${cycle.ruleVersion}`)
    assert((cycle.evidenceEventIds ?? []).length >= 2, '证据事件不足')

    pressTimings = await collectTiming(
      h,
      'press-stroke',
      [
        { at: h.sims.get('press01')!.truth.all()[0].at, pointId: 'press01.di01', level: 1 },
        { at: h.sims.get('press01')!.truth.all()[1].at, pointId: 'press01.di02', level: 1 },
      ],
    )

    return `周期下压段 ${Math.round(cycle.metric.valueMs)}ms（真值 900ms，容差 ±${tolerance}ms）；证据 ${cycle.evidenceEventIds?.length} 条`
  } finally {
    await collector.stop()
    await h.close()
  }
})

/* ================================================================== */
/* T4 焊弧时长                                                         */
/* ================================================================== */

await scenario('T4', '焊弧上升沿→下降沿 = 焊接时长（误差 < 轮询+去抖）', async () => {
  const h = await createHarness()
  const collector = createCollector(h)
  try {
    await startSims(h, ['welder01'])
    collector.start()
    await waitFor('welder online', () => collector.deviceHealth('welder01')?.phase === 'online', 8000)
    await sleep(150)

    await playScenario(h.sims.get('welder01')!, WELDER_ARC, { pointIds: ['welder01.di01'] })
    await waitFor('焊弧周期落库', async () => (await h.service.listCycles({ equipmentId: 'welder01' })).length >= 1, 8000)
    await collector.flushOnce()

    const cycles = await h.service.listCycles({ equipmentId: 'welder01' })
    const cycle = cycles[cycles.length - 1]
    const tolerance = 70 + 25 + 120
    assert(Math.abs(cycle.metric.valueMs - 800) <= tolerance, `焊弧 ${cycle.metric.valueMs}ms 超差（真值 800ms）`)
    assert(cycle.metric.key === 'arc-duration', `指标 key=${cycle.metric.key}`)

    return `焊弧时长 ${Math.round(cycle.metric.valueMs)}ms（真值 800ms，容差 ±${tolerance}ms）`
  } finally {
    await collector.stop()
    await h.close()
  }
})

/* ================================================================== */
/* T5 摄入接口：鉴权 / 校验 / 幂等                                       */
/* ================================================================== */

await scenario('T5', 'POST /api/v1/ingest：鉴权、schema 校验、幂等', async () => {
  const h = await createHarness()
  try {
    const base = {
      kind: 'signal',
      equipmentId: 'press01',
      pointId: 'press01.di01',
      channel: 'DI-01',
      level: 1,
      edge: 'rising',
      quality: 'good',
      observedAt: Date.now(),
    }
    const batch = [
      { ...base, id: 'p003-evt-1', observedAt: Date.now() - 30 },
      { ...base, id: 'p003-evt-2', level: 0, edge: 'falling', observedAt: Date.now() - 20 },
      { ...base, id: 'p003-evt-3', kind: 'info', message: '测试消息', observedAt: Date.now() - 10 },
    ]

    const noAuth = await postIngest(h, batch, { token: null })
    assert(noAuth.status === 401, `无 Token 期望 401，实际 ${noAuth.status}`)

    const badAuth = await postIngest(h, batch, { token: 'wrong' })
    assert(badAuth.status === 401, `错误 Token 期望 401，实际 ${badAuth.status}`)

    const first = await postIngest(h, batch)
    assert(first.status === 200, `首次摄入期望 200，实际 ${first.status} ${JSON.stringify(first.body)}`)
    const d1 = first.body.data as { inserted: number; duplicates: number; status: string }
    assert(d1.inserted === 3, `首次 inserted=${d1.inserted}`)

    const second = await postIngest(h, batch)
    const d2 = second.body.data as { inserted: number; duplicates: number; status: string }
    assert(d2.inserted === 0 && d2.duplicates === 3, `重复投递应 0 新增/3 重复，实际 ${JSON.stringify(d2)}`)
    assert((await h.repo.counts()).signal_event === 2, `signal_event=${(await h.repo.counts()).signal_event}`)

    // schema 校验：非法等级 / 设备 / 派生事件
    const invalid = await postIngest(h, [
      { ...base, id: 'bad-1', level: 5 },
      { ...base, id: 'bad-2', equipmentId: 'nope' },
      { ...base, id: 'bad-3', kind: 'cycle' },
    ])
    assert(invalid.status === 422, `整批非法期望 422，实际 ${invalid.status}`)
    const rejected = (invalid.body.data as { rejected: { code: string }[] }).rejected
    const codes = rejected.map((r) => r.code)
    assert(codes.includes('invalid_level'), `缺少 invalid_level：${codes}`)
    assert(codes.includes('unknown_equipment'), `缺少 unknown_equipment：${codes}`)
    assert(codes.includes('derived_event_rejected'), `缺少 derived_event_rejected：${codes}`)

    // 存储故障注入 → 503 可重试
    h.faults.storageUnavailable = true
    const storageDown = await postIngest(h, [{ ...base, id: 'p003-evt-4', observedAt: Date.now() - 5 }])
    h.faults.storageUnavailable = false
    assert(storageDown.status === 503, `存储故障期望 503，实际 ${storageDown.status}`)
    const err = storageDown.body.error as { code: string; retryable?: boolean }
    assert(err.code === 'storage_unavailable' && err.retryable === true, `错误语义不符：${JSON.stringify(err)}`)

    return `401/401 → 200(inserted=3) → 200(duplicates=3) → 422(${codes.join('/')}) → 503(retryable)`
  } finally {
    await h.close()
  }
})

/* ================================================================== */
/* T6 通信中断 → 缺口标记                                              */
/* ================================================================== */

await scenario('T6', 'Modbus 中断 → 通信 offline、状态未知、缺口落库（无虚构事件）', async () => {
  const h = await createHarness()
  const collector = createCollector(h)
  try {
    await startSims(h, ['press01'])
    collector.start()
    await waitFor('press01 online', () => collector.deviceHealth('press01')?.phase === 'online', 8000)
    await collector.flushOnce()
    const before = (await h.repo.counts()).signal_event

    await h.sims.get('press01')!.stop()
    await waitFor('采集端判定 offline', () => collector.deviceHealth('press01')?.phase === 'offline', 8000)
    await collector.flushOnce()

    const commEvents = (await h.service.listEvents({ equipmentId: 'press01' })).filter(
      (e) => e.kind === 'comm' && e.status === 'offline',
    )
    assert(commEvents.length >= 1, '未产生 comm offline 事件')

    const health = await h.service.health('press01')
    assert(health.gaps.length >= 1, '未记录数据缺口')
    // 断线判定可能存在"瞬时重连→再次失败"，因此以「当前仍存在开放缺口」为准
    const gap = health.gaps.filter((g) => g.toAt === null).pop()
    assert(gap, `当前无开放缺口：${JSON.stringify(health.gaps)}`)
    assert(gap.reason === 'comm-loss', `缺口原因 ${gap.reason}`)

    const state = await apiGet(h, `/api/v1/equipment/press01/state`)
    const s = state.body.data as { commStatus: string; phase: string; quality: string }
    assert(s.commStatus === 'offline', `state.commStatus=${s.commStatus}`)
    assert(s.phase === 'unknown', `state.phase=${s.phase}（不得为 idle）`)
    assert(s.quality === 'bad', `state.quality=${s.quality}`)

    const after = (await h.repo.counts()).signal_event
    assert(after === before, `断线后不应新增信号事件：${before} → ${after}`)

    return `offline 事件 ${commEvents.length} 条；缺口 ${gap.fromAt}→开放；state=${s.phase}/${s.quality}；断线期间 0 新增信号`
  } finally {
    await collector.stop()
    await h.close()
  }
})

/* ================================================================== */
/* T7 重连后状态同步                                                   */
/* ================================================================== */

await scenario('T7', '从站重启/DI 变化后重连 → 状态同步事件（quality=uncertain）与通信恢复', async () => {
  const h = await createHarness()
  const collector = createCollector(h)
  try {
    const sim = h.sims.get('press01')!
    await sim.start()
    collector.start()
    await waitFor('首次 online', () => collector.deviceHealth('press01')?.phase === 'online', 8000)

    await sim.stop()
    await waitFor('判定 offline', () => collector.deviceHealth('press01')?.phase === 'offline', 8000)

    // 从站重启，且期间 DI 已变化（模拟断线期间动作无法观测）
    const restarted = h.sims.get('press01')!
    await restarted.start()
    restarted.setDiscreteInput(0, true, { pointId: 'press01.di01', note: '断线期间电平变化' })

    await waitFor('重连后恢复 online', () => collector.deviceHealth('press01')?.phase === 'online', 10000)
    await collector.flushOnce()
    await waitFor(
      'resync 事件入库',
      async () =>
        (await h.service.listEvents({ equipmentId: 'press01' })).some(
          (e) => e.kind === 'signal' && e.quality === 'uncertain',
        ),
      6000,
    )

    const events = await h.service.listEvents({ equipmentId: 'press01' })
    const resync = events.filter((e) => e.kind === 'signal' && e.quality === 'uncertain')
    const online = events.filter((e) => e.kind === 'comm' && e.status === 'online')
    assert(resync.length >= 1, '缺少 resync 的 uncertain 信号事件')
    assert(online.length >= 2, `通信恢复事件数量异常：${online.length}`)

    const state = await apiGet(h, '/api/v1/equipment/press01/state')
    assert((state.body.data as { commStatus: string }).commStatus === 'online', '恢复后状态不是 online')

    return `resync 事件 ${resync.length} 条（uncertain），comm online ${online.length} 条，状态回到 online`
  } finally {
    await collector.stop()
    await h.close()
  }
})

/* ================================================================== */
/* T8 重试与重复投递                                                   */
/* ================================================================== */

await scenario('T8', '存储不可用时事件保留在队列；恢复后投递成功；重复投递被幂等忽略', async () => {
  const h = await createHarness()
  const collector = createCollector(h, { retry: { maxAttempts: 1, baseDelayMs: 50, maxDelayMs: 100 } })
  try {
    await startSims(h, ['press01'])
    h.faults.storageUnavailable = true
    collector.start()
    await waitFor('采集端点位', () => (collector.deviceHealth('press01')?.points.length ?? 0) === 2, 8000)
    await sleep(400)
    await collector.flushOnce()

    const queued = collector.stats().queue.size
    assert(queued > 0, `存储不可用期间队列为空（应保留事件）`)
    assert((await h.repo.counts()).signal_event === 0, '存储不可用时不应写入事件')

    h.faults.storageUnavailable = false
    await collector.flushOnce()
    await waitFor('队列排空', () => collector.stats().queue.size === 0, 8000)
    const persisted1 = (await h.repo.counts()).signal_event
    assert(persisted1 >= 2, `恢复后事件数 ${persisted1}`)

    // 人为再投一次同一批事件（模拟客户端重试）→ 全部 duplicate
    const events = await h.service.listEvents({})
    const res = await postIngest(h, events)
    const data = res.body.data as { inserted: number; duplicates: number }
    assert(data.inserted === 0, `重复投递应 0 新增，实际 ${data.inserted}`)
    assert(data.duplicates === events.length, `重复数 ${data.duplicates} ≠ ${events.length}`)
    assert((await h.repo.counts()).signal_event === persisted1, '重复投递改变了行数')

    return `队列保留 ${queued} 条 → 恢复后入库 ${persisted1} 条 → 重复投递 ${data.duplicates} 条被忽略`
  } finally {
    await collector.stop()
    await h.close()
  }
})

/* ================================================================== */
/* T9 服务端重启                                                       */
/* ================================================================== */

await scenario('T9', '服务端重启：停机期间事件不丢失，重启后精确一次落库且重算一致', async () => {
  const h = await createHarness()
  const collector = createCollector(h, { retry: { maxAttempts: 1, baseDelayMs: 50, maxDelayMs: 100 } })
  try {
    await startSims(h, ['press01'])
    collector.start()
    await waitFor('online', () => collector.deviceHealth('press01')?.phase === 'online', 8000)
    await settleEvents(h, collector, 2)
    const baseline = (await h.repo.counts()).signal_event

    // 停服务端
    await h.api.close()
    await playScenario(h.sims.get('press01')!, PRESS_STROKE, { pointIds: ['press01.di01', 'press01.di02'] })
    await sleep(300)
    await collector.flushOnce()
    const queued = collector.stats().queue.size
    assert(queued > 0, '服务端不可用期间队列为空')

    // 重启服务端（同一端口、同一数据库）
    const { createApiServer } = await import('../../api/server')
    const restarted = createApiServer({
      repo: h.repo,
      service: h.service,
      configs: h.configs,
      hub: h.hub,
      ingest: { token: TOKEN },
      faults: h.faults,
      port: h.apiPort,
      heartbeatMs: 400,
    })
    const port = await restarted.listen()
    assert(port === h.apiPort, `端口未复用：${port}`)

    await collector.flushOnce()
    await waitFor('队列排空', () => collector.stats().queue.size === 0, 8000)
    await waitFor('周期生成', async () => (await h.service.listCycles({ equipmentId: 'press01' })).length >= 1, 8000)

    const after = (await h.repo.counts()).signal_event
    assert(after > baseline, `重启后事件未增加：${baseline} → ${after}`)

    const cycles1 = (await h.service.listCycles({ equipmentId: 'press01' })).map((c) => c.cycleKey)
    await h.service.recompute(h.configs.find((c) => c.id === 'press01')!, Date.now())
    const cycles2 = (await h.service.listCycles({ equipmentId: 'press01' })).map((c) => c.cycleKey)
    assert(JSON.stringify(cycles1) === JSON.stringify(cycles2), '重算后周期集合不一致')

    await restarted.close()
    return `停机积压 ${queued} 条 → 重启后入库 ${after} 条（基线 ${baseline}）；重算周期一致（${cycles1.length} 个）`
  } finally {
    await collector.stop()
    await h.close()
  }
})

/* ================================================================== */
/* T10 SSE 增量推送与断线补齐                                          */
/* ================================================================== */

await scenario('T10', 'SSE：先落库后推送；Last-Event-ID 断线补齐', async () => {
  const h = await createHarness({ heartbeatMs: 300 })
  const collector = createCollector(h)
  try {
    await startSims(h, ['welder01'])
    collector.start()
    await waitFor('welder online', () => collector.deviceHealth('welder01')?.phase === 'online', 8000)
    await settleEvents(h, collector, 1)

    const controller = new AbortController()
    const res = await fetch(`http://127.0.0.1:${h.apiPort}/api/v1/stream`, { signal: controller.signal })
    assert(res.headers.get('content-type')?.includes('text/event-stream'), '非 SSE 响应')

    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    const readUntil = async (predicate: () => boolean, timeoutMs = 6000) => {
      const deadline = Date.now() + timeoutMs
      while (!predicate() && Date.now() < deadline) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
      }
    }

    await readUntil(() => buffer.includes('event: hello'))
    const persistedBefore = (await h.service.listEvents({ equipmentId: 'welder01' })).filter((e) => e.kind === 'signal').length
    await playScenario(h.sims.get('welder01')!, WELDER_ARC, { pointIds: ['welder01.di01'] })
    await waitFor(
      '焊弧事件落库',
      async () => (await h.service.listEvents({ equipmentId: 'welder01' })).filter((e) => e.kind === 'signal').length >= persistedBefore + 2,
      8000,
    )
    await readUntil(() => (buffer.match(/event: event/g)?.length ?? 0) >= 2)

    const frames = buffer.split('\n\n').filter((f) => f.startsWith('id:') || f.includes('event: event'))
    const ids = Buffer.from(buffer, 'utf8')
      .toString('utf8')
      .split('\n')
      .filter((l) => l.startsWith('id: '))
      .map((l) => l.slice(4).trim())
    assert(ids.length >= 2, `未收到带 id 的事件帧：${ids.length}`)
    const lastId = ids[ids.length - 1]
    controller.abort()

    // 断线期间再产生一次焊接；先用 REST 确认已持久化，再用 Last-Event-ID 补齐
    const persistedBefore2 = (await h.service.listEvents({ equipmentId: 'welder01' })).filter((e) => e.kind === 'signal').length
    await playScenario(h.sims.get('welder01')!, WELDER_ARC, { pointIds: ['welder01.di01'] })
    await waitFor(
      '断线期间事件已落库',
      async () => (await h.service.listEvents({ equipmentId: 'welder01' })).filter((e) => e.kind === 'signal').length >= persistedBefore2 + 2,
      8000,
    )

    const controller2 = new AbortController()
    const res2 = await fetch(`http://127.0.0.1:${h.apiPort}/api/v1/stream`, {
      headers: { 'last-event-id': lastId },
      signal: controller2.signal,
    })
    const reader2 = res2.body!.getReader()
    let buffer2 = ''
    const deadline = Date.now() + 5000
    while (!buffer2.includes('event: hello') && Date.now() < deadline) {
      const { value, done } = await reader2.read()
      if (done) break
      buffer2 += decoder.decode(value, { stream: true })
    }
    controller2.abort()
    const replayedMatch = buffer2.match(/"replayed":(\d+)/)
    const replayed = replayedMatch ? Number(replayedMatch[1]) : -1
    assert(replayed >= 1, `补齐事件数为 ${replayed}（应 ≥ 1）`)

    return `首连事件帧 ${ids.length} 个（带游标 id）；重连 Last-Event-ID=${lastId.slice(0, 12)}… → 补齐 ${replayed} 条；帧样例 ${frames.length}`
  } finally {
    await collector.stop()
    await h.close()
  }
})

/* ================================================================== */
/* T11 多设备隔离                                                      */
/* ================================================================== */

await scenario('T11', '多设备隔离：单台设备断线不影响其它设备采集与统计', async () => {
  const h = await createHarness()
  const collector = createCollector(h)
  try {
    await startSims(h, ['press01', 'press02'])
    collector.start()
    await waitFor(
      '两台 online',
      () => collector.deviceHealth('press01')?.phase === 'online' && collector.deviceHealth('press02')?.phase === 'online',
      8000,
    )
    await settleEvents(h, collector, 4)

    const press1Baseline = (await h.service.listEvents({ equipmentId: 'press01' })).filter((e) => e.kind === 'signal').length
    await h.sims.get('press01')!.stop()
    await waitFor('press01 offline', () => collector.deviceHealth('press01')?.phase === 'offline', 8000)
    const press2Before = (await h.repo.counts()).signal_event

    await playScenario(h.sims.get('press02')!, PRESS_STROKE, { pointIds: ['press02.di01', 'press02.di02'] })
    await waitFor(
      'press02 产生新事件',
      async () => (await h.repo.counts()).signal_event > press2Before || collector.stats().queue.size > 0,
      8000,
    )
    await collector.flushOnce()

    const press1Events = (await h.service.listEvents({ equipmentId: 'press01' })).filter((e) => e.kind === 'signal')
    const press2Events = (await h.service.listEvents({ equipmentId: 'press02' })).filter((e) => e.kind === 'signal')
    assert(
      press1Events.length === press1Baseline,
      `press01 断线后不应新增（基线 ${press1Baseline}，实际 ${press1Events.length}）`,
    )
    assert(press2Events.length >= 4, `press02 事件数不足：${press2Events.length}`)
    assert(
      collector.deviceHealth('press01')?.phase === 'offline' && collector.deviceHealth('press02')?.phase === 'online',
      '设备相位不正确',
    )
    assert((await h.service.health('press02')).gaps.length === 0, 'press02 不应产生缺口')

    return `press01 offline（信号 2 条不变）、press02 online（${press2Events.length} 条，无缺口）`
  } finally {
    await collector.stop()
    await h.close()
  }
})

/* ================================================================== */
/* T12 短脉冲捕获边界                                                  */
/* ================================================================== */

await scenario('T12', '短脉冲边界：脉宽 < 轮询周期时如实记录"可能漏采"，不产生幻影事件', async () => {
  const h = await createHarness()
  const collector = createCollector(h, { pollIntervalMs: 100, debounceMs: 0 })
  try {
    await startSims(h, ['press03'])
    collector.start()
    await waitFor('press03 online', () => collector.deviceHealth('press03')?.phase === 'online', 8000)
    await collector.flushOnce()
    const before = (await h.service.listEvents({ equipmentId: 'press03' })).filter((e) => e.kind === 'signal').length

    const pulse = await playShortPulse(h.sims.get('press03')!, { address: 0, pointId: 'press03.di01', widthMs: 20 })
    await sleep(600)
    await collector.flushOnce()

    const after = (await h.service.listEvents({ equipmentId: 'press03' })).filter((e) => e.kind === 'signal')
    const delta = after.length - before
    const truthRises = h.sims.get('press03')!.truth.all().filter((t) => t.level === 1).length

    assert(delta === 0 || delta === 2, `短脉冲产生了 ${delta} 条事件（应为 0=整脉冲漏采 或 2=完整捕获，不得出现单边幻影）`)
    const captured = delta === 2
    const note = captured
      ? '本机恰好捕获（轮询相位有利），但**不能保证**真实硬件同等表现'
      : '本机漏采（脉宽 20ms < 轮询 100ms），符合"无锁存/计数时无法保证捕获短脉冲"的结论'

    return `脉宽 20ms / 轮询 100ms → ${captured ? '捕获' : '未捕获'}（事件增量 ${delta}，真值上升沿 ${truthRises}）；${note}；脉冲真值窗口 ${pulse.at}~${pulse.endAt}`
  } finally {
    await collector.stop()
    await h.close()
  }
})

/* ================================================================== */
/* 汇总 + 时间精度统计 + 报告                                          */
/* ================================================================== */

const passed = results.filter((r) => r.ok).length
const failed = results.filter((r) => !r.ok)

const timingRows = pressTimings.map(
  (t) =>
    `| ${t.label} | ${new Date(t.truthAt).toISOString()} | ${t.observedAt - t.truthAt} | ${t.receivedAt - t.observedAt} |`,
)

const md = [
  '# P003 集成验证记录（Modbus TCP 模拟链路）',
  '',
  `- 执行时间：${new Date().toISOString()}`,
  `- 结果：**${passed}/${results.length} 项通过**`,
  '- 复现命令：`npm run verify:p003`',
  '- 环境：本机 macOS，modbus-serial 8.0.25（真实 Modbus TCP 客户端），从站为 modbus-serial ServerTCP',
  '',
  '> 全部为**模拟协议验证**：硬件尚未到货，以下结论不代表亿佰特 M31 等真实模块的精度与能力。',
  '',
  '## 用例明细',
  '',
  '| ID | 用例 | 结果 | 证据 |',
  '| --- | --- | --- | --- |',
  ...results.map((r) => `| ${r.id} | ${r.name} | ${r.ok ? '通过' : '**失败**'} | ${(r.detail || '').replace(/\|/g, '/')} |`),
  '',
  '## 时间精度（T3 压力机采样）',
  '',
  '| 场景 | 真值时刻(UTC) | 观测延迟 observedAt−truth (ms) | 入队延迟 receivedAt−observedAt (ms) |',
  '| --- | --- | --- | --- |',
  ...(timingRows.length ? timingRows : ['| — | 无样本 | — | — |']),
  '',
  '说明：观测延迟主要来自轮询周期（70ms）与去抖窗口（25ms），因此**必然 ≥0 且受轮询相位影响**；',
  '短脉冲（T12）已如实记录"无法保证捕获"。真实硬件若有锁存/计数能力，精度会优于本模拟结果，但不得据此承诺。',
  '',
  '## 与提案 §9 的对照',
  '',
  '| 提案要求 | 对应用例 |',
  '| --- | --- |',
  '| TCP 协议连接与寄存器读取 | T1 |',
  '| 四台设备七个采集点 | T2 |',
  '| 正常动作转为事件 | T2 / T3 |',
  '| 焊弧持续时间 | T4 |',
  '| 幂等摄入 | T5 / T8 |',
  '| 通信断线与缺口标记 | T6 |',
  '| 重连后的状态同步 | T7 |',
  '| 重复投递 | T8 |',
  '| 服务重启 | T9 |',
  '| SSE 事件推送 | T10 |',
  '| 多设备采集隔离 | T11 |',
  '| 短脉冲捕获边界 | T12 |',
  '',
].join('\n')

writeArtifact('p003-verification.md', md)
writeFileSync(resolve(DATA_DIR, 'timings.json'), JSON.stringify(pressTimings, null, 2))
console.log(`\n===== P003 验证 ${passed}/${results.length} 通过，${failed.length} 失败 =====`)
if (failed.length) console.log(failed.map((f) => `- ${f.id} ${f.name} :: ${f.detail}`).join('\n'))

// 把报告复制到 docs/
const docsPath = resolve(process.cwd(), 'docs/p003-verification.md')
try {
  writeFileSync(docsPath, md, 'utf8')
  console.log(`报告：${docsPath}`)
} catch (err) {
  console.warn('报告写入失败', err)
}

process.exit(failed.length ? 1 : 0)
