// REQ-2026-1779：team-task 状态请求与后台停滞诊断的分段 Trace（设计 docs/design/2026-12-27-req-2026-1779-team-task-stall-decouple.md §4）。
// 结构化单行 JSON 落 stdout（容器日志可检索）：按 requestId / taskId / round（执行 attempt）关联；
// channel='status' 同步状态链路 与 channel='diagnosis' 异步后台诊断链路显式区分。
// 脱敏纪律（AC7 红线）：只记录白名单字段——耗时/页数/条数/状态/错误码/布尔标记；
// 绝不记录 token、密钥、Authorization、消息正文、上游响应体。错误只取 AdapterError.code 或错误名，
// 不取 message（上游错误消息可能夹带响应正文片段）。emit 前再做一次键名防御过滤。
// HD_TEAM_TASK_TRACE=0 → 关闭落盘（回退档；采集器仍可构造，零输出）。

import { randomBytes } from 'node:crypto';
import { AdapterError } from '../domain/ports';

export type TraceChannel = 'status' | 'diagnosis' | 'efficiency-al';

/** 分段记录：seg=段名；ms=耗时（整数）；ok=段结局；code=错误分类码（仅 AdapterError.code/错误名）；
 *  其余为白名单标量标记（页数/条数/超时/取消/去重等）。禁止嵌套对象/数组（防正文夹带）。 */
export interface TraceSegment {
  seg: string;
  ms: number;
  ok: boolean;
  code?: string;
  [mark: string]: string | number | boolean | undefined;
}

export interface TeamTaskTraceRecord {
  ts: string;
  kind: 'team-task-trace';
  channel: TraceChannel;
  requestId: string;
  taskId: string;
  requirementId: number | null;
  /** 执行轮次（requirement_execution.attempt / 队列 attempt）；未知 null */
  round: number | null;
  totalMs: number;
  ok: boolean;
  code?: string;
  segments: TraceSegment[];
}

/** 防御过滤：键名命中敏感词一律丢弃（双保险；正常路径根本不写入这些键） */
const SENSITIVE_KEY = /token|secret|password|authorization|credential|body|content|message|payload/i;
function sanitizeSegment(seg: TraceSegment): TraceSegment {
  const out: TraceSegment = { seg: String(seg.seg).slice(0, 64), ms: Math.max(0, Math.round(seg.ms)), ok: !!seg.ok };
  if (seg.code) out.code = String(seg.code).slice(0, 64);
  for (const [k, v] of Object.entries(seg)) {
    if (k === 'seg' || k === 'ms' || k === 'ok' || k === 'code') continue;
    if (SENSITIVE_KEY.test(k)) continue;
    if (typeof v === 'string') out[k] = v.slice(0, 128);
    else if (typeof v === 'number' || typeof v === 'boolean') out[k] = v;
  }
  return out;
}

/** 错误 → 分类码（绝不取 message）：AdapterError.code 优先，其余取错误名 */
export function traceErrorCode(e: unknown): string {
  if (e instanceof AdapterError && e.code) return e.code;
  return String((e as Error)?.name ?? 'Error').slice(0, 64);
}

export function newTraceId(prefix: 'tt' | 'dg' | 'al'): string {
  return prefix + '-' + randomBytes(8).toString('hex');
}

type TraceSink = (record: TeamTaskTraceRecord) => void;
/** 缺省 sink：单行 JSON 落 stdout（pino 容器日志同通道可检索） */
const defaultSink: TraceSink = record => { console.log(JSON.stringify(record)); };
var sink: TraceSink = defaultSink;

/** 隔离测试钩子：替换落盘 sink（捕获记录断言）；传 null 恢复缺省 */
export function setTeamTaskTraceSink(fn: TraceSink | null): void {
  sink = fn ?? defaultSink;
}

function traceEnabled(): boolean { return process.env.HD_TEAM_TASK_TRACE !== '0'; }

/** 分段 Trace 采集器：一次状态请求 / 一次后台诊断各一个实例。
 *  seg(name, fn) 包装异步段（计时 + 结局 + 错误码）；mark(name, extra) 记录点状标记（去重/取消/缓存命中等）。
 *  finish(ok, code) 恰一次落盘（重复调用忽略）；totalMs=采集器创建至 finish 的墙钟。 */
export class TeamTaskTrace {
  readonly channel: TraceChannel;
  readonly requestId: string;
  taskId: string;
  requirementId: number | null;
  round: number | null;
  private readonly startedAt = Date.now();
  private readonly segments: TraceSegment[] = [];
  private finished = false;

  constructor(init: { channel: TraceChannel; requestId?: string; taskId?: string; requirementId?: number | null; round?: number | null }) {
    this.channel = init.channel;
    this.requestId = init.requestId ?? newTraceId(init.channel === 'status' ? 'tt' : init.channel === 'efficiency-al' ? 'al' : 'dg');
    this.taskId = init.taskId ?? '';
    this.requirementId = init.requirementId ?? null;
    this.round = init.round ?? null;
  }

  /** 异步段包装：成功 ok=true；失败 ok=false + code（错误原样上抛，不吞） */
  async seg<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const t0 = Date.now();
    try {
      const r = await fn();
      this.segments.push(sanitizeSegment({ seg: name, ms: Date.now() - t0, ok: true }));
      return r;
    } catch (e) {
      this.segments.push(sanitizeSegment({ seg: name, ms: Date.now() - t0, ok: false, code: traceErrorCode(e) }));
      throw e;
    }
  }

  /** 点状标记（ms=0）：去重/取消/缓存命中/页数等；extra 仅标量白名单 */
  mark(name: string, extra?: Record<string, string | number | boolean>): void {
    this.segments.push(sanitizeSegment({ seg: name, ms: 0, ok: true, ...(extra ?? {}) }));
  }

  /** 带耗时的标记段（同步段或已测得耗时的外部段） */
  markTimed(name: string, ms: number, ok: boolean, extra?: Record<string, string | number | boolean>): void {
    this.segments.push(sanitizeSegment({ seg: name, ms, ok, ...(extra ?? {}) }));
  }

  finish(ok: boolean, code?: string): void {
    if (this.finished) return;
    this.finished = true;
    if (!traceEnabled()) return;
    const record: TeamTaskTraceRecord = {
      ts: new Date().toISOString(),
      kind: 'team-task-trace',
      channel: this.channel,
      requestId: this.requestId,
      taskId: this.taskId,
      requirementId: this.requirementId,
      round: this.round,
      totalMs: Date.now() - this.startedAt,
      ok,
      ...(code ? { code: String(code).slice(0, 64) } : {}),
      segments: this.segments,
    };
    try { sink(record); } catch { /* Trace 落盘失败绝不影响业务 */ }
  }
}