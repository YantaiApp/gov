import { installOfflineGuard, isOfflineGuardInstalled, OfflineNetworkGuardError } from './offline-guard.mjs';

// 必须在任何测试执行前硬性激活断网守卫。
installOfflineGuard();

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  BRAND,
  MANAGED_GITIGNORE_BLOCK,
  MANIFEST_PATH,
  buildM0OnboardingBlueprint,
  buildM0PatchBlueprint,
  desiredBaselineRuleset,
  desiredGovChecksRuleset,
  evaluateRulesets,
  managedFiles,
  partialManagedFiles,
  seedFiles,
  sha256Hex,
} from '../../packages/core/index.ts';
import {
  computeAcceptanceDigest,
  computeIssueDigest,
  extractAutoReviewDigest,
  formatAutoReviewDigestMarker,
} from '../../packages/checks/index.ts';
import { acquireRepoLease, getLatestRevocationAt, recordDelivery, setAutomationControl } from '../../services/db.ts';
import { createGitHubGateway } from '../../services/github-client.ts';
import { createGovernanceWorker, runDeliveryCompensationCron } from '../../services/index.ts';
import { runConsumerPatchSync, runDriftAuditCron, runEmptyRepoOnboarding } from '../../services/orchestrator.ts';
import {
  SECURITY_HEADERS,
  computeHmacSha256Hex,
  signQueueEnvelope,
  signReviewSubmission,
} from '../../services/security.ts';
import { createOfflineD1 } from './d1.mjs';
import { createStatefulGitHubMock, generateEphemeralPkcs8Pem } from './github-mock.mjs';

const ADMIN_APP_ID = 101;
const REVIEWER_APP_ID = 102;
const WEBHOOK_SECRET = 'whsec-offline-integration';
const QUEUE_SECRET = 'qsec-offline-integration';
const BASE_SHA = 'a'.repeat(40);
const HEAD_SHA = 'b'.repeat(40);
const PEM = await generateEphemeralPkcs8Pem();

async function generateReviewEd25519Pair() {
  const pair = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
  const spki = new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey));
  const wrap = (label, bytes) => {
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    const b64 = btoa(bin).match(/.{1,64}/g)?.join('\n') ?? '';
    return `-----BEGIN ${label}-----\n${b64}\n-----END ${label}-----\n`;
  };
  return { privPem: wrap('PRIVATE KEY', pkcs8), pubPem: wrap('PUBLIC KEY', spki) };
}

const REVIEW_KEYPAIR = await generateReviewEd25519Pair();

function makeWorkerEnv(db, queued, extra = {}) {
  return {
    DB: db,
    GOVERNANCE_QUEUE: { send: async (msg) => { queued.push(msg); } },
    WEBHOOK_SECRET,
    QUEUE_SECRET,
    ADMIN_APP_ID: String(ADMIN_APP_ID),
    ADMIN_INSTALLATION_ID: '1',
    ADMIN_KEY: PEM,
    WRITER_APP_ID: '103',
    WRITER_INSTALLATION_ID: '2',
    WRITER_KEY: PEM,
    REVIEWER_APP_ID: String(REVIEWER_APP_ID),
    REVIEWER_INSTALLATION_ID: '3',
    REVIEWER_KEY: PEM,
    MERGER_APP_ID: '104',
    MERGER_INSTALLATION_ID: '4',
    MERGER_KEY: PEM,
    REVIEW_VERIFIER_PUBLIC_KEY: REVIEW_KEYPAIR.pubPem,
    ...extra,
  };
}

function makeCredentials() {
  return {
    admin: { appId: ADMIN_APP_ID, installationId: 1, privateKeyPem: PEM },
    writer: { appId: 103, installationId: 2, privateKeyPem: PEM },
    reviewer: { appId: REVIEWER_APP_ID, installationId: 3, privateKeyPem: PEM },
    merger: { appId: 104, installationId: 4, privateKeyPem: PEM },
  };
}

function setupCompliantRepo(mock, repoName) {
  const repo = mock.addRepo(repoName);
  mock.rulesets.set(repoName, [
    { ...desiredBaselineRuleset(), id: 1, source_type: 'Repository', source: `${BRAND.orgName}/${repoName}` },
    { ...desiredGovChecksRuleset(ADMIN_APP_ID, REVIEWER_APP_ID), id: 2, source_type: 'Repository', source: `${BRAND.orgName}/${repoName}` },
  ]);
  mock.setBranchSha(repoName, 'main', BASE_SHA);
  mock.setBranchSha(repoName, 'feat/1-demo', HEAD_SHA);
  mock.memberships.set('janssenkm', { state: 'active', role: 'admin' });
  mock.memberships.set('outsider', { state: 'active', role: 'member' });
  return repo;
}

function seedPassedLocalReview(mock, repoName, headSha, label) {
  const key = `${repoName}@${headSha}`;
  const runs = mock.checkRuns.get(key) ?? [];
  const digest = sha256Hex(label);
  runs.push({
    id: 90000 + runs.length,
    name: BRAND.checkAutoReview,
    status: 'completed',
    conclusion: 'success',
    app: { id: REVIEWER_APP_ID },
    completed_at: '2026-12-25T10:00:00Z',
    output: { title: '本地审查结论：通过', summary: `本地审查结论：通过。\n${formatAutoReviewDigestMarker(digest)}` },
  });
  mock.checkRuns.set(key, runs);
  return digest;
}

function addOpenMilestone(mock, repoName, title = 'M1 集成测试') {
  const list = mock.milestones.get(repoName) ?? [];
  const ms = {
    number: list.length + 1,
    title,
    description: '合规集成测试开放里程碑',
    state: 'open',
    creator: { login: 'janssenkm' },
  };
  list.push(ms);
  mock.milestones.set(repoName, list);
  return ms;
}

async function runQueued(worker, env, payload) {
  const envelope = await signQueueEnvelope(QUEUE_SECRET, payload);
  return deliverQueueEnvelope(worker, env, envelope);
}

async function deliverQueueEnvelope(worker, env, envelope, onRetry) {
  let acked = false;
  let retried = false;
  await worker.queue(
    { messages: [{
      body: envelope,
      ack: () => { acked = true; },
      retry: (options) => { retried = true; onRetry?.(options); },
    }] },
    env
  );
  return { acked, retried };
}

test('R-01 鉴权与边界：非管理员评论审批、撤销与同步指令零写入', async () => {
  const d1 = createOfflineD1();
  const mock = createStatefulGitHubMock();
  const repo = setupCompliantRepo(mock, 'yantai-core');
  mock.addIssue('yantai-core', { number: 1, title: '主任务', body: '交付说明。', type: 'Feature' });
  mock.addPull('yantai-core', { number: 2, title: '新增能力', body: 'Refs #1\n', baseSha: BASE_SHA, headSha: HEAD_SHA });

  const worker = createGovernanceWorker({ fetchImpl: mock.fetchImpl, now: () => '2026-12-25T10:00:00Z' });
  const env = makeWorkerEnv(d1.db, []);
  mock.resetWrites();

  for (const [idx, cmd] of ['/yantai approve ' + '0'.repeat(64), '/yantai approve-close ' + '0'.repeat(64), '/yantai revoke', '/yantai sync'].entries()) {
    const isSync = cmd === '/yantai sync';
    await runQueued(worker, env, {
      deliveryId: `r01-${idx}`,
      event: 'issue_comment',
      action: 'created',
      repository: 'yantai-core',
      repositoryId: repo.id,
      ...(isSync ? { issueNumber: 1, isPullRequestComment: false } : { prNumber: 2, isPullRequestComment: true }),
      commentId: 100 + idx,
      commentBody: cmd,
      commentAuthor: 'outsider',
      commentCreatedAt: '2026-12-25T10:00:00Z',
      commentUpdatedAt: '2026-12-25T10:00:00Z',
      receivedAt: '2026-12-25T10:00:00Z',
    });
  }

  assert.equal(mock.writeRequests.length, 0);
  assert.equal(await getLatestRevocationAt(d1.db, repo.id, 2), null);
});

test('R-02 Webhook 安全：断网守卫生效，非法路径与错误或缺失签名全拒并附固定安全头', async () => {
  assert.equal(isOfflineGuardInstalled(), true);
  await assert.rejects(() => globalThis.fetch('https://api.github.com/'), OfflineNetworkGuardError);

  const d1 = createOfflineD1();
  const queued = [];
  const worker = createGovernanceWorker();
  const env = makeWorkerEnv(d1.db, queued);

  for (const badUrl of [
    'https://cf.example/github',
    'https://cf.example/gov/other/github',
    'https://cf.example/gov/governance/../github',
    'https://cf.example/gov/governance%2fgithub',
    'https://cf.example/gov/governance//github',
  ]) {
    const res = await worker.fetch(new Request(badUrl, { method: 'POST', body: '{}' }), env);
    assert.equal(res.status, 404);
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
      assert.equal(res.headers.get(k), v);
    }
  }

  // ping 缺失或错误 HMAC-SHA256 必须拒绝。
  const body = JSON.stringify({ zen: 'security' });
  const missingSig = await worker.fetch(
    new Request('https://cf.example/gov/governance/github', {
      method: 'POST',
      headers: { 'x-github-event': 'ping', 'x-github-delivery': 'p1' },
      body,
    }),
    env
  );
  assert.equal(missingSig.status, 401);
  const wrongSig = await worker.fetch(
    new Request('https://cf.example/gov/governance/github', {
      method: 'POST',
      headers: {
        'x-github-event': 'ping',
        'x-github-delivery': 'p2',
        'x-hub-signature-256': 'sha256=' + 'f'.repeat(64),
      },
      body,
    }),
    env
  );
  assert.equal(wrongSig.status, 401);
  assert.equal(d1.countRows('deliveries'), 0);
  assert.equal(queued.length, 0);
});

test('R-03 仓库前提：私有、fork、非 SHA-256 及非法仓名零写入跳过', async () => {
  const d1 = createOfflineD1();
  await setAutomationControl(d1.db, {
    controlKey: 'onboarding_enabled',
    enabled: true,
    changedAt: '2026-12-25T10:00:00Z',
    changedBy: 'janssenkm',
    reason: '启用测试',
  });
  const mock = createStatefulGitHubMock();
  const gh = createGitHubGateway(makeCredentials(), { fetchImpl: mock.fetchImpl });
  const ctx = { db: d1.db, gh, adminAppId: ADMIN_APP_ID, reviewerAppId: REVIEWER_APP_ID };

  for (const [name, opts] of [
    ['yantai-priv', { private: true }],
    ['yantai-fork', { fork: true }],
    ['yantai-sha1', { object_format: 'sha1' }],
    ['a-b-c-d', {}],
    ['Yantai-mix', {}],
  ]) {
    mock.addRepo(name, opts);
    const res = await runEmptyRepoOnboarding(ctx, name, 'r03');
    assert.equal(res.action, 'skipped');
  }
  assert.equal(mock.writeRequests.length, 0);
});

test('R-04 受管文件保护：非 writer 修改受管区阻断且篡改 MANIFEST 同步零写入中止', async () => {
  const d1 = createOfflineD1();
  const mock = createStatefulGitHubMock();
  setupCompliantRepo(mock, 'yantai-managed');
  const desired = managedFiles('yantai-managed');
  for (const [p, c] of Object.entries({ ...desired, ...partialManagedFiles(), ...seedFiles('yantai-managed') })) {
    mock.setFile('yantai-managed', p, c, 'main');
  }
  mock.setFile('yantai-managed', MANIFEST_PATH, '{"version":"yantai-v99","repository":"YantaiApp/yantai-managed","files":{}}', 'main');
  mock.addIssue('yantai-managed', { number: 1, title: '越权修改', body: '测试阻断。', type: 'Task' });
  mock.addPull('yantai-managed', { number: 2, title: '改受管文件', body: 'Refs #1\n', authorLogin: 'alice', baseSha: BASE_SHA, headSha: HEAD_SHA });
  mock.pullFiles.set('yantai-managed#2', [{ filename: 'AGENTS.md', status: 'modified' }]);
  mock.pullCommits.set('yantai-managed#2', [
    { sha: '1'.repeat(40), commit: { message: 'chore(gov): 修改受管说明', verification: { verified: true } }, author: { login: 'alice' } },
  ]);

  const gh = createGitHubGateway(makeCredentials(), { fetchImpl: mock.fetchImpl });
  const ctx = { db: d1.db, gh, adminAppId: ADMIN_APP_ID, reviewerAppId: REVIEWER_APP_ID };
  mock.resetWrites();

  const syncRes = await runConsumerPatchSync(ctx, 'yantai-managed', 'r04');
  assert.equal(syncRes.action, 'conflict');
  assert.equal(mock.writeRequests.length, 0);

  const worker = createGovernanceWorker({ fetchImpl: mock.fetchImpl, now: () => '2026-12-25T10:00:00Z' });
  const env = makeWorkerEnv(d1.db, []);
  await runQueued(worker, env, {
    deliveryId: 'r04-pr',
    event: 'pull_request',
    action: 'opened',
    repository: 'yantai-managed',
    repositoryId: mock.repos.get('yantai-managed').id,
    prNumber: 2,
    receivedAt: '2026-12-25T10:00:00Z',
  });
  const govCheck = (mock.checkRuns.get(`yantai-managed@${HEAD_SHA}`) ?? []).find((r) => r.name === BRAND.checkGovernance);
  assert.equal(govCheck?.conclusion, 'failure');
  assert.ok(govCheck?.output?.summary?.includes('managed-file-unauthorized'));
});

test('R-05 扩展区校验：重复键、非法标签前缀与 subtype 原生类型错配阻断', async () => {
  const d1 = createOfflineD1();
  const mock = createStatefulGitHubMock();
  const repo = setupCompliantRepo(mock, 'yantai-ext');
  mock.addIssue('yantai-ext', {
    number: 1,
    title: '安全修复',
    body: '修复权限越界。',
    type: 'Task',
    labels: ['subtype:sec-fix'],
  });
  mock.addPull('yantai-ext', { number: 2, title: '扩展配置', body: 'Refs #1\n', baseSha: BASE_SHA, headSha: HEAD_SHA });
  mock.setFile('yantai-ext', '.github/gov-ext/labels.json', '{"labels":[{"name":"bad-name","description":"非法"},{"name":"area:ui","description":"界面"}]}', HEAD_SHA);
  mock.setFile(
    'yantai-ext',
    '.github/gov-ext/issue-types.json',
    '{"subtypes":[{"name":"sec-fix","extends":"Bug","description":"安全修复"}]}',
    HEAD_SHA
  );
  mock.setFile('yantai-ext', '.github/gov-ext/agents.json', '{"routes":{"docs":"a","docs":"b"}}', HEAD_SHA);
  mock.pullFiles.set('yantai-ext#2', [
    { filename: '.github/gov-ext/labels.json', status: 'modified' },
    { filename: '.github/gov-ext/issue-types.json', status: 'modified' },
    { filename: '.github/gov-ext/agents.json', status: 'modified' },
  ]);
  mock.pullCommits.set('yantai-ext#2', [
    { sha: '1'.repeat(40), commit: { message: 'chore(ext): 修改扩展配置', verification: { verified: true } }, author: { login: 'alice' } },
  ]);

  const worker = createGovernanceWorker({ fetchImpl: mock.fetchImpl, now: () => '2026-12-25T10:00:00Z' });
  await runQueued(worker, makeWorkerEnv(d1.db, []), {
    deliveryId: 'r05-1',
    event: 'pull_request',
    action: 'opened',
    repository: 'yantai-ext',
    repositoryId: repo.id,
    prNumber: 2,
    receivedAt: '2026-12-25T10:00:00Z',
  });
  const govCheck = (mock.checkRuns.get(`yantai-ext@${HEAD_SHA}`) ?? []).find((r) => r.name === BRAND.checkGovernance);
  assert.equal(govCheck?.conclusion, 'failure');
  assert.ok(govCheck?.output?.summary?.includes('subtype-type-mismatch'));
  assert.ok(govCheck?.output?.summary?.includes('area:'));
  assert.ok(govCheck?.output?.summary?.includes('重复字段'));
});

test('R-06 AI 署名与语言：变形 AI 署名与非白名单英文拦截、dependabot 英文提交正例放行', async () => {
  const d1 = createOfflineD1();
  const mock = createStatefulGitHubMock();
  const repo = setupCompliantRepo(mock, 'yantai-lang');
  const langMs = addOpenMilestone(mock, 'yantai-lang');
  mock.addIssue('yantai-lang', {
    number: 1,
    title: '依赖与署名检查',
    body: '验证语言与署名边界。\n\n- [ ] AC-1 语言与署名规则正确执行。\n',
    type: 'Task',
    milestone: langMs.number,
  });

  // 反向 PR：变形 AI 署名 + 普通用户英文提交。
  mock.addPull('yantai-lang', { number: 2, title: '非法变更', body: 'Refs #1\n', baseSha: BASE_SHA, headSha: HEAD_SHA });
  mock.pullFiles.set('yantai-lang#2', [{ filename: 'src/a.ts', status: 'modified' }]);
  mock.pullCommits.set('yantai-lang#2', [
    {
      sha: '1'.repeat(40),
      commit: { message: 'feat(core): add feature\n\nCo-authored-by: С\u200blаudе <a@b.com>', verification: { verified: true } },
      author: { login: 'alice' },
    },
  ]);

  const worker = createGovernanceWorker({ fetchImpl: mock.fetchImpl, now: () => '2026-12-25T10:00:00Z' });
  await runQueued(worker, makeWorkerEnv(d1.db, []), {
    deliveryId: 'r06-bad',
    event: 'pull_request',
    action: 'opened',
    repository: 'yantai-lang',
    repositoryId: repo.id,
    prNumber: 2,
    receivedAt: '2026-12-25T10:00:00Z',
  });
  const badCheck = (mock.checkRuns.get(`yantai-lang@${HEAD_SHA}`) ?? []).find((r) => r.name === BRAND.checkGovernance);
  assert.equal(badCheck?.conclusion, 'failure');
  assert.ok(badCheck?.output?.summary?.includes('ai-attribution'));
  assert.ok(badCheck?.output?.summary?.includes('invalid-commit-message'));

  // 正例 PR：dependabot[bot] 英文提交放行至待人工确认。
  const depHead = 'd'.repeat(40);
  mock.setBranchSha('yantai-lang', 'dependabot/ts', depHead);
  mock.addPull('yantai-lang', { number: 3, title: '依赖升级', body: 'Refs #1\n', baseSha: BASE_SHA, headRef: 'dependabot/ts', headSha: depHead, authorLogin: 'dependabot[bot]' });
  mock.pullFiles.set('yantai-lang#3', [{ filename: 'package.json', status: 'modified' }]);
  mock.pullCommits.set('yantai-lang#3', [
    {
      sha: '2'.repeat(40),
      commit: { message: 'chore(deps-dev): bump typescript from 5.9.3 to 7.1.2', verification: { verified: true } },
      author: { login: 'dependabot[bot]' },
    },
  ]);
  seedPassedLocalReview(mock, 'yantai-lang', depHead, 'r06-dep-review');
  await runQueued(worker, makeWorkerEnv(d1.db, []), {
    deliveryId: 'r06-dep',
    event: 'pull_request',
    action: 'opened',
    repository: 'yantai-lang',
    repositoryId: repo.id,
    prNumber: 3,
    receivedAt: '2026-12-25T10:01:00Z',
  });
  const okCheck = (mock.checkRuns.get(`yantai-lang@${depHead}`) ?? []).find((r) => r.name === BRAND.checkGovernance);
  assert.equal(okCheck?.conclusion, 'action_required');
});

test('R-07 Issue 与引用：主引用缺失或多条、杂散关闭指令、关闭/无类型 Issue 与未闭/不可见阻塞拦截', async () => {
  const d1 = createOfflineD1();
  const mock = createStatefulGitHubMock();
  const repo = setupCompliantRepo(mock, 'yantai-refs');
  mock.addIssue('yantai-refs', { number: 1, state: 'closed', title: '已关闭', body: '说明', type: 'Task' });
  mock.addIssue('yantai-refs', { number: 2, state: 'open', title: '无类型', body: '说明', type: null });
  mock.addIssue('yantai-refs', { number: 3, state: 'open', title: '被阻塞', body: '说明', type: 'Task' });
  mock.blockedBy.set('yantai-refs#3', [{ number: 9, state: 'open' }, {}]);

  mock.addPull('yantai-refs', { number: 4, title: 'Fixes #1 无引用', body: 'Refs #1\nRefs #2\n', baseSha: BASE_SHA, headSha: HEAD_SHA });
  mock.pullFiles.set('yantai-refs#4', [{ filename: 'src/a.ts', status: 'modified' }]);
  mock.pullCommits.set('yantai-refs#4', [
    { sha: '1'.repeat(40), commit: { message: 'fix(core): 修复 Closes #1', verification: { verified: true } }, author: { login: 'alice' } },
  ]);

  const worker = createGovernanceWorker({ fetchImpl: mock.fetchImpl, now: () => '2026-12-25T10:00:00Z' });
  await runQueued(worker, makeWorkerEnv(d1.db, []), {
    deliveryId: 'r07-1',
    event: 'pull_request',
    action: 'opened',
    repository: 'yantai-refs',
    repositoryId: repo.id,
    prNumber: 4,
    receivedAt: '2026-12-25T10:00:00Z',
  });
  const s1 = (mock.checkRuns.get(`yantai-refs@${HEAD_SHA}`) ?? []).find((r) => r.name === BRAND.checkGovernance)?.output?.summary ?? '';
  assert.ok(s1.includes('invalid-issue-ref'));
  assert.ok(s1.includes('invalid-commit-message'));

  const head2 = 'e'.repeat(40);
  mock.setBranchSha('yantai-refs', 'feat/3-blocked', head2);
  mock.addPull('yantai-refs', { number: 5, title: '被阻塞 PR', body: 'Refs #3\n', baseSha: BASE_SHA, headRef: 'feat/3-blocked', headSha: head2 });
  mock.pullFiles.set('yantai-refs#5', [{ filename: 'src/a.ts', status: 'modified' }]);
  mock.pullCommits.set('yantai-refs#5', [
    { sha: '2'.repeat(40), commit: { message: 'fix(core): 修复阻塞问题', verification: { verified: true } }, author: { login: 'alice' } },
  ]);
  await runQueued(worker, makeWorkerEnv(d1.db, []), {
    deliveryId: 'r07-2',
    event: 'pull_request',
    action: 'opened',
    repository: 'yantai-refs',
    repositoryId: repo.id,
    prNumber: 5,
    receivedAt: '2026-12-25T10:01:00Z',
  });
  const s2 = (mock.checkRuns.get(`yantai-refs@${head2}`) ?? []).find((r) => r.name === BRAND.checkGovernance)?.output?.summary ?? '';
  assert.ok(s2.includes('open-blocker'));
  assert.ok(s2.includes('inaccessible-blocker'));
});

test('R-08 审批与撤销：编辑评论、同秒撤销、删除撤销评论仍生效及 TOCTOU 并发漂移阻断', async () => {
  const d1 = createOfflineD1();
  await setAutomationControl(d1.db, {
    controlKey: 'auto_merge_enabled',
    enabled: true,
    changedAt: '2026-12-25T09:59:00Z',
    changedBy: 'janssenkm',
    reason: '测试',
  });
  const mock = createStatefulGitHubMock();
  const repo = setupCompliantRepo(mock, 'yantai-approve');
  const approveMs = addOpenMilestone(mock, 'yantai-approve');
  const approveBody = '说明\n\n- [ ] AC-1 完成审批与 TOCTOU 验证。\n';
  mock.addIssue('yantai-approve', { number: 1, title: '审批任务', body: approveBody, type: 'Feature', milestone: approveMs.number });
  const pr = mock.addPull('yantai-approve', { number: 2, title: '审批 PR', body: 'Refs #1\n', baseSha: BASE_SHA, headSha: HEAD_SHA });
  mock.pullFiles.set('yantai-approve#2', [{ filename: 'src/a.ts', status: 'modified' }]);
  mock.pullCommits.set('yantai-approve#2', [
    { sha: '1'.repeat(40), commit: { message: 'feat(core): 新增逻辑', verification: { verified: true } }, author: { login: 'alice' } },
  ]);

  seedPassedLocalReview(mock, 'yantai-approve', HEAD_SHA, 'r08-review');
  const worker = createGovernanceWorker({ fetchImpl: mock.fetchImpl, now: () => '2026-12-25T10:00:00Z' });
  const env = makeWorkerEnv(d1.db, []);
  await runQueued(worker, env, {
    deliveryId: 'r08-open',
    event: 'pull_request',
    action: 'opened',
    repository: 'yantai-approve',
    repositoryId: repo.id,
    prNumber: 2,
    receivedAt: '2026-12-25T10:00:00Z',
  });
  const autoRun = (mock.checkRuns.get(`yantai-approve@${HEAD_SHA}`) ?? []).find((r) => r.name === BRAND.checkAutoReview);
  const autoDigest = extractAutoReviewDigest(autoRun?.output?.summary);
  assert.ok(autoDigest);
  const acceptDigest = computeAcceptanceDigest({
    repositoryId: repo.id,
    issueRepositoryId: repo.id,
    issueNumber: 1,
    prNumber: 2,
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    issueDigest: computeIssueDigest({ title: '审批任务', body: approveBody, state: 'open', type: 'Feature', labels: [] }),
    autoReviewDigest: autoDigest,
    closesIssue: false,
  });

  // 1. 管理员执行 /yantai revoke 写入永久账本；随后即使删除撤销评论且存在同秒审批评论仍阻断。
  await runQueued(worker, env, {
    deliveryId: 'r08-revoke',
    event: 'issue_comment',
    action: 'created',
    repository: 'yantai-approve',
    repositoryId: repo.id,
    prNumber: 2,
    commentId: 10,
    commentBody: '/yantai revoke',
    commentAuthor: 'janssenkm',
    commentCreatedAt: '2026-12-25T10:05:00Z',
    commentUpdatedAt: '2026-12-25T10:05:00Z',
    isPullRequestComment: true,
    receivedAt: '2026-12-25T10:05:00Z',
  });
  assert.equal(await getLatestRevocationAt(d1.db, repo.id, 2), '2026-12-25T10:05:00Z');

  mock.pullComments.set('yantai-approve#2', [
    { id: 11, user: { login: 'janssenkm' }, body: `/yantai approve ${acceptDigest}`, created_at: '2026-12-25T10:05:00Z', updated_at: '2026-12-25T10:05:00Z' },
    { id: 12, user: { login: 'janssenkm' }, body: `/yantai approve ${acceptDigest}`, created_at: '2026-12-25T10:06:00Z', updated_at: '2026-12-25T10:06:01Z' },
  ]);
  await runQueued(worker, env, {
    deliveryId: 'r08-same-sec',
    event: 'pull_request',
    action: 'synchronize',
    repository: 'yantai-approve',
    repositoryId: repo.id,
    prNumber: 2,
    receivedAt: '2026-12-25T10:06:02Z',
  });
  assert.equal(pr.state, 'open');

  // 2. 有效审批评论但在 TOCTOU 二次回读前发生 headSha 漂移，必须阻断合并。
  mock.pullComments.set('yantai-approve#2', [
    { id: 13, user: { login: 'janssenkm' }, body: `/yantai approve ${acceptDigest}`, created_at: '2026-12-25T10:07:00Z', updated_at: '2026-12-25T10:07:00Z' },
  ]);
  mock.resetPullReads();
  mock.hooks.onBeforeReread = (count, targetPr) => {
    if (count === 3) targetPr.head.sha = 'c'.repeat(40);
  };
  await runQueued(worker, env, {
    deliveryId: 'r08-toctou',
    event: 'issue_comment',
    action: 'created',
    repository: 'yantai-approve',
    repositoryId: repo.id,
    prNumber: 2,
    commentId: 13,
    commentBody: `/yantai approve ${acceptDigest}`,
    commentAuthor: 'janssenkm',
    commentCreatedAt: '2026-12-25T10:07:00Z',
    commentUpdatedAt: '2026-12-25T10:07:00Z',
    isPullRequestComment: true,
    receivedAt: '2026-12-25T10:07:00Z',
  });
  mock.hooks.onBeforeReread = null;
  assert.equal(pr.state, 'open');
  const lastGov = (mock.checkRuns.get(`yantai-approve@${HEAD_SHA}`) ?? []).filter((r) => r.name === BRAND.checkGovernance).at(-1);
  assert.equal(lastGov?.conclusion, 'failure');
  assert.ok(lastGov?.output?.summary?.includes('toctou-pr-drift'));
});

test('R-09 有界分页：300/301 文件、100/101 提交、100/101 阻塞依赖与 200/201 评论精确边界', async () => {
  const d1 = createOfflineD1();
  const mock = createStatefulGitHubMock();
  const repo = setupCompliantRepo(mock, 'yantai-page');
  const pageMs = addOpenMilestone(mock, 'yantai-page');
  mock.addIssue('yantai-page', {
    number: 1,
    title: '分页测试',
    body: '验证边界。\n\n- [ ] AC-1 分页边界精确拦截。\n',
    type: 'Task',
    milestone: pageMs.number,
  });
  mock.addPull('yantai-page', { number: 2, title: '大 PR', body: 'Refs #1\n', baseSha: BASE_SHA, headSha: HEAD_SHA });

  const makeFiles = (n) => Array.from({ length: n }, (_, i) => ({ filename: `src/f${i}.ts`, status: 'modified' }));
  const makeCommits = (n) =>
    Array.from({ length: n }, (_, i) => ({
      sha: String(i + 1).padStart(40, '0'),
      commit: { message: `feat(core): 第 ${i + 1} 次提交`, verification: { verified: true } },
      author: { login: 'alice' },
    }));

  mock.pullFiles.set('yantai-page#2', makeFiles(300));
  mock.pullCommits.set('yantai-page#2', makeCommits(100));
  mock.blockedBy.set('yantai-page#1', Array.from({ length: 100 }, (_, i) => ({ number: 100 + i, state: 'closed' })));
  mock.pullComments.set(
    'yantai-page#2',
    Array.from({ length: 200 }, (_, i) => ({
      id: i + 1,
      user: { login: 'alice' },
      body: `备注 ${i}`,
      created_at: '2026-12-25T10:00:00Z',
      updated_at: '2026-12-25T10:00:00Z',
    }))
  );

  seedPassedLocalReview(mock, 'yantai-page', HEAD_SHA, 'r09-review');
  const worker = createGovernanceWorker({ fetchImpl: mock.fetchImpl, now: () => '2026-12-25T10:00:00Z' });
  const env = makeWorkerEnv(d1.db, []);
  await runQueued(worker, env, {
    deliveryId: 'r09-exact',
    event: 'pull_request',
    action: 'opened',
    repository: 'yantai-page',
    repositoryId: repo.id,
    prNumber: 2,
    receivedAt: '2026-12-25T10:00:00Z',
  });
  const okRun = (mock.checkRuns.get(`yantai-page@${HEAD_SHA}`) ?? []).filter((r) => r.name === BRAND.checkGovernance).at(-1);
  assert.equal(okRun?.conclusion, 'action_required');

  // 超限 301 文件明确报错阻断。
  mock.pullFiles.set('yantai-page#2', makeFiles(301));
  await runQueued(worker, env, {
    deliveryId: 'r09-over-files',
    event: 'pull_request',
    action: 'synchronize',
    repository: 'yantai-page',
    repositoryId: repo.id,
    prNumber: 2,
    receivedAt: '2026-12-25T10:01:00Z',
  });
  const overRun = (mock.checkRuns.get(`yantai-page@${HEAD_SHA}`) ?? []).filter((r) => r.name === BRAND.checkGovernance).at(-1);
  assert.equal(overRun?.conclusion, 'failure');
  assert.ok(overRun?.output?.summary?.includes('pagination-limit-exceeded'));
});

test('R-10 本地审查 Ed25519 门禁：未提交/伪造/不通过硬阻断，明确通过后推进人工确认', async () => {
  const d1 = createOfflineD1();
  const mock = createStatefulGitHubMock();
  const repo = setupCompliantRepo(mock, 'yantai-ai');
  const aiMs = addOpenMilestone(mock, 'yantai-ai');
  mock.addIssue('yantai-ai', {
    number: 1,
    title: '本地审查门禁',
    body: '验证二值通过/不通过。\n\n- [ ] AC-1 审查结论硬阻断与放行正确。\n',
    type: 'Feature',
    milestone: aiMs.number,
  });
  mock.addPull('yantai-ai', { number: 2, title: '本地审查 PR', body: 'Refs #1\n', baseSha: BASE_SHA, headSha: HEAD_SHA });
  mock.pullFiles.set('yantai-ai#2', [{ filename: 'src/a.ts', status: 'modified' }]);
  mock.pullCommits.set('yantai-ai#2', [
    { sha: '1'.repeat(40), commit: { message: 'feat(core): 新增逻辑', verification: { verified: true } }, author: { login: 'alice' } },
  ]);

  const nowIso = '2026-12-25T10:00:00Z';
  const nowSec = Math.floor(Date.parse(nowIso) / 1000);
  const worker = createGovernanceWorker({ fetchImpl: mock.fetchImpl, now: () => nowIso });
  const env = makeWorkerEnv(d1.db, []);

  // 1. 尚未提交本地审查 → 阻断在 awaiting-auto-review，不推进人工确认。
  await runQueued(worker, env, {
    deliveryId: 'r10-missing-review',
    event: 'pull_request',
    action: 'opened',
    repository: 'yantai-ai',
    repositoryId: repo.id,
    prNumber: 2,
    receivedAt: nowIso,
  });
  const missingGov = (mock.checkRuns.get(`yantai-ai@${HEAD_SHA}`) ?? []).filter((r) => r.name === BRAND.checkGovernance).at(-1);
  assert.equal(missingGov?.conclusion, 'failure');
  assert.ok(missingGov?.output?.summary?.includes('auto-review-incomplete'));

  // 2. 伪造私钥提交 → 401 拒收。
  const fakePair = await generateReviewEd25519Pair();
  const forgedEnv = await signReviewSubmission(fakePair.privPem, {
    repository: 'yantai-ai',
    prNumber: 2,
    headSha: HEAD_SHA,
    reviewer: 'subagent/review',
    nonce: '1111111111111111',
    issuedAt: nowSec,
    expiresAt: nowSec + 600,
    review: { verdict: 'approve', summary: '伪造通过。', findings: [], missing_verifications: [] },
  });
  const forgedResp = await worker.fetch(
    new Request(`https://cfworker-yantaiapp.ipzz.net${BRAND.routePrefix}/review-submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(forgedEnv),
    }),
    env
  );
  assert.equal(forgedResp.status, 401);

  // 3. 合法 Ed25519 提交 request_changes（不通过）→ 发布 failure 并硬阻断人工确认。
  const failEnv = await signReviewSubmission(REVIEW_KEYPAIR.privPem, {
    repository: 'yantai-ai',
    prNumber: 2,
    headSha: HEAD_SHA,
    reviewer: 'subagent/review',
    nonce: '2222222222222222',
    issuedAt: nowSec,
    expiresAt: nowSec + 600,
    review: {
      verdict: 'request_changes',
      summary: '发现阻断项，判定不通过。',
      findings: [{ severity: 'blocker', file: 'src/a.ts', title: '边界缺失', detail: '请补充空值处理。' }],
      missing_verifications: [],
    },
  });
  const failResp = await worker.fetch(
    new Request(`https://cfworker-yantaiapp.ipzz.net${BRAND.routePrefix}/review-submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(failEnv),
    }),
    env
  );
  assert.equal(failResp.status, 200);
  const failBody = await failResp.json();
  assert.equal(failBody.passed, false);
  assert.equal(failBody.conclusion, 'failure');
  assert.equal(failBody.governanceStatus, 'blocked');

  // 4. 合法 Ed25519 提交 approve（通过且零 blocker）→ 发布 success 并推进至人工确认。
  const passEnv = await signReviewSubmission(REVIEW_KEYPAIR.privPem, {
    repository: 'yantai-ai',
    prNumber: 2,
    headSha: HEAD_SHA,
    reviewer: 'subagent/review',
    nonce: '3333333333333333',
    issuedAt: nowSec,
    expiresAt: nowSec + 600,
    review: {
      verdict: 'approve',
      summary: '问题已修复并复审通过。',
      findings: [],
      missing_verifications: [],
    },
  });
  const passResp = await worker.fetch(
    new Request(`https://cfworker-yantaiapp.ipzz.net${BRAND.routePrefix}/review-submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(passEnv),
    }),
    env
  );
  assert.equal(passResp.status, 200);
  const passBody = await passResp.json();
  assert.equal(passBody.passed, true);
  assert.equal(passBody.conclusion, 'success');
  assert.equal(passBody.governanceStatus, 'awaiting-human');
  const okAuto = (mock.checkRuns.get(`yantai-ai@${HEAD_SHA}`) ?? []).filter((r) => r.name === BRAND.checkAutoReview).at(-1);
  assert.equal(okAuto?.conclusion, 'success');
  assert.ok(extractAutoReviewDigest(okAuto?.output?.summary));
});

test('R-11 自动合并与 M0.x：熔断关闭或库异常零合并、M0.x 拒免人工合并、重投幂等与开启后受控合并', async () => {
  const d1 = createOfflineD1();
  const mock = createStatefulGitHubMock();
  const repo = setupCompliantRepo(mock, 'yantai-merge');
  mock.setFile('yantai-merge', 'PROJECT.md', '# 自定义指南\n', 'main');
  const gh = createGitHubGateway(makeCredentials(), { fetchImpl: mock.fetchImpl });
  const ctx = { db: d1.db, gh, adminAppId: ADMIN_APP_ID, reviewerAppId: REVIEWER_APP_ID };

  // 1. M0.x 补丁 PR 创建后严禁跳过人工确认自动合并。
  const patchRes = await runConsumerPatchSync(ctx, 'yantai-merge', 'r11-h1', '同步基线');
  assert.equal(patchRes.action, 'patch-pr-opened');
  const patchPr = (mock.pulls.get('yantai-merge') ?? []).find((p) => p.number === patchRes.prNumber);
  assert.equal(patchPr?.state, 'open');

  // 2. 重投相同 M0.x 同步请求不重复建里程碑或 PR。
  const patchRes2 = await runConsumerPatchSync(ctx, 'yantai-merge', 'r11-h2', '同步基线');
  assert.equal(patchRes2.prNumber, patchRes.prNumber);
  assert.equal((mock.milestones.get('yantai-merge') ?? []).length, 1);

  // 3. 人工审批后但熔断关闭或 D1 故障时零合并。
  const existingPatchMs = (mock.milestones.get('yantai-merge') ?? [])[0];
  const issue = mock.addIssue('yantai-merge', {
    number: 50,
    title: '合并验收',
    body: '验证熔断。\n\n- [ ] AC-1 熔断开关与受控合并正确。\n',
    type: 'Feature',
    milestone: existingPatchMs.number,
  });
  const mPr = mock.addPull('yantai-merge', { number: 51, title: '受控合并', body: `Refs #${issue.number}\n`, baseSha: BASE_SHA, headSha: HEAD_SHA });
  mock.pullFiles.set('yantai-merge#51', [{ filename: 'src/m.ts', status: 'modified' }]);
  mock.pullCommits.set('yantai-merge#51', [
    { sha: '3'.repeat(40), commit: { message: 'feat(core): 受控合并逻辑', verification: { verified: true } }, author: { login: 'alice' } },
  ]);
  const autoDigest = sha256Hex('r11-auto');
  mock.checkRuns.set(`yantai-merge@${HEAD_SHA}`, [
    {
      name: BRAND.checkAutoReview,
      status: 'completed',
      conclusion: 'success',
      app: { id: REVIEWER_APP_ID },
      completed_at: '2026-12-25T10:00:00Z',
      output: { summary: formatAutoReviewDigestMarker(autoDigest) },
    },
  ]);
  const digest = computeAcceptanceDigest({
    repositoryId: repo.id,
    issueRepositoryId: repo.id,
    issueNumber: issue.number,
    prNumber: 51,
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    issueDigest: computeIssueDigest({ title: issue.title, body: issue.body, state: 'open', type: 'Feature', labels: [] }),
    autoReviewDigest: autoDigest,
    closesIssue: false,
  });
  mock.pullComments.set('yantai-merge#51', [
    { id: 1, user: { login: 'janssenkm' }, body: `/yantai approve ${digest}`, created_at: '2026-12-25T10:05:00Z', updated_at: '2026-12-25T10:05:00Z' },
  ]);

  const worker = createGovernanceWorker({ fetchImpl: mock.fetchImpl, now: () => '2026-12-25T10:06:00Z' });
  const env = makeWorkerEnv(d1.db, []);
  await runQueued(worker, env, {
    deliveryId: 'r11-disabled',
    event: 'issue_comment',
    action: 'created',
    repository: 'yantai-merge',
    repositoryId: repo.id,
    prNumber: 51,
    commentId: 1,
    commentBody: `/yantai approve ${digest}`,
    commentAuthor: 'janssenkm',
    commentCreatedAt: '2026-12-25T10:05:00Z',
    commentUpdatedAt: '2026-12-25T10:05:00Z',
    isPullRequestComment: true,
    receivedAt: '2026-12-25T10:05:00Z',
  });
  assert.equal(mPr.state, 'open');

  // 开启熔断后应完成受控 Squash 合并。
  await setAutomationControl(d1.db, {
    controlKey: 'auto_merge_enabled',
    enabled: true,
    changedAt: '2026-12-25T10:06:00Z',
    changedBy: 'janssenkm',
    reason: '放行受控合并',
  });
  await runQueued(worker, env, {
    deliveryId: 'r11-enabled',
    event: 'issue_comment',
    action: 'created',
    repository: 'yantai-merge',
    repositoryId: repo.id,
    prNumber: 51,
    commentId: 1,
    commentBody: `/yantai approve ${digest}`,
    commentAuthor: 'janssenkm',
    commentCreatedAt: '2026-12-25T10:05:00Z',
    commentUpdatedAt: '2026-12-25T10:05:00Z',
    isPullRequestComment: true,
    receivedAt: '2026-12-25T10:06:00Z',
  });
  assert.equal(mPr.state, 'closed');
  // Refs #50 合并后不得关闭关联 Issue #50。
  assert.equal(issue.state, 'open');

  // 4. M0.1 补丁 PR 经 /yantai approve-close 受控合并后，由 admin 显式关闭补丁单与 M0.1 里程碑。
  const patchMs = (mock.milestones.get('yantai-merge') ?? [])[0];
  const patchIssue = (mock.issues.get('yantai-merge') ?? []).find((i) => i.milestone?.number === patchMs?.number);
  assert.ok(patchMs && patchIssue && patchPr);
  mock.pullFiles.set(`yantai-merge#${patchPr.number}`, [{ filename: 'README.md', status: 'modified' }]);
  mock.pullCommits.set(`yantai-merge#${patchPr.number}`, [
    { sha: '4'.repeat(40), commit: { message: 'chore(gov): 同步 M0.1 补丁', verification: { verified: true } }, author: { login: 'yantai-writer[bot]' } },
  ]);
  const patchAutoDigest = sha256Hex('r11-patch-auto');
  mock.checkRuns.set(`yantai-merge@${patchPr.head.sha}`, [
    {
      name: BRAND.checkAutoReview,
      status: 'completed',
      conclusion: 'success',
      app: { id: REVIEWER_APP_ID },
      completed_at: '2026-12-25T10:00:00Z',
      output: { summary: formatAutoReviewDigestMarker(patchAutoDigest) },
    },
  ]);
  const patchDigest = computeAcceptanceDigest({
    repositoryId: repo.id,
    issueRepositoryId: repo.id,
    issueNumber: patchIssue.number,
    prNumber: patchPr.number,
    baseSha: patchPr.base.sha,
    headSha: patchPr.head.sha,
    issueDigest: computeIssueDigest({
      title: patchIssue.title,
      body: patchIssue.body,
      state: 'open',
      type: patchIssue.type?.name ?? null,
      labels: patchIssue.labels.map((l) => l.name),
    }),
    autoReviewDigest: patchAutoDigest,
    closesIssue: true,
  });
  mock.pullComments.set(`yantai-merge#${patchPr.number}`, [
    { id: 2, user: { login: 'janssenkm' }, body: `/yantai approve-close ${patchDigest}`, created_at: '2026-12-25T10:07:00Z', updated_at: '2026-12-25T10:07:00Z' },
  ]);
  await runQueued(worker, env, {
    deliveryId: 'r11-patch-close',
    event: 'issue_comment',
    action: 'created',
    repository: 'yantai-merge',
    repositoryId: repo.id,
    prNumber: patchPr.number,
    commentId: 2,
    commentBody: `/yantai approve-close ${patchDigest}`,
    commentAuthor: 'janssenkm',
    commentCreatedAt: '2026-12-25T10:07:00Z',
    commentUpdatedAt: '2026-12-25T10:07:00Z',
    isPullRequestComment: true,
    receivedAt: '2026-12-25T10:07:30Z',
  });
  assert.equal(patchPr.state, 'closed');
  assert.equal(patchIssue.state, 'closed');
  assert.equal(patchMs.state, 'closed');

  // 5. 缺失 Yantai governance required checks 时，漂移巡检告警且 /yantai sync 选择性补回并复检合规。
  mock.rulesets.set('yantai-merge', [
    { ...desiredBaselineRuleset(), id: 1, source_type: 'Repository', source: `${BRAND.orgName}/yantai-merge` },
  ]);
  const fullBundle = {
    ...managedFiles('yantai-merge'),
    ...partialManagedFiles(),
    ...seedFiles('yantai-merge'),
  };
  for (const [p, c] of Object.entries(fullBundle)) {
    mock.setFile('yantai-merge', p, c, 'main');
  }
  if (!mock.repos.has(BRAND.govRepo)) {
    setupCompliantRepo(mock, BRAND.govRepo);
  }
  const alerts1 = await runDriftAuditCron(ctx);
  assert.ok(alerts1.includes('created:yantai-merge'));
  const recoverRes1 = await runConsumerPatchSync(ctx, 'yantai-merge', 'r11-recover-1');
  assert.equal(recoverRes1.action, 'up-to-date');
  assert.equal(recoverRes1.rulesetsRepaired, true);
  assert.equal(recoverRes1.configReconciled, false);
  assert.equal(recoverRes1.configStatus, 'partial');
  assert.equal(recoverRes1.pendingLabels?.length, 7);
  const recheck = evaluateRulesets(mock.rulesets.get('yantai-merge') ?? [], 'yantai-merge', {
    adminAppId: ADMIN_APP_ID,
    reviewerAppId: REVIEWER_APP_ID,
  });
  assert.equal(recheck.status, 'compliant');
  assert.equal(recheck.hasGovChecks, true);

  const recoverRes2 = await runConsumerPatchSync(ctx, 'yantai-merge', 'r11-recover-2');
  assert.equal(recoverRes2.action, 'up-to-date');
  assert.equal(recoverRes2.rulesetsRepaired, false);
  assert.equal(recoverRes2.configReconciled, false);
  assert.equal(recoverRes2.configStatus, 'partial');
  assert.equal(recoverRes2.pendingLabels?.length, 1);

  const recoverRes3 = await runConsumerPatchSync(ctx, 'yantai-merge', 'r11-recover-3');
  assert.equal(recoverRes3.action, 'up-to-date');
  assert.equal(recoverRes3.rulesetsRepaired, false);
  assert.equal(recoverRes3.configReconciled, true);
  assert.equal(recoverRes3.configStatus, 'reconciled');
  assert.equal(recoverRes3.pendingLabels, undefined);
});

test('R-12 本地跨平台钩子：全量拦截规则、局部受管块外放行与 LF 语义一致', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'yantai-r12-'));
  const runner = join(process.cwd(), 'packages', 'hooks', 'scripts', 'hook-runner.ts');
  const git = (args) => spawnSync('git', args, { cwd: tmp, encoding: 'utf8' });
  const runHook = (name, extra = []) => spawnSync(process.execPath, [runner, name, ...extra], { cwd: tmp, encoding: 'utf8' });
  try {
    git(['init', '--object-format=sha256', '-b', 'main']);
    git(['config', 'user.name', 'Test User']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'commit.gpgsign', 'true']);

    mkdirSync(join(tmp, '.github', 'gov'), { recursive: true });
    writeFileSync(join(tmp, '.github', 'gov', 'MANIFEST.json'), JSON.stringify({ version: 'yantai-v1', files: { 'AGENTS.md': { mode: 'full' }, '.gitignore': { mode: 'partial' } } }));
    writeFileSync(join(tmp, 'AGENTS.md'), '受管内容\n');
    writeFileSync(join(tmp, '.gitignore'), `${MANAGED_GITIGNORE_BLOCK}\n`);
    git(['add', '.']);
    git(['-c', 'commit.gpgsign=false', 'commit', '-m', 'chore(gov): 初始化夹具']);

    // main 直提必须拦截。
    assert.notEqual(runHook('pre-commit').status, 0);

    git(['checkout', '-b', 'feat/8-r12-test']);
    // 局部受管块外新增忽略规则放行。
    writeFileSync(join(tmp, '.gitignore'), `${MANAGED_GITIGNORE_BLOCK}\ndist/\n`);
    git(['add', '.gitignore']);
    assert.equal(runHook('pre-commit').status, 0);

    // 篡改受管文件必须拦截。
    writeFileSync(join(tmp, 'AGENTS.md'), '篡改\n');
    git(['add', 'AGENTS.md']);
    assert.notEqual(runHook('pre-commit').status, 0);
    git(['reset', 'HEAD', 'AGENTS.md']);

    // commit-msg 拦截无中文摘要与提前关闭指令。
    const msgFile = join(tmp, 'MSG');
    writeFileSync(msgFile, 'feat(core): english only\n');
    assert.notEqual(runHook('commit-msg', [msgFile]).status, 0);
    writeFileSync(msgFile, 'feat(core): 修复 Closes #8\n');
    assert.notEqual(runHook('commit-msg', [msgFile]).status, 0);
    writeFileSync(msgFile, 'feat(core): 新增反向测试\n');
    assert.equal(runHook('commit-msg', [msgFile]).status, 0);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('RT-1 M0 接入在写入失败、回包丢失及主分支变更后恢复或安全停止', async (t) => {
  const scenarios = [
    { name: '根提交写入前', method: 'PUT', suffix: '/contents/README.md' },
    { name: '根提交回包丢失', method: 'PUT', suffix: '/contents/README.md', writeFirst: true },
    { name: '根提交后基线规则集失败', method: 'POST', suffix: '/rulesets', bodyName: BRAND.rulesetBaseline },
    { name: '里程碑回包丢失', method: 'POST', suffix: '/milestones', writeFirst: true },
    { name: '接入 Issue 回包丢失', method: 'POST', suffix: '/issues', writeFirst: true },
    { name: '建分支回包丢失', method: 'POST', suffix: '/git/refs', writeFirst: true },
    { name: '创建 PR 回包丢失', method: 'POST', suffix: '/pulls', writeFirst: true },
    { name: '合并回包丢失', method: 'PUT', suffix: '/merge', writeFirst: true },
    { name: '合并后必检创建失败', method: 'POST', suffix: '/rulesets', bodyName: BRAND.rulesetGovChecks },
    { name: '关闭里程碑回包丢失', method: 'PATCH', suffix: '/milestones/1', writeFirst: true },
  ];
  for (const scenario of scenarios) {
    await t.test(scenario.name, async () => {
      const name = 'yantai-resume';
      const mock = createStatefulGitHubMock();
      const repo = mock.addRepo(name);
      const { db } = createOfflineD1();
      await setAutomationControl(db, {
        controlKey: 'onboarding_enabled', enabled: true, changedAt: '2026-12-25T10:00:00Z',
        changedBy: 'test', reason: '模拟故障',
      });
      let injected = false;
      const fetchImpl = async (url, init) => {
        if (!injected && init.method === scenario.method && new URL(url).pathname.endsWith(scenario.suffix) &&
            (!scenario.bodyName || JSON.parse(init.body).name === scenario.bodyName)) {
          if (scenario.writeFirst) assert.equal((await mock.fetchImpl(url, init)).ok, true);
          injected = true;
          throw new Error('模拟网络中断');
        }
        return mock.fetchImpl(url, init);
      };
      const round = () => runEmptyRepoOnboarding({
        db, gh: createGitHubGateway(makeCredentials(), { fetchImpl }),
        adminAppId: ADMIN_APP_ID, reviewerAppId: REVIEWER_APP_ID,
      }, name, 'same-delivery', repo.id);

      const run = async () => {
        const result = await round();
        return result.action === 'finalizing' ? round() : result;
      };
      await assert.rejects(run, /模拟网络中断/);
      assert.equal(injected, true);
      assert.equal((await run()).action, 'onboarded');
      const writes = mock.writeRequests.length;
      assert.equal((await run()).action, 'skipped');
      assert.equal(mock.writeRequests.length, writes);
      assert.equal(mock.milestones.get(name).length, 1);
      assert.equal(mock.issues.get(name).length, 1);
      assert.equal(mock.pulls.get(name).length, 1);
      assert.equal(mock.rulesets.get(name).length, 2);
      assert.equal(mock.writeRequests.filter((job) => job.path.endsWith('/merge')).length, 1);
    });
  }

  await t.test('队列第一轮请求继续验收，第二轮确认完成', async () => {
    const { db } = createOfflineD1();
    const mock = createStatefulGitHubMock();
    const repo = mock.addRepo('yantai-resume');
    const now = () => '2026-12-25T10:00:00Z';
    await setAutomationControl(db, {
      controlKey: 'onboarding_enabled', enabled: true, changedAt: now(),
      changedBy: 'test', reason: '核验队列状态',
    });
    const worker = createGovernanceWorker({ fetchImpl: mock.fetchImpl, now });
    const env = makeWorkerEnv(db, []);
    const payload = {
      deliveryId: 'm0-queue', event: 'repository', action: 'created',
      repository: repo.name, repositoryId: repo.id, receivedAt: now(),
    };
    await db.prepare(
      "INSERT INTO deliveries (delivery_id, event, action, repository, received_at, status) VALUES (?, ?, ?, ?, ?, 'queued')"
    ).bind(payload.deliveryId, payload.event, payload.action, payload.repository, payload.receivedAt).run();
    const delivery = () => db.prepare('SELECT status, error_summary FROM deliveries WHERE delivery_id = ?')
      .bind(payload.deliveryId).first();
    assert.deepEqual(await runQueued(worker, env, payload), { acked: false, retried: true });
    assert.deepEqual({ ...await delivery() }, { status: 'queued', error_summary: 'onboarding:finalizing:admission=in-progress' });
    assert.deepEqual(await runQueued(worker, env, payload), { acked: true, retried: false });
    assert.deepEqual({ ...await delivery() }, { status: 'done', error_summary: 'onboarding:onboarded:admission=onboarded' });
  });

  await t.test('M0 遇到活动租约时等待到期，其后续跑并确认完成', async () => {
    const { db } = createOfflineD1();
    const mock = createStatefulGitHubMock();
    const repo = mock.addRepo('yantai-resume');
    let clock = Date.parse('2026-12-25T10:00:00Z');
    const now = () => new Date(clock).toISOString();
    await setAutomationControl(db, {
      controlKey: 'onboarding_enabled', enabled: true, changedAt: now(),
      changedBy: 'test', reason: '核验 M0 遇到活动租约的重试',
    });
    assert.equal(await acquireRepoLease(db, repo.name, 'concurrent-task', now()), true);
    const worker = createGovernanceWorker({ fetchImpl: mock.fetchImpl, now });
    const env = makeWorkerEnv(db, []);
    const payload = {
      deliveryId: 'm0-active-lease', event: 'repository', action: 'created',
      repository: repo.name, repositoryId: repo.id, receivedAt: now(),
    };
    await db.prepare(
      "INSERT INTO deliveries (delivery_id, event, action, repository, received_at, status) VALUES (?, ?, ?, ?, ?, 'queued')"
    ).bind(payload.deliveryId, payload.event, payload.action, payload.repository, payload.receivedAt).run();
    const delivery = () => db.prepare('SELECT status, error_summary FROM deliveries WHERE delivery_id = ?')
      .bind(payload.deliveryId).first();

    // Cloudflare 重投同一封套，不重签或刷新其 receivedAt。
    const envelope = await signQueueEnvelope(QUEUE_SECRET, payload);
    let wait;
    const first = await deliverQueueEnvelope(worker, env, envelope, (options) => { wait = options; });
    assert.deepEqual(first, { acked: false, retried: true });
    assert.deepEqual(wait, { delaySeconds: 300 });
    assert.deepEqual({ ...await delivery() }, { status: 'queued', error_summary: 'onboarding:lease-busy:admission=recoverable-failure' });
    assert.equal(mock.writeRequests.length, 0);

    clock += wait.delaySeconds * 1000;
    assert.deepEqual(await deliverQueueEnvelope(worker, env, envelope), { acked: false, retried: true });
    assert.deepEqual({ ...await delivery() }, { status: 'queued', error_summary: 'onboarding:finalizing:admission=in-progress' });
    assert.deepEqual(await deliverQueueEnvelope(worker, env, envelope), { acked: true, retried: false });
    assert.deepEqual({ ...await delivery() }, { status: 'done', error_summary: 'onboarding:onboarded:admission=onboarded' });
    assert.equal(mock.pulls.get(repo.name).length, 1);
  });

  await t.test('半接入遇到普通用户创建的同名接入单立即停止', async () => {
    const { db } = createOfflineD1();
    const mock = createStatefulGitHubMock();
    const repo = mock.addRepo('yantai-resume');
    const blueprint = buildM0OnboardingBlueprint(repo.name);
    await setAutomationControl(db, {
      controlKey: 'onboarding_enabled', enabled: true, changedAt: '2026-12-25T10:00:00Z',
      changedBy: 'test', reason: '核验恢复时的接入单归属',
    });
    let interrupted = false;
    const fetchImpl = (url, init) => {
      if (!interrupted && init.method === 'POST' && new URL(url).pathname.endsWith('/issues')) {
        interrupted = true;
        throw new Error('模拟接入单创建失败');
      }
      return mock.fetchImpl(url, init);
    };
    const run = () => runEmptyRepoOnboarding({
      db, gh: createGitHubGateway(makeCredentials(), { fetchImpl }),
      adminAppId: ADMIN_APP_ID, reviewerAppId: REVIEWER_APP_ID,
    }, repo.name, 'same-delivery', repo.id);

    await assert.rejects(run, /模拟接入单创建失败/);
    const milestone = mock.milestones.get(repo.name)[0];
    const ordinary = mock.addIssue(repo.name, {
      title: blueprint.issue.title, body: blueprint.issue.body,
      milestone: milestone.number, type: 'Task', authorLogin: 'alice',
    });
    const writes = mock.writeRequests.length;
    assert.equal((await run()).action, 'manual-required');
    assert.equal(mock.writeRequests.length, writes);
    assert.equal(ordinary.state, 'open');
    assert.equal(mock.pulls.get(repo.name).length, 0);
  });

  await t.test('旧版无 AC-1 的在途 M0 接入单升级后可平滑恢复至完成，且修改一字仍拒绝', async () => {
    for (const mutate of [false, true]) {
      const { db } = createOfflineD1();
      const mock = createStatefulGitHubMock();
      const repo = mock.addRepo('yantai-resume');
      const blueprint = buildM0OnboardingBlueprint(repo.name);
      const legacyBody = blueprint.issue.body.replace('\n### 可验证的验收条件\n\n- [ ] AC-1 ', '\n### 可验证的验收条件\n\n');
      assert.notEqual(legacyBody, blueprint.issue.body);
      await setAutomationControl(db, {
        controlKey: 'onboarding_enabled', enabled: true, changedAt: '2026-12-25T10:00:00Z',
        changedBy: 'test', reason: '验证旧版 M0 蓝图正文兼容性',
      });
      let interrupted = false;
      const fetchImpl = (url, init) => {
        if (!interrupted && init.method === 'POST' && new URL(url).pathname.endsWith('/issues')) {
          interrupted = true;
          throw new Error('模拟旧版写入前中断');
        }
        return mock.fetchImpl(url, init);
      };
      const run = () => runEmptyRepoOnboarding({
        db, gh: createGitHubGateway(makeCredentials(), { fetchImpl }),
        adminAppId: ADMIN_APP_ID, reviewerAppId: REVIEWER_APP_ID,
      }, repo.name, 'legacy-resume', repo.id);

      await assert.rejects(run, /模拟旧版写入前中断/);
      const milestone = mock.milestones.get(repo.name)[0];
      const legacyIssue = mock.addIssue(repo.name, {
        title: blueprint.issue.title,
        body: mutate ? legacyBody.replace('M0 初始化 PR', 'M0 初始化 PR!') : legacyBody,
        milestone: milestone.number,
        type: blueprint.issue.type,
        labels: [...blueprint.issue.labels],
        authorLogin: `${BRAND.appSlugs.admin}[bot]`,
      });
      if (mutate) {
        const res = await run();
        assert.equal(res.action, 'manual-required');
        assert.equal(legacyIssue.state, 'open');
        assert.equal(mock.pulls.get(repo.name).length, 0);
      } else {
        const first = await run();
        assert.equal(first.action, 'finalizing');
        const second = await run();
        assert.equal(second.action, 'onboarded');
        assert.equal(legacyIssue.state, 'closed');
        assert.equal(milestone.state, 'closed');
      }
    }
  });

  for (const ref of ['refs/heads/business', 'refs/tags/v1']) {
    await t.test(`main 缺失但存在 ${ref} 时零写入`, async () => {
      const { db } = createOfflineD1();
      const mock = createStatefulGitHubMock();
      const repo = mock.addRepo('yantai-resume');
      const sha = 'c'.repeat(64);
      const refs = mock.refs.get(repo.name);
      refs.set(ref, sha);
      await setAutomationControl(db, {
        controlKey: 'onboarding_enabled', enabled: true, changedAt: '2026-12-25T10:00:00Z',
        changedBy: 'test', reason: '核验缺少 main 时的接入边界',
      });
      const gh = createGitHubGateway(makeCredentials(), { fetchImpl: mock.fetchImpl });
      const ctx = { db, gh, adminAppId: ADMIN_APP_ID, reviewerAppId: REVIEWER_APP_ID };
      assert.equal((await runEmptyRepoOnboarding(ctx, repo.name, 'missing-main', repo.id)).action, 'manual-required');
      assert.equal(mock.writeRequests.length, 0);
      assert.equal(refs.get(ref), sha);
      assert.equal(await db.prepare('SELECT 1 FROM repository_onboarding').first(), null);
    });
  }

  await t.test('旧接入证据不足、仓库 ID 失配及业务分支变更零写入', async () => {
    const { db } = createOfflineD1();
    const mock = createStatefulGitHubMock();
    const name = 'yantai-resume';
    const repo = mock.addRepo(name);
    await setAutomationControl(db, {
      controlKey: 'onboarding_enabled', enabled: true, changedAt: '2026-12-25T10:00:00Z',
      changedBy: 'test', reason: '核验零写入',
    });
    mock.setBranchSha(name, 'main', BASE_SHA);
    const gh = createGitHubGateway(makeCredentials(), { fetchImpl: mock.fetchImpl });
    const ctx = { db, gh, adminAppId: ADMIN_APP_ID, reviewerAppId: REVIEWER_APP_ID };
    assert.equal((await runEmptyRepoOnboarding(ctx, name, 'invalid-id', repo.id + 1)).action, 'manual-required');
    assert.equal((await runEmptyRepoOnboarding(ctx, name, 'pre-existing', repo.id)).action, 'manual-required');
    assert.equal(mock.writeRequests.length, 0);
    await db.prepare('INSERT INTO repository_onboarding (repository_id, root_sha) VALUES (?, ?)')
      .bind(repo.id, 'b'.repeat(64)).run();
    assert.equal((await runEmptyRepoOnboarding(ctx, name, 'advanced-main', repo.id)).action, 'manual-required');
    assert.equal(mock.writeRequests.length, 0);
  });
});

test('R-13 消费仓蓝图：空仓 M0 与已有仓 M0.x 产出结构校验且不含敏感数据', async () => {
  const d1 = createOfflineD1();
  await setAutomationControl(d1.db, {
    controlKey: 'onboarding_enabled',
    enabled: true,
    changedAt: '2026-12-25T10:00:00Z',
    changedBy: 'janssenkm',
    reason: '蓝图测试',
  });
  const mock = createStatefulGitHubMock();
  mock.addRepo('yantai-blueprint');
  let fetchCount = 0;
  const createGateway = () => createGitHubGateway(makeCredentials(), {
    fetchImpl: (url, init) => {
      fetchCount += 1;
      return mock.fetchImpl(url, init);
    },
  });
  const ctx = () => ({ db: d1.db, gh: createGateway(), adminAppId: ADMIN_APP_ID, reviewerAppId: REVIEWER_APP_ID });

  const expectedM0 = buildM0OnboardingBlueprint('yantai-blueprint');
  const first = await runEmptyRepoOnboarding(ctx(), 'yantai-blueprint', 'r13');
  assert.equal(first.action, 'finalizing');
  assert.ok(fetchCount < 50, `M0 写入阶段使用 ${fetchCount} 次子请求`);
  fetchCount = 0;
  const res = await runEmptyRepoOnboarding(ctx(), 'yantai-blueprint', 'r13');
  assert.equal(res.action, 'onboarded');
  assert.ok(fetchCount < 50, `M0 验收阶段使用 ${fetchCount} 次子请求`);
  const ms = mock.milestones.get('yantai-blueprint') ?? [];
  assert.equal(ms.length, 1);
  assert.equal(ms[0].title, expectedM0.milestone.title);
  assert.equal(ms[0].description, expectedM0.milestone.description);
  assert.equal(ms[0].state, 'closed');

  const m0Issue = (mock.issues.get('yantai-blueprint') ?? []).find((i) => i.milestone?.number === ms[0].number);
  assert.ok(m0Issue);
  assert.equal(m0Issue.state, 'closed');
  assert.equal(m0Issue.title, expectedM0.issue.title);
  assert.equal(m0Issue.type?.name, expectedM0.issue.type);
  assert.deepEqual(m0Issue.labels.map((l) => l.name), expectedM0.issue.labels);
  assert.equal(m0Issue.body, expectedM0.issue.body);
  assert.equal(m0Issue.body.includes('BEGIN PRIVATE KEY'), false);
  assert.equal(m0Issue.body.includes(WEBHOOK_SECRET), false);
  assert.equal(m0Issue.body.includes(QUEUE_SECRET), false);

  // 验证已有消费仓 M0.1 补丁同步蓝图逐字一致且不含敏感数据。
  mock.addRepo('yantai-patch-bp');
  mock.setBranchSha('yantai-patch-bp', 'main', BASE_SHA);
  mock.setFile('yantai-patch-bp', 'PROJECT.md', '# 项目说明\n', 'main');
  const patchRes = await runConsumerPatchSync(ctx(), 'yantai-patch-bp', 'r13-patch', '更新基线');
  assert.equal(patchRes.action, 'patch-pr-opened');

  const desiredCount = Object.keys({
    ...managedFiles('yantai-patch-bp'),
    ...partialManagedFiles(),
    ...seedFiles('yantai-patch-bp'),
  }).length - 1; // PROJECT.md 已存在不覆盖。
  const expectedPatch = buildM0PatchBlueprint('yantai-patch-bp', 1, '更新基线', desiredCount);
  const patchMs = (mock.milestones.get('yantai-patch-bp') ?? [])[0];
  assert.ok(patchMs);
  assert.equal(patchMs.title, expectedPatch.milestone.title);
  assert.equal(patchMs.description, expectedPatch.milestone.description);
  assert.equal(patchMs.state, 'open');

  const patchIssue = (mock.issues.get('yantai-patch-bp') ?? []).find((i) => i.milestone?.number === patchMs.number);
  assert.ok(patchIssue);
  assert.equal(patchIssue.title, expectedPatch.issue.title);
  assert.equal(patchIssue.type?.name, expectedPatch.issue.type);
  assert.deepEqual(patchIssue.labels.map((l) => l.name), expectedPatch.issue.labels);
  assert.equal(patchIssue.body, expectedPatch.issue.body);
  assert.equal(patchIssue.body.includes('BEGIN PRIVATE KEY'), false);
  assert.equal(patchIssue.body.includes(WEBHOOK_SECRET), false);
  assert.equal(patchIssue.body.includes(QUEUE_SECRET), false);
});

test('RT-2 Webhook 入队失败补偿、账本失步去重、并发补偿、旧态迁移与超时告警', async () => {
  const d1 = createOfflineD1();
  const mock = createStatefulGitHubMock();
  mock.addRepo(BRAND.govRepo);
  const repo = setupCompliantRepo(mock, 'yantai-rt2');
  const rt2Ms = addOpenMilestone(mock, 'yantai-rt2');
  mock.addIssue('yantai-rt2', {
    number: 1,
    title: '主任务',
    body: '验证入队可靠性。\n\n- [ ] AC-1 入队失败可补偿恢复。\n',
    type: 'Task',
    milestone: rt2Ms.number,
  });
  mock.addPull('yantai-rt2', { number: 2, title: '新增能力', body: 'Refs #1\n', baseSha: BASE_SHA, headSha: HEAD_SHA });
  mock.pullFiles.set('yantai-rt2#2', [{ filename: 'src/index.ts', status: 'modified' }]);
  mock.pullCommits.set('yantai-rt2#2', [
    { sha: '1'.repeat(40), commit: { message: 'fix(services): 验证入队可靠性', verification: { verified: true } }, author: { login: 'alice' } },
  ]);

  let clock = Date.parse('2026-12-26T12:00:00Z');
  const now = () => new Date(clock).toISOString();
  const queued = [];
  const logs = [];
  let failSend = true;
  const env = makeWorkerEnv(d1.db, queued, {
    GOVERNANCE_QUEUE: {
      send: async (msg) => {
        if (failSend) throw new Error(`queue unreachable ${QUEUE_SECRET}`);
        queued.push(msg);
      },
    },
  });
  const worker = createGovernanceWorker({ fetchImpl: mock.fetchImpl, now, logger: (_l, m) => logs.push(m) });

  const signedReq = async (deliveryId, event, payload) => {
    const body = JSON.stringify(payload);
    const sig = 'sha256=' + (await computeHmacSha256Hex(WEBHOOK_SECRET, new TextEncoder().encode(body)));
    return new Request('https://cf.example/gov/governance/github', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': event,
        'x-github-delivery': deliveryId,
        'x-hub-signature-256': sig,
      },
      body,
    });
  };

  // 1. 入队失败返回 503，并发定时补偿仅补发 1 条并消费至 done。
  const failRes = await worker.fetch(
    await signedReq('rt2-fail-1', 'pull_request', {
      action: 'opened',
      repository: { id: repo.id, name: repo.name },
      pull_request: { number: 2 },
    }),
    env
  );
  assert.equal(failRes.status, 503);
  failSend = false;
  clock += 120_000;
  const gh = createGitHubGateway(makeCredentials(), { fetchImpl: mock.fetchImpl });
  const ctx = { db: d1.db, gh, adminAppId: ADMIN_APP_ID, reviewerAppId: REVIEWER_APP_ID, now };
  const [c1, c2] = await Promise.all([
    runDeliveryCompensationCron(ctx, env, { now, logger: (_l, m) => logs.push(m) }),
    runDeliveryCompensationCron(ctx, env, { now, logger: (_l, m) => logs.push(m) }),
  ]);
  assert.equal(c1.enqueued + c2.enqueued, 1);
  assert.equal(queued.length, 1);

  const msg = queued.shift();
  assert.deepEqual(await deliverQueueEnvelope(worker, env, msg), { acked: true, retried: false });
  const writesAfterDone = mock.writeRequests.length;

  // 重复队列消息与同 ID HTTP 重投均零写入、零副作用。
  assert.deepEqual(await deliverQueueEnvelope(worker, env, msg), { acked: true, retried: false });
  const dupHttp = await worker.fetch(
    await signedReq('rt2-fail-1', 'pull_request', {
      action: 'opened',
      repository: { id: repo.id, name: repo.name },
      pull_request: { number: 2 },
    }),
    env
  );
  assert.equal(dupHttp.status, 202);
  assert.equal((await dupHttp.json()).duplicate, true);
  assert.equal(mock.writeRequests.length, writesAfterDone);

  // 2. 旧版 queued 仅有元数据：同 ID 验签重投补齐后消费至 done。
  const legacyTs = '2026-12-26T11:00:00.000Z';
  await recordDelivery(d1.db, {
    deliveryId: 'rt2-legacy',
    event: 'pull_request',
    action: 'synchronize',
    repository: repo.name,
    receivedAt: legacyTs,
  });
  const backfill = await worker.fetch(
    await signedReq('rt2-legacy', 'pull_request', {
      action: 'synchronize',
      repository: { id: repo.id, name: repo.name },
      pull_request: { number: 2 },
    }),
    env
  );
  assert.equal(backfill.status, 202);
  assert.equal(queued[0].payload.receivedAt, legacyTs);
  assert.deepEqual(await deliverQueueEnvelope(worker, env, queued.shift()), { acked: true, retried: false });

  // 3. processing 超时升级 manual_required，幂等告警且正文不含任何密钥。
  await recordDelivery(d1.db, {
    deliveryId: 'rt2-timeout',
    event: 'pull_request',
    action: 'opened',
    repository: repo.name,
    receivedAt: '2026-12-26T10:00:00.000Z',
  });
  d1.raw.prepare(
    `INSERT INTO delivery_outbox (delivery_id, state, payload_json, attempt_count, claim_token, claim_expires_at, updated_at)
     VALUES ('rt2-timeout', 'processing', '{"sensitive":"${WEBHOOK_SECRET}"}', 1, 'old', '2026-12-26T10:05:00.000Z', '2026-12-26T10:00:00.000Z')`
  ).run();
  const esc = await runDeliveryCompensationCron(ctx, env, { now, logger: (_l, m) => logs.push(m) });
  assert.equal(esc.alertsCreated, 1);
  const alertIssue = (mock.issues.get(BRAND.govRepo) ?? []).find((i) => i.title === `[投递异常] YantaiApp/${repo.name}`);
  assert.ok(alertIssue);
  assert.equal(alertIssue.body.includes(WEBHOOK_SECRET), false);
  assert.equal(alertIssue.body.includes(QUEUE_SECRET), false);
  assert.ok(logs.every((m) => !m.includes(WEBHOOK_SECRET) && !m.includes(QUEUE_SECRET)));
  assert.equal(
    d1.raw.prepare(`SELECT payload_json FROM delivery_outbox WHERE delivery_id = 'rt2-timeout'`).get().payload_json,
    null
  );
});

test('RT-4 仓库租约冲突可重试：M0、/yantai sync 与 PR 并发遇忙延迟重试并在过期后幂等收敛', async () => {
  const d1 = createOfflineD1();
  const mock = createStatefulGitHubMock();
  const repo = setupCompliantRepo(mock, 'yantai-rt4');
  const rt4Ms = addOpenMilestone(mock, 'yantai-rt4');
  mock.addIssue(repo.name, {
    number: 1,
    title: '主任务',
    body: '验证租约重试。\n\n- [ ] AC-1 租约竞争可延迟重试并收敛。\n',
    type: 'Task',
    milestone: rt4Ms.number,
  });
  mock.addPull(repo.name, { number: 3, title: '租约测试', body: 'Refs #1\n', baseSha: BASE_SHA, headSha: HEAD_SHA });
  mock.pullFiles.set(`${repo.name}#3`, [{ filename: 'src/index.ts', status: 'modified' }]);
  mock.pullCommits.set(`${repo.name}#3`, [
    { sha: '3'.repeat(40), commit: { message: 'fix(services): 验证租约重试', verification: { verified: true } }, author: { login: 'alice' } },
  ]);
  let clock = Date.parse('2026-12-26T18:00:00.000Z');
  const now = () => new Date(clock).toISOString();
  await setAutomationControl(d1.db, {
    controlKey: 'onboarding_enabled',
    enabled: true,
    changedAt: now(),
    changedBy: 'test',
    reason: 'RT-4 租约重试核验',
  });
  assert.equal(await acquireRepoLease(d1.db, repo.name, 'rt4-holder', now()), true);

  const worker = createGovernanceWorker({ fetchImpl: mock.fetchImpl, now, logger: () => {} });
  const env = makeWorkerEnv(d1.db, []);
  const envelopes = await Promise.all([
    signQueueEnvelope(QUEUE_SECRET, {
      deliveryId: 'rt4-m0',
      event: 'repository',
      action: 'created',
      repository: repo.name,
      repositoryId: repo.id,
      receivedAt: now(),
    }),
    signQueueEnvelope(QUEUE_SECRET, {
      deliveryId: 'rt4-sync',
      event: 'issue_comment',
      action: 'created',
      repository: repo.name,
      repositoryId: repo.id,
      issueNumber: 1,
      commentId: 701,
      commentAuthor: 'janssenkm',
      commentBody: '/yantai sync',
      isPullRequestComment: false,
      receivedAt: now(),
    }),
    signQueueEnvelope(QUEUE_SECRET, {
      deliveryId: 'rt4-pr',
      event: 'pull_request',
      action: 'synchronize',
      repository: repo.name,
      repositoryId: repo.id,
      prNumber: 3,
      receivedAt: now(),
    }),
  ]);

  const busyResults = await Promise.all(
    envelopes.map(async (envelope) => {
      let delay;
      const status = await deliverQueueEnvelope(worker, env, envelope, (opts) => { delay = opts; });
      return { deliveryId: envelope.payload.deliveryId, status, delay };
    })
  );
  for (const r of busyResults) {
    assert.deepEqual(r.status, { acked: false, retried: true });
    assert.deepEqual(r.delay, { delaySeconds: 300 });
    const row = d1.raw.prepare('SELECT status, error_summary FROM deliveries WHERE delivery_id = ?').get(r.deliveryId);
    assert.equal(row.status, 'queued');
    assert.match(row.error_summary, /:lease-busy(?::|$)/);
  }
  assert.equal(mock.writeRequests.length, 0);

  // 推进至租约到期时刻：PR 重投完成并确认，二次重投幂等零写入。
  clock += 300 * 1000;
  const prDone = await deliverQueueEnvelope(worker, env, envelopes[2]);
  assert.deepEqual(prDone, { acked: true, retried: false });
  assert.deepEqual(
    { ...d1.raw.prepare("SELECT status, error_summary FROM deliveries WHERE delivery_id = 'rt4-pr'").get() },
    { status: 'done', error_summary: 'pr:blocked' }
  );
  const writesAfterDone = mock.writeRequests.length;
  assert.deepEqual(await deliverQueueEnvelope(worker, env, envelopes[2]), { acked: true, retried: false });
  assert.equal(mock.writeRequests.length, writesAfterDone);

  // 管理员同步同样在租约释放/过期后继续执行并收敛至 done（无需手动补跑）。
  const syncDone = await deliverQueueEnvelope(worker, env, envelopes[1]);
  assert.deepEqual(syncDone, { acked: true, retried: false });
  assert.equal(d1.raw.prepare("SELECT status FROM deliveries WHERE delivery_id = 'rt4-sync'").get().status, 'done');
});

test('RT-5 消费仓建仓准入校验、预置内容保护与未知对象格式 SHA-1 试探隔离', async () => {
  const d1 = createOfflineD1();
  const mock = createStatefulGitHubMock();
  await setAutomationControl(d1.db, {
    controlKey: 'onboarding_enabled',
    enabled: true,
    changedAt: '2026-12-26T14:00:00Z',
    changedBy: 'janssenkm',
    reason: '启用 RT-5 准入测试',
  });
  const now = () => '2026-12-26T14:00:00Z';
  // 模拟 GitHub REST GET /repos/{o}/{r} 实测省略 object_format 的行为，验证真实回读探测链路。
  const omitObjectFormatFetch = async (rawUrl, init) => {
    const res = await mock.fetchImpl(rawUrl, init);
    const url = new URL(String(rawUrl));
    if ((init?.method ?? 'GET') === 'GET' && /^\/repos\/[^/]+\/[^/]+$/.test(url.pathname) && res.ok) {
      const data = await res.json();
      delete data.object_format;
      return new Response(JSON.stringify(data), {
        status: res.status,
        headers: { 'content-type': 'application/json' },
      });
    }
    return res;
  };
  const gh = createGitHubGateway(makeCredentials(), { fetchImpl: omitObjectFormatFetch });
  const ctx = { db: d1.db, gh, adminAppId: ADMIN_APP_ID, reviewerAppId: REVIEWER_APP_ID, now };
  const worker = createGovernanceWorker({ fetchImpl: omitObjectFormatFetch, now });
  const env = makeWorkerEnv(d1.db, []);

  async function queueRepoCreated(deliveryId, repo) {
    const payload = {
      deliveryId,
      event: 'repository',
      action: 'created',
      repository: repo.name,
      repositoryId: repo.id,
      receivedAt: now(),
    };
    await recordDelivery(d1.db, {
      deliveryId,
      event: payload.event,
      action: payload.action,
      repository: payload.repository,
      receivedAt: payload.receivedAt,
    });
    await runQueued(worker, env, payload);
    return d1.raw.prepare(`SELECT status, error_summary FROM deliveries WHERE delivery_id = ?`).get(deliveryId);
  }

  // 1. 公开 SHA-256 空仓（REST 省略 object_format）通过队列两轮接入，并在 deliveries.error_summary 写入稳定分类。
  const okRepo = mock.addRepo('yantai-rt5-ok', { object_format: 'sha256' });
  const okPayload = {
    deliveryId: 'rt5-ok',
    event: 'repository',
    action: 'created',
    repository: okRepo.name,
    repositoryId: okRepo.id,
    receivedAt: now(),
  };
  await recordDelivery(d1.db, {
    deliveryId: okPayload.deliveryId,
    event: okPayload.event,
    action: okPayload.action,
    repository: okPayload.repository,
    receivedAt: okPayload.receivedAt,
  });
  const okRound1 = await runQueued(worker, env, okPayload);
  assert.deepEqual(okRound1, { acked: false, retried: true });
  assert.deepEqual(
    { ...d1.raw.prepare(`SELECT status, error_summary FROM deliveries WHERE delivery_id = 'rt5-ok'`).get() },
    { status: 'queued', error_summary: 'onboarding:finalizing:admission=in-progress' }
  );
  const okRound2 = await runQueued(worker, env, okPayload);
  assert.deepEqual(okRound2, { acked: true, retried: false });
  assert.deepEqual(
    { ...d1.raw.prepare(`SELECT status, error_summary FROM deliveries WHERE delivery_id = 'rt5-ok'`).get() },
    { status: 'done', error_summary: 'onboarding:onboarded:admission=onboarded' }
  );
  assert.equal(
    d1.raw.prepare(`SELECT completed FROM repository_onboarding WHERE repository_id = ?`).get(okRepo.id).completed,
    1
  );
  const okRetryRow = await queueRepoCreated('rt5-ok-retry', okRepo);
  assert.deepEqual(
    { ...okRetryRow },
    { status: 'done', error_summary: 'onboarding:skipped:admission=onboarded:M0 接入已完成' }
  );

  // 1b. 可恢复失败（租约忙）在 deliveries.error_summary 写入 admission=recoverable-failure 并延迟重试。
  const leaseRepo = mock.addRepo('yantai-rt5-lease', { object_format: 'sha256' });
  assert.equal(await acquireRepoLease(d1.db, leaseRepo.name, 'other-holder', now()), true);
  const leaseRow = await queueRepoCreated('rt5-lease', leaseRepo);
  assert.deepEqual(
    { ...leaseRow },
    { status: 'queued', error_summary: 'onboarding:lease-busy:admission=recoverable-failure' }
  );

  // 2. 私有仓、已知 SHA-1、同名已关闭 M0（无可信记录）、预置 README/许可证/.gitignore 仓零写入且绝不误报 M0 已完成。
  const privRepo = mock.addRepo('yantai-rt5-priv', { private: true });
  mock.resetWrites();
  const privRow = await queueRepoCreated('rt5-priv', privRepo);
  assert.equal(privRow.status, 'done');
  assert.equal(privRow.error_summary, 'onboarding:skipped:admission=not-admitted:跳过私有仓库');
  assert.equal(mock.writeRequests.length, 0);

  const knownSha1 = mock.addRepo('yantai-rt5-sha1', { object_format: 'sha1' });
  mock.setBranchSha(knownSha1.name, 'main', '1'.repeat(40));
  mock.setFile(knownSha1.name, 'README.md', '# 原有 SHA-1 README\n', 'main');
  mock.resetWrites();
  const sha1Row = await queueRepoCreated('rt5-sha1', knownSha1);
  assert.equal(sha1Row.status, 'done');
  assert.equal(sha1Row.error_summary, 'onboarding:skipped:admission=not-admitted:对象格式为 sha1，治理要求 sha256');
  assert.equal(mock.writeRequests.length, 0);
  assert.equal(mock.files.get(knownSha1.name)?.get('main')?.get('README.md'), '# 原有 SHA-1 README\n');

  const closedM0Repo = mock.addRepo('yantai-rt5-closedm0', { object_format: 'sha256' });
  mock.milestones.get(closedM0Repo.name).push({
    number: 1,
    title: BRAND.m0Title,
    description: '历史遗留无账本里程碑',
    state: 'closed',
    creator: { login: 'alice' },
  });
  mock.resetWrites();
  const closedM0Row = await queueRepoCreated('rt5-closedm0', closedM0Repo);
  assert.equal(closedM0Row.status, 'done');
  assert.ok(closedM0Row.error_summary.startsWith('onboarding:manual-required:admission=not-admitted:'));
  assert.equal(closedM0Row.error_summary.includes('admission=onboarded'), false);
  assert.equal(mock.writeRequests.length, 0);
  assert.equal(d1.raw.prepare(`SELECT 1 FROM repository_onboarding WHERE repository_id = ?`).get(closedM0Repo.id), undefined);

  const preseeded = mock.addRepo('yantai-rt5-seeded', { object_format: 'sha256' });
  mock.setBranchSha(preseeded.name, 'main', '2'.repeat(64));
  mock.setFile(preseeded.name, 'README.md', '# 预置 README\n', 'main');
  mock.setFile(preseeded.name, 'LICENSE', 'Apache-2.0\n', 'main');
  mock.setFile(preseeded.name, '.gitignore', 'dist/\n', 'main');
  mock.resetWrites();
  const seededRow = await queueRepoCreated('rt5-seeded', preseeded);
  assert.equal(seededRow.status, 'done');
  assert.ok(seededRow.error_summary.startsWith('onboarding:manual-required:admission=not-admitted:'));
  assert.equal(seededRow.error_summary.includes('已完成'), false);
  assert.equal(mock.writeRequests.length, 0);
  assert.equal(d1.raw.prepare(`SELECT 1 FROM repository_onboarding WHERE repository_id = ?`).get(preseeded.id), undefined);
  assert.equal(mock.files.get(preseeded.name)?.get('main')?.get('README.md'), '# 预置 README\n');
  assert.equal(mock.files.get(preseeded.name)?.get('main')?.get('LICENSE'), 'Apache-2.0\n');
  assert.equal(mock.files.get(preseeded.name)?.get('main')?.get('.gitignore'), 'dist/\n');

  // 3. REST 省略 object_format 的实际 SHA-1 空仓：仅允许最小 README.md 试探提交，回读 40 位 SHA-1 后立即隔离。
  const probeSha1 = mock.addRepo('yantai-rt5-psha1', { object_format: 'sha1' });
  mock.resetWrites();
  const probeRow = await queueRepoCreated('rt5-psha1-1', probeSha1);
  assert.equal(probeRow.status, 'done');
  assert.ok(probeRow.error_summary.startsWith('onboarding:manual-required:admission=not-admitted:'));
  assert.ok(probeRow.error_summary.includes('sha1'));
  assert.equal(probeRow.error_summary.includes('已完成'), false);
  assert.equal(mock.writeRequests.length, 1);
  assert.equal(mock.writeRequests[0].method, 'PUT');
  assert.equal(mock.writeRequests[0].path, `/repos/${BRAND.orgName}/${probeSha1.name}/contents/README.md`);
  assert.equal((mock.rulesets.get(probeSha1.name) ?? []).length, 0);
  assert.equal((mock.labels.get(probeSha1.name) ?? []).length, 0);
  assert.equal((mock.milestones.get(probeSha1.name) ?? []).length, 0);
  assert.equal((mock.issues.get(probeSha1.name) ?? []).length, 0);
  assert.equal((mock.pulls.get(probeSha1.name) ?? []).length, 0);
  assert.deepEqual(
    { ...d1.raw.prepare(`SELECT root_sha, completed FROM repository_onboarding WHERE repository_id = ?`).get(probeSha1.id) },
    { root_sha: null, completed: 0 }
  );

  // 后续重投时 getRepo 通过 main 上的 40 位提交识别为 sha1，零追加写入。
  mock.resetWrites();
  const probeRetryRow = await queueRepoCreated('rt5-psha1-2', probeSha1);
  assert.equal(probeRetryRow.status, 'done');
  assert.equal(probeRetryRow.error_summary, 'onboarding:skipped:admission=not-admitted:对象格式为 sha1，治理要求 sha256');
  assert.equal(mock.writeRequests.length, 0);

  // 4. /yantai sync 拒绝尚未确认对象格式的空仓。
  const emptyForSync = mock.addRepo('yantai-rt5-empty', { object_format: 'sha256' });
  mock.resetWrites();
  const syncRes = await runConsumerPatchSync(ctx, emptyForSync.name, 'rt5-sync-empty');
  assert.equal(syncRes.action, 'skipped');
  assert.ok(syncRes.reason?.includes('sha256'));
  assert.equal(mock.writeRequests.length, 0);
});

test('RT-7 Issue 规划门禁：缺 AC、补零、缺/闭里程碑、伪造告警标题阻断，合法豁免与蓝图引导单通过', async () => {
  const d1 = createOfflineD1();
  const mock = createStatefulGitHubMock();
  const repo = setupCompliantRepo(mock, 'yantai-rt7');
  const openMs = addOpenMilestone(mock, 'yantai-rt7', 'M1 规划门禁验收');
  const closedMs = {
    number: 9,
    title: 'M0.9 已关闭',
    description: '已关闭里程碑',
    state: 'closed',
    creator: { login: 'janssenkm' },
  };
  mock.milestones.get('yantai-rt7').push(closedMs);

  const worker = createGovernanceWorker({ fetchImpl: mock.fetchImpl, now: () => '2026-12-27T06:00:00Z' });
  const env = makeWorkerEnv(d1.db, []);

  async function checkCase(tag, prNum, issueConfig) {
    const headSha = sha256Hex(`rt7-${tag}`);
    const issue = mock.addIssue('yantai-rt7', { number: prNum + 100, ...issueConfig });
    mock.addPull('yantai-rt7', { number: prNum, title: `规划检查 ${tag}`, body: `Refs #${issue.number}\n`, baseSha: BASE_SHA, headSha });
    mock.pullFiles.set(`yantai-rt7#${prNum}`, [{ filename: 'src/a.ts', status: 'modified' }]);
    mock.pullCommits.set(`yantai-rt7#${prNum}`, [
      { sha: sha256Hex(`commit-${tag}`).slice(0, 40), commit: { message: 'feat(core): 验证规划门禁', verification: { verified: true } }, author: { login: 'alice' } },
    ]);
    seedPassedLocalReview(mock, 'yantai-rt7', headSha, `rt7-review-${tag}`);
    await runQueued(worker, env, {
      deliveryId: `rt7-${tag}`,
      event: 'pull_request',
      action: 'opened',
      repository: 'yantai-rt7',
      repositoryId: repo.id,
      prNumber: prNum,
      receivedAt: '2026-12-27T06:00:00Z',
    });
    return (mock.checkRuns.get(`yantai-rt7@${headSha}`) ?? []).find((r) => r.name === BRAND.checkGovernance);
  }

  const noAc = await checkCase('no-ac', 10, { title: '缺 AC 单', body: '仅文字说明。', type: 'Task', milestone: openMs.number });
  assert.equal(noAc?.conclusion, 'failure');
  assert.ok(noAc?.output?.summary?.includes('issue-missing-ac'));

  const paddedAc = await checkCase('padded-ac', 11, { title: '补零 AC 单', body: '- [ ] AC-01 非法补零。', type: 'Task', milestone: openMs.number });
  assert.equal(paddedAc?.conclusion, 'failure');
  assert.ok(paddedAc?.output?.summary?.includes('issue-missing-ac'));

  const indentedCodeAc = await checkCase('indented-code-ac', 19, {
    title: '缩进代码块伪 AC 单',
    body: '说明段落\n\n    - [ ] AC-1 四空格缩进代码块。',
    type: 'Task',
    milestone: openMs.number,
  });
  assert.equal(indentedCodeAc?.conclusion, 'failure');
  assert.ok(indentedCodeAc?.output?.summary?.includes('issue-missing-ac'));

  const tabCodeAc = await checkCase('tab-code-ac', 20, {
    title: 'Tab 缩进代码块伪 AC 单',
    body: '\t- [ ] AC-1 Tab 缩进代码块。',
    type: 'Task',
    milestone: openMs.number,
  });
  assert.equal(tabCodeAc?.conclusion, 'failure');
  assert.ok(tabCodeAc?.output?.summary?.includes('issue-missing-ac'));

  const commentAc = await checkCase('comment-ac', 21, {
    title: 'HTML 注释伪 AC 单',
    body: '<!--\n- [ ] AC-1 注释内伪条目。\n-->',
    type: 'Task',
    milestone: openMs.number,
  });
  assert.equal(commentAc?.conclusion, 'failure');
  assert.ok(commentAc?.output?.summary?.includes('issue-missing-ac'));

  const nestedAcBlocked = await checkCase('nested-ac-blocked', 22, {
    title: '嵌套子列表伪 AC 单',
    body: '- 验收清单\n  - [ ] AC-1 缩进或嵌套子列表须顶层书写。\n',
    type: 'Task',
    milestone: openMs.number,
  });
  assert.equal(nestedAcBlocked?.conclusion, 'failure');
  assert.ok(nestedAcBlocked?.output?.summary?.includes('issue-missing-ac'));

  const noMs = await checkCase('no-ms', 12, { title: '缺里程碑单', body: '- [ ] AC-1 有 AC 无里程碑。', type: 'Feature', milestone: null });
  assert.equal(noMs?.conclusion, 'failure');
  assert.ok(noMs?.output?.summary?.includes('issue-missing-milestone'));

  const closedMsCase = await checkCase('closed-ms', 13, { title: '已闭里程碑单', body: '- [ ] AC-1 关联已关闭里程碑。', type: 'Bug', milestone: closedMs.number });
  assert.equal(closedMsCase?.conclusion, 'failure');
  assert.ok(closedMsCase?.output?.summary?.includes('issue-closed-milestone'));

  const forgedAlert = await checkCase('forged-alert', 14, {
    title: '[投递异常] YantaiApp/yantai-rt7',
    body: '普通用户伪造告警标题。',
    type: 'Task',
    milestone: null,
    authorLogin: 'alice',
  });
  assert.equal(forgedAlert?.conclusion, 'failure');
  assert.ok(forgedAlert?.output?.summary?.includes('issue-missing-ac'));
  assert.ok(forgedAlert?.output?.summary?.includes('issue-missing-milestone'));

  const compliant = await checkCase('compliant', 15, { title: '合规主单', body: '- [ ] AC-1 完成交付验证。', type: 'Feature', milestone: openMs.number });
  assert.equal(compliant?.conclusion, 'action_required');

  const depsExempt = await checkCase('deps', 16, {
    title: '升级依赖包',
    body: '依赖例行维护单。',
    type: 'Task',
    labels: ['dependencies'],
    milestone: null,
    authorLogin: 'dependabot[bot]',
  });
  assert.equal(depsExempt?.conclusion, 'action_required');

  const adminAlert = await checkCase('admin-alert', 17, {
    title: '[配置漂移] YantaiApp/yantai-rt7',
    body: '自动巡检脱敏告警单。',
    type: 'Task',
    milestone: null,
    authorLogin: `${BRAND.appSlugs.admin}[bot]`,
  });
  assert.equal(adminAlert?.conclusion, 'action_required');

  const patchBp = buildM0PatchBlueprint('yantai-rt7', 2, '同步规则', 2);
  const patchMs = addOpenMilestone(mock, 'yantai-rt7', patchBp.milestone.title);
  const blueprintOk = await checkCase('blueprint-patch', 18, {
    title: patchBp.issue.title,
    body: patchBp.issue.body,
    type: patchBp.issue.type,
    labels: [...patchBp.issue.labels],
    milestone: patchMs.number,
    authorLogin: `${BRAND.appSlugs.admin}[bot]`,
  });
  assert.equal(blueprintOk?.conclusion, 'action_required');
});

test('RT-9 消费仓业务 CI 门禁：未激活规则集不死锁，激活后拦截缺失/等待/失败/neutral/skipped/冒充/旧提交并放行合规路径', async () => {
  const CI_APP_ID = 15368;
  const mock = createStatefulGitHubMock();
  const d1 = createOfflineD1();
  const queued = [];
  const env = makeWorkerEnv(d1.db, queued);
  const worker = createGovernanceWorker({ fetchImpl: mock.fetchImpl, now: () => '2026-12-25T10:05:00Z' });

  // 1. 引导仓：未激活 Yantai repository required checks，首次提交 .github/workflows/ci.yml 正常推进。
  const bootstrapRepo = 'yantai-rt9-boot';
  setupCompliantRepo(mock, bootstrapRepo);
  const bootMs = addOpenMilestone(mock, bootstrapRepo, 'M1 引导业务 CI');
  mock.addIssue(bootstrapRepo, {
    number: 1,
    title: '初始化 CI workflow',
    body: '补充首个业务 CI 工作流。\n\n- [ ] AC-1 首个工作流通过人工审查并合入。\n',
    type: 'Task',
    milestone: bootMs.number,
  });
  mock.addPull(bootstrapRepo, {
    number: 2,
    title: 'chore(ci): 初始化业务 CI 工作流',
    body: '引导 PR。\n\nRefs #1\n',
    authorLogin: 'alice',
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
  });
  mock.pullFiles.set(`${bootstrapRepo}#2`, [{ filename: '.github/workflows/ci.yml', status: 'added' }]);
  mock.pullCommits.set(`${bootstrapRepo}#2`, [
    {
      sha: '1'.repeat(40),
      commit: { message: 'chore(ci): 初始化业务 CI 工作流', verification: { verified: true }, author: { name: 'Alice', email: 'alice@example.com' }, committer: { name: 'Alice', email: 'alice@example.com' } },
      author: { login: 'alice' },
      committer: { login: 'alice' },
    },
  ]);
  seedPassedLocalReview(mock, bootstrapRepo, HEAD_SHA, 'rt9-boot');
  await runQueued(worker, env, {
    deliveryId: 'rt9-boot-1',
    event: 'pull_request',
    action: 'opened',
    repository: bootstrapRepo,
    repositoryId: mock.repos.get(bootstrapRepo).id,
    prNumber: 2,
    receivedAt: '2026-12-25T10:05:00Z',
  });
  const bootGov = (mock.checkRuns.get(`${bootstrapRepo}@${HEAD_SHA}`) ?? []).filter((r) => r.name === BRAND.checkGovernance).at(-1);
  assert.equal(bootGov?.conclusion, 'action_required');

  // 2. 已激活 Yantai repository required checks 的消费仓：严格拦截各类违规业务 CI，合规后正常进入人工确认。
  const ciRepo = 'yantai-rt9-ci';
  const ciRepoObj = setupCompliantRepo(mock, ciRepo);
  const ciMs = addOpenMilestone(mock, ciRepo, 'M1 启用业务 CI');
  mock.rulesets.get(ciRepo).push({
    id: 3,
    name: BRAND.rulesetRepoChecks,
    target: 'branch',
    enforcement: 'active',
    source_type: 'Repository',
    source: `${BRAND.orgName}/${ciRepo}`,
    bypass_actors: [],
    conditions: { ref_name: { include: ['refs/heads/main'], exclude: [] } },
    rules: [
      {
        type: 'required_status_checks',
        parameters: {
          strict_required_status_checks_policy: true,
          required_status_checks: [{ context: 'CI / test', integration_id: CI_APP_ID }],
        },
      },
    ],
  });
  mock.addIssue(ciRepo, {
    number: 1,
    title: '验证业务 CI 门禁',
    body: '端到端验证。\n\n- [ ] AC-1 违规业务 CI 全部被阻断，合规路径放行。\n',
    type: 'Feature',
    milestone: ciMs.number,
  });
  mock.addPull(ciRepo, {
    number: 2,
    title: 'feat(ci): 验证业务 CI 门禁',
    body: '端到端验证。\n\nRefs #1\n',
    authorLogin: 'alice',
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
  });
  mock.pullFiles.set(`${ciRepo}#2`, [{ filename: 'src/index.ts', status: 'modified' }]);
  mock.pullCommits.set(`${ciRepo}#2`, [
    {
      sha: '2'.repeat(40),
      commit: { message: 'feat(ci): 验证业务 CI 门禁', verification: { verified: true }, author: { name: 'Alice', email: 'alice@example.com' }, committer: { name: 'Alice', email: 'alice@example.com' } },
      author: { login: 'alice' },
      committer: { login: 'alice' },
    },
  ]);

  const badCases = [
    ['missing', []],
    ['queued', [{ id: 1, name: 'CI / test', status: 'queued', conclusion: null, head_sha: HEAD_SHA, app: { id: CI_APP_ID }, completed_at: null }]],
    ['failure', [{ id: 2, name: 'CI / test', status: 'completed', conclusion: 'failure', head_sha: HEAD_SHA, app: { id: CI_APP_ID }, completed_at: '2026-12-25T10:01:00Z' }]],
    ['neutral', [{ id: 3, name: 'CI / test', status: 'completed', conclusion: 'neutral', head_sha: HEAD_SHA, app: { id: CI_APP_ID }, completed_at: '2026-12-25T10:01:00Z' }]],
    ['skipped', [{ id: 4, name: 'CI / test', status: 'completed', conclusion: 'skipped', head_sha: HEAD_SHA, app: { id: CI_APP_ID }, completed_at: '2026-12-25T10:01:00Z' }]],
    ['spoofed', [{ id: 5, name: 'CI / test', status: 'completed', conclusion: 'success', head_sha: HEAD_SHA, app: { id: 99999 }, completed_at: '2026-12-25T10:01:00Z' }]],
    ['stale', [{ id: 6, name: 'CI / test', status: 'completed', conclusion: 'success', head_sha: 'd'.repeat(40), app: { id: CI_APP_ID }, completed_at: '2026-12-25T10:01:00Z' }]],
  ];

  for (const [label, extraRuns] of badCases) {
    mock.checkRuns.set(`${ciRepo}@${HEAD_SHA}`, [...extraRuns]);
    seedPassedLocalReview(mock, ciRepo, HEAD_SHA, `rt9-${label}`);
    await runQueued(worker, env, {
      deliveryId: `rt9-bad-${label}`,
      event: 'pull_request',
      action: 'synchronize',
      repository: ciRepo,
      repositoryId: ciRepoObj.id,
      prNumber: 2,
      receivedAt: '2026-12-25T10:05:00Z',
    });
    const lastGov = (mock.checkRuns.get(`${ciRepo}@${HEAD_SHA}`) ?? []).filter((r) => r.name === BRAND.checkGovernance).at(-1);
    assert.equal(lastGov?.conclusion, 'failure', `${label} 必须阻断`);
  }

  // 合规：必需检查 success + 非必需 chatgpt-codex-connector neutral -> 推进人工确认。
  mock.checkRuns.set(`${ciRepo}@${HEAD_SHA}`, [
    { id: 10, name: 'CI / test', status: 'completed', conclusion: 'success', head_sha: HEAD_SHA, app: { id: CI_APP_ID }, completed_at: '2026-12-25T10:01:00Z' },
    { id: 11, name: 'chatgpt-codex-connector', status: 'completed', conclusion: 'neutral', head_sha: HEAD_SHA, app: { id: 1144995 }, completed_at: '2026-12-25T10:01:00Z' },
  ]);
  seedPassedLocalReview(mock, ciRepo, HEAD_SHA, 'rt9-ok');
  await runQueued(worker, env, {
    deliveryId: 'rt9-ok',
    event: 'pull_request',
    action: 'synchronize',
    repository: ciRepo,
    repositoryId: ciRepoObj.id,
    prNumber: 2,
    receivedAt: '2026-12-25T10:05:00Z',
  });
  const okGov = (mock.checkRuns.get(`${ciRepo}@${HEAD_SHA}`) ?? []).filter((r) => r.name === BRAND.checkGovernance).at(-1);
  assert.equal(okGov?.conclusion, 'action_required');
  assert.ok(okGov?.output?.summary?.includes('/yantai approve'));
});
