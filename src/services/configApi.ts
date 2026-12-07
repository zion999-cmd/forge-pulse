/**
 * P011 W1 · 配置工作台 API 客户端
 *
 * 只做 HTTP 调用（**不自造校验/编译/生效/仿真逻辑**）；权限/审计/校验/区间/摘要判定全部在服务端。
 * W1：validate / drafts / versions；W2：simulate / approve / activate / rollback / runtime。
 */

/**
 * API 基址：浏览器用 `VITE_API_BASE`；该文件也被 `server/tsconfig.json` 收录（不含 vite 类型），
 * 因此通过 `import.meta` 的结构化读取避免依赖 `vite/client` 声明。
 */
const API_BASE = ((import.meta as unknown as { env?: Record<string, string | undefined> }).env?.VITE_API_BASE ?? 'http://127.0.0.1:8090')

export interface ConfigIssueDto {
  severity: 'error' | 'warning'
  code: string
  message: string
  path?: string
}

export interface ConfigVersionDto {
  configVersionId: string
  kind: string
  version: string
  status: string
  createdAt: number
  activatedAt: number | null
  note: string
  issues: ConfigIssueDto[]
  contentDigest: string
  dataSource: { mode: 'SIMULATION' | 'FIELD'; fieldVerified: boolean; basis: string }
}

export interface ValidateResponse {
  ok: boolean
  issues: ConfigIssueDto[]
  warnings: string[]
  dataSource: { mode: string; fieldVerified: boolean; basis: string }
  identity: { equipmentIds: string[]; pointIds: string[]; contentDigest?: string; w2Fields?: string[] } | null
  compiled?: { equipment: { equipmentId: string; ruleVersion: string; pointCount: number }[] }
}

async function call<T>(path: string, init: RequestInit & { token?: string } = {}): Promise<{ status: number; body: T & { error?: { message?: string; details?: Record<string, unknown> } } }> {
  const headers = new Headers(init.headers ?? {})
  if (init.token) headers.set('authorization', `Bearer ${init.token}`)
  if (init.body) headers.set('content-type', 'application/json')
  // 统一走 Cookie 会话（credentials: include）并自动带 CSRF 头；显式 Bearer 仍可用（自动化/兼容）
  const method = String(init.method ?? 'GET').toUpperCase()
  if (method !== 'GET' && method !== 'HEAD' && !headers.has('x-forgepulse-csrf')) headers.set('x-forgepulse-csrf', '1')
  const response = await fetch(`${API_BASE}${path}`, { ...init, headers, credentials: 'include' })
  const text = await response.text()
  let parsed: unknown = text
  try {
    parsed = JSON.parse(text)
  } catch {
    /* 保留原文 */
  }
  const envelope = parsed as { data?: unknown; error?: unknown }
  return { status: response.status, body: (envelope.data ?? parsed) as T & { error?: { message?: string; details?: Record<string, unknown> } } }
}

export async function validateConfig(config: unknown, token?: string): Promise<{ status: number } & ValidateResponse> {
  const result = await call<ValidateResponse>('/api/v1/config/validate', { method: 'POST', body: JSON.stringify({ config }), token })
  return { ...result.body, status: result.status }
}

export async function saveDraft(input: {
  config: unknown
  note: string
  baseActiveConfigVersionId: string | null
  token: string
}): Promise<{ status: number; ok?: boolean; configVersionId?: string; code?: string; issues?: ConfigIssueDto[]; error?: { message?: string } }> {
  const result = await call<{ ok: boolean; configVersionId: string; issues: ConfigIssueDto[]; code?: string }>('/api/v1/config/drafts', {
    method: 'POST',
    token: input.token,
    body: JSON.stringify({ config: input.config, note: input.note, baseActiveConfigVersionId: input.baseActiveConfigVersionId }),
  })
  return { ...result.body, status: result.status }
}

export async function listVersions(token: string, kind = 'plant'): Promise<{ status: number; versions: ConfigVersionDto[] }> {
  const result = await call<{ versions: ConfigVersionDto[] }>(`/api/v1/config/versions?kind=${encodeURIComponent(kind)}`, { token })
  return { status: result.status, versions: result.body.versions ?? [] }
}

export async function getVersion(configVersionId: string, token: string): Promise<{ status: number; version?: ConfigVersionDto & { payload?: unknown } }> {
  const result = await call<{ version: ConfigVersionDto & { payload?: unknown } }>(`/api/v1/config/versions/${encodeURIComponent(configVersionId)}`, { token })
  return { status: result.status, version: result.body.version }
}


/* ------------------------------------------------------------------ */
/* P011 W2：受控发布（审批 / 生效 / 回滚 / 仿真 / 运行状态）           */
/* ------------------------------------------------------------------ */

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
  /** 待执行的未来发布计划（到期前运行配置不变） */
  pendingPlan?: { configVersionId: string; version: string; effectiveFromMs: number } | null
  /** 到期切换失败诊断（不虚报 APPLIED） */
  failure?: { code: string; atMs: number; detail: string | null } | null
  equipmentIds: string[]
  collector: { status: string; artifactPath?: string | null; artifactDigest?: string | null; reloadCommand?: string | null; message?: string }
  ruleVersions: { equipmentId: string; ruleVersion: string }[]
}

export async function describeRuntime(token: string): Promise<{ status: number; runtime?: ConfigRuntimeDto; error?: { message?: string } }> {
  const result = await call<{ runtime: ConfigRuntimeDto }>('/api/v1/config/runtime', { token })
  return { status: result.status, runtime: result.body.runtime, error: result.body.error }
}

export interface ReleaseResponse {
  status: number
  ok?: boolean
  version?: ConfigVersionDto & { approvedBy?: string | null; approvedAtMs?: number | null; effectiveFromMs?: number | null; effectiveToMs?: number | null }
  runtime?: {
    status: string
    message: string
    configVersionId?: string | null
    source?: string
    collector: { status: string; artifactPath?: string | null; artifactDigest?: string | null; reloadCommand?: string | null; message?: string }
  }
  warnings?: string[]
  code?: string
  error?: { message?: string }
}

export async function simulateVersion(input: {
  configVersionId: string
  fromMs: number
  toMs: number
  token: string
}): Promise<{ status: number; simulation?: Record<string, unknown>; error?: { message?: string } }> {
  const result = await call<{ simulation: Record<string, unknown> }>(
    `/api/v1/config/versions/${encodeURIComponent(input.configVersionId)}/simulate`,
    { method: 'POST', token: input.token, body: JSON.stringify({ fromMs: input.fromMs, toMs: input.toMs }) },
  )
  return { status: result.status, simulation: result.body.simulation, error: result.body.error }
}

export async function approveVersion(input: {
  configVersionId: string
  expectedContentDigest: string
  /** 省略 = 服务端使用本次请求的权威时间（P012/W1：客户端不再推算时间） */
  effectiveFromMs?: number
  effectiveToMs: number | null
  token: string
}): Promise<ReleaseResponse> {
  const result = await call<ReleaseResponse>(`/api/v1/config/versions/${encodeURIComponent(input.configVersionId)}/approve`, {
    method: 'POST',
    token: input.token,
    body: JSON.stringify({
      expectedContentDigest: input.expectedContentDigest,
      ...(input.effectiveFromMs === undefined ? {} : { effectiveFromMs: input.effectiveFromMs }),
      effectiveToMs: input.effectiveToMs,
    }),
  })
  return { ...result.body, status: result.status }
}

export async function activateVersion(input: {
  configVersionId: string
  expectedContentDigest: string
  expectedActiveConfigVersionId: string | null
  effectiveFromMs?: number
  token: string
}): Promise<ReleaseResponse> {
  const result = await call<ReleaseResponse>(`/api/v1/config/versions/${encodeURIComponent(input.configVersionId)}/activate`, {
    method: 'POST',
    token: input.token,
    body: JSON.stringify({
      expectedContentDigest: input.expectedContentDigest,
      expectedActiveConfigVersionId: input.expectedActiveConfigVersionId,
      ...(input.effectiveFromMs === undefined ? {} : { effectiveFromMs: input.effectiveFromMs }),
    }),
  })
  return { ...result.body, status: result.status }
}

export async function rollbackToVersion(input: {
  configVersionId: string
  expectedContentDigest: string
  expectedActiveConfigVersionId: string | null
  token: string
}): Promise<ReleaseResponse> {
  const result = await call<ReleaseResponse>(`/api/v1/config/versions/${encodeURIComponent(input.configVersionId)}/rollback`, {
    method: 'POST',
    token: input.token,
    body: JSON.stringify({
      expectedContentDigest: input.expectedContentDigest,
      expectedActiveConfigVersionId: input.expectedActiveConfigVersionId,
    }),
  })
  return { ...result.body, status: result.status }
}
