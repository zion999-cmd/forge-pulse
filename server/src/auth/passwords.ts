/**
 * P012 / W2-2 · 平台账号密码凭据（scrypt）
 *
 * 安全约束（不得放宽）：
 *  - 只用 Node 标准库 `crypto.scryptSync`（无新依赖），**禁止明文/普通 SHA-256 直存**；
 *  - 每用户唯一随机盐（32B CSPRNG），参数随行保存（便于将来升级 N/r/p 而不失效旧记录）；
 *  - 校验用 `timingSafeEqual`（常数时间）；
 *  - 密码长度与资源参数有上限，避免 scrypt 被用作 DoS 放大器；
 *  - **密码与其派生值不进入任何日志/审计 detail**。
 */
import { randomBytes, scrypt, scryptSync, timingSafeEqual } from 'node:crypto'

export interface ScryptParams {
  N: number
  r: number
  p: number
  keyLen: number
}

/** 受控参数：N=2^14（约 16MB 内存）、r=8、p=1、keyLen=64 —— OWASP 常用下限区间 */
export const DEFAULT_SCRYPT_PARAMS: ScryptParams = { N: 16_384, r: 8, p: 1, keyLen: 64 }
export const MIN_PASSWORD_LENGTH = 12
export const MAX_PASSWORD_LENGTH = 256

export interface PasswordHashRecord {
  algorithm: 'scrypt'
  params: ScryptParams
  salt: string
  hash: string
}

export class PasswordPolicyError extends Error {
  constructor(
    readonly code: 'PASSWORD_TOO_SHORT' | 'PASSWORD_TOO_LONG' | 'PASSWORD_INVALID' | 'PASSWORD_PARAMS_INVALID',
    message: string,
  ) {
    super(message)
    this.name = 'PasswordPolicyError'
  }
}

function assertParams(params: ScryptParams): void {
  const valid =
    Number.isInteger(params.N) &&
    Number.isInteger(params.r) &&
    Number.isInteger(params.p) &&
    Number.isInteger(params.keyLen) &&
    params.N >= 1_024 &&
    params.N <= 1_048_576 &&
    params.N % 2 === 0 &&
    params.r >= 1 &&
    params.r <= 32 &&
    params.p >= 1 &&
    params.p <= 16 &&
    params.keyLen >= 32 &&
    params.keyLen <= 128 &&
    // N 必须是 2 的幂（scrypt 要求），且 N*r 受内存预算约束（默认上限 512MiB）
    (params.N & (params.N - 1)) === 0 &&
    params.N * params.r <= MAX_N_TIMES_R
  if (!valid) throw new PasswordPolicyError('PASSWORD_PARAMS_INVALID', 'scrypt 参数越界（N/r/p/keyLen/内存预算超出受控区间）')
}

/** 内存预算上限：N * r * 128 字节 ≤ 512MiB（N=2^20, r=32 即触顶，禁止更大组合） */
const MAX_N_TIMES_R = (512 * 1024 * 1024) / 128

/* ---------------- 异步路径（禁止在 HTTP 事件循环上阻塞） ---------------- */

/**
 * 有界并发：scrypt 是 CPU/内存密集操作，必须限制同时在算的请求数，
 * 避免少量并发登录拖垮服务（DoS 放大器）。
 */
const MAX_CONCURRENT_SCRYPT = Number(process.env.FORGEPULSE_SCRYPT_CONCURRENCY ?? 2)
const MAX_QUEUED_SCRYPT = Number(process.env.FORGEPULSE_SCRYPT_QUEUE ?? 32)
let running = 0
const waiters: Array<{ resolve: () => void }> = []

export class ScryptSaturatedError extends Error {
  constructor() {
    super('密码校验繁忙（有界并发队列已满）')
    this.name = 'ScryptSaturatedError'
  }
}

async function acquire(): Promise<void> {
  // 名额移交：等待者被唤醒时**直接继承名额**（running 保持不变），
  // 避免"先 decrement 再 increment"的窗口里被第三方超发 → running > maxConcurrent。
  if (running < MAX_CONCURRENT_SCRYPT) {
    running += 1
    return
  }
  if (waiters.length >= MAX_QUEUED_SCRYPT) throw new ScryptSaturatedError()
  await new Promise<void>((resolve) => waiters.push({ resolve }))
}

function release(): void {
  const next = waiters.shift()
  if (next) {
    // 名额移交给等待者：running 不减，等待者继续持有该名额
    next.resolve()
    return
  }
  running -= 1
}

/** 执行体：无论成功/失败/抛出，名额都必须归还（异常不泄漏名额） */
async function withSlot<T>(fn: () => Promise<T>): Promise<T> {
  await acquire()
  try {
    return await fn()
  } finally {
    release()
  }
}

function scryptAsync(password: string, salt: Buffer, params: ScryptParams): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(
      password,
      salt,
      params.keyLen,
      { N: params.N, r: params.r, p: params.p, maxmem: 256 * 1024 * 1024 },
      (err, derived) => (err ? reject(err) : resolve(derived)),
    )
  })
}

export async function hashPasswordAsync(
  password: unknown,
  params: ScryptParams = DEFAULT_SCRYPT_PARAMS,
): Promise<PasswordHashRecord> {
  assertPasswordStrength(password)
  assertParams(params)
  const salt = randomBytes(32)
  return withSlot(async () => {
    const derived = await scryptAsync(password, salt, params)
    return { algorithm: 'scrypt', params: { ...params }, salt: salt.toString('base64'), hash: derived.toString('base64') }
  })
}

/** 异步校验：**任何异常输入都返回 false**；队列饱和时抛 ScryptSaturatedError（调用方 fail-closed） */
export async function verifyPasswordAsync(password: unknown, record: PasswordHashRecord | null): Promise<boolean> {
  if (!record || record.algorithm !== 'scrypt') return false
  if (typeof password !== 'string' || password.length === 0 || password.length > MAX_PASSWORD_LENGTH) return false
  try {
    assertParams(record.params)
  } catch {
    return false
  }
  const salt = Buffer.from(record.salt, 'base64')
  const expected = Buffer.from(record.hash, 'base64')
  if (salt.length === 0 || expected.length !== record.params.keyLen) return false
  return withSlot(async () => {
    try {
      const derived = await scryptAsync(password, salt, record.params)
      return derived.length === expected.length && timingSafeEqual(derived, expected)
    } catch {
      return false
    }
  })
}

export const SCRYPT_LIMITS = { maxConcurrent: MAX_CONCURRENT_SCRYPT, maxQueue: MAX_QUEUED_SCRYPT }

export function scryptBudgetState(): { running: number; queued: number; maxConcurrent: number; maxQueue: number } {
  return { running, queued: waiters.length, maxConcurrent: MAX_CONCURRENT_SCRYPT, maxQueue: MAX_QUEUED_SCRYPT }
}

export function assertPasswordStrength(password: unknown): asserts password is string {
  if (typeof password !== 'string') throw new PasswordPolicyError('PASSWORD_INVALID', '密码必须是字符串')
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new PasswordPolicyError('PASSWORD_TOO_SHORT', `密码长度至少 ${MIN_PASSWORD_LENGTH} 个字符`)
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    throw new PasswordPolicyError('PASSWORD_TOO_LONG', `密码长度不得超过 ${MAX_PASSWORD_LENGTH} 个字符`)
  }
}

export function hashPassword(password: unknown, params: ScryptParams = DEFAULT_SCRYPT_PARAMS): PasswordHashRecord {
  assertPasswordStrength(password)
  assertParams(params)
  const salt = randomBytes(32)
  const derived = scryptSync(password, salt, params.keyLen, { N: params.N, r: params.r, p: params.p, maxmem: 256 * 1024 * 1024 })
  return { algorithm: 'scrypt', params: { ...params }, salt: salt.toString('base64'), hash: derived.toString('base64') }
}

/**
 * 校验密码。**任何异常输入都返回 false**（不抛出、不区分原因），
 * 保证调用方对外只有一种失败语义（避免账号存在性探测）。
 */
export function verifyPassword(password: unknown, record: PasswordHashRecord | null): boolean {
  if (!record || record.algorithm !== 'scrypt') return false
  if (typeof password !== 'string' || password.length === 0 || password.length > MAX_PASSWORD_LENGTH) return false
  try {
    assertParams(record.params)
    const salt = Buffer.from(record.salt, 'base64')
    const expected = Buffer.from(record.hash, 'base64')
    if (salt.length === 0 || expected.length !== record.params.keyLen) return false
    const derived = scryptSync(password, salt, record.params.keyLen, {
      N: record.params.N,
      r: record.params.r,
      p: record.params.p,
      maxmem: 256 * 1024 * 1024,
    })
    return derived.length === expected.length && timingSafeEqual(derived, expected)
  } catch {
    return false
  }
}
