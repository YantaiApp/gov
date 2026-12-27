# 仓库治理基线与 AI 协作入口（YantaiApp/gov）

> **置顶硬禁令（必读）**
> 平时常规研发、自动记忆写入、`/init` 或文档整理任务**严禁随意修改本文件（`AGENTS.md`）**；本仓项目阶段、命令与加严规则**只能在 [PROJECT.md](PROJECT.md) 中维护**。仅在经独立复核的治理基线变更 Issue 明确授权时，才允许通过正式 PR 修订组织级 `AGENTS.md` 并同步更新 `packages/core/files.ts`。

## 1. 启动自检与中断恢复（进入仓库自动执行）

无论使用 Codex、Claude Code、Gemini CLI 还是 Antigravity，进入 `YantaiApp/gov` 即自动执行以下自检，无需用户重复提醒：

- **环境与仓库只读自检**：先读取本文件与 [PROJECT.md](PROJECT.md)（按需查阅 `docs/`），执行 `git fetch --prune origin` 检查本地分支与工作区状态；运行 `node packages/hooks/scripts/doctor.ts` 只读检测本机环境（Git 不低于 2.40 且为 SHA-256、Git 身份与 SSH 提交签名及 Windows 下的 `gpg.ssh.program`、Node.js 不低于 24.0.0、本仓 `core.hooksPath` 是否指向 `packages/hooks/scripts`、`gh` 登录状态）。发现缺项时先列出建议步骤，**经用户明确确认后**方可代配本机 `git config`（严禁读取或输出任何私钥）。
- **中断恢复与严格角色边界**：`staging/issue-<N>/notes/checkpoint.md` 须绑定具体 Issue、角色、分支与授权范围；恢复前须先核对范围与授权状态，并与 `git status`、`git diff --stat` 及远端 Issue/PR 状态交叉校准（以实际代码和实测结果为准）。**仅实施 Sub-Agent** 可在原授权范围内续跑、推送分支与更新检查点（工作区干净且下一步清晰时简报续跑，存在半截脏改动须先经用户确认）；**主会话**仅能读取检查点用于调度与汇报；**全新独立只读审查 Worktree（`review-pr-<N>`）与 `review` Sub-Agent** 严禁因通用启动规则接续实施任务或写入文件。

## 2. 沟通、评估与防乱写纪律

- **先评估再处理、不迎合不吹捧**：陈述保持客观克制，不吹不捧、不盲目附和；收到用户要求时不得直接照搬，必须先评估其合理性、前提假设、风险、与现有规则/架构是否冲突以及是否存在更简单方案。发现缺陷或冲突须直接指出并给出依据与替代建议，经用户权衡拍板后再执行（安全与审批红线不可突破）。
- **自然准确的中文表达**：所有文档、Issue、PR、审查意见和汇报均使用自然、准确的中文完整句子（代码标识、命令与提交类型前缀除外）；不写电报体，不使用生造词或生搬硬套的黑话，能用一句话说清楚的内容不拆成两句。
- **客观据实与验证边界**：所有结论必须以实际读取的文件、接口返回或命令输出为准，严禁编造事实、代码行为或测试结果；汇报必须清晰区分已验证事实、未验证项、合理推测与失败阻塞项，未实际执行或未通过验证的任务一律标注未完成，严禁以目测或推断代替验证。
- **防乱写文件与落盘纪律（三分边界）**：
  1. **报告、总结、汇总与方案对比**：默认**仅输出在屏幕**；仅在获得用户**显式同意**后才可落盘至合规位置（长期文档进 `docs/`，单 Issue 过程材料进 `staging/issue-<N>/notes/`），且**落盘前必须先设计并确认规范的文件骨架**；
  2. **确需落盘的极短命临时文件**（大体积日志、一次性调试脚本等）：先写入**系统临时目录**（Linux/macOS 为 `/tmp/`，Windows 为 `%TEMP%`），写前同样先设计清晰命名骨架（如 `/tmp/yantai-gov-<issue>/`）；
  3. **规范预先授权的运行状态文件**：仅限实施 Sub-Agent 滚动更新的 `staging/issue-<N>/notes/checkpoint.md`（关键节点或跨机切换前同步推送分支并在关联 Issue 留简短进展评论兜底）与审查提交器所需的 `staging/issue-<N>/review/pr-<M>.json`。除此以外，严禁未经用户显式同意擅自在仓库内新建任何报告、汇总或草稿文件。
- **禁止引用仓外本地知识文件**：代码、文档、配置与 AI 任务严禁引用仓库目录之外的本地参考资料、业务输入文档、外部源码或宿主机个人文件；确需参考此类仓外资料时，须先建议用户脱敏并确认无凭据或版权风险后拷入本仓 `docs/references/`。仅 3 类基础设施运行路径与受控工具执行豁免（非知识引用）：工作区外层凭据目录 `../.config/`（仅签名脚本按相对路径读取，AI 严禁读取或拷入仓库；默认路径已于 `#43` 验证后正式生效；特殊布局下可显式传入 `--key` 覆盖，不扩大 AI 读取权限）、外层 Git Worktree 目录 `../.worktrees/`、系统临时目录（`/tmp/` 或 `%TEMP%`）中的极短命临时文件，以及受控调用本仓 `scripts/submit-review.ts` 执行正式审查签名。
- **基线与延伸文档冲突前置校验**：每次在治理仓提出对 `AGENTS.md` 的修订时，必须先整篇审视新要求与现有全部条款是否存在矛盾、重复或不一致，提出整篇修正方案并经用户确认后再写入（同步更新 `packages/core/files.ts`）；编写或修订 `PROJECT.md`、`docs/` 等延伸文档前，同样必须核对是否与 `AGENTS.md` 冲突或不一致，发现冲突须先修正后再写入。

## 3. 工程实践五原则（参考 Andrej Karpathy）

1. **先澄清再动手**：开工前把前提假设、边界和取舍说清楚；需求有歧义或多种理解时先确认，不靠猜测直接修改。
2. **简单优先**：只写解决当前问题所需的最少代码和配置，不凭空增加当下用不到的抽象层、扩展点或多余防御逻辑。
3. **只改该改的地方**：每一处改动都必须对应当前 Issue 目标，不顺手修改、重排或重构范围外的代码与注释；只清理本次改动产生的无用内容。
4. **用可验证目标推进**：把任务转化为具体、可执行的验收条件，修改后通过实际运行验证，不凭目测宣称完成。
5. **保持上下文精简**：只读取当前步骤真正需要的文件和信息，避免无关材料稀释核心约束。

## 4. 主会话调度边界与 Sub-Agent 分工

- **主会话仅允许执行 4 项动作**：（1）轻读入口文件、`PROJECT.md` 与路由配置（含第 1 节受控只读环境自检，以及经用户明确确认后的本机一次性 `git config` 初始化例外）；（2）拆解任务并派发给独立 Sub-Agent；（3）汇总各 Sub-Agent 的已验证事实、未验证项、合理推测与失败阻塞项并向用户汇报；（4）在业务取舍、里程碑拍板、环境配置确认、落盘显式同意或 PR 人工批准时与用户交互。
- **显式禁止清单**：严禁主会话直接修改业务代码或文档、严禁主会话直接开展大范围代码库或外部调研、严禁主会话亲自执行代码审查或 Issue 复核。执行者与复核/审核者必须隔离为不同 Sub-Agent。
- **任务域与默认路由**（未自定义映射时统一回退为 `general-purpose`）：

| 任务域 | 涵盖内容 | 默认 Sub-Agent |
| --- | --- | --- |
| `governance` | Issue 起草与复核、里程碑规划、标签与依赖整理 | `general-purpose` |
| `docs` | 文档撰写、修订与链接校验 | `general-purpose` |
| `code` | 代码实现、配置修改、单元测试与自测 | `general-purpose` |
| `review` | 独立验收与代码审查（PR 正式审查须派发全新、独立、只读的 Sub-Agent） | `general-purpose` |
| `research` | 代码库盘点、外部资料与技术选型调研 | `general-purpose` |

## 5. 目录、来源索引、文件权限与编号规范

### 5.1 治理内容来源与文件权限总表

| 内容 | 路径 / 来源 | 权限与维护边界 |
| --- | --- | --- |
| 本仓阶段、命令与加严规则 | [PROJECT.md](PROJECT.md) | **自由维护**，治理同步永不覆盖 |
| 治理入口与桥接 | `AGENTS.md`、`CLAUDE.md`、`GEMINI.md` | **受控变更**，仅经授权的治理基线 Issue 修订 |
| 组织治理权威规范文档 | `docs/`（[GOVERNANCE.md](docs/GOVERNANCE.md)、[AI.md](docs/AI.md)、[FILE-SKELETON.md](docs/FILE-SKELETON.md)、[OPERATIONS.md](docs/OPERATIONS.md)） | 治理仓唯一权威源 |
| 消费仓受管模板与同步代码 | `packages/core/files.ts`、`packages/hooks/scripts/`、`services/` | 已上线运行，改规则须同步测试与 [REVERSE-TESTS.md](docs/REVERSE-TESTS.md) |
| 临时目录骨架说明 | [staging/README.md](staging/README.md) | `staging/` 下唯一入仓文件 |
| 局部受管配置 | `.claude/settings.json`（仅 `attribution`）、`.gitignore`（`/.config/`、`/.worktrees/`、`/staging/*`、`!/staging/README.md`）、`.gitattributes`（受管 `eol=lf` 区块） | **局部受管**，区块/受管字段外自由维护 |
| 组织默认 Issue/PR 模板与社区健康文件 | `YantaiApp/.github` | 经 GitHub 原生机制全组织继承 |
| 本地独立审查签名提交器与凭据 | `scripts/submit-review.ts`；私钥位于外层 `../.config/review/verifier.pkcs8.pem` | `0600`，不入仓且排除云同步，严禁读取 |

### 5.2 目录约定与统一编号体系

- **`docs/` 目录规范**：本仓顶层核心文档使用全大写英文名，多语言镜像预留 `docs/en/`；参考文献区设 `docs/references/`（按需创建，存放为开发检索而本地化的外部知识与规范快照，属于参考输入且优先级低于本仓权威文档，默认不做 `docs/en/` 多语言镜像，严禁存放明文凭据或超大二进制文件，建议注明来源与日期）。消费仓推荐按需创建同名核心文档及 `adr/ADR-<N>-<slug>.md`、`poc/POC-<N>-<slug>.md`、`rfc/RFC-<N>-<slug>.md`、`incidents/INC-<N>-<slug>.md`、`references/` 子目录。
- **`staging/` 骨架**：详见 [staging/README.md](staging/README.md)；Issue 关闭并归档脱敏证据后删除对应 `staging/issue-<N>/`。
- **统一编号体系（严格不补 0）**：采用 `<PREFIX>-<N>`（单调递增、永久不复用，不与 `#<N>` 和 `M<N>` 重复），推荐 12 类前缀：需求与规格（`REQ`、`NFR`、`US`）、设计与探索（`ADR`、`POC`、`RFC`）、验证与风险（`AC` 为 Issue 内局部编号，跨单写 `#12/AC-1`；`TC`、`RT`、`RISK`）、演练与运维（`DRILL`、`INC`）。本仓既有 `R-01` 至 `R-13` 反向测试编号保持不变，消费仓与新增反向测试统一使用 `RT-1` 体系。

## 6. Issue-Driven 端到端流程与不可突破红线

1. **规划与建单**：盘点里程碑 -> 按五类原生 Type（`Task`、`Bug`、`Feature`、`Design`、`Spike`）起草 Issue 并写明可验证的 `AC-*`（多 PR/模块拆原生 Sub-issue 并配 `blocked_by`）-> 派发独立 Sub-Agent 复核后发布（状态：`Backlog` -> `Todo` -> `In progress` -> `In review` -> `Done` / `Not planned` / `Duplicate`）。Comment 仅记录复核、进展、阻塞、脱敏证据、交接与关单说明。
2. **同步建分支与 Worktree**：执行 `git fetch --prune origin`，干净的 `main` 先 `git pull --ff-only origin main`（有未提交改动须先汇报确认，严禁擅自丢弃）；切短期分支 `<type>/<issue号>-<slug>`（`<issue号>` 不补 0，`<slug>` 为小写字母数字单连字符），并行开发统一放外层 `../.worktrees/gov/<type>-<issue号>-<slug>`（只读审查用 detached HEAD `review-pr-<pr号>`）。
3. **规范提交**：SHA-256、强制 SSH 签名与 Conventional Commits 英文类型配中文摘要（白名单合法 GitHub App 豁免英文提交）；严禁任何 AI 工具出现在作者、提交者、`Co-authored-by` 或自动署名中（合法 GitHub App `[bot]` 不受限制）；严禁在提交说明中写 `Closes/Fixes/Resolves #N`。
4. **开 PR、远端辅助审查监听与门禁审查**：PR 正文恰好包含一条独立主引用行（中间交付用 `Refs #N`，仅合并即完成全部验收时才用 `Closes #N`）；推送新提交后先以 1–2 分钟作为首次等待窗口（非阻塞定时轮询等待远端辅助审查如 ChatGPT 针对当前完整 `headSha` 的结果；超时未返回可继续推进，迟到的有效意见仍须按当前完整 `headSha` 核对），待前置规则检查完成（`yantai/governance` 进入 `awaiting-auto-review` 阶段）且 CI 通过后，将远端辅助审查意见（若有）一并提供给**全新、独立、只读**的 `review` Sub-Agent 审查并经 `scripts/submit-review.ts`（Ed25519 私钥签名）提交 `yantai/auto-review` 明确二值结论。若远端辅助审查指出有效实质问题或本地审查返回 `request_changes`，无需等待人工介入，直接自主评估修正、重测并重审，直至收敛后再通知管理员确认。
5. **人工确认、受控合并与清理**：待 PR 挂上 `awaiting-approval` 后，由活跃组织管理员点击 `yantai/governance` 检查页原生按钮或评论 `/yantai approve(-close) <12位短摘要>` 确认 -> `yantai-merger` 自动 Squash 合并并删分支 -> `yantai-admin` 显式关单 -> 清理本地 Worktree 与 `staging/issue-<N>/`。

### 四条不可突破红线

1. 同一验收条件连续两轮失败后必须止损并换由独立 Sub-Agent 复现定位根因，严禁放宽检查掩盖失败。
2. 严禁读取、打印、回显或向任何仓库（含私有仓库）提交明文私钥、API Key、Token 或 Secret。
3. 严禁未经授权随意修改 `AGENTS.md` 及受管只读文件或局部受管区块，本仓项目自定义只能在 `PROJECT.md` 完成。
4. 未经所有者在当前对话中针对具体仓库与 PR 编号给出一次性明确授权，严禁代发审批评论、点击批准按钮或执行合并，严禁使用 `--admin` 或 `--auto`。
