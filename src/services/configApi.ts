/**
 * P011 W1 · 配置工作台 API 客户端
 *
 * 只做 HTTP 调用（**不自造校验/编译/生效逻辑**）；权限/审计/校验全部在服务端。
 * 明确不含 activate/rollback/approve/simulate 调用（属 W2）。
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
  const response = await fetch(`${API_BASE}${path}`, { ...init, headers })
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
  return { status: result.status, ...result.body }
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
  return { status: result.status, ...result.body }
}

export async function listVersions(token: string, kind = 'plant'): Promise<{ status: number; versions: ConfigVersionDto[] }> {
  const result = await call<{ versions: ConfigVersionDto[] }>(`/api/v1/config/versions?kind=${encodeURIComponent(kind)}`, { token })
  return { status: result.status, versions: result.body.versions ?? [] }
}

export async function getVersion(configVersionId: string, token: string): Promise<{ status: number; version?: ConfigVersionDto & { payload?: unknown } }> {
  const result = await call<{ version: ConfigVersionDto & { payload?: unknown } }>(`/api/v1/config/versions/${encodeURIComponent(configVersionId)}`, { token })
  return { status: result.status, version: result.body.version }
}
