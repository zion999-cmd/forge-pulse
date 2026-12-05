/**
 * P012 / W2-2 · 统一 HTTP API 基址（单一来源）
 *
 * `apiClient`（认证/会话）与 `liveApi`（业务数据）必须指向**同一后端**，
 * 否则 Cookie 会话与业务请求会打到不同服务器。浏览器产品运行使用 `VITE_API_BASE`；
 * 验证/嵌入场景可运行时改写。
 */
const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env
let base = env?.VITE_API_BASE ?? 'http://127.0.0.1:8090'

export function getApiBase(): string {
  return base
}

export function setApiBase(next: string): void {
  base = next.replace(/\/+$/, '')
}

export function resetApiBase(): void {
  base = env?.VITE_API_BASE ?? 'http://127.0.0.1:8090'
}
