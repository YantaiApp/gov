import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
  assert.equal(run('git', ['commit', '-m', 'chore: 初始化消费仓夹具'], root).status, 0);
  assert.equal(run('git', ['push', '-u', 'origin', 'main'], root).status, 0);

  assert.equal(run('git', ['config', '--local', 'commit.gpgsign', 'true'], root).status, 0);
  assert.equal(run('git', ['config', '--local', 'core.hooksPath', BRAND.hooksPath], root).status, 0);

  // 通过独立脚本覆盖 git 的 gpg 签名调用仅限于测试夹具的 commit-msg / pre-commit 校验阶段。
  const fakeSigner = join(base, 'fake-ssh-keygen');
  writeFileSync(fakeSigner, '#!/usr/bin/env sh\nexit 0\n', 'utf8');
  chmodSync(fakeSigner, 0o755);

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
