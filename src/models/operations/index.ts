/**
 * P010 · 标准设备运营与业务事实
 *
 * W1：业务事实与身份契约（facts）
 * W2：设备运营状态、停机事件/原因、班次与计划停机（operatingState / downtime / schedule）
 * W3：生产上下文 / 标准节拍 / 产量与质量事实 / 修订链（context / counts / revision）
 * W4：OEE readiness、指标计算、输入快照与周期候选确认契约（metrics）
 *
 * 仍为纯 TS：不含数据库、HTTP API（W5）或能力网关（W6）。
 */
export * from './facts'
export * from './operatingState'
export * from './downtime'
export * from './schedule'
export * from './context'
export * from './counts'
export * from './revision'
export * from './metrics'
