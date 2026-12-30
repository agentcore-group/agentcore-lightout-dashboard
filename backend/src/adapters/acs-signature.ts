import { createHash, createHmac, randomUUID } from 'node:crypto';
import { AdapterError } from '../domain/ports';

/**
 * 阿里云 OpenAPI V3 签名（ACS3-HMAC-SHA256）最小实现。
 * 覆盖云效（devops 2021-06-25）与 AgentCore（2026-08-04）的管理面调用：
 * GET 只读 + POST/PUT/DELETE 写操作（JSON body 参与签名）。
 */
const TIMEOUT_MS = 10000;

/** RFC3986 百分号编码（ACS3 要求 !'()* 也编码） */
function enc(s: string): string {
  return encodeURIComponent(s).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

function sha256Hex(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}

export interface AcsRequestOptions {
  /** 接入点域名，如 devops.cn-beijing.aliyuncs.com */
  host: string;
  /** 请求路径：RPC 风格默认 /；ROA 风格为资源路径（如 /workspaces） */
  path?: string;
  /** API 风格：rpc（云效等，Action/Version 进 query）；roa（AgentCore 等，action/version 仅在 header） */
  style?: 'rpc' | 'roa';
  action: string;
  version: string;
  /** HTTP 方法（默认 GET；写操作用 POST/PUT/PATCH/DELETE，body 为 JSON） */
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** JSON 请求体（参与 x-acs-content-sha256 签名） */
  body?: unknown;
  /** 业务 query 参数 */
  query?: Record<string, string>;
  accessKeyId: string;
  accessKeySecret: string;
  /** STS 临时凭证 SecurityToken（AK/SK + 角色 AssumeRole 模式）；缺省=长期 AK/SK，行为不变。
   *  存在时以 x-acs-security-token 头参与 ACS3 签名。 */
  securityToken?: string;
  /** 超时毫秒（默认 10s；任务下发等长操作可调大） */
  timeoutMs?: number;
}

/** 兼容旧调用：GET 选项 = 请求选项去掉 method/body */
export type AcsGetOptions = Omit<AcsRequestOptions, 'method' | 'body'>;

/** 带 ACS3 签名的请求，返回解析后的 JSON（非 2xx 抛 AdapterError，含服务端 Message） */
export async function acsRequest<T = Record<string, unknown>>(opts: AcsRequestOptions): Promise<T> {
  const roa = opts.style === 'roa';
  const method = opts.method || 'GET';
  const path = opts.path || '/';
  const params: Record<string, string> = roa
    ? { ...(opts.query || {}) }
    : { Action: opts.action, Version: opts.version, ...(opts.query || {}) };

  // 1. 规范化 Query：参数名 ASCII 升序
  const canonicalQuery = Object.keys(params)
    .sort()
    .map(k => enc(k) + '=' + enc(params[k]))
    .join('&');

  // 2. 请求体（JSON 序列化一次，签名与发送用同一份字节）
  const bodyText = opts.body !== undefined ? JSON.stringify(opts.body) : '';
  const bodyHash = sha256Hex(bodyText);

  // 3. 请求头（host 参与签名）
  const headers: Record<string, string> = {
    host: opts.host,
    'x-acs-action': opts.action,
    'x-acs-version': opts.version,
    'x-acs-date': new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    'x-acs-signature-nonce': randomUUID(),
    'x-acs-content-sha256': bodyHash,
    accept: 'application/json',
  };
  if (bodyText) headers['content-type'] = 'application/json';
  if (roa) headers['x-acs-accept'] = 'application/json';
  if (opts.securityToken) headers['x-acs-security-token'] = opts.securityToken;
  const signedHeaders = Object.keys(headers).sort().join(';');
  const canonicalHeaders = signedHeaders.split(';').map(h => h + ':' + headers[h].trim() + '\n').join('');

  // 4. 签名
  const canonicalRequest = [method, path, canonicalQuery, canonicalHeaders, signedHeaders, bodyHash].join('\n');
  const stringToSign = 'ACS3-HMAC-SHA256\n' + sha256Hex(canonicalRequest);
  const signature = createHmac('sha256', opts.accessKeySecret).update(stringToSign).digest('hex');
  const authorization = `ACS3-HMAC-SHA256 Credential=${opts.accessKeyId}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const url = 'https://' + opts.host + path + (canonicalQuery ? '?' + canonicalQuery : '');
  const timeoutMs = opts.timeoutMs ?? TIMEOUT_MS;
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers: { ...headers, Authorization: authorization },
      body: bodyText || undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const reason = (e as Error).name === 'TimeoutError'
      ? `阿里云接入点 ${opts.host} 连接超时（${timeoutMs}ms）——请检查网络可达性`
      : `无法连接阿里云接入点 ${opts.host}：${(e as Error).message}`;
    throw new AdapterError(reason);
  }

  const text = await res.text();
  let json: Record<string, unknown> = {};
  try { json = JSON.parse(text) as Record<string, unknown>; } catch { /* 非 JSON 响应 */ }

  if (!res.ok) {
    const msg = (json.Message || json.message || json.errorMessage || text.slice(0, 200)) as string;
    const code = (json.Code || json.code || json.errorCode || '') as string;
    throw new AdapterError(`阿里云 ${opts.action} 返回 ${res.status}${code ? '（' + code + '）' : ''}：${msg}`, code || undefined);
  }
  return json as T;
}

/** 带 ACS3 签名的 GET 调用（只读管理面） */
export function acsGet<T = Record<string, unknown>>(opts: AcsGetOptions): Promise<T> {
  return acsRequest<T>({ ...opts, method: 'GET' });
}
