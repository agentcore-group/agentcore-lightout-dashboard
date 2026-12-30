// REQ-2026-1733 流程编排路由（唯一契约：docs/design/2026-12-25-workflow-orchestration.md §8.1/§8.2/§10）。
// 权限矩阵（§10，Q1 已决）：定义 CRUD/启停 = manager；decide = developer+（manager/line_admin/developer）；
// abort = manager；查看 = viewer。全部 requireProjectRole 项目级守卫（REQ-2026-1727 line_admin 自动跟随）；
// 未授权 4xx 且零编排事件（守卫先于一切写操作；id 路由先只读加载取 projectId，hotspot getPlan 先例）。
// 响应包络：成功 {ok:true,...}、失败 {ok:false,detail}（全局 handler：ZodError→400 / AuthError→401 /
// AdapterError→422 / statusCode 4xx 透传）；DTO 不含任何凭证。

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requestUser, requireProjectRole } from '../auth-context';
import {
  cloneWorkflowDefinition, createWorkflowDefinition, deleteWorkflowDefinition, getWorkflowDefinition,
  listWorkflowDefinitions, updateWorkflowDefinition,
} from '../services/workflow-definition-service';
import {
  abortWorkflowInstance, decideWorkflowInstance, getWorkflowInstanceDetail, listWorkflowInstances,
} from '../services/workflow-engine';
// REQ-2026-1741 C/D 组（设计 §4.2/§5.2/§7）：跨项目待决策收件箱 + 徽标计数 + 项目流程指标
import { countPendingDecisions, getRequirementOwnerName, listPendingDecisions } from '../services/workflow-inbox-service';
import { getWorkflowMetrics } from '../services/workflow-metrics-service';
// 需求分流规则（流程编排「分流规则」子页）
import {
  applyRoutingRulesToPending, createRoutingRule, deleteRoutingRule, getRoutingRule, listRoutingRules,
  previewRoutingRule, updateRoutingRule,
} from '../services/requirement-routing-service';
// 单兵节点候选智能体（流程编辑器下拉数据源）
import { listWorkflowSoloAgents, refreshWorkflowSoloAgents } from '../services/workflow-solo-agent-service';

const projectIdParam = z.object({ projectId: z.coerce.number().int().positive() });
const definitionIdParam = z.object({ id: z.coerce.number().int().positive() });
const instanceIdParam = z.object({ id: z.coerce.number().int().positive() });

const createBody = z.object({
  name: z.string().trim().min(1, '流程名称不能为空').max(128, '流程名称不能超过 128 字符'),
  description: z.string().max(2000, '流程描述不能超过 2000 字符').nullable().optional(),
  // graph 形状/语义校验在定义服务（workflowGraphSchema + assertWorkflowGraphSemantics，400 中文报错）
  graph: z.unknown(),
});
const updateBody = z.object({
  name: z.string().trim().min(1, '流程名称不能为空').max(128, '流程名称不能超过 128 字符').optional(),
  description: z.string().max(2000, '流程描述不能超过 2000 字符').nullable().optional(),
  graph: z.unknown().optional(),
  enabled: z.boolean().optional(),
});
const decideBody = z.object({
  option: z.string().trim().min(1, '决策选项不能为空').max(64),
  comment: z.string().max(2000, '决策备注不能超过 2000 字符').optional(),
});
const abortBody = z.object({ reason: z.string().max(500, '中止原因不能超过 500 字符').optional() });
const instanceListQuery = z.object({
  requirementId: z.coerce.number().int().positive().optional(),
  active: z.enum(['true', 'false']).optional(),
});
// REQ-2026-1741 D 组（设计 §5.1/§9 Q5 已决）：指标窗口 30 天滚动，上限 90 天（不做全量口径）
const metricsQuery = z.object({
  days: z.coerce.number().int('days 须为整数').min(1, 'days 须 ≥ 1').max(90, '指标窗口上限 90 天').optional().default(30),
});
// REQ-2026-1782（设计 §2.5，additive）：待决策徽标计数可选 projectId（正整数）按产线过滤；
// 不传时行为逐字不变（z.object 默认剥离无关键，旧调用方零变化）
const pendingCountQuery = z.object({
  projectId: z.coerce.number().int().positive().optional(),
});

export default async function workflowRoutes(app: FastifyInstance): Promise<void> {

  /* ---------------- §8.1 定义管理 ---------------- */

  app.get('/api/projects/:projectId/workflow-definitions', async req => {
    const user = requestUser(req);
    const { projectId } = projectIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'viewer');
    return { ok: true, items: await listWorkflowDefinitions(projectId) };
  });

  // REQ-2026-1741（联调缺口修复，additive）：单定义读取（viewer 档，含 graph 全文）。
  // 一期列表 DTO 不含 graph 全文（§8.1 冻结），编辑器编辑预填因此缺数据源（打开即骨架、保存会覆盖原图）；
  // 本端点为编辑器预填唯一数据源，getWorkflowDefinition 服务层一期已存在（toDto含graph），仅路由未登记。
  app.get('/api/workflow-definitions/:id', async req => {
    const user = requestUser(req);
    const { id } = definitionIdParam.parse(req.params);
    const def = await getWorkflowDefinition(id); // 只读加载取 projectId（守卫前零写操作，PUT 同款）
    await requireProjectRole(user, def.projectId, 'viewer');
    return { ok: true, definition: def };
  });

  app.post('/api/projects/:projectId/workflow-definitions', async (req, reply) => {
    const user = requestUser(req);
    const { projectId } = projectIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'manager');
    const body = createBody.parse(req.body ?? {});
    const r = await createWorkflowDefinition(projectId, body, { id: user.id });
    return reply.code(201).send({ ok: true, definition: r.definition, warnings: r.warnings });
  });

  // 克隆流程定义（manager，与新建同档）：同一产线内以「原名_Cloned」新建一条，图原样复制（版本从 1 起、启用）；
  // 同名已存在 → 422（引导改名或删除既有克隆体）；响应包络与新建一致（201 + definition + warnings）
  app.post('/api/workflow-definitions/:id/clone', async (req, reply) => {
    const user = requestUser(req);
    const { id } = definitionIdParam.parse(req.params);
    const def = await getWorkflowDefinition(id); // 只读加载取 projectId（守卫前零写操作）
    await requireProjectRole(user, def.projectId, 'manager');
    const r = await cloneWorkflowDefinition(id, { id: user.id });
    return reply.code(201).send({ ok: true, definition: r.definition, warnings: r.warnings });
  });

  /* ---------------- 需求分流规则（设计 docs/design/2026-12-26-requirement-routing-rules.md §6） ---------------- */

  // 列表（viewer 档，按匹配顺序）
  app.get('/api/projects/:projectId/routing-rules', async req => {
    const user = requestUser(req);
    const { projectId } = projectIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'viewer');
    return { ok: true, items: await listRoutingRules(projectId) };
  });

  // 新建（manager，与流程定义同档）：201 + 规则 DTO
  app.post('/api/projects/:projectId/routing-rules', async (req, reply) => {
    const user = requestUser(req);
    const { projectId } = projectIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'manager');
    return reply.code(201).send({ ok: true, rule: await createRoutingRule(projectId, req.body ?? {}, { id: user.id }) });
  });

  // 试算（viewer 档，只读）：以草稿条件检查本产线当前待评审需求，返回命中数量与前 10 条样例
  app.post('/api/projects/:projectId/routing-rules/preview', async req => {
    const user = requestUser(req);
    const { projectId } = projectIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'viewer');
    return { ok: true, ...(await previewRoutingRule(projectId, req.body ?? {})) };
  });

  // 补跑（manager）：对本产线当前待评审需求执行一次分流（只派发命中规则的需求）
  app.post('/api/projects/:projectId/routing-rules/apply', async req => {
    const user = requestUser(req);
    const { projectId } = projectIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'manager');
    return { ok: true, ...(await applyRoutingRulesToPending(projectId)) };
  });

  // 修改 / 删除（按规则 id；门禁取规则所属产线）
  app.put('/api/routing-rules/:id', async req => {
    const user = requestUser(req);
    const { id } = definitionIdParam.parse(req.params);
    const rule = await getRoutingRule(id);
    await requireProjectRole(user, rule.projectId, 'manager');
    return { ok: true, rule: await updateRoutingRule(id, req.body ?? {}) };
  });

  app.delete('/api/routing-rules/:id', async req => {
    const user = requestUser(req);
    const { id } = definitionIdParam.parse(req.params);
    const rule = await getRoutingRule(id);
    await requireProjectRole(user, rule.projectId, 'manager');
    await deleteRoutingRule(id);
    return { ok: true };
  });

  app.put('/api/workflow-definitions/:id', async req => {
    const user = requestUser(req);
    const { id } = definitionIdParam.parse(req.params);
    const def = await getWorkflowDefinition(id); // 只读加载取 projectId（守卫前零写操作）
    await requireProjectRole(user, def.projectId, 'manager');
    const body = updateBody.parse(req.body ?? {});
    const r = await updateWorkflowDefinition(id, body);
    return { ok: true, definition: r.definition, warnings: r.warnings };
  });

  app.delete('/api/workflow-definitions/:id', async req => {
    const user = requestUser(req);
    const { id } = definitionIdParam.parse(req.params);
    const def = await getWorkflowDefinition(id);
    await requireProjectRole(user, def.projectId, 'manager');
    await deleteWorkflowDefinition(id);
    return { ok: true };
  });

  // 单兵节点候选智能体（流程编辑器「执行智能体」下拉数据源，viewer 档只读）：
  // 项目已导入团队所在工作空间内、未加入任何团队的智能体（同步快照 − 已导入团队成员 − 平台团队归属）。
  // 快照为空时自动按项目上下文同步一次；项目未导入团队 → available:false 引导态（HTTP 200，非错误）；
  // 凭证缺失/平台读取失败 → AdapterError 422（不产出可能混入团队成员的候选）。
  app.get('/api/projects/:projectId/workflow-solo-agents', async req => {
    const user = requestUser(req);
    const { projectId } = projectIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'viewer');
    return { ok: true, ...(await listWorkflowSoloAgents(projectId)) };
  });

  // 单兵节点候选刷新（流程编辑器「刷新」按钮，viewer 档——与候选读取及「立即同步」同档）：
  // 按项目上下文重新同步 AgentCore 快照后返回最新候选（响应形状同 GET 候选端点）；
  // 项目未导入团队 → available:false 引导态（不同步）；同步/凭证/平台读取失败 → AdapterError 422。
  app.post('/api/projects/:projectId/workflow-solo-agents/refresh', async req => {
    const user = requestUser(req);
    const { projectId } = projectIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'viewer');
    return { ok: true, ...(await refreshWorkflowSoloAgents(projectId)) };
  });

  /* ---------------- §8.2 实例与决策 ---------------- */

  app.get('/api/workflow-instances/:id', async req => {
    const user = requestUser(req);
    const { id } = instanceIdParam.parse(req.params);
    const detail = await getWorkflowInstanceDetail(id);
    await requireProjectRole(user, detail.instance.projectId, 'viewer');
    return { ok: true, instance: detail.instance, nodes: detail.nodes };
  });

  app.get('/api/projects/:projectId/workflow-instances', async req => {
    const user = requestUser(req);
    const { projectId } = projectIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'viewer');
    const q = instanceListQuery.parse(req.query ?? {});
    const items = await listWorkflowInstances(projectId, {
      requirementId: q.requirementId ?? null,
      active: q.active === undefined ? null : q.active === 'true',
    });
    return { ok: true, items };
  });

  // 人工决策（Q1 已决：developer+；守卫 UPDATE 先到先得，成功立即推进）
  app.post('/api/workflow-instances/:id/decide', async req => {
    const user = requestUser(req);
    const { id } = instanceIdParam.parse(req.params);
    const detail = await getWorkflowInstanceDetail(id);
    await requireProjectRole(user, detail.instance.projectId, 'developer');
    const body = decideBody.parse(req.body ?? {});
    const updated = await decideWorkflowInstance(id, user, body);
    // REQ-2026-1741 C 组（设计 §7 additive）：响应增 owner = 需求创建人（默认责任人，R1-5）
    return { ok: true, instance: updated.instance, nodes: updated.nodes, owner: await getRequirementOwnerName(updated.instance.requirementId) };
  });

  // 中止（Q1 已决：manager；非终态可中止；需求状态不变）
  app.post('/api/workflow-instances/:id/abort', async req => {
    const user = requestUser(req);
    const { id } = instanceIdParam.parse(req.params);
    const detail = await getWorkflowInstanceDetail(id);
    await requireProjectRole(user, detail.instance.projectId, 'manager');
    const body = abortBody.parse(req.body ?? {});
    const updated = await abortWorkflowInstance(id, user, body);
    return { ok: true, instance: updated.instance, nodes: updated.nodes };
  });

  /* ---------------- REQ-2026-1741 C/D 组 · 待决策收件箱 + 流程指标（设计 §4.2/§5.2/§7） ---------------- */

  // 跨项目「待决策」收件箱（登录即可；权限过滤与 listVisibleProjects 同源：该项目 developer 及以上可决策）
  app.get('/api/workflow-decisions/pending', async req => {
    const user = requestUser(req);
    return { ok: true, items: await listPendingDecisions(user) };
  });

  // 徽标计数（与列表同源：同一可决策项目集 + 同一 FROM/WHERE）
  // REQ-2026-1782（设计 §2.5，additive）：可选 projectId 按产线过滤；不传时行为逐字不变
  app.get('/api/workflow-decisions/pending-count', async req => {
    const user = requestUser(req);
    const { projectId } = pendingCountQuery.parse(req.query ?? {});
    return { ok: true, count: await countPendingDecisions(user, projectId) };
  });

  // 项目流程指标（viewer 档；窗口 days 缺省 30 上限 90，按实例 started_at 滚动；只读）
  app.get('/api/projects/:projectId/workflow-metrics', async req => {
    const user = requestUser(req);
    const { projectId } = projectIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'viewer');
    const { days } = metricsQuery.parse(req.query ?? {});
    const r = await getWorkflowMetrics(projectId, days);
    return { ok: true, window: r.window, metrics: r.metrics, samples: r.samples };
  });
}