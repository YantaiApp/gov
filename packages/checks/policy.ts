// 确定性策略校验：AI 署名拦截、Unicode 同形字归一化、Conventional Commits 中文摘要、
// PR 主引用解析与关闭指令防泄漏。本模块不导入任何 node:* 依赖，可在 Cloudflare Workers 直接运行。
import { BRAND } from '../core/index.ts';

export type AiAttributionInput = Readonly<{
  authorName?: string | null;
  authorEmail?: string | null;
  authorLogin?: string | null;
  committerName?: string | null;
  committerEmail?: string | null;
  committerLogin?: string | null;
  text?: string | null;
}>;

export type AiAttributionViolation = Readonly<{
  source: 'author' | 'committer' | 'text';
  line?: string;
  reason: string;
}>;

export type CommitMessageValidation = Readonly<{
  ok: boolean;
  reasons: readonly string[];
  exemptEnglish: boolean;
}>;

export type PrimaryIssueReference = Readonly<{
  mode: 'Refs' | 'Closes';
  owner: string;
  repo: string;
  number: number;
  raw: string;
}>;

export type PrIssueReferencesResult = Readonly<{
  ok: boolean;
  primary: PrimaryIssueReference | null;
  reasons: readonly string[];
}>;

const CONVENTIONAL_RE = /^(?:feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(?:\([^()\r\n]+\))?!?: \S/;
const HAN_RE = /\p{Script=Han}/u;
const CLOSE_CMD_RE = /(?:^|[\s(,;：:])(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+(?:[a-z0-9_.-]+\/[a-z0-9_.-]+)?#\d+\b/i;
const PRIMARY_REF_RE = /^(Refs|Closes)\s+(?:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+))?#([1-9]\d*)$/;
const FENCE_RE = /^\s*(`{3,}|~{3,})/;

const FORBIDDEN_AI_RE =
  /\b(?:claude|anthropic|copilot|codex|chatgpt|openai|gemini|cursor|windsurf|devin|aider|cody|codeium|tabnine)\b|noreply@anthropic|noreply@openai/i;
const AI_BOT_LOGIN_RE =
  /^(?:claude|anthropic|copilot|copilot-swe-agent|codex|chatgpt|openai|gemini|gemini-code-assist|cursor|windsurf|devin|devin-ai-integration|aider|cody|codeium|tabnine)(?:[-_a-z0-9]*)?\[bot\]$/i;
const TRAILER_RE = /^\s*(?:co-?authored[- ]by|author|committer|generated|signed-off-by|reviewed-by|helped-by|🤖)/i;
const GENERATED_LINE_RE = /^\s*(?:generated|created|built|authored|written|powered)\s+(?:with|by|using)\s+/i;

const HOMOGLYPHS: Readonly<Record<string, string>> = Object.freeze({
  А: 'A', а: 'a', В: 'B', в: 'b', Е: 'E', е: 'e', К: 'K', к: 'k', М: 'M', м: 'm',
  Н: 'H', н: 'h', О: 'O', о: 'o', Р: 'P', р: 'p', С: 'C', с: 'c', Т: 'T', т: 't',
  Х: 'X', х: 'x', І: 'I', і: 'i', Ӏ: 'L', ӏ: 'l', Ԁ: 'D', ԁ: 'd', Һ: 'H', һ: 'h',
  Α: 'A', α: 'a', Β: 'B', β: 'b', Ε: 'E', ε: 'e', Η: 'H', η: 'h', Ι: 'I', ι: 'i',
  Κ: 'K', κ: 'k', Μ: 'M', μ: 'm', Ν: 'N', ν: 'n', Ο: 'O', ο: 'o', Ρ: 'P', ρ: 'p',
  Τ: 'T', τ: 't', Υ: 'Y', υ: 'u', Χ: 'X', χ: 'x', Ϲ: 'C', ϲ: 'c', ᴀ: 'a', ᴄ: 'c',
  ᴅ: 'd', ᴇ: 'e', ʜ: 'h', ɪ: 'i', ʟ: 'l', ɴ: 'n', ᴏ: 'o', ᴘ: 'p', ʀ: 'r', ᴛ: 't',
  ᴜ: 'u', ı: 'i', ȷ: 'j', ѕ: 's', Ѕ: 'S', у: 'y', У: 'Y', ј: 'j', Ј: 'J',
  а́: 'a',
});

export function normalizeForPolicy(text: string): string {
  return text
    .normalize('NFKC')
    .normalize('NFD')
    .replace(/[\p{Cf}\p{Mn}\p{Me}\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u115F\u1160\u3164\uFFA0\u2800]/gu, '')
    .replace(/[\s\S]/gu, (ch) => (Object.hasOwn(HOMOGLYPHS, ch) ? HOMOGLYPHS[ch] : ch));
}

export function isEnglishCommitExemptBot(login: string | null | undefined): boolean {
  if (!login) return false;
  const lower = login.trim().toLowerCase();
  return BRAND.englishCommitExemptBots.some((bot) => bot.toLowerCase() === lower);
}

export function isWriterBot(login: string | null | undefined): boolean {
  if (!login) return false;
  return login.trim().toLowerCase() === `${BRAND.appSlugs.writer}[bot]`.toLowerCase();
}

function isBotLogin(login: string | null | undefined): boolean {
  return typeof login === 'string' && /\[bot\]$/i.test(login.trim());
}

function checkIdentity(
  source: 'author' | 'committer',
  name: string | null | undefined,
  email: string | null | undefined,
  login: string | null | undefined,
  violations: AiAttributionViolation[]
): void {
  const normLogin = login ? normalizeForPolicy(login.trim()) : '';
  const normName = name ? normalizeForPolicy(name.trim()) : '';
  const normEmail = email ? normalizeForPolicy(email.trim()) : '';

  if (isBotLogin(normLogin)) {
    if (AI_BOT_LOGIN_RE.test(normLogin) || FORBIDDEN_AI_RE.test(normName) || FORBIDDEN_AI_RE.test(normEmail)) {
      violations.push({
        source,
        reason: `${source === 'author' ? '提交作者' : '提交者'}机器人身份命中禁止的 AI 工具标识：${login ?? name ?? email}`,
      });
    }
    return;
  }

  const combined = [normName, normEmail, normLogin].filter(Boolean).join(' ');
  if (combined && FORBIDDEN_AI_RE.test(combined)) {
    violations.push({
      source,
      reason: `${source === 'author' ? '提交作者' : '提交者'}身份命中禁止的 AI 工具标识`,
    });
  }
}

export function detectAiAttribution(input: AiAttributionInput): readonly AiAttributionViolation[] {
  const violations: AiAttributionViolation[] = [];
  checkIdentity('author', input.authorName, input.authorEmail, input.authorLogin, violations);
  checkIdentity('committer', input.committerName, input.committerEmail, input.committerLogin, violations);

  if (typeof input.text === 'string' && input.text.length > 0) {
    const lines = input.text.replace(/\r\n/g, '\n').split('\n');
    for (const rawLine of lines) {
      const normalized = normalizeForPolicy(rawLine);
      const isAttributionLine = TRAILER_RE.test(normalized) || GENERATED_LINE_RE.test(normalized);
      if (isAttributionLine && FORBIDDEN_AI_RE.test(normalized)) {
        violations.push({
          source: 'text',
          line: rawLine.trim().slice(0, 120),
          reason: '检测到禁止的 AI 工具署名或自动生成尾注',
        });
      }
    }
  }

  return Object.freeze(violations);
}

export function validateCommitMessage(
  message: string,
  authorLogin?: string | null
): CommitMessageValidation {
  const reasons: string[] = [];
  const exemptEnglish = isEnglishCommitExemptBot(authorLogin);
  const normalizedRaw = (message ?? '').replace(/\r\n/g, '\n');
  const lines = normalizedRaw.split('\n');
  const firstLine = lines.find((line) => line.trim().length > 0) ?? '';

  if (!CONVENTIONAL_RE.test(firstLine)) {
    reasons.push('提交首行须遵循 Conventional Commits 格式（例如 feat(checks): 新增检查规则）');
  } else if (!exemptEnglish) {
    const subject = firstLine.replace(/^[^:]+:\s*/, '');
    if (!HAN_RE.test(subject)) {
      reasons.push('提交摘要须使用中文描述（白名单合法 GitHub App 可豁免英文提交）');
    }
  }

  for (const line of lines) {
    const normalizedLine = normalizeForPolicy(line);
    if (CLOSE_CMD_RE.test(normalizedLine)) {
      reasons.push('提交说明禁止包含 Closes/Fixes/Resolves #N 等关闭指令，关闭指令只能写在最终 PR 正文主引用行');
      break;
    }
  }

  return Object.freeze({
    ok: reasons.length === 0,
    reasons: Object.freeze(reasons),
    exemptEnglish,
  });
}

function stripFencedCodeBlocks(body: string): string[] {
  const out: string[] = [];
  let fenceChar: string | null = null;
  let fenceLen = 0;

  for (const rawLine of body.replace(/\r\n/g, '\n').split('\n')) {
    const match = FENCE_RE.exec(rawLine);
    if (fenceChar === null) {
      if (match) {
        fenceChar = match[1][0];
        fenceLen = match[1].length;
        continue;
      }
      out.push(rawLine);
    } else if (match && match[1][0] === fenceChar && match[1].length >= fenceLen && rawLine.trim().length === match[1].length) {
      fenceChar = null;
      fenceLen = 0;
    }
  }
  return out;
}

export function parsePrIssueReferences(
  title: string,
  body: string,
  defaultOwner: string,
  defaultRepo: string
): PrIssueReferencesResult {
  const reasons: string[] = [];
  const normalizedTitle = normalizeForPolicy(title ?? '');
  if (CLOSE_CMD_RE.test(normalizedTitle)) {
    reasons.push('PR 标题禁止包含 Closes/Fixes/Resolves #N 等关闭指令');
  }

  const lines = stripFencedCodeBlocks(body ?? '');
  const primaryMatches: PrimaryIssueReference[] = [];
  let strayCloseFound = false;

  for (const rawLine of lines) {
    const trimmed = normalizeForPolicy(rawLine).trim();
    const match = PRIMARY_REF_RE.exec(trimmed);
    if (match) {
      const mode = match[1] as 'Refs' | 'Closes';
      const refOwner = match[2] ?? defaultOwner;
      const refRepo = match[3] ?? defaultRepo;
      const num = Number(match[4]);
      if (refOwner.toLowerCase() !== BRAND.orgName.toLowerCase()) {
        reasons.push(`主引用不允许跨组织指向 ${refOwner}/${refRepo}#${num}`);
        continue;
      }
      primaryMatches.push(
        Object.freeze({
          mode,
          owner: BRAND.orgName,
          repo: refRepo,
          number: num,
          raw: trimmed,
        })
      );
      continue;
    }

    if (CLOSE_CMD_RE.test(trimmed)) {
      strayCloseFound = true;
    }
  }

  if (strayCloseFound) {
    reasons.push('PR 正文除唯一独立主引用行外，其余位置禁止包含关闭指令');
  }

  if (primaryMatches.length === 0) {
    reasons.push('PR 正文必须恰好包含一条独立主引用行（例如 Refs #12 或 Closes #12）');
    return Object.freeze({ ok: false, primary: null, reasons: Object.freeze(reasons) });
  }
  if (primaryMatches.length > 1) {
    reasons.push(`PR 正文检测到 ${primaryMatches.length} 条主引用行，规范要求恰好保留一条`);
    return Object.freeze({ ok: false, primary: null, reasons: Object.freeze(reasons) });
  }

  return Object.freeze({
    ok: reasons.length === 0,
    primary: primaryMatches[0],
    reasons: Object.freeze(reasons),
  });
}
