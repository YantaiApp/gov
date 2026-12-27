import { BRAND } from './brand.ts';
import { EXT_AGENTS_PATH, EXT_ISSUE_TYPES_PATH, EXT_LABELS_PATH } from './ext-schema.ts';

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const rotr = (value: number, shift: number): number => (value >>> shift) | (value << (32 - shift));

// 纯 TypeScript 同步 FIPS 180-4 SHA-256，不依赖 node:crypto，可在 Cloudflare Workers 原生运行。
export function sha256Hex(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i++) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7].map((word) => word.toString(16).padStart(8, '0')).join('');
}

export const STAGING_README_PATH = 'staging/README.md';
export const MANIFEST_PATH = `${BRAND.managedDir}/MANIFEST.json`;
export const MANAGED_SETTINGS_PATH = '.claude/settings.json';
export const MANAGED_GITIGNORE_PATH = '.gitignore';
export const MANAGED_GITATTRIBUTES_PATH = '.gitattributes';

export const MANAGED_GITIGNORE_BLOCK = `${BRAND.managedBlockStart}
/.config/
/.worktrees/
/staging/*
!/staging/README.md
${BRAND.managedBlockEnd}`;

export const MANAGED_GITATTRIBUTES_BLOCK = `${BRAND.managedBlockStart}
* text=auto eol=lf
*.md text eol=lf
*.yml text eol=lf
*.yaml text eol=lf
*.json text eol=lf
*.ts text eol=lf
*.mjs text eol=lf
*.js text eol=lf
*.sh text eol=lf
${BRAND.managedBlockEnd}`;

export const MANAGED_ATTRIBUTION = Object.freeze({
  commit: '',
  pr: '',
  sessionUrl: false,
});

export type ManifestFileEntry =
  | Readonly<{ mode: 'full'; sha256: string }>
  | Readonly<{ mode: 'partial' }>;

export type ManagedManifest = Readonly<{
  version: string;
  repository: string;
  files: Readonly<Record<string, ManifestFileEntry>>;
}>;

const KNOWN_VERSIONS = new Set<string>([BRAND.managedBaselineVersion]);
const HEADER_RE = /^<!--\s*yantai:managed-file\s+id="([a-z0-9-]+)"\s+version="([a-z0-9.-]+)"\s+checksum="([a-f0-9]{16})"\s+DO NOT EDIT:.*?-->\n([\s\S]*)$/;

const normalizeFullRepo = (text: string): string =>
  text.replace(new RegExp(`${BRAND.orgName}/[a-z0-9_.-]+`, 'gi'), `${BRAND.orgName}/<repo>`);

function wrapManagedMarkdown(id: string, note: string, body: string): string {
  const checksum = sha256Hex(normalizeFullRepo(body)).slice(0, 16);
  return `<!-- ${BRAND.managedFileHeaderPrefix} id="${id}" version="${BRAND.managedBaselineVersion}" checksum="${checksum}" DO NOT EDIT: ${note} -->\n${body}`;
}

function fullRepoName(repo: string): string {
  if (typeof repo !== 'string' || repo.length === 0 || !/^[a-z0-9_.-]+$/i.test(repo) || repo === '.' || repo === '..') {
    throw new TypeError(`无效的仓库名称：${String(repo)}`);
  }
  return `${BRAND.orgName}/${repo}`;
}

function agentsMarkdown(repo: string): string {
  const full = fullRepoName(repo);
  const body = `# 仓库治理基线与 AI 协作入口（${full}）

> **置顶硬禁令（必读）**
> 严禁任何 AI 工具（含 \`/init\`、自动记忆写入、文档整理任务）直接修改、追加或覆盖本文件（\`AGENTS.md\`）及其他治理受管文件；本仓项目专属 AI 指令、命令入口与加严约定**只能在 \`PROJECT.md\`**（及受控扩展区 \`${BRAND.extDir}/\`）中维护，详细架构设计、需求与决策文档按 \`docs/\` 骨架管理。如需调整组织级治理基线，请提交至 \`${BRAND.orgName}/${BRAND.govRepo}\`。

## 1. 启动自检与中断恢复（进入仓库自动执行）

无论使用 Codex、Claude Code、Gemini CLI 还是 Antigravity，进入 ${full} 即自动执行以下自检，无需用户重复提醒：

- **环境与仓库只读自检**：先读取本文件、[PROJECT.md](PROJECT.md)、[${BRAND.managedDir}/GOVERNANCE.md](${BRAND.managedDir}/GOVERNANCE.md)、[${BRAND.managedDir}/AGENTS-POLICY.md](${BRAND.managedDir}/AGENTS-POLICY.md) 与 [${EXT_AGENTS_PATH}](${EXT_AGENTS_PATH})，执行 \`git fetch --prune origin\` 检查分支与工作区状态；运行 \`${BRAND.hooksPath}/doctor.ts\` 只读检测本机环境（Git 不低于 2.40、SHA-256、Git 身份与 SSH 提交签名、Node.js 不低于 24.0.0、\`core.hooksPath\` 是否指向 \`${BRAND.hooksPath}\`、\`gh\` 登录状态）。发现缺项时先列出建议步骤，**经用户明确确认后**方可代配本机 \`git config\`（严禁读取或输出任何私钥）。
- **中断恢复与严格角色边界**：\`staging/issue-<N>/notes/checkpoint.md\` 须绑定具体 Issue、角色、分支与授权范围；恢复前须先核对范围与授权状态，并与 \`git status\`、\`git diff --stat\` 及远端 Issue/PR 状态交叉校准（以实际代码和实测结果为准）。**仅实施 Sub-Agent** 可在原授权范围内续跑、推送分支与更新检查点（工作区干净且下一步清晰时简报续跑，存在半截脏改动须先经用户确认）；**主会话**仅能读取检查点用于调度与汇报；**全新独立只读审查 Worktree（\`review-pr-<N>\`）与 \`review\` Sub-Agent** 严禁因通用启动规则接续实施任务或写入文件。

## 2. 沟通、评估与防乱写纪律

- **先评估再处理、不迎合不吹捧**：陈述保持客观克制，不吹不捧、不盲目附和；收到用户要求时不得直接照搬，必须先评估其合理性、前提假设、风险、与现有规则/架构是否冲突以及是否存在更简单方案。发现缺陷或冲突须直接指出并给出依据与替代建议，经用户权衡拍板后再执行（安全与审批红线不可突破）。
- **自然准确的中文表达**：所有文档、Issue、PR、审查意见和汇报均使用自然、准确的中文完整句子（代码标识、命令与提交类型前缀除外）；不写电报体，不使用生造词或生搬硬套的黑话，能用一句话说清楚的内容不拆成两句。
- **客观据实与验证边界**：所有结论必须以实际读取的文件、接口返回或命令输出为准，严禁编造事实、代码行为或测试结果；汇报必须清晰区分已验证事实、未验证项、合理推测与失败阻塞项，未实际执行或未通过验证的任务一律标注未完成，严禁以目测或推断代替验证。
- **防乱写文件与落盘纪律（三分边界）**：
  1. **报告、总结、汇总与方案对比**：默认**仅输出在屏幕**；仅在获得用户**显式同意**后才可落盘至合规位置（长期文档进 \`docs/\`，单 Issue 过程材料进 \`staging/issue-<N>/notes/\`），且**落盘前必须先设计并确认规范的文件骨架**；
  2. **确需落盘的极短命临时文件**（大体积日志、一次性调试脚本等）：先写入**系统临时目录**（Linux/macOS 为 \`/tmp/\`，Windows 为 \`%TEMP%\`），写前同样先设计清晰命名骨架（如 \`/tmp/yantai-<repo>-<issue>/\`）；
  3. **规范预先授权的运行状态文件**：仅限实施 Sub-Agent 滚动更新的 \`staging/issue-<N>/notes/checkpoint.md\`（关键节点或跨机切换前同步推送分支并在关联 Issue 留简短进展评论兜底）与审查提交器所需的 \`staging/issue-<N>/review/pr-<M>.json\`。除此以外，严禁未经用户显式同意擅自在仓库内新建任何报告、汇总或草稿文件。
- **禁止引用仓外本地知识文件**：代码、文档、配置与 AI 任务严禁引用仓库目录之外的本地参考资料、业务输入文档、外部源码或宿主机个人文件；确需参考此类仓外资料时，须先建议用户脱敏并确认无凭据或版权风险后拷入本仓 \`docs/references/\`。仅 3 类基础设施运行路径与受控工具执行豁免（非知识引用）：工作区外层凭据目录 \`../.config/\`（仅签名脚本按相对路径读取，AI 严禁读取或拷入仓库；默认路径已于 \`${BRAND.orgName}/${BRAND.govRepo}#43\` 验证后正式生效；特殊布局下可显式传入 \`--key\` 覆盖，不扩大 AI 读取权限）、外层 Git Worktree 目录 \`../.worktrees/\`、系统临时目录（\`/tmp/\` 或 \`%TEMP%\`）中的极短命临时文件，以及受控调用治理仓 \`scripts/submit-review.ts\` 执行正式审查签名。
- **延伸文档冲突前置校验**：编写或修订 \`PROJECT.md\`、\`${BRAND.extDir}/\`、\`docs/\` 等延伸文档前，必须主动核对是否与 \`AGENTS.md\` 冲突或前后不一致，发现冲突须先修正后再写入；若评估确需调整 \`AGENTS.md\`，严禁在本仓直接修改，须先完成评估后回 \`${BRAND.orgName}/${BRAND.govRepo}\` 建单修订，再经 \`M0.x\` 补丁同步。

## 3. 工程实践五原则（参考 Andrej Karpathy）

1. **先澄清再动手**：开工前把前提假设、边界和取舍说清楚；需求有歧义或多种理解时先确认，不靠猜测直接修改。
2. **简单优先**：只写解决当前问题所需的最少代码和配置，不凭空增加当下用不到的抽象层、扩展点或多余防御逻辑。
3. **只改该改的地方**：每一处改动都必须对应当前 Issue 目标，不顺手修改、重排或重构范围外的代码与注释；只清理本次改动产生的无用内容。
4. **用可验证目标推进**：把任务转化为具体、可执行的验收条件，修改后通过实际运行验证，不凭目测宣称完成。
5. **保持上下文精简**：只读取当前步骤真正需要的文件和信息，避免无关材料稀释核心约束。

## 4. 主会话调度边界与 Sub-Agent 分工

- **主会话仅允许执行 4 项动作**：（1）轻读入口文件、\`PROJECT.md\`、\`${BRAND.managedDir}/\` 与路由配置（含第 1 节受控只读环境自检，以及经用户明确确认后的本机一次性 \`git config\` 初始化例外）；（2）拆解任务并派发给独立 Sub-Agent；（3）汇总各 Sub-Agent 的已验证事实、未验证项、合理推测与失败阻塞项并向用户汇报；（4）在业务取舍、里程碑拍板、环境配置确认、落盘显式同意或 PR 人工批准时与用户交互。
- **显式禁止清单**：严禁主会话直接修改业务代码或文档、严禁主会话直接开展大范围代码库或外部调研、严禁主会话亲自执行代码审查或 Issue 复核。执行者与复核/审核者必须隔离为不同 Sub-Agent。
- **任务域与默认路由**（优先读 \`${EXT_AGENTS_PATH}\`，未定义项回退为 \`${BRAND.defaultSubAgent}\`）：

| 任务域 | 涵盖内容 | 默认 Sub-Agent |
| --- | --- | --- |
| \`governance\` | Issue 起草与复核、里程碑规划、标签与依赖整理 | \`${BRAND.defaultSubAgent}\` |
| \`docs\` | 文档撰写、修订与链接校验 | \`${BRAND.defaultSubAgent}\` |
| \`code\` | 代码实现、配置修改、单元测试与自测 | \`${BRAND.defaultSubAgent}\` |
| \`review\` | 独立验收与代码审查（PR 正式审查须派发全新、独立、只读的 Sub-Agent） | \`${BRAND.defaultSubAgent}\` |
| \`research\` | 代码库盘点、外部资料与技术选型调研 | \`${BRAND.defaultSubAgent}\` |

## 5. 目录、来源索引、文件权限与编号规范

### 5.1 治理内容来源与文件权限总表

| 内容 | 路径 / 来源 | 权限与维护边界 |
| --- | --- | --- |
| 本仓项目专属 AI 指令、架构概览、命令入口与加严规则 | \`PROJECT.md\` | **自由维护**，治理同步永不覆盖 |
| 治理入口与桥接 | \`AGENTS.md\`、\`CLAUDE.md\`、\`GEMINI.md\` | **整文件受管（只读）**，严禁本仓或 AI 修改 |
| 自包含治理指南、调度规范与清单 | \`${BRAND.managedDir}/GOVERNANCE.md\`、\`${BRAND.managedDir}/AGENTS-POLICY.md\`、\`${BRAND.managedDir}/MANIFEST.json\` | **整文件受管（只读）**，\`MANIFEST.json\` 不含自身摘要 |
| 本地 Git 钩子与环境自检 | \`${BRAND.hooksPath}/\`（含 \`doctor.ts\`） | **整文件受管（只读）**，零第三方依赖 |
| 临时目录骨架说明 | \`staging/README.md\` | **整文件受管（只读）**，\`staging/\` 下唯一入仓文件 |
| 局部受管配置 | \`.claude/settings.json\`（仅 \`attribution\`）、\`.gitignore\`（\`/.config/\`、\`/.worktrees/\`、\`/staging/*\`、\`!/staging/README.md\`）、\`.gitattributes\`（受管 \`eol=lf\` 区块） | **局部受管**，区块/受管字段外自由维护 |
| 消费仓受控扩展区 | \`${EXT_LABELS_PATH}\`、\`${EXT_ISSUE_TYPES_PATH}\`、\`${EXT_AGENTS_PATH}\`、\`${BRAND.extDir}/hooks/\` | **首次创建后自由维护**，须符合 Schema |
| Issue/PR 模板与社区健康文件 | 由 \`${BRAND.orgName}/${BRAND.orgDefaultsRepo}\` 原生继承 | **严禁自建** \`.github/ISSUE_TEMPLATE/\` 或 \`.github/PULL_REQUEST_TEMPLATE.md\` |
| 本地独立审查签名提交器与凭据 | 治理仓 \`scripts/submit-review.ts\`；私钥位于外层 \`../.config/review/verifier.pkcs8.pem\` | \`0600\`，不入仓且排除云同步，严禁读取 |
| 组织级权威治理源文档 | \`${BRAND.orgName}/${BRAND.govRepo}\` 的 \`docs/\` 目录 | 修订治理基线须在 \`${BRAND.orgName}/${BRAND.govRepo}\` 建单推进 |

### 5.2 目录约定与统一编号体系

- **\`docs/\` 推荐骨架（按需创建，不建空壳）**：顶层 \`REQUIREMENTS.md\`、\`ARCHITECTURE.md\`、\`DECISIONS.md\`、\`TESTS.md\`（或 \`REVERSE-TESTS.md\`）、\`OPERATIONS.md\`；多篇子目录 \`adr/ADR-<N>-<slug>.md\`、\`poc/POC-<N>-<slug>.md\`、\`rfc/RFC-<N>-<slug>.md\`、\`incidents/INC-<N>-<slug>.md\`；参考文献目录 \`docs/references/\`（存放为开发检索而本地化的外部知识与规范快照，属参考输入且优先级低于本仓权威文档，默认不做 \`docs/en/\` 多语言镜像，严禁存放明文凭据或超大二进制文件，建议注明来源与日期）；多语言镜像预留 \`docs/en/\`（根入口用 \`*.en.md\`）。业务专题目录可自由扩展并在 \`PROJECT.md\` 登记，严禁与语言代码目录冲突。
- **\`staging/\` 与工具目录**：\`staging/\` 骨架与清理要求见 [staging/README.md](staging/README.md)（Issue 关闭并归档脱敏证据后删除对应 \`staging/issue-<N>/\`）；自有 CI 放 \`.github/workflows/\`（外部 Action 锁定 40 位 SHA、最小权限）；工具专属规则放 \`.claude/rules/\`、\`.agents/rules/\`。
- **统一编号体系（严格不补 0）**：采用 \`<PREFIX>-<N>\`（如 \`AC-1\`、\`ADR-10\`），单调递增、永久不复用，不与 GitHub 原生 \`#<N>\` 或里程碑 \`M<N>\` / \`M0.<x>\` 重复。推荐 12 类前缀：需求与规格（\`REQ\`、\`NFR\`、\`US\`）、设计与探索（\`ADR\`、\`POC\`、\`RFC\`）、验证与风险（\`AC\` 为 Issue 内局部编号，跨单写 \`#12/AC-1\`；\`TC\`、\`RT\`、\`RISK\`）、演练与运维（\`DRILL\`、\`INC\`）。消费仓业务前缀须在 \`PROJECT.md\` 登记且不与上述 12 类冲突。

## 6. Issue-Driven 端到端流程与不可突破红线

1. **规划与建单**：盘点里程碑 -> 按五类原生 Type（\`Task\`、\`Bug\`、\`Feature\`、\`Design\`、\`Spike\`）起草 Issue 并写明可验证的 \`AC-*\`（多 PR/模块拆原生 Sub-issue 并配 \`blocked_by\`）-> 派发独立 Sub-Agent 复核后发布（状态：\`Backlog\` -> \`Todo\` -> \`In progress\` -> \`In review\` -> \`Done\` / \`Not planned\` / \`Duplicate\`）。Comment 仅记录复核、进展、阻塞、脱敏证据、交接与关单说明。
2. **同步建分支与 Worktree**：执行 \`git fetch --prune origin\`，干净的 \`main\` 先 \`git pull --ff-only origin main\`（有未提交改动须先汇报确认，严禁擅自丢弃）；切短期分支 \`<type>/<issue号>-<slug>\`（\`<issue号>\` 不补 0，\`<slug>\` 为小写字母数字单连字符），并行开发统一放外层 \`../.worktrees/<repo短名>/<type>-<issue号>-<slug>\`（只读审查用 detached HEAD \`review-pr-<pr号>\`）。
3. **规范提交**：SHA-256、强制 SSH 签名与 Conventional Commits 英文类型配中文摘要（白名单合法 GitHub App 豁免英文提交）；严禁任何 AI 工具出现在作者、提交者、\`Co-authored-by\` 或自动署名中（合法 GitHub App \`[bot]\` 不受限制）；严禁在提交说明中写 \`Closes/Fixes/Resolves #N\`。
4. **开 PR、远端辅助审查监听与门禁审查**：PR 正文恰好包含一条独立主引用行（中间交付用 \`Refs #N\`，仅合并即完成全部验收时才用 \`Closes #N\`）；推送新提交后先以 1–2 分钟作为首次等待窗口（非阻塞定时轮询等待远端辅助审查如 ChatGPT 针对当前完整 \`headSha\` 的结果；超时未返回可继续推进，迟到的有效意见仍须按当前完整 \`headSha\` 核对），待前置规则检查完成（\`${BRAND.checkGovernance}\` 进入 \`awaiting-auto-review\` 阶段）且本仓自有 CI（若有）通过后，将远端辅助审查意见（若有）一并提供给**全新、独立、只读**的 \`review\` Sub-Agent 审查并经 \`scripts/submit-review.ts\`（Ed25519 私钥签名）提交 \`${BRAND.checkAutoReview}\` 明确二值结论。若远端辅助审查指出有效实质问题或本地审查返回 \`request_changes\`，无需等待人工介入，直接自主评估修正、重测并重审，直至收敛后再通知管理员确认。
5. **人工确认、受控合并与清理**：待 PR 挂上 \`${BRAND.labelAwaitingApproval}\` 后，由活跃组织管理员点击 \`${BRAND.checkGovernance}\` 检查页原生按钮或评论备用指令 \`${BRAND.commandPrefix} approve(-close) <12位短摘要>\` 确认 -> \`${BRAND.appSlugs.merger}\` 自动 Squash 合并并删分支 -> \`${BRAND.appSlugs.admin}\` 显式关单 -> 清理本地 Worktree 与 \`staging/issue-<N>/\`。

### 四条不可突破红线

1. 同一验收条件连续两轮失败后必须止损并换由独立 Sub-Agent 复现定位根因，严禁放宽检查掩盖失败。
2. 严禁读取、打印、回显或向任何仓库（含私有仓库）提交明文私钥、API Key、Token 或 Secret。
3. 严禁随意修改 \`AGENTS.md\` 及其他受管只读文件或局部受管区块，所有项目自定义只能在 \`PROJECT.md\` 与允许的扩展区完成。
4. 未经所有者在当前对话中针对具体仓库与 PR 编号给出一次性明确授权，严禁代发审批评论、点击批准按钮或执行合并，严禁使用 \`--admin\` 或 \`--auto\`。
`;
  return wrapManagedMarkdown('agents-entry', `本文件由 ${BRAND.orgName}/${BRAND.govRepo} 自动同步覆盖，禁止直接修改。`, body);
}

function claudeMarkdown(repo: string): string {
  const full = fullRepoName(repo);
  const body = `# Claude Code 入口

本仓为 ${full}。以下受管治理规则与项目说明共同约束本次会话，但不得高于系统与用户指令的优先级；禁止修改根目录受管文件与 \`${BRAND.managedDir}/\`，项目自定义请写入 \`PROJECT.md\`，Claude 专属规则请放 \`.claude/rules/\`。

@AGENTS.md
@PROJECT.md
@${BRAND.managedDir}/GOVERNANCE.md
@${BRAND.managedDir}/AGENTS-POLICY.md
`;
  return wrapManagedMarkdown('claude-entry', `本文件由 ${BRAND.orgName}/${BRAND.govRepo} 自动同步覆盖，禁止直接修改。`, body);
}

function geminiMarkdown(repo: string): string {
  const full = fullRepoName(repo);
  const body = `# Gemini CLI 与 Antigravity 入口

本仓为 ${full}。以下受管治理规则与项目说明共同约束本次会话，但不得高于系统与用户指令的优先级；禁止修改根目录受管文件与 \`${BRAND.managedDir}/\`，项目自定义请写入 \`PROJECT.md\`，工具专属规则请放 \`.agents/rules/\`。

@./AGENTS.md
@./PROJECT.md
@./${BRAND.managedDir}/GOVERNANCE.md
@./${BRAND.managedDir}/AGENTS-POLICY.md
`;
  return wrapManagedMarkdown('gemini-entry', `本文件由 ${BRAND.orgName}/${BRAND.govRepo} 自动同步覆盖，禁止直接修改。`, body);
}

function governanceGuideMarkdown(repo: string): string {
  const full = fullRepoName(repo);
  const body = `# 消费仓自包含治理指南（${full}）

本文件随受管基线同步到本仓，供开发者与 AI 在离线环境下完整掌握治理规则，无需跨仓查阅 \`${BRAND.orgName}/${BRAND.govRepo}\`。

## Issue、里程碑与编号规范

- 本仓使用组织继承的五类原生 Issue Type：\`Task\`、\`Bug\`、\`Feature\`、\`Design\`、\`Spike\`（请勿在本仓创建 \`.github/ISSUE_TEMPLATE/\` 或 \`.github/PULL_REQUEST_TEMPLATE.md\` 覆盖继承）。
- Issue 状态流转为 \`Backlog\` -> \`Todo\` -> \`In progress\` -> \`In review\` -> \`Done\`（取消标 \`Not planned\`，重复标 \`Duplicate\`）。
- 派生子类型请在 \`${EXT_ISSUE_TYPES_PATH}\` 中声明并指向上述五类原生类型之一，云端检查强制校验二者一致。
- 本仓仅有唯一治理主里程碑 \`${BRAND.m0Title}\`；后续治理同步使用点分补丁里程碑 \`M0.1\`、\`M0.2\`……并同步创建补丁 Issue，均须经人工确认后合入。
- 业务里程碑统一命名为 \`M<正整数> <简洁中文交付目标>\`。
- 派生标签请在 \`${EXT_LABELS_PATH}\` 中按 \`area:*\` 或 \`module:*\` 声明，禁止与原生类型、状态或治理保留前缀冲突。
- **统一编号体系（严格不补 0）**：采用 \`<PREFIX>-<N>\`（单调递增、永久不复用，不与 \`#<N>\` 和 \`M<N>\` 重复），推荐 12 类前缀：需求与规格（\`REQ\`、\`NFR\`、\`US\`）、设计与探索（\`ADR\`、\`POC\`、\`RFC\`）、验证与风险（\`AC\` 为 Issue 内局部编号，跨单写 \`#12/AC-1\`；\`TC\`、\`RT\`、\`RISK\`）、演练与运维（\`DRILL\`、\`INC\`）。

## 目录骨架、分支与 Worktree 规范

- **\`docs/\` 推荐骨架（按需创建，不建空壳）**：顶层 \`REQUIREMENTS.md\`、\`ARCHITECTURE.md\`、\`DECISIONS.md\`、\`TESTS.md\` / \`REVERSE-TESTS.md\`、\`OPERATIONS.md\`；多篇子目录 \`adr/ADR-<N>-<slug>.md\`、\`poc/POC-<N>-<slug>.md\`、\`rfc/RFC-<N>-<slug>.md\`、\`incidents/INC-<N>-<slug>.md\`；参考文献目录 \`docs/references/\`（本地化外部参考输入，优先级低于本仓权威文档，默认不做 \`docs/en/\` 镜像，严禁存放明文凭据或超大二进制文件，建议注明来源与日期）；多语言镜像预留 \`docs/en/\`（根入口使用 \`*.en.md\`）。业务专题目录可自由扩展并在 \`PROJECT.md\` 登记。
- **仓外本地知识文件禁令与延伸文档冲突校验**：严禁引用仓库目录之外的本地知识/业务/源码/个人文件（仅豁免 \`../.config/\`［仅签名脚本按相对路径读取，AI 严禁读取或拷入；默认路径随 \`#43\` 迁移生效］、\`../.worktrees/\`、系统临时目录 \`/tmp/\` 或 \`%TEMP%\` 这 3 类基础设施路径及受控调用治理仓 \`scripts/submit-review.ts\`），确需参考须建议用户脱敏后拷入 \`docs/references/\`；编写或修订 \`PROJECT.md\`、\`${BRAND.extDir}/\`、\`docs/\` 等延伸文档前须核对与 \`AGENTS.md\` 的一致性，发现冲突先修正再写入，确需改 \`AGENTS.md\` 须回 \`${BRAND.orgName}/${BRAND.govRepo}\` 建单修订并经 \`M0.x\` 补丁同步。
- **本地非入仓目录 \`staging/\`**：结构与清理要求见受管文件 \`staging/README.md\`（\`staging/issue-<N>/{notes,review,evidence,tmp}\` 与 \`staging/scratch/\`），严禁存放私钥或明文 Secret；使用 \`staging/issue-<N>/notes/checkpoint.md\` 绑定 Issue、角色、分支与授权范围滚动记录进度（仅实施 Sub-Agent 可续跑与更新；主会话仅调度汇报；独立只读审查 Worktree 严禁接续实施），关键节点与跨机切换前同步推送分支并在关联 Issue 留简短进展评论。
- **本地凭据目录**：工作区外层 \`../.config/\`（\`review/verifier.pkcs8.pem\` 等），不入任何 Git 仓库且排除云同步。
- **短期分支命名**：\`<type>/<issue号>-<slug>\`（\`<issue号>\` 不补 0，\`<slug>\` 为小写字母数字单连字符，如 \`feat/12-add-parser\`）；系统保留 \`main\`、\`chore/gov-sync-m0*\` 与 \`dependabot/*\`。
- **Git Worktree 命名**：严禁在仓内建 worktree，统一放 \`../.worktrees/<repo短名>/<type>-<issue号>-<slug>\`；独立只读审查使用 detached HEAD \`../.worktrees/<repo短名>/review-pr-<pr号>\`。

## PR 三阶段硬门禁

1. 前置审核与监听闭环：PR 推送后以 1–2 分钟作为首次等待窗口（非阻塞，超时可继续，迟到意见仍按当前完整 \`headSha\` 核对）等待远端辅助审查（ChatGPT Bot 仅作非阻塞辅助参考）出结果；\`${BRAND.checkGovernance}\` 完成前置规则检查（未提交审查前停留在 \`awaiting-auto-review\` 阶段）；仓库自有 CI（若有）须通过；\`${BRAND.checkAutoReview}\` 由本地独立只读审查通过 Ed25519 签名提交明确二值结论（\`通过\` / \`不通过\`）。若远端辅助审查发现有效实质问题或本地审查判定 \`不通过\`，无需等待人工，直接自主评估修正并重审（两轮不收敛止损）；仅 \`通过\` 放行至人工确认。
2. 前置审核完成后自动打标 \`${BRAND.labelAwaitingApproval}\`，\`${BRAND.checkGovernance}\` 检查页会提供原生操作按钮（\`批准并合并\` 或 \`批准暂不关单\`），网页端直接点击即可；命令行或手机端也支持在 PR 评论中填写中文审批意见并在末行附带 12 位短摘要备用指令（兼容完整 64 位）：
   - 中间 PR（\`Refs #N\`）：\`${BRAND.commandPrefix} approve <12位短摘要>\`
   - 最终交付 PR（\`Closes #N\`）：\`${BRAND.commandPrefix} approve-close <12位短摘要>\`
   - 撤销授权：\`${BRAND.commandPrefix} revoke\`（写入永久账本，删除评论无法恢复旧授权）
3. 活跃组织管理员确认且通过二次回读校验后，由 \`${BRAND.appSlugs.merger}\` 受控自动执行 Squash 合并并删除源分支，再由 \`${BRAND.appSlugs.admin}\` 显式关闭本仓 \`Closes #N\` 关联单与开放的 \`M0.x\` 补丁里程碑。
- 活跃组织管理员在本仓任意开放的普通 Issue 评论 \`${BRAND.commandPrefix} sync\`，可幂等核验并恢复仓库设置、标签与治理 Rulesets，并在受管基线更新时生成 \`M0.x\` 补丁 PR（同样须经人工确认后合入）。
`;
  return wrapManagedMarkdown('gov-guide', `本文件由 ${BRAND.orgName}/${BRAND.govRepo} 自动同步覆盖，禁止直接修改。`, body);
}

function agentsPolicyMarkdown(repo: string): string {
  const full = fullRepoName(repo);
  const body = `# 主会话调度与 Sub-Agent 协作规范（${full}）

## 表达、评估与防乱写纪律

- **先评估再处理、不迎合不吹捧**：陈述保持客观克制，不吹不捧、不盲目附和；收到用户要求时不得直接照搬，必须先评估其合理性、前提假设、风险、与现有规则/架构是否冲突以及是否存在更简单方案。发现缺陷或冲突须直接指出并给出依据与替代建议，经用户权衡拍板后再执行（安全与审批红线不可突破）。
- **自然准确的中文表达**：所有文档、Issue、PR、审查意见和汇报均使用自然、准确的中文完整句子（代码标识、命令与提交类型前缀除外）；不写电报体，不使用生造词或生搬硬套的黑话，能用一句话说清楚的内容不拆成两句。
- **客观据实与验证边界**：所有结论必须以实际读取的文件、接口返回或命令输出为准，严禁编造事实、代码行为或测试结果；汇报必须清晰区分已验证事实、未验证项、合理推测与失败阻塞项，未实际执行或未通过验证的任务一律标注未完成，严禁以目测或推断代替验证。
- **防乱写文件与落盘纪律（三分边界）**：（1）汇报、分析报告、调研总结与方案对比默认**仅输出在屏幕**，仅在用户**显式同意**后方可落盘至合规位置（\`docs/\` 或 \`staging/issue-<N>/notes/\`），且**落盘前必须先设计并确认规范的文件骨架**；（2）确需落盘的极短命临时文件写入**系统临时目录**（Linux/macOS 为 \`/tmp/\`，Windows 为 \`%TEMP%\`），写前先设计清晰命名骨架；（3）仅实施 Sub-Agent 维护的 \`staging/issue-<N>/notes/checkpoint.md\` 与审查提交所需的 \`staging/issue-<N>/review/pr-<M>.json\` 允许按规范直接写入，除此以外严禁未经显式同意擅自在仓内新建报告或草稿文件。
- **禁止引用仓外本地知识文件**：严禁引用仓库目录之外的本地参考资料、业务输入文档、外部源码或宿主机个人文件（仅豁免 \`../.config/\`［仅签名脚本按相对路径读取，AI 严禁读取或拷入；默认路径随 \`#43\` 迁移生效］、\`../.worktrees/\`、\`/tmp/\` 或 \`%TEMP%\` 这 3 类基础设施路径及受控调用治理仓 \`scripts/submit-review.ts\`）；确需参考须先建议用户脱敏并确认无风险后拷入 \`docs/references/\`。
- **延伸文档冲突前置校验**：编写或修订 \`PROJECT.md\`、\`${BRAND.extDir}/\`、\`docs/\` 等延伸文档前须主动核对是否与 \`AGENTS.md\` 冲突或不一致，发现冲突先修正再写入；确需修改 \`AGENTS.md\` 时严禁在本仓直接修改，须经评估后回 \`${BRAND.orgName}/${BRAND.govRepo}\` 建单修订并经 \`M0.x\` 补丁同步。

## 主会话允许动作与显式禁止清单

主会话严格收束为调度与汇报层，仅允许执行以下四项动作：

1. 读取本仓 \`AGENTS.md\`、\`PROJECT.md\`、\`${BRAND.managedDir}/\` 与 \`${EXT_AGENTS_PATH}\`（含受控只读环境自检及经用户明确确认的本机一次性 \`git config\` 初始化例外）；
2. 将具体任务拆解并派发给独立 Sub-Agent，且执行者与复核/审核者必须隔离；
3. 汇总各 Sub-Agent 的已验证事实、未验证项、合理推测与失败阻塞项并向用户汇报；
4. 在需要业务取舍、里程碑拍板、环境配置确认、落盘显式同意或 PR 人工确认时与用户交互。

显式禁止清单：
- 严禁主会话直接修改业务代码或文档；
- 严禁主会话直接开展大范围代码库或外部调研；
- 严禁主会话亲自执行代码审查或 Issue 复核；
- 中断恢复场景下，主会话仍仅限读取 \`checkpoint.md\` 调度与汇报，仅实施 Sub-Agent 可在原授权范围内续跑；全新独立只读审查 Worktree（\`review-pr-<N>\`）与 \`review\` Sub-Agent 严禁接续实施任务或写入文件。

默认任务域路由（可在 \`${EXT_AGENTS_PATH}\` 扩展覆盖，未定义项统一回退 \`${BRAND.defaultSubAgent}\`）：

| 任务域 | 涵盖内容 | 默认 Sub-Agent |
| --- | --- | --- |
| \`governance\` | Issue 起草与复核、里程碑规划、标签与依赖整理 | \`${BRAND.defaultSubAgent}\` |
| \`docs\` | 文档撰写、修订与链接校验 | \`${BRAND.defaultSubAgent}\` |
| \`code\` | 代码实现、配置修改、单元测试与自测 | \`${BRAND.defaultSubAgent}\` |
| \`review\` | 独立验收、代码审查与反向场景复核（PR 正式审查须派发全新、独立、只读的 Sub-Agent） | \`${BRAND.defaultSubAgent}\` |
| \`research\` | 代码库盘点、外部资料与技术选型调研 | \`${BRAND.defaultSubAgent}\` |

同一验收条件连续两轮修复失败后必须停止重复修改，换由独立人员或 Sub-Agent 复现并定位根因。
`;
  return wrapManagedMarkdown('agents-policy', `本文件由 ${BRAND.orgName}/${BRAND.govRepo} 自动同步覆盖，禁止直接修改。`, body);
}

function stagingReadmeMarkdown(repo: string): string {
  const full = fullRepoName(repo);
  const body = `# 本地过程产物目录（staging）

本文件是 ${full} 中 \`staging/\` 目录下**唯一入仓**的受管说明文件；除本文件外，\`staging/\` 下全部内容均被受管 \`.gitignore\` 与本地 \`pre-commit\` 钩子拦截，不得进入 Git 历史。

## 推荐本地目录骨架

\`\`\`text
staging/
├── README.md                    # 唯一入仓文件（受管）
├── issue-<N>/                   # 按关联 Issue 编号隔离（不补 0，如 issue-12/）
│   ├── notes/                   # 调研笔记、设计草稿、Sub-Agent 交接记录
│   │   └── checkpoint.md        # 滚动检查点（不入仓，每阶段/AC/阻塞立即原地更新）
│   ├── review/                  # 本地独立审查 JSON 与 diff 摘要（如 pr-15-review.json）
│   ├── evidence/                # 原始测试日志、截图、脱敏前验证输出
│   └── tmp/                     # 临时演练配置、一次性脚本
└── scratch/                     # 跨 Issue 或建单前的临时调研与草稿
\`\`\`

## 滚动检查点与中断接力（\`checkpoint.md\`）

- **写入时机**：不等会话结束，每完成一个子阶段、通过一条 \`AC-*\` 或遭遇失败止损时立即原地更新 \`staging/issue-<N>/notes/checkpoint.md\`。
- **必需内容**：绑定的 Issue 编号、角色（如 \`code\`/\`docs\`）、分支名、授权范围、Worktree 路径与最新提交 SHA；逐条 \`AC-*\` 状态（\`已完成 / 进行中 / 未开始 / 阻塞\`）及验证证据；已排除的失败尝试与未决假设；下一步最小可执行动作。
- **角色边界（防越权）**：仅**实施 Sub-Agent** 在核对范围与授权状态一致后可续跑、推送分支与更新检查点；**主会话**仅能读取检查点调度汇报；**全新独立只读审查 Worktree（\`review-pr-<N>\`）与 \`review\` Sub-Agent** 严禁因通用启动规则接续实施任务或修改文件。
- **同机恢复与核验**：实施会话启动发现对应 \`checkpoint.md\` 时，必须先结合 \`git status\`、\`git diff --stat\` 及远端 Issue/PR 状态交叉校准（以实际代码和实测结果为准）；工作区干净且下一步明确时简报后继续，存在半截脏改动时先经用户确认。
- **跨设备兜底**：\`staging/\` 仅留本机不入仓；关键阶段节点或切换设备前，同步推送短期分支并在 GitHub 关联 Issue 留一条简短进展评论。

## 生命周期与安全红线

- **严禁存放凭据**：不得在 \`staging/\` 中存放任何私钥、API Key、Token 或明文 Secret（本机凭据统一置于工作区外层 \`../.config/\` 且排除云同步）。
- **按单清理**：关联 Issue 关闭且脱敏验收证据归档到 GitHub Issue 评论后，应及时删除对应的 \`staging/issue-<N>/\` 目录。
- **权限边界**：本文件由 \`${BRAND.orgName}/${BRAND.govRepo}\` 统一同步维护，禁止在本仓直接修改。
`;
  return wrapManagedMarkdown('staging-readme', `本文件由 ${BRAND.orgName}/${BRAND.govRepo} 自动同步覆盖，禁止直接修改。`, body);
}

export function managedFiles(
  repo: string,
  extraHookFiles: Readonly<Record<string, string>> = {}
): Readonly<Record<string, string>> {
  fullRepoName(repo);
  const files: Record<string, string> = {
    'AGENTS.md': agentsMarkdown(repo),
    'CLAUDE.md': claudeMarkdown(repo),
    'GEMINI.md': geminiMarkdown(repo),
    [STAGING_README_PATH]: stagingReadmeMarkdown(repo),
    [`${BRAND.managedDir}/GOVERNANCE.md`]: governanceGuideMarkdown(repo),
    [`${BRAND.managedDir}/AGENTS-POLICY.md`]: agentsPolicyMarkdown(repo),
  };

  for (const [hookPath, content] of Object.entries(extraHookFiles)) {
    if (!hookPath.startsWith(`${BRAND.hooksPath}/`) || hookPath.includes('..')) {
      throw new TypeError(`非法受管钩子路径：${hookPath}`);
    }
    files[hookPath] = content;
  }

  const manifestFiles: Record<string, ManifestFileEntry> = {};
  for (const path of Object.keys(files).sort()) {
    manifestFiles[path] = Object.freeze({ mode: 'full' as const, sha256: sha256Hex(files[path]) });
  }
  // 局部受管文件仅记录 partial 模式，避免消费仓在受管区块外改动时触发误报。
  manifestFiles[MANAGED_SETTINGS_PATH] = Object.freeze({ mode: 'partial' as const });
  manifestFiles[MANAGED_GITIGNORE_PATH] = Object.freeze({ mode: 'partial' as const });
  manifestFiles[MANAGED_GITATTRIBUTES_PATH] = Object.freeze({ mode: 'partial' as const });

  const manifest: ManagedManifest = Object.freeze({
    version: BRAND.managedBaselineVersion,
    repository: fullRepoName(repo),
    files: Object.freeze(manifestFiles),
  });
  // MANIFEST.json 不包含自身摘要，避免自引用循环。
  files[MANIFEST_PATH] = `${JSON.stringify(manifest, null, 2)}\n`;
  return Object.freeze(files);
}

export function partialManagedFiles(): Readonly<Record<string, string>> {
  return Object.freeze({
    [MANAGED_SETTINGS_PATH]: `${JSON.stringify({ attribution: MANAGED_ATTRIBUTION }, null, 2)}\n`,
    [MANAGED_GITIGNORE_PATH]: `${MANAGED_GITIGNORE_BLOCK}\n`,
    [MANAGED_GITATTRIBUTES_PATH]: `${MANAGED_GITATTRIBUTES_BLOCK}\n`,
  });
}

export function seedFiles(repo: string): Readonly<Record<string, string>> {
  const full = fullRepoName(repo);
  return Object.freeze({
    'README.md': `# ${repo}\n`,
    'PROJECT.md': `# 项目指南（${full}）\n\n本文件归本仓自由维护，治理同步永不覆盖。请在此补充项目架构、技术栈、构建与测试命令、业务阶段规划及加严规则。\n\n组织级治理基线与启动自检见 [AGENTS.md](AGENTS.md)。\n`,
    [EXT_LABELS_PATH]: '{\n  "labels": []\n}\n',
    [EXT_ISSUE_TYPES_PATH]: '{\n  "subtypes": []\n}\n',
    [EXT_AGENTS_PATH]: '{\n  "routes": {}\n}\n',
    [`${BRAND.extDir}/hooks/README.md`]: `# 消费仓自定义本地钩子\n\n本目录存放本仓自定义 TypeScript 钩子脚本（例如 \`pre-commit.ts\`、\`commit-msg.ts\`、\`pre-push.ts\`），由受管钩子 \`${BRAND.hooksPath}/\` 自动发现并按序串联执行。\n`,
  });
}

export type MergeAction = 'create' | 'keep' | 'update' | 'conflict';
export type MergeResult =
  | Readonly<{ action: 'create' | 'update'; content: string }>
  | Readonly<{ action: 'keep'; content: string }>
  | Readonly<{ action: 'conflict'; reason: string }>;

function mergeManagedBlock(existing: string, block: string): MergeResult {
  const start = BRAND.managedBlockStart;
  const end = BRAND.managedBlockEnd;
  const startIdx = existing.indexOf(start);
  const endIdx = existing.indexOf(end);
  if (startIdx === -1 && endIdx === -1) {
    const sep = existing.length === 0 || existing.endsWith('\n') ? '' : '\n';
    const next = `${existing}${sep}${existing.length === 0 ? '' : '\n'}${block}\n`;
    return { action: 'update', content: next };
  }
  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
    return { action: 'conflict', reason: '受管区块标记不完整或顺序错误' };
  }
  const secondStart = existing.indexOf(start, startIdx + start.length);
  const secondEnd = existing.indexOf(end, endIdx + end.length);
  if (secondStart !== -1 || secondEnd !== -1) {
    return { action: 'conflict', reason: '存在重复的受管区块标记' };
  }
  const before = existing.slice(0, startIdx);
  const after = existing.slice(endIdx + end.length);
  const next = `${before}${block}${after}`;
  return next === existing ? { action: 'keep', content: existing } : { action: 'update', content: next };
}

function mergeClaudeSettings(existing: string): MergeResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(existing);
  } catch {
    return { action: 'conflict', reason: '.claude/settings.json 不是合法 JSON' };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { action: 'conflict', reason: '.claude/settings.json 根节点必须是对象' };
  }
  const obj = parsed as Record<string, unknown>;
  const currentAttr = obj.attribution;
  const attrMatches =
    currentAttr !== null &&
    typeof currentAttr === 'object' &&
    !Array.isArray(currentAttr) &&
    (currentAttr as Record<string, unknown>).commit === '' &&
    (currentAttr as Record<string, unknown>).pr === '' &&
    (currentAttr as Record<string, unknown>).sessionUrl === false;
  if (attrMatches) {
    return { action: 'keep', content: existing };
  }
  const merged = { ...obj, attribution: { ...MANAGED_ATTRIBUTION } };
  return { action: 'update', content: `${JSON.stringify(merged, null, 2)}\n` };
}

export function isManagedPath(path: string): boolean {
  return (
    path === 'AGENTS.md' ||
    path === 'CLAUDE.md' ||
    path === 'GEMINI.md' ||
    path === STAGING_README_PATH ||
    path.startsWith(`${BRAND.managedDir}/`)
  );
}

export function isPartialManagedPath(path: string): boolean {
  return path === MANAGED_SETTINGS_PATH || path === MANAGED_GITIGNORE_PATH || path === MANAGED_GITATTRIBUTES_PATH;
}

export function isSeedOnlyPath(path: string): boolean {
  return path === 'README.md' || path === 'PROJECT.md' || path.startsWith(`${BRAND.extDir}/`);
}

export function isForbiddenConsumerTemplatePath(path: string): boolean {
  let normalized = path.replaceAll('\\', '/');
  while (normalized.startsWith('./') || normalized.startsWith('/')) {
    normalized = normalized.startsWith('./') ? normalized.slice(2) : normalized.slice(1);
  }
  const lower = normalized.toLowerCase();
  return (
    lower === '.github/issue_template' ||
    lower.startsWith('.github/issue_template/') ||
    lower === '.github/issue_template.md' ||
    lower === 'issue_template.md' ||
    lower === 'issue_template' ||
    lower.startsWith('issue_template/') ||
    lower === 'docs/issue_template.md' ||
    lower === 'docs/issue_template' ||
    lower.startsWith('docs/issue_template/') ||
    lower === '.github/pull_request_template.md' ||
    lower === '.github/pull_request_template' ||
    lower.startsWith('.github/pull_request_template/') ||
    lower === 'pull_request_template.md' ||
    lower === 'pull_request_template' ||
    lower.startsWith('pull_request_template/') ||
    lower === 'docs/pull_request_template.md' ||
    lower === 'docs/pull_request_template' ||
    lower.startsWith('docs/pull_request_template/')
  );
}

export function mergeManagedFile(path: string, existing: string | null, desired: string, repo: string): MergeResult {
  fullRepoName(repo);
  if (isSeedOnlyPath(path)) {
    if (existing === null) return { action: 'create', content: desired };
    return { action: 'keep', content: existing };
  }

  if (existing === null) {
    return { action: 'create', content: desired };
  }

  if (path === MANAGED_SETTINGS_PATH) {
    return mergeClaudeSettings(existing);
  }
  if (path === MANAGED_GITIGNORE_PATH) {
    return mergeManagedBlock(existing, MANAGED_GITIGNORE_BLOCK);
  }
  if (path === MANAGED_GITATTRIBUTES_PATH) {
    return mergeManagedBlock(existing, MANAGED_GITATTRIBUTES_BLOCK);
  }

  if (existing === desired) {
    return { action: 'keep', content: existing };
  }

  if (path.endsWith('.md') && isManagedPath(path)) {
    const match = HEADER_RE.exec(existing);
    if (!match) {
      return { action: 'conflict', reason: `受管文件缺少合法自校验头：${path}` };
    }
    const [, existingId, existingVersion, existingChecksum, existingBody] = match;
    if (!KNOWN_VERSIONS.has(existingVersion)) {
      return { action: 'conflict', reason: `受管文件版本不受支持（${existingVersion}）：${path}` };
    }
    const desiredMatch = HEADER_RE.exec(desired);
    if (!desiredMatch || existingId !== desiredMatch[1]) {
      return { action: 'conflict', reason: `受管文件标识不匹配：${path}` };
    }
    const actualChecksum = sha256Hex(normalizeFullRepo(existingBody)).slice(0, 16);
    if (actualChecksum !== existingChecksum) {
      return { action: 'conflict', reason: `受管文件正文校验和不一致，可能已被直接篡改：${path}` };
    }
    return { action: 'update', content: desired };
  }

  if (path === MANIFEST_PATH) {
    try {
      const parsed = JSON.parse(existing) as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object' || typeof parsed.version !== 'string' || !KNOWN_VERSIONS.has(parsed.version)) {
        return { action: 'conflict', reason: 'MANIFEST.json 版本不受支持或结构无效' };
      }
      if (Object.hasOwn(parsed.files as object, MANIFEST_PATH)) {
        return { action: 'conflict', reason: 'MANIFEST.json 不能包含自身摘要' };
      }
      return { action: 'update', content: desired };
    } catch {
      return { action: 'conflict', reason: 'MANIFEST.json 不是合法 JSON' };
    }
  }

  if (path.startsWith(`${BRAND.hooksPath}/`)) {
    return { action: 'update', content: desired };
  }

  return { action: 'conflict', reason: `未知受管路径：${path}` };
}
