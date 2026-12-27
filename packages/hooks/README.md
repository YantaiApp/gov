# 本地零依赖治理钩子与环境自检（`packages/hooks/`）

本模块提供跨平台（Windows、macOS、Linux）的极简本地护栏脚本，仅使用 Node.js 24 内置模块，零第三方依赖，可原样同步至消费仓 `.github/gov/hooks/` 直接运行。

## 文件说明

- `scripts/pre-commit`、`scripts/commit-msg`、`scripts/pre-push`：2 行 POSIX Shell 入口壳，立即将控制权交给同目录 `hook-runner.ts`。
- `scripts/hook-runner.ts`：
  - `pre-commit`（不联网）：拦截 `main` 直提、未授权修改受管只读文件与局部受管区块（区块外改动不误报）、`staging/` 临时文件、明文密钥文件、非 SHA-256 或未开启提交签名，并串联 `.github/gov-ext/hooks/pre-commit.ts`。
  - `commit-msg`：校验 Conventional Commits 英文类型加中文摘要、拦截全 AI 工具署名（含 Unicode 归一化与同形字绕过）及提交说明中的关闭指令，并串联扩展钩子。
  - `pre-push`（联网）：拦截向 `main` 推送/强推/删除、不合规分支名以及落后于远端的过期提交，并串联扩展钩子。
- `scripts/doctor.ts`：环境自检与本地钩子初始化脚本，默认无参数时严格只读，支持 `--json` 输出；校验 Node.js >= 24、Git >= 2.40、SHA-256 对象格式、Git 作者身份与 SSH 提交签名（及 Windows 下的 `gpg.ssh.program`）、`core.hooksPath` 实际生效路径与作用域、受管钩子文件完整性与可执行权限（`pre-commit`、`commit-msg`、`pre-push` 与 `hook-runner.ts`，非 Windows 平台校验入口可执行位）以及 `gh` 登录状态，绝不读取私钥内容。显式传入 `--init`（或别名 `--enable-hooks`）时仅更改当前仓库本地 `core.hooksPath` 且幂等，不修改全局 Git 配置；写入后会回读实际生效路径，检测到自定义非受管本地路径、更高优先级覆盖（如 `extensions.worktreeConfig=true` 下的 `worktree` 级或命令行临时覆盖）或受管钩子文件缺失/不可执行时均拒绝静默覆盖或误报启用并给出安全提示（仅本地自定义路径允许显式追加 `--force` 覆盖）。
- `index.ts`：导出 `loadHookFiles()`，这是 Node.js 侧供测试与一致性校验使用的加载器，依赖 `node:fs` 读取 `scripts/` 下的钩子脚本，并在测试中传入受管文件生成器以生成含钩子摘要的 `.github/gov/MANIFEST.json`。生产 Worker 运行时使用 `services/hook-bundle.ts` 的 `DEFAULT_HOOK_FILES` 内嵌副本（不含任何 `node:*` 依赖），`services/worker.test.ts` 的「生产部署就绪」用例强制二者逐字节一致。

## 每次新克隆初始化与自检

由于 Git 不会自动启用仓库内提交的钩子配置，每个新克隆都应先执行只读自检，确认无误后再显式启用当前仓库本地钩子：

- 消费仓：
  1. 只读自检：`node .github/gov/hooks/doctor.ts`
  2. 确认后启用（仅改本仓本地配置，可重复运行）：`node .github/gov/hooks/doctor.ts --init`（等效于 `git config --local core.hooksPath .github/gov/hooks`）
- 治理仓：
  1. 只读自检：`node packages/hooks/scripts/doctor.ts`
  2. 确认后启用（仅改本仓本地配置，可重复运行）：`node packages/hooks/scripts/doctor.ts --init`（等效于 `git config --local core.hooksPath packages/hooks/scripts`）

如果当前仓库本地已配置自定义非受管 `core.hooksPath`，`doctor.ts --init` 会拒绝静默覆盖并保持原配置不变；请先检查既有钩子脚本（消费仓如需保留可迁移至 `.github/gov-ext/hooks/`），确认替换后再显式执行 `--init --force`。如果仅全局配置了其他 `core.hooksPath`，`--init` 只会写入当前仓库本地配置进行覆盖，不会修改全局 Git 配置。

**独立 clone 与 linked worktree 的配置作用域差异**：独立克隆各自拥有独立的 `.git/config`，需分别执行初始化；linked worktree 默认与主仓库共享同一份 `local`（`.git/config`）配置，但当仓库启用了 `extensions.worktreeConfig=true` 且设置了 `git config --worktree core.hooksPath` 时，`worktree` 级配置优先级高于 `local`。`doctor.ts` 会通过 `git config --show-scope` 核对实际生效作用域，不会静默修改 `worktree` 级配置，也不会在被更高优先级覆盖时误报启用成功。

## 本地钩子与远端门禁的分工

| 层次 | 触发时机 | 主要校验内容 | 可否绕过与定位 |
| --- | --- | --- | --- |
| 本地 `pre-commit` 钩子 | 本地提交前（离线） | 校验 SHA-256 与 `commit.gpgsign=true`、拦截 `main` 直提、`staging/` 临时文件、`.config/` 与疑似敏感凭据、组织继承模板路径及受管文件/受管区块改动，并串联 `.github/gov-ext/hooks/pre-commit.ts` | 可被 `--no-verify` 跳过；用于快速防误操作与防 AI 幻觉护栏 |
| 本地 `commit-msg` 钩子 | 提交说明生成后（离线） | 校验 Conventional Commits 英文类型与中文摘要、拦截 AI 工具署名（含同形字与零宽字符绕过）及提交说明中的关闭指令，并串联扩展钩子 | 可被 `--no-verify` 跳过；用于提前纠正提交格式 |
| 本地 `pre-push` 钩子 | 推送前（联网核对远端） | 拦截向 `main` 推送/强推/删除、不合规短期分支名以及落后于远端主线或同名分支的过期提交，并串联扩展钩子 | 可被 `--no-verify` 跳过；用于减少无效推送 |
| 远端 GitHub Rulesets 与云端门禁 | 推送/开 PR/合并时（云端） | 强制线性历史、禁用强推与删除、`yantai/governance` 确定性规则检查、`yantai/auto-review` Ed25519 本地独立审查二值结论、仓库自有 CI（若有）、活跃组织管理员确认与 TOCTOU 二次回读后 Squash 合并 | 不可绕过的最终权威门禁；本地未启用钩子或绕过本地检查仍会被远端拦截 |
