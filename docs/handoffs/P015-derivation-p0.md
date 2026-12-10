# P0 派生写入整改 Handoff — 2026-12-10

- 基线：`f93c3b5`（执行前核实 HEAD；任务书写的是 `8758924`，实际最新 main 已前进）
- 性质：采集链路可靠性缺陷整改（不新建 Proposal）
- **结论：写放大与锁等待已消除；吞吐仍未达标，需要 P1 决策（见 §5）**

## 1. 故障取证（整改前）

| 证据 | 值 |
| --- | --- |
| `pg_stat_activity` | 3 条 `Lock/transactionid` 等待，最长 **2 分 10 秒** |
| 阻塞对象 | `cycle_record`（`ExclusiveLock` 排队）+ `process_phase` |
| 语句形态 | 单条 `INSERT … VALUES (…)×N ON CONFLICT …`，N ≈ 数千～数万 |
| Collector | `QUEUE_FLUSH_FAILED` 380+ 次；队列 **5000/5000**（93.6%→满）；`drop-oldest` 已丢 **59** 条（至停机时累计 **568**） |
| API | `DB_UNAVAILABLE` 23 次；`/health` 期间 500；ingest 单批 **85–103 秒** |
| 数据库资源 | CPU 5%、内存 52.8% → **不是资源不足** |

## 2. 源码变更

| 文件 | 变更 |
| --- | --- |
| `server/src/ingest/service.ts` | ① `recomputeForIngest()`：只重算**本批有新事实**的设备；无事件设备按 `staleSignalMs/3`（下限 5s）周期兜底重算，保证"停发→通信中断"仍在阈值内生效；② `IngestOptions.fullRecompute` 保留全量路径（配置发布/规则变更/重放）；③ `recompute()` 改为**事务内先取设备级 advisory lock，再读事实快照 → 计算 → 写入**（锁后快照，避免旧结果覆盖）；返回 `writeStats` 便于观测 |
| `server/src/db/repository.ts` | ① `acquireDeviceDerivationLock()`：`pg_advisory_xact_lock(hashtext('derive:<equipmentId>'))`，事务结束自动释放、不同设备互不阻塞；② `upsertCyclesIfChanged` / `upsertPhasesIfChanged`：与库内既有行比较，**只写变化行**；③ `upsertCycles/upsertPhases` 的 `ON CONFLICT DO UPDATE` 追加 `WHERE … IS DISTINCT FROM excluded.…` 双保险；④ 抽出 `cycleRecordToRow/phaseRecordToRow/…Signature` 统一口径 |
| `server/src/observability/metrics.ts` | 新增 `forgepulse_derivation_cycle_writes` / `_unchanged` 写放大指标 |
| `server/src/verify/p015/derivationP0.ts` | 新增 `npm run verify:p0.derivation`：在**生产开发库只读备份的副本**上测量（源库不被写入），覆盖写放大/并发/乱序/幂等 |

未改动：OEE 定义、生产产量口径、Collector 溢出策略、连接池/队列容量、Copilot/IAM/Dashboard。

## 3. 验证结果（`verify:p0.derivation` 6/6 PASS，代表性规模）

副本库规模：**84,577 事件 / 18,380 周期 / 73,513 阶段**（press01）。

| 用例 | 结果 |
| --- | --- |
| D1 写放大 | 首批写 11 行、跳过 18,266；**重复批**（无新事件）写 10 行、跳过 18,277/18,287 → 仅"随 now 推进的开放周期"变化，历史行不再重写（整改前每批重写 18,380 周期 + 73,513 阶段） |
| D2 新事件 | 写 10 行、跳过 18,297（不是全历史） |
| D3 并发 | 同设备两批并发：均成功、派生摘要与顺序重放一致（无旧快照覆盖）；耗时 23.3s（**串行化后仍是 O(历史)**） |
| D4 乱序 | 迟到事件正确修正历史：67 修改 / 1 新增，其余 18,272 行未动 |
| D5 幂等 | 重复投递：周期行数 18,384 → 18,384 |
| C1 | 副本库删除、源库 `forgepulse_dev` 未被写入 |

**锁等待对照**：整改前 3 个等待者 / 最长 130s；整改后采集运行期间 `wait_event_type='Lock'` 计数 **0**。

## 4. 故障恢复与当前状态（未完成的部分）

1. **证据保留**：队列文件 `.data/collector-local-queue.json`（5000 条，未删除）+ 快照 `.data/collector-queue-evidence-1908.json`。
2. **已丢失事件**：`droppedTotal = 568`（`drop-oldest`），**记录为数据完整性缺口**，不伪造恢复。
3. 曾按批准范围恢复模拟器观察：ingest 单批仍 **85–103 秒**，队列停在 5000 并继续 `QUEUE_OVERFLOW`，因此已**停止整栈**（保护队列与数据，避免继续丢弃）。
4. `verify:chain` **6/7**：B1 失败（事件数 2868→5394），原因是积压事件在观察窗口内才落库 —— 与吞吐不足同源，不是派生语义回归。

## 5. 冲突与最小可选方案（需决策，不擅自扩大）

**冲突**：本次批准范围是"消除重复写入 + 单设备串行化"，已达成（写放大 ↓99.9%、锁等待归零）。但**每批仍需读取并重算全历史**（84k 事件 ≈ 6.8s/设备），4 台设备一批 ≈ 28s，无法满足"四台持续采集 + 队列稳定排空"。任务书 §一.1 虽允许"根据新增事实确定重算设备"，但未批准 **增量派生**（P1）。

| 方案 | 说明 | 影响面 |
| --- | --- | --- |
| **A. 增量派生（推荐）** | 持久化每设备派生水位（最后已处理事件序号/时间 + 开放周期状态），只读新增事件与"未闭合周期"所需回看 | 计算实现变更，需与全历史结果逐字段等价验证（可复用 D1/D4） |
| B. 事件窗口 + 水位 | 读 `[水位 - 最大周期时长, now)` 事件，历史不变部分不再重算 | 需证明跨窗口周期等价，边界条件多 |
| C. 派生 Worker 化 | ingest 只入库，派生异步单 worker 合并执行 | 任务书明确"本期不批准" |

在此之前，建议保持模拟器停止、队列文件保留；不要清空队列或重建数据库。

## 6. 交付状态

- 代码：已提交（P0 写放大与锁等待整改 + 验证脚本）
- 回归：`verify:p0.derivation` 6/6；`verify:chain` 6/7（B1 因吞吐不足）
- 未完成：持续采集吞吐、积压排空验证（依赖增量派生决策）
- 数据缺口：`droppedTotal = 568`（`drop-oldest`），需在后续补采/对账中如实记录
