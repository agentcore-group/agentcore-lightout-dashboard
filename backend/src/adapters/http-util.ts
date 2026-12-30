import { AdapterError, TestResult } from '../domain/ports';

const TIMEOUT_MS = 8000;

/** 规范化 Base URL：补协议、去尾斜杠 */
export function normalizeBaseUrl(raw: string): string {
  let url = raw.trim();
  if (!url) throw new AdapterError('地址不能为空');
  if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
  return url.replace(/\/+$/, '');
}

export function requireString(input: Record<string, unknown>, field: string, label: string): string {
  const v = input[field];
  if (typeof v !== 'string' || !v.trim()) throw new AdapterError(`缺少 ${label}`);
  return v.trim();
}

/** 带超时与错误翻译的 fetch（HTTP 状态非 2xx 时抛 AdapterError） */
export async function httpProbe(
  url: string,
  init: RequestInit,
  describe: (status: number) => string,
): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'follow' });
  } catch (e) {
    const reason = (e as Error).name === 'TimeoutError'
      ? `连接超时（${TIMEOUT_MS}ms）——请检查地址与网络可达性（双向白名单）`
      : `无法连接：${(e as Error).message}——请检查地址、端口与证书`;
    throw new AdapterError(reason);
  }
  if (!res.ok) throw new AdapterError(describe(res.status));
  return res;
}

/** 可达性探测：只要服务返回任意 HTTP 状态（含 403/404）即视为网络可达，返回耗时 */
export async function reachProbe(url: string): Promise<{ status: number; ms: number }> {
  const start = Date.now();
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'follow' });
    return { status: res.status, ms: Date.now() - start };
  } catch (e) {
    const reason = (e as Error).name === 'TimeoutError'
      ? `连接超时（${TIMEOUT_MS}ms）——请检查地址与网络可达性（VPC/白名单）`
      : `无法连接：${(e as Error).message}——请检查 Endpoint 与网络`;
    throw new AdapterError(reason);
  }
}

/** 统一计时包装 */
export async function timed(fn: () => Promise<Omit<TestResult, 'latencyMs'>>): Promise<TestResult> {
  const start = Date.now();
  const r = await fn();
  return { ...r, latencyMs: Date.now() - start };
}

export function basic(user: string, pass: string): string {
  return 'Basic ' + Buffer.from(user + ':' + pass).toString('base64');
}
