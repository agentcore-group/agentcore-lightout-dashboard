import { createHash, createHmac } from 'node:crypto';
import { AdapterError } from '../domain/ports';

/**
 * 华为云 CodeArts AK/SK 签名（SDK-HMAC-SHA256）最小实现。
 * 与 acs-signature.ts 同范式：只负责生成签名头，不发送请求、不落任何凭证。
 * 关键口径（华为云签名规范）：
 *  - CanonicalURI 参与签名时必须以 "/" 结尾（实际请求路径不改）；
 *  - CanonicalQuery 参数名/值排序并做 RFC3986 百分号编码；
 *  - 空请求体 hash = e3b0c442...b855，POST 无参数也必须发 "{}" 以免 APIGW 解析失败。
 */
export const EMPTY_BODY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

export interface CodeArtsSignInput {
  method: string;
  /** 接入点域名（不含协议），如 codehub-ext.cn-north-4.myhuaweicloud.com */
  host: string;
  /** 资源路径，以 / 开头；不含 query */
  path: string;
  /** 查询参数（实际请求与签名共用同一份） */
  query?: Record<string, string | undefined>;
  /** 已序列化的 JSON 请求体；GET 传空串 */
  body?: string;
  ak: string;
  sk: string;
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function hmacHex(key: string, text: string): string {
  return createHmac('sha256', key).update(text).digest('hex');
}

function sdkDate(now = new Date()): string {
  return now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

/** RFC3986 编码（与签名规范一致：!'()* 也编码） */
function rfc3986(v: string): string {
  return encodeURIComponent(v).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

/** 参与签名的 URI：逐段保留结构，空格/中文编码，且补尾部 "/" */
function canonicalUri(path: string): string {
  let p = path.startsWith('/') ? path : '/' + path;
  p = encodeURI(p);
  if (!p.endsWith('/')) p += '/';
  return p;
}

function canonicalQuery(query?: Record<string, string | undefined>): string {
  if (!query) return '';
  const entries: Array<[string, string]> = [];
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined) continue;
    entries.push([k, v]);
  }
  entries.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));
  return entries.map(([k, v]) => rfc3986(k) + '=' + rfc3986(v)).join('&');
}

export interface SignedHeaders {
  headers: Record<string, string>;
  /** 已拼进 URL 的 query string（不含 ?；无参数为空串） */
  queryString: string;
}

/** 生成带 Authorization 的请求头；调用方负责用返回的 queryString 拼实际 URL */
export function signCodeArtsRequest(input: CodeArtsSignInput): SignedHeaders {
  if (!input.ak || !input.sk) throw new AdapterError('CodeArts 凭证不完整：请填写 Access Key 与 Secret Key');
  const method = input.method.toUpperCase();
  const body = input.body ?? '';
  const date = sdkDate();
  const bodyHash = body ? sha256Hex(body) : EMPTY_BODY_SHA256;

  // 仅签 host / x-sdk-date / content-type（有 body 时）；其余传输头不参与签名
  const signedHeaderNames = body ? ['content-type', 'host', 'x-sdk-date'] : ['host', 'x-sdk-date'];
  const canonicalHeaders = signedHeaderNames.map(name => {
    if (name === 'host') return 'host:' + input.host + '\n';
    if (name === 'x-sdk-date') return 'x-sdk-date:' + date + '\n';
    return 'content-type:application/json\n';
  }).join('');

  const canonicalRequest = [
    method,
    canonicalUri(input.path),
    canonicalQuery(input.query),
    canonicalHeaders,
    signedHeaderNames.join(';'),
    bodyHash,
  ].join('\n');

  const stringToSign = ['SDK-HMAC-SHA256', date, sha256Hex(canonicalRequest)].join('\n');
  const signature = hmacHex(input.sk, stringToSign);
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'X-Sdk-Date': date,
    Authorization: `SDK-HMAC-SHA256 Access=${input.ak}, SignedHeaders=${signedHeaderNames.join(';')}, Signature=${signature}`,
  };
  if (body) headers['Content-Type'] = 'application/json';
  return { headers, queryString: canonicalQuery(input.query) };
}
