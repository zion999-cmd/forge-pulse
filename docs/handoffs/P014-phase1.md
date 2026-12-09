# P014 首期 Handoff — 用户与权限管理 + 管理审计查询

- 基线：`f596087`；分支 `p014-phase1`
- 依据：`docs/proposals/P014.md` §4（已批准范围：用户与权限 + 管理审计，管理端 AI 只读）
- 状态：**服务端与 UI 闭环已完成并通过验证；浏览器端到端（Chromium）尚未执行**

## 1. 权限模型（不新建身份系统）

**管理作用域边界（本轮加固）**：`admin`/`auditor` **只**在受控管理作用域（`PLANT` + `scopeId='PLANT'`）内有效；
设备/产线级同名角色不产生管理权限（`ADMIN_SCOPE_INVALID`）；这两个角色**不能**通过管理 API 授予
（`ADMIN_GRANT_RESERVED`，仅受控初始化脚本可建立）；业务 `PLANT` 仍按 D-07 默认拒绝，未因管理规则放宽。


| 管理动作 | 允许角色 | 说明 |
| --- | --- | --- |
| `admin.user.read` | `admin`、`auditor` | 查看用户与授权 |
| `admin.user.manage` | `admin` | 创建/停用/重置口令 |
| `admin.grant.manage` | `admin` | 授予/撤销角色与设备范围 |
| `admin.audit.read` | `admin`、`auditor` | 管理审计检索 |

- `approver` 不获得任何管理权限（`ACTION_ROLES` 独立矩阵，未改动既有业务角色语义）。
- 迁移 `021_admin_roles`：扩展 `business_role_grant.role` 枚举（`admin`/`auditor`）+ 审计检索索引；
  默认拒绝——只有被显式授予的账号才拥有管理动作。
- 初始化：沿用既有受控脚本（`deploy/scripts/seed-admin.ts` 的 `SEED_ROLES`），本仓库不新增隐式管理员。

## 2. 关键约束（已在服务层实现）

- 每个管理动作都在服务端独立鉴权（读数据库真实、未撤销的授权），前端隐藏入口不是授权。
- **禁止自我提权**：不能给自己授权、不能停用/重置自己。
- 角色作用域校验：`EQUIPMENT` 作用域必须真实存在；已停用账号不可再授权/重置口令。
- 管理与审计**同一事务**（`withFactTransaction`）：审计失败 → 整体回滚，无半提交。
- 审计查询只投影非敏感字段（无口令/令牌/摘要），支持按主体/操作/目标/设备/结果/时间过滤与分页。
- 口令只通过「重置口令」动作发放，且会撤销该账号旧会话。

## 3. 交付内容

| 层 | 文件 |
| --- | --- |
| 迁移 | `server/src/db/migrations/index.ts`（021）、`server/db/schema.postgres.sql` |
| 权限 | `server/src/business/identity.ts`（新角色/动作/`rolesForAction`） |
| 服务 | `server/src/business/admin.ts` |
| HTTP | `server/src/api/business.ts`（`/api/v1/admin/*`）、`server/src/api/server.ts`（路由分发）、`server/src/api/index.ts`（装配） |
| 前端 | `src/pages/Admin/index.tsx`、`src/services/adminApi.ts`、`src/auth/useAuthz.ts`、`src/app/{App.tsx,workspaces.ts}`、`src/components/AppShell.tsx` |
| 验证 | `server/src/verify/p014/admin.ts`（`npm run verify:p014.admin`） |

## 4. 验证结果（`verify:p014.admin` 8/8）

| 用例 | 结果 |
| --- | --- |
| A1 | 管理员可列用户；`approver` 列表/审计均 `ADMIN_FORBIDDEN` |
| A2 | 创建 → 初始口令 → 授予 `recorder@press01` → 登录可用 → 未授权 `press02` 拒绝 → 撤销后 `press01` 立即拒绝 |
| A3 | 停用后旧会话 `verify` 失效；自我停用/自我重置均 `ADMIN_SELF_ESCALATION` |
| A4 | 自我提权 / 不存在设备 / 已停用账号授权 / `approver` 授权 四种负例全部拒绝 |
| A5 | 审计 5 条（create/grant/revoke/disable/reset_password 等）、按操作过滤、分页不同页、审计员只读、无敏感字段 |
| A6 | 审计不可用 → 抛错且主体数不变、无半写入 |
| H1 | 真实 HTTP：列表 200、`approver` 403、匿名 401、创建 201、授权 201、自我提权 403、审计 200（过滤生效）、`approver` 审计 403 |
| H2 | 真实 HTTP：停用 200；停用后重置口令 409 `ADMIN_SUBJECT_DISABLED` |
| H3 | 真实 HTTP：设备级 admin 调管理 API → 403 `ADMIN_SCOPE_INVALID`；委派 auditor → 403 `ADMIN_GRANT_RESERVED`（均非 500） |
| A7 | 设备级 `admin` 无管理权限（`ADMIN_SCOPE_INVALID`）；API 授予 `admin`/`auditor` 均 `ADMIN_GRANT_RESERVED`；业务授权语义未变 |

回归：`verify:p015.config` 6/6、`verify:p015.migrations` 14/14（021 之后仍在空库/升级/幂等路径上通过）、
`tsc -b`/`tsc -p server`/`lint`/`build` 通过。

## 5. 未完成 / 待审

1. **浏览器端到端：仍未通过**（脚本已按指令补齐 Cookie 开关、API 日志落盘、schema 身份断言
   `[p014-ui] schema=… tables=66`）。当前症状：全新 Chromium context 打开 `/#/login` 却渲染**已登录外壳**
   （body 显示 `acct:p014-admin / 系统管理 / 退出`），同时伴随 401 资源错误；已排除残留 vite/API 进程
   （`ps.sh` 与端口扫描均无本项目服务）。需要下一步定位：前端在 session 401 后是否仍按旧缓存渲染外壳
   （若属产品缺陷则修 UI，属夹具则继续查）。**未放宽任何断言**。`scripts/verify-p014-admin-ui.mjs`
   （`npm run verify:p014.ui`）用 Chromium + 隔离 schema + 真实 Cookie 会话覆盖 U1–U7；当前卡在
   **登录步骤**：隔离栈下 API 已就绪、种子账号已建立，但页面登录未跳转（`window.__FP_API_BASE__` 为空，
   运行时 `dist/fp-runtime.json` 已写入）。需要先确认隔离 schema 的 `DATABASE_URL` 选项传递与
   独立 API 进程的实际库/端口（一次直连探测出现 `no schema has been selected to create in`，说明 DSN 的
   `options=-c search_path=` 未生效），再重跑。**未以任何方式放宽断言**。
2. **`/admin` 的 404 语义**：无管理权限的账号直接访问 `/admin` 目前会看到"权限不足（403）"状态页
   （由服务端 403 驱动），未做路由级重定向。
3. P014 Proposal 的"实施状态"章节与 `docs/status.md` 尚未更新（等本次审查结论后再改，避免把未审内容写成已交付）。
4. 管理端 Copilot 仅做了架构说明（复用 Gateway 只读能力），页面上下文接线未做。
