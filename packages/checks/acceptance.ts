// 证据绑定摘要与人工审批指令解析。本模块不导入任何 node:* 依赖，可在 Cloudflare Workers 直接运行。
import { BRAND, sha256Hex } from '../core/index.ts';

export type IssueDigestInput = Readonly<{
  title: string;
  body: string;
  state: string;
  type: string | null;
  labels: readonly string[];
}>;

export type AcceptanceDigestInput = Readonly<{
  repositoryId: number;
  issueRepositoryId: number;
  issueNumber: number;
  prNumber: number;
  baseSha: string;
  headSha: string;
  protocolVersion?: string;
  issueDigest: string;
  autoReviewDigest: string;
  closesIssue: boolean;
}>;

export type ParsedApprovalCommand =
  | Readonly<{ kind: 'approve'; closesIssue: false; digest: string }>
  | Readonly<{ kind: 'approve-close'; closesIssue: true; digest: string }>
  | Readonly<{ kind: 'revoke' }>;

const AUTO_REVIEW_MARKER_RE = /<!--\s*yantai:auto-review-digest\s+sha256="([0-9a-f]{64})"\s*-->/g;
const APPROVE_CMD_RE = /^\/yantai\s+approve\s+([0-9a-f]{64})$/;
const APPROVE_CLOSE_CMD_RE = /^\/yantai\s+approve-close\s+([0-9a-f]{64})$/;
const REVOKE_CMD_RE = /^\/yantai\s+revoke$/;
const HEX64_RE = /^[0-9a-f]{64}$/;

export function formatAutoReviewDigestMarker(digest: string): string {
  if (!HEX64_RE.test(digest)) {
    throw new RangeError('自动审查报告摘要须为 64 位小写十六进制 SHA-256');
  }
  return `<!-- yantai:auto-review-digest sha256="${digest}" -->`;
}

export function extractAutoReviewDigest(text: string | null | undefined): string | null {
  if (typeof text !== 'string' || text.length === 0) return null;
  const found = new Set<string>();
  AUTO_REVIEW_MARKER_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = AUTO_REVIEW_MARKER_RE.exec(text)) !== null) {
    found.add(match[1]);
  }
  if (found.size !== 1) return null;
  return found.values().next().value ?? null;
}

export function computeIssueDigest(issue: IssueDigestInput): string {
  const canonical = JSON.stringify({
    title: issue.title.replace(/\r\n/g, '\n'),
    body: issue.body.replace(/\r\n/g, '\n'),
    state: issue.state,
    type: issue.type,
    labels: [...issue.labels].sort(),
  });
  return sha256Hex(canonical);
}

export function computeAcceptanceDigest(input: AcceptanceDigestInput): string {
  if (!HEX64_RE.test(input.issueDigest)) {
    throw new RangeError('issueDigest 须为 64 位小写十六进制 SHA-256');
  }
  if (!HEX64_RE.test(input.autoReviewDigest)) {
    throw new RangeError('autoReviewDigest 须为 64 位小写十六进制 SHA-256');
  }
  const canonical = JSON.stringify({
    repositoryId: input.repositoryId,
    issueRepositoryId: input.issueRepositoryId,
    issueNumber: input.issueNumber,
    prNumber: input.prNumber,
    baseSha: input.baseSha,
    headSha: input.headSha,
    protocolVersion: input.protocolVersion ?? BRAND.checkProtocolVersion,
    issueDigest: input.issueDigest,
    autoReviewDigest: input.autoReviewDigest,
    closesIssue: Boolean(input.closesIssue),
  });
  return sha256Hex(canonical);
}

export function formatApprovalCommand(closesIssue: boolean, digest: string): string {
  if (!HEX64_RE.test(digest)) {
    throw new RangeError('验收摘要须为 64 位小写十六进制 SHA-256');
  }
  return `${BRAND.commandPrefix} ${closesIssue ? 'approve-close' : 'approve'} ${digest}`;
}

export function parseApprovalComment(body: string): ParsedApprovalCommand | null {
  if (typeof body !== 'string') return null;
  const trimmed = body.trim();
  const approveClose = APPROVE_CLOSE_CMD_RE.exec(trimmed);
  if (approveClose) {
    return Object.freeze({ kind: 'approve-close', closesIssue: true, digest: approveClose[1] });
  }
  const approve = APPROVE_CMD_RE.exec(trimmed);
  if (approve) {
    return Object.freeze({ kind: 'approve', closesIssue: false, digest: approve[1] });
  }
  if (REVOKE_CMD_RE.test(trimmed)) {
    return Object.freeze({ kind: 'revoke' });
  }
  return null;
}
