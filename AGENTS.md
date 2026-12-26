# 仓库治理基线与 AI 协作入口

## 核心开发理念与启动自检（进入仓库自动执行）

无论使用 Codex、Claude Code、Gemini CLI 还是 Antigravity，只要进入 `YantaiApp/gov` 即自动遵循以下理念并执行启动自检，无需用户每次重复提醒：

- **开发理念**：全流程由 Issue 驱动，推进前先规划里程碑并完成独立复核；主会话仅负责调度与汇报，实质性工作派发 Sub-Agent 隔离执行与审核；全程以事实为依据、使用自然简明的中文，遵循 Andrej Karpathy 五条工程原则；正式合并须先通过远端前置自动化与本地独立审查（Ed25519 签名提交），再经人工确认后受控自动 Squash 合并。
- **启动自检**：先读取本文件与 [PROJECT.md](PROJECT.md)（按需查阅 `docs/`），执行 `git fetch --prune origin` 检查本地分支与工作区状态；自动只读检测本机治理环境（Git 版本不低于 2.40 且本仓为 SHA-256、Git 身份与 SSH 提交签名配置及 Windows 下的 `gpg.ssh.program`、Node.js 不低于 24.0.0、本仓 `core.hooksPath` 是否指向 `packages/hooks/scripts`、`gh` 登录状态，可直接运行 `node packages/hooks/scripts/doctor.ts`），发现缺失时先列出缺失项和建议操作步骤，**经用户明确确认后再代为执行本地配置**（严禁读取或输出任何私钥内容）；确认当前里程碑、已复核 Issue 与前置依赖后，再按角色分工派发 Sub-Agent。
- **中断恢复自检（严格角色边界）**：`checkpoint.md` 须绑定具体 Issue、角色、分支与授权范围；恢复前须先核对范围与授权状态。**仅实施 Sub-Agent** 在原授权范围内可读取 `staging/issue-<N>/notes/checkpoint.md`、结合 `git status` / `git diff --stat` 与远端 Issue/PR 状态校准后续跑、推送分支并更新检查点（工作区干净且下一步清晰时简报续跑，存在半截脏改动须先经用户确认）；**主会话**仅能读取检查点用于调度与汇报；**全新独立只读审查 Worktree（`review-pr-<N>`）与 `review` Sub-Agent** 严禁因通用启动规则接续实施任务或写入文件。

## 治理内容来源索引

| 治理内容 | 获取位置 | 说明 |
| --- | --- | --- |
| 本仓阶段、命令与加严规则 | [PROJECT.md](PROJECT.md) | 自由维护，治理同步永不覆盖 |
| 组织治理权威规范文档 | `docs/`（见 [GOVERNANCE.md](docs/GOVERNANCE.md)、[AI.md](docs/AI.md)、[FILE-SKELETON.md](docs/FILE-SKELETON.md)、[OPERATIONS.md](docs/OPERATIONS.md)） | 治理仓唯一权威源 |
| 消费仓受管模板与同步代码 | `packages/core/files.ts`、`packages/hooks/scripts/`、`services/` | M1/M2/M3 已上线运行 |
| 本地独立审查签名提交器 | `scripts/submit-review.ts` | 读取工作区外层 `../.config/review/verifier.pkcs8.pem`（`0600`，不入仓且排除云同步，严禁读取） |
| 临时目录骨架说明 | [staging/README.md](staging/README.md) | `staging/` 下唯一入仓文件 |
| 组织默认 Issue/PR 模板与社区健康文件 | `YantaiApp/.github`（本地 `../github.git`） | 经 GitHub 原生机制全组织继承 |

> **文件权限边界**
> - 本文件（`AGENTS.md`）、`CLAUDE.md`、`GEMINI.md` 以及 `.claude/settings.json` 中的 `attribution` 字段、`.gitignore`（含 `/.config/`、`/.worktrees/`、`/staging/*` 与 `!/staging/README.md`）与 `.gitattributes` 中的受管区块属于治理受管内容，禁止任何 AI 工具（含 `/init`、自动记忆写入或文档整理任务）未经 Issue 驱动流程直接修改、追加或覆盖。
> - 本仓自定义说明、技术命令和加严规则请写入 [PROJECT.md](PROJECT.md)，该文件归本仓自由维护。

## 写作与诚实纪律

- **自然准确的中文表达**：所有文档、Issue、PR、审查意见和汇报均使用自然、准确的中文完整句子（代码标识、命令与提交类型前缀除外）；不写电报体，不使用生造词或生搬硬套的黑话，能用一句话说清楚的内容不拆成两句。
- **客观据实、不迎合不臆断**：陈述保持客观克制，不夸大成果、不盲目附和；发现需求前提、规则或方案存在缺陷时直接指出并说明依据。所有结论必须以实际读取的文件、接口返回或命令输出为准，严禁编造事实、代码行为或测试结果。
- **明确区分验证边界**：汇报进度与结果时，必须清晰区分已验证事实、未验证项、合理推测与失败阻塞项；未实际执行或未通过验证的任务一律标注未完成，严禁以目测或推断代替验证。

## 工程实践原则（参考 Andrej Karpathy）

1. **先澄清再动手**：开工前把前提假设、边界和取舍说清楚；需求有歧义或多种理解时先确认，不靠猜测直接修改。
2. **简单优先**：只写解决当前问题所需的最少代码和配置，不凭空增加当下用不到的抽象层、扩展点或多余防御逻辑。
3. **只改该改的地方**：每一处改动都必须对应当前 Issue 目标，不顺手修改、重排或重构范围外的代码与注释；只清理本次改动产生的无用内容。
4. **用可验证目标推进**：把任务转化为具体、可执行的验收条件，修改后通过实际运行验证，不凭目测宣称完成。
5. **保持上下文精简**：只读取当前步骤真正需要的文件和信息，避免无关材料稀释核心约束。

## 主会话调度与全任务 Sub-Agent 化

- **主会话仅允许执行 4 项动作**：（1）读取入口文件、`PROJECT.md` 与按需路由配置；（2）拆解并派发独立 Sub-Agent；（3）汇总各 Sub-Agent 的已验证事实、未验证项、合理推测与失败阻塞项并向用户汇报；（4）在业务取舍、里程碑拍板、环境配置确认或 PR 人工批准时与用户交互。
- **显式禁止清单**：严禁主会话直接修改业务代码或文档、严禁主会话直接开展大范围代码库或外部调研、严禁主会话亲自执行代码审查或 Issue 复核。执行者与复核/审核者必须隔离为不同 Sub-Agent。
- **任务域与默认路由**：涵盖 `governance`、`docs`、`code`、`review`（PR 正式审查须派发全新、独立、只读的 Sub-Agent）、`research`；未自定义映射时统一回退为 `general-purpose`。

## 目录、`staging/` 与统一编号规范

- **`docs/` 目录规范**：本仓顶层核心文档使用全大写英文名（`REQUIREMENTS.md`、`GOVERNANCE.md`、`AI.md`、`FILE-SKELETON.md`、`DECISIONS.md`、`REVERSE-TESTS.md`、`OPERATIONS.md`），多语言镜像预留 `docs/en/`；消费仓推荐按需创建同名核心文档及 `adr/ADR-<N>-<slug>.md`、`poc/POC-<N>-<slug>.md`、`rfc/RFC-<N>-<slug>.md`、`incidents/INC-<N>-<slug>.md` 子目录。
- **本地非入仓目录**：过程产物放 `staging/issue-<N>/{notes,review,evidence,tmp}` 或 `staging/scratch/`（详见 [staging/README.md](staging/README.md)），并以 `staging/issue-<N>/notes/checkpoint.md` 绑定 Issue、角色、分支与授权范围滚动记录检查点（仅实施 Sub-Agent 可续跑与更新；主会话仅调度汇报；独立只读审查 Worktree 严禁接续实施；关键节点同步推送分支并在关联 Issue 留简短进展评论作跨机兜底）；本机私钥与 Secret 仅存工作区外层 `../.config/`（`0700`/`0600` 并设置 Dropbox 忽略），严禁读取、打印或入仓。
- **统一编号体系（严格不补 0）**：采用 `<PREFIX>-<N>`（单调递增、永久不复用，不与 `#<N>` 和 `M<N>` 重复），推荐 12 类前缀：需求与规格（`REQ`、`NFR`、`US`）、设计与探索（`ADR`、`POC`、`RFC`）、验证与风险（`AC` 为 Issue 内局部编号，跨单写 `#12/AC-1`；`TC`、`RT`、`RISK`）、演练与运维（`DRILL`、`INC`）。本仓既有的 `R-01` 至 `R-13` 反向测试编号保持不变，消费仓与新增反向测试统一使用 `RT-1` 体系。

## 端到端 Issue-Driven 开发流程与分支/Worktree 规范

1. **规划与建单**：盘点里程碑 -> 按五类原生 Type（`Task`、`Bug`、`Feature`、`Design`、`Spike`）起草 Issue，明确可验证的 `AC-*` 验收条件（多 PR/模块拆分原生 Sub-issue 并配 `blocked_by`）-> 派发独立 Sub-Agent 复核后发布（状态流转：`Backlog` -> `Todo` -> `In progress` -> `In review` -> `Done` / `Not planned` / `Duplicate`）。Comment 仅记录复核、进展、阻塞、脱敏证据、交接与关单说明。
2. **同步并建分支/Worktree**：执行 `git fetch --prune origin`，干净的 `main` 先 `git pull --ff-only origin main`，存在未提交改动时先向人汇报确认严禁擅自丢弃；从最新 `main` 切短期分支，格式为 `<type>/<issue号>-<slug>`（`<issue号>` 不补 0，`<slug>` 为小写字母数字单连字符），并行开发统一放在 `../.worktrees/gov/<type>-<issue号>-<slug>`（只读审查用 detached HEAD `../.worktrees/gov/review-pr-<pr号>`）。
3. **规范提交**：使用 SHA-256、强制 SSH 签名与 Conventional Commits 英文类型配中文摘要（白名单合法 GitHub App 豁免英文提交）；严禁任何 AI 工具出现在作者、提交者、`Co-authored-by` 或自动署名中（合法 GitHub App `[bot]` 不受限制）；严禁在提交说明中写 `Closes/Fixes/Resolves #N`。
4. **开 PR、监听远端辅助审查与门禁审查**：PR 正文恰好包含一条独立主引用行（中间交付用 `Refs #N`，仅合并即完成全部验收时才用 `Closes #N`）；推送新提交后先以 1–2 分钟作为首次等待窗口（非阻塞定时轮询等待远端辅助审查如 ChatGPT 针对当前完整 `headSha` 的结果；超时未返回可继续推进，迟到的有效意见仍须按当前完整 `headSha` 核对），待前置规则检查完成（`yantai/governance` 进入 `awaiting-auto-review` 阶段）且 CI 通过后，将远端辅助审查意见（若有）一并提供给**全新、独立、只读**的 `review` Sub-Agent 审查并经 `scripts/submit-review.ts`（Ed25519 私钥签名）提交 `yantai/auto-review` 明确二值结论。若远端辅助审查指出有效实质问题或本地审查返回 `request_changes`，无需等待人工介入，直接自主评估修正、重测并重审（遵守连续两轮失败止损红线），直至收敛后再通知管理员确认。
5. **人工确认、合并与清理**：待 PR 挂上 `awaiting-approval` 后，由活跃组织管理员点击 `yantai/governance` 检查页原生按钮或评论 `/yantai approve(-close) <12位短摘要>` 确认 -> `yantai-merger` 自动 Squash 合并并删分支 -> `yantai-admin` 显式关单 -> 清理本地 Worktree 与 `staging/issue-<N>/`。
- **红线**：同一验收条件连续两轮失败后停止重复修改并由独立 Sub-Agent 复现定位根因；禁止放宽检查掩盖失败；未经所有者在当前对话中针对具体仓库与 PR 编号给出一次性明确授权，严禁代发审批评论或执行合并，严禁使用 `--admin` 或 `--auto`。
