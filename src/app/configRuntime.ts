/**
 * 配置运行态（`GET /api/v1/config/runtime`）的共享只读缓存。
 *
 * 用途：页面需要 `dataSource.mode / fieldVerified` 来说明"采集输入来源/现场验证"；
 * 该接口对无配置读权限的主体返回 403 —— 此时**不猜测**，返回 `null` 让界面显示"未知"。
 */
import { useEffect, useState } from 'react'
import { getConfigRuntime } from '../services/liveApi'

export interface ConfigDataSource {
  mode?: string
  fieldVerified?: boolean
  source?: string
}

export interface ConfigRuntimeSnapshot {
  dataSource: ConfigDataSource | null
  /** 'loading' | 'ok' | 'forbidden' | 'error' */
  status: 'loading' | 'ok' | 'forbidden' | 'error'
}

let cache: ConfigRuntimeSnapshot = { dataSource: null, status: 'loading' }
let pending: Promise<ConfigRuntimeSnapshot> | null = null
const listeners = new Set<(value: ConfigRuntimeSnapshot) => void>()

function publish(next: ConfigRuntimeSnapshot): void {
  cache = next
  for (const listener of listeners) listener(next)
}

export function useConfigRuntime(): ConfigRuntimeSnapshot {
  const [value, setValue] = useState<ConfigRuntimeSnapshot>(cache)
  useEffect(() => {
    listeners.add(setValue)
    if (pending === null && (cache.status === 'loading')) {
      pending = (async () => {
        const result = await getConfigRuntime('')
        const next: ConfigRuntimeSnapshot =
          result.status === 200
            ? { dataSource: (result.data?.runtime?.dataSource ?? null) as ConfigDataSource | null, status: 'ok' }
            : { dataSource: null, status: result.status === 403 ? 'forbidden' : 'error' }
        publish(next)
        return next
      })()
    }
    return () => {
      listeners.delete(setValue)
    }
  }, [])
  return value
}
