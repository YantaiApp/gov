# 治理设计决策记录

本文记录 `YantaiApp` 治理体系的核心架构取舍及其理由，所有变更须与 [REQUIREMENTS.md](REQUIREMENTS.md) 和 [GOVERNANCE.md](GOVERNANCE.md) 保持一致。

## 1. 治理仓固定命名为 `gov`，本地禁用 `.github` 目录名与软链接

无论组织名替换为哪个名称，治理仓远端名统一为 `gov`（本地 `gov.git`），组织默认仓远端名遵循 GitHub 规范为 `.github`。在本地工作区直接使用实体目录 `github.git` 映射远端 `YantaiApp/.github`，禁止使用 `.github` 目录名或软链接，以防编辑器、Git 或 AI 工具将父工作区下的 `.github` 误识别为整个工作区的配置目录。这样可以消除跨组织复用治理体系时的路径差异，也让消费仓与运维工具始终遵循一致约定。

## 2. 全部治理类 Issue 统一仅发在 `YantaiApp/gov`，关闭 `.github` 的 Issues

`.github` 仓库是 GitHub 平台要求的默认健康文件承载体，如果 `.github` 和 `gov` 两边都可以建单，治理看板、查重、里程碑和依赖关系会被割裂。关闭 `.github` 的 Issues 并让其 PR 跨仓引用 `YantaiApp/gov#<编号>`，既杜绝误建，又保持单一治理入口。

## 3. 拆分为四个私有 GitHub App 并全仓安装

GitHub App 若按仓授权，每次新建仓库都必须人工到网页勾选，无法实现完全自动化新仓接入。因此统一采用 `All repositories` 全仓安装作为必要的平台取舍，同时拆分为 `Yantai Admin`（`yantai-admin`）、`Yantai Writer`（`yantai-writer`）、`Yantai Reviewer`（`yantai-reviewer`）、`Yantai Merger`（`yantai-merger`） 四个独立 App，做到配置与裁决、内容写入、自动化与 AI 审查、受控合并四权分立且权限最小化。

## 4. 补丁里程碑选用 `M0.1`、`M0.2` 而非 `M0-1`、`M0-2`

点分编号在工程语义上天然表示基线 `M0` 之上的增量补丁，能与业务主里程碑 `M1`、`M2` 一眼区分；同时仓库名、分支名与目录名大量使用连字符 `-`，选用 `M0.1` 可以避免正则匹配、搜索过滤和标题阅读时的歧义。

## 5. 消费仓 `M0.x` 治理补丁同步 PR 禁止跳过人工确认（漏洞分析）

假设允许 `M0.x` 补丁同步 PR 不经消费仓人工确认、由 Worker 自动合并：
1. 四个 App 的私钥与执行逻辑均托管在同一个 Cloudflare Worker 环境中，且消费仓受管区包含会被本地 Git 触发执行的脚本（`.github/gov/hooks/`）。
2. 免人工自动合入意味着“生成补丁 → 创建 PR → 校验 → 合入全组织所有消费仓 `main` 分支”全程闭环在 Worker 内部，不存在任何 Worker 外部的人工关口。
3. 一旦 Worker 代码缺陷、依赖投毒或 Cloudflare 秘密泄露，攻击者即可静默将恶意钩子写入所有消费仓 `main`；各设备按规范在开工前拉取最新代码后，下一次本地 `git commit` 即会触发任意代码执行，造成全组织范围的权限放大。

因此，已有消费仓的 `M0.x` 补丁 PR 必须走与业务 PR 相同的“前置审查 → 人工确认 → 自动合并”流程。仅全新空仓首次 `M0` 初始化（尚无业务代码且仅触发一次）保留全自动闭环。

## 6. AI 审核选用 `step-5`、策略 B 与 Cloudflare 热切换

- **为何不依赖 GitHub 自带 AI 套餐**：GitHub Models（`models.github.ai`）已于 2026 年 7 月 30 日下线停服；Copilot Free 不含 PR 自动审查；Copilot Pro 的 Code Review 按 AI Credits 计费且不提供外部 Worker 可调用的定制化硬门禁接口。
- **为何不以 `chatgpt-codex-connector` 作为必需检查**：该 App 在 ChatGPT Plus 下受滚动额度限制，输出不可强制为结构化中文，且权限要求包含 `contents: write`、`workflows: write`、`actions: write`，远超只读审查最小权限。因此仅作为可选、非阻塞的第二参考视角（推荐手动 `@codex review`）。
- **本机 9 模型实测与默认选型**：同一份涵盖 12 项客观考点的 PR 审核考核中，`step/step-5` 命中 12/12 且边界意识最强（能发现分页无法感知第 301 文件及提交元数据缺 `committer` 字段）；其自由输出偶发未转义换行符的问题，在 Cloudflare Worker 中通过强制结构化 JSON 输出模式与一次格式修复重试即可收口。同时保留 Cloudflare 环境变量与 Secret 热切换机制（可切至 StepPlan、MiniMax TokenPlan、火山方舟 Coding Plan 或备用 API）。
- **为何选用策略 B**：AI 审核存在一定的误报与主观性，若由 AI 严重度标签直接硬阻断可能反复卡死合法 PR。因此约定客观规则由 `yantai/governance` 硬阻断，`yantai/auto-review` 只要完成审查并发表合法结构化中文报告即推进给人工最终裁决；仅在审核未完成、超时或输出无法解析时阻断。

## 7. 本地脚本选用 Node.js 24 原生 TypeScript，放置于 `.github/gov/hooks/`

- 相比 Shell（Windows 依赖 Git Bash、解析 JSON 脆弱）、Python（Windows GBK/命令名/虚拟环境问题多且与云端技术栈割裂）以及 Go/Rust（分发编译成本高于轻量脚本），Node.js 24 原生执行零依赖 TypeScript 具备最佳跨平台一致性，与云端治理仓同源且 AI 编写与测试友好。
- 放置于 `.github/gov/hooks/`（扩展脚本放 `.github/gov-ext/hooks/`）完全不干扰组织级 `.github/ISSUE_TEMPLATE/` 与 `PULL_REQUEST_TEMPLATE.md` 的继承，不污染消费仓根目录，也无需通过 npm 引入 `package.json` 和 `node_modules/`。

## 8. 私有仓库与多设备密钥策略

GitHub Free 组织不支持对私有仓库强制生效 Rulesets，因此内部资料可建私仓但必须显式排除在公开仓强治理之外。同时禁止向任何仓库（含私有仓库）提交明文私钥，因为全仓安装的治理 App 会带来跨仓权限暴露面，且 Git 历史不可逆；多设备 Git 提交签名采用“每台设备独立 SSH 密钥、登记多个公钥到账号”，App 私钥与 API Key 仅存 Cloudflare Secrets 及加密备份中。

## 9. 消费仓 `M0` 蓝图在 M1 测试完成时规划冻结

在核心代码和离线测试尚未收口前提前写死消费仓初始化的 `M0` 里程碑和接入/补丁 Issue 正文，容易随实现细节调整产生返工。因此定在 M1 收口、进入 M2 部署前一次性规划定稿并纳入集成测试校验。

## 10. 审批交互采用原生 Check Run 按钮为主、12 位短摘要评论为辅

单纯要求管理员在 PR 评论区手动复制粘贴 64 位哈希命令既繁琐又污染讨论记录。因此：
- 网页端优先通过 `yantai/governance` 的 Check Run 原生操作按钮（`批准并合并` / `批准暂不关单`）完成批准，零复制、不污染 PR 评论区；`Yantai Admin` 订阅 `check_run` 事件后，Worker 在入口层直接丢弃非 `requested_action` 事件，确保零队列、零 D1 写入。
- 命令行与手机端保留 PR 评论指令作为备用路径，摘要缩短为 12 位前缀（向后兼容完整 64 位），并允许在指令上方填写自然中文审批意见（拒绝代码围栏、多条指令与指令后多余文字）。
- 两种审批路径均严格经过管理员身份校验、撤销时间校验、TOCTOU 二次回读与 D1 熔断开关。
- 受管待批标签由机器味较重的 `needs-human-review` 更名为 `awaiting-approval`。
