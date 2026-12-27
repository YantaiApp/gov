# YantaiApp 组织与仓库治理需求规格说明书（v1.0）

> 状态说明：本文为 `YantaiApp` 治理需求规格说明书。M0 规范底座、M1 核心代码与离线反向测试、M2 云端四 App 部署与 `yantai-test` 端到端实测、M3 补丁同步与配置漂移恢复演练、M3.1 治理入口升级（`M3.1 治理入口升级、消费仓规范与安全硬约束补齐` 里程碑已关闭，`#42`、`#43`、`#45` 3/3 全部完成）均已落地验证；线上真实资源 ID 与实测终态以 [OPERATIONS.md](OPERATIONS.md) 为准。

## 1. 建设目标与命名约定

### 1.1 建设目标

面向 Windows、macOS 和 Linux 多设备协作以及 AI 深度参与的研发场景，建设一套以 GitHub 与 Cloudflare 为运行底座的组织级治理体系，核心流程为“Issue 驱动、前置自动化与本地独立审查、人工确认后受控自动合并、消费仓自包含”。全部治理裁决在远端强制执行，本地仅保留极简、零依赖的防误操作钩子。

### 1.2 组织标识与集中配置约定

- 正式组织名称为 `YantaiApp`，标题简称为 `Yantai`（例如 `M0 Yantai治理能力建设`），短标识与命令前缀为 `yantai`（例如 `yantai/governance`、`/yantai approve`）。
- 全部代码、模板和配置均通过治理仓的 [packages/core/brand.ts](../packages/core/brand.ts) 或部署环境变量集中引用，便于后续维护与跨组织复用。

### 1.3 三类仓库定义与命名规则

| 仓库角色 | GitHub 远端名 | 本地工作区目录 | 职责边界 |
| --- | --- | --- | --- |
| 治理仓 | `YantaiApp/gov` | `gov.git` | 无论组织名称为何，治理仓均固定命名为 `gov`；它是全组织唯一的治理规范源、自动化源码仓、部署配置仓，以及全部治理类 Issue 的唯一入口。 |
| 组织默认仓 | `YantaiApp/.github` | `github.git` | GitHub 平台保留的组织级默认社区健康文件仓库，本地禁止使用 `.github` 目录名或软链接以免被编辑器、Git 或 AI 工具误识别为父工作区配置，直接使用实体目录 `github.git` 映射远端 `.github`。本仓仅承载组织主页、社区文档和默认 Issue/PR 模板，关闭自身 Issues（`has_issues: false`），变更通过跨仓引用 `YantaiApp/gov#<编号>` 推进，接受治理仓同等约束。 |
| 消费仓 | `YantaiApp/<Repo>` | `<Repo>.git` | 除 `gov` 与 `.github` 外的全部业务、工具和文档仓库，自动接入 `M0` 治理能力并在本仓内自包含所需说明，按受控扩展区自行维护项目配置。 |

消费仓远端名称仅允许大驼峰（如 `YantaiCore`）或小写连字符风格（如 `yantai-core`），本地克隆目录统一带 `.git` 后缀（如 `YantaiCore.git`、`yantai-core.git`）；连字符 `-` 最多允许 2 个，禁止首尾连字符、连续 `--` 以及大小写与连字符混用。

### 1.4 语言与表达总则

- **自然准确的中文表达**：所有文档、Issue、PR、审查意见和汇报均使用自然、准确的中文完整句子（代码标识、命令与提交类型前缀除外）；不写电报体，不使用生造词或生搬硬套的黑话，能用一句话说清楚的内容不拆成两句。
- **客观据实、不迎合不臆断**：陈述保持客观克制，不夸大成果、不盲目附和；发现需求前提、规则或方案存在缺陷时直接指出并说明依据。所有结论必须以实际读取的文件、接口返回或命令输出为准，严禁编造事实、代码行为或测试结果。
- **明确区分验证边界**：汇报进度与结果时，必须清晰区分已验证事实、未验证项、合理推测与失败阻塞项；未实际执行或未通过验证的任务一律标注未完成，严禁以目测或推断代替验证。

- **白名单机器人英文豁免**：`dependabot[bot]` 等白名单内的合法 GitHub App 豁免提交摘要与 PR 标题须含中文的限制，避免自动依赖更新被误拦。
- **多语言文档预留规范**：语言代码统一采用标准 BCP 47 格式（简体中文 `zh-CN`，英文 `en`）。GitHub 根入口文件（`README.md`、`CONTRIBUTING.md`、`SECURITY.md` 等）默认中文不加后缀，预留 `*.en.md`（如 `README.en.md`）并在顶部互链；`docs/` 下默认直放简体中文，未来新增语言时按语言代码建子目录（如 `docs/en/`）镜像同名文件；治理受管核心文件（`AGENTS.md`、`.github/gov/`、`staging/README.md`）仅保留单一权威中文版，不做双语并行维护。

## 2. GitHub 端配置需求

### 2.1 组织级基础配置（GitHub Free 公开仓方案）

- 成员默认仓库权限为 `read`，默认分支统一为 `main`。
- Actions 启用范围设为 `all`，仅允许使用 GitHub 官方 Actions、Verified Creators 和 `YantaiApp/*`（`allowed_actions: selected`）。
- 强制开启 `sha_pinning_required: true`，要求全部工作流引用的 Action 锁定完整 40 位提交 SHA；默认工作流令牌为只读，禁止工作流创建或批准 PR。
- 启用五类原生 Issue Type（`Task`、`Bug`、`Feature`、`Design`、`Spike`）、原生 Issue Fields（`Priority`、`Start date`、`Target date`、`Effort`）和原生 Planning Statuses（`Draft`、`Backlog`、`Todo`、`In progress`、`In review`、`Done`、`Not planned`、`Duplicate`）。

### 2.2 四个私有 GitHub App（四权分立与最小权限）

为避免每次新建仓库都必须人工到 GitHub 网页勾选授权，四个私有 App 统一采用 `All repositories` 全仓安装，并通过职责拆分落实最小权限隔离：

| App 标识 | 职责范围 | 最小权限 | Webhook 订阅 |
| --- | --- | --- | --- |
| `Yantai Admin`（`yantai-admin`） | 对齐仓库设置与安全开关，管理 Rulesets、Issue、里程碑和标签，接收事件并产出必需检查 `yantai/governance` | 写：`administration`、`checks`、`issues`、`pull_requests`（仅标签与状态维护）；读：`contents`、`members`、`metadata` | 开启：`repository`、`pull_request`、`issue_comment`、`check_run`、`issues`、`issue_dependencies`（`issues` 与 `issue_dependencies` 是 App 既有的现网订阅，核对记录见 PR `#70`；Worker 入口按事件与动作白名单硬过滤，自 PR `#70`（`#59`）起放行 `issue_dependencies` 的 `blocked_by_added`、`blocked_by_removed` 与 `issues` 的 `closed`、`reopened`，其余零入队零写入，该处理能力随包含 PR `#70` 的 Worker 版本部署后生效；不订阅 `check_suite`） |
| `Yantai Writer`（`yantai-writer`） | 为空仓创建签名根提交，推送受管同步分支，创建或更新受管接入与补丁 PR | 写：`contents`、`pull_requests`；读：`metadata` | 关闭 |
| `Yantai Reviewer`（`yantai-reviewer`） | 校验本地独立审查的 Ed25519 签名提交，发表结构化中文 Review，产出必需检查 `yantai/auto-review` | 写：`checks`、`pull_requests`（仅评论与 Review）；读：`contents`、`issues`、`metadata` | 关闭 |
| `Yantai Merger`（`yantai-merger`） | 仅在全部前置检查与人工确认通过且熔断开关允许后，执行绑定 head SHA 的 Squash 合并并删除源分支 | 写：`contents`、`pull_requests`；读：`metadata` | 关闭 |

可按需接入 `chatgpt-codex-connector`（基于 ChatGPT Plus 订阅）作为可选、非阻塞的第二参考审查，建议通过手动评论 `@codex review` 按需触发，不纳入必需检查门禁；治理白名单须将其识别为合法第三方 App，并在权限文档中记录其较宽写入权限的风险边界。

### 2.3 Cloudflare 云端基础设施配置

- **Worker 路由与安全响应头**：本组织路由为 `https://cfworker-yantaiapp.ipzz.net/gov/governance/*`（遵循 `https://cfworker-{org}.ipzz.net/gov/governance/*` 规范，`ROUTE_PREFIX = "/gov/governance"`，Webhook 入口 `/github`，关闭 `workers_dev`，启用 `fetch_redirect_error` 兼容标志）；全部响应固定携带 `X-Content-Type-Options: nosniff`、`Cache-Control: no-store`、`X-Frame-Options: DENY` 与 `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'`，拒绝裸 `/github`、非法前缀和路径穿越。
- **D1 数据库核心表**：包含 `deliveries`（投递 ID 去重与 30 天终态滚动清理）、`delivery_outbox`（入队补偿与消费防重状态机、租约与退避元数据）、`repository_leases`（按仓库名串行协调租约，默认 5 分钟 / 300 秒过期）、`repository_onboarding`（`M0` 接入续跑进度与完成标记）、`sweep_cursors`（`*/15 * * * *` 开放 PR 巡检的跨页续跑游标）、`revocations`（按 `(repository_id, pr)` 永久记录最新撤销 ISO-8601 时间戳）、`automation_controls` 与 `automation_control_audit`（受控自动合并熔断开关与同批事务审计记录）。
- **Queues 队列**：主队列（批大小 1、并发 1、最多重试 5 次）配合死信队列；队列消息使用独立 `QUEUE_SECRET` 签名，仅携带最小路由与指令解析字段，严禁写入任何凭据或私钥。
- **Cron 定时巡检**：每 15 分钟分页补扫全组织公开仓的开放 PR；每 6 小时核对全组织公开仓配置，发现非受管漂移时幂等维护漂移告警 Issue。
- **本地独立审查与 Ed25519 验签端点**：Worker 已彻底移除远程 LLM API 调用与相关密钥，仅配置 `REVIEW_VERIFIER_PUBLIC_KEY`（Ed25519 SPKI 公钥）。本地独立只读审查完成（可参考 `chatgpt-codex-connector` 的非阻塞评论）后，通过 `scripts/submit-review.ts` 使用本机 `0600` 私钥签发明确二值结论（`approve` 且零 `blocker` 为通过，`request_changes` 为不通过）并 POST 至 `/gov/governance/review-submit`；Worker 完成流式体积校验、验签、短 TTL 与 nonce 防重放、最新 `headSha` 与撤销时序校验后，由服务端重算摘要并发布 `yantai/auto-review`（`success` 或 `failure`）与中文 PR Review。
- **Secrets 管理**：四个 App 的 PKCS#8 私钥、`WEBHOOK_SECRET`、`QUEUE_SECRET` 仅存于 Cloudflare Workers Secrets；本地凭据统一置于工作区外层 `<workspace>/.config/`（目录 `0700`、敏感文件 `0600`，按 `review/`、`github-apps/`、`secrets/` 分类，设置 Dropbox 忽略属性排除云同步），本地审查签名私钥为 `<workspace>/.config/review/verifier.pkcs8.pem`，严禁进入任何 Git 仓库或上传云端。

### 2.4 私有仓库与多设备密钥边界

- 内部资料可建立私有仓库，但因 GitHub Free 组织不支持私仓 Rulesets，治理 Worker 显式跳过私有仓库，仅对公开仓执行 Rulesets 强治理。
- 严禁向任何仓库（包括私有仓库）提交明文私钥。多设备场景下，每台设备各自独立生成 SSH 提交签名密钥并将公钥登记到 GitHub 账号；App 私钥和 API Key 仅通过密码管理器或强口令加密后的密文做容灾备份。

## 3. 仓库端配置需求

### 3.1 公开仓库基础属性与自动对齐项

- 建仓前置条件：公开仓库（`visibility: public`）、非 fork、默认分支 `main`、强制 `hash_algorithm = sha256`（Worker 在任何写入前核验，非 SHA-256 立即拒绝），且空仓创建时不勾选自动初始化文件。
- 由 `yantai-admin` 自动对齐、写后有界回读并定期巡检修复的开关：允许 Squash 合并、禁止 merge commit 与 rebase 合并、关闭 GitHub 原生 `allow_auto_merge`（自动合并仅由 `yantai-merger` 受控执行）、启用 `delete_branch_on_merge`、启用 `secret_scanning`、`secret_scanning_push_protection`、`dependabot_security_updates` 与 `private-vulnerability-reporting`，并对齐 Actions 只读与 SHA 锁定策略。

### 3.2 逐仓分支 Rulesets（均启用且无绕过主体）

1. **`Yantai main baseline`**（匹配 `refs/heads/main`）：禁止删除、禁止强推、强制提交签名、强制线性历史、强制通过 PR 合入、推送新提交自动撤销过期审核、必需原生批准数为 0、强制解决全部审核讨论、仅允许 `squash` 合并。
2. **`Yantai governance required checks`**（接入完成后激活，匹配 `refs/heads/main`）：开启严格状态检查，绑定 `yantai/governance`（对应 `yantai-admin` App ID）与 `yantai/auto-review`（对应 `yantai-reviewer` App ID）。
3. **`Yantai repository required checks`**（可选加严）：消费仓如需增加自有产品 CI 必需检查，须新建该独立 Ruleset 并为每项检查显式绑定正整数 `integration_id`，不得修改或替代前两套治理 Rulesets。

### 3.3 里程碑体系与蓝图冻结时机

- 治理仓 `YantaiApp/gov` 可自由划分多个里程碑（如 `M0`、`M1`、`M2`）。
- 每个消费仓仅有**一个**主治理里程碑 `M0 Yantai治理能力建设`，随全新空仓首次自动接入完成后关闭且永不重开。
- 后续治理仓向消费仓同步更新治理能力时，采用点分补丁里程碑 `M0.1`、`M0.2`……（格式为 `M0.<序号> 治理能力同步：<摘要>`）并同步创建消费仓补丁 Issue，补丁 PR 合并核验通过后自动关闭该补丁 Issue 与 `M0.x` 里程碑。
- 消费仓业务里程碑统一命名为 `M<正整数> <简洁中文交付目标>`，调整目标时原地更新名称和描述，保留 GitHub 里程碑编号。
- **蓝图冻结时机**：消费仓初始化时自动创建的 `M0` 里程碑描述、接入主单正文以及后续 `M0.x` 补丁 Issue 模板，不在 M0 阶段提前写死，而是在 **M1 治理仓代码与离线测试全部完成后、进入 M2 云端部署前** 统一规划定稿并纳入集成测试校验。

### 3.4 标签与 Issue Type 派生机制

- 组织默认标签剔除 GitHub 原生中无用或与原生 Type 重复的标签（`good first issue`、`help wanted`、`invalid`、`bug`、`enhancement`），保留协作标签（`documentation`、`dependencies`、`duplicate`、`wontfix`、`question`）与受管治理标签（`governance`、`awaiting-approval`、`risk:low`、`risk:high`、`priority:urgent`、`priority:high`、`priority:medium`、`priority:low`）。
- 消费仓可在 `.github/gov-ext/labels.json` 中按受控命名空间（如 `area:*`、`module:*`）派生自定义标签，禁止与原生 Type、Planning Status 或治理保留前缀冲突，由云端自动同步到仓库 Labels。
- 组织原生启用五类 Issue Type（`Task`、`Bug`、`Feature`、`Design`、`Spike`）。消费仓可在 `.github/gov-ext/issue-types.json` 中定义派生子类型（同步为 `subtype:<名称>` 标签），每项必须声明 `extends` 指向上述五类之一；`yantai/governance` 核验主 Issue 时，若存在 `subtype:*` 标签，必须确认其已登记且当前 Issue 原生 Type 与 `extends` 目标一致，否则阻断放行。

## 4. 本地文档体系与消费仓双区骨架

完整的文件分类、同步策略、局部受管块规则和禁止同步黑名单以 [FILE-SKELETON.md](FILE-SKELETON.md) 为准。关键要求如下：

- **组织默认仓（`YantaiApp/.github`）**：根目录维护社区健康文档，`profile/README.md` 维护组织主页，`.github/ISSUE_TEMPLATE/` 维护无数字编号的六份 YAML（`config.yml`、`task.yml`、`bug.yml`、`feature.yml`、`design.yml`、`spike.yml`），`.github/PULL_REQUEST_TEMPLATE.md` 维护默认 PR 模板。
- **消费仓受管只读区（Managed）**：`AGENTS.md`、`CLAUDE.md`、`GEMINI.md`、`staging/README.md`、`.github/gov/GOVERNANCE.md`、`.github/gov/AGENTS-POLICY.md`、`.github/gov/MANIFEST.json`、`.github/gov/hooks/` 为整文件受管；`.claude/settings.json`（仅 `attribution` 字段）、`.gitignore`（包含 `/.config/`、`/.worktrees/`、`/staging/*` 与 `!/staging/README.md`）与 `.gitattributes`（均使用 `# BEGIN yantai-gov managed` / `# END yantai-gov managed` 区块）为局部受管。`MANIFEST.json` 不包含自身摘要，避免自引用循环。
- **消费仓受控扩展区（Seed-Once）**：首次 M0 接入时生成 `PROJECT.md`、`README.md`、`.github/gov-ext/labels.json`、`.github/gov-ext/issue-types.json`、`.github/gov-ext/agents.json` 与 `.github/gov-ext/hooks/` 目录占位，第二次及以后永不覆盖。
- **`AGENTS.md` 精炼自包含**：根目录 `AGENTS.md` 保持精炼自然中文，顶部明确核心开发理念与进入仓库后的自动启动自检，写全全部硬铁律并引导阅读本仓自包含的 `.github/gov/GOVERNANCE.md`、`.github/gov/AGENTS-POLICY.md`、`PROJECT.md` 与 `.github/gov-ext/agents.json`；消费仓受管生成的 `CLAUDE.md` 与 `GEMINI.md` 将直接用 `@` 语法同时引入 `AGENTS.md`、`PROJECT.md`、`.github/gov/GOVERNANCE.md` 和 `.github/gov/AGENTS-POLICY.md`（治理仓与组织默认仓本身不生成消费仓受管目录 `.github/gov/`，故仅引入 `AGENTS.md` 与 `PROJECT.md` 以避免悬空引用），确保 Codex、Claude Code、Gemini CLI 与 Antigravity 启动即完整掌握开发理念与规则，无需跨仓查阅治理仓。
- **跨平台保障**：通过局部受管 `.gitattributes` 强制代码、文档、JSON、YAML 和钩子脚本统一使用 LF 换行符，防止 Windows CRLF 破坏校验和与钩子执行。

## 5. 核心代码与运行时流程需求

### 5.1 技术栈与模块边界

统一采用 Node.js 24 原生 TypeScript 类型擦除（`erasableSyntaxOnly: true`、无构建步骤、零运行时第三方依赖）、Cloudflare Workers、D1、Queues 以及内置 `node:test` 与 `node:sqlite`。`packages/core/` 严禁导入任何 `node:*` 模块，确保可在 Cloudflare Workers 与本地 Node.js 两侧直接复用。

### 5.2 PR 三阶段硬门禁状态机

1. **阶段一：前置自动化审核（缺一不可）**
   - `yantai/governance`（由 `yantai-admin` 产出，对客观规则执行**硬阻断**）：校验公开 SHA-256 仓库、开放非草稿 PR、目标 `main`、全部提交有效签名、Conventional Commits 英文类型加中文摘要（白名单合法 GitHub App 豁免英文提交）、禁止所有 AI 工具署名（放行合法 GitHub App `[bot]`）、正文恰好一条独立主引用（其他位置与提交说明禁止关闭指令）、主 Issue 开放非空且属于五类原生类型、派生 `subtype:*` 与 `extends` 一致、原生 `blocked_by` 全部关闭、受管只读文件仅允许 `yantai-writer[bot]` 修改、扩展区 JSON 符合 Schema，并执行有界分页（变更文件上限 300、提交上限 100、阻塞依赖上限 100、PR 评论上限 200，超限直接阻断）。
   - 仓库自有产品 CI 必需检查（若已配置）。
   - `yantai/auto-review`（由 `yantai-reviewer` 在验证 Ed25519 签名提交后产出）：采用**明确二值结论**——仅当本地独立只读审查明确判定 `approve`（通过）且零 `blocker` 时发布 `success`（标题“本地审查结论：通过”）并推进至阶段二；判定 `request_changes`（不通过）时发布 `failure`（标题“本地审查结论：不通过”）并硬阻断；未提交、`approve` 夹带 `blocker`、签名无效、过期或 `headSha` 不匹配时一律拒收或阻断。
2. **阶段二：推送人工确认**
   - 自动打标 `awaiting-approval`，汇总自动化规则检查与本地独立审查报告。
   - 计算 SHA-256 绑定摘要（绑定仓库 ID、Issue、PR、Base/Head SHA、协议版本、Issue 摘要、自动审核报告摘要和 `Refs`/`Closes` 模式），在 `yantai/governance` 检查页提供原生操作按钮（`批准并合并` / `批准暂不关单`），并附带 12 位短摘要备用命令（兼容完整 64 位与上方中文备注）：中间 PR 使用 `/yantai approve <12位短摘要>`，最终交付 PR 使用 `/yantai approve-close <12位短摘要>`，撤销使用 `/yantai revoke`。
3. **阶段三：人工确认后受控自动 Squash 合并**
   - 活跃组织管理员可通过以下任一方式完成确认：点击 `yantai/governance` 检查页原生操作按钮（其所属 Check Run 的 `completed_at` 须严格晚于 D1 `revocations` 中记录的最大撤销时间，杜绝撤销前点击延迟到达绕过），或发表未编辑的确认评论（评论创建时间须严格晚于最大撤销时间）。
   - `yantai/governance` 针对两种审批路径均执行 TOCTOU 二次全量回读校验（PR、Issue、Ruleset、撤销账本、评论原文及审批人活跃管理员身份均未发生变化）后变为通过状态。
   - `yantai-merger` 确认全部必需检查通过且 D1 熔断开关允许后，执行绑定 head SHA 的 Squash 合并并删除源分支；随后由已有 `issues: write` 权限的 `yantai-admin` 显式关闭本仓 `Closes #N` 关联单与开放的 `M0.x` 补丁里程碑。

### 5.3 新仓全自动 M0 接入与消费仓 `M0.x` 补丁同步

- **全新空仓首次 M0 接入**：收到公开 SHA-256 空仓的 `repository.created` 事件后，自动完成命名与格式校验、对齐仓库设置/安全开关/默认标签、创建 `M0 Yantai治理能力建设` 与中文接入 Task、由 `yantai-writer` 创建签名根提交与受管骨架 PR、创建 `Yantai main baseline`、由 `yantai-merger` 在严格核验空仓单根提交与受管文件树后自动 Squash 合并初始 PR，最后由 `yantai-admin` 激活 `Yantai governance required checks` 并关闭接入 Task 与 `M0`。
- **已有消费仓 `M0.x` 补丁同步**：出于安全隔离（避免同 Worker 凭据异常时静默向全组织消费仓主线注入恶意本地钩子，论证见 [DECISIONS.md](DECISIONS.md)），所有面向已有消费仓的 `M0.x` 补丁同步 PR 必须走与业务 PR 相同的三阶段流程（自动审核 → 人工确认 → 自动合并），合并回读无漂移后再自动关闭补丁 Issue 与 `M0.x` 里程碑。

### 5.4 本地极简钩子（`.github/gov/hooks/`）

本地钩子使用 Node.js 24 原生 TypeScript 编写，零第三方依赖；各钩子入口为 2 行轻量 Shell 壳，立即将控制权交给同目录 `.ts` 脚本。新克隆设备一次性执行 `git config core.hooksPath .github/gov/hooks` 即可启用；本地钩子仅作防误操作与防 AI 幻觉护栏，不可替代远端门禁。

- **`pre-commit`（不联网）**：禁止在 `main` 上直接提交；对照 `MANIFEST.json` 拦截对整文件受管路径与局部受管区块的未授权修改（消费仓在区块外修改 `.gitignore` 或 `.gitattributes` 以及修改 `.claude/settings.json` 非 `attribution` 字段均不误拦截）；禁止提交 `staging/` 临时文件（除 `staging/README.md`）与常见明文密钥文件（`.env`、`*.pem`、`*.key`）；核验仓库 `sha256` 对象格式与 `commit.gpgsign=true`；若存在 `.github/gov-ext/hooks/pre-commit.ts` 则串联执行。
- **`commit-msg`**：校验 Conventional Commits 英文类型配含中文摘要；拦截所有 AI 工具署名形态；拦截提交说明中的关闭指令（如 `Closes #N`、`Fixes #N`）；串联执行消费仓扩展钩子。
- **`pre-push`（联网）**：禁止向 `refs/heads/main` 推送、强推或删除；检查远端 `origin/main` 与同名分支是否已有新提交，落后时阻断推送并提示先拉取同步；校验短期分支命名规范；串联执行消费仓扩展钩子。
- **只读环境自检脚本（`doctor.ts`）**：随 `.github/gov/hooks/` 同步提供零依赖只读自检脚本，供 AI 启动自检或开发者在新机器上一键核验 Git 版本、SHA-256 对象格式、SSH 提交签名配置、Node.js 24、`core.hooksPath` 与 `gh` 登录状态；发现缺项时给出明确建议，经用户确认后方可代为配置（严禁读取或输出私钥内容）。

## 6. 离线测试要求与分阶段规划

强制反向测试清单详见 [REVERSE-TESTS.md](REVERSE-TESTS.md)，M1 必须基于 `node:test`、`node:sqlite`、有状态 GitHub 模拟器与断网守卫全部覆盖。

| 阶段 | 目标与主要交付物 | 验收标准 |
| --- | --- | --- |
| **M0 · 底座与规范** | 完成工作区规整、两个 SHA-256 仓库初始化、组织默认仓全套社区文件与六份无编号 YAML 表单，以及治理仓全套 `docs/`、根配置、`brand.ts` 与扩展区示例。 | 文档口径一致、命名集中定义、无电报体与自造词、无 CRLF、全部语法与内部链接校验通过。 |
| **M1 · 核心代码与离线闭环** | 实现 `packages/core`、`packages/checks`、`packages/hooks`、`services/`（早期规划含远端模型适配层，M2 已按架构调整移除）与反向测试矩阵；**在测试收口前完成消费仓 `M0` 里程碑、接入 Issue 与 `M0.x` 补丁 Issue 蓝图规划并固化测试**。 | `npm run typecheck` 与 `npm test` 全部通过，反向矩阵与蓝图校验全覆盖。 |
| **M2 · 云端部署与新仓实测** | 创建 GitHub 组织与四个私有 App，部署 Cloudflare Worker、D1、Queues 与 `REVIEW_VERIFIER_PUBLIC_KEY`（Ed25519 本地独立审查验签公钥），使用隔离临时公开 SHA-256 空仓 `YantaiApp/yantai-test`（本地 `yantai-test.git`，零例外遵守消费仓命名规则）实测全自动 M0 接入与三阶段 PR 流程。 | 新仓 `repository.created` 全自动完成 M0 并关闭；真实业务 PR 跑通前置审查 → 人工确认 → 自动 Squash 合并；验收后删除 `yantai-test` 并核验 API 返回 `404`。 |
| **M3 · 消费仓接入与补丁演练** | 在临时演练仓 `YantaiApp/yantai-test` 验证 `M0.1` 补丁同步与漂移巡检告警修复（测完即删并核验 `404`），并固化运维实测终态；经所有者确认，正式业务消费仓接入随实际业务项目启动按 `M0` 全自动触发，不阻塞 M3 收官。 | `M0.1` 经人工确认后受控合并并自动关单/关补丁里程碑，漂移巡检幂等告警且 `/yantai sync` 恢复合规，临时仓已删除并核验 `404`，实测终态已回填至运维手册。 |
| **二期（预留）** | 按需引入离线发布契约校验（JCS、`manifest`、`lock`、`release-record` 签名验证等）。 | 不阻塞一期上线。 |
