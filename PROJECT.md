# 项目指南（YantaiApp/gov）

本文件归本仓自由维护，治理同步永不覆盖。组织级治理基线与权限边界请见 [AGENTS.md](AGENTS.md)。

## 当前阶段与推进节奏

- **M0（当前）**：底座规范、组织默认仓模板、工作区规整、品牌命名常量 `packages/core/brand.ts` 与基础工程配置。
- **M1（下一步）**：实现 `packages/core`、`packages/checks`、`packages/hooks`、`services/` 与完整离线反向测试矩阵；**在 M1 收口前规划定稿消费仓 `M0` 里程碑、接入主单与 `M0.x` 补丁单蓝图并固化测试**。
- **M2**：创建 GitHub 四个私有 App，部署 Cloudflare 服务并用隔离公开 SHA-256 空仓验收全自动 `M0` 接入与三阶段 PR 流程。
- **M3**：接入正式消费仓，演练 `M0.1` 补丁同步与漂移告警恢复。

## 工程约束与常用命令

- 所有组织名、前缀、检查上下文、规则集名称、评论命令与受管区块标记必须从 `packages/core/brand.ts` 导入，禁止在其他文件重复硬编码。
- `packages/core/` 禁止导入 `node:*` 模块；所有新增源码必须使用 Node.js 24 可擦除 TypeScript 语法。
- 在 M1 安装开发依赖前，可直接使用 Node.js 24 验证 `brand.ts`：

```sh
node --input-type=module -e "import { BRAND } from './packages/core/brand.ts'; console.log(BRAND)"
```

- M1 安装锁定依赖并补齐测试后，使用以下标准命令验收：

```sh
npm ci --ignore-scripts --no-audit
npm run typecheck
npm test
```

## 本仓加严规则

- 新增或修改任何强制治理规则时，必须在同一 PR 中同步补充正反向测试用例，并更新 [docs/REVERSE-TESTS.md](docs/REVERSE-TESTS.md)。
- 修改规则逻辑、App 权限、依赖、安全策略、工作流或 Cloudflare 部署配置均属于高风险变更，须经严格独立审查和所有者明确确认后方可合并。
