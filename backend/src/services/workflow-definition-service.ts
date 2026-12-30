// REQ-2026-1733 流程编排 · 定义服务（唯一契约：docs/design/2026-12-25-workflow-orchestration.md §4.1/§4.5/§5/§8.1）。
// 项目级流程定义 CRUD + zod 图校验（§5.2 全部规则）：
//   - 形状校验走 zod（ZodError → 全局 handler 400）；图语义校验（环/可达/选项/占位符等）收集全部错误后
//     以 statusCode=400 透传通道抛出（Fastify 自身 4xx 原样透出先例，requireProjectRole 同款）；
//   - 重名 422（前置检查 + uniq_wf_def_name 23505 兜底，双保险文案一致）；
//   - graph 变更 version+1（JSON 规范化比对；仅改名/描述/启停不 bump）；
//   - teamId/agentId 保存时软校验（警告不阻断，团队可能后导入；派发时由引擎硬校验 422，§5.2 规则 5）；
//   - 删除保护：pending 队列条目引用 → 422（设计 §4.5）；实例引用（在途/历史）→ 422 显式化 FK 保护
//     （workflow_instance.definition_id REFERENCES workflow_definition 无级联，历史实例只增不删；
//     直接 DELETE 会撞 FK 落 500，故以业务错误引导「停用」替代删除——在途实例凭 graph_snapshot 不受编辑/停用影响）。
// 所有 UPDATE 显式 updated_at = NOW()（仓库铁律）；DTO 不含任何凭证。

import { z } from 'zod';
import { exec, query, queryOne } from '../db/pool';
import { AdapterError } from '../domain/ports';
// 人工决策节点「决策人」：可指定角色枚举（纯规则模块，与引擎鉴权/待决策聚合同源）
import { DECISION_ASSIGNEE_ROLES } from './workflow-decision-assignee';
// 单兵节点软校验：项目团队所在工作空间内的智能体（同步快照只读，与派发门禁同源）
import { listProjectWorkspaceAgents, projectAgentInstance } from './sync-service';
// REQ-2026-1741 B 组（设计 §3）：condition 封闭操作符集 / field 深度上限 / 枚举契约提示（纯函数模块）
import { CONDITION_OPS, CONDITION_FIELD_MAX_DEPTH, conditionEnumWarnings } from './workflow-condition';

/* ---------------- 图模型（§5.1）与 zod 形状校验 ---------------- */

/** 节点 id 合法字符集（§5.2 规则 1） */
const nodeIdSchema = z.string().regex(/^[a-z0-9_-]{1,64}$/, '节点 id 只能包含小写字母/数字/下划线/连字符（1–64 字符）');

const nodeNameSchema = z.string().trim().min(1, '节点名称不能为空').max(128, '节点名称不能超过 128 字符');
// REQ-2026-1741 A3c（设计 §2.3）：promptTemplate 上限 8000 → 4000（附加段必需并自设上限，防顶格丢段）
const promptTemplateSchema = z.string().max(4000, 'promptTemplate 不能超过 4000 字符');

const agentTeamNodeSchema = z.object({
  type: z.literal('agent_team'),
  name: nodeNameSchema,
  teamId: z.string().trim().min(1, 'agent_team 节点必须指定 teamId').max(64),
  promptTemplate: promptTemplateSchema.optional(),
  // REQ-2026-1741 A3b（设计 §2.3，additive）：上游结论/决策意见自动注入开关，缺省 true（可关）；
  // 旧形态无此字段 → 可选，存量定义无需迁移即可加载（§1.3）
  injectUpstream: z.boolean().optional(),
  next: nodeIdSchema,
});

const agentSoloNodeSchema = z.object({
  type: z.literal('agent_solo'),
  name: nodeNameSchema,
  agentId: z.string().trim().min(1, 'agent_solo 节点必须指定 agentId').max(64),
  promptTemplate: promptTemplateSchema.optional(),
  // REQ-2026-1741 A3b（设计 §2.3，additive）：同 agent_team，缺省 true
  injectUpstream: z.boolean().optional(),
  next: nodeIdSchema,
});

const decisionOptionSchema = z.object({
  key: z.string().trim().min(1, '决策选项 key 不能为空').max(64),
  label: z.string().trim().min(1, '决策选项 label 不能为空').max(200),
  next: nodeIdSchema,
});

// REQ-2026-1741 C 组（设计 §4.1/§9 Q3 已决）：升级链三档缺省值（remind 24h / escalate 48h / timeout 72h）。
// 单一事实源：zod 排序约束与引擎升级链检查（workflow-escalation-service）共用本组常量。
export const DEFAULT_REMIND_AFTER_HOURS = 24;
export const DEFAULT_ESCALATE_AFTER_HOURS = 48;
export const DEFAULT_TIMEOUT_HOURS = 72;

const humanDecisionNodeSchema = z.object({
  type: z.literal('human_decision'),
  name: nodeNameSchema,
  title: z.string().trim().min(1, '决策标题不能为空').max(500),
  showConclusionOf: z.array(nodeIdSchema).max(32).optional(),
  options: z.array(decisionOptionSchema).min(2, '决策节点至少需要 2 个选项'),
  timeoutHours: z.number().int('timeoutHours 须为整数').min(1).max(8760).optional(),
  // REQ-2026-1741 C 组（设计 §4.1，additive）：T1 提醒 / T2 升级两档配置，旧形态无此字段 → 可选缺省（§1.3 零迁移）；
  // 跨字段排序约束 0 < remind ≤ escalate ≤ timeout 在 workflowGraphSchema.superRefine 校验（缺省值参与）
  remindAfterHours: z.number().int('remindAfterHours 须为整数').min(1, 'remindAfterHours 须 ≥ 1').max(8760, 'remindAfterHours 不能超过 8760').optional(),
  escalateAfterHours: z.number().int('escalateAfterHours 须为整数').min(1, 'escalateAfterHours 须 ≥ 1').max(8760, 'escalateAfterHours 不能超过 8760').optional(),
  onTimeout: z.enum(['notify', 'default_option', 'abort']).optional(),
  defaultOption: z.string().trim().min(1).max(64).nullable().optional(),
  // 决策人（设计 docs/design/2026-12-26-workflow-decision-assignee.md §3，additive 可选）：缺省 = 本产线开发者及以上均可决策；
  // 指定后仅指定角色（产线开发者/产线管理员）或指定人员（app_user.id）可决策，任一命中即可；
  // 系统管理员与产线管理员始终可决策（兜底）。至少一项非空由 assertWorkflowGraphSemantics 校验
  assignee: z.object({
    roles: z.array(z.enum(DECISION_ASSIGNEE_ROLES)).max(2).optional(),
    userIds: z.array(z.number().int('决策人用户 id 须为整数').positive('决策人用户 id 须为正整数')).max(20, '单个决策节点最多指定 20 名决策人').optional(),
  }).optional(),
});

const endNodeSchema = z.object({ type: z.literal('end') });

/* ---------------- condition 自动分支节点（REQ-2026-1741 B 组，设计 §3.1，graph schema v1 additive） ---------------- */

// field 为 conclusion 内点路径：仅 [a-zA-Z0-9_.]，深度 ≤5，段非空（§3.1）
const conditionFieldSchema = z.string()
  .regex(/^[a-zA-Z0-9_.]+$/, 'condition field 仅允许字母/数字/下划线/点（[a-zA-Z0-9_.]）')
  .max(128, 'condition field 不能超过 128 字符')
  .superRefine((field, ctx) => {
    const parts = field.split('.');
    if (parts.length > CONDITION_FIELD_MAX_DEPTH) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `condition field 点路径深度不能超过 ${CONDITION_FIELD_MAX_DEPTH}（当前 ${parts.length}）` });
    }
    if (parts.some(p => p.length === 0)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'condition field 点路径段不能为空（不允许首尾点或连续点）' });
    }
  });

const conditionWhenSchema = z.object({
  field: conditionFieldSchema,
  op: z.enum(CONDITION_OPS),
  // value 为字面量；exists 不需要 value；in 须数组；数值比较须数字（形状校验，类型不匹配运行时不命中）
  value: z.unknown().optional(),
}).superRefine((when, ctx) => {
  if (when.op === 'exists') return; // exists 仅判存在，value 忽略
  if (when.value === undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: `condition 操作符「${when.op}」必须指定 value 字面量` });
    return;
  }
  if (when.op === 'in' && !Array.isArray(when.value)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'condition 操作符「in」的 value 必须是数组' });
  }
  if ((when.op === 'gt' || when.op === 'gte' || when.op === 'lt' || when.op === 'lte') && typeof when.value !== 'number') {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: `condition 操作符「${when.op}」的 value 必须是数字` });
  }
});

const conditionRuleSchema = z.object({ when: conditionWhenSchema, next: nodeIdSchema });

const conditionNodeSchema = z.object({
  type: z.literal('condition'),
  name: nodeNameSchema,
  source: nodeIdSchema,
  rules: z.array(conditionRuleSchema).min(1, 'condition 节点至少需要 1 条规则'),
  default: nodeIdSchema,
  // onMissing 必填（R1-4）：'default' 走兜底分支 | 可达 human_decision 节点 id（转人工）；语义校验见 §3.2
  onMissing: z.string().trim().min(1, 'condition 节点必须指定 onMissing（default 或人工决策节点 id）').max(64),
});

export const workflowNodeSchema = z.discriminatedUnion('type', [
  agentTeamNodeSchema, agentSoloNodeSchema, humanDecisionNodeSchema, conditionNodeSchema, endNodeSchema,
]);

export const workflowGraphSchema = z.object({
  start: nodeIdSchema,
  nodes: z.record(nodeIdSchema, workflowNodeSchema),
  // REQ-2026-1741 A2（设计 §2.2，additive）：graph schema 版本，缺省 1，定义保存时由后端写入（前端可不传）；
  // graph_snapshot 随拷贝携带，引擎按快照版本分派执行器，未知版本实例 failed。与 definition.version 正交
  //（前者 schema 不兼容演进才递增，后者每次保存 +1 审计计数）。旧形态无此字段 → 可选缺省，存量定义零迁移（§1.3）
  graphVersion: z.number().int('graphVersion 须为整数').min(1, 'graphVersion 须 ≥ 1').optional().default(1),
}).superRefine((g, ctx) => {
  // REQ-2026-1741 C 组（设计 §4.1）：升级链跨字段约束 0 < remindAfterHours ≤ escalateAfterHours ≤ timeoutHours
  //（缺省 24/48/72 参与判定；三档可配同一时刻）。zod 形状校验无法跨字段，故在图 schema 层 superRefine（ZodError → 400）。
  for (const [id, n] of Object.entries(g.nodes)) {
    if (n.type !== 'human_decision') continue;
    const remind = n.remindAfterHours ?? DEFAULT_REMIND_AFTER_HOURS;
    const escalate = n.escalateAfterHours ?? DEFAULT_ESCALATE_AFTER_HOURS;
    const timeout = n.timeoutHours ?? DEFAULT_TIMEOUT_HOURS;
    if (!(remind > 0 && remind <= escalate && escalate <= timeout)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['nodes', id, 'remindAfterHours'],
        message: `决策节点「${id}」升级链配置须满足 0 < remindAfterHours ≤ escalateAfterHours ≤ timeoutHours`
          + `（缺省 ${DEFAULT_REMIND_AFTER_HOURS}/${DEFAULT_ESCALATE_AFTER_HOURS}/${DEFAULT_TIMEOUT_HOURS} 小时，当前 ${remind}/${escalate}/${timeout}）`,
      });
    }
  }
});

export type WorkflowNode = z.infer<typeof workflowNodeSchema>;
export type WorkflowGraph = z.infer<typeof workflowGraphSchema>;
export type WorkflowDecisionOption = z.infer<typeof decisionOptionSchema>;

/** 节点出边（agent 单 next；决策各选项 next；condition 各规则 next + default + onMissing 节点 id；end 无出边）。
 *  REQ-2026-1741 B 组（§3.2）：condition 边纳入可达性/无环校验；onMissing='default' 解析为 default 不另算边。 */
function edgesOf(graph: WorkflowGraph, id: string): string[] {
  const n = graph.nodes[id];
  if (!n) return [];
  if (n.type === 'agent_team' || n.type === 'agent_solo') return [n.next];
  if (n.type === 'human_decision') return n.options.map(o => o.next);
  if (n.type === 'condition') {
    const edges = [...n.rules.map(r => r.next), n.default];
    if (n.onMissing !== 'default') edges.push(n.onMissing);
    return [...new Set(edges)];
  }
  return [];
}

/** §5.2 图语义校验（规则 1–4/6 + 占位符白名单渲染预检）。
 *  「所有路径终止于 end」由构造性保证：恰一 end + 无环 + 全部节点可达 + 非 end 节点必有出边（zod 强制 next）
 *  + 出边目标均存在 ⇒ 任何极大路径必终止于唯一无出边的 end 节点。
 *  收集全部错误一次性抛出（statusCode=400 透传通道，中文报错）。 */
export function assertWorkflowGraphSemantics(graph: WorkflowGraph): void {
  const errors: string[] = [];
  const ids = Object.keys(graph.nodes);
  if (ids.length === 0) errors.push('流程至少需要一个节点');
  if (ids.length > 32) errors.push(`流程节点数不能超过 32 个（当前 ${ids.length} 个）`);
  if (!graph.nodes[graph.start]) errors.push(`起点节点「${graph.start}」不存在`);
  const ends = ids.filter(id => graph.nodes[id].type === 'end');
  if (ends.length !== 1) errors.push(`必须恰好有一个 end 节点（当前 ${ends.length} 个）`);

  // 出边目标存在性
  for (const id of ids) {
    for (const t of edgesOf(graph, id)) {
      if (!graph.nodes[t]) errors.push(`节点「${id}」的 next 指向不存在的节点「${t}」`);
    }
  }

  // 从 start 可达性（BFS）
  if (graph.nodes[graph.start]) {
    const seen = new Set<string>();
    const stack = [graph.start];
    while (stack.length) {
      const cur = stack.pop()!;
      if (seen.has(cur)) continue;
      seen.add(cur);
      for (const t of edgesOf(graph, cur)) if (graph.nodes[t]) stack.push(t);
    }
    for (const id of ids) if (!seen.has(id)) errors.push(`节点「${id}」从起点不可达`);
  }

  // DFS 三色无环检测（MVP 禁止回边，Q9 已决：流程需求完成后不可修改）
  const color = new Map<string, 0 | 1 | 2>();
  const path: string[] = [];
  let cycleFound = false;
  const dfs = (id: string): void => {
    if (cycleFound) return;
    color.set(id, 1);
    path.push(id);
    for (const t of edgesOf(graph, id)) {
      if (!graph.nodes[t]) continue;
      const c = color.get(t) ?? 0;
      if (c === 1) {
        errors.push(`流程存在环：${[...path.slice(path.indexOf(t)), t].join(' → ')}（MVP 禁止回边）`);
        cycleFound = true;
        return;
      }
      if (c === 0) dfs(t);
      if (cycleFound) return;
    }
    path.pop();
    color.set(id, 2);
  };
  if (graph.nodes[graph.start]) dfs(graph.start);

  // 决策节点：选项 key 唯一 / defaultOption 合法 / showConclusionOf 引用存在
  for (const id of ids) {
    const n = graph.nodes[id];
    if (n.type !== 'human_decision') continue;
    const keys = n.options.map(o => o.key);
    const dup = [...new Set(keys.filter((k, i) => keys.indexOf(k) !== i))];
    if (dup.length) errors.push(`决策节点「${id}」的选项 key 重复：${dup.join('、')}`);
    const onTimeout = n.onTimeout ?? 'notify';
    if (onTimeout === 'default_option' && !n.defaultOption) {
      errors.push(`决策节点「${id}」onTimeout=default_option 时必须指定 defaultOption`);
    }
    if (n.defaultOption != null && !keys.includes(n.defaultOption)) {
      errors.push(`决策节点「${id}」的 defaultOption「${n.defaultOption}」不是合法选项 key`);
    }
    for (const ref of n.showConclusionOf ?? []) {
      if (!graph.nodes[ref]) errors.push(`决策节点「${id}」的 showConclusionOf 引用了不存在的节点「${ref}」`);
    }
    // 决策人（设计 §3）：指定了决策人则至少选择一个角色或一名人员（空配置视同未指定但属配置疏漏，保存时拒绝）
    const assignee = n.assignee;
    if (assignee && !(assignee.roles ?? []).length && !(assignee.userIds ?? []).length) {
      errors.push(`决策节点「${id}」指定了决策人，但未选择任何角色或人员`);
    }
    if (assignee?.userIds && new Set(assignee.userIds).size !== assignee.userIds.length) {
      errors.push(`决策节点「${id}」的决策人存在重复人员`);
    }
  }

  // condition 节点校验（REQ-2026-1741 B 组，设计 §3.2）：source 必经 + onMissing 合法
  //（rules≥1 由 zod 保证；next/default 存在性/可达性由上方出边检查与全局可达性覆盖；无环校验已含 condition 边）
  for (const id of ids) {
    const n = graph.nodes[id];
    if (n.type !== 'condition') continue;
    const src = graph.nodes[n.source];
    if (!src) {
      errors.push(`条件节点「${id}」的 source 引用了不存在的节点「${n.source}」`);
    } else if (src.type !== 'agent_team' && src.type !== 'agent_solo') {
      errors.push(`条件节点「${id}」的 source「${n.source}」必须是 agent 节点（agent_team/agent_solo）`);
    } else if (graph.nodes[graph.start]) {
      // 必经校验（§3.2 规则 1）：从 start 出发「绕过 source」仍可达 condition → 存在不经过 source 的路径 → 非必经。
      //「拓扑上游」≠「必经」：两分支汇合后再接 condition 时，来源可能落在没执行的分支上。
      const seen = new Set<string>();
      const stack = [graph.start];
      let bypass = false;
      while (stack.length) {
        const cur = stack.pop()!;
        if (cur === n.source || seen.has(cur)) continue; // 绕过 source（不展开其出边）
        if (cur === id) { bypass = true; break; }
        seen.add(cur);
        for (const t of edgesOf(graph, cur)) if (graph.nodes[t]) stack.push(t);
      }
      if (bypass) errors.push(`条件节点「${id}」的 source「${n.source}」不是必经节点：存在从起点绕过它到达该条件的路径（结论可能来自未执行的分支）`);
    }
    // onMissing 合法（§3.2 规则 2）：'default' 或可达 human_decision 节点（可达性由全局校验保证，此处校验类型）
    if (n.onMissing !== 'default') {
      const target = graph.nodes[n.onMissing];
      if (!target) errors.push(`条件节点「${id}」的 onMissing 指向不存在的节点「${n.onMissing}」`);
      else if (target.type !== 'human_decision') errors.push(`条件节点「${id}」的 onMissing「${n.onMissing}」必须是 default 或 human_decision 节点`);
    }
  }

  // 占位符白名单渲染预检（§5.1）：引用不存在节点 → 保存时拒绝
  for (const id of ids) {
    const n = graph.nodes[id];
    if (n.type !== 'agent_team' && n.type !== 'agent_solo') continue;
    const tpl = n.promptTemplate ?? '';
    for (const m of tpl.matchAll(/\{\{([^{}]*)\}\}/g)) {
      const ph = m[1].trim();
      if (ph === 'requirement.title' || ph === 'requirement.description' || ph === 'requirement.code') continue;
      const nodeRef = /^nodes\.([a-z0-9_-]{1,64})\.(conclusion|resultText)$/.exec(ph);
      if (nodeRef) {
        if (!graph.nodes[nodeRef[1]]) errors.push(`节点「${id}」的 promptTemplate 引用了不存在的节点「${nodeRef[1]}」`);
        continue;
      }
      // REQ-2026-1741 A3a（设计 §2.3）：占位符白名单增 {{decision.<nodeId>.comment}}（原仅 .label）
      const decRef = /^decision\.([a-z0-9_-]{1,64})\.(label|comment)$/.exec(ph);
      if (decRef) {
        const target = graph.nodes[decRef[1]];
        if (!target) errors.push(`节点「${id}」的 promptTemplate 引用了不存在的节点「${decRef[1]}」`);
        else if (target.type !== 'human_decision') errors.push(`节点「${id}」的占位符 decision.${decRef[1]}.${decRef[2]} 引用的不是决策节点`);
        continue;
      }
      errors.push(`节点「${id}」的占位符 {{${ph}}} 不在白名单（允许 requirement.title/description/code、nodes.<id>.conclusion/resultText、decision.<nodeId>.label/comment）`);
    }
  }

  if (errors.length) {
    throw Object.assign(new Error('流程定义校验失败：' + errors.join('；')), { statusCode: 400 });
  }
}

/** §5.2 规则 5 保存时软校验：teamId 已导入 / agentId 为已导入团队成员或项目工作空间内未加入团队的智能体
 *  （警告不阻断，派发时引擎硬校验 422）。单兵节点候选口径与 resolveAgent(allowWorkspaceAgent) 同源：
 *  项目团队所在工作空间 × 实例同步快照；快照读取失败按未命中处理（仅影响警告文案）。 */
export async function softCheckWorkflowTargets(projectId: number, graph: WorkflowGraph): Promise<string[]> {
  const teams = await query<{ team_id: string; members: { agents?: Array<{ agentId?: string }> } | null }>(
    'SELECT team_id, members FROM project_agent_team WHERE project_id = $1 ORDER BY id', [projectId]);
  const teamIds = new Set(teams.map(t => t.team_id));
  const agentIds = new Set<string>();
  for (const t of teams) for (const a of (t.members?.agents ?? [])) if (a.agentId) agentIds.add(a.agentId);
  // 仅存在「不在团队成员中」的单兵节点时才读快照（常规保存零额外查询）
  const soloUnknown = Object.values(graph.nodes).some(n => n.type === 'agent_solo' && !agentIds.has(n.agentId));
  if (soloUnknown) {
    try {
      const workspaceAgents = await listProjectWorkspaceAgents(projectId, await projectAgentInstance(projectId));
      for (const a of workspaceAgents) agentIds.add(a.agentId);
    } catch { /* 快照不可读：按未命中给警告，不阻断保存 */ }
  }
  const warnings: string[] = [];
  // 决策人（设计 §3）：仅当存在「指定人员」的决策节点时才查一次可决策人员集合（常规保存零额外查询）。
  // 可决策人员 = 本产线开发者/产线管理员授权行 ∪ 系统管理员；指定了浏览者或非本产线成员时给警告（保存不阻断——
  // 运行期由兜底角色（产线管理员/系统管理员）承接，并在进入节点时留痕，见 workflow-engine.enterDecisionNode）
  const assigneeUserIds = [...new Set(Object.values(graph.nodes)
    .filter(n => n.type === 'human_decision')
    .flatMap(n => (n.assignee?.userIds ?? [])))];
  if (assigneeUserIds.length) {
    let decidable = new Set<number>();
    try {
      const rows = await query<{ user_id: number }>(
        "SELECT user_id FROM project_member WHERE project_id = $1 AND project_role IN ('developer','line_admin') "
        + "UNION SELECT id AS user_id FROM app_user WHERE role = 'admin'", [projectId]);
      decidable = new Set(rows.map(r => Number(r.user_id)));
    } catch { /* 人员集合不可读：跳过决策人警告，不阻断保存 */ }
    if (decidable.size) {
      for (const [id, n] of Object.entries(graph.nodes)) {
        if (n.type !== 'human_decision' || !n.assignee?.userIds) continue;
        const missing = n.assignee.userIds.filter(uid => !decidable.has(uid));
        if (missing.length) {
          warnings.push(`决策节点「${id}」指定的决策人（用户 ${missing.join('、')}）不是本产线的开发者或产线管理员，将无法决策；届时由产线管理员或系统管理员处理（保存不阻断）`);
        }
      }
    }
  }
  for (const [id, n] of Object.entries(graph.nodes)) {
    if (n.type === 'agent_team' && !teamIds.has(n.teamId)) {
      warnings.push(`节点「${id}」的团队 ${n.teamId} 尚未导入本项目（保存不阻断；派发前请先在「Agent 管理」导入）`);
    }
    if (n.type === 'agent_solo' && !agentIds.has(n.agentId)) {
      warnings.push(`节点「${id}」的智能体 ${n.agentId} 不在本项目已导入团队成员中，也不在项目团队所在工作空间的同步快照内（保存不阻断；派发前请先在「Agent 管理」立即同步）`);
    }
  }
  return warnings;
}

/* ---------------- 行模型 / DTO / CRUD ---------------- */

interface DefinitionRow {
  id: number;
  project_id: number;
  name: string;
  description: string | null;
  enabled: boolean;
  version: number;
  graph: WorkflowGraph;
  created_by: number | null;
  created_at: string;
  updated_at: string;
}

export interface WorkflowDefinitionDto {
  id: number;
  projectId: number;
  name: string;
  description: string | null;
  enabled: boolean;
  version: number;
  /** 节点数摘要（列表端点消费；graph 全文仅详情返回） */
  nodeCount: number;
  createdBy: number | null;
  createdAt: string;
  updatedAt: string;
  graph?: WorkflowGraph;
}

const SELECT_DEF = 'SELECT id, project_id, name, description, enabled, version, graph, created_by, created_at, updated_at FROM workflow_definition';
const DUP_SQL = 'SELECT id FROM workflow_definition WHERE project_id = $1 AND name = $2 AND id <> $3';
const INSERT_SQL = 'INSERT INTO workflow_definition (project_id, name, description, enabled, version, graph, created_by) VALUES ($1,$2,$3,$4,1,$5::jsonb,$6) RETURNING id';
const UPDATE_SQL = 'UPDATE workflow_definition SET name = $1, description = $2, enabled = $3, version = $4, graph = $5::jsonb, updated_at = NOW() WHERE id = $6';
const DELETE_SQL = 'DELETE FROM workflow_definition WHERE id = $1';
const PENDING_COUNT_SQL = "SELECT COUNT(*)::int AS n FROM requirement_queue WHERE workflow_definition_id = $1 AND status = 'pending'";
const INSTANCE_COUNT_SQL = 'SELECT COUNT(*)::int AS n FROM workflow_instance WHERE definition_id = $1';

function toDto(row: DefinitionRow, withGraph: boolean): WorkflowDefinitionDto {
  const dto: WorkflowDefinitionDto = {
    id: Number(row.id),
    projectId: Number(row.project_id),
    name: row.name,
    description: row.description ?? null,
    enabled: !!row.enabled,
    version: Number(row.version),
    nodeCount: Object.keys(row.graph?.nodes ?? {}).length,
    createdBy: row.created_by != null ? Number(row.created_by) : null,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
  if (withGraph) dto.graph = row.graph;
  return dto;
}

async function loadRow(id: number): Promise<DefinitionRow> {
  const row = await queryOne<DefinitionRow>(SELECT_DEF + ' WHERE id = $1', [id]);
  if (!row) throw new AdapterError('流程定义不存在');
  return row;
}

/** 详情（含 graph；路由先读 projectId 做项目级门禁，hotspot getPlan 先例） */
export async function getWorkflowDefinition(id: number): Promise<WorkflowDefinitionDto> {
  return toDto(await loadRow(id), true);
}

/** 列表（含 version/enabled/节点数摘要；不含 graph 全文） */
export async function listWorkflowDefinitions(projectId: number): Promise<WorkflowDefinitionDto[]> {
  const rows = await query<DefinitionRow>(SELECT_DEF + ' WHERE project_id = $1 ORDER BY id', [projectId]);
  return rows.map(r => toDto(r, false));
}

export async function createWorkflowDefinition(
  projectId: number,
  body: { name: string; description?: string | null; graph?: unknown },
  user: { id: number },
): Promise<{ definition: WorkflowDefinitionDto; warnings: string[] }> {
  const name = body.name.trim();
  if (!name) throw new AdapterError('流程名称不能为空');
  const graph = workflowGraphSchema.parse(body.graph);
  assertWorkflowGraphSemantics(graph);
  // REQ-2026-1741 B 组（§3.1）：condition 非枚举字段保存提示（警告不阻断）
  const warnings = [...(await softCheckWorkflowTargets(projectId, graph)), ...conditionEnumWarnings(graph)];
  const dup = await queryOne<{ id: number }>(DUP_SQL, [projectId, name, 0]);
  if (dup) throw new AdapterError(`流程名称「${name}」已存在，请换一个名称`);
  let row: { id: number } | undefined;
  try {
    row = await queryOne<{ id: number }>(INSERT_SQL,
      [projectId, name, body.description?.trim() || null, true, JSON.stringify(graph), user.id]);
  } catch (e) {
    // 并发创建：uniq_wf_def_name 唯一约束兜底（23505 → 业务 422，与前置检查文案一致）
    if ((e as { code?: string }).code === '23505') throw new AdapterError(`流程名称「${name}」已存在，请换一个名称`);
    throw e;
  }
  return { definition: toDto(await loadRow(Number(row!.id)), true), warnings };
}

/** 克隆流程定义的名称后缀（设计 docs/design/2026-12-26-workflow-definition-clone.md §2） */
export const WF_CLONE_SUFFIX = '_Cloned';

/** 克隆体名称 = 原名 + "_Cloned"；原名过长时截断原名以容纳后缀（列上限 128 字符，后缀保持完整） */
export function wfClonedName(name: string): string {
  const base = String(name ?? '').trim();
  const max = 128;
  return (base.length > max - WF_CLONE_SUFFIX.length ? base.slice(0, max - WF_CLONE_SUFFIX.length) : base) + WF_CLONE_SUFFIX;
}

/** 克隆流程定义：在同一产线内以「原名_Cloned」新建一条——图（节点、分支、提示词、决策人等配置）原样复制，
 *  版本从 1 开始、状态为启用，描述沿用原流程；原流程不受影响。
 *  同名已存在 → 422（提示先改名或删除既有克隆体，不自动追加序号——名称规则由产品约定为固定后缀）；
 *  图形状/语义校验与保存软校验同新建（复用 createWorkflowDefinition）。 */
export async function cloneWorkflowDefinition(
  id: number, user: { id: number },
): Promise<{ definition: WorkflowDefinitionDto; warnings: string[] }> {
  const row = await loadRow(id);
  const projectId = Number(row.project_id);
  const name = wfClonedName(row.name);
  const dup = await queryOne<{ id: number }>(DUP_SQL, [projectId, name, 0]);
  if (dup) {
    throw new AdapterError(`已存在名为「${name}」的流程：请先为它改名或删除后，再克隆「${row.name}」`);
  }
  return await createWorkflowDefinition(projectId, { name, description: row.description ?? null, graph: row.graph }, user);
}

export async function updateWorkflowDefinition(
  id: number,
  body: { name?: string; description?: string | null; graph?: unknown; enabled?: boolean },
): Promise<{ definition: WorkflowDefinitionDto; warnings: string[] }> {
  const cur = await loadRow(id);
  const name = body.name !== undefined ? body.name.trim() : cur.name;
  if (!name) throw new AdapterError('流程名称不能为空');
  const description = body.description !== undefined ? (body.description?.trim() || null) : cur.description;
  const enabled = body.enabled !== undefined ? body.enabled : cur.enabled;
  let graph = cur.graph;
  let version = Number(cur.version);
  let warnings: string[] = [];
  if (body.graph !== undefined) {
    graph = workflowGraphSchema.parse(body.graph);
    assertWorkflowGraphSemantics(graph);
    // REQ-2026-1741 B 组（§3.1）：condition 非枚举字段保存提示（警告不阻断）
    warnings = [...(await softCheckWorkflowTargets(Number(cur.project_id), graph)), ...conditionEnumWarnings(graph)];
    // graph 变更 version+1（JSON 规范化比对；在途实例凭 graph_snapshot 不受影响，§4.5）
    if (JSON.stringify(graph) !== JSON.stringify(cur.graph)) version += 1;
  }
  if (name !== cur.name) {
    const dup = await queryOne<{ id: number }>(DUP_SQL, [Number(cur.project_id), name, id]);
    if (dup) throw new AdapterError(`流程名称「${name}」已存在，请换一个名称`);
  }
  await exec(UPDATE_SQL, [name, description, enabled, version, JSON.stringify(graph), id]);
  return { definition: toDto(await loadRow(id), true), warnings };
}

export async function deleteWorkflowDefinition(id: number): Promise<void> {
  await loadRow(id);
  const pending = await queryOne<{ n: number }>(PENDING_COUNT_SQL, [id]);
  if (Number(pending?.n ?? 0) > 0) {
    throw new AdapterError('存在排队中的队列条目引用该流程，不能删除：请先取消相关条目或等待其派发完成');
  }
  // FK 保护显式化（见模块头注释）：实例引用存在时引导停用，避免裸 DELETE 撞 FK 落 500
  const inst = await queryOne<{ n: number }>(INSTANCE_COUNT_SQL, [id]);
  if (Number(inst?.n ?? 0) > 0) {
    throw new AdapterError('该流程已产生实例记录（在途/历史），为保护实例审计链不能删除：可停用该流程（在途实例凭启动快照不受影响）');
  }
  // 需求分流规则引用保护（设计 docs/design/2026-12-26-requirement-routing-rules.md §4.4）：
  // 规则以 FK RESTRICT 指向本流程，裸 DELETE 会撞外键落 500 → 业务 422 引导先改规则
  const rules = await queryOne<{ n: number }>('SELECT COUNT(*)::int AS n FROM requirement_routing_rule WHERE workflow_definition_id = $1', [id]);
  if (Number(rules?.n ?? 0) > 0) {
    throw new AdapterError(`有 ${Number(rules!.n)} 条分流规则指向该流程，不能删除：请先修改或删除相关的分流规则`);
  }
  await exec(DELETE_SQL, [id]);
}