# YantaiApp 治理规范

本文规定 `YantaiApp` 组织的权威治理规则，文件分类与同步策略见 [FILE-SKELETON.md](FILE-SKELETON.md)，AI 协作制度见 [AI.md](AI.md)，设计取舍见 [DECISIONS.md](DECISIONS.md)，部署与运维操作见 [OPERATIONS.md](OPERATIONS.md)。当前已完成 M1 实现、M2 云端实测、M3 补丁同步及配置漂移恢复演练与 M3.1 治理入口升级（`M3.1 治理入口升级、消费仓规范与安全硬约束补齐` 里程碑已关闭，`#42`、`#43`、`#45` 3/3 全部完成），治理自动化服务与双治理仓 `Yantai governance required checks` 规则集均已上线运行。文中依赖云端治理服务的规则与门禁以现网实际部署版本为准，已合入 `main` 但尚未部署的改动自部署后才生效；现网部署版本的查验方式见 [OPERATIONS.md](OPERATIONS.md) 第 2.1 节，部署前的迁移与部署后的验收见第 6 节。

## 仓库边界与命名

- **治理仓 `YantaiApp/gov`**（本地 `gov.git`）：全组织唯一治理权威源和全部治理类 Issue 的唯一入口。
- **组织默认仓 `YantaiApp/.github`**（本地直接使用实体目录 `github.git` 映射远端 `.github`，禁止在本地保留 `.github` 目录名或软链接）：仅承载组织主页、默认社区文档和默认 Issue/PR 模板，关闭自身 Issues，变更通过跨仓引用 `YantaiApp/gov#<编号>` 推进。
- **特殊治理仓（`gov` 与 `.github`）治理文件策略**：两仓均不由 `yantai-writer[bot]` 自动覆盖同步受管治理文件；在这两个仓库执行 `/yantai sync` 仅恢复仓库设置、13 个组织标准标签与治理 Rulesets，不读取或覆盖治理文件，也不创建补丁 PR。`AGENTS.md` 第 2 节（特别是 `YantaiApp/.github` 与消费仓受管入口）中关于基线修订后如何生效的表述，在治理特殊仓下指通过各自仓的正式 PR、独立审查与活跃组织管理员审批合入，而非消费仓的自动文件覆盖同步；涉及受管基线修订时，统一先在 `YantaiApp/gov` 建单修订权威源，再按各仓正式 PR 流程合入（`YantaiApp/.github` 须跨仓引用 `YantaiApp/gov#<编号>`）。普通消费仓的受管只读文件保护与 `M0.x` 受控补丁同步不受此策略影响。
- **消费仓 `YantaiApp/<Repo>`**（本地 `<Repo>.git`）：所有业务、工具和文档仓库，远端名称仅允许大驼峰或小写连字符风格，连字符 `-` 最多 2 个，禁止首尾连字符、连续 `--` 和混用风格。
- 全部文档、Issue、PR、审查意见和汇报均使用自然、准确的中文完整句子（代码标识、命令与提交类型前缀除外）；不写电报体，不使用生造词或生搬硬套的黑话，能用一句话说清楚的内容不拆成两句。
- 多语言文档采用标准 BCP 47 代码预留（简体中文 `zh-CN`，英文 `en`）：根目录入口文件默认中文不加后缀，预留 `*.en.md`（如 `README.en.md`）；`docs/` 下默认直放简体中文，未来按语言代码建子目录（如 `docs/en/`）镜像同名文件；治理受管核心文件（`AGENTS.md`、`.github/gov/`、`staging/README.md`）仅保留单一权威中文版，不做双语并行维护。
- **消费仓 `docs/` 推荐骨架（按需创建，不建空壳）**：顶层 `REQUIREMENTS.md`、`ARCHITECTURE.md`、`DECISIONS.md`、`TESTS.md`（或 `REVERSE-TESTS.md`）、`OPERATIONS.md`，多篇子目录 `adr/ADR-<N>-<slug>.md`、`poc/POC-<N>-<slug>.md`、`rfc/RFC-<N>-<slug>.md`、`incidents/INC-<N>-<slug>.md` 及 `references/`（本地化外部参考文献快照，优先级低于本仓权威文档，默认不做 `docs/en/` 镜像，严禁凭据或超大二进制，建议注明来源与日期）；业务专题目录可自由扩展并在 `PROJECT.md` 登记，详见 [FILE-SKELETON.md](FILE-SKELETON.md)。
- **仓外知识文件禁令与文档冲突前置校验**：严禁引用仓库目录之外的本地知识/业务/源码/个人文件（仅豁免 `../.config/`［仅签名脚本按相对路径读取，AI 严禁读取或拷入；默认路径已随 `#43` 合入并验证，正式生效］、`../.worktrees/`、`/tmp/` 或 `%TEMP%` 这 3 类基础设施路径及受控调用治理仓 `scripts/submit-review.ts`），确需参考须建议用户脱敏后拷入 `docs/references/`。治理仓经授权修订 `AGENTS.md` 前须整篇排查矛盾并提方案经确认后写入；消费仓与默认仓修改 `PROJECT.md`、`.github/gov-ext/`、`docs/` 等延伸文档前须核对与 `AGENTS.md` 的一致性，确需改 `AGENTS.md` 须回 `YantaiApp/gov` 建单修订：普通消费仓再经 `M0.x` 补丁同步，组织默认仓作为特殊治理仓则经该仓的正式 PR、独立审查与管理员审批合入。

## Issue 生命周期与模板

一个 Issue 对应一个可独立验收的最小交付目标，避免把单次编辑或测试步骤拆成碎单。新 Issue 发出前必须经过一次独立复核，核对查重、中文表达、类型、验收条件、依赖和里程碑。

| 原生类型 | 表单文件（无数字编号） | 开工前须明确 | 验收依据 |
| --- | --- | --- | --- |
| Task | `task.yml` | 交付目标与可验证的完成条件 | 实际交付结果与核验记录 |
| Bug | `bug.yml` | 实际行为、预期行为及复现步骤与环境 | 修复前后对照及回归结果 |
| Feature | `feature.yml` | 使用场景、预期行为、边界与非目标 | 正常与异常场景验证结果 |
| Design | `design.yml` | 待决问题、关键约束与备选方案 | 取舍依据、影响范围与最终结论 |
| Spike | `spike.yml` | 核心问题与投入上限 | 实验记录、结论及局限 |

- **状态流转**：未整理进 `Backlog`，补齐条件后转 `Todo`，解除阻塞开工转 `In progress`，提交验收转 `In review`，验收失败退回 `In progress`，全部约定交付完成后关闭为 `Done`；取消用 `Not planned` 并写明原因，重复用 `Duplicate` 并链接原单。
- **Sub-issue 与 Comment 边界**：单一 PR 能收口的内部步骤不拆子单；跨模块或多 PR 独立验收时使用原生 Sub-issue（建议最多两层、2 至 7 个），并同步建立原生 `blocked_by` 阻塞关系。Comment 仅用于记录复核结论、进展与阻塞、脱敏验收证据、交接记录和关单说明，禁止在评论中口头修改需求而不更新正文。
- **派生子类型**：消费仓可在 `.github/gov-ext/issue-types.json` 中登记派生子类型（对应 `subtype:<名称>` 标签），但必须声明 `extends` 指向上述五类原生 Type 之一；云端检查强制核验二者一致，不一致时阻断放行。

### Issue 规划门禁、人工职责、豁免与存量策略

| 维度 | 强制范围 / 规则 | 判定主体 | 例外与边界 |
| --- | --- | --- | --- |
| 正文验收条件 | 开放且属五类原生 Type 的主 Issue 正文至少含一条**无前导缩进的顶层** `- [ ] AC-<N>` 或 `- [x] AC-<N>`（允许 `[X]`；`<N>` 为严格不补前导零的正整数，拒绝 `AC-01`、`AC-0`、非任务列表、缩进或嵌套子列表、代码围栏、缩进代码块及 HTML 注释内伪条目） | 机器强制（`yantai/governance` 含 TOCTOU 二次回读） | 见下表最小豁免 |
| 关联里程碑 | 开放主 Issue 默认关联**开放**里程碑（`milestone !== null && milestone.state === 'open'`）；跨仓主引用按主 Issue 所在仓判定，缺失或已关闭均阻断 | 机器强制（`yantai/governance` 含 TOCTOU 二次回读） | 见下表最小豁免；消费仓 `M0`/`M0.x` 蓝图单已自带开放里程碑与 `- [ ] AC-1`，天然通过 |
| AC 质量与独立规划复核 | 验收条件是否具体可验证、查重是否完整、拆单与里程碑是否合理 | 人工与规划复核负责 | 不做易伪造的纯正文关键词硬阻断；各实施 PR 另行执行 `yantai/auto-review` 独立审查 |
| Projects v2 / Planning Status | 组织授权令牌当前缺少 `read:project` 权限范围 | 待核验（暂不接入） | 补齐只读权限后另单核实配置并评估是否纳入 |

- **精确、最小的豁免矩阵**（仅豁免上述 `AC-<N>` 与开放里程碑两项规划检查；开放状态、标题正文非空、原生 Type、`subtype:*` 一致及 `blocked_by` 阻塞依赖仍强制校验）：
  1. 带有 `dependencies` 标签的依赖升级维护单（如 Dependabot 关联单）：属于**明示标签豁免**，信任边界依赖仓库标签管理与评审权限；
  2. 由 `yantai-admin[bot]` 创建、且标题以 `[投递异常]` 或 `[配置漂移]` 开头的自动运维告警单：必须同时校验标题前缀与 `authorLogin === 'yantai-admin[bot]'`，普通用户伪造标题或缺失作者身份一律阻断，且 `yantai-admin[bot]` 创建的非告警标题普通单仍须满足 `AC-<N>` 与开放里程碑。
- **存量与模板策略**：规划门禁仅对生效后的新 PR 或重新评估的开放 PR 生效，不追溯已合并、已关闭的历史单（如早期无里程碑合并的 `#48`）。消费仓 `M0` 与 `M0.x` 蓝图引导单已在 `packages/core/blueprints.ts` 中自带 `- [ ] AC-1` 与开放里程碑，天然通过检查；组织默认仓 `YantaiApp/.github` 五份 Issue 模板的 `- [ ] AC-1` 格式占位提示由该仓的独立 PR（`Refs YantaiApp/gov#56`）交付：提示仅通过各模板现有验收字段的 `placeholder` 与 `description` 提供填写引导，不预填内容，也不会写入 Issue 正文，不能代替真实验收条件；主 Issue 正文没有合法 `AC-<N>` 行且不属于上述豁免范围时，引用它的 PR 仍会被 `issue-missing-ac` 阻断。

## 里程碑与标签

- 治理仓 `YantaiApp/gov` 可自由规划多个里程碑。
- 每个消费仓仅有**一个**治理主里程碑 `M0 Yantai治理能力建设`，随首次自动接入完成后关闭且永不重开；后续治理能力同步使用点分补丁里程碑 `M0.1`、`M0.2`……（例如 `M0.1 治理能力同步：<摘要>`）并同步创建消费仓补丁 Issue，补丁 PR 合并核验通过后自动关闭。
- 消费仓业务里程碑命名为 `M<正整数> <简洁中文交付目标>`，调整目标时原地修改名称和描述，保留 GitHub 编号。
- 组织默认标签排除 `good first issue`、`help wanted`、`invalid`、`bug` 与 `enhancement`，统一采用 **13 个标准标签**：5 个协作默认标签（`documentation`、`dependencies`、`duplicate`、`wontfix`、`question`，中文描述）与 8 个受管治理标签（`governance`、`awaiting-approval`、`risk:low`、`risk:high`、`priority:urgent`、`priority:high`、`priority:medium`、`priority:low`，描述带 `[Yantai] ` 前缀）。标签同步工具 `reconcileLabels` 遵循**零自动删除业务与第三方标签**原则（无删除端点），已有且无受管前缀冲突的业务标签及第三方标签（如 `YantaiApp/gov` 保留的 `javascript`）绝不会被自动删除或覆盖；若存在与受管/扩展命名冲突但缺少 `[Yantai] ` / `[Ext] ` 标记的手工标签，同步会返回 `manual-required` 交人工核实。
- **双仓对齐现状与待核实项**：`YantaiApp/gov#58` Part A 已完成双仓标准标签对齐（证据见 [gov#58 对齐评论](https://github.com/YantaiApp/gov/issues/58#issuecomment-8113290298)）：`YantaiApp/.github` 删除 6 个零引用旧/非标标签（`bug`、`enhancement`、`good first issue`、`help wanted`、`invalid`、`accessibility`）并对齐至 `13/13`；`YantaiApp/gov` 更新 4 个协作默认标签为标准中文描述并严格保留第三方标签 `javascript`（其余 9 个标准标签原已一致）。GitHub 组织默认标签的网页端设置目前无只读 REST 端点，需由组织管理员在网页设置页或通过创建隔离新仓核实默认继承行为。
- 消费仓在 `.github/gov-ext/labels.json` 中按约定命名空间（`area:*`、`module:*`）派生自定义标签，禁止与 5 类原生 Issue Type、状态名、受管治理标签、`subtype:*` 或 `[Yantai]`/`[Ext]` 保留前缀冲突。

## 统一编号体系（严格不补 0）

所有非 GitHub 原生条目统一采用 `<PREFIX>-<N>` 格式（全大写前缀加不补前导零的正整数，如 `AC-1`、`ADR-10`），单调递增且永久不复用；废弃条目保留编号并注明状态。里程碑沿用 `M0`、`M0.1`、`M1`，Issue/PR 沿用 GitHub 原生 `#<N>`，不重复自造编号。

| 分组 | 前缀 | 含义与适用场景 | 作用域 | 示例 |
| --- | --- | --- | --- | --- |
| 需求与规格 | `REQ`、`NFR`、`US` | 功能需求、非功能需求、用户故事 | 仓库级 | `REQ-1`、`NFR-1`、`US-1` |
| 设计与探索 | `ADR`、`POC`、`RFC` | 架构决策、概念验证实验、重大变更提案 | 仓库级 | `ADR-1`、`POC-1`、`RFC-1` |
| 验证与风险 | `AC`、`TC`、`RT`、`RISK` | 验收条件（Issue 内局部编号，跨单写 `#12/AC-1`）、正向用例、反向用例、风险台账 | `AC` 局部，其余仓库级 | `AC-1`、`TC-1`、`RT-1`、`RISK-1` |
| 演练与运维 | `DRILL`、`INC` | 实测演练记录、线上故障复盘 | 仓库级 | `DRILL-1`、`INC-1` |

说明：`YantaiApp/gov` 既有已冻结的 `R-01` 至 `R-13` 反向测试编号保持不变；消费仓与新增反向测试统一采用不补 0 的 `RT-1` 体系。消费仓领域专属前缀须在 `PROJECT.md` 登记且不得与上述 12 类冲突。

## 提交、审核与合并

- 公开仓库强制使用 SHA-256 对象格式、`main` 默认分支和短期分支；短期分支命名格式为 `<type>/<issue号>-<slug>`（`<issue号>` 不补 0，`<slug>` 为小写字母数字单连字符，建议不超过 48 字符，如 `feat/42-agents-baseline`），系统保留 `main`、`chore/gov-sync-m0*` 与 `dependabot/*`。
- Git Worktree 严禁建在仓库目录内部，统一放在工作区外层 `../.worktrees/<repo短名>/<type>-<issue号>-<slug>`（分支名 `/` 换 `-`）；独立只读审查使用 detached HEAD `../.worktrees/<repo短名>/review-pr-<pr号>`。中断恢复时须遵循 [staging/README.md](../staging/README.md) 中的 `checkpoint.md` 角色边界（仅实施 Sub-Agent 可在原授权范围内续跑，主会话仅调度汇报，只读审查 Worktree 严禁接续实施）。
- 正式提交均须使用真实身份 SSH 签名，提交信息遵循 Conventional Commits（英文类型前缀配中文摘要；`dependabot[bot]` 等白名单合法 GitHub App 豁免英文提交限制）。
- 禁止任何 AI 工具（Claude、Copilot、Codex、Gemini、Cursor 等）出现在提交作者、提交者、`Co-authored-by` 或自动署名中；合法的 GitHub App `[bot]` 身份不受限制。
- 每个 PR 必须恰好在正文包含一条独立主引用行（例如 `Refs #12` 或跨仓 `Refs YantaiApp/gov#12`）；仅当 PR 合并即完成全部交付与验收时才可使用 `Closes #12`。提交说明和 PR 正文其他位置禁止写关闭指令。
- `main` 分支禁止强推和删除，强制线性历史、解决全部审核讨论、仅允许 Squash 合并且无常规绕过。
- **PR 三阶段硬门禁**：
  1. 前置审核与监听闭环：PR 推送后以 1–2 分钟作为首次等待窗口（非阻塞，超时可继续，迟到意见仍按当前完整 `headSha` 核对）等待远端辅助审查（`chatgpt-codex-connector` 等非阻塞参考）出结果；确定性检查 `yantai/governance` 完成前置规则检查（未提交审查前停留在 `awaiting-auto-review` 阶段，对客观规则硬阻断）；业务 CI 门禁以仓库是否激活 `Yantai repository required checks` Ruleset 为唯一权威来源——未激活时（如空仓、`M0`、特殊仓 `.github` 或首次提交 `.github/workflows/ci.yml` 的引导 PR）不阻断以避免引导死锁，激活后按该 Ruleset 声明的 `required_status_checks`（检查名与 `integration_id`）逐项强制核验（必须存在、若快照含 `headSha` 则须与当前提交一致、来源 `appId` 须严格匹配已声明的 `integration_id`、状态须为 `completed` 且结论仅允许 `success`，`in_progress`/`queued`/`neutral`/`skipped`/`failure`/`cancelled`/`timed_out`/`action_required` 一律阻断），且 TOCTOU 二次回读会对比规范化后的必需检查规则集合（启用状态及去重排序后的 `context + integrationId`，仅顺序变化放行，增删改或启停变化一律触发 `toctou-drift` 重评）；已登记的非阻塞辅助审查 App（`chatgpt-codex-connector`，App ID `1144995`）在未纳入该 Ruleset 时无论处于等待中或失败等任何状态均永不阻断合并，而其他未登记进该 Ruleset 的普通检查在合并前仍按原有 `otherBlocking` 保护机制聚合核验（仅允许 `completed` 且结论为 `success`/`neutral`/`skipped`）；`yantai/auto-review` 由本地独立只读审查通过 Ed25519 签名提交明确二值结论（`通过` / `不通过`）。若远端辅助审查指出有效实质问题或本地审查判定 `不通过`，无需等待人工介入，直接自主评估修正并重审（遵守连续两轮失败止损红线）；仅 `通过`（零 `blocker`）才放行至人工确认，不通过或未提交一律硬阻断。
  2. 前置审核完成后打标 `awaiting-approval`，并在 `yantai/governance` 检查页提供原生操作按钮（`批准并合并` 或 `批准暂不关单`）；命令行或手机端备用时支持在 PR 评论上方填写自然中文备注、末行附带 12 位短摘要指令 `/yantai approve <12位短摘要>`（`Refs`）或 `/yantai approve-close <12位短摘要>`（`Closes`，兼容完整 64 位），撤销使用 `/yantai revoke`（写入永久账本，删除评论无法恢复旧授权）。
  3. 二次回读（TOCTOU）校验通过且 D1 熔断开关允许后，由 `yantai-merger` 执行绑定 head SHA 的自动 Squash 合并并删除源分支，再由 `yantai-admin` 显式关闭本仓 `Closes #N` 关联单与开放的 `M0.x` 补丁里程碑。
- 未经所有者在当前对话中针对具体仓库和 PR 编号给出一次性明确授权，严禁 AI 代理代发审批评论或执行合并；严禁使用 `--admin`、`--auto` 以及任何常驻或间接授权。

### 每次克隆初始化及本地钩子与远端门禁分工

- **每次克隆先自检再启用**：Git 不会自动启用仓库内的钩子配置。每个消费仓新克隆应先运行只读自检 `node .github/gov/hooks/doctor.ts`（治理仓为 `node packages/hooks/scripts/doctor.ts`），确认 Node.js >= 24、Git >= 2.40、SHA-256、SSH 提交签名、`core.hooksPath` 实际生效路径以及受管钩子文件完整性与可执行权限（`pre-commit`、`commit-msg`、`pre-push` 与 `hook-runner.ts`）后，再运行 `--init`（或 `--enable-hooks`）仅在目标仓本地写入 `core.hooksPath`，重复执行结果幂等且不会修改全局 Git 配置；写入后会回读实际生效路径，若发现受管文件缺失/不可执行、本地已有自定义非受管 `core.hooksPath` 或被更高优先级的 `worktree` 级/命令行配置覆盖，工具会拒绝静默覆盖或误报启用并给出安全提示（仅本地自定义路径在人工确认后追加 `--force` 才替换）。独立克隆各有独立的 `.git/config`，需分别启用；linked worktree 默认共享主仓 `local` 配置，启用 `extensions.worktreeConfig=true` 时 `worktree` 级配置优先级高于 `local`，需由使用者显式管理。
- **本地钩子（快速护栏，可被 `--no-verify` 跳过）**：`pre-commit` 在提交前离线拦截 `main` 直提、受管只读文件或局部受管区块篡改、`staging/` 临时文件、`.config/` 与疑似敏感凭据、非 `.github` 仓模板路径以及缺失 SHA-256 或未开启提交签名；`commit-msg` 离线校验 Conventional Commits 英文类型与中文摘要并拦截 AI 署名和提前关闭指令；`pre-push` 联网拦截向 `main` 推送/强推/删除、不合规分支名和落后于远端的过期提交。
- **远端门禁（不可绕过的最终权威门禁）**：即使本地新克隆尚未启用钩子或提交时使用 `--no-verify` 跳过本地检查，GitHub Rulesets、`yantai/governance` 确定性规则检查、`yantai/auto-review` Ed25519 本地独立审查、仓库自有 CI（若有）与活跃组织管理员审批仍会在远端完整执行并阻断不合规合入。

## 新仓接入、补丁同步与例外

- **组织建仓规范**：新建正式消费仓时，必须选择公开仓库（`Public`）、`SHA-256` 对象格式和 `main` 默认分支，遵循命名规则，并**不要勾选或选择**自动初始化 `README.md`、许可证（`license`）或 `.gitignore`（保留完全空仓由自动化完成首次 `M0` 接入）。GitHub 建仓页可能默认勾选私有仓和 `SHA-1`，提交前请逐项确认；状态核验与异常处理见 [OPERATIONS.md](OPERATIONS.md)。
- 接入判定统一区分四类状态：**未满足条件**（`not-admitted`，如私有仓、已知 `SHA-1`、fork、归档、对象格式无法确认、默认分支非 `main`、预置 `README.md`/其他文件或存在其他 Git 引用）、**接入进行中**（`in-progress`）、**已接入**（`onboarded`）与**可恢复失败**（`recoverable-failure`，如熔断开关关闭、租约忙或需人工核验的半接入异常）。未满足条件的仓库一律拒绝自动写入且保护已有内容，绝不误报 `M0` 已完成。
- 全新公开 `SHA-256` 空仓在首次 `M0` 接入时由四个私有 App 全自动完成初始化、基线规则集、受管骨架 PR 合并、必需检查激活与关单。若 GitHub REST 未在建仓元数据中返回 `object_format`，仅在确认仓库无任何 Git 引用后执行最小 `README.md` 试探根提交以回读提交 SHA 长度；一旦回读发现为 `SHA-1`（40 位），立即中止后续全部写入，不创建规则集、标签、里程碑、接入单或 PR，不修改仓库设置，也不标记为已完成。
- 面向已有消费仓的 `M0.x` 治理补丁同步 PR 必须走与业务 PR 相同的三阶段人工确认流程，不允许跳过人工确认自动合入。
- 治理变更必须保持 [REVERSE-TESTS.md](REVERSE-TESTS.md) 的反向场景覆盖；例外须在关联 Issue 记录范围、理由、补偿措施、批准与到期时间，到期复核恢复。
