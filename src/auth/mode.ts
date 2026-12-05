/**
 * P012 / W2-2 · 认证/运行模式判定（单一来源）
 *
 * 旧 Bearer / Mock 兼容模式必须由**显式配置**开启（`VITE_LEGACY_AUTH=1` 或 `VITE_DATA_SOURCE=mock`），
 * 不因服务端返回 503 / 网络故障自动放开正式工作区。
 */
const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env

export function isLegacyModeExplicit(): boolean {
  return env?.VITE_LEGACY_AUTH === '1' || env?.VITE_DATA_SOURCE === 'mock'
}
