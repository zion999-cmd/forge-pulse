# 产品审查材料索引（P011 收口后，实现 `681b5f3`）

> 本目录所有结论都有可复现证据：**真实启动 `npm run demo` + 真实 Chromium + 正式 Live API**。
> 生成脚本：`npm run verify:product.ui`（截图与 `screenshots/manifest.json`）、
> `npm run verify:product.compare`（P001 vs 当前 并排图）。

| 文件 | 内容 | 面向谁 |
| --- | --- | --- |
| [`feature-coverage.md`](feature-coverage.md) | **产品功能覆盖矩阵**：33 项产品能力的后端/UI/入口/截图/缺口/建议 + 统计 | 负责人、技术负责人 |
| [`dashboard-review.md`](dashboard-review.md) | **P001 与当前版本对比报告**：5 组并排截图 + A 视觉 / B 交互 / C 数据能力三类变化 + "为什么用户仍觉得像最初 Dashboard" | 负责人、技术负责人 |
| [`navigation-map.md`](navigation-map.md) | **UI 功能导航图**：6 条路由、每页入口、能走通/走不通的业务路径、只有 API 的能力 | 负责人、实施 |
| [`gap-list.md`](gap-list.md) | **产品差距清单**：A 影响当前目标（6）/ B 体验优化（9）/ C 未来能力（8）/ D 不算缺陷（5） | 负责人、技术负责人 |
| [`screenshots/`](screenshots/) | **完整截图集**（18 张操作截图 + 5 张 P001 对比图）+ `manifest.json` 逐步结果 | 所有人 |
| [`../proposals/P012.md`](../proposals/P012.md) | **P012/W0 产品 UI 架构与业务流程 Proposal**（七工作区、五闭环、分批计划、风险） | 负责人、技术负责人 |
| [`ui-architecture.md`](ui-architecture.md) | **UI 信息架构**：工作区/页面树、统一设备模型、分析模块框架、身份会话形态、旧 Dashboard 迁移表 | 负责人、技术负责人 |
| [`workflows.md`](workflows.md) | **关键业务闭环**：配置发布四类事实（approved / PENDING_EFFECTIVE / APPLIED / RELOAD_REQUIRED；采集端回执未实现）、OEE 就绪、身份权限、分析入口、Copilot 边界、失败空态 | 技术负责人 |
| [`ui-implementation-plan.md`](ui-implementation-plan.md) | **分批实施计划**：三批任务、依赖核实、UI↔API 映射、复用清单、风险、W0 不做清单 | 负责人、技术负责人 |
| [`prototype/index.html`](prototype/index.html) | **可运行静态 UI 原型**（设计原型，非生产；隔离示例数据，不连写接口） | 所有人 |
| [`../p011-demo-verification.md`](../p011-demo-verification.md) | `npm run demo` 一键启动回归（D0–D5，含截图） | 技术负责人 |
| [`../p011-w5-verification.md`](../p011-w5-verification.md) | P011 W5 软件全链路验收（A01–A12，含 A09b DEFERRED） | 技术负责人 |

## 截图清单（`screenshots/`）

| 文件 | 内容 |
| --- | --- |
| `01-overview.png` | 设备总览（运行稳定后，含来源徽标与 OEE 面板） |
| `02-press-detail.png` / `03-welder-detail.png` | 压力机 / 对焊机详情（含业务事实面板） |
| `04-history.png` | 历史查询（筛选、统计、CSV、OEE 历史） |
| `05-diagnostics.png` | 采集诊断（Modbus 参数、通信、正式诊断面板） |
| `06-config-workbench.png` | 配置工作台（PlantConfig、校验、草稿、受控发布、仿真） |
| `07-fact-draft-submitted.png` | 业务事实提交 DRAFT（受控主体 `test:review-recorder`） |
| `08-fact-confirmed.png` | 业务事实独立确认（`test:review-confirmer`，与提交者不同主体） |
| `09-oee-panel.png` | 正式 OEE 面板（`INSUFFICIENT_DATA` + reasonCodes） |
| `10-oee-replay.png` | OEE 历史 / Replay（无持久化评价 → 按钮不出现，如实截图） |
| `11-config-validate.png` | 配置静态校验结果 |
| `12-config-draft.png` | 配置草稿写入（版本历史出现 draft） |
| `13-config-approve.png` | 独立审批通过（`approved`） |
| `14-config-activate.png` | 生效：**默认路径被 400 `CONFIG_EFFECTIVE_INTERVAL_INVALID` 拒绝**；手填未来时间 → 200（登记未来计划） |
| `15-config-rollback.png` | 回滚：无 active 版本 → 按钮不可用（如实截图） |
| `16-diagnostics-panel.png` / `17-config-runtime.png` | 采集诊断 / 配置运行态 面板特写 |
| `18-offline-no-mock.png` | 停 API 后"正式数据源离线…不显示 Mock 数据" |
| `compare-01..05-*.png` | P001 基线 vs 当前版本 并排对比 |
| `p012-01..13-*.png` | **P012/W0 原型截图**：登录会话 / 运行总览 / 设备端点与诊断（含未归类设备）/ 生产业务（确认前后）/ 配置发布四类事实 / 运行态 / 审计 / 集成对账 / Copilot / 分析模块 / 迁移映射 |

## 受控测试数据说明（不伪造现场数据）

- 受控主体：`test:review-reader / recorder / confirmer / approver-a / approver-b`，**仅在系统临时目录的临时演示库**内签发
  （`test:*` 双闸门要求"数据库是测试目标"；不碰 `.data` 常规演示库、不碰生产库）。
- Token 只存在于采集脚本内存与浏览器 localStorage；截图前对含 `fp_` 前缀的输入框做视觉遮蔽，任何图片中都不出现明文凭据。
- 业务事实数量（1200）是**明确标注的测试数据**，不代表任何真实产量；OEE 因缺计划/质量/班次事实而显示 `INSUFFICIENT_DATA`，
  这是**正确行为**，未填造指标。
- [Copilot 真实模型接入](ai-copilot-model-integration.md)（P016：OpenAI 兼容接入、配置与验证现状）
