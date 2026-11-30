/**
 * P008 · 执行核心公开入口（纯 TS、设备无关、确定性）
 *
 * 注意：本模块**不是**生产派生入口；旧 `derive.ts` 仍是唯一生产真源（P009 才裁决切换）。
 */
export * from './types'
export * from './policy'
export * from './signals'
export * from './conditions'
export * from './runtime'
export * from './advance'
export * from './evidence'
