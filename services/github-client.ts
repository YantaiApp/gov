// 四个私有 GitHub App 最小权限单仓令牌签发与 GitHub REST 适配器。
// 本模块不导入任何 node:* 依赖，可在 Cloudflare Workers 原生运行。
import {
  BRAND,
  COLLAB_DEFAULT_LABELS,
  reconcileLabels,
  type LabelDef,
  type ReconcileLabelsOptions,
  type ReconcileLabelsResult,
} from '../packages/core/index.ts';
import type {
  BlockerEntry,
  CheckRunSnapshot,
  IssueSnapshot,
  PrCommentEntry,
  PrCommitEntry,
  PrFileEntry,
  PullRequestSnapshot,
  RepoSnapshot,
} from '../packages/checks/index.ts';
import { mintAppJwt } from './security.ts';

export type AppRole = 'admin' | 'writer' | 'reviewer' | 'merger';

export type AppCredentials = Readonly<{
  appId: number;
  installationId: number;
  privateKeyPem: string;
}>;

export type FourAppCredentials = Readonly<Record<AppRole, AppCredentials>>;

export type RepoDetails = RepoSnapshot;

export type MilestoneSummary = Readonly<{
  number: number;
  title: string;
  state: string;
  description: string;
  creatorLogin: string;
}>;

export type OpenIssueSummary = Readonly<{
  number: number;
  title: string;
  state: string;
  milestoneNumber: number | null;
  body: string;
  authorLogin: string;
  type: string | null;
}>;

export type ClosedIssueSummary = Readonly<{
  number: number;
  state: string;
  milestone: Readonly<{ number: number; title: string; state: string }> | null;
}>;

export type BlockingIssueRef = Readonly<{
  owner?: string;
  repo?: string;
  number?: number;
  state?: string | null;
  isPullRequest?: boolean;
  inaccessible?: boolean;
}>;

export type PullRequestDetail = PullRequestSnapshot &
  Readonly<{
    headRef: string;
    labels: readonly string[];
    mergeSha?: string;
  }>;

export type GitHubGateway = Readonly<{
  listOrgRepos: (page?: number, perPage?: number) => Promise<readonly RepoDetails[]>;
  getRepo: (repo: string) => Promise<RepoDetails>;
  isEmptyRepo: (repo: string) => Promise<boolean>;
  alignRepoSettings: (repo: string) => Promise<void>;
  auditRepoSecuritySettings?: (repo: string, verifyOnboardingSettings?: boolean) => Promise<readonly string[]>;
  reconcileRepoLabels: (
    repo: string,
    customLabels?: readonly LabelDef[],
    options?: ReconcileLabelsOptions
  ) => Promise<ReconcileLabelsResult>;
  getRulesets: (repo: string) => Promise<unknown[]>;
  ensureRuleset: (
    repo: string,
    desired: Record<string, unknown>,
    existingRulesets?: readonly unknown[]
  ) => Promise<void>;
  listMilestones: (repo: string) => Promise<readonly MilestoneSummary[]>;
  createMilestone: (repo: string, title: string, description: string) => Promise<MilestoneSummary>;
  closeMilestone: (repo: string, milestoneNumber: number) => Promise<void>;
  listIssues: (repo: string, state: 'open' | 'all', milestoneNumber?: number) => Promise<readonly OpenIssueSummary[]>;
  createIssue: (
    repo: string,
    input: { title: string; body: string; milestoneNumber?: number; labels?: readonly string[]; type?: string }
  ) => Promise<OpenIssueSummary>;
  createIssueComment?: (repo: string, issueNumber: number, body: string) => Promise<void>;
  closeIssue: (repo: string, issueNumber: number) => Promise<ClosedIssueSummary>;
  createInitialRootCommit: (repo: string, files: Readonly<Record<string, string>>, message?: string) => Promise<string>;
  recoverOnboardingRoot: (repo: string, message: string, content: string) => Promise<string | null>;
  getBranchHead: (repo: string, branch: string) => Promise<string | null>;
  getCommitTree: (repo: string, sha: string) => Promise<string>;
  createBranch: (repo: string, branch: string, sha: string) => Promise<void>;
  createCommitWithFiles: (
    repo: string, baseSha: string, files: Readonly<Record<string, string>>, message: string
  ) => Promise<string>;
  upsertBranchWithFiles: (
    repo: string,
    branch: string,
    baseBranch: string,
    files: Readonly<Record<string, string>>,
    commitMessage: string
  ) => Promise<string>;
  listOpenPullRequests: (repo: string, page?: number, perPage?: number) => Promise<readonly PullRequestDetail[]>;
  findPullRequestByHead: (repo: string, headBranch: string, state?: 'open' | 'all') => Promise<PullRequestDetail | null>;
  createPullRequest: (
    repo: string,
    input: { title: string; body: string; head: string; base: string }
  ) => Promise<PullRequestDetail>;
  getPullRequest: (repo: string, prNumber: number) => Promise<PullRequestDetail>;
  listPullFiles: (repo: string, prNumber: number, page: number, perPage: number) => Promise<readonly PrFileEntry[]>;
  listPullCommits: (repo: string, prNumber: number, page: number, perPage: number) => Promise<readonly PrCommitEntry[]>;
  getIssue: (owner: string, repo: string, issueNumber: number) => Promise<IssueSnapshot | null>;
  listBlockedBy: (
    owner: string,
    repo: string,
    issueNumber: number,
    page: number,
    perPage: number
  ) => Promise<readonly BlockerEntry[]>;
  listBlocking?: (
    owner: string,
    repo: string,
    issueNumber: number,
    page: number,
    perPage: number
  ) => Promise<readonly BlockingIssueRef[]>;
  getFileContent: (owner: string, repo: string, path: string, ref: string) => Promise<string | null>;
  listCheckRuns: (repo: string, headSha: string) => Promise<readonly CheckRunSnapshot[]>;
  publishCheckRun: (
    role: 'admin' | 'reviewer',
    repo: string,
    input: {
      name: string;
      headSha: string;
      status: 'completed';
      conclusion: 'success' | 'failure' | 'action_required';
      title: string;
      summary: string;
      actions?: readonly Readonly<{ label: string; description: string; identifier: string }>[];
    }
  ) => Promise<void>;
  postPullReview: (repo: string, prNumber: number, commitId: string, body: string) => Promise<void>;
  listPullComments: (repo: string, prNumber: number, page: number, perPage: number) => Promise<readonly PrCommentEntry[]>;
  syncLabelOnPr: (repo: string, prNumber: number, label: string, present: boolean) => Promise<void>;
  squashMergePullRequest: (repo: string, prNumber: number, headSha: string, commitTitle?: string) => Promise<string>;
  deleteBranch: (repo: string, branch: string) => Promise<void>;
  isActiveOrgAdmin: (login: string) => Promise<boolean>;
}>;

export const ROLE_PERMISSIONS: Readonly<Record<AppRole, Readonly<Record<string, string>>>> = Object.freeze({
  admin: Object.freeze({
    administration: 'write',
    contents: 'read',
    issues: 'write',
    pull_requests: 'write',
    checks: 'write',
    members: 'read',
    metadata: 'read',
  }),
  writer: Object.freeze({
    contents: 'write',
    pull_requests: 'write',
    metadata: 'read',
  }),
  reviewer: Object.freeze({
    contents: 'read',
    pull_requests: 'write',
    checks: 'write',
    issues: 'read',
    metadata: 'read',
  }),
  merger: Object.freeze({
    contents: 'write',
    pull_requests: 'write',
    checks: 'read',
    metadata: 'read',
  }),
});

export type TokenMinterOptions = Readonly<{
  apiBaseUrl?: string;
  fetchImpl?: typeof fetch;
}>;

export async function mintRepoToken(
  role: AppRole,
  credentials: FourAppCredentials,
  repoName: string,
  options: TokenMinterOptions = {}
): Promise<string> {
  if (!repoName || repoName.includes('/') || repoName.includes('..')) {
    throw new TypeError(`非法的目标仓库名：${repoName}`);
  }
  const creds = credentials[role];
  const apiBase = (options.apiBaseUrl ?? 'https://api.github.com').replace(/\/+$/, '');
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const jwt = await mintAppJwt(creds.appId, creds.privateKeyPem);

  const response = await fetchImpl(`${apiBase}/app/installations/${creds.installationId}/access_tokens`, {
    method: 'POST',
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${jwt}`,
      'content-type': 'application/json',
      'user-agent': `${BRAND.orgName}-governance-worker`,
      'x-github-api-version': '2022-11-28',
    },
    // 严格绑定单个目标仓库与角色最小权限集合，禁止跨仓传递写权限令牌。
    body: JSON.stringify({
      repositories: [repoName],
      permissions: ROLE_PERMISSIONS[role],
    }),
  });

  if (!response.ok) {
    throw new Error(`签发 ${role} 单仓令牌失败（仓库 ${repoName}，HTTP ${response.status}）`);
  }
  const data = (await response.json()) as { token?: unknown };
  if (typeof data.token !== 'string' || data.token.length === 0) {
    throw new Error(`签发 ${role} 单仓令牌响应缺少 token 字段`);
  }
  return data.token;
}

const EXECUTABLE_HOOK_PATHS = new Set<string>([
  `${BRAND.hooksPath}/pre-commit`,
  `${BRAND.hooksPath}/commit-msg`,
  `${BRAND.hooksPath}/pre-push`,
]);

function encodeUtf8Base64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function decodeBase64Utf8(b64: string): string {
  const binary = atob(b64.replace(/\s+/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

function classifyObjectFormatFromSha(sha: string | null | undefined): string {
  if (typeof sha !== 'string') return 'unknown';
  if (/^[0-9a-f]{64}$/i.test(sha)) return 'sha256';
  if (/^[0-9a-f]{40}$/i.test(sha)) return 'sha1';
  return 'unknown';
}

function normalizeGitHubErrorMessage(message: string): string {
  return message.trim().toLowerCase().replace(/\.$/, '');
}

async function readGitHubErrorMessage(res: Response): Promise<string> {
  try {
    const text = await res.text();
    if (!text) return '';
    const parsed = JSON.parse(text) as { message?: unknown };
    return typeof parsed?.message === 'string' ? parsed.message : '';
  } catch {
    return '';
  }
}

function parseIssueRepoRef(raw: Record<string, unknown>): { owner: string; repo: string } | null {
  const repoObj = raw.repository as Record<string, unknown> | undefined;
  if (repoObj && typeof repoObj === 'object') {
    const name = typeof repoObj.name === 'string' ? repoObj.name.trim() : '';
    const ownerObj = repoObj.owner as Record<string, unknown> | undefined;
    const owner = typeof ownerObj?.login === 'string' ? ownerObj.login.trim() : '';
    if (owner && name) return { owner, repo: name };
    if (typeof repoObj.full_name === 'string') {
      const parts = repoObj.full_name.split('/');
      if (parts.length === 2 && parts[0].trim() && parts[1].trim()) {
        return { owner: parts[0].trim(), repo: parts[1].trim() };
      }
    }
  }
  if (typeof raw.repository_url === 'string') {
    const match = /\/repos\/([^/]+)\/([^/?#]+)$/.exec(raw.repository_url.trim());
    if (match && match[1] && match[2]) {
      return { owner: decodeURIComponent(match[1]), repo: decodeURIComponent(match[2]) };
    }
  }
  return null;
}

function mapRepo(raw: Record<string, unknown>): RepoDetails {
  const owner = raw.owner as Record<string, unknown> | undefined;
  const rawFormat =
    typeof raw.object_format === 'string' && raw.object_format.trim().length > 0
      ? raw.object_format.trim().toLowerCase()
      : 'unknown';
  return {
    id: Number(raw.id ?? 0),
    owner: String(owner?.login ?? BRAND.orgName),
    name: String(raw.name ?? ''),
    private: Boolean(raw.private),
    fork: Boolean(raw.fork),
    archived: Boolean(raw.archived),
    defaultBranch: String(raw.default_branch ?? 'main'),
    objectFormat: rawFormat,
  };
}

function mapIssueSummary(item: Record<string, unknown>): OpenIssueSummary {
  const milestone = item.milestone as Record<string, unknown> | null | undefined;
  const author = item.user as Record<string, unknown> | null | undefined;
  const type = item.type as Record<string, unknown> | null | undefined;
  return {
    number: Number(item.number ?? 0),
    title: String(item.title ?? ''),
    state: String(item.state ?? 'open'),
    milestoneNumber: typeof milestone?.number === 'number' ? milestone.number : null,
    body: String(item.body ?? ''),
    authorLogin: String(author?.login ?? ''),
    type: typeof type?.name === 'string' ? type.name : null,
  };
}

function mapMilestone(item: Record<string, unknown>): MilestoneSummary {
  const creator = item.creator as Record<string, unknown> | null | undefined;
  return {
    number: Number(item.number ?? 0),
    title: String(item.title ?? ''),
    state: String(item.state ?? 'open'),
    description: String(item.description ?? ''),
    creatorLogin: String(creator?.login ?? ''),
  };
}

function mapPrDetail(raw: Record<string, unknown>): PullRequestDetail {
  const base = raw.base as Record<string, unknown> | undefined;
  const head = raw.head as Record<string, unknown> | undefined;
  const user = raw.user as Record<string, unknown> | undefined;
  const labels = Array.isArray(raw.labels)
    ? raw.labels
        .map((l) => (l && typeof l === 'object' ? String((l as Record<string, unknown>).name ?? '') : ''))
        .filter(Boolean)
    : [];
  return {
    number: Number(raw.number ?? 0),
    state: String(raw.state ?? 'closed'),
    draft: Boolean(raw.draft),
    title: String(raw.title ?? ''),
    body: String(raw.body ?? ''),
    baseRef: String(base?.ref ?? ''),
    baseSha: String(base?.sha ?? ''),
    headRef: String(head?.ref ?? ''),
    headSha: String(head?.sha ?? ''),
    authorLogin: String(user?.login ?? ''),
    labels,
    ...(raw.merged === true && typeof raw.merge_commit_sha === 'string'
      ? { mergeSha: raw.merge_commit_sha }
      : {}),
  };
}

export function createGitHubGateway(
  credentials: FourAppCredentials,
  options: TokenMinterOptions = {}
): GitHubGateway {
  const apiBase = (options.apiBaseUrl ?? 'https://api.github.com').replace(/\/+$/, '');
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  // 仅在单次 gateway 实例（单次 Worker 调用）内复用令牌、不可变数字 repositoryId 与未变更的 security_and_analysis 快照，
  // 严格按 role:repo 隔离，不跨调用/跨角色/跨仓库共享；PATCH 仓库后立即失效对应快照。
  const tokenCache = new Map<string, Promise<string>>();
  const repoIdCache = new Map<string, number>();
  const repoSecurityCache = new Map<string, Record<string, { status?: string } | undefined>>();
  const CONFLICT_409 = Symbol('conflict409');

  function getRepoToken(role: AppRole, repoForToken: string): Promise<string> {
    const cacheKey = `${role}:${repoForToken}`;
    const existing = tokenCache.get(cacheKey);
    if (existing) return existing;
    const pending = mintRepoToken(role, credentials, repoForToken, options).catch((err) => {
      tokenCache.delete(cacheKey);
      throw err;
    });
    tokenCache.set(cacheKey, pending);
    return pending;
  }

  async function request<T>(
    role: AppRole,
    repoForToken: string,
    path: string,
    init: {
      method?: string;
      body?: unknown;
      allow404?: boolean;
      allowConflict409?: boolean;
      allowEmpty409?: 'null' | 'empty-array';
      allowMissingRef422?: boolean;
    } = {}
  ): Promise<T> {
    const token = await getRepoToken(role, repoForToken);
    const res = await fetchImpl(`${apiBase}${path}`, {
      method: init.method ?? 'GET',
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'user-agent': `${BRAND.orgName}-governance-worker`,
        'x-github-api-version': '2022-11-28',
        ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
    if (init.allow404 && res.status === 404) return null as T;
    if (init.allowConflict409 && res.status === 409) return CONFLICT_409 as T;
    if (init.allowEmpty409 && res.status === 409) {
      const message = await readGitHubErrorMessage(res);
      if (normalizeGitHubErrorMessage(message) === 'git repository is empty') {
        return (init.allowEmpty409 === 'empty-array' ? [] : null) as T;
      }
    }
    if (init.allowMissingRef422 && res.status === 422) {
      const message = await readGitHubErrorMessage(res);
      if (normalizeGitHubErrorMessage(message) === 'reference does not exist') return null as T;
    }
    if (!res.ok) {
      throw new Error(`GitHub API ${init.method ?? 'GET'} ${path} 失败（HTTP ${res.status}）`);
    }
    if (res.status === 204) return null as T;
    return (await res.json()) as T;
  }

  const gateway: GitHubGateway = {
    listOrgRepos: async (page = 1, perPage = 100) => {
      const rows = await request<Record<string, unknown>[]>(
        'admin',
        BRAND.govRepo,
        `/orgs/${BRAND.orgName}/repos?per_page=${perPage}&page=${page}`
      );
      return rows.map(mapRepo);
    },
    getRepo: async (repo) => {
      const raw = await request<Record<string, unknown>>('admin', repo, `/repos/${BRAND.orgName}/${repo}`);
      const mapped = mapRepo(raw);
      if (mapped.id > 0) {
        repoIdCache.set(`${mapped.owner.toLowerCase()}/${mapped.name.toLowerCase()}`, mapped.id);
      }
      if (raw.security_and_analysis && typeof raw.security_and_analysis === 'object') {
        repoSecurityCache.set(
          repo.toLowerCase(),
          raw.security_and_analysis as Record<string, { status?: string } | undefined>
        );
      }
      if (mapped.objectFormat !== 'unknown') return mapped;
      // GitHub REST GET /repos/{o}/{r} 实测不返回 object_format，改由默认分支提交 SHA 长度探测真实格式。
      const ref = await request<{ object?: { sha?: string } } | null>(
        'admin',
        repo,
        `/repos/${BRAND.orgName}/${repo}/git/ref/heads/${encodeURIComponent(mapped.defaultBranch)}`,
        { allow404: true, allowEmpty409: 'null' }
      );
      if (ref === null) {
        return { ...mapped, objectFormat: 'empty' };
      }
      return { ...mapped, objectFormat: classifyObjectFormatFromSha(ref.object?.sha) };
    },
    isEmptyRepo: async (repo) => {
      const refs = await request<unknown>(
        'admin', repo, `/repos/${BRAND.orgName}/${repo}/git/matching-refs/`,
        { allowEmpty409: 'empty-array' }
      );
      if (!Array.isArray(refs)) throw new Error('GitHub 未返回可核验的 Git 引用列表');
      return refs.length === 0;
    },
    alignRepoSettings: async (repo) => {
      repoSecurityCache.delete(repo.toLowerCase());
      await request('admin', repo, `/repos/${BRAND.orgName}/${repo}`, {
        method: 'PATCH',
        body: {
          has_wiki: false,
          allow_squash_merge: true,
          allow_merge_commit: false,
          allow_rebase_merge: false,
          allow_auto_merge: false,
          delete_branch_on_merge: true,
          security_and_analysis: {
            secret_scanning: { status: 'enabled' },
            secret_scanning_push_protection: { status: 'enabled' },
          },
        },
      });
      await request('admin', repo, `/repos/${BRAND.orgName}/${repo}/vulnerability-alerts`, { method: 'PUT' });
      await request('admin', repo, `/repos/${BRAND.orgName}/${repo}/automated-security-fixes`, { method: 'PUT' });
      await request('admin', repo, `/repos/${BRAND.orgName}/${repo}/private-vulnerability-reporting`, { method: 'PUT' });

      // 两个 Actions 权限端点均采用先读后写；若仓库禁用 Actions 则直接跳过，遇组织锁定 409 时回读区分已对齐与继承阻塞。
      const actionsPerms = await request<{
        enabled?: boolean;
        allowed_actions?: string;
        sha_pinning_required?: boolean;
      }>('admin', repo, `/repos/${BRAND.orgName}/${repo}/actions/permissions`);
      if (actionsPerms.enabled === false) {
        return;
      }
      if (actionsPerms.allowed_actions !== 'selected' || actionsPerms.sha_pinning_required !== true) {
        const res = await request<Record<string, unknown> | null | typeof CONFLICT_409>(
          'admin',
          repo,
          `/repos/${BRAND.orgName}/${repo}/actions/permissions`,
          {
            method: 'PUT',
            body: {
              enabled: true,
              allowed_actions: 'selected',
              sha_pinning_required: true,
            },
            allowConflict409: true,
          }
        );
        if (res === CONFLICT_409) {
          const recheck = await request<{ allowed_actions?: string; sha_pinning_required?: boolean }>(
            'admin',
            repo,
            `/repos/${BRAND.orgName}/${repo}/actions/permissions`
          );
          if (recheck.allowed_actions !== 'selected' || recheck.sha_pinning_required !== true) {
            throw new Error(`仓库 ${repo} 的 actions/permissions 被组织策略锁定且当前未对齐（HTTP 409）`);
          }
        }
      }

      const workflowPerms = await request<{
        default_workflow_permissions?: string;
        can_approve_pull_request_reviews?: boolean;
      }>('admin', repo, `/repos/${BRAND.orgName}/${repo}/actions/permissions/workflow`);
      if (
        workflowPerms.default_workflow_permissions !== 'read' ||
        workflowPerms.can_approve_pull_request_reviews !== false
      ) {
        const wfRes = await request<Record<string, unknown> | null | typeof CONFLICT_409>(
          'admin',
          repo,
          `/repos/${BRAND.orgName}/${repo}/actions/permissions/workflow`,
          {
            method: 'PUT',
            body: {
              default_workflow_permissions: 'read',
              can_approve_pull_request_reviews: false,
            },
            allowConflict409: true,
          }
        );
        if (wfRes === CONFLICT_409) {
          const recheckWf = await request<{
            default_workflow_permissions?: string;
            can_approve_pull_request_reviews?: boolean;
          }>('admin', repo, `/repos/${BRAND.orgName}/${repo}/actions/permissions/workflow`);
          if (
            recheckWf.default_workflow_permissions !== 'read' ||
            recheckWf.can_approve_pull_request_reviews !== false
          ) {
            throw new Error(`仓库 ${repo} 的 actions/permissions/workflow 被组织策略锁定且当前未对齐（HTTP 409）`);
          }
        }
      }
    },
    auditRepoSecuritySettings: async (repo, verifyOnboardingSettings) => {
      const drift: string[] = [];
      let saa = repoSecurityCache.get(repo.toLowerCase());
      if (!saa || verifyOnboardingSettings) {
        const repoData = await request<Record<string, unknown>>('admin', repo, `/repos/${BRAND.orgName}/${repo}`);
        saa = (repoData.security_and_analysis ?? {}) as Record<string, { status?: string } | undefined>;
        if (verifyOnboardingSettings) {
          const expected = {
            has_wiki: false, allow_squash_merge: true, allow_merge_commit: false,
            allow_rebase_merge: false, allow_auto_merge: false, delete_branch_on_merge: true,
          };
          for (const [key, value] of Object.entries(expected)) {
            if (repoData[key] !== value) drift.push(key);
          }
        }
      }
      if (saa.secret_scanning?.status !== 'enabled') drift.push('secret-scanning-disabled');
      if (saa.secret_scanning_push_protection?.status !== 'enabled') {
        drift.push('secret-scanning-push-protection-disabled');
      }

      // 使用文档化 GET /automated-security-fixes 检查 Dependabot 安全更新状态（区分 enabled 与 paused）。
      const autoFixes = await request<{ enabled?: boolean; paused?: boolean } | null>(
        'admin',
        repo,
        `/repos/${BRAND.orgName}/${repo}/automated-security-fixes`,
        { allow404: true }
      );
      if (autoFixes?.enabled !== true) {
        drift.push('dependabot-security-updates-disabled');
      } else if (autoFixes.paused === true) {
        drift.push('dependabot-security-updates-paused');
      }

      const pvr = await request<{ enabled?: boolean } | null>(
        'admin',
        repo,
        `/repos/${BRAND.orgName}/${repo}/private-vulnerability-reporting`,
        { allow404: true }
      );
      if (pvr?.enabled !== true) drift.push('private-vulnerability-reporting-disabled');

      const actionsPerms = await request<{
        enabled?: boolean;
        allowed_actions?: string;
        sha_pinning_required?: boolean;
      } | null>('admin', repo, `/repos/${BRAND.orgName}/${repo}/actions/permissions`, { allow404: true });
      if (actionsPerms?.enabled !== false) {
        if (actionsPerms?.allowed_actions !== 'selected') {
          drift.push('actions-allowed-actions-drift');
        }
        if (actionsPerms?.sha_pinning_required !== true) {
          drift.push('actions-sha-pinning-disabled');
        }
        const workflowPerms = await request<{
          default_workflow_permissions?: string;
          can_approve_pull_request_reviews?: boolean;
        } | null>('admin', repo, `/repos/${BRAND.orgName}/${repo}/actions/permissions/workflow`, { allow404: true });
        if (workflowPerms?.default_workflow_permissions !== 'read') {
          drift.push('actions-workflow-permissions-drift');
        }
        if (workflowPerms?.can_approve_pull_request_reviews !== false) {
          drift.push('actions-approve-pr-reviews-enabled');
        }
      }
      return drift;
    },
    reconcileRepoLabels: async (repo, customLabels = [], options) => {
      // reconcileLabels 内部已包含 MANAGED_GOV_LABELS，此处仅传入协作默认标签与消费仓扩展标签避免重复创建。
      const extras = [...COLLAB_DEFAULT_LABELS, ...customLabels].filter(
        (l, idx, arr) => arr.findIndex((x) => x.name.toLowerCase() === l.name.toLowerCase()) === idx
      );
      return reconcileLabels(
        extras,
        {
          list: () => request<unknown[]>('admin', repo, `/repos/${BRAND.orgName}/${repo}/labels?per_page=100`),
          create: (label) =>
            request('admin', repo, `/repos/${BRAND.orgName}/${repo}/labels`, { method: 'POST', body: label }),
          update: (name, label) =>
            request('admin', repo, `/repos/${BRAND.orgName}/${repo}/labels/${encodeURIComponent(name)}`, {
              method: 'PATCH',
              body: label,
            }),
        },
        options
      );
    },
    getRulesets: async (repo) => {
      const summaries = await request<Array<Record<string, unknown>>>(
        'admin',
        repo,
        `/repos/${BRAND.orgName}/${repo}/rulesets?includes_parents=false`
      );
      // GitHub REST 列表接口仅返回摘要（不含 conditions 与 rules），逐条回读详情。
      return Promise.all(
        summaries.map(async (item) => {
          const hasDetails =
            item &&
            typeof item === 'object' &&
            Object.hasOwn(item, 'conditions') &&
            Object.hasOwn(item, 'rules');
          if (hasDetails || typeof item?.id !== 'number' || !Number.isSafeInteger(item.id) || item.id <= 0) {
            return item;
          }
          return request<Record<string, unknown>>(
            'admin',
            repo,
            `/repos/${BRAND.orgName}/${repo}/rulesets/${item.id}`
          );
        })
      );
    },
    ensureRuleset: async (repo, desired, existingRulesets) => {
      const existing = Array.isArray(existingRulesets)
        ? (existingRulesets as Array<Record<string, unknown>>)
        : await request<Array<Record<string, unknown>>>(
            'admin',
            repo,
            `/repos/${BRAND.orgName}/${repo}/rulesets?includes_parents=false`
          );
      const hit = existing.find((r) => r && typeof r === 'object' && r.name === desired.name);
      if (hit && typeof hit.id === 'number' && Number.isSafeInteger(hit.id) && hit.id > 0) {
        await request('admin', repo, `/repos/${BRAND.orgName}/${repo}/rulesets/${hit.id}`, {
          method: 'PUT',
          body: desired,
        });
      } else {
        await request('admin', repo, `/repos/${BRAND.orgName}/${repo}/rulesets`, {
          method: 'POST',
          body: desired,
        });
      }
    },
    listMilestones: async (repo) => {
      const rows = await request<Array<Record<string, unknown>>>(
        'admin',
        repo,
        `/repos/${BRAND.orgName}/${repo}/milestones?state=all&per_page=100`
      );
      return rows.map(mapMilestone);
    },
    createMilestone: async (repo, title, description) => {
      const m = await request<Record<string, unknown>>('admin', repo, `/repos/${BRAND.orgName}/${repo}/milestones`, {
        method: 'POST',
        body: { title, description },
      });
      return mapMilestone(m);
    },
    closeMilestone: async (repo, milestoneNumber) => {
      await request('admin', repo, `/repos/${BRAND.orgName}/${repo}/milestones/${milestoneNumber}`, {
        method: 'PATCH',
        body: { state: 'closed' },
      });
    },
    listIssues: async (repo, state, milestoneNumber) => {
      const rows = await request<Array<Record<string, unknown>>>(
        'admin',
        repo,
        `/repos/${BRAND.orgName}/${repo}/issues?state=${state}&per_page=100` +
          (milestoneNumber === undefined ? '' : `&milestone=${milestoneNumber}`)
      );
      return rows.filter((item) => !item.pull_request).map(mapIssueSummary);
    },
    createIssue: async (repo, input) => {
      const item = await request<Record<string, unknown>>('admin', repo, `/repos/${BRAND.orgName}/${repo}/issues`, {
        method: 'POST',
        body: {
          title: input.title,
          body: input.body,
          ...(input.milestoneNumber !== undefined ? { milestone: input.milestoneNumber } : {}),
          ...(input.labels ? { labels: input.labels } : {}),
          ...(input.type ? { type: input.type } : {}),
        },
      });
      return mapIssueSummary(item);
    },
    createIssueComment: async (repo, issueNumber, body) => {
      await request('admin', repo, `/repos/${BRAND.orgName}/${repo}/issues/${issueNumber}/comments`, {
        method: 'POST',
        body: { body },
      });
    },
    closeIssue: async (repo, issueNumber) => {
      const item = await request<Record<string, unknown>>(
        'admin',
        repo,
        `/repos/${BRAND.orgName}/${repo}/issues/${issueNumber}`,
        {
          method: 'PATCH',
          body: { state: 'closed', state_reason: 'completed' },
        }
      );
      const milestone = item.milestone as Record<string, unknown> | null | undefined;
      return {
        number: Number(item.number ?? issueNumber),
        state: String(item.state ?? 'closed'),
        milestone:
          milestone && typeof milestone.number === 'number'
            ? {
                number: milestone.number,
                title: String(milestone.title ?? ''),
                state: String(milestone.state ?? 'open'),
              }
            : null,
      };
    },
    createInitialRootCommit: async (repo, files, message) => {
      let lastSha = '';
      for (const [path, content] of Object.entries(files)) {
        const res = await request<{ commit?: { sha?: string; parents?: readonly unknown[] } }>(
          'writer',
          repo,
          `/repos/${BRAND.orgName}/${repo}/contents/${path}`,
          {
            method: 'PUT',
            body: {
              message: message ?? `chore(gov): 初始化仓库 ${path}`,
              content: encodeUtf8Base64(content),
              branch: 'main',
            },
          }
        );
        if (message && res.commit?.parents?.length !== 0) {
          throw new Error('GitHub 未确认 M0 README 属于无父提交的根提交');
        }
        lastSha = String(res.commit?.sha ?? lastSha);
      }
      return lastSha;
    },
    recoverOnboardingRoot: async (repo, message, content) => {
      const raw = await request<{
        sha?: string;
        author?: { login?: string };
        commit?: { message?: string; verification?: { verified?: boolean } };
        parents?: readonly unknown[];
        files?: readonly { filename?: string; status?: string }[];
      }>('admin', repo, `/repos/${BRAND.orgName}/${repo}/commits/main`);
      if (!raw.sha || raw.author?.login !== `${BRAND.appSlugs.writer}[bot]` ||
          raw.commit?.message !== message || raw.commit.verification?.verified !== true ||
          raw.parents?.length !== 0 || raw.files?.length !== 1 ||
          raw.files[0].filename !== 'README.md' || raw.files[0].status !== 'added') {
        return null;
      }
      return await gateway.getFileContent(BRAND.orgName, repo, 'README.md', raw.sha) === content ? raw.sha : null;
    },
    getBranchHead: async (repo, branch) => {
      const ref = await request<{ object?: { sha?: string } } | null>(
        'admin', repo, `/repos/${BRAND.orgName}/${repo}/git/ref/heads/${branch.split('/').map(encodeURIComponent).join('/')}`,
        { allow404: true, allowEmpty409: 'null' }
      );
      if (ref === null) return null;
      if (!ref.object?.sha) throw new Error('GitHub 分支引用未返回提交 SHA');
      return ref.object.sha;
    },
    getCommitTree: async (repo, sha) => {
      const commit = await request<{ tree: { sha: string } }>(
        'writer', repo, `/repos/${BRAND.orgName}/${repo}/git/commits/${sha}`
      );
      return commit.tree.sha;
    },
    createBranch: async (repo, branch, sha) => {
      await request('writer', repo, `/repos/${BRAND.orgName}/${repo}/git/refs`, {
        method: 'POST',
        body: { ref: `refs/heads/${branch}`, sha },
      });
    },
    createCommitWithFiles: async (repo, baseSha, files, commitMessage) => {
      const baseCommit = await request<{ tree: { sha: string } }>(
        'writer',
        repo,
        `/repos/${BRAND.orgName}/${repo}/git/commits/${baseSha}`
      );
      const tree = await request<{ sha: string }>('writer', repo, `/repos/${BRAND.orgName}/${repo}/git/trees`, {
        method: 'POST',
        body: {
          base_tree: baseCommit.tree.sha,
          tree: Object.entries(files).map(([path, content]) => ({
            path,
            mode: EXECUTABLE_HOOK_PATHS.has(path) ? '100755' : '100644',
            type: 'blob',
            content,
          })),
        },
      });
      const commit = await request<{ sha: string }>('writer', repo, `/repos/${BRAND.orgName}/${repo}/git/commits`, {
        method: 'POST',
        body: { message: commitMessage, tree: tree.sha, parents: [baseSha] },
      });
      return commit.sha;
    },
    upsertBranchWithFiles: async (repo, branch, baseBranch, files, commitMessage) => {
      const baseRef = await request<{ object: { sha: string } }>(
        'writer', repo, `/repos/${BRAND.orgName}/${repo}/git/ref/heads/${baseBranch}`
      );
      const commitSha = await gateway.createCommitWithFiles(repo, baseRef.object.sha, files, commitMessage);
      const existingRef = await request<Record<string, unknown> | null>(
        'writer',
        repo,
        `/repos/${BRAND.orgName}/${repo}/git/ref/heads/${branch}`,
        { allow404: true }
      );
      if (existingRef) {
        await request('writer', repo, `/repos/${BRAND.orgName}/${repo}/git/refs/heads/${branch}`, {
          method: 'PATCH',
          body: { sha: commitSha, force: false },
        });
      } else {
        await request('writer', repo, `/repos/${BRAND.orgName}/${repo}/git/refs`, {
          method: 'POST',
          body: { ref: `refs/heads/${branch}`, sha: commitSha },
        });
      }
      return commitSha;
    },
    listOpenPullRequests: async (repo, page = 1, perPage = 100) => {
      const rows = await request<Array<Record<string, unknown>>>(
        'admin',
        repo,
        `/repos/${BRAND.orgName}/${repo}/pulls?state=open&sort=created&direction=asc&per_page=${perPage}&page=${page}`
      );
      return rows.map(mapPrDetail);
    },
    findPullRequestByHead: async (repo, headBranch, state = 'open') => {
      const rows = await request<Array<Record<string, unknown>>>(
        'admin',
        repo,
        `/repos/${BRAND.orgName}/${repo}/pulls?state=${state}&head=${encodeURIComponent(`${BRAND.orgName}:${headBranch}`)}`
      );
      return rows.length > 0 ? mapPrDetail(rows[0]) : null;
    },
    createPullRequest: async (repo, input) => {
      const raw = await request<Record<string, unknown>>('writer', repo, `/repos/${BRAND.orgName}/${repo}/pulls`, {
        method: 'POST',
        body: input,
      });
      return mapPrDetail(raw);
    },
    getPullRequest: async (repo, prNumber) =>
      mapPrDetail(await request('admin', repo, `/repos/${BRAND.orgName}/${repo}/pulls/${prNumber}`)),
    listPullFiles: async (repo, prNumber, page, perPage) => {
      const rows = await request<Array<Record<string, unknown>>>(
        'admin',
        repo,
        `/repos/${BRAND.orgName}/${repo}/pulls/${prNumber}/files?page=${page}&per_page=${perPage}`
      );
      return rows.map((f) => ({
        filename: String(f.filename ?? ''),
        previousFilename: typeof f.previous_filename === 'string' ? f.previous_filename : null,
        status: String(f.status ?? 'modified'),
      }));
    },
    listPullCommits: async (repo, prNumber, page, perPage) => {
      const rows = await request<Array<Record<string, unknown>>>(
        'admin',
        repo,
        `/repos/${BRAND.orgName}/${repo}/pulls/${prNumber}/commits?page=${page}&per_page=${perPage}`
      );
      return rows.map((c) => {
        const commit = c.commit as Record<string, unknown> | undefined;
        const author = commit?.author as Record<string, unknown> | undefined;
        const committer = commit?.committer as Record<string, unknown> | undefined;
        const verification = commit?.verification as Record<string, unknown> | undefined;
        const authorUser = c.author as Record<string, unknown> | null | undefined;
        const committerUser = c.committer as Record<string, unknown> | null | undefined;
        return {
          sha: String(c.sha ?? ''),
          message: String(commit?.message ?? ''),
          verified: verification?.verified === true,
          authorName: typeof author?.name === 'string' ? author.name : null,
          authorEmail: typeof author?.email === 'string' ? author.email : null,
          authorLogin: typeof authorUser?.login === 'string' ? authorUser.login : null,
          committerName: typeof committer?.name === 'string' ? committer.name : null,
          committerEmail: typeof committer?.email === 'string' ? committer.email : null,
          committerLogin: typeof committerUser?.login === 'string' ? committerUser.login : null,
        };
      });
    },
    getIssue: async (owner, repo, issueNumber) => {
      const raw = await request<Record<string, unknown> | null>(
        'admin',
        repo,
        `/repos/${owner}/${repo}/issues/${issueNumber}`,
        { allow404: true }
      );
      if (!raw) return null;
      const issueType = raw.type as Record<string, unknown> | null | undefined;
      const milestoneRaw = raw.milestone as Record<string, unknown> | null | undefined;
      const userRaw = raw.user as Record<string, unknown> | null | undefined;
      const labels = Array.isArray(raw.labels)
        ? raw.labels
            .map((l) => (l && typeof l === 'object' ? String((l as Record<string, unknown>).name ?? '') : ''))
            .filter(Boolean)
        : [];
      const milestone =
        milestoneRaw &&
        typeof milestoneRaw === 'object' &&
        typeof milestoneRaw.number === 'number' &&
        Number.isSafeInteger(milestoneRaw.number) &&
        milestoneRaw.number > 0
          ? {
              number: milestoneRaw.number,
              title: String(milestoneRaw.title ?? ''),
              state: (milestoneRaw.state === 'open' ? 'open' : 'closed') as 'open' | 'closed',
            }
          : null;
      const authorLogin =
        typeof userRaw?.login === 'string' && userRaw.login.trim().length > 0
          ? userRaw.login.trim()
          : null;
      const repoKey = `${owner.toLowerCase()}/${repo.toLowerCase()}`;
      let repositoryId = repoIdCache.get(repoKey);
      if (repositoryId === undefined) {
        const repoInfo = await request<Record<string, unknown>>('admin', repo, `/repos/${owner}/${repo}`);
        repositoryId = Number(repoInfo.id ?? 0);
        if (repositoryId > 0) {
          repoIdCache.set(repoKey, repositoryId);
        }
      }
      return {
        repositoryId,
        number: Number(raw.number ?? issueNumber),
        state: String(raw.state ?? 'closed'),
        title: String(raw.title ?? ''),
        body: String(raw.body ?? ''),
        type: typeof issueType?.name === 'string' ? issueType.name : null,
        labels,
        milestone,
        authorLogin,
        isPullRequest: Boolean(raw.pull_request),
      };
    },
    listBlockedBy: async (owner, repo, issueNumber, page, perPage) => {
      const rows = await request<Array<Record<string, unknown>> | null>(
        'admin',
        repo,
        `/repos/${owner}/${repo}/issues/${issueNumber}/dependencies/blocked_by?page=${page}&per_page=${perPage}`,
        { allow404: true }
      );
      if (!rows) return [];
      return rows.map((b) => ({
        number: typeof b.number === 'number' ? b.number : undefined,
        state: typeof b.state === 'string' ? b.state : null,
        inaccessible: b.state === undefined && b.number === undefined,
      }));
    },
    listBlocking: async (owner, repo, issueNumber, page, perPage) => {
      const rows = await request<Array<Record<string, unknown>> | null>(
        'admin',
        repo,
        `/repos/${owner}/${repo}/issues/${issueNumber}/dependencies/blocking?page=${page}&per_page=${perPage}`,
        { allow404: true }
      );
      if (!rows) return [];
      return rows.map((item) => {
        const num =
          typeof item.number === 'number' && Number.isSafeInteger(item.number) && item.number > 0
            ? item.number
            : null;
        const repoRef = parseIssueRepoRef(item);
        if (!num || !repoRef) {
          return { inaccessible: true };
        }
        return {
          owner: repoRef.owner,
          repo: repoRef.repo,
          number: num,
          state: typeof item.state === 'string' ? item.state : null,
          isPullRequest: Boolean(item.pull_request),
        };
      });
    },
    getFileContent: async (owner, repo, path, ref) => {
      const raw = await request<Record<string, unknown> | null>(
        'admin',
        repo,
        `/repos/${owner}/${repo}/contents/${path}?ref=${encodeURIComponent(ref)}`,
        { allow404: true }
      );
      if (!raw || typeof raw.content !== 'string') return null;
      return decodeBase64Utf8(raw.content);
    },
    listCheckRuns: async (repo, headSha) => {
      const data = await request<{ check_runs?: Array<Record<string, unknown>> }>(
        'admin',
        repo,
        `/repos/${BRAND.orgName}/${repo}/commits/${headSha}/check-runs?per_page=100`
      );
      return (data.check_runs ?? []).map((r) => {
        const app = r.app as Record<string, unknown> | undefined;
        const output = r.output as Record<string, unknown> | undefined;
        return {
          name: String(r.name ?? ''),
          status: String(r.status ?? ''),
          conclusion: typeof r.conclusion === 'string' ? r.conclusion : null,
          ...(typeof r.head_sha === 'string' ? { headSha: r.head_sha } : {}),
          appId: typeof app?.id === 'number' ? app.id : null,
          completedAt: typeof r.completed_at === 'string' ? r.completed_at : null,
          outputSummary: typeof output?.summary === 'string' ? output.summary : null,
          outputText: typeof output?.text === 'string' ? output.text : null,
        };
      });
    },
    publishCheckRun: async (role, repo, input) => {
      await request(role, repo, `/repos/${BRAND.orgName}/${repo}/check-runs`, {
        method: 'POST',
        body: {
          name: input.name,
          head_sha: input.headSha,
          status: input.status,
          conclusion: input.conclusion,
          output: { title: input.title, summary: input.summary },
          ...(input.actions && input.actions.length > 0 ? { actions: input.actions } : {}),
        },
      });
    },
    postPullReview: async (repo, prNumber, commitId, body) => {
      await request('reviewer', repo, `/repos/${BRAND.orgName}/${repo}/pulls/${prNumber}/reviews`, {
        method: 'POST',
        body: { commit_id: commitId, event: 'COMMENT', body },
      });
    },
    listPullComments: async (repo, prNumber, page, perPage) => {
      const rows = await request<Array<Record<string, unknown>>>(
        'admin',
        repo,
        `/repos/${BRAND.orgName}/${repo}/issues/${prNumber}/comments?page=${page}&per_page=${perPage}`
      );
      return rows.map((c) => {
        const user = c.user as Record<string, unknown> | undefined;
        return {
          id: Number(c.id ?? 0),
          authorLogin: String(user?.login ?? ''),
          body: String(c.body ?? ''),
          createdAt: String(c.created_at ?? ''),
          updatedAt: String(c.updated_at ?? ''),
        };
      });
    },
    syncLabelOnPr: async (repo, prNumber, label, present) => {
      if (present) {
        await request('admin', repo, `/repos/${BRAND.orgName}/${repo}/issues/${prNumber}/labels`, {
          method: 'POST',
          body: { labels: [label] },
        });
      } else {
        await request(
          'admin',
          repo,
          `/repos/${BRAND.orgName}/${repo}/issues/${prNumber}/labels/${encodeURIComponent(label)}`,
          { method: 'DELETE', allow404: true }
        );
      }
    },
    squashMergePullRequest: async (repo, prNumber, headSha, commitTitle) => {
      const res = await request<{ sha?: string }>(
        'merger',
        repo,
        `/repos/${BRAND.orgName}/${repo}/pulls/${prNumber}/merge`,
        {
          method: 'PUT',
          body: {
            merge_method: 'squash',
            sha: headSha,
            ...(commitTitle ? { commit_title: commitTitle } : {}),
          },
        }
      );
      return String(res.sha ?? '');
    },
    deleteBranch: async (repo, branch) => {
      await request('merger', repo, `/repos/${BRAND.orgName}/${repo}/git/refs/heads/${branch}`, {
        method: 'DELETE',
        allow404: true,
        allowMissingRef422: true,
      });
    },
    isActiveOrgAdmin: async (login) => {
      const res = await request<{ state?: string; role?: string } | null>(
        'admin',
        BRAND.govRepo,
        `/orgs/${BRAND.orgName}/memberships/${encodeURIComponent(login)}`,
        { allow404: true }
      );
      return res?.state === 'active' && res?.role === 'admin';
    },
  };
  return gateway;
}
