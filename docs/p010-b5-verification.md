# P010 W5-B5 验证记录（只读设备运营视图服务 · RP-01 整改后）

- 执行时间：2026-12-08T05:27:50.148Z
- 命令：`npm run verify:p010.b5`
- 结果：**18/18 通过，0 失败**
- 范围：`server/src/business/operationsView.ts`（`BusinessOperationsViewService`：五类只读视图 + 聚合入口 `describeAll()`）、`server/src/business/factRepository.ts`（`loadWindow()`）
- 数据库：PG `forgepulse_test`（隔离 schema `b5_iso_387365`，结束销毁）+ 临时 SQLite；**未触碰生产库、未清空共享 public**
- 入口护栏：只读探测 current_database() → 严格 `forgepulse_test` → 才建 schema/迁移（探测 1、建 schema 1、迁移 2）

## RP-01 整改要点（本次新增 B5-15 ～ B5-18）

| 编号 | 整改 | 落地 | 对应验证 |
| --- | --- | --- | --- |
| F01 | `describeAll()` 由 5 次独立查询改为**单次事实读取 + 内存渲染** | 五类视图共用同一份 `WindowLoad`，统一走 `render*` 渲染函数；独立入口与聚合入口**同一条渲染路径** | B5-15（语句轨迹：整次聚合仅 1 条事实读取语句且为 `LEFT JOIN`；聚合结果与五类独立调用逐字段相等）、B5-17（真实 PG 并发修订） |
| F02 | `loadWindow()` 由"事实 + supersession 两次查询"改为**单条 `LEFT JOIN`** | `business_fact f LEFT JOIN business_fact_supersession s ON s.fact_id = f.fact_id`；`statementCount=1`、`readMechanism='SINGLE_JOIN_STATEMENT'`；新增链一致性检查（后继存在但前驱未被标记取代 → `FACT_SUPERSESSION_MISSING`，fail-closed） | B5-16（PostgreSQL：语句数=1、历史 revision 全保留、缺元数据 → `INTEGRITY_FAILED` 且零采纳） |
| F03 | 停机原因版本引用区分**历史显式引用**与**当前有效原因** | `DowntimeReasonTrace`（`CURRENT`/`SUPERSEDED_ONLY`/`AMBIGUOUS`/`NOT_FOUND`）+ `reasonIntegrity`；`current` 仅在唯一"已确认且未被取代"时给出；历史版本只进 `historical` | B5-18（五种语义 + 反例：新版本未确认时不得用历史版本；`reasonRef` 不被改写；`AMBIGUOUS` 不择一） |

**`readConsistency` 语义（更新后）**：`SINGLE_STATEMENT_SNAPSHOT` = **事实行与 supersession 元数据由同一条 SQL 读取**（PG READ COMMITTED 语句级快照 / SQLite 单语句读事务），与实际机制一致；每个视图 DTO 另带 `readStatementCount=1`，可用语句轨迹复核。

## 复用的冻结实现（未复制任何业务算法）

| 视图 | 复用函数（实际导出） |
| --- | --- |
| 运行状态 | `deriveOperatingState()`（W2） |
| 停机 | `deriveDowntimeCandidates()` + `resolveDowntime()`（W2） |
| 班次/计划 | `plannedProduction()` + `detectOccurrenceOverlaps()` + `detectPlannedStopOverlaps()`（W2） |
| 生产上下文 | `resolveProductionContext()` + `dropSuperseded()`（W3） |
| 标准节拍 | `resolveIdealCycle()` + `isIdealCycleAuthorized()`（W3） |
| 事实读取 | `BusinessFactRepository.loadWindow()`（B2；**单条** `LEFT JOIN` 同时取事实与 supersession） |

## 只读与一致性

| 项 | 结论 |
| --- | --- |
| 只读边界 | 全部视图在 `db.readOnly()` 内执行；不调用 submit/revise/审计写入；B5-10 用行数对比 + readOnly 写入拒绝 + 源码扫描三重验证 |
| 读取机制 | `loadWindow()` = **单条** `business_fact LEFT JOIN business_fact_supersession`（`statementCount=1`）：事实与 supersession 原子同语句读取 |
| 聚合一致性 | `describeAll()` 只读取一次，五类视图基于同一份 facts 渲染（B5-15 断言"1 条事实读取 + 聚合==独立"；B5-17 用真实 PG 并发修订验证不混链） |
| 原因版本 | 停机原因追踪区分历史显式引用（`historical`，含被取代版本）与当前有效原因（`current`，唯一未被取代者）；`SUPERSEDED_ONLY`/`AMBIGUOUS` 分别降级为 `INSUFFICIENT`/`CONFLICT`（B5-18） |
| 确定性 | 事实排序固定 `(effective_from, fact_id, revision)`；B5-8 验证两次调用与插入顺序无关 |
| 可追溯 | 每个视图输出 `factId / revision / status / contentDigest / supersededByRevision`；区间与节拍段均可回溯 |

| 组 | 编号 | 内容 | 结果 | 说明 |
| --- | --- | --- | --- | --- |
| A | B5-1 | 五类视图均可由真实业务事实构建（PG/SQLite） | PASS | PostgreSQL：五类视图均构建成功（状态/停机含原因引用/班次/上下文/节拍含批准证据） |
| B | B5-2 | 状态视图：跨窗口裁剪 + 冲突不静默取最后一条 | PASS | PostgreSQL：跨窗口裁剪正确；未裁决状态冲突 → CONFLICT/UNKNOWN 且运行时长 0，保留双方事实 |
| C | B5-3 | 停机视图：重叠冲突、原因缺失保持 UNKNOWN、修订链收敛 | PASS | PostgreSQL：重叠冲突未裁决、修订链收敛（r1 进 excluded）、缺原因保持 UNKNOWN、空白时间 NO_FACTS |
| D | B5-4 | 班次视图：跨午夜、休息扣除、重叠显式、模板缺 occurrence | PASS | PostgreSQL：跨午夜/休息扣除（12h-30min、2 段）、模板缺 occurrence 显式、重叠 → CONFLICT 且 0ms |
| E | B5-5 | 生产上下文：匹配、互斥冲突、缺上下文不填默认 | PASS | PostgreSQL：顺序上下文分 2 段、互斥上下文 CONFLICT 且不择一、缺上下文 NO_FACTS |
| E | B5-6 | 标准节拍：批准绑定、产品匹配、缺失/未批准明确状态 | PASS | PostgreSQL：已批准节拍可用；无批准/产品错配/缺节拍 → INSUFFICIENT 且不输出数值 |
| F | B5-7 | DRAFT / REJECTED / superseded 不被错误采用 | PASS | PostgreSQL：DRAFT/REJECTED/被取代事实全部排除并留痕，仅链尾参与 |
| F | B5-8 | 同输入确定性：两次调用与事实插入顺序无关 | PASS | PostgreSQL：两次调用与事实插入顺序均不改变区间/分段/引用排序 |
| F | B5-9 | 事实 ID / revision / contentDigest 可追溯 | PASS | PostgreSQL：视图引用含 factId/revision/SHA-256 摘要；区间与节拍段均可回溯；声明单语句快照 |
| G | B5-10 | 严格只读：全部视图在 readOnly 事务内且拒绝写入 | PASS | PostgreSQL：视图调用前后表行数不变；readOnly 内写入被数据库拒绝；源码无写入方法调用 |
| G | B5-11 | 多查询一致性：单语句快照，不混用不同 revision | PASS | PostgreSQL：单次调用内不混用不同 revision；PG 并发读+写仍保持单语句快照（每次只采纳一条链尾） |
| H | B5-12 | 无事实 / 冲突 / 缺输入等负例不伪造结果 | PASS | PostgreSQL：五视图空态均为 NO_FACTS 且不伪造运行时间/计划时间/节拍 |
| H | B5-13 | 与 W2/W3 冻结断言语义一致（状态/停机/班次/上下文/节拍） | PASS | PostgreSQL：状态分区连续无空洞、运行/计划时间与 W2 语义一致、节拍带 W3 批准绑定 |
| H | B5-14 | 与 legacy / P009 权威边界无冲突（不读不写 process_*，不升级 legacy） | PASS | 源码零 legacy/P009 引用；legacy production_context 不被当作正式业务事实（NO_FACTS）；不触碰 process_* |
| I | B5-15 | describeAll 单事实集合：五类视图共享同一快照（只读一次） | PASS | PostgreSQL：describeAll 仅 1 条 LEFT JOIN 事实读取；五类视图共享同一快照；聚合结果与五类独立调用逐字段相等 |
| J | B5-16 | loadWindow：事实 + supersession 原子读取，跨方言一致 | PASS | PostgreSQL：单条 LEFT JOIN 读取事实+supersession；历史 revision 全保留；缺 supersession → FACT_SUPERSESSION_MISSING 且 INTEGRITY_FAILED（零采纳） |
| K | B5-17 | 真实 PG 并发修订：单次 describeAll 不混合 revision | PASS | PG 并发 4 轮 × 4 并发读 = 16 次 describeAll：无混链、区间与采纳事实一致、更低 revision 全部进 excluded；观察旧链头 4 次 / 新版本 12 次，最终收敛 r5 |
| L | B5-18 | 停机原因版本：历史显式引用 vs 当前有效原因 | PASS | PostgreSQL：CURRENT/SUPERSEDED_ONLY（新版本未确认时不得用历史版本）/确认后回到 CURRENT/AMBIGUOUS/NOT_FOUND 五种语义均显式 |
