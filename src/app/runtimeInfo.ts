/**
 * 运行时信息（数据源指纹）：由 `scripts/start.sh` 写入 `dist/fp-runtime.json`，页面启动时读取。
 *
 * 用途（P012 UI 一致性整改）：
 *  - 让界面能**分别**说明"数据库来源"、"采集输入来源"、"是否经过现场验证"，
 *    不再因为连的是 PostgreSQL 就声称数据来自真实 PLC，也不再因为用了模拟从站就把正式 API 数据统称"演示数据"。
 *  - 读取失败时保持"未知"，绝不猜测（fail-closed 展示）。
 */
import { useEffect, useState } from 'react'

export interface RuntimeInfo {
  apiBase: string
  dbKind: string
  dbTarget: string
  loaded: boolean
}

const EMPTY: RuntimeInfo = { apiBase: '', dbKind: '', dbTarget: '', loaded: false }

let cache: RuntimeInfo = EMPTY
let pending: Promise<RuntimeInfo> | null = null
const listeners = new Set<(info: RuntimeInfo) => void>()

function publish(info: RuntimeInfo): void {
  cache = info
  for (const listener of listeners) listener(info)
}

export function getRuntimeInfo(): RuntimeInfo {
  return cache
}

export function loadRuntimeInfo(): Promise<RuntimeInfo> {
  if (pending !== null) return pending
  pending = (async () => {
    try {
      const response = await fetch('/fp-runtime.json', { cache: 'no-store' })
      if (!response.ok) return cache
      const body = (await response.json()) as { apiBase?: unknown; dbKind?: unknown; dbTarget?: unknown }
      const info: RuntimeInfo = {
        apiBase: typeof body.apiBase === 'string' ? body.apiBase : '',
        dbKind: typeof body.dbKind === 'string' ? body.dbKind : '',
        dbTarget: typeof body.dbTarget === 'string' ? body.dbTarget : '',
        loaded: true,
      }
      publish(info)
      return info
    } catch {
      return cache
    }
  })()
  return pending
}

export function useRuntimeInfo(): RuntimeInfo {
  const [info, setInfo] = useState<RuntimeInfo>(cache)
  useEffect(() => {
    listeners.add(setInfo)
    if (!cache.loaded) void loadRuntimeInfo()
    return () => {
      listeners.delete(setInfo)
    }
  }, [])
  return info
}

/** 数据库来源的可读标签（只显示类型与库名，不显示凭据） */
export function dbLabel(info: RuntimeInfo): string {
  if (!info.loaded) return '数据库：未知'
  if (info.dbKind === 'PostgreSQL') {
    const name = info.dbTarget.replace(/^PostgreSQL\s*/i, '').replace(/（.*$/, '').trim()
    return `数据库：PostgreSQL${name ? ` ${name}` : ''}`
  }
  if (info.dbKind === 'SQLite') {
    const name = info.dbTarget.replace(/^SQLite\s*/i, '').replace(/（.*$/, '').trim()
    return `数据库：SQLite 本地开发${name ? ` ${name}` : ''}`
  }
  return '数据库：未知'
}
