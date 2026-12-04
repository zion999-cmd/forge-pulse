/**
 * P011 W3 · 正式后端 API 客户端（Dashboard 唯一正式数据入口）
 *
 * 纪律：
 *  - 只做 HTTP 适配与类型映射，**不自造业务算法**（OEE/产量/周期全部来自后端）；
 *  - 每个调用都保留 HTTP 状态、业务错误码与原因，供页面展示"真实错误/离线"；
 *  - 超时（默认 8s）与网络中断返回 `ok:false`，调用方不得用 Mock 数据兜底。
 */

let API_BASE =
  (import.meta as unknown as { env?: Record<string, string | undefined> }).env?.VITE_API_BASE ?? 'http://127.0.0.1:8090'

/** 运行时改写 API 基址（仅用于验证/嵌入场景；浏览器产品运行使用 VITE_API_BASE） */
export function setApiBase(base: string): void {
  API_BASE = base.replace(/\/+$/, '')
}

export const getApiBase = (): string => API_BASE

export interface ApiResult<T> {
  ok: boolean
  status: number
  data: T | null
  error: { message: string; businessCode?: string; codes?: readonly string[]; reasons?: readonly string[] } | null
  /** 网络层失败（离线/超时/DNS）——与 HTTP 4xx/5xx 区分 */
  network: boolean
}

interface CallOptions {
  token?: string
  method?: 'GET' | 'POST'
  body?: unknown
  timeoutMs?: number
  signal?: AbortSignal
}

export async function apiCall<T>(path: string, options: CallOptions = {}): Promise<ApiResult<T>> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 8_000)
  const onAbort = () => controller.abort()
  options.signal?.addEventListener('abort', onAbort)
  try {
    const headers: Record<string, string> = {}
    if (options.token) headers.authorization = `Bearer ${options.token}`
    if (options.body !== undefined) headers['content-type'] = 'application/json'
    const response = await fetch(`${API_BASE}${path}`, {
      method: options.method ?? 'GET',
      headers,
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      signal: controller.signal,
    })
    const text = await response.text()
    let parsed: unknown = null
    try {
      parsed = text.length === 0 ? null : JSON.parse(text)
    } catch {
      parsed = null
    }
    const envelope = parsed as { data?: unknown; error?: { message?: string; details?: { businessCode?: string; codes?: string[]; reasons?: string[] } } } | null
    if (response.ok) {
      return { ok: true, status: response.status, data: (envelope?.data ?? null) as T, error: null, network: false }
    }
    return {
      ok: false,
      status: response.status,
      data: (envelope?.data ?? null) as T,
      error: {
        message: envelope?.error?.message ?? `HTTP ${response.status}`,
        ...(envelope?.error?.details?.businessCode ? { businessCode: envelope.error.details.businessCode } : {}),
        ...(envelope?.error?.details?.codes ? { codes: envelope.error.details.codes } : {}),
        ...(envelope?.error?.details?.reasons ? { reasons: envelope.error.details.reasons } : {}),
      },
      network: false,
    }
  } catch (err) {
    return {
      ok: false,
      status: 0,
      data: null,
      error: { message: `无法连接正式后端：${err instanceof Error ? err.message : String(err)}` },
      network: true,
    }
  } finally {
    clearTimeout(timeout)
    options.signal?.removeEventListener('abort', onAbort)
  }
}

/* ---------------- 契约类型（与后端 DTO 对齐，按需裁剪） ---------------- */

export interface HealthDto {
  equipment: { equipmentId: string; commStatus: string; phase: string; quality: string; lastEventAt?: { epochMs: number } | null }[]
  counts: Record<string, number>
}

export interface EquipmentDto {
  equipmentId: string
  kind: string
  code: string
  name: string
  line: string
  ruleVersion: string
  modbus: { host: string; port: number; unitId: number; pollIntervalMs: number; timeoutMs: number }
  points: {
    pointId: string
    channel: string
    name: string
    sensorName: string
    registerType: string
    address: number
    activeLevel: number
    triggerEdge: string
    role: string
    verified: boolean
    simulated: boolean
  }[]
}

export interface StateDto {
  equipmentId: string
  commStatus: string
  phase: string
  phaseLabel: string
  phaseSince: { epochMs: number } | null
  phaseInferred: boolean
  points: { pointId: string; channel: string; name: string; level: number; active: boolean; quality: string }[]
  quality: string
  qualityReason: string | null
  lastCommAt: { epochMs: number } | null
  evaluatedAt: { epochMs: number }
}

export interface CycleDto {
  cycleKey: string
  equipmentId: string
  kind: string
  metric: { key: string; label: string; valueMs: number; unit: string; definitionVersion: string }
  startedAt: { epochMs: number }
  endedAt: { epochMs: number }
  totalMs: number
  segments: { key: string; label: string; startAt: { epochMs: number }; endAt: { epochMs: number }; durationMs: number }[]
  status: string
  quality: string
  ruleVersion: string
  evidenceEventIds: string[]
}

export interface PhaseDto {
  phaseId: string
  equipmentId: string
  phase: string
  enteredAt: { epochMs: number }
  exitedAt: { epochMs: number } | null
  durationMs: number | null
  inferred: boolean
  quality: string
  ruleVersion: string
}

export interface SignalEventDto {
  eventId: string
  equipmentId: string
  pointId: string
  channel: string
  level: 0 | 1
  edge: 'rising' | 'falling'
  observedAt: { epochMs: number }
  receivedAt: { epochMs: number }
  quality: string
  collectorId: string | null
}

export interface ConfigRuntimeDto {
  source: string
  configVersionId: string | null
  version: string | null
  contentDigest: string | null
  approval: string
  dataSource: { mode: string; fieldVerified: boolean; basis: string } | null
  effectiveFromMs: number | null
  effectiveToMs: number | null
  appliedAtMs: number | null
  pendingEffectiveAtMs: number | null
  pendingPlan: { configVersionId: string; version: string; effectiveFromMs: number } | null
  failure: { code: string; atMs: number; detail: string | null } | null
  equipmentIds: string[]
  collector: { status: string; artifactPath?: string | null; artifactDigest?: string | null; reloadCommand?: string | null; message?: string }
  ruleVersions: { equipmentId: string; ruleVersion: string }[]
}

export interface OeeMetricDto {
  key: string
  label: string
  value: number | null
  unit: string
  readiness: 'READY' | 'ESTIMATED' | 'INSUFFICIENT_DATA' | 'UNAVAILABLE' | string
  reasonCodes: string[]
  reasons: string[]
  missingInputs?: string[]
  definitionVersion?: string
}

export interface OeeEvaluationDto {
  status?: string
  equipmentId?: string
  evaluationId?: string
  window?: { fromMs: number; toMs: number }
  evaluationAt?: number
  metrics?: Record<string, OeeMetricDto> | OeeMetricDto[]
  diagnostics?: unknown
  basis?: unknown
  evaluatedFacts?: Record<string, number>
  identity?: unknown
  snapshotDigest?: string
  persisted?: boolean
  history?: { evaluationId: string; evaluationAt: number; metrics: Record<string, OeeMetricDto> }[]
}

export interface BusinessFactDto {
  factId: string
  rootFactId: string
  revision: number
  kind: string
  status: string
  /** 录入主体（服务端认证主体；旧字段名 subject 已废弃） */
  recordedBy: string
  /** 确认主体（未确认时为 null）——职责分离由服务端判定 */
  confirmedBy: string | null
  /** 录入/确认时刻（毫秒） */
  recordedAt: number
  confirmedAt: number | null
  /** 事实来源（MANUAL/PLC/SENSOR/MES/QMS/...）与来源引用 */
  source: string
  sourceRef: string
  /** 录入/修订理由 */
  reason: string | null
  effectiveFrom: number
  effectiveTo: number | null
  contentDigest: string
  supersededByRevision: number | null
  payload: Record<string, unknown>
  idempotentReplay?: boolean
}

/** 生产候选（只读，来自 P009 持久化派生；界面不得自行计数） */
export interface CycleCandidateDto {
  derivedKey: string
  revision: number
  startAtMs: number
  endAtMs: number
  lifecycleStatus: string
  evaluationStatus: string
  countCandidate: number | null
  contentDigest: string
  definitionId: string | null
}

/** 已批准的计数映射（只读；确认请求只能用它的引用） */
export interface CountMappingDto {
  mappingId: string
  version: string
  quantityPerCandidate: number
  unit: string
  countSlotId: string
  approvedBy: string | null
  approvedAtMs: number | null
  approvalRef: string
  contentDigest: string
}

/* ---------------- 具体调用 ---------------- */

export const getHealth = () => apiCall<HealthDto>('/api/v1/health')
export const getEquipmentList = () => apiCall<EquipmentDto[]>('/api/v1/equipment')
export const getEquipmentState = (equipmentId: string, at: number) =>
  apiCall<StateDto>(`/api/v1/equipment/${encodeURIComponent(equipmentId)}/state?at=${at}`)
export const getCycles = (params: { equipmentId?: string; from?: number; to?: number; limit?: number } = {}) => {
  const search = new URLSearchParams()
  if (params.equipmentId) search.set('equipmentId', params.equipmentId)
  if (params.from !== undefined) search.set('from', String(params.from))
  if (params.to !== undefined) search.set('to', String(params.to))
  search.set('limit', String(params.limit ?? 200))
  return apiCall<CycleDto[]>(`/api/v1/cycles?${search.toString()}`)
}
export const getPhases = (params: { equipmentId?: string; limit?: number } = {}) => {
  const search = new URLSearchParams()
  if (params.equipmentId) search.set('equipmentId', params.equipmentId)
  search.set('limit', String(params.limit ?? 200))
  return apiCall<PhaseDto[]>(`/api/v1/phases?${search.toString()}`)
}
export const getEvents = (params: { equipmentId?: string; from?: number; to?: number; limit?: number } = {}) => {
  const search = new URLSearchParams()
  if (params.equipmentId) search.set('equipmentId', params.equipmentId)
  if (params.from !== undefined) search.set('from', String(params.from))
  if (params.to !== undefined) search.set('to', String(params.to))
  search.set('limit', String(params.limit ?? 500))
  return apiCall<SignalEventDto[]>(`/api/v1/events?${search.toString()}`)
}
export const getDeliveryDiagnostics = () => apiCall<Record<string, unknown>>('/api/v1/diagnostics/delivery')
export const getConfigRuntime = (token: string) => apiCall<{ runtime: ConfigRuntimeDto }>('/api/v1/config/runtime', { token })
export const getCapabilities = () => apiCall<{ capabilities: unknown[] }>('/api/v1/business/capabilities')
export const getOperationsSummary = (equipmentId: string, params: { fromMs: number; toMs: number; at: number }) => {
  const search = new URLSearchParams({ fromMs: String(params.fromMs), toMs: String(params.toMs), at: String(params.at) })
  return apiCall<Record<string, unknown>>(
    `/api/v1/business/equipment/${encodeURIComponent(equipmentId)}/operations?${search.toString()}`,
  )
}
export const getFacts = (equipmentId: string, params: { fromMs: number; toMs: number; at: number }, token: string) => {
  const search = new URLSearchParams({ from: String(params.fromMs), to: String(params.toMs), at: String(params.at) })
  return apiCall<{ facts: BusinessFactDto[] }>(
    `/api/v1/business/equipment/${encodeURIComponent(equipmentId)}/facts?${search.toString()}`,
    { token },
  )
}
export const submitFact = (body: Record<string, unknown>, token: string) =>
  apiCall<BusinessFactDto>('/api/v1/business/facts', { method: 'POST', token, body })
export const reviseFact = (factId: string, body: Record<string, unknown>, token: string) =>
  apiCall<BusinessFactDto>(`/api/v1/business/facts/${encodeURIComponent(factId)}/revise`, { method: 'POST', token, body })
export const confirmFact = (factId: string, body: Record<string, unknown>, token: string) =>
  apiCall<BusinessFactDto>(`/api/v1/business/facts/${encodeURIComponent(factId)}/confirm`, { method: 'POST', token, body })
export const rejectFact = (factId: string, body: Record<string, unknown>, token: string) =>
  apiCall<BusinessFactDto>(`/api/v1/business/facts/${encodeURIComponent(factId)}/reject`, { method: 'POST', token, body })
export const getCycleCandidates = (
  equipmentId: string,
  params: { fromMs: number; toMs: number; at: number },
  token: string,
) => {
  const search = new URLSearchParams({ from: String(params.fromMs), to: String(params.toMs), at: String(params.at) })
  return apiCall<{ candidates: CycleCandidateDto[]; mappings: CountMappingDto[]; rejected: { derivedKey: string; revision: number; code: string }[] }>(
    `/api/v1/business/equipment/${encodeURIComponent(equipmentId)}/cycle-candidates?${search.toString()}`,
    { token },
  )
}

export const confirmProductionCount = (
  body: {
    equipmentId: string
    window: { from: number; to: number }
    candidateRefs: { derivedKey: string; revision: number }[]
    mappingRef: { mappingId: string; version: string; countSlotId: string }
    reason: string
    at?: number
  },
  token: string,
) => apiCall<Record<string, unknown>>('/api/v1/business/cycle-confirmations', { method: 'POST', token, body })

export const getOeeLatest = (equipmentId: string, params: { fromMs: number; toMs: number; at: number }, token: string) => {
  // 服务端 GET 评价接口使用 from/to（半开区间），不是 fromMs/toMs（否则 400）
  const search = new URLSearchParams({ from: String(params.fromMs), to: String(params.toMs), at: String(params.at) })
  return apiCall<OeeEvaluationDto>(
    `/api/v1/business/equipment/${encodeURIComponent(equipmentId)}/oee-evaluations?${search.toString()}`,
    { token },
  )
}
export const getOeeHistory = (equipmentId: string, params: { fromMs: number; toMs: number; at: number }, token: string) => {
  const search = new URLSearchParams({ from: String(params.fromMs), to: String(params.toMs), at: String(params.at) })
  return apiCall<OeeEvaluationDto>(
    `/api/v1/business/equipment/${encodeURIComponent(equipmentId)}/oee-evaluations/history?${search.toString()}`,
    { token },
  )
}
export const evaluateOee = (body: Record<string, unknown>, token: string) =>
  apiCall<OeeEvaluationDto>('/api/v1/business/oee-evaluations', { method: 'POST', token, body })
export const replayEvaluation = (evaluationId: string, body: Record<string, unknown>, token: string) =>
  apiCall<Record<string, unknown>>(`/api/v1/business/oee-evaluations/${encodeURIComponent(evaluationId)}/replay`, {
    method: 'POST',
    token,
    body,
  })

/* ---------------- SSE（fetch 流式，浏览器/Node 均可用） ---------------- */

export interface StreamHandle {
  close(): void
}

export function openEventStream(input: {
  onEvent: (event: SignalEventDto) => void
  onError: (message: string) => void
  onOpen?: () => void
  since?: string | null
  signal?: AbortSignal
}): StreamHandle {
  const controller = new AbortController()
  const abort = () => controller.abort()
  input.signal?.addEventListener('abort', abort)
  const cursor = input.since ? `&cursor=${encodeURIComponent(input.since)}` : ''
  void (async () => {
    try {
      const response = await fetch(`${API_BASE}/api/v1/stream?${cursor.replace(/^&/, '')}`, {
        headers: { accept: 'text/event-stream' },
        signal: controller.signal,
      })
      if (!response.ok || !response.body) {
        input.onError(`实时通道不可用（HTTP ${response.status}）`)
        return
      }
      input.onOpen?.()
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let index = buffer.indexOf('\n\n')
        while (index >= 0) {
          const chunk = buffer.slice(0, index)
          buffer = buffer.slice(index + 2)
          const dataLine = chunk.split('\n').find((line) => line.startsWith('data:'))
          if (dataLine) {
            try {
              const parsed = JSON.parse(dataLine.slice(5).trim()) as SignalEventDto
              if (parsed && typeof parsed.eventId === 'string' && typeof parsed.pointId === 'string') {
                input.onEvent(parsed)
              }
            } catch {
              // 单条解析失败不影响通道
            }
          }
          index = buffer.indexOf('\n\n')
        }
      }
      input.onError('实时通道已关闭')
    } catch (err) {
      if (!controller.signal.aborted) {
        input.onError(`实时通道中断：${err instanceof Error ? err.message : String(err)}`)
      }
    } finally {
      input.signal?.removeEventListener('abort', abort)
    }
  })()
  return { close: () => controller.abort() }
}
