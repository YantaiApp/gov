import assert from 'node:assert/strict';
import test from 'node:test';
import { BRAND, isGovernanceSpecialRepo, validateConsumerRepoName, validateRepoName } from './index.ts';

test('识别治理特殊仓库 gov 与 .github', () => {
  assert.equal(isGovernanceSpecialRepo('gov'), true);
  assert.equal(isGovernanceSpecialRepo('.github'), true);
  assert.equal(isGovernanceSpecialRepo('yantai-core'), false);
  assert.deepEqual(validateRepoName('gov'), { ok: true, role: 'gov' });
  assert.deepEqual(validateRepoName('.github'), { ok: true, role: 'org-defaults' });
  assert.equal(validateConsumerRepoName('gov').ok, false);
  assert.equal(validateConsumerRepoName('.github').ok, false);
});

test('放行合规的大驼峰与小写连字符消费仓名（含 yantai-test）', () => {
  for (const name of ['YantaiCore', 'Core', 'App2']) {
    assert.deepEqual(validateConsumerRepoName(name), { ok: true, style: 'pascal' });
    assert.deepEqual(validateRepoName(name), { ok: true, role: 'consumer', style: 'pascal' });
  }
  for (const name of ['core', 'yantai-core', 'a-b-c', BRAND.drillRepo]) {
    assert.deepEqual(validateConsumerRepoName(name), { ok: true, style: 'kebab' });
    assert.deepEqual(validateRepoName(name), { ok: true, role: 'consumer', style: 'kebab' });
  }
});

test('拒绝超 2 个连字符、混用风格及非法字符的消费仓名', () => {
  const invalid = [
    '',
    'Yantai-test',
    'a-b-c-d',
    '-leading',
    'trailing-',
    'double--dash',
    'yantai-core.git',
    'org/repo',
    'has space',
    '中文仓',
  ];
  for (const name of invalid) {
    assert.equal(validateConsumerRepoName(name).ok, false, `预期拒绝：${name}`);
    assert.equal(validateRepoName(name).ok, false, `预期拒绝：${name}`);
  }
});
