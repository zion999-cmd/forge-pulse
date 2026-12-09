# P014 首期 Handoff（浏览器闭环）— 2026-12-09

- 分支：`p014-phase1`（未合并 main）
- 上一快照：`docs/handoffs/P014-phase1.md`（服务端/HTTP 阶段，保留不覆盖）

## 1. 浏览器登录异常的根因（已定性）

不是产品登录缺陷，而是**验收脚本自身的交互时序问题**，用证据逐项排除：

| 证据 | 结论 |
| --- | --- |
| `[p014-ui] API 自报数据库=postgres localhost:5433/forgepulse_test`（API 进程自打印，而非旁路连接） | 被测算的 API 确实连到测试库 |
| `[p014-ui] schema=p014ui_xxxx db=forgepulse_test tables=66` | 隔离 schema 已迁移，未被误连其他实例 |
| 登录前 `cookies=[]`、`storage=empty` | 浏览器起点干净，无残留会话 |
| 失败时导航后 `hash=#/overview` | 登出后 SPA 仍短暂持有旧认证态，`#/login` 被重定向 |
| `page.fill({timeout:30s})` 打在 `nth-of-type` 选择器上 | 页表单项各自在 `<label>` 内，`nth-of-type` 匹配不到 → 超时 |

修复（全部在测试设施内，未放宽任何登录/Cookie/CSRF 约束）：
1. `context.addInitScript` 清空 storage + `clearCookies()`，保证每次从"未登录"真实起点开始；
2. `login()` 改为**谓词等待**：循环导航直到 `login-subject` 真正出现（最多 8 次），失败时输出 url/body/auth 记录并截图；
3. `logout()` 先等服务端 `/auth/session` 返回 **401** 再继续，替代固定 sleep；
4. 选择器改为 `locator(...).nth(i)`，避免 `nth-of-type` 语义陷阱；
5. 保留 `/api/v1/auth/*` 响应日志（方法/路径/状态码/响应片段）用于失败归因。

## 2. 浏览器业务闭环（`npm run verify:p014.ui` U1–U7 **7/7 PASS**）

| 用例 | 证据 |
| --- | --- |
| U1 | 管理员有「系统管理」入口；新建账号**无**入口；该账号直接访问 `/admin` 显示服务端 403 的「权限不足」 |
| U2 | 授予 `recorder@press01` 后行内出现该授权；撤销后消失（UI 层） |
| U3 | 审计按 `admin.grant.create` 过滤，返回 1 行 |
| U4 | 停用后该用户状态显示「已停用」 |
| U5 | auditor：创建按钮禁用、审计面板可见、无「权限不足」提示 |
| U6 | approver：无管理入口，且直接 `GET /api/v1/admin/users` → **403** |
| U7 | 390px 移动端横向溢出 **0px** |

截图（`docs/screenshots/p014/`）：`admin-users-desktop.png`、`admin-after-create.png`、
`admin-granted.png`、`admin-audit.png`、`admin-forbidden.png`、`admin-auditor.png`、`admin-mobile.png`。

## 3. 服务层/HTTP（`npm run verify:p014.admin` **10/10**）

A1–A7（作用域、禁止自我提权、停用账号、审计隔离与脱敏、事务回滚、设备级 admin 无效、管理角色不可委派）
+ H1/H2/H3（列表 200 / approver 403 / 匿名 401 / 创建 201 / 授权 201 / 自我提权 403 / 审计 200 过滤 /
停用 200 → 重置口令 409 / 设备级 admin 调管理 API 403 `ADMIN_SCOPE_INVALID` / 委派 auditor 403 `ADMIN_GRANT_RESERVED`）。

## 4. 管理端 Copilot（只读）

- `server/src/copilot/help.ts` 新增 `/admin` 帮助主题（管理能力、权限边界、禁止自我提权、审计只读），
  并导出 `ADMIN_PAGE_CONTEXT`；不新增任何写工具。
- `src/copilot/CopilotSession.tsx`：`/admin` 现在有页面上下文（workspace=系统管理），帮助与查询仍经
  服务端 `/business/copilot/help` 与 Gateway（授权/审计边界不变）。
- 回归：`verify:p013.dock` **15/15**（含 `/admin` 之外全局面板行为，未回归）。

## 5. 其它回归与清理

- `verify:p015.config` 6/6、`verify:p015.migrations` 14/14（历史基线）；
- `tsc -b` / `tsc -p server` / `lint` / `build` 全绿；
- 每次 UI 运行结束 `DROP SCHEMA`（含异常路径 `finally`）；`/tmp/p014-ui-api.log` 保留 API 启动与请求日志。

## 6. 仍未完成 / 风险

1. **U2 的授权生效仅在 UI 行内断言**；真实业务请求的"允许→拒绝"目前由 `verify:p014.admin` A2
   （`fact.submit` press01 允许 / press02 拒绝 / 撤销后拒绝）覆盖，浏览器侧未重复发起业务请求。
   若要求浏览器内也发一次业务请求，需要为目标账号准备可读业务数据（当前隔离 schema 无事实数据）。
2. 无管理权限访问 `/admin` 仍是"权限不足"状态页（未做路由重定向，符合本轮不扩展的要求）。
3. 审计查询对 `admin`/`auditor` 返回全库记录（无工厂维度裁剪）。
4. 管理角色仅 `PLANT/PLANT` 作用域有效；多工厂/委派审批留待后续批准。
