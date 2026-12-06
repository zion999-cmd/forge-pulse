/**
 * P011 W1 · 单一开发演示启动入口（仿真从站 → Collector → API → Dashboard）
 *
 * 目标（W0-G2 / 验收 2）：一条命令起完整链路，且**失败时指明具体组件与错误**，
 * **绝不自动退回浏览器 Mock**（W0-G4 的禁区）。
 *
 * 设计原则：
 *  - 只编排**已有程序**（`modbus/sim` 从站、`collector`、`api`、`vite`），不新增模拟专用后端；
 *  - 每个子进程带 `component` 标签；任一组件启动失败/提前退出 → 抛 `DemoStartupError(component)`；
 *  - 就绪判据用**真实探活**（TCP 连接模拟从站端口、HTTP `/api/v1/health`、采集端 `online`），
 *    不用固定 sleep 代替"启动完成"；
 *  - 提供 `stop()` 与信号处理，退出时清理全部子进程。
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { connect } from 'node:net'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { DEMO_DB_DEFAULT, demoDbDir, isSqliteDatabaseFile, resolveDemoDbPath } from './demoIsolation'
import { dirname, resolve } from 'node:path'

export type DemoComponent = 'sim' | 'collector' | 'api' | 'ui'

export class DemoStartupError extends Error {
  readonly code = 'DEMO_STARTUP_FAILED' as const
  constructor(
    readonly component: DemoComponent,
    message: string,
  ) {
    super(`[${component}] ${message}`)
    this.name = 'DemoStartupError'
  }
}

export interface DemoStackOptions {
  root: string
  /** 演示库路径（必须位于 .data/demo/ 下；默认 `.data/demo/factory-demo.sqlite`） */
  dbPath?: string
  /** 是否启动 Dashboard（headless 验证时为 false） */
  withUi?: boolean
  apiPort?: number
  /** Dashboard 端口（默认 5273；避开开发者本机常用的 5173） */
  uiPort?: number
  ingestToken?: string
  /** 模拟从站读取的配置（默认 server/config/simulator.example.json） */
  simConfig?: string
  collectorConfig?: string
  /** 各组件就绪超时（默认 15s） */
  readyTimeoutMs?: number
  /** 测试注入：记录日志 */
  onLog?: (component: DemoComponent, line: string) => void
  /** 测试注入：跳过 ui 时也返回 baseUrl（默认 http://127.0.0.1:<apiPort>） */
}

export interface DemoStack {
  apiBaseUrl: string
  /** Dashboard 地址（未启动 UI 时该地址不可用，仅用于日志/提示） */
  uiBaseUrl: string
  components: { component: DemoComponent; pid: number | null }[]
  logs: () => readonly { component: DemoComponent; line: string }[]
  stop: () => Promise<void>
}

function waitTcp(port: number, host: string, timeoutMs: number): Promise<boolean> {
  return new Promise((resolvePromise) => {
    const startedAt = Date.now()
    const attempt = () => {
      const socket = connect({ port, host })
      socket.setTimeout(1_000)
      const done = (ok: boolean) => {
        socket.removeAllListeners()
        socket.destroy()
        if (ok) resolvePromise(true)
        else if (Date.now() - startedAt > timeoutMs) resolvePromise(false)
        else setTimeout(attempt, 100)
      }
      socket.once('connect', () => done(true))
      socket.once('error', () => done(false))
      socket.once('timeout', () => done(false))
    }
    attempt()
  })
}

async function waitHttp(url: string, timeoutMs: number): Promise<number | null> {
  const startedAt = Date.now()
  while (Date.now() - startedAt <= timeoutMs) {
    try {
      // 单次探测必须带超时：端口被"能连但不回 HTTP"的进程占用时不得永久挂起（R03 修复）
      const response = await fetch(url, { signal: AbortSignal.timeout(1_500) })
      if (response.ok) return response.status
      await new Promise((r) => setTimeout(r, 100))
    } catch {
      await new Promise((r) => setTimeout(r, 100))
    }
  }
  return null
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * 启动演示链路（**无 mock 回退**）。
 *
 * 失败语义：`DemoStartupError` 携带 `component` + 具体错误文本（含子进程最后输出行），
 * 调用方（脚本/测试）必须显式报错退出，不得降级到浏览器模拟。
 */
export async function startDemoStack(options: DemoStackOptions): Promise<DemoStack> {
  const root = options.root
  const apiPort = options.apiPort ?? Number(process.env.DEMO_API_PORT ?? 8190)
  const uiPort = options.uiPort ?? Number(process.env.DEMO_UI_PORT ?? 5273)
  const ingestToken = options.ingestToken ?? 'demo-ingest-token'
  const readyTimeoutMs = options.readyTimeoutMs ?? Number(process.env.DEMO_READY_TIMEOUT_MS ?? 60_000)

  /**
   * 演示库隔离（P012 收官）：
   *  - 固定落在 `<root>/.data/demo/` 下的独立 SQLite 文件，**不继承**外部 `P002_DB`；
   *  - 检测到外部数据库配置（`P002_DB` 指向非演示目录、`DATABASE_URL`/`FORGEPULSE_PG_URL` 存在）→ 直接拒绝启动；
   *  - 演示栈只监听回环地址（API `HOST=127.0.0.1`，模拟从站与本机 Vite 同理）。
   */
  const inheritedDb = (process.env.P002_DB ?? '').trim()
  if (inheritedDb.length > 0) {
    // 继承的 P002_DB 也必须指向受控演示目录（不接受"文件名含 demo"这类弱判定）
    const inheritedCheck = resolveDemoDbPath(root, inheritedDb)
    if (!inheritedCheck.ok) {
      throw new DemoStartupError('api', `拒绝启动：环境变量 P002_DB=${inheritedDb} 未通过演示隔离校验（${inheritedCheck.code}）`)
    }
  }
  for (const key of ['DATABASE_URL', 'FORGEPULSE_PG_URL'] as const) {
    const value = (process.env[key] ?? '').trim()
    if (value.length > 0) {
      throw new DemoStartupError('api', `拒绝启动：检测到外部数据库配置 ${key}（演示环境不允许连接正式/外部数据库）`)
    }
  }
  const demoDbCheck = resolveDemoDbPath(root, options.dbPath ?? process.env.DEMO_DB_PATH ?? DEMO_DB_DEFAULT)
  if (!demoDbCheck.ok || !demoDbCheck.path) {
    throw new DemoStartupError('api', `拒绝启动：演示库路径非法（${demoDbCheck.code}）${demoDbCheck.message}`)
  }
  const demoDbPath = demoDbCheck.path
  mkdirSync(demoDbDir(root), { recursive: true })
  // 已存在的演示库必须是真实 SQLite 文件（按文件头判定，防"扩展名伪装"）
  if (existsSync(demoDbPath) && !isSqliteDatabaseFile(demoDbPath)) {
    throw new DemoStartupError('api', `拒绝启动：演示库 ${demoDbPath} 不是有效的 SQLite 文件（文件头校验失败）`)
  }
  const logs: { component: DemoComponent; line: string }[] = []
  const children: { component: DemoComponent; child: ChildProcess }[] = []
  const simConfigPath = resolve(root, options.simConfig ?? 'server/config/simulator.example.json')
  const collectorConfigPath = resolve(root, options.collectorConfig ?? 'server/config/collector.example.json')
  let simulator: { slaves: { equipmentId: string; host: string; port: number }[] }
  try {
    simulator = JSON.parse(readFileSync(simConfigPath, 'utf8')) as { slaves: { equipmentId: string; host: string; port: number }[] }
  } catch (err) {
    throw new DemoStartupError('sim', `无法读取模拟从站配置 ${simConfigPath}：${String((err as Error)?.message ?? err)}`)
  }

  const push = (component: DemoComponent, line: string) => {
    const text = line.trimEnd()
    if (text.length === 0) return
    logs.push({ component, line: text })
    options.onLog?.(component, text)
  }

  // 派生 collector 配置：ingestUrl/队列路径与本次编排一致（不改示例文件）
  let collectorTemplate: Record<string, unknown> & { devices?: { equipmentId: string; host: string; port: number }[] }
  try {
    collectorTemplate = JSON.parse(readFileSync(collectorConfigPath, 'utf8')) as typeof collectorTemplate
  } catch (err) {
    throw new DemoStartupError('collector', `无法读取采集端配置 ${collectorConfigPath}：${String((err as Error)?.message ?? err)}`)
  }
  const derivedCollectorPath = resolve(root, `.data/p011-demo-collector-${process.pid}.json`)
  collectorTemplate.ingestUrl = `http://127.0.0.1:${apiPort}/api/v1/ingest`
  // 演示库可能随多次运行变大，ingest 会变慢：给足超时，避免"成功但被 abort → 重试"
  collectorTemplate.ingestTimeoutMs = 30_000
  collectorTemplate.ingestToken = ingestToken
  collectorTemplate.queue = { ...(collectorTemplate.queue as Record<string, unknown>), path: resolve(root, `.data/p011-demo-queue-${process.pid}.json`) }
  collectorTemplate.devices = (collectorTemplate.devices ?? []).map((device) => {
    const slave = simulator.slaves.find((entry) => entry.equipmentId === device.equipmentId)
    return slave ? { ...device, host: slave.host, port: slave.port } : device
  })
  mkdirSync(dirname(derivedCollectorPath), { recursive: true })
  writeFileSync(derivedCollectorPath, JSON.stringify(collectorTemplate, null, 2), 'utf8')

  /** 子进程环境：删除外部数据库配置键（演示栈不得继承正式库连接） */
  const buildChildEnv = (env: Record<string, string>): NodeJS.ProcessEnv => {
    const merged: NodeJS.ProcessEnv = { ...process.env, ...env }
    delete merged.DATABASE_URL
    delete merged.FORGEPULSE_PG_URL
    return merged
  }

  const start = (component: DemoComponent, args: string[], env: Record<string, string>): ChildProcess => {
    // detached：让每个子进程自成一个进程组，退出时按**进程组**结束，
    // 避免 `npx → tsx → node` 链条只杀掉最外层而残留子进程占用端口（R03 修复）。
    const child = spawn('npx', ['tsx', ...args], {
      cwd: root,
      env: buildChildEnv(env),
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    })
    children.push({ component, child })
    child.stdout?.on('data', (chunk: Buffer) => push(component, String(chunk)))
    child.stderr?.on('data', (chunk: Buffer) => push(component, String(chunk)))
    return child
  }

  /** 组件必须仍存活：端口被占用等情况下子进程会立即退出，不能仅凭"端口可连"判定就绪 */
  const assertAlive = (component: DemoComponent): void => {
    const entry = children.find((item) => item.component === component)
    if (!entry) return
    if (entry.child.exitCode !== null || entry.child.signalCode !== null) {
      throw new DemoStartupError(
        component,
        `组件进程已退出（exitCode=${String(entry.child.exitCode)} signal=${String(entry.child.signalCode)}）；最后输出：${tail(component)}`,
      )
    }
  }

  /**
   * 以子进程执行演示数据种子（与 API 进程分离，避免同库双写连接）。
   * 失败不静默：抛出 DemoStartupError，演示数据不完整必须可见。
   */
  const runSeedPhase = async (phase: 'bootstrap' | 'business'): Promise<void> => {
    const child = spawn('npx', ['tsx', 'server/src/domain/demoBusinessSeed.ts'], {
      cwd: root,
      env: {
        ...buildChildEnv({}),
        DEMO_SEED_PHASE: phase,
        DEMO_API_PORT: String(apiPort),
        P002_DB: demoDbPath,
        DEMO_SEED_DEVICES: 'press01,press02,press03',
        // 种子用正式 ingest 接口灌入与快照一致的模拟信号（节拍 4s / 采样 2s）
        DEMO_INGEST_TOKEN: ingestToken,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const collected: string[] = []
    const forward = (chunk: Buffer): void => {
      const text = String(chunk)
      collected.push(text)
      push('api', text)
      // 种子输出必须对操作者可见（演示数据不完整不能被静默吞掉）
      for (const line of text.split('\n')) if (line.trim().length > 0) console.log(`[demo] ${line.trim()}`)
    }
    child.stdout?.on('data', forward)
    child.stderr?.on('data', forward)
    const exitCode = await new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)))
    if (exitCode !== 0) {
      throw new DemoStartupError('api', `演示数据种子（${phase}）失败 exitCode=${String(exitCode)}；最后输出：${collected.join('').split('\n').slice(-6).join(' | ')}`)
    }
  }

  const tail = (component: DemoComponent, limit = 6): string => {
    const lines = logs.filter((entry) => entry.component === component).map((entry) => entry.line)
    return lines.slice(-limit).join(' | ') || '(无输出)'
  }

  /** 结束整个子进程组（npx → tsx → node），并保证信号无法忽略时会升级为 SIGKILL */
  const killGroup = (child: ChildProcess, signal: NodeJS.Signals): void => {
    const pid = child.pid
    if (pid == null) return
    try {
      process.kill(-pid, signal)
    } catch {
      try {
        child.kill(signal)
      } catch {
        // 已经退出
      }
    }
  }

  const stopAll = async () => {
    for (const entry of [...children].reverse()) killGroup(entry.child, 'SIGTERM')
    await sleep(300)
    for (const entry of children) killGroup(entry.child, 'SIGKILL')
    await sleep(120)
  }

  try {
    // ① 模拟从站（真 Modbus TCP）
    start('sim', ['server/src/modbus/sim/index.ts', simConfigPath], { FORGEPULSE_DEMO_SEED: '1' })
    for (const slave of simulator.slaves) {
      const ok = await waitTcp(slave.port, slave.host, readyTimeoutMs)
      if (!ok) throw new DemoStartupError('sim', `模拟从站 ${slave.equipmentId} 未在 ${readyTimeoutMs}ms 内监听 ${slave.host}:${slave.port}；最后输出：${tail('sim')}`)
      assertAlive('sim')
    }

    // ② API（演示设备由显式种子装载，幂等不覆盖）
    start('api', ['server/src/api/index.ts'], {
      PORT: String(apiPort),
      HOST: '127.0.0.1',
      INGEST_TOKEN: ingestToken,
      FORGEPULSE_DEMO_SEED: '1',
      // 演示自动会话（方案 B）：复用正式 Cookie/RBAC，仅在"显式演示 + 隔离库 + 非生产 + 回环"全部成立时签发
      FORGEPULSE_COOKIE_AUTH: '1',
      FORGEPULSE_ALLOWED_ORIGINS: `http://127.0.0.1:${uiPort},http://localhost:${uiPort}`,
      FORGEPULSE_COOKIE_SECURE: '0',
      FORGEPULSE_DEMO_AUTO_SESSION: '1',
      FORGEPULSE_DEMO_ISOLATED: '1',
      FORGEPULSE_DEMO_EQUIPMENT_IDS: 'press01,press02,press03,welder01',
      // 工艺派生：仅对具备周期工艺契约的设备开放（焊机不套用压力机规则）
      FORGEPULSE_PROCESS_SHADOW: '1',
      FORGEPULSE_PROCESS_SHADOW_EQUIPMENT: 'press01,press02,press03',
      // 演示库必须显式落在隔离演示目录；不继承外部 P002_DB，不连接任何 PG
      P002_DB: demoDbPath,
      // 外部数据库配置在子进程里被删除（见 start() 中的 stripEnv），不参与判定
    })
    const healthStatus = await waitHttp(`http://127.0.0.1:${apiPort}/api/v1/health`, readyTimeoutMs)
    if (healthStatus === null) throw new DemoStartupError('api', `API 未在 ${readyTimeoutMs}ms 内就绪（/api/v1/health）；最后输出：${tail('api')}`)
    assertAlive('api')

    // ②b 配置与工艺快照准备（必须在采集产生事件之前完成，否则影子派生没有规则可依）
    await runSeedPhase('bootstrap')

    // ③ 采集端（真 Modbus TCP 客户端 → HTTP ingest）
    start('collector', ['server/src/collector/index.ts', derivedCollectorPath], {
      INGEST_TOKEN: ingestToken,
      FORGEPULSE_DEMO_SEED: '1',
    })
    // 注意：/api/v1/health 返回统一信封 { data, meta }
    const health = (await (await fetch(`http://127.0.0.1:${apiPort}/api/v1/health`)).json()) as {
      data?: { equipment?: { equipmentId: string; commStatus?: string }[] }
    }

    // ③c 演示业务数据（基于 Collector 产生的真实事件派生周期 → 事实/确认 → 正式评价）
    await runSeedPhase('business')

    // ④ Dashboard（可选；不启动则明确说明，不启用 mock 回退）
    if (options.withUi !== false) {
      // R03：显式绑定 127.0.0.1——默认 `--host` 只监听 localhost(::1)，会让 127.0.0.1 探活失败、
      // 用户明明看到 Vite 已 ready 却被告知"Dashboard 未监听"。
      const vite = spawn('npm', ['run', 'dev', '--', '--host', '127.0.0.1', '--port', String(uiPort), '--strictPort'], {
        cwd: root,
        env: {
          ...process.env,
          VITE_DATA_SOURCE: 'live',
          VITE_API_BASE: `http://127.0.0.1:${apiPort}`,
          // 演示栈使用"演示自动会话"（复用正式 Cookie 会话），因此不再需要旧兼容模式
          // （保留 VITE_LEGACY_AUTH 语义仅用于纯 Mock 联调，演示模式不设置）。
          // 工厂演示模式：界面上隐藏开发/模式类文案，仅保留"模拟演示数据"提示
          VITE_DEMO_MODE: '1',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
      })
      children.push({ component: 'ui', child: vite })
      vite.stdout?.on('data', (chunk: Buffer) => push('ui', String(chunk)))
      vite.stderr?.on('data', (chunk: Buffer) => push('ui', String(chunk)))
      // 就绪判据用真实 HTTP（不是固定 sleep，也不只看"端口可连"）
      const uiStatus = await waitHttp(`http://127.0.0.1:${uiPort}/`, readyTimeoutMs)
      if (uiStatus === null) {
        throw new DemoStartupError('ui', `Dashboard 未在 ${readyTimeoutMs}ms 内就绪（http://127.0.0.1:${uiPort}/）；最后输出：${tail('ui')}`)
      }
    }

    // ⑤ 采集就绪判据：**每台设备都有真实事件落库**（不用固定 sleep，也不靠"看起来在线"）
    const deviceIds = (health.data?.equipment ?? []).map((device) => device.equipmentId)
    const startedAt = Date.now()
    let flowing: string[] = []
    while (Date.now() - startedAt <= readyTimeoutMs) {
      flowing = []
      for (const equipmentId of deviceIds) {
        // 启动早期 API 可能瞬时不可达（监听瞬间/重启）：视为"尚未流动"，继续轮询而不是直接失败
        try {
          const response = await fetch(`http://127.0.0.1:${apiPort}/api/v1/events?equipmentId=${encodeURIComponent(equipmentId)}&limit=1`)
          if (!response.ok) continue
          const body = (await response.json()) as { data?: unknown[] }
          if ((body.data ?? []).length > 0) flowing.push(equipmentId)
        } catch {
          continue
        }
      }
      if (deviceIds.length > 0 && flowing.length === deviceIds.length) break
      await sleep(250)
    }
    assertAlive('collector')
    if (deviceIds.length === 0 || flowing.length !== deviceIds.length) {
      throw new DemoStartupError(
        'collector',
        `采集未就绪（${readyTimeoutMs}ms）：有事件的设备 ${flowing.length}/${deviceIds.length}（${flowing.join(',') || '无'}）；` +
          `collector 最后输出：${tail('collector')}；api 最后输出：${tail('api', 3)}`,
      )
    }

    return {
      apiBaseUrl: `http://127.0.0.1:${apiPort}`,
      uiBaseUrl: `http://127.0.0.1:${uiPort}`,
      components: children.map((entry) => ({ component: entry.component, pid: entry.child.pid ?? null })),
      logs: () => logs,
      stop: stopAll,
    }
  } catch (err) {
    await stopAll()
    throw err
  }
}
