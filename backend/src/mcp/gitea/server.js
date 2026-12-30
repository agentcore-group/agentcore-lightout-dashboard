import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod/v4';

export const SERVER_NAME = 'gitea-mcp';
export const SERVER_VERSION = '0.1.0';

function cfg(env) {
  return {
    base: String(env.GITEA_BASE_URL || 'http://gitea:3000').replace(/\/+$/, ''),
    publicUrl: String(env.GITEA_PUBLIC_URL || env.GITEA_BASE_URL || '').replace(/\/+$/, ''),
    token: String(env.GITEA_TOKEN || ''),
    user: String(env.GITEA_USER || ''),
    password: String(env.GITEA_PASSWORD || ''),
    org: String(env.GITEA_ORG || 'hdq'),
  };
}

async function api(env, method, path, body) {
  const c = cfg(env);
  const auth = c.token ? 'token ' + c.token
    : (c.user && c.password) ? 'Basic ' + Buffer.from(`${c.user}:${c.password}`).toString('base64') : '';
  if (!auth) throw new Error('GITEA_TOKEN 或 GITEA_USER/GITEA_PASSWORD 未配置：gitea 凭证缺失');
  const res = await fetch(c.base + '/api/v1' + path, {
    method,
    headers: { Authorization: auth, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  let j = {};
  try { j = JSON.parse(text); } catch { /* 非 JSON */ }
  if (!res.ok) throw new Error(`Gitea ${method} ${path} → ${res.status} ${j.message || text.slice(0, 200)}`);
  return j;
}

const ok = payload => ({ content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] });
const repoPath = (c, repo) => `/repos/${c.org}/${repo}`;

export function createMcpServer(options = {}) {
  const env = options.env || process.env;
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });

  server.registerTool('get_current_gitea_user', {
    title: '当前 Gitea 用户与 clone 基址',
    description: '返回 Gitea 当前凭证用户（httpsCloneUsername）与公网 clone 基址，供 git clone/推送使用。',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  }, async () => {
    const c = cfg(env);
    const u = await api(env, 'GET', '/user');
    return ok({ httpsCloneUsername: u.login, baseUrl: c.publicUrl, org: c.org });
  });

  server.registerTool('create_repository', {
    title: '创建代码库',
    description: '在 Gitea 组织下创建代码库（默认 main 基线、私有）。',
    inputSchema: { name: z.string().trim().min(1), description: z.string().optional(), private: z.boolean().optional() },
  }, async ({ name, description, private: priv }) => {
    const c = cfg(env);
    const r = await api(env, 'POST', `/orgs/${c.org}/repos`, { name, description: description || '', private: priv !== false, auto_init: true, default_branch: 'main' });
    return ok({ id: r.id, name: r.name, cloneUrl: `${c.publicUrl}/${c.org}/${r.name}.git`, defaultBranch: r.default_branch });
  });

  server.registerTool('list_repositories', {
    title: '列出组织代码库',
    description: '列出 Gitea 组织下代码库（含 clone 地址与默认分支）。',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  }, async () => {
    const c = cfg(env);
    const list = await api(env, 'GET', `/orgs/${c.org}/repos?limit=50`);
    return ok(list.map(r => ({ id: r.id, name: r.name, cloneUrl: `${c.publicUrl}/${c.org}/${r.name}.git`, defaultBranch: r.default_branch })));
  });

  server.registerTool('get_clone_url', {
    title: '查询 clone 地址',
    description: '返回指定代码库的 HTTP clone 地址与默认分支。',
    inputSchema: { repo: z.string().trim().min(1) },
    annotations: { readOnlyHint: true },
  }, async ({ repo }) => {
    const c = cfg(env);
    const r = await api(env, 'GET', repoPath(c, repo));
    return ok({ cloneUrl: `${c.publicUrl}/${c.org}/${r.name}.git`, defaultBranch: r.default_branch });
  });

  server.registerTool('create_branch', {
    title: '创建需求分支',
    description: '从基线（默认 main）创建 feat 分支（一需求一分支）。',
    inputSchema: { repo: z.string().trim().min(1), branch: z.string().trim().min(1), from: z.string().optional() },
  }, async ({ repo, branch, from }) => {
    const c = cfg(env);
    const base = from || 'main';
    const b = await api(env, 'GET', `${repoPath(c, repo)}/branches/${encodeURIComponent(base)}`);
    const r = await api(env, 'POST', `${repoPath(c, repo)}/branches`, { new_branch_name: branch, old_branch_name: base });
    return ok({ branch: r.name, from: base, commit: b.commit.id });
  });

  server.registerTool('create_pull_request', {
    title: '创建 MR',
    description: '创建合入 main 的 pull request（默认留人工/TL 评审）。',
    inputSchema: { repo: z.string().trim().min(1), head: z.string().trim().min(1), title: z.string().trim().min(1), body: z.string().optional(), base: z.string().optional() },
  }, async ({ repo, head, title, body, base }) => {
    const c = cfg(env);
    const pr = await api(env, 'POST', `${repoPath(c, repo)}/pulls`, { head, base: base || 'main', title, body: body || '' });
    return ok({ index: pr.number, url: pr.html_url, state: pr.state });
  });

  server.registerTool('list_pull_requests', {
    title: '列出 MR',
    description: '列出代码库 pull request（state=open/closed/all）。',
    inputSchema: { repo: z.string().trim().min(1), state: z.enum(['open', 'closed', 'all']).optional() },
    annotations: { readOnlyHint: true },
  }, async ({ repo, state }) => {
    const c = cfg(env);
    const list = await api(env, 'GET', `${repoPath(c, repo)}/pulls?state=${state || 'open'}&limit=50`);
    return ok(list.map(p => ({ index: p.number, title: p.title, state: p.state, head: p.head.ref, url: p.html_url })));
  });

  server.registerTool('merge_pull_request', {
    title: '合并 MR（TL 守门）',
    description: '合并指定 pull request 到基线；仅 TL 评审通过后调用。',
    inputSchema: { repo: z.string().trim().min(1), index: z.number().int().positive(), message: z.string().optional() },
  }, async ({ repo, index, message }) => {
    const c = cfg(env);
    await api(env, 'POST', `${repoPath(c, repo)}/pulls/${index}/merge`, { Do: 'merge', merge_message_field: message || `merge PR !${index}` });
    return ok({ merged: true, index });
  });

  server.registerTool('protect_main', {
    title: '保护 main 分支',
    description: '禁直推 main、MR 必需且至少 1 审批（允许自审口径由 TL 掌握）。',
    inputSchema: { repo: z.string().trim().min(1) },
  }, async ({ repo }) => {
    const c = cfg(env);
    const r = await api(env, 'POST', `${repoPath(c, repo)}/branch_protections`, { rule_name: 'main', enable_push: false, required_approvals: 1, enable_merge_whitelist: false, block_on_outdated_branch: false });
    return ok({ protected: true, rule: r.rule_name || 'main' });
  });

  return server;
}