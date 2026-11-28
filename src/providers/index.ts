import { MockEquipmentProvider } from './MockEquipmentProvider'
import type { EquipmentDataProvider } from './EquipmentDataProvider'

export type { EquipmentDataProvider, EquipmentDataProviderFactory } from './EquipmentDataProvider'
export { MockEquipmentProvider } from './MockEquipmentProvider'
export type { DemoControlAPI } from './MockEquipmentProvider'

export type ProviderKind = 'mock' | 'live'

const DEFAULT_KIND = (import.meta.env.VITE_DATA_SOURCE as ProviderKind | undefined) ?? 'mock'

/**
 * 数据源工厂（唯一替换点）。
 *
 * 接入真实采集服务时：
 *   1. 新建 LiveEquipmentProvider 实现 EquipmentDataProvider；
 *   2. 在此登记 live 分支；
 *   3. 设置 VITE_DATA_SOURCE=live，页面代码无需改动。
 */
export function createDataProvider(kind: ProviderKind = DEFAULT_KIND): EquipmentDataProvider {
  switch (kind) {
    case 'live':
      // 真实采集服务尚未接入，回退到 Mock 以保证演示可用
      console.warn('[provider] live 数据源尚未接入，已回退到 MockEquipmentProvider')
      return new MockEquipmentProvider()
    case 'mock':
    default:
      return new MockEquipmentProvider()
  }
}
