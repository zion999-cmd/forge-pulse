# 产品 UI 信息架构（P012/W0，基线 `e88cfec`）

> 可直接查看的设计稿：**`docs/product/prototype/index.html`**（纯静态，`file://` 打开即可）；
> 截图：`docs/product/screenshots/p012-01..13-*.png`；生成命令：`npm run verify:product.p012`。
> 原型顶部固定标注「设计原型 · 非生产环境 · 隔离静态示例数据 · 不连接正式业务写接口」。

## 1. 一级结构：七个工作区 + 迁移说明

```
ForgePulse 工业运行分析平台
├── 运行总览            #/overview        工厂/产线/设备状态 · 关键指标 · 异常 · OEE 就绪 · 待办
├── 设备与采集          #/equipment       设备（统一模型）· 端点 · 点位 · 实时信号 · 采集诊断 · 本设备配置
│     └── 设备详情      #/equipment?id=…  概览 / 端点与点位 / 实时信号 / 采集诊断 / 本设备配置
├── 工艺与分析          #/analysis        分析模块框架：OEE（已上线）+ 停机损失/节拍/可靠性/质量/能源（规划）
├── 生产业务            #/production      就绪向导：班次 → 节拍 → 计划 → 质量 → 周期确认 → OEE 就绪
├── 配置与治理          #/governance      结构化配置 · 校验 · 草稿 · 仿真 · 审批 · 发布四类事实 · 回滚 · 审计
├── 系统集成            #/integrations    来源健康 · 导入收据 · 对账差异 · 来源映射（只读）
├── AI Copilot          #/copilot         能力发现（只读）· 受控只读调用 · 结果区
└── 旧 Dashboard 迁移   #/migration       旧页面 → 新位置映射（迁移期说明）
```

**导航原则**

1. 一级导航 = **用户任务**，不是技术模块；"配置工作台/诊断页"这类实现视角的命名不再作为一级入口。
2. 设备详情是**工作区内的对象视图**，不是一级导航项。
3. 未上线的区/模块带「规划中」标记，点开只给说明，**不显示任何数据**（避免把未实现当已上线）。
4. 全局顶栏固定展示数据来源三件事：模拟数据 / 真实 Modbus TCP 协议 / 未经现场验证 / 事件来源 UNKNOWN。

## 2. 工作区内容分解

| 工作区 | 区块 | 数据来源（API） | 状态 |
| --- | --- | --- | --- |
| 运行总览 | KPI 六项（在线/运行/周期/正式产量/OEE 就绪/异常） | `/equipment`、`/health`、`/cycles`、`/business/.../oee-evaluations/latest` | 已实现可迁 |
| | 产线与设备状态表 | `/equipment`、`/equipment/:id/state`、SSE `/stream` | 已实现可迁 |
| | 异常与缺口摘要 | `/diagnostics/delivery`、`/business/.../operations`（unresolved/conflicts） | 已实现可迁 |
| | 工厂树 | `/equipment`（工厂/产线/设备归属） | 需 `/api/v1/plants` 之类只读视图（**新增只读接口**） |
| | OEE 就绪度 | `/business/.../oee-evaluations` readiness | 已实现 |
| 设备与采集 | 设备列表 + 统一设备模型 | `/equipment` | 已实现 |
| | 端点与点位（编辑 → 草稿） | `/equipment`、`/config/{validate,drafts}` | 读取已实现；**编辑走配置草稿需第一批补齐交互** |
| | 实时信号 | `/equipment/:id/state` + `/stream` | 已实现 |
| | 采集诊断 | `/diagnostics/{delivery,time}`、`/metrics/runtime` | 已实现（界面入口新增） |
| 工艺与分析 | OEE 模块（A/P/Q + readiness + reasonCodes + 历史 + Replay） | `/business/{oee-evaluations,…}` | 已实现（缺"就绪数据准备入口"，见生产业务） |
| | 其他分析模块占位 | — | **未实现**，只占位 |
| 生产业务 | 就绪向导（6 步） | `/business/.../operations/*`、`/business/facts*`、`/business/cycle-confirmations` | 后端已实现，**界面全新** |
| | 周期确认表（确认/修正） | `cycle-confirmations` | 后端已实现（P010 B6），**界面全新** |
| | 业务事实表（数量/来源/理由/提交者/确认者） | `/business/.../facts` | 后端已实现，界面需修显示（第一批） |
| 配置与治理 | 版本列表 + 状态 | `/config/versions` | 已实现 |
| | 发布状态（四类已实现事实 + 回执未实现） | `/config/versions/:id/{approve,activate,rollback}` + `/config/runtime` | **P012/W1 已实现**（approved / PENDING_EFFECTIVE / APPLIED / RELOAD_REQUIRED 分开显示；采集端回执标注未实现） |
| | 仿真（只读） | `/config/versions/:id/simulate` | 已实现（界面交互待完善） |
| | 回滚 | `/config/versions/:id/rollback` | 已实现（界面可达性依赖第一批修复） |
| | 审计 | `/config/audit` | 已实现，**界面全新** |
| 系统集成 | 来源健康/收据/对账 | `/integrations/:source/health`、`/integrations/reconcile` | 后端已实现（Mock HTTP），**界面全新**；真实厂商未对接 |
| | 来源↔主体映射 | 部署配置（`FORGEPULSE_INTEGRATION_SUBJECTS`） | 只读展示；管理界面**不在本阶段** |
| AI Copilot | 能力发现 | `/api/v1/capabilities`（**4 项注册只读能力，可 invoke**）、`/api/v1/business/capabilities`（**16 项目录，仅可发现，无 invoke**） | 后端已实现，**界面全新** |
| | 只读调用 | `/capabilities/:id:invoke`（READ_ONLY_ONLY） | 后端已实现（P006 网关），界面受控 |
| | 自然语言/多工具编排 | — | **不在 P012** |

## 3. 统一设备模型（取代"压力机/焊机作为顶层"）

```
设备（Equipment）
├── 身份：equipmentId（稳定业务 ID）、code（PRS-01）、name
├── 类型：equipmentTypeId → 工艺编译结果（press / welder / unclassified）
├── 归属：factory → workshop → line → equipment_assignment（含生效区间）
├── 采集：endpoints[]（Modbus TCP host/port/unitId）→ points[]（通道/地址/极性/去抖）
├── 规则：ruleBindings[]（规则版本 + 生效区间）
└── 运行：state（通信/质量/阶段）、cycles、facts、configVersion
```

界面含义：

| 类型 | 概览 | 采集诊断 | 周期/分析 | 说明 |
| --- | --- | --- | --- | --- |
| `press` | 动作/周期/阶段 | 是 | 是 | P007 压力机工艺 |
| `welder` | 焊弧/焊接时长 | 是 | 是 | P007 焊接工艺 |
| `unclassified`（第三类，如清洗槽） | DI 电平/通信 | 是 | **否** | 可采集不可分析（A09b DEFERRED），界面明确说明"需绑定工艺规则" |

前端不再按 `press/welder` 分页面；差异通过**设备类型的工艺视图组件**表达（详见 implementation-plan 第二批）。

## 4. 分析模块框架（OEE 为第一个标准模块）

```
AnalysisModule {
  key, name, state: 'live' | 'planned' | 'future',
  dataDependencies: [ { fact|derived, readiness } ],
  readiness: READY | INSUFFICIENT_DATA | CONFLICT | NOT_APPLICABLE,
  views: [ 指标卡 / 趋势 / 明细 / 缺口清单 ],
  actions: [ 去补齐数据（跳生产业务） , 导出（只读） , Replay ]
}
```

规则：

1. 模块**必须**声明数据依赖与 readiness 口径；没有数据就返回 `INSUFFICIENT_DATA` 与 reasonCodes。
2. `planned`/`future` 模块在 UI 只展示"依赖什么数据"，不展示数值。
3. 新模块（停机损失/节拍/可靠性/质量/能源）必须各自提交口径提案，不在 P012 实现。

## 5. 身份与会话（界面形态）

```
登录页  →  会话（服务端签发，浏览器只保存会话凭据）
        →  顶栏/侧栏显示：主体、角色、设备作用域
        →  每个动作按 服务端 RBAC 判定；界面只做“提前禁用 + 说明原因”
```

| 界面元素 | 内容 | 与后端关系 |
| --- | --- | --- |
| 登录 | 企业 SSO / 平台账号（**W0 不选型**，D-1 待决策） | 复用 P010 `authenticate` |
| 主体信息 | subject、displayName、roles[]、scopes[] | 复用 `business_principal`/`business_role_grant` |
| 操作权限提示 | 例如"需要 approver 且非提交者" | 复用 `authorize(action, equipmentId)` |
| 无权限态 | 按钮禁用 + 原因（`CONFIG_DUTY_SEPARATION` 等） | 与后端错误码一一对应，不自行编造 |
| Token 输入框 | **移除**（迁移期保留在旧页面） | — |

## 6. 旧 Dashboard 迁移（不推倒重来）

| 旧路由（现在可用） | 新位置 | 迁移动作 | 迁移期策略 |
| --- | --- | --- | --- |
| `/#/` | `#/overview` | 保留设备卡与趋势，增加工厂树/就绪/待办 | 旧页面保留，顶部提示"已迁移" |
| `/#/press/:id`、`/#/welder/:id` | `#/equipment?id=…` | 用统一设备模型 + 类型视图组件 | 旧路由 302 → 新页（带设备 ID） |
| `/#/history` | `#/analysis` + 设备页历史 Tab | 事件/周期查询保留，增加分析模块框架 | 旧页只读 |
| `/#/diagnostics` | `#/equipment` → 采集诊断 Tab | 点位增删改改为配置草稿 | **重点**：消除"前端内存点位操作"误导 |
| `/#/config` | `#/governance` | 结构化配置 + 发布状态 + 审计 | 旧页保留直至新页功能覆盖 |
| （无） | `#/production`、`#/integrations`、`#/copilot` | 新增 | — |

迁移三条硬性要求：

1. 新旧页面**共用同一正式 API**，不产生第二套数据路径；
2. 迁移期旧页面**不再新增功能**，只修缺陷；
3. 每次迁移必须保留旧路由一段时间（可回退），并记录在 `docs/status.md`。

## 7. 原型与真实实现的边界

| 原型有 | 真实实现 |
| --- | --- |
| 静态示例数据（固定 JSON） | 正式 API + SSE |
| 按钮只弹提示 | 真实请求 + 服务端 RBAC/审计 |
| OEE 就绪度示例值 | 后端 readiness 派生 |
| 配置流程"推进下一步" | 真实 `config.version.{approve,activate,rollback}` + `config.runtime` |
| Copilot 结果区占位 | `/capabilities/:id:invoke`（只读）返回结构 |

原型**不连接任何写接口**，也不代表已完成产品；页面顶部固定声明。
