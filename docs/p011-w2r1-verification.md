# P011 W2-R01 验证记录（未来配置生效与重启恢复一致性）

- 执行时间：2026-12-04T08:33:09.386Z
- 命令：`npm run verify:p011.w2r1`
- 结果：**10/10 通过，0 失败**
- 运行指纹：`1bc1357b757234b4`（由本次运行结果计算）
- 环境：PG `forgepulse_test`（隔离 schema `p011w2r1_iso_5dc955`）+ 临时 SQLite；真实 API 进程（重启 A/B/C）+ 真 Modbus TCP 从站（18331–18334）

| 组 | 编号 | 内容 | 结果 | 说明 |
| --- | --- | --- | --- | --- |
| A | W2R1-1 | 未来发布后：旧版仍是运行版本，DB 投影未变，旧版规则继续用于正式派生 | PASS | 双方言：登记未来计划后 旧版仍 active（区间终点=计划起点）、计划保持 approved+scheduled、运行投影快照不变、0 次运行交换、派生规则版本仍为 v1（postgres:旧版 active/计划 approved/投影不变/派生=PRESS-RULE-R1-v1 / sqlite:旧版 active/计划 approved/投影不变/派生=PRESS-RULE-R1-v1） |
| A | W2R1-2 | 未来发布前后：数据库运行投影（设备/规则/点位/绑定）逐项不变 | PASS | 双方言：登记未来计划前后运行投影指纹完全一致（equipment/rule_definition/signal_point/绑定），到期执行后新规则才进入投影（postgres:投影哈希 cd573d66 保持 / sqlite:投影哈希 cd573d66 保持） |
| B | W2R1-3 | 到期前重启：恢复旧版运行并重新建立未来切换任务（真实进程） | PASS | 真实进程（到期前重启）：恢复旧版 cv-plant-draft-wb-88e40c7e-03d5-4e08-b4f2-15b0ed05a205、待执行计划 cv-plant-draft-wb-403b0c66-b25a-421a-9d77-1be899beff84（起点 1796373253086）、运行规则 v1；真 HTTP 摄入 → cycle_record.rule_version=PRESS-RULE-R1-v1 |
| B | W2R1-4 | 到期后重启：直接恢复应当生效的新版（真实进程） | PASS | 真实进程（到期后重启）：启动即执行到期计划 cv-plant-draft-wb-33e61dab-9a8a-4d55-aa85-86d11c1b843f、运行规则 v2、无残留计划；旧版 archived 且区间终点=新版起点（无空洞/无重叠） |
| C | W2R1-5 | 两个未来计划 + 旧定时器：不得导致版本回退 | PASS | 双方言：P1（T+30s）登记后被 P2（T+60s）取代（archived + supersededBy），待执行计划唯一；P1 起点旧定时器 0 次执行、运行版本不回退；P2 起点生效且运行规则=v3；归档计划不复活（postgres:P1 被取代/旧定时器 0 执行/P2 生效 / sqlite:P1 被取代/旧定时器 0 执行/P2 生效） |
| C | W2R1-6 | 到期切换失败：可发现、保留计划、可恢复重试，不虚报 APPLIED | PASS | 双方言：注入投影失败后 applyDuePlans 报 failed（applied=0）、计划保留 approved + applyAttempts=1 + applyFailure 诊断 + failure 审计、运行版本与运行态不变；修复后重试生效并清除诊断（postgres:失败可见→保留→重试成功 / sqlite:失败可见→保留→重试成功） |
| D | W2R1-7 | PostgreSQL 与 SQLite 的"未来发布/到期/重启"语义一致 | PASS | 双方言同形：{"plannedStatus":"PENDING_EFFECTIVE","before":["active:2899999990000:2900000030000","approved:2900000030000:null"],"dueApplied":1,"after":["archived:2899999990000:2900000030000","active:2900000030000:null"]} |
| D | W2R1-8 | 真 Modbus TCP → Collector → Ingest → 周期派生旧链路保持正常（发布前后不受影响） | PASS | 真链路：4 从站 → Collector → 真 HTTP 摄入 → 4 台设备事件入库（[{"equipment_id":"press01","c":2},{"equipment_id":"press02","c":1},{"equipment_id":"press03","c":1},{"equipment_id":"welder01","c":1}]）；周期派生存在（[{"rule_version":"PRESS-RULE-R1-v1","c":3},{"rule_version":"WELDER-RULE-v0.1-demo","c":1}]）且不含未来规则版本；运行态仍为基线版本、未来计划待执行 |
| E | W2R1-9 | 同一 API 进程：不重启的情况下未来版到期后真实摄入按新版规则派生（W2-R02） | PASS | 同一 API 进程：v1 运行期摄入→v1 周期；HTTP 登记 v2（起点 +8s）→ 生效前摄入仍 v1；不重启等待到期 → 运行配置/内核规则/DB 投影均切到 v2、collector=RELOAD_REQUIRED、无失败诊断；到期后真实摄入的新周期（started_at_ms>=1796373181793）全部 rule_version=v2；再登记 v3 后运行仍为 v2 且 v3 待执行 |
| E | W2R1-10 | 运行态应用失败：不得报告 APPLIED，保留诊断并可恢复（W2-R02 §2） | PASS | 双方言：数据库执行成功（active）但内存应用失败 → 运行态保留 CONFIG_RUNTIME_APPLY_FAILED 诊断、未交换内存、不报告 APPLIED（恢复路径：重启由启动恢复重新装载该版本）（postgres:DB active + 运行态 FAILED 诊断 + 判定函数双向 / sqlite:DB active + 运行态 FAILED 诊断 + 判定函数双向） |

## 时间语义（未来发布 → 到期前 → 到期 → 重启）

| 阶段 | config_version 状态 | 运行投影（equipment/rule_definition/绑定） | API 内存运行规则 |
| --- | --- | --- | --- |
| 未来发布前 | 旧版 `active`（区间 `[旧起点, ∞)`） | 旧版 | 旧版 |
| 登记未来计划 | 旧版 `active`（区间终点=计划起点）+ 计划 `approved`+`scheduled_at_ms` | **不变（旧版）** | **不变（旧版）** |
| 到期时刻 | 旧版 `archived`（终点=计划起点）+ 计划 `active`（`activated_by`=计划审批人） | 新版 | 新版（内存交换 1 次） |
| 到期前重启 | 同上"登记未来计划" | 旧版 | 旧版 + 重新建立切换任务 |
| 到期后重启 | 同上"到期时刻"（启动时执行到期计划） | 新版 | 新版 |
| 到期执行失败 | 计划保持 `approved` + `apply_failure_*` 诊断 | 旧版 | 旧版（不虚报 APPLIED） |

## 未实施（边界）

- W3 Dashboard 业务数据接线、W4 外部集成；
- Collector 多进程自动热更新（仍为受控重载）；
- D-C-1/D-C-2/D-C-3 业务规则未扩大；
- P009 权威服务与 Replay 算法、P007/P008 工艺内核未改动。
