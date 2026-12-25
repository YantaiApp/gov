// 本地独立审查结果校验、静态规则提示与报告渲染引擎（yantai/auto-review）。
// 本模块不发起任何外部网络请求，不导入任何 node:* 模块，可在 Node.js 24 与 Cloudflare Workers 直接运行。
import { BRAND, sha256Hex } from '../core/index.ts';

export type ReviewDiffFile = Readonly<{
  filename: string;
  status: string;
  patch?: string | null;
  additions?: number;
  deletions?: number;
}>;

export type ReviewFindingSeverity = 'blocker' | 'warning' | 'suggestion';

export type ReviewFinding = Readonly<{
  severity: ReviewFindingSeverity;
  file: string;
  line?: number;
  title: string;
  detail: string;
  suggestion?: string;
}>;

// 严格二值结论：仅允许明确「通过」（approve）或「不通过」（request_changes）。
export type ReviewVerdict = 'approve' | 'request_changes';

export type StructuredReview = Readonly<{
  verdict: ReviewVerdict;
  summary: string;
  findings: readonly ReviewFinding[];
  missing_verifications: readonly string[];
}>;

export type StructuredAiReview = StructuredReview;

export type ReviewSubmissionPayload = Readonly<{
  repository: string;
  prNumber: number;
  headSha: string;
  reviewer: string;
  model?: string;
  nonce: string;
  issuedAt: number;
  expiresAt: number;
  review: StructuredReview;
}>;

export type SubmittedReviewInput = Readonly<{
  repository: string;
  prNumber: number;
  headSha: string;
  reviewer: string;
  model?: string;
  files?: readonly ReviewDiffFile[];
  review: unknown;
}>;

export type SubmittedReviewResult = Readonly<{
  passed: boolean;
  checkConclusion: 'success' | 'failure';
  checkTitle: string;
  digest: string;
  review: StructuredReview;
  ruleNotes: readonly string[];
  reviewBody: string;
  checkSummary: string;
}>;

const HAN_RE = /\p{Script=Han}/u;
const VERDICT_SET = new Set<string>(['approve', 'request_changes']);
const SEVERITY_SET = new Set<string>(['blocker', 'warning', 'suggestion']);
const TEST_FILE_RE = /(?:^|\/)(?:test\.[^/]+|[^/]+\.test\.[^/]+|__tests__\/.+)$/i;
const SOURCE_FILE_RE = /^(?:packages|services|scripts|src)\/.+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs)$/i;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export function runRuleReview(files: readonly ReviewDiffFile[]): readonly string[] {
  const notes: string[] = [];
  const hasSourceChange = files.some(
    (f) => f.status !== 'removed' && SOURCE_FILE_RE.test(f.filename) && !TEST_FILE_RE.test(f.filename)
  );
  const hasTestChange = files.some((f) => TEST_FILE_RE.test(f.filename));
  if (hasSourceChange && !hasTestChange) {
    notes.push('本次变更修改了源码文件，但未附带对应测试文件改动，请人工核对验证覆盖情况。');
  }
  if (files.some((f) => f.filename.startsWith('.github/workflows/'))) {
    notes.push('本次变更涉及 GitHub Actions 工作流文件，请确认全部外部 Action 已锁定 40 位提交 SHA 且权限最小化。');
  }
  if (files.some((f) => f.filename.startsWith(`${BRAND.extDir}/`))) {
    notes.push(`本次变更修改了扩展配置目录 ${BRAND.extDir}/，请确认符合组织扩展 Schema 与命名规范。`);
  }
  return Object.freeze(notes);
}

export function validateStructuredReview(value: unknown): StructuredReview {
  if (!isRecord(value)) {
    throw new Error('审查结果根节点必须是 JSON 对象');
  }
  const allowedRoot = new Set(['verdict', 'summary', 'findings', 'missing_verifications']);
  for (const key of Object.keys(value)) {
    if (!allowedRoot.has(key)) {
      throw new Error(`审查结果包含未知字段：${key}`);
    }
  }
  if (typeof value.verdict !== 'string' || !VERDICT_SET.has(value.verdict)) {
    throw new Error('verdict 必须明确为 approve（通过）或 request_changes（不通过）');
  }
  if (typeof value.summary !== 'string' || value.summary.trim().length === 0) {
    throw new Error('summary 必须为非空字符串');
  }
  if (!HAN_RE.test(value.summary)) {
    throw new Error('summary 必须使用中文描述');
  }
  if (!Array.isArray(value.findings)) {
    throw new Error('findings 必须是数组');
  }
  const allowedFindingKeys = new Set(['severity', 'file', 'line', 'title', 'detail', 'suggestion']);
  const findings: ReviewFinding[] = value.findings.map((item, idx) => {
    if (!isRecord(item)) {
      throw new Error(`findings[${idx}] 必须是对象`);
    }
    for (const key of Object.keys(item)) {
      if (!allowedFindingKeys.has(key)) {
        throw new Error(`findings[${idx}] 包含未知字段：${key}`);
      }
    }
    if (typeof item.severity !== 'string' || !SEVERITY_SET.has(item.severity)) {
      throw new Error(`findings[${idx}].severity 必须是 blocker、warning 或 suggestion`);
    }
    if (typeof item.file !== 'string' || item.file.trim().length === 0) {
      throw new Error(`findings[${idx}].file 必须为非空字符串`);
    }
    if (typeof item.title !== 'string' || item.title.trim().length === 0) {
      throw new Error(`findings[${idx}].title 必须为非空字符串`);
    }
    if (typeof item.detail !== 'string' || item.detail.trim().length === 0) {
      throw new Error(`findings[${idx}].detail 必须为非空字符串`);
    }
    if (item.line !== undefined && (typeof item.line !== 'number' || !Number.isSafeInteger(item.line) || item.line <= 0)) {
      throw new Error(`findings[${idx}].line 必须为正整数`);
    }
    if (item.suggestion !== undefined && typeof item.suggestion !== 'string') {
      throw new Error(`findings[${idx}].suggestion 必须为字符串`);
    }
    const normalized: ReviewFinding = {
      severity: item.severity as ReviewFindingSeverity,
      file: item.file.trim(),
      title: item.title.trim(),
      detail: item.detail.trim(),
      ...(item.line !== undefined ? { line: item.line } : {}),
      ...(item.suggestion !== undefined && item.suggestion.trim() ? { suggestion: item.suggestion.trim() } : {}),
    };
    return Object.freeze(normalized);
  });

  if (!Array.isArray(value.missing_verifications)) {
    throw new Error('missing_verifications 必须是数组');
  }
  const missingVerifications = value.missing_verifications.map((item, idx) => {
    if (typeof item !== 'string' || item.trim().length === 0) {
      throw new Error(`missing_verifications[${idx}] 必须为非空字符串`);
    }
    return item.trim();
  });

  const blockerCount = findings.filter((f) => f.severity === 'blocker').length;
  if (value.verdict === 'approve' && blockerCount > 0) {
    throw new Error(`审查结论为 approve 时严禁存在 blocker 发现项（当前发现 ${blockerCount} 项）`);
  }

  return Object.freeze({
    verdict: value.verdict as ReviewVerdict,
    summary: value.summary.trim(),
    findings: Object.freeze(findings),
    missing_verifications: Object.freeze(missingVerifications),
  });
}

function formatMarker(digest: string): string {
  return `<!-- yantai:auto-review-digest sha256="${digest}" -->`;
}

export function buildSubmittedReviewResult(input: SubmittedReviewInput): SubmittedReviewResult {
  const review = validateStructuredReview(input.review);
  const ruleNotes = runRuleReview(input.files ?? []);
  const passed = review.verdict === 'approve';
  const checkConclusion: 'success' | 'failure' = passed ? 'success' : 'failure';
  const checkTitle = passed ? '本地审查结论：通过' : '本地审查结论：不通过';
  const verdictText = passed ? '通过' : '不通过';

  const digest = sha256Hex(
    JSON.stringify({
      headSha: input.headSha,
      verdict: review.verdict,
      summary: review.summary,
      findings: review.findings,
      missing_verifications: review.missing_verifications,
    })
  );

  const marker = formatMarker(digest);
  const modelText = input.model?.trim() ? ` / \`${input.model.trim()}\`` : '';
  const lines: string[] = [
    `## 本地独立审查报告（结论：${verdictText}）`,
    '',
    `- 审查来源：\`${input.reviewer}\`${modelText}（Ed25519 签名验证通过）`,
    `- 绑定提交：\`${input.headSha}\``,
    `- 总体结论：${review.summary}`,
    '',
  ];

  if (ruleNotes.length > 0) {
    lines.push('### 前置规则提示', '');
    for (const note of ruleNotes) lines.push(`- ${note}`);
    lines.push('');
  }

  lines.push('### 发现项', '');
  if (review.findings.length === 0) {
    lines.push('- 未发现需要额外提示的代码或治理问题。');
  } else {
    for (const finding of review.findings) {
      const loc = finding.line ? `${finding.file}:${finding.line}` : finding.file;
      lines.push(`- **[${finding.severity}]** \`${loc}\` — ${finding.title}：${finding.detail}`);
      if (finding.suggestion) lines.push(`  - 建议：${finding.suggestion}`);
    }
  }
  lines.push('');

  lines.push('### 未覆盖验证与审查边界', '');
  if (review.missing_verifications.length === 0) {
    lines.push('- 无。');
  } else {
    for (const item of review.missing_verifications) lines.push(`- ${item}`);
  }
  lines.push('', marker);

  const blockerCount = review.findings.filter((f) => f.severity === 'blocker').length;
  const checkSummary = [
    `本地审查结论：${verdictText}（来源 ${input.reviewer}${input.model?.trim() ? ` / ${input.model.trim()}` : ''}，发现 ${review.findings.length} 项，其中阻断 ${blockerCount} 项）。`,
    review.summary,
    marker,
  ].join('\n');

  return Object.freeze({
    passed,
    checkConclusion,
    checkTitle,
    digest,
    review,
    ruleNotes,
    reviewBody: lines.join('\n'),
    checkSummary,
  });
}
