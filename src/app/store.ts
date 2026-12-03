import { create } from 'zustand'
import { createDataProvider, LiveEquipmentProvider, MockEquipmentProvider } from '../providers'
import type { DemoControlAPI, EquipmentDataProvider, LiveProviderState } from '../providers'
import type { ProviderSnapshot } from '../models/types'

/** 数据源工厂：未来接入真实采集服务时，仅需在此替换 Provider 实现 */
export const dataProvider = createDataProvider()
dataProvider.start()

/** 演示控制仅在 Mock 实现下可用；接入真实数据源时该能力自动失效 */
const demoApi: DemoControlAPI | null =
  dataProvider instanceof MockEquipmentProvider ? dataProvider.demo : null

interface AppState {
  snapshot: ProviderSnapshot
  provider: EquipmentDataProvider
  demo: DemoControlAPI
  demoPanelOpen: boolean
  setDemoPanelOpen: (open: boolean) => void
  /** 正式数据源状态（live 时展示真实错误/离线，不回退 Mock） */
  liveState: LiveProviderState | null
}

export const useAppStore = create<AppState>()((set) => {
  dataProvider.subscribe(() => set({ snapshot: dataProvider.getSnapshot() }))
  return {
    snapshot: dataProvider.getSnapshot(),
    provider: dataProvider,
    demo: demoApi as DemoControlAPI,
    demoPanelOpen: false,
    setDemoPanelOpen: (open) => set({ demoPanelOpen: open }),
    liveState: dataProvider instanceof LiveEquipmentProvider ? dataProvider.getState() : null,
  }
})

/** 仅开发/验收环境暴露，用于自动化验收脚本读取统一数据源 */
if (import.meta.env.DEV) {
  ;(window as unknown as Record<string, unknown>).__OEE__ = {
    provider: dataProvider,
    getSnapshot: () => dataProvider.getSnapshot(),
    demo: demoApi as DemoControlAPI,
  }
}

export const useSnapshot = () => useAppStore((s) => s.snapshot)
export const useLiveState = () => useAppStore((s) => s.liveState)
export const useProviderKind = () => (dataProvider instanceof LiveEquipmentProvider ? 'live' : 'mock')
export const useDemo = () => useAppStore((s) => s.demo)
