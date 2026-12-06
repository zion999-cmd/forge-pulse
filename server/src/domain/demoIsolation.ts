/**
 * P012 收官 · 演示库路径隔离（唯一实现，Demo 启动器与服务端门禁共用）
 *
 * 纪律：
 *  - 演示库必须是 `<root>/.data/demo/` 下的**规范化绝对路径**；
 *  - 拒绝路径穿越（`..`）、目录外路径、符号链接逃逸；
 *  - 判定依据是**真实路径 + 真实文件类型（SQLite 头）**，不是文件名里是否含 "demo"；
 *  - `--fresh` 清理前必须先验证路径，绝不删除目录外文件。
 */
import { closeSync, existsSync, mkdirSync, openSync, readSync, realpathSync, statSync, unlinkSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

export const DEMO_DB_DIR_SEGMENTS = ['.data', 'demo'] as const
export const DEMO_DB_DEFAULT = '.data/demo/factory-demo.sqlite'

export interface DemoPathResult {
  ok: boolean
  path?: string
  code?: 'DEMO_PATH_INVALID' | 'DEMO_PATH_OUTSIDE' | 'DEMO_PATH_SYMLINK_ESCAPE' | 'DEMO_PATH_NOT_SQLITE'
  message: string
}

function insideDir(parent: string, child: string): boolean {
  const rel = relative(parent, child)
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel) && !rel.startsWith(`..${sep}`)
}

/** 演示库根目录的规范化绝对路径（不存在则创建） */
export function demoDbDir(root: string): string {
  const dir = resolve(root, ...DEMO_DB_DIR_SEGMENTS)
  mkdirSync(dir, { recursive: true })
  return realpathSync(dir)
}

/**
 * 校验并规范化演示库路径。任何可疑情况都返回 ok:false，调用方必须拒绝启动/清理。
 */
export function resolveDemoDbPath(root: string, candidate: string = DEMO_DB_DEFAULT): DemoPathResult {
  if (typeof candidate !== 'string' || candidate.trim().length === 0) {
    return { ok: false, code: 'DEMO_PATH_INVALID', message: '演示库路径为空' }
  }
  if (candidate.includes('\0')) return { ok: false, code: 'DEMO_PATH_INVALID', message: '演示库路径包含非法字符' }

  // 先做词法检查：禁止任何 `..` 段（即使 resolve 后落在目录内也拒绝，避免歧义）
  const segments = candidate.replace(/\\/g, '/').split('/')
  if (segments.includes('..')) {
    return { ok: false, code: 'DEMO_PATH_OUTSIDE', message: `演示库路径包含路径穿越段 '..'（${candidate}）` }
  }

  const abs = resolve(root, candidate)
  const dir = demoDbDir(root)

  // 符号链接逃逸：父目录（若存在）的真实路径必须在演示目录内；用真实父目录规范化目标路径
  // （macOS 的 /var → /private/var 这类系统级符号链接也必须被正确归一，不能误判为逃逸）
  const parent = dirname(abs)
  // 先做词法包含判定（目录外 → OUTSIDE），再对存在目录做真实路径判定（逃逸 → SYMLINK_ESCAPE）
  const lexicallyInside = insideDir(dir, abs) || insideDir(resolve(root, ...DEMO_DB_DIR_SEGMENTS), abs)
  if (!lexicallyInside) {
    return { ok: false, code: 'DEMO_PATH_OUTSIDE', message: `演示库路径不在 .data/demo 内（${abs}）` }
  }
  let normalized = abs
  if (existsSync(parent)) {
    const realParent = realpathSync(parent)
    if (realParent !== dir && !insideDir(dir, realParent)) {
      return { ok: false, code: 'DEMO_PATH_SYMLINK_ESCAPE', message: `演示库父目录通过符号链接逃逸到演示目录外（${realParent}）` }
    }
    normalized = join(realParent, basename(abs))
  }
  if (!insideDir(dir, normalized) && normalized !== dir) {
    return { ok: false, code: 'DEMO_PATH_OUTSIDE', message: `演示库路径不在 .data/demo 内（${normalized}）` }
  }
  if (existsSync(normalized)) {
    const real = realpathSync(normalized)
    if (!insideDir(dir, real)) {
      return { ok: false, code: 'DEMO_PATH_SYMLINK_ESCAPE', message: `演示库文件是逃逸到演示目录外的符号链接（${real}）` }
    }
    if (!statSync(real).isFile()) {
      return { ok: false, code: 'DEMO_PATH_INVALID', message: `演示库路径不是普通文件（${real}）` }
    }
  }
  return { ok: true, path: normalized, message: 'ok' }
}

/** 真实文件类型判定（SQLite 文件头 16 字节），替代"扩展名即可信"的错误做法 */
export function isSqliteDatabaseFile(path: string): boolean {
  try {
    if (!existsSync(path) || !statSync(path).isFile() || statSync(path).size < 16) return false
    const fd = openSync(path, 'r')
    try {
      const header = Buffer.alloc(16)
      readSync(fd, header, 0, 16, 0)
      return header.toString('latin1') === 'SQLite format 3\u0000'
    } finally {
      closeSync(fd)
    }
  } catch {
    return false
  }
}

/**
 * `--fresh` 的安全清理：先验证路径（含符号链接检查），再删除受控演示库文件。
 * 任何校验失败 → 抛错，不删除任何文件。
 */
export function clearDemoDatabase(root: string, candidate: string = DEMO_DB_DEFAULT): { removed: string[] } {
  const resolved = resolveDemoDbPath(root, candidate)
  if (!resolved.ok || !resolved.path) throw new Error(`拒绝清理：${resolved.code} ${resolved.message}`)
  const base = resolved.path
  const dir = demoDbDir(root)

  // 阶段一：**完整校验**主库 / WAL / SHM 三个目标（任一不合格 → 抛错，一个文件都不删）
  const validated: string[] = []
  for (const path of [base, `${base}-wal`, `${base}-shm`]) {
    if (!existsSync(path)) continue
    const real = realpathSync(path)
    if (!insideDir(dir, real)) throw new Error(`拒绝清理：${path} 逃逸到演示目录外（${real}）`)
    if (!statSync(real).isFile()) throw new Error(`拒绝清理：${path} 不是普通文件`)
    if (!validated.includes(real)) validated.push(real)
  }

  // 阶段二：删除，且只删除阶段一校验通过的目标（校验目标与实际删除目标必须一致）
  const removed: string[] = []
  for (const real of validated) {
    const finalReal = realpathSync(real)
    if (finalReal !== real) throw new Error(`拒绝清理：删除目标在校验后发生变化（${real} → ${finalReal}）`)
    if (!insideDir(dir, finalReal)) throw new Error(`拒绝清理：删除目标逃逸到演示目录外（${finalReal}）`)
    unlinkSync(finalReal)
    removed.push(finalReal)
  }
  return { removed }
}
