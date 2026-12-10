import { openDatabase } from '../db/database'
import { Repository } from '../db/repository'
import { IngestionService } from '../ingest/service'
import { DerivationWorker } from '../derivation/worker'
import { loadPlant } from '../domain/plant'
import { PlantRepository } from '../db/plantRepository'
import { EventHub } from './hub'
import { createApiServer } from './server'
import { authHttpConfigFromEnv } from '../auth/http'
import { SessionService } from '../auth/session'
import { createLogger, log, setRootLogger } from '../observability/logger'
import { buildConfigSnapshot } from '../replay/engine'
import { ShadowQueue } from '../process/shadowQueue'
import { adaptEvents } from '../../../src/models/process/execution/evidence'
import type { EquipmentEvent } from '../../../src/models/types'
import { BusinessFactRepository, createNodeDigestProvider } from '../business/factRepository'
import { IdentityRepository } from '../business/identity'
import { BusinessAuditService } from '../business/audit'
import { AdminService } from '../business/admin'
import { BusinessOperationsViewService } from '../business/operationsView'
import { CycleConfirmationService, ProcessDerivedCycleCandidateSource } from '../business/cycleConfirmation'
import { SqlCountMappingSource, CountMappingPublisher } from '../business/countMapping'
import { SnapshotStore } from '../process/store'
import type { SqlDatabase } from '../db/database'
import { MetricEvaluationService } from '../business/metricEvaluation'
import { MetricReplayService } from '../business/metricReplay'
import { CapabilityGateway } from '../capabilities/gateway'
import { BusinessFactEntryService } from '../business/factEntry'
import { ConfigWorkbenchService } from '../config/workbench'
import { ConfigReleaseService } from '../config/release'
import { ConfigSimulationService } from '../config/simulate'
import { PolicyReleaseService } from '../business/policyRelease'
import { IntegrationService } from '../integrations/service'
import {
  ConfigRuntimeController,
  describeDueOutcome,
  writeCollectorRuntimeArtifact,
  type RuntimeConfigSink,
  type RuntimeConfigState,
  type RuntimeHost,
} from '../config/runtime'
import { compilePlant } from '../../../src/models/domain/plantConfig'
import { resolveDataSourceDeclaration } from '../../../src/models/domain/dataSource'

/**
 * 后端服务入口。
 *
 *   npm run server                                   # 默认 127.0.0.1:8090
 *   DATABASE_URL=postgres://… PORT=8090 INGEST_TOKEN=xxx npm run server
 *
 * INGEST_TOKEN 未设置时 POST /api/v1/ingest 返回 503（写入接口关闭），
 * 避免在无认证情况下暴露写入面。
 */
setRootLogger(createLogger({ service: 'api' }))
const logApi = log().child({ component: 'bootstrap' })

const port = Number(process.env.PORT ?? 8090)
const host = process.env.HOST ?? '127.0.0.1'
// ADR：服务端唯一业务数据库是 PostgreSQL；不读取 P002_DB，也不创建 SQLite 文件
const databaseUrl = (process.env.DATABASE_URL ?? '').trim()
const ingestToken = process.env.INGEST_TOKEN ?? ''

const plantConfigPath = process.env.PLANT_CONFIG ?? ''

if (databaseUrl.length === 0) {
  console.error(
    '[forge-pulse] 拒绝启动：未配置 DATABASE_URL。\n' +
      '  ForgePulse 只使用 PostgreSQL（见 docs/decisions/ADR-postgresql-only.md），不再提供 SQLite 本地库。\n' +
      '  请设置：DATABASE_URL=postgres://<user>:<pass>@<host>:<port>/<db>（开发/测试请使用独立的隔离库）。',
  )
  process.exit(1)
}
const dbTargetUsed = databaseUrl
const db = await openDatabase(dbTargetUsed)
const repo = new Repository(db)

/**
 * 设备配置来源（唯一三条路径，无演示分支）：
 *  1. 数据库存在有效正式配置版本（`config_version` kind=plant & status=active）→ 按启动恢复流程加载；
 *  2. 显式 `PLANT_CONFIG` → 按正式配置包契约校验并加载（失败即退出）；
 *  3. 两者都不存在：
 *      · PostgreSQL（正式运行）→ **拒绝启动**，且不写入任何预设设备（避免假数据入库）；
 *      · SQLite（本地开发库）→ 使用内置起始配置（仅本地开发，日志明确标注）。
 * 不存在 `FORGEPULSE_DEMO` 之类的旁路开关。
 */
/**
 * P011 W2 / W2-R01：**启动恢复顺序**
 *
 *  ① 先执行**已到期的未来发布计划**（`applyDuePlans`，trigger=STARTUP）——真正切换投影与版本状态；
 *  ② 再按"当前时刻覆盖的 active 版本"恢复运行配置（到期前重启 → 恢复旧版；到期后重启 → 恢复新版）；
 *  ③ 若仍有未到期计划 → 以旧版运行并**重新建立切换任务**（`schedulePlan`）；
 *  ④ 无库内版本时才回退到显式 `PLANT_CONFIG`（SQLite 本地库另允许内置起始配置）。
 */
const startupAt = Date.now()
/**
 * 启动阶段还没有内存运行宿主：到期计划只做**持久化切换**（投影/状态/审计），
 * 运行内存随后统一从库内 active 版本加载，因此不需要也不允许在这里虚报"已应用"。
 */
const startupRuntimeSink: RuntimeConfigSink = {
  async apply(input) {
    return {
      status: input.effectiveNow ? 'APPLIED' : 'PENDING_EFFECTIVE',
      source: 'CONFIG_VERSION',
      configVersionId: input.configVersionId,
      message: `启动阶段持久化切换 ${input.configVersionId}`,
      collector: { status: 'NOT_APPLICABLE', message: '启动阶段：Collector 由编排/重载命令处理' },
    }
  },
  registerPlan() {
    // 启动阶段：计划登记已在数据库完成，内存任务由 ConfigRuntimeController 建立
  },
  markApplyFailure() {
    // 启动阶段的持久化切换不持有内存运行态；失败由启动日志与诊断列呈现
  },
  describeOutcome() {
    return { status: 'SKIPPED', source: 'NONE', configVersionId: null, message: '启动阶段', collector: { status: 'NOT_APPLICABLE' } }
  },
  describe() {
    return runtimeControllerRef.describe()
  },
}
const runtimeControllerRef: { describe: () => RuntimeConfigState } = { describe: () => ({ source: 'NONE', configVersionId: null, version: null, contentDigest: null, approval: 'NONE', dataSource: null, effectiveFromMs: null, effectiveToMs: null, appliedAtMs: null, pendingEffectiveAtMs: null, pendingPlan: null, failure: null, equipmentIds: [], collector: { status: 'NOT_APPLICABLE' }, ruleVersions: [] }) }
const startupRelease = new ConfigReleaseService(startupRuntimeSink, { identity: new IdentityRepository() })
let startupPlanResult: Awaited<ReturnType<ConfigReleaseService['applyDuePlans']>> = { applied: [], failed: [], pending: [] }
try {
  startupPlanResult = await startupRelease.applyDuePlans(db, { at: startupAt, trigger: 'STARTUP' })
  for (const plan of startupPlanResult.applied) {
    console.log(`[forge-pulse] 启动时执行到期计划：${plan.configVersionId}（${plan.version}）已生效`)
  }
  for (const failure of startupPlanResult.failed) {
    console.error(`[forge-pulse] 启动时执行到期计划失败：${failure.configVersionId} ${failure.code} ${failure.message}`)
  }
} catch (err) {
  console.error(`[forge-pulse] 启动时执行到期计划异常（已隔离，不静默回退默认配置）：${String((err as Error)?.message ?? err)}`)
}

const restoredRow = await db.get<Record<string, unknown>>(
  `SELECT config_version_id, version, payload, content_digest, approved_by, approved_at_ms, effective_from_ms, effective_to_ms, data_source_mode, field_verified
     FROM config_version
    WHERE kind = 'plant' AND status = 'active'
      AND effective_from_ms IS NOT NULL AND effective_from_ms <= ?
      AND (effective_to_ms IS NULL OR effective_to_ms > ?)
    ORDER BY effective_from_ms DESC LIMIT 1`,
  [startupAt, startupAt],
)
const fallbackActiveRow = restoredRow
  ? undefined
  : await db.get<Record<string, unknown>>(
      `SELECT config_version_id, version, payload, content_digest, approved_by, approved_at_ms, effective_from_ms, effective_to_ms, data_source_mode, field_verified
         FROM config_version
        WHERE kind = 'plant' AND status = 'active'
        ORDER BY effective_from_ms DESC NULLS LAST, activated_at_ms DESC NULLS LAST LIMIT 1`,
    )
const effectiveRow = restoredRow ?? fallbackActiveRow
const pendingRow = startupPlanResult.pending[0] ?? undefined
const pendingInfo =
  pendingRow && pendingRow.effectiveFromMs !== null
    ? { configVersionId: pendingRow.configVersionId, version: pendingRow.version, effectiveFromMs: pendingRow.effectiveFromMs }
    : undefined
const restoredPlant = effectiveRow ? (JSON.parse(String(effectiveRow.payload)) as import('../../../src/models/domain/plantConfig').PlantConfig) : null

if (db.dialect === 'postgres' && !plantConfigPath && !restoredPlant) {
  // 正式库既没有生效配置版本、也没有显式配置包 → 拒绝启动，且**不写入任何预设设备**
  console.error(
    '[forge-pulse] 拒绝启动：PostgreSQL 上没有可用的正式配置。\n' +
      '  请任选其一：① 先发布并生效一个正式配置版本（配置治理流程）后重启；' +
      '② 显式提供 PLANT_CONFIG=<正式配置包路径>。\n' +
      '  不会在该库自动写入任何预设设备，也不存在演示模式旁路。',
  )
  await db.close()
  process.exit(1)
}
let configs
let declaredDataSource: { mode?: string; fieldVerified?: boolean; basis?: string } | null = null
let timelines: Record<string, import('../../../src/models/domain/plantConfig').RuleTimelineEntry[]> = {}
let replaySnapshot: ReturnType<typeof buildConfigSnapshot> = []
let replayConfigVersionId: string | null = null
if (restoredPlant && effectiveRow) {
  const compiled = compilePlant(restoredPlant, { at: Date.now() }) as { equipment: import('../../../src/models/domain/plantConfig').CompiledEquipment[] }
  await new PlantRepository(db).applyPlantConfig(restoredPlant, Date.now())
  configs = compiled.equipment.map((entry) => entry.config)
  timelines = Object.fromEntries(compiled.equipment.map((entry) => [entry.config.id, entry.ruleTimeline]))
  replaySnapshot = buildConfigSnapshot(compiled.equipment)
  replayConfigVersionId = String(effectiveRow.config_version_id)
  await repo.upsertEquipment(configs, Date.now())
  console.log(
    `[forge-pulse] 已从数据库恢复生效配置 ${String(effectiveRow.version)}（${String(effectiveRow.config_version_id)}）：` +
      `设备 ${configs.length} 台；生效区间 [${String(effectiveRow.effective_from_ms)}, ${effectiveRow.effective_to_ms ?? '∞'})；` +
      `审批 ${effectiveRow.approved_by === null ? 'LEGACY_UNVERIFIED（历史行，无审批证据）' : String(effectiveRow.approved_by)}` +
      (pendingRow ? `；已登记未来计划 ${pendingRow.configVersionId}（起点 ${pendingRow.effectiveFromMs}）` : ''),
  )
} else if (plantConfigPath) {
  let loaded
  try {
    loaded = loadPlant(plantConfigPath, Date.now())
  } catch (err) {
    // R02：生产配置编译失败必须阻断启动，不得"记录问题后继续运行"
    console.error(`[forge-pulse] 配置加载失败，拒绝启动：${String(err instanceof Error ? err.message : err)}`)
    await db.close()
    process.exit(1)
  }
  declaredDataSource = loaded.plant.dataSource ?? null
  const plantRepo = new PlantRepository(db)
  await plantRepo.applyPlantConfig(loaded.plant, Date.now())
  configs = loaded.equipment
  // F01：把编译结果里的规则时间线接入正式 IngestionService（历史周期按生效版本归属）
  timelines = Object.fromEntries(loaded.compiled.map((item) => [item.config.id, item.ruleTimeline]))
  // Replay 使用**编译结果快照**（不可变引用），不依赖可变的配置文件路径
  replaySnapshot = buildConfigSnapshot(loaded.compiled)
  replayConfigVersionId = loaded.plant.configVersion
  // 正式配置装载以配置包为真源（写库仅用于运行时投影，幂等不覆盖已发布配置）。
  await repo.upsertEquipment(configs, Date.now())
  console.log(
    `[forge-pulse] 已加载配置 ${loaded.plant.configVersion}（${plantConfigPath}）：设备 ${configs.length} 台` +
      (loaded.intentionalUnruled.length
        ? `；声明为仅采集（无规则）：${loaded.intentionalUnruled.join(',')}`
        : '') +
      `；规则时间线 ${Object.values(timelines).reduce((a, t) => a + t.length, 0)} 段`,
  )
} else {
  // 理论不可达：PostgreSQL 且无库内版本/无 PLANT_CONFIG 已在上面拒绝启动
  console.error('[forge-pulse] 拒绝启动：没有可用的正式配置（库内无生效版本且未提供 PLANT_CONFIG）')
  await db.close()
  process.exit(1)
}

const hub = new EventHub()
/**
 * P009 F09：影子任务入口（**默认关闭**）。
 * 仅当显式配置 `FORGEPULSE_PROCESS_SHADOW=1` 且给出设备白名单时启用；
 * 任何失败都在 ShadowQueue 内部隔离，不影响事实入库、legacy 派生与 API。
 */
const shadowWhitelist = (process.env.FORGEPULSE_PROCESS_SHADOW_EQUIPMENT ?? '')
  .split(',')
  .map((id) => id.trim())
  .filter((id) => id.length > 0)
const shadowEnabled = process.env.FORGEPULSE_PROCESS_SHADOW === '1' && shadowWhitelist.length > 0
const shadowQueue = shadowEnabled
  ? new ShadowQueue(db, {
      enabledEquipmentIds: shadowWhitelist,
      capacity: Number(process.env.FORGEPULSE_PROCESS_SHADOW_CAPACITY ?? 32),
      maxAttempts: Number(process.env.FORGEPULSE_PROCESS_SHADOW_MAX_ATTEMPTS ?? 3),
    })
  : null

if (shadowQueue) {
  /**
   * P009 启动恢复：从原始事实账本重建中断任务的输入并校验 digest/版本/检查点。
   * 异步执行、失败仅标记 NEEDS_ATTENTION 并写日志，不阻塞启动、不影响 Legacy。
   */
  void (async () => {
    try {
      // F12：按任务持久化的 eventIds 精确重取（窗口内新增事实属于新任务，不污染本任务）
      await shadowQueue.recoverOnStartup(async (job) => {
        const rows = await db.readOnly(async (ro) =>
          new Repository(ro).loadEvents({ equipmentId: job.equipmentId, from: job.from, to: job.to }),
        )
        return adaptEvents(rows)
      }, Date.now())
    } catch (err) {
      log().error('process.shadow.startup_recovery_failed', '启动恢复流程异常（已隔离）', {
        component: 'process',
        err,
      })
    }
  })()
}

const service = new IngestionService(repo, configs, {
  defaultCollectorId: 'collector-01',
  timelines,
  onPersisted: (events, info) => {
    hub.publish(events)
    void info
  },
  ...(shadowQueue
    ? {
        onFactsCommitted: async (info: { equipmentIds: readonly string[]; events: readonly EquipmentEvent[]; receivedAt: number }) => {
          for (const equipmentId of info.equipmentIds) {
            if (!shadowWhitelist.includes(equipmentId)) continue
            // F11：必须按设备过滤证据，避免把一批混合事实交给每台设备（跨设备混算）
            const ownEvents = info.events.filter((event) => event.equipmentId === equipmentId)
            if (ownEvents.length === 0) continue
            void ownEvents
            try {
              // P012/W1-R04：任务声明窗口为 [receivedAt-1h, receivedAt)，证据必须来自**该窗口的持久化事件**。
              // 此前只提交本批新事件（通常 1–2 条），导致 P009 收到"1 小时窗口 + 极少证据"→ 派生为空（job SUCCEEDED 但 derived=0）。
              const windowFrom = info.receivedAt - 60 * 60_000
              const windowTo = info.receivedAt
              const rows = await db.readOnly(async (ro) =>
                new Repository(ro).loadEvents({ equipmentId, from: windowFrom, to: windowTo }),
              )
              if (rows.length === 0) continue
              // P012/W1-R05：受信水位必须由**事件时间**决定，不能用接收时间（receivedAt 不能证明事件稳定）。
              // 本批已持久化事件的 max(observedAt) 即"事件时间水位"；迟到预算由执行策略 allowedLatenessMs 控制。
              const maxObservedAt = rows.reduce((max, row) => Math.max(max, Number(row.observedAt ?? row.ts ?? 0)), 0)
              const trustedWatermark = Number.isFinite(maxObservedAt) && maxObservedAt > 0 ? maxObservedAt : null
              await shadowQueue.submit({
                equipmentId,
                events: adaptEvents(rows),
                from: windowFrom,
                to: windowTo,
                evaluationAt: windowTo,
                watermark: trustedWatermark,
                now: windowTo,
              })
            } catch {
              // 影子失败隔离：不影响 ingest 与 legacy
            }
          }
        },
      }
    : {}),
})

/* ------------------------------------------------------------------ */
/* P010 W5-B7：业务能力（五类只读运营视图 + 正式生产计数确认）         */
/* ------------------------------------------------------------------ */

/**
 * 业务依赖装配（唯一装配点；HTTP 层只做适配，业务规则在 B5/B6 内）。
 *
 * 注意：计数映射来源是**数据库适配器**（迁移 014 的 `business_count_mapping`），
 * 因此生产环境未登记已批准映射时确认会被 fail-closed 拒绝（不会凭空生成正式产量）。
 */
const businessDigest = createNodeDigestProvider()
const businessFacts = new BusinessFactRepository(businessDigest)
const businessIdentity = new IdentityRepository({ facts: businessFacts })
const businessAudit = new BusinessAuditService()
const metricService = new MetricEvaluationService({
  facts: businessFacts,
  identity: businessIdentity,
  audit: businessAudit,
  digest: businessDigest,
})
/* ------------------------------------------------------------------ */
/* P011 W2：受控发布的运行宿主（内存交换 + Collector 运行配置投影）    */
/* ------------------------------------------------------------------ */
const runtimeHost: RuntimeHost = {
  swapRuntime(input) {
    // 同一数组对象被 HTTP 层与 IngestionService 共享 → 原位替换即可整体生效（原子交换）
    configs.splice(0, configs.length, ...input.configs)
    service.setRuntimeConfig(configs, input.timelines)
    replaySnapshot = input.replaySnapshot as ReturnType<typeof buildConfigSnapshot>
    replayConfigVersionId = input.replayConfigVersionId
  },
  writeCollectorArtifact(input) {
    return writeCollectorRuntimeArtifact(input.plant, {
      configVersionId: input.configVersionId,
      contentDigest: input.contentDigest,
    })
  },
}
let runtimeController: ConfigRuntimeController
/**
 * P011 W2-R02：**运行期调度必须使用绑定正式运行宿主的发布服务**。
 *
 * 之前 `onDue` 调用 `startupRelease`（其 sink 是启动阶段专用、只写数据库不碰内存），
 * 导致"数据库已 active、但 API 内存仍在跑旧规则"。现在：
 *  - 启动阶段（`startupRelease`）只负责持久化恢复；
 *  - 运行期定时到期走 `runtimeRelease` → `runtimeController.apply()`（内存交换 + Replay 快照 + Collector 运行配置）。
 */
const runtimeIdentity = new IdentityRepository()
// 惰性 sink：run 期发布服务始终代理到**已建立**的 ConfigRuntimeController（内存交换/诊断）
const lazyRuntimeSink: RuntimeConfigSink = {
  apply: (input) => runtimeController.apply(input),
  registerPlan: (plan) => runtimeController.registerPlan(plan),
  markApplyFailure: (code, detail) => runtimeController.markApplyFailure(code, detail),
  describeOutcome: () => runtimeController.describeOutcome(),
  describe: () => runtimeController.describe(),
}
const runtimeRelease = new ConfigReleaseService(lazyRuntimeSink, { identity: runtimeIdentity })
runtimeController = new ConfigRuntimeController({
  host: runtimeHost,
  onDue: async (at) => {
    // 到期执行：数据库事务（投影/状态/审计）+ 内存运行配置切换（同一发布服务）
    const result = await runtimeRelease.applyDuePlans(db, { at, trigger: 'TIMER' })
    const applied = result.applied[result.applied.length - 1]
    if (applied) {
      // 唯一判定实现：数据库状态 + 内存运行配置必须同时成立（不得只看 active）
      return describeDueOutcome({
        appliedConfigVersionId: applied.configVersionId,
        appliedVersion: applied.version,
        state: runtimeController.describe(),
      })
    }
    const failure = result.failed[0]
    if (failure) {
      runtimeController.markApplyFailure(failure.code, failure.message)
      return {
        status: 'FAILED',
        source: 'CONFIG_VERSION',
        configVersionId: failure.configVersionId,
        message: `${failure.code}: ${failure.message}`,
        collector: { status: 'NOT_APPLICABLE' },
      }
    }
    return { status: 'SKIPPED', source: 'CONFIG_VERSION', configVersionId: null, message: '无到期计划', collector: { status: 'NOT_APPLICABLE' } }
  },
})
runtimeControllerRef.describe = () => runtimeController.describe()
if (effectiveRow) {
  runtimeController.markRestored({
    configVersionId: String(effectiveRow.config_version_id),
    version: String(effectiveRow.version),
    contentDigest: effectiveRow.content_digest == null ? null : String(effectiveRow.content_digest),
    approval: effectiveRow.approved_by === null ? 'LEGACY_UNVERIFIED' : 'SIGNED',
    dataSource: restoredPlant
      ? {
          mode: (effectiveRow.data_source_mode ?? restoredPlant.dataSource?.mode ?? 'SIMULATION') as 'SIMULATION' | 'FIELD',
          fieldVerified: effectiveRow.field_verified === true || Number(effectiveRow.field_verified) === 1,
          basis: restoredPlant.dataSource?.basis ?? '从数据库生效配置版本恢复',
        }
      : null,
    effectiveFromMs: effectiveRow.effective_from_ms == null ? null : Number(effectiveRow.effective_from_ms),
    effectiveToMs: effectiveRow.effective_to_ms == null ? null : Number(effectiveRow.effective_to_ms),
    configs,
    collector: { status: 'NOT_APPLICABLE', message: '启动恢复：Collector 使用其启动参数中的配置（运行配置投影见 /api/v1/config/runtime）' },
  })
}
if (!effectiveRow) {
  // W5-R01：PLANT_CONFIG / Demo 启动时也必须登记运行来源，否则 /api/v1/config/runtime 会报 NONE
  runtimeController.markSource({
    source: plantConfigPath ? 'PLANT_CONFIG' : 'BUILTIN',
    configs,
    version: plantConfigPath ? replayConfigVersionId : 'builtin-start',
    // 配置包未带审批信息；内置起始配置没有审批证据 → UNSIGNED（不伪造 SIGNED）
    approval: 'UNSIGNED',
    dataSource: resolveDataSourceDeclaration({
      // 来源以**配置包声明**为准（不得因为"用了 PLANT_CONFIG"就宣称 FIELD）
      mode: plantConfigPath ? declaredDataSource?.mode : 'SIMULATION',
      fieldVerified: plantConfigPath ? (declaredDataSource?.fieldVerified ?? false) : false,
      basis: plantConfigPath
        ? (declaredDataSource?.basis ?? `PLANT_CONFIG 启动（${plantConfigPath}）`)
        : '内置起始配置（本地开发库，软件模拟输入，未现场验证）',
    }).declaration,
  })
}
if (pendingInfo && effectiveRow) {
  // R01-B：到期前重启 → 以旧版运行，并**重新建立**未来切换任务（旧定时器已随进程消失）
  runtimeController.schedulePlan(pendingInfo)
  console.log(
    `[forge-pulse] 已重新建立未来切换任务：${pendingInfo.configVersionId}（起点 ${pendingInfo.effectiveFromMs}）；到期前运行配置保持 ${String(effectiveRow.version)}`,
  )
}

// P012/W2-2：认证依赖必须在业务装配**之前**可用（业务路由通过 deps.auth 解析 Cookie 会话）
const authConfig = authHttpConfigFromEnv()
const authSessions = new SessionService({ identity: businessIdentity })
const business = {
  db,
  identity: businessIdentity,
  auth: { db, identity: businessIdentity, sessions: authSessions, config: authConfig, now: () => Date.now() },
  operations: new BusinessOperationsViewService({ facts: businessFacts }),
  cycles: new CycleConfirmationService({
    facts: businessFacts,
    identity: businessIdentity,
    audit: businessAudit,
    candidateSource: new ProcessDerivedCycleCandidateSource(),
    mappingSource: new SqlCountMappingSource({ digest: businessDigest }),
    digest: businessDigest,
  }),
  metrics: metricService,
  factEntry: new BusinessFactEntryService({ facts: businessFacts, identity: businessIdentity, audit: businessAudit, digest: businessDigest }),
  // P014：系统管理后台（用户/权限管理 + 管理审计查询），复用同一 Cookie 会话与 B3/B4
  admin: new AdminService({ identity: businessIdentity, sessions: authSessions, audit: businessAudit }),
  configWorkbench: new ConfigWorkbenchService({ identity: businessIdentity }),
  configRelease: runtimeRelease,
  configSimulation: new ConfigSimulationService({ identity: businessIdentity }),
  configRuntime: runtimeController,
  policyRelease: new PolicyReleaseService({ identity: businessIdentity, audit: businessAudit, facts: businessFacts }),
  // P012/W1：计数映射发布（复用既有 CountMappingService；仅发布，不做策略管理后台）
  countMappings: new CountMappingPublisher({ identity: businessIdentity, audit: businessAudit, digest: businessDigest }),
  // P012/W1：P009 工艺快照受控发布（复用既有 SnapshotStore；与配置发布解耦）
  processSnapshots: {
    publish: (snapshotDb: SqlDatabase, input: Parameters<SnapshotStore['publish']>[0]) =>
      new SnapshotStore(snapshotDb).publish(input),
    effectiveAt: (snapshotDb: SqlDatabase, equipmentId: string, at: number) =>
      new SnapshotStore(snapshotDb).effectiveAt(equipmentId, at),
  },
  integration: new IntegrationService({ identity: businessIdentity, facts: new BusinessFactEntryService({ identity: businessIdentity, audit: businessAudit, facts: businessFacts }) }),
  capabilityGateway: new CapabilityGateway({
    db,
    identity: businessIdentity,
    audit: businessAudit,
    metrics: metricService,
  }),
  replays: new MetricReplayService({
    facts: businessFacts,
    identity: businessIdentity,
    audit: businessAudit,
    metrics: metricService,
    digest: businessDigest,
  }),
}

const lifecycle = { readyForTraffic: true as boolean }
/**
 * P012/W2-2：正式装配认证依赖。
 * - `authHttpConfigFromEnv()` 在配置非法时**抛错**（拒绝启动），不做静默降级；
 * - 默认 `FORGEPULSE_COOKIE_AUTH` 未设置 → Cookie 认证关闭（auth 接口 503、业务侧拒绝会话凭据）；
 * - 复用现有 IdentityRepository 与 P010 RBAC，不新建权限体系。
 */
const api = createApiServer({
  repo,
  service,
  configs,
  hub,
  ingest: { token: ingestToken },
  port,
  host,
  db,
  // getter：停机时立即反映到 readiness（不重建 server）
  get readyForTraffic() {
    return lifecycle.readyForTraffic
  },
  replaySnapshotFactory: () => ({ configSnapshot: replaySnapshot, configVersionId: replayConfigVersionId }),
  business,
  auth: { db, identity: businessIdentity, sessions: authSessions, config: authConfig, now: () => Date.now() },
})
/**
 * P017：派生执行器随 API 生命周期启动/停止。
 *  - 任务来自数据库（事实事务内登记）→ 重启后自动继续，不依赖内存回调；
 *  - 停机时先停止执行器（等待进行中的一轮结束）再关连接池，避免半个事务被强行断连。
 */
const derivationWorker = new DerivationWorker(db, {
  getEquipment: () => ({ configs, timelines }),
  intervalMs: Number(process.env.FP_DERIVATION_INTERVAL_MS ?? 500),
  batchSize: Number(process.env.FP_DERIVATION_BATCH ?? 4),
})
if (process.env.FP_DERIVATION_WORKER !== '0') derivationWorker.start()

const actual = await api.listen()
logApi.info('lifecycle.started', 'API 已启动', {
  event: 'lifecycle.started',
  port: actual,
  dialect: 'postgres',
  deviceCount: configs.length,
})
// 只显示库名，不泄露连接凭据
const dbLabel = (() => {
  try {
    const url = new URL(dbTargetUsed)
    return `postgres ${url.hostname}:${url.port || 5432}/${url.pathname.replace(/^\//, '')}`
  } catch {
    return 'postgres (DATABASE_URL 无法解析)'
  }
})()
console.log(`[forge-pulse] API 已启动 http://${host}:${actual}  (db=${dbLabel})`)
console.log(`[forge-pulse] 写入接口：${ingestToken ? '已启用（Bearer Token）' : '已关闭（未设置 INGEST_TOKEN）'}`)
console.log(
  `[forge-pulse] 派生执行器：${process.env.FP_DERIVATION_WORKER === '0' ? '已禁用（FP_DERIVATION_WORKER=0）' : '运行中（数据库驱动，按设备增量推进）'}`,
)
console.log('[forge-pulse] 业务能力：/api/v1/business/capabilities（只读视图需 fact.read，正式确认需 cycle.confirm，OEE 评价需 metric.persist）')
console.log('[forge-pulse] AI-Ready 只读能力：GET /api/v1/capabilities 发现，POST /api/v1/capabilities/<id>:invoke 调用（READ_ONLY）')
console.log('[forge-pulse] 业务录入：POST /api/v1/business/facts（DRAFT）、/facts/<id>/{revise,confirm,reject}、GET /equipment/<id>/facts')
console.log('[forge-pulse] 配置工作台：POST /api/v1/config/validate、POST /api/v1/config/drafts、GET /api/v1/config/versions[/:id]')
console.log(
  '[forge-pulse] 配置受控发布：POST /api/v1/config/versions/<id>/{simulate,approve,activate,rollback}、GET /api/v1/config/runtime' +
    `（当前运行配置来源=${runtimeController.describe().source}）`,
)

let shuttingDown = false
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, async () => {
    if (shuttingDown) return
    shuttingDown = true
    // 生命周期：先摘掉 readiness，再关闭监听与连接池（不接收新请求）
    Object.assign(api, { readyForTraffic: false })
    lifecycle.readyForTraffic = false
    logApi.info('lifecycle.shutdown_begin', '开始优雅停机', {
      event: 'lifecycle.shutdown_begin',
      errorCode: 'LIFE_SHUTDOWN',
      signal,
    })
    try {
      await derivationWorker.stop()
      await api.close()
      await db.close()
      logApi.info('lifecycle.stopped', '已停止并关闭数据库连接', { event: 'lifecycle.stopped' })
    } catch (err) {
      logApi.error('lifecycle.shutdown_failed', '停机过程出错', {
        event: 'lifecycle.shutdown_failed',
        errorCode: 'LIFE_SERVICE_SHUTDOWN_FAILED' as never,
        err,
      })
    }
    process.exit(0)
  })
}
