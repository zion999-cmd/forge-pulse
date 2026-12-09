# Copilot 交互模式整改 Handoff — 2026-12-09

- 基线：`4ddb368`（main）
- 范围：已有 Copilot 的界面交互质量（未改模型/Gateway/B3-B4/OEE 语义，未新增 Agent 能力）

## 1. 复现与实测根因

用真实 Chromium（`acct:confirmer`，1440×900）复现脚本：48 次"开合助手 × 4 个工作区切换"后，
点击「完整视图」。

| 观察 | 结果 |
| --- | --- |
| 点击「完整视图」后的状态 | `hash=#/copilot` 但 `copilot-dock-panel` 仍存在、`copilot-workspace` 未挂载 → **侧边浮层与完整页面并存/互相遮挡** |
| 触发条件 | 反复路由切换 + 面板内已有消息后再点「完整视图」时**必现**；全新会话中偶尔不出现（首次导航幸免） |
| 页面异常 | `pageerror` 计数 0（不是崩溃，是路由没有重新渲染） |

**根因（实测）**：`完整视图` 原本是 `<a href="#/copilot">`，只改 hash，**不关闭侧边面板**；
改为编程式 `navigate('/copilot')` 后，在"反复路由切换 + 浮层内已渲染消息"的场景下出现
**URL 已变但路由未重新渲染**（trigger 仍在、Copilot 页未挂载），于是浮层继续覆盖页面。

## 2. 修复（最小改动，定点）

1. 「完整视图」恢复为**真实锚点** `href="#/copilot"`（走 `hashchange`，路由稳定重新渲染），
   并在 `onClick` 中 `setOpen(false)`：
   - 结果：浮层立即卸载、URL 切到 `#/copilot`、页面在主内容区平铺。
2. `CopilotDock` 在 `/copilot` 路由**整体不渲染**（入口与面板都不出现）：完整视图就是该页面本身，
   避免"两层 UI"与透明层拦截点击。
3. 会话状态仍由既有 `CopilotSessionProvider` 承载（未建第二套状态）：普通路由切换不丢消息，
   换用户/登出不泄漏。

## 3. 验证（`npm run verify:copilot.modes`，6/6 PASS）

| 用例 | 证据 |
| --- | --- |
| U1 | 48 次开合 × 4 工作区全部用真实点击，无失败；随后发送问题得到助手回复 |
| U2 | 完整视图：浮层 0、入口 0、屏幕中心命中主内容（非浮层）、页面已渲染；返回工作区后入口恢复 1 |
| U3 | 切换 3 个工作区前后助手消息数不变（2 → 2） |
| U4 | 登出（/auth/session 401）后换账号，旧消息 0 条 |
| U5 | 390px：侧边底部面板与完整视图横向溢出均 0px，完整视图无浮层 |
| U6 | 页面异常 0 |

截图：`docs/screenshots/copilot-modes/{dock-open-desktop,full-view-desktop,dock-open-mobile,full-view-mobile}.png`

回归：`verify:p013.dock` **15/15**；`tsc -b` / `tsc -p server` / `lint` / `build` 全绿。

## 4. 未改动 / 遗留

- 未新增 Agent 能力、未改模型调用与授权/审计链路。
- 侧边面板在桌面端固定占右侧 380px（打开时覆盖该区域属预期）；未做"内容区自适应让位"。
- 完整视图页面的信息架构未调整（本次仅修复"浮层覆盖/入口失效"）。
