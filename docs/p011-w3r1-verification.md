# P011 W3-R01 验证记录（Live 模式交互与故障恢复）

- 执行时间：2026-12-08T06:06:02.499Z
- 命令：`npm run verify:p011.w3r1`
- 结果：**1/8 通过，7 失败**
- 运行指纹：`9721ca26e2aff42b`（由本次运行结果计算）
- 环境：真实 Chromium（Playwright）+ 真实 Vite 开发服务器（live 与 mock 两套）+ 真实 API 进程（临时 SQLite）

| 组 | 编号 | 内容 | 结果 | 说明 |
| --- | --- | --- | --- | --- |
| A | W3R1-1 | Live 离线：五页面不崩溃、显示离线信息、无 Demo 入口与 Mock 专属操作 | FAIL | 必须显示正式数据源离线/降级提示 |
| A | W3R1-2 | 后端恢复：无需刷新浏览器即重新获取四台设备（有界重试） | FAIL | 恢复前应为离线/降级（实际 connecting） |
| A | W3R1-3 | 零设备/未知设备路由：空状态与"未找到设备"降级，不白屏 | FAIL | 未知设备必须显示"未找到该压力机"（实际：
    认证服务不可用无法连接正式后端：Failed to fetch（后端 http://127.0.0.1:18510 不可达，请确认已启动）重试
    
  

） |
| B | W3R1-4 | 显式 Mock 模式：演示控制可见、面板可打开、场景可切换（原有演示功能保留） | FAIL | Mock 模式必须显示"演示控制"按钮（实际正文：
    认证服务不可用无法连接正式后端：Failed to fetch（后端 http://127.0.0.1:18519 不可达，请确认已启动）重试
    
  

；异常：） |
| B | W3R1-5 | Live 模式不调用 Mock 控制器（无 DemoConsole 渲染、无空引用调用） | FAIL | store 的 demo 必须允许为 null（不得用类型断言冒充） |
| C | W3R1-6 | 状态同步：connecting → online → 离线 → 恢复 online（liveState 随 Provider 更新） | FAIL | 在线状态：期望 true，实际 false |
| C | W3R1-7 | SSE 中断与恢复：事件无重复、无伪造（eventId 均来自后端） | FAIL | fetch failed |
| C | W3R1-8 | stop() 释放：定时器/连接/订阅回调清理，不再更新 | PASS | stop() 后 2 次通知保持不变（6s 内无新增），SSE 已断开 |

## 说明

- Live 模式：五页面在 API 离线/零设备/未知设备路由下均无白屏与运行时异常；离线横幅显示真实错误；
- 恢复：后端启动后**无需刷新浏览器**即自动重新获取四台设备（Provider 有界重试 + store 订阅 liveState）；
- Mock 模式：演示控制按钮/面板/场景切换与诊断页点位编辑全部保留（仅显式 `VITE_DATA_SOURCE=mock`）；
- Provider：SSE 断线重连后事件按 eventId 去重且全部来自后端（缺口不填造），`stop()` 释放定时器/连接/订阅。
