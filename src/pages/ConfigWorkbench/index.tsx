/**
 * P011 W2 · 配置工作台（浏览器端）
 *
 * W1：浏览/编辑 PlantConfig JSON、静态校验、保存草稿（带并发基线）、版本历史与载入。
 * W2：受控发布操作面板 —— 历史仿真、独立审批、生效、回滚，以及当前**运行配置状态**。
 *    审批/生效/回滚的摘要比对、职责分离、生效区间重叠、并发基线与审计全部在服务端判定；
 *    页面只做参数收集与结果展示，**不自造任何判定逻辑**。
 *
 * 重要：保存草稿不写运行态；只有"生效"（服务端事务 + 运行态应用）才改变运行配置，
 * 且 Collector 为独立进程，页面会显示其"需重载"状态与重载命令，不虚报已生效。
 */

import { StructuredConfigEditor, configDiff, type PlantConfigShape } from '../../components/config/StructuredConfigEditor'
import { useEffect, useMemo, useState } from 'react'
import { Badge, Empty, Kpi, PageHeader, Panel } from '../../components/ui'
import { DataSourceChips } from '../../components/ui/DataSourceChips'
import { Icon } from '../../components/Icon'
import {
  activateVersion,
  approveVersion,
  describeRuntime,
  getVersion,
  listVersions,
  rollbackToVersion,
  saveDraft,
  simulateVersion,
  validateConfig,
  type ConfigIssueDto,
  type ConfigRuntimeDto,
  type ConfigVersionDto,
} from '../../services/configApi'
import { useBusinessToken } from '../../components/business/BusinessPanels'

export function ConfigWorkbenchPage() {
  // 正式产品只用登录会话（Cookie）；不再提供手工 Token 输入或 localStorage 凭据
  const [token] = useBusinessToken()
  const [baselineRaw, setBaselineRaw] = useState<string | null>(null)
  const [rawConfig, setRawConfig] = useState<string>('')
  const [note, setNote] = useState('配置草稿（页面创建）')
  const [versions, setVersions] = useState<ConfigVersionDto[]>([])
  const [issues, setIssues] = useState<ConfigIssueDto[]>([])
  const [warnings, setWarnings] = useState<string[]>([])
  const [message, setMessage] = useState<string | null>(null)
  const [dataSource, setDataSource] = useState<{ mode: string; fieldVerified: boolean; basis: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [runtime, setRuntime] = useState<ConfigRuntimeDto | null>(null)
  const [effectiveFrom, setEffectiveFrom] = useState<string>('')
  const [windowFrom, setWindowFrom] = useState<string>('')
  const [windowTo, setWindowTo] = useState<string>('')
  const [simulation, setSimulation] = useState<Record<string, unknown> | null>(null)

  const parsed = useMemo(() => {
    try {
      return { ok: true as const, value: JSON.parse(rawConfig || '{}') as Record<string, unknown> }
    } catch (err) {
      return { ok: false as const, reason: String((err as Error).message) }
    }
  }, [rawConfig])

  const activeConfigVersionId = useMemo(() => {
    const active = versions.find((entry) => entry.status === 'active')
    return active?.configVersionId ?? null
  }, [versions])

  /** 版本/运行态查询结果（用于把 403 与"确实为空"区分开，避免把无权限显示成空配置） */
  const [loadState, setLoadState] = useState<'idle' | 'loading' | 'ok' | 'forbidden' | 'error'>('idle')

  const refresh = async () => {
    // 会话由统一 API Client 携带（Cookie）；未登录时仍可读取空的版本列表，具体写操作由服务端拒绝
    setBusy(true)
    setLoadState('loading')
    try {
      const listed = await listVersions(token)
      setVersions(listed.versions)
      // 打开页面即载入生效版本作为可编辑草稿基线（只读 GET，不改变任何配置）
      const activeVersion = listed.versions.find((entry) => entry.status === 'active')
      if (baselineRaw === null && activeVersion !== undefined) {
        const detail = await getVersion(activeVersion.configVersionId, token)
        if (detail.status === 200 && detail.version?.payload) {
          const text = JSON.stringify(detail.version.payload, null, 2)
          setRawConfig(text)
          setBaselineRaw(text)
        }
      }
      const described = await describeRuntime(token)
      setRuntime(described.runtime ?? null)
      if (listed.status === 200) {
        setLoadState('ok')
        setMessage(null)
      } else if (listed.status === 403) {
        setLoadState('forbidden')
        setMessage(`权限不足（403）：当前账号在该设备上没有配置读权限，无法查看版本与运行配置。`)
      } else {
        setLoadState('error')
        setMessage(`版本查询失败（HTTP ${listed.status}）`)
      }
    } catch (error) {
      setLoadState('error')
      setMessage(`版本查询异常：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setBusy(false)
    }
  }

  const onSimulate = async (version: ConfigVersionDto) => {
    const fromMs = Number(windowFrom)
    const toMs = Number(windowTo)
    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) {
      setMessage('仿真需要显式窗口：fromMs < toMs（毫秒时间戳）')
      return
    }
    setBusy(true)
    try {
      const result = await simulateVersion({ configVersionId: version.configVersionId, fromMs, toMs, token })
      if (result.status === 200) {
        setSimulation(result.simulation ?? null)
        const divergences = Number(((result.simulation?.divergences as unknown[]) ?? []).length)
        setMessage(`仿真完成：差异 ${divergences} 项（只读，不写正式结果）`)
      } else {
        setMessage(`仿真被拒绝（HTTP ${result.status}）：${result.error?.message ?? ''}`)
      }
    } finally {
      setBusy(false)
    }
  }

  const onApprove = async (version: ConfigVersionDto) => {
    // P012/W1：**不推算时间**。留空 → 省略 effectiveFromMs，服务端用本次请求的权威时刻；
    // 显式填写 → 必须 ≥ 审批时刻（早于会被服务端 400 CONFIG_EFFECTIVE_INTERVAL_INVALID 拒绝）。
    const explicit = effectiveFrom.trim().length > 0 ? Number(effectiveFrom) : undefined
    if (explicit !== undefined && !Number.isFinite(explicit)) {
      setMessage('生效起点必须是毫秒时间戳，或留空由服务端取当前权威时刻')
      return
    }
    setBusy(true)
    try {
      const result = await approveVersion({
        configVersionId: version.configVersionId,
        expectedContentDigest: version.contentDigest,
        ...(explicit === undefined ? {} : { effectiveFromMs: explicit }),
        effectiveToMs: null,
        token,
      })
      const fromMs = result.version?.effectiveFromMs ?? null
      setMessage(
        result.status === 200
          ? `已审批：${version.version}（审批人由服务端认证主体记录；生效起点 ${fromMs === null ? '—' : new Date(fromMs).toLocaleString()}）`
          : `审批被拒绝（HTTP ${result.status}）：${result.error?.message ?? result.code ?? ''}`,
      )
      await refresh()
    } finally {
      setBusy(false)
    }
  }

  const onActivate = async (version: ConfigVersionDto) => {
    // 留空 = 省略起点，服务端复用已批准起点（= 审批时刻 ≤ 服务端 now）→ 立即生效；
    // 填未来时间 = 登记未来计划（PENDING_EFFECTIVE），运行版本保持不变。
    const explicit = effectiveFrom.trim().length > 0 ? Number(effectiveFrom) : undefined
    if (explicit !== undefined && !Number.isFinite(explicit)) {
      setMessage('生效起点必须是毫秒时间戳，或留空由服务端决定')
      return
    }
    setBusy(true)
    try {
      const result = await activateVersion({
        configVersionId: version.configVersionId,
        expectedContentDigest: version.contentDigest,
        expectedActiveConfigVersionId: activeConfigVersionId,
        ...(explicit === undefined ? {} : { effectiveFromMs: explicit }),
        token,
      })
      const runtimeStatus = result.runtime?.status ?? ''
      const collector = result.runtime?.collector.status ?? ''
      setMessage(
        result.status !== 200
          ? `发布被拒绝（HTTP ${result.status}）：${result.error?.message ?? result.code ?? ''}`
          : runtimeStatus === 'PENDING_EFFECTIVE'
            ? `已登记未来生效计划：${version.version}（运行版本在到期前保持不变；到期由调度器执行）`
            : `已发布生效：${version.version}；运行态 ${runtimeStatus}${
                collector === 'RELOAD_REQUIRED'
                  ? '；采集运行配置已生成，**需人工重载 Collector**（系统无回执协议，不能声称采集端已使用新配置）'
                  : `（Collector：${collector}）`
              }`,
      )
      await refresh()
    } finally {
      setBusy(false)
    }
  }

  const onRollback = async (version: ConfigVersionDto) => {
    setBusy(true)
    try {
      const result = await rollbackToVersion({
        configVersionId: version.configVersionId,
        expectedContentDigest: version.contentDigest,
        expectedActiveConfigVersionId: activeConfigVersionId,
        token,
      })
      setMessage(
        result.status === 200
          ? `已回滚（生成新版本，历史不被改写）：${result.version?.configVersionId ?? ''}`
          : `回滚被拒绝（HTTP ${result.status}）：${result.error?.message ?? result.code ?? ''}`,
      )
      await refresh()
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    void refresh()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const onValidate = async () => {
    if (!parsed.ok) {
      setIssues([{ severity: 'error', code: 'CONFIG_JSON_INVALID', message: `JSON 解析失败：${parsed.reason}` }])
      return
    }
    setBusy(true)
    try {
      const result = await validateConfig(parsed.value, token || undefined)
      setIssues(result.issues ?? [])
      setWarnings(result.warnings ?? [])
      setDataSource(result.dataSource ?? null)
      setMessage(result.ok ? `校验通过（${result.compiled?.equipment.length ?? 0} 台设备）` : `校验失败（${result.issues?.length ?? 0} 项错误）`)
    } finally {
      setBusy(false)
    }
  }

  const onSaveDraft = async () => {
    if (!parsed.ok) {
      setIssues([{ severity: 'error', code: 'CONFIG_JSON_INVALID', message: `JSON 解析失败：${parsed.reason}` }])
      return
    }
    setBusy(true)
    try {
      const result = await saveDraft({ config: parsed.value, note, baseActiveConfigVersionId: activeConfigVersionId, token })
      if (result.status === 201) {
        setMessage(`草稿已保存：${result.configVersionId}`)
        await refresh()
      } else {
        setMessage(`草稿被拒绝（HTTP ${result.status}）：${result.error?.message ?? result.code ?? ''}`)
        if (result.issues) setIssues(result.issues)
      }
    } finally {
      setBusy(false)
    }
  }

  const onLoad = async (configVersionId: string) => {
    setBusy(true)
    try {
      const result = await getVersion(configVersionId, token)
      if (result.version?.payload) {
        const text = JSON.stringify(result.version.payload, null, 2)
        setRawConfig(text)
        setBaselineRaw(text)
      }
      setMessage(result.status === 200 ? `已载入版本 ${result.version?.version ?? ''}` : `载入失败（HTTP ${result.status}）`)
    } finally {
      setBusy(false)
    }
  }

  const baselineConfig = useMemo<PlantConfigShape | null>(() => {
    if (baselineRaw === null) return null
    try { return JSON.parse(baselineRaw) as PlantConfigShape } catch { return null }
  }, [baselineRaw])


  return (
    <div className="mx-auto max-w-[1840px] px-5 py-5">
      <PageHeader
        title="配置工作台"
        description="P011 W2：配置包编辑/校验/草稿 + 受控发布（历史仿真 · 独立审批 · 生效 · 回滚）"
        right={
          <div className="flex items-center gap-2">
            <DataSourceChips dataSource={dataSource} compact />
          </div>
        }
      />

      <div className="mt-4 grid grid-cols-1 gap-4 xl:grid-cols-[1.2fr_0.8fr]">
        <Panel
          title="配置编辑（四设备七点）"
          right={
            <div className="flex items-center gap-2">
              <button
                className="rounded-md border border-edge px-2.5 py-1 text-[12px] text-slate-200 hover:bg-white/5 disabled:opacity-40"
                onClick={onValidate}
                disabled={busy}
              >
                静态校验
              </button>
              <button
                data-testid="config-save-draft"
                className="rounded-md border border-edge px-2.5 py-1 text-[12px] text-slate-200 hover:bg-white/5 disabled:opacity-40"
                onClick={onSaveDraft}
                disabled={busy}
              >
                保存草稿
              </button>
            </div>
          }
        >
          <div className="grid grid-cols-1 gap-3">
            <label className="text-[12px] text-muted">
              草稿说明
              <input
                data-testid="config-draft-note"
                className="mt-1 w-full rounded-md border border-edge bg-base-900 px-2 py-1.5 text-[12px] text-slate-200"
                value={note}
                onChange={(event) => setNote(event.target.value)}
              />
            </label>
            {parsed.ok ? (
              <StructuredConfigEditor
                config={parsed.value as PlantConfigShape}
                disabled={busy}
                onChange={(next) => setRawConfig(JSON.stringify(next, null, 2))}
              />
            ) : (
              <div className="rounded-md border border-amber-400/30 bg-amber-400/10 px-2 py-1.5 text-[11.5px] text-amber-200">
                当前配置文本无法解析（{parsed.reason}）：请修复下方工程师 JSON 后再使用结构化编辑。
              </div>
            )}
            {parsed.ok && (
              <div className="rounded-md border border-edge bg-base-950 px-2 py-1.5" data-testid="config-diff">
                <div className="text-[11px] text-muted">相对载入基线的变更（保存草稿前确认）</div>
                <ul className="mt-1 space-y-0.5 text-[11px] text-slate-300">
                  {configDiff(baselineConfig, parsed.value as PlantConfigShape).map((line) => (
                    <li key={line} className="mono">{line}</li>
                  ))}
                </ul>
              </div>
            )}
            <details className="rounded-md border border-edge bg-base-950 px-2 py-1">
              <summary className="cursor-pointer text-[10.5px] text-muted">工程师高级：直接编辑 PlantConfig JSON</summary>
              <textarea
                data-testid="config-raw-json"
                className="mt-1 h-[360px] w-full rounded-md border border-edge bg-base-900 p-2 font-mono text-[11.5px] leading-relaxed text-slate-200"
                value={rawConfig}
                onChange={(event) => setRawConfig(event.target.value)}
                placeholder='粘贴 PlantConfig（例如 server/config/plant.poc.json 的内容）'
              />
            </details>
            <div className="text-[11.5px] text-muted">
              草稿基线：<span className="text-slate-300">{activeConfigVersionId ?? '(无生效版本)'}</span>
              （并发保护：基线变化时服务端返回 409，需重新载入）
            </div>
          </div>
        </Panel>

        <Panel title="校验结果与版本历史">
          <div className="grid grid-cols-3 gap-2">
            <Kpi label="错误" value={String(issues.filter((issue) => issue.severity === 'error').length)} />
            <Kpi label="警告" value={String(issues.filter((issue) => issue.severity === 'warning').length + warnings.length)} />
            <Kpi label="版本" value={String(versions.length)} />
          </div>
          {message !== null && <div className="mt-3 rounded-md border border-edge bg-base-900 px-2 py-1.5 text-[12px] text-slate-200">{message}</div>}
          <div className="mt-3 max-h-[220px] overflow-auto rounded-md border border-edge">
            {issues.length === 0 ? (
              <Empty>尚无校验结果（点击“静态校验”）</Empty>
            ) : (
              <ul className="divide-y divide-edge/60 text-[12px]">
                {issues.map((issue, index) => (
                  <li key={`${issue.code}-${index}`} className="flex items-start gap-2 px-2 py-1.5">
                    <Badge tone={issue.severity === 'error' ? 'danger' : 'warn'}>{issue.severity === 'error' ? '错误' : '警告'}</Badge>
                    <span className="text-slate-300">
                      <span className="text-muted">[{issue.code}]</span> {issue.message}
                      {issue.path ? <span className="text-muted"> @{issue.path}</span> : null}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div className="mt-3 max-h-[260px] overflow-auto rounded-md border border-edge">
            {versions.length === 0 ? (
              loadState === 'forbidden' ? (
                <Empty data-testid="config-forbidden">权限不足（403）：当前账号无配置读权限，无法查看版本（服务端已拒绝，页面不显示"空配置"）</Empty>
              ) : loadState === 'error' ? (
                <Empty data-testid="config-error">版本查询失败：{message ?? '未知原因'}</Empty>
              ) : (
                <Empty data-testid="config-empty">尚未加载版本（点击「刷新」读取版本列表）</Empty>
              )
            ) : (
              <ul className="divide-y divide-edge/60 text-[12px]">
                {versions.map((version) => (
                  <li key={version.configVersionId} className="flex items-center justify-between gap-2 px-2 py-1.5">
                    <div className="min-w-0">
                      <div className="truncate text-slate-200">
                        {version.version} <span className="text-muted">({version.status})</span>
                      </div>
                      <div className="truncate text-[11px] text-muted">
                        {version.configVersionId} · {version.dataSource.mode}/{version.dataSource.fieldVerified ? '已验证' : '未验证'} · {version.contentDigest.slice(0, 12)}…
                      </div>
                    </div>
                    <button
                      className="shrink-0 rounded-md border border-edge px-2 py-0.5 text-[11px] text-slate-300 hover:bg-white/5 disabled:opacity-40"
                      onClick={() => void onLoad(version.configVersionId)}
                      disabled={busy}
                    >
                      载入
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div className="mt-2 flex items-center gap-2">
            <button
              className="rounded-md border border-edge px-2.5 py-1 text-[12px] text-slate-200 hover:bg-white/5 disabled:opacity-40"
              onClick={() => void refresh()}
              disabled={busy}
            >
              <Icon name="history" size={13} className="mr-1 inline-block" />
              刷新版本
            </button>
            {versions.length > 0 && (
              <button
                className="rounded-md border border-edge px-2.5 py-1 text-[12px] text-slate-200 hover:bg-white/5 disabled:opacity-40"
                onClick={() => void onLoad(versions[0].configVersionId)}
                disabled={busy}
              >
                载入最新版本
              </button>
            )}
          </div>
          <div className="mt-2 text-[11px] text-muted">
            草稿仅存 `config_version(status=draft)`，不修改运行中的已发布配置；只有"生效"才改变运行配置。
          </div>
        </Panel>
      </div>

      <div className="mt-4 grid grid-cols-1 gap-4 xl:grid-cols-[0.9fr_1.1fr]">
        <Panel title="受控发布（W2）：审批 · 生效 · 回滚">
          <div className="grid grid-cols-2 gap-2">
            <label className="text-[12px] text-muted">
              生效起点（ms，留空=现在）
              <input
                className="mt-1 w-full rounded-md border border-edge bg-base-900 px-2 py-1.5 text-[12px] text-slate-200"
                value={effectiveFrom}
                onChange={(event) => setEffectiveFrom(event.target.value)}
                placeholder="例如 1767225600000"
              />
            </label>
            <div className="text-[11px] text-muted">
              发布需服务端判定：审批摘要一致、非提交者本人审批（职责分离）、生效区间不重叠、并发基线一致；
              任一项不满足即拒绝，且审计与状态变更同事务。
            </div>
          </div>
          <div className="mt-3 max-h-[300px] overflow-auto rounded-md border border-edge">
            {versions.length === 0 ? (
              loadState === 'forbidden' ? <Empty>权限不足（403）：无法查看发布历史</Empty> : <Empty>尚无版本</Empty>
            ) : (
              <ul className="divide-y divide-edge/60 text-[12px]">
                {versions.map((version) => (
                  <li key={`rel-${version.configVersionId}`} className="px-2 py-1.5">
                    <div className="truncate text-slate-200">
                      {version.version} <span className="text-muted">({version.status})</span>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-1.5">
                      <button
                        className="rounded-md border border-edge px-2 py-0.5 text-[11px] text-slate-300 hover:bg-white/5 disabled:opacity-40"
                        onClick={() => void onApprove(version)}
                        disabled={busy || version.status !== 'draft'}
                      >
                        审批
                      </button>
                      <button
                        className="rounded-md border border-edge px-2 py-0.5 text-[11px] text-slate-300 hover:bg-white/5 disabled:opacity-40"
                        onClick={() => void onActivate(version)}
                        disabled={busy || version.status !== 'approved'}
                      >
                        生效
                      </button>
                      <button
                        className="rounded-md border border-edge px-2 py-0.5 text-[11px] text-slate-300 hover:bg-white/5 disabled:opacity-40"
                        onClick={() => void onRollback(version)}
                        disabled={busy || !['active', 'archived'].includes(version.status)}
                      >
                        回滚到此版本
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div className="mt-3 text-[11px] text-muted">
            回滚 = 生成**新的**受控生效版本（内容取自历史版本，保留原审批证据），不改写历史配置与历史区间；
            请求使用当前运行版本作为并发基线（`expectedActiveConfigVersionId`），基线过期返回 `CONFIG_RELEASE_STALE_BASE`。
          </div>
        </Panel>

        <Panel title="运行配置状态与历史仿真">
          <div className="grid grid-cols-2 gap-2 text-[12px] text-slate-300">
            <div>来源：{runtime?.source ?? '未知'}</div>
            <div>版本：{runtime?.version ?? '—'}</div>
            <div>审批：{runtime?.approval ?? '—'}</div>
            <div>生效区间：[{runtime?.effectiveFromMs ?? '—'}, {runtime?.effectiveToMs ?? '∞'})</div>
            <div className="col-span-2 break-all text-[11px] text-muted">摘要：{runtime?.contentDigest ?? '—'}</div>
            <div className="col-span-2 text-[11px] text-muted">
              Collector：{runtime?.collector.status ?? '—'} {runtime?.collector.reloadCommand ? `· ${runtime.collector.reloadCommand}` : ''}
            </div>
            {runtime?.pendingPlan ? (
              <div className="col-span-2 text-[11px] text-amber-300">
                未来计划：{runtime.pendingPlan.version} 将于 {new Date(runtime.pendingPlan.effectiveFromMs).toLocaleString()} 生效
                （<span className="mono">PENDING_EFFECTIVE</span>，在此之前运行行为不变）
              </div>
            ) : null}
            {runtime?.failure ? (
              <div className="col-span-2 text-[11px] text-red-300">
                到期执行失败：{runtime.failure.code} @ {new Date(runtime.failure.atMs).toLocaleString()}
                {runtime.failure.detail ? ` · ${runtime.failure.detail}` : ''}
              </div>
            ) : null}
            <div className="col-span-2 text-[11px] text-muted">
              采集端回执：<span className="text-amber-300">未实现</span>（无回执协议，系统不能声称采集端已按新配置运行；
              {runtime?.collector.artifactDigest ? ` 工件摘要 ${runtime.collector.artifactDigest.slice(0, 12)}…` : ' 尚无工件摘要'}）
            </div>
          </div>
          <div className="mt-3 grid grid-cols-2 gap-2">
            <label className="text-[12px] text-muted">
              仿真窗口起点（ms）
              <input
                className="mt-1 w-full rounded-md border border-edge bg-base-900 px-2 py-1.5 text-[12px] text-slate-200"
                value={windowFrom}
                onChange={(event) => setWindowFrom(event.target.value)}
              />
            </label>
            <label className="text-[12px] text-muted">
              仿真窗口终点（ms）
              <input
                className="mt-1 w-full rounded-md border border-edge bg-base-900 px-2 py-1.5 text-[12px] text-slate-200"
                value={windowTo}
                onChange={(event) => setWindowTo(event.target.value)}
              />
            </label>
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            {versions.slice(0, 3).map((version) => (
              <button
                key={`sim-${version.configVersionId}`}
                className="rounded-md border border-edge px-2 py-0.5 text-[11px] text-slate-300 hover:bg-white/5 disabled:opacity-40"
                onClick={() => void onSimulate(version)}
                disabled={busy}
              >
                仿真 {version.version}
              </button>
            ))}
          </div>
          {simulation !== null && (
            <div className="mt-3 max-h-[240px] overflow-auto rounded-md border border-edge bg-base-900 px-2 py-1.5 text-[11.5px] text-slate-300">
              <div>证据：{String(((simulation.evidence as Record<string, unknown>) ?? {}).eventCount ?? '—')} 条事实 · 只读={String(((simulation.evidence as Record<string, unknown>) ?? {}).readOnly ?? '—')}</div>
              <div>候选摘要：{String(((simulation.digests as Record<string, unknown>) ?? {}).candidate ?? '—').slice(0, 16)}…</div>
              <div>未知区间：{((simulation.unknownIntervals as unknown[]) ?? []).length} · 差异：{((simulation.divergences as unknown[]) ?? []).length}</div>
              <pre className="mt-1 max-h-[140px] overflow-auto whitespace-pre-wrap text-[10.5px] text-muted">
                {JSON.stringify(simulation.divergences ?? [], null, 1)}
              </pre>
            </div>
          )}
          <div className="mt-2 text-[11px] text-muted">
            仿真在只读副本上运行：不写入正式事实、派生结果或 OEE 评价。
          </div>
        </Panel>
      </div>
    </div>
  )
}
