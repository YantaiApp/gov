import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BRAND,
  TASK_TEMPLATE_SECTIONS,
  buildM0OnboardingBlueprint,
  buildM0PatchBlueprint,
} from './index.ts';

test('M0 接入蓝图严格对齐 task.yml 四段结构并将人工待办与自动关闭解耦', () => {
  const bp = buildM0OnboardingBlueprint('yantai-core');
  assert.equal(bp.milestone.title, BRAND.m0Title);
  assert.ok(bp.milestone.description.includes('YantaiApp/yantai-core'));
  assert.ok(bp.milestone.description.includes('M0.1'));
  assert.equal(bp.issue.type, 'Task');
  assert.deepEqual(bp.issue.labels, ['governance']);
  assert.equal(bp.issue.title, `初始化治理基线（${BRAND.managedBaselineVersion}）`);

  let cursor = -1;
  for (const heading of TASK_TEMPLATE_SECTIONS) {
    const idx = bp.issue.body.indexOf(heading);
    assert.ok(idx > cursor, `缺少或顺序错误的段落：${heading}`);
    cursor = idx;
  }
  assert.ok(bp.issue.body.includes('- [ ] AC-1 '));
  assert.ok(bp.issue.body.includes('不阻塞本单与 `M0` 自动关闭'));
  assert.ok(bp.issue.body.includes('PROJECT.md'));
  assert.ok(bp.issue.body.includes('core.hooksPath'));
});

test('M0.x 补丁蓝图校验参数边界并强制声明人工确认合入', () => {
  const bp = buildM0PatchBlueprint('yantai-core', 2, '更新钩子', 5);
  assert.equal(bp.version, 'M0.2');
  assert.equal(bp.milestone.title, 'M0.2 治理能力同步：更新钩子');
  assert.equal(bp.issue.title, `M0.2 同步治理基线（${BRAND.managedBaselineVersion}）`);
  assert.equal(bp.issue.type, 'Task');
  assert.deepEqual(bp.issue.labels, ['governance']);

  let cursor = -1;
  for (const heading of TASK_TEMPLATE_SECTIONS) {
    const idx = bp.issue.body.indexOf(heading);
    assert.ok(idx > cursor, `缺少或顺序错误的段落：${heading}`);
    cursor = idx;
  }
  assert.ok(bp.issue.body.includes('- [ ] AC-1 '));
  assert.ok(bp.issue.body.includes('涉及 5 个受管或局部受管文件'));
  assert.ok(bp.issue.body.includes('严禁跳过人工确认自动合入补丁 PR'));

  assert.throws(() => buildM0OnboardingBlueprint('Yantai-BadName'), TypeError);
  assert.throws(() => buildM0PatchBlueprint('yantai-core', 0, '摘要', 1), RangeError);
  assert.throws(() => buildM0PatchBlueprint('yantai-core', 1, '   ', 1), TypeError);
  assert.throws(() => buildM0PatchBlueprint('yantai-core', 1, '摘要', -1), RangeError);
});
