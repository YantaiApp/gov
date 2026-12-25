// Worker 安全原语：固定安全响应头、严格路由校验、恒定时间 HMAC-SHA256、
// 队列签名信封、GitHub App RS256 JWT 签发与日志脱敏。
// 本模块不导入任何 node:* 依赖，仅使用标准 Web Crypto API。
import { BRAND } from '../packages/core/index.ts';
import { validateStructuredReview, type ReviewSubmissionPayload } from '../packages/checks/index.ts';

export const SECURITY_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'content-type': 'application/json; charset=utf-8',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
});

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...SECURITY_HEADERS },
  });
}

export type RouteMatch = 'webhook' | 'review-submit' | 'health' | 'reject';

export const MAX_WEBHOOK_BODY_BYTES = 1024 * 1024;
export const MAX_REVIEW_BODY_BYTES = 256 * 1024;
export const REVIEW_TTL_MAX_SECONDS = 1800;
export const REVIEW_CLOCK_SKEW_SECONDS = 30;

const WEBHOOK_PATH = `${BRAND.routePrefix}/github`;
const REVIEW_SUBMIT_PATH = `${BRAND.routePrefix}/review-submit`;
const HEALTH_PATH = `${BRAND.routePrefix}/health`;

export function validateWebhookRoute(rawUrl: string): RouteMatch {
  // 在未执行任何 URL 解码或路径归一化之前检查原始路径，阻断编码斜杠、路径穿越与裸 /github。
  let withoutScheme: string;
  const schemeIdx = rawUrl.indexOf('://');
  if (schemeIdx !== -1) {
    const slashIdx = rawUrl.indexOf('/', schemeIdx + 3);
    withoutScheme = slashIdx === -1 ? '/' : rawUrl.slice(slashIdx);
  } else {
    withoutScheme = rawUrl;
  }

  const queryIdx = withoutScheme.indexOf('?');
  const hashIdx = withoutScheme.indexOf('#');
  let cutIdx = withoutScheme.length;
  if (queryIdx !== -1 && queryIdx < cutIdx) cutIdx = queryIdx;
  if (hashIdx !== -1 && hashIdx < cutIdx) cutIdx = hashIdx;
  const rawPath = withoutScheme.slice(0, cutIdx);

  if (!rawPath.startsWith('/')) return 'reject';
  const lower = rawPath.toLowerCase();
  if (
    lower.includes('%2f') ||
    lower.includes('%5c') ||
    lower.includes('%00') ||
    lower.includes('%2e') ||
    rawPath.includes('\\') ||
    rawPath.includes('..') ||
    rawPath.includes('//')
  ) {
    return 'reject';
  }

  if (rawPath === WEBHOOK_PATH) return 'webhook';
  if (rawPath === REVIEW_SUBMIT_PATH) return 'review-submit';
  if (rawPath === HEALTH_PATH) return 'health';
  return 'reject';
}

export async function readBoundedBodyBytes(
  request: Request,
  maxBytes: number
): Promise<{ ok: true; bytes: Uint8Array<ArrayBuffer> } | { ok: false; status: 400 | 413; error: string }> {
  const contentLength = request.headers.get('content-length');
  if (contentLength !== null) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return { ok: false, status: 413, error: 'payload_too_large' };
    }
  }
  if (!request.body) {
    return { ok: true, bytes: new Uint8Array(0) };
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // 忽略取消底层流时的异常，确保超限请求稳定返回 413。
        }
        return { ok: false, status: 413, error: 'payload_too_large' };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, status: 400, error: 'invalid_body_stream' };
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes: out };
}

export function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  const maxLen = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < maxLen; i++) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> | null {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  const raw = new TextEncoder().encode(secret);
  return crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
}

export async function computeHmacSha256Hex(secret: string, body: Uint8Array<ArrayBuffer>): Promise<string> {
  const key = await importHmacKey(secret);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, body));
  return bytesToHex(sig);
}

const SIG_HEADER_RE = /^sha256=([0-9a-f]{64})$/;

export async function verifyGitHubSignature(
  secret: string,
  bodyBytes: Uint8Array<ArrayBuffer>,
  signatureHeader: string | null
): Promise<boolean> {
  if (!secret || typeof signatureHeader !== 'string') return false;
  const match = SIG_HEADER_RE.exec(signatureHeader.trim());
  if (!match) return false;
  const provided = hexToBytes(match[1]);
  if (!provided) return false;
  const expectedHex = await computeHmacSha256Hex(secret, bodyBytes);
  const expected = hexToBytes(expectedHex);
  if (!expected) return false;
  return timingSafeEqualBytes(provided, expected);
}

export type QueueEventPayload = Readonly<{
  deliveryId: string;
  event: string;
  action: string;
  repository: string;
  repositoryId: number;
  prNumber?: number;
  issueNumber?: number;
  commentId?: number;
  commentBody?: string;
  commentAuthor?: string;
  commentCreatedAt?: string;
  commentUpdatedAt?: string;
  isPullRequestComment?: boolean;
  actionIdentifier?: string;
  actionActor?: string;
  checkRunHeadSha?: string;
  checkRunCompletedAt?: string;
  checkRunName?: string;
  checkRunAppId?: number;
  receivedAt: string;
}>;

export type SignedQueueEnvelope = Readonly<{
  payload: QueueEventPayload;
  signature: string;
}>;

const V2_ONLY_QUEUE_FIELDS = [
  'actionIdentifier',
  'actionActor',
  'checkRunHeadSha',
  'checkRunCompletedAt',
  'checkRunName',
  'checkRunAppId',
] as const;

function canonicalQueueBytesV1(payload: QueueEventPayload): Uint8Array<ArrayBuffer> {
  const canonical = JSON.stringify({
    deliveryId: payload.deliveryId,
    event: payload.event,
    action: payload.action,
    repository: payload.repository,
    repositoryId: payload.repositoryId,
    prNumber: payload.prNumber ?? null,
    issueNumber: payload.issueNumber ?? null,
    commentId: payload.commentId ?? null,
    commentBody: payload.commentBody ?? null,
    commentAuthor: payload.commentAuthor ?? null,
    commentCreatedAt: payload.commentCreatedAt ?? null,
    commentUpdatedAt: payload.commentUpdatedAt ?? null,
    isPullRequestComment: payload.isPullRequestComment ?? false,
    receivedAt: payload.receivedAt,
  });
  return new TextEncoder().encode(canonical);
}

function canonicalQueueBytesV2(payload: QueueEventPayload): Uint8Array<ArrayBuffer> {
  const canonical = JSON.stringify({
    deliveryId: payload.deliveryId,
    event: payload.event,
    action: payload.action,
    repository: payload.repository,
    repositoryId: payload.repositoryId,
    prNumber: payload.prNumber ?? null,
    issueNumber: payload.issueNumber ?? null,
    commentId: payload.commentId ?? null,
    commentBody: payload.commentBody ?? null,
    commentAuthor: payload.commentAuthor ?? null,
    commentCreatedAt: payload.commentCreatedAt ?? null,
    commentUpdatedAt: payload.commentUpdatedAt ?? null,
    isPullRequestComment: payload.isPullRequestComment ?? false,
    actionIdentifier: payload.actionIdentifier ?? null,
    actionActor: payload.actionActor ?? null,
    checkRunHeadSha: payload.checkRunHeadSha ?? null,
    checkRunCompletedAt: payload.checkRunCompletedAt ?? null,
    checkRunName: payload.checkRunName ?? null,
    checkRunAppId: payload.checkRunAppId ?? null,
    receivedAt: payload.receivedAt,
  });
  return new TextEncoder().encode(canonical);
}

export async function signQueueEnvelope(
  secret: string,
  payload: QueueEventPayload
): Promise<SignedQueueEnvelope> {
  if (!secret) throw new Error('缺少 QUEUE_SECRET');
  const signature = await computeHmacSha256Hex(secret, canonicalQueueBytesV2(payload));
  return Object.freeze({ payload: Object.freeze({ ...payload }), signature });
}

export async function verifyQueueEnvelope(
  secret: string,
  envelope: unknown
): Promise<QueueEventPayload | null> {
  if (!secret || !envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return null;
  const record = envelope as Record<string, unknown>;
  if (typeof record.signature !== 'string' || !/^[0-9a-f]{64}$/.test(record.signature)) return null;
  const payload = record.payload;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const p = payload as Record<string, unknown>;
  if (
    typeof p.deliveryId !== 'string' ||
    typeof p.event !== 'string' ||
    typeof p.action !== 'string' ||
    typeof p.repository !== 'string' ||
    typeof p.repositoryId !== 'number' ||
    typeof p.receivedAt !== 'string'
  ) {
    return null;
  }
  const provided = hexToBytes(record.signature);
  if (!provided) return null;
  const typed = p as QueueEventPayload;

  const expectedV2Hex = await computeHmacSha256Hex(secret, canonicalQueueBytesV2(typed));
  const expectedV2 = hexToBytes(expectedV2Hex);
  if (expectedV2 && timingSafeEqualBytes(provided, expectedV2)) {
    return Object.freeze({ ...typed });
  }

  // 升级兼容：仅在不含任何新增按钮审批字段时回退校验旧版 v1 规范签名，防止夹带未签名审批字段。
  if (V2_ONLY_QUEUE_FIELDS.some((field) => Object.hasOwn(p, field))) {
    return null;
  }
  const expectedV1Hex = await computeHmacSha256Hex(secret, canonicalQueueBytesV1(typed));
  const expectedV1 = hexToBytes(expectedV1Hex);
  if (!expectedV1 || !timingSafeEqualBytes(provided, expectedV1)) return null;
  return Object.freeze({ ...typed });
}

function base64UrlEncodeBytes(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decodeBase64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function pemToPkcs8Bytes(pkcs8Pem: string): Uint8Array<ArrayBuffer> {
  const cleaned = pkcs8Pem
    .replace(/-----BEGIN PRIVATE KEY-----/g, '')
    .replace(/-----END PRIVATE KEY-----/g, '')
    .replace(/\s+/g, '');
  if (!cleaned) {
    throw new Error('GitHub App 私钥格式无效，须为 PKCS#8 PEM');
  }
  return decodeBase64ToBytes(cleaned);
}

export async function mintAppJwt(
  appId: number | string,
  pkcs8Pem: string,
  nowSec = Math.floor(Date.now() / 1000)
): Promise<string> {
  const header = base64UrlEncodeBytes(new TextEncoder().encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
  const claims = base64UrlEncodeBytes(
    new TextEncoder().encode(
      JSON.stringify({
        iat: nowSec - 60,
        exp: nowSec + 540,
        iss: String(appId),
      })
    )
  );
  const signingInput = `${header}.${claims}`;
  const key = await crypto.subtle.importKey(
    'pkcs8',
    pemToPkcs8Bytes(pkcs8Pem),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = new Uint8Array(
    await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(signingInput))
  );
  return `${signingInput}.${base64UrlEncodeBytes(sig)}`;
}

export type SignedReviewEnvelope = Readonly<{
  payload: string;
  signature: string;
}>;

const NONCE_RE = /^[0-9a-f]{16,64}$/i;
const HEAD_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const BASE64_STD_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function spkiPemToBytes(spkiPem: string): Uint8Array<ArrayBuffer> {
  const match = /^-----BEGIN PUBLIC KEY-----\s+([A-Za-z0-9+/=\s]+)\s+-----END PUBLIC KEY-----$/.exec(spkiPem.trim());
  if (!match) {
    throw new Error('Ed25519 公钥格式无效，须为 SPKI PEM');
  }
  return decodeBase64ToBytes(match[1].replace(/\s+/g, ''));
}

export async function signReviewSubmission(
  pkcs8Pem: string,
  submission: ReviewSubmissionPayload
): Promise<SignedReviewEnvelope> {
  const key = await crypto.subtle.importKey('pkcs8', pemToPkcs8Bytes(pkcs8Pem), 'Ed25519', false, ['sign']);
  const payload = JSON.stringify(submission);
  const sig = new Uint8Array(await crypto.subtle.sign('Ed25519', key, new TextEncoder().encode(payload)));
  return Object.freeze({ payload, signature: bytesToBase64(sig) });
}

export async function verifyReviewSubmission(
  spkiPem: string,
  envelope: unknown,
  nowSec = Math.floor(Date.now() / 1000)
): Promise<
  | { ok: true; submission: ReviewSubmissionPayload }
  | { ok: false; status: 400 | 401; error: string }
> {
  if (!spkiPem || typeof spkiPem !== 'string' || !spkiPem.trim()) {
    return { ok: false, status: 401, error: 'missing_verifier_public_key' };
  }
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    return { ok: false, status: 400, error: 'invalid_envelope' };
  }
  const record = envelope as Record<string, unknown>;
  if (typeof record.payload !== 'string' || record.payload.length === 0 || record.payload.length > MAX_REVIEW_BODY_BYTES) {
    return { ok: false, status: 400, error: 'invalid_payload_string' };
  }
  if (typeof record.signature !== 'string' || record.signature.length !== 88 || !BASE64_STD_RE.test(record.signature)) {
    return { ok: false, status: 401, error: 'invalid_signature_format' };
  }

  let publicKey: CryptoKey;
  let sigBytes: Uint8Array<ArrayBuffer>;
  try {
    publicKey = await crypto.subtle.importKey('spki', spkiPemToBytes(spkiPem), 'Ed25519', false, ['verify']);
    sigBytes = decodeBase64ToBytes(record.signature);
  } catch {
    return { ok: false, status: 401, error: 'invalid_verifier_key' };
  }
  if (sigBytes.byteLength !== 64 || bytesToBase64(sigBytes) !== record.signature) {
    return { ok: false, status: 401, error: 'invalid_signature_length' };
  }

  const verified = await crypto.subtle.verify(
    'Ed25519',
    publicKey,
    sigBytes,
    new TextEncoder().encode(record.payload)
  );
  if (!verified) {
    return { ok: false, status: 401, error: 'invalid_signature' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(record.payload);
  } catch {
    return { ok: false, status: 400, error: 'invalid_payload_json' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, status: 400, error: 'invalid_payload_object' };
  }
  const p = parsed as Record<string, unknown>;
  const allowedKeys = new Set([
    'repository',
    'prNumber',
    'headSha',
    'reviewer',
    'model',
    'nonce',
    'issuedAt',
    'expiresAt',
    'review',
  ]);
  for (const key of Object.keys(p)) {
    if (!allowedKeys.has(key)) {
      return { ok: false, status: 400, error: `unknown_field:${key}` };
    }
  }

  if (typeof p.repository !== 'string' || !p.repository.trim() || p.repository.includes('/') || p.repository.includes('..')) {
    return { ok: false, status: 400, error: 'invalid_repository' };
  }
  if (typeof p.prNumber !== 'number' || !Number.isSafeInteger(p.prNumber) || p.prNumber <= 0) {
    return { ok: false, status: 400, error: 'invalid_pr_number' };
  }
  if (typeof p.headSha !== 'string' || !HEAD_SHA_RE.test(p.headSha)) {
    return { ok: false, status: 400, error: 'invalid_head_sha' };
  }
  if (typeof p.reviewer !== 'string' || p.reviewer.trim().length === 0 || p.reviewer.length > 100) {
    return { ok: false, status: 400, error: 'invalid_reviewer' };
  }
  if (p.model !== undefined && (typeof p.model !== 'string' || p.model.length > 100)) {
    return { ok: false, status: 400, error: 'invalid_model' };
  }
  if (typeof p.nonce !== 'string' || !NONCE_RE.test(p.nonce)) {
    return { ok: false, status: 400, error: 'invalid_nonce' };
  }
  if (
    typeof p.issuedAt !== 'number' ||
    typeof p.expiresAt !== 'number' ||
    !Number.isSafeInteger(p.issuedAt) ||
    !Number.isSafeInteger(p.expiresAt) ||
    p.expiresAt <= p.issuedAt ||
    p.expiresAt - p.issuedAt > REVIEW_TTL_MAX_SECONDS
  ) {
    return { ok: false, status: 401, error: 'invalid_validity_window' };
  }
  if (p.issuedAt > nowSec + REVIEW_CLOCK_SKEW_SECONDS || nowSec >= p.expiresAt) {
    return { ok: false, status: 401, error: 'submission_expired' };
  }

  let validatedReview;
  try {
    validatedReview = validateStructuredReview(p.review);
  } catch (error) {
    return { ok: false, status: 400, error: error instanceof Error ? error.message : 'invalid_review_schema' };
  }

  return {
    ok: true,
    submission: Object.freeze({
      repository: p.repository.trim(),
      prNumber: p.prNumber,
      headSha: p.headSha,
      reviewer: p.reviewer.trim(),
      ...(typeof p.model === 'string' && p.model.trim() ? { model: p.model.trim() } : {}),
      nonce: p.nonce.toLowerCase(),
      issuedAt: p.issuedAt,
      expiresAt: p.expiresAt,
      review: validatedReview,
    }),
  };
}

export function redactLogText(text: string, secrets: readonly (string | undefined)[] = []): string {
  let out = String(text ?? '');
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  out = out
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED_PEM]')
    .replace(/\bgh[psour]_[A-Za-z0-9_]{16,}\b/g, '[REDACTED_GH_TOKEN]')
    .replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, '$1[REDACTED]');
  return out;
}
