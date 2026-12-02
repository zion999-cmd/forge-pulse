# 项目状态 · ForgePulse / 宇翔钢圈厂采集 POC

- 最后更新：2026-12-01
- 更新者：Pi
- 依据：`docs/proposals/P000.md`、`docs/proposals/P001.md` 与仓库内实测
- 仓库：`git@github.com:zion999-cmd/forge-pulse.git` · 分支 `main`（Public ⚠️）

---

## 1. 阶段总览

| 阶段 | 名称 | 状态 | 证据 |
| --- | --- | --- | --- |
| P000 | 工程仓库与交付基线 | **已完成（基线成立）**，3 项待用户决策 | `docs/handoffs/P000.md` |
| P001 | Dashboard 工厂演示版 | **已完成并独立复核（77/77）**，功能冻结 | `docs/handoffs/P001.md`、`docs/acceptance-report.md`、`docs/proposals/P001.md` §5 |
| P002 | 事件契约 / 持久化模型 / 后端架构定型 | **已完成**：架构定型 + 最小验证 25/25 | `docs/handoffs/P002.md`、`docs/p002-verification.md`、`docs/architecture/*` |
| P003 | Modbus TCP 采集端 / 模拟从站 / 摄入闭环 | **已完成**：12/12 集成验证 + 真 TCP 端到端 smoke | `docs/handoffs/P003.md`、`docs/p003-verification.md`、`docs/p003-e2e-evidence.md` |
| P003.1 | 可靠性修复（F01–F05） | **已完成**：15/15 新增用例，三套回归全绿 | `docs/handoffs/P003.1.md`、`docs/p003-1-verification.md` |
| P004 | 产品领域模型 / 配置体系 / 规则架构 | **已完成**：V1–V10 + C1 + S1 = 12/12 | `docs/handoffs/P004.md`、`docs/p004-verification.md`、`docs/architecture/domain-model.md` |
| P004.1 | 独立审查修复（R01–R04） | **已完成**：9/9 新增回归 | `docs/handoffs/P004.1.md`、`docs/p004-1-verification.md`、`docs/architecture/pg-async-boundary.md` |
| P005 | PostgreSQL 异步持久化 / 端到端验证 | **已完成**：真实 PG16 上 10/10 | `docs/handoffs/P005.md`、`docs/p005-verification.md`、`docs/deployment-postgres.md` |
| P005.1 | 生产运行安全与一致性收口（R01–R06） | **已完成**：13/13 | `docs/handoffs/P005.1.md`、`docs/p005-1-verification.md` |
| P005.2 | 正式入口 / ACK 幂等键 / 迁移并发修复（F01–F03） | **已完成（含复审收口）**：9/9；八套回归全绿 | `docs/handoffs/P005.2.md`、`docs/p005-2-verification.md` |
| P005.3 | Observability / Replay & Recovery Engineering Foundation | **已完成（含 F01–F05、R12–R14、R15–R16、F01–F03 复审修正）**：26/26 验收；八套回归全绿 | `docs/handoffs/P005.3.md`、`docs/p005-3-verification.md`、`docs/architecture/observability.md` |
| P005.3.1 | Independent Business Validation & Evidence | **Gate 1 ✅ / Gate 2 ✅ / Gate 3 ✅ / Gate 4 已交付待审**：独立工艺定义 + 20 冻结案例 + 真实链路比对（PASS 5 / FAIL 14 / BLOCKED 1，114 条差异）+ 测试有效性审计 8 项发现 + 工作包 E/F/H（时间精度模型、OEE 可计算性矩阵 17 项、产品方向输入）+ 22 项现场待确认；OEE/Availability/Performance/Quality 当前**不可计算** |
| P006 | Standard Business Capability & Configurable Process Architecture | **已完成（架构侧技术验收 PASS，批准技术结案）**：Gate 1 冻结（摘要未变）/ Gate 2 通过 / Gate 3 决策收口（ADAPT·REJECT·INTEGRATE）/ Gate 4 实施架构归档（`23299a90…`）；交付物为**架构设计与实施规划**，无生产功能实现；项目负责人批准仍待签署；**P007 尚未启动** | `docs/handoffs/P006.md`、`docs/P006-GATE1-FREEZE.md`、`docs/P006-GATE3-DECISION.md`、`docs/P006-GATE4-FREEZE.md` |
| P007 | 通用工艺配置契约与编译器 | **已完成（架构侧审查 PASS，批准技术结案，审查基线 `cedd5a7`）**：`src/models/process/` + `verify:p007` **60/60**（H1 + V01–V26 + F01–F08 反例 + AC 七项）；F01–F08 全部整改并复审通过；未接入生产派生；旧回归全绿、Gate 1 基线 18/18、Gate 2 仍 5/14/0/1 与 114 条差异、证据哈希不变；**遗留**：配置正式发布需完整时间线 + 事务级冲突保护（后续任务）；**P008 未启动** | `docs/handoffs/P007.md`、`docs/p007-verification.md`、`src/models/process/` |
| P008 | 通用工艺条件解释器与事件时间状态机 | **已完成（架构侧审查 PASS，批准技术结案，审查基线 `53024bd`）**：`src/models/process/execution/` + `verify:p008` **106/106**、`verify:p007` 60/60；F01–F08 全部整改并复审通过（含三时间字段与证据链闭合）；**未接入生产派生**；旧回归全绿、Gate 1 基线 18/18、Gate 2 仍 5/14/0/1 与 114 条差异、证据哈希不变；**遗留**：运行时跨版本调度与数值采集适配归 P009；**P009 未启动** | `docs/handoffs/P008.md`、`docs/p008-verification.md`、`src/models/process/execution/` |
| P009 | 通用工艺内核生产接线、统一 Replay 与版本化持久化 | **已完成（F01–F12），待架构侧最终验收**：迁移 007–011、快照仓储、单一 Runner（统一 evidenceDigest）、影子持久化队列（事实集合身份/按设备过滤/背压/启动恢复/诊断/指标）、跨版本 owner、Process Replay v2（请求签名+历史兼容）、权威切换与业务读源 HTTP 端点；`verify:p009` **110/110**；相关回归 P005.3 26/26、P005.1 13/13、P008 106/106；lint/tsc/build 通过 | `docs/handoffs/P009.md`、`docs/p009-verification.md`、`server/src/process/` |
| P010 | 标准设备运营、业务事实与 OEE；AI-Ready Capability Foundation | **⏳ 进行中（W0/W1 `102e836`、W2 `7805891`；W3 `ce314f3` → 整改 `c8a4471`/`ed744dd` → **PASS，冻结基线 `bf6e40f`**；W4 `94595ca` → 复审整改 `d9bf78c` → **PASS，冻结基线 `12643e3`**；W5-A `1ec1bdc` → 整改 `f790905`/`aa1a124` → **PASS，冻结基线 `aa07833`**；**W5-B1 迁移与结构验证 PASS（`6ceae0c`，含 F01/F02 整改 27/27）；W5-B2 `ba70e0e` → F01–F03 `ab3918c` → F04 `0829781`（**PASS**）；W5-B3 `7cb163f` → F01/F02 `c89fcf4` → F03/F04 `e34b4b7` → F05 `2d18ec8`（**PASS**）；W5-B4 `f813187` → R01 `60d13c5` → R02 `5f72170` → R03 `5001560`（**PASS**）；W5-B5 只读运营视图 `966a0c1` → **RP-01 整改**（F01/F02/F03，`verify:p010.b5` **18/18**；**W5-B5-R01 实现完成 `10102e7`，待架构侧复审**）；W5-B6 周期确认 `935f292` → R01 `0f6f82c` → P01 `54abd59`（014/V2/claim，25/25）→ **R01 多候选修复 `063ac17`**（迁移 015 去掉 `UNIQUE(fact_id)`、多候选共享单一产量事实，`verify:p010.b6` **29/29**）：**交付后待架构复审**；B7 / W5-C 未实施**；W5-B3–B7 / W5-C 未实施；W6 未放行）**：W1 契约 + R01–R05；W2 状态/停机/班次（含 F01/F02）；W3 `context/counts/revision`（生产上下文与独立节拍、**互斥上下文 → null + 分组证据**、产量/质量共用修订链收敛层（**换槽不双计、分叉不择一、冲突时 total=null**）、槽内矛盾/混单位显式、**周期候选永不转正式产量**、修订链 **历史内容不可变** + 幂等重投返回原版本、仅测试主体可写）；已登记决策 1–4（周期候选只给待确认数量 / 来源声明≠批准 / 追加式修订链 / W3 不建表）；W4 `metrics.ts`（版本化公式 `oee-formula@1`、A/P/Q/OEE + **四态 readiness**（READY/ESTIMATED/INSUFFICIENT_DATA/INVALID，不可用即 value=null + reasonCodes）、Run Time 口径显式冻结、上下文×节拍分段与覆盖校验、`metricInputSetDigest` 输入快照与 `resultDigest` 可复算、ESTIMATED 需已批准估算策略、**不 clamp**、周期候选确认契约（已批准映射 + 职责分离 + 幂等，持久化归 W5））；W4 复审整改：上下文裁决复用 W3 `resolveProductionContext`（同身份异内容 → CONTEXT_CONFLICT + 双方证据）、`metric-input-identity@1` 把策略/批准/班次依据版本绑定进指标有效输入身份（保留事实分量 `inputFactsDigest`）、确认幂等身份纳入映射内容与确认窗口且 `instanceId` 去重；`verify:p010` **89/89**；**W5-A**（仅设计、无代码/无迁移）：As-Is 实测（46 表双方言同源、10 个迁移版本、除 ingest 外无鉴权、无主体体系、`config_audit` 列通用但缺 scope 列）、To-Be 持久化（`business_fact` 单账本 + `business_fact_supersession` + 策略/审批策略表 + `metric_evaluation`(追加式)+证据表 + 主体/凭据/角色）、迁移 `012`/`013`（同源幂等前向、无 down）、服务/API/权限/审计契约、事务·幂等·并发·故障矩阵（CAS/分叉/幂等靠数据库约束）、OEE 复用 `evaluateOee()` + 历史评价四要素与 Replay 对比、权威边界维持 P009；8 项决策点 + W5-B/C 顺序与 22 项验收矩阵；**W5-A 复审整改**（架构侧批准 D-01/03/05/07、原则接受 D-02/04/06/08）：F01 决策编号一致性（legacy 投影=D-04、PLANT=D-07）；F02 实测 W4 身份不含 `evaluationAt`/`gaps`/formula 内容，改用 W5 `evaluationIdentityDigest`（补充 gaps/班次/evaluationAt/formula/策略内容摘要）+ 同身份异结果拒绝（`METRIC_IDENTITY_RESULT_MISMATCH`）；F03 Replay 拆 R-C1 原始重放（`replay_input_json` 完整输入 + `replayability`，不可恢复即 `METRIC_REPLAY_INPUT_UNAVAILABLE` 不得冒充历史）与 R-C2 当前重评（新 revision/`basis_mode=CURRENT`）；F04 审计分三类（成功同事务回滚、失败独立事务不改写语义、R-C1 只读+独立审计不覆盖）+ 凭据 CSPRNG≥128 位且只存摘要；验收矩阵扩至 **W5-1…W5-31**，D-09/D-10 已批准、D-11（Evaluated Fact Set）随 F05 批准；**F05** 实测 W4 `excludedFacts` 不含"参与冲突判断但未采纳"的已确认事实（冲突双方仅在 `evidenceRefs` 以裸 factId 出现；窗口内异产品节拍被 consulted 却不 adopted 且身份不变），故新增 §2.5b **Evaluated Fact Set**（`consulted ⊇ adopted ∪ excluded ∪ conflict_evidence`，分区完备性不变量，`unclassified>0` 拒绝落库 `METRIC_FACT_SET_INCOMPLETE`）、`evaluatedFactSetDigest` 并入 `identity_digest`（不改 W4 摘要定义）、`replay_input_json` 记录完整受检集合并按 `(factId,revision)` **逐条恢复**（禁用仅 adopted+excluded）、证据表增 `roles`、任一原始事实缺失/摘要不符即 `IRRECOVERABLE` 不得声称 `REPRODUCED`；验收矩阵扩至 **W5-1…W5-34**；相关回归 P009 110/110（真实 PG）、P008 106/106、P007 60/60、P005.3 26/26、P005.1 13/13 | `docs/handoffs/P010.md`、`docs/p010-verification.md`、`docs/architecture/p010-business-service.md`、`src/models/operations/` |

> P000 的「P001 待独立核验」已于 2026-11-28 在干净克隆完成，结论见 `docs/handoffs/P001.md` §2。

---

## 2. 当前可运行状态（实测）

| 项 | 状态 |
| --- | --- |
| 构建 `npm run build` | ✅ 通过（`dist` 约 1.0 MB，JS gzip 320 kB） |
| 静态检查 `npm run lint` | ✅ 0 告警 |
| 自动验收 `npm run acceptance` | ✅ **77/77**（2026-11-28T03:09Z） |
| 生产冒烟 `npm run smoke:prod` | ✅ 5 页面 + 演示台 + 0 控制台错误 |
| 后端验证 `npm run verify:p002` | ✅ **25/25**（`docs/p002-verification.md`） |
| 采集链路验证 `npm run verify:p003` | ✅ **12/12**（`docs/p003-verification.md`） |
| 可靠性修复验证 `npm run verify:p003.1` | ✅ **15/15**（`docs/p003-1-verification.md`） |
| 领域模型验证 `npm run verify:p004` | ✅ **12/12**（`docs/p004-verification.md`） |
| 审查修复验证 `npm run verify:p004.1` | ✅ **9/9**（`docs/p004-1-verification.md`） |
| PostgreSQL 验收 `npm run verify:p005` | ✅ **10/10**（真实 PG 16.16，`docs/p005-verification.md`） |
| 生产安全收口 `npm run verify:p005.1` | ✅ **13/13**（测试库护栏/幂等键/事务/迁移/启动保护，`docs/p005-1-verification.md`） |
| 正式入口与迁移并发 `npm run verify:p005.2` | ✅ **9/9**（子进程 API 时间线、ACK 键一致、单连接池真实迁移、确定性并发、解锁失败销毁连接） |
| P005.3.1 Gate 4 交付 | ✅ `data-trust-boundaries.md`（E）、`oee-metric-feasibility.md`（F）、`product-direction-input.md`（H）、`engineering-debt.md`（DEBT-01）、阶段级 `p005-3-1-verification.md` |
| P005.3.1 Gate 3 审计 `docs/validation/test-validity-audit.md` | ✅ 已完成：7 项发现（F-01…F-07）+ 5 项比对器补强（G-①②③④⑤），含负向验证；补充后 Gate 2 重报 114 条差异 |
| P005.3.1 Gate 2 `npm run verify:p005.3.1` | ⚠️ **已执行（允许 FAIL）**：20 案例 · PASS 5 / FAIL 14 / BLOCKED 1；Replay consistent 11 / unknown 9；真实 PG + 真实注入链路 |
| P005.3.1 Gate 1 基线 `npm run verify:p005.3.1:baseline` | ✅ **18/18**（结构/自洽/语义/覆盖/独立性/矩阵统计重算/电平连续性/抖动分层/冻结证据；不执行生产算法） |
| 可观测性与 Replay `npm run verify:p005.3` | ✅ **26/26**（日志/指标/关联/Replay 一致性/漂移/失败快照/引擎版本/前置顺序/Compare 复现/隔离/审计/健康未知/生命周期） |
| 业务事实契约与运营计算 `npm run verify:p010` | ✅ **89/89**（纯 TS：W1 19 + W2 18 + W3 24 + W4 28，含 W3 F01–F04 与 W4 F01–F03 定点反例及决策 1–4） |
| 业务事实仓储与修订链 `npm run verify:p010.b2` | ✅ **18/18**（提交/读取/幂等/CAS/分叉/完整性/受控事务；含 F01 current-only 下推（211 revision 反例）、F02 链身份拒绝、F03 supersession 故障注入回滚、F04 写后完整性故障不得半提交；PG 隔离 schema + 临时 SQLite；`docs/p010-b2-verification.md`） |
| 主体/凭据/角色/作用域/职责分离 `npm run verify:p010.b3` | ✅ **29/29**（CSPRNG Token 仅存摘要、常数时间比较、fail-closed、32 格权限矩阵、EQUIPMENT/LINE/PLANT 作用域、职责分离与身份不可冒充、**CONFIRMED 不得由提交/修订产生**、**test:* 使用真实数据库身份**、actor 品牌与时效、**确认目标按库内设备/状态绑定**（跨设备拒绝、非法状态拒绝、任意 factId 解析到链尾、锚点摘要校验）、**可信身份对象不可篡改（冻结+签发快照+克隆/提权反例）**、事务回滚、双连接一致性、双方言语义一致、SQL 全参数绑定；`docs/p010-b3-verification.md`） |
| 业务审计服务 `npm run verify:p010.b4` | ✅ **25/25**（复用 config_audit；四类审计语义（成功同事务 fail-closed / 失败独立事务不改写原错误 / R-C1 只读后独立审计 / R-C2 同事务）、actor 只信 B3 签发、脱敏、只追加、幂等与 CAS 审计语义、**按版本精确对账（幂等/重放/失败不计入 + VERSION_MISMATCH + 分页 complete/hasMore）**、**补记五重核验（目标/版本/操作/时间/授权）+ 幂等**、受控证据登记/核验契约（摘要固化 + 篡改可检）、业务操作身份唯一性（不同证据不重复、并发只 1 行）、全局真值版本核对与窗口覆盖状态（`outOfWindowTargets`/`provisional`）、操作版本契约、时间策略受控、历史操作人按 operation 归属（禁止兜底）、补记与实时成功审计跨类去重（`ALREADY_RECORDED`）、证据信任边界（内容完整性 ≠ 来源真实性、verifier 仅组合根注入、测试登记表隔离）、测试写入能力门控与日志脱敏；PG 隔离 schema（含双连接并发）+ 临时 SQLite，`docs/p010-b4-verification.md`） |
| 只读设备运营视图 `npm run verify:p010.b5` | ✅ **18/18**（五类视图：运行状态/停机/班次/生产上下文/标准节拍 + 聚合 `describeAll()`；RP-01：F01 单次读取+内存渲染、F02 单条 `LEFT JOIN` 取事实+supersession、F03 原因历史引用 vs 当前有效；严格只读、DRAFT/REJECTED/被取代全部排除并留痕、冲突不择一、空态不伪造、真实 PG 并发修订不混链；`docs/p010-b5-verification.md`） |
| 周期候选确认 `npm run verify:p010.b6` | ✅ **29/29**（B6-1…B6-25 保留 + **B6-26 多候选一次确认**（1 事实/3 claim 共享 fact_id/数量 12 + 重放幂等）/ **B6-27 部分已确认整批拒绝**（无部分成功）/ **B6-28 多候选并发 + 审计故障全量回滚** / **B6-29 存量库 015 修复路径**；双方言 + 真实 PG 并发；交付后待架构复审） |
| 业务事实账本迁移与结构 `npm run verify:p010.db` | ✅ **27/27**（迁移 012/013；**共享库只读 + 隔离 PG schema + 临时 SQLite**；结构/方言/索引/约束负例/JSON 差异/幂等/双连接并发/失败回滚/**真实前向升级历史保全**/全新库初始化/隔离审计，`docs/p010-b1-verification.md`） |
| 配置 CLI `npm run config` | ✅ validate / activate / list / rollback 手工验证通过 |
| 服务端类型检查 `npm run typecheck:server` | ✅ 通过 |
| 后端服务 `npm run server` | 可用（`http://127.0.0.1:8090`；设置 `INGEST_TOKEN` 后开放写入） |
| 模拟从站 `npm run sim` | 可用（4 台设备 7 个 DI，真 Modbus TCP） |
| 采集端 `npm run collector` | 可用（配置驱动，落盘队列 + 幂等投递） |
| 干净克隆复现 `npm ci` → build | ✅ 通过 |
| 演示站点 `https://devapi.dpdns.org/` | 只读探测 HTTP 200（未验证与当前 HEAD 一致） |

---

## 3. 已交付范围（P001）

- 五页面 Dashboard：总览 / 压力机详情（三台复用）/ 对焊机详情 / 历史查询与导出 / 采集诊断与点位配置。
- 统一 `EquipmentDataProvider` 契约 + `MockEquipmentProvider` 实现；事件日志为单一真源，状态/周期/统计/时间轴由 `derive.ts` 统一派生。
- 配置驱动的动作识别（有效电平、边沿、到底/回位判定、阈值、去抖、规则版本）。
- 演示场景：正常 / 待机 / Modbus 中断 / 数据异常；手动触发、单设备断线恢复、异常注入、重置；新增 / 重命名 / 删除 / 恢复模拟点位。
- 文档：`README.md`、`docs/modbus-integration.md`（接入清单）、`docs/deployment.md`、`docs/demo-script.md`。

**不包含**：真实 Modbus 采集、PLC 点位核实、数据库、MES / 标准 OEE、产量与合格率。

---

## 4. 已知限制

1. 数据全部来自 Mock Provider；界面已全局标注「演示模式 · 模拟数据」。
2. 历史数据为启动前 60 分钟模拟时间轴，非真实生产日期。
3. 演示配置（新增点位、重命名）仅存内存，刷新即恢复；不写入任何工业模块。
4. 压力机 DI 有效电平 / 边沿 / 到底-回位语义、对焊机其余通道、Modbus 寄存器映射**待现场核实**，规则版本 `*-v0.1-demo`、`verified: false`。
5. 未建立 CI（lint + build + smoke）。

---

## 5. 已决策事项（2026-11-28，用户确认）

| # | 事项 | 决策 | 影响 / 后续动作 |
| --- | --- | --- | --- |
| 1 | 仓库可见性 | **保持 Public**（用户：无需私有） | P000 §2 的 Private 建议撤销；已确认无密钥/凭据入库；客户名与内部文档随仓库公开，属已知取舍 |
| 2 | 旧 HTML 原型（`README.txt` / `dashboard/` / `dashboard.zip`） | **确认弃用，不归档**（用户：老版本无用） | P000 §4 的删除限制解除；`docs/handoffs/P000.md` §7-② 记为已结案，无待办 |
| 3 | P001 提案路径与勾选 | **按实际情况修订** | `docs/proposals/P001.md` §4 已更新为新目录路径与实测证据，§5 清单已勾选并补“仓库与提交”表 |

## 6. 下一步（P005.3.1 / P006）

| 项 | 说明 |
| --- | --- |
| P005.3.1 | 独立业务验证体系：**Gate 1 已交付待审**；Gate 2（真实链路对撞）需等 Gate 1 认可 |
| Replay 断点续跑 | 当前失败只能整体重跑（有界、幂等）；续跑需设计检查点 |
| 时钟质量 | 跨主机 NTP 偏差校准（当前仅接收滞后诊断） |
| P006 历史遗留 | SQLite→PG 导入工具、增量重算与对账、旧兼容列退役、OEE 指标口径 |

## 6.1 P006 范围（后续）

| 项 | 说明 |
| --- | --- |
| SQLite→PG 导入工具 | 保留 eventId/dedupeKey/时间戳/origin/ruleVersion，附对账脚本 |
| 增量重算与对账 | 以全量重算为基准，避免性能优化改变口径 |
| 旧兼容列退役 | `equipment.kind`、`signal_point` 旧通道列（前置条件见 P005 handoff §6） |
| OEE 指标口径 | 班次/停机/计数就绪判定已具备，需客户确认口径后实现 |
| 稳定性与压测 | 容器重启、承诺后确认丢失、池耗尽、长稳（P007） |

## 7. 历史阶段（P005 前置，已归档）

> R03 已确定演进方案：**异步原生化**（`SqlDatabase` → Promise），过渡期可用已验证的 worker 同步门面；
> 详见 `docs/architecture/pg-async-boundary.md`。

1. **PostgreSQL 驱动**：实现现有 `SqlDatabase` 接口，方言差异（BOOLEAN/BIGINT/JSONB/事务）实测；连接配置化，禁止静默回退 SQLite。
2. **在真实 PG 上复跑**：P002 25 + P003 12 + P003.1 15 + P004 12 作为验收门槛；P003.1→P004 迁移在 PG 重放。
3. **故障演练**：DB 不可用、连接中断、提交失败、确认丢失、采集端重启。
4. **查询与规模**：索引验证、稳定游标、大范围限制、导出内存控制、重算性能基线。
5. **规则版本固化**：首次派生时固化版本快照，重算仅作用于未固化区间（P004 已知限制）。
6. **保留策略与清理**：`signal_point` 冗余列、`equipment.kind` 兼容列清理；事件分区归档。

## 7. 文档索引

| 文件 | 内容 |
| --- | --- |
| `docs/proposals/P000.md` | 工程基线提案（用户撰写） |
| `docs/proposals/P001.md` | Dashboard 追溯归档（用户撰写） |
| `docs/proposals/P002.md` | 事件契约 / 持久化 / 后端架构提案（用户撰写；原文件名 `P003.md`，已按提案 §12 更名） |
| `docs/architecture/event-contract.md` | 统一事件契约 v1（字段语义、幂等、质量、缺口） |
| `docs/architecture/domain-model.md` | P004 领域模型总览、身份规则、与 POC 兼容策略 |
| `docs/architecture/resource-hierarchy.md` | 工厂/车间/产线/设备归属（时间区间） |
| `docs/architecture/acquisition-model.md` | 采集器/端点/通道/逻辑点/绑定（共享端点、多端点） |
| `docs/architecture/rule-architecture.md` | 设备类型 → 规则实现 → 版本 → 角色绑定 → 派生 |
| `docs/architecture/oee-domain-model.md` | OEE 基础模型与数据质量要求（仅结构） |
| `docs/architecture/pg-async-boundary.md` | PostgreSQL 异步边界方案（R03）：方案对比、改造清单、方言差异、P005 门槛 |
| `docs/p004-1-verification.md` | P004.1 审查修复验证（R01–R04，9 项） |
| `docs/handoffs/P004.1.md` | P004.1 执行交接（逐项修复方式与证据） |
| `docs/deployment-postgres.md` | PostgreSQL 初始化/迁移/备份恢复/排障 |
| `docs/p005-verification.md` | P005 真实 PG 验收记录（10 项） |
| `docs/handoffs/P005.md` | P005 执行交接（架构、用例、限制、P006 入口） |
| `docs/p005-1-verification.md` | P005.1 审查修复验证（R01–R06，13 项） |
| `docs/handoffs/P005.1.md` | P005.1 执行交接（逐项修复与证据） |
| `docs/p005-2-verification.md` | P005.2 审查修复验证（F01–F03，8 项） |
| `docs/handoffs/P005.2.md` | P005.2 执行交接（根因、改动、证据、风险） |
| `docs/architecture/observability.md` | 日志/指标/健康分层/Replay Manifest 与引擎/审计设计 |
| `server/src/business/auditEvidenceTestSupport.ts` | **测试专用**审计证据内存登记表（B4-R03）：需 `FORGEPULSE_AUDIT_TEST_MODE=1`，非生产实现 |
| `server/src/business/auditEvidence.ts` | 受控审计证据登记与核验契约（B4-R02）：结构化证据 + 固化摘要 + 重算比对 |
| `docs/p010-b6-verification.md` | **P010 W5-B6** 周期确认验证记录（16 项 + B6-0 兼容性矩阵，脚本生成） |
| `docs/p010-b5-verification.md` | **P010 W5-B5** 只读运营视图验证记录（18 项，含 RP-01 整改，脚本生成） |
| `docs/p010-b4-verification.md` | **P010 W5-B4** 业务审计验证记录（13 项，含事务拓扑/安全边界/双方言，脚本生成） |
| `docs/p010-b3-verification.md` | **P010 W5-B3** 身份/授权验证记录（18 项，PG 隔离 schema + 临时 SQLite，脚本生成） |
| `docs/p010-b2-verification.md` | **P010 W5-B2** 事实仓储与修订链验证记录（18 项，PG 隔离 schema + 临时 SQLite，脚本生成） |
| `docs/p010-b1-verification.md` | **P010 W5-B1** 迁移与结构验证记录（20 项，PG `forgepulse_test` + SQLite，脚本生成） |
| `docs/architecture/p010-business-service.md` | **P010 W5-A**：业务事实账本/策略/评价持久化设计、迁移 `012`/`013`、业务 API/权限/审计契约、事务·幂等·并发·故障矩阵、W5-B/C 顺序与验收矩阵、决策点 |
| `docs/operations.md` | 运维手册：启动停止、日志与指标、Replay 用法、故障排查与恢复 |
| `docs/p005-3-verification.md` | P005.3 验证记录（14 项） |
| `docs/handoffs/P005.3.md` | P005.3 执行交接（工作包、真实/模拟边界、风险） |
| `AGENTS.md` | 工程规范（新增模块准入清单） |
| `docs/p004-verification.md` | P004 架构验证记录（V1–V10 + C1 + S1） |
| `docs/handoffs/P004.md` | P004 执行交接（决策、V1–V10、风险、P005 入口） |
| `docs/architecture/backend-design.md` | 代码审查结论、路线 A/B/A′ 选型、可靠性矩阵、P003–P007 计划 |
| `docs/architecture/storage-model.md` | 存储模型（PG/SQLite、主键、索引、事务边界、重算） |
| `docs/architecture/api-contract.md` | `/api/v1` 契约（端点、DTO、错误码、分页、认证边界） |
| `docs/p002-verification.md` | P002 最小可运行验证记录（25 项，脚本生成） |
| `docs/p003-verification.md` | P003 集成验证记录（12 项 + 时序统计） |
| `docs/p003-e2e-evidence.md` | P003 真 TCP 端到端证据（真值 vs 观测） |
| `docs/p003-1-verification.md` | P003.1 修复验证（F01–F05，15 项） |
| `docs/proposals/P003.1.md` | P003.1 提案（审查结论与修复要求） |
| `docs/handoffs/P003.1.md` | P003.1 执行交接（逐项修复方式、测试、剩余风险） |
| `docs/handoffs/P003.md` | P003 执行交接（组件、决策、测试、风险） |
| `docs/handoffs/P002.md` | P002 执行交接（决策、改动、测试、风险） |
| `docs/handoffs/P000.md` | 基线执行证据、环境实测、路径对照、风险 |
| `docs/handoffs/P001.md` | 仓库内独立复核逐条对照 |
| `docs/acceptance-report.md` | 77 项自动验收明细（脚本生成） |
| `docs/modbus-integration.md` | 后续接入 Modbus 采集服务接口清单 |
| `docs/deployment.md` | 部署（nginx + `scripts/deploy.sh`） |
| `docs/demo-script.md` | 工厂演示脚本 |
| `docs/screenshots/` | 开发 / 生产构建截图 |

---

## 9. 变更记录

| 日期 | 变更 |
| --- | --- |
| 2026-11-28 | 建立仓库基线并纳管 P001；P002 提案评审；用户确认仓库保持 Public、旧原型弃用；P001 提案按实际复核结果修订 |
| 2026-11-28 | P002 实施完成：统一事件契约、PG/SQLite 存储模型、`/api/v1` 契约、最小可运行验证 25/25；Dashboard 77/77 无回退 |
| 2026-11-28 | P003 实施完成：Modbus TCP 模拟从站、采集端、`POST /api/v1/ingest`、SSE 增量推送；12/12 集成验证通过，端到端真值误差 +3~+4ms |
| 2026-11-28 | P003.1 修复完成：逐条确认（F01）、队列损坏隔离与打捞（F02）、快照语义（F03）、跨缺口周期降级（F04）、SSE 先订阅后补齐（F05）；15/15 新用例 + 三套回归全绿 |
| 2026-11-28 | P004 完成：资源层级/采集资源/规则编排/OEE 基础模型 + 配置校验与生命周期 + P003.1→P004 幂等迁移；V1–V10 12/12，四套既有回归全绿；PostgreSQL 驱动顺延 P005（`P00x.md` 范围） |
| 2026-11-28 | P004.1 审查修复：R01 产线按配置声明回填、R02 编译错误阻断生产配置、R03 异步边界方案 + worker 过渡桥验证、R04 设备类型身份（unclassified 不落 press）；9/9 新增用例 |
| 2026-11-28 | P005 完成：`SqlDatabase` 异步原生化 + `pg` 驱动（占位符/BOOL/BIGINT/事务单连接）+ 真实 PG16 端到端验收 10/10；规则版本按区间固定、产线 ID 显式映射；六套回归全绿 |
| 2026-11-29 | P005.1 完成：测试库护栏（只允许 forgepulse_test，失败即终止）、规则时间线经真实 API 验证、服务端重算幂等键、事实+账本同事务、`schema_migrations` 版本化迁移（含既有库基线识别与并发保护）、PG 未配置 PLANT_CONFIG 拒绝启动；13/13 |
| 2026-11-29 | P005.2 完成：正式入口真正接线 `ruleTimeline`（子进程验证 + 重启不漂移）、HTTP ACK 一律使用服务端规范键（伪造/复用键用例）、PG 迁移改为单连接会话锁 + 同连接逐迁移事务（max=1 无自等待、并发/回滚/既有库升级均验证）；8/8 |
| 2026-11-29 | P005.3 完成：pino 结构化日志（字段/错误分类/脱敏/AsyncLocalStorage 关联）、运行指标与分层健康检查、Replay Manifest/Engine（只读隔离、确定性摘要、verify/compare、有界）、投递与时间质量诊断、配置审计（与生效同事务）、SIGTERM 优雅停机、AGENTS.md 工程规范；14/14 |
| 2026-11-29 | P005.3 复审修收 F01–F05：验证结果与执行状态分离、Manifest 输入漂移检测、Compare 限定单设备、健康未知语义、回滚独立审计；19/19 |
| 2026-11-29 | P005.3 复审修收 R12–R14：Compare 参数持久化与不可复现错误、漂移校验与计算共用同一事件快照、Verify 严格限定请求设备；并修复 manifest 未回写 event_count/event_digest 导致重跑误判漂移；22/22 |
| 2026-12-02 | P010 **W5-B6-P01-R01 多候选一次确认修复**（迁移 015；不扩大范围）：014 的 `business_cycle_candidate_claim` 带 `UNIQUE(fact_id)`，导致"一次确认含多个周期候选"（N 条 claim 共享同一 `production.count.fact_id`）无法落库。**约束修正**：schema 文件（双方言）移除 `UNIQUE(fact_id)`、保留 `UNIQUE(equipment_id,candidate_instance_id)` 与 `derived_revision>=1`、`fact_id` 改为普通索引 `idx_business_cycle_candidate_claim_fact`。**前向迁移 015** `015_business_candidate_claim_multi_candidate`（不改写 014 迁移体）：PG 用 `information_schema`（限 `current_schema()`）检测旧约束后 `DROP CONSTRAINT IF EXISTS` + 建索引；SQLite 无法 DROP 表内约束 → 检测 `sqlite_master.sql` → 建同构新表 → `INSERT OR IGNORE … SELECT` 复制全部行 → `DROP` → `RENAME` → 重建索引（已修复则仅补索引，幂等）。**业务规则不变**：数量仍由 W4/V2 计算；事实 + 全部 claim + 成功审计同一事务；任一 claim 失败整体回滚并返回 `CYCLE_CORRECTION_REQUIRED`；跨请求重复确认仍由数据库候选唯一约束兜底；同键重放不写事实/claim，仅记一次 `business.fact.idempotent_replay`。新增验证 **B6-26**（3 候选 → 1 事实 + 3 claim 共享同一 fact_id + 数量 12，载荷 candidateCount=3、证据含 3 身份；重放仍 1 事实/3 claim）、**B6-27**（部分候选已确认 → 整批拒绝且 0 新增事实/claim/审计，未占用候选随后仍可确认）、**B6-28**（真实 PG 双连接同键多候选并发收敛、跨键同批候选全被拒、审计故障时事实与 3 条 claim 全量回滚）、**B6-29**（双方言存量库路径：复现旧结构缺陷 → 015 修复且数据保留 → 多候选确认/重放正常）；B1-27 增补"多 claim 共享同一 fact_id 允许"，`preparePre012`/并发迁移断言扩展到 015（4 个版本）。`verify:p010.b6` **29/29**、`verify:p010.db` **28/28**；变异验证 4/4 被捕获（claim 只写首候选→B6-26/27/28/29、去掉预检且吞冲突→B6-5/6/7/13/20、015 跳过修复→B6-29、SQLite 重建不复制数据→B6-29）。回归（串行）p010 89（W1–W4 旧 Golden 不变）、p010.b5 18、p010.b4 25、p010.b3 29、p010.b2 18、p009 110（真实 PG）、p008 106、p007 60、p005.3 26、p005.2 9、p005.1 13、p005 10、p002 25 全绿；lint/tsc/build 通过；DDL 仅新增 015。**交付状态：交付后待架构复审**（未开发更正/冲销、HTTP API、OEE、AI Copilot） |
| 2026-12-02 | P010 **W5-B6-P01 正式生产计数闭环**（迁移 014 / V2 生产契约 / claim 唯一约束；B7/W5-C/W6 未实施）：**迁移 014（仅前向新增，双方言同源）** 新增 `business_count_mapping`（`PRIMARY KEY(mapping_id,version)` 版本不可变、`status IN (APPROVED,DRAFT,RETIRED)`、`APPROVED ⇒ approved_by/approved_at_ms/approval_ref` CHECK、`quantity_per_candidate > 0`（PG NUMERIC(18,6)/SQLite REAL + 十进制归一化）、`equipment_ids_json`/`candidate_scope_json`、`content_digest`）与 `business_cycle_candidate_claim`（`UNIQUE(equipment_id,candidate_instance_id)`、`UNIQUE(fact_id)`）；DDL 走 schema 文件由迁移提取，001–013 迁移体零改动。**生产契约 V2** `buildProductionCountConfirmationV2()`：抽出内部 `buildCountConfirmation(input, subjectPolicy)` 单一实现，旧函数委托 `TEST_ONLY`（行为/常量/Golden 完全不变，p010 89/89 证明），新增 `AUTHENTICATED` 策略（要求 `subject===confirmedBy`，真实主体来自 B3 `authenticate()`）；数量/去重/映射/窗口/幂等身份公式两策略完全共享。**映射持久化** `server/src/business/countMapping.ts`：`SqlCountMappingSource`（读表 + `mappingContentDigest()` 重算拒绝篡改）+ `CountMappingPublisher`（B3 `policy.publish`(approver+设备 scope) → 版本不可变（同内容幂等/异内容冲突）→ INSERT → B4 `business.count_mapping.publish` 审计，全程同事务）；删除测试专用内存映射源（正式路径走数据库）。**防重与更正边界**：确认事务内 `submit()`→写 claim→成功审计，claim UNIQUE 冲突 → 全回滚并返回 **`CYCLE_CORRECTION_REQUIRED`**（需正式更正流程，本阶段不实现差额/冲销）；不同窗口/映射/槽位一律无法绕过。新增错误码 `CYCLE_CORRECTION_REQUIRED`/`COUNT_MAPPING_AUTH_FAILED`/`COUNT_MAPPING_INVALID`/`COUNT_MAPPING_PUBLISH_CONFLICT`。验证 **B6-21**（真实 USER `alice.zhang` 在 `FORGEPULSE_ALLOW_TEST_SUBJECTS=0` 下成功确认，`test:*` 被双闸门拒绝）、**B6-22**（审批证据/发布审计/幂等/冲突/授权拒绝/DDL CHECK/适配器与服务层双重摘要拒绝）、**B6-23**（跨窗口·映射·槽位 + PG 双连接并发恰好一次）、**B6-24**（审计失败与 claim 冲突时事实/claim/审计全回滚、失败审计留痕、无孤儿成功审计）、**B6-25**（014 双方言结构 + 历史迁移/表保持 + claim 约束 DB 强制）；`verify:p010.b6` **25/25**、`verify:p010.db` **28/28**（新增 B1-27，并把"012 之前"前置态扩展到回退 014、并发迁移断言 3 个版本）。变异验证 4/4 被捕获（去掉 claim 写入→B6-5/6/7/12/13、适配器跳过摘要重算→B6-22、V2 退回 TEST_ONLY→B6-21、发布不写审计→B6-22）。回归（串行）p010 89（W1–W4 旧 Golden 不变）、p010.b5 18、p010.b4 25、p010.b3 29、p010.b2 18、p009 110（真实 PG）、p008 106、p007 60、p005.3 26、p005.2 9、p005.1 13、p005 10、p002 25 全绿；lint/tsc/build 通过；DDL 仅新增 014。Handoff §2.15 记录交付；D-B6-1 的更正/冲销仍在架构裁决清单。**交付状态：交付后待架构复审，不自行宣布生产验收通过** |
| 2026-12-01 | P010 **W5-B6-R01**（周期候选可信性与生产契约收口；B7/W5-C/W6 未实施）：**F01** 新增 `server/src/process/derivedIntegrity.ts` —— 把 P009 已固化的摘要/身份公式（`content_digest = sha256Hex(canonicalStringify(payload))`、`derived_key = sha256Hex(设备|Profile|Policy|Engine|kind|definition|startAt)`）抽成**单一权威校验入口** `verifyProcessDerivedRevision()`，对候选做摘要重算 + `derived_key` 重算 + **列↔payload 交叉核验**（设备/时间/状态/计数/cycleId/instanceId），摘要缺失/畸形/不符/身份不符一律 fail-closed；`runner.ts::derivedKeyOf` 改为复用同一入口（公式单一来源，行为不变，P009 110/110 证明等价）；`loadCandidates()` 校验摘要→设备→**最新 revision**→P009 权威状态→正整数计数→确认窗口。**F02** 删除无权威依据的宽松状态别名（原接受 `active/completed/closed/final/finished/confirmed`、`evaluated/pass/passed`），改为复用 P009 `isTrustedEvidence` 等价判定（`lifecycle=complete` **且** `evaluation=ok` **且** `gapIntersected=false`），`count_candidate` 必须正整数，历史 revision → `CYCLE_CANDIDATE_STALE_REVISION`（与 P009 "恒取最新"一致）。**F03** `existingConfirmedCounts()` 改为**设备维度、不过滤窗口**，候选身份只取自事实 `evidenceRefs`（W4 冻结契约），换槽位/换映射数量/扩大窗口均无法绕过，客户端声明 instanceId 被忽略；如实登记残余风险（无 DDL 候选身份唯一约束，B6-20 探针实证）。新增错误码 `CYCLE_CANDIDATE_DIGEST_MISSING/_MALFORMED/_MISMATCH/_PAYLOAD_UNREADABLE/_IDENTITY_MISMATCH/_STALE_REVISION`。新增验证 **B6-17**（夹具摘要由 P009 公式生成并重算一致 → 确认成功）、**B6-18**（10 类篡改/缺失/畸形/错误摘要/身份不符 fail-closed，零产量零成功审计）、**B6-19**（9 类非法状态 + 历史 revision + 最新 revision 正例）、**B6-20**（换槽位/扩大窗口/改映射数量均无法绕过防重，无重叠允许，客户端身份无效，并实证"无 DDL 唯一约束"残余风险）；`verify:p010.b6` **20/20**；**变异验证 4/4 被捕获**（跳过摘要重算→B6-18、恢复宽松状态别名→B6-19、跳过最新 revision 判定→B6-19、防重按窗口过滤→B6-5/6/7/12/13）。回归（串行）p010.b5 18、p010.b4 25、p010.b3 29、p010.b2 18、p010.db 27、p010 89、p009 110（真实 PG）、p008 106、p007 60、p005.3 26、p005.2 9、p005.1 13、p005 10、p002 25 全绿；lint/tsc/build 通过；DDL 零改动。Handoff §2.14 交付三项决策提案：**D-B6-1** 正式产量防重与更正（推荐 追加式更正 supersede+差额 + 候选身份 claim 唯一约束，需新迁移）、**D-B6-2** 计数映射持久化（建议 `014_business_count_mapping`，含版本不可变性/审批/双方言/幂等）、**D-B6-3** W4 生产身份兼容（推荐方案 A：版本化 `cycle-confirmation@2`，旧函数与旧 Golden 不动；需授权"仅新增版本化函数"）。**交付状态：B6-R01 实施完成，生产契约待架构裁决** |
| 2026-12-01 | P010 **W5-B6**（周期候选确认 → 正式 `production.count`；B7/W5-C/W6 未实施）：新增 `server/src/business/cycleConfirmation.ts`——`CycleConfirmationService.confirm()` 组织**单事务**闭环：设备级串行化（PG `pg_advisory_xact_lock`/SQLite `BEGIN IMMEDIATE`）→ 请求形状 → B3 `authenticate()`+`authorize('cycle.confirm')` → **服务端**候选读取（`ProcessDerivedCycleCandidateSource` 读 P009 `process_derived_revision`，请求只带 `{derivedKey,revision}`，**DTO 无数量字段**）→ 持久化映射来源 `CountMappingSource`（生产默认 `unavailableCountMappingSource` fail-closed；测试来源 `countMappingTestSupport.ts` 由 `FORGEPULSE_CYCLE_MAPPING_TEST_MODE=1` 门控）→ 映射校验（APPROVED/批准人+时间/正数量/单位·槽位·ID·版本/**内容摘要重算**/设备与候选范围）→ B3 `checkCycleConfirmationDuty()` → W4 `buildProductionCountConfirmation()`（数量/去重/幂等身份**全部复用，未复制算法**）→ 跨请求防重 → B2 `submit()`（`UNIQUE(idempotency_key)`）→ B4 `recordSuccessWrite()` **同事务**；失败走 B4 `recordFailureRequest()` 独立事务并保留原始错误码。登记 15 个 `CYCLE_*` 错误码。**B6-0 兼容性矩阵**：`recordedBy=system`+`RULE_DERIVED` 与 W1 兼容、B2+B4 同事务可组合、B3 已有 `cycle.confirm` 动作故无需放宽 `fact.submit`（仍仅 DRAFT）；但 **W4 强制 `confirmation.subject` 以 `test:` 开头**（生产 USER/SERVICE 无法闭合）与 **012/013 无计数映射持久化表** 构成两处**冻结契约缺口** → B6-14 记 **BLOCKED**（未伪造 PASS、未改 W4/DDL）。新增 `verify:p010.b6` **16/16**（B6-1 全链路+审计 4 要素、B6-2 六类映射拒绝零产量、B6-3 权限/scope/职责分离、B6-4 同键重放幂等、B6-5 同键异内容冲突、B6-6 映射身份变化、B6-7 窗口变化、B6-8 instanceId 去重/冲突、B6-9 多设备、B6-10 null/越界/伪造/非 cycle/未评估、B6-11 审计失败整体回滚、B6-12 真实 PG 双连接并发、B6-13 候选来源真实性+跨请求防重、B6-14 BLOCKED 证据、B6-15 legacy/P009 边界、B6-16 无半提交/无虚假成功审计）；**变异验证 4 处全部被捕获**（吞审计失败→B6-11、移除职责分离→B6-3、移除跨请求防重→B6-5/6/7/12/13、跳过映射摘要重算→B6-2）。回归（串行）p010.b5 18、p010.b4 25、p010.b3 29、p010.b2 18、p010.db 27、p010 89、p009 110（真实 PG）、p008 106、p007 60、p005.3 26、p005.2 9、p005.1 13、p005 10、p002 25 全绿；lint/tsc/build 通过；DDL 零改动。登记裁决点 **D-B6-1**（同一物理周期换映射/窗口重确认的双计边界；无 DDL 唯一约束）、**D-B6-2**（计数映射持久化缺口）、**D-B6-3**（W4 `test:` 主体限制）。**交付状态：B6 PARTIALLY IMPLEMENTED / CONTRACT BLOCKED** |
| 2026-12-01 | P010 **W5-B5-R01 整改**（架构复审定点 F01/F02/F03；B6/B7/W5-C 未实施）：**F01** `describeAll()` 由 `Promise.all()` 五次查询改为**单次事实读取 + 内存渲染**——抽取统一 `renderOperatingState/renderDowntime/renderShifts/renderProductionContext/renderIdealCycle`（入参统一为一次读取结果），独立入口与聚合入口共用同一渲染路径，聚合经 `OPERATIONS_VIEW_KINDS` 一次读取并集后五视图共享同一快照；视图 DTO 增 `readStatementCount=1`。**F02** `loadWindow()` 由"事实查询 + supersession 查询"两段读改为**单条** `business_fact f LEFT JOIN business_fact_supersession s`，返回 `readMechanism='SINGLE_JOIN_STATEMENT'`/`statementCount=1`，历史 revision 全保留，并新增链一致性检查（后继存在但前驱未被标记取代 → `FACT_SUPERSESSION_MISSING`，fail-closed，视图 `INTEGRITY_FAILED` 零采纳）；错误码已登记 `ERROR_CATALOG.business`。**F03** 停机原因引用核查判定**存在缺陷并定点修正**：原 `reasonRefsOf()` 返回全部 `CONFIRMED` 匹配版本（含被取代历史版本）且无可区分标记，可能被误读为当前有效原因；新增 `DowntimeReasonTrace`（`CURRENT`/`SUPERSEDED_ONLY`/`AMBIGUOUS`/`NOT_FOUND`，`current` 仅在唯一"已确认且未被取代"时给出，历史版本只进 `historical`）+ 视图级 `reasonIntegrity`，`SUPERSEDED_ONLY`→`INSUFFICIENT`、`AMBIGUOUS`→`CONFLICT`，`reasonRef` 内容不改写。新增验证 **B5-15**（语句轨迹：`describeAll` 仅 1 条 `LEFT JOIN` 事实读取、聚合==五类独立逐字段相等）、**B5-16**（双方言语句数=1、历史 revision 全保留、删 supersession 行 → `FACT_SUPERSESSION_MISSING`/`INTEGRITY_FAILED`）、**B5-17**（真实 PG 4 轮×4 并发 `describeAll` 与修订提交竞争：无混链、区间与采纳 revision 严格对应、更低 revision 全部进 `excluded`，最终收敛 r5）、**B5-18**（原因版本五段语义 + 反例）。`verify:p010.b5` **18/18**；变异验证 4 处全部被捕获（`describeAll` 回退五次查询→语句数 6、`loadWindow` 回退两段读、移除链一致性检查、原因追踪忽略 supersession）。回归（串行）p010.b4 25、p010.b3 29、p010.b2 18、p010.db 27、p010 89、p009 110（真实 PG）、p008 106、p007 60、p005.3 26、p005.2 9、p005.1 13、p005 10、p002 25 全绿；lint/tsc/build 通过；DDL 零改动。**交付状态：W5-B5-R01 实现完成（`10102e7`），待架构侧复审** |
| 2026-12-01 | P010 W5-B5（只读设备运营视图服务；B6/B7/W5-C 未实施）：新增 `server/src/business/operationsView.ts`——`BusinessOperationsViewService` 提供 `operatingState()` / `downtime()` / `shifts()` / `productionContext()` / `idealCycle()` / `describeAll()`，**只做只读编排**，全部复用冻结纯函数（`deriveOperatingState`、`deriveDowntimeCandidates`+`resolveDowntime`、`plannedProduction`+`detectOccurrenceOverlaps`/`detectPlannedStopOverlaps`、`resolveProductionContext`+`dropSuperseded`、`resolveIdealCycle`+`isIdealCycleAuthorized`），未复制任何业务算法；统一契约 `OperationsViewStatus`（AVAILABLE/NO_FACTS/INSUFFICIENT/CONFLICT/INTEGRITY_FAILED）+ `OperationsViewBase`（窗口、issues、`facts[factId/revision/status/contentDigest/supersededByRevision]`、`excluded`、`readConsistency`）；B2 仓储新增**只读** `loadWindow()`（单条 SELECT、不分页、逐条摘要校验、固定排序）以保证单语句快照一致；全部视图在 `db.readOnly()` 内执行且源码级禁止写入方法；`DRAFT`/`REJECTED`/被取代事实进 `excluded` 留痕；互斥上下文/冲突状态不择一；空白时间不判为停机；节拍必须经批准策略绑定且与上下文产品匹配，未批准/错配/缺失给 `INSUFFICIENT` 且不输出数值；legacy 与 `process_*` 零引用、legacy 上下文不升级。新增 `verify:p010.b5` **14/14**（B5-1…B5-14 覆盖五视图构建、跨窗口裁剪、停机重叠/缺原因/修订链、班次跨午夜/休息/重叠/模板缺 occurrence、上下文互斥、节拍批准/错配/缺失、DRAFT/REJECTED/superseded 排除、确定性、可追溯、只读边界、多查询一致性（含 PG 并发读+写）、空态不伪造、与 W2/W3 语义一致、legacy/P009 边界）；**变异验证 4 处全部被捕获**（忽略 supersession、状态冲突取最后一条、空白时间造停机、节拍忽略批准策略）。回归（串行）p010.b5 14、p010.b4 25、p010.b3 29、p010.b2 18、p010.db 27、p010 89、p009 110（真实 PG）、p008 106、p007 60、p005.3 26、p005.2 9、p005.1 13、p005 10、p002 25 全绿；lint/tsc/build 通过；DDL 零改动。**交付状态：B5 实现完成，待架构侧独立复审** |
| 2026-12-01 | P010 W5-B4-R03 整改（历史操作人 / 跨类去重 / 证据信任边界；B5–B7 未实施）：**R03-1** `resolveBackfillTarget()` 改为按**实际补记的 operation** 选择历史主体：submit/revise → `recorded_by`，confirm/reject → `confirmed_by` 且缺失即 `NEEDS_MANUAL`（**禁止用 recorded_by 兜底**），不修改 B2 生命周期；**R03-2** 明确业务操作身份 = `targetKind+targetId+r<revision>+operation`，补记前在同一事务内查该身份的任意成功审计（用 `aud-backfill-` 前缀区分补记/实时，跨方言不依赖 JSON 函数）：已有实时审计 → `ALREADY_RECORDED`、已有补记 → `ALREADY_BACKFILLED`、否则插入；事务内对业务目标行取锁（PG `FOR UPDATE` / SQLite `BEGIN IMMEDIATE`）收窄先查后写竞态，`ON CONFLICT (audit_id) DO NOTHING` 兜底；**R03-3** `auditEvidence.ts` 明确内容完整性（SHA-256 仅证明与登记时一致）≠ 来源真实性（由受控组合根适配器负责，本阶段未接入外部备份系统、不宣称已核验）；从 `backfillAudit()` 入参**移除 `evidenceVerifier`**（仅构造注入 + 静态断言）；新增 `unavailableEvidenceVerifier` 占位（永远 null → NEEDS_MANUAL）；内存登记表移入 `auditEvidenceTestSupport.ts`（需 `FORGEPULSE_AUDIT_TEST_MODE=1`，非生产实现）。验证 22→**25/25**（新增 B4-23 四条链操作人归属 + 缺 confirmed_by 拒绝、B4-24 已有实时审计 → ALREADY_RECORDED + PG 并发补记恰 1 行 + 跨类重复被对账检出、B4-25 无核验器/占位/未登记 → NEEDS_MANUAL + 静态入参断言 + 测试登记表环境闸门）；**变异验证 3 处全部被捕获**（按状态兜底主体、去重忽略实时审计、允许请求传 verifier）；如实登记 3 项残余风险（跨类唯一性无 DDL 约束→对账 DUPLICATE_AUDIT 检出、外部证据源未接入、实时审计须带 to_version）。回归 p010 89、p010.db 27、p010.b2 18、p010.b3 29、p009 110（真实 PG）、p008 106、p007 60、p005.3 26、p005.2 9、p005.1 13、p005 10、p002 25 全绿（串行）；DDL 零改动；lint/tsc/build 通过 |
| 2026-12-01 | P010 W5-B4-R02 整改（证据真实性 / 补记唯一性 / 对账窗口 / 操作版本契约 / 时间策略；B5–B7 未实施）：①新增 `auditEvidence.ts` 受控证据登记核验契约（结构化登记 + 登记时固化 SHA-256 摘要 + 核验时重算比对），补记必须存在 verifier、证据可解析且摘要一致、与目标/版本/操作逐项相等、`occurredAt` 取自证据（拒绝 `sourceKind` 枚举/`verified=true` 之类的形式通过）；②补记唯一性改为**业务操作身份** `sha256(targetKind‖targetId‖r<revision>‖operation)`（不含 `sourceRef`），同事务内复核 + `INSERT … ON CONFLICT (audit_id) DO NOTHING` 按变更行数判定，并发/不同证据的重复提交只有一行成功（其余 `ALREADY_BACKFILLED`）；③`reconcile()` 版本错配改用**全局业务真值**核对（`resolveGlobalRevision`），窗口外但全局存在的目标计入 `coverage.outOfWindowTargets` 而不产生缺口；新增 `coverage{window,business,audit,outOfWindowTargets,conclusive}` 与缺口 `provisional`（截断时不得当确定结论）；④操作版本契约由 DB 真值推导：`submit` 仅 r1、`revise` 仅 r>1、`confirm`/`reject` 仅当 r>1 且状态分别 CONFIRMED/REJECTED **且前驱为 DRAFT**（不凭当前状态推定历史确认）；⑤`resolveClockSkewPolicy()` 要求有限整数、≥0、≤3_600_000ms（默认 5min），NaN/Infinity/负数/超大/非整数一律拒绝。验证 18→**22/22**（B4-13 重写为证据核验矩阵，新增 B4-19 PG 双连接并发补记、B4-20 窗口外目标不误报、B4-21 截断 provisional、B4-22 操作版本契约）；**变异验证 6 处全部被捕获**（证据不核验、唯一性按 sourceRef、窗口 targets 判版本、截断不标 provisional、去操作契约、时间策略放宽）。回归 p010 89、p010.db 27、p010.b2 18、p010.b3 29、p009 110（真实 PG）、p008 106、p007 60、p005.3 26、p005.2 9、p005.1 13、p005 10、p002 25 全绿（串行）；DDL 零改动；lint/tsc/build 通过 |
| 2026-12-01 | P010 W5-B4-R01 整改（对账精确性 / 补记可信性 / 写入边界；B5–B7 未实施）：①`reconcile()` 改为按 **targetKind+targetId+revision** 精确匹配（期望 `r<revision>` ↔ 审计 `to_version`）；审计侧仅在 `result=success` 且 `auditKind∈{SUCCESS_WRITE,RE_EVALUATE}` 时计入，幂等重放（`.idempotent_replay`/`detail.idempotentReplay`）、R-C1（`REPLAY_READONLY`）、失败审计一律不计；补记按真实 `to_version` 计入；新增 `VERSION_MISMATCH`（缺 `to_version` 或版本在业务记录中不存在）；孤儿只对 `business_fact`/`metric_evaluation` 的成功写入检测；返回 `complete`/`hasMore`/`scanned`，截断即 `ok=false`。②`backfillAudit()` 改为服务端可信证据核验：目标必须存在、`expectedVersion` 必须等于真实版本、`operation` 契约匹配、`occurredAt` 为有限整数且与业务时间偏差 ≤5min、调用方必须为目标设备 **approver**（新增动作 `audit.backfill`）、历史主体只能由业务记录推导；`auditId` 由目标+版本+操作+证据确定性派生 → 重复补记 `ALREADY_BACKFILLED`；补记行恒带 `backfilled/evidenceRef/backfilledBy`；任一失败 `NEEDS_MANUAL` 零写入，全程不改业务事实/评价。③移除生产类 `insertForTest`，改为 `FORGEPULSE_AUDIT_TEST_MODE=1` 门控的 `insertRawWithTestCapability()`（伪造能力运行期拒绝）；新增 `redactAuditText()` 统一脱敏 WARN 的 cause/operation/targetId。验证 13→**18/18**（B4-13 重写为核验矩阵，新增 B4-14 版本精确对账、B4-15 分页截断、B4-16 孤儿审计、B4-17 测试入口隔离、B4-18 日志脱敏）；**变异验证 9 处全部被捕获**（忽略版本、重放计入、去掉截断检测、补记不校验版本/时间/授权、补记不幂等、去环境闸门）。回归 p010 89、p010.db 27、p010.b2 18、p010.b3 29、p009 110（真实 PG）、p008 106、p007 60、p005.3 26、p005.2 9、p005.1 13、p005 10、p002 25 全绿（串行）；DDL 零改动；lint/tsc/build 通过 |
| 2026-12-01 | P010 W5-B4（业务审计服务 / 受控审计事务 / 对账；B5–B7 未实施）：新增 `server/src/business/audit.ts`——复用 `config_audit`（不新增表、不改 DDL），四类语义：`SUCCESS_WRITE`（**必须经 B2 `FactTransaction.db` 同事务**，审计 INSERT 失败抛 `BUSINESS_AUDIT_FAILED` 使事实+supersession+审计整体回滚）、`FAILURE_REQUEST`（独立受控写事务，失败返回 `auditDegraded=true` 且**保留原 401/403/409 错误码**）、`REPLAY_READONLY`（计算在 `readOnly()`，审计在计算后独立事务，失败不改变结果）、`RE_EVALUATE`（新 revision 与审计同事务回滚）；actor 只接受 B3 `authenticate()` 签发对象（复用 `actorSnapshotOf` 快照校验，伪造/篡改即拒）；`sanitizeAuditDetail()` 递归脱敏（敏感键 + `Bearer`/`postgres://`/`fp_`/64 位 hex 值），函数级与落库态双重断言；只追加（源码无 `UPDATE/DELETE config_audit`，历史行不被改写）；审计时间显式时钟注入；幂等重放以 `operation=business.fact.submit.idempotent_replay` + `detail.replayOf` 标注（不记成新增）；CAS 冲突只写 failure 审计（零虚假成功）；`reconcile()` 只读比对业务 revision 与 success 审计，输出 `MISSING_AUDIT`/`ORPHAN_AUDIT`/`DUPLICATE_AUDIT` + 证据（factId/revision/摘要前缀），零写入不补造业务数据；`backfillAudit()` 需 `sourceRef` + 真实 `actorSubject`（必须存在于主体表）+ `occurredAt`，否则 `NEEDS_MANUAL` 零写入，补记行标 `backfilled=true`+`evidenceRef`。新增 `METRIC.businessAuditFailed`（`forgepulse_business_audit_failed_total`）与 `ERROR_CATALOG.BUSINESS_AUDIT_FAILED`。新增 `verify:p010.b4` **13/13**（含审计 INSERT 故障注入、失败审计二次失败、只读事务内审计写被拒、R-C2 同事务回滚、脱敏落库断言、对账/补记证据门禁）；**变异验证 5 处全部被捕获**（吞审计异常、不校验 actor 快照、去脱敏、失败审计改写原错误、对账自动补写）。回归（串行）p010 89、p010.db 27、p010.b2 18、p010.b3 29、p009 110（真实 PG）、p008 106、p007 60、p005.3 26、p005.2 9、p005.1 13、p005 10、p002 25 全绿；DDL 零改动；lint/tsc/build 通过 |
| 2026-12-01 | P010 W5-B3 独立复审 F05（可信身份对象不可篡改；B4–B7 未实施）：`issueActor()` 原返回普通对象，仅靠 WeakSet brand 判可信 → 调用方可改 `actor.subject`/`Object.assign` 后提权；`describeDatabaseIdentity()` 同理可被改 `isTestTarget`/`name` 骗取 `test:*`。修正：两者均改为 `Object.freeze` 深冻结 + 模块私有 WeakMap **签发快照**；新增 `actorSnapshotOf()`/`databaseIdentitySnapshotOf()` 同时校验 brand + 快照逐字段一致 + `Object.isFrozen`；`authorize()`/`checkDutySeparation()`/`checkCycleConfirmationDuty()` **一律使用快照值**（不看活对象字段）；`testSubjectGate()` 判定亦用数据库身份快照，并要求 runtime 开关为受控配置的 `true`。新增 **B3-28**（低权限主体认证后改 subject/kind/credentialId/authenticatedAt、`Object.assign`、`Object.defineProperty`、克隆对象 —— 全部无法提权，且原身份权限与高权限主体正常使用不受影响）与 **B3-29**（非测试库身份篡改 name/isTestTarget 无效、克隆身份 `AUTH_TEST_GATE_INVALID`、真实测试身份正常、runtime 冻结不可改）。验证 27→**29/29**；**变异验证**：同时去掉冻结+快照校验 → B3-28/B3-29 失败；仅去冻结 → 提权仍被快照层阻止（分层 A）；仅去快照校验 → 29/29 仍绿（分层 B）→ 两层保护各自独立有效。回归 p010 89、p010.db 27、p010.b2 18、p009 110（真实 PG）、p008 106、p007 60、p005.3 26、p005.2 9、p005.1 13、p005 10、p002 25 全绿（串行）；DDL 零改动；lint/tsc/build 通过 |
| 2026-12-01 | P010 W5-B3 复审收口 F03/F04（B4–B7 未实施）：**F03** 原 confirm/reject 用客户端声明的 `equipmentId` 授权、仅从 `chainFactId` 取 `recorded_by`，未解析真实目标链。修正：新增 `BusinessFactRepository.resolveChainHead(db, anyFactId)`（factId→root→当前链尾，返回 factId/rootFactId/revision/equipmentId/kind/status/recordedBy/contentDigest，锚点与链尾均做 Envelope+摘要校验）；confirm/reject **授权一律按库内 `equipmentId`**，客户端声明仅作一致性核对（不一致 → `AUTH_TARGET_MISMATCH`）；链尾状态必须 `DRAFT` 否则 `AUTH_TARGET_STATE_INVALID`；目标缺失 → `AUTH_CHAIN_FACT_NOT_FOUND`，不可读/摘要不符 → `AUTH_CHAIN_FACT_UNREADABLE`（零写入）；职责分离继续以库内 `recordedBy` 为准。**F04** 明确 `chainFactId` = 任意有效 factId（含历史 revision），先定位 root 再取链尾（`isChainHead` 标识），授权与确认始终作用于当前链尾、不得对旧 revision 独立确认；非受控事务时链解析+授权+职责分离在**同一事务视图**完成（`inTransaction=true` 复用调用方事务，不嵌套）。新增错误码 `AUTH_TARGET_MISMATCH`/`AUTH_TARGET_STATE_INVALID`/`AUTH_CHAIN_FACT_UNREADABLE`。验证 23→**27/27**（B3-24 跨设备确认+伪造 recordedBy 不改结论、B3-25 非法状态/目标缺失、B3-26 v1/v2/v3 均解析到链尾且历史 revision 不误判、B3-27 链尾与锚点摘要篡改双路径 fail-closed）；**本轮新增 5 处变异全部被捕获**（去设备真值检查、去真值检查+用客户端设备、不校验状态、用客户端 recordedBy、chainFactId 当 root、不校验锚点摘要）。回归 p010 89、p010.db 27、p010.b2 18、p009 110（真实 PG）、p008 106、p007 60、p005.3 26、p005.2 9、p005.1 13、p005 10、p002 25 全绿（串行）；DDL 零改动；lint/tsc/build 通过 |
| 2026-12-01 | P010 W5-B3 复审安全整改 F01/F02（B4–B7 未实施）：**F01** 原 `authorizeWrite(fact.submit)` 只校验 `recordedBy`，recorder 自填他人 `confirmedBy` 即可直送 CONFIRMED、`revise` 亦可升级为 CONFIRMED。修正：submit/revise **只允许 DRAFT**（`confirmedBy` 必须 null），CONFIRMED → `AUTH_CONFIRMATION_REQUIRED` 且零写入；CONFIRMED 只能经 `fact.confirm`/`fact.reject`，`confirmedBy` 必须等于本次认证主体，链上 `recordedBy` **一律从 `business_fact` 链尾读取**（客户端声明与 `chainRecordedBy` 全部忽略），`recordedBy===confirmedBy` → `AUTH_DUTY_SEPARATION`；未改 W1/W3 纯函数，架构文档新增 §4.3a 明确收紧 W5-A「可直送 CONFIRMED」表述。**F02** 原 `authenticate({gate:{databaseName}})` 由调用方自由填写库名 → 可伪造 `forgepulse_test` 骗取 `test:*` 权限。修正：新增 `describeDatabaseIdentity(db)` 从**当前连接**只读派生身份（PG `current_database()`；SQLite `PRAGMA database_list` + 符号链接解析后判定临时目录），身份对象带模块私有 brand，伪造即 `AUTH_TEST_GATE_INVALID`；运行开关只来自受控环境（`testGateRuntimeFromEnv()`），不再接受 `databaseName`；`AuthenticatedActor` 由 `authenticate()` 签发并带 brand，`authorize()`/`checkDutySeparation()` 拒绝伪造 actor（`AUTH_ACTOR_UNTRUSTED`），并要求 `authenticatedAt === 判定时刻` 否则 `AUTH_STALE_ACTOR`；SQLite 许可边界＝系统临时目录内库，未知路径默认拒绝。新增 5 个错误码（`AUTH_CONFIRMATION_REQUIRED`/`AUTH_CHAIN_FACT_NOT_FOUND`/`AUTH_ACTOR_UNTRUSTED`/`AUTH_STALE_ACTOR`/`AUTH_TEST_GATE_INVALID`）。验证 18→**23/23**（新增 B3-19 伪造 gate/actor、B3-20 CONFIRMED 直送拒绝且零事实 + DRAFT/独立确认/自确认三态、B3-21 recordedBy 只信库内真值、B3-22 非测试库伪造名称仍拒绝、B3-23 授权时间一致性）；**变异验证新增 7 处全部被捕获**（直送 CONFIRMED/revise 升级/不比 recordedBy/用客户端 recordedBy/伪造 databaseName/不校验 actor brand/不校验时效）。回归 p010 89、p010.db 27、p010.b2 18、p009 110（真实 PG）、p008 106、p007 60、p005.3 26、p005.2 9、p005.1 13、p005 10、p002 25 全绿；DDL 零改动；lint/tsc/build 通过 |
| 2026-12-01 | P010 W5-B3（主体/凭据/角色/作用域/职责分离；B4–B7 未实施）：新增 `server/src/business/identity.ts`——`IdentityRepository`（主体 `USER/SERVICE`+`ACTIVE/DISABLED`；凭据 CSPRNG `randomBytes(32)`=256 位、`<128` 位拒绝（服务层 + DB CHECK 双兜底）、只存 SHA-256 摘要、明文仅创建时返回一次、`timingSafeEqual` 常数时间比较、吊销/过期半开边界；角色授予/撤销/列举，撤销行保留 `revoked_at_ms` 不删除）；`authorize()` 综合主体状态 + 授权生效/撤销 + 目标设备 + 操作类型（冻结矩阵 8 操作 × 4 角色）；作用域：EQUIPMENT 严格等值、LINE 按 `equipment_assignment` 半开区间**从库展开**（幽灵产线/归属被删/超有效期均 `AUTH_SCOPE_UNRESOLVABLE`）、PLANT 按 D-07 默认拒绝；`checkDutySeparation()`（`recordedBy != confirmedBy`、事实身份必须等于认证主体、多角色不豁免）、`checkCycleConfirmationDuty()`（W4 契约对接、不落库）、`authorizeWrite()` 组合入口（认证→授权→职责分离，返回 `via{grantId,role,scopeKind,scopeId}` 供 B4 审计引用）、`withIdentityTransaction()`、`testSubjectGate()`（env + 库名双闸门，环境不确定即 fail-closed）；`ERROR_CATALOG.business` 新增 10 个认证/授权错误码。新增 `verify:p010.b3` **18/18**（含 32 格矩阵逐格正反例、冒充/自确认拒绝、双连接吊销即时可见、事务注入失败整体回滚、双方言判定字符串逐项相等、SQL 全参数绑定与常数时间比较静态断言）。**变异验证 10 处全部被捕获**（DISABLED/过期/吊销不校验、常数时间比较短路、忽略角色撤销、职责分离不比 recordedBy、不校验身份一致、PLANT 自动全厂、LINE 只信任客户端 lineId、test:* 只看 env）。未改 012/013 DDL、W1–W4 算法、derive.ts、Golden expected、P009 权威边界；采集端 `INGEST_TOKEN` 路径未动。回归（串行）：p010 89、p010.db 27、p010.b2 18、p009 110（真实 PG）、p008 106、p007 60、p005.3 26、p005.2 9、p005.1 13、p005 10、p002 25 全绿；lint/tsc/build 通过 |
| 2026-12-01 | P010 W5-B2 最终定点修正 F04（写后校验失败不得半提交；B3 未启动）：`submit()` 在事实/supersession **已插入之后**遇到"回读缺失 / Envelope 复核失败 / contentDigest 不一致"时原实现 `return ok:false` 正常结束事务 → 事务照常 COMMIT（事实已落库但调用方被告知失败）。修正：新增可识别异常 `FactIntegrityError`（`code=FACT_WRITE_INTEGRITY_FAILED`，携带 `FACT_CONTENT_TAMPERED` 明细），以 `inserted === true` 为分界——**写入前**业务拒绝仍返回 `ok:false`（未产生写入），**写入后**一律抛出并整体回滚；异常不吞不改写。新增 **B2-17**（受控故障注入：两表 INSERT 全放行、写后对该新事实的回读内容被替换为不一致 payload → 抛 `FactIntegrityError`、事实与 supersession 全回滚、链仍 1 条且可继续修订，PG/SQLite 各一遍）与 **B2-18**（静态边界：`submit()` 写入后 0 处 `return ok:false`、必有 `throw new FactIntegrityError`；写入前拒绝仍返回业务错误）。`ERROR_CATALOG.business` 新增 `FACT_WRITE_INTEGRITY_FAILED`（retryable=false/affectsData=true/needsHuman=true）。变异验证：把写后 `throw` 恢复为 `return ok:false` → B2-17+B2-18 双双失败；把"回读缺失"改为 `return ok:false` → B2-18 失败。验证 16→**18/18**（原 16 项全保留）；回归（串行）p010 89、p010.db 27、p009 110（真实 PG）、p008 106、p007 60、p005.3 26、p005.2 9、p005.1 13、p005 10、p002 25 全绿；DDL 零改动；lint/tsc/build 通过 |
| 2026-12-01 | P010 W5-B2 复审整改 F01–F03（B3–B7 未实施）：**F01** `query()` 的 `currentOnly` 改为 `NOT EXISTS(supersession)` **下推 SQL**（`LIMIT` 作用于最终结果集），`query()` 的 supersession 只按返回的 factId 集合查询、`history()` 只查本链 → 不再全表扫描；新增 **B2-14**（单事务 211 个 revision，current-only limit=200/1 均命中唯一 v211，历史仍 211 条）。**F02** 修订必须与前驱**同设备同类型**，否则 `FACT_CHAIN_IDENTITY_MISMATCH`（`path=equipmentId`/`kind`）且不产生 revision/supersession；他设备独立新事实仍允许；**B2-6 由跨设备正例改写为拒绝反例**（跨设备/跨类型被拒、被指点链完好、同链修订仍可用）。**F03** 写入只接受 `withFactTransaction()` 的受控句柄 `FactTransaction`（模块私有 brand + 结算状态）：类型层禁止传 `SqlDatabase`，运行层抛 `FACT_WRITE_REQUIRES_TRANSACTION`；B4 审计可与事实/supersession 同事务；新增 **B2-15**（非受控/已结算句柄被拒且零写入）与 **B2-16**（执行器 Proxy 在事实已插后令 supersession 失败 → 异常上抛、两表全回滚、链完好可继续修订）。新增错误码 `FACT_CHAIN_IDENTITY_MISMATCH`、`FACT_WRITE_REQUIRES_TRANSACTION`。验证 13→**16/16**（3 处新变异验证：去下推/去链身份/去受控校验均使对应用例失败）；回归 p010 89、p010.db 27、p009 110（真实 PG）、p008 106、p007 60、p005.3 26、p005.2 9、p005.1 13、p005 10、p002 25 全绿（串行执行）；DDL 零改动；lint/tsc/build 通过 |
| 2026-12-01 | P010 W5-B2（BusinessFact Repository 与真实数据库修订链；B3–B7 未实施）：新增 `server/src/business/factRepository.ts`——`submit()`（Envelope 校验 → `canonicalStringify(payload)` → `factContentDigest` → 幂等比对 → 链身份校验 → INSERT → supersession → 回读校验）、`findByFactId()`（精确 revision）/`findCurrent()`（链尾）/`history()`（revision 升序 + supersession）/`query(equipment+window+kind/status)`；`withFactTransaction()` 由调用方控制事务，**Repository 内部不 COMMIT**；仅 INSERT（旧行不 UPDATE/DELETE），被取代关系写 `business_fact_supersession`；`expectedRevision` 校验 root/链尾/单调 +1，并发由 `PK(root_fact_id,revision)` / `UNIQUE(fact_id)` / 可空 `UNIQUE(replaces_fact_id)` 兜底，插入失败回读精确归类；读回必重算摘要 + 复核 Envelope，异常 → `FACT_CONTENT_TAMPERED`（不静默信任）；PG/SQLite 单一路径、无方言业务分支；`ERROR_CATALOG` 新增 8 个 `business` 域错误码（含 retryable/affectsData/needsHuman）。新增 `verify:p010.b2` **13/13**（含双连接真实并发 CAS、并发分叉、事务注入失败回滚、非法载荷（含 NaN/数组 undefined）、摘要篡改三条读路径、双方言错误码序列一致、源码级不可变断言），并做 4 处变异验证（去摘要校验/换 JSON.stringify/去 supersession/忽略 expectedRevision 均使对应用例失败）。DDL 零改动；回归 p010 89、p010.db 27、p009 110（真实 PG）、p008 106、p007 60、p005.3 26、p005.2 9、p005.1 13、p005 10、p002 25 全绿；lint/tsc/build 通过。另记录：`verify:p009` 会 TRUNCATE 共享测试库，与 B1 必须**串行**运行（本轮实测并复测 27/27） |
| 2026-12-01 | P010 W5-B1 最终安全整改 F02（入口护栏先于写库；B2–B7 未实施）：原脚本在 `CREATE SCHEMA` 与 `openDatabase()`（默认 `migrate:true` 会自动迁移）之后才校验测试库，护栏晚于写动作。整改：①新增 `pgProbeDatabaseName()`（独立连接**只读** `SELECT current_database()`，不建表/不建 schema/不迁移）+ `assertIsolatedTestDatabase()` 严格等值；②启动顺序改为 **探测 → 护栏 → 建隔离 schema → 打开库 → 显式迁移**，写入类动作经带计数器的 `createIsolatedSchema()`/`migrateDb()`；③全部 10 处 `openDatabase()` 显式 `{ migrate: false }`，迁移只由护栏之后显式触发；④新增 **B1-26** 可失败反例（`forgepulse_prod` 与空库名 → `createSchema=0`/`migration=0`；测试库正例 1/1；真实运行 probe=1、createSchema=4、migration=15 全在护栏之后）+ **B1-27** 静态审计（无隐式迁移、探测<护栏<建 schema<迁移、`guardedBootstrap` 内护栏先于写入）；验证 25→**27/27**（连续两次重跑一致）；DDL 零改动；回归 p010 89、p009 110（真实 PG）、p008 106、p007 60、p005.3 26、p005.2 9、p005.1 13、p005 10、p002 25 全绿；lint/tsc/build 通过 |
| 2026-12-01 | P010 W5-B1 复审整改 F01（测试隔离 + 历史保全 + 真实升级；B2–B7 未实施）：原 B1-17 为验证并发迁移对共享 `forgepulse_test` 执行 `DROP TABLE … CASCADE` 并清空迁移账本，违反数据保全/隔离，且无法区分"真并发"与"清空重建"。整改：①共享库改为**只读断言 + 幂等重跑**（B1-24 全程前后比对 public 表清单/列定义/**含 9 张 P010 表的行数**摘要一致）；②破坏性实验全部移入**运行期自建、结束销毁**的隔离 PG schema（`options=-c search_path=…`）与临时 SQLite；③**B1-17** 改为隔离 schema 内双连接并发迁移（合计仅应用 2 版本、无重复、170ms 串行化），**零共享 DROP**；④新增 **B1-19** 真实前向升级——预置 factory/workshop/production_line/equipment/shift_*/production_context/count_record/operating_state/downtime_record/process_authority/process_derived_revision(含 content_digest)/config_audit 历史 → 执行 012/013 → 13 张历史表逐表**行摘要不变**、`config_audit` 仅 +scope 列（旧行 NULL）、P009 摘要保持、升级后重复迁移仍幂等；⑤新增 **B1-21/22** 全新库初始化（独立空 schema + 临时 SQLite）与**升级**区分；⑥新增 **B1-23** 静态审计（0 处字面对象 DROP、0 处 TRUNCATE、字面表 DELETE 均带 WHERE、模板表清空仅限隔离）+ **B1-25** 隔离对象清理断言；⑦`hasTable/tableCount` 改为 `current_schema()`（默认 public 时行为不变，使隔离 schema 迁移可用，避免 baseline 误识别）；验证由 20 项扩至 **25/25**（连续两次重跑一致）；回归 p010 89、p009 110（真实 PG）、p008 106、p007 60、p005.3 26、p005.2 9、p005.1 13、p005 10、p002 25 全绿；lint/tsc/build 通过。另登记 **W5-B2 前置条件**：`expectedRevision` 完整链身份与版本校验在服务事务内完成（DB 唯一约束仅作最终并发保护）；SQLite JSON 必须经统一业务写入入口严格校验（`canonicalStringify`+`validateFactEnvelope`+`factContentDigest`），禁止绕过入口写 payload |
| 2026-12-01 | P010 W5-B1（迁移与结构验证，B2–B7 未实施）：新增迁移 `012_business_fact_ledger`（`business_fact` / `business_fact_supersession` / `business_policy` / `business_approval_policy`）与 `013_business_identity_and_metric_evaluation`（`business_principal` / `business_credential` / `business_role_grant` / `metric_evaluation` / `metric_evaluation_evidence` + `config_audit.scope_equipment_id`）；DDL 只写进 `schema.{postgres,sqlite}.sql`（+205/+197 行，9 表 14 索引），迁移体经既有 `schemaDdlFor()` 提取，复用每迁移一事务 + PG 会话级 advisory lock + SQLite 串行；落实 D-01（单账本）/D-02（`supersession` 独立表）/D-09（`UNIQUE(evaluation_key, identity_digest)`）/D-11（`fact_set_digest`）/F03（`replay_input_json`+`replay_input_digest`+`replayability`+`basis_mode`）/F05（证据表 `roles`）；约束含 PK `(root_fact_id,revision)`（expectedRevision CAS）、`UNIQUE(fact_id)`/`UNIQUE(idempotency_key)`/**可空** `UNIQUE(replaces_fact_id)`（阻止分叉）、CHECK（修订/取代/区间/确认/status/kind/source、策略批准完整性、`token_bits>=128`、readiness/replayability/basis_mode 枚举）；**修复两处真实缺陷**——①`schemaDdlFor()` 索引按名称前缀归属会把 `idx_business_fact_supersession_*` 误归 `business_fact` 导致 012 失败，改为按定义 `ON <table>` 精确归属（P009 110/110 无回归）；②`config_audit` 扩列时 `trace_id` 缺逗号致整份 schema 语法错误；新增 `verify:p010.db`（20 项：结构/方言列一致性/索引唯一性/9 类约束负例/JSON 差异登记/重复迁移幂等/PG 双连接并发迁移/部分失败整事务回滚/既有 P009 表与审计行不变/测试库护栏）；`W3-20` 断言随 B1 收紧（W1–W4 仍零 DB 依赖，P010 表只能由 012/013 引入），P010 纯 TS 仍 89/89；回归 p009 110、p008 106、p007 60、p005.3 26、p005.2 9、p005.1 13、p005 10、p002 25 全绿；lint/tsc/build 通过 |
| 2026-12-01 | P010 W5-A 最终复审整改（F05，仅文档；无代码/无迁移）：**先实测** W4 行为——①窗口内、同设备、**已确认** `ideal.cycle(P-2)` 被 consulted 却不 adopted，`adoptedFacts` 与 W4 `inputDigest` 均不变（身份无法区分）；②窗口内**已确认冲突上下文**使 `ctx` 从 adopted 消失，冲突双方**均不在** `adoptedFacts`/`excludedFacts`，只在 `evidenceRefs` 以裸 factId 出现（无 revision/摘要）。根因：W4 仅在"非 CONFIRMED"与"被链取代"调用 `recordExcluded()`。→ 新增 §2.5b **Evaluated Fact Set**（`EvaluatedFactRef{factId,revision,contentDigest,kind,status,roles}`；`roles ∈ consulted/adopted/excluded/conflict_evidence`；`consulted` 按同设备+W4 消费 kind+窗口重叠三条判据，覆盖冲突双方/DRAFT/被取代 revision；分区完备性不变量；`unclassified>0` → `METRIC_FACT_SET_INCOMPLETE` 拒绝落库）；`evaluatedFactSetDigest` 并入 `evaluationIdentityDigest`（`rolePartitionDigest` 单独供 R-C1 校验，**不改** W4 `inputFactsDigest`/`inputDigest`）；`metric_evaluation` 增 `fact_set_digest`、证据表增 `roles`；`replay_input_json` 记录完整受检集合，R-C1 **按 `(factId,revision)` 逐条恢复**且禁用仅 adopted+excluded，任一事实缺失/摘要不符/集合或角色摘要不符 → `IRRECOVERABLE` + `METRIC_REPLAY_INPUT_UNAVAILABLE` + `reproduced=false`（新增 T-22/T-23）；明确 adopted 为正式产量唯一来源、conflict_evidence 绝不可当产量；验收新增 **W5-32/33/34**（矩阵 31→34）；新增 **D-11** 随 F05 批准，D-01～D-10 不重开 |
| 2026-12-01 | P010 W5-A 复审整改（F01–F04，仅文档；无代码/无迁移）：**F01** 修正 §3.4 误引（legacy 投影=D-04、`PLANT`=D-07），§0 决策清单改 10 项并标注批准状态（D-01/03/05/07 已批准、D-02/04/06/08 原则接受、D-09/D-10 新增待确认）；**F02** 实测 W4 `MetricInputIdentity` 不含 `evaluationAt`/`gaps`/formula 内容、`basisDigest` 在 `WINDOW` 基为 null、`evaluationAt` 不参与运算 → 新增 §2.5a 改用 W5 `evaluationIdentityDigest`（补 gaps/完整班次/计划停机/evaluationAt/formula/策略内容摘要/算法版本）+ `identity_digest` 唯一约束；同身份异结果 → 409 `METRIC_IDENTITY_RESULT_MISMATCH` 拒绝（不新增 revision、不覆盖）；**F03** 新增 §6.4：R-C1 `REPLAY_ORIGINAL`（按 `replay_input_json` 原输入/原策略/原 evaluationAt，只读、不写评价行，`reproduced`/`replayability` 三态）与 R-C2 `RE_EVALUATE_CURRENT`（新 revision + `basis_mode=CURRENT`）两条独立接口；明确事实/缺口/班次/计划停机/策略/估算/公式的恢复来源与校验，不可恢复即 `METRIC_REPLAY_INPUT_UNAVAILABLE`，**禁止用当前配置冒充历史**；**F04** 新增 §5.3 审计三类语义（成功同事务 fail-closed、失败请求独立受控事务不改写 HTTP 语义（`x-audit-degraded`）、R-C1 只读+独立审计只追加不覆盖、R-C2 同事务）+ T-18…T-21 + 对账规则；**附加** 凭据 CSPRNG（`randomBytes(32)`，≥128 位，低于即 `AUTH_CREDENTIAL_WEAK`）、只存 SHA-256 摘要、常数时间比对、禁止入 URL/日志/审计；验收矩阵扩至 **W5-1…W5-31**。未触碰 W1–W4 冻结算法/derive.ts/Golden expected/生产数据，未新增或执行迁移 |
| 2026-12-01 | P010 W5-A（设计冻结，无代码/无迁移）：①**As-Is 实测**——PG/SQLite 同源 46 表、迁移 10 个版本（`001` 起、无 `002`）、除 `POST /api/v1/ingest`（Bearer `INGEST_TOKEN`）外全部只读无鉴权、`ApiErrorCode` 仅 5 个、无主体/角色体系、`config_audit` 列已通用但缺 `scope_equipment_id`；②**To-Be 持久化**——`business_fact` 单账本（PK `(root_fact_id,revision)`、`UNIQUE(fact_id)`、`UNIQUE(idempotency_key)`、可空 `UNIQUE(replaces_fact_id)`）+ `business_fact_supersession`（不 UPDATE 旧行）+ `business_policy`/`business_approval_policy`（`content_digest` 防篡改）+ `metric_evaluation`（`(evaluation_key,revision)` 追加式 + `UNIQUE(evaluation_key,input_digest)` 幂等）+ `metric_evaluation_evidence` + `business_principal`/`business_credential`（token SHA-256）/`business_role_grant`；P004 表保留原状、单向 legacy→账本投影；③**迁移** `012_business_fact_ledger`/`013_business_identity_and_metric_evaluation`（schema 文件同源提取、幂等前向、只增不改、无 down）；④**服务/API/权限/审计契约**（4 角色 + 职责分离双重校验、`test:*` 双闸门、审计同事务 fail-closed、16 个新错误码含 retryable/affectsData/needsHuman）；⑤**事务·幂等·并发·故障矩阵**（CAS 与分叉靠唯一约束而非先读后写；事实与派生不同事务；周期确认单事务不可拆）；⑥**OEE** 直接复用 `evaluateOee()`（API/SQL/前端无公式）、历史评价四要素 + `compare` 按快照 revision 重算且不覆盖、`count_candidate` 永不入产、W5 不做权威切换；⑦**8 项决策点 + W5-B/C 顺序 + 22 项验收矩阵**（W5-1…22） |
| 2026-12-01 | P010 W4 复审整改（F01–F03）：①**F01** `buildSegments()` 改为逐子段复用 W3 `resolveProductionContext()`（互斥分组/批准策略/NOT_COMPARABLE），同产品同工单但内容不同的已确认上下文不再按 factId 择一——无法唯一裁决 → `CONTEXT_CONFLICT` + 双方 factIds 证据、Performance 不可用；②**F02** 新增 `metric-input-identity@1`：`inputDigest` = 事实分量（W1 `metricInputSetDigest`）+ 计算依据（公式版本/统计基 `basisDigest`/state·downtime·context·cycle 策略版本/批准策略/估算策略/contextRef），仅改依据版本即换身份；明确 `inputFactsDigest`/`inputDigest`/`resultDigest`/`snapshotDigest` 职责，未采纳事实不影响指标身份；③**F03** 确认请求身份 = 候选集合（instanceId 去重）+ 映射身份与内容 + 确认窗口，映射内容或窗口变化即换键，重复 instanceId 同内容去重、异内容 `CANDIDATE_DUPLICATE_CONFLICT`；`verify:p010` 84→**89**（W4-24…28，3 处变异验证）；相关回归全绿 |
| 2026-12-01 | P010 W4（放行后首片）：新增 `src/models/operations/metrics.ts`——版本化公式 `oee-formula@1`、`evaluateOee()` 输出 A/P/Q/OEE 四态 readiness（`READY`/`ESTIMATED`/`INSUFFICIENT_DATA`/`INVALID`，不可用一律 `value=null` + `reasonCodes`+`missingInputs`）；Run Time 口径显式冻结（UNKNOWN/缺口/陈旧/冲突不计入且标记不可验证；计划停机在分母扣除；未确认停机不扣减；停机∩RUNNING 冲突留证）；按「计划生产区间 × 生产上下文 × 已授权标准节拍版本」分段并校验产量/质量覆盖，跨上下文事实不可归段；复用 W1 `factContentDigest`/`metricInputSetDigest` 形成输入快照（策略/口径/设备/窗口/采纳事实/excluded/不可验证区间）与 `resultDigest`，顺序无关可复算；`ESTIMATED` 仅经已批准 `VERIFIED_RATIO_PRORATE` 策略且不超上限；**不 clamp**（Performance>1、OEE>1 显式标记；零分母/非有限/越界 → INVALID）；冻结周期候选确认契约（已批准映射 + 确认人≠批准人 + 幂等键 + 产物 `production.count` r1 CONFIRMED，持久化归 W5）；`verify:p010` 61→**84**（W4-1…23，含 3 处变异验证）；相关回归全绿 |
| 2026-12-01 | P010 W3 复审 F04（产量修订链收敛）：抽出 `convergeRevisions()`（同 factId → `replacesFactId` 链 → 幂等身份）在**槽分组之前**执行，生产与质量共用同一实现；链只计最高 revision（**换 `countSlotId` 也收敛，不再双计**）、同 revision 分叉内容不同 → 冲突且零贡献、同键异内容 → 冲突；冲突时 `total`/`unit` 恒 `null`；保留槽内单位校验、同槽同值去重、DRAFT 排除、无修订关系跨槽相加；`verify:p010` 57→**61**（W3-21–24，含质量侧同构断言与变异验证）；多模具歧义返回 `null` 的安全边界不变（关联模具归后续） |
| 2026-11-30 | P010 W3 审查定点整改（F01/F02/F03）：①`FactLedger` 写入即深拷贝+深冻结，旧 revision 原始内容与 `contentDigest` 不可变，`supersededByRevision` 只作元数据，幂等映射改存写入时 `StoredFact`（v1 重投返回 v1 而非与 v2 比较），新增 `verifyIntegrity()`；②`resolveProductionContext()` 互斥判定先于来源裁决（同产品不同工单/多产品 → `null` + 分组 factIds 证据，批准策略不得替业务择一），已被取代 revision 不参与解析，同产品多模具节拍同类处理；③`aggregateQuality()` 按「槽 → 修订链 → 幂等身份」四层收敛，同 revision 分叉/同槽异值/同键异内容显式冲突且总量一律 `null`，`aggregateProduction()` 槽内单位检查覆盖等值分支；并登记已批准决策 1–4（周期候选只给待确认数量 / 来源声明≠批准且需来源绑定+业务批准 / 追加式修订链 / W3 不建表）；`verify:p010` 49→**57**（含变异验证）；相关回归全绿 |
| 2026-11-30 | P010 W3：生产上下文（设备×工单×产品，半开解析、缺/冲突→null）、独立标准节拍（需批准来源、版本冲突裁决）、产量按 `countSlotId` 汇总（槽内矛盾→null、混单位拒绝、DRAFT 排除）、质量计数不补齐、周期候选**永不**转正式产量、`FactLedger` 修订链（expectedRevision 并发、幂等键唯一、职责分离、仅 `test:` 主体可写、追加式历史）；`verify:p010` 37→**49**；W3 不建表（迁移随 W5） |
| 2026-11-30 | P010 W2 整改（F01/F02）：休息改为绝对时间落位（夜班次日凌晨正确归属，班次外休息记 `invalidBreaks` + 诊断）、`plannedProduction()` 对重叠班次返回 `computable=false`/0ms/无 segments 并给 `SHIFT_OVERLAP` 诊断（12h 窗口不得产出 24h 分母）；新增 `PlannedProductionResult.computable`；`verify:p010` 34→**37** |
| 2026-11-30 | P010 W2：设备运营状态（`deriveOperatingState`，冲突走 W1 策略、缺口/陈旧/DRAFT→UNKNOWN、与工艺阶段源码级隔离）、停机候选与确认分离（`resolveDowntime`，无原因不自动故障、与 RUNNING 冲突留证）、班次/休息/计划停机（半开区间、跨午夜、时区偏移、计划生产时间扣除与零时间告警）；决定 W2 不建表（按消费路径推迟至 W5）；`verify:p010` 19→**34** |
| 2026-11-30 | P010 W1 二次整改（R04–R05）：`policyApplies()` 接入 `validateConflictPolicy` 完整校验 + 批准主体/时间 + scope 命中（非法或不完整策略不得裁决）；`businessKeyOf` 改为按 FactKind 的业务身份组合键（`FACT_BUSINESS_IDENTITY`/`businessIdentityOf`），身份不完整或不同业务对象 → `NOT_COMPARABLE`；`verify:p010` 17→**19** |
| 2026-11-30 | P010 W1 契约整改（R01–R03）：移除事实自带 priority，改为经批准版本化 `ConflictPolicy` 裁决（含 scope/policyRef/ranks 证据）；`factDigest` 改为真正的 SHA-256 `factContentDigest` 并冻结"单事实摘要 vs 指标输入集合摘要"边界与纳入/排除字段；冲突判定改四态分类（计数并存/状态冲突/配置按业务身份不可比较/DRAFT 不覆盖 CONFIRMED）；`verify:p010` 15→**17** |
| 2026-11-30 | P010 W0+W1：完成既有对象 → 目标对象 Gap Map（27 项，含 EXTEND/SPLIT/MISSING）、API/DB/权限/审计复用面与现场未决事实；实现业务事实 Envelope 契约（7 来源/4 状态/半开区间/修订取代/幂等唯一/冲突检测/权限作用域/稳定摘要）与 15 项纯 TS 负例；W2–W6 按 Proposal §10 待核查放行 |
| 2026-11-30 | P009 定点收口（F12）：影子任务持久化 eventIds 事实集合身份（迁移 011），在线提交与启动恢复统一按同一事件集合重取与校验（不靠缩短窗口/放宽 digest）；真实 PG 反例：同设备两批 A/B、C/D 后第二批置 RUNNING → 新实例启动恢复 SUCCEEDED 且摘要仅由本批事实决定；`verify:p009` 108→**110**；清理 Handoff 开头过时的 W3–W6 未实现说明 |
| 2026-11-30 | P009 定点收口（F10/F11/启动恢复）：输入摘要统一复用 Runner `evidenceDigest()`（含数值/枚举/缺口并按 eventId 去重）；服务钩子按设备过滤证据（消除跨设备混算）；`recoverOnStartup()` 接入真实启动流程（从事实账本重建并校验 digest/版本/检查点，失败隔离）；`verify:p009` 103→**108**；按新策略仅跑相关回归（P005.3/P005.1/P008） |
| 2026-11-30 | P009 收尾：新增 `ShadowQueue.diagnostics()`（每设备最后成功快照/深度/失败/背压/最后错误）并随业务端点 `meta.shadow` 返回（只读、不改 source）；`verify:p009` 101→**103**；验证策略调整（开发期不重复干净克隆、按改动范围选回归、干净克隆仅用于最终验收固定 SHA）写入 Handoff |
| 2026-11-30 | P009 切片 6（F07–F09 + 监控收口）：影子恢复从不可变事实源校验 inputDigest（RUNNING→重启→QUEUED→SUCCEEDED 闭环、recover 拒绝不匹配证据）；旧 Replay Manifest 无 request_digest 时必须重建签名否则 REPLAY_REQUEST_UNVERIFIABLE；影子入口接入服务启动（默认关闭+白名单+失败隔离）并做 HTTP Legacy→PROCESS_PRIMARY→LEGACY 读源演练；新增 6 个影子指标复用现有注册表；迁移 010 前向修复 PG 时间列溢出；`verify:p009` 91→**101** |
| 2026-11-30 | P009 切片 5（F05/F06 + 收尾）：Replay 完整请求签名（任一关键输入变化拒绝、历史不覆盖）；影子任务身份含输入摘要/快照/边界，迟到→修订、持久化队列+背压+重启/人工恢复；业务读源 HTTP 端点（单一权威）；迁移失败回滚与前向修复演练；修复 007 DDL 提取正则遗漏数字表名并前向修复既有库；`verify:p009` 81→**91**，全部历史套件/验收通过 |
| 2026-11-30 | P009 切片 4（收尾断言与指标）：影子诊断指标（lag/inputCount/dedupeCount/durationMs/unclosed/indeterminate）写入 run provenance；Replay manifest 幂等与 INPUT_DRIFT 不覆盖；新增只读 `authorityView()`；断言按 Proposal §10 分组下限补齐至 **81/81**（A11/B15/C13/D12/E10/F10）；采用 pipefail+全量日志+真实退出码的验证协议并记录 SHA/DB/耗时 |
| 2026-11-30 | P009 切片 3（W3 + W5 + 断言扩容）：`ShadowCoordinator`（默认关闭/白名单/幂等/有界重试/失败隔离）与 `IngestionService.onFactsCommitted` 钩子；`AuthorityService`（逐设备解析、批准校验、事务串行、只追加审计、回滚）；新旧对照三级可比性；`verify:p009` 20→**71**（真实 PG + 真实 IngestionService）；P008 106/106、P007 60/60 与全部旧套件/冻结基线不变 |
| 2026-11-30 | P009 切片 2（F01–F04 补强 + W4）：发布并发改为 PG 事务级 advisory lock / SQLite 设备锁（双连接并发仅一个成功）；P008 契约放宽 `watermark: number \| null`（null 时窗口不终结、状态 PROVISIONAL、finalizedThrough 不推进）；派生结果改追加式 revision（迁移 008 + 前向回填、latest 确定性）；拆分结果摘要与审计摘要（Shadow/Replay 同输入摘要一致）；新增跨版本 owner 调度与 Process Replay v2（同核、只读、漂移/版本拒绝）；`verify:p009` 20/20；P008 106/106、P007 60/60 不退化 |
| 2026-11-30 | P009 进行中（切片 1）：新增迁移 `007_process_kernel_persistence`（7 张 process_* 表，SQLite+PG 同源 DDL）与 `server/src/process/{types,store,runner}.ts`——不可变快照发布（事务内区间冲突 + 摘要校验）、`verifyIntegrity()` 重算校验、单一 Runner 调用 P008 `advanceProcess` 并落 run/derived/checkpoint（CAS）；真实 PG 端到端验证通过；W3–W6 未实现，P009 不可验收 |
| 2026-11-30 | P008 结案：架构侧独立复审通过，裁决 **P008 PASS、批准技术结案**（审查基线 `53024bd`）；F01–F08 全部整改并复审通过，`verify:p008` 106/106、`verify:p007` 60/60，历史回归与冻结基线未变；登记遗留项（运行时跨版本调度、数值/枚举生产采集适配归 P009）；P009 未启动 |
| 2026-11-30 | P008 F07 定点修正：删除 `confirmedAtOf()` 的错误改写（raw-observed 下曾把 confirmedAt 填成 rawObservedAt），改为 confirmedAt 始终取实际确认观测时刻、effectiveAt 由策略选择；新增 `state.lastLogicalEvents` 暴露三时间字段；F07-3 强化为三字段显式断言 + 分批一致；`verify:p008` 保持 **106/106**，P007 60/60，旧回归与 114 条差异/证据哈希不变 |
| 2026-11-30 | P008.R01 第二轮（F06–F08）：条件求值改为「本批前状态初始化 + 事件按 effectiveAt 逐步生效」（禁止未来状态污染）、`timestampPolicy` 真正决定执行时间（raw-observed/confirmation-time）、可信电平保留原始 eventId 并删除合成证据字符串（level/threshold/组合可追溯、无证据不造 ID）；`verify:p008` 96→**106** 全通过；P007 60/60，旧回归与 114 条差异/证据哈希不变 |
| 2026-11-30 | P008.R01 整改（F01–F05）：①打通数值/枚举观测执行链（LogicalEvent 类型化观测 + threshold/level 严格类型），②snapshot 基线与跨批状态进入条件层，③watermark 严格超过窗口截止才终结（与 evaluationAt 分离），④完成证据校验归属/生命周期/评价/缺口（缺口不产完成时长与计数候选），⑤修正 G2/E14/G7 弱断言并登记跨版本切换契约缺口；`verify:p008` 77→**96** 全通过，P007 60/60，旧回归与 114 条差异/证据哈希不变 |
| 2026-11-30 | P008 实施：新增候选通用工艺执行内核（`src/models/process/execution/`）——策略校验、逻辑信号确认（snapshot/去抖/质量/陈旧/缺口/去重）、M1 十算子三值解释器、激活驱动状态机（Phase/Action/Cycle/Anomaly/候选运行状态）、advance/finalize 组合入口；`verify:p008` **77/77**（含 5 个绝对禁止反例）；P007 增补 `onUnknown`/`qualityRequirement`/`clockDomain` 编译字段并保持 60/60；未接生产派生、未改 DB/Replay/Golden Case，114 条冻结差异与证据哈希不变；P009 未启动 |
| 2026-11-30 | P007 结案：架构侧独立复审通过，最终裁决 **P007 PASS、批准技术结案**（审查基线 `cedd5a7`）；F01–F08 全部整改并复审通过，`verify:p007` 60/60，旧回归与冻结差异基线保持不变；登记遗留项（配置正式发布需完整时间线 + 事务级冲突保护，属后续任务，不阻塞结案）；P008 未启动 |
| 2026-11-30 | P007.R01 三次补强（F08）：时间线区间合法性与冲突检测扩展到目标设备的**全部 ProfileVersion**（跨版本重叠 → `EFFECTIVE_INTERVAL_OVERLAP` + 两条 assignment ID，消息标注跨版本）；计划/摘要仍严格限定目标设备+目标版本，他设备时间线不参与；登记"仅验证入参时间线、正式发布需完整时间线+事务级冲突保护"的边界；`verify:p007` 57→**60** 全通过，旧回归与 114 条差异/证据哈希不变 |
| 2026-11-30 | P007.R01 二次补强（F05–F07）：绑定与时间线按（设备+Profile 版本）双匹配（旧版本绑定不进入 resolvedRoles、不误判冲突、不回退补缺）；`canonicalDigest` 只纳入计划相关输入（设备 B 的增删改不影响 A，A 的绑定/已用能力/生效区间变化仍改变摘要）；`metricReferences` 缺省可用但错误类型必须 `PROFILE_FIELD_INVALID`；`verify:p007` 49→**57** 全通过，旧回归与 114 条差异/证据哈希不变 |
| 2026-11-30 | P007.R01 定点整改（F01–F04）：①完整运行时结构校验（M2–M4 字段/元素类型 + 三类外部输入 + 异常转 issues）；②设备实例绑定隔离（`CompileOptions.equipmentId` 必填、跨设备错绑 `SIGNAL_POINT_NOT_OWNED`、同名角色不再误报冲突）；③严格类型与条件语义（edge→boolean、level.equals 同类型、threshold 需单位+标定、被引用 optional 角色必须绑定）；④定义数组按稳定 ID 规范化、嵌套集合排序、拓扑序稳定、摘要含设备身份；`verify:p007` 34→**49** 项全通过，旧回归与 114 条冻结差异不变 |
| 2026-11-30 | P007 实施：新增设备无关工艺配置契约与编译器（`src/models/process/`），17 个结构/引用/DAG/时间线/策略类错误码、确定性 SHA-256 摘要（注入式）、10 类条件判别联合；`verify:p007` 34/34；AC-05 第三类设备零专用代码；未接入生产派生，旧回归与 P005.3.1 冻结证据无变化 |
| 2026-11-30 | P006 最终状态收口：架构侧独立审查 **P006 PASS，批准技术结案**（审查基线 `4ffdd5b`）；Gate 4 冻结记录登记技术验收通过、项目负责人批准仍待签署；Handoff 统一 Gate 1–4 为完成并说明"架构设计与实施规划交付，非生产功能实现"；P007 尚未启动 |
| 2026-11-30 | P006 Gate 4 归档：实施架构原样入库（`0c75fa2`，逐字节一致）并出冻结记录（摘要 `23299a90…`、待架构侧最终验收）；Handoff 状态整理、残留 `TimeCategory`「11 档」更正为 10 档（保留 CORR-01）、阶段交付清单更新；Gate 1 四份摘要不变；未改代码/DB/Replay/Golden Case/依赖；P007 未启动 |
| 2026-11-30 | P006 Gate 3 决策收口：架构侧裁决 Point85=ADAPT / json-logic-js=REJECT / ERPNext=INTEGRATE，形成独立决策台账（含实现约束与许可边界）；CORR-01 经固定 SHA 复核把 `TimeCategory` 11→**10**（`TimeLoss`10/`OeeComponent`5/`OeeEventType`7 复核一致），仅更正事实、不改决策；未触碰 Gate 1 冻结文件、实验记录、代码与依赖 |
| 2026-11-30 | P006 Gate 3 受控验证：Point85 OEE-Domain v3.12.10（MIT，TimeCategory 10 档〔CORR-01：初记 11 档，固定 SHA 复核为 10〕/TimeLoss 10 类/Reason 层级/Nashorn 解析）、json-logic-js 2.0.5（MIT，隔离实验 E1–E8：确定性成立，UNKNOWN→falsy、无 held-for/within/sequence、弱类型）、ERPNext v16.61.0（GPL-3.0，Work Order/Job Card/Time Log/Downtime Entry/Quality Inspection 字段与 whitelist 接口）；未引入生产依赖、未作复用结论 |
| 2026-11-30 | P006 Gate 1 冻结 + Gate 2 差距核查：修订版四份契约入库（`cf8eb5c`，摘要校验一致）并出冻结记录（`4011b3c`）；Gate 2 逐项核查 17 行映射（11 一致 / 6 修正）与八域 51 对象（MISSING 15），登记 19 项缺失能力与迁移风险；未修改 derive.ts / 数据库 / Golden Case / 业务代码 |
| 2026-11-30 | P005.3.1 Gate 4（工作包 E/F/H + 收口）：时间精度与数据可信度模型（5 处误差源、T1/T2/T3 分级）、OEE 可计算性矩阵（17 项 A–F 级，OEE 三要素均不可计算）、产品方向输入（能力/不足/候选复用/候选只读 AI 能力）、工程债 DEBT-01（测试库锁原子性与覆盖范围）、阶段级验证记录；保留 Gate 2/3 的 14 FAIL / 1 BLOCKED / 114 条差异；未改 derive.ts / expected / 领域模型 / Proposal |
| 2026-11-30 | P005.3.1 Gate 3（工作包 C）：测试有效性审计 7 项发现；比对器定点补强 5 类（metricKey / 逐周期质量+分布 / 异常次数·时刻·严重度 / 阶段数量·起点·时长 / ruleVersion 缺失即差异）+ 测试库串行闸门（并发假失败已实测并负向验证）；补强后 Gate 2 重报 82→114 条差异，裁决分布不变 |
| 2026-11-29 | P005.3.1 Gate 2（工作包 D+G）：执行器 `server/src/verify/p005-3-1/run.ts` + `npm run verify:p005.3.1`，真实 IngestionService → PostgreSQL → derive.ts 逐字段比对 + 独立 Replay 可复现性；结果 PASS 5 / FAIL 14 / BLOCKED 1（82 条差异），5 类根因归因；未改预期、未改 derive.ts、未进 Gate 3/4 |
| 2026-11-29 | P005.3.1 Gate 1 复审修订（G1-F01…F05）：矩阵统计按真实 18 行重算为 7/2/9（新增 B15）；补齐 DI-01 复位边沿使输入成为合法电平流（B16，案例 v2，预期值未改）；抖动新增事件层/采集层分层与 `flickerLayer` 标注（B17）；术语改为"可观测动作区间终点"并加兼容映射；新增冻结记录与摘要局限说明（B18）；18/18 |
| 2026-11-29 | P005.3.1 Gate 1：建立独立工艺定义 `GP-BASE-1`（压力机 2 信号 / 对焊机 1 信号模型）、信号可观测性矩阵（22 项）、20 个冻结 Golden Case、22 项现场待确认清单；基线校验 14/14，全程未运行生产算法；Gate 2–4 待批准 |
| 2026-11-29 | P005.3 复审修正 F01–F03：故障注入改到真实计算器调用点（beforeCompute 紧邻 derive 调用，first-call 抛错、重跑恢复）、错误码统一为 REPLAY_SNAPSHOT_UNAVAILABLE、复现前置检查改为「版本 → 排序 → 快照 → 读事件 → 漂移 → 计算」并新增 drift.checked 状态；R16 拆为 calculator / ordering 两例并断言 0 次事件读取；26/26 |
| 2026-11-29 | P005.3 复审修收 R15–R16：失败 Replay 立即落库输入快照（迁移 006 + 三态判定，新增 REPLAY_SNAPSHOT_UNAVAILABLE）、引擎版本不一致拒绝复现（REPLAY_NOT_REPRODUCIBLE，记录原/当前版本且不执行计算）；R11/R13 证据补强；25/25 |

---

## 8. P002 提案评审（评审结论，已于本轮实施）

> 评审对象：`docs/proposals/P002.md`（原文件名为 `P003.md`，正文自述 `YUXIANG-P002`，已更名为 `P002.md` 以符合其 §12 的文档约定，并避免与 §11 的 P003 阶段冲突）。

### 8.1 与当前仓库的一致性

| 提案假设 | 实际情况 | 处理建议 |
| --- | --- | --- |
| §2 关键文件 `src/providers/MockEquipmentDataProvider.ts` | 已更名为 `src/providers/MockEquipmentProvider.ts` | 执行 P002 时以 `docs/handoffs/P000.md` §4 对照表为准 |
| §2 `src/models/types.ts` 内含 `EquipmentDataProvider` | 契约已抽出到 `src/providers/EquipmentDataProvider.ts` | 同上 |
| §2 「77 项自动化验收通过」 | 已在干净克隆独立复核，结论成立（`docs/handoffs/P001.md`） | 无须重新核对 |
| §7 数据库 PostgreSQL | 当前无任何持久化，事件全在内存（上限 24k） | P002 属新增，符合预期 |

### 8.2 路线 A/B 的前置证据（供 P002 §4 决策）

实测结论：**规则与派生层已具备后端复用条件**，无框架与 IO 依赖。

- `src/models/rules.ts`、`src/models/query.ts`：仅 import 类型，零运行时依赖。
- `src/models/derive.ts`：仅 import `./rules` 与 `../services/format`（纯格式化函数）。
- `src/models/*`、`src/services/format.ts` **无** `Date.now()` / `Math.random()` / `fetch` / `window` / `document` / `localStorage`；时间一律由 `now` 参数注入 → 同一事件序列可复算（满足 §10「重复计算得到相同结果」）。
- 未使用 React / DOM / ECharts，可直接被 Node 服务复用（无需重写规则实现）。

由此路线 A（Python 采集 + TS 业务服务复用现有规则）在不重写已验证代码这一点上**证据更强**；若选路线 B，必须同时给出“规则规格单一权威归属”方案与等价性测试，否则违反 §4「保持单一计算口径」。

### 8.3 已识别的契约缺口（**本轮已补齐**，逐项对应实现）

> 实施结果：下列 5 项均已在 P002 落地，见 `docs/architecture/event-contract.md` 与 `docs/handoffs/P002.md`。


1. ~~事件唯一标识不具备幂等语义~~ → **已解决**：新增稳定 `dedupeKey = equipmentId|pointId|observedAt|edge|level` + 数据库唯一约束（验证 I1）。
2. ~~缺少「数据缺口」一等对象~~ → **已解决**：新增 `DataGap` + `data_gap` 表（`comm-loss`/`ingest-failure`/`db-unavailable`），缺口内禁止派生周期（验证 C1/C2）。
3. ~~观测时间 vs 接收时间未分离~~ → **已解决**：`observedAt`（观测/轮询时刻）与 `receivedAt`（服务接收）分离存储（契约 §3.1）。
4. ~~周期 ID 跨重算不稳定~~ → **已解决**：`cycleKey = equipmentId|startedAt|ruleVersion` 作为持久化主键（验证 I3/I4）。
5. **测试设施单一** → **部分解决**：新增 25 项服务端契约/持久化断言（`npm run verify:p002`，自包含夹具，无新框架）；建议 P004 引入 vitest 以覆盖纯函数单测。

### 8.4 风险提示

- 提案 §9 要求「禁止虚构事件填补断线」——当前 Mock 与派生层已满足，但真实采集侧必须在 P003 用同一口径实现，否则前端质量标记会失真。
- 提案 §3「保护 P001 成果」——P002 应只新增 `services/`、`docs/architecture/` 等，不改动 `src/pages/**` 与 `src/models/**` 的既有行为；如需改，须以等价测试锁定后提交。
- 仓库当前为 **Public**，P002 将引入数据库 Schema 与后端架构文档，建议先完成 §5 的可见性决策再开工。
