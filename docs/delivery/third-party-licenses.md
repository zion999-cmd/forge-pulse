# 第三方依赖与许可证清单（ForgePulse）

> 生成方式：读取本仓库 `package.json` 的直接依赖，并从 `node_modules/<pkg>/package.json` 读取 `license` 字段（2026-12-07）。
> 仅覆盖**直接依赖**；传递依赖的许可证请在生产构建产物目录内用许可证扫描工具复核（本清单不替代法律审查）。

## 1. 直接依赖清单

| 依赖 | 版本 | 许可证 | 类型 |
| --- | --- | --- | --- |
| `@types/node` | 24.19.2 | MIT | 开发 |
| `@types/pg` | 8.23.1 | MIT | 开发 |
| `@types/react` | 19.3.0 | MIT | 开发 |
| `@types/react-dom` | 19.3.0 | MIT | 开发 |
| `@vitejs/plugin-react` | 6.3.0 | MIT | 开发 |
| `autoprefixer` | 10.6.2 | MIT | 开发 |
| `echarts` | 6.1.0 | Apache-2.0 | 运行时 |
| `modbus-serial` | 8.0.25 | ISC | 运行时 |
| `oxlint` | 1.94.0 | MIT | 开发 |
| `pg` | 8.23.1 | MIT | 运行时 |
| `pino` | 10.4.0 | MIT | 运行时 |
| `playwright` | 1.65.1 | Apache-2.0 | 开发 |
| `postcss` | 8.5.33 | MIT | 开发 |
| `react` | 19.3.1 | MIT | 运行时 |
| `react-dom` | 19.3.1 | MIT | 运行时 |
| `react-router-dom` | 7.18.6 | MIT | 运行时 |
| `tailwindcss` | 3.4.17 | MIT | 开发 |
| `tsx` | 4.23.15 | MIT | 开发 |
| `typescript` | 7.0.2 | Apache-2.0 | 开发 |
| `vite` | 8.3.8 | MIT | 开发 |
| `zustand` | 5.1.0 | MIT | 运行时 |

## 2. 许可证义务摘要

| 许可证 | 数量 | 主要义务 |
| --- | --- | --- |
| MIT | 17 | 保留版权声明与许可声明；可商用、可修改、可不公开衍生源码 |
| Apache-2.0 | 3 | 保留版权/NOTICE/许可声明；修改文件需注明；含专利授权与终止条款 |
| ISC | 1 | 等同于 MIT 的简化条款：保留版权与许可声明 |

## 3. 交付注意事项

1. 交付二进制/容器镜像时，需随包提供上述许可证文本（`node_modules/<pkg>/LICENSE*`）。
2. 不得移除依赖包内的版权声明与 NOTICE 文件。
3. Apache-2.0 依赖若修改过源码，须在修改文件中保留改动声明。
4. 本清单**不包含**外部托管服务（PostgreSQL、Nginx、模型 API 服务）的商业条款；这些由采购/运维合同决定，不在开源许可证范围内。
5. 未对依赖做任何许可证冲突的法律判断；商业授权条款由产品负责人决定。

## 4. 运行时外部组件（非本仓库依赖）

| 组件 | 版本要求 | 许可证/条款 |
| --- | --- | --- |
| PostgreSQL | 16.x | PostgreSQL License（类 BSD） |
| Nginx | 1.24+ | BSD-2-Clause |
| Docker / Compose | 20.10+ / v1（compose 命令） | Apache-2.0 |
| 可选：OpenAI 兼容模型服务 | — | 由服务商条款决定（**未采购/未验证**） |
