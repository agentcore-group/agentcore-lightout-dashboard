import { createHash } from 'node:crypto';
import { query, queryOne } from '../db/pool';
import { AdapterError } from '../domain/ports';
import {
  cstToUtc, getTeamTask, listTaskEventsPaged, canonicalJson, type TeamTaskEvent,
} from '../adapters/agentteams-task';
import type { AgentcoreTeamAgent } from '../adapters/agentcore';
import { computeSubtaskReplay, dedupeSortEvents, agentIdOf } from './requirement-subtask-replay-service';
import { resolveBoundTaskContext } from './agent-team-service';
import { sumUsageTokens } from './requirement-round-service';
import type { ExecUsageItem } from './requirement-service';
import { getProcessIdentity } from './process-identity';

/**
 * REQ-2026-1771（产线观测 E02）：执行尝试统计事实存储与归集服务（additive，独立服务）。
 *
 * 事实层：任务结束后异步归集——复用 listTaskEventsPaged 游标分页拉全量事件，与子任务指派分段
 * （computeSubtaskReplay 既有纯函数）、执行行 usage（REQ-2026-1546 采集器独占写入面）按 attempt 对齐，
 * 落 execution_attempt_stats（一 attempt × computeVersion 恰一行，幂等键 UNIQUE(attempt_id, compute_version)）
 * 与 execution_attempt_subtask_stats（子任务维度明细，AC1 四键 SQL 可查）。
 *
 * 硬纪律：
 * - Token 单一来源 = requirement_execution.usage（sumUsageTokens 既有口径），绝不叠加第二路来源（AC9）；
 * - 汇总查询只读预计算落库表，请求路径零 SLS 逐单调用、零上游实时调用（AC12；SLS 仅经既有 1546 离线补采间接供数）；
 * - 活跃时间 = 角色（×实例）活动区间并集：重叠不重复累加、间隙不计入活跃（AC5）；
 *   无事件/Trace 覆盖的时间段标覆盖缺失并给原因，绝不按「时间差」推断等待（AC7）；
 * - 角色无法归属单列「未知」（unknown 桶），不丢弃、不与已知角色合并；事件计数各角色（含未知）之和与总量对账（AC8）；
 * - 截断/无权限/未采集三态独立状态字段 + 独立提示文案（AC10）；缺失 null，不造数、未知不记 0；
 * - 幂等：同 (attemptId, computeVersion) 输入未变 → 逐字返回已存行、零写入；输入变化 → 原位 UPDATE 不新增行（AC2/AC4）；
 * - 失败重试留痕退避（retry_count/last_error/next_retry_at）；历史回填作业带时间窗/需求范围/进度/结果统计（AC11）；
 * - 多副本：poller 经 background-gate 挂 leader-election 单活；幂等键 + 守卫认领兜底并发不产生重复事实（AC13）；
 * - ROUND_STATS_NOTES（requirement-round-stats-service.ts）与本服务零耦合，既有轮次口径逐字不动（AC6）；
 * - 权限与项目隔离沿用 requireProjectRole / project_id 边界（路由层门禁，AC15）；凭证仅内存流转绝不日志/DTO。
 */

/* ---------------- 常量 ---------------- */

/** 计算版本（幂等键组成部分；口径升级时递增，旧版本行保留可对照） */
export const COMPUTE_VERSION = 'v1';
/** 数据来源标识（落库 source 列） */
export const STATS_SOURCE = 'agentteams-events+execution-usage';
/** 角色未知桶键（单列对账，不与已知角色合并） */
export const UNKNOWN_ROLE = 'unknown';
const UNKNOWN_ROLE_LABEL = '未知';
const UNKNOWN_INSTANCE = 'unknown';

const ULID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/;   // ULID Crockford base32 守卫（1546/1558 逐字同口径）

/** 事件流读取上限：≤50 页 × ≤100 条 = ≤5000 事件；超限如实截断（events_state=truncated，统计不完整不造数） */
const MAX_EVENT_PAGES = 50;
const EVENT_PAGE_LIMIT = 100;
const MAX_EVENTS = 5000;

const POLL_MS = 60_000;              // 稳态 poller 间隔 60s（独立 timer，既有节奏零改动）
const STEADY_BATCH = 5;              // 每轮各类选择上限（限上游查询面）
const RETRY_BASE_MS = 5 * 60_000;    // 失败退避基数 5min
const RETRY_MAX_MS = 6 * 3_600_000;  // 退避上限 6h（1546 同口径）
const MAX_RECOMPUTE_ATTEMPTS = 20;   // 按需求补算单次 attempt 上限（超出如实 skipped）
const BACKFILL_ROW_GAP_MS = 200;     // 回填行间隔（上游查询面 courtesy，1546 先例）
const BACKFILL_TICK_BUDGET_MS = 120_000; // 回填单 tick 预算（超出留 running，下 tick 续做；幂等跳过已收集行）
const BACKFILL_STALE_MS = 10 * 60_000;   // running 作业心跳超时（失主接管阈值）
const ERROR_TEXT_LIMIT = 2000;

/** E02 口径注记（本服务自有文案；ROUND_STATS_NOTES 冻结文案零触碰、两套口径并列互不改写） */
export const EXECUTION_STATS_NOTES: string[] = [
  '活跃时间 = 角色（实例）活动区间并集：重叠段不重复累加，段间空隙不计入活跃',
  '无事件/Trace 覆盖的时间段标记覆盖缺失并给出原因，不推断为等待',
  'Token 总量沿用既有 requirement-usage 统计单一来源，不叠加第二路来源',
  '需求数按需求去重、尝试数按尝试保留；同一执行未复盘/复盘失败/重复复盘均只计一次',
  '缺失数据显示「—/暂无/统计不完整」，不造数、未知不记 0',
];

/** 三态独立提示文案（AC10：截断/无权限/未采集各自可断言） */
export const DETAIL_EVENTS_TRUNCATED = `事件流超出读取上限（${MAX_EVENT_PAGES} 页/${MAX_EVENTS} 条），已截断：统计不完整，仅基于已读取事件`;
export const DETAIL_EVENTS_FORBIDDEN = '无权限读取任务事件（上游 401/403）：请重新导入团队刷新凭证后重试';
export const DETAIL_EVENTS_UNCOLLECTED = '事件未采集（归集失败）：统计不完整，可按需求补算或等待自动重试';
export const DETAIL_TOKEN_UNCOLLECTED = '用量未采集（延迟补采窗口内或采集失败）：缺失不记 0，补采落库后自动刷新';
export const DETAIL_COVERAGE_MISSING = '存在无事件/Trace 覆盖的时间段：标记覆盖缺失，不推断为等待';
export const DETAIL_COVERAGE_UNKNOWN = '采集窗口缺失：无法判定覆盖，统计不完整';

/* ---------------- 行/DTO 类型 ---------------- */

/** 归集输入执行行（requirement_execution 投影；usage 为 1546 采集器独占写入面，本服务只读） */
export interface ExecCollectRow {
  id: string | number;
  requirement_id: string | number;
  project_id: number;
  task_id: string;
  attempt: number;
  outcome: string;
  sent_at: string | Date | null;
  finished_at: string | Date | null;
  usage: ExecUsageItem[] | null;
}

interface FactRow {
  id: string | number;
  project_id: number;
  requirement_id: string | number;
  requirement_code: string;
  task_id: string;
  attempt_id: string;
  attempt_no: number;
  compute_version: string;
  outcome: string;
  window_start: string | Date | null;
  window_end: string | Date | null;
  source: string;
  missing_reason: string | null;
  input_digest: string;
  collect_state: string;
  events_state: string;
  events_detail: string | null;
  token_state: string;
  token_detail: string | null;
  token_total: string | number | null;
  coverage_state: string;
  coverage_missing_ms: string | number | null;
  coverage_reason: string | null;
  active_ms: string | number | null;
  event_count: number;
  subtask_count: number | null;
  completed_subtask_count: number | null;
  role_stats: RoleAggregate[] | null;
  retry_count: number;
  last_error: string | null;
  next_retry_at: string | Date | null;
  collected_at: string | Date;
  created_at: string | Date;
  updated_at: string | Date;
}

interface SubtaskFactRow {
  attempt_id: string;
  subtask_id: string;
  requirement_code: string;
  task_id: string;
  compute_version: string;
  window_start: string | Date | null;
  window_end: string | Date | null;
  source: string;
  missing_reason: string | null;
  role_label: string | null;
  agent_id: string | null;
  active_ms: string | number | null;
  event_count: number;
  segment_count: number;
}

/** 角色归属段证据（FE 消费契约 §2.1 InstanceAgg.segments；来源=子任务指派分段，boundaryKind 冻结标签） */
export interface RoleSegment {
  subtaskId: string;
  boundaryKind: 'create' | 'reassign' | 'takeover' | null;
  startAt: string;
  endAt: string;
  activeMs: number;
}

/** 角色 × 实例聚合（attempt 内活跃时间=区间并集；unknown 单列） */
export interface RoleAggregate {
  role: string;
  roleLabel: string;
  instance: string;
  displayName: string | null;
  activeMs: number;
  eventCount: number;
  /** 归属段明细（additive；旧行缺键视同 []） */
  segments?: RoleSegment[];
}

export interface SubtaskFactDto {
  subtaskId: string;
  taskId: string;
  attemptId: string;
  requirementCode: string;
  computeVersion: string;
  windowStart: string | null;
  windowEnd: string | null;
  source: string;
  missingReason: string | null;
  roleLabel: string | null;
  agentId: string | null;
  activeMs: number | null;
  eventCount: number;
  segmentCount: number;
}

export interface AttemptFactDto {
  requirementId: number;
  requirementCode: string;
  projectId: number;
  taskId: string;
  attemptId: string;
  attemptNo: number;
  computeVersion: string;
  outcome: string;
  windowStart: string | null;
  windowEnd: string | null;
  source: string;
  missingReason: string | null;
  collectState: string;
  eventsState: string;
  eventsDetail: string | null;
  tokenState: string;
  tokenDetail: string | null;
  tokenTotal: number | null;
  coverageState: string;
  coverageMissingMs: number | null;
  coverageReason: string | null;
  activeMs: number | null;
  eventCount: number;
  subtaskCount: number | null;
  completedSubtaskCount: number | null;
  roleStats: RoleAggregate[];
  retryCount: number;
  lastError: string | null;
  nextRetryAt: string | null;
  collectedAt: string;
  subtasks?: SubtaskFactDto[];
}

/** 需求维度汇总（只读预计算落库表；请求路径零上游/SLS 调用） */
export interface ExecutionStatsDto {
  requirementId: number;
  requirementCode: string;
  computeVersion: string;
  /** 需求数按需求去重：有事实恒 1，无事实 0（AC3） */
  requirementCount: number;
  /** 尝试数按尝试保留（幂等键保证一 attempt 一行） */
  attemptCount: number;
  attempts: AttemptFactDto[];
  /** 跨 attempt 角色 × 实例聚合（活跃时间跨 attempt 累加、attempt 内并集；事件计数累加） */
  roleAggregates: RoleAggregate[];
  totals: {
    tokenTotal: number | null;
    tokensComplete: boolean;
    activeMs: number | null;
    eventCount: number;
  };
  /** 对账（AC8）：各角色（含未知）事件计数之和 vs 事件总量 */
  reconciliation: { roleEventSum: number; eventCountTotal: number; balanced: boolean };
  notes: string[];
}

export interface BackfillJobDto {
  jobId: number;
  projectId: number;
  windowStart: string | null;
  windowEnd: string | null;
  scope: { requirementIds?: number[] };
  state: string;
  total: number;
  processed: number;
  collected: number;
  failed: number;
  skipped: number;
  lastError: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

/* ---------------- 时间/数值助手 ---------------- */

const iso = (v: string | Date | null | undefined): string | null => (v == null ? null : new Date(v).toISOString());
const msOf = (v: string | Date | null | undefined): number | null => {
  if (v == null) return null;
  const t = new Date(v).getTime();
  return Number.isNaN(t) ? null : t;
};
const numOrNull = (v: string | number | null | undefined): number | null => {
  if (v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e)).slice(0, ERROR_TEXT_LIMIT);

/* ---------------- 纯函数：区间并集（AC5） ---------------- */

export interface Interval { start: number; end: number }

/** 区间并集：重叠/相接合并、分离保留、包含吸收；间隙不计入。非法/零长区间丢弃（不造数）。
 *  同角色 [0,10] 与 [5,15] → [0,15]（15 分钟）；[0,10] 与 [10,15]（相接）→ [0,15]；
 *  [0,10] 与 [20,30]（分离）→ 两段合计 20；[0,20] 与 [5,10]（包含）→ [0,20]。 */
export function unionIntervals(list: Interval[]): Interval[] {
  const sorted = list
    .filter(iv => Number.isFinite(iv.start) && Number.isFinite(iv.end) && iv.end > iv.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const out: Interval[] = [];
  for (const iv of sorted) {
    const last = out[out.length - 1];
    if (last && iv.start <= last.end) {
      if (iv.end > last.end) last.end = iv.end;
    } else {
      out.push({ start: iv.start, end: iv.end });
    }
  }
  return out;
}

/** 并集总时长（ms）：重叠不重复累加、间隙不计入 */
export function unionMs(list: Interval[]): number {
  return unionIntervals(list).reduce((s, iv) => s + iv.end - iv.start, 0);
}

/** 退避间隔：5min × 2^(retryCount−1)，上限 6h（失败重试留痕退避，AC11） */
export function retryBackoffMs(retryCount: number): number {
  const n = Math.max(1, Math.min(retryCount, 16));
  return Math.min(RETRY_BASE_MS * 2 ** (n - 1), RETRY_MAX_MS);
}

/* ---------------- 纯函数：角色归属 / 区间构造 / 对账（AC5/AC7/AC8） ---------------- */

interface RoleBucket {
  role: string;
  instance: string;
  displayName: string | null;
  intervals: Interval[];
  segments: RoleSegment[];
  eventCount: number;
}

export interface AttemptAggregates {
  roleStats: RoleAggregate[];
  /** attempt 全局活跃时长 = 全部角色区间并集（跨角色重叠亦不重复累加） */
  activeMs: number;
  eventCount: number;
  roleEventSum: number;
  balanced: boolean;
  coverage: { state: 'ok' | 'missing' | 'unknown'; missingMs: number | null; reason: string | null };
  subtasks: Array<Omit<SubtaskFactDto, 'taskId' | 'attemptId' | 'requirementCode' | 'computeVersion' | 'windowStart' | 'windowEnd' | 'source'>>;
  subtaskCount: number;
}

const bucketKey = (role: string, instance: string): string => `${role}\u0000${instance}`;

/** 从子任务回放分段 + 顶层事件构造角色 × 实例聚合。
 *  活跃区间证据 = 段内首个 subtask_acknowledged 至段末（executionMs 既有口径，nowMs=窗口结束确定性复算）；
 *  无接手段不产生区间（该时间覆盖缺失，绝不推断等待）；顶层事件归 actor 角色桶（仅计数，无时长证据不造区间）。
 *  角色无法归属 → unknown 桶单列；事件计数各桶之和与去重后事件总量对账。 */
export function buildAttemptAggregates(opts: {
  subtasks: Array<{ subTaskId: string; segments: Array<{
    roleLabel: string | null; agentId: string | null;
    boundaryKind?: 'create' | 'reassign' | 'takeover' | null;
    assignee: { userId: string; displayName: string } | null;
    executionMs: number | null;
    events: Array<{ type: string; at: { iso: string | null } | null }>;
  }> }>;
  events: TeamTaskEvent[];
  agents: AgentcoreTeamAgent[];
  windowStartMs: number | null;
  windowEndMs: number | null;
}): AttemptAggregates {
  const buckets = new Map<string, RoleBucket>();
  const bucketOf = (role: string, instance: string, displayName: string | null): RoleBucket => {
    const key = bucketKey(role, instance);
    let b = buckets.get(key);
    if (!b) {
      b = { role, instance, displayName, intervals: [], segments: [], eventCount: 0 };
      buckets.set(key, b);
    }
    if (b.displayName == null && displayName != null) b.displayName = displayName;
    return b;
  };
  const allIntervals: Interval[] = [];
  const subtaskRows: AttemptAggregates['subtasks'] = [];

  for (const st of opts.subtasks) {
    const subIntervals: Interval[] = [];
    let subEvents = 0;
    let lastRole: string | null = null;
    let lastAgent: string | null = null;
    for (const seg of st.segments) {
      const role = seg.roleLabel ?? UNKNOWN_ROLE;
      const instance = seg.agentId ?? seg.assignee?.userId ?? UNKNOWN_INSTANCE;
      const b = bucketOf(role, instance, seg.assignee?.displayName ?? null);
      b.eventCount += seg.events.length;
      subEvents += seg.events.length;
      lastRole = seg.roleLabel;
      lastAgent = seg.agentId;
      // 活跃区间：首个可解析接手事件时刻 + executionMs（既有分段口径）；无接手/零时长不产生区间
      const ack = seg.events.find(e => e.type === 'subtask_acknowledged' && e.at?.iso);
      const ackMs = ack?.at?.iso ? msOf(ack.at.iso) : null;
      if (ackMs != null && seg.executionMs != null && seg.executionMs > 0) {
        const iv = { start: ackMs, end: ackMs + seg.executionMs };
        b.intervals.push(iv);
        b.segments.push({
          subtaskId: st.subTaskId,
          boundaryKind: seg.boundaryKind ?? null,
          startAt: new Date(iv.start).toISOString(),
          endAt: new Date(iv.end).toISOString(),
          activeMs: iv.end - iv.start,
        });
        subIntervals.push(iv);
        allIntervals.push(iv);
      }
    }
    const subActive = subIntervals.length > 0 ? unionMs(subIntervals) : null;
    subtaskRows.push({
      subtaskId: st.subTaskId,
      roleLabel: lastRole,
      agentId: lastAgent,
      activeMs: subActive,
      eventCount: subEvents,
      segmentCount: st.segments.length,
      missingReason: subActive == null
        ? (st.segments.length === 0 ? '无事件证据：活跃时长未知（不记 0）' : '无接手事件：活跃时长未知（不推断等待）')
        : null,
    });
  }

  // 顶层事件（无 subTaskId）：归 actor 角色桶，仅计数（无时长证据不造区间）
  for (const e of opts.events) {
    if (e.subTaskId) continue;
    const agentId = e.actorId ? agentIdOf(e.actorId) : null;
    const agent = agentId ? opts.agents.find(a => a.agentId === agentId) : undefined;
    const role = agent?.role || UNKNOWN_ROLE;
    const instance = agentId ?? e.actorId ?? UNKNOWN_INSTANCE;
    const b = bucketOf(role, instance, e.actorDisplayName ?? agent?.name ?? null);
    b.eventCount += 1;
  }

  const roleStats: RoleAggregate[] = [...buckets.values()]
    .map(b => ({
      role: b.role,
      roleLabel: b.role === UNKNOWN_ROLE ? UNKNOWN_ROLE_LABEL : b.role,
      instance: b.instance,
      displayName: b.displayName,
      activeMs: unionMs(b.intervals),
      eventCount: b.eventCount,
      segments: b.segments.sort((x, y) => x.startAt.localeCompare(y.startAt)),
    }))
    .sort((a, b) => (a.role === UNKNOWN_ROLE ? 1 : 0) - (b.role === UNKNOWN_ROLE ? 1 : 0)
      || a.role.localeCompare(b.role) || a.instance.localeCompare(b.instance));

  // 覆盖裁决（AC7）：窗口内未被任何活跃区间覆盖的时间 = 覆盖缺失（绝不推断等待）
  const windowMs = opts.windowStartMs != null && opts.windowEndMs != null && opts.windowEndMs > opts.windowStartMs
    ? opts.windowEndMs - opts.windowStartMs : null;
  let coverage: AttemptAggregates['coverage'];
  if (windowMs == null) {
    coverage = { state: 'unknown', missingMs: null, reason: DETAIL_COVERAGE_UNKNOWN };
  } else {
    const clipped = allIntervals
      .map(iv => ({ start: Math.max(iv.start, opts.windowStartMs!), end: Math.min(iv.end, opts.windowEndMs!) }))
      .filter(iv => iv.end > iv.start);
    const covered = unionMs(clipped);
    const missing = Math.max(0, windowMs - covered);
    coverage = missing > 0
      ? { state: 'missing', missingMs: missing, reason: DETAIL_COVERAGE_MISSING }
      : { state: 'ok', missingMs: 0, reason: null };
  }

  const eventCount = opts.events.length;
  const roleEventSum = roleStats.reduce((s, r) => s + r.eventCount, 0);
  return {
    roleStats,
    activeMs: unionMs(allIntervals),
    eventCount,
    roleEventSum,
    balanced: roleEventSum === eventCount,
    coverage,
    subtasks: subtaskRows,
    subtaskCount: opts.subtasks.length,
  };
}

/* ---------------- 行 → DTO ---------------- */

function factToDto(r: FactRow): AttemptFactDto {
  return {
    requirementId: Number(r.requirement_id),
    requirementCode: r.requirement_code,
    projectId: Number(r.project_id),
    taskId: r.task_id,
    attemptId: r.attempt_id,
    attemptNo: Number(r.attempt_no),
    computeVersion: r.compute_version,
    outcome: r.outcome,
    windowStart: iso(r.window_start),
    windowEnd: iso(r.window_end),
    source: r.source,
    missingReason: r.missing_reason,
    collectState: r.collect_state,
    eventsState: r.events_state,
    eventsDetail: r.events_detail,
    tokenState: r.token_state,
    tokenDetail: r.token_detail,
    tokenTotal: numOrNull(r.token_total),
    coverageState: r.coverage_state,
    coverageMissingMs: numOrNull(r.coverage_missing_ms),
    coverageReason: r.coverage_reason,
    activeMs: numOrNull(r.active_ms),
    eventCount: Number(r.event_count),
    subtaskCount: r.subtask_count == null ? null : Number(r.subtask_count),
    completedSubtaskCount: r.completed_subtask_count == null ? null : Number(r.completed_subtask_count),
    roleStats: Array.isArray(r.role_stats) ? r.role_stats : [],
    retryCount: Number(r.retry_count),
    lastError: r.last_error,
    nextRetryAt: iso(r.next_retry_at),
    collectedAt: new Date(r.collected_at).toISOString(),
  };
}

function subtaskToDto(r: SubtaskFactRow): SubtaskFactDto {
  return {
    subtaskId: r.subtask_id,
    taskId: r.task_id,
    attemptId: r.attempt_id,
    requirementCode: r.requirement_code,
    computeVersion: r.compute_version,
    windowStart: iso(r.window_start),
    windowEnd: iso(r.window_end),
    source: r.source,
    missingReason: r.missing_reason,
    roleLabel: r.role_label,
    agentId: r.agent_id,
    activeMs: numOrNull(r.active_ms),
    eventCount: Number(r.event_count),
    segmentCount: Number(r.segment_count),
  };
}

/* ---------------- 归集（任务结束后异步；幂等键 attempt_id × compute_version） ---------------- */

const EXEC_COLS = 'id, requirement_id, project_id, task_id, attempt, outcome, sent_at, finished_at, usage';

/** 输入指纹：事件全量（去重排序后规范化）+ usage + 窗口 + outcome + 团队角色快照 + 截断旗标。
 *  同键同指纹 → 逐字返回已存行（零写入）；指纹变化 → 原位 UPDATE（不新增行）。 */
function inputDigest(parts: {
  events: TeamTaskEvent[]; usage: ExecUsageItem[] | null; outcome: string;
  sentAt: string | null; finishedAt: string | null; agents: AgentcoreTeamAgent[]; truncated: boolean;
}): string {
  const payload = canonicalJson({
    v: COMPUTE_VERSION,
    outcome: parts.outcome,
    sentAt: parts.sentAt,
    finishedAt: parts.finishedAt,
    usage: parts.usage,
    truncated: parts.truncated,
    events: parts.events,
    agents: parts.agents.map(a => ({ agentId: a.agentId, name: a.name, role: a.role ?? null })),
  });
  return createHash('sha256').update(payload, 'utf8').digest('hex');
}

/** 事件流游标分页拉全量（≤50 页/≤5000 条；游标循环防御；超限如实截断旗标） */
async function fetchAllEvents(baseUrl: string, accessToken: string, taskId: string): Promise<{ events: TeamTaskEvent[]; truncated: boolean }> {
  const events: TeamTaskEvent[] = [];
  let cursor: string | undefined;
  let truncated = false;
  const seenCursors = new Set<string>();
  for (let p = 0; p < MAX_EVENT_PAGES; p++) {
    const page = await listTaskEventsPaged({ baseUrl, accessToken, taskId, cursor, limit: EVENT_PAGE_LIMIT });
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
  return { events, truncated };
}

/** Token 裁决（AC9 单一来源）：只读执行行 usage（1546 采集器独占写入面），sumUsageTokens 既有口径；
 *  NULL → uncollected（缺失不记 0），绝不发起第二路统计。 */
function tokenSection(usage: ExecUsageItem[] | null): { state: string; detail: string | null; total: number | null } {
  const total = sumUsageTokens(usage);
  if (total != null) return { state: 'ok', detail: null, total };
  return { state: 'uncollected', detail: DETAIL_TOKEN_UNCOLLECTED, total: null };
}

const FACT_INSERT_COLS =
  'project_id, requirement_id, requirement_code, task_id, attempt_id, attempt_no, compute_version, outcome, ' +
  'window_start, window_end, source, missing_reason, input_digest, collect_state, events_state, events_detail, ' +
  'token_state, token_detail, token_total, coverage_state, coverage_missing_ms, coverage_reason, active_ms, ' +
  'event_count, subtask_count, completed_subtask_count, role_stats, retry_count, last_error, next_retry_at, collected_at';

/** 成功落库（守卫 UPSERT）：同键原位更新不新增行；retry_count/last_error 留痕保留；显式 updated_at。 */
async function upsertCollected(values: unknown[]): Promise<FactRow> {
  const row = await queryOne<FactRow>(
    `INSERT INTO execution_attempt_stats (${FACT_INSERT_COLS}) ` +
    'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,NOW()) ' +
    'ON CONFLICT ON CONSTRAINT uniq_eas_attempt_version DO UPDATE SET ' +
    'requirement_code = EXCLUDED.requirement_code, attempt_no = EXCLUDED.attempt_no, outcome = EXCLUDED.outcome, ' +
    'window_start = EXCLUDED.window_start, window_end = EXCLUDED.window_end, source = EXCLUDED.source, ' +
    'missing_reason = EXCLUDED.missing_reason, input_digest = EXCLUDED.input_digest, collect_state = EXCLUDED.collect_state, ' +
    'events_state = EXCLUDED.events_state, events_detail = EXCLUDED.events_detail, token_state = EXCLUDED.token_state, ' +
    'token_detail = EXCLUDED.token_detail, token_total = EXCLUDED.token_total, coverage_state = EXCLUDED.coverage_state, ' +
    'coverage_missing_ms = EXCLUDED.coverage_missing_ms, coverage_reason = EXCLUDED.coverage_reason, active_ms = EXCLUDED.active_ms, ' +
    'event_count = EXCLUDED.event_count, subtask_count = EXCLUDED.subtask_count, completed_subtask_count = EXCLUDED.completed_subtask_count, ' +
    'role_stats = EXCLUDED.role_stats, next_retry_at = NULL, collected_at = NOW(), updated_at = NOW() ' +
    'RETURNING *',
    values);
  if (!row) throw new AdapterError('执行统计事实落库失败（无返回行）');
  return row;
}

/** 失败落库（留痕退避）：retry_count+1、last_error、next_retry_at=NOW()+退避；同键原位更新不新增行。 */
async function upsertFailed(
  exec: ExecCollectRow, requirementCode: string, existing: FactRow | undefined,
  eventsState: 'forbidden' | 'uncollected', eventsDetail: string, errorText: string, nowMs: number,
): Promise<FactRow> {
  const retryCount = (existing ? Number(existing.retry_count) : 0) + 1;
  const token = tokenSection(Array.isArray(exec.usage) ? exec.usage : null);
  const digest = createHash('sha256').update(canonicalJson({
    fail: errorText, outcome: exec.outcome, sentAt: iso(exec.sent_at), finishedAt: iso(exec.finished_at), v: COMPUTE_VERSION,
  }), 'utf8').digest('hex');
  const row = await queryOne<FactRow>(
    `INSERT INTO execution_attempt_stats (${FACT_INSERT_COLS}) ` +
    'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,NOW()) ' +
    'ON CONFLICT ON CONSTRAINT uniq_eas_attempt_version DO UPDATE SET ' +
    'outcome = EXCLUDED.outcome, window_start = EXCLUDED.window_start, window_end = EXCLUDED.window_end, ' +
    'missing_reason = EXCLUDED.missing_reason, input_digest = EXCLUDED.input_digest, collect_state = EXCLUDED.collect_state, ' +
    'events_state = EXCLUDED.events_state, events_detail = EXCLUDED.events_detail, token_state = EXCLUDED.token_state, ' +
    'token_detail = EXCLUDED.token_detail, token_total = EXCLUDED.token_total, coverage_state = EXCLUDED.coverage_state, ' +
    'coverage_missing_ms = EXCLUDED.coverage_missing_ms, coverage_reason = EXCLUDED.coverage_reason, ' +
    'retry_count = EXCLUDED.retry_count, last_error = EXCLUDED.last_error, next_retry_at = EXCLUDED.next_retry_at, updated_at = NOW() ' +
    'RETURNING *',
    [
      exec.project_id, Number(exec.requirement_id), requirementCode, exec.task_id, exec.task_id,
      Number(exec.attempt), COMPUTE_VERSION, exec.outcome,
      iso(exec.sent_at), iso(exec.finished_at), STATS_SOURCE, errorText, digest,
      'failed', eventsState, eventsDetail,
      token.state, token.detail, token.total,
      'unknown', null, DETAIL_COVERAGE_UNKNOWN, null,
      0, null, null, '[]', retryCount, errorText, new Date(nowMs + retryBackoffMs(retryCount)).toISOString(),
    ]);
  if (!row) throw new AdapterError('执行统计失败留痕落库失败（无返回行）');
  return row;
}

/** 单 attempt 归集（导出供补算/重试/回填/自测复用）：
 *  上游失败全 catch 于边界 → 失败留痕行（绝不外抛阻塞 poller）；成功幂等 UPSERT + 子任务明细对齐。 */
export async function collectAttempt(exec: ExecCollectRow, opts?: { nowMs?: number }): Promise<AttemptFactDto> {
  const nowMs = opts?.nowMs ?? Date.now();
  const requirementId = Number(exec.requirement_id);
  const req = await queryOne<{ code: string }>('SELECT code FROM requirement WHERE id = $1', [requirementId]);
  if (!req) throw new AdapterError(`需求 ${requirementId} 不存在，无法归集执行统计`);
  if (!ULID_PATTERN.test(exec.task_id)) throw new AdapterError('执行记录任务 ID 非法（非团队任务 ULID），无法归集执行统计');

  const existing = await queryOne<FactRow>(
    'SELECT * FROM execution_attempt_stats WHERE attempt_id = $1 AND compute_version = $2',
    [exec.task_id, COMPUTE_VERSION]);

  let task: Record<string, unknown>;
  let rawEvents: TeamTaskEvent[];
  let truncated: boolean;
  let agents: AgentcoreTeamAgent[];
  try {
    const bound = await resolveBoundTaskContext(exec.project_id, requirementId, { taskId: exec.task_id });
    const snapshot = await getTeamTask({ baseUrl: bound.taskApiBase, accessToken: bound.team.accessToken, taskId: exec.task_id });
    task = snapshot.task;
    agents = bound.team.members.agents || [];
    const fetched = await fetchAllEvents(bound.taskApiBase, bound.team.accessToken, exec.task_id);
    rawEvents = fetched.events;
    truncated = fetched.truncated;
  } catch (e) {
    const forbidden = e instanceof AdapterError && (e as AdapterError & { code?: string }).code === 'AC_UNAUTHORIZED';
    const row = await upsertFailed(
      exec, req.code, existing,
      forbidden ? 'forbidden' : 'uncollected',
      forbidden ? DETAIL_EVENTS_FORBIDDEN : DETAIL_EVENTS_UNCOLLECTED,
      errMsg(e), nowMs);
    return factToDto(row);
  }

  const events = dedupeSortEvents(rawEvents);
  const windowStartMs = msOf(exec.sent_at);
  const windowEndMs = msOf(exec.finished_at);
  const usage = Array.isArray(exec.usage) ? exec.usage : null;
  const digest = inputDigest({
    events, usage, outcome: exec.outcome,
    sentAt: iso(exec.sent_at), finishedAt: iso(exec.finished_at), agents, truncated,
  });

  // 幂等短路（AC4）：同键同指纹且已收集 → 逐字返回已存行，零写入、无数值漂移
  if (existing && existing.collect_state === 'collected' && existing.input_digest === digest) {
    return factToDto(existing);
  }

  // 子任务回放既有纯函数（nowMs=窗口结束 → 终态确定性复算；等待字段不消费——E02 绝不推断等待）
  const replay = computeSubtaskReplay({ task, events, agents, nowMs: windowEndMs ?? nowMs });
  const agg = buildAttemptAggregates({
    subtasks: replay.subtasks, events, agents, windowStartMs, windowEndMs,
  });
  const token = tokenSection(usage);
  const subs = Array.isArray(task.subTasks) ? (task.subTasks as Array<Record<string, unknown>>) : [];
  const completedSubtaskCount = subs.length > 0
    ? subs.filter(s => String(s.status ?? '') === 'completed').length : null;
  const missingReason = truncated ? DETAIL_EVENTS_TRUNCATED : null;

  const row = await upsertCollected([
    exec.project_id, requirementId, req.code, exec.task_id, exec.task_id,
    Number(exec.attempt), COMPUTE_VERSION, exec.outcome,
    iso(exec.sent_at), iso(exec.finished_at), STATS_SOURCE, missingReason, digest,
    'collected', truncated ? 'truncated' : 'ok', truncated ? DETAIL_EVENTS_TRUNCATED : null,
    token.state, token.detail, token.total,
    agg.coverage.state, agg.coverage.missingMs, agg.coverage.reason, agg.activeMs,
    agg.eventCount, agg.subtaskCount, completedSubtaskCount, JSON.stringify(agg.roleStats),
    existing ? Number(existing.retry_count) : 0, existing?.last_error ?? null, null,
  ]);

  // 子任务明细对齐（同键 UPSERT；上游已消失的子任务行删除保持确定性）
  for (const st of agg.subtasks) {
    await queryOne(
      'INSERT INTO execution_attempt_subtask_stats ' +
      '(project_id, requirement_id, requirement_code, task_id, attempt_id, subtask_id, compute_version, ' +
      'window_start, window_end, source, missing_reason, role_label, agent_id, active_ms, event_count, segment_count) ' +
      'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) ' +
      'ON CONFLICT ON CONSTRAINT uniq_eass_attempt_sub_version DO UPDATE SET ' +
      'requirement_code = EXCLUDED.requirement_code, window_start = EXCLUDED.window_start, window_end = EXCLUDED.window_end, ' +
      'source = EXCLUDED.source, missing_reason = EXCLUDED.missing_reason, role_label = EXCLUDED.role_label, ' +
      'agent_id = EXCLUDED.agent_id, active_ms = EXCLUDED.active_ms, event_count = EXCLUDED.event_count, ' +
      'segment_count = EXCLUDED.segment_count, updated_at = NOW() RETURNING id',
      [
        exec.project_id, requirementId, req.code, exec.task_id, exec.task_id, st.subtaskId, COMPUTE_VERSION,
        iso(exec.sent_at), iso(exec.finished_at), STATS_SOURCE, st.missingReason,
        st.roleLabel, st.agentId, st.activeMs, st.eventCount, st.segmentCount,
      ]);
  }
  const keepIds = agg.subtasks.map(s => s.subtaskId);
  await queryOne(
    'DELETE FROM execution_attempt_subtask_stats WHERE attempt_id = $1 AND compute_version = $2 AND subtask_id <> ALL($3::varchar[]) RETURNING id',
    [exec.task_id, COMPUTE_VERSION, keepIds]);

  return factToDto(row);
}

/* ---------------- 汇总查询（只读预计算落库表；请求路径零 SLS/零上游，AC12） ---------------- */

export async function getExecutionStats(requirementId: number, requirementCode: string): Promise<ExecutionStatsDto> {
  const facts = await query<FactRow>(
    'SELECT * FROM execution_attempt_stats WHERE requirement_id = $1 ORDER BY attempt_no ASC, id ASC',
    [requirementId]);
  const subs = await query<SubtaskFactRow>(
    'SELECT * FROM execution_attempt_subtask_stats WHERE requirement_id = $1 ORDER BY attempt_id ASC, subtask_id ASC',
    [requirementId]);
  const byAttempt = new Map<string, SubtaskFactDto[]>();
  for (const s of subs) {
    const arr = byAttempt.get(s.attempt_id);
    const dto = subtaskToDto(s);
    if (arr) arr.push(dto); else byAttempt.set(s.attempt_id, [dto]);
  }
  const attempts = facts.map(f => ({ ...factToDto(f), subtasks: byAttempt.get(f.attempt_id) ?? [] }));

  // 跨 attempt 角色 × 实例聚合：活跃时间跨 attempt 累加（attempt 内已并集）、事件计数累加
  const merged = new Map<string, RoleAggregate>();
  for (const a of attempts) {
    for (const r of a.roleStats) {
      const key = bucketKey(r.role, r.instance);
      const cur = merged.get(key);
      if (cur) {
        cur.activeMs += r.activeMs;
        cur.eventCount += r.eventCount;
        if (cur.displayName == null) cur.displayName = r.displayName;
      } else {
        merged.set(key, { ...r });
      }
    }
  }
  const roleAggregates = [...merged.values()]
    .sort((a, b) => (a.role === UNKNOWN_ROLE ? 1 : 0) - (b.role === UNKNOWN_ROLE ? 1 : 0)
      || a.role.localeCompare(b.role) || a.instance.localeCompare(b.instance));

  let tokenSum = 0; let tokenKnown = 0; let tokensComplete = true;
  let activeSum = 0; let activeKnown = 0;
  let eventCountTotal = 0;
  for (const a of attempts) {
    if (a.tokenTotal != null) { tokenSum += a.tokenTotal; tokenKnown++; }
    if (a.tokenState !== 'ok') tokensComplete = false;
    if (a.activeMs != null) { activeSum += a.activeMs; activeKnown++; }
    eventCountTotal += a.eventCount;
  }
  const roleEventSum = roleAggregates.reduce((s, r) => s + r.eventCount, 0);
  return {
    requirementId,
    requirementCode,
    computeVersion: COMPUTE_VERSION,
    requirementCount: facts.length > 0 ? 1 : 0,
    attemptCount: facts.length,
    attempts,
    roleAggregates,
    totals: {
      tokenTotal: tokenKnown > 0 ? tokenSum : null,
      tokensComplete,
      activeMs: activeKnown > 0 ? activeSum : null,
      eventCount: eventCountTotal,
    },
    reconciliation: { roleEventSum, eventCountTotal, balanced: roleEventSum === eventCountTotal },
    notes: EXECUTION_STATS_NOTES,
  };
}

/* ---------------- 三入口：按需求补算 / 失败重试 / 历史回填（AC11） ---------------- */

async function loadExecRow(requirementId: number, taskId: string): Promise<ExecCollectRow | undefined> {
  return await queryOne<ExecCollectRow>(
    `SELECT ${EXEC_COLS} FROM requirement_execution WHERE requirement_id = $1 AND channel = 'team' AND task_id = $2`,
    [requirementId, taskId]);
}

/** 入口①：按需求补算（可选 taskId 单 attempt；归属=执行行精确匹配，非本需求/无终态行 → 422）。
 *  同步逐 attempt 归集（幂等：同指纹零写入）；超上限部分如实 skipped。 */
export async function recomputeRequirementStats(
  requirementId: number, opts?: { taskId?: string | null },
): Promise<{ results: AttemptFactDto[]; collected: number; failed: number; skipped: number }> {
  let rows: ExecCollectRow[];
  if (opts?.taskId) {
    if (!ULID_PATTERN.test(opts.taskId)) throw new AdapterError('任务不属于该需求或尚无终态执行记录，无法补算执行统计');
    const row = await loadExecRow(requirementId, opts.taskId);
    if (!row || row.outcome === 'running' || row.finished_at == null) {
      throw new AdapterError('任务不属于该需求或尚无终态执行记录，无法补算执行统计');
    }
    rows = [row];
  } else {
    rows = await query<ExecCollectRow>(
      `SELECT ${EXEC_COLS} FROM requirement_execution WHERE requirement_id = $1 AND channel = 'team' ` +
      "AND outcome IN ('success','failed','cancelled') AND finished_at IS NOT NULL ORDER BY attempt ASC, id ASC",
      [requirementId]);
  }
  if (!rows.length) throw new AdapterError('该需求暂无团队任务执行记录，无法补算执行统计');
  const results: AttemptFactDto[] = [];
  let collected = 0; let failed = 0;
  const batch = rows.slice(0, MAX_RECOMPUTE_ATTEMPTS);
  const skipped = rows.length - batch.length;
  for (const row of batch) {
    try {
      const dto = await collectAttempt(row);
      results.push(dto);
      if (dto.collectState === 'collected') collected++; else failed++;
    } catch (e) {
      failed++;
      console.warn(`[execution-stats] 补算单 attempt 失败（继续其余）taskId=${row.task_id}：${errMsg(e)}`);
    }
  }
  return { results, collected, failed, skipped };
}

/** 入口②：失败重试（立即重试本需求全部失败留痕行；自动退避重试由 poller 承担）。
 *  重试次数与失败原因留痕可查（retryCount/lastError/nextRetryAt）。 */
export async function retryFailedRequirementStats(
  requirementId: number,
): Promise<{ retried: number; results: AttemptFactDto[] }> {
  const failedFacts = await query<FactRow>(
    "SELECT * FROM execution_attempt_stats WHERE requirement_id = $1 AND collect_state = 'failed' ORDER BY id ASC",
    [requirementId]);
  const results: AttemptFactDto[] = [];
  for (const f of failedFacts) {
    const exec = await loadExecRow(requirementId, f.attempt_id);
    if (!exec) continue;   // 执行行已删（需求删除级联）：跳过
    try {
      results.push(await collectAttempt(exec));
    } catch (e) {
      console.warn(`[execution-stats] 失败重试单 attempt 异常（继续其余）taskId=${f.attempt_id}：${errMsg(e)}`);
    }
  }
  return { retried: results.length, results };
}

/* ---------------- 历史回填作业（时间窗 + 需求范围 + 进度/结果统计） ---------------- */

interface JobRow {
  id: string | number;
  project_id: number;
  window_start: string | Date | null;
  window_end: string | Date | null;
  scope: { requirementIds?: number[] } | null;
  state: string;
  owner_pod: string | null;
  total: number;
  processed: number;
  collected: number;
  failed: number;
  skipped: number;
  last_error: string | null;
  created_by: string;
  created_at: string | Date;
  updated_at: string | Date;
  finished_at: string | Date | null;
}

function jobToDto(r: JobRow): BackfillJobDto {
  return {
    jobId: Number(r.id),
    projectId: Number(r.project_id),
    windowStart: iso(r.window_start),
    windowEnd: iso(r.window_end),
    scope: r.scope ?? {},
    state: r.state,
    total: Number(r.total),
    processed: Number(r.processed),
    collected: Number(r.collected),
    failed: Number(r.failed),
    skipped: Number(r.skipped),
    lastError: r.last_error,
    createdBy: r.created_by,
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
    finishedAt: iso(r.finished_at),
  };
}

/** 入口③创建：登记 pending 作业（leader poller 认领执行；多副本守卫 UPDATE 单活）。 */
export async function createBackfillJob(
  projectId: number, input: { from?: string | null; to?: string | null; requirementIds?: number[] }, createdBy: string,
): Promise<BackfillJobDto> {
  const fromMs = input.from ? msOf(input.from) : null;
  const toMs = input.to ? msOf(input.to) : null;
  if (input.from && fromMs == null) throw new AdapterError('回填时间窗起点格式非法');
  if (input.to && toMs == null) throw new AdapterError('回填时间窗终点格式非法');
  if (fromMs != null && toMs != null && fromMs >= toMs) throw new AdapterError('回填时间窗起点必须早于终点');
  const scope = { requirementIds: input.requirementIds ?? [] };
  const row = await queryOne<JobRow>(
    'INSERT INTO execution_stats_backfill_job (project_id, window_start, window_end, scope, created_by) ' +
    'VALUES ($1,$2,$3,$4::jsonb,$5) RETURNING *',
    [projectId, fromMs != null ? new Date(fromMs).toISOString() : null, toMs != null ? new Date(toMs).toISOString() : null,
      JSON.stringify(scope), createdBy]);
  if (!row) throw new AdapterError('回填作业登记失败（无返回行）');
  return jobToDto(row);
}

/** 作业查询（项目边界强制；跨项目不可见 → undefined → 路由 404） */
export async function getBackfillJob(projectId: number, jobId: number): Promise<BackfillJobDto | undefined> {
  const row = await queryOne<JobRow>(
    'SELECT * FROM execution_stats_backfill_job WHERE id = $1 AND project_id = $2', [jobId, projectId]);
  return row ? jobToDto(row) : undefined;
}

export async function listBackfillJobs(projectId: number, limit = 20): Promise<BackfillJobDto[]> {
  const rows = await query<JobRow>(
    'SELECT * FROM execution_stats_backfill_job WHERE project_id = $1 ORDER BY id DESC LIMIT $2', [projectId, limit]);
  return rows.map(jobToDto);
}

/* ---------------- FE 消费契约收口（candidate 集成；docs/design/2026-12-28-req-2026-1771-e02-fe-stats.md §2） ----------------
 * 项目级路径 + requirementCode 查询；DTO 形状按 FE 冻结稿对齐（roles/instances/segments/collection）。
 * 纪律不变：只读预计算落库表、零 SLS/零上游；Token 单一来源（角色/实例级无归属拆分 → null 显「—」不造数）；
 * activeMs 一律服务端预计算并集值透传；未知角色单列；三态独立 missing 清单。 */

/** 未采集（无事实行）提示文案（FE not_collected 态 reason） */
export const DETAIL_NOT_COLLECTED = '该需求尚未归集执行统计：可按需求补算发起归集（幂等，不重复计数）';

export interface FeInstanceAgg {
  agentId: string | null;
  displayName: string | null;
  boundaryKind: 'create' | 'reassign' | 'takeover' | null;
  activeMs: number | null;
  tokenTotal: number | null;
  attemptCount: number;
  missingReason: string | null;
  segments: RoleSegment[];
}

export interface FeRoleAgg {
  role: string;
  roleLabel: string;
  activeMs: number | null;
  tokenTotal: number | null;
  attemptCount: number;
  instances: FeInstanceAgg[];
}

export interface FeExecutionStatsDto {
  requirementCode: string;
  /** 数字版本（FE 渲染 'v'+n；COMPUTE_VERSION 'v1' → 1） */
  computeVersion: number;
  collectedAt: string | null;
  window: { startAt: string; endAt: string } | null;
  totals: { requirementCount: number; attemptCount: number; activeMs: number | null; tokenTotal: number | null } | null;
  roles: FeRoleAgg[] | null;
  collection: {
    state: 'completed' | 'running' | 'failed' | 'not_collected';
    truncated: boolean;
    retryCount: number | null;
    lastError: string | null;
    missing: Array<{ kind: 'truncated' | 'forbidden' | 'not_collected'; reason: string }>;
  };
}

const feComputeVersion = (): number => {
  const n = Number(COMPUTE_VERSION.replace(/^v/, ''));
  return Number.isFinite(n) ? n : 1;
};

/** 项目内按需求编号解析（跨项目不可见 → undefined → 路由 404，不泄露存在性） */
async function resolveRequirementByCode(projectId: number, requirementCode: string): Promise<{ id: number; code: string } | undefined> {
  return await queryOne<{ id: number; code: string }>(
    'SELECT id, code FROM requirement WHERE code = $1 AND project_id = $2', [requirementCode, projectId]);
}

/** FE 聚合查询（GET /api/projects/:pid/execution-stats?requirementCode=…）：只读事实表组装契约 DTO。 */
export async function getExecutionStatsForFe(projectId: number, requirementCode: string): Promise<FeExecutionStatsDto | undefined> {
  const req = await resolveRequirementByCode(projectId, requirementCode);
  if (!req) return undefined;
  const facts = await query<FactRow>(
    'SELECT * FROM execution_attempt_stats WHERE requirement_id = $1 ORDER BY attempt_no ASC, id ASC',
    [Number(req.id)]);

  if (facts.length === 0) {
    return {
      requirementCode: req.code,
      computeVersion: feComputeVersion(),
      collectedAt: null,
      window: null,
      totals: null,
      roles: null,
      collection: {
        state: 'not_collected', truncated: false, retryCount: null, lastError: null,
        missing: [{ kind: 'not_collected', reason: DETAIL_NOT_COLLECTED }],
      },
    };
  }

  // 窗口/采集时间/总量（预计算值聚合；缺失 null 不造数）
  let startMs: number | null = null; let endMs: number | null = null; let collectedMs: number | null = null;
  let activeSum = 0; let activeKnown = 0; let tokenSum = 0; let tokenKnown = 0;
  let retryMax = 0; let lastError: string | null = null; let lastErrorMs = -1;
  let anyFailed = false; let anyTruncated = false; let anyForbidden = false; let anyTokenUncollected = false;
  for (const f of facts) {
    const ws = msOf(f.window_start); const we = msOf(f.window_end);
    if (ws != null && (startMs == null || ws < startMs)) startMs = ws;
    if (we != null && (endMs == null || we > endMs)) endMs = we;
    const ca = msOf(f.collected_at);
    if (ca != null && (collectedMs == null || ca > collectedMs)) collectedMs = ca;
    const am = numOrNull(f.active_ms);
    if (am != null) { activeSum += am; activeKnown++; }
    const tt = numOrNull(f.token_total);
    if (tt != null) { tokenSum += tt; tokenKnown++; }
    retryMax = Math.max(retryMax, Number(f.retry_count));
    if (f.last_error) {
      const ua = msOf(f.updated_at) ?? 0;
      if (ua >= lastErrorMs) { lastErrorMs = ua; lastError = f.last_error; }
    }
    if (f.collect_state === 'failed') anyFailed = true;
    if (f.events_state === 'truncated') anyTruncated = true;
    if (f.events_state === 'forbidden') anyForbidden = true;
    if (f.token_state === 'uncollected') anyTokenUncollected = true;
  }

  // 角色 × 实例跨 attempt 归并（活跃时间跨 attempt 累加、attempt 内已并集；段证据按时间拼接）
  const roleMap = new Map<string, { role: string; roleLabel: string; activeMs: number; attempts: Set<string>; instances: Map<string, {
    instance: string; displayName: string | null; activeMs: number; attempts: Set<string>; segments: RoleSegment[];
  }> }>();
  for (const f of facts) {
    const roleStats = Array.isArray(f.role_stats) ? f.role_stats : [];
    for (const r of roleStats) {
      let rm = roleMap.get(r.role);
      if (!rm) {
        rm = { role: r.role, roleLabel: r.roleLabel || (r.role === UNKNOWN_ROLE ? UNKNOWN_ROLE_LABEL : r.role), activeMs: 0, attempts: new Set(), instances: new Map() };
        roleMap.set(r.role, rm);
      }
      rm.activeMs += Number(r.activeMs) || 0;
      rm.attempts.add(f.attempt_id);
      let im = rm.instances.get(r.instance);
      if (!im) {
        im = { instance: r.instance, displayName: null, activeMs: 0, attempts: new Set(), segments: [] };
        rm.instances.set(r.instance, im);
      }
      im.activeMs += Number(r.activeMs) || 0;
      im.attempts.add(f.attempt_id);
      if (im.displayName == null && r.displayName != null) im.displayName = r.displayName;
      if (Array.isArray(r.segments)) im.segments.push(...r.segments);
    }
  }
  const roles: FeRoleAgg[] = [...roleMap.values()]
    .sort((a, b) => (a.role === UNKNOWN_ROLE ? 1 : 0) - (b.role === UNKNOWN_ROLE ? 1 : 0) || a.role.localeCompare(b.role))
    .map(rm => ({
      role: rm.role,
      roleLabel: rm.roleLabel,
      activeMs: rm.activeMs,
      tokenTotal: null,   // 角色级无 Token 归属拆分（单一来源为 attempt 级总量）：null 显「—」不造数
      attemptCount: rm.attempts.size,
      instances: [...rm.instances.values()]
        .sort((a, b) => a.instance.localeCompare(b.instance))
        .map(im => {
          const segments = im.segments.sort((x, y) => x.startAt.localeCompare(y.startAt));
          return {
            agentId: im.instance === UNKNOWN_INSTANCE ? null : im.instance,
            displayName: im.displayName,
            boundaryKind: segments.length > 0 ? segments[segments.length - 1].boundaryKind : null,
            activeMs: im.activeMs,
            tokenTotal: null,
            attemptCount: im.attempts.size,
            missingReason: segments.length === 0 ? '无事件证据：活跃时长未知（不记 0）' : null,
            segments,
          };
        }),
    }));

  const missing: FeExecutionStatsDto['collection']['missing'] = [];
  if (anyTruncated) missing.push({ kind: 'truncated', reason: DETAIL_EVENTS_TRUNCATED });
  if (anyForbidden) missing.push({ kind: 'forbidden', reason: DETAIL_EVENTS_FORBIDDEN });
  if (anyTokenUncollected || anyFailed) missing.push({ kind: 'not_collected', reason: anyFailed ? DETAIL_EVENTS_UNCOLLECTED : DETAIL_TOKEN_UNCOLLECTED });

  return {
    requirementCode: req.code,
    computeVersion: feComputeVersion(),
    collectedAt: collectedMs != null ? new Date(collectedMs).toISOString() : null,
    window: startMs != null && endMs != null ? { startAt: new Date(startMs).toISOString(), endAt: new Date(endMs).toISOString() } : null,
    totals: {
      requirementCount: 1,
      attemptCount: facts.length,
      activeMs: activeKnown > 0 ? activeSum : null,
      tokenTotal: tokenKnown > 0 ? tokenSum : null,
    },
    roles,
    collection: {
      state: anyFailed ? 'failed' : 'completed',
      truncated: anyTruncated,
      retryCount: retryMax,
      lastError,
      missing,
    },
  };
}

/** FE 按需求补算（POST /api/projects/:pid/execution-stats/recompute {requirementCode}）：
 *  同步归集（契约允许同步完成 200）；需求不存在/跨项目 → undefined → 路由 404。 */
export async function recomputeRequirementByCode(
  projectId: number, requirementCode: string,
): Promise<{ state: 'completed' | 'failed'; collected: number; failed: number; skipped: number } | undefined> {
  const req = await resolveRequirementByCode(projectId, requirementCode);
  if (!req) return undefined;
  const r = await recomputeRequirementStats(Number(req.id));
  return { state: r.failed > 0 ? 'failed' : 'completed', collected: r.collected, failed: r.failed, skipped: r.skipped };
}

/** FE 回填范围解析：requirementCode → 项目内需求 id（不存在/跨项目 → undefined → 路由 404） */
export async function resolveBackfillRequirementId(projectId: number, requirementCode: string): Promise<number | undefined> {
  const req = await resolveRequirementByCode(projectId, requirementCode);
  return req ? Number(req.id) : undefined;
}

/** 回填作业处理（poller 内；守卫认领 pending/心跳超时 running → 单活；进度逐行落库可查）。
 *  已收集事实幂等跳过（skipped）；预算耗尽留 running 下 tick 续做（失主由新 leader 按心跳超时接管）。 */
async function processBackfillJobs(nowMs: number): Promise<void> {
  const job = await queryOne<JobRow>(
    'UPDATE execution_stats_backfill_job SET state = \'running\', owner_pod = $1, updated_at = NOW() ' +
    'WHERE id = (SELECT id FROM execution_stats_backfill_job WHERE state = \'pending\' ' +
    'OR (state = \'running\' AND updated_at < NOW() - INTERVAL \'10 minutes\') ORDER BY id LIMIT 1) RETURNING *',
    [getProcessIdentity().ownerPod]);
  if (!job) return;
  const jobId = Number(job.id);
  const fromMs = msOf(job.window_start);
  const toMs = msOf(job.window_end);
  const ids = Array.isArray(job.scope?.requirementIds) ? job.scope!.requirementIds!.map(Number).filter(Number.isFinite) : [];
  const conditions = ["e.channel = 'team'", "e.outcome IN ('success','failed','cancelled')", 'e.finished_at IS NOT NULL', 'e.project_id = $1'];
  const params: unknown[] = [job.project_id];
  if (fromMs != null) { params.push(new Date(fromMs).toISOString()); conditions.push(`e.finished_at >= $${params.length}`); }
  if (toMs != null) { params.push(new Date(toMs).toISOString()); conditions.push(`e.finished_at <= $${params.length}`); }
  if (ids.length > 0) { params.push(ids); conditions.push(`e.requirement_id = ANY($${params.length}::bigint[])`); }
  const rows = await query<ExecCollectRow>(
    `SELECT ${EXEC_COLS.split(', ').map(c => 'e.' + c).join(', ')} FROM requirement_execution e WHERE ${conditions.join(' AND ')} ORDER BY e.id ASC`,
    params);
  let processed = 0; let collected = 0; let failed = 0; let skipped = 0;
  const startedAt = Date.now();
  for (const row of rows) {
    if (stopped || Date.now() - startedAt > BACKFILL_TICK_BUDGET_MS) break;
    try {
      const existing = await queryOne<{ collect_state: string }>(
        'SELECT collect_state FROM execution_attempt_stats WHERE attempt_id = $1 AND compute_version = $2',
        [row.task_id, COMPUTE_VERSION]);
      if (existing?.collect_state === 'collected') {
        skipped++;   // 已有事实：幂等跳过不重复归集
      } else {
        const dto = await collectAttempt(row, { nowMs });
        if (dto.collectState === 'collected') collected++; else failed++;
      }
    } catch (e) {
      failed++;
      await queryOne(
        'UPDATE execution_stats_backfill_job SET last_error = $1, updated_at = NOW() WHERE id = $2 RETURNING id',
        [errMsg(e), jobId]).catch(() => undefined);
    }
    processed++;
    await queryOne(
      'UPDATE execution_stats_backfill_job SET total = $1, processed = $2, collected = $3, failed = $4, skipped = $5, updated_at = NOW() WHERE id = $6 RETURNING id',
      [rows.length, processed, collected, failed, skipped, jobId]);
    await new Promise(r => setTimeout(r, BACKFILL_ROW_GAP_MS));
  }
  if (processed >= rows.length) {
    await queryOne(
      "UPDATE execution_stats_backfill_job SET state = 'completed', total = $1, processed = $2, collected = $3, failed = $4, skipped = $5, finished_at = NOW(), updated_at = NOW() WHERE id = $6 RETURNING id",
      [rows.length, processed, collected, failed, skipped, jobId]);
    console.log(`[execution-stats] 回填作业 ${jobId} 完成：共 ${rows.length} 行，归集 ${collected}，失败 ${failed}，幂等跳过 ${skipped}`);
  }
}

/* ---------------- 稳态 poller（background-gate 挂 leader-election 单活；AC13） ---------------- */

let timer: NodeJS.Timeout | null = null;
let stopped = false;
let ticking = false;

/** 失败到期重试（退避 next_retry_at ≤ NOW；留痕 retry_count/last_error 可查） */
async function retryDue(nowMs: number): Promise<void> {
  const rows = await query<ExecCollectRow>(
    `SELECT ${EXEC_COLS.split(', ').map(c => 'e.' + c).join(', ')} FROM requirement_execution e ` +
    'JOIN execution_attempt_stats s ON s.attempt_id = e.task_id AND s.compute_version = $1 ' +
    "WHERE e.channel = 'team' AND s.collect_state = 'failed' AND s.next_retry_at <= NOW() " +
    `ORDER BY s.next_retry_at ASC LIMIT ${STEADY_BATCH}`,
    [COMPUTE_VERSION]);
  for (const row of rows) {
    if (stopped) break;
    try { await collectAttempt(row, { nowMs }); } catch (e) {
      console.warn(`[execution-stats] 到期重试异常（下轮退避续试）taskId=${row.task_id}：${errMsg(e)}`);
    }
  }
}

/** 新终态执行归集（任务结束后异步：无事实行的终态 team 执行行；一 attempt 一行幂等兜底） */
async function collectNew(nowMs: number): Promise<void> {
  const rows = await query<ExecCollectRow>(
    `SELECT ${EXEC_COLS.split(', ').map(c => 'e.' + c).join(', ')} FROM requirement_execution e ` +
    'LEFT JOIN execution_attempt_stats s ON s.attempt_id = e.task_id AND s.compute_version = $1 ' +
    "WHERE e.channel = 'team' AND e.outcome IN ('success','failed','cancelled') AND e.finished_at IS NOT NULL AND s.id IS NULL " +
    `ORDER BY e.finished_at DESC LIMIT ${STEADY_BATCH}`,
    [COMPUTE_VERSION]);
  for (const row of rows) {
    if (stopped) break;
    try { await collectAttempt(row, { nowMs }); } catch (e) {
      console.warn(`[execution-stats] 终态归集异常（下轮续试）taskId=${row.task_id}：${errMsg(e)}`);
    }
  }
}

/** Token 刷新（单一来源自愈）：事实 token 未采集而执行行 usage 已补采落库 → 原位刷新（不新增行） */
async function refreshTokens(nowMs: number): Promise<void> {
  const rows = await query<ExecCollectRow>(
    `SELECT ${EXEC_COLS.split(', ').map(c => 'e.' + c).join(', ')} FROM requirement_execution e ` +
    'JOIN execution_attempt_stats s ON s.attempt_id = e.task_id AND s.compute_version = $1 ' +
    "WHERE e.channel = 'team' AND s.collect_state = 'collected' AND s.token_state = 'uncollected' AND e.usage IS NOT NULL " +
    `ORDER BY e.finished_at DESC LIMIT ${STEADY_BATCH}`,
    [COMPUTE_VERSION]);
  for (const row of rows) {
    if (stopped) break;
    try { await collectAttempt(row, { nowMs }); } catch (e) {
      console.warn(`[execution-stats] Token 刷新异常（下轮续试）taskId=${row.task_id}：${errMsg(e)}`);
    }
  }
}

/** 单 tick（导出供自测注入）：到期重试 → 新终态归集 → Token 刷新 → 回填作业；单飞防重叠 */
export async function runExecutionStatsTick(nowMs?: number): Promise<void> {
  if (stopped || ticking) return;
  ticking = true;
  const now = nowMs ?? Date.now();
  try {
    await retryDue(now);
    await collectNew(now);
    await refreshTokens(now);
    await processBackfillJobs(now);
  } catch (e) {
    console.error('[execution-stats] 轮询失败（不阻塞）：', errMsg(e));
  } finally {
    ticking = false;
  }
}

/** 启动（index.ts 经 backgroundGate.timer 接线：获主启动/失主停表；off 模式原位立即启动） */
export function startExecutionStatsCollector(): void {
  if (timer) return;
  stopped = false;
  timer = setInterval(() => { void runExecutionStatsTick(); }, POLL_MS);
  console.log('[execution-stats] 已启动：执行尝试统计归集（60s 轮询批 5 / 失败退避 5min→6h / 回填单 tick 预算 120s；leader 单活 + 幂等键去重）');
}

/** 优雅停机/失主停表（幂等） */
export function stopExecutionStatsCollector(): void {
  stopped = true;
  if (timer) { clearInterval(timer); timer = null; }
}