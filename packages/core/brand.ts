// 全组织统一的命名与品牌常量集中出口，便于集中维护与跨组织复用。
// 本模块不导入任何 node:* 依赖，可在 Node.js 24 与 Cloudflare Workers 两侧直接复用。

export const BRAND = Object.freeze({
  orgName: 'YantaiApp',
  prefix: 'yantai',
  govRepo: 'gov',
  orgDefaultsRepo: '.github',
  drillRepo: 'yantai-test',
  routePrefix: '/gov/governance',
  commandPrefix: '/yantai',
  checkGovernance: 'yantai/governance',
  checkAutoReview: 'yantai/auto-review',
  labelAwaitingApproval: 'awaiting-approval',
  rulesetBaseline: 'Yantai main baseline',
  rulesetGovChecks: 'Yantai governance required checks',
  rulesetRepoChecks: 'Yantai repository required checks',
  m0Title: 'M0 Yantai治理能力建设',
  managedBlockStart: '# BEGIN yantai-gov managed',
  managedBlockEnd: '# END yantai-gov managed',
  managedBaselineVersion: 'yantai-v1',
  checkProtocolVersion: 'yantai-v1',
  managedFileHeaderPrefix: 'yantai:managed-file',
  managedDir: '.github/gov',
  extDir: '.github/gov-ext',
  hooksPath: '.github/gov/hooks',
  defaultSubAgent: 'general-purpose',
  defaultAiModel: 'step-5',
  defaultLocale: 'zh-CN',
  reservedDocLocales: Object.freeze(['en'] as const),
  englishCommitExemptBots: Object.freeze(['dependabot[bot]'] as const),
  appNames: Object.freeze({
    admin: 'Yantai Admin',
    writer: 'Yantai Writer',
    reviewer: 'Yantai Reviewer',
    merger: 'Yantai Merger',
  }),
  appSlugs: Object.freeze({
    admin: 'yantai-admin',
    writer: 'yantai-writer',
    reviewer: 'yantai-reviewer',
    merger: 'yantai-merger',
  }),
  nativeIssueTypes: Object.freeze(['Task', 'Bug', 'Feature', 'Design', 'Spike'] as const),
  paginationLimits: Object.freeze({
    files: 300,
    commits: 100,
    dependencies: 100,
    comments: 200,
  }),
} as const);

export type NativeIssueType = (typeof BRAND.nativeIssueTypes)[number];

export const REPO_NAME_PATTERNS = Object.freeze({
  // 大驼峰名称（如 YantaiCore），不允许连字符。
  pascalCase: /^[A-Z][a-zA-Z0-9]*$/,
  // 小写连字符名称（如 yantai-core），连字符最多 2 个。
  kebabCase: /^[a-z0-9]+(?:-[a-z0-9]+){0,2}$/,
} as const);
