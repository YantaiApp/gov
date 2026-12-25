# 强制反向测试矩阵

本文列出治理体系必须长期覆盖的反向场景。当前 **M1 离线全链路集成与反向测试矩阵（含 `R-13` 定稿蓝图逐字核验）已全部冻结并实测通过**，`npm test` 自动串联单元测试与断网守卫集成测试。新增或修改任何强制规则时，必须在同一 PR 中补充对应的正反向测试并更新本文。

| 编号 | 分组 | 必须拦截或验证的反向场景 | 预期结果 | M1 测试文件与用例名 |
| --- | --- | --- | --- | --- |
| R-01 | 鉴权与边界 | 外部贡献者或非管理员评论 `/yantai approve`、`/yantai approve-close`、`/yantai revoke` 或 `/yantai sync` | 零写入，不更新撤销账本，不放行检查 | `tests/integration/reverse-matrix.test.mjs`：`R-01 鉴权与边界：非管理员评论审批、撤销与同步指令零写入`（配套：`services/worker.test.ts`） |
| R-02 | Webhook 安全 | 裸 `/github`、非法路径前缀、路径穿越、编码斜杠、缺失或错误 HMAC-SHA256 签名（含 `ping` 事件） | 拒绝并返回固定安全响应头，零写入 | `tests/integration/reverse-matrix.test.mjs`：`R-02 Webhook 安全：断网守卫生效，非法路径与错误或缺失签名全拒并附固定安全头`（配套：`services/worker.test.ts`） |
| R-03 | 仓库前提 | 私有仓库、fork 仓库、非 SHA-256 对象格式、仓名连字符超过 2 个或混用风格 | 跳过或拒绝治理写入，不创建规则集或 PR | `tests/integration/reverse-matrix.test.mjs`：`R-03 仓库前提：私有、fork、非 SHA-256 及非法仓名零写入跳过`（配套：`packages/core/naming.test.ts`） |
| R-04 | 受管文件保护 | 非 `yantai-gov-writer[bot]` 修改受管只读文件或局部受管区块；`MANIFEST.json` 出现篡改或未知版本 | 远端检查阻断，受管同步在任何写入前中止 | `tests/integration/reverse-matrix.test.mjs`：`R-04 受管文件保护：非 writer 修改受管区阻断且篡改 MANIFEST 同步零写入中止`（配套：`packages/core/files.test.ts`） |
| R-05 | 扩展区校验 | `.github/gov-ext/` 下 JSON 重复字段、未知字段、非法标签前缀，或派生 `subtype:*` 未绑定五类原生 Type 之一 / 与实际 Type 不一致 | 校验失败并阻断放行 | `tests/integration/reverse-matrix.test.mjs`：`R-05 扩展区校验：重复键、非法标签前缀与 subtype 原生类型错配阻断`（配套：`packages/core/ext-schema.test.ts`） |
| R-06 | AI 署名与语言 | 提交作者、提交者、`Co-authored-by` 或 PR 正文中出现 AI 工具标识（含大小写、Unicode 归一化、同形字与零宽字符绕过）；普通用户纯英文提交摘要；白名单合法 GitHub App（如 `dependabot[bot]`）的英文提交作为正例 | AI 署名与非白名单纯英文摘要全部拦截，合法 GitHub App `[bot]` 及其英文依赖提交放行 | `tests/integration/reverse-matrix.test.mjs`：`R-06 AI 署名与语言：变形 AI 署名与非白名单英文拦截、dependabot 英文提交正例放行`（配套：`packages/checks/governance.test.ts`） |
| R-07 | Issue 与引用 | 主引用缺失或多条、标题或提交中夹带 `Closes`/`Fixes`、仍需部署却误用 `Closes`、主 Issue 已关闭或无类型、存在未关闭或不可见 `blocked_by` | 检查阻断并提示准确原因 | `tests/integration/reverse-matrix.test.mjs`：`R-07 Issue 与引用：主引用缺失或多条、杂散关闭指令、关闭/无类型 Issue 与未闭/不可见阻塞拦截`（配套：`packages/checks/governance.test.ts`） |
| R-08 | 审批与撤销 | 审批评论被编辑、同秒撤销（`approvedAt === revokedAt`）、删除撤销评论企图恢复旧授权、检查期间 PR/Issue/Ruleset 变化（TOCTOU） | 一律拒绝通过，D1 撤销记录永久生效 | `tests/integration/reverse-matrix.test.mjs`：`R-08 审批与撤销：编辑评论、同秒撤销、删除撤销评论仍生效及 TOCTOU 并发漂移阻断`（配套：`packages/checks/governance.test.ts`） |
| R-09 | 有界分页 | PR 变更文件 300 个 vs 301 个、提交 100 vs 101、阻塞依赖 100 vs 101、PR 评论 200 vs 201 | 恰好上限时完整拉取；超上限时明确报错阻断，严禁静默截断 | `tests/integration/reverse-matrix.test.mjs`：`R-09 有界分页：300/301 文件、100/101 提交、100/101 阻塞依赖与 200/201 评论精确边界`（配套：`packages/checks/governance.test.ts`） |
| R-10 | AI 审核门禁 | `yantai/auto-review` 未完成、超时或返回非法 JSON；对比策略 B 下审查完成且结构化报告含 `blocker` 项 | 未完成/超时/解析失败禁止推送人工确认；完成且报告合法时推给人工裁决 | `tests/integration/reverse-matrix.test.mjs`：`R-10 AI 审核门禁：超时与非法 JSON 阻断推进，策略 B 含 blocker 合法中文报告推进人工确认`（配套：`packages/checks/auto-review.test.ts`） |
| R-11 | 自动合并与 `M0.x` | D1 熔断开关关闭或库异常；已有消费仓 `M0.x` 治理补丁 PR 企图跳过人工确认自动合并；崩溃后重复投递 Webhook | 零合并、不重复建单/建 PR，保护规则完整保留 | `tests/integration/reverse-matrix.test.mjs`：`R-11 自动合并与 M0.x：熔断关闭或库异常零合并、M0.x 拒免人工合并、重投幂等与开启后受控合并`（配套：`services/worker.test.ts`） |
| R-12 | 本地跨平台钩子 | `main` 直提、改受管文件/受管区块（对比改区块外不误报）、提交 `staging/` 或私钥文件、无中文摘要、AI 署名、提交写 `Closes #N`、强推 `main` 或分支落后远端 | 对应本地钩子正确拦截，Windows/macOS/Linux 路径与 LF 语义一致 | `tests/integration/reverse-matrix.test.mjs`：`R-12 本地跨平台钩子：全量拦截规则、局部受管块外放行与 LF 语义一致`（配套：`packages/hooks/hooks.test.ts`） |
| R-13 | 消费仓蓝图 | 全新空仓 M0 初始化产出的里程碑、接入主单与 `M0.x` 补丁单正文结构（已按 `task.yml` 定稿冻结） | 与定稿蓝图逐项一致且不含敏感数据 | `tests/integration/reverse-matrix.test.mjs`：`R-13 消费仓蓝图：空仓 M0 与已有仓 M0.x 产出结构校验且不含敏感数据`（配套：`packages/core/blueprints.test.ts`） |
