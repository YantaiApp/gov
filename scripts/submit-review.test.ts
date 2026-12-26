import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { verifyReviewSubmission } from '../services/security.ts';
import {
  parseCliArgs,
  readPrivateKeySafely,
  resolveDefaultKeyPath,
  runSubmitReview,
} from './submit-review.ts';

async function generateEd25519PemPair() {
  const pair = (await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])) as CryptoKeyPair;
  const pkcs8 = new Uint8Array((await crypto.subtle.exportKey('pkcs8', pair.privateKey)) as ArrayBuffer);
  const spki = new Uint8Array((await crypto.subtle.exportKey('spki', pair.publicKey)) as ArrayBuffer);
  const wrap = (label: string, bytes: Uint8Array) => {
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    const b64 = btoa(bin).match(/.{1,64}/g)?.join('\n') ?? '';
    return `-----BEGIN ${label}-----\n${b64}\n-----END ${label}-----\n`;
  };
  return {
    privPem: wrap('PRIVATE KEY', pkcs8),
    pubPem: wrap('PUBLIC KEY', spki),
  };
}

test('submit-review.ts 拒绝权限过宽私钥、符号链接与非法参数', () => {
  const dir = mkdtempSync(join(tmpdir(), 'yantai-submit-test-'));
  try {
    const looseKey = join(dir, 'loose.pem');
    writeFileSync(looseKey, 'dummy', { mode: 0o644 });
    chmodSync(looseKey, 0o644);
    assert.throws(() => readPrivateKeySafely(looseKey), /权限过宽/);

    const execKey = join(dir, 'exec.pem');
    writeFileSync(execKey, 'dummy', { mode: 0o700 });
    chmodSync(execKey, 0o700);
    assert.throws(() => readPrivateKeySafely(execKey), /权限过宽/);

    const safeKey = join(dir, 'safe.pem');
    writeFileSync(safeKey, 'dummy', { mode: 0o600 });
    const symKey = join(dir, 'sym.pem');
    symlinkSync(safeKey, symKey);
    assert.throws(() => readPrivateKeySafely(symKey));

    assert.throws(() => parseCliArgs(['--repo', 'a/b', '--pr', '1', '--review', 'r.json']), /合法的目标仓库名/);
    assert.throws(() => parseCliArgs(['--repo', 'gov', '--pr', '0', '--review', 'r.json']), /正整数/);
    assert.throws(
      () => parseCliArgs(['--repo', 'gov', '--pr', '1', '--review', 'r.json', '--endpoint', 'http://example.com/submit']),
      /https/
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('submit-review.ts 完成本地预检、Ed25519 签名、dry-run 与模拟端点提交', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'yantai-submit-ok-'));
  try {
    const { privPem, pubPem } = await generateEd25519PemPair();
    const keyPath = join(dir, 'priv.pem');
    writeFileSync(keyPath, privPem, { mode: 0o600 });
    chmodSync(keyPath, 0o600);

    const reviewPath = join(dir, 'review.json');
    writeFileSync(
      reviewPath,
      JSON.stringify({
        verdict: 'approve',
        summary: '独立审查通过，无阻断问题。',
        findings: [],
        missing_verifications: [],
      })
    );

    const headSha = 'a'.repeat(64);
    const args = parseCliArgs([
      '--repo',
      'gov',
      '--pr',
      '31',
      '--head',
      headSha,
      '--review',
      reviewPath,
      '--key',
      keyPath,
      '--endpoint',
      'https://mock-worker.invalid/gov/governance/review-submit',
      '--dry-run',
    ]);
    const dryRes = await runSubmitReview(args, { nowSec: 1798214400, nonce: '0123456789abcdef0123456789abcdef' });
    assert.equal(dryRes.ok, true);
    assert.equal(dryRes.dryRun, true);

    let capturedEnvelope: unknown = null;
    const submitRes = await runSubmitReview(
      { ...args, dryRun: false },
      {
        nowSec: 1798214400,
        nonce: 'fedcba9876543210fedcba9876543210',
        fetchImpl: async (_url, init) => {
          capturedEnvelope = JSON.parse(String(init?.body ?? '{}'));
          return new Response(JSON.stringify({ ok: true, passed: true, conclusion: 'success' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      }
    );
    assert.equal(submitRes.ok, true);
    assert.equal(submitRes.status, 200);
    const verified = await verifyReviewSubmission(pubPem, capturedEnvelope, 1798214405);
    assert.equal(verified.ok, true);
    if (verified.ok) {
      assert.equal(verified.submission.headSha, headSha);
      assert.equal(verified.submission.review.verdict, 'approve');
    }

    // 预检拦截：approve 同时含 blocker 时在签名前直接失败。
    const badReviewPath = join(dir, 'bad-review.json');
    writeFileSync(
      badReviewPath,
      JSON.stringify({
        verdict: 'approve',
        summary: '含阻断项却标通过。',
        findings: [{ severity: 'blocker', file: 'a.ts', title: '漏洞', detail: '未修。' }],
        missing_verifications: [],
      })
    );
    await assert.rejects(
      () => runSubmitReview({ ...args, reviewPath: badReviewPath }, { nowSec: 1798214400 }),
      /blocker/
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveDefaultKeyPath 覆盖环境变量、主仓、深层 worktree 与非 Git 回退路径', () => {
  const workspace = '/tmp/mock-workspace';
  const mainRepo = join(workspace, 'gov.git');
  const worktree = join(workspace, '.worktrees', 'gov', 'feat-43-hard-guards');

  // 1. YANTAI_CONFIG_DIR 优先（相对路径基于 options.cwd 解析）
  assert.equal(
    resolveDefaultKeyPath({
      cwd: worktree,
      env: { YANTAI_CONFIG_DIR: '/custom/cfg' },
      gitCommonDir: () => join(mainRepo, '.git'),
    }),
    resolve('/custom/cfg', 'review', 'verifier.pkcs8.pem')
  );
  assert.equal(
    resolveDefaultKeyPath({
      cwd: worktree,
      env: { YANTAI_CONFIG_DIR: '../../../.config' },
      gitCommonDir: () => join(mainRepo, '.git'),
    }),
    resolve(worktree, '../../../.config', 'review', 'verifier.pkcs8.pem')
  );

  // 2. 主仓下 git rev-parse --git-common-dir 返回 .git
  assert.equal(
    resolveDefaultKeyPath({
      cwd: mainRepo,
      env: {},
      gitCommonDir: () => '.git',
    }),
    join(workspace, '.config', 'review', 'verifier.pkcs8.pem')
  );

  // 3. 深层 worktree 下 git rev-parse --git-common-dir 仍指向主仓 .git
  assert.equal(
    resolveDefaultKeyPath({
      cwd: worktree,
      env: {},
      gitCommonDir: () => join(mainRepo, '.git'),
    }),
    join(workspace, '.config', 'review', 'verifier.pkcs8.pem')
  );

  // 4. 非 Git 环境回退脚本相对路径 ../../.config/review/verifier.pkcs8.pem
  const scriptUrl = pathToFileURL(join(mainRepo, 'scripts', 'submit-review.ts')).href;
  assert.equal(
    resolveDefaultKeyPath({
      cwd: '/tmp/elsewhere',
      env: {},
      scriptUrl,
      gitCommonDir: () => null,
    }),
    join(workspace, '.config', 'review', 'verifier.pkcs8.pem')
  );

  // 5. parseCliArgs 支持 YANTAI_CONFIG_DIR 默认与 --key 显式覆盖
  const viaEnv = parseCliArgs(
    ['--repo', 'gov', '--pr', '43', '--review', 'r.json'],
    { YANTAI_CONFIG_DIR: '/env/config' }
  );
  assert.equal(viaEnv.keyPath, resolve('/env/config', 'review', 'verifier.pkcs8.pem'));

  const viaFlag = parseCliArgs(
    ['--repo', 'gov', '--pr', '43', '--review', 'r.json', '--key', '/explicit/key.pem'],
    { YANTAI_CONFIG_DIR: '/env/config' }
  );
  assert.equal(viaFlag.keyPath, '/explicit/key.pem');
});
