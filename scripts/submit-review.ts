#!/usr/bin/env node
// 本地独立 PR 审查 Ed25519 签名提交器（Node.js 24 原生 TypeScript，零第三方依赖）。
// 仅读取本机 0600 Ed25519 PKCS#8 私钥签发明确二值审查结论，严禁打印私钥内容。
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BRAND } from '../packages/core/index.ts';
import {
  validateStructuredReview,
  type ReviewSubmissionPayload,
} from '../packages/checks/index.ts';
import {
  REVIEW_TTL_MAX_SECONDS,
  signReviewSubmission,
} from '../services/security.ts';

const DEFAULT_ENDPOINT = `https://cfworker-yantaiapp.ipzz.net${BRAND.routePrefix}/review-submit`;
const DEFAULT_REVIEWER = 'subagent/review';
const HEAD_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export type ResolveKeyPathOptions = Readonly<{
  cwd?: string;
  env?: Readonly<Record<string, string | undefined>>;
  scriptUrl?: string;
  gitCommonDir?: () => string | null;
}>;

export function resolveDefaultKeyPath(options: ResolveKeyPathOptions = {}): string {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const configDir = env.YANTAI_CONFIG_DIR?.trim();
  if (configDir) {
    return resolve(cwd, configDir, 'review', 'verifier.pkcs8.pem');
  }
  const readCommonDir =
    options.gitCommonDir ??
    (() => {
      try {
        const out = execFileSync('git', ['rev-parse', '--git-common-dir'], {
          cwd,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        }).trim();
        return out || null;
      } catch {
        return null;
      }
    });
  const commonDir = readCommonDir();
  if (commonDir) {
    const mainRepoRoot = dirname(resolve(cwd, commonDir));
    const workspaceRoot = dirname(mainRepoRoot);
    return join(workspaceRoot, '.config', 'review', 'verifier.pkcs8.pem');
  }
  const scriptPath = fileURLToPath(options.scriptUrl ?? import.meta.url);
  return resolve(dirname(scriptPath), '..', '..', '.config', 'review', 'verifier.pkcs8.pem');
}

export type CliArgs = {
  repo: string;
  pr: number;
  reviewPath: string;
  reviewer: string;
  model?: string;
  head?: string;
  keyPath: string;
  endpoint: string;
  dryRun: boolean;
};

export function parseCliArgs(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env
): CliArgs {
  const args: CliArgs = {
    repo: '',
    pr: 0,
    reviewPath: '',
    reviewer: DEFAULT_REVIEWER,
    keyPath: '',
    endpoint: DEFAULT_ENDPOINT,
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--dry-run') {
      args.dryRun = true;
      continue;
    }
    const next = argv[i + 1];
    if (flag === '--repo' && next) {
      args.repo = next.trim();
      i++;
    } else if (flag === '--pr' && next) {
      args.pr = Number(next.trim());
      i++;
    } else if (flag === '--review' && next) {
      args.reviewPath = next.trim();
      i++;
    } else if (flag === '--reviewer' && next) {
      args.reviewer = next.trim();
      i++;
    } else if (flag === '--model' && next) {
      args.model = next.trim();
      i++;
    } else if (flag === '--head' && next) {
      args.head = next.trim();
      i++;
    } else if (flag === '--key' && next) {
      args.keyPath = next.trim();
      i++;
    } else if (flag === '--endpoint' && next) {
      args.endpoint = next.trim();
      i++;
    } else {
      throw new Error(`未知或缺少参数值的选项：${flag}`);
    }
  }
  if (!args.repo || args.repo.includes('/') || args.repo.includes('..')) {
    throw new Error('请通过 --repo 指定合法的目标仓库名（不含组织前缀）');
  }
  if (!Number.isSafeInteger(args.pr) || args.pr <= 0) {
    throw new Error('请通过 --pr 指定正整数 PR 编号');
  }
  if (!args.reviewPath) {
    throw new Error('请通过 --review 指定审查报告 JSON 文件路径（或传 - 从 stdin 读取）');
  }
  if (args.head && !HEAD_SHA_RE.test(args.head)) {
    throw new Error('--head 须为 40 位或 64 位小写十六进制提交 SHA');
  }
  let parsedEndpoint: URL;
  try {
    parsedEndpoint = new URL(args.endpoint);
  } catch {
    throw new Error('--endpoint 不是合法的 URL');
  }
  const isLoopbackHttp =
    parsedEndpoint.protocol === 'http:' &&
    (parsedEndpoint.hostname === 'localhost' ||
      parsedEndpoint.hostname === '127.0.0.1' ||
      parsedEndpoint.hostname === '::1' ||
      parsedEndpoint.hostname === '[::1]');
  if (parsedEndpoint.protocol !== 'https:' && !isLoopbackHttp) {
    throw new Error('--endpoint 须使用 https 协议（仅回环调试地址允许 http）');
  }
  if (!args.keyPath) {
    args.keyPath = resolveDefaultKeyPath({ env });
  }
  return args;
}

export function readPrivateKeySafely(keyPath: string): string {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const fd = openSync(keyPath, flags);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error('签名私钥路径必须是普通文件');
    }
    if (process.platform !== 'win32') {
      if ((stat.mode & 0o177) !== 0) {
        throw new Error('签名私钥权限过宽，须设置为仅本人可读（如 chmod 600）');
      }
      if (typeof process.geteuid === 'function' && stat.uid !== process.geteuid()) {
        throw new Error('签名私钥属主须为当前执行用户');
      }
    }
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

function readReviewJson(reviewPath: string): unknown {
  const raw = reviewPath === '-' ? readFileSync(0, 'utf8') : readFileSync(reviewPath, 'utf8');
  return JSON.parse(raw);
}

function resolveHeadSha(repo: string, pr: number, provided?: string): string {
  if (provided) return provided;
  const out = execFileSync(
    'gh',
    ['api', `repos/${BRAND.orgName}/${repo}/pulls/${pr}`, '--jq', '.head.sha'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
  ).trim();
  if (!HEAD_SHA_RE.test(out)) {
    throw new Error(`无法从 GitHub 获取 PR #${pr} 的有效 headSha`);
  }
  return out;
}

export async function runSubmitReview(
  args: CliArgs,
  deps: {
    fetchImpl?: typeof fetch;
    nowSec?: number;
    nonce?: string;
  } = {}
): Promise<{ ok: boolean; dryRun?: boolean; payload: ReviewSubmissionPayload; response?: unknown; status?: number }> {
  const review = validateStructuredReview(readReviewJson(args.reviewPath));
  const headSha = resolveHeadSha(args.repo, args.pr, args.head);
  const privPem = readPrivateKeySafely(args.keyPath);
  const nowSec = deps.nowSec ?? Math.floor(Date.now() / 1000);
  const nonce = deps.nonce ?? randomBytes(16).toString('hex');

  const submission: ReviewSubmissionPayload = Object.freeze({
    repository: args.repo,
    prNumber: args.pr,
    headSha,
    reviewer: args.reviewer,
    ...(args.model ? { model: args.model } : {}),
    nonce,
    issuedAt: nowSec,
    expiresAt: nowSec + REVIEW_TTL_MAX_SECONDS,
    review,
  });

  const envelope = await signReviewSubmission(privPem, submission);
  if (args.dryRun) {
    return { ok: true, dryRun: true, payload: submission };
  }

  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const resp = await fetchImpl(args.endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify(envelope),
    signal: AbortSignal.timeout(30_000),
  });
  const body = await resp.json().catch(() => ({}));
  return { ok: resp.ok, status: resp.status, payload: submission, response: body };
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  const result = await runSubmitReview(args);
  const verdictText = result.payload.review.verdict === 'approve' ? '通过' : '不通过';
  if (result.dryRun) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          dryRun: true,
          repository: result.payload.repository,
          prNumber: result.payload.prNumber,
          headSha: result.payload.headSha,
          verdict: verdictText,
          nonce: result.payload.nonce,
        },
        null,
        2
      )
    );
    return;
  }
  console.log(
    JSON.stringify(
      {
        ok: result.ok,
        status: result.status,
        repository: result.payload.repository,
        prNumber: result.payload.prNumber,
        headSha: result.payload.headSha,
        verdict: verdictText,
        response: result.response,
      },
      null,
      2
    )
  );
  if (!result.ok) {
    process.exitCode = 1;
  }
}

const isDirectEntry = process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]);
if (isDirectEntry) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
