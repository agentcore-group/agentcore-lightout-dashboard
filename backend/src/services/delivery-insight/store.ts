// REQ-2026-1661：交付概览 + Token 概览——只读数据加载层（恒定 SQL、零写入零 DDL、零远程调用）。
// 设计契约 §2.5：数据量有界（窗口 ≤366 天、项目级），批量 ANY 查询无 N+1；
// 观测缓存经 requirement-service 只读读取器消费（不直接 import 内存 Map，防模块环，queue-observation 先例）。

import { query, queryOne } from '../../db/pool';
import { INFLIGHT_STATUSES, readTeamTaskObservation } from '../requirement-service';
import type {
  BlockedItem, CompletedReqRow, EventRow, ExecRow, LeaseRow, ProjectTeamRow,
  QueueRow, ReqInfoRow, RoundRow, WindowDataset, WindowTeamRow,
} from './rows';
import {
  SQL_ACTIVE_LEASES, SQL_BLOCKED_QUEUE, SQL_COMPLETED, SQL_EVENTS_BY_REQS, SQL_EXECS_BY_REQS,
  SQL_FINISHED_EXECS, SQL_INFLIGHT, SQL_LEASES_BY_REQS, SQL_PROJECT_TEAMS, SQL_QUEUE_BY_REQS,
  SQL_REQS_BY_IDS, SQL_ROUNDS_BY_REQS, SQL_WINDOW_TEAMS, CONSUMED_EVENT_TYPES,
} from './sql';
import { computeRequirementFacts } from './metrics';

function groupBy<T>(rows: T[], keyOf: (row: T) => number): Map<number, T[]> {
  const out = new Map<number, T[]>();
  for (const r of rows) {
    const k = keyOf(r);
    const list = out.get(k) ?? [];
    list.push(r);
    out.set(k, list);
  }
  return out;
}

/** REQ-2026-1661 返修 D1（QA 首测）：pg 驱动 timestamptz 返回 JS Date 对象，而 rows.ts 契约与
 *  下游日键/DTO 回显假设 ISO 字符串。加载层统一归一：仅转换 Date 值属性 → toISOString()，
 *  其余字段（string/number/JSONB）原样保留。导出供 node:test 以「pg Date 对象行」黄金用例覆盖。
 *  差异说明：delivery-overview 路径全程 Date.parse（对 Date 经 ToString 强转可解析）故首测正常；
 *  token-insight 日键曾对原始行字段 .slice → TypeError 500。现双层防御：本归一 + metrics.utcDayKey。 */
export function normalizeRowDates<T>(row: T): T {
  if (row == null || typeof row !== 'object') return row;
  const out: Record<string, unknown> = { ...(row as Record<string, unknown>) };
  for (const k of Object.keys(out)) {
    const v = out[k];
    if (v instanceof Date) out[k] = v.toISOString();
  }
  return out as T;
}

/** 窗口数据集加载（current/prev 同构；team 过滤在 winning 归属后应用——需求级样本全局只计一次）。
 *  needFinishedExecs=false 时跳过窗口执行查询（delivery-overview 不消费执行级趋势）。 */
export async function loadWindowDataset(
  projectId: number, since: Date, until: Date, team: string | undefined,
  opts: { needFinishedExecs: boolean }, now: Date,
): Promise<WindowDataset> {
  const completedAll = (await query<CompletedReqRow>(SQL_COMPLETED, [projectId, since, until])).map(normalizeRowDates);
  const ids = completedAll.map(r => Number(r.id));
  let execsByReq = new Map<number, ExecRow[]>();
  let roundsByReq = new Map<number, RoundRow[]>();
  let eventsByReq = new Map<number, EventRow[]>();
  let queueByReq = new Map<number, QueueRow>();
  let leasesByReq = new Map<number, LeaseRow[]>();
  if (ids.length) {
    const [execs, rounds, events, queues, leases] = await Promise.all([
      query<ExecRow>(SQL_EXECS_BY_REQS, [ids]).then(rows => rows.map(normalizeRowDates)),
      query<RoundRow>(SQL_ROUNDS_BY_REQS, [ids]).then(rows => rows.map(normalizeRowDates)),
      query<EventRow>(SQL_EVENTS_BY_REQS, [ids, [...CONSUMED_EVENT_TYPES]]).then(rows => rows.map(normalizeRowDates)),
      query<QueueRow>(SQL_QUEUE_BY_REQS, [ids]).then(rows => rows.map(normalizeRowDates)),
      query<LeaseRow>(SQL_LEASES_BY_REQS, [ids]).then(rows => rows.map(normalizeRowDates)),
    ]);
    execsByReq = groupBy(execs, r => Number(r.requirement_id));
    roundsByReq = groupBy(rounds, r => Number(r.requirement_id));
    eventsByReq = groupBy(events, r => Number(r.requirement_id));
    for (const q of queues) queueByReq.set(Number(q.requirement_id), q);
    leasesByReq = groupBy(leases, r => Number(r.requirement_id));
  }
  // 派生事实先于团队过滤（winning 归属需要全量执行行）
  const factsAll = completedAll.map(req => computeRequirementFacts(
    req,
    execsByReq.get(Number(req.id)) ?? [],
    roundsByReq.get(Number(req.id)) ?? [],
    eventsByReq.get(Number(req.id)) ?? [],
    queueByReq.get(Number(req.id)),
    leasesByReq.get(Number(req.id)) ?? [],
    now,
  ));
  let completed = completedAll;
  let facts = factsAll;
  if (team) {
    const keep = new Set(factsAll.filter(f => f.winningTeam === team).map(f => f.requirementId));
    completed = completedAll.filter(r => keep.has(Number(r.id)));
    facts = factsAll.filter(f => keep.has(f.requirementId));
  }
  const finishedExecs = opts.needFinishedExecs
    ? (await query<ExecRow>(SQL_FINISHED_EXECS, [projectId, since, until, team ?? null])).map(normalizeRowDates)
    : [];
  return {
    since, until, completed, execsByReq, roundsByReq, eventsByReq, queueByReq, leasesByReq,
    finishedExecs, facts,
    excludedNoSent: completed.filter(r => r.sent_at == null).length,
  };
}

/** 项目导入团队（id 升序） */
export async function loadProjectTeams(projectId: number): Promise<ProjectTeamRow[]> {
  return await query<ProjectTeamRow>(SQL_PROJECT_TEAMS, [projectId]);
}

/** 窗口内执行团队 DISTINCT（teams 全集来源之一） */
export async function loadWindowTeams(projectId: number, since: Date, until: Date): Promise<WindowTeamRow[]> {
  return await query<WindowTeamRow>(SQL_WINDOW_TEAMS, [projectId, since, until]);
}

/** 需求基本信息批量（空集短路） */
export async function loadReqInfos(ids: number[]): Promise<Map<number, ReqInfoRow>> {
  const out = new Map<number, ReqInfoRow>();
  if (!ids.length) return out;
  const rows = await query<ReqInfoRow>(SQL_REQS_BY_IDS, [ids]);
  for (const r of rows) out.set(Number(r.id), r);
  return out;
}

/** 当前阻塞（§2.4-14 三源合并、按需求去重）+ 在途分母（G3 同口径）。
 *  观测经只读读取器（未注册/无观测 → null，不造数）；failed 持续时长以 updated_at 边沿近似。 */
export async function loadBlocked(projectId: number, now: Date): Promise<{ items: BlockedItem[]; inflight: number }> {
  const [queueRows, leaseRows, inflightRow] = await Promise.all([
    query<QueueRow>(SQL_BLOCKED_QUEUE, [projectId]).then(rows => rows.map(normalizeRowDates)),
    query<{ requirement_id: string; reason_snapshot: string; conflict_type: string; purpose: 'deploy' | 'verify'; registered_at: string; status: string; team_name: string | null }>(SQL_ACTIVE_LEASES, [projectId]).then(rows => rows.map(normalizeRowDates)),
    queryOne<{ inflight: number }>(SQL_INFLIGHT, [projectId, INFLIGHT_STATUSES]),
  ]);
  interface RawItem extends BlockedItem { sourceOrder: number }
  const raw: RawItem[] = [];
  for (const q of queueRows) {
    const teamKey = q.team_name || 'solo';
    const teamName = teamKey === 'solo' ? '单兵' : teamKey;
    if (q.status === 'sent' && q.team_task_id) {
      const obs = readTeamTaskObservation(q.team_task_id);
      if (obs?.status === 'blocked') {
        raw.push({
          requirementId: Number(q.requirement_id), teamKey, teamName,
          reason: obs.blockedReason, sinceMs: obs.blockedAt ?? now.getTime(),
          kind: 'observation', purpose: null, sourceOrder: 0,
        });
      }
    }
    if (q.status === 'failed') {
      raw.push({
        requirementId: Number(q.requirement_id), teamKey, teamName,
        reason: q.error, sinceMs: q.updated_at ? Date.parse(q.updated_at) : now.getTime(),
        kind: 'queue', purpose: null, sourceOrder: 2,
      });
    }
  }
  for (const lw of leaseRows) {
    const teamKey = lw.team_name || 'solo';
    raw.push({
      requirementId: Number(lw.requirement_id), teamKey,
      teamName: teamKey === 'solo' ? '单兵' : teamKey,
      reason: lw.reason_snapshot || null, sinceMs: Date.parse(lw.registered_at),
      kind: 'lease', purpose: lw.purpose, sourceOrder: 1,
    });
  }
  // 按需求去重：持续时长取最早起始；类别优先 lease（可操作指引）→ observation → queue；原因取首个非空
  const byReq = new Map<number, RawItem[]>();
  for (const item of raw) {
    const list = byReq.get(item.requirementId) ?? [];
    list.push(item);
    byReq.set(item.requirementId, list);
  }
  const items: BlockedItem[] = [];
  for (const list of byReq.values()) {
    list.sort((a, b) => a.sinceMs - b.sinceMs || a.sourceOrder - b.sourceOrder);
    const first = list[0];
    const lease = list.find(x => x.kind === 'lease');
    const observation = list.find(x => x.kind === 'observation');
    const kind: BlockedItem['kind'] = lease ? 'lease' : observation ? 'observation' : 'queue';
    const reason = observation?.reason || lease?.reason || list.find(x => x.reason)?.reason || null;
    items.push({
      requirementId: first.requirementId, teamKey: first.teamKey, teamName: first.teamName,
      reason, sinceMs: first.sinceMs, kind, purpose: lease?.purpose ?? null,
    });
  }
  items.sort((a, b) => a.sinceMs - b.sinceMs);
  return { items, inflight: Number(inflightRow?.inflight ?? 0) };
}