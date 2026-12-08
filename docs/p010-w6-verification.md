# P010 W6 验证记录（AI-Ready 只读 Capability Foundation）

- 执行时间：2026-12-08T05:30:47.734Z
- 命令：`npm run verify:p010.w6`
- 结果：**12/12 通过，0 失败**
- 范围：`server/src/capabilities/registry.ts`（能力目录 + Schema 校验）、`server/src/capabilities/gateway.ts`（统一调用 Gateway）、`server/src/api/business.ts`（`GET /api/v1/capabilities`、`POST /api/v1/capabilities/<id>:invoke`）、`server/src/api/index.ts`（生产装配）
- 数据库：PG `forgepulse_test`（隔离 schema `w6_iso_1d6881`，结束销毁）+ 临时 SQLite；**未触碰生产库/共享 public**；**无新增迁移**
- 入口护栏：只读探测 current_database() → 严格 `forgepulse_test` → 才建 schema/迁移（探测 1、建 schema 1、迁移 2）

## 能力目录（四项只读能力）

| 能力 ID | 版本 | 效果 | 权限（B3） | 复用服务 |
| --- | --- | --- | --- | --- |
| `forgepulse.equipment.status.get` | 1.0.0 | READ_ONLY | `fact.read` + 设备 scope | `BusinessOperationsViewService.operatingState` |
| `forgepulse.process.cycles.query` | 1.0.0 | READ_ONLY | `fact.read` + 设备 scope | `readBusinessCycles`（P009 权威读源） |
| `forgepulse.diagnostics.explain` | 1.0.0 | READ_ONLY | `fact.read` + 设备 scope | `data_gap` / `signal_event` / `equipment` / `process_snapshot` 只读组合 |
| `forgepulse.oee.evaluate` | 1.0.0 | READ_ONLY | `fact.read` + 设备 scope | `MetricEvaluationService.preview`（W4 公式 + W5-C 权威输入，**不落库**） |

> 所有能力声明：输入/输出 Schema、`READ_ONLY` 效果、权限与设备作用域、调用审计策略（成功/失败操作名 + 关键字段）、
> 证据策略（必须返回的引用类型与字段）。`MUTATION` / `EXTERNAL_ACTION` **注册期即拒绝**，运行期再校验一次。

| 组 | 编号 | 内容 | 结果 | 说明 |
| --- | --- | --- | --- | --- |
| A | W6-1 | Registry：四项只读能力齐备，字段/版本/效果/权限/审计/证据声明完整 | PASS | 4 项只读能力（forgepulse.diagnostics.explain / forgepulse.equipment.status.get / forgepulse.oee.evaluate / forgepulse.process.cycles.query），版本/描述/Schema/权限/审计/证据齐备，重复注册被拒 |
| A | W6-2 | Registry：拒绝 MUTATION / EXTERNAL_ACTION 注册与调用 | PASS | 注册期拒绝 MUTATION/EXTERNAL_ACTION（CAPABILITY_EFFECT_FORBIDDEN）；运行期对目录篡改再校验一次并拒绝 |
| A | W6-3 | Schema 校验：类型/必填/范围/未知字段 | PASS | Schema 校验覆盖 6 类非法输入（缺字段/反向窗口/未知字段/类型/非对象） |
| B | W6-4 | equipment.status.get：与 B5 运营视图一致，含事实证据 | PASS | PostgreSQL：状态能力结果与 B5 服务一致，返回 facts 证据（factId@rN）、readiness、effect、定义版本与关联标识 |
| B | W6-5 | process.cycles.query：尊重 P009 权威（LEGACY / PROCESS） | PASS | PostgreSQL：无 process_authority 时读 LEGACY；写入 PROCESS_PRIMARY 后读 PROCESS 周期，并返回 authority 证据 |
| B | W6-6 | diagnostics.explain：缺口/滞后/版本证据，无记录时不得伪造在线 | PASS | PostgreSQL：无信号/无快照 → INSUFFICIENT_DATA + NO_SIGNAL_RECORDED/NO_PROCESS_SNAPSHOT（不伪造在线）；有缺口/信号/快照后返回缺口、解释与规则/引擎版本证据 |
| B | W6-7 | oee.evaluate：只读评价（不写评价/证据），权威输入，输入不足给真实 readiness | PASS | PostgreSQL：只读评价 READY 且不写评价/证据/正式审计（仅写调用审计）；输入不足时返回真实 readiness、value=null 与原因码 |
| C | W6-8 | 拒绝：未认证 / 越权 / 未知能力 / 非法 Schema / 写操作请求（且不泄露业务数据） | PASS | PostgreSQL：未认证/无效凭据/scope 越权 → CAPABILITY_AUTH_FAILED；未知能力 → NOT_FOUND；非法 Schema 与写意图字段 → INPUT_INVALID；一律 result=null 且不写评价 |
| D | W6-9 | 调用审计与业务执行严格分离：审计失败不改结果、不伪造成功 | PASS | PostgreSQL：审计不可用时业务结果照常返回且 auditDegraded=true / auditId=null；正常时成功与失败调用分别留痕 |
| D | W6-10 | 只读边界：全部能力不写业务事实/评价/策略（表计数不变） | PASS | PostgreSQL：四项能力全部调用后，业务事实/取代/评价/证据/策略/派生/周期/缺口表计数均不变；仅 config_audit 新增 4 条调用审计 |
| E | W6-11 | HTTP：能力发现 + 统一调用（无模型固定 JSON 全链路） | PASS | 无模型闭环通过：6 步（发现 → 4 次固定 JSON 调用 → 拒绝路径） |
| E | W6-12 | 关联标识与调用审计可追踪（requestId/traceId → config_audit） | PASS | HTTP 响应 correlation 与 config_audit 的 request_id/trace_id/actor/设备作用域一致（可端到端追踪） |
