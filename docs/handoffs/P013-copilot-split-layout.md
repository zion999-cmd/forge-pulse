# Copilot 左右平铺布局 Handoff — 2026-12-09

- 基线：`9417d02`（main）
- 范围：桌面端 Copilot 完整视图改为**业务区 + 助手**左右平铺；未改模型/Gateway/RBAC/审计/OEE/业务 API

## 1. 布局实现

- `CopilotSessionProvider` 新增 `pinned` / `isDesktop`（`matchMedia('(min-width:1024px)')`）。
  会话状态仍只有一份（`open`、`messages`、`busy`、`epoch`），**没有第二套 AI 会话**。
- `AppShell` 新增 `SplitLayout`：业务区 `<main class="min-w-0 flex-1 overflow-y-auto">`，
  平铺时右侧 `<aside data-testid="copilot-side-panel" class="w-[420px] shrink-0 overflow-y-auto border-l">`，
  **两区各自独立滚动**，业务区自适应收缩，不覆盖任何业务控件。
- `CopilotDock.tsx` 拆分：`CopilotPanel({variant:'drawer'|'inline'})` 承载面板内容（共用会话），
  `CopilotDock` 只在浮层/抽屉模式渲染入口与面板；桌面平铺时不再渲染浮层入口，避免两层 UI。
- 「完整视图（平铺）」按钮：桌面 → `setPinned(true)` + 收起浮层（不再跳 `#/copilot`）；
  移动端保持原行为（跳 `#/copilot`，页面内平铺）。「收起」同时 `setOpen(false)` + `setPinned(false)`。
- `/copilot` 旧路由保留兼容：页面内的自然语言区块改为渲染**同一个** `CopilotPanel`（共用对话与请求逻辑），
  原有的手工能力目录/调用区块保留；该路由不渲染浮层。

## 2. 验收（`npm run verify:copilot.modes` 7/7 PASS）

| 用例 | 证据 |
| --- | --- |
| U1 | 48 次开合 × 4 工作区真实点击全部成功；随后发送问题得到助手回复 |
| U2 | 平铺：右栏 **420px**、位于业务区右侧、**重叠 0px**、横向溢出 **0px**、屏幕中心命中业务区、`main/aside` 均 `overflow-y:auto`；切工作区后右栏仍在、消息 **2** 条保持 |
| U2b | 收起后右栏 0、浮层入口 1；`/copilot` 路由仍渲染页面（浮层 0、右栏 0），从该路由返回工作区入口恢复 |
| U3 | 切换 3 个工作区前后助手消息 2 → 2（不丢） |
| U4 | 登出换账号后旧消息 0 条（会话隔离） |
| U5 | 390px：底部抽屉与 `/copilot` 页面横向溢出 0px、无浮层 |
| U6 | 页面异常 0 |

截图：`docs/screenshots/copilot-modes/{split-desktop, dock-open-desktop, dock-open-mobile, full-view-mobile, legacy-route-desktop}.png`

回归：`verify:p013.dock` **15/15**、`verify:p016.model` **7/7**、`verify:copilot.contract` 3/3；
`tsc -b` / `tsc -p server` / `lint` / `build` 全绿。

## 3. 未改动 / 遗留

- 移动端仍是底部抽屉（不强制左右分栏），符合要求 8。
- 平铺宽度固定 420px（未做用户可拖拽分隔条）；`/copilot` 页面内的面板高度固定 420px 容器。
- 未新增 Agent 能力、未改模型调用链与授权/审计。
