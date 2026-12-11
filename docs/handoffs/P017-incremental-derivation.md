# P017 Handoff — 采集与增量派生架构整改

- 基线：`bb5c383`（执行前核实 HEAD = P0 写放大/同设备锁整改）
- 范围：原始事实接收与派生解耦、每设备增量检查点、15 分钟统计桶、积压恢复、性能与回归
- 未改：OEE 业务公式、Replay/正式产量口径、IAM/Copilot、前端 Dashboard、现场 PLC 驱动、连接池/队列容量

## 1. 根因（与任务书一致，已量化）

| 现象 | 证据 |
| --- | --- |
| 每批重算全历史 | `recompute()` 每批 `loadEvents({equipmentId})`（单设备 8.4 万事件）+ 全量 upsert（18,380 周期 / 73,513 阶段） |
| ingest 耗时 | 整改前 85–103 秒/批（200 条）；整改后 **18–31ms**（同规模） |
| 队列 | 5000/5000 满，`drop-oldest` 丢弃峰值 **1,519**（初始 59 → 568 → 1,519） |
| API | `DB_UNAVAILABLE` 23 次、`/health` 500；数据库 CPU 5%、内存 52% → 非资源不足 |
| 锁 | `cycle_record` 上 `ExclusiveLock` 排队 3 个等待者、最长 130 秒 |

## 2. 源码变更

| 文件 | 变更 |
| --- | --- |
| `server/src/derivation/incremental.ts`（新） | 增量派生唯一入口：上下文起点 = min(未闭合周期/阶段起点, 最后事件) − 迟到宽限；补入各点位最后一次事件保证初始电平正确；迟到早于上下文 → 明确返回受控全量 |
| `server/src/derivation/store.ts`（新） | `derivation_task` / `derivation_checkpoint` 读写；事实事务内 `enqueueTask`（同设备合并为更早下界）；检查点与派生结果同事务 |
| `server/src/derivation/worker.ts`（新） | 数据库驱动执行器：`claimDueTasks` → 设备级 advisory lock → 读事实 → 计算 → 只写变化行 → 写检查点/桶；指数退避重试；空闲设备按 `staleSignalMs/3` 刷新（通信阈值不依赖桶关闭）；迟到事实显式读取 + 全量降级；分段耗时/积压/上下文/写放大指标 |
| `server/src/derivation/buckets.ts`（新） | 15 分钟左闭右开基础统计桶；周期不切割、时长按重叠分摊；运行优先取 `equipment_operating_state`，退回"周期覆盖=运行/空闲阶段=停机/其余=未知/缺口=未知"且三量互斥不超过已过去时间；产量只认已确认 `business_fact`（无事实 → NULL） |
| `server/src/derivation/cli.ts`（新） | `npm run derive:init -- --all\|--equipment` 受控建立检查点（**API 启动不自动全量**） |
| `server/src/derivation/bucketsCli.ts`（新） | `npm run derive:buckets -- --from --to` 显式补算历史桶（执行器单次最多 192 桶 = 2 天） |
| `server/src/ingest/service.ts` | 事实 + 账本 + 派生任务**同一事务**；默认不在请求路径派生（`derived` 为空 = 已排队），`recompute:true` 保留同步路径供验证/受控重算 |
| `server/src/api/index.ts` | 派生执行器随 API 生命周期启动/停止（停机先等当前轮结束再关连接池）；`FP_DERIVATION_WORKER=0` 可禁用、`FP_DERIVATION_INTERVAL_MS`/`FP_DERIVATION_BATCH` 可调 |
| `server/src/db/repository.ts` | `loadEventsAfter`（水位之后读取）、`upsertGaps`（增量不删历史缺口）、`existingCycles/existingPhases` 改为**只读本次要写的主键**、`ON CONFLICT … WHERE IS DISTINCT FROM` 双保险、`insertMany` 导出、`database` 暴露同事务执行器 |
| `server/src/modbus/collector/queue.ts` | **单写者保护**：`<queue>.owner` pid 锁，第二进程只读 + `QUEUE_OWNER_CONFLICT`（不再用自己的快照覆盖未投递事件）；`collector.stop()` 释放所有权 |
| `server/db/schema.postgres.sql` + 迁移 `023_derivation_pipeline` | 新增 `derivation_task` / `derivation_checkpoint` / `stat_bucket` + `idx_cycle_record_equipment_end`、`idx_business_fact_equipment_effective`；DDL 与 schema 文件同源（`schemaDdlFor`） |
| `server/src/observability/errors.ts` / `metrics.ts` | 新错误码 `QUEUE_OWNER_CONFLICT` / `QUEUE_OWNER_LOCK_FAILED`；派生与桶指标登记 |

## 3. 正确性证据（隔离副本，源库只读）

`npm run verify:p017.incremental` — **8/8 PASS**

| 用例 | 结果 |
| --- | --- |
| E1 增量 == 全量 | 真实 **87,220 事件**按 2,000 条分 44 批：18,946 周期 / 75,777 阶段 / 设备状态逐字段一致 |
| E2 重复事件 | 重复投递 2,000 条：周期/阶段行数与内容完全不变 |
| E3 相同时间戳 | 同毫秒 3 事件乱序投递：水位按 `event_id` 稳定推进到最大 |
| E4 迟到事件 | 上下文内可修正；早于上下文 → 明确要求受控全量 |
| E5 崩溃恢复 | 事实+任务同事务提交后进程退出：任务仍在、重启执行器建立检查点并清空任务 |
| E7 迟到降级 | 远古迟到事件：第一轮留下降级任务（`full_recompute=true`），第二轮执行后任务清空、水位与周期数更新 |
| E6 15 分钟桶 | 3 个连续 15min 桶、左闭右开；完成周期合计与库内一致（248/248）；无产量事实时产量为 NULL |
| C1 | 副本库删除、源库未被写入 |

`npm run verify:p0.derivation` — **6/6 PASS**（P0 回归：写放大 6/6，重复批写 0 行/跳过 18,698）

`npm run verify:p015.migrations` — **14/14 PASS**（新表进入发布 schema 后迁移链仍全绿）

`npm run verify:chain` — **7/7 PASS**（派生语义无回归：通信健康 ≠ 信号新鲜度、断线、缺口等）

## 4. 性能对照（`npm run verify:p017.perf`，隔离库；历史规模 1 万 / 10 万 / 100 万）

同一新增批次（200 条）：

| 历史规模 | 全量重算（对照） | ingest | 增量派生 | 合计 | 扫描事件行 | 锁等待 |
| --- | --- | --- | --- | --- | --- | --- |
| 1 万 | 151ms | 437ms | 92ms | 529ms | 498 | 0 |
| 10 万 | 945ms | 352ms | 89ms | 441ms | 400 | 0 |
| 100 万 | 8,295ms | 343ms | 161ms | 504ms | 400 | 0 |

规模增长 **100×**，正常新增处理耗时增长 **1.12×** → 成本不再随历史线性增长（`PASS`）。
派生分段（100 万规模）：load 8ms / compute 3ms / write 54ms / bucket 70ms。

## 5. 四设备持续采集（真实历史规模，84k/设备）

- 起点：`press01..welder01` 各 73,682–73,684 事件；检查点由 `derive:init --all` 受控建立（4 台 × 约 4 秒）。
- 运行记录（每 30s 采样，跨 5 个 15 分钟窗口，含一次 API 重启）：

| 时间 | 队列 | 健康 | 检查点版本累计 | 事件总数 | 桶数 | 新溢出 | ingest |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 01:07 | 0 | 200 | 80 | 257,964 | 116 | 0 | 27ms |
| 01:18 | 0 | 200 | 1,534 | 259,506 | 120 | 0 | 29ms |
| 01:40（重启后） | 0 | 200 | 4,166 | 266,503 | 124 | 0 | 25ms |
| 01:52 | 0 | 200 | 5,753 | 268,225 | 128 | 0 | 25ms |

- 队列水位 **0–3 条**（不再增长）；`QUEUE_OVERFLOW` 计数冻结在事故期 2,087（无新增）。
- `/health` 全程 200；`derivation_task` 常驻 0–4（无堆积、无失败）；`derivation.task_failed` 0 次。
- 桶内容校核：01:30 桶 `running+stopped+unknown = 900,000ms`（满窗）；01:45 桶按已过去时间截断。

## 6. 积压恢复（要求 D）

1. **先备份**：队列证据 `.data/collector-queue-evidence-1908.json`（5,000 条）保留；恢复前 `pg_dump` 备份 `forgepulse_dev` 至 `/tmp/dev-before-recovery.dump`（13MB）。
2. **隔离演练**：`npm run verify:p017.backlog` 在副本库重放证据队列 → 逐批确认 5000/5000，其中已存在 200 条按 duplicate 确认，4,800 条为新事实；周期/阶段未被重复创建（`D3` PASS）。
3. **受控恢复**：经真实 API（Bearer + 逐条 results）分 10 批 × 500 条重放，**9 秒完成**，`inserted=4,800 / duplicate=200 / 未确认 0`；`signal_event` 由 259,433 → 264,233。
4. **派生收敛**：迟到事实触发受控全量；随后以 `derive:init --all` 校核 4 台设备派生与全量重算一致（18,868 周期/设备）。
5. **已丢失事件如实登记**：`drop-oldest` 峰值 **1,519** 条保留为数据完整性缺口，不伪造补齐；恢复的 4,800 条是**证据文件中的真实事件**（原始 observed_at 保留），属延迟投递而非新采集。

### 6.1 事故中发现的独立缺陷（已加保护，根因待专项）

停机/重启窗口内，`.data/collector-local-queue.json` 曾从 5,000 条变为空，而服务端仅确认了其中约 200 条（其余 4,800 条从未入库）。逐条确认逻辑本身正确（只 ack `persisted`/`duplicate`），最可能的原因是**两个 collector 进程共享同一队列文件**，后启动者用自己的内存快照覆盖了文件。

- 已加保护：队列文件单写者 pid 锁（`<queue>.owner`），第二进程进入只读并报 `QUEUE_OWNER_CONFLICT`（`needsHuman`），绝不覆盖；
- 未完成：该现象的**完整复现与根因确认**（需要构造双进程场景）；已登记为已知风险，建议专项排查 `collector` 重启时序与队列所有权。

## 7. 已知缺口与未解决风险

| 项 | 说明 |
| --- | --- |
| 已丢弃事件 | `drop-oldest` 峰值 1,519 条不可恢复（无副本），作为数据完整性缺口保留 |
| 队列文件覆盖 | 见 §6.1：已加单写者保护，根因待专项 |
| 桶运行时长口径 | 优先 `equipment_operating_state`；当前库内该表为空，退回"周期覆盖=运行"口径。与 OEE 引擎的 run time 来源可能不同，**需要在业务确认前视为基础量，不作为 OEE 口径** |
| 自然日/班次边界 | 桶按 15 分钟（UTC 对齐，+08:00 亦对齐）切分；班次/日聚合仍走既有 OEE 引擎，未在桶层重定义 |
| 历史桶回填 | 执行器单次最多重算 192 桶（2 天）；更早区间用 `npm run derive:buckets` 显式补算 |
| 记录保留期 | 未设自动删除/归档（按任务书要求留作业务决策） |
| 现场 PLC | 仍未联调（端点仅为声明值），属现场验收范围 |

## 8. 运维命令

```bash
npm run derive:init -- --all                                  # 受控建立/重建检查点（一次性全量）
npm run derive:init -- --equipment press01                     # 单设备
npm run derive:buckets -- --equipment press01 --from <ms> --to <ms>   # 历史桶补算
FP_DERIVATION_WORKER=0 npm run start                           # 只收事实不派生（排障用）
npm run verify:p017.incremental && npm run verify:p017.perf && npm run verify:p017.backlog
```

观测：`GET /api/v1/metrics/runtime`（`forgepulse_derivation_*`、`forgepulse_stat_bucket_writes_total`），
`derivation_checkpoint.version`（每设备推进次数），`derivation_task`（积压/失败/退避）。


## 9. 质量闭环（第二次整改：并发 / 水位 / 队列所有权）

审查发现的三类一致性缺陷已修复，全部补充了反例验证（复用既有脚本，不新增编号体系）。

### 9.1 派生任务并发一致性

| 缺陷 | 修复 | 反例验证 |
| --- | --- | --- |
| Worker 读完任务/事实后按设备删除任务，可能删掉期间新登记的任务 | `derivation_task.generation` 每次登记自增；完成时 `deleteTaskIfUnchanged(generation)` | `verify:p017.incremental` **E8**：读到 gen=0 → 期间登记 gen=1 → 条件删除被拒（任务保留）→ 下一轮两条新事实都进入派生 |
| 达到单次读取上限后任务被删除（剩余事实靠周期 refresh 偶然补救） | 达到上限返回 `more-pending`，`keepTaskForContinuation()` 保留任务、立即再次到期，并把 `dirty_from` 推进到本轮最后一条 | **E9**：上限 4 → 第一轮后任务保留，续跑 3 轮水位推进到目标值 |
| 迟到回读区间读取无上限 | `loadEventsRange(from,to,limit)`，迟到回读同样受 `maxEventsPerRun` 约束 | E9（迟到路径同源） |
| refresh 任务与真实任务合并会篡改 `dirty_from` 语义 | 设备已有待处理任务时不再登记 refresh | E9 由「续跑」而非「refresh」推进 |

### 9.2 水位与历史修正

| 缺陷 | 修复 | 反例验证 |
| --- | --- | --- |
| 迟到判定只比较时间戳 | 统一 `isAfterWatermark(observed_at, event_id)`；Worker 的 `behindWatermark` 用完整键比较 | **E10**：同毫秒、`event_id` 更小的新事实被识别为"水位之前"，并被增量接受 |
| 任务合并丢弃同毫秒下更早的排序键 | `enqueueTask` 的 CASE 在时间戳相等时比较 `event_id` 取更小者 | E10：合并后 `dirty_from_event_id` 保留更早键 |
| 迟到回读与上下文重叠可能重复计算 | 合并前按事件标识去重（`id + dedupeKey`） | **E11**：把已在上下文中的 5 条再次作为回读结果传入，合并后 id 唯一、周期结果与不重复传入一致 |
| 超出 2 天桶上限的历史修正静默留下过期桶 | 新增 `derivation_checkpoint.bucket_backlog_from_ms` 持久化待办；`drainBucketBacklog()` 每轮最多推进 192 桶，清空后置 NULL | **E12**：10 天前的修正建立待办指针 → 按窗口续跑（193/193/130/1 桶）→ 指针清空 |

### 9.3 Collector 队列所有权

| 缺陷 | 修复 | 反例验证 |
| --- | --- | --- |
| 先 `existsSync` 再 `writeFileSync`，两进程同时启动都能自认为拥有队列 | `open(path,'wx')` 原子独占（`O_CREAT|O_EXCL`）；失败方只读；残留锁（持有者已退出）清理后**重试一次原子创建** | `verify:p017.queue`（真实多进程）：**Q1** 两进程同时抢占 → 恰好 1 个持有 |
| 失败方仍会写/覆盖队列文件 | 未持有所有权 → `writable=false`，不写盘、不隔离（`quarantine` 只报告）、不释放他人锁；同进程重复构造也视为冲突 | **Q2** 抢占过程后队列文件仍为 3 条；**Q4** 重复构造第二个被拒、非持有者释放不动锁 |
| 未获所有权仍进入采集/投递 | `Collector.start()` fail-closed 抛 `QUEUE_OWNER_CONFLICT`；CLI exit 3 | Q1/Q3/Q5 探针进程直接退出且不触碰队列 |
| 异常退出/残留锁 | pid 存活检测（`EPERM` 视为存活）；`SIGKILL` 后残留锁被新进程接管 | **Q3** 死 pid 残留锁接管；**Q5** SIGKILL 后新进程接管且 4 条事件不丢 |

队列容量与溢出策略未变（仍为 5,000 条 / `drop-oldest`）。

### 9.4 本轮回归

| 套件 | 结果 |
| --- | --- |
| `verify:p017.incremental` | **13/13 PASS**（E1 等价、E2 幂等、E3 同毫秒、E4 迟到、E5 崩溃恢复、E6 桶、E7 迟到降级、E8 并发交错、E9 上限续跑、E10 同毫秒更小键、E11 重叠去重、E12 桶待办、C1 清理） |
| `verify:p017.queue` | **6/6 PASS**（真实多进程：同时启动、未确认事件不丢、残留锁、重复启动、SIGKILL 恢复、清理） |
| `verify:p017.perf` | **PASS**（稳态，测前先排空历史桶待办） |

性能（隔离库，同一新增批次 200 条，稳态）：

| 历史规模 | 全量重算（对照） | ingest | 增量派生 | 合计 | 扫描事件行 | 锁等待 | 首次历史桶待办 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 万 | 139ms | 471ms | 105ms | 576ms | 516 | 0 | 0 轮 |
| 10 万 | 1,172ms | 548ms | 205ms | 753ms | 776 | 0 | 0 轮 / 8ms |
| 100 万 | 7,602ms | 658ms | 123ms | 781ms | 400 | 0 | 4 轮 / 3,441ms（一次性） |

规模增长 100×，新增批次处理 1.36×。

> 本轮定位并修复了两个真实的性能回归：① 桶重算缺少 `(equipment_id, exited_at_ms)` 索引；② 阶段与周期的覆盖相减是
> O(阶段 × 周期)（100 万事件下单轮 100 秒）→ 改为合并区间 + 二分。修复后同一场景 107s → 1.3s。
| `verify:p0.derivation` | 6/6 |
| `verify:p015.migrations` | 15/15（新增迁移 024 后） |
| `verify:chain` | 7/7 |
| tsc / lint / build | 全绿 |


## 10. 一致性边界收尾（第三轮）

### 10.1 迟到事件分页

| 项 | 实现 |
| --- | --- |
| 分页游标 | `loadEventsRangeFrom`（含首条）/ `loadEventsRangeAfter`（严格其后），键为完整 `(observed_at, event_id)` |
| 游标语义 | 新增 `derivation_task.dirty_from_inclusive`：登记下界含首条；续跑游标一律"严格其后"（迁移 `025_derivation_late_cursor`） |
| 迟到 + 新增混合 | 迟到区间读完后**同一轮**继续读取水位之后的新事实，不会拖到下一轮或被漏掉 |
| 历史修正收敛 | 增量写入后对 `[contextFrom, ∞)` 执行 `reconcileDerivedRows`（删除本次不再产生的旧键），避免与全量重放不一致 |
| 反例验证 | `verify:p017.incremental` **E13**：同一毫秒 12 条迟到（> 单批上限 4）→ 7 轮游标严格前进、无重复边界、任务清空、与全量重放结构一致；**E14**：2 条迟到 + 3 条新增混合 → 5 轮内清空、水位推进、与全量重放一致 |

> 过程中修掉三个真实缺陷：① 迟到区间用闭区间读取时，续跑会重复读边界事件（同毫秒 > 上限时永不前进）；
> ② 迟到修正改变周期边界后，旧键残留在库内导致与全量重放不一致（已由 `reconcileDerivedRows` 清理）；
> ③ `keepTaskForContinuation` 里 `CASE WHEN ? IS NULL` 让 PostgreSQL 无法推断参数类型（续跑静默失败），
> 改为按是否有游标分别拼装 SQL。

性能（本轮回归，隔离库，稳态；测前先排空一次性历史桶待办）：

| 历史规模 | 全量重算 | ingest | 增量派生 | 合计 | 扫描事件行 | 锁等待 |
| --- | --- | --- | --- | --- | --- | --- |
| 1 万 | 131ms | 463ms | 148ms | 611ms | 516 | 0 |
| 10 万 | 1,102ms | 375ms | 191ms | 566ms | 774 | 0 |
| 100 万 | 9,860ms | 448ms | 168ms | 616ms | 400 | 0 |

历史 100× → 新增批次处理 **1.01×**。桶重算在 100 万规模下的耗时从 290ms 降到 92ms（`process_phase` 的
"找未闭合阶段"改为部分索引 + 三段可索引范围）。

回归：`verify:p017.incremental` **15/15**、`verify:p017.queue` **8/8**、`verify:p017.backlog` **6/6**、
`verify:p017.perf` PASS、`verify:p0.derivation` 6/6、`verify:p015.migrations` 14/14、`verify:chain` 7/7。

### 10.2 队列所有权（原子接管）

| 项 | 实现 |
| --- | --- |
| 原子独占 | `open(path,'wx')`；失败方只读 |
| 残留锁 | **不自动接管**：PID 已不存在的残留锁 → 拒绝启动（`QUEUE_OWNER_STALE_LOCK`），由受控运维流程人工清理（手册 §7.16.1）。禁止 `rename`/`unlink` 任何已存在的所有权文件 |
| PID 未写入 | 锁文件存在但内容不可解析 → 等待重读（250ms）；仍不可读 → **拒绝启动**（`QUEUE_OWNER_LOCK_UNREADABLE`），**不删除**锁文件 |
| 放宽的写权限 | `restore()` 未持有所有权直接拒绝；`flush()` 需同时满足 `persist + writable + ownsQueue()`；`ackKeys()` 非持有者不做任何变更；`releaseOwnership()` 后立即变为只读 |
| 反例验证 | `verify:p017.queue` **9/9**：Q1 同时启动恰好 1 个持有；Q2 未确认事件不丢；Q3 死 PID 残留锁 → 拒绝启动、锁未被改写、人工清理后启动成功；Q4 同进程重复构造被拒、非持有者释放无副作用；Q5 SIGKILL 后拒绝启动、事件不丢、人工清理后成功；**Q6** 3 进程面对同一残留锁 → 0 个自动接管、锁与队列未变，人工清理后恰好 1 个成功；**Q7** 锁无 PID → 拒绝且不删锁；**Q8** 不产生任何锁搬运/备份文件 |

### 10.3 事故数据对账（2,087 / 1,519 / 568）

结论：**2,087 是"日志条数"口径的累计值，不是某一时刻的独立事件数；`droppedTotal` 是进程级累计计数器，进程重启后归零。**

| 事实 | 数值 | 说明 |
| --- | --- | --- |
| `queue.overflow` 日志行数（全日志窗口） | **7,496** | 每行为 1 个被 `drop-oldest` 丢弃的事件（`push()` 每丢一条记一行） |
| 进程实例数（按 `droppedTotal` 回落切分） | 4 | 各实例峰值：1,519 / 568 / 5,392 / 17 |
| 各实例峰值之和 | 7,496 | **等于**日志行数 → 证明 `droppedTotal` 是进程级累计，不能跨进程相加，也不能与日志条数互换口径 |
| 2026-12-10 首次事故的两个实例 | 1,519 + 568 = **2,087** | 这正是当时 `grep -c QUEUE_OVERFLOW` 得到的 2,087 = 当时的日志条数 |
| 差额 2,087 − 1,519 = 568 | 568 | 是**另一个进程实例**的 `droppedTotal` 峰值，不是额外丢失 |
| 2026-12-11 验证负载期间（08:37–09:10Z） | 5,392 + 17 = 5,409 | 由本轮压测（大量 pg_dump/百万事件克隆）造成的 API 过载，非正常采集路径缺陷 |

**统一口径（本架构整改的最终记录）**

| 指标 | 数值 | 口径 |
| --- | --- | --- |
| 累计队列丢弃次数 | **7,496** | `.run/logs/collector.log` 中 `queue.overflow` 行数（每行 = 1 个被 `drop-oldest` 丢弃的事件），跨全部进程实例累计；`droppedTotal` 是进程级计数器、重启归零，不可跨进程相加 |
| 已恢复事件 | **4,800** | 由 `.data/collector-queue-evidence-1908.json`（5,000 条）经真实 API 逐批重放恢复；其中 200 条为服务端已存在的 duplicate，`verify:p017.backlog` D2/D4 现显示 5,000 条全部按 duplicate 确认（inserted=0） |
| 两者关系 | 互不重复 | 丢弃事件（7,496）是 `drop-oldest` 真正丢弃、无副本；恢复事件（4,800）来自另一份证据文件，恢复后已全部入库。不再使用此前"1,519 条不可恢复"的旧口径 |

`verify:p017.backlog` **D5** 把对账固化成断言（行数 == 各实例峰值之和；2,087 == 1,519 + 568）。


## 11. 收尾（第四轮）

| 项 | 变更 |
| --- | --- |
| 残留锁 | 取消自动接管：死 PID 的锁 → 拒绝启动（`QUEUE_OWNER_STALE_LOCK`）；禁止 `rename`/`unlink` 任何已存在的所有权文件；运维手册新增 §7.16.1 受控恢复 runbook |
| 所有权测试 | `verify:p017.queue` **9/9**（Q3/Q5/Q6 改为"拒绝 → 人工清理 → 成功"，新增 Q8 断言无锁搬运痕迹） |
| 压测隔离 | `verify:p017.perf` 新增资源隔离预检：本机采集环境健康时默认 `exit 2`；需显式 `P017_ALLOW_SHARED_HOST=1` 或先停 Collector。手册新增 §7.17 |
| 事故口径 | 统一为累计丢弃 **7,496** 与已恢复 **4,800**（见 §10.3 表格），不再使用 1,519 的旧口径 |
| 采集连续性 | 本轮**未重启**运行中的四设备采集栈（仅运行独立验证脚本），队列/健康/派生继续正常 |
