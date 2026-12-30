// REQ-2026-1733 流程编排 · 执行引擎（唯一契约：docs/design/2026-12-25-workflow-orchestration.md §6/§7/§8.2/§11）。
//
// ============================ 引擎导出契约（be-integration / hd-dev 集成引用，签名钉死于本注释） ============================
//   dispatchWorkflowEntry(entry: WorkflowQueueRow): Promise<AdvanceResult>
//     —— queue-dispatch.dispatchEntry 流程分支调用（claimHead 之后；entry 已 sent）。
//        创建实例 + graph_snapshot 快照 + 执行首节点；failed 实例续跑（Q3）；活跃实例幂等早退。
//   reconcileWorkflowEntry(entry: WorkflowQueueRow): Promise<AdvanceResult>
//     —— queue-monitor.monitorHead 流程分支调用（entry.workflow_instance_id 非空时）；无新定时器。
//   decideWorkflowInstance(instanceId: number, user: WorkflowOperator, body: { option: string; comment?: string }): Promise<WorkflowInstanceDetail>
//     —— POST /workflow-instances/:id/decide（developer+ 门禁在路由）；守卫 UPDATE 先到先得，成功立即推进。
//   abortWorkflowInstance(instanceId: number, user: WorkflowOperator, body: { reason?: string }): Promise<WorkflowInstanceDetail>
//     —— POST /workflow-instances/:id/abort（manager 门禁在路由）；取消在途任务 → 实例 aborted → 条目 cancelled。
//   loadWorkflowWaitingEntryIds(projectId: number): Promise<number[]>
//     —— 活跃 waiting_human 实例查询【单一出口】：countOccupied additive 第三参 workflowWaitingEntryIds
//        与队列并发诊断必须同源传参本函数结果（§6.8，严禁两处各算一套）；零等待行返回 []（≡ 现状基线）。
//   abortActiveWorkflowForRequirement(requirementId: number, reason?: string): Promise<boolean>
//     —— 需求取消联动挂点（transition → cancelled 时调用）：活跃实例 → aborted；无活跃实例返回 false。
//   getWorkflowInstanceDetail(instanceId: number): Promise<WorkflowInstanceDetail>
//   listWorkflowInstances(projectId: number, opts?: { requirementId?: number | null; active?: boolean | null }): Promise<WorkflowInstanceSummaryDto[]>
//   parseConclusion(text: string | null | undefined): WorkflowConclusion | null   （§6.4 纯函数，解析失败返回 null 不阻塞）
//   renderWorkflowTemplate(template: string, req: { title: string; description: string; code: string }, context: WorkflowContext): string
//   WorkflowQueueRow = QueueRow & { workflow_definition_id?: number | string | null; workflow_instance_id?: number | string | null }
//     —— queue-store.QueueRow additive 扩列后结构可赋值（本模块不改 queue-store，集成节点落地扩列）。
// ========================================================================================================================
//
// 状态机（§6.1）：实例 running → waiting_human → running → … → completed | failed | aborted；
// 节点 pending → running → success | failed；human_decision pending → waiting_human → success(已决策) | failed(超期abort)。
// 队列五态映射：running/waiting_human → sent（waiting_human 不占并发额度，Q2）；completed → completed；
// failed → failed；aborted → cancelled。推进/决策/超期全部守卫 UPDATE（并发先到先得，幂等）。
// 执行层全部复用既有链路：agent_team → sendRequirementToTeam（extraPrompt additive 入参由 be-integration
// 在 requirement-team-service 落地；本引擎按扩展签名传参，落地前运行期被忽略，不影响任务创建）；
// agent_solo → prepareAgentTask + dispatchSoloPrepared + 后台 runRequirementTask（202 语义，drain/中断/超时守护自动覆盖）。
// 暂停检查（§6.2/Q5）：agent 节点执行前 pausing/paused → 节点保持 pending、实例保持 running，30s 对账重试；
// human_decision 不受暂停约束，暂停中照常可决策。重启自愈（§6.3）：waiting_human 天然持久；
// agent_team 重启后照常 getTeamTask 对账；agent_solo 由 recoverStaleTasks 标中断 → 对账判节点 failed。
// 事件（§7 additive 9 类）：workflow_started / workflow_node_started / workflow_node_completed /
// workflow_waiting_decision / workflow_decided / workflow_completed / workflow_failed / workflow_aborted /
// workflow_decision_timeout —— 全部经 addRequirementEvent 写入既有 requirement_event 时间线；DTO/事件不含任何凭证。

import { exec, query, queryOne } from '../db/pool';
import { AdapterError } from '../domain/ports';
import {
  addRequirementEvent, buildPrompt, dispatchSoloPrepared, getRequirementDetail, markRequirementDone,
  resolveAgent, runRequirementTask, stageForRole, syncRequirementStage,
} from './requirement-service';
import { sendRequirementToTeam } from './requirement-team-service';
import { prepareAgentTask } from './agent-task-service';
import { resolveBoundTaskContext } from './agent-team-service';
import {
  acceptTeamTaskResult, cancelTeamTask, currentProcessingAgent, getTeamTask,
  listSubmittedTaskResults, listTaskResults, readTaskFile,
} from '../adapters/agentteams-task';
import { SELECT_QUEUE, type QueueRow, type AdvanceResult } from './queue-store';
import { maybeAutoReview } from './queue-monitor';
import { clearMonitorDegraded, observeTeamTask, recordMonitorDegraded, teamTaskExecutor } from './queue-observation';
import { advanceProject } from './queue-advance';
import { getProjectPauseState } from './project-pause-service';
// REQ-2026-1741 C/D 组（设计 §4.1/§5.1）：T1/T2 升级链检查（独立服务，本引擎仅最小钩子挂入对账分支）；
// 超期 abort 文案常量与指标「决策超期数」口径共用（stage/超期派生单一出口在 workflow-escalation-service）
import { checkDecisionRemindEscalate, DECISION_TIMEOUT_ABORT_ERROR } from './workflow-escalation-service';
import { assertNotDraining, isDraining } from './runtime-state';
import { releaseDependenciesOnCancelledTarget } from './requirement-dependency-service';
import { htmlToText } from './html-text';
import type { WorkflowGraph, WorkflowNode } from './workflow-definition-service';
// REQ-2026-1741 B 组（设计 §3）：condition 同步求值路由（纯函数）+ 来源节点输出契约枚举注入
import { routeCondition, conditionEnumLines } from './workflow-condition';
// 人工决策节点「决策人」（设计 docs/design/2026-12-26-workflow-decision-assignee.md）：decide 鉴权与待决策聚合同源的纯规则
import {
  canDecideWorkflowNode, decisionAssigneeOf, DECISION_ASSIGNEE_ROLES, type DecisionAssignee, type DecisionAssigneeRole,
} from './workflow-decision-assignee';
import { resolveProjectRole } from './project-service';

/* ---------------- 契约类型 ---------------- */

import type {
  WorkflowOperator, DecisionAssigneeDto, WorkflowQueueRow,
  WorkflowConclusion, WorkflowDecisionRecord, WorkflowAutoDecisionRecord,
  WorkflowDecision, WorkflowNodeContext, WorkflowContext,
  WorkflowInstanceStatus, WorkflowNodeRunStatus, WorkflowInstanceDto,
  WorkflowNodeRunDto, WorkflowInstanceDetail, WorkflowInstanceSummaryDto,
} from './workflow-engine-types';
export type * from './workflow-engine-types';

/* ---------------- 行模型 ---------------- */

interface InstanceRow {
  id: number;
  project_id: number;
  requirement_id: number;
  queue_entry_id: number | null;
  definition_id: number;
  definition_version: number;
  graph_snapshot: WorkflowGraph;
  status: WorkflowInstanceStatus;
  current_node_id: string | null;
  context: WorkflowContext | null;
  error: string | null;
  started_at: string;
  finished_at: string | null;
  updated_at: string;
}

interface NodeRunRow {
  id: number;
  instance_id: number;
  node_id: string;
  node_type: string;
  seq: number;
  status: WorkflowNodeRunStatus;
  team_task_id: string | null;
  agent_task_id: number | null;
  result_text: string | null;
  conclusion: WorkflowConclusion | null;
  decision: WorkflowDecision | null;
  error: string | null;
  started_at: string | null;
  finished_at: string | null;
  updated_at: string;
}

const SELECT_INSTANCE = 'SELECT id, project_id, requirement_id, queue_entry_id, definition_id, definition_version, graph_snapshot, status, current_node_id, context, error, started_at, finished_at, updated_at FROM workflow_instance';
const SELECT_NODE_RUN = 'SELECT id, instance_id, node_id, node_type, seq, status, team_task_id, agent_task_id, result_text, conclusion, decision, error, started_at, finished_at, updated_at FROM workflow_node_run';

/** REQ-2026-1741 A2b：queued 实例派发窗口宽限期（与 queue-monitor.DISPATCH_GRACE_MS 同值）——
 *  claimHead 抢占后派发链置 running 前的窗口内，对账不抢节点执行；超宽限仍 queued 视为崩溃窗口，幂等补派发。 */
const DISPATCH_GRACE_MS = 2 * 60_000;

/* ---------------- §6.4 结论结构化（纯函数，解析失败不阻塞） ---------------- */

/** 输出契约段：引擎自动追加到每个 agent 节点 prompt 尾部（§6.4 约定） */
export const CONCLUSION_CLAUSE = '\n\n【输出契约】请在回复末尾输出一个 ```json 代码块，内容为：'
  + '{"conclusion": "一句话结论", "recommendation": "后续处理建议", "details": {}}'
  + '（conclusion/recommendation 为字符串，details 为对象；无补充信息时 details 可为 {}）。';

/** 从结果文本提取最后一个合法 ```json 代码块 → 结构化结论；任何失败返回 null（绝不因格式问题卡死产线） */
export function parseConclusion(text: string | null | undefined): WorkflowConclusion | null {
  if (!text) return null;
  const blocks = [...text.matchAll(/```json\s*([\s\S]*?)```/gi)];
  if (!blocks.length) return null;
  try {
    const parsed: unknown = JSON.parse(blocks[blocks.length - 1][1].trim());
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const o = parsed as Record<string, unknown>;
    return {
      conclusion: typeof o.conclusion === 'string' ? o.conclusion : '',
      recommendation: typeof o.recommendation === 'string' ? o.recommendation : '',
      details: o.details && typeof o.details === 'object' && !Array.isArray(o.details)
        ? o.details as Record<string, unknown> : {},
    };
  } catch {
    return null;
  }
}

/** 占位符白名单渲染（§5.1）：运行时缺失产出回落空串（保存时已预检引用存在性；运行期不阻塞） */
export function renderWorkflowTemplate(
  template: string,
  req: { title: string; description: string; code: string },
  context: WorkflowContext,
): string {
  return template.replace(/\{\{([^{}]*)\}\}/g, (_m, raw: string) => {
    const ph = String(raw).trim();
    if (ph === 'requirement.title') return req.title;
    if (ph === 'requirement.description') return htmlToText(req.description);
    if (ph === 'requirement.code') return req.code;
    const nodeRef = /^nodes\.([a-z0-9_-]{1,64})\.(conclusion|resultText)$/.exec(ph);
    if (nodeRef) {
      const nc = context.nodes?.[nodeRef[1]];
      if (nodeRef[2] === 'conclusion') return nc?.conclusion?.conclusion ?? '';
      return nc?.resultText ?? '';
    }
    const decRef = /^decision\.([a-z0-9_-]{1,64})\.(label|comment)$/.exec(ph);
    if (decRef) {
      // REQ-2026-1741 A3a（设计 §2.3）：白名单增 .comment（决策补充意见）；缺失产出回落空串
      const raw = context.nodes?.[decRef[1]]?.decision;
      const dec = raw && 'option' in raw ? raw : null; // 人工决策形态收窄（condition auto 无 label/comment）
      return decRef[2] === 'label' ? (dec?.label ?? '') : (dec?.comment ?? '');
    }
    return '';
  });
}

/* ---------------- A3 流程节点附加要求段（设计 §2.3 A3b/A3c，REQ-2026-1741） ---------------- */

/** 附加段预算（设计 §2.3 A3c）：团队通道总预算 12000、单兵通道 8000，数值按比例（2/3）。
 *  total=段整体上限（收缩以「必需段合计不超过通道总预算」为界，描述/验收既有配额不变；团队 4800 =
 *  12000 − 描述配额 4000 − 验收配额 2000 − 固定必需段预留 1200〈header/对比契约/来源/截断注记〉）；
 *  template=promptTemplate 渲染上限（团队 4000，单兵按比例 2666）；comment=单条决策意见上限（500/333）；
 *  conclusion=单条上游结论上限（300/200）；maxConclusions=上游结论最多条数（5）。 */
export interface WorkflowExtraLimits { total: number; template: number; comment: number; conclusion: number; maxConclusions: number }
export const TEAM_EXTRA_LIMITS: WorkflowExtraLimits = { total: 4800, template: 4000, comment: 500, conclusion: 300, maxConclusions: 5 };
export const SOLO_EXTRA_LIMITS: WorkflowExtraLimits = { total: 3200, template: 2666, comment: 333, conclusion: 200, maxConclusions: 5 };

/** 超限截断并追加注记（结果含注记仍 ≤ max，严格满足「每条 ≤N 字」） */
function clipWithNote(s: string, max: number): string {
  if (s.length <= max) return s;
  const note = '…（已截断）';
  return max > note.length ? s.slice(0, max - note.length) + note : s.slice(0, max);
}

/** 附加段确定性组装（纯函数，可单测）：固定输出顺序 输出契约 → 人工决策意见 → 上游结论 → promptTemplate 渲染；
 *  超 total 时按 promptTemplate → 上游结论 → 决策意见 顺序收缩（保全优先级逆序），输出契约段始终保留。
 *  实现：按输出序依次分配剩余预算，末位 template 最先被挤压（等价「先收缩 template」），契约首位恒保全。 */
export function assembleWorkflowExtra(
  parts: { contract: string; decisions: string; conclusions: string; template: string },
  total: number,
): string {
  const note = '（受流程节点要求段预算限制已截断）';
  const order: Array<[keyof typeof parts, string]> = [
    ['contract', parts.contract], ['decisions', parts.decisions], ['conclusions', parts.conclusions], ['template', parts.template],
  ];
  const out: string[] = [];
  let used = 0;
  for (const [, text] of order) {
    if (!text) continue;
    const sep = out.length ? 1 : 0;
    const room = total - used - sep;
    if (room <= 0) continue; // 预算耗尽：后续段整段省略（契约已在首位保全）
    if (text.length <= room) { out.push(text); used += sep + text.length; }
    else {
      const clipRoom = room - note.length;
      const clipped = clipRoom > 0 ? text.slice(0, clipRoom) + note : text.slice(0, room);
      out.push(clipped); used += sep + clipped.length;
    }
  }
  return out.join('\n');
}

/** 节点全部拓扑上游（反向可达集；经 condition 等瞬时节点继续传递，设计 §2.3「全部可达下游」之逆）。
 *  v1 出边：agent 单 next、human_decision 各选项 next、condition 各规则 next+default+onMissing 节点 id、end 无出边。 */
export function upstreamNodeIds(graph: WorkflowGraph, nodeId: string): Set<string> {
  const rev = new Map<string, string[]>();
  for (const [id, n] of Object.entries(graph?.nodes ?? {})) {
    const nexts: string[] = [];
    if (n.type === 'agent_team' || n.type === 'agent_solo') nexts.push(n.next);
    else if (n.type === 'human_decision') nexts.push(...n.options.map(o => o.next));
    else if (n.type === 'condition') {
      nexts.push(...n.rules.map(r => r.next), n.default);
      if (n.onMissing !== 'default') nexts.push(n.onMissing);
    }
    for (const t of nexts) { if (!rev.has(t)) rev.set(t, []); rev.get(t)!.push(id); }
  }
  const seen = new Set<string>();
  const stack = [...(rev.get(nodeId) ?? [])];
  while (stack.length) {
    const cur = stack.pop()!;
    if (seen.has(cur)) continue;
    seen.add(cur);
    for (const p of rev.get(cur) ?? []) if (!seen.has(p)) stack.push(p);
  }
  return seen;
}

/** 组装某 agent 节点的「流程节点要求」段（workflowExtra / extraPrompt 同口径，设计 §2.3 A3b/A3c）。
 *  注入范围=全部已执行上游（决策意见按执行序、上游结论按执行序取最近 maxConclusions 条）；
 *  injectUpstream:false 关闭决策意见与上游结论注入（输出契约段与 promptTemplate 仍注入）。 */
async function buildWorkflowExtra(
  inst: InstanceRow, nodeId: string,
  node: Extract<WorkflowNode, { type: 'agent_team' | 'agent_solo' }>,
  reqRow: { title: string; description: string; code: string },
  channel: 'team' | 'solo',
): Promise<string> {
  const limits = channel === 'team' ? TEAM_EXTRA_LIMITS : SOLO_EXTRA_LIMITS;
  const graph = inst.graph_snapshot;
  const templateRaw = node.promptTemplate ? renderWorkflowTemplate(node.promptTemplate, reqRow, ctxOf(inst)) : '';
  const template = clipWithNote(templateRaw, limits.template);
  let decisions = '';
  let conclusions = '';
  if (node.injectUpstream !== false) {
    const ups = upstreamNodeIds(graph, nodeId);
    const runs = await query<NodeRunRow>(SELECT_NODE_RUN + ' WHERE instance_id = $1 ORDER BY seq', [Number(inst.id)]);
    const nameOf = (id: string): string => { const n = graph?.nodes?.[id]; return n && n.type !== 'end' ? n.name : id; };
    // 人工决策意见：全部上游 human_decision 已决策节点，按执行先后（seq）排列
    const decisionRuns = runs.filter(r => ups.has(r.node_id) && r.node_type === 'human_decision' && r.status === 'success' && r.decision);
    if (decisionRuns.length) {
      const lines = decisionRuns.map(r => {
        const d = r.decision && 'option' in r.decision ? r.decision : null; // 人工决策形态收窄（condition auto 无 option/label）
        if (!d) return '';
        const comment = d.comment ? clipWithNote(d.comment, limits.comment) : '';
        return `- 节点「${nameOf(r.node_id)}」决策人选择了「${d.label}」。${comment ? `补充意见：${comment}` : ''}`;
      }).filter(Boolean);
      decisions = '【人工决策意见】\n' + lines.join('\n')
        + '\n请在执行中遵循上述意见；上述意见不改变本节点的执行范围与授权';
    }
    // 上游结论：全部已执行上游 agent 节点的 conclusion.conclusion/recommendation，按执行先后，每条 ≤conclusion、最多 maxConclusions 条
    const conclusionRuns = runs.filter(r => ups.has(r.node_id)
      && (r.node_type === 'agent_team' || r.node_type === 'agent_solo') && r.status === 'success' && r.conclusion);
    if (conclusionRuns.length) {
      const taken = conclusionRuns.slice(-limits.maxConclusions);
      const lines = taken.map(r => {
        const c = r.conclusion!;
        const body = `结论：${c.conclusion || '（空）'}；建议：${c.recommendation || '（空）'}`;
        return `- 节点「${nameOf(r.node_id)}」${clipWithNote(body, limits.conclusion)}`;
      });
      conclusions = '【上游结论】\n' + lines.join('\n')
        + (conclusionRuns.length > limits.maxConclusions
          ? `\n（其余 ${conclusionRuns.length - limits.maxConclusions} 条上游结论受条数上限省略）` : '');
    }
  }
  // REQ-2026-1741 B 组（设计 §3.1 取值枚举契约）：本节点作为 condition 来源时，输出契约段追加允许取值枚举
  //（汇总下游 condition 对本节点 conclusion 同一字段的 eq/in 字面量；契约段必需恒保留，枚举随快照派生）
  const enumLines = conditionEnumLines(graph, nodeId);
  const contract = enumLines.length ? CONCLUSION_CLAUSE + '\n' + enumLines.join('\n') : CONCLUSION_CLAUSE;
  return assembleWorkflowExtra({ contract, decisions, conclusions, template }, limits.total);
}

/* ---------------- 读助手 ---------------- */

async function loadInstance(id: number): Promise<InstanceRow | undefined> {
  return await queryOne<InstanceRow>(SELECT_INSTANCE + ' WHERE id = $1', [id]);
}

async function requireInstance(id: number): Promise<InstanceRow> {
  const row = await loadInstance(id);
  if (!row) throw new AdapterError('流程实例不存在');
  return row;
}

function ctxOf(inst: InstanceRow): WorkflowContext {
  return inst.context && typeof inst.context === 'object' && inst.context.nodes
    ? inst.context : { nodes: {} };
}

async function currentNodeRun(instanceId: number, nodeId: string | null): Promise<NodeRunRow | undefined> {
  if (!nodeId) return undefined;
  return await queryOne<NodeRunRow>(
    SELECT_NODE_RUN + ' WHERE instance_id = $1 AND node_id = $2 ORDER BY seq DESC LIMIT 1', [instanceId, nodeId]);
}

async function loadEntry(entryId: number): Promise<WorkflowQueueRow | undefined> {
  return await queryOne<WorkflowQueueRow>(SELECT_QUEUE + ' WHERE q.id = $1', [entryId]);
}

async function patchContext(inst: InstanceRow, nodeId: string, patch: Partial<WorkflowNodeContext>): Promise<void> {
  const ctx = ctxOf(inst);
  ctx.nodes[nodeId] = { ...(ctx.nodes[nodeId] ?? {}), ...patch };
  await exec('UPDATE workflow_instance SET context = $1::jsonb, updated_at = NOW() WHERE id = $2',
    [JSON.stringify(ctx), Number(inst.id)]);
}

async function definitionNameOf(definitionId: number): Promise<string | null> {
  const row = await queryOne<{ name: string }>('SELECT name FROM workflow_definition WHERE id = $1', [definitionId]);
  return row?.name ?? null;
}

/* ---------------- DTO ---------------- */

function instanceToDto(row: InstanceRow, definitionName: string | null): WorkflowInstanceDto {
  const graph = row.graph_snapshot;
  const currentNode = row.current_node_id ? graph?.nodes?.[row.current_node_id] : undefined;
  return {
    id: Number(row.id),
    projectId: Number(row.project_id),
    requirementId: Number(row.requirement_id),
    queueEntryId: row.queue_entry_id != null ? Number(row.queue_entry_id) : null,
    definitionId: Number(row.definition_id),
    definitionName,
    definitionVersion: Number(row.definition_version),
    status: row.status,
    currentNodeId: row.current_node_id ?? null,
    currentNodeName: currentNode && currentNode.type !== 'end' ? currentNode.name : (currentNode ? '结束' : null),
    // REQ-2026-1733 修订（§6.6，additive）：超期 notify 旗标派生自持久化 context.timeoutNotified 边沿标记
    decisionOverdue: row.status === 'waiting_human' && row.current_node_id != null
      && ctxOf(row).nodes[row.current_node_id]?.timeoutNotified === true,
    context: ctxOf(row),
    error: row.error ?? null,
    startedAt: new Date(row.started_at).toISOString(),
    finishedAt: row.finished_at ? new Date(row.finished_at).toISOString() : null,
    updatedAt: new Date(row.updated_at).toISOString(),
    graph,
  };
}

function nodeRunToDto(row: NodeRunRow, ctx?: WorkflowContext): WorkflowNodeRunDto {
  return {
    id: Number(row.id),
    nodeId: row.node_id,
    nodeType: row.node_type,
    seq: Number(row.seq),
    status: row.status,
    teamTaskId: row.team_task_id ?? null,
    agentTaskId: row.agent_task_id != null ? Number(row.agent_task_id) : null,
    resultText: row.result_text ?? null,
    conclusion: row.conclusion ?? null,
    decision: row.decision ?? null,
    error: row.error ?? null,
    startedAt: row.started_at ? new Date(row.started_at).toISOString() : null,
    finishedAt: row.finished_at ? new Date(row.finished_at).toISOString() : null,
    // REQ-2026-1733 修订（§6.6，additive）：本节点超期 notify 旗标（ctx 缺省 → false，既有调用方零变化）
    decisionOverdue: row.status === 'waiting_human' && ctx?.nodes?.[row.node_id]?.timeoutNotified === true,
  };
}

/** 当前等待中决策节点的决策人 DTO（实例详情 additive，设计 §3.5）：不在等待决策 / 节点未指定决策人 → null。
 *  指定人员姓名经 app_user 一次点查（查不到的用户以「用户 #id」占位，不造名；查询失败同占位，不阻断详情） */
async function decisionAssigneeDtoOf(row: InstanceRow): Promise<DecisionAssigneeDto | null> {
  const nodeId = row.status === 'waiting_human' ? row.current_node_id : null;
  const node = nodeId ? row.graph_snapshot?.nodes?.[nodeId] : undefined;
  const assignee = node && node.type === 'human_decision' ? decisionAssigneeOf(node) : null;
  if (!nodeId || !assignee) return null;
  const userIds = assignee.userIds ?? [];
  const names = new Map<number, string>();
  if (userIds.length) {
    type NameRow = { id: number; display_name: string | null; username: string };
    const rows: NameRow[] = await query<NameRow>(
      'SELECT id, display_name, username FROM app_user WHERE id = ANY($1::bigint[])', [userIds])
      .catch((): NameRow[] => []);
    for (const r of rows) names.set(Number(r.id), String(r.display_name || r.username || ''));
  }
  return {
    roles: [...(assignee.roles ?? [])],
    users: userIds.map(id => ({ userId: id, name: names.get(id) || ('用户 #' + id) })),
    unavailable: ctxOf(row).nodes[nodeId]?.assigneeUnavailable === true,
  };
}

/** 实例详情（viewer 门禁在路由；DTO 不含任何凭证） */
export async function getWorkflowInstanceDetail(instanceId: number): Promise<WorkflowInstanceDetail> {
  const row = await requireInstance(instanceId);
  const nodes = await query<NodeRunRow>(SELECT_NODE_RUN + ' WHERE instance_id = $1 ORDER BY seq', [instanceId]);
  return {
    instance: instanceToDto(row, await definitionNameOf(Number(row.definition_id))),
    nodes: nodes.map(n => nodeRunToDto(n, ctxOf(row))),
    decisionAssignee: await decisionAssigneeDtoOf(row),
  };
}

/** 实例列表/历史（?requirementId=&active=；单条 SQL，可选条件以 NULL 哨兵参数承载） */
export async function listWorkflowInstances(
  projectId: number,
  opts?: { requirementId?: number | null; active?: boolean | null },
): Promise<WorkflowInstanceSummaryDto[]> {
  const rows = await query<InstanceRow & { requirement_code: string; requirement_title: string; definition_name: string | null }>(
    'SELECT i.id, i.project_id, i.requirement_id, i.queue_entry_id, i.definition_id, i.definition_version, i.status, ' +
    'i.current_node_id, i.error, i.started_at, i.finished_at, i.updated_at, ' +
    'r.code AS requirement_code, r.title AS requirement_title, d.name AS definition_name ' +
    'FROM workflow_instance i ' +
    'JOIN requirement r ON r.id = i.requirement_id ' +
    'LEFT JOIN workflow_definition d ON d.id = i.definition_id ' +
    'WHERE i.project_id = $1 AND ($2::bigint IS NULL OR i.requirement_id = $2) ' +
    "AND ($3::boolean IS NULL OR i.status IN ('running','waiting_human')) " +
    'ORDER BY i.id DESC LIMIT 200',
    [projectId, opts?.requirementId ?? null, opts?.active ?? null]);
  return rows.map(r => ({
    id: Number(r.id),
    projectId: Number(r.project_id),
    requirementId: Number(r.requirement_id),
    requirementCode: r.requirement_code,
    requirementTitle: r.requirement_title,
    queueEntryId: r.queue_entry_id != null ? Number(r.queue_entry_id) : null,
    definitionId: Number(r.definition_id),
    definitionName: r.definition_name ?? null,
    definitionVersion: Number(r.definition_version),
    status: r.status,
    currentNodeId: r.current_node_id ?? null,
    error: r.error ?? null,
    startedAt: new Date(r.started_at).toISOString(),
    finishedAt: r.finished_at ? new Date(r.finished_at).toISOString() : null,
    updatedAt: new Date(r.updated_at).toISOString(),
  }));
}

/* ---------------- 活跃 waiting_human 单一出口（§6.8，Q2 已决 B） ---------------- */

/** countOccupied additive 第三参 workflowWaitingEntryIds 的唯一数据源：
 *  当前节点处于 waiting_human 的流程 sent 条目 id 集（调度与诊断必须同源传参本函数结果）。
 *  零流程等待行时返回 []（countOccupied ≡ 现状行为，回归基线）。 */
export async function loadWorkflowWaitingEntryIds(projectId: number): Promise<number[]> {
  const rows = await query<{ id: number }>(
    'SELECT q.id FROM requirement_queue q ' +
    'JOIN workflow_instance i ON i.id = q.workflow_instance_id ' +
    "WHERE q.project_id = $1 AND q.status = 'sent' AND i.status = 'waiting_human'",
    [projectId]);
  return rows.map(r => Number(r.id));
}

/* ---------------- 终态收敛助手 ---------------- */

/** 节点失败 → 实例 failed + 条目 failed + 执行历史 failed + workflow_failed 事件（等待人工重试，§6.5） */
async function convergeFailed(
  entry: WorkflowQueueRow | undefined, inst: InstanceRow, nodeId: string, nodeName: string, reason: string,
): Promise<AdvanceResult> {
  const error = `流程节点「${nodeName}」失败：${reason}`.slice(0, 500);
  // REQ-2026-1741 A2b：守卫含 queued（入队实例未知版本/起点无效时直接 queued→failed）
  await exec(
    "UPDATE workflow_instance SET status = 'failed', error = $1, finished_at = NOW(), updated_at = NOW() " +
    "WHERE id = $2 AND status IN ('queued','running','waiting_human')",
    [error, Number(inst.id)]);
  if (entry) {
    await exec(
      "UPDATE requirement_queue SET status = 'failed', error = $1, updated_at = NOW() WHERE id = $2 AND status = 'sent'",
      [error, Number(entry.id)]);
    await exec(
      "UPDATE requirement_execution SET outcome = 'failed', finished_at = NOW(), updated_at = NOW() " +
      "WHERE requirement_id = $1 AND channel = 'workflow' AND task_id = $2 AND outcome = 'running'",
      [Number(inst.requirement_id), String(inst.id)]);
    await addRequirementEvent(Number(inst.requirement_id), 'workflow_failed', null, error, {
      instanceId: Number(inst.id), nodeId, nodeName, queueEntryId: Number(entry.id), reason,
    }).catch(() => undefined);
  }
  return { action: 'failed', entryId: entry ? Number(entry.id) : undefined, requirementId: Number(inst.requirement_id), error };
}

/** end 收敛：实例 completed → 条目终态收敛（markRequirementDone/finishExecution/maybeAutoReview，§6.1/§7） */
async function convergeCompleted(entry: WorkflowQueueRow, inst: InstanceRow): Promise<AdvanceResult> {
  const won = await exec(
    "UPDATE workflow_instance SET status = 'completed', finished_at = NOW(), error = NULL, updated_at = NOW() " +
    "WHERE id = $1 AND status = 'running'",
    [Number(inst.id)]);
  if (!won) return { action: 'idle', entryId: Number(entry.id) }; // 并发已收敛（幂等）
  await exec(
    "UPDATE requirement_queue SET status = 'completed', completed_at = NOW(), error = NULL, updated_at = NOW() WHERE id = $1 AND status = 'sent'",
    [Number(entry.id)]);
  const defName = (await definitionNameOf(Number(inst.definition_id))) ?? '流程编排';
  // 既有终态收敛复用：需求 done + 完成时刻 + 执行历史（team 通道守卫 0 行幂等）；workflow 通道行单独收敛
  await markRequirementDone(Number(inst.requirement_id), { taskId: String(inst.id), teamName: defName }).catch(() => undefined);
  await exec(
    "UPDATE requirement_execution SET outcome = 'success', finished_at = NOW(), updated_at = NOW() " +
    "WHERE requirement_id = $1 AND channel = 'workflow' AND task_id = $2 AND outcome = 'running'",
    [Number(inst.requirement_id), String(inst.id)]);
  await addRequirementEvent(Number(inst.requirement_id), 'workflow_completed', 'done',
    `流程「${defName}」执行完成（实例 #${inst.id}，版本 v${inst.definition_version}）`,
    { instanceId: Number(inst.id), definitionId: Number(inst.definition_id), definitionVersion: Number(inst.definition_version), queueEntryId: Number(entry.id) });
  // 自动复盘整流程一次（不按节点；开关/幂等前置由 maybeAutoReview 自带）
  void maybeAutoReview({
    id: Number(entry.id), project_id: Number(entry.project_id),
    requirement_id: Number(entry.requirement_id), team_task_id: entry.team_task_id,
  }).catch(() => undefined);
  return { action: 'finished', entryId: Number(entry.id), requirementId: Number(inst.requirement_id) };
}

/** 中止收敛：实例 aborted + 在途节点 failed + 条目 cancelled + 执行历史 cancelled + 事件 + 依赖释放 + 队列推进。
 *  需求状态不变（§6.5 显式口径）；守卫 UPDATE 仲裁并发（恰一方胜出）。 */
async function convergeAborted(
  inst: InstanceRow, reason: string,
  operator: WorkflowOperator | null, extra: Record<string, unknown> = {},
): Promise<boolean> {
  const won = await exec(
    "UPDATE workflow_instance SET status = 'aborted', error = $1, finished_at = NOW(), updated_at = NOW() " +
    "WHERE id = $2 AND status IN ('running','waiting_human')",
    [reason.slice(0, 500), Number(inst.id)]);
  if (!won) return false;
  // 在途节点运行记录收敛 failed（终态留痕；skipped 仅二期显式跳过出口）
  await exec(
    "UPDATE workflow_node_run SET status = 'failed', error = '流程已中止', finished_at = NOW(), updated_at = NOW() " +
    "WHERE instance_id = $1 AND status IN ('pending','running','waiting_human')",
    [Number(inst.id)]);
  const entry = inst.queue_entry_id != null ? await loadEntry(Number(inst.queue_entry_id)) : undefined;
  if (entry) {
    await exec(
      "UPDATE requirement_queue SET status = 'cancelled', error = $1, completed_at = NOW(), updated_at = NOW() WHERE id = $2 AND status = 'sent'",
      [reason.slice(0, 500), Number(entry.id)]);
    await exec(
      "UPDATE requirement_execution SET outcome = 'cancelled', finished_at = NOW(), updated_at = NOW() " +
      "WHERE requirement_id = $1 AND channel = 'workflow' AND task_id = $2 AND outcome = 'running'",
      [Number(inst.requirement_id), String(inst.id)]);
  }
  await addRequirementEvent(Number(inst.requirement_id), 'workflow_aborted', null,
    `流程实例 #${inst.id} 已中止：${reason}`, {
      instanceId: Number(inst.id), reason,
      by: operator?.id ?? 'system', byName: operator?.displayName || operator?.username || '系统',
      queueEntryId: inst.queue_entry_id != null ? Number(inst.queue_entry_id) : null, ...extra,
    }).catch(() => undefined);
  // 取消即解除等待（convergeCancelled 同口径）+ 队列自动推进（best-effort）
  await releaseDependenciesOnCancelledTarget(Number(inst.project_id), Number(inst.requirement_id)).catch(() => undefined);
  void advanceProject(Number(inst.project_id)).catch(() => undefined);
  return true;
}

/** REQ-2026-1741 A2b（设计 §2.2）：queued 实例中止收敛（入队后尚未派发）——与 convergeAborted 同语义，
 *  守卫含 queued；条目可能 pending（入队未派发）或 sent（派发窗口）；执行历史行派发时才写，queued 阶段无行。
 *  独立 SQL 路径：convergeAborted（running/waiting_human）函数体逐字不动（既有回归基线零变化）。 */
async function abortQueuedInstance(
  inst: InstanceRow, reason: string,
  operator: WorkflowOperator | null, extra: Record<string, unknown> = {},
): Promise<boolean> {
  const won = await exec(
    "UPDATE workflow_instance SET status = 'aborted', error = $1, finished_at = NOW(), updated_at = NOW() " +
    "WHERE id = $2 AND status = 'queued'",
    [reason.slice(0, 500), Number(inst.id)]);
  if (!won) return false;
  const entry = inst.queue_entry_id != null ? await loadEntry(Number(inst.queue_entry_id)) : undefined;
  if (entry) {
    await exec(
      "UPDATE requirement_queue SET status = 'cancelled', error = $1, completed_at = NOW(), updated_at = NOW() WHERE id = $2 AND status IN ('pending','sent')",
      [reason.slice(0, 500), Number(entry.id)]);
  }
  await addRequirementEvent(Number(inst.requirement_id), 'workflow_aborted', null,
    `流程实例 #${inst.id} 已中止：${reason}`, {
      instanceId: Number(inst.id), reason,
      by: operator?.id ?? 'system', byName: operator?.displayName || operator?.username || '系统',
      queueEntryId: inst.queue_entry_id != null ? Number(inst.queue_entry_id) : null, ...extra,
    }).catch(() => undefined);
  await releaseDependenciesOnCancelledTarget(Number(inst.project_id), Number(inst.requirement_id)).catch(() => undefined);
  void advanceProject(Number(inst.project_id)).catch(() => undefined);
  return true;
}

/* ---------------- 节点执行器（§6.2，全部复用既有链路） ---------------- */

/** 创建/复用当前节点运行记录（走到才建行；pending 复用 = 暂停恢复/失败续跑路径） */
async function ensureNodeRun(inst: InstanceRow, nodeId: string, nodeType: string): Promise<NodeRunRow> {
  const existing = await currentNodeRun(Number(inst.id), nodeId);
  if (existing && existing.status === 'pending') return existing;
  const seqRow = await queryOne<{ next: number }>(
    'SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM workflow_node_run WHERE instance_id = $1', [Number(inst.id)]);
  try {
    const row = await queryOne<{ id: number }>(
      "INSERT INTO workflow_node_run (instance_id, node_id, node_type, seq, status) VALUES ($1,$2,$3,$4,'pending') RETURNING id",
      [Number(inst.id), nodeId, nodeType, Number(seqRow?.next ?? 1)]);
    return (await queryOne<NodeRunRow>(SELECT_NODE_RUN + ' WHERE id = $1', [Number(row!.id)]))!;
  } catch (e) {
    // 并发推进竞态：uniq_wf_node_run 兜底；重读复用（推进守卫已保证单胜者，此分支仅防御）
    if ((e as { code?: string }).code === '23505') {
      const again = await currentNodeRun(Number(inst.id), nodeId);
      if (again) return again;
    }
    throw e;
  }
}

/** agent 节点执行前暂停检查（Q5 已决）：pausing/paused → 节点保持 pending、实例保持 running，
 *  首次进入等待记一次时间线事件（context.pauseNotified 去重），30s 对账重试直至恢复。 */
async function pausedWait(entry: WorkflowQueueRow, inst: InstanceRow, nodeId: string, node: WorkflowNode): Promise<boolean> {
  if ((await getProjectPauseState(Number(inst.project_id))) === 'running') return false;
  await ensureNodeRun(inst, nodeId, node.type); // 建 pending 行（对账恢复时复用）
  const ctx = ctxOf(inst);
  if (!ctx.nodes[nodeId]?.pauseNotified) {
    await patchContext(inst, nodeId, { nodeType: node.type, pauseNotified: true });
    await addRequirementEvent(Number(inst.requirement_id), 'workflow_node_started', null,
      `流程节点「${node.type === 'end' ? '结束' : node.name}」已就绪：产线暂停中，等待恢复后执行（不创建任务）`,
      { instanceId: Number(inst.id), nodeId, nodeName: node.type === 'end' ? '结束' : node.name, paused: true, queueEntryId: Number(entry.id) });
  }
  return true;
}

/** 节点失败收敛（执行器硬校验失败/创建任务失败）：node_run failed 守卫 + 实例/条目 failed */
async function failNode(
  entry: WorkflowQueueRow | undefined, inst: InstanceRow, run: NodeRunRow, nodeName: string, reason: string,
): Promise<AdvanceResult> {
  await exec(
    "UPDATE workflow_node_run SET status = 'failed', error = $1, finished_at = NOW(), updated_at = NOW() " +
    "WHERE id = $2 AND status IN ('pending','running','waiting_human')",
    [reason.slice(0, 500), Number(run.id)]);
  return await convergeFailed(entry, inst, run.node_id, nodeName, reason);
}

/** agent_team 节点：sendRequirementToTeam 既有链路（资料/规范/摘要注入沿用条目绑定；幂等键 attempt 前缀）。
 *  extraPrompt = 渲染后 promptTemplate + 输出契约段（additive 入参，be-integration 落地；缺省模板零注入仅契约段）。
 *  执行前清 requirement.team_task_id（上一节点任务号），避免 sendRequirementToTeam 幂等早退误认旧任务。 */
async function executeTeamNode(
  entry: WorkflowQueueRow, inst: InstanceRow, run: NodeRunRow, node: Extract<WorkflowNode, { type: 'agent_team' }>,
): Promise<AdvanceResult> {
  const projectId = Number(inst.project_id);
  const teamRow = await queryOne<{ team_id: string; team_name: string; instance: string }>(
    'SELECT team_id, team_name, instance FROM project_agent_team WHERE project_id = $1 AND team_id = $2 ORDER BY id LIMIT 1',
    [projectId, node.teamId]);
  if (!teamRow) {
    return await failNode(entry, inst, run, node.name, `团队 ${node.teamId} 未导入本项目：请先在「Agent 管理」导入该团队`);
  }
  const reqRow = await queryOne<{ id: number; code: string; title: string; description: string }>(
    'SELECT id, code, title, description FROM requirement WHERE id = $1', [Number(inst.requirement_id)]);
  if (!reqRow) return await failNode(entry, inst, run, node.name, '需求不存在');
  // REQ-2026-1741 A3b/A3c（设计 §2.3）：附加段按固定顺序自动注入（输出契约→决策意见→上游结论→promptTemplate），
  // 必需段不可被预算丢弃并自设上限（团队通道预算 12000 口径）
  const extraPrompt = await buildWorkflowExtra(inst, run.node_id, node, reqRow, 'team');
  try {
    await exec('UPDATE requirement SET team_task_id = NULL, updated_at = NOW() WHERE id = $1 AND team_task_id IS NOT NULL',
      [Number(inst.requirement_id)]);
    // extraPrompt 为 additive 扩展键（be-integration 在 sendRequirementToTeam 落地消费；落地前运行期忽略）
    const opts: NonNullable<Parameters<typeof sendRequirementToTeam>[1]> & { extraPrompt?: string } = {
      attempt: Number(entry.attempt),
      teamId: node.teamId,
      acInstance: teamRow.instance,
      entryId: Number(entry.id),
      assetManifestId: entry.asset_manifest_id != null ? Number(entry.asset_manifest_id) : null,
      designSystemVersionId: entry.design_system_version_id != null ? Number(entry.design_system_version_id) : null,
      digestVersionId: entry.parse_status === 'bypassed' ? null
        : entry.digest_version_id != null ? Number(entry.digest_version_id) : null,
      extraPrompt,
      // REQ-2026-1741 A1（设计 §2.1）：节点身份幂等键 nodeKey=wf<instanceId>-<nodeId>-s<seq>——
      // 同需求同 attempt 多节点同 body 时键不同（修多节点幂等去重串单）；普通下发不传，键逐字不变（HD-BUG-008）
      nodeKey: `wf${Number(inst.id)}-${run.node_id}-s${Number(run.seq)}`,
    };
    const res = await sendRequirementToTeam(String(reqRow.code), opts);
    const won = await exec(
      "UPDATE workflow_node_run SET status = 'running', team_task_id = $1, started_at = NOW(), error = NULL, updated_at = NOW() " +
      "WHERE id = $2 AND status = 'pending'",
      [res.taskId, Number(run.id)]);
    if (!won) return { action: 'idle', entryId: Number(entry.id) }; // 并发已推进（幂等）
    // 回写条目当前节点任务号（现有详情/队列 UI 免费显示在途任务；TL 沟通/blocked 观测照常）
    await exec('UPDATE requirement_queue SET team_task_id = $1, team_name = $2, updated_at = NOW() WHERE id = $3',
      [res.taskId, res.teamName, Number(entry.id)]);
    await patchContext(inst, run.node_id, {
      nodeType: node.type, taskId: res.taskId, teamName: res.teamName, startedAt: new Date().toISOString(),
    });
    await addRequirementEvent(Number(inst.requirement_id), 'workflow_node_started', null,
      `流程节点「${node.name}」已发送至团队「${res.teamName}」（taskId=${res.taskId}）`, {
        instanceId: Number(inst.id), nodeId: run.node_id, nodeName: node.name, nodeType: node.type,
        taskId: res.taskId, teamId: node.teamId, queueEntryId: Number(entry.id), attempt: Number(entry.attempt),
      });
    return { action: 'dispatched', entryId: Number(entry.id), requirementId: Number(inst.requirement_id), taskId: res.taskId };
  } catch (e) {
    return await failNode(entry, inst, run, node.name, (e as Error).message || '未知错误');
  }
}

/** agent_solo 节点：prepareAgentTask + dispatchSoloPrepared + 后台 runRequirementTask（202 语义）。
 *  节点级环境解析（Q6 已决 A）：resolveAgent 硬校验成员资格 + 成员归属团队 ws/region 覆盖端点定位。
 *  单兵节点目标口径：项目团队所在工作空间内「未加入团队」的智能体（allowWorkspaceAgent，ws/region 取自
 *  同步快照标签）；存量定义已选团队成员的单兵节点继续按成员归属团队解析（兼容不回退）。 */
async function executeSoloNode(
  entry: WorkflowQueueRow, inst: InstanceRow, run: NodeRunRow, node: Extract<WorkflowNode, { type: 'agent_solo' }>,
): Promise<AdvanceResult> {
  const projectId = Number(inst.project_id);
  const requirementId = Number(inst.requirement_id);
  try {
    const resolved = await resolveAgent(projectId, node.agentId, undefined, { allowWorkspaceAgent: true });
    let ws: { region: string; workspace_id: string; team_id: string | null; instance: string } | null = null;
    if (resolved.workspaceId && resolved.region) {
      // 未加入团队的智能体：工作空间/地域取自同步快照（无团队归属，team_id 置空 = 不参与团队路由）
      ws = { region: resolved.region, workspace_id: resolved.workspaceId, team_id: null, instance: resolved.instance };
    } else {
      ws = await queryOne<{ region: string; workspace_id: string; team_id: string; instance: string }>(
        'SELECT region, workspace_id, team_id, instance FROM project_agent_team WHERE project_id = $1 AND members @> $2::jsonb ORDER BY id LIMIT 1',
        [projectId, JSON.stringify({ agents: [{ agentId: resolved.agentId }] })]) ?? null;
    }
    const detail = await getRequirementDetail(String(requirementId));
    if (!detail) return await failNode(entry, inst, run, node.name, '需求不存在');
    const reqRow = await queryOne<{ title: string; description: string; code: string }>(
      'SELECT title, description, code FROM requirement WHERE id = $1', [requirementId]);
    // REQ-2026-1741 A3c（设计 §2.3）：单兵节点经 buildPrompt 的 extraPrompt 通道同口径处理（预算 8000，数值按比例）
    const extraPrompt = await buildWorkflowExtra(
      inst, run.node_id, node, reqRow ?? { title: '', description: '', code: '' }, 'solo');
    const prep = await prepareAgentTask({
      agentId: resolved.agentId, instance: resolved.instance,
      prompt: await buildPrompt(detail.requirement, extraPrompt),
      requirementId, projectId,
      workspaceId: ws?.workspace_id, region: ws?.region,
    });
    await dispatchSoloPrepared({
      requirementId, projectId, agentId: resolved.agentId, instance: resolved.instance, prep, soloWs: ws,
    });
    const won = await exec(
      "UPDATE workflow_node_run SET status = 'running', agent_task_id = $1, started_at = NOW(), error = NULL, updated_at = NOW() " +
      "WHERE id = $2 AND status = 'pending'",
      [prep.taskId, Number(run.id)]);
    if (!won) return { action: 'idle', entryId: Number(entry.id) };
    await patchContext(inst, run.node_id, {
      nodeType: node.type, agentTaskId: prep.taskId, startedAt: new Date().toISOString(),
    });
    await addRequirementEvent(requirementId, 'workflow_node_started', null,
      `流程节点「${node.name}」已下发至 ${prep.agentName}（任务 #${prep.taskId}）`, {
        instanceId: Number(inst.id), nodeId: run.node_id, nodeName: node.name, nodeType: node.type,
        agentTaskId: prep.taskId, agentId: resolved.agentId, queueEntryId: Number(entry.id), attempt: Number(entry.attempt),
      });
    // 后台执行（trackInflight drain / 35 分钟超时守护 / recoverStaleTasks 中断语义自动覆盖）
    void runRequirementTask(prep).catch(() => undefined);
    return { action: 'dispatched', entryId: Number(entry.id), requirementId, taskId: String(prep.taskId) };
  } catch (e) {
    return await failNode(entry, inst, run, node.name, (e as Error).message || '未知错误');
  }
}

/** human_decision 节点：置 waiting_human + 时间线事件（不创建任何外部任务；暂停中照常可决策，Q5） */
async function enterDecisionNode(
  entry: WorkflowQueueRow, inst: InstanceRow, nodeId: string, node: Extract<WorkflowNode, { type: 'human_decision' }>,
): Promise<AdvanceResult> {
  const run = await ensureNodeRun(inst, nodeId, node.type);
  const won = await exec(
    "UPDATE workflow_node_run SET status = 'waiting_human', started_at = NOW(), updated_at = NOW() " +
    "WHERE id = $1 AND status = 'pending'",
    [Number(run.id)]);
  if (!won) return { action: 'idle', entryId: Number(entry.id) };
  const timeoutHours = node.timeoutHours ?? 72;
  const onTimeout = node.onTimeout ?? 'notify';
  const waitingSince = new Date();
  const deadlineAt = new Date(waitingSince.getTime() + timeoutHours * 3_600_000).toISOString();
  const instWon = await exec(
    "UPDATE workflow_instance SET status = 'waiting_human', updated_at = NOW() " +
    "WHERE id = $1 AND status = 'running' AND current_node_id = $2",
    [Number(inst.id), nodeId]);
  if (!instWon) return { action: 'idle', entryId: Number(entry.id) };
  // 决策人（设计 §3.4）：节点仅指定人员（未指定角色）时核对这些人当前是否仍可决策；全部失效 → context 留痕 +
  // 事件文案点明由产线管理员/系统管理员处理。流程不中断：兜底角色恒可决策（canDecideWorkflowNode）
  const assignee = decisionAssigneeOf(node);
  const assigneeUnavailable = assignee ? !(await decisionAssigneeAvailable(inst, assignee)) : false;
  await patchContext(inst, nodeId, {
    nodeType: node.type, waitingSince: waitingSince.toISOString(), deadlineAt,
    ...(assignee ? { assigneeUnavailable } : {}),
  });
  await addRequirementEvent(Number(inst.requirement_id), 'workflow_waiting_decision', null,
    `流程等待人工决策：${node.title}（${timeoutHours} 小时内未决策将按「${onTimeout}」策略兜底）`
    + (assigneeUnavailable ? '；指定的决策人已不在本产线，由产线管理员或系统管理员处理' : ''), {
      instanceId: Number(inst.id), nodeId, nodeName: node.name, title: node.title,
      options: node.options.map(o => ({ key: o.key, label: o.label })),
      showConclusionOf: node.showConclusionOf ?? [],
      timeoutHours, onTimeout, defaultOption: node.defaultOption ?? null,
      deadlineAt, queueEntryId: Number(entry.id),
      ...(assignee ? { assignee: { roles: assignee.roles ?? [], userIds: assignee.userIds ?? [] }, assigneeUnavailable } : {}),
    });
  return { action: 'idle', entryId: Number(entry.id), requirementId: Number(inst.requirement_id) };
}

/** 指定决策人当前是否仍有人可决策（设计 §3.4）：指定了角色 → 恒成立（角色类事项由兜底角色承接）；
 *  仅指定人员 → 至少一人为本产线的开发者/产线管理员/产线负责人，或系统管理员。读取失败按「不可用」处理（留痕提示） */
async function decisionAssigneeAvailable(inst: InstanceRow, assignee: DecisionAssignee): Promise<boolean> {
  if ((assignee.roles ?? []).length) return true;
  const ids = assignee.userIds ?? [];
  if (!ids.length) return true;
  const projectId = Number(inst.project_id);
  for (const id of ids) {
    const role = await resolveProjectRole(id, projectId).catch(() => null);
    if (role && role !== 'viewer') return true;
  }
  const admins = await queryOne<{ n: number }>(
    'SELECT COUNT(*)::int AS n FROM app_user WHERE id = ANY($1::bigint[]) AND role = $2', [ids, 'admin']).catch(() => null);
  return Number(admins?.n ?? 0) > 0;
}

/** REQ-2026-1741 B 组（设计 §3.3）：condition 节点同步求值立即路由——无外部任务、无等待态，
 *  node_run 直接 pending→success；路由审计写 decision {kind:'auto', rule, field, actual, next}（与人工决策共用列）；
 *  source 未执行/conclusion null → onMissing（R1-4）；与 human_decision 可串联；自动路由不计人工介入（§5）。 */
async function executeConditionNode(
  entry: WorkflowQueueRow, inst: InstanceRow, nodeId: string,
  node: Extract<WorkflowNode, { type: 'condition' }>,
): Promise<AdvanceResult> {
  const run = await ensureNodeRun(inst, nodeId, node.type);
  // 求值对象：source 节点 conclusion（context 累积）；source 未执行或 conclusion null → routeCondition 按 onMissing
  const conclusion = ctxOf(inst).nodes[node.source]?.conclusion ?? null;
  const route = routeCondition(node, conclusion);
  const decision: WorkflowAutoDecisionRecord = {
    kind: 'auto', by: 'system', byName: '系统', at: new Date().toISOString(),
    rule: route.ruleIndex, field: route.field, actual: route.actual, next: route.next, reason: route.reason,
  };
  // DEF-1741-01（设计 §5.1）：condition 瞬时求值，推进时同步写 started_at=NOW()（与 finished_at 同语句，停留≈0），
  // 使 nodeDwell 按节点类型分组含 condition（NODE_DWELL_SQL 要求 started_at 非空）；守卫原子语义与审计字段不变，不改路由行为。
  const won = await exec(
    "UPDATE workflow_node_run SET status = 'success', decision = $1::jsonb, started_at = NOW(), finished_at = NOW(), updated_at = NOW() " +
    "WHERE id = $2 AND status = 'pending'",
    [JSON.stringify(decision), Number(run.id)]);
  if (!won) return { action: 'idle', entryId: Number(entry.id) }; // 并发已路由（推进幂等）
  await patchContext(inst, nodeId, { nodeType: node.type, decision, finishedAt: decision.at });
  const targetNode = inst.graph_snapshot?.nodes?.[route.next];
  const targetName = targetNode && targetNode.type !== 'end' ? targetNode.name : route.next;
  const reasonText = route.reason === 'rule' ? `命中规则 #${(route.ruleIndex ?? 0) + 1}`
    : route.reason === 'missing' ? '结论缺失，按 onMissing 路由' : '无规则命中，走兜底分支';
  await addRequirementEvent(Number(inst.requirement_id), 'workflow_node_completed', null,
    `流程条件节点「${node.name}」自动路由：${reasonText} → 「${targetName}」`, {
      instanceId: Number(inst.id), nodeId, nodeName: node.name, nodeType: node.type,
      auto: true, kind: 'auto', rule: route.ruleIndex, field: route.field, next: route.next,
      reason: route.reason, source: node.source, queueEntryId: Number(entry.id),
    });
  return await advanceNext(entry, inst, nodeId);
}

/** 进入节点（推进守卫胜者调用；分派到五类执行器：agent_team/agent_solo/human_decision/condition/end） */
async function enterNode(entry: WorkflowQueueRow, inst: InstanceRow, nodeId: string): Promise<AdvanceResult> {
  const node = inst.graph_snapshot?.nodes?.[nodeId];
  if (!node) {
    return await convergeFailed(entry, inst, nodeId, nodeId, `图快照中不存在节点「${nodeId}」`);
  }
  if (node.type === 'end') {
    // end 节点瞬时成功建行 → 实例 completed → 条目终态收敛
    const seqRow = await queryOne<{ next: number }>(
      'SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM workflow_node_run WHERE instance_id = $1', [Number(inst.id)]);
    try {
      await exec(
        "INSERT INTO workflow_node_run (instance_id, node_id, node_type, seq, status, started_at, finished_at) " +
        "VALUES ($1,$2,'end',$3,'success',NOW(),NOW())",
        [Number(inst.id), nodeId, Number(seqRow?.next ?? 1)]);
    } catch (e) {
      // 并发兜底：uniq_wf_node_run 撞键 = 另一路径已建 end 行；实例守卫 UPDATE 保证收敛幂等
      if ((e as { code?: string }).code !== '23505') throw e;
    }
    return await convergeCompleted(entry, inst);
  }
  if (node.type === 'human_decision') {
    return await enterDecisionNode(entry, inst, nodeId, node);
  }
  // REQ-2026-1741 B 组（设计 §3.3）：condition 同步求值立即路由（无外部任务/无等待态；暂停检查只约束 agent 节点）
  if (node.type === 'condition') {
    return await executeConditionNode(entry, inst, nodeId, node);
  }
  // agent 节点：暂停检查先行（Q5）
  if (await pausedWait(entry, inst, nodeId, node)) {
    return { action: 'idle', entryId: Number(entry.id) };
  }
  const run = await ensureNodeRun(inst, nodeId, node.type);
  if (node.type === 'agent_team') return await executeTeamNode(entry, inst, run, node);
  return await executeSoloNode(entry, inst, run, node);
}

/** success 守卫推进 next（§6.3：WHERE status='running' AND current_node_id=$old，并发安全/幂等） */
async function advanceNext(entry: WorkflowQueueRow, inst: InstanceRow, nodeId: string): Promise<AdvanceResult> {
  const node = inst.graph_snapshot?.nodes?.[nodeId];
  if (!node) return { action: 'idle', entryId: Number(entry.id) };
  let next: string | undefined;
  if (node.type === 'agent_team' || node.type === 'agent_solo') next = node.next;
  else if (node.type === 'human_decision') {
    const run = await currentNodeRun(Number(inst.id), nodeId);
    const d = run?.decision;
    const optionKey = d && 'option' in d ? d.option : undefined; // 人工决策形态收窄
    next = node.options.find(o => o.key === optionKey)?.next;
    if (!next) return { action: 'idle', entryId: Number(entry.id) }; // 决策缺失（防御；decide/超期路径先写 decision）
  } else if (node.type === 'condition') {
    // REQ-2026-1741 B 组（§3.3）：condition 路由目标取自动路由审计 decision.next（executeConditionNode 已写）
    const run = await currentNodeRun(Number(inst.id), nodeId);
    const d = run?.decision;
    next = d && 'next' in d ? d.next : undefined;
    if (!next) return { action: 'idle', entryId: Number(entry.id) }; // 路由缺失（防御）
  } else return { action: 'idle', entryId: Number(entry.id) }; // end 由 convergeCompleted 承载
  const won = await exec(
    'UPDATE workflow_instance SET current_node_id = $1, updated_at = NOW() ' +
    "WHERE id = $2 AND status = 'running' AND current_node_id = $3",
    [next, Number(inst.id), nodeId]);
  if (!won) return { action: 'idle', entryId: Number(entry.id) }; // 并发已推进（幂等）
  const fresh = await requireInstance(Number(inst.id));
  return await enterNode(entry, fresh, next);
}

/** 节点成功收敛（agent 对账终态）：守卫 running→success + context 累积 + 事件 + 立即推进。
 *  conclusionOverride（REQ-2026-1741 A5，additive）：团队节点附件优先解析产物显式传入；
 *  缺省（单兵节点）仍从 resultText 解析。result_text 始终只存摘要/结果文本，conclusion 存解析产物。 */
async function nodeSuccess(
  entry: WorkflowQueueRow, inst: InstanceRow, run: NodeRunRow, resultText: string | null,
  conclusionOverride?: WorkflowConclusion | null,
): Promise<AdvanceResult> {
  const conclusion = conclusionOverride !== undefined ? conclusionOverride : parseConclusion(resultText);
  const won = await exec(
    "UPDATE workflow_node_run SET status = 'success', result_text = $1, conclusion = $2::jsonb, finished_at = NOW(), updated_at = NOW() " +
    "WHERE id = $3 AND status = 'running'",
    [resultText, conclusion == null ? null : JSON.stringify(conclusion), Number(run.id)]);
  if (!won) return { action: 'idle', entryId: Number(entry.id) }; // 并发已收敛（推进幂等）
  const node = inst.graph_snapshot?.nodes?.[run.node_id];
  const nodeName = node && node.type !== 'end' ? node.name : run.node_id;
  await patchContext(inst, run.node_id, {
    conclusion, resultText, finishedAt: new Date().toISOString(),
    ...(run.team_task_id ? { taskId: run.team_task_id } : {}),
    ...(run.agent_task_id != null ? { agentTaskId: Number(run.agent_task_id) } : {}),
  });
  await addRequirementEvent(Number(inst.requirement_id), 'workflow_node_completed', null,
    `流程节点「${nodeName}」执行完成`, {
      instanceId: Number(inst.id), nodeId: run.node_id, nodeName, nodeType: run.node_type,
      taskId: run.team_task_id ?? (run.agent_task_id != null ? String(run.agent_task_id) : null),
      hasConclusion: conclusion != null, queueEntryId: Number(entry.id),
    });
  return await advanceNext(entry, inst, run.node_id);
}

/* ---------------- 对账（§6.3，挂 monitorHead，无新定时器） ---------------- */

/** REQ-2026-1741 A5（设计 §2.5）：agent_team 结论取材——① 结果附件正文（fileRefs 逐个读取，取第一个解析成功的）
 *  → ② summary。完整交付正文常在结果附件里，summary 不保证含输出契约 json 块；附件读取失败按「解析失败」
 *  处理（试下一附件/回落 summary），绝不阻塞流转（主设计 §6.4 不变）。 */
async function resolveTeamConclusion(
  api: { baseUrl: string; accessToken: string; taskId: string },
  result: { summary?: string | null; fileRefs?: string[] } | undefined,
): Promise<WorkflowConclusion | null> {
  for (const ref of result?.fileRefs ?? []) {
    try {
      const c = parseConclusion(await readTaskFile({ ...api, fileRef: ref }));
      if (c) return c;
    } catch {
      // 附件读取失败 = 解析失败：继续下一附件，最终回落 summary，不阻塞
    }
  }
  return parseConclusion(result?.summary ?? '');
}

/** agent_team 节点对账：getTeamTask 状态映射（pending_review 自动接受约定沿用；blocked 观测照旧不失败） */
async function reconcileTeamNode(entry: WorkflowQueueRow, inst: InstanceRow, run: NodeRunRow): Promise<AdvanceResult> {
  const taskId = String(run.team_task_id ?? '');
  if (!taskId) return await failNode(entry, inst, run, run.node_id, '节点缺少任务号，无法对账');
  let ctx: Awaited<ReturnType<typeof resolveBoundTaskContext>>;
  try {
    ctx = await resolveBoundTaskContext(Number(inst.project_id), Number(inst.requirement_id), { taskId });
  } catch (e) {
    // 绑定解析失败 ≠ 任务失败（monitorHead D4 同口径：降级留痕，保持 sent，下轮自愈）
    await recordMonitorDegraded(entry, taskId, (e as Error).message || '凭证缺失').catch(() => undefined);
    return { action: 'idle', entryId: Number(entry.id) };
  }
  let resp: { status: string; task: Record<string, unknown> };
  try {
    resp = await getTeamTask({ baseUrl: ctx.taskApiBase, accessToken: ctx.team.accessToken, taskId });
  } catch (e) {
    await recordMonitorDegraded(entry, taskId, (e as Error).message || '查询任务失败').catch(() => undefined);
    return { action: 'idle', entryId: Number(entry.id) };
  }
  await clearMonitorDegraded(Number(entry.id)).catch(() => undefined);
  // blocked 可见化观测照旧（边沿触发事件；失败不影响对账）
  await observeTeamTask(entry, taskId, resp.status, { baseUrl: ctx.taskApiBase, accessToken: ctx.team.accessToken }, resp.task)
    .catch(() => undefined);
  const api = { baseUrl: ctx.taskApiBase, accessToken: ctx.team.accessToken, taskId };
  if (resp.status === 'completed') {
    const results = await listTaskResults(api).catch(() => []);
    // A5：结论附件优先（result_text 仍只存摘要）
    const conclusion = await resolveTeamConclusion(api, results[0]);
    return await nodeSuccess(entry, inst, run, results[0]?.summary ?? '', conclusion);
  }
  if (resp.status === 'pending_review') {
    // 约定：pending_review 即视为成功（人工验收语义用显式决策节点表达，不改既有约定）
    const submitted = await listSubmittedTaskResults(api);
    if (!submitted.length) return { action: 'idle', entryId: Number(entry.id) }; // 等待结果生成
    try {
      await acceptTeamTaskResult({ ...api, resultId: submitted[0].resultId });
    } catch (e) {
      // 验收失败先复核终态（别处已 completed → 按完成收敛，避免竞态误判；monitorHead 同款）
      const recheck = await getTeamTask(api).catch(() => null);
      if (recheck && recheck.status === 'completed') {
        return await nodeSuccess(entry, inst, run, submitted[0].summary ?? '', await resolveTeamConclusion(api, submitted[0]));
      }
      return await failNode(entry, inst, run, run.node_id, `自动验收失败：${(e as Error).message || '未知错误'}`);
    }
    return await nodeSuccess(entry, inst, run, submitted[0].summary ?? '', await resolveTeamConclusion(api, submitted[0]));
  }
  if (resp.status === 'failed') {
    return await failNode(entry, inst, run, run.node_id, `Agent 团队任务失败（taskId=${taskId}）`);
  }
  if (resp.status === 'cancelled') {
    return await failNode(entry, inst, run, run.node_id, `Agent 团队任务已被外部取消（taskId=${taskId}）`);
  }
  // 非终态（pending/running/paused/blocked）：阶段同步照常（当前处理 Agent 角色 → 需求阶段）
  const cur = currentProcessingAgent(resp.task);
  if (cur) {
    teamTaskExecutor.set(taskId, { agentId: cur.agentId, displayName: cur.displayName, subTaskStatus: cur.status, observedAt: Date.now() });
    const agents = ctx.team.members.agents || [];
    const agent = (cur.agentId ? agents.find(a => a.agentId === cur.agentId) : undefined)
      ?? agents.find(a => a.name === cur.displayName);
    const role = agent?.role || '';
    const stage = stageForRole(role);
    if (stage) {
      await syncRequirementStage(Number(inst.requirement_id), {
        stage, agentName: cur.displayName || agent?.name || '', agentRole: role, taskId,
      }).catch(() => undefined);
    }
  } else {
    teamTaskExecutor.delete(taskId);
  }
  return { action: 'idle', entryId: Number(entry.id) };
}

/** agent_solo 节点对账：读 agent_task 终态（重启中断/超时守护由既有机制标 error → 节点 failed，不自动重跑） */
async function reconcileSoloNode(entry: WorkflowQueueRow, inst: InstanceRow, run: NodeRunRow): Promise<AdvanceResult> {
  if (run.agent_task_id == null) return await failNode(entry, inst, run, run.node_id, '节点缺少单兵任务号，无法对账');
  const task = await queryOne<{ status: string; result_text: string | null; error: string | null }>(
    'SELECT status, result_text, error FROM agent_task WHERE id = $1', [Number(run.agent_task_id)]);
  if (!task) return await failNode(entry, inst, run, run.node_id, `单兵任务 #${run.agent_task_id} 不存在`);
  if (task.status === 'success') return await nodeSuccess(entry, inst, run, task.result_text ?? '');
  if (task.status === 'error') return await failNode(entry, inst, run, run.node_id, task.error || '单兵任务执行失败');
  return { action: 'idle', entryId: Number(entry.id) }; // running：继续等待
}

/** 决策超期检查（§6.6 三策略；DB 时钟权威；与 decide 的并发由节点守卫 UPDATE 裁决先到先得）。
 *  REQ-2026-1741 C 组（设计 §4.1）：T3 暂停闸门——产线 pausing/paused 期间不触发 T1–T3
 *  （时钟不冻结，恢复后按实际等待时长判定），避免停线期间误报；decide 不受暂停约束（Q5 不变）。 */
async function checkDecisionTimeout(entry: WorkflowQueueRow, inst: InstanceRow, run: NodeRunRow): Promise<AdvanceResult> {
  const node = inst.graph_snapshot?.nodes?.[run.node_id];
  if (!node || node.type !== 'human_decision') return { action: 'idle', entryId: Number(entry.id) };
  if ((await getProjectPauseState(Number(inst.project_id))) !== 'running') return { action: 'idle', entryId: Number(entry.id) };
  const timeoutHours = node.timeoutHours ?? 72;
  const onTimeout = node.onTimeout ?? 'notify';
  const expiredRow = await queryOne<{ expired: boolean }>(
    'SELECT (started_at IS NOT NULL AND started_at <= NOW() - make_interval(hours => $2)) AS expired FROM workflow_node_run WHERE id = $1',
    [Number(run.id), timeoutHours]);
  if (!expiredRow?.expired) return { action: 'idle', entryId: Number(entry.id) };
  const nodeName = node.name;
  if (onTimeout === 'notify') {
    // 超期发一次时间线事件 + 继续等待（不自动决策；context.timeoutNotified 边沿去重）。
    // REQ-2026-1733 修订（§6.6）：timeoutNotified 即可查询的持久化超期旗标——队列/实例/节点 DTO 的
    // decisionOverdue 与 fe「决策超期」徽标均由此派生（DB 时钟权威 expired 判定 + 仅一次去重，
    // 重复对账不翻转/不重复发事件，不新增事件类型/定时器）。
    if (!ctxOf(inst).nodes[run.node_id]?.timeoutNotified) {
      await patchContext(inst, run.node_id, { timeoutNotified: true });
      await addRequirementEvent(Number(inst.requirement_id), 'workflow_decision_timeout', null,
        `人工决策已超期（${timeoutHours} 小时）：「${node.title}」仍在等待决策，请尽快处理`, {
          instanceId: Number(inst.id), nodeId: run.node_id, nodeName, strategy: 'notify',
          timeoutHours, queueEntryId: Number(entry.id),
        });
    }
    return { action: 'idle', entryId: Number(entry.id) };
  }
  if (onTimeout === 'default_option') {
    const optionKey = node.defaultOption ?? '';
    const option = node.options.find(o => o.key === optionKey);
    if (!option) return { action: 'idle', entryId: Number(entry.id) }; // 防御：保存时已校验
    const decision: WorkflowDecisionRecord = {
      option: option.key, label: option.label, comment: '超期自动决策（策略 default_option）',
      by: 'system', byName: '系统', at: new Date().toISOString(),
      kind: 'timeout', // REQ-2026-1741 §6：超期自动决策类别（指标无人决策率按 kind='timeout'；不计入人工介入）
    };
    const won = await exec(
      "UPDATE workflow_node_run SET status = 'success', decision = $1::jsonb, finished_at = NOW(), updated_at = NOW() " +
      "WHERE id = $2 AND status = 'waiting_human'",
      [JSON.stringify(decision), Number(run.id)]);
    if (!won) return { action: 'idle', entryId: Number(entry.id) }; // 并发 decide 已胜出（先到先得）
    await patchContext(inst, run.node_id, { decision, finishedAt: decision.at });
    const instWon = await exec(
      "UPDATE workflow_instance SET status = 'running', updated_at = NOW() WHERE id = $1 AND status = 'waiting_human' AND current_node_id = $2",
      [Number(inst.id), run.node_id]);
    if (!instWon) return { action: 'idle', entryId: Number(entry.id) };
    await addRequirementEvent(Number(inst.requirement_id), 'workflow_decision_timeout', null,
      `人工决策超期（${timeoutHours} 小时），已按默认选项「${option.label}」自动流转`, {
        instanceId: Number(inst.id), nodeId: run.node_id, nodeName, strategy: 'default_option',
        option: option.key, timeoutHours, queueEntryId: Number(entry.id),
      });
    await addRequirementEvent(Number(inst.requirement_id), 'workflow_decided', null,
      `超期自动决策：「${node.title}」→ ${option.label}`, {
        instanceId: Number(inst.id), nodeId: run.node_id, option: option.key, label: option.label,
        by: 'system', byName: '系统', auto: true, queueEntryId: Number(entry.id),
      });
    const fresh = await requireInstance(Number(inst.id));
    return await advanceNext(entry, fresh, run.node_id);
  }
  // abort：超期实例中止（守卫先到先得）
  const won = await exec(
    "UPDATE workflow_node_run SET status = 'failed', error = '" + DECISION_TIMEOUT_ABORT_ERROR + "', finished_at = NOW(), updated_at = NOW() " +
    "WHERE id = $1 AND status = 'waiting_human'",
    [Number(run.id)]);
  if (!won) return { action: 'idle', entryId: Number(entry.id) };
  await addRequirementEvent(Number(inst.requirement_id), 'workflow_decision_timeout', null,
    `人工决策超期（${timeoutHours} 小时），按超期策略中止流程`, {
      instanceId: Number(inst.id), nodeId: run.node_id, nodeName, strategy: 'abort',
      timeoutHours, queueEntryId: Number(entry.id),
    });
  await convergeAborted(inst, `人工决策超期（${timeoutHours} 小时），按超期策略中止`, null, { strategy: 'abort', nodeId: run.node_id });
  return { action: 'cancelled', entryId: Number(entry.id), requirementId: Number(inst.requirement_id) };
}

/** 流程条目对账入口（monitorHead 流程分支调用；entry.workflow_instance_id 非空）。
 *  重启自愈：waiting_human 天然持久；running 的 agent_team 照常 getTeamTask 对账；
 *  agent_solo 由 recoverStaleTasks 标中断 → 判节点 failed。终态实例自愈条目状态（崩溃窗口兜底）。 */
export async function reconcileWorkflowEntry(entry: WorkflowQueueRow): Promise<AdvanceResult> {
  if (entry.workflow_instance_id == null) return { action: 'idle', entryId: Number(entry.id) };
  const inst = await loadInstance(Number(entry.workflow_instance_id));
  if (!inst) return { action: 'idle', entryId: Number(entry.id) };
  const idle: AdvanceResult = { action: 'idle', entryId: Number(entry.id) };
  // REQ-2026-1741 A2b：queued 实例（入队已建、派发链尚未置 running）——派发窗口内不抢节点执行（交派发链）；
  // 超宽限仍 queued（崩溃窗口：claimHead 后派发中断）→ dispatchWorkflowEntry 幂等补派发（复用 queued 实例）。
  if (inst.status === 'queued') {
    const claimedAt = entry.sent_at ? new Date(entry.sent_at).getTime() : 0;
    if (claimedAt && Date.now() - claimedAt < DISPATCH_GRACE_MS) return idle;
    if (isDraining()) return idle;
    return await dispatchWorkflowEntry(entry);
  }
  // 终态自愈：实例已终态而条目未收敛（崩溃窗口）→ 守卫补收敛，绝不重复事件
  if (inst.status === 'completed') {
    const won = await exec(
      "UPDATE requirement_queue SET status = 'completed', completed_at = NOW(), error = NULL, updated_at = NOW() WHERE id = $1 AND status = 'sent'",
      [Number(entry.id)]);
    return won ? { action: 'finished', entryId: Number(entry.id), requirementId: Number(inst.requirement_id) } : idle;
  }
  if (inst.status === 'failed') {
    const won = await exec(
      "UPDATE requirement_queue SET status = 'failed', error = $1, updated_at = NOW() WHERE id = $2 AND status = 'sent'",
      [(inst.error ?? '流程执行失败').slice(0, 500), Number(entry.id)]);
    return won ? { action: 'failed', entryId: Number(entry.id), requirementId: Number(inst.requirement_id), error: inst.error ?? undefined } : idle;
  }
  if (inst.status === 'aborted') {
    const won = await exec(
      "UPDATE requirement_queue SET status = 'cancelled', error = $1, completed_at = NOW(), updated_at = NOW() WHERE id = $2 AND status = 'sent'",
      [(inst.error ?? '流程已中止').slice(0, 500), Number(entry.id)]);
    return won ? { action: 'cancelled', entryId: Number(entry.id), requirementId: Number(inst.requirement_id) } : idle;
  }
  const nodeId = inst.current_node_id;
  if (!nodeId) return idle;
  const run = await currentNodeRun(Number(inst.id), nodeId);
  if (inst.status === 'waiting_human') {
    if (run?.status === 'waiting_human') {
      // REQ-2026-1741 C 组（设计 §4.1）：T1/T2 升级链检查挂对账分支（30s 周期复用 A6 触达；守卫一次性；
      // pausing/paused 内部跳过）；T3 超期策略沿用 checkDecisionTimeout（暂停闸门在其内）
      await checkDecisionRemindEscalate(inst, run);
      return await checkDecisionTimeout(entry, inst, run);
    }
    // 自愈：决策已写但实例未回 running（崩溃窗口）→ 补推进
    if (run?.status === 'success' && run.decision) {
      const won = await exec(
        "UPDATE workflow_instance SET status = 'running', updated_at = NOW() WHERE id = $1 AND status = 'waiting_human' AND current_node_id = $2",
        [Number(inst.id), nodeId]);
      if (!won) return idle;
      const fresh = await requireInstance(Number(inst.id));
      return await advanceNext(entry, fresh, nodeId);
    }
    return idle;
  }
  // running
  if (!run) {
    // 自愈：推进守卫已写 current_node_id 但节点行未建（崩溃窗口）；drain 中不创建新任务
    if (isDraining()) return idle;
    return await enterNode(entry, inst, nodeId);
  }
  if (run.status === 'pending') {
    if (isDraining()) return idle; // 停机排水中不派发新任务，重启后对账续接
    return await enterNode(entry, inst, nodeId);
  }
  if (run.status === 'running') {
    if (run.node_type === 'agent_team') return await reconcileTeamNode(entry, inst, run);
    if (run.node_type === 'agent_solo') return await reconcileSoloNode(entry, inst, run);
    return idle;
  }
  if (run.status === 'waiting_human') {
    // 自愈：节点已 waiting 而实例仍 running → 补置 waiting_human 后走超期检查
    await exec(
      "UPDATE workflow_instance SET status = 'waiting_human', updated_at = NOW() WHERE id = $1 AND status = 'running' AND current_node_id = $2",
      [Number(inst.id), nodeId]);
    const fresh = await requireInstance(Number(inst.id));
    // REQ-2026-1741 C 组：自愈分支同口径挂 T1/T2 升级链检查
    await checkDecisionRemindEscalate(fresh, run);
    return await checkDecisionTimeout(entry, fresh, run);
  }
  if (run.status === 'success') {
    // 推进幂等：节点已成功但实例未推进（崩溃窗口/重复对账）→ 守卫补推进
    return await advanceNext(entry, inst, nodeId);
  }
  if (run.status === 'failed') {
    const node = inst.graph_snapshot?.nodes?.[nodeId];
    return await convergeFailed(entry, inst, nodeId, node && node.type !== 'end' ? node.name : nodeId, run.error || '节点执行失败');
  }
  return idle;
}

/* ---------------- 派发（dispatchEntry 流程分支） ---------------- */

/** 失败实例续跑（Q3 已决 A）：不重建实例——failed node_run 重置 pending（清 error/任务号），
 *  实例回 running，context/已成功节点结论保留；attempt 由既有重试入口 +1（幂等键前缀必为新键，HD-BUG-008）。 */
async function resumeFailedInstance(entry: WorkflowQueueRow, inst: InstanceRow): Promise<AdvanceResult> {
  const won = await exec(
    "UPDATE workflow_instance SET status = 'running', error = NULL, finished_at = NULL, updated_at = NOW() WHERE id = $1 AND status = 'failed'",
    [Number(inst.id)]);
  if (!won) return { action: 'idle', entryId: Number(entry.id) }; // 并发已续跑/已终态（幂等）
  const nodeId = inst.current_node_id;
  if (nodeId) {
    const run = await currentNodeRun(Number(inst.id), nodeId);
    if (run && run.status === 'failed') {
      // REQ-2026-1741 D 组（设计 §5.1/R1-6）：失败续跑重置节点 retry_count+1——重试率数据源
      //（不用队列条目 attempt：取消重入队也会 +1，会污染口径）
      await exec(
        "UPDATE workflow_node_run SET status = 'pending', error = NULL, team_task_id = NULL, agent_task_id = NULL, " +
        'result_text = NULL, conclusion = NULL, started_at = NULL, finished_at = NULL, retry_count = retry_count + 1, updated_at = NOW() ' +
        "WHERE id = $1 AND status = 'failed'",
        [Number(run.id)]);
    }
  }
  await addRequirementEvent(Number(inst.requirement_id), 'workflow_started', null,
    `流程实例 #${inst.id} 从失败节点续跑（第 ${Number(entry.attempt)} 次尝试，已成功节点结论保留）`, {
      instanceId: Number(inst.id), resumed: true, nodeId, attempt: Number(entry.attempt), queueEntryId: Number(entry.id),
    });
  const fresh = await requireInstance(Number(inst.id));
  if (!nodeId) return { action: 'idle', entryId: Number(entry.id) };
  if (isDraining()) return { action: 'dispatched', entryId: Number(entry.id), requirementId: Number(inst.requirement_id) };
  return await enterNode(entry, fresh, nodeId);
}

/** REQ-2026-1741 A2（设计 §2.2）：引擎按 graph_snapshot.graphVersion 分派执行器。
 *  v1 = 主设计四节点（+ B 组 condition，另节点落地）；未知版本 → 实例 failed「不支持的流程定义版本」，
 *  不静默乱跑（BFF 回滚到不认识该版本的旧代码时新版本实例落入此分支，升级后可经重试续跑）。 */
const SUPPORTED_GRAPH_VERSION = 1;
function graphVersionOf(graph: WorkflowGraph | null | undefined): number {
  const v = graph?.graphVersion;
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 ? v : 1;
}

/** REQ-2026-1741 A2b（设计 §2.2）：复用入队时创建的 queued 实例置 running 并执行首节点——不再读定义表
 *  （快照隔离：入队后定义编辑/停用不影响已入队条目）。requirement_execution 行仍派发时写（Q8）；
 *  未知 graphVersion → 实例 failed；首节点目标硬校验按快照（§5.2 规则 5）。守卫 UPDATE 仲裁并发（恰一方胜出）。 */
async function startQueuedInstance(entry: WorkflowQueueRow, inst: InstanceRow): Promise<AdvanceResult> {
  const graph = inst.graph_snapshot;
  const startNodeId = inst.current_node_id ?? graph?.start ?? '';
  const startNode = startNodeId ? graph?.nodes?.[startNodeId] : undefined;
  if (!startNode) {
    return await convergeFailed(entry, inst, startNodeId, startNodeId, '流程定义图无效：起点节点不存在');
  }
  const nodeName = startNode.type === 'end' ? '结束' : startNode.name;
  if (graphVersionOf(graph) !== SUPPORTED_GRAPH_VERSION) {
    return await convergeFailed(entry, inst, startNodeId, nodeName, '不支持的流程定义版本');
  }
  // 派发时硬校验首节点目标（按快照，不读定义表；后续节点在执行时各自硬校验）
  if (startNode.type === 'agent_team') {
    const team = await queryOne<{ team_id: string }>(
      'SELECT team_id FROM project_agent_team WHERE project_id = $1 AND team_id = $2 ORDER BY id LIMIT 1',
      [Number(entry.project_id), startNode.teamId]);
    if (!team) throw new AdapterError(`流程首节点团队 ${startNode.teamId} 未导入本项目：请先在「Agent 管理」导入该团队`);
  } else if (startNode.type === 'agent_solo') {
    await resolveAgent(Number(entry.project_id), startNode.agentId, undefined, { allowWorkspaceAgent: true }); // E1/E2 门禁（422；单兵节点含工作空间内未加入团队的智能体）
  }
  const won = await exec(
    "UPDATE workflow_instance SET status = 'running', updated_at = NOW() WHERE id = $1 AND status = 'queued'",
    [Number(inst.id)]);
  if (!won) {
    // 并发已推进（另一派发/对账胜出）：重读按届时状态幂等处理
    const fresh = await loadInstance(Number(inst.id));
    if (fresh && fresh.status === 'failed') return await resumeFailedInstance(entry, fresh);
    return { action: 'idle', entryId: Number(entry.id) };
  }
  const instanceId = Number(inst.id);
  const defName = (await definitionNameOf(Number(inst.definition_id))) ?? '流程编排';
  // Q8 已决 A：一实例一行执行历史（channel=workflow，task_id=实例 id 文本；与 legacy 新建路径同 SQL）
  await exec(
    "INSERT INTO requirement_execution (requirement_id, project_id, channel, task_id, team_name, attempt, sent_at, outcome, workflow_instance_id) " +
    "VALUES ($1,$2,'workflow',$3,$4,$5,NOW(),'running',$6) ON CONFLICT ON CONSTRAINT uniq_req_exec DO NOTHING",
    [Number(entry.requirement_id), Number(entry.project_id), String(instanceId), defName, Number(entry.attempt), instanceId]);
  await addRequirementEvent(Number(entry.requirement_id), 'workflow_started', null,
    `流程「${defName}」已启动（实例 #${instanceId}，版本 v${inst.definition_version}）`, {
      instanceId, definitionId: Number(inst.definition_id), definitionVersion: Number(inst.definition_version),
      queueEntryId: Number(entry.id), startNodeId: graph.start, attempt: Number(entry.attempt),
    });
  const fresh = await requireInstance(instanceId);
  const result = await enterNode(entry, fresh, startNodeId);
  return result.action === 'idle'
    ? { action: 'dispatched', entryId: Number(entry.id), requirementId: Number(entry.requirement_id) }
    : result;
}

/** 流程条目派发入口（claimHead 之后调用）。REQ-2026-1741 A2b（设计 §2.2）：实例与快照改入队时创建（queued），
 *  派发复用 queued 实例置 running 并执行首节点（不再读定义表）；活跃实例幂等早退；failed 实例续跑；
 *  completed/aborted 历史实例 → 新建实例（cancelled 重入队语义）；升级前无 queued 实例的条目走 legacy 新建路径。 */
export async function dispatchWorkflowEntry(entry: WorkflowQueueRow): Promise<AdvanceResult> {
  assertNotDraining();
  if (entry.workflow_instance_id != null) {
    const existing = await loadInstance(Number(entry.workflow_instance_id));
    if (existing) {
      if (existing.status === 'running' || existing.status === 'waiting_human') {
        return { action: 'idle', entryId: Number(entry.id) }; // 幂等：实例已在途
      }
      if (existing.status === 'queued') return await startQueuedInstance(entry, existing); // A2b：复用入队快照
      if (existing.status === 'failed') return await resumeFailedInstance(entry, existing);
      // completed/aborted → 落到下方新建实例
    }
  }
  const defId = entry.workflow_definition_id != null ? Number(entry.workflow_definition_id) : null;
  if (!defId) throw new AdapterError('流程条目缺少流程定义，无法派发');
  const def = await queryOne<{ id: number; name: string; enabled: boolean; version: number; graph: WorkflowGraph }>(
    'SELECT id, name, enabled, version, graph FROM workflow_definition WHERE id = $1', [defId]);
  if (!def) throw new AdapterError('流程定义不存在或已被删除，无法派发');
  if (!def.enabled) throw new AdapterError('流程已停用，不能下发：请先启用该流程或改选其它流程');
  const graph = def.graph;
  // A2：未知 graphVersion → 拒绝派发（legacy 新建路径；queued 路径在 startQueuedInstance 内置实例 failed）
  if (graphVersionOf(graph) !== SUPPORTED_GRAPH_VERSION) throw new AdapterError('不支持的流程定义版本：请升级后重试');
  const startNode = graph?.nodes?.[graph.start];
  if (!startNode) throw new AdapterError('流程定义图无效：起点节点不存在');
  // 派发时硬校验首节点目标（§5.2 规则 5；后续节点在执行时各自硬校验）
  if (startNode.type === 'agent_team') {
    const team = await queryOne<{ team_id: string }>(
      'SELECT team_id FROM project_agent_team WHERE project_id = $1 AND team_id = $2 ORDER BY id LIMIT 1',
      [Number(entry.project_id), startNode.teamId]);
    if (!team) throw new AdapterError(`流程首节点团队 ${startNode.teamId} 未导入本项目：请先在「Agent 管理」导入该团队`);
  } else if (startNode.type === 'agent_solo') {
    await resolveAgent(Number(entry.project_id), startNode.agentId, undefined, { allowWorkspaceAgent: true }); // E1/E2 门禁（422；单兵节点含工作空间内未加入团队的智能体）
  }
  let row: { id: number } | undefined;
  try {
    row = await queryOne<{ id: number }>(
      "INSERT INTO workflow_instance (project_id, requirement_id, queue_entry_id, definition_id, definition_version, graph_snapshot, status, current_node_id, context) " +
      "VALUES ($1,$2,$3,$4,$5,$6::jsonb,'running',$7,'{}'::jsonb) RETURNING id",
      [Number(entry.project_id), Number(entry.requirement_id), Number(entry.id), defId,
        Number(def.version), JSON.stringify(graph), graph.start]);
  } catch (e) {
    // 并发兜底：uniq_wf_instance_active_req 部分唯一索引（一需求至多一个活跃实例）
    if ((e as { code?: string }).code === '23505') {
      throw new AdapterError('该需求已有进行中的流程实例，请等待完成或先中止后再派发');
    }
    throw e;
  }
  const instanceId = Number(row!.id);
  await exec('UPDATE requirement_queue SET workflow_instance_id = $1, updated_at = NOW() WHERE id = $2',
    [instanceId, Number(entry.id)]);
  // Q8 已决 A：一实例一行执行历史（channel=workflow，task_id=实例 id 文本；节点级明细在实例面板）
  await exec(
    "INSERT INTO requirement_execution (requirement_id, project_id, channel, task_id, team_name, attempt, sent_at, outcome, workflow_instance_id) " +
    "VALUES ($1,$2,'workflow',$3,$4,$5,NOW(),'running',$6) ON CONFLICT ON CONSTRAINT uniq_req_exec DO NOTHING",
    [Number(entry.requirement_id), Number(entry.project_id), String(instanceId), def.name, Number(entry.attempt), instanceId]);
  await addRequirementEvent(Number(entry.requirement_id), 'workflow_started', null,
    `流程「${def.name}」已启动（实例 #${instanceId}，版本 v${def.version}）`, {
      instanceId, definitionId: defId, definitionVersion: Number(def.version),
      queueEntryId: Number(entry.id), startNodeId: graph.start, attempt: Number(entry.attempt),
    });
  const inst = await requireInstance(instanceId);
  const result = await enterNode(entry, inst, graph.start);
  // 首节点即 end 的平凡图：enterNode 已收敛 finished；其余按执行器结果透传
  return result.action === 'idle'
    ? { action: 'dispatched', entryId: Number(entry.id), requirementId: Number(entry.requirement_id) }
    : result;
}

/* ---------------- 人工决策（§8.2，developer+ 门禁在路由） ---------------- */

/** 决策：守卫 UPDATE 先到先得（与超期兜底/并发决策竞态仲裁）；成功立即推进（不等 30s 轮询）。
 *  暂停中照常可决策（Q5）；推进到 agent 节点时检查暂停态（暂停中节点保持 pending 等待恢复）。 */
export async function decideWorkflowInstance(
  instanceId: number, user: WorkflowOperator, body: { option: string; comment?: string },
): Promise<WorkflowInstanceDetail> {
  assertNotDraining();
  const inst = await requireInstance(instanceId);
  if (inst.status !== 'waiting_human') throw new AdapterError('流程当前不在等待人工决策状态');
  const nodeId = inst.current_node_id;
  const node = nodeId ? inst.graph_snapshot?.nodes?.[nodeId] : undefined;
  if (!node || node.type !== 'human_decision' || !nodeId) throw new AdapterError('当前节点不是人工决策节点');
  const run = await currentNodeRun(instanceId, nodeId);
  if (!run || run.status !== 'waiting_human') throw new AdapterError('决策节点状态已变化，请刷新后重试');
  const option = node.options.find(o => o.key === body.option);
  if (!option) throw new AdapterError(`非法决策选项「${body.option}」：请从流程定义的选项中选择`);
  // 决策人鉴权（设计 §3.3；路由层 developer+ 门禁之外的内层规则）：节点指定了决策人时，仅指定人员/指定角色可决策，
  // 系统管理员与产线管理员（含产线负责人）兜底；未指定则维持「开发者及以上均可」。零写入前拒绝（422）
  const systemAdmin = user.role === 'admin';
  const projectRole = systemAdmin ? 'manager' : await resolveProjectRole(user.id, Number(inst.project_id));
  if (!canDecideWorkflowNode(node, { userId: user.id, systemAdmin, projectRole })) {
    throw new AdapterError(`你不是决策节点「${node.name}」的指定决策人：该节点仅限指定的人员或角色决策（产线管理员与系统管理员可代为处理）`);
  }
  const decision: WorkflowDecisionRecord = {
    option: option.key, label: option.label, comment: body.comment?.trim() || null,
    by: user.id, byName: user.displayName || user.username, at: new Date().toISOString(),
    kind: 'human', // REQ-2026-1741 §6：人工决策类别（指标人工介入率/平均等待时长按 kind='human' 分组）
  };
  const won = await exec(
    "UPDATE workflow_node_run SET status = 'success', decision = $1::jsonb, finished_at = NOW(), updated_at = NOW() " +
    "WHERE id = $2 AND instance_id = $3 AND node_id = $4 AND status = 'waiting_human'",
    [JSON.stringify(decision), Number(run.id), instanceId, nodeId]);
  if (!won) throw new AdapterError('该决策已被处理（可能刚被他人决策或超期兜底），请刷新');
  await patchContext(inst, nodeId, { decision, finishedAt: decision.at });
  const instWon = await exec(
    "UPDATE workflow_instance SET status = 'running', updated_at = NOW() WHERE id = $1 AND status = 'waiting_human' AND current_node_id = $2",
    [instanceId, nodeId]);
  if (!instWon) throw new AdapterError('流程状态已变化（可能刚被中止），请刷新');
  await addRequirementEvent(Number(inst.requirement_id), 'workflow_decided', null,
    `人工决策：「${node.title}」→ ${option.label}${decision.comment ? `（备注：${decision.comment}）` : ''}`, {
      instanceId, nodeId, option: option.key, label: option.label, comment: decision.comment,
      by: user.id, byName: decision.byName, queueEntryId: inst.queue_entry_id != null ? Number(inst.queue_entry_id) : null,
    });
  // 成功立即推进（与依赖分析完成触发 advanceProject 同款；暂停中下一 agent 节点保持 pending）
  const entry = inst.queue_entry_id != null ? await loadEntry(Number(inst.queue_entry_id)) : undefined;
  if (entry && !isDraining()) {
    const fresh = await requireInstance(instanceId);
    await advanceNext(entry, fresh, nodeId).catch(() => undefined);
  }
  return await getWorkflowInstanceDetail(instanceId);
}

/* ---------------- 中止（§8.2，manager 门禁在路由） ---------------- */

/** 中止：取消在途团队任务（复用既有取消链路）/ 中断单兵任务 → 实例 aborted → 条目 cancelled。
 *  需求状态不变（§6.5）；上游取消失败 best-effort 留痕不阻塞中止（逃生出口语义）。 */
export async function abortWorkflowInstance(
  instanceId: number, user: WorkflowOperator, body: { reason?: string },
): Promise<WorkflowInstanceDetail> {
  const inst = await requireInstance(instanceId);
  // REQ-2026-1741 A2b：queued（入队未派发）亦可中止——无在途任务，走 abortQueuedInstance
  if (inst.status === 'queued') {
    const reason = body.reason?.trim() || `用户 ${user.displayName || user.username} 中止流程`;
    const won = await abortQueuedInstance(inst, reason, user);
    if (!won) throw new AdapterError('该流程实例已终态，无需中止');
    return await getWorkflowInstanceDetail(instanceId);
  }
  if (inst.status !== 'running' && inst.status !== 'waiting_human') {
    throw new AdapterError('该流程实例已终态，无需中止');
  }
  const reason = body.reason?.trim() || `用户 ${user.displayName || user.username} 中止流程`;
  let cancelFailed: string | null = null;
  const run = await currentNodeRun(instanceId, inst.current_node_id);
  if (run?.node_type === 'agent_team' && run.team_task_id && run.status === 'running') {
    try {
      const ctx = await resolveBoundTaskContext(Number(inst.project_id), Number(inst.requirement_id), { taskId: run.team_task_id });
      await cancelTeamTask({ baseUrl: ctx.taskApiBase, accessToken: ctx.team.accessToken, taskId: run.team_task_id, reason });
    } catch (e) {
      cancelFailed = (e as Error).message || '取消团队任务失败';
    }
  } else if (run?.node_type === 'agent_solo' && run.agent_task_id != null && run.status === 'running') {
    // 单兵中断语义（recoverStaleTasks 同款）：标 error；在途 AG-UI 调用由 drain/守护自然收尾
    await exec(
      "UPDATE agent_task SET status = 'error', error = $1, updated_at = NOW() WHERE id = $2 AND status = 'running'",
      ['流程中止，任务中断', Number(run.agent_task_id)]).catch(() => undefined);
  }
  const won = await convergeAborted(inst, reason, user, cancelFailed ? { cancelFailed } : {});
  if (!won) throw new AdapterError('该流程实例已终态，无需中止');
  return await getWorkflowInstanceDetail(instanceId);
}

/** 需求取消联动挂点（transition → cancelled）：活跃流程实例 → aborted；无活跃实例返回 false（零副作用）。
 *  REQ-2026-1741 A2b（设计 §2.2）：活跃实例含 queued（入队未派发）→ abortQueuedInstance（条目 pending/sent → cancelled）。 */
export async function abortActiveWorkflowForRequirement(requirementId: number, reason?: string): Promise<boolean> {
  const inst = await queryOne<InstanceRow>(
    SELECT_INSTANCE + " WHERE requirement_id = $1 AND status IN ('queued','running','waiting_human')", [requirementId]);
  if (!inst) return false;
  const r = reason || '需求已取消，流程实例联动中止';
  if (inst.status === 'queued') return await abortQueuedInstance(inst, r, null, { source: 'requirement-cancelled' });
  return await convergeAborted(inst, r, null, { source: 'requirement-cancelled' });
}