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
