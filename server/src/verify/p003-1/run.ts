import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  DATA_DIR,
  TOKEN,
  apiGet,
  createCollector,
  createHarness,
  postIngest,
  sleep,
  startSims,
  waitFor,
} from '../p003/harness'
import { PersistentEventQueue } from '../../modbus/collector/queue'
import { Collector, HttpIngestTransport, type IngestTransport } from '../../modbus/collector/collector'
import { buildCollectorConfig } from '../p003/harness'
import type { EquipmentEvent, SignalEvent } from '../../../../src/models/types'
import { signalDedupeKey } from '../../../../src/models/contract'

import { silenceVerifyLogs } from '../support/quiet'

silenceVerifyLogs()

/**
 * P003.1 审查修复验证（F01–F05）
 *
 * 复现：npm run verify:p003.1
 * 说明：全部为模拟协议/接口验证，不代表真实硬件能力。
 */

const results: { id: string; name: string; ok: boolean; detail: string }[] = []

function record(id: string, name: string, ok: boolean, detail: string) {
  results.push({ id, name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${id} | ${name}${detail ? ` | ${detail}` : ''}`)
}

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message)
}

async function scenario(id: string, name: string, fn: () => Promise<string>) {
  try {
    record(id, name, true, await fn())
  } catch (err) {
    record(id, name, false, String(err instanceof Error ? err.message : err).slice(0, 400))
  }
}

/* ------------------------------------------------------------------ */
/* 工具                                                               */
/* ------------------------------------------------------------------ */

let eventSeq = 0
function makeSignal(
  equipmentId: string,
  pointId: string,
  channel: string,
  level: 0 | 1,
  observedAt: number,
  origin: 'transition' | 'snapshot' = 'transition',
): SignalEvent {
  eventSeq += 1
  const edge = level === 1 ? 'rising' : 'falling'
  return {
    id: `p31-${eventSeq}-${equipmentId}-${channel}-${observedAt}`,
    kind: 'signal',
    equipmentId,
    pointId,
    channel,
    level,
    edge,
    origin,
    ts: observedAt,
    observedAt,
    quality: 'good',
    source: 'live',
    dedupeKey: signalDedupeKey({ equipmentId, pointId, observedAt, edge, level }),
  }
}

/** 极简 SSE 客户端：收集事件帧（id + data） */
async function openSse(
  url: string,
  opts: { lastEventId?: string } = {},
): Promise<{ ids: string[]; frames: { id: string; data: any }[]; close: () => void; waitFor: (n: number, ms?: number) => Promise<void>; text: () => string }> {
  const controller = new AbortController()
  const res = await fetch(url, {
    headers: opts.lastEventId ? { 'last-event-id': opts.lastEventId } : {},
    signal: controller.signal,
  })
  const reader = res.body!.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const frames: { id: string; data: any }[] = []
  const ids: string[] = []

  const parse = () => {
    const blocks = buffer.split('\n\n')
    buffer = blocks.pop() ?? ''
    for (const block of blocks) {
      if (!block.includes('event: event')) continue
      const idLine = block.split('\n').find((l) => l.startsWith('id: '))
      const dataLine = block.split('\n').find((l) => l.startsWith('data: '))
      if (!idLine || !dataLine) continue
      const id = idLine.slice(4).trim()
      if (ids.includes(id)) continue
      ids.push(id)
      frames.push({ id, data: JSON.parse(dataLine.slice(6)) })
    }
  }

  const pump = async (n: number, ms = 5000) => {
    const deadline = Date.now() + ms
    while (ids.length < n && Date.now() < deadline) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      parse()
    }
  }

  await pump(0, 300)
  return {
    ids,
    frames,
    close: () => controller.abort(),
    waitFor: (n, ms) => pump(n, ms),
    text: () => buffer,
  }
}

const tempDir = resolve(DATA_DIR, 'p003-1')
mkdirSync(tempDir, { recursive: true })

/** 每个用例使用干净的队列文件（清理上次运行残留，含隔离文件） */
function freshQueue(name: string): string {
  const path = resolve(tempDir, name)
  for (const suffix of ['', '.tmp']) {
    try {
      rmSync(`${path}${suffix}`, { force: true })
    } catch {
      /* ignore */
    }
  }
  try {
    for (const f of readdirSync(tempDir)) {
      if (f.startsWith(`${name}.corrupt-`)) rmSync(resolve(tempDir, f), { force: true })
    }
  } catch {
    /* ignore */
  }
  return path
}

/* ================================================================== */
/* F01 事件逐条确认                                                    */
/* ================================================================== */

await scenario('F01-1', '混合批次（有效+重复+非法）逐条确认，只按标识出队', async () => {
  const h = await createHarness()
  const queue = new PersistentEventQueue({
    path: freshQueue('f01-1.json'),
    maxEvents: 100,
    overflow: 'drop-oldest',
  })
  try {
    const now = Date.now()
    const good1 = makeSignal('press01', 'press01.di01', 'DI-01', 1, now - 300)
    const good2 = makeSignal('press01', 'press01.di02', 'DI-02', 1, now - 200)
    const duplicate = { ...good1 }
    const invalid = { ...makeSignal('press01', 'press01.di01', 'DI-01', 0, now - 100), level: 7 }
    queue.push([good1, good2, duplicate, invalid as unknown as EquipmentEvent])
    assert(queue.size() === 4, `入队 ${queue.size()} 条`)

    const config = buildCollectorConfig(h)
    const collector = new Collector(config, {
      queue,
      transport: new HttpIngestTransport({ url: h.ingestUrl, token: TOKEN }),
    })
    await collector.flushOnce()

    const stats = collector.stats()
    assert(stats.queue.size === 0, `确认后队列应为空，实际 ${stats.queue.size}`)
    assert(stats.rejectedEvents === 1, `拒绝计数 ${stats.rejectedEvents} ≠ 1`)
    assert((await h.repo.counts()).signal_event === 2, `入库 ${(await h.repo.counts()).signal_event} ≠ 2`)

    return `4 条入队 → persisted/duplicate 3 条出队、rejected 1 条出队并计数；入库 2 条`
  } finally {
    await h.close()
  }
})

await scenario('F01-2', '服务端未返回逐条结果时整批保留（禁止按汇总计数删除）', async () => {
  const h = await createHarness()
  const queue = new PersistentEventQueue({
    path: freshQueue('f01-2.json'),
    maxEvents: 100,
    overflow: 'drop-oldest',
  })
  try {
    const now = Date.now()
    const events = [
      makeSignal('press01', 'press01.di01', 'DI-01', 1, now - 200),
      makeSignal('press01', 'press01.di02', 'DI-02', 1, now - 100),
    ]
    queue.push(events)

    // 模拟"只给汇总计数、没有逐条结果"的旧/异常服务端
    const legacy: IngestTransport = {
      describe: () => 'legacy-summary-only',
      send: async (p) => ({
        status: 'persisted',
        inserted: p.events.length,
        duplicates: 0,
        rejected: 0,
      }),
    }
    const config = buildCollectorConfig(h, { retry: { maxAttempts: 1, baseDelayMs: 10, maxDelayMs: 20 } })
    const collector = new Collector(config, { queue, transport: legacy })
    await collector.flushOnce()

    assert(queue.size() === 2, `缺少逐条结果时不得删除队列，实际剩余 ${queue.size}`)
    assert((await h.repo.counts()).signal_event === 0, '不应写入任何事件')
    assert(
      (collector.stats().lastError ?? '').includes('逐条确认'),
      `错误信息未提示确认缺失：${collector.stats().lastError}`,
    )

    // 换成正常传输层后，同一批事件应被送达且不重复
    const collector2 = new Collector(config, {
      queue,
      transport: new HttpIngestTransport({ url: h.ingestUrl, token: TOKEN }),
    })
    await collector2.flushOnce()
    await collector2.flushOnce()
    assert(queue.size() === 0, `恢复后队列应清空，实际 ${queue.size}`)
    assert((await h.repo.counts()).signal_event === 2, `入库 ${(await h.repo.counts()).signal_event} ≠ 2`)

    return '汇总型响应 → 队列保留 2 条并告警；切换正常传输层后精确一次入库'
  } finally {
    await h.close()
  }
})

await scenario('F01-3', '503 可重试失败保留整批；恢复后精确一次入库（无重复事实）', async () => {
  const h = await createHarness()
  const queue = new PersistentEventQueue({
    path: freshQueue('f01-3.json'),
    maxEvents: 100,
    overflow: 'drop-oldest',
  })
  try {
    const now = Date.now()
    queue.push([
      makeSignal('press01', 'press01.di01', 'DI-01', 1, now - 200),
      makeSignal('press01', 'press01.di02', 'DI-02', 1, now - 100),
    ])
    const config = buildCollectorConfig(h, { retry: { maxAttempts: 2, baseDelayMs: 10, maxDelayMs: 20 } })
    const collector = new Collector(config, {
      queue,
      transport: new HttpIngestTransport({ url: h.ingestUrl, token: TOKEN }),
    })

    h.faults.storageUnavailable = true
    await collector.flushOnce()
    assert(queue.size() === 2, `存储不可用时队列应保留 2 条，实际 ${queue.size}`)

    h.faults.storageUnavailable = false
    await collector.flushOnce()
    await collector.flushOnce()
    assert(queue.size() === 0, `恢复后队列应清空，实际 ${queue.size}`)
    const first = (await h.repo.counts()).signal_event
    assert(first === 2, `入库 ${first} ≠ 2`)

    // 再次投递同样内容（模拟客户端重试）→ 全部 duplicate，不新增事实
    queue.push([
      makeSignal('press01', 'press01.di01', 'DI-01', 1, now - 200),
      makeSignal('press01', 'press01.di02', 'DI-02', 1, now - 100),
    ])
    await collector.flushOnce()
    assert(queue.size() === 0, '重复投递也应被确认出队')
    assert((await h.repo.counts()).signal_event === first, `重复投递改变了事实数：${first} → ${(await h.repo.counts()).signal_event}`)

    return `503 时保留 2 条 → 恢复后入库 2 条 → 重投被识别为 duplicate（事实数不变）`
  } finally {
    await h.close()
  }
})

/* ================================================================== */
/* F02 队列损坏保护                                                    */
/* ================================================================== */

await scenario('F02-1', '损坏队列文件：隔离告警、不覆盖、不静默清空', async () => {
  const path = freshQueue('f02-corrupt.json')
  const garbage = '{"events": [{"id": "ok-1", "kind": "signal"}, BROKEN'
  writeFileSync(path, garbage, 'utf8')

  const queue = new PersistentEventQueue({ path, maxEvents: 10, overflow: 'drop-oldest' })
  const stats = queue.stats()

  assert(stats.corrupted === true, '未标记 corrupted')
  assert(stats.corruption != null, '缺少 corruption 详情')
  assert(stats.corruption?.quarantinePath != null, '未生成隔离文件')

  const quarantine = stats.corruption!.quarantinePath!
  const preserved = readFileSync(quarantine, 'utf8')
  assert(preserved === garbage, '隔离文件内容与原文件不一致（疑似被覆盖）')

  // 新队列可以继续工作，但不得覆盖隔离文件
  queue.push([makeSignal('press01', 'press01.di01', 'DI-01', 1, Date.now())])
  assert(readFileSync(quarantine, 'utf8') === garbage, '隔离文件被后续写入覆盖')

  return `隔离至 ${quarantine.split('/').pop()}，原始内容完整保留；新队列可继续工作`
})

await scenario('F02-2', '损坏文件可人工打捞并恢复重投', async () => {
  const h = await createHarness()
  const path = freshQueue('f02-salvage.json')
  const now = Date.now()
  const ev = makeSignal('press01', 'press01.di01', 'DI-01', 1, now - 100)
  // 逐行 JSON（部分损坏）形式：第一行合法，第二行损坏
  writeFileSync(path, `${JSON.stringify(ev)}\n{"broken": tru`, 'utf8')

  const queue = new PersistentEventQueue({ path, maxEvents: 10, overflow: 'drop-oldest' })
  assert(queue.stats().corrupted, '应检测到损坏')
  const salvaged = queue.salvage()
  assert(salvaged.events.length === 1, `打捞到 ${salvaged.events.length} 条（应为 1）`)

  queue.restore(salvaged.events)
  assert(queue.stats().corrupted === false, '恢复后应清除告警状态')
  assert(queue.size() === 1, `恢复后队列应含 1 条，实际 ${queue.size()}`)

  const config = buildCollectorConfig(h)
  const collector = new Collector(config, {
    queue,
    transport: new HttpIngestTransport({ url: h.ingestUrl, token: TOKEN }),
  })
  await collector.flushOnce()
  assert((await h.repo.counts()).signal_event === 1, `恢复重投未入库：${(await h.repo.counts()).signal_event}`)

  return `逐行打捞 1 条 → restore → 重投入库成功（source=${salvaged.source?.split('/').pop()}）`
})

await scenario('F02-3', '写盘失败可观测（persistFailures），事件仍在内存中可投递', async () => {
  const h = await createHarness()
  // 父路径不可写（/dev/null 下无法建目录）→ 写盘必然失败
  const unwritable = '/dev/null/p003-1/queue.json'
  const queue = new PersistentEventQueue({ path: unwritable, maxEvents: 10, overflow: 'drop-oldest' })
  const now = Date.now()
  queue.push([makeSignal('press01', 'press01.di01', 'DI-01', 1, now - 100)])
  const stats = queue.stats()
  assert(stats.persistFailures > 0, '写盘失败未被记录')
  assert(stats.lastPersistError != null, '缺少 lastPersistError')
  assert(stats.size === 1, '写盘失败时内存事件丢失')

  const config = buildCollectorConfig(h)
  const collector = new Collector(config, {
    queue,
    transport: new HttpIngestTransport({ url: h.ingestUrl, token: TOKEN }),
  })
  await collector.flushOnce()
  assert((await h.repo.counts()).signal_event === 1, '写盘失败但内存事件应可正常投递')

  return `persistFailures=${stats.persistFailures}（${stats.lastPersistError?.slice(0, 40)}…），内存事件投递成功`
})

/* ================================================================== */
/* F03 状态同步语义                                                    */
/* ================================================================== */

await scenario('F03-1', '启动时 DI 已为高电平：只产生 snapshot 快照，不产生虚假周期', async () => {
  const h = await createHarness()
  const collector = createCollector(h)
  try {
    const sim = h.sims.get('press01')!
    // 采集端启动前 DI-01 已经为高（现场"压头停在下死点"这类场景）
    sim.setDiscreteInput(0, true, { pointId: 'press01.di01', note: '启动前已为高电平' })
    await startSims(h, ['press01'])
    collector.start()
    await waitFor('press01 online', () => collector.deviceHealth('press01')?.phase === 'online', 8000)
    await waitFor('快照入库', async () => (await h.repo.counts()).signal_event >= 2, 8000)
    await collector.flushOnce()

    const signals = (await h.service.listEvents({ equipmentId: 'press01' })).filter((e) => e.kind === 'signal')
    const snapshot = signals.filter((e) => e.kind === 'signal' && e.origin === 'snapshot')
    assert(snapshot.length === 2, `快照事件 ${snapshot.length} ≠ 2`)
    const di01 = snapshot.find((e) => e.kind === 'signal' && e.channel === 'DI-01')
    assert(di01 && di01.kind === 'signal' && di01.level === 1, 'DI-01 电平快照缺失或电平错误')

    const cycles = await h.service.listCycles({ equipmentId: 'press01' })
    assert(cycles.length === 0, `快照不应产生周期，实际 ${cycles.length} 个`)

    const state = await apiGet(h, '/api/v1/equipment/press01/state')
    const data = state.body.data as { points: { channel: string; level: number }[]; activeCycle: unknown }
    const di01State = data.points.find((p) => p.channel === 'DI-01')
    assert(di01State?.level === 1, `状态未保留电平快照：${JSON.stringify(data.points)}`)
    assert(data.activeCycle == null, '不应存在进行中的周期')

    return `快照 ${snapshot.length} 条（DI-01=1）；周期 0；状态保留 level=1 且无 activeCycle`
  } finally {
    await collector.stop()
    await h.close()
  }
})

await scenario('F03-2', '快照后电平回落：仍不产生任何周期（无起点即无周期）', async () => {
  const h = await createHarness()
  const collector = createCollector(h)
  try {
    const sim = h.sims.get('press01')!
    sim.setDiscreteInput(0, true, { pointId: 'press01.di01', note: '启动前高电平' })
    await startSims(h, ['press01'])
    collector.start()
    await waitFor('快照入库', async () => (await h.repo.counts()).signal_event >= 2, 8000)

    sim.setDiscreteInput(0, false, { pointId: 'press01.di01', note: '启动后回落' })
    await waitFor('回落事件入库', async () => (await h.repo.counts()).signal_event >= 3, 8000)
    await collector.flushOnce()

    const signals = (await h.service.listEvents({ equipmentId: 'press01' })).filter((e) => e.kind === 'signal')
    const transition = signals.filter((e) => e.kind === 'signal' && e.origin === 'transition')
    assert(transition.length === 1, `真实变化事件 ${transition.length} ≠ 1`)
    assert(
      (await h.service.listCycles({ equipmentId: 'press01' })).length === 0,
      '快照 + 回落不应生成周期',
    )
    return 'snapshot(1) + transition(1) → 周期 0（无虚假起点）'
  } finally {
    await collector.stop()
    await h.close()
  }
})

await scenario('F03-3', '断线恢复：resync 记为 snapshot/uncertain，不启动新周期', async () => {
  const h = await createHarness()
  const collector = createCollector(h)
  try {
    const sim = h.sims.get('press01')!
    await startSims(h, ['press01'])
    collector.start()
    await waitFor('online', () => collector.deviceHealth('press01')?.phase === 'online', 8000)
    await waitFor('初始快照', async () => (await h.repo.counts()).signal_event >= 2, 8000)

    await sim.stop()
    await waitFor('offline', () => collector.deviceHealth('press01')?.phase === 'offline', 8000)

    // 断线期间 DI-01 变为高电平（真实动作发生在缺口内，无法观测）
    sim.setDiscreteInput(0, true, { pointId: 'press01.di01', note: '缺口期间变化' })
    await sim.start()
    await waitFor('恢复 online', () => collector.deviceHealth('press01')?.phase === 'online', 10000)
    await waitFor(
      'resync 快照入库',
      async () =>
        (await h.service.listEvents({ equipmentId: 'press01' })).some(
          (e) => e.kind === 'signal' && e.origin === 'snapshot' && e.channel === 'DI-01' && e.level === 1,
        ),
      8000,
    )
    await collector.flushOnce()

    const resync = (await h.service.listEvents({ equipmentId: 'press01' })).filter(
      (e) => e.kind === 'signal' && e.origin === 'snapshot' && e.channel === 'DI-01' && e.level === 1,
    )
    assert(resync.length >= 1, '缺少 resync 快照')
    assert(resync.every((e) => e.quality === 'uncertain'), 'resync 快照质量应为 uncertain')
    assert((await h.service.listCycles({ equipmentId: 'press01' })).length === 0, 'resync 不应产生周期')

    return `恢复后 snapshot(DI-01=1, uncertain) 已记录；周期 0`
  } finally {
    await collector.stop()
    await h.close()
  }
})

/* ================================================================== */
/* F04 跨通信缺口的周期                                                */
/* ================================================================== */

await scenario('F04-1', '压力机周期跨越缺口 → incomplete + CYCLE_SPANS_GAP + quality=bad', async () => {
  const h = await createHarness()
  try {
    const t = Date.now()
    const evs = [
      { ...makeSignal('press01', 'press01.di01', 'DI-01', 1, t - 5000) },
      {
        id: 'p31-f04-offline',
        kind: 'comm',
        equipmentId: 'press01',
        status: 'offline',
        detail: '模拟断线',
        ts: t - 4500,
        observedAt: t - 4500,
        quality: 'good',
        source: 'live',
      },
      {
        id: 'p31-f04-online',
        kind: 'comm',
        equipmentId: 'press01',
        status: 'online',
        detail: '模拟恢复',
        ts: t - 3000,
        observedAt: t - 3000,
        quality: 'good',
        source: 'live',
      },
      { ...makeSignal('press01', 'press01.di02', 'DI-02', 1, t - 2500) },
      { ...makeSignal('press01', 'press01.di02', 'DI-02', 0, t - 2000) },
      { ...makeSignal('press01', 'press01.di01', 'DI-01', 0, t - 1500) },
    ] as unknown as EquipmentEvent[]

    const res = await postIngest(h, evs)
    assert(res.status === 200, `摄入失败：${res.status} ${JSON.stringify(res.body)}`)

    const cycles = await h.service.listCycles({ equipmentId: 'press01' })
    assert(cycles.length === 1, `周期数 ${cycles.length} ≠ 1`)
    const cycle = cycles[0]
    assert(cycle.status === 'incomplete', `状态 ${cycle.status} ≠ incomplete`)
    assert(cycle.quality === 'bad', `质量 ${cycle.quality} ≠ bad`)
    assert(/缺口/.test(cycle.statusNote ?? ''), `备注未说明缺口：${cycle.statusNote}`)

    const recomputed = await h.service.recompute(h.configs.find((c) => c.id === 'press01')!, Date.now())
    const anomalies = recomputed.runtime.anomalies
    const gapAnomaly = anomalies.find((a) => a.code === 'CYCLE_SPANS_GAP')
    assert(gapAnomaly, `缺少 CYCLE_SPANS_GAP 异常：${anomalies.map((a) => a.code).join(',')}`)

    return `周期 ${cycle.status}/${cycle.quality}；异常 ${gapAnomaly?.code}`
  } finally {
    await h.close()
  }
})

await scenario('F04-2', '对焊机焊弧跨越缺口 → 不作为正常焊接记录', async () => {
  const h = await createHarness()
  try {
    const t = Date.now()
    const evs = [
      { ...makeSignal('welder01', 'welder01.di01', 'DI-01', 1, t - 4000) },
      {
        id: 'p31-f04w-offline',
        kind: 'comm',
        equipmentId: 'welder01',
        status: 'offline',
        detail: '模拟断线',
        ts: t - 3500,
        observedAt: t - 3500,
        quality: 'good',
        source: 'live',
      },
      {
        id: 'p31-f04w-online',
        kind: 'comm',
        equipmentId: 'welder01',
        status: 'online',
        detail: '模拟恢复',
        ts: t - 1000,
        observedAt: t - 1000,
        quality: 'good',
        source: 'live',
      },
      { ...makeSignal('welder01', 'welder01.di01', 'DI-01', 0, t - 500) },
    ] as unknown as EquipmentEvent[]

    const res = await postIngest(h, evs)
    assert(res.status === 200, `摄入失败：${res.status}`)
    const cycles = await h.service.listCycles({ equipmentId: 'welder01' })
    assert(cycles.length === 1, `焊接记录数 ${cycles.length} ≠ 1`)
    const cycle = cycles[0]
    assert(cycle.status === 'incomplete', `状态 ${cycle.status} ≠ incomplete`)
    assert(cycle.quality === 'bad', `质量 ${cycle.quality} ≠ bad`)
    assert(/缺口/.test(cycle.statusNote ?? ''), `备注未说明缺口：${cycle.statusNote}`)
    return `焊接记录 ${cycle.metric.valueMs}ms → ${cycle.status}/${cycle.quality}`
  } finally {
    await h.close()
  }
})

await scenario('F04-3', '无缺口的正常周期不受影响（回归对照）', async () => {
  const h = await createHarness()
  try {
    const t = Date.now()
    const evs = [
      { ...makeSignal('press01', 'press01.di01', 'DI-01', 1, t - 4000) },
      { ...makeSignal('press01', 'press01.di02', 'DI-02', 1, t - 3000) },
      { ...makeSignal('press01', 'press01.di02', 'DI-02', 0, t - 2500) },
      { ...makeSignal('press01', 'press01.di01', 'DI-01', 0, t - 2000) },
    ] as unknown as EquipmentEvent[]
    await postIngest(h, evs)
    const cycles = await h.service.listCycles({ equipmentId: 'press01' })
    assert(cycles.length === 1, `周期数 ${cycles.length}`)
    assert(cycles[0].status === 'ok', `状态 ${cycles[0].status} ≠ ok`)
    assert(cycles[0].quality === 'good', `质量 ${cycles[0].quality} ≠ good`)
    return `正常周期 ${Math.round(cycles[0].metric.valueMs)}ms → ok/good`
  } finally {
    await h.close()
  }
})

/* ================================================================== */
/* F05 SSE 补齐与订阅一致性                                            */
/* ================================================================== */

await scenario('F05-1', '补齐期间并发写入：不遗漏已持久化事件', async () => {
  const h = await createHarness({ heartbeatMs: 5000 })
  try {
    // 建立游标（连接前已持久化 1 条），随后在"补齐期间"并发写入，检验窗口是否遗漏
    const t = Date.now()
    const anchor = makeSignal('press01', 'press01.di01', 'DI-01', 1, t - 6000)
    await postIngest(h, [anchor])
    const cursor = Buffer.from(`${anchor.ts}|${anchor.id}`, 'utf8').toString('base64url')

    const ssePromise = await openSse(`http://127.0.0.1:${h.apiPort}/api/v1/stream`, { lastEventId: cursor })
    const concurrent: string[] = []
    const writer = await (async () => {
      for (let i = 0; i < 10; i++) {
        const ev = makeSignal('press01', 'press01.di01', 'DI-01', (i % 2) as 0 | 1, t - 2000 + i * 50)
        await postIngest(h, [ev])
        concurrent.push(ev.id)
        await sleep(15)
      }
    })()

    const sse = await ssePromise
    await writer
    await sse.waitFor(concurrent.length, 8000)

    const delivered = new Set(sse.frames.map((f) => f.data.eventId))
    const missing = concurrent.filter((id) => !delivered.has(id))
    const duplicateCount = sse.frames.length - delivered.size
    sse.close()
    assert(missing.length === 0, `遗漏 ${missing.length} 条并发事件：${missing.slice(0, 3).join(',')}`)
    assert(duplicateCount === 0, `服务端推送了 ${duplicateCount} 条重复事件（应按 eventId 去重）`)
    return `游标补齐 + 并发写入 ${concurrent.length} 条全部送达，无重复推送`
  } finally {
    await h.close()
  }
})

await scenario('F05-2', '同一时间戳事件 + 游标边界：不因严格大于比较而遗漏', async () => {
  const h = await createHarness({ heartbeatMs: 5000 })
  try {
    const ts = Date.now() - 1000
    const batch = [
      makeSignal('press01', 'press01.di01', 'DI-01', 1, ts),
      makeSignal('press01', 'press01.di02', 'DI-02', 1, ts),
      makeSignal('press02', 'press02.di01', 'DI-01', 1, ts),
    ]
    await postIngest(h, batch)

    // 取排序后的第二事件作为游标（同一毫秒，靠 eventId 区分）
    const sorted = [...batch].sort((a, b) => (a.id < b.id ? -1 : 1))
    const cursor = Buffer.from(`${ts}|${sorted[1].id}`, 'utf8').toString('base64url')

    const sse = await openSse(`http://127.0.0.1:${h.apiPort}/api/v1/stream`, { lastEventId: cursor })
    await sse.waitFor(1, 4000)
    const delivered = sse.frames.map((f) => f.data.eventId)
    sse.close()

    assert(!delivered.includes(sorted[1].id), '游标本身应被跳过')
    assert(delivered.includes(sorted[2].id), '同时间戳的后续事件被遗漏（游标边界错误）')
    return `同 ts 三事件：游标=${sorted[1].id.slice(-12)}，补发 ${delivered.length} 条且包含 ${sorted[2].id.slice(-12)}`
  } finally {
    await h.close()
  }
})

await scenario('F05-3', '断线重连多次：可重复推送但不得静默遗漏', async () => {
  const h = await createHarness({ heartbeatMs: 5000 })
  try {
    const t = Date.now()
    const sent: string[] = []
    for (let i = 0; i < 6; i++) {
      const ev = makeSignal('welder01', 'welder01.di01', 'DI-01', (i % 2) as 0 | 1, t - 3000 + i * 100)
      await postIngest(h, [ev])
      sent.push(ev.id)
    }

    const sse1 = await openSse(`http://127.0.0.1:${h.apiPort}/api/v1/stream`)
    await sse1.waitFor(0, 300)
    sse1.close()

    // 以第 3 条的游标重连，应补齐后 3 条
    const cursor = Buffer.from(`${t - 3000 + 2 * 100}|${sent[2]}`, 'utf8').toString('base64url')
    const sse2 = await openSse(`http://127.0.0.1:${h.apiPort}/api/v1/stream`, { lastEventId: cursor })
    await sse2.waitFor(3, 5000)
    const ids2 = sse2.frames.map((f) => f.data.eventId)
    sse2.close()

    assert(ids2.includes(sent[3]) && ids2.includes(sent[4]) && ids2.includes(sent[5]), '重连未补齐后续事件')

    // 再重连一次（同一游标）：允许重复推送，但事件 id 集合必须一致（幂等可去重）
    const sse3 = await openSse(`http://127.0.0.1:${h.apiPort}/api/v1/stream`, { lastEventId: cursor })
    await sse3.waitFor(3, 5000)
    const ids3 = sse3.frames.map((f) => f.data.eventId)
    sse3.close()
    assert(
      JSON.stringify([...new Set(ids2)].sort()) === JSON.stringify([...new Set(ids3)].sort()),
      '两次重连补齐的事件集合不一致',
    )

    return `重连补齐 ${ids2.length} 条，二次重连集合一致（客户端可按 id 去重）`
  } finally {
    await h.close()
  }
})

/* ================================================================== */
/* 汇总                                                               */
/* ================================================================== */

const passed = results.filter((r) => r.ok).length
const failed = results.filter((r) => !r.ok)
const md = [
  '# P003.1 审查修复验证记录（F01–F05）',
  '',
  `- 执行时间：${new Date().toISOString()}`,
  `- 结果：**${passed}/${results.length} 项通过**`,
  '- 复现命令：`npm run verify:p003.1`',
  '',
  '| ID | 用例 | 结果 | 证据 |',
  '| --- | --- | --- | --- |',
  ...results.map((r) => `| ${r.id} | ${r.name} | ${r.ok ? '通过' : '**失败**'} | ${(r.detail || '').replace(/\|/g, '/')} |`),
  '',
].join('\n')

writeFileSync(resolve(process.cwd(), 'docs/p003-1-verification.md'), md, 'utf8')
console.log(`\n===== P003.1 验证 ${passed}/${results.length} 通过，${failed.length} 失败 =====`)
if (failed.length) console.log(failed.map((f) => `- ${f.id} ${f.name} :: ${f.detail}`).join('\n'))
process.exit(failed.length ? 1 : 0)
