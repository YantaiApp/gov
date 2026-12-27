import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  BRAND,
  MANAGED_GITATTRIBUTES_BLOCK,
  MANAGED_GITIGNORE_BLOCK,
  MANAGED_SETTINGS_PATH,
  MANIFEST_PATH,
  buildM0OnboardingBlueprint,
  buildM0PatchBlueprint,
  desiredBaselineRuleset,
  desiredGovChecksRuleset,
  sha256Hex,
} from '../core/index.ts';
import {
  BoundedPaginationError,
  collectBoundedPages,
  computeAcceptanceDigest,
  computeIssueDigest,
  detectAiAttribution,
  evaluateGovernance,
  extractAutoReviewDigest,
  formatApprovalCommand,
  formatAutoReviewDigestMarker,
  formatCheckRunActionId,
  matchesAcceptanceDigest,
  parseApprovalComment,
  parseCheckRunActionId,
  parsePrIssueReferences,
  pickLatestCheckRun,
  shortAcceptanceDigest,
  validateCommitMessage,
  validateRequiredRepoChecks,
  type CheckRunSnapshot,
  type GovernanceContext,
  type GovernanceIO,
  type IssueSnapshot,
  type PrCommentEntry,
  type PrCommitEntry,
  type PrFileEntry,
  type PullRequestSnapshot,
  type RepoSnapshot,
} from './index.ts';

const ADMIN_APP_ID = 101;
const REVIEWER_APP_ID = 102;
const BASE_SHA = 'a'.repeat(40);
const HEAD_SHA = 'b'.repeat(40);
const AUTO_DIGEST = sha256Hex('auto-review-report-v1');

function compliantRulesets(repoName: string, includeGovChecks = true): unknown[] {
  const baseline = {
    ...desiredBaselineRuleset(),
    source_type: 'Repository',
    source: `${BRAND.orgName}/${repoName}`,
  };
  if (!includeGovChecks) return [baseline];
  const gov = {
    ...desiredGovChecksRuleset(ADMIN_APP_ID, REVIEWER_APP_ID),
    source_type: 'Repository',
    source: `${BRAND.orgName}/${repoName}`,
  };
  return [baseline, gov];
}

function makeFixture(overrides?: {
  repo?: Partial<RepoSnapshot>;
  pr?: Partial<PullRequestSnapshot>;
  files?: PrFileEntry[];
  commits?: PrCommitEntry[];
  issue?: Partial<IssueSnapshot> | null;
  blockers?: Array<{ number?: number; state?: string | null; inaccessible?: boolean }>;
  fileContents?: Record<string, string | null>;
  checkRuns?: CheckRunSnapshot[];
  comments?: PrCommentEntry[];
  revokedAt?: string | null;
  admins?: string[];
  rulesets?: unknown[];
  enforceGovChecksRuleset?: boolean;
}) {
  const repo: RepoSnapshot = {
    id: 5001,
    owner: BRAND.orgName,
    name: 'yantai-core',
    private: false,
    fork: false,
    archived: false,
    defaultBranch: 'main',
    objectFormat: 'sha256',
    ...overrides?.repo,
  };
  const pr: PullRequestSnapshot = {
    number: 12,
    state: 'open',
    draft: false,
    title: '新增核心模块',
    body: '本 PR 完成核心模块校验逻辑。\n\nRefs #7\n',
    baseRef: 'main',
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    authorLogin: 'alice',
    ...overrides?.pr,
  };
  const defaultIssue: IssueSnapshot = {
    repositoryId: 5001,
    number: 7,
    state: 'open',
    title: '实现核心模块',
    body: '实现并验证核心模块输入边界。\n\n- [ ] AC-1 核心模块边界校验通过单元与反向测试。\n',
    type: 'Feature',
    labels: ['governance'],
    milestone: { number: 1, title: 'M1 核心能力交付', state: 'open' },
    authorLogin: 'alice',
  };
  const issue = overrides && 'issue' in overrides ? (overrides.issue === null ? null : { ...defaultIssue, ...overrides.issue }) : defaultIssue;
  const files: PrFileEntry[] = overrides?.files ?? [{ filename: 'src/index.ts', status: 'modified' }];
  const commits: PrCommitEntry[] = overrides?.commits ?? [
    {
      sha: '1'.repeat(40),
      message: 'feat(core): 新增核心模块校验逻辑',
      verified: true,
      authorName: 'Alice',
      authorEmail: 'alice@example.com',
      authorLogin: 'alice',
      committerName: 'Alice',
      committerEmail: 'alice@example.com',
      committerLogin: 'alice',
    },
  ];
  const blockers = overrides?.blockers ?? [{ number: 3, state: 'closed' }];
  const checkRuns: CheckRunSnapshot[] = overrides?.checkRuns ?? [
    {
      name: BRAND.checkAutoReview,
      status: 'completed',
      conclusion: 'success',
      appId: REVIEWER_APP_ID,
      completedAt: '2026-12-25T10:00:00Z',
      outputSummary: `自动化审查已完成。\n${formatAutoReviewDigestMarker(AUTO_DIGEST)}`,
    },
  ];
  const admins = new Set(overrides?.admins ?? ['janssenkm']);
  const fileContents = overrides?.fileContents ?? {};
  const rulesets = overrides?.rulesets ?? compliantRulesets(repo.name);
  let comments = overrides?.comments ?? [];
  let revokedAt = overrides?.revokedAt ?? null;
  let currentPr = pr;
  let currentIssue = issue;
  let currentRulesets = rulesets;

  const pageSlice = <T,>(arr: readonly T[], page: number, perPage: number) =>
    arr.slice((page - 1) * perPage, page * perPage);

  const io: GovernanceIO = {
    getRulesets: async () => currentRulesets,
    getPullRequest: async () => currentPr,
    listPullFiles: async (_r, _n, page, perPage) => pageSlice(files, page, perPage),
    listPullCommits: async (_r, _n, page, perPage) => pageSlice(commits, page, perPage),
    getIssue: async () => currentIssue,
    listBlockedBy: async (_o, _r, _n, page, perPage) => pageSlice(blockers, page, perPage),
    getFileContent: async (_o, _r, path) => (Object.hasOwn(fileContents, path) ? fileContents[path] : null),
    listCheckRuns: async () => checkRuns,
    listPullComments: async (_r, _n, page, perPage) => pageSlice(comments, page, perPage),
    getRevokedAt: async () => revokedAt,
    isActiveOrgAdmin: async (login) => admins.has(login),
  };

  const ctx: GovernanceContext = {
    repo,
    prNumber: pr.number,
    adminAppId: ADMIN_APP_ID,
    reviewerAppId: REVIEWER_APP_ID,
    enforceGovChecksRuleset: overrides?.enforceGovChecksRuleset ?? true,
  };

  return {
    ctx,
    io,
    repo,
    pr,
    issue,
    setPr: (next: PullRequestSnapshot) => { currentPr = next; },
    setIssue: (next: IssueSnapshot | null) => { currentIssue = next; },
    setRulesets: (next: unknown[]) => { currentRulesets = next; },
    setComments: (next: PrCommentEntry[]) => { comments = next; },
    setRevokedAt: (next: string | null) => { revokedAt = next; },
    setAdmins: (next: string[]) => {
      admins.clear();
      for (const a of next) admins.add(a);
    },
    expectedDigest(closesIssue = false, overrideIssueRepoId?: number) {
      assert.ok(issue);
      const issueDigest = computeIssueDigest({
        title: issue.title,
        body: issue.body,
        state: issue.state,
        type: issue.type,
        labels: issue.labels,
      });
      return computeAcceptanceDigest({
        repositoryId: repo.id,
        issueRepositoryId: overrideIssueRepoId ?? issue.repositoryId,
        issueNumber: issue.number,
        prNumber: pr.number,
        baseSha: pr.baseSha,
        headSha: pr.headSha,
        issueDigest,
        autoReviewDigest: AUTO_DIGEST,
        closesIssue,
      });
    },
  };
}

test('静态约束：packages/checks 非测试源码禁止导入任何 node:* 模块', () => {
  const dir = join(process.cwd(), 'packages', 'checks');
  const files = readdirSync(dir).filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'));
  assert.ok(files.length >= 4);
  for (const name of files) {
    const content = readFileSync(join(dir, name), 'utf8');
    assert.equal(/from\s+['"]node:/.test(content), false, `${name} 不得导入 node:* 模块`);
  }
});

test('AI 署名检测拦截变形绕过并放行合法 GitHub App 机器人', () => {
  assert.equal(detectAiAttribution({ text: 'Co-authored-by: Claude <noreply@anthropic.com>' }).length > 0, true);
  assert.equal(detectAiAttribution({ text: 'Co-authored-by: С\u200blаudе <a@b.com>' }).length > 0, true);
  assert.equal(detectAiAttribution({ text: 'Generated with G\u200bemini' }).length > 0, true);
  assert.equal(detectAiAttribution({ authorLogin: 'claude[bot]' }).length > 0, true);
  assert.equal(detectAiAttribution({ authorLogin: 'copilot-swe-agent[bot]' }).length > 0, true);
  assert.equal(
    detectAiAttribution({
      authorName: 'dependabot[bot]',
      authorEmail: '49699333+dependabot[bot]@users.noreply.github.com',
      authorLogin: 'dependabot[bot]',
      text: 'chore(deps-dev): bump typescript from 5.9.3 to 7.1.2',
    }).length,
    0
  );
  assert.equal(
    detectAiAttribution({
      authorName: 'yantai-writer[bot]',
      authorEmail: '12345+yantai-writer[bot]@users.noreply.github.com',
      authorLogin: 'yantai-writer[bot]',
      text: 'chore(gov): 同步受管治理基线',
    }).length,
    0
  );
});

test('提交信息校验支持 dependabot[bot] 英文豁免并拦截普通英文提交与关闭指令', () => {
  assert.equal(validateCommitMessage('feat(checks): 实现检查引擎').ok, true);
  assert.equal(validateCommitMessage('feat(checks): add check engine').ok, false);
  assert.equal(
    validateCommitMessage('chore(deps-dev): bump typescript from 5.9.3 to 7.1.2', 'dependabot[bot]').ok,
    true
  );
  assert.equal(validateCommitMessage('fix(core): 修复缺陷 Closes #5').ok, false);
  assert.equal(validateCommitMessage('fix(core): 修复缺陷\n\nFixes YantaiApp/gov#5').ok, false);
});

test('PR 主引用解析校验唯一性、跨仓与关闭指令防泄漏', () => {
  const ok = parsePrIssueReferences('新增功能', '说明。\n\n```md\nCloses #99\n```\n\nRefs #7\n', BRAND.orgName, 'yantai-core');
  assert.equal(ok.ok, true);
  assert.equal(ok.primary?.mode, 'Refs');
  assert.equal(ok.primary?.number, 7);

  const cross = parsePrIssueReferences('同步', 'Refs YantaiApp/gov#12', BRAND.orgName, 'yantai-core');
  assert.equal(cross.ok, true);
  assert.equal(cross.primary?.repo, 'gov');

  assert.equal(parsePrIssueReferences('修复', '无引用', BRAND.orgName, 'yantai-core').ok, false);
  assert.equal(parsePrIssueReferences('修复', 'Refs #1\nRefs #2', BRAND.orgName, 'yantai-core').ok, false);
  assert.equal(parsePrIssueReferences('修复 Closes #7', 'Refs #7', BRAND.orgName, 'yantai-core').ok, false);
  assert.equal(parsePrIssueReferences('修复', '补充说明 Fixes #8\n\nRefs #7', BRAND.orgName, 'yantai-core').ok, false);
  assert.equal(parsePrIssueReferences('跨组织', 'Refs OtherOrg/repo#1', BRAND.orgName, 'yantai-core').ok, false);
});

test('证据摘要标记与审批指令解析', () => {
  const marker = formatAutoReviewDigestMarker(AUTO_DIGEST);
  assert.equal(extractAutoReviewDigest(`正文\n${marker}`), AUTO_DIGEST);
  assert.equal(extractAutoReviewDigest(`${marker}\n${formatAutoReviewDigestMarker(sha256Hex('other'))}`), null);
  assert.equal(extractAutoReviewDigest('无标记'), null);

  assert.deepEqual(parseApprovalComment(`/yantai approve ${AUTO_DIGEST}`), {
    kind: 'approve',
    closesIssue: false,
    digest: AUTO_DIGEST,
  });
  assert.deepEqual(parseApprovalComment(`/yantai approve-close ${AUTO_DIGEST}`), {
    kind: 'approve-close',
    closesIssue: true,
    digest: AUTO_DIGEST,
  });
  const short = shortAcceptanceDigest(AUTO_DIGEST);
  assert.equal(short.length, 12);
  assert.equal(matchesAcceptanceDigest(short, AUTO_DIGEST), true);
  assert.equal(matchesAcceptanceDigest(AUTO_DIGEST, AUTO_DIGEST), true);
  assert.equal(matchesAcceptanceDigest('000000000000', AUTO_DIGEST), false);
  assert.deepEqual(
    parseApprovalComment(`已核对改动与测试，同意合并。\n\n/yantai approve-close ${short}  \t\n`),
    { kind: 'approve-close', closesIssue: true, digest: short }
  );
  assert.deepEqual(parseApprovalComment('/yantai revoke'), { kind: 'revoke' });
  assert.equal(parseApprovalComment(`/yantai approve ${AUTO_DIGEST}\n多余文字`), null);
  assert.equal(parseApprovalComment(`\`\`\`\n/yantai approve ${short}\n\`\`\``), null);
  assert.equal(parseApprovalComment(`~~~\n/yantai approve ${short}\n~~~`), null);
  assert.equal(parseApprovalComment(`说明文字\n\n    /yantai approve ${short}`), null);
  assert.equal(parseApprovalComment(`说明文字\n\n\t/yantai approve ${short}`), null);
  assert.equal(parseApprovalComment(` /yantai approve ${short}`), null);
  assert.equal(parseApprovalComment(`<!-- /yantai approve ${short} -->`), null);
  assert.equal(parseApprovalComment(`<!-- 备注 -->\n/yantai approve ${short}`), null);
  assert.equal(parseApprovalComment(`/yantai approve ${short}\n/yantai revoke`), null);

  const actionId = formatCheckRunActionId(true, AUTO_DIGEST);
  assert.ok(actionId.length <= 20);
  assert.deepEqual(parseCheckRunActionId(actionId), {
    closesIssue: true,
    digestPrefix: AUTO_DIGEST.slice(0, 16),
  });
  assert.equal(parseCheckRunActionId('bad-id'), null);
});

test('Check Run 原生按钮审批校验：管理员通过、非管理员/过期 SHA/模式错配/撤销拦截', async () => {
  const f = makeFixture();
  const digest = f.expectedDigest(false);
  const okId = formatCheckRunActionId(false, digest);

  const ok = await evaluateGovernance(
    {
      ...f.ctx,
      buttonApproval: {
        actorLogin: 'janssenkm',
        actionIdentifier: okId,
        headSha: HEAD_SHA,
        timestamp: '2026-12-25T10:10:00Z',
      },
    },
    f.io
  );
  assert.equal(ok.status, 'approved');
  assert.equal(ok.approved, true);
  assert.equal(ok.approverLogin, 'janssenkm');
  assert.equal(ok.approvalCommentId, null);

  // 非管理员点击拦截。
  const nonAdmin = await evaluateGovernance(
    {
      ...f.ctx,
      buttonApproval: {
        actorLogin: 'outsider',
        actionIdentifier: okId,
        headSha: HEAD_SHA,
        timestamp: '2026-12-25T10:10:00Z',
      },
    },
    f.io
  );
  assert.equal(nonAdmin.status, 'awaiting-human');
  assert.equal(nonAdmin.violations.some((v) => v.code === 'button-not-admin'), true);

  // 过期 headSha 与模式错配拦截。
  const stale = await evaluateGovernance(
    {
      ...f.ctx,
      buttonApproval: {
        actorLogin: 'janssenkm',
        actionIdentifier: okId,
        headSha: 'f'.repeat(40),
        timestamp: '2026-12-25T10:10:00Z',
      },
    },
    f.io
  );
  assert.equal(stale.status, 'awaiting-human');
  assert.equal(stale.violations.some((v) => v.code === 'button-head-mismatch'), true);

  const wrongMode = await evaluateGovernance(
    {
      ...f.ctx,
      buttonApproval: {
        actorLogin: 'janssenkm',
        actionIdentifier: formatCheckRunActionId(true, digest),
        headSha: HEAD_SHA,
        timestamp: '2026-12-25T10:10:00Z',
      },
    },
    f.io
  );
  assert.equal(wrongMode.status, 'awaiting-human');
  assert.equal(wrongMode.violations.some((v) => v.code === 'button-mode-mismatch'), true);

  // 撤销时间晚于或等于点击时间时拦截。
  f.setRevokedAt('2026-12-25T10:10:00Z');
  const revoked = await evaluateGovernance(
    {
      ...f.ctx,
      buttonApproval: {
        actorLogin: 'janssenkm',
        actionIdentifier: okId,
        headSha: HEAD_SHA,
        timestamp: '2026-12-25T10:10:00Z',
      },
    },
    f.io
  );
  assert.equal(revoked.status, 'awaiting-human');
  assert.equal(revoked.violations.some((v) => v.code === 'button-revoked'), true);
});

test('有界分页精确验证 300/301、100/101 与 200/201 边界', async () => {
  const makeFetcher = (total: number) => async (page: number, perPage: number) => {
    const start = (page - 1) * perPage;
    if (start >= total) return [];
    const end = Math.min(start + perPage, total);
    return Array.from({ length: end - start }, (_, idx) => start + idx);
  };

  assert.equal((await collectBoundedPages(makeFetcher(300), 300, '文件')).length, 300);
  await assert.rejects(() => collectBoundedPages(makeFetcher(301), 300, '文件'), BoundedPaginationError);

  assert.equal((await collectBoundedPages(makeFetcher(100), 100, '提交')).length, 100);
  await assert.rejects(() => collectBoundedPages(makeFetcher(101), 100, '提交'), BoundedPaginationError);

  assert.equal((await collectBoundedPages(makeFetcher(200), 200, '评论')).length, 200);
  await assert.rejects(() => collectBoundedPages(makeFetcher(201), 200, '评论'), BoundedPaginationError);
});

test('全链路正例：Refs 与 Closes 均通过前置检查、本地审查门禁、人工审批与 TOCTOU', async () => {
  const f = makeFixture();
  const digest = f.expectedDigest(false);

  // 未审批时应处于 awaiting-human 并产出精确命令。
  const waiting = await evaluateGovernance(f.ctx, f.io);
  assert.equal(waiting.status, 'awaiting-human');
  assert.equal(waiting.readyForHuman, true);
  assert.equal(waiting.approved, false);
  assert.equal(waiting.expectedCommand, formatApprovalCommand(false, digest));

  // 管理员发表未编辑审批评论后应通过。
  f.setComments([
    {
      id: 1,
      authorLogin: 'janssenkm',
      body: `/yantai approve ${digest}`,
      createdAt: '2026-12-25T10:05:00Z',
      updatedAt: '2026-12-25T10:05:00Z',
    },
  ]);
  const approved = await evaluateGovernance(f.ctx, f.io);
  assert.equal(approved.status, 'approved');
  assert.equal(approved.approved, true);
  assert.equal(approved.approverLogin, 'janssenkm');

  // Closes 模式与跨仓引用同样支持。
  const fClose = makeFixture({
    pr: { body: '完成跨仓收口。\n\nCloses YantaiApp/gov#7\n' },
    issue: { repositoryId: 9001 },
  });
  const closeDigest = fClose.expectedDigest(true, 9001);
  fClose.setComments([
    {
      id: 2,
      authorLogin: 'janssenkm',
      body: `/yantai approve-close ${closeDigest}`,
      createdAt: '2026-12-25T10:10:00Z',
      updatedAt: '2026-12-25T10:10:00Z',
    },
  ]);
  const closedOk = await evaluateGovernance(fClose.ctx, fClose.io);
  assert.equal(closedOk.status, 'approved');
  assert.equal(closedOk.issueRef?.closesIssue, true);
});

test('仓库前提、PR 状态与未签名提交阻断', async () => {
  const priv = makeFixture({ repo: { private: true } });
  assert.equal((await evaluateGovernance(priv.ctx, priv.io)).violations[0].code, 'private-repo');

  const sha1 = makeFixture({ repo: { objectFormat: 'sha1' } });
  assert.equal((await evaluateGovernance(sha1.ctx, sha1.io)).violations[0].code, 'invalid-object-format');

  const draft = makeFixture({ pr: { draft: true } });
  assert.equal((await evaluateGovernance(draft.ctx, draft.io)).violations[0].code, 'pr-draft');

  const unsigned = makeFixture({
    commits: [
      {
        sha: '2'.repeat(40),
        message: 'feat(core): 新增逻辑',
        verified: false,
        authorLogin: 'alice',
      },
    ],
  });
  const res = await evaluateGovernance(unsigned.ctx, unsigned.io);
  assert.equal(res.status, 'blocked');
  assert.equal(res.violations.some((v) => v.code === 'unsigned-commit'), true);
});

test('主 Issue 类型、subtype 派生一致性与阻塞依赖拦截', async () => {
  const closedIssue = makeFixture({ issue: { state: 'closed' } });
  assert.equal((await evaluateGovernance(closedIssue.ctx, closedIssue.io)).violations[0].code, 'issue-closed');

  const noType = makeFixture({ issue: { type: null } });
  assert.equal((await evaluateGovernance(noType.ctx, noType.io)).violations[0].code, 'issue-invalid-type');

  const mismatchSubtype = makeFixture({
    issue: { type: 'Task', labels: ['subtype:security-fix'] },
    fileContents: {
      '.github/gov-ext/issue-types.json': JSON.stringify({
        subtypes: [{ name: 'security-fix', extends: 'Bug', description: '安全缺陷修复' }],
      }),
    },
  });
  const mmRes = await evaluateGovernance(mismatchSubtype.ctx, mismatchSubtype.io);
  assert.equal(mmRes.violations.some((v) => v.code === 'subtype-type-mismatch'), true);

  const okSubtype = makeFixture({
    issue: { type: 'Bug', labels: ['subtype:security-fix'] },
    fileContents: {
      '.github/gov-ext/issue-types.json': JSON.stringify({
        subtypes: [{ name: 'security-fix', extends: 'Bug', description: '安全缺陷修复' }],
      }),
    },
  });
  assert.equal((await evaluateGovernance(okSubtype.ctx, okSubtype.io)).status, 'awaiting-human');

  const openBlocker = makeFixture({ blockers: [{ number: 2, state: 'open' }] });
  assert.equal((await evaluateGovernance(openBlocker.ctx, openBlocker.io)).violations[0].code, 'open-blocker');

  const hiddenBlocker = makeFixture({ blockers: [{ inaccessible: true }] });
  assert.equal((await evaluateGovernance(hiddenBlocker.ctx, hiddenBlocker.io)).violations[0].code, 'inaccessible-blocker');
});

test('受管文件保护与局部受管区块校验', async () => {
  const unauth = makeFixture({ files: [{ filename: 'AGENTS.md', status: 'modified' }] });
  const unauthRes = await evaluateGovernance(unauth.ctx, unauth.io);
  assert.equal(unauthRes.violations.some((v) => v.code === 'managed-file-unauthorized'), true);

  const writerOk = makeFixture({
    pr: { authorLogin: `${BRAND.appSlugs.writer}[bot]` },
    files: [
      { filename: 'AGENTS.md', status: 'modified' },
      { filename: MANIFEST_PATH, status: 'modified' },
    ],
    fileContents: {
      [MANIFEST_PATH]: JSON.stringify({
        version: BRAND.managedBaselineVersion,
        repository: `${BRAND.orgName}/yantai-core`,
        files: {},
      }),
    },
  });
  assert.equal((await evaluateGovernance(writerOk.ctx, writerOk.io)).status, 'awaiting-human');

  const gitignoreOutside = makeFixture({
    files: [{ filename: '.gitignore', status: 'modified' }],
    fileContents: {
      '.gitignore': `dist/\n${MANAGED_GITIGNORE_BLOCK}\nnode_modules/\n`,
    },
  });
  assert.equal((await evaluateGovernance(gitignoreOutside.ctx, gitignoreOutside.io)).status, 'awaiting-human');

  const gitignoreTampered = makeFixture({
    files: [{ filename: '.gitignore', status: 'modified' }],
    fileContents: {
      '.gitignore': `${BRAND.managedBlockStart}\n/other/\n${BRAND.managedBlockEnd}\n`,
    },
  });
  assert.equal(
    (await evaluateGovernance(gitignoreTampered.ctx, gitignoreTampered.io)).violations[0].code,
    'partial-managed-tampered'
  );

  const settingsBad = makeFixture({
    files: [{ filename: MANAGED_SETTINGS_PATH, status: 'modified' }],
    fileContents: {
      [MANAGED_SETTINGS_PATH]: JSON.stringify({ attribution: { commit: 'AI', pr: '', sessionUrl: false } }),
    },
  });
  assert.equal(
    (await evaluateGovernance(settingsBad.ctx, settingsBad.io)).violations[0].code,
    'partial-managed-tampered'
  );

  const gitattrOk = makeFixture({
    files: [{ filename: '.gitattributes', status: 'modified' }],
    fileContents: {
      '.gitattributes': `${MANAGED_GITATTRIBUTES_BLOCK}\n*.png binary\n`,
    },
  });
  assert.equal((await evaluateGovernance(gitattrOk.ctx, gitattrOk.io)).status, 'awaiting-human');

  const badExt = makeFixture({
    files: [{ filename: '.github/gov-ext/labels.json', status: 'modified' }],
    fileContents: {
      '.github/gov-ext/labels.json': '{"labels":[{"name":"bad-prefix","description":"非法标签"}]}',
    },
  });
  assert.equal((await evaluateGovernance(badExt.ctx, badExt.io)).violations[0].code, 'invalid-ext-schema');

  // 非 .github 仓库新增、修改或重命名至组织继承模板路径均阻断；删除误建文件与 .github 本仓维护放行。
  for (const entry of [
    { filename: '.github/ISSUE_TEMPLATE/bug.yml', status: 'added' },
    { filename: '.github/PULL_REQUEST_TEMPLATE.md', status: 'modified' },
    { filename: '.github/PULL_REQUEST_TEMPLATE/custom.md', previousFilename: 'docs/custom.md', status: 'renamed' },
  ]) {
    const blockedTpl = makeFixture({ files: [entry] });
    const tplRes = await evaluateGovernance(blockedTpl.ctx, blockedTpl.io);
    assert.equal(tplRes.status, 'blocked');
    assert.equal(tplRes.violations.some((v) => v.code === 'org-template-override-forbidden'), true);
  }
  const writerBlockedTpl = makeFixture({
    pr: { authorLogin: `${BRAND.appSlugs.writer}[bot]` },
    files: [{ filename: '.github/ISSUE_TEMPLATE/task.yml', status: 'added' }],
  });
  assert.equal(
    (await evaluateGovernance(writerBlockedTpl.ctx, writerBlockedTpl.io)).violations.some(
      (v) => v.code === 'org-template-override-forbidden'
    ),
    true
  );
  const deleteTplOk = makeFixture({
    files: [{ filename: '.github/ISSUE_TEMPLATE/legacy.yml', status: 'removed' }],
  });
  assert.equal((await evaluateGovernance(deleteTplOk.ctx, deleteTplOk.io)).status, 'awaiting-human');
  const orgDefaultsOk = makeFixture({
    repo: { name: BRAND.orgDefaultsRepo },
    files: [{ filename: '.github/ISSUE_TEMPLATE/task.yml', status: 'modified' }],
  });
  assert.equal((await evaluateGovernance(orgDefaultsOk.ctx, orgDefaultsOk.io)).status, 'awaiting-human');
});

test('本地审查门禁：未提交、不通过或缺摘要时严禁推进至人工确认', async () => {
  const pending = makeFixture({
    checkRuns: [{ name: BRAND.checkAutoReview, status: 'in_progress', conclusion: null, appId: REVIEWER_APP_ID }],
  });
  const pendingRes = await evaluateGovernance(pending.ctx, pending.io);
  assert.equal(pendingRes.status, 'blocked');
  assert.equal(pendingRes.stage, 'awaiting-auto-review');
  assert.equal(pendingRes.readyForHuman, false);
  assert.equal(pendingRes.expectedCommand, null);

  const failed = makeFixture({
    checkRuns: [
      {
        name: BRAND.checkAutoReview,
        status: 'completed',
        conclusion: 'failure',
        appId: REVIEWER_APP_ID,
        completedAt: '2026-12-25T10:00:00Z',
        outputSummary: formatAutoReviewDigestMarker(AUTO_DIGEST),
      },
    ],
  });
  assert.equal((await evaluateGovernance(failed.ctx, failed.io)).stage, 'awaiting-auto-review');

  const noDigest = makeFixture({
    checkRuns: [
      {
        name: BRAND.checkAutoReview,
        status: 'completed',
        conclusion: 'success',
        appId: REVIEWER_APP_ID,
        completedAt: '2026-12-25T10:00:00Z',
        outputSummary: '审查完成但缺少摘要标记',
      },
    ],
  });
  assert.equal((await evaluateGovernance(noDigest.ctx, noDigest.io)).violations[0].code, 'auto-review-digest-missing');
});

test('审批评论编辑、非管理员、同秒撤销与模式错配拦截', async () => {
  const f = makeFixture();
  const digest = f.expectedDigest(false);

  // 被编辑的评论无效。
  f.setComments([
    {
      id: 1,
      authorLogin: 'janssenkm',
      body: `/yantai approve ${digest}`,
      createdAt: '2026-12-25T10:05:00Z',
      updatedAt: '2026-12-25T10:05:01Z',
    },
  ]);
  let res = await evaluateGovernance(f.ctx, f.io);
  assert.equal(res.status, 'awaiting-human');
  assert.equal(res.violations[0].code, 'approval-comment-edited');

  // 非管理员评论无效。
  f.setComments([
    {
      id: 2,
      authorLogin: 'external-user',
      body: `/yantai approve ${digest}`,
      createdAt: '2026-12-25T10:05:00Z',
      updatedAt: '2026-12-25T10:05:00Z',
    },
  ]);
  res = await evaluateGovernance(f.ctx, f.io);
  assert.equal(res.status, 'awaiting-human');
  assert.equal(res.violations[0].code, 'approval-not-admin');

  // 同秒撤销无效（approvedAt === revokedAt）。
  f.setRevokedAt('2026-12-25T10:05:00Z');
  f.setComments([
    {
      id: 3,
      authorLogin: 'janssenkm',
      body: `/yantai approve ${digest}`,
      createdAt: '2026-12-25T10:05:00Z',
      updatedAt: '2026-12-25T10:05:00Z',
    },
  ]);
  res = await evaluateGovernance(f.ctx, f.io);
  assert.equal(res.status, 'awaiting-human');
  assert.equal(res.violations[0].code, 'approval-revoked');

  // 严格晚于撤销时间才放行。
  f.setComments([
    {
      id: 4,
      authorLogin: 'janssenkm',
      body: `/yantai approve ${digest}`,
      createdAt: '2026-12-25T10:05:01Z',
      updatedAt: '2026-12-25T10:05:01Z',
    },
  ]);
  res = await evaluateGovernance(f.ctx, f.io);
  assert.equal(res.status, 'approved');

  // approve-close 不能用于 Refs 模式。
  f.setComments([
    {
      id: 5,
      authorLogin: 'janssenkm',
      body: `/yantai approve-close ${digest}`,
      createdAt: '2026-12-25T10:06:00Z',
      updatedAt: '2026-12-25T10:06:00Z',
    },
  ]);
  res = await evaluateGovernance(f.ctx, f.io);
  assert.equal(res.status, 'awaiting-human');
  assert.equal(res.violations[0].code, 'approval-mode-mismatch');
});

test('TOCTOU 二次回读拦截并发变更', async () => {
  const f = makeFixture();
  const digest = f.expectedDigest(false);
  f.setComments([
    {
      id: 1,
      authorLogin: 'janssenkm',
      body: `/yantai approve ${digest}`,
      createdAt: '2026-12-25T10:05:00Z',
      updatedAt: '2026-12-25T10:05:00Z',
    },
  ]);

  let prReads = 0;
  const driftIo: GovernanceIO = {
    ...f.io,
    getPullRequest: async (repo, num) => {
      prReads++;
      const current = await f.io.getPullRequest(repo, num);
      return prReads === 2 ? { ...current, headSha: 'c'.repeat(40) } : current;
    },
  };
  const driftRes = await evaluateGovernance(f.ctx, driftIo);
  assert.equal(driftRes.status, 'blocked');
  assert.equal(driftRes.stage, 'toctou-drift');
  assert.equal(driftRes.violations.some((v) => v.code === 'toctou-pr-drift'), true);

  let revReads = 0;
  const revokeDriftIo: GovernanceIO = {
    ...f.io,
    getRevokedAt: async () => {
      revReads++;
      return revReads === 2 ? '2026-12-25T10:05:00Z' : null;
    },
  };
  const revRes = await evaluateGovernance(f.ctx, revokeDriftIo);
  assert.equal(revRes.status, 'blocked');
  assert.equal(revRes.stage, 'toctou-drift');
  assert.equal(revRes.violations.some((v) => v.code === 'toctou-revoked'), true);

  let rulesetReads = 0;
  const rulesetDriftIo: GovernanceIO = {
    ...f.io,
    getRulesets: async (repo) => {
      rulesetReads++;
      return rulesetReads === 2 ? [] : f.io.getRulesets(repo);
    },
  };
  const rsRes = await evaluateGovernance(f.ctx, rulesetDriftIo);
  assert.equal(rsRes.status, 'blocked');
  assert.equal(rsRes.stage, 'toctou-drift');
  assert.equal(rsRes.violations.some((v) => v.code === 'toctou-ruleset-drift'), true);

  // TOCTOU 回读发现主 Issue 里程碑被移除或关闭（未改正文/标签时仍须拦截）。
  let issueReads = 0;
  const milestoneRemovedIo: GovernanceIO = {
    ...f.io,
    getIssue: async (o, r, n) => {
      issueReads++;
      const current = await f.io.getIssue(o, r, n);
      if (!current) return null;
      return issueReads === 2 ? { ...current, milestone: null } : current;
    },
  };
  const msRes = await evaluateGovernance(f.ctx, milestoneRemovedIo);
  assert.equal(msRes.status, 'blocked');
  assert.equal(msRes.stage, 'toctou-drift');
  assert.equal(msRes.violations.some((v) => v.code === 'toctou-issue-missing-milestone'), true);

  let closedMsReads = 0;
  const milestoneClosedIo: GovernanceIO = {
    ...f.io,
    getIssue: async (o, r, n) => {
      closedMsReads++;
      const current = await f.io.getIssue(o, r, n);
      if (!current) return null;
      return closedMsReads === 2
        ? { ...current, milestone: { number: 1, title: 'M1 核心能力交付', state: 'closed' } }
        : current;
    },
  };
  const closedMsRes = await evaluateGovernance(f.ctx, milestoneClosedIo);
  assert.equal(closedMsRes.status, 'blocked');
  assert.equal(closedMsRes.stage, 'toctou-drift');
  assert.equal(closedMsRes.violations.some((v) => v.code === 'toctou-issue-closed-milestone'), true);
});

test('规划门禁（#56）：AC-<N> 不补零、开放里程碑、跨仓判定、最小豁免与蓝图单天然通过', async () => {
  // 1. 缺 AC 阻断
  const missingAc = makeFixture({
    issue: { body: '仅文字说明验收标准，未提供结构化 AC 条目。' },
  });
  const missingAcRes = await evaluateGovernance(missingAc.ctx, missingAc.io);
  assert.equal(missingAcRes.status, 'blocked');
  assert.equal(missingAcRes.violations.some((v) => v.code === 'issue-missing-ac'), true);

  // 2. 补零 AC-01、零编号 AC-0、畸形 AC-1a、缩进/嵌套任务列表、代码块（围栏/缩进/Tab）及 HTML 注释内伪 AC 均阻断
  for (const body of [
    '- [ ] AC-01 补零编号不得通过',
    '- [ ] AC-0 零编号不得通过',
    '- [ ] AC-1a 非法后缀不得通过',
    '- [ ] AC-1-2 非法连字符后缀不得通过',
    'AC-1 缺少任务列表勾选框',
    '* [ ] AC-1 非横线列表项',
    '  - [ ] AC-3 缩进 2 空格的任务列表不作顶层 AC',
    '- 交付清单\n  - [ ] AC-4 嵌套子列表不作机器验收条目',
    '- 交付清单\n  - 子分组\n    - [x] AC-5 深层嵌套不作机器验收条目',
    '```md\n- [ ] AC-1 代码围栏中的示例不作数\n```',
    '~~~\n- [x] AC-2 波浪围栏中的示例不作数\n~~~',
    '    - [ ] AC-1 四空格缩进代码块不作数',
    '\t- [ ] AC-1 Tab 缩进代码块不作数',
    '说明段落\n\n    - [ ] AC-1 段落后缩进代码块不作数',
    '<!-- - [ ] AC-1 单行注释内不作数 -->',
    '<!--\n- [ ] AC-1 多行注释内不作数\n-->',
    '<!-- 备注 -->- [ ] AC-1 注释同行拼接不得冒充行首列表',
  ]) {
    const badAc = makeFixture({ issue: { body } });
    const badAcRes = await evaluateGovernance(badAc.ctx, badAc.io);
    assert.equal(badAcRes.status, 'blocked', `应拦截非法 AC 正文：${body}`);
    assert.equal(badAcRes.violations.some((v) => v.code === 'issue-missing-ac'), true, `应返回 issue-missing-ac：${body}`);
  }

  // 3. 无前导缩进的顶层合法 - [ ] AC-1、- [x] AC-10、中文标点结尾及注释/缩进代码块后的真实 AC 均通过
  for (const body of [
    '- [ ] AC-1 交付目标已完成',
    '- [x] AC-10 已核验两位数正整数编号',
    '- [X] AC-2：支持大写勾选框与中文冒号',
    '<!-- 多行注释\n- [ ] AC-99 忽略\n-->\n- [ ] AC-6 注释外真实条目',
    '    <!-- 未闭合注释在缩进代码块中\n\n- [ ] AC-7 代码块外真实条目',
  ]) {
    const okAc = makeFixture({ issue: { body } });
    const okAcRes = await evaluateGovernance(okAc.ctx, okAc.io);
    assert.equal(okAcRes.status, 'awaiting-human', `合法 AC 应放行至等待人工确认：${body}`);
  }

  // 4. 缺失里程碑阻断；关联已关闭里程碑阻断
  const noMilestone = makeFixture({ issue: { milestone: null } });
  const noMsRes = await evaluateGovernance(noMilestone.ctx, noMilestone.io);
  assert.equal(noMsRes.status, 'blocked');
  assert.equal(noMsRes.violations.some((v) => v.code === 'issue-missing-milestone'), true);

  const undefinedMilestone = makeFixture({ issue: { milestone: undefined } });
  const undefMsRes = await evaluateGovernance(undefinedMilestone.ctx, undefinedMilestone.io);
  assert.equal(undefMsRes.status, 'blocked');
  assert.equal(undefMsRes.violations.some((v) => v.code === 'issue-missing-milestone'), true);

  const closedMilestone = makeFixture({
    issue: { milestone: { number: 2, title: 'M2 已收官', state: 'closed' } },
  });
  const closedMsRes = await evaluateGovernance(closedMilestone.ctx, closedMilestone.io);
  assert.equal(closedMsRes.status, 'blocked');
  assert.equal(closedMsRes.violations.some((v) => v.code === 'issue-closed-milestone'), true);

  // 5. 跨仓主 Issue 按主 Issue 所在仓的开放里程碑与 AC 判定
  const crossOk = makeFixture({
    pr: { body: '跨仓协作。\n\nRefs YantaiApp/gov#56\n' },
    issue: {
      repositoryId: 9001,
      number: 56,
      body: '跨仓规划任务。\n\n- [ ] AC-1 跨仓主 Issue 自身里程碑开放。\n',
      milestone: { number: 6, title: 'M4 治理可靠性修正与消费仓验收', state: 'open' },
    },
  });
  assert.equal((await evaluateGovernance(crossOk.ctx, crossOk.io)).status, 'awaiting-human');

  const crossClosedMs = makeFixture({
    pr: { body: '跨仓协作。\n\nRefs YantaiApp/gov#56\n' },
    issue: {
      repositoryId: 9001,
      number: 56,
      body: '跨仓规划任务。\n\n- [ ] AC-1 跨仓主 Issue 自身里程碑已关闭。\n',
      milestone: { number: 5, title: 'M3 已完成', state: 'closed' },
    },
  });
  const crossClosedRes = await evaluateGovernance(crossClosedMs.ctx, crossClosedMs.io);
  assert.equal(crossClosedRes.status, 'blocked');
  assert.equal(crossClosedRes.violations.some((v) => v.code === 'issue-closed-milestone'), true);

  // 6. 豁免 1：带 dependencies 标签的依赖升级维护单
  const depsExempt = makeFixture({
    issue: {
      title: '升级依赖版本',
      body: '例行 Dependabot 依赖维护单。',
      labels: ['dependencies'],
      milestone: null,
      authorLogin: 'dependabot[bot]',
    },
  });
  assert.equal((await evaluateGovernance(depsExempt.ctx, depsExempt.io)).status, 'awaiting-human');

  // 7. 豁免 2：yantai-admin[bot] 创建的 [投递异常] / [配置漂移] 自动运维告警单豁免；
  // 普通用户伪造标题或缺失 authorLogin 严禁绕过；admin bot 非告警标题仍须满足 AC 与开放里程碑。
  for (const title of ['[投递异常] YantaiApp/yantai-core', '[配置漂移] YantaiApp/yantai-core']) {
    const validAlert = makeFixture({
      issue: {
        title,
        body: '自动化巡检产生的脱敏告警单。',
        labels: ['governance'],
        milestone: null,
        authorLogin: `${BRAND.appSlugs.admin}[bot]`,
      },
    });
    assert.equal((await evaluateGovernance(validAlert.ctx, validAlert.io)).status, 'awaiting-human', `合法告警单应豁免：${title}`);

    const forgedAlert = makeFixture({
      issue: {
        title,
        body: '企图伪造标题绕过规划门禁。',
        labels: ['governance'],
        milestone: null,
        authorLogin: 'alice',
      },
    });
    const forgedRes = await evaluateGovernance(forgedAlert.ctx, forgedAlert.io);
    assert.equal(forgedRes.status, 'blocked', `普通用户伪造标题必须阻断：${title}`);
    assert.equal(forgedRes.violations.some((v) => v.code === 'issue-missing-ac'), true);
    assert.equal(forgedRes.violations.some((v) => v.code === 'issue-missing-milestone'), true);

    const noAuthorAlert = makeFixture({
      issue: {
        title,
        body: '缺少作者身份不得豁免。',
        labels: ['governance'],
        milestone: null,
        authorLogin: null,
      },
    });
    assert.equal((await evaluateGovernance(noAuthorAlert.ctx, noAuthorAlert.io)).status, 'blocked');
  }

  const adminNonAlert = makeFixture({
    issue: {
      title: '普通管理任务',
      body: '没有 AC 与里程碑。',
      labels: ['governance'],
      milestone: null,
      authorLogin: `${BRAND.appSlugs.admin}[bot]`,
    },
  });
  const adminNonAlertRes = await evaluateGovernance(adminNonAlert.ctx, adminNonAlert.io);
  assert.equal(adminNonAlertRes.status, 'blocked');
  assert.equal(adminNonAlertRes.violations.some((v) => v.code === 'issue-missing-ac'), true);
  assert.equal(adminNonAlertRes.violations.some((v) => v.code === 'issue-missing-milestone'), true);

  // 8. 消费仓 M0 / M0.x 蓝图引导单自带开放里程碑与合法 AC-1，天然通过规划门禁（无需额外豁免）。
  const m0Bp = buildM0OnboardingBlueprint('yantai-core');
  const m0Check = makeFixture({
    issue: {
      title: m0Bp.issue.title,
      body: m0Bp.issue.body,
      type: m0Bp.issue.type,
      labels: [...m0Bp.issue.labels],
      milestone: { number: 1, title: m0Bp.milestone.title, state: 'open' },
      authorLogin: `${BRAND.appSlugs.admin}[bot]`,
    },
  });
  assert.equal((await evaluateGovernance(m0Check.ctx, m0Check.io)).status, 'awaiting-human');

  const patchBp = buildM0PatchBlueprint('yantai-core', 1, '更新治理规则', 3);
  const patchCheck = makeFixture({
    issue: {
      title: patchBp.issue.title,
      body: patchBp.issue.body,
      type: patchBp.issue.type,
      labels: [...patchBp.issue.labels],
      milestone: { number: 2, title: patchBp.milestone.title, state: 'open' },
      authorLogin: `${BRAND.appSlugs.admin}[bot]`,
    },
  });
  assert.equal((await evaluateGovernance(patchCheck.ctx, patchCheck.io)).status, 'awaiting-human');
});

const CI_APP_ID = 15368;

function repoChecksRuleset(
  repoName: string,
  checks: Array<{ context: string; integration_id: number }> = [{ context: 'CI / test', integration_id: CI_APP_ID }]
): Record<string, unknown> {
  return {
    name: BRAND.rulesetRepoChecks,
    target: 'branch',
    enforcement: 'active',
    source_type: 'Repository',
    source: `${BRAND.orgName}/${repoName}`,
    bypass_actors: [],
    conditions: { ref_name: { include: ['refs/heads/main'], exclude: [] } },
    rules: [
      {
        type: 'required_status_checks',
        parameters: {
          strict_required_status_checks_policy: true,
          required_status_checks: checks,
        },
      },
    ],
  };
}

test('业务 CI 门禁（#57）：未激活规则集放行，激活后逐项严格核验且辅助检查不阻断', async () => {
  // 1. 未激活 Yantai repository required checks 时，首次提交 CI workflow 引导 PR 与 .github 特殊仓均不阻断。
  const bootstrapPr = makeFixture({
    files: [{ filename: '.github/workflows/ci.yml', status: 'added' }],
    checkRuns: [],
  });
  const bootstrapRes = await evaluateGovernance(bootstrapPr.ctx, bootstrapPr.io);
  assert.equal(bootstrapRes.status, 'blocked');
  assert.equal(bootstrapRes.stage, 'awaiting-auto-review');

  const orgDefaults = makeFixture({
    repo: { name: BRAND.orgDefaultsRepo },
    files: [{ filename: 'profile/README.md', status: 'modified' }],
  });
  assert.equal((await evaluateGovernance(orgDefaults.ctx, orgDefaults.io)).status, 'awaiting-human');

  const autoRun: CheckRunSnapshot = {
    name: BRAND.checkAutoReview,
    status: 'completed',
    conclusion: 'success',
    headSha: HEAD_SHA,
    appId: REVIEWER_APP_ID,
    completedAt: '2026-12-25T10:00:00Z',
    outputSummary: `自动化审查已完成。\n${formatAutoReviewDigestMarker(AUTO_DIGEST)}`,
  };
  const activeRulesets = [...compliantRulesets('yantai-core'), repoChecksRuleset('yantai-core')];

  // 2. 缺失必需检查阻断。
  const missing = makeFixture({ rulesets: activeRulesets, checkRuns: [autoRun] });
  const missingRes = await evaluateGovernance(missing.ctx, missing.io);
  assert.equal(missingRes.status, 'blocked');
  assert.equal(missingRes.stage, 'precheck');
  assert.equal(missingRes.violations[0].code, 'required-check-missing');
  assert.ok(missingRes.violations[0].message.includes('CI / test'));

  // 3. 等待中（in_progress / queued）阻断。
  for (const status of ['in_progress', 'queued']) {
    const waiting = makeFixture({
      rulesets: activeRulesets,
      checkRuns: [
        autoRun,
        { name: 'CI / test', status, conclusion: null, headSha: HEAD_SHA, appId: CI_APP_ID },
      ],
    });
    const res = await evaluateGovernance(waiting.ctx, waiting.io);
    assert.equal(res.status, 'blocked');
    assert.equal(res.violations[0].code, 'required-check-incomplete');
    assert.ok(res.violations[0].message.includes(status));
  }

  // 4. 所有非 success 结论一律阻断。
  for (const conclusion of ['failure', 'neutral', 'skipped', 'cancelled', 'timed_out', 'action_required']) {
    const bad = makeFixture({
      rulesets: activeRulesets,
      checkRuns: [
        autoRun,
        {
          name: 'CI / test',
          status: 'completed',
          conclusion,
          headSha: HEAD_SHA,
          appId: CI_APP_ID,
          completedAt: '2026-12-25T10:01:00Z',
        },
      ],
    });
    const res = await evaluateGovernance(bad.ctx, bad.io);
    assert.equal(res.status, 'blocked', `conclusion=${conclusion} 必须阻断`);
    assert.equal(res.violations[0].code, 'required-check-failed');
    assert.ok(res.violations[0].message.includes(conclusion));
  }

  // 5. 来源 appId 不匹配/冒充阻断。
  const spoofed = makeFixture({
    rulesets: activeRulesets,
    checkRuns: [
      autoRun,
      {
        name: 'CI / test',
        status: 'completed',
        conclusion: 'success',
        headSha: HEAD_SHA,
        appId: 99999,
        completedAt: '2026-12-25T10:01:00Z',
      },
    ],
  });
  const spoofRes = await evaluateGovernance(spoofed.ctx, spoofed.io);
  assert.equal(spoofRes.status, 'blocked');
  assert.equal(spoofRes.violations[0].code, 'required-check-source-mismatch');
  assert.ok(spoofRes.violations[0].message.includes('99999'));

  // 6. 旧 headSha 阻断（含混入冒充当前 headSha 的场景）。
  const stale = makeFixture({
    rulesets: activeRulesets,
    checkRuns: [
      autoRun,
      {
        name: 'CI / test',
        status: 'completed',
        conclusion: 'success',
        headSha: 'd'.repeat(40),
        appId: CI_APP_ID,
        completedAt: '2026-12-25T10:01:00Z',
      },
      {
        name: 'CI / test',
        status: 'completed',
        conclusion: 'success',
        headSha: HEAD_SHA,
        appId: 99999,
        completedAt: '2026-12-25T10:02:00Z',
      },
    ],
  });
  const staleRes = await evaluateGovernance(stale.ctx, stale.io);
  assert.equal(staleRes.status, 'blocked');
  assert.equal(staleRes.violations[0].code, 'required-check-head-mismatch');

  // 7. 必需检查全部通过且存在非必需辅助检查 neutral/skipped 时，正常推进至 awaiting-human 与 approved。
  const happy = makeFixture({
    rulesets: activeRulesets,
    checkRuns: [
      autoRun,
      {
        name: 'CI / test',
        status: 'completed',
        conclusion: 'success',
        headSha: HEAD_SHA,
        appId: CI_APP_ID,
        completedAt: '2026-12-25T10:01:00Z',
      },
      {
        name: 'chatgpt-codex-connector',
        status: 'completed',
        conclusion: 'neutral',
        headSha: HEAD_SHA,
        appId: 1144995,
        completedAt: '2026-12-25T10:01:00Z',
      },
    ],
  });
  const waitingHuman = await evaluateGovernance(happy.ctx, happy.io);
  assert.equal(waitingHuman.status, 'awaiting-human');
  const digest = happy.expectedDigest(false);
  happy.setComments([
    {
      id: 1,
      authorLogin: 'janssenkm',
      body: `/yantai approve ${digest}`,
      createdAt: '2026-12-25T10:05:00Z',
      updatedAt: '2026-12-25T10:05:00Z',
    },
  ]);
  assert.equal((await evaluateGovernance(happy.ctx, happy.io)).status, 'approved');

  // 8. TOCTOU 二次回读发现必需业务检查失败时阻断。
  let checkReads = 0;
  const ciDriftIo: GovernanceIO = {
    ...happy.io,
    listCheckRuns: async () => {
      checkReads++;
      if (checkReads === 1) {
        return [
          autoRun,
          { name: 'CI / test', status: 'completed', conclusion: 'success', headSha: HEAD_SHA, appId: CI_APP_ID, completedAt: '2026-12-25T10:01:00Z' },
        ];
      }
      return [
        autoRun,
        { name: 'CI / test', status: 'completed', conclusion: 'skipped', headSha: HEAD_SHA, appId: CI_APP_ID, completedAt: '2026-12-25T10:06:00Z' },
      ];
    },
  };
  const driftRes = await evaluateGovernance(happy.ctx, ciDriftIo);
  assert.equal(driftRes.status, 'blocked');
  assert.equal(driftRes.stage, 'toctou-drift');
  assert.equal(driftRes.violations.some((v) => v.code === 'toctou-required-check-drift'), true);

  // 8b. TOCTOU 业务检查规则集快照漂移：移除、停用、新增或增删改 context/integration_id 阻断；仅顺序变化放行。
  const twoChecksA = [
    ...compliantRulesets('yantai-core'),
    repoChecksRuleset('yantai-core', [
      { context: 'CI / lint', integration_id: CI_APP_ID },
      { context: 'CI / test', integration_id: CI_APP_ID },
    ]),
  ];
  const twoChecksB = [
    ...compliantRulesets('yantai-core'),
    repoChecksRuleset('yantai-core', [
      { context: 'CI / test', integration_id: CI_APP_ID },
      { context: 'CI / lint', integration_id: CI_APP_ID },
    ]),
  ];
  const twoChecksChangedApp = [
    ...compliantRulesets('yantai-core'),
    repoChecksRuleset('yantai-core', [
      { context: 'CI / lint', integration_id: CI_APP_ID + 1 },
      { context: 'CI / test', integration_id: CI_APP_ID },
    ]),
  ];
  const twoChecksAdded = [
    ...compliantRulesets('yantai-core'),
    repoChecksRuleset('yantai-core', [
      { context: 'CI / lint', integration_id: CI_APP_ID },
      { context: 'CI / test', integration_id: CI_APP_ID },
      { context: 'CI / build', integration_id: CI_APP_ID },
    ]),
  ];
  const multiFixture = makeFixture({
    rulesets: twoChecksA,
    checkRuns: [
      autoRun,
      { name: 'CI / lint', status: 'completed', conclusion: 'success', headSha: HEAD_SHA, appId: CI_APP_ID, completedAt: '2026-12-25T10:01:00Z' },
      { name: 'CI / test', status: 'completed', conclusion: 'success', headSha: HEAD_SHA, appId: CI_APP_ID, completedAt: '2026-12-25T10:01:00Z' },
    ],
  });
  multiFixture.setComments([
    {
      id: 10,
      authorLogin: 'janssenkm',
      body: `/yantai approve ${multiFixture.expectedDigest(false)}`,
      createdAt: '2026-12-25T10:05:00Z',
      updatedAt: '2026-12-25T10:05:00Z',
    },
  ]);

  const makeRulesetSwapIo = (secondRulesets: unknown[]): GovernanceIO => {
    let rsReads = 0;
    return {
      ...multiFixture.io,
      getRulesets: async () => (++rsReads === 1 ? twoChecksA : secondRulesets),
    };
  };

  // 仅顺序变化 -> 放行。
  assert.equal((await evaluateGovernance(multiFixture.ctx, makeRulesetSwapIo(twoChecksB))).status, 'approved');

  // 移除规则集 -> toctou-drift。
  const removedRes = await evaluateGovernance(multiFixture.ctx, makeRulesetSwapIo(compliantRulesets('yantai-core')));
  assert.equal(removedRes.status, 'blocked');
  assert.equal(removedRes.stage, 'toctou-drift');
  assert.equal(removedRes.violations.some((v) => v.code === 'toctou-required-checks-ruleset-drift'), true);

  // 修改 integration_id -> toctou-drift。
  const changedAppRes = await evaluateGovernance(multiFixture.ctx, makeRulesetSwapIo(twoChecksChangedApp));
  assert.equal(changedAppRes.status, 'blocked');
  assert.equal(changedAppRes.stage, 'toctou-drift');
  assert.equal(changedAppRes.violations.some((v) => v.code === 'toctou-required-checks-ruleset-drift'), true);

  // 新增检查项 -> toctou-drift。
  const addedRes = await evaluateGovernance(multiFixture.ctx, makeRulesetSwapIo(twoChecksAdded));
  assert.equal(addedRes.status, 'blocked');
  assert.equal(addedRes.stage, 'toctou-drift');
  assert.equal(addedRes.violations.some((v) => v.code === 'toctou-required-checks-ruleset-drift'), true);

  // 未激活 -> 突然新增规则集 -> toctou-drift。
  const bootSwapFixture = makeFixture({ rulesets: compliantRulesets('yantai-core'), checkRuns: [autoRun] });
  bootSwapFixture.setComments([
    {
      id: 11,
      authorLogin: 'janssenkm',
      body: `/yantai approve ${bootSwapFixture.expectedDigest(false)}`,
      createdAt: '2026-12-25T10:05:00Z',
      updatedAt: '2026-12-25T10:05:00Z',
    },
  ]);
  let bootReads = 0;
  const bootAddedRes = await evaluateGovernance(bootSwapFixture.ctx, {
    ...bootSwapFixture.io,
    getRulesets: async () => (++bootReads === 1 ? compliantRulesets('yantai-core') : activeRulesets),
  });
  assert.equal(bootAddedRes.status, 'blocked');
  assert.equal(bootAddedRes.stage, 'toctou-drift');
  assert.equal(bootAddedRes.violations.some((v) => v.code === 'toctou-required-checks-ruleset-drift'), true);

  // 9. 未声明 integration_id 时不校来源；治理自身检查名被排除。
  assert.deepEqual(
    validateRequiredRepoChecks(
      [
        { context: 'CI / lint', integrationId: null },
        { context: BRAND.checkGovernance, integrationId: ADMIN_APP_ID },
      ],
      [{ name: 'CI / lint', status: 'completed', conclusion: 'success', headSha: HEAD_SHA, appId: 777 }],
      HEAD_SHA
    ),
    []
  );
});

test('pickLatestCheckRun 优先保留未完成记录且不以缺失/不可解析时间戳覆盖已有记录', () => {
  assert.equal(pickLatestCheckRun([]), null);

  // 未完成优先（无论顺序）。
  assert.equal(
    pickLatestCheckRun([
      { name: 'CI / test', status: 'completed', conclusion: 'success', completedAt: '2026-12-25T10:05:00Z' },
      { name: 'CI / test', status: 'in_progress', conclusion: null, completedAt: null },
    ])?.status,
    'in_progress'
  );
  assert.equal(
    pickLatestCheckRun([
      { name: 'CI / test', status: 'queued', conclusion: null, completedAt: null },
      { name: 'CI / test', status: 'completed', conclusion: 'success', completedAt: '2026-12-25T10:05:00Z' },
    ])?.status,
    'queued'
  );

  // 乱序按 completedAt 升序选最新。
  assert.equal(
    pickLatestCheckRun([
      { name: 'CI / test', status: 'completed', conclusion: 'failure', completedAt: '2026-12-25T10:05:00Z' },
      { name: 'CI / test', status: 'completed', conclusion: 'success', completedAt: '2026-12-25T10:00:00Z' },
    ])?.conclusion,
    'failure'
  );

  // 时间戳缺失或不可解析时不得盲目覆盖已有记录。
  assert.equal(
    pickLatestCheckRun([
      { name: 'CI / test', status: 'completed', conclusion: 'failure', completedAt: '2026-12-25T10:05:00Z' },
      { name: 'CI / test', status: 'completed', conclusion: 'success', completedAt: null },
    ])?.conclusion,
    'failure'
  );
  assert.equal(
    pickLatestCheckRun([
      { name: 'CI / test', status: 'completed', conclusion: 'failure', completedAt: '2026-12-25T10:05:00Z' },
      { name: 'CI / test', status: 'completed', conclusion: 'success', completedAt: 'not-a-timestamp' },
    ])?.conclusion,
    'failure'
  );
  assert.equal(
    pickLatestCheckRun([
      { name: 'CI / test', status: 'completed', conclusion: 'failure', completedAt: null },
      { name: 'CI / test', status: 'completed', conclusion: 'success', completedAt: null },
    ])?.conclusion,
    'failure'
  );
  // 若前者无有效时间戳而后者有有效时间戳，则采用有有效时间戳的记录。
  assert.equal(
    pickLatestCheckRun([
      { name: 'CI / test', status: 'completed', conclusion: 'failure', completedAt: 'invalid' },
      { name: 'CI / test', status: 'completed', conclusion: 'success', completedAt: '2026-12-25T10:05:00Z' },
    ])?.conclusion,
    'success'
  );
});
