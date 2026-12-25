import { BRAND, REPO_NAME_PATTERNS } from './brand.ts';

export type ConsumerRepoNameCheck =
  | Readonly<{ ok: true; style: 'pascal' | 'kebab' }>
  | Readonly<{ ok: false; reason: string }>;

export type RepoNameCheck =
  | Readonly<{ ok: true; role: 'gov' | 'org-defaults' | 'consumer'; style?: 'pascal' | 'kebab' }>
  | Readonly<{ ok: false; reason: string }>;

export function isGovernanceSpecialRepo(name: string): boolean {
  return name === BRAND.govRepo || name === BRAND.orgDefaultsRepo;
}

export function validateConsumerRepoName(name: string): ConsumerRepoNameCheck {
  if (typeof name !== 'string' || name.length === 0) {
    return { ok: false, reason: '仓库名称不能为空' };
  }
  if (isGovernanceSpecialRepo(name)) {
    return { ok: false, reason: '该名称为治理保留仓库名，不能作为消费仓名称' };
  }
  if (name === '.' || name === '..' || name.includes('/') || name.includes('\\') || name.endsWith('.git')) {
    return { ok: false, reason: '远端仓库名称不能包含路径分隔符或 .git 后缀' };
  }
  if (name.includes('-')) {
    if (name.startsWith('-') || name.endsWith('-')) {
      return { ok: false, reason: '仓库名称不能以连字符开头或结尾' };
    }
    if (name.includes('--')) {
      return { ok: false, reason: '仓库名称不能包含连续连字符' };
    }
    if (/[A-Z]/.test(name)) {
      return { ok: false, reason: '使用连字符的仓库名称必须全部为小写，禁止大小写混用' };
    }
    const hyphenCount = name.split('-').length - 1;
    if (hyphenCount > 2) {
      return { ok: false, reason: '消费仓名称中的连字符最多允许 2 个' };
    }
    if (!REPO_NAME_PATTERNS.kebabCase.test(name)) {
      return { ok: false, reason: '消费仓连字符名称仅允许小写字母、数字和最多 2 个连字符' };
    }
    return { ok: true, style: 'kebab' };
  }
  if (REPO_NAME_PATTERNS.pascalCase.test(name)) {
    return { ok: true, style: 'pascal' };
  }
  if (REPO_NAME_PATTERNS.kebabCase.test(name)) {
    return { ok: true, style: 'kebab' };
  }
  return { ok: false, reason: '消费仓名称仅允许大驼峰（如 YantaiCore）或小写连字符（如 yantai-core）' };
}

export function validateRepoName(name: string): RepoNameCheck {
  if (name === BRAND.govRepo) {
    return { ok: true, role: 'gov' };
  }
  if (name === BRAND.orgDefaultsRepo) {
    return { ok: true, role: 'org-defaults' };
  }
  const checked = validateConsumerRepoName(name);
  if (!checked.ok) return checked;
  return { ok: true, role: 'consumer', style: checked.style };
}
