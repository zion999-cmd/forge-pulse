/**
 * P011 W1 · 配置工作台（浏览器端）
 *
 * 能力边界（**只做 W1**）：
 *  - 浏览/编辑 PlantConfig JSON（工厂/产线/设备/点位/工艺模板/角色绑定都在同一个配置包内）；
 *  - 调用服务端**静态校验**（P004/P007 校验器，服务端执行）；
 *  - 保存**草稿**（带并发基线），查看版本历史与内容；
 *  - **没有**审批/生效/回滚/仿真按钮（属 W2；服务端对这些路径直接 409）。
 *
 * 重要：页面**不自行校验/计算**，也不写运行态配置；草稿保存不影响 Collector 或正式工艺执行。
 */

import { useEffect, useMemo, useState } from 'react'
import { Badge, Empty, Kpi, PageHeader, Panel } from '../../components/ui'
import { Icon } from '../../components/Icon'
import { getVersion, listVersions, saveDraft, validateConfig, type ConfigIssueDto, type ConfigVersionDto } from '../../services/configApi'

const DEMO_TOKEN_KEY = 'forgepulse.config.token'

export function ConfigWorkbenchPage() {
  const [token, setToken] = useState<string>(() => localStorage.getItem(DEMO_TOKEN_KEY) ?? '')
  const [rawConfig, setRawConfig] = useState<string>('')
  const [note, setNote] = useState('配置草稿（P011 W1）')
  const [versions, setVersions] = useState<ConfigVersionDto[]>([])
  const [issues, setIssues] = useState<ConfigIssueDto[]>([])
  const [warnings, setWarnings] = useState<string[]>([])
  const [message, setMessage] = useState<string | null>(null)
  const [dataSource, setDataSource] = useState<{ mode: string; fieldVerified: boolean; basis: string } | null>(null)
  const [busy, setBusy] = useState(false)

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

  const refresh = async () => {
    if (!token) return
    localStorage.setItem(DEMO_TOKEN_KEY, token)
    setBusy(true)
    try {
      const listed = await listVersions(token)
      setVersions(listed.versions)
      setMessage(listed.status === 200 ? null : `版本查询失败（HTTP ${listed.status}）`)
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    if (token) void refresh()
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
      if (result.version?.payload) setRawConfig(JSON.stringify(result.version.payload, null, 2))
      setMessage(result.status === 200 ? `已载入版本 ${result.version?.version ?? ''}` : `载入失败（HTTP ${result.status}）`)
    } finally {
      setBusy(false)
    }
  }

  const sourceLabel = dataSource === null ? '未知' : dataSource.mode === 'SIMULATION' ? '模拟数据' : '现场数据'
  const verifiedLabel = dataSource === null ? '未知' : dataSource.fieldVerified ? '已现场验证' : '未现场验证'

  return (
    <div className="mx-auto max-w-[1840px] px-5 py-5">
      <PageHeader
        title="配置工作台"
        description="P011 W1：浏览/编辑配置包、静态校验并保存草稿（审批·生效·仿真属 W2，本页不提供入口）"
        right={
          <div className="flex items-center gap-2">
            <Badge tone={dataSource?.mode === 'FIELD' ? 'ok' : 'warn'}>{sourceLabel}</Badge>
            <Badge tone={dataSource?.fieldVerified ? 'ok' : 'warn'}>{verifiedLabel}</Badge>
          </div>
        }
      />

      <div className="mt-4 grid grid-cols-1 gap-4 xl:grid-cols-[1.2fr_0.8fr]">
        <Panel
          title="配置包（PlantConfig JSON）"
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
                className="rounded-md border border-edge px-2.5 py-1 text-[12px] text-slate-200 hover:bg-white/5 disabled:opacity-40"
                onClick={onSaveDraft}
                disabled={busy || token.length === 0}
              >
                保存草稿
              </button>
            </div>
          }
        >
          <div className="grid grid-cols-1 gap-3">
            <label className="text-[12px] text-muted">
              写入凭据（Bearer Token，需 approver 角色 + 设备 scope；仅保存在本机 localStorage）
              <input
                className="mt-1 w-full rounded-md border border-edge bg-base-900 px-2 py-1.5 text-[12px] text-slate-200"
                value={token}
                onChange={(event) => setToken(event.target.value)}
                placeholder="fp_...（P011 演示可用 test:* 主体）"
              />
            </label>
            <label className="text-[12px] text-muted">
              草稿说明
              <input
                className="mt-1 w-full rounded-md border border-edge bg-base-900 px-2 py-1.5 text-[12px] text-slate-200"
                value={note}
                onChange={(event) => setNote(event.target.value)}
              />
            </label>
            <textarea
              className="h-[420px] w-full rounded-md border border-edge bg-base-900 p-2 font-mono text-[11.5px] leading-relaxed text-slate-200"
              value={rawConfig}
              onChange={(event) => setRawConfig(event.target.value)}
              placeholder='粘贴 PlantConfig（例如 server/config/plant.poc.json 的内容）'
            />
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
              <Empty>尚未加载版本（先填写凭据并刷新）</Empty>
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
              disabled={busy || token.length === 0}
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
            本页**不提供**审批/生效/回滚/仿真（W2）。草稿仅存 `config_version(status=draft)`，不修改运行中的已发布配置。
          </div>
        </Panel>
      </div>
    </div>
  )
}
