/**
 * REQ-2026-1729：Gitea/Forgejo 共享传输层（设计契约 docs/design/2026-12-25-req-2026-1729-gitea-forgejo-source.md §3.1/§5.2）。
 * - 业务请求走 undici fetch（HTTP/1.1，证书校验保持开启）；诊断探测走 node:http/https 直采协商事实
 *   （httpVersion/TLS/证书），不引入 GitLab 专用 h2 协商与 diagnostics_channel（gitlab-http 仅供 gitlab.ts）；
 * - 错误分类 GT_* → 中文原因+可操作建议（用户可见），脱敏原始错误仅入后台日志；
 * - 本模块仅供 gitea.ts 消费；http-util.ts 与其它适配器零改动。
 */
import { fetch as undiciFetch } from 'undici';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import type { TLSSocket } from 'node:tls';
import { AdapterError } from '../domain/ports';

/** 业务请求超时（与 GitLab glGet 同口径） */
export const GT_TIMEOUT_MS = 10_000;
/** 诊断探测超时（沿用 httpProbe TIMEOUT_MS 口径） */
export const GT_PROBE_TIMEOUT_MS = 8_000;

/** 请求阶段（日志用） */
export type GtPhase = 'dns' | 'connect' | 'tls' | 'request' | 'response' | 'ssh-probe';

/** 错误分类四元组：code 入 AdapterError.code 与日志；reason+advice 为用户可见中文；raw 仅入脱敏日志 */
export interface GtClassified {
  code: string;
  reason: string;
  advice: string;
  raw: string;
}

/** 诊断探测采集结果（gtProbe：一次请求内采集状态/ body /协议协商事实） */
export interface GtProbeResult {
  status: number;
  text: string;
  httpVersion: string;            // '1.1' / '2'（res.httpVersion 原值）
  tls?: string;                   // 'TLSv1.3' / 'TLSv1.2'；明文为 undefined
  certAuthorized?: boolean;
  certValidTo?: string;
}

/* ---------- 业务请求 ---------- */

/** 业务请求入口：undici fetch（默认证书校验开启）；超时由调用方 AbortSignal 控制；传输异常原样上抛由调用方分类 */
export async function gtFetch(url: string, init: RequestInit): Promise<Response> {
  const res = await undiciFetch(url, init as Parameters<typeof undiciFetch>[1]);
  return res as unknown as Response;
}

/* ---------- 诊断探测（node:http/https 直采协商事实） ---------- */

/** 探测专用：单次 http/https 请求，采集状态码/body/HTTP 版本/TLS/证书；
 *  证书校验保持开启（rejectUnauthorized:true），传输异常原样上抛由调用方分类。 */
export function gtProbe(url: string, opts: { token?: string; timeoutMs?: number } = {}): Promise<GtProbeResult> {
  const timeoutMs = opts.timeoutMs ?? GT_PROBE_TIMEOUT_MS;
  return new Promise<GtProbeResult>((resolve, reject) => {
    let u: URL;
    try { u = new URL(url); } catch (e) { reject(e); return; }
    const mod = u.protocol === 'https:' ? https : http;
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (opts.token) headers.Authorization = 'token ' + opts.token;
    const req = mod.request(u, { method: 'GET', headers, rejectUnauthorized: true, timeout: timeoutMs }, res => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const sock = res.socket as TLSSocket;
        const isTls = u.protocol === 'https:' && typeof sock.getProtocol === 'function';
        let certValidTo: string | undefined;
        if (isTls && typeof sock.getPeerCertificate === 'function') {
          certValidTo = sock.getPeerCertificate()?.valid_to || undefined;
        }
        resolve({
          status: res.statusCode ?? 0,
          text: Buffer.concat(chunks).toString('utf8'),
          httpVersion: res.httpVersion,
          tls: isTls ? (sock.getProtocol() ?? undefined) : undefined,
          certAuthorized: isTls ? sock.authorized === true : undefined,
          certValidTo,
        });
      });
      res.on('error', reject);
    });
    req.on('timeout', () => {
      req.destroy(Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }));
    });
    req.on('error', reject);
    req.end();
  });
}

/** SSH 端口连通探测（诊断 sshPort 项用）：只 connect 即断，不发任何协议数据；不可达时抛带 code 的错误 */
export function tcpProbe(host: string, port: number, timeoutMs = 5_000): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const sock = net.connect({ host, port });
    const timer = setTimeout(() => {
      sock.destroy();
      reject(Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }));
    }, timeoutMs);
    sock.once('connect', () => { clearTimeout(timer); sock.destroy(); resolve(); });
    sock.once('error', err => { clearTimeout(timer); sock.destroy(); reject(err); });
  });
}

/* ---------- 错误分类 → 中文原因+建议（设计 §5.2） ---------- */

const GT = {
  netRefused: {
    code: 'GT_NET',
    reason: '无法连接源端：连接被拒绝（端口未开放或服务未启动）',
    advice: '请核对 Base URL 的端口（如 3000/3001）与源端服务状态，确认平台与实例网络可达（同 VPC/安全组放行）',
  },
  netTimeout: {
    code: 'GT_NET',
    reason: '连接超时：源端在规定时间内未响应',
    advice: '请检查地址与端口可达性、双向网络白名单（VPC/安全组）；源端负载过高时稍后重试',
  },
  netUnreachable: {
    code: 'GT_NET',
    reason: '无法访问源端：地址或端口不可达',
    advice: '请核对协议、IP/域名与端口；确认 Gitea/Forgejo 服务已启动、防火墙放行黑灯部署环境出口',
  },
  netDns: {
    code: 'GT_NET',
    reason: '域名解析失败：无法解析该源端地址',
    advice: '请核对 Base URL 域名拼写；内网域名需确认部署环境 DNS 可解析（必要时改用 IP）',
  },
  netReset: {
    code: 'GT_NET',
    reason: '连接被中断：源端或中间设备断开了连接',
    advice: '请稍后重试；若经反向代理，请检查其空闲超时与请求体大小限制',
  },
  certUntrusted: {
    code: 'GT_CERT',
    reason: 'HTTPS 证书校验失败：服务端证书不受信任（自签名或缺少中间证书）',
    advice: '请在源端配置受信任 CA 签发的完整证书链，或改用 http 地址（内网测试环境）；平台不会关闭证书校验',
  },
  certExpired: {
    code: 'GT_CERT',
    reason: 'HTTPS 证书已过期',
    advice: '请在源端续期并更换证书后重试',
  },
  certHostname: {
    code: 'GT_CERT',
    reason: 'HTTPS 证书与访问域名不匹配',
    advice: '请确认 Base URL 域名与证书 SAN 一致（IP 直连需证书含该 IP，或改用域名接入）',
  },
  tlsHandshake: {
    code: 'GT_CERT',
    reason: 'TLS 握手失败：服务端可能仅支持过旧的 TLS 版本或端口非 HTTPS',
    advice: '请确认该端口为 HTTPS 服务且启用 TLS 1.2 及以上；核对 Base URL 协议与端口',
  },
  notGitea: {
    code: 'GT_NOT_GITEA',
    reason: '该地址不是 Gitea/Forgejo 服务（/api/v1/version 校验失败）',
    advice: '请核对 Base URL 指向 Gitea/Forgejo 实例根地址（挂子路径需一并填写），而非 GitLab/其它系统',
  },
  auth401: {
    code: 'GT_AUTH_401',
    reason: '访问令牌无效或已过期（401）',
    advice: '请在源端「设置 → 应用 → 生成令牌」重新创建访问令牌，并在实例配置中更新',
  },
  forbidden403: {
    code: 'GT_FORBIDDEN_403',
    reason: '令牌权限不足或账号无权访问（403）',
    advice: '请确认令牌已勾选仓库读取所需 scope、账号未被禁用且对目标仓库有访问权限',
  },
  capability: {
    code: 'GT_CAPABILITY',
    reason: '实例版本过低或所需 API 能力不可用（仓库枚举接口均不可达）',
    advice: '请升级 Gitea/Forgejo 至支持 /api/v1 仓库枚举的版本；本端不硬编码版本号，以运行时探测为准',
  },
  http404: {
    code: 'GT_HTTP_404',
    reason: '仓库或分支不存在（或无读取权限）',
    advice: '请刷新仓库/分支列表后重试；确认令牌账号对目标仓库有读取权限',
  },
  httpOther: {
    code: 'GT_HTTP_OTHER',
    reason: '源端返回异常响应',
    advice: '请稍后重试；持续失败请查看源端服务状态（错误码与脱敏原文见后台日志）',
  },
  unknown: {
    code: 'GT_UNKNOWN',
    reason: '连接失败：无法确定具体原因',
    advice: '请检查地址、端口与证书配置后重试；详细错误码与脱敏原文见后台日志',
  },
} as const;

function classified(t: { code: string; reason: string; advice: string }, raw: string): GtClassified {
  return { code: t.code, reason: t.reason, advice: t.advice, raw };
}

/** 沿 cause 链收集 name/code/message（undici fetch 的传输错误真实原因在 cause，可能嵌套） */
function causeChain(e: unknown): Array<{ name: string; code: string; message: string }> {
  const out: Array<{ name: string; code: string; message: string }> = [];
  let cur: unknown = e;
  for (let i = 0; i < 8 && cur && typeof cur === 'object'; i++) {
    const err = cur as { name?: unknown; code?: unknown; message?: unknown; cause?: unknown };
    out.push({ name: String(err.name ?? ''), code: String(err.code ?? ''), message: String(err.message ?? '') });
    cur = err.cause;
  }
  return out;
}

/** 传输层错误分类：沿 cause 链按映射表首个命中归类（证书类先于网络类判定） */
export function classifyGtError(e: unknown, _phase: GtPhase): GtClassified {
  const chain = causeChain(e);
  const raw = chain.map(c => `${c.name}${c.code ? '[' + c.code + ']' : ''}: ${c.message}`).join(' <- ');
  const has = (re: RegExp): boolean => chain.some(c => re.test(c.code) || re.test(c.message) || re.test(c.name));
  if (has(/UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT_IN_CHAIN|DEPTH_ZERO_SELF_SIGNED_CERT|unable to get local issuer certificate/i)) return classified(GT.certUntrusted, raw);
  if (has(/CERT_HAS_EXPIRED|certificate has expired/i)) return classified(GT.certExpired, raw);
  if (has(/ERR_TLS_CERT_ALTNAME_INVALID|hostname mismatch|Hostname\/IP does not match/i)) return classified(GT.certHostname, raw);
  if (has(/ERR_SSL_WRONG_VERSION_NUMBER|EPROTO|handshake failure|SSL routines/i)) return classified(GT.tlsHandshake, raw);
  if (has(/^TimeoutError$|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|ETIMEDOUT/)) return classified(GT.netTimeout, raw);
  if (has(/ENOTFOUND|EAI_AGAIN|getaddrinfo/)) return classified(GT.netDns, raw);
  if (has(/ECONNREFUSED/)) return classified(GT.netRefused, raw);
  if (has(/EHOSTUNREACH|ENETUNREACH/)) return classified(GT.netUnreachable, raw);
  if (has(/ECONNRESET|UND_ERR_SOCKET|socket hang up/)) return classified(GT.netReset, raw);
  if (has(/fetch failed/i)) return classified(GT.netUnreachable, raw);
  return classified(GT.unknown, raw);
}

/** HTTP 非 2xx 分类（设计 §5.2）；原文只入脱敏日志，不进用户消息 */
export function classifyGtHttpStatus(status: number, bodyText: string): GtClassified {
  const raw = `HTTP ${status}: ${String(bodyText ?? '').slice(0, 400)}`;
  if (status === 401) return classified(GT.auth401, raw);
  if (status === 403) return classified(GT.forbidden403, raw);
  if (status === 404) return classified(GT.http404, raw);
  return classified(GT.httpOther, raw);
}

/** 平台门禁失败（/api/v1/version 非 200/非 JSON/无 version 字段） */
export function gtNotGitea(raw: string): GtClassified {
  return classified(GT.notGitea, raw);
}

/** 枚举能力不可用（search 与回落端点均 404/405/501） */
export function gtCapability(raw: string): GtClassified {
  return classified(GT.capability, raw);
}

/* ---------- 脱敏与后台日志 ---------- */

/** 脱敏：① 精确替换本次请求携带的凭证值；② 去除 URL userinfo；③ 去除凭证头值；④ 截断 400 字符 */
export function sanitizeGtText(text: string, secrets: string[] = []): string {
  let out = String(text ?? '');
  for (const s of secrets) {
    if (s) out = out.split(s).join('[REDACTED]');
  }
  out = out.replace(/(https?:\/\/)[^/@\s]+@/gi, '$1');
  out = out.replace(/(Authorization)\s*[:=]\s*[^\r\n,;"']+/gi, '$1: [REDACTED]');
  return out.slice(0, 400);
}

/** 脱敏诊断日志：code/phase/origin/脱敏 raw（成功请求不打，避免噪声） */
export function logGtDiag(c: GtClassified, phase: GtPhase, origin: string, secrets: string[] = []): void {
  console.error('[gitea-diag] ' + JSON.stringify({
    at: new Date().toISOString(),
    code: c.code,
    phase,
    origin,
    raw: sanitizeGtText(c.raw, secrets),
  }));
}

/** 分类 → 脱敏日志 + 用户可见 AdapterError（message 纯中文原因+建议，code 仅日志/内部） */
export function gtError(c: GtClassified, phase: GtPhase, origin: string, secrets: string[] = []): AdapterError {
  logGtDiag(c, phase, origin, secrets);
  return new AdapterError(`${c.reason}。${c.advice}`, c.code);
}