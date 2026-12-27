// Cloudflare Worker 主入口：{ fetch, queue, scheduled }。
// 本模块不导入任何 node:* 依赖，可在 Cloudflare Workers 原生运行。
import { BRAND } from '../packages/core/index.ts';
import { parseApprovalComment } from '../packages/checks/index.ts';
import {
  DEFAULT_REPO_LEASE_TTL_SECONDS,
  DELIVERY_ALERT_MAX_ISSUES_PER_RUN,
  claimDeliveryForProcessing,
  claimOutboxForCompensation,
  completeDeliveryProcessing,
  escalateStuckAndUnrecoverableDeliveries,
  failDeliveryProcessing,
  isAutomationEnabled,
  listRetryableOutboxDeliveries,
  listUnalertedManualDeliveries,
  markDeliveryStatus,
  markManualDeliveriesAlerted,
  markOutboxEnqueueFailed,
  markOutboxEnqueued,
  markOutboxInvalidPayload,
  prepareWebhookDeliveryForEnqueue,
  pruneExpiredDeliveries,
  reconcileTerminalOutboxWithDeliveries,
  recordDelivery,
  requeueDeliveryProcessing,
  type D1Like,
  type EscalatedDelivery,
  type RetryableOutboxEntry,
  type UnalertedManualDelivery,
} from './db.ts';
import { createGitHubGateway, type FourAppCredentials, type GitHubGateway } from './github-client.ts';
import { DEFAULT_HOOK_FILES } from './hook-bundle.ts';
import {
  SubrequestBudgetExceededError,
  WORKER_SUBREQUEST_HARD_LIMIT,
  handleQueueEvent,
  isLeaseBusyOutcome,
  runDriftAuditCron,
  runPrSweepCron,
  submitExternalReview,
  type OrchestratorContext,
} from './orchestrator.ts';
import {
  MAX_REVIEW_BODY_BYTES,
  MAX_WEBHOOK_BODY_BYTES,
  jsonResponse,
  readBoundedBodyBytes,
  redactLogText,
  signQueueEnvelope,
  validateWebhookRoute,
  verifyGitHubSignature,
  verifyQueueEnvelope,
  verifyReviewSubmission,
  type QueueEventPayload,
  type SignedQueueEnvelope,
} from './security.ts';

export type QueueProducerLike = {
  send: (message: SignedQueueEnvelope) => Promise<void>;
};

export type QueueMessageLike<T = unknown> = {
  body: T;
  ack: () => void;
  retry: (options?: { delaySeconds?: number }) => void;
};

export type QueueBatchLike<T = unknown> = {
  messages: readonly QueueMessageLike<T>[];
};

export type ScheduledControllerLike = {
  cron: string;
  scheduledTime: number;
};

export type WorkerEnv = {
  DB: D1Like;
  GOVERNANCE_QUEUE: QueueProducerLike;
  WEBHOOK_SECRET: string;
  QUEUE_SECRET: string;
  ADMIN_APP_ID: string;
  ADMIN_INSTALLATION_ID: string;
  ADMIN_KEY: string;
  WRITER_APP_ID: string;
  WRITER_INSTALLATION_ID: string;
  WRITER_KEY: string;
  REVIEWER_APP_ID: string;
  REVIEWER_INSTALLATION_ID: string;
  REVIEWER_KEY: string;
  MERGER_APP_ID: string;
  MERGER_INSTALLATION_ID: string;
  MERGER_KEY: string;
  REVIEW_VERIFIER_PUBLIC_KEY?: string;
  DRIFT_AUDIT_CRON?: string;
};

export type WorkerDeps = Readonly<{
  ghFactory?: (credentials: FourAppCredentials) => GitHubGateway;
  fetchImpl?: typeof fetch;
  hookFiles?: Readonly<Record<string, string>>;
  now?: () => string;
  logger?: (level: 'info' | 'error', message: string) => void;
  subrequestHardLimit?: number;
}>;

function loadCredentials(env: WorkerEnv): FourAppCredentials {
  return {
    admin: {
      appId: Number(env.ADMIN_APP_ID),
      installationId: Number(env.ADMIN_INSTALLATION_ID),
      privateKeyPem: env.ADMIN_KEY,
    },
    writer: {
      appId: Number(env.WRITER_APP_ID),
      installationId: Number(env.WRITER_INSTALLATION_ID),
      privateKeyPem: env.WRITER_KEY,
    },
    reviewer: {
      appId: Number(env.REVIEWER_APP_ID),
      installationId: Number(env.REVIEWER_INSTALLATION_ID),
      privateKeyPem: env.REVIEWER_KEY,
    },
    merger: {
      appId: Number(env.MERGER_APP_ID),
      installationId: Number(env.MERGER_INSTALLATION_ID),
      privateKeyPem: env.MERGER_KEY,
    },
  };
}

function collectSecrets(env: WorkerEnv): readonly (string | undefined)[] {
  return [
    env.WEBHOOK_SECRET,
    env.QUEUE_SECRET,
    env.ADMIN_KEY,
    env.WRITER_KEY,
    env.REVIEWER_KEY,
    env.MERGER_KEY,
  ];
}

function buildMinimalProjection(
  deliveryId: string,
  event: string,
  raw: Record<string, unknown>,
  receivedAt: string
): QueueEventPayload | null {
  const action = typeof raw.action === 'string' ? raw.action : '';
  const repoObj = raw.repository as Record<string, unknown> | undefined;
  const repoOwnerObj = repoObj?.owner as Record<string, unknown> | undefined;
  const repoName = typeof repoObj?.name === 'string' ? repoObj.name : '';
  const repoId = typeof repoObj?.id === 'number' ? repoObj.id : 0;
  if (!repoName || repoId <= 0) return null;
  if (
    (event === 'issue_dependencies' || event === 'issues') &&
    typeof repoOwnerObj?.login === 'string' &&
    repoOwnerObj.login.toLowerCase() !== BRAND.orgName.toLowerCase()
  ) {
    return null;
  }

  const prObj = raw.pull_request as Record<string, unknown> | undefined;
  const issueObj = raw.issue as Record<string, unknown> | undefined;
  const blockedIssueObj = raw.blocked_issue as Record<string, unknown> | undefined;
  const blockedIssueRepoObj = raw.blocked_issue_repo as Record<string, unknown> | undefined;
  const blockedIssueRepoOwner = blockedIssueRepoObj?.owner as Record<string, unknown> | undefined;
  const commentObj = raw.comment as Record<string, unknown> | undefined;
  const commentUser = commentObj?.user as Record<string, unknown> | undefined;
  const checkRunObj = raw.check_run as Record<string, unknown> | undefined;
  const checkRunAppObj = checkRunObj?.app as Record<string, unknown> | undefined;
  const checkRunPrs = Array.isArray(checkRunObj?.pull_requests)
    ? (checkRunObj.pull_requests as Array<Record<string, unknown>>)
    : [];
  const checkRunPrNo = typeof checkRunPrs[0]?.number === 'number' ? checkRunPrs[0].number : undefined;
  const requestedAction = raw.requested_action as Record<string, unknown> | undefined;
  const senderObj = raw.sender as Record<string, unknown> | undefined;
  const isPrComment = Boolean(issueObj?.pull_request);
  let targetIssueNumber: number | undefined;
  if (event === 'issue_dependencies') {
    if (
      typeof blockedIssueRepoOwner?.login === 'string' &&
      blockedIssueRepoOwner.login.toLowerCase() !== BRAND.orgName.toLowerCase()
    ) {
      return null;
    }
    if (
      typeof blockedIssueRepoObj?.name === 'string' &&
      blockedIssueRepoObj.name.toLowerCase() !== repoName.toLowerCase()
    ) {
      return null;
    }
    const targetIssue = blockedIssueObj ?? issueObj;
    if (
      !targetIssue ||
      Boolean(targetIssue.pull_request) ||
      typeof targetIssue.number !== 'number' ||
      !Number.isSafeInteger(targetIssue.number) ||
      targetIssue.number <= 0
    ) {
      return null;
    }
    targetIssueNumber = targetIssue.number;
  } else if (event === 'issues') {
    if (
      !issueObj ||
      Boolean(issueObj.pull_request) ||
      typeof issueObj.number !== 'number' ||
      !Number.isSafeInteger(issueObj.number) ||
      issueObj.number <= 0
    ) {
      return null;
    }
    targetIssueNumber = issueObj.number;
  } else if (!isPrComment && typeof issueObj?.number === 'number') {
    targetIssueNumber = issueObj.number;
  }
  let canonicalCommentBody: string | undefined;
  if (event === 'issue_comment') {
    const rawBody = typeof commentObj?.body === 'string' ? commentObj.body : '';
    const trimmedBody = rawBody.trim();
    if (!isPrComment) {
      if (!/^\/yantai\s+sync$/.test(trimmedBody)) return null;
      canonicalCommentBody = '/yantai sync';
    } else {
      const parsed = parseApprovalComment(rawBody);
      if (!parsed) return null;
      canonicalCommentBody =
        parsed.kind === 'revoke'
          ? '/yantai revoke'
          : parsed.kind === 'approve-close'
            ? `/yantai approve-close ${parsed.digest}`
            : `/yantai approve ${parsed.digest}`;
    }
  }

  return {
    deliveryId,
    event,
    action,
    repository: repoName,
    repositoryId: repoId,
    ...(typeof prObj?.number === 'number'
      ? { prNumber: prObj.number }
      : isPrComment && typeof issueObj?.number === 'number'
        ? { prNumber: issueObj.number }
        : checkRunPrNo !== undefined
          ? { prNumber: checkRunPrNo }
          : {}),
    ...(targetIssueNumber !== undefined ? { issueNumber: targetIssueNumber } : {}),
    ...(typeof commentObj?.id === 'number' ? { commentId: commentObj.id } : {}),
    ...(canonicalCommentBody !== undefined ? { commentBody: canonicalCommentBody } : {}),
    ...(typeof commentUser?.login === 'string' ? { commentAuthor: commentUser.login } : {}),
    ...(typeof commentObj?.created_at === 'string' ? { commentCreatedAt: commentObj.created_at } : {}),
    ...(typeof commentObj?.updated_at === 'string' ? { commentUpdatedAt: commentObj.updated_at } : {}),
    ...(isPrComment ? { isPullRequestComment: true } : {}),
    ...(typeof requestedAction?.identifier === 'string' ? { actionIdentifier: requestedAction.identifier } : {}),
    ...(event === 'check_run' && typeof senderObj?.login === 'string' ? { actionActor: senderObj.login } : {}),
    ...(typeof checkRunObj?.head_sha === 'string' ? { checkRunHeadSha: checkRunObj.head_sha } : {}),
    ...(typeof checkRunObj?.completed_at === 'string' ? { checkRunCompletedAt: checkRunObj.completed_at } : {}),
    ...(typeof checkRunObj?.name === 'string' ? { checkRunName: checkRunObj.name } : {}),
    ...(typeof checkRunAppObj?.id === 'number' ? { checkRunAppId: checkRunAppObj.id } : {}),
    receivedAt,
  };
}

function parseStoredQueuePayload(row: RetryableOutboxEntry): QueueEventPayload | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.payloadJson);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const p = parsed as Record<string, unknown>;
  if (
    typeof p.deliveryId !== 'string' ||
    typeof p.event !== 'string' ||
    typeof p.action !== 'string' ||
    typeof p.repository !== 'string' ||
    typeof p.repositoryId !== 'number' ||
    !Number.isSafeInteger(p.repositoryId) ||
    p.repositoryId <= 0 ||
    typeof p.receivedAt !== 'string'
  ) {
    return null;
  }
  if (
    p.deliveryId !== row.deliveryId ||
    p.event !== row.event ||
    p.action !== row.action ||
    p.repository !== row.repository
  ) {
    return null;
  }
  return {
    deliveryId: p.deliveryId,
    event: p.event,
    action: p.action,
    repository: p.repository,
    repositoryId: p.repositoryId,
    ...(typeof p.prNumber === 'number' ? { prNumber: p.prNumber } : {}),
    ...(typeof p.issueNumber === 'number' ? { issueNumber: p.issueNumber } : {}),
    ...(typeof p.commentId === 'number' ? { commentId: p.commentId } : {}),
    ...(typeof p.commentBody === 'string' ? { commentBody: p.commentBody } : {}),
    ...(typeof p.commentAuthor === 'string' ? { commentAuthor: p.commentAuthor } : {}),
    ...(typeof p.commentCreatedAt === 'string' ? { commentCreatedAt: p.commentCreatedAt } : {}),
    ...(typeof p.commentUpdatedAt === 'string' ? { commentUpdatedAt: p.commentUpdatedAt } : {}),
    ...(p.isPullRequestComment === true ? { isPullRequestComment: true } : {}),
    ...(typeof p.actionIdentifier === 'string' ? { actionIdentifier: p.actionIdentifier } : {}),
    ...(typeof p.actionActor === 'string' ? { actionActor: p.actionActor } : {}),
    ...(typeof p.checkRunHeadSha === 'string' ? { checkRunHeadSha: p.checkRunHeadSha } : {}),
    ...(typeof p.checkRunCompletedAt === 'string' ? { checkRunCompletedAt: p.checkRunCompletedAt } : {}),
    ...(typeof p.checkRunName === 'string' ? { checkRunName: p.checkRunName } : {}),
    ...(typeof p.checkRunAppId === 'number' ? { checkRunAppId: p.checkRunAppId } : {}),
    receivedAt: p.receivedAt,
  };
}

export type DeliveryCompensationSummary = Readonly<{
  scanned: number;
  enqueued: number;
  enqueueFailed: number;
  ledgerSyncFailed: number;
  escalated: readonly EscalatedDelivery[];
  alertsCreated: number;
}>;

function formatDeliveryAlertMarker(item: UnalertedManualDelivery): string {
  const version = item.fenceToken ? item.fenceToken.slice(0, 12) : item.updatedAt;
  return `<!-- yantai:delivery-alert:${item.deliveryId}@${version} -->`;
}

export async function runDeliveryCompensationCron(
  ctx: OrchestratorContext,
  env: Pick<WorkerEnv, 'DB' | 'GOVERNANCE_QUEUE' | 'QUEUE_SECRET'>,
  options: {
    now?: () => string;
    logger?: (level: 'info' | 'error', message: string) => void;
    secrets?: readonly (string | undefined)[];
  } = {}
): Promise<DeliveryCompensationSummary> {
  const nowIso = (options.now ?? ctx.now ?? (() => new Date().toISOString()))();
  const log = options.logger ?? ((level, msg) => console[level](msg));
  const secrets = options.secrets ?? [env.QUEUE_SECRET];

  await reconcileTerminalOutboxWithDeliveries(env.DB, nowIso);
  const candidates = await listRetryableOutboxDeliveries(env.DB, nowIso);
  let enqueued = 0;
  let enqueueFailed = 0;
  let ledgerSyncFailed = 0;
  const escalated: EscalatedDelivery[] = [];

  for (const row of candidates) {
    const claimToken = crypto.randomUUID();
    const claimed = await claimOutboxForCompensation(env.DB, row.deliveryId, nowIso, claimToken);
    if (!claimed) continue;

    const payload = parseStoredQueuePayload(row);
    if (!payload) {
      const marked = await markOutboxInvalidPayload(env.DB, row.deliveryId, claimToken, nowIso, 'stored_payload_invalid');
      if (marked) {
        escalated.push({
          deliveryId: row.deliveryId,
          event: row.event,
          action: row.action,
          repository: row.repository,
          receivedAt: row.receivedAt,
          reason: 'invalid_payload',
          detail: 'stored_payload_invalid',
        });
      }
      continue;
    }

    try {
      const envelope = await signQueueEnvelope(env.QUEUE_SECRET, payload);
      await env.GOVERNANCE_QUEUE.send(envelope);
    } catch (error) {
      enqueueFailed += 1;
      const rawMsg = error instanceof Error ? error.message : String(error);
      const safeMsg = redactLogText(rawMsg, secrets).slice(0, 400);
      const res = await markOutboxEnqueueFailed(env.DB, row.deliveryId, claimToken, nowIso, safeMsg);
      if (res.exhausted) {
        escalated.push({
          deliveryId: row.deliveryId,
          event: row.event,
          action: row.action,
          repository: row.repository,
          receivedAt: row.receivedAt,
          reason: 'enqueue_retries_exhausted',
          detail: 'compensation_send_failed',
        });
      } else if (!res.updated) {
        log(
          'error',
          `[yantai-worker] delivery_enqueue_failed_fenced_out source=cron delivery_id=${row.deliveryId} repo=${row.repository} event=${row.event}:${row.action}`
        );
      } else {
        log(
          'error',
          `[yantai-worker] delivery_enqueue_failed source=cron delivery_id=${row.deliveryId} repo=${row.repository} event=${row.event}:${row.action} next_retry_at=${res.nextRetryAt ?? 'none'} error=${safeMsg}`
        );
      }
      continue;
    }

    try {
      const updated = await markOutboxEnqueued(env.DB, row.deliveryId, claimToken, nowIso);
      if (updated) {
        enqueued += 1;
      } else {
        log(
          'error',
          `[yantai-worker] delivery_enqueued_fenced_out source=cron delivery_id=${row.deliveryId} repo=${row.repository} event=${row.event}:${row.action}`
        );
      }
    } catch (error) {
      ledgerSyncFailed += 1;
      const rawMsg = error instanceof Error ? error.message : String(error);
      const safeMsg = redactLogText(rawMsg, secrets).slice(0, 400);
      log(
        'error',
        `[yantai-worker] delivery_ledger_sync_failed source=cron delivery_id=${row.deliveryId} repo=${row.repository} event=${row.event}:${row.action} error=${safeMsg}`
      );
    }
  }

  const newlyEscalated = await escalateStuckAndUnrecoverableDeliveries(env.DB, nowIso);
  escalated.push(...newlyEscalated);

  for (const item of escalated) {
    log(
      'error',
      `[yantai-worker] delivery_manual_required reason=${item.reason} detail=${item.detail} delivery_id=${item.deliveryId} repo=${item.repository} event=${item.event}:${item.action} received_at=${item.receivedAt}`
    );
  }

  let alertsCreated = 0;
  let alertAttempts = 0;
  const unalerted = await listUnalertedManualDeliveries(env.DB);
  if (unalerted.length > 0) {
    const byRepo = new Map<string, UnalertedManualDelivery[]>();
    for (const item of unalerted) {
      const list = byRepo.get(item.repository) ?? [];
      list.push(item);
      byRepo.set(item.repository, list);
    }

    try {
      const openIssues = await ctx.gh.listIssues(BRAND.govRepo, 'open');
      for (const [repoName, items] of byRepo.entries()) {
        if (alertAttempts >= DELIVERY_ALERT_MAX_ISSUES_PER_RUN) break;
        const title = `[投递异常] ${BRAND.orgName}/${repoName}`;
        const existing = openIssues.find((issue) => issue.title === title);
        try {
          if (existing) {
            const notInBody = items.filter((item) => !existing.body.includes(formatDeliveryAlertMarker(item)));
            const alreadyPublished = items.filter((item) => existing.body.includes(formatDeliveryAlertMarker(item)));
            let toPublish = notInBody;
            if (notInBody.length > 0) {
              const comments = await ctx.gh.listPullComments(BRAND.govRepo, existing.number, 1, 100);
              const nextToPublish: UnalertedManualDelivery[] = [];
              for (const item of notInBody) {
                const marker = formatDeliveryAlertMarker(item);
                if (comments.some((c) => c.body.includes(marker))) {
                  alreadyPublished.push(item);
                } else {
                  nextToPublish.push(item);
                }
              }
              toPublish = nextToPublish;
            }
            if (alreadyPublished.length > 0) {
              await markManualDeliveriesAlerted(env.DB, alreadyPublished, nowIso);
            }
            if (toPublish.length === 0) {
              continue;
            }
            if (alertAttempts >= DELIVERY_ALERT_MAX_ISSUES_PER_RUN) break;
            if (!ctx.gh.createIssueComment) {
              log(
                'error',
                `[yantai-worker] delivery_alert_comment_unsupported repo=${repoName} issue=${existing.number}`
              );
              continue;
            }
            const commentLines = toPublish.map(
              (item) =>
                `- \`${item.deliveryId}\` | \`${item.event}:${item.action}\` | \`${item.reason}\` | \`${item.receivedAt}\` ${formatDeliveryAlertMarker(item)}`
            );
            alertAttempts += 1;
            await ctx.gh.createIssueComment(
              BRAND.govRepo,
              existing.number,
              [
                '新增需人工核验的投递异常（仅含脱敏元数据）：',
                '',
                ...commentLines,
                '',
                '请按 `docs/OPERATIONS.md` 第 6 节排查；严禁粘贴原始载荷、评论原文或密钥。',
              ].join('\n')
            );
            await markManualDeliveriesAlerted(env.DB, toPublish, nowIso);
            alertsCreated += 1;
          } else {
            const lines = items.map(
              (item) =>
                `- \`${item.deliveryId}\` | \`${item.event}:${item.action}\` | \`${item.reason}\` | \`${item.receivedAt}\` ${formatDeliveryAlertMarker(item)}`
            );
            alertAttempts += 1;
            await ctx.gh.createIssue(BRAND.govRepo, {
              title,
              body: [
                '### 实际行为',
                '',
                `定时补偿巡检发现仓库 \`${BRAND.orgName}/${repoName}\` 存在需人工核验的投递异常：`,
                '',
                ...lines,
                '',
                '### 预期行为',
                '',
                '已验签投递应在有限重试内入队并消费完成；无法自动恢复时显式升级并告警。',
                '',
                '### 处理建议',
                '',
                '- 按 `docs/OPERATIONS.md` 第 6 节核验脱敏投递元数据与死信队列状态。',
                '- 严禁在 Issue 或日志中粘贴原始 Webhook 载荷、评论原文或任何密钥。',
                '- 若为 `legacy_queued_missing_payload` 或 `enqueue_retries_exhausted`，核实未执行后可在 GitHub App 投递页按同 ID 触发重投补齐。',
              ].join('\n'),
              labels: ['governance'],
              type: 'Bug',
            });
            await markManualDeliveriesAlerted(env.DB, items, nowIso);
            alertsCreated += 1;
          }
        } catch (error) {
          const rawMsg = error instanceof Error ? error.message : String(error);
          const safeMsg = redactLogText(rawMsg, secrets).slice(0, 400);
          log('error', `[yantai-worker] delivery_alert_issue_failed repo=${repoName} error=${safeMsg}`);
        }
      }
    } catch (error) {
      const rawMsg = error instanceof Error ? error.message : String(error);
      const safeMsg = redactLogText(rawMsg, secrets).slice(0, 400);
      log('error', `[yantai-worker] delivery_alert_issue_failed error=${safeMsg}`);
    }
  }

  return {
    scanned: candidates.length,
    enqueued,
    enqueueFailed,
    ledgerSyncFailed,
    escalated,
    alertsCreated,
  };
}

const ALLOWED_WEBHOOK_ACTIONS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['repository', new Set(['created'])],
  ['pull_request', new Set(['opened', 'reopened', 'synchronize', 'ready_for_review', 'edited'])],
  ['issue_comment', new Set(['created'])],
  ['check_run', new Set(['requested_action'])],
  // 组织全仓安装下，blocked_by_* 已唯一覆盖每条本仓/跨仓依赖边，忽略镜像事件 blocking_* 避免重复投递与租约争用。
  ['issue_dependencies', new Set(['blocked_by_added', 'blocked_by_removed'])],
  // 阻塞单关闭或重开不会触发 issue_dependencies，仅放行 closed/reopened 以控制事件噪音。
  ['issues', new Set(['closed', 'reopened'])],
]);

export function createGovernanceWorker(deps: WorkerDeps = {}) {
  const now = deps.now ?? (() => new Date().toISOString());
  const log = deps.logger ?? ((level, msg) => console[level](msg));

  function buildOrchestratorCtx(env: WorkerEnv) {
    const hardLimit = deps.subrequestHardLimit ?? WORKER_SUBREQUEST_HARD_LIMIT;
    let subrequestCount = 0;
    let activeHardLimit: number | null = null;
    const baseFetch = deps.fetchImpl ?? globalThis.fetch;
    const countingFetch: typeof fetch = (input, init) => {
      // 硬熔断：仅对启用预算守卫的依赖事件与 */15 定时巡检生效，在发起超限 fetch 前抛错避开平台 50 次硬杀线。
      if (activeHardLimit !== null && subrequestCount >= activeHardLimit) {
        throw new SubrequestBudgetExceededError(subrequestCount, activeHardLimit);
      }
      subrequestCount += 1;
      return baseFetch(input, init);
    };
    const credentials = loadCredentials(env);
    const secrets = collectSecrets(env);
    const gh = deps.ghFactory
      ? deps.ghFactory(credentials)
      : createGitHubGateway(credentials, { fetchImpl: countingFetch });
    return {
      ctx: {
        db: env.DB,
        gh,
        adminAppId: credentials.admin.appId,
        reviewerAppId: credentials.reviewer.appId,
        hookFiles: deps.hookFiles ?? DEFAULT_HOOK_FILES,
        now,
        ...(deps.ghFactory ? {} : { getSubrequestCount: () => subrequestCount }),
        subrequestHardLimit: hardLimit,
        logger: (level: 'info' | 'error', message: string) => log(level, redactLogText(message, secrets)),
      },
      resetSubrequestCount: (limit: number | null = null) => {
        subrequestCount = 0;
        activeHardLimit = limit;
      },
      hardLimit,
    };
  }

  return {
    async fetch(request: Request, env: WorkerEnv): Promise<Response> {
      const route = validateWebhookRoute(request.url);
      if (route === 'reject') {
        return jsonResponse({ error: 'not_found' }, 404);
      }
      if (route === 'health') {
        if (request.method !== 'GET') return jsonResponse({ error: 'method_not_allowed' }, 405);
        return jsonResponse({ ok: true, org: BRAND.orgName }, 200);
      }

      if (request.method !== 'POST') {
        return jsonResponse({ error: 'method_not_allowed' }, 405);
      }

      if (route === 'review-submit') {
        const publicKey = env.REVIEW_VERIFIER_PUBLIC_KEY?.trim() ?? '';
        if (!publicKey) {
          return jsonResponse({ error: 'verifier_not_configured' }, 503);
        }
        const bodyRead = await readBoundedBodyBytes(request, MAX_REVIEW_BODY_BYTES);
        if (!bodyRead.ok) {
          return jsonResponse({ error: bodyRead.error }, bodyRead.status);
        }
        let envelope: unknown;
        try {
          envelope = JSON.parse(new TextDecoder().decode(bodyRead.bytes));
        } catch {
          return jsonResponse({ error: 'invalid_json' }, 400);
        }
        const receivedAt = now();
        const nowSec = Math.floor(Date.parse(receivedAt) / 1000);
        const verified = await verifyReviewSubmission(publicKey, envelope, nowSec);
        if (!verified.ok) {
          return jsonResponse({ error: verified.error }, verified.status);
        }
        const { submission } = verified;
        const deliveryId = `review-submit:${submission.nonce}`;
        const inserted = await recordDelivery(env.DB, {
          deliveryId,
          event: 'review_submit',
          action: submission.review.verdict,
          repository: submission.repository,
          receivedAt,
        });
        if (!inserted) {
          return jsonResponse({ error: 'duplicate_nonce' }, 409);
        }
        await markDeliveryStatus(env.DB, deliveryId, 'processing', now(), null);
        try {
          const { ctx } = buildOrchestratorCtx(env);
          const result = await submitExternalReview(ctx, submission, deliveryId);
          if (!result.ok) {
            await markDeliveryStatus(env.DB, deliveryId, 'done', now(), `review-submit:${result.code}`);
            return jsonResponse({ error: result.code, message: result.error }, result.status);
          }
          await markDeliveryStatus(
            env.DB,
            deliveryId,
            'done',
            now(),
            `review-submit:${result.conclusion}:${result.governanceAction}`
          );
          return jsonResponse(result, 200);
        } catch (error) {
          const secrets = collectSecrets(env);
          const rawMsg = error instanceof Error ? error.message : String(error);
          const safeMsg = redactLogText(rawMsg, secrets).slice(0, 500);
          log('error', `[yantai-worker] review-submit 处理失败：${safeMsg}`);
          await markDeliveryStatus(env.DB, deliveryId, 'failed', now(), safeMsg);
          return jsonResponse({ error: 'internal_error' }, 500);
        }
      }

      const bodyRead = await readBoundedBodyBytes(request, MAX_WEBHOOK_BODY_BYTES);
      if (!bodyRead.ok) {
        return jsonResponse({ error: bodyRead.error }, bodyRead.status);
      }
      const bodyBytes = bodyRead.bytes;

      // 必须在处理任何事件（包括 ping）之前完成恒定时间 HMAC-SHA256 验签。
      const sigHeader = request.headers.get('x-hub-signature-256');
      const sigOk = await verifyGitHubSignature(env.WEBHOOK_SECRET, bodyBytes, sigHeader);
      if (!sigOk) {
        return jsonResponse({ error: 'invalid_signature' }, 401);
      }

      const event = request.headers.get('x-github-event') ?? '';
      const deliveryId = request.headers.get('x-github-delivery') ?? '';
      if (!event || !deliveryId) {
        return jsonResponse({ error: 'missing_delivery_headers' }, 400);
      }

      if (event === 'ping') {
        return jsonResponse({ ok: true, event: 'ping' }, 200);
      }

      let rawPayload: Record<string, unknown>;
      try {
        rawPayload = JSON.parse(new TextDecoder().decode(bodyBytes)) as Record<string, unknown>;
      } catch {
        return jsonResponse({ error: 'invalid_json' }, 400);
      }
      if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) {
        return jsonResponse({ error: 'invalid_payload' }, 400);
      }

      // 边缘硬过滤：按事件与动作白名单过滤无关事件（如 blocking_* 镜像边事件、issues:edited/labeled、非按钮 check_run），零入队、零 D1 写入。
      const rawAction = typeof rawPayload.action === 'string' ? rawPayload.action : '';
      if (!ALLOWED_WEBHOOK_ACTIONS.get(event)?.has(rawAction)) {
        return jsonResponse({ ok: true, ignored: true }, 200);
      }

      const receivedAt = now();
      const projection = buildMinimalProjection(deliveryId, event, rawPayload, receivedAt);
      if (!projection) {
        return jsonResponse(
          { ok: true, ignored: true },
          event === 'issue_comment' || event === 'issue_dependencies' || event === 'issues' ? 200 : 202
        );
      }

      const claimToken = crypto.randomUUID();
      const prep = await prepareWebhookDeliveryForEnqueue(env.DB, {
        deliveryId,
        event,
        action: projection.action,
        repository: projection.repository,
        receivedAt,
        serializePayload: (effectiveReceivedAt) =>
          JSON.stringify({ ...projection, receivedAt: effectiveReceivedAt }),
        nowIso: receivedAt,
        claimToken,
      });
      if (prep.action === 'metadata_mismatch') {
        return jsonResponse({ ok: false, error: 'delivery_metadata_mismatch' }, 409);
      }
      if (prep.action === 'manual_required') {
        return jsonResponse({ ok: false, error: 'manual_required', deliveryId }, 409);
      }
      if (prep.action === 'duplicate') {
        return jsonResponse({ ok: true, duplicate: true }, 202);
      }

      const secrets = collectSecrets(env);
      const effectiveProjection: QueueEventPayload =
        prep.effectiveReceivedAt === projection.receivedAt
          ? projection
          : { ...projection, receivedAt: prep.effectiveReceivedAt };
      try {
        const envelope = await signQueueEnvelope(env.QUEUE_SECRET, effectiveProjection);
        await env.GOVERNANCE_QUEUE.send(envelope);
      } catch (error) {
        const rawMsg = error instanceof Error ? error.message : String(error);
        const safeMsg = redactLogText(rawMsg, secrets).slice(0, 400);
        const failedRes = await markOutboxEnqueueFailed(env.DB, deliveryId, prep.claimToken, now(), safeMsg);
        if (failedRes.exhausted) {
          log(
            'error',
            `[yantai-worker] delivery_manual_required reason=enqueue_retries_exhausted delivery_id=${deliveryId} repo=${projection.repository} event=${event}:${projection.action} received_at=${prep.effectiveReceivedAt}`
          );
        } else if (!failedRes.updated) {
          log(
            'error',
            `[yantai-worker] delivery_enqueue_failed_fenced_out source=fetch delivery_id=${deliveryId} repo=${projection.repository} event=${event}:${projection.action}`
          );
        } else {
          log(
            'error',
            `[yantai-worker] delivery_enqueue_failed source=fetch delivery_id=${deliveryId} repo=${projection.repository} event=${event}:${projection.action} next_retry_at=${failedRes.nextRetryAt ?? 'none'} error=${safeMsg}`
          );
        }
        return jsonResponse(
          { ok: false, error: 'enqueue_failed', retryable: !failedRes.exhausted, deliveryId },
          503
        );
      }

      let ledgerPending = false;
      try {
        const updated = await markOutboxEnqueued(env.DB, deliveryId, prep.claimToken, now());
        if (!updated) {
          ledgerPending = true;
          log(
            'error',
            `[yantai-worker] delivery_enqueued_fenced_out source=fetch delivery_id=${deliveryId} repo=${projection.repository} event=${event}:${projection.action}`
          );
        }
      } catch (error) {
        ledgerPending = true;
        const rawMsg = error instanceof Error ? error.message : String(error);
        const safeMsg = redactLogText(rawMsg, secrets).slice(0, 400);
        log(
          'error',
          `[yantai-worker] delivery_ledger_sync_failed source=fetch delivery_id=${deliveryId} repo=${projection.repository} event=${event}:${projection.action} error=${safeMsg}`
        );
      }
      return jsonResponse(
        {
          ok: true,
          queued: true,
          deliveryId,
          ...(prep.isRedelivery ? { redelivered: true } : {}),
          ...(ledgerPending ? { ledgerPending: true } : {}),
        },
        202
      );
    },

    async queue(batch: QueueBatchLike, env: WorkerEnv): Promise<void> {
      const secrets = collectSecrets(env);
      const { ctx, resetSubrequestCount, hardLimit } = buildOrchestratorCtx(env);

      for (const message of batch.messages) {
        resetSubrequestCount(null);
        const verified = await verifyQueueEnvelope(env.QUEUE_SECRET, message.body);
        if (!verified) {
          // 篡改或未签名消息直接拒绝丢弃，零写入。
          log('error', '[yantai-worker] 丢弃未通过 QUEUE_SECRET 验签的队列消息');
          message.ack();
          continue;
        }

        const claimToken = crypto.randomUUID();
        const claim = await claimDeliveryForProcessing(env.DB, {
          deliveryId: verified.deliveryId,
          event: verified.event,
          action: verified.action,
          repository: verified.repository,
          receivedAt: verified.receivedAt,
          payloadJson: JSON.stringify(verified),
          nowIso: now(),
          claimToken,
        });
        if (!claim.claimed) {
          if (claim.reason === 'in_flight') {
            message.retry({ delaySeconds: claim.retryDelaySeconds });
          } else {
            message.ack();
          }
          continue;
        }

        try {
          if (verified.event === 'issue_dependencies' || verified.event === 'issues') {
            resetSubrequestCount(hardLimit);
          }
          const outcome = await handleQueueEvent(ctx, verified);
          if (outcome.startsWith('dependency:partial:') || outcome.startsWith('dependency:deferred:')) {
            log(
              'info',
              `[yantai-worker] dependency_reeval_incomplete delivery_id=${verified.deliveryId} repo=${verified.repository} event=${verified.event}:${verified.action} outcome=${redactLogText(outcome, secrets)} fallback=cron:*/15`
            );
          }
          const isOnboardingFinalizing =
            outcome === 'onboarding:finalizing' || outcome.startsWith('onboarding:finalizing:');
          const leaseBusy = isLeaseBusyOutcome(outcome);
          if (isOnboardingFinalizing || leaseBusy) {
            const delay = leaseBusy ? DEFAULT_REPO_LEASE_TTL_SECONDS : undefined;
            const requeued = await requeueDeliveryProcessing(env.DB, {
              deliveryId: verified.deliveryId,
              claimToken: claim.claimToken,
              nowIso: now(),
              outcome,
              delaySeconds: delay,
            });
            if (!requeued) {
              log(
                'error',
                `[yantai-worker] delivery_requeue_fenced_out delivery_id=${verified.deliveryId} repo=${verified.repository} event=${verified.event}:${verified.action} outcome=${outcome}`
              );
              message.ack();
              continue;
            }
            if (leaseBusy) {
              log(
                'info',
                `[yantai-worker] delivery_lease_busy delivery_id=${verified.deliveryId} repo=${verified.repository} event=${verified.event}:${verified.action} outcome=${outcome} delay_seconds=${delay}`
              );
            }
            // 等当前租约自然过期，避免短时间内耗尽消息的重试次数。
            message.retry(delay === undefined ? undefined : { delaySeconds: delay });
            continue;
          }
          await completeDeliveryProcessing(env.DB, {
            deliveryId: verified.deliveryId,
            claimToken: claim.claimToken,
            nowIso: now(),
            outcome,
          });
          message.ack();
        } catch (error) {
          const rawMsg = error instanceof Error ? error.message : String(error);
          const safeMsg = redactLogText(rawMsg, secrets).slice(0, 500);
          log('error', `[yantai-worker] 事件 ${verified.deliveryId} 处理失败：${safeMsg}`);
          await failDeliveryProcessing(env.DB, {
            deliveryId: verified.deliveryId,
            claimToken: claim.claimToken,
            nowIso: now(),
            safeError: safeMsg,
          });
          message.retry();
        }
      }
    },

    async scheduled(controller: ScheduledControllerLike, env: WorkerEnv): Promise<void> {
      const secrets = collectSecrets(env);
      const enabled = await isAutomationEnabled(env.DB, 'cron_enabled');
      if (!enabled) {
        log('info', '[yantai-worker] cron_enabled 未开启，跳过本轮定时巡检');
        return;
      }

      const { ctx, resetSubrequestCount, hardLimit } = buildOrchestratorCtx(env);
      try {
        const driftCron = env.DRIFT_AUDIT_CRON?.trim() || '0 */6 * * *';
        if (controller.cron === driftCron) {
          resetSubrequestCount(null);
          const alerts = await runDriftAuditCron(ctx);
          const cutoffIso = new Date(Date.parse(now()) - 30 * 24 * 60 * 60 * 1000).toISOString();
          const pruned = await pruneExpiredDeliveries(env.DB, cutoffIso);
          log(
            'info',
            `[yantai-worker] 配置漂移巡检完成：${alerts.join(', ') || '无漂移'}；清理过期投递 ${pruned} 条`
          );
        } else {
          // 投递补偿与 PR 补扫共享同一次 */15 * * * * 调用的 46 次硬预算，期间不重置计数。
          resetSubrequestCount(hardLimit);
          const beforeComp = ctx.getSubrequestCount ? ctx.getSubrequestCount() : 0;
          const comp = await runDeliveryCompensationCron(ctx, env, { now, logger: log, secrets });
          const compUsed = ctx.getSubrequestCount ? ctx.getSubrequestCount() - beforeComp : 0;
          log(
            'info',
            `[yantai-worker] 投递补偿完成：扫描 ${comp.scanned}，补发 ${comp.enqueued}，失败 ${comp.enqueueFailed}，账本待同步 ${comp.ledgerSyncFailed}，升级 ${comp.escalated.length}，告警 ${comp.alertsCreated}`
          );
          const results = await runPrSweepCron(ctx, { hasCleanBudget: compUsed === 0 });
          log('info', `[yantai-worker] PR 定时巡检完成：${results.join(', ') || '无开放 PR'}`);
        }
      } catch (error) {
        const rawMsg = error instanceof Error ? error.message : String(error);
        log('error', `[yantai-worker] 定时巡检失败：${redactLogText(rawMsg, secrets)}`);
      }
    },
  };
}

export default createGovernanceWorker();
