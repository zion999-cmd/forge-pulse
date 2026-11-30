// E8：UNKNOWN 端到端风险演示 —— 用 json-logic 表达 P006 的 not/held-for 需求会得到什么
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
function loadJsonLogic() {
  try {
    return require('json-logic-js')
  } catch {
    return require(process.env.JSONLOGIC_DIR ?? '/tmp/p006-gate3/js/node_modules/json-logic-js')
  }
}
const jl = loadJsonLogic()

const out = {}
// 场景：信号缺失（UNKNOWN）。业务规则 "非下压" 不应在 UNKNOWN 时成立
const notRising = { '!': { '==': [{ var: 'rising' }, true] } }
out['UNKNOWN → !expr'] = jl.apply(notRising, {})                       // 期望 UNKNOWN，实得 true
// 场景：and(未知, 真) / or(未知, 假)
out['UNKNOWN and TRUE'] = jl.apply({ and: [{ var: 'rising' }, true] }, {})
out['UNKNOWN or FALSE'] = jl.apply({ or: [{ var: 'rising' }, false] }, {})
// 场景：时间窗口（held-for 500ms）无原生算子
try { out['held_for'] = jl.apply({ held_for: [{ var: 'ok' }, 500] }, { ok: true }) } catch (e) { out['held_for'] = 'ERROR ' + e.message }
// 场景：事件顺序（sequence a→b）无原生算子
try { out['sequence'] = jl.apply({ sequence: [['a'], ['b']] }, { a: 1, b: 2 }) } catch (e) { out['sequence'] = 'ERROR ' + e.message }
// 场景：数值阈值带单位（P006 threshold + unit + calibration）无原生支持
out['threshold_between'] = jl.apply({ and: [{ '>=': [{ var: 'v' }, 100] }, { '<=': [{ var: 'v' }, 200] }] }, { v: 150 })
console.log(JSON.stringify(out, null, 2))
