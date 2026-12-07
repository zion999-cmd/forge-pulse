# P012 Handoff — Gate C/D/E 未完成（恢复用）

- 状态：**A/B PASS，C/D/E 未开始**（P012 整体 **未验收**）
- 当前 SHA：`e8c2197`（分支 `main`，已推送 `zion999-cmd/forge-pulse`）
- 本文件用途：执行中断时的准确断点；恢复时从这里直接继续，**不要重建任务体系、不重复已完成开发**。

## 1. 环境现状（恢复时先核对）

| 项 | 值 |
| --- | --- |
| PostgreSQL | 容器 `postgres`，`localhost:5433`，用户 `postgres/postgres`（本机开发） |
| 正式验收库（源） | `forgepulse_p012_chain_4`（**保留，勿重建/勿清空**） |
| 恢复验证库 | `forgepulse_p012_chain_4_restore`（由 `pg_dump -Fc` + `pg_restore` 得到） |
| API（源库） | `http://127.0.0.1:8104`，env：`DATABASE_URL=<源库>`、`PLANT_CONFIG=server/config/plant.poc.json`、`FORGEPULSE_COOKIE_AUTH=1`、`FORGEPULSE_ALLOWED_ORIGINS=http://127.0.0.1:5279`、`FORGEPULSE_COOKIE_SECURE=0` |
| API（恢复库） | `http://127.0.0.1:8105`，同上但 `DATABASE_URL=<恢复库>` |
| UI | `http://127.0.0.1:5279`（`VITE_API_BASE=http://127.0.0.1:8104`、`VITE_DATA_SOURCE=live`） |
| 备份产物 | `/tmp/pgbak/chain4.dump`（761,546 bytes，candidate 格式）；容器内 `/tmp/chain4.dump` |

账号（仅本机演示库，密码来自 `.data/demo/*.txt` 与本 Handoff 记录，**不要提交**）：
`acct:admin`（approver/confirmer/reader/recorder）、`acct:approver2`（approver）、`acct:confirmer`（confirmer）、
`acct:recorder`（recorder）、`acct:demo-viewer`（reader，仅 SQLite 演示栈）。

## 2. 已完成（有证据，勿重复）

### Gate A 配置回滚 PASS
- 正例：草稿 201 → approver2 独立审批 200 → 生效 200 → 回滚 200，产出 `cv-plant-rollback-rb-…`（`origin=rollback`）；
- 反例：过期并发基线 → `409 CONFIG_RELEASE_STALE_BASE`；错误摘要 → `409 CONFIG_DIGEST_MISMATCH`；
- PG：3 个版本（1 active + 2 archived）与审批主体均可追溯，`config_audit` 有 rollback 记录；
- Chromium：配置工作台列出 4 条版本（含 rollback 版本），截图 `docs/screenshots/pg-config-history.png`。

### Gate B 持久化与恢复 PASS
- 重启前：`facts=11 cv=3 audit=28 eval_rows=8 oee_digest=c1ce1695db71 claims=10`；
- `docker restart postgres` 后数值一致（`audit` 差异来自 01:29:21 的 `business.metric.replay` 记录）；
- 备份→隔离恢复：`pg_dump -Fc` + `pg_restore --no-owner` 到 `…_restore`，计数与 digest 与源库一致；
- 恢复库业务验证：第二套 API（8105）经 `pg_stat_activity` 证明连的是恢复库，OEE 查询 200（A 100%/P 15.4%/Q 100%/OEE 15.4%），Replay 200 `REPRODUCED`，8 行评价未变；
- 真实缺陷修复：PG 重启导致空闲连接 `57P01` 未被处理 → 进程退出；已在 `server/src/db/postgresDatabase.ts` 注册 `pool.on('error')`（记录 `db.pool_error`，不重试写、不猜成功）；复验同进程内重启 PG 后 API 存活且查询正常。

### 已通过的 OEE 证据（Gate A/B 期间）
- 正式评价四项持久化（PG `metric_evaluation` 8 行，`oee=15.4% READY`）；
- 独立手算：`A=100%`、`P=1400ms×10/91034ms=15.38%`、`Q=100%`、`OEE=15.4%`（窗口口径问题，非公式错误）；
- Chromium/HTTP/PG 三端一致，截图 `docs/screenshots/pg-oee-panel.png`。

## 3. 未完成（Gate C/D/E）

### Gate C — Copilot 完整业务闭环（**最大剩余工作量**）
现状：`server/src/copilot/model.ts`（配置/计划解析/`requestPlan`）+ `POST /api/v1/business/copilot/ask`（会话鉴权、只读白名单、返回计划）+ `scripts/verify-copilot-contract.mjs`（3/3：401 / 503 `COPILOT_NOT_CONFIGURED` / 能力可发现）。
**缺口（按顺序）**：
1. 能力发现必须按当前主体 RBAC + 设备作用域过滤（当前只用全量非写能力）；复用 `BUSINESS_CAPABILITIES` 与 `identity.authorize`，不要在 Copilot 内再造白名单；
2. 计划参数严格 Schema 校验（字段/类型/必填/未知字段/设备作用域/只读性），拒绝即失败；
3. **通过 Gateway 实际执行**（`server/src/capabilities/gateway.ts` 的 invoke 路径），执行时再次鉴权；返回真实业务结果；
4. Copilot 审计（复用 B4：`audit_business`/`config_audit`，记录主体/能力/设备范围/结果，不含密钥）；
5. 正式 UI 自然语言入口（`src/pages/Copilot/index.tsx` 现有能力调用台之上扩展，不新建聊天后台）；
6. 12 项专项（受控模型替身 + 真实 Gateway/PG）：合法查询、无权限不可发现/不可执行、未知能力、非法/越权参数、执行时权限变化、Gateway 冲突、Gateway/DB 失败、模型输出非法、模型失败、设备作用域隔离、结果与正式 API 一致、审计正确、Chromium 闭环；
7. 真实模型端到端：**NOT VERIFIED**（需 `COPILOT_BASE_URL` / `COPILOT_MODEL` / `COPILOT_API_KEY`，服务端环境变量，未购买服务）。

### Gate D — 单一正式产品一致性
- 核对正式 UI 七工作区、Cookie 会话路径、只读账号 `acct:demo-viewer` 写反例（HTTP 直接构造）；
- 检查并移除残留的运行模式分叉（`VITE_DEMO_MODE` 已移除；`FORGEPULSE_DEMO_AUTO_SESSION` 端点仍存在但演示栈不再启用 —— 需确认是否需要下线或标注）；
- 设备总览/详情/采集点/历史/诊断/生产业务/OEE 导航与数据完整性复查。

### Gate E — 交付材料
- 部署与启动手册、环境变量、迁移、健康检查、故障排查；
- PG 备份/隔离恢复操作说明（可直接复用 §1 的命令与退出码）；
- 正式用户操作手册、演示只读账号说明、Copilot 使用与限制；
- 第三方依赖与许可证清单、软著准备材料（功能说明/技术结构/操作说明/源码目录）。
- 现有素材：`docs/deployment-single-node.md`、`docs/product/demo-guide.md`、`deploy/scripts/*`、`docs/product/p012-config-closure.md`、`docs/product/ui-completeness-audit.md`、`docs/product/ai-copilot-local-poc.md`。

## 4. 恢复执行的第一步

```bash
cd /Users/bx/Workspace/oee
git log --oneline -1                      # 期望 e8c2197
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8104/api/v1/health   # 期望 200
docker exec postgres psql -U postgres -t -A -c "select count(*) from metric_evaluation" -d forgepulse_p012_chain_4
```

然后直接做 Gate C 第 1–3 步（能力发现 → 校验 → Gateway 执行），每一步都要有 HTTP + PG + 审计证据；不要重跑 Gate A/B。

## 5. 风险与注意事项

1. `forgepulse_p012_chain_4` 是唯一带完整业务证据的库，**禁止清空/重建**；
2. Replay 曾两次 404：均因使用**被取代的旧 evaluation_id**；取当前 `metric_key='oee'` 的 `evaluation_id` 即可 200；
3. 演示栈（`npm run demo`）使用 SQLite 与独立账号体系，与 PG 验收链互不影响；不要用它替代 PG 验收；
4. Copilot 目前**不是完整 Copilot**：只有"问题 → 计划"，没有执行与审计；
5. 未提交任何真实密码/密钥；`.data/demo/*.txt`、`deploy/.env`、`deploy/.env.copilot` 均在 gitignore。
