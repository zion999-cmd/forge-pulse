# P011 W2 验证记录（配置仿真、审批、发布与回滚）

- 执行时间：2026-12-03T17:06:35.039Z
- 命令：`npm run verify:p011.w2`
- 结果：**14/14 通过，0 失败**
- 运行指纹：`38dfbfeb93a697e3`（由本次运行结果计算；手工改写表格会与指纹不符）
- 环境：PG `forgepulse_test`（隔离 schema `p011w2_iso_20a3a4`）+ 临时 SQLite；真 Modbus TCP 模拟从站（端口 18231–18234）+ 真 HTTP
- 性质：W2 交付（仿真/审批/生效/回滚 + 运行态应用 + D-C-1 策略发布）；**未实现 W3 Dashboard 全量接线、W4 外部集成、迁移 016 之外的额外发布体系**

| 组 | 编号 | 内容 | 结果 | 说明 |
| --- | --- | --- | --- | --- |
| A | W2-1 | 合法草稿 → 静态校验 → 历史仿真 → 独立审批 → 指定时刻生效 | PASS | 双方言主链路通过（postgres:b2b32c=APPLIED / sqlite:670594=APPLIED）：审批 SIGNED + 运行态 APPLIED + Collector RELOAD_REQUIRED + 审计 2 条同事务 |
| A | W2-2 | 未到生效时刻运行行为保持不变；到点后应用 | PASS | 双方言：生效前 0 次交换 + PENDING_EFFECTIVE；到点后应用 1 次（postgres:PENDING→APPLIED@2900000060000 / sqlite:PENDING→APPLIED@2900000060000） |
| A | W2-3 | 生效后运行结果与配置版本对应；重启后仍识别正确版本（真实进程 + 真 HTTP 摄入） | PASS | 真实进程：重启后从库内恢复版本并指名；运行态 ruleVersions=v2；真 HTTP 摄入后 cycle_record.rule_version=PRESS-RULE-W2-v2（发布 38f948 → APPLIED；/api/v1/ingest → cycle_record.rule_version=PRESS-RULE-W2-v2（1 条）） |
| B | W2-4 | 同一作用域时间重叠的版本 → 发布拒绝（半开区间） | PASS | 双方言：[T+5s,T+20s) 与 [T+1s,T+10s) 重叠 → CONFIG_EFFECTIVE_OVERLAP，状态/运行配置不变；顺序接替允许且旧版本终点=新起点（postgres:重叠拒绝+接替允许 / sqlite:重叠拒绝+接替允许） |
| B | W2-5 | 并发发布：多连接真并发下只形成一个生效关系 | PASS | 双方言真并发（两连接同时发布）：仅 1 个成功、active 唯一、失败方为冲突错误（sqlite:ok=1/2,失败=CONFIG_RELEASE_CONFLICT / postgres:ok=1/2,失败=CONFIG_RELEASE_STALE_BASE） |
| B | W2-6 | 未认证 / 权限不足 / 跨设备 / 自我审批 / 伪造审批身份 → 拒绝 | PASS | 双方言：未认证(401 类)/reader/跨设备/自我审批 逐项拒绝；伪造 approver 字段被忽略（approved_by 与审计 actor 均为 token 主体）；非签发 actor 被 B3 拒绝（postgres:5 类拒绝 + 伪造 actor 拦截 / sqlite:5 类拒绝 + 伪造 actor 拦截） |
| B | W2-7 | 审批后内容被改动 → 发布拒绝（摘要比对） | PASS | 双方言：审后改 payload → CONFIG_DIGEST_MISMATCH；客户端错误摘要 → 同拒绝；状态与运行配置不变（postgres:2 类摘要拒绝 / sqlite:2 类摘要拒绝） |
| B | W2-8 | 审计故障 → 事务回滚，无半发布状态 | PASS | 双方言：审计写入失败 → CONFIG_AUDIT_FAILED 且全部回滚（状态仍 approved / 无 active / 投影未写 / 审计行数不变 / 未应用运行配置） |
| C | W2-9 | 回滚产生新的生效关系；旧版本与历史事实/Replay 不被改写 | PASS | 双方言：回滚生成新版本（origin=rollback、来源=v1、携带原审批证据、摘要一致）；v1 payload/区间终点、历史周期事实、Replay 输入均未改写；config.rollback 审计记录来源（postgres:e4ea79 / sqlite:60e88c） |
| C | W2-10 | 仿真：确定性 + 证据完整 + 不写正式结果表 | PASS | 双方言：两次仿真摘要完全一致（确定性）；证据含版本摘要/规则版本/窗口/12 条事实/事件摘要；cycle/phase/metric 行数不变；越权与非法窗口被拒绝（postgres:digest=46af2d4d7f / sqlite:digest=46af2d4d7f） |
| C | W2-11 | 默认四设备真 Modbus TCP：发布后重载采集配置 → 采集入库并按新版本派生 | PASS | 真链路：4 从站(端口 18231/18232/18233/18234) → 发布后的 Collector 运行配置（摘要 285ed75616…）→ 真 HTTP 摄入 → 4 台设备事件入库（[{"equipment_id":"press01","c":2},{"equipment_id":"press02","c":2},{"equipment_id":"press03","c":2},{"equipment_id":"welder01","c":1}]）；press 周期归属 PRESS-RULE-W2-v2（[{"rule_version":"PRESS-RULE-W2-v2","c":3},{"rule_version":"WELDER-RULE-v0.1-demo","c":19}]） |
| D | W2-12 | D-C-1 业务策略发布：权限 / 摘要 / 历史 / 事务边界 / 幂等 | PASS | 双方言：权限/跨设备/非法来源拒绝；发布写入 APPROVED+摘要+认证主体；相同内容幂等（审计不重复）；同版本换内容 409；审计故障无残留；历史可读（postgres:1 版本 + 幂等 + 冲突 + 事务回滚 / sqlite:1 版本 + 幂等 + 冲突 + 事务回滚） |
| D | W2-13 | 迁移 016 对历史行的可验证前向兼容（不自动批准、不伪造区间） | PASS | SQLite 旧库迁移：历史行 active/NULL 审批/origin=legacy/摘要回填/区间不虚构/作用域 4 台，且不可作为回滚目标（CONFIG_APPROVAL_MISSING）；PG 13 列 + 作用域表齐备（legacy 行保持 active/NULL 审批/摘要回填/作用域 4） |
| D | W2-14 | 真实 HTTP：状态码 / 运行态描述 / 伪造审批人字段被忽略 | PASS | 真实 HTTP：401/403/400/409/200 全符合；运行态描述 APPLIED + 来源 CONFIG_VERSION；幂等重投不重复审计（1 条）；伪造 approvedBy/approver 字段被忽略（审批人仍为原主体）；仿真 200 且 persisted=false |

## 与 W2 验收场景的对应

| W2 §2 场景 | 覆盖 |
| --- | --- |
| 1. 草稿→校验→仿真→独立审批→指定时刻生效 | W2-1 |
| 2. 未到生效时刻运行行为不变 | W2-2 |
| 3. 生效后运行结果与版本对应；重启仍识别 | W2-3 |
| 4. 同作用域时间重叠 → 拒绝 | W2-4 |
| 5. 并发发布不得同时形成冲突 | W2-5 |
| 6. 未认证/权限不足/跨设备/自我审批/伪造身份 → 拒绝 | W2-6、W2-14 |
| 7. 批准后内容改变 → 拒绝 | W2-7 |
| 8. 审计/事务故障不留半发布 | W2-8、W2-12 |
| 9. 回滚产生新关系，旧事实/Replay 不改写 | W2-9 |
| 10. 仿真有证据且不写正式结果 | W2-10、W2-14 |
| 11. 默认四设备真链路正常 | W2-11 |
| 12. 策略发布遵守权限/摘要/历史/事务 | W2-12 |

## 未实施（边界）

- W3 Dashboard 全量业务数据接线、W4 外部 MES/ERP/QMS 集成；
- D-C-2（估算策略来源）与 D-C-3（data_gap 之外的缺口来源）保持原边界；
- P007/P008 内核、P009 权威读源（`AuthorityService`）、P010 OEE/Replay 与旧 Golden 未修改；
- Collector 为独立进程：发布只生成受控运行配置文件并标注 `RELOAD_REQUIRED`，不宣称未重载的采集侧已生效。
