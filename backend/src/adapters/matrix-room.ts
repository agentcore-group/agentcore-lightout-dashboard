import { randomUUID } from 'node:crypto';
import { AdapterError } from '../domain/ports';

/**
 * Matrix 任务室消息（REQ-2026-1473）：Client-Server API 读/写通道。
 * homeserver = Matrix homeserver 基址本身（**不含 /agentteams-app**，区别于 AgentTeams App API）。
 * 读通道：GET /_matrix/client/v3/rooms/{roomId}/messages?dir=b（指南 §3.2，at-cli team messages 同源）；
 * 写通道：PUT /_matrix/client/v3/rooms/{roomId}/send/m.room.message/{txnId}（Matrix v3 标准端点，
 *   仓库无先例——设计 §1.6 论证链 + 401/403/超时兜底 + QA E2E 实证关卡）。
 * 凭证仅内存流转，绝不落日志/响应；消息体与事件零凭证。适配器零状态写、零 DB。
 */

const TIMEOUT_MS = 30000;

/** 任务室消息条目（仅取 m.room.message；ts 由 origin_server_ts(ms) 转 ISO UTC） */
export interface RoomMessage {
  eventId: string;
  sender: string;           // 发送者 MXID
  body: string;             // content.body（m.text/m.notice 等文本型消息均返回原文，利于展示 agent 状态轨迹；仅无字符串 body 的消息类型回落空串）
  msgtype: string;          // content.msgtype
  ts: string;               // ISO UTC（origin_server_ts 缺失则空串）
  mentionUserIds: string[]; // content['m.mentions'].user_ids（无则 []）
}

/** CS API 请求（Bearer + 30s 超时 + 中文 AdapterError，范式同 agentteams-task.taskApiRequest） */
async function matrixRequest(opts: {
  method: string;
  homeserver: string;
  accessToken: string;
  path: string;
  jsonBody?: unknown;
  /** 超时预算覆盖（additive；缺省 TIMEOUT_MS，既有读写通道行为与超时文案逐字不变） */
  timeoutMs?: number;
  /** REQ-2026-1779（additive）：外部取消信号（后台诊断总预算耗尽时中止在途翻页）；
   *  与自身超时信号合并（AbortSignal.any），缺省行为逐字不变 */
  signal?: AbortSignal;
}): Promise<{ status: number; json: Record<string, unknown>; text: string }> {
  const base = opts.homeserver.replace(/\/+$/, '');
  const hasBody = opts.jsonBody !== undefined;
  const timeoutMs = opts.timeoutMs ?? TIMEOUT_MS;
  let res: Response;
  try {
    res = await fetch(base + opts.path, {
      method: opts.method,
      headers: {
        Authorization: `Bearer ${opts.accessToken}`,
        Accept: 'application/json',
        ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
      },
      body: hasBody ? JSON.stringify(opts.jsonBody) : undefined,
      signal: opts.signal ? AbortSignal.any([AbortSignal.timeout(timeoutMs), opts.signal]) : AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    // REQ-2026-1779：外部取消（诊断总预算）与自身超时区分——文案新增取消分支，既有超时/网络文案逐字不变；
    // 错误码 additive（MX_CANCELLED/MX_TIMEOUT/MX_NETWORK），供后台诊断 Trace 与失败分类消费
    if (opts.signal?.aborted && (e as Error).name !== 'TimeoutError') {
      throw new AdapterError('Matrix 任务室消息读取已取消（诊断总预算耗尽）', 'MX_CANCELLED');
    }
    const reason = (e as Error).name === 'TimeoutError'
      ? `Matrix 任务室消息接口连接超时（${timeoutMs}ms）`
      : `无法连接 Matrix 任务室消息接口：${(e as Error).message}`;
    throw new AdapterError(reason, (e as Error).name === 'TimeoutError' ? 'MX_TIMEOUT' : 'MX_NETWORK');
  }
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try { json = text ? (JSON.parse(text) as Record<string, unknown>) : {}; } catch { /* 非 JSON 保留原文 */ }
  return { status: res.status, json, text };
}

/** 非 2xx → 用户可见中文 AdapterError（全局映射 422）。401=凭证失效；403=不在任务室/无权限（读/写文案区分） */
function assertMatrixOk(
  out: { status: number; json: Record<string, unknown>; text: string },
  action: '读取' | '发送', forbiddenMsg: string,
): void {
  if (out.status >= 200 && out.status < 300) return;
  if (out.status === 401) {
    throw new AdapterError('Agent 团队登录凭证已失效：请重新导入团队以刷新 SSO 凭证');
  }
  if (out.status === 403) {
    throw new AdapterError(forbiddenMsg);
  }
  const errcode = typeof out.json.errcode === 'string' ? out.json.errcode : '';
  const msg = typeof out.json.error === 'string' ? out.json.error
    : typeof out.json.message === 'string' ? out.json.message : '';
  const detail = msg || out.text.slice(0, 200);
  throw new AdapterError(`Matrix 任务室消息${action}失败（${out.status}${errcode ? ' ' + errcode : ''}）：${detail}`);
}

/** 读任务室最近消息（dir=b 最新优先；过滤 m.room.message；nextCursor=响应 end 供翻页）。
 *  调用方 best-effort 捕获：读取失败不阻塞阻塞详情原因展示与信息提交。 */
export async function readRoomMessages(opts: {
  homeserver: string; accessToken: string; roomId: string; limit?: number; from?: string;
  /** REQ-2026-1779（additive）：单页超时预算覆盖（缺省 TIMEOUT_MS 逐字不变）；后台诊断按剩余总预算分级 */
  timeoutMs?: number;
  /** REQ-2026-1779（additive）：外部取消信号（诊断总预算耗尽中止在途页）；缺省行为逐字不变 */
  signal?: AbortSignal;
}): Promise<{ events: RoomMessage[]; nextCursor: string | null }> {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 100);
  const params = new URLSearchParams({ dir: 'b', limit: String(limit) });
  if (opts.from) params.set('from', opts.from);
  const path = `/_matrix/client/v3/rooms/${encodeURIComponent(opts.roomId)}/messages?${params.toString()}`;
  const out = await matrixRequest({
    method: 'GET', homeserver: opts.homeserver, accessToken: opts.accessToken, path,
    timeoutMs: opts.timeoutMs, signal: opts.signal,
  });
  assertMatrixOk(out, '读取', '无法读取任务室消息：当前团队账号不在任务室内或无读取权限（请联系管理员确认任务室成员）');
  const chunk: unknown[] = Array.isArray(out.json.chunk) ? (out.json.chunk as unknown[]) : [];
  const events: RoomMessage[] = [];
  for (const item of chunk) {
    if (!item || typeof item !== 'object') continue;
    const e = item as Record<string, unknown>;
    if (e.type !== 'm.room.message') continue;
    const content = (e.content && typeof e.content === 'object' ? e.content : {}) as Record<string, unknown>;
    const mentions = (content['m.mentions'] && typeof content['m.mentions'] === 'object'
      ? content['m.mentions'] : {}) as Record<string, unknown>;
    const tsMs = typeof e.origin_server_ts === 'number' ? e.origin_server_ts : null;
    events.push({
      eventId: String(e.event_id ?? ''),
      sender: String(e.sender ?? ''),
      body: typeof content.body === 'string' ? content.body : '',
      msgtype: typeof content.msgtype === 'string' ? content.msgtype : '',
      ts: tsMs !== null ? new Date(tsMs).toISOString() : '',
      mentionUserIds: Array.isArray(mentions.user_ids)
        ? (mentions.user_ids as unknown[]).filter((x): x is string => typeof x === 'string') : [],
    });
  }
  return { events, nextCursor: typeof out.json.end === 'string' ? out.json.end : null };
}

/** 向任务室发送文本消息（m.room.message / m.text）。txnId 客户端生成、同 access token 内唯一，
 *  服务端幂等去重（网络重试同 txnId 不产生重复消息）；每条补充信息是独立消息，服务层每次生成新 txnId。
 *  m.mentions.user_ids 唤醒群聊 TL（指南坑表硬约束）。返回 Matrix eventId。 */
export async function sendRoomMessage(opts: {
  homeserver: string; accessToken: string; roomId: string; body: string;
  mentionUserIds?: string[]; txnId?: string;
}): Promise<{ eventId: string }> {
  const txnId = opts.txnId || randomUUID();
  const path = `/_matrix/client/v3/rooms/${encodeURIComponent(opts.roomId)}/send/m.room.message/${encodeURIComponent(txnId)}`;
  const content: Record<string, unknown> = {
    msgtype: 'm.text',
    body: opts.body,
    'm.mentions': { user_ids: opts.mentionUserIds ?? [] },
  };
  const out = await matrixRequest({ method: 'PUT', homeserver: opts.homeserver, accessToken: opts.accessToken, path, jsonBody: content });
  assertMatrixOk(out, '发送', '无法发送补充信息：当前团队人类账号不在任务室内或无发言权限（请联系管理员确认任务室成员）');
  return { eventId: String(out.json.event_id ?? '') };
}

/** CS API GET 原样响应（《mcp-host-in-dashboard》D5：agent-review TS 化要与 Python 版逐字段对齐，需要房间消息 / 成员的
 *  上游原始 JSON，readRoomMessages 只保留 m.room.message 且裁剪字段）。additive 只读：传输沿用 matrixRequest；
 *  返回 {status, json, text}，状态码由调用方判定（Python 版对 ≥400 自行拼接文案，非 JSON 响应回 {raw}）。 */
export async function matrixGetRaw(opts: {
  homeserver: string;
  accessToken: string;
  /** 完整路径（含 query），如 /_matrix/client/v3/rooms/{roomId}/joined_members */
  path: string;
  /** 超时预算覆盖；缺省与读写通道相同的 30s */
  timeoutMs?: number;
}): Promise<{ status: number; json: Record<string, unknown>; text: string }> {
  return matrixRequest({ method: 'GET', homeserver: opts.homeserver, accessToken: opts.accessToken, path: opts.path, timeoutMs: opts.timeoutMs });
}