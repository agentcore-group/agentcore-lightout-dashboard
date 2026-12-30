// REQ-2026-1741 C 组 · 跨项目「待决策」收件箱（唯一契约：docs/design/2026-12-25-workflow-mvp-improvements.md §4.2）。
//
// GET /api/workflow-decisions/pending（登录即可）：跨项目聚合当前用户可决策（该项目 developer 及以上，主设计 Q1 决议）
//   的 waiting_human 节点运行；GET /api/workflow-decisions/pending-count 徽标计数与列表同源（同一 FROM/WHERE）。
// 权限过滤与 listVisibleProjects 同源（不造第二套可见性逻辑）：可见项目中 myRole 为 developer/line_admin/manager/admin
//   者入选，viewer 排除；无任何可决策项目 → 空列表/计数 0。
// stage 派生单一出口 = workflow-escalation-service decisionStageSql（收件箱/徽标/指标统一推导）；
//   排序 = 阶段严重度降序 + 等待时长降序（waitingSince 升序）。
// 默认责任人 = 需求创建人 requirement.owner（零 schema 改动，R1-5）；不限制其他有权限者决策。
// detailPath = 需求详情规范深链（与 views-queue.js wfJumpToDecision 同格式：/projects/<pid>/requirements/<code>），
//   决策入口保持唯一（MVP 不做行内决策）。DTO 不含任何凭证。
// 决策人（设计 docs/design/2026-12-26-workflow-decision-assignee.md §3.5）：列表与计数均按「当前用户能否决策该节点」过滤
//   （canDecideWorkflowNode，与引擎 decide 鉴权同源）——节点未指定决策人时口径不变（开发者及以上全部可见）；
//   指定后仅指定人员/指定角色可见，产线管理员与系统管理员（兜底）仍可见全部。计数 ≡ 过滤后列表长度。

import { query, queryOne } from '../db/pool';
import { listVisibleProjects, type EffectiveProjectRole } from './project-service';
import { decisionStageSql, decisionStageSeveritySql, type DecisionStage } from './workflow-escalation-service';
import type { WorkflowGraph } from './workflow-definition-service';
import type { WorkflowContext } from './workflow-engine';
import {
  canDecideWorkflowNode, decisionAssigneeOf, DECISION_ASSIGNEE_ROLE_LABEL, type DecisionAssigneeContext,
} from './workflow-decision-assignee';

export interface PendingDecisionDto {
  instanceId: number;
  projectId: number;
  projectName: string;
  requirementId: number;
  requirementCode: string;
  requirementTitle: string;
  /** 默认责任人（需求创建人 requirement.owner；提示谁应优先处理，不限制其他有权限者决策） */
  owner: string;
  nodeId: string;
  nodeName: string;
  waitingSince: string;
  stage: DecisionStage;
  /** 上游结论摘要（showConclusionOf 所指节点 conclusion.conclusion 拼接；无产出 → null） */
  conclusionSummary: string | null;
  /** 需求详情决策卡片规范深链 */
  detailPath: string;
  /** 决策人（additive）：节点未指定决策人 → null；指定后返回角色与人员（人员姓名取自 app_user，查不到以「用户 #id」占位） */
  assignee: { roles: string[]; users: Array<{ userId: number; name: string }> } | null;
}

interface PendingRow {
  instance_id: number;
  project_id: number;
  project_name: string;
  requirement_id: number;
  requirement_code: string;
  requirement_title: string;
  owner: string;
  node_id: string;
  node_name: string | null;
  waiting_since: string;
  stage: DecisionStage;
  context: WorkflowContext | null;
  graph_snapshot: WorkflowGraph | null;
}

/** 当前用户可决策产线的有效角色表（listVisibleProjects 同源可见性，不造第二套逻辑）：
 *  projectId → myRole（viewer 排除；admin 的 myRole='admin' 按 manager 处理，兜底档） */
async function decidableProjectRoles(user: { id: number; role: string }): Promise<Map<number, EffectiveProjectRole>> {
  const projects = await listVisibleProjects(user);
  const map = new Map<number, EffectiveProjectRole>();
  for (const p of projects) {
    if (p.myRole === 'viewer') continue;
    map.set(Number(p.id), (p.myRole === 'admin' ? 'manager' : p.myRole) as EffectiveProjectRole);
  }
  return map;
}

/** 决策人判定上下文（canDecideWorkflowNode 入参；与引擎 decide 鉴权同口径） */
function decisionCtxOf(
  user: { id: number; role: string }, roles: Map<number, EffectiveProjectRole>, projectId: unknown,
): DecisionAssigneeContext {
  return {
    userId: user.id,
    systemAdmin: user.role === 'admin',
    projectRole: roles.get(Number(projectId)) ?? null,
  };
}

/* 列表与计数共用的 FROM/WHERE（同源契约：两查询除 SELECT 外逐字一致；计数 ≡ 过滤后列表长度） */
const PENDING_FROM = ' FROM workflow_node_run nr'
  + ' JOIN workflow_instance i ON i.id = nr.instance_id'
  + ' JOIN requirement r ON r.id = i.requirement_id'
  + ' JOIN project p ON p.id = i.project_id';
const PENDING_WHERE = " WHERE i.status = 'waiting_human' AND nr.status = 'waiting_human'"
  + ' AND nr.node_id = i.current_node_id'
  + ' AND i.project_id = ANY($1::bigint[])';

/** 结论摘要：showConclusionOf 所指上游节点 conclusion.conclusion 按定义顺序拼接（≤200 字，超限截断注记） */
function conclusionSummaryOf(graph: WorkflowGraph | null, context: WorkflowContext | null, nodeId: string): string | null {
  const node = graph?.nodes?.[nodeId];
  if (!node || node.type !== 'human_decision') return null;
  const parts: string[] = [];
  for (const ref of node.showConclusionOf ?? []) {
    const text = (context?.nodes?.[ref]?.conclusion?.conclusion ?? '').trim();
    if (text) parts.push(text);
  }
  if (!parts.length) return null;
  const joined = parts.join('；');
  return joined.length > 200 ? joined.slice(0, 197) + '…（已截断）' : joined;
}

/** 可见条目中指定决策人的姓名表（userId → 姓名）：一次点查；查不到/查询失败的以「用户 #id」占位，不造名 */
async function assigneeUserNames(rows: PendingRow[]): Promise<Map<number, string>> {
  const names = new Map<number, string>();
  const ids = [...new Set(rows
    .map(row => decisionAssigneeOf(row.graph_snapshot?.nodes?.[row.node_id])?.userIds ?? [])
    .flat())];
  if (!ids.length) return names;
  const users = await query<{ id: number; display_name: string | null; username: string }>(
    'SELECT id, display_name, username FROM app_user WHERE id = ANY($1::bigint[])', [ids]).catch(() => []);
  for (const u of users) names.set(Number(u.id), String(u.display_name || u.username || ''));
  return names;
}

function rowToDto(row: PendingRow, names: Map<number, string>): PendingDecisionDto {
  const projectId = Number(row.project_id);
  const node = row.graph_snapshot?.nodes?.[row.node_id];
  const assignee = node && node.type === 'human_decision' ? decisionAssigneeOf(node) : null;
  return {
    instanceId: Number(row.instance_id),
    projectId,
    projectName: row.project_name,
    requirementId: Number(row.requirement_id),
    requirementCode: row.requirement_code,
    requirementTitle: row.requirement_title,
    owner: row.owner ?? '',
    nodeId: row.node_id,
    nodeName: row.node_name ?? row.node_id,
    waitingSince: new Date(row.waiting_since).toISOString(),
    stage: row.stage,
    conclusionSummary: conclusionSummaryOf(row.graph_snapshot, row.context, row.node_id),
    detailPath: `/projects/${projectId}/requirements/${row.requirement_code}`,
    assignee: assignee
      ? {
        roles: (assignee.roles ?? []).map(r => DECISION_ASSIGNEE_ROLE_LABEL[r]),
        users: (assignee.userIds ?? []).map(userId => ({ userId, name: names.get(userId) || ('用户 #' + userId) })),
      }
      : null,
  };
}

/** 待决策列表（登录即可）：当前用户可决策的 waiting_human 节点运行（可决策 = 该项目 developer 及以上 ∩ 决策人规则）；
 *  严重度 + 等待时长降序 */
export async function listPendingDecisions(user: { id: number; role: string }): Promise<PendingDecisionDto[]> {
  const roles = await decidableProjectRoles(user);
  const ids = [...roles.keys()];
  if (!ids.length) return [];
  const rows = await query<PendingRow>(
    'SELECT i.id AS instance_id, i.project_id, p.name AS project_name, i.requirement_id,'
    + ' r.code AS requirement_code, r.title AS requirement_title, r.owner, nr.node_id,'
    + " i.graph_snapshot->'nodes'->nr.node_id->>'name' AS node_name, nr.started_at AS waiting_since, "
    + decisionStageSql() + ' AS stage, i.context, i.graph_snapshot'
    + PENDING_FROM + PENDING_WHERE
    + ' ORDER BY ' + decisionStageSeveritySql() + ' DESC, nr.started_at ASC',
    [ids]);
  const visible = rows.filter(row => canDecideWorkflowNode(
    row.graph_snapshot?.nodes?.[row.node_id], decisionCtxOf(user, roles, row.project_id)));
  const names = await assigneeUserNames(visible);
  return visible.map(row => rowToDto(row, names));
}

/** 徽标计数（与列表同源：同一可决策项目集 + 同一 FROM/WHERE + 同一决策人过滤；计数 ≡ 列表长度）。
 *  轻量列：只取决策人判定所需的节点 assignee（不取 context/graph 全文）。
 *  REQ-2026-1782（设计 §2.5，additive）：可选 projectId——传入时与可决策产线集合取交集，
 *  该产线不在可决策集合内直接返回 0（不查询）；不传时取全集，行为逐字不变；SQL 不改。 */
export async function countPendingDecisions(user: { id: number; role: string }, projectId?: number): Promise<number> {
  const roles = await decidableProjectRoles(user);
  // 传入 projectId 时与可决策集合取交集（不在集合 → 空 ids → 下方短路返回 0，不发起查询）
  const ids = projectId != null
    ? (roles.has(projectId) ? [projectId] : [])
    : [...roles.keys()];
  if (!ids.length) return 0;
  const rows = await query<{ project_id: number; node_id: string; assignee: unknown }>(
    "SELECT i.project_id, nr.node_id, i.graph_snapshot->'nodes'->nr.node_id->'assignee' AS assignee"
    + PENDING_FROM + PENDING_WHERE, [ids]);
  return rows.filter(row => canDecideWorkflowNode(
    { assignee: row.assignee }, decisionCtxOf(user, roles, row.project_id))).length;
}

/** 需求创建人（requirement.owner）：decide 端点响应 additive owner 键的数据源（默认责任人，R1-5） */
export async function getRequirementOwnerName(requirementId: number): Promise<string> {
  const row = await queryOne<{ owner: string }>('SELECT owner FROM requirement WHERE id = $1', [requirementId]);
  return row?.owner ?? '';
}