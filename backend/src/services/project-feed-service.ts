import { query } from '../db/pool';
import { resolveCicdRefKeys, resolveRepoRefKeys } from './stats-service';
import { readTeamTaskObservation, STATUS_LABEL } from './requirement-service';

/**
 * REQ-2026-1521（UI-01 G2）：产线动态时间轴聚合（首页区域五 + 全部动态抽屉）。
 * 设计 docs/design/2026-12-15-ui-01-agentcore-design-system-refactor.md §4.4。
 * 纯 DB + 内存观测缓存聚合（零远程调用、零写入）；项目隔离：
 *   1. requirement_event JOIN requirement（project_id 过滤）→ 需求创建/派发/阶段/完成/失败/阻塞；
 *   2. event_log push/build：refKey ∈ resolveRepoRefKeys / resolveCicdRefKeys（复用 stats-service
 *      两个解析器，口径与统计图表逐字一致）；
 *   3. agent_review JOIN requirement（project_id 过滤）created → 复盘报告生成；
 *   4. 团队任务 blocked 观测（requirement-queue-service 内存缓存，经 requirement-service 只读读取器）
 *      → 阻塞动态兜底（边沿事件已写时间线，按 taskId 去重防重复播报；只读缓存，不写时间线）。
 *   5. REQ-2026-1555：project_event 暂停/启动操作记录（pause/resume/auto_paused 白名单；
 *      reconcile_pausing 兜底留痕不入动态；ref.type='project' 前端跳产线详情，设计 §3.5）。
 * 游标：before=时间游标（occurred_at < before），同秒以 id DESC 稳定排序（设计 §4.4 简化口径）。
 */

export type ProjectFeedKind =
  | 'requirement_created' | 'requirement_dispatched' | 'task_started' | 'stage_changed'
  | 'task_completed' | 'task_failed' | 'task_blocked' | 'commit' | 'build' | 'review_generated'
  | 'project_paused' | 'project_resumed';

export interface ProjectFeedActor {
  type: 'agent' | 'user' | 'system';
  agentId: string | null;
  name: string;
  role: string | null;
}

export interface ProjectFeedRef {
  type: 'requirement' | 'repo' | 'pipeline' | 'review' | 'project';
  /** requirement=需求 id；repo=平台仓库数字 id（可解析时）；pipeline=Flow pipelineId（Jenkins 为 null）；
   *  review=复盘 id；project=产线 id（REQ-2026-1555 暂停/启动动态，前端跳产线详情） */
  id: number | null;
  /** 需求编号（requirement/review 关联）；repo/pipeline 为 null */
  code: string | null;
  /** repo/pipeline 的原始 refKey（前端详情导航兜底）；其余 null */
  refKey: string | null;
  /** review 关联需求 id；其余 null */
  requirementId: number | null;
  /** REQ-2026-1528：构建事件的运行号（event_log.build_no；Flow=pipelineRunId，Jenkins=构建号）；
   *  非 build 事件恒 null；历史行 build_no 缺失时 null（前端回落流水线级跳转，不虚构） */
  buildNo: number | null;
}

export interface ProjectFeedItem {
  id: string;
  kind: ProjectFeedKind;
  actor: ProjectFeedActor;
  title: string;
  description: string;
  ref: ProjectFeedRef;
  occurredAt: string;
}

export interface ProjectFeedResult {
  items: ProjectFeedItem[];
  nextBefore: string | null;
}

/** requirement_event 白名单 → 归一 kind（DTC/依赖/转发等噪声事件不入动态；
 *  review_* 事件由 agent_review created 统一承载，避免重复播报） */
const REQ_EVENT_KIND: Record<string, ProjectFeedKind> = {
  created: 'requirement_created',
  agent_team_task_created: 'requirement_dispatched',
  dispatched_now: 'requirement_dispatched',
  dispatched: 'task_started',
  agent_task_stage: 'stage_changed',
  status_changed: 'stage_changed',
  agent_success: 'task_completed',
  agent_team_task_completed: 'task_completed',
  agent_error: 'task_failed',
  agent_team_task_failed: 'task_failed',
  agent_team_task_blocked: 'task_blocked',
};

const KIND_VERB: Record<ProjectFeedKind, string> = {
  requirement_created: '创建需求',
  requirement_dispatched: '派发需求',
  task_started: '开始执行任务',
  stage_changed: '阶段变化',
  task_completed: '完成任务',
  task_failed: '任务失败',
  task_blocked: '任务阻塞',
  commit: '提交代码',
  build: '构建',
  review_generated: '生成复盘报告',
  // REQ-2026-1555（设计 §3.5）：产线暂停/启动（pause 与 auto_paused 共用 project_paused，description 区分口径）
  project_paused: '暂停产线',
  project_resumed: '启动产线',
};

/** REQ-2026-1555：project_event 白名单 → 归一 kind（reconcile_pausing 兜底留痕不入动态，设计 §3.5） */
const PROJECT_EVENT_KIND: Record<string, ProjectFeedKind> = {
  pause: 'project_paused',
  auto_paused: 'project_paused',
  resume: 'project_resumed',
};

const BUILD_STATUS_TEXT: Record<string, string> = {
  success: '成功', failed: '失败', running: '运行中', idle: '待运行',
};

const SYSTEM_ACTOR: ProjectFeedActor = { type: 'system', agentId: null, name: '系统', role: null };

/** actor 从 payload 解析（agentId/leaderAgentId → 团队快照补名称/岗位；agentName → 按名反查；
 *  operator.username → 人类用户；均无 → 系统） */
function actorFromPayload(
  payload: Record<string, unknown>,
  agentById: Map<string, { name: string; role: string | null }>,
  agentIdByName: Map<string, string>,
): ProjectFeedActor {
  const rawId = typeof payload.agentId === 'string' && payload.agentId ? payload.agentId
    : typeof payload.leaderAgentId === 'string' && payload.leaderAgentId ? payload.leaderAgentId
      : null;
  if (rawId) {
    const hit = agentById.get(rawId);
    const fallbackName = typeof payload.agentName === 'string' && payload.agentName ? payload.agentName : rawId;
    return { type: 'agent', agentId: rawId, name: hit?.name ?? fallbackName, role: hit?.role ?? null };
  }
  if (typeof payload.agentName === 'string' && payload.agentName) {
    const role = typeof payload.agentRole === 'string' && payload.agentRole ? payload.agentRole : null;
    return { type: 'agent', agentId: agentIdByName.get(payload.agentName) ?? null, name: payload.agentName, role };
  }
  const op = payload.operator as { username?: unknown } | null | undefined;
  if (op && typeof op.username === 'string' && op.username) {
    return { type: 'user', agentId: null, name: op.username, role: null };
  }
  return SYSTEM_ACTOR;
}

/** repo refKey → 平台数字 id（gitlab '<inst>:project:<id>'；codeup 'yunxiao:[org:]repo:cd-<id>'） */
function repoNumericId(refKey: string): number | null {
  const gl = refKey.indexOf(':project:');
  if (gl > 0) { const n = Number(refKey.slice(gl + ':project:'.length)); return Number.isFinite(n) && n > 0 ? n : null; }
  const cd = refKey.indexOf(':repo:cd-');
  if (cd > 0) { const n = Number(refKey.slice(cd + ':repo:cd-'.length)); return Number.isFinite(n) && n > 0 ? n : null; }
  return null;
}

/** pipeline refKey → Flow pipelineId（'<inst>:pipe:<id>'）；Jenkins job 形态返回 null */
function pipelineNumericId(refKey: string): number | null {
  const sep = refKey.indexOf(':pipe:');
  if (sep > 0) { const n = Number(refKey.slice(sep + ':pipe:'.length)); return Number.isFinite(n) && n > 0 ? n : null; }
  return null;
}

export async function getProjectFeed(
  projectId: number, opts: { limit: number; before?: Date },
): Promise<ProjectFeedResult> {
  const limit = opts.limit;
  const before = opts.before ?? null;

  // refKey 集合复用 stats-service 解析器（口径与统计图表逐字一致；快照读 DB 缓存，零远程）
  const [repo, cicd] = await Promise.all([resolveRepoRefKeys(projectId), resolveCicdRefKeys(projectId)]);

  // 团队成员快照：actor 名称/岗位解析（agentId 与名称双索引）
  const teamRows = await query<{ members: { agents?: Array<{ agentId: string; name: string; role?: string }> } }>(
    'SELECT members FROM project_agent_team WHERE project_id = $1 ORDER BY id', [projectId]);
  const agentById = new Map<string, { name: string; role: string | null }>();
  const agentIdByName = new Map<string, string>();
  for (const t of teamRows) {
    for (const a of t.members?.agents ?? []) {
      agentById.set(a.agentId, { name: a.name, role: a.role ?? null });
      if (!agentIdByName.has(a.name)) agentIdByName.set(a.name, a.agentId);
    }
  }

  // 源 1：需求时间线事件（白名单类型；JOIN requirement 项目隔离）
  const reqRows = await query<{
    id: string; requirement_id: string; event_type: string; status: string | null;
    message: string; payload: Record<string, unknown>; created_at: string; code: string;
  }>(
    'SELECT e.id, e.requirement_id, e.event_type, e.status, e.message, e.payload, e.created_at, r.code ' +
    'FROM requirement_event e JOIN requirement r ON r.id = e.requirement_id ' +
    'WHERE r.project_id = $1 AND e.event_type = ANY($2::varchar[]) ' +
    'AND ($3::timestamptz IS NULL OR e.created_at < $3) ' +
    'ORDER BY e.created_at DESC, e.id DESC LIMIT $4',
    [projectId, Object.keys(REQ_EVENT_KIND), before, limit]);

  // 源 2：event_log push/build（双 refKey 集合；双空集短路）
  let logRows: Array<{
    id: string; event_type: string; ref_key: string; title: string; status: string | null;
    build_no: number | null; payload: Record<string, unknown>; occurred_at: string;
  }> = [];
  if (repo.refKeys.length > 0 || cicd.refKeys.length > 0) {
    logRows = await query(
      'SELECT id, event_type, ref_key, title, status, build_no, payload, occurred_at FROM event_log ' +
      "WHERE ((event_type = 'push' AND ref_key = ANY($1::varchar[])) OR (event_type = 'build' AND ref_key = ANY($2::varchar[]))) " +
      'AND ($3::timestamptz IS NULL OR occurred_at < $3) ' +
      'ORDER BY occurred_at DESC, id DESC LIMIT $4',
      [repo.refKeys, cicd.refKeys, before, limit]);
  }

  // 源 3：复盘报告生成（agent_review created；JOIN requirement 项目隔离，兼容历史 project_id NULL 行）
  const reviewRows = await query<{ id: string; requirement_id: string; created_at: string; code: string; title: string }>(
    'SELECT ar.id, ar.requirement_id, ar.created_at, r.code, r.title ' +
    'FROM agent_review ar JOIN requirement r ON r.id = ar.requirement_id ' +
    'WHERE r.project_id = $1 AND ($2::timestamptz IS NULL OR ar.created_at < $2) ' +
    'ORDER BY ar.created_at DESC, ar.id DESC LIMIT $3',
    [projectId, before, limit]);

  // 源 4：团队任务 blocked 观测兜底（只读内存缓存；边沿事件已存在时按 taskId 去重）
  const sentRows = await query<{ team_task_id: string; requirement_id: string; code: string }>(
    'SELECT q.team_task_id, q.requirement_id, r.code FROM requirement_queue q ' +
    'JOIN requirement r ON r.id = q.requirement_id ' +
    "WHERE q.project_id = $1 AND q.status = 'sent' AND q.team_task_id IS NOT NULL",
    [projectId]);
  const blockedCandidates = sentRows
    .map(row => ({ row, obs: readTeamTaskObservation(row.team_task_id) }))
    .filter((x): x is { row: typeof sentRows[number]; obs: NonNullable<ReturnType<typeof readTeamTaskObservation>> } =>
      x.obs?.status === 'blocked' && x.obs.blockedAt != null
      && (before == null || x.obs.blockedAt < before.getTime()));
  const blockedTaskIdsWithEvent = new Set<string>();
  if (blockedCandidates.length > 0) {
    const dedup = await query<{ task_id: string }>(
      "SELECT DISTINCT payload->>'taskId' AS task_id FROM requirement_event " +
      "WHERE event_type = 'agent_team_task_blocked' AND requirement_id = ANY($1::bigint[]) " +
      "AND payload->>'taskId' = ANY($2::text[])",
      [blockedCandidates.map(x => Number(x.row.requirement_id)), blockedCandidates.map(x => x.row.team_task_id)]);
    for (const d of dedup) blockedTaskIdsWithEvent.add(d.task_id);
  }

  // 源 5：REQ-2026-1555 产线暂停/启动操作记录（project_event 白名单三 kind；项目隔离 + 时间游标同既有源口径）
  const projectEventRows = await query<{
    id: string; kind: string; actor_name: string; detail: Record<string, unknown>; created_at: string;
  }>(
    'SELECT id, kind, actor_name, detail, created_at FROM project_event ' +
    'WHERE project_id = $1 AND kind = ANY($2::varchar[]) ' +
    'AND ($3::timestamptz IS NULL OR created_at < $3) ' +
    'ORDER BY created_at DESC, id DESC LIMIT $4',
    [projectId, Object.keys(PROJECT_EVENT_KIND), before, limit]);

  // 归一 DTO + 内存归并排序（occurredAt DESC，同秒 id DESC；设计 §4.4 时间游标简化口径）
  const merged: Array<{ item: ProjectFeedItem; ts: number; seq: number }> = [];
  const push = (item: ProjectFeedItem, seq: number) =>
    merged.push({ item, ts: Date.parse(item.occurredAt), seq });

  for (const e of reqRows) {
    const kind = REQ_EVENT_KIND[e.event_type];
    if (!kind) continue;
    const payload = e.payload ?? {};
    const actor = actorFromPayload(payload, agentById, agentIdByName);
    const verb = kind === 'stage_changed' && e.status
      ? `推进至「${STATUS_LABEL[e.status] ?? e.status}」`
      : KIND_VERB[kind];
    push({
      id: `req-${e.requirement_id}-${e.id}`, kind, actor,
      title: `${actor.name} · ${verb}`,
      description: `${e.code} · ${e.message}`,
      ref: { type: 'requirement', id: Number(e.requirement_id), code: e.code, refKey: null, requirementId: null, buildNo: null },
      occurredAt: new Date(e.created_at).toISOString(),
    }, Number(e.id));
  }

  for (const r of logRows) {
    const p = r.payload ?? {};
    const occurredAt = new Date(r.occurred_at).toISOString();
    if (r.event_type === 'push') {
      const author = typeof p.author === 'string' && p.author ? p.author : null;
      const actor: ProjectFeedActor = author
        ? { type: 'user', agentId: null, name: author, role: null }
        : SYSTEM_ACTOR;
      const commitTitle = String(p.title ?? p.msg ?? r.title);
      push({
        id: `log-${r.id}`, kind: 'commit', actor,
        title: `${actor.name} · ${KIND_VERB.commit}`,
        description: `${repo.repoNames[r.ref_key] || r.ref_key} · ${commitTitle}`,
        ref: { type: 'repo', id: repoNumericId(r.ref_key), code: null, refKey: r.ref_key, requirementId: null, buildNo: null },
        occurredAt,
      }, Number(r.id));
    } else {
      const statusText = BUILD_STATUS_TEXT[r.status ?? ''] ?? r.status ?? '';
      push({
        id: `log-${r.id}`, kind: 'build',
        actor: { type: 'system', agentId: null, name: '流水线', role: null },
        title: r.title,
        description: `构建${statusText}`,
        ref: { type: 'pipeline', id: pipelineNumericId(r.ref_key), code: null, refKey: r.ref_key, requirementId: null, buildNo: r.build_no },
        occurredAt,
      }, Number(r.id));
    }
  }

  for (const v of reviewRows) {
    push({
      id: `review-${v.id}`, kind: 'review_generated',
      actor: { type: 'agent', agentId: null, name: 'agent-reviewer', role: null },
      title: `agent-reviewer · ${KIND_VERB.review_generated}`,
      description: `${v.code} · ${v.title}`,
      ref: { type: 'review', id: Number(v.id), code: v.code, refKey: null, requirementId: Number(v.requirement_id), buildNo: null },
      occurredAt: new Date(v.created_at).toISOString(),
    }, Number(v.id));
  }

  for (const { row, obs } of blockedCandidates) {
    if (blockedTaskIdsWithEvent.has(row.team_task_id)) continue; // 边沿事件已承载，防重复播报
    push({
      id: `blocked-${row.team_task_id}`, kind: 'task_blocked', actor: SYSTEM_ACTOR,
      title: `系统 · ${KIND_VERB.task_blocked}`,
      description: `${row.code} · ${obs.blockedReason ?? '团队任务等待人工介入'}`,
      ref: { type: 'requirement', id: Number(row.requirement_id), code: row.code, refKey: null, requirementId: null, buildNo: null },
      occurredAt: new Date(obs.blockedAt as number).toISOString(),
    }, 0);
  }

  // REQ-2026-1555（设计 §3.5）：暂停/启动操作记录归一——pause/auto_paused → project_paused，
  // resume → project_resumed；actor_name='system' → 系统 actor，否则人类用户；ref.type='project' 跳产线详情
  for (const ev of projectEventRows) {
    const kind = PROJECT_EVENT_KIND[ev.kind];
    if (!kind) continue;
    const actor: ProjectFeedActor = ev.actor_name && ev.actor_name !== 'system'
      ? { type: 'user', agentId: null, name: ev.actor_name, role: null }
      : SYSTEM_ACTOR;
    const detail = ev.detail ?? {};
    const fallback = kind === 'project_resumed' ? '启动产线' : '暂停产线';
    push({
      id: `pevt-${ev.id}`, kind, actor,
      title: `${actor.name} · ${KIND_VERB[kind]}`,
      description: typeof detail.message === 'string' && detail.message ? detail.message : fallback,
      ref: { type: 'project', id: projectId, code: null, refKey: null, requirementId: null, buildNo: null },
      occurredAt: new Date(ev.created_at).toISOString(),
    }, Number(ev.id));
  }

  merged.sort((a, b) => b.ts - a.ts || b.seq - a.seq);
  const page = merged.slice(0, limit);
  // 还有更多：归并后溢出，或任一源取满 limit（该源可能仍有后续行）
  const anySourceFull = reqRows.length === limit || logRows.length === limit || reviewRows.length === limit
    || projectEventRows.length === limit;
  const hasMore = merged.length > limit || anySourceFull;
  return {
    items: page.map(x => x.item),
    nextBefore: hasMore && page.length > 0 ? page[page.length - 1].item.occurredAt : null,
  };
}