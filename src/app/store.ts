import { create } from 'zustand'
import { createDataProvider, LiveEquipmentProvider } from '../providers'
import type { EquipmentDataProvider, LiveProviderState } from '../providers'
import type { ProviderSnapshot } from '../models/types'

/** 数据源工厂：未来接入真实采集服务时，仅需在此替换 Provider 实现 */
export const dataProvider = createDataProvider()
/**
 * P012 / W2-2：受保护数据（Live）**不得**在模块初始化时启动——
 * 未认证状态下发受保护业务请求会泄露"有人在线"并产生 401 噪声。
 * 由会话生命周期驱动：authenticated → start（幂等）；anonymous/退出 → stop。
 * 显式 Mock 演示模式保持原有行为（无受保护请求，直接启动）。
 */
export const isMockProvider = (): boolean => !(dataProvider instanceof LiveEquipmentProvider)
let providerStarted = false
export function startDataProvider(): void {
  if (providerStarted) return
  dataProvider.start()
  providerStarted = true
}
export function stopDataProvider(): void {
  if (!providerStarted) return
  const stoppable = dataProvider as unknown as { stop?: () => void; dispose?: () => void }
  if (typeof stoppable.stop === 'function') stoppable.stop()
  else if (typeof stoppable.dispose === 'function') stoppable.dispose()
  providerStarted = false
}
export const isDataProviderStarted = (): boolean => providerStarted

// Mock 演示模式：保持既有"页面打开即演示"的行为
if (isMockProvider()) startDataProvider()

interface AppState {
  snapshot: ProviderSnapshot
  provider: EquipmentDataProvider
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
    liveState: dataProvider instanceof LiveEquipmentProvider ? dataProvider.getState() : null,
  }
})

/** 仅开发/验收环境暴露，用于自动化验收脚本读取统一数据源 */
if (import.meta.env.DEV) {
  ;(window as unknown as Record<string, unknown>).__OEE__ = {
    provider: dataProvider,
    getSnapshot: () => dataProvider.getSnapshot(),
  }
}

// 供自动化断言"产品运行的数据源类型"（生产构建恒为 live；mock 仅开发/测试入口）
if (typeof document !== 'undefined') {
  document.documentElement.dataset.providerKind = dataProvider instanceof LiveEquipmentProvider ? 'live' : 'mock'
}

export const useSnapshot = () => useAppStore((s) => s.snapshot)
export const useLiveState = () => useAppStore((s) => s.liveState)
export const useProviderKind = () => (dataProvider instanceof LiveEquipmentProvider ? 'live' : 'mock')
