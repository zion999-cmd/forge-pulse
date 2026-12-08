# P011 W4 验证记录（外部业务事实集成与差异对账）

- 执行时间：2026-12-08T08:05:27.804Z
- 命令：`npm run verify:p011.w4`
- 结果：**16/16 通过，0 失败**
- 运行指纹：`8800c08190af6bad`（由本次运行结果计算）
- 环境：真实 HTTP 集成入口（端口 18610）+ Mock 外部系统（MES/QMS/ERPNext，真实 HTTP）+ PG `forgepulse_test`（隔离 schema `p011w4_iso_521d89`）+ 临时 SQLite
- 性质：W4 交付（Adapter 契约 / 受控导入 / 幂等与冲突 / 权限 / 对账 / 失败恢复）；未连接任何真实厂商系统

| 组 | 编号 | 内容 | 结果 | 说明 |
| --- | --- | --- | --- | --- |
| A | W4-1 | Adapter 契约 v1：版本化来源映射、单位/时间转换、非法输入拒绝（纯契约） | PASS | 契约 v1：3 个来源画像（字段/类型/单位/时间格式）；ISO→ms 显式转换；非法单位/时间/类型与 production.count 均拒绝；同身份异内容摘要不同 |
| A | W4-2 | MES 经真实 HTTP 导入 → DRAFT（不直接 CONFIRMED，不产生正式产量） | PASS | 双方言：MES 2 条记录经真实 HTTP 导入 → DRAFT（source=MES、sourceRef=ext:mes:*）；成功审计与事实同事务各 2 条；重复投递全部 IDEMPOTENT_REPLAY 且事实数不变（postgres:2 DRAFT / postgres:2 DRAFT） |
| A | W4-3 | QMS 导入 + 单位/时间错误拒绝（零事实落库） | PASS | 双方言：QMS 正常导入 IMPORTED；单位/时间/载荷错误逐条 REJECTED（带错误码与收据），零事实落库（postgres:拒绝 3 条 / postgres:拒绝 3 条） |
| A | W4-4 | ERPNext 适配（同一契约、不同字段映射与 ISO 时间） | PASS | 双方言：ERPNext 同一契约（不同 fieldMap/ISO 时间）导入成功，payload 字段正确映射（name→workOrderId、item_code→productId），source=OTHER_SYSTEM（postgres:2 facts / postgres:2 facts） |
| B | W4-5 | 重复推送幂等：同身份同内容只产生一个有效事实版本（服务层 + 真实 HTTP + 并发） | PASS | 双方言：同身份同内容重复/并发投递 → 全部 IDEMPOTENT_REPLAY，每个幂等身份仅 1 条事实且 revision=1（postgres:2 facts/1 revision / postgres:2 facts/1 revision） |
| B | W4-6 | 同键异内容 → 冲突（附既有事实证据，不覆盖；真实 HTTP 返回 409） | PASS | 双方言：同幂等身份不同内容 → CONFLICT/INTEGRATION_CONTENT_MISMATCH，附既有 factId 证据，零新增事实、既有内容不变（postgres:CONFLICT+证据 / postgres:CONFLICT+证据） |
| B | W4-7 | 来源未授权 / 设备越权 / 未映射来源 → 拒绝且零事实 | PASS | 双方言：未认证(INTEGRATION_AUTH_FAILED)/主体与来源不匹配(FORBIDDEN)/来源未注册(DISABLED)/设备越权(SCOPE_INSUFFICIENT) 全部拒绝且零事实（postgres:4 类拒绝 / postgres:4 类拒绝） |
| R01 | W4-14 | 对账对象级授权：受限主体只看到有权设备的条目（含空清单与伪造声明） | PASS | 双方言：受限主体（仅 line B）对账只返回 press-limited 条目；空清单不列 press01（安全排除计数≥1）但保留授权范围 INTERNAL_ONLY；声明越权设备 403；声明合法设备但实际事实属越权设备时被排除、报告与摘要均不含 press01 证据（postgres:excluded=1 / postgres:excluded=1） |
| R01 | W4-15 | 摘要口径一致：同内容=一致、异内容=差异、缺字段=不可比较、非法摘要=输入错误 | PASS | 双方言：完整归一化内容摘要与导入收据逐字一致（不误判差异）；异内容 → CONTENT_MISMATCH；缺字段 → UNCOMPARABLE 且不伪造摘要；非法摘要/不支持契约 → 输入错误（postgres:一致/差异/不可比较/输入错误 / postgres:一致/差异/不可比较/输入错误） |
| R01 | W4-16 | 真实 HTTP 对账：401/403/200 与响应体无敏感泄露（收据/事实/设备） | PASS | 真实 HTTP：未认证 401；声明越权设备 403 且响应不含设备信息；空清单 200 且响应体不含 press01/MES-WO-1001，excludedUnauthorized=1，条目仅限授权设备 press-limited |
| C | W4-8 | 独立确认后才进入正式业务评价（确认前 OEE 不落库） | PASS | 双方言：外部导入为 DRAFT；外部来源自行确认被拒绝（职责分离）；独立 confirmer 确认成功（confirmed_by=confirmer，审计 1 条）（postgres:DRAFT→CONFIRMED / postgres:DRAFT→CONFIRMED） |
| C | W4-9 | 外部超时 / HTTP 失败 / 网络失败 → 可分类且可安全重投 | PASS | 外部失败分类：超时(300ms→EXTERNAL_TIMEOUT)、HTTP500(EXTERNAL_HTTP_ERROR+status)、网络不可达(EXTERNAL_NETWORK_ERROR)；恢复后安全重投成功且幂等（attempts=2 记录在收据）——TIMEOUT / HTTP500 / NETWORK / postgres:RECOVERED / postgres:RECOVERED |
| C | W4-10 | 对账报告：缺失/待确认/已确认/内部多余/内容不一致/无法匹配 | PASS | 双方言：对账报告分类齐全（待确认/已确认/外部有内部缺/内容不一致/无法匹配/内部有外部缺），差异项引用具体 factId 与内外摘要，运行摘要落库；已确认事实不被改写（postgres:{"PENDING_CONFIRMATION":1,"REVISED":1,"EXTERNAL_ONLY":2,"CONTENT_MISMATCH":1,"UNMATCHED":1} / postgres:{"PENDING_CONFIRMATION":1,"REVISED":1,"EXTERNAL_ONLY":2,"CONTENT_MISMATCH":1,"UNMATCHED":1}） |
| C | W4-11 | 外部更正走修订链：历史保留，已确认记录不被自动覆盖 | PASS | 双方言：外部更正（v2）导入为新的 DRAFT，旧 CONFIRMED 事实保持 revision=1/status 不变（只追加不覆盖）（postgres:3 rows / postgres:3 rows） |
| D | W4-12 | 事务与审计契约：成功审计与事实同事务；审计注入失败整体回滚 | PASS | 双方言：审计表不可写时集成导入失败且事实零残留（事实 + 成功审计同事务）（postgres:审计失败零残留 / postgres:审计失败零残留） |
| D | W4-13 | 真实 HTTP 集成入口：health / events / reconcile（含 401/403/404/409 与收据） | PASS | 真实 HTTP：401/404/403/200（health）+ 200（events 导入与幂等重投）+ 409（同键异内容）+ 200（reconcile，含 PENDING_CONFIRMATION）+ health 反映最近收据与 correlationId（MES 2 条） |

## 血缘

```
Mock 外部系统（MES/QMS/ERPNext，真实 HTTP）
  → 集成 Adapter（契约 v1：来源/版本/设备映射/单位/时间/摘要/幂等身份）
  → B3 authenticate + authorize(fact.submit, 逐设备 scope)
  → P010 W7-R01 BusinessFactEntryService.submit（DRAFT + 修订链 + 同事务成功审计）
  → business_fact（source=MES/QMS/OTHER_SYSTEM，sourceRef=ext:<source>:<id>@<version>）
  → 独立 confirm（职责分离）→ 正式业务评价（OEE）
  → integration_ingest_receipt / integration_reconcile_run（收据与对账摘要，非第二套账本）
```

## 未实施（边界）

- 不连接真实 MES/QMS/ERPNext；不实现 ERP/MES 全量功能；
- 不新增外部自动确认规则（外部资料永不直接成为 CONFIRMED）；
- 不改 OEE 公式 / P009 权威与 Replay / W2 配置发布机制；
- Mock 外部系统仅为测试夹具，不进入正式部署链路。
