# ForgePulse 工程规范（面向 Pi / AI Agent 与新模块）

> 本文件是**新增模块的准入清单**。任何新增或大改模块，必须在 PR/Handoff 中逐项回答。
> 约定与实现示例见 `docs/architecture/observability.md`。

## 1. 计算与事实

- 设备阶段 / 周期 / 质量只能由 `src/models/derive.ts` 产出；**禁止第二套算法**。
- 业务事实（信号、通信、异常、系统消息）进 Event Ledger（`signal_event` / `system_event`）；**禁止用日志代替事实**。
- 派生结果可重算；原始事实不可变。

## 2. 新增模块必须明确（逐项）

| 项 | 要求 |
| --- | --- |
| 错误分类 | 使用 `server/src/observability/errors.ts` 的 `ERROR_CATALOG`；新错误码必须声明 `retryable` / `affectsData` / `needsHuman` |
| 关键日志 | 至少覆盖：启动/停止、状态跃迁、失败与重试、拒绝；**禁止**对高频成功逐条打 info（用指标） |
| 关键指标 | 在 `server/src/observability/metrics.ts` 的 `METRIC` 中登记，并提供读取方式（`/api/v1/metrics/runtime` 或 collector stats） |
| 关联标识 | 通过 `runWithContext({ requestId, traceId, equipmentId, batchId, … })` 注入；禁止自造重复的关联字段 |
| 数据持久性 | 明确哪些数据落库、哪些只进日志；日志不得承载唯一副本 |
| Replay 能力 | 若模块影响确定性结果，必须说明如何被 Replay 覆盖（或明确不适用及原因） |
| 故障恢复 | 说明可自动恢复 / 只能标记缺口 / 需人工介入；禁止虚构数据补洞 |
| 自动化验证 | 在对应 `verify:*` 套件中增加用例，不得削弱既有断言 |

## 3. 敏感信息

- 禁止输出密码、Bearer Token、完整数据库连接串、设备凭据。
- 日志器已配置脱敏路径；仍不得把敏感值拼进 `message`。

## 4. 外部依赖

- 优先成熟实现（日志用 pino，数据库用 pg），不自建框架。
- 不引入 ELK / Kafka / 微服务；OpenTelemetry 只保留适配边界，不部署 collector。

## 5. Replay 纪律

- Replay 默认**只读**：不写生产事实/派生/状态、不发布 SSE、不激活配置。
- 计算必须使用显式 `evaluationAt` 与历史规则版本，不得偷偷使用当前时间或最新规则。
- 输出必须可规范化序列化并计算摘要，保证相同输入得到相同结果。

## 6. 生命周期

- 服务必须支持：启动依赖检查 → ready → 停止接收 → 处理/保留已接受任务 → 关闭连接池。
- 禁止用固定 sleep 代替"任务完成"判据。
