# P015 Handoff — PostgreSQL 单数据库收敛（进行中）

- 基线：`927ce33`（ADR + P015 已批准）
- 状态：**运行时已收敛为 PostgreSQL-only；双方言代码与旧测试套件尚未清理完毕**（P015 **未完成**）

## 已完成（本轮，可验证）

| 项 | 变更 |
| --- | --- |
| 数据库驱动 | `server/src/db/database.ts`：删除 `SqliteDatabase`（`node:sqlite`）、SQLite 参数归一化、`schema.sqlite.sql` 解析；`SqlDialect` 仅 `'postgres'` |
| 打开数据库 | `openDatabase()` 只接受 `postgres://`；缺 `DATABASE_URL`、协议不符、连接失败一律抛 `DatabaseTargetError`，**不创建 SQLite 文件、不回退内置库** |
| API 启动 | `server/src/api/index.ts`：删除 `P002_DB`/`.data/p002.sqlite` 默认与 SQLite `BUILTIN` 起始配置分支；未配置 `DATABASE_URL` → 退出码 1 + 明确提示；日志只打印 `postgres host:port/db`（不含凭据） |
| CLI | `server/src/config/cli.ts`、`server/src/replay/cli.ts` 只读 `DATABASE_URL` |
| 启动脚本 | `scripts/runtime-lib.sh` 新增 `require_postgres()`（`start.sh` 在启动 API 前调用，无 PG 即 exit 3）；`db_kind/db_summary/db_warning` 改为 PG-only；`status.sh` 优先显示 API 实际使用的库（`api.meta` 的 `dbTarget`） |
| 初始化脚本 | `deploy/scripts/seed-admin.ts` 只接受 PostgreSQL 连接串 |
| 删除 | `server/src/db/async/*`（SQLite worker 桥）、`server/src/verify/p004-1`（SQLite 专有验证）、`verify:p004.1` 脚本 |
| 测试调整 | `scripts/verify-startup-paths.mjs` S5 由"SQLite 内置配置"改为"未配置 DATABASE_URL → 拒绝启动且不创建 .sqlite 文件" |

实测：

```
env -u DATABASE_URL node_modules/.bin/tsx server/src/api/index.ts
→ [forge-pulse] 拒绝启动：未配置 DATABASE_URL …（exit 1，无 .sqlite 文件）

env -u DATABASE_URL ./scripts/start.sh → exit 3（preflight 明确提示）
DATABASE_URL=… npm run start:chain     → api/ui/sim/collector 全起，source 显示 PostgreSQL …
```

回归：`verify:p013.dock` 15/15、`verify:p013.deviceCard` 5/5、`verify:login.closure` 6/6、`verify:startup` 6/6；
`tsc -b` / `tsc -p server` / `lint` / `build` 通过；`forgepulse_p012_chain_4` 未变（facts=11 / production.count=1 / eval=8 / cv=3）。

## 未完成（P015 仍需继续）

1. **迁移层双方言**：`server/src/db/migrations/index.ts`（750 行）仍保留 `dialect === 'postgres'` 分支与 `schema.sqlite.sql` 引用；
   `server/db/schema.sqlite.sql` 仍在仓库中。删除需逐条验证 20 个迁移在 PG 上等价（含 015 的 SQLite 重建分支）。
2. **历史验证套件**：`server/src/verify/{p003,p005*,p010*,p011*}` 多数以 SQLite 夹具运行（`P002_DB=.data/*.sqlite`），
   现在会因 `openDatabase` 拒绝 SQLite 而失败。需要逐个迁移到隔离 PG 库，或在确认业务覆盖已由 PG 套件等价覆盖后退役。
3. **文档口径**：README、`docs/deployment-*.md`、`docs/product/operations-manual.md` 仍有 SQLite 说明与 `P002_DB` 示例，需要改写为 PG-only（含本地 PG 启动、隔离库命名、备份恢复）。
4. `docs/status.md` 需补 P015 状态；ADR 完成判据 2/3/4 尚未全部满足（迁移一致、PG 测试覆盖、文档）。

## 恢复执行起点

```bash
git log --oneline -1                 # 期望本提交
rg -n "sqlite" server/src server/db   # 先出清单
npx tsc -p server/tsconfig.json      # 应保持通过
```

建议顺序：① 迁移层去 SQLite → ② 用隔离 PG 重建 `verify:p010.*` 等核心套件 → ③ 退役无法等价覆盖的旧套件并记录 → ④ 文档与状态收口。
