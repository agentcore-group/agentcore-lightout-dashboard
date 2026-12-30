import { createHash } from 'node:crypto';
import { AdapterError } from '../domain/ports';
import { listServiceEndpoints } from './agentcore';

/**
 * AgentCore workspace 用户密码验证（M7 导入 Agent 团队）。
 *
 * workspace 用户不支持 Matrix `m.login.password`（返回 M_FORBIDDEN），必须走 AgentIdentity SSO；
 * 但「验证密码」只需 SSO 流程的前 4 步（到 password/login 拿到 success），
 * 无需完成后半段重定向链去换取 Matrix access_token。密码仅在内存流转，绝不落日志/落库。
 *
 * 流程（与 skill `matrix_login.py` 一致）：
 *   0) ListServiceEndpoints 取 {wsId}-collaboration-matrix_client 的 INTERNET 地址作为 homeserver
 *      （新老 workspace 域名格式不同：老 ws-{id}.agentcore…，新 ws-{id}-{region}.agentcore…，
 *       不能靠拼接猜域名；端点查询失败时回落两种格式探测）
 *   1) GET {HS}/_matrix/client/v3/login            → 发现 SSO IdP（flows[].identity_providers[0].id）
 *   2) GET {HS}/.../login/sso/redirect/{idp}       → 302 取 authorize_url
 *   3) GET authorize_url                           → 302 login_page_url → path 首段 userPoolId + query callback
 *   4) POST {signin}/v1/api/password/login         → success:true 即密码正确
 */

const TIMEOUT_MS = 15000;
const CALLBACK_URL = 'http://localhost:19999/__sso_callback__';
const REDIRECT = new Set([301, 302, 303, 307, 308]);

function wsIdOf(workspaceId: string): string {
  // OpenAPI 返回的 workspaceId 已带 ws- 前缀（如 ws-3e5fcc…），直接作为主机名；
  // 兼容未带前缀的输入，避免拼成 ws-ws-… 导致域名无法解析。
  return /^ws-/i.test(workspaceId) ? workspaceId : 'ws-' + workspaceId;
}

/** 浏览器和服务端只接受云端下发的 HTTPS 登录源，不拼接用户提供的跳转地址。 */
export function matrixOrigin(raw: string): string {
  if (!/^https:\/\/[a-z0-9.-]+\.agentcore\.aliyuncs\.com\/?$/i.test(raw)) {
    throw new AdapterError('Matrix 登录需要有效的 AgentCore HTTPS 服务端点');
  }
  return new URL(raw).origin;
}

/** 权威解析：ListServiceEndpoints 里 {wsId}-collaboration-matrix_client 端点的 INTERNET 地址。
 *  查询失败 / 无凭证 / 无该端点时返回 undefined，交由域名格式探测兜底。
 *  REQ-2026-1743：可选 timeoutMs 透传 acsGet（缺省 undefined → acsGet 缺省 10s，既有调用逐字不变），
 *  供冷解析总预算分级约束端点查询段。 */
async function endpointHomeserverBase(
  region: string, workspaceId: string, ak?: string, sk?: string, securityToken?: string,
  timeoutMs?: number,
): Promise<{ internet?: string; privateOnly?: string }> {
  if (!ak || !sk) return {};
  let eps;
  try {
    eps = await listServiceEndpoints(region, workspaceId, ak, sk, securityToken, timeoutMs);
  } catch {
    return {};
  }
  const ep = eps.find(e => e.name.endsWith('-collaboration-matrix_client'));
  if (!ep?.internetUrl && ep?.vpcUrl && !process.env.HD_AC_NETWORK) {
    return { privateOnly: matrixOrigin(ep.vpcUrl) };
  }
  return { internet: ep?.internetUrl?.replace(/\/+$/, '') || undefined };
}

/* ==================== REQ-2026-1723 阶段二：homeserver/endpoint 不变量缓存 ====================
 * 背景（round2 03 根因 R1/R2）：team-task 每请求都重跑 ListServiceEndpoints + 多候选域名探测，
 * 低频配置被高频轮询放大。本缓存层只缓存「解析结果」（workspace+region+凭证身份 → homeserver 基址），
 * 绝不缓存任务状态/结果类实时数据，也不缓存任何授权判定（requireProjectRole 门禁每请求照常执行）。
 *
 * 口径（06 路线图阶段二 + round3 00-precheck §4/§6）：
 * - key 含身份维度：wsId + region + 凭证指纹（AK/SK 的 SHA-256 前 16 位；securityToken 为瞬态 STS
 *   分量不入指纹——同账号换临时 token 不改变解析结果）。不同凭证 → 不同 key → 不串数据；
 *   指纹为单向哈希，key 与统计不含任何凭证明文，绝不日志。
 * - 按配置隔离 + 变更失效：凭证变更自然换 key；集成保存/连接/移除与团队导入/移除另挂显式
 *   invalidateHomeserverCache 钩子（integration-service / agent-team-service）。
 * - single-flight：同 key 在途并发共享同一 Promise（同参并发只发一次实际解析）；失败不缓存、
 *   在途项 finally 必清理（异常不锁死）。
 * - TTL 可配置（HD_HS_CACHE_TTL_MS，默认 60s 保守值）；TTL=0 → 完全回退无缓存行为
 *   （不缓存也不合并，逐字回到改造前的每请求解析）。
 * - 统计计数器（resolutions=实际解析次数）供隔离测试断言「缓存命中期外呼≤1」。 */

const HS_CACHE_DEFAULT_TTL_MS = 60_000;

function hsCacheTtlMs(): number {
  const v = Number(process.env.HD_HS_CACHE_TTL_MS);
  return Number.isFinite(v) && v >= 0 ? Math.floor(v) : HS_CACHE_DEFAULT_TTL_MS;
}

/** 凭证身份指纹（单向哈希前 16 位；无凭证 → 'nocred'）。绝不反向推导/日志明文。 */
function credFingerprint(ak?: string, sk?: string): string {
  if (!ak || !sk) return 'nocred';
  return createHash('sha256').update(ak + '\u0000' + sk, 'utf8').digest('hex').slice(0, 16);
}

interface HsCacheEntry { base: string; expiresAt: number }
const hsCache = new Map<string, HsCacheEntry>();
const hsInflight = new Map<string, Promise<string>>();
const hsStats = { hits: 0, misses: 0, resolutions: 0, coalesced: 0 };

/** 变更失效钩子：缺省全清；传 workspaceId（可加 region）精确失效。集成凭证/团队绑定变更点调用。 */
export function invalidateHomeserverCache(opts?: { workspaceId?: string; region?: string }): void {
  if (!opts?.workspaceId) { hsCache.clear(); return; }
  const prefix = wsIdOf(opts.workspaceId) + '|' + (opts.region ?? '');
  for (const k of [...hsCache.keys()]) {
    if (opts.region ? k.startsWith(prefix + '|') : k.startsWith(prefix)) hsCache.delete(k);
  }
}

/** 只读统计（隔离测试与诊断用；不含任何凭证/地址明文） */
export function getHomeserverCacheStats(): { size: number; inflight: number; hits: number; misses: number; resolutions: number; coalesced: number } {
  return { size: hsCache.size, inflight: hsInflight.size, ...hsStats };
}

/**
 * 解析 Matrix homeserver 可达地址（缓存 + single-flight 包装；候选顺序与探测语义见 uncached 版）：
 *   1) 服务端点下发的真实 INTERNET 地址（权威，新老域名格式均覆盖）；
 *   2) 新格式 ws-{id}-{region}.agentcore.aliyuncs.com（2026-11 起创建的 workspace）；
 *   3) 老格式 ws-{id}.agentcore.aliyuncs.com（早期 workspace）。
 * TTL=0 时逐字回退无缓存行为；失败不缓存，异常经 single-flight 传播给全部并发等待者。
 */
export async function resolveHomeserverBase(
  workspaceId: string, region: string, ak?: string, sk?: string, securityToken?: string,
): Promise<string> {
  const ttl = hsCacheTtlMs();
  if (ttl <= 0) return resolveHomeserverBaseUncached(workspaceId, region, ak, sk, securityToken);
  const key = wsIdOf(workspaceId) + '|' + region + '|' + credFingerprint(ak, sk) + '|' + (process.env.HD_AC_NETWORK || 'auto');
  const now = Date.now();
  const hit = hsCache.get(key);
  if (hit && hit.expiresAt > now) { hsStats.hits++; return hit.base; }
  if (hit) hsCache.delete(key); // 过期即删（保守 TTL + 失效钩子双保险）
  const inflight = hsInflight.get(key);
  if (inflight) { hsStats.coalesced++; return inflight; } // 同参并发合并：共享在途 Promise
  hsStats.misses++;
  const p = (async () => {
    hsStats.resolutions++;
    const base = await resolveHomeserverBaseUncached(workspaceId, region, ak, sk, securityToken);
    hsCache.set(key, { base, expiresAt: Date.now() + ttl });
    return base;
  })().finally(() => { hsInflight.delete(key); }); // 异常必清理在途项（不锁死后续重试）
  hsInflight.set(key, p);
  return p;
}

/* ==================== REQ-2026-1743：冷解析长尾收敛（预算分级 + 并发探测） ====================
 * 背景（1743 00-precheck §1.6）：round3 缓存治理热路径，但 TTL 过期/失效/失败后的冷解析仍为
 * 端点查询（缺省 10s）+ 至多 5 候选串行探测（每候选 15s）→ 最坏 ≈85s 穿透到请求时延。
 * 收敛口径（precheck p0-be-impl 契约，组合实施）：
 * - 解析总预算分级：HD_HS_RESOLVE_BUDGET_MS（缺省 8000ms，读时取值）；端点查询段透传剩余预算
 *   （不超过 acsGet 缺省 10s 上限），探测段每候选信号 = min(15s, 剩余预算) → 冷解析总时长有界。
 * - 权威地址优先快路径：端点下发的权威地址先探（与改前串行首候选等价），命中即返回零拼接探测。
 * - 拼接候选并发探测 + 优先级仲裁：全部候选同时发射，总时长 ≈ max(单探测) 而非 sum；
 *   仲裁保留改前偏好序（https 先于 http、新格式先于老格式）——序号小的候选被接受时，
 *   须其全部前序候选已定局（拒绝）才生效；与串行首接受结果逐字等价。
 * - 语义保全：身份隔离 key / single-flight / 失败不缓存 / 变更失效均在缓存包装层，零改动；
 *   探测接受判据逐字保留（权威地址非 404 即接受；拼接候选须 2xx）。
 * - 回退档位：HD_HS_RESOLVE_BUDGET_MS=0 → 逐字回退改前串行行为（legacy 原体保留）。
 *   超预算快速失败（不引入负缓存/旧值续用，失败不缓存语义不变）。 */

const HS_RESOLVE_BUDGET_DEFAULT_MS = 8000;

/** 冷解析总预算（读时取值；=0 → legacy 串行回退；非法/缺省 → 8s） */
function hsResolveBudgetMs(): number {
  const v = Number(process.env.HD_HS_RESOLVE_BUDGET_MS);
  return Number.isFinite(v) && v >= 0 ? Math.floor(v) : HS_RESOLVE_BUDGET_DEFAULT_MS;
}

/** 单候选探测（接受判据与改前逐字一致）：权威地址非 404 即接受；拼接候选须 2xx。
 *  超时/网络错误 → 拒绝并记录 sawTimeout（供最终错误分类），绝不抛出。 */
async function probeCandidateOnce(
  base: string, endpointBase: string | undefined, timeoutMs: number, state: { sawTimeout: boolean },
): Promise<boolean> {
  try {
    const res = await fetch(base + '/_matrix/client/v3/login', {
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 404) return false; // 泛解析网关：域名存在但不路由该 workspace
    if (!res.ok && base !== endpointBase) return false; // 拼接候选须 2xx（错配域名 http 会 301）
    return true;
  } catch (e) {
    if ((e as Error).name === 'TimeoutError') state.sawTimeout = true;
    // 连接重置 / 拒绝 / DNS 解析失败 / 超时 → 该候选拒绝
    return false;
  }
}

/** 拼接候选并发探测 + 优先级仲裁：返回首个「前序全部定局」的接受候选（与串行首接受等价），
 *  全部拒绝 → null。早返回后其余在途探测由其自身信号 bounded 收尾（只读 GET，无副作用）。 */
async function probeCandidatesConcurrent(
  candidates: string[], endpointBase: string | undefined, deadline: number, state: { sawTimeout: boolean },
): Promise<string | null> {
  const n = candidates.length;
  if (n === 0) return null;
  const settled = new Array<boolean>(n).fill(false);
  const accepted = new Array<boolean>(n).fill(false);
  return new Promise<string | null>(resolve => {
    let pending = n;
    const finish = () => {
      for (let i = 0; i < n; i++) {
        if (!accepted[i]) continue;
        let blocked = false;
        for (let j = 0; j < i; j++) if (!settled[j]) { blocked = true; break; }
        if (!blocked) { resolve(candidates[i]); return; }
      }
      if (pending === 0) resolve(null);
    };
    candidates.forEach((base, i) => {
      const perProbe = Math.min(TIMEOUT_MS, Math.max(1, deadline - Date.now()));
      void probeCandidateOnce(base, endpointBase, perProbe, state).then(ok => {
        settled[i] = true; accepted[i] = ok; pending--; finish();
      });
    });
  });
}

/** 无缓存权威解析（REQ-2026-1743 收敛版）：预算分级 + 权威快路径 + 拼接候选并发。
 *  HD_HS_RESOLVE_BUDGET_MS=0 → legacy 串行原体逐字回退。 */
async function resolveHomeserverBaseUncached(
  workspaceId: string, region: string, ak?: string, sk?: string, securityToken?: string,
): Promise<string> {
  const budget = hsResolveBudgetMs();
  // 私网模式在并行探测及旧版回退路径之前处理，绝不向公网试探。
  if (process.env.HD_AC_NETWORK === 'vpc') {
    if (!ak || !sk) throw new AdapterError('私网登录需要 AgentCore 端点查询凭证');
    const endpoints = await listServiceEndpoints(region, wsIdOf(workspaceId), ak, sk, securityToken, budget || undefined);
    const ep = endpoints.find(e => e.name.endsWith('-collaboration-matrix_client') && e.vpcUrl);
    if (!ep) throw new AdapterError('Team 协作的 VPC 入口未就绪，请检查私网访问配置');
    return matrixOrigin(ep.vpcUrl);
  }
  if (budget <= 0) return resolveHomeserverBaseUncachedLegacy(workspaceId, region, ak, sk, securityToken);
  const deadline = Date.now() + budget;
  const id = wsIdOf(workspaceId);
  // 端点查询段受剩余预算约束（透传 acsGet timeoutMs；不超过其缺省 10s 上限）
  const { internet: endpointBase, privateOnly } = await endpointHomeserverBase(region, id, ak, sk, securityToken,
    Math.max(1, Math.min(10_000, deadline - Date.now())));
  if (privateOnly) return privateOnly;
  const hosts = [id + '-' + region + '.agentcore.aliyuncs.com', id + '.agentcore.aliyuncs.com'];
  const constructed = hosts.flatMap(h => ['https://' + h, 'http://' + h])
    .filter((v, i, a) => a.indexOf(v) === i && v !== endpointBase);
  const candidates = endpointBase ? [endpointBase, ...constructed] : constructed;
  const state = { sawTimeout: false };
  // 权威快路径：先探权威地址（改前串行首候选等价），接受即返回（零拼接探测）
  if (endpointBase) {
    const ok = await probeCandidateOnce(endpointBase, endpointBase,
      Math.min(TIMEOUT_MS, Math.max(1, deadline - Date.now())), state);
    if (ok) return endpointBase;
  }
  // 权威缺失/404/失败 → 拼接候选并发探测（优先级仲裁保留改前偏好序）
  const hit = await probeCandidatesConcurrent(constructed, endpointBase, deadline, state);
  if (hit) return hit;
  if (state.sawTimeout) throw new AdapterError('Matrix homeserver 连接超时（解析预算 ' + budget + 'ms）');
  throw new AdapterError(
    '无法连接 Matrix homeserver（已尝试：' + candidates.join('、') + '）：请确认该 workspace 已开放公网访问（publicIngressEnabled）后重试');
}

/** 改前串行原体（逐字保留，REQ-2026-1743 回退档位 HD_HS_RESOLVE_BUDGET_MS=0 专用）：
 * 每种域名按 https → http 探测（部分 workspace 如华东1 cadt-admin-devops 仅 HTTP 可用）。
 * 注意：网关域名存在泛解析，错配域名也能拿到 HTTP 响应（https 404 / http 301），
 * 因此拼接候选必须拿到 2xx 才算可达；端点下发的权威地址除外（404 才跳过，
 * 其余状态如实保留，让后续步骤报出精确错误）。 */
async function resolveHomeserverBaseUncachedLegacy(
  workspaceId: string, region: string, ak?: string, sk?: string, securityToken?: string,
): Promise<string> {
  const id = wsIdOf(workspaceId);
  const { internet: endpointBase, privateOnly } = await endpointHomeserverBase(region, id, ak, sk, securityToken);
  if (privateOnly) return privateOnly;
  const hosts = [id + '-' + region + '.agentcore.aliyuncs.com', id + '.agentcore.aliyuncs.com'];
  const candidates = [endpointBase, ...hosts.flatMap(h => ['https://' + h, 'http://' + h])]
    .filter((v, i, a): v is string => !!v && a.indexOf(v) === i);

  let sawTimeout = false;
  for (const base of candidates) {
    try {
      const res = await fetch(base + '/_matrix/client/v3/login', {
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (res.status === 404) continue; // 泛解析网关：域名存在但不路由该 workspace
      if (!res.ok && base !== endpointBase) continue; // 拼接候选须 2xx（错配域名 http 会 301）
      return base;
    } catch (e) {
      if ((e as Error).name === 'TimeoutError') sawTimeout = true;
      // 连接重置 / 拒绝 / DNS 解析失败 / 超时 → 尝试下一个候选地址
    }
  }
  if (sawTimeout) throw new AdapterError('Matrix homeserver 连接超时（' + TIMEOUT_MS + 'ms）');
  throw new AdapterError(
    '无法连接 Matrix homeserver（已尝试：' + candidates.join('、') + '）：请确认该 workspace 已开放公网访问（publicIngressEnabled）后重试');
}

function signinBase(region: string): string {
  return 'https://signin-' + region + '.aliyunagentid.com';
}

async function fetchRaw(url: string, init: RequestInit = {}): Promise<Response> {
  try {
    return await fetch(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (e) {
    const reason = (e as Error).name === 'TimeoutError'
      ? 'AgentIdentity 登录服务连接超时（' + TIMEOUT_MS + 'ms）'
      : '无法连接 AgentIdentity 登录服务：' + (e as Error).message;
    throw new AdapterError(reason);
  }
}

function locationOf(res: Response, reqUrl: string): string {
  const loc = res.headers.get('location');
  if (!loc) throw new AdapterError('AgentIdentity SSO 重定向缺少 Location 头');
  return new URL(loc, reqUrl).toString();
}

async function requireRedirect(res: Response, reqUrl: string, step: string): Promise<string> {
  if (!REDIRECT.has(res.status)) {
    throw new AdapterError(step + ' 期望重定向，实际返回 HTTP ' + res.status + '（请核对 region 与 workspace 是否一致）');
  }
  return locationOf(res, reqUrl);
}

/** 递归查找响应里是否存在 redirectUrl 字符串（部分版本把 success 省去、只给 data.redirectUrl） */
function findRedirectUrl(v: unknown): string | undefined {
  if (typeof v === 'string') return undefined;
  if (Array.isArray(v)) { for (const x of v) { const r = findRedirectUrl(x); if (r) return r; } return undefined; }
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    if (typeof o.redirectUrl === 'string' && o.redirectUrl) return o.redirectUrl;
    for (const k of Object.keys(o)) { const r = findRedirectUrl(o[k]); if (r) return r; }
  }
  return undefined;
}

export interface VerifyPasswordResult { ok: boolean; detail: string; }

export async function verifyWorkspaceUserPassword(opts: {
  region: string;
  workspaceId: string;
  userName: string;
  password: string;
  /** 阿里云 AK/SK（可选）：用于 ListServiceEndpoints 权威解析 Matrix 网关地址 */
  accessKeyId?: string;
  accessKeySecret?: string;
  securityToken?: string;
}): Promise<VerifyPasswordResult> {
  const hs = await resolveHomeserverBase(opts.workspaceId, opts.region, opts.accessKeyId, opts.accessKeySecret, opts.securityToken);
  const signin = signinBase(opts.region);

  // Step 1: 发现 SSO IdP
  const r1 = await fetchRaw(hs + '/_matrix/client/v3/login');
  if (!r1.ok) throw new AdapterError('Matrix homeserver 登录发现失败：HTTP ' + r1.status);
  const flows = (await r1.json().catch(() => ({}))) as {
    flows?: Array<{ type?: string; identity_providers?: Array<{ id?: string }> }>;
  };
  let idpId = '';
  for (const flow of (flows.flows || [])) {
    if (flow.type === 'm.login.sso' && flow.identity_providers && flow.identity_providers[0]?.id) {
      idpId = flow.identity_providers[0].id; break;
    }
  }
  if (!idpId) throw new AdapterError('Matrix homeserver 未下发 SSO 身份提供方');

  // Step 2: SSO redirect → authorize_url
  const ssoUrl = hs + '/_matrix/client/v3/login/sso/redirect/' + encodeURIComponent(idpId)
    + '?redirectUrl=' + encodeURIComponent(CALLBACK_URL);
  const r2 = await fetchRaw(ssoUrl);
  const authorizeUrl = await requireRedirect(r2, ssoUrl, 'Matrix SSO redirect');

  // Step 3: authorize → login page → 提取 userPoolId + callback
  const r3 = await fetchRaw(authorizeUrl);
  const loginPageUrl = await requireRedirect(r3, authorizeUrl, 'OIDC authorize');
  const parsed = new URL(loginPageUrl);
  const userPoolId = (parsed.pathname.split('/').filter(Boolean)[0]) || '';
  const callback = parsed.searchParams.get('callback') || '';
  if (!userPoolId) throw new AdapterError('AgentIdentity 登录页缺少 userPoolId（region 可能不支持 SSO 登录）');
  if (!callback) throw new AdapterError('AgentIdentity 登录页缺少 callback 参数');

  // Step 4: 密码登录验证
  const r4 = await fetchRaw(signin + '/v1/api/password/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userPoolId, userName: opts.userName, password: opts.password, callback }),
  });
  const body = (await r4.json().catch(() => ({}))) as Record<string, unknown>;

  if (r4.ok && (body.success === true || findRedirectUrl(body))) {
    return { ok: true, detail: '密码验证通过' };
  }
  const msg = String(body.message ?? body.errorMessage ?? body.error ?? '');
  if (/password|密码|credential/i.test(msg)) return { ok: false, detail: '密码错误，请重试' };
  if (/user|not found|no such|not exist|用户/i.test(msg)) return { ok: false, detail: '用户不存在：' + opts.userName };
  if (!r4.ok) return { ok: false, detail: '验证失败（HTTP ' + r4.status + '）' + (msg ? '：' + msg : '') };
  return { ok: false, detail: '验证失败：' + (msg || '未知原因') };
}

/* ==================== 完整 SSO 登录（Task API 调用凭证） ==================== */

interface SsoCookie { name: string; value: string; domain: string; secure: boolean; }

/** 记录 Set-Cookie（跨 Matrix / AgentIdentity 两个域）：用于完成 OAuth 授权链 */
function readSsoCookies(res: Response, reqUrl: string, jar: SsoCookie[]): void {
  const raw = (res.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie?.() ?? [];
  const host = new URL(reqUrl).hostname;
  for (const line of raw) {
    const parts = line.split(';').map(s => s.trim());
    const pair = parts.shift() || '';
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const name = pair.slice(0, eq);
    const value = pair.slice(eq + 1);
    let domain = host;
    let secure = false;
    let expired = false;
    for (const attr of parts) {
      const ai = attr.indexOf('=');
      const k = (ai >= 0 ? attr.slice(0, ai) : attr).toLowerCase();
      const v = ai >= 0 ? attr.slice(ai + 1) : '';
      if (k === 'domain' && v) domain = v.replace(/^\./, '');
      else if (k === 'secure') secure = true;
      else if (k === 'max-age' && Number(v) <= 0) expired = true;
      else if (k === 'expires' && /1970/i.test(v)) expired = true;
    }
    const idx = jar.findIndex(c => c.name === name && c.domain === domain);
    if (expired) { if (idx >= 0) jar.splice(idx, 1); continue; }
    if (idx >= 0) jar[idx] = { name, value, domain, secure };
    else jar.push({ name, value, domain, secure });
  }
}

function ssoCookieHeader(jar: SsoCookie[], url: string): string {
  const parsed = new URL(url);
  return jar
    .filter(c => (parsed.hostname === c.domain || parsed.hostname.endsWith('.' + c.domain))
      && (!c.secure || parsed.protocol === 'https:'))
    .map(c => c.name + '=' + c.value)
    .join('; ');
}

/** 递归查找指定字符串字段（SSO 各步响应嵌套层级不固定） */
function findStringField(v: unknown, keys: string[]): string | undefined {
  if (typeof v === 'string') return undefined;
  if (Array.isArray(v)) {
    for (const x of v) { const r = findStringField(x, keys); if (r) return r; }
    return undefined;
  }
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    for (const k of keys) if (typeof o[k] === 'string' && o[k]) return o[k] as string;
    for (const k of Object.keys(o)) { const r = findStringField(o[k], keys); if (r) return r; }
  }
  return undefined;
}

function extractConsentToken(html: string): string {
  const patterns = [
    /"consentToken"\s*:\s*"([^"\\]+)"/,
    /'consentToken'\s*:\s*'([^']+)'/,
    /consentToken[\\]*"[:\\s]*[\\]*"([^"\\]+)"/,
    // 页面把 consentToken 作为转义 JSON 内嵌在 HTML 时（如 \"consentToken\":\"eyJ...\"）
    /consentToken[\\]{0,2}["']+\s*[:=]\s*[\\]{0,2}["']+([A-Za-z0-9_\-.+\/=]+)/,
  ];
  for (const re of patterns) {
    const m = re.exec(html);
    if (m?.[1]) return m[1];
  }
  throw new AdapterError('无法从 SSO 授权页提取 consentToken');
}

export interface WorkspaceUserLogin {
  homeserver: string;
  accessToken: string;
  userId: string;
  deviceId: string;
}

/**
 * 完成 Matrix + AgentIdentity SSO 登录，返回 Matrix access_token。
 * 密码仅在内存中使用；用于导入团队时换取后续调用 AgentTeams Task API 的凭证。
 */
export async function loginWorkspaceUser(opts: {
  region: string;
  workspaceId: string;
  userName: string;
  password: string;
  accessKeyId?: string;
  accessKeySecret?: string;
  securityToken?: string;
}): Promise<WorkspaceUserLogin> {
  const hs = await resolveHomeserverBase(opts.workspaceId, opts.region, opts.accessKeyId, opts.accessKeySecret, opts.securityToken);
  const signin = signinBase(opts.region);
  const jar: SsoCookie[] = [];

  const request = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const headers = new Headers(init.headers);
    const cookie = ssoCookieHeader(jar, url);
    if (cookie) headers.set('Cookie', cookie);
    const res = await fetchRaw(url, { ...init, headers, redirect: 'manual' });
    readSsoCookies(res, url, jar);
    return res;
  };

  // Step 1: 发现 SSO IdP
  const r1 = await request(hs + '/_matrix/client/v3/login');
  if (!r1.ok) throw new AdapterError('Matrix homeserver 登录发现失败：HTTP ' + r1.status);
  const flows = (await r1.json().catch(() => ({}))) as {
    flows?: Array<{ type?: string; identity_providers?: Array<{ id?: string }> }>;
  };
  let idpId = '';
  for (const flow of (flows.flows || [])) {
    if (flow.type === 'm.login.sso' && flow.identity_providers?.[0]?.id) {
      idpId = flow.identity_providers[0].id; break;
    }
  }
  if (!idpId) throw new AdapterError('Matrix homeserver 未下发 SSO 身份提供方');

  // Step 2: SSO redirect → authorize_url
  const ssoUrl = hs + '/_matrix/client/v3/login/sso/redirect/' + encodeURIComponent(idpId)
    + '?redirectUrl=' + encodeURIComponent(CALLBACK_URL);
  const r2 = await request(ssoUrl);
  const authorizeUrl = await requireRedirect(r2, ssoUrl, 'Matrix SSO redirect');

  // Step 3: authorize → login page → 提取 userPoolId + callback
  const r3 = await request(authorizeUrl);
  const loginPageUrl = await requireRedirect(r3, authorizeUrl, 'OIDC authorize');
  const parsed = new URL(loginPageUrl);
  const userPoolId = (parsed.pathname.split('/').filter(Boolean)[0]) || '';
  const callback = parsed.searchParams.get('callback') || '';
  if (!userPoolId) throw new AdapterError('AgentIdentity 登录页缺少 userPoolId（region 可能不支持 SSO 登录）');
  if (!callback) throw new AdapterError('AgentIdentity 登录页缺少 callback 参数');

  // Step 4: 密码登录（成功仅代表凭证正确，继续完成授权链换取 Matrix token）
  const r4 = await request(signin + '/v1/api/password/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userPoolId, userName: opts.userName, password: opts.password, callback }),
  });
  const passwordBody = (await r4.json().catch(() => ({}))) as Record<string, unknown>;
  if (!r4.ok || passwordBody.success !== true) {
    const msg = String(passwordBody.message ?? passwordBody.errorMessage ?? passwordBody.error ?? '');
    if (/password|密码|credential/i.test(msg)) throw new AdapterError('密码错误，请重试');
    if (/user|not found|no such|not exist|用户/i.test(msg)) throw new AdapterError('用户不存在：' + opts.userName);
    throw new AdapterError('SSO 密码登录失败（HTTP ' + r4.status + '）' + (msg ? '：' + msg : ''));
  }
  const sessionRedirect = findRedirectUrl(passwordBody) || findStringField(passwordBody, ['redirectUrl']);
  if (!sessionRedirect) throw new AdapterError('SSO 密码登录未返回跳转地址');

  // Step 5: 会话重定向 → 授权地址
  const r5 = await request(sessionRedirect);
  const authorizeUrl2 = await requireRedirect(r5, sessionRedirect, 'SSO session redirect');

  // Step 6: 授权页（可能直接回调，也可能需要提交 consent）
  const r6 = await request(authorizeUrl2);
  let matrixCallbackUrl = '';
  if (REDIRECT.has(r6.status)) {
    matrixCallbackUrl = locationOf(r6, authorizeUrl2);
  } else {
    if (!r6.ok) throw new AdapterError('SSO 授权页返回 HTTP ' + r6.status);
    const consentToken = extractConsentToken(await r6.text());
    const r7 = await request(signin + '/v1/api/oauth/submit-consent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ consentToken, consent: 'allowed' }),
    });
    const consent = (await r7.json().catch(() => ({}))) as Record<string, unknown>;
    if (!r7.ok || consent.success !== true) throw new AdapterError('SSO 授权确认失败（HTTP ' + r7.status + '）');
    matrixCallbackUrl = findStringField(consent, ['redirectUri']) || '';
    if (!matrixCallbackUrl) throw new AdapterError('SSO 授权确认未返回回调地址');
  }

  // Step 7: Matrix SSO 回调 → 跟随重定向链换取 loginToken
  // 新版 workspace 回调先是 http→https 的 301，再带上 OIDC 的 code/state，后续跳转才会换成 loginToken；
  // 故沿重定向链逐跳跟随（cookie 由 request 维护），直到出现 loginToken 或超限。
  let cbUrl = matrixCallbackUrl;
  let loginToken = '';
  for (let hop = 0; hop < 8 && !loginToken; hop++) {
    const rr = await request(cbUrl);
    cbUrl = await requireRedirect(rr, cbUrl, 'Matrix SSO callback');
    loginToken = new URL(cbUrl).searchParams.get('loginToken') || '';
  }
  if (!loginToken) {
    // 诊断（脱敏：不打印任何 token 值）
    const fr = new URL(cbUrl);
    console.error('[agentcore-sso] 重定向链未出现 loginToken, 最终=%s%s queryKeys=%s',
      fr.origin, fr.pathname, [...fr.searchParams.keys()].join(','));
    throw new AdapterError('Matrix SSO 回调缺少 loginToken');
  }

  const r9 = await request(hs + '/_matrix/client/v3/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'm.login.token', token: loginToken, initial_device_display_name: 'lightout-dashboard' }),
  });
  const login = (await r9.json().catch(() => ({}))) as Record<string, unknown>;
  const accessToken = String(login.access_token ?? '');
  const userId = String(login.user_id ?? '');
  const deviceId = String(login.device_id ?? '');
  if (!r9.ok || !accessToken || !userId) {
    throw new AdapterError('Matrix token 登录失败（HTTP ' + r9.status + '）');
  }
  return { homeserver: hs, accessToken, userId, deviceId };
}
