/**
 * REQ-2026-1758：子任务指派回放（只读查询，修复方向 A 后端部分）。
 *
 * 以「指派事件」为单位回放同一子任务 ID 的历次派发/改派/接管：逐段还原当时标题/角色/Agent ID，
 * 分段计算等待时长与执行时长；实例心跳（subtask_fallback_recovered reason=agent_heartbeat_seen）
 * 与任务进度心跳（任务快照 lastHeartbeatAt）两类字段分列互不混用（AC2）。
 *
 * 硬边界（AC7/AC11）：零 DB 写、零队列推进、零观测缓存写、不触碰调度/派单/事件写入路径；
 * 凭证仅内存流转绝不落日志；上游失败整体走 AdapterError 既有通道（422 中文文案）。
 * 缺证据一律 null（前端显「未知」，不造数）；乱序/重复事件确定性去重排序（AC4）。
 *
 * 冻结契约要点（TL be-impl 任务书）：
 * - 分段边界仅 subtask_created 与 content 含 assignedTo 的 subtask_updated；
 *   改派事件 actor=新指派人 → takeover，否则 reassign；
 * - 事件先按 eventId 去重（重复到达不重复计时），排序=解析后 createdAt 升序、同刻 eventId 升序；
 * - 子任务全集=任务快照 subTasks ∪ 事件中出现过的 subTaskId；排序=首个事件时间升序、同刻 subTaskId 升序；
 * - waitingMs=段内首个 subtask_acknowledged − assignmentAt；无接手：下一边界 − assignmentAt（整段等待）；
 *   开放段 now − assignmentAt（进行中·尚未接手）；executionMs=段末（下一边界 ?? 段内最后事件 ?? now）− 首个接手；
 * - 时间三元组 {raw=平台原始字符串原样, iso=UTC ISO, beijing=YYYY-MM-DD HH:mm:ss(+08)}；
 *   无时区后缀时间按 +08:00 解析（cstToUtc 既有口径）；
 * - 事件 content 仅暴露白名单结构化字段（title/assignedTo/reason/attempts/strategyId/version/resultId），
 *   runtimeDiagnostic/rawAttributes/summary 等自由文本一律不出。
 */
import { AdapterError } from '../domain/ports';
import { cstToUtc, getTeamTask, listTaskEventsPaged, type TeamTaskEvent } from '../adapters/agentteams-task';
import type { AgentcoreTeamAgent } from '../adapters/agentcore';
import { resolveBoundTaskContext } from './agent-team-service';
import { assertRequirementTeamTaskOwned } from './requirement-team-service';
import { SUBTASK_STATUS_LABEL } from './stage-pipeline';
import { queryOne } from '../db/pool';

/* ---------------- DTO（冻结契约） ---------------- */

/** 时间三元组：raw 原样保留（可追溯原始时间/时区，AC3）；解析失败时 iso/beijing 为 null（不造数）。
 *  raw 缺失（空串）时整个三元组为 null。 */
export interface ReplayTimeTriple {
  raw: string;
  iso: string | null;
  beijing: string | null;
}

export interface ReplayActor {
  actorId: string;
  displayName: string;
  actorType: string;
}

export interface ReplayAssignee {
  userId: string;
  displayName: string;
  assigneeType: string;
}

/** 事件 content 白名单结构化字段（仅存在时携带；自由文本诊断字段一律不出） */
export interface ReplayEventContent {
  title?: string;
  assignedTo?: ReplayAssignee;
  reason?: string;
  attempts?: number;
  strategyId?: string;
  version?: number;
  resultId?: string;
}

export interface ReplayEventDto {
  eventId: string;
  type: string;
  /** 中文标签（冻结映射）；未知 type → type 原文（不造语义） */
  label: string;
  actor: ReplayActor | null;
  at: ReplayTimeTriple | null;
  content: ReplayEventContent;
  source: 'agentteams-event';
}

export interface AssignmentSegmentDto {
  /** 1 起 */
  index: number;
  boundaryKind: 'create' | 'reassign' | 'takeover';
  /** 隐式首段（缺 subtask_created 历史）为 null */
  boundaryEventId: string | null;
  boundaryType: string | null;
  actor: ReplayActor | null;
  /** 边界事件 content.title ?? 该子任务此前最近一次已知 title ?? null（前端显「未知」） */
  titleAtAssignment: string | null;
  assignee: ReplayAssignee | null;
  /** assignee.userId 的 @agent-<id> localpart（含 agent- 前缀，团队快照匹配口径）；非 agent- 前缀 null */
  agentId: string | null;
  /** 绑定团队 members.agents 快照岗位角色（buildSubTaskDtos 同口径）；缺失 null 不造数 */
  roleLabel: string | null;
  assignmentAt: ReplayTimeTriple | null;
  waitingMs: number | null;
  waitingNote: string;
  executionMs: number | null;
  executionNote: string;
  /** 实例心跳（段内 subtask_fallback_recovered reason=agent_heartbeat_seen 首次/最近）；与任务进度心跳分列 */
  instanceHeartbeatFirstAt: ReplayTimeTriple | null;
  instanceHeartbeatLastAt: ReplayTimeTriple | null;
  events: ReplayEventDto[];
}

export interface SubtaskReplayDto {
  subTaskId: string;
  /** 任务快照当前标题（快照缺失/无标题 null） */
  currentTitle: string | null;
  currentStatus: string | null;
  currentStatusLabel: string | null;
  /** 任务进度心跳=快照 lastHeartbeatAt（子任务级；来源标注 task-snapshot，与实例心跳互不混用） */
  taskProgressHeartbeat: (ReplayTimeTriple & { source: 'task-snapshot' }) | null;
  segments: AssignmentSegmentDto[];
}

export interface SubtaskReplayResult {
  taskId: string;
  requirementId: number;
  page: number;
  pageSize: number;
  /** 子任务全集大小（?subTaskId= 过滤后 0/1） */
  total: number;
  subtasks: SubtaskReplayDto[];
  /** 事件流超读取上限截断时如实说明；正常 null */
  degradedNote: string | null;
}

/* ---------------- 纯函数：时间三元组 / 去重排序 / 标签 / 白名单 ---------------- */

const pad2 = (n: number): string => String(n).padStart(2, '0');

/** 北京时间 'YYYY-MM-DD HH:mm:ss'（+08，无时区后缀；UTC 毫秒 +8h 后按 UTC 分量格式化） */
function beijingOf(d: Date): string {
  const b = new Date(d.getTime() + 8 * 3600_000);
  return `${b.getUTCFullYear()}-${pad2(b.getUTCMonth() + 1)}-${pad2(b.getUTCDate())} `
    + `${pad2(b.getUTCHours())}:${pad2(b.getUTCMinutes())}:${pad2(b.getUTCSeconds())}`;
}

/** 时间三元组（cstToUtc 既有口径：无时区后缀按 +08:00；微秒归一到毫秒）。
 *  raw 空 → null；raw 非空但解析失败 → {raw, iso:null, beijing:null}（保留原始串可追溯，不造数）。 */
export function replayTimeTriple(v: unknown): ReplayTimeTriple | null {
  const raw = String(v ?? '').trim();
  if (!raw) return null;
  const d = cstToUtc(raw);
  if (!d) return { raw, iso: null, beijing: null };
  return { raw, iso: d.toISOString(), beijing: beijingOf(d) };
}

/** content.assignedTo 是否为有效指派对象（分段边界判定与白名单共用口径） */
function assignedToOf(content: Record<string, unknown> | null | undefined): ReplayAssignee | null {
  const a = content?.assignedTo;
  if (!a || typeof a !== 'object') return null;
  const o = a as Record<string, unknown>;
  return {
    userId: String(o.userId ?? ''),
    displayName: String(o.displayName ?? ''),
    assigneeType: String(o.assigneeType ?? ''),
  };
}

/** 分段边界：仅 subtask_created 与 content 含 assignedTo 的 subtask_updated（冻结 AC4） */
export function isAssignmentBoundary(e: TeamTaskEvent): boolean {
  return e.type === 'subtask_created'
    || (e.type === 'subtask_updated' && assignedToOf(e.content) !== null);
}

/** 事件类型 → 中文标签（冻结映射，真实事件流实证 2026-12-27）。
 *  subtask_updated 双形：含 assignedTo → 改派/接管（分段边界）；仅含 title → 改名（不改段）；
 *  其余形态与未知 type → type 原文（不造语义）。 */
const EVENT_LABELS: Record<string, string> = {
  subtask_created: '派发',
  subtask_queued: '重试排队',
  subtask_dispatched: '重新派发',
  subtask_acknowledged: '启动',
  subtask_fallback_reminded: '提醒',
  subtask_fallback_blocked: '阻塞',
  subtask_fallback_recovered: '心跳恢复',
  blocked_reported: '阻塞上报',
  subtask_resumed: '恢复',
  subtask_submitted: '提交结果',
  subtask_revision_requested: '返修',
  subtask_accepted: '验收',
};

export function replayEventLabel(e: TeamTaskEvent): string {
  if (e.type === 'subtask_updated') {
    if (assignedToOf(e.content) !== null) return '改派/接管';
    const t = e.content?.title;
    if (typeof t === 'string' && t !== '') return '改名';
    return e.type;
  }
  return EVENT_LABELS[e.type] ?? e.type;
}

/** content 白名单（冻结）：仅 title/assignedTo/reason/attempts/strategyId/version/resultId 结构化字段；
 *  runtimeDiagnostic/rawAttributes/summary 等自由文本一律不出（脱敏边界，AC5 数据侧）。 */
export function replayEventContent(content: Record<string, unknown> | null | undefined): ReplayEventContent {
  const out: ReplayEventContent = {};
  if (!content || typeof content !== 'object') return out;
  if (typeof content.title === 'string' && content.title !== '') out.title = content.title;
  const assignee = assignedToOf(content);
  if (assignee) out.assignedTo = assignee;
  if (typeof content.reason === 'string' && content.reason !== '') out.reason = content.reason;
  if (typeof content.attempts === 'number' && Number.isFinite(content.attempts)) out.attempts = content.attempts;
  if (typeof content.strategyId === 'string' && content.strategyId !== '') out.strategyId = content.strategyId;
  if (typeof content.version === 'number' && Number.isFinite(content.version)) out.version = content.version;
  if (typeof content.resultId === 'string' && content.resultId !== '') out.resultId = content.resultId;
  return out;
}

function actorOf(e: TeamTaskEvent): ReplayActor | null {
  if (!e.actorId) return null;
  return {
    actorId: e.actorId,
    displayName: e.actorDisplayName ?? '',
    actorType: e.actorType ?? '',
  };
}

/** userId → agentId（@agent-<id> localpart，含 agent- 前缀；currentProcessingAgent/normalizeSubTask 同口径）；
 *  非 agent- 前缀（人类账号等）→ null */
export function agentIdOf(userId: string): string | null {
  const m = /^@([^:]+):/.exec(userId);
  const localpart = m ? m[1] : '';
  return localpart.startsWith('agent-') ? localpart : null;
}

/** 岗位角色映射（buildSubTaskDtos/normalizeSubTask 同口径）：agentId 精确匹配优先，
 *  退化为 name === displayName；role 缺失/未匹配 → null（不造数）。 */
export function roleLabelOf(assignee: ReplayAssignee | null, agents: AgentcoreTeamAgent[]): string | null {
  if (!assignee) return null;
  const agentId = agentIdOf(assignee.userId);
  let agent = agentId ? agents.find(a => a.agentId === agentId) : undefined;
  if (!agent) agent = agents.find(a => a.name === assignee.displayName);
  return agent?.role || null;
}

/** 事件去重 + 稳定排序（AC4 冻结）：先按 eventId 去重（首次到达保留，重复不重复计时）；
 *  排序=解析后 createdAt 升序、同刻 eventId 升序稳定兜底（dlvSortSubTasks 同思路）。
 *  解析失败的时间排最后（缺证据不猜先后），同刻仍按 eventId 升序；空 eventId 无法识别/去重，不参与回放。 */
export function dedupeSortEvents(events: TeamTaskEvent[]): TeamTaskEvent[] {
  const seen = new Map<string, TeamTaskEvent>();
  for (const e of events) {
    const id = String(e.eventId ?? '');
    if (!id || seen.has(id)) continue;
    seen.set(id, e);
  }
  const timeOf = new Map<string, number | null>();
  for (const e of seen.values()) timeOf.set(e.eventId, cstToUtc(e.createdAt)?.getTime() ?? null);
  const byId = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  return [...seen.values()].sort((a, b) => {
    const ta = timeOf.get(a.eventId) ?? null;
    const tb = timeOf.get(b.eventId) ?? null;
    if (ta !== null && tb !== null) return ta - tb || byId(a.eventId, b.eventId);
    if (ta !== null) return -1;
    if (tb !== null) return 1;
    return byId(a.eventId, b.eventId);
  });
}

/* ---------------- 纯函数：分段 / 时长 / 组装 ---------------- */

interface MutableSegment {
  /** 边界事件；null = 隐式首段（缺 subtask_created 历史，以首个观测事件为段首） */
  boundary: TeamTaskEvent | null;
  events: TeamTaskEvent[];
  /** 边界时刻的当时标题（content.title ?? 此前最近一次已知 title ?? null） */
  titleAtAssignment: string | null;
}

const msOf = (e: TeamTaskEvent): number | null => cstToUtc(e.createdAt)?.getTime() ?? null;

/** 时长防御：时钟回拨/乱序残余负值钳制 0（finalizeSeg/subTaskDurationMs 同纪律）；正常输入逐 ms 精确。 */
const dur = (end: number, start: number): number => Math.max(0, end - start);

/** 单子任务分段（输入=该子任务已去重排序的事件，时间升序）。
 *  边界切段；非边界事件归入当前段；首个事件非边界 → 隐式首段（缺历史不造边界证据）。 */
function splitSegments(subEvents: TeamTaskEvent[]): MutableSegment[] {
  const segments: MutableSegment[] = [];
  let cur: MutableSegment | null = null;
  let knownTitle: string | null = null;
  for (const e of subEvents) {
    const t = e.content?.title;
    const title = typeof t === 'string' && t !== '' ? t : null;
    if (isAssignmentBoundary(e)) {
      if (cur) segments.push(cur);
      // 当时标题 = 边界事件自身 content.title ?? 此前最近一次已知 title（改名事件传播的标题）
      cur = { boundary: e, events: [e], titleAtAssignment: title ?? knownTitle };
    } else {
      if (!cur) cur = { boundary: null, events: [], titleAtAssignment: null };
      cur.events.push(e);
    }
    if (title) knownTitle = title;
  }
  if (cur) segments.push(cur);
  return segments;
}

/** 段 DTO 组装 + 时长复算（AC2 冻结口径，可人工按事件时间逐 ms 复算）。
 *  nextBoundary = 下一段边界事件（null = 开放段/最后一段）。 */
function buildSegmentDto(
  seg: MutableSegment, index: number, nextBoundary: TeamTaskEvent | null,
  agents: AgentcoreTeamAgent[], nowMs: number,
): AssignmentSegmentDto {
  const b = seg.boundary;
  const assignee = b ? assignedToOf(b.content) : null;
  const actor = b ? actorOf(b) : null;
  // 改派事件 actor=新指派人 → takeover（自行接管），否则 reassign（他人改派）；created/隐式首段 → create
  const boundaryKind: AssignmentSegmentDto['boundaryKind'] = !b || b.type === 'subtask_created'
    ? 'create'
    : (actor && assignee && actor.actorId === assignee.userId ? 'takeover' : 'reassign');
  // 隐式首段以首个观测事件时间为段首（缺指派证据：assignee/actor/标题均 null，不造数）
  const anchor = b ?? seg.events[0] ?? null;
  const assignmentAt = anchor ? replayTimeTriple(anchor.createdAt) : null;
  const assignmentMs = anchor ? msOf(anchor) : null;
  const nextBoundaryMs = nextBoundary ? msOf(nextBoundary) : null;
  const isOpen = nextBoundary === null;

  // 段内首个 subtask_acknowledged（时间可解析才参与计时）
  const ack = seg.events.find(e => e.type === 'subtask_acknowledged' && msOf(e) !== null) ?? null;
  const ackMs = ack ? msOf(ack) : null;
  // 段内最后事件时间（时间升序，取最后一个可解析时间）
  let lastEventMs: number | null = null;
  for (const e of seg.events) {
    const t = msOf(e);
    if (t !== null) lastEventMs = t;
  }

  // waitingMs（冻结）：首个接手 − 指派；无接手：下一边界 − 指派（整段等待未接手）；开放段 now − 指派
  let waitingMs: number | null = null;
  let waitingNote: string;
  if (assignmentMs === null) {
    waitingNote = '未知（指派时间缺失）';
  } else if (ackMs !== null) {
    waitingMs = dur(ackMs, assignmentMs);
    waitingNote = '至首次接手';
  } else if (nextBoundaryMs !== null) {
    waitingMs = dur(nextBoundaryMs, assignmentMs);
    waitingNote = '整段等待未接手';
  } else if (isOpen) {
    waitingMs = dur(nowMs, assignmentMs);
    waitingNote = '进行中·尚未接手';
  } else {
    waitingNote = '未知（无接手事件）';
  }

  // executionMs（冻结）：有首个接手时，段末（下一边界 ?? 段内最后事件 ?? now(开放段)）− 接手；无接手 null
  let executionMs: number | null = null;
  let executionNote: string;
  if (ackMs !== null) {
    const segEnd = nextBoundaryMs ?? lastEventMs ?? nowMs;
    executionMs = dur(segEnd, ackMs);
    executionNote = '接手至段末';
  } else {
    executionNote = '未知（无接手事件）';
  }

  // 实例心跳（AC2）：段内 subtask_fallback_recovered 且 reason=agent_heartbeat_seen 的首次/最近时间；
  // 其他 reason 的 recovered 事件不计入（不混用）；任务进度心跳另列（快照 lastHeartbeatAt）
  const heartbeats = seg.events.filter(e =>
    e.type === 'subtask_fallback_recovered' && e.content?.reason === 'agent_heartbeat_seen' && msOf(e) !== null);
  const firstHb = heartbeats.length > 0 ? heartbeats[0] : null;
  const lastHb = heartbeats.length > 0 ? heartbeats[heartbeats.length - 1] : null;

  return {
    index,
    boundaryKind,
    boundaryEventId: b ? b.eventId : null,
    boundaryType: b ? b.type : null,
    actor,
    titleAtAssignment: seg.titleAtAssignment,
    assignee,
    agentId: assignee ? agentIdOf(assignee.userId) : null,
    roleLabel: roleLabelOf(assignee, agents),
    assignmentAt,
    waitingMs,
    waitingNote,
    executionMs,
    executionNote,
    instanceHeartbeatFirstAt: firstHb ? replayTimeTriple(firstHb.createdAt) : null,
    instanceHeartbeatLastAt: lastHb ? replayTimeTriple(lastHb.createdAt) : null,
    events: seg.events.map(e => ({
      eventId: e.eventId,
      type: e.type,
      label: replayEventLabel(e),
      actor: actorOf(e),
      at: replayTimeTriple(e.createdAt),
      content: replayEventContent(e.content),
      source: 'agentteams-event' as const,
    })),
  };
}

/** 任务快照 subTasks 解析（currentTitle/currentStatus/任务进度心跳；缺失 null 不造数） */
interface SnapshotSub {
  title: string | null;
  status: string | null;
  lastHeartbeatAt: unknown;
}
function snapshotSubsOf(task: Record<string, unknown>): Map<string, SnapshotSub> {
  const out = new Map<string, SnapshotSub>();
  const subs = Array.isArray(task.subTasks) ? (task.subTasks as Array<Record<string, unknown>>) : [];
  for (const s of subs) {
    if (!s || typeof s !== 'object') continue;
    const id = String(s.subTaskId ?? '');
    if (!id) continue;
    const title = typeof s.title === 'string' && s.title !== '' ? s.title : null;
    const status = typeof s.status === 'string' && s.status !== '' ? s.status : null;
    out.set(id, { title, status, lastHeartbeatAt: s.lastHeartbeatAt });
  }
  return out;
}

/** 纯计算入口（可单测直接复算）：快照 + 事件流 + 团队快照 → 有序子任务回放全集。
 *  子任务全集=快照 subTasks ∪ 事件 subTaskId；排序=首个事件时间升序、同刻 subTaskId 升序；
 *  无事件（仅快照）排最后（缺证据不猜先后）。?subTaskId= 指定时过滤为至多 1 项。 */
export function computeSubtaskReplay(opts: {
  task: Record<string, unknown>;
  events: TeamTaskEvent[];
  agents: AgentcoreTeamAgent[];
  nowMs: number;
  subTaskId?: string | null;
}): { subtasks: SubtaskReplayDto[]; total: number } {
  const sorted = dedupeSortEvents(opts.events);
  const bySub = new Map<string, TeamTaskEvent[]>();
  for (const e of sorted) {
    if (!e.subTaskId) continue; // 顶层任务事件不属于任何子任务分段
    const arr = bySub.get(e.subTaskId);
    if (arr) arr.push(e); else bySub.set(e.subTaskId, [e]);
  }
  const snapshot = snapshotSubsOf(opts.task);
  const ids = new Set<string>([...snapshot.keys(), ...bySub.keys()]);
  if (opts.subTaskId) {
    for (const id of [...ids]) if (id !== opts.subTaskId) ids.delete(id);
  }
  // 首个事件时间（排序后首事件；解析失败 null 排最后）
  const firstMs = new Map<string, number | null>();
  for (const id of ids) {
    const evs = bySub.get(id);
    firstMs.set(id, evs && evs.length > 0 ? msOf(evs[0]) : null);
  }
  const ordered = [...ids].sort((a, b) => {
    const ta = firstMs.get(a) ?? null;
    const tb = firstMs.get(b) ?? null;
    if (ta !== null && tb !== null) return ta - tb || (a < b ? -1 : a > b ? 1 : 0);
    if (ta !== null) return -1;
    if (tb !== null) return 1;
    return a < b ? -1 : a > b ? 1 : 0;
  });
  const subtasks = ordered.map(id => {
    const snap = snapshot.get(id);
    const subEvents = bySub.get(id) ?? [];
    const segs = splitSegments(subEvents);
    const hb = snap ? replayTimeTriple(snap.lastHeartbeatAt) : null;
    return {
      subTaskId: id,
      currentTitle: snap?.title ?? null,
      currentStatus: snap?.status ?? null,
      currentStatusLabel: snap?.status ? (SUBTASK_STATUS_LABEL[snap.status] || snap.status) : null,
      taskProgressHeartbeat: hb ? { ...hb, source: 'task-snapshot' as const } : null,
      segments: segs.map((seg, i) => buildSegmentDto(
        seg, i + 1,
        // 下一段边界事件（隐式首段无边界；下一段为隐式段时不存在——隐式段只可能是首段）
        segs[i + 1] ? segs[i + 1].boundary : null,
        opts.agents, opts.nowMs,
      )),
    };
  });
  return { subtasks, total: subtasks.length };
}

/* ---------------- 编排（只读；上游失败整体 AdapterError → 422） ---------------- */

/** 事件流读取上限（冻结）：≤10 页、每页 ≤100、合计 ≤1000 事件；超限如实截断降级说明 */
const MAX_EVENT_PAGES = 10;
const EVENT_PAGE_LIMIT = 100;
const MAX_EVENTS = 1000;

/** AC11 回退开关：HD_SUBTASK_REPLAY_DISABLED truthy → 停用（缺省启用）。
 *  读时取值（改 env 无需重启，defaultTimeoutMs 同范式）；空/0/false/off/no 视同未停用。 */
export function subtaskReplayDisabled(): boolean {
  const v = String(process.env.HD_SUBTASK_REPLAY_DISABLED ?? '').trim().toLowerCase();
  return v !== '' && v !== '0' && v !== 'false' && v !== 'off' && v !== 'no';
}

export interface SubtaskReplayInput {
  projectId: number;
  requirementId: number;
  /** 需求行活跃 team_task_id（路由已取需求行，免二次点查） */
  activeTeamTaskId: string | null;
  taskId?: string | null;
  subTaskId?: string | null;
  page: number;
  pageSize: number;
  /** 测试注入固定 now（开放段时长可逐 ms 断言）；缺省 Date.now() */
  nowMs?: number;
}

/** 子任务指派回放编排：taskId 解析（exec-observation prepareObservation 步骤 1 同口径）
 *  → 归属校验 + ULID 守卫（复用 assertRequirementTeamTaskOwned）→ resolveBoundTaskContext 同路径绑定解析
 *  → getTeamTask 快照 → listTaskEventsPaged 游标翻页（≤10 页/≤1000 事件）→ 纯计算 → 按子任务分页。
 *  零 DB 写（仅 SELECT）、零队列推进、零观测缓存写；凭证仅内存不落日志。 */
export async function getSubtaskReplay(input: SubtaskReplayInput): Promise<SubtaskReplayResult> {
  // 1) taskId 解析：?taskId ?? 需求活跃 team_task_id ?? 最近 team 执行行；均无 → 422（冻结文案）
  let taskId = input.taskId?.trim() || input.activeTeamTaskId || null;
  if (!taskId) {
    const latest = await queryOne<{ task_id: string }>(
      "SELECT task_id FROM requirement_execution WHERE requirement_id = $1 AND channel = 'team' ORDER BY id DESC LIMIT 1",
      [input.requirementId]);
    taskId = latest?.task_id ?? null;
  }
  if (!taskId) throw new AdapterError('该需求暂无团队任务执行记录，无法查询子任务指派回放');

  // 2) 归属校验 + ULID 守卫（team-task 端点先例同款；非 ULID/非本需求 → 422 冻结文案）
  await assertRequirementTeamTaskOwned(
    input.requirementId, input.activeTeamTaskId, taskId, '任务不属于该需求，不能查询其子任务指派回放');

  // 3) 绑定解析（getRequirementTeamTask 完全同路径：原实例/原 workspace，绑定权威不接受 ?instance=）
  const bound = await resolveBoundTaskContext(input.projectId, input.requirementId, { taskId });
  const baseUrl = bound.taskApiBase;
  const accessToken = bound.team.accessToken;

  // 4) 任务快照（子任务当前标题/状态/任务进度心跳 + 团队角色快照）；上游失败 AdapterError 透传 → 422
  const { task } = await getTeamTask({ baseUrl, accessToken, taskId });

  // 5) 事件流游标翻页（≤10 页/≤1000 事件；超限如实截断；游标循环防御）
  const events: TeamTaskEvent[] = [];
  let cursor: string | undefined;
  let truncated = false;
  const seenCursors = new Set<string>();
  for (let p = 0; p < MAX_EVENT_PAGES; p++) {
    const page = await listTaskEventsPaged({
      baseUrl, accessToken, taskId,
      subTaskId: input.subTaskId ?? undefined,
      cursor, limit: EVENT_PAGE_LIMIT,
    });
    for (const e of page.events) {
      if (events.length < MAX_EVENTS) events.push(e);
    }
    if (!page.nextCursor) break;
    if (events.length >= MAX_EVENTS || p === MAX_EVENT_PAGES - 1 || seenCursors.has(page.nextCursor)) {
      truncated = true;
      break;
    }
    seenCursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
  const degradedNote = truncated
    ? `事件流超出单次回放读取上限（${MAX_EVENT_PAGES} 页/${MAX_EVENTS} 条），已截断：仅回放已读取事件，后续指派分段与时长可能不完整`
    : null;

  // 6) 纯计算（去重/排序/分段/时长/白名单）+ 按子任务分页（每项含其全部指派分段）
  const { subtasks, total } = computeSubtaskReplay({
    task, events, agents: bound.team.members.agents || [],
    nowMs: input.nowMs ?? Date.now(),
    subTaskId: input.subTaskId ?? null,
  });
  // ?subTaskId= 指定时恒返回该 1 项（分页参数仍回显；未命中 total=0 不造数）
  const items = input.subTaskId
    ? subtasks
    : subtasks.slice((input.page - 1) * input.pageSize, input.page * input.pageSize);
  return {
    taskId,
    requirementId: input.requirementId,
    page: input.page,
    pageSize: input.pageSize,
    total,
    subtasks: items,
    degradedNote,
  };
}