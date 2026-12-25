# 接入、部署、热切换与故障恢复手册

> 当前状态：本文为 **M0 规划态操作手册**。云端部署、四个 GitHub App 的实际 ID 与实测终态将在 M2 部署验证完成后回填，本文当前不代表线上服务已经就绪。

## 1. 整体架构概览

- **组织信息**：GitHub 组织 `YantaiApp`（已创建，数字 ID `373424930`，Free 计划）。
- **四个私有 GitHub App**（均全仓安装至 `YantaiApp`）：`Yantai Admin` / `yantai-admin`（配置、规则集、Issue/里程碑/标签、Webhook、`yantai/governance`）、`Yantai Writer` / `yantai-writer`（根提交与受管 PR）、`Yantai Reviewer` / `yantai-reviewer`（自动化与 AI 审查、`yantai/auto-review`）、`Yantai Merger` / `yantai-merger`（受控自动 Squash 合并）。
- **Cloudflare 运行底座**：本组织 Worker 路由为 `https://cfworker-yantaiapp.ipzz.net/gov/governance/*`（入口 `/github`，关闭 `workers_dev`），配套 D1 数据库、主/死信 Queues 与 Cron 定时巡检（每 15 分钟扫 PR，每 6 小时扫配置）。
- **AI 审核服务**：默认使用 `step-5`，通过 Cloudflare 环境变量与 Secret 热切换供应商。

## 2. M2 云端部署清单（待执行）

1. 在 GitHub 组织 `YantaiApp`（数字 ID `373424930`）中创建四个私有 App，按 [REQUIREMENTS.md](REQUIREMENTS.md) 第 2.2 节授予最小权限；仅 `yantai-admin` 开启 Webhook（指向 `https://cfworker-yantaiapp.ipzz.net/gov/governance/github`，`application/json`，开启 SSL 验证）。
2. 在 Cloudflare 创建主队列、死信队列与 D1 数据库并执行 `services/schema.sql`（M1 产出）。
3. 将四个 App 的 PKCS#8 私钥及所有秘密仅通过 `wrangler secret put` 写入 Cloudflare Workers Secrets（包括 `ADMIN_KEY`、`WRITER_KEY`、`REVIEWER_KEY`、`MERGER_KEY`、`WEBHOOK_SECRET`、`QUEUE_SECRET`、`AI_API_KEY` 以及可选的 `AI_FALLBACK_API_KEY`），严禁写入仓库或日志。
4. 在 `ipzz.net` Zone 配置橙云占位 DNS 与 Dashboard 托管的 Workers Route，不在 `wrangler.toml` 中托管路由。
5. 使用隔离临时演练仓 `YantaiApp/yantai-test`（公开、非 fork、SHA-256、默认分支 `main`，本地 `yantai-test.git`，零例外遵守消费仓命名规则）验收 `repository.created` 全自动 `M0` 接入、三阶段 PR、`M0.1` 补丁同步与漂移巡检告警修复；验收完成后在关联 Issue 留存脱敏记录，立即删除远端 `YantaiApp/yantai-test` 并核验 GitHub API 返回 `404`，同时清理本地临时克隆目录。

## 3. Cloudflare 端 AI 审核模型热切换

无需修改代码或重新发布 Worker，直接在 Cloudflare 控制台调整以下变量与 Secret 即可切换主备审核模型：

| 变量 / Secret | 说明 | 示例 |
| --- | --- | --- |
| `AI_PROVIDER` | 供应商标识 | `stepplan` / `minimax` / `ark` |
| `AI_PROTOCOL` | 接口协议格式 | `openai` 或 `anthropic` |
| `AI_BASE_URL` | API 基础地址（方舟 Coding Plan 须用专属 `/api/coding` 端点） | 按所选供应商官方端点填写 |
| `AI_MODEL` | 模型名称 | `step-5`（默认主力） |
| `AI_TIMEOUT_MS` | 单次审查超时毫秒数 | `60000` |
| `AI_API_KEY` | Secret：主模型密钥 | 仅存 Cloudflare Secrets |
| `AI_FALLBACK_*` | 可选：备用供应商同结构配置与 `AI_FALLBACK_API_KEY` | 仅在主端点异常时切换 |

注意：火山方舟 Coding Plan 与部分订阅套餐对并发或 5 小时请求次数有限制，部署后须与队列 `max_concurrency = 1` 配合使用，并关注 Cloudflare 边缘节点出站访问延迟。

## 4. 多设备本地初始化（Windows / macOS / Linux）

每台新开发设备首次克隆仓库时，AI 启动后会自动执行只读环境自检并列出缺失项与建议步骤；经用户明确确认后，可由 AI 代为执行以下配置（严禁读取或输出私钥内容）。手动一次性配置步骤如下：

1. 安装 Git 2.40 及以上版本与 Node.js 24.x，并确认本机 `gh` CLI 已登录。
2. 为当前设备单独生成一对 SSH 密钥，将公钥登记到 GitHub 账号，并配置全局签名（Windows 需同时确认 `gpg.ssh.program` 指向系统或 Git 自带 OpenSSH 之一）：

   ```sh
   git config --global gpg.format ssh
   git config --global commit.gpgsign true
   git config --global user.signingkey ~/.ssh/<本设备签名公钥>.pub
   ```

3. 克隆仓库后（待 M1 同步落地 `.github/gov/hooks/`），一次性启用本地受管钩子：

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
- **审查服务或模型接口异常**：在 Cloudflare 控制台切换 `AI_FALLBACK_*` 或修复主端点后重触发审查；服务不可用时严禁移除 `yantai/auto-review` 或 `yantai/governance` 必需检查强行放行。
- **配置漂移**：定时巡检检出非受管漂移时会输出脱敏日志并幂等维护唯一告警 Issue；核实原因后通过 `/yantai sync` 或审批后的回退 PR 恢复。
- **凭据疑似泄露**：立即在 Cloudflare 侧关闭熔断开关停用自动合并，吊销并轮换受影响 App 私钥或 API Key，审计受影响时间窗内的提交与合并记录后重新验收。
