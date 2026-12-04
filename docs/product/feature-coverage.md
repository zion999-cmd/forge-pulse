# ForgePulse 产品功能覆盖矩阵（P011 基线 `04f76e1`，审查实现 `681b5f3`）

> **这份文件回答一个问题**：ForgePulse 现在到底能让用户在界面上完成什么？
>
> **证据口径（重要）**：
> - "UI 完整" = 本次用真实 Chromium 在 `npm run demo` 的正式 Live 数据源下**实际操作过并截图**（截图见
>   [`screenshots/`](screenshots/)，逐步骤结果见 [`screenshots/manifest.json`](screenshots/manifest.json)）；
> - "仅 API/CLI" = 后端或命令行能力已实现并有验收记录，但**界面里没有入口**，用户无法在 Web 上完成；
> - 受权限保护的动作使用**受控测试主体**（`test:review-*`，仅在临时演示库内签发，Token 不落盘、不进截图）；
>   受数据条件限制无法展示的（如 OEE 需要生产计划/质量/班次事实）**如实记录数据条件，不编造结果**。
> - 本矩阵只描述"实现 + 展示 + 可操作"，不评价算法正确性（算法证据见 `docs/p011-w5-verification.md` 等）。

## 0. 统计（口径说明）

统计单位 = **产品能力**（用户能完成的一件具体任务），不是代码文件数、API 路由数或测试数。
本矩阵登记 **33 项**产品能力（不含运维/诊断之外的基础设施项）：

| UI 状态 | 数量 | 说明 |
| --- | --- | --- |
| UI 完整（可完成闭环） | **13** | 本次真实点击验证：设备总览、压力机详情、对焊机详情、历史查询、采集诊断、配置静态校验、保存草稿、独立审批、业务事实 DRAFT、独立确认、版本历史、实时通道（隐式）、来源标记 |
| UI 部分（能操作但闭环不完整/受限） | **7** | 配置编辑（仍是 JSON 文本）、配置仿真（需手填窗口）、OEE 评价（只读；就绪所需的班次/产量/策略仍缺，见 `docs/p012-w1-verification.md` C1/C2/D1）、OEE 历史、Replay（无持久化评价）、周期确认（界面已就绪，但缺 P009 候选与已批准映射）、结构化点位编辑（P012 第二批） |
| UI 仅展示（只读，无操作） | **3** | 采集健康/质量、数据缺口、运行配置状态 |
| **无 UI 入口（仅 API / CLI / 脚本）** | **9 + 1 CLI** | 见 §3/§5；其中 Replay CLI 属工程工具 |
| 合计 | **33** | 统计单位 = 产品能力（用户能完成的一件具体任务） |

> 另外：`npm run demo`（一键起链路）、`npm run replay`（Replay CLI）、Collector/Sim CLI、运维指标接口属于
> **工程/运维入口**，不是现场用户功能，单列在 §4。

## 1. 采集与设备运行可视（P002/P004/P010 + P011 W3）

| # | 产品能力 | 业务目的 | 后端 | UI | 实际入口 | 截图 | 关键证据 | 缺口 | 范围 | 建议 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 设备总览：4 台设备在线状态、当前动作、周期/事件计数、事件趋势、状态对比 | 现场一眼看清谁在动、谁掉线 | 已实现 | **完整** | 导航「设备总览」`/#/` | `screenshots/01-overview.png` | `GET /api/v1/equipment`、`/health`、SSE `/api/v1/stream` | 事件趋势在 live 模式下为空（Provider 未做趋势分桶） | P011 已批准 | 保持；补齐趋势分桶 |
| 2 | 压力机详情：DI 电平、当前动作与持续时长、周期记录、阶段分解、通信/质量、异常 | 判断压力机节拍与异常 | 已实现 | **完整** | 导航「压力机详情」`/#/press/:id` | `screenshots/02-press-detail.png` | `/api/v1/equipment/:id/state`、`/cycles`、`/phases` | 时间轴卡片在 live 依赖事件窗口，短窗口时为空 | P011 已批准 | 保持 |
| 3 | 对焊机详情：焊弧状态、焊接时长、阈值线、最近焊接记录 | 判断焊接质量风险 | 已实现 | **完整** | 导航「对焊机详情」`/#/welder/:id` | `screenshots/03-welder-detail.png` | 同上（welder 规则） | 同 #2 | P011 已批准 | 保持 |
| 4 | 历史查询：事件/周期/阶段筛选、按设备统计、CSV 导出 | 追查某段时间发生了什么 | 已实现 | **完整** | 导航「历史分析」`/#/history` | `screenshots/04-history.png` | `/api/v1/events`、`/cycles`、`/phases`；CSV 为前端导出 | 导出走前端拼接，未用后端 `GET /api/v1/export/events` | P011 已批准 | 保持（可统一走后端导出） |
| 5 | 采集诊断：Modbus 参数、最后成功通信、DI 状态、点位映射、信号变化、通信异常、规则版本 | 现场排障：为什么没数据 | 已实现 | **完整** | 导航「采集诊断」`/#/diagnostics` | `screenshots/05-diagnostics.png`、`screenshots/16-diagnostics-panel.png` | `/api/v1/equipment`、`/diagnostics/delivery`、`/api/v1/config/runtime` | 「新增/重命名点位」仍是 P001 前端内存操作，不写库（会误导） | P011 已批准 | **补齐**：标注"仅前端演示"或改为配置草稿入口 |
| 6 | 采集健康/质量/投递诊断（投递失败、质量降级、数据缺口） | 判断数据可信度 | 已实现 | 仅展示 | 诊断页底部「采集诊断（正式 API）」面板 | `screenshots/16-diagnostics-panel.png` | `/api/v1/diagnostics/delivery` | 无操作（不能触发重投/补偿） | P011 已批准 | 后续补操作 |
| 7 | 实时通道（SSE 推送 + 断线重连 + 事件补偿） | 页面无需刷新即更新 | 已实现 | 完整（隐式） | 所有页面 | — | `/api/v1/stream`；`LiveEquipmentProvider` | 无手动"暂停/恢复"开关 | 后续体验 | 可选 |

## 2. 配置、发布与审计（P004/P007 + P011 W1/W2）

| # | 产品能力 | 业务目的 | 后端 | UI | 实际入口 | 截图 | 关键证据 | 缺口 | 范围 | 建议 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 8 | 工厂/产线/设备/端点/点位/工艺模板/角色绑定的**结构化编辑** | 现场改变采集与工艺，不改源码 | 部分（PlantConfig 全量契约） | **部分（JSON 文本）** | 「配置工作台」→ 配置包（PlantConfig JSON）textarea | `screenshots/06-config-workbench.png` | `POST /api/v1/config/validate` | 只能整包粘贴 JSON；没有字段级表单、没有端点/点位增删、没有角色绑定 UI | P011 W1 要求"通过 Web 管理"→**未完全满足** | **补齐**结构化编辑（下一步重点） |
| 9 | 配置静态校验（复用 P004 编译 + P007 工艺编译） | 防止坏配置进采集 | 已实现 | **完整** | 同上 → 按钮「静态校验」 | `screenshots/11-config-validate.png` | `POST /api/v1/config/validate` | 结果只显示错误/警告计数 + 列表；无"跳到出错字段" | P011 已批准 | 完善交互 |
| 10 | 保存配置草稿（作用域校验 + 并发基线 + 同事务审计） | 变更可评审、可回退 | 已实现 | **完整** | 同上 → 按钮「保存草稿」 | `screenshots/12-config-draft.png` | `POST /api/v1/config/drafts`；库内 `config_version(status=draft)`+`config_audit` | 无"删除/放弃草稿"操作 | P011 已批准 | 补齐 |
| 11 | 版本历史 / 载入历史版本 | 追查"当时用的哪版" | 已实现 | **完整** | 右侧「校验结果与版本历史」 | 同上 | `GET /api/v1/config/versions[/:id]` | 无差异对比（diff）视图 | P011 已批准 | 补齐 diff |
| 12 | 历史仿真（只读：P004 编译 + P007/P009 版控执行，persist=false） | 变更前预演影响 | 已实现 | **部分** | 「运行配置状态与历史仿真」→ 填窗口 → 按钮「仿真」 | `screenshots/06-config-workbench.png`（按钮可见） | `POST /config/versions/:id/simulate` | 需手工填毫秒窗口；结果区只给摘要，缺少可视化差异 | P011 W2 已批准 | 完善交互（窗口选择器 + 差异视图） |
| 13 | 独立审批（职责分离：提交者不得自审） | 防止一人改配置上线 | 已实现 | **完整** | 「受控发布（W2）」→ 按钮「审批」 | `screenshots/13-config-approve.png` | `POST /config/versions/:id/approve`；实测 `status=approved`；反向用例返回 `CONFIG_DUTY_SEPARATION` 403 | 无审批意见/驳回按钮（拒绝只能不点） | P011 已批准 | 补"驳回 + 意见" |
| 14 | 生效（写入运行配置 + 生效区间 + 审计 + Collector 重载状态） | 让新配置真正生效 | 已实现 | **部分（默认路径被拒）** | 「受控发布」→ 按钮「生效」+ 生效起点输入 | `screenshots/14-config-activate.png`、`screenshots/17-config-runtime.png` | `POST .../activate`；**实测默认"留空=现在"返回 400 `CONFIG_EFFECTIVE_INTERVAL_INVALID`（早于审批时刻几毫秒）**；手填未来时间戳 → 200 但只登记**未来计划**（`PENDING_EFFECTIVE`），不立即 active | 用户按默认方式点「生效」必然失败；界面未提示"已登记未来计划" | P011 W2 已批准 | **P012/W1 已修复**：界面不再推算时间（省略 `effectiveFromMs` → 服务端 `input.at`），未来时间明确提示"运行版本未变"，运行态四类事实分开展示（见 `docs/p012-w1-verification.md` A1–A4） |
| 15 | 回滚到既有生效版本（生成新版本，保留历史区间） | 出错时快速回到稳定版本 | 已实现 | **部分** | 「受控发布」→ 按钮「回滚到此版本」 | `screenshots/15-config-rollback.png` | `POST .../rollback`；按钮要求目标 `active/archived` | 演示库在 #14 受阻后没有 active 版本 → 回滚按钮全灰，用户无法在 UI 完成回滚验证 | P011 W2 已批准 | 与 #14 一并修（默认路径可用后回滚即可用） |
| 16 | 运行配置状态（来源/版本/审批/生效区间/待执行计划/Collector 重载） | 现场确认"现在到底按哪版跑" | 已实现 | 仅展示 | 配置页「配置发布状态（W2 实际运行态）」；诊断页同样展示 | `screenshots/17-config-runtime.png` | `GET /api/v1/config/runtime`（需认证，401/403 负例已验） | 只读；无"立即应用计划/取消计划" | P011 已批准 | 后续补操作 |
| 17 | 配置审计查询（谁在何时改了什么、成功/失败） | 追责与合规 | 已实现 | **无入口** | — | — | `GET /api/v1/config/audit` | 界面上完全看不到审计记录（只有"审计与状态变更同事务"的说明文字） | P011 已批准 | **补齐**审计查询页 |
| 18 | 策略发布（D-C-1：如估算策略等既有策略的受控发布） | 策略变更可审批 | 已实现（`business.policy.publish`） | **无入口** | — | — | `server/src/business/policyRelease.ts`；`p11.w2` 验证 | 无 UI，用户无法发起策略发布 | P011 已批准（D-C-1） | 后续补入口 |

## 3. 业务事实、OEE 与 Replay（P010 + P011 W3）

| # | 产品能力 | 业务目的 | 后端 | UI | 实际入口 | 截图 | 关键证据 | 缺口 | 范围 | 建议 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 19 | 人工业务事实录入（DRAFT：类型/数量/来源/理由） | 把工单、质量计数等业务事实写进账本 | 已实现 | **完整** | 压力机/对焊机详情底部「业务事实」面板 → 类型+数量 → 按钮「提交 DRAFT」 | `screenshots/07-fact-draft-submitted.png` | `POST /api/v1/business/facts`；实测库内 `business_fact(status=DRAFT)` 1 条 | 表单只有"类型+数量"，缺工单/批次/班次等业务键；修订（revise）无按钮 | P011 W3 已批准 | 补业务键字段与修订入口 |
| 20 | 独立确认 / 拒绝（职责分离） | 防止提交者自证 | 已实现 | **完整（确认）** | 同面板 → 行内「确认」 | `screenshots/08-fact-confirmed.png` | `POST /business/facts/:id/confirm`；实测 `CONFIRMED` 1 条；自确认被拒（P010 B3 用例） | 「拒绝」按钮未见（仅确认可用）；无拒绝原因输入 | P011 W3 已批准 | 补拒绝入口 |
| 21 | 业务事实查询（按设备/窗口/状态） | 核对账本 | 已实现 | 仅展示 | 同面板列表 | `screenshots/08-fact-confirmed.png` | `GET /business/equipment/:id/facts` | 无筛选控件（时间/状态/来源） | P011 W3 已批准 | 补筛选 |
| 22 | **生产操作上下文**：班次、理想节拍、停机原因、上下文状态 | OEE 计算必需的运营输入 | 已实现 | **无入口** | — | — | `/business/equipment/:id/operations{,/shifts,/ideal-cycle,/downtime,/context,/state}`；`src/services/liveApi.ts` 的 `getOperationsSummary` **未被任何组件调用** | 用户在 UI 无法录入班次/理想节拍/停机原因 → 演示环境无法产出正式 OEE | P011 W3 要求"授权录入工作流"→**未满足** | **补齐**（下一步重点） |
| 23 | **周期确认 / 修正**（`cycle.confirm` → 正式产量） | 让"正式产量"可被人工核可 | 已实现 | **无入口** | — | — | `POST /api/v1/business/cycle-confirmations`（P010 B6：production.count 只经周期确认） | 界面没有任何"确认产量/修正周期"入口 → 正式产量在 UI 上永远为 0/不可见 | P011 W3 已批准 | **补齐**（下一步重点） |
| 24 | OEE 评价（A/P/Q + 四态 readiness + reasonCodes） | 看正式 OEE | 已实现 | **部分（只读且缺事实）** | 总览底部「正式 OEE（P010 后端评价）」；历史页同面板 | `screenshots/09-oee-panel.png` | `POST /business/oee-evaluations`；实测返回 `INSUFFICIENT_DATA`（缺生产计划/质量/班次事实） | 没有事实准备入口（#22/#23），演示环境恒为数据不足；无"创建评价/选择窗口"操作（窗口固定 1h/24h） | P011 W3 已批准 | 先补 #22/#23，再补窗口选择 |
| 25 | OEE 历史评价查询 | 追溯过去评价 | 已实现 | 部分 | 同面板「历史评价」区 | `screenshots/09-oee-panel.png` | `GET .../oee-evaluations/history` | 需先有持久化评价（演示库无） | P011 W3 已批准 | 随 #24 |
| 26 | Replay（ORIGINAL 只读回放，不写事实） | 复核"当时为什么是这个数" | 已实现 | **部分** | 历史评价行 → 按钮「Replay」 | `screenshots/10-oee-replay.png` | `POST /business/oee-evaluations/:id/replay`；CLI `npm run replay` | 演示库没有持久化评价 → 按钮不出现，用户看不到 Replay 效果 | P011 已批准 | 随 #24；或提供"演示用只读回放"样例 |
| 27 | Replay CLI（离线重算 + 摘要比对） | 工程复核 | 已实现 | 无（CLI） | `npm run replay` | — | `server/src/replay/cli.ts` | 非现场用户功能 | 工程工具 | 保持 |

## 4. 外部集成与 AI-Ready（P006 / P011 W4）

| # | 产品能力 | 业务目的 | 后端 | UI | 实际入口 | 截图 | 关键证据 | 缺口 | 范围 | 建议 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 28 | 外部业务事实导入（MES/QMS/ERPNext 适配器，幂等 + 冲突检测） | 避免人工重复录入 | 已实现（Mock HTTP） | **无入口** | — | — | `POST /api/v1/integrations/:source/events`；`p011.w4` 16/16 | 用户无法在界面导入/查看导入结果 | P011 W4 已批准 | **补齐**导入与收据页（或明确"由外部系统调用"） |
| 29 | 外部导入对账（差异分类 + 越权排除 + 摘要口径） | 发现外部数据与账本差异 | 已实现 | **无入口** | — | — | `POST /api/v1/integrations/reconcile`；`p011.w4r1` | 同上 | P011 W4 已批准 | 同上 |
| 30 | 外部来源健康检查 | 判断对端是否正常 | 已实现 | **无入口** | — | — | `GET /api/v1/integrations/:source/health` | 同上 | P011 W4 已批准 | 同上 |
| 31 | 来源↔主体映射配置 | 让外部系统以自己的身份投递 | 已实现（部署配置） | **无入口** | — | — | `FORGEPULSE_INTEGRATION_SUBJECTS` 环境变量 | 无管理界面（P011 已知限制） | P011 已批准（部署配置） | 后续 |
| 32 | **AI-Ready Capability 发现与只读执行** | 让 AI/外部编排发现可用能力 | 已实现 | **无入口** | — | — | `GET /api/v1/capabilities`、`GET /api/v1/business/capabilities`；`src/services/liveApi.ts` 的 `getCapabilities` **未被任何组件调用** | 产品声称"AI-Ready"，但界面上看不到任何能力清单/发现入口 | P011 允许但不强制 | 建议补只读"能力清单"页（下一步） |
| 33 | 数据来源透明标记（模拟数据 / 真实 Modbus TCP / 未现场验证 / 事件实际来源 UNKNOWN） | 防止把模拟当现场 | 已实现 | **完整** | 每页顶部徽标 + 页脚 + 来源面板 | `screenshots/01-overview.png`、`09-oee-panel.png` | `src/models/domain/dataSource.ts`；`p011.w5` A03 | 事件实际来源未持久化（历史事件无法回溯） | P011 已批准（如实标注） | 后续补持久化 |

## 5. 已完成但**未暴露给用户**的重要能力（汇总）

| 能力 | 后端证据 | 用户影响 |
| --- | --- | --- |
| 生产操作上下文 / 班次 / 理想节拍 / 停机原因（`operations/*`） | `server/src/business/operationsView.ts` 等；`p010.w7` 15/15 | **OEE 无法就绪**——这是"演示永远 INSUFFICIENT_DATA"的直接原因之一 |
| 周期确认与产量修正（`cycle-confirmations`、`production.count`） | `server/src/business/cycleConfirmation.ts`；P010 B6 | 正式产量在 UI 上无法产生/核对 |
| 配置审计查询（`config/audit`） | `server/src/business/audit.ts`、`auditEvidence.ts` | 界面上看不到审计记录，无法追责 |
| 策略受控发布（D-C-1） | `server/src/business/policyRelease.ts` | 策略变更只能靠脚本 |
| 外部导入 / 对账 / 健康 | `server/src/integrations/*`；`p011.w4` 16/16 | 集成能力对用户不可见 |
| Capability 发现（AI-Ready） | `server/src/capabilities/{registry,gateway}.ts` | AI-Ready 只存在于 API |
| 指标/运行时指标、时间诊断 | `/api/v1/metrics`、`/metrics/runtime`、`/diagnostics/time` | 运维可用，现场用户不可见（可接受） |

## 6. 复现方式

```bash
npm ci
npm run verify:product.ui       # 起正式 demo + 真实 Chromium，输出 docs/product/screenshots/*.png + manifest.json
npm run verify:product.compare  # 生成 P001 vs 当前 的并排对比图 compare-*.png
```

受控测试主体：`test:review-reader / recorder / confirmer / approver-a / approver-b`，**仅在系统临时目录的演示库内**签发
（`test:*` 双闸门要求"数据库是测试目标"），Token 只在内存与浏览器 localStorage，截图前对凭据输入框做遮蔽。
