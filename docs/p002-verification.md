# P002 最小可运行验证记录

- 执行时间：2026-11-29T11:13:29.899Z
- 数据库方言：sqlite（SQLite，与 PostgreSQL DDL 表/列一致）
- 结果：**25/25 项通过**
- 复现命令：`npm run verify:p002`

## 用例明细

| ID | 用例 | 结果 | 证据 |
| --- | --- | --- | --- |
| S1 | PostgreSQL 与 SQLite DDL 表/列一致（防结构漂移） | 通过 | 35 张表、306 列一致 |
| S2 | 迁移可重复执行（幂等）且表结构就绪 | 通过 | 35 张表就绪 |
| S3 | 设备与点位主数据入库（3 压力机 + 1 焊机） | 通过 | equipment=4, signal_point=7, rule_definition=2 |
| E1 | 压力机正常序列 → 1 个周期，下压段 = 到底 − 起点 | 通过 | #1 1200ms, 证据 4 条 |
| E2 | 压力机阶段区间落库（pressing → bottom → returning） | 通过 | 3 段：returning → bottom → pressing |
| E3 | 压力机缺“到底”→ 不完整周期 + PRESS_NO_BOTTOM | 通过 | 不完整周期 #2，异常 PRESS_NO_BOTTOM |
| W1 | 焊弧上升沿→下降沿 = 焊接时长 | 通过 | 800ms / 焊弧有效 |
| W2 | 超限焊弧 → 时长异常 + WELD_ARC_OUT_OF_RANGE | 通过 | 2600ms → 焊接时长超过上限 1500ms |
| I1 | 重复投递同一批事件 → 0 新增，派生结果不变 | 通过 | 6 条全部识别为重复 |
| I2 | 乱序投递 → 重算结果与顺序投递一致 | 通过 | 4 条乱序后结果一致 |
| I3 | 同一输入重复计算 → 结果逐字节一致 | 通过 | 确定性校验通过（2 个周期） |
| I4 | 进程重启（重开数据库连接）后重算结果一致 | 通过 | 2 个周期在重启后一致 |
| I5 | 分批投递与单批投递结果一致（独立库对比） | 通过 | 14 条 / 8 批 vs 单批 → 7 个周期一致 |
| C1 | 通信中断 → 状态未知 + 质量 bad + 缺口记录（无虚构周期） | 通过 | 缺口 1764000400500→1764000405000（comm-loss），恢复后在线 |
| C2 | 断线期间仅标记缺口，不生成任何动作事件 | 通过 | 缺口内 0 条虚构信号 |
| P1 | 60 分钟 Mock 历史全量摄入与重算（4 台设备） | 通过 | 6214 条事件 / 1754 周期 / 1489ms |
| A1 | GET /api/v1/equipment 返回 4 台设备与点位映射 | 通过 | 4 台，press01 点位 DI-01/DI-02 |
| A2 | GET /equipment/{id}/state 返回实时状态与 DI 电平 | 通过 | phase=idle, quality=bad |
| A3 | GET /api/v1/events 分页 + ISO 时间 + 过滤 | 通过 | 游标 5+5 条，无重复 |
| A4 | GET /cycles 返回周期与指标定义版本 | 通过 | 3 个周期，定义版本 arc-duration@1 |
| A5 | GET /phases 与 /metrics 契约完整 | 通过 | phases=5, metrics=arc-duration/press-action |
| A6 | GET /health 返回采集健康与缺口 | 通过 | 4 条；press01 quality=bad |
| A7 | GET /export/events 返回 CSV（BOM + 表头） | 通过 | 6230 行，header=observed_at,equipment_id,equipment_name,kind,cha… |
| A8 | 错误语义：404 / 400 range_too_large / 400 cursor | 通过 | 404/not_found、400/range_too_large、400/invalid_argument |
| A9 | SSE /api/v1/stream 建立并推送 hello/heartbeat | 通过 | hello 事件到达 |

## 落库统计

| 表 | 行数 |
| --- | --- |
| equipment | 4 |
| signal_point | 7 |
| signal_event | 6228 |
| system_event | 2 |
| process_phase | 6220 |
| cycle_record | 1754 |
| data_gap | 1 |
| ingest_batch | 10 |
| equipment_state | 4 |
| acquisition_health | 4 |
| rule_definition | 2 |

## 覆盖对照（提案 §10）

| 提案要求 | 对应用例 |
| --- | --- |
| 压力机两信号正常事件序列 | E1 / E2 |
| 对焊机焊弧上升沿与下降沿 | W1 / W2 |
| 通信中断及数据质量变化 | C1 / C2 |
| 重复事件幂等处理 | I1 |
| 服务/计算任务重启后结果一致 | I4 |
| 同一事件序列重复计算得到相同结果 | I3 |
| 最小持久化（Schema/迁移/查询） | S1 / S2 / S3 / A1–A9 |
| 乱序事件处理 | I2 |
| 分批与单批一致性 | I5 |
