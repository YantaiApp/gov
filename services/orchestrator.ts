// 核心治理编排器：
// A. 全新空仓 repository.created 全自动 M0 接入
// B. 已有消费仓 M0.x 补丁同步（强制走三阶段人工确认，严禁自动合入）
// C. PR 三阶段检查、本地独立审查（Ed25519 验签提交明确通过/不通过）与受控自动 Squash 合并
// D. 15 分钟 PR 巡检与 6 小时配置漂移巡检及幂等告警 Issue
// 本模块不导入任何 node:* 依赖，可在 Cloudflare Workers 原生运行。
import {
  BRAND,
  TASK_TEMPLATE_SECTIONS,
  buildM0OnboardingBlueprint,
  buildM0PatchBlueprint,
  desiredBaselineRuleset,
  desiredGovChecksRuleset,
  evaluateRulesets,
  extractRequiredRepoChecks,
  EXT_ISSUE_TYPES_PATH,
  EXT_LABELS_PATH,
  isGovernanceSpecialRepo,
  managedFiles,
  mergeManagedFile,
  parseExtIssueTypes,
  parseExtLabels,
  partialManagedFiles,
  seedFiles,
  subtypeLabelsFromDefs,
  validateConsumerRepoName,
  validateRepoName,
  type LabelDef,
  type ReconcileLabelsResult,
} from '../packages/core/index.ts';
import {
  buildSubmittedReviewResult,
  evaluateGovernance,
  formatCheckRunActionId,
  parseApprovalComment,
  parsePrIssueReferences,
  pickLatestCheckRun,
  validateRequiredRepoChecks,
  type ButtonApprovalInput,
  type GovernanceEvaluation,
  type ReviewSubmissionPayload,
} from '../packages/checks/index.ts';
import {
  acquireRepoLease,
  getLatestRevocationAt,
  getOnboardingProgress,
  getSweepCursor,
  isAutomationEnabled,
  isLeaseBusyOutcome,
  recordRevocation,
  releaseRepoLease,
  resetSweepCursor,
  saveOnboardingProgress,
  upsertSweepCursor,
  verifyRepoLease,
  type D1Like,
} from './db.ts';
import type { GitHubGateway, MilestoneSummary, OpenIssueSummary, PullRequestDetail, RepoDetails } from './github-client.ts';
import type { QueueEventPayload } from './security.ts';

export { isLeaseBusyOutcome };

export const WORKER_SUBREQUEST_HARD_LIMIT = 46;
export const MERGE_FINALIZE_RESERVE = 8;

export class SubrequestBudgetExceededError extends Error {
  readonly used: number;
  readonly limit: number;

  constructor(used: number, limit: number) {
    super(`单次调用子请求已达硬上限 ${used}/${limit}，已主动熔断并留待下轮续跑`);
    this.name = 'SubrequestBudgetExceededError';
    this.used = used;
    this.limit = limit;
  }
}

export type OrchestratorContext = Readonly<{
  db: D1Like;
  gh: GitHubGateway;
  adminAppId: number;
  reviewerAppId: number;
  hookFiles?: Readonly<Record<string, string>>;
  now?: () => string;
  getSubrequestCount?: () => number;
  subrequestHardLimit?: number;
  logger?: (level: 'info' | 'error', message: string) => void;
}>;

export type OnboardingAdmissionStatus =
  | 'not-admitted'
  | 'in-progress'
  | 'onboarded'
  | 'recoverable-failure';

export type OnboardingResult = Readonly<{
  action: 'onboarded' | 'finalizing' | 'skipped' | 'manual-required' | 'lease-busy' | 'disabled';
  admissionStatus: OnboardingAdmissionStatus;
  reason?: string;
  milestoneNumber?: number;
  issueNumber?: number;
  prNumber?: number;
}>;

export type ConfigReconcileStatus = 'reconciled' | 'partial' | 'manual-required' | 'deferred';

export type PatchSyncResult = Readonly<{
  action: 'patch-pr-opened' | 'up-to-date' | 'conflict' | 'skipped' | 'lease-busy';
  configReconciled?: boolean;
  configStatus?: ConfigReconcileStatus;
  rulesetsRepaired?: boolean;
  labelConflicts?: readonly string[];
  pendingLabels?: readonly string[];
  milestoneTitle?: string;
  issueNumber?: number;
  prNumber?: number;
  conflicts?: readonly string[];
  reason?: string;
}>;

export type PrProcessResult = Readonly<{
  action: 'merged' | 'awaiting-human' | 'blocked' | 'merge-disabled' | 'skipped' | 'lease-busy';
  evaluation?: GovernanceEvaluation;
  mergeSha?: string;
  reason?: string;
}>;

export type SubmitReviewResult =
  | Readonly<{
      ok: true;
      passed: boolean;
      conclusion: 'success' | 'failure';
      digest: string;
      governanceAction: PrProcessResult['action'];
      governanceStatus: GovernanceEvaluation['status'] | 'skipped' | 'deferred';
    }>
  | Readonly<{
      ok: false;
      status: 403 | 409;
      code: 'repo-not-compliant' | 'lease-busy' | 'pr-not-open' | 'head-mismatch' | 'revoked';
      error: string;
    }>;

const AWAITING_APPROVAL_LABEL = BRAND.labelAwaitingApproval;
// 已登记为非阻塞辅助审查的第三方 App（chatgpt-codex-connector），未纳入必需检查 Ruleset 时永不阻断合并。
const NON_BLOCKING_AUXILIARY_APP_IDS: ReadonlySet<number> = new Set<number>([1144995]);
const SYNC_CMD_RE = /^\/yantai\s+sync$/;
const M0_PATCH_RE = /^M0\.(\d+)\b/;
const LEASE_BUSY_REASON = '仓库当前正由其他任务持有租约';
const LEASE_LOST_REASON = '仓库租约已过期或被其他任务接管，已停止后续写入';
// 单轮 /yantai sync 标签写入预算：为鉴权、安全/Actions 对齐、Ruleset 详情/更新、文件读取与回读预留安全余量，避免触及 50 次 subrequest 上限。
const CONSUMER_SYNC_LABEL_MAX_WRITES = 6;
const GOV_SYNC_LABEL_MAX_WRITES = 20;
// 单次依赖变化事件的有界查询与重评预算：超出安全边界时停止扩展并记录脱敏日志，交由 */15 * * * * PR 巡检兜底。
export const DEPENDENCY_MAX_BLOCKING_ISSUES = 100;
export const DEPENDENCY_MAX_TARGET_REPOS = 5;
export const DEPENDENCY_MAX_OPEN_PRS_PER_REPO = 100;
export const DEPENDENCY_MAX_PR_REEVALS_PER_EVENT = 2;
export const DEPENDENCY_EVENT_SUBREQUEST_BUDGET = WORKER_SUBREQUEST_HARD_LIMIT;
export const DEPENDENCY_PR_REEVAL_RESERVE = 30;
const PR_SWEEP_CURSOR_KEY = 'pr_sweep';
const SWEEP_PAGE_SIZE = 100;
const SWEEP_PR_RESERVE = 30;
const SWEEP_CLEAN_START_MAX_USED = 6;

function summarizeConfigReconcile(labelRes: ReconcileLabelsResult): {
  configReconciled: boolean;
  configStatus: ConfigReconcileStatus;
  labelConflicts?: readonly string[];
  pendingLabels?: readonly string[];
} {
  if (labelRes.pending.length > 0) {
    return {
      configReconciled: false,
      configStatus: 'partial',
      pendingLabels: labelRes.pending,
      ...(labelRes.conflicts.length > 0 ? { labelConflicts: labelRes.conflicts } : {}),
    };
  }
  if (labelRes.conflicts.length > 0) {
    return {
      configReconciled: false,
      configStatus: 'manual-required',
      labelConflicts: labelRes.conflicts,
    };
  }
  return { configReconciled: true, configStatus: 'reconciled' };
}

function isCompliantPublicRepo(
  repo: RepoDetails,
  allowGovRepos = false,
  allowEmptyObjectFormat = false
): { ok: boolean; reason?: string } {
  if (repo.owner.toLowerCase() !== BRAND.orgName.toLowerCase()) {
    return { ok: false, reason: '非本组织仓库' };
  }
  if (repo.private) return { ok: false, reason: '跳过私有仓库' };
  if (repo.fork) return { ok: false, reason: '跳过 fork 仓库' };
  if (repo.archived) return { ok: false, reason: '跳过已归档仓库' };
  const fmt = repo.objectFormat.toLowerCase();
  if (fmt === 'sha1') {
    return { ok: false, reason: '对象格式为 sha1，治理要求 sha256' };
  }
  if (fmt === 'empty') {
    if (!allowEmptyObjectFormat) {
      return { ok: false, reason: '仓库为空且对象格式尚未确认为 sha256' };
    }
  } else if (fmt !== 'sha256') {
    return { ok: false, reason: `无法确认对象格式为 sha256（当前为 ${fmt || 'unknown'}）` };
  }
  const check = allowGovRepos ? validateRepoName(repo.name) : validateConsumerRepoName(repo.name);
  if (!check.ok) return { ok: false, reason: check.reason };
  return { ok: true };
}

function buildDesiredConsumerBundle(
  repoName: string,
  hookFiles: Readonly<Record<string, string>>
): Readonly<Record<string, string>> {
  return {
    ...managedFiles(repoName, hookFiles),
    ...partialManagedFiles(),
    ...seedFiles(repoName),
  };
}

function nextPatchNumber(existingTitles: readonly string[]): number {
  let max = 0;
  for (const title of existingTitles) {
    const match = M0_PATCH_RE.exec(title);
    if (match) {
      const n = Number(match[1]);
      if (Number.isSafeInteger(n) && n > max) max = n;
    }
  }
  return max + 1;
}

export async function runEmptyRepoOnboarding(
  ctx: OrchestratorContext,
  repoName: string,
  holder: string,
  expectedRepoId?: number
): Promise<OnboardingResult> {
  const getNow = ctx.now ?? (() => new Date().toISOString());
  const nowIso = getNow();
  const repo = await ctx.gh.getRepo(repoName);
  if (expectedRepoId !== undefined && expectedRepoId !== repo.id) {
    return {
      action: 'manual-required',
      admissionStatus: 'not-admitted',
      reason: '投递中的仓库 ID 与当前仓库不一致',
    };
  }
  const check = isCompliantPublicRepo(repo, false, true);
  if (!check.ok) {
    return { action: 'skipped', admissionStatus: 'not-admitted', reason: check.reason };
  }
  if (repo.defaultBranch !== 'main') {
    return {
      action: 'manual-required',
      admissionStatus: 'not-admitted',
      reason: 'M0 接入要求默认分支为 main',
    };
  }

  const enabled = await isAutomationEnabled(ctx.db, 'onboarding_enabled');
  if (!enabled) {
    return {
      action: 'disabled',
      admissionStatus: 'recoverable-failure',
      reason: 'D1 开关 onboarding_enabled 未开启',
    };
  }

  const leaseHolder = `${holder}:${crypto.randomUUID()}`;
  const leased = await acquireRepoLease(ctx.db, repo.name, leaseHolder, nowIso);
  if (!leased) {
    return {
      action: 'lease-busy',
      admissionStatus: 'recoverable-failure',
      reason: '仓库当前正由其他任务持有租约',
    };
  }
  const ensureLease = () => verifyRepoLease(ctx.db, repo.name, leaseHolder, getNow());

  try {
    let progress = await getOnboardingProgress(ctx.db, repo.id);
    if (progress?.completed) {
      return { action: 'skipped', admissionStatus: 'onboarded', reason: 'M0 接入已完成' };
    }

    let main = await ctx.gh.getBranchHead(repo.name, 'main');
    const m0Blueprint = buildM0OnboardingBlueprint(repo.name);
    const knownMilestones = (await ctx.gh.listMilestones(repo.name))
      .filter((m) => m.title === m0Blueprint.milestone.title);
    let [m0] = knownMilestones;
    if (!progress && m0?.state === 'closed') {
      return {
        action: 'manual-required',
        admissionStatus: 'not-admitted',
        reason: '发现同名已关闭 M0 里程碑，但缺少可信接入进度与治理核验记录，未认定为已接入且未改动已有内容，请人工核验',
      };
    }
    if (!progress && (main || m0)) {
      return {
        action: 'manual-required',
        admissionStatus: 'not-admitted',
        reason: '仓库已存在提交或 M0 记录（缺少可信接入进度），未执行 M0 自动接入且未改动已有内容，请人工核验',
      };
    }
    // 主分支缺失并不能证明空仓。首次写入前须排除已有的其他分支、标签和引用。
    if (!main && !progress?.root_sha && !(await ctx.gh.isEmptyRepo(repo.name))) {
      return {
        action: 'manual-required',
        admissionStatus: 'not-admitted',
        reason: 'main 缺失，但仓库仍存在其他 Git 引用',
      };
    }
    if (!(await ensureLease())) {
      return { action: 'lease-busy', admissionStatus: 'recoverable-failure', reason: LEASE_LOST_REASON };
    }
    if (!progress) {
      progress = {
        root_sha: null, branch_sha: null, milestone_number: null, issue_number: null, pr_number: null, completed: 0,
      };
      await saveOnboardingProgress(ctx.db, repo.id, progress);
    }

    if (!progress.root_sha) {
      if (!(await ensureLease())) {
        return { action: 'lease-busy', admissionStatus: 'recoverable-failure', reason: LEASE_LOST_REASON };
      }
      const content = `# ${repo.name}\n`;
      const message = `chore(gov): 初始化仓库 README.md（${repo.id}）`;
      const rootSha = main
        ? await ctx.gh.recoverOnboardingRoot(repo.name, message, content)
        : await ctx.gh.createInitialRootCommit(repo.name, { 'README.md': content }, message);
      if (rootSha && /^[0-9a-f]{40}$/i.test(rootSha)) {
        return {
          action: 'manual-required',
          admissionStatus: 'not-admitted',
          reason: '试探根提交后检测到对象格式为 sha1（要求 sha256），已停止接入；未创建规则集、标签、里程碑或修改仓库设置',
        };
      }
      if (!rootSha || !/^[0-9a-f]{64}$/i.test(rootSha)) {
        return {
          action: 'manual-required',
          admissionStatus: 'recoverable-failure',
          reason: '无法确认 main 为本次接入创建的 SHA-256 根提交',
        };
      }
      progress.root_sha = rootSha;
      await saveOnboardingProgress(ctx.db, repo.id, progress);
      main = await ctx.gh.getBranchHead(repo.name, 'main');
    }

    const branch = 'chore/gov-sync-m0';
    const title = `chore(gov): 初始化 ${BRAND.managedBaselineVersion} 治理基线`;
    let pr = progress.pr_number ? await ctx.gh.getPullRequest(repo.name, progress.pr_number) : null;
    if (main !== (pr?.mergeSha ?? progress.root_sha)) {
      return {
        action: 'manual-required',
        admissionStatus: 'recoverable-failure',
        reason: 'main 已变更，已停止 M0 自动接入',
      };
    }

    const adminLogin = `${BRAND.appSlugs.admin}[bot]`;
    const trustedMilestone = (item: MilestoneSummary) =>
      item.title === m0Blueprint.milestone.title && item.description === m0Blueprint.milestone.description &&
      item.creatorLogin === adminLogin && Number.isSafeInteger(item.number) && item.number > 0;

    if (knownMilestones.length > 1 || (m0 && !trustedMilestone(m0)) ||
        (progress.milestone_number !== null && m0?.number !== progress.milestone_number)) {
      return {
        action: 'manual-required',
        admissionStatus: 'recoverable-failure',
        reason: 'M0 里程碑与可信接入记录不符',
      };
    }

    if (!m0 && !pr?.mergeSha) {
      if (!(await ensureLease())) {
        return { action: 'lease-busy', admissionStatus: 'recoverable-failure', reason: LEASE_LOST_REASON };
      }
      // 先对齐设置、标签与基线规则，再创建接入里程碑。恢复时避免重复写入。
      await ctx.gh.alignRepoSettings(repo.name);
      await ctx.gh.reconcileRepoLabels(repo.name);
      await ctx.gh.ensureRuleset(repo.name, desiredBaselineRuleset());
    }

    if (!m0) {
      if (!(await ensureLease())) {
        return { action: 'lease-busy', admissionStatus: 'recoverable-failure', reason: LEASE_LOST_REASON };
      }
      m0 = await ctx.gh.createMilestone(repo.name, m0Blueprint.milestone.title, m0Blueprint.milestone.description);
      if (!trustedMilestone(m0)) {
        return {
          action: 'manual-required',
          admissionStatus: 'recoverable-failure',
          reason: 'GitHub 未确认 M0 里程碑由治理 App 创建',
        };
      }
    }
    if (progress.milestone_number === null) {
      progress.milestone_number = m0.number;
      await saveOnboardingProgress(ctx.db, repo.id, progress);
    }

    const milestoneNumber = m0.number;
    // 兼容部署前旧版 Worker 已创建的在途 M0 接入单（仅允许精确匹配去除 `- [ ] AC-1 ` 前缀的唯一旧版正文）。
    const legacyM0IssueBody = m0Blueprint.issue.body.replace(
      `${TASK_TEMPLATE_SECTIONS[3]}\n\n- [ ] AC-1 `,
      `${TASK_TEMPLATE_SECTIONS[3]}\n\n`
    );
    const trustedIssueBodies = new Set<string>([m0Blueprint.issue.body, legacyM0IssueBody]);
    const isTrustedIssue = (item: OpenIssueSummary) =>
      Number.isSafeInteger(item.number) && item.number > 0 && item.milestoneNumber === milestoneNumber &&
      item.authorLogin === adminLogin && item.type === m0Blueprint.issue.type &&
      item.title === m0Blueprint.issue.title && trustedIssueBodies.has(item.body);
    const issues = await ctx.gh.listIssues(repo.name, 'all', milestoneNumber);
    let m0Issue: OpenIssueSummary | undefined;
    if (progress.issue_number !== null) {
      m0Issue = issues.find((issue) => issue.number === progress.issue_number);
      if (!m0Issue || !isTrustedIssue(m0Issue)) {
        return {
          action: 'manual-required',
          admissionStatus: 'recoverable-failure',
          reason: 'M0 接入单与可信接入记录不符',
        };
      }
    } else {
      const candidates = issues.filter(
        (issue) => issue.title === m0Blueprint.issue.title || trustedIssueBodies.has(issue.body)
      );
      if (candidates.length > 1 || (candidates[0] && !isTrustedIssue(candidates[0]))) {
        return {
          action: 'manual-required',
          admissionStatus: 'recoverable-failure',
          reason: '发现同名或同内容 Issue，无法唯一确认治理 App 的接入单',
        };
      }
      if (!candidates[0] && !(await ensureLease())) {
        return { action: 'lease-busy', admissionStatus: 'recoverable-failure', reason: LEASE_LOST_REASON };
      }
      m0Issue = candidates[0] ?? await ctx.gh.createIssue(repo.name, {
        title: m0Blueprint.issue.title,
        body: m0Blueprint.issue.body,
        milestoneNumber,
        labels: m0Blueprint.issue.labels,
        type: m0Blueprint.issue.type,
      });
      if (!isTrustedIssue(m0Issue)) {
        return {
          action: 'manual-required',
          admissionStatus: 'recoverable-failure',
          reason: 'GitHub 未确认 M0 接入单由治理 App 创建',
        };
      }
      progress.issue_number = m0Issue.number;
      await saveOnboardingProgress(ctx.db, repo.id, progress);
    }

    if (!progress.branch_sha) {
      if (await ctx.gh.getBranchHead(repo.name, branch)) {
        return {
          action: 'manual-required',
          admissionStatus: 'recoverable-failure',
          reason: 'M0 分支已存在，且无法确认由本次接入创建',
        };
      }
      if (!(await ensureLease())) {
        return { action: 'lease-busy', admissionStatus: 'recoverable-failure', reason: LEASE_LOST_REASON };
      }
      progress.branch_sha = await ctx.gh.createCommitWithFiles(
        repo.name, progress.root_sha, buildDesiredConsumerBundle(repo.name, ctx.hookFiles ?? {}), title
      );
      await saveOnboardingProgress(ctx.db, repo.id, progress);
    }

    const body = `本 PR 写入新消费仓的 M0 治理基线，接入单由验收轮关闭。\n\nRefs #${m0Issue.number}\n`;
    if (!pr) {
      const existingHead = await ctx.gh.getBranchHead(repo.name, branch);
      if (existingHead !== null && existingHead !== progress.branch_sha) {
        return {
          action: 'manual-required',
          admissionStatus: 'recoverable-failure',
          reason: 'M0 分支指向其他提交，已停止接入',
        };
      }
      if (!(await ensureLease())) {
        return { action: 'lease-busy', admissionStatus: 'recoverable-failure', reason: LEASE_LOST_REASON };
      }
      if (!existingHead) await ctx.gh.createBranch(repo.name, branch, progress.branch_sha);
      pr = await ctx.gh.findPullRequestByHead(repo.name, branch, 'all') ??
        await ctx.gh.createPullRequest(repo.name, { title, body, head: branch, base: 'main' });
    }

    if (pr.authorLogin !== `${BRAND.appSlugs.writer}[bot]` ||
        pr.headSha !== progress.branch_sha || pr.headRef !== branch || pr.baseRef !== 'main' ||
        pr.body.trim() !== body.trim() || (!pr.mergeSha && pr.state !== 'open')) {
      return {
        action: 'manual-required',
        admissionStatus: 'recoverable-failure',
        reason: 'M0 PR 归属、提交或状态异常，已停止接入',
      };
    }
    if (progress.pr_number !== pr.number) {
      progress.pr_number = pr.number;
      await saveOnboardingProgress(ctx.db, repo.id, progress);
    }

    if (!pr.mergeSha) {
      if (await ctx.gh.getBranchHead(repo.name, 'main') !== progress.root_sha) {
        return {
          action: 'manual-required',
          admissionStatus: 'recoverable-failure',
          reason: 'main 已变更，已停止 M0 自动合并',
        };
      }
      if (!(await ensureLease())) {
        return { action: 'lease-busy', admissionStatus: 'recoverable-failure', reason: LEASE_LOST_REASON };
      }
      await ctx.gh.squashMergePullRequest(repo.name, pr.number, progress.branch_sha, title);
      await ctx.gh.ensureRuleset(repo.name, desiredGovChecksRuleset(ctx.adminAppId, ctx.reviewerAppId));
      // 分开执行合并与回读验收，给两轮 GitHub 子请求分别留足预算。
      // 由 GitHub 仓库设置自动删除合并分支，接入 Worker 不删除已可能被重用的同名分支。
      return {
        action: 'finalizing',
        admissionStatus: 'in-progress',
        milestoneNumber: m0.number,
        issueNumber: m0Issue.number,
        prNumber: pr.number,
      };
    }

    if (!pr.mergeSha || await ctx.gh.getBranchHead(repo.name, 'main') !== pr.mergeSha) {
      throw new Error('尚未确认 M0 PR 已合并到 main');
    }
    if (await ctx.gh.getCommitTree(repo.name, pr.mergeSha) !==
        await ctx.gh.getCommitTree(repo.name, progress.branch_sha)) {
      return {
        action: 'manual-required',
        admissionStatus: 'recoverable-failure',
        reason: 'M0 合并后的文件树与已准备的治理文件不一致',
      };
    }

    if (!(await ensureLease())) {
      return { action: 'lease-busy', admissionStatus: 'recoverable-failure', reason: LEASE_LOST_REASON };
    }
    await ctx.gh.ensureRuleset(repo.name, desiredGovChecksRuleset(ctx.adminAppId, ctx.reviewerAppId));
    const rulesets = evaluateRulesets(
      await ctx.gh.getRulesets(repo.name), repo.name,
      { adminAppId: ctx.adminAppId, reviewerAppId: ctx.reviewerAppId }
    );
    if (rulesets.status !== 'compliant' || !rulesets.hasGovChecks) throw new Error('M0 两项规则集尚未通过回读核验');

    const settingDrift = await ctx.gh.auditRepoSecuritySettings?.(repo.name, true);
    if (settingDrift?.length) throw new Error(`M0 仓库安全设置未对齐：${settingDrift.join('、')}`);
    if (!(await ensureLease())) {
      return { action: 'lease-busy', admissionStatus: 'recoverable-failure', reason: LEASE_LOST_REASON };
    }
    if (m0Issue.state !== 'closed') await ctx.gh.closeIssue(repo.name, m0Issue.number);
    if (m0.state !== 'closed') await ctx.gh.closeMilestone(repo.name, m0.number);

    const finalIssue = (await ctx.gh.listIssues(repo.name, 'all', milestoneNumber))
      .find((item) => item.number === m0Issue.number);
    const finalMilestones = await ctx.gh.listMilestones(repo.name);
    const finalMilestone = finalMilestones.find((item) => item.number === milestoneNumber);
    if (finalIssue?.state !== 'closed' || !isTrustedIssue(finalIssue) ||
        finalMilestone?.state !== 'closed' || !trustedMilestone(finalMilestone)) {
      throw new Error('M0 接入单和里程碑尚未确认关闭');
    }

    progress.completed = 1;
    await saveOnboardingProgress(ctx.db, repo.id, progress);
    return {
      action: 'onboarded',
      admissionStatus: 'onboarded',
      milestoneNumber: m0.number,
      issueNumber: m0Issue.number,
      prNumber: pr.number,
    };
  } finally {
    await releaseRepoLease(ctx.db, repo.name, leaseHolder);
  }
}

async function repairMissingOrDriftedRulesets(
  ctx: OrchestratorContext,
  repoName: string,
  currentRulesets: readonly unknown[],
  evalResult: ReturnType<typeof evaluateRulesets>
): Promise<boolean> {
  const baselineNeedsRepair =
    evalResult.status === 'missing' ||
    evalResult.drift.includes('baseline-ruleset-missing') ||
    evalResult.drift.includes('baseline-ruleset-drift');
  const govChecksNeedsRepair =
    !evalResult.hasGovChecks || evalResult.drift.includes('gov-checks-ruleset-drift');

  if (!baselineNeedsRepair && !govChecksNeedsRepair) {
    return false;
  }
  if (baselineNeedsRepair) {
    await ctx.gh.ensureRuleset(repoName, desiredBaselineRuleset(), currentRulesets);
  }
  if (govChecksNeedsRepair) {
    await ctx.gh.ensureRuleset(
      repoName,
      desiredGovChecksRuleset(ctx.adminAppId, ctx.reviewerAppId),
      currentRulesets
    );
  }
  return true;
}

export async function runConsumerPatchSync(
  ctx: OrchestratorContext,
  repoName: string,
  holder: string,
  summary = '同步治理基线'
): Promise<PatchSyncResult> {
  const getNow = ctx.now ?? (() => new Date().toISOString());
  const nowIso = getNow();
  const repo = await ctx.gh.getRepo(repoName);
  const check = isCompliantPublicRepo(repo, true, false);
  if (!check.ok) {
    return { action: 'skipped', reason: check.reason };
  }

  const leaseHolder = `${holder}:${crypto.randomUUID()}`;
  const leased = await acquireRepoLease(ctx.db, repo.name, leaseHolder, nowIso);
  if (!leased) {
    return { action: 'lease-busy', reason: '仓库当前正由其他任务持有租约' };
  }
  const ensureLease = () => verifyRepoLease(ctx.db, repo.name, leaseHolder, getNow());

  try {
    // 治理特殊仓（gov 与 .github）仅恢复仓库设置、标签与治理 Rulesets，严禁进入消费仓受管文件读取或建 PR 分支。
    if (isGovernanceSpecialRepo(repo.name)) {
      const currentRulesets = await ctx.gh.getRulesets(repo.name);
      const evalResult = evaluateRulesets(currentRulesets, repo.name, {
        adminAppId: ctx.adminAppId,
        reviewerAppId: ctx.reviewerAppId,
      });
      if (evalResult.status === 'conflict') {
        return { action: 'conflict', conflicts: evalResult.drift.map((d) => `rulesets: ${d}`) };
      }
      if (!(await ensureLease())) return { action: 'lease-busy', reason: LEASE_LOST_REASON };
      await ctx.gh.alignRepoSettings(repo.name);
      const labelRes = await ctx.gh.reconcileRepoLabels(repo.name, [], {
        maxWrites: GOV_SYNC_LABEL_MAX_WRITES,
      });
      if (!(await ensureLease())) return { action: 'lease-busy', reason: LEASE_LOST_REASON };
      const rulesetsRepaired = await repairMissingOrDriftedRulesets(
        ctx,
        repo.name,
        currentRulesets,
        evalResult
      );
      return { action: 'up-to-date', ...summarizeConfigReconcile(labelRes), rulesetsRepaired };
    }

    const desired = buildDesiredConsumerBundle(repo.name, ctx.hookFiles ?? {});
    const toWrite: Record<string, string> = {};
    const conflicts: string[] = [];
    let extLabelsRaw: string | null = null;
    let extIssueTypesRaw: string | null = null;

    for (const [path, desiredContent] of Object.entries(desired)) {
      const existing = await ctx.gh.getFileContent(repo.owner, repo.name, path, 'main');
      if (path === EXT_LABELS_PATH) extLabelsRaw = existing;
      if (path === EXT_ISSUE_TYPES_PATH) extIssueTypesRaw = existing;
      const merged = mergeManagedFile(path, existing, desiredContent, repo.name);
      if (merged.action === 'conflict') {
        conflicts.push(`${path}: ${merged.reason}`);
      } else if (merged.action === 'create' || merged.action === 'update') {
        toWrite[path] = merged.content;
      }
    }

    const customLabels: LabelDef[] = [];
    if (extLabelsRaw !== null) {
      try {
        customLabels.push(...parseExtLabels(extLabelsRaw));
      } catch (err) {
        conflicts.push(`${EXT_LABELS_PATH}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (extIssueTypesRaw !== null) {
      try {
        customLabels.push(...subtypeLabelsFromDefs(parseExtIssueTypes(extIssueTypesRaw)));
      } catch (err) {
        conflicts.push(`${EXT_ISSUE_TYPES_PATH}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (conflicts.length > 0) {
      return { action: 'conflict', conflicts };
    }

    const currentRulesets = await ctx.gh.getRulesets(repo.name);
    const evalResult = evaluateRulesets(currentRulesets, repo.name, {
      adminAppId: ctx.adminAppId,
      reviewerAppId: ctx.reviewerAppId,
    });
    if (evalResult.status === 'conflict') {
      return { action: 'conflict', conflicts: evalResult.drift.map((d) => `rulesets: ${d}`) };
    }

    const hasFileUpdates = Object.keys(toWrite).length > 0;
    if (!hasFileUpdates) {
      if (!(await ensureLease())) return { action: 'lease-busy', reason: LEASE_LOST_REASON };
      // 无受管文件差异的常规恢复路径：完整对齐仓库设置、有界分批标签与选择性修复 Rulesets。
      await ctx.gh.alignRepoSettings(repo.name);
      const labelRes = await ctx.gh.reconcileRepoLabels(repo.name, customLabels, {
        maxWrites: CONSUMER_SYNC_LABEL_MAX_WRITES,
      });
      if (!(await ensureLease())) return { action: 'lease-busy', reason: LEASE_LOST_REASON };
      const rulesetsRepaired = await repairMissingOrDriftedRulesets(
        ctx,
        repo.name,
        currentRulesets,
        evalResult
      );
      return { action: 'up-to-date', ...summarizeConfigReconcile(labelRes), rulesetsRepaired };
    }

    // 需新建 M0.1 补丁 PR（约 13 次子请求）时仅选择性修复 Rulesets，避免触及 Cloudflare Workers 50 次 subrequest 上限；
    // 设置与标签全量同步留待 PR 合入后或无差异轮次 /yantai sync 补齐。
    if (!(await ensureLease())) return { action: 'lease-busy', reason: LEASE_LOST_REASON };
    const rulesetsRepaired = await repairMissingOrDriftedRulesets(
      ctx,
      repo.name,
      currentRulesets,
      evalResult
    );

    const milestones = await ctx.gh.listMilestones(repo.name);
    const openPatchMilestone = milestones.find((m) => m.state === 'open' && M0_PATCH_RE.test(m.title));
    const parsedOpenNum = openPatchMilestone ? Number(M0_PATCH_RE.exec(openPatchMilestone.title)?.[1] ?? '0') : 0;
    const patchNumber = parsedOpenNum > 0 ? parsedOpenNum : nextPatchNumber(milestones.map((m) => m.title));
    const patchBlueprint = buildM0PatchBlueprint(repo.name, patchNumber, summary, Object.keys(toWrite).length);
    const version = patchBlueprint.version;

    if (!openPatchMilestone && !(await ensureLease())) {
      return { action: 'lease-busy', reason: LEASE_LOST_REASON };
    }
    const milestone =
      openPatchMilestone ??
      (await ctx.gh.createMilestone(
        repo.name,
        patchBlueprint.milestone.title,
        patchBlueprint.milestone.description
      ));

    const issues = await ctx.gh.listIssues(repo.name, 'all');
    let patchIssue = issues.find((i) => i.milestoneNumber === milestone.number);
    if (!patchIssue) {
      if (!(await ensureLease())) return { action: 'lease-busy', reason: LEASE_LOST_REASON };
      patchIssue = await ctx.gh.createIssue(repo.name, {
        title: patchBlueprint.issue.title,
        body: patchBlueprint.issue.body,
        milestoneNumber: milestone.number,
        labels: patchBlueprint.issue.labels,
        type: patchBlueprint.issue.type,
      });
    }

    const slug = version.toLowerCase().replace('.', '-');
    const branch = `chore/gov-sync-${slug}`;
    let pr = await ctx.gh.findPullRequestByHead(repo.name, branch);
    if (!pr) {
      if (!(await ensureLease())) return { action: 'lease-busy', reason: LEASE_LOST_REASON };
      await ctx.gh.upsertBranchWithFiles(
        repo.name,
        branch,
        'main',
        toWrite,
        `chore(gov): 同步 ${version} 治理基线`
      );
      if (!(await ensureLease())) return { action: 'lease-busy', reason: LEASE_LOST_REASON };
      pr = await ctx.gh.createPullRequest(repo.name, {
        title: `chore(gov): 同步 ${version} 治理基线`,
        body: `本 PR 为已有消费仓治理补丁同步，必须经过完整三阶段人工确认流程后才可合入。\n\nCloses #${patchIssue.number}\n`,
        head: branch,
        base: 'main',
      });
    }

    // 安全硬约束：已有消费仓 M0.x 补丁 PR 严禁在此自动合并，一律交由流程 C 等待人工确认。
    return {
      action: 'patch-pr-opened',
      configReconciled: false,
      configStatus: 'deferred',
      rulesetsRepaired,
      milestoneTitle: milestone.title,
      issueNumber: patchIssue.number,
      prNumber: pr.number,
    };
  } finally {
    await releaseRepoLease(ctx.db, repo.name, leaseHolder);
  }
}

export async function submitExternalReview(
  ctx: OrchestratorContext,
  submission: ReviewSubmissionPayload,
  deliveryId: string
): Promise<SubmitReviewResult> {
  const repo = await ctx.gh.getRepo(submission.repository);
  const check = isCompliantPublicRepo(repo, true);
  if (!check.ok) {
    return { ok: false, status: 403, code: 'repo-not-compliant', error: check.reason ?? '仓库不符合治理前提' };
  }

  const getNow = ctx.now ?? (() => new Date().toISOString());
  const nowIso = getNow();
  const leaseHolder = `review-submit:${deliveryId}`;
  const leased = await acquireRepoLease(ctx.db, repo.name, leaseHolder, nowIso);
  if (!leased) {
    return { ok: false, status: 409, code: 'lease-busy', error: `仓库 ${repo.name} 正由其他任务持有租约，请重新签发并提交` };
  }
  const ensureLease = () => verifyRepoLease(ctx.db, repo.name, leaseHolder, getNow());

  try {
    const pr = await ctx.gh.getPullRequest(repo.name, submission.prNumber);
    if (pr.state !== 'open' || pr.draft) {
      return { ok: false, status: 409, code: 'pr-not-open', error: `PR #${submission.prNumber} 非开放非草稿状态` };
    }
    if (pr.headSha !== submission.headSha) {
      return {
        ok: false,
        status: 409,
        code: 'head-mismatch',
        error: `审查绑定的 headSha 已过期（提交 ${submission.headSha}，当前 ${pr.headSha}）`,
      };
    }

    const revokedAt = await getLatestRevocationAt(ctx.db, repo.id, submission.prNumber);
    if (revokedAt) {
      const revokedMs = Date.parse(revokedAt);
      if (Number.isFinite(revokedMs) && submission.issuedAt * 1000 <= revokedMs) {
        return {
          ok: false,
          status: 409,
          code: 'revoked',
          error: '该审查凭据签发时间不晚于最近一次撤销时间，请撤销后重新签发',
        };
      }
    }

    const rendered = buildSubmittedReviewResult({
      headSha: pr.headSha,
      reviewer: submission.reviewer,
      model: submission.model,
      review: submission.review,
    });

    if (!(await ensureLease())) {
      return { ok: false, status: 409, code: 'lease-busy', error: LEASE_LOST_REASON };
    }
    await ctx.gh.publishCheckRun('reviewer', repo.name, {
      name: BRAND.checkAutoReview,
      headSha: pr.headSha,
      status: 'completed',
      conclusion: rendered.checkConclusion,
      title: rendered.checkTitle,
      summary: rendered.checkSummary,
    });
    await ctx.gh.postPullReview(repo.name, submission.prNumber, pr.headSha, rendered.reviewBody);

    const govRes = await processPullRequestLocked(ctx, repo, repo.name, submission.prNumber, undefined, ensureLease);
    return {
      ok: true,
      passed: rendered.passed,
      conclusion: rendered.checkConclusion,
      digest: rendered.digest,
      governanceAction: govRes.action,
      governanceStatus: govRes.action === 'lease-busy' ? 'deferred' : (govRes.evaluation?.status ?? 'skipped'),
    };
  } finally {
    await releaseRepoLease(ctx.db, repo.name, leaseHolder);
  }
}

export type ProcessPullRequestOptions = Readonly<{
  leaseHolder?: string;
  retryOnLeaseBusy?: boolean;
}>;

export async function processPullRequest(
  ctx: OrchestratorContext,
  repoName: string,
  prNumber: number,
  buttonApproval?: ButtonApprovalInput,
  options?: ProcessPullRequestOptions
): Promise<PrProcessResult> {
  const repo = await ctx.gh.getRepo(repoName);
  const check = isCompliantPublicRepo(repo, true);
  if (!check.ok) {
    return { action: 'skipped', reason: check.reason };
  }

  const getNow = ctx.now ?? (() => new Date().toISOString());
  const nowIso = getNow();
  const baseHolder = options?.leaseHolder ?? `pr:${repo.name}#${prNumber}:${nowIso}`;
  const leaseHolder = `${baseHolder}:${crypto.randomUUID()}`;
  const leased = await acquireRepoLease(ctx.db, repo.name, leaseHolder, nowIso);
  if (!leased) {
    if (options?.retryOnLeaseBusy) {
      return { action: 'lease-busy', reason: '仓库当前正由其他任务持有租约' };
    }
    return { action: 'skipped', reason: LEASE_BUSY_REASON };
  }
  const ensureLease = () => verifyRepoLease(ctx.db, repo.name, leaseHolder, getNow());

  try {
    const res = await processPullRequestLocked(ctx, repo, repoName, prNumber, buttonApproval, ensureLease);
    if (res.action === 'lease-busy' && !options?.retryOnLeaseBusy) {
      return { action: 'skipped', reason: res.reason };
    }
    return res;
  } finally {
    await releaseRepoLease(ctx.db, repo.name, leaseHolder);
  }
}

async function processPullRequestLocked(
  ctx: OrchestratorContext,
  repo: RepoDetails,
  repoName: string,
  prNumber: number,
  buttonApproval?: ButtonApprovalInput,
  ensureLease?: () => Promise<boolean>
): Promise<PrProcessResult> {
  const pr = await ctx.gh.getPullRequest(repoName, prNumber);
  if (pr.state !== 'open' || pr.draft) {
    return { action: 'skipped', reason: `PR #${prNumber} 非开放非草稿状态` };
  }

  let capturedRulesets: unknown[] = [];
  const evaluation = await evaluateGovernance(
    {
      repo,
      prNumber,
      adminAppId: ctx.adminAppId,
      reviewerAppId: ctx.reviewerAppId,
      enforceGovChecksRuleset: true,
      buttonApproval,
    },
    {
      getRulesets: async (r) => {
        const rs = await ctx.gh.getRulesets(r);
        capturedRulesets = rs;
        return rs;
      },
      getPullRequest: (r, n) => ctx.gh.getPullRequest(r, n),
      listPullFiles: (r, n, p, pp) => ctx.gh.listPullFiles(r, n, p, pp),
      listPullCommits: (r, n, p, pp) => ctx.gh.listPullCommits(r, n, p, pp),
      getIssue: (o, r, n) => ctx.gh.getIssue(o, r, n),
      listBlockedBy: (o, r, n, p, pp) => ctx.gh.listBlockedBy(o, r, n, p, pp),
      getFileContent: (o, r, path, ref) => ctx.gh.getFileContent(o, r, path, ref),
      listCheckRuns: (r, sha) => ctx.gh.listCheckRuns(r, sha),
      listPullComments: (r, n, p, pp) => ctx.gh.listPullComments(r, n, p, pp),
      getRevokedAt: (repoId, n) => getLatestRevocationAt(ctx.db, repoId, n),
      isActiveOrgAdmin: (login) => ctx.gh.isActiveOrgAdmin(login),
    }
  );

  const conclusion: 'success' | 'action_required' | 'failure' =
    evaluation.status === 'approved'
      ? 'success'
      : evaluation.status === 'awaiting-human'
        ? 'action_required'
        : 'failure';

  const summaryLines =
    evaluation.status === 'approved'
      ? [`全部检查与人工确认已通过（审批人：${evaluation.approverLogin ?? '未知'}）。`]
      : evaluation.status === 'awaiting-human'
        ? [
            '前置自动化检查与本地独立审查已全部通过。请点击本页上方操作按钮直接放行，或在 PR 评论末行附带备用指令（可在上方填写中文备注）：',
            `\`${evaluation.expectedCommand}\``,
            ...evaluation.violations.map((v) => `- ${v.message}`),
          ]
        : [
            `检查未通过（阶段：${evaluation.stage}）：`,
            ...evaluation.violations.map((v) => `- [${v.code}] ${v.message}`),
          ];

  const checkActions =
    conclusion === 'action_required' && evaluation.issueRef && evaluation.acceptanceDigest
      ? [
          {
            label: evaluation.issueRef.closesIssue ? '批准并合并' : '批准暂不关单',
            description: evaluation.issueRef.closesIssue
              ? '确认审查结果并受控合并且关闭关联单'
              : '确认审查结果并受控合并（暂不关单）',
            identifier: formatCheckRunActionId(evaluation.issueRef.closesIssue, evaluation.acceptanceDigest),
          },
        ]
      : undefined;

  if (ensureLease && !(await ensureLease())) {
    return { action: 'lease-busy', reason: LEASE_LOST_REASON };
  }
  await ctx.gh.publishCheckRun('admin', repoName, {
    name: BRAND.checkGovernance,
    headSha: pr.headSha,
    status: 'completed',
    conclusion,
    title:
      conclusion === 'success'
        ? '治理检查与人工确认已通过'
        : conclusion === 'action_required'
          ? '待管理员批准合并'
          : '治理检查阻断',
    summary: summaryLines.join('\n'),
    actions: checkActions,
  });

  const shouldHaveLabel = evaluation.readyForHuman && !evaluation.approved;
  const hasLabel = pr.labels.includes(AWAITING_APPROVAL_LABEL);
  if (shouldHaveLabel !== hasLabel) {
    await ctx.gh.syncLabelOnPr(repoName, prNumber, AWAITING_APPROVAL_LABEL, shouldHaveLabel);
  }

  if (evaluation.status === 'blocked') {
    return { action: 'blocked', evaluation };
  }
  if (evaluation.status === 'awaiting-human') {
    return { action: 'awaiting-human', evaluation };
  }

  // 熔断开关（fail-closed）：开关关闭或 D1 故障时严禁执行合并。
  const mergeAllowed = await isAutomationEnabled(ctx.db, 'auto_merge_enabled');
  if (!mergeAllowed) {
    return { action: 'merge-disabled', evaluation, reason: 'D1 熔断开关 auto_merge_enabled 未开启' };
  }

  // 确认当前 headSha 上必需业务 CI 与其他检查的最新一条均已完成且符合要求。
  const latestRuns = await ctx.gh.listCheckRuns(repoName, pr.headSha);
  const requiredRepoChecks = extractRequiredRepoChecks(capturedRulesets);
  if (requiredRepoChecks.length > 0) {
    const ciViolations = validateRequiredRepoChecks(requiredRepoChecks, latestRuns, pr.headSha);
    if (ciViolations.length > 0) {
      return {
        action: 'blocked',
        evaluation,
        reason: ciViolations.map((v) => v.message).join('；'),
      };
    }
  }
  const requiredContextSet = new Set(requiredRepoChecks.map((c) => c.context));
  const groupedRuns = new Map<string, (typeof latestRuns)[number][]>();
  for (const run of latestRuns) {
    if (run.name === BRAND.checkGovernance) continue;
    // 必需业务检查已按 integration_id 与 headSha 严格核验，排除以免同名冒充记录覆盖可信结果。
    if (requiredContextSet.has(run.name)) continue;
    // 已登记非阻塞辅助审查 App（chatgpt-codex-connector）未纳入必需检查 Ruleset 时永不阻断合并。
    if (typeof run.appId === 'number' && NON_BLOCKING_AUXILIARY_APP_IDS.has(run.appId)) continue;
    if (run.name === BRAND.checkAutoReview && run.appId !== ctx.reviewerAppId) continue;
    if (run.headSha !== undefined && run.headSha !== pr.headSha) continue;
    const list = groupedRuns.get(run.name);
    if (list) list.push(run);
    else groupedRuns.set(run.name, [run]);
  }
  const otherBlocking = [...groupedRuns.values()].some((runs) => {
    const latest = pickLatestCheckRun(runs);
    if (!latest) return false;
    return (
      latest.status !== 'completed' ||
      (latest.conclusion !== 'success' && latest.conclusion !== 'neutral' && latest.conclusion !== 'skipped')
    );
  });
  if (otherBlocking) {
    return { action: 'blocked', evaluation, reason: '当前提交存在未完成或失败的其他检查' };
  }

  if (!evaluation.headSha) {
    return { action: 'blocked', evaluation, reason: '缺少有效的 headSha' };
  }

  if (ensureLease && !(await ensureLease())) {
    return { action: 'lease-busy', reason: LEASE_LOST_REASON };
  }

  const shouldCloseIssue =
    Boolean(evaluation.issueRef) &&
    evaluation.issueRef!.closesIssue &&
    evaluation.issueRef!.repo.toLowerCase() === repoName.toLowerCase();

  // 合并前末段预算准入预留：剩余硬预算不足以完成合并 + 删分支 + 关单/关里程碑时绝不发起不可逆合并。
  if (ctx.getSubrequestCount) {
    const hardLimit = ctx.subrequestHardLimit ?? WORKER_SUBREQUEST_HARD_LIMIT;
    const used = ctx.getSubrequestCount();
    if (hardLimit - used < MERGE_FINALIZE_RESERVE) {
      throw new SubrequestBudgetExceededError(used, hardLimit);
    }
  }

  const mergeSha = await ctx.gh.squashMergePullRequest(repoName, prNumber, evaluation.headSha, pr.title);
  const log = ctx.logger ?? ((level, msg) => console[level](msg));
  try {
    try {
      await ctx.gh.deleteBranch(repoName, pr.headRef);
    } catch (error) {
      if (error instanceof SubrequestBudgetExceededError) throw error;
      // 删除源分支瞬时失败不得阻断已合入 PR 的显式关单，且仓库已启用 delete_branch_on_merge。
    }
    // yantai-merger 按四权分立不具备 issues:write，合并成功后由 yantai-admin 显式关闭 Closes 关联单与开放的 M0.x 补丁里程碑。
    if (shouldCloseIssue && evaluation.issueRef) {
      const closed = await ctx.gh.closeIssue(repoName, evaluation.issueRef.number);
      // 按治理规范每个 M0.x 补丁里程碑仅包含单张补丁单，补丁单关闭后即可关闭该里程碑。
      if (
        closed.milestone &&
        closed.milestone.state !== 'closed' &&
        M0_PATCH_RE.test(closed.milestone.title)
      ) {
        await ctx.gh.closeMilestone(repoName, closed.milestone.number);
      }
    }
  } catch (error) {
    if (error instanceof SubrequestBudgetExceededError) {
      const issueLabel =
        shouldCloseIssue && evaluation.issueRef ? `${repoName}#${evaluation.issueRef.number}` : 'none';
      log(
        'error',
        `[yantai-worker] merge_finalize_budget_interrupted repo=${repoName} pr=${prNumber} issue=${issueLabel} merge_sha=${mergeSha} used=${error.used} limit=${error.limit}`
      );
      return {
        action: 'merged',
        evaluation,
        mergeSha,
        reason: '合并已完成，但收尾阶段触及子请求硬预算，请人工核验关单与里程碑',
      };
    }
    throw error;
  }
  return { action: 'merged', evaluation, mergeSha };
}

function estimatePrSubrequests(action: PrProcessResult['action']): number {
  if (action === 'blocked' || action === 'lease-busy') return 14;
  if (action === 'awaiting-human') return 24;
  if (action === 'merged' || action === 'merge-disabled') return 30;
  return 3;
}

async function handleDependencyChangeEvent(
  ctx: OrchestratorContext,
  payload: QueueEventPayload
): Promise<string> {
  if (
    typeof payload.issueNumber !== 'number' ||
    !Number.isSafeInteger(payload.issueNumber) ||
    payload.issueNumber <= 0
  ) {
    return 'dependency:ignored';
  }

  const eventRepo = await ctx.gh.getRepo(payload.repository);
  if (payload.repositoryId > 0 && payload.repositoryId !== eventRepo.id) {
    return 'dependency:ignored';
  }
  const check = isCompliantPublicRepo(eventRepo, true);
  if (!check.ok) {
    return 'dependency:skipped';
  }

  const reasons: string[] = [];
  const addReason = (reason: string) => {
    if (!reasons.includes(reason)) reasons.push(reason);
  };

  const targets = new Map<string, { repo: string; issueKeys: Set<string> }>();
  const addTarget = (repoName: string, issueNum: number) => {
    const repoKey = repoName.toLowerCase();
    let entry = targets.get(repoKey);
    if (!entry) {
      entry = { repo: repoName, issueKeys: new Set<string>() };
      targets.set(repoKey, entry);
    }
    entry.issueKeys.add(`${repoKey}#${issueNum}`);
  };
  addTarget(eventRepo.name, payload.issueNumber);

  const hardLimit = ctx.subrequestHardLimit ?? DEPENDENCY_EVENT_SUBREQUEST_BUDGET;
  let estimatedSubrequests = 3 + (payload.event === 'issues' ? 1 : 0);
  const remainingBudget = (): number =>
    hardLimit - (ctx.getSubrequestCount ? ctx.getSubrequestCount() : estimatedSubrequests);

  const evaluated: string[] = [];
  let deferred = 0;

  try {
    // 阻塞单关闭或重开时，通过原生 dependencies/blocking 反查本仓及跨仓被阻塞的 Issue（有界单页）。
    if (payload.event === 'issues' && ctx.gh.listBlocking) {
      const blocking = await ctx.gh.listBlocking(
        BRAND.orgName,
        eventRepo.name,
        payload.issueNumber,
        1,
        DEPENDENCY_MAX_BLOCKING_ISSUES
      );
      if (blocking.length >= DEPENDENCY_MAX_BLOCKING_ISSUES) {
        addReason('blocking-limit-reached');
      }
      for (const item of blocking) {
        if (item.inaccessible || item.isPullRequest || !item.owner || !item.repo || !item.number) {
          continue;
        }
        if (item.owner.toLowerCase() !== BRAND.orgName.toLowerCase()) continue;
        if (!Number.isSafeInteger(item.number) || item.number <= 0) continue;
        if (!validateRepoName(item.repo).ok) continue;
        addTarget(item.repo, item.number);
      }
    }

    const eventRepoKey = eventRepo.name.toLowerCase();
    const orderedRepoKeys = [...targets.keys()].sort((a, b) => {
      if (a === eventRepoKey) return -1;
      if (b === eventRepoKey) return 1;
      return a.localeCompare(b);
    });
    if (orderedRepoKeys.length > DEPENDENCY_MAX_TARGET_REPOS) {
      addReason('target-repo-limit');
    }
    const selectedRepoKeys = orderedRepoKeys.slice(0, DEPENDENCY_MAX_TARGET_REPOS);

    for (let repoIdx = 0; repoIdx < selectedRepoKeys.length; repoIdx++) {
      if (evaluated.length >= DEPENDENCY_MAX_PR_REEVALS_PER_EVENT) {
        addReason('pr-eval-limit');
        deferred += selectedRepoKeys.length - repoIdx;
        break;
      }
      if (remainingBudget() < DEPENDENCY_PR_REEVAL_RESERVE + 2) {
        addReason('subrequest-budget');
        deferred += selectedRepoKeys.length - repoIdx;
        break;
      }

      const target = targets.get(selectedRepoKeys[repoIdx])!;
      const openPrs = await ctx.gh.listOpenPullRequests(target.repo, 1, DEPENDENCY_MAX_OPEN_PRS_PER_REPO);
      estimatedSubrequests += selectedRepoKeys[repoIdx] === eventRepoKey ? 1 : 2;
      if (openPrs.length >= DEPENDENCY_MAX_OPEN_PRS_PER_REPO) {
        addReason('open-prs-page-limit');
      }

      const matchedPrs = openPrs
        .filter((pr) => {
          if (pr.state !== 'open' || pr.draft) return false;
          const parsed = parsePrIssueReferences(pr.title, pr.body, BRAND.orgName, target.repo);
          if (!parsed.ok || !parsed.primary) return false;
          if (parsed.primary.owner.toLowerCase() !== BRAND.orgName.toLowerCase()) return false;
          return target.issueKeys.has(`${parsed.primary.repo.toLowerCase()}#${parsed.primary.number}`);
        })
        .sort((a, b) => a.number - b.number);

      for (const pr of matchedPrs) {
        if (evaluated.length >= DEPENDENCY_MAX_PR_REEVALS_PER_EVENT) {
          addReason('pr-eval-limit');
          deferred += 1;
          continue;
        }
        if (remainingBudget() < DEPENDENCY_PR_REEVAL_RESERVE) {
          addReason('subrequest-budget');
          deferred += 1;
          continue;
        }
        const res = await processPullRequest(ctx, target.repo, pr.number, undefined, {
          leaseHolder: `dependency:${payload.deliveryId}`,
          retryOnLeaseBusy: false,
        });
        estimatedSubrequests += estimatePrSubrequests(res.action);
        if (
          res.action === 'lease-busy' ||
          (res.action === 'skipped' &&
            (res.reason === LEASE_BUSY_REASON || res.reason === LEASE_LOST_REASON))
        ) {
          addReason('lease-busy');
          deferred += 1;
          continue;
        }
        evaluated.push(`${target.repo}#${pr.number}:${res.action}`);
      }
    }
  } catch (error) {
    if (error instanceof SubrequestBudgetExceededError) {
      addReason('subrequest-budget');
      deferred += 1;
    } else {
      throw error;
    }
  }

  if (reasons.length > 0) {
    if (evaluated.length > 0) {
      return `dependency:partial:${evaluated.join(',')}|deferred=${deferred}|reasons=${reasons.join(',')}`;
    }
    return `dependency:deferred:deferred=${deferred}|reasons=${reasons.join(',')}`;
  }
  if (evaluated.length === 0) {
    return 'dependency:no-pr';
  }
  return `dependency:reeval:${evaluated.join(',')}`;
}

export async function handleQueueEvent(
  ctx: OrchestratorContext,
  payload: QueueEventPayload
): Promise<string> {
  if (payload.event === 'repository' && payload.action === 'created') {
    const res = await runEmptyRepoOnboarding(ctx, payload.repository, `delivery:${payload.deliveryId}`, payload.repositoryId);
    const base = `onboarding:${res.action}:admission=${res.admissionStatus}`;
    if (res.action === 'finalizing' || res.action === 'lease-busy' || res.action === 'onboarded') {
      return base;
    }
    return res.reason ? `${base}:${res.reason}` : base;
  }

  if (payload.event === 'pull_request' && payload.prNumber) {
    if (['opened', 'reopened', 'synchronize', 'ready_for_review', 'edited'].includes(payload.action)) {
      const res = await processPullRequest(ctx, payload.repository, payload.prNumber, undefined, {
        leaseHolder: `delivery:${payload.deliveryId}`,
        retryOnLeaseBusy: true,
      });
      return `pr:${res.action}`;
    }
    return 'pr:ignored';
  }

  if (
    (payload.event === 'issue_dependencies' &&
      (payload.action === 'blocked_by_added' || payload.action === 'blocked_by_removed')) ||
    (payload.event === 'issues' && (payload.action === 'closed' || payload.action === 'reopened'))
  ) {
    return handleDependencyChangeEvent(ctx, payload);
  }

  if (payload.event === 'issue_comment' && payload.action === 'created' && payload.commentAuthor && payload.commentBody) {
    const trimmed = payload.commentBody.trim();
    const isSyncCmd = SYNC_CMD_RE.test(trimmed);
    const parsedApproval = parseApprovalComment(trimmed);
    if (!isSyncCmd && !parsedApproval) {
      return 'comment:ignored';
    }

    // 所有治理指令必须先校验活跃组织管理员身份，非管理员一律零写入。
    const isAdmin = await ctx.gh.isActiveOrgAdmin(payload.commentAuthor);
    if (!isAdmin) {
      return 'comment:unauthorized';
    }

    if (isSyncCmd && !payload.isPullRequestComment) {
      const res = await runConsumerPatchSync(ctx, payload.repository, `sync:${payload.deliveryId}`);
      if (res.configStatus && res.configStatus !== 'reconciled') {
        return `sync:${res.action}:${res.configStatus}`;
      }
      return `sync:${res.action}`;
    }

    if (payload.isPullRequestComment && payload.prNumber && parsedApproval) {
      if (parsedApproval.kind === 'revoke') {
        await recordRevocation(ctx.db, {
          repositoryId: payload.repositoryId,
          prNumber: payload.prNumber,
          revokedAt: payload.commentCreatedAt ?? payload.receivedAt,
          revokedBy: payload.commentAuthor,
          commentId: payload.commentId ?? null,
        });
      }
      const res = await processPullRequest(ctx, payload.repository, payload.prNumber, undefined, {
        leaseHolder: `delivery:${payload.deliveryId}`,
        retryOnLeaseBusy: true,
      });
      return `comment:${parsedApproval.kind}:${res.action}`;
    }
    return 'comment:ignored';
  }

  if (
    payload.event === 'check_run' &&
    payload.action === 'requested_action' &&
    payload.actionActor &&
    payload.actionIdentifier &&
    payload.checkRunHeadSha &&
    payload.checkRunCompletedAt
  ) {
    // 严格绑定按钮来源必须为 Yantai Admin 发布的 yantai/governance 检查。
    if (payload.checkRunName !== BRAND.checkGovernance || payload.checkRunAppId !== ctx.adminAppId) {
      return 'check-run:ignored';
    }
    const isAdmin = await ctx.gh.isActiveOrgAdmin(payload.actionActor);
    if (!isAdmin) {
      return 'check-run:unauthorized';
    }
    let prNumber = payload.prNumber;
    if (!prNumber) {
      const openPrs = await ctx.gh.listOpenPullRequests(payload.repository);
      const matched = openPrs.find((p) => !p.draft && p.headSha === payload.checkRunHeadSha);
      prNumber = matched?.number;
    }
    if (!prNumber) {
      return 'check-run:no-pr';
    }
    // 数学不变式：check_run.completed_at <= 实际点击时间 <= webhook 接收时间。
    // 以 completed_at 对齐撤销账本，杜绝“先点击、后撤销、webhook 延迟到达”绕过撤销门禁。
    const res = await processPullRequest(
      ctx,
      payload.repository,
      prNumber,
      {
        actorLogin: payload.actionActor,
        actionIdentifier: payload.actionIdentifier,
        headSha: payload.checkRunHeadSha,
        timestamp: payload.checkRunCompletedAt,
      },
      { leaseHolder: `delivery:${payload.deliveryId}`, retryOnLeaseBusy: true }
    );
    return `check-run:${res.action}`;
  }

  return 'event:ignored';
}

export type RunPrSweepOptions = Readonly<{
  hasCleanBudget?: boolean;
}>;

export async function runPrSweepCron(
  ctx: OrchestratorContext,
  options: RunPrSweepOptions = {}
): Promise<readonly string[]> {
  const results: string[] = [];
  const nowIso = (ctx.now ?? (() => new Date().toISOString()))();
  const log = ctx.logger ?? ((level, msg) => console[level](msg));
  const hardLimit = ctx.subrequestHardLimit ?? WORKER_SUBREQUEST_HARD_LIMIT;
  const sweepStartUsed = ctx.getSubrequestCount ? ctx.getSubrequestCount() : 0;
  const hasCleanBudget = options.hasCleanBudget ?? (ctx.getSubrequestCount ? sweepStartUsed === 0 : true);
  const remainingBudget = (): number =>
    ctx.getSubrequestCount ? hardLimit - ctx.getSubrequestCount() : hardLimit;

  const saved = await getSweepCursor(ctx.db, PR_SWEEP_CURSOR_KEY);
  const repoPage = saved?.repoPage ?? 1;
  let resumeRepoName = saved?.repoName ?? null;
  let resumePrPage = saved?.prPage ?? 1;
  let resumeLastPrNumber = saved?.lastPrNumber ?? null;

  let repos: readonly RepoDetails[];
  try {
    repos = await ctx.gh.listOrgRepos(repoPage, SWEEP_PAGE_SIZE);
  } catch (error) {
    if (error instanceof SubrequestBudgetExceededError) {
      log(
        'info',
        `[yantai-worker] pr_sweep_budget_paused stage=list-repos repo_page=${repoPage} used=${error.used} limit=${error.limit}`
      );
      return results;
    }
    throw error;
  }

  if (repos.length === 0) {
    if (repoPage > 1) {
      await resetSweepCursor(ctx.db, PR_SWEEP_CURSOR_KEY, nowIso);
    }
    return results;
  }

  let startRepoIdx = 0;
  if (resumeRepoName !== null) {
    const foundIdx = repos.findIndex((r) => r.name.toLowerCase() === resumeRepoName!.toLowerCase());
    if (foundIdx >= 0) {
      startRepoIdx = foundIdx;
    } else {
      log(
        'info',
        `[yantai-worker] pr_sweep_cursor_repo_missing repo_page=${repoPage} missing_repo=${resumeRepoName}`
      );
      resumeRepoName = null;
      resumePrPage = 1;
      resumeLastPrNumber = null;
    }
  }

  let processed = 0;

  for (let rIdx = startRepoIdx; rIdx < repos.length; rIdx++) {
    const listed = repos[rIdx];
    const isResumedRepo =
      rIdx === startRepoIdx &&
      resumeRepoName !== null &&
      listed.name.toLowerCase() === resumeRepoName.toLowerCase();
    let prPage = isResumedRepo ? resumePrPage : 1;
    let lastPrNumber = isResumedRepo ? resumeLastPrNumber : null;

    if (
      listed.owner.toLowerCase() !== BRAND.orgName.toLowerCase() ||
      listed.private ||
      listed.fork ||
      listed.archived ||
      !validateRepoName(listed.name).ok
    ) {
      continue;
    }

    if (ctx.getSubrequestCount && remainingBudget() < SWEEP_PR_RESERVE + 2) {
      await upsertSweepCursor(ctx.db, {
        cursorKey: PR_SWEEP_CURSOR_KEY,
        repoPage,
        repoName: listed.name,
        prPage,
        lastPrNumber,
        updatedAt: nowIso,
      });
      log(
        'info',
        `[yantai-worker] pr_sweep_budget_paused stage=before-repo repo_page=${repoPage} repo=${listed.name} pr_page=${prPage} last_pr=${lastPrNumber ?? 'none'}`
      );
      return results;
    }

    let repo: RepoDetails;
    try {
      repo = listed.objectFormat.toLowerCase() === 'unknown' ? await ctx.gh.getRepo(listed.name) : listed;
    } catch (error) {
      if (error instanceof SubrequestBudgetExceededError) {
        await upsertSweepCursor(ctx.db, {
          cursorKey: PR_SWEEP_CURSOR_KEY,
          repoPage,
          repoName: listed.name,
          prPage,
          lastPrNumber,
          updatedAt: nowIso,
        });
        log(
          'info',
          `[yantai-worker] pr_sweep_budget_paused stage=get-repo repo_page=${repoPage} repo=${listed.name} used=${error.used} limit=${error.limit}`
        );
        return results;
      }
      throw error;
    }
    const check = isCompliantPublicRepo(repo, true);
    if (!check.ok) continue;

    for (;;) {
      let prs: readonly PullRequestDetail[];
      try {
        prs = await ctx.gh.listOpenPullRequests(repo.name, prPage, SWEEP_PAGE_SIZE);
      } catch (error) {
        if (error instanceof SubrequestBudgetExceededError) {
          await upsertSweepCursor(ctx.db, {
            cursorKey: PR_SWEEP_CURSOR_KEY,
            repoPage,
            repoName: repo.name,
            prPage,
            lastPrNumber,
            updatedAt: nowIso,
          });
          log(
            'info',
            `[yantai-worker] pr_sweep_budget_paused stage=list-prs repo_page=${repoPage} repo=${repo.name} pr_page=${prPage} last_pr=${lastPrNumber ?? 'none'} used=${error.used} limit=${error.limit}`
          );
          return results;
        }
        throw error;
      }
      if (prs.length === 0) {
        break;
      }

      let startPrIdx = 0;
      if (lastPrNumber !== null) {
        const foundPrIdx = prs.findIndex((p) => p.number === lastPrNumber);
        if (foundPrIdx >= 0) {
          startPrIdx = foundPrIdx + 1;
        } else {
          const nextIdx = prs.findIndex((p) => p.number > lastPrNumber!);
          startPrIdx = nextIdx === -1 ? prs.length : nextIdx;
        }
      }

      for (let pIdx = startPrIdx; pIdx < prs.length; pIdx++) {
        const pr = prs[pIdx];
        if (pr.draft) {
          lastPrNumber = pr.number;
          continue;
        }
        const attemptRemaining = remainingBudget();
        if (ctx.getSubrequestCount && attemptRemaining < SWEEP_PR_RESERVE) {
          await upsertSweepCursor(ctx.db, {
            cursorKey: PR_SWEEP_CURSOR_KEY,
            repoPage,
            repoName: repo.name,
            prPage,
            lastPrNumber,
            updatedAt: nowIso,
          });
          log(
            'info',
            `[yantai-worker] pr_sweep_budget_paused stage=before-pr repo_page=${repoPage} repo=${repo.name} pr_page=${prPage} last_pr=${lastPrNumber ?? 'none'}`
          );
          return results;
        }

        const usedBeforePr = ctx.getSubrequestCount ? ctx.getSubrequestCount() : 0;
        const usedInSweepBeforePr = usedBeforePr - sweepStartUsed;
        // 仅在真正拥有干净独立预算（前置补偿未占用且本轮探测消耗未超上限）时才允许跳过极端超大 PR。
        const attemptHasCleanFullBudget =
          !ctx.getSubrequestCount ||
          (hasCleanBudget && sweepStartUsed === 0 && usedInSweepBeforePr <= SWEEP_CLEAN_START_MAX_USED);
        try {
          const res = await processPullRequest(ctx, repo.name, pr.number, undefined, {
            leaseHolder: `cron:pr-sweep:${nowIso}`,
            retryOnLeaseBusy: false,
          });
          results.push(`${repo.name}#${pr.number}:${res.action}`);
          processed += 1;
          lastPrNumber = pr.number;
          await upsertSweepCursor(ctx.db, {
            cursorKey: PR_SWEEP_CURSOR_KEY,
            repoPage,
            repoName: repo.name,
            prPage,
            lastPrNumber,
            updatedAt: nowIso,
          });
        } catch (error) {
          if (error instanceof SubrequestBudgetExceededError) {
            if (processed === 0 && attemptHasCleanFullBudget) {
              // 单个超大 PR 在干净满预算下仍触及硬上限，记录高可见告警并推进游标跳过，避免永久阻塞后续 PR。
              lastPrNumber = pr.number;
              await upsertSweepCursor(ctx.db, {
                cursorKey: PR_SWEEP_CURSOR_KEY,
                repoPage,
                repoName: repo.name,
                prPage,
                lastPrNumber,
                updatedAt: nowIso,
              });
              log(
                'error',
                `[yantai-worker] pr_sweep_single_pr_skipped_budget repo_page=${repoPage} repo=${repo.name} pr=${pr.number} pr_page=${prPage} used=${error.used} limit=${error.limit} action=manual-followup-required`
              );
              results.push(`${repo.name}#${pr.number}:budget-skipped`);
              return results;
            }
            await upsertSweepCursor(ctx.db, {
              cursorKey: PR_SWEEP_CURSOR_KEY,
              repoPage,
              repoName: repo.name,
              prPage,
              lastPrNumber,
              updatedAt: nowIso,
            });
            log(
              'info',
              `[yantai-worker] pr_sweep_budget_paused stage=mid-pr repo_page=${repoPage} repo=${repo.name} pr_page=${prPage} last_pr=${lastPrNumber ?? 'none'} used=${error.used} limit=${error.limit} clean_budget=${attemptHasCleanFullBudget}`
            );
            return results;
          }
          throw error;
        }
      }

      if (prs.length < SWEEP_PAGE_SIZE) {
        break;
      }
      prPage += 1;
      lastPrNumber = null;
      await upsertSweepCursor(ctx.db, {
        cursorKey: PR_SWEEP_CURSOR_KEY,
        repoPage,
        repoName: repo.name,
        prPage,
        lastPrNumber: null,
        updatedAt: nowIso,
      });
    }

    if (rIdx + 1 < repos.length) {
      await upsertSweepCursor(ctx.db, {
        cursorKey: PR_SWEEP_CURSOR_KEY,
        repoPage,
        repoName: repos[rIdx + 1].name,
        prPage: 1,
        lastPrNumber: null,
        updatedAt: nowIso,
      });
    }
  }

  if (repos.length < SWEEP_PAGE_SIZE) {
    await resetSweepCursor(ctx.db, PR_SWEEP_CURSOR_KEY, nowIso);
  } else {
    await upsertSweepCursor(ctx.db, {
      cursorKey: PR_SWEEP_CURSOR_KEY,
      repoPage: repoPage + 1,
      repoName: null,
      prPage: 1,
      lastPrNumber: null,
      updatedAt: nowIso,
    });
  }
  return results;
}

export async function runDriftAuditCron(ctx: OrchestratorContext): Promise<readonly string[]> {
  const alerts: string[] = [];
  const repos = await ctx.gh.listOrgRepos();
  const govIssues = await ctx.gh.listIssues(BRAND.govRepo, 'open');

  for (const listed of repos) {
    if (
      listed.owner.toLowerCase() !== BRAND.orgName.toLowerCase() ||
      listed.private ||
      listed.fork ||
      listed.archived ||
      !validateRepoName(listed.name).ok
    ) {
      continue;
    }
    const repo = listed.objectFormat.toLowerCase() === 'unknown' ? await ctx.gh.getRepo(listed.name) : listed;
    const check = isCompliantPublicRepo(repo, true);
    if (!check.ok) continue;
    const rulesets = await ctx.gh.getRulesets(repo.name);
    const evalResult = evaluateRulesets(rulesets, repo.name, {
      adminAppId: ctx.adminAppId,
      reviewerAppId: ctx.reviewerAppId,
    });
    const securityDrift = ctx.gh.auditRepoSecuritySettings
      ? await ctx.gh.auditRepoSecuritySettings(repo.name)
      : [];
    const rulesetCompliant = evalResult.status === 'compliant' && evalResult.hasGovChecks;
    if (rulesetCompliant && securityDrift.length === 0) continue;

    const driftItems = [...evalResult.drift];
    if (
      !evalResult.hasGovChecks &&
      evalResult.status !== 'conflict' &&
      !driftItems.includes('gov-checks-ruleset-missing')
    ) {
      driftItems.push('gov-checks-ruleset-missing');
    }
    for (const item of securityDrift) {
      if (!driftItems.includes(item)) driftItems.push(item);
    }
    const reportedStatus = rulesetCompliant
      ? 'security-drift'
      : evalResult.status === 'compliant' && !evalResult.hasGovChecks
        ? 'missing'
        : evalResult.status;

    const title = `[配置漂移] ${BRAND.orgName}/${repo.name}`;
    const existing = govIssues.find((i) => i.title === title);
    if (!existing) {
      await ctx.gh.createIssue(BRAND.govRepo, {
        title,
        body: [
          '### 实际行为',
          '',
          `定时巡检发现仓库 \`${BRAND.orgName}/${repo.name}\` 的配置状态为 \`${reportedStatus}\`，漂移项：\`${driftItems.join(', ')}\`。`,
          '',
          '### 预期行为',
          '',
          `仓库应保持合规基线与治理规则集。`,
          '',
          '### 处理建议',
          '',
          '- 核实变更原因后，通过管理员 `/yantai sync` 或受控回退 PR 恢复配置。',
        ].join('\n'),
        labels: ['governance'],
        type: 'Bug',
      });
      alerts.push(`created:${repo.name}`);
    } else {
      alerts.push(`existing:${repo.name}#${existing.number}`);
    }
  }
  return alerts;
}
