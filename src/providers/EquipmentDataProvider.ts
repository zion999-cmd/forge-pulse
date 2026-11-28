import type {
  CycleRecord,
  DataSourceMode,
  EquipmentEvent,
  EventQuery,
  ProviderSnapshot,
} from '../models/types'

/**
 * 数据访问统一契约。
 *
 * Dashboard 只依赖本接口，不依赖具体实现：
 *  - MockEquipmentProvider：本地模拟事件源（当前演示阶段）
 *  - LiveEquipmentProvider：未来对接 Modbus 采集服务（REST + WebSocket）
 *
 * 切换实现只需修改 src/providers/index.ts 中的工厂。
 */
export interface EquipmentDataProvider {
  readonly mode: DataSourceMode
  start(): void
  stop(): void
  getSnapshot(): ProviderSnapshot
  subscribe(listener: () => void): () => void
  queryEvents(query: EventQuery): EquipmentEvent[]
  queryCycles(query: EventQuery): CycleRecord[]
}

/** Provider 工厂签名，便于按环境变量切换 mock / live */
export type EquipmentDataProviderFactory = () => EquipmentDataProvider
