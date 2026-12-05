/**
 * P012/W2-2 · 集成测试夹具（最小复用集）
 *
 * 边界：只做**测试准备**的设备 ID 适配与 Profile 声明选择，
 * 不复制 P007/P009/P010 任何算法；不修改工业内核。
 *
 * 为什么需要：
 *  - P007 样例 profile 绑定的设备是 `eq-press-01`，隔离测试环境的权威设备 ID 是 `press01`；
 *  - 样例 profile 的周期声明为 `countingPolicy='none'`（P009 据此正确地给出 `count_candidate=null`），
 *    需要验证"正式产量"链路的用例必须显式声明为可计数周期。
 * 这两项都是**夹具/声明层的适配**，不是对判定规则的放宽。
 */
import type { pressTwoSignals } from '../../../../src/models/process/fixtures'

type Fixture = ReturnType<typeof pressTwoSignals>

export interface AdaptOptions {
  /** 目标设备 ID（默认沿用夹具内的设备，不做替换） */
  equipmentId?: string
  /** 周期计数声明；未指定时保持夹具原值（w1 默认行为不变） */
  countingPolicy?: 'none' | 'candidate'
  /** 与 countingPolicy='candidate' 搭配的每周期产量 */
  quantityPerCycle?: number
}

/**
 * 适配 P007 样例夹具：替换设备 ID（仅绑定/能力层）并按需声明计数策略。
 * 不传 `countingPolicy` 时**逐字保持**原夹具内容（保证既有测试语义不变）。
 */
export function adaptProcessFixture(fixture: Fixture, options: AdaptOptions = {}): Fixture {
  const { equipmentId, countingPolicy, quantityPerCycle } = options
  const profile = {
    ...fixture.profile,
    cycles: fixture.profile.cycles.map((cycle) =>
      countingPolicy === undefined
        ? cycle
        : {
            ...cycle,
            countingPolicy,
            ...(quantityPerCycle === undefined ? {} : { quantityPerCycle }),
          },
    ),
  }
  if (equipmentId === undefined) {
    return { ...fixture, profile }
  }
  return {
    ...fixture,
    profile,
    roleBindings: fixture.roleBindings.map((binding) => ({ ...binding, equipmentId })),
    signalCapabilities: fixture.signalCapabilities.map((capability) => ({ ...capability, equipmentId })),
  }
}
