import { query } from '../db/pool';
import { AdapterError } from '../domain/ports';
import { listWorkspaceTeamAgentIds, type AgentcoreAgent, type AgentcoreEndpoint } from '../adapters/agentcore';
import { requireProjectAgentCtx } from './agent-team-service';
import { getSnapshot, listProjectWorkspaceAgents, syncAgentcoreAgentsForProject } from './sync-service';

/**
 * 流程编排单兵节点候选智能体（流程编辑器「执行智能体」下拉数据源）。
 * 口径：项目已导入团队所在工作空间 × 实例同步快照内的智能体 − 已导入团队成员 − 平台团队归属成员
 * （ListTeams/GetTeam 只读）= 「未加入任何团队」的智能体。单兵节点只选这类智能体，不选团队内的成员。
 * 工作空间仍由已导入团队推导（HD-WS-004 不变）：未导入团队的项目无候选（引导态，非错误）。
 * 候选与派发门禁（requirement-service.resolveAgent allowWorkspaceAgent）同源于同步快照：
 * 快照里没有的智能体既不出现也不能派发；新出现的智能体经 refreshWorkflowSoloAgents（编辑器「刷新」）
 * 或「Agent 管理」的「立即同步」进入快照后才会出现。
 */

export interface WorkflowSoloAgentDto {
  agentId: string;
  name: string;
  /** 平台原始状态 */
  status: string;
  origin: string;
  workspaceId: string;
  region: string;
  /** 同步快照内存在就绪且带公网地址的服务端点（false = 派发时节点会失败，仅提示不禁止选择） */
  endpointReady: boolean;
}

export interface WorkflowSoloAgentsResult {
  /** false = 项目未导入团队（引导态，detail 说明原因） */
  available: boolean;
  agents: WorkflowSoloAgentDto[];
  /** 候选所依赖同步快照的同步时刻（null = 从未同步成功） */
  syncedAt: string | null;
  detail?: string;
}

/** 平台团队归属缓存（实例|地域|工作空间 → 成员 agentId）：编辑器反复打开不重复外呼，60s 内复用 */
const TEAM_MEMBERSHIP_TTL_MS = 60_000;
const teamMembershipCache = new Map<string, { at: number; ids: string[] }>();

/** 清空平台团队归属缓存（测试隔离用） */
export function resetWorkflowSoloAgentCache(): void {
  teamMembershipCache.clear();
}

type Ctx = { instance: string; ak: string; sk: string; securityToken?: string };

async function platformTeamAgentIds(ctx: Ctx, region: string, workspaceId: string): Promise<string[]> {
  const key = ctx.instance + '|' + region + '|' + workspaceId;
  const hit = teamMembershipCache.get(key);
  if (hit && Date.now() - hit.at < TEAM_MEMBERSHIP_TTL_MS) return hit.ids;
  let ids: string[];
  try {
    ids = await listWorkspaceTeamAgentIds(region, workspaceId, ctx.ak, ctx.sk, ctx.securityToken);
  } catch (e) {
    // 归属读不到就无法确认「未加入团队」，宁可报错也不把团队成员混进候选
    throw new AdapterError('读取工作空间团队归属失败，无法确认哪些智能体未加入团队：' + (e instanceof Error ? e.message : String(e)));
  }
  teamMembershipCache.set(key, { at: Date.now(), ids });
  return ids;
}

type ProjectTeamRow = { team_id: string; members: { agents?: Array<{ agentId?: string }> } | null };

/** 项目已导入团队行（list/refresh 共用；未导入团队 → 空数组 → 引导态） */
function loadProjectTeams(projectId: number) {
  return query<ProjectTeamRow>(
    'SELECT team_id, members FROM project_agent_team WHERE project_id = $1 ORDER BY id', [projectId]);
}

const NO_TEAM_DETAIL = '该项目尚未导入 Agent 团队：单兵节点候选来自项目团队所在的工作空间，请先在「Agent 管理」导入团队';

export async function listWorkflowSoloAgents(projectId: number): Promise<WorkflowSoloAgentsResult> {
  const teams = await loadProjectTeams(projectId);
  if (!teams.length) {
    return { available: false, agents: [], syncedAt: null, detail: NO_TEAM_DETAIL };
  }
  const ctx = await requireProjectAgentCtx(projectId);
  // 快照为空时自动按项目上下文同步一次（与下发门禁同语义），同步失败原样上抛 422
  const snapAgentCount = (s: Awaited<ReturnType<typeof getSnapshot>>): number => {
    const list = (s?.data as { agents?: unknown } | null)?.agents;
    return Array.isArray(list) ? list.length : 0;
  };
  let snap = await getSnapshot(ctx.instance);
  if (snapAgentCount(snap) === 0) {
    await syncAgentcoreAgentsForProject(projectId);
    snap = await getSnapshot(ctx.instance);
  }
  const data = (snap?.data ?? {}) as { agents?: AgentcoreAgent[]; endpoints?: AgentcoreEndpoint[] };
  const endpoints = Array.isArray(data.endpoints) ? data.endpoints : [];

  const memberIds = new Set<string>();
  for (const t of teams) for (const a of (t.members?.agents ?? [])) if (a.agentId) memberIds.add(a.agentId);

  const workspaceAgents = (await listProjectWorkspaceAgents(projectId, ctx.instance))
    .filter(a => !memberIds.has(a.agentId));

  // 平台团队归属：逐工作空间串行外呼（控 QPS）；任一工作空间读取失败整体报错（不产出混入团队成员的候选）
  const inAnyTeam = new Set<string>();
  const seen = new Set<string>();
  for (const a of workspaceAgents) {
    const wsKey = a.region + '/' + a.workspaceId;
    if (seen.has(wsKey)) continue;
    seen.add(wsKey);
    for (const id of await platformTeamAgentIds(ctx, a.region, a.workspaceId)) inAnyTeam.add(id);
  }

  const candidates: WorkflowSoloAgentDto[] = workspaceAgents
    .filter(a => !inAnyTeam.has(a.agentId))
    .map(a => ({
      agentId: a.agentId,
      name: a.name,
      status: a.status,
      origin: a.origin,
      workspaceId: a.workspaceId,
      region: a.region,
      // 与 locateEndpoint 同口径：就绪 + 公网地址 + 同工作空间（端点未带 ws 标签的过渡期旧快照不消歧）
      endpointReady: endpoints.some(e => e.agentId === a.agentId && e.status === 'READY' && !!e.internetUrl
        && (!e.workspaceId || e.workspaceId === a.workspaceId)),
    }))
    .sort((x, y) => x.name.localeCompare(y.name, 'zh-Hans-CN') || x.agentId.localeCompare(y.agentId));

  return { available: true, agents: candidates, syncedAt: snap?.meta.syncedAt ?? null };
}

/** 刷新候选（流程编辑器「刷新」按钮）：先按项目上下文重新同步 AgentCore 快照并清空平台团队归属缓存，
 *  再按 listWorkflowSoloAgents 口径返回最新候选。项目未导入团队 → 与 list 相同的引导态（不同步、零外呼）；
 *  同步/凭证/归属读取失败原样上抛（AdapterError 422）——不拿旧快照冒充最新结果。 */
export async function refreshWorkflowSoloAgents(projectId: number): Promise<WorkflowSoloAgentsResult> {
  const teams = await loadProjectTeams(projectId);
  if (!teams.length) return { available: false, agents: [], syncedAt: null, detail: NO_TEAM_DETAIL };
  resetWorkflowSoloAgentCache();
  await syncAgentcoreAgentsForProject(projectId);
  return await listWorkflowSoloAgents(projectId);
}
