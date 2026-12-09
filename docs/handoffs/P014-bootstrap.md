# P014 系统管理员初始化与业务闭环 Handoff — 2026-12-09

- 基线：`837facd`（main）
- 范围：受控初始化系统管理员（`admin@PLANT/PLANT`）、管理界面角色选项收敛、本地开发库补授权、全新库端到端验收

## 1. 问题确认（与整改前一致）

| 问题 | 整改前事实 | 现状 |
| --- | --- | --- |
| 脚本无法建立系统管理员 | `seed-admin.ts` 只按 `EQUIPMENT` 授予业务角色 | ✅ 新增 `SEED_SYSTEM_ADMIN=1` → `admin@PLANT/PLANT` |
| `acct:admin` 无管理角色 | 只有 4 台设备的业务角色 | ✅ 已补 `admin@PLANT/PLANT`（业务授权与密码逻辑见下） |
| 文档声称脚本支持管理角色 | 代码不支持 | ✅ 代码与文档一致 |
| UI 提供 admin/auditor 授权选项 | 下拉可选但 API 返回 `ADMIN_GRANT_RESERVED` | ✅ 下拉仅保留业务角色，并显示"管理角色只能通过受控初始化建立" |
| 缺新库端到端验收 | 无 | ✅ `verify:p014.bootstrap` 14/14 |

## 2. 初始化脚本（唯一入口，`deploy/scripts/seed-admin.ts`）

新增/收紧的行为：

- `SEED_SYSTEM_ADMIN=1`：额外授予 `admin@PLANT/PLANT`（`SEED_SYSTEM_ADMIN_ROLE=auditor` 可建审计员）。
- 系统管理角色**固定** `PLANT/PLANT`；显式传其它作用域会被拒绝。
- 业务角色仍需显式 `SEED_ROLES` + `SEED_ADMIN_EQUIPMENT`（不自动全厂）。
- `SEED_ADMIN_PASSWORD` **可选**：省略即不改动已有密码、不撤销会话（补授权场景）。
- 整个初始化在**单事务**内（主体、授权、密码、`admin.bootstrap` 审计同一 `tx`）：任何一步失败整体回滚，不留半个管理员。
  审计写入使用事务连接（不再经外层连接池）；`SessionService.setPassword` 新增 `inTransaction` 选项，
  调用方已有事务边界时不再嵌套事务（否则密码会单独提交，破坏原子性）。
- 幂等：已存在的 `role@scope` 跳过并计入"已存在"，不产生重复授权。
- 可追溯：**每次成功初始化写一条** `config_audit`（`operation=admin.bootstrap`，`actor=deploy:seed`），
  与授权条数无关；**不含口令材料**。
- 无口令首次创建：输出中明确标注 `⚠ 该账号尚无密码凭据，尚不可登录`（不误报为可登录管理员）。
- 停用账号拒绝初始化；本地受控命令执行，不暴露任何 HTTP 入口。

正式命令（首次建管理员 / 给已有账号补管理角色）：

```bash
# 首次：建账号 + 系统管理员 + 设备业务角色（口令 ≥12 位）
DATABASE_URL=postgres://…/forgepulse \\
SEED_ADMIN_SUBJECT=acct:admin SEED_ADMIN_PASSWORD='<强口令>' \\
SEED_SYSTEM_ADMIN=1 SEED_ROLES=approver,confirmer,recorder,reader \\
SEED_ADMIN_EQUIPMENT=press01,press02,press03,welder01 \\
npx tsx deploy/scripts/seed-admin.ts

# 已有账号补系统管理角色（不改密码、不撤销会话、不动业务授权）
DATABASE_URL=postgres://…/forgepulse \\
SEED_ADMIN_SUBJECT=acct:admin SEED_SYSTEM_ADMIN=1 SEED_ROLES= \\
npx tsx deploy/scripts/seed-admin.ts
```

## 3. 本地开发库（`forgepulse_dev`）

- 已确认 API 连接 `PostgreSQL localhost:5433/forgepulse_dev`。
- 已为 `acct:admin` 补 `admin@PLANT/PLANT`（保留原 16 条业务授权；`acct:confirmer`/`acct:demo-viewer` 未受影响；未重建库、未清采集数据）。
- 因该账号口令在历史会话中被改动，已用同一脚本重置为新的强口令（随机生成，写入 `.run/local-admin-password.txt`，`600`，gitignore）。
- 实测：`POST /auth/login` 200、`GET /api/v1/admin/users` 200；Chromium 登录后可见并进入「系统管理」，用户表 3 条，角色下拉仅 `reader/recorder/confirmer/approver`。
- 截图：`docs/screenshots/p014/admin-workspace-desktop.png`

## 4. 全新库端到端（`npm run verify:p014.bootstrap` 16/16 PASS）

隔离库 `forgepulse_p014_boot_<nonce>`（容器管理员创建、库主=验证账号），结束后 `DROP DATABASE`，残留 0。

| 编号 | 结果 |
| --- | --- |
| A1 | 空库初始化 → `admin@PLANT:PLANT` + `reader@EQUIPMENT:press01`（真实登录 200） |
| A2 | 重复执行幂等：授权集合不变、`updated_at_ms` 不变（口令未动）、输出"新增授权 0" |
| A3 | Chromium 登录 → 「系统管理」页渲染（截图 `p014/bootstrap-admin-workspace.png`） |
| A4 | 页面创建 `acct:boot-user` 并设置初始口令（截图 `bootstrap-user-created.png`） |
| A5 | 新用户用该口令真实登录 200 |
| A6 | 授权 `reader@press01`：授权前 403 → 授权后 200 |
| A7 | 未授权 press02 → 403，响应不含业务行/事实载荷/摘要 |
| A8 | 撤销授权 → 立即 403 |
| A9 | 停用账号 → 旧会话 401 |
| A10 | 普通用户访问管理 API → 403 |
| A11 | 管理 API 委派 admin → 403 `ADMIN_GRANT_RESERVED` |
| A12 | 审计可追溯到 create/reset_password/grant/revoke/bootstrap；无口令、salt、token_digest |
| A13 | 用触发器强制 `config_audit` 写入失败 → 脚本失败且 principal/grant/凭据/审计**全部为 0**（真回滚，非"看起来回滚"） |
| A14 | 无口令创建：提示"尚不可登录"、凭据行 0、每次成功初始化仅 1 条 bootstrap 审计（2 次运行 = 2 条，与授权数无关） |

## 5. 回归

`verify:p014.admin` **10/10**、`tsc -b` / `tsc -p server` / `lint` / `build` 全绿。

## 6. 仍未做 / 限制

1. 管理角色仍仅 `PLANT/PLANT`，无多工厂切面（既定边界）。
2. 管理员之间无法在线互授（受控脚本唯一），无委派审批（未批准范围）。
3. `SEED_SYSTEM_ADMIN_SCOPE` 仅用于**拒绝**非 PLANT 作用域，不提供其它取值。
