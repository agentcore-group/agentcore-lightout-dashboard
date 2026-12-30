// 需求分流规则（唯一契约：docs/design/2026-12-26-requirement-routing-rules.md）。
// Webhook 自动入队为「按分流规则入队」时，需求首次入库按本产线规则匹配（priority 升序、同值 id 升序、仅启用规则），
// 命中 → 加入目标流程队列；未命中 → 回落默认团队（与原 autoEnqueue 行为一致）；目标流程停用/入队失败 → 不派发，
// 需求停留待评审并写时间线事件。规则 CRUD + 试算（当前待评审需求）+ 补跑（对待评审需求执行一次）。
// 触发入口只有一处语义：autoEnqueueOnInsert（需求 webhook 与自定义通道 webhook 两个入库点调用），
// 触发时机沿用既有约束：仅「新建」（upserted.inserted），重复推送不重复分流。

import { z } from 'zod';
import { exec, query, queryOne } from '../db/pool';
import { AdapterError } from '../domain/ports';
import { enqueueRequirement } from './queue-enqueue';
import { addRequirementEvent } from './requirement-service';
import { getAutoEnqueueMode, type AutoEnqueueMode } from './webhook-service';
// REQ-2026-1764（设计 D4.3）：webhook 自动入队来源透传（type-only，运行期零循环）
import type { AuditActor } from './audit-service';

/* ---------------- 条件契约（§3.3） ---------------- */

export const ROUTING_FIELDS = ['owner', 'priority', 'title', 'source'] as const;
export type RoutingField = typeof ROUTING_FIELDS[number];
export type RoutingOp = 'eq' | 'ne' | 'in' | 'not_in' | 'contains' | 'not_contains';

export const ROUTING_FIELD_LABEL: Record<RoutingField, string> = {
  owner: '负责人', priority: '优先级', title: '标题', source: '需求来源',
};
export const ROUTING_OP_LABEL: Record<RoutingOp, string> = {
  eq: '等于', ne: '不等于', 'in': '属于列表', not_in: '不属于列表', contains: '包含', not_contains: '不包含',
};

/** 各字段允许的比较方式（字段与操作符错配 → 400 中文报错） */
const FIELD_OPS: Record<RoutingField, RoutingOp[]> = {
  owner: ['eq', 'ne', 'in', 'not_in'],
  priority: ['eq', 'ne', 'in', 'not_in'],
  title: ['contains', 'not_contains'],
  source: ['eq', 'ne'],
};

const LIST_OPS: RoutingOp[] = ['in', 'not_in'];

const conditionValueText = z.string().trim().min(1, '比较值不能为空').max(200, '比较值不能超过 200 字符');
const routingConditionSchema = z.object({
  field: z.enum(ROUTING_FIELDS),
  op: z.enum(['eq', 'ne', 'in', 'not_in', 'contains', 'not_contains']),
  value: z.union([conditionValueText, z.array(conditionValueText).min(1, '列表至少 1 项').max(20, '列表最多 20 项')]),
}).superRefine((c, ctx) => {
  const isList = Array.isArray(c.value);
  if (LIST_OPS.includes(c.op) && !isList) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: `比较方式「${ROUTING_OP_LABEL[c.op]}」的比较值须为列表` });
  }
  if (!LIST_OPS.includes(c.op) && isList) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: `比较方式「${ROUTING_OP_LABEL[c.op]}」的比较值须为单个值` });
  }
  if (!FIELD_OPS[c.field].includes(c.op)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: `字段「${ROUTING_FIELD_LABEL[c.field]}」不支持比较方式「${ROUTING_OP_LABEL[c.op]}」` });
  }
});

export interface RoutingCondition {
  field: RoutingField;
  op: RoutingOp;
  value: string | string[];
}

/** 新建规则请求体 */
export const routingRuleCreateSchema = z.object({
  name: z.string().trim().min(1, '规则名称不能为空').max(64, '规则名称不能超过 64 字符')
    .refine(v => !/[\u0000-\u001f\u007f]/.test(v), '规则名称不能包含换行或控制字符'),
  priority: z.number().int('优先级须为整数').min(0, '优先级须 ≥ 0').max(9999, '优先级不能超过 9999').optional().default(100),
  enabled: z.boolean().optional().default(true),
  conditions: z.array(routingConditionSchema).min(1, '至少需要一行匹配条件').max(10, '单个规则最多 10 行匹配条件'),
  workflowDefinitionId: z.number().int('目标流程须为整数').positive('目标流程无效'),
});

/** 修改规则请求体（全部可选；未传字段保持原值） */
export const routingRuleUpdateSchema = routingRuleCreateSchema.partial();

export type RoutingRuleInput = z.infer<typeof routingRuleCreateSchema>;

/** 匹配对象：需求当前可用于匹配的字段（全部按字符串比较；缺失按空串） */
export interface RoutingSubject { owner: string; priority: string; title: string; source: string }

/** 单行条件匹配（纯函数）：负责人/来源不区分大小写与首尾空白；标题包含不区分大小写 */
export function matchRoutingCondition(c: RoutingCondition, s: RoutingSubject): boolean {
  const actual = String(s[c.field] ?? '');
  const norm = (v: string) => v.trim().toLowerCase();
  if (c.op === 'eq') return norm(actual) === norm(String(c.value));
  if (c.op === 'ne') return norm(actual) !== norm(String(c.value));
  if (c.op === 'contains') return norm(actual).includes(norm(String(c.value)));
  if (c.op === 'not_contains') return !norm(actual).includes(norm(String(c.value)));
  const list = (Array.isArray(c.value) ? c.value : [String(c.value)]).map(norm);
  const hit = list.includes(norm(actual));
  return c.op === 'in' ? hit : !hit;
}

/** 多行条件（行间 AND）+ 多规则匹配（纯函数）：rules 须已按匹配顺序排列；返回首个命中的规则（全部条件满足） */
export function matchRoutingRule(
  rules: Array<{ id: number; conditions: RoutingCondition[] }>, s: RoutingSubject,
): { id: number } | null {
  for (const r of rules) {
    if ((r.conditions ?? []).length && r.conditions.every(c => matchRoutingCondition(c, s))) return { id: r.id };
  }
  return null;
}

/* ---------------- 行模型 / DTO / CRUD ---------------- */

interface RuleRow {
  id: number;
  project_id: number;
  name: string;
  priority: number;
  enabled: boolean;
  conditions: RoutingCondition[];
  workflow_definition_id: number;
  created_by: number | null;
  created_at: string;
  updated_at: string;
  flow_name?: string;
  flow_enabled?: boolean;
}

export interface RoutingRuleDto {
  id: number;
  projectId: number;
  name: string;
  priority: number;
  enabled: boolean;
  conditions: RoutingCondition[];
  workflowDefinitionId: number;
  workflowName: string;
  /** 目标流程当前是否启用（停用的流程不会被执行分流） */
  flowEnabled: boolean;
  createdBy: number | null;
  createdAt: string;
  updatedAt: string;
}

const SELECT_RULE = 'SELECT r.*, wd.name AS flow_name, wd.enabled AS flow_enabled '
  + 'FROM requirement_routing_rule r LEFT JOIN workflow_definition wd ON wd.id = r.workflow_definition_id';
const DUP_SQL = 'SELECT id FROM requirement_routing_rule WHERE project_id = $1 AND name = $2 AND id <> $3';
const INSERT_SQL = 'INSERT INTO requirement_routing_rule (project_id, name, priority, enabled, conditions, workflow_definition_id, created_by) '
  + 'VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7) RETURNING id';

function toDto(r: RuleRow): RoutingRuleDto {
  return {
    id: Number(r.id),
    projectId: Number(r.project_id),
    name: r.name,
    priority: Number(r.priority),
    enabled: !!r.enabled,
    conditions: Array.isArray(r.conditions) ? r.conditions : [],
    workflowDefinitionId: Number(r.workflow_definition_id),
    workflowName: r.flow_name ?? ('流程 #' + r.workflow_definition_id),
    flowEnabled: r.flow_enabled !== false,
    createdBy: r.created_by != null ? Number(r.created_by) : null,
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
  };
}

async function loadRule(id: number): Promise<RuleRow> {
  const row = await queryOne<RuleRow>(SELECT_RULE + ' WHERE r.id = $1', [id]);
  if (!row) throw new AdapterError('分流规则不存在');
  return row;
}

/** 目标流程须存在且属于本产线（停用流程允许被规则引用，运行期跳过并留痕） */
async function assertFlowInProject(projectId: number, workflowDefinitionId: number): Promise<{ name: string; enabled: boolean }> {
  const d = await queryOne<{ name: string; enabled: boolean }>(
    'SELECT name, enabled FROM workflow_definition WHERE id = $1 AND project_id = $2', [workflowDefinitionId, projectId]);
  if (!d) throw new AdapterError('目标流程不存在或不属于本产线，请重新选择');
  return { name: d.name, enabled: !!d.enabled };
}

async function assertNameFree(projectId: number, name: string, excludeId: number): Promise<void> {
  const dup = await queryOne<{ id: number }>(DUP_SQL, [projectId, name, excludeId]);
  if (dup) throw new AdapterError(`分流规则名称「${name}」已存在，请换一个名称`);
}

/** 列表类操作符的值去重（保持顺序）、去除空白空项，避免重复项干扰试算/展示 */
function normalizeConditions(conditions: RoutingCondition[]): RoutingCondition[] {
  return conditions.map(c => ({
    ...c,
    value: Array.isArray(c.value) ? [...new Set(c.value.map(v => v.trim()))].filter(Boolean) : c.value,
  }));
}

/** 列表（按匹配顺序：priority 升序、同值 id 升序） */
export async function listRoutingRules(projectId: number): Promise<RoutingRuleDto[]> {
  const rows = await query<RuleRow>(SELECT_RULE + ' WHERE r.project_id = $1 ORDER BY r.priority, r.id', [projectId]);
  return rows.map(toDto);
}

export async function getRoutingRule(id: number): Promise<RoutingRuleDto> {
  return toDto(await loadRule(id));
}

export async function createRoutingRule(
  projectId: number, body: unknown, user: { id: number },
): Promise<RoutingRuleDto> {
  const parsed = routingRuleCreateSchema.parse(body);
  const input: RoutingRuleInput = { ...parsed, conditions: normalizeConditions(parsed.conditions) };
  await assertFlowInProject(projectId, input.workflowDefinitionId);
  await assertNameFree(projectId, input.name, 0);
  let row: { id: number } | undefined;
  try {
    row = await queryOne<{ id: number }>(INSERT_SQL,
      [projectId, input.name, input.priority, input.enabled, JSON.stringify(input.conditions), input.workflowDefinitionId, user.id]);
  } catch (e) {
    // 并发创建：uniq_rrr_name 唯一约束兜底（23505 → 业务 422，与前置检查文案一致）
    if ((e as { code?: string }).code === '23505') throw new AdapterError(`分流规则名称「${input.name}」已存在，请换一个名称`);
    throw e;
  }
  return toDto(await loadRule(Number(row!.id)));
}

export async function updateRoutingRule(id: number, body: unknown): Promise<RoutingRuleDto> {
  const cur = await loadRule(id);
  const patch = routingRuleUpdateSchema.parse(body);
  const projectId = Number(cur.project_id);
  const name = patch.name !== undefined ? patch.name : cur.name;
  const priority = patch.priority !== undefined ? patch.priority : Number(cur.priority);
  const enabled = patch.enabled !== undefined ? patch.enabled : !!cur.enabled;
  const conditions = patch.conditions !== undefined ? normalizeConditions(patch.conditions) : cur.conditions;
  const flowId = patch.workflowDefinitionId !== undefined ? patch.workflowDefinitionId : Number(cur.workflow_definition_id);
  if (name !== cur.name) await assertNameFree(projectId, name, id);
  await assertFlowInProject(projectId, flowId);
  await exec(
    'UPDATE requirement_routing_rule SET name = $1, priority = $2, enabled = $3, conditions = $4::jsonb, '
    + 'workflow_definition_id = $5, updated_at = NOW() WHERE id = $6',
    [name, priority, enabled, JSON.stringify(conditions), flowId, id]);
  return toDto(await loadRule(id));
}

export async function deleteRoutingRule(id: number): Promise<void> {
  await loadRule(id);
  await exec('DELETE FROM requirement_routing_rule WHERE id = $1', [id]);
}

/** 引用某流程定义的分流规则数（流程定义删除保护，§4.4） */
export async function countRoutingRulesByDefinition(workflowDefinitionId: number): Promise<number> {
  const row = await queryOne<{ n: number }>('SELECT COUNT(*)::int AS n FROM requirement_routing_rule WHERE workflow_definition_id = $1', [workflowDefinitionId]);
  return Number(row?.n ?? 0);
}

/* ---------------- 自动入队（§4.1/§4.2） ---------------- */

interface RuleLite { id: number; name: string; conditions: RoutingCondition[]; workflow_definition_id: number }

/** 启用规则按匹配顺序（轻量列） */
async function enabledRules(projectId: number): Promise<RuleLite[]> {
  return query<RuleLite>(
    'SELECT id, name, conditions, workflow_definition_id FROM requirement_routing_rule '
    + 'WHERE project_id = $1 AND enabled = TRUE ORDER BY priority, id', [projectId]);
}

/** 需求匹配字段（缺失按空串） */
function subjectOf(r: { owner: string | null; priority: string | null; title: string | null; source: string | null }): RoutingSubject {
  return { owner: r.owner ?? '', priority: r.priority ?? '', title: r.title ?? '', source: r.source ?? '' };
}

async function writeRoutingEvent(requirementId: number, eventType: string, message: string, payload: Record<string, unknown>): Promise<void> {
  await addRequirementEvent(requirementId, eventType, null, message, payload).catch(() => undefined);
}

/** 按规则派发单条需求（命中规则 → 目标流程启用则入队并留痕；停用 → 跳过留痕；入队异常归类为 failed 并留痕）。
 *  返回派发结果与入队返回的任务号（仅 enqueued 时可能有值） */
async function dispatchToRule(requirementId: number, rule: RuleLite, flow: { name: string; enabled: boolean }, actor?: AuditActor): Promise<{ result: 'enqueued' | 'skipped' | 'failed'; taskId?: string }> {
  const base = { ruleId: Number(rule.id), ruleName: rule.name, workflowDefinitionId: Number(rule.workflow_definition_id), flowName: flow.name };
  if (!flow.enabled) {
    await writeRoutingEvent(requirementId, 'routing_skipped',
      `命中分流规则「${rule.name}」，但目标流程「${flow.name}」已停用：需求停留在待评审，未自动派发`, { ...base, reason: 'flow_disabled' });
    return { result: 'skipped' };
  }
  try {
    const r = await enqueueRequirement(String(requirementId), { workflowDefinitionId: Number(rule.workflow_definition_id), ...(actor ? { operator: actor } : {}) });
    await writeRoutingEvent(requirementId, 'routing_matched',
      `命中分流规则「${rule.name}」：已加入流程「${flow.name}」的队列`, { ...base, taskId: r.taskId ?? null });
    return { result: 'enqueued', taskId: r.taskId };
  } catch (e) {
    await writeRoutingEvent(requirementId, 'routing_failed',
      `命中分流规则「${rule.name}」，但加入流程「${flow.name}」的队列失败：${(e as Error).message || '未知错误'}（需求保留在待评审，可人工下发）`,
      { ...base, reason: 'enqueue_failed' });
    return { result: 'failed' };
  }
}

export interface AutoEnqueueOutcome {
  mode: AutoEnqueueMode;
  enqueued: boolean;
  taskId?: string;
  /** rules 模式下命中的规则 id（未命中为 null；非 rules 模式为 undefined） */
  ruleId?: number | null;
}

/** 需求首次入库后的自动入队（两处 Webhook 入库点共用的唯一入口）：
 *  off → 不派发；team → 默认团队（首团队，原行为）；rules → 本产线分流规则，未命中回落默认团队。
 *  team/rules 回落路径的入队异常不抛出（需求已落库，可后续人工入队，与改前语义一致）。 */
export async function autoEnqueueOnInsert(opts: { settingKey: string; requirementId: number; projectId: number; actor?: AuditActor }): Promise<AutoEnqueueOutcome> {
  const mode = await getAutoEnqueueMode(opts.settingKey);
  if (mode === 'off') return { mode, enqueued: false };
  const requirementId = Number(opts.requirementId);
  if (mode === 'team') {
    try {
      const r = await enqueueRequirement(String(requirementId), opts.actor ? { operator: opts.actor } : undefined);
      return { mode, enqueued: r.forwarded, taskId: r.taskId };
    } catch {
      return { mode, enqueued: false }; // 入队失败（已在队列/排水期等）不阻断：需求已落库，可后续人工入队
    }
  }
  // rules：读取需求匹配字段 → 规则匹配
  let req: { owner: string | null; priority: string | null; title: string | null; source: string | null } | null = null;
  try {
    req = (await queryOne<{ owner: string | null; priority: string | null; title: string | null; source: string | null }>(
      'SELECT owner, priority, title, source FROM requirement WHERE id = $1 AND project_id = $2', [requirementId, opts.projectId])) ?? null;
  } catch { /* 读取失败按未命中处理（回落默认团队） */ }
  let rule: RuleLite | null = null;
  try {
    const rules = await enabledRules(opts.projectId);
    const hit = req ? matchRoutingRule(rules, subjectOf(req)) : null;
    rule = hit ? (rules.find(r => Number(r.id) === Number(hit.id)) ?? null) : null;
  } catch { /* 规则读取失败按未命中处理（回落默认团队） */ }
  if (rule) {
    const flow = await queryOne<{ name: string; enabled: boolean }>(
      'SELECT name, enabled FROM workflow_definition WHERE id = $1 AND project_id = $2', [rule.workflow_definition_id, opts.projectId]);
    if (flow) {
      const res = await dispatchToRule(requirementId, rule, { name: flow.name, enabled: !!flow.enabled }, opts.actor);
      return { mode, enqueued: res.result === 'enqueued', taskId: res.taskId, ruleId: Number(rule.id) };
    }
    // 规则指向的流程已不属于本产线（防御）：按未命中回落默认团队
    await writeRoutingEvent(requirementId, 'routing_failed', `命中分流规则「${rule.name}」，但目标流程不存在：已改为派发到默认团队`, { ruleId: Number(rule.id), ruleName: rule.name, reason: 'flow_missing' });
  }
  // 未命中分流规则 → 默认团队（与原 autoEnqueue 行为一致）
  try {
    const r = await enqueueRequirement(String(requirementId), opts.actor ? { operator: opts.actor } : undefined);
    if (mode === 'rules') {
      await writeRoutingEvent(requirementId, 'routing_fallback_team', '未命中任何分流规则：已派发到默认团队', { ruleId: null });
    }
    return { mode, enqueued: r.forwarded, taskId: r.taskId, ruleId: null };
  } catch {
    return { mode, enqueued: false, ruleId: null };
  }
}

/* ---------------- 试算 / 补跑（§3.4/§3.5） ---------------- */

interface PendingRow { id: number; code: string; title: string; owner: string | null; priority: string | null; source: string | null }

async function pendingRequirements(projectId: number): Promise<PendingRow[]> {
  return query<PendingRow>(
    "SELECT id, code, title, owner, priority, source FROM requirement WHERE project_id = $1 AND status = 'review' ORDER BY id DESC LIMIT 500",
    [projectId]);
}

/** 试算（只读）：以草稿条件检查本产线当前待评审需求（最近 500 条），返回命中数量与前 10 条样例 */
export async function previewRoutingRule(projectId: number, draft: unknown): Promise<{ total: number; matched: number; samples: Array<{ id: number; code: string; title: string; owner: string; priority: string }> }> {
  const input = routingRuleCreateSchema.partial({ name: true, workflowDefinitionId: true, priority: true, enabled: true }).parse(draft);
  // 试算只依赖 conditions（名称/目标流程可缺省）
  return previewWithConditions(projectId, (input.conditions ?? []) as RoutingCondition[]);
}

export async function previewRoutingRuleById(id: number): Promise<{ total: number; matched: number; samples: Array<{ id: number; code: string; title: string; owner: string; priority: string }> }> {
  const row = await loadRule(id);
  return previewWithConditions(Number(row.project_id), row.conditions);
}

async function previewWithConditions(projectId: number, conditions: RoutingCondition[]): Promise<{ total: number; matched: number; samples: Array<{ id: number; code: string; title: string; owner: string; priority: string }> }> {
  const rows = await pendingRequirements(projectId);
  const matched = rows.filter(r => conditions.length && conditions.every(c => matchRoutingCondition(c, subjectOf(r))));
  return {
    total: rows.length,
    matched: matched.length,
    samples: matched.slice(0, 10).map(r => ({ id: Number(r.id), code: r.code, title: r.title, owner: r.owner ?? '', priority: r.priority ?? '' })),
  };
}

/** 补跑：对本产线当前待评审需求执行一次分流（只派发命中规则的需求；未命中不处理；已在队列等失败计入 failed） */
export async function applyRoutingRulesToPending(projectId: number): Promise<{ scanned: number; matched: number; enqueued: number; skipped: number; failed: number }> {
  const rows = await pendingRequirements(projectId);
  const rules = await enabledRules(projectId);
  const flows = new Map<number, { name: string; enabled: boolean }>();
  for (const r of rules) {
    const key = Number(r.workflow_definition_id);
    if (!flows.has(key)) {
      const d = await queryOne<{ name: string; enabled: boolean }>('SELECT name, enabled FROM workflow_definition WHERE id = $1 AND project_id = $2', [key, projectId]);
      flows.set(key, d ? { name: d.name, enabled: !!d.enabled } : { name: '流程 #' + key, enabled: false });
    }
  }
  const out = { scanned: rows.length, matched: 0, enqueued: 0, skipped: 0, failed: 0 };
  for (const r of rows) {
    const hit = matchRoutingRule(rules, subjectOf(r));
    if (!hit) continue;
    const rule = rules.find(x => Number(x.id) === Number(hit.id));
    if (!rule) continue;
    out.matched++;
    const res = await dispatchToRule(r.id, rule, flows.get(Number(rule.workflow_definition_id))!);
    if (res.result === 'enqueued') out.enqueued++;
    else if (res.result === 'skipped') out.skipped++;
    else out.failed++;
  }
  return out;
}
