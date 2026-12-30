import { createHash } from 'node:crypto';
import { AdapterError, DiagnosticItem, Tester } from '../domain/ports';
import { normalizeBaseUrl, requireString, timed } from './http-util';
import {
  classifyGtError, classifyGtHttpStatus, gtCapability, gtError, gtFetch, gtNotGitea, gtProbe,
  logGtDiag, tcpProbe, GT_PROBE_TIMEOUT_MS, GT_TIMEOUT_MS, type GtClassified, type GtProbeResult,
} from './gitea-http';

/**
 * REQ-2026-1729：Gitea / Forgejo 共享 Gitea-compatible client（设计契约
 * docs/design/2026-12-25-req-2026-1729-gitea-forgejo-source.md §3/§4/§5）。
 * Forgejo 为 Gitea 分支，/api/v1 基本兼容：两平台共用本 client，差异收敛到 GITEA_FAMILY 定义表
 * （显示名/repoId 前缀/溯源 scheme）；公共流程（分页/去重/富化/错误分类/脱敏）不复用 GitLab 专有寻址。
 * 只读红线：除 setGiteaDefaultBranch（AC5 明确要求，仓库级元数据 PATCH）外全部 GET；
 * 不建仓/不推码/不改源端配置/不向源端写 SSH 公钥。版本能力运行时探测，不硬编码版本号。
 */

/** provider 差异唯一定义表（设计 §3.2） */
export const GITEA_FAMILY = {
  gitea: { label: 'Gitea', prefix: 'gt-', scheme: 'gitea' },
  forgejo: { label: 'Forgejo', prefix: 'fj-', scheme: 'forgejo' },
} as const;
export type GiteaFamilyKey = keyof typeof GITEA_FAMILY;

/** 同步范围（设计 §3.4）：all=全部可访问；membership=仅我参与；starred=仅星标 */
export type GiteaSyncScope = 'all' | 'membership' | 'starred';

export interface GiteaConfig {
  baseUrl: string;
  /** 源端 SSH 服务端口（可选，如 2222/2223）：仅用于连接诊断与展示，不影响 HTTPS 拉取 */
  sshPort?: number;
  syncScope: GiteaSyncScope;
}

export interface GiteaSecrets { pat: string }

export function parseGiteaConfig(raw: Record<string, unknown>): GiteaConfig {
  const baseUrl = normalizeBaseUrl(requireString(raw, 'baseUrl', '实例 Base URL'));
  const scope = raw.syncScope === 'membership' || raw.syncScope === 'starred' ? raw.syncScope : 'all';
  let sshPort: number | undefined;
  if (raw.sshPort != null && raw.sshPort !== '') {
    const n = Number(raw.sshPort);
    if (!Number.isInteger(n) || n < 1 || n > 65535) throw new AdapterError('SSH 端口不合法：应为 1-65535 的整数');
    sshPort = n;
  }
  return { baseUrl, sshPort, syncScope: scope };
}

export function parseGiteaSecrets(raw: Record<string, string>): GiteaSecrets {
  return { pat: requireString(raw, 'pat', '访问令牌') };
}

/** 快照 DTO：与 GitLab/Codeup/CodeArts 同构（设计 §3.5），前端 mapGitlabRepo 直接消费 */
export interface GiteaRepo {
  id: number;
  name: string;               // full_name（owner/repo 仓库全名）
  description: string;
  visibility: string;
  defaultBranch: string;      // 空仓库为 ''（不臆造 main）
  webUrl: string;             // clone_url（可 git clone 的 HTTPS 地址）
  sshUrl: string;             // ssh_url（SSH 克隆地址，诊断/展示用）
  webPageUrl: string;         // html_url（浏览器仓库页，无凭据）
  lastActivityAt: string;
  branches: Array<{ name: string; commit: string; msg: string }>;
  commits: Array<{ hash: string; msg: string; author: string; time: string }>;
}

const originOf = (base: string): string => new URL(base).origin;
const authHeaders = (pat: string): Record<string, string> => ({ Authorization: 'token ' + pat, Accept: 'application/json' });
const firstLine = (s: unknown): string => String(s ?? '').split('\n')[0];
/** owner/repo 全名 → API 路径段（逐段编码，保留 '/' 分隔） */
const repoPath = (fullName: string): string => fullName.split('/').map(encodeURIComponent).join('/');

/* ---------- 业务请求helper ---------- */

async function gtGetJson<T>(cfg: GiteaConfig, secrets: GiteaSecrets, path: string): Promise<T> {
  let res: Response;
  try {
    res = await gtFetch(cfg.baseUrl + path, { headers: authHeaders(secrets.pat), signal: AbortSignal.timeout(GT_TIMEOUT_MS) });
  } catch (e) {
    throw gtError(classifyGtError(e, 'request'), 'request', originOf(cfg.baseUrl), [secrets.pat]);
  }
  if (!res.ok) {
    throw gtError(classifyGtHttpStatus(res.status, await res.text()), 'response', originOf(cfg.baseUrl), [secrets.pat]);
  }
  return (await res.json()) as T;
}

/** 当前身份（id/login） */
async function getMe(cfg: GiteaConfig, secrets: GiteaSecrets): Promise<{ id: number; login: string }> {
  const me = await gtGetJson<{ id?: unknown; login?: unknown }>(cfg, secrets, '/api/v1/user');
  return { id: Number(me.id), login: String(me.login ?? '') };
}

/** HTTPS 克隆用户名 = 令牌所有者 login（进程内缓存 10 分钟，避免每次克隆都打 /user；设计 §3.2/§6.2） */
const loginCache = new Map<string, { login: string; at: number }>();
const LOGIN_CACHE_TTL_MS = 10 * 60_000;

export async function resolveGiteaLogin(cfg: GiteaConfig, secrets: GiteaSecrets): Promise<string> {
  const key = cfg.baseUrl + '|' + createHash('sha256').update(secrets.pat).digest('hex').slice(0, 16);
  const hit = loginCache.get(key);
  if (hit && Date.now() - hit.at < LOGIN_CACHE_TTL_MS) return hit.login;
  const me = await getMe(cfg, secrets);
  if (!me.login) throw new AdapterError('源端未返回令牌所有者用户名，无法组装 HTTPS 克隆凭证');
  loginCache.set(key, { login: me.login, at: Date.now() });
  return me.login;
}

/* ---------- 仓库枚举（设计 §3.4） ---------- */

const REPOS_PER_PAGE = 50;
const REPOS_MAX_PAGES = 2000;      // 50×2000 = 10 万仓库封顶（与 GitLab 同口径守卫）
const ENRICH_CONCURRENCY = 4;

/** 能力不可用判定：search 端点 404/405/501 → 回落 /user/repos 或 /user/starred（运行时探测，不硬编码版本） */
const isCapabilityMiss = (status: number): boolean => status === 404 || status === 405 || status === 501;

interface RawRepo { id?: unknown; full_name?: unknown; name?: unknown; description?: unknown; private?: unknown; internal?: unknown; default_branch?: unknown; clone_url?: unknown; ssh_url?: unknown; html_url?: unknown; updated_at?: unknown; empty?: unknown }

/** 单页拉取：返回 raw 数组；search 响应为 SearchResults{ok,data}，回落端点为数组 */
async function fetchRepoPage(
  cfg: GiteaConfig, secrets: GiteaSecrets, meId: number, page: number,
): Promise<{ rows: RawRepo[]; fallback: boolean }> {
  const scope = cfg.syncScope;
  const scopeQ = scope === 'membership' ? `&uid=${meId}` : scope === 'starred' ? `&starredBy=${meId}` : '';
  const searchPath = `/api/v1/repos/search?sort=updated&order=desc&limit=${REPOS_PER_PAGE}&page=${page}${scopeQ}`;
  let res: Response;
  try {
    res = await gtFetch(cfg.baseUrl + searchPath, { headers: authHeaders(secrets.pat), signal: AbortSignal.timeout(GT_TIMEOUT_MS) });
  } catch (e) {
    throw gtError(classifyGtError(e, 'request'), 'request', originOf(cfg.baseUrl), [secrets.pat]);
  }
  if (res.ok) {
    const body = (await res.json()) as { ok?: unknown; data?: unknown };
    if (body && body.ok === false) {
      throw gtError(classifyGtHttpStatus(500, 'repos/search ok:false'), 'response', originOf(cfg.baseUrl), [secrets.pat]);
    }
    const rows = Array.isArray(body?.data) ? (body.data as RawRepo[]) : [];
    return { rows, fallback: false };
  }
  if (!isCapabilityMiss(res.status)) {
    throw gtError(classifyGtHttpStatus(res.status, await res.text()), 'response', originOf(cfg.baseUrl), [secrets.pat]);
  }
  // 能力回落：all/membership → /user/repos；starred → /user/starred
  const fbPath = scope === 'starred'
    ? `/api/v1/user/starred?limit=${REPOS_PER_PAGE}&page=${page}`
    : `/api/v1/user/repos?limit=${REPOS_PER_PAGE}&page=${page}`;
  let fb: Response;
  try {
    fb = await gtFetch(cfg.baseUrl + fbPath, { headers: authHeaders(secrets.pat), signal: AbortSignal.timeout(GT_TIMEOUT_MS) });
  } catch (e) {
    throw gtError(classifyGtError(e, 'request'), 'request', originOf(cfg.baseUrl), [secrets.pat]);
  }
  if (!fb.ok) {
    if (isCapabilityMiss(fb.status)) {
      throw gtError(gtCapability(`repos/search HTTP ${res.status}；回落 ${fbPath} HTTP ${fb.status}`), 'response', originOf(cfg.baseUrl), [secrets.pat]);
    }
    throw gtError(classifyGtHttpStatus(fb.status, await fb.text()), 'response', originOf(cfg.baseUrl), [secrets.pat]);
  }
  const rows = (await fb.json()) as RawRepo[];
  return { rows: Array.isArray(rows) ? rows : [], fallback: true };
}

/** 拉取仓库列表（分页枚举 + 分支/最近提交富化；只读同步）。
 *  按 id 去重（翻页期间数据变动可能跨页重复）；空页/短页即止；富化限并发 4，失败降级空数组。 */
export async function listGiteaRepos(cfg: GiteaConfig, secrets: GiteaSecrets): Promise<GiteaRepo[]> {
  const me = await getMe(cfg, secrets);
  const seen = new Set<number>();
  const repos: RawRepo[] = [];
  let page = 1;
  for (let guard = 0; guard < REPOS_MAX_PAGES; guard++) {
    const { rows } = await fetchRepoPage(cfg, secrets, me.id, page);
    if (!rows.length) break;
    for (const r of rows) {
      const id = Number(r.id);
      if (!Number.isFinite(id) || seen.has(id)) continue;
      seen.add(id);
      repos.push(r);
    }
    if (rows.length < REPOS_PER_PAGE) break;
    page += 1;
  }

  const out: GiteaRepo[] = new Array(repos.length);
  let cursor = 0;
  const enrich = async (): Promise<void> => {
    for (;;) {
      const i = cursor++;
      if (i >= repos.length) return;
      const r = repos[i];
      const id = Number(r.id);
      const fullName = String(r.full_name ?? r.name ?? '');
      const defaultBranch = String(r.default_branch ?? '');
      const isEmpty = r.empty === true || !defaultBranch;
      const enc = repoPath(fullName);
      const [branches, commits] = await Promise.all([
        gtGetJson<Array<Record<string, unknown>>>(cfg, secrets, `/api/v1/repos/${enc}/branches?limit=5`).catch(() => []),
        isEmpty ? Promise.resolve([])
          : gtGetJson<Array<Record<string, unknown>>>(cfg, secrets, `/api/v1/repos/${enc}/commits?sha=${encodeURIComponent(defaultBranch)}&limit=4`).catch(() => []),
      ]);
      out[i] = {
        id,
        name: fullName,
        description: String(r.description ?? ''),
        visibility: r.private === true ? '私有' : r.internal === true ? '内部' : '公开',
        defaultBranch,
        webUrl: String(r.clone_url ?? ''),
        sshUrl: String(r.ssh_url ?? ''),
        webPageUrl: String(r.html_url ?? ''),
        lastActivityAt: String(r.updated_at ?? ''),
        branches: branches.map(b => ({
          name: String(b.name ?? ''),
          commit: String((b.commit as Record<string, unknown> | undefined)?.id ?? '').slice(0, 7),
          msg: firstLine((b.commit as Record<string, unknown> | undefined)?.message),
        })),
        commits: commits.map(c => {
          const info = (c.commit ?? {}) as Record<string, unknown>;
          const author = (info.author ?? {}) as Record<string, unknown>;
          return {
            hash: String(c.sha ?? '').slice(0, 7),
            msg: firstLine(info.message),
            author: String(author.name ?? (c.author as Record<string, unknown> | undefined)?.login ?? '—'),
            time: String(author.date ?? ''),
          };
        }),
      };
    }
  };
  await Promise.all(Array.from({ length: Math.min(ENRICH_CONCURRENCY, repos.length) }, () => enrich()));
  return out;
}

/* ---------- 分支全量列表 + 设置默认分支（设计 §3.2/§6.3，执行序与 GitLab 同构） ---------- */

const BRANCH_PAGE_SIZE = 100;
const BRANCH_MAX_PAGES = 10;
const BRANCH_CAP = BRANCH_PAGE_SIZE * BRANCH_MAX_PAGES;

/** 分支全量列表（实时分页拉满 + truncated 显式标记；owner/repo 全名寻址） */
export async function listGiteaBranches(cfg: GiteaConfig, secrets: GiteaSecrets, fullName: string):
  Promise<{ branches: Array<{ name: string; commit: string; msg: string }>; truncated: boolean }> {
  const enc = repoPath(fullName);
  const out: Array<{ name: string; commit: string; msg: string }> = [];
  for (let page = 1; page <= BRANCH_MAX_PAGES; page++) {
    const rows = await gtGetJson<Array<Record<string, unknown>>>(
      cfg, secrets, `/api/v1/repos/${enc}/branches?limit=${BRANCH_PAGE_SIZE}&page=${page}`);
    out.push(...rows.map(b => ({
      name: String(b.name ?? ''),
      commit: String((b.commit as Record<string, unknown> | undefined)?.id ?? '').slice(0, 7),
      msg: firstLine((b.commit as Record<string, unknown> | undefined)?.message),
    })));
    if (rows.length < BRANCH_PAGE_SIZE) break;
  }
  return { branches: out, truncated: out.length >= BRANCH_CAP };
}

/** 设置默认分支（唯一源端写，AC5 要求）：分支存在性预检 → PATCH {default_branch} → 读回确认；
 *  任一步失败抛 AdapterError，零快照写入。需仓库管理员权限（403 → 中文提示）。 */
export async function setGiteaDefaultBranch(cfg: GiteaConfig, secrets: GiteaSecrets, fullName: string, branch: string): Promise<string> {
  const enc = repoPath(fullName);
  const familyLabel = 'Gitea/Forgejo';
  // 1) 分支存在性预检
  let probe: Response;
  try {
    probe = await gtFetch(cfg.baseUrl + `/api/v1/repos/${enc}/branches/${encodeURIComponent(branch)}`, {
      headers: authHeaders(secrets.pat), signal: AbortSignal.timeout(GT_TIMEOUT_MS),
    });
  } catch (e) {
    throw gtError(classifyGtError(e, 'request'), 'request', originOf(cfg.baseUrl), [secrets.pat]);
  }
  if (probe.status === 404) {
    throw new AdapterError(`分支 ${branch} 不存在（或无分支读取权限），请刷新分支列表后重试`, 'GT_HTTP_404');
  }
  if (!probe.ok) {
    throw gtError(classifyGtHttpStatus(probe.status, await probe.text()), 'response', originOf(cfg.baseUrl), [secrets.pat]);
  }
  // 2) PATCH 修改默认分支
  let res: Response;
  try {
    res = await gtFetch(cfg.baseUrl + `/api/v1/repos/${enc}`, {
      method: 'PATCH',
      headers: { ...authHeaders(secrets.pat), 'Content-Type': 'application/json' },
      body: JSON.stringify({ default_branch: branch }),
      signal: AbortSignal.timeout(GT_TIMEOUT_MS),
    });
  } catch (e) {
    throw gtError(classifyGtError(e, 'request'), 'request', originOf(cfg.baseUrl), [secrets.pat]);
  }
  const text = await res.text();
  if (res.status === 403) {
    throw new AdapterError(`${familyLabel} 拒绝修改默认分支：需要该仓库管理员权限`, 'GT_FORBIDDEN_403');
  }
  if (res.status === 404) {
    throw new AdapterError(`${familyLabel} 仓库不存在或令牌无该仓库访问权`, 'GT_HTTP_404');
  }
  if (!res.ok) {
    throw gtError(classifyGtHttpStatus(res.status, text), 'response', originOf(cfg.baseUrl), [secrets.pat]);
  }
  // 3) 读回确认（PATCH 响应自带 default_branch，缺失则 GET 仓库详情兜底）
  let actual = '';
  try { actual = String((JSON.parse(text) as Record<string, unknown>).default_branch ?? ''); } catch { /* 非 JSON */ }
  if (!actual) {
    const detail = await gtGetJson<Record<string, unknown>>(cfg, secrets, `/api/v1/repos/${enc}`);
    actual = String(detail.default_branch ?? '');
  }
  if (actual !== branch) {
    throw new AdapterError(`源平台返回的默认分支（${actual || '空'}）与目标（${branch}）不一致，本次设置未生效，请到源平台核对`);
  }
  return actual;
}

/* ---------- 连接诊断（设计 §5.1：九项固定诊断，复用 TestResult/DiagnosticItem） ---------- */

/** 九项诊断固定键与中文项名（固定顺序；GitLab 八项键 + sshPort，前端 buildDiagPanel 通用直显） */
const DIAG_DEFS: Array<{ key: string; label: string }> = [
  { key: 'serverVersion', label: '服务端版本' },
  { key: 'apiVersion', label: 'REST API 版本' },
  { key: 'httpVersion', label: 'HTTP 协议版本' },
  { key: 'tlsVersion', label: 'TLS 协议版本' },
  { key: 'certStatus', label: 'HTTPS 证书状态' },
  { key: 'tokenValidity', label: 'Token 有效性' },
  { key: 'repoListAccess', label: '仓库列表访问' },
  { key: 'repoReadAccess', label: '指定仓库代码读取权限' },
  { key: 'sshPort', label: 'SSH 端口连通' },
];

/** 探测结果收敛：传输异常 → 分类；成功 → 状态+body+协商事实 */
type ProbeOutcome = { probe: GtProbeResult } | { error: GtClassified };

async function probeOf(url: string, token?: string): Promise<ProbeOutcome> {
  try {
    return { probe: await gtProbe(url, { token, timeoutMs: GT_PROBE_TIMEOUT_MS }) };
  } catch (e) {
    return { error: classifyGtError(e, 'request') };
  }
}

/** Gitea/Forgejo 连接测试（key 决定产品文案）。总体 ok = 网络可达 + Gitea 系 API 门禁 + Token 有效 + 仓库枚举能力可用；
 *  其余项 fail/unknown 为信息性输出。探测异常内部收敛为 ok:false（不外抛，保证 diagnostics 不丢失）；参数缺失仍抛错。 */
export function testGiteaFamily(key: GiteaFamilyKey): Tester {
  const product = GITEA_FAMILY[key];
  return input => timed(async () => {
    const cfg = parseGiteaConfig(input.config);
    const { pat } = parseGiteaSecrets(input.secrets);
    const base = cfg.baseUrl;
    const origin = originOf(base);
    const isHttps = new URL(base).protocol === 'https:';

    const items: DiagnosticItem[] = DIAG_DEFS.map(d => ({ key: d.key, label: d.label, status: 'unknown', value: '' }));
    const item = (k: string): DiagnosticItem => items.find(i => i.key === k)!;
    const setFail = (k: string, c: { reason: string; advice: string }): void => {
      const it = item(k);
      it.status = 'fail'; it.value = ''; it.reason = c.reason; it.advice = c.advice;
    };
    const setUnknown = (k: string, note?: string): void => {
      const it = item(k);
      it.status = 'unknown'; it.value = '';
      if (note) it.note = note;
    };
    const failOut = (c: GtClassified): { ok: false; detail: string; diagnostics: { items: DiagnosticItem[] } } => {
      logGtDiag(c, 'request', origin, [pat]);
      return { ok: false, detail: `${c.reason}。${c.advice}`, diagnostics: { items } };
    };

    try {
      /* 1) 平台门禁 + 协商采集：/api/v1/version（无需认证；401/403 带 token 重试一次） */
      let versionOutcome = await probeOf(base + '/api/v1/version');
      if ('probe' in versionOutcome && (versionOutcome.probe.status === 401 || versionOutcome.probe.status === 403)) {
        versionOutcome = await probeOf(base + '/api/v1/version', pat);
      }
      if ('error' in versionOutcome) {
        const c = versionOutcome.error;
        if (c.code === 'GT_CERT') setFail('certStatus', c);
        setUnknown('serverVersion', '连接失败，未探测');
        setUnknown('tokenValidity', '连接失败，未能验证');
        setUnknown('repoListAccess', '连接失败，未探测');
        setUnknown('repoReadAccess', '连接失败，未探测');
        setUnknown('sshPort', '连接失败，未探测');
        return failOut(c);
      }
      const vp = versionOutcome.probe;
      // 协商事实回填（http/tls/cert 三项；http 明文记「未获取」+注明）
      const hv = item('httpVersion');
      hv.status = 'ok'; hv.value = 'HTTP/' + vp.httpVersion;
      if (vp.tls) {
        const tv = item('tlsVersion');
        tv.status = 'ok'; tv.value = vp.tls;
      } else if (!isHttps) {
        setUnknown('tlsVersion', 'HTTP 明文连接');
      }
      if (vp.certAuthorized === true) {
        const cs = item('certStatus');
        cs.status = 'ok';
        let validTo = '';
        if (vp.certValidTo) {
          const d = new Date(vp.certValidTo);
          if (!Number.isNaN(d.getTime())) validTo = d.toISOString().slice(0, 10);
        }
        cs.value = validTo ? `校验通过（有效期至 ${validTo}）` : '校验通过';
      } else if (!isHttps) {
        setUnknown('certStatus', 'HTTP 明文连接');
      }
      let version = '';
      if (vp.status >= 200 && vp.status < 300) {
        try { version = String((JSON.parse(vp.text) as { version?: unknown }).version ?? ''); } catch { /* 非 JSON */ }
      }
      if (!version) {
        // 非 200 / 非 JSON / 无 version 字段 → 非 Gitea 系 API（401/403 重试后仍拒绝按令牌类归因）
        const c = (vp.status === 401 || vp.status === 403)
          ? classifyGtHttpStatus(vp.status, vp.text)
          : gtNotGitea(`HTTP ${vp.status}: ${vp.text.slice(0, 200)}`);
        if (c.code === 'GT_AUTH_401' || c.code === 'GT_FORBIDDEN_403') setFail('tokenValidity', c);
        else setFail('serverVersion', c);
        const api = item('apiVersion');
        if (vp.status > 0) { api.status = 'ok'; api.value = 'v1'; }
        setUnknown('repoListAccess', '平台校验未通过，未探测');
        setUnknown('repoReadAccess', '平台校验未通过，未探测');
        setUnknown('sshPort', '平台校验未通过，未探测');
        return failOut(c);
      }
      const sv = item('serverVersion');
      sv.status = 'ok'; sv.value = version;
      const api = item('apiVersion');
      api.status = 'ok'; api.value = 'v1';

      /* 2) 身份门禁：/api/v1/user */
      const userOutcome = await probeOf(base + '/api/v1/user', pat);
      if ('error' in userOutcome) {
        setUnknown('tokenValidity', '连接中断，未能验证');
        setUnknown('repoListAccess', '身份验证未通过，未探测');
        setUnknown('repoReadAccess', '身份验证未通过，未探测');
        return failOut(userOutcome.error);
      }
      const up = userOutcome.probe;
      if (up.status < 200 || up.status >= 300) {
        const c = classifyGtHttpStatus(up.status, up.text);
        setFail('tokenValidity', c);
        setUnknown('repoListAccess', '身份验证未通过，未探测');
        setUnknown('repoReadAccess', '身份验证未通过，未探测');
        return failOut(c);
      }
      let me: { id?: unknown; login?: unknown } = {};
      try { me = JSON.parse(up.text) as { id?: unknown; login?: unknown }; } catch { /* 非 JSON */ }
      const who = String(me.login ?? '') || '未知用户';
      const meId = Number(me.id);
      const tv = item('tokenValidity');
      tv.status = 'ok'; tv.value = `已认证为 ${who}（${product.label}）`;

      /* 3) 仓库枚举能力：/repos/search 抽样（404/405/501 回落 /user/repos 或 /user/starred） */
      const scopeQ = cfg.syncScope === 'membership' ? `&uid=${meId}` : cfg.syncScope === 'starred' ? `&starredBy=${meId}` : '';
      const searchPath = `/api/v1/repos/search?limit=5&page=1${scopeQ}`;
      let listRows: Array<Record<string, unknown>> = [];
      let listNote = '';
      let listFail: GtClassified | null = null;
      let listTransportMiss = false;
      const searchOutcome = await probeOf(base + searchPath, pat);
      if ('error' in searchOutcome) {
        listTransportMiss = true;
        setUnknown('repoListAccess', searchOutcome.error.code === 'GT_NET' && /超时/.test(searchOutcome.error.reason) ? '请求超时' : '连接中断，未获取');
      } else if (searchOutcome.probe.status >= 200 && searchOutcome.probe.status < 300) {
        try {
          const body = JSON.parse(searchOutcome.probe.text) as { ok?: unknown; data?: unknown };
          if (body.ok === false) listFail = gtCapability('repos/search ok:false');
          else listRows = Array.isArray(body.data) ? (body.data as Array<Record<string, unknown>>) : [];
        } catch { listFail = gtNotGitea('repos/search 响应非 JSON'); }
      } else if (isCapabilityMiss(searchOutcome.probe.status)) {
        // 能力回落
        const fbPath = cfg.syncScope === 'starred' ? '/api/v1/user/starred?limit=5&page=1' : '/api/v1/user/repos?limit=5&page=1';
        const fbOutcome = await probeOf(base + fbPath, pat);
        if ('error' in fbOutcome) {
          listTransportMiss = true;
          setUnknown('repoListAccess', '连接中断，未获取');
        } else if (fbOutcome.probe.status >= 200 && fbOutcome.probe.status < 300) {
          try {
            const rows = JSON.parse(fbOutcome.probe.text) as unknown;
            listRows = Array.isArray(rows) ? (rows as Array<Record<string, unknown>>) : [];
            listNote = `search 不可用（HTTP ${searchOutcome.probe.status}），已回落 ${fbPath.split('?')[0]}`;
          } catch { listFail = gtNotGitea('回落端点响应非 JSON'); }
        } else if (isCapabilityMiss(fbOutcome.probe.status)) {
          listFail = gtCapability(`repos/search HTTP ${searchOutcome.probe.status}；回落 HTTP ${fbOutcome.probe.status}`);
        } else {
          listFail = classifyGtHttpStatus(fbOutcome.probe.status, fbOutcome.probe.text);
        }
      } else {
        listFail = classifyGtHttpStatus(searchOutcome.probe.status, searchOutcome.probe.text);
      }
      if (listFail) {
        setFail('repoListAccess', listFail);
        setUnknown('repoReadAccess', '仓库列表未获取');
        return failOut(listFail);
      }
      if (!listTransportMiss) {
        const pl = item('repoListAccess');
        pl.status = 'ok'; pl.value = `可访问（抽样 ${listRows.length} 个仓库）`;
        if (listNote) pl.note = listNote;
      }

      /* 4) 指定仓库代码读取权限（信息性，不改变总体 ok） */
      const first = listRows[0];
      const firstName = String(first?.full_name ?? first?.name ?? '');
      if (!firstName) {
        setUnknown('repoReadAccess', '无目标仓库（仓库列表为空或未获取）');
      } else {
        const readOutcome = await probeOf(base + `/api/v1/repos/${repoPath(firstName)}/branches?limit=1`, pat);
        if ('error' in readOutcome) {
          setUnknown('repoReadAccess', '连接中断，未获取');
        } else if (readOutcome.probe.status >= 200 && readOutcome.probe.status < 300) {
          const rr = item('repoReadAccess');
          rr.status = 'ok'; rr.value = `可读（${firstName}）`;
        } else {
          setFail('repoReadAccess', classifyGtHttpStatus(readOutcome.probe.status, readOutcome.probe.text));
        }
      }

      /* 5) SSH 端口连通（信息性；未配置记「未获取」） */
      if (cfg.sshPort) {
        const host = new URL(base).hostname;
        try {
          await tcpProbe(host, cfg.sshPort);
          const sp = item('sshPort');
          sp.status = 'ok'; sp.value = `${host}:${cfg.sshPort} 可连`;
        } catch (e) {
          const c = classifyGtError(e, 'ssh-probe');
          setFail('sshPort', { reason: `SSH 端口 ${host}:${cfg.sshPort} 不可连：${c.reason}`, advice: c.advice });
        }
      } else {
        setUnknown('sshPort', '未配置 SSH 端口（可选）');
      }

      const detail = `已认证为 ${who}（${product.label}）· HTTP/${vp.httpVersion}` + (vp.tls ? ` · ${vp.tls}` : '');
      return { ok: true, detail, diagnostics: { items } };
    } catch (e) {
      // 兜底收敛：任何未预期异常也不外抛（保证 diagnostics 不丢失）
      const c = e instanceof AdapterError && e.code
        ? { code: e.code, reason: e.message, advice: '', raw: e.message }
        : classifyGtError(e, 'request');
      return failOut(c);
    }
  });
}