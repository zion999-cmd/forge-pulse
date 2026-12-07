/**
 * 正式业务面板（全部数据来自正式业务 API，前端不做任何业务计算）
 *
 *  - `SourceBadges`：模拟数据 · 真实 Modbus TCP 协议 · 未经现场验证（来源/验证/事件实际来源三个独立概念）
 *  - `OeePanel`：A/P/Q 正式结果 + 四态 readiness + reasonCodes + 历史评价 + ORIGINAL Replay
 *  - `FactPanel`：业务事实列表 + DRAFT 录入 + 独立确认/拒绝（复用 B3 权限与 B7 API）
 *  - `ConfigRuntimeStatus`：W2 运行配置版本/摘要/生效区间/待执行计划/最近失败/Collector 重载状态
 *  - `DeliveryDiagnosticsPanel`：采集健康、投递异常、数据质量、缺口
 *
 * 纪律：缺数据 → 展示 UNKNOWN / INSUFFICIENT_DATA / 错误原因，**不填造指标**。
 */

import { useSession } from '../../auth/SessionContext'
import { useAuthz } from '../../auth/useAuthz'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Badge, Empty, Kpi, Panel } from '../ui'
import {
  confirmProductionCount,
  getConfigRuntime,
  getCycleCandidates,
  type CountMappingDto,
  type CycleCandidateDto,
  getCycles,
  getDeliveryDiagnostics,
  getEquipmentList,
  getEquipmentState,
  getFacts,
  getHealth,
  getOeeHistory,
  getOeeLatest,
  getOeeLatestAny,
  replayEvaluation,
  rejectFact,
  confirmFact,
  submitFact,
  type BusinessFactDto,
  type ConfigRuntimeDto,
  type CycleDto,
  type OeeEvaluationDto,
} from '../../services/liveApi'


const TOKEN_KEY = 'forgepulse.business.token'

/** 事实类型的人类可读名（展示用；存储的 `kind` 原值同时保留可见） */
const FACT_LABELS: Record<string, string> = {
  'shift.template': '班次模板',
  'shift.occurrence': '班次实例',
  'production.context': '生产上下文',
  'production.count': '正式产量',
  'quality.count': '质量计数',
  'ideal.cycle': '理想节拍',
  'operating.state': '运行状态',
  'downtime.event': '停机事件',
  'downtime.reason': '停机原因',
  'planned.stop': '计划停机',
}
/** 修订链聚合：同一 rootFactId 只展示最新 revision（账本仍保留全部不可变 revision） */
function headFacts(facts: BusinessFactDto[]): { fact: BusinessFactDto; historyCount: number }[] {
  const byRoot = new Map<string, BusinessFactDto[]>()
  for (const fact of facts) {
    const root = fact.rootFactId && fact.rootFactId.length > 0 ? fact.rootFactId : fact.factId
    const list = byRoot.get(root) ?? []
    list.push(fact)
    byRoot.set(root, list)
  }
  return [...byRoot.values()]
    .map((list) => {
      const sorted = [...list].sort((a, b) => b.revision - a.revision)
      return { fact: sorted[0], historyCount: list.length }
    })
    .sort((a, b) => b.fact.recordedAt - a.fact.recordedAt)
}

function factLabel(kind: string): string {
  return FACT_LABELS[kind] ?? kind
}
function formatMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—'
  return new Date(ms).toLocaleString('zh-CN', { hour12: false })
}
/** 事实摘要：展示**持久化的 payload 原值**（不做换算、不做推断） */
function factSummary(fact: BusinessFactDto): string {
  const payload = fact.payload ?? {}
  const parts: string[] = []
  const push = (label: string, value: unknown) => {
    if (value === undefined || value === null || value === '') return
    parts.push(`${label} ${String(value)}`)
  }
  push('良品', payload.good)
  push('报废', payload.scrap)
  push('返工', payload.rework)
  push('合计', payload.total)
  push('计划产量', payload.plannedQuantity)
  push('工单', payload.workOrderId)
  push('产品', payload.productId)
  push('节拍(ms)', payload.idealCycleMs)
  push('班次', payload.shiftId)
  push('分钟', payload.minutes ?? payload.durationMinutes)
  if (parts.length === 0) {
    const keys = Object.keys(payload)
    return keys.length === 0 ? '（payload 空）' : keys.map((key) => `${key}=${JSON.stringify(payload[key])}`).join(' ')
  }
  return parts.join(' · ')
}

/** 毫秒 → `datetime-local` 值（本地时区，秒精度） */
export function toLocalInput(ms: number): string {
  const date = new Date(ms)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/** `datetime-local` 值 → 毫秒（非法输入返回 null，不猜默认时间） */
export function fromLocalInput(value: string): number | null {
  if (value.trim().length === 0) return null
  const ms = new Date(value).getTime()
  return Number.isFinite(ms) ? ms : null
}

/**
 * Cookie 会话模式：业务请求由统一 API Client 自动携带凭据，无需手工 Token。
 * - 会话已认证（Cookie 模式）→ token 恒为空串、且**不读不写** `forgepulse.business.token`，
 *   业务请求经统一 API Client 自动携带 Cookie（+ CSRF）；
 * - 仅这一套正式会话模式（无旧 Bearer / 演示兼容分支）。
 */

export function useBusinessCookieMode(): boolean {
  const session = useSession()
  return session.status === 'authenticated'
}

export function useBusinessToken(): [string, (value: string) => void] {
  const cookieMode = useBusinessCookieMode()
  // 正式 Cookie 模式：初始化就**不读取** localStorage（防旧 Bearer 混入）；
  // 旧兼容模式：保持读取既有凭据，不清除用户已有 Token。
  const [token, setToken] = useState<string>(() => (cookieMode ? '' : (localStorage.getItem(TOKEN_KEY) ?? '')))
  const update = (value: string) => {
    if (cookieMode) return
    setToken(value)
    localStorage.setItem(TOKEN_KEY, value)
  }
  // Cookie 模式下不得读取/回传历史 Bearer（避免"混用身份"）
  return [cookieMode ? '' : token, update]
}

function TokenInput({ token: _token, onChange: _onChange }: { token: string; onChange: (value: string) => void }) {
  const cookieMode = useBusinessCookieMode()
  if (cookieMode) {
    return (
      <div className="text-[11.5px] text-muted" data-testid="business-session-mode">
        使用当前登录会话执行正式业务操作；权限、职责分离与审计由服务端判定。
      </div>
    )
  }
  // 正式产品只有一种身份来源（平台账号登录）。不再提供手工 Token 输入，避免"第二套身份"。
  return (
    <div className="rounded-md border border-amber-400/30 bg-amber-400/10 px-2 py-1.5 text-[11.5px] text-amber-200" data-testid="business-login-required">
      未登录：请先使用平台账号登录后再执行正式业务操作。
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* 来源与可信状态                                                      */
/* ------------------------------------------------------------------ */

export function SourceBadges({
  runtime,
  providerKind,
}: {
  runtime: ConfigRuntimeDto | null
  providerKind: 'live' | 'mock'
}) {
  const mode = runtime?.dataSource?.mode ?? 'SIMULATION'
  const fieldVerified = runtime?.dataSource?.fieldVerified ?? false
  const simulated = mode === 'SIMULATION'
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <Badge tone={simulated ? 'warn' : 'ok'}>{simulated ? '模拟数据' : '现场数据配置'}</Badge>
      <Badge>真实 Modbus TCP 协议</Badge>
      <Badge tone={fieldVerified ? 'ok' : 'warn'}>{fieldVerified ? '已现场验证' : '未经现场验证'}</Badge>
      <Badge tone="warn">事件实际来源：UNKNOWN（未持久化，不由当前配置反推）</Badge>
      <Badge tone={providerKind === 'live' ? 'ok' : 'warn'}>{providerKind === 'live' ? '数据源：正式 API' : '数据源：Mock 演示（非产品运行）'}</Badge>
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* OEE（P010 正式评价）                                                */
/* ------------------------------------------------------------------ */

function metricList(evaluation: OeeEvaluationDto | null): { key: string; label: string; value: number | null; readiness: string; reasonCodes: string[] }[] {
  if (!evaluation?.metrics) return []
  const metrics = evaluation.metrics
  if (Array.isArray(metrics)) {
    return metrics.map((entry) => ({
      // 后端 DTO 使用 metricKey；旧字段 key 兼容保留（缺失会导致 React key 重复/卡片无法定位）
      key: String((entry as { key?: string; metricKey?: string }).key ?? (entry as { metricKey?: string }).metricKey ?? ''),
      label: entry.label,
      value: entry.value,
      readiness: entry.readiness,
      reasonCodes: entry.reasonCodes ?? [],
    }))
  }
  return Object.entries(metrics).map(([key, entry]) => ({
    key,
    label: entry.label ?? key,
    value: entry.value,
    readiness: entry.readiness,
    reasonCodes: entry.reasonCodes ?? [],
  }))
}

export function OeePanel({
  equipmentIds,
  windowMs = 3_600_000,
  onSelectionChange,
}: {
  equipmentIds: string[]
  windowMs?: number
  /** 供页面把「当前设备 + 有效窗口」上报给全局助手（查询提示，不参与授权，也不参与计算） */
  onSelectionChange?: (selection: { equipmentId: string | null; window: { fromMs: number; toMs: number } | null }) => void
}) {
  const [token, setToken] = useBusinessToken()
  const cookieMode = useBusinessCookieMode()
  // 设备身份只跟随父级选择：不缓存旧设备、不用 press01 兜底
  const [equipmentId, setEquipmentId] = useState(equipmentIds[0] ?? '')
  const [latest, setLatest] = useState<OeeEvaluationDto | null>(null)
  const [history, setHistory] = useState<OeeEvaluationDto | null>(null)
  const [replay, setReplay] = useState<Record<string, unknown> | null>(null)
  const [message, setMessage] = useState<string | null>(null)

  const lastEquipmentRef = useRef<string>(equipmentIds[0] ?? '')
  useEffect(() => {
    const next = equipmentIds[0] ?? ''
    if (lastEquipmentRef.current === next) return
    lastEquipmentRef.current = next
    // 设备变化：作废旧请求身份并清空旧结果（副作用放在 effect 里，不放进状态更新函数）
    currentRequestRef.current = ''
    setEquipmentId(next)
    setLatest(null)
    setHistory(null)
    setReplay(null)
    setAuthoritativeWindow(null)
    setMessage(null)
  }, [equipmentIds])

  // P012/W1-E5：默认"最近 1 小时"，但允许用户**精确选择已存在的评价窗口**
  // （正式评价按窗口持久化；窗口必须与评价时一致才能查到同一条记录）。
  // 业务人员用日期时间选择；毫秒只作为提交给服务端的内部表示（不在界面暴露）
  const [windowFromText, setWindowFromText] = useState(() => toLocalInput(Date.now() - windowMs))
  const [windowToText, setWindowToText] = useState(() => toLocalInput(Date.now()))
  // 服务端返回的**原始毫秒窗口**：查询"最近一次正式评价"后作为权威窗口，
  // 避免用秒精度输入框回填再转换导致窗口不匹配（评价按毫秒窗口持久化）。
  const [authoritativeWindow, setAuthoritativeWindow] = useState<{ fromMs: number; toMs: number } | null>(null)
  /**
   * 异步一致性：每次查询生成一个身份（设备 + 窗口 + 会话），响应回来只有身份仍等于
   * "当前期望身份"时才允许写 UI，避免慢响应把旧设备/旧窗口/旧会话的数据画到新状态上。
   */
  const currentRequestRef = useRef<string>('')
  const requestKey = useCallback(
    (kind: 'latest' | 'window' | 'latestAny', at: { fromMs: number; toMs: number }) =>
      `${kind}|${equipmentId}|${at.fromMs}-${at.toMs}|${cookieMode ? 'session' : 'token'}`,
    [cookieMode, equipmentId],
  )
  const isCurrent = useCallback((key: string) => currentRequestRef.current === key, [])
  const window = useMemo(() => {
    if (authoritativeWindow !== null) {
      return { fromMs: authoritativeWindow.fromMs, toMs: authoritativeWindow.toMs, at: authoritativeWindow.toMs, valid: true }
    }
    const fromMs = fromLocalInput(windowFromText)
    const toMs = fromLocalInput(windowToText)
    if (fromMs === null || toMs === null || toMs <= fromMs) {
      const now = Date.now()
      return { fromMs: now - windowMs, toMs: now, at: now, valid: false }
    }
    return { fromMs, toMs, at: toMs, valid: true }
  }, [authoritativeWindow, windowFromText, windowToText, windowMs])

  // 上报「当前设备 + 有效窗口」给上层（页面 -> 全局助手上下文）；只做提示，不参与授权与计算
  useEffect(() => {
    onSelectionChange?.({ equipmentId: equipmentId.length > 0 ? equipmentId : null, window: window.valid ? { fromMs: window.fromMs, toMs: window.toMs } : null })
  }, [equipmentId, window.valid, window.fromMs, window.toMs, onSelectionChange])

  const load = useCallback(async () => {
    if (equipmentId.length === 0) {
      setMessage('请先在“当前设备”中选择设备；未选择时不查询任何设备的评价')
      setLatest(null)
      setHistory(null)
      return
    }
    if (!token && !cookieMode) {
      setMessage('未登录：请使用平台账号登录后查询正式 OEE 评价（需要 fact.read + 设备 scope）')
      return
    }
    if (!window.valid) {
      setMessage('评价窗口非法：需要 from < to（epoch 毫秒）；未发起查询，页面不显示旧窗口数据')
      setLatest(null)
      setHistory(null)
      return
    }
    // 切换窗口后先清空旧数据，避免把上一窗口的评价当成本窗口结果
    setLatest(null)
    setHistory(null)
    setReplay(null)
    const key = requestKey('window', window)
    currentRequestRef.current = key
    const result = await getOeeLatest(equipmentId, window, token)
    if (!isCurrent(key)) return   // 已被更新的查询取代：丢弃本次响应
    if (result.ok) {
      setLatest(result.data)
      setMessage(null)
    } else {
      setLatest(null)
      const code = result.error?.businessCode ?? ''
      setMessage(
        result.status === 403
          // 403 = 权限不足（不是会话失效）：明确提示并保留登录态
          ? `权限不足：当前主体无权读取设备 ${equipmentId} 的 OEE 评价（${code || 'AUTH_FORBIDDEN'}）`
          : result.status === 401
            ? '会话已失效：请重新登录'
            : code === 'METRIC_EVALUATION_NOT_FOUND'
              ? `该窗口暂无正式评价（设备 ${equipmentId}，[${new Date(window.fromMs).toLocaleTimeString('zh-CN', { hour12: false })} – ${new Date(window.toMs).toLocaleTimeString('zh-CN', { hour12: false })}]）；请确认评价窗口与已持久化评价一致`
              : `${code || `HTTP ${result.status}`}：${result.error?.message ?? '查询失败'}`,
      )
    }
    const hist = await getOeeHistory(equipmentId, window, token)
    if (!isCurrent(key)) return
    if (hist.ok) setHistory(hist.data)
  }, [equipmentId, isCurrent, requestKey, token, window])

  const loadLatestAny = useCallback(async () => {
    if (equipmentId.length === 0) {
      setMessage('请先在“当前设备”中选择设备')
      return
    }
    if (!token && !cookieMode) {
      setMessage('未登录：请使用平台账号登录后查询正式 OEE 评价')
      return
    }
    setLatest(null)
    setHistory(null)
    setReplay(null)
    const key = requestKey('latestAny', { fromMs: 0, toMs: 0 })
    currentRequestRef.current = key
    const result = await getOeeLatestAny(equipmentId, { at: Date.now() }, token)
    if (!isCurrent(key)) return   // 设备/会话已变化：丢弃
    if (!result.ok) {
      setAuthoritativeWindow(null)
      const code = result.error?.businessCode ?? ''
      setMessage(
        result.status === 403
          ? `权限不足：当前主体无权读取设备 ${equipmentId} 的 OEE 评价（${code || 'AUTH_FORBIDDEN'}）`
          : result.status === 401
            ? '会话已失效：请重新登录'
            : code === 'METRIC_EVALUATION_NOT_FOUND' || result.status === 404
              ? `设备 ${equipmentId} 暂无已持久化的正式评价（未伪造结果）`
              : `${code || `HTTP ${result.status}`}：${result.error?.message ?? '查询失败'}`,
      )
      return
    }
    setLatest(result.data)
    setMessage(null)
    const raw = (result.data?.window ?? null) as { from?: number; to?: number; fromMs?: number; toMs?: number } | null
    const fromMs = Number(raw?.from ?? raw?.fromMs ?? 0)
    const toMs = Number(raw?.to ?? raw?.toMs ?? 0)
    if (fromMs > 0 && toMs > fromMs) {
      // 以服务端毫秒值为权威；日期时间框只做展示
      setAuthoritativeWindow({ fromMs, toMs })
      setWindowFromText(toLocalInput(fromMs))
      setWindowToText(toLocalInput(toMs))
    }
  }, [cookieMode, equipmentId, token])

  useEffect(() => {
    void load()
  }, [load])

  const metrics = metricList(latest)
  const readinessTone = (value: string) => (value === 'READY' ? 'ok' : value === 'ESTIMATED' ? 'warn' : 'danger')

  return (
    <Panel title="正式 OEE 评价">
      <div className="mt-2 grid grid-cols-1 gap-2 md:grid-cols-4">
        <label className="text-[11.5px] text-muted">
          评价窗口起点
          <input
            type="datetime-local"
            step="1"
            data-testid="oee-window-from"
            className="mt-1 w-full rounded-md border border-edge bg-base-900 px-2 py-1.5 text-[11.5px] text-slate-200"
            value={windowFromText}
            onChange={(event) => {
              setAuthoritativeWindow(null)
              setLatest(null)
              setHistory(null)
              setReplay(null)
              setMessage(null)
              setWindowFromText(event.target.value)
            }}
          />
        </label>
        <label className="text-[11.5px] text-muted">
          评价窗口终点
          <input
            type="datetime-local"
            step="1"
            data-testid="oee-window-to"
            className="mt-1 w-full rounded-md border border-edge bg-base-900 px-2 py-1.5 text-[11.5px] text-slate-200"
            value={windowToText}
            onChange={(event) => {
              setAuthoritativeWindow(null)
              setLatest(null)
              setHistory(null)
              setReplay(null)
              setMessage(null)
              setWindowToText(event.target.value)
            }}
          />
        </label>
        <div className="flex items-end gap-1.5">
          <button
            data-testid="oee-latest"
            className="w-full rounded-md border border-accent/50 bg-accent/10 px-2 py-1.5 text-[11.5px] text-white hover:bg-accent/20"
            onClick={() => void loadLatestAny()}
          >
            最近一次正式评价
          </button>
          <button
            data-testid="oee-window-reset"
            className="w-full rounded-md border border-edge px-2 py-1.5 text-[11.5px] text-slate-300 hover:bg-white/5"
            onClick={() => {
              const now = Date.now()
              // 权威窗口必须先清除：否则输入框变了、实际仍查询旧窗口
              setAuthoritativeWindow(null)
              setLatest(null)
              setHistory(null)
              setReplay(null)
              setMessage(null)
              setWindowFromText(toLocalInput(now - windowMs))
              setWindowToText(toLocalInput(now))
            }}
          >
            最近 1 小时
          </button>
        </div>
        <div className="flex items-end">
          <button
            data-testid="oee-refresh"
            className="w-full rounded-md border border-edge px-2 py-1.5 text-[11.5px] text-slate-200 hover:bg-white/5"
            onClick={() => void load()}
          >
            刷新评价
          </button>
        </div>
      </div>
      <div className="mt-1 text-[10.5px] text-muted">
        设备 {equipmentId} · 评价窗口 [{new Date(window.fromMs).toLocaleString('zh-CN', { hour12: false })} – {new Date(window.toMs).toLocaleString('zh-CN', { hour12: false })}]
        {window.valid ? '' : '（窗口非法）'}
      </div>
      <div className="grid grid-cols-1 gap-2 md:grid-cols-3">
        <label className="text-[11.5px] text-muted">
          设备
          <select
            className="mt-1 w-full rounded-md border border-edge bg-base-900 px-2 py-1.5 text-[11.5px] text-slate-200"
            value={equipmentId}
            onChange={(event) => setEquipmentId(event.target.value)}
          >
            {equipmentIds.map((id) => (
              <option key={id} value={id}>
                {id}
              </option>
            ))}
          </select>
        </label>
        <div className="md:col-span-2">
          <TokenInput token={token} onChange={setToken} />
        </div>
      </div>
      {message !== null && <div className="mt-2 rounded-md border border-edge bg-base-900 px-2 py-1.5 text-[11.5px] text-amber-300">{message}</div>}
      <div className="mt-3 grid grid-cols-2 gap-2 md:grid-cols-4">
        {metrics.length === 0 ? (
          <div className="col-span-2 md:col-span-4">
            <Empty>尚无正式评价结果（INSUFFICIENT_DATA：缺少生产计划/质量事实/审批或未达窗口）</Empty>
          </div>
        ) : (
          metrics.map((metric) => (
            <div key={metric.key} data-testid={`oee-metric-${metric.key}`} className="rounded-md border border-edge bg-base-900 px-2 py-1.5">
              <div className="flex items-center justify-between text-[11px] text-muted">
                <span>{metric.label}</span>
                <span data-testid={`oee-metric-readiness-${metric.key}`}>
                  <Badge tone={readinessTone(metric.readiness)}>{metric.readiness}</Badge>
                </span>
              </div>
              <div data-testid={`oee-metric-value-${metric.key}`} className="mt-1 text-[18px] font-semibold text-slate-100">
                {metric.value === null ? 'UNKNOWN' : `${(metric.value * 100).toFixed(1)}%`}
              </div>
              {metric.reasonCodes.length > 0 && (
                <div className="mt-1 text-[10.5px] text-amber-300">原因：{metric.reasonCodes.slice(0, 3).join(', ')}</div>
              )}
            </div>
          ))
        )}
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px] text-muted">
        <span>
          口径：后端 `METRIC_DEFINITION_VERSION` · 窗口 [{new Date(window.fromMs).toLocaleTimeString()} – {new Date(window.toMs).toLocaleTimeString()}]
        </span>
        <button className="rounded-md border border-edge px-2 py-0.5 text-[11px] text-slate-300 hover:bg-white/5" onClick={() => void load()}>
          刷新评价
        </button>
      </div>
      {history?.history && history.history.length > 0 && (
        <div className="mt-3 rounded-md border border-edge">
          <div className="px-2 py-1 text-[11.5px] text-muted">历史评价（{history.history.length} 条）</div>
          <ul className="max-h-[160px] divide-y divide-edge/60 overflow-auto text-[11px]">
            {history.history.slice(0, 10).map((entry, index) => (
              <li key={entry.evaluationId} className="flex items-center justify-between gap-2 px-2 py-1">
                <span className="truncate text-slate-300">
                  {new Date(entry.evaluationAt).toLocaleString()} · {entry.evaluationId.slice(-8)}
                </span>
                <button
                  data-testid={`oee-replay-${index}`}
                  className="shrink-0 rounded-md border border-edge px-2 py-0.5 text-[10.5px] text-slate-300 hover:bg-white/5"
                  onClick={async () => {
                    // Replay 结果必须绑定当前查询身份：设备/窗口/会话变化后到达的响应直接丢弃
                    const key = currentRequestRef.current
                    setReplay({ pending: entry.evaluationId })
                    const result = await replayEvaluation(entry.evaluationId, { at: Date.now() }, token)
                    if (!isCurrent(key)) return
                    setReplay(result.ok ? (result.data ?? null) : { error: result.error?.message ?? 'replay 失败' })
                  }}
                >
                  ORIGINAL 重放
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {replay !== null && (
        <pre className="mt-2 max-h-[160px] overflow-auto rounded-md border border-edge bg-base-900 p-2 text-[10.5px] text-slate-300">
          {JSON.stringify(replay, null, 1)}
        </pre>
      )}
      <div className="mt-2 text-[10.5px] text-muted">
        OEE 数值与 readiness 全部来自后端评价；前端不计算、不缓存、不推演。缺事实时显示 INSUFFICIENT_DATA 与 reasonCodes。
      </div>
    </Panel>
  )
}

/* ------------------------------------------------------------------ */
/* 业务事实（DRAFT / 修订 / 独立确认 / 拒绝）                          */
/* ------------------------------------------------------------------ */

export function FactPanel({ equipmentId }: { equipmentId: string }) {
  const authz = useAuthz()
  const canSubmitFact = authz.ready && authz.can('fact.submit', equipmentId)
  const canConfirmFact = authz.ready && authz.can('fact.confirm', equipmentId)
  const [token, setToken] = useBusinessToken()
  const cookieMode = useBusinessCookieMode()
  const [facts, setFacts] = useState<BusinessFactDto[]>([])
  const [message, setMessage] = useState<string | null>(null)
  const [kind, setKind] = useState('production.context')
  const [quantity, setQuantity] = useState('')
  const [busy, setBusy] = useState(false)
  const [reasonFor, setReasonFor] = useState<string | null>(null)
  const [reasonText, setReasonText] = useState('')

  const window = useMemo(() => {
    const toMs = Date.now()
    return { fromMs: toMs - 24 * 3_600_000, toMs, at: toMs }
  }, [])

  const load = useCallback(async () => {
    if (!token && !cookieMode) {
      setMessage('缺少业务凭据：业务事实查询需要认证（fact.read + 设备 scope）')
      return
    }
    const result = await getFacts(equipmentId, window, token)
    if (result.ok) {
      setFacts(result.data?.facts ?? [])
      setMessage(null)
    } else {
      setMessage(`${result.error?.businessCode ?? `HTTP ${result.status}`}：${result.error?.message ?? '查询失败'}`)
    }
  }, [equipmentId, token, window])

  useEffect(() => {
    void load()
  }, [load])

  const submit = async () => {
    setBusy(true)
    try {
      const result = await submitFact(
        {
          kind,
          equipmentId,
          subject: equipmentId,
          effectiveFrom: Date.now() - 60_000,
          effectiveTo: null,
          payload:
            kind === 'quality.count'
              ? { good: Number(quantity || 0), scrap: 0, rework: 0, total: Number(quantity || 0) }
              : { workOrderId: `wo-${Date.now()}`, productId: equipmentId, plannedQuantity: Number(quantity || 0) },
          reason: '看板人工录入（待独立确认）',
          source: 'MANUAL',
          at: Date.now(),
        },
        token,
      )
      setMessage(
        result.ok
          ? `DRAFT 已提交：${result.data?.factId ?? ''}（待独立确认，DRAFT 不计入正式产量）`
          : `${result.error?.businessCode ?? `HTTP ${result.status}`}：${result.error?.message ?? '提交被拒绝'}`,
      )
      await load()
    } finally {
      setBusy(false)
    }
  }

  const decide = async (fact: BusinessFactDto, action: 'confirm' | 'reject') => {
    if (action === 'reject' && reasonText.trim().length === 0) {
      setMessage('拒绝业务事实必须填写原因（写入审计，便于追溯）')
      return
    }
    setBusy(true)
    try {
      const body = {
        at: Date.now(),
        chainFactId: fact.factId,
        reason: action === 'confirm' ? '产品页面独立确认（已核对证据）' : reasonText.trim(),
      }
      const result = action === 'confirm' ? await confirmFact(fact.factId, body, token) : await rejectFact(fact.factId, body, token)
      setMessage(
        result.ok
          ? `${action === 'confirm' ? '已确认' : '已拒绝'}：${fact.factId}（服务端独立判定职责分离与权限，审计同事务写入）`
          : `${result.error?.businessCode ?? `HTTP ${result.status}`}：${result.error?.message ?? '操作被拒绝'}`,
      )
      setReasonFor(null)
      setReasonText('')
      await load()
    } finally {
      setBusy(false)
    }
  }

  return (
    <Panel title={`业务事实（${equipmentId}）`}>
      <TokenInput token={token} onChange={setToken} />
      <div className="mt-2 grid grid-cols-1 gap-2 md:grid-cols-3">
        <label className="text-[11.5px] text-muted">
          类型
          <select
            className="mt-1 w-full rounded-md border border-edge bg-base-900 px-2 py-1.5 text-[11.5px] text-slate-200"
            value={kind}
            onChange={(event) => setKind(event.target.value)}
          >
            <option value="production.context">production.context（生产上下文/工单）</option>
            <option value="quality.count">quality.count（质量计数：良品/报废/返工）</option>
          </select>
        </label>
        <label className="text-[11.5px] text-muted">
          数量
          <input
            className="mt-1 w-full rounded-md border border-edge bg-base-900 px-2 py-1.5 text-[11.5px] text-slate-200"
            value={quantity}
            onChange={(event) => setQuantity(event.target.value)}
            placeholder="例如 1200"
          />
        </label>
        <div className="flex items-end">
          <button
            className="w-full rounded-md border border-edge px-2 py-1.5 text-[11.5px] text-slate-200 hover:bg-white/5 disabled:opacity-40"
            disabled={busy || !canSubmitFact || (!cookieMode && token.length === 0)}
            title={canSubmitFact ? undefined : '当前账号在该设备上没有 recorder 角色'}
            onClick={() => void submit()}
          >
            提交 DRAFT
          </button>
        </div>
      </div>
      {message !== null && <div className="mt-2 rounded-md border border-edge bg-base-900 px-2 py-1.5 text-[11.5px] text-slate-200">{message}</div>}
      <div className="mt-2 max-h-[240px] overflow-auto rounded-md border border-edge">
        {facts.length === 0 ? (
          <Empty>暂无业务事实（可按需提交 DRAFT；DRAFT 不代表正式产量）</Empty>
        ) : (
          <ul className="divide-y divide-edge/60 text-[11px]">
            {headFacts(facts).map(({ fact, historyCount }) => (
              <li key={fact.factId} className="px-2 py-1.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium text-slate-200">{factLabel(fact.kind)}</span>
                  {historyCount > 1 && (
                    <span className="text-[10px] text-muted" title="历史 revision 不可变，仅折叠展示">
                      链 r{fact.revision}（共 {historyCount} 个 revision，较早 revision 已折叠）
                    </span>
                  )}
                  <span className="mono text-[10px] text-muted">{fact.kind}</span>
                  <span className="text-[10px] text-muted">r{fact.revision}</span>
                  <Badge tone={fact.status === 'CONFIRMED' ? 'ok' : fact.status === 'REJECTED' ? 'danger' : 'warn'}>{fact.status}</Badge>
                  <span className="text-[10px] text-muted">{factSummary(fact)}</span>
                </div>
                <div className="mt-0.5 flex flex-wrap gap-x-3 gap-y-0.5 text-[10.5px] text-muted">
                  <span>来源：{fact.source}</span>
                  <span>理由：{fact.reason ?? '—'}</span>
                  <span>生效：{formatMs(fact.effectiveFrom)} → {fact.effectiveTo === null ? '∞' : formatMs(fact.effectiveTo)}</span>
                  <span>提交：{fact.recordedBy} · {formatMs(fact.recordedAt)}</span>
                  <span>确认：{fact.confirmedBy ?? '—'} · {fact.confirmedAt === null ? '—' : formatMs(fact.confirmedAt)}</span>
                  <span className="mono">#{fact.factId.slice(-10)}</span>
                </div>
                {fact.status === 'DRAFT' && (
                  <div className="mt-1 flex flex-wrap items-center gap-1">
                    <button
                      className="rounded-md border border-edge px-2 py-0.5 text-[10.5px] text-slate-300 hover:bg-white/5 disabled:opacity-40"
                      disabled={busy || reasonFor !== null || !canConfirmFact}
                      title={canConfirmFact ? undefined : '当前账号在该设备上没有 confirmer 角色'}
                      onClick={() => void decide(fact, 'confirm')}
                    >
                      确认
                    </button>
                    <button
                      className="rounded-md border border-edge px-2 py-0.5 text-[10.5px] text-slate-300 hover:bg-white/5 disabled:opacity-40"
                      disabled={busy || reasonFor !== null || !canConfirmFact}
                      onClick={() => setReasonFor(fact.factId)}
                    >
                      拒绝…
                    </button>
                    {reasonFor === fact.factId && (
                      <span className="flex items-center gap-1">
                        <input
                          className="rounded-md border border-edge bg-base-900 px-1.5 py-0.5 text-[10.5px] text-slate-200"
                          placeholder="拒绝原因（必填，写入审计）"
                          value={reasonText}
                          onChange={(event) => setReasonText(event.target.value)}
                        />
                        <button
                          className="rounded-md border border-edge px-2 py-0.5 text-[10.5px] text-rose-300 hover:bg-white/5 disabled:opacity-40"
                          disabled={busy || reasonText.trim().length === 0}
                          onClick={() => void decide(fact, 'reject')}
                        >
                          确认拒绝
                        </button>
                        <button className="px-1 text-[10.5px] text-muted" onClick={() => { setReasonFor(null); setReasonText('') }}>
                          取消
                        </button>
                      </span>
                    )}
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
      <div className="mt-2 text-[10.5px] text-muted">
        页面只调用业务 API：DRAFT → 独立确认 → 正式评价；不得直接写库，也不得由提交者自行确认（B3 职责分离）。
      </div>
    </Panel>
  )
}

/* ------------------------------------------------------------------ */
/* W2 运行配置状态                                                     */
/* ------------------------------------------------------------------ */

export function ConfigRuntimeStatus() {
  const [token, setToken] = useBusinessToken()
  const cookieMode = useBusinessCookieMode()
  const [runtime, setRuntime] = useState<ConfigRuntimeDto | null>(null)
  const [message, setMessage] = useState<string | null>(null)

  const load = useCallback(async () => {
    if (!token && !cookieMode) {
      setMessage('缺少业务凭据：运行配置状态需要认证（fact.read + 设备 scope）')
      return
    }
    const result = await getConfigRuntime(token)
    if (result.ok) {
      setRuntime(result.data?.runtime ?? null)
      setMessage(null)
    } else {
      setMessage(`${result.error?.message ?? `HTTP ${result.status}`}`)
    }
  }, [token])

  useEffect(() => {
    void load()
  }, [load])

  return (
    <Panel title="配置发布状态（当前生效版本）">
      <TokenInput token={token} onChange={setToken} />
      <div className="mt-2 grid grid-cols-1 gap-2 text-[11.5px] text-slate-300 md:grid-cols-2">
        <div>来源：{runtime?.source ?? 'UNKNOWN'}</div>
        <div>运行版本：{runtime?.version ?? '—'}</div>
        <div>审批：{runtime?.approval ?? '—'}</div>
        <div>
          生效区间：[{runtime?.effectiveFromMs ?? '—'}, {runtime?.effectiveToMs ?? '∞'})
        </div>
        <div className="md:col-span-2 break-all text-[11px] text-muted">内容摘要：{runtime?.contentDigest ?? '—'}</div>
        <div className="md:col-span-2">
          Collector：
          <Badge tone={runtime?.collector.status === 'RELOAD_REQUIRED' ? 'warn' : 'ok'}>{runtime?.collector.status ?? 'UNKNOWN'}</Badge>
          {runtime?.collector.reloadCommand ? <span className="ml-2 text-[10.5px] text-muted">{runtime.collector.reloadCommand}</span> : null}
        </div>
        {runtime?.pendingPlan ? (
          <div className="md:col-span-2 text-amber-300">
            待执行计划：{runtime.pendingPlan.version}（{runtime.pendingPlan.configVersionId}）起点 {new Date(runtime.pendingPlan.effectiveFromMs).toLocaleString()}
          </div>
        ) : (
          <div className="md:col-span-2 text-muted">无待执行计划</div>
        )}
        {runtime?.failure ? (
          <div className="md:col-span-2 text-red-300">
            最近一次切换失败：{runtime.failure.code} · {runtime.failure.detail ?? ''}（运行态未生效，可恢复）
          </div>
        ) : null}
      </div>
      {message !== null && <div className="mt-2 rounded-md border border-edge bg-base-900 px-2 py-1.5 text-[11.5px] text-amber-300">{message}</div>}
      <div className="mt-2 flex items-center gap-2">
        <button className="rounded-md border border-edge px-2 py-0.5 text-[11px] text-slate-300 hover:bg-white/5" onClick={() => void load()}>
          刷新
        </button>
        <span className="text-[10.5px] text-muted">
          API 运行版本已切换 ≠ Collector 已重载：两者分别展示，不合并为"已全部生效"。
        </span>
      </div>
    </Panel>
  )
}

/* ------------------------------------------------------------------ */
/* 诊断（采集健康 / 投递 / 质量 / 缺口）                               */
/* ------------------------------------------------------------------ */

export function DeliveryDiagnosticsPanel({ equipmentIds }: { equipmentIds: string[] }) {
  const [health, setHealth] = useState<Record<string, unknown> | null>(null)
  const [delivery, setDelivery] = useState<Record<string, unknown> | null>(null)
  const [cycles, setCycles] = useState<CycleDto[]>([])
  const [equipment, setEquipment] = useState<{ equipmentId: string; ruleVersion: string; points: number }[]>([])
  const [message, setMessage] = useState<string | null>(null)

  const load = useCallback(async () => {
    const [healthResult, deliveryResult, cycleResult, equipmentResult] = await Promise.all([
      getHealth(),
      getDeliveryDiagnostics(),
      getCycles({ limit: 50 }),
      getEquipmentList(),
    ])
    if (healthResult.ok) setHealth(healthResult.data as unknown as Record<string, unknown>)
    if (deliveryResult.ok) setDelivery(deliveryResult.data)
    if (cycleResult.ok) setCycles(cycleResult.data ?? [])
    if (equipmentResult.ok) {
      setEquipment((equipmentResult.data ?? []).map((entry) => ({ equipmentId: entry.equipmentId, ruleVersion: entry.ruleVersion, points: entry.points.length })))
    }
    const firstFailure = [healthResult, deliveryResult, cycleResult, equipmentResult].find((result) => !result.ok)
    setMessage(firstFailure ? `${firstFailure.error?.message ?? '诊断数据读取失败'}` : null)
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const states = useEquipmentStates(equipmentIds)

  return (
    <Panel title="采集诊断（正式 API）">
      {message !== null && <div className="mb-2 rounded-md border border-edge bg-base-900 px-2 py-1.5 text-[11.5px] text-amber-300">{message}</div>}
      <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
        <Kpi label="设备" value={String(equipment.length)} />
        <Kpi label="通信在线" value={String(states.filter((entry) => entry.commStatus === 'online').length)} />
        <Kpi label="最近周期" value={String(cycles.length)} />
        <Kpi label="质量问题" value={String(states.filter((entry) => entry.quality !== 'good').length)} />
      </div>
      <div className="mt-3 max-h-[220px] overflow-auto rounded-md border border-edge">
        {states.length === 0 ? (
          <Empty>暂无采集状态（API 不可用或设备未上线）</Empty>
        ) : (
          <table className="w-full text-[11px]">
            <thead className="text-muted">
              <tr>
                <th className="px-2 py-1 text-left">设备</th>
                <th className="px-2 py-1 text-left">通信</th>
                <th className="px-2 py-1 text-left">阶段</th>
                <th className="px-2 py-1 text-left">质量</th>
                <th className="px-2 py-1 text-left">规则版本</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-edge/60">
              {states.map((state) => {
                const entry = equipment.find((row) => row.equipmentId === state.equipmentId)
                return (
                  <tr key={state.equipmentId}>
                    <td className="px-2 py-1 text-slate-200">{state.equipmentId}</td>
                    <td className="px-2 py-1">
                      <Badge tone={state.commStatus === 'online' ? 'ok' : state.commStatus === 'unknown' ? 'warn' : 'danger'}>{state.commStatus}</Badge>
                    </td>
                    <td className="px-2 py-1 text-slate-300">{state.phaseLabel || state.phase}</td>
                    <td className="px-2 py-1 text-slate-300">
                      {state.quality}
                      {state.qualityReason ? <span className="text-muted"> · {state.qualityReason}</span> : null}
                    </td>
                    <td className="px-2 py-1 text-muted">{entry?.ruleVersion ?? 'UNKNOWN'}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}
      </div>
      {delivery !== null && (
        <pre className="mt-2 max-h-[160px] overflow-auto rounded-md border border-edge bg-base-900 p-2 text-[10.5px] text-slate-300">
          {JSON.stringify(delivery, null, 1)}
        </pre>
      )}
      {health !== null && (
        <div className="mt-2 text-[10.5px] text-muted">
          健康快照：设备 {String((health.equipment as unknown[] | undefined)?.length ?? 0)} 台 ·
          计数键 {(Object.keys((health.counts as Record<string, number> | undefined) ?? {})).join(', ') || '（空）'}
        </div>
      )}
    </Panel>
  )
}

function useEquipmentStates(equipmentIds: string[]): { equipmentId: string; commStatus: string; phase: string; phaseLabel: string; quality: string; qualityReason: string | null }[] {
  const [states, setStates] = useState<{ equipmentId: string; commStatus: string; phase: string; phaseLabel: string; quality: string; qualityReason: string | null }[]>([])
  const idKey = equipmentIds.join(',')
  useEffect(() => {
    let cancelled = false
    const load = async () => {
      const results = await Promise.all(equipmentIds.map((id) => getEquipmentState(id, Date.now())))
      if (cancelled) return
      setStates(
        results
          .filter((result) => result.ok && result.data)
          .map((result) => {
            const data = result.data as NonNullable<typeof result.data>
            return {
              equipmentId: data.equipmentId,
              commStatus: data.commStatus,
              phase: data.phase,
              phaseLabel: data.phaseLabel,
              quality: data.quality,
              qualityReason: data.qualityReason,
            }
          }),
      )
    }
    void load()
    const timer = setInterval(() => void load(), 3_000)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [idKey, equipmentIds])
  return states
}

/* ------------------------------------------------------------------ */
/* P012/W1：生产业务数据准备（班次 / 理想节拍 / 上下文 / 质量）        */
/* ------------------------------------------------------------------ */

const PREP_TEMPLATES: Record<string, string> = {
  'shift.occurrence': JSON.stringify({ templateId: 'shift-morning', startAt: 0, endAt: 0, breaks: [] }, null, 1),
  'ideal.cycle': JSON.stringify({ idealCycleMs: 1750, unit: 'cycle' }, null, 1),
  'production.context': JSON.stringify({ workOrderId: 'WO-EXAMPLE', productId: 'press01', plannedQuantity: 1200 }, null, 1),
  'quality.count': JSON.stringify({ good: 1150, scrap: 30, rework: 20, total: 1200 }, null, 1),
  'downtime.reason': JSON.stringify({ reasonCode: 'TOOL_CHANGE', label: '换模' }, null, 1),
  // P012/W1-R03：Run Time 可验证需要 operating.state 事实覆盖（P010 正式口径），
  // 不能用"在线/心跳/信号事件"推断；状态与生效区间由人工录入并需独立确认。
  'operating.state': JSON.stringify({ state: 'RUNNING', evidence: 'machine-on' }, null, 1),
}

/**
 * P012/W2-4：业务事实结构化表单
 * 只做"表单 → 既有 payload 契约"的转换；不改变事实定义、校验与确认规则（服务端仍为唯一裁决）。
 */
function PrepFields({ kind, value, onChange }: { kind: string; value: string; onChange: (next: string) => void }) {
  const parsed = useMemo<Record<string, unknown>>(() => {
    try { return JSON.parse(value) as Record<string, unknown> } catch { return {} }
  }, [value])
  const set = (field: string, next: unknown) => onChange(JSON.stringify({ ...parsed, [field]: next }, null, 1))
  const text = (field: string, label: string, placeholder?: string) => (
    <label key={field} className="text-[11.5px] text-muted">
      {label}
      <input
        data-testid={`prep-${kind}-${field}`}
        className="mt-1 w-full rounded-md border border-edge bg-base-900 px-2 py-1.5 text-[11.5px] text-slate-200"
        value={String(parsed[field] ?? '')}
        onChange={(event) => set(field, event.target.value)}
        {...(placeholder ? { placeholder } : {})}
      />
    </label>
  )
  const number = (field: string, label: string) => (
    <label key={field} className="text-[11.5px] text-muted">
      {label}
      <input
        data-testid={`prep-${kind}-${field}`}
        type="number"
        className="mt-1 w-full rounded-md border border-edge bg-base-900 px-2 py-1.5 text-[11.5px] text-slate-200"
        value={String(parsed[field] ?? '')}
        onChange={(event) => set(field, event.target.value === '' ? undefined : Number(event.target.value))}
      />
    </label>
  )
  const grid = (children: React.ReactNode) => <div className="mt-2 grid gap-2 md:grid-cols-2">{children}</div>

  if (kind === 'shift.occurrence') {
    return grid(<>
      <label className="text-[11.5px] text-muted">
        班次模板
        <select
          data-testid={`prep-${kind}-templateId`}
          className="mt-1 w-full rounded-md border border-edge bg-base-900 px-2 py-1.5 text-[11.5px] text-slate-200"
          value={String(parsed.templateId ?? 'shift-morning')}
          onChange={(event) => set('templateId', event.target.value)}
        >
          <option value="shift-morning">早班</option>
          <option value="shift-afternoon">中班</option>
          <option value="shift-night">夜班</option>
        </select>
      </label>
      {number('startAt', '班次开始（epoch ms）')}
      {number('endAt', '班次结束（epoch ms）')}
    </>)
  }
  if (kind === 'ideal.cycle') {
    return grid(<>
      {number('idealCycleMs', '标准节拍（毫秒）')}
      {text('approvedBy', '节拍批准人（业务批准标识）', '如 acct:approver')}
      {text('approvalRef', '批准凭证号', 'APPROVAL-…')}
    </>)
  }
  if (kind === 'production.context') {
    return grid(<>
      {text('workOrderId', '工单号', 'WO-…')}
      {text('productId', '产品 / 设备标识', 'press01')}
      {number('plannedQuantity', '计划产量（件）')}
    </>)
  }
  if (kind === 'quality.count') {
    return grid(<>
      {number('good', '良品数')}
      {number('scrap', '报废数')}
      {number('rework', '返工数')}
      {number('total', '总检数')}
    </>)
  }
  if (kind === 'operating.state') {
    return grid(<>
      <label className="text-[11.5px] text-muted">
        设备运行状态
        <select
          data-testid={`prep-${kind}-state`}
          className="mt-1 w-full rounded-md border border-edge bg-base-900 px-2 py-1.5 text-[11.5px] text-slate-200"
          value={String(parsed.state ?? 'RUNNING')}
          onChange={(event) => set('state', event.target.value)}
        >
          <option value="RUNNING">运行</option>
          <option value="IDLE">待机</option>
          <option value="STOPPED">停机</option>
        </select>
      </label>
      {text('evidence', '判定依据（人工确认）', '如 machine-on / 班组长确认')}
    </>)
  }
  if (kind === 'downtime.reason') {
    return grid(<>
      {text('reasonCode', '停机原因码', 'TOOL_CHANGE')}
      {text('label', '原因说明', '换模')}
    </>)
  }
  return null
}

export function ProductionPrepPanel({ equipmentId }: { equipmentId: string }) {
  const authz = useAuthz()
  const canSubmit = authz.ready && authz.can('fact.submit', equipmentId)
  const [token, setToken] = useBusinessToken()
  const cookieMode = useBusinessCookieMode()
  const [kind, setKind] = useState('shift.occurrence')
  const [payloadText, setPayloadText] = useState(PREP_TEMPLATES['shift.occurrence'])
  const [fromMs, setFromMs] = useState('')
  const [toMs, setToMs] = useState('')
  const [reason, setReason] = useState('生产业务数据准备（产品页面录入，DRAFT 待独立确认）')
  const [message, setMessage] = useState<string | null>(null)
  const [facts, setFacts] = useState<BusinessFactDto[]>([])
  const [busy, setBusy] = useState(false)

  const windowRange = useMemo(() => {
    const to = toMs.trim().length > 0 ? Number(toMs) : Date.now()
    const from = fromMs.trim().length > 0 ? Number(fromMs) : to - 8 * 3_600_000
    return { from, to }
  }, [fromMs, toMs])

  const load = useCallback(async () => {
    if (!token && !cookieMode) {
      setMessage('缺少业务凭据：数据准备需要认证（fact.submit / fact.read + 设备 scope）')
      return
    }
    const result = await getFacts(equipmentId, { fromMs: windowRange.from, toMs: windowRange.to, at: Date.now() }, token)
    if (result.ok) setFacts(result.data?.facts ?? [])
    else setMessage(`${result.error?.businessCode ?? `HTTP ${result.status}`}：${result.error?.message ?? '事实查询被拒绝'}`)
  }, [equipmentId, token, windowRange.from, windowRange.to])

  useEffect(() => {
    // 正式 Cookie 模式下 token 为空，但必须照常加载（会话由统一 API Client 携带）
    if (token.length > 0 || cookieMode) void load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, cookieMode])

  const submit = async () => {
    let payload: Record<string, unknown>
    try {
      payload = JSON.parse(payloadText) as Record<string, unknown>
    } catch (err) {
      setMessage(`payload 不是合法 JSON：${String(err instanceof Error ? err.message : err)}`)
      return
    }
    setBusy(true)
    try {
      const result = await submitFact(
        {
          kind,
          equipmentId,
          effectiveFrom: windowRange.from,
          effectiveTo: windowRange.to,
          payload,
          reason,
          source: 'MANUAL',
          at: Date.now(),
        },
        token,
      )
      setMessage(
        result.ok
          ? `DRAFT 已提交：${result.data?.factId ?? ''}（status=${result.data?.status ?? 'DRAFT'}；需**不同主体**独立确认后才可能影响 OEE 就绪）`
          : `${result.error?.businessCode ?? `HTTP ${result.status}`}：${result.error?.message ?? '提交被拒绝'}`,
      )
      await load()
    } finally {
      setBusy(false)
    }
  }

  return (
    <Panel title={`生产业务数据准备（${equipmentId}）`}>
      <TokenInput token={token} onChange={setToken} />
      <div className="mt-2 text-[10.5px] text-muted">
        所有输入都通过 <span className="mono">POST /api/v1/business/facts</span> 写入事实账本，提交后为 <b>DRAFT</b>；
        必须由<b>不同主体</b>独立确认（职责分离由服务端判定）后才可能影响 OEE 就绪。界面不计算 OEE。
      </div>
      <div className="mt-2 grid grid-cols-1 gap-2 md:grid-cols-4">
        <label className="text-[11.5px] text-muted">
          事实类型
          <select
            className="mt-1 w-full rounded-md border border-edge bg-base-900 px-2 py-1.5 text-[11.5px] text-slate-200"
            value={kind}
            onChange={(event) => {
              setKind(event.target.value)
              setPayloadText(PREP_TEMPLATES[event.target.value] ?? '{}')
            }}
          >
            <option value="shift.occurrence">shift.occurrence（班次实例）</option>
            <option value="ideal.cycle">ideal.cycle（理想节拍）</option>
            <option value="production.context">production.context（生产上下文/工单）</option>
            <option value="quality.count">quality.count（质量计数）</option>
            <option value="operating.state">operating.state（运行状态：RUNNING/IDLE/STOPPED/FAULT）</option>
            <option value="downtime.reason">downtime.reason（停机原因）</option>
          </select>
        </label>
        <label className="text-[11.5px] text-muted">
          生效起点（ms，留空=8h 前）
          <input
            className="mt-1 w-full rounded-md border border-edge bg-base-900 px-2 py-1.5 text-[11.5px] text-slate-200"
            value={fromMs}
            onChange={(event) => setFromMs(event.target.value)}
            placeholder="例如 1767225600000"
          />
        </label>
        <label className="text-[11.5px] text-muted">
          生效终点（ms，留空=现在）
          <input
            className="mt-1 w-full rounded-md border border-edge bg-base-900 px-2 py-1.5 text-[11.5px] text-slate-200"
            value={toMs}
            onChange={(event) => setToMs(event.target.value)}
            placeholder="例如 1767254400000"
          />
        </label>
        <label className="text-[11.5px] text-muted">
          录入理由（写入审计）
          <input
            className="mt-1 w-full rounded-md border border-edge bg-base-900 px-2 py-1.5 text-[11.5px] text-slate-200"
            value={reason}
            onChange={(event) => setReason(event.target.value)}
          />
        </label>
      </div>
      <PrepFields kind={kind} value={payloadText} onChange={setPayloadText} />
      <details className="mt-2 rounded-md border border-edge bg-base-950 px-2 py-1">
        <summary className="cursor-pointer text-[10.5px] text-muted">工程师高级：直接编辑 payload JSON（常规操作不需要）</summary>
        <textarea
          className="mt-1 h-24 w-full rounded-md border border-edge bg-base-900 p-2 font-mono text-[11px] text-slate-200"
          value={payloadText}
          onChange={(event) => setPayloadText(event.target.value)}
        />
      </details>
      {canSubmit ? null : (
        <div className="mt-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-1.5 text-[11px] text-amber-200" data-testid="write-denied-fact.submit">
          当前账号在该设备上没有 recorder 角色：事实提交按钮已禁用（服务端仍会再次校验并拒绝越权请求）。
        </div>
      )}
      <div className="mt-2 flex items-center gap-2">
        <button
          className="rounded-md border border-edge px-2.5 py-1 text-[11.5px] text-slate-200 hover:bg-white/5 disabled:opacity-40"
          disabled={busy || !canSubmit || (!cookieMode && token.length === 0)}
          onClick={() => void submit()}
        >
          提交 DRAFT
        </button>
        <button className="rounded-md border border-edge px-2.5 py-1 text-[11.5px] text-slate-300 hover:bg-white/5" disabled={busy} onClick={() => void load()}>
          刷新事实
        </button>
        <span className="text-[10.5px] text-muted">窗口 [{formatMs(windowRange.from)} → {formatMs(windowRange.to)})</span>
      </div>
      {message !== null && <div className="mt-2 rounded-md border border-edge bg-base-900 px-2 py-1.5 text-[11.5px] text-slate-200">{message}</div>}
      <div className="mt-2 max-h-[220px] overflow-auto rounded-md border border-edge">
        {facts.length === 0 ? (
          <Empty>窗口内暂无事实（按需录入；DRAFT 需独立确认）</Empty>
        ) : (
          <ul className="divide-y divide-edge/60 text-[11px]">
            {facts.map((fact) => (
              <li key={fact.factId} className="px-2 py-1.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-slate-200">{factLabel(fact.kind)}</span>
                  <Badge tone={fact.status === 'CONFIRMED' ? 'ok' : fact.status === 'REJECTED' ? 'danger' : 'warn'}>{fact.status}</Badge>
                  <span className="text-[10.5px] text-muted">{factSummary(fact)}</span>
                </div>
                <div className="text-[10px] text-muted">
                  提交 {fact.recordedBy} · {formatMs(fact.recordedAt)} ／ 确认 {fact.confirmedBy ?? '—'} ·{' '}
                  {fact.confirmedAt === null ? '—' : formatMs(fact.confirmedAt)}
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Panel>
  )
}

/* ------------------------------------------------------------------ */
/* P012/W1：周期确认（正式产量唯一入口）                               */
/* ------------------------------------------------------------------ */

export function CycleConfirmationPanel({ equipmentId }: { equipmentId: string }) {
  const authz = useAuthz()
  const canConfirm = authz.ready && authz.can('cycle.confirm', equipmentId)
  const [token, setToken] = useBusinessToken()
  const cookieMode = useBusinessCookieMode()
  const [candidates, setCandidates] = useState<CycleCandidateDto[]>([])
  const [mappings, setMappings] = useState<CountMappingDto[]>([])
  const [rejected, setRejected] = useState<{ derivedKey: string; revision: number; code: string }[]>([])
  const [selected, setSelected] = useState<string[]>([])
  const [mappingKey, setMappingKey] = useState('')
  const [reason, setReason] = useState('周期确认（产品页面人工确认，写入正式产量）')
  const [message, setMessage] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const windowRange = useMemo(() => {
    const to = Date.now()
    return { from: to - 24 * 3_600_000, to }
  }, [])

  const load = useCallback(async () => {
    if (!token && !cookieMode) {
      setMessage('缺少业务凭据：周期确认需要认证（cycle.confirm + 设备 scope）')
      return
    }
    const result = await getCycleCandidates(equipmentId, { fromMs: windowRange.from, toMs: windowRange.to, at: Date.now() }, token)
    if (result.ok) {
      setCandidates(result.data?.candidates ?? [])
      setMappings(result.data?.mappings ?? [])
      setRejected(result.data?.rejected ?? [])
      // 注意：成功后**不清空 message**——否则会立刻抹掉刚完成的确认结果（P012/W1-E4 根因之一）
    } else {
      setMessage(`${result.error?.businessCode ?? `HTTP ${result.status}`}：${result.error?.message ?? '候选查询被拒绝'}`)
    }
  }, [equipmentId, token, windowRange.from, windowRange.to])

  useEffect(() => {
    // 正式 Cookie 模式下 token 为空，但必须照常加载（会话由统一 API Client 携带）
    if (token.length > 0 || cookieMode) void load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, cookieMode])

  const confirm = async () => {
    const mapping = mappings.find((entry) => `${entry.mappingId}@${entry.version}` === mappingKey)
    if (!mapping) {
      setMessage('请选择一条已批准的计数映射（mappingRef 只能引用已批准映射，界面不得自行声明数量）')
      return
    }
    if (selected.length === 0) {
      setMessage('请至少选择一个已持久化的周期候选')
      return
    }
    const refs = candidates
      .filter((candidate) => selected.includes(`${candidate.derivedKey}@r${candidate.revision}`))
      .map((candidate) => ({ derivedKey: candidate.derivedKey, revision: candidate.revision }))
    setBusy(true)
    try {
      const result = await confirmProductionCount(
        {
          equipmentId,
          window: { from: windowRange.from, to: windowRange.to },
          candidateRefs: refs,
          mappingRef: { mappingId: mapping.mappingId, version: mapping.version, countSlotId: mapping.countSlotId },
          reason,
          at: Date.now(),
        },
        token,
      )
      // 先刷新候选，再写结果提示：保证刷新不会把"已确认/被拒绝"的结果覆盖掉
      setSelected([])
      await load()
      setMessage(
        result.ok
          ? `已确认：产量 +${String((result.data as { quantity?: number } | undefined)?.quantity ?? '—')}（写入正式产量，服务端按映射与候选重算）`
          : `${result.error?.businessCode ?? `HTTP ${result.status}`}：${result.error?.message ?? '确认被拒绝'}`,
      )
    } finally {
      setBusy(false)
    }
  }

  return (
    <Panel title={`周期确认 · 正式产量（${equipmentId}）`}>
      <TokenInput token={token} onChange={setToken} />
      <div className="mt-2 text-[10.5px] text-muted">
        正式产量只经周期确认产生：候选来自已持久化的工艺派生结果（最新版本），
        数量由<b>已批准计数映射</b>决定；请求不得携带数量，未经确认的周期不计入产量。
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <button className="rounded-md border border-edge px-2.5 py-1 text-[11.5px] text-slate-300 hover:bg-white/5" disabled={busy} onClick={() => void load()}>
          刷新候选
        </button>
        <select
          data-testid="cycle-mapping-select"
          className="rounded-md border border-edge bg-base-900 px-2 py-1 text-[11.5px] text-slate-200"
          value={mappingKey}
          onChange={(event) => setMappingKey(event.target.value)}
        >
          <option value="">选择已批准计数映射…</option>
          {mappings.map((mapping) => (
            <option key={`${mapping.mappingId}@${mapping.version}`} value={`${mapping.mappingId}@${mapping.version}`}>
              {mapping.mappingId}@{mapping.version} · {mapping.quantityPerCandidate} {mapping.unit}/周期 · 批准 {mapping.approvedBy ?? '—'}
            </option>
          ))}
        </select>
        <input
          className="min-w-[220px] flex-1 rounded-md border border-edge bg-base-900 px-2 py-1 text-[11.5px] text-slate-200"
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          placeholder="确认理由（写入事实与审计）"
        />
        <button
          data-testid="cycle-confirm-submit"
          className="rounded-md border border-edge px-2.5 py-1 text-[11.5px] text-slate-200 hover:bg-white/5 disabled:opacity-40"
          disabled={busy || !canConfirm || (!cookieMode && token.length === 0)}
          onClick={() => void confirm()}
        >
          确认所选周期（{selected.length}）
        </button>
      </div>
      {canConfirm ? null : (
        <div className="mt-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-1.5 text-[11px] text-amber-200" data-testid="write-denied-cycle.confirm">
          当前账号在该设备上没有 confirmer 角色：周期确认按钮已禁用（服务端仍会再次校验并拒绝越权请求）。
        </div>
      )}
      {message !== null && <div className="mt-2 rounded-md border border-edge bg-base-900 px-2 py-1.5 text-[11.5px] text-slate-200">{message}</div>}
      {mappings.length === 0 && (
        <div className="mt-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-1.5 text-[11px] text-amber-200">
          未发现适用于该设备的<b>已批准计数映射</b>（<span className="mono">business_count_mapping</span>）：周期确认无法进行，
          需要先由治理流程发布映射并批准。这是服务端契约要求（数量只能来自已批准映射），界面不提供"直接填数量"的旁路。
        </div>
      )}
      <div className="mt-2 max-h-[240px] overflow-auto rounded-md border border-edge">
        {candidates.length === 0 ? (
          <Empty>窗口内没有已持久化的周期候选（缺少派生数据时不会产生正式产量，界面不伪造周期）</Empty>
        ) : (
          <table className="w-full text-[11px]">
            <thead>
              <tr className="text-muted">
                <th className="px-2 py-1 text-left">选择</th>
                <th className="px-2 py-1 text-left">派生键</th>
                <th className="px-2 py-1 text-left">revision</th>
                <th className="px-2 py-1 text-left">区间</th>
                <th className="px-2 py-1 text-left">计数值</th>
                <th className="px-2 py-1 text-left">状态</th>
              </tr>
            </thead>
            <tbody>
              {candidates.map((candidate, index) => {
                const key = `${candidate.derivedKey}@r${candidate.revision}`
                return (
                  <tr key={key} className="border-t border-edge/60">
                    <td className="px-2 py-1">
                      <input
                        data-testid={`cycle-candidate-${index}`}
                        type="checkbox"
                        checked={selected.includes(key)}
                        onChange={(event) =>
                          setSelected((prev) => (event.target.checked ? [...prev, key] : prev.filter((entry) => entry !== key)))
                        }
                      />
                    </td>
                    <td className="mono px-2 py-1">{candidate.derivedKey.slice(-16)}</td>
                    <td className="px-2 py-1">r{candidate.revision}</td>
                    <td className="px-2 py-1 text-muted">{formatMs(candidate.startAtMs)} → {formatMs(candidate.endAtMs)}</td>
                    <td className="px-2 py-1">{candidate.countCandidate ?? '—'}</td>
                    <td className="px-2 py-1 text-muted">{candidate.lifecycleStatus}/{candidate.evaluationStatus}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}
      </div>
      {rejected.length > 0 && (
        <div className="mt-2 text-[10.5px] text-amber-300">
          完整性校验未通过而未列出的候选：{rejected.map((entry) => `${entry.derivedKey.slice(-10)}@r${entry.revision}（${entry.code}）`).join('、')}
        </div>
      )}
    </Panel>
  )
}
