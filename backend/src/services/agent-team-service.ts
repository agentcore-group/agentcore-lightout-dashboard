import { createHash } from 'node:crypto';
import { authorize, BrowserInput, BrowserRedirect } from './browser-login';
import { exec, query, queryOne } from '../db/pool';
import { AdapterError } from '../domain/ports';
import { getProject } from './project-service';
// REQ-2026-1521（UI-01 G1）：只读聚合消费实例快照缓存（函数级运行期引用；与 sync-service 的既有
// 反向 import 构成循环，双方均仅在调用期取函数，CJS 下安全，仿 requirement-service ↔ queue-service 先例）
import { getSnapshot, type AgentcoreSnapshotData } from './sync-service';
import { listIntegrations, openStoredSecrets } from './integration-service';
import { resolveAliyunCredContext } from './aliyun-cred-context';
import { listWorkspaces, listTeams, getTeam, appendAgentInstruction, getAgentPrompt, getAgentConfigDetail, replaceAgentInstruction, type AgentcoreTeamDetail, type AgentConfigDetail, type AgentPromptKind } from '../adapters/agentcore';
// REQ-2026-1726（设计 §2.4）：提示词写回审计复用既有 recordEvent（event_log，仿 agent-mcp-service mcp_setup 先例；
// 与 poller-service 的传递环经 CJS 调用期取值安全，同 sync-service/discovery-cache-service 既有先例）
import { recordEvent } from './event-service';
// REQ-2026-1719（设计 §3.2）：团队导入/删除/同步成功后失效该项目 discovery 缓存。
// 函数级运行期引用（与 sync-service/requirement-service 的既有循环同式，CJS 下安全）
import { invalidateDiscoveryCache } from './discovery-cache-service';
import { listModelConnections, listSkills, listSkillMarket, listMcps, listUsers } from '../adapters/agentcore-admin';
import { RESOURCE_MANIFEST_CLAUSE, RESOURCE_MANIFEST_MARKER } from './task-resource-manifest';
import { loginWorkspaceUser, resolveHomeserverBase, invalidateHomeserverCache } from '../adapters/agentcore-sso';
import { analyzeAgentRole } from './agent-role';
import { CipherEnvelope, openSecret, sealSecret } from '../crypto/secret-box';
// REQ-2026-1527（设计 §4.3/§5.3）：团队任务当前执行人只读消费（requirement-service 承载读取器，
// queue-service 注册缓存本体；本模块 → requirement-service 为新增单向边，函数级运行期引用，CJS 下安全）
import { readTeamTaskExecutor } from './requirement-service';

/**
 * Agent 团队导入（M7）：项目 ↔ AgentCore 团队绑定。
 * 凭证复用项目 agent 源绑定的 agentcore 实例已存凭证（requireCtx），
 * 向导内不重复索要 AK/SK；团队成员快照存 project_agent_team.members。
 */

export interface ProjectAgentTeamDto {
  id: number;
  instance: string;
  region: string;
  workspaceId: string;
  teamId: string;
  teamName: string;
  members: { agents: AgentcoreTeamDetail['agents']; users: AgentcoreTeamDetail['users'] };
  verifiedBy: string;
  verifiedAt: string;
  createdAt: string;
}

export interface TeamContractStatus {
  teamId: string;
  teamName: string;
  leaderAgentId: string | null;
  injected: boolean;
  agentType?: string;
  error?: string;
}

export interface TeamRow {
  id: number;
  instance: string;
  region: string;
  workspace_id: string;
  team_id: string;
  team_name: string;
  members: { agents: AgentcoreTeamDetail['agents']; users: AgentcoreTeamDetail['users'] };
  verified_by: string;
  verified_at: string;
  access_token_cipher: CipherEnvelope | null;
  matrix_user_id: string | null;
  matrix_domain: string | null;
  /** Matrix 服务地址（导入时 SSO 登录返回；MCP 宿主按工作空间解析 Matrix 时使用。历史行可能为空） */
  homeserver?: string | null;
  created_at: string;
}

function toDto(r: TeamRow): ProjectAgentTeamDto {
  return {
    id: Number(r.id),
    instance: r.instance,
    region: r.region,
    workspaceId: r.workspace_id,
    teamId: r.team_id,
    teamName: r.team_name,
    members: r.members || { agents: [], users: [] },
    verifiedBy: r.verified_by,
    verifiedAt: new Date(r.verified_at).toISOString(),
    createdAt: new Date(r.created_at).toISOString(),
  };
}

/** 实例级 AgentCore 凭证解析（HD-WS-004）：实例自身已存凭证优先；缺失时回落平台级共享阿里云 AK/SK。
 *  实例行不存在（从未接入）视同无自有凭证 → 共享回落；供 byAgent/global 等非项目上下文路径复用。 */
export async function requireAgentcoreCreds(instance: string): Promise<{ ak: string; sk: string; securityToken?: string }> {
  // 1) 实例已连接时，优先用实例自身的已存凭证
  const instances = await listIntegrations();
  const it = instances.find(x => x.key === 'agentcore' && x.name === instance);
  if (it && it.status === 'connected') {
    // 密文可能因 SECRET_MASTER_KEY 变更而无法解密：此时跳过实例凭证，回落到共享 AK/SK
    try {
      const secrets = await openStoredSecrets(instance);
      if (secrets?.accessKeyId && secrets?.accessKeySecret) {
        return { ak: secrets.accessKeyId, sk: secrets.accessKeySecret };
      }
    } catch { /* 实例密文不可解密，走共享凭证 */ }
  }

  // 2) 回落：平台级共享阿里云凭证（用户在「系统配置 → 阿里云凭证」配置；ak 直通 / ramRole 换 STS 临时凭证）
  // 共享密文不可解密/AssumeRole 失败时上下文服务已翻译为可操作的 AdapterError（422，与「未配置」提示区分），此处直接透传，杜绝 500
  const shared = await resolveAliyunCredContext();
  if (shared?.ak && shared?.sk) {
    return shared;
  }

  throw new AdapterError('AgentCore 凭证缺失：请先在「系统配置」中接入 AgentCore 实例，或配置阿里云共享 AK/SK');
}

/** 解析项目绑定的 agentcore 实例上下文（provider = 实例名，缺省 agentcore）并解出 AK/SK。
 *  凭证语义不变：实例自有 → 平台共享回落（requireAgentcoreCreds）。 */
export async function requireProjectAgentCtx(projectId: number): Promise<{ instance: string; ak: string; sk: string; securityToken?: string }> {
  const proj = await getProject(projectId);
  const inst = String(proj.sources.agent?.provider || 'agentcore');
  const { ak, sk, securityToken } = await requireAgentcoreCreds(inst);
  return { instance: inst, ak, sk, securityToken };
}

/** 向导 Step 2：按地域列工作空间 */
export async function wizardWorkspaces(projectId: number, region: string) {
  const { ak, sk, securityToken } = await requireProjectAgentCtx(projectId);
  return listWorkspaces(region, ak, sk, securityToken);
}

/** 向导（创建团队）：列工作空间下已有模型连接，供「复用已有连接」下拉选择 */
export async function wizardModelConnections(projectId: number, region: string, workspaceId: string) {
  const { ak, sk, securityToken } = await requireProjectAgentCtx(projectId);
  return listModelConnections({ region, workspaceId, ak, sk, securityToken });
}

/** 向导（创建团队）：列工作空间下已有 Skill，供第 3 页（Skills 列表）「复用已有 skill」下拉选择 */
export async function wizardSkills(projectId: number, region: string, workspaceId: string) {
  const { ak, sk } = await requireProjectAgentCtx(projectId);
  return listSkills({ region, workspaceId, ak, sk });
}

/** 向导（创建团队）：列工作空间下已有 MCP，供第 4 页（MCP 列表）「复用已有 MCP」下拉选择 */
export async function wizardMcps(projectId: number, region: string, workspaceId: string) {
  const { ak, sk } = await requireProjectAgentCtx(projectId);
  return listMcps({ region, workspaceId, ak, sk });
}

/** 向导（创建团队）：列工作空间下已有用户，供「用户管理」页「从已有用户选择加入」勾选（MEMBER 角色，按 userId 引用） */
export async function wizardUsers(projectId: number, region: string, workspaceId: string) {
  const { ak, sk } = await requireProjectAgentCtx(projectId);
  return listUsers({ region, workspaceId, ak, sk });
}

/** 向导（创建团队）：列 Skill 广场（scope=PUBLIC 公开技能），供 Skills 列表页「从广场选择」加入 */
export async function wizardSkillMarket(projectId: number, region: string, workspaceId: string) {
  const { ak, sk } = await requireProjectAgentCtx(projectId);
  return listSkillMarket({ region, workspaceId, ak, sk });
}

/** 向导 Step 3：列工作空间下的团队 */
export async function wizardTeams(projectId: number, region: string, workspaceId: string) {
  const { ak, sk, securityToken } = await requireProjectAgentCtx(projectId);
  return listTeams(region, workspaceId, ak, sk, securityToken);
}

/** 向导 Step 4：团队详情（智能体成员 + 人类成员） */
export async function wizardTeamDetail(projectId: number, region: string, workspaceId: string, teamId: string) {
  const { ak, sk, securityToken } = await requireProjectAgentCtx(projectId);
  return getTeam(region, workspaceId, teamId, ak, sk, securityToken);
}

/** 为团队成员补充岗位角色（best-effort）：逐个读提示词并按规则分析；
 *  任何失败（提示词不可读）或未识别（空角色）均不阻断导入，仅凭名称尽力分析。
 *  REQ-2026-1041：传入 teamRole（LEADER → 领队强信号），自动产物显式写 roleSource:'auto'。
 *  REQ-2026-1719（设计 §3.3 写入点 1）：getAgentPrompt 探测命中的 kind 随快照记录 agentType，
 *  供后续契约检查走 kindHint 单发快路径；提示词不可读时不记录（缺省 = 未知，回落全试探）。 */
async function enrichAgentRoles(
  region: string, workspaceId: string, agents: AgentcoreTeamDetail['agents'], ak: string, sk: string, securityToken?: string,
): Promise<AgentcoreTeamDetail['agents']> {
  return Promise.all(agents.map(async a => {
    let instruction = '';
    let agentType: AgentPromptKind | undefined;
    try {
      const prompt = await getAgentPrompt(region, workspaceId, a.agentId, ak, sk, securityToken);
      instruction = prompt.instruction;
      agentType = prompt.kind;
    } catch { /* 提示词不可读 → 仅凭名称分析 */ }
    const { role } = analyzeAgentRole(a.name, instruction, a.teamRole);
    return { ...a, ...(role ? { role } : {}), ...(agentType ? { agentType } : {}), roleSource: 'auto' as const };
  }));
}

/** 重导入合并（REQ-2026-1041 D4）：按 agentId 保留旧快照中的手工角色（roleSource:'manual'），
 *  其余成员用新自动分析结果；name/teamRole/status 恒以平台最新值刷新。
 *  旧快照中已被平台移除的成员随 fresh 丢弃；历史行无 roleSource 视同 auto（重新打标）。
 *  REQ-2026-1719（additive）：fresh 未探得 agentType（提示词不可读）时承继旧快照值，
 *  避免重导入/立即同步丢失类型提示；fresh 已探得时恒以新值为准（类型漂移由 hint 未命中回落全试探兜底）。 */
export function mergeManualRoles(
  oldAgents: AgentcoreTeamDetail['agents'] | undefined,
  freshAgents: AgentcoreTeamDetail['agents'],
): AgentcoreTeamDetail['agents'] {
  const manual = new Map((oldAgents || [])
    .filter(a => a.roleSource === 'manual' && a.role)
    .map(a => [a.agentId, a]));
  const oldById = new Map((oldAgents || []).map(a => [a.agentId, a]));
  return freshAgents.map(a => {
    const m = manual.get(a.agentId);
    const merged = m ? { ...a, role: m.role, roleSource: 'manual' as const } : a;
    if (!merged.agentType) {
      const oldType = oldById.get(a.agentId)?.agentType;
      if (oldType) return { ...merged, agentType: oldType };
    }
    return merged;
  });
}

/** 导入：服务端重取团队详情 → 校验所选用户属于团队 → 验证密码 → upsert 落库 */
type ImportInput = Omit<BrowserInput, 'actor'> & { actor?: number; password?: string };
export async function importTeam(projectId: number, dto: ImportInput & { password: string; browser?: never }): Promise<ProjectAgentTeamDto>;
export async function importTeam(projectId: number, dto: ImportInput): Promise<ProjectAgentTeamDto | BrowserRedirect>;
export async function importTeam(projectId: number, dto: ImportInput): Promise<ProjectAgentTeamDto | BrowserRedirect> {
  const { instance, ak, sk, securityToken } = await requireProjectAgentCtx(projectId);
  const detail = await getTeam(dto.region, dto.workspaceId, dto.teamId, ak, sk, securityToken);

  const user = detail.users.find(u => u.name === dto.userName);
  if (!user) throw new AdapterError('用户「' + dto.userName + '」不属于该团队，请重新选择团队成员');

  // 密码校验通过后继续走完整 SSO，拿到 Matrix access_token 供后续发送任务使用；密码不落库
  if (dto.browser && !dto.actor) throw new AdapterError('请登录黑灯后再授权');
  const session = dto.browser ? await authorize(projectId, { ...dto, actor: dto.actor! }, user, { instance, ak, sk, securityToken }) : undefined;
  if (session && 'state' in session) return session;
  if (!session && !dto.password) throw new AdapterError('请选择浏览器授权或输入密码');
  const login = session ?? await loginWorkspaceUser({
    region: dto.region,
    workspaceId: dto.workspaceId,
    userName: dto.userName,
    password: dto.password!,
    accessKeyId: ak,
    accessKeySecret: sk,
    securityToken,
  });
  const tokenCipher = sealSecret(JSON.stringify({ accessToken: login.accessToken, userId: login.userId }));
  const matrixDomain = login.userId.includes(':') ? login.userId.slice(login.userId.indexOf(':') + 1) : '';

  // REQ-2026-1041 D4：先读旧快照，按 agentId 合并保留手工角色，再整体 upsert（手工值不被自动分析冲掉）
  const old = await queryOne<{ members: TeamRow['members'] }>(
    'SELECT members FROM project_agent_team WHERE project_id = $1 AND instance = $2 AND team_id = $3',
    [projectId, instance, dto.teamId]);
  const fresh = await enrichAgentRoles(dto.region, dto.workspaceId, detail.agents, ak, sk, securityToken);
  const members = { agents: mergeManualRoles(old?.members?.agents, fresh), users: detail.users };
  const row = await queryOne<{ id: number }>(
    `INSERT INTO project_agent_team
       (project_id, instance, region, workspace_id, team_id, team_name, members, verified_by,
        access_token_cipher, matrix_user_id, matrix_domain, token_updated_at, homeserver)
     VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9::jsonb,$10,$11,NOW(),$12)
     ON CONFLICT (project_id, instance, team_id) DO UPDATE SET
       region = EXCLUDED.region, workspace_id = EXCLUDED.workspace_id, team_name = EXCLUDED.team_name,
       members = EXCLUDED.members, verified_by = EXCLUDED.verified_by,
       access_token_cipher = EXCLUDED.access_token_cipher, matrix_user_id = EXCLUDED.matrix_user_id,
       matrix_domain = EXCLUDED.matrix_domain, token_updated_at = NOW(), homeserver = EXCLUDED.homeserver,
       verified_at = NOW(), updated_at = NOW()
     RETURNING id`,
    [projectId, instance, dto.region, dto.workspaceId, dto.teamId, detail.name, JSON.stringify(members), dto.userName,
      JSON.stringify(tokenCipher), login.userId, matrixDomain, login.homeserver]);
  if (!row?.id) throw new AdapterError('团队导入失败');

  const saved = await queryOne<TeamRow>('SELECT * FROM project_agent_team WHERE id = $1', [row.id]);

  // 团队验证并入库成功后，将所在工作空间的 VPC 信息补录到项目「云资源」TAB
  await recordWorkspaceVpc(projectId, dto.region, dto.workspaceId, ak, sk, securityToken);

  // 自动注入纳管契约到 TL 提示词（默认开启、best-effort：失败不阻断导入，可后续手动注入）
  if (dto.injectContract !== false) {
    await injectTeamContract(projectId, dto.teamId).catch(() => undefined);
  }

  // REQ-2026-1719（设计 §3.2）：团队导入成功 → 失效该项目 discovery 缓存（下次 GET 走 miss + 轮询兜底）
  invalidateDiscoveryCache(projectId);
  // REQ-2026-1723 阶段二：团队（重）导入可能更换 workspace/凭证 → 失效对应 homeserver 解析缓存
  invalidateHomeserverCache({ workspaceId: dto.workspaceId, region: dto.region });

  return toDto(saved!);
}

/** 手动修改成员岗位角色（REQ-2026-1041 §2.1）：仅更新 members JSONB 中对应 agent 的 role/roleSource:'manual'，
 *  显式刷新 updated_at；纯本地快照操作，不调用 AgentCore、不触碰 teamRole 等其它字段。幂等。 */
export async function setAgentRole(projectId: number, teamId: string, agentId: string, role: string): Promise<ProjectAgentTeamDto> {
  const row = await queryOne<TeamRow>('SELECT * FROM project_agent_team WHERE project_id = $1 AND team_id = $2', [projectId, teamId]);
  if (!row) throw new AdapterError('该团队未导入到此项目');
  const agents = row.members?.agents || [];
  if (!agents.some(a => a.agentId === agentId)) throw new AdapterError('该智能体不在团队快照中，请重新导入团队');
  const next = {
    ...row.members,
    agents: agents.map(a => a.agentId === agentId ? { ...a, role, roleSource: 'manual' as const } : a),
  };
  await exec(
    'UPDATE project_agent_team SET members = $1::jsonb, updated_at = NOW() WHERE project_id = $2 AND team_id = $3',
    [JSON.stringify(next), projectId, teamId]);
  const updated = await queryOne<TeamRow>('SELECT * FROM project_agent_team WHERE project_id = $1 AND team_id = $2', [projectId, teamId]);
  return toDto(updated!);
}

/** 恢复自动打标（REQ-2026-1041 §2.2）：清除手动覆盖并立即按「名称+提示词」规则重分析。
 *  凭证/提示词 best-effort：凭证缺失或提示词不可读降级为仅凭名称分析（恢复操作不被阻断；
 *  LEADER 强信号不依赖凭证）。未识别 → 移除 role 字段（宁可空、不可错）。幂等。 */
export async function restoreAgentAutoRole(projectId: number, teamId: string, agentId: string): Promise<ProjectAgentTeamDto> {
  const row = await queryOne<TeamRow>('SELECT * FROM project_agent_team WHERE project_id = $1 AND team_id = $2', [projectId, teamId]);
  if (!row) throw new AdapterError('该团队未导入到此项目');
  const agents = row.members?.agents || [];
  const target = agents.find(a => a.agentId === agentId);
  if (!target) throw new AdapterError('该智能体不在团队快照中，请重新导入团队');
  let instruction = '';
  try {
    const { ak, sk, securityToken } = await requireProjectAgentCtx(projectId);
    try {
      instruction = (await getAgentPrompt(row.region, row.workspace_id, agentId, ak, sk, securityToken)).instruction;
    } catch { /* 提示词不可读 → 仅凭名称分析 */ }
  } catch { /* 凭证缺失 → 仅凭名称分析 */ }
  const { role } = analyzeAgentRole(target.name, instruction, target.teamRole);
  const nextAgent: AgentcoreTeamDetail['agents'][number] = { ...target, roleSource: 'auto' };
  if (role) nextAgent.role = role; else delete nextAgent.role;
  const next = { ...row.members, agents: agents.map(a => a.agentId === agentId ? nextAgent : a) };
  await exec(
    'UPDATE project_agent_team SET members = $1::jsonb, updated_at = NOW() WHERE project_id = $2 AND team_id = $3',
    [JSON.stringify(next), projectId, teamId]);
  const updated = await queryOne<TeamRow>('SELECT * FROM project_agent_team WHERE project_id = $1 AND team_id = $2', [projectId, teamId]);
  return toDto(updated!);
}

/** REQ-2026-1719（设计 §3.3）：agent 类型探测结果回写团队快照行（members JSONB additive，零 DDL）。
 *  best-effort：仅类型变化时写（避免 60s 轮询空写），显式 updated_at = NOW()（AGENTS.md DB 规范）；
 *  写回失败不阻断主流程（下次探测重试）。行快照取自本次 SELECT（与 refreshProjectTeams 同式，
 *  缩小与 setAgentRole 的竞态窗口，last-write-wins 幂等）。 */
async function recordAgentType(row: TeamRow, agentId: string, kind: AgentPromptKind): Promise<void> {
  try {
    const agents = row.members?.agents || [];
    const target = agents.find(a => a.agentId === agentId);
    if (!target || target.agentType === kind) return;
    const next = {
      ...row.members,
      agents: agents.map(a => a.agentId === agentId ? { ...a, agentType: kind } : a),
    };
    await exec(
      'UPDATE project_agent_team SET members = $1::jsonb, updated_at = NOW() WHERE id = $2',
      [JSON.stringify(next), row.id]);
  } catch { /* 类型回写失败不阻断：下次探测重试 */ }
}

/** 向团队 TL（LEADER）提示词幂等注入纳管契约；返回注入结果供前端展示 */
export async function injectTeamContract(projectId: number, teamId: string): Promise<{
  injected: boolean; alreadyPresent: boolean; agentType: string; leaderAgentId: string;
}> {
  const row = await queryOne<TeamRow>('SELECT * FROM project_agent_team WHERE project_id = $1 AND team_id = $2', [projectId, teamId]);
  if (!row) throw new AdapterError('该团队未导入到此项目');
  const leader = (row.members?.agents || []).find(a => a.teamRole === 'LEADER');
  if (!leader) throw new AdapterError('Agent 团队未配置 TL（LEADER 智能体），无法注入纳管契约');
  // 凭证回退：项目 agent 实例凭证可能与团队所在工作空间不同账号/地域（Workspace.NotFound），
  // 依次尝试实例凭证与平台共享阿里云凭证，用能访问团队工作空间的那个。
  const creds: Array<{ ak: string; sk: string; securityToken?: string }> = [];
  try { const c = await requireProjectAgentCtx(projectId); creds.push({ ak: c.ak, sk: c.sk, securityToken: c.securityToken }); } catch { /* 无实例凭证 */ }
  // 共享凭证不可解密/AssumeRole 失败时跳过该凭证源（不整体失败）；全部凭证源不可用时走既有「凭证缺失」422
  const shared = await resolveAliyunCredContext().catch(() => null);
  if (shared?.ak && shared?.sk) creds.push(shared);
  if (!creds.length) throw new AdapterError('AgentCore 凭证缺失：请先接入 AgentCore 实例或配置阿里云共享 AK/SK');
  let lastErr: unknown = null;
  for (const c of creds) {
    try {
      const r = await appendAgentInstruction(row.region, row.workspace_id, leader.agentId, c.ak, c.sk, RESOURCE_MANIFEST_CLAUSE, RESOURCE_MANIFEST_MARKER, c.securityToken);
      // REQ-2026-1719（设计 §3.3 写入点 2）：注入成功 → 探测命中的 agentType 回写快照行（best-effort）
      await recordAgentType(row, leader.agentId, r.kind);
      return { injected: !r.alreadyPresent, alreadyPresent: r.alreadyPresent, agentType: r.kind, leaderAgentId: leader.agentId };
    } catch (e) { lastErr = e; }
  }
  throw lastErr instanceof Error ? lastErr : new AdapterError('注入纳管契约失败');
}

/** 读取项目全部已导入团队的 TL 提示词，检查是否已含纳管契约标记（不写入提示词，仅校验）。
 *  REQ-2026-1719：仅供 discovery-cache-service 后台计算调用（GET 请求路径零 AgentCore 远程调用）；
 *  快照已记录 agentType 时经 kindHint 单发快路径（双凭证源回落、错误文案、TeamContractStatus 结构不变）。 */
export async function getProjectTeamContractStatus(projectId: number): Promise<TeamContractStatus[]> {
  const rows = await query<TeamRow>(
    'SELECT * FROM project_agent_team WHERE project_id = $1 ORDER BY id', [projectId]);
  if (!rows.length) return [];

  const creds: Array<{ ak: string; sk: string; securityToken?: string }> = [];
  try { const c = await requireProjectAgentCtx(projectId); creds.push({ ak: c.ak, sk: c.sk, securityToken: c.securityToken }); } catch { /* 无实例凭证 */ }
  // 共享凭证不可解密/AssumeRole 失败时跳过该凭证源（不整体失败）；全部凭证源不可用时走既有「凭证缺失」422
  const shared = await resolveAliyunCredContext().catch(() => null);
  if (shared?.ak && shared?.sk) creds.push(shared);

  const out: TeamContractStatus[] = [];
  for (const row of rows) {
    const leader = (row.members?.agents || []).find(a => a.teamRole === 'LEADER');
    const base: TeamContractStatus = {
      teamId: row.team_id,
      teamName: row.team_name,
      leaderAgentId: leader?.agentId ?? null,
      injected: false,
    };
    if (!leader) { out.push({ ...base, error: '团队未配置 TL（LEADER 智能体）' }); continue; }
    if (!creds.length) { out.push({ ...base, error: 'AgentCore 凭证缺失，无法读取 TL 提示词' }); continue; }

    let lastErr: unknown = null;
    let checked = false;
    for (const c of creds) {
      try {
        // REQ-2026-1719（设计 §3.3）：快照 agentType 作 kindHint——命中时单次签名调用（原三连试探）；
        // 历史行缺省/hint 未命中 → adapter 内回落全试探，语义不变
        const prompt = await getAgentPrompt(row.region, row.workspace_id, leader.agentId, c.ak, c.sk, c.securityToken, leader.agentType);
        // 写入点 3：试探成功 → kind 回写快照行（仅变化时写，显式 updated_at，best-effort）
        await recordAgentType(row, leader.agentId, prompt.kind);
        out.push({ ...base, injected: prompt.instruction.includes(RESOURCE_MANIFEST_MARKER), agentType: prompt.kind });
        checked = true;
        break;
      } catch (e) { lastErr = e; }
    }
    if (!checked) out.push({ ...base, error: lastErr instanceof Error ? lastErr.message : '读取 TL 提示词失败' });
  }
  return out;
}

/** 团队导入成功后把工作空间 VPC 补录到项目云资源（同 VPC 幂等 upsert；失败不影响团队导入） */
async function recordWorkspaceVpc(
  projectId: number, region: string, workspaceId: string, ak: string, sk: string, securityToken?: string,
): Promise<void> {
  try {
    const workspaces = await listWorkspaces(region, ak, sk, securityToken);
    const ws = workspaces.find(w => w.wsId === workspaceId);
    if (!ws?.vpcId) return;
    const switches = ws.vSwitchIds.length ? 'vSwitch: ' + ws.vSwitchIds.join(', ') : null;
    await exec(
      `INSERT INTO cloud_resource (project_id, resource_type, region, instance_id, name, endpoint, vpc_id)
       VALUES ($1, 'vpc', $2, $3, $4, $5, $6)
       ON CONFLICT (project_id, resource_type, instance_id) DO UPDATE SET
         region = EXCLUDED.region, name = EXCLUDED.name, endpoint = EXCLUDED.endpoint, vpc_id = EXCLUDED.vpc_id, updated_at = NOW()`,
      [projectId, region, ws.vpcId, ws.name + ' · VPC', switches, ws.vpcId]);
  } catch { /* VPC 补录失败不阻断团队导入 */ }
}

/** 已导入团队列表 */
export async function listProjectTeams(projectId: number): Promise<ProjectAgentTeamDto[]> {
  const rows = await query<TeamRow>('SELECT * FROM project_agent_team WHERE project_id = $1 ORDER BY id', [projectId]);
  return rows.map(toDto);
}

/* ==================== REQ-2026-1538：团队成员快照刷新（「立即同步」项目级） ====================
 * 契约 docs/design/2026-12-16-req-2026-1538-team-member-sync-refresh.md §3.1（v1，提交 87e69b36）。
 * 逐已导入团队按行内 region/workspace_id/team_id 重取详情 → enrichAgentRoles → mergeManualRoles
 * （保留 roleSource:'manual'，REQ-2026-1041 D4）→ 仅写 members/team_name/updated_at 三个快照列（白名单）；
 * 凭证/验证列只读不动；单团队失败隔离不阻断其它团队；不注入纳管契约、不补录 VPC、
 * 不写 sync_snapshot/project_source（实例快照归 /api/agents/sync，引用清理归既有删除路径）。 */

export interface TeamRefreshItem {
  teamId: string;
  teamName: string;
  ok: boolean;
  /** 仅 ok:false：中文用户可读错误（AdapterError.message 等），不含凭证明文/密文 */
  error?: string;
  /** 仅 ok:true：刷新后智能体数 */
  agents?: number;
  /** 仅 ok:true：刷新后人类成员数 */
  users?: number;
}

export interface ProjectTeamsRefreshResult {
  /** 按行 id 序（与 listProjectTeams 同序） */
  results: TeamRefreshItem[];
  refreshed: number;
  failed: number;
}

/** 项目级团队成员快照刷新（REQ-2026-1538）：凭证按行内 instance 解析并按实例缓存
 *  （实例自有 → 平台共享回落，HD-WS-004 同源）；某实例凭证失败 → 该实例全部团队记 ok:false，
 *  不阻断其它实例；逐团队串行（控 QPS，仿 syncAgentcoreAgents），单团队失败隔离（错误随响应返回）。
 *  无锁 last-write-wins 幂等覆盖（仿 mergeAgentcoreSlice 先例）；每团队用当次 SELECT 行，
 *  缩小与 setAgentRole 的竞态窗口；防重入由前端按钮 disabled 承担。 */
export async function refreshProjectTeams(projectId: number): Promise<ProjectTeamsRefreshResult> {
  const rows = await query<TeamRow>('SELECT * FROM project_agent_team WHERE project_id = $1 ORDER BY id', [projectId]);
  const results: TeamRefreshItem[] = [];
  let refreshed = 0;
  let failed = 0;
  if (!rows.length) return { results, refreshed, failed };

  type Creds = { ak: string; sk: string; securityToken?: string };
  const credsCache = new Map<string, Creds | { error: string }>();
  for (const row of rows) {
    // 凭证按实例缓存（失败同样缓存，避免同实例逐团队重复解析）；仅影响该实例的团队
    let creds = credsCache.get(row.instance);
    if (!creds) {
      try { creds = await requireAgentcoreCreds(row.instance); }
      catch (e) { creds = { error: e instanceof Error ? e.message : String(e) }; }
      credsCache.set(row.instance, creds);
    }
    if ('error' in creds) {
      results.push({ teamId: row.team_id, teamName: row.team_name, ok: false, error: creds.error });
      failed++;
      continue;
    }
    try {
      const { ak, sk, securityToken } = creds;
      const detail = await getTeam(row.region, row.workspace_id, row.team_id, ak, sk, securityToken);
      const fresh = await enrichAgentRoles(row.region, row.workspace_id, detail.agents, ak, sk, securityToken);
      // users 无本地扩展字段，整体替换；agents 按 agentId 保留手工角色，平台已移除成员随 fresh 丢弃
      const members = { agents: mergeManualRoles(row.members?.agents, fresh), users: detail.users };
      // 写面白名单：仅 members/team_name/updated_at 三列；凭证/验证列一律不入 SET；
      // 显式 updated_at（AGENTS.md 无 ON UPDATE 触发器）；team_name 取 detail.name（与 importTeam 同口径不截断）
      await exec(
        'UPDATE project_agent_team SET members = $1::jsonb, team_name = $2, updated_at = NOW() WHERE id = $3',
        [JSON.stringify(members), detail.name, row.id]);
      results.push({ teamId: row.team_id, teamName: detail.name, ok: true, agents: members.agents.length, users: members.users.length });
      refreshed++;
    } catch (e) {
      // 单团队失败隔离：旧快照保留（不清空），错误随响应返回，continue 下一团队
      results.push({ teamId: row.team_id, teamName: row.team_name, ok: false, error: e instanceof Error ? e.message : String(e) });
      failed++;
    }
  }
  // REQ-2026-1719（设计 §3.2）：团队同步成功（任一团队刷新）→ 失效该项目 discovery 缓存
  if (refreshed > 0) invalidateDiscoveryCache(projectId);
  return { results, refreshed, failed };
}

/** 成员配置详情（REQ-2026-1544 设计 §2.2）：纯只读——本地 SELECT 校验归属 + AgentCore GET 聚合三区，
 *  零快照写入、零 AgentCore 写接口。团队/成员不存在 → 404（statusCode 透传通道，index.ts 既有先例）；
 *  凭证缺失/平台读取失败 → AdapterError（422）。团队行自带 region/workspace_id（HD-WS-004 单一事实源），
 *  不做 byAgent/global 推导；同 team_id 跨实例重复取导入序首行（getProjectTeamSendContextByTeamId 先例）。 */
export async function getProjectAgentConfig(
  projectId: number, teamId: string, agentId: string,
): Promise<AgentConfigDetail & { fetchedAt: string }> {
  const row = await queryOne<TeamRow>(
    'SELECT * FROM project_agent_team WHERE project_id = $1 AND team_id = $2 ORDER BY id LIMIT 1', [projectId, teamId]);
  if (!row) throw Object.assign(new Error('该团队未导入到此项目'), { statusCode: 404 });
  const agents = row.members?.agents || [];
  if (!agents.some(a => a.agentId === agentId)) {
    throw Object.assign(new Error('该智能体不是此团队成员（若为平台新增成员，请先重新导入团队）'), { statusCode: 404 });
  }
  // 凭证候选（复刻 injectTeamContract 只读先例）：实例自有 → 平台共享回落；跨账号 workspace 共享凭证兜底
  const creds: Array<{ ak: string; sk: string; securityToken?: string }> = [];
  try { const c = await requireProjectAgentCtx(projectId); creds.push({ ak: c.ak, sk: c.sk, securityToken: c.securityToken }); } catch { /* 无实例凭证 */ }
  const shared = await resolveAliyunCredContext().catch(() => null);
  if (shared?.ak && shared?.sk) creds.push(shared);
  if (!creds.length) throw new AdapterError('AgentCore 凭证缺失：请先在「系统配置」中接入 AgentCore 实例，或配置阿里云共享 AK/SK');
  let lastErr: unknown = null;
  for (const c of creds) {
    try {
      const detail = await getAgentConfigDetail(row.region, row.workspace_id, agentId, c.ak, c.sk, c.securityToken);
      return { ...detail, fetchedAt: new Date().toISOString() };
    } catch (e) { lastErr = e; }
  }
  throw lastErr;
}

/** 系统提示词写回（REQ-2026-1726 设计 §2.2）：全量替换语义，写路径复用既有 replaceAgentInstruction
 *  （REQ-2026-1724），不新造云端写路径。本地 SELECT 校验归属 + 基线哈希比对（409）+ 审计 event_log。
 *  顺序即错误优先级（设计 §4.4 矩阵）：团队/成员不存在 → 404（statusCode 透传，复刻 getProjectAgentConfig 先例）；
 *  凭证缺失 → AdapterError（422）；基线不一致 → 409（同通道，零写入零审计）；
 *  custom 拒写/平台失败 → adapter AdapterError（422，custom 文案逐字透传）。
 *  基线读与 adapter 内部重读为两次独立 GET，窗口内 last-write-wins（平台 PATCH 无 CAS，设计 §2.2 成文）。 */
export async function updateProjectAgentPrompt(
  projectId: number, teamId: string, agentId: string,
  instruction: string, baselineHash: string,
  operator: { id: number; username: string },
): Promise<{ changed: boolean; kind: AgentPromptKind; instructionHash: string; submittedAt: string }> {
  const start = Date.now();
  // 1) 团队行解析（同 team_id 跨实例取导入序首行，getProjectAgentConfig 先例）
  const row = await queryOne<TeamRow>(
    'SELECT * FROM project_agent_team WHERE project_id = $1 AND team_id = $2 ORDER BY id LIMIT 1', [projectId, teamId]);
  if (!row) throw Object.assign(new Error('该团队未导入到此项目'), { statusCode: 404 });
  // 2) 成员归属校验：写操作仅限当前项目已导入团队成员（本地快照为准，setAgentRole/getProjectAgentConfig 同口径）
  const target = (row.members?.agents || []).find(a => a.agentId === agentId);
  if (!target) {
    throw Object.assign(new Error('该智能体不是此团队成员（若为平台新增成员，请先重新导入团队）'), { statusCode: 404 });
  }
  // 3) 凭证候选（复刻 getProjectAgentConfig/injectTeamContract 双源先例）：实例自有 → 平台共享回落
  const creds: Array<{ ak: string; sk: string; securityToken?: string }> = [];
  try { const c = await requireProjectAgentCtx(projectId); creds.push({ ak: c.ak, sk: c.sk, securityToken: c.securityToken }); } catch { /* 无实例凭证 */ }
  const shared = await resolveAliyunCredContext().catch(() => null);
  if (shared?.ak && shared?.sk) creds.push(shared);
  if (!creds.length) throw new AdapterError('AgentCore 凭证缺失：请先在「系统配置」中接入 AgentCore 实例，或配置阿里云共享 AK/SK');
  // 4) 基线读：快照 agentType 作 kindHint（REQ-2026-1719 单发快路径；缺省/未命中 adapter 内回落全试探）
  let cur: { kind: AgentPromptKind; instruction: string } | null = null;
  let cred: { ak: string; sk: string; securityToken?: string } | null = null;
  let lastErr: unknown = null;
  for (const c of creds) {
    try {
      cur = await getAgentPrompt(row.region, row.workspace_id, agentId, c.ak, c.sk, c.securityToken, target.agentType);
      cred = c;
      break;
    } catch (e) { lastErr = e; }
  }
  if (!cur || !cred) throw lastErr;
  // 5) 基线比对（409）：不一致 → 零写入零审计；custom 在此步不特殊分支（不一致同样 409 先引导重读，设计 §4.6）
  const beforeHash = createHash('sha256').update(cur.instruction, 'utf8').digest('hex');
  if (beforeHash !== baselineHash) {
    throw Object.assign(new Error('提示词已被他人或平台修改（基线不一致），请重新加载最新内容后再编辑保存'), { statusCode: 409 });
  }
  // 6) 写回（复用既有 replaceAgentInstruction，不新造写路径）：custom → 422 拒写文案逐字透传；
  //    内容一致 → changed:false 零云调用（幂等）；否则 PATCH 仅携带 instruction 单字段。
  //    入参 instruction 已经路由 zod .trim()，服务层不再二次加工。
  const r = await replaceAgentInstruction(row.region, row.workspace_id, agentId, instruction, cred.ak, cred.sk, cred.securityToken);
  // 7) 类型回写（best-effort，复用 REQ-2026-1719 既有写入点：仅 agentType 单键，失败不阻断）
  await recordAgentType(row, agentId, r.kind);
  // 8) 审计（设计 §2.4）：仅成功路径（含幂等命中）落 event_log；payload 白名单十二键，
  //    绝不携带 instruction 原文/diff 原文/任何凭证值；best-effort 不阻断主流程（仿 mcp_setup 先例）
  const afterHash = createHash('sha256').update(instruction, 'utf8').digest('hex');
  const agentName = target.name || agentId;
  await recordEvent({
    source: 'agentcore',
    eventType: 'prompt_edit',
    refKey: `p${projectId}:prompt:${agentId}`,
    title: `编辑系统提示词 · ${agentName}（${agentId}）`,
    status: 'success',
    buildNo: null,
    durationMs: Date.now() - start,
    payload: {
      projectId, teamId, agentId, agentName, kind: r.kind,
      operatorId: operator.id, operatorUsername: operator.username,
      beforeLength: cur.instruction.length, afterLength: instruction.length,
      beforeHash, afterHash, changed: r.changed,
    },
    occurredAt: new Date(),
  }).catch(() => undefined);
  // 9) 返回（设计 §4.3）：仅五键包络由路由层补 ok；不含 instruction 原文与任何凭证
  return { changed: r.changed, kind: r.kind, instructionHash: afterHash, submittedAt: new Date().toISOString() };
}

export interface TeamSendContext {
  instance: string;
  region: string;
  workspaceId: string;
  teamId: string;
  teamName: string;
  members: TeamRow['members'];
  verifiedBy: string;
  accessToken: string;
  matrixUserId: string;
  matrixDomain: string;
}

/** 发送 Agent 任务所需的团队上下文（含解密后的 Matrix token）；无团队/凭证缺失均返回可展示错误。
 *  首团队语义逐字保留（REQ-2026-1545 设计 §2.1）：供 review 等非 dispatch 链路调用方；
 *  dispatch 链路按归属使用下方变体（byTeamId / resolveLeaderTeamRow / forQueue / forRequirement） */
export async function getProjectTeamSendContext(projectId: number): Promise<TeamSendContext> {
  const row = await queryOne<TeamRow>(
    'SELECT * FROM project_agent_team WHERE project_id = $1 ORDER BY id LIMIT 1', [projectId]);
  if (!row) throw new AdapterError('请先配置 Agent 团队');
  return buildTeamSendContext(row);
}

/** REQ-2026-1545（设计 §2.1）：按 AgentCore 团队注册 id（project_agent_team.team_id，tm-…）精确解析团队行。
 *  未导入 → 422；同 team_id 跨实例重复（uniq_pat_team=project+instance+team_id）→ ORDER BY id 取首行。
 *  REQ-2026-1558（设计 §3.2 C2，additive 第三参）：instance 非空 → (project,instance,team_id) 精确解析，
 *  跨实例同 team_id 不串单；NULL（旧数据）口径逐字不变 */
export async function getProjectTeamSendContextByTeamId(projectId: number, teamId: string, instance?: string | null): Promise<TeamSendContext> {
  const row = instance
    ? await queryOne<TeamRow>(
      'SELECT * FROM project_agent_team WHERE project_id = $1 AND instance = $2 AND team_id = $3 ORDER BY id LIMIT 1',
      [projectId, instance, teamId])
    : await queryOne<TeamRow>(
      'SELECT * FROM project_agent_team WHERE project_id = $1 AND team_id = $2 ORDER BY id LIMIT 1', [projectId, teamId]);
  if (!row) throw new AdapterError('指定团队未导入：请先在「Agent 管理」导入该团队');
  return buildTeamSendContext(row);
}

/** REQ-2026-1545（设计 §2.1/§4.2）：按 agent 归属解析 LEADER 团队行——全部已导入团队 ORDER BY id 扫描，
 *  返回第一个「该 agent 为 LEADER」的团队行；无命中返回 null（= 单兵目标）。
 *  多团队同 agentId 权威裁决原语：LEADER 身份优先于 WORKER，导入序首个 LEADER 命中 wins */
export async function resolveLeaderTeamRow(projectId: number, agentId: string): Promise<TeamRow | null> {
  const rows = await query<TeamRow>(
    'SELECT * FROM project_agent_team WHERE project_id = $1 ORDER BY id', [projectId]);
  for (const row of rows) {
    if ((row.members?.agents ?? []).some(a => a.agentId === agentId && a.teamRole === 'LEADER')) return row;
  }
  return null;
}

/** REQ-2026-1545（设计 §2.1/§2.8）：按队列行归属解析团队上下文——
 *  team_id 非空且团队行仍在 → 精确解析；team_id NULL（旧数据）或团队行已移除 → 回落首团队（与现网逐字一致） */
export async function getProjectTeamSendContextForQueue(projectId: number, teamId: string | null): Promise<TeamSendContext> {
  if (teamId) {
    const row = await queryOne<TeamRow>(
      'SELECT * FROM project_agent_team WHERE project_id = $1 AND team_id = $2 ORDER BY id LIMIT 1', [projectId, teamId]);
    if (row) return buildTeamSendContext(row);
  }
  return await getProjectTeamSendContext(projectId);
}

/** REQ-2026-1545（设计 §2.6）：按需求定位团队上下文——读队列行 team_id → forQueue 解析；
 *  无队列行（历史/已退出队列）→ 回落首团队。只读透传（team-task/blocked/对比）与视觉验收共用 */
export async function getProjectTeamSendContextForRequirement(projectId: number, requirementId: number): Promise<TeamSendContext> {
  const q = await queryOne<{ team_id: string | null }>(
    'SELECT team_id FROM requirement_queue WHERE project_id = $1 AND requirement_id = $2', [projectId, requirementId]);
  return await getProjectTeamSendContextForQueue(projectId, q?.team_id ?? null);
}

/* ---------------- REQ-2026-1558：任务环境绑定与统一解析（设计 §3.1，D1/D2） ---------------- */

/** 任务环境绑定（不可变身份快照；凭证/成员永远从团队行实时解析，绑定列不存凭证） */
export interface TaskBinding {
  acInstance: string;      // integration.name（key='agentcore'），AC 实例名
  region: string;
  workspaceId: string;
  teamId: string;          // AgentTeams 团队注册 id（tm-…）
  teamName: string;        // 绑定时团队名快照（仅展示，绝不用于路由）
  roomId: string | null;   // 任务室 id（执行行级绑定；队列级解析为 null）
  taskId: string | null;   // 已知团队任务 id（队列级尚未创建为 null）
  source: 'execution' | 'queue' | 'execution-latest' | 'legacy-team-id' | 'legacy-first-team';
}

/** 绑定完整 = ac_instance/workspace_id/region/team_id 四列全非 NULL（部分绑定视同未绑定，走 legacy 分支） */
interface BindingCols {
  ac_instance: string | null; workspace_id: string | null; region: string | null;
  team_id: string | null; team_name: string | null;
}
function bindingComplete(r: BindingCols): boolean {
  return !!(r.ac_instance && r.workspace_id && r.region && r.team_id);
}
function bindingFromCols(r: BindingCols, source: TaskBinding['source'], taskId: string | null, roomId: string | null): TaskBinding {
  return {
    acInstance: r.ac_instance!, region: r.region!, workspaceId: r.workspace_id!,
    teamId: r.team_id!, teamName: r.team_name ?? '', roomId, taskId, source,
  };
}
function bindingFromTeamRow(row: TeamRow, source: 'legacy-team-id' | 'legacy-first-team', taskId: string | null): TaskBinding {
  return {
    acInstance: row.instance, region: row.region, workspaceId: row.workspace_id,
    teamId: row.team_id, teamName: row.team_name, roomId: null, taskId, source,
  };
}

const EXEC_BINDING_COLS = 'ac_instance, workspace_id, region, team_id, team_name, room_id, task_id';

/** legacy 团队行定位（1545 forQueue 口径逐字）：team_id 非空 → 精确行（ORDER BY id 首行）；未命中/NULL → 首团队 */
async function locateLegacyTeamRow(projectId: number, teamId: string | null): Promise<TeamRow | undefined> {
  if (teamId) {
    const row = await queryOne<TeamRow>(
      'SELECT * FROM project_agent_team WHERE project_id = $1 AND team_id = $2 ORDER BY id LIMIT 1', [projectId, teamId]);
    if (row) return row;
  }
  return await queryOne<TeamRow>('SELECT * FROM project_agent_team WHERE project_id = $1 ORDER BY id LIMIT 1', [projectId]);
}

/** 按任务归属解析绑定（设计 §3.1 顺序逐字）：
 *  ① taskId 精确执行行 → ② 队列行 → ③ 最近绑定执行行 → ④ legacy 队列 team_id 团队行 → ⑤ legacy 首团队；
 *  全未命中且项目无团队 → null。已绑定行绝不因团队行缺失而回落（回落仅 legacy 分支）。 */
export async function resolveTaskBinding(
  projectId: number, requirementId: number, opts?: { taskId?: string | null },
): Promise<TaskBinding | null> {
  // ① 执行行（taskId 精确；uniq_req_exec 前缀命中，至多一行）
  if (opts?.taskId) {
    const r = await queryOne<BindingCols & { room_id: string | null; task_id: string }>(
      `SELECT ${EXEC_BINDING_COLS} FROM requirement_execution WHERE requirement_id = $1 AND channel = 'team' AND task_id = $2`,
      [requirementId, opts.taskId]);
    if (r && bindingComplete(r)) return bindingFromCols(r, 'execution', r.task_id, r.room_id ?? null);
  }
  // ② 队列行（在途/排队；退出队列后行消失 → ③ 承接）
  const q = await queryOne<BindingCols & { team_task_id: string | null }>(
    'SELECT ac_instance, workspace_id, region, team_id, team_name, team_task_id FROM requirement_queue WHERE project_id = $1 AND requirement_id = $2',
    [projectId, requirementId]);
  if (q && bindingComplete(q)) return bindingFromCols(q, 'queue', q.team_task_id ?? null, null);
  // ③ 最近绑定执行行（历史/已退出队列）
  const latest = await queryOne<BindingCols & { room_id: string | null; task_id: string }>(
    `SELECT ${EXEC_BINDING_COLS} FROM requirement_execution WHERE requirement_id = $1 AND channel = 'team' ` +
    'AND ac_instance IS NOT NULL AND workspace_id IS NOT NULL AND region IS NOT NULL AND team_id IS NOT NULL ORDER BY id DESC LIMIT 1',
    [requirementId]);
  if (latest && bindingComplete(latest)) return bindingFromCols(latest, 'execution-latest', latest.task_id, latest.room_id ?? null);
  // ④ legacy：队列行 team_id（绑定不完整旧数据）→ 1545 byTeamId 口径
  if (q?.team_id) {
    const row = await queryOne<TeamRow>(
      'SELECT * FROM project_agent_team WHERE project_id = $1 AND team_id = $2 ORDER BY id LIMIT 1', [projectId, q.team_id]);
    if (row) return bindingFromTeamRow(row, 'legacy-team-id', q.team_task_id ?? null);
  }
  // ⑤ legacy：首团队回落（仅未绑定旧数据；待核对清单由回填脚本承接）
  const first = await queryOne<TeamRow>('SELECT * FROM project_agent_team WHERE project_id = $1 ORDER BY id LIMIT 1', [projectId]);
  if (first) return bindingFromTeamRow(first, 'legacy-first-team', q?.team_task_id ?? null);
  return null;
}

/** 仅按 taskId 解析（复盘时间线用：prep 无 requirementId）。执行行 task_id 点查（ULID 全局唯一）；未命中 → null */
export async function resolveTaskBindingByTaskId(taskId: string): Promise<TaskBinding | null> {
  const r = await queryOne<BindingCols & { room_id: string | null; task_id: string; requirement_id: string }>(
    `SELECT ${EXEC_BINDING_COLS}, requirement_id FROM requirement_execution WHERE channel = 'team' AND task_id = $1 ORDER BY id DESC LIMIT 1`,
    [taskId]);
  if (r && bindingComplete(r)) return bindingFromCols(r, 'execution', r.task_id, r.room_id ?? null);
  return null;
}

/** 绑定 → 完整上游上下文（团队行实时凭证/成员 + 绑定实例凭证 + homeserver + Task API 基址） */
export interface BoundTaskContext {
  binding: TaskBinding;
  team: TeamSendContext;   // buildTeamSendContext(团队行)：accessToken/members/matrix 域实时
  ak: string; sk: string; securityToken?: string;  // requireAgentcoreCreds(binding.acInstance)
  homeserver: string;      // resolveHomeserverBase(binding.workspaceId, binding.region, …)，去尾斜杠
  taskApiBase: string;     // homeserver + '/agentteams-app'
}

/** 统一「按任务绑定解析原实例/原 workspace」上下文（设计 §3.1 行为契约）：
 *  - binding=null → 422「请先配置 Agent 团队」（现网首团队函数文案逐字）；
 *  - legacy-* → 现网 forQueue/forRequirement 回落行为逐字保留（含首团队回落）；
 *  - 已绑定 → 团队行 (project,instance,team_id) 实时解析（同一身份更新凭据自然生效）；
 *    团队行缺失 → W1 明确中文 422，绝不静默回落；workspace 不符 → 防御性 422；
 *  - 凭证 = requireAgentcoreCreds(绑定实例)（实例自有 → 平台共享回落），不再用当前项目实例。 */
export async function resolveBoundTaskContext(
  projectId: number, requirementId: number, opts?: { taskId?: string | null },
): Promise<BoundTaskContext> {
  const binding = await resolveTaskBinding(projectId, requirementId, opts);
  if (!binding) throw new AdapterError('请先配置 Agent 团队');
  return await buildBoundTaskContext(projectId, binding);
}

/** 已解析绑定 → 上游上下文（resolveBoundTaskContext 的后半段；monitorHead 先取 binding 判定 D4 分流后复用，避免二次解析） */
export async function buildBoundTaskContext(projectId: number, binding: TaskBinding): Promise<BoundTaskContext> {
  let row: TeamRow | undefined;
  if (binding.source === 'legacy-team-id' || binding.source === 'legacy-first-team') {
    row = await locateLegacyTeamRow(projectId, binding.source === 'legacy-team-id' ? binding.teamId : null);
    if (!row) throw new AdapterError('请先配置 Agent 团队');
  } else {
    row = await queryOne<TeamRow>(
      'SELECT * FROM project_agent_team WHERE project_id = $1 AND instance = $2 AND team_id = $3 ORDER BY id LIMIT 1',
      [projectId, binding.acInstance, binding.teamId]);
    if (!row) {
      throw new AdapterError(
        `原团队「${binding.teamName}」已不在本项目（实例 ${binding.acInstance}，工作空间 ${binding.workspaceId}）：` +
        '请在「Agent 管理」重新导入原实例下的该团队后再查询或操作原任务；系统不会自动改用当前环境');
    }
    if (String(row.workspace_id) !== binding.workspaceId) {
      throw new AdapterError('团队工作空间与任务绑定不一致（团队可能被重新导入到不同工作空间）：请在「Agent 管理」核对团队导入');
    }
  }
  const team = buildTeamSendContext(row);
  const { ak, sk, securityToken } = await requireAgentcoreCreds(binding.acInstance);
  // REQ-2026-1723 阶段二：resolveHomeserverBase 已接不变量缓存 + single-flight（agentcore-sso 缓存层）——
  // 同 workspace+region+凭证身份的并发/高频解析合并为至多一次实际外呼；TTL=0 配置即回退无缓存行为。
  // 缓存只覆盖解析结果（低频配置），不缓存任务状态/结果，也不缓存授权判定（门禁每请求照常）。
  const homeserver = (await resolveHomeserverBase(binding.workspaceId, binding.region, ak, sk, securityToken)).replace(/\/+$/, '');
  return { binding, team, ak, sk, securityToken, homeserver, taskApiBase: homeserver + '/agentteams-app' };
}

/** 行 → TeamSendContext 构建（凭证解密、matrix 域校验、LEADER 校验）：
 *  首团队函数与全部归属变体共用（REQ-2026-1545 设计 §2.1），错误文案/校验顺序逐字不变 */
function buildTeamSendContext(row: TeamRow): TeamSendContext {
  if (!row.access_token_cipher) {
    throw new AdapterError('Agent 团队登录凭证缺失：请在「Agent 管理」重新导入团队以完成 SSO 登录');
  }
  let auth: { accessToken?: string; userId?: string } = {};
  try {
    auth = JSON.parse(openSecret(row.access_token_cipher)) as typeof auth;
  } catch {
    throw new AdapterError('Agent 团队登录凭证无法解密：请重新导入团队');
  }
  const accessToken = String(auth.accessToken ?? '');
  if (!accessToken) throw new AdapterError('Agent 团队登录凭证缺失：请重新导入团队');
  const matrixDomain = String(row.matrix_domain ?? '');
  if (!matrixDomain) throw new AdapterError('Agent 团队缺少 Matrix 域信息：请重新导入团队');
  const members = row.members || { agents: [], users: [] };
  const leader = (members.agents || []).find(a => a.teamRole === 'LEADER');
  if (!leader) throw new AdapterError('Agent 团队未配置 TL（LEADER 智能体）');
  return {
    instance: row.instance,
    region: row.region,
    workspaceId: row.workspace_id,
    teamId: row.team_id,
    teamName: row.team_name,
    members,
    verifiedBy: row.verified_by,
    accessToken,
    matrixUserId: String(row.matrix_user_id || auth.userId || ''),
    matrixDomain,
  };
}

/** 移除某团队绑定；同时删除该团队下智能体成员在项目数据源中的引用（仅解除引用，不删除 AgentCore 平台上的智能体）。
 *  当前一个项目只对应一个 Agent 团队；移除最后一个团队时同步清理导入时自动补录的 VPC 资源 */
export async function removeProjectTeam(projectId: number, teamId: string): Promise<void> {
  // REQ-2026-1558（设计 §3.4 D9/C18）：在途守卫——存在绑定的 sent 队列条目或 running 团队执行行 → 422 拒绝移除
  //（不覆盖/删除在途任务依赖的原连接；历史绑定允许移除，后续查询降级为 W1 引导重新导入，不静默回落）
  const inflightQueue = await queryOne<{ n: string }>(
    "SELECT COUNT(*)::text AS n FROM requirement_queue WHERE project_id = $1 AND team_id = $2 AND status = 'sent'",
    [projectId, teamId]);
  const inflightExec = await queryOne<{ n: string }>(
    "SELECT COUNT(*)::text AS n FROM requirement_execution WHERE project_id = $1 AND channel = 'team' AND team_id = $2 AND outcome = 'running'",
    [projectId, teamId]);
  if (Number(inflightQueue?.n ?? 0) > 0 || Number(inflightExec?.n ?? 0) > 0) {
    throw new AdapterError('该团队仍有在途任务绑定，不能移除：请先等待任务完成/失败或取消任务后再移除（移除后历史任务将无法查询原环境）');
  }
  // 删除前先取出团队成员，用于解除其在项目数据源中的智能体引用
  const team = await queryOne<{ members: { agents?: { agentId: string }[] } | null }>(
    'SELECT members FROM project_agent_team WHERE project_id = $1 AND team_id = $2', [projectId, teamId]);

  await exec('DELETE FROM project_agent_team WHERE project_id = $1 AND team_id = $2', [projectId, teamId]);
  invalidateHomeserverCache(); // REQ-2026-1723：团队绑定移除，解析缓存全清（低频写点）

  // 解除该团队智能体成员的引用：项目数据源 project_source.agent.selected 中「同步实例 ac-<agentId>」与
  // 「团队成员 team-<teamId>-<agentId>」两种形态的 id 均对应这些智能体的引用，一并移除（不影响平台上的智能体本身）
  const agents = team?.members?.agents || [];
  if (agents.length) {
    const remove = new Set<string>();
    for (const a of agents) {
      remove.add('ac-' + a.agentId);
      remove.add('team-' + teamId + '-' + a.agentId);
    }
    const src = await queryOne<{ selected: unknown[] | string }>(
      "SELECT selected FROM project_source WHERE project_id = $1 AND kind = 'agent'", [projectId]);
    if (src) {
      const cur: unknown[] = Array.isArray(src.selected)
        ? src.selected
        : typeof src.selected === 'string' ? JSON.parse(src.selected || '[]') : [];
      const next = cur.filter(x => !remove.has(String(x)));
      // updated_at 显式刷新（AGENTS.md DB 规范；REQ-2026-1014 project_source 补列配套）
      await query(
        "UPDATE project_source SET selected = $1::jsonb, updated_at = NOW() WHERE project_id = $2 AND kind = 'agent'",
        [JSON.stringify(next), projectId]);
    }
  }

  const left = await queryOne<{ n: string }>(
    'SELECT COUNT(*) AS n FROM project_agent_team WHERE project_id = $1', [projectId]);
  if (Number(left?.n ?? 0) === 0) {
    await exec("DELETE FROM cloud_resource WHERE project_id = $1 AND resource_type = 'vpc'", [projectId]);
  }

  // REQ-2026-1719（设计 §3.2）：团队删除成功 → 失效该项目 discovery 缓存
  invalidateDiscoveryCache(projectId);
}

/* ==================== REQ-2026-1521（UI-01 G1）：项目 Agent 在线状态/当前任务聚合 ====================
 * 设计 docs/design/2026-12-15-ui-01-agentcore-design-system-refactor.md §4.3。
 * 纯 DB + 内存快照聚合（零远程调用、零写入）：首页运行工位/团队在线徽标/成员工作状态与当前任务。
 * 项目隔离：团队成员按 project_id 取；单兵任务经 requirement.project_id 过滤；团队队列按 project_id 过滤。 */

export interface AgentStatusCurrentTask {
  kind: 'solo' | 'team';
  /** 任务标识：单兵='#'+agent_task.id（REQ-2026-1508 展示口径）；团队=完整 AgentTeams taskId（ULID 原样） */
  taskId: string;
  requirementId: number;
  requirementCode: string;
  title: string;
  /** 需求当前 status（REQ_STATUS 同源） */
  stage: string;
  /** REQ-2026-1527：任务角色——单兵恒 executor；团队挂 TL=leader（统筹观测）、挂真实执行成员=executor；
   *  执行人恰为 TL 本人时仅一条 currentTask（taskRole=leader，不重复挂两条） */
  taskRole: 'leader' | 'executor';
}

export interface AgentStatusMember {
  agentId: string;
  name: string;
  role: string | null;
  roleSource: 'auto' | 'manual';
  /** REQ-2026-1527：团队角色（LEADER/WORKER）——团队导入快照 teamRole 原样透传，缺失防御 null */
  teamRole: string | null;
  online: boolean;
  /** 归一状态：running | stopped | error | deploying（与前端 normalizeAgentStatus 逐字同规则） */
  status: string;
  /** 平台原始状态（快照缺失/成员未同步时回落团队快照值） */
  rawStatus: string;
  currentTask: AgentStatusCurrentTask | null;
}

export interface AgentStatusTeam {
  teamId: string;
  teamName: string;
  onlineCount: number;
  totalCount: number;
  errorCount: number;
  /** 实例快照缺失或任一成员未命中快照（回落团队导入快照）时为 true */
  stale: boolean;
  members: AgentStatusMember[];
}

export interface ProjectAgentStatus {
  projectId: number;
  generatedAt: string;
  teams: AgentStatusTeam[];
}

/** 归一口径逐字镜像前端 views-agent.js normalizeAgentStatus：
 *  run→running / stop|pause→stopped / err|fail→error / 其它→deploying */
function normalizeAgentStatus(raw: string): 'running' | 'stopped' | 'error' | 'deploying' {
  return /^run/i.test(raw) ? 'running' : /stop|pause/i.test(raw) ? 'stopped' : /err|fail/i.test(raw) ? 'error' : 'deploying';
}

/** G1 聚合入口（设计 §4.3）：在线=归一 running/deploying；error 单独计异常。
 *  当前任务：单兵=该成员最新 running 且关联需求的 agent_task（taskRole=executor）；
 *  团队=本项目 sent 队列条目（REQ-2026-1545：team_id 精确匹配优先 → team_name 次之 → 首团队兜底；
 *  旧数据 team_id NULL 口径不变）。REQ-2026-1527 归属修复：不再「sent 条目恒挂 TL」——
 *  ① TL 获一条 taskRole=leader 统筹候选（取本团队最近一条 sent，与现 latestSent 同式）；
 *  ② 执行人缓存（readTeamTaskExecutor）命中且非 TL 时，该执行成员获一条 taskRole=executor 候选；
 *  ③ 缓存缺失（重启窗口/上游无执行信息/子任务全终态聚合窗口）不伪造执行人，仅 TL 持统筹候选
 *    （该需求在 G3 侧 executorPending=true 待确认）。
 *  多任务仲裁：每成员多条 sent 候选取最近一条（sentRows 已 sent_at DESC NULLS LAST, id DESC）；
 *  随后与单兵候选按既有「最近 wins」（sent_at/created_at 新者胜，相等取团队）仲裁，公式逐字不变。
 *  在线率（online/status/rawStatus/onlineCount/errorCount/stale）口径零改动，与任务归属独立。 */
export async function getProjectAgentStatus(projectId: number): Promise<ProjectAgentStatus> {
  const teams = await query<TeamRow>('SELECT * FROM project_agent_team WHERE project_id = $1 ORDER BY id', [projectId]);
  const generatedAt = new Date().toISOString();
  if (!teams.length) return { projectId, generatedAt, teams: [] };

  // 实例快照（DB sync_snapshot 缓存，零远程）：按实例去重读取
  const instances = [...new Set(teams.map(t => t.instance))];
  const snaps = new Map<string, AgentcoreSnapshotData | null>();
  await Promise.all(instances.map(async inst => {
    const s = await getSnapshot(inst).catch(() => null);
    const data = s?.data as AgentcoreSnapshotData | undefined;
    snaps.set(inst, data && Array.isArray(data.agents) ? data : null);
  }));

  const agentIds = [...new Set(teams.flatMap(t => (t.members?.agents ?? []).map(a => a.agentId)))];
  // 单兵：每 (instance, agent_id) 最新 running 且关联本项目需求的任务（JOIN requirement 保证项目隔离）
  const soloRows = agentIds.length ? await query<{
    instance: string; agent_id: string; task_id: string; requirement_id: string;
    created_at: string; code: string; title: string; status: string;
  }>(
    'SELECT DISTINCT ON (t.instance, t.agent_id) t.instance, t.agent_id, t.id AS task_id, t.requirement_id, t.created_at, ' +
    'r.code, r.title, r.status ' +
    'FROM agent_task t JOIN requirement r ON r.id = t.requirement_id ' +
    "WHERE t.status = 'running' AND r.project_id = $1 AND t.agent_id = ANY($2::varchar[]) " +
    'ORDER BY t.instance, t.agent_id, t.id DESC',
    [projectId, agentIds]) : [];
  const soloByKey = new Map(soloRows.map(r => [JSON.stringify([r.instance, r.agent_id]), r]));

  // 团队：本项目 sent 队列条目（每团队取最近一条；REQ-2026-1545 设计 §2.7：team_id 精确匹配优先 →
  // team_name 匹配次之 → 首团队兜底；旧数据 team_id NULL 走 team_name/首团队，与现网逐字一致）
  const sentRows = await query<{
    team_id: string | null; team_name: string | null; team_task_id: string; requirement_id: string;
    sent_at: string | null; code: string; title: string; status: string;
  }>(
    'SELECT q.team_id, q.team_name, q.team_task_id, q.requirement_id, q.sent_at, r.code, r.title, r.status ' +
    'FROM requirement_queue q JOIN requirement r ON r.id = q.requirement_id ' +
    "WHERE q.project_id = $1 AND q.status = 'sent' AND q.team_task_id IS NOT NULL " +
    'ORDER BY q.sent_at DESC NULLS LAST, q.id DESC',
    [projectId]);

  const out: AgentStatusTeam[] = teams.map((t, teamIdx) => {
    const snap = snaps.get(t.instance) ?? null;
    // 快照按 (region, workspaceId) 切片匹配本团队（多 ws 快照防串）
    const snapAgents = new Map((snap?.agents ?? [])
      .filter(a => a.workspaceId === t.workspace_id && a.region === t.region)
      .map(a => [a.agentId, a]));
    const agents = t.members?.agents ?? [];
    let stale = !snap;
    // 本团队的 sent 条目（REQ-2026-1545）：team_id 精确匹配优先；旧数据（team_id NULL）按 team_name
    // 匹配、无 team_name 回落首团队（升级前派发恒指向首团队 TL，口径逐字保留）
    const teamSent = sentRows.filter(r => r.team_id
      ? r.team_id === t.team_id
      : (r.team_name ? r.team_name === t.team_name : teamIdx === 0));
    const leader = agents.find(a => a.teamRole === 'LEADER');
    // REQ-2026-1527：TL 统筹候选=本团队最近一条 sent（teamSent 已 sent_at DESC NULLS LAST, id DESC，
    // 首条即最近，与现 latestSent 同式）；需求阶段仍取 requirement.status
    const leaderSent = teamSent[0];
    // REQ-2026-1527：执行成员候选——执行人缓存命中且非 TL 时归属真实执行成员；每成员取最近一条。
    // 缓存缺失/执行人不在团队快照 → 不伪造执行人 currentTask（仅 TL 持统筹候选，G3 侧待确认）
    const executorSent = new Map<string, typeof teamSent[number]>();
    for (const row of teamSent) {
      const obs = readTeamTaskExecutor(row.team_task_id);
      if (!obs) continue;
      // agentId 优先、displayName 退化匹配团队快照（与 syncStageFromTask/G3 同式）
      let m = obs.agentId ? agents.find(a => a.agentId === obs.agentId) : undefined;
      if (!m && obs.displayName) m = agents.find(a => a.name === obs.displayName);
      if (!m) continue;
      if (leader && m.agentId === leader.agentId) continue; // TL 亲自执行 → 仅一条统筹 currentTask，不重复挂
      if (!executorSent.has(m.agentId)) executorSent.set(m.agentId, row); // 首条命中即该成员最近一条
    }

    const members: AgentStatusMember[] = agents.map(a => {
      const live = snapAgents.get(a.agentId);
      if (!live) stale = true;
      const rawStatus = String(live?.status ?? a.status ?? '');
      const status = normalizeAgentStatus(rawStatus);
      const online = status === 'running' || status === 'deploying';

      const solo = soloByKey.get(JSON.stringify([t.instance, a.agentId]));
      // REQ-2026-1527：TL=统筹候选（leader）；其余成员=执行人候选（executor）
      const isLeader = !!leader && leader.agentId === a.agentId;
      const team = isLeader ? leaderSent : executorSent.get(a.agentId);
      const teamTaskRole: 'leader' | 'executor' = isLeader ? 'leader' : 'executor';
      let currentTask: AgentStatusCurrentTask | null = null;
      if (solo && team) {
        const teamTs = new Date(team.sent_at ?? 0).getTime();
        const soloTs = new Date(solo.created_at).getTime();
        currentTask = teamTs >= soloTs ? teamCurrentTask(team, teamTaskRole) : soloCurrentTask(solo);
      } else if (team) {
        currentTask = teamCurrentTask(team, teamTaskRole);
      } else if (solo) {
        currentTask = soloCurrentTask(solo);
      }
      return {
        agentId: a.agentId, name: a.name, role: a.role ?? null, roleSource: a.roleSource ?? 'auto',
        teamRole: a.teamRole || null,
        online, status, rawStatus, currentTask,
      };
    });
    return {
      teamId: t.team_id, teamName: t.team_name,
      onlineCount: members.filter(m => m.online).length,
      totalCount: members.length,
      errorCount: members.filter(m => m.status === 'error').length,
      stale, members,
    };
  });
  return { projectId, generatedAt, teams: out };
}

function soloCurrentTask(r: { task_id: string; requirement_id: string; code: string; title: string; status: string }): AgentStatusCurrentTask {
  return {
    kind: 'solo', taskId: '#' + r.task_id, requirementId: Number(r.requirement_id),
    requirementCode: r.code, title: r.title, stage: r.status,
    taskRole: 'executor', // REQ-2026-1527：单兵任务恒 executor
  };
}

function teamCurrentTask(
  r: { team_task_id: string; requirement_id: string; code: string; title: string; status: string },
  taskRole: 'leader' | 'executor',
): AgentStatusCurrentTask {
  return {
    kind: 'team', taskId: r.team_task_id, requirementId: Number(r.requirement_id),
    requirementCode: r.code, title: r.title, stage: r.status,
    taskRole, // REQ-2026-1527：TL 统筹=leader；真实执行成员=executor
  };
}
