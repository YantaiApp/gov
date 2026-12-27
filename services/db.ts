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

export type DeliveryOutboxState =
  | 'pending'
  | 'enqueued'
  | 'processing'
  | 'done'
  | 'failed'
  | 'manual_required';

export type DeliveryEscalationReason =
  | 'processing_timeout'
  | 'legacy_queued_missing_payload'
  | 'enqueue_retries_exhausted'
  | 'consumer_failed_exhausted'
  | 'invalid_payload';

export type EscalatedDelivery = Readonly<{
  deliveryId: string;
  event: string;
  action: string;
  repository: string;
  receivedAt: string;
  reason: DeliveryEscalationReason;
  detail: string;
}>;

export type UnalertedManualDelivery = EscalatedDelivery &
  Readonly<{
    fenceToken: string | null;
    updatedAt: string;
  }>;

export type RetryableOutboxEntry = Readonly<{
  deliveryId: string;
  event: string;
  action: string;
  repository: string;
  receivedAt: string;
  payloadJson: string;
  attemptCount: number;
}>;

export type ControlKey = 'auto_merge_enabled' | 'onboarding_enabled' | 'cron_enabled';

export const ENQUEUE_CLAIM_TTL_SECONDS = 60;
export const MAX_ENQUEUE_ATTEMPTS = 5;
export const ENQUEUE_BACKOFF_BASE_SECONDS = 60;
export const ENQUEUE_BACKOFF_MAX_SECONDS = 900;
export const ENQUEUED_STALE_SECONDS = 900;
export const PROCESSING_TIMEOUT_SECONDS = 300;
export const FAILED_ESCALATION_SECONDS = 1800;
export const LEGACY_QUEUED_GRACE_SECONDS = 1800;
export const DELIVERY_COMPENSATION_BATCH_LIMIT = 20;
export const DELIVERY_ALERT_MAX_ISSUES_PER_RUN = 2;

function addSecondsIso(iso: string, seconds: number): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) throw new RangeError('时间格式无效');
  return new Date(ms + seconds * 1000).toISOString();
}

function computeEnqueueBackoffSeconds(attemptCount: number): number {
  const exponent = Math.max(0, attemptCount - 1);
  return Math.min(ENQUEUE_BACKOFF_MAX_SECONDS, ENQUEUE_BACKOFF_BASE_SECONDS * 2 ** exponent);
}

function computeRetryDelaySeconds(expiresAtIso: string | null, nowIso: string, fallbackSeconds: number): number {
  const nowMs = Date.parse(nowIso);
  const expMs = expiresAtIso ? Date.parse(expiresAtIso) : Number.NaN;
  const remaining =
    Number.isFinite(nowMs) && Number.isFinite(expMs)
      ? Math.ceil((expMs - nowMs) / 1000)
      : fallbackSeconds;
  return Math.max(5, Math.min(PROCESSING_TIMEOUT_SECONDS, remaining + 5));
}

function isRetryableManualReason(lastError: string): boolean {
  return (
    lastError.startsWith('legacy_queued_missing_payload:') ||
    lastError.startsWith('enqueue_retries_exhausted:')
  );
}

function sanitizeSummary(prefix: string, detail: string): string {
  const cleaned = String(detail ?? '').slice(0, 420);
  return `${prefix}:${cleaned}`.slice(0, 500);
}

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

export type PrepareWebhookEnqueueResult =
  | Readonly<{
      action: 'enqueue';
      claimToken: string;
      effectiveReceivedAt: string;
      isRedelivery: boolean;
      backfilledLegacy: boolean;
    }>
  | Readonly<{ action: 'duplicate' }>
  | Readonly<{ action: 'metadata_mismatch' }>
  | Readonly<{ action: 'manual_required'; reason: string }>;

type DeliveryMetaRow = {
  event: string;
  action: string;
  repository: string;
  received_at: string;
  processed_at: string | null;
  status: DeliveryStatus;
};

type OutboxRow = {
  state: DeliveryOutboxState;
  payload_json: string | null;
  attempt_count: number;
  claim_token: string | null;
  claim_expires_at: string | null;
  next_retry_at: string | null;
  last_error: string | null;
};

export async function prepareWebhookDeliveryForEnqueue(
  db: D1Like,
  input: {
    deliveryId: string;
    event: string;
    action: string;
    repository: string;
    receivedAt: string;
    serializePayload: (effectiveReceivedAt: string) => string;
    nowIso: string;
    claimToken: string;
    claimTtlSeconds?: number;
  }
): Promise<PrepareWebhookEnqueueResult> {
  const claimTtl = input.claimTtlSeconds ?? ENQUEUE_CLAIM_TTL_SECONDS;
  const claimExpiresAt = addSecondsIso(input.nowIso, claimTtl);
  const initialPayloadJson = input.serializePayload(input.receivedAt);

  // 1. 原子尝试首次登记 deliveries + delivery_outbox。
  const firstBatch = await db.batch([
    db
      .prepare(
        `INSERT OR IGNORE INTO deliveries (delivery_id, event, action, repository, received_at, status)
         VALUES (?, ?, ?, ?, ?, 'queued')`
      )
      .bind(input.deliveryId, input.event, input.action, input.repository, input.receivedAt),
    db
      .prepare(
        `INSERT OR IGNORE INTO delivery_outbox
           (delivery_id, state, payload_json, attempt_count, claim_token, claim_expires_at, next_retry_at, updated_at)
         SELECT ?, 'pending', ?, 1, ?, ?, ?, ?
         WHERE EXISTS (
           SELECT 1 FROM deliveries
           WHERE delivery_id = ? AND status = 'queued'
             AND event = ? AND action = ? AND repository = ? AND received_at = ?
         )
         AND NOT EXISTS (
           SELECT 1 FROM delivery_outbox WHERE delivery_id = ?
         )`
      )
      .bind(
        input.deliveryId,
        initialPayloadJson,
        input.claimToken,
        claimExpiresAt,
        input.nowIso,
        input.nowIso,
        input.deliveryId,
        input.event,
        input.action,
        input.repository,
        input.receivedAt,
        input.deliveryId
      ),
  ]);

  if ((firstBatch[1]?.meta?.changes ?? 0) === 1) {
    const isNewDelivery = (firstBatch[0]?.meta?.changes ?? 0) === 1;
    return {
      action: 'enqueue',
      claimToken: input.claimToken,
      effectiveReceivedAt: input.receivedAt,
      isRedelivery: !isNewDelivery,
      backfilledLegacy: !isNewDelivery,
    };
  }

  // 2. 已存在记录时读取元数据与 outbox 状态，执行一致性和状态机判断。
  const existingDelivery = await db
    .prepare(
      `SELECT event, action, repository, received_at, processed_at, status
       FROM deliveries WHERE delivery_id = ?`
    )
    .bind(input.deliveryId)
    .first<DeliveryMetaRow>();

  if (!existingDelivery) {
    return { action: 'duplicate' };
  }

  if (
    existingDelivery.event !== input.event ||
    existingDelivery.action !== input.action ||
    existingDelivery.repository !== input.repository
  ) {
    return { action: 'metadata_mismatch' };
  }

  const existingOutbox = await db
    .prepare(
      `SELECT state, payload_json, attempt_count, claim_token, claim_expires_at, next_retry_at, last_error
       FROM delivery_outbox WHERE delivery_id = ?`
    )
    .bind(input.deliveryId)
    .first<OutboxRow>();

  if (existingDelivery.status === 'done' || existingOutbox?.state === 'done') {
    if (existingDelivery.status === 'done' && existingOutbox && existingOutbox.state !== 'done') {
      await convergeOutboxIfDeliveryDone(db, input.deliveryId, input.nowIso);
    }
    return { action: 'duplicate' };
  }

  const effectiveReceivedAt = existingDelivery.received_at;

  // 旧版仅写了 deliveries(status='queued') 而无 outbox 记录：允许同 ID 验签重投补齐载荷并沿用原 received_at。
  if (!existingOutbox) {
    if (existingDelivery.status !== 'queued') {
      return { action: 'duplicate' };
    }
    const payloadJson =
      effectiveReceivedAt === input.receivedAt ? initialPayloadJson : input.serializePayload(effectiveReceivedAt);
    const backfillRes = await db
      .prepare(
        `INSERT OR IGNORE INTO delivery_outbox
           (delivery_id, state, payload_json, attempt_count, claim_token, claim_expires_at, next_retry_at, updated_at)
         SELECT ?, 'pending', ?, 1, ?, ?, ?, ?
         WHERE EXISTS (
           SELECT 1 FROM deliveries
           WHERE delivery_id = ? AND status = 'queued'
             AND event = ? AND action = ? AND repository = ?
         )
         AND NOT EXISTS (
           SELECT 1 FROM delivery_outbox WHERE delivery_id = ?
         )`
      )
      .bind(
        input.deliveryId,
        payloadJson,
        input.claimToken,
        claimExpiresAt,
        input.nowIso,
        input.nowIso,
        input.deliveryId,
        input.event,
        input.action,
        input.repository,
        input.deliveryId
      )
      .run();
    if ((backfillRes.meta?.changes ?? 0) === 1) {
      return {
        action: 'enqueue',
        claimToken: input.claimToken,
        effectiveReceivedAt,
        isRedelivery: true,
        backfilledLegacy: true,
      };
    }
    return { action: 'duplicate' };
  }

  if (existingOutbox.state === 'manual_required') {
    const lastError = existingOutbox.last_error ?? '';
    if (!isRetryableManualReason(lastError)) {
      return { action: 'manual_required', reason: lastError || 'manual_required' };
    }
    const payloadJson =
      effectiveReceivedAt === input.receivedAt ? initialPayloadJson : input.serializePayload(effectiveReceivedAt);
    const fenceToken = crypto.randomUUID();
    const reopenBatch = await db.batch([
      db
        .prepare(
          `UPDATE delivery_outbox
           SET state = 'pending',
               payload_json = ?,
               attempt_count = 1,
               claim_token = ?,
               claim_expires_at = ?,
               fence_token = ?,
               next_retry_at = ?,
               enqueued_at = NULL,
               alerted_at = NULL,
               last_error = NULL,
               updated_at = ?
           WHERE delivery_id = ?
             AND state = 'manual_required'
             AND (last_error LIKE 'legacy_queued_missing_payload:%' OR last_error LIKE 'enqueue_retries_exhausted:%')
             AND EXISTS (
               SELECT 1 FROM deliveries
               WHERE delivery_id = ? AND status != 'done'
                 AND event = ? AND action = ? AND repository = ?
             )`
        )
        .bind(
          payloadJson,
          input.claimToken,
          claimExpiresAt,
          fenceToken,
          input.nowIso,
          input.nowIso,
          input.deliveryId,
          input.deliveryId,
          input.event,
          input.action,
          input.repository
        ),
      db
        .prepare(
          `UPDATE deliveries
           SET status = 'queued', processed_at = NULL, error_summary = NULL
           WHERE delivery_id = ?
             AND status != 'done'
             AND EXISTS (
               SELECT 1 FROM delivery_outbox
               WHERE delivery_id = ? AND fence_token = ?
             )`
        )
        .bind(input.deliveryId, input.deliveryId, fenceToken),
    ]);
    if ((reopenBatch[0]?.meta?.changes ?? 0) === 1) {
      return {
        action: 'enqueue',
        claimToken: input.claimToken,
        effectiveReceivedAt,
        isRedelivery: true,
        backfilledLegacy: lastError.startsWith('legacy_queued_missing_payload:'),
      };
    }
    return { action: 'duplicate' };
  }

  if (existingOutbox.state === 'pending') {
    if (existingOutbox.attempt_count >= MAX_ENQUEUE_ATTEMPTS) {
      return { action: 'duplicate' };
    }
    const payloadJson =
      effectiveReceivedAt === input.receivedAt ? initialPayloadJson : input.serializePayload(effectiveReceivedAt);
    const claimRes = await db
      .prepare(
        `UPDATE delivery_outbox
         SET payload_json = COALESCE(payload_json, ?),
             attempt_count = attempt_count + 1,
             claim_token = ?,
             claim_expires_at = ?,
             updated_at = ?
         WHERE delivery_id = ?
           AND state = 'pending'
           AND attempt_count < ?
           AND (claim_token IS NULL OR claim_expires_at <= ?)`
      )
      .bind(
        payloadJson,
        input.claimToken,
        claimExpiresAt,
        input.nowIso,
        input.deliveryId,
        MAX_ENQUEUE_ATTEMPTS,
        input.nowIso
      )
      .run();
    if ((claimRes.meta?.changes ?? 0) === 1) {
      return {
        action: 'enqueue',
        claimToken: input.claimToken,
        effectiveReceivedAt,
        isRedelivery: true,
        backfilledLegacy: false,
      };
    }
    return { action: 'duplicate' };
  }

  if (existingOutbox.state === 'enqueued') {
    if (existingOutbox.next_retry_at && existingOutbox.next_retry_at > input.nowIso) {
      return { action: 'duplicate' };
    }
    if (existingOutbox.attempt_count >= MAX_ENQUEUE_ATTEMPTS) {
      return { action: 'duplicate' };
    }
    const payloadJson =
      effectiveReceivedAt === input.receivedAt ? initialPayloadJson : input.serializePayload(effectiveReceivedAt);
    const claimRes = await db
      .prepare(
        `UPDATE delivery_outbox
         SET payload_json = COALESCE(payload_json, ?),
             attempt_count = attempt_count + 1,
             claim_token = ?,
             claim_expires_at = ?,
             updated_at = ?
         WHERE delivery_id = ?
           AND state = 'enqueued'
           AND attempt_count < ?
           AND (next_retry_at IS NULL OR next_retry_at <= ?)
           AND (claim_token IS NULL OR claim_expires_at <= ?)`
      )
      .bind(
        payloadJson,
        input.claimToken,
        claimExpiresAt,
        input.nowIso,
        input.deliveryId,
        MAX_ENQUEUE_ATTEMPTS,
        input.nowIso,
        input.nowIso
      )
      .run();
    if ((claimRes.meta?.changes ?? 0) === 1) {
      return {
        action: 'enqueue',
        claimToken: input.claimToken,
        effectiveReceivedAt,
        isRedelivery: true,
        backfilledLegacy: false,
      };
    }
    return { action: 'duplicate' };
  }

  // processing / failed 由队列或定时升级处理，入口不重复入队。
  return { action: 'duplicate' };
}

export async function markOutboxEnqueued(
  db: D1Like,
  deliveryId: string,
  claimToken: string,
  nowIso: string,
  staleSeconds = ENQUEUED_STALE_SECONDS
): Promise<boolean> {
  const nextRetryAt = addSecondsIso(nowIso, staleSeconds);
  const fenceToken = crypto.randomUUID();
  const res = await db.batch([
    db
      .prepare(
        `UPDATE delivery_outbox
         SET state = 'enqueued',
             enqueued_at = ?,
             claim_token = NULL,
             claim_expires_at = NULL,
             fence_token = ?,
             next_retry_at = ?,
             last_error = NULL,
             updated_at = ?
         WHERE delivery_id = ?
           AND claim_token = ?
           AND state IN ('pending', 'enqueued')`
      )
      .bind(nowIso, fenceToken, nextRetryAt, nowIso, deliveryId, claimToken),
    db
      .prepare(
        `UPDATE deliveries
         SET error_summary = NULL
         WHERE delivery_id = ?
           AND status = 'queued'
           AND EXISTS (
             SELECT 1 FROM delivery_outbox
             WHERE delivery_id = ? AND fence_token = ?
           )`
      )
      .bind(deliveryId, deliveryId, fenceToken),
  ]);
  return (res[0]?.meta?.changes ?? 0) === 1;
}

export async function markOutboxEnqueueFailed(
  db: D1Like,
  deliveryId: string,
  claimToken: string,
  nowIso: string,
  safeError: string
): Promise<{ updated: boolean; exhausted: boolean; nextRetryAt?: string }> {
  const row = await db
    .prepare(
      `SELECT attempt_count FROM delivery_outbox
       WHERE delivery_id = ? AND claim_token = ? AND state IN ('pending', 'enqueued')`
    )
    .bind(deliveryId, claimToken)
    .first<{ attempt_count: number }>();

  if (!row) {
    return { updated: false, exhausted: false };
  }

  const fenceToken = crypto.randomUUID();
  if (row.attempt_count >= MAX_ENQUEUE_ATTEMPTS) {
    const outboxError = sanitizeSummary('enqueue_retries_exhausted', safeError);
    const deliveryError = sanitizeSummary('manual_required', outboxError);
    const res = await db.batch([
      db
        .prepare(
          `UPDATE delivery_outbox
           SET state = 'manual_required',
               payload_json = NULL,
               claim_token = NULL,
               claim_expires_at = NULL,
               fence_token = ?,
               next_retry_at = NULL,
               alerted_at = NULL,
               last_error = ?,
               updated_at = ?
           WHERE delivery_id = ? AND claim_token = ? AND state IN ('pending', 'enqueued')`
        )
        .bind(fenceToken, outboxError, nowIso, deliveryId, claimToken),
      db
        .prepare(
          `UPDATE deliveries
           SET status = 'failed', processed_at = ?, error_summary = ?
           WHERE delivery_id = ? AND status != 'done'
             AND EXISTS (
               SELECT 1 FROM delivery_outbox
               WHERE delivery_id = ? AND fence_token = ?
             )`
        )
        .bind(nowIso, deliveryError, deliveryId, deliveryId, fenceToken),
    ]);
    const updated = (res[0]?.meta?.changes ?? 0) === 1;
    return { updated, exhausted: updated };
  }

  const nextRetryAt = addSecondsIso(nowIso, computeEnqueueBackoffSeconds(row.attempt_count));
  const outboxError = sanitizeSummary('enqueue_failed', safeError);
  const res = await db.batch([
    db
      .prepare(
        `UPDATE delivery_outbox
         SET state = 'pending',
             claim_token = NULL,
             claim_expires_at = NULL,
             fence_token = ?,
             next_retry_at = ?,
             last_error = ?,
             updated_at = ?
         WHERE delivery_id = ? AND claim_token = ? AND state IN ('pending', 'enqueued')`
      )
      .bind(fenceToken, nextRetryAt, outboxError, nowIso, deliveryId, claimToken),
    db
      .prepare(
        `UPDATE deliveries
         SET error_summary = ?
         WHERE delivery_id = ? AND status = 'queued'
           AND EXISTS (
             SELECT 1 FROM delivery_outbox
             WHERE delivery_id = ? AND fence_token = ?
           )`
      )
      .bind(outboxError, deliveryId, deliveryId, fenceToken),
  ]);
  const updated = (res[0]?.meta?.changes ?? 0) === 1;
  return updated ? { updated: true, exhausted: false, nextRetryAt } : { updated: false, exhausted: false };
}

export type ClaimDeliveryResult =
  | Readonly<{ claimed: true; claimToken: string }>
  | Readonly<{ claimed: false; reason: 'already_done' | 'manual_required' }>
  | Readonly<{ claimed: false; reason: 'in_flight'; retryDelaySeconds: number }>;

async function resolveClaimConflict(
  db: D1Like,
  deliveryId: string,
  nowIso: string,
  timeoutSeconds: number
): Promise<Exclude<ClaimDeliveryResult, { claimed: true }>> {
  const delivery = await db
    .prepare(`SELECT status, processed_at, received_at FROM deliveries WHERE delivery_id = ?`)
    .bind(deliveryId)
    .first<{ status: DeliveryStatus; processed_at: string | null; received_at: string }>();
  const outbox = await db
    .prepare(`SELECT state, claim_expires_at FROM delivery_outbox WHERE delivery_id = ?`)
    .bind(deliveryId)
    .first<{ state: DeliveryOutboxState; claim_expires_at: string | null }>();

  if (delivery?.status === 'done' || outbox?.state === 'done') {
    if (delivery?.status === 'done' && outbox && outbox.state !== 'done') {
      await convergeOutboxIfDeliveryDone(db, deliveryId, nowIso);
    }
    return { claimed: false, reason: 'already_done' };
  }
  if (outbox?.state === 'manual_required') {
    return { claimed: false, reason: 'manual_required' };
  }
  const fallbackExp =
    delivery?.status === 'processing'
      ? addSecondsIso(delivery.processed_at ?? delivery.received_at, timeoutSeconds)
      : null;
  return {
    claimed: false,
    reason: 'in_flight',
    retryDelaySeconds: computeRetryDelaySeconds(outbox?.claim_expires_at ?? fallbackExp, nowIso, timeoutSeconds),
  };
}

export async function claimDeliveryForProcessing(
  db: D1Like,
  input: {
    deliveryId: string;
    event: string;
    action: string;
    repository: string;
    receivedAt: string;
    payloadJson: string;
    nowIso: string;
    claimToken: string;
    timeoutSeconds?: number;
  }
): Promise<ClaimDeliveryResult> {
  const timeoutSeconds = input.timeoutSeconds ?? PROCESSING_TIMEOUT_SECONDS;
  const claimExpiresAt = addSecondsIso(input.nowIso, timeoutSeconds);

  const delivery = await db
    .prepare(`SELECT status, processed_at, received_at FROM deliveries WHERE delivery_id = ?`)
    .bind(input.deliveryId)
    .first<{ status: DeliveryStatus; processed_at: string | null; received_at: string }>();
  const outbox = await db
    .prepare(`SELECT state, claim_expires_at FROM delivery_outbox WHERE delivery_id = ?`)
    .bind(input.deliveryId)
    .first<{ state: DeliveryOutboxState; claim_expires_at: string | null }>();

  if (delivery?.status === 'done' || outbox?.state === 'done') {
    if (delivery?.status === 'done' && outbox && outbox.state !== 'done') {
      await convergeOutboxIfDeliveryDone(db, input.deliveryId, input.nowIso);
    }
    return { claimed: false, reason: 'already_done' };
  }
  if (outbox?.state === 'manual_required') {
    return { claimed: false, reason: 'manual_required' };
  }

  if (outbox) {
    const res = await db.batch([
      db
        .prepare(
          `UPDATE delivery_outbox
           SET state = 'processing',
               claim_token = ?,
               claim_expires_at = ?,
               payload_json = COALESCE(payload_json, ?),
               updated_at = ?
           WHERE delivery_id = ?
             AND (
               state IN ('pending', 'enqueued', 'failed')
               OR (state = 'processing' AND (claim_expires_at IS NULL OR claim_expires_at <= ?))
             )`
        )
        .bind(input.claimToken, claimExpiresAt, input.payloadJson, input.nowIso, input.deliveryId, input.nowIso),
      db
        .prepare(
          `UPDATE deliveries
           SET status = 'processing', processed_at = ?, error_summary = NULL
           WHERE delivery_id = ?
             AND status != 'done'
             AND EXISTS (
               SELECT 1 FROM delivery_outbox
               WHERE delivery_id = ? AND state = 'processing' AND claim_token = ?
             )`
        )
        .bind(input.nowIso, input.deliveryId, input.deliveryId, input.claimToken),
    ]);
    if ((res[0]?.meta?.changes ?? 0) === 1) {
      return { claimed: true, claimToken: input.claimToken };
    }
    return resolveClaimConflict(db, input.deliveryId, input.nowIso, timeoutSeconds);
  }

  // 无 outbox 记录（兼容旧版在途消息或直接调用 worker.queue 的测试场景）。
  if (delivery?.status === 'processing') {
    const startedAt = delivery.processed_at ?? delivery.received_at;
    const staleCutoff = addSecondsIso(input.nowIso, -timeoutSeconds);
    if (startedAt > staleCutoff) {
      return {
        claimed: false,
        reason: 'in_flight',
        retryDelaySeconds: computeRetryDelaySeconds(addSecondsIso(startedAt, timeoutSeconds), input.nowIso, timeoutSeconds),
      };
    }
  }

  const res = await db.batch([
    db
      .prepare(
        `INSERT OR IGNORE INTO deliveries (delivery_id, event, action, repository, received_at, status)
         VALUES (?, ?, ?, ?, ?, 'queued')`
      )
      .bind(input.deliveryId, input.event, input.action, input.repository, input.receivedAt),
    db
      .prepare(
        `INSERT OR IGNORE INTO delivery_outbox
           (delivery_id, state, payload_json, attempt_count, claim_token, claim_expires_at, updated_at)
         SELECT ?, 'processing', ?, 1, ?, ?, ?
         WHERE NOT EXISTS (
           SELECT 1 FROM deliveries WHERE delivery_id = ? AND status = 'done'
         )`
      )
      .bind(input.deliveryId, input.payloadJson, input.claimToken, claimExpiresAt, input.nowIso, input.deliveryId),
    db
      .prepare(
        `UPDATE deliveries
         SET status = 'processing', processed_at = ?, error_summary = NULL
         WHERE delivery_id = ?
           AND status != 'done'
           AND EXISTS (
             SELECT 1 FROM delivery_outbox
             WHERE delivery_id = ? AND state = 'processing' AND claim_token = ?
           )`
      )
      .bind(input.nowIso, input.deliveryId, input.deliveryId, input.claimToken),
  ]);

  if ((res[1]?.meta?.changes ?? 0) === 1) {
    return { claimed: true, claimToken: input.claimToken };
  }
  return resolveClaimConflict(db, input.deliveryId, input.nowIso, timeoutSeconds);
}

export async function completeDeliveryProcessing(
  db: D1Like,
  input: {
    deliveryId: string;
    claimToken: string;
    nowIso: string;
    outcome: string;
  }
): Promise<boolean> {
  const fenceToken = crypto.randomUUID();
  const res = await db.batch([
    db
      .prepare(
        `UPDATE delivery_outbox
         SET state = 'done',
             payload_json = NULL,
             claim_token = NULL,
             claim_expires_at = NULL,
             fence_token = ?,
             next_retry_at = NULL,
             last_error = NULL,
             updated_at = ?
         WHERE delivery_id = ? AND claim_token = ? AND state = 'processing'`
      )
      .bind(fenceToken, input.nowIso, input.deliveryId, input.claimToken),
    db
      .prepare(
        `UPDATE deliveries
         SET status = 'done', processed_at = ?, error_summary = ?
         WHERE delivery_id = ? AND status != 'done'
           AND EXISTS (
             SELECT 1 FROM delivery_outbox
             WHERE delivery_id = ? AND fence_token = ?
           )`
      )
      .bind(input.nowIso, input.outcome, input.deliveryId, input.deliveryId, fenceToken),
  ]);
  return (res[0]?.meta?.changes ?? 0) === 1;
}

export async function requeueDeliveryProcessing(
  db: D1Like,
  input: {
    deliveryId: string;
    claimToken: string;
    nowIso: string;
    outcome: string;
    delaySeconds?: number;
  }
): Promise<boolean> {
  const nextRetryAt = addSecondsIso(input.nowIso, (input.delaySeconds ?? 0) + ENQUEUED_STALE_SECONDS);
  const fenceToken = crypto.randomUUID();
  const res = await db.batch([
    db
      .prepare(
        `UPDATE delivery_outbox
         SET state = 'enqueued',
             claim_token = NULL,
             claim_expires_at = NULL,
             fence_token = ?,
             next_retry_at = ?,
             last_error = ?,
             updated_at = ?
         WHERE delivery_id = ? AND claim_token = ? AND state = 'processing'`
      )
      .bind(fenceToken, nextRetryAt, input.outcome, input.nowIso, input.deliveryId, input.claimToken),
    db
      .prepare(
        `UPDATE deliveries
         SET status = 'queued', processed_at = ?, error_summary = ?
         WHERE delivery_id = ? AND status != 'done'
           AND EXISTS (
             SELECT 1 FROM delivery_outbox
             WHERE delivery_id = ? AND fence_token = ?
           )`
      )
      .bind(input.nowIso, input.outcome, input.deliveryId, input.deliveryId, fenceToken),
  ]);
  return (res[0]?.meta?.changes ?? 0) === 1;
}

export async function failDeliveryProcessing(
  db: D1Like,
  input: {
    deliveryId: string;
    claimToken: string;
    nowIso: string;
    safeError: string;
  }
): Promise<boolean> {
  const errorText = String(input.safeError ?? '').slice(0, 500);
  const fenceToken = crypto.randomUUID();
  const res = await db.batch([
    db
      .prepare(
        `UPDATE delivery_outbox
         SET state = 'failed',
             claim_token = NULL,
             claim_expires_at = NULL,
             fence_token = ?,
             last_error = ?,
             updated_at = ?
         WHERE delivery_id = ? AND claim_token = ? AND state = 'processing'`
      )
      .bind(fenceToken, errorText, input.nowIso, input.deliveryId, input.claimToken),
    db
      .prepare(
        `UPDATE deliveries
         SET status = 'failed', processed_at = ?, error_summary = ?
         WHERE delivery_id = ? AND status != 'done'
           AND EXISTS (
             SELECT 1 FROM delivery_outbox
             WHERE delivery_id = ? AND fence_token = ?
           )`
      )
      .bind(input.nowIso, errorText, input.deliveryId, input.deliveryId, fenceToken),
  ]);
  return (res[0]?.meta?.changes ?? 0) === 1;
}

export async function listRetryableOutboxDeliveries(
  db: D1Like,
  nowIso: string,
  limit = DELIVERY_COMPENSATION_BATCH_LIMIT
): Promise<readonly RetryableOutboxEntry[]> {
  const { results } = await db
    .prepare(
      `SELECT o.delivery_id, d.event, d.action, d.repository, d.received_at, o.payload_json, o.attempt_count
       FROM delivery_outbox o
       INNER JOIN deliveries d ON d.delivery_id = o.delivery_id
       WHERE o.state IN ('pending', 'enqueued')
         AND d.status != 'done'
         AND o.payload_json IS NOT NULL
         AND o.attempt_count < ?
         AND (o.claim_token IS NULL OR o.claim_expires_at <= ?)
         AND (o.next_retry_at IS NULL OR o.next_retry_at <= ?)
       ORDER BY o.updated_at ASC
       LIMIT ?`
    )
    .bind(MAX_ENQUEUE_ATTEMPTS, nowIso, nowIso, limit)
    .all<{
      delivery_id: string;
      event: string;
      action: string;
      repository: string;
      received_at: string;
      payload_json: string;
      attempt_count: number;
    }>();

  return results.map((r) => ({
    deliveryId: r.delivery_id,
    event: r.event,
    action: r.action,
    repository: r.repository,
    receivedAt: r.received_at,
    payloadJson: r.payload_json,
    attemptCount: r.attempt_count,
  }));
}

export async function claimOutboxForCompensation(
  db: D1Like,
  deliveryId: string,
  nowIso: string,
  claimToken: string,
  claimTtlSeconds = ENQUEUE_CLAIM_TTL_SECONDS
): Promise<boolean> {
  const claimExpiresAt = addSecondsIso(nowIso, claimTtlSeconds);
  const res = await db
    .prepare(
      `UPDATE delivery_outbox
       SET attempt_count = attempt_count + 1,
           claim_token = ?,
           claim_expires_at = ?,
           updated_at = ?
       WHERE delivery_id = ?
         AND state IN ('pending', 'enqueued')
         AND payload_json IS NOT NULL
         AND attempt_count < ?
         AND (claim_token IS NULL OR claim_expires_at <= ?)
         AND (next_retry_at IS NULL OR next_retry_at <= ?)
         AND EXISTS (
           SELECT 1 FROM deliveries WHERE delivery_id = ? AND status != 'done'
         )`
    )
    .bind(
      claimToken,
      claimExpiresAt,
      nowIso,
      deliveryId,
      MAX_ENQUEUE_ATTEMPTS,
      nowIso,
      nowIso,
      deliveryId
    )
    .run();
  return (res.meta?.changes ?? 0) === 1;
}

export async function markOutboxInvalidPayload(
  db: D1Like,
  deliveryId: string,
  claimToken: string,
  nowIso: string,
  detail: string
): Promise<boolean> {
  const outboxError = sanitizeSummary('invalid_payload', detail);
  const deliveryError = sanitizeSummary('manual_required', outboxError);
  const fenceToken = crypto.randomUUID();
  const res = await db.batch([
    db
      .prepare(
        `UPDATE delivery_outbox
         SET state = 'manual_required',
             payload_json = NULL,
             claim_token = NULL,
             claim_expires_at = NULL,
             fence_token = ?,
             next_retry_at = NULL,
             alerted_at = NULL,
             last_error = ?,
             updated_at = ?
         WHERE delivery_id = ? AND claim_token = ? AND state IN ('pending', 'enqueued')`
      )
      .bind(fenceToken, outboxError, nowIso, deliveryId, claimToken),
    db
      .prepare(
        `UPDATE deliveries
         SET status = 'failed', processed_at = ?, error_summary = ?
         WHERE delivery_id = ? AND status != 'done'
           AND EXISTS (
             SELECT 1 FROM delivery_outbox
             WHERE delivery_id = ? AND fence_token = ?
           )`
      )
      .bind(nowIso, deliveryError, deliveryId, deliveryId, fenceToken),
  ]);
  return (res[0]?.meta?.changes ?? 0) === 1;
}

type EscalationCandidateRow = {
  delivery_id: string;
  event: string;
  action: string;
  repository: string;
  received_at: string;
};

export const LEASE_BUSY_OUTCOMES: readonly string[] = Object.freeze([
  'onboarding:lease-busy',
  'sync:lease-busy',
  'pr:lease-busy',
  'comment:approve:lease-busy',
  'comment:approve-close:lease-busy',
  'comment:revoke:lease-busy',
  'check-run:lease-busy',
]);

export function isLeaseBusyOutcome(outcome: string): boolean {
  return LEASE_BUSY_OUTCOMES.some((base) => outcome === base || outcome.startsWith(`${base}:`));
}

export async function escalateStuckAndUnrecoverableDeliveries(
  db: D1Like,
  nowIso: string,
  limit = DELIVERY_COMPENSATION_BATCH_LIMIT
): Promise<readonly EscalatedDelivery[]> {
  const escalated: EscalatedDelivery[] = [];
  const remaining = () => Math.max(0, limit - escalated.length);

  // 1. Outbox 中 processing 超时（claim_expires_at <= nowIso）。
  if (remaining() > 0) {
    const { results } = await db
      .prepare(
        `SELECT o.delivery_id, d.event, d.action, d.repository, d.received_at
         FROM delivery_outbox o
         INNER JOIN deliveries d ON d.delivery_id = o.delivery_id
         WHERE o.state = 'processing' AND o.claim_expires_at <= ? AND d.status != 'done'
         ORDER BY o.updated_at ASC
         LIMIT ?`
      )
      .bind(nowIso, remaining())
      .all<EscalationCandidateRow>();

    for (const row of results) {
      const outboxError = 'processing_timeout:worker_processing_expired';
      const deliveryError = `manual_required:${outboxError}`;
      const fenceToken = crypto.randomUUID();
      const res = await db.batch([
        db
          .prepare(
            `UPDATE delivery_outbox
             SET state = 'manual_required',
                 payload_json = NULL,
                 claim_token = NULL,
                 claim_expires_at = NULL,
                 fence_token = ?,
                 next_retry_at = NULL,
                 alerted_at = NULL,
                 last_error = ?,
                 updated_at = ?
             WHERE delivery_id = ? AND state = 'processing' AND claim_expires_at <= ?`
          )
          .bind(fenceToken, outboxError, nowIso, row.delivery_id, nowIso),
        db
          .prepare(
            `UPDATE deliveries
             SET status = 'failed', processed_at = ?, error_summary = ?
             WHERE delivery_id = ? AND status != 'done'
               AND EXISTS (
                 SELECT 1 FROM delivery_outbox
                 WHERE delivery_id = ? AND fence_token = ?
               )`
          )
          .bind(nowIso, deliveryError, row.delivery_id, row.delivery_id, fenceToken),
      ]);
      if ((res[0]?.meta?.changes ?? 0) === 1) {
        escalated.push({
          deliveryId: row.delivery_id,
          event: row.event,
          action: row.action,
          repository: row.repository,
          receivedAt: row.received_at,
          reason: 'processing_timeout',
          detail: 'worker_processing_expired',
        });
      }
    }
  }

  // 2. 旧版 deliveries 中无 outbox 记录且 processing 超时。
  if (remaining() > 0) {
    const processingCutoff = addSecondsIso(nowIso, -PROCESSING_TIMEOUT_SECONDS);
    const { results } = await db
      .prepare(
        `SELECT d.delivery_id, d.event, d.action, d.repository, d.received_at
         FROM deliveries d
         WHERE d.event != 'review_submit'
           AND d.status = 'processing'
           AND COALESCE(d.processed_at, d.received_at) <= ?
           AND NOT EXISTS (SELECT 1 FROM delivery_outbox o WHERE o.delivery_id = d.delivery_id)
         ORDER BY d.received_at ASC
         LIMIT ?`
      )
      .bind(processingCutoff, remaining())
      .all<EscalationCandidateRow>();

    for (const row of results) {
      const outboxError = 'processing_timeout:legacy_processing_expired';
      const deliveryError = `manual_required:${outboxError}`;
      const fenceToken = crypto.randomUUID();
      const res = await db.batch([
        db
          .prepare(
            `INSERT OR IGNORE INTO delivery_outbox
               (delivery_id, state, payload_json, attempt_count, claim_token, claim_expires_at, fence_token, next_retry_at, updated_at, last_error)
             SELECT ?, 'manual_required', NULL, 0, NULL, NULL, ?, NULL, ?, ?
             WHERE EXISTS (
               SELECT 1 FROM deliveries
               WHERE delivery_id = ? AND status = 'processing' AND COALESCE(processed_at, received_at) <= ?
             )
             AND NOT EXISTS (SELECT 1 FROM delivery_outbox WHERE delivery_id = ?)`
          )
          .bind(row.delivery_id, fenceToken, nowIso, outboxError, row.delivery_id, processingCutoff, row.delivery_id),
        db
          .prepare(
            `UPDATE deliveries
             SET status = 'failed', processed_at = ?, error_summary = ?
             WHERE delivery_id = ? AND status = 'processing'
               AND EXISTS (
                 SELECT 1 FROM delivery_outbox
                 WHERE delivery_id = ? AND fence_token = ?
               )`
          )
          .bind(nowIso, deliveryError, row.delivery_id, row.delivery_id, fenceToken),
      ]);
      if ((res[0]?.meta?.changes ?? 0) === 1) {
        escalated.push({
          deliveryId: row.delivery_id,
          event: row.event,
          action: row.action,
          repository: row.repository,
          receivedAt: row.received_at,
          reason: 'processing_timeout',
          detail: 'legacy_processing_expired',
        });
      }
    }
  }

  // 3. 旧版 deliveries 中无 outbox 记录且 queued 超过宽限期。
  if (remaining() > 0) {
    const legacyQueuedCutoff = addSecondsIso(nowIso, -LEGACY_QUEUED_GRACE_SECONDS);
    const { results } = await db
      .prepare(
        `SELECT d.delivery_id, d.event, d.action, d.repository, d.received_at
         FROM deliveries d
         WHERE d.event != 'review_submit'
           AND d.status = 'queued'
           AND COALESCE(d.processed_at, d.received_at) <= ?
           AND NOT EXISTS (SELECT 1 FROM delivery_outbox o WHERE o.delivery_id = d.delivery_id)
         ORDER BY d.received_at ASC
         LIMIT ?`
      )
      .bind(legacyQueuedCutoff, remaining())
      .all<EscalationCandidateRow>();

    for (const row of results) {
      const outboxError = 'legacy_queued_missing_payload:awaiting_same_id_redelivery';
      const deliveryError = `manual_required:${outboxError}`;
      const fenceToken = crypto.randomUUID();
      const res = await db.batch([
        db
          .prepare(
            `INSERT OR IGNORE INTO delivery_outbox
               (delivery_id, state, payload_json, attempt_count, claim_token, claim_expires_at, fence_token, next_retry_at, updated_at, last_error)
             SELECT ?, 'manual_required', NULL, 0, NULL, NULL, ?, NULL, ?, ?
             WHERE EXISTS (
               SELECT 1 FROM deliveries
               WHERE delivery_id = ? AND status = 'queued' AND COALESCE(processed_at, received_at) <= ?
             )
             AND NOT EXISTS (SELECT 1 FROM delivery_outbox WHERE delivery_id = ?)`
          )
          .bind(row.delivery_id, fenceToken, nowIso, outboxError, row.delivery_id, legacyQueuedCutoff, row.delivery_id),
        db
          .prepare(
            `UPDATE deliveries
             SET status = 'failed', processed_at = ?, error_summary = ?
             WHERE delivery_id = ? AND status = 'queued'
               AND EXISTS (
                 SELECT 1 FROM delivery_outbox
                 WHERE delivery_id = ? AND fence_token = ?
               )`
          )
          .bind(nowIso, deliveryError, row.delivery_id, row.delivery_id, fenceToken),
      ]);
      if ((res[0]?.meta?.changes ?? 0) === 1) {
        escalated.push({
          deliveryId: row.delivery_id,
          event: row.event,
          action: row.action,
          repository: row.repository,
          receivedAt: row.received_at,
          reason: 'legacy_queued_missing_payload',
          detail: 'awaiting_same_id_redelivery',
        });
      }
    }
  }

  // 4. Outbox 中 failed 超过 30 分钟未恢复。
  if (remaining() > 0) {
    const failedCutoff = addSecondsIso(nowIso, -FAILED_ESCALATION_SECONDS);
    const { results } = await db
      .prepare(
        `SELECT o.delivery_id, d.event, d.action, d.repository, d.received_at
         FROM delivery_outbox o
         INNER JOIN deliveries d ON d.delivery_id = o.delivery_id
         WHERE o.state = 'failed' AND o.updated_at <= ? AND d.status != 'done'
         ORDER BY o.updated_at ASC
         LIMIT ?`
      )
      .bind(failedCutoff, remaining())
      .all<EscalationCandidateRow>();

    for (const row of results) {
      const outboxError = 'consumer_failed_exhausted:retry_window_expired';
      const deliveryError = `manual_required:${outboxError}`;
      const fenceToken = crypto.randomUUID();
      const res = await db.batch([
        db
          .prepare(
            `UPDATE delivery_outbox
             SET state = 'manual_required',
                 payload_json = NULL,
                 claim_token = NULL,
                 claim_expires_at = NULL,
                 fence_token = ?,
                 next_retry_at = NULL,
                 alerted_at = NULL,
                 last_error = ?,
                 updated_at = ?
             WHERE delivery_id = ? AND state = 'failed' AND updated_at <= ?`
          )
          .bind(fenceToken, outboxError, nowIso, row.delivery_id, failedCutoff),
        db
          .prepare(
            `UPDATE deliveries
             SET status = 'failed', processed_at = ?, error_summary = ?
             WHERE delivery_id = ? AND status != 'done'
               AND EXISTS (
                 SELECT 1 FROM delivery_outbox
                 WHERE delivery_id = ? AND fence_token = ?
               )`
          )
          .bind(nowIso, deliveryError, row.delivery_id, row.delivery_id, fenceToken),
      ]);
      if ((res[0]?.meta?.changes ?? 0) === 1) {
        escalated.push({
          deliveryId: row.delivery_id,
          event: row.event,
          action: row.action,
          repository: row.repository,
          receivedAt: row.received_at,
          reason: 'consumer_failed_exhausted',
          detail: 'retry_window_expired',
        });
      }
    }
  }

  // 5. Outbox 中不可自动补偿的 pending/enqueued：无载荷、pending 已达上限且已释放 claim（或失步超过完整消费宽限期），
  //    或 enqueued 已达上限且滞留窗口已过期。
  //    严禁误伤刚成功入队的第 5 次投递、第 5 次 send 成功但账本回写失步的在途投递，以及合法延迟中的 M0 重试。
  if (remaining() > 0) {
    const pendingStaleCutoff = addSecondsIso(nowIso, -ENQUEUED_STALE_SECONDS);
    const { results } = await db
      .prepare(
        `SELECT o.delivery_id, d.event, d.action, d.repository, d.received_at, o.last_error
         FROM delivery_outbox o
         INNER JOIN deliveries d ON d.delivery_id = o.delivery_id
         WHERE d.status != 'done'
           AND (
             (o.state IN ('pending', 'enqueued') AND o.payload_json IS NULL)
             OR (
               o.state = 'pending' AND o.attempt_count >= ?
               AND (o.claim_token IS NULL OR (o.claim_expires_at <= ? AND o.updated_at <= ?))
             )
             OR (
               o.state = 'enqueued' AND o.attempt_count >= ?
               AND (o.next_retry_at IS NULL OR o.next_retry_at <= ?)
             )
           )
           AND (o.claim_token IS NULL OR o.claim_expires_at <= ?)
         ORDER BY o.updated_at ASC
         LIMIT ?`
      )
      .bind(
        MAX_ENQUEUE_ATTEMPTS,
        nowIso,
        pendingStaleCutoff,
        MAX_ENQUEUE_ATTEMPTS,
        nowIso,
        nowIso,
        remaining()
      )
      .all<EscalationCandidateRow & { last_error: string | null }>();

    for (const row of results) {
      const detail =
        typeof row.last_error === 'string' && isLeaseBusyOutcome(row.last_error)
          ? 'lease_busy_exhausted'
          : 'compensation_exhausted';
      const outboxError = `enqueue_retries_exhausted:${detail}`;
      const deliveryError = `manual_required:${outboxError}`;
      const fenceToken = crypto.randomUUID();
      const res = await db.batch([
        db
          .prepare(
            `UPDATE delivery_outbox
             SET state = 'manual_required',
                 payload_json = NULL,
                 claim_token = NULL,
                 claim_expires_at = NULL,
                 fence_token = ?,
                 next_retry_at = NULL,
                 alerted_at = NULL,
                 last_error = ?,
                 updated_at = ?
             WHERE delivery_id = ?
               AND (
                 (state IN ('pending', 'enqueued') AND payload_json IS NULL)
                 OR (
                   state = 'pending' AND attempt_count >= ?
                   AND (claim_token IS NULL OR (claim_expires_at <= ? AND updated_at <= ?))
                 )
                 OR (
                   state = 'enqueued' AND attempt_count >= ?
                   AND (next_retry_at IS NULL OR next_retry_at <= ?)
                 )
               )
               AND (claim_token IS NULL OR claim_expires_at <= ?)`
          )
          .bind(
            fenceToken,
            outboxError,
            nowIso,
            row.delivery_id,
            MAX_ENQUEUE_ATTEMPTS,
            nowIso,
            pendingStaleCutoff,
            MAX_ENQUEUE_ATTEMPTS,
            nowIso,
            nowIso
          ),
        db
          .prepare(
            `UPDATE deliveries
             SET status = 'failed', processed_at = ?, error_summary = ?
             WHERE delivery_id = ? AND status != 'done'
               AND EXISTS (
                 SELECT 1 FROM delivery_outbox
                 WHERE delivery_id = ? AND fence_token = ?
               )`
          )
          .bind(nowIso, deliveryError, row.delivery_id, row.delivery_id, fenceToken),
      ]);
      if ((res[0]?.meta?.changes ?? 0) === 1) {
        escalated.push({
          deliveryId: row.delivery_id,
          event: row.event,
          action: row.action,
          repository: row.repository,
          receivedAt: row.received_at,
          reason: 'enqueue_retries_exhausted',
          detail,
        });
      }
    }
  }

  return escalated;
}

function parseEscalationReason(lastError: string | null): DeliveryEscalationReason {
  const text = lastError ?? '';
  if (text.startsWith('processing_timeout:')) return 'processing_timeout';
  if (text.startsWith('legacy_queued_missing_payload:')) return 'legacy_queued_missing_payload';
  if (text.startsWith('enqueue_retries_exhausted:')) return 'enqueue_retries_exhausted';
  if (text.startsWith('consumer_failed_exhausted:')) return 'consumer_failed_exhausted';
  return 'invalid_payload';
}

export async function convergeOutboxIfDeliveryDone(
  db: D1Like,
  deliveryId: string,
  nowIso: string
): Promise<boolean> {
  const fenceToken = crypto.randomUUID();
  const res = await db
    .prepare(
      `UPDATE delivery_outbox
       SET state = 'done',
           payload_json = NULL,
           claim_token = NULL,
           claim_expires_at = NULL,
           fence_token = ?,
           next_retry_at = NULL,
           last_error = NULL,
           updated_at = COALESCE(
             (SELECT COALESCE(processed_at, received_at) FROM deliveries WHERE delivery_id = ?),
             ?
           )
       WHERE delivery_id = ?
         AND state != 'done'
         AND EXISTS (SELECT 1 FROM deliveries WHERE delivery_id = ? AND status = 'done')`
    )
    .bind(fenceToken, deliveryId, nowIso, deliveryId, deliveryId)
    .run();
  return (res.meta?.changes ?? 0) === 1;
}

export async function reconcileTerminalOutboxWithDeliveries(
  db: D1Like,
  nowIso: string
): Promise<number> {
  const fenceToken = crypto.randomUUID();
  const res = await db
    .prepare(
      `UPDATE delivery_outbox
       SET state = 'done',
           payload_json = NULL,
           claim_token = NULL,
           claim_expires_at = NULL,
           fence_token = ?,
           next_retry_at = NULL,
           last_error = NULL,
           updated_at = COALESCE(
             (SELECT COALESCE(d.processed_at, d.received_at) FROM deliveries d WHERE d.delivery_id = delivery_outbox.delivery_id),
             ?
           )
       WHERE state != 'done'
         AND EXISTS (
           SELECT 1 FROM deliveries d
           WHERE d.delivery_id = delivery_outbox.delivery_id AND d.status = 'done'
         )`
    )
    .bind(fenceToken, nowIso)
    .run();
  return res.meta?.changes ?? 0;
}

export async function listUnalertedManualDeliveries(
  db: D1Like,
  limit = DELIVERY_COMPENSATION_BATCH_LIMIT
): Promise<readonly UnalertedManualDelivery[]> {
  const { results } = await db
    .prepare(
      `SELECT o.delivery_id, d.event, d.action, d.repository, d.received_at, o.last_error, o.fence_token, o.updated_at
       FROM delivery_outbox o
       INNER JOIN deliveries d ON d.delivery_id = o.delivery_id
       WHERE o.state = 'manual_required'
         AND o.alerted_at IS NULL
         AND d.status != 'done'
       ORDER BY o.updated_at ASC
       LIMIT ?`
    )
    .bind(limit)
    .all<EscalationCandidateRow & { last_error: string | null; fence_token: string | null; updated_at: string }>();

  return results.map((row) => {
    const reason = parseEscalationReason(row.last_error);
    return {
      deliveryId: row.delivery_id,
      event: row.event,
      action: row.action,
      repository: row.repository,
      receivedAt: row.received_at,
      reason,
      detail: row.last_error ?? reason,
      fenceToken: row.fence_token ?? null,
      updatedAt: row.updated_at,
    };
  });
}

export async function markManualDeliveriesAlerted(
  db: D1Like,
  items: readonly Pick<UnalertedManualDelivery, 'deliveryId' | 'fenceToken' | 'updatedAt'>[],
  nowIso: string
): Promise<number> {
  if (items.length === 0) return 0;
  const results = await db.batch(
    items.map((item) =>
      db
        .prepare(
          `UPDATE delivery_outbox
           SET alerted_at = ?
           WHERE delivery_id = ?
             AND state = 'manual_required'
             AND alerted_at IS NULL
             AND (
               (? IS NOT NULL AND fence_token = ?)
               OR (? IS NULL AND fence_token IS NULL AND updated_at = ?)
             )`
        )
        .bind(nowIso, item.deliveryId, item.fenceToken, item.fenceToken, item.fenceToken, item.updatedAt)
    )
  );
  return results.reduce((sum, r) => sum + (r.meta?.changes ?? 0), 0);
}

export async function pruneExpiredDeliveries(db: D1Like, cutoffIso: string): Promise<number> {
  // 仅清理双侧时间均早于 cutoffIso 且非活跃态的历史投递记录，避免产生 delivery_outbox 孤儿行；绝不触碰 revocations 永久撤销账本与熔断审计表。
  const results = await db.batch([
    db
      .prepare(
        `DELETE FROM deliveries
         WHERE status IN ('done', 'failed')
           AND received_at < ?
           AND NOT EXISTS (
             SELECT 1 FROM delivery_outbox o
             WHERE o.delivery_id = deliveries.delivery_id
               AND (
                 o.state IN ('pending', 'enqueued', 'processing')
                 OR o.updated_at >= ?
               )
           )`
      )
      .bind(cutoffIso, cutoffIso),
    db
      .prepare(
        `DELETE FROM delivery_outbox
         WHERE state IN ('done', 'failed', 'manual_required')
           AND updated_at < ?
           AND NOT EXISTS (
             SELECT 1 FROM deliveries d
             WHERE d.delivery_id = delivery_outbox.delivery_id
               AND d.status IN ('queued', 'processing')
           )`
      )
      .bind(cutoffIso),
  ]);
  return results[0]?.meta?.changes ?? 0;
}

export const DEFAULT_REPO_LEASE_TTL_SECONDS = 300;

export async function acquireRepoLease(
  db: D1Like,
  repository: string,
  holder: string,
  nowIso: string,
  ttlSeconds = DEFAULT_REPO_LEASE_TTL_SECONDS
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

export async function verifyRepoLease(
  db: D1Like,
  repository: string,
  holder: string,
  nowIso: string
): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT 1 AS ok FROM repository_leases
       WHERE repository = ? AND holder = ? AND expires_at > ?`
    )
    .bind(repository, holder, nowIso)
    .first<{ ok?: number }>();
  return row?.ok === 1;
}

export async function releaseRepoLease(db: D1Like, repository: string, holder: string): Promise<void> {
  await db
    .prepare(`DELETE FROM repository_leases WHERE repository = ? AND holder = ?`)
    .bind(repository, holder)
    .run();
}

export type OnboardingProgress = {
  root_sha: string | null;
  branch_sha: string | null;
  milestone_number: number | null;
  issue_number: number | null;
  pr_number: number | null;
  completed: number;
};

export async function getOnboardingProgress(db: D1Like, id: number): Promise<OnboardingProgress | null> {
  return db.prepare(
    `SELECT root_sha, branch_sha, milestone_number, issue_number, pr_number, completed
     FROM repository_onboarding WHERE repository_id = ?`
  ).bind(id).first<OnboardingProgress>();
}

export async function saveOnboardingProgress(
  db: D1Like,
  id: number,
  progress: OnboardingProgress
): Promise<void> {
  await db.prepare(
    `INSERT INTO repository_onboarding
       (repository_id, root_sha, branch_sha, milestone_number, issue_number, pr_number, completed)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(repository_id) DO UPDATE SET
       root_sha = excluded.root_sha, branch_sha = excluded.branch_sha,
       milestone_number = excluded.milestone_number, issue_number = excluded.issue_number,
       pr_number = excluded.pr_number, completed = excluded.completed`
  ).bind(
    id, progress.root_sha, progress.branch_sha, progress.milestone_number,
    progress.issue_number, progress.pr_number, progress.completed
  ).run();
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

export type SweepCursor = Readonly<{
  cursorKey: string;
  repoPage: number;
  repoName: string | null;
  prPage: number;
  lastPrNumber: number | null;
  updatedAt: string;
}>;

export async function getSweepCursor(db: D1Like, cursorKey: string): Promise<SweepCursor | null> {
  const row = await db
    .prepare(
      `SELECT cursor_key, repo_page, repo_name, pr_page, last_pr_number, updated_at
       FROM sweep_cursors WHERE cursor_key = ?`
    )
    .bind(cursorKey)
    .first<{
      cursor_key: string;
      repo_page: number;
      repo_name: string | null;
      pr_page: number;
      last_pr_number: number | null;
      updated_at: string;
    }>();
  if (!row) return null;
  const repoPage = Number.isSafeInteger(row.repo_page) && row.repo_page >= 1 ? row.repo_page : 1;
  const prPage = Number.isSafeInteger(row.pr_page) && row.pr_page >= 1 ? row.pr_page : 1;
  const lastPrNumber =
    typeof row.last_pr_number === 'number' && Number.isSafeInteger(row.last_pr_number) && row.last_pr_number > 0
      ? row.last_pr_number
      : null;
  return {
    cursorKey: row.cursor_key,
    repoPage,
    repoName: typeof row.repo_name === 'string' && row.repo_name.length > 0 ? row.repo_name : null,
    prPage,
    lastPrNumber,
    updatedAt: row.updated_at,
  };
}

export async function upsertSweepCursor(
  db: D1Like,
  input: SweepCursor
): Promise<void> {
  const repoPage = Number.isSafeInteger(input.repoPage) && input.repoPage >= 1 ? input.repoPage : 1;
  const prPage = Number.isSafeInteger(input.prPage) && input.prPage >= 1 ? input.prPage : 1;
  const lastPrNumber =
    typeof input.lastPrNumber === 'number' && Number.isSafeInteger(input.lastPrNumber) && input.lastPrNumber > 0
      ? input.lastPrNumber
      : null;
  await db
    .prepare(
      `INSERT INTO sweep_cursors (cursor_key, repo_page, repo_name, pr_page, last_pr_number, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(cursor_key) DO UPDATE SET
         repo_page = excluded.repo_page,
         repo_name = excluded.repo_name,
         pr_page = excluded.pr_page,
         last_pr_number = excluded.last_pr_number,
         updated_at = excluded.updated_at`
    )
    .bind(input.cursorKey, repoPage, input.repoName, prPage, lastPrNumber, input.updatedAt)
    .run();
}

export async function resetSweepCursor(
  db: D1Like,
  cursorKey: string,
  updatedAt: string
): Promise<void> {
  await upsertSweepCursor(db, {
    cursorKey,
    repoPage: 1,
    repoName: null,
    prPage: 1,
    lastPrNumber: null,
    updatedAt,
  });
}
