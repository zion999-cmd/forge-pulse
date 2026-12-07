/**
 * P011 W2 · 运行配置应用（发布必须**真正影响运行**，而不是只改数据库状态）
 *
 * 三条纪律：
 *  1. **不虚报生效**：只有 `effective_from_ms <= 当前时刻` 才把新配置装入进程；
 *     未到生效时刻只登记 `PENDING_EFFECTIVE` 并按计划时刻应用（重启后同样按库内区间恢复）。
 *  2. **可观测**：`describe()` 返回当前运行配置来源、版本、摘要、生效区间、审批状态与各组件状态。
 *  3. **不假装热更新**：Collector 是独立进程、按启动时读取的配置文件采集 → 发布时生成
 *     **受控运行配置文件**（内容摘要可校验）并明确标注 `RELOAD_REQUIRED` + 重载命令；
 *     未重载前不宣称采集侧已生效。
 *
 * 本模块只做"把已发布的配置装进运行态"，不含审批/发布/回滚判定（见 `release.ts`）。
 */

import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { EquipmentConfig } from '../../../src/models/types'
import type { CompiledEquipment, PlantConfig, RuleTimelineEntry } from '../../../src/models/domain/plantConfig'
import type { DataSourceDeclaration } from '../../../src/models/domain/dataSource'
import { canonicalStringify } from '../../../src/models/process/canonical'

export type RuntimeSource = 'CONFIG_VERSION' | 'PLANT_CONFIG' | 'BUILTIN' | 'NONE'

export type CollectorRuntimeStatus = 'NOT_APPLICABLE' | 'RELOAD_REQUIRED' | 'APPLIED'

export interface CollectorRuntimeState {
  status: CollectorRuntimeStatus
  artifactPath?: string | null
  artifactDigest?: string | null
  reloadCommand?: string | null
  message?: string
}

export interface RuntimeApplyOutcome {
  status: 'APPLIED' | 'PENDING_EFFECTIVE' | 'FAILED' | 'SKIPPED'
  source: RuntimeSource
  configVersionId: string | null
  message: string
  collector: CollectorRuntimeState
}

export interface RuntimeConfigState {
  source: RuntimeSource
  configVersionId: string | null
  version: string | null
  contentDigest: string | null
  approval: 'SIGNED' | 'LEGACY_UNVERIFIED' | 'UNSIGNED' | 'NONE'
  dataSource: DataSourceDeclaration | null
  effectiveFromMs: number | null
  effectiveToMs: number | null
  appliedAtMs: number | null
  pendingEffectiveAtMs: number | null
  /** 待执行的未来发布计划（到期前运行配置保持不变） */
  pendingPlan: { configVersionId: string; version: string; effectiveFromMs: number } | null
  /** 到期切换失败诊断（可发现、可重试；不得虚报 APPLIED） */
  failure: { code: string; atMs: number; detail: string | null } | null
  equipmentIds: readonly string[]
  collector: CollectorRuntimeState
  /** 进程内已装载的规则版本（供证据比对） */
  ruleVersions: readonly { equipmentId: string; ruleVersion: string }[]
}

export interface RuntimeApplyInput {
  plant: PlantConfig
  compiled: { equipment: CompiledEquipment[] }
  configVersionId: string
  version: string
  contentDigest: string
  effectiveFromMs: number
  effectiveToMs: number | null
  approval: 'SIGNED' | 'LEGACY_UNVERIFIED' | 'UNSIGNED'
  dataSource: DataSourceDeclaration | null
  activationAt: number
  /** 显式判定：生效区间是否已开始（调用方按显式时刻计算，不在此读系统时间） */
  effectiveNow: boolean
}

/** 发布服务依赖的运行时出口（唯一实现：`ConfigRuntimeController`） */
export interface RuntimeConfigSink {
  apply(input: RuntimeApplyInput): Promise<RuntimeApplyOutcome>
  /** 登记未来发布计划（仅登记 + 建任务，**不切换运行配置**） */
  registerPlan(plan: { configVersionId: string; version: string; effectiveFromMs: number }): void
  /** 记录运行态失败诊断（数据库已切换但内存应用失败时必须显式可见） */
  markApplyFailure(code: string, detail: string): void
  describeOutcome(): RuntimeApplyOutcome
  describe(): RuntimeConfigState
}

/** 进程内配置宿主（api/index.ts 装配：同一批数组对象被 HTTP 层与 IngestionService 共享） */
export interface RuntimeHost {
  /** 用新配置替换运行态（内存交换，原子性由调用方保证：先持久化/投影，再交换） */
  swapRuntime(input: {
    configs: EquipmentConfig[]
    timelines: Record<string, RuleTimelineEntry[]>
    replaySnapshot: unknown[]
    replayConfigVersionId: string | null
  }): void
  /** 生成 Collector 运行配置文件（重载前不生效，状态显式标注） */
  writeCollectorArtifact(input: { plant: PlantConfig; configVersionId: string; contentDigest: string }): CollectorRuntimeState
}

export interface ConfigRuntimeControllerOptions {
  host: RuntimeHost
  /** 显式时钟（测试注入；默认 Date.now） */
  now?: () => number
  /** 调度器（测试注入；默认 setTimeout） */
  schedule?: (at: number, fn: () => void) => void
  /**
   * 到点执行回调（由装配层提供：在数据库事务内完成切换 + 投影 + 审计，再调用 apply()）。
   * 未提供时使用内存中的待生效输入直接应用（仅用于纯内存测试）。
   */
  onDue?: (at: number) => Promise<RuntimeApplyOutcome>
}

export class ConfigRuntimeController implements RuntimeConfigSink {
  private state: RuntimeConfigState = {
    source: 'NONE',
    configVersionId: null,
    version: null,
    contentDigest: null,
    approval: 'NONE',
    dataSource: null,
    effectiveFromMs: null,
    effectiveToMs: null,
    appliedAtMs: null,
    pendingEffectiveAtMs: null,
    pendingPlan: null,
    failure: null,
    equipmentIds: [],
    collector: { status: 'NOT_APPLICABLE' },
    ruleVersions: [],
  }
  private pending: { input: RuntimeApplyInput; applyAt: number } | null = null
  private readonly host: RuntimeHost
  private readonly now: () => number
  private readonly schedule: (at: number, fn: () => void) => void
  private readonly onDue: ((at: number) => Promise<RuntimeApplyOutcome>) | null

  constructor(options: ConfigRuntimeControllerOptions) {
    this.host = options.host
    this.now = options.now ?? (() => Date.now())
    this.onDue = options.onDue ?? null
    this.schedule =
      options.schedule ??
      ((at, fn) => {
        const delay = Math.max(0, at - this.now())
        const timer = setTimeout(fn, Math.min(delay, 2 ** 31 - 1))
        // 不要因为这个定时器阻止进程退出
        ;(timer as unknown as { unref?: () => void }).unref?.()
      })
  }

  async apply(input: RuntimeApplyInput): Promise<RuntimeApplyOutcome> {
    if (!input.effectiveNow) {
      // 未到生效时刻：登记待生效，运行配置保持原样（"未到生效时刻运行行为不变"）
      this.pending = { input, applyAt: input.effectiveFromMs }
      this.state = {
        ...this.state,
        pendingEffectiveAtMs: input.effectiveFromMs,
        pendingPlan: { configVersionId: input.configVersionId, version: input.version, effectiveFromMs: input.effectiveFromMs },
      }
      this.schedule(input.effectiveFromMs, () => {
        const pending = this.pending
        if (!pending) return
        this.pending = null
        void (async () => {
          if (this.onDue) {
            // 装配层负责：重复校验计划身份/摘要 → 事务内切换投影与状态 → 再调用 apply()
            const outcome = await this.onDue(this.now())
            if (outcome.status === 'APPLIED') return
            if (outcome.status === 'SKIPPED' && this.now() < pending.applyAt) {
              // 长延时定时器提前触发：重新排期，不得误报失败
              this.schedulePlan({ configVersionId: pending.input.configVersionId, version: pending.input.version, effectiveFromMs: pending.applyAt })
              return
            }
            this.state = {
              ...this.state,
              pendingEffectiveAtMs: null,
              failure: {
                code: outcome.status === 'PENDING_EFFECTIVE' ? 'CONFIG_NOT_EFFECTIVE_YET' : 'CONFIG_APPLY_FAILED',
                atMs: this.now(),
                detail: outcome.message,
              },
            }
            return
          }
          await this.apply({ ...pending.input, effectiveNow: true, activationAt: this.now() })
        })()
      })
      return {
        status: 'PENDING_EFFECTIVE',
        source: 'CONFIG_VERSION',
        configVersionId: input.configVersionId,
        message: `配置将在 ${input.effectiveFromMs} 生效；在此之前运行配置保持不变`,
        collector: { status: 'NOT_APPLICABLE', message: '未到生效时刻，未生成新的采集运行配置' },
      }
    }
    try {
      const configs = input.compiled.equipment.map((entry) => entry.config)
      const timelines: Record<string, RuleTimelineEntry[]> = {}
      for (const entry of input.compiled.equipment) {
        timelines[entry.config.id] = entry.ruleTimeline ?? [
          { from: 0, to: null, ruleVersionId: entry.config.rule.version, rule: entry.config.rule },
        ]
      }
      this.host.swapRuntime({
        configs,
        timelines,
        replaySnapshot: input.compiled.equipment.map((entry) => ({
          config: entry.config,
          ruleTimeline: entry.ruleTimeline ?? [],
        })),
        replayConfigVersionId: input.configVersionId,
      })
      const collector = this.host.writeCollectorArtifact({
        plant: input.plant,
        configVersionId: input.configVersionId,
        contentDigest: input.contentDigest,
      })
      this.state = {
        source: 'CONFIG_VERSION',
        configVersionId: input.configVersionId,
        version: input.version,
        contentDigest: input.contentDigest,
        approval: input.approval,
        dataSource: input.dataSource,
        effectiveFromMs: input.effectiveFromMs,
        effectiveToMs: input.effectiveToMs,
        appliedAtMs: this.now(),
        pendingEffectiveAtMs: null,
        pendingPlan: null,
        failure: null,
        equipmentIds: configs.map((config) => config.id),
        collector,
        ruleVersions: configs.map((config) => ({ equipmentId: config.id, ruleVersion: config.rule.version })),
      }
      return {
        status: 'APPLIED',
        source: 'CONFIG_VERSION',
        configVersionId: input.configVersionId,
        message: `运行配置已切换到 ${input.version}（内容摘要 ${input.contentDigest.slice(0, 12)}…）`,
        collector,
      }
    } catch (err) {
      const message = `运行配置应用失败：${err instanceof Error ? err.message : String(err)}`
      this.state = {
        ...this.state,
        pendingEffectiveAtMs: null,
        failure: { code: 'CONFIG_RUNTIME_APPLY_FAILED', atMs: this.now(), detail: message },
      }
      return { status: 'FAILED', source: 'CONFIG_VERSION', configVersionId: input.configVersionId, message, collector: { status: 'NOT_APPLICABLE' } }
    }
  }

  /** 启动/无发布时登记当前运行来源（PLANT_CONFIG / BUILTIN 内置起始配置） */
  markSource(input: {
    source: Exclude<RuntimeSource, 'CONFIG_VERSION' | 'NONE'>
    configs: readonly EquipmentConfig[]
    version: string | null
    approval: 'UNSIGNED' | 'LEGACY_UNVERIFIED'
    dataSource: DataSourceDeclaration | null
  }): void {
    this.state = {
      source: input.source,
      configVersionId: null,
      version: input.version,
      contentDigest: null,
      approval: input.approval,
      dataSource: input.dataSource,
      effectiveFromMs: null,
      effectiveToMs: null,
      appliedAtMs: this.now(),
      pendingEffectiveAtMs: null,
      pendingPlan: null,
      failure: null,
      equipmentIds: input.configs.map((config) => config.id),
      collector: { status: 'NOT_APPLICABLE' },
      ruleVersions: input.configs.map((config) => ({ equipmentId: config.id, ruleVersion: config.rule.version })),
    }
  }

  /** 启动恢复：库内生效版本已装入运行态（来源/摘要/区间/审批来自库内证据） */
  markRestored(input: {
    configVersionId: string
    version: string
    contentDigest: string | null
    approval: 'SIGNED' | 'LEGACY_UNVERIFIED' | 'UNSIGNED'
    dataSource: DataSourceDeclaration | null
    effectiveFromMs: number | null
    effectiveToMs: number | null
    configs: readonly EquipmentConfig[]
    collector?: CollectorRuntimeState
  }): void {
    this.state = {
      source: 'CONFIG_VERSION',
      configVersionId: input.configVersionId,
      version: input.version,
      contentDigest: input.contentDigest,
      approval: input.approval,
      dataSource: input.dataSource,
      effectiveFromMs: input.effectiveFromMs,
      effectiveToMs: input.effectiveToMs,
      appliedAtMs: this.now(),
      pendingEffectiveAtMs: null,
      pendingPlan: null,
      failure: null,
      equipmentIds: input.configs.map((config) => config.id),
      collector: input.collector ?? { status: 'NOT_APPLICABLE' },
      ruleVersions: input.configs.map((config) => ({ equipmentId: config.id, ruleVersion: config.rule.version })),
    }
  }

  /** 启动时存在"尚未到生效时刻"的版本：登记待生效时间（不改变当前运行配置） */
  notePendingEffective(at: number, plan?: { configVersionId: string; version: string; effectiveFromMs: number }): void {
    this.state = { ...this.state, pendingEffectiveAtMs: at, ...(plan ? { pendingPlan: plan } : {}) }
  }

  /** 登记未来发布计划：只记录待生效状态并建立切换任务，不改变当前运行配置 */
  registerPlan(plan: { configVersionId: string; version: string; effectiveFromMs: number }): void {
    this.schedulePlan(plan)
  }

  /** 为已存在的未来计划**重新建立切换任务**（重启后恢复调度；不改变当前运行配置） */
  schedulePlan(plan: { configVersionId: string; version: string; effectiveFromMs: number }): void {
    this.state = { ...this.state, pendingEffectiveAtMs: plan.effectiveFromMs, pendingPlan: plan, failure: null }
    this.pending = null
    this.schedule(plan.effectiveFromMs, () => {
      void (async () => {
        if (!this.onDue) return
        const outcome = await this.onDue(this.now())
        if (outcome.status === 'APPLIED') return
        if (outcome.status === 'SKIPPED' && this.now() < plan.effectiveFromMs) {
          // 提前触发（定时器上限）：重新排期，不回退也不误报失败
          this.schedulePlan(plan)
          return
        }
        this.state = {
          ...this.state,
          pendingEffectiveAtMs: null,
          failure: {
            code: outcome.status === 'SKIPPED' ? 'CONFIG_SCHEDULE_MISSED' : 'CONFIG_APPLY_FAILED',
            atMs: this.now(),
            detail: outcome.message,
          },
        }
      })()
    })
  }

  /** 到期切换失败：保留诊断（不虚报 APPLIED，运行配置保持旧版） */
  markApplyFailure(code: string, detail: string): void {
    this.state = { ...this.state, pendingEffectiveAtMs: null, failure: { code, atMs: this.now(), detail } }
  }

  describe(): RuntimeConfigState {
    return this.state
  }

  describeOutcome(): RuntimeApplyOutcome {
    return {
      status: this.state.source === 'CONFIG_VERSION' ? 'APPLIED' : 'SKIPPED',
      source: this.state.source,
      configVersionId: this.state.configVersionId,
      message:
        this.state.source === 'CONFIG_VERSION'
          ? `当前运行配置 ${this.state.version}（${this.state.configVersionId}）`
          : `当前运行配置来源 ${this.state.source}`,
      collector: this.state.collector,
    }
  }
}

/**
 * P011 W2-R02：**到期执行的运行态判定**（唯一的判定实现，供装配层调用）。
 *
 * 不得仅依据数据库 `active` 状态宣称 APPLIED：必须确认内存运行配置确实已指向该版本且无失败诊断。
 */
export function describeDueOutcome(input: {
  appliedConfigVersionId: string
  appliedVersion: string
  state: RuntimeConfigState
}): RuntimeApplyOutcome {
  const appliedToMemory =
    input.state.configVersionId === input.appliedConfigVersionId && input.state.failure === null
  return {
    status: appliedToMemory ? 'APPLIED' : 'FAILED',
    source: 'CONFIG_VERSION',
    configVersionId: input.appliedConfigVersionId,
    message: appliedToMemory
      ? `到期计划已生效并装入运行配置：${input.appliedVersion}`
      : `数据库已切换 ${input.appliedConfigVersionId}，但内存运行配置未生效：` +
        `${input.state.failure?.detail ?? input.state.failure?.code ?? '运行配置未指向该版本'}`,
    collector: input.state.collector,
  }
}

/* ------------------------------------------------------------------ */
/* Collector 运行配置文件派生（只做投影，不实现第二套采集逻辑）        */
/* ------------------------------------------------------------------ */

export interface CollectorDeviceArtifact {
  equipmentId: string
  host: string
  port: number
  unitId: number
  pollIntervalMs: number
  timeoutMs: number
  failureThreshold: number
  points: { pointId: string; channel: string; registerType: string; address: number; activeLevel: number; debounceMs: number }[]
}

/**
 * 从 `PlantConfig` 派生 Collector 设备清单：
 * equipment → signalBinds(point) → channel → endpoint。
 * 未绑定点位的设备不进入采集配置（不臆造端点）。
 */
export function deriveCollectorDevices(plant: PlantConfig): { devices: CollectorDeviceArtifact[]; skipped: string[] } {
  const channelById = new Map(plant.channels.map((entry) => [entry.channelId, entry]))
  const endpointById = new Map(plant.endpoints.map((entry) => [entry.endpointId, entry]))
  const pointById = new Map(plant.points.map((entry) => [entry.pointId, entry]))
  const bindingByPoint = new Map(plant.bindings.map((entry) => [entry.pointId, entry]))
  const devices: CollectorDeviceArtifact[] = []
  const skipped: string[] = []
  for (const equipment of plant.equipment) {
    const ownPoints = plant.points.filter((point) => point.equipmentId === equipment.equipmentId)
    const bound = ownPoints
      .map((point) => {
        const binding = bindingByPoint.get(point.pointId)
        if (!binding) return null
        const channel = channelById.get(binding.channelId)
        if (!channel) return null
        const endpoint = endpointById.get(channel.endpointId)
        if (!endpoint) return null
        return { point: pointById.get(point.pointId) ?? point, channel, endpoint }
      })
      .filter((entry): entry is { point: (typeof ownPoints)[number]; channel: (typeof plant.channels)[number]; endpoint: (typeof plant.endpoints)[number] } => entry !== null)
    if (bound.length === 0) {
      skipped.push(equipment.equipmentId)
      continue
    }
    const endpoint = bound[0].endpoint
    devices.push({
      equipmentId: equipment.equipmentId,
      host: endpoint.host,
      port: endpoint.port,
      unitId: endpoint.unitId,
      pollIntervalMs: endpoint.pollIntervalMs,
      timeoutMs: endpoint.timeoutMs,
      failureThreshold: 3,
      points: bound.map((entry) => ({
        pointId: entry.point.pointId,
        channel: entry.point.code,
        registerType: entry.channel.registerType,
        address: entry.channel.address,
        activeLevel: entry.channel.activeLevel,
        debounceMs: entry.channel.debounceMs,
      })),
    })
  }
  return { devices, skipped }
}

export interface WriteCollectorArtifactOptions {
  rootDir?: string
  artifactPath?: string
  ingestUrl?: string
  ingestToken?: string
  queuePath?: string
  collectorId?: string
}

/**
 * 写 Collector 运行配置文件（**受控重载**：内容摘要可校验，重启/重载后采集端即按新配置工作）。
 * 返回的状态明确为 `RELOAD_REQUIRED` —— 未重载前不宣称采集侧已生效。
 */
export function writeCollectorRuntimeArtifact(
  plant: PlantConfig,
  input: { configVersionId: string; contentDigest: string },
  options: WriteCollectorArtifactOptions = {},
): CollectorRuntimeState {
  const root = options.rootDir ?? process.cwd()
  const artifactPath = resolve(
    root,
    options.artifactPath ?? process.env.FORGEPULSE_COLLECTOR_RUNTIME_PATH ?? '.data/collector-runtime.json',
  )
  const { devices, skipped } = deriveCollectorDevices(plant)
  const collectorId = options.collectorId ?? plant.collectors[0]?.collectorId ?? 'collector-01'
  const artifact = {
    collectorId,
    ingestUrl: options.ingestUrl ?? process.env.FORGEPULSE_INGEST_URL ?? `http://127.0.0.1:${process.env.PORT ?? 8090}/api/v1/ingest`,
    ingestToken: options.ingestToken ?? process.env.INGEST_TOKEN ?? '',
    flushIntervalMs: 400,
    maxBatchSize: 200,
    retry: { maxAttempts: 5, baseDelayMs: 200, maxDelayMs: 3000 },
    queue: { path: options.queuePath ?? resolve(root, '.data/collector-queue.json'), maxEvents: 5000, overflow: 'drop-oldest' },
    devices,
    // 运行配置证据（Collector 会忽略未知字段；此处用于人工/自动化校验）
    forgepulse: {
      configVersionId: input.configVersionId,
      contentDigest: input.contentDigest,
      generatedAtMs: Date.now(),
      devicesSkippedNoEndpoint: skipped,
    },
  }
  const body = JSON.stringify(artifact, null, 2)
  mkdirSync(dirname(artifactPath), { recursive: true })
  writeFileSync(artifactPath, body, 'utf8')
  const digest = createHash('sha256').update(canonicalStringify(artifact)).digest('hex')
  return {
    status: 'RELOAD_REQUIRED',
    artifactPath,
    artifactDigest: digest,
    reloadCommand: `npm run collector -- ${artifactPath}`,
    message: `已生成采集运行配置（摘要 ${digest.slice(0, 12)}…）：Collector 为独立进程，需执行重载命令后才按新配置采集`,
  }
}
