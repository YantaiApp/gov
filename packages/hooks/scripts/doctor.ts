// 零依赖只读环境自检脚本：仅检查本机工具、Git 配置与钩子状态，严禁读取或输出任何私钥内容。
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

type CheckItem = Readonly<{
  id: string;
  label: string;
  ok: boolean;
  detail: string;
  suggestion?: string;
}>;

function execText(cmd: string, args: string[], cwd?: string): { status: number; stdout: string; stderr: string } {
  const res = spawnSync(cmd, args, {
    cwd: cwd ?? process.cwd(),
    encoding: 'utf8',
    windowsHide: true,
  });
  return {
    status: res.status ?? 1,
    stdout: (res.stdout ?? '').replace(/\r\n/g, '\n').trim(),
    stderr: (res.stderr ?? '').replace(/\r\n/g, '\n').trim(),
  };
}

function compareSemver(major: number, minor: number, minMajor: number, minMinor: number): boolean {
  return major > minMajor || (major === minMajor && minor >= minMinor);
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
  const rootRes = execText('git', ['rev-parse', '--show-toplevel'], cwd);
  const repoOk = objFmt.status === 0 && objFmt.stdout === 'sha256';
  items.push({
    id: 'repo-sha256',
    label: '当前仓库 SHA-256 对象格式',
    ok: repoOk,
    detail: objFmt.status === 0 ? objFmt.stdout : '当前目录不是 Git 仓库',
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

  // 5. 本地钩子 core.hooksPath（若当前仓库含受管或治理仓钩子目录）
  if (rootRes.status === 0) {
    const root = rootRes.stdout;
    const expectedHooks = existsSync(join(root, '.github', 'gov', 'hooks'))
      ? '.github/gov/hooks'
      : existsSync(join(root, 'packages', 'hooks', 'scripts'))
        ? 'packages/hooks/scripts'
        : null;
    if (expectedHooks !== null) {
      const currentHooks = execText('git', ['config', '--local', '--get', 'core.hooksPath'], root).stdout.replaceAll('\\', '/');
      const hooksOk = currentHooks === expectedHooks;
      items.push({
        id: 'core-hooks-path',
        label: '本地治理钩子路径（core.hooksPath）',
        ok: hooksOk,
        detail: currentHooks || '未配置',
        suggestion: hooksOk ? undefined : `经确认后可执行：git config --local core.hooksPath ${expectedHooks}`,
      });
    }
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

const asJson = process.argv.includes('--json');
const checks = runChecks(process.cwd());
const allOk = checks.every((item) => item.ok);

if (asJson) {
  console.log(JSON.stringify({ ok: allOk, checks }, null, 2));
} else {
  console.log('YantaiApp 本地治理环境只读自检报告：');
  for (const item of checks) {
    const mark = item.ok ? '[通过]' : '[缺失]';
    console.log(`${mark} ${item.label}：${item.detail}`);
    if (!item.ok && item.suggestion) {
      console.log(`       建议：${item.suggestion}`);
    }
  }
  console.log(allOk ? '全部环境条件均已就绪。' : '存在缺失项；请在确认后再执行上述建议命令。');
}

process.exit(allOk ? 0 : 1);
