import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MANAGED_GOV_LABELS,
  parseExtAgents,
  parseExtIssueTypes,
  parseExtLabels,
  reconcileLabels,
  resolveSubAgent,
  subtypeLabelsFromDefs,
  type LabelDef,
} from './index.ts';

test('parseExtLabels 校验合法派生标签并拒绝重复键、未知字段与保留冲突', () => {
  const valid = parseExtLabels(
    JSON.stringify({
      labels: [
        { name: 'area:core', color: '1D76DB', description: '核心模块' },
        { name: 'module:sync', description: '同步逻辑' },
      ],
    })
  );
  assert.equal(valid.length, 2);
  assert.equal(valid[0].color, '1d76db');
  assert.equal(valid[0].description, '[Ext] 核心模块');
  assert.equal(valid[1].color, '1d76db');

  assert.throws(() => parseExtLabels('{"labels":[],"labels":[]}'), /重复字段/);
  assert.throws(
    () => parseExtLabels('{"labels":[{"name":"area:a","description":"甲","extra":1}]}'),
    /只允许/
  );
  assert.throws(
    () => parseExtLabels('{"labels":[{"name":"risk:high","description":"冒充治理标签"}]}'),
    /area:|module:/
  );
  assert.throws(
    () => parseExtLabels('{"labels":[{"name":"area:a","description":"[Yantai] 伪造前缀"}]}'),
    /保留前缀/
  );
  assert.throws(
    () => parseExtLabels(`{"labels":[{"name":"area:a","description":"${'字'.repeat(20000)}"}]}`),
    /16 KiB/
  );
});

test('parseExtIssueTypes 强制派生子类型指向五类原生 Issue Type 之一', () => {
  const valid = parseExtIssueTypes(
    JSON.stringify({
      subtypes: [
        { name: 'adr', extends: 'Design', description: '架构决策记录' },
        { name: 'perf', extends: 'Feature', description: '性能优化需求' },
      ],
    })
  );
  assert.equal(valid.length, 2);
  assert.equal(valid[0].labelName, 'subtype:adr');
  assert.equal(valid[0].extends, 'Design');
  assert.equal(subtypeLabelsFromDefs(valid)[0].name, 'subtype:adr');

  assert.throws(
    () => parseExtIssueTypes('{"subtypes":[{"name":"adr","extends":"Epic","description":"非法父类型"}]}'),
    /五类原生/
  );
  assert.throws(
    () => parseExtIssueTypes('{"subtypes":[{"name":"a","extends":"Task","description":"一"},{"name":"a","extends":"Task","description":"二"}]}'),
    /重复子类型/
  );
  assert.throws(
    () => parseExtIssueTypes('{"subtypes":[{"name":"a","extends":"Task","description":"一"},{"name":"b","extends":"Bug","name":"c","description":"二"}]}'),
    /重复字段/
  );
});

test('parseExtAgents 与 resolveSubAgent 支持默认回退 general-purpose', () => {
  const config = parseExtAgents('{"routes":{"code":"codex-dev","review":"qa-agent"}}');
  assert.equal(resolveSubAgent(config, 'code'), 'codex-dev');
  assert.equal(resolveSubAgent(config, 'review'), 'qa-agent');
  assert.equal(resolveSubAgent(config, 'docs'), 'general-purpose');
  assert.equal(resolveSubAgent(null, 'code'), 'general-purpose');

  assert.throws(() => parseExtAgents('{"routes":{"BadDomain":"agent"}}'), /任务域格式无效/);
  assert.throws(() => parseExtAgents('{"routes":{"code":"bad agent!"}}'), /角色标识格式无效/);
});

test('reconcileLabels 支持幂等创建、更新、冲突保护与并发 422 重放回读', async () => {
  const store = new Map<string, LabelDef>();
  let failOnce422 = true;
  store.set('area:legacy', { name: 'area:legacy', color: '000000', description: '手工标签无受管标记' });

  const io = {
    async list() {
      return [...store.values()];
    },
    async create(label: LabelDef) {
      if (label.name === 'governance' && failOnce422) {
        failOnce422 = false;
        store.set(label.name, label);
        throw Object.assign(new Error('already exists'), { status: 422 });
      }
      store.set(label.name, label);
      return label;
    },
    async update(name: string, label: LabelDef) {
      store.set(name, label);
      return label;
    },
  };

  const first = await reconcileLabels(
    [
      { name: 'area:legacy', color: '1d76db', description: '[Ext] 尝试接管手工标签' },
      { name: 'area:core', color: '1d76db', description: '[Ext] 核心模块' },
    ],
    io
  );
  assert.deepEqual(first.conflicts, ['area:legacy']);
  assert.ok(first.created.includes('area:core'));
  assert.equal(first.created.includes('governance'), false);
  assert.equal(store.get('governance')?.description, MANAGED_GOV_LABELS[0].description);

  const second = await reconcileLabels(
    [{ name: 'area:core', color: '1d76db', description: '[Ext] 核心模块' }],
    io
  );
  assert.deepEqual(second.created, []);
  assert.deepEqual(second.updated, []);
  assert.deepEqual(second.conflicts, []);
  assert.deepEqual(second.pending, []);
});

test('reconcileLabels 支持 maxWrites 有界分批续跑并拒绝非法上限值', async () => {
  const store = new Map<string, LabelDef>();
  const custom: LabelDef[] = [
    { name: 'area:a', color: '1d76db', description: '[Ext] 模块 A' },
    { name: 'area:b', color: '1d76db', description: '[Ext] 模块 B' },
    { name: 'area:c', color: '1d76db', description: '[Ext] 模块 C' },
  ];
  let writes = 0;
  const io = {
    async list() {
      return [...store.values()];
    },
    async create(label: LabelDef) {
      writes += 1;
      store.set(label.name, label);
      return label;
    },
    async update(name: string, label: LabelDef) {
      writes += 1;
      store.set(name, label);
      return label;
    },
  };

  await assert.rejects(() => reconcileLabels(custom, io, { maxWrites: -1 }), RangeError);
  await assert.rejects(() => reconcileLabels(custom, io, { maxWrites: 1.5 }), RangeError);

  const expectedTotal = MANAGED_GOV_LABELS.length + custom.length;
  const batch1 = await reconcileLabels(custom, io, { maxWrites: 4 });
  assert.equal(batch1.created.length, 4);
  assert.equal(writes, 4);
  assert.equal(batch1.pending.length, expectedTotal - 4);

  const batch2 = await reconcileLabels(custom, io, { maxWrites: expectedTotal });
  assert.equal(batch2.created.length, expectedTotal - 4);
  assert.deepEqual(batch2.pending, []);
  assert.deepEqual(batch2.conflicts, []);
  assert.equal(store.size, expectedTotal);

  const batch3 = await reconcileLabels(custom, io, { maxWrites: 4 });
  assert.deepEqual(batch3.created, []);
  assert.deepEqual(batch3.updated, []);
  assert.deepEqual(batch3.pending, []);
});
