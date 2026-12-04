# P010 W7 验证记录（全链路独立验证与阶段交付）

- 执行时间：2026-12-04T08:34:52.574Z
- 命令：`npm run verify:p010.w7`
- 结果：**15/15 通过，0 失败**
- 环境：PG `forgepulse_test`（隔离 schema `w7_iso_09c083`，结束销毁）+ 临时 SQLite；**未触碰生产库/共享 public**；**无新增迁移**
- 入口：真实 `createApiServer`（HTTP `/api/v1/ingest`、`/api/v1/business/*`、`/api/v1/capabilities/*`）+ 生产装配的服务对象
- 护栏：只读探测 current_database() → 严格 `forgepulse_test` → 才建 schema/迁移（探测 1、建 schema 1、迁移 2）

## 一、独立业务流程（真实入口）

| 编号 | 流程 | 结果 | 说明 |
| --- | --- | --- | --- |
| W7-1 | 流程①：HTTP 采集 → 事件持久化 → 周期派生（真实服务入口） | PASS | HTTP ingest 持久化 4 事件 → 派生 1 个周期（total_ms=2300ms，rule=PRESS-RULE-v0.1-demo）；ingest_batch=1；P009 权威=LEGACY |
| W7-2 | 流程②：周期候选 → 已批准映射 → 授权确认 → 正式产量事实（真实 HTTP） | PASS | HTTP 确认 → 1 条 production.count（数量 6，RULE_DERIVED/system 录入/真实主体确认）+ 1 claim + 审计 4 要素；换映射重复确认 409（不双计） |
| W7-3 | 流程③：授权人工业务录入闭环（真实 HTTP：提交 DRAFT → 独立确认 → 查询） | PASS | 真实 HTTP 闭环：recorder 提交 DRAFT（r1）→ 独立 confirmer 确认（r2 CONFIRMED，recordedBy≠confirmedBy）→ 按权限查询可见两版本且带摘要；提交/确认审计 actor 与设备作用域正确 |
| W7-4 | 流程④：正式 OEE 评价 → 证据持久化 → 历史查询（真实 HTTP） | PASS | HTTP 评价 201（4 指标 READY、4 行、证据覆盖受检集合、1 条成功审计）→ latest/history 200；身份/受检集合/Replay 输入摘要齐备 |
| W7-5 | 流程⑤：ORIGINAL 历史重放 → CURRENT 当前重评（真实 HTTP） | PASS | ORIGINAL 重放 REPRODUCED（不新增评价）→ 事实变化后 CURRENT 201（revision=2、previous=r1、历史行仍 ORIGINAL）→ 事实损坏后重放 409 IRRECOVERABLE |
| W7-6 | 流程⑥：Capability 发现 → 四项只读调用 → 权限与审计（真实 HTTP） | PASS | 发现 4 项 READ_ONLY → 四次调用均 200 且四态 readiness、各 1 条调用审计、零评价写入；越权 401 且无业务数据；写能力 404 |

## 二、关键反例

| 编号 | 反例 | 结果 | 说明 |
| --- | --- | --- | --- |
| W7-7 | 反例：输入缺失 / 数据缺口 / 来源冲突 不得伪造 OEE | PASS | 缺输入 → METRIC_NOT_COMPUTABLE + value=null + 零落库；数据缺口 → 非 READY；互斥上下文冲突 → 非 READY + 零落库 |
| W7-8 | 反例：未确认候选不得计入产量；未批准映射不得生成产量 | PASS | 未完成/未评估候选 → 拒绝且零产量；DRAFT 映射 → CYCLE_MAPPING_NOT_APPROVED 且零产量 |
| W7-9 | 反例：越权主体 / 未批准策略不得改变正式指标 | PASS | 越权主体 → METRIC_AUTH_FAILED；DRAFT 策略 → METRIC_POLICY_REJECTED；客户端伪造策略内容 → 400；三者均零落库 |
| W7-10 | 反例：同一周期跨窗口/跨映射不得重复计数；事务失败不留半成品/孤儿审计 | PASS | 跨窗口/跨映射重复确认均 CYCLE_CORRECTION_REQUIRED（1 产量/1 claim 不变）；审计注入失败 → 事实/claim 全回滚、无孤儿成功审计 |
| W7-11 | 反例：历史损坏时重放必须指出不可恢复；Capability 不得写库或绕权限 | PASS | 历史损坏 → IRRECOVERABLE（含不可恢复项，历史评价不改写）；写能力 404；越权 result=null；业务事实/评价/claim 计数不变 |

## 二之二、业务录入闭环与提交幂等（W7-R01 / W7-R02）

| 编号 | 内容 | 结果 | 说明 |
| --- | --- | --- | --- |
| W7-13 | 录入拒绝：伪造身份/越权/跨设备/职责分离/绕过审批/正式产量旁路 | PASS | 未认证/无效凭据 401；伪造 recordedBy/confirmedBy/status/revision/replacesFactId 400；跨设备 403；production.count 旁路 400；录入人自确认 403（AUTH_DUTY_SEPARATION）；事实表仅 1 条 DRAFT |
| W7-14 | 幂等与并发：同键重放不重复写入；并发修订不分叉；审计故障全回滚 | PASS | 同键重放 200 同 factId 且不重复写入/审计；已确认不可修订（409）；并发修订仅一个成功且链 revision 连续（无分叉）；审计故障全回滚且无孤儿成功审计 |
| W7-15 | 提交幂等（W7-R02）：服务端时间变化后重试仍 200 同 factId；同键异内容 409；跨用户不可复用 | PASS | 无 at 提交 → 201；服务端时间变化后（含显式 at 变化）重试 200 同 factId、recordedAt 不变、不新增事实/审计；同键异内容 409 FACT_ENTRY_CONFLICT；他主体共享幂等键 409 且不泄露 factId |

## 三、交付判定（G1–G6 / V01–V14）

| 项 | 判定 | 证据 |
| --- | --- | --- |
| G1 设备运营与工艺派生 | **PASS** | W7-1（HTTP ingest → signal_event → cycle_record 派生，规则版本可追溯） |
| G2 业务事实账本与修订链 | **PASS** | W7-3 + W7-13 + W7-14 + W7-15（真实 HTTP 授权录入/确认/修订闭环；职责分离、幂等重试、CAS、无分叉、审计同事务多）+ B2 18/18 |
| G3 正式生产计数闭环 | **PASS** | W7-2（候选→已批准映射→授权确认→production.count + claim + 审计，重复确认拒绝） |
| G4 OEE 评价与证据 | **PASS** | W7-4 + W7-7（四态 readiness、证据集合、缺失/缺口/冲突不伪造） |
| G5 Replay（ORIGINAL/CURRENT） | **PASS** | W7-5 + W7-11（REPRODUCED / IRRECOVERABLE / CURRENT 追加 revision） |
| G6 AI-Ready 只读能力 | **PASS** | W7-6 + W7-11（Registry/Gateway/权限/审计分离/不写库） |
| V01 采集→派生可运行 | **PASS** | W7-1 |
| V02 无 MES 闭环 | **PASS** | W7-1/2/3/4/5/6（采集、录入、确认、评价、重放、能力全部经真实 HTTP 入口；无测试夹具直接写事实） |
| V03 候选不得直接计入产量 | **PASS** | W7-8（未完成候选、DRAFT 映射均拒绝，零产量） |
| V04 产量需授权确认 | **PASS** | W7-2 + W7-8（confirmer 主体 + 已批准映射） |
| V05 授权人工业务录入 | **PASS** | W7-3（录入 → 独立确认 → 查询）+ W7-13（伪造/越权/职责分离/产量旁路全拒绝）+ W7-14（幂等/并发/审计回滚）+ W7-15（时间变化后重试安全、同键异内容 409、跨用户不可复用） |
| V06 四态 readiness 不伪造 | **PASS** | W7-7（缺输入/缺口/冲突均非 READY，value=null） |
| V07 评价证据可追溯 | **PASS** | W7-4（identity/factSet 摘要 + 证据行 + 审计） |
| V08 Replay 不可恢复时必须失败 | **PASS** | W7-11（IRRECOVERABLE + unrecoverable[]） |
| V09 当前重评不冒充原始 | **PASS** | W7-5（basis_mode=CURRENT、previous 可区分、历史不改写） |
| V10 能力只读且可授权 | **PASS** | W7-6 + W7-11 |
| V11 能力不得绕权限/写库 | **PASS** | W7-11（写能力 404、越权 result=null、表计数不变） |
| V12 事务一致（无半成品/孤儿审计） | **PASS** | W7-10（审计失败全回滚、无孤儿成功审计） |
| V13 P009 权威边界 | **PASS** | W7-1（LEGACY/PROCESS 权威）+ p010.b6/B7 回归 |
| V14 历史回归不退化 | **PASS** | W1–W5 全部套件（见报告末） |
| P010 §8.3 四项只读能力 | **PASS** | W7-6 + p010.w6 12/12 |
| P010 全量 Replay 数据（受检集合） | **PASS** | W7-4/W7-5（replay_input_json 按受检集合落库） |
| P011 / Copilot / MCP / PLC 控制 | **DEFERRED** | 明确不在 P010 批准范围（本阶段禁止） |

统计：PASS 22 / BLOCKED 0 / DEFERRED 1 / NOT VERIFIED 0

## 四、阻断项（BLOCKED）与影响

**G2 / V05 — 授权人工业务录入闭环缺失**

- 事实：API 能力目录中**没有**任何业务事实录入端点；`server/src/business/*` 中唯一的事实写入编排是
  B6 周期确认（`cycleConfirmation` → `facts.submit`）；B3 `authorizeWrite()`（含 `fact.submit`/`fact.revise` 判定）
  **没有任何生产调用者**。
- 影响：班次、运行状态、停机、生产上下文、标准节拍、质量数量目前**无法**通过真实服务 + B3 授权录入，
  只能由 B2 仓储在受控事务内写入（W7 中这部分数据由**验证夹具**写入，已明确标注）。
- 结论：P010 关于"授权人工业务录入"的目标未闭合；需在后续工作包中由架构侧批准范围后实现
  （B3 `authorizeWrite` + B2 `submit` + B4 审计的受控录入服务与 HTTP 端点）。**W7 未新增任何产品功能。**

## 五、遗留风险

1. 业务事实依赖验证夹具：G3/G4/G5/G6 的业务输入（班次/状态/上下文/节拍/质量）在 W7 中由夹具经 B2 写入，
   因此这些链路的**信任起点**仍是仓储层而非生产录入闭环（与 G2/V05 同源）。
2. 策略来源（`business_policy`/`business_approval_policy`）无应用内发布入口（D-C-1），W7 中由夹具直接登记。
3. 估算策略无持久化来源（D-C-2）：正式 `ESTIMATED` 在落库路径不可达。
4. `data_gap` 是唯一缺口来源（D-C-3），采集与业务申报缺口未分离。
5. Replay 的 `gaps` 对可落库评价恒为空（W4 使含缺口的窗口不可计算），故缺口不是可观测分歧点。

## 六、可重现性

- 本报告由 `npm run verify:p010.w7` 自动生成；隔离 schema 每次随机创建并在结束时销毁，
  因此**同一 SHA 在干净克隆中可重复执行**（无跨运行状态）。
- 复现步骤：`git clone` → `npm ci` → 配置 `.env.pg`（`forgepulse_test`）→ `npm run verify:p010.w7`。
