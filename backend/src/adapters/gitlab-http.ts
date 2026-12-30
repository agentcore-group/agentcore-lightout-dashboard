/**
 * REQ-2026-1705：GitLab 专用传输层（设计契约 docs/design/2026-12-23-req-2026-1705-gitlab-protocol-diagnostics.md）。
 * - HTTP/2 优先（undici Agent allowH2，ALPN 自动回落 HTTP/1.1）+ h2 会话错误一次性降级重试；
 * - TLS 显式 minVersion TLSv1.2 / maxVersion TLSv1.3，证书校验全程开启（rejectUnauthorized:true）；
 * - diagnostics_channel 采集实际协商 HTTP/TLS/证书（按 GitLab origin 白名单过滤，不影响其他适配器）；
 * - 错误分类 → 中文原因+可操作建议（用户可见），脱敏原始错误仅入后台日志。
 * 本模块仅供 gitlab.ts 消费；http-util.ts 与 jira/jenkins 等适配器零改动。
 */
import { Agent, fetch as undiciFetch, type RequestInit as UndiciRequestInit } from 'undici';
import { channel } from 'node:diagnostics_channel';
import type { TLSSocket } from 'node:tls';
import type { DiagnosticsChannel } from 'undici';
import { AdapterError } from '../domain/ports';

/** TLS 连接参数：1.3 优先（OpenSSL 缺省排序）、1.2 兼容、证书校验保持开启（显式写出防误改） */
const TLS_CONNECT = {
  minVersion: 'TLSv1.2',
  maxVersion: 'TLSv1.3',
  rejectUnauthorized: true,
} as const;

/** 实际协商结果（§5 采集缓存） */
export interface Negotiated {
  http: 'HTTP/2' | 'HTTP/1.1';
  tls?: string;                 // 'TLSv1.3' / 'TLSv1.2'；明文或未采集为 undefined
  certAuthorized?: boolean;
  certValidTo?: string;         // 证书有效期（展示用）
  at: number;
}

/** 请求阶段（日志用） */
export type GlPhase = 'dns' | 'connect' | 'tls' | 'request' | 'response' | 'git-clone' | 'git-fetch' | 'git-ls-remote';

/** 错误分类四元组：code 入 AdapterError.code 与日志；reason+advice 为用户可见中文；raw 仅入脱敏日志 */
export interface GlClassified {
  code: string;
  reason: string;
  advice: string;
  raw: string;
}

/* ---------- origin 白名单与协商采集（§5） ---------- */

const knownOrigins = new Set<string>();
const negotiated = new Map<string, Negotiated>();
const connectErrors = new Map<string, { message: string; at: number }>();

/** 业务 Agent 池（按 origin 缓存）；探测用临时 Agent 不入池 */
const agents = new Map<string, Agent>();
/** h2 降级标记（进程级，防抖动）：业务请求不自动恢复；测试连接探测前清除 */
const h2Disabled = new Set<string>();

function originOfUrl(url: string): string {
  return new URL(url).origin;
}

// 订阅一次（进程级）；只记录 gitlab-http 注册过的 origin，过滤其他 undici 流量（内置 fetch 共用同名 channel）
channel('undici:client:connected').subscribe(msg => {
  const { socket, connectParams } = msg as DiagnosticsChannel.ClientConnectedMessage;
  const origin = `${connectParams.protocol}//${connectParams.host}`;
  if (!knownOrigins.has(origin)) return;
  const s = socket as TLSSocket;
  negotiated.set(origin, {
    http: s.alpnProtocol === 'h2' ? 'HTTP/2' : 'HTTP/1.1',
    tls: typeof s.getProtocol === 'function' ? (s.getProtocol() ?? undefined) : undefined,
    certAuthorized: s.authorized === true,
    certValidTo: typeof s.getPeerCertificate === 'function' ? (s.getPeerCertificate()?.valid_to || undefined) : undefined,
    at: Date.now(),
  });
});

channel('undici:client:connectError').subscribe(msg => {
  const { error, connectParams } = msg as DiagnosticsChannel.ClientConnectErrorMessage;
  const origin = `${connectParams.protocol}//${connectParams.host}`;
  if (!knownOrigins.has(origin)) return;
  connectErrors.set(origin, { message: String((error as Error)?.message ?? error), at: Date.now() });
});

/** 读取该 origin 最近一次连接协商结果（keep-alive 复用时为最近新建连接的值） */
export function getNegotiated(origin: string): Negotiated | undefined {
  return negotiated.get(origin);
}

/** 读取该 origin 最近一次连接失败（诊断/日志辅助） */
export function getConnectError(origin: string): { message: string; at: number } | undefined {
  return connectErrors.get(origin);
}

/* ---------- Agent 池与 h2 降级（§3） ---------- */

function newAgent(allowH2: boolean): Agent {
  return new Agent({ allowH2, connect: { ...TLS_CONNECT } });
}

function pooledAgent(origin: string): Agent {
  let a = agents.get(origin);
  if (!a) {
    a = newAgent(!h2Disabled.has(origin));
    agents.set(origin, a);
  }
  return a;
}

function discardAgent(origin: string): void {
  const old = agents.get(origin);
  agents.delete(origin);
  if (old) void old.close().catch(() => { /* 关闭失败不影响主流程 */ });
}

/** 沿 cause 链收集 name/code/message（undici fetch 的传输错误真实原因在 cause，可能嵌套） */
function causeChain(e: unknown): Array<{ name: string; code: string; message: string }> {
  const out: Array<{ name: string; code: string; message: string }> = [];
  let cur: unknown = e;
  for (let i = 0; i < 8 && cur && typeof cur === 'object'; i++) {
    const err = cur as { name?: unknown; code?: unknown; message?: unknown; cause?: unknown };
    out.push({
      name: String(err.name ?? ''),
      code: String(err.code ?? ''),
      message: String(err.message ?? ''),
    });
    cur = err.cause;
  }
  return out;
}

/** h2 会话错误判定：ERR_HTTP2_* / NGHTTP2 类，或 h2 会话上的 UND_ERR_SOCKET */
function isH2SessionError(e: unknown, origin: string): boolean {
  const chain = causeChain(e);
  const hit = chain.some(c => /ERR_HTTP2_|NGHTTP2/i.test(c.code) || /ERR_HTTP2_|NGHTTP2/i.test(c.message));
  if (hit) return true;
  const socketErr = chain.some(c => c.code === 'UND_ERR_SOCKET');
  return socketErr && getNegotiated(origin)?.http === 'HTTP/2';
}

async function doFetch(url: string, init: RequestInit, dispatcher: Agent): Promise<Response> {
  const res = await undiciFetch(url, { ...init, dispatcher } as UndiciRequestInit);
  return res as unknown as Response;
}

/** 业务请求入口：按 origin 取缓存 Agent；h2 会话错误时降级 allowH2:false 重试一次（至多一次，不循环） */
export async function glFetch(url: string, init: RequestInit): Promise<Response> {
  const origin = originOfUrl(url);
  knownOrigins.add(origin);
  try {
    return await doFetch(url, init, pooledAgent(origin));
  } catch (e) {
    if (!h2Disabled.has(origin) && isH2SessionError(e, origin)) {
      h2Disabled.add(origin);
      discardAgent(origin);
      return await doFetch(url, init, pooledAgent(origin));
    }
    throw e;
  }
}

/** 探测专用：临时 Agent 跑完即 close()，保证每次测试连接真实重新协商；
 *  响应体先完整缓冲再关闭连接（返回标准 Response，调用方语义不变）。
 *  探测前清除该 origin 的 h2 降级标记并弃用旧池化 Agent（服务端升级后可重新测得 h2）。 */
export async function glProbeFetch(url: string, init: RequestInit): Promise<Response> {
  const origin = originOfUrl(url);
  knownOrigins.add(origin);
  h2Disabled.delete(origin);
  discardAgent(origin);
  const attempt = async (allowH2: boolean): Promise<Response> => {
    const agent = newAgent(allowH2);
    try {
      const res = await undiciFetch(url, { ...init, dispatcher: agent } as UndiciRequestInit);
      const text = await res.text();
      const headers = new Headers();
      res.headers.forEach((v, k) => headers.append(k, v));
      return new Response(text || null, { status: res.status, statusText: res.statusText, headers });
    } finally {
      void agent.close().catch(() => { /* 关闭失败不影响主流程 */ });
    }
  };
  try {
    return await attempt(true);
  } catch (e) {
    if (isH2SessionError(e, origin)) return await attempt(false);
    throw e;
  }
}

/* ---------- 错误分类 → 中文原因+建议（§7） ---------- */

const GL = {
  certUntrusted: {
    code: 'GL_CERT_UNTRUSTED',
    reason: 'HTTPS 证书校验失败：服务端证书不受信任（自签名或缺少中间证书）',
    advice: '请在 GitLab 服务端配置受信任 CA 签发的完整证书链；企业自签 CA 需将根证书导入黑灯部署环境的系统信任库。平台不会关闭证书校验',
  },
  certExpired: {
    code: 'GL_CERT_EXPIRED',
    reason: 'HTTPS 证书已过期',
    advice: '请在 GitLab 服务端续期并更换证书后重试',
  },
  certHostname: {
    code: 'GL_CERT_HOSTNAME',
    reason: 'HTTPS 证书与访问域名不匹配',
    advice: '请确认 Base URL 域名与证书 SAN 一致（IP 直连需证书含该 IP，或改用域名接入）',
  },
  tlsHandshake: {
    code: 'GL_TLS_HANDSHAKE',
    reason: 'TLS 握手失败：服务端可能仅支持过旧的 TLS 版本或端口非 HTTPS',
    advice: '请确认该端口为 HTTPS 服务；服务端需启用 TLS 1.2 及以上（平台安全基线不支持 TLS 1.0/1.1）。核对 Base URL 协议与端口',
  },
  timeout: {
    code: 'GL_TIMEOUT',
    reason: '连接超时：服务端在规定时间内未响应',
    advice: '请检查地址与端口可达性、双向网络白名单（VPC/安全组）；自建实例负载过高时稍后重试',
  },
  dns: {
    code: 'GL_DNS',
    reason: '域名解析失败：无法解析该 GitLab 地址',
    advice: '请核对 Base URL 域名拼写；内网域名需确认部署环境 DNS 可解析（必要时改用 IP 或配置 DNS）',
  },
  unreachable: {
    code: 'GL_UNREACHABLE',
    reason: '无法访问服务器：地址或端口不可达',
    advice: '请核对协议、域名与端口；确认 GitLab 服务已启动、防火墙/白名单放行黑灯部署环境出口',
  },
  connReset: {
    code: 'GL_CONN_RESET',
    reason: '连接被中断：服务端或中间设备断开了连接',
    advice: '请稍后重试；若经反向代理/负载均衡，请检查其空闲超时与请求体大小限制',
  },
  http401: {
    code: 'GL_HTTP_401',
    reason: 'Token 无效或已过期',
    advice: '请到 GitLab「个人设置 → Access Tokens」重新生成 Personal Access Token（勾选 api scope），并在向导中更换',
  },
  http403: {
    code: 'GL_HTTP_403',
    reason: 'Token 权限不足或被实例策略拒绝',
    advice: '请确认 Token 已勾选 api scope；若实例启用 IP 白名单/双因子等策略，请联系 GitLab 管理员放行当前环境',
  },
  http404: {
    code: 'GL_HTTP_404',
    reason: '地址或资源不存在',
    advice: '请核对 Base URL（自建 GitLab 挂子路径时需含子路径）；确认目标项目存在且 Token 账号可见',
  },
  repoForbidden: {
    code: 'GL_REPO_FORBIDDEN',
    reason: 'Token 无该仓库的代码读取权限',
    advice: '请确认 Token 账号为该仓库成员（Reporter 及以上）且 Token 含 api/read_repository scope；或改用有权限的实例接入',
  },
  httpOther: {
    code: 'GL_HTTP_OTHER',
    reason: 'GitLab 服务端返回异常响应',
    advice: '请稍后重试；持续失败请联系 GitLab 管理员查看服务端日志（错误码见后台日志）',
  },
  unknown: {
    code: 'GL_UNKNOWN',
    reason: '连接失败：无法确定具体原因',
    advice: '请检查地址、端口与证书配置后重试；详细错误码与脱敏原文见后台日志',
  },
} as const;

function classified(t: { code: string; reason: string; advice: string }, raw: string): GlClassified {
  return { code: t.code, reason: t.reason, advice: t.advice, raw };
}

/** 传输层错误分类：沿 cause 链按映射表首个命中归类（证书类先于 TLS 握手类判定） */
export function classifyGlError(e: unknown, _phase: GlPhase): GlClassified {
  const chain = causeChain(e);
  const raw = chain.map(c => `${c.name}${c.code ? '[' + c.code + ']' : ''}: ${c.message}`).join(' <- ');
  const has = (re: RegExp): boolean => chain.some(c => re.test(c.code) || re.test(c.message) || re.test(c.name));
  if (has(/UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT_IN_CHAIN|DEPTH_ZERO_SELF_SIGNED_CERT|unable to get local issuer certificate/i)) return classified(GL.certUntrusted, raw);
  if (has(/CERT_HAS_EXPIRED|certificate has expired/i)) return classified(GL.certExpired, raw);
  if (has(/ERR_TLS_CERT_ALTNAME_INVALID|hostname mismatch|Hostname\/IP does not match/i)) return classified(GL.certHostname, raw);
  if (has(/ERR_SSL_WRONG_VERSION_NUMBER|EPROTO|handshake failure|SSL routines/i)) return classified(GL.tlsHandshake, raw);
  if (has(/^TimeoutError$|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|ETIMEDOUT/)) return classified(GL.timeout, raw);
  if (has(/ENOTFOUND|EAI_AGAIN/)) return classified(GL.dns, raw);
  if (has(/ECONNREFUSED|EHOSTUNREACH|ENETUNREACH/)) return classified(GL.unreachable, raw);
  if (has(/ECONNRESET|UND_ERR_SOCKET/)) return classified(GL.connReset, raw);
  return classified(GL.unknown, raw);
}

/** HTTP 非 2xx 分类；repo=true 时 403/404 归为仓库代码读取权限（repository/* 端点）。
 *  422 响应体常见模式翻译为中文；原文只入脱敏日志，不进用户消息。 */
export function classifyHttpStatus(status: number, bodyText: string, opts?: { repo?: boolean }): GlClassified {
  const raw = `HTTP ${status}: ${String(bodyText ?? '').slice(0, 400)}`;
  if (status === 401) return classified(GL.http401, raw);
  if (status === 403) return classified(opts?.repo ? GL.repoForbidden : GL.http403, raw);
  if (status === 404) return classified(opts?.repo ? GL.repoForbidden : GL.http404, raw);
  if (status === 422) {
    let msg = String(bodyText ?? '');
    try {
      const j = JSON.parse(msg) as { message?: unknown };
      if (j.message) msg = typeof j.message === 'string' ? j.message : JSON.stringify(j.message);
    } catch { /* 非 JSON 原文仅入日志 */ }
    if (/has already been taken|已被占用/i.test(msg)) {
      return classified({ code: 'GL_HTTP_422', reason: 'GitLab 拒绝了请求参数：项目路径已被占用', advice: '请更换项目路径后重试' }, raw);
    }
    if (/name.*(invalid|illegal|can't be blank)|invalid.*name/i.test(msg)) {
      return classified({ code: 'GL_HTTP_422', reason: 'GitLab 拒绝了请求参数：名称含非法字符或为空', advice: '请核对名称后重试' }, raw);
    }
    return classified({ code: 'GL_HTTP_422', reason: 'GitLab 拒绝了请求参数（校验未通过）', advice: '请核对所填参数后重试' }, raw);
  }
  return classified(GL.httpOther, raw);
}

/* ---------- 脱敏与后台日志（§8） ---------- */

/** 脱敏：① 精确替换本次请求携带的凭证值；② 去除 URL userinfo；③ 去除凭证头值；④ 截断 400 字符 */
export function sanitizeGlText(text: string, secrets: string[] = []): string {
  let out = String(text ?? '');
  for (const s of secrets) {
    if (s) out = out.split(s).join('[REDACTED]');
  }
  out = out.replace(/(https?:\/\/)[^/@\s]+@/gi, '$1');
  out = out.replace(/(PRIVATE-TOKEN|Authorization)\s*[:=]\s*[^\r\n,;"']+/gi, '$1: [REDACTED]');
  return out.slice(0, 400);
}

/** 日志阶段：按错误码细分连接前阶段（dns/tls/connect），其余沿用入参 */
function phaseFor(code: string, fallback: GlPhase): GlPhase {
  if (code === 'GL_DNS') return 'dns';
  if (code.startsWith('GL_CERT_') || code === 'GL_TLS_HANDSHAKE') return 'tls';
  if (code === 'GL_UNREACHABLE' || code === 'GL_CONN_RESET') return 'connect';
  return fallback;
}

/** 脱敏诊断日志：code/phase/origin/http/tls/脱敏 raw（成功请求不打，避免噪声） */
export function logGlDiag(c: GlClassified, phase: GlPhase, origin: string, secrets: string[] = []): void {
  const n = negotiated.get(origin);
  console.error('[gitlab-diag] ' + JSON.stringify({
    at: new Date().toISOString(),
    code: c.code,
    phase: phaseFor(c.code, phase),
    origin,
    http: n?.http ?? null,
    tls: n?.tls ?? null,
    raw: sanitizeGlText(c.raw, secrets),
  }));
}

/** 分类 → 脱敏日志 + 用户可见 AdapterError（message 纯中文原因+建议，code 仅日志/内部） */
export function glError(c: GlClassified, phase: GlPhase, origin: string, secrets: string[] = []): AdapterError {
  logGlDiag(c, phase, origin, secrets);
  return new AdapterError(`${c.reason}。${c.advice}`, c.code);
}