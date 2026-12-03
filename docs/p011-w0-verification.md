# P011 W0 验证记录（现状核查 / 契约冻结 / 复用边界）

- 执行时间：2026-12-03T17:08:02.616Z
- 命令：`npm run verify:p011.w0`
- 结果：**9/9 通过，0 失败**
- 环境：PG `forgepulse_test`（隔离 schema `p011w0_iso_23a869`，结束销毁）+ 临时 SQLite；**未触碰生产库/共享 public**；**W0 未新增迁移/表**
- 护栏：只读探测 current_database() → 严格 `forgepulse_test` → 才建 schema/迁移（探测 1、建 schema 1、迁移 2）
- 性质：**只读核查 + 隔离库链路证据**；未实施 W1–W5 任何产品功能

| 组 | 编号 | 内容 | 结果 | 说明 |
| --- | --- | --- | --- | --- |
| A | A0-1 | 默认 4 设备 / 7 点位稳定身份 + 三源（DEFAULT_EQUIPMENT / plant.poc / sim+collector）一致 | PASS | 4 设备/7 点位身份稳定；DEFAULT_EQUIPMENT、plant.poc.json、simulator.example.json、collector.example.json 四源一致（端口/unitId/点位）；模拟从站为真 ServerTCP；**W0-G1 复现**：无 simulation 标记（plant 顶层键=configVersion/createdAt/note/factories/workshops/lines/equipmentTypes/equipment/assignments/collectors/endpoints/channels/points/bindings/ruleDefinitions/ruleVersions/equipmentRuleBindings/roleBindings/phaseDefinitions，equipment 字段=equipmentId/equipmentTypeId/code/name/status） |
| A | A0-2 | 采集端真实协议接线：discrete-input 轮询 + 去抖 + 投递 /api/v1/ingest（非前端 Mock） | PASS | collector-01 → http://127.0.0.1:8090/api/v1/ingest，4 设备 DI 轮询（100ms/去抖 40ms，地址 0/1，activeLevel=1）；采集端为 modbus-serial 真客户端；Ingest 拒绝派生事件写入 |
| A | A0-3 | 真实链路证据：Modbus TCP 模拟从站 → Collector → HTTP Ingest → 事件落库 + 周期派生 | PASS | 真 TCP(15931/u1) → Collector(online, poll=DI-01) → HTTP Ingest → signal_event=6 / ingest_batch=5 → cycle_record=1（周期 801ms, ok） |
| A | A0-4 | Default 种子幂等可重复，但启动 upsert 会覆盖设备行（W0-G3 复现） | PASS | 种子幂等成立（4 行稳定，不重复生成）；**W0-G3 复现**：已有 rule_version=PRESS-RULE-APPROVED-v2 被启动 upsert 覆盖为 PRESS-RULE-v0.1-demo（updated_at_ms 改写）→ W1/W2 必须拆分"演示种子"与"生产配置"装载 |
| A | A0-5 | Dashboard 数据来源：W0 记录的"live 回退 mock"缺口已由 W3 闭合（默认 live、无回退） | PASS | 5 页面全部经 Provider 读取；factory 默认 mock 且 live 回退 mock（**W0-G4 复现**）；W0 文档已登记每页目标 API（health/events/cycles/status/facts）；页面未自行计算 OEE |
| A | A0-6 | 配置发布现状：W0 记录的三处缺口（RBAC/生效区间/仿真）已由 W2 闭合，结构自洽 | PASS | ConfigStore 具备 saveDraft/activate/rollback/list（事务内审计）；**W0-G5 复现**（actor=system:config-store、无认证）；**W0-G6 复现**（config_version 无 effective_from/to、approved_by/at、content_digest，无重叠保护）；**W0-G7 复现**（无 simulate 入口）；缺口矩阵 8 项齐备 |
| A | A0-7 | 复用入口核查：P007 编译 / P009 快照与权威 / P010 事实·OEE·Replay·能力 均存在且唯一 | PASS | 10 个复用入口全部存在；OEE 公式只在 W4、工艺编译只在 P007、采集只在 collector.modbus；business 目录仅调用不复制 |
| A | A0-8 | W0 契约文档完整性：W1–W5 API/权限/审计/错误码 + 迁移建议 + A01–A12 分工 | PASS | 契约文档含 W1–W5 章节、权限/审计/错误码、迁移建议 016（W0 记录为"建议、未实施"，W2 已实施）、A01–A12 分工、冻结边界；016/017/018 三条新增迁移（017 为未来发布计划前向补列、018 为集成收据/对账摘要），无 019+ |
| A | A0-9 | 冻结边界：derive.ts / W1–W4 / P009 / P010 未改动；016/017/018 为仅有的新增迁移且仅前向新增 | PASS | W0 期间未新增迁移/表；012–015 迁移保留；derive/W4/P009 表结构特征未变 |

## 核查结论摘要

| 项 | 结论 |
| --- | --- |
| 数据链路 | **协议真实、数据模拟**成立：modbus-serial ServerTCP 模拟从站（真 MBAP/TCP）→ 正式 Collector（DI 轮询/去抖）→ 正式 Ingest（拒绝派生事件写入）→ W1 派生 → PG |
| 默认设备 | 4 设备 / 7 点位 ID 稳定；DEFAULT_EQUIPMENT、plant.poc.json、simulator/collector 配置四源一致（端口/unitId/点位） |
| Dashboard | **全部 5 页面仍走前端 Mock provider，live 分支回退 mock** → A04 未满足（W0-G4） |
| 配置发布 | P004 ConfigStore 具备草稿/生效/回滚+同事务审计，但 actor 硬编码、无 RBAC/生效区间/重叠保护/仿真 → W0-G5/G6/G7 |
| 种子 | upsert 幂等（不重复生成），但**每次启动覆盖已存在设备行** → W0-G3 |
| 复用 | P007 编译、P009 快照/权威、P010 事实/OEE/Replay/能力入口齐全且唯一（无第二套算法） |
| 边界 | W0 零迁移、零表变更、未改 derive/W1–W4/P009/P010 |

## W1–W5 进入条件（未满足前不实施）

1. 架构侧批准 §4.1 的最小方案（`config_version` 扩展 + 迁移 016 候选）；
2. 架构侧裁决 D-C-1（策略发布入口最小整合）与演示/生产配置分离判据；
3. 本报告中 W0-G1…W0-G8 逐项分配到 W1/W2/W3 并确认验收分工（A01–A12）。
