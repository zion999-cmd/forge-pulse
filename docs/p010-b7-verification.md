# P010 W5-B7 验证记录（设备运营业务 HTTP API）

- 执行时间：2026-12-08T05:29:26.941Z
- 命令：`npm run verify:p010.b7`
- 结果：**14/15 通过，1 失败**
- 范围：`server/src/api/business.ts`（业务能力路由/DTO/错误映射/能力清单）、`server/src/api/server.ts`（挂载；`ApiErrorCode` 扩展）
- 端到端：真实 `createApiServer` 监听 127.0.0.1:0，HTTP 调用与**直接调用业务服务**结果比对
- 数据库：PG `forgepulse_test`（隔离 schema `b7_iso_917b78`，结束销毁）+ 临时 SQLite；**未触碰生产库/共享 public**
- 入口护栏：只读探测 current_database() → 严格 `forgepulse_test` → 才建 schema/迁移（探测 1、建 schema 1、迁移 2）

## 能力清单（Dashboard / 未来 Copilot 共用契约）

| 能力 | 方法 | 路径 | 权限 | 变更 |
| --- | --- | --- | --- | --- |
| equipment.operations.describeAll | GET | /api/v1/business/equipment/:equipmentId/operations | fact.read (EQUIPMENT) | 否 |
| equipment.operations.state | GET | …/operations/state | fact.read (EQUIPMENT) | 否 |
| equipment.operations.downtime | GET | …/operations/downtime | fact.read (EQUIPMENT) | 否 |
| equipment.operations.shifts | GET | …/operations/shifts | fact.read (EQUIPMENT) | 否 |
| equipment.operations.context | GET | …/operations/context | fact.read (EQUIPMENT) | 否 |
| equipment.operations.idealCycle | GET | …/operations/ideal-cycle | fact.read (EQUIPMENT) | 否 |
| production.count.confirm | POST | /api/v1/business/cycle-confirmations | cycle.confirm (EQUIPMENT) | 是 |

| 组 | 编号 | 内容 | 结果 | 说明 |
| --- | --- | --- | --- | --- |
| A | B7-1 | 五类只读能力 + 聚合入口经 HTTP 返回，且与业务服务结果一致 | PASS | PostgreSQL：聚合 + 五类独立入口均 200，状态/事证引用/排除留痕与业务服务逐字段一致，并返回可追溯摘要 |
| A | B7-2 | 能力清单（Dashboard/Copilot 共用契约） | PASS | 能力清单返回 17 项（5 只读视图 + 聚合 + 生产计数确认），含权限动作/输入输出/错误码 |
| B | B7-3 | 未认证 / 越权 / 无效凭据均被拒绝（401/403） | PASS | PostgreSQL：读/写均要求认证与设备 scope（401/403），未授权写请求零产量，且保留原始 AuthzIssue 码 |
| B | B7-4 | 非法参数与客户端伪造字段一律拒绝（400） | PASS | PostgreSQL：缺窗口/反向窗口/非数值窗口 → 400；客户端伪造 countCandidate/quantity/instanceId/approvedBy 一律 400 且零产量 |
| C | B7-5 | 真实授权用户经 HTTP 完成多候选正式确认（1 事实 + 3 claim） | PASS | PostgreSQL：真实授权用户 HTTP 确认 3 候选 → 201、1 事实 + 3 claim、数量 12、DTO 含候选摘要/映射/审批证据与审计 ID |
| C | B7-6 | HTTP 重放保持幂等语义（同 factId，不重复事实/claim） | PASS | PostgreSQL：同键 HTTP 重放 → 200 + 同 factId，事实/claim 不重复，重放记账只 1 条 |
| C | B7-7 | 业务冲突与拒绝的 HTTP 映射（404/409/422） | PASS | PostgreSQL：候选/映射不存在 → 404；篡改/未批准 → 422；重复候选与职责分离 → 409（均保留 businessCode 与业务原因） |
| D | B7-8 | HTTP 写路径不经业务服务以外的写入；审计与事实一致 | PASS | PostgreSQL：HTTP 写只新增 1 事实 + 1 claim + 1 成功审计（actor/目标/scope/4 要素齐备）；只读接口零写入 |
| D | B7-9 | 审计故障：HTTP 500/503 且事实与 claim 全量回滚（x-audit-degraded 语义） | PASS | PostgreSQL：审计故障 → 503 + businessCode=BUSINESS_AUDIT_FAILED，事实/claim/成功审计全回滚，auditDegraded=true |
| E | B7-10 | HTTP 层不复制业务规则：源码级边界与既有契约不变 | PASS | HTTP 层仅做适配（认证/参数/DTO/错误映射），无直接业务表写入、无算法复制；冻结文件未改；能力清单 7 项与路由一致 |
| E | B7-11 | 真实 PG 端到端：读 + 写 + 重放 + 冲突在真实数据库上闭环 | PASS | PG 端到端：读 200（AVAILABLE）、写 201（1 事实/3 claim）、重放 200 同 factId、冲突 409；真实 USER 主体在测试开关关闭时仍可确认 |
| E | B7-12 | 并发 HTTP 确认：数据库 claim 约束兜底，恰好一次计入 | PASS | PG 并发 HTTP：同键并发收敛同一 factId（1 事实/3 claim）；不同幂等键同候选全部 409，产量不重复 |
| F | B7-13 | 审计降级成功响应：x-audit-degraded 在 writeHead 前写好（不抛 ERR_HTTP_HEADERS_SENT） | PASS | PostgreSQL：auditDegraded=true 的成功响应 → 201 且带 x-audit-degraded: 1（头在 writeHead 前写全，无 ERR_HTTP_HEADERS_SENT），后续请求正常 |
| F | B7-14 | 失败响应同样输出 x-audit-degraded；正常响应不输出该头 | PASS | PostgreSQL：失败+降级 → 409 且带 x-audit-degraded；未降级失败 → 404 且无该头（避免误报） |
| F | B7-15 | 生产服务入口已实际挂载业务能力（源码级接线验证） | FAIL | 生产入口必须把 business 依赖传入 createApiServer |
