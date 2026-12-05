/**
 * P012 / W2-2 · 统一前端 API 客户端
 *
 * 设计边界（前后端分离）：
 *  - 前端**只**通过 HTTP API 访问业务能力，不内嵌任何 OEE/周期/配置业务规则；
 *  - 认证方式可替换：`credentials: 'include'`（浏览器 Cookie 会话）+ 可选 Bearer（旧集成/桌面客户端），
 *    页面组件不直接依赖 Cookie 细节；
 *  - Cookie 写请求自动携带 CSRF 头（`x-forgepulse-csrf: 1`）；
 *  - 严格区分 401（未认证）/ 403（权限不足）/ 网络故障 / 服务端 5xx；
 *  - 不在 localStorage/sessionStorage 保存密码或会话 Token。
 */
import { getApiBase } from './apiBase'

export const CSRF_HEADER = 'x-forgepulse-csrf'

export type ApiFailureKind = 'unauthorized' | 'forbidden' | 'network' | 'server' | 'client'

export interface ApiError {
  message: string
  kind: ApiFailureKind
  businessCode?: string
  codes?: readonly string[]
  reasons?: readonly string[]
}

export interface ApiResponse<T> {
  ok: boolean
  status: number
  data: T | null
  error: ApiError | null
}

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE'
  body?: unknown
  /** 旧 Bearer 客户端/集成仍可用；不传则走浏览器 Cookie 会话 */
  token?: string
  timeoutMs?: number
  signal?: AbortSignal
}

type UnauthorizedHandler = () => void
const unauthorizedHandlers = new Set<UnauthorizedHandler>()
let lastNotifiedAt = 0

/** 订阅"业务 API 401"（会话失效）：登录/会话接口自身不触发，避免循环 */
export function onUnauthorized(handler: UnauthorizedHandler): () => void {
  unauthorizedHandlers.add(handler)
  return () => unauthorizedHandlers.delete(handler)
}

function notifyUnauthorized(path: string, status: number): void {
  if (status !== 401) return
  if (path.startsWith('/api/v1/auth/')) return
  const now = Date.now()
  if (now - lastNotifiedAt < 500) return
  lastNotifiedAt = now
  for (const handler of unauthorizedHandlers) handler()
}

export function classifyFailure(status: number): ApiFailureKind {
  if (status === 401) return 'unauthorized'
  if (status === 403) return 'forbidden'
  if (status >= 500) return 'server'
  return status === 0 ? 'network' : 'client'
}

export async function apiRequest<T>(path: string, options: RequestOptions = {}): Promise<ApiResponse<T>> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 8_000)
  const onAbort = () => controller.abort()
  options.signal?.addEventListener('abort', onAbort)
  const method = options.method ?? 'GET'
  try {
    const headers: Record<string, string> = {}
    if (options.token) headers.authorization = `Bearer ${options.token}`
    if (options.body !== undefined) headers['content-type'] = 'application/json'
    // Cookie 会话的写请求必须带 CSRF 头（服务端对 Cookie 写请求强制校验）
    if (!options.token && method !== 'GET') headers[CSRF_HEADER] = '1'
    const response = await fetch(`${getApiBase()}${path}`, {
      method,
      headers,
      // Cookie 会话需要 include；显式 Bearer（旧集成/桌面客户端）**不得**自动携带浏览器 Cookie
      credentials: options.token ? 'omit' : 'include',
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      signal: controller.signal,
    })
    const text = await response.text()
    let parsed: unknown = null
    try {
      parsed = text.length === 0 ? null : JSON.parse(text)
    } catch {
      parsed = null
    }
    const envelope = parsed as { data?: unknown; error?: { message?: string; code?: string; details?: { businessCode?: string; codes?: string[]; reasons?: string[] } } } | null
    if (response.ok) return { ok: true, status: response.status, data: (envelope?.data ?? null) as T, error: null }
    notifyUnauthorized(path, response.status)
    return {
      ok: false,
      status: response.status,
      data: (envelope?.data ?? null) as T,
      error: {
        message: envelope?.error?.message ?? `HTTP ${response.status}`,
        kind: classifyFailure(response.status),
        ...(envelope?.error?.code ? { businessCode: envelope.error.code } : {}),
        ...(envelope?.error?.details?.businessCode ? { businessCode: envelope.error.details.businessCode } : {}),
        ...(envelope?.error?.details?.codes ? { codes: envelope.error.details.codes } : {}),
        ...(envelope?.error?.details?.reasons ? { reasons: envelope.error.details.reasons } : {}),
      },
    }
  } catch (err) {
    return {
      ok: false,
      status: 0,
      data: null,
      error: { message: `无法连接正式后端：${err instanceof Error ? err.message : String(err)}`, kind: 'network' },
    }
  } finally {
    clearTimeout(timeout)
    options.signal?.removeEventListener('abort', onAbort)
  }
}
