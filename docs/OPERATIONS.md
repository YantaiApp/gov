# 接入、部署、热切换与故障恢复手册

> 当前状态：本文为 **M3 演练收官与生产运维操作手册**。四个私有 GitHub App、Cloudflare Worker/D1/Queues、Ed25519 本地审查门禁、双治理仓 `Yantai governance required checks` 规则集，以及临时仓 `YantaiApp/yantai-test` 的端到端接入、`M0.1` 补丁同步和配置漂移恢复演练（含删仓 HTTP `404` 核验）均已完成部署与实测验证。

## 1. 整体架构概览

- **组织信息**：GitHub 组织 `YantaiApp`（已创建，数字 ID `373424930`，Free 计划，owner `janssenkm`）。
- **四个私有 GitHub App**（均全仓安装 `All repositories` 至 `YantaiApp`）：

| App 名称（Slug） | App ID | Installation ID | 最小权限 | Webhook 订阅 |
| --- | --- | --- | --- | --- |
| `Yantai Admin`（`yantai-admin`） | `6390628` | `197308740` | 写：`administration`、`checks`、`issues`、`pull_requests`；读：`contents`、`members`、`metadata` | `check_run`、`issue_comment`、`pull_request`、`repository`（入口已对 `issues`、`issue_dependencies` 等非白名单事件硬过滤零写入；建议同步在 GitHub App 设置页取消勾选） |
| `Yantai Writer`（`yantai-writer`） | `6390664` | `197309576` | 写：`contents`、`pull_requests`；读：`metadata` | 关闭 |
| `Yantai Reviewer`（`yantai-reviewer`） | `6390669` | `197309869` | 写：`checks`、`pull_requests`；读：`contents`、`issues`、`metadata` | 关闭 |
| `Yantai Merger`（`yantai-merger`） | `6390679` | `197310196` | 写：`contents`、`pull_requests`；读：`metadata` | 关闭 |

- **非阻塞辅助审查 App**：`chatgpt-codex-connector`（App ID `1144995`，已全仓安装，仅作非阻塞参考，不纳入必需检查门禁）。
- **Cloudflare 运行底座**（账号 `YS`）：
  - Worker：`yantai-governance`（`workers_dev = false`，`compatibility_flags = ["fetch_redirect_error"]`），Dashboard 托管路由 `https://cfworker-yantaiapp.ipzz.net/gov/governance/*`（Webhook 入口 `/github`，审查提交入口 `/review-submit`）。
  - Cron 触发器：`*/15 * * * *`（开放 PR 补扫）、`0 */6 * * *`（配置漂移巡检与 30 天终态 `deliveries` 滚动清理）。
  - D1 数据库：`yantai-governance`（`database_id`: `2a66855d-34cd-4c3b-b731-837516672f6e`，APAC），`services/schema.sql` 已应用，`onboarding_enabled=1`、`auto_merge_enabled=1`、`cron_enabled=1` 均已启用。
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

### 2.1 M3 补丁同步与配置漂移演练终态（已完成）

- **代码收敛与生产复位**：`PR #38`（`Issue #36`，合并提交 `53250a2d9400cc52807d801d32cee9f27caacb40af4f6cb462db39196811ac93`，`npm run typecheck` 与 `npm test` `75/75` 全通过）补齐 `/yantai sync` 对仓库设置、标签与治理 Rulesets 的恢复能力、`50` 次 subrequest 预算守卫与可选 `DRIFT_AUDIT_CRON`。演练收官后已从干净的 `services/wrangler.toml` 重新部署生产 Worker（当前 Version ID `4606da70-7d15-4e03-bc96-4db86b1f8d66`，Cron 恢复为 `*/15 * * * *` 与 `0 */6 * * *`，`GET /gov/governance/health` 返回 HTTP `200` / `{"ok":true,"org":"YantaiApp"}`），并已删除临时 `staging/` 目录。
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

3. 克隆仓库后，一次性启用本地受管钩子（消费仓路径为 `.github/gov/hooks`，治理仓 `gov.git` 本地路径为 `packages/hooks/scripts`；尚未完成同步的旧仓请先执行同步）：

   ```sh
   git config core.hooksPath .github/gov/hooks
   ```

4. 每次动手前先执行 `git fetch --prune origin`，干净的 `main` 执行 `git pull --ff-only origin main` 后再切短期分支。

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

## 6. 故障排查与漂移恢复

- **Webhook 丢事件或限流**：核对 GitHub App 投递记录与 Cloudflare 队列积压/死信队列；必要时重投原事件或在 Issue 评论 `/yantai sync`，或等待下一轮定时巡检。
- **本地审查提交返回 `401`/`409`**：核对本机私钥与 Worker `REVIEW_VERIFIER_PUBLIC_KEY` 是否匹配、系统时钟是否准确、`headSha` 是否已因新提交过期、是否触发撤销需重新签发，或 `nonce` 是否重复使用。严禁移除 `yantai/auto-review` 或 `yantai/governance` 必需检查强行放行。
- **配置漂移**：定时巡检检出非受管漂移时会输出脱敏日志并幂等维护唯一告警 Issue；核实原因后通过 `/yantai sync` 或审批后的回退 PR 恢复。
- **M0 接入中断与历史半成品恢复**：Cloudflare D1 表 `onboarding_runs` 按不可变数字 `repository_id` 记录新仓 M0 接入阶段（`started` → `settings_applied` → `root_committed` → `baseline_applied` → `issue_ready` → `pr_created` → `pr_merged` → `verified`），仅在终态回读核验受管 `MANIFEST.json`、仓库设置与两套必需 Rulesets 全部合规后才标记 `completed`。中断重试会自动识别已写入的 `README.md`、已创建的里程碑/接入单及已合并的 PR 并从实际状态续跑；若检测到非受管分支、多余业务提交、非 `yantai-writer[bot]` 创建的 PR 或缺少可信 D1 归属的历史半成品，会标记为 `manual_required` 并零写入停止。恢复步骤：先只读核验仓库分支、提交、PR 与文件确无业务改动，再通过 `wrangler d1 execute` 按精确 `repository_id`（严禁按仓名）将该行 `status` 设为 `'in_progress'` 且清空 `completed_at = NULL`（若已有 `README.md` 根提交可同时填回核验过的 64 位 `root_commit_sha`），最后重投 `repository.created` 完成受控收尾；若仓库已存在业务提交或自定义分支，严禁重置为自动接入，应改为人工评估迁入或走 `M0.x` 补丁 PR。
- **存量仓非受管 `staging/README.md` 同步冲突**：若旧消费仓此前已自建无 `yantai:managed-file` 自校验头的 `staging/README.md`，`/yantai sync` 会按 fail-closed 返回 `conflict` 且零写入中止。迁移不得弱化受管保护门禁：**上线前**先将自定义说明备份至 `PROJECT.md` 或 `docs/`，趁该路径尚未纳入受管集合时通过常规 PR 删除旧文件，待新版 Worker 部署后评论 `/yantai sync` 接入受管版本；**上线后**常规 PR 删除会被 `yantai/governance`（`managed-file-unauthorized`）阻断，须先在 `YantaiApp/gov` 按治理例外建单登记或走受控 `yantai-writer[bot]` 授权迁移流程。
- **凭据疑似泄露**：立即在 Cloudflare 侧关闭熔断开关停用自动合并，吊销并轮换受影响 App 私钥或 Webhook/队列密钥及本地审查 Ed25519 密钥对，审计受影响时间窗内的提交与合并记录后重新验收。
