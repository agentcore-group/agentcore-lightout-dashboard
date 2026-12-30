import { exec, query, queryOne } from '../db/pool';
import { openSecret, type CipherEnvelope } from '../crypto/secret-box';
import { resolveHomeserverBase } from '../adapters/agentcore-sso';
import { requireAgentcoreCreds, resolveTaskBindingByTaskId } from './agent-team-service';

/**
 * MCP 宿主的工作空间上下文（《mcp-host-in-dashboard》按工作空间的上下文与令牌）。
 *
 * 同一个 MCP 服务会被多个 AgentCore 工作空间的 Agent 调用。工作空间是已导入团队所属的空间，
 * 所以上下文全部来自导入团队时登记的数据（project_agent_team）：
 *   - AgentCore 实例与地域：决定 AgentCore 接口地址与 SLS 的接入地域；
 *   - Matrix 服务地址与访问令牌：决定用哪个账号读任务、事件与房间消息。
 *
 * 解析顺序（入参优先）：
 *   ① 入参带工作空间 ID（AgentCore 与 SLS 类工具）→ 该工作空间的团队；
 *   ② 入参带任务 ID 或房间 ID（Matrix 类工具）→ 执行行上记录的团队环境绑定；
 *   ③ 调用所凭令牌绑定的工作空间（按工作空间签发的安装令牌）；
 *   ④ 都没有 → null，由各服务回落到自己的默认配置。
 * Matrix 类工具在存在令牌绑定的工作空间时以绑定为准（一个工作空间的令牌不读取其他工作空间的会话）。
 */

export type McpWorkspaceSource = 'workspace-id' | 'task' | 'room' | 'bound-token';

export interface McpWorkspaceContext {
  instance: string;
  workspaceId: string;
  region: string;
  teamId: string | null;
  /** Matrix 服务地址（去尾斜杠）；未知为空串 */
  homeserver: string;
  /** Matrix 访问令牌（仅内存流转）；该工作空间没有可用的团队令牌时为空串 */
  accessToken: string;
  source: McpWorkspaceSource;
}

/** 令牌绑定的工作空间（由按工作空间签发的安装令牌得到） */
export interface McpBoundWorkspace {
  instance: string;
  workspaceId: string;
  region: string;
}

interface TeamRowLite {
  id: number;
  instance: string;
  region: string;
  workspace_id: string;
  team_id: string;
  access_token_cipher: CipherEnvelope | null;
  homeserver: string | null;
  token_updated_at: string | Date | null;
}

interface BindingLite { ac_instance: string; workspace_id: string; region: string; team_id: string }

const TEAM_COLS = 'id, instance, region, workspace_id, team_id, access_token_cipher, homeserver, token_updated_at';

/** 解密团队行的 Matrix 访问令牌（仅内存）；密文缺失或无法解密时返回空串 */
function teamAccessToken(row: TeamRowLite): string {
  if (!row.access_token_cipher) return '';
  try {
    const auth = JSON.parse(openSecret(row.access_token_cipher)) as { accessToken?: unknown };
    return typeof auth.accessToken === 'string' ? auth.accessToken : '';
  } catch {
    return '';
  }
}

async function teamRows(workspaceId: string, instance?: string, teamId?: string): Promise<TeamRowLite[]> {
  const cond = ['workspace_id = $1'];
  const params: unknown[] = [workspaceId];
  if (instance) { params.push(instance); cond.push(`instance = $${params.length}`); }
  if (teamId) { params.push(teamId); cond.push(`team_id = $${params.length}`); }
  return await query<TeamRowLite>(
    `SELECT ${TEAM_COLS} FROM project_agent_team WHERE ${cond.join(' AND ')} ORDER BY token_updated_at DESC NULLS LAST, id DESC`, params);
}

/** 历史团队行没有保存 Matrix 服务地址：按工作空间与地域解析一次，并回填到该团队行 */
async function backfillHomeserver(row: TeamRowLite, homeserver: string): Promise<void> {
  await exec(
    'UPDATE project_agent_team SET homeserver = $1, updated_at = NOW() WHERE id = $2 AND homeserver IS NULL',
    [homeserver, row.id],
  ).catch(() => undefined);
}

async function homeserverOf(rows: TeamRowLite[]): Promise<string> {
  const stored = rows.map(r => (r.homeserver || '').trim()).find(Boolean);
  if (stored) return stored.replace(/\/+$/, '');
  const head = rows[0];
  try {
    const creds = await requireAgentcoreCreds(head.instance);
    const resolved = (await resolveHomeserverBase(head.workspace_id, head.region, creds.ak, creds.sk, creds.securityToken)).replace(/\/+$/, '');
    if (resolved) {
      await backfillHomeserver(head, resolved);
      return resolved;
    }
  } catch {
    // 解析失败不阻断上下文：Matrix 类工具会因缺少地址而给出可读错误，AgentCore 与 SLS 类工具不受影响
  }
  return '';
}

function contextFromRows(rows: TeamRowLite[], source: McpWorkspaceSource): McpWorkspaceContext {
  const head = rows[0];
  return {
    instance: head.instance,
    workspaceId: head.workspace_id,
    region: head.region,
    teamId: head.team_id,
    homeserver: '',
    accessToken: rows.map(teamAccessToken).find(Boolean) ?? '',
    source,
  };
}

/** 只有环境绑定、没有团队行时的上下文：足以确定 AgentCore 实例与地域，Matrix 不可用 */
function contextFromBinding(b: BindingLite, source: McpWorkspaceSource): McpWorkspaceContext {
  return { instance: b.ac_instance, workspaceId: b.workspace_id, region: b.region, teamId: b.team_id || null, homeserver: '', accessToken: '', source };
}

async function bindingByRoomId(roomId: string): Promise<BindingLite | null> {
  return (await queryOne<BindingLite>(
    "SELECT ac_instance, workspace_id, region, team_id FROM requirement_execution "
    + "WHERE channel = 'team' AND room_id = $1 AND ac_instance IS NOT NULL AND workspace_id IS NOT NULL "
    + 'AND region IS NOT NULL ORDER BY id DESC LIMIT 1', [roomId])) ?? null;
}

/** 按任务 ID 或房间 ID 找执行行上的团队环境绑定 */
async function bindingByTaskOrRoom(taskId?: string | null, roomId?: string | null): Promise<BindingLite | null> {
  if (taskId) {
    const b = await resolveTaskBindingByTaskId(taskId);
    if (b) return { ac_instance: b.acInstance, workspace_id: b.workspaceId, region: b.region, team_id: b.teamId };
  }
  if (roomId) return await bindingByRoomId(roomId);
  return null;
}

export interface ResolveMcpWorkspaceArgs {
  workspaceId?: string | null;
  teamId?: string | null;
  taskId?: string | null;
  roomId?: string | null;
  /** 调用所凭令牌绑定的工作空间（没有则为空） */
  bound?: McpBoundWorkspace | null;
}

/** 数据类工具（AgentCore、SLS 等）的工作空间：工作空间 ID → 任务/房间绑定 → 令牌绑定 → null */
export async function resolveMcpWorkspace(args: ResolveMcpWorkspaceArgs): Promise<McpWorkspaceContext | null> {
  if (args.workspaceId) {
    const rows = await teamRows(args.workspaceId, undefined, args.teamId || undefined);
    if (rows.length) {
      const ctx = contextFromRows(rows, 'workspace-id');
      ctx.homeserver = await homeserverOf(rows);
      return ctx;
    }
    return null; // 该工作空间没有导入团队：由调用方回落到默认配置
  }
  const binding = await bindingByTaskOrRoom(args.taskId, args.roomId);
  if (binding) {
    const rows = await teamRows(binding.workspace_id, binding.ac_instance, binding.team_id);
    if (rows.length) {
      const ctx = contextFromRows(rows, args.taskId ? 'task' : 'room');
      ctx.homeserver = await homeserverOf(rows);
      return ctx;
    }
    return contextFromBinding(binding, args.taskId ? 'task' : 'room');
  }
  if (args.bound) return contextFromBinding({ ac_instance: args.bound.instance, workspace_id: args.bound.workspaceId, region: args.bound.region, team_id: '' }, 'bound-token');
  return null;
}

/** Matrix 类工具的工作空间：令牌绑定 → 任务/房间绑定 → null（存在令牌绑定时不再读取其他工作空间） */
export async function resolveMcpMatrixWorkspace(args: ResolveMcpWorkspaceArgs): Promise<McpWorkspaceContext | null> {
  if (args.bound) {
    const rows = await teamRows(args.bound.workspaceId, args.bound.instance);
    if (rows.length) {
      const ctx = contextFromRows(rows, 'bound-token');
      ctx.homeserver = await homeserverOf(rows);
      return ctx;
    }
    return contextFromBinding({ ac_instance: args.bound.instance, workspace_id: args.bound.workspaceId, region: args.bound.region, team_id: '' }, 'bound-token');
  }
  const binding = await bindingByTaskOrRoom(args.taskId, args.roomId);
  if (!binding) return null;
  const rows = await teamRows(binding.workspace_id, binding.ac_instance, binding.team_id);
  if (rows.length) {
    const ctx = contextFromRows(rows, args.taskId ? 'task' : 'room');
    ctx.homeserver = await homeserverOf(rows);
    return ctx;
  }
  return contextFromBinding(binding, args.taskId ? 'task' : 'room');
}

export interface McpWorkspaceSummary {
  instance: string;
  workspaceId: string;
  region: string;
  /** 该工作空间已导入的团队数 */
  teams: number;
  /** 是否至少有一个团队保存了 Matrix 访问令牌 */
  hasTeamToken: boolean;
}

/** 已导入的 AgentCore 工作空间（按实例与工作空间聚合，导入先后排序） */
export async function listMcpWorkspaces(): Promise<McpWorkspaceSummary[]> {
  const rows = await query<{ instance: string; workspace_id: string; region: string; teams: number | string; has_token: boolean }>(
    'SELECT instance, workspace_id, MAX(region) AS region, COUNT(*) AS teams, '
    + 'BOOL_OR(access_token_cipher IS NOT NULL) AS has_token FROM project_agent_team '
    + 'GROUP BY instance, workspace_id ORDER BY MIN(id)');
  return rows.map(r => ({
    instance: r.instance, workspaceId: r.workspace_id, region: r.region,
    teams: Number(r.teams), hasTeamToken: r.has_token === true,
  }));
}

/** 某个 AgentCore 实例的凭证：实例自有凭证，未配置时回落平台共享阿里云凭证 */
export async function mcpWorkspaceCredentials(instance: string): Promise<{ ak: string; sk: string; securityToken?: string }> {
  return await requireAgentcoreCreds(instance);
}

/** 令牌绑定工作空间所属项目的数据源绑定（create-repo / create-flow 动态配置用） */
export interface McpProjectBinding {
  projectId: number;
  /** 项目代码库源绑定的实例名（project_source(repo).provider，如 codeup / codeup-acme / gitlab-x）；未绑定为空串 */
  repoProvider: string;
  /** 项目流水线源绑定的实例名（project_source(cicd).provider，如 flow / flow-acme / jenkins-x）；未绑定为空串 */
  cicdProvider: string;
}

/**
 * 令牌绑定的工作空间 → 最近导入团队所属项目 → 该项目的 repo/cicd 数据源绑定。
 * 团队取舍与 resolveMcpWorkspace 同口径（token_updated_at 最新优先）；一个工作空间被多个项目导入时取最近者。
 * 解析不到（无绑定令牌 / 该空间没有导入团队）返回 null，由调用方回落服务级配置。
 */
export async function resolveMcpProjectBinding(bound: McpBoundWorkspace | null): Promise<McpProjectBinding | null> {
  if (!bound) return null;
  const team = await queryOne<{ project_id: number }>(
    'SELECT project_id FROM project_agent_team WHERE workspace_id = $1 AND instance = $2 '
    + 'ORDER BY token_updated_at DESC NULLS LAST, id DESC LIMIT 1',
    [bound.workspaceId, bound.instance]);
  if (!team) return null;
  const rows = await query<{ kind: string; provider: string }>(
    "SELECT kind, provider FROM project_source WHERE project_id = $1 AND kind IN ('repo','cicd')",
    [team.project_id]);
  const pick = (kind: string) => String(rows.find(r => r.kind === kind)?.provider ?? '');
  return { projectId: team.project_id, repoProvider: pick('repo'), cicdProvider: pick('cicd') };
}
