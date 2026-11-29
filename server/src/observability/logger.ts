import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import pino, { type Logger as PinoLogger } from 'pino'
import { describeError, type ErrorCode } from './errors'

/**
 * 统一结构化日志（P005.3 工作包 A）
 *
 * 设计要点：
 *  - 使用成熟实现 pino，不自建日志框架；
 *  - 统一基础字段：timestamp/level/service/component/event/msg/errorCode/requestId/traceId/durationMs；
 *  - 关联上下文（requestId/traceId/equipmentId/batchId…）通过 AsyncLocalStorage 自动注入；
 *  - 敏感字段强制脱敏（authorization/cookie/password/连接串/令牌）；
 *  - 默认 JSON Lines 输出到 stdout（Collector/API 一致），由外部服务管理器负责轮转；
 *  - 采集端在无网络时仍可把有限诊断写入本地文件（见 `createFileSink`）。
 *
 * 业务事实（SignalEvent 等）永远进 Event Ledger，绝不写进日志。
 */

export interface LogContext {
  requestId?: string
  traceId?: string
  service?: string
  component?: string
  factoryId?: string
  lineId?: string
  equipmentId?: string
  pointId?: string
  collectorId?: string
  endpointId?: string
  batchId?: string
  eventId?: string
  ruleVersionId?: string
  configVersionId?: string
  replayId?: string
  [key: string]: unknown
}

const contextStore = new AsyncLocalStorage<LogContext>()

/** 在当前异步上下文运行（requestId/traceId 等会自动进入每条日志） */
export function runWithContext<T>(context: LogContext, fn: () => T): T {
  const merged = { ...contextStore.getStore(), ...context }
  return contextStore.run(merged, fn)
}

export function currentContext(): LogContext {
  return contextStore.getStore() ?? {}
}

export function newId(prefix: string): string {
  return `${prefix}-${randomUUID()}`
}

const REDACT_PATHS = [
  'password',
  'passwd',
  'secret',
  'token',
  'authorization',
  'cookie',
  'apiKey',
  'api_key',
  'connectionString',
  'databaseUrl',
  'DATABASE_URL',
  'INGEST_TOKEN',
  'req.headers.authorization',
  'req.headers.cookie',
  'headers.authorization',
  'headers.cookie',
  '*.password',
  '*.token',
  '*.authorization',
  '*.connectionString',
]

export type ServiceName = 'api' | 'collector' | 'replay' | 'cli' | 'test'

export interface LoggerOptions {
  service: ServiceName
  level?: string
  /** 额外输出目标（如采集端本地诊断文件）；默认 stdout */
  destination?: { write(line: string): void }
  /** 测试用：把所有日志收集到数组而不是 stdout */
  collect?: (line: string) => void
  base?: Record<string, unknown>
}

export interface Logger {
  debug(event: string, msg?: string, fields?: LogContext): void
  info(event: string, msg?: string, fields?: LogContext): void
  warn(event: string, msg?: string, fields?: LogContext): void
  error(event: string, msg: string, fields?: LogContext & { err?: unknown; errorCode?: ErrorCode }): void
  child(fields: LogContext): Logger
  /** 计时：返回 stop()，写入一条带 durationMs 的日志 */
  time(event: string, fields?: LogContext): (msg?: string, extra?: LogContext) => number
  raw(): PinoLogger
}

function redactLine(line: string): string {
  // 双保险：即便调用方误把敏感值放进 message，也在此处抹掉（保持 JSON 合法）
  return line
    .replace(/(postgres(?:ql)?:\/\/)[^\s"\\]*/gi, '$1[redacted-db-url]')
    .replace(/("(?:token|password|authorization|apiKey|api_key)"\s*:\s*)"(?:[^"\\]|\\.)*"/gi, '$1"[redacted]"')
}

export function createLogger(options: LoggerOptions): Logger {
  const base = {
    service: options.service,
    ...options.base,
  }

  const target = options.collect
    ? {
        write: (line: string) => options.collect!(redactLine(line)),
      }
    : options.destination
      ? { write: (line: string) => options.destination!.write(redactLine(line)) }
      : pino.destination({ dest: 1, sync: true })

  const pinoLogger = pino(
    {
      level: options.level ?? process.env.LOG_LEVEL ?? 'info',
      base: undefined, // 由我们自己写 service/component，避免 pino 默认 hostname/pid 噪声
      timestamp: pino.stdTimeFunctions.isoTime,
      redact: { paths: REDACT_PATHS, censor: '[redacted]' },
      formatters: {
        level: (label) => ({ level: label }),
      },
      mixin() {
        const ctx = contextStore.getStore()
        return { service: options.service, ...(ctx ?? {}) }
      },
    },
    target,
  )

  function wrap(instance: PinoLogger, bindings: LogContext): Logger {
    const child = instance.child(bindings)
    normalizeBase(child, base)
    return makeLogger(child)
  }

  function normalizeBase(instance: PinoLogger, defaults: Record<string, unknown>): void {
    void defaults
    void instance
  }

  function makeLogger(instance: PinoLogger): Logger {
    return {
      debug: (event, msg, fields) => instance.debug({ ...fields, event }, msg ?? event),
      info: (event, msg, fields) => instance.info({ ...fields, event }, msg ?? event),
      warn: (event, msg, fields) => instance.warn({ ...fields, event }, msg ?? event),
      error: (event, msg, fields) => {
        const { err, errorCode, ...rest } = fields ?? {}
        const meta = describeErrorFields(errorCode, err)
        instance.error({ ...rest, ...meta, event }, msg)
      },
      child: (fields) => wrap(instance, fields),
      time: (event, fields) => {
        const startedAt = process.hrtime.bigint()
        return (msg, extra) => {
          const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6
          instance.info({ ...fields, ...extra, event, durationMs: Math.round(durationMs * 1000) / 1000 }, msg ?? event)
          return durationMs
        }
      },
      raw: () => instance,
    }
  }

  return makeLogger(pinoLogger)
}

function describeErrorFields(errorCode: ErrorCode | undefined, err: unknown): Record<string, unknown> {
  if (!errorCode && !err) return {}
  const definition = errorCode ? describeError(errorCode) : undefined
  return {
    errorCode,
    retryable: definition?.retryable,
    affectsData: definition?.affectsData,
    needsHuman: definition?.needsHuman,
    errorDomain: definition?.domain,
    err: err instanceof Error ? { message: err.message, name: err.name } : err ? String(err) : undefined,
  }
}

/**
 * 采集端本地诊断日志：日志文件与事件队列分离，容量有界（超出后按行丢弃最旧）。
 * 仅用于无网络时保留有限诊断信息，不作为业务事实来源。
 */
export function createBoundedFileSink(path: string, maxLines = 5000): { write(line: string): void; lines(): number } {
  // 延迟 require，避免浏览器端打包副作用
  const fs = require('node:fs') as typeof import('node:fs')
  const buffer: string[] = []
  let pending = ''

  return {
    write(line: string) {
      buffer.push(line.endsWith('\n') ? line : `${line}\n`)
      if (buffer.length > maxLines) buffer.splice(0, buffer.length - maxLines)
      pending = line
      if (buffer.length % 50 === 0) {
        try {
          fs.writeFileSync(path, buffer.join(''), 'utf8')
        } catch {
          /* 本地诊断写失败不影响采集主流程 */
        }
      }
    },
    lines: () => buffer.length + (pending ? 1 : 0),
  }
}

/** 默认日志器（可在启动时用 `setRootLogger` 替换） */
let rootLogger: Logger = createLogger({ service: 'api' })

export function setRootLogger(logger: Logger): void {
  rootLogger = logger
}

export function getRootLogger(): Logger {
  return rootLogger
}

export function log(): Logger {
  return rootLogger
}
