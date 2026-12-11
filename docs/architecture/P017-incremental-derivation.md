# P017 采集与增量派生架构（数据流 / 一致性边界）

- 状态：已实施（`verify:p017.incremental` 8/8、`verify:p017.perf` PASS、`verify:chain` 见 Handoff）
- 相关：`docs/handoffs/P015-derivation-p0.md`（P0：写放大与同设备事务锁）

## 1. 数据流

```text
Modbus 模拟器 / 现场设备
        ↓ 轮询（Collector 进程）
Collector：事件识别 + 有界持久化缓冲（单写者保护的队列文件）
        ↓ POST /api/v1/ingest（逐条 results：persisted / duplicate / rejected）
Ingest API ── 同一事务 ──► signal_event / system_event（原始事实，不可变）
                        ├─► ingest_batch（批次账本）
                        └─► derivation_task（待派生登记，主键 = 设备）
        ↓ 事务提交后立即返回逐条确认（不等派生）
Collector：只对 persisted / duplicate 的事件 ack 出队
        ↓
DerivationWorker（与 API 同进程，数据库驱动；可独立重启）
        ↓ 事务内：设备级 advisory lock → 读事实 → 计算 → 写派生 → 写检查点 → 写统计桶
cycle_record / process_phase / equipment_state / acquisition_health / data_gap / stat_bucket
        ↓
现有 OEE / 班次 / 日 / Copilot 只读能力（口径未改）
```

## 2. 一致性边界（谁保证什么）

| 边界 | 保证 | 失败时的行为 |
| --- | --- | --- |
| 事实 + 账本 + 派生任务 | **同一事务**；三者要么全部提交，要么全部回滚 | 503/500，事件不入库，Collector 保留整批重试 |
| 请求返回 | 返回逐条确认（`inserted/duplicates/results`），不含派生结果 | 派生失败不影响确认（也不伪装成功：`derived` 为空表示"已排队"） |
| 派生执行 | 同一设备串行（`pg_advisory_xact_lock(hashtext('derive:<设备>'))`），设备之间并行 | 锁随事务释放；异常回滚整轮派生 |
| 检查点 | 水位 + 上下文 + 派生结果 + 统计桶**同一事务**提交 | 不存在"水位前进但结果未提交" |
| 任务完成 | **条件删除**：只在 `generation` 未变时删除 | 期间有新事实登记（generation 自增）→ 任务保留，下一轮继续 |
| 单批上限 | 达到 `maxEventsPerRun` 必须保留任务并把游标推进到本轮最后一条 | 不依赖周期 refresh 补救；迟到回读同样受上限约束 |
| 迟到分页 | 迟到区间用完整 `(observed_at, event_id)` **游标分页**：`dirty_from_inclusive` 区分「含首条的登记下界」与「严格其后的续跑游标」 | 同毫秒事件数 > 单批上限时每轮严格前进；迟到区间读完后同一轮继续读水位之后的新事实 |
| 迟到事件 | 上下文内 → 增量修正；早于上下文 → 受控全量 | 全量任务持久化在 `derivation_task`，重启后继续 |
| 队列出队 | 只按服务端逐条确认出队 | 未确认事件保留重试 |
| 队列所有权 | `open(path,'wx')` **原子独占**（`O_CREAT|O_EXCL`）；**不接管任何已存在的锁** | 未获得 → exit 3，不写/覆盖/隔离/删除队列；PID 存活 → 冲突；PID 不可读 → 等待重读后拒绝；PID 已不存在（残留锁）→ 拒绝并交运维人工清理（`QUEUE_OWNER_STALE_LOCK`） |

## 3. 关键表

| 表 | 作用 | 生命周期 |
| --- | --- | --- |
| `signal_event` / `system_event` | 原始事实，唯一副本 | 不自动删除/归档（保留期待业务决策） |
| `ingest_batch` | 批次账本（投递/插入/重复/乱序计数） | 同上 |
| `derivation_task` | 待派生任务（`dirty_from_*`、`full_recompute`、`attempts`、`next_attempt_at_ms`、`last_error`） | 处理成功后删除；失败保留并退避重试 |
| `derivation_checkpoint` | 每设备水位（`observed_at + event_id`）、未闭合上下文事件、规则时间线指纹、累计版本 | 每次成功派生更新 |
| `stat_bucket` | 15 分钟基础统计（左闭右开） | 按需重算并更新 |

三种"推进"互不等价，不可混用：

1. **事实保留期**：原始事实存放多久（本次不设期限）。
2. **派生水位**：`derivation_checkpoint.covered_observed_at_ms + covered_event_id`，决定从哪继续算。
3. **统计桶窗口**：`bucket_start_ms`（15 分钟对齐），决定分析口径的聚合单位。

## 4. 增量派生为什么与全量等价

`deriveIncremental()` 不实现第二套算法，它只决定"给 `computeWithRuleTimeline()` 多长的事件前缀"：

- 上下文起点 = min(未闭合周期起点, 未闭合阶段起点, 最后事件时间) − 迟到宽限（2 分钟）；
- 并额外补入"各点位在上下文起点之前的最后一次事件"（决定初始电平/质量），
  因此派生时的初始状态与全历史一致；
- 结果只含上下文区间内的周期/阶段（历史已持久化且不可变），所以写入量与历史规模无关。

逐字段证明见 `npm run verify:p017.incremental` E1：真实 87k 事件按 2,000 条分批，最终 18,946 周期 / 75,777 阶段 / 设备状态与一次性全量重算**完全一致**。

### 4.1 并发与批次的三个不变量

1. **任务代际**：`derivation_task.generation` 每次登记自增；Worker 只删除自己读到的那一代。
2. **完整排序键**：水位、迟到判定、任务合并统一用 `(observed_at, event_id)`；同毫秒下更小的 `event_id`
   才算"更早的事实"（`isAfterWatermark()`）。
3. **可续跑**：达到单次读取上限时保留任务并推进 `dirty_from`；历史修正超出单次桶上限（192 桶 = 2 天）时，
   把待办起点写入 `derivation_checkpoint.bucket_backlog_from_ms`，由执行器按窗口继续推进，不静默留下过期统计。

### 4.2 迟到分页与「迟到 + 新增」混合

- 迟到游标：`derivation_task.dirty_from_*` + `dirty_from_inclusive`
  （`TRUE` = 新登记下界含首条；`FALSE` = 续跑游标严格其后）。
- 一轮读取顺序：先读迟到区间 `[游标, 水位]`（按完整排序键分页），**读完后同一轮**继续读水位之后的新事实；
  任一段达到上限 → 保留任务续跑。
- 历史修正可能改变周期/阶段边界 → 增量写入后对 `[contextFrom, ∞)` 窗口执行受控清理
  （`reconcileDerivedRows`：删除本次重算不再产生的旧键），保证不留下与全量重放不一致的残留行。

## 5. 规则版本与受控全量

- 检查点保存规则时间线指纹（`from:to:ruleVersionId` 排序拼接）；指纹变化 → 受控全量重算；
- 首次建立检查点必须显式执行 `npm run derive:init -- --all`（**不在 API 启动时自动触发**）；
- 跨版本周期仍按"起点所在版本"归属（`computeWithRuleTimeline` 未改动）。

## 6. 统计桶口径（不与 OEE 抢定义）

- 桶内只有**可合并基础量**：`running_ms` / `stopped_ms` / `unknown_ms`、`completed_cycles`、`production_count`、`production_good_count`、`integrity`。
- 运行时长优先取与 OEE 同源的 `equipment_operating_state`（RUNNING/STOPPED）；没有运行状态事实时退回
  "周期覆盖 = 运行、空闲阶段 = 停机、其余 = 未知、数据缺口 = 未知"，三量互斥且不超过该桶已过去的时间。
- 周期**不切割**：完成周期按"结束时间"归属桶；时长按重叠分摊。
- 产量/质量**只认已确认且未被取代的 `business_fact`**；没有事实时保持 `NULL`（未知），
  绝不假设"产量 = 周期数"或"质量 = 全部合格"。
- 班次/日 OEE 仍由既有 OEE 引擎用基础量聚合，不使用"各桶百分比平均"。

## 7. 指标（`/api/v1/metrics/runtime`）

`forgepulse_derivation_backlog`（到期任务数）、`_ticks_total`、`_tasks_done_total`、`_tasks_failed_total`、
`_duration_ms`、`_load_ms`、`_compute_ms`、`_write_ms`、`_bucket_ms`、`_events_scanned`、`_context_events`、
`_full_runs_total`、`_full_fallbacks_total`、`_buckets_computed`、`forgepulse_stat_bucket_writes_total`、
`forgepulse_derivation_cycle_writes` / `_cycle_unchanged`（写放大）、`forgepulse_ingest_ack_latency_ms`。

## 8. 失败与恢复语义

| 场景 | 已提交事实 | 派生 | 恢复方式 |
| --- | --- | --- | --- |
| API 在事务后立即崩溃 | 保留 | 任务仍在表内 | 重启后 worker 继续 |
| 派生计算抛错 | 保留 | 任务保留 + `attempts`/`last_error`，指数退避（≤30s） | 自动重试；仍失败则 `needsHuman` 指标/日志 |
| 检查点缺失（新设备/误删） | 保留 | 不自动全量 | `npm run derive:init -- --equipment <id>` |
| 迟到事件早于上下文 | 保留 | 受控全量任务 | 自动（一次全量），并记录 `derivation.full_fallback` |
| Collector 无法投递 | 事实未产生 | 不适用 | 队列保留重试（`QUEUE_FLUSH_FAILED`） |
| 队列文件被第二个进程持有 | 不适用 | 不适用 | 只读保护 + `QUEUE_OWNER_CONFLICT`（`needsHuman`） |
