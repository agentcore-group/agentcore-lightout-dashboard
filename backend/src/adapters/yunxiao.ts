import { AdapterError, TestInput, TestResult, Tester } from '../domain/ports';
import { requireString, timed } from './http-util';
import { acsGet } from './acs-signature';

export interface YunxiaoOrg { orgId: string; name: string; alias: string; }

/**
 * 云效 OpenAPI 公共云仅提供中心接入点（杭州；VPC 为 devops-vpc），
 * 与企业实例所在地域无关 —— ListOrganizations 等管理接口全局生效。
 * region 参数保留用于未来多接入点扩展。
 */
export function yunxiaoHost(_region: string, network: string): string {
  return (network === 'vpc' ? 'devops-vpc.cn-hangzhou' : 'devops.cn-hangzhou') + '.aliyuncs.com';
}

/** 真实调用 ListOrganizations：返回该 AK 下可见的企业实例列表 */
export async function listOrganizations(region: string, network: string, ak: string, sk: string): Promise<YunxiaoOrg[]> {
  let json: Record<string, unknown>;
  try {
    json = await acsGet({
      host: yunxiaoHost(region, network),
      path: '/organizations/list',
      action: 'ListOrganizations',
      version: '2021-06-25',
      accessKeyId: ak,
      accessKeySecret: sk,
    });
  } catch (e) {
    const msg = (e as Error).message || '';
    // 云效按"登录即建号"注册用户身份：AK/SK 签名能通过，但账号从未登录过云效时无法自动注册
    if (msg.includes('已关联至云效账号')) {
      throw new AdapterError('签名认证已通过，但该阿里云账号尚未关联云效：请用该 AK/SK 所属账号（或其 RAM 子账号）在浏览器登录一次 devops.aliyun.com 完成云效身份激活后重试；若仍失败请确认该账号名下确有云效企业。');
    }
    throw e;
  }
  const result = (json as { result?: Array<Record<string, unknown>> }).result || [];
  return result.map(o => ({
    orgId: String(o.organizationId ?? ''),
    name: String(o.organizationName ?? '未命名企业'),
    alias: String(o.organizationAlias ?? ''),
  }));
}

/** 云效（Projex / Codeup / Flow 共用一套阿里云凭证）：ACS3 签名真实调用 ListOrganizations 校验 */
export const testYunxiao: Tester = input => timed(async () => {
  // 标准版实例（Region 版）：实例即组织，PAT 数据面，无需 organizationId
  if (input.config.mode === 'region') return testYunxiaoRegion(input);
  const region = requireString(input.config, 'region', '地域');
  const network = input.config.network === 'vpc' ? 'vpc' : 'public';
  const orgId = requireString(input.config, 'orgId', '企业实例（OrganizationId）');
  const ak = requireString(input.secrets, 'accessKeyId', 'AccessKey ID');
  const sk = requireString(input.secrets, 'accessKeySecret', 'AccessKey Secret');

  if (!/^LTAI[a-zA-Z0-9]{8,}$/.test(ak)) throw new AdapterError('AccessKey ID 格式不符（应以 LTAI 开头）');
  if (sk.length < 16) throw new AdapterError('AccessKey Secret 长度不符（通常为 30 位）');

  const orgs = await listOrganizations(region, network, ak, sk);
  if (!orgs.length) throw new AdapterError('签名认证通过，但该账号在云效名下没有任何企业实例');

  const org = orgs.find(o => o.orgId === orgId);
  if (!org) {
    throw new AdapterError(`所选企业实例不属于该账号。该账号可见企业：${orgs.map(o => o.name + '(' + o.orgId + ')').join('、')}`);
  }
  return { ok: true, detail: `已通过阿里云 ACS3 签名认证 · 企业「${org.name}」(${org.orgId}) · ${region}` };
});

/* ==================== 云效实例 PAT 数据面（Region 版 / 中心版，REQ-2026-1696） ==================== */
/**
 * Region 版（标准版/专属版）实例即独立组织：API 接入地址 = 实例访问域名（控制台 · 实例 · 网络配置），
 * 认证用个人访问令牌（x-yunxiao-token 头），路径前缀 /oapi/v1，无需 organizationId。
 * 中心版：统一接入点 openapi-rdc.aliyuncs.com，产品段（codeup/flow/projex）后插 organizations/{orgId} 段，
 * platform 身份段不带 org 段（官方文档 + 探针实证，设计契约 §2.2/§4.2）。
 */
const REGION_TIMEOUT_MS = 10000;
const PAGE_SIZE = 30;
const MAX_PAGES = 5; // 每资源最多拉 5 页（150 条），M 范围内够用且防失控

/** 中心版统一服务接入点（官方「服务接入点（domain）」文档；Region 版 = 实例访问域名） */
export const YUNXIAO_CENTRAL_BASE = 'https://openapi-rdc.aliyuncs.com';

/** 云效数据面调用上下文：orgId 存在 ⇔ 中心版（产品路径插 organizations/{orgId} 段）；
 *  缺省 = Region 版（路径逐字不变）。base 恒为接入点（中心版 = YUNXIAO_CENTRAL_BASE）。 */
export interface YunxiaoConn { base: string; pat: string; orgId?: string }

/** 中心版路径变换（纯函数）：org 段插在产品段（codeup|flow|projex）之后；
 *  platform 身份段不带 org 段；region（orgId 缺省）逐字返回。
 *  规则依据：官方 ListPipelines/GetUserByToken 文档 + 未鉴权探针（设计契约 §2.2）。 */
export function yunxiaoDataPath(path: string, orgId?: string): string {
  if (!orgId) return path;
  return path.replace(/^\/oapi\/v1\/(codeup|flow|projex)\//,
    `/oapi/v1/$1/organizations/${encodeURIComponent(orgId)}/`);
}

/** 规范化实例访问域名（去尾斜杠 + 协议校验） */
export function normalizeInstanceBase(raw: string): string {
  const base = raw.trim().replace(/\/+$/, '');
  if (!/^https:\/\/.+/.test(base)) throw new AdapterError('实例访问域名格式不符（应以 https:// 开头，如 https://xxx.devops.aliyuncs.com）');
  return base;
}

/** 身份与组织识别（按 conn 分版，REQ-2026-1696）：
 *  Region 版保持现网 users/current 逐字不变（生产已验证，零回归风险）；
 *  中心版以官方 GetUserByToken 文档路径 /platform/user 为契约（两版响应同构，设计契约 §2.2）。
 *  分版理由：统一切到 /platform/user 虽两版皆存在（探针实证），但 Region 现网路径已长期验证，
 *  无收益的统一只会引入回归面；中心版无存量包袱，直接采用官方文档路径。
 *  user.id = PAT 所属用户 ID（创建工作项的必填指派人）；orgId = lastOrganization（上次登录组织）。 */
export async function discoverIdentity(conn: YunxiaoConn): Promise<{
  user: { id: string; name: string; username: string };
  orgId: string;
}> {
  const path = conn.orgId ? '/oapi/v1/platform/user' : '/oapi/v1/platform/users/current';
  const cur = await yxRegion<Record<string, unknown>>(conn, 'GET', path);
  return {
    user: { id: String(cur.id ?? ''), name: String(cur.name ?? ''), username: String(cur.username ?? '') },
    orgId: String(cur.lastOrganization ?? ''),
  };
}

/** PAT 认证调用云效实例 /oapi/v1 数据面：非 2xx 抛 AdapterError（含服务端 errorCode） */
/** 403「no permission」时把缺失的 PAT 权限点指清楚（path+method → 权限点），避免客户对着通用报错猜 */
function yunxiaoScopeHint(path: string, method: 'GET' | 'POST' | 'PUT'): string {
  // REQ-2026-1701：写判定扩 PUT（PUT /codeup/ 仓库更新 = 代码管理→代码库→读写）；GET 与 POST projex :search 读例外逐字不变
  const write = method !== 'GET';
  if (path.startsWith('/oapi/v1/platform/')) return '组织管理→用户→只读';
  if (path.startsWith('/oapi/v1/codeup/')) {
    if (write) return '代码管理→代码库→读写';
    if (path.includes('/branches')) return '代码管理→分支→只读';
    // REQ-2026-1685 第 2 轮：GetCompare 为独立权限点（官方文档：代码管理→代码比较→只读），先于通用 /commits 判定
    if (path.includes('/compares')) return '代码管理→代码比较→只读';
    if (path.includes('/commits')) return '代码管理→提交→只读';
    // REQ-2026-1683（契约 §7）：MR 只读为独立权限点（轮级证据聚合 mergeRequests 段）
    if (path.includes('/changeRequests')) return '代码管理→合并请求→只读';
    return '代码管理→代码库→只读';
  }
  if (path.startsWith('/oapi/v1/flow/')) {
    // REQ-2026-1550：运行详情 / 任务日志为独立权限点（云效官方文档 Region 版），先于通用 /runs 判定
    if (/\/runs\/\d+\/job\/\d+\/log$/.test(path)) return '流水线→流水线运行任务→只读';
    if (/\/runs\/\d+$/.test(path)) return '流水线→流水线运行实例→只读';
    if (path.includes('/runs')) return write ? '流水线→流水线运行→读写' : '流水线→流水线运行→只读';
    return '流水线→流水线→只读';
  }
  if (path.startsWith('/oapi/v1/projex/')) {
    // search 为 POST 但属读操作；其余 POST（创建工作项）才是真正的写操作
    if (write && !path.endsWith(':search')) return '项目协作→工作项→读写';
    return '项目协作→项目/工作项→只读（search 为 POST 但属读操作）';
  }
  return '对应功能模块的读/写权限点';
}

/** 云效实例非 2xx 响应：附带上游 HTTP 状态码，供服务层区分「明确拒绝（4xx，未产生副作用）」与
 *  「超时/网络错误（结果未知）」——后者严禁重试非幂等的写操作 */
export class YunxiaoHttpError extends AdapterError {
  upstreamStatus: number;
  constructor(message: string, upstreamStatus: number) {
    super(message);
    this.name = 'YunxiaoHttpError';
    this.upstreamStatus = upstreamStatus;
  }
}

/** 读取上游 HTTP 状态码：非云效 HTTP 错误（超时/网络错误/其它异常）返回 null */
export function yunxiaoUpstreamStatus(e: unknown): number | null {
  return e instanceof YunxiaoHttpError ? e.upstreamStatus : null;
}

async function yxRegion<T>(conn: YunxiaoConn, method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown,
  timeoutMs: number = REGION_TIMEOUT_MS): Promise<T> {
  // 单一收口：中心版（conn.orgId 存在）在产品段后插 organizations/{orgId} 段；Region 逐字不变
  const url = conn.base + yunxiaoDataPath(path, conn.orgId);
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers: {
        'x-yunxiao-token': conn.pat,
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const reason = (e as Error).name === 'TimeoutError'
      ? `云效实例 ${conn.base} 连接超时（${timeoutMs}ms）——请检查实例公网访问是否开启`
      : `无法连接云效实例 ${conn.base}：${(e as Error).message}`;
    throw new AdapterError(reason);
  }
  const text = await res.text();
  let json: unknown = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON（网关 302 到门户 SPA 时返回 HTML） */ }
  if (!res.ok) {
    const err = json as { errorCode?: string; errorMessage?: string } | null;
    const msg = err?.errorMessage || err?.errorCode || text.slice(0, 160) || `HTTP ${res.status}`;
    const hint = !json && text.startsWith('<') ? '（接口路径未被实例网关识别）' : '';
    // 权限点判定用原始路径（前缀/子串/尾锚不受 org 段插入影响）；错误消息展示实际请求路径（中心版含 org 段，便于核对）
    const scope = res.status === 403 && /permission/i.test(msg)
      ? `；缺失 PAT 权限点：${yunxiaoScopeHint(path, method)}（云效→个人设置→个人访问令牌→选择权限 勾选后重试）`
      : '';
    throw new YunxiaoHttpError(`云效实例接口 ${yunxiaoDataPath(path, conn.orgId)} 失败（${res.status}）${hint}：${msg}${scope}`, res.status);
  }
  return json as T;
}

/** 分页拉取：每页 PAGE_SIZE，返回条数不足一页或达 MAX_PAGES 即停。
 *  REQ-2026-1701：additive 扩可选分页参数（分支全量拉满用 100/页×10 页，设计契约 v1.1 §3.3）；
 *  缺省不传 opts = 既有常量，既有调用点行为逐字不变。 */
async function yxRegionPaged<T>(
  conn: YunxiaoConn,
  fetchPage: (page: number) => Promise<T[]>,
  opts?: { pageSize?: number; maxPages?: number },
): Promise<T[]> {
  const pageSize = opts?.pageSize ?? PAGE_SIZE;
  const maxPages = opts?.maxPages ?? MAX_PAGES;
  const out: T[] = [];
  for (let page = 1; page <= maxPages; page++) {
    const rows = await fetchPage(page);
    out.push(...rows);
    if (rows.length < pageSize) break;
  }
  return out;
}

/* ---------- 代码管理（Codeup）：仓库 + 分支 + 最近提交（GitLab 同构，前端零改动复用） ---------- */

export interface YunxiaoRegionRepo {
  id: number;
  name: string;               // name_with_namespace
  description: string;
  visibility: string;
  defaultBranch: string;
  webUrl: string;
  lastActivityAt: string;
  branches: Array<{ name: string; commit: string; msg: string }>;
  commits: Array<{ hash: string; msg: string; author: string; time: string }>;
}

/** 定向核实分支是否存在（HD-BUG-005）：分支列表 search 参数已线上实测可用；
 *  search 为模糊匹配，须按名称精确过滤。失败按「不存在」处理（宁可保留源元数据值也不猜）。 */
async function regionBranchExists(conn: YunxiaoConn, id: number, name: string): Promise<boolean> {
  const rows = await yxRegion<Array<Record<string, unknown>>>(
    conn, 'GET',
    `/oapi/v1/codeup/repositories/${id}/branches?search=${encodeURIComponent(name)}&page=1&perPage=20`)
    .catch(() => []);
  return rows.some(b => String(b.name ?? '') === name);
}

async function regionRepoDetail(conn: YunxiaoConn, id: number, defaultBranch: string): Promise<Pick<YunxiaoRegionRepo, 'branches' | 'commits'> & { defaultBranch: string }> {
  const branchesRaw = await yxRegion<Array<Record<string, unknown>>>(conn, 'GET', `/oapi/v1/codeup/repositories/${id}/branches?page=1&perPage=5`)
    .catch(() => []);
  const branches = branchesRaw.map(b => {
    const c = (b.commit ?? {}) as Record<string, unknown>;
    return {
      name: String(b.name ?? ''),
      commit: String(c.id ?? '').slice(0, 7),
      msg: String(c.message ?? c.title ?? ''),
    };
  });
  // HD-BUG-005：分支列表只拉前 5 个（按字母序），真实默认分支（如 main）常不在其中，
  // 旧逻辑盲回退 branches[0] 会把无关分支（如 docs/hd-dev-environment）误写进快照 defaultBranch，
  // 导致下发 prompt 展示错误默认分支。改为定向存在性核实：
  // 1) rawDefault 非空且存在（首页命中或 search 核实）→ 保留；
  // 2) 确认不存在 → 尝试迁移约定替代 main（保留 master→main 迁移仓库的修正能力）；
  // 3) 仍不存在 → 保留 rawDefault（宁展示源元数据值也不猜 branches[0]）；
  // 4) rawDefault 为空 → 优先 main，否则维持 branches[0] 旧行为。
  // commits 的 refName 与 effectiveBranch 保持一致；分支不存在时拉取失败降级空列表（既有 catch）。
  let effectiveBranch = defaultBranch;
  if (defaultBranch) {
    const inPage = branches.some(b => b.name === defaultBranch);
    if (!inPage && !(await regionBranchExists(conn, id, defaultBranch))) {
      if (await regionBranchExists(conn, id, 'main')) effectiveBranch = 'main';
    }
  } else {
    effectiveBranch = (await regionBranchExists(conn, id, 'main')) ? 'main' : (branches[0]?.name || '');
  }
  const commitsRaw = await yxRegion<Array<Record<string, unknown>>>(conn, 'GET', `/oapi/v1/codeup/repositories/${id}/commits?refName=${encodeURIComponent(effectiveBranch)}&page=1&perPage=4`)
    .catch(() => []);
  const commits = commitsRaw.map(c => ({
    hash: String(c.id ?? '').slice(0, 7),
    msg: String(c.message ?? c.title ?? ''),
    author: String(c.author_name ?? (c.author as Record<string, unknown> | undefined)?.name ?? c.authorName ?? '—'),
    time: String(c.committed_date ?? c.committedDate ?? ''),
  }));
  return { defaultBranch: effectiveBranch, branches, commits };
}

/** 拉取标准版实例全部代码仓库（含分支与最近提交；上限 MAX_PAGES 页） */
export async function listRegionRepos(conn: YunxiaoConn): Promise<YunxiaoRegionRepo[]> {
  const rows = await yxRegionPaged<Record<string, unknown>>(conn, page =>
    yxRegion<Array<Record<string, unknown>>>(conn, 'GET', `/oapi/v1/codeup/repositories?page=${page}&perPage=${PAGE_SIZE}`));
  const out: YunxiaoRegionRepo[] = [];
  for (const p of rows) {
    const id = Number(p.id);
    let rawDefault = String(p.default_branch ?? p.defaultBranch ?? '');
    // REQ-2026-1701（实证修订，设计 v1.2 §3.3）：oapi 仓库列表响应不含 default_branch 字段（2026-12-23 实证），
    // 旧 'master' 猜测使 HD-BUG-005 兜底恒推导 main、与真实默认分支分歧（「立即同步」回退）。
    // 字段缺失时经单仓 GET 补全（与设置默认分支的读回确认同源）；GET 失败保留旧 'master' 猜测口径。
    // HD-BUG-005 核实逻辑块（regionRepoDetail）逐字不动，仅修正其输入 rawDefault 的来源。
    if (!rawDefault) {
      const detail = await yxRegion<Record<string, unknown>>(conn, 'GET', `/oapi/v1/codeup/repositories/${id}`).catch(() => null);
      rawDefault = String(detail?.default_branch ?? detail?.defaultBranch ?? '') || 'master';
    }
    // 分支/提交拉取失败不阻塞仓库列表（demo 库或权限不足时降级）；有效默认分支见 regionRepoDetail
    const detail = await regionRepoDetail(conn, id, rawDefault).catch(() => ({ defaultBranch: rawDefault, branches: [], commits: [] }));
    out.push({
      id,
      name: String(p.path_with_namespace ?? p.pathWithNamespace ?? p.name ?? ''),
      description: String(p.description ?? ''),
      visibility: p.visibility === 'private' ? '私有' : p.visibility === 'internal' ? '内部' : '公开',
      defaultBranch: detail.defaultBranch,
      webUrl: String(p.web_url ?? p.webUrl ?? ''),
      lastActivityAt: String(p.last_activity_at ?? p.lastActivityAt ?? ''),
      branches: detail.branches,
      commits: detail.commits,
    });
  }
  return out;
}

/** 轻量仓库清单（仅 id/名称/地址，不做逐仓分支与提交详情；供轮询探查新增仓库时使用） */
export async function listRegionRepoLite(conn: YunxiaoConn):
  Promise<Array<{ id: number; name: string; webUrl: string }>> {
  const rows = await yxRegionPaged<Record<string, unknown>>(conn, page =>
    yxRegion<Array<Record<string, unknown>>>(conn, 'GET', `/oapi/v1/codeup/repositories?page=${page}&perPage=${PAGE_SIZE}`));
  return rows.map(p => ({
    id: Number(p.id),
    name: String(p.path_with_namespace ?? p.pathWithNamespace ?? p.name ?? ''),
    webUrl: String(p.web_url ?? p.webUrl ?? ''),
  })).filter(r => r.id);
}

/* ---------- REQ-2026-1701：分支全量列表 + 设置默认分支（设计契约 v1.1 §3.3；上方 HD-BUG-005 核实块零改动） ---------- */

/** 分支拉满分页参数（设计契约 v1.1 §3.1）：perPage=100 经 TL 2026-12-23 实证 oapi 支持；
 *  上限 10 页 = 1000 条，达上限即标 truncated（含恰好 1000 条的保守口径，不得静默截断） */
const BRANCH_PAGE_SIZE = 100;
const BRANCH_MAX_PAGES = 10;
const BRANCH_CAP = BRANCH_PAGE_SIZE * BRANCH_MAX_PAGES;

/** 仓库分支全量列表（实时分页拉满，非 5 条快照）；映射口径与 regionRepoDetail 分支映射逐字一致 */
export async function listRegionRepoBranches(conn: YunxiaoConn, repoId: number):
  Promise<{ branches: Array<{ name: string; commit: string; msg: string }>; truncated: boolean }> {
  const rows = await yxRegionPaged<Record<string, unknown>>(conn, page =>
    yxRegion<Array<Record<string, unknown>>>(conn, 'GET',
      `/oapi/v1/codeup/repositories/${repoId}/branches?page=${page}&perPage=${BRANCH_PAGE_SIZE}`),
    { pageSize: BRANCH_PAGE_SIZE, maxPages: BRANCH_MAX_PAGES });
  const branches = rows.map(b => {
    const c = (b.commit ?? {}) as Record<string, unknown>;
    return {
      name: String(b.name ?? ''),
      commit: String(c.id ?? '').slice(0, 7),
      msg: String(c.message ?? c.title ?? ''),
    };
  });
  return { branches, truncated: branches.length >= BRANCH_CAP };
}

/** 设置仓库默认分支（真实修改源平台；TL 2026-12-23 线上闭环实证 PUT body {"defaultBranch"}，Region/中心版同契约）。
 *  执行序（设计契约 §3.2）：分支存在性预检（regionBranchExists 同款规则：search 模糊 + 名称精确过滤，失败按不存在处理）
 *  → PUT → GET 读回确认；任一步失败抛 AdapterError/YunxiaoHttpError，零快照写入。
 *  PUT 设值幂等；超时/网络错误结果未知不自动重试（由用户到源平台核对后手动重试）。 */
export async function setRegionRepoDefaultBranch(conn: YunxiaoConn, repoId: number, branch: string): Promise<string> {
  const rows = await yxRegion<Array<Record<string, unknown>>>(conn, 'GET',
    `/oapi/v1/codeup/repositories/${repoId}/branches?search=${encodeURIComponent(branch)}&page=1&perPage=20`)
    .catch(() => []);
  if (!rows.some(b => String(b.name ?? '') === branch)) {
    throw new AdapterError(`分支 ${branch} 不存在（或无分支读取权限），请刷新分支列表后重试`);
  }
  await yxRegion<unknown>(conn, 'PUT', `/oapi/v1/codeup/repositories/${repoId}`, { defaultBranch: branch });
  const detail = await yxRegion<Record<string, unknown>>(conn, 'GET', `/oapi/v1/codeup/repositories/${repoId}`);
  const obj = ((detail as { result?: unknown }).result ?? detail) as Record<string, unknown>;
  const actual = String(obj.default_branch ?? obj.defaultBranch ?? '');
  if (actual !== branch) {
    throw new AdapterError(`源平台返回的默认分支（${actual || '空'}）与目标（${branch}）不一致，本次设置未生效，请到源平台核对`);
  }
  return actual;
}

export interface YunxiaoRegionCommit {
  repoId: number; hash: string; shortId: string; title: string;
  author: string; time: string;   // time = committedDate 原样 ISO（带偏移），落库前 new Date 归一 UTC
  webUrl: string;
}

/** 增量拉取某仓库指定分支的新提交（REQ-2026-1472 轮询用：since 含边界，边界重取由 uniq_event 吸收；
 *  perPage=20 与 GitLab listNewCommits 同窗口）；committedDate 缺失的行不落库（避免 occurred_at 漂移破坏去重） */
export async function listRegionNewCommits(
  conn: YunxiaoConn, repoId: number, refName: string, sinceIso: string | null,
): Promise<YunxiaoRegionCommit[]> {
  const q = sinceIso ? `&since=${encodeURIComponent(sinceIso)}` : '';
  const rows = await yxRegion<Array<Record<string, unknown>>>(conn, 'GET',
    `/oapi/v1/codeup/repositories/${repoId}/commits?refName=${encodeURIComponent(refName)}&page=1&perPage=20${q}`);
  return rows.map(c => ({
    repoId,
    hash: String(c.id ?? ''),
    shortId: String(c.shortId ?? String(c.id ?? '').slice(0, 8)),
    title: String(c.title ?? c.message ?? ''),
    author: String(c.authorName ?? c.author_name ?? '—'),
    time: String(c.committedDate ?? c.committed_date ?? ''),
    webUrl: String(c.webUrl ?? c.web_url ?? ''),
  })).filter(c => c.time);
}

/** REQ-2026-1685（设计 §2.3/§4.1，E7 实证）：提交存在性守卫 —— GET commits?refName=<sha>&page=1&perPage=1，
 *  返回行 id===sha 才算命中（与生产在用端点 listRegionNewCommits 完全同构）。
 *  compare 对不存在/全 0 SHA 静默返回空集（E6），空集≠祖先证明，判级前必须先过本守卫；
 *  调用异常由服务层捕获归「不存在或不可确认」→ 未知。只读，无副作用。
 *  第 2 轮返修复核：与官方 ListCommits 文档 Region 契约逐字一致（refName 必填、page/perPage），QA live 观测可用 → 零改动。 */
export async function regionCommitExists(conn: YunxiaoConn, repoId: number, sha: string): Promise<boolean> {
  const rows = await yxRegion<Array<Record<string, unknown>>>(conn, 'GET',
    `/oapi/v1/codeup/repositories/${repoId}/commits?refName=${encodeURIComponent(sha)}&page=1&perPage=1`);
  return Array.isArray(rows) && rows.some(c => String(c.id ?? '') === sha);
}

/** REQ-2026-1685（设计 §2.3/§4.1；第 2 轮返修契约修正）：提交比较 —— GET /oapi/v1/codeup/repositories/{repoId}/compares?from=&to=&straight=false。
 *  官方 GetCompare 文档（适用版本：中心版、Region 版）明示 Region 路径为独立资源 /compares；参数与响应同 org 平面同构：
 *  compare(from,to).commits = to 有而 from 没有的提交（git from..to 语义；straight=false 走 Merge-Base）。
 *  第 1 轮 /commits/compare 为同构推断错误：该 URL 实际命中 GetCommit 单提交路由 /commits/{sha}（"compare" 被当作 sha），
 *  持有效 PAT 时后端解析 revision 失败 → HTTP 400（QA live 双向复现；根因与证据见第 2 轮冒烟记录）。
 *  仅计数出 adapter：{commitCount: commits.length, diffCount: diffs.length}；diffs 含代码内容，一律丢弃不返回（REQ-2026-1550 敏感字段纪律）。
 *  所需权限点：代码管理→代码比较→只读（独立于 提交→只读）；403/异常原样抛出，由服务层降级「未知」+中文原因（R1）。 */
export async function getRegionCommitCompare(
  conn: YunxiaoConn, repoId: number, from: string, to: string,
): Promise<{ commitCount: number; diffCount: number }> {
  const body = await yxRegion<Record<string, unknown>>(conn, 'GET',
    `/oapi/v1/codeup/repositories/${repoId}/compares?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&straight=false`);
  const commits = body?.commits;
  if (!Array.isArray(commits)) {
    throw new AdapterError('云效提交比较响应缺少 commits 数组（接口形态不符，祖先关系无法判定）');
  }
  const diffs = body?.diffs;
  return { commitCount: commits.length, diffCount: Array.isArray(diffs) ? diffs.length : 0 };
}

/** REQ-2026-1725（additive，契约 §3.2）：单提交详情 GetCommit —— GET /oapi/v1/codeup/repositories/{repoId}/commits/{sha}。
 *  1685 第 1 轮已证实该路由为 GetCommit 单提交；1725 实证门（2026-12-25，真实凭证只读探针）响应形态：
 *  {id, parentIds[], title, authorName, committedDate, webUrl, message, shortId, stats, ...}。
 *  404/异常经 yxRegion 抛 YunxiaoHttpError/AdapterError，由服务层段内降级（该提交不产出条目）。只读。 */
export interface RegionCommitDetail {
  id: string; parentIds: string[]; title: string; authorName: string;
  committedDate: string | null; webUrl: string | null;
}
export async function getRegionCommit(conn: YunxiaoConn, repoId: number, sha: string): Promise<RegionCommitDetail> {
  const c = await yxRegion<Record<string, unknown>>(conn, 'GET',
    `/oapi/v1/codeup/repositories/${repoId}/commits/${encodeURIComponent(sha)}`);
  return {
    id: String(c.id ?? ''),
    parentIds: Array.isArray(c.parentIds) ? c.parentIds.map(p => String(p)) : [],
    title: String(c.title ?? c.message ?? ''),
    authorName: String(c.authorName ?? c.author_name ?? ''),
    committedDate: c.committedDate != null ? String(c.committedDate) : (c.committed_date != null ? String(c.committed_date) : null),
    webUrl: c.webUrl != null ? String(c.webUrl) : (c.web_url != null ? String(c.web_url) : null),
  };
}

/** REQ-2026-1725（additive，契约 §3.2）：提交比较变更路径提取 —— 与 1685 getRegionCommitCompare 同端点同参数
 *  （GET /compares?from=&to=&straight=false），仅提取 diffs[] 的 {path, changeType}；
 *  diff 代码内容一律丢弃不返回（1550 敏感字段纪律）。实证门响应形态：diffs[] 含
 *  {newPath, oldPath, newFile, deletedFile, renamedFile, diff, binary, ...}；重命名取 newPath。
 *  前置守卫由服务层负责（GetCommit 命中即证明 sha 存在；compare 对不存在 SHA 静默空集，1685 E6）。 */
export interface RegionDiffPath { path: string; changeType: 'added' | 'deleted' | 'renamed' | 'modified' }
export async function getRegionCommitDiffPaths(
  conn: YunxiaoConn, repoId: number, from: string, to: string,
): Promise<RegionDiffPath[]> {
  const body = await yxRegion<Record<string, unknown>>(conn, 'GET',
    `/oapi/v1/codeup/repositories/${repoId}/compares?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&straight=false`);
  const diffs = body?.diffs;
  if (!Array.isArray(diffs)) {
    throw new AdapterError('云效提交比较响应缺少 diffs 数组（接口形态不符，变更集无法判定）');
  }
  const out: RegionDiffPath[] = [];
  for (const d of diffs as Array<Record<string, unknown>>) {
    const path = String(d.newPath ?? d.new_path ?? d.oldPath ?? d.old_path ?? '');
    if (!path) continue;
    const changeType = (d.newFile ?? d.new_file) ? 'added'
      : (d.deletedFile ?? d.deleted_file) ? 'deleted'
      : (d.renamedFile ?? d.renamed_file) ? 'renamed' : 'modified';
    out.push({ path, changeType });
  }
  return out;
}

/** 创建标准版实例代码库（POST /oapi/v1/codeup/repositories）；path 缺省由名称生成 */
export async function createRegionRepo(conn: YunxiaoConn, input: {
  name: string;
  path?: string;
  description?: string;
  visibility?: 'private' | 'internal' | 'public';
}): Promise<Record<string, unknown>> {
  const body: Record<string, unknown> = {
    name: input.name,
    path: input.path || input.name.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'repo-' + Date.now(),
    visibilityLevel: input.visibility === 'internal' ? 10 : input.visibility === 'public' ? 20 : 0,
  };
  if (input.description) body.description = input.description;
  return yxRegion<Record<string, unknown>>(conn, 'POST', '/oapi/v1/codeup/repositories', body);
}

/* ---------- 流水线（Flow） ---------- */

export interface YunxiaoRegionPipeline {
  pipelineId: number;
  name: string;
  status: string;      // 最近一次运行状态（无运行记录为空）
  createTime: string;  // ISO
}

/** 拉取标准版实例流水线列表 */
export async function listRegionPipelines(conn: YunxiaoConn): Promise<YunxiaoRegionPipeline[]> {
  const rows = await yxRegionPaged<Record<string, unknown>>(conn, page =>
    yxRegion<Array<Record<string, unknown>>>(conn, 'GET', `/oapi/v1/flow/pipelines?page=${page}&perPage=${PAGE_SIZE}`));
  return rows.map(p => ({
    pipelineId: Number(p.pipelineId ?? 0),
    name: String(p.pipelineName ?? ''),
    status: String(p.status ?? ''),
    createTime: Number(p.createTime) ? new Date(Number(p.createTime)).toISOString() : '',
  }));
}

export interface YunxiaoRegionRun {
  pipelineRunId: number;
  pipelineId: number;
  status: string;      // RUNNING / SUCCESS / FAIL（暂停/取消等）
  startTime: string;   // ISO
  endTime: string;     // ISO
  triggerMode: number; // 触发方式（4 = 手动运行）
  creatorAccountId: string;
}

/** 运行流水线：POST /oapi/v1/flow/pipelines/{id}/runs（创建新运行，空 body），返回新 pipelineRunId */
export async function runRegionPipeline(conn: YunxiaoConn, pipelineId: number): Promise<number> {
  return yxRegion<number>(conn, 'POST', `/oapi/v1/flow/pipelines/${pipelineId}/runs`);
}

/** 流水线运行记录：GET /oapi/v1/flow/pipelines/{id}/runs（最新在前） */
export async function listRegionPipelineRuns(conn: YunxiaoConn, pipelineId: number): Promise<YunxiaoRegionRun[]> {
  const rows = await yxRegion<Array<Record<string, unknown>>>(conn, 'GET', `/oapi/v1/flow/pipelines/${pipelineId}/runs`);
  return rows.map(r => ({
    pipelineRunId: Number(r.pipelineRunId ?? 0),
    pipelineId: Number(r.pipelineId ?? 0),
    status: String(r.status ?? ''),
    startTime: Number(r.startTime) ? new Date(Number(r.startTime)).toISOString() : '',
    endTime: Number(r.endTime) ? new Date(Number(r.endTime)).toISOString() : '',
    triggerMode: Number(r.triggerMode ?? 0),
    creatorAccountId: String(r.creatorAccountId ?? ''),
  }));
}

/* ---------- 流水线运行详情 / 失败任务日志（REQ-2026-1550，只读；设计 §2.2/§3.7） ---------- */

/** REQ-2026-1685（设计 §2.2）：制品提交提取 —— 逐字镜像 createFlow MCP extractSourceCommit
 *  （mcp/createFlow/src/yunxiao.js:78-113，E1/E2 多轮真实发布实证路径）：
 *  候选 = [raw.params, ...stages[].stageInfo.jobs[].params]；字符串候选 JSON.parse（失败跳过）；
 *  键序 CI_COMMIT_SHA → CI_COMMIT_SHA_1 → CI_COMMIT_ID → CI_COMMIT_ID_1 取第一个非空值。
 *  params 族全缺失时防御性兜底 sources[].data（E4 结构未核实：同名键 + commit/commitSha/commitId，
 *  解析异常静默跳过，不命中归 null）。提取值须过 40 位小写 hex 且非全 0 校验（短 SHA/脏值 → null → 未知）。
 *  原始 params/sources/globalParams/result/actions 一律不出 adapter（REQ-2026-1550 纪律）。 */
function extractRunSourceCommit(raw: Record<string, unknown>): string | null {
  const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
  const validSha = (v: unknown): string | null => {
    const s = String(v ?? '');
    return /^[0-9a-f]{40}$/.test(s) && !/^0{40}$/.test(s) ? s : null;
  };
  const KEYS = ['CI_COMMIT_SHA', 'CI_COMMIT_SHA_1', 'CI_COMMIT_ID', 'CI_COMMIT_ID_1'];
  const candidates: unknown[] = [raw.params];
  const stages = Array.isArray(raw.stages) ? (raw.stages as Array<Record<string, unknown>>) : [];
  for (const stage of stages) {
    const info = isObj(stage?.stageInfo) ? stage.stageInfo : stage;
    const jobs = Array.isArray(info?.jobs) ? (info.jobs as Array<Record<string, unknown>>) : [];
    for (const job of jobs) candidates.push(job?.params);
  }
  for (const candidate of candidates) {
    if (!candidate) continue;
    let parsed: unknown = candidate;
    if (typeof candidate === 'string') {
      try { parsed = JSON.parse(candidate); } catch { continue; }
    }
    if (!isObj(parsed)) continue;
    for (const key of KEYS) {
      if (parsed[key]) return validSha(parsed[key]);
    }
  }
  // sources 防御性兜底（未核实路径：任何异常静默跳过，绝不臆造提交）
  const sources = Array.isArray(raw.sources) ? (raw.sources as Array<Record<string, unknown>>) : [];
  for (const src of sources) {
    let data: unknown = src?.data;
    if (typeof data === 'string') {
      try { data = JSON.parse(data); } catch { continue; }
    }
    if (!isObj(data)) continue;
    for (const key of [...KEYS, 'commit', 'commitSha', 'commitId']) {
      const sha = validSha(data[key]);
      if (sha) return sha;
    }
  }
  return null;
}

/** 运行详情最小映射：仅 status + 阶段序 jobs[]{id,name,status}；
 *  原始返回的 globalParams/sources/params/result/actions 等敏感/无关字段一律丢弃，不出 adapter。
 *  REQ-2026-1685 增量：仅追加 sourceCommit（40 位 hex 制品提交，提取不到 null），其余字段零改动 */
export interface YunxiaoRegionRunDetail {
  pipelineRunId: number;
  pipelineId: number;
  status: string; // FAIL / SUCCESS / RUNNING（云效 GetPipelineRun 原值）
  /** 制品提交（params/job.params CI_COMMIT_SHA 族主路径 + sources 防御兜底；40 位 hex 且非全 0，缺失/脏值 null） */
  sourceCommit: string | null;
  stages: Array<{
    name: string;
    status: string;
    jobs: Array<{ id: number; name: string; status: string }>;
  }>;
}

/** 运行详情：GET /oapi/v1/flow/pipelines/{id}/runs/{runId}（Region 版 GetPipelineRun；权限点=流水线运行实例·只读） */
export async function getRegionPipelineRun(conn: YunxiaoConn, pipelineId: number, runId: number): Promise<YunxiaoRegionRunDetail> {
  const r = await yxRegion<Record<string, unknown>>(conn, 'GET', `/oapi/v1/flow/pipelines/${pipelineId}/runs/${runId}`);
  const stages = Array.isArray(r.stages) ? (r.stages as Array<Record<string, unknown>>) : [];
  return {
    pipelineRunId: Number(r.pipelineRunId ?? 0),
    pipelineId: Number(r.pipelineId ?? 0),
    status: String(r.status ?? ''),
    sourceCommit: extractRunSourceCommit(r),
    stages: stages.map(s => {
      const info = (s.stageInfo ?? {}) as Record<string, unknown>;
      const jobs = Array.isArray(info.jobs) ? (info.jobs as Array<Record<string, unknown>>) : [];
      return {
        name: String(info.name ?? s.name ?? ''),
        status: String(info.status ?? ''),
        jobs: jobs.map(j => ({ id: Number(j.id ?? 0), name: String(j.name ?? ''), status: String(j.status ?? '') })),
      };
    }),
  };
}

/** 任务运行日志（Region 版 GetPipelineJobRunLog 返回三元组；more=上游是否还有更新日志，last 语义未文档化、v1 不做游标翻页） */
export interface YunxiaoRegionJobLog { content: string; last: number; more: boolean }

/** 任务日志：GET /oapi/v1/flow/pipelines/{id}/runs/{runId}/job/{jobId}/log（权限点=流水线运行任务·只读） */
export async function getRegionPipelineJobRunLog(conn: YunxiaoConn, pipelineId: number, runId: number, jobId: number): Promise<YunxiaoRegionJobLog> {
  const r = await yxRegion<Record<string, unknown>>(conn, 'GET', `/oapi/v1/flow/pipelines/${pipelineId}/runs/${runId}/job/${jobId}/log`);
  return { content: String(r.content ?? ''), last: Number(r.last ?? 0), more: r.more === true };
}

/* ---------- 项目协作（Projex）：项目 + 工作项 ---------- */

export interface YunxiaoRegionProject { id: string; name: string; }

export interface YunxiaoRegionWorkitem {
  id: string;
  serialNumber: string; // 需求编号（如 DSDD-123）
  title: string;
  statusName: string;   // 平台侧状态显示名（如 待处理）
  owner: string;
  createdAt: string;
  project: string;      // 所属项目名
  description: string;
}

/** 拉取标准版实例项目列表 */
export async function listRegionProjects(conn: YunxiaoConn): Promise<YunxiaoRegionProject[]> {
  const rows = await yxRegionPaged<Record<string, unknown>>(conn, page =>
    yxRegion<Array<Record<string, unknown>>>(conn, 'POST', `/oapi/v1/projex/projects:search`, { page, perPage: PAGE_SIZE }));
  return rows.map(p => ({ id: String(p.id ?? ''), name: String(p.name ?? '') })).filter(p => p.id);
}

/** 按项目拉取需求类工作项（category=Req；单项目上限 2 页） */
async function listRegionProjectWorkitems(conn: YunxiaoConn, spaceId: string): Promise<YunxiaoRegionWorkitem[]> {
  const out: YunxiaoRegionWorkitem[] = [];
  for (let page = 1; page <= 2; page++) {
    const rows = await yxRegion<Array<Record<string, unknown>>>(
      conn, 'POST', '/oapi/v1/projex/workitems:search',
      { spaceId, category: 'Req', page, perPage: 50 }).catch(() => []);
    out.push(...rows.map(w => {
      const status = (w.status ?? {}) as Record<string, unknown>;
      const owner = (w.assignedTo ?? {}) as Record<string, unknown>;
      const space = (w.space ?? {}) as Record<string, unknown>;
      return {
        id: String(w.id ?? ''),
        serialNumber: String(w.serialNumber ?? ''),
        title: String(w.subject ?? ''),
        statusName: String(status.displayName ?? status.name ?? ''),
        owner: String(owner.name ?? '—'),
        createdAt: String(w.gmtCreate ?? ''),
        project: String(space.name ?? ''),
        description: String(w.description ?? ''),
      };
    }).filter(w => w.id));
    if (rows.length < 50) break;
  }
  return out;
}

/** 拉取全部项目的需求工作项（逐项目串行；无项目返回空数组） */
export async function listRegionWorkitems(conn: YunxiaoConn, spaceId?: string): Promise<YunxiaoRegionWorkitem[]> {
  // 绑定型需求源：指定 spaceId 时只拉该云效项目（项目维度隔离）
  const projects = spaceId ? [{ id: spaceId }] : await listRegionProjects(conn);
  const out: YunxiaoRegionWorkitem[] = [];
  for (const p of projects) {
    out.push(...await listRegionProjectWorkitems(conn, p.id));
  }
  return out;
}

/** 回源拉取单个需求工作项（Webhook 兜底：payload 字段不全时按 ID 取权威数据，取不到返回 null） */
export async function getRegionWorkitem(conn: YunxiaoConn, workitemId: string): Promise<YunxiaoRegionWorkitem | null> {
  const w = await yxRegion<Record<string, unknown>>(conn, 'GET', `/oapi/v1/projex/workitems/${encodeURIComponent(workitemId)}`)
    .catch(() => null);
  if (!w) return null;
  const status = (w.status ?? {}) as Record<string, unknown>;
  const owner = (w.assignedTo ?? {}) as Record<string, unknown>;
  const space = (w.space ?? {}) as Record<string, unknown>;
  return {
    id: String(w.id ?? ''),
    serialNumber: String(w.serialNumber ?? ''),
    title: String(w.subject ?? ''),
    statusName: String(status.displayName ?? status.name ?? ''),
    owner: String(owner.name ?? '—'),
    createdAt: String(w.gmtCreate ?? ''),
    project: String(space.name ?? ''),
    description: String(w.description ?? ''),
  };
}

/* ---------- 创建需求工作项（本地需求转发到云效项目；需 PAT「项目协作→工作项→读写」） ---------- */

export interface YunxiaoRegionWorkitemType {
  id: string;
  name: string;
  categoryId: string;    // Req / Bug / Task
  defaultType: boolean;  // 是否项目内默认类型
  enable: boolean;
}

/** 项目下某类别的工作项类型（创建工作项的必填 workitemTypeId 由此获取）：
 *  GET /oapi/v1/projex/projects/{id}/workitemTypes?category=Req */
export async function listRegionWorkitemTypes(
  conn: YunxiaoConn, spaceId: string, category = 'Req',
): Promise<YunxiaoRegionWorkitemType[]> {
  const rows = await yxRegion<Array<Record<string, unknown>>>(
    conn, 'GET', `/oapi/v1/projex/projects/${encodeURIComponent(spaceId)}/workitemTypes?category=${encodeURIComponent(category)}`);
  return rows.map(t => ({
    id: String(t.id ?? ''),
    name: String(t.name ?? ''),
    categoryId: String(t.categoryId ?? ''),
    defaultType: t.defaultType === true,
    enable: t.enable !== false,
  })).filter(t => t.id);
}

export interface YunxiaoRegionWorkitemField {
  id: string;
  name: string;
  format?: string;   // list = 单选（优先级等）
  type?: string;     // NativeField 系统字段 / CustomField 自定义字段
  required?: boolean;
  options?: Array<{ id?: string; identifier?: string; value?: string; displayValue?: string; valueEn?: string }>;
}

/** 工作项类型字段配置（读取优先级等单选字段的可选值）：
 *  GET /oapi/v1/projex/projects/{projectId}/workitemTypes/{id}/fields */
export async function getRegionWorkitemTypeFields(
  conn: YunxiaoConn, spaceId: string, workitemTypeId: string,
): Promise<YunxiaoRegionWorkitemField[]> {
  const rows = await yxRegion<Array<Record<string, unknown>>>(
    conn, 'GET',
    `/oapi/v1/projex/projects/${encodeURIComponent(spaceId)}/workitemTypes/${encodeURIComponent(workitemTypeId)}/fields`);
  return rows.map(f => ({
    id: String(f.id ?? ''),
    name: String(f.name ?? ''),
    format: f.format == null ? undefined : String(f.format),
    type: f.type == null ? undefined : String(f.type),
    required: f.required === true,
    options: Array.isArray(f.options)
      ? f.options.map((o: Record<string, unknown>) => ({
        id: o.id == null ? undefined : String(o.id),
        identifier: o.identifier == null ? undefined : String(o.identifier),
        value: o.value == null ? undefined : String(o.value),
        displayValue: o.displayValue == null ? undefined : String(o.displayValue),
        valueEn: o.valueEn == null ? undefined : String(o.valueEn),
      }))
      : undefined,
  })).filter(f => f.id);
}

export interface YunxiaoRegionWorkitemCreateInput {
  spaceId: string;                               // 项目 id（必填）
  subject: string;                               // 标题（必填）
  workitemTypeId: string;                        // 工作项类型 id（必填）
  assignedTo: string;                            // 指派人 userId（必填）
  description?: string;                          // 描述（formatType 对应的格式）
  formatType?: 'RICHTEXT' | 'MARKDOWN';
  customFieldValues?: Record<string, string>;    // 自定义字段值（如 priority = 可选值标识）
}

/** 创建工作项：POST /oapi/v1/projex/workitems，返回新工作项 { id }。
 *  描述可携带内联 base64 图片，请求体较大，超时单独放宽 */
const CREATE_WORKITEM_TIMEOUT_MS = 30000;
export async function createRegionWorkitem(
  conn: YunxiaoConn, input: YunxiaoRegionWorkitemCreateInput,
): Promise<{ id: string }> {
  const json = await yxRegion<Record<string, unknown>>(
    conn, 'POST', '/oapi/v1/projex/workitems', input, CREATE_WORKITEM_TIMEOUT_MS);
  const id = String(json?.id ?? '');
  if (!id) throw new AdapterError('云效创建工作项未返回工作项 ID（结果未知）：请先到云效项目确认是否已创建，再决定是否重试');
  return { id };
}

/* ---------- 探活 ---------- */

/** 标准版实例探活：PAT 真实调用 Flow / Codeup 只读接口，返回连通性与数据量摘要 */
export async function testYunxiaoRegion(input: TestInput): Promise<{ ok: true; detail: string }> {
  const base = normalizeInstanceBase(requireString(input.config, 'apiBaseUrl', '实例访问域名'));
  const pat = requireString(input.secrets, 'pat', '个人访问令牌');
  if (!pat.startsWith('pt-')) throw new AdapterError('个人访问令牌格式不符（应以 pt- 开头）');

  // 集成注册表 Region 链路：无 orgId 的 conn → Region 路径逐字不变
  const conn: YunxiaoConn = { base, pat };
  const [pipelines, repos] = await Promise.all([
    listRegionPipelines(conn),
    listRegionRepos(conn),
  ]);
  const host = base.replace(/^https:\/\//, '');
  return {
    ok: true,
    detail: `已认证（云效标准版实例 ${host}）· 流水线 ${pipelines.length} 条 · 代码库 ${repos.length} 个（PAT 已加密落库）`,
  };
}

/* ==================== 平台级全局云效凭证（Region：实例域名 + 用户名 + PAT；中心版：用户名 + PAT + 组织标识） ==================== */
/**
 * 全局云效凭证：与具体数据源（Projex / Codeup / Flow）解耦，
 * 三处数据面统一复用（服务端经 openYunxiaoCredential 解密后以 x-yunxiao-token 调用）。
 * REQ-2026-1696：增 mode（region|central）与 orgId；旧数据缺省按 region 解读（不迁移）。
 */
export interface YunxiaoCredentialInput {
  apiBaseUrl: string;
  username: string;
  pat: string;
  /** 版本类型：缺省按 region 解读（存量兼容，不迁移） */
  mode?: 'region' | 'central';
  /** 中心版组织标识（手填，组织管理后台 → 基本信息）；region 忽略 */
  orgId?: string;
}

/** 归一式补全（纯函数，无网络调用）：mode 缺省 region；central 时 apiBaseUrl 强制 = 中心版常量
 *  （忽略任何传入值，防误填/注入）、orgId trim；region 时 apiBaseUrl trim、orgId 丢弃。
 *  test/preview/save 三个提交路径统一先过本函数（设计契约 §3.2.3）。 */
export function withYunxiaoDefaults(cred: YunxiaoCredentialInput): YunxiaoCredentialInput {
  if (cred.mode === 'central') {
    return { ...cred, mode: 'central', apiBaseUrl: YUNXIAO_CENTRAL_BASE, orgId: (cred.orgId ?? '').trim() };
  }
  const { orgId: _drop, ...rest } = cred;
  return { ...rest, mode: 'region', apiBaseUrl: (cred.apiBaseUrl ?? '').trim() };
}

/** 校验凭证格式（按 mode 分支）：region 逐字保留既有约定（域名 https、PAT 以 pt- 开头）；
 *  central 用户名/PAT 同约定 + orgId trim 非空且长度 ≤64（真实样本 UUID 与 24 位 hex 并存，不做字符集强假设） */
export function validateYunxiaoCredential(cred: YunxiaoCredentialInput): void {
  if (cred.mode === 'central') {
    // central：用户名/PAT 同 region 约定 + orgId 必填（接入点恒为常量，不参与域名校验）
    if (!(cred.username ?? '').trim()) throw new AdapterError('用户名不能为空（云效实例登录名）');
    const pat = (cred.pat ?? '').trim();
    if (!pat) throw new AdapterError('个人访问令牌（PAT）不能为空');
    if (!pat.startsWith('pt-')) throw new AdapterError('个人访问令牌格式不符（应以 pt- 开头，实例门户 → 个人设置 → 个人访问令牌）');
    const orgId = (cred.orgId ?? '').trim();
    if (!orgId) throw new AdapterError('组织标识（OrganizationId）不能为空：请到云效组织管理后台 → 基本信息 页面获取组织 ID');
    if (orgId.length > 64) throw new AdapterError('组织标识格式不符（长度超限）：请核对组织管理后台 → 基本信息中的组织 ID');
    return;
  }
  // region：既有校验顺序与文案逐字不变
  const base = (cred.apiBaseUrl ?? '').trim();
  if (!/^https:\/\/.+/.test(base)) {
    throw new AdapterError('实例访问域名格式不符（应以 https:// 开头，如 https://example-cn-beijing.devops.aliyuncs.com）');
  }
  if (!(cred.username ?? '').trim()) throw new AdapterError('用户名不能为空（云效实例登录名）');
  const pat = (cred.pat ?? '').trim();
  if (!pat) throw new AdapterError('个人访问令牌（PAT）不能为空');
  if (!pat.startsWith('pt-')) throw new AdapterError('个人访问令牌格式不符（应以 pt- 开头，实例门户 → 个人设置 → 个人访问令牌）');
}

/** 探活（按 mode 分支）：真实调用身份接口识别 PAT 所属身份，并与填写的用户名比对（不一致仅提示不阻断）。
 *  region：users/current 逐字不变；central：官方 GetUserByToken 路径 platform/user（不带 org 段），
 *  另将手填 orgId 与 lastOrganization 交叉核对（不一致仅提示不阻断——lastOrganization 为上次登录组织，
 *  多组织用户可合法不同；错误 orgId 的数据面后果由同步链路如实报错暴露）。 */
export async function testYunxiaoCredential(cred: YunxiaoCredentialInput): Promise<TestResult> {
  return timed(async () => {
    const c = withYunxiaoDefaults(cred);
    validateYunxiaoCredential(c);
    const base = normalizeInstanceBase(c.apiBaseUrl);
    const conn: YunxiaoConn = { base, pat: c.pat.trim(), ...(c.mode === 'central' && c.orgId ? { orgId: c.orgId } : {}) };
    const { user, orgId } = await discoverIdentity(conn);
    const filled = c.username.trim();
    const identified = String(user.username ?? '').trim() || String(user.name ?? '').trim();
    const mismatch = identified && filled !== String(user.username ?? '').trim() && filled !== String(user.name ?? '').trim();
    const mismatchNote = mismatch ? ' · 注意：填写的用户名与 PAT 所属身份不一致，请核对' : '';
    if (c.mode === 'central') {
      const orgNote = orgId && orgId !== c.orgId
        ? ` · 注意：填写的组织标识与 PAT 上次登录组织（${orgId}）不一致，请核对组织 ID（组织管理后台 → 基本信息）`
        : '';
      return {
        ok: true,
        detail: `已认证为 ${identified || '未知用户'} · 中心版（openapi-rdc.aliyuncs.com）· 组织 ${c.orgId}`
          + mismatchNote + orgNote,
      };
    }
    return {
      ok: true,
      detail: `已认证为 ${identified || '未知用户'} · 实例 ${base.replace(/^https:\/\//, '')}`
        + (orgId ? ` · 组织 ${orgId}` : '')
        + mismatchNote,
    };
  });
}

/* ---------- REQ-2026-1683（契约 §7）：Codeup 合并请求只读（轮级证据聚合 mergeRequests 段） ----------
 * 路径经未鉴权路由探针核实（2026-12-20，repo 4990484）：
 *   list   GET /oapi/v1/codeup/changeRequests?projectIds={repoId}            → 401 JSON（路由存在，鉴权前置）
 *   detail GET /oapi/v1/codeup/repositories/{repoId}/changeRequests/{localId} → 401 JSON（路由存在）
 *   对照：已知存在的 /repositories/{id}/branches 亦 401；repositories/{id}/changeRequests(list)、
 *         mergeRequests(list/detail) 变体均 404（不存在，勿用）。
 * 字段映射以 MCP 经验核实的 MR DTO 为准（localId/title/state/sourceBranch/targetBranch/mergedRevision/
 *   detailUrl/author/createTime/updateTime/description），并对常见别名做防御性归一；缺失键 → null（不造数）。
 * 认证态字段核实待实例 PAT 可用时补做（本任务不携带凭证）；403/401/超时由服务层按段降级（契约 §5）。
 * 硬边界：仅 GET 只读；零写入；复用 yxRegion 10s 超时。 */

/** Region 版 MR 归一 DTO（state 小写归一：上游 MERGED/OPENED/CLOSED → merged/opened/closed） */
export interface RegionChangeRequest {
  localId: number;
  title: string;
  state: string;
  sourceBranch: string;
  targetBranch: string;
  mergedRevision: string | null;
  detailUrl: string | null;
  authorName: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  description: string | null;
  /** REQ-2026-1780 v2（additive）：上游原始状态（UNDER_REVIEW/TO_BE_MERGED/MERGED…；缺失 null） */
  status: string | null;
  /** REQ-2026-1780 v2（additive）：合并门禁是否全部通过（缺失 null=未核实，服务层保守拒绝） */
  allRequirementsPass: boolean | null;
  /** REQ-2026-1780 v2（additive）：冲突检查状态（NO_CONFLICT…；缺失 null） */
  conflictCheckStatus: string | null;
  /** REQ-2026-1780 v2（additive）：合并方式（no-fast-forward/squash…；缺失 null，squash 判定留档） */
  mergeType: string | null;
  /* ---- additive（经验总结 2026-12-28：合并门禁可观测）----
   * 以下字段仅在上游原始详情返回时携带（缺省不出现）。
   * 背景：MR 合并 405「该状态下的评审不允许合并」常由 COMMENTS_CHECK（未解决评论）触发，
   * 旧归一化丢弃 checkList/unResolvedCommentCount 导致排障盲区。 */
  /** 未解决评论数（>0 且 COMMENTS_CHECK 启用时阻断合并） */
  unResolvedCommentCount?: number | null;
  /** 评论总数 */
  totalCommentCount?: number | null;
  /** 源分支领先目标分支提交数 */
  ahead?: number | null;
  /** 源分支落后目标分支提交数 */
  behind?: number | null;
  /** 合并门禁逐项结果（requirementRuleItems：MERGE_CONFLICT_CHECK/REVIEWER_APPROVED_CHECK/COMMENTS_CHECK…） */
  checkList?: {
    requirementRuleItems?: Array<{ itemType: string; pass: boolean }>;
    needAttentionItems?: unknown[];
  } | null;
  /** 评审人摘要（reviewOpinionStatus=PASS/NOT_PASS；hasReviewed/hasCommented） */
  reviewers?: Array<{
    userId?: string | null;
    username?: string | null;
    name?: string | null;
    reviewOpinionStatus?: string | null;
    hasReviewed?: boolean | null;
    hasCommented?: boolean | null;
    reviewTime?: string | null;
  }> | null;
}

const mrIsoOrNull = (v: unknown): string | null => {
  if (typeof v !== 'string' || !v.trim()) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

const mrStrOrNull = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null);
const mrNumOrNull = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const mrBoolOrNull = (v: unknown): boolean | null => (typeof v === 'boolean' ? v : null);

/** 防御性归一：兼容 localId/id、state/status、createTime/createdAt、author 对象/字符串等常见别名 */
function normalizeRegionChangeRequest(raw: Record<string, unknown>): RegionChangeRequest {
  const author = raw.author;
  const authorName = typeof author === 'string' ? author
    : author && typeof author === 'object'
      ? mrStrOrNull((author as Record<string, unknown>).name)
        ?? mrStrOrNull((author as Record<string, unknown>).displayName)
        ?? mrStrOrNull((author as Record<string, unknown>).username)
      : mrStrOrNull(raw.authorName);
  const localId = Number(raw.localId ?? raw.id ?? 0);
  const out: RegionChangeRequest = {
    localId: Number.isFinite(localId) ? localId : 0,
    title: String(raw.title ?? ''),
    state: String(raw.state ?? raw.status ?? '').toLowerCase(),
    sourceBranch: String(raw.sourceBranch ?? ''),
    targetBranch: String(raw.targetBranch ?? ''),
    mergedRevision: mrStrOrNull(raw.mergedRevision ?? raw.mergedRevisionSha ?? raw.mergeCommitSha),
    detailUrl: mrStrOrNull(raw.detailUrl ?? raw.webUrl),
    authorName,
    createdAt: mrIsoOrNull(raw.createTime ?? raw.createdAt),
    updatedAt: mrIsoOrNull(raw.updateTime ?? raw.updatedAt),
    description: mrStrOrNull(raw.description),
    status: mrStrOrNull(raw.status ?? raw.state),
    allRequirementsPass: typeof raw.allRequirementsPass === 'boolean' ? raw.allRequirementsPass : null,
    conflictCheckStatus: mrStrOrNull(raw.conflictCheckStatus),
    mergeType: mrStrOrNull(raw.mergeType),
  };
  // additive：仅上游返回时携带，避免改变既有（无这些键的）DTO 形状
  if (raw.status !== undefined) out.status = mrStrOrNull(raw.status);
  if (raw.allRequirementsPass !== undefined) out.allRequirementsPass = mrBoolOrNull(raw.allRequirementsPass);
  if (raw.conflictCheckStatus !== undefined) out.conflictCheckStatus = mrStrOrNull(raw.conflictCheckStatus);
  if (raw.unResolvedCommentCount !== undefined) out.unResolvedCommentCount = mrNumOrNull(raw.unResolvedCommentCount);
  if (raw.totalCommentCount !== undefined) out.totalCommentCount = mrNumOrNull(raw.totalCommentCount);
  if (raw.ahead !== undefined) out.ahead = mrNumOrNull(raw.ahead);
  if (raw.behind !== undefined) out.behind = mrNumOrNull(raw.behind);
  if (raw.checkList && typeof raw.checkList === 'object') {
    const cl = raw.checkList as Record<string, unknown>;
    const items = Array.isArray(cl.requirementRuleItems)
      ? (cl.requirementRuleItems as Array<Record<string, unknown>>)
          .map(i => ({ itemType: String(i.itemType ?? ''), pass: i.pass === true }))
          .filter(i => i.itemType)
      : undefined;
    out.checkList = {
      ...(items ? { requirementRuleItems: items } : {}),
      ...(Array.isArray(cl.needAttentionItems) ? { needAttentionItems: cl.needAttentionItems } : {}),
    };
  }
  if (Array.isArray(raw.reviewers)) {
    out.reviewers = (raw.reviewers as Array<Record<string, unknown>>).map(r => ({
      userId: mrStrOrNull(r.userId),
      username: mrStrOrNull(r.username),
      name: mrStrOrNull(r.name ?? r.displayName),
      reviewOpinionStatus: mrStrOrNull(r.reviewOpinionStatus),
      hasReviewed: mrBoolOrNull(r.hasReviewed),
      hasCommented: mrBoolOrNull(r.hasCommented),
      reviewTime: mrIsoOrNull(r.reviewTime),
    }));
  }
  return out;
}

/** MR 列表响应解包：兼容裸数组 / {result} / {changeRequests} / {data} 包裹 */
function unwrapMrList(j: unknown): Record<string, unknown>[] {
  if (Array.isArray(j)) return j as Record<string, unknown>[];
  if (j && typeof j === 'object') {
    const o = j as Record<string, unknown>;
    for (const k of ['result', 'changeRequests', 'mergeRequests', 'data']) {
      if (Array.isArray(o[k])) return o[k] as Record<string, unknown>[];
    }
  }
  return [];
}

/** 列出某代码库的合并请求（只读 GET；state/search 可选；按更新时间倒序单页，perPage≤100）。
 *  403/401/超时/网络错误经 yxRegion 抛 YunxiaoHttpError/AdapterError，由服务层按段降级。 */
export async function listRegionChangeRequests(
  conn: YunxiaoConn, repoId: number,
  opts: { state?: 'merged' | 'opened' | 'closed'; search?: string; page?: number; perPage?: number } = {},
): Promise<RegionChangeRequest[]> {
  const qs = new URLSearchParams();
  qs.set('projectIds', String(repoId));
  if (opts.state) qs.set('state', opts.state);
  if (opts.search && opts.search.trim()) qs.set('search', opts.search.trim());
  qs.set('page', String(opts.page ?? 1));
  qs.set('perPage', String(Math.min(Math.max(opts.perPage ?? 20, 1), 100)));
  qs.set('orderBy', 'updated_at');
  qs.set('sort', 'desc');
  const j = await yxRegion<unknown>(conn, 'GET', `/oapi/v1/codeup/changeRequests?${qs.toString()}`);
  return unwrapMrList(j).map(normalizeRegionChangeRequest);
}

/** 单个合并请求详情（只读 GET；补 description/mergedRevision）。上游 404 → null（不存在，不抛）。 */
export async function getRegionChangeRequest(
  conn: YunxiaoConn, repoId: number, localId: number,
): Promise<RegionChangeRequest | null> {
  let j: unknown;
  try {
    j = await yxRegion<unknown>(conn, 'GET',
      `/oapi/v1/codeup/repositories/${repoId}/changeRequests/${localId}`);
  } catch (e) {
    if (yunxiaoUpstreamStatus(e) === 404) return null;
    throw e;
  }
  const obj = (j && typeof j === 'object' && !Array.isArray(j)) ? j as Record<string, unknown> : null;
  const raw = obj
    ? (obj.result && typeof obj.result === 'object' && !Array.isArray(obj.result)
      ? obj.result as Record<string, unknown>
      : obj)
    : null;
  return raw ? normalizeRegionChangeRequest(raw) : null;
}
