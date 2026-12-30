// REQ-2026-1785（产线效能 be-data）：效能聚合数据层编排服务（全只读，零 DB 写、零队列推进、零派单）。
// 父任务 01MAXTTVY5ZMVDFWZN7NDDM109；契约 ./contract.ts（冻结信封）；计时/归纳纯函数 ./timing.ts。
//
// 复用纪律（AC13）：统计/归因/证据全部调用既有服务族，不新建同职责平行服务——
// - requirement-round-service：loadRoundDataContext（轮次行+投入共享读模型，scope 解析与归属）；
// - requirement-round-stats-service：getRoundStats（轮次计数/耗时口径，preloaded 复用同一次取数）；
// - execution-attempt-stats-service：getExecutionStats（预计算事实表，请求路径零 SLS 逐单）+ unionMs（并集）+ DETAIL_NOT_COLLECTED；
// - requirement-observation-service：buildExecObservationFast（usage 快段，5s 预算，独立降级）；
// - requirement-subtask-replay-service：getSubtaskReplay（子任务树/标题/指派分段，dedupeSortEvents 事件去重在其内）；
// - collab-attribution-service：buildCollabAttribution（等待区间+工具 span，spanId 去重/脱敏在其内）+ WAIT_KIND_LABELS；
// - requirement-evidence-service：buildReviewEvidence（复盘使用证据，仅存在复盘行时调用，独立降级）；
// - team-config-snapshot-service：listTeamConfigSnapshots（派发时配置快照=角色归纳权威+证据引用）；
// - review-fix-evidence-service：listDefects（E08 评审缺陷事实）；optimization-suggestion-service：listSuggestions（E09 建议）。
//
// 降级纪律：持久化事实为骨干（恒可用）；实时通道（回放/归因/观测/复盘证据）并行 best-effort，
// 单通道失败/超预算仅降级该段并 notes 披露（DETAIL_NOT_COLLECTED 语义），绝不伪造数据、绝不 500。
// 权限与项目隔离在路由层（findRequirement 404 优先 + requireProjectRole(viewer) + 项目边界）；
// taskId 归属复用 assertRequirementTeamTaskOwned（W5 同口径）；ULID 守卫先于插值。
// 凭证仅内存流转（既有服务内部纪律），本层 DTO 只出口脱敏白名单投影。

import { query, queryOne } from '../../db/pool';
import { AdapterError } from '../../domain/ports';
import {
  loadRoundDataContext, type RoundDataContext, type RoundRow,
} from '../requirement-round-service';
import { getRoundStats } from '../requirement-round-stats-service';
import {
  getExecutionStats, unionMs, DETAIL_NOT_COLLECTED,
  type AttemptFactDto, type ExecutionStatsDto, type SubtaskFactDto,
} from '../execution-attempt-stats-service';
import { buildExecObservationFast } from '../requirement-observation-service';
import { getSubtaskReplay, type SubtaskReplayDto } from '../requirement-subtask-replay-service';
import { buildCollabAttribution, WAIT_KIND_LABELS, type CollabAttributionDto, type ToolOpDto } from '../collab-attribution-service';
import { buildReviewEvidence } from '../requirement-evidence-service';
import { listTeamConfigSnapshots, type TeamConfigSnapshotDto } from '../team-config-snapshot-service';
import { listDefects, type DefectDto } from '../review-fix-evidence-service';
import { listSuggestions, type SuggestionDto } from '../optimization-suggestion-service';
import { assertRequirementTeamTaskOwned } from '../requirement-team-service';
import type { AgentcoreTeamAgent } from '../../adapters/agentcore';
import {
  computeTiming, buildCoarse, deriveCriticalPath, induceStages, dedupeTrackSegments,
  msOfIso, isoOfMs, relatedRolesDuring, unionIntervals,
  type Interval, type StageStepInput, type CoarseInput,
} from './timing';
import { getAlSection } from './al-section';
import {
  EFFICIENCY_TIMING_NOTES, EFFICIENCY_SUMMARY_NOTES,
  TECH_EXCERPT_MIN_FILTER_MS, SUMMARY_IDS_MAX,
  type EfficiencySummaryDto, type EfficiencySummariesResult, type EfficiencyAnalysisDto,
  type EfficiencyScope, type EfficiencyOverall,
  type EfficiencyOperation, type TechExcerptLine,
  type EfficiencyEvidenceRef, type EfficiencyTrackSegment,
  type EfficiencyAnalysisStatus,
} from './contract';

/** 需求行最小投影（路由 findRequirement 结果结构化满足；不依赖未导出类型） */
export interface EfficiencyRequirementRow {
  id: number;
  code: string;
  project_id: number;
  title: string;
  status: string;
  priority: string;
  sent_at: string | null;
  completed_at: string | null;
  team_task_id: string | null;
}

/** 执行行最小投影（归属/在途/终态裁决） */
interface ExecRow {
  task_id: string; channel: 'team' | 'solo'; attempt: number; outcome: string;
  sent_at: string | null; finished_at: string | null; team_name: string | null;
}

const ULID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/;
/** 实时通道总预算（1680 请求级预算同范式；超预算在途通道收敛降级，底层只读查询不被取消） */
const LIVE_BUDGET_MS = 30_000;
/** 摘要批量并发上限（限 DB 查询面） */
const SUMMARY_CONCURRENCY = 4;
/** 证据引用出口上限（防载荷膨胀；超出如实披露） */
const EVIDENCE_REFS_MAX = 200;
const TECH_LINES_MAX = 200;
const EVENT_REFS_MAX = 30;
const SPAN_REFS_MAX = 30;

const iso = (v: string | Date | null | undefined): string | null => (v == null ? null : new Date(v).toISOString());

/* ---------------- 通用小工具 ---------------- */

/** 请求级截止竞赛（1680 raceDeadline 同范式；底层 Promise 不被取消，附 catch 防未处理拒绝） */
function withDeadline<T>(p: Promise<T>, deadline: number, label: string): Promise<T> {
  const remain = deadline - Date.now();
  if (remain <= 0) {
    p.catch(() => { /* 底层只读不被取消 */ });
    return Promise.reject(new AdapterError(`${label}预算耗尽`));
  }
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new AdapterError(`${label}预算耗尽`)), remain);
    timer.unref?.();
    p.then(
      v => { clearTimeout(timer); resolve(v); },
      e => { clearTimeout(timer); reject(e); },
    );
  });
}

type ChannelResult<T> = { ok: true; value: T } | { ok: false; note: string };

/** 实时通道独立裁决：失败/超预算 → 降级 note（AdapterError 中文文案用户可见；其余错误仅取分类，不夹带响应正文） */
async function runChannel<T>(p: Promise<T> | null, deadline: number, label: string, skipNote?: string): Promise<ChannelResult<T>> {
  if (!p) return { ok: false, note: skipNote ?? `${label}未执行` };
  try {
    return { ok: true, value: await withDeadline(p, deadline, label) };
  } catch (e) {
    const detail = e instanceof AdapterError ? e.message : '连接异常';
    return { ok: false, note: `${label}不可用：${detail}（已降级，不影响其他段，不造数）` };
  }
}

/** 简单并发池（摘要批量；保持输入顺序） */
async function mapPool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const i = cursor++;
      out[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return out;
}

async function loadExecRows(requirementId: number): Promise<ExecRow[]> {
  return await query<ExecRow>(
    'SELECT task_id, channel, attempt, outcome, sent_at, finished_at, team_name FROM requirement_execution WHERE requirement_id = $1 ORDER BY attempt ASC, id ASC',
    [requirementId]);
}

/* ---------------- 列表汇总（按页批量；持久化事实，零上游/零 SLS） ---------------- */

const SUGGESTION_STATE_RANK: Record<string, number> = { invoked: 0, loaded: 1, configured: 2 };
const SEVERITY_RANK: Record<string, number> = { '阻断': 0, blocker: 0, critical: 1, '严重': 1, major: 2, '一般': 3, minor: 4 };

/** 最重要发现：E09 建议（非 stale，invoked>loaded>configured，最新优先）→ E08 未验证缺陷（严重度优先）→ null */
async function resolveTopFinding(projectId: number, requirementId: number, notes: string[]): Promise<string | null> {
  let suggestions: SuggestionDto[] = [];
  try {
    suggestions = await listSuggestions(projectId, requirementId);
  } catch {
    notes.push('优化建议读取失败：最重要发现降级未知（不造数）');
    return null;
  }
  const fresh = suggestions.filter(s => !s.stale);
  fresh.sort((a, b) => (SUGGESTION_STATE_RANK[a.state] ?? 9) - (SUGGESTION_STATE_RANK[b.state] ?? 9)
    || Date.parse(b.generatedAt) - Date.parse(a.generatedAt));
  if (fresh.length > 0) return fresh[0].title;
  let defects: DefectDto[] = [];
  try {
    defects = (await listDefects(projectId, { requirementId, page: 1, pageSize: 100 })).items;
  } catch {
    notes.push('评审缺陷读取失败：最重要发现降级未知（不造数）');
    return null;
  }
  const open = defects.filter(d => d.state === 'open');
  open.sort((a, b) => (SEVERITY_RANK[(a.severity ?? '').toLowerCase()] ?? 5) - (SEVERITY_RANK[(b.severity ?? '').toLowerCase()] ?? 5)
    || Date.parse(b.firstReport?.reportedAt ?? '0') - Date.parse(a.firstReport?.reportedAt ?? '0'));
  return open.length > 0 ? open[0].title : null;
}

/** 行级分析状态裁决（数据层就绪度；口径见 contract EfficiencyAnalysisStatus） */
function resolveAnalysisStatus(
  execRows: ExecRow[], roundStatuses: string[], stats: ExecutionStatsDto, notes: string[],
): EfficiencyAnalysisStatus {
  const running = execRows.some(r => r.outcome === 'running') || roundStatuses.includes('running');
  if (running) return 'running';
  if (execRows.length === 0 && stats.attemptCount === 0) {
    notes.push('无执行记录（无轨迹）：分析状态 none，不造数');
    return 'none';
  }
  const collected = stats.attempts.filter(a => a.collectState === 'collected');
  const failedCollect = stats.attempts.some(a => a.collectState === 'failed');
  const execFailed = execRows.some(r => r.outcome === 'failed');
  if (failedCollect || (execFailed && collected.length === 0)) {
    notes.push('执行统计归集失败或执行失败且无已归集事实：分析状态 failed（可经既有补算/重试端点恢复）');
    return 'failed';
  }
  if (collected.length > 0) return 'ready';
  notes.push(DETAIL_NOT_COLLECTED);
  return 'none';
}

/** 单需求摘要（持久化事实；任何单源失败仅降级该行字段，不使整页失败） */
async function buildSummary(projectId: number, row: EfficiencyRequirementRow): Promise<EfficiencySummaryDto> {
  const requirementId = Number(row.id);
  const notes: string[] = [];
  const [roundCtx, execRows] = await Promise.all([
    loadRoundDataContext(requirementId),
    loadExecRows(requirementId),
  ]);
  const roundStats = await getRoundStats(requirementId, roundCtx);
  const stats = await getExecutionStats(requirementId, row.code);

  // 总耗时 = 交付墙钟（completed_at − sent_at，E04 P90 同口径）；在途/取消/缺失 → null + notes
  let totalDurationMs: number | null = null;
  const sentMs = msOfIso(row.sent_at);
  const completedMs = msOfIso(row.completed_at);
  if (sentMs != null && completedMs != null && completedMs >= sentMs) {
    totalDurationMs = completedMs - sentMs;
  } else if (row.status === 'cancelled') {
    notes.push('需求已取消：总耗时未知（不伪造零耗时）');
  } else if (execRows.some(r => r.outcome === 'running') || roundStats.statusCounts.running > 0) {
    notes.push('进行中：总耗时待完成后核算（当前未知，不造数）');
  } else if (sentMs == null) {
    notes.push('缺少首次下发时间（sent_at）：总耗时未知（不记 0）');
  } else {
    notes.push('缺少完成时间：总耗时未知（不记 0）');
  }

  const roundsCount = roundStats.roundCount > 0 ? roundStats.roundCount : null;
  if (roundsCount == null) notes.push('无轮次行（single/存量需求）：轮次数未知（不造数）');

  const analysisStatus = resolveAnalysisStatus(execRows, roundStats.rounds.map(r => r.status), stats, notes);
  const topFinding = await resolveTopFinding(projectId, requirementId, notes);
  if (topFinding == null) notes.push('暂无最重要发现证据（E09 建议/E08 缺陷均无）：显未知，不猜测');

  return { requirementId, code: row.code, totalDurationMs, analysisStatus, topFinding, roundsCount, notes };
}

/** GET summaries 服务层：项目边界内批量（跨项目/不存在 id 不返回，仅计数披露） */
export async function getEfficiencySummaries(projectId: number, ids: number[]): Promise<EfficiencySummariesResult> {
  const unique = [...new Set(ids)].slice(0, SUMMARY_IDS_MAX);
  const notes: string[] = [...EFFICIENCY_SUMMARY_NOTES];
  if (unique.length === 0) return { projectId, items: [], missingCount: 0, notes };
  const rows = await query<EfficiencyRequirementRow>(
    'SELECT id, code, project_id, title, status, priority, sent_at, completed_at, team_task_id FROM requirement WHERE project_id = $1 AND id = ANY($2::bigint[])',
    [projectId, unique]);
  const items = await mapPool(rows, SUMMARY_CONCURRENCY, r => buildSummary(projectId, r));
  items.sort((a, b) => unique.indexOf(a.requirementId) - unique.indexOf(b.requirementId));
  const missingCount = unique.length - rows.length;
  if (missingCount > 0) notes.push(`${missingCount} 个需求 id 未在本项目命中（不存在或跨项目）：不返回、不泄露存在性`);
  return { projectId, items, missingCount, notes };
}

/* ---------------- 统一分析（双粒度同构） ---------------- */

export interface EfficiencyAnalysisQuery {
  g: 'round' | 'task';
  roundNo?: number | null;
  attempt?: number | null;
  taskId?: string | null;
}

interface ResolvedScope {
  scope: EfficiencyScope;
  round: RoundRow | null;
  exec: ExecRow | null;
  notes: string[];
}

/** scope 解析（g=task 归属校验复用 W5；g=round 轮次/尝试解析，legacy 无轮次行降级） */
async function resolveScope(
  req: EfficiencyRequirementRow, q: EfficiencyAnalysisQuery, roundCtx: RoundDataContext, execRows: ExecRow[],
): Promise<ResolvedScope> {
  const notes: string[] = [];
  const requirementId = Number(req.id);
  const base = {
    g: q.g, roundNo: null as number | null, attempt: null as number | null,
    taskId: null as string | null, channel: null as 'team' | 'solo' | null,
    teamName: null as string | null, status: null as string | null,
    startedAt: null as string | null, finishedAt: null as string | null, running: false,
  };
  const fillFromExec = (exec: ExecRow | null, round: RoundRow | null) => {
    base.taskId = exec?.task_id ?? round?.task_id ?? null;
    base.channel = exec?.channel ?? round?.channel ?? null;
    base.teamName = exec?.team_name ?? round?.team_name ?? null;
    base.attempt = exec ? Number(exec.attempt) : (round && Number(round.attempt) > 0 ? Number(round.attempt) : null);
    base.status = round?.status ?? exec?.outcome ?? null;
    base.startedAt = iso(exec?.sent_at) ?? iso(round?.started_at);
    base.finishedAt = iso(exec?.finished_at) ?? iso(round?.finished_at);
    base.running = exec ? exec.outcome === 'running' : round?.status === 'running';
  };

  if (q.g === 'task') {
    const taskId = q.taskId?.trim() ?? '';
    if (!taskId) throw new AdapterError('g=task 必须携带 taskId');
    if (ULID_PATTERN.test(taskId)) {
      // 团队任务归属校验（W5 同口径，复用既有守卫；非本需求 → 422）
      await assertRequirementTeamTaskOwned(requirementId, req.team_task_id, taskId, '任务不属于该需求，不能查询其效能分析');
    } else if (/^[0-9]+$/.test(taskId)) {
      const owned = execRows.some(r => r.channel === 'solo' && r.task_id === taskId);
      if (!owned) throw new AdapterError('任务不属于该需求，不能查询其效能分析');
    } else {
      throw new AdapterError('任务 ID 非法（非团队任务 ULID/单兵数字 id）');
    }
    const exec = execRows.find(r => r.task_id === taskId) ?? null;
    // 轮次归属（事件映射优先/legacy → null，与 loadRoundInvestments 同口径）
    let round: RoundRow | null = null;
    for (const r of roundCtx.rows) {
      const inv = roundCtx.byRound.get(Number(r.round_no));
      if (inv?.attemptTaskIds.includes(taskId)) { round = r; break; }
    }
    base.roundNo = round ? Number(round.round_no) : null;
    if (!round) notes.push('该任务未归属轮次（轮次机制之前的历史执行）：roundNo 未知，不造数');
    fillFromExec(exec, round);
    if (!exec) notes.push('该任务尚无执行行：起止时间以轮次行为准（缺失显未知）');
    return { scope: base, round, exec, notes };
  }

  // g=round
  if (roundCtx.rows.length === 0) {
    if (q.roundNo != null) throw new AdapterError(`第 ${q.roundNo} 轮不存在`);
    notes.push('无轮次行（single/存量需求）：按执行历史解析（roundNo 未知，不造数）');
    const exec = q.attempt != null
      ? execRows.find(r => Number(r.attempt) === q.attempt) ?? null
      : execRows[execRows.length - 1] ?? null;
    if (q.attempt != null && !exec) throw new AdapterError(`尝试 ${q.attempt} 不存在`);
    fillFromExec(exec, null);
    if (!exec) notes.push('该需求暂无执行记录：分析信封降级为空（不造数）');
    return { scope: base, round: null, exec, notes };
  }
  const roundNo = q.roundNo ?? Number(roundCtx.rows[roundCtx.rows.length - 1].round_no);
  const round = roundCtx.rows.find(r => Number(r.round_no) === roundNo) ?? null;
  if (!round) throw new AdapterError(`第 ${roundNo} 轮不存在`);
  base.roundNo = roundNo;
  const inv = roundCtx.byRound.get(roundNo)!;
  const attributed = execRows.filter(r => inv.attemptTaskIds.includes(r.task_id));
  let exec: ExecRow | null;
  if (q.attempt != null) {
    exec = attributed.find(r => Number(r.attempt) === q.attempt) ?? null;
    if (!exec) throw new AdapterError(`第 ${roundNo} 轮尝试 ${q.attempt} 不存在`);
  } else {
    exec = attributed[attributed.length - 1] ?? execRows.find(r => r.task_id === round.task_id) ?? null;
  }
  fillFromExec(exec, round);
  if (!exec && !round.task_id) notes.push('该轮尚未派发：无执行证据，分析信封降级为空（不造数）');
  return { scope: base, round, exec, notes };
}

/* ---------------- 角色快照（配置快照权威 → 当前团队行回落） ---------------- */

async function loadRoleAgents(
  projectId: number, requirementId: number, taskId: string | null, channel: 'team' | 'solo' | null,
): Promise<{ agents: AgentcoreTeamAgent[]; snapshots: TeamConfigSnapshotDto[]; note: string | null }> {
  if (channel !== 'team' || !taskId) return { agents: [], snapshots: [], note: null };
  const snapshots = await listTeamConfigSnapshots(projectId, { requirementId, teamTaskId: taskId });
  const withMembers = snapshots.filter(s => Array.isArray(s.members) && s.members!.length > 0);
  if (withMembers.length > 0) {
    // 派发时快照权威（历史六角色/当前五角色兼容：快照反映当时团队形状）
    const latest = withMembers[withMembers.length - 1];
    const agents: AgentcoreTeamAgent[] = latest.members!.map(m => ({
      agentId: m.id, name: m.name, teamRole: m.kind === 'human' ? 'HUMAN' : 'WORKER', status: 'idle', role: m.role,
    }));
    return { agents, snapshots, note: null };
  }
  // 回落：当前团队行（首行先例 locateLegacyTeamRow）；角色形状可能与派发时不同 → 披露
  const row = await queryOne<{ members: { agents?: AgentcoreTeamAgent[] } | null }>(
    'SELECT members FROM project_agent_team WHERE project_id = $1 ORDER BY id LIMIT 1', [projectId]);
  const agents = row?.members?.agents ?? [];
  return {
    agents, snapshots,
    note: agents.length > 0
      ? '无派发时配置快照成员：角色归纳使用当前团队快照（可能与派发时形状不同，已披露）'
      : '无团队角色快照：阶段归纳仅按标题正则/未分类降级（不造角色）',
  };
}

/* ---------------- 步骤构建（回放优先 → 持久化事实回落） ---------------- */

interface BuiltSteps {
  steps: StageStepInput[];
  /** 事实行角色分段（权威计时证据，与回放分段去重合并） */
  factSegments: EfficiencyTrackSegment[];
  notes: string[];
}

/** 回放子任务 → 步骤（标题/状态/指派分段/等待；多次指派=返修可多次，保留全部分段） */
function stepsFromReplay(subtasks: SubtaskReplayDto[], subs: SubtaskFactDto[]): BuiltSteps {
  const notes: string[] = [];
  const steps: StageStepInput[] = [];
  for (const st of subtasks) {
    const segs: EfficiencyTrackSegment[] = [];
    let waitingSum = 0; let waitingKnown = false;
    let startMs: number | null = null; let endMs: number | null = null;
    let lastRole: string | null = null; let lastAgent: string | null = null;
    let userId = ''; let displayName = '';
    const eventRefs: EfficiencyEvidenceRef[] = [];
    for (const seg of st.segments) {
      if (seg.assignee) { userId = seg.assignee.userId; displayName = seg.assignee.displayName; }
      if (seg.roleLabel) lastRole = seg.roleLabel;
      if (seg.agentId) lastAgent = seg.agentId;
      // 指派→接手等待单独记 waitingMs（粗分段起点=活动起点，不含指派等待；等待经 operations 呈现）
      if (seg.waitingMs != null) { waitingSum += seg.waitingMs; waitingKnown = true; }
      // 执行区间 = 首个接手时刻 + executionMs（回放冻结口径）；无接手不造区间
      const ack = seg.events.find(e => e.type === 'subtask_acknowledged' && e.at?.iso);
      const ackMs = msOfIso(ack?.at?.iso);
      if (ackMs != null && seg.executionMs != null && seg.executionMs > 0) {
        const segEnd = ackMs + seg.executionMs;
        segs.push({
          startAt: new Date(ackMs).toISOString(), endAt: new Date(segEnd).toISOString(),
          activeMs: seg.executionMs, role: seg.roleLabel, agentId: seg.agentId,
          boundaryKind: seg.boundaryKind, subtaskId: st.subTaskId,
        });
        if (endMs == null || segEnd > endMs) endMs = segEnd;
        if (startMs == null || ackMs < startMs) startMs = ackMs;
      }
      // 段内事件时间兜底段首/段末（无接手但有事件 → 事件时间证据；不推断执行时长）
      for (const e of seg.events) {
        const t = msOfIso(e.at?.iso);
        if (t != null && (endMs == null || t > endMs)) endMs = t;
        if (t != null && (startMs == null || t < startMs)) startMs = t;
        if (e.type === 'subtask_created' || e.type === 'subtask_revision_requested' || e.type === 'subtask_accepted') {
          if (eventRefs.length < 5) eventRefs.push({ kind: 'task-event', id: e.eventId, at: e.at?.iso ?? null, note: e.label });
        }
      }
    }
    const subFact = subs.find(s => s.subtaskId === st.subTaskId);
    const stepNotes: string[] = [];
    if (st.currentTitle == null && st.segments.every(s => s.titleAtAssignment == null)) {
      stepNotes.push('子任务标题缺失：显未知（不造数）');
    }
    if (segs.length === 0) stepNotes.push('无接手事件：执行时长未知（不推断等待）');
    steps.push({
      key: st.subTaskId,
      subtaskId: st.subTaskId,
      name: st.currentTitle ?? st.segments.find(s => s.titleAtAssignment)?.titleAtAssignment ?? null,
      userId, displayName,
      role: lastRole, agentId: lastAgent,
      status: st.currentStatus,
      startMs, endMs,
      waitingMs: waitingKnown ? waitingSum : null,
      executionMs: segs.length > 0 ? unionMs(segs.map(s => ({ start: Date.parse(s.startAt), end: Date.parse(s.endAt) }))) : null,
      segments: segs,
      evidenceRefs: [
        ...eventRefs,
        ...(subFact ? [{ kind: 'subtask-stats' as const, id: `${subFact.attemptId}:${subFact.subtaskId}`, at: null, note: '执行统计子任务事实' }] : []),
      ],
      notes: stepNotes,
    });
  }
  return { steps, factSegments: [], notes };
}

/** 持久化事实回落步骤（回放不可用：标题/状态未知 → null + notes；计时证据仍来自事实行分段） */
function stepsFromFacts(facts: AttemptFactDto[], subs: SubtaskFactDto[]): BuiltSteps {
  const notes: string[] = ['子任务回放不可用：步骤标题/状态降级未知（计时证据仍来自执行统计事实行）'];
  const factSegments: EfficiencyTrackSegment[] = [];
  for (const f of facts) {
    for (const r of f.roleStats) {
      for (const s of r.segments ?? []) {
        factSegments.push({
          startAt: s.startAt, endAt: s.endAt, activeMs: s.activeMs,
          role: r.role === 'unknown' ? null : r.role, agentId: r.instance === 'unknown' ? null : r.instance,
          boundaryKind: s.boundaryKind, subtaskId: s.subtaskId,
        });
      }
    }
  }
  const bySub = new Map<string, EfficiencyTrackSegment[]>();
  for (const s of factSegments) {
    const key = s.subtaskId ?? '';
    const arr = bySub.get(key);
    if (arr) arr.push(s); else bySub.set(key, [s]);
  }
  const steps: StageStepInput[] = [];
  const subIds = subs.length > 0 ? subs.map(s => s.subtaskId) : [...bySub.keys()];
  for (const subId of subIds) {
    const segs = dedupeTrackSegments(bySub.get(subId) ?? []);
    const sub = subs.find(s => s.subtaskId === subId);
    const starts = segs.map(s => msOfIso(s.startAt)).filter((x): x is number => x != null);
    const ends = segs.map(s => msOfIso(s.endAt)).filter((x): x is number => x != null);
    steps.push({
      key: subId || `attempt:${sub?.attemptId ?? 'unknown'}`,
      subtaskId: subId || null,
      name: null,
      userId: '', displayName: '',
      role: sub?.roleLabel ?? segs.find(s => s.role)?.role ?? null,
      agentId: sub?.agentId ?? segs.find(s => s.agentId)?.agentId ?? null,
      status: null,
      startMs: starts.length > 0 ? Math.min(...starts) : null,
      endMs: ends.length > 0 ? Math.max(...ends) : null,
      waitingMs: null,
      executionMs: segs.length > 0 ? unionMs(segs.map(s => ({ start: Date.parse(s.startAt), end: Date.parse(s.endAt) }))) : null,
      segments: segs,
      evidenceRefs: sub ? [{ kind: 'subtask-stats', id: `${sub.attemptId}:${sub.subtaskId}`, at: null, note: '执行统计子任务事实' }] : [],
      notes: ['标题/状态未知（回放不可用）：不造数'],
    });
  }
  if (steps.length === 0 && facts.length > 0) {
    notes.push('事实行无子任务明细：步骤树降级为空（整体计时仍可用）');
  }
  return { steps, factSegments, notes };
}

/* ---------------- 操作耗时 / 技术摘录（归因通道消费） ---------------- */

interface OpBuildInput {
  steps: StageStepInput[];
  tracks: Array<{ role: string | null; startMs: number; endMs: number }>;
  collab: CollabAttributionDto | null;
  replayWaits: Array<{ subtaskId: string | null; name: string; startMs: number | null; endMs: number | null; durationMs: number | null; role: string | null }>;
}

/** 工具操作 → 步骤映射（时刻落在步骤区间内且角色匹配优先；仅时刻匹配回落；无匹配 → null，不猜） */
function mapOpToStep(op: ToolOpDto, steps: StageStepInput[]): StageStepInput | null {
  const atMs = msOfIso(op.at);
  if (atMs == null) return null;
  const inSpan = steps.filter(s => s.startMs != null && s.endMs != null && s.startMs <= atMs && atMs <= s.endMs);
  return inSpan.find(s => s.role != null && op.role !== 'unknown' && s.role === op.role)
    ?? inSpan[0] ?? null;
}

function buildOperations(input: OpBuildInput): { operations: EfficiencyOperation[]; techLines: TechExcerptLine[]; notes: string[] } {
  const notes: string[] = [];
  const operations: EfficiencyOperation[] = [];
  const techLines: TechExcerptLine[] = [];
  const { steps, tracks, collab } = input;

  // 每步骤最长调用（比例细条基准；无调用证据 → null）
  const maxCallByStep = new Map<string, number>();
  const toolOps: ToolOpDto[] = [];
  if (collab) {
    const seenSpan = new Set<string>();
    for (const g of collab.duplicates.groups) {
      for (const op of g.events) {
        // Trace/Span 去重（spanId 唯一；无 spanId 按 at+tool+role 兜底键）
        const key = op.spanId ?? `${op.at}|${op.tool}|${op.role}`;
        if (seenSpan.has(key)) continue;
        seenSpan.add(key);
        toolOps.push(op);
      }
    }
    for (const op of toolOps) {
      if (op.durationMs == null) continue;
      const step = mapOpToStep(op, steps);
      if (!step) continue;
      const cur = maxCallByStep.get(step.key);
      if (cur == null || op.durationMs > cur) maxCallByStep.set(step.key, op.durationMs);
    }
  }

  // 等待区间（归因通道闭合/未闭合全量；未闭合 durationMs=null 不造数）
  const waitItems = collab
    ? collab.waits.items.map(w => ({
      subtaskId: w.subTaskId, name: w.kindLabel,
      startMs: msOfIso(w.startEvent.at), endMs: msOfIso(w.endEvent?.at),
      durationMs: w.durationMs, role: null as string | null,
      refs: [
        { kind: 'task-event' as const, id: w.startEvent.eventId, at: w.startEvent.at, note: w.startEvent.typeLabel },
        ...(w.endEvent ? [{ kind: 'task-event' as const, id: w.endEvent.eventId, at: w.endEvent.at, note: w.endEvent.typeLabel }] : []),
      ],
      closed: w.closed,
    }))
    : input.replayWaits.map(w => ({
      subtaskId: w.subtaskId, name: w.name, startMs: w.startMs, endMs: w.endMs,
      durationMs: w.durationMs, role: w.role,
      refs: [] as EfficiencyEvidenceRef[], closed: w.durationMs != null,
    }));
  for (const w of waitItems) {
    const step = steps.find(s => s.subtaskId === w.subtaskId) ?? null;
    const ownRole = w.role ?? step?.role ?? null;
    operations.push({
      key: `wait:${w.subtaskId ?? 'top'}:${w.startMs ?? 'na'}:${operations.length}`,
      kind: 'wait',
      subtaskId: w.subtaskId,
      stepName: step?.name ?? null,
      name: w.name,
      role: ownRole,
      startAt: isoOfMs(w.startMs),
      endAt: isoOfMs(w.endMs),
      durationMs: w.durationMs,
      maxCallMs: step ? maxCallByStep.get(step.key) ?? null : null,
      relatedRoles: relatedRolesDuring(w.startMs, w.endMs, tracks, ownRole),
      outcome: null,
      evidenceRefs: w.refs,
    });
    if (!w.closed) notes.push('存在未闭合等待区间：时长未知（不按当前时间推断计入）');
  }

  // 瞬时调用（工具 span 脱敏投影；commandPreview/errorMessage 已由归因服务脱敏截断）
  if (collab) {
    for (const op of toolOps) {
      const step = mapOpToStep(op, steps);
      const startMs = msOfIso(op.at);
      const endMs = startMs != null && op.durationMs != null ? startMs + op.durationMs : null;
      operations.push({
        key: `call:${op.spanId ?? `${op.at}|${op.tool}`}`,
        kind: 'call',
        subtaskId: step?.subtaskId ?? null,
        stepName: step?.name ?? null,
        name: op.tool,
        role: op.role === 'unknown' ? null : op.role,
        startAt: op.at,
        endAt: isoOfMs(endMs),
        durationMs: op.durationMs,
        maxCallMs: step ? maxCallByStep.get(step.key) ?? null : null,
        relatedRoles: relatedRolesDuring(startMs, endMs, tracks, op.role === 'unknown' ? null : op.role),
        outcome: op.outcome,
        evidenceRefs: [{ kind: 'span', id: op.spanId, at: op.at, note: op.traceId ? `trace:${op.traceId}` : null }],
      });
    }
    // 技术摘录：异常线索优先（失败 span），其余按最长调用降序；上限如实披露
    const failures = collab.toolFailures.items;
    const failureBySpan = new Map(failures.map(f => [f.spanId ?? '', f]));
    const ordered = [...toolOps].sort((a, b) => {
      const fa = a.outcome === 'failed' ? 0 : 1; const fb = b.outcome === 'failed' ? 0 : 1;
      return fa - fb || (b.durationMs ?? 0) - (a.durationMs ?? 0);
    });
    for (const op of ordered) {
      if (techLines.length >= TECH_LINES_MAX) {
        notes.push(`技术摘录达出口上限（${TECH_LINES_MAX} 行）：仅保留异常线索与最长调用（如实截断）`);
        break;
      }
      const step = mapOpToStep(op, steps);
      const f = op.spanId ? failureBySpan.get(op.spanId) : undefined;
      const textParts = [op.tool];
      if (op.commandPreview) textParts.push(op.commandPreview);
      if (f?.errorKind) textParts.push(`[${f.errorKind}]`);
      if (f?.errorMessage) textParts.push(f.errorMessage);
      techLines.push({
        key: `tech:${op.spanId ?? `${op.at}|${op.tool}`}`,
        at: op.at,
        role: op.role === 'unknown' ? null : op.role,
        subtaskId: step?.subtaskId ?? null,
        text: textParts.join(' ').slice(0, 1200),
        durationMs: op.durationMs,
        isError: op.outcome === 'failed',
        errorKind: f?.errorKind ?? null,
        ref: { kind: 'span', id: op.spanId, at: op.at, note: op.traceId ? `trace:${op.traceId}` : null },
      });
    }
    if (collab.duplicates.truncated) notes.push('工具 span 达读取上限：技术摘录/操作统计不完整（归因服务已披露）');
    if (collab.waits.state !== 'ok' && collab.waits.state !== 'empty') {
      notes.push(`等待通道降级（${collab.waits.state}）：等待区间可能不完整（${collab.waits.detail ?? '未采集'}）`);
    }
  } else {
    notes.push('工具调用证据未采集（DETAIL_NOT_COLLECTED 语义）：瞬时调用操作与技术摘录降级为空，不造数');
  }

  operations.sort((a, b) => (a.startAt ?? '9999').localeCompare(b.startAt ?? '9999'));
  return { operations, techLines, notes };
}

/* ---------------- AL 段（be-al 节点真实接入：getAlSection 读 efficiency_al_run；无评估 → none 占位降级） ---------------- */

/* ---------------- 主入口：统一分析信封 ---------------- */

export async function getEfficiencyAnalysis(
  projectId: number, req: EfficiencyRequirementRow, q: EfficiencyAnalysisQuery,
): Promise<EfficiencyAnalysisDto> {
  const start = Date.now();
  const deadline = start + LIVE_BUDGET_MS;
  const requirementId = Number(req.id);
  const topNotes: string[] = [...EFFICIENCY_TIMING_NOTES];

  // 1) 持久化骨干（共享读模型：轮次行+投入一次取数，roundStats 复用）
  const roundCtx = await loadRoundDataContext(requirementId);
  const execRows = await loadExecRows(requirementId);
  const { scope, round, exec, notes: scopeNotes } = await resolveScope(req, q, roundCtx, execRows);
  topNotes.push(...scopeNotes);
  const roundStats = await getRoundStats(requirementId, roundCtx);
  const stats = await getExecutionStats(requirementId, req.code);
  const scopeFacts = scope.taskId ? stats.attempts.filter(a => a.taskId === scope.taskId) : [];
  const scopeSubs = scopeFacts.flatMap(a => a.subtasks ?? []);

  // 2) 计时窗口与角色轨（事实行分段=权威证据；旧行缺分段回落预计算并集值并披露）
  const windowStartMs = msOfIso(scope.startedAt);
  const nowMs = Date.now();
  const windowEndMs = scope.running ? nowMs : msOfIso(scope.finishedAt);
  if (scope.running) topNotes.push('执行在途：墙钟按当前时刻核算（终态后以 finished_at 为准）');
  if (windowStartMs == null) topNotes.push('缺少开始时间证据：墙钟跨度未知（不造数）');
  if (!scope.running && windowEndMs == null) topNotes.push('缺少结束时间证据：墙钟跨度未知（不伪造零耗时）');

  const factSegments: EfficiencyTrackSegment[] = [];
  for (const f of scopeFacts) {
    for (const r of f.roleStats) {
      for (const s of r.segments ?? []) {
        factSegments.push({
          startAt: s.startAt, endAt: s.endAt, activeMs: s.activeMs,
          role: r.role === 'unknown' ? null : r.role,
          agentId: r.instance === 'unknown' ? null : r.instance,
          boundaryKind: s.boundaryKind, subtaskId: s.subtaskId,
        });
      }
    }
  }
  const tracks: Interval[][] = [];
  const trackRoles: Array<{ role: string | null; startMs: number; endMs: number }> = [];
  const byTrack = new Map<string, Interval[]>();
  for (const s of dedupeTrackSegments(factSegments)) {
    const start = msOfIso(s.startAt); const end = msOfIso(s.endAt);
    if (start == null || end == null || end <= start) continue;
    const key = `${s.role ?? 'unknown'}\u0000${s.agentId ?? 'unknown'}`;
    const arr = byTrack.get(key);
    if (arr) arr.push({ start, end }); else byTrack.set(key, [{ start, end }]);
    trackRoles.push({ role: s.role, startMs: start, endMs: end });
  }
  tracks.push(...byTrack.values());

  const overallNotes: string[] = [];
  let coverage: EfficiencyOverall['coverage'];
  if (scopeFacts.length === 0) {
    coverage = 'none';
    overallNotes.push(DETAIL_NOT_COLLECTED);
    if (scope.channel === 'solo') overallNotes.push('单兵通道无团队事件统计：并行/串行时长未知（墙钟以执行行起止为准，不造数）');
  } else {
    const issues: string[] = [];
    for (const f of scopeFacts) {
      if (f.collectState !== 'collected') issues.push(f.eventsDetail ?? '执行统计归集失败');
      else if (f.eventsState !== 'ok') issues.push(f.eventsDetail ?? `事件流状态 ${f.eventsState}`);
      if (f.coverageState === 'missing') issues.push(f.coverageReason ?? '存在无事件/Trace 覆盖的时间段（不推断为等待）');
      else if (f.coverageState === 'unknown') issues.push(f.coverageReason ?? '采集窗口缺失：无法判定覆盖');
    }
    coverage = issues.length > 0 ? 'partial' : 'ok';
    overallNotes.push(...[...new Set(issues)]);
    if (tracks.length === 0 && scopeFacts.some(f => f.activeMs != null)) {
      overallNotes.push('旧事实行缺分段证据：并行总时长采用归集时预计算并集值（activeMs），串行求和采用角色活跃值（口径披露）');
    }
  }
  // 墙钟跨度恒由窗口核算（与是否有分段证据无关；起止缺失 → null，不造数）
  const wallClockMs = windowStartMs != null && windowEndMs != null && windowEndMs > windowStartMs
    ? windowEndMs - windowStartMs : null;
  // 旧行回落：无分段但有预计算 activeMs → 三值仍给出（并集值透传，不重复累加）
  let timing = { wallClockMs, parallelTotalMs: null as number | null, serialSumMs: null as number | null };
  if (tracks.length > 0) {
    timing = computeTiming(tracks, windowStartMs, windowEndMs);
  } else if (scopeFacts.length > 0) {
    const activeKnown = scopeFacts.filter(f => f.activeMs != null);
    if (activeKnown.length > 0) {
      const parallel = activeKnown.reduce((s, f) => s + (f.activeMs ?? 0), 0);
      const serial = scopeFacts.reduce((s, f) => s + f.roleStats.reduce((x, r) => x + (Number(r.activeMs) || 0), 0), 0);
      timing = { wallClockMs, parallelTotalMs: parallel, serialSumMs: Math.max(serial, parallel) };
    }
  }
  const overall: EfficiencyOverall = { ...timing, coverage, notes: overallNotes };

  // 3) 角色快照 + 实时通道（team 通道；并行 best-effort，独立降级）
  const { agents, snapshots, note: agentsNote } = await loadRoleAgents(projectId, requirementId, scope.taskId, scope.channel);
  if (agentsNote) topNotes.push(agentsNote);
  const isTeam = scope.channel === 'team' && scope.taskId != null && ULID_PATTERN.test(scope.taskId);
  const reviewRow = isTeam
    ? await queryOne<{ id: number; status: string; report_md: string | null; created_at: string }>(
      'SELECT id, status, report_md, created_at FROM agent_review WHERE requirement_id = $1 AND team_task_id = $2 ORDER BY id DESC LIMIT 1',
      [requirementId, scope.taskId])
    : undefined;

  const replayP = isTeam
    ? getSubtaskReplay({
      projectId, requirementId, activeTeamTaskId: req.team_task_id,
      taskId: scope.taskId, page: 1, pageSize: 200,
    })
    : null;
  const collabP = isTeam ? buildCollabAttribution(projectId, requirementId, req.code, { taskId: scope.taskId }) : null;
  const obsP = isTeam ? buildExecObservationFast(projectId, requirementId, scope.taskId) : null;
  const reviewEvidenceP = isTeam && reviewRow
    ? buildReviewEvidence(projectId, requirementId, Number(reviewRow.id), scope.taskId!, reviewRow.report_md)
    : null;
  const [replayR, collabR, obsR, reviewEvidenceR] = await Promise.all([
    runChannel(replayP, deadline, '子任务回放', isTeam ? undefined : '非团队通道：无子任务回放（单兵/未派发降级）'),
    runChannel(collabP, deadline, '协作归因', isTeam ? undefined : '非团队通道：无协作归因（单兵/未派发降级）'),
    runChannel(obsP, deadline, '观测快段', isTeam ? undefined : '非团队通道：无观测快段'),
    runChannel(reviewEvidenceP, deadline, '复盘使用证据', reviewRow ? undefined : '该任务无复盘记录：复盘使用证据未采集（不造数）'),
  ]);
  if (!replayR.ok) topNotes.push(replayR.note);
  if (!collabR.ok) topNotes.push(collabR.note);
  if (!obsR.ok) topNotes.push(obsR.note);
  if (!reviewEvidenceR.ok) topNotes.push(reviewEvidenceR.note);

  // 4) 步骤树（回放优先；事实分段去重合并；回放不可用 → 事实回落）
  let built: BuiltSteps;
  if (replayR.ok) {
    built = stepsFromReplay(replayR.value.subtasks, scopeSubs);
    if (replayR.value.degradedNote) topNotes.push(replayR.value.degradedNote);
    // 合并事实行分段（权威计时；与回放分段同键去重，不重复计时）
    const merged = dedupeTrackSegments([...built.steps.flatMap(s => s.segments), ...factSegments]);
    const bySub = new Map<string, EfficiencyTrackSegment[]>();
    for (const s of merged) {
      const key = s.subtaskId ?? '';
      const arr = bySub.get(key);
      if (arr) arr.push(s); else bySub.set(key, [s]);
    }
    for (const step of built.steps) {
      step.segments = bySub.get(step.subtaskId ?? '') ?? step.segments;
      if (step.segments.length > 0) {
        step.executionMs = unionMs(step.segments.map(s => ({ start: Date.parse(s.startAt), end: Date.parse(s.endAt) })));
        const starts = step.segments.map(s => msOfIso(s.startAt)).filter((x): x is number => x != null);
        const ends = step.segments.map(s => msOfIso(s.endAt)).filter((x): x is number => x != null);
        if (starts.length > 0 && (step.startMs == null || Math.min(...starts) < step.startMs)) step.startMs = Math.min(...starts);
        if (ends.length > 0 && (step.endMs == null || Math.max(...ends) > step.endMs)) step.endMs = Math.max(...ends);
      }
    }
    // 事实行有、回放缺失的子任务（上游快照已删等）→ 事实回落补充（不丢证据）
    const replayIds = new Set(built.steps.map(s => s.subtaskId));
    const missingSubs = scopeSubs.filter(s => !replayIds.has(s.subtaskId));
    if (missingSubs.length > 0) {
      const extra = stepsFromFacts(scopeFacts, missingSubs);
      built.steps.push(...extra.steps);
      topNotes.push(`${missingSubs.length} 个子任务仅存于统计事实（回放缺失）：标题降级未知，计时证据保留`);
    }
  } else {
    built = stepsFromFacts(scopeFacts, scopeSubs);
    topNotes.push(...built.notes);
    if (scopeFacts.length > 0 && coverage === 'ok') coverage = 'partial';
  }
  // 单兵/未派发：无子任务分解 → 执行行整体作为单步骤（结构事实，非造数）
  if (built.steps.length === 0 && exec && scope.channel === 'solo') {
    const s = msOfIso(exec.sent_at); const e = exec.outcome === 'running' ? nowMs : msOfIso(exec.finished_at);
    built.steps.push({
      key: `solo:${exec.task_id}`, subtaskId: null, name: null, userId: '', displayName: '',
      role: null, agentId: null, status: exec.outcome,
      startMs: s, endMs: e, waitingMs: null, executionMs: null,
      segments: s != null && e != null && e > s
        ? [{ startAt: new Date(s).toISOString(), endAt: new Date(e).toISOString(), activeMs: e - s, role: null, agentId: null, boundaryKind: null, subtaskId: null }]
        : [],
      evidenceRefs: [{ kind: 'execution', id: exec.task_id, at: iso(exec.sent_at), note: '单兵执行行' }],
      notes: ['单兵通道无子任务分解：整体执行作为单步骤（无角色轨证据，不造数）'],
    });
    topNotes.push('单兵通道：阶段归纳降级为未分类（无团队角色/子任务标题证据）');
  }

  // 5) 粗时间轴 / 阶段树 / 关键路径
  const coarseInputs: CoarseInput[] = built.steps.map(s => ({
    key: s.key, name: s.name, role: s.role, startMs: s.startMs, endMs: s.endMs,
    subtaskId: s.subtaskId, stage: null, status: s.status, evidenceRefs: s.evidenceRefs,
  }));
  const coarse = buildCoarse(coarseInputs);
  const stages = induceStages(built.steps, agents);
  // 粗分段回填阶段键（点击定位手风琴）
  const stageByStep = new Map<string, string>();
  for (const st of stages) for (const step of st.steps) stageByStep.set(step.key, st.key);
  for (const c of coarse) c.stage = stageByStep.get(c.key) ?? null;
  const criticalPath = deriveCriticalPath(
    built.steps.map(s => ({ key: s.key, name: s.name, role: s.role, startMs: s.startMs, endMs: s.endMs, evidenceRefs: s.evidenceRefs })),
    windowStartMs,
  );

  // 6) 操作耗时 / 技术摘录（归因通道消费；回放等待兜底）
  const replayWaits = replayR.ok
    ? replayR.value.subtasks.flatMap(st => st.segments
      .filter(seg => seg.waitingMs != null && seg.waitingMs > 0 && seg.assignmentAt?.iso)
      .map(seg => ({
        subtaskId: st.subTaskId,
        name: seg.waitingNote === '至首次接手' ? WAIT_KIND_LABELS.ack : '指派等待',
        startMs: msOfIso(seg.assignmentAt!.iso),
        endMs: msOfIso(seg.assignmentAt!.iso) != null && seg.waitingMs != null ? msOfIso(seg.assignmentAt!.iso)! + seg.waitingMs : null,
        durationMs: seg.waitingMs,
        role: seg.roleLabel,
      })))
    : [];
  const { operations, techLines, notes: opNotes } = buildOperations({
    steps: built.steps, tracks: trackRoles,
    collab: collabR.ok ? collabR.value : null,
    replayWaits,
  });
  topNotes.push(...opNotes);

  // 7) 证据引用（脱敏白名单；上限护栏）
  const refs: EfficiencyEvidenceRef[] = [];
  if (scope.taskId) refs.push({ kind: 'execution', id: scope.taskId, at: scope.startedAt, note: `attempt:${scope.attempt ?? '未知'}` });
  if (round) refs.push({ kind: 'round', id: String(round.round_no), at: iso(round.started_at), note: `第${round.round_no}轮·${round.scope}` });
  for (const f of scopeFacts) {
    refs.push({ kind: 'attempt-stats', id: `${f.attemptId}:${f.computeVersion}`, at: f.collectedAt, note: `归集状态:${f.collectState}` });
  }
  for (const s of scopeSubs) refs.push({ kind: 'subtask-stats', id: `${s.attemptId}:${s.subtaskId}`, at: null, note: s.roleLabel ?? '角色未知' });
  for (const snap of snapshots.slice(0, 20)) {
    refs.push({ kind: 'config-snapshot', id: String(snap.id), at: snap.capturedAt, note: `${snap.source}/${snap.bindingEvent}` });
  }
  if (reviewRow) refs.push({ kind: 'agent-review', id: String(reviewRow.id), at: iso(reviewRow.created_at), note: `复盘状态:${reviewRow.status}` });
  if (replayR.ok) {
    let eventRefCount = 0;
    for (const st of replayR.value.subtasks) {
      for (const seg of st.segments) {
        for (const e of seg.events) {
          if (eventRefCount >= EVENT_REFS_MAX) break;
          refs.push({ kind: 'task-event', id: e.eventId, at: e.at?.iso ?? null, note: e.label });
          eventRefCount++;
        }
      }
    }
  }
  if (collabR.ok) {
    let spanRefCount = 0;
    for (const g of collabR.value.duplicates.groups) {
      for (const op of g.events) {
        if (spanRefCount >= SPAN_REFS_MAX) break;
        refs.push({ kind: 'span', id: op.spanId, at: op.at, note: op.tool });
        spanRefCount++;
      }
    }
  }
  // E09 建议 / E08 缺陷（评审证据能力；失败仅降级注记）
  const evidenceNotes: string[] = ['证据为脱敏白名单投影（kind/id/时刻/注记）：原文与凭证绝不出口'];
  try {
    const suggestions = await listSuggestions(projectId, requirementId, scope.taskId ? { taskId: scope.taskId } : {});
    for (const s of suggestions.slice(0, 10)) refs.push({ kind: 'suggestion', id: String(s.id), at: s.generatedAt, note: s.title });
  } catch {
    evidenceNotes.push('优化建议读取失败：建议证据引用降级缺失（不造数）');
  }
  try {
    const defects = (await listDefects(projectId, { requirementId, page: 1, pageSize: 50 })).items;
    for (const d of defects.slice(0, 10)) {
      refs.push({ kind: 'review-defect', id: d.defectKey, at: d.firstReport?.reportedAt ?? null, note: d.title });
      if (d.evidence.opinion) {
        refs.push({ kind: 'review-opinion', id: String(d.evidence.opinion.opinionId ?? ''), at: d.evidence.opinion.at ?? null, note: d.evidence.opinion.opinion ?? null });
      }
    }
  } catch {
    evidenceNotes.push('评审缺陷读取失败：缺陷证据引用降级缺失（不造数）');
  }
  if (obsR.ok) {
    const u = obsR.value.usage;
    if (u.state !== 'ok') evidenceNotes.push(`用量观测降级（${u.state}）：${u.detail ?? '未采集'}（缺失不记 0）`);
  }
  if (reviewEvidenceR.ok) {
    const rv = reviewEvidenceR.value;
    if (rv.degraded) evidenceNotes.push(`复盘使用证据降级（${rv.state}）：${rv.detail ?? '部分证据未知'}`);
    for (const c of rv.mcporterCalls.slice(0, 10)) {
      refs.push({ kind: 'tool-event', id: c.ref.id, at: c.at, note: `${c.server}.${c.tool}` });
    }
  }
  if (refs.length > EVIDENCE_REFS_MAX) {
    evidenceNotes.push(`证据引用达出口上限（${EVIDENCE_REFS_MAX} 条）：已截断（原始事实表可查）`);
    refs.length = EVIDENCE_REFS_MAX;
  }

  // 8) AL 占位 + 信封组装（轮次统计消费：选中轮耗时完整性披露，口径与 getRoundStats 同源）
  if (scope.roundNo != null) {
    const rs = roundStats.rounds.find(r => r.roundNo === scope.roundNo);
    if (rs && rs.durationMs == null) {
      topNotes.push(`选中轮（第${scope.roundNo}轮）耗时不完整（在途/起止缺失）：轮次统计显未知，不造数`);
    }
  }
  // 覆盖度终值回填（回放降级等后续裁决可能将 ok → partial；overall 早期快照需同步）
  overall.coverage = coverage;
  return {
    requirement: {
      id: requirementId, code: req.code, title: req.title, status: req.status, priority: req.priority,
      sentAt: iso(req.sent_at), completedAt: iso(req.completed_at),
    },
    scope,
    overall,
    coarse,
    stages,
    criticalPath,
    operations,
    techExcerpt: {
      lines: techLines,
      minFilterMs: TECH_EXCERPT_MIN_FILTER_MS,
      defaultHidden: true,
      notes: ['技术记录默认隐藏；≥1 分钟筛选由前端按 durationMs 与 minFilterMs 执行；异常线索保留；原文绝不出口'],
    },
    al: await getAlSection(requirementId, { taskId: scope.taskId, roundNo: scope.roundNo, attempt: scope.attempt }),
    evidence: { refs, notes: evidenceNotes },
    generatedAt: new Date(start).toISOString(),
    notes: topNotes,
  };
}

/** 区间并集导出（供单测与 be-al 复用；单一事实源 E02 unionIntervals） */
export { unionIntervals, unionMs };