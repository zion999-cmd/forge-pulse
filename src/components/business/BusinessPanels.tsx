/**
 * P011 W3 · 正式业务面板（全部数据来自正式业务 API，前端不做任何业务计算）
 *
 *  - `SourceBadges`：模拟数据 · 真实 Modbus TCP 协议 · 未经现场验证（来源/验证/事件实际来源三个独立概念）
 *  - `OeePanel`：A/P/Q 正式结果 + 四态 readiness + reasonCodes + 历史评价 + ORIGINAL Replay
 *  - `FactPanel`：业务事实列表 + DRAFT 录入 + 独立确认/拒绝（复用 B3 权限与 B7 API）
 *  - `ConfigRuntimeStatus`：W2 运行配置版本/摘要/生效区间/待执行计划/最近失败/Collector 重载状态
 *  - `DeliveryDiagnosticsPanel`：采集健康、投递异常、数据质量、缺口
 *
 * 纪律：缺数据 → 展示 UNKNOWN / INSUFFICIENT_DATA / 错误原因，**不填造指标**。
 */

import { useCallback, useEffect, useMemo, useState } from 'react'
import { Badge, Empty, Kpi, Panel } from '../ui'
import {
  getConfigRuntime,
  getCycles,
  getDeliveryDiagnostics,
  getEquipmentList,
  getEquipmentState,
  getFacts,
  getHealth,
  getOeeHistory,
  getOeeLatest,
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

export function useBusinessToken(): [string, (value: string) => void] {
  const [token, setToken] = useState<string>(() => localStorage.getItem(TOKEN_KEY) ?? '')
  const update = (value: string) => {
    setToken(value)
    localStorage.setItem(TOKEN_KEY, value)
  }
  return [token, update]
}

function TokenInput({ token, onChange }: { token: string; onChange: (value: string) => void }) {
  return (
    <label className="text-[11.5px] text-muted">
      业务凭据（Bearer Token，仅存本机 localStorage；权限/审计由服务端判定）
      <input
        className="mt-1 w-full rounded-md border border-edge bg-base-900 px-2 py-1.5 text-[11.5px] text-slate-200"
        value={token}
        onChange={(event) => onChange(event.target.value)}
        placeholder="fp_..."
      />
    </label>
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
      key: entry.key,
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

export function OeePanel({ equipmentIds, windowMs = 3_600_000 }: { equipmentIds: string[]; windowMs?: number }) {
  const [token, setToken] = useBusinessToken()
  const [equipmentId, setEquipmentId] = useState(equipmentIds[0] ?? 'press01')
  const [latest, setLatest] = useState<OeeEvaluationDto | null>(null)
  const [history, setHistory] = useState<OeeEvaluationDto | null>(null)
  const [replay, setReplay] = useState<Record<string, unknown> | null>(null)
  const [message, setMessage] = useState<string | null>(null)

  const window = useMemo(() => {
    const toMs = Date.now()
    return { fromMs: toMs - windowMs, toMs, at: toMs }
  }, [windowMs])

  const load = useCallback(async () => {
    if (!token) {
      setMessage('缺少业务凭据：正式 OEE 查询需要认证（fact.read + 设备 scope）')
      return
    }
    const result = await getOeeLatest(equipmentId, window, token)
    if (result.ok) {
      setLatest(result.data)
      setMessage(null)
    } else {
      setLatest((result.data as OeeEvaluationDto | null) ?? null)
      setMessage(`${result.error?.businessCode ?? `HTTP ${result.status}`}：${result.error?.message ?? '查询失败'}`)
    }
    const hist = await getOeeHistory(equipmentId, window, token)
    if (hist.ok) setHistory(hist.data)
  }, [equipmentId, token, window])

  useEffect(() => {
    void load()
  }, [load])

  const metrics = metricList(latest)
  const readinessTone = (value: string) => (value === 'READY' ? 'ok' : value === 'ESTIMATED' ? 'warn' : 'danger')

  return (
    <Panel title="正式 OEE（P010 后端评价）">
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
            <div key={metric.key} className="rounded-md border border-edge bg-base-900 px-2 py-1.5">
              <div className="flex items-center justify-between text-[11px] text-muted">
                <span>{metric.label}</span>
                <Badge tone={readinessTone(metric.readiness)}>{metric.readiness}</Badge>
              </div>
              <div className="mt-1 text-[18px] font-semibold text-slate-100">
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
            {history.history.slice(0, 10).map((entry) => (
              <li key={entry.evaluationId} className="flex items-center justify-between gap-2 px-2 py-1">
                <span className="truncate text-slate-300">
                  {new Date(entry.evaluationAt).toLocaleString()} · {entry.evaluationId.slice(-8)}
                </span>
                <button
                  className="shrink-0 rounded-md border border-edge px-2 py-0.5 text-[10.5px] text-slate-300 hover:bg-white/5"
                  onClick={async () => {
                    const result = await replayEvaluation(entry.evaluationId, { at: Date.now() }, token)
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
  const [token, setToken] = useBusinessToken()
  const [facts, setFacts] = useState<BusinessFactDto[]>([])
  const [message, setMessage] = useState<string | null>(null)
  const [kind, setKind] = useState('production.context')
  const [quantity, setQuantity] = useState('')
  const [busy, setBusy] = useState(false)

  const window = useMemo(() => {
    const toMs = Date.now()
    return { fromMs: toMs - 24 * 3_600_000, toMs, at: toMs }
  }, [])

  const load = useCallback(async () => {
    if (!token) {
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
          reason: 'W3 看板人工录入（DRAFT，需独立确认）',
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
    setBusy(true)
    try {
      const body = { at: Date.now(), chainFactId: fact.factId, reason: action === 'confirm' ? 'W3 看板独立确认（已核对证据）' : 'W3 看板拒绝（证据不足）' }
      const result = action === 'confirm' ? await confirmFact(fact.factId, body, token) : await rejectFact(fact.factId, body, token)
      setMessage(
        result.ok
          ? `${action === 'confirm' ? '已确认' : '已拒绝'}：${fact.factId}（服务端独立判定职责分离与权限）`
          : `${result.error?.businessCode ?? `HTTP ${result.status}`}：${result.error?.message ?? '操作被拒绝'}`,
      )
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
            disabled={busy || token.length === 0}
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
            {facts.map((fact) => (
              <li key={fact.factId} className="flex items-center justify-between gap-2 px-2 py-1.5">
                <div className="min-w-0">
                  <div className="truncate text-slate-200">
                    {fact.kind} <span className="text-muted">r{fact.revision}</span> <Badge tone={fact.status === 'CONFIRMED' ? 'ok' : 'warn'}>{fact.status}</Badge>
                  </div>
                  <div className="truncate text-[10.5px] text-muted">
                    {new Date(fact.recordedAt).toLocaleString()} · {fact.factId.slice(-10)} · subject={fact.subject}
                  </div>
                </div>
                {fact.status === 'DRAFT' && (
                  <div className="flex shrink-0 gap-1">
                    <button
                      className="rounded-md border border-edge px-2 py-0.5 text-[10.5px] text-slate-300 hover:bg-white/5 disabled:opacity-40"
                      disabled={busy}
                      onClick={() => void decide(fact, 'confirm')}
                    >
                      确认
                    </button>
                    <button
                      className="rounded-md border border-edge px-2 py-0.5 text-[10.5px] text-slate-300 hover:bg-white/5 disabled:opacity-40"
                      disabled={busy}
                      onClick={() => void decide(fact, 'reject')}
                    >
                      拒绝
                    </button>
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
  const [runtime, setRuntime] = useState<ConfigRuntimeDto | null>(null)
  const [message, setMessage] = useState<string | null>(null)

  const load = useCallback(async () => {
    if (!token) {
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
    <Panel title="配置发布状态（W2 实际运行态）">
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
