# 本地零依赖治理钩子与环境自检（`packages/hooks/`）

本模块提供跨平台（Windows、macOS、Linux）的极简本地护栏脚本，仅使用 Node.js 24 内置模块，零第三方依赖，可原样同步至消费仓 `.github/gov/hooks/` 直接运行。

## 文件说明

- `scripts/pre-commit`、`scripts/commit-msg`、`scripts/pre-push`：2 行 POSIX Shell 入口壳，立即将控制权交给同目录 `hook-runner.ts`。
- `scripts/hook-runner.ts`：
  - `pre-commit`（不联网）：拦截 `main` 直提、未授权修改受管只读文件与局部受管区块（区块外改动不误报）、`staging/` 临时文件、明文密钥文件、非 SHA-256 或未开启提交签名，并串联 `.github/gov-ext/hooks/pre-commit.ts`。
  - `commit-msg`：校验 Conventional Commits 英文类型加中文摘要、拦截全 AI 工具署名（含 Unicode 归一化与同形字绕过）及提交说明中的关闭指令，并串联扩展钩子。
  - `pre-push`（联网）：拦截向 `main` 推送/强推/删除、不合规分支名以及落后于远端的过期提交，并串联扩展钩子。
- `scripts/doctor.ts`：只读环境自检脚本，支持 `--json` 输出，发现缺失项时给出建议操作且绝不读取私钥内容。
- `index.ts`：导出 `loadHookFiles()`，供受管文件生成器将钩子脚本纳入 `.github/gov/MANIFEST.json`。

## 本地启用

- 治理仓：`git config --local core.hooksPath packages/hooks/scripts`
- 消费仓：`git config --local core.hooksPath .github/gov/hooks`

注意：本地钩子仅作防误操作与防 AI 幻觉护栏，可被 `--no-verify` 跳过，远端 Rulesets 与云端检查仍是不可绕过的最终门禁。
