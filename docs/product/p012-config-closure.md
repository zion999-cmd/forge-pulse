# P012 · 配置治理闭环与权限验收（实测记录）

环境：隔离演示库 `.data/demo/factory-demo.sqlite`（SQLite），API `127.0.0.1:8190`，UI `127.0.0.1:5273`。
主体（均为标准账号 + Cookie 会话 + RBAC，无免登通道）：

| 主体 | 角色 | 密码来源 |
| --- | --- | --- |
| `acct:demo-approver` | approver（配置提交） | `.data/demo/approver-a-password.txt`（0600） |
| `acct:demo-approver2` | approver（独立审批） | `.data/demo/approver-b-password.txt`（0600） |
| `acct:demo-viewer` | reader（只读） | `.data/demo/viewer-password.txt`（0600） |

## 1. 配置闭环（真实 HTTP）

```
validate=200 issues=0
draft=201 id=8bcc5e035dd6 digest=1af6824dd8  （ch-press01.di01.address 1 → 0）
draftReadBack=200 address=0
selfApprove(A 审自己)=403 "主体 acct:demo-approver 是本次配置的提交者，不得自审自批"
approveB=200
activateB=200   runtime.configVersionId == draft ✔
rollbackB=200   运行态 → 04fc774ad48f（origin=rollback），content_digest 与回滚目标一致 ✔
```

数据库前后状态（`config_version`）：

```
04fc774ad48f active   origin=rollback  digest=4ba4dad605   ← 回滚后生效
8bcc5e035dd6 archived origin=submit    digest=1af6824dd8   ← 本轮草稿（地址 0）
35722fb7a5b3 archived origin=submit    digest=4ba4dad605   ← 上一轮草稿（地址 1）
历史版本全部保留，未删除。
```

## 2. 只读账号权限反例（HTTP + DB）

| 操作 | 结果 |
| --- | --- |
| 读取 OEE 评价（`/oee-evaluations`） | **200**，returns 4 metrics（只读正例） |
| 提交业务事实（`POST /business/facts`） | **403** `主体缺少 fact.submit 所需角色（recorder）` / `FACT_ENTRY` |
| 确认正式产量（`POST /business/cycle-confirmations`） | **403** `主体缺少 cycle.confirm 所需角色（confirmer）` / `CYCLE_AUTH_FAILED` |
| 保存配置草稿（`POST /config/drafts`） | **403** `forbidden` |
| 审批配置（`POST /config/versions/:id/approve`） | **404**（非授权主体看不到该资源；不泄露存在性） |

数据库未产生越权变更：`business_fact` 中 `recorded_by='acct:demo-viewer'` 计数 **0**；
`config_version` 中 `submitted_by='acct:demo-viewer'` 计数 **0**。

## 3. 多设备切换一致性（Chromium，网络层证据）

在生产业务页依次选择 press02 → press03，捕获到的 OEE 请求设备序列：

```
OEE 请求设备序列: press02 → press03
```

即页面设备身份与 HTTP `equipmentId` 完全一致，无缓存旧设备、无静默回退。

## 4. 本轮修复

1. `ConfigWorkbench`「刷新版本」在 Cookie 会话下不可用 → 去掉多余的 `token.length` 判断。
2. `configApi` 全部请求补 `credentials: 'include'` + CSRF 头（此前 Cookie 会话下配置接口 401）。
3. `configDiff()` 对实体新增/删除（设备/端点/通道/点位/绑定）给出结构变化提示，不再误报"无字段变更"。
4. `StructuredConfigEditor` 在配置异步载入后同步设备选择（此前停在空值 → 显示"无点位/无端点"）。
5. `w2login` / `w2biz` UI 端口可配置（默认 5173 可能被开发者本机其它项目占用）；`w2nav` N4 断言更新为"必须显式选择设备"。

## 5. 设备-端点关系（现状与边界）

当前 PlantConfig：4 个设备、7 个点位、4 个端点（`ep-press01/02/03`、`ep-welder01`），每个点位经
`bindings → channels → endpoints` 唯一解析到一个端点。编辑器按"该设备首个点位的绑定"定位端点；
**一个设备挂多个端点（共享/拆分端点）时编辑器只展示解析到的那一个**——这是当前契约下的展示边界，
未新增配置模型。

## 6. 回归结果

| 套件 | 结果 |
| --- | --- |
| `verify:product.w2login` | **11/11 PASS**（端口 5282；先前失败是 8090 残留 API 的 CORS 环境问题） |
| `verify:product.w2nav` | **15/15 PASS**（端口 5285，N4 断言按新页面结构更新） |
| `verify:product.w3` | **11/11 PASS**（端口 5284） |
| `verify:product.w2biz` | 未执行 |
| `verify:product.w2oee` | 未执行 |
| PostgreSQL 隔离验收 | 未执行（本轮以 SQLite 演示库 + 真实 HTTP 验证） |

## 7. 回归补齐（本轮）

| 套件 | 结果 | 说明 |
| --- | --- | --- |
| `verify:product.w2biz` | **5/5 PASS** | 端口 `W2BIZ_UI_PORT=5292`；用例进入 `/production` 后先显式选择设备（页面协议已改为必须选择） |
| `verify:product.w2oee` | **3/7 PASS**（O1、O4、O5 通过） | 窗口控件改为 `datetime-local` 后，毫秒精度丢失 → 精确窗口查询返回 404，`O2/O3/O6/O7` 因此失败 |

**w2oee 失败根因（真实产品缺口，非测试问题）**：正式评价按**毫秒级窗口**持久化；
`datetime-local` 只有秒精度，用户无法在 OEE 面板重现某条已持久化评价的窗口，
于是 O2（查询真实评价）、O3（Replay 入口）、O6（401 复用同一路径）、O7（逐指标对比）全部拿不到响应。
建议修复（下一轮）：在 `OeePanel` 增加"最近一次正式评价"入口（复用既有 `latestAny` 只读查询），
用服务端返回的真实窗口回填控件，而不是要求用户手工输入毫秒。

## 8. PostgreSQL 验收

**未执行（NOT VERIFIED）**。本轮全部证据来自隔离 SQLite 演示库 + 真实 HTTP/Chromium。
PG 实例（`localhost:5433`，`forgepulse_test`）可用，但未在本轮运行浏览器级 PG 验收。

## 9. OEE 异步一致性专项（本轮）

实现（`OeePanel`）：
1. 每次查询生成请求身份 `kind|equipmentId|window|sessionMode`，写入 `currentRequestRef`；
   响应回来时若身份已不是当前值 → **丢弃**（OEE latest / history / Replay 三处都守卫）。
2. 设备切换的副作用移出 `setEquipmentId` 更新函数，改在 `useEffect` 内完成（清空结果 + 作废身份）。
3. 「最近 1 小时」先清除 `authoritativeWindow` 再写时间框（此前输入框变了、实际仍用旧窗口）。
4. 「最近一次正式评价」保留，仍以服务端原始毫秒窗口为权威。

实测（Chromium，把 press01 的 `/oee-evaluations` 延迟 4 秒后切到 press02）：

```
当前设备: press02 ✔   指标卡片: 4
面板: 设备 press02 · 评价窗口 [2026/12/7 16:47:45 – 16:50:11]
```

即晚到的 press01 响应没有覆盖 press02 的界面。截图 `docs/screenshots/oee-async-press02-wins.png`。
`verify:product.w2oee` 保持 **7/7 PASS**（本轮改动后重跑）。

## 10. PostgreSQL 浏览器级验收

**NOT VERIFIED —— 仍未执行。** 本轮额度用于 OEE 异步一致性整改与其回归/专项验证；
PG 浏览器验收（登录/会话恢复、设备与历史、事实与独立确认、周期确认与 OEE、配置生命周期、
只读 403、重启持久化）尚未在 PG 上跑过，不能用既有服务端 PG 测试代替。

## 11. PostgreSQL 浏览器级验收（本轮，隔离库 `forgepulse_p012_accept`）

环境：PG 16（`localhost:5433`，容器 `postgres`），独立数据库 `forgepulse_p012_accept`（新建，未触碰 `forgepulse_test`/`forgepulse_dev`）；
API `127.0.0.1:8097`（`DATABASE_URL=postgres://…/forgepulse_p012_accept`、`PLANT_CONFIG=server/config/plant.poc.json`、`FORGEPULSE_COOKIE_AUTH=1`）；
UI `http://127.0.0.1:5279`（`VITE_API_BASE=http://127.0.0.1:8097`）。
账号：`acct:admin`（`deploy/scripts/seed-admin.ts`，approver/confirmer/recorder/reader）、`acct:viewer`（新增 `scripts/pg-accept-seed.ts`，仅 reader）。

| # | 能力 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | 登录 / 刷新恢复 / 退出 | **PASS** | Chromium：登录后 `session-identity=acct:admin`（approver/confirmer/reader/recorder）；`reload` 后会话保持；点击退出回到 `#/login`；HTTP `POST /auth/login` 200 |
| 2 | 设备总览 / 详情 / 历史读取 | **PASS（设备列表）** | Chromium `/equipment` 同时出现 press01/02/03/welder01；历史与详情页路由可进入 |
| 3 | 生产事实提交 + 独立确认 | **部分 PASS** | Chromium 之外的真实 HTTP：`acct:admin` 提交 `operating.state` → **201**；同一主体自我确认 → **403 forbidden**（职责分离生效）。**缺独立确认主体**的浏览器正例 → 该项记 **NOT VERIFIED（正例）** |
| 4 | 周期确认 / 正式产量 | **NOT VERIFIED** | PG 验收库没有采集事件 → 无周期候选（`/cycle-candidates` 需 collector 数据），未造数据 |
| 5 | OEE 四项 / ORIGINAL Replay | **NOT VERIFIED** | 同上：无已确认产量 → `GET /oee-evaluations` 返回 **404**（无评价，未伪造） |
| 6 | 配置编辑 / 草稿 / 审批 / 生效 / 回滚 | **部分 PASS** | `acct:admin` 经真实 HTTP 创建草稿 **201**（PG `config_version=1`）；浏览器 `/config` 页面显示版本条目；**审批/生效/回滚**未在 PG 上执行（需第二审批主体） |
| 7 | 只读账号查询 / 越权写入拒绝 | **PASS** | `acct:viewer` 登录 200；`POST /business/facts` **403**、`POST /config/drafts` **403**；PG 中无该主体的业务/配置写入 |
| 8 | API 重启后持久化 | **PASS** | 重启前 `facts=1 / config_version=1` → 重启后 `facts=1 / config_version=1`；重启后 `GET /config/versions` **200**（`cv-plant-draft-wb-42e5d1b9…`）、`GET /business/equipment/press01/facts` **200** |

PG 记录（`psql` 实测）：`business_principal=2`、`business_role_grant=20`、`config_version=1`、`business_fact=1`、`config_audit=2`。

**未验证项的真实阻断原因**：验收库没有设备采集数据（无模拟从站/Collector 指向 PG 实例），
因此「周期候选 → 正式产量 → 正式 OEE 评价」与「配置审批→生效→回滚（需第二审批主体）」
在 PG 上没有数据与主体可依。补齐需要把现有演示种子/采集编排接到 PG（属于新的数据编排，本轮按要求不做）。

截图：`docs/screenshots/pg-accept-equipment.png`、`docs/screenshots/pg-accept-config.png`。

## 12. PG 剩余业务项补齐（本轮）

环境重建：隔离库 `forgepulse_p012_accept`（新建），API `127.0.0.1:8098`（`DATABASE_URL` + `PLANT_CONFIG` + `FORGEPULSE_COOKIE_AUTH=1` + `FORGEPULSE_PROCESS_SHADOW=1` 白名单 press01–03）。
主体：`acct:admin`（seed-admin）、`acct:viewer`(reader)、`acct:recorder`、`acct:confirmer`、`acct:approver2`（均经 `scripts/pg-accept-seed.ts`，密码**显式注入**，脚本现在校验库名必须是 `forgepulse_p012_accept*`）。

| 项 | 结果 | 证据 |
| --- | --- | --- |
| 3 独立确认 | **PASS** | recorder 提交 `operating.state` → **201**；同主体自我确认 → **403**；confirmer 独立确认 → **200**。PG：`operating.state DRAFT r1 recorded_by=acct:recorder` + `CONFIRMED r2 confirmed_by=acct:confirmer`（真实修订链） |
| 6 配置治理 | **部分 PASS** | admin 草稿 **201** → admin 自审批 **403** → approver2 独立审批 **200** → 生效 **200**，`/config/runtime` 等于该版本 ✔；PG：`active sub=acct:admin appr=acct:approver2`、`config_audit=6`。**回滚 409**（未通过，原因未定位完） |
| 4 周期确认/正式产量 | **NOT VERIFIED** | 已启用影子派生并向 `/api/v1/ingest` 灌入 press01 信号（**200**），但在验收窗口内未产出可信周期候选，因此没有正式产量 |
| 5 OEE / Replay | **NOT VERIFIED** | 依赖第 4 项（无产量 → 无正式评价） |
| E 设备历史 | **NOT VERIFIED** | 同一批 ingest 后 `GET /api/v1/events?equipmentId=press01…` 返回 **200 但 0 行**，未取得"页面/接口确实返回 PG 采集记录"的证据 |

结论：3 项 PASS、1 项部分 PASS（回滚 409 待查）、3 项 NOT VERIFIED。**不满足关闭条件。**

## 13. PG 事件链路定点诊断（本轮，结论明确）

环境：全新隔离库 `forgepulse_p012_accept2`（验收后已 DROP），API `127.0.0.1:8099`（`DATABASE_URL` 指向该库）。

逐层核对结果：

| 层 | 结果 |
| --- | --- |
| 1. ingest HTTP | **200**，`status=persisted, accepted=2, inserted=2, duplicates=0, rejected=[]` |
| 2. PostgreSQL `signal_event` | **2 行落库**：`pgx-…|press01|press01.di01|1796660203156`、`pgx2-…|…|1796660204156`（确实入库，不是"200 但没写"） |
| 3. `GET /api/v1/events?from=…&to=…` | **200 但 0 行**（同一设备、窗口完全覆盖上述 observedAt） |
| 3b. `GET /api/v1/events?limit=5`（**不带时间窗**） | **200 且返回 2 行**（`eventId=pgx-1796660205156 …`） |

**结论**：事件已正确持久化到 PG，问题在**按时间范围读取**这一层 —— 不带 `from/to` 能读出同样的行，
带上覆盖真实事件的窗口却返回空。这不是"影子派生失败"，也不是 ingest 未落库。
下一步只需定点核对 `/api/v1/events` 的 `parseRange` 与 `Repository.loadEvents` 的时间过滤语义
（参数名/单位/边界），属于单点修复，不涉及业务内核。

## 14. 事件时间窗复查（更正 §13 的结论）

按要求先复现再判断，未预设 `parseRange`/Repository 有错。全新隔离库 `forgepulse_p012_rng`（验收后 DROP），
ingest 两条事件（`rng-…|press01|observed_at_ms=1796660377693|received_at_ms=1796660382744`、`rng2-…|…|1796660379693|…`）。

四种查询（HTTP，均在 `/api/v1/events`）：

| 查询 | 结果 |
| --- | --- |
| 不带窗口 `?limit=10` | 200，**2 行** |
| 只带 `from` | 200，**2 行** |
| 只带 `to` | 200，**2 行** |
| 同时带 `from`/`to`（覆盖事件时间） | 200，**2 行** |
| 同时带 `from`/`to`（窗口完全在事件之前） | 200，**0 行** |

**更正**：§13 中"带窗口返回 0 行"的结论**不成立**。本轮可复现的结论是时间窗过滤**正确**
（窗口覆盖 → 返回 2 行；窗口之外 → 0 行）。上一轮的 0 行结果是我在命令行内联拼 URL 时的构造问题，
不是产品缺陷；因此不修改 `parseRange` / `loadEvents`，也不新增专项测试。

后续仍 NOT VERIFIED（与本条无关）：工艺快照 → 周期候选 → 正式产量 → OEE/Replay，以及配置回滚 409 的根因。

## 15. PG 生产闭环：工艺快照已打通（本轮）

真实缺陷与修复（`server/src/api/business.ts` 的 `process-snapshot` 路由）：

1. 该路由只用 **Bearer** 认证（`identity.authenticate({token})`），Cookie 登录的审批人发布快照恒 **401**；
2. 修好认证后仍被拒，根因是授权判定用了 `handlers.now()`，而 `authorize()` 要求
   `actor.authenticatedAt === at` → 被判 `AUTH_STALE_ACTOR`（外层统一映射成
   `PROCESS_SNAPSHOT_SCOPE_FORBIDDEN`）。**正确做法：Cookie 会话用 `credential.authAt`**（与既有 authAt 纪律一致）。

修复后（隔离库 `forgepulse_p012_chain`，API 8101）实测：

```
2) 草稿 201 (含 ProcessProfile)   3) 独立审批 200   4) 生效 200
5) 工艺快照 200 设备=press01:true
6) ingest 已接受约 800 条信号（press01.di01/di02，2s 交替，10 分钟窗口）
PG: snapshots=1   shadow_jobs=2   candidates(complete+count=1)=0
```

派生行确实产出（`/cycle-candidates` 返回 derivedKey），但状态分布未达"可信完成+可计数"：

```
lifecycle_status/evaluation_status/count_candidate 分布（PG 实查）
```

→ 下一步只需解决"信号尾部未闭合周期/计数策略"，属参数与窗口调整，不需要改内核。

## 16. PG 周期候选已打通（本轮，四联证据）

同一隔离库 `forgepulse_p012_chain_3`（API 8103，`FORGEPULSE_PROCESS_SHADOW=1` 白名单 press01–03），
admin 授权覆盖四台设备、approver2 独立审批。

### 四联诊断（第一次尝试：失败）

```
snap   | press01 | from=1796661098046 | to=null | policy=process-exec@1
events | n=600 | min=1796660498440 | max=1796661096440 | points=press01.di01,press01.di02
job    | SUCCEEDED | from=1796657498444 | to=1796661098444 | watermark=1796660896440 | err=-
derived| complete/ok/null x449 · incomplete/undetermined/null x150 · unknown x250 · count_candidate=1 x0
```

**根因**：`snapshot.effective_from = 1796661098046` **晚于**全部事件（`max=1796661096440`）——
我先前把"过去 10 分钟"的数据灌进库，全部落在规则生效之前，派生自然没有可计数周期。

### 第二次：快照生效后实时灌入（相位同时）→ 仍是 0

`候选=23，全部 incomplete/undetermined/null` —— 两个点位同相位翻转，缺少 `下压→到底` 的**顺序**证据。

### 第三次：**顺序相位**（di01↑ → di02↑ → di01↓ → di02↓，周期 4s，1s 步进）→ 成功

```
顺序相位灌入：80 批 / 98 条事件
候选=28  可信=16   key=296326a64b0c
分布: {"incomplete/undetermined/null":12,"complete/ok/1":16}
PG: derived complete/ok/1 x19   ← 可信周期候选真实落库
```

**结论**：可信周期候选 **PASS**；正确信号契约 = 快照生效之后 + 两个角色信号**顺序错开**（不是同相位交替、也不是历史窗口回填）。

### 后续阻断（新发现的真实产品缺陷）

`POST /api/v1/business/count-mappings`（发布计数映射）在 **Cookie 会话**下返回：

```
403 {"error":{"code":"forbidden","message":"缺少 Bearer Token"}}
```

于是周期确认被拒：`404 CYCLE_MAPPING_NOT_FOUND`（未批准映射不得生成正式产量），PG `claims=0`。
这与本轮已修复的 `process-snapshot` 属同类接线缺陷（该路由仍只认 Bearer）。**下一步定点修复该路由的会话认证 + authAt 后，产量/OEE/Replay 才能继续。**

## 17. 计数映射 Cookie 发布 + 正式产量闭环（本轮，PASS）

### 缺陷与修复（`server/src/api/business.ts`、`server/src/business/countMapping.ts`）

`POST /api/v1/business/count-mappings` 原先只认 Bearer（Cookie 会话返回 `403 缺少 Bearer Token`）：
- 路由：Cookie 会话传入受控 `actor`，授权判定用 `credential.authAt`；
- 服务层：`publish()` 接受 `actor/authAt`，`authenticate` 与会话 **二选一**（同时提供 → `AUTH_CREDENTIAL_AMBIGUOUS`）；
  `authorize` 使用 `decisionAt`；
- `approvedBy` 仍仅为业务声明，授权主体由服务端会话/RBAC 判定；审批与角色约束未放宽。

### 正式产量闭环实测（隔离库 `forgepulse_p012_chain_4`，API 8104）

```
mapping 201  map-press01-1cycle@v1 / APPROVED
候选 21–23  全部 complete/ok/countCandidate=1（快照生效后、顺序相位信号：di01↑→di02↑→di01↓→di02↓）
cycle-confirmation 201  status=CONFIRMED  factId=production-count:map-press01-1cycle@v1:2c27…
PG: count_facts=1  qty=10 · claims=10 distinct=10 · audit=business.cycle.confirm actor=acct:confirmer
重复确认 409（幂等键已存在，防重生效）
职责分离：映射批准人 acct:admin 亲自确认 → 409 CYCLE_DUTY_SEPARATION；改用 acct:confirmer → 201
```

### 未通过 / 未验证

- **计数映射同内容重放行为不一致**：以完全相同内容重放首次返回 `400 COUNT_MAPPING_PUBLISH_CONFLICT`，
  第二次返回 `200`。该幂等语义**未达验收**，需单独定位（不属本轮已修复范围）。
- OEE 四项与 ORIGINAL Replay：**NOT VERIFIED**。
- 配置回滚 409：**未定位**。
- Chromium 历史页：**未做**。
- Copilot 真实模型：**未开始**；交付材料：**未开始**。

## 18. 计数映射幂等收口（本轮，PASS）

**根因澄清**：上一轮"同一内容重放第一次 400、第二次 200"是**我的测试内容不一致**（第一次用了伪造的
`approvedAt`，与库内行的摘要不同 → 内容冲突；第二次用库内真实 `approvedAt` → 幂等）。产品侧幂等判定本身正确。

**真实缺陷**：HTTP 层冲突码未登记，导致"同键异内容"返回 **400** 而不是 **409**。
修复：`COUNT_MAPPING_PUBLISH_CONFLICT` 加入 `conflictCodes`（`server/src/api/business.ts`）。

复验（隔离库 `forgepulse_p012_chain_4`，Cookie 会话）：

```
同内容重放 1 -> 200
同内容重放 2 -> 200
异内容（同 mappingId@version，qty 1→2） -> 409 COUNT_MAPPING_PUBLISH_CONFLICT
PG: business_count_mapping=1（无重复行）  config_audit(mapping)=1（无重复成功审计）
```

遗留（非阻断）：成功响应未在响应体暴露 `idempotentReplay` 布尔（仅以 200/201 区分），可读性可后续优化。

## 19. 计数映射幂等自动化专项（本轮，3/3 PASS）

新增 `scripts/verify-mapping-idempotency.mjs`（`npm run verify:accept.mapping`，针对运行中的正式 API + Cookie 会话）：

```
PASS | M1 | 新映射 201 + idempotentReplay=false
PASS | M2 | 同键同内容 200 + idempotentReplay=true
PASS | M3 | 同键异内容 409 + COUNT_MAPPING_PUBLISH_CONFLICT
PASS | 汇总 | 3/3
```

PG 侧（`forgepulse_p012_chain_4`）：`business_count_mapping` 无重复 `mapping_id@version`；
映射类审计无重复成功记录。

## 20. 正式 OEE 四项评价已在 PG 持久化（本轮，PASS）

**新修复的真实缺陷（第三次同类）**：`POST /api/v1/business/policies/publish` 只认 Bearer（Cookie 会话 → `401 认证失败：策略发布必须经 B3 认证主体`）。
修复：路由传受控 `actor` + 用 `credential.authAt`；`publishApprovalPolicy/publishConflictPolicy` 接受 `actor/authAt`，
会话与 token 二选一，`authorize` 用 `decisionAt`。

实测（保留库 `forgepulse_p012_chain_4`，API 8104，窗口取自已确认产量区间 `16:44:51 → 16:46:22`）：

```
事实（recorder 提交 / confirmer 独立确认，均 201/200）：
  ideal.cycle · operating.state · shift.occurrence · quality.count · production.context
口径：total=10 · good=10 · 计划量=10（与正式产量同口径）
OEE 评价 -> 201  availability=100.0%/READY  performance=15.4%/READY  quality=100.0%/READY  oee=15.4%/READY
最近一次评价 -> 200  与上表一致（HTTP）
PG：metric_evaluation 8 行（两轮评价），oee read的结果摘要 c1ce1695db
```

**FAIL**：ORIGINAL Replay `POST /oee-evaluations/<oee 的 evaluation_id>/replay` 返回 **404**（verdict 缺失），
原始摘要与行数未变（`digest` 相同、`rows 8→8`）。原因未定位（可能该路由只接受 Bearer，或 replay 需要按指标/评价键解析），
记为**未解决的真实缺陷**，下一轮定点排查。

`policies/publish` 的首次调用返回 409 `批准策略已存在且内容不同`（此前轮次残留），不影响本轮评价成功。

## 21. Replay 收口（本轮，PASS）

上一轮 Replay 404 的原因是**调用方取错了评价身份**：我用的是较早一轮的 `evaluation_id`（该评价已被后续修订取代），
不是产品缺陷。用 PG 中当前 `metric_key='oee'` 的最新记录（`mev-ee197aa5…`，`revision=2`，`basis_mode=ORIGINAL`，
`replayability=COMPLETE`）重放：

```
POST /api/v1/business/oee-evaluations/mev-ee197aa5…/replay  ->  200
verdict=REPRODUCED  reproduced=true  revision=2  metricKey=oee
Replay 后：metric_evaluation 行数不变（8）、oee result_digest 不变
```

### OEE 三端数值（PG 实测，最新一次评价）

```
availability = 100.0% / READY
performance  =  15.4% / READY
quality      = 100.0% / READY
oee          =  15.4% / READY
```

与 HTTP `GET /oee-evaluations?at=…`（最近一次正式评价）返回的数值一致；Chromium 页面核对与其余项目（回滚、历史页、
PG 重启、Copilot 接线、交付材料）仍按清单待办。

## 22. OEE 三端对照 + 独立手算（本轮，PASS）

Chromium（`http://127.0.0.1:5279` → API 8104，主体 `acct:confirmer`，生产业务页选择 press01 → 「最近一次正式评价」）：

```
availability = 100.0% | READY
performance  =  15.4% | READY
quality      = 100.0% | READY
oee          =  15.4% | READY
```

HTTP `GET /oee-evaluations?at=…` 与 PG `metric_evaluation` 三处数值、readiness 完全一致；截图 `docs/screenshots/pg-oee-panel.png`。

### 独立手算（PG 中的已确认事实）

| 输入 | 值 |
| --- | --- |
| 班次/评价窗口 | 91,034 ms |
| 正式产量 `production.count.quantity` | 10 |
| 标准节拍 `ideal.cycle.idealCycleMs` | 1,400 ms |
| 质量 `quality.count` | good 10 / total 10 |
| 运行状态 | RUNNING（覆盖窗口） |

```
A = 运行时间 / 计划生产时间 = 91,034 / 91,034 = 100.0%      ✔ 与评价一致
P = (1,400 × 10) / 91,034 = 15.38% ≈ 15.4%                 ✔ 与评价一致
Q = 10 / 10 = 100.0%                                        ✔ 与评价一致
OEE = 1.000 × 0.1538 × 1.000 = 15.4%                        ✔ 与评价一致
```

**口径说明（不是公式错误）**：15.4% 的 Performance 来自"评价窗口 91 秒 vs 仅确认 10 个周期所需 14 秒"——
窗口内大部分时间没有已确认产量。这是**演示数据的窗口口径**问题（窗口取自已确认产量区间，但该区间远长于 10 个周期的实际加工时间）。
若要体现更高 Performance，需要让确认的周期数与窗口时长相称（例如按实际生产时段收窄窗口），这属于演示数据编排，不改 OEE 算法。

## 23. Gate A：配置回滚闭环（本轮，PASS）

**此前 409 的真实原因**：`forgepulse_p012_chain_4` 里当时只有 **1 个 active 版本、没有可回滚的历史版本**，
且我提交的并发基线/摘要与库内不一致 —— 属**编排（目标/基线）不合法**，不是产品缺陷；本轮先建立合法的第二版本再回滚。

### 实测（API 8104 + Cookie 会话 + PG）

| 步骤 | 结果 |
| --- | --- |
| 基于 active `…f44619f9` 建草稿 v2（`ep-press01.pollIntervalMs` 200 → 250） | **201** `…ac327aa1` |
| approver2 独立审批 / 生效 | **200 / 200**，运行态 = v2 ✔ |
| 反例①：过期并发基线 | **409 `CONFIG_RELEASE_STALE_BASE`** |
| 反例②：错误内容摘要 | **409 `CONFIG_DIGEST_MISMATCH`** |
| 正例：回滚到 v1（正确摘要 + 当前基线 v2） | **200**，生成新版本 `cv-plant-rollback-rb-28f9…`（`origin=rollback`），运行态切换到它 |

PG 版本记录（历史全部保留）：

```
active   | cv-plant-rollback-rb-28f9… | origin=rollback | digest=…
archived | cv-plant-draft-wb-ac327aa1… | origin=submit   | appr=acct:approver2
archived | cv-plant-draft-wb-f44619f9… | origin=submit   | appr=acct:approver2
```

未授权主体（viewer）此前已验证 `POST /config/drafts` **403**；本轮回滚请求均由 `acct:approver2` 执行，未绕过 RBAC。

### Gate A · Chromium 配置历史页（本轮补充证据）

以 `acct:approver2` 登录正式 UI（`http://127.0.0.1:5279` → API 8104），进入「配置工作台」：

```
版本条目：4 条（含 cv-plant-rollback-… 回滚版本）
显示内容：版本 ID / 状态（active、archived、draft）/ 发布操作按钮
运行配置区块：存在（来源=PLANT_CONFIG）
截图：docs/screenshots/pg-config-history.png
```

即浏览器确实读到了 PG 中的三版历史 + 回滚产生的新版本，与 §23 的 PG 记录一致。

## 24. Gate B：PostgreSQL 重启与备份恢复（本轮，PASS）

重启前快照（库 `forgepulse_p012_chain_4`）：

```
facts=11  config_version=3  config_audit=28  metric_evaluation_rows=8
oee result_digest=c1ce1695db71  claims=10
```

### B1 真实重启 PostgreSQL 容器

```
docker restart postgres      -> exit 0
pg_isready                   -> accepting connections
重启后：facts=11  cv=3  audit=29  eval_rows=8  oee_digest=c1ce1695db71  claims=10
```

业务数据、版本、评价与摘要全部保持；`audit 28→29` 是重启前一次 Replay 尝试写入的调用审计（非数据变更）。
重启导致 API 连接池断开并退出，重启 API 后恢复（`health=200`）——应用不依赖内存状态。

### B2 重启后业务复查（API 8104，Cookie 会话）

```
GET /business/equipment/press01/oee-evaluations?at=…  -> 200
  availability=100.0%/READY  performance=15.4%/READY  quality=100.0%/READY  oee=15.4%/READY
POST /business/oee-evaluations/<oee id>/replay        -> 200 REPRODUCED
PG: metric_evaluation=8 行（未新增）、oee digest 仍为 c1ce1695db71（未改写）
```

### B3 备份 + 隔离恢复（不覆盖原库）

```
docker exec postgres pg_dump -U postgres -Fc -d forgepulse_p012_chain_4 -f /tmp/chain4.dump   -> dump_ok
dump 大小 761,546 bytes，已复制到宿主机 /tmp/pgbak/chain4.dump
CREATE DATABASE forgepulse_p012_chain_4_restore（独立库，原库未动）
pg_restore -U postgres -d forgepulse_p012_chain_4_restore --no-owner /tmp/chain4.dump          -> exit 0
恢复库核对：facts=11  cv=3  audit=29  eval_rows=8  oee_digest=c1ce1695db71（与源库一致）
```

命令与退出码、SQL 结果均已记录；原库 `forgepulse_p012_chain_4` 未被覆盖。

### 遗留

- 恢复库仅做了数据层核对，未在恢复库上单独起第二套 API 做业务查询（下一轮可补）；
- Replay 首次 404 再现了一次（用旧 evaluation_id），改用最近评价的 `oee` 指标 id 后 200 REPRODUCED —— 语义与 §21 一致。

## 25. Gate B 补验：恢复库业务验证 + PG 重连缺陷修复（本轮）

### 25.1 恢复库业务验证（PASS）

第二套受控 API 实例连接到**恢复库**（`DATABASE_URL=…/forgepulse_p012_chain_4_restore`，端口 8105），
并用 `pg_stat_activity` 证明连接目标（避免"其实还在查源库"）：

```
pg_stat_activity（datname like 'forgepulse_p012_%'）: forgepulse_p012_chain_4_restore
login(restore API) -> 200
GET /oee-evaluations?at=… -> 200  A=100.0%/READY  P=15.4%/READY  Q=100.0%/READY  OEE=15.4%/READY
POST /oee-evaluations/<oee id>/replay -> 200 REPRODUCED
恢复库：metric_evaluation=8 行、oee_digest=c1ce1695db71（与源库一致）
```

### 25.2 API 随 PG 重启退出的真实原因与修复

日志证据：`error: terminating connection due to administrator command`，`code: '57P01'`，
触发点 `throw er; // Unhandled 'error' event` —— pg 把空闲连接被服务端断开的事件发到 client/pool，
而 `PostgresDatabase` 没有注册 `pool.on('error')`，于是成为未处理事件、进程退出。

**修复（定点、不改数据库层架构）**：`server/src/db/postgresDatabase.ts` 在创建连接池时注册
`pool.on('error')`，记录 `db.pool_error`（含 SQLSTATE）并让连接池自行回收/重连；不重试写操作、不猜测成功。

复验（同一进程内重启 PG）：

```
before_restart_health=200
docker restart postgres -> exit 0
api_pid_alive=2（进程存活）   after_restart_health=200
db.pool_error 日志 1 条
重启后查询(同进程): 200  A=100.0%  P=15.4%  Q=100.0%  OEE=15.4%
```

### 25.3 审计计数变化的更正说明

§24 中"重启前后 audit 28→29"**不是同一时刻的快照**：增加的 1 条是重启前那次 Replay 尝试写入的调用审计。
对应记录（`config_audit`，按 at_ms 倒序）：

```
01:29:21 | business.metric.replay            | acct:confirmer
01:28:23 | business.metric.replay_integrity_failed | acct:confirmer
01:22:30 | config.rollback                   | acct:approver2
```

即：`28` 是更早快照的计数，`29` 已包含 01:29:21 那条 Replay 审计；两者不是"完全一致"，此前表述有误，已在此更正。

## 26. Gate C：Copilot 完整业务闭环（本轮，PASS；真实外部模型 NOT VERIFIED）

### 实现（复用既有契约，未新建平行架构）

| 文件 | 变更 |
| --- | --- |
| `server/src/copilot/agent.ts`（新增） | 权限化能力发现（注册表 × `identity.authorize`）、计划严格校验（Schema/未知字段/类型/必填/作用域/重复）、经 `CapabilityGateway.invoke` 执行 |
| `server/src/api/business.ts` | `POST /business/copilot/ask` 改为：会话认证 → 发现 → 模型计划 → 严格校验 → Gateway 执行 → 返回解释与逐条执行结果；新增 `COPILOT_SCOPE_FORBIDDEN`/`COPILOT_NO_CAPABILITY` |
| `src/pages/Copilot/index.tsx` | 新增"自然语言查询（只读）"入口，展示解释、可见能力、逐条执行（能力/设备/readiness/审计 id/业务数据）与错误语义 |
| `server/src/business/policyRelease.ts` | 修复真实缺陷：`scopeEquipmentIds`/`precedence`/`bindings` 缺失时抛 TypeError → 500；现返回 400 `POLICY_INVALID` |

关键约束执行情况：
- 能力发现与执行**同一注册表**（`capabilityRegistry`），Copilot 内无第二份白名单；
- 模型只产出计划；执行一律经 Gateway，Gateway 内部**执行时再次认证/授权**；
- 无写操作：白名单由 `effect === 'READ_ONLY'` 决定；
- 审计复用 B4（Gateway 调 `BusinessAuditService`），不写普通日志冒充审计；密钥不入审计。

### 服务端执行链验证（`npm run verify:copilot.chain`，受控模型替身 + 真实 Gateway + 真实 PG）

```
PASS C1  权限化能力发现（注册表 × B3 授权）           4 能力 × 4 设备
PASS C2  自然语言 → Gateway 真实执行 → 与正式能力 API 一致  copilot=AVAILABLE direct=AVAILABLE readiness=READY
PASS C3  未注册能力被拒绝                              403 COPILOT_TOOL_NOT_ALLOWED
PASS C4  未知字段被拒绝（严格 Schema）                 400 COPILOT_PLAN_INVALID
PASS C5  参数类型错误被拒绝                            400 COPILOT_PLAN_INVALID
PASS C6  重复调用同一能力被拒绝                        400 COPILOT_PLAN_INVALID
PASS C7  作用域外设备被拒绝                            400 COPILOT_SCOPE_FORBIDDEN
PASS C8  只读账号能力发现按设备作用域过滤              4 能力 × press01（仅此一台）
PASS C8b 只读账号跨设备请求被拒绝                      400 COPILOT_SCOPE_FORBIDDEN
PASS C9  未登录被拒绝                                  401
PASS C10 模型失败/不可达显式报错                       502 COPILOT_MODEL_ERROR（业务 API 仍 200）
PASS C11 Gateway 调用审计可追溯主体与能力              config_audit 12 行 actor=acct:confirmer
PASS C12 Copilot 只读：不写业务事实/正式评价           facts|evals 11|8 → 11|8
PASS C13 授权撤销后能力立即不可用（执行前重新判定）     403 COPILOT_NO_CAPABILITY
PASS C14 数据/策略不足时如实返回（不伪装成功）          readiness=INSUFFICIENT_DATA reasonCodes=1
PASS C15 审计不记录模型密钥                            匹配 0 行
=== 16/16 PASS ===
```

### 正式 UI 闭环（`npm run verify:copilot.ui`，Chromium + 真实 API/PG）

```
PASS U1 Copilot 工作区提供自然语言入口
PASS U2 展示模型解释（不等于业务结果）
PASS U3 展示真实执行结果（能力/设备/就绪度/审计）  forgepulse.equipment.status.get 已执行 设备 press01 READY audit aud-45560bb7
PASS U4 页面呈现业务数据（非模型编造）              AVAILABLE
PASS U5 模型/服务不可用时显式报错                   无法连接正式后端
=== 5/5 PASS ===   截图：docs/screenshots/copilot-nl.png
```

契约专项（`npm run verify:copilot.contract`）：**3/3 PASS**（401 / 503 `COPILOT_NOT_CONFIGURED` / 只读能力可发现 4 项）。

**真实外部模型端到端：`NOT VERIFIED`**（需 `COPILOT_BASE_URL`/`COPILOT_MODEL`/`COPILOT_API_KEY`，未采购付费服务）。

## 27. Gate D：单一正式产品一致性（本轮）

`acct:demo-viewer`（`reader`，仅 `press01`）在**正式** PG + Cookie 会话下的实测：

| 动作 | 结果 |
| --- | --- |
| 登录 | 200 |
| OEE 读取 press01 | 200 |
| OEE 读取 press02（越权设备） | 403 `METRIC_AUTH_FAILED` |
| Gateway 状态查询 press01 | 200 |
| Gateway 状态查询 press02 | 403 |
| 配置草稿（合法形） | 403 `CONFIG_SCOPE_INSUFFICIENT` |
| 事实提交 | 403 `FACT_ENTRY_AUTH_FAILED`（缺少 recorder） |
| 周期确认 | 403 `CYCLE_AUTH_FAILED`（缺少 confirmer） |
| 冲突裁决策略发布 | 403 `POLICY_SCOPE_INSUFFICIENT` |
| `POST /auth/demo-session`（未开门禁） | 403 `DEMO_AUTO_SESSION_DISABLED` |

结论：只读能力经正式 RBAC 生效，写操作在服务端被拒（不是隐藏按钮）；演示自动会话端点在正式产品中默认关闭且需多重门禁（隔离库 + loopback + 非生产 + Cookie 认证）。`VITE_DEMO_MODE` 仅剩 `BusinessPanels` 内的 UI 简化开关（不影响服务端鉴权），不构成产品分叉。

## 28. Gate E：交付材料（本轮）

| 文件 | 内容 |
| --- | --- |
| `docs/product/ai-copilot-local-poc.md`（重写） | Copilot 调用链、4 项能力、使用方式、错误语义表、配置、验证状态（含 `NOT VERIFIED`）、安全边界 |
| `docs/product/operations-manual.md`（新增） | 登录/角色、七工作区、设备与生产数据、OEE 与 Replay、配置与回滚、演示账号边界、常见错误处理 |
| `docs/deployment-single-node.md`（既有） | 部署、环境变量、迁移、健康检查 |
| `docs/product/p012-config-closure.md` §23–§28 | 回滚、PG 重启/恢复、Copilot、一致性的实测证据 |

未虚构：软著登记与实际商业授权未办理，仅提供可整理材料（功能说明/技术结构/操作说明见上述文档）。

## 29. 回归（本轮受影响范围）

```
npm run build                      PASS
npm run lint                       PASS（既有 warning，未新增）
npx tsc -b                         PASS
verify:copilot.chain               16/16 PASS
verify:copilot.ui                  5/5 PASS
verify:copilot.contract            3/3 PASS
verify:product.w2biz               5/5 PASS（W2BIZ_UI_PORT=5281）
verify:product.w2oee               7/7 PASS（W2OEE_UI_PORT=5282）
verify:accept.mapping              3/3 PASS
```

编排注意：`w2biz`/`w2oee` 默认 UI 端口 5173 被本机其它项目占用，首次 0/5 是**我的编排错误**（未设 `W2BIZ_UI_PORT`），换端口后立即 5/5；不是产品回归。

## 30. P012 最终收口整改（本轮）

### 30.1 计划解析严格结构校验（真实缺陷修复）

`server/src/copilot/model.ts#parsePlan` 此前对结构缺陷**静默降级**（`toolCalls` 缺失 → 当作 0 次调用并返回 200）。
现在一律 `COPILOT_PLAN_INVALID`：

| 情形 | 结果 |
| --- | --- |
| 顶层为数组/标量 | 400 `COPILOT_PLAN_INVALID` |
| 缺少 `toolCalls` 或非数组 | 400 `COPILOT_PLAN_INVALID` |
| 缺少字符串 `explanation` | 400 `COPILOT_PLAN_INVALID` |
| `toolCalls[i]` 非对象 / `capabilityId` 非字符串 | 400 `COPILOT_PLAN_INVALID` |
| `payload` 为 null / 数组 / 标量 | 400 `COPILOT_PLAN_INVALID` |
| 重复能力、超上限 | 400 `COPILOT_PLAN_INVALID` |

验证：C16–C20（5 个负例，见 §31）。

### 30.2 结果驱动回答

新增 `composeAnswer()`（`server/src/copilot/agent.ts`）：**只**依据 Gateway 返回的 `data` / `readiness` / `reasonCodes` 生成面向用户的文本，
逐条形如"设备运行状态（press01）：status=AVAILABLE，verifiedRunningMs=91034。"；非 READY 时明确写"数据不足（readiness=…，原因码=…），不给出结论"。
前端 `copilot-nl-answer` 与"模型说明（计划意图，不是业务结论）"分区展示，原始结构化执行结果保留在下方可核验。
模型输出仅作为计划意图展示，不参与答案生成，故不可能编造设备状态/停机原因/指标。

验证：C21（答案含能力名/设备/真实字段）、U3b（Chromium 呈现答案区）。

### 30.3 Copilot 审计追溯

| 事件 | 审计 operation | 记录内容 |
| --- | --- | --- |
| 计划/参数被拒 | `copilot.plan.rejected` | actor、错误码、拒绝项（能力+码）、可发现能力、requestId/traceId |
| 执行成功 | `capability.*`（Gateway 写入） | actor、能力、设备、readiness、reasonCodes、auditId |
| 执行失败 | `capability.*_failed`（Gateway 写入） | actor、能力、设备、错误码与 issues |

密钥/模型原文不进入审计（C15 断言 0 行匹配；拒绝审计只记 `code`/`reason` 截断 200 字符）。

验证：C11 / C15 / C22。

### 30.4 真正的执行时撤权测试

C23：受控模型替身延迟 4s 返回计划 → 发现与计划阶段授权仍有效 → 在模型返回后、Gateway 执行前
用 SQL 撤销 `acct:demo-viewer` 的 press01 reader 授权 → 结果 `200`，`executions[0].ok=false`、
`code=CAPABILITY_AUTH_FAILED`、`result=null`（无业务数据泄露）→ 测试内立即恢复授权，库状态复原。
隔离门禁：`ACCEPT_CONFIRM=isolated-test` + 库名必须匹配 `forgepulse_p012_(accept|chain)*`。

### 30.5 交付材料

- `docs/delivery/third-party-licenses.md`：21 个直接依赖（MIT 17 / Apache-2.0 3 / ISC 1）+ 义务摘要 + 运行时外部组件（PG/Nginx/Docker）。
- `docs/delivery/copyright-preparation.md`：软件信息、功能说明、技术结构、操作材料、源码材料生成命令；明确**未提交登记、未取得证书、权利归属待定**。
- `docs/status.md` 顶部改为"P012 当前状态（以本节为准）"，并把历史一轮的"仍未完成"逐条标记为已解决；历史记录保留不改写。

## 31. 集中回归（本轮最终）

```
npx tsc -b                          PASS
npx tsc -p server/tsconfig.json     PASS（清理 5 处 verify 脚本未使用变量）
npm run lint                        PASS（无新增 warning）
npm run build                       PASS
verify:copilot.chain                24/24 PASS（含 C16-C23 新增 8 项）
verify:copilot.ui                   6/6   PASS（含 U3b 回答区）
verify:copilot.contract             3/3   PASS
verify:product.w2biz                5/5   PASS（W2BIZ_UI_PORT=5283）
verify:product.w2oee                7/7   PASS（W2OEE_UI_PORT=5284）
```

## 32. 验收隔离整改（本轮，安全收口）

### 32.1 问题（审查发现，已确认为真实风险）

旧版 `scripts/verify-copilot-chain.mjs` 直接在**业务验收库** `forgepulse_p012_chain_4` 上：
- 用 `update business_role_grant set revoked_at_ms=… where subject='acct:demo-viewer' and scope_id='press01'`
  撤销真实授权，再用 `set revoked_at_ms=null` **批量恢复**；
- 用固定 `sleep(1200)` 判断"发现已完成、执行未开始"的竞态；
- 隔离仅靠 `ACCEPT_CONFIRM` 环境变量 + 库名正则。

### 32.2 现在的实现

| 要求 | 实现 |
| --- | --- |
| 不修改真实授权 | 脚本从源库 `pg_dump` → `pg_restore` 到**自建** `forgepulse_p012_copilotverify_<nonce>`；源库只读，测试结束删库 |
| 校验实际连接身份 | `select current_database()、current_user、inet_server_addr()、current_setting('port')` + 写入随机 nonce 标记表并回读（C0a） |
| 不只靠环境变量/库名 | 功能证明：在验证库中创建**仅该库存在**的测试主体 → 通过 API 登录成功（C0b），证明 API 连的就是验证库 |
| 只操作自己的 grant | 测试主体用 `pg-accept-seed` 创建，`grant_id` 精确为 `copilot-verify-<nonce>-press01`；撤权 `where grant_id=? and revoked_at_ms is null`，**无批量恢复** |
| 确定性同步点 | 受控替身 `hold` 模式挂起计划响应；测试轮询 `/__status` 确认"计划请求已到达"（=发现已完成）→ 撤权 → `/__release` 释放 → Gateway 执行 |
| 无遗留 | `finally` 中按精确 subject/grant 删除授权/凭据/主体、`drop table` 标记、`DROP DATABASE`；清理失败则记录 FAIL 并以非零退出 |
| 源库未被改写 | 前后快照 `facts|eval|audit|active grants|principals` 比对（C25） |

### 32.3 实测（29/29 PASS）

```
C0a 验证库连接身份与标记          db=forgepulse_p012_copilotverify_<nonce> user=postgres addr=local marker=1
C0b API 确实连接验证库            仅验证库存在的主体登录 200
C23 执行前撤权（确定性同步点）     sync=true revoke=copilot-verify-<nonce>-press01 status=200 ok=false
                                  code=CAPABILITY_AUTH_FAILED result=null（无数据泄露）
C24 验证库授权状态自洽            subject=acct:copilot-verify-<nonce> state=1|true
C25 源验收库未被改写              11|8|98|29|5 → 11|8|98|29|5（facts|eval|audit|active grants|principals）
C26 清理无遗留                    grant=1 → 0|0|0；验证库 DROP 后仍存在=0
其余 C1–C22 全部 PASS
=== 29/29 PASS ===
```

补充核对（人工 PG 查询）：`acct:demo-viewer` 在 `forgepulse_p012_chain_4` 的授权仍为 `revoked_at_ms = NULL`；
库列表仅 `forgepulse_p012_chain_4` 与 `forgepulse_p012_chain_4_restore`，**无验证库残留**。

### 32.4 附带改动

- `scripts/pg-accept-seed.ts`：允许库名模式扩展为 `forgepulse_p012_(accept|chain|copilotverify)*`（仍拒绝其它库）。
- `verify:copilot.ui` 本轮复跑 6/6 PASS（该测试只读业务数据，写的是正常能力调用审计）。

### 32.5 回归

```
verify:copilot.chain    29/29 PASS（含隔离 4 项 C0a/C0b/C24/C25/C26）
verify:copilot.ui        6/6  PASS
tsc -b / tsc -p server / lint / build  PASS
```
