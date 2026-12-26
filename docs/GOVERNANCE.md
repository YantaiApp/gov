# YantaiApp 治理规范

本文规定 `YantaiApp` 组织的权威治理规则，文件分类与同步策略见 [FILE-SKELETON.md](FILE-SKELETON.md)，AI 协作制度见 [AI.md](AI.md)，设计取舍见 [DECISIONS.md](DECISIONS.md)，部署与运维操作见 [OPERATIONS.md](OPERATIONS.md)。当前已完成 M1 实现、M2 云端实测与 M3 补丁同步及配置漂移恢复演练，文中自动化服务与双治理仓必需检查均已正式生效。

## 仓库边界与命名

- **治理仓 `YantaiApp/gov`**（本地 `gov.git`）：全组织唯一治理权威源和全部治理类 Issue 的唯一入口。
- **组织默认仓 `YantaiApp/.github`**（本地直接使用实体目录 `github.git` 映射远端 `.github`，禁止在本地保留 `.github` 目录名或软链接）：仅承载组织主页、默认社区文档和默认 Issue/PR 模板，关闭自身 Issues，变更通过跨仓引用 `YantaiApp/gov#<编号>` 推进。
- **消费仓 `YantaiApp/<Repo>`**（本地 `<Repo>.git`）：所有业务、工具和文档仓库，远端名称仅允许大驼峰或小写连字符风格，连字符 `-` 最多 2 个，禁止首尾连字符、连续 `--` 和混用风格。
- 全部文档、Issue、PR、审查意见和汇报统一使用自然、准确的中文完整句子，不写电报体、不自造词、不挪用偏门行业词，能一句话说清楚不拆两句。
- 多语言文档采用标准 BCP 47 代码预留（简体中文 `zh-CN`，英文 `en`）：根目录入口文件默认中文不加后缀，预留 `*.en.md`（如 `README.en.md`）；`docs/` 下默认直放简体中文，未来按语言代码建子目录（如 `docs/en/`）镜像同名文件；治理受管核心文件（`AGENTS.md`、`.github/gov/`）仅保留单一权威中文版，不做双语并行维护。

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

## 里程碑与标签

- 治理仓 `YantaiApp/gov` 可自由规划多个里程碑。
- 每个消费仓仅有**一个**治理主里程碑 `M0 Yantai治理能力建设`，随首次自动接入完成后关闭且永不重开；后续治理能力同步使用点分补丁里程碑 `M0.1`、`M0.2`……（例如 `M0.1 治理能力同步：<摘要>`）并同步创建消费仓补丁 Issue，补丁 PR 合并核验通过后自动关闭。
- 消费仓业务里程碑命名为 `M<正整数> <简洁中文交付目标>`，调整目标时原地修改名称和描述，保留 GitHub 编号。
- 组织默认标签排除 `good first issue`、`help wanted`、`invalid`、`bug` 与 `enhancement`，保留 `documentation`、`dependencies`、`duplicate`、`wontfix`、`question` 以及受管标签 `governance`、`awaiting-approval`、`risk:low`、`risk:high`、`priority:urgent`、`priority:high`、`priority:medium`、`priority:low`。消费仓在 `.github/gov-ext/labels.json` 中按约定命名空间（如 `area:*`、`module:*`）派生自定义标签，禁止与原生类型、状态或治理保留前缀冲突。

## 提交、审核与合并

- 公开仓库强制使用 SHA-256 对象格式、`main` 默认分支和短期分支；正式提交均须使用真实身份 SSH 签名，提交信息遵循 Conventional Commits（英文类型前缀配中文摘要；`dependabot[bot]` 等白名单合法 GitHub App 豁免英文提交限制）。
- 禁止任何 AI 工具（Claude、Copilot、Codex、Gemini、Cursor 等）出现在提交作者、提交者、`Co-authored-by` 或自动署名中；合法的 GitHub App `[bot]` 身份不受限制。
- 每个 PR 必须恰好在正文包含一条独立主引用行（例如 `Refs #12` 或跨仓 `Refs YantaiApp/gov#12`）；仅当 PR 合并即完成全部交付与验收时才可使用 `Closes #12`。提交说明和 PR 正文其他位置禁止写关闭指令。
- `main` 分支禁止强推和删除，强制线性历史、解决全部审核讨论、仅允许 Squash 合并且无常规绕过。
- **PR 三阶段硬门禁**：
  1. 前置自动化审核必须全部完成：确定性检查 `yantai/governance` 对客观规则硬阻断；仓库自有 CI 必需检查（若已配置）必须通过；`yantai/auto-review` 由本地独立只读审查通过 Ed25519 签名提交明确二值结论（`通过` / `不通过`），仅通过（零 `blocker`）才放行至人工确认，不通过或未提交一律硬阻断（`chatgpt-codex-connector` 仅作非阻塞辅助参考）。
  2. 前置审核完成后打标 `awaiting-approval`，并在 `yantai/governance` 检查页提供原生操作按钮（`批准并合并` 或 `批准暂不关单`）；命令行或手机端备用时支持在 PR 评论上方填写自然中文备注、末行附带 12 位短摘要指令 `/yantai approve <12位短摘要>`（`Refs`）或 `/yantai approve-close <12位短摘要>`（`Closes`，兼容完整 64 位），撤销使用 `/yantai revoke`（写入永久账本，删除评论无法恢复旧授权）。
  3. 二次回读（TOCTOU）校验通过且 D1 熔断开关允许后，由 `yantai-merger` 执行绑定 head SHA 的自动 Squash 合并并删除源分支，再由 `yantai-admin` 显式关闭本仓 `Closes #N` 关联单与开放的 `M0.x` 补丁里程碑。
- 未经所有者在当前对话中针对具体仓库和 PR 编号给出一次性明确授权，严禁 AI 代理代发审批评论或执行合并；严禁使用 `--admin`、`--auto` 以及任何常驻或间接授权。

## 新仓接入、补丁同步与例外

- 全新公开 SHA-256 空仓在首次 `M0` 接入时由四个私有 App 全自动完成初始化、基线规则集、受管骨架 PR 合并、必需检查激活与关单。
- 面向已有消费仓的 `M0.x` 治理补丁同步 PR 必须走与业务 PR 相同的三阶段人工确认流程，不允许跳过人工确认自动合入。
- 治理变更必须保持 [REVERSE-TESTS.md](REVERSE-TESTS.md) 的反向场景覆盖；例外须在关联 Issue 记录范围、理由、补偿措施、批准与到期时间，到期复核恢复。
