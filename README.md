# YantaiApp 治理仓（gov）

本仓是 `YantaiApp` 组织唯一的治理规范源、自动化源码仓、云端部署配置仓以及全部治理类 Issue 的唯一入口（无论组织名如何替换，治理仓远端名均固定为 `gov`，本地目录为 `gov.git`）。当前已完成 **M1 离线闭环、M2 云端部署实测、M3 补丁同步及配置漂移恢复演练与 M3.1 治理入口升级**（`M3.1 治理入口升级、消费仓规范与安全硬约束补齐` 里程碑已关闭，`#42`、`#43`、`#45` 3/3 全部完成），四个私有 GitHub App、Cloudflare Worker/D1/Queues 与双治理仓必需检查均已上线生效（实测参数见 [docs/OPERATIONS.md](docs/OPERATIONS.md)）。

## 技术栈与运行约束

- 运行环境为 Node.js 24.x，直接使用内置 TypeScript 类型擦除运行 `.ts` 文件，无构建步骤，零运行时第三方依赖。
- TypeScript 源码必须遵循 `erasableSyntaxOnly: true`，禁止使用 `enum`、`namespace` 和参数属性等需要转译的语法。
- `packages/core/` 中的共享规则核心严禁导入任何 `node:*` 模块，确保可在 Cloudflare Workers 与本地 Node.js 两侧复用。

## 目录规划

- `docs/`：默认直放简体中文的需求规格、治理规范、架构决策、AI 协作制度、文件骨架、操作手册、反向测试矩阵及扩展区示例，未来预留 `docs/en/` 镜像目录。
- `packages/core/`：品牌常量、规则集策略、受管文件生成与合并、扩展区 Schema 校验。
- `packages/checks/`：可信 PR 检查 `yantai/governance` 与本地独立审查验签门禁 `yantai/auto-review`。
- `packages/hooks/`：同步至消费仓 `.github/gov/hooks/` 的极简零依赖本地钩子脚本。
- `services/`：Cloudflare Worker、Webhook、队列、D1 撤销账本、熔断开关与 Cron 巡检。
- `tests/integration/`：离线端到端集成测试与反向测试矩阵。

## 核心文档导航

- [需求规格说明书](docs/REQUIREMENTS.md)
- [治理规范](docs/GOVERNANCE.md)
- [架构设计决策](docs/DECISIONS.md)
- [AI 协作与调度制度](docs/AI.md)
- [文件骨架规范](docs/FILE-SKELETON.md)
- [接入、部署与恢复手册](docs/OPERATIONS.md)
- [强制反向测试矩阵](docs/REVERSE-TESTS.md)
