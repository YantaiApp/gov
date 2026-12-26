// D1 账本与熔断控制层。通过结构化 D1Like 接口同时兼容 Cloudflare D1 与 Node.js 24 node:sqlite。
export type D1RunMeta = Readonly<{
  changes?: number;
}>;

export type D1RunResult = Readonly<{
  success?: boolean;
  meta?: D1RunMeta;
}>;

export type D1PreparedStatementLike = {
  bind: (...values: unknown[]) => D1PreparedStatementLike;
  run: () => Promise<D1RunResult>;
  first: <T = Record<string, unknown>>() => Promise<T | null>;
  all: <T = Record<string, unknown>>() => Promise<{ results: T[] }>;
};

export type D1Like = {
  prepare: (sql: string) => D1PreparedStatementLike;
  batch: (statements: D1PreparedStatementLike[]) => Promise<D1RunResult[]>;
};

export type DeliveryStatus = 'queued' | 'processing' | 'done' | 'failed';

export type ControlKey = 'auto_merge_enabled' | 'onboarding_enabled' | 'cron_enabled';

export type OnboardingRunStatus = 'in_progress' | 'completed' | 'manual_required';

export type OnboardingStage =
  | 'started'
  | 'settings_applied'
  | 'root_committed'
  | 'baseline_applied'
  | 'issue_ready'
  | 'pr_created'
  | 'pr_merged'
  | 'verified'
  | 'manual_required';

export type OnboardingRunRecord = Readonly<{
  repositoryId: number;
  repositoryName: string;
  status: OnboardingRunStatus;
  stage: OnboardingStage;
  rootCommitSha: string | null;
  milestoneNumber: number | null;
  issueNumber: number | null;
  prNumber: number | null;
  mergedPrSha: string | null;
  startedAt: string;
  updatedAt: string;
  completedAt: string | null;
  errorSummary: string | null;
}>;

export async function recordDelivery(
  db: D1Like,
  input: {
    deliveryId: string;
    event: string;
    action: string;
    repository: string;
    receivedAt: string;
  }
): Promise<boolean> {
  const res = await db
    .prepare(
      `INSERT OR IGNORE INTO deliveries (delivery_id, event, action, repository, received_at, status)
       VALUES (?, ?, ?, ?, ?, 'queued')`
    )
    .bind(input.deliveryId, input.event, input.action, input.repository, input.receivedAt)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

export async function markDeliveryStatus(
  db: D1Like,
  deliveryId: string,
  status: DeliveryStatus,
  processedAt: string,
  errorSummary: string | null = null
): Promise<void> {
  await db
    .prepare(
      `UPDATE deliveries
       SET status = ?, processed_at = ?, error_summary = ?
       WHERE delivery_id = ?`
    )
    .bind(status, processedAt, errorSummary, deliveryId)
    .run();
}

export async function pruneExpiredDeliveries(db: D1Like, cutoffIso: string): Promise<number> {
  // 仅清理已终态的历史投递去重记录，绝不触碰运行中记录、revocations 永久撤销账本与熔断审计表。
  const res = await db
    .prepare(`DELETE FROM deliveries WHERE status IN ('done', 'failed') AND received_at < ?`)
    .bind(cutoffIso)
    .run();
  return res.meta?.changes ?? 0;
}

export async function acquireRepoLease(
  db: D1Like,
  repository: string,
  holder: string,
  nowIso: string,
  ttlSeconds = 300
): Promise<boolean> {
  const nowMs = Date.parse(nowIso);
  if (!Number.isFinite(nowMs)) throw new RangeError('租约时间格式无效');
  const expiresIso = new Date(nowMs + ttlSeconds * 1000).toISOString();

  // 单条 SQL 条件 upsert，原子抢占未持有、已过期或同 holder 续租的租约。
  const res = await db
    .prepare(
      `INSERT INTO repository_leases (repository, holder, acquired_at, expires_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(repository) DO UPDATE SET
         holder = excluded.holder,
         acquired_at = excluded.acquired_at,
         expires_at = excluded.expires_at
       WHERE repository_leases.expires_at <= ? OR repository_leases.holder = excluded.holder`
    )
    .bind(repository, holder, nowIso, expiresIso, nowIso)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

export async function releaseRepoLease(db: D1Like, repository: string, holder: string): Promise<void> {
  await db
    .prepare(`DELETE FROM repository_leases WHERE repository = ? AND holder = ?`)
    .bind(repository, holder)
    .run();
}

export async function recordRevocation(
  db: D1Like,
  input: {
    repositoryId: number;
    prNumber: number;
    revokedAt: string;
    revokedBy: string;
    commentId: number | null;
  }
): Promise<void> {
  const ms = Date.parse(input.revokedAt);
  if (!Number.isFinite(ms)) throw new RangeError('撤销时间格式无效');

  // 单调向前记录撤销时间，绝不回退或删除，确保删除撤销评论也无法恢复旧授权。
  await db
    .prepare(
      `INSERT INTO revocations (repository_id, pr_number, revoked_at, revoked_by, comment_id)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(repository_id, pr_number) DO UPDATE SET
         revoked_at = excluded.revoked_at,
         revoked_by = excluded.revoked_by,
         comment_id = excluded.comment_id
       WHERE excluded.revoked_at > revocations.revoked_at`
    )
    .bind(input.repositoryId, input.prNumber, input.revokedAt, input.revokedBy, input.commentId)
    .run();
}

export async function getLatestRevocationAt(
  db: D1Like,
  repositoryId: number,
  prNumber: number
): Promise<string | null> {
  const row = await db
    .prepare(`SELECT revoked_at FROM revocations WHERE repository_id = ? AND pr_number = ?`)
    .bind(repositoryId, prNumber)
    .first<{ revoked_at?: string }>();
  return typeof row?.revoked_at === 'string' ? row.revoked_at : null;
}

export async function isAutomationEnabled(db: D1Like, controlKey: ControlKey): Promise<boolean> {
  // fail-closed：缺行、值为 0 或数据库异常时一律视为关闭。
  try {
    const row = await db
      .prepare(`SELECT enabled FROM automation_controls WHERE control_key = ?`)
      .bind(controlKey)
      .first<{ enabled?: number }>();
    return row?.enabled === 1;
  } catch {
    return false;
  }
}

export async function setAutomationControl(
  db: D1Like,
  input: {
    controlKey: ControlKey;
    enabled: boolean;
    changedAt: string;
    changedBy: string;
    reason: string;
  }
): Promise<void> {
  const existing = await db
    .prepare(`SELECT enabled FROM automation_controls WHERE control_key = ?`)
    .bind(input.controlKey)
    .first<{ enabled?: number }>();
  const previousEnabled = typeof existing?.enabled === 'number' ? existing.enabled : null;
  const nextEnabled = input.enabled ? 1 : 0;

  // 同一 D1 batch 内原子写入开关状态与审计记录；任一条失败整批回滚。
  await db.batch([
    db
      .prepare(
        `INSERT INTO automation_controls (control_key, enabled, updated_at, updated_by, reason)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(control_key) DO UPDATE SET
           enabled = excluded.enabled,
           updated_at = excluded.updated_at,
           updated_by = excluded.updated_by,
           reason = excluded.reason`
      )
      .bind(input.controlKey, nextEnabled, input.changedAt, input.changedBy, input.reason),
    db
      .prepare(
        `INSERT INTO automation_control_audit (control_key, previous_enabled, next_enabled, changed_at, changed_by, reason)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .bind(input.controlKey, previousEnabled, nextEnabled, input.changedAt, input.changedBy, input.reason),
  ]);
}

export async function getOnboardingRun(
  db: D1Like,
  repositoryId: number
): Promise<OnboardingRunRecord | null> {
  const row = await db
    .prepare(
      `SELECT repository_id, repository_name, status, stage, root_commit_sha,
              milestone_number, issue_number, pr_number, merged_pr_sha,
              started_at, updated_at, completed_at, error_summary
       FROM onboarding_runs
       WHERE repository_id = ?`
    )
    .bind(repositoryId)
    .first<{
      repository_id?: number;
      repository_name?: string;
      status?: string;
      stage?: string;
      root_commit_sha?: string | null;
      milestone_number?: number | null;
      issue_number?: number | null;
      pr_number?: number | null;
      merged_pr_sha?: string | null;
      started_at?: string;
      updated_at?: string;
      completed_at?: string | null;
      error_summary?: string | null;
    }>();
  if (!row || typeof row.repository_id !== 'number') return null;
  return Object.freeze({
    repositoryId: row.repository_id,
    repositoryName: String(row.repository_name ?? ''),
    status: row.status as OnboardingRunStatus,
    stage: row.stage as OnboardingStage,
    rootCommitSha: typeof row.root_commit_sha === 'string' ? row.root_commit_sha : null,
    milestoneNumber: typeof row.milestone_number === 'number' ? row.milestone_number : null,
    issueNumber: typeof row.issue_number === 'number' ? row.issue_number : null,
    prNumber: typeof row.pr_number === 'number' ? row.pr_number : null,
    mergedPrSha: typeof row.merged_pr_sha === 'string' ? row.merged_pr_sha : null,
    startedAt: String(row.started_at ?? ''),
    updatedAt: String(row.updated_at ?? ''),
    completedAt: typeof row.completed_at === 'string' ? row.completed_at : null,
    errorSummary: typeof row.error_summary === 'string' ? row.error_summary : null,
  });
}

export async function upsertOnboardingRun(
  db: D1Like,
  input: {
    repositoryId: number;
    repositoryName: string;
    status: OnboardingRunStatus;
    stage: OnboardingStage;
    rootCommitSha?: string | null;
    milestoneNumber?: number | null;
    issueNumber?: number | null;
    prNumber?: number | null;
    mergedPrSha?: string | null;
    nowIso: string;
    completedAt?: string | null;
    errorSummary?: string | null;
  }
): Promise<void> {
  // 按不可变数字 repository_id 幂等推进，保留首次 started_at，防止同名仓删除重建互相覆盖。
  await db
    .prepare(
      `INSERT INTO onboarding_runs (
         repository_id, repository_name, status, stage, root_commit_sha,
         milestone_number, issue_number, pr_number, merged_pr_sha,
         started_at, updated_at, completed_at, error_summary
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(repository_id) DO UPDATE SET
         repository_name = excluded.repository_name,
         status = excluded.status,
         stage = excluded.stage,
         root_commit_sha = COALESCE(excluded.root_commit_sha, onboarding_runs.root_commit_sha),
         milestone_number = COALESCE(excluded.milestone_number, onboarding_runs.milestone_number),
         issue_number = COALESCE(excluded.issue_number, onboarding_runs.issue_number),
         pr_number = COALESCE(excluded.pr_number, onboarding_runs.pr_number),
         merged_pr_sha = COALESCE(excluded.merged_pr_sha, onboarding_runs.merged_pr_sha),
         updated_at = excluded.updated_at,
         completed_at = CASE
           WHEN excluded.status = 'completed' THEN COALESCE(excluded.completed_at, onboarding_runs.completed_at)
           ELSE NULL
         END,
         error_summary = excluded.error_summary`
    )
    .bind(
      input.repositoryId,
      input.repositoryName,
      input.status,
      input.stage,
      input.rootCommitSha ?? null,
      input.milestoneNumber ?? null,
      input.issueNumber ?? null,
      input.prNumber ?? null,
      input.mergedPrSha ?? null,
      input.nowIso,
      input.nowIso,
      input.completedAt ?? null,
      input.errorSummary ?? null
    )
    .run();
}
