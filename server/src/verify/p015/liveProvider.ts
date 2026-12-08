#!/usr/bin/env tsx
/**
 * P015 专项：Live Provider（正式 live 模式，不涉及 Mock/Demo）
 *
 * L1 重复 SSE 事件（同 eventId）只处理一次
 * L2 stop() 之后不再处理新事件、不再更新状态
 * L3 断线重连后补齐事件：历史 eventId 不重复消费，新 eventId 正常追加
 *
 * 做法：用真实 LiveEquipmentProvider + 打桩 globalThis.fetch，喂入受控 SSE 帧。
 */
import { LiveEquipmentProvider } from '../../../../src/providers/LiveEquipmentProvider'

const rows: { id: string; ok: boolean; detail: string }[] = []
const check = (id: string, ok: boolean, detail: string) => {
  rows.push({ id, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${id} | ${detail}`.slice(0, 320))
}
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms))
/** 可控条件等待（不使用固定 sleep 作为判据） */
async function waitFor(predicate: () => boolean, label: string, timeoutMs = 5_000): Promise<void> {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return
    await tick(10)
  }
  throw new Error(`等待超时：${label}`)
}

const dto = (eventId: string, ts: number) => ({
  eventId,
  equipmentId: 'press01',
  pointId: 'DI-01',
  channel: 'DI-01',
  value: 1,
  quality: 'good',
  ts,
  observedAt: ts,
  eventType: 'signal-change',
  dedupeKey: `dk-${eventId}`,
})

/** 受控 SSE 响应体：逐帧输出，可在测试中途追加帧或关闭 */
function makeStream() {
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c
    },
  })
  return {
    body,
    frame(payload: object) {
      try {
        controller?.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`))
      } catch {
        /* 流已关闭 */
      }
    },
    close() {
      try {
        controller?.close()
      } catch {
        /* 已关闭 */
      }
    },
  }
}

const streams: ReturnType<typeof makeStream>[] = []
const equipmentList = [
  {
    equipmentId: 'press01',
    id: 'press01',
    name: 'press01',
    kind: 'press',
    code: 'P1',
    line: 'L1',
    ruleVersion: 'v1',
    points: [
      {
        pointId: 'DI-01', channel: 'DI-01', name: 'run', sensorName: 'run',
        registerType: 'coil', address: 1, activeLevel: 1, triggerEdge: 'any', role: 'RUN', verified: false,
      },
    ],
    modbus: { host: '127.0.0.1', port: 502, unitId: 1, pollIntervalMs: 1000, timeoutMs: 500 },
    rule: { version: 'v1' },
  },
]
const originalFetch = globalThis.fetch
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
  if (url.includes('/api/v1/stream')) {
    const stream = makeStream()
    streams.push(stream)
    return new Response(stream.body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  if (url.includes('/state')) {
    return new Response(
      JSON.stringify({
        data: {
          equipmentId: 'press01', commStatus: 'online', phase: 'idle', phaseLabel: '待机', phaseSince: null,
          phaseInferred: false, points: [], quality: 'good', qualityReason: null, stale: false, ageMs: 0,
        },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  }
  if (url.includes('/cycles')) {
    return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  if (url.includes('/api/v1/health')) {
    return new Response(JSON.stringify({ data: { counts: { signal_event: 0 } } }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  if (url.includes('/api/v1/equipment')) {
    return new Response(JSON.stringify({ data: equipmentList }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  if (url.includes('/api/v1/events')) {
    return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  if (url.includes('/api/v1/equipment/state') || url.includes('/api/v1/cycles') || url.includes('/api/v1/health')) {
    return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  void init
  return new Response(JSON.stringify({ data: null }), { status: 200, headers: { 'content-type': 'application/json' } })
}) as typeof fetch

const provider = new LiveEquipmentProvider({ baseUrl: 'http://127.0.0.1:9' })
const eventIds = (): string[] => provider.getSnapshot().events.map((e: { id: string }) => e.id)

try {
  provider.start()
  // 明确条件：bootstrap 已装配设备 + SSE 通道已建立
  await waitFor(() => provider.getSnapshot().equipment.length > 0 && streams.length > 0, 'bootstrap 完成 + SSE 建流')
  const stream1 = streams[streams.length - 1]
  if (!stream1) throw new Error('未建立 SSE 流')

  // L1：同一 eventId 连发 3 次 → 只出现 1 次
  stream1.frame(dto('ev-1', 1_000))
  stream1.frame(dto('ev-1', 1_000))
  stream1.frame(dto('ev-1', 1_000))
  stream1.frame(dto('ev-2', 2_000))
  try {
    await waitFor(() => eventIds().includes('ev-2'), 'ev-1/ev-2 进入缓冲', 2_000)
  } catch {
    console.log('[diag] state=', JSON.stringify(provider.getState()), 'streams=', streams.length,
      'events=', eventIds().length, 'sseConnected=', provider.sseConnected)
    throw new Error('ev 未进入缓冲')
  }
  const afterDup = eventIds()
  check(
    'L1',
    afterDup.filter((id) => id === 'ev-1').length === 1 && afterDup.includes('ev-2'),
    `重复帧 3 次 → ev-1 出现 ${afterDup.filter((id) => id === 'ev-1').length} 次；ev-2 已追加；共 ${afterDup.length} 条`,
  )

  // L3：断线重连（关闭流 + 触发错误）→ 重放历史 ev-1/ev-2 + 新 ev-3 只追加一次
  stream1.close()
  if (streams.length < 2) {
    await waitFor(() => streams.length >= 2, '断线重连建立新流', 8_000)
  }
  const stream2 = streams[streams.length - 1]
  if (stream2 && stream2 !== stream1) {
    stream2.frame(dto('ev-1', 1_000)) // 重放历史
    stream2.frame(dto('ev-2', 2_000))
    stream2.frame(dto('ev-3', 3_000)) // 新事件
    await waitFor(() => eventIds().includes('ev-3'), '重连后新事件进入缓冲')
    const afterReconnect = eventIds()
    check(
      'L3',
      afterReconnect.filter((id) => id === 'ev-1').length === 1 &&
        afterReconnect.filter((id) => id === 'ev-2').length === 1 &&
        afterReconnect.includes('ev-3'),
      `重连后 ev-1=${afterReconnect.filter((id) => id === 'ev-1').length} 次、ev-2=${afterReconnect.filter((id) => id === 'ev-2').length} 次、ev-3=${afterReconnect.includes('ev-3') ? '已追加' : '缺失'}（共 ${afterReconnect.length} 条）`,
    )
  } else {
    check('L3', false, `未观察到重连（流数=${streams.length}）`)
  }

  // L2：stop() 后新帧不再处理、状态不再更新
  const beforeStop = eventIds().length
  if (beforeStop === 0) throw new Error('stop 前缓冲为空：L2 不能建立在空数据上')
  const revisionBefore = provider.getSnapshot().revision
  provider.stop()
  const streamLast = streams[streams.length - 1]
  streamLast?.frame(dto('ev-after-stop', 4_000))
  await tick(120)
  const afterStop = eventIds()
  const revisionAfter = provider.getSnapshot().revision
  check(
    'L2',
    afterStop.length === beforeStop && !afterStop.includes('ev-after-stop') && revisionAfter === revisionBefore,
    `stop 前 ${beforeStop} 条 → stop 后 ${afterStop.length} 条；新事件被忽略=${!afterStop.includes('ev-after-stop')}；revision 不变=${revisionAfter === revisionBefore}`,
  )
} catch (error) {
  check('L0', false, String(error).slice(0, 240))
} finally {
  provider.stop()
  globalThis.fetch = originalFetch
}

const failed = rows.filter((r) => !r.ok)
console.log(`\n=== P015 Live Provider ${rows.length - failed.length}/${rows.length} PASS ===`)
process.exit(failed.length === 0 ? 0 : 1)
