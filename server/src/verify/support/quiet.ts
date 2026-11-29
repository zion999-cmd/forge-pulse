import { createLogger, setRootLogger } from '../../observability/logger'

/**
 * 验证脚本默认静默运行日志（避免结构化日志淹没 PASS/FAIL 证据）。
 * 需要断言日志的用例（如 P005.3 O1/O2）会在用例内部临时替换 logger。
 */
export function silenceVerifyLogs(service: 'test' = 'test'): void {
  setRootLogger(createLogger({ service, level: 'silent' }))
}
