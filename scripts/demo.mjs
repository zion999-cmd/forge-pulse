#!/usr/bin/env node
/**
 * P011 W1 · 单一开发演示入口
 *
 *   npm run demo                 # 模拟从站 + Collector + API + Dashboard
 *   npm run demo -- --headless   # 不启动 Dashboard（CI/验证用）
 *   npm run demo -- --api-port 8091
 *
 * 失败会打印**具体组件与错误**并以非零码退出；**不会**回退到浏览器 Mock。
 */
import { resolve } from 'node:path'

const args = process.argv.slice(2)
const headless = args.includes('--headless')
const apiPortArg = args.indexOf('--api-port')
const apiPort = apiPortArg >= 0 ? Number(args[apiPortArg + 1]) : Number(process.env.PORT ?? 8090)

const { startDemoStack, DemoStartupError } = await import('../server/src/domain/demoStack.ts')

const root = resolve(import.meta.dirname, '..')
let stack = null
try {
  stack = await startDemoStack({
    root,
    withUi: !headless,
    apiPort,
    ingestToken: process.env.INGEST_TOKEN ?? 'demo-ingest-token',
    onLog: (component, line) => {
      if (process.env.DEMO_VERBOSE === '1') console.log(`[${component}] ${line}`)
    },
  })
  console.log(`[demo] 链路已就绪（components=${stack.components.map((c) => c.component).join('→')}）`)
  console.log(`[demo] API: ${stack.apiBaseUrl}/api/v1/health`)
  if (!headless) console.log('[demo] Dashboard: http://127.0.0.1:5173 （数据源标记：模拟数据 / 未现场验证）')
  const shutdown = async () => {
    await stack?.stop()
    process.exit(0)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
} catch (err) {
  if (err instanceof DemoStartupError) {
    console.error(`[demo] 启动失败：组件=${err.component}；错误=${err.message}`)
  } else {
    console.error(`[demo] 启动失败：${String(err instanceof Error ? err.stack ?? err.message : err)}`)
  }
  await stack?.stop()
  process.exit(1)
}
