# P005.3 验证记录（Observability / Replay / Recovery）

- 执行时间：2026-12-01T11:36:38.943Z
- 结果：**26/26 项通过**
- 复现命令：`npm run verify:p005.3`
- 环境：真实 PostgreSQL 16（forgepulse_test）+ 真实子进程 API + 真实 Collector/Queue

| ID | 用例 | 结果 | 证据 |
| --- | --- | --- | --- |
| O1 | 结构化日志：字段完整、错误分类正确、敏感信息被脱敏 | 通过 | 3 条日志，字段完整；错误分类 DB_UNAVAILABLE(retryable)；敏感值已脱敏 |
| O2 | 跨组件关联：requestId 贯穿 HTTP/摄入/批次，响应头回传 | 通过 | requestId=rid-p0053-1 贯穿 http.request → ingest.persisted（batchId=batch-p0053-1） |
| O3 | Collector 指标：轮询失败、队列积压与恢复可观测 | 通过 | 投递失败 → 队列保留 1 条、retry=1、unacked=1；轮询失败 2/2 |
| O4 | 数据库异常：只读越权被拒绝且可分类定位 | 通过 | 写操作被拒绝（cannot execute CREATE TABLE in a read-on…），分类 DB_TX_FAILED，指标 dbQueryFailed=1 |
| O5 | 无采集健康记录 → unknown（不伪造 online/good），采集后转 known | 通过 | 无记录 → unknown/unknown（acquisition.ok=false）；摄入后 known；断线后 offline/unhealthy |
| R1 | 相同输入重复 Replay：报告摘要与结果指纹完全一致 | 通过 | 两次 Replay digest=82634b865f4494e5，周期指纹一致（2 个周期） |
| R2 | Replay 使用历史规则版本，不漂移到当前版本 | 通过 | 规则版本 PRESS-RULE-v1 / PRESS-RULE-v2；与线上周期完全匹配（2） |
| R3 | 规则 A/B 对照：差异明确且原始事实不变 | 通过 | v1/v2 差异 1 项（status: anomaly → ok）；事实未变 |
| R4 | 跨通信缺口的 Replay：不虚构完整周期 | 通过 | 缺口周期 1 个 → incomplete/bad（未虚构 ok 周期） |
| R5 | 乱序事件输入：规范排序后结果与顺序输入一致 | 通过 | 顺序/乱序输入指纹一致（354cd05c076095c0） |
| R6 | Replay 隔离：不改事实/派生/状态，也不发布 SSE | 通过 | 事实/派生/状态逐字节不变；SSE published=0 未增加 |
| R9 | Verify 不一致：作业 completed 但验证标记 inconsistent | 通过 | 干净→consistent；篡改线上周期→completed 但 verification=inconsistent（1 处差异） |
| R10 | 按既有 Manifest 重放：合法补录后检测 INPUT_DRIFT 且不覆盖原记录 | 通过 | 补录后 drift=true（8 → 9）；新记录 INPUT_DRIFT；原记录 reportDigest 不变 |
| R11 | Compare 仅单设备：多设备拒绝、快照顺序不影响结果 | 通过 | 多设备 → failed/REPLAY_INVALID_REQUEST；单设备差异 1 项（status），顺序颠倒结果一致且全部来自 press03 |
| R7 | Replay 失败：状态、错误码与证据均落库 | 通过 | 未知规则版本 → failed/REPLAY_INVALID_REQUEST；超范围 → REPLAY_RANGE_TOO_LARGE |
| R8 | ACK 丢失后重投：事实与周期保持幂等 | 通过 | 首投 inserted=4；重投 duplicates=4；事实 4 条、周期 1 个不变；账本 2 条 |
| A1 | 配置审计：生效/回滚可追溯；审计写入失败阻止生效 | 通过 | 审计 3 条（draft/activate/rollback，actor=system:*）；审计失败 → 生效被阻止，状态仍为 draft |
| A2 | 回滚产生独立 config.rollback 审计（from/to 真实版本），审计失败则整体失败 | 通过 | 回滚审计 from=rb-v2 → to=rb-v1；审计失败 → 回滚报错且激活版本仍为 rb-v1 |
| L1 | 生命周期：启动→摄入→SIGTERM 优雅停机→重启后状态一致 | 通过 | SIGTERM 退出码 0（含停机日志）；重启后周期 1 个、readiness ok |
| R12 | Compare 重跑：参数从 Manifest 恢复；旧记录缺参数时报不可复现 | 通过 | 参数持久化 v1/v2 → 重跑结果一致；缺参数的旧记录 → REPLAY_NOT_REPRODUCIBLE（不猜测） |
| R13 | 受控并发补录：replayFromManifest 全路径复用同一事件快照 | 通过 | replayFromManifest 全路径：补录后库中 9 条，仍按快照 8 条计算且摘要一致 |
| R14 | Verify 只校验请求设备：快照含其它设备也不得参与 | 通过 | 快照含 press01（1 个周期）但仅校验 press03：replayCycles=2，verification=consistent |
| R15-1 | 计算调用点故障仍保存输入快照（边界：非计算器内部异常）：重跑不误判漂移并能完成 | 通过 | 失败记录保留 8 条/摘要；重跑 drift=false 且 completed；原失败记录未被覆盖 |
| R15-2 | 快照建立前的失败 → REPLAY_SNAPSHOT_UNAVAILABLE（不误报漂移） | 通过 | 无快照失败 → 重跑 REPLAY_SNAPSHOT_UNAVAILABLE；未误报 INPUT_DRIFT |
| R16-calc | calculatorVersion 不一致：拒绝复现、不读事件、原 Manifest 不变 | 通过 | calculator 版本不一致 → REPLAY_NOT_REPRODUCIBLE，未读事件（0 次读取），原 Manifest/reportDigest 未变 |
| R16-order | orderingVersion 不一致：拒绝复现、不读事件、原 Manifest 不变 | 通过 | ordering 版本不一致 → REPLAY_NOT_REPRODUCIBLE，未读事件（0 次读取），原 Manifest/reportDigest 未变 |

> 说明：本记录覆盖日志/指标/关联/Replay 确定性/隔离/失败/审计/生命周期；
> 现场硬件、长稳与跨主机时钟偏差仍未验证（见 Handoff 风险清单）。