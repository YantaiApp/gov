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

export const MANIFEST_PATH = `${BRAND.managedDir}/MANIFEST.json`;
export const MANAGED_SETTINGS_PATH = '.claude/settings.json';
export const MANAGED_GITIGNORE_PATH = '.gitignore';
export const MANAGED_GITATTRIBUTES_PATH = '.gitattributes';

export const MANAGED_GITIGNORE_BLOCK = `${BRAND.managedBlockStart}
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
  const body = `# 仓库治理基线与 AI 协作入口

## 核心开发理念与启动自检（进入仓库自动执行）

无论使用 Codex、Claude Code、Gemini CLI 还是 Antigravity，只要进入 ${full} 即自动遵循以下理念并执行启动自检，无需用户每次重复提醒：

- **开发理念**：全流程由 Issue 驱动，推进前先规划里程碑并完成独立复核；主会话仅负责调度与汇报，实质性工作派发 Sub-Agent 隔离执行与审核；全程以事实为依据、使用自然简明的中文，遵循 Andrej Karpathy 五条工程原则；正式合并须先通过远端前置自动化与本地独立审查，再经人工确认后受控自动 Squash 合并。
- **启动自检**：先读取本文件、[PROJECT.md](PROJECT.md)、[.github/gov/GOVERNANCE.md](.github/gov/GOVERNANCE.md)、[.github/gov/AGENTS-POLICY.md](.github/gov/AGENTS-POLICY.md) 与 [${EXT_AGENTS_PATH}](${EXT_AGENTS_PATH})，并执行 \`git fetch --prune origin\` 检查分支与工作区状态；自动只读检测本机环境（Git 版本不低于 2.40 且仓库为 SHA-256、Git 身份与 SSH 提交签名、Node.js 不低于 24.0.0、\`core.hooksPath\` 是否指向 \`${BRAND.hooksPath}\`、\`gh\` 登录状态；若存在 \`.github/gov/hooks/doctor.ts\` 则直接运行），发现缺项时先列出建议步骤，**经用户明确确认后再代为配置**（严禁读取或输出任何私钥内容）。

> **文件权限边界**
> - 本文件（\`AGENTS.md\`）、\`CLAUDE.md\`、\`GEMINI.md\`、\`${BRAND.managedDir}/\` 下全部文件，以及 \`.claude/settings.json\` 中的 \`attribution\` 字段、\`.gitignore\` 与 \`.gitattributes\` 中的受管区块属于治理受管内容，禁止任何 AI 工具或本仓直接修改、追加或覆盖；如需调整请提交至 \`${BRAND.orgName}/${BRAND.govRepo}\`。
> - 本仓自定义说明、命令和加严规则请写入 [PROJECT.md](PROJECT.md)，扩展配置放入 \`${BRAND.extDir}/\`（治理同步永不覆盖）。

## 写作与诚实纪律

- 所有文档、Issue、PR、审查意见和汇报均使用自然、准确的中文完整句子，不写电报体，不自造词语，也不从其他行业搬用偏门词汇；能用一句话说清楚的内容不拆成两句。
- 说话不吹不捧，结论必须以实际读取的文件或运行输出为依据，严禁编造事实、代码行为或测试结果。
- 汇报必须区分已验证事实和未验证项，严禁假装已经完成尚未执行或尚未通过的任务。

## 工程实践原则（参考 Andrej Karpathy）

1. **先澄清再动手**：开工前把前提假设、边界和取舍说清楚；需求有歧义或多种理解时先确认，不靠猜测直接修改。
2. **简单优先**：只写解决当前问题所需的最少代码和配置，不凭空增加当下用不到的抽象层、扩展点或多余防御逻辑。
3. **只改该改的地方**：每一处改动都必须对应当前 Issue 目标，不顺手修改、重排或重构范围外的代码与注释；只清理本次改动产生的无用内容。
4. **用可验证目标推进**：把任务转化为具体、可执行的验收条件，修改后通过实际运行验证，不凭目测宣称完成。
5. **保持上下文精简**：只读取当前步骤真正需要的文件和信息，避免无关材料稀释核心约束。

## 多设备同步与仓库纪律

- 工作区干净且处于 \`main\` 时先执行 \`git pull --ff-only origin main\` 再切短期分支；已有特性分支落后时先同步；存在未提交改动时先向人汇报确认，禁止擅自丢弃。
- 仓库使用 SHA-256、\`main\`、强制 SSH 签名与仅 Squash 合并；提交信息采用 Conventional Commits 英文类型前缀配中文摘要（白名单合法 GitHub App 豁免英文提交）。
- 禁止任何 AI 工具出现在提交作者、提交者、\`Co-authored-by\` 或自动署名中；合法 GitHub App \`[bot]\` 身份不受限制。
- 严禁向任何仓库（含私有仓库）提交明文私钥、令牌或凭据；临时材料放入 \`staging/\` 对应 Issue 目录，除 \`staging/README.md\` 外不进入 Git。

## Issue 驱动、里程碑与协作分工

- 正式提交须关联已复核的合规 Issue（正文恰好一条主引用行，仅合并即完成全部验收时才用 \`Closes #编号\`，其余情况用 \`Refs #编号\`）；提交说明与 PR 正文其他位置禁止写关闭指令。
- 一个 Issue 对应一个可独立验收的最小交付目标，新 Issue 发出前必须完成独立复核；Sub-issue 仅用于多 PR 或多模块独立验收场景（建议最多两层、2 至 7 个并配原生 \`blocked_by\`）；Comment 仅记录复核、进展、阻塞、脱敏证据、交接与关单说明。
- 推进阶段任务前，先盘点现有里程碑与新里程碑需求，完成进度规划并经复核后再建单开工。
- **主会话仅负责调度与汇报**，具体治理、文档、代码、审核与调研任务一律派发 Sub-Agent 执行，且执行者与复核/审核者必须隔离；\`${EXT_AGENTS_PATH}\` 未定义的任务域回退为 \`${BRAND.defaultSubAgent}\`。
- 同一验收条件连续两轮失败后停止重复修改并由独立 Sub-Agent 复现定位根因；未经所有者逐单明确授权，严禁代发审批评论或执行合并，严禁使用 \`--admin\` 或 \`--auto\`。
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

## Issue 与里程碑规范

- 本仓使用组织继承的五类原生 Issue Type：\`Task\`、\`Bug\`、\`Feature\`、\`Design\`、\`Spike\`（请勿在本仓创建 \`.github/ISSUE_TEMPLATE/\` 覆盖继承）。
- 派生子类型请在 \`${EXT_ISSUE_TYPES_PATH}\` 中声明并指向上述五类原生类型之一，云端检查强制校验二者一致。
- 本仓仅有唯一治理主里程碑 \`${BRAND.m0Title}\`；后续治理同步使用点分补丁里程碑 \`M0.1\`、\`M0.2\`……并同步创建补丁 Issue，均须经人工确认后合入。
- 业务里程碑统一命名为 \`M<正整数> <简洁中文交付目标>\`。
- 派生标签请在 \`${EXT_LABELS_PATH}\` 中按 \`area:*\` 或 \`module:*\` 声明，禁止与原生类型、状态或治理保留前缀冲突。

## PR 三阶段硬门禁

1. 前置审核必须全部完成：\`${BRAND.checkGovernance}\` 对客观规则硬阻断；仓库自有 CI（若有）须通过；\`${BRAND.checkAutoReview}\` 由本地独立只读审查通过 Ed25519 签名提交明确二值结论（\`通过\` / \`不通过\`），仅通过放行至人工确认，不通过硬阻断（ChatGPT Bot 仅作非阻塞辅助参考）。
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

主会话严格收束为调度与汇报层，仅允许执行以下四项动作：

1. 读取本仓 \`AGENTS.md\`、\`PROJECT.md\`、\`${BRAND.managedDir}/\` 与 \`${EXT_AGENTS_PATH}\`；
2. 将具体任务拆解并派发给独立 Sub-Agent，且执行者与复核/审核者必须隔离；
3. 汇总各 Sub-Agent 的已验证事实、未验证项与风险并向用户汇报；
4. 在需要业务取舍、里程碑拍板、环境配置确认或 PR 人工确认时与用户交互。

默认任务域路由（可在 \`${EXT_AGENTS_PATH}\` 扩展覆盖，未定义项统一回退 \`${BRAND.defaultSubAgent}\`）：

| 任务域 | 涵盖内容 | 默认 Sub-Agent |
| --- | --- | --- |
| \`governance\` | Issue 起草与复核、里程碑规划、标签与依赖整理 | \`${BRAND.defaultSubAgent}\` |
| \`docs\` | 文档撰写、修订与链接校验 | \`${BRAND.defaultSubAgent}\` |
| \`code\` | 代码实现、配置修改、单元测试与自测 | \`${BRAND.defaultSubAgent}\` |
| \`review\` | 独立验收、代码审查与反向场景复核 | \`${BRAND.defaultSubAgent}\` |
| \`research\` | 代码库盘点、外部资料与技术选型调研 | \`${BRAND.defaultSubAgent}\` |

同一验收条件连续两轮修复失败后必须停止重复修改，换由独立人员或 Sub-Agent 复现并定位根因。
`;
  return wrapManagedMarkdown('agents-policy', `本文件由 ${BRAND.orgName}/${BRAND.govRepo} 自动同步覆盖，禁止直接修改。`, body);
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
    path.startsWith(`${BRAND.managedDir}/`)
  );
}

export function isPartialManagedPath(path: string): boolean {
  return path === MANAGED_SETTINGS_PATH || path === MANAGED_GITIGNORE_PATH || path === MANAGED_GITATTRIBUTES_PATH;
}

export function isSeedOnlyPath(path: string): boolean {
  return path === 'README.md' || path === 'PROJECT.md' || path.startsWith(`${BRAND.extDir}/`);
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
