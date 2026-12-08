#!/usr/bin/env tsx
/**
 * P015 专项：Live Provider（正式 live 模式；不涉及 Mock/Demo）
 *
 * L1 重复 SSE 事件只处理一次（且 bootstrap 的 HTTP 全量同步不覆盖已收到的 SSE 事件）
 * L2 stop() 之后迟到的 HTTP 响应与旧连接回调都不再改状态/通知
 * L3 断线重连：历史 eventId 不重复消费，新 eventId 正常追加
 *
 * 帧由 stub 在**创建响应时**一次性写入，避免"先建流后 enqueue"的时序依赖。
 */
import { LiveEquipmentProvider } from '../../../../src/providers/LiveEquipmentProvider'

const rows: { id: string; ok: boolean; detail: string }[] = []
const check = (id: string, ok: boolean, detail: string) => {
  rows.push({ id, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${id} | ${detail}`.slice(0, 360))
}
const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms))
async function waitFor(predicate: () => boolean, label: string, timeoutMs = 4_000): Promise<void> {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return
    await tick(10)
  }
  throw new Error(`等待超时：${label}`)
}

/** 正式 SignalEventDto 形状 */
const dto = (eventId: string, ts: number) => ({
  eventId,
  equipmentId: 'press01',
  pointId: 'DI-01',
  channel: 'DI-01',
  level: 1,
  edge: 'rising',
  quality: 'good',
  observedAt: { epochMs: ts },
  receivedAt: { epochMs: ts + 1 },
  eventType: 'signal-change',
  dedupeKey: `dk-${eventId}`,
})

const equipmentList = [
  {
    equipmentId: 'press01', kind: 'press', code: 'P1', name: 'press01', line: 'L1', ruleVersion: 'v1',
    modbus: { host: '127.0.0.1', port: 502, unitId: 1, pollIntervalMs: 1000, timeoutMs: 500 },
    points: [
      { pointId: 'DI-01', channel: 'DI-01', name: 'run', sensorName: 'run', registerType: 'coil', address: 1, activeLevel: 1, triggerEdge: 'any', role: 'cycle-start', verified: false, simulated: true },
    ],
  },
]

/** 每次请求 SSE 时，用一段**预设帧序列**构造完整响应体 */
let streamScripts: { eventId: string; ts: number }[][] = []
let streamCalls = 0
interface OpenStream {
  body: ReadableStream<Uint8Array>
  /** 模拟连接异常终止（不发 stop()，让 Provider 走自动重连） */
  terminate: () => void
  terminated: boolean
}
const openStreams: OpenStream[] = []
const sseBody = (frames: { eventId: string; ts: number }[]): ReadableStream<Uint8Array> => {
  const encoder = new TextEncoder()
  const payload = frames.map((f) => `data: ${JSON.stringify(dto(f.eventId, f.ts))}\n\n`).join('')
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null
  const handle: OpenStream = {
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controllerRef = controller
        controller.enqueue(encoder.encode(payload))
      },
    }),
    terminate: () => {
      if (handle.terminated) return
      handle.terminated = true
      try {
        controllerRef?.error(new Error('SSE 连接异常终止（模拟）'))
      } catch {
        /* 已关闭 */
      }
    },
    terminated: false,
  }
  openStreams.push(handle)
  return handle.body
}

/** L2：事件列表响应可被门闩挂起（在飞的请求），用于验证 stop() 后迟到响应不写入 */
let eventsGate: { promise: Promise<void>; release: () => void } | null = null
let eventsInFlight = 0

const originalFetch = globalThis.fetch
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = String(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  if (url.includes('/api/v1/stream')) {
    const frames = streamScripts[streamCalls] ?? []
    streamCalls += 1
    return new Response(sseBody(frames), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  if (url.includes('/state')) {
    return json({ data: { equipmentId: 'press01', commStatus: 'online', phase: 'idle', phaseLabel: '待机', phaseSince: null, phaseInferred: false, points: [], quality: 'good', qualityReason: null, stale: false, ageMs: 0 } })
  }
  if (url.includes('/cycles')) return json({ data: [] })
  if (url.includes('/health')) return json({ data: { counts: { signal_event: 0 } } })
  if (url.includes('/api/v1/events')) {
    eventsInFlight += 1
    try {
      if (eventsGate) await eventsGate.promise
    } finally {
      eventsInFlight -= 1
    }
    return json({ data: [] })
  }
  if (url.includes('/api/v1/equipment')) {
    return json({ data: equipmentList })
  }
  return json({ data: null })
}) as typeof fetch

const provider = new LiveEquipmentProvider({ baseUrl: 'http://127.0.0.1:9' })
const ids = (): string[] => provider.getSnapshot().events.map((e: { id: string }) => e.id)

try {
  // ---------- L1：重复帧只处理一次；bootstrap 同步不覆盖 SSE 事件 ----------
  streamScripts = [[{ eventId: 'ev-1', ts: 1_000 }, { eventId: 'ev-1', ts: 1_000 }, { eventId: 'ev-1', ts: 1_000 }, { eventId: 'ev-2', ts: 2_000 }]]
  provider.start()
  await waitFor(() => ids().includes('ev-2') && provider.getSnapshot().equipment.length > 0, 'bootstrap 完成且 SSE 事件进入缓冲')
  const afterDup = ids()
  check(
    'L1',
    afterDup.filter((id) => id === 'ev-1').length === 1 && afterDup.filter((id) => id === 'ev-2').length === 1,
    `重复帧 3 次 → ev-1=${afterDup.filter((id) => id === 'ev-1').length} 次；ev-2=${afterDup.filter((id) => id === 'ev-2').length} 次；缓冲共 ${afterDup.length} 条`,
  )

  // ---------- L3：连接异常终止 → Provider 自动重连（不调用 stop()/start()）----------
  streamScripts = [
    [],
    [{ eventId: 'ev-1', ts: 1_000 }, { eventId: 'ev-2', ts: 2_000 }, { eventId: 'ev-3', ts: 3_000 }],
  ]
  const streamsBefore = openStreams.length
  const idsBefore = ids().length
  const liveStream = openStreams[openStreams.length - 1]
  liveStream.terminate() // 只终止连接，不碰 provider 生命周期
  await waitFor(() => openStreams.length === streamsBefore + 1, '自动重连建立新连接', 12_000)
  await waitFor(() => ids().includes('ev-3'), '重连后新事件进入缓冲', 8_000)
  // 稍等一拍确认没有第三条并发连接（重连只建一条）
  await tick(120)
  const afterReconnect = ids()
  check(
    'L3',
    idsBefore >= 2 &&
      openStreams.length === streamsBefore + 1 &&
      afterReconnect.filter((id) => id === 'ev-1').length === 1 &&
      afterReconnect.filter((id) => id === 'ev-2').length === 1 &&
      afterReconnect.filter((id) => id === 'ev-3').length === 1,
    `重连前 ${idsBefore} 条/连接 ${streamsBefore} 条 → 重连后 ev-1=${afterReconnect.filter((id) => id === 'ev-1').length}、` +
      `ev-2=${afterReconnect.filter((id) => id === 'ev-2').length}、ev-3=${afterReconnect.filter((id) => id === 'ev-3').length}，` +
      `活动连接数=${openStreams.length}（期望 ${streamsBefore + 1}，无并发重复连接）`,
  )

  // ---------- L2：stop() 后迟到的 HTTP 响应与旧回调不得改状态 ----------
  provider.stop()
  eventsGate = (() => {
    let release!: () => void
    const promise = new Promise<void>((resolve) => {
      release = resolve
    })
    return { promise, release }
  })()
  eventsInFlight = 0
  provider.start()
  await waitFor(() => eventsInFlight > 0, '事件列表请求已发出（在飞）')
  provider.stop() // 请求在飞时停止
  // 以"stop 之后"的状态为基线：之后任何变化都必须是 0
  const revisionBefore = provider.getSnapshot().revision
  const eventsBefore = ids().length
  const statusBefore = provider.getState().status
  eventsGate.release() // 迟到响应此刻返回
  await waitFor(() => eventsInFlight === 0, '迟到响应已返回')
  await tick(60)
  const revisionAfter = provider.getSnapshot().revision
  const eventsAfter = ids().length
  const statusAfter = provider.getState().status
  check(
    'L2',
    eventsBefore >= 1 && eventsAfter === eventsBefore && revisionAfter === revisionBefore && statusAfter === statusBefore,
    `stop 时事件 ${eventsBefore} 条、status=${statusBefore}、revision=${revisionBefore} → 迟到响返回后 事件 ${eventsAfter} 条、status=${statusAfter}、revision=${revisionAfter}`,
  )
} catch (error) {
  check('L0', false, String(error).slice(0, 300))
} finally {
  eventsGate?.release()
  provider.stop()
  globalThis.fetch = originalFetch
}

const failed = rows.filter((r) => !r.ok)
console.log(`\n=== P015 Live Provider ${rows.length - failed.length}/${rows.length} PASS ===`)
process.exit(failed.length === 0 ? 0 : 1)
