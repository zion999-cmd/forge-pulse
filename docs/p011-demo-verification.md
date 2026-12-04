# P011 演示启动验证记录（`npm run demo`）

- 执行时间：2026-12-04T11:51:29.971Z
- Node.js：`v22.23.2`（darwin）
- 命令：`npm run verify:p011.demo`（内部通过**正式入口** `npm run demo` 启动，不直调 `startDemoStack()`）
- 结果：**PASS 6 / FAIL 0 / BLOCKED 0 / NOT VERIFIED 0**（共 6 项）
- 运行指纹：`abcf0d7f1f3e3037`

| 编号 | 内容 | 结果 | 证据 |
| --- | --- | --- | --- |
| D0 | 入口守卫：node scripts/demo.mjs 给出明确指引并非零退出 | PASS | node v22.23.2 直接执行 scripts/demo.mjs → exit=2，提示"[demo] 请使用正式入口：npm run demo（等价于 npx tsx scripts/demo.mjs）；当前 node v22.23.2。…" |
| D1 | npm run demo 一键启动（sim→api→collector→ui）并真实采集 | PASS | node v22.23.2 + npm run demo：health=200、设备 press01/press02/press03/welder01 全部 online、信号事件 2750→2785（13s）、心跳 1796384310088→1796385026001、从站端口 15021-15024 监听、Dashboard 5173=200 |
| D2 | 真实 Chromium 打开既有 6 个页面 + OEE 面板（截图 / 控制台 / API 一致性） | PASS | Chromium 151.0.7922.34（headless）+ 正式 Live 数据源：overview(1924字符)→p011-demo-01-overview.png、press(2248字符)→p011-demo-02-press.png、welder(1880字符)→p011-demo-03-welder.png、history(2663字符)→p011-demo-04-history.png、diagnostics(7534字符)→p011-demo-05-diagnostics.png、config(906字符)→p011-demo-06-config.png；页面请求命中 API 110 次；来源徽标=模拟数据/未经现场验证/正式 API；OEE 面板=INSUFFICIENT_DATA（数据不足，符合演示库无计划/质量事实）；pageerror 0、控制台阻断错误 0；截图目录 docs/screenshots/ |
| D3 | 无 Mock 回退：API 停止后页面显示"正式数据源离线…不显示 Mock 数据" | PASS | 停止 API（pid 35411）后：页面出现"正式数据源离线…页面不显示 Mock 数据"；截图 p011-demo-07-offline-no-mock.png |
| D4 | Ctrl+C（SIGINT）结束：主进程退出且 8090/5173/15021-15024 全部释放 | PASS | SIGINT 到进程组 35256：主进程 code=0 signal=null；8090/5173/15021-15024 均释放；进程组无残留 |
| D5 | 启动失败语义：API 端口被占用 → 非零退出并点名组件 | PASS | 占用 8090 → npm run demo 退出码 1，输出"[demo] 启动失败：组件=api；错误=[api] API 未在 15000ms 内就绪（/api/v1/health）；最后输出：[forge-pulse] DEMO_SKI…" |

## 证据文件

| 文件 | 内容 |
| --- | --- |
| `docs/screenshots/p011-demo-01-overview.png` | 设备总览（来源徽标 + OEE 面板） |
| `docs/screenshots/p011-demo-02-press.png` | 压力机详情 |
| `docs/screenshots/p011-demo-03-welder.png` | 对焊机详情 |
| `docs/screenshots/p011-demo-04-history.png` | 历史查询 |
| `docs/screenshots/p011-demo-05-diagnostics.png` | 采集诊断 |
| `docs/screenshots/p011-demo-06-config.png` | 配置管理与业务操作入口 |
| `docs/screenshots/p011-demo-07-offline-no-mock.png` | 停 API 后"正式数据源离线…不显示 Mock 数据" |

> 说明：截图由真实 Chromium（headless）打开 `http://127.0.0.1:5173` 产生；数据来自正式 Live Provider（页面请求命中 `/api/v1`）。
