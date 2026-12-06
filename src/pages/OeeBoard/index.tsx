/**
 * 工厂 OEE 看板（演示与正式通用）
 *
 * 纪律：
 *  - 所有数值来自服务端正式 OEE 评价接口（`/oee-evaluations`），**前端不做任何计算或补值**；
 *  - 数据不足时显示「数据不足」与原因，绝不显示伪造的比例；
 *  - 只做展示与窗口切换，不提供任何写入能力。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Panel, Empty, Badge } from '../../components/ui'
import { useBusinessCookieMode, useBusinessToken } from '../../components/business/BusinessPanels'
import { getOeeHistory, getOeeLatestAny, type OeeEvaluationDto } from '../../services/liveApi'

const DEVICES: readonly { id: string; label: string }[] = [
  { id: 'press01', label: '压力机 01' },
  { id: 'press02', label: '压力机 02' },
  { id: 'press03', label: '压力机 03' },
  { id: 'welder01', label: '对焊机 01' },
]

const METRIC_KEYS = [
  { key: 'availability', label: '时间稼动率 A', short: 'A' },
  { key: 'performance', label: '性能效率 P', short: 'P' },
  { key: 'quality', label: '质量合格率 Q', short: 'Q' },
  { key: 'oee', label: 'OEE', short: 'OEE' },
] as const

interface DeviceCell {
  deviceId: string
  label: string
  status: string
  values: Record<string, number | null>
  reason: string | null
  history: { evaluationAt: number; oee: number | null }[]
  evalWindow: { fromMs: number; toMs: number } | null
  evalAt: number
}

/** 窗口格式化：到毫秒（避免两秒窗口显示成相同起止时间） */
function formatWindow(window: { fromMs: number; toMs: number }): string {
  const fmt = (ms: number): string => {
    const date = new Date(ms)
    const pad = (value: number, size = 2): string => String(value).padStart(size, '0')
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`
  }
  return `${fmt(window.fromMs)} → ${fmt(window.toMs)}`
}

const pct = (value: number | null): string => (value === null ? '—' : `${(value * 100).toFixed(1)}%`)

function readMetric(evaluation: OeeEvaluationDto | null, key: string): { value: number | null; readiness: string; reasons: string[] } {
  if (!evaluation?.metrics) return { value: null, readiness: 'INSUFFICIENT_DATA', reasons: [] }
  const metrics = evaluation.metrics
  const list = Array.isArray(metrics)
    ? metrics
    : Object.entries(metrics).map(([metricKey, entry]) => ({ metricKey, ...(entry as unknown as Record<string, unknown>) }))
  const found = list.find((entry) => {
    const record = entry as { metricKey?: string; key?: string }
    return (record.metricKey ?? record.key) === key
  }) as { value?: number | null; readiness?: string; reasonCodes?: string[] } | undefined
  if (!found) return { value: null, readiness: 'INSUFFICIENT_DATA', reasons: [] }
  return { value: found.value ?? null, readiness: found.readiness ?? 'INSUFFICIENT_DATA', reasons: found.reasonCodes ?? [] }
}

const REASON_TEXT: Record<string, string> = {
  MISSING_OPERATING_STATE: '缺少已确认的设备运行状态',
  MISSING_PRODUCTION_COUNT: '缺少已确认的正式产量',
  MISSING_IDEAL_CYCLE: '缺少已批准的标准节拍',
  MISSING_QUALITY_COUNT: '缺少已确认的质量数量',
  MISSING_SHIFT: '缺少已确认的班次',
  WINDOW_NOT_COVERED: '评价窗口未被事实完整覆盖',
}

export function OeeBoardPage() {
  const [token] = useBusinessToken()
  const cookieMode = useBusinessCookieMode()
  /* 数据口径固定为"最近一次正式评价"：保留 2 小时作为趋势检索半径，不做无效筛选 */
  const [windowMs] = useState(2 * 3_600_000)
  const [cells, setCells] = useState<DeviceCell[]>([])
  const [loading, setLoading] = useState(false)
  const [message, setMessage] = useState<string | null>(null)

  const load = useCallback(async () => {
    if (!token && !cookieMode) {
      setMessage('当前未登录：OEE 指标来自正式评价接口，需要登录后查看（演示环境尚未提供只读演示会话，故此页仅显示说明）')
      setCells([])
      return
    }
    setLoading(true)
    const at = Date.now()
    // 检索"最近一次正式评价"（不把检索范围当成评价区间；窗口由服务端如实返回）
    const next: DeviceCell[] = []
    for (const device of DEVICES) {
      const latest = await getOeeLatestAny(device.id, { at }, token)
      if (!latest.ok) {
        next.push({
          deviceId: device.id,
          label: device.label,
          status: latest.status === 403 ? 'NO_PERMISSION' : 'UNAVAILABLE',
          values: {},
          evalWindow: null,
          evalAt: 0,
          reason:
            latest.status === 403
              ? '当前账号无权读取该设备'
              : latest.status === 401
                ? '会话已失效，请重新登录'
                : (latest.error?.message ?? '评价服务不可用'),
          history: [],
        })
        continue
      }
      let evaluation = latest.data
      let oee = readMetric(evaluation, 'oee')
      // 服务端 DTO 实际字段为 {from,to}（历史类型写作 fromMs/toMs），两者都兼容
      const rawWindow = (latest.data?.window ?? null) as { fromMs?: number; toMs?: number; from?: number; to?: number } | null
      const evalWindow = rawWindow === null
        ? null
        : { fromMs: Number(rawWindow.fromMs ?? rawWindow.from ?? 0), toMs: Number(rawWindow.toMs ?? rawWindow.to ?? 0) }
      // evaluationAt 在服务端返回的 metrics[] 条目里（不冒充检索时刻）
      const metricsRaw = (latest.data?.metrics ?? null) as unknown
      const firstMetric = Array.isArray(metricsRaw)
        ? (metricsRaw[0] as { evaluationAt?: number } | undefined)
        : (Object.values(metricsRaw ?? {})[0] as { evaluationAt?: number } | undefined)
      const evalAt = Number((latest.data as { evaluationAt?: number } | null)?.evaluationAt ?? firstMetric?.evaluationAt ?? 0)
      const history = evalWindow
        ? await getOeeHistory(device.id, { fromMs: Number(evalWindow.fromMs ?? 0), toMs: Number(evalWindow.toMs ?? 0), at }, token)
        : { ok: false as const, status: 404, data: null, error: undefined }
      const histEntries = (history.ok ? (history.data?.history ?? []) : []) as Array<{ metricKey?: string; key?: string; value?: number | null; evaluationAt?: number }>
      const trend = histEntries
        .filter((entry) => (entry.metricKey ?? entry.key) === 'oee')
        .map((entry) => ({ evaluationAt: Number(entry.evaluationAt ?? 0), oee: entry.value ?? null }))
      next.push({
        deviceId: device.id,
        label: device.label,
        status: String((evaluation as { status?: string }).status ?? oee.readiness),
        values: {
          availability: readMetric(evaluation, 'availability').value,
          performance: readMetric(evaluation, 'performance').value,
          quality: readMetric(evaluation, 'quality').value,
          oee: oee.value,
        },
        reason:
          oee.readiness === 'READY'
            ? null
            : oee.reasons.length > 0
              ? oee.reasons.map((code) => REASON_TEXT[code] ?? code).join('、')
              : '该窗口暂无已持久化的正式评价（需要在生产业务中完成录入与独立确认后重新评价）',
        history: trend,
        evalWindow,
        evalAt,
      })
    }
    setCells(next)
    setMessage(null)
    setLoading(false)
  }, [cookieMode, token, windowMs])

  useEffect(() => {
    void load()
  }, [load])

  const comparable = useMemo(() => cells.filter((cell) => typeof cell.values.oee === 'number'), [cells])
  const best = useMemo(
    () => (comparable.length === 0 ? null : Math.max(...comparable.map((cell) => cell.values.oee ?? 0))),
    [comparable],
  )

  return (
    <div className="space-y-3" data-testid="oee-board">
      <Panel
        title="OEE 看板"
        right={
          <div className="flex items-center gap-1.5">
            <span className="rounded-md border border-edge px-2 py-1 text-[11px] text-muted">最近一次正式评价</span>
            <button
              data-testid="oee-board-refresh"
              className="rounded-md border border-edge px-2 py-1 text-[11.5px] text-slate-300 hover:bg-white/5"
              onClick={() => void load()}
            >
              刷新
            </button>
          </div>
        }
      >
        <div className="mb-2 text-[11.5px] text-muted">
          指标由服务端正式 OEE 评价产出（展示每台设备最近一次已持久化的评价，含其真实评价窗口与时长）；
          未就绪时只显示原因，不显示估算比例。{loading ? ' 正在查询…' : ''}
        </div>
        {message !== null && (
          <div className="mb-2 rounded-md border border-edge bg-base-900 px-2 py-1.5 text-[11.5px] text-amber-200/90" data-testid="oee-board-message">
            {message}
          </div>
        )}
        <div className="grid gap-2 md:grid-cols-2 xl:grid-cols-4">
          {cells.map((cell) => (
            <div key={cell.deviceId} className="rounded-lg border border-edge bg-base-900/60 p-2.5" data-testid={`oee-board-device-${cell.deviceId}`}>
              <div className="flex items-center justify-between">
                <span className="text-[12.5px] font-medium text-slate-200">{cell.label}</span>
                <Badge tone={cell.status === 'READY' ? 'ok' : cell.status === 'NO_PERMISSION' ? 'danger' : 'muted'}>
                  {cell.status === 'READY' ? '已就绪' : cell.status === 'NO_PERMISSION' ? '无权读取' : '数据不足'}
                </Badge>
              </div>
              <div className="mt-2 space-y-1.5">
                {METRIC_KEYS.map((metric) => {
                  const value = cell.values[metric.key] ?? null
                  return (
                    <div key={metric.key}>
                      <div className="flex items-center justify-between text-[11px] text-muted">
                        <span>{metric.label}</span>
                        <span className="mono text-slate-200">{pct(value)}</span>
                      </div>
                      <div className="mt-0.5 h-1.5 w-full overflow-hidden rounded bg-white/5">
                        <div
                          className={`h-full ${metric.key === 'oee' ? 'bg-accent' : 'bg-accent/50'}`}
                          style={{ width: `${value === null ? 0 : Math.max(0, Math.min(100, value * 100))}%` }}
                        />
                      </div>
                    </div>
                  )
                })}
              </div>
              <div className="mt-1.5 text-[10px] text-muted" data-testid={`oee-board-window-${cell.deviceId}`}>
                {cell.evalWindow === null
                  ? '评价窗口：暂无'
                  : `评价窗口 ${formatWindow(cell.evalWindow)}（时长 ${((cell.evalWindow.toMs - cell.evalWindow.fromMs) / 1000).toFixed(2)}s）· 评价时间 ${new Date(cell.evalAt).toLocaleString('zh-CN', { hour12: false })}`}
              </div>
              {typeof cell.values.oee === 'number' && cell.values.oee > 1 && (
                <div className="mt-1.5 rounded border border-amber-400/30 bg-amber-400/10 px-1.5 py-1 text-[10.5px] text-amber-200" data-testid={`oee-board-over100-${cell.deviceId}`}>
                  OEE 超过 100%：说明标准节拍或计划时间与实际不符，需核对节拍与班次事实（数值未截断，按原样显示）
                </div>
              )}
              {cell.reason !== null && (
                <div className="mt-2 rounded border border-amber-400/20 bg-amber-400/5 px-1.5 py-1 text-[10.5px] leading-relaxed text-amber-200/90">
                  {cell.reason}
                </div>
              )}
              {cell.history.length > 0 && (
                <div className="mt-2 border-t border-edge/60 pt-1.5">
                  <div className="text-[10.5px] text-muted">最近评价</div>
                  <ul className="mt-0.5 space-y-0.5 text-[10.5px] text-slate-300">
                    {cell.history.slice(0, 4).map((entry) => (
                      <li key={entry.evaluationAt} className="flex justify-between">
                        <span>{new Date(entry.evaluationAt).toLocaleTimeString('zh-CN', { hour12: false })}</span>
                        <span className="mono">{pct(entry.oee)}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          ))}
        </div>
        {cells.length === 0 && !loading && <Empty>暂无评价数据（先在生产业务中完成录入与独立确认）</Empty>}
      </Panel>

      <Panel title="四台设备对比">
        {comparable.length === 0 ? (
          <Empty>暂无可比较的已就绪 OEE（数据不足时不做排名，避免把缺失当成 0）</Empty>
        ) : (
          <div className="space-y-2" data-testid="oee-board-compare">
            {comparable.map((cell) => {
              const value = cell.values.oee ?? 0
              return (
                <div key={cell.deviceId} className="flex items-center gap-2">
                  <span className="w-[86px] shrink-0 text-[11.5px] text-slate-300">{cell.label}</span>
                  <div className="h-3 flex-1 overflow-hidden rounded bg-white/5">
                    <div
                      className={`h-full ${best !== null && value === best ? 'bg-accent' : 'bg-accent/45'}`}
                      style={{ width: `${Math.max(0, Math.min(100, value * 100))}%` }}
                    />
                  </div>
                  <span className="mono w-[52px] shrink-0 text-right text-[11.5px] text-slate-200">{pct(value)}</span>
                </div>
              )
            })}
            <div className="text-[10.5px] text-muted">仅列为已就绪设备；未就绪设备的缺失原因见上方卡片。</div>
          </div>
        )}
      </Panel>
    </div>
  )
}
