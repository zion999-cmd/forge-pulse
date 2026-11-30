# P006 Gate 3 受控实验记录

隔离运行方式（**不得**在仓库内 `npm install` 该候选）：

```bash
mkdir -p /tmp/p006-gate3/js && cd /tmp/p006-gate3/js
npm init -y >/dev/null && npm install --no-save json-logic-js@2.0.5
node /path/to/forge-pulse/docs/architecture/p006-gate3-experiments/jsonlogic-exp.mjs
node /path/to/forge-pulse/docs/architecture/p006-gate3-experiments/jsonlogic-limit-exp.mjs
```

- 依赖：`json-logic-js@2.0.5`（MIT，475 行单文件，零运行时依赖，无 `.d.ts`）
- 生产依赖未变更：仓库 `package.json` / `package-lock.json` 无改动
- 结果解读见 `docs/architecture/p006-gate3-reuse-evidence.md` §2
