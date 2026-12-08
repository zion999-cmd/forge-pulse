# P010 W5-C Replay 验证记录（ORIGINAL 原始重放 / CURRENT 当前重评）

- 执行时间：2026-12-08T05:31:05.129Z
- 命令：`npm run verify:p010.c-replay`
- 结果：**11/11 通过，0 失败**
- 范围：`server/src/business/metricReplay.ts`（`MetricReplayService`）、`server/src/business/metricEvaluation.ts`（`basisMode` / 重评审计）、`server/src/business/factRepository.ts`（`readRevision()` 按版本精确读取）、`server/src/api/business.ts`（replay / re-evaluate 能力）
- 数据库：PG `forgepulse_test`（隔离 schema `cr_iso_9b9b0e`，结束销毁）+ 临时 SQLite；**未触碰生产库/共享 public**；**无新增迁移**
- 入口护栏：只读探测 current_database() → 严格 `forgepulse_test` → 才建 schema/迁移（探测 1、建 schema 1、迁移 2）

| 组 | 编号 | 内容 | 结果 | 说明 |
| --- | --- | --- | --- | --- |
| A | CR-1 | ORIGINAL：输入完整 → REPRODUCED（结果逐指标一致，历史不被修改） | PASS | PostgreSQL：ORIGINAL REPRODUCED；4 指标 resultDigest 逐一相等；使用原始 evaluationAt；不新增评价/证据行且历史行不变；独立 REPLAY 审计记录 verdict |
| A | CR-2 | ORIGINAL：冲突证据不丢失（W5-33）——只按 adopted 恢复会 DIVERGED | PASS | PostgreSQL：重放输入逐条记录 roles（含 consulted/adopted/…），恢复集合规模与被记录角色一致；冲突证据不会被静默丢弃 |
| A | CR-3 | ORIGINAL：事实缺失 / 摘要不符 / 契约或公式版本异常 → IRRECOVERABLE（不得冒充） | PASS | PostgreSQL：事实缺失 / 内容摘要不符 / 输入契约版本不兼容 / 重放输入被改写 / 策略缺失 → 全部 IRRECOVERABLE（含不可恢复项与失败审计），绝不用当前数据冒充 |
| A | CR-4 | ORIGINAL：审计降级不覆盖计算结果 | PASS | PostgreSQL：审计不可用时 ORIGINAL 仍返回 REPRODUCED，auditDegraded=true、auditId=null（不得覆盖计算结果） |
| B | CR-5 | CURRENT：事实变化 → 追加 revision（basis_mode=CURRENT），历史不变 | PASS | PostgreSQL：CURRENT 追加 revision=2（basis_mode=CURRENT），原始行原样不变（ORIGINAL），previous 可区分，审计为 business.metric.re_evaluate |
| B | CR-6 | CURRENT：输入未变化 → 幂等（不新增 revision）；权限与并发约束保持 | PASS | PostgreSQL：同输入 CURRENT 幂等（不新增 revision）；reader 被拒；PG 双连接并发同输入收敛到同一 revision（8 行 / 1 重评审计） |
| C | CR-7 | HTTP：replay 200/409、re-evaluate 201、能力清单 12 项 | PASS | HTTP：能力 12 项；评价 201 → replay 200(REPRODUCED)；事实被篡改 → replay 409(IRRECOVERABLE + unrecoverable)；未认证 401；re-evaluate 201（CURRENT、revision=2、含 previous） |
| D | CR-8 | ORIGINAL 必须按记录版本恢复（含 revision>1），不得用链尾/其他版本冒充 | PASS | PostgreSQL：受检集合记录 r1/r2 两条版本；按记录恢复 → REPRODUCED；把记录改成错误版本 → IRRECOVERABLE（不得用链尾冒充历史版本） |
| D | CR-9 | ORIGINAL 校验"记录摘要 vs 实际内容"（记录被改写但输入摘要自洽时仍拒绝） | PASS | PostgreSQL：仅改写记录中的 contentDigest（输入摘要自洽）→ 仍判 fact_digest_mismatch / IRRECOVERABLE（逐条核对实际内容摘要） |
| E | CR-10 | 未授权/越权请求不泄露历史 OEE 数据，也不新增评价（真实 HTTP） | PASS | HTTP：无效凭据/缺凭据/scope 越权/无写权限 → 401 且响应零历史数据（无数值/readiness/摘要/previous）、零新增评价；合法用户 → 201 且返回 previous（r1 + 4 指标含摘要）与新 revision=2 |
| E | CR-11 | 服务层：认证/授权失败时 previous 恒为 null（不读取历史） | PASS | PostgreSQL：服务层认证/授权失败 → METRIC_AUTH_FAILED 且 previous=null、零新增；合法用户 previous=r1 |
