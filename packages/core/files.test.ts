import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  BRAND,
  isForbiddenConsumerTemplatePath,
  isManagedPath,
  MANAGED_GITATTRIBUTES_PATH,
  MANAGED_GITIGNORE_BLOCK,
  MANAGED_GITIGNORE_PATH,
  MANAGED_SETTINGS_PATH,
  MANIFEST_PATH,
  managedFiles,
  mergeManagedFile,
  partialManagedFiles,
  seedFiles,
  sha256Hex,
  STAGING_README_PATH,
  type ManagedManifest,
} from './index.ts';

test('纯 TypeScript SHA-256 匹配标准测试向量', () => {
  assert.equal(sha256Hex(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(
    sha256Hex('YantaiApp'),
    '43967eb6d493d7aa98dc87625a152c201da89b01ea4281944feebf68b7d8ac9a'
  );
});

test('受管文件包含完整三端自动引入入口且 MANIFEST.json 不包含自身摘要', () => {
  const files = managedFiles('yantai-core', {
    [`${BRAND.hooksPath}/doctor.ts`]: 'export const ok = true;\n',
  });
  const manifest = JSON.parse(files[MANIFEST_PATH]) as ManagedManifest;
  assert.equal(manifest.version, BRAND.managedBaselineVersion);
  assert.equal(manifest.repository, 'YantaiApp/yantai-core');
  assert.equal(Object.hasOwn(manifest.files, MANIFEST_PATH), false);

  for (const [path, entry] of Object.entries(manifest.files)) {
    if (entry.mode === 'full') {
      assert.equal(entry.sha256, sha256Hex(files[path]), `校验和不匹配：${path}`);
    } else {
      assert.ok([MANAGED_SETTINGS_PATH, MANAGED_GITIGNORE_PATH, MANAGED_GITATTRIBUTES_PATH].includes(path));
    }
  }

  for (const entry of ['CLAUDE.md', 'GEMINI.md']) {
    assert.ok(files[entry].includes('AGENTS.md'));
    assert.ok(files[entry].includes('PROJECT.md'));
    assert.ok(files[entry].includes(`${BRAND.managedDir}/GOVERNANCE.md`));
    assert.ok(files[entry].includes(`${BRAND.managedDir}/AGENTS-POLICY.md`));
  }
  assert.ok(files['AGENTS.md'].includes('置顶硬禁令'));
  assert.ok(files['AGENTS.md'].includes('只能在 `PROJECT.md`'));
  assert.ok(files['AGENTS.md'].includes('按 `docs/` 骨架管理'));
  assert.ok(files['AGENTS.md'].includes('docs/references/'));
  assert.ok(files['AGENTS.md'].includes('禁止引用仓外本地知识文件'));
  assert.ok(files['AGENTS.md'].includes('../.config/'));
  assert.ok(files['AGENTS.md'].includes('../.worktrees/'));
  assert.ok(files['AGENTS.md'].includes('延伸文档冲突前置校验'));
  assert.ok(files['AGENTS.md'].includes('1. 启动自检与中断恢复'));
  assert.ok(files['AGENTS.md'].includes('6. Issue-Driven 端到端流程与不可突破红线'));
  assert.ok(files['AGENTS.md'].includes('Karpathy'));
  assert.equal(Object.hasOwn(files, STAGING_README_PATH), true);
  assert.equal(isManagedPath(STAGING_README_PATH), true);
  assert.equal(manifest.files[STAGING_README_PATH]?.mode, 'full');
  assert.ok(MANAGED_GITIGNORE_BLOCK.includes('/.config/'));
  assert.ok(MANAGED_GITIGNORE_BLOCK.includes('/.worktrees/'));
  assert.ok(MANAGED_GITIGNORE_BLOCK.includes('/staging/*'));
  assert.ok(MANAGED_GITIGNORE_BLOCK.includes('!/staging/README.md'));
  assert.ok(files['AGENTS.md'].includes('治理内容来源与文件权限总表'));
  assert.ok(files['AGENTS.md'].includes('显式禁止清单'));
  assert.ok(files['AGENTS.md'].includes('docs/'));
  assert.ok(files['AGENTS.md'].includes('staging/README.md'));
  assert.ok(files['AGENTS.md'].includes('先评估再处理、不迎合不吹捧'));
  assert.ok(files['AGENTS.md'].includes('显式同意'));
  assert.ok(files['AGENTS.md'].includes('/tmp/'));
  assert.ok(files['AGENTS.md'].includes('%TEMP%'));
  assert.ok(files['AGENTS.md'].includes('文件骨架'));
  assert.ok(files['AGENTS.md'].includes('checkpoint.md'));
  assert.ok(files['AGENTS.md'].includes('awaiting-auto-review'));
  assert.ok(files['AGENTS.md'].includes('合理推测与失败阻塞项'));
  assert.ok(files['AGENTS.md'].includes('仅实施'));
  assert.ok(files['AGENTS.md'].includes('只读审查'));
  assert.ok(files['AGENTS.md'].includes('1–2 分钟'));
  assert.ok(files['AGENTS.md'].includes('自主评估修正'));
  assert.ok(files[STAGING_README_PATH].includes('checkpoint.md'));
  assert.ok(files[STAGING_README_PATH].includes('跨设备兜底'));
  assert.ok(files[STAGING_README_PATH].includes('仅**实施 Sub-Agent**'));
  assert.ok(files[STAGING_README_PATH].includes('只读审查 Worktree'));
  for (const prefix of ['REQ', 'NFR', 'US', 'ADR', 'POC', 'RFC', 'AC', 'TC', 'RT', 'RISK', 'DRILL', 'INC']) {
    assert.ok(files['AGENTS.md'].includes(`\`${prefix}\``), `AGENTS.md 缺少编号前缀 ${prefix}`);
  }
  assert.ok(files[`${BRAND.managedDir}/GOVERNANCE.md`].includes('严格不补 0'));
  assert.ok(files[`${BRAND.managedDir}/GOVERNANCE.md`].includes('awaiting-auto-review'));
  assert.ok(files[`${BRAND.managedDir}/GOVERNANCE.md`].includes('checkpoint.md'));
  assert.ok(files[`${BRAND.managedDir}/GOVERNANCE.md`].includes('1–2 分钟'));
  assert.ok(files[`${BRAND.managedDir}/GOVERNANCE.md`].includes('自主评估修正'));
  assert.ok(files[`${BRAND.managedDir}/GOVERNANCE.md`].includes('docs/references/'));
  assert.ok(files[`${BRAND.managedDir}/GOVERNANCE.md`].includes('延伸文档冲突'));
  assert.ok(files[`${BRAND.managedDir}/AGENTS-POLICY.md`].includes('显式禁止清单'));
  assert.ok(files[`${BRAND.managedDir}/AGENTS-POLICY.md`].includes('合理推测与失败阻塞项'));
  assert.ok(files[`${BRAND.managedDir}/AGENTS-POLICY.md`].includes('只读审查 Worktree'));
  assert.ok(files[`${BRAND.managedDir}/AGENTS-POLICY.md`].includes('先评估再处理'));
  assert.ok(files[`${BRAND.managedDir}/AGENTS-POLICY.md`].includes('/tmp/'));
  assert.ok(files[`${BRAND.managedDir}/AGENTS-POLICY.md`].includes('%TEMP%'));
  assert.ok(files[`${BRAND.managedDir}/AGENTS-POLICY.md`].includes('禁止引用仓外本地知识文件'));
  assert.ok(files[`${BRAND.managedDir}/AGENTS-POLICY.md`].includes('延伸文档冲突前置校验'));
});

test('mergeManagedFile 拒绝篡改受管文件并保留局部受管块外的自定义配置', () => {
  const desired = managedFiles('yantai-core');
  const partials = partialManagedFiles();

  assert.equal(mergeManagedFile('AGENTS.md', null, desired['AGENTS.md'], 'yantai-core').action, 'create');
  assert.equal(
    mergeManagedFile('AGENTS.md', desired['AGENTS.md'], desired['AGENTS.md'], 'yantai-core').action,
    'keep'
  );

  const tampered = `${desired['AGENTS.md']}\n偷偷追加的一行\n`;
  assert.equal(
    mergeManagedFile('AGENTS.md', tampered, desired['AGENTS.md'], 'yantai-core').action,
    'conflict'
  );

  const unknownVersion = desired['AGENTS.md'].replace('version="yantai-v1"', 'version="yantai-v99"');
  assert.equal(
    mergeManagedFile('AGENTS.md', unknownVersion, desired['AGENTS.md'], 'yantai-core').action,
    'conflict'
  );

  // 存量消费仓 staging/README.md 迁移双场景：无旧文件时创建，已有无自校验头旧文件时 fail-closed 返回 conflict。
  assert.equal(
    mergeManagedFile(STAGING_README_PATH, null, desired[STAGING_README_PATH], 'yantai-core').action,
    'create'
  );
  const legacyStagingConflict = mergeManagedFile(
    STAGING_README_PATH,
    '# 本仓自建的旧 staging 说明\n',
    desired[STAGING_README_PATH],
    'yantai-core'
  );
  assert.equal(legacyStagingConflict.action, 'conflict');

  const settingsMerged = mergeManagedFile(
    MANAGED_SETTINGS_PATH,
    JSON.stringify({ permissions: { allow: ['read'] }, attribution: { commit: 'AI' } }),
    partials[MANAGED_SETTINGS_PATH],
    'yantai-core'
  );
  assert.equal(settingsMerged.action, 'update');
  const parsed = JSON.parse(settingsMerged.content) as Record<string, unknown>;
  assert.deepEqual(parsed.permissions, { allow: ['read'] });
  assert.deepEqual(parsed.attribution, { commit: '', pr: '', sessionUrl: false });

  const gitignoreMerged = mergeManagedFile(
    MANAGED_GITIGNORE_PATH,
    'dist/\nnode_modules/\n',
    partials[MANAGED_GITIGNORE_PATH],
    'yantai-core'
  );
  assert.equal(gitignoreMerged.action, 'update');
  assert.ok(gitignoreMerged.content.includes('dist/\nnode_modules/'));
  assert.ok(gitignoreMerged.content.includes(BRAND.managedBlockStart));
  assert.ok(gitignoreMerged.content.includes(BRAND.managedBlockEnd));

  // 验证旧版 .gitignore 受管块（仅含 /staging/* 与 !/staging/README.md）可原地升级并保留区块外自定义项。
  const legacyGitignore = `dist/\n${BRAND.managedBlockStart}\n/staging/*\n!/staging/README.md\n${BRAND.managedBlockEnd}\nbuild/\n`;
  const upgradedGitignore = mergeManagedFile(
    MANAGED_GITIGNORE_PATH,
    legacyGitignore,
    partials[MANAGED_GITIGNORE_PATH],
    'yantai-core'
  );
  assert.equal(upgradedGitignore.action, 'update');
  assert.ok(upgradedGitignore.content.includes('dist/\n'));
  assert.ok(upgradedGitignore.content.includes('\nbuild/\n'));
  assert.ok(upgradedGitignore.content.includes('/.config/\n/.worktrees/\n/staging/*\n!/staging/README.md'));

  const brokenBlock = `${BRAND.managedBlockStart}\n/staging/*\n`;
  assert.equal(
    mergeManagedFile(MANAGED_GITATTRIBUTES_PATH, brokenBlock, partials[MANAGED_GITATTRIBUTES_PATH], 'yantai-core')
      .action,
    'conflict'
  );
});

test('扩展区首次创建后永不覆盖', () => {
  const seeds = seedFiles('yantai-core');
  assert.equal(mergeManagedFile('PROJECT.md', null, seeds['PROJECT.md'], 'yantai-core').action, 'create');
  const existing = '# 我的自定义项目指南\n';
  const kept = mergeManagedFile('PROJECT.md', existing, seeds['PROJECT.md'], 'yantai-core');
  assert.deepEqual(kept, { action: 'keep', content: existing });
  const extKept = mergeManagedFile(
    `${BRAND.extDir}/labels.json`,
    '{"labels":[{"name":"area:ui","description":"界面"}]}\n',
    seeds[`${BRAND.extDir}/labels.json`],
    'yantai-core'
  );
  assert.equal(extKept.action, 'keep');
});

test('isForbiddenConsumerTemplatePath 准确识别组织继承模板路径与归一化变体', () => {
  const blocked = [
    '.github/ISSUE_TEMPLATE',
    '.github/ISSUE_TEMPLATE/bug.yml',
    '.github/issue_template/config.yml',
    './.github/ISSUE_TEMPLATE/task.md',
    '.github\\ISSUE_TEMPLATE\\feature.yml',
    '.github/ISSUE_TEMPLATE.md',
    'ISSUE_TEMPLATE.md',
    'issue_template',
    'issue_template/bug.yml',
    'docs/issue_template.md',
    'docs/issue_template',
    'docs/ISSUE_TEMPLATE/bug.yml',
    '.github/PULL_REQUEST_TEMPLATE.md',
    '.github/pull_request_template',
    '.github/PULL_REQUEST_TEMPLATE/release.md',
    'pull_request_template.md',
    'pull_request_template',
    'pull_request_template/release.md',
    'docs/PULL_REQUEST_TEMPLATE.md',
    'docs/pull_request_template',
    'docs/PULL_REQUEST_TEMPLATE/hotfix.md',
  ];
  for (const p of blocked) {
    assert.equal(isForbiddenConsumerTemplatePath(p), true, `应拦截模板路径：${p}`);
  }
  const allowed = [
    '.github/workflows/ci.yml',
    '.github/gov/GOVERNANCE.md',
    'docs/REQUIREMENTS.md',
    'src/issue_template.md',
    'README.md',
  ];
  for (const p of allowed) {
    assert.equal(isForbiddenConsumerTemplatePath(p), false, `不应误拦：${p}`);
  }
});

test('静态约束：packages/core 非测试源码禁止导入任何 node:* 模块', () => {
  const coreDir = join(process.cwd(), 'packages', 'core');
  const files = readdirSync(coreDir).filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'));
  assert.ok(files.length >= 5);
  for (const name of files) {
    const content = readFileSync(join(coreDir, name), 'utf8');
    assert.equal(/from\s+['"]node:/.test(content), false, `${name} 不得导入 node:* 模块`);
  }
});
