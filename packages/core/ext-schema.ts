import { BRAND, type NativeIssueType } from './brand.ts';

export type LabelDef = Readonly<{ name: string; color: string; description: string }>;

export type ExtSubtypeDef = Readonly<{
  name: string;
  labelName: string;
  extends: NativeIssueType;
  description: string;
}>;

export type ExtAgentsConfig = Readonly<{
  routes: Readonly<Record<string, string>>;
}>;

export const EXT_LABELS_PATH = `${BRAND.extDir}/labels.json`;
export const EXT_ISSUE_TYPES_PATH = `${BRAND.extDir}/issue-types.json`;
export const EXT_AGENTS_PATH = `${BRAND.extDir}/agents.json`;

const MAX_EXT_JSON_BYTES = 16 * 1024;
const MAX_EXT_ITEMS = 20;
const EXT_LABEL_PREFIX = '[Ext] ';
const MANAGED_LABEL_PREFIX = '[Yantai] ';
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const AGENT_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const COLOR_RE = /^[0-9a-f]{6}$/i;
const CONTROL_CHAR_RE = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;
const HAS_TEXT_RE = /[a-zA-Z\p{Script=Han}]/u;

export const COLLAB_DEFAULT_LABELS: readonly LabelDef[] = Object.freeze(
  [
    { name: 'documentation', color: '0075ca', description: '文档更新与补充' },
    { name: 'dependencies', color: '0366d6', description: '依赖版本更新' },
    { name: 'duplicate', color: 'cfd3d7', description: '重复的问题或需求' },
    { name: 'wontfix', color: 'ffffff', description: '暂不计划处理' },
    { name: 'question', color: 'd876e3', description: '需要进一步说明或确认' },
  ].map((item) => Object.freeze(item))
);

export const MANAGED_GOV_LABELS: readonly LabelDef[] = Object.freeze(
  [
    { name: 'governance', color: '0052cc', description: `${MANAGED_LABEL_PREFIX}组织治理规范、配置与自动化变更` },
    { name: BRAND.labelAwaitingApproval, color: '5319e7', description: `${MANAGED_LABEL_PREFIX}前置自动化与本地独立审查已通过，待管理员批准合并` },
    { name: 'risk:low', color: '0e8a16', description: `${MANAGED_LABEL_PREFIX}低风险提示，风险以可信检查为准` },
    { name: 'risk:high', color: 'b60205', description: `${MANAGED_LABEL_PREFIX}高风险提示，风险以可信检查为准` },
    { name: 'priority:urgent', color: 'b60205', description: `${MANAGED_LABEL_PREFIX}紧急，仅在 Priority 字段不可用时使用` },
    { name: 'priority:high', color: 'd93f0b', description: `${MANAGED_LABEL_PREFIX}高优先级，仅在 Priority 字段不可用时使用` },
    { name: 'priority:medium', color: 'fbca04', description: `${MANAGED_LABEL_PREFIX}中优先级，仅在 Priority 字段不可用时使用` },
    { name: 'priority:low', color: 'c5def5', description: `${MANAGED_LABEL_PREFIX}低优先级，仅在 Priority 字段不可用时使用` },
  ].map((item) => Object.freeze(item))
);

export const DEPRECATED_DEFAULT_LABELS: readonly string[] = Object.freeze([
  'good first issue',
  'help wanted',
  'invalid',
  'bug',
  'enhancement',
  'accessibility',
]);

const RESERVED_LOWER_NAMES = new Set<string>([
  ...BRAND.nativeIssueTypes.map((t) => t.toLowerCase()),
  'draft',
  'backlog',
  'todo',
  'in progress',
  'in review',
  'done',
  'not planned',
  'duplicate',
  ...MANAGED_GOV_LABELS.map((l) => l.name.toLowerCase()),
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function hasDuplicateJsonKeys(content: string): boolean {
  const stack: Array<Set<string>> = [];
  let i = 0;
  let expectingKey = false;

  const readString = (): string => {
    const start = i;
    i++;
    while (i < content.length) {
      const ch = content[i];
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '"') {
        i++;
        return JSON.parse(content.slice(start, i)) as string;
      }
      i++;
    }
    throw new Error('JSON 字符串未闭合');
  };

  while (i < content.length) {
    const ch = content[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i++;
      continue;
    }
    if (ch === '{') {
      stack.push(new Set<string>());
      expectingKey = true;
      i++;
      continue;
    }
    if (ch === '}') {
      stack.pop();
      expectingKey = false;
      i++;
      continue;
    }
    if (ch === '[') {
      expectingKey = false;
      i++;
      continue;
    }
    if (ch === ',') {
      if (stack.length > 0) {
        // 仅在对象上下文内把逗号后视为下一个键（嵌套数组通过单独状态处理更稳妥）。
        expectingKey = true;
      }
      i++;
      continue;
    }
    if (ch === '"') {
      const value = readString();
      let j = i;
      while (j < content.length && /\s/.test(content[j])) j++;
      if (stack.length > 0 && content[j] === ':') {
        const current = stack[stack.length - 1];
        if (current.has(value)) return true;
        current.add(value);
      }
      expectingKey = false;
      continue;
    }
    void expectingKey;
    i++;
  }
  return false;
}

function parseStrictJsonObject(content: string, label: string): Record<string, unknown> {
  if (typeof content !== 'string') {
    throw new Error(`${label} 必须是文本内容`);
  }
  const byteLen = new TextEncoder().encode(content).length;
  if (byteLen > MAX_EXT_JSON_BYTES) {
    throw new Error(`${label} 大小不能超过 16 KiB`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new Error(`${label} 不是合法 JSON`);
  }
  if (!isRecord(parsed)) {
    throw new Error(`${label} 根节点必须是 JSON 对象`);
  }
  if (hasDuplicateJsonKeys(content)) {
    throw new Error(`${label} 存在重复字段`);
  }
  return parsed;
}

function validateDescription(desc: unknown, label: string, maxLen: number): string {
  if (
    typeof desc !== 'string' ||
    desc.trim() !== desc ||
    desc.length === 0 ||
    [...desc].length > maxLen ||
    !HAS_TEXT_RE.test(desc) ||
    CONTROL_CHAR_RE.test(desc) ||
    /^\[(?:Yantai|Ext)\]/i.test(desc)
  ) {
    throw new Error(`${label} 说明须包含中英文文字，限 1–${maxLen} 个字符，不能有首尾空白、控制字符或保留前缀`);
  }
  return desc;
}

export function parseExtLabels(content: string): readonly LabelDef[] {
  const data = parseStrictJsonObject(content, 'labels.json');
  const rootKeys = Object.keys(data);
  if (rootKeys.length !== 1 || !Array.isArray(data.labels)) {
    throw new Error('labels.json 根节点只能包含 labels 数组');
  }
  if (data.labels.length > MAX_EXT_ITEMS) {
    throw new Error(`labels.json 最多允许 ${MAX_EXT_ITEMS} 个派生标签`);
  }
  const seen = new Set<string>();
  return Object.freeze(
    data.labels.map((item) => {
      if (!isRecord(item) || Object.keys(item).some((k) => k !== 'name' && k !== 'color' && k !== 'description')) {
        throw new Error('labels.json 标签项只允许 name、color 和 description 字段');
      }
      const { name, color = '1d76db', description } = item;
      if (typeof name !== 'string' || name.length > 40 || !/^(?:area|module):[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) {
        throw new Error('labels.json 派生标签名称须以 area: 或 module: 开头，后接小写字母、数字或单连字符');
      }
      const lower = name.toLowerCase();
      if (RESERVED_LOWER_NAMES.has(lower) || seen.has(lower)) {
        throw new Error(`labels.json 标签名称冲突或重复：${name}`);
      }
      seen.add(lower);
      if (typeof color !== 'string' || !COLOR_RE.test(color)) {
        throw new Error(`labels.json 标签颜色须为不带 # 的六位十六进制值：${name}`);
      }
      const cleanDesc = validateDescription(description, 'labels.json', 90);
      return Object.freeze({
        name,
        color: color.toLowerCase(),
        description: `${EXT_LABEL_PREFIX}${cleanDesc}`,
      });
    })
  );
}

export function parseExtIssueTypes(content: string): readonly ExtSubtypeDef[] {
  const data = parseStrictJsonObject(content, 'issue-types.json');
  const rootKeys = Object.keys(data);
  if (rootKeys.length !== 1 || !Array.isArray(data.subtypes)) {
    throw new Error('issue-types.json 根节点只能包含 subtypes 数组');
  }
  if (data.subtypes.length > MAX_EXT_ITEMS) {
    throw new Error(`issue-types.json 最多允许 ${MAX_EXT_ITEMS} 个派生子类型`);
  }
  const allowedNatives = new Set<string>(BRAND.nativeIssueTypes);
  const seen = new Set<string>();
  return Object.freeze(
    data.subtypes.map((item) => {
      if (!isRecord(item) || Object.keys(item).some((k) => k !== 'name' && k !== 'extends' && k !== 'description')) {
        throw new Error('issue-types.json 子类型项只允许 name、extends 和 description 字段');
      }
      const { name, extends: parentType, description } = item;
      if (typeof name !== 'string' || name.length > 32 || !SLUG_RE.test(name)) {
        throw new Error('issue-types.json 子类型 name 须为 1–32 个小写字母、数字或段间单连字符');
      }
      if (seen.has(name)) {
        throw new Error(`issue-types.json 存在重复子类型：${name}`);
      }
      seen.add(name);
      if (typeof parentType !== 'string' || !allowedNatives.has(parentType)) {
        throw new Error(`issue-types.json 子类型 ${name} 的 extends 必须指向五类原生 Issue Type 之一`);
      }
      const cleanDesc = validateDescription(description, 'issue-types.json', 90);
      return Object.freeze({
        name,
        labelName: `subtype:${name}`,
        extends: parentType as NativeIssueType,
        description: `${EXT_LABEL_PREFIX}${parentType} 子类型：${cleanDesc}`,
      });
    })
  );
}

export function parseExtAgents(content: string): ExtAgentsConfig {
  const data = parseStrictJsonObject(content, 'agents.json');
  const rootKeys = Object.keys(data);
  if (rootKeys.length !== 1 || !isRecord(data.routes)) {
    throw new Error('agents.json 根节点只能包含 routes 对象');
  }
  const entries = Object.entries(data.routes);
  if (entries.length > MAX_EXT_ITEMS) {
    throw new Error(`agents.json 最多允许 ${MAX_EXT_ITEMS} 条角色路由`);
  }
  const routes: Record<string, string> = {};
  for (const [domain, agent] of entries) {
    if (!SLUG_RE.test(domain) || domain.length > 32) {
      throw new Error(`agents.json 任务域格式无效：${domain}`);
    }
    if (typeof agent !== 'string' || !AGENT_ID_RE.test(agent)) {
      throw new Error(`agents.json 角色标识格式无效：${String(agent)}`);
    }
    routes[domain] = agent;
  }
  return Object.freeze({ routes: Object.freeze(routes) });
}

export function resolveSubAgent(config: ExtAgentsConfig | null | undefined, domain: string): string {
  if (!config || typeof domain !== 'string') return BRAND.defaultSubAgent;
  if (!Object.hasOwn(config.routes, domain)) return BRAND.defaultSubAgent;
  return config.routes[domain] || BRAND.defaultSubAgent;
}

export function subtypeLabelsFromDefs(subtypes: readonly ExtSubtypeDef[]): readonly LabelDef[] {
  return Object.freeze(
    subtypes.map((s) =>
      Object.freeze({
        name: s.labelName,
        color: '5319e7',
        description: s.description,
      })
    )
  );
}

export type LabelIO = {
  list: () => Promise<unknown[]>;
  create: (label: LabelDef) => Promise<unknown>;
  update: (name: string, label: LabelDef) => Promise<unknown>;
};

type LabelSnapshot = Map<string, Record<string, unknown> | null>;

async function loadSnapshot(io: LabelIO): Promise<LabelSnapshot> {
  const rows = await io.list();
  if (!Array.isArray(rows)) throw new Error('仓库标签列表响应无效');
  const map: LabelSnapshot = new Map();
  for (const row of rows) {
    if (!isRecord(row) || typeof row.name !== 'string' || row.name.trim().length === 0) {
      throw new Error('仓库标签记录无效');
    }
    const key = row.name.toLowerCase();
    map.set(key, map.has(key) ? null : row);
  }
  return map;
}

function classifyLabelAction(snapshot: LabelSnapshot, target: LabelDef): 'create' | 'keep' | 'update' | 'conflict' {
  const row = snapshot.get(target.name.toLowerCase());
  if (row === undefined) return 'create';
  const expectedMarker = target.description.startsWith(MANAGED_LABEL_PREFIX)
    ? MANAGED_LABEL_PREFIX
    : target.description.startsWith(EXT_LABEL_PREFIX)
      ? EXT_LABEL_PREFIX
      : '';
  if (!row || row.name !== target.name || typeof row.description !== 'string') return 'conflict';
  if (expectedMarker && !row.description.startsWith(expectedMarker)) return 'conflict';
  const sameColor = typeof row.color === 'string' && row.color.toLowerCase() === target.color.toLowerCase();
  return row.description === target.description && sameColor ? 'keep' : 'update';
}

async function readBackLabels(io: LabelIO, predicate: (snapshot: LabelSnapshot) => boolean): Promise<LabelSnapshot> {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 100));
    const snapshot = await loadSnapshot(io);
    if (predicate(snapshot)) return snapshot;
  }
  throw new Error('仓库标签写后回读未通过');
}

export type ReconcileLabelsOptions = Readonly<{
  maxWrites?: number;
}>;

export type ReconcileLabelsResult = Readonly<{
  created: string[];
  updated: string[];
  conflicts: string[];
  pending: string[];
}>;

export async function reconcileLabels(
  customLabels: readonly LabelDef[],
  io: LabelIO,
  options?: ReconcileLabelsOptions
): Promise<ReconcileLabelsResult> {
  const maxWrites = options?.maxWrites ?? Number.POSITIVE_INFINITY;
  if (options?.maxWrites !== undefined && (!Number.isSafeInteger(options.maxWrites) || options.maxWrites < 0)) {
    throw new RangeError(`maxWrites 须为非负安全整数，实际为 ${String(options.maxWrites)}`);
  }

  const desired: LabelDef[] = [...MANAGED_GOV_LABELS, ...customLabels];
  const created: string[] = [];
  const updated: string[] = [];
  const conflicts: string[] = [];
  const pending: string[] = [];
  let writesUsed = 0;
  let snapshot = await loadSnapshot(io);

  for (const label of desired) {
    const decision = classifyLabelAction(snapshot, label);
    if (decision === 'conflict') {
      conflicts.push(label.name);
      continue;
    }
    if (decision === 'update') {
      if (writesUsed >= maxWrites) {
        pending.push(label.name);
        continue;
      }
      writesUsed += 1;
      await io.update(label.name, label);
      updated.push(label.name);
      continue;
    }
    if (decision === 'create') {
      if (writesUsed >= maxWrites) {
        pending.push(label.name);
        continue;
      }
      writesUsed += 1;
      try {
        await io.create(label);
        created.push(label.name);
      } catch (error) {
        if (!isRecord(error) || (error.status !== 409 && error.status !== 422)) throw error;
        // 并发创建场景下仅在回读内容完全一致时视为幂等成功。
        snapshot = await readBackLabels(io, (rows) => {
          const d = classifyLabelAction(rows, label);
          return d === 'keep' || d === 'conflict';
        });
        if (classifyLabelAction(snapshot, label) === 'conflict') {
          conflicts.push(label.name);
        }
      }
    }
  }

  if (created.length > 0 || updated.length > 0) {
    const skipped = new Set<string>([...conflicts, ...pending]);
    await readBackLabels(io, (rows) =>
      desired.every((label) => skipped.has(label.name) || classifyLabelAction(rows, label) === 'keep')
    );
  }
  return { created, updated, conflicts, pending };
}
