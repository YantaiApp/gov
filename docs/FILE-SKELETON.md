# 治理仓与消费仓文件骨架规范

本文是 `YantaiApp/gov` 维护文件分类、受管区、消费仓受控扩展区、局部受管块与禁止同步边界的唯一权威规范。同步生成器、`MANIFEST.json` 计算逻辑与本地钩子已全部在 `packages/core/` 与 `packages/hooks/` 实现并上线运行。

## 1. 文件三大分类

| 类别 | 定义 | 典型路径 |
| --- | --- | --- |
| 本仓自用 | 仅服务 `YantaiApp/gov` 自身开发、测试、部署与治理文档维护，不自动同步到消费仓 | `docs/`、`packages/`、`services/`、`tests/`、治理仓根 `package.json`、`tsconfig.json`、`.github/workflows/`、`.github/dependabot.yml` |
| 同步给消费仓 | 由治理仓生成器写入、合并或首次初始化到消费仓的目标路径 | 本文第 2 节的受管只读区与第 3 节的受控扩展区 |
| 生成物与过程产物 | 工具输出、缓存、临时证据与日志，不是手工维护的源 | `node_modules/`、`.wrangler/`、`coverage/`、`staging/issue-<N>/`（除 `staging/README.md`） |

## 2. 消费仓受管只读区（Managed）

以下路径由 `yantai-writer[bot]` 统一维护；除该机器人外，任何 PR 修改受管路径或受管区块均会被远端 `yantai/governance` 与本地 `pre-commit` 阻断。

| 路径 | 同步策略 | `MANIFEST.json` 记录方式 | 说明 |
| --- | --- | --- | --- |
| `AGENTS.md` | 整文件受管 | 精确 SHA-256（`mode: "full"`） | 精炼 AI 总入口、文件权限边界、全部铁律与本仓自包含规则索引 |
| `CLAUDE.md` | 整文件受管 | 精确 SHA-256（`mode: "full"`） | Claude Code 桥接入口；消费仓受管生成时用 `@` 直接引入 `AGENTS.md`、`PROJECT.md`、`.github/gov/GOVERNANCE.md` 与 `.github/gov/AGENTS-POLICY.md`（治理仓与组织默认仓不生成 `.github/gov/`，仅引入前两者以避免悬空引用） |
| `GEMINI.md` | 整文件受管 | 精确 SHA-256（`mode: "full"`） | Gemini CLI / Antigravity 桥接入口；消费仓受管生成时用 `@` 直接引入 `AGENTS.md`、`PROJECT.md`、`.github/gov/GOVERNANCE.md` 与 `.github/gov/AGENTS-POLICY.md`（治理仓与组织默认仓不生成 `.github/gov/`，仅引入前两者以避免悬空引用） |
| `staging/README.md` | 整文件受管 | 精确 SHA-256（`mode: "full"`） | `staging/` 目录下唯一入仓文件，规范本地非入仓过程产物骨架、生命周期与安全红线 |
| `.github/gov/GOVERNANCE.md` | 整文件受管 | 精确 SHA-256（`mode: "full"`） | 消费仓自包含完整中文治理指南 |
| `.github/gov/AGENTS-POLICY.md` | 整文件受管 | 精确 SHA-256（`mode: "full"`） | 主会话允许动作、显式禁止清单、默认 Sub-Agent 路由与表达纪律 |
| `.github/gov/MANIFEST.json` | 整文件受管 | 不包含自身摘要（避免自引用循环） | 记录治理版本、受管路径清单、同步模式与整文件 SHA-256 校验和 |
| `.github/gov/hooks/*` | 整文件受管 | 逐文件精确 SHA-256（`mode: "full"`） | `pre-commit`、`commit-msg`、`pre-push` 的 2 行 Shell 壳及对应的 Node.js 24 原生 TypeScript 校验脚本（含 `doctor.ts`） |
| `.claude/settings.json` | 局部受管 | 标记 `mode: "partial"` | 仅管控 `attribution` 字段（关闭 AI 提交/PR 署名与会话链接），保留其余字段 |
| `.gitignore` | 局部受管 | 标记 `mode: "partial"` | 仅管控 `# BEGIN yantai-gov managed` 与 `# END yantai-gov managed` 之间的治理忽略项（`/.config/`、`/.worktrees/`、`/staging/*` 与 `!/staging/README.md`） |
| `.gitattributes` | 局部受管 | 标记 `mode: "partial"` | 仅管控 `# BEGIN yantai-gov managed` 与 `# END yantai-gov managed` 之间的跨平台 `eol=lf` 规则 |

校验规则要求：本地 `pre-commit` 仅拦截局部受管文件的受管区块或 `attribution` 字段变更，消费仓在区块之外新增自身忽略规则或配置字段不会触发误报。

## 3. 消费仓受控扩展区（Seed-Once）

以下路径仅在全新空仓首次 `M0` 接入时生成初始模板或目录占位；文件一旦存在，后续任何治理同步永不覆盖、永不报冲突。

| 路径 | 初始内容 | 治理约束 |
| --- | --- | --- |
| `PROJECT.md` | 项目指南初始模板 | 自由维护架构、命令、业务阶段和加严规则，不得削弱受管基线 |
| `README.md` | 仓库标题占位 | 空仓首次生成，后续自由维护 |
| `.github/gov-ext/labels.json` | `{"labels":[]}` | 按约定命名空间（如 `area:*`、`module:*`）声明派生标签，须通过 Schema 校验 |
| `.github/gov-ext/issue-types.json` | `{"subtypes":[]}` | 声明派生子类型，每项 `extends` 必须指向五类原生 Issue Type 之一 |
| `.github/gov-ext/agents.json` | `{"routes":{}}` | 定义任务域到专属 Sub-Agent 的映射，未定义项自动回退 `general-purpose` |
| `.github/gov-ext/hooks/` | 目录说明文件 `README.md` | 存放消费仓自定义 `.ts` 钩子脚本（如 `pre-commit.ts`），由受管钩子自动发现并按序串联执行 |

消费仓可自由维护 `.claude/rules/`、`.agents/rules/`、`.github/workflows/` 及业务源码与文档，但不得自行创建 `.github/ISSUE_TEMPLATE/` 或 `.github/PULL_REQUEST_TEMPLATE.md` 以免覆盖组织默认模板继承。扩展区三个 JSON 文件的示例结构见 [docs/examples/gov-ext/](examples/gov-ext/)。

## 4. 组织默认仓（`YantaiApp/.github`，本地实体目录 `github.git`）的特殊说明

本地工作区直接使用实体目录 `github.git` 映射远端 `YantaiApp/.github`，禁止使用 `.github` 目录名或软链接以免被其他工具误识别。仓内根目录放置社区健康文件，`profile/README.md` 放置组织主页，`.github/ISSUE_TEMPLATE/` 放置无数字编号的六份默认 YAML 表单，`.github/PULL_REQUEST_TEMPLATE.md` 放置默认 PR 模板。该仓属于治理特殊仓，仅维护组织默认模板、社区健康文档与规则集/配置合规，不生成消费仓受管目录 `.github/gov/`（与第 2 节一致）。

## 5. 禁止同步黑名单

治理同步器严禁将以下内容写入或伪装成生成物同步到消费仓：

- 凭据与敏感信息：私钥、Token、密码、`.env`、`.env.*`、`.dev.vars`、Wrangler Secrets 及任何真实敏感数据。
- 治理仓过程与内部文档：`staging/`、盘点报告、完整对话、内部推理记录、未脱敏日志以及整个 `docs/` 目录（含 `docs/REQUIREMENTS.md`、`docs/DECISIONS.md`、`docs/OPERATIONS.md`、`docs/FILE-SKELETON.md`、`docs/REVERSE-TESTS.md` 及未来预留的 `docs/en/`；消费仓只接收专门生成的自包含 `.github/gov/` 精简权威文件）。
- 云端服务与测试夹具：`services/`、`tests/`、`packages/` 源码、模拟器和各类 `*.test.*` 文件。
- 治理仓自身工程配置：`package.json`、`package-lock.json`、`tsconfig.json`、`.github/workflows/`、`.github/dependabot.yml` 以及治理仓 `README.md` 与 `PROJECT.md` 正文。
- 构建缓存与系统垃圾：`node_modules/`、`.wrangler/`、`coverage/`、`*.log`、`.DS_Store`。

## 6. 消费仓 `docs/` 推荐骨架与工作区外层本地目录

### 6.1 消费仓 `docs/` 推荐标准骨架（按需创建，不建空壳）

治理规范仅约定「撰写某类文档时应放哪里、如何命名」，小仓无需预先创建空文件；业务专题目录可自由扩展并在 `PROJECT.md` 中登记（严禁与语言代码目录冲突）：

```text
docs/
├── REQUIREMENTS.md              # 需求规格（REQ-*、NFR-*、US-*）
├── ARCHITECTURE.md              # 系统架构、模块边界与核心数据流
├── DECISIONS.md                 # 轻量决策台账（中小型仓用单文件记录 ADR-*）
├── TESTS.md                     # 核心正向测试与验收矩阵（TC-*；反向矩阵可用 REVERSE-TESTS.md 承载 RT-*）
├── OPERATIONS.md                # 部署、配置、排障、风险与演练手册（RISK-*、DRILL-*）
├── adr/ADR-<N>-<slug>.md        # 决策较多时的独立 ADR 文件（不补 0）
├── poc/POC-<N>-<slug>.md        # 技术探索与实验报告
├── rfc/RFC-<N>-<slug>.md        # 重大变更设计提案（按需）
├── incidents/INC-<N>-<slug>.md  # 线上故障复盘
├── references/                  # 本地化外部参考文献快照（低于本仓权威文档，不做 en/ 镜像，严禁凭据/超大二进制，建议注明来源与日期）
└── en/                          # 多语言预留（BCP 47 目录，镜像同名文件）
```

**仓外本地知识文件禁令**：代码、文档、配置与 AI 任务严禁引用仓库目录之外的本地参考资料、业务输入文档、外部源码或宿主机个人文件；确需参考须建议用户脱敏并确认无凭据或版权风险后拷入 `docs/references/`。仅 3 类基础设施运行路径豁免：外层 `../.config/`（仅签名脚本按相对路径读取，AI 严禁读取或拷入仓库）、外层 `../.worktrees/` 与系统临时目录（`/tmp/` 或 `%TEMP%`）。

### 6.2 消费仓本地 `staging/` 骨架与存量迁移（不入仓）

除受管的 `staging/README.md` 外全部忽略：按 `staging/issue-<N>/{notes,review,evidence,tmp}` 与 `staging/scratch/` 组织；约定 `staging/issue-<N>/notes/checkpoint.md` 为绑定 Issue、角色、分支与授权范围的滚动检查点（仅实施 Sub-Agent 可续跑与更新，主会话仅调度汇报，全新独立只读审查 Worktree 严禁接续实施；跨设备通过远端分支与 Issue 评论兜底）。严禁存放私钥、API Key 或明文 Secret；Issue 关闭并归档脱敏证据后删除对应目录。

**存量消费仓已有非受管 `staging/README.md` 时的迁移路径**：`mergeManagedFile` 对缺少 `yantai:managed-file` 自校验头的既有 `staging/README.md` 按 fail-closed 返回 `conflict` 并零写入中止（防止静默覆盖用户自定义说明）。迁移不得弱化受管保护门禁：
- **上线前迁移（推荐）**：在部署包含受管 `staging/README.md` 的新版 Worker 之前，将原说明备份至 `PROJECT.md` 或 `docs/`，通过常规 PR 删除旧文件（此时尚未纳入受管只读集合），合并并升级 Worker 后由管理员评论 `/yantai sync` 接入受管 `staging/README.md`；
- **上线后遗留仓迁移**：新版 `yantai/governance` 已严格禁止非 `yantai-writer[bot]` 删除或修改 `staging/README.md`，常规 PR 会被 `managed-file-unauthorized` 阻断；须先在 `YantaiApp/gov` 建单按治理例外登记范围、理由、补偿与到期时间，或通过受控的 `yantai-writer[bot]` 授权迁移流程完成替换。

### 6.3 工作区外层 `.config/` 与 `.worktrees/`（不入任何 Git 仓库）

```text
<workspace>/
├── .config/                                     # 0700，排除云同步（如 Dropbox user.com.dropbox.ignored=1）
│   ├── review/                                  # verifier.pkcs8.pem (0600)、verifier.spki.pem (0644)
│   ├── github-apps/                             # yantai-{admin,writer,reviewer,merger}.{pkcs1,pkcs8}.pem (0600)
│   └── secrets/                                 # webhook.secret (0600)、queue.secret (0600)
├── .worktrees/                                  # 统一 Worktree 根目录
│   └── <repo短名>/
│       ├── <type>-<issue号>-<slug>/             # 开发 Worktree（分支名 / 换 -）
│       └── review-pr-<pr号>/                    # 只读 detached HEAD 审查 Worktree
├── gov.git/
├── github.git/
└── <Repo>.git/
```

## 7. 多语言文档预留约定

多语言文档统一采用标准 BCP 47 语言代码（简体中文 `zh-CN`，英文 `en`）：

- GitHub 根目录入口文件（如 `README.md`、`CONTRIBUTING.md`、`SECURITY.md`）默认中文且不加后缀，未来提供英文版时使用 `*.en.md`（如 `README.en.md`）并在文件顶部互相链接。
- `docs/` 目录默认直放简体中文文档；未来新增其他语言时，按语言代码建立子目录（如 `docs/en/`）镜像同名文件，避免在当前单语阶段增加冗余层级。
- 治理受管核心文件（`AGENTS.md`、`.github/gov/`、`staging/README.md`）仅维持单一权威中文版，不做双语并行维护，以防规则条款出现漂移冲突。

## 8. 变更规则

新增、删除、改名受管路径或调整合并策略时，必须在同一 PR 中同步更新本文、`packages/core/` 同步实现及对应正反向测试；若涉及消费仓受管内容变化，发布后须通过 `M0.x` 补丁 PR 经人工确认后逐仓同步。
