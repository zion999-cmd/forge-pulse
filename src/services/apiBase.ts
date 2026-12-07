/**
 * P012 / W2-2 · 统一 HTTP API 基址（单一来源）
 *
 * `apiClient`（认证/会话）与 `liveApi`（业务数据）必须指向**同一后端**，
 * 否则 Cookie 会话与业务请求会打到不同服务器。浏览器产品运行使用 `VITE_API_BASE`；
 * 验证/嵌入场景可运行时改写。
 */
const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env
/** `npm run start` 会把实际 API 地址内联注入 index.html（同步可用，优先级最高） */
function injectedApiBase(): string | null {
  const value = (globalThis as { __FP_API_BASE__?: unknown }).__FP_API_BASE__
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

let base = injectedApiBase() ?? env?.VITE_API_BASE ?? 'http://127.0.0.1:8104'

/** 环回地址别名集合：同一台机器的不同写法，但**在浏览器里是不同站点** */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

/**
 * 环回别名对齐（真实缺陷修复）：
 * `http://localhost:5279` 的页面调用 `http://127.0.0.1:8104` 时，两者是**跨站点**（cross-site），
 * 服务端会话 Cookie 为 `SameSite=Strict`，浏览器既不会保存也不会回传 → 登录返回 200 但会话立即丢失，
 * 表现为"登录后仍在登录页"。因此当页面与 API 都是环回别名时，把 API 的 Host 对齐成页面 Host，
 * 使二者同站。**不降低任何 Cookie 安全检查**（Secure/HttpOnly/SameSite 保持不变），
 * 也不放宽服务端来源白名单（仍按显式白名单校验）。
 */
function alignLoopbackHost(raw: string): string {
  if (typeof location === 'undefined') return raw
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return raw
  }
  const pageHost = location.hostname
  if (url.hostname === pageHost) return raw
  // 仅在同为环回别名时对齐；跨机器/正式域名一律不改（由部署的同源反向代理负责）
  if (!LOOPBACK_HOSTS.has(url.hostname) || !LOOPBACK_HOSTS.has(pageHost)) return raw
  url.hostname = pageHost
  return url.toString().replace(/\/+$/, '')
}

export function getApiBase(): string {
  return alignLoopbackHost(base)
}

/**
 * 运行时 API 地址（修复"构建期地址与运行期不一致"的根因）：
 * `npm run start` 会把实际 API 地址写进 `dist/fp-runtime.json`；页面启动时读取它并覆盖构建期常量。
 * 这样即使 dist 是旧构建（例如曾用另一个端口构建过）或改过端口，UI 也始终请求**真实启动的 API**。
 * 读取失败（开发服务器/文件缺失）时保持构建期值，不改变任何鉴权行为。
 */
export async function loadRuntimeApiBase(timeoutMs = 1500): Promise<string> {
  if (typeof fetch !== 'function' || typeof location === 'undefined') return getApiBase()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch('/fp-runtime.json', { cache: 'no-store', signal: controller.signal })
    if (!res.ok) return getApiBase()
    const body = (await res.json()) as { apiBase?: unknown }
    if (typeof body.apiBase === 'string' && body.apiBase.trim().length > 0) {
      setApiBase(body.apiBase.trim())
    }
  } catch {
    // 读取不到运行时配置不是错误：保持构建期地址
  } finally {
    clearTimeout(timer)
  }
  return getApiBase()
}

export function setApiBase(next: string): void {
  base = next.replace(/\/+$/, '')
}

export function resetApiBase(): void {
  base = injectedApiBase() ?? env?.VITE_API_BASE ?? 'http://127.0.0.1:8104'
}
