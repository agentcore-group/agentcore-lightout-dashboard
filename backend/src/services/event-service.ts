/**
 * REQ-2026-1743 P1-C：全局事件流读服务（routes/events.ts 跳层直查 db/pool 收敛，precheck §7.2）。
 * additive 服务函数：SQL/排序/limit/DTO 映射与改前路由内联逐字一致（feed 语义零变化）；
 * 路由改调用本服务，不再直接 import db/pool（跳层访问收敛）。
 */
import { exec, query, queryOne } from '../db/pool';

export interface GlobalEventDto {
  source: string;
  type: string;
  refKey: string;
  title: string;
  status: string | null;
  buildNo: number | null;
  durationMs: number | null;
  occurredAt: string | null;
  receivedAt: string | null;
}

/** 全局事件流（最新在前）：limit 由路由侧 clamp（1..200 缺省 50），本函数按传入值执行。 */
export async function listGlobalEvents(limit: number): Promise<GlobalEventDto[]> {
  const rows = await query<Record<string, unknown>>(
    'SELECT source, event_type, ref_key, title, status, build_no, duration_ms, occurred_at, created_at ' +
    'FROM event_log ORDER BY occurred_at DESC, id DESC LIMIT $1', [limit]);
  return rows.map(r => ({
    source: String(r.source),
    type: String(r.event_type),
    refKey: String(r.ref_key),
    title: String(r.title),
    status: r.status ? String(r.status) : null,
    buildNo: r.build_no == null ? null : Number(r.build_no),
    durationMs: r.duration_ms == null ? null : Number(r.duration_ms),
    occurredAt: r.occurred_at ? new Date(r.occurred_at as string).toISOString() : null,
    receivedAt: r.created_at ? new Date(r.created_at as string).toISOString() : null,
  }));
}
export interface IncomingEvent {
  source: 'gitlab' | 'jenkins' | 'jira' | 'agentcore' | 'yunxiao' | 'flow' | 'mcp-host';
  eventType: 'push' | 'build' | 'issue_status' | 'task' | 'discover' | 'mcp_setup' | 'prompt_edit' | 'lifecycle';
  refKey: string;
  title: string;
  status: string | null;
  buildNo: number | null;
  durationMs: number | null;
  payload: unknown;
  occurredAt: Date;
}

/** 事件落库（幂等：uniq_event 兜底；Jenkins 同一构建号 running→final 走 UPDATE） */
export async function recordEvent(e: IncomingEvent): Promise<void> {
  if (e.eventType === 'build' && e.buildNo != null) {
    const prev = await queryOne<{ id: number; status: string | null }>(
      'SELECT id, status FROM event_log WHERE source=$1 AND ref_key=$2 AND event_type=$3 AND build_no=$4 LIMIT 1',
      [e.source, e.refKey, e.eventType, e.buildNo]);
    if (prev) {
      if (prev.status === 'running' && e.status && e.status !== 'running') {
        await exec(
          'UPDATE event_log SET status=$1, duration_ms=$2, title=$3, payload=$4::jsonb, occurred_at=$5 WHERE id=$6',
          [e.status, e.durationMs, e.title, JSON.stringify(e.payload), e.occurredAt, prev.id]);
      }
      return; // 已有 final 记录：跳过
    }
    await exec(
      'INSERT INTO event_log (source, event_type, ref_key, title, status, build_no, duration_ms, payload, occurred_at) ' +
      'VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9) ' +
      'ON CONFLICT (source, ref_key, event_type, build_no, occurred_at) DO NOTHING',
      [e.source, e.eventType, e.refKey, e.title, e.status, e.buildNo, e.durationMs, JSON.stringify(e.payload), e.occurredAt]);
    return;
  }
  // push / issue_status：build_no 用 0 占位，配合 uniq (source, ref_key, event_type, build_no, occurred_at) 防重；
  // status 对 GitLab push 为 NULL，对 Jira 状态变更存新状态名
  await exec(
    'INSERT INTO event_log (source, event_type, ref_key, title, status, build_no, duration_ms, payload, occurred_at) ' +
    'VALUES ($1,$2,$3,$4,$5,0,NULL,$6::jsonb,$7) ' +
    'ON CONFLICT (source, ref_key, event_type, build_no, occurred_at) DO NOTHING',
    [e.source, e.eventType, e.refKey, e.title, e.status, JSON.stringify(e.payload), e.occurredAt]);
}
