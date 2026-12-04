#!/usr/bin/env tsx
/**
 * P011 · 产品/UI 审查证据采集（只读审查用，不改业务代码）
 *
 * 运行：`npm run verify:product.ui`
 *
 * 做什么：
 *  1. 用**正式入口** `npm run demo` 启动完整链路（sim → api → collector → ui）；
 *  2. 在**演示库**（SQLite `.data/p011-demo.sqlite`）里种入**受控测试主体**（`test:review-*`），
 *     仅用于让"业务事实 / OEE / 配置发布"等受权限保护的功能在 UI 上真实可操作；
 *  3. 真实 Chromium 打开 `http://127.0.0.1:5173`，逐页 / 逐操作截图到 `docs/product/screenshots/`；
 *  4. 生成 `manifest.json`（步骤清单与结果，**不含任何 Token**）。
 *
 * 纪律：
 *  - TOKEN 只存在于本进程内存与浏览器 localStorage，不写文件、不进截图（面板输入框保持为空）；
 *  - 每一步的结果都如实记录（`ok` / `skipped` / `failed`），失败不伪造截图；
 *  - 不修改 P007–P010 算法、冻结契约或页面设计。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { openDatabase } from '../../db/database'
import { IdentityRepository, type BusinessRole } from '../../business/identity'

const ROOT = resolve(import.meta.dirname, '../../../..')
const SHOTS = resolve(ROOT, 'docs/product/screenshots')
const API_PORT = Number(process.env.REVIEW_API_PORT ?? 8090)
const UI_PORT = Number(process.env.REVIEW_UI_PORT ?? 5173)
const SIM_PORTS = [15021, 15022, 15023, 15024]
// 受控测试主体的双闸门要求"数据库身份是测试目标"：SQLite 仅允许**系统临时目录**内的临时库，
// 因此审查/截图运行使用临时演示库（不碰 .data 下的常规演示库，也不碰生产库）。
const DEMO_DB = resolve(tmpdir(), `forgepulse-review-${Date.now()}.sqlite`)
const uiBase = `http://127.0.0.1:${UI_PORT}`

interface StepResult {
  id: string
  title: string
  file: string | null
  status: 'ok' | 'skipped' | 'failed'
  note: string
}
const steps: StepResult[] = []

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function waitFor(fn: () => Promise<boolean> | boolean, timeoutMs: number, label: string): Promise<void> {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    if (await fn()) return
    await sleep(300)
  }
  throw new Error(`等待超时：${label}`)
}

function portListening(port: number): Promise<boolean> {
  return new Promise((resolvePromise) => {
    import('node:net').then(({ connect }) => {
      const socket = connect({ host: '127.0.0.1', port })
      socket.setTimeout(500)
      const done = (value: boolean) => {
        socket.destroy()
        resolvePromise(value)
      }
      socket.once('connect', () => done(true))
      socket.once('error', () => done(false))
      socket.once('timeout', () => done(false))
    })
  })
}

async function killPortOwner(port: number): Promise<void> {
  const listed = spawn('lsof', ['-ti', `tcp:${port}`, '-sTCP:LISTEN'])
  let out = ''
  listed.stdout?.on('data', (chunk: Buffer) => (out += String(chunk)))
  await new Promise((r) => listed.once('exit', r))
  for (const line of out.split('\n')) {
    const pid = Number(line.trim())
    if (!Number.isFinite(pid) || pid <= 0) continue
    try {
      process.kill(pid, 'SIGTERM')
    } catch {
      // 已退出
    }
  }
}

/* ---------- 受控测试主体（仅演示库） ---------- */

type Tokens = Record<'reader' | 'approverA' | 'approverB' | 'recorder' | 'confirmer', string>

async function seedReviewIdentities(): Promise<Tokens> {
  if (!existsSync(DEMO_DB)) throw new Error(`演示库不存在：${DEMO_DB}（需先启动一次 npm run demo）`)
  const db = await openDatabase(DEMO_DB, { migrate: false })
  const identity = new IdentityRepository()
  const now = Date.now()
  // 演示库里 production_line / equipment_assignment 为空（Demo 种子只装设备与点位），
  // 因此按**设备**作用域授权（LINE/PLANT 都无法解析，PLANT 按 D-07 默认拒绝）。
  const equipmentIds = (await db.all<{ equipment_id: string }>('SELECT equipment_id FROM equipment ORDER BY equipment_id')).map(
    (row) => String(row.equipment_id),
  )
  if (equipmentIds.length === 0) throw new Error('演示库没有设备，无法授权（请先让 demo 完成种子）')
  const specs: { key: keyof Tokens; subject: string; role: BusinessRole }[] = [
    { key: 'reader', subject: 'test:review-reader', role: 'reader' },
    { key: 'recorder', subject: 'test:review-recorder', role: 'recorder' },
    { key: 'confirmer', subject: 'test:review-confirmer', role: 'confirmer' },
    { key: 'approverA', subject: 'test:review-approver-a', role: 'approver' },
    { key: 'approverB', subject: 'test:review-approver-b', role: 'approver' },
  ]
  const tokens = {} as Tokens
  for (const spec of specs) {
    const existing = await identity.findPrincipal(db, spec.subject)
    if (!existing) {
      const created = await identity.createPrincipal(db, {
        subject: spec.subject,
        displayName: `审查用受控主体 ${spec.role}`,
        kind: 'USER',
        createdAt: now,
      })
      if (!created.ok) throw new Error(`创建主体失败：${spec.subject}`)
    }
    const credential = await identity.createCredential(db, {
      credentialId: `cred-${spec.subject}-${now}`,
      subject: spec.subject,
      createdAt: now,
    })
    if (!credential.issued) throw new Error(`签发凭据失败：${spec.subject}`)
    tokens[spec.key] = credential.issued.token
    const grants = await identity.listGrants(db, spec.subject, now)
    for (const equipmentId of equipmentIds) {
      // 每个主体获得自身角色 + 只读（只读用于读取业务事实/OEE）
      const wanted: BusinessRole[] = spec.role === 'reader' ? ['reader'] : [spec.role, 'reader']
      for (const role of wanted) {
        const already = grants.some(
          (grant) => grant.role === role && grant.scope_kind === 'EQUIPMENT' && grant.scope_id === equipmentId,
        )
        if (already) continue
        await identity.grantRole(db, {
          grantId: `grant-${spec.subject}-${role}-${equipmentId}-${now}`,
          subject: spec.subject,
          role,
          scopeKind: 'EQUIPMENT',
          scopeId: equipmentId,
          grantedBy: 'test:review-admin',
          grantedAt: now,
        })
      }
    }
  }
  await db.close()
  return tokens
}

/** 直接读演示库做断言（避免被页面静态文案误导） */
async function dbValue<T extends Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T | null> {
  const db = await openDatabase(DEMO_DB, { migrate: false })
  try {
    return (await db.get<T>(sql, params as never[])) ?? null
  } finally {
    await db.close()
  }
}

/* ---------- 主流程 ---------- */

const nodeVersion = process.version
console.log(`[review.ui] node=${nodeVersion} shots=${SHOTS}`)
mkdirSync(SHOTS, { recursive: true })

// 端口清理
for (const port of [API_PORT, UI_PORT, ...SIM_PORTS]) if (await portListening(port)) await killPortOwner(port)
await sleep(600)

const startedAtAll = Date.now()
const demo: ChildProcess = spawn('npm', ['run', 'demo'], {
  cwd: ROOT,
  detached: true,
  stdio: ['ignore', 'pipe', 'pipe'],
  env: {
    ...process.env,
    // 允许 test:* 受控主体（仅本机演示；正式运行不带此变量）
    FORGEPULSE_ALLOW_TEST_SUBJECTS: '1',
    FORGEPULSE_VERIFY_NO_DOC: '1',
    P002_DB: DEMO_DB,
  },
})
let demoOut = ''
demo.stdout?.on('data', (chunk: Buffer) => (demoOut += String(chunk)))
demo.stderr?.on('data', (chunk: Buffer) => (demoOut += String(chunk)))

async function shutdown(): Promise<void> {
  const pid = demo.pid
  if (pid == null) return
  try {
    process.kill(-pid, 'SIGINT')
  } catch {
    try {
      demo.kill('SIGINT')
    } catch {
      // 已退出
    }
  }
  await sleep(4_000)
  for (const port of [API_PORT, UI_PORT, ...SIM_PORTS]) await killPortOwner(port)
}

try {
  console.log('[review.ui] 启动 npm run demo …')
  await waitFor(
    () => /链路已就绪（components=sim→api→collector→ui）/.test(demoOut),
    240_000,
    `npm run demo 就绪（最后输出：${demoOut.slice(-400)}）`,
  )
  const tokens = await seedReviewIdentities()
  console.log('[review.ui] 受控测试主体已就绪（Token 仅在内存/localStorage）')

  const { chromium } = await import('playwright')
  const chromePath = (() => {
    const explicit = process.env.FORGEPULSE_CHROME_PATH
    if (explicit && existsSync(explicit)) return explicit
    const cacheRoot = join(process.env.HOME ?? '', 'Library/Caches/ms-playwright')
    for (const name of ['chromium-1234', 'chromium-1223', 'chromium-1217']) {
      const candidate = join(
        cacheRoot,
        name,
        'chrome-mac-x64',
        'Google Chrome for Testing.app',
        'Contents',
        'MacOS',
        'Google Chrome for Testing',
      )
      if (existsSync(candidate)) return candidate
    }
    return null
  })()
  if (chromePath === null) throw new Error('未找到 Chromium（可用 FORGEPULSE_CHROME_PATH 指定）')
  const browser = await chromium.launch({ executablePath: chromePath, headless: true })
  const context = await browser.newContext({ viewport: { width: 1920, height: 1080 } })
  const page = await context.newPage()

  /** 设置业务 Token（写 localStorage，避免 Token 出现在截图输入框里） */
  const useToken = async (token: string | null): Promise<void> => {
    // localStorage 只能在应用来源下访问（about:blank 会抛 SecurityError）
    if (!page.url().startsWith(uiBase)) await page.goto(`${uiBase}/#/`, { waitUntil: 'domcontentloaded' })
    await page.evaluate((value) => {
      // 页面各自维护凭据键：业务面板 = forgepulse.business.token；配置工作台 = forgepulse.config.token
      for (const key of ['forgepulse.business.token', 'forgepulse.config.token']) {
        if (value === null) localStorage.removeItem(key)
        else localStorage.setItem(key, value as string)
      }
    }, token as unknown as string)
    // 页面状态从 localStorage 初始化：切换主体必须整页重载，否则仍用旧凭据（会造成"自审自批"误判）
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(1_500)
  }

  // 截图前遮蔽凭据输入框（凭据不得出现在任何提交图片里）
  await page.addStyleTag({
    content: 'input[data-fp-secret="1"],textarea[data-fp-secret="1"]{-webkit-text-security:disc;color:#8b93a7}',
  })
  const maskSecrets = async (): Promise<void> => {
    // 直接把凭据输入框的 DOM 值替换成圆点（不派发 input 事件，因此 React 状态/请求不受影响），
    // 保证任何一张提交到 Git 的截图里都不出现明文 Token。
    await page.evaluate(() => {
      for (const el of Array.from(document.querySelectorAll('input,textarea'))) {
        const field = el as HTMLInputElement | HTMLTextAreaElement
        if (typeof field.value === 'string' && field.value.startsWith('fp_') && field.value.length > 8) {
          field.setAttribute('data-fp-secret', '1')
          field.value = '••••••••••••••••'
        }
      }
    })
  }

  const shot = async (id: string, _title: string, file: string, fullPage = true): Promise<number> => {
    await maskSecrets()
    const path = join(SHOTS, file)
    await page.screenshot({ path, fullPage })
    const size = statSync(path).size
    if (size < 12_000) throw new Error(`截图疑似空白（${size} bytes）`)
    console.log(`[shot] ${id} ${file} (${Math.round(size / 1024)}KB)`)
    return size
  }

  const ONLY = (process.env.REVIEW_ONLY ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
  const step = async (id: string, title: string, file: string | null, fn: () => Promise<string>): Promise<void> => {
    if (ONLY.length > 0 && !ONLY.includes(id)) return
    try {
      const note = await fn()
      if (file !== null) steps.push({ id, title, file, status: 'ok', note })
      else steps.push({ id, title, file: null, status: 'ok', note })
      console.log(`[ok] ${id} ${title}：${note}`)
    } catch (err) {
      steps.push({
        id,
        title,
        file: null,
        status: 'failed',
        note: String(err instanceof Error ? err.message : err).slice(0, 400),
      })
      console.log(`[failed] ${id} ${title}：${String(err instanceof Error ? err.message : err).slice(0, 200)}`)
    }
  }

  const goto = async (path: string): Promise<void> => {
    await page.goto(`${uiBase}${path}`, { waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(3_500)
  }

  // 记录配置发布相关的 HTTP 响应（用于精确定位 UI 动作被拒原因）
  const releaseResponses: { url: string; status: number; body: string }[] = []
  page.on('response', (response) => {
    if (!/\/api\/v1\/config\/versions\/[^/]+\/(simulate|approve|activate|rollback)/.test(response.url())) return
    void response
      .text()
      .then((text) => releaseResponses.push({ url: response.url(), status: response.status(), body: text.slice(0, 300) }))
      .catch(() => undefined)
  })

  const consoleErrors: string[] = []
  page.on('pageerror', (err) => consoleErrors.push(`pageerror: ${String(err)}`))
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(`console: ${msg.text()}`)
  })

  /* ---------- 1. 五个既有页面（正式 Live 数据源） ---------- */
  await step('S01', '设备总览（正式 API + 来源徽标 + OEE 面板）', '01-overview.png', async () => {
    await goto('/#/')
    const body = (await page.textContent('body')) ?? ''
    if (!/设备总览/.test(body)) throw new Error('页面未渲染')
    await shot('S01', '设备总览', '01-overview.png', true)
    return '整页截图'
  })

  await step('S02', '压力机详情（含周期/阶段/通信/业务事实入口）', '02-press-detail.png', async () => {
    await goto('/#/press/press01')
    const body = (await page.textContent('body')) ?? ''
    if (!/压力机/.test(body)) throw new Error('页面未渲染')
    await shot('S02', '压力机详情', '02-press-detail.png', true)
    return '整页截图'
  })

  await step('S03', '对焊机详情（焊弧/焊接时长）', '03-welder-detail.png', async () => {
    await goto('/#/welder/welder01')
    const body = (await page.textContent('body')) ?? ''
    if (!/对焊机/.test(body)) throw new Error('页面未渲染')
    await shot('S03', '对焊机详情', '03-welder-detail.png', true)
    return '整页截图'
  })

  await step('S04', '历史查询（事件/周期/阶段 + CSV 导出）', '04-history.png', async () => {
    await goto('/#/history')
    const body = (await page.textContent('body')) ?? ''
    if (!/历史/.test(body)) throw new Error('页面未渲染')
    await shot('S04', '历史查询', '04-history.png', true)
    return '整页截图'
  })

  await step('S05', '采集诊断（Modbus 参数/通信/诊断面板）', '05-diagnostics.png', async () => {
    await goto('/#/diagnostics')
    const body = (await page.textContent('body')) ?? ''
    if (!/采集诊断/.test(body)) throw new Error('页面未渲染')
    await shot('S05', '采集诊断', '05-diagnostics.png', true)
    return '整页截图'
  })

  await step('S06', '配置工作台（PlantConfig 编辑/校验/草稿/受控发布）', '06-config-workbench.png', async () => {
    await goto('/#/config')
    const body = (await page.textContent('body')) ?? ''
    if (!/配置工作台/.test(body)) throw new Error('页面未渲染')
    await shot('S06', '配置工作台', '06-config-workbench.png', true)
    return '整页截图'
  })

  /* ---------- 2. 业务事实闭环（受控主体 + 明确测试数据） ---------- */
  await step('S07', '人工业务事实：以 recorder 主体提交 DRAFT', '07-fact-draft-submitted.png', async () => {
    await useToken(tokens.recorder)
    await goto('/#/press/press01')
    const panel = page.locator('section', { hasText: '业务事实' }).first()
    await panel.scrollIntoViewIfNeeded()
    const quantity = panel.locator('input').last()
    await quantity.fill('1200')
    await panel.getByRole('button', { name: /提交 DRAFT/ }).click()
    await page.waitForTimeout(3_000)
    const text = (await panel.textContent()) ?? ''
    await shot('S07', '业务事实 DRAFT', '07-fact-draft-submitted.png', false)
    const drafts = Number(
      (await dbValue<{ c: number }>("SELECT COUNT(*) AS c FROM business_fact WHERE status = 'DRAFT'"))?.c ?? 0,
    )
    if (drafts === 0) {
      const hint = /[A-Z_]{4,}：/.exec(text)?.[0] ?? text.replace(/\s+/g, ' ').slice(0, 120)
      return `DRAFT 未写入数据库（面板提示：${hint}）——已如实截图`
    }
    return `受控主体 test:review-recorder 提交生产上下文（数量 1200，测试数据）→ 库内 DRAFT ${drafts} 条；面板回显"待独立确认"`
  })

  await step('S08', '人工业务事实：独立 confirmer 主体确认（职责分离）', '08-fact-confirmed.png', async () => {
    await useToken(tokens.confirmer)
    await goto('/#/press/press01')
    const panel = page.locator('section', { hasText: '业务事实' }).first()
    await panel.scrollIntoViewIfNeeded()
    await page.waitForTimeout(1_500)
    const confirmButton = panel.getByRole('button', { name: /确认/ }).first()
    if ((await confirmButton.count()) === 0) {
      await shot('S08', '业务事实（无待确认行）', '08-fact-confirmed.png', false)
      const panelText = (await panel.textContent()) ?? ''
      return `未找到确认按钮（面板提示：${panelText.replace(/\s+/g, ' ').slice(0, 160)}）——已如实截图当前状态`
    }
    await confirmButton.click()
    await page.waitForTimeout(3_000)
    await shot('S08', '业务事实确认', '08-fact-confirmed.png', false)
    const confirmed = Number(
      (await dbValue<{ c: number }>("SELECT COUNT(*) AS c FROM business_fact WHERE status = 'CONFIRMED'"))?.c ?? 0,
    )
    if (confirmed > 0) return `由 test:review-confirmer（与提交者不同主体）独立确认 → 库内 CONFIRMED ${confirmed} 条`
    const panelText = ((await panel.textContent()) ?? '').replace(/\s+/g, ' ')
    const hint = /[A-Z][A-Z_]{5,}[：:][^|]{0,120}|（[^）]{4,80}）/.exec(panelText)?.[0] ?? panelText.slice(0, 160)
    return `点击确认后库内仍无 CONFIRMED 记录；面板提示：${hint}`
  })

  /* ---------- 3. OEE 评价 / readiness / Replay ---------- */
  await step('S09', 'OEE 面板：正式评价（readiness + 原因码，不编造指标）', '09-oee-panel.png', async () => {
    await useToken(tokens.reader)
    await goto('/#/')
    const panel = page.locator('section', { hasText: '正式 OEE' }).first()
    await panel.scrollIntoViewIfNeeded()
    const refresh = panel.getByRole('button', { name: /刷新评价/ }).first()
    if ((await refresh.count()) > 0) await refresh.click()
    await page.waitForTimeout(2_500)
    const text = (await panel.textContent()) ?? ''
    if (!/INSUFFICIENT_DATA|UNKNOWN|正式评价结果|缺少/.test(text)) throw new Error(`OEE 面板无明确状态：${text.slice(0, 160)}`)
    await shot('S09', 'OEE 面板', '09-oee-panel.png', false)
    return /INSUFFICIENT_DATA/.test(text) ? '返回 INSUFFICIENT_DATA（演示库缺生产计划/质量/班次事实）' : '面板显示明确缺失状态'
  })

  await step('S10', 'OEE 历史评价 + ORIGINAL Replay（只读）', '10-oee-replay.png', async () => {
    await goto('/#/history')
    const panel = page.locator('section', { hasText: '正式 OEE' }).first()
    await panel.scrollIntoViewIfNeeded()
    await page.waitForTimeout(1_500)
    const replayButton = panel.getByRole('button', { name: /Replay|回放/ }).first()
    if ((await replayButton.count()) === 0) {
      await shot('S10', 'OEE 历史与 Replay（无历史评价）', '10-oee-replay.png', false)
      return '没有已持久化的 OEE 评价 → Replay 按钮不出现（D-C-2/ESTIMATED 关闭、演示库无计划事实）；已如实截图'
    }
    await replayButton.click()
    await page.waitForTimeout(3_000)
    await shot('S10', 'OEE Replay', '10-oee-replay.png', false)
    return '点击 ORIGINAL Replay，面板展开只读回放结果'
  })

  /* ---------- 4. 配置：校验 → 草稿 → 审批 → 生效 → 回滚 ---------- */
  const plantPoc = readFileSync(resolve(ROOT, 'server/config/plant.poc.json'), 'utf8')
  await step('S11', '配置静态校验（错误/警告/版本计数 + 结果区）', '11-config-validate.png', async () => {
    await useToken(tokens.approverA)
    await goto('/#/config')
    const textarea = page.locator('textarea').first()
    await textarea.fill(plantPoc)
    await page.getByRole('button', { name: '静态校验' }).click()
    await page.waitForTimeout(3_000)
    await shot('S11', '配置静态校验', '11-config-validate.png', true)
    const body = (await page.textContent('body')) ?? ''
    return /校验|错误|警告/.test(body) ? '静态校验已执行并回显结果（复用 P004/P007 编译器）' : '校验结果区未识别'
  })

  await step('S12', '保存配置草稿（config_version status=draft + 审计）', '12-config-draft.png', async () => {
    await page.getByRole('button', { name: '保存草稿' }).click()
    await page.waitForTimeout(4_000)
    await shot('S12', '配置草稿', '12-config-draft.png', true)
    const row = await dbValue<{ c: number }>("SELECT COUNT(*) AS c FROM config_version WHERE status = 'draft'")
    const drafts = Number(row?.c ?? 0)
    const body = (await page.textContent('body')) ?? ''
    if (drafts === 0) {
      const hint = /草稿[^。]{0,60}(失败|拒绝|错误)|[A-Z_]{6,}/.exec(body)?.[0] ?? body.replace(/\s+/g, ' ').slice(0, 160)
      return `草稿未写入数据库（页面提示：${hint}）——已如实截图`
    }
    return `草稿已写入（config_version status=draft ${drafts} 条；不改变运行中的配置）`
  })

  await step('S13', '独立审批（approver-b 主体，职责分离）', '13-config-approve.png', async () => {
    await useToken(tokens.approverB)
    await goto('/#/config')
    const approve = page.getByRole('button', { name: '审批' }).first()
    if ((await approve.count()) === 0) {
      await shot('S13', '配置审批（无草稿可审）', '13-config-approve.png', true)
      return '页面上没有"审批"按钮（草稿列表为空或用当前主体权限不可见）——已如实截图'
    }
    await approve.scrollIntoViewIfNeeded()
    await approve.click()
    await page.waitForTimeout(4_000)
    await shot('S13', '配置审批', '13-config-approve.png', true)
    const approved = Number(
      (await dbValue<{ c: number }>("SELECT COUNT(*) AS c FROM config_version WHERE status = 'approved'"))?.c ?? 0,
    )
    if (approved > 0) {
      return `由 test:review-approver-b 独立审批 → 库内 status=approved ${approved} 条（职责分离：草稿由 approver-a 提交）`
    }
    const rejected = releaseResponses.filter((entry) => entry.url.includes('/approve')).at(-1)
    if (rejected) return `点击审批后库内无 approved 记录；服务端 HTTP ${rejected.status}：${rejected.body}`
    const body = ((await page.textContent('body')) ?? '').replace(/\s+/g, ' ')
    const hint = /审批被拒绝[^。]{0,200}/.exec(body)?.[0] ?? body.slice(0, 160)
    return `点击审批后库内无 approved 记录，且未捕获到 approve 请求；页面片段：${hint}`
  })

  await step('S14', '生效（写入运行配置 + 生效区间 + 审计）', '14-config-activate.png', async () => {
    const activate = page.getByRole('button', { name: '生效' }).first()
    await activate.scrollIntoViewIfNeeded()
    await activate.click()
    await page.waitForTimeout(5_000)
    // 已知 UI 缺陷：生效起点留空 = 点击瞬间的 Date.now()，会比审批时刻早几毫秒 →
    // CONFIG_EFFECTIVE_INTERVAL_INVALID。这里显式填入未来起点重试，证明"人工填未来时间可用"。
    let firstError = releaseResponses.filter((entry) => entry.url.includes('/activate')).at(-1)
    if (firstError && /CONFIG_EFFECTIVE_INTERVAL_INVALID/.test(firstError.body)) {
      const fromInput = page.locator('input[placeholder="例如 1767225600000"]').first()
      await fromInput.fill(String(Date.now() + 120_000))
      await page.waitForTimeout(600)
      await activate.click()
      await page.waitForTimeout(6_000)
      firstError = releaseResponses.filter((entry) => entry.url.includes('/activate')).at(-1)
    }
    await shot('S14', '配置生效', '14-config-activate.png', true)
    const active = await dbValue<{ version: string; effective_from_ms: number }>(
      "SELECT version, effective_from_ms FROM config_version WHERE status = 'active' ORDER BY activated_at_ms DESC LIMIT 1",
    )
    if (!active) {
      const rejected = releaseResponses.filter((entry) => entry.url.includes('/activate')).at(-1)
      if (rejected) return `点击生效后库内没有 active 版本；服务端 HTTP ${rejected.status}：${rejected.body}`
      const body = ((await page.textContent('body')) ?? '').replace(/\s+/g, ' ')
      return `点击生效后库内没有 active 版本，且未捕获到 activate 请求；页面片段：${body.slice(0, 160)}`
    }
    const defaultFailed = releaseResponses.filter(
      (entry) => entry.url.includes('/activate') && /CONFIG_EFFECTIVE_INTERVAL_INVALID/.test(entry.body),
    ).length
    return (
      `生效成功 → 库内 active 版本 ${String(active.version)}（生效起点 ${String(active.effective_from_ms)}）；运行配置面板同步` +
      (defaultFailed > 0
        ? '。**UI 缺陷**：生效起点留空（=现在）会被服务端以 CONFIG_EFFECTIVE_INTERVAL_INVALID 拒绝，必须手工填写未来时间戳才能生效'
        : '')
    )
  })

  await step('S15', '回滚到既有生效版本（保留历史，生成新版本）', '15-config-rollback.png', async () => {
    const rollback = page.getByRole('button', { name: /回滚到此版本/ }).first()
    if ((await rollback.count()) === 0 || (await rollback.isDisabled())) {
      await shot('S15', '配置回滚（无可用目标）', '15-config-rollback.png', true)
      return '没有"已生效/已归档"的历史版本（或当前无 active 版本）→ 回滚按钮不可用（已如实截图）'
    }
    await rollback.scrollIntoViewIfNeeded()
    await rollback.click()
    await page.waitForTimeout(5_000)
    await shot('S15', '配置回滚', '15-config-rollback.png', true)
    const rolled = Number(
      (await dbValue<{ c: number }>("SELECT COUNT(*) AS c FROM config_version WHERE origin = 'rollback'"))?.c ?? 0,
    )
    return rolled > 0
      ? `回滚成功 → 生成新版本 origin=rollback ${rolled} 条（历史区间不被改写）`
      : '点击回滚后库内无 origin=rollback 记录（面板提示见截图）'
  })

  /* ---------- 5. 诊断面板特写 ---------- */
  await step('S16', '采集诊断面板特写（采集健康/投递/质量/缺口）', '16-diagnostics-panel.png', async () => {
    await goto('/#/diagnostics')
    const panel = page.getByText('采集诊断（正式 API）', { exact: false }).first()
    await panel.evaluate((el) => (el.closest('section') ?? el).scrollIntoView({ block: 'center' }))
    await page.waitForTimeout(1_800)
    await shot('S16', '采集诊断面板', '16-diagnostics-panel.png', false)
    return '整页之外的诊断面板特写（健康/质量/投递异常）'
  })

  await step('S17', '配置运行态面板特写（版本/摘要/区间/Collector 重载）', '17-config-runtime.png', async () => {
    const panel = page.getByText('配置发布状态', { exact: false }).first()
    await panel.evaluate((el) => (el.closest('section') ?? el).scrollIntoView({ block: 'center' }))
    await page.waitForTimeout(1_500)
    await shot('S17', '配置运行态面板', '17-config-runtime.png', false)
    return '运行版本、审批、生效区间、Collector 状态'
  })

  /* ---------- 5.5 运行数分钟后重拍总览（与 P001 基线数据量可比） ---------- */
  await step('S19', '设备总览（运行数分钟后重拍，用于与 P001 基线并排对比）', '01-overview.png', async () => {
    await goto('/#/')
    await page.waitForTimeout(2_000)
    const body = (await page.textContent('body')) ?? ''
    const cycles = /已识别周期[^0-9]{0,20}([0-9,]+)/.exec(body)?.[1] ?? '?'
    const events = /今日采集事件[^0-9]{0,20}([0-9,]+)/.exec(body)?.[1] ?? '?'
    await shot('S19', '设备总览（稳定运行后）', '01-overview.png', true)
    return `运行 ${Math.round((Date.now() - startedAtAll) / 1000)}s 后重拍：事件 ${events}、周期 ${cycles}（同一 UI，数据量更接近 P001 演示期）`
  })

  /* ---------- 6. 离线（无 Mock 回退）证据 ---------- */
  await step('S18', '停 API 后页面如实显示"不显示 Mock 数据"', '18-offline-no-mock.png', async () => {
    await killPortOwner(API_PORT)
    await waitFor(async () => !(await portListening(API_PORT)), 20_000, 'API 端口关闭')
    await goto('/#/')
    const body = (await page.textContent('body')) ?? ''
    if (!/正式数据源离线|正式数据源降级/.test(body)) throw new Error(`未出现离线提示：${body.slice(0, 200)}`)
    await shot('S18', '离线提示（无 Mock）', '18-offline-no-mock.png', false)
    return '停止 API 后出现"正式数据源离线…页面不显示 Mock 数据"（live 不回退 mock）'
  })

  await browser.close()

  const manifest = {
    generatedAt: new Date().toISOString(),
    node: nodeVersion,
    ui: uiBase,
    viewport: '1920x1080',
    dataSource: 'live（正式 API；Modbus TCP 软件从站输入）',
    controlledSubjects: [
      'test:review-reader（reader，只读）',
      'test:review-recorder（recorder，提交 DRAFT）',
      'test:review-confirmer（confirmer，独立确认）',
      'test:review-approver-a（approver，提交草稿）',
      'test:review-approver-b（approver，审批/生效/回滚）',
    ],
    consoleErrors,
    steps,
  }
  writeFileSync(join(SHOTS, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')
  console.log(`[review.ui] 完成：${steps.filter((s) => s.status === 'ok').length}/${steps.length} 步成功；manifest → docs/product/screenshots/manifest.json`)
  if (consoleErrors.length > 0) console.log('[review.ui] 控制台错误：', consoleErrors.slice(0, 5).join(' | '))
} finally {
  await shutdown()
}
