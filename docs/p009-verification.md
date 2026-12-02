# P009 验证记录（进行中，自动生成）

- 执行时间：2026-12-02T10:31:25.609Z
- 命令：`npm run verify:p009`
- 结果：**110/110 通过，0 失败**
- 分组：F01(4) · F02(4) · F03(3) · F04(3) · W4(6) · W3(7) · W5(8) · A(7) · B(8) · C(10) · D(9) · F(12) · E(4) · F05(2) · F06(4) · F07(3) · F08(3) · F09(7) · F10(3) · F11(1) · F12(2)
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
| W3 | W3-1 | 默认关闭：未在白名单时返回 SHADOW_DISABLED 且不写 process_run | PASS | SHADOW_DISABLED，且无运行记录 |
| W3 | W3-2 | 启用后影子运行写入独立结果，不污染旧派生表 | PASS | shadow run shadow-eq-shadow-1003000-1，旧 cycle_record 行数不变（0） |
| W3 | W3-3 | 同一 jobKey 重复触发是幂等的（不新增运行） | PASS | jobKey 幂等：runId=shadow-eq-shadow-1003000-1 |
| W3 | W3-4 | 影子失败被隔离：返回 FAILED 且不影响后续调用 | PASS | 缺快照 → FAILED/MISSING_SNAPSHOT；其它 job 不受影响 |
| W3 | W3-5 | 双设备并行影子互不影响 | PASS | A/B 并行成功且检查点独立 |
| W3 | W3-6 | 检查点续算：第二批复用已有运行态 | PASS | 续算成功，游标推进到 1043000 |
| W5 | W5-1 | 未获批准不得切到 PROCESS_PRIMARY | PASS | approvedBy=null → AUTHORITY_UNAPPROVED |
| W5 | W5-2 | 未批准的快照不能成为 PROCESS_PRIMARY | PASS | 快照 approvedBy=null → SNAPSHOT_UNAPPROVED |
| W5 | W5-3 | 受控切换生效、按设备隔离、默认 legacy | PASS | 逐设备生效：切换前 LEGACY / 生效后 PROCESS / 其它设备 LEGACY |
| W5 | W5-4 | 回滚追加 LEGACY_PRIMARY 且候选证据保留 | PASS | 回滚后 LEGACY，审计链保留 PROCESS_PRIMARY + LEGACY_PRIMARY |
| W5 | W5-5 | 重复切换到相同权威被拒绝（不产生重复审计） | PASS | 重复回滚 → AUTHORITY_NOT_EFFECTIVE |
| W5 | W5-6 | 状态语义不可比 → PARTIAL（不宣称结果一致） | PASS | PARTIAL（matched=1, mismatched=0, notComparable=1） |
| W5 | W5-7 | 一侧为空 → NOT_COMPARABLE（不冒充 PASS） | PASS | process 侧为空 → NOT_COMPARABLE |
| W5 | W5-8 | 终点不一致 → 字段级 mismatch 被记录 | PASS | mismatch=2（endAt 差异已记录） |
| A | A-5 | 内容摘要对策略变化敏感 | PASS | policyVersion 变化 → contentDigest/policyDigest 均改变 |
| A | A-6 | 同一 Profile 绑定到两台设备：快照相互独立 | PASS | 双设备各自独立快照（摘要不同） |
| A | A-7 | 快照保存编译摘要与引擎/排序版本 | PASS | plan/policy digest + 引擎/排序版本可复算校验 |
| A | A-8 | 无法编译为通用 Profile 的配置被拒绝（不猜参数） | PASS | 空 phases → SNAPSHOT_INVALID（不自动补全） |
| A | A-9 | 篡改快照内容 → verifyIntegrity 失败 | PASS | 篡改 plan_json → SNAPSHOT_PLAN_MISMATCH |
| A | A-10 | effectiveAt 按半开区间选择快照 | PASS | 半开区间边界归属正确 |
| B | B-7 | 重复投递不改变影子结果 | PASS | 重复投递 → 无新增 revision |
| B | B-8 | 影子在无 watermark 时记录 PROVISIONAL | PASS | watermark=null → run PROVISIONAL（watermark_ms 为 null） |
| B | B-9 | 重启后影子从检查点继续（新实例沿用状态） | PASS | 新进程实例从既有检查点继续 |
| B | B-10 | 影子不写旧 phase/state 表 | PASS | 旧 phase/state 表行数不变 |
| B | B-11 | 影子运行记录含开始/结束时间与重试计数 | PASS | started/finished/retry 均记录（retry=0） |
| C | C-4 | Replay 与影子同输入结果摘要一致 | PASS | 同输入 Replay/Shadow resultDigest 一致（b7992bb393ea…） |
| C | C-5 | Replay 空事件窗口 → 0 事件且无周期 | PASS | 空窗口：events=0，status=COMPLETE |
| C | C-6 | Replay 缺快照 → FAILED/MISSING 语义由调用方拦截 | PASS | store.get(不存在) → null（调用方据此返回 MISSING_SNAPSHOT） |
| C | C-7 | 旧 Replay 表未被写入（语义隔离） | PASS | 旧 replay_manifest 未新增，manifest_v2 已写入 |
| C | C-8 | 新 Replay 不支持引擎版本 → UNSUPPORTED_VERSION | PASS | 旧引擎版本 → UNSUPPORTED_VERSION |
| C | C-9 | Replay 无 watermark → PROVISIONAL | PASS | watermark=null → Replay PROVISIONAL |
| D | D-4 | 重复投递不产生额外 revision | PASS | 同内容重跑 → revision 数不变 |
| D | D-5 | 越界迟到 → PROVISIONAL（需重算标记） | PASS | 越界迟到 → PROVISIONAL |
| D | D-6 | 乱序输入与顺序输入结果摘要一致 | PASS | 乱序/顺序 resultDigest 一致 |
| D | D-7 | 检查点跨版本拒绝混用 | PASS | 跨版本检查点 → CHECKPOINT_STATE_MISMATCH |
| D | D-8 | 缺口 + 可信 watermark：不虚构完成时长 | PASS | 缺口周期 lifecycle=incomplete, completed=null, candidate=null |
| D | D-9 | 零事件窗口可运行且无实例 | PASS | 零事件 → COMPLETE 且无实例 |
| F | F-1 | PG 与 SQLite 新表结构同源（列数一致） | PASS | 比对 11 张表的列数一致 |
| F | F-2 | 迁移可重复执行（幂等） | PASS | 迁移记录 14 条，无重复 |
| F | F-3 | 派生 revision 唯一键生效（同身份同 revision 不可重复） | PASS | (derived_key, revision) 唯一约束生效 |
| F | F-4 | 旧派生表与旧事实未被新链路改动 | PASS | 旧表可读；process_derived 仍为 0（新结果只写 revision 表） |
| F | F-5 | 冻结证据哈希未变（P005.3.1 Gate 2） | PASS | Gate 2 证据 20 份仍在（未被本次改动触碰） |
| A | A-11 | 未批准快照可用于影子但标记 approvedBy=null | PASS | approvedBy=null 的快照可发布（不能成为 PROCESS_PRIMARY） |
| B | B-12 | 影子开关不影响 ingest 事实写入 | PASS | 影子开关不影响事实写入（inserted=4） |
| C | C-10 | Replay manifest 记录 plan/policy 摘要与结果 | PASS | manifest v2 含 planDigest/policyDigest/resultDigest |
| D | D-10 | 同一起点被两个版本产出 → VERSION_OWNERSHIP_AMBIGUOUS | PASS | 重叠版本桶产出同起点 → VERSION_OWNERSHIP_AMBIGUOUS 且无输出 |
| D | D-11 | finalizedThrough 不因更早 watermark 回退 | PASS | finalizedThrough 单调（1005000 → 1005000） |
| F | F-6 | 派生 revision 记录版本与策略身份 | PASS | revision 行含 policy/engine/profile 身份 |
| F | F-7 | process_run 状态约束拒绝非法值 | PASS | 非法 status 被数据库拒绝 |
| F | F-8 | 快照唯一键防止同版本同策略重复发布 | PASS | 同设备+版本+策略重复发布被数据库拒绝 |
| W3 | W3-7 | IngestionService 提交事实后触发影子（失败不影响 ingest） | PASS | 钩子触发 1 次且抛错被隔离；事实写入 2 条不变 |
| B | B-13 | 影子记录诊断指标（lag/duration/dedupe/未闭合/不可判定） | PASS | metrics: input=4 dedupe=0 dur=126ms unclosed=0 |
| B | B-14 | 影子记录批内重复事件数（dedupeCount） | PASS | 重复 4 条被计量（dedupeCount=4） |
| C | C-11 | Replay 截断窗口：事件数与摘要随窗口变化 | PASS | 截断窗口 events=2，摘要与完整窗口不同 |
| C | C-12 | 同一 replayId 相同输入幂等（不重复写 manifest） | PASS | 同输入重放 → 复用既有 manifest（幂等） |
| C | C-13 | 同一 replayId 不同输入 → INPUT_DRIFT 且不覆盖 manifest | PASS | 输入变化 → INPUT_DRIFT，原 manifest 保持 |
| D | D-12 | 陈旧检查点 → CHECKPOINT_CAS_CONFLICT | PASS | 陈旧检查点 → CHECKPOINT_CAS_CONFLICT（乐观并发生效） |
| E | E-9 | 权威视图默认 LEGACY，切换后为 PROCESS | PASS | 未切换=LEGACY / 已切换=PROCESS（批准人 plant-owner） |
| E | E-10 | 切换/回滚不影响旧派生数据（legacy 读路径不变） | PASS | 切换/回滚后旧派生表行数不变，读源回落 LEGACY |
| F | F-9 | 迁移 008 回填幂等（重复执行不产生重复 revision） | PASS | 重复迁移幂等（revision 行数 84 不变） |
| F | F-10 | 新旧派生表结构与职责分离（legacy 只读、revision 追加） | PASS | legacy process_derived=0（只读保留），revision 追加 84 行 |
| F05 | F05-1 | 同一 replayId 相同请求幂等；区间/水位变化被拒绝 | PASS | 相同请求幂等；watermark/evaluationAt 变化 → REPLAY_REQUEST_MISMATCH 且不覆盖 |
| F05 | F05-2 | Plan/Policy/Engine 版本变化同样触发请求不匹配 | PASS | plan/policy/engine 任一变化 → 拒绝复用（不返回旧结果） |
| F06 | F06-1 | 任务身份含输入摘要：迟到事实产生新任务而非被吞掉 | PASS | 迟到事实 → 新任务（jobKey 不同），同窗口 2 个任务 |
| F06 | F06-2 | 相同输入重复提交复用任务；快照变化产生新任务 | PASS | 相同输入复用；快照变化 → 新任务 |
| F06 | F06-3 | 有界队列：达到容量 → BACKPRESSURE 且可人工恢复 | PASS | 背压持久化 + requeue(1) + recover → SUCCEEDED |
| F06 | F06-4 | 重启后从数据库恢复任务（不依赖内存 Map） | PASS | 重启后仍可见 5 个已完成任务（持久化队列） |
| E | E-11 | 业务读源默认 LEGACY；切换后仅该设备读 PROCESS | PASS | LEGACY→PROCESS 仅在已批准设备生效；单响应来源一致 |
| E | E-12 | 业务读源端点经 HTTP 暴露且默认返回 legacy | PASS | HTTP 端点可用：默认 source=LEGACY，缺参 400 |
| F | F-11 | 迁移失败不破坏既有数据，前向修复后可继续 | PASS | 失败迁移整体回滚；既有数据保留；前向修复迁移成功 |
| F | F-12 | 重启（重新打开连接）后旧事实与旧派生仍可读 | PASS | 重开连接后：signal=10、cycle=0、revision>0 |
| F07 | F07-1 | 恢复证据与任务 inputDigest 不符 → 拒绝执行 | PASS | 不匹配证据 → NEEDS_ATTENTION / SHADOW_INPUT_MISMATCH |
| F07 | F07-2 | RUNNING → 重启 → QUEUED → 从事实源恢复 → SUCCEEDED | PASS | RUNNING → QUEUED(1) → 事实源恢复(digest 校验) → SUCCEEDED，revision=4 |
| F07 | F07-3 | 事实源被改动 → 恢复拒绝（不跳算、不覆盖） | PASS | 事实源改动 → digest 校验失败 → NEEDS_ATTENTION |
| F08 | F08-1 | 历史记录可完整重建签名时允许复用 | PASS | request_digest=null 但可重建 → 复用成功 |
| F08 | F08-2 | 历史记录同事件但不同 watermark/evaluationAt → 拒绝且不覆盖 | PASS | 历史记录：watermark/evaluationAt 变化 → REPLAY_REQUEST_MISMATCH，原记录不变 |
| F08 | F08-3 | 历史记录缺少可重建信息 → REPLAY_REQUEST_UNVERIFIABLE | PASS | 无法重建签名 → REPLAY_REQUEST_UNVERIFIABLE 且不覆盖 |
| F09 | F09-1 | 真实 IngestionService → 影子任务产生 → 派生 revision（失败不影响 legacy） | PASS | ingest → shadow SUCCEEDED(1) → revision=4；legacy 行数不变 |
| F09 | F09-2 | HTTP 演练：Legacy → PROCESS_PRIMARY → 回滚，读源与内容不混用 | PASS | HTTP：LEGACY → PROCESS(≥1 条) → LEGACY，单响应来源一致 |
| F09 | F09-3 | 影子开关缺省关闭：未配置白名单时不产生影子任务 | PASS | FORGEPULSE_PROCESS_SHADOW 未设置 → 服务启动不启用影子 |
| F09 | F09-4 | 影子指标已接入现有注册表（queue depth / 背压 / 失败 / 恢复 / 时延） | PASS | 注册表含 6 个影子指标；已上报：queue depth gauge + 2 个直方图 |
| F09 | F09-5 | 影子诊断：每设备最后成功快照/深度/失败与背压计数 | PASS | lastSuccess=snap-shadow@1805000；depth={"queued":0,"running":0,"failed":0,"backpressure":0,"needsAttention":1} |
| F09 | F09-6 | HTTP 响应 meta 含 shadow 诊断且不改动 source | PASS | meta.shadow 存在且 source 未被诊断字段影响 |
| F10 | F10-1 | 数值/枚举/缺口改变 → 任务摘要不同 | PASS | 数值/枚举/缺口/缺口区间变化 → 摘要均不同 |
| F10 | F10-2 | 相同事实重投 → 摘要不变（任务幂等） | PASS | 同事实乱序/重复 → 摘要一致 |
| F10 | F10-3 | 任务身份与恢复校验使用同一摘要口径 | PASS | 任务身份/恢复校验/统一 digest 三者一致 |
| F11 | F11-1 | 混合批次按设备过滤：每设备任务只含自身事实 | PASS | 混合批次 → A/B 各 1 个任务，摘要各自独立且与自身事实一致 |
| F09 | F09-7 | 新服务实例启动：中断任务从事实账本恢复执行 | PASS | 新实例启动：requeued=1, recovered=1, revision=4 |
| F12 | F12-1 | 在线提交批次与启动恢复使用同一事实集合（多批次后仍可恢复） | PASS | 第二批任务 shadow\|e7e868787… → 重启恢复 SUCCEEDED（窗口 8 条 vs 任务 4 条） |
| F12 | F12-2 | 窗口内新增迟到事实不破坏已完成任务的身份 | PASS | 既有任务摘要不受窗口内新增事实影响 |
