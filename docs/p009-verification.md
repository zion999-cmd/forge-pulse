# P009 验证记录（进行中，自动生成）

- 执行时间：2026-11-30T15:02:36.984Z
- 命令：`npm run verify:p009`
- 结果：**20/20 通过，0 失败**
- 分组：F01(4) · F02(4) · F03(3) · F04(3) · W4(6)
- **状态：P009 IN PROGRESS** —— 本文件按工作包持续累加；影子触发（W3）与权威切换（W5）矩阵尚未纳入

| 分组 | 编号 | 内容 | 结果 | 说明 |
| --- | --- | --- | --- | --- |
| F01 | F01-1 | PG 并发发布重叠区间：最多一个成功 | PASS | 并发 2 请求 → 成功 1，失败码 SNAPSHOT_OVERLAP，落库 1 行 |
| F01 | F01-2 | PG 相邻半开区间合法（不误报重叠） | PASS | [T,T+1000) 与 [T+1000,∞) 均成功 |
| F01 | F01-3 | SQLite 相邻半开区间合法、重叠被拒 | PASS | SQLite：相邻合法（2 行）、重叠 → SNAPSHOT_OVERLAP |
| F01 | F01-4 | 快照不可变：同 ID 不同内容被拒绝 | PASS | 同 snapshotId 不同内容 → SNAPSHOT_IMMUTABLE |
| F02 | F02-1 | watermark=null：运行不得为 COMPLETE | PASS | status=PROVISIONAL, finalizedThrough=null |
| F02 | F02-2 | watermark=null 不终结 within/missing-after 窗口 | PASS | within=UNKNOWN, missing-after=UNKNOWN, status=PROVISIONAL |
| F02 | F02-3 | 恢复可信 watermark 后才给出窗口结论 | PASS | watermark 恢复后：within=FALSE, missing-after=TRUE |
| F02 | F02-4 | 迟到 target 在可信 watermark 前到达 → within TRUE | PASS | target 于 T+3000 到达（≤deadline）→ within=TRUE |
| F03 | F03-1 | 同一实例重算：新 revision 追加、旧 revision 保留 | PASS | revision 行 4，身份 4 个 |
| F03 | F03-2 | latest revision 可确定性取得 | PASS | latest phase 数 = 2（两次查询一致） |
| F03 | F03-3 | 不同 Policy 的实例身份不冲突 | PASS | 策略数 2，派生身份 8 个（互不冲突） |
| F04 | F04-1 | Shadow 与 Replay 结果摘要一致（不受 mode/runId 影响） | PASS | resultDigest 相同（37998cd02ea6…），auditDigest 不同 |
| F04 | F04-2 | 输入或 watermark 变化会改变结果/审计摘要 | PASS | 输入增加事件 → resultDigest 与 inputDigest 均变化 |
| F04 | F04-3 | 相同事实不同 persist 不影响结果摘要 | PASS | persist 不改变工艺结果摘要 |
| W4 | W4-1 | v1 启动的周期跨 v2 边界仍归属 v1 | PASS | v1 周期跨边界闭合：owner=profile-mv-v1，status=complete |
| W4 | W4-2 | v2 起点后的新实例归属 v2，且不与 v1 重复 | PASS | 2 个周期分别归属 v1/v2，实例 ID 唯一 |
| W4 | W4-3 | 不支持引擎版本 → UNSUPPORTED_VERSION（不静默升级） | PASS | 旧引擎版本 → UNSUPPORTED_VERSION |
| W4 | R-1 | Process Replay 使用真实事实与同一内核，写 manifest v2 | PASS | Replay COMPLETE，事件 4，manifest_v2 已写入（digest b7992bb393ea…） |
| W4 | R-2 | Replay 输入漂移 → INPUT_DRIFT | PASS | 输入摘要不同 → INPUT_DRIFT |
| W4 | R-3 | Replay 只读边界：写 SQL 被数据库拒绝 | PASS | 只读事务写 → 数据库拒绝 |
