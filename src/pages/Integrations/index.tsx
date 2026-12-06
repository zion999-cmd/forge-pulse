/**
 * P012 / W2-3 · 系统集成工作区（只读可视化）
 *
 * 已核实的后端能力（server/src/api/business.ts）：
 *  - GET  /api/v1/integrations/<source>/health  —— 来源健康
 *  - GET  /api/v1/integrations/<source>/events  —— 导入事件/收据（按时间窗口）
 *  - POST /api/v1/integrations/reconcile        —— 对账（写操作；本页不提供执行入口）
 *
 * **后端目前没有**：外部来源清单接口、导入收据历史查询接口、对账结果持久化查询接口。
 * 因此本页要求手工输入来源标识，并如实标注缺口，不虚构来源列表或历史结果。
 */
import { useState } from 'react'
import { apiRequest } from '../../services/apiClient'
import { Badge, Empty, Panel } from '../../components/ui'

interface HealthResult {
  source?: string
  status?: string
  lastSuccessAt?: number | null
  lastFailureAt?: number | null
  consecutiveFailures?: number
  lastErrorCode?: string | null
}
interface EventRow {
  receiptId?: string
  sourceRef?: string
  status?: string
  receivedAt?: number
  digest?: string
  errorCode?: string | null
}

export function IntegrationsPage() {
  const [source, setSource] = useState('')
  const [busy, setBusy] = useState(false)
  const [health, setHealth] = useState<HealthResult | null>(null)
  const [events, setEvents] = useState<EventRow[]>([])
  const [error, setError] = useState<{ kind: string; message: string; code?: string } | null>(null)
  const [queried, setQueried] = useState(false)

  const query = async () => {
    if (source.trim().length === 0) { setError({ kind: 'input', message: '请填写来源标识（后端未提供来源清单接口）' }); return }
    setBusy(true); setError(null); setHealth(null); setEvents([]); setQueried(true)
    const id = encodeURIComponent(source.trim())
    const now = Date.now()
    const h = await apiRequest<HealthResult>(`/api/v1/integrations/${id}/health`)
    if (!h.ok) {
      const code = (h.error as { businessCode?: string } | null)?.businessCode
      setError({
        kind: h.status === 401 ? 'unauthenticated' : h.status === 403 ? 'forbidden' : h.status === 0 ? 'network' : 'error',
        message: h.error?.message ?? `HTTP ${h.status}`,
        ...(code ? { code } : {}),
      })
      setBusy(false)
      return
    }
    setHealth(h.data)
    const e = await apiRequest<{ events?: EventRow[] }>(`/api/v1/integrations/${id}/events?from=${now - 7 * 86_400_000}&to=${now}&at=${now}`)
    if (e.ok) setEvents(e.data?.events ?? [])
    setBusy(false)
  }

  return (
    <div className="grid gap-3" data-testid="integrations-workspace">
      <Panel title="系统集成（只读）" right={<Badge tone="muted">P011 Adapter</Badge>}>
        <div className="text-[11.5px] text-muted">
          复用既有 Integration Adapter 与对账能力。本页**只读**：不执行导入、不执行对账、不连接外部生产系统。
        </div>
        <div className="mt-2 flex flex-wrap items-end gap-2">
          <label className="text-[11.5px] text-muted">
            来源标识（source）
            <input
              data-testid="integration-source"
              className="mt-1 w-[240px] rounded-md border border-edge bg-base-900 px-2 py-1.5 text-[11.5px] text-slate-200"
              value={source}
              onChange={(event) => setSource(event.target.value)}
              placeholder="如 mes / erp / external-adapter@1"
            />
          </label>
          <button
            type="button"
            data-testid="integration-query"
            className="rounded-md border border-edge px-2.5 py-1 text-[11.5px] text-slate-200 hover:bg-white/5 disabled:opacity-40"
            disabled={busy}
            onClick={() => void query()}
          >
            {busy ? '查询中…' : '查询来源健康与导入事件'}
          </button>
        </div>

        <div className="mt-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-1.5 text-[10.5px] text-amber-200">
          后端缺口（已核实）：**没有**外部来源清单接口、**没有**导入收据历史查询接口、**没有**对账结果持久化查询。
          本页因此需要手工输入来源标识，且仅展示 `health` 与窗口内 `events`（收据）真实返回。
        </div>

        {error ? (
          <div className="mt-2 rounded-md border border-edge bg-base-900 px-2 py-1.5 text-[11px] text-amber-200" data-testid="integration-error">
            {error.kind === 'unauthenticated' ? '会话已失效（401）：请重新登录' : null}
            {error.kind === 'forbidden' ? '权限不足（403）：无权读取该来源' : null}
            {error.kind === 'network' ? '服务不可达：' : null}
            {error.kind === 'input' ? '' : null}
            {error.kind === 'error' ? '来源不可达或被拒绝：' : null}
            {error.code ? ` [${error.code}] ` : ' '}{error.message}
          </div>
        ) : null}

        {queried && !error ? (
          health === null ? <Empty>来源返回空健康状态</Empty> : (
            <div className="mt-2 grid gap-2 md:grid-cols-2">
              <div className="rounded-md border border-edge px-2 py-1.5 text-[11.5px]" data-testid="integration-health">
                <div className="text-muted">来源健康</div>
                <div className="mt-1 flex flex-wrap items-center gap-2">
                  <span className="text-slate-200">{health.source ?? source}</span>
                  <Badge tone={health.status === 'HEALTHY' ? 'ok' : health.status === 'DEGRADED' ? 'warn' : 'danger'}>{health.status ?? 'UNKNOWN'}</Badge>
                  <span className="text-[10.5px] text-muted">连续失败 {health.consecutiveFailures ?? 0}</span>
                </div>
                <div className="mt-1 text-[10.5px] text-muted">
                  最近成功：{health.lastSuccessAt ? new Date(health.lastSuccessAt).toLocaleString() : '暂无数据'} ·
                  最近失败：{health.lastFailureAt ? new Date(health.lastFailureAt).toLocaleString() : '无'}
                  {health.lastErrorCode ? ` · 错误码 ${health.lastErrorCode}` : ''}
                </div>
              </div>
              <div className="rounded-md border border-edge px-2 py-1.5 text-[11.5px]" data-testid="integration-events">
                <div className="text-muted">导入收据（最近 7 天，{events.length} 条）</div>
                {events.length === 0 ? (
                  <div className="mt-1 text-[10.5px] text-muted">窗口内无导入收据（后端无历史查询接口，仅能按窗口读取）</div>
                ) : (
                  <ul className="mt-1 max-h-[200px] divide-y divide-edge/60 overflow-auto text-[10.5px]">
                    {events.map((row, index) => (
                      <li key={`${row.receiptId ?? row.sourceRef ?? 'row'}-${index}`} className="py-1">
                        <span className="mono text-muted">{String(row.receiptId ?? row.sourceRef ?? '').slice(-12)}</span>{' '}
                        <Badge tone={row.status === 'ACCEPTED' ? 'ok' : row.status === 'REJECTED' ? 'danger' : 'muted'}>{row.status ?? '?'}</Badge>{' '}
                        <span className="text-muted">{row.receivedAt ? new Date(row.receivedAt).toLocaleString() : ''}</span>
                        {row.errorCode ? <span className="text-amber-300"> {row.errorCode}</span> : null}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          )
        ) : null}
      </Panel>
    </div>
  )
}
