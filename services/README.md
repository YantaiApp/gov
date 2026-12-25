# `services`

本目录实现 `YantaiApp` 治理体系的 Cloudflare Worker 运行时，非测试源码不导入任何 `node:*` 模块，仅依赖 `packages/core/`、`packages/checks/` 与标准 Web API。

## 文件说明

- `wrangler.toml`：Worker 入口、D1 绑定、主/死信队列与 Cron 触发器配置（不包含路由与密钥）。
- `schema.sql`：D1 账本建表语句（`deliveries`、`repository_leases`、`revocations`、`automation_controls` 与 `automation_control_audit`）。
- `security.ts`：固定安全响应头、原始 URL 严格路由校验、恒定时间 HMAC-SHA256 验签、队列签名信封、GitHub App RS256 JWT 签发与日志脱敏。
- `db.ts`：D1 幂等投递去重、租约抢占与续期、单调递增撤销记录、fail-closed 熔断开关与同批事务审计。
- `github-client.ts`：四个私有 App 最小权限单仓令牌签发（强制 `repositories: [repo]`）与 REST 适配器。
- `orchestrator.ts`：空仓全自动 `M0` 接入、已有消费仓 `M0.x` 补丁同步（强制人工确认）、PR 三阶段检查/AI 审查/受控 Squash 合并及定时漂移告警。
- `index.ts`：导出 Cloudflare Worker `{ fetch, queue, scheduled }`。
- `worker.test.ts`：基于 `node:sqlite` 与动态内存 RSA 密钥对的离线单元与编排测试。

运行方式：在仓库根目录执行 `npm run typecheck && npm test`。
