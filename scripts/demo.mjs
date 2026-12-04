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

/**
 * 入口守卫（P011 / R03）
 *
 * `demoStack.ts` 使用 TypeScript 参数属性等非 strip-only 语法，Node 22 内置的
 * TypeScript "type stripping" 加载器**无法**执行它（ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX）。
 * 正式入口是 `npm run demo`（= `tsx scripts/demo.mjs`）；这里对"直接用 node 运行"
 * 给出明确指引，而不是抛一段难以理解的加载器堆栈。
 */
let demoModule
try {
  demoModule = await import('../server/src/domain/demoStack.ts')
} catch (err) {
  if (err?.code === 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX') {
    console.error(
      '[demo] 当前 Node 的 TypeScript 类型擦除模式无法加载 server/src/domain/demoStack.ts。\n' +
        `[demo] 请使用正式入口：npm run demo（等价于 npx tsx scripts/demo.mjs）；当前 node ${process.version}。`,
    )
    process.exit(2)
  }
  throw err
}
const { startDemoStack, DemoStartupError } = demoModule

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
