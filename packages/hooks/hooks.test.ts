import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { BRAND, MANAGED_GITIGNORE_BLOCK, managedFiles, partialManagedFiles, seedFiles } from '../core/index.ts';
import { loadHookFiles } from './index.ts';

function run(cmd: string, args: string[], cwd: string, env?: Record<string, string>) {
  return spawnSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...env },
    windowsHide: true,
  });
}

function writeFiles(root: string, map: Readonly<Record<string, string>>): void {
  for (const [relPath, content] of Object.entries(map)) {
    const abs = join(root, relPath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
    if (
      relPath === `${BRAND.hooksPath}/pre-commit` ||
      relPath === `${BRAND.hooksPath}/commit-msg` ||
      relPath === `${BRAND.hooksPath}/pre-push`
    ) {
      chmodSync(abs, 0o755);
    }
  }
}

function initConsumerFixture(): { root: string; remote: string; cleanup: () => void } {
  const base = mkdtempSync(join(tmpdir(), 'yantai-hooks-test-'));
  const remote = join(base, 'remote.git');
  const root = join(base, 'consumer');
  mkdirSync(remote, { recursive: true });
  mkdirSync(root, { recursive: true });

  assert.equal(run('git', ['init', '--bare', '--object-format=sha256', '-b', 'main'], remote).status, 0);
  assert.equal(run('git', ['init', '--object-format=sha256', '-b', 'main'], root).status, 0);
  assert.equal(run('git', ['config', '--local', 'user.name', 'Test User'], root).status, 0);
  assert.equal(run('git', ['config', '--local', 'user.email', 'test@example.com'], root).status, 0);
  // 测试夹具关闭真实 SSH 私钥签名以避免依赖测试机私钥，仅测试钩子本身（pre-commit 会单独校验 gpgsign=true）。
  assert.equal(run('git', ['config', '--local', 'commit.gpgsign', 'false'], root).status, 0);
  assert.equal(run('git', ['remote', 'add', 'origin', remote], root).status, 0);

  const hooks = loadHookFiles();
  writeFiles(root, managedFiles('yantai-core', hooks));
  writeFiles(root, partialManagedFiles());
  writeFiles(root, seedFiles('yantai-core'));

  assert.equal(run('git', ['add', '-A'], root).status, 0);
  // 显式在 Git 索引中锁定受管钩子入口 100755 可执行位（与 Worker 树模式一致），确保新克隆测试无需手动 chmod。
  for (const hook of ['pre-commit', 'commit-msg', 'pre-push']) {
    assert.equal(run('git', ['update-index', '--chmod=+x', `${BRAND.hooksPath}/${hook}`], root).status, 0);
  }
  assert.equal(run('git', ['commit', '-m', 'chore: 初始化消费仓夹具'], root).status, 0);
  assert.equal(run('git', ['push', '-u', 'origin', 'main'], root).status, 0);

  assert.equal(run('git', ['config', '--local', 'commit.gpgsign', 'true'], root).status, 0);
  assert.equal(run('git', ['config', '--local', 'core.hooksPath', BRAND.hooksPath], root).status, 0);

  return {
    root,
    remote,
    cleanup: () => rmSync(base, { recursive: true, force: true }),
  };
}

test('pre-commit 拦截 main 直提、受管修改、staging 与密钥，放行局部区块外修改并串联扩展钩子', () => {
  const fx = initConsumerFixture();
  try {
    // 1. main 直提被阻断
    writeFileSync(join(fx.root, 'note.txt'), 'hi\n', 'utf8');
    run('git', ['add', 'note.txt'], fx.root);
    const onMain = run('git', ['commit', '-m', 'feat(app): 在主分支提交'], fx.root);
    assert.notEqual(onMain.status, 0);
    assert.match(onMain.stderr, /禁止在 main 分支直接提交/);

    // 切到合规短期分支
    assert.equal(run('git', ['checkout', '-b', 'feat/4-local-check'], fx.root).status, 0);
    // 直接运行 hook-runner 验证 pre-commit 细粒度行为（避免依赖测试容器真实 SSH 私钥）
    const runner = join(fx.root, BRAND.hooksPath, 'hook-runner.ts');

    // 2. 篡改受管只读文件被阻断
    writeFileSync(join(fx.root, 'AGENTS.md'), '# hacked\n', 'utf8');
    run('git', ['add', 'AGENTS.md'], fx.root);
    const tampered = run(process.execPath, [runner, 'pre-commit'], fx.root);
    assert.notEqual(tampered.status, 0);
    assert.match(tampered.stderr, /禁止直接修改受管只读文件 AGENTS\.md/);
    run('git', ['checkout', '--', 'AGENTS.md'], fx.root);
    run('git', ['reset', 'HEAD', 'AGENTS.md'], fx.root);

    // 3. 修改 .gitignore 局部区块外内容必须放行，改区块内必须阻断
    writeFileSync(join(fx.root, '.gitignore'), `${MANAGED_GITIGNORE_BLOCK}\ndist/\n`, 'utf8');
    run('git', ['add', '.gitignore'], fx.root);
    const outsideBlock = run(process.execPath, [runner, 'pre-commit'], fx.root);
    assert.equal(outsideBlock.status, 0, outsideBlock.stderr);

    writeFileSync(join(fx.root, '.gitignore'), `${BRAND.managedBlockStart}\n/staging/*\n${BRAND.managedBlockEnd}\ndist/\n`, 'utf8');
    run('git', ['add', '.gitignore'], fx.root);
    const insideBlock = run(process.execPath, [runner, 'pre-commit'], fx.root);
    assert.notEqual(insideBlock.status, 0);
    assert.match(insideBlock.stderr, /禁止修改 \.gitignore 中的受管区块/);
    run('git', ['checkout', '--', '.gitignore'], fx.root);
    run('git', ['reset', 'HEAD', '.gitignore'], fx.root);

    // 4. .claude/settings.json 新增自定义字段放行，改 attribution 阻断
    writeFileSync(
      join(fx.root, '.claude/settings.json'),
      JSON.stringify({ attribution: { commit: '', pr: '', sessionUrl: false }, env: { FOO: 'bar' } }, null, 2) + '\n',
      'utf8'
    );
    run('git', ['add', '.claude/settings.json'], fx.root);
    assert.equal(run(process.execPath, [runner, 'pre-commit'], fx.root).status, 0);

    writeFileSync(
      join(fx.root, '.claude/settings.json'),
      JSON.stringify({ attribution: { commit: 'AI', pr: '', sessionUrl: false } }, null, 2) + '\n',
      'utf8'
    );
    run('git', ['add', '.claude/settings.json'], fx.root);
    const badAttr = run(process.execPath, [runner, 'pre-commit'], fx.root);
    assert.notEqual(badAttr.status, 0);
    assert.match(badAttr.stderr, /attribution/);
    run('git', ['checkout', '--', '.claude/settings.json'], fx.root);
    run('git', ['reset', 'HEAD', '.claude/settings.json'], fx.root);

    // 5. 受管仓直接修改 staging/README.md 会被 MANIFEST 拦截，但治理同步（YANTAI_GOV_SYNC=1）放行；同时拦截 staging/draft.txt 与 .env 私钥文件
    mkdirSync(join(fx.root, 'staging'), { recursive: true });
    writeFileSync(join(fx.root, 'staging/README.md'), '# 临时目录说明\n', 'utf8');
    run('git', ['add', 'staging/README.md'], fx.root);
    const directStagingReadme = run(process.execPath, [runner, 'pre-commit'], fx.root);
    assert.notEqual(directStagingReadme.status, 0);
    assert.match(directStagingReadme.stderr, /staging\/README\.md/);
    assert.equal(run(process.execPath, [runner, 'pre-commit'], fx.root, { YANTAI_GOV_SYNC: '1' }).status, 0);
    run('git', ['checkout', '--', 'staging/README.md'], fx.root);
    run('git', ['reset', 'HEAD', 'staging/README.md'], fx.root);

    writeFileSync(join(fx.root, 'staging/draft.txt'), 'tmp\n', 'utf8');
    run('git', ['add', '-f', 'staging/draft.txt'], fx.root);
    const badStaging = run(process.execPath, [runner, 'pre-commit'], fx.root);
    assert.notEqual(badStaging.status, 0);
    assert.match(badStaging.stderr, /staging/);
    run('git', ['reset', 'HEAD', 'staging/draft.txt'], fx.root);
    rmSync(join(fx.root, 'staging/draft.txt'));

    writeFileSync(join(fx.root, '.env'), 'SECRET=123\n', 'utf8');
    run('git', ['add', '-f', '.env'], fx.root);
    const badEnv = run(process.execPath, [runner, 'pre-commit'], fx.root);
    assert.notEqual(badEnv.status, 0);
    assert.match(badEnv.stderr, /敏感凭据/);
    run('git', ['reset', 'HEAD', '.env'], fx.root);
    rmSync(join(fx.root, '.env'));

    // 5.1 拦截 .config/ 下任意文件（含嵌套、空格与中文非 ASCII 路径）与 *.secret 后缀
    mkdirSync(join(fx.root, '.config/secrets'), { recursive: true });
    writeFileSync(join(fx.root, '.config/secrets/foo.txt'), 'nope\n', 'utf8');
    run('git', ['add', '-f', '.config/secrets/foo.txt'], fx.root);
    const badConfigDir = run(process.execPath, [runner, 'pre-commit'], fx.root);
    assert.notEqual(badConfigDir.status, 0);
    assert.match(badConfigDir.stderr, /\.config\//);
    run('git', ['reset', 'HEAD', '.config/secrets/foo.txt'], fx.root);

    writeFileSync(join(fx.root, '.config/中文 测试.txt'), 'nope\n', 'utf8');
    run('git', ['add', '-f', '.config/中文 测试.txt'], fx.root);
    const badUnicodeConfig = run(process.execPath, [runner, 'pre-commit'], fx.root);
    assert.notEqual(badUnicodeConfig.status, 0);
    assert.match(badUnicodeConfig.stderr, /\.config\//);
    run('git', ['reset', 'HEAD', '.config/中文 测试.txt'], fx.root);
    rmSync(join(fx.root, '.config'), { recursive: true, force: true });

    mkdirSync(join(fx.root, 'sub/.config'), { recursive: true });
    writeFileSync(join(fx.root, 'sub/.config/local.json'), '{}\n', 'utf8');
    run('git', ['add', '-f', 'sub/.config/local.json'], fx.root);
    const badNestedConfig = run(process.execPath, [runner, 'pre-commit'], fx.root);
    assert.notEqual(badNestedConfig.status, 0);
    assert.match(badNestedConfig.stderr, /\.config\//);
    run('git', ['reset', 'HEAD', 'sub/.config/local.json'], fx.root);
    rmSync(join(fx.root, 'sub'), { recursive: true, force: true });

    writeFileSync(join(fx.root, 'webhook.secret'), 'dummy\n', 'utf8');
    run('git', ['add', '-f', 'webhook.secret'], fx.root);
    const badSecretExt = run(process.execPath, [runner, 'pre-commit'], fx.root);
    assert.notEqual(badSecretExt.status, 0);
    assert.match(badSecretExt.stderr, /敏感凭据/);
    run('git', ['reset', 'HEAD', 'webhook.secret'], fx.root);
    rmSync(join(fx.root, 'webhook.secret'));

    // 5.2 拦截非 .github 仓库新增/修改组织继承模板路径；放行删除清理及可信 YantaiApp/.github 仓自身维护
    mkdirSync(join(fx.root, '.github/ISSUE_TEMPLATE'), { recursive: true });
    writeFileSync(join(fx.root, '.github/ISSUE_TEMPLATE/bug.yml'), 'name: bug\n', 'utf8');
    run('git', ['add', '.github/ISSUE_TEMPLATE/bug.yml'], fx.root);
    const badTpl = run(process.execPath, [runner, 'pre-commit'], fx.root);
    assert.notEqual(badTpl.status, 0);
    assert.match(badTpl.stderr, /组织继承模板路径/);
    // 非 YantaiApp 组织的 .github 远端不得伪造放行
    run('git', ['remote', 'set-url', 'origin', 'https://github.com/OtherOrg/.github.git'], fx.root);
    assert.notEqual(run(process.execPath, [runner, 'pre-commit'], fx.root).status, 0);
    // 可信 YantaiApp/.github 远端正常放行
    run('git', ['remote', 'set-url', 'origin', 'git@github.com:YantaiApp/.github.git'], fx.root);
    assert.equal(run(process.execPath, [runner, 'pre-commit'], fx.root).status, 0);
    run('git', ['remote', 'set-url', 'origin', fx.remote], fx.root);
    run('git', ['reset', 'HEAD', '.github/ISSUE_TEMPLATE/bug.yml'], fx.root);
    rmSync(join(fx.root, '.github/ISSUE_TEMPLATE'), { recursive: true, force: true });

    // 删除误建模板文件时（status=D）应放行
    run('git', ['checkout', '-b', 'tmp-tpl-del'], fx.root);
    mkdirSync(join(fx.root, '.github/ISSUE_TEMPLATE'), { recursive: true });
    writeFileSync(join(fx.root, '.github/ISSUE_TEMPLATE/old.yml'), 'old: true\n', 'utf8');
    run('git', ['add', '.github/ISSUE_TEMPLATE/old.yml'], fx.root);
    run('git', ['-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-m', 'chore: 模拟历史误建模板'], fx.root);
    run('git', ['rm', '.github/ISSUE_TEMPLATE/old.yml'], fx.root);
    assert.equal(run(process.execPath, [runner, 'pre-commit'], fx.root).status, 0);
    run('git', ['checkout', '-f', 'feat/4-local-check'], fx.root);
    run('git', ['branch', '-D', 'tmp-tpl-del'], fx.root);

    // 6. 串联消费仓自定义扩展钩子生效
    writeFileSync(
      join(fx.root, BRAND.extDir, 'hooks', 'pre-commit.ts'),
      'console.error("自定义扩展拦截"); process.exit(1);\n',
      'utf8'
    );
    const extRes = run(process.execPath, [runner, 'pre-commit'], fx.root);
    assert.notEqual(extRes.status, 0);
    assert.match(extRes.stderr, /扩展钩子/);
  } finally {
    fx.cleanup();
  }
});

test('commit-msg 校验中文摘要、拦截全 AI 署名绕过与提前关闭指令', () => {
  const fx = initConsumerFixture();
  try {
    const runner = join(fx.root, BRAND.hooksPath, 'hook-runner.ts');
    const msgFile = join(fx.root, '.git', 'TEST_COMMIT_MSG');

    const checkMsg = (msg: string) => {
      writeFileSync(msgFile, msg, 'utf8');
      return run(process.execPath, [runner, 'commit-msg', msgFile], fx.root);
    };

    assert.equal(checkMsg('feat(core): 新增规则校验\n').status, 0);
    assert.notEqual(checkMsg('feat(core): add rule\n').status, 0);
    assert.notEqual(checkMsg('更新说明\n').status, 0);
    assert.notEqual(checkMsg('feat(core): 新增功能\n\nCloses #4\n').status, 0);
    assert.notEqual(checkMsg('fix(core): 修复问题\n\nFixes YantaiApp/gov#4\n').status, 0);
    assert.notEqual(checkMsg('feat(core): 新增功能\n\nCo-authored-by: Copilot <bot@users.noreply.github.com>\n').status, 0);
    // 西里尔字母同形字绕过（Сlaude）
    assert.notEqual(checkMsg('feat(core): 新增功能\n\nCo-authored-by: С\u200blaude <a@b.com>\n').status, 0);
    assert.notEqual(checkMsg('feat(core): 新增功能\n\nGenerated with Gemini\n').status, 0);
  } finally {
    fx.cleanup();
  }
});

test('pre-push 拦截 main 推送、不合规分支名与落后远端的过期分支', () => {
  const fx = initConsumerFixture();
  try {
    const runner = join(fx.root, BRAND.hooksPath, 'hook-runner.ts');
    const headSha = run('git', ['rev-parse', 'HEAD'], fx.root).stdout.trim();
    const zeroSha = '0'.repeat(headSha.length);

    const runPrePush = (stdin: string) =>
      spawnSync(process.execPath, [runner, 'pre-push', 'origin'], {
        cwd: fx.root,
        input: stdin,
        encoding: 'utf8',
        windowsHide: true,
      });

    // 1. 禁止推送 main
    const pushMain = runPrePush(`refs/heads/main ${headSha} refs/heads/main ${zeroSha}\n`);
    assert.notEqual(pushMain.status, 0);
    assert.match(pushMain.stderr, /禁止向 main 分支推送/);

    // 2. 禁止不合规分支名（含前导零、连续/首尾连字符、大写/下划线）
    for (const invalidBranch of [
      'random-branch',
      'feat/01-leading-zero',
      'feat/0-zero',
      'feat/12--double-dash',
      'feat/12--leading',
      'feat/12-trailing-',
      'feat/12-UpperCase',
      'feat/12-under_score',
    ]) {
      const badBranch = runPrePush(`refs/heads/${invalidBranch} ${headSha} refs/heads/${invalidBranch} ${zeroSha}\n`);
      assert.notEqual(badBranch.status, 0, `应拦截分支名：${invalidBranch}`);
      assert.match(badBranch.stderr, /不符合短期分支规范/);
    }

    // 3. 合规分支与 chore/gov-sync-* 豁免分支在远端对齐时放行
    assert.equal(run('git', ['checkout', '-b', 'feat/4-test-push'], fx.root).status, 0);
    const okPush = runPrePush(`refs/heads/feat/4-test-push ${headSha} refs/heads/feat/4-test-push ${zeroSha}\n`);
    assert.equal(okPush.status, 0, okPush.stderr);
    const syncPush = runPrePush(`refs/heads/chore/gov-sync-m0 ${headSha} refs/heads/chore/gov-sync-m0 ${zeroSha}\n`);
    assert.equal(syncPush.status, 0, syncPush.stderr);

    // 4. 远端 main 前进后，落后分支必须被拦截
    const base = dirname(fx.root);
    const other = join(base, 'other');
    assert.equal(run('git', ['clone', fx.remote, other], base).status, 0);
    assert.equal(run('git', ['config', '--local', 'user.name', 'Other'], other).status, 0);
    assert.equal(run('git', ['config', '--local', 'user.email', 'other@example.com'], other).status, 0);
    assert.equal(run('git', ['config', '--local', 'commit.gpgsign', 'false'], other).status, 0);
    writeFileSync(join(other, 'upstream.txt'), 'new\n', 'utf8');
    assert.equal(run('git', ['add', 'upstream.txt'], other).status, 0);
    assert.equal(run('git', ['commit', '-m', 'chore: 上游推进'], other).status, 0);
    assert.equal(run('git', ['push', 'origin', 'main'], other).status, 0);

    const stalePush = runPrePush(`refs/heads/feat/4-test-push ${headSha} refs/heads/feat/4-test-push ${zeroSha}\n`);
    assert.notEqual(stalePush.status, 0);
    assert.match(stalePush.stderr, /已前进/);
  } finally {
    fx.cleanup();
  }
});

test('doctor.ts 只读检测 core.hooksPath 缺失与就绪状态', () => {
  const fx = initConsumerFixture();
  try {
    const doctor = join(fx.root, BRAND.hooksPath, 'doctor.ts');
    const okRes = run(process.execPath, [doctor, '--json'], fx.root);
    const okJson = JSON.parse(okRes.stdout) as { ok: boolean; checks: Array<{ id: string; ok: boolean; suggestion?: string }> };
    assert.equal(okJson.checks.find((c) => c.id === 'core-hooks-path')?.ok, true);
    assert.equal(okJson.checks.find((c) => c.id === 'repo-sha256')?.ok, true);

    run('git', ['config', '--local', '--unset', 'core.hooksPath'], fx.root);
    const missRes = run(process.execPath, [doctor, '--json'], fx.root);
    assert.notEqual(missRes.status, 0);
    const missJson = JSON.parse(missRes.stdout) as { ok: boolean; checks: Array<{ id: string; ok: boolean; suggestion?: string }> };
    const hooksItem = missJson.checks.find((c) => c.id === 'core-hooks-path');
    assert.equal(hooksItem?.ok, false);
    assert.match(hooksItem?.suggestion ?? '', /core\.hooksPath \.github\/gov\/hooks/);
  } finally {
    fx.cleanup();
  }
});

test('AC-1：两个独立新克隆均检测到未启用钩子，确认后仅改目标仓本地配置且重复执行幂等', () => {
  const fx = initConsumerFixture();
  const base = dirname(fx.root);
  const globalCfg = join(base, 'global.gitconfig');
  writeFileSync(globalCfg, '[user]\n\tname = Global User\n\temail = global@example.com\n', 'utf8');
  const isoEnv = {
    GIT_CONFIG_GLOBAL: globalCfg,
    GIT_CONFIG_NOSYSTEM: '1',
    HOME: base,
    XDG_CONFIG_HOME: join(base, 'xdg'),
  };

  try {
    const cloneA = join(base, 'clone-a');
    const cloneB = join(base, 'clone-b');
    assert.equal(run('git', ['clone', fx.remote, cloneA], base, isoEnv).status, 0);
    assert.equal(run('git', ['clone', fx.remote, cloneB], base, isoEnv).status, 0);
    const globalBefore = readFileSync(globalCfg, 'utf8');

    const doctorA = join(cloneA, BRAND.hooksPath, 'doctor.ts');
    const doctorB = join(cloneB, BRAND.hooksPath, 'doctor.ts');

    // 1. 默认只读检测：两个独立克隆均发现 core.hooksPath 未启用且不修改任何配置。
    const checkA = JSON.parse(run(process.execPath, [doctorA, '--json'], cloneA, isoEnv).stdout) as {
      checks: Array<{ id: string; ok: boolean; detail: string }>;
    };
    const checkB = JSON.parse(run(process.execPath, [doctorB, '--json'], cloneB, isoEnv).stdout) as {
      checks: Array<{ id: string; ok: boolean; detail: string }>;
    };
    assert.equal(checkA.checks.find((c) => c.id === 'core-hooks-path')?.ok, false);
    assert.equal(checkB.checks.find((c) => c.id === 'core-hooks-path')?.ok, false);
    assert.equal(run('git', ['config', '--local', '--get', 'core.hooksPath'], cloneA, isoEnv).stdout.trim(), '');
    assert.equal(run('git', ['config', '--local', '--get', 'core.hooksPath'], cloneB, isoEnv).stdout.trim(), '');
    assert.equal(readFileSync(globalCfg, 'utf8'), globalBefore);

    // 2. 在 cloneA 从子目录执行 --init：仅设置 cloneA 本地 core.hooksPath，不影响 cloneB 与全局配置。
    const subA = join(cloneA, 'src');
    mkdirSync(subA, { recursive: true });
    const initA1 = JSON.parse(run(process.execPath, [doctorA, '--init', '--json'], subA, isoEnv).stdout) as {
      mode: string;
      init: { status: string; ok: boolean; scope: string; previousHooksPath: string | null; hooksPath: string | null };
      checks: Array<{ id: string; ok: boolean }>;
    };
    assert.equal(initA1.mode, 'init');
    assert.equal(initA1.init.ok, true);
    assert.equal(initA1.init.status, 'enabled');
    assert.equal(initA1.init.scope, 'local');
    assert.equal(initA1.init.previousHooksPath, null);
    assert.equal(initA1.init.hooksPath, BRAND.hooksPath);
    assert.equal(initA1.checks.find((c) => c.id === 'core-hooks-path')?.ok, true);
    assert.equal(run('git', ['config', '--local', '--get', 'core.hooksPath'], cloneA, isoEnv).stdout.trim(), BRAND.hooksPath);
    assert.equal(run('git', ['config', '--local', '--get', 'core.hooksPath'], cloneB, isoEnv).stdout.trim(), '');
    assert.equal(readFileSync(globalCfg, 'utf8'), globalBefore);

    // 3. 重复执行 --init 结果幂等稳定（unchanged）。
    const initA2 = JSON.parse(run(process.execPath, [doctorA, '--init', '--json'], cloneA, isoEnv).stdout) as {
      init: { status: string; ok: boolean; previousHooksPath: string | null; hooksPath: string | null };
    };
    assert.equal(initA2.init.ok, true);
    assert.equal(initA2.init.status, 'unchanged');
    assert.equal(initA2.init.previousHooksPath, BRAND.hooksPath);
    assert.equal(initA2.init.hooksPath, BRAND.hooksPath);

    // 4. 在全局存在其他 core.hooksPath 时，cloneB 只读检测提示继承路径，--enable-hooks 仅在本地覆盖且不改全局配置。
    const globalHooksDir = join(base, 'global-hooks');
    mkdirSync(globalHooksDir, { recursive: true });
    assert.equal(run('git', ['config', '--global', 'core.hooksPath', globalHooksDir], cloneB, isoEnv).status, 0);
    const globalWithHooks = readFileSync(globalCfg, 'utf8');
    const inheritedCheck = JSON.parse(run(process.execPath, [doctorB, '--json'], cloneB, isoEnv).stdout) as {
      checks: Array<{ id: string; ok: boolean; detail: string; suggestion?: string }>;
    };
    const inheritedItem = inheritedCheck.checks.find((c) => c.id === 'core-hooks-path');
    assert.equal(inheritedItem?.ok, false);
    assert.match(inheritedItem?.detail ?? '', /继承/);
    assert.match(inheritedItem?.suggestion ?? '', /不会修改全局 Git 配置/);

    const initB = JSON.parse(run(process.execPath, [doctorB, '--enable-hooks', '--json'], cloneB, isoEnv).stdout) as {
      init: { status: string; ok: boolean; message: string };
      checks: Array<{ id: string; ok: boolean }>;
    };
    assert.equal(initB.init.ok, true);
    assert.equal(initB.init.status, 'enabled');
    assert.match(initB.init.message, /未被修改/);
    assert.equal(initB.checks.find((c) => c.id === 'core-hooks-path')?.ok, true);
    assert.equal(run('git', ['config', '--local', '--get', 'core.hooksPath'], cloneB, isoEnv).stdout.trim(), BRAND.hooksPath);
    assert.equal(readFileSync(globalCfg, 'utf8'), globalWithHooks);
  } finally {
    fx.cleanup();
  }
});

test('AC-2：校验 Node/Git/SHA-256/SSH 签名及自定义非受管钩子路径提示且不静默覆盖', () => {
  const fx = initConsumerFixture();
  const base = dirname(fx.root);
  const globalCfg = join(base, 'global.gitconfig');
  writeFileSync(globalCfg, '', 'utf8');
  const isoEnv = {
    GIT_CONFIG_GLOBAL: globalCfg,
    GIT_CONFIG_NOSYSTEM: '1',
    HOME: base,
    XDG_CONFIG_HOME: join(base, 'xdg'),
  };

  try {
    const doctor = join(fx.root, BRAND.hooksPath, 'doctor.ts');

    // 1. 生成临时 SSH 公私钥文件，验证 SSH 签名配置校验（未配置 / 公钥不存在 / 公钥文件存在 / 内联公钥）。
    const missingKeyRes = JSON.parse(run(process.execPath, [doctor, '--json'], fx.root, isoEnv).stdout) as {
      checks: Array<{ id: string; ok: boolean; detail: string }>;
    };
    assert.equal(missingKeyRes.checks.find((c) => c.id === 'node-version')?.ok, true);
    assert.equal(missingKeyRes.checks.find((c) => c.id === 'git-version')?.ok, true);
    assert.equal(missingKeyRes.checks.find((c) => c.id === 'repo-sha256')?.ok, true);
    assert.equal(missingKeyRes.checks.find((c) => c.id === 'git-ssh-signing')?.ok, false);

    assert.equal(run('git', ['config', '--local', 'gpg.format', 'ssh'], fx.root, isoEnv).status, 0);
    assert.equal(run('git', ['config', '--local', 'user.signingkey', join(base, 'missing.pub')], fx.root, isoEnv).status, 0);
    const badKeyPath = JSON.parse(run(process.execPath, [doctor, '--json'], fx.root, isoEnv).stdout) as {
      checks: Array<{ id: string; ok: boolean; detail: string }>;
    };
    assert.equal(badKeyPath.checks.find((c) => c.id === 'git-ssh-signing')?.ok, false);
    assert.match(badKeyPath.checks.find((c) => c.id === 'git-ssh-signing')?.detail ?? '', /不存在/);

    const pubFile = join(base, 'dummy_ed25519.pub');
    writeFileSync(pubFile, 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockPublicKeyOnly test@example.com\n', 'utf8');
    assert.equal(run('git', ['config', '--local', 'user.signingkey', pubFile], fx.root, isoEnv).status, 0);
    const okKeyFile = JSON.parse(run(process.execPath, [doctor, '--json'], fx.root, isoEnv).stdout) as {
      checks: Array<{ id: string; ok: boolean }>;
    };
    assert.equal(okKeyFile.checks.find((c) => c.id === 'git-ssh-signing')?.ok, true);

    assert.equal(
      run('git', ['config', '--local', 'user.signingkey', 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockInlineKey test@example.com'], fx.root, isoEnv).status,
      0
    );
    const okInlineKey = JSON.parse(run(process.execPath, [doctor, '--json'], fx.root, isoEnv).stdout) as {
      checks: Array<{ id: string; ok: boolean; detail: string }>;
    };
    assert.equal(okInlineKey.checks.find((c) => c.id === 'git-ssh-signing')?.ok, true);
    assert.match(okInlineKey.checks.find((c) => c.id === 'git-ssh-signing')?.detail ?? '', /内联/);

    // 2. 自定义非受管 core.hooksPath：只读告警、--init 拒绝静默覆盖、--force 单独使用被拒、--init --force 显式覆盖。
    const customPath = '.custom-hooks';
    assert.equal(run('git', ['config', '--local', 'core.hooksPath', customPath], fx.root, isoEnv).status, 0);

    const roCustomRes = run(process.execPath, [doctor, '--json'], fx.root, isoEnv);
    assert.notEqual(roCustomRes.status, 0);
    const roCustomJson = JSON.parse(roCustomRes.stdout) as {
      checks: Array<{ id: string; ok: boolean; detail: string; suggestion?: string }>;
    };
    const roHooks = roCustomJson.checks.find((c) => c.id === 'core-hooks-path');
    assert.equal(roHooks?.ok, false);
    assert.match(roHooks?.detail ?? '', /自定义非受管/);
    assert.match(roHooks?.detail ?? '', /\.custom-hooks/);
    assert.match(roHooks?.suggestion ?? '', /--init --force/);
    assert.match(roHooks?.suggestion ?? '', /\.github\/gov-ext\/hooks\//);

    const conflictRes = run(process.execPath, [doctor, '--init', '--json'], fx.root, isoEnv);
    assert.equal(conflictRes.status, 1);
    const conflictJson = JSON.parse(conflictRes.stdout) as {
      ok: boolean;
      init: { status: string; ok: boolean; previousHooksPath: string; hooksPath: string; message: string };
    };
    assert.equal(conflictJson.ok, false);
    assert.equal(conflictJson.init.ok, false);
    assert.equal(conflictJson.init.status, 'conflict');
    assert.equal(conflictJson.init.previousHooksPath, customPath);
    assert.equal(conflictJson.init.hooksPath, customPath);
    assert.match(conflictJson.init.message, /拒绝静默覆盖/);
    assert.equal(run('git', ['config', '--local', '--get', 'core.hooksPath'], fx.root, isoEnv).stdout.trim(), customPath);

    const forceOnlyRes = run(process.execPath, [doctor, '--force'], fx.root, isoEnv);
    assert.equal(forceOnlyRes.status, 2);
    assert.equal(run('git', ['config', '--local', '--get', 'core.hooksPath'], fx.root, isoEnv).stdout.trim(), customPath);

    const badFlagRes = run(process.execPath, [doctor, '--unknown-flag'], fx.root, isoEnv);
    assert.equal(badFlagRes.status, 2);

    const overwriteRes = run(process.execPath, [doctor, '--init', '--force', '--json'], fx.root, isoEnv);
    const overwriteJson = JSON.parse(overwriteRes.stdout) as {
      init: { status: string; ok: boolean; previousHooksPath: string; hooksPath: string };
    };
    assert.equal(overwriteJson.init.ok, true);
    assert.equal(overwriteJson.init.status, 'overwritten');
    assert.equal(overwriteJson.init.previousHooksPath, customPath);
    assert.equal(overwriteJson.init.hooksPath, BRAND.hooksPath);
    assert.equal(run('git', ['config', '--local', '--get', 'core.hooksPath'], fx.root, isoEnv).stdout.trim(), BRAND.hooksPath);

    // 3. SHA-1 仓库与非 Git 目录均应准确报告缺失/阻断。
    const sha1Repo = join(base, 'sha1-repo');
    mkdirSync(sha1Repo, { recursive: true });
    assert.equal(run('git', ['init', '--object-format=sha1', '-b', 'main'], sha1Repo, isoEnv).status, 0);
    const sha1Check = JSON.parse(run(process.execPath, [doctor, '--json'], sha1Repo, isoEnv).stdout) as {
      ok: boolean;
      checks: Array<{ id: string; ok: boolean; detail: string }>;
    };
    assert.equal(sha1Check.ok, false);
    assert.equal(sha1Check.checks.find((c) => c.id === 'repo-sha256')?.ok, false);
    assert.equal(sha1Check.checks.find((c) => c.id === 'repo-sha256')?.detail, 'sha1');
    const noHooksInit = JSON.parse(run(process.execPath, [doctor, '--init', '--json'], sha1Repo, isoEnv).stdout) as {
      ok: boolean;
      init: { status: string };
    };
    assert.equal(noHooksInit.ok, false);
    assert.equal(noHooksInit.init.status, 'no-hooks-dir');

    const plainDir = join(base, 'plain-dir');
    mkdirSync(plainDir, { recursive: true });
    const notRepoRes = run(process.execPath, [doctor, '--init', '--json'], plainDir, isoEnv);
    assert.equal(notRepoRes.status, 1);
    const notRepoJson = JSON.parse(notRepoRes.stdout) as {
      init: { status: string };
      checks: Array<{ id: string; ok: boolean }>;
    };
    assert.equal(notRepoJson.init.status, 'not-repo');
    assert.equal(notRepoJson.checks.find((c) => c.id === 'repo-sha256')?.ok, false);

    // 4. 模拟过旧 Git 版本（2.39.0），验证 git-version 校验拦截（仅非 Windows 平台运行 Shell 桩）。
    if (process.platform !== 'win32') {
      const fakeBin = join(base, 'fake-bin');
      mkdirSync(fakeBin, { recursive: true });
      const fakeGit = join(fakeBin, 'git');
      writeFileSync(fakeGit, '#!/usr/bin/env sh\nif [ "$1" = "--version" ]; then echo "git version 2.39.0"; exit 0; fi\nexit 1\n', 'utf8');
      chmodSync(fakeGit, 0o755);
      const oldGitRes = run(process.execPath, [doctor, '--json'], fx.root, { ...isoEnv, PATH: `${fakeBin}:${process.env.PATH ?? ''}` });
      assert.equal(oldGitRes.status, 1);
      const oldGitJson = JSON.parse(oldGitRes.stdout) as { checks: Array<{ id: string; ok: boolean; detail: string }> };
      assert.equal(oldGitJson.checks.find((c) => c.id === 'git-version')?.ok, false);
      assert.equal(oldGitJson.checks.find((c) => c.id === 'git-version')?.detail, 'git version 2.39.0');
    }

    // 5. 帮助信息可用且退出码为 0。
    const helpRes = run(process.execPath, [doctor, '--help'], fx.root, isoEnv);
    assert.equal(helpRes.status, 0);
    assert.match(helpRes.stdout, /--init/);
  } finally {
    fx.cleanup();
  }
});

test('AC-3：离线临时仓开启钩子后真实 SSH 签名合规提交通过、不合规提交被拒绝', () => {
  const fx = initConsumerFixture();
  const base = dirname(fx.root);
  const globalCfg = join(base, 'global.gitconfig');
  writeFileSync(globalCfg, '', 'utf8');
  const isoEnv = {
    GIT_CONFIG_GLOBAL: globalCfg,
    GIT_CONFIG_NOSYSTEM: '1',
    HOME: base,
    XDG_CONFIG_HOME: join(base, 'xdg'),
  };

  try {
    const keyPath = join(base, 'ephemeral_ed25519');
    const kg = run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'test@example.com', '-f', keyPath], base, isoEnv);
    assert.equal(kg.status, 0, kg.stderr);
    const pubKey = readFileSync(`${keyPath}.pub`, 'utf8').trim();
    const allowedSigners = join(base, 'allowed_signers');
    writeFileSync(allowedSigners, `test@example.com ${pubKey}\n`, 'utf8');

    const clone = join(base, 'offline-clone');
    assert.equal(run('git', ['clone', fx.remote, clone], base, isoEnv).status, 0);

    assert.equal(run('git', ['config', '--local', 'user.name', 'Test User'], clone, isoEnv).status, 0);
    assert.equal(run('git', ['config', '--local', 'user.email', 'test@example.com'], clone, isoEnv).status, 0);
    assert.equal(run('git', ['config', '--local', 'gpg.format', 'ssh'], clone, isoEnv).status, 0);
    assert.equal(run('git', ['config', '--local', 'commit.gpgsign', 'true'], clone, isoEnv).status, 0);
    assert.equal(run('git', ['config', '--local', 'user.signingkey', `${keyPath}.pub`], clone, isoEnv).status, 0);
    assert.equal(run('git', ['config', '--local', 'gpg.ssh.allowedSignersFile', allowedSigners], clone, isoEnv).status, 0);

    // 通过 doctor.ts --init 显式开启当前离线仓本地钩子。
    const doctor = join(clone, BRAND.hooksPath, 'doctor.ts');
    const initRes = JSON.parse(run(process.execPath, [doctor, '--init', '--json'], clone, isoEnv).stdout) as {
      init: { ok: boolean; status: string };
      checks: Array<{ id: string; ok: boolean }>;
    };
    assert.equal(initRes.init.ok, true);
    assert.equal(initRes.init.status, 'enabled');
    assert.equal(initRes.checks.find((c) => c.id === 'git-ssh-signing')?.ok, true);
    assert.equal(initRes.checks.find((c) => c.id === 'core-hooks-path')?.ok, true);

    // 不合规 1：在 main 分支直接提交被 pre-commit 拒绝。
    writeFileSync(join(clone, 'demo.txt'), 'hello\n', 'utf8');
    assert.equal(run('git', ['add', 'demo.txt'], clone, isoEnv).status, 0);
    const badMain = run('git', ['commit', '-m', 'feat(app): 在主分支直提'], clone, isoEnv);
    assert.notEqual(badMain.status, 0);
    assert.match(badMain.stderr, /禁止在 main 分支直接提交/);

    // 切到合规短期分支。
    assert.equal(run('git', ['checkout', '-b', 'feat/60-offline-demo'], clone, isoEnv).status, 0);

    // 不合规 2：纯英文摘要被 commit-msg 拒绝。
    const badEnglish = run('git', ['commit', '-m', 'feat(app): english summary only'], clone, isoEnv);
    assert.notEqual(badEnglish.status, 0);
    assert.match(badEnglish.stderr, /中文/);

    // 不合规 3：夹带 Closes #60 被 commit-msg 拒绝。
    const badCloses = run('git', ['commit', '-m', 'feat(app): 演示提交\n\nCloses #60'], clone, isoEnv);
    assert.notEqual(badCloses.status, 0);
    assert.match(badCloses.stderr, /Closes\/Fixes\/Resolves/);

    // 不合规 4：夹带 AI 署名被 commit-msg 拒绝。
    const badAi = run('git', ['commit', '-m', 'feat(app): 演示提交\n\nCo-authored-by: Claude <noreply@anthropic.com>'], clone, isoEnv);
    assert.notEqual(badAi.status, 0);
    assert.match(badAi.stderr, /AI/);

    // 合规提交：短期分支 + 中文摘要 + 真实临时 SSH 签名通过并可验签。
    const okCommit = run('git', ['commit', '-m', 'feat(app): 离线仓演示合规提交通过'], clone, isoEnv);
    assert.equal(okCommit.status, 0, okCommit.stderr);
    const verify = run('git', ['verify-commit', 'HEAD'], clone, isoEnv);
    assert.equal(verify.status, 0, verify.stderr);
  } finally {
    fx.cleanup();
  }
});

test('worktree 配置覆盖与命令行覆盖时不得误报启用，受管钩子缺文件或不可执行时拒绝启用', () => {
  const fx = initConsumerFixture();
  const base = dirname(fx.root);
  const globalCfg = join(base, 'global.gitconfig');
  writeFileSync(globalCfg, '', 'utf8');
  const isoEnv = {
    GIT_CONFIG_GLOBAL: globalCfg,
    GIT_CONFIG_NOSYSTEM: '1',
    HOME: base,
    XDG_CONFIG_HOME: join(base, 'xdg'),
  };

  try {
    // 1. 真实 linked worktree + extensions.worktreeConfig=true 覆盖 core.hooksPath。
    const mainClone = join(base, 'main-clone');
    const linkedWt = join(base, 'linked-wt');
    assert.equal(run('git', ['clone', fx.remote, mainClone], base, isoEnv).status, 0);
    assert.equal(run('git', ['config', '--local', 'extensions.worktreeConfig', 'true'], mainClone, isoEnv).status, 0);
    assert.equal(run('git', ['worktree', 'add', '-b', 'feat/60-wt', linkedWt], mainClone, isoEnv).status, 0);
    assert.equal(run('git', ['config', '--worktree', 'core.hooksPath', '.custom-wt-hooks'], linkedWt, isoEnv).status, 0);

    const wtDoctor = join(linkedWt, BRAND.hooksPath, 'doctor.ts');

    // 1a. local 未设置但 worktree 覆盖为自定义路径：只读失败且 --init 返回 conflict，不写 local 也不改 worktree。
    const wtCheck1 = JSON.parse(run(process.execPath, [wtDoctor, '--json'], linkedWt, isoEnv).stdout) as {
      checks: Array<{ id: string; ok: boolean; detail: string; suggestion?: string }>;
    };
    const wtHooks1 = wtCheck1.checks.find((c) => c.id === 'core-hooks-path');
    assert.equal(wtHooks1?.ok, false);
    assert.match(wtHooks1?.detail ?? '', /worktree/);
    assert.match(wtHooks1?.detail ?? '', /\.custom-wt-hooks/);
    assert.match(wtHooks1?.suggestion ?? '', /--worktree/);

    const wtInit1 = run(process.execPath, [wtDoctor, '--init', '--json'], linkedWt, isoEnv);
    assert.equal(wtInit1.status, 1);
    const wtInit1Json = JSON.parse(wtInit1.stdout) as {
      ok: boolean;
      init: { status: string; ok: boolean; effectiveHooksPath: string; effectiveScope: string };
    };
    assert.equal(wtInit1Json.ok, false);
    assert.equal(wtInit1Json.init.ok, false);
    assert.equal(wtInit1Json.init.status, 'conflict');
    assert.equal(wtInit1Json.init.effectiveHooksPath, '.custom-wt-hooks');
    assert.equal(wtInit1Json.init.effectiveScope, 'worktree');
    assert.equal(run('git', ['config', '--local', '--get', 'core.hooksPath'], linkedWt, isoEnv).stdout.trim(), '');
    assert.equal(run('git', ['config', '--worktree', '--get', 'core.hooksPath'], linkedWt, isoEnv).stdout.trim(), '.custom-wt-hooks');

    // 1b. 即使 local 已设为受管路径，被 worktree 覆盖时仍不得误报 unchanged 或自检通过。
    assert.equal(run('git', ['config', '--local', 'core.hooksPath', BRAND.hooksPath], linkedWt, isoEnv).status, 0);
    const wtCheck2 = JSON.parse(run(process.execPath, [wtDoctor, '--json'], linkedWt, isoEnv).stdout) as {
      checks: Array<{ id: string; ok: boolean; detail: string }>;
    };
    assert.equal(wtCheck2.checks.find((c) => c.id === 'core-hooks-path')?.ok, false);
    assert.match(wtCheck2.checks.find((c) => c.id === 'core-hooks-path')?.detail ?? '', /worktree/);

    const wtInit2 = run(process.execPath, [wtDoctor, '--init', '--force', '--json'], linkedWt, isoEnv);
    assert.equal(wtInit2.status, 1);
    const wtInit2Json = JSON.parse(wtInit2.stdout) as { init: { status: string; ok: boolean } };
    assert.equal(wtInit2Json.init.ok, false);
    assert.equal(wtInit2Json.init.status, 'conflict');
    assert.equal(run('git', ['config', '--worktree', '--get', 'core.hooksPath'], linkedWt, isoEnv).stdout.trim(), '.custom-wt-hooks');

    // 1c. worktree 级配置指向受管路径时，识别为实际生效且 --init 幂等。
    assert.equal(run('git', ['config', '--worktree', 'core.hooksPath', BRAND.hooksPath], linkedWt, isoEnv).status, 0);
    const wtCheck3 = JSON.parse(run(process.execPath, [wtDoctor, '--json'], linkedWt, isoEnv).stdout) as {
      checks: Array<{ id: string; ok: boolean; detail: string }>;
    };
    assert.equal(wtCheck3.checks.find((c) => c.id === 'core-hooks-path')?.ok, true);
    assert.match(wtCheck3.checks.find((c) => c.id === 'core-hooks-path')?.detail ?? '', /worktree/);
    const wtInit3 = JSON.parse(run(process.execPath, [wtDoctor, '--init', '--json'], linkedWt, isoEnv).stdout) as {
      init: { status: string; ok: boolean; effectiveScope: string };
    };
    assert.equal(wtInit3.init.ok, true);
    assert.equal(wtInit3.init.status, 'unchanged');
    assert.equal(wtInit3.init.effectiveScope, 'worktree');

    // 1d. 命令行临时覆盖（GIT_CONFIG_COUNT）也必须阻止误报启用。
    const cmdEnv = {
      ...isoEnv,
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'core.hooksPath',
      GIT_CONFIG_VALUE_0: '.cmd-override-hooks',
    };
    const cmdInit = run(process.execPath, [wtDoctor, '--init', '--json'], linkedWt, cmdEnv);
    assert.equal(cmdInit.status, 1);
    const cmdInitJson = JSON.parse(cmdInit.stdout) as {
      init: { status: string; ok: boolean; effectiveScope: string };
      checks: Array<{ id: string; ok: boolean }>;
    };
    assert.equal(cmdInitJson.init.ok, false);
    assert.equal(cmdInitJson.init.status, 'conflict');
    assert.equal(cmdInitJson.init.effectiveScope, 'command');
    assert.equal(cmdInitJson.checks.find((c) => c.id === 'core-hooks-path')?.ok, false);

    // 1e. 空命令行覆盖仍须保留作用域和值分隔符，且 --init 必须在任何 local 写入前拒绝。
    const emptyCmdEnv = {
      ...isoEnv,
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'core.hooksPath',
      GIT_CONFIG_VALUE_0: '',
    };
    assert.equal(run('git', ['config', '--local', '--unset', 'core.hooksPath'], linkedWt, isoEnv).status, 0);
    const localBeforeEmptyCommand = run('git', ['config', '--local', '--get', 'core.hooksPath'], linkedWt, isoEnv);
    const worktreeBeforeEmptyCommand = run('git', ['config', '--worktree', '--get', 'core.hooksPath'], linkedWt, isoEnv);
    assert.equal(localBeforeEmptyCommand.status, 1);
    assert.equal(worktreeBeforeEmptyCommand.status, 0);
    const emptyCmdInit = run(process.execPath, [wtDoctor, '--init', '--json'], linkedWt, emptyCmdEnv);
    assert.equal(emptyCmdInit.status, 1);
    const emptyCmdInitJson = JSON.parse(emptyCmdInit.stdout) as {
      init: { status: string; ok: boolean; effectiveHooksPath: string | null; effectiveScope: string };
      checks: Array<{ id: string; ok: boolean; detail: string }>;
    };
    assert.equal(emptyCmdInitJson.init.ok, false);
    assert.equal(emptyCmdInitJson.init.status, 'conflict');
    assert.equal(emptyCmdInitJson.init.effectiveHooksPath, null);
    assert.equal(emptyCmdInitJson.init.effectiveScope, 'command');
    assert.equal(emptyCmdInitJson.checks.find((c) => c.id === 'core-hooks-path')?.ok, false);
    assert.match(emptyCmdInitJson.checks.find((c) => c.id === 'core-hooks-path')?.detail ?? '', /命令行临时/);
    const localAfterEmptyCommand = run('git', ['config', '--local', '--get', 'core.hooksPath'], linkedWt, isoEnv);
    const worktreeAfterEmptyCommand = run('git', ['config', '--worktree', '--get', 'core.hooksPath'], linkedWt, isoEnv);
    assert.deepEqual(
      { status: localAfterEmptyCommand.status, stdout: localAfterEmptyCommand.stdout },
      { status: localBeforeEmptyCommand.status, stdout: localBeforeEmptyCommand.stdout }
    );
    assert.deepEqual(
      { status: worktreeAfterEmptyCommand.status, stdout: worktreeAfterEmptyCommand.stdout },
      { status: worktreeBeforeEmptyCommand.status, stdout: worktreeBeforeEmptyCommand.stdout }
    );

    // 1f. 空 worktree 覆盖同样保留作用域和值分隔符，且不得写入 local 配置。
    assert.equal(run('git', ['config', '--worktree', 'core.hooksPath', ''], linkedWt, isoEnv).status, 0);
    const localBeforeEmptyWorktree = run('git', ['config', '--local', '--get', 'core.hooksPath'], linkedWt, isoEnv);
    const worktreeBeforeEmptyWorktree = run('git', ['config', '--worktree', '--get', 'core.hooksPath'], linkedWt, isoEnv);
    assert.equal(localBeforeEmptyWorktree.status, 1);
    assert.equal(worktreeBeforeEmptyWorktree.status, 0);
    const emptyWorktreeInit = run(process.execPath, [wtDoctor, '--init', '--json'], linkedWt, isoEnv);
    assert.equal(emptyWorktreeInit.status, 1);
    const emptyWorktreeInitJson = JSON.parse(emptyWorktreeInit.stdout) as {
      init: { status: string; ok: boolean; effectiveHooksPath: string | null; effectiveScope: string };
      checks: Array<{ id: string; ok: boolean; detail: string }>;
    };
    assert.equal(emptyWorktreeInitJson.init.ok, false);
    assert.equal(emptyWorktreeInitJson.init.status, 'conflict');
    assert.equal(emptyWorktreeInitJson.init.effectiveHooksPath, null);
    assert.equal(emptyWorktreeInitJson.init.effectiveScope, 'worktree');
    assert.equal(emptyWorktreeInitJson.checks.find((c) => c.id === 'core-hooks-path')?.ok, false);
    assert.match(emptyWorktreeInitJson.checks.find((c) => c.id === 'core-hooks-path')?.detail ?? '', /worktree/);
    const localAfterEmptyWorktree = run('git', ['config', '--local', '--get', 'core.hooksPath'], linkedWt, isoEnv);
    const worktreeAfterEmptyWorktree = run('git', ['config', '--worktree', '--get', 'core.hooksPath'], linkedWt, isoEnv);
    assert.deepEqual(
      { status: localAfterEmptyWorktree.status, stdout: localAfterEmptyWorktree.stdout },
      { status: localBeforeEmptyWorktree.status, stdout: localBeforeEmptyWorktree.stdout }
    );
    assert.deepEqual(
      { status: worktreeAfterEmptyWorktree.status, stdout: worktreeAfterEmptyWorktree.stdout },
      { status: worktreeBeforeEmptyWorktree.status, stdout: worktreeBeforeEmptyWorktree.stdout }
    );

    // 2. 受管钩子文件缺失或不可执行时，自检报告缺失且 --init 拒绝写入 core.hooksPath。
    const brokenClone = join(base, 'broken-clone');
    assert.equal(run('git', ['clone', fx.remote, brokenClone], base, isoEnv).status, 0);
    const brokenDoctor = join(brokenClone, BRAND.hooksPath, 'doctor.ts');

    // 2a. 缺失 hook-runner.ts
    const runnerPath = join(brokenClone, BRAND.hooksPath, 'hook-runner.ts');
    const runnerBackup = readFileSync(runnerPath, 'utf8');
    rmSync(runnerPath);
    const missRunnerRes = run(process.execPath, [brokenDoctor, '--init', '--json'], brokenClone, isoEnv);
    assert.equal(missRunnerRes.status, 1);
    const missRunnerJson = JSON.parse(missRunnerRes.stdout) as {
      init: { status: string; ok: boolean; message: string };
      checks: Array<{ id: string; ok: boolean; detail: string }>;
    };
    assert.equal(missRunnerJson.init.ok, false);
    assert.equal(missRunnerJson.init.status, 'incomplete-hooks');
    assert.match(missRunnerJson.init.message, /hook-runner\.ts/);
    assert.equal(missRunnerJson.checks.find((c) => c.id === 'managed-hooks-files')?.ok, false);
    assert.equal(run('git', ['config', '--local', '--get', 'core.hooksPath'], brokenClone, isoEnv).stdout.trim(), '');
    writeFileSync(runnerPath, runnerBackup, 'utf8');

    // 2b. 缺失入口 pre-commit
    const preCommitPath = join(brokenClone, BRAND.hooksPath, 'pre-commit');
    const preCommitBackup = readFileSync(preCommitPath, 'utf8');
    rmSync(preCommitPath);
    const missEntryRes = run(process.execPath, [brokenDoctor, '--init', '--json'], brokenClone, isoEnv);
    assert.equal(missEntryRes.status, 1);
    const missEntryJson = JSON.parse(missEntryRes.stdout) as {
      init: { status: string; ok: boolean; message: string };
      checks: Array<{ id: string; ok: boolean }>;
    };
    assert.equal(missEntryJson.init.status, 'incomplete-hooks');
    assert.match(missEntryJson.init.message, /pre-commit/);
    assert.equal(missEntryJson.checks.find((c) => c.id === 'managed-hooks-files')?.ok, false);
    assert.equal(run('git', ['config', '--local', '--get', 'core.hooksPath'], brokenClone, isoEnv).stdout.trim(), '');
    writeFileSync(preCommitPath, preCommitBackup, 'utf8');
    chmodSync(preCommitPath, 0o755);

    // 2c. 非 Windows 平台入口缺少可执行权限（0644）
    if (process.platform !== 'win32') {
      const commitMsgPath = join(brokenClone, BRAND.hooksPath, 'commit-msg');
      chmodSync(commitMsgPath, 0o644);
      const nonExecRes = run(process.execPath, [brokenDoctor, '--init', '--json'], brokenClone, isoEnv);
      assert.equal(nonExecRes.status, 1);
      const nonExecJson = JSON.parse(nonExecRes.stdout) as {
        init: { status: string; ok: boolean; message: string };
        checks: Array<{ id: string; ok: boolean; detail: string }>;
      };
      assert.equal(nonExecJson.init.status, 'incomplete-hooks');
      assert.match(nonExecJson.init.message, /commit-msg/);
      assert.equal(nonExecJson.checks.find((c) => c.id === 'managed-hooks-files')?.ok, false);
      assert.match(nonExecJson.checks.find((c) => c.id === 'managed-hooks-files')?.detail ?? '', /可执行权限/);
      assert.equal(run('git', ['config', '--local', '--get', 'core.hooksPath'], brokenClone, isoEnv).stdout.trim(), '');

      chmodSync(commitMsgPath, 0o755);
      const fixedRes = JSON.parse(run(process.execPath, [brokenDoctor, '--init', '--json'], brokenClone, isoEnv).stdout) as {
        init: { status: string; ok: boolean };
        checks: Array<{ id: string; ok: boolean }>;
      };
      assert.equal(fixedRes.init.ok, true);
      assert.equal(fixedRes.init.status, 'enabled');
      assert.equal(fixedRes.checks.find((c) => c.id === 'managed-hooks-files')?.ok, true);
    }
  } finally {
    fx.cleanup();
  }
});
