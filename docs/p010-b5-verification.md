# P010 W5-B5 验证记录（只读设备运营视图服务）

- 执行时间：2026-12-01T17:55:43.040Z
- 命令：`npm run verify:p010.b5`
- 结果：**14/14 通过，0 失败**
- 范围：`server/src/business/operationsView.ts`（`BusinessOperationsViewService`：状态/停机/班次/生产上下文/标准节拍 五类只读视图）
- 数据库：PG `forgepulse_test`（隔离 schema `b5_iso_9cc85b`，结束销毁）+ 临时 SQLite；**未触碰生产库、未清空共享 public**
- 入口护栏：只读探测 current_database() → 严格 `forgepulse_test` → 才建 schema/迁移（探测 1、建 schema 1、迁移 2）

## 复用的冻结实现（未复制任何业务算法）

| 视图 | 复用函数（实际导出） |
| --- | --- |
| 运行状态 | `deriveOperatingState()`（W2） |
| 停机 | `deriveDowntimeCandidates()` + `resolveDowntime()`（W2） |
| 班次/计划 | `plannedProduction()` + `detectOccurrenceOverlaps()` + `detectPlannedStopOverlaps()`（W2） |
| 生产上下文 | `resolveProductionContext()` + `dropSuperseded()`（W3） |
| 标准节拍 | `resolveIdealCycle()` + `isIdealCycleAuthorized()`（W3） |
| 事实读取 | `BusinessFactRepository.loadWindow()`（B2，单语句快照，新增只读方法） |

## 只读与一致性

| 项 | 结论 |
| --- | --- |
| 只读边界 | 全部视图在 `db.readOnly()` 内执行；不调用 submit/revise/审计写入；B5-10 用行数对比 + readOnly 写入拒绝 + 源码扫描三重验证 |
| 一致性 | `loadWindow()` 单条 SELECT（不分页）→ 单语句快照；B5-11 验证单次调用不会混用 r1/r2 |
| 确定性 | 事实排序固定 `(effective_from, fact_id, revision)`；B5-8 验证两次调用与插入顺序无关 |
| 可追溯 | 每个视图输出 `factId / revision / status / contentDigest / supersededByRevision`；区间与节拍段均可回溯 |

| 组 | 编号 | 内容 | 结果 | 说明 |
| --- | --- | --- | --- | --- |
| A | B5-1 | 五类视图均可由真实业务事实构建（PG/SQLite） | PASS | 双方言：五类视图均构建成功（状态/停机含原因引用/班次/上下文/节拍含批准证据） |
| B | B5-2 | 状态视图：跨窗口裁剪 + 冲突不静默取最后一条 | PASS | 双方言：跨窗口裁剪正确；未裁决状态冲突 → CONFLICT/UNKNOWN 且运行时长 0，保留双方事实 |
| C | B5-3 | 停机视图：重叠冲突、原因缺失保持 UNKNOWN、修订链收敛 | PASS | 双方言：重叠冲突未裁决、修订链收敛（r1 进 excluded）、缺原因保持 UNKNOWN、空白时间 NO_FACTS |
| D | B5-4 | 班次视图：跨午夜、休息扣除、重叠显式、模板缺 occurrence | PASS | 双方言：跨午夜/休息扣除（12h-30min、2 段）、模板缺 occurrence 显式、重叠 → CONFLICT 且 0ms |
| E | B5-5 | 生产上下文：匹配、互斥冲突、缺上下文不填默认 | PASS | 双方言：顺序上下文分 2 段、互斥上下文 CONFLICT 且不择一、缺上下文 NO_FACTS |
| E | B5-6 | 标准节拍：批准绑定、产品匹配、缺失/未批准明确状态 | PASS | 双方言：已批准节拍可用；无批准/产品错配/缺节拍 → INSUFFICIENT 且不输出数值 |
| F | B5-7 | DRAFT / REJECTED / superseded 不被错误采用 | PASS | 双方言：DRAFT/REJECTED/被取代事实全部排除并留痕，仅链尾参与 |
| F | B5-8 | 同输入确定性：两次调用与事实插入顺序无关 | PASS | 双方言：两次调用与事实插入顺序均不改变区间/分段/引用排序 |
| F | B5-9 | 事实 ID / revision / contentDigest 可追溯 | PASS | 双方言：视图引用含 factId/revision/SHA-256 摘要；区间与节拍段均可回溯；声明单语句快照 |
| G | B5-10 | 严格只读：全部视图在 readOnly 事务内且拒绝写入 | PASS | 双方言：视图调用前后表行数不变；readOnly 内写入被数据库拒绝；源码无写入方法调用 |
| G | B5-11 | 多查询一致性：单语句快照，不混用不同 revision | PASS | 双方言：单次调用内不混用不同 revision；PG 并发读+写仍保持单语句快照（每次只采纳一条链尾） |
| H | B5-12 | 无事实 / 冲突 / 缺输入等负例不伪造结果 | PASS | 双方言：五视图空态均为 NO_FACTS 且不伪造运行时间/计划时间/节拍 |
| H | B5-13 | 与 W2/W3 冻结断言语义一致（状态/停机/班次/上下文/节拍） | PASS | 双方言：状态分区连续无空洞、运行/计划时间与 W2 语义一致、节拍带 W3 批准绑定 |
| H | B5-14 | 与 legacy / P009 权威边界无冲突（不读不写 process_*，不升级 legacy） | PASS | 源码零 legacy/P009 引用；legacy production_context 不被当作正式业务事实（NO_FACTS）；不触碰 process_* |
