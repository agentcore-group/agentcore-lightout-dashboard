import { createHash, createHmac } from 'node:crypto';
import { AdapterError } from '../domain/ports';
import { config } from '../config';

/**
 * SLS（日志服务）只读 adapter —— REQ-2026-1546（设计 docs/design/2026-12-16-req-2026-1546-team-usage-sls.md §2.1）。
 * 数据源实测定案：xtrace proj-xtrace-* / logstore-tracing 的 chat span（sls-probe 证据；agentloop-* 缺失）。
 * 签名：SLS 自有 V1（LOG hmac-sha1）——SLS 不支持 ACS3，故不复用 acs-signature.ts（设计 §2.1.2 论证）；
 * 与已实测通道 agent-review-mcp 的 Python LogClient 缺省签名一致。STS 临时凭证经 x-acs-security-token 头参与签名。
 * 凭证纪律：ak/sk/token 仅内存流转，绝不日志、绝不进错误消息/DTO。
 * 内部只读 adapter（先例 acs-signature.ts / aliyun-sts.ts），不进 adapters/index.ts testers 注册表（SLS 非 integration 实例）。
 */

const TIMEOUT_MS = 15_000;

/** REQ-2026-1739：SLS 响应体字节上限（16MiB）——唯一定义，单测经 export 引用
 *  （设计 docs/design/2026-12-25-sls-response-body-limit.md §3.1；调整上限只改这一处）。 */
export const SLS_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

/** SLS 凭证三元组（与 AliyunCredContext 同形；securityToken 缺省 = 长期 AK/SK） */
export interface SlsCreds { ak: string; sk: string; securityToken?: string }

/** endpoint：缺省集群内内网（TL 定夺）；本地开发经 SLS_NETWORK=public 覆盖公网（设计 §2.1.5）。
 *  network 显式覆盖用于权限体检（安装授权）等需要隔离网络拓扑、只测权限的场景（缺省 = config.slsNetwork，行为不变） */
function slsEndpoint(region: string, network?: 'public' | 'intranet'): string {
  const n = network ?? config.slsNetwork;
  return `${region}${n === 'intranet' ? '-intranet' : ''}.log.aliyuncs.com`;
}

function md5UpperHex(body: string): string {
  return createHash('md5').update(body).digest('hex').toUpperCase();
}

/** REQ-2026-1739：带上限读取响应体（设计 docs/design/2026-12-25-sls-response-body-limit.md §3.2 逐字）——
 *  Content-Length 预检 + 流式累计，超限立即 cancel 并抛 AdapterError，不把超限响应整包入堆；
 *  上限内字节级拼接后一次 UTF-8 解码（与 res.text() 等价，多字节字符不切断）。消息不含任何凭证。 */
async function readBodyWithLimit(res: Response, host: string, timeoutMs: number): Promise<string> {
  // ① Content-Length 预检：存在且为有限数值且 > 上限 → 不读 body，释放连接后直接抛（=上限放行；缺失/非法落流式）
  const clHeader = res.headers.get('content-length');
  const cl = clHeader === null ? NaN : Number(clHeader);
  if (Number.isFinite(cl) && cl > SLS_MAX_RESPONSE_BYTES) {
    await res.body?.cancel().catch(() => { /* 释放连接尽力而为 */ });
    throw new AdapterError(`SLS 响应体超过上限：Content-Length ${cl} 字节 > 上限 ${SLS_MAX_RESPONSE_BYTES} 字节，已中止且未读取响应体`);
  }
  // ② body 缺失（204/304 等）→ 空文本，与 res.text() 一致
  if (res.body === null) return '';
  // ③ 流式累计：先判超限再入堆（常驻 ≤ 上限）；超限立即 cancel（undici 随之销毁连接，等效 abort）
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > SLS_MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => { /* 尽力而为 */ });
        throw new AdapterError(`SLS 响应体超过上限：已读 ${total} 字节 > 上限 ${SLS_MAX_RESPONSE_BYTES} 字节，已中止读取`);
      }
      chunks.push(value);
    }
  } catch (e) {
    if (e instanceof AdapterError) throw e;   // 超限错误原样上抛
    // 读 body 阶段超时/网络异常：与 fetch 阶段同一文案约定（设计 §3.5 规范化裁决，五状态/凭证切换行为不变）
    const reason = (e as Error).name === 'TimeoutError'
      ? `SLS 接入点 ${host} 连接超时（${timeoutMs}ms）——请检查网络可达性（缺省内网 endpoint 需集群内访问）`
      : `无法连接 SLS 接入点 ${host}：${(e as Error).message}`;
    throw new AdapterError(reason);
  } finally {
    reader.releaseLock();
  }
  // ④ 字节级拼接后一次解码：TextDecoder 缺省剥 BOM、非法序列→U+FFFD，与 res.text() 等价（多字节码点跨 chunk 不切断）
  return new TextDecoder('utf-8').decode(Buffer.concat(chunks));
}

/** SLS V1 签名请求（设计 §2.1.2 契约逐字）：
 *  StringToSign = VERB\nContent-MD5\nContent-Type\nDate\nCanonicalizedLOGHeaders + CanonicalizedResource；
 *  CanonicalizedLOGHeaders = 全部 x-log-/x-acs- 头按 key 升序逐条 'key:value\n'；
 *  CanonicalizedResource = path + query 按 key 升序 'key=value' 以 & 连接（签名用原始值，不做 URL 编码）；
 *  实际发送 URL 的 query 值百分号编码（与签名串分离）。非 2xx/超时抛 AdapterError（消息不含凭证）。 */
async function slsRequest<T>(opts: {
  host: string; method: 'GET' | 'POST'; path: string;
  query?: Record<string, string>; body?: unknown; timeoutMs?: number;
}, creds: SlsCreds): Promise<T> {
  const bodyText = opts.body !== undefined ? JSON.stringify(opts.body) : '';
  const date = new Date().toUTCString();   // RFC1123 GMT
  const headers: Record<string, string> = {
    host: opts.host,
    date,
    'x-log-apiversion': '0.6.0',
    'x-log-signaturemethod': 'hmac-sha1',
    'x-log-bodyrawsize': String(Buffer.byteLength(bodyText)),
    // REQ-2026-1546 修复（release 实测根因）：显式声明 identity——Node 全局 fetch（undici）在缺省该头时
    // 自动附加 Accept-Encoding: br, gzip, deflate，SLS GetLogs 不支持 br，返回 400 InvalidAcceptEncoding
    // （两环境首采全失败实证，release 报告 §4/§5）。该头无 x-log-/x-acs- 前缀，不参与 V1 签名，签名行为不变。
    'accept-encoding': 'identity',
  };
  if (bodyText) {
    headers['content-type'] = 'application/json';
    headers['content-md5'] = md5UpperHex(bodyText);
  }
  if (creds.securityToken) headers['x-acs-security-token'] = creds.securityToken;

  const logHeaders = Object.keys(headers)
    .filter(k => k.startsWith('x-log-') || k.startsWith('x-acs-'))
    .sort()
    .map(k => `${k}:${headers[k]}\n`)
    .join('');
  const q = opts.query || {};
  const qKeys = Object.keys(q).sort();
  const canonicalResource = opts.path + (qKeys.length ? '?' + qKeys.map(k => `${k}=${q[k]}`).join('&') : '');
  const stringToSign = [opts.method, headers['content-md5'] || '', headers['content-type'] || '', date].join('\n')
    + '\n' + logHeaders + canonicalResource;
  const signature = createHmac('sha1', creds.sk).update(stringToSign).digest('base64');
  const authorization = `LOG ${creds.ak}:${signature}`;

  const url = 'https://' + opts.host + opts.path
    + (qKeys.length ? '?' + qKeys.map(k => `${encodeURIComponent(k)}=${encodeURIComponent(q[k])}`).join('&') : '');
  const timeoutMs = opts.timeoutMs ?? TIMEOUT_MS;
  let res: Response;
  try {
    res = await fetch(url, {
      method: opts.method,
      headers: { ...headers, Authorization: authorization },
      body: bodyText || undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const reason = (e as Error).name === 'TimeoutError'
      ? `SLS 接入点 ${opts.host} 连接超时（${timeoutMs}ms）——请检查网络可达性（缺省内网 endpoint 需集群内访问）`
      : `无法连接 SLS 接入点 ${opts.host}：${(e as Error).message}`;
    throw new AdapterError(reason);
  }

  // REQ-2026-1739：带上限读取（Content-Length 预检 + 流式累计，设计 §3.2），替换原 res.text() 全量缓冲；
  // 其后 JSON.parse/非 2xx 分类/返回逐字不动。
  const text = await readBodyWithLimit(res, opts.host, timeoutMs);
  let json: unknown = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON 响应 */ }
  if (!res.ok) {
    const err = (json && typeof json === 'object' ? json : {}) as Record<string, unknown>;
    const code = String(err.errorCode ?? '');
    const msg = String(err.errorMessage ?? text.slice(0, 200));
    throw new AdapterError(`SLS 查询返回 ${res.status}${code ? '（' + code + '）' : ''}：${msg}`, code || undefined);
  }
  return json as T;
}

export interface SlsLogQuery {
  project: string; region: string; logstore: string;
  /** Unix 秒，左闭右开（官方 from/to 口径；from=to 非法） */
  from: number; to: number;
  query: string; timeoutMs?: number;
  /** 以下三项 additive 可选（《mcp-host-in-dashboard》D5 agent-review TS 化）：
   *  非 SQL 原始日志查询的翻页与排序。缺省 line=0/offset=0/不带 reverse —— 既有调用方（SQL 分析）行为逐字不变。 */
  /** 单次返回行数（非 SQL 查询有效，官方上限 100） */
  line?: number;
  /** 起始行偏移（非 SQL 查询有效） */
  offset?: number;
  /** 是否按时间倒序返回 */
  reverse?: boolean;
}

/** GetLogsV2（POST /logstores/{logstore}/logs，设计 §2.1.1）：SQL 分析时 line/offset 无效置 0（官方文档核实）；
 *  meta.progress 原样透传由调用方裁决（仅 Complete 可用于落库，设计 §2.2.3）；data 值统一字符串化（SLS 聚合值以字符串返回）。 */
export async function slsGetLogsV2(
  opts: SlsLogQuery, creds: SlsCreds,
): Promise<{ progress: string; rows: Array<Record<string, string>> }> {
  const json = await slsRequest<{ meta?: { progress?: string }; data?: Array<Record<string, unknown>> }>({
    host: `${opts.project}.${slsEndpoint(opts.region)}`,
    method: 'POST',
    path: `/logstores/${encodeURIComponent(opts.logstore)}/logs`,
    body: {
      from: opts.from, to: opts.to, query: opts.query,
      line: opts.line ?? 0, offset: opts.offset ?? 0,
      ...(opts.reverse === undefined ? {} : { reverse: opts.reverse }),
    },
    timeoutMs: opts.timeoutMs,
  }, creds);
  const rows = (Array.isArray(json.data) ? json.data : []).map(r => {
    const o: Record<string, string> = {};
    for (const [k, v] of Object.entries(r)) o[k] = v == null ? '' : String(v);
    return o;
  });
  return { progress: String(json.meta?.progress ?? ''), rows };
}

/** ListProjects 原样行（GET /?offset&size，host 无 project 前缀）：返回 SLS project 对象的原始字段
 *  （projectName / description 之外还含 createTime、region 等上游字段）。供需要与上游结构逐字段对齐的调用方使用
 *  （《mcp-host-in-dashboard》D5：agent-review 的 list_agentcore_sls_projects 与 Python 版对齐）。
 *   network 显式传 'public' 可走公网接入点（权限体检用），缺省沿用 config.slsNetwork */
export async function slsListProjectsRaw(
  region: string, creds: SlsCreds, network?: 'public' | 'intranet',
): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = [];
  for (let page = 0; page < 5; page++) {
    const json = await slsRequest<{ total?: number; projects?: Array<Record<string, unknown>> }>({
      host: slsEndpoint(region, network),
      method: 'GET',
      path: '/',
      query: { offset: String(page * 100), size: '100' },
    }, creds);
    const projects = Array.isArray(json.projects) ? json.projects : [];
    out.push(...projects);
    const total = Number(json.total ?? 0);
    if (projects.length === 0 || out.length >= total) break;
  }
  return out;
}

/** ListProjects（分页至 total，上限 5 页防御，设计 §2.1.3）——只取 projectName / description 两个字段；
 *  network 显式传 'public' 可走公网接入点（权限体检用），缺省沿用 config.slsNetwork */
export async function slsListProjects(
  region: string, creds: SlsCreds, network?: 'public' | 'intranet',
): Promise<Array<{ projectName: string; description: string }>> {
  const out = await slsListProjectsRaw(region, creds, network);
  return out.map(p => ({ projectName: String(p.projectName ?? ''), description: String(p.description ?? '') }));
}

/** workspace → xtrace project 解析（复刻 MCP 先例 server.py resolve_workspace_projects 匹配规则，设计 §2.1.3）：
 *  projectName 以 proj-xtrace- 开头且（description 含 workspaceId 或 projectName === workspaceId）。
 *  内存缓存：命中 TTL 1h / null TTL 5min（防热循环）；解析不到返回 null（调用方跳过）；查询异常原样上抛（调用方裁决凭证回落）。 */
const projectCache = new Map<string, { project: string | null; at: number }>();
const PROJECT_TTL_MS = 3_600_000;
const PROJECT_NULL_TTL_MS = 300_000;

/** REQ-2026-1558（设计 §4.6）：鉴权/权限类失败判定单一来源（1546 AUTH_ERROR_CODES/isAuthError 原口径移址；
 *  仅此类切换下一凭证候选；网络/5xx/限流不切换）。用量采集与观测查询共用，判定口径逐字不变。 */
const AUTH_ERROR_CODES = new Set([
  'Unauthorized', 'PermissionDenied', 'InvalidAccessKeyId', 'SignatureNotMatch',
  'AccessDenied', 'InvalidSecurityToken', 'SecurityTokenExpired',
]);
export function isSlsAuthError(e: unknown): boolean {
  if (!(e instanceof AdapterError)) return false;
  if (e.code && AUTH_ERROR_CODES.has(e.code)) return true;
  return /返回 (401|403)/.test(e.message);
}

/** REQ-2026-1558（设计 §4.6）：GetLogStore（GET /logstores/{logstore}，project host）读 ttl（天）——
 *  观测「已过期」判定唯一依据（仅 ttl 已知且窗口整体超出保留期且零行才判 expired；失败 → 调用方按 ttl 未知处理，绝不判过期）。
 *  签名/凭证纪律复用 slsRequest（V1 LOG hmac-sha1，消息不含凭证）。 */
export async function slsGetLogStore(
  region: string, project: string, logstore: string, creds: SlsCreds,
): Promise<{ ttl: number | null }> {
  const json = await slsRequest<{ ttl?: number }>({
    host: `${project}.${slsEndpoint(region)}`,
    method: 'GET',
    path: `/logstores/${encodeURIComponent(logstore)}`,
  }, creds);
  const ttl = Number(json.ttl);
  return { ttl: Number.isFinite(ttl) && ttl > 0 ? ttl : null };
}

export async function resolveXtraceProject(workspaceId: string, region: string, creds: SlsCreds): Promise<string | null> {
  const ws = workspaceId.replace(/[^0-9A-Za-z_-]/g, '');
  if (!ws) return null;
  const key = `${region}:${ws}`;
  const hit = projectCache.get(key);
  if (hit && Date.now() - hit.at < (hit.project ? PROJECT_TTL_MS : PROJECT_NULL_TTL_MS)) return hit.project;
  const projects = await slsListProjects(region, creds);
  const match = projects.find(p => p.projectName.startsWith('proj-xtrace-')
    && (p.description.includes(ws) || p.projectName === ws));
  const project = match?.projectName ?? null;
  projectCache.set(key, { project, at: Date.now() });
  return project;
}