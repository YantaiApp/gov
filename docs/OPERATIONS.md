# 接入、部署、热切换与故障恢复手册

> 当前状态：本文为 **M3 演练收官与生产运维操作手册**。四个私有 GitHub App、Cloudflare Worker/D1/Queues、Ed25519 本地审查门禁、双治理仓 `Yantai governance required checks` 规则集，以及临时仓 `YantaiApp/yantai-test` 的端到端接入、`M0.1` 补丁同步和配置漂移恢复演练（含删仓 HTTP `404` 核验）均已完成部署与实测验证。其后 `M3.1 治理入口升级、消费仓规范与安全硬约束补齐` 里程碑已关闭，3 个 Issue `#42`、`#43`、`#45` 全部完成。

## 1. 整体架构概览

- **组织信息**：GitHub 组织 `YantaiApp`（已创建，数字 ID `373424930`，Free 计划，owner `janssenkm`）。
- **四个私有 GitHub App**（均全仓安装 `All repositories` 至 `YantaiApp`）：

| App 名称（Slug） | App ID | Installation ID | 最小权限 | Webhook 订阅 |
| --- | --- | --- | --- | --- |
| `Yantai Admin`（`yantai-admin`） | `6390628` | `197308740` | 写：`administration`、`checks`、`issues`、`pull_requests`；读：`contents`、`members`、`metadata` | `check_run`、`issues`、`issue_comment`、`issue_dependencies`、`pull_request`、`repository`（现网已全部订阅；`issues` 与 `issue_dependencies` 的入口处理随包含 PR `#70` 的 Worker 版本部署后生效，见第 5.1 节） |
| `Yantai Writer`（`yantai-writer`） | `6390664` | `197309576` | 写：`contents`、`pull_requests`；读：`metadata` | 关闭 |
| `Yantai Reviewer`（`yantai-reviewer`） | `6390669` | `197309869` | 写：`checks`、`pull_requests`；读：`contents`、`issues`、`metadata` | 关闭 |
| `Yantai Merger`（`yantai-merger`） | `6390679` | `197310196` | 写：`contents`、`pull_requests`；读：`metadata` | 关闭 |

- **非阻塞辅助审查 App**：`chatgpt-codex-connector`（App ID `1144995`，已全仓安装，仅作非阻塞参考，不纳入必需检查门禁）。
- **已确认保留的第三方 App**：`meta-muse-ai`（App ID `5063603`，Installation ID `197651221`，已全仓安装；权限：`contents:write`、`issues:write`、`metadata:read`、`pull_requests:write`，Webhook 订阅：`events: []`；**已由组织所有者明确确认保留**，不纳入必需检查门禁）。
- **Cloudflare 运行底座**（账号 `YS`）：
  - Worker：`yantai-governance`（`workers_dev = false`，`compatibility_flags = ["fetch_redirect_error"]`），Dashboard 托管路由 `https://cfworker-yantaiapp.ipzz.net/gov/governance/*`（Webhook 入口 `/github`，审查提交入口 `/review-submit`）。
  - Cron 触发器：`*/15 * * * *`（投递补偿升级与开放 PR 补扫）、`0 */6 * * *`（配置漂移巡检与 30 天终态 `deliveries`/`delivery_outbox` 滚动清理）。
  - D1 数据库：`yantai-governance`（`database_id`: `2a66855d-34cd-4c3b-b731-837516672f6e`，APAC），`services/schema.sql` 中投递补偿版本（PR `#66`）及之前的表结构已应用，其后新增的表须在部署对应 Worker 版本前按第 6 节补建并回读核对，`onboarding_enabled=1`、`auto_merge_enabled=1`、`cron_enabled=1` 均已启用。
  - Queues：主队列 `yantai-governance-events`（`max_batch_size=1`、`max_concurrency=1`、`max_retries=5`）与死信队列 `yantai-governance-dlq`。
  - Workers Secrets（仅列名称，共 6 项，严禁读取或回显）：`ADMIN_KEY`、`WRITER_KEY`、`REVIEWER_KEY`、`MERGER_KEY`、`WEBHOOK_SECRET`、`QUEUE_SECRET`（旧远程模型密钥 `AI_API_KEY` 与 `AI_FALLBACK_API_KEY` 已永久删除）。
  - 非密环境变量 `REVIEW_VERIFIER_PUBLIC_KEY`（Ed25519 SPKI 公钥）：`MCowBQYDK2VwAyEA7QOoHgfeLutZ3esFrcRm967N2Jj6WptMnDUHqZriJg4=`。
- **本地独立审查**：Worker 不再调用任何远程大模型 API；`chatgpt-codex-connector` 仅作非阻塞辅助参考，正式 `yantai/auto-review` 由本地独立只读审查 Sub-Agent 通过 `scripts/submit-review.ts` 使用 Ed25519 私钥签名提交明确「通过 / 不通过」结论，Worker 仅存公钥 `REVIEW_VERIFIER_PUBLIC_KEY`。

## 2. 云端部署与演练实测终态（M2 与 M3 已完成）

1. 已在 GitHub 组织 `YantaiApp`（数字 ID `373424930`）中创建四个私有 App，按 [REQUIREMENTS.md](REQUIREMENTS.md) 第 2.2 节授予最小权限；仅 `yantai-admin` 开启 Webhook（指向 `https://cfworker-yantaiapp.ipzz.net/gov/governance/github`，`application/json`，开启 SSL 验证与密钥验签）。
2. 已在 Cloudflare 创建主队列 `yantai-governance-events`、死信队列 `yantai-governance-dlq` 与 D1 数据库 `yantai-governance` 并执行 `services/schema.sql`。
3. 四个 App 的 PKCS#8 私钥及 Webhook/队列秘密仅通过 `wrangler secret put` 写入 Cloudflare Workers Secrets（`ADMIN_KEY`、`WRITER_KEY`、`REVIEWER_KEY`、`MERGER_KEY`、`WEBHOOK_SECRET`、`QUEUE_SECRET`），`services/wrangler.toml` 仅保存非密 `REVIEW_VERIFIER_PUBLIC_KEY`（对应私钥及本地凭据统一存工作区外层 `<workspace>/.config/`，目录 `0700`、敏感文件 `0600`，并设置 Dropbox 忽略属性排除云同步；审查私钥路径为 `<workspace>/.config/review/verifier.pkcs8.pem`，App 私钥为 `github-apps/yantai-*.pkcs8.pem`，对称密钥为 `secrets/{webhook,queue}.secret`），严禁将私钥写入仓库、日志或上传云端。
4. 已在 `ipzz.net` Zone 配置橙云占位 DNS（`AAAA cfworker-yantaiapp -> 100::`）与 Dashboard 托管的 Workers Route，不在 `wrangler.toml` 中托管路由。
5. **双治理仓必需检查 Ruleset 已激活（无绕过主体）**：
   - `YantaiApp/gov`：`Yantai governance required checks`（Ruleset ID `30509787`，`enforcement: active`，`bypass_actors: []`，`refs/heads/main`，严格状态检查，绑定 `yantai/governance` -> `6390628` 与 `yantai/auto-review` -> `6390669`）。
   - `YantaiApp/.github`：`Yantai governance required checks`（Ruleset ID `30509790`，配置同上）。
   - 双仓 `awaiting-approval` 标签均已对齐为 `#5319e7` / `[Yantai] 前置自动化与本地独立审查已通过，待管理员批准合并`。
6. **隔离临时演练仓 `YantaiApp/yantai-test` 验收与清理已完成**：已完成 `repository.created` 全自动 `M0` 接入、本地 `doctor.ts` 诊断与 4 项反向拦截、Ed25519 本地审查正反例（`request_changes` 阻断 / `approve` 推进 `awaiting-approval`）、管理员授权 `/yantai approve-close` 自动 Squash 合并与显式关单，完整脱敏记录见 [Issue #20 归档评论](https://github.com/YantaiApp/gov/issues/20#issuecomment-8072621199)。验收后已删除远端 `YantaiApp/yantai-test` 并核验 `GET /repos/YantaiApp/yantai-test` 返回 HTTP `404`，本地 `/tmp/yantai-test-drill` 已清理。`M0.1` 补丁同步与配置漂移巡检告警演练已在 M3 完成（见下节）。
7. **生产部署来源标记**：生产部署只从已通过正式 PR 审批并合入 `main` 的目标提交构建。部署前执行 `git fetch --prune origin`，切换至 `main` 并以 `git pull --ff-only origin main` 更新；确认当前分支为 `main`、`git status --porcelain` 无输出，且 `HEAD` 与 `origin/main` 一致。随后执行 `npm ci --ignore-scripts --no-audit` 安装锁文件指定的依赖，并记录 `git rev-parse HEAD` 返回的完整 SHA 作为目标源码 SHA。确认安装后分支、工作区与 SHA 均未变化，再以该 SHA 设置 Worker Version 的 tag 与 message，例如 `DEPLOY_SHA="$(git rev-parse HEAD)" && npx wrangler deploy -c services/wrangler.toml --tag "$DEPLOY_SHA" --message "source commit $DEPLOY_SHA"`。保存部署命令返回的 Version ID；执行 `npx wrangler deployments list -c services/wrangler.toml --json`，确认该 Version ID 出现在当前活跃部署中且其流量百分比符合本次发布目标；再运行 `npx wrangler versions view <Version ID> -c services/wrangler.toml` 回读 Tag 与 Message，确认均对应记录的完整源码 SHA。若 Version ID 不在活跃部署中或流量与发布目标不符，应停止验收并核查部署状态。`deployments list` 中 `Source: Unknown (version_upload)` 是上传部署路径的来源显示，不代替显式的版本标记与回读。

### 2.1 M3 补丁同步与配置漂移演练终态（已完成）

- **代码收敛与生产复位**：`PR #38`（`Issue #36`，合并提交 `53250a2d9400cc52807d801d32cee9f27caacb40af4f6cb462db39196811ac93`，`npm run typecheck` 与 `npm test` `75/75` 全通过）补齐 `/yantai sync` 对仓库设置、标签与治理 Rulesets 的恢复能力、`50` 次 subrequest 预算守卫与可选 `DRIFT_AUDIT_CRON`。演练收官后已从干净的 `services/wrangler.toml` 重新部署生产 Worker（M3 演练收官时的部署 Version ID `4606da70-7d15-4e03-bc96-4db86b1f8d66`，Cron 恢复为 `*/15 * * * *` 与 `0 */6 * * *`，`GET /gov/governance/health` 返回 HTTP `200` / `{"ok":true,"org":"YantaiApp"}`），并已删除临时 `staging/` 目录。该 Version ID 仅为 M3 演练收官时的历史验收快照，不代表现网当前部署版本；现网当前部署版本以 `npx wrangler deployments list -c services/wrangler.toml` 的实际输出为准，`GET /gov/governance/health` 返回 HTTP `200` 只说明 Worker 可响应请求，不能证明线上代码版本。
- **`M0.1` 补丁同步实测**：先在旧版生产 Worker（`db916c4f-444e-46b9-ad5e-4b0ed7d80656`）下重建公开 SHA-256 临时仓 `YantaiApp/yantai-test`（ID `1511690891`，以与 M2 演练仓区分）并完成全自动 `M0` 接入；部署新版 Worker（`2d82463b-1dbb-4b62-b81e-5cc9b5307dd0`）后，管理员在 `yantai-test#3` 评论 `/yantai sync`（ID `8073563508`）生成 `M0.1` Milestone `#2`、补丁 Issue `#4` 与 PR `#5`（`chore/gov-sync-m0-1`）且未跳过人工确认自动合并；经 Ed25519 本地独立审查（`review-submit:a7280f51715febfc0c88d51085ffa3f4`，`yantai/auto-review` 检查 `160237310603` `success`）及管理员授权 `/yantai approve-close ce67a251233c`（ID `8073771128`，delivery `514b197c-0093-11f2-842d-cd068c45ebd7`）完成 Squash 合并（`bf031195b6947e80ac62aa569bd318e61bfbe7f2c90a6b474d6c5fa7e377b4b6`，`yantai/governance` 检查 `160240632603` `success`），`yantai-admin[bot]` 自动关闭 Issue `#4` 与 Milestone `#2`；二次 `/yantai sync`（ID `8073783018`，delivery `6796f502-0093-11f2-813f-2411275e4f52`）返回 `sync:up-to-date`，幂等无新增 PR。
- **配置漂移巡检告警与恢复实测**：人为删除 `yantai-test` 上的 `Yantai governance required checks`（保留 `Yantai main baseline` ID `30512259`），并以非提交临时配置 `DRIFT_AUDIT_CRON = "*/5 * * * *"` 部署演练版 Worker（`f0ff4718-aa10-44f4-a21d-ea12c62e8827`）；首轮巡检在 `YantaiApp/gov` 创建单一告警单 `#39`（`status: missing` / `gov-checks-ruleset-missing`），连续运行超 10 小时严守幂等无重复建单；随后在 `yantai-test#3` 评论 `/yantai sync`（ID `8085561210`，delivery `48b3daec-00ed-11f2-9457-9e1a9ce262c5`）恢复 `Yantai governance required checks`（ID `30542315`，`enforcement: active`、`bypass_actors: []`、绑定 `6390628`/`6390669`）并复检合规，人工关闭告警单 `#39`。
- **清理与正式仓接入边界**：演练完成后已执行 `DELETE /repos/YantaiApp/yantai-test` 并双重核验返回 HTTP `404`，完整脱敏时间线见 [Issue #37 归档评论](https://github.com/YantaiApp/gov/issues/37#issuecomment-8085585585)。经所有者确认，正式业务消费仓随实际业务项目启动按 `M0` 全自动流程接入，不阻塞 `M3` 里程碑收官。

## 3. 本地独立审查与 Ed25519 签名提交

Worker 已移除远程 LLM API 调用与 `AI_*` / `AI_FALLBACK_*` 环境变量。PR 开放后可先参考 `chatgpt-codex-connector`（非阻塞辅助审查）的意见，再派发全新独立只读 `review` Sub-Agent 阅读完整改动并输出严格二值中文 JSON（`verdict` 仅限 `approve` 或 `request_changes`，且 `approve` 严禁含 `blocker`），随后在本机执行：

```sh
npm run review:submit -- --repo <仓库名> --pr <PR编号> --review <审查JSON路径> --reviewer subagent/review
```

脚本会校验私钥文件为普通文件、权限 `0600`、非符号链接且属主为当前用户，执行本地 Schema 预检，自动获取 PR 最新 `headSha`，生成随机 `nonce` 与短有效期（默认 30 分钟）并完成 Ed25519 签名后 POST 至 `https://cfworker-yantaiapp.ipzz.net/gov/governance/review-submit`。Worker 验签并联动刷新 `yantai/governance` 后，仅「通过」结论会打标 `awaiting-approval` 并提供原生批准按钮。

注：本地如无 `<workspace>/.config/review/verifier.pkcs8.pem`（例如换新设备），须重新生成一对 Ed25519 密钥并同步更新 `services/wrangler.toml` 的 `REVIEW_VERIFIER_PUBLIC_KEY` 后重新部署 Worker。

## 4. 多设备本地初始化（Windows / macOS / Linux）

每台新开发设备首次克隆仓库时，AI 启动后会自动执行只读环境自检并列出缺失项与建议步骤；经用户明确确认后，可由 AI 代为执行以下配置（严禁读取或输出私钥内容）。手动一次性配置步骤如下：

1. 安装 Git 2.40 及以上版本与 Node.js 24.x，并确认本机 `gh` CLI 已登录。
2. 为当前设备单独生成一对 SSH 密钥，将公钥登记到 GitHub 账号，并配置全局签名（Windows 需同时确认 `gpg.ssh.program` 指向系统或 Git 自带 OpenSSH 之一）：

   ```sh
   git config --global gpg.format ssh
   git config --global commit.gpgsign true
   git config --global user.signingkey ~/.ssh/<本设备签名公钥>.pub
   ```

3. 克隆仓库后，一次性启用本地受管钩子（消费仓路径为 `.github/gov/hooks`，治理仓 `gov.git` 本地路径为 `packages/hooks/scripts`；尚未完成同步的旧仓请先执行同步）。推荐使用 `doctor.ts --init`，它幂等且仅写入当前仓库本地配置，不修改全局 Git 配置，写入后还会回读实际生效路径并在校验不通过时拒绝静默覆盖：

   ```sh
   # 治理仓 gov.git
   node packages/hooks/scripts/doctor.ts --init
   # 消费仓
   node .github/gov/hooks/doctor.ts --init
   ```

   等价的裸命令 `git config core.hooksPath .github/gov/hooks`（治理仓为 `git config core.hooksPath packages/hooks/scripts`）可作为备选，但不具备上述回读与安全校验。

4. 每次动手前先执行 `git fetch --prune origin`，干净的 `main` 执行 `git pull --ff-only origin main` 后再切短期分支。

## 4.1 新建消费仓建仓指南与接入核验

GitHub 建仓页可能默认选择私有仓（`Private`）和 `SHA-1` 对象格式，新建组织消费仓时必须按以下选项逐项核对：

| 建仓选项 | 要求 | 说明 |
| --- | --- | --- |
| 可见性 | `Public`（公开） | GitHub Free 组织不支持私仓 Rulesets，私有仓会被治理服务显式跳过 |
| 对象格式（Hash algorithm） | `SHA-256` | 治理服务与检查门禁强制要求 `sha256`；`SHA-1` 仓库不会接入 |
| 默认分支 | `main` | 非 `main` 默认分支会拒绝自动接入 |
| 仓库名称 | 大驼峰或小写连字符（最多 2 个 `-`） | 禁止首尾连字符、连续 `--` 及风格混用 |
| `Add a README file` | **不勾选** | 预置 `README.md` 会使仓库非空，自动接入会停在人工核验以保护已有内容 |
| `Add .gitignore` | **不选择**（`None`） | 预置 `.gitignore` 同样会使仓库非空，不会触发自动接入 |
| `Choose a license` | **不选择**（`None`） | 预置许可证文件同样会使仓库非空，须在 `M0` 接入完成后再经 PR 补充 |

- **接入结果四分类与账本摘要对照**（零 D1 表结构变更，统一写入 `deliveries.error_summary`，格式为 `onboarding:<action>:admission=<status>` 或 `onboarding:<action>:admission=<status>:<reason>`，保留既有 `onboarding:<action>` 前缀兼容）：

| `admissionStatus` | 典型 `deliveries.error_summary` | 含义与后续动作 |
| --- | --- | --- |
| `onboarded`（已接入） | `onboarding:onboarded:admission=onboarded`、`onboarding:skipped:admission=onboarded:M0 接入已完成` | 仅在 `repository_onboarding.completed = 1` 或本轮完成完整回读验收后写入；日常同步改走 `/yantai sync`（`M0.x`） |
| `in-progress`（接入进行中） | `onboarding:finalizing:admission=in-progress` | 初始化 PR 已合并，等待下一轮队列回读规则集、安全设置、接入单和里程碑并闭环 |
| `not-admitted`（未满足条件） | `onboarding:skipped:admission=not-admitted:跳过私有仓库`、`onboarding:skipped:admission=not-admitted:对象格式为 sha1，治理要求 sha256`、`onboarding:skipped:admission=not-admitted:无法确认对象格式为 sha256...`、`onboarding:manual-required:admission=not-admitted:发现同名已关闭 M0 里程碑...`、`onboarding:manual-required:admission=not-admitted:仓库已存在提交或 M0 记录...`、`onboarding:manual-required:admission=not-admitted:main 缺失，但仓库仍存在其他 Git 引用`、`onboarding:manual-required:admission=not-admitted:试探根提交后检测到对象格式为 sha1...` | 不符合建仓前提或缺少可信历史接入证据；绝不误报「`M0` 已完成」，不创建规则集、标签或修改设置，已有文件保持原样（仅“REST 省略 `object_format` 的未知空仓试探”会写入单个 `README.md` 探测提交，见下方说明） |
| `recoverable-failure`（可恢复失败） | `onboarding:disabled:admission=recoverable-failure:...`、`onboarding:lease-busy:admission=recoverable-failure`、`onboarding:manual-required:admission=recoverable-failure:...`（可信接入中断或回读不符） | 开关未开、租约忙或半接入异常；按下方故障排查步骤恢复 |

- **接入完成确认清单**：
  1. `deliveries` 对应 `repository.created` 记录状态为 `done` 且 `error_summary` 为 `onboarding:onboarded:admission=onboarded`（或重投时 `onboarding:skipped:admission=onboarded:M0 接入已完成`）。
  2. `repository_onboarding` 中该仓库 `repository_id` 对应 `completed = 1` 且 `root_sha` 为 64 位十六进制 `SHA-256`。
  3. 远端仓库已存在 `Yantai main baseline` 与 `Yantai governance required checks` 两套规则集（`enforcement: active`、`bypass_actors: []`）。
  4. 远端仓库 `M0 Yantai治理能力建设` 里程碑与接入单均已关闭，安全设置与 Actions 策略已对齐。
- **异常处理与 `object_format` 试探退路**：
  - **私有仓、已知 `SHA-1` 或命名不符**：确认是否确需受管消费仓；如误建，由管理员按需删除并按上表重建。
  - **同名已关闭 `M0` 里程碑但缺少可信接入进度**：仅存在同名已关闭里程碑不足以证明已完成受管接入；服务零写入返回 `onboarding:manual-required:admission=not-admitted:...`，不标记 `onboarded`，由管理员核验治理 App 归属、接入单、规则集及安全设置后再决定处置方式。
  - **误勾选 `README.md`、许可证或 `.gitignore`**：服务返回 `onboarding:manual-required:admission=not-admitted:...` 并保护已有内容，不会写入规则集、标签或误报 `M0` 已完成。若仓库确无业务内容，建议直接删除并按空仓要求重建；若已有需保留内容，请人工核验后改按存量仓流程评估并登记例外。
  - **GitHub REST 未返回 `object_format` 的空仓（“不准入零写入”的唯一受控例外）**：由于实测 `GET /repos/{owner}/{repo}` 不返回 `object_format`，Worker 会在确认 `GET /git/matching-refs/` 返回空列表（无任何分支/标签/引用）后写入单个最小 `README.md` 试探根提交以通过提交 SHA 长度判定对象格式。若回读发现为 40 位 `SHA-1`，Worker 会立即停止（`onboarding:manual-required:admission=not-admitted:...`），保持 `repository_onboarding.completed = 0` 与 `root_sha = NULL`，且**不会**创建任何规则集、标签、里程碑、接入单或 PR，也不会修改任何仓库设置；后续重投会在 `getRepo` 阶段直接识别为 `sha1` 并以零写入返回 `onboarding:skipped:admission=not-admitted:对象格式为 sha1，治理要求 sha256`。Worker 不会擅自删仓或强推删除 `main`，由组织管理员核实后自行删除该空仓并用 `SHA-256` 重建。
  - **`/yantai sync` 对空仓的边界**：`runConsumerPatchSync` 不再放行 `objectFormat` 为 `empty` 或 `unknown` 的仓库，避免在未确认 `SHA-256` 前同步设置、标签或规则集。

### 4.2 消费仓启用业务 CI 与登记 `Yantai repository required checks`

治理底座以仓库是否激活 `Yantai repository required checks` Ruleset 作为必需业务 CI 的唯一权威来源；`M0` 不会生成业务 CI 工作流，未激活该 Ruleset 时不阻断任何 PR，因此不会产生引导死锁。消费仓需要启用强制业务 CI 时，请按以下无死锁顺序操作：

1. **先合入引导 PR**：在尚未激活 `Yantai repository required checks` 的前提下，通过常规 PR 向消费仓提交首个业务 CI 工作流（如 `.github/workflows/ci.yml`），完成 `yantai/governance`、`yantai/auto-review` 与人工批准后合入 `main`；此时可观察 GitHub Actions 产生实际 Check Run 名称并确认其 App ID（GitHub Actions 固定为 `15368`，其他可信 CI 集成以实际 App ID 为准）。
2. **登记并激活 Ruleset**：在消费仓新建名为 `Yantai repository required checks` 的分支 Ruleset（`target: branch`、`enforcement: active`、`bypass_actors: []`、`conditions.ref_name.include: ["refs/heads/main"]`、`exclude: []`），仅包含一条 `required_status_checks` 规则并开启 `strict_required_status_checks_policy: true`，在 `required_status_checks` 中逐项填写业务检查 `context` 与正整数 `integration_id`；不得包含 `yantai/governance` 或 `yantai/auto-review`，也不要修改前两套治理 Rulesets。
3. **核验门禁生效**：激活后，`yantai/governance` 确定性检查（含 TOCTOU 二次回读）与合并前检查聚合都会逐项强制核验：目标必需检查必须存在、快照含 `headSha` 时须与当前 PR 提交一致、来源 `appId` 须严格等于 Ruleset 声明的 `integration_id`、且状态必须为 `completed`、结论必须为 `success`（`neutral`、`skipped`、`in_progress`、`queued`、`failure`、`cancelled`、`timed_out`、`action_required` 一律阻断并给出中文原因）。TOCTOU 二次回读同时对比规范化后的 Ruleset 启用状态与必需检查集合（仅检查顺序变化放行；规则集被移除、停用、新增或增删改 `context + integration_id` 时立即以 `toctou-drift` 阻断并要求重评）。同名检查聚合优先保留未完成记录，其次严格按 `completedAt` 升序选取最新，绝不以缺失或不可解析时间戳覆盖已有记录。已登记的非阻塞辅助审查 App（`chatgpt-codex-connector`，App ID `1144995`）在未纳入该 Ruleset 时无论处于 `in_progress`/`queued`/`failure`/`neutral`/`skipped` 何种状态均永不阻断合并；其他未登记进该 Ruleset 的普通检查在合并前仍按原有 `otherBlocking` 保护机制聚合核验（仅允许 `completed` 且结论为 `success`/`neutral`/`skipped`）。
4. **升级与变更策略**：新增或重命名业务 CI 检查时，同样遵循“先合入新版工作流并验证新检查产出 `success` -> 再更新 Ruleset 检查列表”的顺序，避免在过渡窗口误阻断。特殊仓（如 `YantaiApp/.github`）与历史未启用业务 CI 的仓库保持不激活该 Ruleset 即可按原流程运行。

## 5. 日常 PR 审批与撤销命令

当 PR 完成 `yantai/governance`、仓库自有 CI（若有）与 `yantai/auto-review` 后，检查摘要会打印绑定当前提交与审查报告摘要的精确命令：

```sh
# 中间 PR（Refs #N）
gh pr comment <pr号> -R YantaiApp/<repo> --body "/yantai approve <摘要>"

# 最终交付 PR（Closes #N，须确认无待部署、待发布或线上验证事项）
gh pr comment <pr号> -R YantaiApp/<repo> --body "/yantai approve-close <摘要>"

# 撤销授权（写入 D1 永久账本，删除评论无法恢复旧授权）
gh pr comment <pr号> -R YantaiApp/<repo> --body "/yantai revoke"
```

在任何开放的普通 Issue 评论 `/yantai sync`（须活跃组织管理员身份）可手动触发一次配置同步核验。

### 5.1 Issue 依赖变化触发范围、巡检兜底与 `/yantai sync` 分工

- **现网订阅与入口白名单一致**：`yantai-admin`（App ID `6390628`）现网已订阅 `check_run`、`issues`、`issue_comment`、`issue_dependencies`、`pull_request`、`repository`，无需调整 GitHub App 设置。Worker 入口 `ALLOWED_WEBHOOK_ACTIONS` 精确放行：
  - `issue_dependencies`：`blocked_by_added`、`blocked_by_removed`（因 `yantai-admin` 全仓安装于 `YantaiApp`，每条本仓/跨仓依赖边都会在被阻塞单所属仓投递 `blocked_by_*`，故忽略镜像事件 `blocking_added` / `blocking_removed` 以消除重复投递与租约争用）；
  - `issues`：`closed`、`reopened`（阻塞单关闭或重开不会触发 `issue_dependencies`；过滤 PR 载荷及 `edited`、`labeled` 等其余动作以控制噪音）。
- **生效前提**：上述入口放行与依赖重评能力自包含 PR `#70`（`#59`）的 Worker 版本起生效；线上版本早于该提交时，`issues` 与 `issue_dependencies` 事件虽已被 App 订阅，仍在 Worker 入口被硬过滤（零入队、零 D1 写入）。部署该版本前须先创建 `sweep_cursors` 表，命令、回读与首轮续跑验证见第 6 节。
- **重评范围与门禁保持**：收到上述事件后，仅对关联的开放**非草稿** PR 调用 `processPullRequest` 重评，完整保留草稿忽略、`headSha` 提交绑定、`yantai/auto-review` 与其他客观门禁、单调撤销校验及 D1 熔断开关。`issues:closed` / `issues:reopened` 会经 `GET /repos/{owner}/{repo}/issues/{number}/dependencies/blocking` 有界反查本仓及跨仓被阻塞 Issue；跨第三仓直接以 `Refs YantaiApp/<other>#<N>` 引用该 Issue 的 PR 由 `*/15 * * * *` 巡检兜底。
- **有界预算与巡检续跑兜底**：为严守 Cloudflare Workers Free Tier 单次调用 50 次 subrequest 上限，入口层对依赖变化事件与 `*/15 * * * *` 定时巡检实施 `46` 次 `fetch` 硬熔断（`SubrequestBudgetExceededError`，留 4 次余量），且 `*/15 * * * *` 周期内投递补偿与 PR 补扫共享同一预算。单次依赖变化事件限制 `blocking` 单页 100 条、目标仓库最多 5 个、每仓开放 PR 单页 100 条、单次事件最多重评 2 个 PR 及开跑前预留 30 次预算；发起不可逆 Squash 合并前额外执行末段预算准入预留（`MERGE_FINALIZE_RESERVE = 8`），不足则绝不发起合并并保留开放态等待下轮完成，若合并后收尾仍意外触及硬熔断则输出高可见脱敏告警 `merge_finalize_budget_interrupted` 供人工核验关单与里程碑。命中上限、硬熔断或目标仓租约忙时返回 `dependency:partial` / `dependency:deferred`（绝不误报完成），输出脱敏日志（`dependency_reeval_incomplete ... fallback=cron:*/15`）并交由 `*/15 * * * *` `runPrSweepCron` 巡检兜底。`runPrSweepCron` 通过 D1 增量表 `sweep_cursors`（`cursor_key = 'pr_sweep'`）记录仓库页、仓库名、PR 页（按 `sort=created&direction=asc` 稳定翻页）与最后完成 PR 号，实现跨页/页内确定性续跑；若已记录仓库被删除或页偏移则安全复位继续推进；若单轮已处理 `>= 1` 个 PR 后触及预算则停在未完成 PR 之前等待下轮重跑；仅在真正拥有干净独立预算（前置投递补偿未消耗子请求且本轮前置探测未超 6 次）时，单轮 `processed === 0` 仍于单个超大 PR 触及硬上限才会记录高可见告警（`pr_sweep_single_pr_skipped_budget ... action=manual-followup-required`）并跳过该 PR 防止永久阻塞后续队列，若前置补偿占用了部分预算则绝不跳过该 PR，而是将游标停在其前留待下轮干净预算重试。上线部署前须先对目标 D1 执行幂等迁移 `services/schema.sql` 以创建 `sweep_cursors` 表（纯增量，不改动既有表或约束，兼容旧版 Worker）。
- **与 `/yantai sync` 的分工**：`issue_dependencies` 与 `issues` 事件走既有完整 `processPullRequest` 评估路径；除更新 `yantai/governance` 检查状态与 `awaiting-approval` 标签外，若该 PR 所有门禁满足、已存在绑定当前提交与摘要的有效未撤销人工授权且 `auto_merge_enabled=1`，也会按既有受控流程执行 Squash 合并与显式关单。此类事件严禁修改仓库设置、受管文件、规则集或扩展标签；受控扩展标签（`.github/gov-ext/labels.json`、`.github/gov-ext/issue-types.json`）、安全/Actions 策略、规则集修复及 `M0.x` 补丁同步继续仅由活跃组织管理员触发 `/yantai sync` 处理。
- **特殊治理仓（`gov` 与 `.github`）`/yantai sync` 边界与标准标签运维口径**：
  - `gov` 与 `.github` 两个特殊治理仓均不由 `yantai-writer[bot]` 自动覆盖同步受管治理文件；两仓执行 `/yantai sync` 仅恢复仓库设置、13 个组织标准标签与治理 Rulesets，不读取或覆盖治理文件、不建补丁 PR，也不读取消费仓扩展标签文件。`AGENTS.md` 第 2 节（特别是 `YantaiApp/.github`）中关于基线修订后如何生效的表述，在治理特殊仓下指通过各自仓的正式 PR、独立审查与管理员审批合入（而非自动覆盖同步），普通消费仓仍维持受管文件保护与 `M0.x` 补丁同步不变。
  - 标签同步 `reconcileLabels` 不包含删除操作，严守**零自动删除业务与第三方标签**原则（严格保留 `YantaiApp/gov` 仓的 `javascript`）；遇缺少 `[Yantai] ` / `[Ext] ` 前缀的同名手工标签冲突时返回 `manual-required` 交人工核实。`YantaiApp/gov#58` Part A 已完成双仓标准标签对齐（详见 [gov#58 对齐评论](https://github.com/YantaiApp/gov/issues/58#issuecomment-8113290298)）：`YantaiApp/.github` 删除 6 个零引用旧/非标标签并补齐至 `13/13`，`YantaiApp/gov` 更新 4 个协作默认标签中文描述并保留 `javascript`。GitHub 组织默认标签的网页端设置无只读 REST 端点，需由管理员在组织网页设置页或通过创建隔离新仓核实默认继承行为。

## 6. 故障排查与漂移恢复

- **Webhook 丢事件、入队失败或限流**：
  - **状态机与脱敏保留边界**：`deliveries` 保持既有 4 态（`queued`/`processing`/`done`/`failed`），增量表 `delivery_outbox` 记录 `pending`/`enqueued`/`processing`/`done`/`failed`/`manual_required` 状态与单次租约/退避元数据。`issue_comment` 入口仅接收有效治理指令并剥离自由备注原文，其他非指令评论零写入丢弃；终态（`done`）与人工升级（`manual_required`）会立即清空 `payload_json`；6 小时定时巡检仅清理 30 天前终态且无活跃/新升级异常关联的 `deliveries` 与 `delivery_outbox` 记录，永不触碰 `revocations` 永久撤销账本。
  - **入队失败（HTTP `503`）**：D1 已写入 `delivery_outbox(state='pending')` 与最小投影载荷；可等待 `*/15 * * * *` 定时补偿（指数退避 60s–900s，最多 5 次）自动补发，或在 GitHub App 投递页触发**同 ID 验签重投**立即恢复。
  - **发送成功但账本回写失步（HTTP `202`，`ledgerPending: true`）**：队列已收到签名消息，消费端会按原子租约（300s）防重执行并在完成后写入 `done`；并发重投或后续补偿产生的重复消息会被 `in_flight` 延迟重试或 `already_done` 直接 `ack`，不会产生重复副作用。
  - **旧版 `queued` 记录迁移**：升级前仅写了 `deliveries(status='queued')` 而无 `delivery_outbox` 行的存量记录，允许同 ID 验签重投（须匹配 `event`/`action`/`repository` 并沿用原 `received_at`）补齐载荷并恢复；元数据不一致返回 HTTP `409 delivery_metadata_mismatch` 零覆盖；超过 30 分钟宽限期无人重投会被巡检显式标为 `manual_required`（`legacy_queued_missing_payload`），核实未执行后仍可通过同 ID 验签重投补齐。
  - **处理超时或不可恢复告警（`[投递异常] YantaiApp/<repo>`）**：`processing` 超 300s（`processing_timeout`）、消费失败超 30 分钟未恢复（`consumer_failed_exhausted`）、入队重试耗尽 5 次（`enqueue_retries_exhausted`）或载荷异常（`invalid_payload`）会触发脱敏结构化 `error` 日志（`delivery_manual_required`）并置 `delivery_outbox.alerted_at = NULL`。`*/15 * * * *` 巡检独立查询 `state = 'manual_required' AND alerted_at IS NULL` 的记录（覆盖本轮升级、入口第 5 次耗尽、单轮 2 次写尝试预算截断、GitHub API 瞬时失败与同仓新增异常），无开放同名 Issue 则建单、已有开放同名 Issue 则追加仅含脱敏元数据的评论，每条异常均附带绑定状态版本的脱敏标记（`yantai:delivery-alert`）。单轮按**实际写入尝试次数 <= 2** 严格限流（失败尝试同样计入预算）以控制 Workers Free Tier 50 次 subrequest 上限；若 GitHub 写入成功但 D1 确认（绑定 `fence_token`/`updated_at`）写回失败，下轮巡检会核对已有 Issue 正文与评论中的稳定标记后直接补确认，绝不重复建单或重复评论。除 `legacy_queued_missing_payload` 与 `enqueue_retries_exhausted` 允许同 ID 验签重投补齐外，其余原因禁止自动重入（返回 HTTP `409 manual_required`），须人工核验远端状态与死信队列后处理。
  - **只读脱敏排查 SQL（严禁查询 `payload_json`）**：

    ```sql
    SELECT d.delivery_id, d.event, d.action, d.repository, d.status, d.received_at, d.processed_at,
           o.state AS outbox_state, o.attempt_count, o.next_retry_at, o.alerted_at, o.updated_at, o.last_error
    FROM deliveries d
    LEFT JOIN delivery_outbox o ON o.delivery_id = d.delivery_id
    WHERE d.status != 'done' OR (o.state IS NOT NULL AND o.state != 'done')
    ORDER BY d.received_at DESC
    LIMIT 50;
    ```

  - **D1 迁移验证与回滚检查**：下列第 1 至 4 步记录投递补偿版本（PR `#66`，`#53`）的迁移、核验与回滚口径，其中第 3 步的版本与探活记录方式适用于每次部署；该版本的远程迁移与生产部署结果见 [Issue #53 进展回填](https://github.com/YantaiApp/gov/issues/53#issuecomment-8099165734)。部署包含 PR `#70` 及之后提交的 Worker 版本时，还须先完成下方「当前版本的部署前置与验收」。
    1. **部署前迁移（零停机幂等）**：该版本上线前先向目标 D1 执行 `services/schema.sql`（`npx wrangler d1 execute yantai-governance -c services/wrangler.toml --remote --file services/schema.sql --yes`），仅新增 `delivery_outbox` 表（含 `fence_token`、`alerted_at`）及三个复合索引，不修改 `deliveries` 既有结构与约束。
    2. **迁移核验**：查询 `sqlite_master` 确认 `delivery_outbox`、`idx_delivery_outbox_state_retry`、`idx_delivery_outbox_state_updated`、`idx_delivery_outbox_manual_alert` 存在，并核对既有 `deliveries` 行数未减少。
    3. **部署与探活**：部署 Worker 前先按第 2 节第 7 项确认已批准且干净的 `main` checkout、目标完整源码 SHA 与锁文件依赖；部署时以该 SHA 设置 Version tag 与 message。保存部署命令返回的确切 Version ID，并以 `npx wrangler deployments list -c services/wrangler.toml --json` 确认该 ID 在当前活跃部署中的流量百分比符合本次发布目标；再以 `npx wrangler versions view <Version ID> -c services/wrangler.toml` 回读 Tag 与 Message，核对其对应同一完整 SHA。记录 `GET /gov/governance/health` 的返回结果，HTTP `200` 只说明 Worker 可响应请求，不能证明线上代码版本；再观察首个 `*/15 * * * *` 周期日志包含「投递补偿完成」。
    4. **受控回滚检查（DDL 兼容不等于热回滚语义兼容）**：旧版 Worker 不读取 `delivery_outbox` 中的 `done`/`manual_required` 去重态，也不会同步更新 `delivery_outbox`；因此**严禁**在队列仍有在途消息时直接热回滚旧版 Worker。受控回滚步骤：
       - 先关闭 D1 自动化熔断开关（`auto_merge_enabled=0`、`onboarding_enabled=0`、`cron_enabled=0`）并暂停或排空入口与消费者写入；
       - 核验主队列 `yantai-governance-events` 在途消息归零，结合上方只读 SQL 核对死信队列 `yantai-governance-dlq`、`deliveries` 与 `delivery_outbox` 状态一致，确认不存在重复在途或已标为 `manual_required` 的消息仍滞留队列；
       - 仅在队列排空且双账本核对完成（或改为发布保留 `done`/`manual_required` 去重语义的兼容回退版）后再执行回滚；**严禁**执行 `DROP TABLE delivery_outbox`；
       - 再次向前恢复至新版时，入口、消费端与定时巡检均以 `deliveries.status = 'done'` 优先判重，并自动将滞留的 `delivery_outbox` 收敛为 `done`、清空 `payload_json` 并对齐终态时间，按 30 天保留策略正常回收；回滚期间由旧版完成的投递绝不会重跑，未执行的 `queued` 记录仍可经同 ID 验签重投补齐。
  - **当前版本的部署前置与验收**（部署的 Worker 源码包含 PR `#70` 的合并提交 `c4fdf1a` 时适用）：
    1. **先迁移再部署**：相对投递补偿版本，`services/schema.sql` 只新增 `sweep_cursors` 表（6 列：`cursor_key`、`repo_page`、`repo_name`、`pr_page`、`last_pr_number`、`updated_at`），未改动既有表、索引或约束；投递补偿版本不读写该表，迁移可提前于部署执行。部署前先运行：

       ```sh
       npx wrangler d1 execute yantai-governance -c services/wrangler.toml --remote --file services/schema.sql --yes
       ```

       未建表就部署时，`*/15 * * * *` 巡检在 PR 补扫读取游标表时即失败：投递补偿仍会先完成并输出「投递补偿完成」，随后是「定时巡检失败」而非「PR 定时巡检完成」，开放 PR 补扫（含依赖重评的巡检兜底）每轮都不执行。
    2. **表与列回读（只读）**：

       ```sh
       npx wrangler d1 execute yantai-governance -c services/wrangler.toml --remote --command "SELECT name, type FROM sqlite_master WHERE name IN ('sweep_cursors', 'repository_onboarding', 'delivery_outbox', 'idx_delivery_outbox_state_retry', 'idx_delivery_outbox_state_updated', 'idx_delivery_outbox_manual_alert') ORDER BY type, name" --yes
       npx wrangler d1 execute yantai-governance -c services/wrangler.toml --remote --command "PRAGMA table_info(sweep_cursors)" --yes
       ```

       应查到 3 张表与 3 个索引，`PRAGMA table_info(sweep_cursors)` 返回上述 6 列。重跑 `services/schema.sql` 只会补建缺失的表和索引，`CREATE TABLE IF NOT EXISTS` 不会给已存在的表补列，所以列也要回读，不能只看表名。
    3. **部署与首轮续跑验证**：部署后按上方「D1 迁移验证与回滚检查」第 3 步分别记录 Version ID 与探活结果，再等待一个 `*/15 * * * *` 周期，确认日志出现「PR 定时巡检完成」，并回读游标：

       ```sh
       npx wrangler d1 execute yantai-governance -c services/wrangler.toml --remote --command "SELECT cursor_key, repo_page, repo_name, pr_page, last_pr_number, updated_at FROM sweep_cursors" --yes
       ```

       `cursor_key = 'pr_sweep'` 的行应已写入或更新，且 `updated_at` 晚于部署时间；本步只证明巡检能够读写游标表，不代表 `#59` 的线上验收已完成。
- **首次 M0 接入中断**：部署支持续跑的 Worker 前先向目标 D1 应用 `services/schema.sql`，确认新增 `repository_onboarding` 表可用。按仓库数字 ID 核对接入记录和对应投递。第一轮合并后若账本显示 `onboarding:finalizing`，队列会继续下一轮回读文件树、仓库设置、规则集、接入单和里程碑。最后以 `onboarding:onboarded` 与已关闭的 M0 接入记录作验收。
- **仓库租约冲突可重试（M0、`/yantai sync`、PR、评论指令与 `check_run` 按钮）**：任一队列编排分支返回租约忙结果（`onboarding:lease-busy`、`sync:lease-busy`、`pr:lease-busy`、`comment:{approve,approve-close,revoke}:lease-busy`、`check-run:lease-busy`）时，消费者均不会将其记为 `done`/`failed` 或提前 `ack`，而是输出脱敏结构化 `info` 日志（`delivery_lease_busy`），调用 `requeueDeliveryProcessing` 将 `deliveries.status` 置回 `queued`、`delivery_outbox.state` 置回 `enqueued`（保留 `payload_json`、`next_retry_at = now + 300s + 900s`），并调用 `message.retry({ delaySeconds: 300 })` 等待仓库租约释放或到期接管。各编排路径在关键外部写入阶段前均会调用 `verifyRepoLease` 实时核验当前任务是否仍持有未过期租约；若旧任务暂停期间租约已到期或被新任务接管，旧任务会立即停止后续写入并返回 `lease-busy`（触发重试，且 `finally` 条件删除不会误释放新持有者的租约）。撤销评论（`/yantai revoke`）在竞争期间仍优先以 fail-closed 单调写入 `revocations` 永久账本；普通 `skipped`、成功及 `onboarding:manual-required` 保持直接 `done`/`ack`，未预期异常仍走 `failed` 重试与 30 分钟 `consumer_failed_exhausted` 升级；定时 `runPrSweepCron` 遇租约忙仍静默跳过。各编排路径在内部持有者标识后追加单次 UUID，确保同 `deliveryId` 并发重入不互抢或误释放租约；`requeueDeliveryProcessing` 若检测到认领令牌已失步，则记录 `delivery_requeue_fenced_out` 并交由胜出者推进。若队列消费多次耗尽进入死信队列，`*/15 * * * *` 补偿在延迟窗口到期后自动补发（最多 5 次尝试）；若仍因持续租约冲突耗尽，则升级为 `manual_required`（原因 `enqueue_retries_exhausted`，详情 `lease_busy_exhausted`），清空 `payload_json`、输出 `delivery_manual_required` 日志并幂等维护 `[投递异常] YantaiApp/<repo>` 告警单。排除卡住的租约后，可在 GitHub App 投递页按同 ID 触发验签重投恢复至 `done`。对于 M0 合并后回读阶段，若发现安全设置或 Actions 策略漂移，请记录具体配置项并核对组织继承策略，确认恢复方案后再继续验收。
- **存量 M0 中断或身份不匹配**：`onboarding:manual-required` 表示需要人工核验。先对照原始 `repository.created` 投递中的仓库 ID、当前仓库 ID、`main` 的实际提交、Writer 生成的初始化 PR、M0 接入单、里程碑及两套规则集。把脱敏证据记录到治理 Issue，交独立复核后确定恢复步骤。没有可信接入记录的历史半成品由管理员按复核结论逐仓处理。仓名、README 和里程碑标题不足以证明初始接入归属。恢复时会核对治理 App 归属、明确的接入蓝图及已记录的编号。缺少可信证据时，禁止补造账本、重置分支或强制合并。
- **本地审查提交返回 `401`/`409` 或 `governanceStatus: "deferred"`**：核对本机私钥与 Worker `REVIEW_VERIFIER_PUBLIC_KEY` 是否匹配、系统时钟是否准确、`headSha` 是否已因新提交过期、是否触发撤销需重新签发，或 `nonce` 是否重复使用。若在发表 `yantai/auto-review` 检查与评论前失去仓库租约，接口返回 `409 lease-busy`（零写入，可重新签发提交）；若检查与评论已成功发表后才在治理计算阶段失去租约，接口返回 `200`（`ok: true`、`governanceAction: "lease-busy"`、`governanceStatus: "deferred"`），严禁因误判失败而重复签发提交，后续治理检查由 PR 事件或 15 分钟定时巡检自动补算。严禁移除 `yantai/auto-review` 或 `yantai/governance` 必需检查强行放行。
- **配置漂移**：定时巡检检出非受管漂移时会输出脱敏日志并幂等维护唯一告警 Issue；核实原因后通过 `/yantai sync` 或审批后的回退 PR 恢复。
- **存量仓非受管 `staging/README.md` 同步冲突**：若旧消费仓此前已自建无 `yantai:managed-file` 自校验头的 `staging/README.md`，`/yantai sync` 会按 fail-closed 返回 `conflict` 且零写入中止。迁移不得弱化受管保护门禁：**上线前**先将自定义说明备份至 `PROJECT.md` 或 `docs/`，趁该路径尚未纳入受管集合时通过常规 PR 删除旧文件，待新版 Worker 部署后评论 `/yantai sync` 接入受管版本；**上线后**常规 PR 删除会被 `yantai/governance`（`managed-file-unauthorized`）阻断，须先在 `YantaiApp/gov` 按治理例外建单登记或走受控 `yantai-writer[bot]` 授权迁移流程。
- **凭据疑似泄露**：立即在 Cloudflare 侧关闭熔断开关停用自动合并，吊销并轮换受影响 App 私钥或 Webhook/队列密钥及本地审查 Ed25519 密钥对，审计受影响时间窗内的提交与合并记录后重新验收。
