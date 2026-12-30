import { AdapterError, Tester } from '../domain/ports';
import { timed } from './http-util';
import { signCodeArtsRequest } from './codearts-signature';

/** 华为云 CodeArts：Repo / Pipeline / Build 三个服务共用一个 AK/SK，按区域推导接入点。 */
const TIMEOUT_MS = 15_000;
const MAX_PAGES = 10;
const PAGE_SIZE = 100;

export type CodeArtsResourceKind = 'pipeline' | 'build';

export type CodeArtsGitAuthType = 'https' | 'ssh';

export interface CodeArtsConfig {
  region: string;
  projectId: string;
  resourceKinds: CodeArtsResourceKind[];
  /** Git 源码同步接入方式（服务端浅克隆/代码图谱用；缺省 https） */
  gitAuthType: CodeArtsGitAuthType;
}

export interface CodeArtsSecrets {
  ak: string;
  sk: string;
  gitUsername?: string;
  gitPassword?: string;
  /** SSH 私钥（OpenSSH/PEM 文本；仅加密落库） */
  gitSshPrivateKey?: string;
  /** SSH 私钥口令（私钥未加密时为空） */
  gitSshPassphrase?: string;
}

export interface CodeArtsRepo {
  id: string;
  name: string;
  description: string;
  visibility: string;
  defaultBranch: string;
  /** 可供 git clone 的 HTTPS 地址（代码索引/发布一致性使用） */
  webUrl: string;
  /** 可供 git clone 的 SSH 地址（SSH 接入方式使用；CodeArts OpenAPI 返回 ssh_url） */
  sshUrl: string;
  /** 浏览器可打开的仓库详情页（前端展示/复制使用；可能为空） */
  webPageUrl: string;
  lastActivityAt: string;
  branches: Array<{ name: string; commit: string; msg: string }>;
  commits: Array<{ hash: string; msg: string; author: string; time: string }>;
}

export interface CodeArtsRun {
  runId: string;
  no: string;
  status: 'success' | 'running' | 'failed' | 'idle';
  startTime: string;
  endTime: string | null;
  durationMs: number | null;
  trigger: string;
  webUrl: string;
}

export interface CodeArtsResource {
  kind: CodeArtsResourceKind;
  id: string;
  name: string;
  description: string;
  webUrl: string;
  status: 'success' | 'running' | 'failed' | 'idle';
  lastRun: null | {
    runId: string;
    no: string;
    status: 'success' | 'running' | 'failed' | 'idle';
    startTime: string;
    endTime: string | null;
    durationMs: number | null;
    trigger: string;
  };
}

function stringOf(v: unknown): string {
  return typeof v === 'string' ? v.trim() : v == null ? '' : String(v);
}

function numberOrZero(v: unknown): number {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
}

function toIso(v: unknown): string {
  if (v == null || v === '') return '';
  if (typeof v === 'number' || /^\d+$/.test(String(v))) {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) return '';
    // 秒级时间戳兜底（CodeArts 流水线/构建时间为毫秒，异常数据不臆造）
    return new Date(n < 1e12 ? n * 1000 : n).toISOString();
  }
  const d = new Date(String(v));
  return Number.isNaN(d.getTime()) ? '' : d.toISOString();
}

function normPipelineStatus(raw: unknown): CodeArtsRun['status'] {
  const s = stringOf(raw).toUpperCase();
  if (s === 'COMPLETED' || s === 'SUCCESS' || s === 'SUCCESSFUL') return 'success';
  if (s === 'RUNNING' || s === 'INIT' || s === 'QUEUED' || s === 'ASYNC_RUNNING') return 'running';
  if (s === 'FAILED' || s === 'FAIL' || s === 'CANCELED' || s === 'CANCELLED'
    || s === 'ASYNC_FAILED' || s === 'TIMEOUT') return 'failed';
  return 'idle';
}

function normBuildStatus(raw: unknown): CodeArtsRun['status'] {
  const s = stringOf(raw).toLowerCase();
  if (s === 'blue' || s === 'success' || s === 'completed' || s === 'successful') return 'success';
  if (s === 'building' || s === 'running' || s === 'pending') return 'running';
  if (s === 'red' || s === 'fail' || s === 'failed' || s === 'failure' || s === 'timeout'
    || s === 'aborted' || s === 'canceled' || s === 'cancelled') return 'failed';
  return 'idle';
}

type JsonObject = Record<string, unknown>;

function asObject(v: unknown): JsonObject {
  return v && typeof v === 'object' && !Array.isArray(v) ? v as JsonObject : {};
}

function envelope(v: unknown): JsonObject {
  const o = asObject(v);
  return o.result && typeof o.result === 'object' ? asObject(o.result) : o;
}

function pickArray(data: unknown, keys: string[]): JsonObject[] {
  const root = envelope(data);
  for (const k of keys) {
    const v = root[k];
    if (Array.isArray(v)) return v.map(asObject);
    // 部分 CodeArts 接口在单条记录时返回对象而非数组（如 repositories/history_records）
    if (v && typeof v === 'object') return [asObject(v)];
  }
  const nested = asObject(root.data);
  for (const k of keys) {
    const v = nested[k];
    if (Array.isArray(v)) return v.map(asObject);
    if (v && typeof v === 'object') return [asObject(v)];
  }
  return [];
}

function serviceHost(service: 'repo' | 'pipeline' | 'build', region: string): string {
  const sub = service === 'repo' ? 'codehub' : service === 'pipeline' ? 'cloudpipeline' : 'cloudbuild';
  return `${sub}-ext.${region}.myhuaweicloud.com`;
}

export function parseCodeArtsConfig(raw: Record<string, unknown>): CodeArtsConfig {
  const region = stringOf(raw.region).toLowerCase();
  const projectId = stringOf(raw.projectId);
  if (!region) throw new AdapterError('缺少 CodeArts 区域（region）');
  if (!/^[a-z0-9-]+$/i.test(region)) throw new AdapterError('CodeArts 区域格式不正确（示例：cn-north-4）');
  if (!projectId) throw new AdapterError('缺少 CodeArts 项目 ID（projectId）');
  if (!/^[A-Za-z0-9-]{8,64}$/.test(projectId)) throw new AdapterError('CodeArts 项目 ID 格式不正确（应为 32 位字母数字）');
  const rawKinds = Array.isArray(raw.resourceKinds) ? raw.resourceKinds : ['pipeline', 'build'];
  const kinds = [...new Set(rawKinds
    .map(k => stringOf(k))
    .filter((k): k is CodeArtsResourceKind => k === 'pipeline' || k === 'build'))];
  const gitAuthType: CodeArtsGitAuthType = stringOf(raw.gitAuthType) === 'ssh' ? 'ssh' : 'https';
  return { region, projectId, resourceKinds: kinds.length ? kinds : ['pipeline', 'build'], gitAuthType };
}

export function parseCodeArtsSecrets(raw: Record<string, string>): CodeArtsSecrets {
  const ak = stringOf(raw.ak);
  const sk = stringOf(raw.sk);
  if (!ak) throw new AdapterError('缺少 CodeArts Access Key（AK）');
  if (!sk) throw new AdapterError('缺少 CodeArts Secret Key（SK）');
  return {
    ak, sk,
    gitUsername: stringOf(raw.gitUsername) || undefined,
    gitPassword: stringOf(raw.gitPassword) || undefined,
    gitSshPrivateKey: typeof raw.gitSshPrivateKey === 'string' && raw.gitSshPrivateKey.trim() ? raw.gitSshPrivateKey : undefined,
    gitSshPassphrase: stringOf(raw.gitSshPassphrase) || undefined,
  };
}

function errorDetail(status: number, text: string): string {
  let detail = '';
  try {
    const o = JSON.parse(text) as { error_code?: unknown; error_msg?: unknown; message?: unknown };
    detail = stringOf(o.error_msg) || stringOf(o.message) || stringOf(o.error_code);
  } catch { /* 非 JSON */ }
  const suffix = detail ? `：${detail.slice(0, 180)}` : '';
  if (status === 401) return `CodeArts 认证失败（401）：请核对 AK/SK、区域与服务器时间${suffix}`;
  if (status === 403) return `CodeArts 无权限（403）：请确认 IAM 账号已开通 CodeArts 且对项目有访问权限${suffix}`;
  if (status === 404) return `CodeArts 项目或资源不存在（404）：请核对项目 ID${suffix}`;
  if (status === 429) return `CodeArts 请求过于频繁（429）：请稍后重试${suffix}`;
  return `CodeArts 返回 ${status}${suffix || '：' + text.slice(0, 180)}`;
}

async function request<T>(
  service: 'repo' | 'pipeline' | 'build',
  cfg: CodeArtsConfig,
  secrets: CodeArtsSecrets,
  method: 'GET' | 'POST',
  path: string,
  query?: Record<string, string | undefined>,
  body?: unknown,
): Promise<T> {
  const host = serviceHost(service, cfg.region);
  const bodyText = body === undefined ? '' : JSON.stringify(body);
  const signed = signCodeArtsRequest({
    method, host, path, query, body: bodyText, ak: secrets.ak, sk: secrets.sk,
  });
  const url = 'https://' + host + path + (signed.queryString ? '?' + signed.queryString : '');
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers: signed.headers,
      body: bodyText || undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    const err = e as Error;
    if (err.name === 'TimeoutError' || err.name === 'AbortError') {
      throw new AdapterError(`连接 CodeArts 超时（${TIMEOUT_MS / 1000}s）：请检查区域 Endpoint 与出网白名单`);
    }
    throw new AdapterError(`无法连接 CodeArts：${err.message}`);
  }
  const text = await res.text();
  if (!res.ok) throw new AdapterError(errorDetail(res.status, text));
  if (!text) return {} as T;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new AdapterError(`CodeArts 响应不是合法 JSON（${service} ${path}）`);
  }
  // 部分 Repo/Build 接口 HTTP 200 但业务 status=fail；错误信息在 error.code/message
  const obj = asObject(parsed);
  const businessStatus = stringOf(obj.status).toLowerCase();
  if (businessStatus === 'fail' || businessStatus === 'failed') {
    const e = asObject(obj.error);
    const msg = stringOf(e.message) || stringOf(obj.message) || '未知错误';
    const code = stringOf(e.code) || stringOf(obj.error_code);
    throw new AdapterError(`CodeArts 返回业务失败${code ? '（' + code + '）' : ''}：${msg}`);
  }
  return parsed as T;
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return out;
}

/* ---------------- 探活 ---------------- */

export const testCodeArts: Tester = input => timed(async () => {
  const cfg = parseCodeArtsConfig(input.config);
  const secrets = parseCodeArtsSecrets(input.secrets);
  const page = await request<JsonObject>('repo', cfg, secrets, 'GET',
    `/v2/projects/${encodeURIComponent(cfg.projectId)}/repositories`,
    { page_index: '1', page_size: '1' });
  const root = envelope(page);
  const total = numberOrZero(root.total);
  const repos = pickArray(page, ['repositories']);
  const count = total || repos.length;
  return {
    ok: true,
    detail: `已认证 CodeArts（${cfg.region} · 项目 ${cfg.projectId.slice(0, 8)}…）· 可见仓库 ${count} 个`,
  };
});

/* ---------------- 代码库 ---------------- */

function mapRepo(raw: JsonObject): CodeArtsRepo {
  const id = stringOf(raw.repository_id) || stringOf(raw.repository_uuid) || stringOf(raw.id);
  // 平台需要可直接 git clone 的 HTTPS 地址（web_url 是 CodeArts 控制台页面，不能克隆）；
  // 前端「复制网页地址」也会用该地址，仍为安全的公开 HTTPS URL（不含凭据）
  const httpsUrl = stringOf(raw.https_url);
  const sshUrl = stringOf(raw.ssh_url);
  const pageUrl = stringOf(raw.web_url);
  return {
    id,
    name: stringOf(raw.repository_name) || stringOf(raw.name) || 'repo-' + id,
    description: stringOf(raw.description),
    visibility: numberOrZero(raw.visibility_level) === 0 ? '私有' : '公开',
    defaultBranch: '',
    webUrl: httpsUrl || pageUrl,
    sshUrl,
    webPageUrl: pageUrl,
    lastActivityAt: toIso(raw.updated_at) || toIso(raw.created_at),
    branches: [],
    commits: [],
  };
}

interface RepoBranch { name: string; commit: string; msg: string; commitTime: string }

async function listRepoBranches(cfg: CodeArtsConfig, secrets: CodeArtsSecrets, repoId: string): Promise<RepoBranch[]> {
  const data = await request<JsonObject>('repo', cfg, secrets, 'GET',
    `/v2/repositories/${encodeURIComponent(repoId)}/branches`,
    { page: '1', per_page: '100' });
  return pickArray(data, ['branches']).map(b => {
    const commit = asObject(b.commit);
    return {
      name: stringOf(b.name),
      commit: stringOf(commit.short_id) || stringOf(commit.id).slice(0, 7),
      msg: stringOf(commit.title) || stringOf(commit.message),
      commitTime: toIso(commit.committed_date),
    };
  }).filter(b => b.name);
}

async function listRepoCommits(
  cfg: CodeArtsConfig, secrets: CodeArtsSecrets, repoId: string, refName: string, size = 4,
): Promise<CodeArtsRepo['commits']> {
  if (!refName) return [];
  const data = await request<JsonObject>('repo', cfg, secrets, 'GET',
    `/v1/repositories/${encodeURIComponent(repoId)}/commits`,
    { ref_name: refName, page_index: '1', page_size: String(size) });
  return pickArray(data, ['commits']).map(c => ({
    hash: stringOf(c.id).slice(0, 7),
    msg: stringOf(c.message) || stringOf(c.title),
    author: stringOf(c.author_name) || stringOf(c.committer_name) || '—',
    time: toIso(c.committed_date) || toIso(c.authored_date),
  })).filter(c => c.hash);
}

function pickDefaultBranch(branches: RepoBranch[]): string {
  if (!branches.length) return '';
  const hit = branches.find(b => /^(master|main)$/i.test(b.name));
  return (hit || branches[0]).name;
}

export async function listCodeArtsRepos(cfg: CodeArtsConfig, secrets: CodeArtsSecrets): Promise<CodeArtsRepo[]> {
  const repos: CodeArtsRepo[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const data = await request<JsonObject>('repo', cfg, secrets, 'GET',
      `/v2/projects/${encodeURIComponent(cfg.projectId)}/repositories`,
      { page_index: String(page), page_size: String(PAGE_SIZE) });
    const rows = pickArray(data, ['repositories']);
    const total = numberOrZero(envelope(data).total);
    for (const row of rows) {
      const repo = mapRepo(row);
      if (repo.id) repos.push(repo);
    }
    if (!rows.length || rows.length < PAGE_SIZE || (total > 0 && repos.length >= total)) break;
  }
  return mapLimit(repos, 4, async repo => {
    const branches = await listRepoBranches(cfg, secrets, repo.id).catch(() => []);
    const defaultBranch = pickDefaultBranch(branches);
    const commits = await listRepoCommits(cfg, secrets, repo.id, defaultBranch).catch(() => []);
    const latest = branches.find(b => b.name === defaultBranch);
    return {
      ...repo,
      defaultBranch,
      branches: branches.slice(0, 5).map(b => ({ name: b.name, commit: b.commit, msg: b.msg })),
      commits,
      lastActivityAt: latest?.commitTime || repo.lastActivityAt,
    };
  });
}

/* ---------------- 流水线 / 构建 ---------------- */

function mapPipelineRun(raw: JsonObject): CodeArtsRun {
  const startTime = toIso(raw.start_time);
  const endTime = toIso(raw.end_time);
  const startMs = startTime ? Date.parse(startTime) : 0;
  const endMs = endTime ? Date.parse(endTime) : 0;
  return {
    runId: stringOf(raw.pipeline_run_id),
    no: stringOf(raw.run_number),
    status: normPipelineStatus(raw.status),
    startTime,
    endTime: endTime || null,
    durationMs: startMs && endMs && endMs >= startMs ? endMs - startMs : null,
    trigger: stringOf(raw.trigger_type),
    webUrl: stringOf(raw.detail_url),
  };
}

function mapPipelineResource(raw: JsonObject): CodeArtsResource {
  const latest = asObject(raw.latest_run);
  const run = Object.keys(latest).length ? mapPipelineRun(latest) : null;
  return {
    kind: 'pipeline',
    id: stringOf(raw.pipeline_id) || stringOf(raw.id),
    name: stringOf(raw.name) || 'pipeline-' + stringOf(raw.pipeline_id),
    description: '',
    webUrl: run?.webUrl || stringOf(raw.modify_url),
    status: run?.status || 'idle',
    lastRun: run,
  };
}

function mapBuildResource(raw: JsonObject): CodeArtsResource {
  const buildNo = stringOf(raw.build_number);
  const status = normBuildStatus(raw.last_build_status);
  const startTime = toIso(raw.last_build_time);
  const run = buildNo || startTime || status !== 'idle' ? {
    runId: stringOf(raw.task_id) || buildNo,
    no: buildNo,
    status,
    startTime,
    endTime: null,
    // 列表接口的 build_time 单位不稳定（秒/毫秒/时间戳），快照不展示耗时，详情页以构建记录为准
    durationMs: null,
    trigger: stringOf(raw.trigger_type),
  } : null;
  return {
    kind: 'build',
    id: stringOf(raw.id) || stringOf(raw.task_id),
    name: stringOf(raw.job_name) || 'build-' + stringOf(raw.id),
    description: stringOf(raw.source_code),
    webUrl: stringOf(raw.scm_web_url),
    status,
    lastRun: run,
  };
}

async function listPipelineResources(cfg: CodeArtsConfig, secrets: CodeArtsSecrets): Promise<CodeArtsResource[]> {
  const out: CodeArtsResource[] = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const data = await request<JsonObject>('pipeline', cfg, secrets, 'POST',
      `/v5/${encodeURIComponent(cfg.projectId)}/api/pipelines/list`,
      undefined,
      { offset: page * PAGE_SIZE, limit: PAGE_SIZE });
    const rows = pickArray(data, ['pipelines']);
    const total = numberOrZero(envelope(data).total);
    for (const row of rows) {
      const item = mapPipelineResource(row);
      if (item.id) out.push(item);
    }
    if (!rows.length || rows.length < PAGE_SIZE || (total > 0 && out.length >= total)) break;
  }
  return out;
}

async function listBuildResources(cfg: CodeArtsConfig, secrets: CodeArtsSecrets): Promise<CodeArtsResource[]> {
  const out: CodeArtsResource[] = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const data = await request<JsonObject>('build', cfg, secrets, 'GET',
      `/v1/job/${encodeURIComponent(cfg.projectId)}/list`,
      { page_index: String(page), page_size: String(PAGE_SIZE) });
    const rows = pickArray(data, ['job_list']);
    const total = numberOrZero(envelope(data).total);
    for (const row of rows) {
      const item = mapBuildResource(row);
      if (item.id) out.push(item);
    }
    if (!rows.length || rows.length < PAGE_SIZE || (total > 0 && out.length >= total)) break;
  }
  return out;
}

export async function listCodeArtsResources(
  cfg: CodeArtsConfig, secrets: CodeArtsSecrets, kinds: CodeArtsResourceKind[],
): Promise<CodeArtsResource[]> {
  const wanted = new Set(kinds);
  const tasks: Array<Promise<CodeArtsResource[]>> = [];
  if (wanted.has('pipeline')) tasks.push(listPipelineResources(cfg, secrets));
  if (wanted.has('build')) tasks.push(listBuildResources(cfg, secrets));
  if (!tasks.length) return [];
  const settled = await Promise.allSettled(tasks);
  const ok: CodeArtsResource[] = [];
  const errors: string[] = [];
  for (const r of settled) {
    if (r.status === 'fulfilled') ok.push(...r.value);
    else errors.push(r.reason instanceof Error ? r.reason.message : String(r.reason));
  }
  if (!ok.length && errors.length) throw new AdapterError(errors.join('；'));
  return ok.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'pipeline' ? -1 : 1));
}

/* ---------------- 运行记录 ---------------- */

async function listPipelineRuns(
  cfg: CodeArtsConfig, secrets: CodeArtsSecrets, pipelineId: string, limit: number,
): Promise<CodeArtsRun[]> {
  const data = await request<JsonObject>('pipeline', cfg, secrets, 'POST',
    `/v5/${encodeURIComponent(cfg.projectId)}/api/pipelines/${encodeURIComponent(pipelineId)}/pipeline-runs/list`,
    undefined,
    { offset: 0, limit, sort_key: 'start_time', sort_dir: 'DESC' });
  return pickArray(data, ['pipeline_runs']).map(mapPipelineRun).filter(r => r.runId);
}

function mapBuildRunRow(raw: JsonObject): CodeArtsRun {
  const startTime = toIso(raw.start_time);
  const endTime = toIso(raw.end_time);
  const startMs = startTime ? Date.parse(startTime) : 0;
  const endMs = endTime ? Date.parse(endTime) : 0;
  const duration = numberOrZero(raw.duration ?? raw.cost_time);
  return {
    runId: stringOf(raw.record_id) || stringOf(raw.id) || stringOf(raw.build_number),
    no: stringOf(raw.build_number),
    status: normBuildStatus(raw.result ?? raw.build_status ?? raw.status),
    startTime,
    endTime: endTime || null,
    durationMs: startMs && endMs && endMs >= startMs
      ? endMs - startMs
      : (duration > 0 && duration < 86_400_000 ? duration : null),
    trigger: stringOf(raw.trigger_type),
    webUrl: '',
  };
}

async function listBuildRuns(
  cfg: CodeArtsConfig, secrets: CodeArtsSecrets, jobId: string, limit: number,
): Promise<CodeArtsRun[]> {
  // 官方 V1 构建记录接口；旧版 history 接口作为兼容兜底（不同租户/版本可能只开放其一）
  try {
    const data = await request<JsonObject>('build', cfg, secrets, 'GET',
      `/v1/record/${encodeURIComponent(jobId)}/list`,
      { offset: '0', limit: String(limit), page_index: '0', page_size: String(limit) });
    const rows = pickArray(data, ['records', 'build_records', 'record_list', 'job_records', 'build_record_list']);
    return rows.map(mapBuildRunRow).filter(r => r.runId);
  } catch { /* 回落历史接口 */ }
  const data = await request<JsonObject>('build', cfg, secrets, 'GET',
    `/v3/jobs/${encodeURIComponent(jobId)}/history`,
    { interval: '30', offset: '0', limit: String(limit) });
  return pickArray(data, ['history_records', 'records']).map(mapBuildRunRow).filter(r => r.runId);
}

export function parseCodeArtsResourceId(resourceId: string): { kind: CodeArtsResourceKind; rawId: string } {
  const m = /^ca-([pb])-(.+)$/.exec(String(resourceId || '').trim());
  if (!m) throw new AdapterError('CodeArts 资源 ID 非法（应为 ca-p-<流水线ID> 或 ca-b-<构建任务ID>）');
  return { kind: m[1] === 'p' ? 'pipeline' : 'build', rawId: m[2] };
}

export async function listCodeArtsRuns(
  cfg: CodeArtsConfig, secrets: CodeArtsSecrets, kind: CodeArtsResourceKind, id: string, limit = 20,
): Promise<CodeArtsRun[]> {
  return kind === 'pipeline'
    ? listPipelineRuns(cfg, secrets, id, limit)
    : listBuildRuns(cfg, secrets, id, limit);
}
