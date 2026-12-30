import { cstToUtc, getTeamTask, listTaskEvents, type TeamTaskEvent } from '../adapters/agentteams-task';
import { resolveHomeserverBase } from '../adapters/agentcore-sso';
import {
  getProjectTeamSendContext, resolveTaskBinding, resolveTaskBindingByTaskId, buildBoundTaskContext,
  type TeamSendContext,
} from './agent-team-service';
import type { PreparedAgentTask } from './agent-task-service';

/**
 * 复盘结构化时间线（REQ-2026-1471，唯一契约 = docs/design/2026-12-12-req-2026-1471-review-structured-report.md §2/§3/§4.3）。
 * 时间/结构数据全部由 BFF 从 Task API（getTeamTask subTasks + listTaskEvents 事件流）确定性推导，
 * 不由 LLM 产出；与 report_md（reviewer 诊断文本）双通道隔离。
 * 纪律：组装链路仅只读 GET，不调用任何写端点；凭证仅内存流转，不落日志、不进 timeline/notes。
 * 仅 success 落库时组装（agent-review-service success 分支）；任何一步失败 → null 回落，绝不把 success 复盘翻成 error。
 */

/** 段 basis：events=两端均来自事件流；subtask=任一端由 subTasks 时间戳兜底补齐；none=两端均无证据 */
export type TimelineSegmentBasis = 'events' | 'subtask' | 'none';

/** 时间段（等待/执行/验收通用）：UTC ISO 毫秒精度或 null；时长整数毫秒或 null（未闭合/无证据） */
export interface TimelineSegment {
  start: string | null;
  end: string | null;
  durationMs: number | null;
  basis: TimelineSegmentBasis;
}

/** 单轮三段（恒在，无证据段为 none 占位，不省略字段） */
export interface TimelineRound {
  round: number;
  wait: TimelineSegment;
  execute: TimelineSegment;
  accept: TimelineSegment;
}

/** 节点分段（瀑布流行 + 节点明细卡片） */
export interface TimelineNode {
  subTaskId: string;
  shortId: string;
  title: string;
  planNodeId: string | null;
  status: string;
  role: string;
  userId: string;
  assigneeType: string;
  createdAt: string | null;
  updatedAt: string | null;
  assignedAt: string | null;
  completedAt: string | null;
  eventCount: number;
  blockedCount: number;
  rounds: TimelineRound[];
  /** 全部已闭合执行段 durationMs 之和（未闭合/null 计 0）；worker 汇总唯一口径 */
  executeMs: number;
}

/** worker 汇总行 */
export interface TimelineWorker {
  role: string;
  userId: string;
  nodeCount: number;
  executeMs: number;
  /** 执行时长占比（1 位小数）；总 executeMs>0 时最大余数法保证合计恰 100.0 */
  sharePct: number;
  maxNodeExecuteMs: number;
  maxNodeTitle: string | null;
}

/** 任务元信息（元信息卡） */
export interface TimelineMeta {
  taskId: string;
  teamId: string | null;
  taskTitle: string;
  taskStatus: string;
  startedAt: string | null;
  endedAt: string | null;
  durationMs: number | null;
  nodeTotal: number;
  nodeCompleted: number;
  blockedCount: number;
}

/** agent_review.timeline JSONB 契约（version=1；NULL=无结构化数据，前端回落 pre-wrap） */
export interface ReviewTimeline {
  version: 1;
  generatedAt: string;
  source: 'task-api';
  degraded: boolean;
  notes: string[];
  meta: TimelineMeta;
  nodes: TimelineNode[];
  workers: TimelineWorker[];
}

/** 任务/节点终态集合（endedAt 与执行段 end 兜底口径） */
const TERMINAL_STATUS = new Set(['completed', 'failed', 'cancelled']);
/** 事件流单次上限（listTaskEvents limit 上限 100，无分页游标）：返回条数 === 100 视为可能截断 */
const EVENTS_LIMIT = 100;
/** notes 上限：≤20 条，每条 ≤120 字（契约 §2.1） */
const NOTES_MAX = 20;
const NOTE_LEN_MAX = 120;

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);
const ms = (t: number | null): string | null => (t === null ? null : new Date(t).toISOString());

/** 内部可变段：start/end 为 UTC 毫秒；filled 标记兜底补齐（basis 推导用） */
interface MutableSeg {
  start: number | null;
  end: number | null;
  filled: boolean;
}
interface MutableRound {
  round: number;
  wait: MutableSeg;
  execute: MutableSeg;
  accept: MutableSeg;
}
const newSeg = (): MutableSeg => ({ start: null, end: null, filled: false });

/** 段定稿：时长 max(0, end-start)（时钟回拨防御）；basis：双 null=none / 补过=subtask / 其余=events */
function finalizeSeg(s: MutableSeg): TimelineSegment {
  const durationMs = s.start !== null && s.end !== null ? Math.max(0, s.end - s.start) : null;
  const basis: TimelineSegmentBasis =
    s.start === null && s.end === null ? 'none' : s.filled ? 'subtask' : 'events';
  return { start: ms(s.start), end: ms(s.end), durationMs, basis };
}

/** 解析后的事件（t=UTC 毫秒；解析失败视同缺失，仅计数不参与分段） */
interface ParsedEvent {
  ev: TeamTaskEvent;
  idx: number;
  t: number | null;
}

/** 节点原始字段解析（subTasks 时间戳经 cstToUtc 归一为 UTC）。
 *  REQ-2026-1502：additive export 供阶段流水线复用（设计 §1.4，逻辑零改动）。 */
export interface NodeInfo {
  subTaskId: string;
  title: string;
  planNodeId: string | null;
  status: string;
  role: string;
  userId: string;
  assigneeType: string;
  createdAt: number | null;
  updatedAt: number | null;
  assignedAt: number | null;
  completedAt: number | null;
  events: ParsedEvent[];
  blockedCount: number;
}

/** REQ-2026-1502：additive export（设计 §1.4）——阶段流水线复用本解析（cstToUtc 纪律），
 *  事件参数传空数组即可；复盘组装链路行为零改动。 */
export function parseNode(s: Record<string, unknown>, nodeEvents: ParsedEvent[]): NodeInfo {
  const at = (s.assignedTo && typeof s.assignedTo === 'object' ? s.assignedTo : {}) as Record<string, unknown>;
  const meta = (s.metadata && typeof s.metadata === 'object' ? s.metadata : {}) as Record<string, unknown>;
  const subTaskId = String(s.subTaskId ?? '');
  return {
    subTaskId,
    title: String(s.title ?? ''),
    planNodeId: meta.planNodeId ? String(meta.planNodeId) : null,
    status: String(s.status ?? ''),
    role: String(at.displayName ?? ''),
    userId: String(at.userId ?? ''),
    assigneeType: String(at.assigneeType ?? ''),
    createdAt: cstToUtc(s.createdAt)?.getTime() ?? null,
    updatedAt: cstToUtc(s.updatedAt)?.getTime() ?? null,
    assignedAt: cstToUtc(s.assignedAt)?.getTime() ?? null,
    completedAt: cstToUtc(s.completedAt)?.getTime() ?? null,
    events: nodeEvents,
    blockedCount: nodeEvents.filter(p => p.ev.type === 'blocked_reported').length,
  };
}

/**
 * 分段状态机（契约 §3.2，每节点独立执行）：
 * - subtask_created 开等待段（round=1，重复忽略）；
 * - subtask_acknowledged 闭等待段 + 开执行段（首个 ack 即第 1 轮；当前轮已有执行段则开新轮）；
 * - subtask_resumed 执行段开着 → 不切段（阻塞恢复，执行段跨越阻塞期 §3.3）；
 *   执行段已闭（submitted 之后的修订路径）→ 新轮等待段 = 上次 submitted → resumed，再开新执行段；
 * - subtask_submitted 闭执行段 + 开验收段；subtask_accepted 闭验收段；
 * - blocked_reported 不切段仅计数；未知类型只计 eventCount（前向兼容）。
 * 扫描结束仍开着的段：end=null、durationMs=null（前端展示「未闭合」）。
 */
function scanRounds(info: NodeInfo): MutableRound[] {
  const rounds: MutableRound[] = [];
  let waitOpen = false;
  let execOpen = false;
  let acceptOpen = false;
  let lastExecEnd: number | null = null; // 最近一次 submitted 闭合执行段的时间（修订等待段 start 源）

  const newRound = (): MutableRound => {
    const r: MutableRound = { round: rounds.length + 1, wait: newSeg(), execute: newSeg(), accept: newSeg() };
    rounds.push(r);
    return r;
  };
  const cur = (): MutableRound => (rounds.length ? rounds[rounds.length - 1] : newRound());

  for (const p of info.events) {
    if (p.t === null) continue; // 时间戳解析失败视同缺失：仅计数，不参与分段（§3.1）
    const t = p.t;
    switch (p.ev.type) {
      case 'subtask_created': {
        if (rounds.length === 0) {
          const r = newRound();
          r.wait.start = t;
          waitOpen = true;
        }
        break;
      }
      case 'subtask_acknowledged': {
        let r = cur();
        if (waitOpen) {
          r.wait.end = t;
          waitOpen = false;
        }
        // 当前轮已开过执行段（异常重复 ack / accepted 后再 ack）→ 开新轮，旧轮未闭段保持未闭合
        if (r.execute.start !== null) {
          r = newRound();
          waitOpen = false;
          acceptOpen = false;
        }
        r.execute.start = t;
        execOpen = true;
        acceptOpen = false;
        break;
      }
      case 'subtask_resumed': {
        if (execOpen) break; // 阻塞恢复标记：执行段跨越阻塞期，不切段（§3.3）
        if (waitOpen) {
          // 异常序（created 后未 ack 直接 resumed）：按 ack 语义闭等待段并开执行段
          const r = cur();
          r.wait.end = t;
          waitOpen = false;
          r.execute.start = t;
          execOpen = true;
          acceptOpen = false;
          break;
        }
        const r = newRound();
        if (lastExecEnd !== null) {
          // 修订路径：submitted → resumed 间隙记为新一轮等待段（TL 评审/回派耗时）
          r.wait.start = lastExecEnd;
          r.wait.end = t;
        }
        r.execute.start = t;
        execOpen = true;
        waitOpen = false;
        acceptOpen = false;
        break;
      }
      case 'subtask_submitted': {
        const r = cur();
        if (execOpen) {
          r.execute.end = t;
          execOpen = false;
          lastExecEnd = t;
        }
        if (!acceptOpen) {
          r.accept.start = t;
          acceptOpen = true;
        }
        break;
      }
      case 'subtask_accepted': {
        if (acceptOpen) {
          cur().accept.end = t;
          acceptOpen = false;
        }
        break;
      }
      default:
        // blocked_reported 不切段仅计数（节点级计数在 parseNode 已统计）；
        // subtask_progressed / subtask_fallback_recovered / plan_updated / 未知类型只计 eventCount
        break;
    }
  }
  return rounds;
}

/**
 * 确定性组装（纯函数，契约 §3 全部规则）：同一输入重复组装产出逐字节一致（generatedAt 除外）。
 * 仅依赖 Task API 响应（task/subTasks/events）与 BFF 名册快照，无随机、无 LLM、无当前时间参与推导。
 */
export function buildTimeline(
  taskRaw: Record<string, unknown>,
  events: TeamTaskEvent[],
  roster: { agents: { agentId: string; name: string }[] },
  matrixDomain: string,
): ReviewTimeline {
  const notes: string[] = [];
  let degraded = false;
  /** 兜底/截断事实记入 notes（中文短句，≤20 条每条 ≤120 字），并置 degraded */
  const note = (s: string): void => {
    degraded = true;
    if (notes.length < NOTES_MAX) notes.push(s.slice(0, NOTE_LEN_MAX));
  };

  // §3.1 事件预处理：cstToUtc 归一；按 createdAt 升序稳定排序（同时刻保持响应原序，解析失败排最后）
  const parsed: ParsedEvent[] = events.map((ev, idx) => ({ ev, idx, t: cstToUtc(ev.createdAt)?.getTime() ?? null }));
  const sorted = [...parsed].sort((a, b) => {
    if (a.t === null || b.t === null) return a.t === null ? (b.t === null ? a.idx - b.idx : 1) : -1;
    return a.t - b.t || a.idx - b.idx;
  });

  // §3.6 截断标记：返回条数 === 100 视为可能截断
  if (events.length === EVENTS_LIMIT) {
    note('事件流达单次上限 100 条，可能截断，缺失部分按任务时间戳兜底');
  }

  // subTasks 缺失/非数组：nodes=[]、workers 仅名册 0 节点行（§3.6）
  const subsRaw = Array.isArray(taskRaw.subTasks) ? (taskRaw.subTasks as Array<Record<string, unknown>>) : null;
  if (!subsRaw) note('任务响应缺少 subTasks 节点数组，节点明细为空');
  const subs = subsRaw ?? [];

  // §2.2 meta：startedAt=task_created 事件时间（无则 task.createdAt）；endedAt=终态任务的 updatedAt
  const taskStatus = String(taskRaw.status ?? '');
  const createdEv = sorted.find(p => p.ev.type === 'task_created' && p.t !== null);
  const startedAt = createdEv ? new Date(createdEv.t!) : cstToUtc(taskRaw.createdAt);
  const endedAt = TERMINAL_STATUS.has(taskStatus) ? cstToUtc(taskRaw.updatedAt) : null;
  const meta: TimelineMeta = {
    taskId: String(taskRaw.taskId ?? ''),
    teamId: taskRaw.teamId ? String(taskRaw.teamId) : null,
    taskTitle: String(taskRaw.title ?? ''),
    taskStatus,
    startedAt: iso(startedAt),
    endedAt: iso(endedAt),
    durationMs: startedAt && endedAt ? Math.max(0, endedAt.getTime() - startedAt.getTime()) : null,
    nodeTotal: subs.length,
    nodeCompleted: subs.filter(s => String(s.status ?? '') === 'completed').length,
    // 全部 blocked_reported 条数（含 subTaskId=null 的顶层阻塞）
    blockedCount: events.filter(e => e.type === 'blocked_reported').length,
  };

  // 节点事件子集（subTaskId === 本节点，全类型）；顶层事件仅用于 meta
  const byNode = new Map<string, ParsedEvent[]>();
  for (const p of sorted) {
    if (p.ev.subTaskId === null) continue;
    const list = byNode.get(p.ev.subTaskId);
    if (list) list.push(p);
    else byNode.set(p.ev.subTaskId, [p]);
  }

  const nodes: TimelineNode[] = [];
  for (const s of subs) {
    const info = parseNode(s, byNode.get(String(s.subTaskId ?? '')) ?? []);
    let rounds = scanRounds(info);

    // §3.5 兜底：只补 null 端点，绝不覆盖事件推导值；补过任一端 → basis=subtask
    const terminal = TERMINAL_STATUS.has(info.status);
    const execEndFallback = terminal ? (info.completedAt ?? info.updatedAt) : null;
    const fill = (seg: MutableSeg, start: number | null, end: number | null, label: string): void => {
      let filled = false;
      if (seg.start === null && start !== null) { seg.start = start; filled = true; }
      if (seg.end === null && end !== null) { seg.end = end; filled = true; }
      if (filled) {
        seg.filled = true;
        note(`节点「${info.title || info.subTaskId}」${label}端点由任务时间戳补齐`);
      }
    };

    if (info.events.length === 0) {
      // 整节点无事件：单轮，wait/execute 按任务时间戳推导，accept 为 none（执行段含验收时间，有损降级）
      if (rounds.length === 0) rounds = [{ round: 1, wait: newSeg(), execute: newSeg(), accept: newSeg() }];
      const r = rounds[0];
      fill(r.wait, info.createdAt, info.assignedAt, '等待段');
      fill(r.execute, info.assignedAt, execEndFallback, '执行段');
      note(`节点「${info.title || info.subTaskId}」无事件证据，等待/执行段由任务时间戳推导，执行段含验收时间`);
    } else if (rounds.length > 0) {
      // 部分事件缺失：保留事件推导的轮次结构，仅对首轮 wait、末轮 execute/accept 的 null 端点补齐
      const first = rounds[0];
      const last = rounds[rounds.length - 1];
      fill(first.wait, info.createdAt, info.assignedAt, `第${first.round}轮等待段`);
      fill(last.execute, info.assignedAt, execEndFallback, `第${last.round}轮执行段`);
      fill(last.accept, null, info.completedAt, `第${last.round}轮验收段`);
    }

    const outRounds: TimelineRound[] = rounds.map(r => ({
      round: r.round,
      wait: finalizeSeg(r.wait),
      execute: finalizeSeg(r.execute),
      accept: finalizeSeg(r.accept),
    }));
    nodes.push({
      subTaskId: info.subTaskId,
      shortId: info.subTaskId.slice(-6),
      title: info.title,
      planNodeId: info.planNodeId,
      status: info.status,
      role: info.role,
      userId: info.userId,
      assigneeType: info.assigneeType,
      createdAt: ms(info.createdAt),
      updatedAt: ms(info.updatedAt),
      assignedAt: ms(info.assignedAt),
      completedAt: ms(info.completedAt),
      eventCount: info.events.length,
      blockedCount: info.blockedCount,
      rounds: outRounds,
      executeMs: outRounds.reduce((sum, r) => sum + (r.execute.durationMs ?? 0), 0),
    });
  }

  // §3.7 节点排序：createdAt 升序（null 排最后），同时刻按 subTaskId 字典序（创建序即计划序）
  nodes.sort((a, b) => {
    if (a.createdAt === null || b.createdAt === null) {
      return a.createdAt === null ? (b.createdAt === null ? (a.subTaskId < b.subTaskId ? -1 : a.subTaskId > b.subTaskId ? 1 : 0) : 1) : -1;
    }
    return a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1
      : a.subTaskId < b.subTaskId ? -1 : a.subTaskId > b.subTaskId ? 1 : 0;
  });

  // §3.8 worker 汇总：分组（空 displayName 归「其它」）→ 名册补充 0 节点行 → 最大余数法占比 → 排序
  interface Group { role: string; userId: string; nodes: TimelineNode[] }
  const groups = new Map<string, Group>();
  for (const n of nodes) {
    const key = n.role || '其它';
    let g = groups.get(key);
    if (!g) {
      g = { role: key, userId: key === '其它' ? '' : n.userId, nodes: [] };
      groups.set(key, g);
    }
    g.nodes.push(n);
  }
  // 名册补充行：userId 按 buildVisibleMembers 同口径 '@' + agentId + ':' + matrixDomain
  const rosterAgents = Array.isArray(roster?.agents) ? roster.agents : [];
  for (const a of rosterAgents) {
    const name = String(a?.name ?? '');
    if (!name || groups.has(name)) continue;
    groups.set(name, {
      role: name,
      userId: '@' + String(a?.agentId ?? '').replace(/^@/, '') + ':' + matrixDomain,
      nodes: [],
    });
  }

  const rows: TimelineWorker[] = [];
  for (const g of groups.values()) {
    let executeMs = 0;
    let maxNodeExecuteMs = 0;
    let maxNodeTitle: string | null = null;
    for (const n of g.nodes) {
      executeMs += n.executeMs;
      // 并列取 nodes 排序在前者（严格大于才替换）
      if (n.executeMs > maxNodeExecuteMs) {
        maxNodeExecuteMs = n.executeMs;
        maxNodeTitle = n.title;
      }
    }
    rows.push({
      role: g.role,
      userId: g.userId,
      nodeCount: g.nodes.length,
      executeMs,
      sharePct: 0,
      maxNodeExecuteMs,
      maxNodeTitle: g.nodes.length ? maxNodeTitle : null,
    });
  }

  // 排序：executeMs 降序 → role 字典序升序；「其它」恒排最后
  rows.sort((a, b) => {
    if (a.role === '其它' && b.role !== '其它') return 1;
    if (b.role === '其它' && a.role !== '其它') return -1;
    return b.executeMs - a.executeMs || (a.role < b.role ? -1 : a.role > b.role ? 1 : 0);
  });

  // 最大余数法（整数 0.1% 刻度运算，保证合计恰为 100.0）：先 floor 取 1 位小数，差额按余数从大到小补 0.1
  const totalExecuteMs = nodes.reduce((sum, n) => sum + n.executeMs, 0);
  if (totalExecuteMs > 0) {
    const tenths = rows.map(r => Math.floor((r.executeMs / totalExecuteMs) * 1000));
    let remainder = 1000 - tenths.reduce((sum, v) => sum + v, 0);
    const order = rows
      .map((r, i) => ({ i, frac: (r.executeMs / totalExecuteMs) * 1000 - tenths[i] }))
      .sort((a, b) => b.frac - a.frac || a.i - b.i); // 余数相同按排序前者优先
    for (const o of order) {
      if (remainder <= 0) break;
      tenths[o.i] += 1;
      remainder -= 1;
    }
    rows.forEach((r, i) => { r.sharePct = Number((tenths[i] / 10).toFixed(1)); });
  }

  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    source: 'task-api',
    degraded,
    notes,
    meta,
    nodes,
    workers: rows,
  };
}

/**
 * success 落库时组装（契约 §4.3）：团队上下文 → homeserver（与 startReview 完全同路径）→
 * getTeamTask + listTaskEvents（只读 GET，limit=100 全类型）→ buildTimeline。
 * 任何一步失败 → catch 返回 null，绝不抛出（组装失败不得把 success 复盘翻成 error）。
 * prep.projectId 缺失（理论不可达，复盘恒走 byProject）→ null。凭证仅内存流转。
 */
export async function assembleReviewTimeline(
  prep: PreparedAgentTask, teamTaskId: string, requirementId?: number | null,
): Promise<ReviewTimeline | null> {
  try {
    if (prep.projectId == null) return null;
    // REQ-2026-1558（设计 §3.2 C14）：按任务绑定解析团队 token/homeserver（原环境）；
    // 已绑定但团队不可用 → 上抛由外层 catch 归 null（绝不回落当前环境）；无绑定 → 现状首团队路径逐字
    const binding = requirementId != null
      ? await resolveTaskBinding(prep.projectId, requirementId, { taskId: teamTaskId })
      : await resolveTaskBindingByTaskId(teamTaskId);
    const isBound = !!binding && binding.source !== 'legacy-team-id' && binding.source !== 'legacy-first-team';
    let team: TeamSendContext;
    let homeserver: string;
    if (isBound) {
      const bound = await buildBoundTaskContext(prep.projectId, binding!);
      team = bound.team;
      homeserver = bound.homeserver;
    } else {
      team = await getProjectTeamSendContext(prep.projectId);
      homeserver = await resolveHomeserverBase(prep.workspaceId, prep.region, prep.accessKeyId, prep.accessKeySecret, prep.securityToken);
    }
    const baseUrl = homeserver.replace(/\/+$/, '') + '/agentteams-app';
    const { task: rawResp } = await getTeamTask({ baseUrl, accessToken: team.accessToken, taskId: teamTaskId });
    const taskRaw = ((rawResp.task && typeof rawResp.task === 'object') ? rawResp.task : rawResp) as Record<string, unknown>;
    // 防御归一：meta.taskId 恒等于 team_task_id、meta.teamId 恒等于项目绑定团队（Task API 正常响应自带）
    if (!taskRaw.taskId) taskRaw.taskId = teamTaskId;
    if (!taskRaw.teamId) taskRaw.teamId = team.teamId;
    const events = await listTaskEvents({ baseUrl, accessToken: team.accessToken, taskId: teamTaskId, limit: EVENTS_LIMIT });
    return buildTimeline(taskRaw, events, team.members, team.matrixDomain);
  } catch {
    return null;
  }
}