# `packages/checks`

本包实现 `YantaiApp` 远端治理检查引擎的核心逻辑，不导入任何 `node:*` 模块，可在 Node.js 24 与 Cloudflare Workers 两侧直接运行。

## 模块说明

- `policy.ts`：AI 工具署名检测（含 Unicode 归一化与同形字拦截）、合法 GitHub App 白名单豁免、Conventional Commits 中文摘要校验、PR 唯一主引用解析与关闭指令防泄漏。
- `acceptance.ts`：主 Issue 摘要、自动审查报告摘要标记解析、绑定完整上下文的证据摘要计算与 `/yantai approve` / `/yantai approve-close` / `/yantai revoke` 指令解析。
- `auto-review.ts`：本地独立审查严格二值中文 Schema 校验（仅允许 `approve` 且零 `blocker` 或 `request_changes`）、静态规则提示与 PR Review / Check Run 报告渲染，不包含任何外部 HTTP 请求。
- `governance.ts`：`yantai/governance` 确定性检查主流程，覆盖仓库前提、规则集核验、有界分页（300 文件、100 提交、100 依赖、200 评论）、受管文件与扩展区 Schema 校验、本地审查明确通过/不通过门禁、管理员未编辑审批评论与原生按钮校验、撤销账本对比及 TOCTOU 二次回读。
- `index.ts`：统一导出公共接口与类型。

运行方式：在仓库根目录执行 `npm run typecheck && npm test`。
