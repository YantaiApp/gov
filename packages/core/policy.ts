import { BRAND } from './brand.ts';

export type RulesetEvaluation = {
  status: 'compliant' | 'missing' | 'drift' | 'conflict';
  drift: string[];
  hasGovChecks: boolean;
};

export type GovAppIds = {
  adminAppId?: number;
  reviewerAppId?: number;
};

export type RequiredStatusCheck = Readonly<{
  context: string;
  integrationId: number | null;
}>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const isPositiveInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

function deepEqual(actual: unknown, expected: unknown): boolean {
  if (Object.is(actual, expected)) return true;
  if (Array.isArray(expected)) {
    return (
      Array.isArray(actual) &&
      actual.length === expected.length &&
      expected.every((item, index) => deepEqual(actual[index], item))
    );
  }
  if (!isRecord(expected) || !isRecord(actual)) return false;
  const keys = Object.keys(expected);
  return (
    keys.length === Object.keys(actual).length &&
    keys.every((key) => Object.hasOwn(actual, key) && deepEqual(actual[key], expected[key]))
  );
}

const includesMain = (value: unknown): boolean =>
  Array.isArray(value) &&
  value.some((ref) => typeof ref === 'string' && ['main', 'refs/heads/main', '~DEFAULT_BRANCH', '*'].includes(ref));

export function appliesToMain(value: unknown): boolean {
  if (!isRecord(value) || value.target !== 'branch' || !isRecord(value.conditions)) return false;
  const refName = value.conditions.ref_name;
  return isRecord(refName) && includesMain(refName.include);
}

export function desiredBaselineRuleset(): Record<string, unknown> {
  return {
    name: BRAND.rulesetBaseline,
    target: 'branch',
    enforcement: 'active',
    bypass_actors: [],
    conditions: { ref_name: { include: ['refs/heads/main'], exclude: [] } },
    rules: [
      { type: 'deletion' },
      { type: 'non_fast_forward' },
      { type: 'required_linear_history' },
      {
        type: 'pull_request',
        parameters: {
          required_approving_review_count: 0,
          dismiss_stale_reviews_on_push: true,
          require_code_owner_review: false,
          require_last_push_approval: false,
          required_review_thread_resolution: true,
          allowed_merge_methods: ['squash'],
        },
      },
      { type: 'required_signatures' },
    ],
  };
}

export function desiredGovChecksRuleset(adminAppId: number, reviewerAppId: number): Record<string, unknown> {
  if (!isPositiveInt(adminAppId)) {
    throw new RangeError('无效的治理管理 App ID');
  }
  if (!isPositiveInt(reviewerAppId)) {
    throw new RangeError('无效的治理审查 App ID');
  }
  return {
    name: BRAND.rulesetGovChecks,
    target: 'branch',
    enforcement: 'active',
    bypass_actors: [],
    conditions: { ref_name: { include: ['refs/heads/main'], exclude: [] } },
    rules: [
      {
        type: 'required_status_checks',
        parameters: {
          strict_required_status_checks_policy: true,
          required_status_checks: [
            { context: BRAND.checkGovernance, integration_id: adminAppId },
            { context: BRAND.checkAutoReview, integration_id: reviewerAppId },
          ],
        },
      },
    ],
  };
}

function pullRequestParamsMatch(actual: unknown, expected: Record<string, unknown>): boolean {
  if (!isRecord(actual)) return false;
  for (const [key, value] of Object.entries(expected)) {
    if (!Object.hasOwn(actual, key) || !deepEqual(actual[key], value)) return false;
  }
  for (const key of Object.keys(actual)) {
    if (Object.hasOwn(expected, key)) continue;
    // 允许 GitHub 回读时附带的默认空字段，但拒绝任何额外收紧或未知字段。
    if (key === 'required_reviewers' && deepEqual(actual[key], [])) continue;
    if (key === 'dismissal_restriction' && deepEqual(actual[key], { enabled: false, allowed_actors: [] })) continue;
    if (key === 'require_extra_approval_for_unattributed_changes' && typeof actual[key] === 'boolean') continue;
    return false;
  }
  return true;
}

function isMainActiveNoBypass(value: Record<string, unknown>, name: string, repo?: string): boolean {
  if (
    value.name !== name ||
    value.target !== 'branch' ||
    value.enforcement !== 'active' ||
    !deepEqual(value.bypass_actors, []) ||
    !deepEqual(value.conditions, { ref_name: { include: ['refs/heads/main'], exclude: [] } })
  ) {
    return false;
  }
  if (repo !== undefined && (value.source_type !== 'Repository' || value.source !== `${BRAND.orgName}/${repo}`)) {
    return false;
  }
  return true;
}

function baselineMatches(value: unknown): boolean {
  const wanted = desiredBaselineRuleset();
  if (!isRecord(value) || !isMainActiveNoBypass(value, BRAND.rulesetBaseline)) return false;
  const actualRules = value.rules;
  if (!Array.isArray(actualRules) || actualRules.length !== 5) return false;
  const wantedRules = wanted.rules as Record<string, unknown>[];
  return wantedRules.every((wantedRule) => {
    const matches = actualRules.filter((rule) => isRecord(rule) && rule.type === wantedRule.type);
    if (matches.length !== 1) return false;
    if (wantedRule.type === 'pull_request') {
      const actual = matches[0];
      return (
        isRecord(actual) &&
        Object.keys(actual).every((key) => key === 'type' || key === 'parameters') &&
        pullRequestParamsMatch(actual.parameters, wantedRule.parameters as Record<string, unknown>)
      );
    }
    return deepEqual(matches[0], wantedRule);
  });
}

function statusChecksParamsValid(params: unknown): params is {
  strict_required_status_checks_policy: true;
  required_status_checks: Array<{ context: string; integration_id: number }>;
} {
  if (!isRecord(params)) return false;
  if (params.strict_required_status_checks_policy !== true) return false;
  for (const key of Object.keys(params)) {
    if (key === 'strict_required_status_checks_policy' || key === 'required_status_checks') continue;
    if (key === 'do_not_enforce_on_create' && params[key] === false) continue;
    return false;
  }
  const checks = params.required_status_checks;
  if (!Array.isArray(checks) || checks.length === 0) return false;
  return checks.every(
    (item) =>
      isRecord(item) &&
      Object.keys(item).every((k) => k === 'context' || k === 'integration_id') &&
      typeof item.context === 'string' &&
      item.context.trim() === item.context &&
      item.context.length > 0 &&
      isPositiveInt(item.integration_id)
  );
}

function govChecksMatches(value: unknown, repo: string, adminAppId: number, reviewerAppId: number): boolean {
  if (!isRecord(value) || !isMainActiveNoBypass(value, BRAND.rulesetGovChecks, repo)) return false;
  if (!Array.isArray(value.rules) || value.rules.length !== 1) return false;
  const rule = value.rules[0];
  if (!isRecord(rule) || rule.type !== 'required_status_checks') return false;
  if (!Object.keys(rule).every((key) => key === 'type' || key === 'parameters')) return false;
  if (!statusChecksParamsValid(rule.parameters)) return false;
  const checks = rule.parameters.required_status_checks;
  if (checks.length !== 2) return false;
  const hasGov = checks.some((c) => c.context === BRAND.checkGovernance && c.integration_id === adminAppId);
  const hasReview = checks.some((c) => c.context === BRAND.checkAutoReview && c.integration_id === reviewerAppId);
  return hasGov && hasReview;
}

function repoChecksMatches(value: unknown, repo: string): boolean {
  if (!isRecord(value) || !isMainActiveNoBypass(value, BRAND.rulesetRepoChecks, repo)) return false;
  if (!Array.isArray(value.rules) || value.rules.length !== 1) return false;
  const rule = value.rules[0];
  if (!isRecord(rule) || rule.type !== 'required_status_checks') return false;
  if (!Object.keys(rule).every((key) => key === 'type' || key === 'parameters')) return false;
  if (!statusChecksParamsValid(rule.parameters)) return false;
  const seen = new Set<string>();
  for (const item of rule.parameters.required_status_checks) {
    if (item.context === BRAND.checkGovernance || item.context === BRAND.checkAutoReview) return false;
    if (seen.has(item.context)) return false;
    seen.add(item.context);
  }
  return true;
}

export function extractRequiredRepoChecks(rulesets: unknown[]): readonly RequiredStatusCheck[] {
  if (!Array.isArray(rulesets)) return [];
  const mainRules = rulesets.filter(appliesToMain) as Record<string, unknown>[];
  const repoChecks = mainRules.filter(
    (r) => r.name === BRAND.rulesetRepoChecks && r.enforcement === 'active'
  );
  if (repoChecks.length !== 1) return [];
  const rules = repoChecks[0].rules;
  if (!Array.isArray(rules)) return [];
  const checkRule = rules.find((rule) => isRecord(rule) && rule.type === 'required_status_checks');
  if (!isRecord(checkRule) || !isRecord(checkRule.parameters)) return [];
  const items = checkRule.parameters.required_status_checks;
  if (!Array.isArray(items)) return [];

  const result: RequiredStatusCheck[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (!isRecord(item) || typeof item.context !== 'string') continue;
    const context = item.context.trim();
    if (context.length === 0 || context !== item.context) continue;
    // 治理自有检查由独立门禁核验，不计入业务 CI 必需检查集合。
    if (context === BRAND.checkGovernance || context === BRAND.checkAutoReview) continue;
    if (seen.has(context)) continue;
    seen.add(context);
    result.push(
      Object.freeze({
        context,
        integrationId: isPositiveInt(item.integration_id) ? item.integration_id : null,
      })
    );
  }
  return Object.freeze(result);
}

export function evaluateRulesets(rulesets: unknown[], repo: string, appIds: GovAppIds = {}): RulesetEvaluation {
  if (!Array.isArray(rulesets)) {
    return { status: 'conflict', drift: ['invalid-rulesets-response'], hasGovChecks: false };
  }
  const drift: string[] = [];
  const addDrift = (code: string) => {
    if (!drift.includes(code)) drift.push(code);
  };

  const mainRules = rulesets.filter(appliesToMain) as Record<string, unknown>[];
  const baselines = mainRules.filter((r) => r.name === BRAND.rulesetBaseline);
  const govChecks = mainRules.filter((r) => r.name === BRAND.rulesetGovChecks);
  const repoChecks = mainRules.filter((r) => r.name === BRAND.rulesetRepoChecks);
  const otherMain = mainRules.filter(
    (r) =>
      r.name !== BRAND.rulesetBaseline &&
      r.name !== BRAND.rulesetGovChecks &&
      r.name !== BRAND.rulesetRepoChecks
  );

  // 非 main 规则集若存在与治理保留名重名的情况视为冲突。
  const allNamedGov = rulesets.filter(
    (r) => isRecord(r) && (r.name === BRAND.rulesetBaseline || r.name === BRAND.rulesetGovChecks)
  );
  if (allNamedGov.length > baselines.length + govChecks.length) {
    return { status: 'conflict', drift: ['reserved-ruleset-name-conflict'], hasGovChecks: govChecks.length > 0 };
  }

  if (baselines.length > 1 || govChecks.length > 1 || repoChecks.length > 1) {
    addDrift('duplicate-ruleset');
    return { status: 'conflict', drift, hasGovChecks: govChecks.length > 0 };
  }
  if (otherMain.length > 0) {
    addDrift('unmanaged-main-ruleset');
    return { status: 'conflict', drift, hasGovChecks: govChecks.length > 0 };
  }

  if (baselines.length === 0 && govChecks.length === 0 && repoChecks.length === 0) {
    return { status: 'missing', drift: ['baseline-ruleset-missing'], hasGovChecks: false };
  }
  if (baselines.length === 0) {
    addDrift('baseline-ruleset-missing');
  } else if (!baselineMatches(baselines[0])) {
    addDrift('baseline-ruleset-drift');
  }

  if (govChecks.length === 1) {
    if (!isPositiveInt(appIds.adminAppId) || !isPositiveInt(appIds.reviewerAppId)) {
      addDrift('governance-app-ids-missing');
    } else if (!govChecksMatches(govChecks[0], repo, appIds.adminAppId, appIds.reviewerAppId)) {
      addDrift('gov-checks-ruleset-drift');
    }
  }

  if (repoChecks.length === 1 && !repoChecksMatches(repoChecks[0], repo)) {
    addDrift('repo-checks-ruleset-drift');
  }

  return {
    status: drift.length > 0 ? 'drift' : 'compliant',
    drift,
    hasGovChecks: govChecks.length === 1,
  };
}
