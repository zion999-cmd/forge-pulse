import { create } from 'zustand'
import { createDataProvider, LiveEquipmentProvider, MockEquipmentProvider } from '../providers'
import type { DemoControlAPI, EquipmentDataProvider, LiveProviderState } from '../providers'
import type { ProviderSnapshot } from '../models/types'

/** 数据源工厂：未来接入真实采集服务时，仅需在此替换 Provider 实现 */
export const dataProvider = createDataProvider()
dataProvider.start()

/**
 * 演示控制仅在**显式 Mock 模式**下可用；Live 模式下为 null（不得用类型断言冒充有效控制器）。
 * 页面必须判空后再渲染/调用（Live 模式不展示任何 Mock 专属操作）。
 */
const demoApi: DemoControlAPI | null =
  dataProvider instanceof MockEquipmentProvider ? dataProvider.demo : null

interface AppState {
  snapshot: ProviderSnapshot
  provider: EquipmentDataProvider
  /** Live 模式为 null（显式 Mock 模式才有控制器） */
  demo: DemoControlAPI | null
  demoPanelOpen: boolean
  setDemoPanelOpen: (open: boolean) => void
  /** 正式数据源状态（live 时展示真实错误/离线，不回退 Mock） */
  liveState: LiveProviderState | null
}

export const useAppStore = create<AppState>()((set) => {
  // Provider 每次 notify（轮询/SSE/状态变化）都同步快照与 live 状态，
  // 保证 connecting/online/degraded/offline 与顶部提示一致。
  dataProvider.subscribe(() =>
    set({
      snapshot: dataProvider.getSnapshot(),
      ...(dataProvider instanceof LiveEquipmentProvider ? { liveState: dataProvider.getState() } : {}),
    }),
  )
  // 状态变化可能不伴随快照变化（例如 SSE 断线）：单独低频同步 live 状态
  const liveTimer =
    dataProvider instanceof LiveEquipmentProvider
      ? setInterval(() => set({ liveState: (dataProvider as LiveEquipmentProvider).getState() }), 1_000)
      : null
  if (liveTimer !== null && typeof liveTimer === 'object' && 'unref' in liveTimer) {
    ;(liveTimer as unknown as { unref?: () => void }).unref?.()
  }
  return {
    snapshot: dataProvider.getSnapshot(),
    provider: dataProvider,
    demo: demoApi,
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
    demo: demoApi,
  }
}

export const useSnapshot = () => useAppStore((s) => s.snapshot)
export const useLiveState = () => useAppStore((s) => s.liveState)
export const useProviderKind = () => (dataProvider instanceof LiveEquipmentProvider ? 'live' : 'mock')
export const useDemo = () => useAppStore((s) => s.demo)
