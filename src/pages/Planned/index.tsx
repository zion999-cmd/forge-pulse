/**
 * P012 / W2-1 · 未上线工作区占位页
 *
 * 纪律：只说明"规划中"与依赖，**不展示任何数据**，也不调用任何写接口，
 * 避免把未实现能力当成已上线产品。
 */
import { Badge, Panel } from '../../components/ui'

export function PlannedWorkspacePage({
  title,
  status,
  summary,
  dependencies,
}: {
  title: string
  status: string
  summary: string
  dependencies: readonly string[]
}) {
  return (
    <div className="grid gap-3">
      <Panel
        title={title}
        right={
          <div className="flex items-center gap-1.5">
            <Badge tone="warn">规划中</Badge>
            <Badge tone="muted">未上线</Badge>
          </div>
        }
      >
        <div className="text-[12px] text-slate-300">{summary}</div>
        <div className="mt-2 text-[11px] text-muted">
          当前阶段（{status}）该工作区只保留入口与说明，不展示数据、不调用写接口；上线条件与验收口径见
          `docs/product/ui-implementation-plan.md`。
        </div>
        <ul className="mt-2 list-disc pl-5 text-[11px] text-muted">
          {dependencies.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      </Panel>
    </div>
  )
}

export function IntegrationsPlannedPage() {
  return (
    <PlannedWorkspacePage
      title="系统集成"
      status="P012 第二批"
      summary="外部来源（MES/QMS/ERPNext）的健康、导入收据与对账差异。后端已具备 integrations 契约与只读发现端点，但本批不开发界面。"
      dependencies={[
        '来源↔主体映射的管理方式（部署配置现状）',
        '导入收据与对账结果的只读查询契约（已有 API，待界面接线）',
        '真实厂商联调另行安排（当前为 Mock HTTP 夹具）',
      ]}
    />
  )
}

export function CopilotPlannedPage() {
  return (
    <PlannedWorkspacePage
      title="AI Copilot"
      status="P012 第三批"
      summary="基于 Capability Registry 的能力发现与受控只读调用。自然语言分析、多工具编排与写操作代理均不在当前范围。"
      dependencies={[
        '能力发现界面（业务 16 项 + 平台 4 项只读）',
        '受控只读调用与结果展示（不允许写操作）',
        '登录/会话能力（第二批）',
      ]}
    />
  )
}
