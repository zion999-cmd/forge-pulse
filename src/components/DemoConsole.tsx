import { useEffect } from 'react'
import { useAppStore, useDemo, useSnapshot } from '../app/store'
import { Icon } from './Icon'
import { Badge, DemoHint, Dot } from './ui'
import { formatTime } from '../services/format'

const toneRing: Record<string, string> = {
  ok: 'border-emerald-500/40 bg-emerald-500/[0.07]',
  info: 'border-sky-500/40 bg-sky-500/[0.07]',
  danger: 'border-red-500/40 bg-red-500/[0.07]',
  warn: 'border-amber-500/40 bg-amber-500/[0.07]',
}

export function DemoConsole() {
  const open = useAppStore((s) => s.demoPanelOpen)
  const setOpen = useAppStore((s) => s.setDemoPanelOpen)
  const snapshot = useSnapshot()
  const demo = useDemo()

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, setOpen])

  // Live 模式无演示控制器 / 未打开面板 → 不渲染任何 Mock 专属操作
  if (!open || demo === null) return null

  return (
    <div className="fixed inset-0 z-50">
      <button
        type="button"
        aria-label="关闭演示控制"
        className="absolute inset-0 bg-black/60 backdrop-blur-[2px]"
        onClick={() => setOpen(false)}
      />
      <aside className="absolute right-0 top-0 flex h-full w-[400px] max-w-[92vw] flex-col border-l border-edge-strong bg-base-850 shadow-2xl">
        <div className="flex items-center justify-between border-b border-edge px-4 py-3">
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-[14px] font-semibold text-slate-100">演示控制台</h2>
              <Badge tone="warn">模拟</Badge>
            </div>
            <p className="mt-0.5 text-[10.5px] text-muted">场景切换将同时影响实时状态、历史记录与统计结果</p>
          </div>
          <button type="button" className="btn h-7 w-7 !px-0" onClick={() => setOpen(false)}>
            <Icon name="close" size={14} />
          </button>
        </div>

        <div className="flex-1 space-y-5 overflow-y-auto p-4">
          <div>
            <div className="label mb-2">演示场景</div>
            <div className="grid grid-cols-2 gap-2">
              {snapshot.scenarios.map((s) => {
                const active = snapshot.demo.scenarioId === s.id
                return (
                  <button
                    key={s.id}
                    type="button"
                    data-testid={`scenario-${s.id}`}
                    onClick={() => demo?.setScenario(s.id)}
                    className={`rounded-lg border p-2.5 text-left transition ${
                      active ? toneRing[s.tone] : 'border-edge bg-base-800/60 hover:border-edge-strong'
                    }`}
                  >
                    <div className="flex items-center justify-between">
                      <span className={`text-[12.5px] font-medium ${active ? 'text-white' : 'text-slate-300'}`}>
                        {s.label}
                      </span>
                      {active && <Icon name="check" size={13} className="text-emerald-400" />}
                    </div>
                    <p className="mt-1 text-[10px] leading-relaxed text-muted">{s.description}</p>
                  </button>
                )
              })}
            </div>
          </div>

          <div>
            <div className="label mb-2">手动触发一次动作</div>
            <div className="space-y-1.5">
              {snapshot.equipment.map((rt) => {
                const offline = rt.state.commStatus === 'offline'
                const paused = snapshot.demo.scenarioId === 'idle'
                return (
                  <div
                    key={rt.config.id}
                    className="flex items-center justify-between rounded-lg border border-edge bg-base-800/50 px-2.5 py-1.5"
                  >
                    <div className="flex items-center gap-2">
                      <Dot tone={offline ? 'danger' : paused ? 'muted' : 'ok'} />
                      <span className="text-[12px] text-slate-300">{rt.config.shortName}</span>
                      <span className="text-[10px] text-muted">
                        {rt.config.kind === 'press' ? '下压动作' : rt.config.kind === 'welder' ? '焊弧起止' : '无规则（仅采集）'}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="btn h-[26px] !px-2 text-[11px]"
                      disabled={offline || paused}
                      data-testid={`trigger-${rt.config.id}`}
                      onClick={() => demo?.triggerAction(rt.config.id)}
                    >
                      <Icon name="play" size={10} />
                      触发
                    </button>
                  </div>
                )
              })}
            </div>
          </div>

          <div>
            <div className="label mb-2">Modbus 通信模拟</div>
            <div className="space-y-1.5">
              {snapshot.equipment.map((rt) => {
                const offline = rt.state.commStatus === 'offline'
                return (
                  <div
                    key={rt.config.id}
                    className="flex items-center justify-between rounded-lg border border-edge bg-base-800/50 px-2.5 py-1.5"
                  >
                    <div className="flex items-center gap-2">
                      <Dot tone={offline ? 'danger' : rt.state.commStatus === 'degraded' ? 'warn' : 'ok'} />
                      <span className="text-[12px] text-slate-300">{rt.config.shortName}</span>
                      <span className="mono text-[10px] text-muted">
                        {rt.config.modbus.host}:{rt.config.modbus.port}
                      </span>
                    </div>
                    <div className="flex gap-1">
                      <button
                        type="button"
                        className={`rounded border px-1.5 py-0.5 text-[10.5px] transition ${
                          !offline
                            ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                            : 'border-edge text-muted hover:text-slate-300'
                        }`}
                        data-testid={`comm-online-${rt.config.id}`}
                        onClick={() => demo?.setComm(rt.config.id, 'online')}
                      >
                        正常
                      </button>
                      <button
                        type="button"
                        className={`rounded border px-1.5 py-0.5 text-[10.5px] transition ${
                          offline
                            ? 'border-red-500/40 bg-red-500/10 text-red-300'
                            : 'border-edge text-muted hover:text-slate-300'
                        }`}
                        data-testid={`comm-offline-${rt.config.id}`}
                        onClick={() => demo?.setComm(rt.config.id, 'offline')}
                      >
                        中断
                      </button>
                    </div>
                  </div>
                )
              })}
            </div>
          </div>

          <div>
            <div className="label mb-2">注入数据异常</div>
            <div className="space-y-1.5">
              {snapshot.equipment.map((rt) => (
                <button
                  key={rt.config.id}
                  type="button"
                  data-testid={`inject-${rt.config.id}`}
                  onClick={() => demo?.injectAnomaly(rt.config.id)}
                  className="flex w-full items-center justify-between rounded-lg border border-amber-500/20 bg-amber-500/[0.04] px-2.5 py-1.5 text-left transition hover:border-amber-500/40"
                >
                  <span className="text-[11.5px] text-slate-300">
                    {rt.config.shortName}
                    <span className="ml-1.5 text-[10px] text-muted">
                      {rt.config.kind === 'press'
                        ? '缺失“到底”信号 / 超限下压'
                        : rt.config.kind === 'welder'
                          ? '超限焊弧时长'
                          : '无规则（仅采集）'}
                    </span>
                  </span>
                  <Icon name="alert" size={12} className="text-amber-400" />
                </button>
              ))}
            </div>
          </div>

          <DemoHint>
            演示操作只修改本地 Mock Provider 的模拟参数，不会写入任何真实 Modbus 模块。切换场景会生成新的时序事件，
            实时状态、历史记录、统计与导出结果均基于同一份事件日志重新计算。
          </DemoHint>

          <div className="rounded-lg border border-edge bg-base-800/50 px-3 py-2 text-[10.5px] leading-relaxed text-muted">
            <div className="mb-1 flex items-center justify-between">
              <span>当前场景</span>
              <span className="text-slate-300">{snapshot.demo.scenarioLabel}</span>
            </div>
            <div className="flex items-center justify-between">
              <span>事件日志</span>
              <span className="mono text-slate-300">{snapshot.events.length.toLocaleString('zh-CN')} 条</span>
            </div>
            <div className="flex items-center justify-between">
              <span>数据生成时间</span>
              <span className="mono text-slate-300">{formatTime(snapshot.generatedAt)}</span>
            </div>
          </div>
        </div>

        <div className="border-t border-edge p-3">
          <button
            type="button"
            className="btn w-full border-red-500/30 bg-red-500/10 text-red-300 hover:bg-red-500/20"
            data-testid="reset-demo"
            onClick={() => demo?.resetDemo()}
          >
            <Icon name="refresh" size={13} />
            重置演示数据（重新生成 60 分钟历史）
          </button>
        </div>
      </aside>
    </div>
  )
}
