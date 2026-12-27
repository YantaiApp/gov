// 确定性 PR 治理检查引擎（yantai/governance）。
// 本模块不导入任何 node:* 依赖，可在 Node.js 24 与 Cloudflare Workers 两侧直接复用。
import {
  BRAND,
  EXT_AGENTS_PATH,
  EXT_ISSUE_TYPES_PATH,
  EXT_LABELS_PATH,
  MANAGED_ATTRIBUTION,
  MANAGED_GITATTRIBUTES_BLOCK,
  MANAGED_GITIGNORE_BLOCK,
  MANAGED_GITIGNORE_PATH,
  MANAGED_SETTINGS_PATH,
  MANIFEST_PATH,
  appliesToMain,
  evaluateRulesets,
  extractRequiredRepoChecks,
  isForbiddenConsumerTemplatePath,
  isGovernanceSpecialRepo,
  isManagedPath,
  isPartialManagedPath,
  parseExtAgents,
  parseExtIssueTypes,
  parseExtLabels,
  validateRepoName,
  type RequiredStatusCheck,
} from '../core/index.ts';
import {
  computeAcceptanceDigest,
  computeIssueDigest,
  extractAutoReviewDigest,
  formatApprovalCommand,
  matchesAcceptanceDigest,
  parseApprovalComment,
  parseCheckRunActionId,
} from './acceptance.ts';
import {
  detectAiAttribution,
  isWriterBot,
  parsePrIssueReferences,
  validateCommitMessage,
} from './policy.ts';

export class BoundedPaginationError extends Error {
  readonly resource: string;
  readonly limit: number;

  constructor(resource: string, limit: number) {
    super(`${resource}数量超过有界分页上限 ${limit}，已明确阻断且禁止静默截断`);
    this.name = 'BoundedPaginationError';
    this.resource = resource;
    this.limit = limit;
  }
}

export async function collectBoundedPages<T>(
  fetchPage: (page: number, perPage: number) => Promise<readonly T[]>,
  limit: number,
  resourceLabel: string,
  perPage = 100
): Promise<readonly T[]> {
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    throw new RangeError(`${resourceLabel}分页上限必须为正整数`);
  }
  if (!Number.isSafeInteger(perPage) || perPage <= 0 || perPage > 100) {
    throw new RangeError('每页拉取大小必须在 1 至 100 之间');
  }

  const items: T[] = [];
  for (let page = 1; ; page++) {
    const chunk = await fetchPage(page, perPage);
    if (!Array.isArray(chunk)) {
      throw new Error(`${resourceLabel}第 ${page} 页响应无效`);
    }
    if (chunk.length === 0) break;

    if (items.length + chunk.length > limit) {
      throw new BoundedPaginationError(resourceLabel, limit);
    }
    items.push(...chunk);

    // 末页未满说明已无更多数据；若恰好达到上限且本页满额，必须多探测一页确认是否存在第 limit+1 条。
    if (chunk.length < perPage) break;
    if (items.length === limit) {
      const probe = await fetchPage(page + 1, perPage);
      if (!Array.isArray(probe)) {
        throw new Error(`${resourceLabel}探测页 ${page + 1} 响应无效`);
      }
      if (probe.length > 0) {
        throw new BoundedPaginationError(resourceLabel, limit);
      }
      break;
    }
  }
  return Object.freeze(items);
}

export type RepoSnapshot = Readonly<{
  id: number;
  owner: string;
  name: string;
  private: boolean;
  fork: boolean;
  archived: boolean;
  defaultBranch: string;
  objectFormat: string;
}>;

export type PullRequestSnapshot = Readonly<{
  number: number;
  state: string;
  draft: boolean;
  title: string;
  body: string;
  baseRef: string;
  baseSha: string;
  headSha: string;
  authorLogin: string;
}>;

export type PrFileEntry = Readonly<{
  filename: string;
  previousFilename?: string | null;
  status: string;
}>;

export type PrCommitEntry = Readonly<{
  sha: string;
  message: string;
  verified: boolean;
  authorName?: string | null;
  authorEmail?: string | null;
  authorLogin?: string | null;
  committerName?: string | null;
  committerEmail?: string | null;
  committerLogin?: string | null;
}>;

export type IssueMilestoneSnapshot = Readonly<{
  number: number;
  title: string;
  state: 'open' | 'closed';
}>;

export type IssueSnapshot = Readonly<{
  repositoryId: number;
  number: number;
  state: string;
  title: string;
  body: string;
  type: string | null;
  labels: readonly string[];
  milestone?: IssueMilestoneSnapshot | null;
  authorLogin?: string | null;
  isPullRequest?: boolean;
}>;

export type BlockerEntry = Readonly<{
  number?: number;
  state?: string | null;
  inaccessible?: boolean;
}>;

export type CheckRunSnapshot = Readonly<{
  name: string;
  status: string;
  conclusion: string | null;
  headSha?: string;
  appId?: number | null;
  completedAt?: string | null;
  outputSummary?: string | null;
  outputText?: string | null;
}>;

export type PrCommentEntry = Readonly<{
  id: number;
  authorLogin: string;
  body: string;
  createdAt: string;
  updatedAt: string;
}>;

export type ButtonApprovalInput = Readonly<{
  actorLogin: string;
  actionIdentifier: string;
  headSha: string;
  timestamp: string;
}>;

export type GovernanceContext = Readonly<{
  repo: RepoSnapshot;
  prNumber: number;
  adminAppId?: number;
  reviewerAppId?: number;
  enforceGovChecksRuleset?: boolean;
  buttonApproval?: ButtonApprovalInput;
}>;

export type GovernanceIO = Readonly<{
  getRulesets: (repo: string) => Promise<unknown[]>;
  getPullRequest: (repo: string, prNumber: number) => Promise<PullRequestSnapshot>;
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
  getFileContent: (owner: string, repo: string, path: string, ref: string) => Promise<string | null>;
  listCheckRuns: (repo: string, headSha: string) => Promise<readonly CheckRunSnapshot[]>;
  listPullComments: (repo: string, prNumber: number, page: number, perPage: number) => Promise<readonly PrCommentEntry[]>;
  getRevokedAt: (repositoryId: number, prNumber: number) => Promise<string | null>;
  isActiveOrgAdmin: (login: string) => Promise<boolean>;
}>;

export type GovernanceViolation = Readonly<{
  code: string;
  message: string;
}>;

export type GovernanceStage =
  | 'precheck'
  | 'awaiting-auto-review'
  | 'awaiting-human'
  | 'toctou-drift'
  | 'approved';

export type GovernanceEvaluation = Readonly<{
  status: 'blocked' | 'awaiting-human' | 'approved';
  stage: GovernanceStage;
  readyForHuman: boolean;
  approved: boolean;
  violations: readonly GovernanceViolation[];
  issueRef: Readonly<{ owner: string; repo: string; number: number; closesIssue: boolean }> | null;
  issueDigest: string | null;
  autoReviewDigest: string | null;
  acceptanceDigest: string | null;
  expectedCommand: string | null;
  approvalCommentId: number | null;
  approverLogin: string | null;
  headSha: string | null;
  baseSha: string | null;
}>;

const KNOWN_MANIFEST_VERSIONS = new Set<string>([BRAND.managedBaselineVersion]);
const NATIVE_TYPE_SET = new Set<string>(BRAND.nativeIssueTypes);
const FENCE_LINE_RE = /^[ ]{0,3}(`{3,}|~{3,})/;
// 合法 AC 行：仅接受无前导缩进的顶层任务列表项 `- [ ] AC-<N>` / `- [x] AC-<N>` / `- [X] AC-<N>`（N 为严格不补前导零的正整数）。
const VALID_AC_LINE_RE = /^-\s+\[[ xX]\]\s+AC-([1-9]\d*)(?=$|[\s:：,，.。;；)）\]】])/;
const ALERT_ISSUE_TITLE_PREFIXES = Object.freeze(['[投递异常]', '[配置漂移]'] as const);
const ADMIN_BOT_LOGIN = `${BRAND.appSlugs.admin}[bot]`.toLowerCase();

function leadingColumns(line: string): number {
  let col = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === ' ') col += 1;
    else if (ch === '\t') col += 4 - (col % 4);
    else break;
  }
  return col;
}

function stripHtmlCommentsForLine(
  line: string,
  state: { inComment: boolean }
): string {
  let out = '';
  let i = 0;
  while (i < line.length) {
    if (state.inComment) {
      const endIdx = line.indexOf('-->', i);
      if (endIdx === -1) {
        return out;
      }
      // 使用占位字符避免 `<!-- x -->- [ ] AC-1` 被误判为行首任务列表项。
      out += '\u0000';
      i = endIdx + 3;
      state.inComment = false;
      continue;
    }
    const startIdx = line.indexOf('<!--', i);
    if (startIdx === -1) {
      out += line.slice(i);
      break;
    }
    out += line.slice(i, startIdx);
    state.inComment = true;
    i = startIdx + 4;
  }
  return out;
}

function hasValidAcceptanceCriterion(body: string): boolean {
  let fenceChar: string | null = null;
  let fenceLen = 0;
  const commentState = { inComment: false };

  for (const rawLine of normalizeEol(body).split('\n')) {
    if (fenceChar !== null) {
      const fence = FENCE_LINE_RE.exec(rawLine);
      if (
        fence &&
        fence[1][0] === fenceChar &&
        fence[1].length >= fenceLen &&
        rawLine.trim().length === fence[1].length
      ) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }

    // 非注释态先跳过 4 空格/Tab 缩进代码块，防止代码块内未闭合 `<!--` 污染后续状态。
    if (!commentState.inComment && rawLine.trim().length > 0 && leadingColumns(rawLine) >= 4) {
      continue;
    }

    const line = stripHtmlCommentsForLine(rawLine, commentState);
    if (line.replace(/\u0000/g, '').trim().length === 0) {
      continue;
    }

    if (leadingColumns(line) >= 4) {
      continue;
    }

    const fenceOpen = FENCE_LINE_RE.exec(line);
    if (fenceOpen) {
      fenceChar = fenceOpen[1][0];
      fenceLen = fenceOpen[1].length;
      continue;
    }

    if (VALID_AC_LINE_RE.test(line)) {
      return true;
    }
  }
  return false;
}

function getIssuePlanningExemption(issue: IssueSnapshot): 'dependencies' | 'admin-alert' | null {
  if (issue.labels.some((label) => label.trim().toLowerCase() === 'dependencies')) {
    return 'dependencies';
  }
  const trimmedTitle = issue.title.trimStart();
  const isAlertTitle = ALERT_ISSUE_TITLE_PREFIXES.some((prefix) => trimmedTitle.startsWith(prefix));
  const authorLower = typeof issue.authorLogin === 'string' ? issue.authorLogin.trim().toLowerCase() : '';
  if (isAlertTitle && authorLower === ADMIN_BOT_LOGIN) {
    return 'admin-alert';
  }
  return null;
}

function validateIssuePlanningGates(issue: IssueSnapshot): GovernanceViolation[] {
  if (getIssuePlanningExemption(issue) !== null) {
    return [];
  }
  const out: GovernanceViolation[] = [];
  if (!hasValidAcceptanceCriterion(issue.body)) {
    out.push({
      code: 'issue-missing-ac',
      message: `主 Issue #${issue.number} 正文必须至少包含一条合法的验收条件（- [ ] AC-<N> 或 - [x] AC-<N>，<N> 为不补前导零的正整数，例如 AC-1，拒绝 AC-01 与 AC-0）`,
    });
  }
  const milestone = issue.milestone ?? null;
  if (!milestone) {
    out.push({
      code: 'issue-missing-milestone',
      message: `主 Issue #${issue.number} 必须关联一个开放的里程碑（缺失里程碑已阻断放行；仅 dependencies 标签单或 ${BRAND.appSlugs.admin}[bot] 自动运维告警单可豁免）`,
    });
  } else if (milestone.state !== 'open') {
    out.push({
      code: 'issue-closed-milestone',
      message: `主 Issue #${issue.number} 关联的里程碑「${milestone.title || `#${milestone.number}`}」当前状态为 ${milestone.state}，必须关联开放的里程碑`,
    });
  }
  return out;
}

function normalizeEol(text: string): string {
  return text.replace(/\r\n/g, '\n');
}

function extractExactManagedBlock(text: string): string | null {
  const start = BRAND.managedBlockStart;
  const end = BRAND.managedBlockEnd;
  const startIdx = text.indexOf(start);
  const endIdx = text.indexOf(end);
  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) return null;
  if (text.indexOf(start, startIdx + start.length) !== -1) return null;
  if (text.indexOf(end, endIdx + end.length) !== -1) return null;
  return text.slice(startIdx, endIdx + end.length);
}

function validatePartialManagedFileContent(path: string, content: string | null): string | null {
  if (content === null) {
    return `无法读取局部受管文件 ${path} 的提交内容`;
  }
  if (path === MANAGED_SETTINGS_PATH) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch {
      return `${MANAGED_SETTINGS_PATH} 不是合法 JSON`;
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return `${MANAGED_SETTINGS_PATH} 根节点必须是对象`;
    }
    const attr = (parsed as Record<string, unknown>).attribution;
    const valid =
      attr !== null &&
      typeof attr === 'object' &&
      !Array.isArray(attr) &&
      (attr as Record<string, unknown>).commit === MANAGED_ATTRIBUTION.commit &&
      (attr as Record<string, unknown>).pr === MANAGED_ATTRIBUTION.pr &&
      (attr as Record<string, unknown>).sessionUrl === MANAGED_ATTRIBUTION.sessionUrl;
    return valid ? null : `${MANAGED_SETTINGS_PATH} 中的受管 attribution 字段被修改或缺失`;
  }
  const expected = path === MANAGED_GITIGNORE_PATH ? MANAGED_GITIGNORE_BLOCK : MANAGED_GITATTRIBUTES_BLOCK;
  const actual = extractExactManagedBlock(normalizeEol(content));
  if (actual !== expected) {
    return `${path} 中的受管区块（${BRAND.managedBlockStart} .. ${BRAND.managedBlockEnd}）被修改、缺失或重复`;
  }
  return null;
}

function validateManifestContent(content: string | null): string | null {
  if (content === null) return `无法读取 ${MANIFEST_PATH}`;
  try {
    const parsed = JSON.parse(content) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return `${MANIFEST_PATH} 根节点必须是 JSON 对象`;
    }
    if (typeof parsed.version !== 'string' || !KNOWN_MANIFEST_VERSIONS.has(parsed.version)) {
      return `${MANIFEST_PATH} 包含不支持的基线版本`;
    }
    if (!parsed.files || typeof parsed.files !== 'object' || Array.isArray(parsed.files)) {
      return `${MANIFEST_PATH} 缺少合法的 files 字段`;
    }
    if (Object.hasOwn(parsed.files as object, MANIFEST_PATH)) {
      return `${MANIFEST_PATH} 不能包含自身摘要`;
    }
    return null;
  } catch {
    return `${MANIFEST_PATH} 不是合法 JSON`;
  }
}

function parseTimestampMs(iso: string | null | undefined): number | null {
  if (typeof iso !== 'string' || iso.trim().length === 0) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

export function pickLatestCheckRun(runs: readonly CheckRunSnapshot[]): CheckRunSnapshot | null {
  if (runs.length === 0) return null;
  let best = runs[0];
  for (let i = 1; i < runs.length; i++) {
    const cur = runs[i];
    const bestIncomplete = best.status !== 'completed';
    const curIncomplete = cur.status !== 'completed';
    // 未完成记录优先保留以便阻断过期通过状态。
    if (bestIncomplete !== curIncomplete) {
      if (curIncomplete) best = cur;
      continue;
    }
    const bestMs = parseTimestampMs(best.completedAt);
    const curMs = parseTimestampMs(cur.completedAt);
    if (bestMs !== null && curMs !== null) {
      if (curMs >= bestMs) best = cur;
    } else if (curMs !== null && bestMs === null) {
      best = cur;
    }
    // 任一或双方时间戳缺失/不可解析时，禁止以无有效时间戳的记录盲目覆盖已有记录。
  }
  return best;
}

export function validateRequiredRepoChecks(
  requiredChecks: readonly RequiredStatusCheck[],
  runs: readonly CheckRunSnapshot[],
  headSha: string
): GovernanceViolation[] {
  const violations: GovernanceViolation[] = [];
  for (const req of requiredChecks) {
    // 治理自有检查由独立门禁核验，不计入业务 CI。
    if (req.context === BRAND.checkGovernance || req.context === BRAND.checkAutoReview) {
      continue;
    }
    const byName = runs.filter((run) => run.name === req.context);
    if (byName.length === 0) {
      violations.push({
        code: 'required-check-missing',
        message: `缺少必需业务检查 ${req.context}`,
      });
      continue;
    }
    const bySource =
      req.integrationId === null
        ? byName
        : byName.filter((run) => run.appId === req.integrationId);
    if (bySource.length === 0) {
      const actualApps = [...new Set(byName.map((run) => String(run.appId ?? 'unknown')))].join(', ');
      violations.push({
        code: 'required-check-source-mismatch',
        message: `必需业务检查 ${req.context} 的来源 App ID（${actualApps}）与规则集声明的 ${req.integrationId} 不匹配`,
      });
      continue;
    }
    const byHead = bySource.filter((run) => run.headSha === undefined || run.headSha === headSha);
    if (byHead.length === 0) {
      const actualShas = [...new Set(bySource.map((run) => (run.headSha ?? 'unknown').slice(0, 7)))].join(', ');
      violations.push({
        code: 'required-check-head-mismatch',
        message: `必需业务检查 ${req.context} 的提交（${actualShas}）与当前 headSha（${headSha.slice(0, 7)}）不一致`,
      });
      continue;
    }
    const latest = pickLatestCheckRun(byHead)!;
    if (latest.status !== 'completed') {
      violations.push({
        code: 'required-check-incomplete',
        message: `必需业务检查 ${req.context} 尚未完成（当前状态：${latest.status || 'unknown'}）`,
      });
      continue;
    }
    if (latest.conclusion !== 'success') {
      violations.push({
        code: 'required-check-failed',
        message: `必需业务检查 ${req.context} 结论为 ${latest.conclusion ?? 'none'}，仅允许 success 放行`,
      });
    }
  }
  return violations;
}

function normalizeRequiredRepoChecksSnapshot(
  rulesets: unknown[],
  extracted: readonly RequiredStatusCheck[]
): string {
  const hasActiveRepoChecksRuleset =
    Array.isArray(rulesets) &&
    rulesets.some(
      (r) =>
        appliesToMain(r) &&
        typeof r === 'object' &&
        r !== null &&
        (r as Record<string, unknown>).name === BRAND.rulesetRepoChecks &&
        (r as Record<string, unknown>).enforcement === 'active'
    );
  const normalized = [...extracted]
    .map((item) => ({ context: item.context, integrationId: item.integrationId }))
    .sort((a, b) => {
      if (a.context < b.context) return -1;
      if (a.context > b.context) return 1;
      return (a.integrationId ?? -1) - (b.integrationId ?? -1);
    });
  return JSON.stringify({
    active: hasActiveRepoChecksRuleset,
    checks: normalized,
  });
}

function pickLatestAutoReviewRun(
  runs: readonly CheckRunSnapshot[],
  headSha: string,
  reviewerAppId?: number
): CheckRunSnapshot | null {
  const matched = runs.filter(
    (run) =>
      run.name === BRAND.checkAutoReview &&
      (reviewerAppId === undefined || run.appId === reviewerAppId) &&
      (run.headSha === undefined || run.headSha === headSha)
  );
  return pickLatestCheckRun(matched);
}

function buildResult(partial: {
  status: 'blocked' | 'awaiting-human' | 'approved';
  stage: GovernanceStage;
  readyForHuman: boolean;
  approved: boolean;
  violations: GovernanceViolation[];
  issueRef?: GovernanceEvaluation['issueRef'];
  issueDigest?: string | null;
  autoReviewDigest?: string | null;
  acceptanceDigest?: string | null;
  expectedCommand?: string | null;
  approvalCommentId?: number | null;
  approverLogin?: string | null;
  headSha?: string | null;
  baseSha?: string | null;
}): GovernanceEvaluation {
  return Object.freeze({
    status: partial.status,
    stage: partial.stage,
    readyForHuman: partial.readyForHuman,
    approved: partial.approved,
    violations: Object.freeze(partial.violations),
    issueRef: partial.issueRef ?? null,
    issueDigest: partial.issueDigest ?? null,
    autoReviewDigest: partial.autoReviewDigest ?? null,
    acceptanceDigest: partial.acceptanceDigest ?? null,
    expectedCommand: partial.expectedCommand ?? null,
    approvalCommentId: partial.approvalCommentId ?? null,
    approverLogin: partial.approverLogin ?? null,
    headSha: partial.headSha ?? null,
    baseSha: partial.baseSha ?? null,
  });
}

function rulesetsCompliant(
  rulesets: unknown[],
  repoName: string,
  adminAppId: number | undefined,
  reviewerAppId: number | undefined,
  enforceGovChecksRuleset: boolean
): GovernanceViolation | null {
  const evalResult = evaluateRulesets(rulesets, repoName, { adminAppId, reviewerAppId });
  if (evalResult.status !== 'compliant') {
    return {
      code: 'ruleset-non-compliant',
      message: `仓库规则集状态为 ${evalResult.status}：${evalResult.drift.join(', ')}`,
    };
  }
  if (enforceGovChecksRuleset && !evalResult.hasGovChecks) {
    return {
      code: 'gov-checks-ruleset-missing',
      message: `仓库缺少已激活的 ${BRAND.rulesetGovChecks} 规则集`,
    };
  }
  return null;
}

export async function evaluateGovernance(
  ctx: GovernanceContext,
  io: GovernanceIO
): Promise<GovernanceEvaluation> {
  const violations: GovernanceViolation[] = [];
  const { repo, prNumber } = ctx;
  const enforceGovChecks = ctx.enforceGovChecksRuleset === true;

  // 1. 仓库前提校验。
  if (repo.owner.toLowerCase() !== BRAND.orgName.toLowerCase()) {
    violations.push({ code: 'invalid-owner', message: `仅支持治理组织 ${BRAND.orgName} 的仓库` });
  }
  const nameCheck = validateRepoName(repo.name);
  if (!nameCheck.ok) {
    violations.push({ code: 'invalid-repo-name', message: nameCheck.reason ?? '仓库命名不符合规范' });
  }
  if (repo.private) {
    violations.push({ code: 'private-repo', message: '免费版组织不支持私有仓库强制规则集，已拒绝放行' });
  }
  if (repo.fork) {
    violations.push({ code: 'fork-repo', message: 'fork 仓库不受本治理引擎放行' });
  }
  if (repo.archived) {
    violations.push({ code: 'archived-repo', message: '已归档仓库禁止继续合入' });
  }
  if (repo.defaultBranch !== 'main') {
    violations.push({ code: 'invalid-default-branch', message: `默认分支须为 main，当前为 ${repo.defaultBranch}` });
  }
  if (repo.objectFormat.toLowerCase() !== 'sha256') {
    violations.push({ code: 'invalid-object-format', message: `仓库对象格式须为 sha256，当前为 ${repo.objectFormat}` });
  }

  // 2. Rulesets 快照 1 与 PR 快照 1。
  const [rulesets1, pr1] = await Promise.all([
    io.getRulesets(repo.name),
    io.getPullRequest(repo.name, prNumber),
  ]);
  const rulesetErr1 = rulesetsCompliant(rulesets1, repo.name, ctx.adminAppId, ctx.reviewerAppId, enforceGovChecks);
  if (rulesetErr1) violations.push(rulesetErr1);

  if (pr1.state !== 'open') {
    violations.push({ code: 'pr-not-open', message: `PR #${prNumber} 当前状态为 ${pr1.state}，仅开放 PR 允许检查` });
  }
  if (pr1.draft) {
    violations.push({ code: 'pr-draft', message: '草稿 PR 禁止进入正式治理放行流程' });
  }
  if (pr1.baseRef !== 'main') {
    violations.push({ code: 'invalid-base-branch', message: `PR 目标分支须为 main，当前为 ${pr1.baseRef}` });
  }

  // 若仓库或 PR 自身前提已失败，立即阻断。
  if (violations.length > 0) {
    return buildResult({
      status: 'blocked',
      stage: 'precheck',
      readyForHuman: false,
      approved: false,
      violations,
      headSha: pr1.headSha,
      baseSha: pr1.baseSha,
    });
  }

  // 3. 有界分页拉取 PR 文件与提交。
  let files: readonly PrFileEntry[];
  let commits: readonly PrCommitEntry[];
  try {
    [files, commits] = await Promise.all([
      collectBoundedPages(
        (page, perPage) => io.listPullFiles(repo.name, prNumber, page, perPage),
        BRAND.paginationLimits.files,
        'PR 变更文件'
      ),
      collectBoundedPages(
        (page, perPage) => io.listPullCommits(repo.name, prNumber, page, perPage),
        BRAND.paginationLimits.commits,
        'PR 提交'
      ),
    ]);
  } catch (error) {
    if (error instanceof BoundedPaginationError) {
      violations.push({ code: 'pagination-limit-exceeded', message: error.message });
      return buildResult({
        status: 'blocked',
        stage: 'precheck',
        readyForHuman: false,
        approved: false,
        violations,
        headSha: pr1.headSha,
        baseSha: pr1.baseSha,
      });
    }
    throw error;
  }

  if (commits.length === 0) {
    violations.push({ code: 'no-commits', message: 'PR 未包含任何提交记录' });
  }

  // 4. 逐提交校验签名、Conventional Commits 中文摘要与 AI 署名；同步校验 PR 正文 AI 署名。
  for (const commit of commits) {
    const shortSha = commit.sha.slice(0, 7);
    if (!commit.verified) {
      violations.push({ code: 'unsigned-commit', message: `提交 ${shortSha} 缺少已验证的 SSH 签名` });
    }
    const msgCheck = validateCommitMessage(commit.message, commit.authorLogin);
    for (const reason of msgCheck.reasons) {
      violations.push({ code: 'invalid-commit-message', message: `提交 ${shortSha}：${reason}` });
    }
    const aiHits = detectAiAttribution({
      authorName: commit.authorName,
      authorEmail: commit.authorEmail,
      authorLogin: commit.authorLogin,
      committerName: commit.committerName,
      committerEmail: commit.committerEmail,
      committerLogin: commit.committerLogin,
      text: commit.message,
    });
    for (const hit of aiHits) {
      violations.push({ code: 'ai-attribution', message: `提交 ${shortSha}：${hit.reason}` });
    }
  }

  for (const hit of detectAiAttribution({ text: pr1.body })) {
    violations.push({ code: 'ai-attribution', message: `PR 正文：${hit.reason}` });
  }

  // 5. 解析主引用并校验主 Issue 与阻塞依赖。
  const refResult = parsePrIssueReferences(pr1.title, pr1.body, repo.owner, repo.name);
  let issueRef: GovernanceEvaluation['issueRef'] = null;
  let issue1: IssueSnapshot | null = null;
  let issueDigest1: string | null = null;

  if (!refResult.ok || !refResult.primary) {
    for (const reason of refResult.reasons) {
      violations.push({ code: 'invalid-issue-ref', message: reason });
    }
  } else {
    const primary = refResult.primary;
    issueRef = Object.freeze({
      owner: primary.owner,
      repo: primary.repo,
      number: primary.number,
      closesIssue: primary.mode === 'Closes',
    });

    issue1 = await io.getIssue(primary.owner, primary.repo, primary.number);
    if (!issue1 || issue1.isPullRequest) {
      violations.push({
        code: 'issue-not-found',
        message: `主引用 ${primary.owner}/${primary.repo}#${primary.number} 不存在或不是有效 Issue`,
      });
    } else {
      if (issue1.state !== 'open') {
        violations.push({ code: 'issue-closed', message: `主 Issue #${issue1.number} 当前状态为 ${issue1.state}，必须处于开放状态` });
      }
      if (issue1.title.trim().length === 0 || issue1.body.trim().length === 0) {
        violations.push({ code: 'issue-empty', message: `主 Issue #${issue1.number} 的标题和正文均不能为空` });
      }
      if (!issue1.type || !NATIVE_TYPE_SET.has(issue1.type)) {
        violations.push({
          code: 'issue-invalid-type',
          message: `主 Issue #${issue1.number} 必须设置五类原生 Issue Type 之一（${BRAND.nativeIssueTypes.join('、')}）`,
        });
      } else if (issue1.state === 'open') {
        violations.push(...validateIssuePlanningGates(issue1));
      }

      // 若主 Issue 带有 subtype:* 标签，须核验已在对应仓库 .github/gov-ext/issue-types.json 登记且 extends 一致。
      const subtypeLabels = issue1.labels.filter((label) => label.startsWith('subtype:'));
      if (subtypeLabels.length > 0 && issue1.type && NATIVE_TYPE_SET.has(issue1.type)) {
        const sameRepo = primary.repo.toLowerCase() === repo.name.toLowerCase();
        const extTouched = sameRepo && files.some((f) => f.filename === EXT_ISSUE_TYPES_PATH);
        const refToRead = extTouched ? pr1.headSha : 'main';
        const rawTypesJson = await io.getFileContent(primary.owner, primary.repo, EXT_ISSUE_TYPES_PATH, refToRead);
        if (rawTypesJson === null) {
          violations.push({
            code: 'subtype-config-missing',
            message: `主 Issue 使用了派生子类型标签（${subtypeLabels.join(', ')}），但缺少 ${EXT_ISSUE_TYPES_PATH}`,
          });
        } else {
          try {
            const defs = parseExtIssueTypes(rawTypesJson);
            const byLabel = new Map(defs.map((d) => [d.labelName, d]));
            for (const label of subtypeLabels) {
              const def = byLabel.get(label);
              if (!def) {
                violations.push({
                  code: 'subtype-unregistered',
                  message: `派生子类型标签 ${label} 未在 ${EXT_ISSUE_TYPES_PATH} 中登记`,
                });
              } else if (def.extends !== issue1.type) {
                violations.push({
                  code: 'subtype-type-mismatch',
                  message: `派生子类型 ${label} 声明 extends=${def.extends}，与主 Issue 原生类型 ${issue1.type} 不一致`,
                });
              }
            }
          } catch (error) {
            violations.push({
              code: 'invalid-ext-issue-types',
              message: error instanceof Error ? error.message : `${EXT_ISSUE_TYPES_PATH} 校验失败`,
            });
          }
        }
      }

      // 校验原生 blocked_by 阻塞依赖（有界分页，上限 100）。
      try {
        const blockers = await collectBoundedPages(
          (page, perPage) => io.listBlockedBy(primary.owner, primary.repo, primary.number, page, perPage),
          BRAND.paginationLimits.dependencies,
          '主 Issue 阻塞依赖'
        );
        for (const blocker of blockers) {
          if (blocker.inaccessible) {
            violations.push({ code: 'inaccessible-blocker', message: `主 Issue #${issue1.number} 存在不可见的阻塞依赖，已阻断放行` });
          } else if (blocker.state !== 'closed') {
            violations.push({
              code: 'open-blocker',
              message: `主 Issue #${issue1.number} 仍被未关闭的 #${blocker.number ?? '?'} 阻塞`,
            });
          }
        }
      } catch (error) {
        if (error instanceof BoundedPaginationError) {
          violations.push({ code: 'pagination-limit-exceeded', message: error.message });
        } else {
          throw error;
        }
      }

      issueDigest1 = computeIssueDigest({
        title: issue1.title,
        body: issue1.body,
        state: issue1.state,
        type: issue1.type,
        labels: issue1.labels,
      });
    }
  }

  // 6. 校验受管只读文件保护（消费仓）与扩展区 JSON Schema（全部仓库）。
  const writerAuthor = isWriterBot(pr1.authorLogin);
  const extPaths = new Map<string, (content: string) => void>([
    [EXT_LABELS_PATH, (c) => { parseExtLabels(c); }],
    [EXT_ISSUE_TYPES_PATH, (c) => { parseExtIssueTypes(c); }],
    [EXT_AGENTS_PATH, (c) => { parseExtAgents(c); }],
  ]);

  for (const file of files) {
    if (
      repo.name.toLowerCase() !== BRAND.orgDefaultsRepo.toLowerCase() &&
      file.status !== 'removed' &&
      isForbiddenConsumerTemplatePath(file.filename)
    ) {
      violations.push({
        code: 'org-template-override-forbidden',
        message: `非 ${BRAND.orgName}/${BRAND.orgDefaultsRepo} 仓库禁止新增、修改或重命名至组织继承模板路径 ${file.filename}`,
      });
    }
    const touchedPaths = file.previousFilename ? [file.filename, file.previousFilename] : [file.filename];
    if (!isGovernanceSpecialRepo(repo.name)) {
      if (!writerAuthor) {
        for (const p of touchedPaths) {
          if (isManagedPath(p)) {
            violations.push({
              code: 'managed-file-unauthorized',
              message: `受管只读文件 ${p} 仅允许 ${BRAND.appSlugs.writer}[bot] 修改`,
            });
          }
        }
        if (isPartialManagedPath(file.filename)) {
          if (file.status === 'removed') {
            violations.push({
              code: 'partial-managed-deleted',
              message: `禁止删除局部受管文件 ${file.filename}`,
            });
          } else {
            const content = await io.getFileContent(repo.owner, repo.name, file.filename, pr1.headSha);
            const partialErr = validatePartialManagedFileContent(file.filename, content);
            if (partialErr) {
              violations.push({ code: 'partial-managed-tampered', message: partialErr });
            }
          }
        } else if (file.previousFilename && isPartialManagedPath(file.previousFilename)) {
          violations.push({
            code: 'partial-managed-renamed',
            message: `禁止重命名局部受管文件 ${file.previousFilename}`,
          });
        }
      } else if (file.filename === MANIFEST_PATH && file.status !== 'removed') {
        const content = await io.getFileContent(repo.owner, repo.name, MANIFEST_PATH, pr1.headSha);
        const manifestErr = validateManifestContent(content);
        if (manifestErr) {
          violations.push({ code: 'invalid-manifest', message: manifestErr });
        }
      }
    }

    const validator = extPaths.get(file.filename);
    if (validator && file.status !== 'removed') {
      const content = await io.getFileContent(repo.owner, repo.name, file.filename, pr1.headSha);
      if (content === null) {
        violations.push({ code: 'ext-file-unreadable', message: `无法读取扩展配置文件 ${file.filename}` });
      } else {
        try {
          validator(content);
        } catch (error) {
          violations.push({
            code: 'invalid-ext-schema',
            message: error instanceof Error ? error.message : `${file.filename} 校验失败`,
          });
        }
      }
    }
  }

  // 若前置客观规则失败，直接阻断且绝不产出确认命令。
  if (violations.length > 0 || !issueRef || !issueDigest1) {
    return buildResult({
      status: 'blocked',
      stage: 'precheck',
      readyForHuman: false,
      approved: false,
      violations,
      issueRef,
      issueDigest: issueDigest1,
      headSha: pr1.headSha,
      baseSha: pr1.baseSha,
    });
  }

  // 7. 必需业务 CI 门禁（以仓库是否激活 Yantai repository required checks Ruleset 为唯一权威来源）与本地独立审查门禁。
  const checkRuns = await io.listCheckRuns(repo.name, pr1.headSha);
  const requiredRepoChecks1 = extractRequiredRepoChecks(rulesets1);
  const requiredChecksSnapshot1 = normalizeRequiredRepoChecksSnapshot(rulesets1, requiredRepoChecks1);
  if (requiredRepoChecks1.length > 0) {
    const ciViolations = validateRequiredRepoChecks(requiredRepoChecks1, checkRuns, pr1.headSha);
    if (ciViolations.length > 0) {
      return buildResult({
        status: 'blocked',
        stage: 'precheck',
        readyForHuman: false,
        approved: false,
        violations: ciViolations,
        issueRef,
        issueDigest: issueDigest1,
        headSha: pr1.headSha,
        baseSha: pr1.baseSha,
      });
    }
  }

  const autoReviewRun = pickLatestAutoReviewRun(checkRuns, pr1.headSha, ctx.reviewerAppId);
  if (!autoReviewRun || autoReviewRun.status !== 'completed') {
    return buildResult({
      status: 'blocked',
      stage: 'awaiting-auto-review',
      readyForHuman: false,
      approved: false,
      violations: [
        {
          code: 'auto-review-incomplete',
          message: `等待本地独立审查 ${BRAND.checkAutoReview} 通过 Ed25519 签名提交明确结论，当前禁止推进至人工确认`,
        },
      ],
      issueRef,
      issueDigest: issueDigest1,
      headSha: pr1.headSha,
      baseSha: pr1.baseSha,
    });
  }
  if (autoReviewRun.conclusion !== 'success') {
    return buildResult({
      status: 'blocked',
      stage: 'awaiting-auto-review',
      readyForHuman: false,
      approved: false,
      violations: [
        {
          code: 'auto-review-failed',
          message: `本地独立审查 ${BRAND.checkAutoReview} 结论为不通过（${autoReviewRun.conclusion ?? 'none'}），须修复并重新审查通过后才可推进至人工确认`,
        },
      ],
      issueRef,
      issueDigest: issueDigest1,
      headSha: pr1.headSha,
      baseSha: pr1.baseSha,
    });
  }

  const autoReviewDigest =
    extractAutoReviewDigest(autoReviewRun.outputSummary) ??
    extractAutoReviewDigest(autoReviewRun.outputText);
  if (!autoReviewDigest) {
    return buildResult({
      status: 'blocked',
      stage: 'awaiting-auto-review',
      readyForHuman: false,
      approved: false,
      violations: [{ code: 'auto-review-digest-missing', message: `${BRAND.checkAutoReview} 报告缺少合法摘要标记，无法绑定证据` }],
      issueRef,
      issueDigest: issueDigest1,
      headSha: pr1.headSha,
      baseSha: pr1.baseSha,
    });
  }

  // 8. 计算证据绑定摘要并校验人工审批评论（含未编辑、管理员权限与严格晚于撤销时间）。
  const issueRepoId = issue1!.repositoryId;
  const acceptanceDigest = computeAcceptanceDigest({
    repositoryId: repo.id,
    issueRepositoryId: issueRepoId,
    issueNumber: issueRef.number,
    prNumber,
    baseSha: pr1.baseSha,
    headSha: pr1.headSha,
    protocolVersion: BRAND.checkProtocolVersion,
    issueDigest: issueDigest1,
    autoReviewDigest,
    closesIssue: issueRef.closesIssue,
  });
  const expectedCommand = formatApprovalCommand(issueRef.closesIssue, acceptanceDigest);

  let comments1: readonly PrCommentEntry[];
  try {
    comments1 = await collectBoundedPages(
      (page, perPage) => io.listPullComments(repo.name, prNumber, page, perPage),
      BRAND.paginationLimits.comments,
      'PR 评论'
    );
  } catch (error) {
    if (error instanceof BoundedPaginationError) {
      return buildResult({
        status: 'blocked',
        stage: 'precheck',
        readyForHuman: false,
        approved: false,
        violations: [{ code: 'pagination-limit-exceeded', message: error.message }],
        issueRef,
        issueDigest: issueDigest1,
        autoReviewDigest,
        acceptanceDigest,
        expectedCommand,
        headSha: pr1.headSha,
        baseSha: pr1.baseSha,
      });
    }
    throw error;
  }

  const revokedAt1 = await io.getRevokedAt(repo.id, prNumber);
  const revokedMs1 = revokedAt1 === null ? null : parseTimestampMs(revokedAt1);
  if (revokedAt1 !== null && revokedMs1 === null) {
    return buildResult({
      status: 'blocked',
      stage: 'precheck',
      readyForHuman: false,
      approved: false,
      violations: [{ code: 'invalid-revocation-timestamp', message: 'D1 撤销账本时间格式异常，已安全阻断' }],
      issueRef,
      issueDigest: issueDigest1,
      autoReviewDigest,
      acceptanceDigest,
      expectedCommand,
      headSha: pr1.headSha,
      baseSha: pr1.baseSha,
    });
  }

  const approvalNotes: GovernanceViolation[] = [];
  let matchedComment: PrCommentEntry | null = null;
  let matchedButton: ButtonApprovalInput | null = null;

  for (const comment of comments1) {
    const parsed = parseApprovalComment(comment.body);
    if (!parsed || parsed.kind === 'revoke') continue;
    if (!matchesAcceptanceDigest(parsed.digest, acceptanceDigest)) continue;
    if (parsed.closesIssue !== issueRef.closesIssue) {
      approvalNotes.push({
        code: 'approval-mode-mismatch',
        message: `评论 #${comment.id} 的审批指令模式与 PR 主引用（${issueRef.closesIssue ? 'Closes' : 'Refs'}）不一致`,
      });
      continue;
    }
    if (comment.createdAt !== comment.updatedAt) {
      approvalNotes.push({ code: 'approval-comment-edited', message: `审批评论 #${comment.id} 已被编辑，不予采信` });
      continue;
    }
    const createdMs = parseTimestampMs(comment.createdAt);
    if (createdMs === null) {
      approvalNotes.push({ code: 'approval-timestamp-invalid', message: `审批评论 #${comment.id} 时间戳无效` });
      continue;
    }
    if (revokedMs1 !== null && createdMs <= revokedMs1) {
      approvalNotes.push({
        code: 'approval-revoked',
        message: `审批评论 #${comment.id} 未严格晚于撤销时间（同秒无效），请重新确认`,
      });
      continue;
    }
    const isAdmin = await io.isActiveOrgAdmin(comment.authorLogin);
    if (!isAdmin) {
      approvalNotes.push({
        code: 'approval-not-admin',
        message: `审批评论 #${comment.id} 作者 ${comment.authorLogin} 不是活跃组织管理员`,
      });
      continue;
    }
    matchedComment = comment;
    break;
  }

  if (!matchedComment && ctx.buttonApproval) {
    const btn = ctx.buttonApproval;
    const parsedBtn = parseCheckRunActionId(btn.actionIdentifier);
    if (!parsedBtn) {
      approvalNotes.push({ code: 'button-action-invalid', message: 'Check Run 按钮标识格式无效' });
    } else if (btn.headSha !== pr1.headSha) {
      approvalNotes.push({ code: 'button-head-mismatch', message: 'Check Run 按钮绑定的提交已过期，请刷新后重试' });
    } else if (parsedBtn.closesIssue !== issueRef.closesIssue) {
      approvalNotes.push({
        code: 'button-mode-mismatch',
        message: `Check Run 按钮模式与 PR 主引用（${issueRef.closesIssue ? 'Closes' : 'Refs'}）不一致`,
      });
    } else if (!acceptanceDigest.startsWith(parsedBtn.digestPrefix)) {
      approvalNotes.push({ code: 'button-digest-mismatch', message: 'Check Run 按钮绑定的审查快照已变化，请重新确认' });
    } else {
      const btnMs = parseTimestampMs(btn.timestamp);
      if (btnMs === null) {
        approvalNotes.push({ code: 'button-timestamp-invalid', message: 'Check Run 按钮审批时间戳无效' });
      } else if (revokedMs1 !== null && btnMs <= revokedMs1) {
        approvalNotes.push({ code: 'button-revoked', message: 'Check Run 按钮审批未严格晚于撤销时间，请重新确认' });
      } else if (!(await io.isActiveOrgAdmin(btn.actorLogin))) {
        approvalNotes.push({ code: 'button-not-admin', message: `点击者 ${btn.actorLogin} 不是活跃组织管理员` });
      } else {
        matchedButton = btn;
      }
    }
  }

  if (!matchedComment && !matchedButton) {
    return buildResult({
      status: 'awaiting-human',
      stage: 'awaiting-human',
      readyForHuman: true,
      approved: false,
      violations: approvalNotes,
      issueRef,
      issueDigest: issueDigest1,
      autoReviewDigest,
      acceptanceDigest,
      expectedCommand,
      headSha: pr1.headSha,
      baseSha: pr1.baseSha,
    });
  }

  const approvalTimestamp = matchedComment ? matchedComment.createdAt : matchedButton!.timestamp;
  const approverLogin = matchedComment ? matchedComment.authorLogin : matchedButton!.actorLogin;

  // 9. TOCTOU 二次回读：确认审批通过瞬间 PR、主 Issue、Rulesets、评论及撤销账本均未发生漂移。
  const [pr2, issue2, rulesets2, comments2, revokedAt2] = await Promise.all([
    io.getPullRequest(repo.name, prNumber),
    io.getIssue(issueRef.owner, issueRef.repo, issueRef.number),
    io.getRulesets(repo.name),
    collectBoundedPages(
      (page, perPage) => io.listPullComments(repo.name, prNumber, page, perPage),
      BRAND.paginationLimits.comments,
      'PR 评论'
    ).catch((error) => {
      if (error instanceof BoundedPaginationError) return error;
      throw error;
    }),
    io.getRevokedAt(repo.id, prNumber),
  ]);

  const driftViolations: GovernanceViolation[] = [];
  if (
    pr2.state !== 'open' ||
    pr2.draft ||
    pr2.baseRef !== 'main' ||
    pr2.baseSha !== pr1.baseSha ||
    pr2.headSha !== pr1.headSha
  ) {
    driftViolations.push({ code: 'toctou-pr-drift', message: 'TOCTOU 回读发现 PR 状态或提交 SHA 已变化，请重新确认' });
  }

  if (!issue2 || issue2.isPullRequest || issue2.state !== 'open') {
    driftViolations.push({ code: 'toctou-issue-drift', message: 'TOCTOU 回读发现主 Issue 已关闭或不可用' });
  } else {
    const issueDigest2 = computeIssueDigest({
      title: issue2.title,
      body: issue2.body,
      state: issue2.state,
      type: issue2.type,
      labels: issue2.labels,
    });
    if (issueDigest2 !== issueDigest1) {
      driftViolations.push({ code: 'toctou-issue-changed', message: 'TOCTOU 回读发现主 Issue 内容已发生变化，请重新确认' });
    } else if (issue2.type && NATIVE_TYPE_SET.has(issue2.type)) {
      for (const v of validateIssuePlanningGates(issue2)) {
        driftViolations.push({ code: `toctou-${v.code}`, message: `TOCTOU 回读失败：${v.message}` });
      }
    }
  }

  const rulesetErr2 = rulesetsCompliant(rulesets2, repo.name, ctx.adminAppId, ctx.reviewerAppId, enforceGovChecks);
  if (rulesetErr2) {
    driftViolations.push({ code: 'toctou-ruleset-drift', message: `TOCTOU 回读失败：${rulesetErr2.message}` });
  }

  const requiredRepoChecks2 = extractRequiredRepoChecks(rulesets2);
  const requiredChecksSnapshot2 = normalizeRequiredRepoChecksSnapshot(rulesets2, requiredRepoChecks2);
  if (requiredChecksSnapshot2 !== requiredChecksSnapshot1) {
    driftViolations.push({
      code: 'toctou-required-checks-ruleset-drift',
      message: `TOCTOU 回读发现 ${BRAND.rulesetRepoChecks} 规则集启用状态或检查集合已发生变化，请重新评估`,
    });
  } else if (requiredRepoChecks2.length > 0) {
    const checkRuns2 = await io.listCheckRuns(repo.name, pr2.headSha);
    const ciDrift = validateRequiredRepoChecks(requiredRepoChecks2, checkRuns2, pr2.headSha);
    for (const v of ciDrift) {
      driftViolations.push({
        code: 'toctou-required-check-drift',
        message: `TOCTOU 回读失败：${v.message}`,
      });
    }
  }

  const revokedMs2 = revokedAt2 === null ? null : parseTimestampMs(revokedAt2);
  if (revokedAt2 !== null && revokedMs2 === null) {
    driftViolations.push({ code: 'toctou-revocation-invalid', message: 'TOCTOU 回读发现撤销账本时间格式异常' });
  } else if (revokedMs2 !== null) {
    const createdMs = parseTimestampMs(approvalTimestamp);
    if (createdMs === null || createdMs <= revokedMs2) {
      driftViolations.push({ code: 'toctou-revoked', message: 'TOCTOU 回读发现审批已被撤销（同秒无效）' });
    }
  }

  if (comments2 instanceof BoundedPaginationError) {
    driftViolations.push({ code: 'toctou-pagination-exceeded', message: comments2.message });
  } else if (matchedComment) {
    const rereadComment = comments2.find((c) => c.id === matchedComment!.id);
    if (
      !rereadComment ||
      rereadComment.body !== matchedComment.body ||
      rereadComment.createdAt !== matchedComment.createdAt ||
      rereadComment.updatedAt !== matchedComment.createdAt
    ) {
      driftViolations.push({ code: 'toctou-comment-drift', message: 'TOCTOU 回读发现原审批评论已被删除或编辑' });
    } else if (!(await io.isActiveOrgAdmin(rereadComment.authorLogin))) {
      driftViolations.push({ code: 'toctou-admin-drift', message: 'TOCTOU 回读发现审批人已不再是活跃组织管理员' });
    }
  } else if (!(await io.isActiveOrgAdmin(approverLogin))) {
    driftViolations.push({ code: 'toctou-admin-drift', message: 'TOCTOU 回读发现审批人已不再是活跃组织管理员' });
  }

  if (driftViolations.length > 0) {
    return buildResult({
      status: 'blocked',
      stage: 'toctou-drift',
      readyForHuman: false,
      approved: false,
      violations: driftViolations,
      issueRef,
      issueDigest: issueDigest1,
      autoReviewDigest,
      acceptanceDigest,
      expectedCommand,
      headSha: pr2.headSha,
      baseSha: pr2.baseSha,
    });
  }

  return buildResult({
    status: 'approved',
    stage: 'approved',
    readyForHuman: true,
    approved: true,
    violations: [],
    issueRef,
    issueDigest: issueDigest1,
    autoReviewDigest,
    acceptanceDigest,
    expectedCommand,
    approvalCommentId: matchedComment ? matchedComment.id : null,
    approverLogin,
    headSha: pr1.headSha,
    baseSha: pr1.baseSha,
  });
}
