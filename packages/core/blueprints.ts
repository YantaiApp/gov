// 消费仓 M0 治理主里程碑、接入主单及 M0.x 补丁里程碑与补丁单定稿蓝图生成器。
// 本模块不导入任何 node:* 依赖，可在 Node.js 24 与 Cloudflare Workers 两侧直接复用。
import { BRAND } from './brand.ts';
import { validateConsumerRepoName } from './naming.ts';

export const TASK_TEMPLATE_SECTIONS = Object.freeze([
  '### 交付目标',
  '### 范围与不做项',
  '### 关联里程碑与前置依赖',
  '### 可验证的验收条件',
] as const);

export type ConsumerMilestoneBlueprint = Readonly<{
  title: string;
  description: string;
}>;

export type ConsumerIssueBlueprint = Readonly<{
  title: string;
  body: string;
  type: 'Task';
  labels: readonly string[];
}>;

export type ConsumerOnboardingBlueprint = Readonly<{
  milestone: ConsumerMilestoneBlueprint;
  issue: ConsumerIssueBlueprint;
}>;

export type ConsumerPatchBlueprint = Readonly<{
  version: string;
  milestone: ConsumerMilestoneBlueprint;
  issue: ConsumerIssueBlueprint;
}>;

function assertValidConsumerRepo(repoName: string): void {
  const check = validateConsumerRepoName(repoName);
  if (!check.ok) {
    throw new TypeError(`非法的消费仓名称：${check.reason ?? String(repoName)}`);
  }
}

export function buildM0OnboardingBlueprint(
  repoName: string,
  baselineVersion = BRAND.managedBaselineVersion
): ConsumerOnboardingBlueprint {
  assertValidConsumerRepo(repoName);
  const fullRepo = `${BRAND.orgName}/${repoName}`;
  const milestone: ConsumerMilestoneBlueprint = Object.freeze({
    title: BRAND.m0Title,
    description: `为 ${fullRepo} 完成首次全自动治理基线接入，包括仓库安全设置、默认标签、基线与必需检查规则集以及受管文件与扩展区初始模板。完成后自动关闭且不再重开；后续治理同步使用点分补丁里程碑 M0.1、M0.2……。`,
  });

  const body = [
    TASK_TEMPLATE_SECTIONS[0],
    '',
    `为新消费仓 \`${fullRepo}\` 自动完成治理基线初始化，落盘受管只读文件、局部受管区块、扩展区初始占位、默认标签以及两套必需规则集。`,
    '',
    TASK_TEMPLATE_SECTIONS[1],
    '',
    '- 自动完成范围：仓库设置与安全选项对齐、协作与受管标签协调、基线与必需检查规则集激活、受管区与扩展区初始模板写入及 `M0` 接入 PR 合并。',
    `- 后续人工待办（不阻塞本单与 \`M0\` 自动关闭）：补充 \`PROJECT.md\` 架构说明与命令、按需在 \`${BRAND.extDir}/\` 声明派生标签/子类型/角色路由、按需配置业务 CI 工作流并启用本地 \`core.hooksPath\`。`,
    '',
    TASK_TEMPLATE_SECTIONS[2],
    '',
    `归属 \`${BRAND.m0Title}\`；无前置依赖，由 \`repository.created\` 全自动触发。`,
    '',
    TASK_TEMPLATE_SECTIONS[3],
    '',
    `- [ ] AC-1 M0 初始化 PR 已合并至 \`main\`、\`${BRAND.rulesetBaseline}\` 与 \`${BRAND.rulesetGovChecks}\` 均已激活、\`${BRAND.managedDir}/MANIFEST.json\` 与受管文件校验和一致且不包含敏感数据。`,
  ].join('\n');

  const issue: ConsumerIssueBlueprint = Object.freeze({
    title: `初始化治理基线（${baselineVersion}）`,
    body,
    type: 'Task',
    labels: Object.freeze(['governance']),
  });

  return Object.freeze({ milestone, issue });
}

export function buildM0PatchBlueprint(
  repoName: string,
  patchNumber: number,
  summary: string,
  changedFileCount: number,
  baselineVersion = BRAND.managedBaselineVersion
): ConsumerPatchBlueprint {
  assertValidConsumerRepo(repoName);
  if (!Number.isSafeInteger(patchNumber) || patchNumber <= 0) {
    throw new RangeError(`补丁编号须为正整数：${String(patchNumber)}`);
  }
  if (!Number.isSafeInteger(changedFileCount) || changedFileCount < 0) {
    throw new RangeError(`变更文件数量须为非负整数：${String(changedFileCount)}`);
  }
  const cleanSummary = typeof summary === 'string' ? summary.trim() : '';
  if (!cleanSummary) {
    throw new TypeError('补丁摘要不能为空');
  }

  const version = `M0.${patchNumber}`;
  const fullRepo = `${BRAND.orgName}/${repoName}`;
  const milestoneTitle = `${version} 治理能力同步：${cleanSummary}`;
  const milestone: ConsumerMilestoneBlueprint = Object.freeze({
    title: milestoneTitle,
    description: `将 ${BRAND.orgName}/${BRAND.govRepo} 最新治理基线（${baselineVersion}）同步至 ${fullRepo}，不覆盖消费仓扩展区；补丁 PR 须经人工确认后合入。`,
  });

  const body = [
    TASK_TEMPLATE_SECTIONS[0],
    '',
    `将治理仓基线 \`${baselineVersion}\` 的受管文件与局部受管区块同步至本仓，保留扩展区与局部受管区块外全部自定义内容。`,
    '',
    TASK_TEMPLATE_SECTIONS[1],
    '',
    `- 包含：新增或更新受管只读文件、局部受管区块及 \`${BRAND.managedDir}/MANIFEST.json\`。`,
    `- 不包含：不覆盖 \`PROJECT.md\`、\`README.md\` 与 \`${BRAND.extDir}/\` 现有内容；严禁跳过人工确认自动合入补丁 PR。`,
    '',
    TASK_TEMPLATE_SECTIONS[2],
    '',
    `归属 \`${milestoneTitle}\`；无前置依赖。`,
    '',
    TASK_TEMPLATE_SECTIONS[3],
    '',
    `- [ ] AC-1 补丁 PR 涉及 ${changedFileCount} 个受管或局部受管文件、通过 \`${BRAND.checkGovernance}\` 与 \`${BRAND.checkAutoReview}\`、经活跃组织管理员确认评论后由 \`${BRAND.appSlugs.merger}\` Squash 合并至 \`main\`。`,
  ].join('\n');

  const issue: ConsumerIssueBlueprint = Object.freeze({
    title: `${version} 同步治理基线（${baselineVersion}）`,
    body,
    type: 'Task',
    labels: Object.freeze(['governance']),
  });

  return Object.freeze({ version, milestone, issue });
}
