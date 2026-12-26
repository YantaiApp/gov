// 核心治理编排器：
// A. 全新空仓 repository.created 全自动 M0 接入
// B. 已有消费仓 M0.x 补丁同步（强制走三阶段人工确认，严禁自动合入）
// C. PR 三阶段检查、本地独立审查（Ed25519 验签提交明确通过/不通过）与受控自动 Squash 合并
// D. 15 分钟 PR 巡检与 6 小时配置漂移巡检及幂等告警 Issue
// 本模块不导入任何 node:* 依赖，可在 Cloudflare Workers 原生运行。
import {
  BRAND,
  buildM0OnboardingBlueprint,
  buildM0PatchBlueprint,
  desiredBaselineRuleset,
  desiredGovChecksRuleset,
  evaluateRulesets,
  EXT_ISSUE_TYPES_PATH,
  EXT_LABELS_PATH,
  isGovernanceSpecialRepo,
  managedFiles,
  MANIFEST_PATH,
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
  isWriterBot,
  parseApprovalComment,
  type ButtonApprovalInput,
  type GovernanceEvaluation,
  type ReviewSubmissionPayload,
} from '../packages/checks/index.ts';
import {
  acquireRepoLease,
  getLatestRevocationAt,
  getOnboardingRun,
  isAutomationEnabled,
  recordRevocation,
  releaseRepoLease,
  upsertOnboardingRun,
  type D1Like,
} from './db.ts';
import type { GitHubGateway, PullRequestDetail, RepoDetails } from './github-client.ts';
import type { QueueEventPayload } from './security.ts';

export type OrchestratorContext = Readonly<{
  db: D1Like;
  gh: GitHubGateway;
  adminAppId: number;
  reviewerAppId: number;
  hookFiles?: Readonly<Record<string, string>>;
  enqueueOnboardingContinuation?: (input: {
    repository: string;
    repositoryId: number;
    stage: string;
  }) => Promise<void>;
  now?: () => string;
}>;

export type OnboardingResult = Readonly<{
  action: 'onboarded' | 'continuing' | 'skipped' | 'lease-busy' | 'disabled' | 'manual-required';
  reason?: string;
  milestoneNumber?: number;
  issueNumber?: number;
  prNumber?: number;
}>;

const ONBOARDING_STAGE_RANK: Readonly<Record<string, number>> = Object.freeze({
  manual_required: -1,
  started: 0,
  settings_applied: 1,
  root_committed: 2,
  baseline_applied: 3,
  issue_ready: 4,
  pr_created: 5,
  pr_merged: 6,
  verified: 7,
});

function stageAtLeast(stage: string | undefined, target: string): boolean {
  if (!stage) return false;
  return (ONBOARDING_STAGE_RANK[stage] ?? -1) >= (ONBOARDING_STAGE_RANK[target] ?? 99);
}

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
  action: 'merged' | 'awaiting-human' | 'blocked' | 'merge-disabled' | 'skipped';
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
      governanceStatus: GovernanceEvaluation['status'] | 'skipped';
    }>
  | Readonly<{
      ok: false;
      status: 403 | 409;
      code: 'repo-not-compliant' | 'lease-busy' | 'pr-not-open' | 'head-mismatch' | 'revoked';
      error: string;
    }>;

const AWAITING_APPROVAL_LABEL = BRAND.labelAwaitingApproval;
const SYNC_CMD_RE = /^\/yantai\s+sync$/;
const M0_PATCH_RE = /^M0\.(\d+)\b/;
// 单轮 /yantai sync 标签写入预算：为鉴权、安全/Actions 对齐、Ruleset 详情/更新、文件读取与回读预留安全余量，避免触及 50 次 subrequest 上限。
const CONSUMER_SYNC_LABEL_MAX_WRITES = 6;
const GOV_SYNC_LABEL_MAX_WRITES = 20;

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
  if (fmt !== 'sha256' && !(allowEmptyObjectFormat && fmt === 'empty')) {
    return { ok: false, reason: '对象格式非 sha256' };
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
  holder: string
): Promise<OnboardingResult> {
  const nowFn = ctx.now ?? (() => new Date().toISOString());
  const nowIso = nowFn();
  const repo = await ctx.gh.getRepo(repoName);
  const check = isCompliantPublicRepo(repo, false, true);
  if (!check.ok) {
    return { action: 'skipped', reason: check.reason };
  }

  const enabled = await isAutomationEnabled(ctx.db, 'onboarding_enabled');
  if (!enabled) {
    return { action: 'disabled', reason: 'D1 开关 onboarding_enabled 未开启' };
  }

  const leased = await acquireRepoLease(ctx.db, repo.name, holder, nowIso);
  if (!leased) {
    return { action: 'lease-busy', reason: '仓库当前正由其他任务持有租约' };
  }

  try {
    const existingRun = await getOnboardingRun(ctx.db, repo.id);
    if (existingRun?.status === 'completed') {
      return { action: 'skipped', reason: '该仓库（按 repository_id 核验）已完成 M0 初始化，请改走 M0.x 补丁同步流程' };
    }
    if (existingRun?.status === 'manual_required') {
      return {
        action: 'manual-required',
        reason: existingRun.errorSummary ?? '该仓库 M0 接入处于待人工核验状态，已中止自动写入',
      };
    }

    const markManualRequired = async (reason: string): Promise<OnboardingResult> => {
      await upsertOnboardingRun(ctx.db, {
        repositoryId: repo.id,
        repositoryName: repo.name,
        status: 'manual_required',
        stage: 'manual_required',
        nowIso: nowFn(),
        errorSummary: reason,
      });
      return { action: 'manual-required', reason };
    };

    const isEmpty =
      repo.objectFormat.toLowerCase() === 'empty' ? true : await ctx.gh.isEmptyRepo(repo.name);
    const milestones = await ctx.gh.listMilestones(repo.name);
    let m0 = milestones.find((m) => m.title === BRAND.m0Title);
    const branch = 'chore/gov-sync-m0';
    const expectedRootMessage = `chore(gov): 初始化仓库 README.md`;
    const isInitialCommitMatch = (c: { sha: string; message: string; authorLogin: string | null }) =>
      c.message.trim() === expectedRootMessage &&
      Boolean(c.authorLogin && isWriterBot(c.authorLogin));

    let rootSha: string | null = existingRun?.rootCommitSha ?? null;
    let existingM0Branch: { name: string; sha: string } | null = null;
    let openPr: PullRequestDetail | null = null;
    let mergedPr: PullRequestDetail | null = null;

    if (!isEmpty) {
      if (!existingRun) {
        // 无本 repository_id 的 D1 归属记录：先区分已完成历史仓、缺少可信归属的历史半成品与普通已有消费仓。
        if (m0?.state === 'closed') {
          return { action: 'skipped', reason: '仓库非空且已完成 M0 初始化，请改走 M0.x 补丁同步流程' };
        }
        const relatedPrs = ctx.gh.findPullRequestsByHead
          ? await ctx.gh.findPullRequestsByHead(repo.name, branch, 'all')
          : [];
        const fallbackOpenPr = ctx.gh.findPullRequestsByHead
          ? null
          : await ctx.gh.findPullRequestByHead(repo.name, branch);
        const hasM0PrEvidence = relatedPrs.length > 0 || fallbackOpenPr !== null;
        const commits = ctx.gh.listCommits ? await ctx.gh.listCommits(repo.name, 'main', 5) : [];
        const hasInitialCommitOnly = commits.length === 1 && isInitialCommitMatch(commits[0]);
        if (m0 || hasM0PrEvidence || hasInitialCommitOnly) {
          return markManualRequired(
            '检测到非空仓存在 M0 半成品痕迹但缺少可信 D1 归属记录，请人工核验后受控恢复'
          );
        }
        return { action: 'skipped', reason: '仓库非空且无 M0 初始化归属证据，已跳过以保护已有业务仓' };
      }

      // 恢复路径前置只读安全检查：严禁覆盖其他分支、非 writer 提交或后续业务改动。
      if (ctx.gh.listBranches) {
        const branches = await ctx.gh.listBranches(repo.name);
        const unexpectedBranches = branches.filter((b) => b.name !== 'main' && b.name !== branch);
        if (unexpectedBranches.length > 0) {
          return markManualRequired(
            `中断恢复期间检测到非受管分支（${unexpectedBranches.map((b) => b.name).join('、')}），已停止自动覆盖`
          );
        }
        existingM0Branch = branches.find((b) => b.name === branch) ?? null;
      }

      const resolvedPrs = ctx.gh.findPullRequestsByHead
        ? await ctx.gh.findPullRequestsByHead(repo.name, branch, 'all')
        : await (async () => {
            const found = await ctx.gh.findPullRequestByHead(repo.name, branch);
            return found ? [found] : [];
          })();

      const foreignPr = resolvedPrs.find((p) => !isWriterBot(p.authorLogin));
      if (foreignPr) {
        return markManualRequired(
          `分支 ${branch} 存在非 ${BRAND.appSlugs.writer}[bot] 创建的 PR #${foreignPr.number}，已停止自动接入`
        );
      }
      mergedPr =
        resolvedPrs.find(
          (p) => p.state === 'closed' && (Boolean(p.mergedAt) || Boolean(p.mergeCommitSha))
        ) ?? null;
      openPr = resolvedPrs.find((p) => p.state === 'open') ?? null;

      if (ctx.gh.listCommits) {
        const commits = await ctx.gh.listCommits(repo.name, 'main', 5);
        if (mergedPr) {
          // fail-closed：合并回包丢失或核验时必须确认 mergeCommitSha 存在且与当前 main HEAD 精确一致。
          if (!mergedPr.mergeCommitSha || commits.length === 0 || commits[0].sha !== mergedPr.mergeCommitSha) {
            return markManualRequired(
              `M0 初始 PR #${mergedPr.number} 合并态与 main HEAD 无法核验一致（mergeCommitSha=${mergedPr.mergeCommitSha ?? 'missing'}，head=${commits[0]?.sha ?? 'missing'}），请人工核验后受控收尾`
            );
          }
        } else {
          if (commits.length !== 1 || !isInitialCommitMatch(commits[0])) {
            return markManualRequired(
              'M0 尚未合并前 main 分支已出现多余提交或非受管业务改动，已停止自动覆盖'
            );
          }
          if (rootSha && commits[0].sha !== rootSha) {
            return markManualRequired(
              `main 根提交与记录不一致（记录 ${rootSha}，当前 ${commits[0].sha}），已停止自动接入`
            );
          }
          if (!rootSha) {
            if (!/^[0-9a-f]{64}$/i.test(commits[0].sha)) {
              return markManualRequired('检测到非 SHA-256 根提交，已停止自动接入');
            }
            const readme = await ctx.gh.getFileContent(repo.owner, repo.name, 'README.md', 'main');
            if (readme !== `# ${repo.name}\n`) {
              return markManualRequired('README.md 内容与预期初始化模板不一致，已停止自动接入');
            }
            rootSha = commits[0].sha;
          }
        }
      }
      if (openPr) {
        const prCommits = await ctx.gh.listPullCommits(repo.name, openPr.number, 1, 100);
        if (
          prCommits.length === 0 ||
          prCommits.length >= 100 ||
          prCommits.some((c) => !c.authorLogin || !isWriterBot(c.authorLogin))
        ) {
          return markManualRequired(
            `开放的 M0 PR #${openPr.number} 提交为空、超过 100 条核验上限或存在非 ${BRAND.appSlugs.writer}[bot] 提交，已停止自动合并`
          );
        }
      }
    }

    const priorStage = existingRun?.stage;
    const initialStage = mergedPr
      ? 'pr_merged'
      : rootSha
        ? stageAtLeast(priorStage, 'root_committed')
          ? priorStage!
          : 'root_committed'
        : stageAtLeast(priorStage, 'settings_applied')
          ? priorStage!
          : 'started';

    // 任何 GitHub 写入之前先持久化 in_progress 进度，确保首写失败或根提交回包丢失均可安全续跑。
    await upsertOnboardingRun(ctx.db, {
      repositoryId: repo.id,
      repositoryName: repo.name,
      status: 'in_progress',
      stage: initialStage as NonNullable<typeof existingRun>['stage'],
      rootCommitSha: rootSha,
      milestoneNumber: m0?.number ?? existingRun?.milestoneNumber ?? null,
      issueNumber: existingRun?.issueNumber ?? null,
      prNumber: mergedPr?.number ?? openPr?.number ?? existingRun?.prNumber ?? null,
      mergedPrSha: mergedPr?.mergeCommitSha ?? existingRun?.mergedPrSha ?? null,
      nowIso: nowFn(),
      errorSummary: null,
    });

    let ranInitialSetup = false;
    if (!stageAtLeast(priorStage, 'settings_applied')) {
      await ctx.gh.alignRepoSettings(repo.name);
      await ctx.gh.reconcileRepoLabels(repo.name);
      ranInitialSetup = true;
      await upsertOnboardingRun(ctx.db, {
        repositoryId: repo.id,
        repositoryName: repo.name,
        status: 'in_progress',
        stage: 'settings_applied',
        rootCommitSha: rootSha,
        nowIso: nowFn(),
      });
    }

    if (isEmpty) {
      const committedSha = await ctx.gh.createInitialRootCommit(repo.name, {
        'README.md': `# ${repo.name}\n`,
      });
      // 空仓初始化前无法获知对象格式；若首个提交返回 SHA-1（非 64 位十六进制）立即中止后续全部治理写入。
      if (repo.objectFormat.toLowerCase() === 'empty' && !/^[0-9a-f]{64}$/i.test(committedSha)) {
        return markManualRequired('初始化根提交为 SHA-1，非 sha256 仓库，已中止后续治理写入');
      }
      rootSha = committedSha;
      ranInitialSetup = true;
      await upsertOnboardingRun(ctx.db, {
        repositoryId: repo.id,
        repositoryName: repo.name,
        status: 'in_progress',
        stage: 'root_committed',
        rootCommitSha: rootSha,
        nowIso: nowFn(),
      });
    }

    let currentRulesets: readonly unknown[] | null = null;
    if (!stageAtLeast(priorStage, 'baseline_applied')) {
      currentRulesets = await ctx.gh.getRulesets(repo.name);
      await ctx.gh.ensureRuleset(repo.name, desiredBaselineRuleset(), currentRulesets);
      await upsertOnboardingRun(ctx.db, {
        repositoryId: repo.id,
        repositoryName: repo.name,
        status: 'in_progress',
        stage: 'baseline_applied',
        rootCommitSha: rootSha,
        nowIso: nowFn(),
      });
    }

    const m0Blueprint = buildM0OnboardingBlueprint(repo.name);
    let createdNewMilestone = false;
    if (!m0) {
      m0 = await ctx.gh.createMilestone(
        repo.name,
        m0Blueprint.milestone.title,
        m0Blueprint.milestone.description
      );
      createdNewMilestone = true;
    }

    let m0Issue: { number: number; state: string } | undefined;
    if (!createdNewMilestone) {
      const issues = await ctx.gh.listIssues(repo.name, 'all');
      m0Issue = issues.find((i) => i.milestoneNumber === m0!.number && i.title.includes('初始化治理基线'));
    }
    if (!m0Issue) {
      m0Issue = await ctx.gh.createIssue(repo.name, {
        title: m0Blueprint.issue.title,
        body: m0Blueprint.issue.body,
        milestoneNumber: m0.number,
        labels: m0Blueprint.issue.labels,
        type: m0Blueprint.issue.type,
      });
    }
    await upsertOnboardingRun(ctx.db, {
      repositoryId: repo.id,
      repositoryName: repo.name,
      status: 'in_progress',
      stage: mergedPr ? 'pr_merged' : 'issue_ready',
      rootCommitSha: rootSha,
      milestoneNumber: m0.number,
      issueNumber: m0Issue.number,
      prNumber: mergedPr?.number ?? openPr?.number ?? existingRun?.prNumber ?? null,
      mergedPrSha: mergedPr?.mergeCommitSha ?? existingRun?.mergedPrSha ?? null,
      nowIso: nowFn(),
    });

    // 双阶段自驱续跑：首轮已完成设置/标签/根提交/基线规则集与接入单后交由下一轮队列执行建 PR、合并与独立 AC-3 全量回读，
    // 确保每轮 Cloudflare Worker 调用均严格远离 50 次 subrequest 上限。
    if (ranInitialSetup && !mergedPr && ctx.enqueueOnboardingContinuation) {
      await ctx.enqueueOnboardingContinuation({
        repository: repo.name,
        repositoryId: repo.id,
        stage: 'issue_ready',
      });
      return {
        action: 'continuing',
        milestoneNumber: m0.number,
        issueNumber: m0Issue.number,
      };
    }

    const bundle = buildDesiredConsumerBundle(repo.name, ctx.hookFiles ?? {});
    let targetPrNumber: number;
    let mergedSha: string | null = mergedPr?.mergeCommitSha ?? existingRun?.mergedPrSha ?? null;

    if (mergedPr) {
      targetPrNumber = mergedPr.number;
      try {
        await ctx.gh.deleteBranch(repo.name, branch);
      } catch {
        // delete_branch_on_merge 已删分支或瞬时失败时不得阻断收尾。
      }
    } else {
      let pr = openPr;
      let headSha: string;
      if (!pr) {
        const expectedBranchCommitMsg = `chore(gov): 初始化 ${BRAND.managedBaselineVersion} 治理基线`;
        if (existingM0Branch) {
          // 建分支已成功但 createPullRequest 瞬时失败的孤立分支：仅在可信核验后直接复用建 PR，严禁重复 POST /git/refs。
          if (!ctx.gh.listCommits) {
            return markManualRequired(`已存在孤立分支 ${branch} 但无法核验提交归属，已停止自动建 PR`);
          }
          const branchCommits = await ctx.gh.listCommits(repo.name, branch, 5);
          if (
            branchCommits.length === 0 ||
            branchCommits.length >= 5 ||
            branchCommits[0].sha !== existingM0Branch.sha ||
            branchCommits[0].message.trim() !== expectedBranchCommitMsg ||
            branchCommits.some((c) => !c.authorLogin || !isWriterBot(c.authorLogin))
          ) {
            return markManualRequired(
              `孤立分支 ${branch} 提交无法核验为纯 ${BRAND.appSlugs.writer}[bot] 初始化提交，请人工核验`
            );
          }
          headSha = existingM0Branch.sha;
        } else {
          headSha = await ctx.gh.upsertBranchWithFiles(
            repo.name,
            branch,
            'main',
            bundle,
            expectedBranchCommitMsg,
            rootSha ? { knownBaseSha: rootSha, assumeNewBranch: true } : undefined
          );
        }
        pr = await ctx.gh.createPullRequest(repo.name, {
          title: expectedBranchCommitMsg,
          body: `本 PR 完成新消费仓首次全自动 M0 治理基线接入。\n\nCloses #${m0Issue.number}\n`,
          head: branch,
          base: 'main',
        });
      } else {
        headSha = pr.headSha;
      }
      targetPrNumber = pr.number;
      await upsertOnboardingRun(ctx.db, {
        repositoryId: repo.id,
        repositoryName: repo.name,
        status: 'in_progress',
        stage: 'pr_created',
        rootCommitSha: rootSha,
        milestoneNumber: m0.number,
        issueNumber: m0Issue.number,
        prNumber: targetPrNumber,
        nowIso: nowFn(),
      });

      // 仅在全新空仓首次 M0 接入（或其可信断点恢复）流程内允许自动合并初始化 PR。
      mergedSha = await ctx.gh.squashMergePullRequest(
        repo.name,
        pr.number,
        headSha,
        `chore(gov): 初始化 ${BRAND.managedBaselineVersion} 治理基线`
      );
      await upsertOnboardingRun(ctx.db, {
        repositoryId: repo.id,
        repositoryName: repo.name,
        status: 'in_progress',
        stage: 'pr_merged',
        rootCommitSha: rootSha,
        milestoneNumber: m0.number,
        issueNumber: m0Issue.number,
        prNumber: targetPrNumber,
        mergedPrSha: mergedSha,
        nowIso: nowFn(),
      });
      try {
        await ctx.gh.deleteBranch(repo.name, branch);
      } catch {
        // delete_branch_on_merge 已删分支或瞬时失败时不得阻断后续规则集下发与 M0 关单。
      }
    }

    const rulesetsBeforeGovChecks = currentRulesets ?? (await ctx.gh.getRulesets(repo.name));
    await ctx.gh.ensureRuleset(
      repo.name,
      desiredGovChecksRuleset(ctx.adminAppId, ctx.reviewerAppId),
      rulesetsBeforeGovChecks
    );
    if (m0Issue.state !== 'closed') {
      await ctx.gh.closeIssue(repo.name, m0Issue.number);
    }
    if (m0.state !== 'closed') {
      await ctx.gh.closeMilestone(repo.name, m0.number);
    }

    // AC-3 独立终态回读确认：受管 MANIFEST、独立 GET /repos + 安全/Actions 设置、两套必需 Ruleset 与关单状态全部核验合规后才标记 completed。
    const manifestContent = await ctx.gh.getFileContent(repo.owner, repo.name, MANIFEST_PATH, 'main');
    if (manifestContent !== bundle[MANIFEST_PATH]) {
      throw new Error(`M0 终态回读校验失败：${MANIFEST_PATH} 缺失或与预期基线不一致`);
    }
    if (ctx.gh.verifyRepoOnboardingSettings) {
      const settingDrift = await ctx.gh.verifyRepoOnboardingSettings(repo.name);
      if (settingDrift.length > 0) {
        throw new Error(`M0 终态回读校验失败：仓库设置未对齐（${settingDrift.join('、')}）`);
      }
    }
    const verifiedRulesets = await ctx.gh.getRulesets(repo.name);
    const rulesetEval = evaluateRulesets(verifiedRulesets, repo.name, {
      adminAppId: ctx.adminAppId,
      reviewerAppId: ctx.reviewerAppId,
    });
    if (rulesetEval.status !== 'compliant' || !rulesetEval.hasGovChecks) {
      throw new Error(
        `M0 终态回读校验失败：规则集状态 ${rulesetEval.status}（${rulesetEval.drift.join('、') || 'missing-gov-checks'}）`
      );
    }
    const verifiedIssue = await ctx.gh.getIssue(repo.owner, repo.name, m0Issue.number);
    if (verifiedIssue?.state !== 'closed') {
      throw new Error(`M0 终态回读校验失败：接入单 #${m0Issue.number} 状态为 ${verifiedIssue?.state ?? 'missing'}`);
    }
    const verifiedMilestones = await ctx.gh.listMilestones(repo.name);
    const verifiedM0 = verifiedMilestones.find((m) => m.number === m0!.number);
    if (verifiedM0?.state !== 'closed') {
      throw new Error(`M0 终态回读校验失败：里程碑 #${m0.number} 状态为 ${verifiedM0?.state ?? 'missing'}`);
    }

    const doneIso = nowFn();
    await upsertOnboardingRun(ctx.db, {
      repositoryId: repo.id,
      repositoryName: repo.name,
      status: 'completed',
      stage: 'verified',
      rootCommitSha: rootSha,
      milestoneNumber: m0.number,
      issueNumber: m0Issue.number,
      prNumber: targetPrNumber,
      mergedPrSha: mergedSha,
      nowIso: doneIso,
      completedAt: doneIso,
      errorSummary: null,
    });

    return {
      action: 'onboarded',
      milestoneNumber: m0.number,
      issueNumber: m0Issue.number,
      prNumber: targetPrNumber,
    };
  } finally {
    await releaseRepoLease(ctx.db, repo.name, holder);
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
  const nowIso = (ctx.now ?? (() => new Date().toISOString()))();
  const repo = await ctx.gh.getRepo(repoName);
  const check = isCompliantPublicRepo(repo, true, true);
  if (!check.ok) {
    return { action: 'skipped', reason: check.reason };
  }

  const leased = await acquireRepoLease(ctx.db, repo.name, holder, nowIso);
  if (!leased) {
    return { action: 'lease-busy', reason: '仓库当前正由其他任务持有租约' };
  }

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
      await ctx.gh.alignRepoSettings(repo.name);
      const labelRes = await ctx.gh.reconcileRepoLabels(repo.name, [], {
        maxWrites: GOV_SYNC_LABEL_MAX_WRITES,
      });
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
      // 无受管文件差异的常规恢复路径：完整对齐仓库设置、有界分批标签与选择性修复 Rulesets。
      await ctx.gh.alignRepoSettings(repo.name);
      const labelRes = await ctx.gh.reconcileRepoLabels(repo.name, customLabels, {
        maxWrites: CONSUMER_SYNC_LABEL_MAX_WRITES,
      });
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
      await ctx.gh.upsertBranchWithFiles(
        repo.name,
        branch,
        'main',
        toWrite,
        `chore(gov): 同步 ${version} 治理基线`
      );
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
    await releaseRepoLease(ctx.db, repo.name, holder);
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

  const nowIso = (ctx.now ?? (() => new Date().toISOString()))();
  const leaseHolder = `review-submit:${deliveryId}`;
  const leased = await acquireRepoLease(ctx.db, repo.name, leaseHolder, nowIso);
  if (!leased) {
    return { ok: false, status: 409, code: 'lease-busy', error: `仓库 ${repo.name} 正由其他任务持有租约，请重新签发并提交` };
  }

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

    await ctx.gh.publishCheckRun('reviewer', repo.name, {
      name: BRAND.checkAutoReview,
      headSha: pr.headSha,
      status: 'completed',
      conclusion: rendered.checkConclusion,
      title: rendered.checkTitle,
      summary: rendered.checkSummary,
    });
    await ctx.gh.postPullReview(repo.name, submission.prNumber, pr.headSha, rendered.reviewBody);

    const govRes = await processPullRequestLocked(ctx, repo, repo.name, submission.prNumber);
    return {
      ok: true,
      passed: rendered.passed,
      conclusion: rendered.checkConclusion,
      digest: rendered.digest,
      governanceAction: govRes.action,
      governanceStatus: govRes.evaluation?.status ?? 'skipped',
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

  const nowIso = (ctx.now ?? (() => new Date().toISOString()))();
  const leaseHolder = options?.leaseHolder ?? `pr:${repo.name}#${prNumber}:${nowIso}`;
  const leased = await acquireRepoLease(ctx.db, repo.name, leaseHolder, nowIso);
  if (!leased) {
    if (options?.retryOnLeaseBusy) {
      throw new Error(`仓库 ${repo.name} 正由其他任务持有租约，等待队列重试`);
    }
    return { action: 'skipped', reason: '仓库当前正由其他任务持有租约' };
  }

  try {
    return await processPullRequestLocked(ctx, repo, repoName, prNumber, buttonApproval);
  } finally {
    await releaseRepoLease(ctx.db, repo.name, leaseHolder);
  }
}

async function processPullRequestLocked(
  ctx: OrchestratorContext,
  repo: RepoDetails,
  repoName: string,
  prNumber: number,
  buttonApproval?: ButtonApprovalInput
): Promise<PrProcessResult> {
  const pr = await ctx.gh.getPullRequest(repoName, prNumber);
  if (pr.state !== 'open' || pr.draft) {
    return { action: 'skipped', reason: `PR #${prNumber} 非开放非草稿状态` };
  }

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
      getRulesets: (r) => ctx.gh.getRulesets(r),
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

  // 确认当前 headSha 上各检查的最新一条均已完成且通过（跳过 yantai/governance 自身，避免旧的失败重跑记录误阻塞合并）。
  const latestRuns = await ctx.gh.listCheckRuns(repoName, pr.headSha);
  const latestByName = new Map<string, (typeof latestRuns)[number]>();
  for (const run of latestRuns) {
    if (run.name === BRAND.checkGovernance) continue;
    const prev = latestByName.get(run.name);
    if (!prev) {
      latestByName.set(run.name, run);
      continue;
    }
    const prevMs = prev.completedAt ? Date.parse(prev.completedAt) : Number.NaN;
    const curMs = run.completedAt ? Date.parse(run.completedAt) : Number.NaN;
    if (Number.isFinite(curMs) && Number.isFinite(prevMs)) {
      if (curMs >= prevMs) latestByName.set(run.name, run);
    } else {
      latestByName.set(run.name, run);
    }
  }
  const otherBlocking = [...latestByName.values()].some(
    (r) =>
      r.status !== 'completed' || (r.conclusion !== 'success' && r.conclusion !== 'neutral' && r.conclusion !== 'skipped')
  );
  if (otherBlocking) {
    return { action: 'blocked', evaluation, reason: '当前提交存在未完成或失败的其他检查' };
  }

  if (!evaluation.headSha) {
    return { action: 'blocked', evaluation, reason: '缺少有效的 headSha' };
  }

  const mergeSha = await ctx.gh.squashMergePullRequest(repoName, prNumber, evaluation.headSha, pr.title);
  try {
    await ctx.gh.deleteBranch(repoName, pr.headRef);
  } catch {
    // 删除源分支瞬时失败不得阻断已合入 PR 的显式关单，且仓库已启用 delete_branch_on_merge。
  }
  // yantai-merger 按四权分立不具备 issues:write，合并成功后由 yantai-admin 显式关闭 Closes 关联单与开放的 M0.x 补丁里程碑。
  if (
    evaluation.issueRef &&
    evaluation.issueRef.closesIssue &&
    evaluation.issueRef.repo.toLowerCase() === repoName.toLowerCase()
  ) {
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
  return { action: 'merged', evaluation, mergeSha };
}

export async function handleQueueEvent(
  ctx: OrchestratorContext,
  payload: QueueEventPayload
): Promise<string> {
  if (payload.event === 'repository' && payload.action === 'created') {
    const res = await runEmptyRepoOnboarding(ctx, payload.repository, `delivery:${payload.deliveryId}`);
    return `onboarding:${res.action}`;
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

export async function runPrSweepCron(ctx: OrchestratorContext): Promise<readonly string[]> {
  const results: string[] = [];
  const nowIso = (ctx.now ?? (() => new Date().toISOString()))();
  const repos = await ctx.gh.listOrgRepos();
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
    const prs = await ctx.gh.listOpenPullRequests(repo.name);
    for (const pr of prs) {
      if (pr.draft) continue;
      const res = await processPullRequest(ctx, repo.name, pr.number, undefined, {
        leaseHolder: `cron:pr-sweep:${nowIso}`,
        retryOnLeaseBusy: false,
      });
      results.push(`${repo.name}#${pr.number}:${res.action}`);
    }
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
