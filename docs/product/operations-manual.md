# 正式用户操作手册（ForgePulse）

> 覆盖已交付功能。所有截图/数值均来自真实运行（PostgreSQL 验收库）。未验证事项单独标注。

## 1. 登录与身份

登录页（深色工业风）：品牌标识 + 「平台登录」标题，账号/密码输入框带标签与焦点高亮，提交按钮为整体宽度主按钮。
口令错误时表单内出现红色错误条并给出可行动文案（"账号或密码不正确，请重新输入。"），不区分"账号不存在/密码错误"以避免账号枚举。
窄屏（≤390px）下卡片自适应且无横向滚动。截图：`docs/screenshots/login-desktop.png`、`login-error.png`、`login-mobile.png`。

> **先确认在看哪套数据**：`npm run status` 会打印 API 实际使用的数据源。
> 只有 PostgreSQL（ADR-postgresql-only）。登录页与启动输出都会显示实际连接的库；未配置 `DATABASE_URL` 时 API 拒绝启动。
> 显示 `PostgreSQL <host>:<port>/<db>` 才是正式库。启动日志同样会打印并给出 ⚠ 提示。

- 入口：浏览器访问部署地址 → 登录页。
- 账号体系为**正式 B3 身份**：主体 + 口令 → 服务端签发 Cookie 会话（HttpOnly；不写 localStorage）。
- 角色：`reader`（只读）、`recorder`（录入事实）、`confirmer`（确认事实/确认产量）、`approver`（审批配置/策略）。
- 设备作用域按 `EQUIPMENT` 授权：账号只能看/操作被授权的设备。

会话失效（401）时页面提示重新登录；登出后会话立即失效。

## 2. 工作区导航

正式产品共七个工作区（唯一导航；旧 Dashboard 页面与迁移页已移除）：

| 工作区 | 用途 |
| --- | --- |
| 设备总览 | 设备卡、运行/停机/故障状态、关键计数 |
| 设备详情 | 单台设备的时间线、采集点、派生结果 |
| 历史分析 | 事件与周期的历史窗口查询 |
| OEE 看板 | A/P/Q/OEE 四项 + 设备对比 + 趋势（数值全部来自服务端评价） |
| 采集诊断 | 采集链路健康、诊断解释 |
| 生产业务 | 事实录入/确认、周期确认、生产产量、策略 |
| 配置治理 | 配置草稿、校验、审批、生效、**回滚**、版本历史 |
| Copilot | 只读能力工作台 + 自然语言查询（见《AI Copilot 使用与限制》） |

## 3. 设备与生产数据查看

1. 设备总览按设备卡展示状态；点击进入详情。
2. 详情页选择时间窗口（`datetime-local`），服务端返回区间与事实证据。
3. 数据不足时显示明确状态（如 `INSUFFICIENT`），**不会**用估算值填充。

## 4. OEE 评价与历史

1. 进入 `OEE 看板` 或 `生产业务 → OEE`。
2. 选择设备与窗口，或点"最近一次正式评价"（服务端返回其真实窗口，前端不自造秒级窗口）。
3. 结果包含 Availability / Performance / Quality / OEE 与 `readiness`（`READY` / `ESTIMATED` / `INSUFFICIENT_DATA`）。
4. 历史与 Replay：Replay 使用历史规则版本与显式 `evaluationAt`，只读，不写任何事实/评价。

> 口径提示：Performance 低常见于"评价窗口远大于已确认周期覆盖"。窗口 91 秒、仅 14 秒有已确认加工（10 件 × 1400ms）时，Performance ≈ 15.4%。这是窗口口径，不是公式错误。

## 5. 配置与历史回滚

1. `配置治理` → 以当前生效版本为基线编辑（结构化表单；JSON 在"工程师高级"）。
2. 提交草稿（需 `baseActiveConfigVersionId`：并发保护）。
3. 另一账号审批（提交者不得自审自批 → 403）。
4. 生效：提交 `expectedContentDigest` + `expectedActiveConfigVersionId`（并发基线）。
5. **回滚**：选择历史版本 → 提交同样的两要素。成功返回 200 并生成 `origin=rollback` 的新版本；历史版本不删除。
6. 冲突语义：并发基线过期 → 409 `CONFIG_RELEASE_STALE_BASE`；内容摘要不符 → 409 `CONFIG_DIGEST_MISMATCH`。
7. 所有动作写入 `config_audit`（主体、动作、版本、时间）。

## 6. 只读角色（reader）

- 可做：登录、设备总览/详情（采集元数据）、历史查询、OEE 读取、Copilot 只读查询（限授权设备）。
- 不可做（直接构造 HTTP 请求同样被拒）：配置草稿 → 403 `CONFIG_SCOPE_INSUFFICIENT`；事实提交 → 403 `FACT_ENTRY_AUTH_FAILED`；
  周期确认 → 403 `CYCLE_AUTH_FAILED`；策略发布 → 403 `POLICY_SCOPE_INSUFFICIENT`；跨设备读取 → 403。
- 界面按授权禁用写按钮并说明原因；无权设备的详情页只展示采集元数据 + 权限提示，不出现业务输入表单。

## 7. Copilot 使用与限制

见 `docs/product/ai-copilot-local-poc.md`。要点：只读、经 Gateway 执行、执行时再授权、模型不可用时显式报错、不开放写操作。

## 7.1 运行环境与数据源

正式产品只有一套界面（七工作区）。启动脚本会明确打印当前数据源：

| 数据源 | 来源 | 说明 |
| --- | --- | --- |
| PostgreSQL | `.env.local` 的 `DATABASE_URL`（**唯一支持**） | 界面显示「数据库：PostgreSQL …」；未配置时 API 拒绝启动（ADR：PostgreSQL 单数据库） |

采集输入（模拟从站 / 现场设备）与现场验证状态在页面顶部单独标注，与数据库来源互不替代。
用 `npm run ps` 可查看本项目进程与端口（不会列出其它项目）。

## 7.14 全局助手（Copilot）

- 入口：所有已认证页面右下角「助手」按钮（默认收起）；展开为右侧面板，窄屏为底部全宽抽屉。
  同一登录会话内切换工作区不会丢失对话；**登出/切换账号立即清空**（对话只存在内存，不写浏览器存储）。
- 两类能力：
  - **帮助**：解释当前页面、字段与指标口径、操作步骤、常见错误与权限提示。内容来自服务端内置产品说明，
    **不需要外部模型**；帮助文本不写死设备数量/ID，"当前账号可读哪些设备"由服务端按你的授权实时计算；
  - **查询（只读）**：按你当前的角色与设备作用域发现能力，经服务端 Gateway 执行并写审计。
    页面上下文只作查询提示（工作区、`/equipment/:id` 设备、生产业务已选设备、OEE 面板的有效窗口），**不参与授权**。
- 错误按类型分别提示，不会用帮助掩盖原因：
  - 模型**明确未配置**（`COPILOT_NOT_CONFIGURED`）→ 回落内置帮助并标注「不是业务分析结果」；
  - 401 会话失效 / 403 权限不足 / 网络或服务不可达 / 5xx 服务异常 → 各自提示，均**不**回落为帮助。
- 会话隔离：同一浏览会话内切换工作区对话保留；**登出或直接切换账号**（同一页面内完成，不会刷新页面）
  会清空对话、输入与页面上下文；此前未完成的请求即使在切换后才返回，也会被丢弃——不会写进新账号的会话，
  也不会改变新账号的“正在处理”状态。
- 完整对话视图仍保留在 `/copilot`（不在主导航，避免与全局面板重复）。
- 「工艺与分析」只有两个页签：**生产效率分析（OEE）** 与 **历史事件与周期**；尚未实现的分析方向不显示在界面里
  （产品路线见 `docs/product/product-charter.md`）。
- 越权设备/工具一律由服务端拒绝（`403 CAPABILITY_AUTH_FAILED` / 计划校验 400），界面只显示真实错误。

## 7.15 本地完整采集链路与"在线"口径

```bash
npm run start:chain             # 模拟从站 + Collector + API + UI（推荐）
npm run start -- --with-sim     # 等价写法（注意 npm 的 `--` 分隔符）
npm run status                  # 四段状态（api/ui/sim/collector）
npm run stop -- collector       # 只停某段
```

- 只执行 `npm run start` 时**不会**启动模拟从站与 Collector（正式环境安全默认），`npm run status` 会显示
  `sim 未运行 / collector 未运行`；需要本地联调数据时用上面的 `start:chain`。

- **Collector 配置权威性**：`--with-sim` 生成的 Collector 配置以 **API 当前有效设备配置**（`GET /api/v1/equipment`）为准，
  模拟器只提供 host/port；设备集合或 Unit ID 与模拟器不一致时启动直接失败（不会静默用默认值）。
- **在线**判定：以**通信时间**为准（Collector 心跳/轮询成功的 `lastSuccessAt`，退化为健康上报 `updatedAt`），
  与「最近信号变化 `signalAgeMs`」分开；设备静止不判为通信中断，采集停止超过 `FORGEPULSE_COMM_STALE_MS`（默认 120s）
  才标记 `stale` 并显示「通信中断 · 数据过期」。
  记录过期时设备卡显示「通信中断 · 数据过期」，顶部「在线」不计入该设备——**API/SSE 连得上不代表设备通信正常**。
- **统计口径**：顶部「数据库累计事件 / 累计周期」来自服务端计数（含历史）；KPI 里的「下拉缓冲」与
  「观测窗口」是页面侧另外两个口径，三者不应强行相等。

## 7.16 派生管线运维（P017）

```bash
npm run derive:init -- --all                       # 受控建立检查点（一次性全量；API 启动不会自动做）
npm run derive:init -- --equipment press01          # 单设备
npm run derive:buckets -- --equipment press01 --from <ms> --to <ms>   # 历史 15 分钟桶补算
FP_DERIVATION_WORKER=0 npm run start                # 只收事实不派生（排障）
```

- 采集只负责**事实入库**：`POST /api/v1/ingest` 的 `derived` 为空表示"已排队"，**不是派生失败**；
  派生由 API 进程内的数据库驱动执行器按设备增量推进（同设备串行、跨设备并行、失败退避重试、重启续跑）。
- 新设备或检查点被删除时，派生**不会**自动全量；需要显式执行 `derive:init`。执行器对每台设备单次最多重算
  192 个统计桶（2 天），更早区间用 `derive:buckets` 显式补。
- 观测：`GET /api/v1/metrics/runtime` 的 `forgepulse_derivation_backlog`（到期任务）、`_tasks_failed_total`、
  `_duration_ms`（load/compute/write/bucket 分段）与 `forgepulse_stat_bucket_writes_total`；
  库内 `derivation_task` 的 `attempts/last_error` 表示重试中的任务，`derivation_checkpoint.version` 表示推进次数。
- 队列文件是**单写者**的（原子独占 `O_CREAT|O_EXCL`）：第二个 collector 进程拿不到所有权会**直接 exit 3**
  （`QUEUE_OWNER_CONFLICT`），不进入采集/投递，也不写、不覆盖、不隔离、不删除队列文件。
- **不自动接管残留锁**：持有者异常退出后锁文件会留下（内含已退出的 PID）。此时启动会以
  `QUEUE_OWNER_STALE_LOCK`（PID 可读但进程不存在）或 `QUEUE_OWNER_LOCK_UNREADABLE`（PID 尚未写入/不可读）
  **拒绝启动**，绝不 `rename`/删除别人的锁文件——自动判定"死进程"在容器重启、PID 复用场景下不可靠。
  受控恢复流程（仅运维执行，见下），**不要**在采集正常运行期间操作。

### 7.16.1 残留锁的受控恢复（runbook）

```bash
npm run status                                   # 1. 确认 collector 未在运行（无 pid / 进程不存在）
ps -p "$(cat .data/collector-local-queue.json.owner 2>/dev/null)" || true   # 2. 确认锁里的 PID 已退出
cp .data/collector-local-queue.json /tmp/queue-backup-$(date +%s).json      # 3. 备份队列（含未投递事件）
rm -f .data/collector-local-queue.json.owner                                # 4. 人工删除残留锁
npm run start -- --with-sim                                                 # 5. 重新启动（新的 wx 独占成功）
```

- 若第 2 步显示的 PID **仍在运行**：说明另一个 collector 正在采集，**不要**删锁，先停掉那个进程或改用其他队列路径。
- 若 `collector` 启动报 `QUEUE_OWNER_CONFLICT`：属于"仍有活跃持有者"，同样按上面判断，不要强删。

## 7.17 压力测试与采集环境的资源隔离

`verify:p017.perf` 会灌入 10 万–100 万事件并执行 `pg_dump`/批量写入，与正在采集的栈共用同一 PostgreSQL
实例时会把 ingest 拖慢，导致 Collector 队列溢出（2026-12-11 曾因此丢弃 5,409 条事件）。

- 脚本自带预检：检测到本机 `FP_API_PORT`（默认 8104）健康时**默认拒绝运行**（`exit 2`）。
- 推荐做法：在**独立的 PostgreSQL 实例或独立机器**上运行（脚本自建 `forgepulse_p017_perf_*` 库并在结束时删除）。
- 确需同机运行：先 `npm run stop -- collector`（只停采集，不影响 API/UI），或显式设置
  `P017_ALLOW_SHARED_HOST=1` 并接受风险。
- 其它验证脚本（`verify:p017.incremental` / `verify:p017.backlog`）同样以 `pg_dump` 克隆生产库，
  建议在采集低峰或停 Collector 时运行；它们只读源库，但会占用磁盘与 CPU。
- 派生任务用 `generation` 做并发保护：Worker 只删除自己读到的那一代，期间新登记的任务保留到下一轮；
  达到单次读取上限时任务保留并立即续跑（不依赖周期刷新）。

## 7.2 账号是跟**数据源**绑定���（常见误解）

主体与口令存在数据库里，换数据源=换账号体系。两套栈的账号**互不通用**：

| 数据源 | 已有主体（示例） | 说明 |
| --- | --- | --- |
| PostgreSQL 验收库（`forgepulse_p012_chain_4` 等） | `acct:admin`、`acct:approver2`、`acct:confirmer`、`acct:recorder` | 由受控初始化脚本创建；口令由用户自行设定，不写入本手册。历史测试库里的 `acct:demo-viewer` 仅为测试数据，产品不再预置演示账号 |

判断"某主体是否存在"而不是猜：

```bash
# PostgreSQL（只读查询：主体与授权）
docker exec -e PGPASSWORD=postgres postgres psql -U postgres -d forgepulse_dev -c "select subject, role, scope_id from business_role_grant order by 1,2,3 limit 20"
# PostgreSQL
docker exec postgres psql -U postgres -d forgepulse_p012_chain_4 -t -A -c "select subject from business_principal"
```

账号属于具体数据库：换库就等于换账号集合（不存在"在另一个库里找回"）。切换方式：

```bash
printf 'DATABASE_URL=postgres://<user>:<pass>@<host>:5433/forgepulse_p012_chain_4\n' >> .env.local   # 已 gitignore
npm run stop && npm run start
npm run status            # 确认 source 显示 PostgreSQL 才算切换成功
```

## 8.1 常见误判：登录 401 不代表密码错误

账号是**库内数据**：某个库如果从未被初始化过该主体，登录一定返回「账号或密码不正确」——
这是防枚举的统一文案，不是"密码错了"的提示。

诊断顺序（只读）：

```bash
docker exec postgres psql -U postgres -d forgepulse_dev -c "select subject, status from business_principal order by 1"
docker exec postgres psql -U postgres -d forgepulse_dev -c "select subject, algorithm from business_password_credential order by 1"
docker exec postgres psql -U postgres -d forgepulse_dev -c "select \"subject\", role, scope_kind, scope_id, revoked_at_ms from business_role_grant order by 1"
```

恢复某个本地测试账号（不重建库、不清数据；口令写入 `.run/`，不进 Git/日志）：

```bash
DATABASE_URL=postgres://…/forgepulse_dev \
SEED_ADMIN_SUBJECT=acct:confirmer SEED_ADMIN_PASSWORD="$(cat .run/…)" \
SEED_ADMIN_EQUIPMENT=press01,press02,press03,welder01 SEED_ROLES=confirmer,reader \
npx tsx deploy/scripts/seed-admin.ts
```

> 典型现象：`acct:confirmer` 在 PostgreSQL 验收库 `forgepulse_p012_chain_4` 中存在，但在本地开发库
> `forgepulse_dev` 中从未初始化 → 本地登录 401。用上面的种子脚本按需补齐即可。

## 8. 本地账号初始化（PostgreSQL）

新建的开发库是**空库**：没有任何主体，因此任何账号登录都会返回 401。用正式认证服务初始化（幂等）：

```bash
# 只读账号（最小权限：仅 reader，且仅 press01）
DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5433/forgepulse_dev \
SEED_ADMIN_SUBJECT=acct:viewer \
SEED_ADMIN_PASSWORD='<自己设定的强口令，≥12 位，勿提交>' \
SEED_ADMIN_EQUIPMENT=press01 \
SEED_ROLES=reader \
npx tsx deploy/scripts/seed-admin.ts
```

- `SEED_ROLES` 缺省为 `approver,confirmer,recorder,reader`（管理账号）；创建只读账号请显式传 `reader`。
- 口令由 IdentityRepository 加盐哈希存储，脚本不会输出或记录口令；**不要把口令写进代码或文档**。
- `SEED_ROLES` 只接受已知角色（`approver,confirmer,recorder,reader`）；写错会**明确失败**并列出被拒的角色。
- 首次准备开发库：`createdb -h 127.0.0.1 -p 5433 -U postgres forgepulse_dev`（或用容器内的 `psql -c "CREATE DATABASE …"`），随后 `npm run start --with-sim` 会自动建表迁移。
- 登录时主体名要写**完整**（如 `acct:viewer`，不是 `viewer`）。
- **账号跟着数据库走**：登录页顶部显示实际连接的库（如「数据库：PostgreSQL 127.0.0.1:5433/forgepulse_dev」）。
  不同 PostgreSQL 库的账号互不通用——用另一个库的账号登录会返回「账号或密码不正确」，这不是密码错误，而是该主体不在当前库中。
  切换：改 `.env.local` 的 `DATABASE_URL` 后 `npm run stop && npm run start:chain`。

## 9. 常见错误与处理

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 页面提示"无法连接正式后端…不可达" | API 未启动/端口不符 | `npm run status` 看 health；`curl /fp-runtime.json` 的 `apiBase` 应等于 `npm run status` 里的 api 端口 |
| 报错里的端口是旧端口 | 浏览器仍在运行上一次构建的旧页面（SPA 不会自动重载） | 强制刷新一次（⌘⇧R / Ctrl+F5）；`npm run start` 已把实际 API 地址内联注入 `index.html` 并给静态资源加版本参数 |
| 页面提示"跨域被拦截（后端可达…）" | 页面 Origin 不在服务端白名单（常见：页面用 `localhost`，白名单只有 `127.0.0.1`） | 用与服务端 `FORGEPULSE_ALLOWED_ORIGINS` 一致的地址打开；`npm run start` 默认已同时放行两个环回别名 |
| 登录后仍停在登录页 | 页面与 API 跨站点导致 `SameSite=Strict` 会话 Cookie 未被保存 | 前端会把环回别名对齐到页面 Host；如自定义了地址请保持同站 |
| 登录返回 401 | 主体不存在或口令错误（新库默认无账号） | 见 §8 初始化账号；提示文案不会区分"账号不存在/口令错误"（防枚举） |
| 401 会话失效 | Cookie 过期或服务重启 | 重新登录 |
| 403 `CONFIG_SCOPE_INSUFFICIENT` | 无该设备配置写权限 | 换有权限的账号或让管理员授权 |
| 403 `CYCLE_DUTY_SEPARATION` | 映射审批人不得同时确认产量 | 换另一 confirmer |
| 409 `CONFIG_RELEASE_STALE_BASE` | 并发基线过期 | 刷新版本后重试 |
| 409 `CONFIG_DIGEST_MISMATCH` | 目标内容已变更 | 重新读取摘要后重试 |
| OEE 显示 `INSUFFICIENT_DATA` | 事实/策略不足 | 查看 `reasonCodes`；补齐事实或策略引用 |
| Copilot 503 `COPILOT_NOT_CONFIGURED` | 服务端未配置模型 | 配置 `COPILOT_*` 后重启 API |
