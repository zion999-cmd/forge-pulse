/**
 * 数据来源说明（三个独立概念，不合并成一个"演示/正式"标签）
 *
 *  1. **数据库来源**：PostgreSQL（正式库）还是 SQLite（本地开发库）—— 来自运行时配置 `fp-runtime.json`；
 *  2. **采集输入来源**：模拟从站（软件模拟 PLC）还是真实设备 —— 来自配置运行态 `dataSource.mode` / Provider 状态；
 *  3. **现场验证**：是否经过现场核实 —— 来自配置运行态 `fieldVerified`。
 *
 * 纪律：任一未知即显示"未知"，不因为连的是 PostgreSQL 就声称数据来自真实 PLC，
 * 也不因为使用模拟从站就把来自正式 API 的数据统称"演示数据"（旧称法已废弃）。
 */
import { Badge } from '../ui'
import { dbLabel, useRuntimeInfo } from '../../app/runtimeInfo'
import { useSnapshot } from '../../app/store'

interface ConfigDataSourceLike {
  mode?: string
  fieldVerified?: boolean
  source?: string
}

export function DataSourceChips({
  dataSource,
  compact = false,
}: {
  /** 配置运行态的 dataSource（`GET /api/v1/config/runtime` 或本地配置）；不可用时传 null */
  dataSource?: ConfigDataSourceLike | null
  compact?: boolean
}) {
  const runtime = useRuntimeInfo()
  const snapshot = useSnapshot()
  const providerLive = snapshot.mode === 'live'

  const db = dbLabel(runtime)
  const dbTone: 'ok' | 'warn' | 'muted' = runtime.dbKind === 'PostgreSQL' ? 'ok' : runtime.dbKind === 'SQLite' ? 'warn' : 'muted'

  const mode = dataSource?.mode
  const inputLabel = mode === 'FIELD' ? '采集输入：现场设备' : mode === 'SIMULATION' ? '采集输入：模拟从站' : providerLive ? '采集输入：未知（未读取到运行配置）' : '采集输入：Mock Provider'
  const inputTone: 'ok' | 'warn' | 'muted' = mode === 'FIELD' ? 'ok' : mode === 'SIMULATION' || !providerLive ? 'warn' : 'muted'

  const verified = dataSource?.fieldVerified === true
  const verifiedLabel = dataSource === null || dataSource === undefined ? '现场验证：未知' : verified ? '现场验证：已核实' : '现场验证：未核实'

  if (compact) {
    return (
      <div className="flex flex-wrap items-center gap-1.5" data-testid="data-source-chips">
        <Badge tone={dbTone}>{db}</Badge>
        <Badge tone={inputTone}>{inputLabel}</Badge>
        <Badge tone={verified ? 'ok' : 'warn'}>{verifiedLabel}</Badge>
      </div>
    )
  }

  return (
    <div className="flex flex-wrap items-center gap-1.5" data-testid="data-source-chips">
      <Badge tone={dbTone}>{db}</Badge>
      <Badge tone={inputTone}>{inputLabel}</Badge>
      <Badge tone={verified ? 'ok' : 'warn'}>{verifiedLabel}</Badge>
      <span className="text-[10.5px] text-muted">指标数值一律来自服务端正式 API（此处仅标注来源与验证状态）</span>
    </div>
  )
}
