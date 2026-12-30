/**
 * REQ-2026-1774（产线观测 E05）：TL 行为归集 / 职责差异提示 / 分析读取服务。
 * 设计 docs/design/2026-12-28-req-2026-1774-tl-duty-baseline.md（§2/§3/§6/§7）。
 *
 * 口径（冻结）：
 * - 先确定性事件识别：事件流与 1758 回放同源（listTaskEventsPaged），eventId 去重 + createdAt 升序；
 *   仅归集 TL 本人行为（actorId = task.assignedTo.userId，或 actorType='leader'）。
 * - 「派发测试任务」(dispatch_test) 与「亲自运行测试」(personal_test) 事件形态不相交，结构性互斥（AC2）；
 *   确定性规则不消费工具名/Shell 次数/token 用量——仅凭这些信号零提示（AC2 红线）。
 * - 分布=去重行为事件数（notWorkTimeRatio:true，非工时占比）；未知单列、零提示。
 * - 提示唯一键 (execution_id, event_id)：重复归集刷新规则字段但保留人工标注；同输入幂等（AC5）。
 * - 汇总 hitExecutions=有提示执行数（DISTINCT）、determinableExecutions=有基线且有可判定职责行为的执行数；
 *   同一执行多次命中只计一次（AC5）。
 * - 无基线团队只落行为、hints 恒空；语义分类只写 semantic_* 列，失败不损确定性数据。
 *
 * 硬边界：零需求/队列状态写、零派单、零观测缓存写；凭证仅内存流转绝不落日志/DTO；
 * content 白名单仅 title/assignedTo/reason/version/resultId（1758 同口径，自由文本不出）。
 */
import { query, queryOne } from '../db/pool';
import { AdapterError } from '../domain/ports';
import {
  cstToUtc, getTeamTask, listTaskEventsPaged, type TeamTaskEvent,
} from '../adapters/agentteams-task';
import { dedupeSortEvents } from './requirement-subtask-replay-service';
import { resolveBoundTaskContext } from './agent-team-service';
import { assertRequirementTeamTaskOwned } from './requirement-team-service';
import {
  DUTY_CATEGORIES, DUTY_LABELS, TL_DUTY_RULE_VERSION, enabledDutiesOf, getLatestBaseline,
  type BaselineDto, type DutyCategory,
} from './tl-duty-baseline-service';

/* ---------------- 行为种与标签（规则版本 e05-r1） ---------------- */

export const BEHAVIOR_LABELS: Record<string, string> = {
  dispatch_test: '派发测试任务',
  dispatch_subtask: '派发子任务',
  takeover_test: '接管测试任务',
  takeover_other: '接管非测试任务',
  personal_test: '亲自运行测试',
  self_execution: '亲自执行(非测试)',
  review_accept: '验收子任务',
  review_revision: '要求返修',
  coordination: '阻塞/恢复协调',
  other: '其他行为',
};

/** 测试类子任务判定（确定性关键词；证据=标题+命中词）。仅消费子任务标题，不消费工具名/Shell 次数。
 *  「回放」是产品功能名（子任务指派回放）非测试语义，不入关键词（避免 1758 夹具「实现回放抽屉」误判）；
 *  缩写「单测」不入关键词（避免夹具改名标题「（含单测）」歧义），测试类标题以 测试/验证/质检/test/verify/qa 为准。 */
export const TEST_TITLE_PATTERN = /测试|验证|质检|test|verify|qa/i;

export function matchTestKeyword(title: string | null): string | null {
  if (!title) return null;
  const m = TEST_TITLE_PATTERN.exec(title);
  return m ? m[0] : null;
}

/* ---------------- 确定性分类（纯函数，可单测直接复算） ---------------- */

export interface BehaviorEvidence {
  title?: string;
  assignedTo?: { userId: string; displayName: string; assigneeType: string };
  testKeyword?: string;
  reason?: string;
  version?: number;
  resultId?: string;
}

export interface ClassifiedBehavior {
  eventId: string;
  eventType: string;
  subTaskId: string | null;
  actorId: string;
  actorType: string | null;
  actorDisplayName: string | null;
  /** UTC ISO（cstToUtc 既有口径）；解析失败 null（不造数） */
  occurredAt: string | null;
  behavior: string;
  duty: DutyCategory;
  evidence: BehaviorEvidence;
}

function assignedToOf(content: Record<string, unknown> | null | undefined): BehaviorEvidence['assignedTo'] | null {
  const a = content?.assignedTo;
  if (!a || typeof a !== 'object') return null;
  const o = a as Record<string, unknown>;
  const userId = String(o.userId ?? '');
  if (!userId) return null;
  return { userId, displayName: String(o.displayName ?? ''), assigneeType: String(o.assigneeType ?? '') };
}

/** 指派边界（1758 同口径 + subtask_dispatched 重派）：created / dispatched / updated 含 assignedTo */
function isAssignmentEvent(e: TeamTaskEvent): boolean {
  return e.type === 'subtask_created' || e.type === 'subtask_dispatched'
    || (e.type === 'subtask_updated' && assignedToOf(e.content) !== null);
}

function tlUserIdOf(task: Record<string, unknown>): string | null {
  const a = (task.assignedTo && typeof task.assignedTo === 'object' ? task.assignedTo : {}) as Record<string, unknown>;
  return typeof a.userId === 'string' && a.userId ? a.userId : null;
}

/** 快照 subTasks 标题兜底（事件缺 created 历史时仍可判定测试类；无证据 null） */
function snapshotTitlesOf(task: Record<string, unknown>): Map<string, string> {
  const out = new Map<string, string>();
  const subs = Array.isArray(task.subTasks) ? (task.subTasks as Array<Record<string, unknown>>) : [];
  for (const s of subs) {
    if (!s || typeof s !== 'object') continue;
    const id = String(s.subTaskId ?? '');
    const title = typeof s.title === 'string' && s.title !== '' ? s.title : null;
    if (id && title) out.set(id, title);
  }
  return out;
}

/**
 * 确定性行为分类（AC2 互斥核心）：
 * - dispatch_test 仅来自「指派边界事件且指派对象≠TL 且测试类标题」；
 * - personal_test 仅来自「ack/submit 事件且测试类标题且最近指派对象=TL」；
 * 两类事件形态不相交 → 单事件不可能同时命中。指派对象缺失（缺历史）不猜 → self_execution/unknown。
 * 工具名/Shell 次数等信号不在任何规则输入中：此类事件落 other/unknown，零提示。
 */
export function classifyTlBehaviors(opts: { task: Record<string, unknown>; events: TeamTaskEvent[] }): ClassifiedBehavior[] {
  const tlUserId = tlUserIdOf(opts.task);
  const sorted = dedupeSortEvents(opts.events);
  const titles = snapshotTitlesOf(opts.task);
  const assignees = new Map<string, BehaviorEvidence['assignedTo']>();
  const out: ClassifiedBehavior[] = [];

  for (const e of sorted) {
    const sub = e.subTaskId;
    // 状态传播：标题（改名事件传播当时标题，1758 同口径）与最近指派对象
    const t = e.content?.title;
    if (sub && typeof t === 'string' && t !== '') titles.set(sub, t);
    const assignee = assignedToOf(e.content);
    if (sub && assignee) assignees.set(sub, assignee);

    const actorId = e.actorId ?? '';
    const isTl = (!!tlUserId && actorId === tlUserId) || e.actorType === 'leader';
    if (!isTl || !actorId) continue;

    const title = sub ? titles.get(sub) ?? null : null;
    const testKeyword = matchTestKeyword(title);
    const evidence: BehaviorEvidence = {};
    if (title) evidence.title = title;
    if (testKeyword) evidence.testKeyword = testKeyword;

    let behavior: string;
    let duty: DutyCategory;
    if (isAssignmentEvent(e) && assignee) {
      evidence.assignedTo = assignee;
      const self = !!tlUserId && assignee.userId === tlUserId;
      if (self) {
        behavior = testKeyword ? 'takeover_test' : 'takeover_other';
        duty = testKeyword ? 'compile_test' : 'unknown';
      } else {
        behavior = testKeyword ? 'dispatch_test' : 'dispatch_subtask';
        duty = 'dispatch';
      }
    } else if (e.type === 'subtask_acknowledged' || e.type === 'subtask_submitted') {
      const latest = sub ? assignees.get(sub) : undefined;
      if (testKeyword && latest && tlUserId && latest.userId === tlUserId) {
        behavior = 'personal_test';
        duty = 'compile_test';
      } else {
        behavior = 'self_execution';
        duty = 'unknown';
      }
      if (typeof e.content?.version === 'number' && Number.isFinite(e.content.version)) evidence.version = e.content.version;
      if (typeof e.content?.resultId === 'string' && e.content.resultId !== '') evidence.resultId = e.content.resultId;
    } else if (e.type === 'subtask_accepted') {
      behavior = 'review_accept';
      duty = 'tech_review';
      if (typeof e.content?.version === 'number' && Number.isFinite(e.content.version)) evidence.version = e.content.version;
    } else if (e.type === 'subtask_revision_requested') {
      behavior = 'review_revision';
      duty = 'tech_review';
    } else if (e.type === 'blocked_reported' || e.type === 'subtask_resumed') {
      behavior = 'coordination';
      duty = 'dispatch';
      if (typeof e.content?.reason === 'string' && e.content.reason !== '') evidence.reason = e.content.reason;
    } else {
      behavior = 'other';
      duty = 'unknown';
    }

    out.push({
      eventId: e.eventId, eventType: e.type, subTaskId: sub,
      actorId, actorType: e.actorType ?? null, actorDisplayName: e.actorDisplayName ?? null,
      occurredAt: cstToUtc(e.createdAt)?.toISOString() ?? null,
      behavior, duty, evidence,
    });
  }
  return out;
}

/* ---------------- 提示生成（可能解释；AC4 字段齐全） ---------------- */

const DUTY_EXPLANATIONS: Record<string, string> = {
  intent: 'TL 进行了意图理解类行为，但基线未将其列为应然职责：可能为合理兜底（需求澄清缺人），也可能为职责偏离，请结合当时上下文标注',
  dispatch: 'TL 进行了派单协调类行为，但基线未将其列为应然职责：可能为合理兜底（协调缺位），也可能为职责偏离，请结合当时上下文标注',
  code_reading: 'TL 进行了代码阅读类行为，但基线未将其列为应然职责：可能为合理兜底（评审前置阅读），也可能为职责偏离，请结合当时上下文标注',
  tech_review: 'TL 进行了技术评审类行为，但基线未将其列为应然职责：可能为合理兜底（评审人力不足），也可能为职责偏离，请结合当时上下文标注',
  compile_test: 'TL 亲自运行测试：可能为合理兜底（测试人力不足/紧急验证），也可能为职责偏离；工具名或 Shell 次数本身不构成越界证据，请结合当时上下文标注',
  env_debug: 'TL 进行了环境排障类行为，但基线未将其列为应然职责：可能为合理兜底（环境故障紧急），也可能为职责偏离，请结合当时上下文标注',
  delivery_summary: 'TL 进行了交付总结类行为，但基线未将其列为应然职责：可能为合理兜底（交付缺人），也可能为职责偏离，请结合当时上下文标注',
};

export function explanationFor(duty: DutyCategory): string {
  return DUTY_EXPLANATIONS[duty] ?? 'TL 行为与基线应然职责存在差异，请结合当时上下文标注';
}

/* ---------------- DB 行与 DTO ---------------- */

interface ExecRow {
  id: number; requirement_id: number; project_id: number; task_id: string; team_name: string | null;
  team_id: string | null; attempt: number; sent_at: Date | null; finished_at: Date | null; outcome: string;
}
const EXEC_COLS = 'id, requirement_id, project_id, task_id, team_name, team_id, attempt, sent_at, finished_at, outcome';

interface BehaviorRow {
  id: number; execution_id: number; team_task_id: string; team_id: string | null;
  event_id: string; event_type: string; sub_task_id: string | null;
  actor_id: string | null; actor_type: string | null; occurred_at: Date | null;
  behavior: string; duty: string; evidence: BehaviorEvidence;
  semantic_state: string; semantic_duty: string | null; semantic_note: string | null;
}
const BEHAVIOR_COLS = 'id, execution_id, team_task_id, team_id, event_id, event_type, sub_task_id, actor_id, actor_type, occurred_at, behavior, duty, evidence, semantic_state, semantic_duty, semantic_note';

interface HintRow {
  id: number; project_id: number; requirement_id: number; execution_id: number; team_task_id: string; team_id: string;
  baseline_version: number; rule_version: string; event_id: string; sub_task_id: string | null;
  actor_id: string; actor_role: string; behavior: string; duty: string;
  occurred_at: Date | null; explanation: string; evidence: BehaviorEvidence;
  annotation: string | null; annotated_by: string | null; annotated_at: Date | null;
}
const HINT_COLS = 'id, project_id, requirement_id, execution_id, team_task_id, team_id, baseline_version, rule_version, event_id, sub_task_id, actor_id, actor_role, behavior, duty, occurred_at, explanation, evidence, annotation, annotated_by, annotated_at';

const iso = (d: Date | null | undefined): string | null => (d instanceof Date ? d.toISOString() : d ? String(d) : null);

export interface HintDto {
  id: number; eventId: string; subTaskId: string | null; actorId: string; actorRole: string;
  behavior: string; behaviorLabel: string; duty: string; dutyLabel: string;
  occurredAt: string | null; baselineVersion: number; ruleVersion: string; explanation: string;
  annotation: string | null; annotatedBy: string | null; annotatedAt: string | null; evidence: BehaviorEvidence;
}

function hintDto(r: HintRow): HintDto {
  return {
    id: Number(r.id), eventId: r.event_id, subTaskId: r.sub_task_id, actorId: r.actor_id, actorRole: r.actor_role,
    behavior: r.behavior, behaviorLabel: BEHAVIOR_LABELS[r.behavior] ?? r.behavior,
    duty: r.duty, dutyLabel: DUTY_LABELS[r.duty as DutyCategory] ?? r.duty,
    occurredAt: iso(r.occurred_at), baselineVersion: Number(r.baseline_version), ruleVersion: r.rule_version,
    explanation: r.explanation, annotation: r.annotation, annotatedBy: r.annotated_by, annotatedAt: iso(r.annotated_at),
    evidence: r.evidence ?? {},
  };
}

export interface UnknownEventDto {
  eventId: string; behavior: string; behaviorLabel: string; occurredAt: string | null;
  semanticState: string; semanticDuty: string | null; semanticNote: string | null; evidence: BehaviorEvidence;
}

export interface ExecutionAnalysis {
  executionId: number; taskId: string; attempt: number; teamId: string | null; teamName: string | null;
  outcome: string; sentAt: string | null; finishedAt: string | null;
  baseline: { version: number; ruleVersion: string } | null;
  behaviorTotal: number;
  behaviorDistribution: { behavior: string; label: string; count: number }[];
  dutyDistribution: { duty: string; label: string; count: number }[];
  unknownCount: number;
  unknownEvents: UnknownEventDto[];
  hints: HintDto[];
}

export interface DutySummary { totalExecutions: number; determinableExecutions: number; hitExecutions: number }

export const DISTRIBUTION_NOTE = '分布按去重行为事件数统计，非工时占比';

/* ---------------- 归集编排（幂等；上游失败单执行 422 / 全量逐执行 best-effort） ---------------- */

const MAX_EVENT_PAGES = 10;
const EVENT_PAGE_LIMIT = 100;
const MAX_EVENTS = 1000;

export interface AggregateInput {
  projectId: number;
  requirementId: number;
  activeTeamTaskId: string | null;
  taskId?: string | null;
}

export interface AggregateExecutionResult {
  taskId: string; executionId: number; teamId: string; teamName: string; attempt: number;
  stored: number; duplicates: number; hintsCreated: number; baselineVersion: number | null; truncated: boolean;
}

async function loadExecutions(input: AggregateInput): Promise<ExecRow[]> {
  if (input.taskId) {
    await assertRequirementTeamTaskOwned(
      input.requirementId, input.activeTeamTaskId, input.taskId, '任务不属于该需求，不能归集其 TL 行为');
    const row = await queryOne<ExecRow>(
      `SELECT ${EXEC_COLS} FROM requirement_execution WHERE requirement_id = $1 AND channel = 'team' AND task_id = $2`,
      [input.requirementId, input.taskId]);
    if (!row) throw new AdapterError('该任务暂无执行记录，无法归集 TL 行为');
    return [row];
  }
  return await query<ExecRow>(
    `SELECT ${EXEC_COLS} FROM requirement_execution WHERE requirement_id = $1 AND channel = 'team' ORDER BY id ASC`,
    [input.requirementId]);
}

/** 单执行归集：拉事件流（1758 同上限）→ 确定性分类 → 幂等落库 → 有基线才生成提示。 */
async function aggregateOne(input: AggregateInput, execRow: ExecRow): Promise<AggregateExecutionResult> {
  const taskId = execRow.task_id;
  const bound = await resolveBoundTaskContext(input.projectId, input.requirementId, { taskId });
  const baseUrl = bound.taskApiBase;
  const accessToken = bound.team.accessToken;
  const teamId = bound.binding.teamId;

  const { task } = await getTeamTask({ baseUrl, accessToken, taskId });

  const events: TeamTaskEvent[] = [];
  let cursor: string | undefined;
  let truncated = false;
  const seenCursors = new Set<string>();
  for (let p = 0; p < MAX_EVENT_PAGES; p++) {
    const page = await listTaskEventsPaged({ baseUrl, accessToken, taskId, cursor, limit: EVENT_PAGE_LIMIT });
    for (const e of page.events) if (events.length < MAX_EVENTS) events.push(e);
    if (!page.nextCursor) break;
    if (events.length >= MAX_EVENTS || p === MAX_EVENT_PAGES - 1 || seenCursors.has(page.nextCursor)) { truncated = true; break; }
    seenCursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }

  const classified = classifyTlBehaviors({ task, events });
  let stored = 0;
  let duplicates = 0;
  for (const b of classified) {
    const row = await queryOne<{ id: number }>(
      `INSERT INTO tl_behavior_event
         (project_id, requirement_id, execution_id, team_task_id, team_id, event_id, event_type, sub_task_id,
          actor_id, actor_type, occurred_at, behavior, duty, evidence, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb, NOW(), NOW())
       ON CONFLICT (team_task_id, event_id) DO NOTHING
       RETURNING id`,
      [input.projectId, input.requirementId, Number(execRow.id), taskId, teamId, b.eventId, b.eventType,
       b.subTaskId, b.actorId, b.actorType, b.occurredAt, b.behavior, b.duty, JSON.stringify(b.evidence)]);
    if (row) stored++; else duplicates++;
  }

  // 提示：读已落库行（含语义分类结果）；无基线 → 零提示（只展示行为）
  const baseline = await getLatestBaseline(input.projectId, teamId);
  let hintsCreated = 0;
  if (baseline) {
    const enabled = enabledDutiesOf(baseline);
    const rows = await query<BehaviorRow>(
      `SELECT ${BEHAVIOR_COLS} FROM tl_behavior_event WHERE execution_id = $1 ORDER BY id ASC`, [Number(execRow.id)]);
    for (const r of rows) {
      const effective: DutyCategory = (r.semantic_state === 'done' && r.semantic_duty && (DUTY_CATEGORIES as readonly string[]).includes(r.semantic_duty))
        ? r.semantic_duty as DutyCategory
        : r.duty as DutyCategory;
      if (effective === 'unknown' || enabled.has(effective)) continue;
      const existing = await queryOne<{ id: number }>(
        'SELECT id FROM tl_duty_hint WHERE execution_id = $1 AND event_id = $2', [Number(execRow.id), r.event_id]);
      if (existing) {
        // 重复归集：刷新规则字段，保留人工标注（annotation/annotated_by/annotated_at 不动）
        await queryOne(
          `UPDATE tl_duty_hint SET team_id = $3, baseline_version = $4, rule_version = $5, behavior = $6, duty = $7,
             occurred_at = $8, explanation = $9, evidence = $10::jsonb, updated_at = NOW()
           WHERE id = $1 AND event_id = $2 RETURNING id`,
          [Number(existing.id), r.event_id, teamId, baseline.version, baseline.ruleVersion, r.behavior, effective,
           iso(r.occurred_at), explanationFor(effective), JSON.stringify(r.evidence ?? {})]);
      } else {
        await queryOne(
          `INSERT INTO tl_duty_hint
             (project_id, requirement_id, execution_id, team_task_id, team_id, baseline_version, rule_version,
              event_id, sub_task_id, actor_id, actor_role, behavior, duty, occurred_at, explanation, evidence, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'leader', $11, $12, $13, $14, $15::jsonb, NOW(), NOW())
           RETURNING id`,
          [input.projectId, input.requirementId, Number(execRow.id), taskId, teamId, baseline.version, baseline.ruleVersion,
           r.event_id, r.sub_task_id, r.actor_id ?? '', r.behavior, effective, iso(r.occurred_at),
           explanationFor(effective), JSON.stringify(r.evidence ?? {})]);
        hintsCreated++;
      }
    }
  }

  return {
    taskId, executionId: Number(execRow.id), teamId, teamName: bound.binding.teamName, attempt: Number(execRow.attempt),
    stored, duplicates, hintsCreated, baselineVersion: baseline?.version ?? null, truncated,
  };
}

/** 归集入口：?taskId 单执行（失败 422）；缺省全部 team 执行（逐执行 best-effort，失败入 errors）。 */
export async function aggregateTlDuty(input: AggregateInput): Promise<{
  executions: AggregateExecutionResult[]; errors: { taskId: string; detail: string }[]; summary: DutySummary;
}> {
  const rows = await loadExecutions(input);
  const executions: AggregateExecutionResult[] = [];
  const errors: { taskId: string; detail: string }[] = [];
  for (const r of rows) {
    if (input.taskId) {
      executions.push(await aggregateOne(input, r)); // 单执行：上游失败 AdapterError 透传 → 422
    } else {
      try {
        executions.push(await aggregateOne(input, r));
      } catch (e) {
        errors.push({ taskId: r.task_id, detail: e instanceof AdapterError ? e.message : '归集失败（上游或内部错误）' });
      }
    }
  }
  return { executions, errors, summary: await summarizeRequirement(input.requirementId) };
}

/* ---------------- 汇总（DISTINCT 执行；AC5） ---------------- */

export async function summarizeRequirement(requirementId: number): Promise<DutySummary> {
  const total = await queryOne<{ n: number }>(
    "SELECT COUNT(*)::int AS n FROM requirement_execution WHERE requirement_id = $1 AND channel = 'team'",
    [requirementId]);
  // 可判定执行 = 有基线（行为行 team_id 对应最新基线存在）且 ≥1 条 duty≠unknown 的行为事件
  const determinable = await queryOne<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM (
       SELECT b.execution_id
       FROM tl_behavior_event b
       WHERE b.requirement_id = $1 AND b.duty <> 'unknown' AND b.team_id IS NOT NULL
         AND EXISTS (SELECT 1 FROM tl_duty_baseline bl WHERE bl.project_id = b.project_id AND bl.team_id = b.team_id)
       GROUP BY b.execution_id
     ) t`,
    [requirementId]);
  const hit = await queryOne<{ n: number }>(
    'SELECT COUNT(DISTINCT execution_id)::int AS n FROM tl_duty_hint WHERE requirement_id = $1',
    [requirementId]);
  return {
    totalExecutions: Number(total?.n ?? 0),
    determinableExecutions: Number(determinable?.n ?? 0),
    hitExecutions: Number(hit?.n ?? 0),
  };
}

/* ---------------- 分析读取（纯 DB，零上游调用） ---------------- */

export async function getTlDutyAnalysis(input: AggregateInput): Promise<{
  requirementId: number; notWorkTimeRatio: true; distributionNote: string;
  executions: ExecutionAnalysis[]; summary: DutySummary;
}> {
  const rows = await loadExecutions(input);
  const executions: ExecutionAnalysis[] = [];
  for (const r of rows) {
    const behaviors = await query<BehaviorRow>(
      `SELECT ${BEHAVIOR_COLS} FROM tl_behavior_event WHERE execution_id = $1 ORDER BY occurred_at ASC NULLS LAST, event_id ASC`,
      [Number(r.id)]);
    const hints = await query<HintRow>(
      `SELECT ${HINT_COLS} FROM tl_duty_hint WHERE execution_id = $1 ORDER BY occurred_at ASC NULLS LAST, id ASC`,
      [Number(r.id)]);
    const teamId = r.team_id ?? behaviors.find(b => b.team_id)?.team_id ?? null;
    const baseline = teamId ? await getLatestBaseline(input.projectId, teamId) : null;

    const behaviorCounts = new Map<string, number>();
    const dutyCounts = new Map<string, number>();
    const unknownEvents: UnknownEventDto[] = [];
    for (const b of behaviors) {
      behaviorCounts.set(b.behavior, (behaviorCounts.get(b.behavior) ?? 0) + 1);
      dutyCounts.set(b.duty, (dutyCounts.get(b.duty) ?? 0) + 1);
      if (b.duty === 'unknown') {
        unknownEvents.push({
          eventId: b.event_id, behavior: b.behavior, behaviorLabel: BEHAVIOR_LABELS[b.behavior] ?? b.behavior,
          occurredAt: iso(b.occurred_at), semanticState: b.semantic_state, semanticDuty: b.semantic_duty,
          semanticNote: b.semantic_note, evidence: b.evidence ?? {},
        });
      }
    }
    executions.push({
      executionId: Number(r.id), taskId: r.task_id, attempt: Number(r.attempt),
      teamId, teamName: r.team_name, outcome: r.outcome, sentAt: iso(r.sent_at), finishedAt: iso(r.finished_at),
      baseline: baseline ? { version: baseline.version, ruleVersion: baseline.ruleVersion } : null,
      behaviorTotal: behaviors.length,
      behaviorDistribution: [...behaviorCounts.entries()].map(([behavior, count]) => ({
        behavior, label: BEHAVIOR_LABELS[behavior] ?? behavior, count,
      })),
      dutyDistribution: DUTY_CATEGORIES.filter(c => dutyCounts.has(c)).map(c => ({
        duty: c, label: DUTY_LABELS[c], count: dutyCounts.get(c)!,
      })),
      unknownCount: dutyCounts.get('unknown') ?? 0,
      unknownEvents,
      hints: hints.map(hintDto),
    });
  }
  return {
    requirementId: input.requirementId, notWorkTimeRatio: true, distributionNote: DISTRIBUTION_NOTE,
    executions, summary: await summarizeRequirement(input.requirementId),
  };
}

/* ---------------- 提示标注（人工：合理兜底/职责偏离/误判；幂等） ---------------- */

export const HINT_ANNOTATIONS = ['reasonable_fallback', 'deviation', 'misjudgment'] as const;
export type HintAnnotation = typeof HINT_ANNOTATIONS[number];

export async function getHintById(hintId: number): Promise<HintRow | null> {
  const row = await queryOne<HintRow>(`SELECT ${HINT_COLS} FROM tl_duty_hint WHERE id = $1`, [hintId]);
  return row ?? null;
}

export async function annotateHint(hintId: number, annotation: HintAnnotation | null, username: string): Promise<HintDto> {
  const row = await queryOne<HintRow>(
    `UPDATE tl_duty_hint SET annotation = $2, annotated_by = $3, annotated_at = ${annotation === null ? 'NULL' : 'NOW()'}, updated_at = NOW()
     WHERE id = $1 RETURNING ${HINT_COLS}`,
    [hintId, annotation, annotation === null ? null : username]);
  if (!row) throw new AdapterError('提示不存在或已被删除');
  return hintDto(row);
}

/** 语义分类候选行（供 tl-duty-semantic-service；duty=unknown 或指定 eventIds） */
export async function listSemanticCandidates(executionIds: number[], eventIds?: string[]): Promise<BehaviorRow[]> {
  if (executionIds.length === 0) return [];
  const ph = executionIds.map((_, i) => '$' + (i + 1)).join(', ');
  const rows = await query<BehaviorRow>(
    `SELECT ${BEHAVIOR_COLS} FROM tl_behavior_event WHERE execution_id IN (${ph}) ORDER BY id ASC`, executionIds);
  return rows.filter(r => {
    if (eventIds && eventIds.length > 0) return eventIds.includes(r.event_id);
    return r.duty === 'unknown';
  });
}

export type { BehaviorRow, HintRow, ExecRow, BaselineDto };
export { TL_DUTY_RULE_VERSION };