# 最终 UI 取证（去 Demo / 去旧版之后）

- 采集：`scripts/capture-ui-review.mjs`（npm run ui:review），判据与基线一致（panel 出现 → 加载态消失 → 字体就绪 → 连续两次采样内容一致）
- 数据源：PostgreSQL `forgepulse_p012_chain_4`（未重建/未清空）
- 账号：`acct:demo-viewer`（`reader` / `EQUIPMENT:press01`，历史测试数据；产品不再预置演示账号）
- 尺寸：1440×900（主）、1024×768、1920×1080（七工作区 + OEE）、390×844（登录/总览/设备/生产/Copilot）
- 数量：**44 张 / 22 个路由**（`manifest.md` 有逐张元数据，`raw.json` 有原始记录）

## 与前两轮的关键差异

| 项 | 基线 `ui-review` | 整改 `ui-review-after` | 最终 `ui-final` |
| --- | --- | --- | --- |
| 旧路由 `/press/*`、`/welder/*`、`/history`、`/diagnostics`、`/config` | 可访问（旧页面） | 可访问（旧页面） | **404（入口已删除）** |
| `/migration` 迁移说明页 | 可访问 | 可访问 | **404（已删除）** |
| 顶栏「迁移与旧页面」菜单 | 存在 | 存在 | **不存在**（7 个工作区为唯一导航） |
| Copilot 的 Registry/契约 | 直接铺开 | 折叠为「高级（工程诊断）」 | 保留折叠 |
| 控制台 JS 错误 / 静态资源失败 | 0 / 0 | 0 / 0 | **0 / 0** |

`i3-header-final.png` 为顶栏视口截图，文本断言：`运行总览 | 设备与采集 | 工艺与分析 | 生产业务 | 配置与治理 | 系统集成 | AI Copilot`，
且不再出现「迁移与旧页面 / 查看迁移说明」。

`03-removed-routes/` 下的 7 张截图用于证明旧入口**不再可达**（浏览器显示统一 404 页面），
其中 `/` 仍按设计重定向到 `/overview`。
