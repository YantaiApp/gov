# 项目指南（YantaiApp/gov）

本文件归本仓自由维护，治理同步永不覆盖。组织级治理基线与权限边界请见 [AGENTS.md](AGENTS.md)。

## 当前阶段与推进节奏

- **M0（已完成）**：底座规范、组织默认仓模板、工作区规整、品牌命名常量 `packages/core/brand.ts` 与基础工程配置。
- **M1（已完成）**：`packages/core`、`packages/checks`、`packages/hooks`、`services/` 与完整离线反向测试矩阵（含定稿消费仓 `M0` 里程碑、接入主单与 `M0.x` 补丁单蓝图）。
- **M2（已完成）**：四个私有 GitHub App、Cloudflare Worker/D1/Queues、`yantai-test` 端到端演练（含删仓 `404` 核验）与双治理仓 `Yantai governance required checks` 规则集均已落地验证并关闭里程碑，实测快照见 [docs/OPERATIONS.md](docs/OPERATIONS.md)。
- **M3（已完成）**：已在临时仓 `YantaiApp/yantai-test` 完成 `M0.1` 补丁同步、配置漂移告警（`#39`）与 `/yantai sync` 恢复演练及删仓 HTTP `404` 核验，生产 Worker 已复位并回填至 [docs/OPERATIONS.md](docs/OPERATIONS.md)；经所有者确认，正式业务消费仓随实际业务项目启动按 `M0` 全自动接入。
- **M3.1（已完成）**：`M3.1 治理入口升级、消费仓规范与安全硬约束补齐` 里程碑已关闭，3 个 Issue（`#42`、`#43`、`#45`）全部完成；其中 `#43` 的 `.config` 默认路径改造已随 PR `#47` 合入并验证生效。

## 工程约束与常用命令

- 所有组织名、前缀、检查上下文、规则集名称、评论命令与受管区块标记必须从 `packages/core/brand.ts` 导入，禁止在其他文件重复硬编码。
- `packages/core/` 禁止导入 `node:*` 模块；所有新增源码必须使用 Node.js 24 可擦除 TypeScript 语法。
- 常用本地验收命令：

```sh
npm ci --ignore-scripts --no-audit
npm run typecheck
npm test
```

## 本仓加严规则

- 新增或修改任何强制治理规则时，必须在同一 PR 中同步补充正反向测试用例，并更新 [docs/REVERSE-TESTS.md](docs/REVERSE-TESTS.md)。
- 修改规则逻辑、App 权限、依赖、安全策略、工作流或 Cloudflare 部署配置均属于高风险变更，须经严格独立审查和所有者明确确认后方可合并。
