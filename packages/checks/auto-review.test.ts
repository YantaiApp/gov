import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { BRAND } from '../core/index.ts';
import {
  loadAiReviewConfig,
  prepareDiffContext,
  runAutoReview,
  type AutoReviewInput,
} from './auto-review.ts';

function baseInput(overrides: Partial<AutoReviewInput> = {}): AutoReviewInput {
  return {
    repository: `${BRAND.orgName}/gov`,
    prNumber: 13,
    prTitle: 'feat(checks): 实现自动化审查',
    prBody: '实现可热切换的双协议审查适配器。\n\nCloses #6\n',
    headSha: 'd'.repeat(40),
    issueTitle: '实现可热切换的自动化与 AI PR 审查引擎',
    issueBody: '支持 OpenAI 与 Anthropic 协议与策略 B。',
    files: [
      {
        filename: 'packages/checks/sample.ts',
        status: 'added',
        patch: '@@ -0,0 +1,2 @@\n+export const answer = 42;\n',
      },
      {
        filename: 'packages/checks/sample.test.ts',
        status: 'added',
        patch: '@@ -0,0 +1,2 @@\n+import assert from "node:assert/strict";\n',
      },
    ],
    ...overrides,
  };
}

function openaiJsonResponse(content: string, status = 200): Response {
  return new Response(
    JSON.stringify({ choices: [{ message: { content } }] }),
    { status, headers: { 'content-type': 'application/json' } }
  );
}

function anthropicJsonResponse(text: string, status = 200): Response {
  return new Response(
    JSON.stringify({ content: [{ type: 'text', text }] }),
    { status, headers: { 'content-type': 'application/json' } }
  );
}

test('静态约束：auto-review.ts 禁止导入任何 node:* 模块', () => {
  const source = readFileSync(join(process.cwd(), 'packages', 'checks', 'auto-review.ts'), 'utf8');
  assert.equal(/from\s+['"]node:/.test(source), false);
});

test('配置加载默认使用 step-5，且缺少密钥时报错不泄露凭据', async () => {
  const cfg = loadAiReviewConfig({
    AI_BASE_URL: 'https://api.example.com/v1/',
    AI_API_KEY: 'secret-token-value',
    AI_TIMEOUT_MS: '120000',
  });
  assert.equal(cfg.primary.model, BRAND.defaultAiModel);
  assert.equal(cfg.primary.protocol, 'openai');
  assert.equal(cfg.primary.baseUrl, 'https://api.example.com/v1');
  assert.equal(cfg.primary.timeoutMs, 120_000);
  assert.equal(cfg.fallback, null);

  assert.throws(() => loadAiReviewConfig({ AI_BASE_URL: 'https://api.example.com/v1' }), /AI_API_KEY/);

  const res = await runAutoReview(baseInput(), { AI_BASE_URL: 'https://api.example.com/v1' });
  assert.equal(res.ok, false);
  assert.equal(res.checkConclusion, 'failure');
  assert.equal(res.errorCode, 'config-error');
});

test('OpenAI 协议构造与策略 B：含 blocker 与 request_changes 的合法中文报告仍判为完成并放行人工', async () => {
  let capturedUrl = '';
  let capturedHeaders: Record<string, string> = {};
  let capturedBody: Record<string, unknown> = {};

  const mockFetch: typeof fetch = async (url, init) => {
    capturedUrl = String(url);
    capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
    capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    return openaiJsonResponse(
      JSON.stringify({
        verdict: 'request_changes',
        summary: '发现一处需要人工重点确认的边界问题，其余结构清晰。',
        findings: [
          {
            severity: 'blocker',
            file: 'packages/checks/sample.ts',
            line: 1,
            title: '缺少输入校验',
            detail: '建议在导出函数前补充边界校验。',
            suggestion: '增加参数范围判断。',
          },
        ],
        missing_verifications: ['未执行真实远端集成测试。'],
      })
    );
  };

  const res = await runAutoReview(
    baseInput(),
    {
      AI_PROVIDER: 'stepfun',
      AI_PROTOCOL: 'openai',
      AI_BASE_URL: 'https://api.stepfun.com/v1/',
      AI_MODEL: 'step-5',
      AI_API_KEY: 'sk-test-openai',
    },
    { fetchImpl: mockFetch }
  );

  assert.equal(capturedUrl, 'https://api.stepfun.com/v1/chat/completions');
  assert.equal(capturedHeaders.authorization, 'Bearer sk-test-openai');
  assert.deepEqual(capturedBody.response_format, { type: 'json_object' });
  assert.equal(capturedBody.model, 'step-5');
  const sysMsg = ((capturedBody.messages as Array<{ role: string; content: string }>) ?? []).find(
    (m) => m.role === 'system'
  );
  assert.ok(sysMsg?.content.includes('严禁对未读取到的源码实现'));
  assert.ok(sysMsg?.content.includes('missing_verifications'));

  assert.equal(res.ok, true);
  assert.equal(res.checkConclusion, 'success');
  assert.equal(res.review.verdict, 'request_changes');
  assert.equal(res.review.findings[0].severity, 'blocker');
  assert.equal(res.usedFallback, false);
  assert.equal(res.repairAttempts, 0);
  assert.match(res.digest, /^[0-9a-f]{64}$/);
  assert.ok(res.reviewBody.includes(`<!-- yantai:auto-review-digest sha256="${res.digest}" -->`));
  assert.ok(res.checkSummary.includes(`<!-- yantai:auto-review-digest sha256="${res.digest}" -->`));
});

test('Anthropic 协议请求头与请求体构造及正常解析', async () => {
  let capturedUrl = '';
  let capturedHeaders: Record<string, string> = {};
  let capturedBody: Record<string, unknown> = {};

  const mockFetch: typeof fetch = async (url, init) => {
    capturedUrl = String(url);
    capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
    capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    return anthropicJsonResponse(
      JSON.stringify({
        verdict: 'approve',
        summary: '改动范围最小且测试覆盖完整。',
        findings: [],
        missing_verifications: [],
      })
    );
  };

  const res = await runAutoReview(
    baseInput(),
    {
      AI_PROVIDER: 'minimax',
      AI_PROTOCOL: 'anthropic',
      AI_BASE_URL: 'https://api.minimaxi.com/anthropic',
      AI_MODEL: 'MiniMax-M4',
      AI_API_KEY: 'sk-test-anthropic',
    },
    { fetchImpl: mockFetch }
  );

  assert.equal(capturedUrl, 'https://api.minimaxi.com/anthropic/messages');
  assert.equal(capturedHeaders['x-api-key'], 'sk-test-anthropic');
  assert.equal(capturedHeaders['anthropic-version'], '2023-06-01');
  assert.equal(capturedBody.model, 'MiniMax-M4');
  assert.equal(typeof capturedBody.system, 'string');
  assert.equal(res.ok, true);
  assert.equal(res.protocolUsed, 'anthropic');
});

test('首次输出非法 JSON 时执行 1 次格式修复重试并成功；重试仍失败则阻断', async () => {
  let calls = 0;
  const repairOkFetch: typeof fetch = async () => {
    calls++;
    if (calls === 1) return openaiJsonResponse('{broken json');
    return openaiJsonResponse(
      JSON.stringify({
        verdict: 'comment',
        summary: '格式修复后返回合法中文报告。',
        findings: [],
        missing_verifications: [],
      })
    );
  };

  const okRes = await runAutoReview(
    baseInput(),
    { AI_BASE_URL: 'https://primary.example/v1', AI_API_KEY: 'k1' },
    { fetchImpl: repairOkFetch }
  );
  assert.equal(calls, 2);
  assert.equal(okRes.ok, true);
  assert.equal(okRes.repairAttempts, 1);

  let failCalls = 0;
  const alwaysBadFetch: typeof fetch = async () => {
    failCalls++;
    return openaiJsonResponse('not json at all');
  };
  const badRes = await runAutoReview(
    baseInput(),
    { AI_BASE_URL: 'https://primary.example/v1', AI_API_KEY: 'k1' },
    { fetchImpl: alwaysBadFetch }
  );
  assert.equal(failCalls, 2);
  assert.equal(badRes.ok, false);
  assert.equal(badRes.checkConclusion, 'failure');
  assert.equal(badRes.errorCode, 'invalid-json');
});

test('主供应商 HTTP 500 或超时自动切换备用供应商；无备用时阻断', async () => {
  const seenUrls: string[] = [];
  const fallbackFetch: typeof fetch = async (url) => {
    seenUrls.push(String(url));
    if (String(url).includes('primary.example')) {
      return openaiJsonResponse('server error', 500);
    }
    return anthropicJsonResponse(
      JSON.stringify({
        verdict: 'approve',
        summary: '备用供应商完成审查。',
        findings: [],
        missing_verifications: [],
      })
    );
  };

  const switched = await runAutoReview(
    baseInput(),
    {
      AI_PROVIDER: 'primary',
      AI_PROTOCOL: 'openai',
      AI_BASE_URL: 'https://primary.example/v1',
      AI_API_KEY: 'k-primary',
      AI_FALLBACK_PROVIDER: 'backup',
      AI_FALLBACK_PROTOCOL: 'anthropic',
      AI_FALLBACK_BASE_URL: 'https://backup.example/anthropic',
      AI_FALLBACK_MODEL: 'backup-model',
      AI_FALLBACK_API_KEY: 'k-backup',
    },
    { fetchImpl: fallbackFetch }
  );
  assert.equal(switched.ok, true);
  assert.equal(switched.usedFallback, true);
  assert.equal(switched.providerUsed, 'backup');
  assert.equal(seenUrls.length, 2);

  const timeoutFetch: typeof fetch = async (_url, init) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      });
    });

  const timedOut = await runAutoReview(
    baseInput(),
    {
      AI_BASE_URL: 'https://primary.example/v1',
      AI_TIMEOUT_MS: '20',
      AI_API_KEY: 'k-secret',
    },
    { fetchImpl: timeoutFetch }
  );
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.checkConclusion, 'failure');
  assert.equal(timedOut.errorCode, 'timeout');
  assert.equal(timedOut.errorMessage.includes('k-secret'), false);
});

test('非中文 summary 在重试后仍被 Schema 校验阻断', async () => {
  const englishOnlyFetch: typeof fetch = async () =>
    openaiJsonResponse(
      JSON.stringify({
        verdict: 'approve',
        summary: 'Looks good to me.',
        findings: [],
        missing_verifications: [],
      })
    );

  const res = await runAutoReview(
    baseInput(),
    { AI_BASE_URL: 'https://primary.example/v1', AI_API_KEY: 'k1' },
    { fetchImpl: englishOnlyFetch }
  );
  assert.equal(res.ok, false);
  assert.equal(res.errorCode, 'schema-error');
});

test('超大 Diff 按预算裁剪并如实在 missing_verifications 与报告中列出未审查文件', async () => {
  const files = [
    { filename: 'packages/checks/a.ts', status: 'modified', patch: `+${'a'.repeat(500)}` },
    { filename: 'packages/checks/b.ts', status: 'modified', patch: `+${'b'.repeat(500)}` },
    { filename: 'packages/checks/c.ts', status: 'modified', patch: `+${'c'.repeat(500)}` },
  ];
  const ctx = prepareDiffContext(files, { maxTotalChars: 400, maxFileChars: 200 });
  assert.ok(ctx.truncatedFiles.includes('packages/checks/a.ts'));
  assert.ok(ctx.unreviewedFiles.includes('packages/checks/c.ts'));

  const res = await runAutoReview(
    baseInput({ files, diffBudget: { maxTotalChars: 400, maxFileChars: 200 } }),
    { AI_BASE_URL: 'https://primary.example/v1', AI_API_KEY: 'k1' },
    {
      fetchImpl: async () =>
        openaiJsonResponse(
          JSON.stringify({
            verdict: 'comment',
            summary: '已审查预算范围内的差异。',
            findings: [],
            missing_verifications: [],
          })
        ),
    }
  );
  assert.equal(res.ok, true);
  assert.ok(res.review.missing_verifications.some((m) => m.includes('packages/checks/a.ts')));
  assert.ok(res.review.missing_verifications.some((m) => m.includes('packages/checks/c.ts')));
  assert.ok(res.reviewBody.includes('packages/checks/c.ts'));
  assert.ok(res.ruleNotes.some((n) => n.includes('未附带对应测试文件改动')));
});
