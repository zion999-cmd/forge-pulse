import { MockEquipmentProvider } from './MockEquipmentProvider'
import { LiveEquipmentProvider } from './LiveEquipmentProvider'
import type { EquipmentDataProvider } from './EquipmentDataProvider'

export type { EquipmentDataProvider, EquipmentDataProviderFactory } from './EquipmentDataProvider'
export { MockEquipmentProvider } from './MockEquipmentProvider'
export { LiveEquipmentProvider } from './LiveEquipmentProvider'
export type { LiveProviderState, LiveProviderStatus } from './LiveEquipmentProvider'
export type { DemoControlAPI } from './MockEquipmentProvider'

export type ProviderKind = 'mock' | 'live'

/**
 * 数据源边界（正式产品只能是 live）：
 *  - **生产构建**（`vite build`，`import.meta.env.PROD === true`）恒为 `live`，
 *    即使构建时误传 `VITE_DATA_SOURCE=mock` 也不会切到 Mock 业务界面；
 *  - **开发/测试**（`vite dev`）可用 `npm run dev:mock`（= `VITE_DATA_SOURCE=mock` + DEV）显式启用 Mock 测试替身，
 *    该替身不经过正式 Cookie 会话与 RBAC，**不得**用于产品运行或作为业务结果。
 */
const DEV = Boolean(import.meta.env.DEV)
const REQUESTED = (import.meta.env.VITE_DATA_SOURCE as ProviderKind | undefined) ?? 'live'
const DEFAULT_KIND: ProviderKind = DEV && REQUESTED === 'mock' ? 'mock' : 'live'

/**
 * 数据源工厂（唯一替换点）。
 *
 * 唯一替换点：
 *  - `live`（默认）：LiveEquipmentProvider → 正式 API（Collector → Ingest → 业务 API）；
 *  - `mock`：**仅**显式 UI 演示模式使用（VITE_DATA_SOURCE=mock）。
 *
 * 禁止任何形式的"live 失败回退 mock"：数据源不可用时页面必须展示真实错误/离线状态。
 */
export function createDataProvider(kind: ProviderKind = DEFAULT_KIND): EquipmentDataProvider {
  if (kind === 'mock') return new MockEquipmentProvider()
  return new LiveEquipmentProvider()
}
