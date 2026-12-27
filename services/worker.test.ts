import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  BRAND,
  COLLAB_DEFAULT_LABELS,
  MANAGED_GOV_LABELS,
  desiredBaselineRuleset,
  desiredGovChecksRuleset,
  evaluateRulesets,
  managedFiles,
  partialManagedFiles,
  reconcileLabels,
  seedFiles,
  sha256Hex,
  type LabelDef,
  type ReconcileLabelsResult,
} from '../packages/core/index.ts';
import {
  computeAcceptanceDigest,
  computeIssueDigest,
  formatAutoReviewDigestMarker,
  formatCheckRunActionId,
  type CheckRunSnapshot,
  type IssueSnapshot,
  type PrCommentEntry,
  type PrCommitEntry,
  type PrFileEntry,
} from '../packages/checks/index.ts';
import {
  DEFAULT_REPO_LEASE_TTL_SECONDS,
  acquireRepoLease,
  completeDeliveryProcessing,
  getLatestRevocationAt,
  getOnboardingProgress,
  getSweepCursor,
  isAutomationEnabled,
  markManualDeliveriesAlerted,
  markOutboxEnqueueFailed,
  prepareWebhookDeliveryForEnqueue,
  pruneExpiredDeliveries,
  recordDelivery,
  recordRevocation,
  releaseRepoLease,
  requeueDeliveryProcessing,
  setAutomationControl,
  upsertSweepCursor,
  verifyRepoLease,
  type D1Like,
  type D1PreparedStatementLike,
} from './db.ts';
import { loadHookFiles } from '../packages/hooks/index.ts';
import {
  ROLE_PERMISSIONS,
  createGitHubGateway,
  mintRepoToken,
  type FourAppCredentials,
  type GitHubGateway,
  type MilestoneSummary,
  type OpenIssueSummary,
  type PullRequestDetail,
  type RepoDetails,
} from './github-client.ts';
import { DEFAULT_HOOK_FILES } from './hook-bundle.ts';
import {
  createGovernanceWorker,
  runDeliveryCompensationCron,
  type QueueMessageLike,
  type WorkerEnv,
} from './index.ts';
import {
  DEPENDENCY_EVENT_SUBREQUEST_BUDGET,
  DEPENDENCY_MAX_BLOCKING_ISSUES,
  DEPENDENCY_MAX_OPEN_PRS_PER_REPO,
  DEPENDENCY_MAX_PR_REEVALS_PER_EVENT,
  DEPENDENCY_MAX_TARGET_REPOS,
  MERGE_FINALIZE_RESERVE,
  SubrequestBudgetExceededError,
  WORKER_SUBREQUEST_HARD_LIMIT,
  handleQueueEvent,
  isLeaseBusyOutcome,
  processPullRequest,
  runConsumerPatchSync,
  runDriftAuditCron,
  runEmptyRepoOnboarding,
  runPrSweepCron,
} from './orchestrator.ts';
import {
  MAX_REVIEW_BODY_BYTES,
  MAX_WEBHOOK_BODY_BYTES,
  SECURITY_HEADERS,
  computeHmacSha256Hex,
  redactLogText,
  signQueueEnvelope,
  signReviewSubmission,
  validateWebhookRoute,
  verifyQueueEnvelope,
} from './security.ts';

const SCHEMA_SQL = readFileSync(join(process.cwd(), 'services', 'schema.sql'), 'utf8');
const ADMIN_APP_ID = 101;
const REVIEWER_APP_ID = 102;
const WEBHOOK_SECRET = 'whsec-test-only-value';
const QUEUE_SECRET = 'qsec-test-only-value';
const BASE_SHA = 'a'.repeat(40);
const HEAD_SHA = 'b'.repeat(40);

function createSqliteD1(): { db: D1Like; raw: DatabaseSync } {
  const raw = new DatabaseSync(':memory:');
  raw.exec(SCHEMA_SQL);

  function makeStatement(sql: string, boundValues: unknown[] = []): D1PreparedStatementLike {
    const stmt: D1PreparedStatementLike = {
      bind: (...values: unknown[]) => makeStatement(sql, values),
      run: async () => {
        const res = raw.prepare(sql).run(...(boundValues as Array<string | number | null | Uint8Array>));
        return { success: true, meta: { changes: Number(res.changes ?? 0) } };
      },
      first: async <T = Record<string, unknown>>() => {
        const row = raw.prepare(sql).get(...(boundValues as Array<string | number | null | Uint8Array>));
        return (row ?? null) as T | null;
      },
      all: async <T = Record<string, unknown>>() => {
        const rows = raw.prepare(sql).all(...(boundValues as Array<string | number | null | Uint8Array>));
        return { results: rows as T[] };
      },
    };
    return stmt;
  }

  const db: D1Like = {
    prepare: (sql) => makeStatement(sql),
    batch: async (statements) => {
      raw.exec('BEGIN IMMEDIATE');
      try {
        const results = [];
        for (const s of statements) {
          results.push(await s.run());
        }
        raw.exec('COMMIT');
        return results;
      } catch (error) {
        raw.exec('ROLLBACK');
        throw error;
      }
    },
  };
  return { db, raw };
}

async function generateEphemeralPkcs8Pem(): Promise<string> {
  const pair = (await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify']
  )) as CryptoKeyPair;
  const pkcs8 = new Uint8Array((await crypto.subtle.exportKey('pkcs8', pair.privateKey)) as ArrayBuffer);
  let binary = '';
  for (let i = 0; i < pkcs8.length; i++) binary += String.fromCharCode(pkcs8[i]);
  const b64 = btoa(binary).match(/.{1,64}/g)?.join('\n') ?? '';
  return `-----BEGIN PRIVATE KEY-----\n${b64}\n-----END PRIVATE KEY-----`;
}

function makeFakeGitHub() {
  const repos = new Map<string, RepoDetails>();
  const emptyRepos = new Set<string>();
  const branchHeads = new Map<string, string>();
  const rootMessages = new Map<string, string>();
  const rulesets = new Map<string, unknown[]>();
  const milestones = new Map<string, MilestoneSummary[]>();
  const issues = new Map<string, OpenIssueSummary[]>();
  const issueDetails = new Map<string, IssueSnapshot>();
  const issueComments = new Map<string, string[]>();
  const blockedBy = new Map<string, Array<{ number?: number; state?: string | null; inaccessible?: boolean }>>();
  const blocking = new Map<
    string,
    Array<{ owner?: string; repo?: string; number?: number; state?: string | null; isPullRequest?: boolean; inaccessible?: boolean }>
  >();
  const files = new Map<string, Map<string, string>>();
  const prs = new Map<string, PullRequestDetail[]>();
  const prFiles = new Map<string, PrFileEntry[]>();
  const prCommits = new Map<string, PrCommitEntry[]>();
  const prComments = new Map<string, PrCommentEntry[]>();
  const checkRuns = new Map<string, CheckRunSnapshot[]>();
  const admins = new Set<string>(['janssenkm']);
  const actions: string[] = [];
  const mergedShas: string[] = [];
  const labelReconcileResults = new Map<string, ReconcileLabelsResult>();
  const fileReadCount = new Map<string, number>();
  let nextIssueNo = 1;
  let nextMilestoneNo = 1;
  let nextPrNo = 1;

  const ensureRepo = (name: string, overrides: Partial<RepoDetails> = {}) => {
    const repo: RepoDetails = {
      id: 5000 + repos.size + 1,
      owner: BRAND.orgName,
      name,
      private: false,
      fork: false,
      archived: false,
      defaultBranch: 'main',
      objectFormat: 'sha256',
      ...overrides,
    };
    repos.set(name, repo);
    rulesets.set(name, rulesets.get(name) ?? []);
    milestones.set(name, milestones.get(name) ?? []);
    issues.set(name, issues.get(name) ?? []);
    files.set(name, files.get(name) ?? new Map());
    prs.set(name, prs.get(name) ?? []);
    return repo;
  };

  const gh: GitHubGateway = {
    listOrgRepos: async () => [...repos.values()],
    getRepo: async (name) => {
      const r = repos.get(name);
      if (!r) throw new Error(`missing repo ${name}`);
      return r;
    },
    isEmptyRepo: async (name) => emptyRepos.has(name),
    getBranchHead: async (name, branch) => branchHeads.get(`${name}:${branch}`) ??
      (branch === 'main' && !emptyRepos.has(name) ? BASE_SHA : null),
    recoverOnboardingRoot: async (name, message, content) =>
      rootMessages.get(name) === message && files.get(name)?.get('README.md') === content
        ? branchHeads.get(`${name}:main`) ?? null : null,
    getCommitTree: async () => 'tree-sha',
    createBranch: async (name, branch, sha) => {
      assert.equal(branchHeads.has(`${name}:${branch}`), false);
      branchHeads.set(`${name}:${branch}`, sha);
      actions.push(`branch:${name}:${branch}`);
    },
    createCommitWithFiles: async (name, _base, map) => {
      const bucket = files.get(name) ?? new Map();
      for (const [p, c] of Object.entries(map)) bucket.set(p, c);
      files.set(name, bucket);
      return HEAD_SHA;
    },
    alignRepoSettings: async (name) => { actions.push(`align:${name}`); },
    reconcileRepoLabels: async (name, customLabels = []) => {
      actions.push(`labels:${name}:${customLabels.map((l) => l.name).join(',')}`);
      return (
        labelReconcileResults.get(name) ?? {
          created: [],
          updated: [],
          conflicts: [],
          pending: [],
        }
      );
    },
    getRulesets: async (name) => rulesets.get(name) ?? [],
    ensureRuleset: async (name, desired) => {
      actions.push(`ruleset:${name}:${String(desired.name)}`);
      const arr = rulesets.get(name) ?? [];
      const idx = arr.findIndex((r) => (r as Record<string, unknown>).name === desired.name);
      const stored = { ...desired, source_type: 'Repository', source: `${BRAND.orgName}/${name}` };
      if (idx >= 0) arr[idx] = stored;
      else arr.push(stored);
      rulesets.set(name, arr);
    },
    listMilestones: async (name) => milestones.get(name) ?? [],
    createMilestone: async (name, title, description) => {
      const m: MilestoneSummary = {
        number: nextMilestoneNo++, title, state: 'open', description, creatorLogin: `${BRAND.appSlugs.admin}[bot]`,
      };
      const arr = milestones.get(name) ?? [];
      arr.push(m);
      milestones.set(name, arr);
      actions.push(`milestone:create:${name}:${title}`);
      return m;
    },
    closeMilestone: async (name, num) => {
      const arr = milestones.get(name) ?? [];
      const m = arr.find((x) => x.number === num);
      if (m) arr[arr.indexOf(m)] = { ...m, state: 'closed' };
      actions.push(`milestone:close:${name}#${num}`);
    },
    listIssues: async (name, state, milestoneNumber) =>
      (issues.get(name) ?? []).filter((i) =>
        (state === 'all' || i.state === 'open') && (milestoneNumber === undefined || i.milestoneNumber === milestoneNumber)
      ),
    createIssue: async (name, input) => {
      const item: OpenIssueSummary = {
        number: nextIssueNo++,
        title: input.title,
        state: 'open',
        milestoneNumber: input.milestoneNumber ?? null,
        body: input.body,
        authorLogin: `${BRAND.appSlugs.admin}[bot]`,
        type: input.type ?? null,
      };
      const arr = issues.get(name) ?? [];
      arr.push(item);
      issues.set(name, arr);
      const ms = item.milestoneNumber !== null
        ? (milestones.get(name) ?? []).find((m) => m.number === item.milestoneNumber) ?? null
        : null;
      issueDetails.set(`${name}#${item.number}`, {
        repositoryId: repos.get(name)?.id ?? 0,
        number: item.number,
        state: 'open',
        title: input.title,
        body: input.body,
        type: input.type ?? 'Task',
        labels: input.labels ?? [],
        milestone: ms
          ? { number: ms.number, title: ms.title, state: ms.state === 'open' ? 'open' : 'closed' }
          : null,
        authorLogin: item.authorLogin,
      });
      actions.push(`issue:create:${name}:${input.title}`);
      return item;
    },
    createIssueComment: async (name, issueNumber, body) => {
      const key = `${name}#${issueNumber}`;
      const list = issueComments.get(key) ?? [];
      list.push(body);
      issueComments.set(key, list);
      const prList = prComments.get(key) ?? [];
      prList.push({
        id: prList.length + 1,
        authorLogin: `${BRAND.appSlugs.admin}[bot]`,
        body,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      prComments.set(key, prList);
      actions.push(`issue:comment:${key}`);
    },
    closeIssue: async (name, issueNumber) => {
      const arr = issues.get(name) ?? [];
      const idx = arr.findIndex((i) => i.number === issueNumber);
      let milestone: { number: number; title: string; state: string } | null = null;
      if (idx >= 0) {
        const cur = arr[idx];
        arr[idx] = { ...cur, state: 'closed' };
        if (cur.milestoneNumber !== null) {
          const m = (milestones.get(name) ?? []).find((x) => x.number === cur.milestoneNumber);
          if (m) milestone = { number: m.number, title: m.title, state: m.state };
        }
      }
      const det = issueDetails.get(`${name}#${issueNumber}`);
      if (det) issueDetails.set(`${name}#${issueNumber}`, { ...det, state: 'closed' });
      actions.push(`issue:close:${name}#${issueNumber}`);
      return { number: issueNumber, state: 'closed', milestone };
    },
    createInitialRootCommit: async (name, map, message) => {
      rootMessages.set(name, message ?? '');
      branchHeads.set(`${name}:main`, 'a'.repeat(64));
      emptyRepos.delete(name);
      const bucket = files.get(name) ?? new Map();
      for (const [p, c] of Object.entries(map)) bucket.set(p, c);
      files.set(name, bucket);
      actions.push(`root-commit:${name}`);
      return 'a'.repeat(64);
    },
    upsertBranchWithFiles: async (name, branch, _base, map) => {
      const bucket = files.get(name) ?? new Map();
      for (const [p, c] of Object.entries(map)) bucket.set(p, c);
      files.set(name, bucket);
      actions.push(`branch:${name}:${branch}`);
      return HEAD_SHA;
    },
    listOpenPullRequests: async (name) => (prs.get(name) ?? []).filter((p) => p.state === 'open'),
    findPullRequestByHead: async (name, head, state = 'open') =>
      (prs.get(name) ?? []).find((p) => (state === 'all' || p.state === 'open') && p.headRef === head) ?? null,
    createPullRequest: async (name, input) => {
      const pr: PullRequestDetail = {
        number: nextPrNo++,
        state: 'open',
        draft: false,
        title: input.title,
        body: input.body,
        baseRef: input.base,
        baseSha: BASE_SHA,
        headRef: input.head,
        headSha: HEAD_SHA,
        authorLogin: `${BRAND.appSlugs.writer}[bot]`,
        labels: [],
      };
      const arr = prs.get(name) ?? [];
      arr.push(pr);
      prs.set(name, arr);
      actions.push(`pr:create:${name}#${pr.number}`);
      return pr;
    },
    getPullRequest: async (name, num) => {
      const pr = (prs.get(name) ?? []).find((p) => p.number === num);
      if (!pr) throw new Error(`missing pr ${name}#${num}`);
      return pr;
    },
    listPullFiles: async (name, num, page, perPage) =>
      (prFiles.get(`${name}#${num}`) ?? []).slice((page - 1) * perPage, page * perPage),
    listPullCommits: async (name, num, page, perPage) =>
      (prCommits.get(`${name}#${num}`) ?? []).slice((page - 1) * perPage, page * perPage),
    getIssue: async (_owner, name, num) => issueDetails.get(`${name}#${num}`) ?? null,
    listBlockedBy: async (_owner, name, num, page, perPage) =>
      (blockedBy.get(`${name}#${num}`) ?? []).slice((page - 1) * perPage, page * perPage),
    listBlocking: async (_owner, name, num, page, perPage) =>
      (blocking.get(`${name}#${num}`) ?? []).slice((page - 1) * perPage, page * perPage),
    getFileContent: async (_owner, name, path) => {
      fileReadCount.set(name, (fileReadCount.get(name) ?? 0) + 1);
      return files.get(name)?.get(path) ?? null;
    },
    listCheckRuns: async (name, sha) => checkRuns.get(`${name}@${sha}`) ?? [],
    publishCheckRun: async (role, name, input) => {
      const key = `${name}@${input.headSha}`;
      const arr = checkRuns.get(key) ?? [];
      arr.push({
        name: input.name,
        status: input.status,
        conclusion: input.conclusion,
        appId: role === 'admin' ? ADMIN_APP_ID : REVIEWER_APP_ID,
        completedAt: '2026-12-25T10:00:00Z',
        outputSummary: input.summary,
      });
      checkRuns.set(key, arr);
      actions.push(`check:${role}:${name}:${input.name}:${input.conclusion}`);
    },
    postPullReview: async (name, num) => { actions.push(`review:${name}#${num}`); },
    listPullComments: async (name, num, page, perPage) =>
      (prComments.get(`${name}#${num}`) ?? []).slice((page - 1) * perPage, page * perPage),
    syncLabelOnPr: async (name, num, label, present) => {
      actions.push(`label:${name}#${num}:${present ? '+' : '-'}${label}`);
      const arr = prs.get(name) ?? [];
      const idx = arr.findIndex((p) => p.number === num);
      if (idx >= 0) {
        const nextLabels = present
          ? [...new Set([...arr[idx].labels, label])]
          : arr[idx].labels.filter((l) => l !== label);
        arr[idx] = { ...arr[idx], labels: nextLabels };
      }
    },
    squashMergePullRequest: async (name, num, headSha) => {
      mergedShas.push(`${name}#${num}@${headSha}`);
      actions.push(`merge:${name}#${num}`);
      const arr = prs.get(name) ?? [];
      const idx = arr.findIndex((p) => p.number === num);
      if (idx >= 0) {
        arr[idx] = { ...arr[idx], state: 'closed', mergeSha: 'f'.repeat(64) };
        branchHeads.set(`${name}:main`, 'f'.repeat(64));
      }
      return 'f'.repeat(64);
    },
    deleteBranch: async (name, branch) => {
      branchHeads.delete(`${name}:${branch}`);
      actions.push(`delete-branch:${name}:${branch}`);
    },
    isActiveOrgAdmin: async (login) => admins.has(login),
  };

  return {
    gh,
    repos,
    emptyRepos,
    branchHeads,
    rulesets,
    milestones,
    issues,
    issueDetails,
    issueComments,
    blockedBy,
    blocking,
    files,
    prs,
    prFiles,
    prCommits,
    prComments,
    checkRuns,
    admins,
    actions,
    mergedShas,
    labelReconcileResults,
    fileReadCount,
    ensureRepo,
  };
}

async function generateEd25519PemPair() {
  const pair = (await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])) as CryptoKeyPair;
  const pkcs8 = new Uint8Array((await crypto.subtle.exportKey('pkcs8', pair.privateKey)) as ArrayBuffer);
  const spki = new Uint8Array((await crypto.subtle.exportKey('spki', pair.publicKey)) as ArrayBuffer);
  const wrap = (label: string, bytes: Uint8Array) => {
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    const b64 = btoa(bin).match(/.{1,64}/g)?.join('\n') ?? '';
    return `-----BEGIN ${label}-----\n${b64}\n-----END ${label}-----\n`;
  };
  return { privPem: wrap('PRIVATE KEY', pkcs8), pubPem: wrap('PUBLIC KEY', spki) };
}

const REVIEW_KEYPAIR = await generateEd25519PemPair();

function makeEnv(db: D1Like, queued: unknown[]): WorkerEnv {
  return {
    DB: db,
    GOVERNANCE_QUEUE: {
      send: async (msg) => { queued.push(msg); },
    },
    WEBHOOK_SECRET,
    QUEUE_SECRET,
    ADMIN_APP_ID: String(ADMIN_APP_ID),
    ADMIN_INSTALLATION_ID: '1',
    ADMIN_KEY: 'unused-in-mock-gw',
    WRITER_APP_ID: '103',
    WRITER_INSTALLATION_ID: '2',
    WRITER_KEY: 'unused-in-mock-gw',
    REVIEWER_APP_ID: String(REVIEWER_APP_ID),
    REVIEWER_INSTALLATION_ID: '3',
    REVIEWER_KEY: 'unused-in-mock-gw',
    MERGER_APP_ID: '104',
    MERGER_INSTALLATION_ID: '4',
    MERGER_KEY: 'unused-in-mock-gw',
    REVIEW_VERIFIER_PUBLIC_KEY: REVIEW_KEYPAIR.pubPem,
  };
}

function makeNoopFetch(): typeof fetch {
  return async () => {
    throw new Error('unexpected outbound fetch');
  };
}

test('静态约束：services 非测试源码禁止导入任何 node:* 模块', () => {
  const dir = join(process.cwd(), 'services');
  const files = readdirSync(dir).filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'));
  assert.ok(files.length >= 5);
  const nodeImportRe = /^\s*(?:import|export)\s+(?:type\s+)?(?:\*\s+as\s+[A-Za-z_$][\w$]*|\{[^}]*\}|[A-Za-z_$][\w$]*(?:\s*,\s*\{[^}]*\})?)\s+from\s+['"]node:|^\s*import\s+['"]node:|import\s*\(\s*['"]node:/m;
  for (const name of files) {
    const content = readFileSync(join(dir, name), 'utf8');
    assert.equal(nodeImportRe.test(content), false, `${name} 不得导入 node:* 模块`);
  }
});

test('路由白名单与 Webhook 恒定时间 HMAC-SHA256 验签（含 ping）', async () => {
  assert.equal(validateWebhookRoute('https://cf.example/gov/governance/github'), 'webhook');
  assert.equal(validateWebhookRoute('https://cf.example/gov/governance/health'), 'health');
  assert.equal(validateWebhookRoute('https://cf.example/github'), 'reject');
  assert.equal(validateWebhookRoute('https://cf.example/gov/governance/../github'), 'reject');
  assert.equal(validateWebhookRoute('https://cf.example/gov/governance%2fgithub'), 'reject');
  assert.equal(validateWebhookRoute('https://cf.example/gov/governance//github'), 'reject');

  const { db } = createSqliteD1();
  const queued: unknown[] = [];
  const env = makeEnv(db, queued);
  const worker = createGovernanceWorker();

  // 裸 /github 拒绝并附带固定安全头。
  const bareRes = await worker.fetch(new Request('https://cf.example/github', { method: 'POST' }), env);
  assert.equal(bareRes.status, 404);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
    assert.equal(bareRes.headers.get(k), v);
  }

  // ping 缺签名或错签名均必须拒绝。
  const pingBody = JSON.stringify({ zen: 'hello' });
  const badPing = await worker.fetch(
    new Request('https://cf.example/gov/governance/github', {
      method: 'POST',
      headers: { 'x-github-event': 'ping', 'x-github-delivery': 'd-ping-1', 'x-hub-signature-256': 'sha256=' + '0'.repeat(64) },
      body: pingBody,
    }),
    env
  );
  assert.equal(badPing.status, 401);

  const validSig = 'sha256=' + (await computeHmacSha256Hex(WEBHOOK_SECRET, new TextEncoder().encode(pingBody)));
  const okPing = await worker.fetch(
    new Request('https://cf.example/gov/governance/github', {
      method: 'POST',
      headers: { 'x-github-event': 'ping', 'x-github-delivery': 'd-ping-2', 'x-hub-signature-256': validSig },
      body: pingBody,
    }),
    env
  );
  assert.equal(okPing.status, 200);

  // 重复 delivery_id 幂等去重。
  const prPayload = JSON.stringify({
    action: 'opened',
    repository: { id: 5001, name: 'yantai-core' },
    pull_request: { number: 1 },
  });
  const prSig = 'sha256=' + (await computeHmacSha256Hex(WEBHOOK_SECRET, new TextEncoder().encode(prPayload)));
  const sendPr = () =>
    worker.fetch(
      new Request('https://cf.example/gov/governance/github', {
        method: 'POST',
        headers: { 'x-github-event': 'pull_request', 'x-github-delivery': 'd-dup-1', 'x-hub-signature-256': prSig },
        body: prPayload,
      }),
      env
    );
  assert.equal((await sendPr()).status, 202);
  assert.equal((await sendPr()).status, 202);
  assert.equal(queued.length, 1);

  // 篡改队列签名必须被丢弃。
  const validEnv = await signQueueEnvelope(QUEUE_SECRET, {
    deliveryId: 'd-q-1',
    event: 'pull_request',
    action: 'opened',
    repository: 'yantai-core',
    repositoryId: 5001,
    prNumber: 1,
    receivedAt: '2026-12-25T10:00:00Z',
  });
  assert.ok(await verifyQueueEnvelope(QUEUE_SECRET, validEnv));
  assert.equal(
    await verifyQueueEnvelope(QUEUE_SECRET, { ...validEnv, payload: { ...validEnv.payload, prNumber: 2 } }),
    null
  );
});

test('D1 租约争抢、永久撤销记录、fail-closed 熔断开关与同批事务审计回滚', async () => {
  const { db, raw } = createSqliteD1();

  // 租约互斥与过期接管。
  assert.equal(await acquireRepoLease(db, 'yantai-core', 'holder-a', '2026-12-25T10:00:00Z', 60), true);
  assert.equal(await acquireRepoLease(db, 'yantai-core', 'holder-b', '2026-12-25T10:00:30Z', 60), false);
  assert.equal(await acquireRepoLease(db, 'yantai-core', 'holder-b', '2026-12-25T10:01:00Z', 60), true);
  await releaseRepoLease(db, 'yantai-core', 'holder-b');

  // 撤销时间单调向前且永久保留。
  await recordRevocation(db, { repositoryId: 1, prNumber: 2, revokedAt: '2026-12-25T10:05:00Z', revokedBy: 'janssenkm', commentId: 11 });
  await recordRevocation(db, { repositoryId: 1, prNumber: 2, revokedAt: '2026-12-25T10:01:00Z', revokedBy: 'janssenkm', commentId: 10 });
  assert.equal(await getLatestRevocationAt(db, 1, 2), '2026-12-25T10:05:00Z');

  // 熔断开关 fail-closed。
  assert.equal(await isAutomationEnabled(db, 'auto_merge_enabled'), false);
  await setAutomationControl(db, {
    controlKey: 'auto_merge_enabled',
    enabled: true,
    changedAt: '2026-12-25T10:06:00Z',
    changedBy: 'janssenkm',
    reason: '演练开启',
  });
  assert.equal(await isAutomationEnabled(db, 'auto_merge_enabled'), true);

  // 模拟审计表写入失败触发整批回滚。
  raw.exec(`CREATE TRIGGER fail_audit BEFORE INSERT ON automation_control_audit BEGIN SELECT RAISE(ABORT, 'audit-fail'); END;`);
  await assert.rejects(() =>
    setAutomationControl(db, {
      controlKey: 'auto_merge_enabled',
      enabled: false,
      changedAt: '2026-12-25T10:07:00Z',
      changedBy: 'janssenkm',
      reason: '测试回滚',
    })
  );
  assert.equal(await isAutomationEnabled(db, 'auto_merge_enabled'), true);
});

test('四个 App 独立 JWT 与单仓最小权限令牌签发', async () => {
  const pem = await generateEphemeralPkcs8Pem();
  const creds: FourAppCredentials = {
    admin: { appId: 101, installationId: 1, privateKeyPem: pem },
    writer: { appId: 102, installationId: 2, privateKeyPem: pem },
    reviewer: { appId: 103, installationId: 3, privateKeyPem: pem },
    merger: { appId: 104, installationId: 4, privateKeyPem: pem },
  };
  const captured: Array<{ url: string; body: Record<string, unknown>; auth: string }> = [];
  const fakeFetch: typeof fetch = async (url, init) => {
    captured.push({
      url: String(url),
      auth: String((init?.headers as Record<string, string>)?.authorization ?? ''),
      body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
    });
    return new Response(JSON.stringify({ token: 'ghs_mock_token_1234567890' }), { status: 201 });
  };

  for (const role of ['admin', 'writer', 'reviewer', 'merger'] as const) {
    const token = await mintRepoToken(role, creds, 'yantai-core', { fetchImpl: fakeFetch });
    assert.equal(token, 'ghs_mock_token_1234567890');
    const last = captured[captured.length - 1];
    assert.deepEqual(last.body.repositories, ['yantai-core']);
    assert.deepEqual(last.body.permissions, ROLE_PERMISSIONS[role]);
    assert.ok(last.auth.startsWith('Bearer '));
  }

  // 日志脱敏校验。
  const redacted = redactLogText(`错误：${pem} token=ghs_mock_token_1234567890 Bearer abc.def.ghi key=my-secret`, ['my-secret']);
  assert.equal(redacted.includes('BEGIN PRIVATE KEY'), false);
  assert.equal(redacted.includes('ghs_mock_token_1234567890'), false);
  assert.equal(redacted.includes('my-secret'), false);
  assert.equal(redacted.includes('abc.def.ghi'), false);
});

test('空仓 M0 全自动接入与重投幂等，同时跳过私有与非法名仓库', async () => {
  const { db } = createSqliteD1();
  await setAutomationControl(db, {
    controlKey: 'onboarding_enabled',
    enabled: true,
    changedAt: '2026-12-25T10:00:00Z',
    changedBy: 'janssenkm',
    reason: '测试开启',
  });
  const fake = makeFakeGitHub();
  fake.ensureRepo('yantai-new');
  fake.emptyRepos.add('yantai-new');
  fake.ensureRepo('private-repo', { private: true });
  fake.ensureRepo('Yantai-BadName');

  const ctx = { db, gh: fake.gh, adminAppId: ADMIN_APP_ID, reviewerAppId: REVIEWER_APP_ID };
  assert.equal((await runEmptyRepoOnboarding(ctx, 'private-repo', 'h1')).action, 'skipped');
  assert.equal((await runEmptyRepoOnboarding(ctx, 'Yantai-BadName', 'h1')).action, 'skipped');

  assert.equal((await runEmptyRepoOnboarding(ctx, 'yantai-new', 'h1')).action, 'finalizing');
  const first = await runEmptyRepoOnboarding(ctx, 'yantai-new', 'h1');
  assert.equal(first.action, 'onboarded');
  assert.ok(fake.actions.includes(`issue:close:yantai-new#${first.issueNumber}`));
  assert.equal(fake.milestones.get('yantai-new')?.[0].state, 'closed');
  assert.ok(fake.actions.includes(`ruleset:yantai-new:${BRAND.rulesetGovChecks}`));
  assert.ok(
    fake.actions.indexOf(`ruleset:yantai-new:${BRAND.rulesetGovChecks}`) <
      fake.actions.indexOf(`issue:close:yantai-new#${first.issueNumber}`)
  );

  // 重投不会重复创建里程碑或 PR。
  const second = await runEmptyRepoOnboarding(ctx, 'yantai-new', 'h2');
  assert.equal(second.action, 'skipped');
  assert.equal(fake.milestones.get('yantai-new')?.length, 1);
});

test('已有消费仓 M0.x 补丁 PR 严禁跳过人工确认自动合并，且受管冲突零写入中止', async () => {
  const { db } = createSqliteD1();
  const fake = makeFakeGitHub();
  fake.ensureRepo('yantai-app');
  fake.files.set('yantai-app', new Map([['PROJECT.md', '# 自定义指南\n']]));

  const ctx = { db, gh: fake.gh, adminAppId: ADMIN_APP_ID, reviewerAppId: REVIEWER_APP_ID };
  const res = await runConsumerPatchSync(ctx, 'yantai-app', 'h1', '更新钩子');
  assert.equal(res.action, 'patch-pr-opened');
  assert.equal(res.milestoneTitle, 'M0.1 治理能力同步：更新钩子');
  assert.equal(fake.mergedShas.length, 0);
  // 扩展区自定义内容绝不被覆盖。
  assert.equal(fake.files.get('yantai-app')?.get('PROJECT.md'), '# 自定义指南\n');

  // 受管文件被本地篡改时，零写入中止。
  const fakeConflict = makeFakeGitHub();
  fakeConflict.ensureRepo('yantai-conflict');
  const desired = managedFiles('yantai-conflict');
  fakeConflict.files.set(
    'yantai-conflict',
    new Map([
      ...Object.entries(desired),
      ...Object.entries(partialManagedFiles()),
      ...Object.entries(seedFiles('yantai-conflict')),
      ['AGENTS.md', `${desired['AGENTS.md']}\n非法追加\n`],
    ])
  );
  const conflictRes = await runConsumerPatchSync({ ...ctx, gh: fakeConflict.gh }, 'yantai-conflict', 'h2');
  assert.equal(conflictRes.action, 'conflict');
  assert.equal(fakeConflict.prs.get('yantai-conflict')?.length, 0);
});

test('PR 三阶段检查、非管理员 /yantai revoke 拦截、熔断保护与受控自动合并', async () => {
  const { db } = createSqliteD1();
  const fake = makeFakeGitHub();
  const repo = fake.ensureRepo('yantai-core');
  fake.rulesets.set('yantai-core', [
    { ...desiredBaselineRuleset(), source_type: 'Repository', source: `${BRAND.orgName}/yantai-core` },
    { ...desiredGovChecksRuleset(ADMIN_APP_ID, REVIEWER_APP_ID), source_type: 'Repository', source: `${BRAND.orgName}/yantai-core` },
  ]);

  const coreMs = await fake.gh.createMilestone('yantai-core', 'M1 核心功能交付', '测试里程碑');
  const issue = await fake.gh.createIssue('yantai-core', {
    title: '实现核心功能',
    body: '完成最小核心实现。\n\n- [ ] AC-1 核心功能通过全链路检查。\n',
    milestoneNumber: coreMs.number,
    type: 'Feature',
    labels: ['governance'],
  });
  const pr: PullRequestDetail = {
    number: 10,
    state: 'open',
    draft: false,
    title: '新增核心功能',
    body: `说明改动。\n\nRefs #${issue.number}\n`,
    baseRef: 'main',
    baseSha: BASE_SHA,
    headRef: 'feat/1-core',
    headSha: HEAD_SHA,
    authorLogin: 'alice',
    labels: [],
  };
  fake.prs.set('yantai-core', [pr]);
  fake.prFiles.set('yantai-core#10', [{ filename: 'src/app.ts', status: 'added' }]);
  fake.prCommits.set('yantai-core#10', [
    { sha: '1'.repeat(40), message: 'feat(core): 新增核心功能', verified: true, authorLogin: 'alice' },
  ]);

  const queued: unknown[] = [];
  const env = makeEnv(db, queued);
  const logs: string[] = [];
  const worker = createGovernanceWorker({
    ghFactory: () => fake.gh,
    fetchImpl: makeNoopFetch(),
    now: () => '2026-12-25T10:10:00Z',
    logger: (_l, m) => logs.push(m),
  });

  // 1. 首次处理时未收到本地 Ed25519 审查，阻断在 awaiting-auto-review。
  const ev1 = await signQueueEnvelope(QUEUE_SECRET, {
    deliveryId: 'd-pr-1',
    event: 'pull_request',
    action: 'opened',
    repository: 'yantai-core',
    repositoryId: repo.id,
    prNumber: 10,
    receivedAt: '2026-12-25T10:00:00Z',
  });
  const acked: string[] = [];
  const msg1: QueueMessageLike = { body: ev1, ack: () => acked.push('1'), retry: () => {} };
  await worker.queue({ messages: [msg1] }, env);
  assert.ok(fake.actions.includes('check:admin:yantai-core:yantai/governance:failure'));
  assert.equal(fake.mergedShas.length, 0);

  // 通过 POST /gov/governance/review-submit 提交合法 Ed25519 approve 审查，自动推进至 awaiting-human。
  const nowSec = Math.floor(Date.parse('2026-12-25T10:10:00Z') / 1000);
  const reviewEnv = await signReviewSubmission(REVIEW_KEYPAIR.privPem, {
    repository: 'yantai-core',
    prNumber: 10,
    headSha: HEAD_SHA,
    reviewer: 'subagent/review',
    nonce: 'aaaa0000bbbb1111',
    issuedAt: nowSec,
    expiresAt: nowSec + 600,
    review: { verdict: 'approve', summary: '代码范围最小且符合规范。', findings: [], missing_verifications: [] },
  });
  const reviewResp = await worker.fetch(
    new Request(`https://cfworker-yantaiapp.ipzz.net${BRAND.routePrefix}/review-submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(reviewEnv),
    }),
    env
  );
  assert.equal(reviewResp.status, 200);
  assert.ok(fake.actions.includes('check:reviewer:yantai-core:yantai/auto-review:success'));
  assert.ok(fake.actions.includes('check:admin:yantai-core:yantai/governance:action_required'));
  assert.equal(fake.mergedShas.length, 0);

  // 提取 auto-review 摘要并计算验收摘要。
  const autoRun = (fake.checkRuns.get(`yantai-core@${HEAD_SHA}`) ?? []).find((r) => r.name === BRAND.checkAutoReview);
  const markerMatch = autoRun?.outputSummary?.match(/sha256="([0-9a-f]{64})"/);
  assert.ok(markerMatch);
  const issueSnap = fake.issueDetails.get(`yantai-core#${issue.number}`)!;
  const digest = computeAcceptanceDigest({
    repositoryId: repo.id,
    issueRepositoryId: issueSnap.repositoryId,
    issueNumber: issue.number,
    prNumber: 10,
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    issueDigest: computeIssueDigest({
      title: issueSnap.title,
      body: issueSnap.body,
      state: issueSnap.state,
      type: issueSnap.type,
      labels: issueSnap.labels,
    }),
    autoReviewDigest: markerMatch[1],
    closesIssue: false,
  });

  // 2. 非管理员评论 /yantai revoke 必须零写入、不更新 D1 撤销账本。
  const badRevoke = await signQueueEnvelope(QUEUE_SECRET, {
    deliveryId: 'd-rev-bad',
    event: 'issue_comment',
    action: 'created',
    repository: 'yantai-core',
    repositoryId: repo.id,
    prNumber: 10,
    commentId: 90,
    commentBody: '/yantai revoke',
    commentAuthor: 'outsider',
    commentCreatedAt: '2026-12-25T10:02:00Z',
    commentUpdatedAt: '2026-12-25T10:02:00Z',
    isPullRequestComment: true,
    receivedAt: '2026-12-25T10:02:00Z',
  });
  await worker.queue({ messages: [{ body: badRevoke, ack: () => {}, retry: () => {} }] }, env);
  assert.equal(await getLatestRevocationAt(db, repo.id, 10), null);

  // 3. 管理员发表未编辑审批评论，但 auto_merge_enabled 关闭时严禁合并。
  fake.prComments.set('yantai-core#10', [
    {
      id: 100,
      authorLogin: 'janssenkm',
      body: `/yantai approve ${digest}`,
      createdAt: '2026-12-25T10:05:00Z',
      updatedAt: '2026-12-25T10:05:00Z',
    },
  ]);
  const evApprove1 = await signQueueEnvelope(QUEUE_SECRET, {
    deliveryId: 'd-app-1',
    event: 'issue_comment',
    action: 'created',
    repository: 'yantai-core',
    repositoryId: repo.id,
    prNumber: 10,
    commentId: 100,
    commentBody: `/yantai approve ${digest}`,
    commentAuthor: 'janssenkm',
    commentCreatedAt: '2026-12-25T10:05:00Z',
    commentUpdatedAt: '2026-12-25T10:05:00Z',
    isPullRequestComment: true,
    receivedAt: '2026-12-25T10:05:00Z',
  });
  await worker.queue({ messages: [{ body: evApprove1, ack: () => {}, retry: () => {} }] }, env);
  assert.equal(fake.mergedShas.length, 0);

  // 4. 开启 auto_merge_enabled 后，绑定 headSha 受控合并并删分支。
  await setAutomationControl(db, {
    controlKey: 'auto_merge_enabled',
    enabled: true,
    changedAt: '2026-12-25T10:06:00Z',
    changedBy: 'janssenkm',
    reason: '放行自动合并',
  });
  const evApprove2 = await signQueueEnvelope(QUEUE_SECRET, {
    deliveryId: 'd-app-2',
    event: 'issue_comment',
    action: 'created',
    repository: 'yantai-core',
    repositoryId: repo.id,
    prNumber: 10,
    commentId: 100,
    commentBody: `/yantai approve ${digest}`,
    commentAuthor: 'janssenkm',
    commentCreatedAt: '2026-12-25T10:05:00Z',
    commentUpdatedAt: '2026-12-25T10:05:00Z',
    isPullRequestComment: true,
    receivedAt: '2026-12-25T10:06:30Z',
  });
  await worker.queue({ messages: [{ body: evApprove2, ack: () => {}, retry: () => {} }] }, env);
  assert.deepEqual(fake.mergedShas, [`yantai-core#10@${HEAD_SHA}`]);
  assert.ok(fake.actions.includes('delete-branch:yantai-core:feat/1-core'));
  // Refs #N 模式合并后严禁关闭关联 Issue。
  assert.equal(fake.actions.includes(`issue:close:yantai-core#${issue.number}`), false);
  assert.equal(fake.issueDetails.get(`yantai-core#${issue.number}`)?.state, 'open');
});

test('Cron 巡检与配置漂移告警 Issue 幂等创建', async () => {
  const { db } = createSqliteD1();
  const fake = makeFakeGitHub();
  fake.ensureRepo(BRAND.govRepo);
  fake.ensureRepo('yantai-drift');
  fake.rulesets.set('yantai-drift', []);

  const ctx = { db, gh: fake.gh, adminAppId: ADMIN_APP_ID, reviewerAppId: REVIEWER_APP_ID };
  const r1 = await runDriftAuditCron(ctx);
  const r2 = await runDriftAuditCron(ctx);
  assert.ok(r1.some((x) => x === 'created:yantai-drift'));
  assert.ok(r2.some((x) => x.startsWith('existing:yantai-drift#')));
  const driftIssues = (fake.issues.get(BRAND.govRepo) ?? []).filter((i) => i.title === '[配置漂移] YantaiApp/yantai-drift');
  assert.equal(driftIssues.length, 1);

  const sweep = await runPrSweepCron(ctx);
  assert.deepEqual(sweep, []);
});

test('生产部署就绪：内置钩子包与源码逐字节一致、Shell 权限 100755、UTF-8 编码与真实 SHA-256 探测', async () => {
  // 1. DEFAULT_HOOK_FILES 必须与 packages/hooks/scripts/* 逐字节一致。
  assert.deepEqual(DEFAULT_HOOK_FILES, loadHookFiles());

  const pem = await generateEphemeralPkcs8Pem();
  const creds: FourAppCredentials = {
    admin: { appId: ADMIN_APP_ID, installationId: 1, privateKeyPem: pem },
    writer: { appId: 103, installationId: 2, privateKeyPem: pem },
    reviewer: { appId: REVIEWER_APP_ID, installationId: 3, privateKeyPem: pem },
    merger: { appId: 104, installationId: 4, privateKeyPem: pem },
  };

  let capturedRootContent = '';
  let capturedTree: Array<{ path: string; mode: string }> = [];
  const refResponses = new Map<string, string | null>([
    ['repo-sha256', 'a'.repeat(64)],
    ['repo-sha1', 'b'.repeat(40)],
    ['repo-empty', null],
  ]);

  const fakeFetch: typeof fetch = async (rawUrl, init) => {
    const url = new URL(String(rawUrl));
    const method = String(init?.method ?? 'GET').toUpperCase();
    const body = typeof init?.body === 'string' && init.body ? (JSON.parse(init.body) as Record<string, unknown>) : null;

    if (url.pathname.includes('/access_tokens')) {
      return new Response(JSON.stringify({ token: 'ghs_probe_token' }), { status: 201 });
    }
    const repoMatch = /^\/repos\/YantaiApp\/([^/]+)$/.exec(url.pathname);
    if (repoMatch && method === 'GET') {
      return new Response(
        JSON.stringify({
          id: 9001,
          name: repoMatch[1],
          owner: { login: BRAND.orgName },
          private: false,
          fork: false,
          archived: false,
          default_branch: 'main',
        }),
        { status: 200 }
      );
    }
    const refMatch = /^\/repos\/YantaiApp\/([^/]+)\/git\/(?:ref\/heads\/main|matching-refs\/)$/.exec(url.pathname);
    if (refMatch && method === 'GET') {
      if (refMatch[1] === 'repo-tree') {
        return new Response(JSON.stringify({ object: { sha: 'c'.repeat(64) } }), { status: 200 });
      }
      const sha = refResponses.get(refMatch[1]) ?? null;
      if (sha === null) return new Response(JSON.stringify({ message: 'not found' }), { status: 404 });
      return new Response(JSON.stringify({ object: { sha } }), { status: 200 });
    }
    if (url.pathname.includes('/contents/') && method === 'PUT') {
      capturedRootContent = String(body?.content ?? '');
      return new Response(JSON.stringify({ commit: { sha: 'd'.repeat(64) } }), { status: 201 });
    }
    if (url.pathname.includes('/git/commits/') && method === 'GET') {
      return new Response(JSON.stringify({ tree: { sha: 'e'.repeat(64) } }), { status: 200 });
    }
    if (url.pathname.endsWith('/git/trees') && method === 'POST') {
      capturedTree = (body?.tree as Array<{ path: string; mode: string }>) ?? [];
      return new Response(JSON.stringify({ sha: 'f'.repeat(64) }), { status: 201 });
    }
    if (url.pathname.endsWith('/git/commits') && method === 'POST') {
      return new Response(JSON.stringify({ sha: '1'.repeat(64) }), { status: 201 });
    }
    if (url.pathname.endsWith('/git/refs') && method === 'POST') {
      return new Response(JSON.stringify({ ref: 'refs/heads/chore/gov-sync-m0' }), { status: 201 });
    }
    return new Response(JSON.stringify({ message: 'not found' }), { status: 404 });
  };

  const gw = createGitHubGateway(creds, { fetchImpl: fakeFetch });
  assert.equal((await gw.getRepo('repo-sha256')).objectFormat, 'sha256');
  assert.equal((await gw.getRepo('repo-sha1')).objectFormat, 'sha1');
  assert.equal((await gw.getRepo('repo-empty')).objectFormat, 'empty');

  await gw.createInitialRootCommit('repo-tree', { 'README.md': '# 中文标题\n' });
  assert.equal(Buffer.from(capturedRootContent, 'base64').toString('utf8'), '# 中文标题\n');

  await gw.upsertBranchWithFiles('repo-tree', 'chore/gov-sync-m0', 'main', {
    ...DEFAULT_HOOK_FILES,
    'AGENTS.md': '# 说明\n',
  }, 'chore(gov): 初始化');
  for (const name of ['pre-commit', 'commit-msg', 'pre-push']) {
    const entry = capturedTree.find((t) => t.path === `${BRAND.hooksPath}/${name}`);
    assert.equal(entry?.mode, '100755', `${name} 应具备可执行权限 100755`);
  }
  assert.equal(capturedTree.find((t) => t.path === `${BRAND.hooksPath}/doctor.ts`)?.mode, '100644');
  assert.equal(capturedTree.find((t) => t.path === 'AGENTS.md')?.mode, '100644');

  // 2. 空仓根提交若返回 40 位 SHA-1，必须立即中止且不创建规则集、里程碑或 PR。
  const { db } = createSqliteD1();
  await setAutomationControl(db, {
    controlKey: 'onboarding_enabled',
    enabled: true,
    changedAt: '2026-12-25T10:00:00Z',
    changedBy: 'janssenkm',
    reason: '测试 SHA-1 中止',
  });
  const fake = makeFakeGitHub();
  fake.ensureRepo('yantai-sha1-empty', { objectFormat: 'empty' });
  fake.emptyRepos.add('yantai-sha1-empty');
  const sha1Gh: GitHubGateway = {
    ...fake.gh,
    createInitialRootCommit: async () => '9'.repeat(40),
  };
  const aborted = await runEmptyRepoOnboarding(
    { db, gh: sha1Gh, adminAppId: ADMIN_APP_ID, reviewerAppId: REVIEWER_APP_ID },
    'yantai-sha1-empty',
    'h1'
  );
  assert.equal(aborted.action, 'manual-required');
  assert.equal(fake.actions.some((a) => a.startsWith('ruleset:')), false);
  assert.equal(fake.actions.some((a) => a.startsWith('milestone:create:')), false);
  assert.equal(fake.actions.some((a) => a.startsWith('pr:create:')), false);
});

test('getRulesets 自动展开 GitHub REST 列表摘要并通过 evaluateRulesets 校验', async () => {
  const pem = await generateEphemeralPkcs8Pem();
  const creds: FourAppCredentials = {
    admin: { appId: ADMIN_APP_ID, installationId: 1, privateKeyPem: pem },
    writer: { appId: 103, installationId: 2, privateKeyPem: pem },
    reviewer: { appId: REVIEWER_APP_ID, installationId: 3, privateKeyPem: pem },
    merger: { appId: 104, installationId: 4, privateKeyPem: pem },
  };
  const baselineDetail = {
    ...desiredBaselineRuleset(),
    id: 30490306,
    source_type: 'Repository',
    source: `${BRAND.orgName}/gov`,
  };
  let detailFetched = 0;
  const fakeFetch: typeof fetch = async (rawUrl) => {
    const url = new URL(String(rawUrl));
    if (url.pathname.includes('/access_tokens')) {
      return new Response(JSON.stringify({ token: 'ghs_rs_token' }), { status: 201 });
    }
    if (url.pathname === `/repos/${BRAND.orgName}/gov/rulesets`) {
      return new Response(
        JSON.stringify([
          {
            id: 30490306,
            name: BRAND.rulesetBaseline,
            target: 'branch',
            enforcement: 'active',
            source_type: 'Repository',
            source: `${BRAND.orgName}/gov`,
          },
        ]),
        { status: 200 }
      );
    }
    if (url.pathname === `/repos/${BRAND.orgName}/gov/rulesets/30490306`) {
      detailFetched++;
      return new Response(JSON.stringify(baselineDetail), { status: 200 });
    }
    return new Response(JSON.stringify({ message: 'not found' }), { status: 404 });
  };
  const gw = createGitHubGateway(creds, { fetchImpl: fakeFetch });
  const list = await gw.getRulesets('gov');
  assert.equal(detailFetched, 1);
  const evaluation = evaluateRulesets(list, 'gov', { adminAppId: ADMIN_APP_ID, reviewerAppId: REVIEWER_APP_ID });
  assert.equal(evaluation.status, 'compliant');
});

test('createGitHubGateway 在单次调用内按 role:repo 缓存安装令牌并复用不可变 repositoryId', async () => {
  const pem = await generateEphemeralPkcs8Pem();
  const creds: FourAppCredentials = {
    admin: { appId: ADMIN_APP_ID, installationId: 11, privateKeyPem: pem },
    writer: { appId: 103, installationId: 12, privateKeyPem: pem },
    reviewer: { appId: REVIEWER_APP_ID, installationId: 13, privateKeyPem: pem },
    merger: { appId: 104, installationId: 14, privateKeyPem: pem },
  };
  const mintedTokens: Array<{ installationId: string; repos: string[] }> = [];
  let repoGets = 0;

  const fakeFetch: typeof fetch = async (rawUrl, init) => {
    const url = new URL(String(rawUrl));
    const tokenMatch = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(url.pathname);
    if (tokenMatch) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { repositories?: string[] };
      mintedTokens.push({ installationId: tokenMatch[1], repos: body.repositories ?? [] });
      return new Response(JSON.stringify({ token: `tok_${tokenMatch[1]}_${(body.repositories ?? []).join(',')}` }), {
        status: 201,
      });
    }
    if (url.pathname === `/repos/${BRAND.orgName}/gov`) {
      repoGets++;
      return new Response(
        JSON.stringify({ id: 987654, name: 'gov', owner: { login: BRAND.orgName }, default_branch: 'main' }),
        { status: 200 }
      );
    }
    if (url.pathname === `/repos/${BRAND.orgName}/other`) {
      return new Response(
        JSON.stringify({ id: 123456, name: 'other', owner: { login: BRAND.orgName }, default_branch: 'main' }),
        { status: 200 }
      );
    }
    if (url.pathname === `/repos/${BRAND.orgName}/gov/git/ref/heads/main`) {
      return new Response(JSON.stringify({ object: { sha: 'a'.repeat(64) } }), { status: 200 });
    }
    if (url.pathname === `/repos/${BRAND.orgName}/other/git/ref/heads/main`) {
      return new Response(JSON.stringify({ object: { sha: 'b'.repeat(64) } }), { status: 200 });
    }
    if (url.pathname === `/repos/${BRAND.orgName}/gov/issues/19`) {
      return new Response(
        JSON.stringify({
          number: 19,
          state: 'open',
          title: '测试',
          body: '正文\n\n- [ ] AC-1 完成测试。\n',
          type: { name: 'Task' },
          labels: [{ name: 'governance' }],
          milestone: { number: 6, title: 'M4 治理可靠性修正与消费仓验收', state: 'open' },
          user: { login: 'janssenkm' },
        }),
        { status: 200 }
      );
    }
    if (url.pathname === `/repos/${BRAND.orgName}/gov/pulls/24/files`) {
      return new Response(JSON.stringify([]), { status: 200 });
    }
    if (url.pathname === `/repos/${BRAND.orgName}/gov/pulls/24/reviews` && init?.method === 'POST') {
      return new Response(JSON.stringify({ id: 1 }), { status: 200 });
    }
    return new Response(JSON.stringify({ message: 'not found' }), { status: 404 });
  };

  const gw = createGitHubGateway(creds, { fetchImpl: fakeFetch });
  const repo = await gw.getRepo('gov');
  assert.equal(repo.id, 987654);
  const issue = await gw.getIssue(BRAND.orgName, 'gov', 19);
  assert.equal(issue?.repositoryId, 987654);
  assert.deepEqual(issue?.milestone, { number: 6, title: 'M4 治理可靠性修正与消费仓验收', state: 'open' });
  assert.equal(issue?.authorLogin, 'janssenkm');
  assert.deepEqual(issue?.labels, ['governance']);
  assert.equal(repoGets, 1);

  await gw.listPullFiles('gov', 24, 1, 100);
  await gw.postPullReview('gov', 24, BASE_SHA, '测试审查');
  await gw.getRepo('other');

  assert.deepEqual(mintedTokens, [
    { installationId: '11', repos: ['gov'] },
    { installationId: '13', repos: ['gov'] },
    { installationId: '11', repos: ['other'] },
  ]);
});

test('getIssue 透传 milestone 与 authorLogin 并按 fail-closed 归一化异常字段', async () => {
  const pem = await generateEphemeralPkcs8Pem();
  const creds: FourAppCredentials = {
    admin: { appId: ADMIN_APP_ID, installationId: 11, privateKeyPem: pem },
    writer: { appId: 103, installationId: 12, privateKeyPem: pem },
    reviewer: { appId: REVIEWER_APP_ID, installationId: 13, privateKeyPem: pem },
    merger: { appId: 104, installationId: 14, privateKeyPem: pem },
  };
  const fixtures: Record<number, Record<string, unknown>> = {
    1: {
      number: 1, state: 'open', title: '缺失', body: 'b', type: { name: 'Task' }, labels: [],
      milestone: null, user: null,
    },
    2: {
      number: 2, state: 'open', title: '非法编号零', body: 'b', type: { name: 'Task' }, labels: [],
      milestone: { number: 0, title: 'M0', state: 'open' }, user: { login: '   ' },
    },
    3: {
      number: 3, state: 'open', title: '非法编号负数', body: 'b', type: { name: 'Task' }, labels: [],
      milestone: { number: -2, title: 'Bad', state: 'open' }, user: { login: 'alice' },
    },
    4: {
      number: 4, state: 'open', title: '非法编号小数', body: 'b', type: { name: 'Task' }, labels: [],
      milestone: { number: 1.5, title: 'Bad', state: 'open' }, user: { login: 'alice' },
    },
    5: {
      number: 5, state: 'open', title: '异常状态', body: 'b', type: { name: 'Task' }, labels: [],
      milestone: { number: 6, title: 'M4', state: 'draft' }, user: { login: ' yantai-admin[bot] ' },
    },
    6: {
      number: 6, state: 'open', title: '合规开放', body: 'b', type: { name: 'Feature' },
      labels: [{ name: 'governance' }],
      milestone: { number: 6, title: 'M4', state: 'open' }, user: { login: 'janssenkm' },
    },
  };
  const fakeFetch: typeof fetch = async (rawUrl, init) => {
    const url = new URL(String(rawUrl));
    if (/^\/app\/installations\/\d+\/access_tokens$/.test(url.pathname)) {
      return new Response(JSON.stringify({ token: 'tok' }), { status: 201 });
    }
    if (url.pathname === `/repos/${BRAND.orgName}/gov`) {
      return new Response(JSON.stringify({ id: 42, owner: { login: BRAND.orgName }, name: 'gov' }), { status: 200 });
    }
    const match = /^\/repos\/YantaiApp\/gov\/issues\/(\d+)$/.exec(url.pathname);
    if (match && fixtures[Number(match[1])]) {
      return new Response(JSON.stringify(fixtures[Number(match[1])]), { status: 200 });
    }
    return new Response(JSON.stringify({ message: `unexpected ${init?.method ?? 'GET'} ${url.pathname}` }), { status: 404 });
  };
  const gw = createGitHubGateway(creds, { fetchImpl: fakeFetch });

  const i1 = await gw.getIssue(BRAND.orgName, 'gov', 1);
  assert.equal(i1?.milestone, null);
  assert.equal(i1?.authorLogin, null);

  const i2 = await gw.getIssue(BRAND.orgName, 'gov', 2);
  assert.equal(i2?.milestone, null);
  assert.equal(i2?.authorLogin, null);

  const i3 = await gw.getIssue(BRAND.orgName, 'gov', 3);
  assert.equal(i3?.milestone, null);
  assert.equal(i3?.authorLogin, 'alice');

  const i4 = await gw.getIssue(BRAND.orgName, 'gov', 4);
  assert.equal(i4?.milestone, null);

  const i5 = await gw.getIssue(BRAND.orgName, 'gov', 5);
  assert.deepEqual(i5?.milestone, { number: 6, title: 'M4', state: 'closed' });
  assert.equal(i5?.authorLogin, 'yantai-admin[bot]');

  const i6 = await gw.getIssue(BRAND.orgName, 'gov', 6);
  assert.deepEqual(i6?.milestone, { number: 6, title: 'M4', state: 'open' });
  assert.equal(i6?.authorLogin, 'janssenkm');
  assert.deepEqual(i6?.labels, ['governance']);
});

test('受控合并后 Closes 显式关单且仅关闭 M0.x 补丁里程碑，不关闭普通业务里程碑', async () => {
  const { db } = createSqliteD1();
  await setAutomationControl(db, {
    controlKey: 'auto_merge_enabled',
    enabled: true,
    changedAt: '2026-12-25T10:00:00Z',
    changedBy: 'janssenkm',
    reason: '测试显式关单',
  });
  const fake = makeFakeGitHub();
  const repo = fake.ensureRepo('yantai-close-test');
  fake.rulesets.set('yantai-close-test', [
    { ...desiredBaselineRuleset(), source_type: 'Repository', source: `${BRAND.orgName}/yantai-close-test` },
    { ...desiredGovChecksRuleset(ADMIN_APP_ID, REVIEWER_APP_ID), source_type: 'Repository', source: `${BRAND.orgName}/yantai-close-test` },
  ]);
  const worker = createGovernanceWorker({
    ghFactory: () => fake.gh,
    fetchImpl: makeNoopFetch(),
    now: () => '2026-12-25T10:10:00Z',
  });
  const env = makeEnv(db, []);

  // 1. M0.1 补丁单 Closes 后应同时关闭补丁单与 M0.1 里程碑。
  const patchMs = await fake.gh.createMilestone('yantai-close-test', 'M0.1 治理能力同步：更新基线', '补丁');
  const patchIssue = await fake.gh.createIssue('yantai-close-test', {
    title: '同步 M0.1 治理基线',
    body: '同步补丁。\n\n- [ ] AC-1 完成 M0.1 补丁同步。\n',
    milestoneNumber: patchMs.number,
    type: 'Task',
    labels: ['governance'],
  });
  const patchAutoDigest = sha256Hex('patch-auto');
  const patchHead = 'c'.repeat(64);
  fake.checkRuns.set(`yantai-close-test@${patchHead}`, [
    {
      name: BRAND.checkAutoReview,
      status: 'completed',
      conclusion: 'success',
      appId: REVIEWER_APP_ID,
      completedAt: '2026-12-25T10:00:00Z',
      outputSummary: formatAutoReviewDigestMarker(patchAutoDigest),
      outputText: null,
    },
  ]);
  const patchPr: PullRequestDetail = {
    number: 20,
    state: 'open',
    draft: false,
    title: 'chore(gov): 同步 M0.1',
    body: `说明。\n\nCloses #${patchIssue.number}\n`,
    baseRef: 'main',
    baseSha: BASE_SHA,
    headRef: 'chore/gov-sync-m0-1',
    headSha: patchHead,
    authorLogin: 'alice',
    labels: [],
  };
  fake.prs.set('yantai-close-test', [patchPr]);
  fake.prFiles.set('yantai-close-test#20', [{ filename: 'README.md', status: 'modified' }]);
  fake.prCommits.set('yantai-close-test#20', [
    { sha: '2'.repeat(40), message: 'chore(gov): 同步补丁', verified: true, authorLogin: 'alice' },
  ]);
  const patchIssueSnap = fake.issueDetails.get(`yantai-close-test#${patchIssue.number}`)!;
  const patchDigest = computeAcceptanceDigest({
    repositoryId: repo.id,
    issueRepositoryId: patchIssueSnap.repositoryId,
    issueNumber: patchIssue.number,
    prNumber: 20,
    baseSha: BASE_SHA,
    headSha: patchHead,
    issueDigest: computeIssueDigest({
      title: patchIssueSnap.title,
      body: patchIssueSnap.body,
      state: 'open',
      type: patchIssueSnap.type,
      labels: patchIssueSnap.labels,
    }),
    autoReviewDigest: patchAutoDigest,
    closesIssue: true,
  });
  fake.prComments.set('yantai-close-test#20', [
    {
      id: 201,
      authorLogin: 'janssenkm',
      body: `/yantai approve-close ${patchDigest}`,
      createdAt: '2026-12-25T10:05:00Z',
      updatedAt: '2026-12-25T10:05:00Z',
    },
  ]);
  const evPatch = await signQueueEnvelope(QUEUE_SECRET, {
    deliveryId: 'd-patch-close',
    event: 'issue_comment',
    action: 'created',
    repository: 'yantai-close-test',
    repositoryId: repo.id,
    prNumber: 20,
    commentId: 201,
    commentBody: `/yantai approve-close ${patchDigest}`,
    commentAuthor: 'janssenkm',
    commentCreatedAt: '2026-12-25T10:05:00Z',
    commentUpdatedAt: '2026-12-25T10:05:00Z',
    isPullRequestComment: true,
    receivedAt: '2026-12-25T10:06:00Z',
  });
  await worker.queue({ messages: [{ body: evPatch, ack: () => {}, retry: () => {} }] }, env);
  assert.ok(fake.actions.includes(`issue:close:yantai-close-test#${patchIssue.number}`));
  assert.equal(fake.milestones.get('yantai-close-test')?.find((m) => m.number === patchMs.number)?.state, 'closed');

  // 2. 普通业务里程碑 M1 的 Issue Closes 后，只关 Issue，不关业务里程碑 M1。
  const bizMs = await fake.gh.createMilestone('yantai-close-test', 'M1 业务交付', '业务');
  const bizIssue = await fake.gh.createIssue('yantai-close-test', {
    title: '完成业务接口',
    body: '业务需求。\n\n- [ ] AC-1 业务接口上线可用。\n',
    milestoneNumber: bizMs.number,
    type: 'Feature',
    labels: ['governance'],
  });
  const bizHead = 'd'.repeat(64);
  fake.checkRuns.set(`yantai-close-test@${bizHead}`, [
    {
      name: BRAND.checkAutoReview,
      status: 'completed',
      conclusion: 'success',
      appId: REVIEWER_APP_ID,
      completedAt: '2026-12-25T10:00:00Z',
      outputSummary: formatAutoReviewDigestMarker(patchAutoDigest),
      outputText: null,
    },
  ]);
  const bizPr: PullRequestDetail = {
    number: 21,
    state: 'open',
    draft: false,
    title: 'feat(api): 完成业务接口',
    body: `说明。\n\nCloses #${bizIssue.number}\n`,
    baseRef: 'main',
    baseSha: BASE_SHA,
    headRef: 'feat/2-biz',
    headSha: bizHead,
    authorLogin: 'alice',
    labels: [],
  };
  fake.prs.set('yantai-close-test', [bizPr]);
  fake.prFiles.set('yantai-close-test#21', [{ filename: 'src/biz.ts', status: 'added' }]);
  fake.prCommits.set('yantai-close-test#21', [
    { sha: '3'.repeat(40), message: 'feat(api): 完成业务接口', verified: true, authorLogin: 'alice' },
  ]);
  const bizIssueSnap = fake.issueDetails.get(`yantai-close-test#${bizIssue.number}`)!;
  const bizDigest = computeAcceptanceDigest({
    repositoryId: repo.id,
    issueRepositoryId: bizIssueSnap.repositoryId,
    issueNumber: bizIssue.number,
    prNumber: 21,
    baseSha: BASE_SHA,
    headSha: bizHead,
    issueDigest: computeIssueDigest({
      title: bizIssueSnap.title,
      body: bizIssueSnap.body,
      state: 'open',
      type: bizIssueSnap.type,
      labels: bizIssueSnap.labels,
    }),
    autoReviewDigest: patchAutoDigest,
    closesIssue: true,
  });
  fake.prComments.set('yantai-close-test#21', [
    {
      id: 202,
      authorLogin: 'janssenkm',
      body: `/yantai approve-close ${bizDigest}`,
      createdAt: '2026-12-25T10:05:00Z',
      updatedAt: '2026-12-25T10:05:00Z',
    },
  ]);
  const evBiz = await signQueueEnvelope(QUEUE_SECRET, {
    deliveryId: 'd-biz-close',
    event: 'issue_comment',
    action: 'created',
    repository: 'yantai-close-test',
    repositoryId: repo.id,
    prNumber: 21,
    commentId: 202,
    commentBody: `/yantai approve-close ${bizDigest}`,
    commentAuthor: 'janssenkm',
    commentCreatedAt: '2026-12-25T10:05:00Z',
    commentUpdatedAt: '2026-12-25T10:05:00Z',
    isPullRequestComment: true,
    receivedAt: '2026-12-25T10:06:00Z',
  });
  await worker.queue({ messages: [{ body: evBiz, ack: () => {}, retry: () => {} }] }, env);
  assert.ok(fake.actions.includes(`issue:close:yantai-close-test#${bizIssue.number}`));
  assert.equal(fake.milestones.get('yantai-close-test')?.find((m) => m.number === bizMs.number)?.state, 'open');

  // 3. deleteBranch 遇瞬时错误时不得阻断 Closes 关联单的显式关闭。
  const flakyIssue = await fake.gh.createIssue('yantai-close-test', {
    title: '验证删分支异常隔离',
    body: '验证。\n\n- [ ] AC-1 删分支异常不阻断关单。\n',
    milestoneNumber: bizMs.number,
    type: 'Task',
    labels: ['governance'],
  });
  const flakyHead = 'e'.repeat(64);
  fake.checkRuns.set(`yantai-close-test@${flakyHead}`, [
    {
      name: BRAND.checkAutoReview,
      status: 'completed',
      conclusion: 'success',
      appId: REVIEWER_APP_ID,
      completedAt: '2026-12-25T10:00:00Z',
      outputSummary: formatAutoReviewDigestMarker(patchAutoDigest),
      outputText: null,
    },
  ]);
  fake.prs.set('yantai-close-test', [
    {
      number: 22,
      state: 'open',
      draft: false,
      title: 'fix(core): 验证删分支异常隔离',
      body: `说明。\n\nCloses #${flakyIssue.number}\n`,
      baseRef: 'main',
      baseSha: BASE_SHA,
      headRef: 'fix/3-flaky',
      headSha: flakyHead,
      authorLogin: 'alice',
      labels: [],
    },
  ]);
  fake.prFiles.set('yantai-close-test#22', [{ filename: 'src/flaky.ts', status: 'modified' }]);
  fake.prCommits.set('yantai-close-test#22', [
    { sha: '4'.repeat(40), message: 'fix(core): 验证删分支异常隔离', verified: true, authorLogin: 'alice' },
  ]);
  const flakySnap = fake.issueDetails.get(`yantai-close-test#${flakyIssue.number}`)!;
  const flakyDigest = computeAcceptanceDigest({
    repositoryId: repo.id,
    issueRepositoryId: flakySnap.repositoryId,
    issueNumber: flakyIssue.number,
    prNumber: 22,
    baseSha: BASE_SHA,
    headSha: flakyHead,
    issueDigest: computeIssueDigest({
      title: flakySnap.title,
      body: flakySnap.body,
      state: 'open',
      type: flakySnap.type,
      labels: flakySnap.labels,
    }),
    autoReviewDigest: patchAutoDigest,
    closesIssue: true,
  });
  fake.prComments.set('yantai-close-test#22', [
    {
      id: 203,
      authorLogin: 'janssenkm',
      body: `/yantai approve-close ${flakyDigest}`,
      createdAt: '2026-12-25T10:05:00Z',
      updatedAt: '2026-12-25T10:05:00Z',
    },
  ]);
  const flakyWorker = createGovernanceWorker({
    ghFactory: () => ({
      ...fake.gh,
      deleteBranch: async () => {
        throw new Error('transient 502');
      },
    }),
    fetchImpl: makeNoopFetch(),
    now: () => '2026-12-25T10:10:00Z',
  });
  const evFlaky = await signQueueEnvelope(QUEUE_SECRET, {
    deliveryId: 'd-flaky-close',
    event: 'issue_comment',
    action: 'created',
    repository: 'yantai-close-test',
    repositoryId: repo.id,
    prNumber: 22,
    commentId: 203,
    commentBody: `/yantai approve-close ${flakyDigest}`,
    commentAuthor: 'janssenkm',
    commentCreatedAt: '2026-12-25T10:05:00Z',
    commentUpdatedAt: '2026-12-25T10:05:00Z',
    isPullRequestComment: true,
    receivedAt: '2026-12-25T10:06:00Z',
  });
  await flakyWorker.queue({ messages: [{ body: evFlaky, ack: () => {}, retry: () => {} }] }, env);
  assert.ok(fake.actions.includes(`issue:close:yantai-close-test#${flakyIssue.number}`));
});

test('check_run 边缘过滤零写入与原生按钮端到端审批合并关单', async () => {
  const { db } = createSqliteD1();
  await setAutomationControl(db, {
    controlKey: 'auto_merge_enabled',
    enabled: true,
    changedAt: '2026-12-25T10:00:00Z',
    changedBy: 'janssenkm',
    reason: '测试按钮审批',
  });
  const fake = makeFakeGitHub();
  const repo = fake.ensureRepo('yantai-btn');
  fake.rulesets.set('yantai-btn', [
    { ...desiredBaselineRuleset(), source_type: 'Repository', source: `${BRAND.orgName}/yantai-btn` },
    { ...desiredGovChecksRuleset(ADMIN_APP_ID, REVIEWER_APP_ID), source_type: 'Repository', source: `${BRAND.orgName}/yantai-btn` },
  ]);
  const btnMs = await fake.gh.createMilestone('yantai-btn', 'M1 按钮审批', '测试里程碑');
  const issue = await fake.gh.createIssue('yantai-btn', {
    title: '按钮审批测试',
    body: '验证按钮审批与 awaiting-approval 标签。\n\n- [ ] AC-1 支持按钮审批。\n',
    milestoneNumber: btnMs.number,
    type: 'Task',
    labels: ['governance'],
  });
  const btnHead = 'f'.repeat(64);
  const autoDigest = sha256Hex('btn-auto');
  fake.checkRuns.set(`yantai-btn@${btnHead}`, [
    {
      name: BRAND.checkAutoReview,
      status: 'completed',
      conclusion: 'success',
      appId: REVIEWER_APP_ID,
      completedAt: '2026-12-25T10:00:00Z',
      outputSummary: formatAutoReviewDigestMarker(autoDigest),
      outputText: null,
    },
  ]);
  fake.prs.set('yantai-btn', [
    {
      number: 30,
      state: 'open',
      draft: false,
      title: 'feat(ux): 按钮审批',
      body: `改动说明。\n\nCloses #${issue.number}\n`,
      baseRef: 'main',
      baseSha: BASE_SHA,
      headRef: 'feat/30-btn',
      headSha: btnHead,
      authorLogin: 'alice',
      labels: [],
    },
  ]);
  fake.prFiles.set('yantai-btn#30', [{ filename: 'src/btn.ts', status: 'added' }]);
  fake.prCommits.set('yantai-btn#30', [
    { sha: '5'.repeat(40), message: 'feat(ux): 按钮审批', verified: true, authorLogin: 'alice' },
  ]);

  const queued: unknown[] = [];
  const publishedActions: Array<readonly Readonly<{ label: string; description: string; identifier: string }>[] | undefined> = [];
  const capturingGh: GitHubGateway = {
    ...fake.gh,
    publishCheckRun: async (role, name, input) => {
      if (input.name === BRAND.checkGovernance) {
        publishedActions.push(input.actions);
      }
      await fake.gh.publishCheckRun(role, name, input);
    },
  };
  const env = makeEnv(db, queued);
  const worker = createGovernanceWorker({
    ghFactory: () => capturingGh,
    fetchImpl: makeNoopFetch(),
    now: () => '2026-12-25T10:10:00Z',
  });

  // 1. 非 requested_action 的 check_run 在 HTTP 入口直接忽略：零入队、零 D1 写入。
  for (const act of ['created', 'completed']) {
    const rawBody = JSON.stringify({
      action: act,
      repository: { id: repo.id, name: 'yantai-btn' },
      check_run: { head_sha: btnHead, pull_requests: [{ number: 30 }] },
      sender: { login: 'github-actions[bot]' },
    });
    const sig = 'sha256=' + (await computeHmacSha256Hex(WEBHOOK_SECRET, new TextEncoder().encode(rawBody)));
    const resp = await worker.fetch(
      new Request(`https://cfworker-yantaiapp.ipzz.net${BRAND.routePrefix}/github`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'check_run',
          'x-github-delivery': `d-cr-ignore-${act}`,
          'x-hub-signature-256': sig,
        },
        body: rawBody,
      }),
      env
    );
    assert.equal(resp.status, 200);
    assert.deepEqual(await resp.json(), { ok: true, ignored: true });
  }
  assert.equal(queued.length, 0);
  const deliveriesAfterIgnored = await db.prepare('SELECT COUNT(*) AS c FROM deliveries').first<{ c: number }>();
  assert.equal(deliveriesAfterIgnored?.c, 0);

  // 2. PR opened 发布 awaiting-approval 标签与原生「批准并合并」按钮。
  const evOpen = await signQueueEnvelope(QUEUE_SECRET, {
    deliveryId: 'd-btn-open',
    event: 'pull_request',
    action: 'opened',
    repository: 'yantai-btn',
    repositoryId: repo.id,
    prNumber: 30,
    receivedAt: '2026-12-25T10:05:00Z',
  });
  await worker.queue({ messages: [{ body: evOpen, ack: () => {}, retry: () => {} }] }, env);
  assert.ok(fake.actions.includes(`label:yantai-btn#30:+${BRAND.labelAwaitingApproval}`));
  const lastActions = publishedActions[publishedActions.length - 1];
  assert.equal(lastActions?.[0]?.label, '批准并合并');

  const issueSnap = fake.issueDetails.get(`yantai-btn#${issue.number}`)!;
  const digest = computeAcceptanceDigest({
    repositoryId: repo.id,
    issueRepositoryId: issueSnap.repositoryId,
    issueNumber: issue.number,
    prNumber: 30,
    baseSha: BASE_SHA,
    headSha: btnHead,
    issueDigest: computeIssueDigest({
      title: issueSnap.title,
      body: issueSnap.body,
      state: 'open',
      type: issueSnap.type,
      labels: issueSnap.labels,
    }),
    autoReviewDigest: autoDigest,
    closesIssue: true,
  });
  const actionId = formatCheckRunActionId(true, digest);
  assert.equal(lastActions?.[0]?.identifier, actionId);

  // 3. 非管理员点击按钮：零合并、零关单。
  const evBadBtn = await signQueueEnvelope(QUEUE_SECRET, {
    deliveryId: 'd-btn-bad',
    event: 'check_run',
    action: 'requested_action',
    repository: 'yantai-btn',
    repositoryId: repo.id,
    prNumber: 30,
    actionActor: 'outsider',
    actionIdentifier: actionId,
    checkRunHeadSha: btnHead,
    checkRunCompletedAt: '2026-12-25T10:07:00Z',
    checkRunName: BRAND.checkGovernance,
    checkRunAppId: ADMIN_APP_ID,
    receivedAt: '2026-12-25T10:08:00Z',
  });
  await worker.queue({ messages: [{ body: evBadBtn, ack: () => {}, retry: () => {} }] }, env);
  assert.equal(fake.mergedShas.length, 0);

  // 3a. 伪造来源（非 Yantai Admin 或非 yantai/governance 检查名）：零合并、零关单。
  for (const spoof of [
    { checkRunName: 'other/check', checkRunAppId: ADMIN_APP_ID, id: 'd-btn-spoof-name' },
    { checkRunName: BRAND.checkGovernance, checkRunAppId: 999999, id: 'd-btn-spoof-app' },
  ]) {
    const evSpoof = await signQueueEnvelope(QUEUE_SECRET, {
      deliveryId: spoof.id,
      event: 'check_run',
      action: 'requested_action',
      repository: 'yantai-btn',
      repositoryId: repo.id,
      prNumber: 30,
      actionActor: 'janssenkm',
      actionIdentifier: actionId,
      checkRunHeadSha: btnHead,
      checkRunCompletedAt: '2026-12-25T10:08:00Z',
      checkRunName: spoof.checkRunName,
      checkRunAppId: spoof.checkRunAppId,
      receivedAt: '2026-12-25T10:09:00Z',
    });
    await worker.queue({ messages: [{ body: evSpoof, ack: () => {}, retry: () => {} }] }, env);
  }
  assert.equal(fake.mergedShas.length, 0);

  // 3b. 延迟到达漏洞拦截：check_run.completed_at 早于撤销时间（即使 receivedAt 晚于撤销时间）必须零合并。
  await recordRevocation(db, {
    repositoryId: repo.id,
    prNumber: 30,
    revokedAt: '2026-12-25T10:07:30Z',
    revokedBy: 'janssenkm',
    commentId: 999,
  });
  const evDelayedBtn = await signQueueEnvelope(QUEUE_SECRET, {
    deliveryId: 'd-btn-delayed',
    event: 'check_run',
    action: 'requested_action',
    repository: 'yantai-btn',
    repositoryId: repo.id,
    prNumber: 30,
    actionActor: 'janssenkm',
    actionIdentifier: actionId,
    checkRunHeadSha: btnHead,
    checkRunCompletedAt: '2026-12-25T10:07:00Z',
    checkRunName: BRAND.checkGovernance,
    checkRunAppId: ADMIN_APP_ID,
    receivedAt: '2026-12-25T10:09:00Z',
  });
  await worker.queue({ messages: [{ body: evDelayedBtn, ack: () => {}, retry: () => {} }] }, env);
  assert.equal(fake.mergedShas.length, 0);

  // 4. 管理员点击严格晚于撤销时间的检查按钮：通过 HTTP -> Queue -> TOCTOU -> 合并 -> 删分支 -> 移除标签 -> 自动关闭 Issue。
  const btnPayload = JSON.stringify({
    action: 'requested_action',
    repository: { id: repo.id, name: 'yantai-btn' },
    check_run: {
      name: BRAND.checkGovernance,
      app: { id: ADMIN_APP_ID },
      head_sha: btnHead,
      completed_at: '2026-12-25T10:08:00Z',
      pull_requests: [{ number: 30 }],
    },
    requested_action: { identifier: actionId },
    sender: { login: 'janssenkm' },
  });
  const btnSig = 'sha256=' + (await computeHmacSha256Hex(WEBHOOK_SECRET, new TextEncoder().encode(btnPayload)));
  const btnResp = await worker.fetch(
    new Request(`https://cfworker-yantaiapp.ipzz.net${BRAND.routePrefix}/github`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'check_run',
        'x-github-delivery': 'd-btn-ok',
        'x-hub-signature-256': btnSig,
      },
      body: btnPayload,
    }),
    env
  );
  assert.equal(btnResp.status, 202);
  assert.equal(queued.length, 1);

  await worker.queue({ messages: [{ body: queued[0], ack: () => {}, retry: () => {} }] }, env);
  assert.deepEqual(fake.mergedShas, [`yantai-btn#30@${btnHead}`]);
  assert.ok(fake.actions.includes(`label:yantai-btn#30:-${BRAND.labelAwaitingApproval}`));
  assert.ok(fake.actions.includes('delete-branch:yantai-btn:feat/30-btn'));
  assert.ok(fake.actions.includes(`issue:close:yantai-btn#${issue.number}`));
});

test('yantai/auto-review 瞬时失败后允许重试且合并前按检查名取最新记录', async () => {
  const { db } = createSqliteD1();
  await setAutomationControl(db, {
    controlKey: 'auto_merge_enabled',
    enabled: true,
    changedAt: '2026-12-25T10:00:00Z',
    changedBy: 'janssenkm',
    reason: '测试审查重试',
  });
  const fake = makeFakeGitHub();
  const repo = fake.ensureRepo('yantai-retry');
  fake.rulesets.set('yantai-retry', [
    { ...desiredBaselineRuleset(), source_type: 'Repository', source: `${BRAND.orgName}/yantai-retry` },
    { ...desiredGovChecksRuleset(ADMIN_APP_ID, REVIEWER_APP_ID), source_type: 'Repository', source: `${BRAND.orgName}/yantai-retry` },
  ]);
  const retryMs = await fake.gh.createMilestone('yantai-retry', 'M1 审查重试', '测试里程碑');
  const issue = await fake.gh.createIssue('yantai-retry', {
    title: '审查重试测试',
    body: '验证失败后自动重试。\n\n- [ ] AC-1 审查失败后可重试。\n',
    milestoneNumber: retryMs.number,
    type: 'Task',
    labels: ['governance'],
  });
  const retryHead = '9'.repeat(64);
  // 预设一条旧的 yantai/auto-review 失败记录。
  fake.checkRuns.set(`yantai-retry@${retryHead}`, [
    {
      name: BRAND.checkAutoReview,
      status: 'completed',
      conclusion: 'failure',
      appId: REVIEWER_APP_ID,
      completedAt: '2026-12-25T10:00:00Z',
      outputSummary: '临时超时',
      outputText: null,
    },
  ]);
  fake.prs.set('yantai-retry', [
    {
      number: 40,
      state: 'open',
      draft: false,
      title: 'fix(core): 重试测试',
      body: `说明。\n\nRefs #${issue.number}\n`,
      baseRef: 'main',
      baseSha: BASE_SHA,
      headRef: 'fix/40-retry',
      headSha: retryHead,
      authorLogin: 'alice',
      labels: [],
    },
  ]);
  fake.prFiles.set('yantai-retry#40', [{ filename: 'src/retry.ts', status: 'modified' }]);
  fake.prCommits.set('yantai-retry#40', [
    { sha: '8'.repeat(40), message: 'fix(core): 重试测试', verified: true, authorLogin: 'alice' },
  ]);

  const worker = createGovernanceWorker({
    ghFactory: () => fake.gh,
    fetchImpl: makeNoopFetch(),
    now: () => '2026-12-25T10:10:00Z',
  });
  const env = makeEnv(db, []);

  // 重新提交本地审查 approve 后必须覆盖旧的 failure 记录并推进到 awaiting-human。
  const retryNowSec = Math.floor(Date.parse('2026-12-25T10:10:00Z') / 1000);
  const retryEnv = await signReviewSubmission(REVIEW_KEYPAIR.privPem, {
    repository: 'yantai-retry',
    prNumber: 40,
    headSha: retryHead,
    reviewer: 'subagent/review',
    nonce: 'cccc2222dddd3333',
    issuedAt: retryNowSec,
    expiresAt: retryNowSec + 600,
    review: { verdict: 'approve', summary: '问题修复后复审通过。', findings: [], missing_verifications: [] },
  });
  const retryResp = await worker.fetch(
    new Request(`https://cfworker-yantaiapp.ipzz.net${BRAND.routePrefix}/review-submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(retryEnv),
    }),
    env
  );
  assert.equal(retryResp.status, 200);
  assert.ok(fake.actions.includes('check:reviewer:yantai-retry:yantai/auto-review:success'));
  assert.ok(fake.actions.includes('check:admin:yantai-retry:yantai/governance:action_required'));

  // 后续审批合并时不得被那条 10:00:00Z 的旧 failure 记录阻塞。
  const runs = fake.checkRuns.get(`yantai-retry@${retryHead}`) ?? [];
  const latestAuto = [...runs].reverse().find((r) => r.name === BRAND.checkAutoReview && r.conclusion === 'success');
  const markerMatch = latestAuto?.outputSummary?.match(/sha256="([0-9a-f]{64})"/);
  assert.ok(markerMatch);
  // 模拟最新成功记录的 completedAt 严格晚于旧失败记录。
  runs[runs.indexOf(latestAuto!)] = { ...latestAuto!, completedAt: '2026-12-25T10:06:00Z' };
  const issueSnap = fake.issueDetails.get(`yantai-retry#${issue.number}`)!;
  const digest = computeAcceptanceDigest({
    repositoryId: repo.id,
    issueRepositoryId: issueSnap.repositoryId,
    issueNumber: issue.number,
    prNumber: 40,
    baseSha: BASE_SHA,
    headSha: retryHead,
    issueDigest: computeIssueDigest({
      title: issueSnap.title,
      body: issueSnap.body,
      state: 'open',
      type: issueSnap.type,
      labels: issueSnap.labels,
    }),
    autoReviewDigest: markerMatch[1],
    closesIssue: false,
  });
  const evApprove = await signQueueEnvelope(QUEUE_SECRET, {
    deliveryId: 'd-retry-approve',
    event: 'check_run',
    action: 'requested_action',
    repository: 'yantai-retry',
    repositoryId: repo.id,
    prNumber: 40,
    actionActor: 'janssenkm',
    actionIdentifier: formatCheckRunActionId(false, digest),
    checkRunHeadSha: retryHead,
    checkRunCompletedAt: '2026-12-25T10:07:00Z',
    checkRunName: BRAND.checkGovernance,
    checkRunAppId: ADMIN_APP_ID,
    receivedAt: '2026-12-25T10:08:00Z',
  });
  await worker.queue({ messages: [{ body: evApprove, ack: () => {}, retry: () => {} }] }, env);
  assert.deepEqual(fake.mergedShas, [`yantai-retry#40@${retryHead}`]);
});

test('processPullRequest 仓库互斥租约：巡检遇忙跳过，队列事件遇忙返回 lease-busy 延迟重试', async () => {
  const { db, raw } = createSqliteD1();
  const fake = makeFakeGitHub();
  const repo = fake.ensureRepo('yantai-lease');
  const leaseHead = '7'.repeat(64);
  fake.prs.set('yantai-lease', [
    {
      number: 55,
      state: 'open',
      draft: false,
      title: 'fix(core): 租约互斥测试',
      body: '说明。\n\nRefs #1\n',
      baseRef: 'main',
      baseSha: BASE_SHA,
      headRef: 'fix/55-lease',
      headSha: leaseHead,
      authorLogin: 'alice',
      labels: [],
    },
  ]);
  const locked = await acquireRepoLease(db, 'yantai-lease', 'delivery:active', '2026-12-25T12:00:00Z');
  assert.equal(locked, true);

  const ctx = {
    db,
    gh: fake.gh,
    adminAppId: ADMIN_APP_ID,
    reviewerAppId: REVIEWER_APP_ID,
    fetchImpl: makeNoopFetch(),
    now: () => '2026-12-25T12:01:00Z',
  };

  // Cron 巡检遇租约忙必须静默跳过，零 Check Run 写入。
  const swept = await runPrSweepCron(ctx);
  assert.deepEqual(swept, ['yantai-lease#55:skipped']);
  assert.equal(fake.actions.filter((a) => a.startsWith('check:')).length, 0);

  // 队列事件遇租约忙必须重排延迟重试（不得记为 done/failed 或提前 ack）。
  const logs: string[] = [];
  const worker = createGovernanceWorker({
    ghFactory: () => fake.gh,
    fetchImpl: makeNoopFetch(),
    now: () => '2026-12-25T12:01:00Z',
    logger: (_level, msg) => logs.push(msg),
  });
  let retried = 0;
  let acked = 0;
  let retryOpts: { delaySeconds?: number } | undefined;
  const evBusy = await signQueueEnvelope(QUEUE_SECRET, {
    deliveryId: 'd-busy-1',
    event: 'pull_request',
    action: 'synchronize',
    repository: 'yantai-lease',
    repositoryId: repo.id,
    prNumber: 55,
    receivedAt: '2026-12-25T12:01:00Z',
  });
  await worker.queue(
    {
      messages: [
        {
          body: evBusy,
          ack: () => { acked++; },
          retry: (opts) => { retried++; retryOpts = opts; },
        },
      ],
    },
    makeEnv(db, [])
  );
  assert.equal(acked, 0);
  assert.equal(retried, 1);
  assert.deepEqual(retryOpts, { delaySeconds: DEFAULT_REPO_LEASE_TTL_SECONDS });
  assert.deepEqual(
    { ...(raw.prepare(`SELECT status, error_summary FROM deliveries WHERE delivery_id = 'd-busy-1'`).get() as object) },
    { status: 'queued', error_summary: 'pr:lease-busy' }
  );
  assert.equal(
    (raw.prepare(`SELECT state FROM delivery_outbox WHERE delivery_id = 'd-busy-1'`).get() as { state: string }).state,
    'enqueued'
  );
  assert.ok(logs.some((m) => m.includes('delivery_lease_busy') && m.includes('outcome=pr:lease-busy')));

  // review-submit 遇租约忙返回 409。
  const busyNowSec = Math.floor(Date.parse('2026-12-25T12:01:00Z') / 1000);
  const busyReview = await signReviewSubmission(REVIEW_KEYPAIR.privPem, {
    repository: 'yantai-lease',
    prNumber: 55,
    headSha: leaseHead,
    reviewer: 'subagent/review',
    nonce: 'eeee4444ffff5555',
    issuedAt: busyNowSec,
    expiresAt: busyNowSec + 600,
    review: { verdict: 'approve', summary: '租约占用场景测试。', findings: [], missing_verifications: [] },
  });
  const busyResp = await worker.fetch(
    new Request(`https://cfworker-yantaiapp.ipzz.net${BRAND.routePrefix}/review-submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(busyReview),
    }),
    makeEnv(db, [])
  );
  assert.equal(busyResp.status, 409);
  assert.equal(((await busyResp.json()) as { error?: string }).error, 'lease-busy');
});

test('队列严格签名拒收旧版 v1 签名与篡改消息，且 Webhook 入口白名单过滤 issues 与 issue_dependencies 零写入', async () => {
  const { db, raw } = createSqliteD1();
  const fake = makeFakeGitHub();
  const repo = fake.ensureRepo('yantai-upgrade', { id: 1099 });

  const v1Payload = {
    deliveryId: 'd-v1-revoke',
    event: 'issue_comment',
    action: 'created',
    repository: repo.name,
    repositoryId: repo.id,
    prNumber: 9,
    commentId: 901,
    commentBody: '/yantai revoke',
    commentAuthor: 'janssenkm',
    commentCreatedAt: '2026-12-25T16:00:00Z',
    commentUpdatedAt: '2026-12-25T16:00:00Z',
    isPullRequestComment: true,
    receivedAt: '2026-12-25T16:00:01Z',
  };
  const v1CanonicalBytes = new TextEncoder().encode(
    JSON.stringify({
      deliveryId: v1Payload.deliveryId,
      event: v1Payload.event,
      action: v1Payload.action,
      repository: v1Payload.repository,
      repositoryId: v1Payload.repositoryId,
      prNumber: v1Payload.prNumber,
      issueNumber: null,
      commentId: v1Payload.commentId,
      commentBody: v1Payload.commentBody,
      commentAuthor: v1Payload.commentAuthor,
      commentCreatedAt: v1Payload.commentCreatedAt,
      commentUpdatedAt: v1Payload.commentUpdatedAt,
      isPullRequestComment: v1Payload.isPullRequestComment,
      receivedAt: v1Payload.receivedAt,
    })
  );
  const v1Sig = await computeHmacSha256Hex(QUEUE_SECRET, v1CanonicalBytes);
  const v1Envelope = { payload: v1Payload, signature: v1Sig };
  const injectedWithAction = {
    payload: { ...v1Payload, deliveryId: 'd-v1-inject-1', actionIdentifier: 'ap:0123456789abcdef' },
    signature: v1Sig,
  };
  const tamperedBody = {
    payload: { ...v1Payload, commentBody: '/yantai approve 0123456789ab' },
    signature: v1Sig,
  };

  assert.equal(await verifyQueueEnvelope(QUEUE_SECRET, v1Envelope), null);
  assert.equal(await verifyQueueEnvelope(QUEUE_SECRET, injectedWithAction), null);
  assert.equal(await verifyQueueEnvelope(QUEUE_SECRET, tamperedBody), null);

  const queued: unknown[] = [];
  const env = makeEnv(db, queued);
  const worker = createGovernanceWorker({
    ghFactory: () => fake.gh,
    fetchImpl: makeNoopFetch(),
    now: () => '2026-12-25T16:00:02Z',
  });
  let badAcked = 0;
  await worker.queue(
    {
      messages: [
        { body: v1Envelope, ack: () => { badAcked++; }, retry: () => {} },
        { body: injectedWithAction, ack: () => { badAcked++; }, retry: () => {} },
        { body: tamperedBody, ack: () => { badAcked++; }, retry: () => {} },
      ],
    },
    env
  );
  assert.equal(badAcked, 3);
  assert.equal(await getLatestRevocationAt(db, repo.id, 9), null);

  // 已通过 HMAC 验签的非白名单事件与动作必须在入口直接丢弃，确保零入队、零 D1 写入。
  const ignoredEvents = [
    { event: 'issues', action: 'edited' },
    { event: 'issues', action: 'labeled' },
    { event: 'issue_dependencies', action: 'blocking_added' },
    { event: 'issue_dependencies', action: 'blocking_removed' },
    { event: 'pull_request', action: 'labeled' },
    { event: 'issue_comment', action: 'edited' },
    { event: 'check_run', action: 'completed' },
  ];
  for (let i = 0; i < ignoredEvents.length; i++) {
    const item = ignoredEvents[i];
    const body = JSON.stringify({ action: item.action, repository: { id: repo.id, name: repo.name } });
    const sig = 'sha256=' + (await computeHmacSha256Hex(WEBHOOK_SECRET, new TextEncoder().encode(body)));
    const resp = await worker.fetch(
      new Request('https://cf.example/gov/governance/github', {
        method: 'POST',
        headers: {
          'x-github-event': item.event,
          'x-github-delivery': `d-ignore-${i}`,
          'x-hub-signature-256': sig,
        },
        body,
      }),
      env
    );
    assert.equal(resp.status, 200);
    assert.deepEqual(await resp.json(), { ok: true, ignored: true });
  }
  assert.equal(queued.length, 0);
  const deliveryCount = raw.prepare('SELECT COUNT(*) AS cnt FROM deliveries').get() as { cnt: number };
  assert.equal(deliveryCount.cnt, 0);
});

test('POST /gov/governance/review-submit Ed25519 验签正反例、防重放、撤销时序、请求体 413 硬限与 30 天投递滚动清理', async () => {
  const { db, raw } = createSqliteD1();
  const fake = makeFakeGitHub();
  const repo = fake.ensureRepo('yantai-review-api', { id: 1200 });
  fake.rulesets.set(repo.name, [
    { ...desiredBaselineRuleset(), source_type: 'Repository', source: `${BRAND.orgName}/${repo.name}` },
    { ...desiredGovChecksRuleset(ADMIN_APP_ID, REVIEWER_APP_ID), source_type: 'Repository', source: `${BRAND.orgName}/${repo.name}` },
  ]);
  const reviewApiMs = await fake.gh.createMilestone(repo.name, 'M1 审查端点', '测试里程碑');
  const issue = await fake.gh.createIssue(repo.name, {
    title: '本地审查端点验收',
    body: '验证 Ed25519 提交、413 限制与投递清理。\n\n- [ ] AC-1 本地审查提交验证通过。\n',
    milestoneNumber: reviewApiMs.number,
    type: 'Feature',
    labels: ['governance'],
  });
  const headSha = 'd'.repeat(64);
  fake.prs.set(repo.name, [
    {
      number: 77,
      state: 'open',
      draft: false,
      title: 'feat(services): 本地审查提交',
      body: `实现 Ed25519 验签端点。\n\nRefs #${issue.number}\n`,
      baseRef: 'main',
      baseSha: BASE_SHA,
      headRef: 'feat/77-review',
      headSha,
      authorLogin: 'alice',
      labels: [],
    },
  ]);
  fake.prFiles.set(`${repo.name}#77`, [{ filename: 'services/index.ts', status: 'modified' }]);
  fake.prCommits.set(`${repo.name}#77`, [
    { sha: 'f'.repeat(40), message: 'feat(services): 本地审查提交', verified: true, authorLogin: 'alice' },
  ]);

  let currentNow = '2026-12-25T18:00:00Z';
  const worker = createGovernanceWorker({
    ghFactory: () => fake.gh,
    fetchImpl: makeNoopFetch(),
    now: () => currentNow,
  });
  const env = makeEnv(db, []);
  const submitUrl = `https://cfworker-yantaiapp.ipzz.net${BRAND.routePrefix}/review-submit`;
  const postSubmit = (body: string) =>
    worker.fetch(
      new Request(submitUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      }),
      env
    );

  // 1. 路由仅允许 POST，且超过体积上限返回 413。
  const getResp = await worker.fetch(new Request(submitUrl, { method: 'GET' }), env);
  assert.equal(getResp.status, 405);
  assert.equal(getResp.headers.get('x-content-type-options'), SECURITY_HEADERS['x-content-type-options']);

  const hugeReview = await postSubmit('x'.repeat(MAX_REVIEW_BODY_BYTES + 1));
  assert.equal(hugeReview.status, 413);
  const hugeWebhook = await worker.fetch(
    new Request(`https://cfworker-yantaiapp.ipzz.net${BRAND.routePrefix}/github`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'x'.repeat(MAX_WEBHOOK_BODY_BYTES + 1),
    }),
    env
  );
  assert.equal(hugeWebhook.status, 413);

  const nowSec = Math.floor(Date.parse(currentNow) / 1000);
  const wrongPair = await generateEd25519PemPair();

  // 2. 错误私钥签名 → 401；过期凭据 → 401；approve 夹带 blocker → 400。
  const wrongSigEnv = await signReviewSubmission(wrongPair.privPem, {
    repository: repo.name,
    prNumber: 77,
    headSha,
    reviewer: 'subagent/review',
    nonce: '0000000000000001',
    issuedAt: nowSec,
    expiresAt: nowSec + 600,
    review: { verdict: 'approve', summary: '错误私钥测试。', findings: [], missing_verifications: [] },
  });
  assert.equal((await postSubmit(JSON.stringify(wrongSigEnv))).status, 401);

  const expiredEnv = await signReviewSubmission(REVIEW_KEYPAIR.privPem, {
    repository: repo.name,
    prNumber: 77,
    headSha,
    reviewer: 'subagent/review',
    nonce: '0000000000000002',
    issuedAt: nowSec - 1200,
    expiresAt: nowSec - 60,
    review: { verdict: 'approve', summary: '过期凭据测试。', findings: [], missing_verifications: [] },
  });
  assert.equal((await postSubmit(JSON.stringify(expiredEnv))).status, 401);

  const contradictoryEnv = await signReviewSubmission(REVIEW_KEYPAIR.privPem, {
    repository: repo.name,
    prNumber: 77,
    headSha,
    reviewer: 'subagent/review',
    nonce: '0000000000000003',
    issuedAt: nowSec,
    expiresAt: nowSec + 600,
    review: {
      verdict: 'approve',
      summary: '自相矛盾的通过报告。',
      findings: [{ severity: 'blocker', file: 'services/index.ts', title: '阻断项', detail: '尚未修复。' }],
      missing_verifications: [],
    },
  });
  assert.equal((await postSubmit(JSON.stringify(contradictoryEnv))).status, 400);

  // 3. 过期 headSha → 409。
  const staleHeadEnv = await signReviewSubmission(REVIEW_KEYPAIR.privPem, {
    repository: repo.name,
    prNumber: 77,
    headSha: 'e'.repeat(64),
    reviewer: 'subagent/review',
    nonce: '0000000000000004',
    issuedAt: nowSec,
    expiresAt: nowSec + 600,
    review: { verdict: 'approve', summary: '过期提交测试。', findings: [], missing_verifications: [] },
  });
  assert.equal((await postSubmit(JSON.stringify(staleHeadEnv))).status, 409);

  // 4. 合法 request_changes（不通过）→ 发布 failure 并硬阻断，重复 nonce → 409。
  const failEnv = await signReviewSubmission(REVIEW_KEYPAIR.privPem, {
    repository: repo.name,
    prNumber: 77,
    headSha,
    reviewer: 'subagent/review',
    nonce: '0000000000000005',
    issuedAt: nowSec,
    expiresAt: nowSec + 600,
    review: {
      verdict: 'request_changes',
      summary: '发现未修复缺陷，判定不通过。',
      findings: [{ severity: 'blocker', file: 'services/index.ts', title: '缺陷', detail: '请修复。' }],
      missing_verifications: [],
    },
  });
  const failResp = await postSubmit(JSON.stringify(failEnv));
  assert.equal(failResp.status, 200);
  const failJson = (await failResp.json()) as { passed: boolean; conclusion: string; governanceStatus: string };
  assert.equal(failJson.passed, false);
  assert.equal(failJson.conclusion, 'failure');
  assert.equal(failJson.governanceStatus, 'blocked');
  assert.equal((await postSubmit(JSON.stringify(failEnv))).status, 409);

  // 5. 撤销时间不早于签发时间 → 409。
  await recordRevocation(db, {
    repositoryId: repo.id,
    prNumber: 77,
    revokedAt: '2026-12-25T18:00:00Z',
    revokedBy: 'janssenkm',
    commentId: 99,
  });
  const revokedEnv = await signReviewSubmission(REVIEW_KEYPAIR.privPem, {
    repository: repo.name,
    prNumber: 77,
    headSha,
    reviewer: 'subagent/review',
    nonce: '0000000000000006',
    issuedAt: nowSec,
    expiresAt: nowSec + 600,
    review: { verdict: 'approve', summary: '撤销前的旧签发。', findings: [], missing_verifications: [] },
  });
  assert.equal((await postSubmit(JSON.stringify(revokedEnv))).status, 409);

  // 6. 撤销后重新签发 approve（通过）→ 发布 success 并推进 awaiting-approval。
  currentNow = '2026-12-25T18:00:10Z';
  const passEnv = await signReviewSubmission(REVIEW_KEYPAIR.privPem, {
    repository: repo.name,
    prNumber: 77,
    headSha,
    reviewer: 'subagent/review',
    nonce: '0000000000000007',
    issuedAt: nowSec + 10,
    expiresAt: nowSec + 610,
    review: { verdict: 'approve', summary: '修复完成并通过复审。', findings: [], missing_verifications: [] },
  });
  const passResp = await postSubmit(JSON.stringify(passEnv));
  assert.equal(passResp.status, 200);
  const passJson = (await passResp.json()) as { passed: boolean; conclusion: string; governanceStatus: string };
  assert.equal(passJson.passed, true);
  assert.equal(passJson.conclusion, 'success');
  assert.equal(passJson.governanceStatus, 'awaiting-human');
  assert.ok(fake.actions.includes(`label:${repo.name}#77:+${BRAND.labelAwaitingApproval}`));

  // 7. 30 天投递滚动清理：仅删除旧终态记录，保留 processing 与 revocations 永久账本。
  await recordDelivery(db, {
    deliveryId: 'old-done',
    event: 'pull_request',
    action: 'opened',
    repository: repo.name,
    receivedAt: '2026-11-01T00:00:00Z',
  });
  raw.prepare(`UPDATE deliveries SET status = 'done' WHERE delivery_id = 'old-done'`).run();
  await recordDelivery(db, {
    deliveryId: 'old-processing',
    event: 'pull_request',
    action: 'opened',
    repository: repo.name,
    receivedAt: '2026-11-01T00:00:00Z',
  });
  raw.prepare(`UPDATE deliveries SET status = 'processing' WHERE delivery_id = 'old-processing'`).run();
  const pruned = await pruneExpiredDeliveries(db, '2026-11-25T18:00:10Z');
  assert.equal(pruned, 1);
  assert.equal(await getLatestRevocationAt(db, repo.id, 77), '2026-12-25T18:00:00Z');
  const remainIds = (raw.prepare(`SELECT delivery_id FROM deliveries ORDER BY delivery_id`).all() as Array<{ delivery_id: string }>).map(
    (r) => r.delivery_id
  );
  assert.equal(remainIds.includes('old-done'), false);
  assert.equal(remainIds.includes('old-processing'), true);

  // 8. 端到端验证 worker.scheduled 0 */6 * * * 分支自动触发 30 天终态投递清理并输出日志，保留 revocations。
  await setAutomationControl(db, {
    controlKey: 'cron_enabled',
    enabled: true,
    changedAt: '2026-12-25T18:00:00Z',
    changedBy: 'janssenkm',
    reason: '测试定时清理分支',
  });
  await recordDelivery(db, {
    deliveryId: 'old-scheduled-done',
    event: 'pull_request',
    action: 'opened',
    repository: repo.name,
    receivedAt: '2026-11-01T00:00:00Z',
  });
  raw.prepare(`UPDATE deliveries SET status = 'done' WHERE delivery_id = 'old-scheduled-done'`).run();
  const cronLogs: string[] = [];
  const cronWorker = createGovernanceWorker({
    ghFactory: () => fake.gh,
    fetchImpl: makeNoopFetch(),
    now: () => '2026-12-25T18:00:10Z',
    logger: (_level, message) => cronLogs.push(message),
  });
  await cronWorker.scheduled({ cron: '0 */6 * * *', scheduledTime: Date.parse('2026-12-25T18:00:10Z') }, env);
  const afterCronIds = (raw.prepare(`SELECT delivery_id FROM deliveries`).all() as Array<{ delivery_id: string }>).map(
    (r) => r.delivery_id
  );
  assert.equal(afterCronIds.includes('old-scheduled-done'), false);
  assert.equal(await getLatestRevocationAt(db, repo.id, 77), '2026-12-25T18:00:00Z');
  assert.ok(cronLogs.some((m) => m.includes('清理过期投递 1 条')));
});

test('空仓探测 409 与删分支 422 精确容错（fail-closed）及 M0 接入依赖原生自动删分支', async () => {
  const pem = await generateEphemeralPkcs8Pem();
  const creds: FourAppCredentials = {
    admin: { appId: ADMIN_APP_ID, installationId: 1, privateKeyPem: pem },
    writer: { appId: 103, installationId: 2, privateKeyPem: pem },
    reviewer: { appId: REVIEWER_APP_ID, installationId: 3, privateKeyPem: pem },
    merger: { appId: 104, installationId: 4, privateKeyPem: pem },
  };

  const fakeFetch: typeof fetch = async (rawUrl, init) => {
    const url = new URL(String(rawUrl));
    const method = String(init?.method ?? 'GET').toUpperCase();
    if (url.pathname.includes('/access_tokens')) {
      return new Response(JSON.stringify({ token: 'ghs_test_409_422' }), { status: 201 });
    }
    const repoMatch = /^\/repos\/YantaiApp\/([^/]+)$/.exec(url.pathname);
    if (repoMatch && method === 'GET') {
      return new Response(
        JSON.stringify({
          id: 9501,
          name: repoMatch[1],
          owner: { login: BRAND.orgName },
          private: false,
          fork: false,
          archived: false,
          default_branch: 'main',
        }),
        { status: 200 }
      );
    }
    const refMatch = /^\/repos\/YantaiApp\/([^/]+)\/git\/(?:ref\/heads\/main|matching-refs\/)$/.exec(url.pathname);
    if (refMatch && method === 'GET') {
      if (refMatch[1] === 'repo-no-content') return new Response(null, { status: 204 });
      if (refMatch[1] === 'repo-malformed-refs') return new Response('null', { status: 200 });
      if (refMatch[1] === 'repo-empty-409') {
        return new Response(JSON.stringify({ message: 'Git Repository is empty.', status: '409' }), { status: 409 });
      }
      if (refMatch[1] === 'repo-conflict-409') {
        return new Response(JSON.stringify({ message: 'Conflict', status: '409' }), { status: 409 });
      }
      if (refMatch[1] === 'repo-extra-409') {
        return new Response(JSON.stringify({ message: 'Git Repository is empty; locked', status: '409' }), { status: 409 });
      }
      if (refMatch[1] === 'repo-multi-dot-409') {
        return new Response(JSON.stringify({ message: 'Git Repository is empty...', status: '409' }), { status: 409 });
      }
      if (refMatch[1] === 'repo-empty-body-409') {
        return new Response('', { status: 409 });
      }
      if (refMatch[1] === 'repo-html-409') {
        return new Response('<html>502</html>', { status: 409 });
      }
      if (refMatch[1] === 'repo-cross-409') {
        return new Response(JSON.stringify({ message: 'Reference does not exist', status: '409' }), { status: 409 });
      }
    }
    const deleteMatch = /^\/repos\/YantaiApp\/([^/]+)\/git\/refs\/heads\/(.+)$/.exec(url.pathname);
    if (deleteMatch && method === 'DELETE') {
      if (deleteMatch[2] === 'missing-422') {
        return new Response(JSON.stringify({ message: 'Reference does not exist', status: '422' }), { status: 422 });
      }
      if (deleteMatch[2] === 'invalid-422') {
        return new Response(JSON.stringify({ message: 'Validation Failed', status: '422' }), { status: 422 });
      }
      if (deleteMatch[2] === 'extra-422') {
        return new Response(JSON.stringify({ message: 'Reference does not exist: extra', status: '422' }), { status: 422 });
      }
      if (deleteMatch[2] === 'multi-dot-422') {
        return new Response(JSON.stringify({ message: 'Reference does not exist..', status: '422' }), { status: 422 });
      }
      if (deleteMatch[2] === 'empty-body-422') {
        return new Response('', { status: 422 });
      }
      if (deleteMatch[2] === 'html-422') {
        return new Response('<html>502</html>', { status: 422 });
      }
      if (deleteMatch[2] === 'cross-422') {
        return new Response(JSON.stringify({ message: 'Git Repository is empty.', status: '422' }), { status: 422 });
      }
    }
    return new Response(JSON.stringify({ message: 'not found' }), { status: 404 });
  };

  const gw = createGitHubGateway(creds, { fetchImpl: fakeFetch });

  // 1. getRepo / isEmptyRepo 对精确文案的 HTTP 409 识别为空仓，对其他 409 必须抛错。
  assert.equal((await gw.getRepo('repo-empty-409')).objectFormat, 'empty');
  assert.equal(await gw.isEmptyRepo('repo-empty-409'), true);
  await assert.rejects(() => gw.getRepo('repo-conflict-409'), /HTTP 409/);
  await assert.rejects(() => gw.isEmptyRepo('repo-conflict-409'), /HTTP 409/);
  await assert.rejects(() => gw.getRepo('repo-extra-409'), /HTTP 409/);
  await assert.rejects(() => gw.isEmptyRepo('repo-extra-409'), /HTTP 409/);
  await assert.rejects(() => gw.getRepo('repo-multi-dot-409'), /HTTP 409/);
  await assert.rejects(() => gw.isEmptyRepo('repo-multi-dot-409'), /HTTP 409/);
  await assert.rejects(() => gw.getRepo('repo-empty-body-409'), /HTTP 409/);
  await assert.rejects(() => gw.isEmptyRepo('repo-html-409'), /HTTP 409/);
  await assert.rejects(() => gw.getRepo('repo-cross-409'), /HTTP 409/);
  await assert.rejects(() => gw.isEmptyRepo('repo-cross-409'), /HTTP 409/);
  await assert.rejects(() => gw.isEmptyRepo('repo-missing-refs'), /HTTP 404/);
  await assert.rejects(() => gw.isEmptyRepo('repo-no-content'), /未返回可核验的 Git 引用列表/);
  await assert.rejects(() => gw.isEmptyRepo('repo-malformed-refs'), /未返回可核验的 Git 引用列表/);

  // 2. deleteBranch 对精确文案的 HTTP 422 视为幂等成功，对其他 422 必须抛错。
  await gw.deleteBranch('repo-empty-409', 'missing-422');
  await assert.rejects(() => gw.deleteBranch('repo-empty-409', 'invalid-422'), /HTTP 422/);
  await assert.rejects(() => gw.deleteBranch('repo-empty-409', 'extra-422'), /HTTP 422/);
  await assert.rejects(() => gw.deleteBranch('repo-empty-409', 'multi-dot-422'), /HTTP 422/);
  await assert.rejects(() => gw.deleteBranch('repo-empty-409', 'empty-body-422'), /HTTP 422/);
  await assert.rejects(() => gw.deleteBranch('repo-empty-409', 'html-422'), /HTTP 422/);
  await assert.rejects(() => gw.deleteBranch('repo-empty-409', 'cross-422'), /HTTP 422/);

  // 3. runEmptyRepoOnboarding：首次写入前校验所有 Git 引用，并由 GitHub 原生自动删分支。
  const { db } = createSqliteD1();
  await setAutomationControl(db, {
    controlKey: 'onboarding_enabled',
    enabled: true,
    changedAt: '2026-12-25T18:00:00Z',
    changedBy: 'janssenkm',
    reason: '测试空仓优化与删分支容错',
  });
  const fake = makeFakeGitHub();
  fake.ensureRepo('yantai-onboard-opt', { objectFormat: 'empty' });
  fake.emptyRepos.add('yantai-onboard-opt');
  let isEmptyCalls = 0;
  let deleteCalls = 0;
  const wrappedGh: GitHubGateway = {
    ...fake.gh,
    isEmptyRepo: async (repo) => {
      isEmptyCalls += 1;
      return fake.gh.isEmptyRepo(repo);
    },
    deleteBranch: async () => {
      deleteCalls += 1;
      throw new Error('模拟删分支瞬时失败');
    },
  };
  const ctx = { db, gh: wrappedGh, adminAppId: ADMIN_APP_ID, reviewerAppId: REVIEWER_APP_ID };
  assert.equal((await runEmptyRepoOnboarding(ctx, 'yantai-onboard-opt', 'holder-opt')).action, 'finalizing');
  const onboarded = await runEmptyRepoOnboarding(ctx, 'yantai-onboard-opt', 'holder-opt');
  assert.equal(onboarded.action, 'onboarded');
  assert.equal(isEmptyCalls, 1);
  assert.equal(deleteCalls, 0);

  const rulesetNames = (fake.rulesets.get('yantai-onboard-opt') ?? []).map(
    (r) => String((r as Record<string, unknown>).name ?? '')
  );
  assert.ok(rulesetNames.includes(BRAND.rulesetBaseline));
  assert.ok(rulesetNames.includes(BRAND.rulesetGovChecks));

  const m0Issue = (fake.issues.get('yantai-onboard-opt') ?? []).find((i) => i.number === onboarded.issueNumber);
  assert.equal(m0Issue?.state, 'closed');
  const m0Milestone = (fake.milestones.get('yantai-onboard-opt') ?? []).find((m) => m.number === onboarded.milestoneNumber);
  assert.equal(m0Milestone?.state, 'closed');
});

test('治理特殊仓 gov 与 .github 强制校验 Yantai governance required checks（缺失/漂移阻断，合规放行）', async () => {
  for (const repoName of [BRAND.govRepo, BRAND.orgDefaultsRepo] as const) {
    const isDefaultsRepo = repoName === BRAND.orgDefaultsRepo;
    const { db } = createSqliteD1();
    const fake = makeFakeGitHub();
    fake.ensureRepo(BRAND.govRepo);
    if (isDefaultsRepo) {
      fake.ensureRepo(repoName);
    }
    const govMs = await fake.gh.createMilestone(BRAND.govRepo, 'M4 激活双治理仓必需检查', '测试里程碑');
    const issue = await fake.gh.createIssue(BRAND.govRepo, {
      title: `激活 ${repoName} 治理必需检查`,
      body: `验收治理特殊仓 ${repoName} 的必需检查 ruleset 强门禁。\n\n- [ ] AC-1 完成必需检查激活。\n`,
      milestoneNumber: govMs.number,
      type: 'Task',
      labels: ['governance'],
    });
    const refLine = isDefaultsRepo ? `Closes ${BRAND.orgName}/${BRAND.govRepo}#${issue.number}` : `Closes #${issue.number}`;
    const headSha = isDefaultsRepo ? 'd'.repeat(64) : 'b'.repeat(64);
    const autoDigest = sha256Hex(`gov-checks-${repoName}`);
    fake.prs.set(repoName, [
      {
        number: 35,
        state: 'open',
        draft: false,
        title: 'feat(governance): 激活双治理仓必需检查',
        body: `说明。\n\n${refLine}\n`,
        baseRef: 'main',
        baseSha: BASE_SHA,
        headRef: 'feat/21-activate-gov-checks',
        headSha,
        authorLogin: 'janssenkm',
        labels: [],
      },
    ]);
    fake.prFiles.set(`${repoName}#35`, [{ filename: 'README.md', status: 'modified' }]);
    fake.prCommits.set(`${repoName}#35`, [
      { sha: headSha, message: 'feat(governance): 激活双治理仓必需检查', verified: true, authorLogin: 'janssenkm' },
    ]);

    const baseline = { ...desiredBaselineRuleset(), source_type: 'Repository', source: `${BRAND.orgName}/${repoName}` };
    const validGovChecks = {
      ...desiredGovChecksRuleset(ADMIN_APP_ID, REVIEWER_APP_ID),
      source_type: 'Repository',
      source: `${BRAND.orgName}/${repoName}`,
    };
    const driftedGovChecks = {
      ...desiredGovChecksRuleset(ADMIN_APP_ID, REVIEWER_APP_ID + 999),
      source_type: 'Repository',
      source: `${BRAND.orgName}/${repoName}`,
    };

    // 1. 缺失 Yantai governance required checks → 精确报错 gov-checks-ruleset-missing 并阻断。
    fake.rulesets.set(repoName, [baseline]);
    const missingRes = await processPullRequest(
      { db, gh: fake.gh, adminAppId: ADMIN_APP_ID, reviewerAppId: REVIEWER_APP_ID },
      repoName,
      35
    );
    assert.equal(missingRes.action, 'blocked');
    const missingCheck = (fake.checkRuns.get(`${repoName}@${headSha}`) ?? []).find((c) => c.name === BRAND.checkGovernance);
    assert.ok(missingCheck);
    assert.equal(missingCheck.conclusion, 'failure');
    assert.match(missingCheck.outputSummary ?? '', /\[gov-checks-ruleset-missing\]/);

    // 2. Yantai governance required checks 漂移 → 精确报错 ruleset-non-compliant 与 gov-checks-ruleset-drift 并阻断。
    fake.rulesets.set(repoName, [baseline, driftedGovChecks]);
    const driftRes = await processPullRequest(
      { db, gh: fake.gh, adminAppId: ADMIN_APP_ID, reviewerAppId: REVIEWER_APP_ID },
      repoName,
      35
    );
    assert.equal(driftRes.action, 'blocked');
    const driftCheck = (fake.checkRuns.get(`${repoName}@${headSha}`) ?? [])
      .filter((c) => c.name === BRAND.checkGovernance)
      .at(-1);
    assert.ok(driftCheck);
    assert.equal(driftCheck.conclusion, 'failure');
    assert.match(driftCheck.outputSummary ?? '', /\[ruleset-non-compliant\]/);
    assert.match(driftCheck.outputSummary ?? '', /gov-checks-ruleset-drift/);

    // 3. 规则集合规且 yantai/auto-review 已通过 → 推进至 awaiting-human（action_required）。
    fake.rulesets.set(repoName, [baseline, validGovChecks]);
    fake.checkRuns.set(`${repoName}@${headSha}`, [
      {
        name: BRAND.checkAutoReview,
        status: 'completed',
        conclusion: 'success',
        appId: REVIEWER_APP_ID,
        completedAt: '2026-12-25T18:00:00Z',
        outputSummary: formatAutoReviewDigestMarker(autoDigest),
        outputText: null,
      },
    ]);
    const compliantRes = await processPullRequest(
      { db, gh: fake.gh, adminAppId: ADMIN_APP_ID, reviewerAppId: REVIEWER_APP_ID },
      repoName,
      35
    );
    assert.equal(compliantRes.action, 'awaiting-human');
    const compliantCheck = (fake.checkRuns.get(`${repoName}@${headSha}`) ?? [])
      .filter((c) => c.name === BRAND.checkGovernance)
      .at(-1);
    assert.ok(compliantCheck);
    assert.equal(compliantCheck.conclusion, 'action_required');
  }
});

test('/yantai sync 漂移恢复、conflict fail-closed 与 50 次 subrequest 预算守卫', async () => {
  const { db } = createSqliteD1();
  const fake = makeFakeGitHub();
  fake.ensureRepo(BRAND.govRepo);

  const baseline = {
    ...desiredBaselineRuleset(),
    id: 1,
    source_type: 'Repository',
    source: `${BRAND.orgName}/yantai-syncok`,
  };
  const govChecks = {
    ...desiredGovChecksRuleset(ADMIN_APP_ID, REVIEWER_APP_ID),
    id: 2,
    source_type: 'Repository',
    source: `${BRAND.orgName}/yantai-syncok`,
  };

  // 1. 仅删除 Yantai governance required checks（hasGovChecks: false）：
  //    runDriftAuditCron 应幂等创建含 gov-checks-ruleset-missing 的告警 Issue；
  //    /yantai sync（文件已最新）应选择性补回该 Ruleset、对齐设置与扩展/派生标签，复检合规且 hasGovChecks=true。
  fake.ensureRepo('yantai-syncok');
  fake.rulesets.set('yantai-syncok', [baseline]);
  const hookFiles = loadHookFiles();
  const extLabelsContent = JSON.stringify({ labels: [{ name: 'area:sync', description: '同步域' }] }, null, 2) + '\n';
  const extTypesContent = JSON.stringify({ subtypes: [{ name: 'drift', extends: 'Bug', description: '配置漂移' }] }, null, 2) + '\n';
  fake.files.set(
    'yantai-syncok',
    new Map([
      ...Object.entries(managedFiles('yantai-syncok', hookFiles)),
      ...Object.entries(partialManagedFiles()),
      ...Object.entries(seedFiles('yantai-syncok')),
      ['.github/gov-ext/labels.json', extLabelsContent],
      ['.github/gov-ext/issue-types.json', extTypesContent],
    ])
  );
  const ctx = { db, gh: fake.gh, adminAppId: ADMIN_APP_ID, reviewerAppId: REVIEWER_APP_ID, hookFiles };

  const drift1 = await runDriftAuditCron(ctx);
  const drift2 = await runDriftAuditCron(ctx);
  assert.ok(drift1.includes('created:yantai-syncok'));
  assert.ok(drift2.some((x) => x.startsWith('existing:yantai-syncok#')));
  const driftIssue = (fake.issues.get(BRAND.govRepo) ?? []).find(
    (i) => i.title === '[配置漂移] YantaiApp/yantai-syncok'
  );
  assert.ok(driftIssue);
  assert.match(driftIssue.body, /`missing`/);
  assert.match(driftIssue.body, /gov-checks-ruleset-missing/);

  fake.actions.splice(0);
  const syncOk = await runConsumerPatchSync(ctx, 'yantai-syncok', 'sync-ok-1');
  assert.equal(syncOk.action, 'up-to-date');
  assert.equal(syncOk.configReconciled, true);
  assert.equal(syncOk.rulesetsRepaired, true);
  assert.ok(fake.actions.includes('align:yantai-syncok'));
  assert.ok(fake.actions.includes('labels:yantai-syncok:area:sync,subtype:drift'));
  assert.deepEqual(
    fake.actions.filter((a) => a.startsWith('ruleset:')),
    [`ruleset:yantai-syncok:${BRAND.rulesetGovChecks}`]
  );
  const afterEval = evaluateRulesets(fake.rulesets.get('yantai-syncok') ?? [], 'yantai-syncok', {
    adminAppId: ADMIN_APP_ID,
    reviewerAppId: REVIEWER_APP_ID,
  });
  assert.equal(afterEval.status, 'compliant');
  assert.equal(afterEval.hasGovChecks, true);

  // 2. rulesets 为 conflict（存在未受管 main ruleset）或扩展区 JSON 畸形时：零写入返回 conflict。
  fake.ensureRepo('yantai-conflict');
  fake.rulesets.set('yantai-conflict', [
    baseline,
    govChecks,
    {
      name: 'Unmanaged Main Rule',
      target: 'branch',
      enforcement: 'active',
      conditions: { ref_name: { include: ['refs/heads/main'], exclude: [] } },
      rules: [],
    },
  ]);
  fake.files.set(
    'yantai-conflict',
    new Map([
      ...Object.entries(managedFiles('yantai-conflict', hookFiles)),
      ...Object.entries(partialManagedFiles()),
      ...Object.entries(seedFiles('yantai-conflict')),
    ])
  );
  fake.actions.splice(0);
  const rsConflict = await runConsumerPatchSync(ctx, 'yantai-conflict', 'sync-conflict-rs');
  assert.equal(rsConflict.action, 'conflict');
  assert.ok(rsConflict.conflicts?.some((c) => c.includes('unmanaged-main-ruleset')));
  assert.equal(fake.actions.length, 0);

  fake.ensureRepo('yantai-badext');
  fake.rulesets.set('yantai-badext', [baseline]);
  fake.files.set(
    'yantai-badext',
    new Map([
      ...Object.entries(managedFiles('yantai-badext', hookFiles)),
      ...Object.entries(partialManagedFiles()),
      ...Object.entries(seedFiles('yantai-badext')),
      ['.github/gov-ext/labels.json', '{not valid json'],
    ])
  );
  fake.actions.splice(0);
  const extConflict = await runConsumerPatchSync(ctx, 'yantai-badext', 'sync-conflict-ext');
  assert.equal(extConflict.action, 'conflict');
  assert.ok(extConflict.conflicts?.some((c) => c.includes('.github/gov-ext/labels.json')));
  assert.equal(fake.actions.length, 0);

  // 3. 治理特殊仓 gov 与 .github：仅恢复配置/标签/Rulesets，零受管文件读取且不建 PR。
  for (const specialRepo of [BRAND.govRepo, BRAND.orgDefaultsRepo]) {
    if (!fake.repos.has(specialRepo)) {
      fake.ensureRepo(specialRepo);
    }
    fake.rulesets.set(specialRepo, [
      { ...desiredBaselineRuleset(), source_type: 'Repository', source: `${BRAND.orgName}/${specialRepo}` },
    ]);
    fake.actions.splice(0);
    fake.fileReadCount.delete(specialRepo);
    const specialSync = await runConsumerPatchSync(ctx, specialRepo, `sync-${specialRepo}-1`);
    assert.equal(specialSync.action, 'up-to-date');
    assert.equal(specialSync.configReconciled, true);
    assert.equal(specialSync.configStatus, 'reconciled');
    assert.equal(specialSync.rulesetsRepaired, true);
    assert.equal(fake.fileReadCount.get(specialRepo) ?? 0, 0);
    assert.ok(fake.actions.includes(`align:${specialRepo}`));
    assert.ok(fake.actions.includes(`labels:${specialRepo}:`));
    assert.ok(fake.actions.includes(`ruleset:${specialRepo}:${BRAND.rulesetGovChecks}`));
    assert.equal(fake.prs.get(specialRepo)?.length ?? 0, 0);
  }

  // 3.1 标签冲突准确性与 handleQueueEvent 回执可见性（manual-required 与 deferred）。
  fake.labelReconcileResults.set('yantai-syncok', {
    created: [],
    updated: [],
    conflicts: ['governance'],
    pending: [],
  });
  fake.labelReconcileResults.set(BRAND.govRepo, {
    created: [],
    updated: [],
    conflicts: ['governance'],
    pending: [],
  });
  const conflictSyncConsumer = await runConsumerPatchSync(ctx, 'yantai-syncok', 'sync-lbl-conflict-1');
  assert.equal(conflictSyncConsumer.configReconciled, false);
  assert.equal(conflictSyncConsumer.configStatus, 'manual-required');
  assert.deepEqual(conflictSyncConsumer.labelConflicts, ['governance']);
  const conflictSyncGov = await runConsumerPatchSync(ctx, BRAND.govRepo, 'sync-lbl-conflict-gov');
  assert.equal(conflictSyncGov.configReconciled, false);
  assert.equal(conflictSyncGov.configStatus, 'manual-required');
  assert.deepEqual(conflictSyncGov.labelConflicts, ['governance']);
  const conflictReceipt = await handleQueueEvent(ctx, {
    deliveryId: 'd-sync-conflict',
    event: 'issue_comment',
    action: 'created',
    repository: BRAND.govRepo,
    repositoryId: fake.repos.get(BRAND.govRepo)?.id ?? 1,
    commentAuthor: 'janssenkm',
    commentBody: '/yantai sync',
    isPullRequestComment: false,
    receivedAt: '2026-12-26T02:00:00Z',
  });
  assert.equal(conflictReceipt, 'sync:up-to-date:manual-required');
  fake.labelReconcileResults.delete('yantai-syncok');
  fake.labelReconcileResults.delete(BRAND.govRepo);

  fake.ensureRepo('yantai-defer');
  fake.rulesets.set('yantai-defer', [baseline, govChecks]);
  fake.files.set(
    'yantai-defer',
    new Map([
      ...Object.entries(managedFiles('yantai-defer', hookFiles)),
      ...Object.entries(partialManagedFiles()),
    ])
  );
  const deferredReceipt = await handleQueueEvent(ctx, {
    deliveryId: 'd-sync-defer',
    event: 'issue_comment',
    action: 'created',
    repository: 'yantai-defer',
    repositoryId: fake.repos.get('yantai-defer')?.id ?? 2,
    commentAuthor: 'janssenkm',
    commentBody: '/yantai sync',
    isPullRequestComment: false,
    receivedAt: '2026-12-26T02:01:00Z',
  });
  assert.equal(deferredReceipt, 'sync:patch-pr-opened:deferred');

  // 4. ensureRuleset 对非法 hit.id（0 / 负数 / NaN）不得 PUT，应安全回退 POST。
  const pem = await generateEphemeralPkcs8Pem();
  const creds: FourAppCredentials = {
    admin: { appId: ADMIN_APP_ID, installationId: 1, privateKeyPem: pem },
    writer: { appId: 103, installationId: 2, privateKeyPem: pem },
    reviewer: { appId: REVIEWER_APP_ID, installationId: 3, privateKeyPem: pem },
    merger: { appId: 104, installationId: 4, privateKeyPem: pem },
  };
  const rulesetCalls: string[] = [];
  const badIdGw = createGitHubGateway(creds, {
    fetchImpl: async (input, init = {}) => {
      const url = new URL(String(input));
      const method = String(init.method ?? 'GET').toUpperCase();
      rulesetCalls.push(`${method} ${url.pathname}`);
      if (method === 'POST' && /^\/app\/installations\/\d+\/access_tokens$/.test(url.pathname)) {
        return new Response(JSON.stringify({ token: 'tok_bad_id' }), { status: 201 });
      }
      if (method === 'POST' && url.pathname === '/repos/YantaiApp/yantai-badid/rulesets') {
        return new Response(JSON.stringify({ id: 99 }), { status: 201 });
      }
      return new Response(JSON.stringify({ message: `unexpected ${method} ${url.pathname}` }), { status: 500 });
    },
  });
  await badIdGw.ensureRuleset('yantai-badid', desiredBaselineRuleset(), [
    { id: 0, name: BRAND.rulesetBaseline },
  ]);
  assert.ok(rulesetCalls.includes('POST /repos/YantaiApp/yantai-badid/rulesets'));
  assert.equal(rulesetCalls.some((c) => c.startsWith('PUT ')), false);

  // 5. 真实紧预算测试：已有 2 条漂移 Ruleset 摘要 + 最大合法规模（20 扩展标签 + 20 派生子类型 + 13 默认/受管 = 53 个缺失标签）。
  function createDriftedRulesetStore(repoName: string): Map<number, Record<string, unknown>> {
    return new Map<number, Record<string, unknown>>([
      [
        11,
        {
          id: 11,
          ...desiredBaselineRuleset(),
          enforcement: 'evaluate',
          source_type: 'Repository',
          source: `YantaiApp/${repoName}`,
        },
      ],
      [
        12,
        {
          id: 12,
          ...desiredGovChecksRuleset(ADMIN_APP_ID, REVIEWER_APP_ID),
          enforcement: 'evaluate',
          source_type: 'Repository',
          source: `YantaiApp/${repoName}`,
        },
      ],
    ]);
  }

  async function runTightBudgetScenario(
    mode: 'recover-max-labels' | 'patch-pr-with-drifted-rulesets'
  ): Promise<{ fetchCounts: number[]; totalLabelsCreated: number; finalAction: string; finalStatus?: string; firstPendingCount?: number; firstRulesetsRepaired?: boolean }> {
    const repoName = mode === 'recover-max-labels' ? 'yantai-tight-cfg' : 'yantai-tight-pr';
    const baseBundle: Record<string, string> = {
      ...managedFiles(repoName, hookFiles),
      ...partialManagedFiles(),
      ...seedFiles(repoName),
    };
    const extLabels = Array.from({ length: 20 }, (_, i) => ({
      name: `area:mod${i + 1}`,
      description: `扩展模块 ${i + 1}`,
      color: '1d76db',
    }));
    const extSubtypes = Array.from({ length: 20 }, (_, i) => ({
      name: `kind${i + 1}`,
      extends: 'Task',
      description: `派生子类型 ${i + 1}`,
    }));
    baseBundle['.github/gov-ext/labels.json'] = `${JSON.stringify({ labels: extLabels }, null, 2)}\n`;
    baseBundle['.github/gov-ext/issue-types.json'] = `${JSON.stringify({ subtypes: extSubtypes }, null, 2)}\n`;
    if (mode === 'patch-pr-with-drifted-rulesets') {
      delete baseBundle['PROJECT.md'];
    }

    const rulesetStore = createDriftedRulesetStore(repoName);
    const labelStore = new Map<string, LabelDef>();
    let actionsPermsState = { enabled: true, allowed_actions: 'all', sha_pinning_required: false };
    let workflowPermsState = { default_workflow_permissions: 'write', can_approve_pull_request_reviews: true };
    const fetchCounts: number[] = [];
    let currentCount = 0;

    const budgetFetch: typeof fetch = async (input, init = {}) => {
      currentCount += 1;
      const url = new URL(String(input));
      const method = String(init.method ?? 'GET').toUpperCase();
      if (method === 'POST' && /^\/app\/installations\/\d+\/access_tokens$/.test(url.pathname)) {
        return new Response(JSON.stringify({ token: `tok_${currentCount}` }), { status: 201 });
      }
      if (method === 'GET' && url.pathname === `/repos/YantaiApp/${repoName}`) {
        return new Response(
          JSON.stringify({ id: 777, name: repoName, owner: { login: 'YantaiApp' }, default_branch: 'main', private: false, fork: false, archived: false }),
          { status: 200 }
        );
      }
      if (method === 'GET' && url.pathname === `/repos/YantaiApp/${repoName}/git/ref/heads/main`) {
        return new Response(JSON.stringify({ object: { sha: 'a'.repeat(64) } }), { status: 200 });
      }
      if (method === 'GET' && url.pathname.startsWith(`/repos/YantaiApp/${repoName}/contents/`)) {
        const rel = decodeURIComponent(url.pathname.slice(`/repos/YantaiApp/${repoName}/contents/`.length));
        if (Object.hasOwn(baseBundle, rel)) {
          const encoded = Buffer.from(baseBundle[rel], 'utf8').toString('base64');
          return new Response(JSON.stringify({ type: 'file', encoding: 'base64', content: encoded }), { status: 200 });
        }
        return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
      }
      // 模拟 GitHub REST 列表只返回摘要（不含 conditions / rules），触发逐条 GET 详情回读。
      if (method === 'GET' && url.pathname === `/repos/YantaiApp/${repoName}/rulesets`) {
        const summaries = [...rulesetStore.values()].map((r) => ({ id: r.id, name: r.name, enforcement: r.enforcement }));
        return new Response(JSON.stringify(summaries), { status: 200 });
      }
      const rsDetailMatch = /^\/repos\/YantaiApp\/([^/]+)\/rulesets\/(\d+)$/.exec(url.pathname);
      if (rsDetailMatch && rsDetailMatch[1] === repoName && method === 'GET') {
        const item = rulesetStore.get(Number(rsDetailMatch[2]));
        if (!item) return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
        return new Response(JSON.stringify(item), { status: 200 });
      }
      if (rsDetailMatch && rsDetailMatch[1] === repoName && method === 'PUT') {
        const id = Number(rsDetailMatch[2]);
        const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
        const updated = { ...body, id, source_type: 'Repository', source: `YantaiApp/${repoName}` };
        rulesetStore.set(id, updated);
        return new Response(JSON.stringify(updated), { status: 200 });
      }
      if (method === 'PATCH' && url.pathname === `/repos/YantaiApp/${repoName}`) {
        return new Response(JSON.stringify({}), { status: 200 });
      }
      if (method === 'PUT' && (url.pathname.endsWith('/vulnerability-alerts') || url.pathname.endsWith('/automated-security-fixes') || url.pathname.endsWith('/private-vulnerability-reporting'))) {
        return new Response(null, { status: 204 });
      }
      if (method === 'GET' && url.pathname === `/repos/YantaiApp/${repoName}/actions/permissions`) {
        return new Response(JSON.stringify(actionsPermsState), { status: 200 });
      }
      if (method === 'PUT' && url.pathname === `/repos/YantaiApp/${repoName}/actions/permissions`) {
        actionsPermsState = JSON.parse(String(init.body ?? '{}')) as typeof actionsPermsState;
        return new Response(null, { status: 204 });
      }
      if (method === 'GET' && url.pathname === `/repos/YantaiApp/${repoName}/actions/permissions/workflow`) {
        return new Response(JSON.stringify(workflowPermsState), { status: 200 });
      }
      if (method === 'PUT' && url.pathname === `/repos/YantaiApp/${repoName}/actions/permissions/workflow`) {
        workflowPermsState = JSON.parse(String(init.body ?? '{}')) as typeof workflowPermsState;
        return new Response(null, { status: 204 });
      }
      if (method === 'GET' && url.pathname === `/repos/YantaiApp/${repoName}/labels`) {
        return new Response(JSON.stringify([...labelStore.values()]), { status: 200 });
      }
      if (method === 'POST' && url.pathname === `/repos/YantaiApp/${repoName}/labels`) {
        const body = JSON.parse(String(init.body ?? '{}')) as LabelDef;
        labelStore.set(body.name, body);
        return new Response(JSON.stringify(body), { status: 201 });
      }
      if (method === 'PATCH' && url.pathname.startsWith(`/repos/YantaiApp/${repoName}/labels/`)) {
        const body = JSON.parse(String(init.body ?? '{}')) as LabelDef;
        labelStore.set(body.name, body);
        return new Response(JSON.stringify(body), { status: 200 });
      }
      if (method === 'GET' && url.pathname === `/repos/YantaiApp/${repoName}/milestones`) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (method === 'POST' && url.pathname === `/repos/YantaiApp/${repoName}/milestones`) {
        const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
        return new Response(JSON.stringify({ number: 1, title: body.title, description: body.description, state: 'open' }), { status: 201 });
      }
      if (method === 'GET' && url.pathname === `/repos/YantaiApp/${repoName}/issues`) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (method === 'POST' && url.pathname === `/repos/YantaiApp/${repoName}/issues`) {
        const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
        return new Response(JSON.stringify({ number: 2, title: body.title, body: body.body, state: 'open', milestone: { number: 1 } }), { status: 201 });
      }
      if (method === 'GET' && url.pathname === `/repos/YantaiApp/${repoName}/pulls`) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (method === 'GET' && url.pathname === `/repos/YantaiApp/${repoName}/git/commits/${'a'.repeat(64)}`) {
        return new Response(JSON.stringify({ tree: { sha: 't'.repeat(64) } }), { status: 200 });
      }
      if (method === 'POST' && url.pathname === `/repos/YantaiApp/${repoName}/git/trees`) {
        return new Response(JSON.stringify({ sha: 'u'.repeat(64) }), { status: 201 });
      }
      if (method === 'POST' && url.pathname === `/repos/YantaiApp/${repoName}/git/commits`) {
        return new Response(JSON.stringify({ sha: 'c'.repeat(64) }), { status: 201 });
      }
      if (method === 'GET' && url.pathname === `/repos/YantaiApp/${repoName}/git/ref/heads/chore/gov-sync-m0-1`) {
        return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
      }
      if (method === 'POST' && url.pathname === `/repos/YantaiApp/${repoName}/git/refs`) {
        return new Response(JSON.stringify({}), { status: 201 });
      }
      if (method === 'POST' && url.pathname === `/repos/YantaiApp/${repoName}/pulls`) {
        return new Response(JSON.stringify({ number: 3, state: 'open', draft: false, title: 'sync', body: 'Closes #2', base: { ref: 'main', sha: 'a'.repeat(64) }, head: { ref: 'chore/gov-sync-m0-1', sha: 'c'.repeat(64) }, user: { login: 'yantai-writer[bot]' }, labels: [] }), { status: 201 });
      }
      return new Response(JSON.stringify({ message: `unexpected ${method} ${url.pathname}` }), { status: 500 });
    };

    if (mode === 'patch-pr-with-drifted-rulesets') {
      currentCount = 0;
      const gw = createGitHubGateway(creds, { fetchImpl: budgetFetch });
      const res = await runConsumerPatchSync(
        { db, gh: gw, adminAppId: ADMIN_APP_ID, reviewerAppId: REVIEWER_APP_ID, hookFiles },
        repoName,
        'tight-pr'
      );
      fetchCounts.push(currentCount);
      return {
        fetchCounts,
        totalLabelsCreated: labelStore.size,
        finalAction: res.action,
        finalStatus: res.configStatus,
        firstRulesetsRepaired: res.rulesetsRepaired,
      };
    }

    let firstPendingCount = 0;
    let firstRulesetsRepaired = false;
    let finalAction = '';
    let finalStatus: string | undefined;
    for (let round = 1; round <= 10; round += 1) {
      currentCount = 0;
      const gw = createGitHubGateway(creds, { fetchImpl: budgetFetch });
      const res = await runConsumerPatchSync(
        { db, gh: gw, adminAppId: ADMIN_APP_ID, reviewerAppId: REVIEWER_APP_ID, hookFiles },
        repoName,
        `tight-cfg-${round}`
      );
      fetchCounts.push(currentCount);
      finalAction = res.action;
      finalStatus = res.configStatus;
      if (round === 1) {
        firstPendingCount = res.pendingLabels?.length ?? 0;
        firstRulesetsRepaired = Boolean(res.rulesetsRepaired);
        assert.equal(res.configReconciled, false);
        assert.equal(res.configStatus, 'partial');
      }
      if (res.configStatus === 'reconciled') {
        assert.equal(res.configReconciled, true);
        assert.equal(res.pendingLabels, undefined);
        break;
      }
    }
    return {
      fetchCounts,
      totalLabelsCreated: labelStore.size,
      finalAction,
      finalStatus,
      firstPendingCount,
      firstRulesetsRepaired,
    };
  }

  const maxLabelBudget = await runTightBudgetScenario('recover-max-labels');
  assert.equal(maxLabelBudget.finalAction, 'up-to-date');
  assert.equal(maxLabelBudget.finalStatus, 'reconciled');
  assert.equal(maxLabelBudget.firstRulesetsRepaired, true);
  assert.equal(maxLabelBudget.firstPendingCount, 47);
  assert.equal(maxLabelBudget.totalLabelsCreated, 53);
  for (const [idx, count] of maxLabelBudget.fetchCounts.entries()) {
    assert.ok(count <= 46, `第 ${idx + 1} 轮最大规模漂移恢复（含双 Actions 漂移写入）子请求应 <= 46，实际为 ${count}`);
  }
  console.log(`[budget] recover-max-labels (${maxLabelBudget.fetchCounts.length} rounds): ${maxLabelBudget.fetchCounts.join(', ')}`);

  const driftedPatchBudget = await runTightBudgetScenario('patch-pr-with-drifted-rulesets');
  assert.equal(driftedPatchBudget.finalAction, 'patch-pr-opened');
  assert.equal(driftedPatchBudget.finalStatus, 'deferred');
  assert.equal(driftedPatchBudget.firstRulesetsRepaired, true);
  assert.ok(
    driftedPatchBudget.fetchCounts[0] <= 45,
    `开 M0.1 PR + 双漂移 Ruleset 详情与修复子请求应 <= 45，实际为 ${driftedPatchBudget.fetchCounts[0]}`
  );
  console.log(`[budget] patch-pr-with-drifted-rulesets: ${driftedPatchBudget.fetchCounts[0]}`);
});

test('DRIFT_AUDIT_CRON 可选变量覆盖默认 6 小时漂移巡检 Cron 且不影响 PR 补扫 Cron', async () => {
  const { db, raw } = createSqliteD1();
  await setAutomationControl(db, {
    controlKey: 'cron_enabled',
    enabled: true,
    changedAt: '2026-12-26T00:00:00Z',
    changedBy: 'janssenkm',
    reason: '验证 DRIFT_AUDIT_CRON',
  });
  await recordDelivery(db, {
    deliveryId: 'old-custom-cron-done',
    event: 'pull_request',
    action: 'opened',
    repository: 'yantai-core',
    receivedAt: '2026-10-01T00:00:00Z',
  });
  raw.prepare(`UPDATE deliveries SET status='done', processed_at='2026-10-01T00:01:00Z' WHERE delivery_id='old-custom-cron-done'`).run();

  const fake = makeFakeGitHub();
  fake.ensureRepo(BRAND.govRepo);
  fake.ensureRepo('yantai-cron-drift');
  fake.rulesets.set('yantai-cron-drift', [
    { ...desiredBaselineRuleset(), source_type: 'Repository', source: `${BRAND.orgName}/yantai-cron-drift` },
  ]);

  const logs: string[] = [];
  const worker = createGovernanceWorker({
    ghFactory: () => fake.gh,
    fetchImpl: makeNoopFetch(),
    now: () => '2026-12-26T02:05:00Z',
    logger: (_level, msg) => logs.push(msg),
  });
  const env = { ...makeEnv(db, []), DRIFT_AUDIT_CRON: '*/5 * * * *' };

  // */15 * * * * 仍执行 PR 补扫，不触发漂移巡检或清理过期投递。
  await worker.scheduled({ cron: '*/15 * * * *', scheduledTime: Date.parse('2026-12-26T02:05:00Z') }, env);
  assert.ok(logs.some((m) => m.includes('PR 定时巡检完成')));
  assert.equal((fake.issues.get(BRAND.govRepo) ?? []).length, 0);

  // */5 * * * * 命中 DRIFT_AUDIT_CRON，执行漂移巡检与 30 天投递清理。
  await worker.scheduled({ cron: '*/5 * * * *', scheduledTime: Date.parse('2026-12-26T02:05:00Z') }, env);
  assert.ok(logs.some((m) => m.includes('配置漂移巡检完成') && m.includes('清理过期投递 1 条')));
  assert.equal(
    (fake.issues.get(BRAND.govRepo) ?? []).filter((i) => i.title === '[配置漂移] YantaiApp/yantai-cron-drift').length,
    1
  );
  const remaining = raw.prepare(`SELECT delivery_id FROM deliveries WHERE delivery_id='old-custom-cron-done'`).all();
  assert.equal(remaining.length, 0);
});

test('alignRepoSettings 安全与 Actions 先读后写对齐（避免组织锁定 409）及漂移巡检告警幂等', async () => {
  const pem = await generateEphemeralPkcs8Pem();
  const creds: FourAppCredentials = {
    admin: { appId: ADMIN_APP_ID, installationId: 1, privateKeyPem: pem },
    writer: { appId: 103, installationId: 2, privateKeyPem: pem },
    reviewer: { appId: REVIEWER_APP_ID, installationId: 3, privateKeyPem: pem },
    merger: { appId: 104, installationId: 4, privateKeyPem: pem },
  };

  // 1. 两个 Actions 端点均已对齐时，不得发任何 PUT；PATCH /repos 不含未文档化的 dependabot_security_updates。
  const alignedCalls: Array<{ method: string; path: string; body: unknown }> = [];
  const alignedGw = createGitHubGateway(creds, {
    fetchImpl: async (input, init = {}) => {
      const url = new URL(String(input));
      const method = String(init.method ?? 'GET').toUpperCase();
      const body = typeof init.body === 'string' && init.body ? JSON.parse(init.body) : null;
      alignedCalls.push({ method, path: url.pathname, body });
      if (method === 'POST' && /^\/app\/installations\/\d+\/access_tokens$/.test(url.pathname)) {
        return new Response(JSON.stringify({ token: 'tok_align' }), { status: 201 });
      }
      if (method === 'GET' && url.pathname === '/repos/YantaiApp/yantai-sec/actions/permissions') {
        return new Response(
          JSON.stringify({ enabled: true, allowed_actions: 'selected', sha_pinning_required: true }),
          { status: 200 }
        );
      }
      if (method === 'GET' && url.pathname === '/repos/YantaiApp/yantai-sec/actions/permissions/workflow') {
        return new Response(
          JSON.stringify({ default_workflow_permissions: 'read', can_approve_pull_request_reviews: false }),
          { status: 200 }
        );
      }
      if (method === 'PATCH' && url.pathname === '/repos/YantaiApp/yantai-sec') {
        return new Response(JSON.stringify({}), { status: 200 });
      }
      if (method === 'PUT') return new Response(null, { status: 204 });
      return new Response(JSON.stringify({ message: `unexpected ${method} ${url.pathname}` }), { status: 500 });
    },
  });
  await alignedGw.alignRepoSettings('yantai-sec');
  const patchRepo = alignedCalls.find((c) => c.method === 'PATCH' && c.path === '/repos/YantaiApp/yantai-sec');
  assert.deepEqual((patchRepo?.body as Record<string, unknown>)?.security_and_analysis, {
    secret_scanning: { status: 'enabled' },
    secret_scanning_push_protection: { status: 'enabled' },
  });
  assert.ok(alignedCalls.some((c) => c.method === 'PUT' && c.path === '/repos/YantaiApp/yantai-sec/private-vulnerability-reporting'));
  assert.equal(alignedCalls.some((c) => c.method === 'PUT' && c.path === '/repos/YantaiApp/yantai-sec/actions/permissions'), false);
  assert.equal(alignedCalls.some((c) => c.method === 'PUT' && c.path === '/repos/YantaiApp/yantai-sec/actions/permissions/workflow'), false);

  // 2. 仓库禁用 Actions（enabled: false）时跳过两个 PUT 与 workflow 查询。
  const disabledCalls: Array<{ method: string; path: string }> = [];
  const disabledGw = createGitHubGateway(creds, {
    fetchImpl: async (input, init = {}) => {
      const url = new URL(String(input));
      const method = String(init.method ?? 'GET').toUpperCase();
      disabledCalls.push({ method, path: url.pathname });
      if (method === 'POST' && /^\/app\/installations\/\d+\/access_tokens$/.test(url.pathname)) {
        return new Response(JSON.stringify({ token: 'tok_dis' }), { status: 201 });
      }
      if (method === 'GET' && url.pathname === '/repos/YantaiApp/yantai-sec/actions/permissions') {
        return new Response(JSON.stringify({ enabled: false }), { status: 200 });
      }
      if (method === 'PATCH' && url.pathname === '/repos/YantaiApp/yantai-sec') {
        return new Response(JSON.stringify({}), { status: 200 });
      }
      if (method === 'PUT') return new Response(null, { status: 204 });
      return new Response(JSON.stringify({ message: `unexpected ${method} ${url.pathname}` }), { status: 500 });
    },
  });
  await disabledGw.alignRepoSettings('yantai-sec');
  assert.equal(disabledCalls.some((c) => c.path.endsWith('/actions/permissions/workflow')), false);
  assert.equal(disabledCalls.some((c) => c.method === 'PUT' && c.path.endsWith('/actions/permissions')), false);

  // 3. 两个 Actions 端点存在漂移时，先读后写执行 PUT 对齐；若 PUT 遭遇 409，回读仍未对齐则明确抛错。
  const driftCalls: Array<{ method: string; path: string; body: unknown }> = [];
  const driftGw = createGitHubGateway(creds, {
    fetchImpl: async (input, init = {}) => {
      const url = new URL(String(input));
      const method = String(init.method ?? 'GET').toUpperCase();
      const body = typeof init.body === 'string' && init.body ? JSON.parse(init.body) : null;
      driftCalls.push({ method, path: url.pathname, body });
      if (method === 'POST' && /^\/app\/installations\/\d+\/access_tokens$/.test(url.pathname)) {
        return new Response(JSON.stringify({ token: 'tok_drift' }), { status: 201 });
      }
      if (method === 'GET' && url.pathname === '/repos/YantaiApp/yantai-sec/actions/permissions') {
        return new Response(
          JSON.stringify({ enabled: true, allowed_actions: 'all', sha_pinning_required: false }),
          { status: 200 }
        );
      }
      if (method === 'GET' && url.pathname === '/repos/YantaiApp/yantai-sec/actions/permissions/workflow') {
        return new Response(
          JSON.stringify({ default_workflow_permissions: 'write', can_approve_pull_request_reviews: true }),
          { status: 200 }
        );
      }
      if (method === 'PATCH' && url.pathname === '/repos/YantaiApp/yantai-sec') {
        return new Response(JSON.stringify({}), { status: 200 });
      }
      if (method === 'PUT') return new Response(null, { status: 204 });
      return new Response(JSON.stringify({ message: `unexpected ${method} ${url.pathname}` }), { status: 500 });
    },
  });
  await driftGw.alignRepoSettings('yantai-sec');
  const permsPut = driftCalls.find((c) => c.method === 'PUT' && c.path === '/repos/YantaiApp/yantai-sec/actions/permissions');
  assert.deepEqual(permsPut?.body, { enabled: true, allowed_actions: 'selected', sha_pinning_required: true });
  const wfPut = driftCalls.find((c) => c.method === 'PUT' && c.path === '/repos/YantaiApp/yantai-sec/actions/permissions/workflow');
  assert.deepEqual(wfPut?.body, { default_workflow_permissions: 'read', can_approve_pull_request_reviews: false });

  let conflictReads = 0;
  const conflictResolvedGw = createGitHubGateway(creds, {
    fetchImpl: async (input, init = {}) => {
      const url = new URL(String(input));
      const method = String(init.method ?? 'GET').toUpperCase();
      if (method === 'POST' && /^\/app\/installations\/\d+\/access_tokens$/.test(url.pathname)) {
        return new Response(JSON.stringify({ token: 'tok_409_ok' }), { status: 201 });
      }
      if (method === 'GET' && url.pathname === '/repos/YantaiApp/yantai-sec/actions/permissions') {
        conflictReads += 1;
        return new Response(
          JSON.stringify(
            conflictReads === 1
              ? { enabled: true, allowed_actions: 'all', sha_pinning_required: false }
              : { enabled: true, allowed_actions: 'selected', sha_pinning_required: true }
          ),
          { status: 200 }
        );
      }
      if (method === 'PUT' && url.pathname === '/repos/YantaiApp/yantai-sec/actions/permissions') {
        return new Response(JSON.stringify({ message: 'Conflict' }), { status: 409 });
      }
      if (method === 'GET' && url.pathname === '/repos/YantaiApp/yantai-sec/actions/permissions/workflow') {
        return new Response(
          JSON.stringify({ default_workflow_permissions: 'read', can_approve_pull_request_reviews: false }),
          { status: 200 }
        );
      }
      if (method === 'PATCH' && url.pathname === '/repos/YantaiApp/yantai-sec') {
        return new Response(JSON.stringify({}), { status: 200 });
      }
      if (method === 'PUT') return new Response(null, { status: 204 });
      return new Response(JSON.stringify({ message: `unexpected ${method} ${url.pathname}` }), { status: 500 });
    },
  });
  await conflictResolvedGw.alignRepoSettings('yantai-sec');

  const conflictBlockedGw = createGitHubGateway(creds, {
    fetchImpl: async (input, init = {}) => {
      const url = new URL(String(input));
      const method = String(init.method ?? 'GET').toUpperCase();
      if (method === 'POST' && /^\/app\/installations\/\d+\/access_tokens$/.test(url.pathname)) {
        return new Response(JSON.stringify({ token: 'tok_409_bad' }), { status: 201 });
      }
      if (method === 'GET' && url.pathname === '/repos/YantaiApp/yantai-sec/actions/permissions') {
        return new Response(
          JSON.stringify({ enabled: true, allowed_actions: 'all', sha_pinning_required: false }),
          { status: 200 }
        );
      }
      if (method === 'PUT' && url.pathname === '/repos/YantaiApp/yantai-sec/actions/permissions') {
        return new Response(JSON.stringify({ message: 'Conflict' }), { status: 409 });
      }
      if (method === 'PATCH' && url.pathname === '/repos/YantaiApp/yantai-sec') {
        return new Response(JSON.stringify({}), { status: 200 });
      }
      if (method === 'PUT') return new Response(null, { status: 204 });
      return new Response(JSON.stringify({ message: `unexpected ${method} ${url.pathname}` }), { status: 500 });
    },
  });
  await assert.rejects(() => conflictBlockedGw.alignRepoSettings('yantai-sec'), /HTTP 409/);

  const wfConflictBlockedGw = createGitHubGateway(creds, {
    fetchImpl: async (input, init = {}) => {
      const url = new URL(String(input));
      const method = String(init.method ?? 'GET').toUpperCase();
      if (method === 'POST' && /^\/app\/installations\/\d+\/access_tokens$/.test(url.pathname)) {
        return new Response(JSON.stringify({ token: 'tok_wf_409_bad' }), { status: 201 });
      }
      if (method === 'GET' && url.pathname === '/repos/YantaiApp/yantai-sec/actions/permissions') {
        return new Response(
          JSON.stringify({ enabled: true, allowed_actions: 'selected', sha_pinning_required: true }),
          { status: 200 }
        );
      }
      if (method === 'GET' && url.pathname === '/repos/YantaiApp/yantai-sec/actions/permissions/workflow') {
        return new Response(
          JSON.stringify({ default_workflow_permissions: 'write', can_approve_pull_request_reviews: true }),
          { status: 200 }
        );
      }
      if (method === 'PUT' && url.pathname === '/repos/YantaiApp/yantai-sec/actions/permissions/workflow') {
        return new Response(JSON.stringify({ message: 'Conflict' }), { status: 409 });
      }
      if (method === 'PATCH' && url.pathname === '/repos/YantaiApp/yantai-sec') {
        return new Response(JSON.stringify({}), { status: 200 });
      }
      if (method === 'PUT') return new Response(null, { status: 204 });
      return new Response(JSON.stringify({ message: `unexpected ${method} ${url.pathname}` }), { status: 500 });
    },
  });
  await assert.rejects(
    () => wfConflictBlockedGw.alignRepoSettings('yantai-sec'),
    /actions\/permissions\/workflow.*HTTP 409/
  );

  // 4. auditRepoSecuritySettings 使用文档化 GET /automated-security-fixes（区分 enabled/paused/disabled/错误）并复用 getRepo 缓存。
  const makeAuditGw = (autoFixesResp: () => Response) => {
    let repoGetCount = 0;
    return {
      getRepoGetCount: () => repoGetCount,
      gw: createGitHubGateway(creds, {
        fetchImpl: async (input, init = {}) => {
          const url = new URL(String(input));
          const method = String(init.method ?? 'GET').toUpperCase();
          if (method === 'POST' && /^\/app\/installations\/\d+\/access_tokens$/.test(url.pathname)) {
            return new Response(JSON.stringify({ token: 'tok_audit' }), { status: 201 });
          }
          if (method === 'GET' && url.pathname === '/repos/YantaiApp/yantai-sec') {
            repoGetCount += 1;
            return new Response(
              JSON.stringify({
                id: 901,
                name: 'yantai-sec',
                owner: { login: 'YantaiApp' },
                default_branch: 'main',
                security_and_analysis: {
                  secret_scanning: { status: 'enabled' },
                  secret_scanning_push_protection: { status: 'disabled' },
                },
              }),
              { status: 200 }
            );
          }
          if (method === 'GET' && url.pathname === '/repos/YantaiApp/yantai-sec/git/ref/heads/main') {
            return new Response(JSON.stringify({ object: { sha: 'a'.repeat(64) } }), { status: 200 });
          }
          if (method === 'GET' && url.pathname === '/repos/YantaiApp/yantai-sec/automated-security-fixes') {
            return autoFixesResp();
          }
          if (method === 'GET' && url.pathname === '/repos/YantaiApp/yantai-sec/private-vulnerability-reporting') {
            return new Response(JSON.stringify({ enabled: false }), { status: 200 });
          }
          if (method === 'GET' && url.pathname === '/repos/YantaiApp/yantai-sec/actions/permissions/workflow') {
            return new Response(
              JSON.stringify({ default_workflow_permissions: 'write', can_approve_pull_request_reviews: true }),
              { status: 200 }
            );
          }
          if (method === 'GET' && url.pathname === '/repos/YantaiApp/yantai-sec/actions/permissions') {
            return new Response(
              JSON.stringify({ enabled: true, allowed_actions: 'all', sha_pinning_required: false }),
              { status: 200 }
            );
          }
          return new Response(JSON.stringify({ message: `unexpected ${method} ${url.pathname}` }), { status: 500 });
        },
      }),
    };
  };

  const pausedAudit = makeAuditGw(() => new Response(JSON.stringify({ enabled: true, paused: true }), { status: 200 }));
  await pausedAudit.gw.getRepo('yantai-sec');
  const pausedDrift = await pausedAudit.gw.auditRepoSecuritySettings!('yantai-sec');
  assert.equal(pausedAudit.getRepoGetCount(), 1, '应复用 getRepo 读取的 security_and_analysis 快照避免重复请求');
  assert.deepEqual(pausedDrift, [
    'secret-scanning-push-protection-disabled',
    'dependabot-security-updates-paused',
    'private-vulnerability-reporting-disabled',
    'actions-allowed-actions-drift',
    'actions-sha-pinning-disabled',
    'actions-workflow-permissions-drift',
    'actions-approve-pr-reviews-enabled',
  ]);

  const disabledFixAudit = makeAuditGw(() => new Response(JSON.stringify({ enabled: false, paused: false }), { status: 200 }));
  const disabledFixDrift = await disabledFixAudit.gw.auditRepoSecuritySettings!('yantai-sec');
  assert.ok(disabledFixDrift.includes('dependabot-security-updates-disabled'));

  const errorFixAudit = makeAuditGw(() => new Response(JSON.stringify({ message: 'Server Error' }), { status: 500 }));
  await assert.rejects(() => errorFixAudit.gw.auditRepoSecuritySettings!('yantai-sec'), /HTTP 500/);

  const { db } = createSqliteD1();
  const fake = makeFakeGitHub();
  fake.ensureRepo(BRAND.govRepo);
  fake.rulesets.set(BRAND.govRepo, [
    { ...desiredBaselineRuleset(), source_type: 'Repository', source: `${BRAND.orgName}/${BRAND.govRepo}` },
    { ...desiredGovChecksRuleset(ADMIN_APP_ID, REVIEWER_APP_ID), source_type: 'Repository', source: `${BRAND.orgName}/${BRAND.govRepo}` },
  ]);
  fake.ensureRepo('yantai-sec-cron');
  fake.rulesets.set('yantai-sec-cron', [
    { ...desiredBaselineRuleset(), source_type: 'Repository', source: `${BRAND.orgName}/yantai-sec-cron` },
    { ...desiredGovChecksRuleset(ADMIN_APP_ID, REVIEWER_APP_ID), source_type: 'Repository', source: `${BRAND.orgName}/yantai-sec-cron` },
  ]);
  const cronGh: GitHubGateway = {
    ...fake.gh,
    auditRepoSecuritySettings: async (repo) => (repo === 'yantai-sec-cron' ? ['actions-sha-pinning-disabled'] : []),
  };
  const firstAlerts = await runDriftAuditCron({ db, gh: cronGh, adminAppId: ADMIN_APP_ID, reviewerAppId: REVIEWER_APP_ID });
  assert.deepEqual(firstAlerts, ['created:yantai-sec-cron']);
  const createdIssue = (fake.issues.get(BRAND.govRepo) ?? []).find((i) => i.title === '[配置漂移] YantaiApp/yantai-sec-cron');
  assert.ok(createdIssue);
  assert.ok(createdIssue.body.includes('security-drift'));
  assert.ok(createdIssue.body.includes('actions-sha-pinning-disabled'));

  const secondAlerts = await runDriftAuditCron({ db, gh: cronGh, adminAppId: ADMIN_APP_ID, reviewerAppId: REVIEWER_APP_ID });
  assert.deepEqual(secondAlerts, ['existing:yantai-sec-cron#1']);
});

async function makeSignedWebhookRequest(
  event: string,
  deliveryId: string,
  payload: Record<string, unknown>,
  secret = WEBHOOK_SECRET
): Promise<Request> {
  const body = JSON.stringify(payload);
  const sig = 'sha256=' + (await computeHmacSha256Hex(secret, new TextEncoder().encode(body)));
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
}

function seedReadyPr(fake: ReturnType<typeof makeFakeGitHub>, repoName: string, prNumber: number, headSha = HEAD_SHA) {
  const repo = fake.repos.get(repoName) ?? fake.ensureRepo(repoName);
  fake.rulesets.set(repoName, [
    { ...desiredBaselineRuleset(), source_type: 'Repository', source: `${BRAND.orgName}/${repoName}` },
    { ...desiredGovChecksRuleset(ADMIN_APP_ID, REVIEWER_APP_ID), source_type: 'Repository', source: `${BRAND.orgName}/${repoName}` },
  ]);
  const issue = {
    number: 1,
    title: '投递可靠性测试单',
    state: 'open',
    milestoneNumber: 1,
    body: '验证入队失败恢复与去重。\n\n- [ ] AC-1 完成入队恢复测试。\n',
    authorLogin: 'janssenkm',
    type: 'Task',
  };
  fake.issues.set(repoName, [issue]);
  fake.issueDetails.set(`${repoName}#1`, {
    repositoryId: repo.id,
    number: 1,
    state: 'open',
    title: issue.title,
    body: issue.body,
    type: 'Task',
    labels: [],
    milestone: { number: 1, title: 'M1 投递可靠性', state: 'open' },
    authorLogin: 'janssenkm',
  });
  fake.prs.set(repoName, [
    {
      number: prNumber,
      state: 'open',
      draft: false,
      title: 'fix(services): 入队恢复测试',
      body: '说明。\n\nRefs #1\n',
      baseRef: 'main',
      baseSha: BASE_SHA,
      headRef: `fix/${prNumber}-enqueue`,
      headSha,
      authorLogin: 'alice',
      labels: [],
    },
  ]);
  fake.prFiles.set(`${repoName}#${prNumber}`, [{ filename: 'src/a.ts', status: 'modified' }]);
  fake.prCommits.set(`${repoName}#${prNumber}`, [
    { sha: '1'.repeat(40), message: 'fix(services): 入队恢复测试', verified: true, authorLogin: 'alice' },
  ]);
  return repo;
}

test('AC-1：D1 写入成功后签名或发送失败，同 ID 重投或定时补偿均可恢复至 done 且清空载荷', async () => {
  const { db, raw } = createSqliteD1();
  const fake = makeFakeGitHub();
  const repo = seedReadyPr(fake, 'yantai-ac1', 11);
  let clock = Date.parse('2026-12-26T08:00:00Z');
  const now = () => new Date(clock).toISOString();
  const queued: unknown[] = [];
  const logs: string[] = [];
  const env = makeEnv(db, queued);
  const worker = createGovernanceWorker({
    ghFactory: () => fake.gh,
    fetchImpl: makeNoopFetch(),
    now,
    logger: (_level, msg) => logs.push(msg),
  });

  // 场景 A：签名失败（QUEUE_SECRET 缺失）-> 503，随后恢复并同 ID 重投 -> 入队并消费至 done。
  const reqA = () =>
    makeSignedWebhookRequest('pull_request', 'ac1-sign-fail', {
      action: 'opened',
      repository: { id: repo.id, name: repo.name },
      pull_request: { number: 11 },
    });
  const resSignFail = await worker.fetch(await reqA(), { ...env, QUEUE_SECRET: '' });
  assert.equal(resSignFail.status, 503);
  const outboxA1 = raw.prepare(`SELECT state, payload_json, attempt_count FROM delivery_outbox WHERE delivery_id = 'ac1-sign-fail'`).get() as {
    state: string;
    payload_json: string | null;
    attempt_count: number;
  };
  assert.equal(outboxA1.state, 'pending');
  assert.ok(outboxA1.payload_json);
  assert.equal(outboxA1.attempt_count, 1);

  const resSignOk = await worker.fetch(await reqA(), env);
  assert.equal(resSignOk.status, 202);
  assert.equal(queued.length, 1);
  assert.equal((await resSignOk.json() as { redelivered?: boolean }).redelivered, true);

  let ackedA = false;
  await worker.queue({ messages: [{ body: queued.shift(), ack: () => { ackedA = true; }, retry: () => {} }] }, env);
  assert.equal(ackedA, true);
  const doneA = raw.prepare(`SELECT state, payload_json FROM delivery_outbox WHERE delivery_id = 'ac1-sign-fail'`).get() as {
    state: string;
    payload_json: string | null;
  };
  assert.deepEqual({ ...doneA }, { state: 'done', payload_json: null });
  const delDoneA = raw.prepare(`SELECT status FROM deliveries WHERE delivery_id = 'ac1-sign-fail'`).get() as { status: string };
  assert.equal(delDoneA.status, 'done');

  // 场景 B：队列发送失败 -> 503 -> 退避到期后由 */15 Cron 补偿补发并消费至 done。
  let failSend = true;
  const flakyEnv: WorkerEnv = {
    ...env,
    GOVERNANCE_QUEUE: {
      send: async (msg) => {
        if (failSend) throw new Error(`queue down ${QUEUE_SECRET}`);
        queued.push(msg);
      },
    },
  };
  const resSendFail = await worker.fetch(
    await makeSignedWebhookRequest('pull_request', 'ac1-send-fail', {
      action: 'synchronize',
      repository: { id: repo.id, name: repo.name },
      pull_request: { number: 11 },
    }),
    flakyEnv
  );
  assert.equal(resSendFail.status, 503);
  const outboxB1 = raw.prepare(`SELECT last_error FROM delivery_outbox WHERE delivery_id = 'ac1-send-fail'`).get() as { last_error: string };
  assert.equal(outboxB1.last_error.includes(QUEUE_SECRET), false, '落盘错误必须脱敏');
  assert.ok(logs.some((m) => m.includes('delivery_enqueue_failed') && !m.includes(QUEUE_SECRET)));

  // 退避未到期时 Cron 不补发。
  await setAutomationControl(db, {
    controlKey: 'cron_enabled',
    enabled: true,
    changedAt: now(),
    changedBy: 'janssenkm',
    reason: '启用补偿巡检',
  });
  failSend = false;
  await worker.scheduled({ cron: '*/15 * * * *', scheduledTime: clock }, flakyEnv);
  assert.equal(queued.length, 0);

  // 超过 60s 退避窗口后 Cron 成功补发。
  clock += 61_000;
  await worker.scheduled({ cron: '*/15 * * * *', scheduledTime: clock }, flakyEnv);
  assert.equal(queued.length, 1);
  let ackedB = false;
  await worker.queue({ messages: [{ body: queued.shift(), ack: () => { ackedB = true; }, retry: () => {} }] }, flakyEnv);
  assert.equal(ackedB, true);
  const doneB = raw.prepare(`SELECT state, payload_json FROM delivery_outbox WHERE delivery_id = 'ac1-send-fail'`).get() as {
    state: string;
    payload_json: string | null;
  };
  assert.deepEqual({ ...doneB }, { state: 'done', payload_json: null });
});

test('AC-2：发送成功但账本更新失败、重复重投、并发补偿与旧状态迁移均无重复副作用', async () => {
  const { db, raw } = createSqliteD1();
  const fake = makeFakeGitHub();
  const repo = seedReadyPr(fake, 'yantai-ac2', 12);
  let clock = Date.parse('2026-12-26T09:00:00Z');
  const now = () => new Date(clock).toISOString();
  const queued: unknown[] = [];
  const logs: string[] = [];

  // 1. 发送成功但 markOutboxEnqueued 的 D1 更新失败 -> 返回 202 (ledgerPending: true)。
  let failLedgerSync = false;
  const wrappedDb: D1Like = {
    prepare: (sql) => db.prepare(sql),
    batch: async (stmts) => {
      if (failLedgerSync) {
        failLedgerSync = false;
        throw new Error(`d1 write hiccup ${WEBHOOK_SECRET}`);
      }
      return db.batch(stmts);
    },
  };
  const baseEnv = makeEnv(db, queued);
  const worker = createGovernanceWorker({
    ghFactory: () => fake.gh,
    fetchImpl: makeNoopFetch(),
    now,
    logger: (_level, msg) => logs.push(msg),
  });

  // 首次正常登记走 db，只在入队后的 markOutboxEnqueued batch 注入故障。
  let batchCalls = 0;
  const syncFailDb: D1Like = {
    prepare: (sql) => wrappedDb.prepare(sql),
    batch: async (stmts) => {
      batchCalls += 1;
      if (batchCalls === 2) {
        failLedgerSync = true;
      }
      return wrappedDb.batch(stmts);
    },
  };
  const syncFailRes = await worker.fetch(
    await makeSignedWebhookRequest('pull_request', 'ac2-ledger-fail', {
      action: 'opened',
      repository: { id: repo.id, name: repo.name },
      pull_request: { number: 12 },
    }),
    { ...baseEnv, DB: syncFailDb }
  );
  assert.equal(syncFailRes.status, 202);
  const syncFailJson = await syncFailRes.json() as { queued: boolean; ledgerPending?: boolean };
  assert.equal(syncFailJson.queued, true);
  assert.equal(syncFailJson.ledgerPending, true);
  assert.equal(queued.length, 1);
  assert.ok(logs.some((m) => m.includes('delivery_ledger_sync_failed') && !m.includes(WEBHOOK_SECRET)));

  // 路径 (a)：消费者直接消费并推进到 done，后续同 ID 重投与重复消息零副作用。
  const firstMsg = queued.shift();
  const checksBefore = fake.actions.filter((a) => a.startsWith('check:')).length;
  await worker.queue({ messages: [{ body: firstMsg, ack: () => {}, retry: () => {} }] }, baseEnv);
  const checksAfterFirst = fake.actions.filter((a) => a.startsWith('check:')).length;
  assert.equal(checksAfterFirst, checksBefore + 1);

  const dupHttp = await worker.fetch(
    await makeSignedWebhookRequest('pull_request', 'ac2-ledger-fail', {
      action: 'opened',
      repository: { id: repo.id, name: repo.name },
      pull_request: { number: 12 },
    }),
    baseEnv
  );
  assert.equal(dupHttp.status, 202);
  assert.equal((await dupHttp.json() as { duplicate?: boolean }).duplicate, true);
  let dupAcked = false;
  await worker.queue({ messages: [{ body: firstMsg, ack: () => { dupAcked = true; }, retry: () => {} }] }, baseEnv);
  assert.equal(dupAcked, true);
  assert.equal(fake.actions.filter((a) => a.startsWith('check:')).length, checksAfterFirst);

  // 路径 (b)：账本失步后第二份消息到达，第一份处理中时第二份延迟重试，第一份完成后第二份直接 ack 零副作用。
  const inFlightEnv = await signQueueEnvelope(QUEUE_SECRET, {
    deliveryId: 'ac2-inflight',
    event: 'pull_request',
    action: 'synchronize',
    repository: repo.name,
    repositoryId: repo.id,
    prNumber: 12,
    receivedAt: now(),
  });
  let retryDelay: number | undefined;
  let releaseFirst!: () => void;
  const gate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const slowFake = makeFakeGitHub();
  seedReadyPr(slowFake, 'yantai-ac2', 12);
  const origGetPr = slowFake.gh.getPullRequest;
  let slowOnce = true;
  const slowGh: GitHubGateway = {
    ...slowFake.gh,
    getPullRequest: async (r, n) => {
      if (slowOnce) {
        slowOnce = false;
        await gate;
      }
      return origGetPr(r, n);
    },
  };
  const slowWorker = createGovernanceWorker({ ghFactory: () => slowGh, fetchImpl: makeNoopFetch(), now });
  const firstRun = slowWorker.queue({ messages: [{ body: inFlightEnv, ack: () => {}, retry: () => {} }] }, baseEnv);
  await new Promise((resolve) => setTimeout(resolve, 10));
  await slowWorker.queue(
    {
      messages: [
        {
          body: inFlightEnv,
          ack: () => {},
          retry: (opts) => { retryDelay = opts?.delaySeconds; },
        },
      ],
    },
    baseEnv
  );
  assert.ok(retryDelay !== undefined && retryDelay >= 5);
  releaseFirst();
  await firstRun;
  assert.equal(slowFake.actions.filter((a) => a.startsWith('check:')).length, 1);
  let afterDoneAck = false;
  await slowWorker.queue({ messages: [{ body: inFlightEnv, ack: () => { afterDoneAck = true; }, retry: () => {} }] }, baseEnv);
  assert.equal(afterDoneAck, true);
  assert.equal(slowFake.actions.filter((a) => a.startsWith('check:')).length, 1);

  // 2. 并发补偿：两个 runDeliveryCompensationCron 并发执行，仅补发 1 条队列消息。
  const compQueue: unknown[] = [];
  const compFailEnv: WorkerEnv = {
    ...baseEnv,
    GOVERNANCE_QUEUE: { send: async () => { throw new Error('temp send fail'); } },
  };
  await worker.fetch(
    await makeSignedWebhookRequest('pull_request', 'ac2-concurrent', {
      action: 'edited',
      repository: { id: repo.id, name: repo.name },
      pull_request: { number: 12 },
    }),
    compFailEnv
  );
  clock += 120_000;
  const compOkEnv: WorkerEnv = {
    ...baseEnv,
    GOVERNANCE_QUEUE: { send: async (msg) => { compQueue.push(msg); } },
  };
  const ctx = { db, gh: fake.gh, adminAppId: ADMIN_APP_ID, reviewerAppId: REVIEWER_APP_ID, now };
  const [c1, c2] = await Promise.all([
    runDeliveryCompensationCron(ctx, compOkEnv, { now, logger: () => {} }),
    runDeliveryCompensationCron(ctx, compOkEnv, { now, logger: () => {} }),
  ]);
  assert.equal(c1.enqueued + c2.enqueued, 1);
  assert.equal(compQueue.length, 1);

  // 3. 旧版 queued 仅有元数据：同 ID 验签重投可补齐载荷并沿用原 received_at；元数据不匹配返回 409。
  const legacyReceivedAt = '2026-12-26T08:00:00.000Z';
  await recordDelivery(db, {
    deliveryId: 'ac2-legacy-q',
    event: 'pull_request',
    action: 'opened',
    repository: repo.name,
    receivedAt: legacyReceivedAt,
  });
  const mismatchRes = await worker.fetch(
    await makeSignedWebhookRequest('pull_request', 'ac2-legacy-q', {
      action: 'synchronize',
      repository: { id: repo.id, name: repo.name },
      pull_request: { number: 12 },
    }),
    compOkEnv
  );
  assert.equal(mismatchRes.status, 409);
  assert.deepEqual(await mismatchRes.json(), { ok: false, error: 'delivery_metadata_mismatch' });
  assert.equal(compQueue.length, 1);

  const backfillRes = await worker.fetch(
    await makeSignedWebhookRequest('pull_request', 'ac2-legacy-q', {
      action: 'opened',
      repository: { id: repo.id, name: repo.name },
      pull_request: { number: 12 },
    }),
    compOkEnv
  );
  assert.equal(backfillRes.status, 202);
  assert.equal(compQueue.length, 2);
  const backfilledEnv = compQueue[1] as { payload: { receivedAt: string } };
  assert.equal(backfilledEnv.payload.receivedAt, legacyReceivedAt);

  // 4. 旧版 queued 超宽限期未重投 -> Cron 显式转为 manual_required(legacy_queued_missing_payload)，后续同 ID 验签重投仍可补齐恢复。
  await recordDelivery(db, {
    deliveryId: 'ac2-legacy-stale',
    event: 'pull_request',
    action: 'reopened',
    repository: repo.name,
    receivedAt: '2026-12-26T07:00:00.000Z',
  });
  const staleRes = await runDeliveryCompensationCron(ctx, compOkEnv, { now, logger: () => {} });
  assert.ok(staleRes.escalated.some((e) => e.deliveryId === 'ac2-legacy-stale' && e.reason === 'legacy_queued_missing_payload'));
  const recoverLegacyRes = await worker.fetch(
    await makeSignedWebhookRequest('pull_request', 'ac2-legacy-stale', {
      action: 'reopened',
      repository: { id: repo.id, name: repo.name },
      pull_request: { number: 12 },
    }),
    compOkEnv
  );
  assert.equal(recoverLegacyRes.status, 202);
  assert.equal(compQueue.length, 3);
  await worker.queue({ messages: [{ body: compQueue[2], ack: () => {}, retry: () => {} }] }, compOkEnv);
  const legacyFinal = raw.prepare(`SELECT status FROM deliveries WHERE delivery_id = 'ac2-legacy-stale'`).get() as { status: string };
  assert.equal(legacyFinal.status, 'done');

  // 5. 旧版 done 记录收到重投或重复队列消息，绝不重跑。
  await recordDelivery(db, {
    deliveryId: 'ac2-legacy-done',
    event: 'pull_request',
    action: 'opened',
    repository: repo.name,
    receivedAt: legacyReceivedAt,
  });
  raw.prepare(`UPDATE deliveries SET status = 'done' WHERE delivery_id = 'ac2-legacy-done'`).run();
  const legacyDoneHttp = await worker.fetch(
    await makeSignedWebhookRequest('pull_request', 'ac2-legacy-done', {
      action: 'opened',
      repository: { id: repo.id, name: repo.name },
      pull_request: { number: 12 },
    }),
    compOkEnv
  );
  assert.equal(legacyDoneHttp.status, 202);
  assert.equal((await legacyDoneHttp.json() as { duplicate?: boolean }).duplicate, true);
  assert.equal(compQueue.length, 3);
});

test('AC-3：处理超时与不可恢复升级告警幂等、最小化脱敏边界与保留清理', async () => {
  const { db, raw } = createSqliteD1();
  const fake = makeFakeGitHub();
  fake.ensureRepo(BRAND.govRepo);
  const repo = seedReadyPr(fake, 'yantai-ac3', 13);
  let clock = Date.parse('2026-12-26T10:00:00Z');
  const now = () => new Date(clock).toISOString();
  const queued: unknown[] = [];
  const logs: string[] = [];
  const env = makeEnv(db, queued);
  const worker = createGovernanceWorker({
    ghFactory: () => fake.gh,
    fetchImpl: makeNoopFetch(),
    now,
    logger: (_l, m) => logs.push(m),
  });

  // 1. 非指令 issue_comment 入口零写入丢弃；审批评论仅保存规范化指令，剥离敏感备注。
  const ignoredCommentRes = await worker.fetch(
    await makeSignedWebhookRequest('issue_comment', 'ac3-ignored-cmt', {
      action: 'created',
      repository: { id: repo.id, name: repo.name },
      issue: { number: 1 },
      comment: { id: 1, body: `随便聊聊 secret=${WEBHOOK_SECRET}`, user: { login: 'alice' } },
    }),
    env
  );
  assert.equal(ignoredCommentRes.status, 200);
  assert.deepEqual(await ignoredCommentRes.json(), { ok: true, ignored: true });
  assert.equal(raw.prepare(`SELECT COUNT(*) AS c FROM deliveries WHERE delivery_id = 'ac3-ignored-cmt'`).get()?.c, 0);

  const digest = 'a'.repeat(64);
  const approvalCommentRes = await worker.fetch(
    await makeSignedWebhookRequest('issue_comment', 'ac3-approve-cmt', {
      action: 'created',
      repository: { id: repo.id, name: repo.name },
      issue: { number: 13, pull_request: {} },
      comment: {
        id: 2,
        body: `这是自由备注含敏感词 ${WEBHOOK_SECRET}\n/yantai approve ${digest}`,
        user: { login: 'janssenkm' },
        created_at: now(),
        updated_at: now(),
      },
    }),
    env
  );
  assert.equal(approvalCommentRes.status, 202);
  const storedApproval = raw.prepare(`SELECT payload_json FROM delivery_outbox WHERE delivery_id = 'ac3-approve-cmt'`).get() as {
    payload_json: string;
  };
  assert.equal(storedApproval.payload_json.includes(WEBHOOK_SECRET), false);
  assert.equal(storedApproval.payload_json.includes('自由备注'), false);
  assert.equal(JSON.parse(storedApproval.payload_json).commentBody, `/yantai approve ${digest}`);

  // 2. processing 超时（outbox 与旧版 deliveries）-> Cron 升级 manual_required、清空载荷、输出脱敏日志并幂等告警。
  await recordDelivery(db, {
    deliveryId: 'ac3-outbox-stuck',
    event: 'pull_request',
    action: 'opened',
    repository: repo.name,
    receivedAt: '2026-12-26T09:00:00.000Z',
  });
  raw.prepare(
    `INSERT INTO delivery_outbox (delivery_id, state, payload_json, attempt_count, claim_token, claim_expires_at, updated_at)
     VALUES ('ac3-outbox-stuck', 'processing', '{"secret":"should-clear"}', 1, 'tok-old', '2026-12-26T09:05:00.000Z', '2026-12-26T09:00:00.000Z')`
  ).run();

  await recordDelivery(db, {
    deliveryId: 'ac3-legacy-stuck',
    event: 'pull_request',
    action: 'synchronize',
    repository: repo.name,
    receivedAt: '2026-12-26T09:00:00.000Z',
  });
  raw.prepare(`UPDATE deliveries SET status = 'processing', processed_at = '2026-12-26T09:00:00.000Z' WHERE delivery_id = 'ac3-legacy-stuck'`).run();

  // 3. 入队连续失败 5 次 -> 升级 manual_required。
  const failSendEnv: WorkerEnv = { ...env, GOVERNANCE_QUEUE: { send: async () => { throw new Error('broker down'); } } };
  for (let i = 0; i < 5; i++) {
    const r = await worker.fetch(
      await makeSignedWebhookRequest('pull_request', 'ac3-exhaust', {
        action: 'opened',
        repository: { id: repo.id, name: repo.name },
        pull_request: { number: 13 },
      }),
      failSendEnv
    );
    assert.equal(r.status, 503);
  }
  const exhaustRow = raw.prepare(`SELECT state, payload_json FROM delivery_outbox WHERE delivery_id = 'ac3-exhaust'`).get() as {
    state: string;
    payload_json: string | null;
  };
  assert.deepEqual({ ...exhaustRow }, { state: 'manual_required', payload_json: null });

  // 4. 消费持续 failed 超过 30 分钟 -> 升级 manual_required。
  await recordDelivery(db, {
    deliveryId: 'ac3-consumer-fail',
    event: 'pull_request',
    action: 'opened',
    repository: repo.name,
    receivedAt: '2026-12-26T09:00:00.000Z',
  });
  raw.prepare(
    `INSERT INTO delivery_outbox (delivery_id, state, payload_json, attempt_count, updated_at, last_error)
     VALUES ('ac3-consumer-fail', 'failed', '{"k":"v"}', 1, '2026-12-26T09:10:00.000Z', 'transient')`
  ).run();

  const ctx = { db, gh: fake.gh, adminAppId: ADMIN_APP_ID, reviewerAppId: REVIEWER_APP_ID, now };
  const s1 = await runDeliveryCompensationCron(ctx, env, { now, logger: (_l, m) => logs.push(m) });
  assert.equal(s1.alertsCreated, 1);
  assert.ok(s1.escalated.some((e) => e.deliveryId === 'ac3-outbox-stuck' && e.reason === 'processing_timeout'));
  assert.ok(s1.escalated.some((e) => e.deliveryId === 'ac3-legacy-stuck' && e.reason === 'processing_timeout'));
  assert.ok(s1.escalated.some((e) => e.deliveryId === 'ac3-consumer-fail' && e.reason === 'consumer_failed_exhausted'));

  const clearedStuck = raw.prepare(`SELECT state, payload_json FROM delivery_outbox WHERE delivery_id = 'ac3-outbox-stuck'`).get() as {
    state: string;
    payload_json: string | null;
  };
  assert.deepEqual({ ...clearedStuck }, { state: 'manual_required', payload_json: null });

  // processing_timeout 不允许同 ID 自动重入，返回 409 manual_required。
  const blockedRedeliver = await worker.fetch(
    await makeSignedWebhookRequest('pull_request', 'ac3-outbox-stuck', {
      action: 'opened',
      repository: { id: repo.id, name: repo.name },
      pull_request: { number: 13 },
    }),
    env
  );
  assert.equal(blockedRedeliver.status, 409);
  assert.equal((await blockedRedeliver.json() as { error: string }).error, 'manual_required');

  // 二次 Cron 幂等不重复创建告警 Issue。
  const alertIssues = (fake.issues.get(BRAND.govRepo) ?? []).filter((i) => i.title === `[投递异常] YantaiApp/${repo.name}`);
  assert.equal(alertIssues.length, 1);
  assert.equal(alertIssues[0].body.includes('should-clear'), false);
  const s2 = await runDeliveryCompensationCron(ctx, env, { now, logger: (_l, m) => logs.push(m) });
  assert.equal(s2.alertsCreated, 0);
  assert.equal((fake.issues.get(BRAND.govRepo) ?? []).filter((i) => i.title === `[投递异常] YantaiApp/${repo.name}`).length, 1);

  // 5. pruneExpiredDeliveries 保留新升级的 manual_required 与 revocations，清理 30 天终态。
  await recordRevocation(db, {
    repositoryId: repo.id,
    prNumber: 13,
    revokedAt: '2026-10-01T00:00:00.000Z',
    revokedBy: 'janssenkm',
    commentId: 99,
  });
  await recordDelivery(db, {
    deliveryId: 'ac3-old-done',
    event: 'pull_request',
    action: 'opened',
    repository: repo.name,
    receivedAt: '2026-10-01T00:00:00.000Z',
  });
  raw.prepare(`UPDATE deliveries SET status = 'done' WHERE delivery_id = 'ac3-old-done'`).run();
  raw.prepare(
    `INSERT INTO delivery_outbox (delivery_id, state, payload_json, attempt_count, updated_at)
     VALUES ('ac3-old-done', 'done', NULL, 1, '2026-10-01T00:00:00.000Z')`
  ).run();
  const pruned = await pruneExpiredDeliveries(db, '2026-11-26T10:00:00.000Z');
  assert.equal(pruned, 1);
  assert.equal(raw.prepare(`SELECT 1 FROM deliveries WHERE delivery_id = 'ac3-old-done'`).get(), undefined);
  assert.equal(raw.prepare(`SELECT 1 FROM delivery_outbox WHERE delivery_id = 'ac3-old-done'`).get(), undefined);
  assert.ok(raw.prepare(`SELECT 1 FROM deliveries WHERE delivery_id = 'ac3-outbox-stuck'`).get());
  assert.ok(await getLatestRevocationAt(db, repo.id, 13));
});

test('AC-1/AC-2/AC-3 审查回归：第 5 次入队与 M0 重试不被误杀、fence_token 同毫秒防覆盖、上限与孤儿行守卫', async () => {
  const { db, raw } = createSqliteD1();
  const fake = makeFakeGitHub();
  fake.ensureRepo(BRAND.govRepo);
  const repo = seedReadyPr(fake, 'yantai-reg', 14);
  const nowIso = '2026-12-26T12:00:00.000Z';
  const now = () => nowIso;
  const queued: unknown[] = [];
  const env = makeEnv(db, queued);
  const ctx = { db, gh: fake.gh, adminAppId: ADMIN_APP_ID, reviewerAppId: REVIEWER_APP_ID, now };
  const worker = createGovernanceWorker({ ghFactory: () => fake.gh, fetchImpl: makeNoopFetch(), now, logger: () => {} });

  // 1. 第 5 次（最后一次允许尝试）补偿入队成功：同轮 escalate 不得误杀，随后消费者正常推进到 done。
  await recordDelivery(db, {
    deliveryId: 'reg-5th-ok',
    event: 'pull_request',
    action: 'opened',
    repository: repo.name,
    receivedAt: '2026-12-26T11:00:00.000Z',
  });
  raw.prepare(
    `INSERT INTO delivery_outbox (delivery_id, state, payload_json, attempt_count, next_retry_at, updated_at)
     VALUES ('reg-5th-ok', 'pending', ?, 4, '2026-12-26T11:50:00.000Z', '2026-12-26T11:50:00.000Z')`
  ).run(JSON.stringify({
    deliveryId: 'reg-5th-ok',
    event: 'pull_request',
    action: 'opened',
    repository: repo.name,
    repositoryId: repo.id,
    prNumber: 14,
    receivedAt: '2026-12-26T11:00:00.000Z',
  }));
  const comp5 = await runDeliveryCompensationCron(ctx, env, { now, logger: () => {} });
  assert.equal(comp5.enqueued, 1);
  assert.equal(comp5.escalated.some((e) => e.deliveryId === 'reg-5th-ok'), false, '第 5 次刚成功入队不得被同轮误升级');
  assert.equal(queued.length, 1);
  await worker.queue({ messages: [{ body: queued.shift(), ack: () => {}, retry: () => {} }] }, env);
  assert.deepEqual(
    { ...(raw.prepare(`SELECT state, payload_json FROM delivery_outbox WHERE delivery_id = 'reg-5th-ok'`).get() as object) },
    { state: 'done', payload_json: null }
  );

  // 2. attempt_count=5 且处于 onboarding:finalizing / onboarding:lease-busy 延迟窗口内不得被误升级。
  await recordDelivery(db, {
    deliveryId: 'reg-m0-5',
    event: 'repository',
    action: 'created',
    repository: repo.name,
    receivedAt: '2026-12-26T11:00:00.000Z',
  });
  raw.prepare(
    `INSERT INTO delivery_outbox (delivery_id, state, payload_json, attempt_count, next_retry_at, updated_at, last_error)
     VALUES ('reg-m0-5', 'enqueued', '{"k":"v"}', 5, '2026-12-26T12:20:00.000Z', '2026-12-26T12:00:00.000Z', 'onboarding:lease-busy')`
  ).run();
  const compM0 = await runDeliveryCompensationCron(ctx, env, { now, logger: () => {} });
  assert.equal(compM0.escalated.some((e) => e.deliveryId === 'reg-m0-5'), false);

  // 3. pending 分支已达 MAX_ENQUEUE_ATTEMPTS (5) 时不得再递增至 6。
  await recordDelivery(db, {
    deliveryId: 'reg-pending-cap',
    event: 'pull_request',
    action: 'opened',
    repository: repo.name,
    receivedAt: '2026-12-26T11:00:00.000Z',
  });
  raw.prepare(
    `INSERT INTO delivery_outbox (delivery_id, state, payload_json, attempt_count, next_retry_at, updated_at)
     VALUES ('reg-pending-cap', 'pending', '{"k":"v"}', 5, '2026-12-26T11:50:00.000Z', '2026-12-26T11:50:00.000Z')`
  ).run();
  const capRes = await prepareWebhookDeliveryForEnqueue(db, {
    deliveryId: 'reg-pending-cap',
    event: 'pull_request',
    action: 'opened',
    repository: repo.name,
    receivedAt: nowIso,
    serializePayload: (eff) => JSON.stringify({ receivedAt: eff }),
    nowIso,
    claimToken: 'new-claim',
  });
  assert.deepEqual(capRes, { action: 'duplicate' });
  assert.equal(
    (raw.prepare(`SELECT attempt_count FROM delivery_outbox WHERE delivery_id = 'reg-pending-cap'`).get() as { attempt_count: number }).attempt_count,
    5
  );

  // 4. markOutboxEnqueueFailed 遇到已被推进到 processing/done 的失步 claim_token 时返回 updated:false、exhausted:false。
  await recordDelivery(db, {
    deliveryId: 'reg-lost-claim',
    event: 'pull_request',
    action: 'opened',
    repository: repo.name,
    receivedAt: nowIso,
  });
  raw.prepare(
    `INSERT INTO delivery_outbox (delivery_id, state, payload_json, attempt_count, claim_token, claim_expires_at, updated_at)
     VALUES ('reg-lost-claim', 'processing', '{"k":"v"}', 5, 'old-tok', '2026-12-26T12:05:00.000Z', ?)`
  ).run(nowIso);
  const lostFail = await markOutboxEnqueueFailed(db, 'reg-lost-claim', 'old-tok', nowIso, 'stale error');
  assert.deepEqual(lostFail, { updated: false, exhausted: false });
  assert.equal(
    (raw.prepare(`SELECT state FROM delivery_outbox WHERE delivery_id = 'reg-lost-claim'`).get() as { state: string }).state,
    'processing'
  );

  // 5. 同毫秒 fence_token 守卫：过期消费者在同一 nowIso 调用 completeDeliveryProcessing 不得覆盖胜出者。
  await recordDelivery(db, {
    deliveryId: 'reg-fence',
    event: 'pull_request',
    action: 'opened',
    repository: repo.name,
    receivedAt: nowIso,
  });
  raw.prepare(
    `INSERT INTO delivery_outbox (delivery_id, state, payload_json, attempt_count, claim_token, claim_expires_at, fence_token, updated_at)
     VALUES ('reg-fence', 'processing', '{"k":"v"}', 1, 'winner-tok', '2026-12-26T12:05:00.000Z', 'winner-fence', ?)`
  ).run(nowIso);
  raw.prepare(`UPDATE deliveries SET status = 'processing', error_summary = 'winner-state' WHERE delivery_id = 'reg-fence'`).run();
  const staleComplete = await completeDeliveryProcessing(db, {
    deliveryId: 'reg-fence',
    claimToken: 'stale-tok',
    nowIso,
    outcome: 'stale-outcome',
  });
  assert.equal(staleComplete, false);
  assert.equal(
    (raw.prepare(`SELECT error_summary FROM deliveries WHERE delivery_id = 'reg-fence'`).get() as { error_summary: string }).error_summary,
    'winner-state'
  );

  // 6. pruneExpiredDeliveries 保留 received_at < cutoffIso 但 delivery_outbox.updated_at >= cutoffIso 的记录，杜绝孤儿行。
  await recordDelivery(db, {
    deliveryId: 'reg-no-orphan',
    event: 'pull_request',
    action: 'opened',
    repository: repo.name,
    receivedAt: '2026-10-01T00:00:00.000Z',
  });
  raw.prepare(`UPDATE deliveries SET status = 'failed' WHERE delivery_id = 'reg-no-orphan'`).run();
  raw.prepare(
    `INSERT INTO delivery_outbox (delivery_id, state, payload_json, attempt_count, updated_at)
     VALUES ('reg-no-orphan', 'failed', '{"k":"v"}', 1, '2026-12-26T11:55:00.000Z')`
  ).run();
  const prunedCount = await pruneExpiredDeliveries(db, '2026-11-26T12:00:00.000Z');
  assert.equal(prunedCount, 0);
  assert.ok(raw.prepare(`SELECT 1 FROM deliveries WHERE delivery_id = 'reg-no-orphan'`).get());
  assert.ok(raw.prepare(`SELECT 1 FROM delivery_outbox WHERE delivery_id = 'reg-no-orphan'`).get());
});

test('AC-1/AC-2/AC-3 ChatGPT 复审回归：第 5 次失步宽限、持久化 alerted_at 跨轮告警续跑与旧版回滚再升级对齐', async () => {
  const { db, raw } = createSqliteD1();
  const fake = makeFakeGitHub();
  fake.ensureRepo(BRAND.govRepo);
  const r1 = seedReadyPr(fake, 'yantai-cg1', 21);
  const r2 = seedReadyPr(fake, 'yantai-cg2', 22);
  const r3 = seedReadyPr(fake, 'yantai-cg3', 23);
  let clock = Date.parse('2026-12-26T14:00:00.000Z');
  const now = () => new Date(clock).toISOString();
  const queued: unknown[] = [];
  const logs: string[] = [];
  const baseEnv = makeEnv(db, queued);
  const worker = createGovernanceWorker({
    ghFactory: () => fake.gh,
    fetchImpl: makeNoopFetch(),
    now,
    logger: (_l, m) => logs.push(m),
  });
  const ctx = { db, gh: fake.gh, adminAppId: ADMIN_APP_ID, reviewerAppId: REVIEWER_APP_ID, now };

  // 1. 第 5 次 send 成功 + markOutboxEnqueued 失败 + 消费延迟超过 60s 租约（未满 15 分钟）-> Cron 不得误升级，消费者随后正常 done。
  await recordDelivery(db, {
    deliveryId: 'cg-5th-sync-fail',
    event: 'pull_request',
    action: 'opened',
    repository: r1.name,
    receivedAt: '2026-12-26T13:00:00.000Z',
  });
  raw.prepare(
    `INSERT INTO delivery_outbox (delivery_id, state, payload_json, attempt_count, next_retry_at, updated_at)
     VALUES ('cg-5th-sync-fail', 'pending', ?, 4, '2026-12-26T13:50:00.000Z', '2026-12-26T13:50:00.000Z')`
  ).run(JSON.stringify({
    deliveryId: 'cg-5th-sync-fail',
    event: 'pull_request',
    action: 'opened',
    repository: r1.name,
    repositoryId: r1.id,
    prNumber: 21,
    receivedAt: '2026-12-26T13:00:00.000Z',
  }));
  const syncFailBatchDb: D1Like = {
    prepare: (sql) => db.prepare(sql),
    batch: async () => {
      throw new Error('simulated markOutboxEnqueued failure');
    },
  };
  const syncFailComp = await runDeliveryCompensationCron(
    ctx,
    { ...baseEnv, DB: syncFailBatchDb },
    { now, logger: (_l, m) => logs.push(m) }
  );
  // 注：escalate 使用 env.DB，上面的 batch 抛错也会让该轮跳过或记失步；此处直接验证真实状态：
  assert.equal(syncFailComp.ledgerSyncFailed, 1);
  assert.equal(queued.length, 1);
  const inFlightMsg = queued.shift();
  // 推进 120s（超过 60s claim_expires_at，但远未到 900s ENQUEUED_STALE_SECONDS）
  clock += 120_000;
  const after120s = await runDeliveryCompensationCron(ctx, baseEnv, { now, logger: (_l, m) => logs.push(m) });
  assert.equal(after120s.escalated.some((e) => e.deliveryId === 'cg-5th-sync-fail'), false, '第 5 次失步在途未满 15 分钟不得误升级');
  // 消费者延迟到达仍正常完成
  await worker.queue({ messages: [{ body: inFlightMsg, ack: () => {}, retry: () => {} }] }, baseEnv);
  assert.deepEqual(
    { ...(raw.prepare(`SELECT state, payload_json FROM delivery_outbox WHERE delivery_id = 'cg-5th-sync-fail'`).get() as object) },
    { state: 'done', payload_json: null }
  );

  // 2. 入口 fetch 直接第 5 次失败耗尽 -> 写 alerted_at = NULL -> 下轮 Cron 自动建单并写入 alerted_at。
  const failSendEnv: WorkerEnv = { ...baseEnv, GOVERNANCE_QUEUE: { send: async () => { throw new Error('broker down'); } } };
  for (let i = 0; i < 5; i++) {
    const r = await worker.fetch(
      await makeSignedWebhookRequest('pull_request', 'cg-fetch-exhaust', {
        action: 'opened',
        repository: { id: r1.id, name: r1.name },
        pull_request: { number: 21 },
      }),
      failSendEnv
    );
    assert.equal(r.status, 503);
  }
  const exhaustRow = raw.prepare(`SELECT state, alerted_at FROM delivery_outbox WHERE delivery_id = 'cg-fetch-exhaust'`).get() as {
    state: string;
    alerted_at: string | null;
  };
  assert.deepEqual({ ...exhaustRow }, { state: 'manual_required', alerted_at: null });

  // 再给 r2 和 r3 各插一条 manual_required（alerted_at = NULL），制造 3 个仓库超过单轮上限 2。
  for (const [id, repo, ts] of [
    ['cg-r2-man', r2, '2026-12-26T14:02:01.000Z'],
    ['cg-r3-man', r3, '2026-12-26T14:02:02.000Z'],
  ] as const) {
    await recordDelivery(db, {
      deliveryId: id,
      event: 'pull_request',
      action: 'opened',
      repository: repo.name,
      receivedAt: ts,
    });
    raw.prepare(`UPDATE deliveries SET status = 'failed' WHERE delivery_id = ?`).run(id);
    raw.prepare(
      `INSERT INTO delivery_outbox (delivery_id, state, payload_json, attempt_count, alerted_at, updated_at, last_error)
       VALUES (?, 'manual_required', NULL, 5, NULL, ?, 'enqueue_retries_exhausted:exhausted')`
    ).run(id, ts);
  }

  // 3a. 4 个待告警仓库且 r1 的 createIssue 瞬时失败 -> 单轮严格按「实际写尝试 <= 2」截断：
  //     Round 1 尝试 r1（失败）与 r2（成功），alertsCreated = 1，r1/r3/r4 保持 alerted_at = NULL。
  let failR1Create = true;
  const r4 = seedReadyPr(fake, 'yantai-cg4', 24);
  await recordDelivery(db, {
    deliveryId: 'cg-r4-man',
    event: 'pull_request',
    action: 'opened',
    repository: r4.name,
    receivedAt: '2026-12-26T14:02:03.000Z',
  });
  raw.prepare(`UPDATE deliveries SET status = 'failed' WHERE delivery_id = 'cg-r4-man'`).run();
  raw.prepare(
    `INSERT INTO delivery_outbox (delivery_id, state, payload_json, attempt_count, alerted_at, updated_at, last_error)
     VALUES ('cg-r4-man', 'manual_required', NULL, 5, NULL, '2026-12-26T14:02:03.000Z', 'enqueue_retries_exhausted:exhausted')`
  ).run();
  const flakyCreateGh: GitHubGateway = {
    ...fake.gh,
    createIssue: async (repo, input) => {
      if (failR1Create && input.title === `[投递异常] YantaiApp/${r1.name}`) {
        failR1Create = false;
        throw new Error('github 502');
      }
      return fake.gh.createIssue(repo, input);
    },
  };
  const round1 = await runDeliveryCompensationCron({ ...ctx, gh: flakyCreateGh }, baseEnv, { now, logger: (_l, m) => logs.push(m) });
  assert.equal(round1.alertsCreated, 1, 'r1 失败计入写尝试预算，Round 1 仅尝试 r1（失败）与 r2（成功）');
  assert.equal(
    (raw.prepare(`SELECT alerted_at FROM delivery_outbox WHERE delivery_id = 'cg-fetch-exhaust'`).get() as { alerted_at: string | null }).alerted_at,
    null
  );
  assert.ok(
    (raw.prepare(`SELECT alerted_at FROM delivery_outbox WHERE delivery_id = 'cg-r2-man'`).get() as { alerted_at: string | null }).alerted_at
  );
  assert.equal(
    (raw.prepare(`SELECT alerted_at FROM delivery_outbox WHERE delivery_id = 'cg-r3-man'`).get() as { alerted_at: string | null }).alerted_at,
    null,
    '超出单轮 2 次写尝试预算的 r3 必须保持 alerted_at = NULL 待下轮续跑'
  );
  assert.equal(
    (raw.prepare(`SELECT alerted_at FROM delivery_outbox WHERE delivery_id = 'cg-r4-man'`).get() as { alerted_at: string | null }).alerted_at,
    null,
    '超出单轮 2 次写尝试预算的 r4 必须保持 alerted_at = NULL 待下轮续跑'
  );

  // 3b. Round 2 自动补齐 r1 与 r3 的 Issue（alertsCreated = 2）；Round 3 补齐 r4（alertsCreated = 1）。
  const round2 = await runDeliveryCompensationCron(ctx, baseEnv, { now, logger: (_l, m) => logs.push(m) });
  assert.equal(round2.alertsCreated, 2);
  assert.ok(
    (raw.prepare(`SELECT alerted_at FROM delivery_outbox WHERE delivery_id = 'cg-fetch-exhaust'`).get() as { alerted_at: string | null }).alerted_at
  );
  assert.ok(
    (raw.prepare(`SELECT alerted_at FROM delivery_outbox WHERE delivery_id = 'cg-r3-man'`).get() as { alerted_at: string | null }).alerted_at
  );
  const round3Budget = await runDeliveryCompensationCron(ctx, baseEnv, { now, logger: (_l, m) => logs.push(m) });
  assert.equal(round3Budget.alertsCreated, 1);
  assert.ok(
    (raw.prepare(`SELECT alerted_at FROM delivery_outbox WHERE delivery_id = 'cg-r4-man'`).get() as { alerted_at: string | null }).alerted_at
  );
  const r1AlertIssue = (fake.issues.get(BRAND.govRepo) ?? []).find((i) => i.title === `[投递异常] YantaiApp/${r1.name}`);
  assert.ok(r1AlertIssue);

  // 3c. 同仓已有开放 [投递异常] Issue 后新增异常 -> 追加脱敏评论并写入 alerted_at，不重复建单。
  await recordDelivery(db, {
    deliveryId: 'cg-r1-new-man',
    event: 'pull_request',
    action: 'synchronize',
    repository: r1.name,
    receivedAt: now(),
  });
  raw.prepare(`UPDATE deliveries SET status = 'failed' WHERE delivery_id = 'cg-r1-new-man'`).run();
  raw.prepare(
    `INSERT INTO delivery_outbox (delivery_id, state, payload_json, attempt_count, fence_token, alerted_at, updated_at, last_error)
     VALUES ('cg-r1-new-man', 'manual_required', NULL, 5, 'fence-new-1234', NULL, ?, 'processing_timeout:expired')`
  ).run(now());
  const round3 = await runDeliveryCompensationCron(ctx, baseEnv, { now, logger: (_l, m) => logs.push(m) });
  assert.equal(round3.alertsCreated, 1);
  assert.equal(
    (fake.issues.get(BRAND.govRepo) ?? []).filter((i) => i.title === `[投递异常] YantaiApp/${r1.name}`).length,
    1
  );
  const appendedComments = fake.issueComments.get(`${BRAND.govRepo}#${r1AlertIssue.number}`) ?? [];
  assert.equal(appendedComments.length, 1);
  assert.ok(appendedComments[0].includes('cg-r1-new-man'));
  assert.ok(appendedComments[0].includes('yantai:delivery-alert:cg-r1-new-man@fence-new-12'));
  assert.ok(
    (raw.prepare(`SELECT alerted_at FROM delivery_outbox WHERE delivery_id = 'cg-r1-new-man'`).get() as { alerted_at: string | null }).alerted_at
  );

  // 3d. 跨系统幂等：
  //     - 建 Issue 成功但 D1 markManualDeliveriesAlerted 失败 -> 下轮命中 existing.body 稳定标记补确认，零重复建单/评论；
  //     - 追加评论成功但 D1 markManualDeliveriesAlerted 失败 -> 下轮命中 listPullComments 稳定标记补确认，零重复评论；
  //     - 版本绑定：旧 fenceToken 不能确认新版本的 manual_required 记录。
  const r5 = seedReadyPr(fake, 'yantai-cg5', 25);
  await recordDelivery(db, {
    deliveryId: 'cg-r5-idem',
    event: 'pull_request',
    action: 'opened',
    repository: r5.name,
    receivedAt: now(),
  });
  raw.prepare(`UPDATE deliveries SET status = 'failed' WHERE delivery_id = 'cg-r5-idem'`).run();
  raw.prepare(
    `INSERT INTO delivery_outbox (delivery_id, state, payload_json, attempt_count, fence_token, alerted_at, updated_at, last_error)
     VALUES ('cg-r5-idem', 'manual_required', NULL, 5, 'fence-r5-aaaa', NULL, ?, 'enqueue_retries_exhausted:exhausted')`
  ).run(now());
  const failAlertAckDb: D1Like = {
    prepare: (sql) => db.prepare(sql),
    batch: async () => {
      throw new Error('simulated alerted_at write failure');
    },
  };
  const idemIssueFail = await runDeliveryCompensationCron(ctx, { ...baseEnv, DB: failAlertAckDb }, { now, logger: (_l, m) => logs.push(m) });
  assert.equal(idemIssueFail.alertsCreated, 0);
  const r5IssuesAfterFail = (fake.issues.get(BRAND.govRepo) ?? []).filter((i) => i.title === `[投递异常] YantaiApp/${r5.name}`);
  assert.equal(r5IssuesAfterFail.length, 1);
  assert.equal(
    (raw.prepare(`SELECT alerted_at FROM delivery_outbox WHERE delivery_id = 'cg-r5-idem'`).get() as { alerted_at: string | null }).alerted_at,
    null
  );
  const idemIssueRecover = await runDeliveryCompensationCron(ctx, baseEnv, { now, logger: (_l, m) => logs.push(m) });
  assert.equal(idemIssueRecover.alertsCreated, 0, '已由 existing.body 标记补确认，零新 GitHub 写请求');
  assert.equal(
    (fake.issues.get(BRAND.govRepo) ?? []).filter((i) => i.title === `[投递异常] YantaiApp/${r5.name}`).length,
    1
  );
  assert.equal((fake.issueComments.get(`${BRAND.govRepo}#${r5IssuesAfterFail[0].number}`) ?? []).length, 0);
  assert.ok(
    (raw.prepare(`SELECT alerted_at FROM delivery_outbox WHERE delivery_id = 'cg-r5-idem'`).get() as { alerted_at: string | null }).alerted_at
  );

  await recordDelivery(db, {
    deliveryId: 'cg-r5-cmt-idem',
    event: 'pull_request',
    action: 'synchronize',
    repository: r5.name,
    receivedAt: now(),
  });
  raw.prepare(`UPDATE deliveries SET status = 'failed' WHERE delivery_id = 'cg-r5-cmt-idem'`).run();
  raw.prepare(
    `INSERT INTO delivery_outbox (delivery_id, state, payload_json, attempt_count, fence_token, alerted_at, updated_at, last_error)
     VALUES ('cg-r5-cmt-idem', 'manual_required', NULL, 5, 'fence-r5-bbbb', NULL, ?, 'processing_timeout:expired')`
  ).run(now());
  await runDeliveryCompensationCron(ctx, { ...baseEnv, DB: failAlertAckDb }, { now, logger: (_l, m) => logs.push(m) });
  assert.equal((fake.issueComments.get(`${BRAND.govRepo}#${r5IssuesAfterFail[0].number}`) ?? []).length, 1);
  assert.equal(
    (raw.prepare(`SELECT alerted_at FROM delivery_outbox WHERE delivery_id = 'cg-r5-cmt-idem'`).get() as { alerted_at: string | null }).alerted_at,
    null
  );
  const idemCmtRecover = await runDeliveryCompensationCron(ctx, baseEnv, { now, logger: (_l, m) => logs.push(m) });
  assert.equal(idemCmtRecover.alertsCreated, 0);
  assert.equal((fake.issueComments.get(`${BRAND.govRepo}#${r5IssuesAfterFail[0].number}`) ?? []).length, 1);
  assert.ok(
    (raw.prepare(`SELECT alerted_at FROM delivery_outbox WHERE delivery_id = 'cg-r5-cmt-idem'`).get() as { alerted_at: string | null }).alerted_at
  );

  // 版本绑定断言：旧 fenceToken 不得确认新版本 manual_required。
  await recordDelivery(db, {
    deliveryId: 'cg-version-bind',
    event: 'pull_request',
    action: 'opened',
    repository: r5.name,
    receivedAt: now(),
  });
  raw.prepare(`UPDATE deliveries SET status = 'failed' WHERE delivery_id = 'cg-version-bind'`).run();
  raw.prepare(
    `INSERT INTO delivery_outbox (delivery_id, state, payload_json, attempt_count, fence_token, alerted_at, updated_at, last_error)
     VALUES ('cg-version-bind', 'manual_required', NULL, 5, 'fence-current-999', NULL, ?, 'enqueue_retries_exhausted:exhausted')`
  ).run(now());
  const wrongFenceConfirmed = await markManualDeliveriesAlerted(
    db,
    [{ deliveryId: 'cg-version-bind', fenceToken: 'fence-stale-000', updatedAt: now() }],
    now()
  );
  assert.equal(wrongFenceConfirmed, 0);
  assert.equal(
    (raw.prepare(`SELECT alerted_at FROM delivery_outbox WHERE delivery_id = 'cg-version-bind'`).get() as { alerted_at: string | null }).alerted_at,
    null
  );
  const rightFenceConfirmed = await markManualDeliveriesAlerted(
    db,
    [{ deliveryId: 'cg-version-bind', fenceToken: 'fence-current-999', updatedAt: now() }],
    now()
  );
  assert.equal(rightFenceConfirmed, 1);

  // 4. 新版→旧版→新版账本对齐回归：
  // 4a. 旧版期间已将 deliveries 标为 done（未同步 delivery_outbox）-> 切回新版后重复消息与同 ID HTTP 重投均零副作用，
  //     且将 delivery_outbox 收敛为 done、清空 payload_json 并对齐终态时间，可被 30 天保留策略正常回收。
  const oldDoneTs = '2026-10-01T00:00:00.000Z';
  await recordDelivery(db, {
    deliveryId: 'cg-rollback-done',
    event: 'pull_request',
    action: 'opened',
    repository: r1.name,
    receivedAt: oldDoneTs,
  });
  raw.prepare(
    `INSERT INTO delivery_outbox (delivery_id, state, payload_json, attempt_count, updated_at)
     VALUES ('cg-rollback-done', 'enqueued', '{"k":"v"}', 1, ?)`
  ).run(now());
  raw.prepare(`UPDATE deliveries SET status = 'done', processed_at = ? WHERE delivery_id = 'cg-rollback-done'`).run(oldDoneTs);
  const checksBefore = fake.actions.filter((a) => a.startsWith('check:')).length;
  const rbDupEnv = await signQueueEnvelope(QUEUE_SECRET, {
    deliveryId: 'cg-rollback-done',
    event: 'pull_request',
    action: 'opened',
    repository: r1.name,
    repositoryId: r1.id,
    prNumber: 21,
    receivedAt: oldDoneTs,
  });
  let rbAcked = false;
  await worker.queue({ messages: [{ body: rbDupEnv, ack: () => { rbAcked = true; }, retry: () => {} }] }, baseEnv);
  assert.equal(rbAcked, true);
  assert.equal(fake.actions.filter((a) => a.startsWith('check:')).length, checksBefore);
  assert.deepEqual(
    { ...(raw.prepare(`SELECT state, payload_json, updated_at FROM delivery_outbox WHERE delivery_id = 'cg-rollback-done'`).get() as object) },
    { state: 'done', payload_json: null, updated_at: oldDoneTs }
  );
  const prunedRb = await pruneExpiredDeliveries(db, '2026-11-26T00:00:00.000Z');
  assert.ok(prunedRb >= 1);
  assert.equal(raw.prepare(`SELECT 1 FROM deliveries WHERE delivery_id = 'cg-rollback-done'`).get(), undefined);
  assert.equal(raw.prepare(`SELECT 1 FROM delivery_outbox WHERE delivery_id = 'cg-rollback-done'`).get(), undefined);

  // 4c. 定时补偿也会收敛旧版已 done 但 outbox 仍滞留 enqueued 的记录。
  await recordDelivery(db, {
    deliveryId: 'cg-rollback-cron',
    event: 'pull_request',
    action: 'opened',
    repository: r1.name,
    receivedAt: oldDoneTs,
  });
  raw.prepare(
    `INSERT INTO delivery_outbox (delivery_id, state, payload_json, attempt_count, updated_at)
     VALUES ('cg-rollback-cron', 'enqueued', '{"legacy":"payload"}', 1, ?)`
  ).run(now());
  raw.prepare(`UPDATE deliveries SET status = 'done', processed_at = ? WHERE delivery_id = 'cg-rollback-cron'`).run(oldDoneTs);
  await runDeliveryCompensationCron(ctx, baseEnv, { now, logger: (_l, m) => logs.push(m) });
  assert.deepEqual(
    { ...(raw.prepare(`SELECT state, payload_json, updated_at FROM delivery_outbox WHERE delivery_id = 'cg-rollback-cron'`).get() as object) },
    { state: 'done', payload_json: null, updated_at: oldDoneTs }
  );

  await recordDelivery(db, {
    deliveryId: 'cg-rollback-http',
    event: 'pull_request',
    action: 'opened',
    repository: r1.name,
    receivedAt: oldDoneTs,
  });
  raw.prepare(
    `INSERT INTO delivery_outbox (delivery_id, state, payload_json, attempt_count, updated_at)
     VALUES ('cg-rollback-http', 'enqueued', '{"k":"v"}', 1, ?)`
  ).run(now());
  raw.prepare(`UPDATE deliveries SET status = 'done', processed_at = ? WHERE delivery_id = 'cg-rollback-http'`).run(oldDoneTs);
  const rbHttp = await worker.fetch(
    await makeSignedWebhookRequest('pull_request', 'cg-rollback-http', {
      action: 'opened',
      repository: { id: r1.id, name: r1.name },
      pull_request: { number: 21 },
    }),
    baseEnv
  );
  assert.equal(rbHttp.status, 202);
  assert.equal((await rbHttp.json() as { duplicate?: boolean }).duplicate, true);
  assert.deepEqual(
    { ...(raw.prepare(`SELECT state, payload_json, updated_at FROM delivery_outbox WHERE delivery_id = 'cg-rollback-http'`).get() as object) },
    { state: 'done', payload_json: null, updated_at: oldDoneTs }
  );

  // 4b. 旧版期间新增的 queued 行（无 outbox）-> 切回新版后可经同 ID 验签重投补齐并正常完成。
  await recordDelivery(db, {
    deliveryId: 'cg-rollback-queued',
    event: 'pull_request',
    action: 'synchronize',
    repository: r1.name,
    receivedAt: '2026-12-26T13:40:00.000Z',
  });
  const rbBackfill = await worker.fetch(
    await makeSignedWebhookRequest('pull_request', 'cg-rollback-queued', {
      action: 'synchronize',
      repository: { id: r1.id, name: r1.name },
      pull_request: { number: 21 },
    }),
    baseEnv
  );
  assert.equal(rbBackfill.status, 202);
  assert.equal(queued.length, 1);
  await worker.queue({ messages: [{ body: queued.shift(), ack: () => {}, retry: () => {} }] }, baseEnv);
  assert.equal(
    (raw.prepare(`SELECT status FROM deliveries WHERE delivery_id = 'cg-rollback-queued'`).get() as { status: string }).status,
    'done'
  );
});

async function setupGovernedPrFixture(
  fake: ReturnType<typeof makeFakeGitHub>,
  repoName: string,
  repoId: number,
  options: {
    issueNo?: number;
    prNo?: number;
    headSha?: string;
    draft?: boolean;
    withAutoReview?: boolean;
    autoReviewConclusion?: 'success' | 'failure';
    primaryRefText?: string;
    labels?: string[];
  } = {}
) {
  const repo = fake.ensureRepo(repoName, { id: repoId });
  if ((fake.rulesets.get(repoName) ?? []).length === 0) {
    fake.rulesets.set(repoName, [
      { ...desiredBaselineRuleset(), source_type: 'Repository', source: `${BRAND.orgName}/${repoName}` },
      { ...desiredGovChecksRuleset(ADMIN_APP_ID, REVIEWER_APP_ID), source_type: 'Repository', source: `${BRAND.orgName}/${repoName}` },
    ]);
  }
  const issueNo = options.issueNo ?? 10;
  const prNo = options.prNo ?? 11;
  const headSha = options.headSha ?? sha256Hex(`${repoName}#${prNo}`);
  const issueKey = `${repoName}#${issueNo}`;
  if (!fake.issueDetails.has(issueKey)) {
    fake.issueDetails.set(issueKey, {
      repositoryId: repo.id,
      number: issueNo,
      state: 'open',
      title: `治理任务 ${issueNo}`,
      body: '用于验证 Issue 依赖变化驱动的开放 PR 重评。\n\n- [ ] AC-1 依赖变化可驱动开放 PR 重评。\n',
      type: 'Task',
      labels: ['governance'],
      milestone: { number: 1, title: 'M1 依赖重评测试', state: 'open' },
      authorLogin: 'janssenkm',
    });
  }
  const refLine = options.primaryRefText ?? `Refs #${issueNo}`;
  const pr: PullRequestDetail = {
    number: prNo,
    state: 'open',
    draft: options.draft ?? false,
    title: `feat(core): 完成任务 ${prNo}`,
    body: `说明改动。\n\n${refLine}\n`,
    baseRef: 'main',
    baseSha: 'a'.repeat(64),
    headRef: `feat/${prNo}-dep`,
    headSha,
    authorLogin: 'janssenkm',
    labels: options.labels ?? [],
  };
  const existingPrs = fake.prs.get(repoName) ?? [];
  fake.prs.set(repoName, [...existingPrs, pr]);
  fake.prFiles.set(`${repoName}#${prNo}`, [{ filename: 'src/app.ts', status: 'modified' }]);
  fake.prCommits.set(`${repoName}#${prNo}`, [
    {
      sha: headSha,
      message: `feat(core): 完成任务 ${prNo}`,
      verified: true,
      authorName: 'Janssen',
      authorEmail: 'janssen@example.com',
      authorLogin: 'janssenkm',
      committerName: 'Janssen',
      committerEmail: 'janssen@example.com',
      committerLogin: 'janssenkm',
    },
  ]);
  fake.prComments.set(`${repoName}#${prNo}`, []);
  const reviewDigest = 'a'.repeat(64);
  if (options.withAutoReview !== false) {
    fake.checkRuns.set(`${repoName}@${headSha}`, [
      {
        name: BRAND.checkAutoReview,
        status: 'completed',
        conclusion: options.autoReviewConclusion ?? 'success',
        appId: REVIEWER_APP_ID,
        completedAt: '2026-12-26T10:00:00Z',
        outputSummary: `独立审查结论\n${formatAutoReviewDigestMarker(reviewDigest)}`,
      },
    ]);
  }
  return { repo, pr, headSha, reviewDigest };
}

test('Issue 依赖变化（#59 AC-1）：新增阻塞阻断、多阻塞部分解除仍阻断、最后解除重算恢复、草稿忽略、重复幂等与撤销/其他门禁保持', async () => {
  const { db } = createSqliteD1();
  const fake = makeFakeGitHub();
  const logs: string[] = [];
  const { repo, headSha, reviewDigest } = await setupGovernedPrFixture(fake, 'yantai-dep-main', 2101, {
    issueNo: 10,
    prNo: 11,
  });
  const draft = await setupGovernedPrFixture(fake, 'yantai-dep-main', 2101, {
    issueNo: 10,
    prNo: 12,
    draft: true,
  });
  fake.issueDetails.set(`${repo.name}#20`, {
    repositoryId: repo.id,
    number: 20,
    state: 'open',
    title: '前置阻塞单 20',
    body: '阻塞 10。',
    type: 'Task',
    labels: ['governance'],
  });
  fake.issueDetails.set(`${repo.name}#21`, {
    repositoryId: repo.id,
    number: 21,
    state: 'open',
    title: '前置阻塞单 21',
    body: '阻塞 10。',
    type: 'Task',
    labels: ['governance'],
  });

  const queued: unknown[] = [];
  const env = makeEnv(db, queued);
  const now = () => '2026-12-26T15:00:00.000Z';
  const worker = createGovernanceWorker({
    ghFactory: () => fake.gh,
    fetchImpl: makeNoopFetch(),
    now,
    logger: (_l, m) => logs.push(m),
  });

  const postWebhook = async (event: string, deliveryId: string, payload: Record<string, unknown>) => {
    const body = JSON.stringify(payload);
    const sig = 'sha256=' + (await computeHmacSha256Hex(WEBHOOK_SECRET, new TextEncoder().encode(body)));
    return worker.fetch(
      new Request('https://cf.example/gov/governance/github', {
        method: 'POST',
        headers: {
          'x-github-event': event,
          'x-github-delivery': deliveryId,
          'x-hub-signature-256': sig,
        },
        body,
      }),
      env
    );
  };

  const drainQueue = async () => {
    const msg = queued.shift();
    assert.ok(msg, '队列应收到消息');
    let acked = 0;
    await worker.queue({ messages: [{ body: msg, ack: () => { acked++; }, retry: () => {} }] }, env);
    assert.equal(acked, 1);
  };

  const lastGovCheck = (sha: string) =>
    (fake.checkRuns.get(`${repo.name}@${sha}`) ?? []).filter((r) => r.name === BRAND.checkGovernance).at(-1);

  // 0. 初始无阻塞 -> PR #11 进入 awaiting-human 并打 awaiting-approval 标签。
  const initRes = await processPullRequest(
    { db, gh: fake.gh, adminAppId: ADMIN_APP_ID, reviewerAppId: REVIEWER_APP_ID, now },
    repo.name,
    11
  );
  assert.equal(initRes.action, 'awaiting-human');
  assert.equal(lastGovCheck(headSha)?.conclusion, 'action_required');
  assert.ok((fake.prs.get(repo.name)?.find((p) => p.number === 11)?.labels ?? []).includes(BRAND.labelAwaitingApproval));

  // 1. 新增第一个阻塞 #20 -> issue_dependencies:blocked_by_added 阻断 PR #11，移除 awaiting-approval，忽略草稿 #12。
  fake.blockedBy.set(`${repo.name}#10`, [{ number: 20, state: 'open' }]);
  const add1Resp = await postWebhook('issue_dependencies', 'dep-add-20', {
    action: 'blocked_by_added',
    repository: { id: repo.id, name: repo.name, owner: { login: BRAND.orgName } },
    blocked_issue: { number: 10 },
    blocking_issue: { number: 20 },
  });
  assert.equal(add1Resp.status, 202);
  await drainQueue();
  assert.equal(lastGovCheck(headSha)?.conclusion, 'failure');
  assert.ok(lastGovCheck(headSha)?.outputSummary?.includes('open-blocker'));
  assert.ok(!(fake.prs.get(repo.name)?.find((p) => p.number === 11)?.labels ?? []).includes(BRAND.labelAwaitingApproval));
  assert.equal(lastGovCheck(draft.headSha), undefined);

  // 2. 重复投递同一 delivery_id -> HTTP 返回 duplicate，零新增检查写入。
  const checksBeforeDup = fake.actions.filter((a) => a.startsWith(`check:admin:${repo.name}:`)).length;
  const dupResp = await postWebhook('issue_dependencies', 'dep-add-20', {
    action: 'blocked_by_added',
    repository: { id: repo.id, name: repo.name, owner: { login: BRAND.orgName } },
    blocked_issue: { number: 10 },
    blocking_issue: { number: 20 },
  });
  assert.equal(dupResp.status, 202);
  assert.deepEqual(await dupResp.json(), { ok: true, duplicate: true });
  assert.equal(queued.length, 0);
  assert.equal(fake.actions.filter((a) => a.startsWith(`check:admin:${repo.name}:`)).length, checksBeforeDup);

  // 重复签名队列信封 -> 直接 ack，零新增检查写入。
  const dupEnvelope = await signQueueEnvelope(QUEUE_SECRET, {
    deliveryId: 'dep-add-20',
    event: 'issue_dependencies',
    action: 'blocked_by_added',
    repository: repo.name,
    repositoryId: repo.id,
    issueNumber: 10,
    receivedAt: now(),
  });
  let dupAcked = 0;
  await worker.queue({ messages: [{ body: dupEnvelope, ack: () => { dupAcked++; }, retry: () => {} }] }, env);
  assert.equal(dupAcked, 1);
  assert.equal(fake.actions.filter((a) => a.startsWith(`check:admin:${repo.name}:`)).length, checksBeforeDup);

  // 3. 多阻塞（#20 与 #21），先关闭 #20（仅解除其一）-> 仍阻断！
  fake.blockedBy.set(`${repo.name}#10`, [
    { number: 20, state: 'closed' },
    { number: 21, state: 'open' },
  ]);
  fake.blocking.set(`${repo.name}#20`, [{ owner: BRAND.orgName, repo: repo.name, number: 10, state: 'open' }]);
  const close20Resp = await postWebhook('issues', 'dep-close-20', {
    action: 'closed',
    repository: { id: repo.id, name: repo.name, owner: { login: BRAND.orgName } },
    issue: { number: 20 },
  });
  assert.equal(close20Resp.status, 202);
  await drainQueue();
  assert.equal(lastGovCheck(headSha)?.conclusion, 'failure');
  assert.ok(lastGovCheck(headSha)?.outputSummary?.includes('#21'));
  assert.ok(!(fake.prs.get(repo.name)?.find((p) => p.number === 11)?.labels ?? []).includes(BRAND.labelAwaitingApproval));

  // 4. 在阻塞解除前预先写入审批评论与撤销记录 -> 验证解除后单调撤销仍生效，绝不自动合并。
  const issueDigest = computeIssueDigest({
    title: '治理任务 10',
    body: '用于验证 Issue 依赖变化驱动的开放 PR 重评。\n\n- [ ] AC-1 依赖变化可驱动开放 PR 重评。\n',
    state: 'open',
    type: 'Task',
    labels: ['governance'],
  });
  const acceptanceDigest = computeAcceptanceDigest({
    repositoryId: repo.id,
    issueRepositoryId: repo.id,
    issueNumber: 10,
    prNumber: 11,
    baseSha: 'a'.repeat(64),
    headSha,
    protocolVersion: BRAND.checkProtocolVersion,
    issueDigest,
    autoReviewDigest: reviewDigest,
    closesIssue: false,
  });
  fake.prComments.set(`${repo.name}#11`, [
    {
      id: 7001,
      authorLogin: 'janssenkm',
      body: `/yantai approve ${acceptanceDigest.slice(0, 12)}`,
      createdAt: '2026-12-26T14:00:00.000Z',
      updatedAt: '2026-12-26T14:00:00.000Z',
    },
  ]);
  await recordRevocation(db, {
    repositoryId: repo.id,
    prNumber: 11,
    revokedAt: '2026-12-26T14:05:00.000Z',
    revokedBy: 'janssenkm',
    commentId: 7002,
  });

  // 5. 移除最后一个阻塞 #21 -> 重算恢复为 awaiting-human（保留 headSha 绑定与撤销拦截，未合并）。
  fake.blockedBy.set(`${repo.name}#10`, [{ number: 20, state: 'closed' }]);
  const rm21Resp = await postWebhook('issue_dependencies', 'dep-rm-21', {
    action: 'blocked_by_removed',
    repository: { id: repo.id, name: repo.name, owner: { login: BRAND.orgName } },
    blocked_issue: { number: 10 },
    blocking_issue: { number: 21 },
  });
  assert.equal(rm21Resp.status, 202);
  await drainQueue();
  assert.equal(lastGovCheck(headSha)?.conclusion, 'action_required');
  assert.ok((fake.prs.get(repo.name)?.find((p) => p.number === 11)?.labels ?? []).includes(BRAND.labelAwaitingApproval));
  assert.equal(fake.mergedShas.length, 0);

  // 6. 重开阻塞单 #21 -> 重新阻断；若同时缺少/失败 auto-review，再次关闭 #21 后仍被 auto-review 阻断（保留其他门禁）。
  fake.blockedBy.set(`${repo.name}#10`, [{ number: 21, state: 'open' }]);
  fake.blocking.set(`${repo.name}#21`, [{ owner: BRAND.orgName, repo: repo.name, number: 10, state: 'open' }]);
  const reopen21Resp = await postWebhook('issues', 'dep-reopen-21', {
    action: 'reopened',
    repository: { id: repo.id, name: repo.name, owner: { login: BRAND.orgName } },
    issue: { number: 21 },
  });
  assert.equal(reopen21Resp.status, 202);
  await drainQueue();
  assert.equal(lastGovCheck(headSha)?.conclusion, 'failure');

  fake.checkRuns.set(`${repo.name}@${headSha}`, [
    {
      name: BRAND.checkAutoReview,
      status: 'completed',
      conclusion: 'failure',
      appId: REVIEWER_APP_ID,
      completedAt: '2026-12-26T14:59:00Z',
      outputSummary: '审查未通过',
    },
  ]);
  fake.blockedBy.set(`${repo.name}#10`, [{ number: 21, state: 'closed' }]);
  const close21Resp = await postWebhook('issues', 'dep-close-21', {
    action: 'closed',
    repository: { id: repo.id, name: repo.name, owner: { login: BRAND.orgName } },
    issue: { number: 21 },
  });
  assert.equal(close21Resp.status, 202);
  await drainQueue();
  assert.equal(lastGovCheck(headSha)?.conclusion, 'failure');
  assert.ok(lastGovCheck(headSha)?.outputSummary?.includes('auto-review-failed'));
  assert.equal(lastGovCheck(draft.headSha), undefined);
  assert.equal(fake.mergedShas.length, 0);
});

test('Issue 依赖变化（#59 AC-2）：跨仓阻塞关系重评、listBlocking 网关契约与入口非目标载荷零写入过滤', async () => {
  // 1. 验证 createGitHubGateway.listBlocking 兼容 repository 对象、repository_url 回退、不可见条目保留、404 与 500。
  const pem = await generateEphemeralPkcs8Pem();
  const gwCreds: FourAppCredentials = {
    admin: { appId: ADMIN_APP_ID, installationId: 1, privateKeyPem: pem },
    writer: { appId: 103, installationId: 2, privateKeyPem: pem },
    reviewer: { appId: REVIEWER_APP_ID, installationId: 3, privateKeyPem: pem },
    merger: { appId: 104, installationId: 4, privateKeyPem: pem },
  };
  let nextStatus = 200;
  let nextBody: unknown = [
    { number: 10, state: 'open', repository: { name: 'yantai-b', owner: { login: BRAND.orgName } } },
    { number: 11, state: 'open', repository_url: `https://api.github.com/repos/${BRAND.orgName}/yantai-c` },
    { state: 'open' }, // 不可见条目必须保留在数组长度内以准确触发单页上限告警
  ];
  const gw = createGitHubGateway(gwCreds, {
    fetchImpl: async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/access_tokens')) {
        return new Response(JSON.stringify({ token: 'tok-admin' }), { status: 201 });
      }
      if (url.pathname === `/repos/${BRAND.orgName}/yantai-a/issues/1/dependencies/blocking`) {
        assert.equal(url.searchParams.get('page'), '1');
        assert.equal(url.searchParams.get('per_page'), '100');
        return new Response(JSON.stringify(nextBody), { status: nextStatus });
      }
      return new Response('unexpected', { status: 500 });
    },
  });
  const blockingRows = await gw.listBlocking!(BRAND.orgName, 'yantai-a', 1, 1, 100);
  assert.deepEqual(blockingRows, [
    { owner: BRAND.orgName, repo: 'yantai-b', number: 10, state: 'open', isPullRequest: false },
    { owner: BRAND.orgName, repo: 'yantai-c', number: 11, state: 'open', isPullRequest: false },
    { inaccessible: true },
  ]);
  nextStatus = 404;
  nextBody = { message: 'Not Found' };
  assert.deepEqual(await gw.listBlocking!(BRAND.orgName, 'yantai-a', 1, 1, 100), []);
  nextStatus = 500;
  await assert.rejects(() => gw.listBlocking!(BRAND.orgName, 'yantai-a', 1, 1, 100), /HTTP 500/);

  // 2. 跨仓阻塞：yantai-a#1 阻塞 yantai-b#10，关闭 yantai-a#1 后重评并恢复 yantai-b#11；重开 yantai-a#1 后重新阻断。
  const { db, raw } = createSqliteD1();
  const fake = makeFakeGitHub();
  const repoA = fake.ensureRepo('yantai-a', { id: 2201 });
  const prB = await setupGovernedPrFixture(fake, 'yantai-b', 2202, { issueNo: 10, prNo: 11 });
  fake.blockedBy.set('yantai-b#10', [{ number: 1, state: 'open' }]);
  fake.blocking.set('yantai-a#1', [{ owner: BRAND.orgName, repo: 'yantai-b', number: 10, state: 'open' }]);

  const queued: unknown[] = [];
  const env = makeEnv(db, queued);
  const worker = createGovernanceWorker({
    ghFactory: () => fake.gh,
    fetchImpl: makeNoopFetch(),
    now: () => '2026-12-26T15:10:00.000Z',
  });
  const ctx = { db, gh: fake.gh, adminAppId: ADMIN_APP_ID, reviewerAppId: REVIEWER_APP_ID };

  // 先确认 PR B 处于阻断态。
  assert.equal((await processPullRequest(ctx, 'yantai-b', 11)).action, 'blocked');

  // 关闭阻塞单 yantai-a#1 -> 反查 yantai-b#10 -> yantai-b#11 转为 awaiting-human。
  fake.blockedBy.set('yantai-b#10', [{ number: 1, state: 'closed' }]);
  const closeOutcome = await handleQueueEvent(ctx, {
    deliveryId: 'cross-close-1',
    event: 'issues',
    action: 'closed',
    repository: repoA.name,
    repositoryId: repoA.id,
    issueNumber: 1,
    receivedAt: '2026-12-26T15:10:00.000Z',
  });
  assert.equal(closeOutcome, 'dependency:reeval:yantai-b#11:awaiting-human');
  const lastB = (fake.checkRuns.get(`yantai-b@${prB.headSha}`) ?? [])
    .filter((r) => r.name === BRAND.checkGovernance)
    .at(-1);
  assert.equal(lastB?.conclusion, 'action_required');

  // 重开阻塞单 yantai-a#1 -> yantai-b#11 重新阻断。
  fake.blockedBy.set('yantai-b#10', [{ number: 1, state: 'open' }]);
  const reopenOutcome = await handleQueueEvent(ctx, {
    deliveryId: 'cross-reopen-1',
    event: 'issues',
    action: 'reopened',
    repository: repoA.name,
    repositoryId: repoA.id,
    issueNumber: 1,
    receivedAt: '2026-12-26T15:11:00.000Z',
  });
  assert.equal(reopenOutcome, 'dependency:reeval:yantai-b#11:blocked');

  // 3. 入口过滤非目标载荷（PR 伪造、跨组织、仓库不匹配、缺失 issue number）零入队、零 D1 写入。
  const ignoredPayloads = [
    {
      event: 'issues',
      payload: {
        action: 'closed',
        repository: { id: repoA.id, name: repoA.name, owner: { login: BRAND.orgName } },
        issue: { number: 5, pull_request: { url: 'https://api.github.com/pulls/5' } },
      },
    },
    {
      event: 'issues',
      payload: {
        action: 'closed',
        repository: { id: repoA.id, name: repoA.name, owner: { login: 'OtherOrg' } },
        issue: { number: 5 },
      },
    },
    {
      event: 'issue_dependencies',
      payload: {
        action: 'blocked_by_added',
        repository: { id: repoA.id, name: repoA.name, owner: { login: BRAND.orgName } },
        blocked_issue_repo: { name: 'yantai-other', owner: { login: BRAND.orgName } },
        blocked_issue: { number: 10 },
      },
    },
    {
      event: 'issue_dependencies',
      payload: {
        action: 'blocked_by_removed',
        repository: { id: repoA.id, name: repoA.name, owner: { login: BRAND.orgName } },
        blocked_issue: { number: 0 },
      },
    },
  ];
  for (let i = 0; i < ignoredPayloads.length; i++) {
    const item = ignoredPayloads[i];
    const body = JSON.stringify(item.payload);
    const sig = 'sha256=' + (await computeHmacSha256Hex(WEBHOOK_SECRET, new TextEncoder().encode(body)));
    const resp = await worker.fetch(
      new Request('https://cf.example/gov/governance/github', {
        method: 'POST',
        headers: {
          'x-github-event': item.event,
          'x-github-delivery': `dep-bad-${i}`,
          'x-hub-signature-256': sig,
        },
        body,
      }),
      env
    );
    assert.equal(resp.status, 200);
    assert.deepEqual(await resp.json(), { ok: true, ignored: true });
  }
  assert.equal(queued.length, 0);
  assert.equal((raw.prepare('SELECT COUNT(*) AS cnt FROM deliveries').get() as { cnt: number }).cnt, 0);
});

test('Issue 依赖变化（#59 AC-2）：大规模查询边界、租约忙延后、真实 50 次 subrequest 预算与 */15 巡检兜底', async () => {
  const { db } = createSqliteD1();
  const fake = makeFakeGitHub();
  const repo = fake.ensureRepo('yantai-scale', { id: 2301 });
  await setupGovernedPrFixture(fake, repo.name, repo.id, { issueNo: 10, prNo: 11 });
  await setupGovernedPrFixture(fake, repo.name, repo.id, { issueNo: 10, prNo: 12 });
  const pr13 = await setupGovernedPrFixture(fake, repo.name, repo.id, { issueNo: 10, prNo: 13 });
  fake.blockedBy.set(`${repo.name}#10`, [{ number: 99, state: 'open' }]);

  const logs: string[] = [];
  const env = makeEnv(db, []);
  const now = () => '2026-12-26T15:20:00.000Z';
  const worker = createGovernanceWorker({
    ghFactory: () => fake.gh,
    fetchImpl: makeNoopFetch(),
    now,
    logger: (_l, m) => logs.push(m),
  });

  // 1. 同一 Issue 关联 3 个开放 PR：
  //    a) 无真实计数器时按保守预估 + 46 次硬上限在 PR #11 后因 subrequest-budget 延后 #12/#13 并记录脱敏日志。
  const envMsg = await signQueueEnvelope(QUEUE_SECRET, {
    deliveryId: 'scale-3prs',
    event: 'issue_dependencies',
    action: 'blocked_by_added',
    repository: repo.name,
    repositoryId: repo.id,
    issueNumber: 10,
    receivedAt: now(),
  });
  let acked = 0;
  await worker.queue({ messages: [{ body: envMsg, ack: () => { acked++; }, retry: () => {} }] }, env);
  assert.equal(acked, 1);
  assert.equal(DEPENDENCY_MAX_PR_REEVALS_PER_EVENT, 2);
  assert.ok(logs.some((m) => m.includes('dependency_reeval_incomplete') && m.includes('subrequest-budget') && m.includes('fallback=cron:*/15')));
  assert.equal(
    (fake.checkRuns.get(`${repo.name}@${pr13.headSha}`) ?? []).filter((r) => r.name === BRAND.checkGovernance).length,
    0
  );

  //    b) 预算充足时仍受单次事件最多重评 2 个 PR（pr-eval-limit）硬边界约束，#13 延后。
  const prLimitOutcome = await handleQueueEvent(
    {
      db,
      gh: fake.gh,
      adminAppId: ADMIN_APP_ID,
      reviewerAppId: REVIEWER_APP_ID,
      now,
      getSubrequestCount: () => 0,
    },
    {
      deliveryId: 'scale-pr-limit',
      event: 'issue_dependencies',
      action: 'blocked_by_added',
      repository: repo.name,
      repositoryId: repo.id,
      issueNumber: 10,
      receivedAt: now(),
    }
  );
  assert.equal(
    prLimitOutcome,
    `dependency:partial:${repo.name}#11:blocked,${repo.name}#12:blocked|deferred=1|reasons=pr-eval-limit`
  );
  assert.equal(
    (fake.checkRuns.get(`${repo.name}@${pr13.headSha}`) ?? []).filter((r) => r.name === BRAND.checkGovernance).length,
    0
  );

  // */15 runPrSweepCron 兜底补扫被延后的 PR #13。
  const sweepResults = await runPrSweepCron({ db, gh: fake.gh, adminAppId: ADMIN_APP_ID, reviewerAppId: REVIEWER_APP_ID, now });
  assert.ok(sweepResults.includes(`${repo.name}#13:blocked`));

  // 2. open PR 单页达到 100 条且首页无匹配 -> 绝不误报 dependency:no-pr，显式返回 deferred 与原因。
  const hundredPrs: PullRequestDetail[] = Array.from({ length: DEPENDENCY_MAX_OPEN_PRS_PER_REPO }, (_, i) => ({
    number: 100 + i,
    state: 'open',
    draft: false,
    title: `feat(core): 无关变更 ${i}`,
    body: 'Refs #500\n',
    baseRef: 'main',
    baseSha: 'a'.repeat(64),
    headRef: `feat/u-${i}`,
    headSha: sha256Hex(`u-${i}`),
    authorLogin: 'janssenkm',
    labels: [],
  }));
  const scaleGh: GitHubGateway = {
    ...fake.gh,
    listOpenPullRequests: async () => hundredPrs,
  };
  const pageLimitOutcome = await handleQueueEvent(
    { db, gh: scaleGh, adminAppId: ADMIN_APP_ID, reviewerAppId: REVIEWER_APP_ID, now },
    {
      deliveryId: 'scale-100prs',
      event: 'issue_dependencies',
      action: 'blocked_by_added',
      repository: repo.name,
      repositoryId: repo.id,
      issueNumber: 10,
      receivedAt: now(),
    }
  );
  assert.equal(pageLimitOutcome, 'dependency:deferred:deferred=0|reasons=open-prs-page-limit');

  // 3. listBlocking 达 100 条且跨 >5 仓 -> 标记 blocking-limit-reached 与 target-repo-limit，最多仅扫描 5 仓。
  const scannedRepos: string[] = [];
  const manyBlocking = Array.from({ length: DEPENDENCY_MAX_BLOCKING_ISSUES }, (_, i) =>
    i === 99
      ? { inaccessible: true as const }
      : { owner: BRAND.orgName, repo: `yantai-t${i % 8}`, number: 1, state: 'open' }
  );
  const fanoutGh: GitHubGateway = {
    ...fake.gh,
    listBlocking: async () => manyBlocking,
    listOpenPullRequests: async (r) => {
      scannedRepos.push(r);
      return [];
    },
  };
  const fanoutOutcome = await handleQueueEvent(
    { db, gh: fanoutGh, adminAppId: ADMIN_APP_ID, reviewerAppId: REVIEWER_APP_ID, now },
    {
      deliveryId: 'scale-fanout',
      event: 'issues',
      action: 'closed',
      repository: repo.name,
      repositoryId: repo.id,
      issueNumber: 10,
      receivedAt: now(),
    }
  );
  assert.equal(scannedRepos.length, DEPENDENCY_MAX_TARGET_REPOS);
  assert.equal(scannedRepos[0], repo.name);
  assert.ok(fanoutOutcome.includes('blocking-limit-reached'));
  assert.ok(fanoutOutcome.includes('target-repo-limit'));

  // 4. 目标仓租约忙 -> 不抛错、不误报完成，返回 deferred 与 lease-busy。
  assert.equal(await acquireRepoLease(db, repo.name, 'other-holder', now()), true);
  try {
    const busyOutcome = await handleQueueEvent(
      { db, gh: fake.gh, adminAppId: ADMIN_APP_ID, reviewerAppId: REVIEWER_APP_ID, now },
      {
        deliveryId: 'scale-lease-busy',
        event: 'issue_dependencies',
        action: 'blocked_by_added',
        repository: repo.name,
        repositoryId: repo.id,
        issueNumber: 10,
        receivedAt: now(),
      }
    );
    assert.ok(busyOutcome.startsWith('dependency:deferred:') && busyOutcome.includes('reasons=lease-busy'));
  } finally {
    await releaseRepoLease(db, repo.name, 'other-holder');
  }

  // 5. 真实 createGitHubGateway HTTP 子请求计数验证：2 个 awaiting-human PR 在单次事件中严格低于 50 次 subrequest 上限。
  const budgetRepo = 'yantai-dep-budget';
  const budgetSha1 = sha256Hex('budget-pr-1');
  const budgetSha2 = sha256Hex('budget-pr-2');
  const reviewDigest = 'c'.repeat(64);
  const rulesetList = [
    { ...desiredBaselineRuleset(), id: 1, source_type: 'Repository', source: `${BRAND.orgName}/${budgetRepo}` },
    { ...desiredGovChecksRuleset(ADMIN_APP_ID, REVIEWER_APP_ID), id: 2, source_type: 'Repository', source: `${BRAND.orgName}/${budgetRepo}` },
  ];
  let fetchCount = 0;
  const budgetWorker = createGovernanceWorker({
    now,
    logger: (_l, m) => logs.push(m),
    fetchImpl: async (input, init = {}) => {
      fetchCount += 1;
      const url = new URL(String(input));
      const method = (init.method ?? 'GET').toUpperCase();
      if (url.pathname.endsWith('/access_tokens')) {
        return new Response(JSON.stringify({ token: 'tok-budget' }), { status: 201 });
      }
      if (url.pathname === `/repos/${BRAND.orgName}/${budgetRepo}`) {
        // 对齐真实 GitHub REST：GET /repos 不返回 object_format，触发 git/ref/heads/main 探测。
        return new Response(
          JSON.stringify({
            id: 2401,
            name: budgetRepo,
            owner: { login: BRAND.orgName },
            private: false,
            fork: false,
            archived: false,
            default_branch: 'main',
          }),
          { status: 200 }
        );
      }
      if (url.pathname === `/repos/${BRAND.orgName}/${budgetRepo}/git/ref/heads/main`) {
        return new Response(JSON.stringify({ object: { sha: 'a'.repeat(64) } }), { status: 200 });
      }
      if (url.pathname === `/repos/${BRAND.orgName}/${budgetRepo}/rulesets`) {
        // 对齐真实 GitHub REST：列表接口仅返回摘要（不含 conditions/rules），触发逐条回读详情。
        return new Response(JSON.stringify([{ id: 1 }, { id: 2 }]), { status: 200 });
      }
      if (url.pathname === `/repos/${BRAND.orgName}/${budgetRepo}/rulesets/1`) {
        return new Response(JSON.stringify(rulesetList[0]), { status: 200 });
      }
      if (url.pathname === `/repos/${BRAND.orgName}/${budgetRepo}/rulesets/2`) {
        return new Response(JSON.stringify(rulesetList[1]), { status: 200 });
      }
      if (url.pathname === `/repos/${BRAND.orgName}/${budgetRepo}/pulls`) {
        return new Response(
          JSON.stringify([
            {
              number: 11,
              state: 'open',
              draft: false,
              title: 'feat(core): 预算 PR 1',
              body: 'Refs #10\n',
              base: { ref: 'main', sha: 'a'.repeat(64) },
              head: { ref: 'feat/11', sha: budgetSha1 },
              user: { login: 'janssenkm' },
              labels: [],
            },
            {
              number: 12,
              state: 'open',
              draft: false,
              title: 'feat(core): 预算 PR 2',
              body: 'Refs #10\n',
              base: { ref: 'main', sha: 'a'.repeat(64) },
              head: { ref: 'feat/12', sha: budgetSha2 },
              user: { login: 'janssenkm' },
              labels: [],
            },
          ]),
          { status: 200 }
        );
      }
      if (url.pathname === `/repos/${BRAND.orgName}/${budgetRepo}/pulls/11`) {
        return new Response(
          JSON.stringify({
            number: 11,
            state: 'open',
            draft: false,
            title: 'feat(core): 预算 PR 1',
            body: 'Refs #10\n',
            base: { ref: 'main', sha: 'a'.repeat(64) },
            head: { ref: 'feat/11', sha: budgetSha1 },
            user: { login: 'janssenkm' },
            labels: [],
          }),
          { status: 200 }
        );
      }
      if (url.pathname === `/repos/${BRAND.orgName}/${budgetRepo}/pulls/11/files`) {
        return new Response(JSON.stringify([{ filename: 'src/a.ts', status: 'modified' }]), { status: 200 });
      }
      if (url.pathname === `/repos/${BRAND.orgName}/${budgetRepo}/pulls/11/commits`) {
        return new Response(
          JSON.stringify([
            {
              sha: budgetSha1,
              commit: {
                message: 'feat(core): 预算 PR 1',
                author: { name: 'J', email: 'j@example.com' },
                committer: { name: 'J', email: 'j@example.com' },
                verification: { verified: true },
              },
              author: { login: 'janssenkm' },
              committer: { login: 'janssenkm' },
            },
          ]),
          { status: 200 }
        );
      }
      if (url.pathname === `/repos/${BRAND.orgName}/${budgetRepo}/issues/10`) {
        return new Response(
          JSON.stringify({
            number: 10,
            state: 'open',
            title: '预算任务',
            body: '正文。\n\n- [ ] AC-1 完成预算测试。\n',
            type: { name: 'Task' },
            labels: [{ name: 'governance' }],
            milestone: { number: 1, title: 'M1 预算测试', state: 'open' },
            user: { login: 'janssenkm' },
          }),
          { status: 200 }
        );
      }
      if (url.pathname === `/repos/${BRAND.orgName}/${budgetRepo}/issues/10/dependencies/blocked_by`) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (url.pathname === `/repos/${BRAND.orgName}/${budgetRepo}/commits/${budgetSha1}/check-runs`) {
        return new Response(
          JSON.stringify({
            check_runs: [
              {
                name: BRAND.checkAutoReview,
                status: 'completed',
                conclusion: 'success',
                app: { id: REVIEWER_APP_ID },
                completed_at: '2026-12-26T15:00:00Z',
                output: { summary: formatAutoReviewDigestMarker(reviewDigest) },
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (url.pathname === `/repos/${BRAND.orgName}/${budgetRepo}/issues/11/comments`) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (method === 'POST' && url.pathname === `/repos/${BRAND.orgName}/${budgetRepo}/check-runs`) {
        return new Response(JSON.stringify({ id: 1 }), { status: 201 });
      }
      if (method === 'POST' && url.pathname === `/repos/${BRAND.orgName}/${budgetRepo}/issues/11/labels`) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      return new Response(`unexpected ${method} ${url.pathname}`, { status: 500 });
    },
  });
  const budgetPem = await generateEphemeralPkcs8Pem();
  const budgetEnv: WorkerEnv = {
    ...env,
    ADMIN_APP_ID: String(ADMIN_APP_ID),
    REVIEWER_APP_ID: String(REVIEWER_APP_ID),
    ADMIN_KEY: budgetPem,
    WRITER_KEY: budgetPem,
    REVIEWER_KEY: budgetPem,
    MERGER_KEY: budgetPem,
  };
  const budgetMsg = await signQueueEnvelope(QUEUE_SECRET, {
    deliveryId: 'scale-real-budget',
    event: 'issue_dependencies',
    action: 'blocked_by_removed',
    repository: budgetRepo,
    repositoryId: 2401,
    issueNumber: 10,
    receivedAt: now(),
  });
  let budgetAcked = 0;
  await budgetWorker.queue({ messages: [{ body: budgetMsg, ack: () => { budgetAcked++; }, retry: () => {} }] }, budgetEnv);
  assert.equal(budgetAcked, 1, `logs=${logs.join(' | ')}`);
  assert.ok(
    fetchCount <= DEPENDENCY_EVENT_SUBREQUEST_BUDGET && fetchCount < 50,
    `单次依赖事件实际 HTTP 子请求数应 <= ${DEPENDENCY_EVENT_SUBREQUEST_BUDGET} 且 < 50，实际为 ${fetchCount}`
  );
  assert.ok(
    logs.some((m) => m.includes('scale-real-budget') && m.includes('subrequest-budget') && m.includes('fallback=cron:*/15'))
  );
});

test('PR 巡检续跑游标与硬预算熔断（#59 复审）：跨页可达、半途中止续跑、单 PR 满预算跳过、删仓/空页复位与 fetch 46 次硬拦截', async () => {
  // 1. 验证 createGitHubGateway.listOrgRepos / listOpenPullRequests 支持分页与 sort=created&direction=asc。
  const pem = await generateEphemeralPkcs8Pem();
  const gwCreds: FourAppCredentials = {
    admin: { appId: ADMIN_APP_ID, installationId: 1, privateKeyPem: pem },
    writer: { appId: 103, installationId: 2, privateKeyPem: pem },
    reviewer: { appId: REVIEWER_APP_ID, installationId: 3, privateKeyPem: pem },
    merger: { appId: 104, installationId: 4, privateKeyPem: pem },
  };
  const seenUrls: string[] = [];
  const pageGw = createGitHubGateway(gwCreds, {
    fetchImpl: async (input) => {
      const url = new URL(String(input));
      seenUrls.push(url.pathname + url.search);
      if (url.pathname.endsWith('/access_tokens')) {
        return new Response(JSON.stringify({ token: 'tok-page' }), { status: 201 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    },
  });
  await pageGw.listOrgRepos(2, 100);
  await pageGw.listOpenPullRequests('yantai-p2', 2, 100);
  assert.ok(seenUrls.some((u) => u === `/orgs/${BRAND.orgName}/repos?per_page=100&page=2`));
  assert.ok(
    seenUrls.some(
      (u) => u === `/repos/${BRAND.orgName}/yantai-p2/pulls?state=open&sort=created&direction=asc&per_page=100&page=2`
    )
  );

  // 2. 目标 PR 位于第 2 页（第 1 页满 100 条草稿），runPrSweepCron 跨页到达并处理，完成后归零游标。
  const { db } = createSqliteD1();
  const fake = makeFakeGitHub();
  const repo = fake.ensureRepo('yantai-page2', { id: 3101 });
  const targetPr = await setupGovernedPrFixture(fake, repo.name, repo.id, { issueNo: 10, prNo: 101 });
  fake.blockedBy.set(`${repo.name}#10`, [{ number: 50, state: 'open' }]);
  const page1Drafts: PullRequestDetail[] = Array.from({ length: 100 }, (_, i) => ({
    number: i + 1,
    state: 'open',
    draft: true,
    title: `feat(core): 草稿 ${i + 1}`,
    body: 'Refs #10\n',
    baseRef: 'main',
    baseSha: 'a'.repeat(64),
    headRef: `feat/d-${i + 1}`,
    headSha: sha256Hex(`d-${i + 1}`),
    authorLogin: 'janssenkm',
    labels: [],
  }));
  const pagedGh: GitHubGateway = {
    ...fake.gh,
    listOrgRepos: async (page = 1) => (page === 1 ? [repo] : []),
    listOpenPullRequests: async (_r, page = 1) => {
      if (page === 1) return page1Drafts;
      if (page === 2) return [targetPr.pr];
      return [];
    },
  };
  const now = () => '2026-12-26T16:00:00.000Z';
  const p2Res = await runPrSweepCron({
    db,
    gh: pagedGh,
    adminAppId: ADMIN_APP_ID,
    reviewerAppId: REVIEWER_APP_ID,
    now,
  });
  assert.deepEqual(p2Res, [`${repo.name}#101:blocked`]);
  const resetCursor = await getSweepCursor(db, 'pr_sweep');
  assert.equal(resetCursor?.repoPage, 1);
  assert.equal(resetCursor?.repoName, null);
  assert.equal(resetCursor?.prPage, 1);
  assert.equal(resetCursor?.lastPrNumber, null);

  // 3. 首轮已处理 1 个 PR 后在第 2 个 PR 触及预算 -> 游标停在第 1 个 PR 之后，第 2 轮从第 2 个 PR 续跑完成并归零。
  const resumeRepo = fake.ensureRepo('yantai-resume', { id: 3102 });
  const rPr1 = await setupGovernedPrFixture(fake, resumeRepo.name, resumeRepo.id, { issueNo: 10, prNo: 1 });
  const rPr2 = await setupGovernedPrFixture(fake, resumeRepo.name, resumeRepo.id, { issueNo: 10, prNo: 2 });
  const rPr3 = await setupGovernedPrFixture(fake, resumeRepo.name, resumeRepo.id, { issueNo: 10, prNo: 3 });
  fake.blockedBy.set(`${resumeRepo.name}#10`, [{ number: 50, state: 'open' }]);
  const resumeLogs: string[] = [];
  let failPr2Once = true;
  const resumeGh: GitHubGateway = {
    ...fake.gh,
    listOrgRepos: async (page = 1) => (page === 1 ? [resumeRepo] : []),
    listOpenPullRequests: async (_r, page = 1) => (page === 1 ? [rPr1.pr, rPr2.pr, rPr3.pr] : []),
    getPullRequest: async (r, num) => {
      if (r === resumeRepo.name && num === 2 && failPr2Once) {
        failPr2Once = false;
        throw new SubrequestBudgetExceededError(46, 46);
      }
      return fake.gh.getPullRequest(r, num);
    },
  };
  const round1 = await runPrSweepCron({
    db,
    gh: resumeGh,
    adminAppId: ADMIN_APP_ID,
    reviewerAppId: REVIEWER_APP_ID,
    now,
    logger: (_l, m) => resumeLogs.push(m),
  });
  assert.deepEqual(round1, [`${resumeRepo.name}#1:blocked`]);
  const midCursor = await getSweepCursor(db, 'pr_sweep');
  assert.equal(midCursor?.repoName, resumeRepo.name);
  assert.equal(midCursor?.prPage, 1);
  assert.equal(midCursor?.lastPrNumber, 1);
  assert.ok(resumeLogs.some((m) => m.includes('pr_sweep_budget_paused') && m.includes('stage=mid-pr')));

  const round2 = await runPrSweepCron({
    db,
    gh: resumeGh,
    adminAppId: ADMIN_APP_ID,
    reviewerAppId: REVIEWER_APP_ID,
    now,
    logger: (_l, m) => resumeLogs.push(m),
  });
  assert.deepEqual(round2, [`${resumeRepo.name}#2:blocked`, `${resumeRepo.name}#3:blocked`]);
  assert.equal((await getSweepCursor(db, 'pr_sweep'))?.lastPrNumber, null);

  // 4. 单个超大 PR 在 processed === 0 且满预算下触及硬上限 -> 记录告警并跳过该 PR，不永久阻塞后续 PR。
  const skipLogs: string[] = [];
  const skipGh: GitHubGateway = {
    ...fake.gh,
    listOrgRepos: async (page = 1) => (page === 1 ? [resumeRepo] : []),
    listOpenPullRequests: async (_r, page = 1) => (page === 1 ? [rPr1.pr, rPr2.pr] : []),
    getPullRequest: async (r, num) => {
      if (r === resumeRepo.name && num === 1) {
        throw new SubrequestBudgetExceededError(46, 46);
      }
      return fake.gh.getPullRequest(r, num);
    },
  };
  const skipRound1 = await runPrSweepCron({
    db,
    gh: skipGh,
    adminAppId: ADMIN_APP_ID,
    reviewerAppId: REVIEWER_APP_ID,
    now,
    logger: (_l, m) => skipLogs.push(m),
  });
  assert.deepEqual(skipRound1, [`${resumeRepo.name}#1:budget-skipped`]);
  assert.ok(skipLogs.some((m) => m.includes('pr_sweep_single_pr_skipped_budget') && m.includes('pr=1')));
  assert.equal((await getSweepCursor(db, 'pr_sweep'))?.lastPrNumber, 1);

  const skipRound2 = await runPrSweepCron({
    db,
    gh: skipGh,
    adminAppId: ADMIN_APP_ID,
    reviewerAppId: REVIEWER_APP_ID,
    now,
    logger: (_l, m) => skipLogs.push(m),
  });
  assert.deepEqual(skipRound2, [`${resumeRepo.name}#2:blocked`]);

  // 5. 删仓 / 空第 2 页游标安全复位，不卡死巡检。
  const resetLogs: string[] = [];
  await upsertSweepCursor(db, {
    cursorKey: 'pr_sweep',
    repoPage: 1,
    repoName: 'yantai-deleted',
    prPage: 3,
    lastPrNumber: 42,
    updatedAt: now(),
  });
  const missingRes = await runPrSweepCron({
    db,
    gh: {
      ...fake.gh,
      listOrgRepos: async (page = 1) => (page === 1 ? [resumeRepo] : []),
      listOpenPullRequests: async () => [],
    },
    adminAppId: ADMIN_APP_ID,
    reviewerAppId: REVIEWER_APP_ID,
    now,
    logger: (_l, m) => resetLogs.push(m),
  });
  assert.deepEqual(missingRes, []);
  assert.ok(resetLogs.some((m) => m.includes('pr_sweep_cursor_repo_missing') && m.includes('yantai-deleted')));
  assert.equal((await getSweepCursor(db, 'pr_sweep'))?.repoName, null);

  await upsertSweepCursor(db, {
    cursorKey: 'pr_sweep',
    repoPage: 2,
    repoName: null,
    prPage: 1,
    lastPrNumber: null,
    updatedAt: now(),
  });
  await runPrSweepCron({
    db,
    gh: {
      ...fake.gh,
      listOrgRepos: async () => [],
    },
    adminAppId: ADMIN_APP_ID,
    reviewerAppId: REVIEWER_APP_ID,
    now,
  });
  assert.equal((await getSweepCursor(db, 'pr_sweep'))?.repoPage, 1);

  // 6. fetch 层硬拦截：真实 Worker 在 WORKER_SUBREQUEST_HARD_LIMIT (46) 处熔断，绝不发出第 47 次 fetch。
  assert.equal(WORKER_SUBREQUEST_HARD_LIMIT, 46);
  let actualFetchCalls = 0;
  const hardLogs: string[] = [];
  const hardEnv: WorkerEnv = {
    ...makeEnv(db, []),
    ADMIN_APP_ID: String(ADMIN_APP_ID),
    REVIEWER_APP_ID: String(REVIEWER_APP_ID),
    ADMIN_KEY: pem,
    WRITER_KEY: pem,
    REVIEWER_KEY: pem,
    MERGER_KEY: pem,
  };
  const hardWorker = createGovernanceWorker({
    now,
    logger: (_l, m) => hardLogs.push(m),
    fetchImpl: async (input) => {
      actualFetchCalls += 1;
      const url = new URL(String(input));
      if (url.pathname.endsWith('/access_tokens')) {
        return new Response(JSON.stringify({ token: 'tok-hard' }), { status: 201 });
      }
      if (url.pathname === `/repos/${BRAND.orgName}/yantai-hard`) {
        return new Response(
          JSON.stringify({
            id: 3201,
            name: 'yantai-hard',
            owner: { login: BRAND.orgName },
            private: false,
            fork: false,
            archived: false,
            default_branch: 'main',
            object_format: 'sha256',
          }),
          { status: 200 }
        );
      }
      if (url.pathname === `/repos/${BRAND.orgName}/yantai-hard/pulls`) {
        return new Response(
          JSON.stringify([
            {
              number: 1,
              state: 'open',
              draft: false,
              title: 'feat(core): 超大 PR',
              body: 'Refs #10\n',
              base: { ref: 'main', sha: 'a'.repeat(64) },
              head: { ref: 'feat/hard', sha: sha256Hex('hard') },
              user: { login: 'janssenkm' },
              labels: [],
            },
          ]),
          { status: 200 }
        );
      }
      if (url.pathname === `/repos/${BRAND.orgName}/yantai-hard/rulesets`) {
        // 模拟 45 条摘要规则集，迫使 getRulesets 触发硬上限熔断。
        return new Response(JSON.stringify(Array.from({ length: 45 }, (_, i) => ({ id: i + 1 }))), { status: 200 });
      }
      if (url.pathname.startsWith(`/repos/${BRAND.orgName}/yantai-hard/rulesets/`)) {
        return new Response(JSON.stringify({ id: 1, conditions: {}, rules: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ number: 1, state: 'open', draft: false, title: 'x', body: 'Refs #10\n', base: { ref: 'main', sha: 'a'.repeat(64) }, head: { ref: 'feat/hard', sha: sha256Hex('hard') }, user: { login: 'janssenkm' }, labels: [] }), { status: 200 });
    },
  });
  const hardMsg = await signQueueEnvelope(QUEUE_SECRET, {
    deliveryId: 'hard-limit-46',
    event: 'issue_dependencies',
    action: 'blocked_by_added',
    repository: 'yantai-hard',
    repositoryId: 3201,
    issueNumber: 10,
    receivedAt: now(),
  });
  let hardAcked = 0;
  await hardWorker.queue({ messages: [{ body: hardMsg, ack: () => { hardAcked++; }, retry: () => {} }] }, hardEnv);
  assert.equal(hardAcked, 1);
  assert.equal(actualFetchCalls, WORKER_SUBREQUEST_HARD_LIMIT);
  assert.ok(
    hardLogs.some(
      (m) => m.includes('hard-limit-46') && m.includes('subrequest-budget') && m.includes('fallback=cron:*/15')
    )
  );
});

test('PR 合并末段预算预留与共享预算干净度判定（#59 二次复审）：不足不合并、收尾中断告警、补偿占用时不误跳过正常 PR', async () => {
  const { db } = createSqliteD1();
  const fake = makeFakeGitHub();
  const now = () => '2026-12-26T17:00:00.000Z';
  await setAutomationControl(db, {
    controlKey: 'auto_merge_enabled',
    enabled: true,
    changedAt: now(),
    changedBy: 'janssenkm',
    reason: 'test',
  });

  // 1. P1(i)：合规且已授权的 Closes PR 在合并前剩余预算 < MERGE_FINALIZE_RESERVE 时，绝不发起合并并保持开放态。
  const mergeRepo = fake.ensureRepo('yantai-merge-guard', { id: 3301 });
  const mPr = await setupGovernedPrFixture(fake, mergeRepo.name, mergeRepo.id, {
    issueNo: 10,
    prNo: 11,
    primaryRefText: 'Closes #10',
  });
  const issueDigest = computeIssueDigest({
    title: '治理任务 10',
    body: '用于验证 Issue 依赖变化驱动的开放 PR 重评。\n\n- [ ] AC-1 依赖变化可驱动开放 PR 重评。\n',
    state: 'open',
    type: 'Task',
    labels: ['governance'],
  });
  const closeDigest = computeAcceptanceDigest({
    repositoryId: mergeRepo.id,
    issueRepositoryId: mergeRepo.id,
    issueNumber: 10,
    prNumber: 11,
    baseSha: 'a'.repeat(64),
    headSha: mPr.headSha,
    protocolVersion: BRAND.checkProtocolVersion,
    issueDigest,
    autoReviewDigest: mPr.reviewDigest,
    closesIssue: true,
  });
  fake.prComments.set(`${mergeRepo.name}#11`, [
    {
      id: 8001,
      authorLogin: 'janssenkm',
      body: `/yantai approve-close ${closeDigest.slice(0, 12)}`,
      createdAt: '2026-12-26T16:50:00.000Z',
      updatedAt: '2026-12-26T16:50:00.000Z',
    },
  ]);

  assert.equal(MERGE_FINALIZE_RESERVE, 8);
  await assert.rejects(
    () =>
      processPullRequest(
        {
          db,
          gh: fake.gh,
          adminAppId: ADMIN_APP_ID,
          reviewerAppId: REVIEWER_APP_ID,
          now,
          getSubrequestCount: () => WORKER_SUBREQUEST_HARD_LIMIT - (MERGE_FINALIZE_RESERVE - 1),
          subrequestHardLimit: WORKER_SUBREQUEST_HARD_LIMIT,
        },
        mergeRepo.name,
        11
      ),
    (err: unknown) => err instanceof SubrequestBudgetExceededError
  );
  assert.equal(fake.mergedShas.length, 0);
  assert.equal(fake.prs.get(mergeRepo.name)?.find((p) => p.number === 11)?.state, 'open');

  // 2. P1(ii)：合并已不可逆完成但关单阶段遭遇 SubrequestBudgetExceededError -> 输出高可见告警日志，不静默吞掉。
  const interruptLogs: string[] = [];
  const interruptGh: GitHubGateway = {
    ...fake.gh,
    closeIssue: async () => {
      throw new SubrequestBudgetExceededError(46, 46);
    },
  };
  const interruptedRes = await processPullRequest(
    {
      db,
      gh: interruptGh,
      adminAppId: ADMIN_APP_ID,
      reviewerAppId: REVIEWER_APP_ID,
      now,
      getSubrequestCount: () => 20,
      subrequestHardLimit: WORKER_SUBREQUEST_HARD_LIMIT,
      logger: (_l, m) => interruptLogs.push(m),
    },
    mergeRepo.name,
    11
  );
  assert.equal(interruptedRes.action, 'merged');
  assert.equal(fake.mergedShas.length, 1);
  assert.ok(
    interruptLogs.some(
      (m) =>
        m.includes('merge_finalize_budget_interrupted') &&
        m.includes(`repo=${mergeRepo.name}`) &&
        m.includes('pr=11') &&
        m.includes(`issue=${mergeRepo.name}#10`)
    )
  );

  // 3. P2：前置补偿消耗了部分预算（remaining >= 30 但 hasCleanBudget=false, sweepStartUsed=10）时，
  //    正常 PR 途中触及预算不得被误判跳过；游标必须停在该 PR 之前，下轮干净预算时成功处理。
  const sharedRepo = fake.ensureRepo('yantai-shared-budget', { id: 3302 });
  const sPr1 = await setupGovernedPrFixture(fake, sharedRepo.name, sharedRepo.id, { issueNo: 20, prNo: 1 });
  const sPr2 = await setupGovernedPrFixture(fake, sharedRepo.name, sharedRepo.id, { issueNo: 20, prNo: 2 });
  fake.blockedBy.set(`${sharedRepo.name}#20`, [{ number: 99, state: 'open' }]);
  const sharedLogs: string[] = [];
  let used = 10; // 模拟投递补偿已消耗 10 次（剩余 36 >= 30）
  let throwOnce = true;
  const sharedGh: GitHubGateway = {
    ...fake.gh,
    listOrgRepos: async (page = 1) => {
      used += 1;
      return page === 1 ? [sharedRepo] : [];
    },
    listOpenPullRequests: async (_r, page = 1) => {
      used += 1;
      return page === 1 ? [sPr1.pr, sPr2.pr] : [];
    },
    getPullRequest: async (r, num) => {
      if (r === sharedRepo.name && num === 1 && throwOnce) {
        throwOnce = false;
        throw new SubrequestBudgetExceededError(46, 46);
      }
      return fake.gh.getPullRequest(r, num);
    },
  };
  const degradedRes = await runPrSweepCron(
    {
      db,
      gh: sharedGh,
      adminAppId: ADMIN_APP_ID,
      reviewerAppId: REVIEWER_APP_ID,
      now,
      getSubrequestCount: () => used,
      subrequestHardLimit: WORKER_SUBREQUEST_HARD_LIMIT,
      logger: (_l, m) => sharedLogs.push(m),
    },
    { hasCleanBudget: false }
  );
  assert.deepEqual(degradedRes, []);
  assert.ok(!sharedLogs.some((m) => m.includes('pr_sweep_single_pr_skipped_budget')));
  assert.ok(sharedLogs.some((m) => m.includes('pr_sweep_budget_paused') && m.includes('clean_budget=false')));
  assert.equal((await getSweepCursor(db, 'pr_sweep'))?.lastPrNumber, null);

  // 下一轮干净预算（used = 0, hasCleanBudget = true）从 PR #1 正常完成全部两个 PR。
  used = 0;
  const cleanRes = await runPrSweepCron(
    {
      db,
      gh: sharedGh,
      adminAppId: ADMIN_APP_ID,
      reviewerAppId: REVIEWER_APP_ID,
      now,
      getSubrequestCount: () => used,
      subrequestHardLimit: WORKER_SUBREQUEST_HARD_LIMIT,
      logger: (_l, m) => sharedLogs.push(m),
    },
    { hasCleanBudget: true }
  );
  assert.deepEqual(cleanRes, [`${sharedRepo.name}#1:blocked`, `${sharedRepo.name}#2:blocked`]);
  assert.equal((await getSweepCursor(db, 'pr_sweep'))?.repoName, null);
});

test('消费仓建仓准入分类、预置内容保护、未知对象格式 SHA-1 试探隔离与 /yantai sync 空仓拒绝', async () => {
  const { db } = createSqliteD1();
  const fake = makeFakeGitHub();
  const ctx = { db, gh: fake.gh, adminAppId: ADMIN_APP_ID, reviewerAppId: REVIEWER_APP_ID };

  // 1. 熔断关闭属于可恢复失败（recoverable-failure）。
  const disabledRepo = fake.ensureRepo('yantai-adm-off', { objectFormat: 'empty' });
  fake.emptyRepos.add(disabledRepo.name);
  const offRes = await runEmptyRepoOnboarding(ctx, disabledRepo.name, 'adm-off', disabledRepo.id);
  assert.equal(offRes.action, 'disabled');
  assert.equal(offRes.admissionStatus, 'recoverable-failure');
  assert.equal(
    await handleQueueEvent(ctx, {
      deliveryId: 'adm-off-1',
      event: 'repository',
      action: 'created',
      repository: disabledRepo.name,
      repositoryId: disabledRepo.id,
      receivedAt: '2026-12-26T14:00:00Z',
    }),
    'onboarding:disabled:admission=recoverable-failure:D1 开关 onboarding_enabled 未开启'
  );
  assert.equal(await getOnboardingProgress(db, disabledRepo.id), null);

  await setAutomationControl(db, {
    controlKey: 'onboarding_enabled',
    enabled: true,
    changedAt: '2026-12-26T14:00:00Z',
    changedBy: 'janssenkm',
    reason: '启用建仓准入测试',
  });

  // 2. 未满足条件：私有仓、已知 SHA-1、unknown、fork、归档、非法仓名、非 main 默认分支。
  const notAdmittedCases: Array<[string, Partial<RepoDetails>, string, 'skipped' | 'manual-required']> = [
    ['yantai-adm-priv', { private: true }, '私有仓库', 'skipped'],
    ['yantai-adm-sha1', { objectFormat: 'sha1' }, 'sha1', 'skipped'],
    ['yantai-adm-unknown', { objectFormat: 'unknown' }, 'unknown', 'skipped'],
    ['yantai-adm-fork', { fork: true }, 'fork', 'skipped'],
    ['yantai-adm-arch', { archived: true }, '已归档', 'skipped'],
    ['bad-name-with-too-many', {}, '连字符', 'skipped'],
    ['yantai-adm-master', { defaultBranch: 'master', objectFormat: 'empty' }, 'main', 'manual-required'],
  ];
  for (const [name, overrides, expectedText, expectedAction] of notAdmittedCases) {
    const repo = fake.ensureRepo(name, overrides);
    if (overrides.objectFormat === 'empty') fake.emptyRepos.add(name);
    const res = await runEmptyRepoOnboarding(ctx, name, `adm-${name}`, repo.id);
    assert.equal(res.action, expectedAction, name);
    assert.equal(res.admissionStatus, 'not-admitted', name);
    assert.ok(res.reason?.includes(expectedText), `${name}: ${res.reason}`);
    assert.equal(res.reason?.includes('已完成'), false, `${name} 不得误报已完成`);
    assert.equal(await getOnboardingProgress(db, repo.id), null, name);
    const outcome = await handleQueueEvent(ctx, {
      deliveryId: `d-${name}`,
      event: 'repository',
      action: 'created',
      repository: name,
      repositoryId: repo.id,
      receivedAt: '2026-12-26T14:00:00Z',
    });
    assert.equal(outcome, `onboarding:${expectedAction}:admission=not-admitted:${res.reason}`);
  }
  assert.equal(fake.actions.length, 0);

  // 3. 预置 README.md / 许可证 / 其他文件的仓库：保护已有内容，绝不误报 M0 已完成，零写入。
  const readmeSha256 = fake.ensureRepo('yantai-adm-readme', { objectFormat: 'sha256' });
  fake.files.set('yantai-adm-readme', new Map([['README.md', '# 用户原有内容\n'], ['LICENSE', 'MIT\n']]));
  const readmeRes = await runEmptyRepoOnboarding(ctx, readmeSha256.name, 'adm-readme', readmeSha256.id);
  assert.equal(readmeRes.action, 'manual-required');
  assert.equal(readmeRes.admissionStatus, 'not-admitted');
  assert.equal(readmeRes.reason?.includes('已完成'), false);
  assert.equal(readmeRes.reason?.includes('未改动已有内容'), true);
  assert.equal(fake.files.get('yantai-adm-readme')?.get('README.md'), '# 用户原有内容\n');
  assert.equal(fake.files.get('yantai-adm-readme')?.get('LICENSE'), 'MIT\n');
  assert.equal(await getOnboardingProgress(db, readmeSha256.id), null);
  assert.equal(fake.actions.length, 0);

  const readmeSha1 = fake.ensureRepo('yantai-adm-rsha1', { objectFormat: 'sha1' });
  fake.files.set('yantai-adm-rsha1', new Map([['.gitignore', 'node_modules/\n']]));
  const readmeSha1Res = await runEmptyRepoOnboarding(ctx, readmeSha1.name, 'adm-rsha1', readmeSha1.id);
  assert.equal(readmeSha1Res.action, 'skipped');
  assert.equal(readmeSha1Res.admissionStatus, 'not-admitted');
  assert.ok(readmeSha1Res.reason?.includes('sha1'));
  assert.equal(readmeSha1Res.reason?.includes('已完成'), false);
  assert.equal(fake.files.get('yantai-adm-rsha1')?.get('.gitignore'), 'node_modules/\n');
  assert.equal(fake.actions.length, 0);

  // 3b. 同名已关闭 M0 里程碑但缺少可信接入进度：零写入且绝不误判为 onboarded。
  const fakeClosedM0 = fake.ensureRepo('yantai-adm-closedm0', { objectFormat: 'sha256' });
  fake.milestones.set(fakeClosedM0.name, [
    {
      number: 99,
      title: BRAND.m0Title,
      state: 'closed',
      description: '伪造或历史遗留里程碑',
      creatorLogin: 'alice',
    },
  ]);
  const closedM0Res = await runEmptyRepoOnboarding(ctx, fakeClosedM0.name, 'adm-closedm0', fakeClosedM0.id);
  assert.equal(closedM0Res.action, 'manual-required');
  assert.equal(closedM0Res.admissionStatus, 'not-admitted');
  assert.equal(closedM0Res.reason?.includes('未认定为已接入'), true);
  assert.equal(await getOnboardingProgress(db, fakeClosedM0.id), null);
  assert.equal(fake.actions.length, 0);
  const closedM0Outcome = await handleQueueEvent(ctx, {
    deliveryId: 'd-closedm0',
    event: 'repository',
    action: 'created',
    repository: fakeClosedM0.name,
    repositoryId: fakeClosedM0.id,
    receivedAt: '2026-12-26T14:00:00Z',
  });
  assert.equal(closedM0Outcome, `onboarding:manual-required:admission=not-admitted:${closedM0Res.reason}`);

  // 4. 无法事前确认对象格式的空仓试探提交返回 40 位 SHA-1：零规则集/标签/设置/里程碑/PR 遗留且 completed=0。
  const probeRepo = fake.ensureRepo('yantai-adm-probesha1', { objectFormat: 'empty' });
  fake.emptyRepos.add(probeRepo.name);
  let probeCommits = 0;
  let afterProbe = false;
  const probeGh: GitHubGateway = {
    ...fake.gh,
    getRepo: async (name) => {
      const r = await fake.gh.getRepo(name);
      return name === probeRepo.name && afterProbe ? { ...r, objectFormat: 'sha1' } : r;
    },
    createInitialRootCommit: async (name) => {
      assert.equal(name, probeRepo.name);
      probeCommits += 1;
      afterProbe = true;
      return '8'.repeat(40);
    },
  };
  const probeCtx = { ...ctx, gh: probeGh };
  const probeRes = await runEmptyRepoOnboarding(probeCtx, probeRepo.name, 'adm-probe-1', probeRepo.id);
  assert.equal(probeCommits, 1);
  assert.equal(probeRes.action, 'manual-required');
  assert.equal(probeRes.admissionStatus, 'not-admitted');
  assert.ok(probeRes.reason?.includes('sha1'));
  assert.equal(probeRes.reason?.includes('已完成'), false);
  assert.equal(fake.actions.length, 0);
  const probeProgress = await getOnboardingProgress(db, probeRepo.id);
  assert.deepEqual(
    { root_sha: probeProgress?.root_sha, completed: probeProgress?.completed },
    { root_sha: null, completed: 0 }
  );
  // 重投时 getRepo 通过 main 上 40 位提交识别为 sha1，直接跳过且零追加写入。
  const retryProbe = await runEmptyRepoOnboarding(probeCtx, probeRepo.name, 'adm-probe-2', probeRepo.id);
  assert.equal(retryProbe.action, 'skipped');
  assert.equal(retryProbe.admissionStatus, 'not-admitted');
  assert.ok(retryProbe.reason?.includes('sha1'));
  assert.equal(probeCommits, 1);
  assert.equal(fake.actions.length, 0);

  // 5. 试探提交返回非十六进制异常值：归类为 recoverable-failure 且 completed=0，零规则集/标签/设置。
  const malformedRepo = fake.ensureRepo('yantai-adm-badsha', { objectFormat: 'empty' });
  fake.emptyRepos.add(malformedRepo.name);
  const malformedRes = await runEmptyRepoOnboarding(
    { ...ctx, gh: { ...fake.gh, createInitialRootCommit: async () => '' } },
    malformedRepo.name,
    'adm-badsha',
    malformedRepo.id
  );
  assert.equal(malformedRes.action, 'manual-required');
  assert.equal(malformedRes.admissionStatus, 'recoverable-failure');
  assert.equal((await getOnboardingProgress(db, malformedRepo.id))?.completed, 0);
  assert.equal(fake.actions.length, 0);

  // 6. runEmptyRepoOnboarding 公开 SHA-256 空仓完整状态机：in-progress -> onboarded -> skipped(onboarded)。
  const okRepo = fake.ensureRepo('yantai-adm-ok', { objectFormat: 'empty' });
  fake.emptyRepos.add(okRepo.name);
  const okStep1 = await runEmptyRepoOnboarding(ctx, okRepo.name, 'adm-ok-1', okRepo.id);
  assert.equal(okStep1.action, 'finalizing');
  assert.equal(okStep1.admissionStatus, 'in-progress');
  const okStep2 = await runEmptyRepoOnboarding(ctx, okRepo.name, 'adm-ok-2', okRepo.id);
  assert.equal(okStep2.action, 'onboarded');
  assert.equal(okStep2.admissionStatus, 'onboarded');
  const okStep3 = await runEmptyRepoOnboarding(ctx, okRepo.name, 'adm-ok-3', okRepo.id);
  assert.equal(okStep3.action, 'skipped');
  assert.equal(okStep3.admissionStatus, 'onboarded');
  assert.equal(okStep3.reason, 'M0 接入已完成');

  // 7. runConsumerPatchSync 拒绝 empty 与 unknown 对象格式，零设置/标签/规则集写入。
  fake.actions.length = 0;
  const syncEmptyRepo = fake.ensureRepo('yantai-adm-sempty', { objectFormat: 'empty' });
  fake.emptyRepos.add(syncEmptyRepo.name);
  const syncEmpty = await runConsumerPatchSync(ctx, syncEmptyRepo.name, 'sync-empty');
  assert.equal(syncEmpty.action, 'skipped');
  assert.ok(syncEmpty.reason?.includes('sha256'));
  const syncUnknown = await runConsumerPatchSync(ctx, 'yantai-adm-unknown', 'sync-unknown');
  assert.equal(syncUnknown.action, 'skipped');
  assert.ok(syncUnknown.reason?.includes('unknown'));
  assert.equal(fake.actions.length, 0);
});

test('Issue #54 AC-1：并发模拟 M0、/yantai sync、PR 事件、评论指令与 check_run 按钮租约竞争不误记 done 或 ack', async () => {
  const { db, raw } = createSqliteD1();
  const fake = makeFakeGitHub();
  const repo = seedReadyPr(fake, 'yantai-lease-race', 61);
  const nowIso = '2026-12-26T15:00:00.000Z';
  const now = () => nowIso;
  const logs: string[] = [];
  const env = makeEnv(db, []);

  await setAutomationControl(db, {
    controlKey: 'onboarding_enabled',
    enabled: true,
    changedAt: nowIso,
    changedBy: 'test',
    reason: '启用 M0 以覆盖租约竞争',
  });
  assert.equal(await acquireRepoLease(db, repo.name, 'holder-external', nowIso, DEFAULT_REPO_LEASE_TTL_SECONDS), true);

  const worker = createGovernanceWorker({
    ghFactory: () => fake.gh,
    fetchImpl: makeNoopFetch(),
    now,
    logger: (_level, msg) => logs.push(msg),
  });

  const digest = 'a'.repeat(64);
  const cases = [
    {
      expectedOutcome: 'onboarding:lease-busy:admission=recoverable-failure',
      payload: {
        deliveryId: 'race-m0',
        event: 'repository',
        action: 'created',
        repository: repo.name,
        repositoryId: repo.id,
        receivedAt: nowIso,
      },
    },
    {
      expectedOutcome: 'sync:lease-busy',
      payload: {
        deliveryId: 'race-sync',
        event: 'issue_comment',
        action: 'created',
        repository: repo.name,
        repositoryId: repo.id,
        issueNumber: 1,
        commentId: 101,
        commentAuthor: 'janssenkm',
        commentBody: '/yantai sync',
        isPullRequestComment: false,
        receivedAt: nowIso,
      },
    },
    {
      expectedOutcome: 'pr:lease-busy',
      payload: {
        deliveryId: 'race-pr',
        event: 'pull_request',
        action: 'synchronize',
        repository: repo.name,
        repositoryId: repo.id,
        prNumber: 61,
        receivedAt: nowIso,
      },
    },
    {
      expectedOutcome: 'comment:approve:lease-busy',
      payload: {
        deliveryId: 'race-approve',
        event: 'issue_comment',
        action: 'created',
        repository: repo.name,
        repositoryId: repo.id,
        prNumber: 61,
        commentId: 102,
        commentAuthor: 'janssenkm',
        commentBody: `/yantai approve ${digest.slice(0, 12)}`,
        isPullRequestComment: true,
        receivedAt: nowIso,
      },
    },
    {
      expectedOutcome: 'comment:revoke:lease-busy',
      payload: {
        deliveryId: 'race-revoke',
        event: 'issue_comment',
        action: 'created',
        repository: repo.name,
        repositoryId: repo.id,
        prNumber: 61,
        commentId: 103,
        commentAuthor: 'janssenkm',
        commentBody: '/yantai revoke',
        commentCreatedAt: nowIso,
        isPullRequestComment: true,
        receivedAt: nowIso,
      },
    },
    {
      expectedOutcome: 'check-run:lease-busy',
      payload: {
        deliveryId: 'race-btn',
        event: 'check_run',
        action: 'requested_action',
        repository: repo.name,
        repositoryId: repo.id,
        prNumber: 61,
        actionActor: 'janssenkm',
        actionIdentifier: formatCheckRunActionId(false, digest),
        checkRunHeadSha: fake.prs.get(repo.name)![0].headSha,
        checkRunCompletedAt: '2026-12-26T14:59:55.000Z',
        checkRunName: BRAND.checkGovernance,
        checkRunAppId: ADMIN_APP_ID,
        receivedAt: nowIso,
      },
    },
  ];

  const actionsBefore = fake.actions.length;
  const results = await Promise.all(
    cases.map(async (c) => {
      const envelope = await signQueueEnvelope(QUEUE_SECRET, c.payload);
      let acked = false;
      let retried = false;
      let retryOpts: { delaySeconds?: number } | undefined;
      await worker.queue(
        {
          messages: [
            {
              body: envelope,
              ack: () => { acked = true; },
              retry: (opts) => { retried = true; retryOpts = opts; },
            },
          ],
        },
        env
      );
      return { deliveryId: c.payload.deliveryId, expectedOutcome: c.expectedOutcome, acked, retried, retryOpts };
    })
  );

  for (const res of results) {
    assert.equal(res.acked, false, `${res.deliveryId} 租约忙时不得 ack`);
    assert.equal(res.retried, true, `${res.deliveryId} 租约忙时必须 retry`);
    assert.deepEqual(res.retryOpts, { delaySeconds: DEFAULT_REPO_LEASE_TTL_SECONDS });
    const dRow = raw.prepare(`SELECT status, error_summary FROM deliveries WHERE delivery_id = ?`).get(res.deliveryId) as {
      status: string;
      error_summary: string;
    };
    assert.deepEqual({ ...dRow }, { status: 'queued', error_summary: res.expectedOutcome });
    const oRow = raw
      .prepare(`SELECT state, payload_json, next_retry_at, last_error FROM delivery_outbox WHERE delivery_id = ?`)
      .get(res.deliveryId) as {
      state: string;
      payload_json: string | null;
      next_retry_at: string;
      last_error: string;
    };
    assert.equal(oRow.state, 'enqueued');
    assert.ok(oRow.payload_json && oRow.payload_json.length > 0);
    assert.equal(oRow.next_retry_at, '2026-12-26T15:20:00.000Z');
    assert.equal(oRow.last_error, res.expectedOutcome);
  }

  // 租约竞争期间零远端写入，但 /yantai revoke 撤销账本保持 fail-closed 单调生效。
  assert.equal(fake.actions.length, actionsBefore);
  assert.equal(await getLatestRevocationAt(db, repo.id, 61), nowIso);
  assert.equal(logs.filter((m) => m.includes('delivery_lease_busy')).length, cases.length);

  // 相同 deliveryId 的并发执行不得互抢或误释放仓库租约（内部持有者附带单次 UUID）。
  await releaseRepoLease(db, repo.name, 'holder-external');
  let insideFirst = false;
  let releaseFirst!: () => void;
  const origGetRulesets = fake.gh.getRulesets.bind(fake.gh);
  let markFirstStarted!: () => void;
  const firstReady = new Promise<void>((resolve) => { markFirstStarted = resolve; });
  const blockingGh: GitHubGateway = {
    ...fake.gh,
    getRulesets: async (r) => {
      if (!insideFirst) {
        insideFirst = true;
        markFirstStarted();
        await new Promise<void>((done) => { releaseFirst = done; });
      }
      return origGetRulesets(r);
    },
  };
  const ctx = { db, gh: fake.gh, adminAppId: ADMIN_APP_ID, reviewerAppId: REVIEWER_APP_ID, now };
  const firstSyncPromise = runConsumerPatchSync({ ...ctx, gh: blockingGh }, repo.name, 'sync:same-id');
  await firstReady;
  const secondSync = await runConsumerPatchSync(ctx, repo.name, 'sync:same-id');
  const secondPr = await processPullRequest(ctx, repo.name, 61, undefined, {
    leaseHolder: 'sync:same-id',
    retryOnLeaseBusy: true,
  });
  assert.equal(secondSync.action, 'lease-busy');
  assert.equal(secondPr.action, 'lease-busy');
  releaseFirst();
  assert.notEqual((await firstSyncPromise).action, 'lease-busy');

  // requeueDeliveryProcessing 已被接管（fenced out）时不得覆盖胜出者状态。
  await recordDelivery(db, {
    deliveryId: 'race-fenced-out',
    event: 'issue_comment',
    action: 'created',
    repository: repo.name,
    receivedAt: nowIso,
  });
  raw.prepare(
    `INSERT INTO delivery_outbox (delivery_id, state, payload_json, attempt_count, claim_token, claim_expires_at, updated_at)
     VALUES ('race-fenced-out', 'processing', '{"k":"v"}', 1, 'winner-tok', '2026-12-26T15:05:00.000Z', ?)`
  ).run(nowIso);
  assert.equal(
    await requeueDeliveryProcessing(db, {
      deliveryId: 'race-fenced-out',
      claimToken: 'stale-tok',
      nowIso,
      outcome: 'sync:lease-busy',
      delaySeconds: DEFAULT_REPO_LEASE_TTL_SECONDS,
    }),
    false
  );
  assert.equal(
    (raw.prepare(`SELECT claim_token FROM delivery_outbox WHERE delivery_id = 'race-fenced-out'`).get() as { claim_token: string }).claim_token,
    'winner-tok'
  );
});

test('Issue #54 AC-2：租约释放继续、过期接管、重复递送幂等、重试耗尽升级与告警恢复', async () => {
  const { db, raw } = createSqliteD1();
  const fake = makeFakeGitHub();
  fake.ensureRepo(BRAND.govRepo);
  const repo = seedReadyPr(fake, 'yantai-lease-rec', 62);
  let clock = Date.parse('2026-12-26T16:00:00.000Z');
  const now = () => new Date(clock).toISOString();
  const logs: string[] = [];
  const queued: unknown[] = [];
  const env = makeEnv(db, queued);
  const ctx = { db, gh: fake.gh, adminAppId: ADMIN_APP_ID, reviewerAppId: REVIEWER_APP_ID, now };
  const worker = createGovernanceWorker({
    ghFactory: () => fake.gh,
    fetchImpl: makeNoopFetch(),
    now,
    logger: (_level, msg) => logs.push(msg),
  });

  // 1. 租约释放后 /yantai sync 继续执行并收敛至 done，重复递送幂等零副作用。
  assert.equal(await acquireRepoLease(db, repo.name, 'holder-sync-busy', now(), DEFAULT_REPO_LEASE_TTL_SECONDS), true);
  const syncEnv = await signQueueEnvelope(QUEUE_SECRET, {
    deliveryId: 'rec-sync-rel',
    event: 'issue_comment',
    action: 'created',
    repository: repo.name,
    repositoryId: repo.id,
    issueNumber: 1,
    commentId: 201,
    commentAuthor: 'janssenkm',
    commentBody: '/yantai sync',
    isPullRequestComment: false,
    receivedAt: now(),
  });
  let syncAck = false;
  let syncRetry = false;
  await worker.queue(
    { messages: [{ body: syncEnv, ack: () => { syncAck = true; }, retry: () => { syncRetry = true; } }] },
    env
  );
  assert.equal(syncAck, false);
  assert.equal(syncRetry, true);
  assert.equal(
    (raw.prepare(`SELECT status FROM deliveries WHERE delivery_id = 'rec-sync-rel'`).get() as { status: string }).status,
    'queued'
  );

  await releaseRepoLease(db, repo.name, 'holder-sync-busy');
  clock += 10_000;
  syncAck = false;
  syncRetry = false;
  await worker.queue(
    { messages: [{ body: syncEnv, ack: () => { syncAck = true; }, retry: () => { syncRetry = true; } }] },
    env
  );
  assert.equal(syncAck, true);
  assert.equal(syncRetry, false);
  assert.equal(
    (raw.prepare(`SELECT status FROM deliveries WHERE delivery_id = 'rec-sync-rel'`).get() as { status: string }).status,
    'done'
  );
  assert.deepEqual(
    { ...(raw.prepare(`SELECT state, payload_json FROM delivery_outbox WHERE delivery_id = 'rec-sync-rel'`).get() as object) },
    { state: 'done', payload_json: null }
  );

  // 重复递送保持幂等，零额外远端检查或 PR 写入。
  const actionsAfterSync = fake.actions.length;
  let dupAck = false;
  await worker.queue(
    { messages: [{ body: syncEnv, ack: () => { dupAck = true; }, retry: () => {} }] },
    env
  );
  assert.equal(dupAck, true);
  assert.equal(fake.actions.length, actionsAfterSync);

  // 2. 租约过期自动接管（不显式释放，推进至恰好到期时刻）。
  const leaseStart = now();
  assert.equal(await acquireRepoLease(db, repo.name, 'holder-expired', leaseStart, DEFAULT_REPO_LEASE_TTL_SECONDS), true);
  const prEnv = await signQueueEnvelope(QUEUE_SECRET, {
    deliveryId: 'rec-pr-exp',
    event: 'pull_request',
    action: 'synchronize',
    repository: repo.name,
    repositoryId: repo.id,
    prNumber: 62,
    receivedAt: leaseStart,
  });
  let prRetryOpts: { delaySeconds?: number } | undefined;
  await worker.queue(
    { messages: [{ body: prEnv, ack: () => {}, retry: (opts) => { prRetryOpts = opts; } }] },
    env
  );
  assert.deepEqual(prRetryOpts, { delaySeconds: DEFAULT_REPO_LEASE_TTL_SECONDS });

  clock += DEFAULT_REPO_LEASE_TTL_SECONDS * 1000;
  let prAck = false;
  await worker.queue(
    { messages: [{ body: prEnv, ack: () => { prAck = true; }, retry: () => {} }] },
    env
  );
  assert.equal(prAck, true);
  assert.deepEqual(
    { ...(raw.prepare(`SELECT status, error_summary FROM deliveries WHERE delivery_id = 'rec-pr-exp'`).get() as object) },
    { status: 'done', error_summary: 'pr:blocked' }
  );
  assert.equal(raw.prepare(`SELECT 1 FROM repository_leases WHERE repository = ?`).get(repo.name), undefined);

  // 3. 队列重投耗尽进入 DLQ 后，定时补偿可补发恢复至 done。
  const compReceived = now();
  const compPayload = {
    deliveryId: 'rec-sync-comp',
    event: 'issue_comment',
    action: 'created',
    repository: repo.name,
    repositoryId: repo.id,
    issueNumber: 1,
    commentId: 202,
    commentAuthor: 'janssenkm',
    commentBody: '/yantai sync',
    isPullRequestComment: false,
    receivedAt: compReceived,
  };
  await recordDelivery(db, {
    deliveryId: compPayload.deliveryId,
    event: compPayload.event,
    action: compPayload.action,
    repository: repo.name,
    receivedAt: compReceived,
  });
  const nextRetryAt = new Date(clock + 1200_000).toISOString();
  raw.prepare(
    `INSERT INTO delivery_outbox (delivery_id, state, payload_json, attempt_count, next_retry_at, updated_at, last_error)
     VALUES (?, 'enqueued', ?, 1, ?, ?, 'sync:lease-busy')`
  ).run(compPayload.deliveryId, JSON.stringify(compPayload), nextRetryAt, compReceived);

  // 延迟窗口内不得提前补发或升级。
  const earlyComp = await runDeliveryCompensationCron(ctx, env, { now, logger: (_l, m) => logs.push(m) });
  assert.equal(earlyComp.enqueued, 0);
  assert.equal(earlyComp.escalated.length, 0);

  // 窗口过期后补发并消费至 done。
  clock += 1200_000;
  const dueComp = await runDeliveryCompensationCron(ctx, env, { now, logger: (_l, m) => logs.push(m) });
  assert.equal(dueComp.enqueued, 1);
  assert.equal(queued.length, 1);
  await worker.queue({ messages: [{ body: queued.shift(), ack: () => {}, retry: () => {} }] }, env);
  assert.equal(
    (raw.prepare(`SELECT status FROM deliveries WHERE delivery_id = 'rec-sync-comp'`).get() as { status: string }).status,
    'done'
  );

  // 4. 租约冲突重试耗尽（attempt_count=5 且过延迟窗口）进入 manual_required、打标 lease_busy_exhausted 并幂等告警，
  //    清除租约后可通过同 ID 验签重投恢复至 done。
  const exhReceived = now();
  const exhId = 'rec-sync-exhausted';
  await recordDelivery(db, {
    deliveryId: exhId,
    event: 'issue_comment',
    action: 'created',
    repository: repo.name,
    receivedAt: exhReceived,
  });
  const exhNextRetry = new Date(clock + 1200_000).toISOString();
  raw.prepare(
    `INSERT INTO delivery_outbox (delivery_id, state, payload_json, attempt_count, next_retry_at, updated_at, last_error)
     VALUES (?, 'enqueued', ?, 5, ?, ?, 'sync:lease-busy')`
  ).run(
    exhId,
    JSON.stringify({
      deliveryId: exhId,
      event: 'issue_comment',
      action: 'created',
      repository: repo.name,
      repositoryId: repo.id,
      issueNumber: 1,
      commentId: 203,
      commentAuthor: 'janssenkm',
      commentBody: '/yantai sync',
      isPullRequestComment: false,
      receivedAt: exhReceived,
    }),
    exhNextRetry,
    exhReceived
  );

  // 窗口内不得误升级。
  const exhEarly = await runDeliveryCompensationCron(ctx, env, { now, logger: (_l, m) => logs.push(m) });
  assert.equal(exhEarly.escalated.some((e) => e.deliveryId === exhId), false);

  // 过窗口升级并幂等建告警单。
  clock += 1200_000;
  const exhComp = await runDeliveryCompensationCron(ctx, env, { now, logger: (_l, m) => logs.push(m) });
  const escalated = exhComp.escalated.find((e) => e.deliveryId === exhId);
  assert.ok(escalated);
  assert.equal(escalated.reason, 'enqueue_retries_exhausted');
  assert.equal(escalated.detail, 'lease_busy_exhausted');
  assert.deepEqual(
    { ...(raw.prepare(`SELECT state, payload_json, last_error FROM delivery_outbox WHERE delivery_id = ?`).get(exhId) as object) },
    { state: 'manual_required', payload_json: null, last_error: 'enqueue_retries_exhausted:lease_busy_exhausted' }
  );
  assert.deepEqual(
    { ...(raw.prepare(`SELECT status, error_summary FROM deliveries WHERE delivery_id = ?`).get(exhId) as object) },
    { status: 'failed', error_summary: 'manual_required:enqueue_retries_exhausted:lease_busy_exhausted' }
  );
  assert.ok(logs.some((m) => m.includes('delivery_manual_required') && m.includes('detail=lease_busy_exhausted') && m.includes(exhId)));
  const alerts1 = (fake.issues.get(BRAND.govRepo) ?? []).filter((i) => i.title === `[投递异常] YantaiApp/${repo.name}`);
  assert.equal(alerts1.length, 1);

  // 二次巡检严守告警幂等。
  await runDeliveryCompensationCron(ctx, env, { now, logger: (_l, m) => logs.push(m) });
  const alerts2 = (fake.issues.get(BRAND.govRepo) ?? []).filter((i) => i.title === `[投递异常] YantaiApp/${repo.name}`);
  assert.equal(alerts2.length, 1);

  // 同 ID 验签重投可恢复 manual_required(enqueue_retries_exhausted:lease_busy_exhausted) 至 done。
  const redeliveryReq = await makeSignedWebhookRequest('issue_comment', exhId, {
    action: 'created',
    repository: { id: repo.id, name: repo.name },
    issue: { number: 1 },
    comment: { id: 203, body: '/yantai sync', user: { login: 'janssenkm' } },
  });
  const redeliverResp = await worker.fetch(redeliveryReq, env);
  assert.equal(redeliverResp.status, 202);
  assert.equal(queued.length, 1);
  await worker.queue({ messages: [{ body: queued.shift(), ack: () => {}, retry: () => {} }] }, env);
  assert.equal(
    (raw.prepare(`SELECT status FROM deliveries WHERE delivery_id = ?`).get(exhId) as { status: string }).status,
    'done'
  );
});

test('Issue #54 AC-3：普通 skipped、成功与永久失败分支语义保持兼容', async () => {
  assert.equal(isLeaseBusyOutcome('onboarding:lease-busy'), true);
  assert.equal(isLeaseBusyOutcome('sync:lease-busy'), true);
  assert.equal(isLeaseBusyOutcome('pr:lease-busy'), true);
  assert.equal(isLeaseBusyOutcome('comment:approve:lease-busy'), true);
  assert.equal(isLeaseBusyOutcome('comment:approve-close:lease-busy'), true);
  assert.equal(isLeaseBusyOutcome('comment:revoke:lease-busy'), true);
  assert.equal(isLeaseBusyOutcome('check-run:lease-busy'), true);
  assert.equal(isLeaseBusyOutcome('onboarding:skipped'), false);
  assert.equal(isLeaseBusyOutcome('sync:skipped'), false);
  assert.equal(isLeaseBusyOutcome('pr:skipped'), false);
  assert.equal(isLeaseBusyOutcome('onboarding:manual-required:lease-busy'), false);
  assert.equal(isLeaseBusyOutcome('pr:blocked'), false);

  const { db, raw } = createSqliteD1();
  const fake = makeFakeGitHub();
  fake.ensureRepo(BRAND.govRepo);
  const priv = fake.ensureRepo('yantai-priv', { private: true });
  const pub = seedReadyPr(fake, 'yantai-compat', 63);
  fake.prs.get(pub.name)!.push({
    number: 64,
    state: 'closed',
    draft: false,
    title: 'fix(core): 已关闭 PR',
    body: '说明。\n\nRefs #1\n',
    baseRef: 'main',
    baseSha: BASE_SHA,
    headRef: 'fix/64-closed',
    headSha: '8'.repeat(64),
    authorLogin: 'alice',
    labels: [],
  });
  let clock = Date.parse('2026-12-26T17:00:00.000Z');
  const now = () => new Date(clock).toISOString();
  const env = makeEnv(db, []);
  const ctx = { db, gh: fake.gh, adminAppId: ADMIN_APP_ID, reviewerAppId: REVIEWER_APP_ID, now };
  const worker = createGovernanceWorker({
    ghFactory: () => fake.gh,
    fetchImpl: makeNoopFetch(),
    now,
    logger: () => {},
  });

  // 普通 skipped 分支一律立即完成并 ack，不得误走租约重试。
  const skipCases = [
    {
      deliveryId: 'ac3-skip-m0',
      event: 'repository',
      action: 'created',
      repository: priv.name,
      repositoryId: priv.id,
      receivedAt: now(),
      expected: 'onboarding:skipped:admission=not-admitted:跳过私有仓库',
    },
    {
      deliveryId: 'ac3-skip-sync',
      event: 'issue_comment',
      action: 'created',
      repository: priv.name,
      repositoryId: priv.id,
      issueNumber: 1,
      commentId: 301,
      commentAuthor: 'janssenkm',
      commentBody: '/yantai sync',
      isPullRequestComment: false,
      receivedAt: now(),
      expected: 'sync:skipped',
    },
    {
      deliveryId: 'ac3-skip-pr',
      event: 'pull_request',
      action: 'synchronize',
      repository: pub.name,
      repositoryId: pub.id,
      prNumber: 64,
      receivedAt: now(),
      expected: 'pr:skipped',
    },
  ];
  for (const c of skipCases) {
    const { expected, ...payload } = c;
    const envelope = await signQueueEnvelope(QUEUE_SECRET, payload);
    let acked = false;
    let retried = false;
    await worker.queue(
      { messages: [{ body: envelope, ack: () => { acked = true; }, retry: () => { retried = true; } }] },
      env
    );
    assert.equal(acked, true, `${c.deliveryId} 普通 skipped 必须 ack`);
    assert.equal(retried, false);
    assert.deepEqual(
      { ...(raw.prepare(`SELECT status, error_summary FROM deliveries WHERE delivery_id = ?`).get(c.deliveryId) as object) },
      { status: 'done', error_summary: expected }
    );
  }

  // 正常成功分支。
  const okEnv = await signQueueEnvelope(QUEUE_SECRET, {
    deliveryId: 'ac3-ok-pr',
    event: 'pull_request',
    action: 'synchronize',
    repository: pub.name,
    repositoryId: pub.id,
    prNumber: 63,
    receivedAt: now(),
  });
  let okAck = false;
  await worker.queue({ messages: [{ body: okEnv, ack: () => { okAck = true; }, retry: () => {} }] }, env);
  assert.equal(okAck, true);
  assert.deepEqual(
    { ...(raw.prepare(`SELECT status, error_summary FROM deliveries WHERE delivery_id = 'ac3-ok-pr'`).get() as object) },
    { status: 'done', error_summary: 'pr:blocked' }
  );

  // 未预期异常（永久/瞬时故障）仍走 failDeliveryProcessing + 无延迟 retry，并在 30 分钟后升级为 consumer_failed_exhausted。
  const origGetRepo = fake.gh.getRepo.bind(fake.gh);
  const failingGh: GitHubGateway = {
    ...fake.gh,
    getRepo: async (name) => {
      if (name === pub.name) throw new Error('github 500 boom');
      return origGetRepo(name);
    },
  };
  const failingWorker = createGovernanceWorker({
    ghFactory: () => failingGh,
    fetchImpl: makeNoopFetch(),
    now,
    logger: () => {},
  });
  const failEnv = await signQueueEnvelope(QUEUE_SECRET, {
    deliveryId: 'ac3-perm-fail',
    event: 'pull_request',
    action: 'synchronize',
    repository: pub.name,
    repositoryId: pub.id,
    prNumber: 63,
    receivedAt: now(),
  });
  let failAck = false;
  let failRetry = false;
  let failRetryOpts: { delaySeconds?: number } | undefined;
  await failingWorker.queue(
    {
      messages: [
        {
          body: failEnv,
          ack: () => { failAck = true; },
          retry: (opts) => { failRetry = true; failRetryOpts = opts; },
        },
      ],
    },
    env
  );
  assert.equal(failAck, false);
  assert.equal(failRetry, true);
  assert.equal(failRetryOpts, undefined);
  assert.equal(
    (raw.prepare(`SELECT status FROM deliveries WHERE delivery_id = 'ac3-perm-fail'`).get() as { status: string }).status,
    'failed'
  );
  assert.equal(
    (raw.prepare(`SELECT state FROM delivery_outbox WHERE delivery_id = 'ac3-perm-fail'`).get() as { state: string }).state,
    'failed'
  );

  clock += 1800_000;
  const failComp = await runDeliveryCompensationCron(ctx, env, { now, logger: () => {} });
  const failEsc = failComp.escalated.find((e) => e.deliveryId === 'ac3-perm-fail');
  assert.ok(failEsc);
  assert.equal(failEsc.reason, 'consumer_failed_exhausted');

  // 非租约竞争的重试耗尽仍保持 detail = compensation_exhausted。
  await recordDelivery(db, {
    deliveryId: 'ac3-non-lease-exh',
    event: 'pull_request',
    action: 'opened',
    repository: pub.name,
    receivedAt: now(),
  });
  raw.prepare(
    `INSERT INTO delivery_outbox (delivery_id, state, payload_json, attempt_count, next_retry_at, updated_at, last_error)
     VALUES ('ac3-non-lease-exh', 'enqueued', '{"k":"v"}', 5, ?, ?, 'enqueue_failed:network')`
  ).run(new Date(clock - 1000).toISOString(), now());
  const nonLeaseComp = await runDeliveryCompensationCron(ctx, env, { now, logger: () => {} });
  const nonLeaseEsc = nonLeaseComp.escalated.find((e) => e.deliveryId === 'ac3-non-lease-exh');
  assert.ok(nonLeaseEsc);
  assert.equal(nonLeaseEsc.reason, 'enqueue_retries_exhausted');
  assert.equal(nonLeaseEsc.detail, 'compensation_exhausted');
});

test('Issue #54 P2 回归：旧持有者暂停跨越租约过期并被新任务接管后，恢复执行不得重复写入或误释放新租约', async () => {
  const { db } = createSqliteD1();
  const fake = makeFakeGitHub();
  const repo = fake.ensureRepo('yantai-stale-holder');
  fake.rulesets.set(repo.name, [
    { ...desiredBaselineRuleset(), source_type: 'Repository', source: `${BRAND.orgName}/${repo.name}` },
    { ...desiredGovChecksRuleset(ADMIN_APP_ID, REVIEWER_APP_ID), source_type: 'Repository', source: `${BRAND.orgName}/${repo.name}` },
  ]);
  fake.prs.set(repo.name, [
    {
      number: 71,
      state: 'open',
      draft: false,
      title: 'fix(core): 旧持有者失约防护',
      body: '说明。\n\nRefs #1\n',
      baseRef: 'main',
      baseSha: BASE_SHA,
      headRef: 'fix/71-stale-holder',
      headSha: '9'.repeat(64),
      authorLogin: 'alice',
      labels: [],
    },
  ]);

  let clock = Date.parse('2026-12-26T18:00:00.000Z');
  const now = () => new Date(clock).toISOString();

  // verifyRepoLease 严格边界：有效期内 true，恰好到期或持有者不匹配 false。
  assert.equal(await acquireRepoLease(db, repo.name, 'chk-holder', now(), 60), true);
  assert.equal(await verifyRepoLease(db, repo.name, 'chk-holder', now()), true);
  assert.equal(await verifyRepoLease(db, repo.name, 'other-holder', now()), false);
  assert.equal(await verifyRepoLease(db, repo.name, 'chk-holder', new Date(clock + 60_000).toISOString()), false);
  await releaseRepoLease(db, repo.name, 'chk-holder');

  // 1. runConsumerPatchSync：任务 1 在读取 rulesets 后暂停；租约过期后任务 2 接管完成 M0.1 建单/建 PR；
  //    任务 3 持有新租约期间任务 1 恢复执行，必须立即返回 lease-busy 且零重复写入、不释放任务 3 的租约。
  let paused = false;
  let markPaused!: () => void;
  const task1Paused = new Promise<void>((resolve) => { markPaused = resolve; });
  let resumeTask1!: () => void;
  const origGetRulesets = fake.gh.getRulesets.bind(fake.gh);
  const pausingGh: GitHubGateway = {
    ...fake.gh,
    getRulesets: async (r) => {
      const res = await origGetRulesets(r);
      if (!paused) {
        paused = true;
        markPaused();
        await new Promise<void>((done) => { resumeTask1 = done; });
      }
      return res;
    },
  };
  const baseCtx = { db, gh: fake.gh, adminAppId: ADMIN_APP_ID, reviewerAppId: REVIEWER_APP_ID, now };
  const task1Promise = runConsumerPatchSync({ ...baseCtx, gh: pausingGh }, repo.name, 'sync:old');
  await task1Paused;

  // 推进至租约恰好过期，任务 2 接管并完成创建单一 M0.1 里程碑、补丁单与 PR。
  clock += DEFAULT_REPO_LEASE_TTL_SECONDS * 1000;
  const task2Res = await runConsumerPatchSync(baseCtx, repo.name, 'sync:new');
  assert.equal(task2Res.action, 'patch-pr-opened');
  const milestonesAfterTask2 = (fake.milestones.get(repo.name) ?? []).length;
  const issuesAfterTask2 = (fake.issues.get(repo.name) ?? []).length;
  const prsAfterTask2 = (fake.prs.get(repo.name) ?? []).length;
  const actionsAfterTask2 = fake.actions.length;
  assert.equal(milestonesAfterTask2, 1);
  assert.equal(issuesAfterTask2, 1);
  assert.equal(prsAfterTask2, 2); // 原有 #71 + 新建 M0.1 补丁 PR

  // 任务 3 持有活动新租约，验证任务 1 退出 finally 时不得误释放任务 3 的租约。
  assert.equal(await acquireRepoLease(db, repo.name, 'holder-active-3', now(), DEFAULT_REPO_LEASE_TTL_SECONDS), true);
  resumeTask1();
  const task1Res = await task1Promise;
  assert.equal(task1Res.action, 'lease-busy');
  assert.equal((fake.milestones.get(repo.name) ?? []).length, milestonesAfterTask2);
  assert.equal((fake.issues.get(repo.name) ?? []).length, issuesAfterTask2);
  assert.equal((fake.prs.get(repo.name) ?? []).length, prsAfterTask2);
  assert.equal(fake.actions.length, actionsAfterTask2);
  assert.equal(await verifyRepoLease(db, repo.name, 'holder-active-3', now()), true);
  await releaseRepoLease(db, repo.name, 'holder-active-3');

  // 2. processPullRequest：任务 A 在读取检查期间暂停并失去租约，恢复后不得发布 Check Run 或误释放新租约。
  let prPaused = false;
  let markPrPaused!: () => void;
  const prTaskPaused = new Promise<void>((resolve) => { markPrPaused = resolve; });
  let resumePrTask!: () => void;
  const pausingPrGh: GitHubGateway = {
    ...fake.gh,
    getRulesets: async (r) => {
      const res = await origGetRulesets(r);
      if (!prPaused) {
        prPaused = true;
        markPrPaused();
        await new Promise<void>((done) => { resumePrTask = done; });
      }
      return res;
    },
  };
  const checksBefore = fake.actions.filter((a) => a.startsWith('check:')).length;
  const prTaskPromise = processPullRequest({ ...baseCtx, gh: pausingPrGh }, repo.name, 71, undefined, {
    leaseHolder: 'delivery:pr-old',
    retryOnLeaseBusy: true,
  });
  await prTaskPaused;

  clock += DEFAULT_REPO_LEASE_TTL_SECONDS * 1000;
  assert.equal(await acquireRepoLease(db, repo.name, 'delivery:pr-new', now(), DEFAULT_REPO_LEASE_TTL_SECONDS), true);
  resumePrTask();
  const prTaskRes = await prTaskPromise;
  assert.equal(prTaskRes.action, 'lease-busy');
  assert.equal(fake.actions.filter((a) => a.startsWith('check:')).length, checksBefore);
  assert.equal(await verifyRepoLease(db, repo.name, 'delivery:pr-new', now()), true);
});

test('Issue #54 P2 回归：从 HTTP 入口（attempt_count=1）经真实 5 轮重试耗尽→补偿 Cron→告警单→同 ID 重投恢复', async () => {
  const { db, raw } = createSqliteD1();
  const fake = makeFakeGitHub();
  fake.ensureRepo(BRAND.govRepo);
  const repo = seedReadyPr(fake, 'yantai-e2e-exh', 72);
  let clock = Date.parse('2026-12-26T19:00:00.000Z');
  const now = () => new Date(clock).toISOString();
  const logs: string[] = [];
  const queued: unknown[] = [];
  const env = makeEnv(db, queued);
  const ctx = { db, gh: fake.gh, adminAppId: ADMIN_APP_ID, reviewerAppId: REVIEWER_APP_ID, now };
  const worker = createGovernanceWorker({
    ghFactory: () => fake.gh,
    fetchImpl: makeNoopFetch(),
    now,
    logger: (_level, msg) => logs.push(msg),
  });

  const deliveryId = 'e2e-lease-exh-1';
  const webhookPayload = {
    action: 'created',
    repository: { id: repo.id, name: repo.name },
    issue: { number: 1 },
    comment: { id: 801, body: '/yantai sync', user: { login: 'janssenkm' } },
  };
  // 第 1 轮：真实 HTTP 入口验签入队（attempt_count = 1）。
  const ingressResp = await worker.fetch(
    await makeSignedWebhookRequest('issue_comment', deliveryId, webhookPayload),
    env
  );
  assert.equal(ingressResp.status, 202);
  assert.equal(queued.length, 1);
  assert.equal(
    (raw.prepare(`SELECT attempt_count FROM delivery_outbox WHERE delivery_id = ?`).get(deliveryId) as { attempt_count: number }).attempt_count,
    1
  );

  // 持续持有活动租约，完整跑满第 1..5 轮队列消费与定时补偿补发。
  for (let round = 1; round <= 5; round++) {
    assert.equal(
      await acquireRepoLease(db, repo.name, 'holder-stuck-e2e', now(), DEFAULT_REPO_LEASE_TTL_SECONDS),
      true
    );
    const msg = queued.shift();
    assert.ok(msg, `第 ${round} 轮应有待消费消息`);
    let acked = false;
    let retried = false;
    let retryOpts: { delaySeconds?: number } | undefined;
    await worker.queue(
      {
        messages: [
          {
            body: msg,
            ack: () => { acked = true; },
            retry: (opts) => { retried = true; retryOpts = opts; },
          },
        ],
      },
      env
    );
    assert.equal(acked, false, `第 ${round} 轮租约忙不得 ack`);
    assert.equal(retried, true, `第 ${round} 轮租约忙必须 retry`);
    assert.deepEqual(retryOpts, { delaySeconds: DEFAULT_REPO_LEASE_TTL_SECONDS });

    const outbox = raw
      .prepare(`SELECT state, attempt_count, next_retry_at, last_error FROM delivery_outbox WHERE delivery_id = ?`)
      .get(deliveryId) as { state: string; attempt_count: number; next_retry_at: string; last_error: string };
    assert.equal(outbox.state, 'enqueued');
    assert.equal(outbox.attempt_count, round);
    assert.equal(outbox.last_error, 'sync:lease-busy');

    // 延迟窗口未过期前，定时补偿不得提前补发或误升级。
    const premature = await runDeliveryCompensationCron(ctx, env, { now, logger: (_l, m) => logs.push(m) });
    assert.equal(premature.enqueued, 0);
    assert.equal(premature.escalated.some((e) => e.deliveryId === deliveryId), false);

    // 推进至 next_retry_at，模拟队列进入死信后由定时补偿接手。
    clock = Date.parse(outbox.next_retry_at);
    const comp = await runDeliveryCompensationCron(ctx, env, { now, logger: (_l, m) => logs.push(m) });
    if (round < 5) {
      assert.equal(comp.enqueued, 1, `第 ${round} 轮后应补发第 ${round + 1} 次`);
      assert.equal(comp.escalated.some((e) => e.deliveryId === deliveryId), false);
    } else {
      assert.equal(comp.enqueued, 0, '第 5 轮耗尽后不得再自动补发');
      const esc = comp.escalated.find((e) => e.deliveryId === deliveryId);
      assert.ok(esc);
      assert.equal(esc.reason, 'enqueue_retries_exhausted');
      assert.equal(esc.detail, 'lease_busy_exhausted');
    }
  }

  // 验证终态可观测状态与脱敏告警单幂等。
  assert.deepEqual(
    { ...(raw.prepare(`SELECT state, payload_json, last_error FROM delivery_outbox WHERE delivery_id = ?`).get(deliveryId) as object) },
    { state: 'manual_required', payload_json: null, last_error: 'enqueue_retries_exhausted:lease_busy_exhausted' }
  );
  assert.deepEqual(
    { ...(raw.prepare(`SELECT status, error_summary FROM deliveries WHERE delivery_id = ?`).get(deliveryId) as object) },
    { status: 'failed', error_summary: 'manual_required:enqueue_retries_exhausted:lease_busy_exhausted' }
  );
  assert.ok(logs.some((m) => m.includes('delivery_manual_required') && m.includes('detail=lease_busy_exhausted') && m.includes(deliveryId)));
  const alerts1 = (fake.issues.get(BRAND.govRepo) ?? []).filter((i) => i.title === `[投递异常] YantaiApp/${repo.name}`);
  assert.equal(alerts1.length, 1);
  await runDeliveryCompensationCron(ctx, env, { now, logger: (_l, m) => logs.push(m) });
  assert.equal((fake.issues.get(BRAND.govRepo) ?? []).filter((i) => i.title === `[投递异常] YantaiApp/${repo.name}`).length, 1);

  // 清除卡住的租约后，同 ID 验签重投恢复并收敛至 done。
  await releaseRepoLease(db, repo.name, 'holder-stuck-e2e');
  const redeliverResp = await worker.fetch(
    await makeSignedWebhookRequest('issue_comment', deliveryId, webhookPayload),
    env
  );
  assert.equal(redeliverResp.status, 202);
  assert.equal(queued.length, 1);
  await worker.queue({ messages: [{ body: queued.shift(), ack: () => {}, retry: () => {} }] }, env);
  assert.equal(
    (raw.prepare(`SELECT status FROM deliveries WHERE delivery_id = ?`).get(deliveryId) as { status: string }).status,
    'done'
  );
});

test('Issue #54 P2 复审回归：review-submit 发表前失约返回 409，发表后治理阶段失约返回 200 并标记 deferred', async () => {
  const { db, raw } = createSqliteD1();
  const fake = makeFakeGitHub();
  const repo = seedReadyPr(fake, 'yantai-rev-lease', 73);
  let clock = Date.parse('2026-12-26T20:00:00.000Z');
  const now = () => new Date(clock).toISOString();
  const nowSec = Math.floor(clock / 1000);
  const env = makeEnv(db, []);

  // 1. 发表 yantai/auto-review 检查与评论之前失去租约：零检查/评论写入，返回 409 lease-busy，不误释放新租约。
  const origGetLatestPr = fake.gh.getPullRequest.bind(fake.gh);
  let prePaused = false;
  let preGh: GitHubGateway = {
    ...fake.gh,
    getPullRequest: async (r, n) => {
      const pr = await origGetLatestPr(r, n);
      if (!prePaused) {
        prePaused = true;
        clock += DEFAULT_REPO_LEASE_TTL_SECONDS * 1000;
        assert.equal(await acquireRepoLease(db, repo.name, 'holder-before-review', now(), DEFAULT_REPO_LEASE_TTL_SECONDS), true);
      }
      return pr;
    },
  };
  const preWorker = createGovernanceWorker({
    ghFactory: () => preGh,
    fetchImpl: makeNoopFetch(),
    now,
    logger: () => {},
  });
  const preReview = await signReviewSubmission(REVIEW_KEYPAIR.privPem, {
    repository: repo.name,
    prNumber: 73,
    headSha: HEAD_SHA,
    reviewer: 'subagent/review',
    nonce: 'aaaa1111bbbb2222',
    issuedAt: nowSec,
    expiresAt: nowSec + 1800,
    review: { verdict: 'approve', summary: '发表前失约测试。', findings: [], missing_verifications: [] },
  });
  const actionsBeforePre = fake.actions.length;
  const preResp = await preWorker.fetch(
    new Request(`https://cfworker-yantaiapp.ipzz.net${BRAND.routePrefix}/review-submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(preReview),
    }),
    env
  );
  assert.equal(preResp.status, 409);
  assert.equal(((await preResp.json()) as { error?: string }).error, 'lease-busy');
  assert.equal(fake.actions.length, actionsBeforePre);
  assert.equal(await verifyRepoLease(db, repo.name, 'holder-before-review', now()), true);
  await releaseRepoLease(db, repo.name, 'holder-before-review');

  // 2. yantai/auto-review 检查与审查评论已成功发表，随后在治理计算阶段失去租约：
  //    必须返回 HTTP 200 / ok: true 及完整 digest/conclusion，明确标记 governanceAction='lease-busy'、governanceStatus='deferred'，
  //    且不再发布 yantai/governance 检查或误释放新租约。
  const origPostPullReview = fake.gh.postPullReview.bind(fake.gh);
  let postPaused = false;
  const postGh: GitHubGateway = {
    ...fake.gh,
    postPullReview: async (r, n, sha, body) => {
      await origPostPullReview(r, n, sha, body);
      if (!postPaused) {
        postPaused = true;
        clock += DEFAULT_REPO_LEASE_TTL_SECONDS * 1000;
        assert.equal(await acquireRepoLease(db, repo.name, 'holder-after-review', now(), DEFAULT_REPO_LEASE_TTL_SECONDS), true);
      }
    },
  };
  const postWorker = createGovernanceWorker({
    ghFactory: () => postGh,
    fetchImpl: makeNoopFetch(),
    now,
    logger: () => {},
  });
  const postNowSec = Math.floor(clock / 1000);
  const postReview = await signReviewSubmission(REVIEW_KEYPAIR.privPem, {
    repository: repo.name,
    prNumber: 73,
    headSha: HEAD_SHA,
    reviewer: 'subagent/review',
    nonce: 'cccc3333dddd4444',
    issuedAt: postNowSec,
    expiresAt: postNowSec + 1800,
    review: { verdict: 'approve', summary: '发表后治理阶段失约测试。', findings: [], missing_verifications: [] },
  });
  const postResp = await postWorker.fetch(
    new Request(`https://cfworker-yantaiapp.ipzz.net${BRAND.routePrefix}/review-submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(postReview),
    }),
    env
  );
  assert.equal(postResp.status, 200);
  const postJson = (await postResp.json()) as {
    ok: boolean;
    passed: boolean;
    conclusion: string;
    digest: string;
    governanceAction: string;
    governanceStatus: string;
  };
  assert.equal(postJson.ok, true);
  assert.equal(postJson.passed, true);
  assert.equal(postJson.conclusion, 'success');
  assert.match(postJson.digest, /^[0-9a-f]{64}$/);
  assert.equal(postJson.governanceAction, 'lease-busy');
  assert.equal(postJson.governanceStatus, 'deferred');
  assert.ok(fake.actions.some((a) => a.includes(BRAND.checkAutoReview)));
  assert.equal(fake.actions.some((a) => a.includes(BRAND.checkGovernance)), false);
  assert.equal(
    (raw.prepare(`SELECT status, error_summary FROM deliveries WHERE delivery_id = 'review-submit:cccc3333dddd4444'`).get() as {
      status: string;
      error_summary: string;
    }).error_summary,
    'review-submit:success:lease-busy'
  );
  assert.equal(await verifyRepoLease(db, repo.name, 'holder-after-review', now()), true);
});

test('跨 PR 兼容：onboarding 带 admission 后缀的租约忙与 finalizing 延迟重试及 lease_busy_exhausted 升级', async () => {
  const { db, raw } = createSqliteD1();
  const fake = makeFakeGitHub();
  const repo = fake.ensureRepo('yantai-cross-pr', { objectFormat: 'empty' });
  fake.emptyRepos.add(repo.name);
  let clock = Date.parse('2026-12-26T20:00:00.000Z');
  const now = () => new Date(clock).toISOString();
  const logs: string[] = [];
  const env = makeEnv(db, []);

  await setAutomationControl(db, {
    controlKey: 'onboarding_enabled',
    enabled: true,
    changedAt: now(),
    changedBy: 'test',
    reason: '启用跨 PR 回归测试',
  });

  // 1. isLeaseBusyOutcome 兼容无后缀与冒号后缀，不误匹配其他结果。
  for (const base of [
    'onboarding:lease-busy',
    'sync:lease-busy',
    'pr:lease-busy',
    'comment:approve:lease-busy',
    'comment:approve-close:lease-busy',
    'comment:revoke:lease-busy',
    'check-run:lease-busy',
  ]) {
    assert.equal(isLeaseBusyOutcome(base), true, base);
    assert.equal(isLeaseBusyOutcome(`${base}:admission=recoverable-failure`), true, `${base}:admission=recoverable-failure`);
    assert.equal(isLeaseBusyOutcome(`${base}-extra`), false, `${base}-extra`);
  }
  assert.equal(isLeaseBusyOutcome('onboarding:skipped:admission=not-admitted:跳过私有仓库'), false);
  assert.equal(isLeaseBusyOutcome('onboarding:onboarded:admission=onboarded'), false);
  assert.equal(isLeaseBusyOutcome('onboarding:manual-required:lease-busy'), false);
  assert.equal(isLeaseBusyOutcome('onboarding:manual-required:admission=not-admitted:lease-busy'), false);
  assert.equal(isLeaseBusyOutcome('pr:blocked'), false);

  // 2. onboarding:lease-busy:admission=recoverable-failure 遇忙不误记 done，进入 300s 延迟重试。
  assert.equal(await acquireRepoLease(db, repo.name, 'busy-holder', now(), DEFAULT_REPO_LEASE_TTL_SECONDS), true);
  const worker = createGovernanceWorker({
    ghFactory: () => fake.gh,
    fetchImpl: makeNoopFetch(),
    now,
    logger: (_level, msg) => logs.push(msg),
  });
  const deliveryId = 'cross-m0-busy';
  const payload = {
    deliveryId,
    event: 'repository',
    action: 'created',
    repository: repo.name,
    repositoryId: repo.id,
    receivedAt: now(),
  };
  await recordDelivery(db, {
    deliveryId,
    event: payload.event,
    action: payload.action,
    repository: payload.repository,
    receivedAt: payload.receivedAt,
  });
  const envMsg = await signQueueEnvelope(QUEUE_SECRET, payload);
  let acked = false;
  let retried = false;
  let retryOpts: { delaySeconds?: number } | undefined;
  await worker.queue(
    {
      messages: [
        {
          body: envMsg,
          ack: () => { acked = true; },
          retry: (opts) => { retried = true; retryOpts = opts; },
        },
      ],
    },
    env
  );
  assert.equal(acked, false);
  assert.equal(retried, true);
  assert.deepEqual(retryOpts, { delaySeconds: DEFAULT_REPO_LEASE_TTL_SECONDS });
  assert.deepEqual(
    { ...(raw.prepare('SELECT status, error_summary FROM deliveries WHERE delivery_id = ?').get(deliveryId) as object) },
    { status: 'queued', error_summary: 'onboarding:lease-busy:admission=recoverable-failure' }
  );
  assert.ok(logs.some((m) => m.includes('delivery_lease_busy') && m.includes('outcome=onboarding:lease-busy:admission=recoverable-failure')));

  // 3. 带 :admission=recoverable-failure 的租约忙在 attempt_count=5 且过延迟窗口后升级为 lease_busy_exhausted。
  raw.prepare(
    `UPDATE delivery_outbox
     SET attempt_count = 5, next_retry_at = ?, updated_at = ?
     WHERE delivery_id = ?`
  ).run(now(), now(), deliveryId);
  clock += 301 * 1000;
  const cronRes = await runDeliveryCompensationCron(
    { db, gh: fake.gh, adminAppId: ADMIN_APP_ID, reviewerAppId: REVIEWER_APP_ID, now },
    env,
    { now, logger: (_l, m) => logs.push(m) }
  );
  const esc = cronRes.escalated.find((item) => item.deliveryId === deliveryId);
  assert.ok(esc);
  assert.equal(esc.detail, 'lease_busy_exhausted');
  assert.deepEqual(
    { ...(raw.prepare('SELECT state, payload_json, last_error FROM delivery_outbox WHERE delivery_id = ?').get(deliveryId) as object) },
    { state: 'manual_required', payload_json: null, last_error: 'enqueue_retries_exhausted:lease_busy_exhausted' }
  );
  assert.deepEqual(
    { ...(raw.prepare('SELECT status, error_summary FROM deliveries WHERE delivery_id = ?').get(deliveryId) as object) },
    { status: 'failed', error_summary: 'manual_required:enqueue_retries_exhausted:lease_busy_exhausted' }
  );

  // 4. onboarding:finalizing:admission=in-progress 触发延迟续跑（acked: false, retried: true），随后完成闭环。
  const finRepo = fake.ensureRepo('yantai-cross-fin', { objectFormat: 'empty' });
  fake.emptyRepos.add(finRepo.name);
  const finPayload = {
    deliveryId: 'cross-m0-fin',
    event: 'repository',
    action: 'created',
    repository: finRepo.name,
    repositoryId: finRepo.id,
    receivedAt: now(),
  };
  await recordDelivery(db, {
    deliveryId: finPayload.deliveryId,
    event: finPayload.event,
    action: finPayload.action,
    repository: finPayload.repository,
    receivedAt: finPayload.receivedAt,
  });
  const finMsg = await signQueueEnvelope(QUEUE_SECRET, finPayload);
  let finAcked = false;
  let finRetried = false;
  await worker.queue(
    {
      messages: [
        {
          body: finMsg,
          ack: () => { finAcked = true; },
          retry: () => { finRetried = true; },
        },
      ],
    },
    env
  );
  assert.equal(finAcked, false);
  assert.equal(finRetried, true);
  assert.deepEqual(
    { ...(raw.prepare('SELECT status, error_summary FROM deliveries WHERE delivery_id = ?').get(finPayload.deliveryId) as object) },
    { status: 'queued', error_summary: 'onboarding:finalizing:admission=in-progress' }
  );

  finAcked = false;
  finRetried = false;
  await worker.queue(
    {
      messages: [
        {
          body: finMsg,
          ack: () => { finAcked = true; },
          retry: () => { finRetried = true; },
        },
      ],
    },
    env
  );
  assert.equal(finAcked, true);
  assert.equal(finRetried, false);
  assert.deepEqual(
    { ...(raw.prepare('SELECT status, error_summary FROM deliveries WHERE delivery_id = ?').get(finPayload.deliveryId) as object) },
    { status: 'done', error_summary: 'onboarding:onboarded:admission=onboarded' }
  );
});

test('跨 PR 组合回归（#59×#68×#69）：依赖重评中途失约识别、M0 准入租约忙不误触 46 次硬限制与 */15 共享预算巡检', async () => {
  const { db, raw } = createSqliteD1();
  const fake = makeFakeGitHub();
  const baseMs = Date.parse('2026-12-27T05:00:00.000Z');
  let clockIso = new Date(baseMs).toISOString();
  const now = () => clockIso;

  // 1. #59 × #68：依赖重评在执行中途遭遇租约过期并被新任务接管（ensureLease 返回 false -> action: 'lease-busy'），
  //    handleDependencyChangeEvent 必须识别为 deferred / reasons=lease-busy，不得误报完成，且不得释放新持有者租约。
  const depRepo = fake.ensureRepo('yantai-cross-dep', { id: 4101 });
  const depPr = await setupGovernedPrFixture(fake, depRepo.name, depRepo.id, { issueNo: 10, prNo: 11 });
  fake.blockedBy.set(`${depRepo.name}#10`, [{ number: 20, state: 'open' }]);
  let takeoverDone = false;
  const takeoverGh: GitHubGateway = {
    ...fake.gh,
    listBlockedBy: async (o, r, n, p, pp) => {
      if (r === depRepo.name && n === 10 && !takeoverDone) {
        takeoverDone = true;
        // 模拟旧持有者暂停跨越 300s 租期，新任务合法接管租约。
        clockIso = new Date(baseMs + (DEFAULT_REPO_LEASE_TTL_SECONDS + 5) * 1000).toISOString();
        assert.equal(await acquireRepoLease(db, depRepo.name, 'new-holder-uuid', clockIso), true);
      }
      return fake.gh.listBlockedBy(o, r, n, p, pp);
    },
  };
  const midLostOutcome = await handleQueueEvent(
    { db, gh: takeoverGh, adminAppId: ADMIN_APP_ID, reviewerAppId: REVIEWER_APP_ID, now },
    {
      deliveryId: 'cross-dep-mid-lost',
      event: 'issue_dependencies',
      action: 'blocked_by_added',
      repository: depRepo.name,
      repositoryId: depRepo.id,
      issueNumber: 10,
      receivedAt: now(),
    }
  );
  assert.equal(midLostOutcome, 'dependency:deferred:deferred=1|reasons=lease-busy');
  assert.equal(
    (fake.checkRuns.get(`${depRepo.name}@${depPr.headSha}`) ?? []).filter((r) => r.name === BRAND.checkGovernance).length,
    0
  );
  assert.equal(await verifyRepoLease(db, depRepo.name, 'new-holder-uuid', clockIso), true);
  await releaseRepoLease(db, depRepo.name, 'new-holder-uuid');

  // 2. #59 × #68 × #69：countingFetch（46 次硬熔断）不得误伤 repository.created（M0 接入），
  //    且 onboarding:lease-busy:admission=recoverable-failure 经重试耗尽后仍正确升级 lease_busy_exhausted。
  clockIso = new Date(baseMs).toISOString();
  const pem = await generateEphemeralPkcs8Pem();
  const queued: unknown[] = [];
  const logs: string[] = [];
  const env: WorkerEnv = {
    ...makeEnv(db, queued),
    ADMIN_APP_ID: String(ADMIN_APP_ID),
    REVIEWER_APP_ID: String(REVIEWER_APP_ID),
    ADMIN_KEY: pem,
    WRITER_KEY: pem,
    REVIEWER_KEY: pem,
    MERGER_KEY: pem,
  };
  await setAutomationControl(db, {
    controlKey: 'onboarding_enabled',
    enabled: true,
    changedAt: now(),
    changedBy: 'janssenkm',
    reason: 'cross-pr-test',
  });
  await setAutomationControl(db, {
    controlKey: 'cron_enabled',
    enabled: true,
    changedAt: now(),
    changedBy: 'janssenkm',
    reason: 'cross-pr-test',
  });
  const m0RepoName = 'yantai-cross-m0';
  assert.equal(await acquireRepoLease(db, m0RepoName, 'blocker-lease', now(), 3600), true);
  let m0FetchCount = 0;
  let sweepReposHits = 0;
  const crossWorker = createGovernanceWorker({
    now,
    logger: (_l, m) => logs.push(m),
    fetchImpl: async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/access_tokens')) {
        m0FetchCount += 1;
        return new Response(JSON.stringify({ token: 'tok-cross' }), { status: 201 });
      }
      if (url.pathname === `/repos/${BRAND.orgName}/${m0RepoName}`) {
        m0FetchCount += 1;
        return new Response(
          JSON.stringify({
            id: 4201,
            name: m0RepoName,
            owner: { login: BRAND.orgName },
            private: false,
            fork: false,
            archived: false,
            default_branch: 'main',
            object_format: 'sha256',
          }),
          { status: 200 }
        );
      }
      if (url.pathname === `/orgs/${BRAND.orgName}/repos`) {
        sweepReposHits += 1;
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (url.pathname === `/repos/${BRAND.orgName}/${BRAND.govRepo}/issues` && url.searchParams.get('state') === 'open') {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (url.pathname === `/repos/${BRAND.orgName}/${BRAND.govRepo}/issues`) {
        return new Response(
          JSON.stringify({ number: 99, title: `[投递异常] ${BRAND.orgName}/${m0RepoName}`, state: 'open', body: '' }),
          { status: 201 }
        );
      }
      return new Response('unexpected ' + url.pathname, { status: 500 });
    },
  });
  const m0DeliveryId = 'cross-m0-busy';
  const m0Body = JSON.stringify({
    action: 'created',
    repository: { id: 4201, name: m0RepoName, owner: { login: BRAND.orgName } },
  });
  const m0Sig = 'sha256=' + (await computeHmacSha256Hex(WEBHOOK_SECRET, new TextEncoder().encode(m0Body)));
  const m0Http = await crossWorker.fetch(
    new Request('https://cf.example/gov/governance/github', {
      method: 'POST',
      headers: {
        'x-github-event': 'repository',
        'x-github-delivery': m0DeliveryId,
        'x-hub-signature-256': m0Sig,
      },
      body: m0Body,
    }),
    env
  );
  assert.equal(m0Http.status, 202);
  const m0Envelope = queued.shift();
  assert.ok(m0Envelope);
  const delays: number[] = [];
  await crossWorker.queue(
    { messages: [{ body: m0Envelope, ack: () => {}, retry: (o) => { delays.push(o?.delaySeconds ?? -1); } }] },
    env
  );
  assert.deepEqual(delays, [DEFAULT_REPO_LEASE_TTL_SECONDS]);
  assert.equal(
    (raw.prepare('SELECT error_summary FROM deliveries WHERE delivery_id = ?').get(m0DeliveryId) as { error_summary: string }).error_summary,
    'onboarding:lease-busy:admission=recoverable-failure'
  );
  assert.ok(m0FetchCount >= 2 && !logs.some((m) => m.includes('SubrequestBudgetExceededError')));

  // 将该投递推至第 5 次尝试并跨过 enqueued 过期窗口，执行 */15 共享预算巡检（补偿 + PR 补扫游标共享同一 46 次预算）：
  raw.prepare(`UPDATE delivery_outbox SET attempt_count = 5, updated_at = ?, next_retry_at = ? WHERE delivery_id = ?`).run(
    new Date(baseMs - 100_000).toISOString(),
    new Date(baseMs + 300_000).toISOString(),
    m0DeliveryId
  );
  clockIso = new Date(baseMs + 950_000).toISOString();
  await crossWorker.scheduled({ cron: '*/15 * * * *', scheduledTime: Date.parse(clockIso) }, env);
  assert.equal(
    (raw.prepare('SELECT state, last_error FROM delivery_outbox WHERE delivery_id = ?').get(m0DeliveryId) as { state: string; last_error: string }).state,
    'manual_required'
  );
  assert.ok(
    (raw.prepare('SELECT last_error FROM delivery_outbox WHERE delivery_id = ?').get(m0DeliveryId) as { last_error: string }).last_error.includes('lease_busy_exhausted')
  );
  assert.equal(sweepReposHits, 1);
  assert.equal(await getSweepCursor(db, 'pr_sweep'), null);
  await releaseRepoLease(db, m0RepoName, 'blocker-lease');
});

test('消费仓业务 CI 门禁（#57）：listCheckRuns 透传 head_sha、Ruleset 强制核验与合并前同名检查聚合排序修复', async () => {
  const CI_APP_ID = 15368;
  const repoName = 'yantai-ci-gate';
  const headSha = 'a'.repeat(64);
  const oldSha = 'f'.repeat(64);

  // 1. 验证 createGitHubGateway.listCheckRuns 透传 head_sha。
  const pem = await generateEphemeralPkcs8Pem();
  const gwCreds: FourAppCredentials = {
    admin: { appId: ADMIN_APP_ID, installationId: 1, privateKeyPem: pem },
    writer: { appId: 103, installationId: 2, privateKeyPem: pem },
    reviewer: { appId: REVIEWER_APP_ID, installationId: 3, privateKeyPem: pem },
    merger: { appId: 104, installationId: 4, privateKeyPem: pem },
  };
  const gw = createGitHubGateway(gwCreds, {
    fetchImpl: async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/access_tokens')) {
        return new Response(JSON.stringify({ token: 'tok-test' }), { status: 201 });
      }
      if (url.includes(`/commits/${headSha}/check-runs`)) {
        return new Response(
          JSON.stringify({
            check_runs: [
              {
                name: 'CI / test',
                status: 'completed',
                conclusion: 'success',
                head_sha: headSha,
                app: { id: CI_APP_ID },
                completed_at: '2026-12-25T10:01:00Z',
                output: { summary: 'ok', text: null },
              },
              {
                name: 'CI / stale',
                status: 'completed',
                conclusion: 'success',
                head_sha: oldSha,
                app: { id: CI_APP_ID },
                completed_at: '2026-12-25T09:00:00Z',
                output: { summary: 'old', text: null },
              },
            ],
          }),
          { status: 200 }
        );
      }
      return new Response('not found', { status: 404 });
    },
  });
  const mappedRuns = await gw.listCheckRuns(repoName, headSha);
  assert.equal(mappedRuns.length, 2);
  assert.equal(mappedRuns[0].headSha, headSha);
  assert.equal(mappedRuns[1].headSha, oldSha);

  // 2. 端到端 processPullRequest：配置 Yantai repository required checks 后完整拦截与放行路径。
  const { db } = createSqliteD1();
  await setAutomationControl(db, {
    controlKey: 'auto_merge_enabled',
    enabled: true,
    changedAt: '2026-12-25T10:00:00Z',
    changedBy: 'janssenkm',
    reason: '测试业务 CI 门禁',
  });
  const fake = makeFakeGitHub();
  const repo = fake.ensureRepo(repoName);
  const repoChecksRule = {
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
          required_status_checks: [{ context: 'CI / test', integration_id: CI_APP_ID }],
        },
      },
    ],
  };
  fake.rulesets.set(repoName, [
    { ...desiredBaselineRuleset(), source_type: 'Repository', source: `${BRAND.orgName}/${repoName}` },
    { ...desiredGovChecksRuleset(ADMIN_APP_ID, REVIEWER_APP_ID), source_type: 'Repository', source: `${BRAND.orgName}/${repoName}` },
    repoChecksRule,
  ]);
  const milestone = await fake.gh.createMilestone(repoName, 'M1 业务 CI 门禁验证', '验证消费仓业务 CI 门禁');
  const issue = await fake.gh.createIssue(repoName, {
    title: '落实消费仓业务 CI 门禁',
    body: '核验业务 CI。\n\n- [ ] AC-1 必需业务 CI 通过全部检查后方可放行。\n',
    milestoneNumber: milestone.number,
    type: 'Feature',
    labels: ['governance'],
  });
  const issueSnap = fake.issueDetails.get(`${repoName}#${issue.number}`)!;
  const autoDigest = sha256Hex('ci-gate-auto-review-v1');
  const autoRun: CheckRunSnapshot = {
    name: BRAND.checkAutoReview,
    status: 'completed',
    conclusion: 'success',
    headSha,
    appId: REVIEWER_APP_ID,
    completedAt: '2026-12-25T10:00:00Z',
    outputSummary: `本地审查通过。\n${formatAutoReviewDigestMarker(autoDigest)}`,
    outputText: null,
  };
  const digest = computeAcceptanceDigest({
    repositoryId: repo.id,
    issueRepositoryId: issueSnap.repositoryId,
    issueNumber: issue.number,
    prNumber: 71,
    baseSha: BASE_SHA,
    headSha,
    issueDigest: computeIssueDigest({
      title: issueSnap.title,
      body: issueSnap.body,
      state: 'open',
      type: issueSnap.type,
      labels: issueSnap.labels,
    }),
    autoReviewDigest: autoDigest,
    closesIssue: false,
  });
  fake.prs.set(repoName, [
    {
      number: 71,
      state: 'open',
      draft: false,
      title: 'feat(ci): 接入业务 CI 门禁',
      body: `说明。\n\nRefs #${issue.number}\n`,
      baseRef: 'main',
      baseSha: BASE_SHA,
      headRef: 'feat/57-ci',
      headSha,
      authorLogin: 'alice',
      labels: [],
    },
  ]);
  fake.prFiles.set(`${repoName}#71`, [{ filename: 'src/app.ts', status: 'modified' }]);
  fake.prCommits.set(`${repoName}#71`, [
    { sha: '9'.repeat(40), message: 'feat(ci): 接入业务 CI 门禁', verified: true, authorLogin: 'alice' },
  ]);
  fake.prComments.set(`${repoName}#71`, [
    {
      id: 1,
      authorLogin: 'janssenkm',
      body: `/yantai approve ${digest}`,
      createdAt: '2026-12-25T10:05:00Z',
      updatedAt: '2026-12-25T10:05:00Z',
    },
  ]);
  const ctx = {
    db,
    gh: fake.gh,
    adminAppId: ADMIN_APP_ID,
    reviewerAppId: REVIEWER_APP_ID,
    now: () => '2026-12-25T10:10:00Z',
  };

  // 2a. 必需检查 neutral、skipped、缺失、冒充 appId、旧 headSha 一律阻断。
  for (const [label, ciRuns] of [
    ['missing', []],
    ['neutral', [{ name: 'CI / test', status: 'completed', conclusion: 'neutral', headSha, appId: CI_APP_ID, completedAt: '2026-12-25T10:01:00Z' }]],
    ['skipped', [{ name: 'CI / test', status: 'completed', conclusion: 'skipped', headSha, appId: CI_APP_ID, completedAt: '2026-12-25T10:01:00Z' }]],
    ['spoofed', [{ name: 'CI / test', status: 'completed', conclusion: 'success', headSha, appId: 88888, completedAt: '2026-12-25T10:01:00Z' }]],
    ['stale', [{ name: 'CI / test', status: 'completed', conclusion: 'success', headSha: oldSha, appId: CI_APP_ID, completedAt: '2026-12-25T10:01:00Z' }]],
  ] as const) {
    fake.checkRuns.set(`${repoName}@${headSha}`, [autoRun, ...ciRuns]);
    const res = await processPullRequest(ctx, repoName, 71);
    assert.equal(res.action, 'blocked', `${label} 必须阻断`);
  }

  // 2b. 合并前同名检查排序漏洞回归：
  // 场景 i：未完成记录位于已完成 success 之前或之后均须阻断。
  const baseSuccessCi: CheckRunSnapshot = {
    name: 'CI / test',
    status: 'completed',
    conclusion: 'success',
    headSha,
    appId: CI_APP_ID,
    completedAt: '2026-12-25T10:01:00Z',
  };
  for (const auxRuns of [
    [
      { name: 'aux-check', status: 'in_progress', conclusion: null, headSha, appId: 123, completedAt: null },
      { name: 'aux-check', status: 'completed', conclusion: 'success', headSha, appId: 123, completedAt: '2026-12-25T10:02:00Z' },
    ],
    [
      { name: 'aux-check', status: 'completed', conclusion: 'failure', headSha, appId: 123, completedAt: '2026-12-25T10:05:00Z' },
      { name: 'aux-check', status: 'completed', conclusion: 'success', headSha, appId: 123, completedAt: null },
    ],
    [
      { name: 'aux-check', status: 'completed', conclusion: 'failure', headSha, appId: 123, completedAt: '2026-12-25T10:05:00Z' },
      { name: 'aux-check', status: 'completed', conclusion: 'success', headSha, appId: 123, completedAt: 'bad-ts' },
    ],
    [
      { name: 'aux-check', status: 'completed', conclusion: 'failure', headSha, appId: 123, completedAt: null },
      { name: 'aux-check', status: 'completed', conclusion: 'success', headSha, appId: 123, completedAt: null },
    ],
  ]) {
    fake.checkRuns.set(`${repoName}@${headSha}`, [autoRun, baseSuccessCi, ...auxRuns]);
    const res = await processPullRequest(ctx, repoName, 71);
    assert.equal(res.action, 'blocked');
    assert.equal(res.reason, '当前提交存在未完成或失败的其他检查');
  }

  // 2c. 合并前 TOCTOU：必需检查在 evaluateGovernance 后、squashMerge 前变为 neutral -> 阻断合并。
  let listCount = 0;
  const toctouCtx = {
    ...ctx,
    gh: {
      ...fake.gh,
      listCheckRuns: async (_name: string, _sha: string) => {
        listCount++;
        if (listCount <= 2) {
          return [autoRun, baseSuccessCi];
        }
        return [
          autoRun,
          { ...baseSuccessCi, conclusion: 'neutral', completedAt: '2026-12-25T10:09:00Z' },
        ];
      },
    },
  };
  const toctouRes = await processPullRequest(toctouCtx, repoName, 71);
  assert.equal(toctouRes.action, 'blocked');
  assert.ok(toctouRes.reason?.includes('neutral'));
  assert.equal(listCount, 3);

  // 2d. 全部必需检查通过（含同名冒充 failure 不干扰可信 success、aux-check 新时间戳覆盖旧失败、chatgpt-codex-connector 任意非阻塞状态不阻断）-> 成功合并。
  for (const [auxStatus, auxConclusion] of [
    ['in_progress', null],
    ['queued', null],
    ['completed', 'failure'],
    ['completed', 'neutral'],
  ] as const) {
    fake.prs.set(repoName, [
      {
        number: 71,
        state: 'open',
        draft: false,
        title: 'feat(ci): 接入业务 CI 门禁',
        body: `说明。\n\nRefs #${issue.number}\n`,
        baseRef: 'main',
        baseSha: BASE_SHA,
        headRef: 'feat/57-ci',
        headSha,
        authorLogin: 'alice',
        labels: [],
      },
    ]);
    fake.checkRuns.set(`${repoName}@${headSha}`, [
      autoRun,
      baseSuccessCi,
      { name: 'CI / test', status: 'completed', conclusion: 'failure', headSha, appId: 99999, completedAt: '2026-12-25T10:09:00Z' },
      { name: 'chatgpt-codex-connector', status: auxStatus, conclusion: auxConclusion, headSha, appId: 1144995, completedAt: auxStatus === 'completed' ? '2026-12-25T10:02:00Z' : null },
      { name: 'aux-check', status: 'completed', conclusion: 'failure', headSha, appId: 123, completedAt: '2026-12-25T10:00:00Z' },
      { name: 'aux-check', status: 'completed', conclusion: 'success', headSha, appId: 123, completedAt: '2026-12-25T10:03:00Z' },
    ]);
    const merged = await processPullRequest(ctx, repoName, 71);
    assert.equal(merged.action, 'merged', `辅助检查 1144995 (${auxStatus}/${auxConclusion}) 不得阻断合并`);
  }

  // 2e. 冒充名称 chatgpt-codex-connector 但非 App ID 1144995 的失败检查不获辅助豁免。
  fake.prs.set(repoName, [
    {
      number: 71,
      state: 'open',
      draft: false,
      title: 'feat(ci): 接入业务 CI 门禁',
      body: `说明。\n\nRefs #${issue.number}\n`,
      baseRef: 'main',
      baseSha: BASE_SHA,
      headRef: 'feat/57-ci',
      headSha,
      authorLogin: 'alice',
      labels: [],
    },
  ]);
  fake.checkRuns.set(`${repoName}@${headSha}`, [
    autoRun,
    baseSuccessCi,
    { name: 'chatgpt-codex-connector', status: 'completed', conclusion: 'failure', headSha, appId: 77777, completedAt: '2026-12-25T10:02:00Z' },
  ]);
  const spoofedAuxRes = await processPullRequest(ctx, repoName, 71);
  assert.equal(spoofedAuxRes.action, 'blocked');
  assert.equal(spoofedAuxRes.reason, '当前提交存在未完成或失败的其他检查');

  // 2f. TOCTOU 规则集快照校验（移除、检查集合变更阻断；仅顺序变化放行合并）。
  const basePlusGov = [
    { ...desiredBaselineRuleset(), source_type: 'Repository', source: `${BRAND.orgName}/${repoName}` },
    { ...desiredGovChecksRuleset(ADMIN_APP_ID, REVIEWER_APP_ID), source_type: 'Repository', source: `${BRAND.orgName}/${repoName}` },
  ];
  const makePairRule = (checks: Array<{ context: string; integration_id: number }>) => [
    ...basePlusGov,
    { ...repoChecksRule, rules: [{ type: 'required_status_checks', parameters: { strict_required_status_checks_policy: true, required_status_checks: checks } }] },
  ];
  const lintSuccessCi: CheckRunSnapshot = {
    name: 'CI / lint',
    status: 'completed',
    conclusion: 'success',
    headSha,
    appId: CI_APP_ID,
    completedAt: '2026-12-25T10:01:00Z',
  };
  fake.checkRuns.set(`${repoName}@${headSha}`, [autoRun, baseSuccessCi, lintSuccessCi]);

  for (const [label, secondRules, expectAction] of [
    ['removed', basePlusGov, 'blocked'],
    ['changed', makePairRule([{ context: 'CI / test', integration_id: CI_APP_ID + 1 }, { context: 'CI / lint', integration_id: CI_APP_ID }]), 'blocked'],
    ['reordered', makePairRule([{ context: 'CI / lint', integration_id: CI_APP_ID }, { context: 'CI / test', integration_id: CI_APP_ID }]), 'merged'],
  ] as const) {
    let rsReads = 0;
    const swapCtx = {
      ...ctx,
      gh: {
        ...fake.gh,
        getRulesets: async () =>
          ++rsReads === 1
            ? makePairRule([{ context: 'CI / test', integration_id: CI_APP_ID }, { context: 'CI / lint', integration_id: CI_APP_ID }])
            : secondRules,
      },
    };
    const swapRes = await processPullRequest(swapCtx, repoName, 71);
    assert.equal(swapRes.action, expectAction, `TOCTOU 规则集 ${label} 预期 ${expectAction}`);
  }
});

test('Issue #58：特殊治理仓 /yantai sync 零覆盖治理文件、普通消费仓保护不受影响及扩展标签管理员手动恢复', async () => {
  const { db } = createSqliteD1();
  const fake = makeFakeGitHub();
  const hookFiles = loadHookFiles();
  const labelStores = new Map<string, Map<string, LabelDef>>();
  const labelWriteCounts = new Map<string, number>();

  const ghWithLabels: GitHubGateway = {
    ...fake.gh,
    reconcileRepoLabels: async (repoName, customLabels = [], options) => {
      fake.actions.push(`labels:${repoName}:${customLabels.map((l) => l.name).join(',')}`);
      const store = labelStores.get(repoName) ?? new Map<string, LabelDef>();
      labelStores.set(repoName, store);
      const extras = [...COLLAB_DEFAULT_LABELS, ...customLabels].filter(
        (l, idx, arr) => arr.findIndex((x) => x.name.toLowerCase() === l.name.toLowerCase()) === idx
      );
      return reconcileLabels(
        extras,
        {
          list: async () => [...store.values()],
          create: async (label) => {
            labelWriteCounts.set(repoName, (labelWriteCounts.get(repoName) ?? 0) + 1);
            store.set(label.name, label);
            return label;
          },
          update: async (name, label) => {
            labelWriteCounts.set(repoName, (labelWriteCounts.get(repoName) ?? 0) + 1);
            store.set(name, label);
            return label;
          },
        },
        options
      );
    },
  };
  const ctx = { db, gh: ghWithLabels, adminAppId: ADMIN_APP_ID, reviewerAppId: REVIEWER_APP_ID, hookFiles };

  // 1. 双治理特殊仓（gov 与 .github）：即便预置 AGENTS.md 与 .github/gov-ext/labels.json，
  //    非管理员 /yantai sync 零写入被拒；管理员 /yantai sync 仅对齐设置、标准 13 标签与治理 Rulesets，
  //    零读取或覆盖治理文件、不建 PR，且保留第三方标签 javascript。
  for (const specialRepo of [BRAND.govRepo, BRAND.orgDefaultsRepo] as const) {
    fake.ensureRepo(specialRepo);
    fake.files.set(
      specialRepo,
      new Map([
        ['AGENTS.md', '# 特殊仓自定义权威说明\n'],
        ['.github/gov-ext/labels.json', JSON.stringify({ labels: [{ name: 'area:ignored', description: '不应被特殊仓同步' }] })],
      ])
    );
    fake.rulesets.set(specialRepo, [
      { ...desiredBaselineRuleset(), source_type: 'Repository', source: `${BRAND.orgName}/${specialRepo}` },
    ]);
    const store = new Map<string, LabelDef>([
      ['documentation', { name: 'documentation', color: '0075ca', description: 'Old English desc' }],
      ['javascript', { name: 'javascript', color: '168700', description: 'Pull requests that update javascript code' }],
    ]);
    labelStores.set(specialRepo, store);

    fake.actions.splice(0);
    const denied = await handleQueueEvent(ctx, {
      deliveryId: `d-58-deny-${specialRepo}`,
      event: 'issue_comment',
      action: 'created',
      repository: specialRepo,
      repositoryId: fake.repos.get(specialRepo)?.id ?? 1,
      commentAuthor: 'outside-user',
      commentBody: '/yantai sync',
      isPullRequestComment: false,
      receivedAt: '2026-12-27T06:00:00Z',
    });
    assert.equal(denied, 'comment:unauthorized');
    assert.equal(fake.actions.length, 0);
    assert.equal(labelWriteCounts.get(specialRepo) ?? 0, 0);

    fake.fileReadCount.delete(specialRepo);
    const allowed = await handleQueueEvent(ctx, {
      deliveryId: `d-58-allow-${specialRepo}`,
      event: 'issue_comment',
      action: 'created',
      repository: specialRepo,
      repositoryId: fake.repos.get(specialRepo)?.id ?? 1,
      commentAuthor: 'janssenkm',
      commentBody: '/yantai sync',
      isPullRequestComment: false,
      receivedAt: '2026-12-27T06:01:00Z',
    });
    assert.equal(allowed, 'sync:up-to-date');
    assert.equal(fake.fileReadCount.get(specialRepo) ?? 0, 0);
    assert.ok(fake.actions.includes(`align:${specialRepo}`));
    assert.ok(fake.actions.includes(`labels:${specialRepo}:`));
    assert.ok(fake.actions.includes(`ruleset:${specialRepo}:${BRAND.rulesetGovChecks}`));
    assert.equal(fake.prs.get(specialRepo)?.length ?? 0, 0);
    assert.equal(fake.files.get(specialRepo)?.get('AGENTS.md'), '# 特殊仓自定义权威说明\n');
    assert.equal(store.size, 14);
    assert.equal(store.get('documentation')?.description, '文档更新与补充');
    assert.equal(store.get('javascript')?.description, 'Pull requests that update javascript code');
    assert.equal(store.has('area:ignored'), false);
  }

  // 2. 普通消费仓对照：非 yantai-writer[bot] 修改受管文件仍阻断；缺失受管文件时 /yantai sync 仍开 M0.1 补丁 PR。
  const consumerGuard = 'yantai-guard';
  fake.ensureRepo(consumerGuard);
  const guardBaseline = { ...desiredBaselineRuleset(), source_type: 'Repository', source: `${BRAND.orgName}/${consumerGuard}` };
  const guardGovChecks = { ...desiredGovChecksRuleset(ADMIN_APP_ID, REVIEWER_APP_ID), source_type: 'Repository', source: `${BRAND.orgName}/${consumerGuard}` };
  fake.rulesets.set(consumerGuard, [guardBaseline, guardGovChecks]);
  fake.files.set(consumerGuard, new Map(Object.entries(partialManagedFiles())));
  const guardMilestone = await fake.gh.createMilestone(
    consumerGuard,
    'M1 普通仓保护验收',
    '用于验证规划门禁兼容与普通消费仓受管保护。'
  );
  const guardIssue = await fake.gh.createIssue(consumerGuard, {
    title: '验证普通仓受管保护',
    body: '确保特殊仓同步分支不影响普通消费仓。\n\n- [ ] AC-1 非 yantai-writer[bot] 修改受管文件被精确阻断',
    milestoneNumber: guardMilestone.number,
    type: 'Task',
  });
  fake.prs.set(consumerGuard, [
    {
      number: 1,
      state: 'open',
      draft: false,
      title: 'chore(test): 模拟篡改受管文件',
      body: `说明。\n\nRefs #${guardIssue.number}\n`,
      baseRef: 'main',
      baseSha: BASE_SHA,
      headRef: 'chore/1-tamper-managed',
      headSha: 'c'.repeat(64),
      authorLogin: 'alice',
      labels: [],
    },
  ]);
  fake.prFiles.set(`${consumerGuard}#1`, [{ filename: 'AGENTS.md', status: 'modified' }]);
  fake.prCommits.set(`${consumerGuard}#1`, [
    { sha: 'c'.repeat(64), message: 'chore(test): 模拟篡改受管文件', verified: true, authorLogin: 'alice' },
  ]);
  const blockedConsumer = await processPullRequest(ctx, consumerGuard, 1);
  assert.equal(blockedConsumer.action, 'blocked');
  const guardCheck = (fake.checkRuns.get(`${consumerGuard}@${'c'.repeat(64)}`) ?? []).find(
    (c) => c.name === BRAND.checkGovernance
  );
  assert.match(guardCheck?.outputSummary ?? '', /managed-file-unauthorized/);

  const patchReceipt = await handleQueueEvent(ctx, {
    deliveryId: 'd-58-consumer-patch',
    event: 'issue_comment',
    action: 'created',
    repository: consumerGuard,
    repositoryId: fake.repos.get(consumerGuard)?.id ?? 3,
    commentAuthor: 'janssenkm',
    commentBody: '/yantai sync',
    isPullRequestComment: false,
    receivedAt: '2026-12-27T06:02:00Z',
  });
  assert.equal(patchReceipt, 'sync:patch-pr-opened:deferred');
  const patchPr = (fake.prs.get(consumerGuard) ?? []).find((p) => p.headRef === 'chore/gov-sync-m0-1');
  assert.ok(patchPr);
  assert.equal(patchPr.state, 'open');

  // 3. 普通消费仓扩展标签与派生子类型：非管理员拒收，管理员多轮有界 /yantai sync 手动恢复并保留第三方标签，
  //    重复同步幂等零写，遇无受管前缀冲突标签返回 manual-required 且不覆盖手工标签。
  const consumerExt = 'yantai-extsync';
  fake.ensureRepo(consumerExt);
  fake.rulesets.set(consumerExt, [
    { ...desiredBaselineRuleset(), source_type: 'Repository', source: `${BRAND.orgName}/${consumerExt}` },
    { ...desiredGovChecksRuleset(ADMIN_APP_ID, REVIEWER_APP_ID), source_type: 'Repository', source: `${BRAND.orgName}/${consumerExt}` },
  ]);
  fake.files.set(
    consumerExt,
    new Map([
      ...Object.entries(managedFiles(consumerExt, hookFiles)),
      ...Object.entries(partialManagedFiles()),
      ...Object.entries(seedFiles(consumerExt)),
      [
        '.github/gov-ext/labels.json',
        JSON.stringify({ labels: [{ name: 'area:core', color: '0052cc', description: '核心领域' }] }),
      ],
      [
        '.github/gov-ext/issue-types.json',
        JSON.stringify({ subtypes: [{ name: 'adr', extends: 'Design', description: '架构决策' }] }),
      ],
    ])
  );
  const extStore = new Map<string, LabelDef>([
    ['javascript', { name: 'javascript', color: '168700', description: 'Pull requests that update javascript code' }],
  ]);
  labelStores.set(consumerExt, extStore);

  const extDenied = await handleQueueEvent(ctx, {
    deliveryId: 'd-58-ext-deny',
    event: 'issue_comment',
    action: 'created',
    repository: consumerExt,
    repositoryId: fake.repos.get(consumerExt)?.id ?? 4,
    commentAuthor: 'non-admin',
    commentBody: '/yantai sync',
    isPullRequestComment: false,
    receivedAt: '2026-12-27T06:03:00Z',
  });
  assert.equal(extDenied, 'comment:unauthorized');
  assert.equal(labelWriteCounts.get(consumerExt) ?? 0, 0);

  // 单轮消费仓 maxWrites=6，15 个目标标签分 3 轮管理员 /yantai sync 完成恢复。
  const receipts: string[] = [];
  for (let i = 1; i <= 3; i++) {
    receipts.push(
      await handleQueueEvent(ctx, {
        deliveryId: `d-58-ext-allow-${i}`,
        event: 'issue_comment',
        action: 'created',
        repository: consumerExt,
        repositoryId: fake.repos.get(consumerExt)?.id ?? 4,
        commentAuthor: 'janssenkm',
        commentBody: '/yantai sync',
        isPullRequestComment: false,
        receivedAt: `2026-12-27T06:0${3 + i}:00Z`,
      })
    );
  }
  assert.deepEqual(receipts, ['sync:up-to-date:partial', 'sync:up-to-date:partial', 'sync:up-to-date']);
  assert.equal(extStore.size, MANAGED_GOV_LABELS.length + COLLAB_DEFAULT_LABELS.length + 3);
  assert.equal(extStore.get('area:core')?.description, '[Ext] 核心领域');
  assert.equal(extStore.get('subtype:adr')?.description, '[Ext] Design 子类型：架构决策');
  assert.equal(extStore.get('javascript')?.description, 'Pull requests that update javascript code');

  const writesAfterSync = labelWriteCounts.get(consumerExt) ?? 0;
  const extIdempotent = await handleQueueEvent(ctx, {
    deliveryId: 'd-58-ext-idem',
    event: 'issue_comment',
    action: 'created',
    repository: consumerExt,
    repositoryId: fake.repos.get(consumerExt)?.id ?? 4,
    commentAuthor: 'janssenkm',
    commentBody: '/yantai sync',
    isPullRequestComment: false,
    receivedAt: '2026-12-27T06:07:00Z',
  });
  assert.equal(extIdempotent, 'sync:up-to-date');
  assert.equal(labelWriteCounts.get(consumerExt), writesAfterSync);

  // 人为植入无 [Ext] 标记的同名手工标签后，管理员手动 /yantai sync 返回 manual-required 且零覆盖。
  extStore.set('area:core', { name: 'area:core', color: '000000', description: '手工保留标签' });
  const extConflict = await handleQueueEvent(ctx, {
    deliveryId: 'd-58-ext-conflict',
    event: 'issue_comment',
    action: 'created',
    repository: consumerExt,
    repositoryId: fake.repos.get(consumerExt)?.id ?? 4,
    commentAuthor: 'janssenkm',
    commentBody: '/yantai sync',
    isPullRequestComment: false,
    receivedAt: '2026-12-27T06:08:00Z',
  });
  assert.equal(extConflict, 'sync:up-to-date:manual-required');
  assert.equal(extStore.get('area:core')?.description, '手工保留标签');
});
