import { AdapterError } from '../domain/ports';
import { yunxiaoDataPath } from './yunxiao';

/**
 * 仓库只读上下文适配器（HD-TEAMGEN-002 M2）：按默认分支 HEAD 拉 README/清单/目录树/入口源码。
 * GitLab 用 PRIVATE-TOKEN + /api/v4；Codeup 实例用 x-yunxiao-token + /oapi/v1/codeup（沿用 yunxiao.ts 约定）。
 * REQ-2026-1696：中心版（conn.orgId 存在）经 yunxiaoDataPath 在产品段后插 organizations/{orgId} 段，
 * 与 yunxiao.ts 数据面同一纯函数收口；Region 逐字不变。
 * 只读、不 clone、不执行仓库内容。Codeup tree/files 端点按实例 OAPI 约定实现，需真实凭证实测（见契约 §3.2）。
 */

export type RepoProvider = 'gitlab' | 'codeup';
export interface RepoConn { provider: RepoProvider; base: string; pat: string; orgId?: string }

const TIMEOUT_MS = 15000;

/** Codeup 中心版路径变换（与 yunxiao.ts 数据面同口径）；GitLab 逐字返回 */
function repoPath(conn: RepoConn, path: string): string {
  return conn.provider === 'codeup' ? yunxiaoDataPath(path, conn.orgId) : path;
}

async function getJson<T>(conn: RepoConn, path: string): Promise<T> {
  const headers: Record<string, string> = conn.provider === 'gitlab'
    ? { 'PRIVATE-TOKEN': conn.pat, Accept: 'application/json' }
    : { 'x-yunxiao-token': conn.pat, Accept: 'application/json' };
  let res: Response;
  try {
    res = await fetch(conn.base + repoPath(conn, path), { headers, signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'error' });
  } catch (e) {
    throw new AdapterError(`仓库接口连接失败（${conn.provider}）：${e instanceof Error ? e.message : String(e)}`);
  }
  const text = await res.text();
  if (!res.ok) throw new AdapterError(`仓库接口 ${path} 返回 ${res.status}：${text.slice(0, 160)}`);
  try { return JSON.parse(text) as T; } catch { throw new AdapterError(`仓库接口 ${path} 响应非 JSON`); }
}

async function getRaw(conn: RepoConn, path: string): Promise<string> {
  const headers: Record<string, string> = conn.provider === 'gitlab'
    ? { 'PRIVATE-TOKEN': conn.pat }
    : { 'x-yunxiao-token': conn.pat };
  let res: Response;
  try {
    res = await fetch(conn.base + repoPath(conn, path), { headers, signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'error' });
  } catch (e) {
    throw new AdapterError(`仓库文件读取失败（${conn.provider}）：${e instanceof Error ? e.message : String(e)}`);
  }
  if (!res.ok) throw new AdapterError(`仓库文件 ${path} 返回 ${res.status}`);
  return await res.text();
}

export interface RepoIdentity { repoId: string; defaultBranch: string; webUrl: string; path: string }

/** GitLab：按 path_with_namespace 直查项目（单次调用）；Codeup 由服务层用仓库清单匹配后传入 repoId */
export async function gitlabProjectByPath(conn: RepoConn, path: string): Promise<RepoIdentity> {
  const p = await getJson<Record<string, unknown>>(conn, `/api/v4/projects/${encodeURIComponent(path)}`);
  return {
    repoId: String(p.id), defaultBranch: String(p.default_branch || 'main'),
    webUrl: String(p.web_url || ''), path: String(p.path_with_namespace || path),
  };
}

/** 默认分支 HEAD commit SHA（40 位） */
export async function headCommit(conn: RepoConn, repoId: string, ref: string): Promise<string> {
  if (conn.provider === 'gitlab') {
    const rows = await getJson<Array<Record<string, unknown>>>(conn, `/api/v4/projects/${repoId}/repository/commits?ref_name=${encodeURIComponent(ref)}&per_page=1`);
    return String(rows[0]?.id || '');
  }
  const rows = await getJson<Array<Record<string, unknown>>>(conn, `/oapi/v1/codeup/repositories/${repoId}/commits?refName=${encodeURIComponent(ref)}&page=1&perPage=1`);
  return String(rows[0]?.id || '');
}

export interface TreeEntry { path: string; type: 'tree' | 'blob' }

/** 递归目录树（深度/条目上限由服务层裁剪）；GitLab 分页拉满，Codeup type=RECURSIVE */
export async function repoTree(conn: RepoConn, repoId: string, ref: string): Promise<TreeEntry[]> {
  const out: TreeEntry[] = [];
  if (conn.provider === 'gitlab') {
    for (let page = 1; page <= 10; page++) {
      const rows = await getJson<Array<Record<string, unknown>>>(conn,
        `/api/v4/projects/${repoId}/repository/tree?ref=${encodeURIComponent(ref)}&recursive=true&per_page=100&page=${page}`);
      for (const r of rows) out.push({ path: String(r.path || ''), type: r.type === 'tree' ? 'tree' : 'blob' });
      if (rows.length < 100) break;
    }
    return out;
  }
  const rows = await getJson<Array<Record<string, unknown>>>(conn,
    `/oapi/v1/codeup/repositories/${repoId}/tree?refName=${encodeURIComponent(ref)}&type=RECURSIVE&page=1&perPage=1000`);
  for (const r of rows) {
    const t = String(r.type || '').toLowerCase();
    out.push({ path: String(r.path || r.name || ''), type: t === 'tree' ? 'tree' : 'blob' });
  }
  return out;
}

/** 读单个文件文本：GitLab 走 raw；Codeup 走 files/blobs（content 可能 base64，按 encoding 解码） */
export async function fileText(conn: RepoConn, repoId: string, ref: string, filePath: string): Promise<string> {
  if (conn.provider === 'gitlab') {
    return getRaw(conn, `/api/v4/projects/${repoId}/repository/files/${encodeURIComponent(filePath)}/raw?ref=${encodeURIComponent(ref)}`);
  }
  const p = await getJson<Record<string, unknown>>(conn,
    `/oapi/v1/codeup/repositories/${repoId}/files/blobs?filePath=${encodeURIComponent(filePath)}&ref=${encodeURIComponent(ref)}`);
  const content = String(p.content ?? '');
  return String(p.encoding || '').toLowerCase() === 'base64' ? Buffer.from(content, 'base64').toString('utf8') : content;
}

/** REQ-2026-1725（additive，契约 §4.3）：按精确提交读单文件原始字节（二进制安全，不做 utf8 往返）。
 *  实证门（2026-12-25 真实凭证只读探针，backend/probe-1725-*.ts）：契约原冻结形态
 *  `files/blobs?filePath=&ref=` 在本 Region 实例 404（路由把 "blobs" 当作文件路径，1685 同型 URL 推断错误）；
 *  实测正确形态为 GET /oapi/v1/codeup/repositories/{repoId}/files/{encodeURIComponent(filePath)}?ref=<commit>
 *  → 200 {content(base64), encoding, size, commitId, filePath, fileName, blobId, lastCommitId, ref}，
 *  md/json/svg/png 四类文件 sha256 与本地检出逐字节一致；不存在路径 404。
 *  契约 §4.3/§3.2 读取 URL 修订已经 TL 裁定批准（2026-12-25，REQ-2026-1725 review 节点 planRevision 6）；
 *  本函数按裁定后的实测形态实现（原 files/blobs?filePath= 形态实测 404，证据见 BE 子任务探针日志）。
 *  repo 来源仅 Codeup（契约 §3.2）；GitLab 绑定不支持。已知 size 超限先拒绝不解码；解码后再按实际字节复核。
 *  只读、不 clone、不执行仓库内容；凭证仅内存（getJson 范式）。 */
export async function fileBlob(
  conn: RepoConn, repoId: string, ref: string, filePath: string,
  opts: { maxBytes?: number } = {},
): Promise<{ bytes: Buffer; declaredSize: number | null }> {
  if (conn.provider !== 'codeup') {
    throw new AdapterError('仓库提交来源仅支持云效 Codeup 实例');
  }
  const p = await getJson<Record<string, unknown>>(conn,
    `/oapi/v1/codeup/repositories/${repoId}/files/${encodeURIComponent(filePath)}?ref=${encodeURIComponent(ref)}`);
  const declared = Number(p.size);
  const declaredSize = Number.isFinite(declared) && declared >= 0 ? declared : null;
  const cap = opts.maxBytes;
  if (cap !== undefined && declaredSize !== null && declaredSize > cap) {
    throw new AdapterError(`仓库文件超过 ${Math.floor(cap / (1024 * 1024))}MiB 读取上限`);
  }
  const content = String(p.content ?? '');
  const bytes = String(p.encoding || '').toLowerCase() === 'base64'
    ? Buffer.from(content, 'base64')
    : Buffer.from(content, 'utf8');
  if (cap !== undefined && bytes.byteLength > cap) {
    throw new AdapterError(`仓库文件超过 ${Math.floor(cap / (1024 * 1024))}MiB 读取上限`);
  }
  return { bytes, declaredSize };
}
