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
 * 默认数据源：**产品运行必须是 live**。只有显式声明 `VITE_DATA_SOURCE=mock`
 * 才进入独立的 UI 演示模式（Mock 不得混入产品运行）。
 */
const DEFAULT_KIND: ProviderKind =
  (import.meta.env.VITE_DATA_SOURCE as ProviderKind | undefined) === 'mock' ? 'mock' : 'live'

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
