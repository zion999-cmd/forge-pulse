# P005 PostgreSQL 验收记录

- 执行时间：2026-12-02T09:20:47.418Z
- 目标库：forgepulse_test @ localhost:5433（角色 forgepulse）
- 版本：PostgreSQL 16.16 on x86_64-pc-linux-musl
- 结果：**10/10 项通过**
- 复现命令：`npm run verify:p005`

| ID | 用例 | 结果 | 证据 |
| --- | --- | --- | --- |
| P1 | 连接真实 PostgreSQL 16 并记录版本 | 通过 | PostgreSQL 16.16 on x86_64-pc-linux-musl / db=forgepulse_test / user=forgepulse / dialect=postgres |
| P2 | 目标 Schema 在 PG 上创建成功（表/索引数量） | 通过 | 57 张业务表 / 116 个索引 / 14 条迁移记录，migrate 幂等 |
| P3 | 多工厂多产线多端点：资源与归属落库且可按时点查询 | 通过 | 2 工厂 / 4 产线 / 5 端点 / 6 归属；press02 迁线、press03 v2 均正确 |
| P4 | 原始事件幂等 + 逐条 ACK（PG 唯一约束） | 通过 | 首次 inserted=4；重复 duplicates=4；库中事件 4 / 周期 1 |
| P5 | 并发写入同一批事件不产生重复事实；事务回滚不留半成品 | 通过 | 3 路并发同批 → 仅 2 条事实；事务内抛错 → 回滚干净 |
| P6 | 规则版本按起点生效区间固定：重算不套用最新版本 | 通过 | 跨版本 2 个周期分别标注 v1/v2；重算后不漂移（v1 保持 v1） |
| P7 | 同源事件集在 SQLite 与 PG 上派生结果一致 | 通过 | SQLite 与 PG 周期/阶段一致（2 个周期，4 个阶段） |
| P8 | 真实 Modbus TCP 模拟链路 → 采集端 → PG：事件与周期落库 | 通过 | 真 TCP → 采集端 → PG：事件 6 条，周期 1001ms（ok） |
| P9 | PG 不可用时明确失败，不静默回退 SQLite | 通过 | 错误密码 → 抛出异常且未回退：password authentication failed for user "forgepulse"… |
| P10 | 固定数据集性能基线（写入/查询/重算） | 通过 | PG 写入 1200 条事件 2210ms；重算 300 个周期 2695ms；分页查询 100 条 12ms |

> 本记录来自真实 PostgreSQL 16 运行，而非 DDL 静态比对。