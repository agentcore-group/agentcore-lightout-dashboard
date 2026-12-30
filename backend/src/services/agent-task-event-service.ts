import { exec, query, queryOne } from '../db/pool';
import { config } from '../config';

/**
 * REQ-2026-1781：单兵任务 AG-UI 过程事件落库与读取（设计 docs/design/2026-12-28-req-2026-1781-solo-agent-transcript.md §2.2–§2.7）。
 *
 * 职责：
 * - AgentEventRecorder：接收 adapter 的 onEvent 回调（SSE 解析热路径，同步、只做内存缓冲），
 *   增量类事件按到达顺序合并成行，按阈值/结构事件驱动批量 flush（零定时器）；finalize 先于任务终态 UPDATE。
 * - 脱敏：每个待落库行在 flush 时整体过 redactEventPayload（键名规则 + 值模式规则 + 深度/体积护栏）。
 *   凭据只能在这里拦：库是持久态，日志与前端都不承担脱敏。
 * - 读取：listAgentTaskEvents（按 seq 升序，支持 after 增量）。
 * - 清理：sweepAgentTaskEvents（保留期，由事件轮询周期调用）。
 *
 * 纪律：落库失败只记日志（任务号 + 行数，不记事件内容）并丢弃该批，绝不向上抛到任务主流程。
 */

export interface AgentTaskEventDto {
  /** 任务内到达序号（1 起） */
  seq: number;
  /** AG-UI 事件类型；HD_OVERFLOW 为本功能合成行 */
  type: string;
  /** 脱敏后的原始事件对象；截断时为 { type, hdTruncated:true, preview } */
  payload: unknown;
  /** 单条事件是否因超限被截断（payload.hdTruncated） */
  truncated: boolean;
  receivedAt: string;
}

/** 合成事件类型：该任务有事件因行数上限被丢弃，payload 携 dropped/limit */
export const OVERFLOW_EVENT_TYPE = 'HD_OVERFLOW';

/** 增量类事件：与缓冲区末行同类型且同分组（messageId / toolCallId）时合并 */
const COALESCED_TYPES: ReadonlySet<string> = new Set(['TEXT_MESSAGE_CONTENT', 'THINKING_TEXT', 'TOOL_CALL_ARGS']);
/** 合并行 delta 累计上限（字符）：到达后同组另起一行，保证单行 payload 不至于过大 */
const MERGE_MAX_CHARS = 4096;
/** 缓冲区 flush 阈值：行数 / 字符数（任一到达即写出一批） */
const FLUSH_ROWS = 20;
const FLUSH_CHARS = 32768;
/** 单批 INSERT 行数上限（每行 4 个参数，远低于 PG 参数上限） */
const INSERT_CHUNK = 200;
/** 脱敏递归深度上限：更深的内容以占位文本替代（防深层嵌套/栈溢出） */
const REDACT_MAX_DEPTH = 12;
const REDACTED = '***';

/* ==================== 脱敏 ==================== */

/** 键名拆段后精确命中的敏感段（token 复数形态如 inputTokens 不命中，用量字段保持可读） */
const SENSITIVE_SEGMENTS: ReadonlySet<string> = new Set([
  'token', 'secret', 'password', 'passwd', 'authorization', 'credential', 'cookie',
  'pat', 'ak', 'sk', 'apikey', 'accesskey', 'privatekey', 'sessionid',
  'refreshtoken', 'accesstoken', 'idtoken', 'bearertoken',
]);
/** 与后一段 key/token 组合成敏感键名的前缀段（x-api-key / accessKeyId / PRIVATE-TOKEN …） */
const SENSITIVE_PAIR_HEADS: ReadonlySet<string> = new Set(['api', 'access', 'private', 'secret', 'auth', 'bearer', 'refresh', 'id']);

/** 键名按下划线 / 连字符 / 驼峰边界拆段并小写 */
function segmentsOf(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map(s => s.toLowerCase());
}

/** 键名是否敏感（导出供单测；规则见设计 §2.5 第 1 条） */
export function isSensitiveKey(key: string): boolean {
  const segs = segmentsOf(String(key));
  for (let i = 0; i < segs.length; i++) {
    if (SENSITIVE_SEGMENTS.has(segs[i])) return true;
    if (SENSITIVE_PAIR_HEADS.has(segs[i]) && (segs[i + 1] === 'key' || segs[i + 1] === 'token')) return true;
  }
  return false;
}

/** 值模式规则（对所有字符串值生效；命中部分替换为 ***，已是 *** 的不重复处理以保证幂等） */
const VALUE_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '-----BEGIN PRIVATE KEY-----（已脱敏）'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/g, 'Bearer ***'],
  [/\bBasic\s+[A-Za-z0-9+/=]{8,}/g, 'Basic ***'],
  [/\bLTAI[A-Za-z0-9]{8,}/g, 'LTAI***'],
  [/\bglpat-[A-Za-z0-9_-]{16,}/g, 'glpat-***'],
  [/\bgh[pousr]_[A-Za-z0-9]{16,}/g, 'gh***'],
  // URL 查询串与非完整 JSON 片段（增量参数）里的 key=value / "key":"value" 形态；值遇分隔符即止。
  // 值的起始引号单独成组并原样回填，否则替换会把 "key":"v" 的引号吃掉变成坏 JSON
  [/(["']?\b(?:access[-_]?token|refresh[-_]?token|id[-_]?token|private[-_]?token|auth[-_]?token|api[-_]?key|secret[-_]?key|token|secret|password|passwd|signature|sig|ak|sk)\b["']?\s*[=:]\s*)(["']?)(?!\*\*\*)[^\s"'<>,;)\]}&]{3,}/gi, '$1$2***'],
];

/** 字符串值脱敏（导出供单测）：完整 JSON 字符串直接解析后按键名规则递归脱敏（键名任意形态都能拦），
 *  其余文本走值模式规则（增量参数片段不是完整 JSON，只能靠模式） */
export function redactString(input: string): string {
  const s = String(input);
  const t = s.trim();
  if (t.length >= 2 && (t[0] === '{' || t[0] === '[')) {
    try {
      const parsed = JSON.parse(t) as unknown;
      if (parsed && typeof parsed === 'object') return JSON.stringify(redactUnknown(parsed, 0, new WeakSet()));
    } catch { /* 非完整 JSON → 值模式规则 */ }
  }
  let out = s;
  for (const [re, rep] of VALUE_RULES) out = out.replace(re, rep as string);
  return out;
}

/** 脱敏前的字符串长度护栏：超长字符串先裁剪（最终体积以 redactEventPayload 的 JSON 长度判定为准） */
const STRING_PRECLIP = 200_000;

function redactUnknown(v: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (v == null || typeof v === 'number' || typeof v === 'boolean') return v;
  if (typeof v === 'string') {
    const s = v.length > STRING_PRECLIP ? v.slice(0, STRING_PRECLIP) + '…' : v;
    return redactString(s);
  }
  if (typeof v !== 'object') return String(v);
  if (depth > REDACT_MAX_DEPTH) return '[已省略：嵌套过深]';
  const obj = v as object;
  if (seen.has(obj)) return '[已省略：循环引用]';
  seen.add(obj);
  let out: unknown;
  if (Array.isArray(v)) {
    out = v.map(x => redactUnknown(x, depth + 1, seen));
  } else {
    const o: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      o[k] = isSensitiveKey(k) ? REDACTED : redactUnknown(val, depth + 1, seen);
    }
    out = o;
  }
  seen.delete(obj);
  return out;
}

/** 单条事件脱敏 + 体积护栏（导出供单测）：超限只保留类型/分组键与 preview 前缀 */
export function redactEventPayload(ev: Record<string, unknown>, maxBytes = config.agentTaskEventMaxBytes): { payload: Record<string, unknown>; truncated: boolean } {
  const redacted = (ev && typeof ev === 'object' ? redactUnknown(ev, 0, new WeakSet()) : {}) as Record<string, unknown>;
  const json = JSON.stringify(redacted);
  if (json.length <= maxBytes) return { payload: redacted, truncated: false };
  const slim: Record<string, unknown> = { type: redacted.type, hdTruncated: true };
  if (redacted.messageId != null) slim.messageId = redacted.messageId;
  if (redacted.toolCallId != null) slim.toolCallId = redacted.toolCallId;
  slim.preview = json.slice(0, maxBytes);
  return { payload: slim, truncated: true };
}

/* ==================== 采集器 ==================== */

interface PendingRow {
  seq: number;
  type: string;
  /** 合并分组键：messageId / toolCallId（无则空串 = 仅按到达顺序相邻合并） */
  group: string;
  payload: Record<string, unknown>;
  /** 增量行累计 delta 字符数 */
  deltaChars: number;
}

interface PreparedRow { seq: number; type: string; payload: Record<string, unknown>; truncated: boolean }

export interface AgentEventRecorderOptions {
  enabled?: boolean;
  maxRows?: number;
  maxBytes?: number;
}

function groupKeyOf(ev: Record<string, unknown>): string {
  const id = ev.toolCallId ?? ev.messageId;
  return id == null ? '' : String(id);
}

function deltaOf(ev: Record<string, unknown>): string {
  return typeof ev.delta === 'string' ? ev.delta : ev.delta == null ? '' : String(ev.delta);
}

async function insertRows(taskId: number, rows: PreparedRow[]): Promise<void> {
  const values: unknown[] = [taskId];
  const placeholders: string[] = [];
  rows.forEach(r => {
    const b = values.length;
    values.push(r.seq, r.type, JSON.stringify(r.payload));
    placeholders.push(`($1,$${b + 1},$${b + 2},$${b + 3}::jsonb)`);
  });
  await exec(
    'INSERT INTO agent_task_event (task_id, seq, event_type, payload) VALUES ' + placeholders.join(',') + ' ON CONFLICT (task_id, seq) DO NOTHING',
    values);
}

/**
 * 过程事件采集器：一个任务一个实例，生命周期 = 一次 invokeAgentTask。
 * push 同步且只做内存缓冲（SSE 热路径）；flush 串行异步、失败即丢弃该批；finalize 全量落库后不再接收。
 */
export class AgentEventRecorder {
  private readonly taskId: number;
  private readonly enabled: boolean;
  private readonly maxRows: number;
  private readonly maxBytes: number;
  private buf: PendingRow[] = [];
  private bufChars = 0;
  private seq = 0;
  private dropped = 0;
  private chain: Promise<void> = Promise.resolve();
  private finalized = false;

  constructor(taskId: number, opts: AgentEventRecorderOptions = {}) {
    this.taskId = taskId;
    this.enabled = opts.enabled ?? config.agentTaskEventCapture;
    this.maxRows = opts.maxRows ?? config.agentTaskEventMaxRows;
    this.maxBytes = opts.maxBytes ?? config.agentTaskEventMaxBytes;
  }

  /** 事件到达（onEvent 回调入口）：增量类事件与末行合并，其余逐条成行；按阈值或结构事件触发 flush */
  push(ev: Record<string, unknown>): void {
    if (!this.enabled || this.finalized) return;
    const type = String((ev && ev.type) ?? '').slice(0, 64) || 'UNKNOWN';
    const coalesced = COALESCED_TYPES.has(type);
    const group = coalesced ? groupKeyOf(ev) : '';
    const delta = coalesced ? deltaOf(ev) : '';
    if (coalesced) {
      const last = this.buf[this.buf.length - 1];
      // 同类型同分组的相邻增量合并（截断在 flush 时才判定，缓冲行恒可追加）
      if (last && last.type === type && last.group === group && last.deltaChars < MERGE_MAX_CHARS) {
        last.payload.delta = String(last.payload.delta ?? '') + delta;
        last.payload.hdMerged = Number(last.payload.hdMerged ?? 1) + 1;
        last.deltaChars += delta.length;
        this.bufChars += delta.length;
        if (this.buf.length >= FLUSH_ROWS || this.bufChars >= FLUSH_CHARS) void this.flush();
        return;
      }
    }
    if (this.seq >= this.maxRows) {
      this.dropped++;
      return;
    }
    this.seq += 1;
    const payload: Record<string, unknown> = coalesced ? { ...ev, delta, hdMerged: 1 } : { ...ev };
    this.buf.push({ seq: this.seq, type, group, payload, deltaChars: delta.length });
    this.bufChars += delta.length + type.length + group.length + 32;
    // 结构事件到达即写出（长耗时工具调用在 TOOL_CALL_START 落库后立即可见）；增量行按阈值写出
    if (!coalesced || this.buf.length >= FLUSH_ROWS || this.bufChars >= FLUSH_CHARS) void this.flush();
  }

  /** 写出当前缓冲（串行；失败整批丢弃并记日志，不向上抛） */
  flush(): Promise<void> {
    if (!this.buf.length) return this.chain;
    const rows = this.buf;
    this.buf = [];
    this.bufChars = 0;
    this.chain = this.chain.then(async () => {
      const prepared: PreparedRow[] = rows.map(r => {
        const { payload, truncated } = redactEventPayload(r.payload, this.maxBytes);
        return { seq: r.seq, type: r.type, payload, truncated };
      });
      for (let i = 0; i < prepared.length; i += INSERT_CHUNK) {
        await insertRows(this.taskId, prepared.slice(i, i + INSERT_CHUNK));
      }
    }).catch(e => {
      console.error(`[agent-task-event] 任务 ${this.taskId} 过程事件落库失败，丢弃 ${rows.length} 行：${e instanceof Error ? e.message : String(e)}`);
    });
    return this.chain;
  }

  /** 任务结束（成功/失败/超时/取消）：写出剩余缓冲 + 丢弃计数行；此后 push 不再接收 */
  async finalize(): Promise<void> {
    if (!this.enabled) return;
    this.finalized = true;
    await this.flush();
    if (this.dropped > 0) {
      const payload: Record<string, unknown> = { type: OVERFLOW_EVENT_TYPE, dropped: this.dropped, limit: this.maxRows };
      await insertRows(this.taskId, [{ seq: this.seq + 1, type: OVERFLOW_EVENT_TYPE, payload, truncated: false }])
        .catch(e => console.error(`[agent-task-event] 任务 ${this.taskId} 溢出计数行落库失败：${e instanceof Error ? e.message : String(e)}`));
    }
  }

  /** 观测用：当前缓冲行数 / 累计行号 / 丢弃计数（隔离测试断言） */
  stats(): { buffered: number; seq: number; dropped: number } {
    return { buffered: this.buf.length, seq: this.seq, dropped: this.dropped };
  }
}

/* ==================== 读取与清理 ==================== */

interface EventRow { seq: number; event_type: string; payload: unknown; received_at: Date | string }

/** 事件接口存在性校验用的轻量读取：只取状态列，不读 prompt / result_text 大文本；任务不存在返回 null */
export async function findAgentTaskStatus(taskId: number): Promise<string | null> {
  const row = await queryOne<{ status: string }>('SELECT status FROM agent_task WHERE id = $1', [taskId]);
  return row ? row.status : null;
}

/** 任务过程事件（按 seq 升序；afterSeq 只取其后的事件，供弹窗增量拉取）。
 *  truncated = 存在 HD_OVERFLOW 行（有事件因行数上限被丢弃，具体数量在该行 payload.dropped） */
export async function listAgentTaskEvents(taskId: number, opts: { afterSeq?: number } = {}): Promise<{ events: AgentTaskEventDto[]; truncated: boolean }> {
  const where = ['task_id = $1'];
  const params: unknown[] = [taskId];
  if (opts.afterSeq != null) {
    params.push(opts.afterSeq);
    where.push(`seq > $${params.length}`);
  }
  const rows = await query<EventRow>(
    'SELECT seq, event_type, payload, received_at FROM agent_task_event WHERE ' + where.join(' AND ') + ' ORDER BY seq ASC', params);
  let truncated = false;
  const events = rows.map(r => {
    if (r.event_type === OVERFLOW_EVENT_TYPE) truncated = true;
    const payload = (r.payload == null ? {} : r.payload) as Record<string, unknown>;
    return {
      seq: Number(r.seq),
      type: r.event_type,
      payload,
      truncated: payload.hdTruncated === true,
      receivedAt: new Date(r.received_at).toISOString(),
    };
  });
  return { events, truncated };
}

/** 保留期清理：删除 received_at 早于保留期的行；保留天数 ≤ 0（显式 0）= 不清理。返回删除行数 */
export async function sweepAgentTaskEvents(): Promise<number> {
  const days = config.agentTaskEventRetentionDays;
  if (days <= 0) return 0;
  return exec('DELETE FROM agent_task_event WHERE received_at < NOW() - make_interval(days => $1)', [days]);
}
