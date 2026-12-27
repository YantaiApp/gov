import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BRAND,
  desiredBaselineRuleset,
  desiredGovChecksRuleset,
  evaluateRulesets,
  extractRequiredRepoChecks,
} from './index.ts';

function readBackBaseline(): Record<string, unknown> {
  const base = desiredBaselineRuleset();
  const rules = (base.rules as Record<string, unknown>[]).map((rule) => {
    if (rule.type !== 'pull_request') return rule;
    return {
      type: 'pull_request',
      parameters: {
        ...(rule.parameters as Record<string, unknown>),
        required_reviewers: [],
        dismissal_restriction: { enabled: false, allowed_actors: [] },
        require_extra_approval_for_unattributed_changes: true,
      },
    };
  });
  return { ...base, rules };
}

function readBackGovChecks(repo: string, adminId = 1001, reviewerId = 1002): Record<string, unknown> {
  return {
    ...desiredGovChecksRuleset(adminId, reviewerId),
    source_type: 'Repository',
    source: `${BRAND.orgName}/${repo}`,
  };
}

function readBackRepoChecks(repo: string, context = 'Node.js 24 检查'): Record<string, unknown> {
  return {
    name: BRAND.rulesetRepoChecks,
    target: 'branch',
    enforcement: 'active',
    source_type: 'Repository',
    source: `${BRAND.orgName}/${repo}`,
    bypass_actors: [],
    conditions: { ref_name: { include: ['refs/heads/main'], exclude: [] } },
    rules: [
      {
        type: 'required_status_checks',
        parameters: {
          strict_required_status_checks_policy: true,
          do_not_enforce_on_create: false,
          required_status_checks: [{ context, integration_id: 15368 }],
        },
      },
    ],
  };
}

test('目标必需检查规则集拒绝非正整数 App ID', () => {
  assert.throws(() => desiredGovChecksRuleset(0, 1002), RangeError);
  assert.throws(() => desiredGovChecksRuleset(1001, -1), RangeError);
  assert.throws(() => desiredGovChecksRuleset(1.5, 1002), RangeError);
});

test('完整基线、治理检查及合规仓库 CI 扩展均判定为 compliant', () => {
  const missing = evaluateRulesets([], 'yantai-core');
  assert.equal(missing.status, 'missing');
  assert.equal(missing.hasGovChecks, false);

  const baselineOnly = evaluateRulesets([readBackBaseline()], 'yantai-core');
  assert.equal(baselineOnly.status, 'compliant');
  assert.equal(baselineOnly.hasGovChecks, false);

  const full = evaluateRulesets(
    [readBackBaseline(), readBackGovChecks('yantai-core'), readBackRepoChecks('yantai-core')],
    'yantai-core',
    { adminAppId: 1001, reviewerAppId: 1002 }
  );
  assert.equal(full.status, 'compliant');
  assert.equal(full.hasGovChecks, true);
  assert.deepEqual(full.drift, []);
});

test('检测弱化、绕过主体、错误 App ID、重复规则集与冒充检查名', () => {
  const weakened = readBackBaseline();
  weakened.bypass_actors = [{ actor_id: 1, actor_type: 'RepositoryRole' }];
  assert.equal(evaluateRulesets([weakened], 'yantai-core').status, 'drift');

  const wrongApp = evaluateRulesets(
    [readBackBaseline(), readBackGovChecks('yantai-core', 9999, 1002)],
    'yantai-core',
    { adminAppId: 1001, reviewerAppId: 1002 }
  );
  assert.equal(wrongApp.status, 'drift');
  assert.ok(wrongApp.drift.includes('gov-checks-ruleset-drift'));

  const missingIds = evaluateRulesets(
    [readBackBaseline(), readBackGovChecks('yantai-core')],
    'yantai-core'
  );
  assert.equal(missingIds.status, 'drift');
  assert.ok(missingIds.drift.includes('governance-app-ids-missing'));

  const spoofed = evaluateRulesets(
    [readBackBaseline(), readBackRepoChecks('yantai-core', BRAND.checkGovernance)],
    'yantai-core'
  );
  assert.equal(spoofed.status, 'drift');
  assert.ok(spoofed.drift.includes('repo-checks-ruleset-drift'));

  const duplicated = evaluateRulesets([readBackBaseline(), readBackBaseline()], 'yantai-core');
  assert.equal(duplicated.status, 'conflict');
  assert.ok(duplicated.drift.includes('duplicate-ruleset'));

  const unmanaged = evaluateRulesets(
    [
      readBackBaseline(),
      {
        name: 'Random rule',
        target: 'branch',
        enforcement: 'active',
        conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } },
        rules: [],
      },
    ],
    'yantai-core'
  );
  assert.equal(unmanaged.status, 'conflict');
  assert.ok(unmanaged.drift.includes('unmanaged-main-ruleset'));
});

test('extractRequiredRepoChecks 仅从已激活的仓库必需检查规则集提取业务检查并过滤治理检查', () => {
  assert.deepEqual(extractRequiredRepoChecks([]), []);
  assert.deepEqual(extractRequiredRepoChecks([readBackBaseline(), readBackGovChecks('yantai-core')]), []);

  const inactive = { ...readBackRepoChecks('yantai-core', 'CI / test'), enforcement: 'evaluate' };
  assert.deepEqual(extractRequiredRepoChecks([inactive]), []);

  const mixed = {
    name: BRAND.rulesetRepoChecks,
    target: 'branch',
    enforcement: 'active',
    source_type: 'Repository',
    source: `${BRAND.orgName}/yantai-core`,
    bypass_actors: [],
    conditions: { ref_name: { include: ['refs/heads/main'], exclude: [] } },
    rules: [
      {
        type: 'required_status_checks',
        parameters: {
          strict_required_status_checks_policy: true,
          required_status_checks: [
            { context: 'CI / test', integration_id: 15368 },
            { context: 'CI / lint' },
            { context: BRAND.checkGovernance, integration_id: 1001 },
            { context: BRAND.checkAutoReview, integration_id: 1002 },
            { context: 'CI / test', integration_id: 99999 },
          ],
        },
      },
    ],
  };
  assert.deepEqual(extractRequiredRepoChecks([readBackBaseline(), mixed]), [
    { context: 'CI / test', integrationId: 15368 },
    { context: 'CI / lint', integrationId: null },
  ]);
});
