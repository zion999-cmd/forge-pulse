# json-logic-js 2.0.5 实验原始输出

环境：macOS 14.7.6 / Node v22.23.2 / json-logic-js **2.0.5**（隔离目录 `/tmp/p006-gate3/js`，`npm install --no-save`）
脚本：`jsonlogic-exp.mjs`、`jsonlogic-limit-exp.mjs`
执行时间：2026-11-30

## E1–E7（基础能力）

```json
[
  {
    "id": "E1",
    "note": "and/or/not 原生",
    "expr": "{\"and\":[{\"==\":[{\"var\":\"a\"},1]},{\"!\":{\"==\":[{\"var\":\"b\"},2]}}]}",
    "data": "{\"a\":1,\"b\":3}",
    "out": "true"
  },
  {
    "id": "E2",
    "note": "缺失输入：==1 / ==null / !var",
    "expr": "{\"==\":[{\"var\":\"missing\"},1]}",
    "data": "{}",
    "out": "{\"e2a\":false,\"e2b\":true,\"e2c\":true}"
  },
  {
    "id": "E3",
    "note": "三值：UNKNOWN 被当作 falsy（!null=true, and→null, or→false）",
    "expr": "{\"!\":{\"var\":\"unknownFlag\"}}",
    "data": "{}",
    "out": "{\"e3a\":true,\"e3b\":null,\"e3c\":false}"
  },
  {
    "id": "E4",
    "note": "时间窗口/顺序：仅支持标量比较；无 within/sequence 运算符",
    "expr": "{\">\":[{\"var\":\"ts\"},1000]}",
    "data": "{\"ts\":1500}",
    "out": "{\"e4\":true,\"e4win\":\"ERROR: Unrecognized operation within\"}"
  },
  {
    "id": "E5",
    "note": "确定性：同输入两次求值一致，data 未被修改",
    "expr": "{\"map\":[{\"var\":\"b\"},{\"*\":[{\"var\":\"\"},2]}]}",
    "data": "{\"a\":1,\"b\":[1,2,3]}",
    "out": "{\"r1\":\"[2,4,6]\",\"r2\":\"[2,4,6]\",\"same\":true,\"dataAfter\":\"{\\\"a\\\":1,\\\"b\\\":[1,2,3]}\"}"
  },
  {
    "id": "E6",
    "note": "add_operation 可注册自定义运算（全局、非隔离、需自行定义语义）",
    "expr": "{\"held_for\":[true,500]}",
    "data": "{}",
    "out": "{\"cond\":true,\"ms\":500}"
  },
  {
    "id": "E7",
    "note": "弱类型比较：1 == \"1\" 为真",
    "expr": "{\"==\":[{\"var\":\"x\"},\"1\"]}",
    "data": "{\"x\":1}",
    "out": "true"
  }
]
```

## E8（UNKNOWN / 时间窗口 / 顺序 / 阈值）

```json
{
  "UNKNOWN → !expr": true,
  "UNKNOWN and TRUE": null,
  "UNKNOWN or FALSE": false,
  "held_for": "ERROR Unrecognized operation held_for",
  "sequence": "ERROR Unrecognized operation sequence",
  "threshold_between": true
}
```

## 关键判读（供架构侧复核）

| 观察 | 事实 |
| --- | --- |
| `!missing`（缺失输入取反） | 返回 `true` → **UNKNOWN 会被否定成 TRUE**（P006 §4.2 明确禁止） |
| `and(unknown,true)` | 返回 `null`（falsy），无法与 FALSE 区分 |
| `or(unknown,false)` | 返回 `false`，同样无法与"确定为假"区分 |
| `within` / `held_for` / `sequence` | `Unrecognized operation` → 库无任何时间/顺序算子 |
| 两次同输入求值 | 结果一致且未修改输入 data → **确定性成立** |
| `1 == "1"` | `true` → 弱类型比较，与"禁止隐式类型转换"冲突 |

> 复现命令见本目录 `README.md`；脚本优先从 `NODE_PATH`/`JSONLOGIC_DIR` 解析依赖，仓库依赖未变更。
