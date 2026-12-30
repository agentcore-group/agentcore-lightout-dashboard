import { createHash } from 'node:crypto';
import { AdapterError, IdempotencyConflictError } from '../domain/ports';

/**
 * AgentTeams Task API（对外版）：向团队 TL 创建任务、查询状态、自动验收结果。
 * 认证使用 Matrix access_token（导入团队时 SSO 登录获得），
 * 基础地址 = 工作空间 Matrix homeserver + /agentteams-app。
 */

/** 规范化 JSON（HD-BUG-008）：对象键递归按字典序排序后紧凑序列化；数组保序；undefined 字段自然丢弃。
 *  规范化字符串既是幂等键哈希输入，也是实际发送的请求体——保证「同键 ⟺ 同发送字节」，
 *  与服务端按原始 body 比对的幂等语义严格对齐。 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeysDeep(value));
}

function sortKeysDeep(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeysDeep);
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return Object.fromEntries(Object.keys(o).sort().map(k => [k, sortKeysDeep(o[k])]));
  }
  return v;
}

/** 构建创建任务幂等键（HD-BUG-008）：前缀（含需求id与attempt）+ body 规范化短哈希。
 *  语义：同 attempt 同 body → 同键 → 服务端幂等去重（网络重试不产生重复任务）；
 *  body 变化（快照刷新/成员变化）或 attempt 变化 → 新键 → 不再撞 409 IDEMPOTENCY_CONFLICT。
 *  哈希取 SHA-256 十六进制前 12 位（48 bit，本场景碰撞概率可忽略；即便碰撞由 409 兜底恢复）。
 *  键与哈希不含任何凭证（body 按契约不携带凭证），可安全出现在日志/时间线。 */
export function buildCreateTaskIdempotencyKey(prefix: string, body: TeamTaskBody): string {
  const hash = createHash('sha256').update(canonicalJson(body), 'utf8').digest('hex').slice(0, 12);
  return `${prefix}-b${hash}`;
}

export interface TeamTaskMember {
  userId: string;
  displayName: string;
  role: 'human' | 'leader' | 'worker';
}

export interface TeamTaskBody {
  title: string;
  description?: string;
  taskContent: string;
  priority: string;
  teamId: string;
  assignedTo: { userId: string; displayName: string; assigneeType: 'leader' };
  reviewer: { channel: 'matrix'; actorId: string; displayName: string };
  visibleMembers: TeamTaskMember[];
  metadata: Record<string, string>;
}

export interface CreatedTeamTask {
  taskId: string;
  status: string;
  raw: Record<string, unknown>;
}

const TIMEOUT_MS = 30000;

/** REQ-2026-1723 阶段二：Task API 缺省超时可配置（HD_TASK_API_TIMEOUT_MS，缺省 30s 逐字不变）。
 *  调用方可传 timeoutMs 分级覆盖（team-task 进度路径预算 ≤2.5s 级；1728 聚合等其余路径走缺省，
 *  避免把交付成果聚合拖入快速失败——round3 00-precheck §6 BE-2）。读时取值，改 env 无需重启。 */
function defaultTimeoutMs(): number {
  const v = Number(process.env.HD_TASK_API_TIMEOUT_MS);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : TIMEOUT_MS;
}

/** REQ-2026-1725（additive）：AC 上游失败分类码（AdapterError.code，1535 既有可选字段）。
 *  消息与既有状态映射逐字不变；聚合服务按 code 区分 forbidden（401/403）与 unavailable（其余）。 */
function acFetchErrorCode(e: unknown): string {
  return (e as Error).name === 'TimeoutError' ? 'AC_TIMEOUT' : 'AC_NETWORK';
}
function acHttpErrorCode(status: number): string {
  return status === 401 || status === 403 ? 'AC_UNAUTHORIZED' : `AC_HTTP_${status}`;
}

async function taskApiRequest(opts: {
  method: string;
  baseUrl: string;
  accessToken: string;
  path: string;
  jsonBody?: unknown;
  /** 预序列化请求体（与 jsonBody 二选一）：创建任务用规范化串发送，保证与幂等键哈希输入逐字节一致 */
  rawBody?: string;
  idempotencyKey?: string;
  /** REQ-2026-1723 阶段二：超时分级覆盖（缺省 defaultTimeoutMs()；team-task 进度路径传 2.5s 级预算） */
  timeoutMs?: number;
  /** REQ-2026-1779（additive）：外部取消信号（状态接口端到端预算耗尽时真正取消在途上游调用）；
   *  与自身超时信号合并（AbortSignal.any），缺省行为逐字不变 */
  signal?: AbortSignal;
}): Promise<{ status: number; json: Record<string, unknown>; text: string }> {
  const base = opts.baseUrl.replace(/\/+$/, '');
  const timeout = opts.timeoutMs ?? defaultTimeoutMs();
  const hasBody = opts.rawBody !== undefined || opts.jsonBody !== undefined;
  let res: Response | undefined;
  let text: string;
  try {
    res = await fetch(base + opts.path, {
      method: opts.method,
      headers: {
        Authorization: 'Bearer ' + opts.accessToken,
        Accept: 'application/json',
        ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
        ...(opts.idempotencyKey ? { 'Idempotency-Key': opts.idempotencyKey } : {}),
      },
      body: opts.rawBody !== undefined ? opts.rawBody
        : opts.jsonBody !== undefined ? JSON.stringify(opts.jsonBody) : undefined,
      signal: opts.signal ? AbortSignal.any([AbortSignal.timeout(timeout), opts.signal]) : AbortSignal.timeout(timeout),
    });
    // REQ-2026-1743（GAP-3）：正文读取纳入同一超时预算与错误分类。
    // AbortSignal.timeout 按 undici 语义本就覆盖正文阶段，但此前 res.text() 在 try/catch 之外：
    // 头快正文慢超预算时抛原始 DOMException TimeoutError（无 AdapterError.code）→ 全局错误
    // 处理器落 500「服务器内部错误」，且 isUpstreamFailure 不认 → 熔断漏计。现与 fetch 段同口径
    // 映射 AC_TIMEOUT/AC_NETWORK（AdapterError→422 可重试语义 + 熔断正常计数）。
    // 仅主请求路径；附件/事件流路径（readTaskFile 等）独立预算不变。
    text = await res.text();
  } catch (e) {
    const timedOut = (e as Error).name === 'TimeoutError';
    // REQ-2026-1779：外部取消（端到端预算耗尽）独立分类 AC_CANCELLED——与上游自身超时 AC_TIMEOUT 可区分；
    // 服务层据此归一 TEAM_TASK_BUDGET_EXCEEDED 错误体。既有超时/网络文案逐字不变
    if (opts.signal?.aborted && !timedOut) {
      throw new AdapterError('AgentTeams Task API 调用已取消（状态查询端到端预算耗尽）', 'AC_CANCELLED');
    }
    // fetch 段消息逐字保留（既有测试与用户可见文案兼容）；正文段用阶段区分文案便于定位
    const reason = timedOut
      ? (res ? `AgentTeams Task API 响应正文读取超时（${timeout}ms）` : `AgentTeams Task API 连接超时（${timeout}ms）`)
      : (res ? `无法读取 AgentTeams Task API 响应正文：${(e as Error).message}` : `无法连接 AgentTeams Task API：${(e as Error).message}`);
    throw new AdapterError(reason, acFetchErrorCode(e));
  }
  let json: Record<string, unknown> = {};
  try { json = JSON.parse(text) as Record<string, unknown>; } catch { /* 非 JSON */ }
  return { status: res.status, json, text };
}

function errorDetail(status: number, json: Record<string, unknown>, text: string): string {
  const code = String(json.errcode ?? json.error ?? '');
  const msg = String(json.message ?? json.error ?? text.slice(0, 200) ?? '');
  return `（${status}${code ? ' ' + code : ''}）：${msg || '未知错误'}`;
}

function assertOk(out: Awaited<ReturnType<typeof taskApiRequest>>, action: string): void {
  if (out.status === 401 || out.status === 403) {
    throw new AdapterError('Agent 团队登录凭证已失效：请重新导入团队以刷新 SSO 凭证', 'AC_UNAUTHORIZED');
  }
  // 409 IDEMPOTENCY_CONFLICT 专门识别（HD-BUG-008）：同键已记录不同请求体。
  // 抛专用错误类型供服务层捕获后换新键兜底重试一次；其他 409 与其余状态码行为不变。
  const code = String(out.json.errcode ?? out.json.error ?? '');
  if (out.status === 409 && code === 'IDEMPOTENCY_CONFLICT') {
    throw new IdempotencyConflictError('AgentTeams 幂等键冲突（409 IDEMPOTENCY_CONFLICT）：同键已记录不同请求体');
  }
  if (out.status < 200 || out.status >= 300) {
    throw new AdapterError(`AgentTeams ${action}失败${errorDetail(out.status, out.json, out.text)}`, `AC_HTTP_${out.status}`);
  }
}

/** AgentTeams Task API GET 原样响应（《mcp-host-in-dashboard》D5：agent-review TS 化要与 Python 版逐字段对齐，需要上游原始 JSON，
 *  既有类型化函数会裁剪字段）。additive 只读：传输沿用 taskApiRequest，不改既有函数；返回 {status, json, text}，
 *  状态码由调用方判定（Python 版对非 2xx 自行拼接文案，非 JSON 响应回 {raw}）。baseUrl = homeserver + /agentteams-app。 */
export async function agentTeamsGetRaw(opts: {
  baseUrl: string;
  accessToken: string;
  path: string;
  /** 超时预算覆盖；缺省沿用 defaultTimeoutMs() */
  timeoutMs?: number;
}): Promise<{ status: number; json: Record<string, unknown>; text: string }> {
  return taskApiRequest({ method: 'GET', baseUrl: opts.baseUrl, accessToken: opts.accessToken, path: opts.path, timeoutMs: opts.timeoutMs });
}

export async function createTeamTask(opts: {
  baseUrl: string;
  accessToken: string;
  idempotencyKey?: string;
  body: TeamTaskBody;
}): Promise<CreatedTeamTask> {
  const out = await taskApiRequest({
    method: 'POST',
    baseUrl: opts.baseUrl,
    accessToken: opts.accessToken,
    path: '/v1/tasks',
    // 发送规范化串（HD-BUG-008）：与 buildCreateTaskIdempotencyKey 的哈希输入逐字节一致，
    // 保证「同键 ⟺ 同发送字节」，同 attempt 同 body 的网络重试由服务端幂等去重。
    rawBody: canonicalJson(opts.body),
    idempotencyKey: opts.idempotencyKey,
  });
  assertOk(out, '创建任务');
  const nested = (out.json.task || {}) as Record<string, unknown>;
  const taskId = String(out.json.taskId ?? nested.taskId ?? out.json.id ?? '');
  if (!taskId) throw new AdapterError('AgentTeams 创建任务成功但未返回 taskId');
  return { taskId, status: String(out.json.status ?? nested.status ?? ''), raw: out.json };
}

/** Task API 时间戳为 CST（UTC+8）且无时区后缀：补 +08:00 解析为 UTC。
 *  微秒小数归一到毫秒，避免引擎解析差异；已带时区后缀（Z / ±hh:mm）则原样解析。
 *  REQ-2026-1471：自 agent-review-service 原样移址导出（Task API 时间戳口径属 adapter 层契约，
 *  行为零改动）；复盘时间线组装（services/review-timeline.ts）复用本函数，单一事实源。 */
export function cstToUtc(v: unknown): Date | null {
  let s = String(v ?? '').trim();
  if (!s) return null;
  s = s.replace(/\.(\d{3})\d+/, '.$1');
  const hasTz = /(Z|[+-]\d{2}:?\d{2})$/.test(s);
  const d = new Date(hasTz ? s : s + '+08:00');
  return Number.isNaN(d.getTime()) ? null : d;
}

/** 查询任务状态；返回 { status, task }（status 如 pending/running/pending_review/completed/failed/cancelled） */
export async function getTeamTask(opts: {
  baseUrl: string;
  accessToken: string;
  taskId: string;
  /** REQ-2026-1723 阶段二（additive 可选参）：超时预算覆盖；缺省行为逐字不变 */
  timeoutMs?: number;
  /** REQ-2026-1779（additive 可选参）：外部取消信号（端到端预算）；缺省行为逐字不变 */
  signal?: AbortSignal;
}): Promise<{ status: string; task: Record<string, unknown> }> {
  const out = await taskApiRequest({
    method: 'GET',
    baseUrl: opts.baseUrl,
    accessToken: opts.accessToken,
    path: '/v1/tasks/' + encodeURIComponent(opts.taskId),
    timeoutMs: opts.timeoutMs,
    signal: opts.signal,
  });
  assertOk(out, '查询任务');
  const nested = (out.json.task || out.json) as Record<string, unknown>;
  return { status: String(out.json.status ?? nested.status ?? ''), task: out.json };
}

/** 任务事件流条目（保留本用例所需字段）：blocked_reported 事件的 content.reason 即阻塞原因摘要 */
export interface TeamTaskEvent {
  eventId: string;
  type: string;
  subTaskId: string | null;
  content: Record<string, unknown>;
  createdAt: string;
  /** 事件追加者身份（服务端盖章；REQ-2026-1514 TL 回执 actor 交叉校验用；旧事件缺省 null） */
  actorId: string | null;
  /** REQ-2026-1758（additive 可选字段）：actor 完整身份（displayName/actorType），
   *  仅 listTaskEventsPaged 填充（子任务指派回放 DTO 用）；既有 listTaskEvents 不设置（undefined），
   *  全部既有调用点行为与序列化输出逐字不变。缺失 null（旧事件/上游未盖章）。 */
  actorDisplayName?: string | null;
  actorType?: string | null;
}

/** 查询任务事件流（GET /v1/tasks/{id}/events；返回数组，limit 上限 100，支持 type 过滤）。
 *  REQ-2026-1025：用于提取阻塞原因摘要（blocked_reported 事件的 content.reason）。
 *  注意：事件接口可能略滞后于任务状态接口，取不到原因时由调用方回落默认文案。 */
export async function listTaskEvents(opts: {
  baseUrl: string;
  accessToken: string;
  taskId: string;
  type?: string;
  limit?: number;
}): Promise<TeamTaskEvent[]> {
  const params = new URLSearchParams();
  if (opts.type) params.set('type', opts.type);
  params.set('limit', String(Math.min(Math.max(opts.limit ?? 100, 1), 100)));
  const out = await taskApiRequest({
    method: 'GET',
    baseUrl: opts.baseUrl,
    accessToken: opts.accessToken,
    path: '/v1/tasks/' + encodeURIComponent(opts.taskId) + '/events?' + params.toString(),
  });
  assertOk(out, '查询任务事件');
  // 响应为事件数组；兼容 {items:[...]} 包络形态
  const items: unknown[] = Array.isArray(out.json) ? out.json
    : Array.isArray(out.json.items) ? (out.json.items as unknown[]) : [];
  return (items as Array<Record<string, unknown>>).map(e => ({
    eventId: String(e.eventId ?? ''),
    type: String(e.type ?? ''),
    subTaskId: e.subTaskId ? String(e.subTaskId) : null,
    content: (e.content && typeof e.content === 'object' ? e.content : {}) as Record<string, unknown>,
    createdAt: String(e.createdAt ?? ''),
    actorId: (e.actor as Record<string, unknown> | undefined)?.actorId
      ? String((e.actor as Record<string, unknown>).actorId) : null,
  }));
}

/** REQ-2026-1758：任务事件流页级结果（保留 nextCursor 供游标翻页；additive，既有 listTaskEvents 零改动） */
export interface TaskEventPage {
  events: TeamTaskEvent[];
  nextCursor: string | null;
}

/** 任务事件流页级版（GET /v1/tasks/{id}/events?subTaskId=&cursor=&limit=）。
 *  端点契约经平台 at-cli schema 实证支持 subTaskId/cursor/limit 三参（listTaskFilesPage 同范式先例）。
 *  与 listTaskEvents 同端点同映射口径，但：① 保留响应 nextCursor（null=末页）；② 支持 subTaskId 过滤；
 *  ③ additive 填充 actor 完整身份（actorDisplayName/actorType，回放 DTO 用）。
 *  响应兼容事件数组与 {items,nextCursor} 包络两形；limit 钳制 1..100（既有事件端点口径）。
 *  只读：零写入、凭证仅内存流转不落日志。 */
export async function listTaskEventsPaged(opts: {
  baseUrl: string;
  accessToken: string;
  taskId: string;
  subTaskId?: string;
  cursor?: string;
  limit?: number;
  /** REQ-2026-1775（additive 可选参）：超时预算覆盖（getTeamTask 1723 同范式）；缺省行为逐字不变 */
  timeoutMs?: number;
}): Promise<TaskEventPage> {
  const params = new URLSearchParams();
  if (opts.subTaskId) params.set('subTaskId', opts.subTaskId);
  if (opts.cursor) params.set('cursor', opts.cursor);
  params.set('limit', String(Math.min(Math.max(opts.limit ?? 100, 1), 100)));
  const out = await taskApiRequest({
    method: 'GET',
    baseUrl: opts.baseUrl,
    accessToken: opts.accessToken,
    path: '/v1/tasks/' + encodeURIComponent(opts.taskId) + '/events?' + params.toString(),
    // REQ-2026-1775：缺省不传沿用 defaultTimeoutMs()（既有调用点行为逐字不变）
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
  });
  assertOk(out, '查询任务事件');
  // 响应为事件数组（无游标）；兼容 {items:[...],nextCursor} 包络形态
  const items: unknown[] = Array.isArray(out.json) ? out.json
    : Array.isArray(out.json.items) ? (out.json.items as unknown[]) : [];
  const events = (items as Array<Record<string, unknown>>).map(e => {
    const actor = (e.actor && typeof e.actor === 'object' ? e.actor : {}) as Record<string, unknown>;
    return {
      eventId: String(e.eventId ?? ''),
      type: String(e.type ?? ''),
      subTaskId: e.subTaskId ? String(e.subTaskId) : null,
      content: (e.content && typeof e.content === 'object' ? e.content : {}) as Record<string, unknown>,
      createdAt: String(e.createdAt ?? ''),
      actorId: actor.actorId ? String(actor.actorId) : null,
      actorDisplayName: actor.displayName ? String(actor.displayName) : null,
      actorType: actor.actorType ? String(actor.actorType) : null,
    };
  });
  return {
    events,
    nextCursor: !Array.isArray(out.json) && out.json.nextCursor ? String(out.json.nextCursor) : null,
  };
}

/** 任务文件列表项（REQ-2026-1514：成员回执文件采集） */
export interface TaskFileItem {
  fileRef: string;
  name: string;
  size: number;
  lastModified: string;
}

/** 查询任务文件列表（GET /v1/tasks/{id}/files?prefix=&cursor=&limit=，REQ-2026-1514 设计 §8.4）。
 *  prefix 契约（Spike P6 实证）：相对路径、禁尾部斜杠（否则上游 400 INVALID_FILE_REFERENCE）——
 *  本函数统一归一（去尾部 /）；调用方传目录前缀即可。可见成员读权限覆盖全部任务文件（P1/P2 实证）。 */
export async function listTaskFiles(opts: {
  baseUrl: string;
  accessToken: string;
  taskId: string;
  prefix?: string;
  cursor?: string;
  limit?: number;
}): Promise<TaskFileItem[]> {
  const params = new URLSearchParams();
  if (opts.prefix) params.set('prefix', opts.prefix.replace(/\/+$/, ''));
  if (opts.cursor) params.set('cursor', opts.cursor);
  params.set('limit', String(Math.min(Math.max(opts.limit ?? 100, 1), 100)));
  const out = await taskApiRequest({
    method: 'GET',
    baseUrl: opts.baseUrl,
    accessToken: opts.accessToken,
    path: '/v1/tasks/' + encodeURIComponent(opts.taskId) + '/files?' + params.toString(),
  });
  assertOk(out, '查询任务文件列表');
  const items: unknown[] = Array.isArray(out.json.items) ? (out.json.items as unknown[]) : [];
  return (items as Array<Record<string, unknown>>).map(f => ({
    fileRef: String(f.fileRef ?? ''),
    name: String(f.name ?? ''),
    size: Number(f.size ?? 0),
    lastModified: String(f.lastModified ?? ''),
  })).filter(f => f.fileRef);
}

/** 当前正在处理的子任务指派对象（orchestrated 模式下子任务串行，取第一个未到终态的子任务）。
 *  返回 { agentId(=userId 中 @agent-<id> 提取), displayName, status }；无进行中子任务返回 null。 */
export interface TeamTaskProcessingAgent {
  agentId: string;
  displayName: string;
  status: string;
}

export function currentProcessingAgent(task: Record<string, unknown>): TeamTaskProcessingAgent | null {
  const subs = Array.isArray(task.subTasks) ? (task.subTasks as Array<Record<string, unknown>>) : [];
  for (const s of subs) {
    const st = String(s.status ?? '');
    if (st === 'completed' || st === 'failed' || st === 'cancelled') continue;
    const at = (s.assignedTo ?? {}) as Record<string, unknown>;
    const userId = String(at.userId ?? '');
    const m = userId.match(/^@([^:]+):/);
    const localpart = m ? m[1] : '';
    return {
      agentId: localpart.startsWith('agent-') ? localpart : '',
      displayName: String(at.displayName ?? ''),
      status: st,
    };
  }
  return null;
}

export interface TeamTaskResult {
  resultId: string;
  status: string;
  version: number;
  summary: string;
  subTaskId: string | null;
  /** 原始结果对象：供「任务结果资源清单」解析结构化字段（方案 A） */
  raw: Record<string, unknown>;
  /** 结果附件引用（交付正文常在文件里，如 final-report.md）；资源清单需读取这些文件 */
  fileRefs: string[];
}

/** 上传任务文件（REQ-2026-1512 设计 §7.1）：PUT /v1/tasks/{id}/files?path=<remotePath>，
 *  multipart/form-data 文件字段名 file。端点契约来源：平台 at-cli 1.1.23 schema/dry-run 实证
 *  （与 cancelTeamTask 的 ENDPOINTS 契约表同源）；同 path 重传 = 覆盖（幂等），
 *  createTeamTask 同键去重返回同 taskId 后的重传不产生重复文件。
 *  超时 120s（单份至多 20MiB，超过默认 30s）；字节全程内存流转，不日志内容。 */
const FILE_UPLOAD_TIMEOUT_MS = 120_000;

export async function writeTaskFile(opts: {
  baseUrl: string;
  accessToken: string;
  taskId: string;
  remotePath: string;
  fileName: string;
  bytes: Buffer;
  contentType: string;
}): Promise<void> {
  const base = opts.baseUrl.replace(/\/+$/, '');
  const url = base + '/v1/tasks/' + encodeURIComponent(opts.taskId) +
    '/files?path=' + encodeURIComponent(opts.remotePath);
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(opts.bytes)], { type: opts.contentType }), opts.fileName);
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'PUT',
      // Content-Type 交给 fetch 生成 multipart boundary，不手工设置
      headers: { Authorization: 'Bearer ' + opts.accessToken, Accept: 'application/json' },
      body: form,
      signal: AbortSignal.timeout(FILE_UPLOAD_TIMEOUT_MS),
    });
  } catch (e) {
    throw new AdapterError(`上传任务文件失败：${(e as Error).message}`);
  }
  if (res.status === 401 || res.status === 403) {
    // DEF-02：401/403 不再统一映射「凭证已失效」并丢弃上游响应体——保留 status+body 片段（≤200 字符）
    // 供身份/ACL 根因判别；响应体先脱敏（Bearer 令牌形态一律替换），绝不记录/回显令牌。
    const text = await res.text().catch(() => '');
    const snippet = redactBearer(text).slice(0, 200);
    console.error(`[writeTaskFile] 上传任务文件被拒 taskId=${opts.taskId} path=${opts.remotePath} status=${res.status} body=${snippet || '(空)'}`);
    throw new AdapterError(`上传任务文件被上游拒绝（${res.status}）：${snippet || '（无响应体）'}。若为凭证问题请在项目设置中重新导入团队`);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    const snippet = redactBearer(text).slice(0, 200);
    console.error(`[writeTaskFile] 上传任务文件失败 taskId=${opts.taskId} path=${opts.remotePath} status=${res.status} body=${snippet || '(空)'}`);
    throw new AdapterError(`上传任务文件返回 ${res.status}：${snippet}`);
  }
}

/** 响应体脱敏：Bearer 令牌形态替换为占位（纵深防御——上游错误体理论上不含令牌，仍兜底） */
function redactBearer(text: string): string {
  return text.replace(/Bearer\s+[A-Za-z0-9._\-+/=]+/gi, 'Bearer [REDACTED]');
}

/** 读取任务结果附件内容（GET /v1/tasks/{id}/files/content?fileRef=…）；交付正文/资源清单常承载于此 */
export async function readTaskFile(opts: {
  baseUrl: string;
  accessToken: string;
  taskId: string;
  fileRef: string;
}): Promise<string> {
  const base = opts.baseUrl.replace(/\/+$/, '');
  const url = base + '/v1/tasks/' + encodeURIComponent(opts.taskId) +
    '/files/content?fileRef=' + encodeURIComponent(opts.fileRef);
  let res: Response;
  try {
    res = await fetch(url, {
      headers: { Authorization: 'Bearer ' + opts.accessToken, Accept: '*/*' },
      signal: AbortSignal.timeout(defaultTimeoutMs()),
    });
  } catch (e) {
    throw new AdapterError(`读取任务附件失败：${(e as Error).message}`, acFetchErrorCode(e));
  }
  if (!res.ok) throw new AdapterError(`读取任务附件返回 ${res.status}（fileRef=${opts.fileRef}）`, acHttpErrorCode(res.status));
  return await res.text();
}

/** 单图字节上限（REQ-2026-1047 设计 §4.2）：8MiB，防超大附件拖垮内存 */
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

/** 读取任务结果附件原始字节（REQ-2026-1047 截图代理用）：与 readTaskFile 同端点，但按二进制处理。
 *  readTaskFile 的 res.text() UTF-8 解码会损坏二进制图片，故图片必须走本函数；文本附件仍用 readTaskFile（零改动）。
 *  全程内存流转：不落盘、不日志字节内容与凭证。contentType 取上游响应头（可能为空，调用方魔数嗅底）。 */
export async function readTaskFileBytes(opts: {
  baseUrl: string;
  accessToken: string;
  taskId: string;
  fileRef: string;
  /** REQ-2026-1708（additive 可选参）：字节上限，缺省 8MiB = 现行为逐字不变；下载/打包传 20MiB */
  maxBytes?: number;
}): Promise<{ bytes: Buffer; contentType: string }> {
  const base = opts.baseUrl.replace(/\/+$/, '');
  const url = base + '/v1/tasks/' + encodeURIComponent(opts.taskId) +
    '/files/content?fileRef=' + encodeURIComponent(opts.fileRef);
  let res: Response;
  try {
    res = await fetch(url, {
      headers: { Authorization: 'Bearer ' + opts.accessToken, Accept: '*/*' },
      signal: AbortSignal.timeout(defaultTimeoutMs()),
    });
  } catch (e) {
    throw new AdapterError(`读取任务附件失败：${(e as Error).message}`, acFetchErrorCode(e));
  }
  if (!res.ok) throw new AdapterError(`读取任务附件返回 ${res.status}（fileRef=${opts.fileRef}）`, acHttpErrorCode(res.status));
  const bytes = Buffer.from(await res.arrayBuffer());
  const cap = opts.maxBytes ?? MAX_IMAGE_BYTES;
  if (bytes.byteLength > cap) {
    // 缺省路径文案逐字不变（零回归）；显式 maxBytes 路径按实际上限提示
    throw new AdapterError(opts.maxBytes === undefined
      ? '截图附件超过 8MiB 上限'
      : `附件超过 ${Math.floor(cap / (1024 * 1024))}MiB 读取上限`);
  }
  return { bytes, contentType: res.headers.get('content-type') || '' };
}

/** 顶层任务结果（无 subTaskId），保留原始字段；不过滤 status，供资源清单解析与验收复用。
 *  REQ-2026-1514：additive 可选参 includeSubTasks=true 时含子任务结果（成员回执结果兜底，设计 §8.4）；
 *  缺省 false 保持既有过滤语义逐字不变（DTC-01/02 调用点零改动）。 */
export async function listTaskResults(opts: {
  baseUrl: string;
  accessToken: string;
  taskId: string;
  includeSubTasks?: boolean;
}): Promise<TeamTaskResult[]> {
  const out = await taskApiRequest({
    method: 'GET',
    baseUrl: opts.baseUrl,
    accessToken: opts.accessToken,
    path: '/v1/tasks/' + encodeURIComponent(opts.taskId) + '/results',
  });
  assertOk(out, '查询任务结果');
  const items = Array.isArray(out.json.items)
    ? (out.json.items as Array<Record<string, unknown>>)
    : Array.isArray(out.json) ? (out.json as Array<Record<string, unknown>>) : [];
  return items
    .filter(r => opts.includeSubTasks ? true : !r.subTaskId)
    .map(r => ({
      resultId: String(r.resultId ?? ''),
      status: String(r.status ?? ''),
      version: Number(r.version ?? 0),
      summary: String(r.summary ?? ''),
      subTaskId: r.subTaskId ? String(r.subTaskId) : null,
      raw: r,
      fileRefs: Array.isArray(r.fileRefs) ? (r.fileRefs as unknown[]).map(String) : [],
    }))
    .filter(r => r.resultId)
    .sort((a, b) => b.version - a.version);
}

/** 顶层已提交结果（status=submitted），用于 pending_review 自动验收 */
export async function listSubmittedTaskResults(opts: {
  baseUrl: string;
  accessToken: string;
  taskId: string;
}): Promise<TeamTaskResult[]> {
  return (await listTaskResults(opts)).filter(r => r.status === 'submitted');
}

/** 验收结果（pending_review 视为成功：接受并让任务进入 completed） */
export async function acceptTeamTaskResult(opts: {
  baseUrl: string;
  accessToken: string;
  taskId: string;
  resultId: string;
}): Promise<void> {
  const out = await taskApiRequest({
    method: 'POST',
    baseUrl: opts.baseUrl,
    accessToken: opts.accessToken,
    path: `/v1/tasks/${encodeURIComponent(opts.taskId)}/results/${encodeURIComponent(opts.resultId)}/review`,
    jsonBody: { status: 'accepted', comment: '黑灯产线自动验收（pending_review 即视为完成）' },
    idempotencyKey: `review:${opts.resultId}:accepted`,
  });
  assertOk(out, '验收结果');
}

/** 取消顶层团队任务（REQ-2026-1468）：POST /v1/tasks/{id}/cancel，body {content:{reason}}。
 *  端点契约来源：平台 at-cli 1.1.23 ENDPOINTS 契约表（与服务端同源发布，TL 已核实）。
 *  幂等键固定 cancel:{taskId}——同一任务的网络重试/重复点击由服务端幂等去重；
 *  同键不同 body 撞 409 IDEMPOTENCY_CONFLICT 时抛专用错误，由服务层复核任务状态兜底。
 *  返回 status 为 best-effort 解析（上游响应包络未在线实证）；收敛判定不依赖该字段——
 *  服务层以 2xx 为「取消已受理」，随后走守卫 UPDATE，任务真实终态由 monitor 观测兜底。 */
export async function cancelTeamTask(opts: {
  baseUrl: string;
  accessToken: string;
  taskId: string;
  reason?: string;
}): Promise<{ status: string; raw: Record<string, unknown> }> {
  const out = await taskApiRequest({
    method: 'POST',
    baseUrl: opts.baseUrl,
    accessToken: opts.accessToken,
    path: `/v1/tasks/${encodeURIComponent(opts.taskId)}/cancel`,
    jsonBody: { content: { reason: opts.reason ?? '用户在黑灯产线 dashboard 取消任务' } },
    idempotencyKey: `cancel:${opts.taskId}`,
  });
  assertOk(out, '取消任务');
  const nested = (out.json.task || {}) as Record<string, unknown>;
  return { status: String(out.json.status ?? nested.status ?? ''), raw: out.json };
}

/** 恢复顶层团队任务（REQ-2026-1646）：POST /v1/tasks/{id}/resume，body {content:{reason}}。
 *  端点契约来源：平台 at-cli 1.1.23 ENDPOINTS 契约表（与 cancelTeamTask 同源）。
 *  幂等键固定 resume:{taskId}——同一任务的网络重试/重复点击由服务端幂等去重；
 *  同键不同 body 撞 409 IDEMPOTENCY_CONFLICT 时抛专用错误，由服务层复核任务状态兜底。
 *  返回 status 为 best-effort 解析；恢复成功判定不依赖该字段——
 *  服务层以 getTeamTask 回读离开 blocked 为准（受理 ≠ 已恢复）。 */
export async function resumeTeamTask(opts: {
  baseUrl: string;
  accessToken: string;
  taskId: string;
  reason?: string;
}): Promise<{ status: string; raw: Record<string, unknown> }> {
  const out = await taskApiRequest({
    method: 'POST',
    baseUrl: opts.baseUrl,
    accessToken: opts.accessToken,
    path: `/v1/tasks/${encodeURIComponent(opts.taskId)}/resume`,
    jsonBody: { content: { reason: opts.reason ?? '用户在黑灯产线 dashboard 恢复任务' } },
    idempotencyKey: `resume:${opts.taskId}`,
  });
  assertOk(out, '恢复任务');
  const nested = (out.json.task || {}) as Record<string, unknown>;
  return { status: String(out.json.status ?? nested.status ?? ''), raw: out.json };
}
/* ---------------- REQ-2026-1708：交付产物聚合/预览/下载/打包（additive，既有函数逐字不变） ---------------- */

/** 页级文件列表结果（REQ-2026-1708）：保留 nextCursor 供 cursor 分页循环。
 *  现 listTaskFiles 丢弃 nextCursor（行为逐字保留零回归），聚合/白名单分页必须走本页级函数。 */
export interface TaskFilePage {
  items: TaskFileItem[];
  nextCursor: string | null;
}

/** 任务文件列表页级版（GET /v1/tasks/{id}/files?prefix=&cursor=&limit=）：
 *  与 listTaskFiles 同端点同参数语义（prefix 相对路径、去尾斜杠；limit 钳制 1..100），
 *  但保留响应 nextCursor（null = 末页）。Spike 实证：任务端点响应含 nextCursor。 */
export async function listTaskFilesPage(opts: {
  baseUrl: string;
  accessToken: string;
  taskId: string;
  prefix?: string;
  cursor?: string;
  limit?: number;
}): Promise<TaskFilePage> {
  const params = new URLSearchParams();
  if (opts.prefix) params.set('prefix', opts.prefix.replace(/\/+$/, ''));
  if (opts.cursor) params.set('cursor', opts.cursor);
  params.set('limit', String(Math.min(Math.max(opts.limit ?? 100, 1), 100)));
  const out = await taskApiRequest({
    method: 'GET',
    baseUrl: opts.baseUrl,
    accessToken: opts.accessToken,
    path: '/v1/tasks/' + encodeURIComponent(opts.taskId) + '/files?' + params.toString(),
  });
  assertOk(out, '查询任务文件列表');
  const items: unknown[] = Array.isArray(out.json.items) ? (out.json.items as unknown[]) : [];
  return {
    items: (items as Array<Record<string, unknown>>).map(f => ({
      fileRef: String(f.fileRef ?? ''),
      name: String(f.name ?? ''),
      size: Number(f.size ?? 0),
      lastModified: String(f.lastModified ?? ''),
    })).filter(f => f.fileRef),
    nextCursor: out.json.nextCursor ? String(out.json.nextCursor) : null,
  };
}

/** 子任务文件列表页级版（GET /v1/sub-tasks/{subTaskId}/files?prefix=&cursor=&limit=）。
 *  Spike 实证①：subTaskId 调任务端点 /v1/tasks/{id}/files 返回 404，子任务文件必须走本专用端点；
 *  参数语义与任务端点一致（prefix 相对空间根 shared/subtasks/<id>/、禁尾斜杠），响应 {items,nextCursor}。 */
export async function listSubTaskFilesPage(opts: {
  baseUrl: string;
  accessToken: string;
  subTaskId: string;
  prefix?: string;
  cursor?: string;
  limit?: number;
}): Promise<TaskFilePage> {
  const params = new URLSearchParams();
  if (opts.prefix) params.set('prefix', opts.prefix.replace(/\/+$/, ''));
  if (opts.cursor) params.set('cursor', opts.cursor);
  params.set('limit', String(Math.min(Math.max(opts.limit ?? 100, 1), 100)));
  const out = await taskApiRequest({
    method: 'GET',
    baseUrl: opts.baseUrl,
    accessToken: opts.accessToken,
    path: '/v1/sub-tasks/' + encodeURIComponent(opts.subTaskId) + '/files?' + params.toString(),
  });
  assertOk(out, '查询子任务文件列表');
  const items: unknown[] = Array.isArray(out.json.items) ? (out.json.items as unknown[]) : [];
  return {
    items: (items as Array<Record<string, unknown>>).map(f => ({
      fileRef: String(f.fileRef ?? ''),
      name: String(f.name ?? ''),
      size: Number(f.size ?? 0),
      lastModified: String(f.lastModified ?? ''),
    })).filter(f => f.fileRef),
    nextCursor: out.json.nextCursor ? String(out.json.nextCursor) : null,
  };
}

/** 读取子任务文件原始字节（GET /v1/sub-tasks/{subTaskId}/files/content?fileRef=，Spike 实证①端点）。
 *  与 readTaskFileBytes 同范式：全程内存流转，不落盘、不日志字节内容与凭证；
 *  contentType 取上游响应头（可能为空，调用方魔数嗅底）。maxBytes 缺省 8MiB，下载/打包传 20MiB。 */
export async function readSubTaskFileBytes(opts: {
  baseUrl: string;
  accessToken: string;
  subTaskId: string;
  fileRef: string;
  maxBytes?: number;
}): Promise<{ bytes: Buffer; contentType: string }> {
  const base = opts.baseUrl.replace(/\/+$/, '');
  const url = base + '/v1/sub-tasks/' + encodeURIComponent(opts.subTaskId) +
    '/files/content?fileRef=' + encodeURIComponent(opts.fileRef);
  let res: Response;
  try {
    res = await fetch(url, {
      headers: { Authorization: 'Bearer ' + opts.accessToken, Accept: '*/*' },
      signal: AbortSignal.timeout(defaultTimeoutMs()),
    });
  } catch (e) {
    throw new AdapterError(`读取子任务附件失败：${(e as Error).message}`, acFetchErrorCode(e));
  }
  if (!res.ok) throw new AdapterError(`读取子任务附件返回 ${res.status}（fileRef=${opts.fileRef}）`, acHttpErrorCode(res.status));
  const bytes = Buffer.from(await res.arrayBuffer());
  const cap = opts.maxBytes ?? MAX_IMAGE_BYTES;
  if (bytes.byteLength > cap) {
    throw new AdapterError(`附件超过 ${Math.floor(cap / (1024 * 1024))}MiB 读取上限`);
  }
  return { bytes, contentType: res.headers.get('content-type') || '' };
}
