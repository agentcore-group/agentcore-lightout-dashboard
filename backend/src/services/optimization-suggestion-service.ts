/**
 * REQ-2026-1778（产线观测 E09）：配置与行为证据优化建议服务（additive 独立服务）。
 * 设计 docs/design/2026-12-28-req-2026-1778-e09-optimization-suggestions.md。
 *
 * 口径（冻结，规则版本 e09-r1，零 LLM、零推断造数）：
 * - 已配置 configured：E01 config_declared 快照 skillRefs 含该成员×Skill 声明；
 *   getSkillDetail（agentcore-admin.ts:247）配置声明（versions/labels.latest/editingVersion/draftMode）
 *   在生成路径 best-effort 补充（失败→null 诚实缺省）。
 * - 已加载 loaded：configured + 同任务 runtime_observed 快照含该成员 + E02 执行统计有该成员活动证据
 *   （role_stats instance 或 subtask agent_id，eventCount>0 / activeMs>0）。
 * - 已调用 invoked：观测事件流（listTaskEventsPaged，E05/E02 同源）存在该 Skill 直接调用证据——
 *   content 白名单键值精确等于 skill 名或 name@version 引用，且 actor 归属该成员。模糊相似不算证据。
 * - AC1 红线：仅配置声明 → 状态恒 configured，文案不产生实际调用类结论。
 * - AC2：历史版本快照 = 同需求同成员 ≥2 条含 promptRefs 的 config_declared 快照；缺失时原因字段
 *   输出固定占位「无法归因到提示词版本」，不指向具体提示词；存在且引用变化才引用版本引用（SHA-256，E01 口径）。
 * - AC4：人工决定（manual_*）粘性，refresh 永不覆盖（requirement-dependency-service manualStrength 同范式）；
 *   人工确认/驳回仅落库本表 + audit_log（路由 annotateAudit，REQ-2026-1764 范式），不触发配置写/任务下发。
 * - AC5：全程只读上游——仅 listTaskEventsPaged / getSkillDetail GET；零配置写、零 dispatchAgentTask。
 * - 幂等：UNIQUE(requirement_id, suggestion_key) + input_digest 同指纹零写入；refresh 后消失的键标 stale。
 * - 上游读取纪律（E01/E06 同口径）：事件 ≤10 页×100 条；getSkillDetail ≤20 skill、并发 ≤3、
 *   单调用 10s、总预算 20s；失败 best-effort 入 errors/诚实缺省，生成不失败。
 * - 权限与项目隔离：路由层 requireProjectRole（读 viewer / 生成与决定 developer）；
 *   本服务查询强制 projectId + requirementId 边界；凭证仅内存流转，绝不落日志/DTO。
 */

import { createHash } from 'node:crypto';
import { query, queryOne, exec } from '../db/pool';
import { AdapterError } from '../domain/ports';
import { listTeamConfigSnapshots, type TeamConfigSnapshotDto } from './team-config-snapshot-service';
import { getExecutionStats, type AttemptFactDto, type SubtaskFactDto } from './execution-attempt-stats-service';
import { resolveBoundTaskContext, requireProjectAgentCtx } from './agent-team-service';
import { listTaskEventsPaged, canonicalJson, type TeamTaskEvent } from '../adapters/agentteams-task';
import { dedupeSortEvents } from './requirement-subtask-replay-service';
import { getSkillDetail, type AgentcoreAdminCtx } from '../adapters/agentcore-admin';

/* ---------------- 常量 ---------------- */

export const SUGGESTION_RULE_VERSION = 'e09-r1';
export const SUGGESTION_STATES = ['configured', 'loaded', 'invoked'] as const;
export type SuggestionState = typeof SUGGESTION_STATES[number];
export const STATE_LABELS: Record<SuggestionState, string> = {
  configured: '已配置', loaded: '已加载', invoked: '已调用',
};
export const SUGGESTION_KINDS = ['skill_state', 'version_mix'] as const;
export type SuggestionKind = typeof SUGGESTION_KINDS[number];
export const MANUAL_DECISIONS = ['confirmed', 'rejected'] as const;
export type ManualDecision = typeof MANUAL_DECISIONS[number];

/** AC2 固定占位（逐字）：缺历史版本快照时原因字段输出，不指向具体提示词 */
export const NO_PROMPT_HISTORY_REASON = '无法归因到提示词版本';

/** 调用证据白名单键（E05 content 白名单同纪律：只认这些键的精确值，不做自由文本扫描） */
export const INVOCATION_CONTENT_KEYS = ['skill', 'skillName', 'skill_name', 'tool', 'toolName', 'tool_name'] as const;

const EVENT_PAGE_LIMIT = 100;
const MAX_EVENT_PAGES = 10;
const MAX_EVENTS = 1000;
const SKILL_DETAIL_MAX = 20;
const SKILL_DETAIL_CONCURRENCY = 3;
const SKILL_DETAIL_TIMEOUT_MS = 10_000;
const SKILL_DETAIL_BUDGET_MS = 20_000;
const EVIDENCE_SAMPLE_CAP = 5;

export const SUGGESTION_NOTES: string[] = [
  '三态口径：已配置=绑定快照含声明；已加载=观测成员参与+E02 活动证据；已调用=观测事件直接命中该 Skill（白名单键精确匹配）',
  '仅有配置声明不产生实际调用类结论；事件读取失败/无权限/截断时如实标注，不下调用结论',
  '缺历史版本快照时原因输出「无法归因到提示词版本」占位，不指向具体提示词',
  '人工确认/驳回为粘性决定，refresh 不覆盖；确认仅落库建议与审计，不改配置、不下发任务',
  '每条建议附证据样本引用与 E06 批次对比带入载荷（batchCompare）',
];

export const DETAIL_EVENTS_FORBIDDEN = '无权限读取任务事件（上游 401/403）：调用证据缺失，不下调用结论';
export const DETAIL_EVENTS_UNCOLLECTED = '事件读取失败：调用证据缺失，不下调用结论（可重新生成）';
export const DETAIL_EVENTS_TRUNCATED = `事件流超出读取上限（${MAX_EVENT_PAGES} 页/${MAX_EVENTS} 条），已截断：调用证据可能不完整`;
export const DETAIL_NO_EXECUTION = '该任务暂无执行记录：无执行证据，不产生加载/调用结论';

/* ---------------- DTO 类型 ---------------- */

export interface EvidenceSnapshotRef {
  id: number; source: string; bindingEvent: string; roundNo: number; attemptNo: number;
  teamTaskId: string; capturedAt: string; ref?: string;
}
export interface EvidenceAttemptRef {
  attemptId: string; taskId: string; attemptNo: number; outcome: string;
  eventCount: number; activeMs: number | null; collectState: string; eventsState: string;
}
export interface EvidenceSubtaskRef {
  subtaskId: string; taskId: string; agentId: string | null; eventCount: number; activeMs: number | null;
}
export interface EvidenceEventRef {
  eventId: string; type: string; subTaskId: string | null; occurredAt: string | null;
  actorId: string | null; matchedKey: string; matchedValue: string;
}
/** getSkillDetail 配置声明白名单投影（versions/labels.latest/editingVersion/draftMode；绝不携带凭证/内容） */
export interface SkillDeclarationProjection {
  latestVersion: string | null; editingVersion: string | null; versionCount: number; draftMode: string | null;
}
export interface SuggestionEvidence {
  snapshots: EvidenceSnapshotRef[];
  attempts: EvidenceAttemptRef[];
  subtasks: EvidenceSubtaskRef[];
  events: EvidenceEventRef[];
  /** 仅历史版本快照可用时非空（AC2：缺失时不指向具体提示词） */
  promptRefs: Array<{ snapshotId: number; ref: string }>;
  skillDeclaration: SkillDeclarationProjection | null;
  eventsState: 'ok' | 'truncated' | 'forbidden' | 'uncollected' | 'no_execution';
  eventsDetail: string | null;
}
/** AC3：一键带入 E06 执行批次 A/B 对比（FE 可直接 POST /api/requirements/batch-compare） */
export interface BatchCompareCarry { a: string[]; b: string[]; team?: string }

export interface SuggestionDto {
  id: number;
  projectId: number;
  requirementId: number;
  requirementCode: string;
  suggestionKey: string;
  kind: SuggestionKind;
  teamTaskId: string | null;
  teamId: string | null;
  teamName: string | null;
  agentId: string | null;
  skillName: string | null;
  state: SuggestionState;
  stateLabel: string;
  title: string;
  reason: string;
  counterExample: string | null;
  suggestedAdjustment: string;
  verificationMetric: string;
  evidence: SuggestionEvidence;
  batchCompare: BatchCompareCarry | null;
  manualDecision: ManualDecision | null;
  manualBy: string | null;
  manualAt: string | null;
  manualNote: string | null;
  stale: boolean;
  ruleVersion: string;
  generatedAt: string;
  updatedAt: string;
}

interface SuggestionRow {
  id: number; project_id: number; requirement_id: number; requirement_code: string;
  suggestion_key: string; kind: string;
  team_task_id: string | null; team_id: string | null; team_name: string | null;
  agent_id: string | null; skill_name: string | null;
  state: string; title: string; reason: string; counter_example: string | null;
  suggested_adjustment: string; verification_metric: string;
  evidence: SuggestionEvidence; batch_compare: BatchCompareCarry | null;
  input_digest: string; rule_version: string;
  manual_decision: string | null; manual_by: string | null; manual_at: string | Date | null; manual_note: string | null;
  stale: boolean; generated_at: string | Date; created_at: string | Date; updated_at: string | Date;
}

const SUGGESTION_COLS = 'id, project_id, requirement_id, requirement_code, suggestion_key, kind, ' +
  'team_task_id, team_id, team_name, agent_id, skill_name, state, title, reason, counter_example, ' +
  'suggested_adjustment, verification_metric, evidence, batch_compare, input_digest, rule_version, ' +
  'manual_decision, manual_by, manual_at, manual_note, stale, generated_at, created_at, updated_at';

function toDto(r: SuggestionRow): SuggestionDto {
  const state = (SUGGESTION_STATES as readonly string[]).includes(r.state) ? r.state as SuggestionState : 'configured';
  return {
    id: Number(r.id),
    projectId: Number(r.project_id),
    requirementId: Number(r.requirement_id),
    requirementCode: r.requirement_code,
    suggestionKey: r.suggestion_key,
    kind: r.kind as SuggestionKind,
    teamTaskId: r.team_task_id ?? null,
    teamId: r.team_id ?? null,
    teamName: r.team_name ?? null,
    agentId: r.agent_id ?? null,
    skillName: r.skill_name ?? null,
    state,
    stateLabel: STATE_LABELS[state],
    title: r.title,
    reason: r.reason,
    counterExample: r.counter_example ?? null,
    suggestedAdjustment: r.suggested_adjustment,
    verificationMetric: r.verification_metric,
    evidence: r.evidence ?? {
      snapshots: [], attempts: [], subtasks: [], events: [], promptRefs: [],
      skillDeclaration: null, eventsState: 'no_execution', eventsDetail: null,
    },
    batchCompare: r.batch_compare ?? null,
    manualDecision: r.manual_decision === 'confirmed' || r.manual_decision === 'rejected' ? r.manual_decision : null,
    manualBy: r.manual_by ?? null,
    manualAt: r.manual_at == null ? null : new Date(r.manual_at).toISOString(),
    manualNote: r.manual_note ?? null,
    stale: r.stale === true,
    ruleVersion: r.rule_version,
    generatedAt: new Date(r.generated_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
  };
}

/* ---------------- 纯函数口径（可独立单测） ---------------- */

/** 稳定 ID 归一：@local:domain → local；平台 agentId 原样 */
export function localPart(id: string | null | undefined): string {
  if (!id) return '';
  return String(id).replace(/^@/, '').split(':')[0] ?? '';
}

/** 成员同一性：精确相等或 localpart 相等（声明 agentId 与观测 matrix localpart 两口径兼容） */
export function sameActorId(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  return a === b || (localPart(a) !== '' && localPart(a) === localPart(b));
}

/** AC1：调用证据 = 白名单键值精确等于 skill 名或 name@version 引用；返回命中样本（≤5 条）。
 *  不做自由文本/模糊匹配；actor 归属由调用方过滤。 */
export function skillInvocationMatches(
  events: TeamTaskEvent[], skillName: string, refs: string[],
): EvidenceEventRef[] {
  const accepted = new Set<string>([skillName, ...refs]);
  const out: EvidenceEventRef[] = [];
  for (const e of events) {
    if (out.length >= EVIDENCE_SAMPLE_CAP) break;
    const content = (e.content ?? {}) as Record<string, unknown>;
    for (const key of INVOCATION_CONTENT_KEYS) {
      const v = content[key];
      if (typeof v === 'string' && v !== '' && accepted.has(v)) {
        out.push({
          eventId: e.eventId, type: e.type, subTaskId: e.subTaskId ?? null,
          occurredAt: e.createdAt ?? null, actorId: e.actorId ?? null,
          matchedKey: key, matchedValue: v,
        });
        break;
      }
    }
  }
  return out;
}

/** 三态判定（AC1 红线：仅配置声明 → configured，绝不产生调用结论） */
export function resolveSkillState(opts: { observedMember: boolean; agentActive: boolean; invocationCount: number }): SuggestionState {
  if (opts.invocationCount > 0) return 'invoked';
  if (opts.observedMember && opts.agentActive) return 'loaded';
  return 'configured';
}

/** 历史版本快照（AC2）：同成员 ≥2 条含 promptRefs 的 config_declared 快照才算有历史。
 *  返回按快照序的引用列表；available=false 时调用方必须输出占位且不引用任何提示词。 */
export function promptHistoryOf(
  snapshots: TeamConfigSnapshotDto[], agentId: string,
): { available: boolean; changed: boolean; refs: Array<{ snapshotId: number; ref: string }> } {
  const refs: Array<{ snapshotId: number; ref: string }> = [];
  for (const s of snapshots) {
    if (s.source !== 'config_declared' || !Array.isArray(s.promptRefs)) continue;
    const hit = s.promptRefs.find(p => sameActorId(p.agentId, agentId));
    if (hit && hit.ref) refs.push({ snapshotId: s.id, ref: hit.ref });
  }
  const available = refs.length >= 2;
  const changed = available && new Set(refs.map(r => r.ref)).size > 1;
  return { available, changed, refs: available ? refs : [] };
}

/** E02 活动证据：role_stats instance 或子任务明细 agent_id 命中该成员且 eventCount>0 / activeMs>0。
 *  role_stats 已含子任务分段事件（E02 分桶口径）→ 优先 role_stats，避免双计；
 *  仅当 role_stats 无该成员条目时回落子任务明细计数。 */
export function agentActivityOf(
  attempts: AttemptFactDto[], agentId: string,
): { active: boolean; eventCount: number; activeMs: number | null; subtasks: SubtaskFactDto[] } {
  let roleEvents = 0;
  let roleActiveMs = 0;
  let subEvents = 0;
  let subActiveMs = 0;
  const subtasks: SubtaskFactDto[] = [];
  for (const a of attempts) {
    for (const r of a.roleStats ?? []) {
      if (!sameActorId(r.instance, agentId)) continue;
      roleEvents += r.eventCount;
      if (r.activeMs > 0) roleActiveMs += r.activeMs;
    }
    for (const s of a.subtasks ?? []) {
      if (!sameActorId(s.agentId, agentId)) continue;
      subtasks.push(s);
      subEvents += s.eventCount;
      if (s.activeMs != null && s.activeMs > 0) subActiveMs += s.activeMs;
    }
  }
  const eventCount = roleEvents > 0 ? roleEvents : subEvents;
  const activeMs = roleActiveMs > 0 ? roleActiveMs : (subActiveMs > 0 ? subActiveMs : null);
  return { active: eventCount > 0 || activeMs != null, eventCount, activeMs, subtasks };
}

/* ---------------- 文案（确定性模板，事实填充；AC1/AC2 口径钉死） ---------------- */

function promptAttributionSuffix(history: { available: boolean; changed: boolean }): string {
  if (!history.available) return `；${NO_PROMPT_HISTORY_REASON}`;
  if (history.changed) return '；历史快照间提示词版本引用有变化（SHA-256 引用见证据 promptRefs，不展示提示词内容）';
  return '；历史快照间提示词版本引用未见变化';
}

function skillTexts(state: SuggestionState, skill: string, agentId: string, facts: {
  attemptSummary: string; eventCount: number; invocationCount: number; draftOnly: boolean;
}): { title: string; reasonBase: string; counterExample: string | null; adjustment: string; metric: string } {
  const draftNote = facts.draftOnly ? '；当前配置声明仅草稿版本（editingVersion 存在、labels.latest 缺失），建议先发布正式版本' : '';
  if (state === 'invoked') {
    return {
      title: `Skill「${skill}」已有调用证据（成员 ${agentId}）`,
      reasonBase: `观测事件命中该 Skill 调用证据 ${facts.invocationCount} 条（样本见证据 events）${facts.attemptSummary}`,
      counterExample: null,
      adjustment: `保持现状；如需优化版本，经人工确认后升级并以下一批次验证（本系统不自动改配置、不下发任务）${draftNote}`,
      metric: 'E06 批次对比：后续批次该 Skill 调用命中数与成员活跃时长不回退',
    };
  }
  if (state === 'loaded') {
    return {
      title: `Skill「${skill}」已加载未见调用（成员 ${agentId}）`,
      reasonBase: `该成员有实际执行证据（活动事件 ${facts.eventCount} 条${facts.attemptSummary}），但观测事件未见该 Skill 调用命中；可能任务场景未触发该 Skill 或提示词未引导使用`,
      counterExample: `执行已完成且该成员有活动证据，但零该 Skill 调用命中——「已加载」不等于「被调用」${facts.attemptSummary}`,
      adjustment: `检查提示词是否引导使用该 Skill、任务场景是否触发；经人工确认后调整提示词或 Skill 绑定（本系统不自动改配置、不下发任务）${draftNote}`,
      metric: 'E06 批次对比：后续执行批次该 Skill 调用命中数 0→>0',
    };
  }
  return {
    title: `Skill「${skill}」仅见配置声明（成员 ${agentId}）`,
    reasonBase: `仅绑定快照含该 Skill 配置声明，无该成员实际参与/活动证据，也无调用命中；可能未参与执行、配置未生效或声明与实际绑定不一致`,
    counterExample: facts.attemptSummary
      ? `${facts.attemptSummary}——配置声明不等于实际生效`
      : '该任务暂无执行记录，配置声明未经执行检验——不能据此认定已生效',
    adjustment: `核对该成员的任务指派与 Skill 绑定是否生效；如确不需要，经人工确认后调整团队配置（本系统不自动改配置、不下发任务）${draftNote}`,
    metric: '后续执行批次中该成员出现活动证据且该 Skill 命中调用事件（E06 批次对比：调用命中数 0→>0）',
  };
}

/* ---------------- 只读查询（强制 projectId + requirementId 边界） ---------------- */

export async function listSuggestions(
  projectId: number, requirementId: number,
  filters: { taskId?: string; state?: SuggestionState; decision?: 'confirmed' | 'rejected' | 'pending' } = {},
): Promise<SuggestionDto[]> {
  const where = ['project_id = $1', 'requirement_id = $2'];
  const params: unknown[] = [projectId, requirementId];
  if (filters.taskId != null) { params.push(filters.taskId); where.push(`team_task_id = $${params.length}`); }
  if (filters.state != null) { params.push(filters.state); where.push(`state = $${params.length}`); }
  if (filters.decision === 'pending') where.push('manual_decision IS NULL');
  else if (filters.decision != null) { params.push(filters.decision); where.push(`manual_decision = $${params.length}`); }
  const rows = await query<SuggestionRow>(
    `SELECT ${SUGGESTION_COLS} FROM optimization_suggestion WHERE ${where.join(' AND ')} ORDER BY kind ASC, id ASC`,
    params);
  return rows.map(toDto);
}

export async function getSuggestionById(suggestionId: number): Promise<SuggestionDto | null> {
  const row = await queryOne<SuggestionRow>(
    `SELECT ${SUGGESTION_COLS} FROM optimization_suggestion WHERE id = $1`, [suggestionId]);
  return row ? toDto(row) : null;
}

/** 人工确认/驳回（AC4）：仅写 manual_* 粘性字段；decision=null 撤销决定（E05 annotateHint 同语义）。
 *  项目门禁在路由层按行 project_id 执行（tl-duty-hints PATCH 同写法）。 */
export async function decideSuggestion(
  suggestionId: number, decision: ManualDecision | null, note: string | null, username: string,
): Promise<SuggestionDto | null> {
  const row = await queryOne<SuggestionRow>(
    `UPDATE optimization_suggestion
       SET manual_decision = $2,
           manual_by = $3,
           manual_at = ${decision === null ? 'NULL' : 'NOW()'},
           manual_note = $4,
           updated_at = NOW()
     WHERE id = $1
     RETURNING ${SUGGESTION_COLS}`,
    [suggestionId, decision, decision === null ? null : username, decision === null ? null : note]);
  return row ? toDto(row) : null;
}

/* ---------------- 生成（developer 触发；上游只读 best-effort；refresh 粘性） ---------------- */

interface TaskEventsResult {
  events: TeamTaskEvent[];
  state: SuggestionEvidence['eventsState'];
  detail: string | null;
}

/** 事件流读取（E06 上限 ≤10 页×100；失败分类 forbidden/uncollected，E02 AC_UNAUTHORIZED 同口径） */
async function fetchTaskEvents(projectId: number, requirementId: number, taskId: string): Promise<TaskEventsResult> {
  const bound = await resolveBoundTaskContext(projectId, requirementId, { taskId });
  const events: TeamTaskEvent[] = [];
  let cursor: string | undefined;
  let truncated = false;
  const seenCursors = new Set<string>();
  for (let p = 0; p < MAX_EVENT_PAGES; p++) {
    const page = await listTaskEventsPaged({
      baseUrl: bound.taskApiBase, accessToken: bound.team.accessToken, taskId, cursor, limit: EVENT_PAGE_LIMIT,
    });
    for (const e of page.events) if (events.length < MAX_EVENTS) events.push(e);
    if (!page.nextCursor) break;
    if (events.length >= MAX_EVENTS || p === MAX_EVENT_PAGES - 1 || seenCursors.has(page.nextCursor)) { truncated = true; break; }
    seenCursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
  return {
    events: dedupeSortEvents(events),
    state: truncated ? 'truncated' : 'ok',
    detail: truncated ? DETAIL_EVENTS_TRUNCATED : null,
  };
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`getSkillDetail 超时（${ms}ms）`)), ms);
    p.then(v => { clearTimeout(t); resolve(v); }, e => { clearTimeout(t); reject(e); });
  });
}

/** getSkillDetail 配置声明补充（白名单投影；任一前置缺失/失败 → 全量 null 诚实缺省，不阻塞生成） */
async function loadSkillDeclarations(
  projectId: number, teamId: string | null, skillNames: string[],
): Promise<Map<string, SkillDeclarationProjection | null>> {
  const out = new Map<string, SkillDeclarationProjection | null>();
  for (const name of skillNames) out.set(name, null);
  if (!teamId || skillNames.length === 0) return out;
  let rt: AgentcoreAdminCtx;
  try {
    const row = await queryOne<{ region: string; workspace_id: string }>(
      'SELECT region, workspace_id FROM project_agent_team WHERE project_id = $1 AND team_id = $2 ORDER BY id LIMIT 1',
      [projectId, teamId]);
    if (!row) return out;
    const { ak, sk } = await requireProjectAgentCtx(projectId);
    rt = { region: row.region, workspaceId: row.workspace_id, ak, sk };
  } catch { return out; }
  const names = skillNames.slice(0, SKILL_DETAIL_MAX);
  const deadline = Date.now() + SKILL_DETAIL_BUDGET_MS;
  const pending = names.slice();
  async function worker(): Promise<void> {
    while (pending.length) {
      const name = pending.shift()!;
      if (Date.now() > deadline) continue;
      try {
        const detail = await withTimeout(getSkillDetail(rt, name), SKILL_DETAIL_TIMEOUT_MS);
        const labels = (detail.labels && typeof detail.labels === 'object' ? detail.labels : {}) as Record<string, unknown>;
        const versions = Array.isArray(detail.versions) ? detail.versions : [];
        out.set(name, {
          latestVersion: typeof labels.latest === 'string' && labels.latest ? labels.latest : null,
          editingVersion: typeof detail.editingVersion === 'string' && detail.editingVersion ? detail.editingVersion : null,
          versionCount: versions.length,
          draftMode: typeof detail.draftMode === 'string' && detail.draftMode ? detail.draftMode : null,
        });
      } catch { /* 诚实缺省：保持 null，不造数、不阻塞 */ }
    }
  }
  await Promise.all(Array.from({ length: Math.min(SKILL_DETAIL_CONCURRENCY, Math.max(1, pending.length)) }, () => worker()));
  return out;
}

interface GeneratedSuggestion {
  key: string; kind: SuggestionKind; teamTaskId: string | null; teamId: string | null; teamName: string | null;
  agentId: string | null; skillName: string | null; state: SuggestionState;
  title: string; reason: string; counterExample: string | null; adjustment: string; metric: string;
  evidence: SuggestionEvidence; batchCompare: BatchCompareCarry; digest: string;
}

function digestOf(s: Omit<GeneratedSuggestion, 'digest'>): string {
  return createHash('sha256').update(canonicalJson({ v: SUGGESTION_RULE_VERSION, ...s }), 'utf8').digest('hex');
}

function snapshotRef(s: TeamConfigSnapshotDto, ref?: string): EvidenceSnapshotRef {
  return {
    id: s.id, source: s.source, bindingEvent: s.bindingEvent, roundNo: s.roundNo, attemptNo: s.attemptNo,
    teamTaskId: s.teamTaskId, capturedAt: s.capturedAt, ...(ref ? { ref } : {}),
  };
}

function attemptRef(a: AttemptFactDto): EvidenceAttemptRef {
  return {
    attemptId: a.attemptId, taskId: a.taskId, attemptNo: a.attemptNo, outcome: a.outcome,
    eventCount: a.eventCount, activeMs: a.activeMs, collectState: a.collectState, eventsState: a.eventsState,
  };
}

function attemptSummaryOf(attempts: AttemptFactDto[]): string {
  if (attempts.length === 0) return '';
  const a = attempts[attempts.length - 1];
  return `（attempt#${a.attemptNo} 终态 ${a.outcome}，事件 ${a.eventCount} 条）`;
}

export interface GenerateResult {
  created: number; updated: number; unchanged: number; staleMarked: number;
  items: SuggestionDto[]; errors: Array<{ taskId: string; detail: string }>;
}

/** 生成/刷新建议（幂等键 requirement_id×suggestion_key；manual_* 粘性永不覆盖；消失键标 stale）。
 *  ?taskId 归属校验在路由层（assertRequirementTeamTaskOwned，E05 同口径）。 */
export async function generateSuggestions(input: {
  projectId: number; requirementId: number; requirementCode: string; taskId?: string | null;
}): Promise<GenerateResult> {
  const { projectId, requirementId, requirementCode } = input;
  const errors: Array<{ taskId: string; detail: string }> = [];

  const execRows = await query<{ task_id: string; team_name: string | null }>(
    "SELECT task_id, team_name FROM requirement_execution WHERE requirement_id = $1 AND channel = 'team' ORDER BY id ASC",
    [requirementId]);
  const taskIds = [...new Set(execRows.map(r => r.task_id))]
    .filter(t => input.taskId == null || t === input.taskId);

  const snapshots = await listTeamConfigSnapshots(projectId, { requirementId });
  const stats = await getExecutionStats(requirementId, requirementCode);

  // 每任务事件流（best-effort；无执行记录 → no_execution；失败入 errors 并诚实缺省）
  const eventsByTask = new Map<string, TaskEventsResult>();
  for (const taskId of taskIds) {
    try {
      eventsByTask.set(taskId, await fetchTaskEvents(projectId, requirementId, taskId));
    } catch (e) {
      const forbidden = e instanceof AdapterError && (e as AdapterError & { code?: string }).code === 'AC_UNAUTHORIZED';
      const detail = (e instanceof Error ? e.message : String(e)).slice(0, 300);
      eventsByTask.set(taskId, {
        events: [], state: forbidden ? 'forbidden' : 'uncollected',
        detail: forbidden ? DETAIL_EVENTS_FORBIDDEN : DETAIL_EVENTS_UNCOLLECTED,
      });
      errors.push({ taskId, detail: `${forbidden ? DETAIL_EVENTS_FORBIDDEN : DETAIL_EVENTS_UNCOLLECTED}：${detail}` });
    }
  }

  // 每任务最新 config_declared / runtime_observed 快照（listTeamConfigSnapshots 已按 round/attempt/id 升序）
  const declaredByTask = new Map<string, TeamConfigSnapshotDto>();
  const observedByTask = new Map<string, TeamConfigSnapshotDto>();
  for (const s of snapshots) {
    if (input.taskId != null && s.teamTaskId !== input.taskId) continue;
    if (s.source === 'config_declared') declaredByTask.set(s.teamTaskId, s);
    else if (s.source === 'runtime_observed') observedByTask.set(s.teamTaskId, s);
  }

  // getSkillDetail 配置声明补充（跨任务去重 skill 名；teamId 取首个非空声明快照）
  const skillNames = [...new Set([...declaredByTask.values()].flatMap(s => (s.skillRefs ?? []).map(r => r.skill)))].sort();
  const teamIdForDecl = [...declaredByTask.values()].find(s => s.teamId)?.teamId ?? null;
  const declarations = await loadSkillDeclarations(projectId, teamIdForDecl, skillNames);

  const batchCompareOf = (teamName: string | null): BatchCompareCarry => ({
    a: [requirementCode], b: [], ...(teamName ? { team: teamName } : {}),
  });

  const generated: GeneratedSuggestion[] = [];

  /* ---- skill_state：每任务最新声明快照 × 成员 × Skill ---- */
  for (const [taskId, declared] of declaredByTask) {
    const observed = observedByTask.get(taskId) ?? null;
    const attempts = stats.attempts.filter(a => a.taskId === taskId);
    const ev = eventsByTask.get(taskId) ?? { events: [], state: 'no_execution' as const, detail: DETAIL_NO_EXECUTION };
    const teamName = declared.teamName ?? execRows.find(r => r.task_id === taskId)?.team_name ?? null;
    for (const ref of declared.skillRefs ?? []) {
      const observedMember = !!observed?.members?.some(m => m.kind === 'agent' && sameActorId(m.id, ref.agentId));
      const activity = agentActivityOf(attempts, ref.agentId);
      const actorEvents = ev.events.filter(e => sameActorId(e.actorId, ref.agentId));
      const matches = skillInvocationMatches(actorEvents, ref.skill, [ref.ref]);
      const state = resolveSkillState({ observedMember, agentActive: activity.active, invocationCount: matches.length });
      const history = promptHistoryOf(snapshots, ref.agentId);
      const declaration = declarations.get(ref.skill) ?? null;
      const draftOnly = !!declaration && !declaration.latestVersion && !!declaration.editingVersion;
      const texts = skillTexts(state, ref.skill, ref.agentId, {
        attemptSummary: attemptSummaryOf(attempts), eventCount: activity.eventCount,
        invocationCount: matches.length, draftOnly,
      });
      const evidence: SuggestionEvidence = {
        snapshots: [snapshotRef(declared, ref.ref), ...(observed ? [snapshotRef(observed)] : [])],
        attempts: attempts.slice(0, EVIDENCE_SAMPLE_CAP).map(attemptRef),
        subtasks: activity.subtasks.slice(0, EVIDENCE_SAMPLE_CAP).map(s => ({
          subtaskId: s.subtaskId, taskId: s.taskId, agentId: s.agentId, eventCount: s.eventCount, activeMs: s.activeMs,
        })),
        events: matches,
        promptRefs: history.refs,
        skillDeclaration: declaration,
        eventsState: ev.state,
        eventsDetail: ev.detail,
      };
      const base = {
        key: `skill:${taskId}:${ref.agentId}:${ref.skill}`, kind: 'skill_state' as const,
        teamTaskId: taskId, teamId: declared.teamId, teamName,
        agentId: ref.agentId, skillName: ref.skill, state,
        title: texts.title,
        reason: texts.reasonBase + promptAttributionSuffix(history),
        counterExample: texts.counterExample, adjustment: texts.adjustment, metric: texts.metric,
        evidence, batchCompare: batchCompareOf(teamName),
      };
      generated.push({ ...base, digest: digestOf(base) });
    }
  }

  /* ---- version_mix：任一快照 versionMix=true 的逐 Skill 冲突（快照不可变，键含快照 id） ---- */
  for (const s of snapshots) {
    if (input.taskId != null && s.teamTaskId !== input.taskId) continue;
    if (!s.versionMix || !Array.isArray(s.versionConflicts)) continue;
    const attempts = stats.attempts.filter(a => a.taskId === s.teamTaskId);
    const ev = eventsByTask.get(s.teamTaskId) ?? { events: [], state: 'no_execution' as const, detail: DETAIL_NO_EXECUTION };
    for (const conflict of s.versionConflicts) {
      const evidence: SuggestionEvidence = {
        snapshots: [snapshotRef(s)],
        attempts: attempts.slice(0, EVIDENCE_SAMPLE_CAP).map(attemptRef),
        subtasks: [], events: [],
        promptRefs: [],
        skillDeclaration: declarations.get(conflict.skill) ?? null,
        eventsState: ev.state, eventsDetail: ev.detail,
      };
      const base = {
        key: `mix:${s.id}:${conflict.skill}`, kind: 'version_mix' as const,
        teamTaskId: s.teamTaskId, teamId: s.teamId, teamName: s.teamName,
        agentId: null, skillName: conflict.skill, state: 'configured' as const,
        title: `Skill「${conflict.skill}」同一绑定内版本引用混用`,
        reason: `快照 #${s.id}（${s.bindingEvent}，轮 ${s.roundNo} 尝试 ${s.attemptNo}）同一绑定内解析出多个版本引用：${conflict.refs.join('、')}` +
          `；${NO_PROMPT_HISTORY_REASON}`,
        counterExample: `同一次绑定（${s.bindingEventKey}）内该 Skill 出现 ${conflict.refs.length} 个不同版本引用（见证据快照）`,
        adjustment: '统一该 Skill 的版本引用（冲突集合见证据），经人工确认后调整团队 Skill 绑定（本系统不自动改配置、不下发任务）',
        metric: '后续绑定快照 version_mix=false 且该 Skill 冲突集合为空',
        evidence, batchCompare: batchCompareOf(s.teamName),
      };
      generated.push({ ...base, digest: digestOf(base) });
    }
  }

  /* ---- 落库：幂等 upsert（manual_* 永不覆盖）+ 同指纹零写入 + 消失键标 stale ---- */
  let created = 0, updated = 0, unchanged = 0;
  for (const g of generated) {
    const existing = await queryOne<{ id: number; input_digest: string; stale: boolean }>(
      'SELECT id, input_digest, stale FROM optimization_suggestion WHERE requirement_id = $1 AND suggestion_key = $2',
      [requirementId, g.key]);
    if (existing && existing.input_digest === g.digest && !existing.stale) { unchanged++; continue; }
    const row = await queryOne<SuggestionRow>(
      `INSERT INTO optimization_suggestion
         (project_id, requirement_id, requirement_code, suggestion_key, kind, team_task_id, team_id, team_name,
          agent_id, skill_name, state, title, reason, counter_example, suggested_adjustment, verification_metric,
          evidence, batch_compare, input_digest, rule_version, stale, generated_at, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::jsonb,$18::jsonb,$19,$20,FALSE,NOW(),NOW(),NOW())
       ON CONFLICT ON CONSTRAINT uniq_os_key DO UPDATE SET
         kind = EXCLUDED.kind, team_task_id = EXCLUDED.team_task_id, team_id = EXCLUDED.team_id, team_name = EXCLUDED.team_name,
         agent_id = EXCLUDED.agent_id, skill_name = EXCLUDED.skill_name, state = EXCLUDED.state, title = EXCLUDED.title,
         reason = EXCLUDED.reason, counter_example = EXCLUDED.counter_example, suggested_adjustment = EXCLUDED.suggested_adjustment,
         verification_metric = EXCLUDED.verification_metric, evidence = EXCLUDED.evidence, batch_compare = EXCLUDED.batch_compare,
         input_digest = EXCLUDED.input_digest, rule_version = EXCLUDED.rule_version, stale = FALSE,
         generated_at = NOW(), updated_at = NOW()
       RETURNING ${SUGGESTION_COLS}`,
      [projectId, requirementId, requirementCode, g.key, g.kind, g.teamTaskId, g.teamId, g.teamName,
       g.agentId, g.skillName, g.state, g.title, g.reason, g.counterExample, g.adjustment, g.metric,
       JSON.stringify(g.evidence), JSON.stringify(g.batchCompare), g.digest, SUGGESTION_RULE_VERSION]);
    if (!row) throw new Error('建议 upsert 回读为空（并发删除？）');
    if (existing) updated++; else created++;
  }
  const keys = generated.map(g => g.key);
  const staleMarked = await exec(
    'UPDATE optimization_suggestion SET stale = TRUE, updated_at = NOW() ' +
    'WHERE project_id = $1 AND requirement_id = $2 AND stale = FALSE AND suggestion_key <> ALL($3::varchar[])',
    [projectId, requirementId, keys]);

  const items = await listSuggestions(projectId, requirementId, input.taskId != null ? { taskId: input.taskId } : {});
  return { created, updated, unchanged, staleMarked, items, errors };
}