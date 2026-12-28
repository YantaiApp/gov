// 零依赖治理环境自检与本地钩子初始化脚本：默认严格只读，仅在显式传入 --init/--enable-hooks 时修改当前仓库本地 core.hooksPath；严禁读取或输出任何私钥内容。
import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';

type CheckItem = Readonly<{
  id: string;
  label: string;
  ok: boolean;
  detail: string;
  suggestion?: string;
}>;

type InitStatus =
  | 'enabled'
  | 'unchanged'
  | 'overwritten'
  | 'conflict'
  | 'incomplete-hooks'
  | 'not-repo'
  | 'no-hooks-dir'
  | 'error';

type InitResult = Readonly<{
  status: InitStatus;
  ok: boolean;
  scope: 'local' | 'worktree';
  expectedHooksPath: string | null;
  previousHooksPath: string | null;
  hooksPath: string | null;
  effectiveHooksPath: string | null;
  effectiveScope: string | null;
  message: string;
  suggestion?: string;
}>;

type HooksTarget = Readonly<{
  root: string | null;
  expectedHooks: string | null;
}>;

type HooksConfigState = Readonly<{
  localHooks: string;
  effectiveHooks: string;
  effectiveScope: string | null;
}>;

type HooksIntegrity = Readonly<{
  ok: boolean;
  missing: readonly string[];
  nonExecutable: readonly string[];
}>;

const HOOK_ENTRYPOINTS = ['pre-commit', 'commit-msg', 'pre-push'] as const;
const REQUIRED_HOOK_RUNNER = 'hook-runner.ts';

function execText(
  cmd: string,
  args: string[],
  cwd?: string,
  preserveStdoutWhitespace = false
): { status: number; stdout: string; stderr: string } {
  const res = spawnSync(cmd, args, {
    cwd: cwd ?? process.cwd(),
    encoding: 'utf8',
    windowsHide: true,
  });
  const stdout = (res.stdout ?? '').replace(/\r\n/g, '\n');
  return {
    status: res.status ?? 1,
    stdout: preserveStdoutWhitespace ? stdout : stdout.trim(),
    stderr: (res.stderr ?? '').replace(/\r\n/g, '\n').trim(),
  };
}

function compareSemver(major: number, minor: number, minMajor: number, minMinor: number): boolean {
  return major > minMajor || (major === minMajor && minor >= minMinor);
}

function normalizeHooksPath(value: string): string {
  return value.replaceAll('\\', '/');
}

function readHooksConfig(root: string): HooksConfigState {
  const localHooks = normalizeHooksPath(execText('git', ['config', '--local', '--get', 'core.hooksPath'], root).stdout);
  const scopedRes = execText('git', ['config', '--show-scope', '--get', 'core.hooksPath'], root, true);
  if (scopedRes.status === 0 && scopedRes.stdout.length > 0) {
    const scopedOutput = scopedRes.stdout.replace(/\n+$/, '');
    const tabIdx = scopedOutput.indexOf('\t');
    if (tabIdx > 0) {
      return {
        localHooks,
        effectiveScope: scopedOutput.slice(0, tabIdx).trim(),
        effectiveHooks: normalizeHooksPath(scopedOutput.slice(tabIdx + 1).trim()),
      };
    }
    return {
      localHooks,
      effectiveScope: null,
      effectiveHooks: normalizeHooksPath(scopedOutput),
    };
  }
  const effectiveHooks = normalizeHooksPath(execText('git', ['config', '--get', 'core.hooksPath'], root).stdout);
  return {
    localHooks,
    effectiveScope: null,
    effectiveHooks,
  };
}

function inspectManagedHooks(root: string, expectedHooks: string): HooksIntegrity {
  const hooksDir = join(root, expectedHooks);
  const missing: string[] = [];
  const nonExecutable: string[] = [];

  for (const name of [...HOOK_ENTRYPOINTS, REQUIRED_HOOK_RUNNER]) {
    const abs = join(hooksDir, name);
    if (!existsSync(abs)) {
      missing.push(`${expectedHooks}/${name}`);
      continue;
    }
    let isFile = false;
    try {
      isFile = statSync(abs).isFile();
    } catch {
      isFile = false;
    }
    if (!isFile) {
      missing.push(`${expectedHooks}/${name}`);
      continue;
    }
    if (process.platform !== 'win32' && (HOOK_ENTRYPOINTS as readonly string[]).includes(name)) {
      try {
        accessSync(abs, constants.X_OK);
      } catch {
        nonExecutable.push(`${expectedHooks}/${name}`);
      }
    }
  }

  return {
    ok: missing.length === 0 && nonExecutable.length === 0,
    missing,
    nonExecutable,
  };
}

function formatHooksIntegrityIssue(integrity: HooksIntegrity): { detail: string; suggestion: string } {
  const parts: string[] = [];
  const suggestions: string[] = [];
  if (integrity.missing.length > 0) {
    parts.push(`缺少文件：${integrity.missing.join('、')}`);
    suggestions.push('请确认仓库已完成受管基线同步（M0 或 M0.x）或恢复缺失的受管钩子文件');
  }
  if (integrity.nonExecutable.length > 0) {
    parts.push(`缺少可执行权限：${integrity.nonExecutable.join('、')}`);
    suggestions.push(`请检查文件权限（例如执行 chmod +x ${integrity.nonExecutable.join(' ')}，并确认仓库索引保留 100755 模式）`);
  }
  return {
    detail: parts.join('；'),
    suggestion: suggestions.join('；'),
  };
}

function detectHooksTarget(cwd: string): HooksTarget {
  const rootRes = execText('git', ['rev-parse', '--show-toplevel'], cwd);
  if (rootRes.status !== 0 || rootRes.stdout.length === 0) {
    return { root: null, expectedHooks: null };
  }
  const root = rootRes.stdout;
  const expectedHooks = existsSync(join(root, '.github', 'gov', 'hooks'))
    ? '.github/gov/hooks'
    : existsSync(join(root, 'packages', 'hooks', 'scripts'))
      ? 'packages/hooks/scripts'
      : null;
  return { root, expectedHooks };
}

function isHigherPriorityScope(scope: string | null): boolean {
  return scope === 'worktree' || scope === 'command';
}

function customHooksSuggestion(expectedHooks: string, currentHooks: string, scope: string | null): string {
  if (scope === 'worktree') {
    return `当前处于更高优先级的 worktree 级配置作用域（extensions.worktreeConfig=true），脚本不会静默修改 worktree 配置；请先检查 ${currentHooks}，确认后手动执行：git config --worktree core.hooksPath ${expectedHooks} 或取消该 worktree 覆盖：git config --worktree --unset core.hooksPath`;
  }
  if (scope === 'command') {
    return `当前命令通过 Git 临时参数覆盖了 core.hooksPath（${currentHooks}），请移除覆盖参数后再执行自检或启用。`;
  }
  if (scope === 'global' || scope === 'system') {
    return `脚本不会修改全局 Git 配置；确认后可执行：node ${expectedHooks}/doctor.ts --init（等效于 git config --local core.hooksPath ${expectedHooks}），仅在当前仓库本地覆盖启用受管钩子（原继承路径：${currentHooks}）`;
  }
  const migrateHint =
    expectedHooks === '.github/gov/hooks' ? '（如需保留可迁移至 .github/gov-ext/hooks/）' : '';
  return `为避免静默覆盖既有钩子，请先检查 ${currentHooks} 中的自定义脚本${migrateHint}；确认替换后再执行：node ${expectedHooks}/doctor.ts --init --force（或手动执行 git config --local core.hooksPath ${expectedHooks}）`;
}

function applyHooksInit(cwd: string, force: boolean): InitResult {
  const { root, expectedHooks } = detectHooksTarget(cwd);
  if (root === null) {
    return {
      status: 'not-repo',
      ok: false,
      scope: 'local',
      expectedHooksPath: null,
      previousHooksPath: null,
      hooksPath: null,
      effectiveHooksPath: null,
      effectiveScope: null,
      message: '当前目录不是 Git 仓库，未修改任何配置。',
      suggestion: '请切换到目标 Git 仓库目录后再执行 --init。',
    };
  }
  if (expectedHooks === null) {
    return {
      status: 'no-hooks-dir',
      ok: false,
      scope: 'local',
      expectedHooksPath: null,
      previousHooksPath: null,
      hooksPath: null,
      effectiveHooksPath: null,
      effectiveScope: null,
      message: '当前仓库未发现受管钩子目录（.github/gov/hooks 或 packages/hooks/scripts），未修改任何配置。',
      suggestion: '请确认该仓库已完成治理基线同步（M0 或 M0.x）后再执行启用。',
    };
  }

  const integrity = inspectManagedHooks(root, expectedHooks);
  const { localHooks, effectiveHooks, effectiveScope } = readHooksConfig(root);

  if (!integrity.ok) {
    const issue = formatHooksIntegrityIssue(integrity);
    return {
      status: 'incomplete-hooks',
      ok: false,
      scope: 'local',
      expectedHooksPath: expectedHooks,
      previousHooksPath: localHooks || null,
      hooksPath: localHooks || null,
      effectiveHooksPath: effectiveHooks || null,
      effectiveScope,
      message: `受管钩子文件不完整或不可执行，已拒绝启用：${issue.detail}`,
      suggestion: issue.suggestion,
    };
  }

  if (effectiveHooks !== expectedHooks && isHigherPriorityScope(effectiveScope)) {
    const scopeLabel = effectiveScope === 'worktree' ? 'worktree 级' : '命令行临时';
    return {
      status: 'conflict',
      ok: false,
      scope: effectiveScope === 'worktree' ? 'worktree' : 'local',
      expectedHooksPath: expectedHooks,
      previousHooksPath: localHooks || null,
      hooksPath: localHooks || null,
      effectiveHooksPath: effectiveHooks || null,
      effectiveScope,
      message: `检测到更高优先级的${scopeLabel} core.hooksPath 覆盖（${effectiveHooks}），仅修改 local 配置不会实际生效，已拒绝静默变更。`,
      suggestion: customHooksSuggestion(expectedHooks, effectiveHooks, effectiveScope),
    };
  }

  if (effectiveHooks === expectedHooks && (localHooks === expectedHooks || effectiveScope === 'worktree')) {
    const scopeDesc = effectiveScope === 'worktree' ? 'worktree 级配置生效' : '本地配置生效';
    return {
      status: 'unchanged',
      ok: true,
      scope: effectiveScope === 'worktree' ? 'worktree' : 'local',
      expectedHooksPath: expectedHooks,
      previousHooksPath: effectiveHooks,
      hooksPath: effectiveHooks,
      effectiveHooksPath: effectiveHooks,
      effectiveScope,
      message: `受管钩子已实际启用（幂等无变更，${scopeDesc}）：${expectedHooks}`,
    };
  }

  if (localHooks.length > 0 && localHooks !== expectedHooks && !force) {
    return {
      status: 'conflict',
      ok: false,
      scope: 'local',
      expectedHooksPath: expectedHooks,
      previousHooksPath: localHooks,
      hooksPath: localHooks,
      effectiveHooksPath: effectiveHooks || null,
      effectiveScope,
      message: `检测到当前仓库已配置自定义本地钩子路径（${localHooks}），已拒绝静默覆盖并保持原配置不变。`,
      suggestion: customHooksSuggestion(expectedHooks, localHooks, 'local'),
    };
  }

  const setRes = execText('git', ['config', '--local', 'core.hooksPath', expectedHooks], root);
  if (setRes.status !== 0) {
    return {
      status: 'error',
      ok: false,
      scope: 'local',
      expectedHooksPath: expectedHooks,
      previousHooksPath: localHooks || null,
      hooksPath: localHooks || null,
      effectiveHooksPath: effectiveHooks || null,
      effectiveScope,
      message: `写入本地 core.hooksPath 失败：${setRes.stderr || setRes.stdout || '未知错误'}`,
      suggestion: `请检查当前仓库 .git/config 写入权限，或手动执行 git config --local core.hooksPath ${expectedHooks}`,
    };
  }

  // 写入后重新读取实际生效路径，防止被更高优先级作用域（如 extensions.worktreeConfig）静默覆盖。
  const after = readHooksConfig(root);
  if (after.effectiveHooks !== expectedHooks) {
    return {
      status: 'conflict',
      ok: false,
      scope: 'local',
      expectedHooksPath: expectedHooks,
      previousHooksPath: localHooks || null,
      hooksPath: after.localHooks || null,
      effectiveHooksPath: after.effectiveHooks || null,
      effectiveScope: after.effectiveScope,
      message: `已写入本地 core.hooksPath=${expectedHooks}，但当前实际生效路径仍为 ${after.effectiveHooks || '未设置'}（作用域：${after.effectiveScope || '未知'}），受管钩子未生效。`,
      suggestion: customHooksSuggestion(expectedHooks, after.effectiveHooks || '未设置', after.effectiveScope),
    };
  }

  if (localHooks.length > 0 && localHooks !== expectedHooks) {
    return {
      status: 'overwritten',
      ok: true,
      scope: 'local',
      expectedHooksPath: expectedHooks,
      previousHooksPath: localHooks,
      hooksPath: expectedHooks,
      effectiveHooksPath: after.effectiveHooks,
      effectiveScope: after.effectiveScope,
      message: `已按显式 --force 仅更新当前仓库本地 core.hooksPath：${localHooks} -> ${expectedHooks}（未修改全局 Git 配置，已回读确认实际生效）。`,
    };
  }

  const inheritedNote =
    effectiveHooks.length > 0 && effectiveHooks !== expectedHooks
      ? `；原非本地继承路径（${effectiveHooks}）未被修改`
      : '';
  return {
    status: 'enabled',
    ok: true,
    scope: 'local',
    expectedHooksPath: expectedHooks,
    previousHooksPath: localHooks || null,
    hooksPath: expectedHooks,
    effectiveHooksPath: after.effectiveHooks,
    effectiveScope: after.effectiveScope,
    message: `已仅在当前仓库本地启用受管钩子路径：${expectedHooks}（未修改全局 Git 配置，已回读确认实际生效${inheritedNote}）。`,
  };
}

function runChecks(cwd: string): CheckItem[] {
  const items: CheckItem[] = [];

  // 1. Node.js >= 24.0.0
  const nodeMatch = /^v?(\d+)\.(\d+)/.exec(process.version);
  const nodeMajor = nodeMatch ? Number(nodeMatch[1]) : 0;
  const nodeOk = nodeMajor >= 24;
  items.push({
    id: 'node-version',
    label: 'Node.js 版本（要求 >= 24）',
    ok: nodeOk,
    detail: `当前为 ${process.version}`,
    suggestion: nodeOk ? undefined : '请安装 Node.js 24.x 或更高版本，以支持原生 TypeScript 执行',
  });

  // 2. Git >= 2.40
  const gitVer = execText('git', ['--version'], cwd);
  const gitMatch = /git version (\d+)\.(\d+)/.exec(gitVer.stdout);
  const gitOk = gitVer.status === 0 && gitMatch !== null && compareSemver(Number(gitMatch[1]), Number(gitMatch[2]), 2, 40);
  items.push({
    id: 'git-version',
    label: 'Git 版本（要求 >= 2.40）',
    ok: gitOk,
    detail: gitVer.status === 0 ? gitVer.stdout : '未检测到 git 命令',
    suggestion: gitOk ? undefined : '请安装 Git 2.40 及以上版本，以完整支持 SHA-256 仓库与 SSH 提交签名',
  });

  // 3. 当前仓库对象格式为 sha256
  const objFmt = execText('git', ['rev-parse', '--show-object-format'], cwd);
  const repoOk = objFmt.status === 0 && objFmt.stdout === 'sha256';
  items.push({
    id: 'repo-sha256',
    label: '当前仓库 SHA-256 对象格式',
    ok: repoOk,
    detail: gitVer.status !== 0 ? '未检测到可用 git 命令' : objFmt.status === 0 ? objFmt.stdout : '当前目录不是 Git 仓库',
    suggestion: repoOk ? undefined : '请切换到 YantaiApp 组织下的 SHA-256 仓库目录后再开始工作',
  });

  // 4. Git 提交身份与 SSH 签名配置（绝不读取私钥内容）
  const userName = execText('git', ['config', '--get', 'user.name'], cwd).stdout;
  const userEmail = execText('git', ['config', '--get', 'user.email'], cwd).stdout;
  const gpgFormat = execText('git', ['config', '--get', 'gpg.format'], cwd).stdout;
  const gpgSign = execText('git', ['config', '--bool', '--get', 'commit.gpgsign'], cwd).stdout;
  const signingKey = execText('git', ['config', '--get', 'user.signingkey'], cwd).stdout;

  const identityOk = userName.length > 0 && userEmail.length > 0;
  items.push({
    id: 'git-identity',
    label: 'Git 作者身份',
    ok: identityOk,
    detail: identityOk ? `${userName} <${userEmail}>` : 'user.name 或 user.email 未配置',
    suggestion: identityOk
      ? undefined
      : '请配置 git config --global user.name "<名称>" 与 git config --global user.email "<邮箱>"',
  });

  let signingKeyDetail = '未配置';
  let signingKeyOk = false;
  if (signingKey.length > 0) {
    if (signingKey.startsWith('ssh-')) {
      signingKeyOk = true;
      signingKeyDetail = '已配置内联 SSH 公钥';
    } else {
      const expanded = signingKey.startsWith('~/') && process.env.HOME ? join(process.env.HOME, signingKey.slice(2)) : signingKey;
      signingKeyOk = existsSync(expanded);
      signingKeyDetail = signingKeyOk ? '已配置公钥路径（文件存在）' : `配置的公钥路径不存在：${signingKey}`;
    }
  }
  const sshSignOk = gpgFormat === 'ssh' && gpgSign === 'true' && signingKeyOk;
  items.push({
    id: 'git-ssh-signing',
    label: 'Git SSH 提交签名',
    ok: sshSignOk,
    detail: `gpg.format=${gpgFormat || '未设置'}, commit.gpgsign=${gpgSign || '未设置'}, user.signingkey=${signingKeyDetail}`,
    suggestion: sshSignOk
      ? undefined
      : '请执行 git config --global gpg.format ssh、commit.gpgsign true 并设置已登记到 GitHub Signing Keys 的本机公钥',
  });

  if (process.platform === 'win32') {
    const sshProg = execText('git', ['config', '--get', 'gpg.ssh.program'], cwd).stdout;
    const winOk = sshProg.length > 0;
    items.push({
      id: 'windows-ssh-program',
      label: 'Windows SSH 签名程序（gpg.ssh.program）',
      ok: winOk,
      detail: winOk ? sshProg : '未显式配置',
      suggestion: winOk ? undefined : '建议显式配置 git config --global gpg.ssh.program 指向系统或 Git 自带 ssh-keygen.exe',
    });
  }

  // 5. 本地钩子 core.hooksPath 与受管钩子文件/可执行权限（若当前仓库含受管或治理仓钩子目录）
  const { root, expectedHooks } = detectHooksTarget(cwd);
  if (root !== null && expectedHooks !== null) {
    const { localHooks, effectiveHooks, effectiveScope } = readHooksConfig(root);
    const hooksConfigOk =
      effectiveHooks === expectedHooks && (localHooks === expectedHooks || effectiveScope === 'worktree');

    let detail: string;
    let suggestion: string | undefined;
    if (hooksConfigOk) {
      const scopeDesc = effectiveScope === 'worktree' ? 'worktree 级配置生效' : '当前仓库本地配置生效';
      detail = `${effectiveHooks}（${scopeDesc}）`;
    } else if (effectiveHooks !== expectedHooks && isHigherPriorityScope(effectiveScope)) {
      const scopeLabel = effectiveScope === 'worktree' ? 'worktree 级' : '命令行临时';
      detail = `本地配置为 ${localHooks || '未配置'}，但被更高优先级的${scopeLabel}配置（${effectiveHooks}）覆盖（预期：${expectedHooks}）`;
      suggestion = customHooksSuggestion(expectedHooks, effectiveHooks, effectiveScope);
    } else if (localHooks.length > 0 && localHooks !== expectedHooks) {
      detail = `检测到自定义非受管本地钩子路径：${localHooks}（预期：${expectedHooks}）`;
      suggestion = customHooksSuggestion(expectedHooks, localHooks, 'local');
    } else if (localHooks === expectedHooks && effectiveHooks !== expectedHooks) {
      detail = `本地已配置 ${localHooks}，但实际生效路径为 ${effectiveHooks || '未设置'}（作用域：${effectiveScope || '未知'}，预期：${expectedHooks}）`;
      suggestion = customHooksSuggestion(expectedHooks, effectiveHooks || '未设置', effectiveScope);
    } else if (effectiveHooks.length > 0 && effectiveHooks !== expectedHooks) {
      detail = `本地未配置，当前继承了非本地钩子路径：${effectiveHooks}（作用域：${effectiveScope || '未知'}，预期：${expectedHooks}）`;
      suggestion = customHooksSuggestion(expectedHooks, effectiveHooks, effectiveScope ?? 'global');
    } else if (effectiveHooks === expectedHooks) {
      detail = `本地未配置，当前仅通过非本地作用域（${effectiveScope || '未知'}）生效：${effectiveHooks}`;
      suggestion = `经确认后可执行：node ${expectedHooks}/doctor.ts --init（等效于 git config --local core.hooksPath ${expectedHooks}），仅更改当前仓库本地配置`;
    } else {
      detail = '未配置';
      suggestion = `经确认后可执行：node ${expectedHooks}/doctor.ts --init（等效于 git config --local core.hooksPath ${expectedHooks}），仅更改当前仓库本地配置`;
    }

    items.push({
      id: 'core-hooks-path',
      label: '本地治理钩子路径（core.hooksPath）',
      ok: hooksConfigOk,
      detail,
      suggestion,
    });

    const integrity = inspectManagedHooks(root, expectedHooks);
    const integrityIssue = integrity.ok ? null : formatHooksIntegrityIssue(integrity);
    items.push({
      id: 'managed-hooks-files',
      label: '受管钩子文件与可执行权限',
      ok: integrity.ok,
      detail: integrity.ok
        ? `${expectedHooks} 下 ${HOOK_ENTRYPOINTS.join('、')} 与 ${REQUIRED_HOOK_RUNNER} 齐全${process.platform === 'win32' ? '' : '且入口具备可执行权限'}`
        : integrityIssue!.detail,
      suggestion: integrityIssue?.suggestion,
    });
  }

  // 6. gh CLI 可用性与登录状态
  const ghVer = execText('gh', ['--version'], cwd);
  const ghAuth = ghVer.status === 0 ? execText('gh', ['auth', 'status'], cwd) : { status: 1, stdout: '', stderr: '' };
  const ghOk = ghVer.status === 0 && ghAuth.status === 0;
  items.push({
    id: 'gh-cli',
    label: 'GitHub CLI（gh）登录状态',
    ok: ghOk,
    detail: ghVer.status !== 0 ? '未检测到 gh 命令' : ghAuth.status === 0 ? '已登录 GitHub' : '未登录 GitHub',
    suggestion: ghOk ? undefined : ghVer.status !== 0 ? '请安装 GitHub CLI（gh）' : '请执行 gh auth login 完成登录',
  });

  return items;
}

function printHelp(): void {
  console.log(`用法：node doctor.ts [选项]

默认无参数时严格只读，仅检测本机工具、Git 配置与本地钩子状态。

选项：
  --init, --enable-hooks  经确认后仅在当前仓库本地启用受管 core.hooksPath（幂等，不修改全局 Git 配置）
  --force                 仅可与 --init/--enable-hooks 配合使用，显式覆盖已有的自定义本地 core.hooksPath
  --json                  以 JSON 格式输出结构化结果
  -h, --help              显示本帮助信息`);
}

const args = process.argv.slice(2);
const knownFlags = new Set(['--json', '--help', '-h', '--init', '--enable-hooks', '--force']);
const unknownFlags = args.filter((arg) => !knownFlags.has(arg));
const asJson = args.includes('--json');
const wantsHelp = args.includes('--help') || args.includes('-h');
const wantsInit = args.includes('--init') || args.includes('--enable-hooks');
const wantsForce = args.includes('--force');

if (wantsHelp) {
  printHelp();
  process.exit(0);
}

if (unknownFlags.length > 0) {
  const message = `不支持的参数：${unknownFlags.join(', ')}（请运行 --help 查看可用选项）`;
  if (asJson) {
    console.log(JSON.stringify({ ok: false, error: message }, null, 2));
  } else {
    console.error(message);
  }
  process.exit(2);
}

if (wantsForce && !wantsInit) {
  const message = '--force 仅可与 --init 或 --enable-hooks 配合使用，已拒绝执行。';
  if (asJson) {
    console.log(JSON.stringify({ ok: false, error: message }, null, 2));
  } else {
    console.error(message);
  }
  process.exit(2);
}

const initResult = wantsInit ? applyHooksInit(process.cwd(), wantsForce) : null;
const checks = runChecks(process.cwd());
const checksOk = checks.every((item) => item.ok);
const allOk = (initResult ? initResult.ok : true) && checksOk;

if (asJson) {
  const payload = initResult
    ? { ok: allOk, mode: 'init', init: initResult, checks }
    : { ok: allOk, checks };
  console.log(JSON.stringify(payload, null, 2));
} else {
  if (initResult) {
    const initMark = initResult.ok ? '[初始化]' : '[阻断]';
    console.log(`${initMark} ${initResult.message}`);
    if (!initResult.ok && initResult.suggestion) {
      console.log(`       建议：${initResult.suggestion}`);
    }
  }
  console.log(initResult ? 'YantaiApp 本地治理环境自检报告：' : 'YantaiApp 本地治理环境只读自检报告：');
  for (const item of checks) {
    const mark = item.ok ? '[通过]' : '[缺失]';
    console.log(`${mark} ${item.label}：${item.detail}`);
    if (!item.ok && item.suggestion) {
      console.log(`       建议：${item.suggestion}`);
    }
  }
  console.log(allOk ? '全部环境条件均已就绪。' : '存在缺失项或阻断项；请在确认后再执行上述建议命令。');
}

process.exit(allOk ? 0 : 1);
