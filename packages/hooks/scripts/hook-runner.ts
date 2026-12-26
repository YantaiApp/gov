// 完全自包含、零第三方依赖的跨平台本地治理钩子执行器（仅使用 Node.js 24 内置模块）。
// 复制至任意消费仓的 .github/gov/hooks/ 后可直接运行，无需 node_modules。
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';

const MANAGED_BLOCK_START = '# BEGIN yantai-gov managed';
const MANAGED_BLOCK_END = '# END yantai-gov managed';
const MANIFEST_PATH = '.github/gov/MANIFEST.json';
const EXT_HOOKS_DIR = '.github/gov-ext/hooks';
const BRANCH_RE = /^(?:feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)\/[1-9]\d*-[a-z0-9]+(?:-[a-z0-9]+)*$/;
const CONVENTIONAL_RE = /^(?:feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(?:\([^()\r\n]+\))?!?: \S/;
const HAN_RE = /\p{Script=Han}/u;
const CLOSE_CMD_RE = /(?:^|[\s(,;])(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+(?:[a-z0-9_.-]+\/[a-z0-9_.-]+)?#\d+\b/i;

const FORBIDDEN_AI_RE = /\b(?:claude|anthropic|copilot|codex|chatgpt|openai|gemini|cursor|windsurf|devin)\b|noreply@anthropic/i;
const TRAILER_RE = /^\s*(?:co-?authored[- ]by|author|committer|generated|signed-off-by|🤖)/i;
const GENERATED_WITH_RE = /^generated\s+(?:with|by|using)\s+/i;
const ZERO_OID_RE = /^0+$/;

const HOMOGLYPHS: Record<string, string> = {
  А: 'A', а: 'a', В: 'B', в: 'b', Е: 'E', е: 'e', К: 'K', к: 'k', М: 'M', м: 'm',
  Н: 'H', н: 'h', О: 'O', о: 'o', Р: 'P', р: 'p', С: 'C', с: 'c', Т: 'T', т: 't',
  Х: 'X', х: 'x', І: 'I', і: 'i', Ӏ: 'L', ӏ: 'l', Ԁ: 'D', ԁ: 'd', Һ: 'H', һ: 'h',
  Α: 'A', α: 'a', Β: 'B', β: 'b', Ε: 'E', ε: 'e', Η: 'H', η: 'h', Ι: 'I', ι: 'i',
  Κ: 'K', κ: 'k', Μ: 'M', μ: 'm', Ν: 'N', ν: 'n', Ο: 'O', ο: 'o', Ρ: 'P', ρ: 'p',
  Τ: 'T', τ: 't', Υ: 'Y', υ: 'u', Χ: 'X', χ: 'x', Ϲ: 'C', ϲ: 'c', ᴀ: 'a', ᴄ: 'c',
  ᴅ: 'd', ᴇ: 'e', ʜ: 'h', ɪ: 'i', ʟ: 'l', ɴ: 'n', ᴏ: 'o', ᴘ: 'p', ʀ: 'r', ᴛ: 't',
  ᴜ: 'u', ı: 'i',
};

function normalizeText(value: string): string {
  return value
    .normalize('NFKC')
    .normalize('NFD')
    .replace(/[\p{Cf}\p{Mn}\p{Me}\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u115F\u1160\u3164\uFFA0\u2800]/gu, '')
    .replace(/[\s\S]/gu, (ch) => HOMOGLYPHS[ch] ?? ch);
}

function runGit(args: string[], options: { cwd?: string; allowFail?: boolean } = {}): {
  status: number;
  stdout: string;
  stderr: string;
} {
  const res = spawnSync('git', args, {
    cwd: options.cwd ?? process.cwd(),
    encoding: 'utf8',
    windowsHide: true,
  });
  const status = res.status ?? 1;
  const stdout = (res.stdout ?? '').replace(/\r\n/g, '\n');
  const stderr = (res.stderr ?? '').replace(/\r\n/g, '\n');
  if (!options.allowFail && status !== 0) {
    throw new Error(`git ${args.join(' ')} 失败：${stderr.trim() || stdout.trim()}`);
  }
  return { status, stdout, stderr };
}

function repoRoot(): string {
  return runGit(['rev-parse', '--show-toplevel']).stdout.trim();
}

function fail(message: string): never {
  console.error(`[yantai-hook] ${message}`);
  process.exit(1);
}

function runExtHook(root: string, hookName: string, extraArgs: string[]): void {
  const extScript = join(root, EXT_HOOKS_DIR, `${hookName}.ts`);
  if (!existsSync(extScript)) return;
  const res = spawnSync(process.execPath, [extScript, ...extraArgs], {
    cwd: root,
    stdio: 'inherit',
    windowsHide: true,
  });
  if ((res.status ?? 1) !== 0) {
    fail(`消费仓扩展钩子 ${EXT_HOOKS_DIR}/${hookName}.ts 返回非零状态`);
  }
}

function isSecretPath(posixPath: string): boolean {
  const name = basename(posixPath);
  const lower = name.toLowerCase();
  if (lower === '.env' || (lower.startsWith('.env.') && lower !== '.env.example' && lower !== '.env.template')) {
    return true;
  }
  if (
    lower.endsWith('.pem') ||
    lower.endsWith('.key') ||
    lower.endsWith('.p12') ||
    lower.endsWith('.pfx') ||
    lower.endsWith('.secret')
  ) {
    return true;
  }
  if (/^id_(?:rsa|dsa|ecdsa|ed25519)$/.test(lower)) {
    return true;
  }
  return false;
}

function isOrgDefaultsRepo(root: string): boolean {
  const remoteUrl = runGit(['config', '--get', 'remote.origin.url'], { cwd: root, allowFail: true }).stdout.trim();
  return /^(?:https:\/\/|ssh:\/\/git@|git@)github\.com[:/]YantaiApp\/\.github(?:\.git)?\/?$/i.test(remoteUrl);
}

function isForbiddenTemplatePath(posixPath: string): boolean {
  let normalized = posixPath.replaceAll('\\', '/');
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

function extractManagedBlock(text: string): string | null {
  const startIdx = text.indexOf(MANAGED_BLOCK_START);
  const endIdx = text.indexOf(MANAGED_BLOCK_END);
  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) return null;
  if (text.indexOf(MANAGED_BLOCK_START, startIdx + MANAGED_BLOCK_START.length) !== -1) return null;
  if (text.indexOf(MANAGED_BLOCK_END, endIdx + MANAGED_BLOCK_END.length) !== -1) return null;
  return text.slice(startIdx, endIdx + MANAGED_BLOCK_END.length);
}

function readStagedFile(root: string, posixPath: string): string | null {
  const res = runGit(['show', `:${posixPath}`], { cwd: root, allowFail: true });
  return res.status === 0 ? res.stdout : null;
}

function readHeadFile(root: string, posixPath: string): string | null {
  const res = runGit(['show', `HEAD:${posixPath}`], { cwd: root, allowFail: true });
  return res.status === 0 ? res.stdout : null;
}

function isGovSyncBypass(branch: string): boolean {
  return process.env.YANTAI_GOV_SYNC === '1' || branch.startsWith('chore/gov-sync-');
}

function handlePreCommit(extraArgs: string[]): void {
  const root = repoRoot();

  // 1. 校验对象格式与强制提交签名配置。
  const objFmt = runGit(['rev-parse', '--show-object-format'], { cwd: root }).stdout.trim();
  if (objFmt !== 'sha256') {
    fail(`当前仓库对象格式为 ${objFmt}，规范要求使用 sha256`);
  }
  const gpgSign = runGit(['config', '--bool', '--get', 'commit.gpgsign'], { cwd: root, allowFail: true }).stdout.trim();
  if (gpgSign !== 'true') {
    fail('未开启 commit.gpgsign=true，请先配置 SSH 提交签名（可运行 doctor.ts 检查）');
  }

  // 2. 禁止在 main 分支直接提交（空仓首次根提交除外）。
  const hasHead = runGit(['rev-parse', '--verify', 'HEAD'], { cwd: root, allowFail: true }).status === 0;
  const branch = runGit(['symbolic-ref', '--short', 'HEAD'], { cwd: root, allowFail: true }).stdout.trim();
  if (branch === 'main' && hasHead) {
    fail('禁止在 main 分支直接提交，请先拉取最新代码并切换到短期分支（例如 feat/<issue号>-<简述>）');
  }

  // 3. 检查暂存区文件（使用 -z 无歧义 NUL 分隔，避免含空格、制表符或非 ASCII 路径被 Git 引号转义）。
  const diffRes = runGit(['diff', '--cached', '--name-status', '--no-renames', '-z'], { cwd: root });
  const tokens = diffRes.stdout.split('\0').filter((t) => t.length > 0);
  const stagedEntries: Array<{ status: string; path: string }> = [];
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    stagedEntries.push({
      status: tokens[i],
      path: tokens[i + 1].replaceAll('\\', '/'),
    });
  }

  const orgDefaultsRepo = isOrgDefaultsRepo(root);
  for (const entry of stagedEntries) {
    if (entry.status === 'D') continue;
    if (entry.path.startsWith('staging/') && entry.path !== 'staging/README.md') {
      fail(`禁止提交 staging/ 下的临时文件：${entry.path}`);
    }
    if (entry.path === '.config' || entry.path.startsWith('.config/') || entry.path.includes('/.config/')) {
      fail(`禁止提交本地凭据目录 .config/ 下的文件：${entry.path}`);
    }
    if (isSecretPath(entry.path)) {
      fail(`检测到疑似私钥或敏感凭据文件，已阻断提交：${entry.path}`);
    }
    if (!orgDefaultsRepo && isForbiddenTemplatePath(entry.path)) {
      fail(`非 YantaiApp/.github 仓库禁止新增、修改或重命名至组织继承模板路径：${entry.path}`);
    }
  }

  // 4. 若存在 .github/gov/MANIFEST.json，则保护受管只读文件与局部受管区块。
  const manifestRaw = readHeadFile(root, MANIFEST_PATH) ?? (existsSync(join(root, MANIFEST_PATH)) ? readFileSync(join(root, MANIFEST_PATH), 'utf8') : null);
  if (manifestRaw !== null && !isGovSyncBypass(branch)) {
    let manifest: { files?: Record<string, { mode?: string }> };
    try {
      manifest = JSON.parse(manifestRaw) as { files?: Record<string, { mode?: string }> };
    } catch {
      fail(`${MANIFEST_PATH} 不是合法 JSON，已阻断提交`);
    }
    const entries = manifest.files ?? {};
    for (const entry of stagedEntries) {
      if (entry.path === MANIFEST_PATH) {
        fail(`禁止直接修改受管清单 ${MANIFEST_PATH}，治理变更须由 yantai-writer[bot] 同步`);
      }
      const meta = Object.hasOwn(entries, entry.path) ? entries[entry.path] : undefined;
      if (!meta) continue;
      if (meta.mode === 'full') {
        fail(`禁止直接修改受管只读文件 ${entry.path}，如需调整请提交至 YantaiApp/gov`);
      }
      if (meta.mode === 'partial') {
        if (entry.status === 'D') {
          fail(`禁止删除局部受管文件 ${entry.path}`);
        }
        const stagedContent = readStagedFile(root, entry.path) ?? '';
        if (entry.path === '.claude/settings.json') {
          let parsed: unknown;
          try {
            parsed = JSON.parse(stagedContent);
          } catch {
            fail('.claude/settings.json 不是合法 JSON');
          }
          const attr =
            parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
              ? (parsed as Record<string, unknown>).attribution
              : undefined;
          const okAttr =
            attr !== null &&
            typeof attr === 'object' &&
            !Array.isArray(attr) &&
            (attr as Record<string, unknown>).commit === '' &&
            (attr as Record<string, unknown>).pr === '' &&
            (attr as Record<string, unknown>).sessionUrl === false;
          if (!okAttr) {
            fail('禁止修改 .claude/settings.json 中的 attribution 受管字段（其他字段可自由维护）');
          }
        } else if (entry.path === '.gitignore' || entry.path === '.gitattributes') {
          const headContent = readHeadFile(root, entry.path);
          const stagedBlock = extractManagedBlock(stagedContent);
          if (stagedBlock === null) {
            fail(`${entry.path} 缺少完整的受管区块标记（${MANAGED_BLOCK_START} / ${MANAGED_BLOCK_END}）`);
          }
          if (headContent !== null) {
            const headBlock = extractManagedBlock(headContent);
            if (headBlock !== null && stagedBlock !== headBlock) {
              fail(`禁止修改 ${entry.path} 中的受管区块（区块外内容可自由维护）`);
            }
          }
        }
      }
    }
  }

  runExtHook(root, 'pre-commit', extraArgs);
}

function handleCommitMsg(extraArgs: string[]): void {
  const msgFile = extraArgs[0];
  if (!msgFile || !existsSync(msgFile)) {
    fail('缺少提交说明文件路径参数');
  }
  const root = repoRoot();
  const raw = readFileSync(msgFile, 'utf8').replace(/\r\n/g, '\n');
  const lines = raw.split('\n').filter((line) => !line.startsWith('#'));
  const nonEmptyFirst = lines.find((line) => line.trim().length > 0) ?? '';

  if (/^(?:Merge |Revert "|fixup! |squash! )/.test(nonEmptyFirst)) {
    runExtHook(root, 'commit-msg', extraArgs);
    return;
  }

  if (!CONVENTIONAL_RE.test(nonEmptyFirst)) {
    fail('提交首行须遵循 Conventional Commits 格式（例如 feat(core): 新增规则校验）');
  }
  const subject = nonEmptyFirst.replace(/^[^:]+:\s*/, '');
  if (!HAN_RE.test(subject)) {
    fail('提交摘要须使用中文描述（白名单合法 GitHub App 不受本地人类钩子限制）');
  }

  for (const line of lines) {
    const normalized = normalizeText(line);
    if (CLOSE_CMD_RE.test(normalized)) {
      fail('禁止在提交说明中写入 Closes/Fixes/Resolves #N，关闭指令只能写在最终 PR 正文主引用行');
    }
    const isTrailerOrGenerated = TRAILER_RE.test(normalized) || GENERATED_WITH_RE.test(normalized.trimStart());
    if (isTrailerOrGenerated && FORBIDDEN_AI_RE.test(normalized)) {
      fail('禁止在提交说明或署名尾注中包含任何 AI 工具标识（合法 GitHub App [bot] 不受限制）');
    }
  }

  runExtHook(root, 'commit-msg', extraArgs);
}

function readStdin(): string {
  try {
    return readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function isAncestor(root: string, ancestor: string, descendant: string): boolean {
  return runGit(['merge-base', '--is-ancestor', ancestor, descendant], { cwd: root, allowFail: true }).status === 0;
}

function handlePrePush(extraArgs: string[]): void {
  const root = repoRoot();
  const remoteName = extraArgs[0] || 'origin';
  const stdin = readStdin().replace(/\r\n/g, '\n').trim();
  const updates = stdin
    ? stdin.split('\n').map((line) => {
        const [localRef, localSha, remoteRef, remoteSha] = line.trim().split(/\s+/);
        return { localRef, localSha, remoteRef, remoteSha };
      })
    : [];

  for (const u of updates) {
    if (u.remoteRef === 'refs/heads/main') {
      fail('禁止向 main 分支推送、强推或删除；所有正式变更必须通过 PR Squash 合并');
    }
    if (ZERO_OID_RE.test(u.localSha)) {
      continue;
    }
    const branchName = u.localRef.startsWith('refs/heads/') ? u.localRef.slice('refs/heads/'.length) : '';
    if (branchName && !BRANCH_RE.test(branchName) && !branchName.startsWith('chore/gov-sync-')) {
      fail(`分支名 ${branchName} 不符合短期分支规范（应形如 feat/<issue号>-<简述>）`);
    }
  }

  if (process.env.YANTAI_SKIP_REMOTE_SYNC_CHECK !== '1' && updates.length > 0) {
    const pushUpdates = updates.filter((u) => !ZERO_OID_RE.test(u.localSha));
    if (pushUpdates.length > 0) {
      const targetRefs = ['refs/heads/main', ...new Set(pushUpdates.map((u) => u.remoteRef))];
      const ls = runGit(['ls-remote', remoteName, ...targetRefs], { cwd: root, allowFail: true });
      if (ls.status !== 0) {
        fail(`无法连接远端 ${remoteName} 核对最新提交状态，请检查网络或先执行 git fetch --prune ${remoteName}`);
      }
      const remoteTips = new Map<string, string>();
      for (const line of ls.stdout.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const [sha, ref] = trimmed.split(/\s+/);
        if (sha && ref) remoteTips.set(ref, sha);
      }

      const remoteMain = remoteTips.get('refs/heads/main');
      for (const u of pushUpdates) {
        if (remoteMain && !isAncestor(root, remoteMain, u.localSha)) {
          fail(`检测到远端 ${remoteName}/main 已前进，当前提交尚未包含最新主线；请先执行 git fetch --prune ${remoteName} 并同步后再推送`);
        }
        const remoteTip = remoteTips.get(u.remoteRef);
        if (remoteTip && !isAncestor(root, remoteTip, u.localSha)) {
          fail(`检测到远端同名分支 ${u.remoteRef} 已有新提交；请先拉取同步后再推送`);
        }
      }
    }
  }

  runExtHook(root, 'pre-push', extraArgs);
}

const [hookName, ...restArgs] = process.argv.slice(2);
switch (hookName) {
  case 'pre-commit':
    handlePreCommit(restArgs);
    break;
  case 'commit-msg':
    handleCommitMsg(restArgs);
    break;
  case 'pre-push':
    handlePrePush(restArgs);
    break;
  default:
    fail(`未知钩子名称：${String(hookName)}`);
}
