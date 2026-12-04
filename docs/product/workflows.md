# 关键业务闭环与权限（P012/W0）

> 设计稿：`docs/product/prototype/index.html`（`#/governance`、`#/production`、`#/login`、`#/copilot`）。
> 每个闭环都给出：状态机 → 界面表达 → 后端映射 → 失败处理 → 权限判定。
> **原则**：界面只负责"表达与引导"，所有判定、计算、审计都在服务端；不得为让界面好看而放宽服务端约束。

## 1. 配置管理闭环（五态必须分开显示）

### 1.1 状态机

```
draft ──validate──▶ validated' ──approve──▶ approved ──activate(from<now?否)──▶ active
  │                     │                       │                                  │
  │                     └──simulate(只读)        └──activate(from>now)──▶ scheduled ─┘（到期切换）
  │                                                                        │
  └──abandon(规划)                                                         └─▶ superseded
active/archived ──rollback──▶ 新版本 origin=rollback（携带原审批证据，历史区间不改写）──▶ active
```

### 1.2 界面必须区分的**五种事实**（当前缺陷：混为一谈）

| 事实 | 数据来源 | 界面表达 | 常见错误表达 |
| --- | --- | --- | --- |
| 版本已获批准 | `config_version.status='approved'` + `approved_by/at` | 版本行徽标 `approved` + 审批人 | 用"已发布"掩盖未生效 |
| 未来计划已登记 | `scheduled_at_ms` / `PENDING_EFFECTIVE` | 徽标 `scheduled` + "运行版本未变，到期自动切换" | 显示为"已生效" ← **P011 缺陷** |
| 运行配置已切换 | `config.runtime.describe().version` + DB active 投影 | 运行版本行 + 生效区间 | 只看内存状态 |
| Collector 需重载 | `runtime.collector.status='RELOAD_REQUIRED'` | 黄色提示 + 重载指引入口 | 显示"全部生效" |
| Collector 已确认 | `collector.status='CONFIRMED'`（采集端回执/重启后校验） | 绿色徽标 + 确认时间 | 无入口，用户不知道要不要重启 |

### 1.3 生效时间默认值（修复 P011 缺陷 A1）

| 用户选择 | 界面行为 | 服务端预期 |
| --- | --- | --- |
| 留空（默认） | 默认填入 **`max(now, approvedAt + 1s)`**，并显示"将立即生效" | `activate` 成功 → `active` |
| 选择未来时间 | 显示"**已登记未来计划，运行版本在 <时间> 前保持不变**" | 200 + `PENDING_EFFECTIVE`（不得显示为已生效） |
| 选择过去时间 | 前端即禁止（min = approvedAt+1s），提示原因 | 400 `CONFIG_EFFECTIVE_INTERVAL_INVALID` |

> 注意：**不放宽**服务端"生效起点不得早于审批时刻"的约束；只修界面默认值与状态表达。

### 1.4 回滚可达性（修复 P011 缺陷 A2）

- 只要存在 `active`/`archived` 历史版本，回滚按钮**必须可用**（回滚=生成新版本，不改写历史区间）。
- P011 中"没有 active 版本 → 按钮全灰"的根因是 §1.3 的默认值缺陷；本设计用五态 + 正确默认值消除该场景。
- 回滚界面必须显示：目标版本、当前运行版本、将生成的新版本号、"历史区间不改写"说明。

### 1.5 审计（P011 缺口 A6）

| 维度 | 支持 |
| --- | --- |
| 筛选 | 时间范围、主体、操作（`config.draft/validate/approve/activate/rollback`）、结果（success/rejected/degraded） |
| 展开 | 详情（摘要、版本、错误码如 `CONFIG_DUTY_SEPARATION`） |
| 说明 | 审计与状态变更同事务；失败请求单独事务（可能 `auditDegraded`） |

### 1.6 权限判定（复用 P010，不新增模型）

| 动作 | 所需权限 | 额外约束 | 界面行为 |
| --- | --- | --- | --- |
| 校验/仿真 | `fact.read` + 配置涉及设备作用域 | 只读，不写库 | 直接可用 |
| 保存草稿 | `policy.publish` + 每台设备作用域 | 基线并发保护（`baseActiveConfigVersionId`） | 无权限 → 禁用 + 说明 |
| 审批 | `policy.publish` + 作用域 | **提交者 ≠ 审批者**（`CONFIG_DUTY_SEPARATION`）、摘要一致 | 自己是提交者 → 禁用 + 原因 |
| 生效/回滚 | `policy.publish` + 作用域 | 区间不重叠、基线一致 | 冲突 → 显示服务端错误码与原因 |

## 2. 生产数据与 OEE 闭环

### 2.1 数据链与界面位置

```
事件账本（signal/comm）
   └─▶ 工艺周期（P007/P009，只读派生）
         └─▶ 周期确认（cycle.confirm）──▶ 正式产量 production.count
班次日历 / 理想节拍 / 生产计划 / 生产上下文 / 质量计数（business_fact，DRAFT → 独立确认）
         └─▶ OEE readiness（READY / INSUFFICIENT_DATA / CONFLICT / NOT_APPLICABLE）
               └─▶ OEE 评价（A/P/Q + reasonCodes）──▶ 历史评价 ──▶ Replay（ORIGINAL 只读）
```

界面位置：

| 步骤 | 页面 | 组件 | 后端 |
| --- | --- | --- | --- |
| 1 班次 | 生产业务 步骤 1 | 班次日历表 + 新增/续期 | `operations/shifts` + `business/facts`（`shift.occurrence`） |
| 2 理想节拍 | 步骤 2 | 每设备类型节拍 + 生效区间 | `operations/ideal-cycle` |
| 3 生产计划 | 步骤 3 | 计划产量/工单号/批次 | `business/facts`（`production.plan`） |
| 4 质量事实 | 步骤 4 | 良品/报废/返工 | `business/facts`（`quality.count`） |
| 5 周期确认 | 步骤 5 | 周期表：确认/修正（原因必填） | `cycle-confirmations` |
| 6 OEE 就绪 | 步骤 6 + 工艺与分析 | 就绪清单 + 评价 | `oee-evaluations` |

### 2.2 界面必须回答的五个问题

| 问题 | 界面组件 | 数据 |
| --- | --- | --- |
| OEE 现在能不能算？ | 就绪清单顶部结论（READY / INSUFFICIENT_DATA / CONFLICT） | readiness |
| 缺哪些输入？ | 每项输入的状态徽标 + 说明 + "去录入" | `reasonCodes` + views 空态 |
| 哪些数据未确认？ | 事实状态 `DRAFT` 计数 + 周期"待确认"计数 | facts/cycles 状态汇总 |
| 哪些输入冲突？ | `CONFLICT` 徽标 + 冲突项列表（如两套计划重叠） | `operations/*.conflicts` |
| 哪些指标已具备正式条件？ | 每指标 readiness（A/P/Q 各自独立） | 评价结果 metrics[].readiness |

### 2.3 禁止事项

1. 不得用示例/估算/历史均值填充 `INSUFFICIENT_DATA`；
2. 不得让"未确认周期"计入正式产量（`production.count` 只经确认）；
3. 不得在界面自行计算 OEE/A/P/Q（必须来自后端评价）；
4. 不得提供"一键补全演示数据"按钮把演示值写入正式账本。

## 3. 身份与权限闭环

| 环节 | 设计 | 复用 |
| --- | --- | --- |
| 登录 | 企业 SSO / 平台会话（**W0 不选型**） | P010 `authenticate(token)` |
| 会话 | 浏览器保存会话凭据；顶栏显示主体/角色/作用域 | `business_principal`、`business_role_grant` |
| 判定 | 每次动作由服务端 `authorize(action, equipmentId)` | P010 对象级授权（PLANT scope 按 D-07 默认拒绝） |
| 职责分离 | 提交者≠确认者（事实）、提交者≠审批者（配置） | P010 B3 / W2 |
| 审计 | 所有写动作落 `config_audit`（或业务审计表） | P011 W2/B4 |
| 令牌展示 | **移除手工粘贴**；迁移期旧页面保留 | — |

**界面不做的事**：不缓存角色到本地做"前端鉴权"；按钮禁用只是提前反馈，最终以服务端为准。

## 4. 工业分析能力入口

```
工艺与分析
├── OEE 综合评价（live）
│    ├── A / P / Q / OEE 四指标（readiness 各自独立）
│    ├── 缺口清单 → 跳转生产业务对应步骤
│    └── 历史评价 → Replay（只读）
├── 停机损失分析（planned）   依赖 operations/downtime 候选 + 确认 + 原因
├── 工艺节拍分析（planned）   依赖 cycles + phases（P009）
├── 设备可靠性（planned）     依赖故障/维护事实（未建模）
├── 质量与过程分析（planned）  依赖 quality.count 事实
└── 能源分析（future）        需要能耗采集通道（当前无）
```

未实现模块的界面只展示：名称、状态徽标（规划中/未来）、数据依赖、缺失能力说明；**不展示任何数值或假图**。

## 5. AI Copilot 入口

```
产品位置
├── 一级导航最后一项「AI Copilot」（只读）
├── 每个分析模块右上角「用 Copilot 解释」（只读，带入当前上下文）
└── 不提供任何写操作入口

交互
1) 能力发现：列出业务能力 16 项 + 平台只读能力 4 项，含 method/path/权限/是否写操作
2) 选择只读能力 → 显示参数表单（from/to/equipmentId）→ 执行
3) 结果区：结构化数据 + 来源 + 口径（例如 "readiness=INSUFFICIENT_DATA，缺 3 项"）
4) 写操作能力（submit/confirm/revise/reject）在 Copilot 中**不可触发**，仅展示说明
```

**边界**：自然语言问答、多工具编排、写操作代理、Agent Runtime —— 均需独立提案与审批，不在 P012。

## 6. 失败与空态的统一表达（避免"看起来坏了"）

| 场景 | 界面 | 依据 |
| --- | --- | --- |
| 未认证 | 跳登录 / 提示"需要登录" | 401 `unauthenticated` |
| 无权限 | 按钮禁用 + 原因（缺角色/缺作用域/职责分离） | 403 + `businessCode` |
| 区间/基线冲突 | 行内错误 + 当前生效区间展示 | `CONFIG_EFFECTIVE_*`、`CONFIG_RELEASE_STALE_BASE` |
| 数据不足 | `INSUFFICIENT_DATA` + reasonCodes + "去补齐" | readiness |
| 输入冲突 | `CONFLICT` + 冲突项 + 裁决入口 | operations conflicts |
| 后端不可用 | 顶部"正式数据源离线…页面不显示 Mock 数据" | W3-R01 既有行为 |
| 审计不可写 | 显示 `auditDegraded` 状态，不隐藏 | B4 失败隔离 |
