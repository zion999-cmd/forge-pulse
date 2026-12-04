# P011 W5 验证记录（软件全链路验收 A01–A12）

- 执行时间：2026-12-04T17:30:55.229Z
- 命令：`npm run verify:p011.w5`
- 结果：**PASS 18 / FAIL 0 / BLOCKED 0 / NOT VERIFIED·DEFERRED 1**（共 19 项）
- 运行指纹：`f541c17252cac337`（由本次运行结果计算）
- 环境：隔离临时目录（SQLite）+ PG `forgepulse_test`（隔离 schema `p011w5_iso_f2c2f0`）+ 真实 API/Collector/Sim 子进程 + 真实 Modbus TCP 从站 + 真实 Chromium（如可用）

> **声明**：本记录验证**软件能力**（协议真实、输入模拟、结果由正式后端计算）；
> **不代表**旧设备现场信号准确性、工艺口径或现场验证已通过。事件实际来源在无持久化证据时保持 UNKNOWN。

| 组 | 编号 | 内容 | 结果 | 说明 |
| --- | --- | --- | --- | --- |
| A | A01 | 默认 Demo 种子幂等且不覆盖既有配置（W0-G3 回归） | PASS | 首次 SEEDED 4 台；改规则/名称后二次 SKIPPED_NON_EMPTY（零写入）；rule_version/name/updated_at 全部保持；一致性检查 MISMATCH（可诊断） |
| A | A02 | 四台设备真实 Modbus TCP 软件链路（4 设备/7 点位/事件/周期/规则版本） | PASS | 真实链路：5 台设备（默认 4 + 第三类）、默认点位 7、事件入库、后端周期 1 条（含规则版本）；协议为真 Modbus TCP，输入为软件从站 |
| A | A03 | 数据可信性：模拟输入 / 协议真实 / 事件实际来源 UNKNOWN / 现场未验证 | PASS | 配置期= SIMULATION、fieldVerified=false（独立）、事件实际来源=UNKNOWN（无持久化证据，禁止由配置反推）；事件表无来源列，界面徽标如实展示"模拟数据 · 真实 Modbus TCP · 未经现场验证" |
| A | A11 | 模拟与未来现场使用同一采集/业务契约（切换 dataSource 不换实现） | PASS | SIMULATION/FIELD 仅声明不同，共用 4 个正式端与同一 Provider/入站契约；仿真复用通用编译与派生入口（无按类型分叉算法） |
| B | A05 | 设备与工艺配置无需改源码即可管理（校验→草稿→审批→发布→API 生效） | PASS | 改名通过 校验→草稿→独立审批→发布 全链路；运行配置切换 1 次、数据库投影同步（press02.name=压力机 02（W5 配置改名）），未改任何源码 |
| B | A06 | 仿真与正式执行语义一致且历史可复核（只读、确定性） | PASS | 仿真复用 P004 编译 + 通用派生 + P009 版控执行（persist=false/readOnly）；两次摘要一致；正式 cycle_record 0 行（未污染） |
| B | A07a | 审批 / 未来生效 / 职责分离（未来计划不改变运行版本） | PASS | 自批被拒（职责分离）、审批通过、未来计划登记（PENDING_EFFECTIVE，运行版本不变：poc-v1-w5） |
| B | A07b | 回滚：正常回滚形成新历史；冲突回滚拒绝且不改历史 | PASS | 正常回滚：生成新版本 6967dc05（origin=rollback、来源=561bf18d、携带原审批证据），历史仅 +1 且旧版本内容/区间不变；冲突回滚（基线过期）→ CONFIG_RELEASE_STALE_BASE，历史与生效版本完全不变 |
| B | A09 | 第三类设备：配置接入 + 真实协议采集 + 通用工艺内核执行（persist:false，非正式持久化） | PASS | 第三类设备经纯配置接入：编译 kind=unclassified、ruleImplemented=false（不强制归类、不新增算法）；真实 Modbus TCP 事件 10 条入库、通信 online、点位 2；通用 P007 编译 + P009 版控执行（**persist:false 的内核执行**）产出 phases=2/cycles=2 且摘要确定；界面映射为 unconfigured、legacy 周期 0（UNSUPPORTED，不伪造）。**边界：正式运行配置中的自动执行与 Dashboard 周期展示未验证（见 A09b）**（kind=unclassified/ruleImplemented=false；events=10/comm=online；process=PROVISIONAL/phases=2/cycles=2；legacyCycles=0/unconfigured） |
| B | A09b | 第三类设备的正式持久化执行链路核查（未接入即如实标注 NOT VERIFIED/DEFERRED） | DEFERRED | DEFERRED: 正式持久化执行链路核查：washer01 无 process_snapshot / process_run / process_authority / process_derived（均 0），生效 config_version 的 process_profile_json 为 null，legacy cycle_record 为 0 —— **结论：通用内核执行已验证；第三类设备的正式自动执行与 Dashboard 周期展示 NOT VERIFIED / 尚不支持（DEFERRED）**，未以 persist:false 的测试执行冒充正式业务周期 |
| C | A08 | 人工业务事实 DRAFT → 独立确认 → OEE readiness（不虚构指标） | PASS | DRAFT → 自确认被拒（职责分离）→ 独立确认成功；OEE 评价在缺计划/质量/班次事实时返回 METRIC_WINDOW_INVALID，readiness=["INSUFFICIENT_DATA","INSUFFICIENT_DATA","INSUFFICIENT_DATA","INSUFFICIENT_DATA"]（无 READY、无伪造数值） |
| C | A10 | Mock 外部 HTTP：导入 → 幂等 → 确认 → 差异对账（含越权排除） | PASS | MES Mock（真 HTTP）导入 2 条 → DRAFT；重复投递全部 IDEMPOTENT_REPLAY；独立确认成功；对账 {"REVISED":1,"PENDING_CONFIRMATION":1}（收据 4 条，无越权排除） |
| C | A04 | Dashboard 与正式业务 API 一致（真实浏览器 + 真实 API） | PASS | 真实浏览器（Chromium 151.0.7922.34，live 模式，标题"宇翔设备运行数据采集系统 · Dashboard"，正文 2949 字符，截图 /tmp/p011-w5-a04.png）：页面渲染 PRS-01/Press 设备卡、无离线横幅、无运行时异常；API 返回 5 台设备（含第三类 washer01），页面通过同一 Provider 读取 |
| D | A12a-1 | 采集中断：按既有陈旧策略得到明确陈旧/离线诊断；恢复后心跳与质量恢复 | PASS | 基线心跳 1796405286101（周期心跳自然产生）→ 停 Collector；+3s 未出现通信/陈旧诊断（quality=uncertain，下压已持续 3.90 s，超过规则上限 2400）；45564ms 后按既有 staleSignalMs=45000 得到 quality=bad（原因：超过 45000 ms 未收到通信心跳，数据可能已过期…）；停止后心跳冻结在 1796405286101（两次读取一致）；重启 Collector 后心跳推进到 1796405335349 且 quality=good。（说明：基线心跳由采集端周期成功心跳自然产生，全程未重启 Collector） |
| D | A12a-2 | 配置运行态：已授权主体必须 200 且字段可核对；未认证/无权限必须拒绝 | PASS | 已授权主体：200，来源=PLANT_CONFIG、版本=poc-v1-w5、dataSource=SIMULATION/verified=false、collector=NOT_APPLICABLE、规则版本 5 条；未认证 401、无权限 403 |
| D | A12a-3 | 审计故障：同一业务身份下提交失败且无事实/审计/修订残留 | PASS | 唯一身份 w5r01-2d0269ec-472…：审计表不可写 → 提交失败（BUSINESS_AUDIT_FAILED）；源引用/幂等键/载荷均无事实行、无成功审计、无修订链记录，事实与审计总数前后一致（5） |
| D | A12b-1 | 周期心跳：连续采集 ≥2×staleSignalMs 无误报陈旧、心跳持续推进、不产生业务副作用 | PASS | 连续采集 100s（≥2×staleSignalMs=45000ms），采样 20 次全部无心跳陈旧/离线；通信心跳自然推进 9 次（comm 事件 +50，未重启 Collector）；窗口内信号事件 1501 条（= 真实电平跳变 1501、快照 0）、周期 +335（≤ 跳变数，心跳不产生业务副作用） |
| D | A12b-2 | 周期心跳幂等：同一心跳重复投递不形成重复事件、不改派生结果 | PASS | 心跳 s01-1796405436886-online：首次 inserted=1，重复投递 inserted=0/duplicates=1；comm 事件净增 1 行、周期净增 0；幂等键=press01\|comm\|1796405436886\|online |
| D | A12b-3 | 从站断线：心跳停止推进并及时陈旧；从站恢复后心跳恢复 | PASS | 从站断线（停止 5 个 Modbus 从站）→ 1415ms 后得到 quality=bad（Modbus TCP 通信中断，界面展示的是最后一次已知状态…）；诊断达成后心跳冻结在 1796405446382（4s 内两次读取一致）；从站恢复 → 心跳推进到 1796405452020、commStatus 恢复（quality=uncertain）；断线期间未产生任何成功心跳（不伪造健康） |

## 全链路

```
配置（PlantConfig，无需改源码）→ 真实 Modbus TCP 软件从站 → 正式 Collector
  → 正式 Ingest → 事件账本 → 工艺派生（P002/P004/P007/P008/P009）
  → 业务事实（P010 W7-R01，DRAFT→独立确认）→ OEE 评价 / Replay
  → Dashboard（LiveProvider + 业务面板）→ 外部 Mock HTTP 导入 → 对账
```

## 判定口径（W5-R01 收口后）

- **PASS**：本脚本内由真实 HTTP/TCP/DB/浏览器证据支持，且断言可被反例击穿；
- **DEFERRED / NOT VERIFIED**：能力边界明确记录，不用测试代码的执行冒充正式链路；
- A12（OEE/Replay/权限/审计及旧回归不退化）以**独立串行回归**结果支撑（见 `docs/architecture/P011_W5.md` 回归段落与 Handoff）。

| 验收项 | 判定 | 覆盖说明 |
| --- | --- | --- |
| A01 种子幂等/不覆盖 | PASS | 本脚本 A01 |
| A02 真实 Modbus TCP 链路 | PASS | 本脚本 A02（4 默认 + 第三类） |
| A03 模拟输入与事件来源 UNKNOWN | PASS | 本脚本 A03 |
| A04 Dashboard 与 API 一致 | PASS | 本脚本 A04（真实 Chromium） |
| A05 配置无需改源码 | PASS | 本脚本 A05 |
| A06 仿真/执行语义与历史可复核 | PASS | 本脚本 A06 + `p011.w2` W2-1/W2-10 |
| A07 审批/未来生效/回滚/并发保护 | PASS | **A07a**（职责分离 + 未来计划 PENDING）+ **A07b**（正常回滚生成新历史、冲突回滚拒绝且不改历史）+ `p011.w2` W2-4/5/7/8 |
| A08 人工录入/独立确认/OEE 闭环 | PASS | 本脚本 A08（缺事实如实 INSUFFICIENT_DATA） |
| A09 第三类设备接入 | **PASS（配置/采集/通用内核）+ DEFERRED（正式持久化执行）** | A09：配置接入、真实 TCP 采集、P007/P009 **persist:false 内核执行**；A09b：无 `process_snapshot/run/authority/derived`、生效配置无 `processProfile` → 正式自动执行与 Dashboard 周期展示 **NOT VERIFIED / 尚不支持** |
| A10 Mock 外部导入/幂等/对账 | PASS | 本脚本 A10 + `p011.w4` 16/16 |
| A11 模拟/现场共用契约 | PASS | 本脚本 A11 |
| A12 OEE/Replay/权限/审计/旧回归 | PASS（关键负例）+ 独立回归 | **A12a-1** 采集陈旧/离线诊断与恢复（周期心跳自然产生，不重启采集）、**A12a-2** 运行配置 200 + 字段核对 + 401/403、**A12a-3** 审计故障唯一身份零残留；OEE/Replay 以 `p010.*`/`p009` 回归支撑 |
| A12b 周期通信心跳（W5-R02） | PASS | **A12b-1** 连续 100s（≥2×staleSignalMs）无心跳陈旧误报、心跳持续推进、不产生信号/周期副作用；**A12b-2** 同一心跳重复投递仅 1 行（幂等键 `设备|comm|时刻|状态`）；**A12b-3** 从站断线 → 心跳冻结 + 既有窗口内陈旧诊断 → 从站恢复 → 心跳/健康恢复 |

## 周期通信心跳（W5-R02）

- 采集端 `DevicePoller` 在**每次真实成功的 Modbus 读取之后**按 `heartbeatIntervalMs`
  （默认 10000ms，可配置 `[1000, 20000]`）上报 `comm/online`；断线/离线期间没有成功读取 → 心跳自然停止；
  恢复连接时立即上报恢复事件；
- 后端健康判定契约（`deriveCommFromEvents()` / `buildAcquisitionHealth()`）**未做任何修改**：
  周期心跳只是让 `lastCommAt` 在正常采集时保持新鲜；
- 事件 ID 与幂等键沿用既有 comm 契约（`comm-<设备>-<时刻>-online` / `<设备>|comm|<时刻>|online`），
  重复投递由 `system_event.dedupe_key` 唯一约束判重；
- 心跳只进入 `system_event(kind=comm)`，不产生信号事件，因此不改变周期、阶段、Replay 与正式产量。

## 假阳性防护（W5-R01 新增/加强）

1. **采集中断**：断言必须出现**通信/陈旧**诊断（`commStatus=offline`，或 `quality=bad` 且原因为心跳超时），
   且该诊断距最后一次心跳不得早于 `staleSignalMs`；同时断言"刚停 3s 不出现通信诊断"、停止期间两次读取心跳一致，
   恢复采集后心跳推进且 `quality=good`；**`online` 不再是可接受结果**；
   基线心跳由 W5-R02 周期心跳**自然产生**（不通过重启 Collector 刷新）。
2. **配置运行态**：已授权主体必须 `200` 且核对 `source/version/dataSource/collector/ruleVersions`；
   未认证 `401`、无权限 `403` 作为反例——`401/403` 不再被当作"可诊断"通过。
3. **审计回滚**：使用唯一 `sourceRef`/幂等键定位，断言提交失败且该身份下无事实行、无成功审计、无修订链记录、
   事实/审计总数前后一致（不再用模糊 LIKE 前缀兜底）。
4. **A09 边界**：显式断言第三类设备**没有**持久化 Profile 快照/流程运行/溯源派生，避免把 `persist:false` 的测试执行
   说成正式业务周期。

## 现场上线前置条件（未在 W5 验证）

1. 真实传感器/PLC 与工艺口径核验（现场验证状态 fieldVerified）；
2. 事件级来源持久化（`signal_event.source_mode/simulated`）以区分历史模拟/现场事件；
3. Collector 受控重载/多进程编排；
4. 生产计划、质量、班次、审批事实的正式来源接入；
5. 外部系统真实对接与凭据管理（当前为 Mock HTTP 夹具）。
