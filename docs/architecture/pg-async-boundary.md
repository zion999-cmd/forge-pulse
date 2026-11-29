# PostgreSQL 异步边界设计（R03 / P005 前置）

- 审查项：**R03** —— 同步 `SqlDatabase` 不能假定可直接由 `pg` 驱动实现
- 状态：**已实施**（P005）：接口异步化完成，`pg` 驱动落地，真实 PG16 验收 10/10
- 验证：`npm run verify:p005`（`docs/p005-verification.md`）；过渡桥（worker）保留为诊断工具

---

## 1. 问题定义

现有持久化层是**同步**接口：

```ts
export interface SqlDatabase {
  exec(sql: string): void
  run(sql: string, params?: unknown[]): SqlResult
  all<T>(sql: string, params?: unknown[]): T[]
  get<T>(sql: string, params?: unknown[]): T | undefined
  transaction<T>(fn: () => T): T
}
```

`pg` 只能返回 Promise。因此：

> **不能**写一个 `PostgresDatabase implements SqlDatabase` ——
> 同步函数里无法 `await`，任何"假装同步"的写法（deasync、busy-wait 无信号量）都会退化成阻塞或错误。

这也是 R03 要求"先确定演进方案、不得假定"的原因。

---

## 2. 候选方案与取舍

| 方案 | 做法 | 业务逻辑复用 | 代价 | 结论 |
| --- | --- | --- | --- | --- |
| **A. 同步门面 + 异步驱动（worker 桥）** | 异步驱动放 worker 线程；主线程用 `SharedArrayBuffer` + `Atomics.wait` 做同步门面 | **零复制**（Repository 原样运行） | 每次调用阻塞主线程；单连接串行；事务不能嵌套异步任务 | **已实现并验证**，作为过渡/兜底 |
| **B. 异步原生化（推荐）** | `SqlDatabase` 改为 async；SQLite 用 resolved Promise 适配；Repository/Service/API 全链路 `await` | **零复制**（同一套实现，仅函数签名变 async） | 机械改造面较大（见 §4 清单）；测试需 async 化 | **P005 主方案** |
| C. 双实现（同步 + 异步各一套） | 保留同步 SQLite、另写异步 PG | 复制 | 两套逻辑必然漂移，违反"单一业务逻辑" | ❌ 否决 |
| D. 换 ORM/查询构建器 | Prisma/Drizzle | 需重写 | 引入框架、迁移成本 | ❌ 超出范围（R03 明确不引新框架） |

**决策**：
- **P005 采用 B（异步原生化）**；
- **A 作为已验证的过渡手段**保留在仓库（`server/src/db/async/`），
  在 PG 先落地、异步化尚未完成的窗口期使用，两者共用同一份 Repository。

---

## 3. 方案 A：已完成的可执行验证

代码：

| 文件 | 作用 |
| --- | --- |
| `server/src/db/async/sqlite-async-worker.mjs` | worker 线程内持有连接，**异步**执行 SQL（P005 换成 `pg.Pool` 即可） |
| `server/src/db/async/worker-bridge.ts` | 主线程同步门面 `WorkerBackedSqlDatabase implements SqlDatabase` |

协议：`{ id, op: exec|run|all|get|begin|commit|rollback|close, payload }`
→ worker 执行 → `Atomics.notify` → 主线程 `receiveMessageOnPort` 读取结果。

验证（`npm run verify:p004.1`）：

| 用例 | 证据 |
| --- | --- |
| **R03-1** | 同一个 `Repository` + `IngestionService` 分别跑在同步 SQLite 与 **worker 异步驱动**上，事件 4 条 / 周期 1 个 / 900ms 完全一致 |
| **R03-2** | 跨 worker 边界的事务：写入后抛错 → 回滚为 0 行，不留半成品 |

A 的局限（因此不作为长期方案）：

1. 每次 SQL 调用阻塞主线程（SSE 心跳、API 并发都会排队）；
2. 单连接串行，无法利用 PG 连接池并行；
3. 事务期间不能发起其它异步任务；一旦未来加入异步中间件会死锁；
4. 调试栈跨线程，排障成本高。

---

## 4. 方案 B：异步原生化改造清单（P005 执行）

### 4.1 接口与实现

```ts
export interface SqlDatabase {
  dialect: 'sqlite' | 'postgres'
  exec(sql: string): Promise<void>
  run(sql: string, params?: unknown[]): Promise<SqlResult>
  all<T>(sql: string, params?: unknown[]): Promise<T[]>
  get<T>(sql: string, params?: unknown[]): Promise<T | undefined>
  transaction<T>(fn: (tx: SqlDatabase) => Promise<T>): Promise<T>
  close(): Promise<void>
}
```

- `SqliteDatabase`：每个方法 `return Promise.resolve(syncCall())`（同步驱动包一层，微任务开销可忽略）；
- `PostgresDatabase`：`pg.Pool`；**事务从池中检出单连接**并在该连接上执行（`BEGIN/COMMIT/ROLLBACK`），
  禁止在事务里使用 `pool.query`（会跑到别的连接）。

### 4.2 调用点清单（实际统计，非估算）

| 层 | 文件 | 需要 `await` 的方法 |
| --- | --- | --- |
| 数据访问 | `server/src/db/repository.ts` | 17 个公开方法（loadEvents/loadCycles/loadPhases/loadGaps/loadHealth/counts/insertEvents/upsert*） |
| 数据访问 | `server/src/db/plantRepository.ts` | `applyPlantConfig`、`lineAt`、`ruleVersionAt`、`cycleCountByLine`、`equipmentInLine`、`counts` |
| 配置 | `server/src/config/store.ts` | `saveDraft`、`activate`、`rollback`、`active`、`list`、`get` |
| 业务 | `server/src/ingest/service.ts` | `ingest`、`recompute`、`recomputeAll`、查询包装（当前 85 处 `service.*` 调用点） |
| API | `server/src/api/server.ts`、`api/ingest.ts` | 所有 handler（已是 async，只需补 `await`） |
| 启动 | `server/src/api/index.ts`、`server/src/collector/index.ts`、`server/src/config/cli.ts` | 顶层 `await` |
| 迁移 | `server/src/db/migration004.ts` | 事务回调改 async |
| 验证 | `server/src/verify/**` | 用例函数已是 async；同步断言改为 `await`（38 处 `repo.*` 查询） |

关键约束：**只改调用约定，不改 SQL 与判定逻辑**。改造完成后：

- `git diff` 中不允许出现新的业务分支或第二份 phase/cycle 计算；
- 所有既有断言保留（R03 验证）。

### 4.3 方言适配点（P005 必须实测）

| 差异 | 处理 |
| --- | --- |
| `BIGINT` 返回字符串 | `pg.types.setTypeParser(20, Number)`（或显式 `Number()` 包装），否则毫秒时间戳变字符串导致比较错误 |
| `BOOLEAN` | P004 Schema 已用 `BOOLEAN`（PG）/ `INTEGER`（SQLite）；读写层统一 0/1 ↔ boolean 转换已有代码，需补 PG 分支测试 |
| JSON 文本 vs `JSONB` | P004 统一以 **TEXT 存 JSON** 保证两种方言同一套 SQL；P005 可评估改 JSONB（需 Repository 方言分支，且保持对外结构不变） |
| 事务隔离 | 默认 `READ COMMITTED`；事件写入依赖唯一约束幂等，不需要串行化；如遇死锁需重试 |
| 参数占位符 | 两者都是 `$1/$2` 与 `?` 的差异 → 统一使用 `?` 并在 PG 适配器内转换为 `$n`（避免改写 300+ 处 SQL） |
| 连接池 | API/SSE 不长时间占用连接；事务必须 checkout/ release |

### 4.4 迁移与并发顺序

1. 先把 `SqlDatabase` 改为 async + SQLite 适配，**跑通全部既有验证**（此时无 PG）；
2. 加入 `PostgresDatabase`，在本地 PG 上跑 P002 25 / P003 12 / P003.1 15 / P004 12 / P004.1 9；
3. 事务与并发专项：并发幂等提交、连接中断、提交成功但确认丢失、池耗尽；
4. 最后移除方案 A 的桥（或保留为 CLI 调试工具，取决于运维偏好）。

---

## 5. P005 验收门槛（与 R03 对应）

- [ ] `pg` 驱动实现 async `SqlDatabase`，**不存在**第二份 Repository/IngestionService 实现；
- [ ] P002 25 + P003 12 + P003.1 15 + P004 12 + P004.1 9 在真实 PG 上全绿；
- [ ] P003.1 → P004 迁移在 PG 上重放：事实条数/幂等键/时间戳不变，派生可重算一致；
- [ ] 并发用例：同一批次并发提交、重复提交、DB 中途失败；
- [ ] 连接中断/DB 重启后：已确认事件不丢、未确认事件仍在采集端队列；
- [ ] 性能基线：事件写入与历史查询在可重复数据集上的耗时记录（不以单次小样本代表生产）；
- [ ] 若选择保留方案 A 的桥，必须标注其吞吐限制并只用于运维工具。

---

## 6. P005 实施结果（回填）

- `SqlDatabase` 已异步化；`SqliteDatabase` 用微任务包装，`PostgresDatabase` 用 `pg.Pool`；
- 方言适配已实测：占位符 `?→$n`、`BIGINT→number`、`BOOLEAN`（业务传 boolean，SQLite 适配器转 0/1）、
  事务单连接、连接池 checkout/release；
- 同一 `Repository`/`IngestionService` 跑两种驱动（R03 用例 + P005 全套用例）；
- 提案中列为验收门槛的五套用例全部在真实 PG 上通过（P1–P10）。

## 7. 现状结论

- **R03 已给出决策与证据**：同步接口不能直接由 `pg` 实现；过渡桥（A）已可执行并通过验证；
  长期方案（B）的改造点、方言差异与验收门槛已明确，进入 P005 执行。
- 本阶段**未**引入 `pg` 依赖、**未**声称 PostgreSQL 可用（与 P004 提案 §9.5 一致）。
