# `packages/checks`

本包实现 `YantaiApp` 远端治理检查引擎的核心逻辑，不导入任何 `node:*` 模块，可在 Node.js 24 与 Cloudflare Workers 两侧直接运行。

## 模块说明

- `policy.ts`：AI 工具署名检测（含 Unicode 归一化与同形字拦截）、合法 GitHub App 白名单豁免、Conventional Commits 中文摘要校验、PR 唯一主引用解析与关闭指令防泄漏。
- `acceptance.ts`：主 Issue 摘要、自动审查报告摘要标记解析、绑定完整上下文的证据摘要计算与 `/yantai approve` / `/yantai approve-close` / `/yantai revoke` 指令解析。
- `governance.ts`：`yantai/governance` 确定性检查主流程，覆盖仓库前提、规则集核验、有界分页（300 文件、100 提交、100 依赖、200 评论）、受管文件与扩展区 Schema 校验、策略 B 自动审查门禁、管理员未编辑审批评论校验、撤销账本对比及 TOCTOU 二次回读。
- `index.ts`：统一导出公共接口与类型。

运行方式：在仓库根目录执行 `npm run typecheck && npm test`。
