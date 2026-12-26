# 治理设计决策记录

本文记录 `YantaiApp` 治理体系的核心架构取舍及其理由，所有变更须与 [REQUIREMENTS.md](REQUIREMENTS.md) 和 [GOVERNANCE.md](GOVERNANCE.md) 保持一致。

## 1. 治理仓固定命名为 `gov`，本地禁用 `.github` 目录名与软链接

无论组织名替换为哪个名称，治理仓远端名统一为 `gov`（本地 `gov.git`），组织默认仓远端名遵循 GitHub 规范为 `.github`。在本地工作区直接使用实体目录 `github.git` 映射远端 `YantaiApp/.github`，禁止使用 `.github` 目录名或软链接，以防编辑器、Git 或 AI 工具将父工作区下的 `.github` 误识别为整个工作区的配置目录。这样可以消除跨组织复用治理体系时的路径差异，也让消费仓与运维工具始终遵循一致约定。

## 2. 全部治理类 Issue 统一仅发在 `YantaiApp/gov`，关闭 `.github` 的 Issues

`.github` 仓库是 GitHub 平台要求的默认健康文件承载体，如果 `.github` 和 `gov` 两边都可以建单，治理看板、查重、里程碑和依赖关系会被割裂。关闭 `.github` 的 Issues 并让其 PR 跨仓引用 `YantaiApp/gov#<编号>`，既杜绝误建，又保持单一治理入口。

## 3. 拆分为四个私有 GitHub App 并全仓安装

GitHub App 若按仓授权，每次新建仓库都必须人工到网页勾选，无法实现完全自动化新仓接入。因此统一采用 `All repositories` 全仓安装作为必要的平台取舍，同时拆分为 `Yantai Admin`（`yantai-admin`）、`Yantai Writer`（`yantai-writer`）、`Yantai Reviewer`（`yantai-reviewer`）、`Yantai Merger`（`yantai-merger`） 四个独立 App，做到配置与裁决、内容写入、本地独立审查结论发布、受控合并四权分立且权限最小化。

## 4. 补丁里程碑选用 `M0.1`、`M0.2` 而非 `M0-1`、`M0-2`

点分编号在工程语义上天然表示基线 `M0` 之上的增量补丁，能与业务主里程碑 `M1`、`M2` 一眼区分；同时仓库名、分支名与目录名大量使用连字符 `-`，选用 `M0.1` 可以避免正则匹配、搜索过滤和标题阅读时的歧义。

## 5. 消费仓 `M0.x` 治理补丁同步 PR 禁止跳过人工确认（漏洞分析）

假设允许 `M0.x` 补丁同步 PR 不经消费仓人工确认、由 Worker 自动合并：
1. 四个 App 的私钥与执行逻辑均托管在同一个 Cloudflare Worker 环境中，且消费仓受管区包含会被本地 Git 触发执行的脚本（`.github/gov/hooks/`）。
2. 免人工自动合入意味着“生成补丁 → 创建 PR → 校验 → 合入全组织所有消费仓 `main` 分支”全程闭环在 Worker 内部，不存在任何 Worker 外部的人工关口。
3. 一旦 Worker 代码缺陷、依赖投毒或 Cloudflare 秘密泄露，攻击者即可静默将恶意钩子写入所有消费仓 `main`；各设备按规范在开工前拉取最新代码后，下一次本地 `git commit` 即会触发任意代码执行，造成全组织范围的权限放大。

因此，已有消费仓的 `M0.x` 补丁 PR 必须走与业务 PR 相同的“前置审查 → 人工确认 → 自动合并”流程。仅全新空仓首次 `M0` 初始化（尚无业务代码且仅触发一次）保留全自动闭环。

## 6. 废弃 Worker 远程 AI API，改用 ChatGPT Bot 辅助 + 本地独立审查与 Ed25519 签名明确通过/不通过门禁

- **为何彻底移除 Worker 远程 AI 调用**：实测表明 Cloudflare Worker 直接从海外边缘节点调用国内订阅制 API（如 Step Plan）易遭遇跨境 HTTP `520`/超时、48KB diff 截断以及协议风控/封禁风险。彻底删除远程大模型 HTTP 适配与密钥后，Worker 只承担零外部 AI 依赖的确定性治理、验签与受控合并。
- **为何选用 Ed25519 非对称签发而非对称 HMAC**：借鉴 TekalApp 的信任边界设计，本地提交器持有 `0600` 权限的 Ed25519 私钥，Worker 仅配置对应 SPKI 公钥（`REVIEW_VERIFIER_PUBLIC_KEY`）并配合短 TTL（≤30 分钟）与 D1 nonce 防重放。即使云端环境泄露，攻击者也无法反向伪造本地审查通过结论。
- **为何收紧为严格二值「通过 / 不通过」**：取消模糊的 `comment` 结论与旧策略 B。本地独立只读 `review` Sub-Agent（与编码实现者隔离，可读取完整源码、测试及 `chatgpt-codex-connector` 的非阻塞参考评论）必须明确给出 `approve`（且零 `blocker`）或 `request_changes`；仅通过放行至人工批准，不通过硬阻断且必须修复后重新审查。`approve` 夹带 `blocker` 时服务端直接返回 `400` 拒收。
- **为何不以 `chatgpt-codex-connector` 作为必需检查**：该 App 在 ChatGPT Plus 下受滚动额度限制，无法由其他 Bot 评论触发，且申请的写入权限远超只读审查最小权限。因此仅作为可选、非阻塞的辅助参考审查。
- **借鉴 TekalApp 的其他安全加固**：为 `/github`（1 MiB）和 `/review-submit`（256 KiB）增加流式请求体硬限（超限取消读取并返回 `413`）；在 6 小时定时巡检中滚动清理 30 天前的终态 `deliveries` 记录，同时永不清理 `revocations` 安全账本。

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

## 11. 工作区 `.config/`（排除云同步）、统一 `staging/`、Worktree 与不补 0 编号体系

- **本地凭据位置**：将原家目录独立配置目录迁移至 `<workspace>/.config/`（按 `review/`、`github-apps/`、`secrets/` 分类，`0700`/`0600`），以便脚本按相对路径定位且避免跨仓库硬编码家目录；同时为 `.config/` 设置文件系统 Dropbox 忽略属性（`user.com.dropbox.ignored=1`）并纳入受管 `.gitignore`，确保明文密钥绝不上云、绝不入仓。
- **`staging/` 受管说明**：将 `staging/README.md` 纳入受管只读区（`MANIFEST.json` 的 `mode: "full"`），全组织统一按 `staging/issue-<N>/{notes,review,evidence,tmp}` 与 `staging/scratch/` 管理本地过程产物。
- **分支与 Worktree**：短期分支收紧为 `<type>/<issue号>-<slug>`（不补 0、合法单连字符），Worktree 统一放在工作区外层 `.worktrees/<repo短名>/` 下并按 1:1 规则映射（开发 `<type>-<issue号>-<slug>`，独立审查 `review-pr-<pr号>`）。
- **编号与 `docs/` 骨架**：消费仓与新规范统一采用 `<PREFIX>-<N>` 不补 0 编号体系（12 类推荐前缀），`gov.git` 既有已冻结的 `R-01` 至 `R-13` 反向测试编号保持不变；消费仓 `docs/` 采用“推荐骨架、按需创建、不建空壳、不硬阻断”策略。
