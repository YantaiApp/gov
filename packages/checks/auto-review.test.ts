import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { BRAND } from '../core/index.ts';
import {
  buildSubmittedReviewResult,
  runRuleReview,
  validateStructuredReview,
} from './auto-review.ts';

const HEAD_SHA = 'd'.repeat(64);

test('静态约束：auto-review.ts 禁止导入任何 node:* 模块且不包含远端 fetch 调用', () => {
  const source = readFileSync(join(process.cwd(), 'packages', 'checks', 'auto-review.ts'), 'utf8');
  assert.equal(/from\s+['"]node:/.test(source), false);
  assert.equal(/\bfetch\s*\(/.test(source), false);
  assert.equal(/chat\/completions/.test(source), false);
});

test('validateStructuredReview 强制严格二值结论、中文摘要与 blocker 一致性约束', () => {
  const okPass = validateStructuredReview({
    verdict: 'approve',
    summary: '已核对全部差异与测试覆盖，未发现阻断问题。',
    findings: [
      {
        severity: 'suggestion',
        file: 'packages/checks/auto-review.ts',
        line: 10,
        title: '可选注释补充',
        detail: '可以补充字段边界说明。',
        suggestion: '在类型旁加简短说明。',
      },
    ],
    missing_verifications: ['未执行远端生产部署验证。'],
  });
  assert.equal(okPass.verdict, 'approve');
  assert.equal(okPass.findings.length, 1);

  const okFail = validateStructuredReview({
    verdict: 'request_changes',
    summary: '存在一处需要修复的安全阻断项。',
    findings: [
      {
        severity: 'blocker',
        file: 'services/index.ts',
        title: '缺少请求体大小限制',
        detail: '可能被超大请求体耗尽内存。',
      },
    ],
    missing_verifications: [],
  });
  assert.equal(okFail.verdict, 'request_changes');

  // 拒绝模糊的 comment 结论。
  assert.throws(
    () =>
      validateStructuredReview({
        verdict: 'comment',
        summary: '仅发表评论建议。',
        findings: [],
        missing_verifications: [],
      }),
    /approve.*request_changes/
  );

  // 拒绝 approve 同时存在 blocker 的自相矛盾报告。
  assert.throws(
    () =>
      validateStructuredReview({
        verdict: 'approve',
        summary: '声称通过但夹带阻断项。',
        findings: [
          {
            severity: 'blocker',
            file: 'services/index.ts',
            title: '高风险漏洞',
            detail: '尚未修复。',
          },
        ],
        missing_verifications: [],
      }),
    /blocker/
  );

  // 拒绝非中文 summary 与未知字段。
  assert.throws(
    () =>
      validateStructuredReview({
        verdict: 'approve',
        summary: 'Looks good to me.',
        findings: [],
        missing_verifications: [],
      }),
    /中文/
  );
  assert.throws(
    () =>
      validateStructuredReview({
        verdict: 'approve',
        summary: '合法中文。',
        findings: [],
        missing_verifications: [],
        extra: true,
      }),
    /未知字段/
  );
  assert.throws(
    () =>
      validateStructuredReview({
        verdict: 'approve',
        summary: '合法中文。',
        findings: [
          {
            severity: 'suggestion',
            file: 'packages/checks/auto-review.ts',
            title: '建议',
            detail: '说明。',
            extraField: 'unexpected',
          },
        ],
        missing_verifications: [],
      }),
    /未知字段/
  );
});

test('runRuleReview 与 buildSubmittedReviewResult 渲染明确「通过 / 不通过」报告与服务端摘要', () => {
  const notes = runRuleReview([
    { filename: 'services/security.ts', status: 'modified' },
    { filename: '.github/workflows/ci.yml', status: 'modified' },
    { filename: `${BRAND.extDir}/labels.json`, status: 'modified' },
  ]);
  assert.equal(notes.length, 3);
  assert.ok(notes.some((n) => n.includes('未附带对应测试文件改动')));
  assert.ok(notes.some((n) => n.includes('GitHub Actions')));
  assert.ok(notes.some((n) => n.includes(BRAND.extDir)));

  const passRes = buildSubmittedReviewResult({
    repository: `${BRAND.orgName}/gov`,
    prNumber: 31,
    headSha: HEAD_SHA,
    reviewer: 'subagent/review',
    model: 'local-reviewer',
    files: [{ filename: 'services/security.ts', status: 'modified' }],
    review: {
      verdict: 'approve',
      summary: '全部检查项通过，允许推进人工批准。',
      findings: [],
      missing_verifications: [],
    },
  });
  assert.equal(passRes.passed, true);
  assert.equal(passRes.checkConclusion, 'success');
  assert.equal(passRes.checkTitle, '本地审查结论：通过');
  assert.match(passRes.digest, /^[0-9a-f]{64}$/);
  assert.ok(passRes.reviewBody.includes('本地独立审查报告（结论：通过）'));
  assert.ok(passRes.reviewBody.includes(`<!-- yantai:auto-review-digest sha256="${passRes.digest}" -->`));
  assert.ok(passRes.checkSummary.includes(`<!-- yantai:auto-review-digest sha256="${passRes.digest}" -->`));

  const failRes = buildSubmittedReviewResult({
    repository: `${BRAND.orgName}/gov`,
    prNumber: 31,
    headSha: HEAD_SHA,
    reviewer: 'subagent/review',
    files: [{ filename: 'services/security.ts', status: 'modified' }],
    review: {
      verdict: 'request_changes',
      summary: '发现未修复的安全问题，判定不通过。',
      findings: [
        {
          severity: 'blocker',
          file: 'services/security.ts',
          line: 12,
          title: '签名绕过',
          detail: '验签前未拒绝非法长度。',
        },
      ],
      missing_verifications: [],
    },
  });
  assert.equal(failRes.passed, false);
  assert.equal(failRes.checkConclusion, 'failure');
  assert.equal(failRes.checkTitle, '本地审查结论：不通过');
  assert.ok(failRes.reviewBody.includes('本地独立审查报告（结论：不通过）'));
  assert.ok(failRes.reviewBody.includes(`<!-- yantai:auto-review-digest sha256="${failRes.digest}" -->`));
});
