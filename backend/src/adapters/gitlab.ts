import { AdapterError, DiagnosticItem, Tester } from '../domain/ports';
import { normalizeBaseUrl, requireString, timed } from './http-util';
import {
  classifyGlError, classifyHttpStatus, getNegotiated, glError, glFetch, glProbeFetch, logGlDiag,
} from './gitlab-http';

/** REQ-2026-1705：GitLab 请求统一走 gitlab-http 传输层（h2 优先 + ALPN/会话错误双层回落 HTTP/1.1，
 *  TLS 1.3 优先/1.2 兼容、证书校验保持开启）；错误经分类映射为中文原因+建议，底层原文仅入脱敏日志。 */

const originOf = (base: string): string => new URL(base).origin;

/** 探测超时（沿用 httpProbe TIMEOUT_MS 口径） */
const PROBE_TIMEOUT_MS = 8000;

/** 八项诊断固定键与中文项名（固定顺序，设计契约 §6.2） */
const DIAG_DEFS: Array<{ key: string; label: string }> = [
  { key: 'serverVersion', label: '服务端版本' },
  { key: 'apiVersion', label: 'REST API 版本' },
  { key: 'httpVersion', label: 'HTTP 协议版本' },
  { key: 'tlsVersion', label: 'TLS 协议版本' },
  { key: 'certStatus', label: 'HTTPS 证书状态' },
  { key: 'tokenValidity', label: 'Token 有效性' },
  { key: 'projectListAccess', label: '仓库列表访问' },
  { key: 'repoReadAccess', label: '指定仓库代码读取权限' },
];

/** GitLab（gitlab.com / 自建）：PAT（需 api scope），Token 即代表身份，无需用户名。
 *  REQ-2026-1705 重写为八项结构化探测：总体 ok 仅由 网络可达+证书校验通过+Token 有效 决定；
 *  其余项 fail/unknown 为信息性输出，不改变 ok。探测异常内部收敛为 ok:false 结果（不再外抛 AdapterError，
 *  保证失败时 diagnostics 不丢失）；参数缺失校验（requireString）仍抛错。 */
export const testGitLab: Tester = input => timed(async () => {
  const base = normalizeBaseUrl(requireString(input.config, 'baseUrl', '实例 Base URL'));
  const pat = requireString(input.secrets, 'pat', 'Personal Access Token');
  const syncScope = input.config.syncScope === 'all' ? 'all' : 'membership';
  const origin = originOf(base);
  const isHttps = new URL(base).protocol === 'https:';
  const headers = { 'PRIVATE-TOKEN': pat, Accept: 'application/json' };

  const items: DiagnosticItem[] = DIAG_DEFS.map(d => ({ key: d.key, label: d.label, status: 'unknown', value: '' }));
  const item = (key: string): DiagnosticItem => items.find(i => i.key === key)!;
  const setFail = (key: string, c: { reason: string; advice: string }): void => {
    const it = item(key);
    it.status = 'fail'; it.value = ''; it.reason = c.reason; it.advice = c.advice;
  };
  const setUnknown = (key: string, note?: string): void => {
    const it = item(key);
    it.status = 'unknown'; it.value = '';
    if (note) it.note = note;
  };

  /** 单项探测：传输异常收敛为分类结果，不中断其余项 */
  const probe = async (path: string): Promise<{ status: number; text: string } | { error: ReturnType<typeof classifyGlError> }> => {
    try {
      const res = await glProbeFetch(base + path, {
        headers, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS), redirect: 'follow',
      });
      return { status: res.status, text: await res.text() };
    } catch (e) {
      return { error: classifyGlError(e, 'request') };
    }
  };

  /** 协商结果回填（http/tls/cert 三项）：如实展示，未采集记「未获取」 */
  const fillNegotiated = (): void => {
    const n = getNegotiated(origin);
    if (n) {
      const h = item('httpVersion');
      h.status = 'ok'; h.value = n.http;
      if (n.tls) {
        const t = item('tlsVersion');
        t.status = 'ok'; t.value = n.tls;
      }
      if (n.certAuthorized === true) {
        const c = item('certStatus');
        c.status = 'ok';
        let validTo = '';
        if (n.certValidTo) {
          const d = new Date(n.certValidTo);
          if (!Number.isNaN(d.getTime())) validTo = d.toISOString().slice(0, 10);
        }
        c.value = validTo ? `校验通过（有效期至 ${validTo}）` : '校验通过';
      }
    }
    if (!isHttps) {
      // http:// 明文实例：无 TLS/证书可言，记「未获取」并注明，不视为失败
      if (item('tlsVersion').status !== 'ok') setUnknown('tlsVersion', 'HTTP 明文连接');
      if (item('certStatus').status !== 'ok') setUnknown('certStatus', 'HTTP 明文连接');
    }
  };

  try {
    /* 1) 身份门禁：/api/v4/user */
    const user = await probe('/api/v4/user');
    if ('error' in user) {
      // 网络不可达/超时/证书校验失败：连接未建立或身份未能验证
      const c = user.error;
      logGlDiag(c, 'request', origin, [pat]);
      fillNegotiated();
      if (c.code.startsWith('GL_CERT_') || c.code === 'GL_TLS_HANDSHAKE') {
        setFail('certStatus', c);
      }
      setUnknown('tokenValidity', '连接失败，未能验证');
      setUnknown('serverVersion', '连接失败，未探测');
      setUnknown('projectListAccess', '连接失败，未探测');
      setUnknown('repoReadAccess', '连接失败，未探测');
      return { ok: false, detail: `${c.reason}。${c.advice}`, diagnostics: { items } };
    }
    fillNegotiated();
    if (user.status < 200 || user.status >= 300) {
      // Token 401/403 等确定性拒绝：身份不通过不允许接入；后续能力项跳过探测记「未获取」
      const c = classifyHttpStatus(user.status, user.text);
      logGlDiag(c, 'response', origin, [pat]);
      setFail('tokenValidity', c);
      const api = item('apiVersion');
      api.status = 'ok'; api.value = 'v4';   // 请求已达服务端，路径由本端决定
      setUnknown('serverVersion', '身份验证未通过，未探测');
      setUnknown('projectListAccess', '身份验证未通过，未探测');
      setUnknown('repoReadAccess', '身份验证未通过，未探测');
      return { ok: false, detail: `${c.reason}。${c.advice}`, diagnostics: { items } };
    }
    const me = JSON.parse(user.text) as { username?: string; name?: string };
    const who = me.username || me.name || '未知用户';
    const token = item('tokenValidity');
    token.status = 'ok'; token.value = `已认证为 ${who}`;
    const api = item('apiVersion');
    api.status = 'ok'; api.value = 'v4';

    /* 2) 身份通过后并行探测 /version 与 /projects（小分页抽样） */
    const scopeQ = syncScope === 'membership' ? '&membership=true' : '';
    const [versionR, projectsR] = await Promise.all([
      probe('/api/v4/version'),
      probe(`/api/v4/projects?per_page=5&page=1${scopeQ}`),
    ]);

    if ('error' in versionR) {
      logGlDiag(versionR.error, 'request', origin, [pat]);
      setUnknown('serverVersion', versionR.error.code === 'GL_TIMEOUT' ? '请求超时' : '连接中断，未获取');
    } else if (versionR.status >= 200 && versionR.status < 300) {
      let version = '';
      try { version = String((JSON.parse(versionR.text) as { version?: unknown }).version ?? ''); } catch { /* 非 JSON */ }
      const sv = item('serverVersion');
      if (version) { sv.status = 'ok'; sv.value = version; }
      else setUnknown('serverVersion', '响应未含版本信息');
    } else {
      const c = classifyHttpStatus(versionR.status, versionR.text);
      logGlDiag(c, 'response', origin, [pat]);
      setFail('serverVersion', c);
    }

    let firstProject: { id: number; path: string } | null = null;
    if ('error' in projectsR) {
      logGlDiag(projectsR.error, 'request', origin, [pat]);
      setUnknown('projectListAccess', projectsR.error.code === 'GL_TIMEOUT' ? '请求超时' : '连接中断，未获取');
    } else if (projectsR.status >= 200 && projectsR.status < 300) {
      let rows: Array<Record<string, unknown>> = [];
      try {
        const parsed = JSON.parse(projectsR.text) as unknown;
        if (Array.isArray(parsed)) rows = parsed as Array<Record<string, unknown>>;
      } catch { /* 非 JSON */ }
      const pl = item('projectListAccess');
      pl.status = 'ok'; pl.value = `可访问（抽样 ${rows.length} 个项目）`;
      const first = rows[0];
      const id = Number(first?.id);
      if (first && Number.isFinite(id)) {
        firstProject = { id, path: String(first.path_with_namespace ?? first.name ?? '') };
      }
    } else {
      const c = classifyHttpStatus(projectsR.status, projectsR.text);
      logGlDiag(c, 'response', origin, [pat]);
      setFail('projectListAccess', c);
    }

    /* 3) 指定仓库代码读取权限：取列表抽样首个项目（不改接入配置结构） */
    if (!firstProject) {
      setUnknown('repoReadAccess', '无目标仓库（仓库列表为空或未获取）');
    } else {
      const tree = await probe(`/api/v4/projects/${firstProject.id}/repository/tree?per_page=1`);
      if ('error' in tree) {
        logGlDiag(tree.error, 'request', origin, [pat]);
        setUnknown('repoReadAccess', tree.error.code === 'GL_TIMEOUT' ? '请求超时' : '连接中断，未获取');
      } else if (tree.status >= 200 && tree.status < 300) {
        const rr = item('repoReadAccess');
        rr.status = 'ok'; rr.value = `可读（${firstProject.path}）`;
      } else {
        const c = classifyHttpStatus(tree.status, tree.text, { repo: true });
        logGlDiag(c, 'response', origin, [pat]);
        setFail('repoReadAccess', c);
      }
    }

    /* 总体 ok：网络可达 + 证书校验通过（连接成功即通过）+ Token 有效 */
    const n = getNegotiated(origin);
    const detail = `已认证为 ${who}（GitLab）`
      + (n?.http ? ` · ${n.http}` : '')
      + (n?.tls ? ` · ${n.tls}` : '');
    return { ok: true, detail, diagnostics: { items } };
  } catch (e) {
    // 兜底收敛：任何未预期异常也不外抛（保证 diagnostics 不丢失），用户侧仅中文原因+建议
    const c = classifyGlError(e, 'request');
    logGlDiag(c, 'request', origin, [pat]);
    return { ok: false, detail: `${c.reason}。${c.advice}`, diagnostics: { items } };
  }
});

export interface GitLabProject {
  id: number;
  name: string;               // path_with_namespace
  description: string;
  visibility: string;
  defaultBranch: string;
  webUrl: string;
  lastActivityAt: string;
  branches: Array<{ name: string; commit: string; msg: string }>;
  commits: Array<{ hash: string; msg: string; author: string; time: string }>;
}

async function glGet<T>(base: string, pat: string, path: string): Promise<T> {
  let res: Response;
  try {
    res = await glFetch(base + path, {
      headers: { 'PRIVATE-TOKEN': pat, Accept: 'application/json' },
      signal: AbortSignal.timeout(10000),
    });
  } catch (e) {
    throw glError(classifyGlError(e, 'request'), 'request', originOf(base), [pat]);
  }
  if (!res.ok) {
    const c = classifyHttpStatus(res.status, await res.text(), { repo: /\/repository\//.test(path) });
    throw glError(c, 'response', originOf(base), [pat]);
  }
  return (await res.json()) as T;
}

/** 创建 GitLab 项目（POST /api/v4/projects；path 缺省由 GitLab 依据 name 生成） */
export async function createProject(base: string, pat: string, input: {
  name: string;
  path?: string;
  description?: string;
  visibility?: 'private' | 'internal' | 'public';
}): Promise<Record<string, unknown>> {
  const body: Record<string, unknown> = { name: input.name, visibility: input.visibility || 'private' };
  if (input.path) body.path = input.path;
  if (input.description) body.description = input.description;
  let res: Response;
  try {
    res = await glFetch(base + '/api/v4/projects', {
      method: 'POST',
      headers: { 'PRIVATE-TOKEN': pat, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
  } catch (e) {
    throw glError(classifyGlError(e, 'request'), 'request', originOf(base), [pat]);
  }
  const text = await res.text();
  if (!res.ok) {
    throw glError(classifyHttpStatus(res.status, text), 'response', originOf(base), [pat]);
  }
  try { return JSON.parse(text) as Record<string, unknown>; } catch { return {}; }
}

/** 仓库同步范围（REQ-2026-1702）：all = 全部可访问项目（请求不带 membership）；
 *  membership = 仅我参与的项目（membership=true，存量默认行为） */
export type GitLabSyncScope = 'all' | 'membership';

/** 项目列表分页大小；翻页守卫上限（防异常翻页头导致死循环，50×2000=10 万项目封顶） */
const PROJECTS_PER_PAGE = 50;
const PROJECTS_MAX_PAGES = 2000;
/** 逐项目分支/最近提交拉取并发上限（每项目 2 请求 → 峰值 8 并发），避免同步过慢或触发 GitLab 限流 */
const ENRICH_CONCURRENCY = 4;

/** GET 并带回翻页响应头（X-Next-Page）；超时与错误翻译语义同 glGet */
async function glGetPage<T>(base: string, pat: string, path: string): Promise<{ rows: T; nextPage: string }> {
  let res: Response;
  try {
    res = await glFetch(base + path, {
      headers: { 'PRIVATE-TOKEN': pat, Accept: 'application/json' },
      signal: AbortSignal.timeout(10000),
    });
  } catch (e) {
    throw glError(classifyGlError(e, 'request'), 'request', originOf(base), [pat]);
  }
  if (!res.ok) {
    const c = classifyHttpStatus(res.status, await res.text(), { repo: /\/repository\//.test(path) });
    throw glError(c, 'response', originOf(base), [pat]);
  }
  return { rows: (await res.json()) as T, nextPage: (res.headers.get('x-next-page') ?? '').trim() };
}

/** 拉取项目列表（含每仓库分支与最近提交；M2 只读同步）。
 *  完整分页：按 page/X-Next-Page 翻页直到取空，按项目 id 去重（翻页期间数据变动可能跨页重复），
 *  保留 order_by=last_activity_at；syncScope 缺省 'membership' 保持存量行为。 */
export async function listProjects(base: string, pat: string, syncScope: GitLabSyncScope = 'membership'): Promise<GitLabProject[]> {
  const scopeQ = syncScope === 'all' ? '' : 'membership=true&';
  const seen = new Set<number>();
  const projects: Array<Record<string, unknown>> = [];
  let page = 1;
  for (let guard = 0; guard < PROJECTS_MAX_PAGES; guard++) {
    const { rows, nextPage } = await glGetPage<Array<Record<string, unknown>>>(
      base, pat, `/api/v4/projects?${scopeQ}order_by=last_activity_at&per_page=${PROJECTS_PER_PAGE}&page=${page}`);
    if (!Array.isArray(rows) || rows.length === 0) break;
    for (const p of rows) {
      const id = Number(p.id);
      if (!Number.isFinite(id) || seen.has(id)) continue;
      seen.add(id);
      projects.push(p);
    }
    const next = Number(nextPage);
    if (nextPage && Number.isFinite(next) && next > page) page = next;   // 优先跟随 X-Next-Page
    else if (rows.length >= PROJECTS_PER_PAGE) page += 1;                // 无翻页头时满页兜底续翻
    else break;                                                          // 尾页（空页在循环开头退出）
  }

  // 逐项目补分支与最近提交：限并发工作池；每请求 10s 超时（glGet），失败降级空数组（既有语义）；
  // 结果按分页顺序落位，保持与改前一致的输出顺序
  const out: GitLabProject[] = new Array(projects.length);
  let cursor = 0;
  const enrich = async (): Promise<void> => {
    for (;;) {
      const i = cursor++;
      if (i >= projects.length) return;
      const p = projects[i];
      const id = Number(p.id);
      const enc = encodeURIComponent(String(p.path_with_namespace));
      const [branches, commits] = await Promise.all([
        glGet<Array<Record<string, unknown>>>(base, pat, `/api/v4/projects/${id}/repository/branches?per_page=5`)
          .catch(() => []),
        glGet<Array<Record<string, unknown>>>(base, pat, `/api/v4/projects/${enc}/repository/commits?per_page=4`)
          .catch(() => []),
      ]);
      out[i] = {
        id,
        name: String(p.path_with_namespace ?? p.name ?? ''),
        description: String(p.description ?? ''),
        visibility: p.visibility === 'private' ? '私有' : p.visibility === 'internal' ? '内部' : '公开',
        defaultBranch: String(p.default_branch ?? 'main'),
        webUrl: String(p.web_url ?? ''),
        lastActivityAt: String(p.last_activity_at ?? ''),
        branches: branches.map(b => ({
          name: String(b.name ?? ''),
          commit: String((b.commit as Record<string, unknown> | undefined)?.id ?? '').slice(0, 7),
          msg: String((b.commit as Record<string, unknown> | undefined)?.title ?? ''),
        })),
        commits: commits.map(c => ({
          hash: String(c.id ?? '').slice(0, 7),
          msg: String(c.title ?? ''),
          author: String((c.author_name ?? c.committer_name ?? '—') as string),
          time: String(c.committed_date ?? c.authored_date ?? ''),
        })),
      };
    }
  };
  await Promise.all(Array.from({ length: Math.min(ENRICH_CONCURRENCY, projects.length) }, () => enrich()));
  return out;
}

export interface GitLabCommit {
  projectId: number;
  hash: string;
  msg: string;
  author: string;
  time: string; // ISO
}

/** 增量拉取某仓库默认分支的新提交（M3 轮询用：since 之前的不会返回） */
export async function listNewCommits(
  base: string, pat: string, projectId: number, sinceIso: string | null,
): Promise<GitLabCommit[]> {
  const q = sinceIso ? `&since=${encodeURIComponent(sinceIso)}` : '';
  const rows = await glGet<Array<Record<string, unknown>>>(
    base, pat, `/api/v4/projects/${projectId}/repository/commits?per_page=20${q}`);
  return rows.map(c => ({
    projectId,
    hash: String(c.id ?? '').slice(0, 7),
    msg: String(c.title ?? ''),
    author: String((c.author_name ?? c.committer_name ?? '—') as string),
    time: String(c.committed_date ?? c.authored_date ?? ''),
  }));
}

/* ---------- REQ-2026-1701：分支全量列表 + 设置默认分支（设计契约 v1.1 §3.3；上方既有函数零改动） ---------- */

/** 分支拉满分页参数（与云效同口径，设计契约 v1.1 §3.1）：per_page=100（GitLab 上限）×10 页 = 1000 条，
 *  达上限即标 truncated（含恰好 1000 条的保守口径，不得静默截断） */
const BRANCH_PAGE_SIZE = 100;
const BRANCH_MAX_PAGES = 10;
const BRANCH_CAP = BRANCH_PAGE_SIZE * BRANCH_MAX_PAGES;

/** 项目分支全量列表（实时分页拉满，非 5 条快照）；映射口径与 listProjects 分支映射一致 */
export async function listProjectBranches(base: string, pat: string, projectId: number):
  Promise<{ branches: Array<{ name: string; commit: string; msg: string }>; truncated: boolean }> {
  const out: Array<{ name: string; commit: string; msg: string }> = [];
  for (let page = 1; page <= BRANCH_MAX_PAGES; page++) {
    const rows = await glGet<Array<Record<string, unknown>>>(
      base, pat, `/api/v4/projects/${projectId}/repository/branches?per_page=${BRANCH_PAGE_SIZE}&page=${page}`);
    out.push(...rows.map(b => ({
      name: String(b.name ?? ''),
      commit: String((b.commit as Record<string, unknown> | undefined)?.id ?? '').slice(0, 7),
      msg: String((b.commit as Record<string, unknown> | undefined)?.title ?? ''),
    })));
    if (rows.length < BRANCH_PAGE_SIZE) break;
  }
  return { branches: out, truncated: out.length >= BRANCH_CAP };
}

/** GitLab 写请求（沿用 createProject 错误翻译模式，传输换 glFetch）：返回状态码与解析 JSON */
async function glWrite(base: string, pat: string, path: string, body: unknown):
  Promise<{ status: number; json: Record<string, unknown> | null; text: string }> {
  let res: Response;
  try {
    res = await glFetch(base + path, {
      method: 'PUT',
      headers: { 'PRIVATE-TOKEN': pat, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
  } catch (e) {
    throw glError(classifyGlError(e, 'request'), 'request', originOf(base), [pat]);
  }
  const text = await res.text();
  let json: Record<string, unknown> | null = null;
  try { json = JSON.parse(text) as Record<string, unknown>; } catch { /* 非 JSON */ }
  return { status: res.status, json, text };
}

/** 设置项目默认分支（GitLab 官方 Edit Project：PUT /api/v4/projects/:id，default_branch 参数；
 *  PAT 需 api scope + 项目 Maintainer 及以上角色）。执行序（设计契约 §3.2）：
 *  分支存在性预检（GET 分支详情，404 = 不存在）→ PUT → 读回确认（PUT 响应 JSON 自带 default_branch，缺失 GET 兜底）；
 *  任一步失败抛 AdapterError，零快照写入。PUT 设值幂等；超时/网络错误结果未知不自动重试。
 *  REQ-2026-1705：错误消息纯中文（状态码字面量仅入错误码与脱敏日志）。 */
export async function setProjectDefaultBranch(base: string, pat: string, projectId: number, branch: string): Promise<string> {
  let probe: Response;
  try {
    probe = await glFetch(base + `/api/v4/projects/${projectId}/repository/branches/${encodeURIComponent(branch)}`, {
      headers: { 'PRIVATE-TOKEN': pat, Accept: 'application/json' },
      signal: AbortSignal.timeout(10000),
    });
  } catch (e) {
    throw glError(classifyGlError(e, 'request'), 'request', originOf(base), [pat]);
  }
  if (probe.status === 404) {
    throw new AdapterError(`分支 ${branch} 不存在（或无分支读取权限），请刷新分支列表后重试`, 'GL_HTTP_404');
  }
  if (!probe.ok) {
    throw glError(classifyHttpStatus(probe.status, await probe.text(), { repo: true }), 'response', originOf(base), [pat]);
  }
  const r = await glWrite(base, pat, `/api/v4/projects/${projectId}`, { default_branch: branch });
  if (r.status === 403) {
    throw new AdapterError('GitLab 拒绝修改默认分支：请确认 Token 已勾选 api scope 且账号为该项目 Maintainer 及以上角色', 'GL_HTTP_403');
  }
  if (r.status === 404) {
    throw new AdapterError('GitLab 项目不存在或 Token 无该项目访问权', 'GL_HTTP_404');
  }
  if (r.status < 200 || r.status >= 300) {
    throw glError(classifyHttpStatus(r.status, r.text), 'response', originOf(base), [pat]);
  }
  let actual = String(r.json?.default_branch ?? '');
  if (!actual) {
    const detail = await glGet<Record<string, unknown>>(base, pat, `/api/v4/projects/${projectId}`);
    actual = String(detail.default_branch ?? '');
  }
  if (actual !== branch) {
    throw new AdapterError(`源平台返回的默认分支（${actual || '空'}）与目标（${branch}）不一致，本次设置未生效，请到源平台核对`);
  }
  return actual;
}