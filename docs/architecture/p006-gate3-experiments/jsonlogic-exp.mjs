import { createRequire } from 'node:module'
const require = createRequire(import.meta.url ?? import.meta.url)
// 隔离解析：优先 NODE_PATH（推荐），其次测试目录
function loadJsonLogic() {
  try {
    return require('json-logic-js')
  } catch {
    const dir = process.env.JSONLOGIC_DIR ?? '/tmp/p006-gate3/js/node_modules/json-logic-js'
    return require(dir)
  }
}
const jsonLogic = loadJsonLogic()
const results = []
const rec = (id, note, expr, data, out) => results.push({ id, note, expr: JSON.stringify(expr), data: JSON.stringify(data), out: JSON.stringify(out) })

// E1 布尔组合
rec('E1', 'and/or/not 原生', { and: [{ '==': [{ var: 'a' }, 1] }, { '!': { '==': [{ var: 'b' }, 2] } }] }, { a: 1, b: 3 }, jsonLogic.apply({ and: [{ '==': [{ var: 'a' }, 1] }, { '!': { '==': [{ var: 'b' }, 2] } }] }, { a: 1, b: 3 }))

// E2 缺失输入（缺 var → null；比较语义）
const e2a = jsonLogic.apply({ '==': [{ var: 'missing' }, 1] }, {})
const e2b = jsonLogic.apply({ '==': [{ var: 'missing' }, null] }, {})
const e2c = jsonLogic.apply({ '!': { var: 'missing' } }, {})
rec('E2', '缺失输入：==1 / ==null / !var', { '==': [{ var: 'missing' }, 1] }, {}, { e2a, e2b, e2c })

// E3 三值 UNKNOWN：不存在原生 UNKNOWN
const e3a = jsonLogic.apply({ '!': { var: 'unknownFlag' } }, {})          // null → !null = true
const e3b = jsonLogic.apply({ and: [{ var: 'unknownFlag' }, true] }, {})   // null && true = null(falsy)
const e3c = jsonLogic.apply({ or: [{ var: 'unknownFlag' }, false] }, {})   // null || false = false
rec('E3', '三值：UNKNOWN 被当作 falsy（!null=true, and→null, or→false）', { '!': { var: 'unknownFlag' } }, {}, { e3a, e3b, e3c })

// E4 时间窗口 / 事件顺序：无原生
const e4 = jsonLogic.apply({ '>': [{ var: 'ts' }, 1000] }, { ts: 1500 })
const e4win = (() => { try { return jsonLogic.apply({ within: [{ var: 'a' }, { var: 'b' }, 100] }, { a: 1, b: 2 }) } catch (e) { return 'ERROR: ' + e.message } })()
rec('E4', '时间窗口/顺序：仅支持标量比较；无 within/sequence 运算符', { '>': [{ var: 'ts' }, 1000] }, { ts: 1500 }, { e4, e4win })

// E5 确定性：纯函数，重复求值一致；不修改 data
const data = { a: 1, b: [1, 2, 3] }
const expr = { map: [{ var: 'b' }, { '*': [{ var: '' }, 2] }] }
const r1 = JSON.stringify(jsonLogic.apply(expr, data))
const r2 = JSON.stringify(jsonLogic.apply(expr, data))
rec('E5', '确定性：同输入两次求值一致，data 未被修改', expr, data, { r1, r2, same: r1 === r2, dataAfter: JSON.stringify(data) })

// E6 自定义运算符注册（可扩展但属全局可变）
jsonLogic.add_operation('held_for', (cond, ms) => ({ cond, ms }))
rec('E6', 'add_operation 可注册自定义运算（全局、非隔离、需自行定义语义）', { held_for: [true, 500] }, {}, jsonLogic.apply({ held_for: [true, 500] }, {}))

// E7 严格性/Eager 语义：数值与字符串比较
const e7 = jsonLogic.apply({ '==': [{ var: 'x' }, '1'] }, { x: 1 })
rec('E7', '弱类型比较：1 == "1" 为真', { '==': [{ var: 'x' }, '1'] }, { x: 1 }, e7)

console.log(JSON.stringify(results, null, 2))
