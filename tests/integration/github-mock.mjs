// 有状态内存 GitHub REST 路由器，供离线端到端集成测试注入 fetchImpl 使用。
import { BRAND } from '../../packages/core/index.ts';

export async function generateEphemeralPkcs8Pem() {
  const pair = await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify']
  );
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
  let binary = '';
  for (let i = 0; i < pkcs8.length; i++) binary += String.fromCharCode(pkcs8[i]);
  const b64 = btoa(binary).match(/.{1,64}/g)?.join('\n') ?? '';
  return `-----BEGIN PRIVATE KEY-----\n${b64}\n-----END PRIVATE KEY-----`;
}

function jsonResp(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function paginate(items, url) {
  const page = Math.max(1, Number(url.searchParams.get('page') ?? '1'));
  const perPage = Math.max(1, Number(url.searchParams.get('per_page') ?? '30'));
  const start = (page - 1) * perPage;
  return items.slice(start, start + perPage);
}

function decodeBase64Utf8(b64) {
  return Buffer.from(b64.replace(/\s+/g, ''), 'base64').toString('utf8');
}

function encodeBase64Utf8(text) {
  return Buffer.from(text, 'utf8').toString('base64');
}

export function createStatefulGitHubMock(options = {}) {
  const realisticGithub = Boolean(options.realisticGithub);
  const repos = new Map();
  const repoAutoFixes = new Map(); // repo -> { enabled, paused }
  const repoPvr = new Map(); // repo -> { enabled }
  const repoActionsPerms = new Map(); // repo -> { enabled, allowed_actions, sha_pinning_required }
  const repoWorkflowPerms = new Map(); // repo -> { default_workflow_permissions, can_approve_pull_request_reviews }
  const refs = new Map(); // repo -> Map<branch, sha>
  const files = new Map(); // repo -> Map<refOrMain, Map<path, content>>
  const trees = new Map(); // treeSha -> Map<path, content>
  const commitsMeta = new Map(); // commitSha -> { treeSha, parentSha }
  const rulesets = new Map(); // repo -> Array<object>
  const labels = new Map(); // repo -> Array<{name, color, description}>
  const milestones = new Map(); // repo -> Array<object>
  const issues = new Map(); // repo -> Array<object>
  const blockedBy = new Map(); // `${repo}#${num}` -> Array<object>
  const pulls = new Map(); // repo -> Array<object>
  const pullFiles = new Map(); // `${repo}#${num}` -> Array<object>
  const pullCommits = new Map(); // `${repo}#${num}` -> Array<object>
  const pullComments = new Map(); // `${repo}#${num}` -> Array<object>
  const pullReviews = new Map(); // `${repo}#${num}` -> Array<object>
  const checkRuns = new Map(); // `${repo}@${sha}` -> Array<object>
  const memberships = new Map(); // login -> { state, role }
  const mintedTokens = [];
  const tokenToAppId = new Map();
  const installationToAppId = new Map([
    [1, 101],
    [2, 103],
    [3, 102],
    [4, 104],
  ]);
  const writeRequests = [];
  const hooks = {
    onBeforeReread: null,
  };

  let nextRepoId = 6001;
  let nextRulesetId = 1;
  let nextMilestoneNo = 1;
  let nextIssueNo = 1;
  let nextPrNo = 1;
  let nextCommitSeq = 1;
  let nextTreeSeq = 1;
  let nextTokenSeq = 1;
  let pullReadCount = 0;

  const ensureMap = (map, key, factory) => {
    if (!map.has(key)) map.set(key, factory());
    return map.get(key);
  };

  function getFileBucket(repo, ref) {
    const repoFiles = ensureMap(files, repo, () => new Map());
    if (repoFiles.has(ref)) return repoFiles.get(ref);
    if (repoFiles.has('main')) return repoFiles.get('main');
    const empty = new Map();
    repoFiles.set('main', empty);
    return empty;
  }

  function addRepo(name, overrides = {}) {
    const repo = {
      id: overrides.id ?? nextRepoId++,
      name,
      owner: { login: overrides.owner ?? BRAND.orgName },
      private: Boolean(overrides.private),
      fork: Boolean(overrides.fork),
      archived: Boolean(overrides.archived),
      default_branch: overrides.default_branch ?? 'main',
      object_format: overrides.object_format ?? 'sha256',
      size: overrides.size ?? 0,
      has_issues: overrides.has_issues ?? true,
      has_wiki: false,
    };
    repos.set(name, repo);
    ensureMap(refs, name, () => new Map());
    ensureMap(files, name, () => new Map());
    ensureMap(rulesets, name, () => []);
    ensureMap(labels, name, () => []);
    ensureMap(milestones, name, () => []);
    ensureMap(issues, name, () => []);
    ensureMap(pulls, name, () => []);
    repoAutoFixes.set(name, { enabled: !realisticGithub, paused: false });
    repoPvr.set(name, { enabled: !realisticGithub });
    repoActionsPerms.set(
      name,
      realisticGithub
        ? { enabled: true, allowed_actions: 'all', sha_pinning_required: false }
        : { enabled: true, allowed_actions: 'selected', sha_pinning_required: true }
    );
    repoWorkflowPerms.set(
      name,
      realisticGithub
        ? { default_workflow_permissions: 'write', can_approve_pull_request_reviews: true }
        : { default_workflow_permissions: 'read', can_approve_pull_request_reviews: false }
    );
    return repo;
  }

  function setFile(repo, path, content, ref = 'main') {
    const repoFiles = ensureMap(files, repo, () => new Map());
    const bucket = ensureMap(repoFiles, ref, () => new Map());
    bucket.set(path, content);
  }

  function setBranchSha(repo, branch, sha) {
    ensureMap(refs, repo, () => new Map()).set(branch, sha);
    const repoFiles = ensureMap(files, repo, () => new Map());
    if (!repoFiles.has(sha) && repoFiles.has('main')) {
      repoFiles.set(sha, new Map(repoFiles.get('main')));
    }
    commitsMeta.set(sha, { treeSha: sha, parentSha: null });
    trees.set(sha, new Map(getFileBucket(repo, sha)));
  }

  function addIssue(repo, input) {
    const number = input.number ?? nextIssueNo++;
    if (number >= nextIssueNo) nextIssueNo = number + 1;
    const ms = input.milestone
      ? (milestones.get(repo) ?? []).find((m) => m.number === input.milestone) ?? { number: input.milestone, title: '', state: 'open' }
      : null;
    const issue = {
      number,
      state: input.state ?? 'open',
      title: input.title ?? '默认任务',
      body: input.body ?? '交付目标说明。',
      type: input.type === null ? null : { name: input.type ?? 'Task' },
      labels: (input.labels ?? []).map((name) => ({ name })),
      milestone: ms ? { number: ms.number, title: ms.title, state: ms.state } : null,
      pull_request: input.isPullRequest ? {} : undefined,
    };
    ensureMap(issues, repo, () => []).push(issue);
    return issue;
  }

  function addPull(repo, input) {
    const number = input.number ?? nextPrNo++;
    if (number >= nextPrNo) nextPrNo = number + 1;
    const pr = {
      number,
      state: input.state ?? 'open',
      draft: Boolean(input.draft),
      title: input.title ?? 'feat(core): 默认变更',
      body: input.body ?? 'Refs #1\n',
      base: { ref: input.baseRef ?? 'main', sha: input.baseSha ?? 'a'.repeat(40) },
      head: { ref: input.headRef ?? 'feat/1-default', sha: input.headSha ?? 'b'.repeat(40) },
      user: { login: input.authorLogin ?? 'alice' },
      labels: (input.labels ?? []).map((name) => ({ name })),
    };
    ensureMap(pulls, repo, () => []).push(pr);
    return pr;
  }

  const fetchImpl = async (rawUrl, init = {}) => {
    const url = new URL(String(rawUrl));
    const method = String(init.method ?? 'GET').toUpperCase();
    const bodyObj = typeof init.body === 'string' && init.body.length > 0 ? JSON.parse(init.body) : null;

    // 令牌签发。
    const tokenMatch = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(url.pathname);
    if (method === 'POST' && tokenMatch) {
      const auth = String(init.headers?.authorization ?? init.headers?.Authorization ?? '');
      if (!auth.startsWith('Bearer ')) return jsonResp({ message: 'missing jwt' }, 401);
      const tok = `ghs_mock_${nextTokenSeq++}`;
      const instId = Number(tokenMatch[1]);
      tokenToAppId.set(tok, installationToAppId.get(instId) ?? 101);
      mintedTokens.push({
        installationId: instId,
        repositories: bodyObj?.repositories,
        permissions: bodyObj?.permissions,
      });
      return jsonResp({ token: tok }, 201);
    }

    if (method !== 'GET') {
      writeRequests.push({ method, path: url.pathname, body: bodyObj });
    }

    // 组织成员身份与仓库列表。
    const memberMatch = /^\/orgs\/([^/]+)\/memberships\/([^/]+)$/.exec(url.pathname);
    if (method === 'GET' && memberMatch) {
      const login = decodeURIComponent(memberMatch[2]);
      const mem = memberships.get(login);
      if (!mem) return jsonResp({ message: 'not found' }, 404);
      return jsonResp(mem);
    }
    if (method === 'GET' && url.pathname === `/orgs/${BRAND.orgName}/repos`) {
      return jsonResp(paginate([...repos.values()], url));
    }

    const repoMatch = /^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/.exec(url.pathname);
    if (!repoMatch) {
      return jsonResp({ message: `unmocked route ${method} ${url.pathname}` }, 404);
    }
    const repoName = repoMatch[2];
    const sub = repoMatch[3] ?? '';
    const repo = repos.get(repoName);
    if (!repo) return jsonResp({ message: 'repo not found' }, 404);

    if (sub === '' && method === 'GET') return jsonResp(repo);
    if (sub === '' && method === 'PATCH') {
      Object.assign(repo, bodyObj ?? {});
      return jsonResp(repo);
    }
    if (sub === '/branches' && method === 'GET') {
      const repoRefs = refs.get(repoName) ?? new Map();
      const list = [...repoRefs.entries()].map(([name, sha]) => ({
        name,
        commit: { sha },
      }));
      return jsonResp(paginate(list, url));
    }
    if (sub === '/commits' && method === 'GET') {
      const shaParam = url.searchParams.get('sha') ?? 'main';
      const repoRefs = refs.get(repoName) ?? new Map();
      let cursor = repoRefs.get(shaParam) ?? shaParam;
      const out = [];
      const seen = new Set();
      while (cursor && !seen.has(cursor) && commitsMeta.has(cursor)) {
        seen.add(cursor);
        const meta = commitsMeta.get(cursor);
        out.push({
          sha: cursor,
          commit: { message: meta.message ?? '' },
          author: meta.authorLogin ? { login: meta.authorLogin } : null,
        });
        cursor = meta.parentSha;
      }
      return jsonResp(paginate(out, url));
    }
    if (sub === '/vulnerability-alerts' && method === 'PUT') return new Response(null, { status: 204 });
    if (sub === '/automated-security-fixes' && method === 'PUT') {
      repoAutoFixes.set(repoName, { enabled: true, paused: false });
      return new Response(null, { status: 204 });
    }
    if (sub === '/automated-security-fixes' && method === 'GET') {
      return jsonResp(repoAutoFixes.get(repoName) ?? { enabled: true, paused: false });
    }
    if (sub === '/private-vulnerability-reporting' && method === 'PUT') {
      repoPvr.set(repoName, { enabled: true });
      return new Response(null, { status: 204 });
    }
    if (sub === '/private-vulnerability-reporting' && method === 'GET') {
      return jsonResp(repoPvr.get(repoName) ?? { enabled: true });
    }
    if (sub === '/actions/permissions/workflow' && method === 'PUT') {
      repoWorkflowPerms.set(repoName, {
        default_workflow_permissions: bodyObj?.default_workflow_permissions ?? 'read',
        can_approve_pull_request_reviews: Boolean(bodyObj?.can_approve_pull_request_reviews),
      });
      return new Response(null, { status: 204 });
    }
    if (sub === '/actions/permissions/workflow' && method === 'GET') {
      return jsonResp(
        repoWorkflowPerms.get(repoName) ?? {
          default_workflow_permissions: 'read',
          can_approve_pull_request_reviews: false,
        }
      );
    }
    if (sub === '/actions/permissions' && method === 'GET') {
      return jsonResp(
        repoActionsPerms.get(repoName) ?? {
          enabled: true,
          allowed_actions: 'selected',
          sha_pinning_required: true,
        }
      );
    }
    if (sub === '/actions/permissions' && method === 'PUT') {
      repoActionsPerms.set(repoName, {
        enabled: bodyObj?.enabled !== false,
        allowed_actions: bodyObj?.allowed_actions ?? 'selected',
        sha_pinning_required: Boolean(bodyObj?.sha_pinning_required),
      });
      return new Response(null, { status: 204 });
    }

    // Rulesets
    if (sub === '/rulesets' && method === 'GET') {
      const list = rulesets.get(repoName) ?? [];
      if (realisticGithub) {
        return jsonResp(list.map((r) => ({ id: r.id, name: r.name, target: r.target, enforcement: r.enforcement })));
      }
      return jsonResp(list);
    }
    if (sub === '/rulesets' && method === 'POST') {
      const created = { ...bodyObj, id: nextRulesetId++, source_type: 'Repository', source: `${BRAND.orgName}/${repoName}` };
      ensureMap(rulesets, repoName, () => []).push(created);
      return jsonResp(created, 201);
    }
    const rsIdMatch = /^\/rulesets\/(\d+)$/.exec(sub);
    if (rsIdMatch && method === 'GET') {
      const id = Number(rsIdMatch[1]);
      const found = (rulesets.get(repoName) ?? []).find((r) => r.id === id);
      if (!found) return jsonResp({ message: 'not found' }, 404);
      return jsonResp(found);
    }
    if (rsIdMatch && method === 'PUT') {
      const id = Number(rsIdMatch[1]);
      const list = ensureMap(rulesets, repoName, () => []);
      const idx = list.findIndex((r) => r.id === id);
      const updated = { ...bodyObj, id, source_type: 'Repository', source: `${BRAND.orgName}/${repoName}` };
      if (idx >= 0) list[idx] = updated;
      else list.push(updated);
      return jsonResp(updated);
    }

    // Labels
    if (sub === '/labels' && method === 'GET') return jsonResp(paginate(labels.get(repoName) ?? [], url));
    if (sub === '/labels' && method === 'POST') {
      const list = ensureMap(labels, repoName, () => []);
      if (list.some((l) => l.name.toLowerCase() === String(bodyObj.name ?? '').toLowerCase())) {
        return jsonResp({ message: 'Validation Failed', errors: [{ code: 'already_exists' }] }, 422);
      }
      list.push({ ...bodyObj });
      return jsonResp(bodyObj, 201);
    }
    const labelPatchMatch = /^\/labels\/(.+)$/.exec(sub);
    if (labelPatchMatch && method === 'PATCH') {
      const name = decodeURIComponent(labelPatchMatch[1]);
      const list = ensureMap(labels, repoName, () => []);
      const idx = list.findIndex((l) => l.name.toLowerCase() === name.toLowerCase());
      if (idx >= 0) list[idx] = { ...list[idx], ...bodyObj };
      else list.push({ ...bodyObj });
      return jsonResp(bodyObj);
    }

    // Milestones
    if (sub === '/milestones' && method === 'GET') return jsonResp(paginate(milestones.get(repoName) ?? [], url));
    if (sub === '/milestones' && method === 'POST') {
      const m = { number: nextMilestoneNo++, title: bodyObj.title, description: bodyObj.description ?? '', state: 'open' };
      ensureMap(milestones, repoName, () => []).push(m);
      return jsonResp(m, 201);
    }
    const msPatchMatch = /^\/milestones\/(\d+)$/.exec(sub);
    if (msPatchMatch && method === 'PATCH') {
      const num = Number(msPatchMatch[1]);
      const m = (milestones.get(repoName) ?? []).find((x) => x.number === num);
      if (!m) return jsonResp({ message: 'not found' }, 404);
      Object.assign(m, bodyObj);
      return jsonResp(m);
    }

    // Issues, comments, labels, blocked_by
    if (sub === '/issues' && method === 'GET') {
      const state = url.searchParams.get('state') ?? 'open';
      const list = (issues.get(repoName) ?? []).filter((i) => state === 'all' || i.state === state);
      return jsonResp(paginate(list, url));
    }
    if (sub === '/issues' && method === 'POST') {
      const created = addIssue(repoName, {
        title: bodyObj.title,
        body: bodyObj.body,
        type: bodyObj.type,
        labels: bodyObj.labels,
        milestone: bodyObj.milestone,
      });
      return jsonResp(created, 201);
    }
    const issueBlockedMatch = /^\/issues\/(\d+)\/dependencies\/blocked_by$/.exec(sub);
    if (issueBlockedMatch && method === 'GET') {
      const list = blockedBy.get(`${repoName}#${issueBlockedMatch[1]}`) ?? [];
      return jsonResp(paginate(list, url));
    }
    const issueCommentsMatch = /^\/issues\/(\d+)\/comments$/.exec(sub);
    if (issueCommentsMatch && method === 'GET') {
      const list = pullComments.get(`${repoName}#${issueCommentsMatch[1]}`) ?? [];
      return jsonResp(paginate(list, url));
    }
    const issueLabelsMatch = /^\/issues\/(\d+)\/labels$/.exec(sub);
    if (issueLabelsMatch && method === 'POST') {
      const pr = (pulls.get(repoName) ?? []).find((p) => p.number === Number(issueLabelsMatch[1]));
      if (pr) {
        const names = new Set(pr.labels.map((l) => l.name));
        for (const l of bodyObj.labels ?? []) names.add(l);
        pr.labels = [...names].map((name) => ({ name }));
      }
      return jsonResp(pr?.labels ?? []);
    }
    const issueLabelDelMatch = /^\/issues\/(\d+)\/labels\/(.+)$/.exec(sub);
    if (issueLabelDelMatch && method === 'DELETE') {
      const target = decodeURIComponent(issueLabelDelMatch[2]);
      const pr = (pulls.get(repoName) ?? []).find((p) => p.number === Number(issueLabelDelMatch[1]));
      if (pr) pr.labels = pr.labels.filter((l) => l.name !== target);
      return new Response(null, { status: 204 });
    }
    const issueDetailMatch = /^\/issues\/(\d+)$/.exec(sub);
    if (issueDetailMatch && method === 'GET') {
      const item = (issues.get(repoName) ?? []).find((i) => i.number === Number(issueDetailMatch[1]));
      if (!item) return jsonResp({ message: 'not found' }, 404);
      return jsonResp(item);
    }
    if (issueDetailMatch && method === 'PATCH') {
      const item = (issues.get(repoName) ?? []).find((i) => i.number === Number(issueDetailMatch[1]));
      if (!item) return jsonResp({ message: 'not found' }, 404);
      if (typeof bodyObj.state === 'string') item.state = bodyObj.state;
      if (typeof bodyObj.state_reason === 'string') item.state_reason = bodyObj.state_reason;
      const ms = item.milestone
        ? (milestones.get(repoName) ?? []).find((m) => m.number === item.milestone.number)
        : null;
      return jsonResp({
        ...item,
        milestone: ms ? { number: ms.number, title: ms.title, state: ms.state } : item.milestone,
      });
    }

    // Contents
    const contentMatch = /^\/contents\/(.+)$/.exec(sub);
    if (contentMatch && method === 'GET') {
      const filePath = contentMatch[1];
      const ref = url.searchParams.get('ref') ?? 'main';
      const bucket = getFileBucket(repoName, ref);
      if (!bucket.has(filePath)) return jsonResp({ message: 'not found' }, 404);
      return jsonResp({ path: filePath, content: encodeBase64Utf8(bucket.get(filePath)) });
    }
    if (contentMatch && method === 'PUT') {
      const filePath = contentMatch[1];
      const branch = bodyObj.branch ?? 'main';
      const decoded = decodeBase64Utf8(bodyObj.content);
      const repoFiles = ensureMap(files, repoName, () => new Map());
      const bucket = ensureMap(repoFiles, branch, () => new Map());
      bucket.set(filePath, decoded);
      const prevSha = (refs.get(repoName) ?? new Map()).get(branch) ?? null;
      const sha = String(nextCommitSeq++).padStart(repo.object_format === 'sha1' ? 40 : 64, '1');
      if (repo.object_format === 'empty') repo.object_format = 'sha256';
      const auth = String(init.headers?.authorization ?? init.headers?.Authorization ?? '');
      const tok = auth.replace(/^Bearer\s+/i, '');
      const appId = tokenToAppId.get(tok);
      const authorLogin = appId === 103 ? `${BRAND.appSlugs.writer}[bot]` : 'alice';
      ensureMap(refs, repoName, () => new Map()).set(branch, sha);
      repoFiles.set(sha, new Map(bucket));
      const treeSha = String(nextTreeSeq++).padStart(40, '2');
      commitsMeta.set(sha, {
        treeSha,
        parentSha: prevSha,
        message: String(bodyObj.message ?? ''),
        authorLogin,
      });
      trees.set(treeSha, new Map(bucket));
      return jsonResp({ commit: { sha, tree: { sha: treeSha } } }, 201);
    }

    // Git refs / commits / trees
    const gitRefGetMatch = /^\/git\/ref\/heads\/(.+)$/.exec(sub);
    if (gitRefGetMatch && method === 'GET') {
      const sha = (refs.get(repoName) ?? new Map()).get(gitRefGetMatch[1]);
      if (!sha) return jsonResp({ message: 'not found' }, 404);
      return jsonResp({ ref: `refs/heads/${gitRefGetMatch[1]}`, object: { sha } });
    }
    const gitCommitGetMatch = /^\/git\/commits\/([^/]+)$/.exec(sub);
    if (gitCommitGetMatch && method === 'GET') {
      const meta = commitsMeta.get(gitCommitGetMatch[1]) ?? { treeSha: gitCommitGetMatch[1], parentSha: null };
      return jsonResp({ sha: gitCommitGetMatch[1], tree: { sha: meta.treeSha } });
    }
    if (sub === '/git/trees' && method === 'POST') {
      const baseTree = trees.get(bodyObj.base_tree) ?? new Map();
      const next = new Map(baseTree);
      for (const entry of bodyObj.tree ?? []) {
        next.set(entry.path, entry.content);
      }
      const treeSha = String(nextTreeSeq++).padStart(40, '2');
      trees.set(treeSha, next);
      return jsonResp({ sha: treeSha }, 201);
    }
    if (sub === '/git/commits' && method === 'POST') {
      const sha = String(nextCommitSeq++).padStart(repo.object_format === 'sha1' ? 40 : 64, '3');
      const auth = String(init.headers?.authorization ?? init.headers?.Authorization ?? '');
      const tok = auth.replace(/^Bearer\s+/i, '');
      const appId = tokenToAppId.get(tok);
      const authorLogin = appId === 103 ? `${BRAND.appSlugs.writer}[bot]` : 'alice';
      commitsMeta.set(sha, {
        treeSha: bodyObj.tree,
        parentSha: bodyObj.parents?.[0] ?? null,
        message: String(bodyObj.message ?? ''),
        authorLogin,
      });
      const repoFiles = ensureMap(files, repoName, () => new Map());
      repoFiles.set(sha, new Map(trees.get(bodyObj.tree) ?? new Map()));
      return jsonResp({ sha }, 201);
    }
    if (sub === '/git/refs' && method === 'POST') {
      const branch = String(bodyObj.ref).replace(/^refs\/heads\//, '');
      ensureMap(refs, repoName, () => new Map()).set(branch, bodyObj.sha);
      return jsonResp({ ref: bodyObj.ref, object: { sha: bodyObj.sha } }, 201);
    }
    const gitRefModMatch = /^\/git\/refs\/heads\/(.+)$/.exec(sub);
    if (gitRefModMatch && method === 'PATCH') {
      ensureMap(refs, repoName, () => new Map()).set(gitRefModMatch[1], bodyObj.sha);
      return jsonResp({ ref: `refs/heads/${gitRefModMatch[1]}`, object: { sha: bodyObj.sha } });
    }
    if (gitRefModMatch && method === 'DELETE') {
      ensureMap(refs, repoName, () => new Map()).delete(gitRefModMatch[1]);
      return new Response(null, { status: 204 });
    }

    // Pull Requests
    if (sub === '/pulls' && method === 'GET') {
      const state = url.searchParams.get('state') ?? 'open';
      const headFilter = url.searchParams.get('head');
      let list = (pulls.get(repoName) ?? []).filter((p) => state === 'all' || p.state === state);
      if (headFilter) {
        const branch = headFilter.includes(':') ? headFilter.split(':')[1] : headFilter;
        list = list.filter((p) => p.head.ref === branch);
      }
      return jsonResp(paginate(list, url));
    }
    if (sub === '/pulls' && method === 'POST') {
      const headSha = (refs.get(repoName) ?? new Map()).get(bodyObj.head) ?? 'b'.repeat(40);
      const baseSha = (refs.get(repoName) ?? new Map()).get(bodyObj.base) ?? 'a'.repeat(40);
      const created = addPull(repoName, {
        title: bodyObj.title,
        body: bodyObj.body,
        baseRef: bodyObj.base,
        baseSha,
        headRef: bodyObj.head,
        headSha,
        authorLogin: `${BRAND.appSlugs.writer}[bot]`,
      });
      ensureMap(pullCommits, `${repoName}#${created.number}`, () => []).push({
        sha: headSha,
        commit: { message: bodyObj.title, verification: { verified: true } },
        author: { login: `${BRAND.appSlugs.writer}[bot]` },
      });
      return jsonResp(created, 201);
    }
    const prFilesMatch = /^\/pulls\/(\d+)\/files$/.exec(sub);
    if (prFilesMatch && method === 'GET') {
      return jsonResp(paginate(pullFiles.get(`${repoName}#${prFilesMatch[1]}`) ?? [], url));
    }
    const prCommitsMatch = /^\/pulls\/(\d+)\/commits$/.exec(sub);
    if (prCommitsMatch && method === 'GET') {
      return jsonResp(paginate(pullCommits.get(`${repoName}#${prCommitsMatch[1]}`) ?? [], url));
    }
    const prReviewsMatch = /^\/pulls\/(\d+)\/reviews$/.exec(sub);
    if (prReviewsMatch && method === 'POST') {
      ensureMap(pullReviews, `${repoName}#${prReviewsMatch[1]}`, () => []).push({ ...bodyObj });
      return jsonResp({ id: 1 }, 201);
    }
    const prMergeMatch = /^\/pulls\/(\d+)\/merge$/.exec(sub);
    if (prMergeMatch && method === 'PUT') {
      const pr = (pulls.get(repoName) ?? []).find((p) => p.number === Number(prMergeMatch[1]));
      if (!pr) return jsonResp({ message: 'not found' }, 404);
      if (bodyObj?.sha && bodyObj.sha !== pr.head.sha) {
        return jsonResp({ message: 'head sha mismatch' }, 409);
      }
      const mergeSha = String(nextCommitSeq++).padStart(repo.object_format === 'sha1' ? 40 : 64, 'f');
      const prevMainSha = (refs.get(repoName) ?? new Map()).get(pr.base.ref) ?? null;
      const repoFiles = ensureMap(files, repoName, () => new Map());
      const mergedBucket = new Map(repoFiles.get(pr.head.sha) ?? repoFiles.get(pr.base.ref) ?? repoFiles.get('main') ?? []);
      repoFiles.set(pr.base.ref, mergedBucket);
      repoFiles.set('main', new Map(mergedBucket));
      repoFiles.set(mergeSha, new Map(mergedBucket));
      ensureMap(refs, repoName, () => new Map()).set(pr.base.ref, mergeSha);
      const treeSha = String(nextTreeSeq++).padStart(40, '2');
      trees.set(treeSha, new Map(mergedBucket));
      commitsMeta.set(mergeSha, {
        treeSha,
        parentSha: prevMainSha,
        message: String(bodyObj?.commit_title ?? pr.title),
        authorLogin: `${BRAND.appSlugs.merger}[bot]`,
      });
      pr.state = 'closed';
      pr.merged_at = '2026-12-26T08:00:00Z';
      pr.merge_commit_sha = mergeSha;
      return jsonResp({ sha: mergeSha, merged: true });
    }
    const prDetailMatch = /^\/pulls\/(\d+)$/.exec(sub);
    if (prDetailMatch && method === 'GET') {
      const pr = (pulls.get(repoName) ?? []).find((p) => p.number === Number(prDetailMatch[1]));
      if (!pr) return jsonResp({ message: 'not found' }, 404);
      pullReadCount++;
      if (hooks.onBeforeReread) hooks.onBeforeReread(pullReadCount, pr);
      return jsonResp(pr);
    }

    // Check runs
    const checkListMatch = /^\/commits\/([^/]+)\/check-runs$/.exec(sub);
    if (checkListMatch && method === 'GET') {
      return jsonResp({ check_runs: checkRuns.get(`${repoName}@${checkListMatch[1]}`) ?? [] });
    }
    if (sub === '/check-runs' && method === 'POST') {
      const auth = String(init.headers?.authorization ?? init.headers?.Authorization ?? '');
      const tok = auth.replace(/^Bearer\s+/i, '');
      const appId = tokenToAppId.get(tok) ?? 101;
      const key = `${repoName}@${bodyObj.head_sha}`;
      const list = ensureMap(checkRuns, key, () => []);
      list.push({
        name: bodyObj.name,
        status: bodyObj.status,
        conclusion: bodyObj.conclusion,
        app: { id: appId },
        completed_at: '2026-12-25T10:00:00Z',
        output: bodyObj.output,
      });
      return jsonResp({ id: list.length }, 201);
    }

    return jsonResp({ message: `unmocked repo route ${method} ${sub}` }, 404);
  };

  function pushBusinessCommit(repoName, branch, fileMap, message = 'feat: 业务提交', authorLogin = 'alice') {
    const repo = repos.get(repoName);
    if (!repo) throw new Error(`missing repo ${repoName}`);
    const repoFiles = ensureMap(files, repoName, () => new Map());
    const repoRefs = ensureMap(refs, repoName, () => new Map());
    const parentSha = repoRefs.get(branch) ?? repoRefs.get('main') ?? null;
    const baseBucket = new Map(repoFiles.get(branch) ?? repoFiles.get('main') ?? []);
    for (const [k, v] of Object.entries(fileMap)) baseBucket.set(k, v);
    const sha = String(nextCommitSeq++).padStart(repo.object_format === 'sha1' ? 40 : 64, 'e');
    const treeSha = String(nextTreeSeq++).padStart(40, '2');
    repoFiles.set(branch, baseBucket);
    repoFiles.set(sha, new Map(baseBucket));
    repoRefs.set(branch, sha);
    trees.set(treeSha, new Map(baseBucket));
    commitsMeta.set(sha, { treeSha, parentSha, message, authorLogin });
    return sha;
  }

  return {
    fetchImpl,
    repos,
    refs,
    files,
    rulesets,
    labels,
    milestones,
    issues,
    blockedBy,
    pulls,
    pullFiles,
    pullCommits,
    pullComments,
    pullReviews,
    checkRuns,
    memberships,
    mintedTokens,
    writeRequests,
    hooks,
    addRepo,
    setFile,
    setBranchSha,
    addIssue,
    addPull,
    pushBusinessCommit,
    resetWrites() {
      writeRequests.length = 0;
    },
    resetPullReads() {
      pullReadCount = 0;
    },
  };
}
