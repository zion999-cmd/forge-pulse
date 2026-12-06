/**
 * P012 / W2-1 · 七工作区导航骨架（信息架构唯一来源）
 *
 * 依据：`docs/product/ui-architecture.md` §1、`docs/product/ui-implementation-plan.md` 2.2。
 * 纪律：
 *  - 一级导航 = 用户任务（不是技术模块）；设备详情是工作区内对象视图，不占一级导航；
 *  - 未上线的区明确标注「规划中」，页面只说明依赖，**不展示任何数据**；
 *  - 旧 Dashboard 路由在迁移期保持可用（见 `LEGACY_ROUTES`），不做破坏性重定向。
 */
export type WorkspaceStatus = 'live' | 'planned'

export interface Workspace {
  key: string
  to: string
  label: string
  /** 路由前缀匹配（用于高亮） */
  match: string
  status: WorkspaceStatus
  /** 计划内的能力说明（未上线区只显示说明，不显示数据） */
  summary: string
}

export const WORKSPACES: readonly Workspace[] = [
  {
    key: 'overview',
    to: '/overview',
    label: '运行总览',
    match: '/overview',
    status: 'live',
    summary: '工厂/产线/设备状态、关键指标、异常摘要、OEE 就绪与待办',
  },
  {
    key: 'equipment',
    to: '/equipment',
    label: '设备与采集',
    match: '/equipment',
    status: 'live',
    summary: '统一设备模型：端点/点位/实时信号/采集诊断（压力机与焊机只是类型实例）',
  },
  {
    key: 'analysis',
    to: '/analysis',
    label: '工艺与分析',
    match: '/analysis',
    status: 'live',
    summary: '事件/周期/阶段历史与正式 OEE 评价、历史评价与 ORIGINAL Replay',
  },
  {
    key: 'production',
    to: '/production',
    label: '生产业务',
    match: '/production',
    status: 'live',
    summary: '班次/理想节拍/生产上下文/质量事实录入与周期确认（正式产量唯一入口）',
  },
  {
    key: 'governance',
    to: '/governance',
    label: '配置与治理',
    match: '/governance',
    status: 'live',
    summary: '配置草稿/校验/仿真/审批/生效/回滚与运行配置状态',
  },
  {
    key: 'integrations',
    to: '/integrations',
    label: '系统集成',
    match: '/integrations',
    status: 'live',
    summary: '外部来源健康与导入收据（只读；后端暂无来源清单与收据历史查询接口）',
  },
  {
    key: 'copilot',
    to: '/copilot',
    label: 'AI Copilot',
    match: '/copilot',
    status: 'live',
    summary: '能力发现（READ_ONLY Registry）与受控只读调用；不提供任何写操作',
  },
] as const

/** 迁移期保留的旧路由（旧页面继续可用，不在本批删除） */
export const LEGACY_ROUTES: readonly { to: string; label: string; replacedBy: string }[] = [
  { to: '/', label: '根路由（旧）', replacedBy: '/overview' },
  { to: '/press/press01', label: '压力机详情（旧）', replacedBy: '/equipment/press01' },
  { to: '/welder/welder01', label: '对焊机详情（旧）', replacedBy: '/equipment/welder01' },
  { to: '/history', label: '历史分析（旧）', replacedBy: '/analysis' },
  { to: '/diagnostics', label: '采集诊断（旧）', replacedBy: '/equipment/diagnostics' },
  { to: '/config', label: '配置工作台（旧）', replacedBy: '/governance' },
] as const

/** 工作区高亮：`/overview` 为正式入口，`/`（兼容入口）也归属运行总览 */
export function isWorkspaceActive(workspace: { key: string; match: string }, pathname: string): boolean {
  if (workspace.key === 'overview') return pathname === '/' || pathname.startsWith('/overview')
  return pathname === workspace.match || pathname.startsWith(`${workspace.match}/`)
}

export function workspaceByPath(pathname: string): Workspace | undefined {
  if (pathname === '/' || pathname.startsWith('/overview')) return WORKSPACES[0]
  return WORKSPACES.find((workspace) => workspace.key !== 'overview' && isWorkspaceActive(workspace, pathname))
}
