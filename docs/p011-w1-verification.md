# P011 W1 验证记录（默认设备、Demo 启动、配置工作台与数据来源契约）

- 执行时间：2026-12-02T13:32:15.073Z
- 命令：`npm run verify:p011.w1`
- 结果：**18/18 通过，0 失败**
- 运行指纹：`cc8455ebbf2b9294`（由本次运行结果计算；手工改写表格会与指纹不符）
- 环境：PG `forgepulse_test`（隔离 schema `p011w1_iso_fe79a7`）+ 临时 SQLite；真 Modbus TCP 模拟从站（端口 15021–15024）
- 性质：W1 交付（草稿/校验/查询 + Demo 种子与统一启动入口）；**未实现 W2 审批/生效/仿真/回滚、迁移 016、W3/W4**

| 组 | 编号 | 内容 | 结果 | 说明 |
| --- | --- | --- | --- | --- |
| A | W1-1 | 默认 4 设备 / 7 点位 ID 完整保留（种子后仍不变化） | PASS | 双方言：种子装载 4 设备（ID/规则版本不变）+ metadata=SIMULATION/未验证；Demo 点位 7；demoSeedState 一致 |
| A | W1-2 | 重复启动不覆盖既有配置：二次种子零写入；已改规则版本保持 | PASS | 双方言：二次启动 SKIPPED_NON_EMPTY、零新增/零点位/零规则补写；已批准 rule_version/名称/updated_at 全部保持（W0-G3 已修复） |
| A | W1-3 | 演示必须显式：PG 未开启 → DISABLED；PG 未显式 demo → REFUSED_PRODUCTION；SQLite 为本地演示库 | PASS | 未开启种子 → DISABLED 且零写入；PG 未显式 FORGEPULSE_DEMO → REFUSED_PRODUCTION 且零写入（生产不自动装载） |
| W1-4-log-api | B | api 输出 | PASS | {"level":"info","time":"2026-12-02T13:31:52.360Z","component":"bootstrap","service":"api","event":"lifecycle.shutdown_begin","errorCode":"LIFE_SHUTDOWN","signal":"SIGTERM","msg":"开始优雅停机"} |
| B | W1-4 | 统一入口启动真链路（sim→collector→api），并可采集到在线设备与事件 | PASS | 统一入口（headless）：sim→api→collector 全部就绪；4 设备每台都有真实事件落库；signal_event=10（真 TCP，未回退 Mock） |
| B | W1-5 | 启动失败必须指明组件与错误（含子进程输出），且不退回 Mock | PASS | 采集端配置缺失 → collector 子进程退出被检测 → DemoStartupError(component=collector) 且错误含底层 ENOENT 与子进程输出；编排器无 Mock 回退 |
| C | W1-6 | 工作台校验：合法配置通过（含编译结果）；非法模板/缺失绑定被结构化拒绝 | PASS | 合法配置通过（4 设备编译）；缺失绑定/非法模板引用/非法 Profile 三类均结构化拒绝（4/1/1 项错误） |
| C | W1-7 | 草稿写入：权限边界 + 审计同事务 + 并发基线保护（不触碰运行态） | PASS | 双方言：reader/跨作用域拒绝；合法 approver 草稿 draft + 审计（actor/摘要）；equipment 不变；基线过期 409 且不写入；审计失败可回滚 |
| C | W1-8 | 版本查询：权限过滤（scope 不含设备即拒绝）；草稿不影响已发布配置 | PASS | 双方言：有权限可查 active+draft（倒序）；scope 不足拒绝读取；active 状态与内容未因草稿改变、草稿 activatedAt=null |
| D | W1-9 | HTTP：校验/草稿/版本查询按权限工作；W2 路径（activate/rollback/simulate）明确 409 | PASS | HTTP：validate 200（4 设备编译）；草稿 401/403/400/201；版本列表与详情 200（draft）；W2 路径未认证 401 且不再是"未实现"（W2 已放行，见 verify:p011.w2）；草稿未产生 active 版本、运行态未改写 |
| D | W1-10 | 配置工作台页面：W1 能力在 + W2 能力经独立服务（无 Mock 数据源） | PASS | 页面调用 4 个 W1 API + W2 受控发布面板（显式标注）；草稿服务仍无 W2 方法（W2 独立服务 release.ts）；展示未现场验证与 Collector 需重载；路由与导航已登记 |
| E | W1-11 | 数据来源契约：SIMULATION/FIELD 与现场验证独立；事件实际来源不得由模式反推 | PASS | 缺省/未知/SIMULATION+verified 全部 fail-closed 到 SIMULATION+未验证；FIELD 可未验证；事件来源恒 UNKNOWN 且缺口登记 W2（signal_event 无来源列，W1 未改账本） |
| F | R01-1 | 空 Demo 库首次初始化：4 设备 / 7 点位 / 规则完整 | PASS | 双方言：空库 → SEEDED（4 设备 / 7 点位 / 2 规则）；一致性检查 CONSISTENT_DEMO |
| F | R01-2 | 完整 Demo 库重复启动：零写入、不重复插入 | PASS | 双方言：重复启动 SKIPPED_NON_EMPTY（零设备/零点位/零规则写入，updated_at 不变），一致性仍 CONSISTENT_DEMO |
| F | R01-3 | 非空库仅一台设备：不得补入其余 Demo 设备/规则/点位 | PASS | 双方言：非空库（1 台现场设备）→ SKIPPED_NON_EMPTY 零写入（设备/点位/规则均不补），既有规则与端点保持；一致性 MISMATCH |
| F | R01-4 | 存在已发布/生效配置版本：不得装载 Demo 种子 | PASS | 双方言：存在 draft/生效配置版本 → SKIPPED_CONFIG_PRESENT 零写入；一致性检查 MISMATCH（提示使用 PLANT_CONFIG） |
| F | R01-5 | 运行配置不一致的启动反例：拒绝以 Demo 模式运行（真实进程） | PASS | 真实进程：空库正常初始化并优雅退出（0）；把 press01 规则改为现场版本后重启 → 非零退出 + 明确"Demo 运行配置不一致/规则版本不一致/请用 PLANT_CONFIG"，且不覆盖数据库 |
| F | R01-6 | 正式 PLANT_CONFIG 入口不受影响（真实进程 + 既有业务链路） | PASS | 真实进程：PLANT_CONFIG=plant.poc.json 正常启动（已加载配置、无 Demo 种子）、4 设备/7 点位、业务能力目录 ≥12 项可用 |

## 结论摘要

| 验收 | 结论 |
| --- | --- |
| 1. 4 设备 / 7 点位 ID 不变 | PASS（W1-1） |
| 2. 真 Modbus TCP 链路可由统一入口启动 | PASS（W1-4/W1-5） |
| 3. 重复启动不覆盖既有规则/配置 | PASS（W1-2/W1-3） |
| 4. 工作台可编辑/校验/保存/查询草稿 | PASS（W1-6/W1-7/W1-8/W1-9/W1-10） |
| 5. 非法模板/缺失绑定/权限不足/并发冲突拒绝 | PASS（W1-6/W1-7/W1-9） |
| 6. 草稿不影响运行态配置 | PASS（W1-7/W1-8/W1-9） |
| 7. 演示模式与现场验证状态区分 | PASS（W1-11 + 种子 metadata） |
| 8. PG/SQLite + 回归 | PASS（双方言 + 文末回归） |

## W2 依赖（W1 未实施）

- `config_version` 需增列 `effective_from_ms` / `effective_to_ms` / `approved_by` / `approved_at_ms` / `content_digest` / `simulation_mode`（迁移 016 候选）；
- 事件级来源列（`signal_event.source_mode` / `simulated`）用于回答历史事件来源（W1 仅登记缺口 `W1-EVENT-SOURCE-NOT-PERSISTED`）；
- 审批（B3 approver + `policy.publish`）与生效区间唯一性、仿真入口。