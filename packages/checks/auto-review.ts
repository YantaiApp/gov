// 可热切换的自动化与 AI PR 审查引擎（yantai/auto-review）。
// 仅依赖 ../core/index.ts 与标准 Web API，不导入任何 node:* 模块，可在 Cloudflare Workers 直接运行。
import { BRAND, sha256Hex } from '../core/index.ts';

export type AiProtocol = 'openai' | 'anthropic';

export type AiProviderConfig = Readonly<{
  provider: string;
  protocol: AiProtocol;
  baseUrl: string;
  model: string;
  timeoutMs: number;
  apiKey: string;
}>;

export type AiReviewConfig = Readonly<{
  primary: AiProviderConfig;
  fallback: AiProviderConfig | null;
}>;

export type AiReviewEnv = Readonly<Record<string, string | undefined>>;

export type ReviewDiffFile = Readonly<{
  filename: string;
  status: string;
  patch?: string | null;
  additions?: number;
  deletions?: number;
}>;

export type DiffBudgetOptions = Readonly<{
  maxTotalChars?: number;
  maxFileChars?: number;
}>;

export type PreparedDiffContext = Readonly<{
  diffText: string;
  includedFiles: readonly string[];
  truncatedFiles: readonly string[];
  unreviewedFiles: readonly string[];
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

export type ReviewVerdict = 'approve' | 'comment' | 'request_changes';

export type StructuredAiReview = Readonly<{
  verdict: ReviewVerdict;
  summary: string;
  findings: readonly ReviewFinding[];
  missing_verifications: readonly string[];
}>;

export type AutoReviewInput = Readonly<{
  repository: string;
  prNumber: number;
  prTitle: string;
  prBody: string;
  headSha: string;
  issueTitle?: string | null;
  issueBody?: string | null;
  files: readonly ReviewDiffFile[];
  diffBudget?: DiffBudgetOptions;
}>;

export type AutoReviewResult =
  | Readonly<{
      ok: true;
      checkConclusion: 'success';
      providerUsed: string;
      modelUsed: string;
      protocolUsed: AiProtocol;
      usedFallback: boolean;
      repairAttempts: number;
      digest: string;
      review: StructuredAiReview;
      ruleNotes: readonly string[];
      includedFiles: readonly string[];
      truncatedFiles: readonly string[];
      unreviewedFiles: readonly string[];
      reviewBody: string;
      checkSummary: string;
    }>
  | Readonly<{
      ok: false;
      checkConclusion: 'failure';
      errorCode: 'config-error' | 'timeout' | 'network-error' | 'http-error' | 'invalid-json' | 'schema-error';
      errorMessage: string;
      attemptedProviders: readonly string[];
      ruleNotes: readonly string[];
      includedFiles: readonly string[];
      truncatedFiles: readonly string[];
      unreviewedFiles: readonly string[];
      checkSummary: string;
    }>;

export type AutoReviewOptions = Readonly<{
  fetchImpl?: typeof fetch;
}>;

const DEFAULT_PROVIDER = 'stepfun';
const DEFAULT_PROTOCOL: AiProtocol = 'openai';
const DEFAULT_TIMEOUT_MS = 45_000;
const MIN_TIMEOUT_MS = 10;
const MAX_TIMEOUT_MS = 180_000;
const DEFAULT_MAX_TOTAL_CHARS = 48_000;
const DEFAULT_MAX_FILE_CHARS = 8_000;
const ANTHROPIC_VERSION = '2023-06-01';
const HAN_RE = /\p{Script=Han}/u;
const VERDICT_SET = new Set<string>(['approve', 'comment', 'request_changes']);
const SEVERITY_SET = new Set<string>(['blocker', 'warning', 'suggestion']);
const TEST_FILE_RE = /(?:^|\/)(?:test\.[^/]+|[^/]+\.test\.[^/]+|__tests__\/.+)$/i;
const SOURCE_FILE_RE = /^(?:packages|services|src)\/.+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs)$/i;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function parseProtocol(raw: string | undefined, label: string): AiProtocol {
  if (!raw || raw.trim() === '') return DEFAULT_PROTOCOL;
  const lower = raw.trim().toLowerCase();
  if (lower === 'openai' || lower === 'anthropic') return lower;
  throw new Error(`${label} 不受支持：${raw}，仅允许 openai 或 anthropic`);
}

function parseTimeoutMs(raw: string | undefined, label: string): number {
  if (!raw || raw.trim() === '') return DEFAULT_TIMEOUT_MS;
  const num = Number(raw.trim());
  if (!Number.isSafeInteger(num) || num < MIN_TIMEOUT_MS || num > MAX_TIMEOUT_MS) {
    throw new Error(`${label} 须为 ${MIN_TIMEOUT_MS} 至 ${MAX_TIMEOUT_MS} 之间的整数毫秒值`);
  }
  return num;
}

function normalizeBaseUrl(raw: string | undefined, label: string): string {
  const trimmed = (raw ?? '').trim().replace(/\/+$/, '');
  if (!trimmed) {
    throw new Error(`缺少必填环境变量 ${label}`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${label} 不是合法 URL`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`${label} 仅支持 http 或 https 协议`);
  }
  return trimmed;
}

function loadProviderConfig(env: AiReviewEnv, prefix: string, defaultModel: string): AiProviderConfig {
  const provider = (env[`${prefix}_PROVIDER`] ?? DEFAULT_PROVIDER).trim() || DEFAULT_PROVIDER;
  const protocol = parseProtocol(env[`${prefix}_PROTOCOL`], `${prefix}_PROTOCOL`);
  const baseUrl = normalizeBaseUrl(env[`${prefix}_BASE_URL`], `${prefix}_BASE_URL`);
  const model = (env[`${prefix}_MODEL`] ?? defaultModel).trim() || defaultModel;
  const timeoutMs = parseTimeoutMs(env[`${prefix}_TIMEOUT_MS`], `${prefix}_TIMEOUT_MS`);
  const apiKey = (env[`${prefix}_API_KEY`] ?? '').trim();
  if (!apiKey) {
    throw new Error(`缺少必填环境变量 ${prefix}_API_KEY`);
  }
  return Object.freeze({ provider, protocol, baseUrl, model, timeoutMs, apiKey });
}

export function loadAiReviewConfig(env: AiReviewEnv): AiReviewConfig {
  const primary = loadProviderConfig(env, 'AI', BRAND.defaultAiModel);
  const fallbackVars = [
    env.AI_FALLBACK_PROVIDER,
    env.AI_FALLBACK_PROTOCOL,
    env.AI_FALLBACK_BASE_URL,
    env.AI_FALLBACK_MODEL,
    env.AI_FALLBACK_TIMEOUT_MS,
    env.AI_FALLBACK_API_KEY,
  ];
  const hasFallback = fallbackVars.some((v) => typeof v === 'string' && v.trim().length > 0);
  const fallback = hasFallback ? loadProviderConfig(env, 'AI_FALLBACK', BRAND.defaultAiModel) : null;
  return Object.freeze({ primary, fallback });
}

export function prepareDiffContext(
  files: readonly ReviewDiffFile[],
  options: DiffBudgetOptions = {}
): PreparedDiffContext {
  const maxTotalChars = options.maxTotalChars ?? DEFAULT_MAX_TOTAL_CHARS;
  const maxFileChars = options.maxFileChars ?? DEFAULT_MAX_FILE_CHARS;
  const blocks: string[] = [];
  const includedFiles: string[] = [];
  const truncatedFiles: string[] = [];
  const unreviewedFiles: string[] = [];
  let remaining = maxTotalChars;

  for (const file of files) {
    const header = `### 文件：${file.filename}（状态：${file.status}）\n`;
    const patch = file.patch ?? '';

    if (!patch) {
      if (file.status === 'removed') {
        if (header.length <= remaining) {
          blocks.push(`${header}（文件已删除，无正文差异）\n`);
          remaining -= header.length + 16;
          includedFiles.push(file.filename);
        } else {
          unreviewedFiles.push(file.filename);
        }
      } else {
        unreviewedFiles.push(file.filename);
      }
      continue;
    }

    if (remaining <= header.length + 20) {
      unreviewedFiles.push(file.filename);
      continue;
    }

    const allowance = Math.min(maxFileChars, remaining - header.length);
    if (patch.length > allowance) {
      const snippet = patch.slice(0, Math.max(0, allowance));
      blocks.push(`${header}\`\`\`diff\n${snippet}\n\`\`\`\n（注：差异超出预算，仅展示前 ${snippet.length} 个字符）\n`);
      remaining -= header.length + snippet.length + 40;
      truncatedFiles.push(file.filename);
    } else {
      blocks.push(`${header}\`\`\`diff\n${patch}\n\`\`\`\n`);
      remaining -= header.length + patch.length + 16;
      includedFiles.push(file.filename);
    }
  }

  return Object.freeze({
    diffText: blocks.join('\n'),
    includedFiles: Object.freeze(includedFiles),
    truncatedFiles: Object.freeze(truncatedFiles),
    unreviewedFiles: Object.freeze(unreviewedFiles),
  });
}

export function runRuleReview(input: AutoReviewInput, diffContext: PreparedDiffContext): readonly string[] {
  const notes: string[] = [];
  const hasSourceChange = input.files.some(
    (f) => f.status !== 'removed' && SOURCE_FILE_RE.test(f.filename) && !TEST_FILE_RE.test(f.filename)
  );
  const hasTestChange = input.files.some((f) => TEST_FILE_RE.test(f.filename));
  if (hasSourceChange && !hasTestChange) {
    notes.push('本次变更修改了源码文件，但未附带对应测试文件改动，请人工核对验证覆盖情况。');
  }
  if (input.files.some((f) => f.filename.startsWith('.github/workflows/'))) {
    notes.push('本次变更涉及 GitHub Actions 工作流文件，请确认全部外部 Action 已锁定 40 位提交 SHA 且权限最小化。');
  }
  if (input.files.some((f) => f.filename.startsWith(`${BRAND.extDir}/`))) {
    notes.push(`本次变更修改了扩展配置目录 ${BRAND.extDir}/，请确认符合组织扩展 Schema 与命名规范。`);
  }
  if (diffContext.truncatedFiles.length > 0) {
    notes.push(`以下文件差异超出单文件或总预算已截断，未覆盖完整内容：${diffContext.truncatedFiles.join('、')}。`);
  }
  if (diffContext.unreviewedFiles.length > 0) {
    notes.push(`以下文件因缺少差异文本或超出总预算未进入本次 AI 审查：${diffContext.unreviewedFiles.join('、')}。`);
  }
  return Object.freeze(notes);
}

const SYSTEM_PROMPT = [
  '你是 YantaiApp 的自动化代码审查员，必须以事实为依据，严禁编造未读取到的文件或测试结果。',
  '只有在当前提供的 diff、PR 说明或关联 Issue 中存在直接证据时，才允许输出 blocker 或 warning；',
  '严禁对未读取到的源码实现、仓库配置或 GitHub 平台权限行为做出未经证实的猜测并写入 blocker 或 warning，凡无法直接证实的疑点只能写入 missing_verifications。',
  '所有输出文本必须使用自然、准确的中文完整句子，不写电报体、不自造词。',
  '只输出一个合法 JSON 对象，不要包含 Markdown 代码围栏或额外说明。',
  'JSON 结构必须严格为：',
  '{',
  '  "verdict": "approve" | "comment" | "request_changes",',
  '  "summary": "简明中文总体审查结论",',
  '  "findings": [',
  '    {',
  '      "severity": "blocker" | "warning" | "suggestion",',
  '      "file": "相对文件路径",',
  '      "line": 1,',
  '      "title": "问题标题",',
  '      "detail": "客观说明与依据",',
  '      "suggestion": "可选改进建议"',
  '    }',
  '  ],',
  '  "missing_verifications": ["未覆盖的验证项或未审查文件"]',
  '}',
].join('\n');

function buildUserPrompt(input: AutoReviewInput, diffContext: PreparedDiffContext, ruleNotes: readonly string[]): string {
  const parts = [
    `仓库：${input.repository}`,
    `PR：#${input.prNumber} ${input.prTitle}`,
    `提交：${input.headSha}`,
    `PR 说明：\n${input.prBody || '（空）'}`,
  ];
  if (input.issueTitle || input.issueBody) {
    parts.push(`关联主 Issue：${input.issueTitle ?? ''}\n${input.issueBody ?? ''}`);
  }
  if (ruleNotes.length > 0) {
    parts.push(`前置规则审查提示：\n${ruleNotes.map((n) => `- ${n}`).join('\n')}`);
  }
  if (diffContext.unreviewedFiles.length > 0 || diffContext.truncatedFiles.length > 0) {
    parts.push(
      `预算说明：已截断文件 ${diffContext.truncatedFiles.join('、') || '无'}；未审查文件 ${diffContext.unreviewedFiles.join('、') || '无'}。请如实写入 missing_verifications，切勿猜测未读取内容。`
    );
  }
  parts.push(`代码差异：\n${diffContext.diffText || '（无可读取差异）'}`);
  return parts.join('\n\n');
}

function buildRepairPrompt(originalText: string, schemaError: string): string {
  const snippet = originalText.slice(0, 2000);
  return [
    `你上一条输出未能通过严格 JSON Schema 校验：${schemaError}`,
    '请仅返回修正后的单个合法中文 JSON 对象，不要附加任何解释或 Markdown 围栏。',
    `上一条原始输出片段：\n${snippet}`,
  ].join('\n\n');
}

function parseJsonObjectFromText(rawText: string): unknown {
  const trimmed = rawText.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  return JSON.parse(candidate);
}

function validateReviewSchema(value: unknown): StructuredAiReview {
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
    throw new Error('verdict 必须是 approve、comment 或 request_changes');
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
  const findings: ReviewFinding[] = value.findings.map((item, idx) => {
    if (!isRecord(item)) {
      throw new Error(`findings[${idx}] 必须是对象`);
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

  return Object.freeze({
    verdict: value.verdict as ReviewVerdict,
    summary: value.summary.trim(),
    findings: Object.freeze(findings),
    missing_verifications: Object.freeze(missingVerifications),
  });
}

function sanitizeErrorMessage(message: string, apiKey: string): string {
  if (!apiKey) return message;
  return message.split(apiKey).join('***');
}

class ProviderCallError extends Error {
  readonly code: 'timeout' | 'network-error' | 'http-error';

  constructor(code: 'timeout' | 'network-error' | 'http-error', message: string) {
    super(message);
    this.name = 'ProviderCallError';
    this.code = code;
  }
}

async function callProvider(
  cfg: AiProviderConfig,
  userPrompt: string,
  fetchImpl: typeof fetch
): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), cfg.timeoutMs);
  const url = cfg.protocol === 'anthropic'
    ? `${cfg.baseUrl}/messages`
    : `${cfg.baseUrl}/chat/completions`;
  const headers: Record<string, string> =
    cfg.protocol === 'anthropic'
      ? {
          'content-type': 'application/json',
          'x-api-key': cfg.apiKey,
          'anthropic-version': ANTHROPIC_VERSION,
        }
      : {
          'content-type': 'application/json',
          authorization: `Bearer ${cfg.apiKey}`,
        };
  const body =
    cfg.protocol === 'anthropic'
      ? {
          model: cfg.model,
          max_tokens: 4096,
          temperature: 0,
          system: SYSTEM_PROMPT,
          messages: [{ role: 'user', content: userPrompt }],
        }
      : {
          model: cfg.model,
          temperature: 0,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            { role: 'user', content: userPrompt },
          ],
        };

  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (error) {
    clearTimeout(timer);
    if (error instanceof Error && error.name === 'AbortError') {
      throw new ProviderCallError('timeout', `供应商 ${cfg.provider}（${cfg.model}）请求超时（${cfg.timeoutMs}ms）`);
    }
    const detail = error instanceof Error ? sanitizeErrorMessage(error.message, cfg.apiKey) : '未知网络异常';
    throw new ProviderCallError('network-error', `供应商 ${cfg.provider}（${cfg.model}）网络请求失败：${detail}`);
  }
  clearTimeout(timer);

  if (!response.ok) {
    throw new ProviderCallError(
      'http-error',
      `供应商 ${cfg.provider}（${cfg.model}）返回 HTTP ${response.status}`
    );
  }

  let data: unknown;
  try {
    data = await response.json();
  } catch {
    throw new ProviderCallError('http-error', `供应商 ${cfg.provider}（${cfg.model}）响应体不是合法 JSON`);
  }

  if (cfg.protocol === 'anthropic') {
    const content = isRecord(data) && Array.isArray(data.content) ? data.content : [];
    const textParts = content
      .filter((part) => isRecord(part) && part.type === 'text' && typeof part.text === 'string')
      .map((part) => (part as { text: string }).text);
    return textParts.join('\n');
  }

  const choices = isRecord(data) && Array.isArray(data.choices) ? data.choices : [];
  const first = choices[0];
  const content = isRecord(first) && isRecord(first.message) ? first.message.content : null;
  if (typeof content !== 'string') {
    throw new ProviderCallError('http-error', `供应商 ${cfg.provider}（${cfg.model}）响应缺少 choices[0].message.content`);
  }
  return content;
}

function mergeMissingVerifications(
  aiItems: readonly string[],
  diffContext: PreparedDiffContext
): readonly string[] {
  const out: string[] = [];
  const add = (text: string) => {
    const clean = text.trim();
    if (clean && !out.includes(clean)) out.push(clean);
  };
  for (const item of aiItems) add(item);
  for (const file of diffContext.truncatedFiles) add(`文件差异已按预算截断，未完整审查：${file}`);
  for (const file of diffContext.unreviewedFiles) add(`文件未进入本次 AI 审查：${file}`);
  return Object.freeze(out);
}

function formatMarker(digest: string): string {
  return `<!-- yantai:auto-review-digest sha256="${digest}" -->`;
}

function formatMarkdownReport(
  review: StructuredAiReview,
  ruleNotes: readonly string[],
  digest: string,
  meta: { provider: string; model: string; protocol: AiProtocol; usedFallback: boolean }
): { reviewBody: string; checkSummary: string } {
  const marker = formatMarker(digest);
  const verdictText =
    review.verdict === 'approve'
      ? '建议通过'
      : review.verdict === 'request_changes'
        ? '建议修改（策略 B：供人工裁决）'
        : '评论建议';
  const lines: string[] = [
    `## 自动化与 AI PR 审查报告（${verdictText}）`,
    '',
    `- 审查模型：\`${meta.provider}\` / \`${meta.model}\`（协议 \`${meta.protocol}\`${meta.usedFallback ? '，已切换备用供应商' : ''}）`,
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

  lines.push('### 未覆盖验证与未审查范围', '');
  if (review.missing_verifications.length === 0) {
    lines.push('- 无。');
  } else {
    for (const item of review.missing_verifications) lines.push(`- ${item}`);
  }
  lines.push('', marker);

  const blockerCount = review.findings.filter((f) => f.severity === 'blocker').length;
  const checkSummary = [
    `审查完成（模型 ${meta.model}，结论：${verdictText}，发现 ${review.findings.length} 项，其中阻断建议 ${blockerCount} 项）。`,
    review.summary,
    marker,
  ].join('\n');

  return { reviewBody: lines.join('\n'), checkSummary };
}

async function runSingleProvider(
  cfg: AiProviderConfig,
  userPrompt: string,
  fetchImpl: typeof fetch
): Promise<{
  ok: true;
  review: StructuredAiReview;
  repairAttempts: number;
} | {
  ok: false;
  errorCode: 'timeout' | 'network-error' | 'http-error' | 'invalid-json' | 'schema-error';
  errorMessage: string;
}> {
  let rawText: string;
  try {
    rawText = await callProvider(cfg, userPrompt, fetchImpl);
  } catch (error) {
    if (error instanceof ProviderCallError) {
      return { ok: false, errorCode: error.code, errorMessage: error.message };
    }
    const detail = error instanceof Error ? sanitizeErrorMessage(error.message, cfg.apiKey) : '未知异常';
    return { ok: false, errorCode: 'network-error', errorMessage: detail };
  }

  let firstError: string;
  let firstCode: 'invalid-json' | 'schema-error';
  try {
    const parsed = parseJsonObjectFromText(rawText);
    return { ok: true, review: validateReviewSchema(parsed), repairAttempts: 0 };
  } catch (error) {
    firstCode = error instanceof SyntaxError ? 'invalid-json' : 'schema-error';
    firstError = error instanceof Error ? error.message : 'JSON Schema 校验失败';
  }

  // 严格限定最多执行 1 次格式修复重试。
  let repairedText: string;
  try {
    repairedText = await callProvider(cfg, buildRepairPrompt(rawText, firstError), fetchImpl);
  } catch (error) {
    if (error instanceof ProviderCallError) {
      return { ok: false, errorCode: error.code, errorMessage: `格式修复重试失败：${error.message}` };
    }
    const detail = error instanceof Error ? sanitizeErrorMessage(error.message, cfg.apiKey) : '未知异常';
    return { ok: false, errorCode: 'network-error', errorMessage: `格式修复重试失败：${detail}` };
  }

  try {
    const parsed = parseJsonObjectFromText(repairedText);
    return { ok: true, review: validateReviewSchema(parsed), repairAttempts: 1 };
  } catch (error) {
    const retryCode = error instanceof SyntaxError ? 'invalid-json' : 'schema-error';
    const retryMsg = error instanceof Error ? error.message : 'JSON Schema 校验失败';
    return {
      ok: false,
      errorCode: retryCode,
      errorMessage: `供应商 ${cfg.provider}（${cfg.model}）在 1 次格式修复重试后仍未返回合法 JSON（${firstCode}: ${firstError}；重试: ${retryMsg}）`,
    };
  }
}

export async function runAutoReview(
  input: AutoReviewInput,
  env: AiReviewEnv,
  options: AutoReviewOptions = {}
): Promise<AutoReviewResult> {
  const diffContext = prepareDiffContext(input.files, input.diffBudget);
  const ruleNotes = runRuleReview(input, diffContext);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  let config: AiReviewConfig;
  try {
    config = loadAiReviewConfig(env);
  } catch (error) {
    const msg = error instanceof Error ? error.message : 'AI 审查配置无效';
    return Object.freeze({
      ok: false,
      checkConclusion: 'failure',
      errorCode: 'config-error',
      errorMessage: msg,
      attemptedProviders: Object.freeze([]),
      ruleNotes,
      includedFiles: diffContext.includedFiles,
      truncatedFiles: diffContext.truncatedFiles,
      unreviewedFiles: diffContext.unreviewedFiles,
      checkSummary: `前置审查未完成：${msg}`,
    });
  }

  const userPrompt = buildUserPrompt(input, diffContext, ruleNotes);
  const attemptedProviders: string[] = [config.primary.provider];
  const candidates: Array<{ cfg: AiProviderConfig; usedFallback: boolean }> = [
    { cfg: config.primary, usedFallback: false },
  ];
  if (config.fallback) {
    candidates.push({ cfg: config.fallback, usedFallback: true });
  }

  let lastFailure: {
    errorCode: 'timeout' | 'network-error' | 'http-error' | 'invalid-json' | 'schema-error';
    errorMessage: string;
  } | null = null;

  for (const candidate of candidates) {
    if (candidate.usedFallback) attemptedProviders.push(candidate.cfg.provider);
    const attempt = await runSingleProvider(candidate.cfg, userPrompt, fetchImpl);
    if (!attempt.ok) {
      lastFailure = { errorCode: attempt.errorCode, errorMessage: attempt.errorMessage };
      continue;
    }

    const mergedReview: StructuredAiReview = Object.freeze({
      verdict: attempt.review.verdict,
      summary: attempt.review.summary,
      findings: attempt.review.findings,
      missing_verifications: mergeMissingVerifications(attempt.review.missing_verifications, diffContext),
    });

    const digest = sha256Hex(
      JSON.stringify({
        headSha: input.headSha,
        verdict: mergedReview.verdict,
        summary: mergedReview.summary,
        findings: mergedReview.findings,
        missing_verifications: mergedReview.missing_verifications,
      })
    );

    const { reviewBody, checkSummary } = formatMarkdownReport(mergedReview, ruleNotes, digest, {
      provider: candidate.cfg.provider,
      model: candidate.cfg.model,
      protocol: candidate.cfg.protocol,
      usedFallback: candidate.usedFallback,
    });

    // 策略 B：只要审查运行完成并产出合法结构化中文报告，即使包含 blocker 也放行至人工确认阶段。
    return Object.freeze({
      ok: true,
      checkConclusion: 'success',
      providerUsed: candidate.cfg.provider,
      modelUsed: candidate.cfg.model,
      protocolUsed: candidate.cfg.protocol,
      usedFallback: candidate.usedFallback,
      repairAttempts: attempt.repairAttempts,
      digest,
      review: mergedReview,
      ruleNotes,
      includedFiles: diffContext.includedFiles,
      truncatedFiles: diffContext.truncatedFiles,
      unreviewedFiles: diffContext.unreviewedFiles,
      reviewBody,
      checkSummary,
    });
  }

  const finalError = lastFailure ?? {
    errorCode: 'network-error' as const,
    errorMessage: '未获得有效审查响应',
  };
  return Object.freeze({
    ok: false,
    checkConclusion: 'failure',
    errorCode: finalError.errorCode,
    errorMessage: finalError.errorMessage,
    attemptedProviders: Object.freeze(attemptedProviders),
    ruleNotes,
    includedFiles: diffContext.includedFiles,
    truncatedFiles: diffContext.truncatedFiles,
    unreviewedFiles: diffContext.unreviewedFiles,
    checkSummary: `前置审查未完成，已阻断推送人工确认：${finalError.errorMessage}`,
  });
}
