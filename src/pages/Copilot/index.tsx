/**
 * AI Copilot 只读能力工作台
 *
 * 严格复用 Capability Registry 与 Gateway：
 *  - Registered：`GET /api/v1/capabilities`（本阶段注册表恒为 READ_ONLY）
 *  - 受控调用：`POST /api/v1/capabilities/<id>:invoke`（Cookie 会话 + CSRF，由统一 API Client 处理）
 *  - Catalog：`GET /api/v1/business/capabilities` 仅供发现与阅读契约，**无执行入口**
 * 自然语言入口：`POST /api/v1/business/copilot/ask` —— 服务端按 RBAC/设备作用域发现能力、模型只产出计划、
 * 计划经严格 Schema 校验后**由服务端经 Gateway 实际执行**（执行时重新鉴权 + B4 审计）。模型不可用时显式报错。
 * 明确不做：写操作、自动确认产量、模型直接访问数据库或旁路 Gateway。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { apiRequest } from '../../services/apiClient'
import { CopilotPanel } from '../../copilot/CopilotDock'
import { Badge, Empty, Panel } from '../../components/ui'

interface JsonSchemaNode { type?: string; description?: string; properties?: Record<string, JsonSchemaNode>; required?: string[]; minimum?: number }
interface RegistryCapability {
  id: string; version: string; title: string; description: string; effect: string
  permission: { action: string; scope: string }
  inputSchema?: JsonSchemaNode & { fields?: Array<{ name: string; type: string; description?: string }> }
}

/** 把 JSON Schema 的 properties 展平为可填写字段（仅支持一层嵌套，如 window.from/to） */
function flattenSchema(schema: RegistryCapability['inputSchema']): Array<{ path: string; type: string; required: boolean; description?: string }> {
  if (!schema) return []
  if (Array.isArray(schema.fields)) {
    return schema.fields.map((f) => ({ path: f.name, type: f.type, required: (schema.required ?? []).includes(f.name), ...(f.description ? { description: f.description } : {}) }))
  }
  const out: Array<{ path: string; type: string; required: boolean; description?: string }> = []
  for (const [name, node] of Object.entries(schema.properties ?? {})) {
    if (node.type === 'object' && node.properties) {
      for (const [child, childNode] of Object.entries(node.properties)) {
        out.push({ path: `${name}.${child}`, type: childNode.type ?? 'string', required: (node.required ?? []).includes(child), ...(childNode.description ? { description: childNode.description } : {}) })
      }
      continue
    }
    out.push({ path: name, type: node.type ?? 'string', required: (schema.required ?? []).includes(name), ...(node.description ? { description: node.description } : {}) })
  }
  return out
}
interface CatalogItem { id: string; name?: string; title?: string; path?: string; method?: string; effect?: string }
interface InvokeResult {
  capabilityId?: string; data?: Record<string, unknown>; readiness?: string
  reasonCodes?: string[]; evidenceRefs?: string[]; definitionVersion?: string
}
const tone = (r: string): 'ok' | 'warn' | 'danger' | 'muted' =>
  r === 'READY' ? 'ok' : r === 'ESTIMATED' ? 'warn' : r === 'INSUFFICIENT_DATA' ? 'danger' : 'muted'

export function CopilotPage() {
  const [registry, setRegistry] = useState<RegistryCapability[]>([])
  const [catalog, setCatalog] = useState<CatalogItem[]>([])
  const [state, setState] = useState<'loading' | 'ready' | 'unauthenticated' | 'forbidden' | 'unavailable'>('loading')
  const [selected, setSelected] = useState('')
  const [values, setValues] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<InvokeResult | null>(null)
  const [error, setError] = useState<{ kind: string; message: string; code?: string } | null>(null)
  const [requestText, setRequestText] = useState('')

  const load = useCallback(async () => {
    setState('loading')
    const res = await apiRequest<{ capabilities: RegistryCapability[] }>('/api/v1/capabilities')
    if (res.ok) { setRegistry(res.data?.capabilities ?? []); setState('ready') }
    else { setRegistry([]); setState(res.status === 401 ? 'unauthenticated' : res.status === 403 ? 'forbidden' : 'unavailable') }
    const cat = await apiRequest<{ capabilities: CatalogItem[] }>('/api/v1/business/capabilities')
    setCatalog(cat.ok ? (cat.data?.capabilities ?? []) : [])
  }, [])
  useEffect(() => { void load() }, [load])

  const capability = useMemo(() => registry.find((c) => c.id === selected) ?? null, [registry, selected])
  const fields = useMemo(() => flattenSchema(capability?.inputSchema), [capability])

  const invoke = async () => {
    if (!capability) return
    if (capability.effect !== 'READ_ONLY') { setError({ kind: 'blocked', message: '本工作台只允许 READ_ONLY 能力' }); return }
    setBusy(true); setError(null); setResult(null)
    const input: Record<string, unknown> = {}
    for (const field of fields) {
      const raw = values[field.path]
      if (raw === undefined || raw === '') continue
      const parsed: unknown = field.type === 'integer' || field.type === 'number' ? Number(raw) : raw
      if (field.path.includes('.')) {
        const [head, child] = field.path.split('.')
        const bucket = (input[head] as Record<string, unknown> | undefined) ?? {}
        bucket[child] = parsed
        input[head] = bucket
      } else {
        input[field.path] = parsed
      }
    }
    const body = { input }
    setRequestText(`POST /api/v1/capabilities/${capability.id}:invoke\n${JSON.stringify(body, null, 2)}`)
    const res = await apiRequest<InvokeResult>(`/api/v1/capabilities/${encodeURIComponent(capability.id)}:invoke`, { method: 'POST', body })
    setBusy(false)
    if (res.ok) { setResult(res.data); return }
    const code = (res.error as { businessCode?: string } | null)?.businessCode
    setError({
      kind: res.status === 401 ? 'unauthenticated' : res.status === 403 ? 'forbidden' : res.status === 0 ? 'network' : 'error',
      message: res.error?.message ?? `HTTP ${res.status}`,
      ...(code ? { code } : {}),
    })
  }

  return (
    <div className="grid gap-3" data-testid="copilot-workspace">
      <Panel title="自然语言查询（只读）" right={<Badge tone="info">经 Gateway 执行</Badge>}>
        <div className="text-[11.5px] text-muted">
          用中文描述要查的设备与时间窗口。服务端按你的权限与设备作用域发现能力，模型只生成调用计划，
          <b className="text-slate-300">真正执行由服务端 Gateway 完成</b>（执行时重新鉴权并写入调用审计）。
          对话与本页/侧边助手**共用同一会话**（不另建第二套 AI 会话）。
        </div>
        <div className="mt-3 h-[420px] overflow-hidden rounded-lg border border-edge" data-testid="copilot-page-panel">
          <CopilotPanel variant="inline" />
        </div>
      </Panel>

      <Panel title="AI Copilot · 只读能力工作台" right={<Badge tone="info">Registry {registry.length} 项</Badge>}>
        <div className="text-[11.5px] text-muted">
          能力由服务端 Registry 与 Gateway 提供；本工作台**只**调用 READ_ONLY 能力，不提供写操作、自动确认或规划代理。
          身份、设备作用域与审计均由服务端判定（当前登录会话）。
        </div>
        {state === 'loading' ? <Empty>正在读取能力注册表…</Empty> : null}
        {state === 'unauthenticated' ? <Empty data-testid="copilot-401">会话已失效（401）：请重新登录后查看能力</Empty> : null}
        {state === 'forbidden' ? <Empty data-testid="copilot-403">权限不足（403）：当前主体无权查看能力注册表</Empty> : null}
        {state === 'unavailable' ? <Empty>能力注册表不可达（服务未启动或网络故障）</Empty> : null}
        {state === 'ready' && registry.length === 0 ? <Empty>Registry 为空：服务端未注册任何只读能力</Empty> : null}

        <details className="mt-3 rounded-md border border-edge bg-base-950/60 px-3 py-2" data-testid="copilot-advanced">
          <summary className="cursor-pointer text-[11.5px] text-slate-300">高级（工程诊断）：能力注册表与业务能力契约</summary>
          <div className="mt-1 text-[10.5px] text-muted">以下是服务端 Registry 与业务能力目录的原始契约，供工程诊断与联调使用；日常使用只需上方的自然语言查询。</div>
        {state === 'ready' && registry.length > 0 ? (
          <div className="mt-3 grid gap-2 md:grid-cols-2">
            <div className="rounded-md border border-edge">
              <div className="border-b border-edge px-2 py-1 text-[11.5px] text-muted">Registered Capabilities（可受控调用）</div>
              <ul className="divide-y divide-edge/60">
                {registry.map((cap) => (
                  <li key={cap.id} className="px-2 py-1.5 text-[11.5px]">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button type="button" data-testid={`copilot-cap-${cap.id}`}
                        className={`text-left ${selected === cap.id ? 'text-sky-300 underline' : 'text-slate-200 hover:underline'}`}
                        onClick={() => { setSelected(cap.id); setValues({}); setResult(null); setError(null); setRequestText('') }}>
                        {cap.title}
                      </button>
                      <Badge tone={cap.effect === 'READ_ONLY' ? 'ok' : 'danger'}>{cap.effect}</Badge>
                      <span className="mono text-[10px] text-muted">{cap.id}</span>
                    </div>
                    <div className="mt-0.5 text-[10.5px] text-muted">{cap.description}</div>
                    <div className="mt-0.5 text-[10px] text-muted">权限：{cap.permission.action}（{cap.permission.scope}） · v{cap.version}</div>
                  </li>
                ))}
              </ul>
            </div>
            <div className="rounded-md border border-edge">
              <div className="border-b border-edge px-2 py-1 text-[11.5px] text-muted">Business Capability Catalog（仅发现，无执行入口）</div>
              <ul className="max-h-[320px] divide-y divide-edge/60 overflow-auto">
                {catalog.map((item, index) => (
                  <li key={`${item.id}-${index}`} className="px-2 py-1 text-[11px]">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-slate-200">{item.title ?? item.name ?? item.id}</span>
                      <span className="mono text-[10px] text-muted">{item.id}</span>
                      {item.method ? <Badge tone="muted">{item.method}</Badge> : null}
                      {item.effect ? <Badge tone={item.effect === 'READ_ONLY' ? 'ok' : 'warn'}>{item.effect}</Badge> : null}
                    </div>
                    {item.path ? <div className="mono text-[10px] text-muted">{item.path}</div> : null}
                  </li>
                ))}
              </ul>
            </div>
          </div>
        ) : null}
        </details>
      </Panel>

      {capability ? (
        <Panel title={`调用：${capability.title}`} right={<Badge tone="info">{capability.effect}</Badge>}>
          <div className="grid gap-2 md:grid-cols-2">
            {fields.length === 0 ? <div className="text-[11px] text-muted">该能力无需输入参数</div> : null}
            {fields.map((field) => (
              <label key={field.path} className="text-[11.5px] text-muted">
                {field.path}{field.required ? <span className="text-amber-300"> *</span> : null}
                <input data-testid={`copilot-input-${field.path}`}
                  className="mt-1 w-full rounded-md border border-edge bg-base-900 px-2 py-1.5 text-[11.5px] text-slate-200"
                  value={values[field.path] ?? ''}
                  onChange={(event) => setValues((prev) => ({ ...prev, [field.path]: event.target.value }))}
                  placeholder={field.description ?? field.type} />
              </label>
            ))}
          </div>
          <div className="mt-2 flex items-center gap-2">
            <button type="button" data-testid="copilot-invoke"
              className="rounded-md border border-edge px-2.5 py-1 text-[11.5px] text-slate-200 hover:bg-white/5 disabled:opacity-40"
              disabled={busy} onClick={() => void invoke()}>
              {busy ? '调用中…' : '调用 Gateway（只读）'}
            </button>
            <span className="text-[10.5px] text-muted">经服务端 Gateway 鉴权、作用域校验与审计</span>
          </div>

          {error ? (
            <div className="mt-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-1.5 text-[11px] text-amber-200" data-testid="copilot-error">
              {error.kind === 'unauthenticated' ? '会话已失效（401）：请重新登录' : null}
              {error.kind === 'forbidden' ? '权限不足（403）：当前主体无权调用该能力或该设备作用域' : null}
              {error.kind === 'network' ? '服务不可达：' : null}
              {error.kind === 'blocked' ? '已阻止：' : null}
              {error.kind === 'error' ? '调用被拒绝：' : null}
              {error.code ? ` [${error.code}] ` : ' '}{error.message}
            </div>
          ) : null}

          {requestText ? (
            <details className="mt-2 rounded-md border border-edge bg-base-950 px-2 py-1">
              <summary className="cursor-pointer text-[10.5px] text-muted">请求（可复核）</summary>
              <pre data-testid="copilot-request" className="mono mt-1 overflow-auto text-[10px] text-slate-300">{requestText}</pre>
            </details>
          ) : null}

          {result ? (
            <div className="mt-2 rounded-md border border-edge bg-base-950 px-2 py-1.5" data-testid="copilot-result">
              <div className="flex flex-wrap items-center gap-2 text-[11px]">
                <span className="text-slate-200">结果</span>
                {result.readiness ? <Badge tone={tone(result.readiness)}>{result.readiness}</Badge> : null}
                {result.definitionVersion ? <span className="mono text-[10px] text-muted">{result.definitionVersion}</span> : null}
                {result.capabilityId ? <span className="mono text-[10px] text-muted">{result.capabilityId}</span> : null}
              </div>
              {result.reasonCodes && result.reasonCodes.length > 0 ? (
                <div className="mt-1 text-[10.5px] text-amber-300">原因码：{result.reasonCodes.join(', ')}</div>
              ) : null}
              {result.evidenceRefs && result.evidenceRefs.length > 0 ? (
                <div className="mt-1 text-[10px] text-muted">证据引用：{result.evidenceRefs.slice(0, 6).join(', ')}</div>
              ) : null}
              <pre className="mono mt-1 max-h-[320px] overflow-auto text-[10.5px] text-slate-200">{JSON.stringify(result.data ?? {}, null, 2)}</pre>
            </div>
          ) : null}
        </Panel>
      ) : null}
    </div>
  )
}
