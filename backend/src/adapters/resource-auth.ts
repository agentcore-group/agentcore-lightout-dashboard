import http from 'node:http';
import https from 'node:https';
import { Client } from 'ssh2';
import pg from 'pg';
import mysql from 'mysql2/promise';
import yaml from 'yaml';

/**
 * 云资源真实认证（ECS / RDS / K8S 的 kubeconfig），从 BFF（集群内）发起：
 *  - ECS：SSH 登录实例所选连接方式对应 IP（公网 IP / VPC 私网 IP）验证用户名+口令
 *  - RDS：数据库驱动连接所选连接方式对应地址（外网/内网连接串）验证用户名+口令（MySQL/MariaDB/PostgreSQL）
 *  - K8S(ACK)：解析 kubeconfig 直连 API Server 核验凭证有效性
 * network 仅影响超时/不可达类文案（私网提示同 VPC/对等连接）；认证失败判定逻辑不变。
 * 禁止静默回落：任何失败直接返回，绝不改用另一种网络类型重试。
 * 口令/密钥仅内存流转，绝不落日志、不落库（导入环节由服务层另行加密落库）。
 */

export interface VerifyResult { ok: boolean; detail: string; }

/** 连接方式（缺省 public，兼容旧调用） */
export type ResourceNetwork = 'private' | 'public';

const DEFAULT_TIMEOUT_MS = 10000;

/* ==================== ECS：SSH 认证 ==================== */

export function verifyEcsSsh(opts: { host: string; port?: number; userName: string; password: string; network?: ResourceNetwork }): Promise<VerifyResult> {
  const isPrivate = (opts.network ?? 'public') === 'private';
  const timeoutDetail = isPrivate
    ? 'SSH 连接超时（10s）：私网不可达——请确认平台服务与实例在同一 VPC 或已打通对等连接/CEN，且安全组放行 22 端口；也可改选公网连接'
    : 'SSH 连接超时（10s）：公网不可达或安全组未放行 22 端口';
  return new Promise(resolve => {
    const conn = new Client();
    let settled = false;
    const done = (ok: boolean, detail: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { conn.end(); } catch { /* 连接可能尚未建立 */ }
      resolve({ ok, detail });
    };
    const timer = setTimeout(() => done(false, timeoutDetail), DEFAULT_TIMEOUT_MS);

    conn.on('ready', () => done(true, 'SSH 认证通过'));
    conn.on('error', (err: Error & { level?: string }) => {
      const level = String(err?.level ?? '');
      const msg = String(err?.message ?? '');
      if (level === 'client-authentication' || /auth/i.test(msg)) {
        done(false, '用户名或口令错误，请重试');
      } else if (/ECONNREFUSED|refused/i.test(msg)) {
        done(false, 'SSH 连接被拒绝（22 端口未开放）');
      } else if (/EHOSTUNREACH|ENETUNREACH|ENOTFOUND|getaddrinfo|EAI_AGAIN/i.test(msg)) {
        done(false, isPrivate
          ? '无法解析或不可达实例私网 IP：' + opts.host + '——请确认平台服务与实例同 VPC 或已打通对等连接；也可改选公网连接'
          : '无法解析或不可达实例公网 IP：' + opts.host);
      } else if (/timeout|ETIMEDOUT/i.test(msg)) {
        done(false, isPrivate ? timeoutDetail : 'SSH 连接超时（公网不可达或安全组拦截）');
      } else {
        done(false, 'SSH 认证失败：' + (msg || '未知原因'));
      }
    });
    conn.connect({
      host: opts.host,
      port: opts.port ?? 22,
      username: opts.userName,
      password: opts.password,
      readyTimeout: DEFAULT_TIMEOUT_MS,
      timeout: DEFAULT_TIMEOUT_MS,
      tryKeyboard: false,
    });
  });
}

/* ==================== RDS：数据库连接认证 ==================== */

export async function verifyRdsDb(opts: { host: string; port: number; engine: string; userName: string; password: string; network?: ResourceNetwork }): Promise<VerifyResult> {
  const eng = opts.engine.toLowerCase();
  try {
    if (eng.includes('postgres')) {
      const client = new pg.Client({
        host: opts.host, port: opts.port, user: opts.userName, password: opts.password,
        database: 'postgres', connectionTimeoutMillis: DEFAULT_TIMEOUT_MS,
      });
      await client.connect();
      await client.end();
    } else if (eng.includes('mysql') || eng.includes('mariadb')) {
      const conn = await mysql.createConnection({
        host: opts.host, port: opts.port, user: opts.userName, password: opts.password,
        connectTimeout: DEFAULT_TIMEOUT_MS,
      });
      await conn.end();
    } else {
      return { ok: false, detail: '暂不支持该数据库引擎（' + (opts.engine || '未知') + '）的认证，目前支持 MySQL / MariaDB / PostgreSQL' };
    }
    return { ok: true, detail: '数据库认证通过（' + (opts.engine || '') + '）' };
  } catch (e) {
    const msg = String((e as { message?: string }).message ?? '');
    if (/password authentication failed|Access denied for user|password.*incorrect/i.test(msg)) {
      return { ok: false, detail: '用户名或口令错误，请重试' };
    }
    if (/role .* does not exist|Access denied for user|unknown database|does not exist/i.test(msg)) {
      return { ok: false, detail: '账号不存在或无权登录：' + msg };
    }
    if (/ECONNREFUSED|refused/i.test(msg)) {
      return { ok: false, detail: '数据库连接被拒绝（端口未开放或被安全组拦截）' };
    }
    if (/ETIMEDOUT|timeout|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|getaddrinfo|EAI_AGAIN/i.test(msg)) {
      return { ok: false, detail: (opts.network ?? 'public') === 'private'
        ? '数据库连接超时或不可达：私网连接要求平台服务与实例同 VPC（或已打通对等连接），且实例白名单放行平台所在网段；也可改选公网连接'
        : '数据库连接超时或不可达（外网未放行）' };
    }
    return { ok: false, detail: '数据库认证失败：' + msg };
  }
}

/* ==================== K8S(ACK)：kubeconfig 认证 ==================== */

interface ResolvedKube {
  server: string;
  name: string;
  insecureSkipTls: boolean;
  ca?: Buffer;
  cert?: Buffer;
  key?: Buffer;
  token?: string;
  username?: string;
  password?: string;
}

function b64(v: unknown): Buffer | undefined {
  return typeof v === 'string' && v ? Buffer.from(v, 'base64') : undefined;
}

/** 解析 kubeconfig 并抽取当前 context 的连接要素（不发起网络请求） */
function resolveKubeconfig(text: string): ResolvedKube {
  let doc: Record<string, unknown>;
  try {
    doc = yaml.parse(text) as Record<string, unknown>;
  } catch (e) {
    throw new Error('kubeconfig 无法解析（不是合法的 YAML）：' + (e as Error).message);
  }
  if (!doc || typeof doc !== 'object') throw new Error('kubeconfig 内容为空或格式错误');

  const contexts = (doc.contexts ?? []) as Array<{ name?: string; context?: Record<string, unknown> }>;
  const clusters = (doc.clusters ?? []) as Array<{ name?: string; cluster?: Record<string, unknown> }>;
  const users = (doc.users ?? []) as Array<{ name?: string; user?: Record<string, unknown> }>;
  const current = String(doc['current-context'] ?? '');
  const ctx = contexts.find(c => c.name === current) ?? contexts[0];
  if (!ctx) throw new Error('kubeconfig 缺少 context 条目');
  const cctx = (ctx.context ?? {}) as Record<string, unknown>;
  const clusterName = String(cctx.cluster ?? '');
  const userName = String(cctx.user ?? '');
  const cluster = clusters.find(c => c.name === clusterName);
  const user = users.find(u => u.name === userName);
  if (!cluster || !user) throw new Error('kubeconfig 中 context 引用的 cluster 或 user 不存在（请核对 current-context）');
  const cc = (cluster.cluster ?? {}) as Record<string, unknown>;
  const uc = (user.user ?? {}) as Record<string, unknown>;
  const server = String(cc.server ?? '');
  if (!server) throw new Error('kubeconfig 缺少集群 server 地址');
  return {
    server,
    name: String(ctx.name ?? '').trim() || server,
    insecureSkipTls: cc['insecure-skip-tls-verify'] === true,
    ca: b64(cc['certificate-authority-data']),
    cert: b64(uc['client-certificate-data']),
    key: b64(uc['client-key-data']),
    token: typeof uc.token === 'string' && uc.token ? uc.token : undefined,
    username: typeof uc.username === 'string' && uc.username ? uc.username : undefined,
    password: typeof uc.password === 'string' && uc.password ? uc.password : undefined,
  };
}

/** 用 kubeconfig 直连 API Server 探测 /api（需鉴权），返回状态码与原始错误信息 */
function probeKubeApi(k: ResolvedKube): Promise<{ status: number; msg: string }> {
  return new Promise(resolve => {
    let url: URL;
    try { url = new URL(k.server); } catch { resolve({ status: -1, msg: 'server 地址非法：' + k.server }); return; }
    const secure = url.protocol === 'https:';
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (k.token) headers.Authorization = 'Bearer ' + k.token;
    else if (k.username) headers.Authorization = 'Basic ' + Buffer.from(k.username + ':' + k.password).toString('base64');

    const base = {
      hostname: url.hostname,
      port: url.port || (secure ? 443 : 80),
      path: '/api/v1/namespaces?limit=1',
      method: 'GET',
      headers,
    };
    const opts = secure
      ? { ...base, rejectUnauthorized: !k.insecureSkipTls, ca: k.ca, cert: k.cert, key: k.key }
      : base;

    const req = (secure ? https : http).request(opts, res => {
      let body = '';
      res.on('data', d => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, msg: body.slice(0, 200) }));
    });
    req.setTimeout(DEFAULT_TIMEOUT_MS, () => req.destroy(new Error('ETIMEDOUT')));
    req.on('error', (e: Error) => resolve({ status: -1, msg: String(e.message ?? e) }));
    req.end();
  });
}

export async function verifyKubeconfig(text: string, network?: ResourceNetwork): Promise<{ ok: boolean; detail: string; server?: string; name?: string }> {
  let k: ResolvedKube;
  try {
    k = resolveKubeconfig(text);
  } catch (e) {
    return { ok: false, detail: (e as Error).message };
  }
  const r = await probeKubeApi(k);
  if (r.status >= 200 && r.status < 400) {
    return { ok: true, detail: 'kubeconfig 校验通过（API Server 可达且凭证有效）', server: k.server, name: k.name };
  }
  if (r.status === 401 || r.status === 403) {
    return { ok: false, detail: 'kubeconfig 凭证无效（API Server 返回 ' + r.status + '：拒绝访问）', server: k.server, name: k.name };
  }
  if (r.status === -1) {
    const m = r.msg;
    if (/CERT_|certificate|cert|UNABLE_TO_VERIFY/i.test(m)) return { ok: false, detail: 'TLS 证书校验失败：' + m };
    if (/ENOTFOUND|getaddrinfo|EAI_AGAIN/i.test(m)) return { ok: false, detail: '无法解析 API Server 地址：' + k.server };
    if (/ECONNREFUSED|refused/i.test(m)) return { ok: false, detail: 'API Server 连接被拒绝：' + k.server };
    if (/ETIMEDOUT|timeout/i.test(m)) return { ok: false, detail: (network ?? 'public') === 'private'
      ? 'API Server 连接超时（私网不可达）：' + k.server + '——请确认平台服务与集群同 VPC 或已打通对等连接；也可改选公网连接'
      : 'API Server 连接超时（网络不可达）：' + k.server + '——集群可能未开通公网 API Server 访问，请改选私网连接' };
    return { ok: false, detail: '无法连接 API Server：' + m };
  }
  return { ok: false, detail: 'API Server 返回 HTTP ' + r.status + '：' + (r.msg || '未知错误') };
}