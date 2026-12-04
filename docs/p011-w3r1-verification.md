# P011 W3-R01 验证记录（Live 模式交互与故障恢复）

- 执行时间：2026-12-04T10:28:26.625Z
- 命令：`npm run verify:p011.w3r1`
- 结果：**8/8 通过，0 失败**
- 运行指纹：`dc03248ef83f0d42`（由本次运行结果计算）
- 环境：真实 Chromium（Playwright）+ 真实 Vite 开发服务器（live 与 mock 两套）+ 真实 API 进程（临时 SQLite）

| 组 | 编号 | 内容 | 结果 | 说明 |
| --- | --- | --- | --- | --- |
| A | W3R1-1 | Live 离线：五页面不崩溃、显示离线信息、无 Demo 入口与 Mock 专属操作 | PASS | 离线访问 #/, #/press/press01, #/welder/welder01, #/history, #/diagnostics 无异常；显示"正式数据源离线"；无演示控制/无 Mock 专属操作；诊断页显示空状态 |
| A | W3R1-2 | 后端恢复：无需刷新浏览器即重新获取四台设备（有界重试） | PASS | 后端启动后（未刷新）Provider 自动恢复：offline → online、设备 0 → 4，页面渲染出 PRS-01/WLD-01，离线横幅消失，五页面在线渲染无异常 |
| A | W3R1-3 | 零设备/未知设备路由：空状态与"未找到设备"降级，不白屏 | PASS | 未知设备路由显示明确的"未找到该压力机/对焊机"降级页面，无运行时异常 |
| B | W3R1-4 | 显式 Mock 模式：演示控制可见、面板可打开、场景可切换（原有演示功能保留） | PASS | Mock 模式：演示控制按钮可见 → 面板可打开 → 场景可切换；诊断页保留演示点位编辑（原有功能未被删除） |
| B | W3R1-5 | Live 模式不调用 Mock 控制器（无 DemoConsole 渲染、无空引用调用） | PASS | store demo 允许 null 且无类型断言；AppShell/DemoConsole/Diagnostics 均判空渲染与调用（Live 模式零 Mock 调用） |
| C | W3R1-6 | 状态同步：connecting → online → 离线 → 恢复 online（liveState 随 Provider 更新） | PASS | 状态序列含 online→offline；离线保留错误"无法连接正式后端：fetch failed…"，恢复后重新在线且设备 4 台 |
| C | W3R1-7 | SSE 中断与恢复：事件无重复、无伪造（eventId 均来自后端） | PASS | 事件 2 条：重连后 eventId 唯一（2）且全部存在于后端 /events（无伪造、无重复） |
| C | W3R1-8 | stop() 释放：定时器/连接/订阅回调清理，不再更新 | PASS | stop() 后 5 次通知保持不变（6s 内无新增），SSE 已断开 |

## 说明

- Live 模式：五页面在 API 离线/零设备/未知设备路由下均无白屏与运行时异常；离线横幅显示真实错误；
- 恢复：后端启动后**无需刷新浏览器**即自动重新获取四台设备（Provider 有界重试 + store 订阅 liveState）；
- Mock 模式：演示控制按钮/面板/场景切换与诊断页点位编辑全部保留（仅显式 `VITE_DATA_SOURCE=mock`）；
- Provider：SSE 断线重连后事件按 eventId 去重且全部来自后端（缺口不填造），`stop()` 释放定时器/连接/订阅。
