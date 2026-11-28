import type { DerivedAnomaly, EquipmentRuntime } from '../../models/types'
import { formatTime, relativeTime } from '../../services/format'
import { QUALITY_LABEL } from '../../services/stats'
import { Badge, Empty } from '../ui'
import { Icon } from '../Icon'

export function CommPanel({ runtime, now }: { runtime: EquipmentRuntime; now: number }) {
  const { state, config } = runtime
  const offline = state.commStatus === 'offline'
  const degraded = state.commStatus === 'degraded'
  return (
    <div className="space-y-2.5">
      <div className="flex items-center justify-between">
        <span className="label">Modbus TCP 通信</span>
        <Badge tone={offline ? 'danger' : degraded ? 'warn' : 'ok'} dot>
          {offline ? '中断' : degraded ? '质量下降' : '正常'}
        </Badge>
      </div>
      <div className="grid grid-cols-2 gap-x-3 gap-y-2 text-[11px]">
        <div>
          <div className="text-[10px] text-muted">端点</div>
          <div className="mono mt-0.5 text-slate-200">
            {config.modbus.host}:{config.modbus.port}
          </div>
        </div>
        <div>
          <div className="text-[10px] text-muted">Unit ID / 轮询</div>
          <div className="mono mt-0.5 text-slate-200">
            {config.modbus.unitId} / {config.modbus.pollIntervalMs}ms
          </div>
        </div>
        <div>
          <div className="text-[10px] text-muted">最后成功通信</div>
          <div className="mono mt-0.5 text-slate-200">
            {state.lastCommAt ? `${formatTime(state.lastCommAt)} · ${relativeTime(state.lastCommAt, now)}` : '无'}
          </div>
        </div>
        <div>
          <div className="text-[10px] text-muted">往返耗时</div>
          <div className={`mono mt-0.5 ${degraded ? 'text-amber-400' : 'text-slate-200'}`}>
            {state.latencyMs != null ? `${state.latencyMs} ms` : '--'}
          </div>
        </div>
      </div>
      <div className="rounded-md border border-edge/70 bg-base-850/60 px-2 py-1.5">
        <div className="flex items-center justify-between text-[10px]">
          <span className="text-muted">数据质量</span>
          <span className={state.quality === 'good' ? 'text-emerald-400' : state.quality === 'uncertain' ? 'text-amber-400' : 'text-red-400'}>
            {QUALITY_LABEL[state.quality]}
          </span>
        </div>
        {state.qualityReason && <div className="mt-1 text-[10px] leading-relaxed text-muted">{state.qualityReason}</div>}
      </div>
      <div className="flex items-center justify-between text-[10px] text-muted">
        <span>规则版本</span>
        <span className="mono text-slate-300">{runtime.rule.version}</span>
      </div>
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* 异常列表                                                            */
/* ------------------------------------------------------------------ */

export function AnomalyList({
  anomalies,
  now,
  limit = 6,
}: {
  anomalies: DerivedAnomaly[]
  now: number
  limit?: number
}) {
  if (anomalies.length === 0) return <Empty>未发现采集异常</Empty>
  return (
    <ul className="space-y-1.5">
      {anomalies.slice(0, limit).map((a) => (
        <li key={a.id} className="flex items-start gap-2 rounded-md border border-edge/70 bg-base-850/50 px-2 py-1.5">
          <span
            className={`mt-0.5 grid h-4 w-4 shrink-0 place-items-center rounded ${
              a.severity === 'error' ? 'bg-red-500/15 text-red-400' : 'bg-amber-500/15 text-amber-400'
            }`}
          >
            <Icon name="alert" size={10} />
          </span>
          <div className="min-w-0 flex-1">
            <div className="truncate text-[11.5px] text-slate-200">{a.message}</div>
            <div className="mt-0.5 flex items-center gap-2 text-[10px] text-muted">
              <span className="mono">{a.code}</span>
              <span>·</span>
              <span className="mono">{formatTime(a.ts)}</span>
              <span>·</span>
              <span>{relativeTime(a.ts, now)}</span>
            </div>
          </div>
        </li>
      ))}
    </ul>
  )
}
