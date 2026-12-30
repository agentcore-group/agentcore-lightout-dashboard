import { exec, query, queryOne } from '../db/pool';
import { listIntegrations, openStoredSecrets } from './integration-service';
import { requireAgentcoreCreds, requireProjectAgentCtx } from './agent-team-service';
import { AdapterError } from '../domain/ports';
import { createProject, listProjects } from '../adapters/gitlab';
import {
  listCodeArtsRepos, listCodeArtsResources, listCodeArtsRuns as listCodeArtsRunsAdapter,
  parseCodeArtsConfig, parseCodeArtsSecrets, parseCodeArtsResourceId,
  type CodeArtsRun,
} from '../adapters/codearts';
import {
  GITEA_FAMILY, listGiteaRepos, parseGiteaConfig, parseGiteaSecrets, type GiteaFamilyKey,
} from '../adapters/gitea';
import { listCustomAgents, listManagedAgents, listServiceEndpoints, type AgentcoreAgent, type AgentcoreEndpoint } from '../adapters/agentcore';
import { createRegionRepo, getRegionPipelineJobRunLog, getRegionPipelineRun, listRegionPipelineRuns, listRegionPipelines, listRegionProjects, listRegionRepos, runRegionPipeline, type YunxiaoRegionProject, type YunxiaoRegionRun } from '../adapters/yunxiao';
import { requireYunxiao } from './yunxiao-credential-service';
import type { UpsertCount } from './external-requirement-service';

export interface SnapshotMeta {
  key: string;
  source: string;
  itemCount: number;
  syncedAt: string | null;
  lastError: string | null;
  /** 需求同步额外返回的入库统计（其它系统不返回） */
  upserted?: UpsertCount;
}

/** 统一同步骨架：拉取 → 落快照；失败落错误记录并上抛（快照页可见失败原因与时间） */
async function runSync(
  key: string, source: string, fetch: () => Promise<unknown>,
  onData?: (data: unknown) => Promise<void>,
): Promise<SnapshotMeta> {
  try {
    const data = await fetch();
    await upsertSnapshot(key, source, data);
    // 快照落库后再写需求实体表；失败上抛，让同步结果如实反映入库异常
    if (onData) await onData(data);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await upsertError(key, source, msg).catch(() => undefined);
    throw e;
  }
  return (await readMeta(key))!;
}

/** 快照元数据（不含 data） */
async function readMeta(key: string): Promise<SnapshotMeta | null> {
  const r = await queryOne<Record<string, unknown>>(
    'SELECT "key", source, item_count, synced_at, last_error FROM sync_snapshot WHERE "key" = $1', [key]);
  if (!r) return null;
  return {
    key: String(r.key),
    source: String(r.source),
    itemCount: Number(r.item_count),
    syncedAt: r.synced_at ? new Date(r.synced_at as string).toISOString() : null,
    lastError: r.last_error ? String(r.last_error) : null,
  };
}

export async function upsertSnapshot(key: string, source: string, data: unknown): Promise<void> {
  const d = data as { agents?: unknown[] };
  const count = Array.isArray(data) ? data.length : Array.isArray(d?.agents) ? d.agents.length : 0;
  await exec(
    'INSERT INTO sync_snapshot ("key", source, data, item_count, synced_at) VALUES ($1, $2, $3::jsonb, $4, NOW()) ' +
    'ON CONFLICT ("key") DO UPDATE SET source = EXCLUDED.source, data = EXCLUDED.data, item_count = EXCLUDED.item_count, ' +
    'last_error = NULL, synced_at = NOW()',
    [key, source, JSON.stringify(data), count]);
}

/** 同步失败也落一条错误记录，让前端能看到失败原因与时间。
 *  首次失败（无历史成功快照）时 synced_at 置 NULL，避免前端误显示“最近同步 X 分钟前”；
 *  已有成功快照后再失败则保留旧数据与旧 synced_at，仅覆盖 last_error。 */
async function upsertError(key: string, source: string, msg: string): Promise<void> {
  await exec(
    'INSERT INTO sync_snapshot ("key", source, data, item_count, last_error, synced_at) VALUES ($1, $2, \'[]\'::jsonb, 0, $3, NULL) ' +
    'ON CONFLICT ("key") DO UPDATE SET source = EXCLUDED.source, last_error = EXCLUDED.last_error',
    [key, source, msg]);
}

interface Ctx { config: Record<string, unknown>; secrets: Record<string, string>; }

/** 组装调用上下文：集成必须已连接，否则给出可操作提示；name 为实例名（缺省 = key 即默认实例） */
export async function requireCtx(key: string, label: string, name?: string): Promise<Ctx> {
  const inst = name && name.trim() ? name.trim() : key;
  const all = await listIntegrations();
  const it = all.find(x => x.key === key && x.name === inst);
  if (!it || it.status !== 'connected') {
    throw new AdapterError(`${label}${inst === key ? '' : `（实例 ${inst}）`}尚未接入：请先在「系统配置」中完成接入后再同步`);
  }
  let secrets: Record<string, string> | null;
  try {
    secrets = await openStoredSecrets(inst);
  } catch {
    // SECRET_MASTER_KEY 变更会导致旧密文无法解密：翻译成用户可操作的 422，而非 500
    throw new AdapterError(`${label}已存凭证无法解密（SECRET_MASTER_KEY 可能已变更）：请到「系统配置」重新保存该集成凭证`);
  }
  if (!secrets) throw new AdapterError(`${label}凭证读取失败：请重新在「系统配置」中保存凭证`);
  return { config: it.config, secrets };
}

/* ---------------- GitLab 仓库 ---------------- */

/** 同步 GitLab 仓库；instance 为实例名（缺省 = 默认实例 'gitlab'），快照 key 即实例名 */
export async function syncGitlabRepos(instance?: string): Promise<SnapshotMeta> {
  const key = instance && instance.trim() ? instance.trim() : 'gitlab';
  return runSync(key, 'gitlab', async () => {
    const ctx = await requireCtx('gitlab', 'GitLab', instance);
    const base = String(ctx.config.baseUrl ?? '').replace(/\/+$/, '');
    // 同步范围（REQ-2026-1702）：仅 'all' 放宽为全部可访问项目；缺失/非法值按 'membership' 处理，
    // 保持存量实例 membership=true 原有行为
    const syncScope = ctx.config.syncScope === 'all' ? 'all' : 'membership';
    return listProjects(base, ctx.secrets.pat, syncScope);
  });
}

/* ---------------- AgentCore 智能体 ---------------- */

/** 单 ws 命中（byProject / byAgent 入口）：实例 + region/ws + 已解析凭证 */
export interface AgentcoreWorkspaceHit {
  instance: string;
  region: string;
  workspaceId: string;
  ak: string;
  sk: string;
  /** STS 临时凭证 SecurityToken（平台共享凭证 ramRole 模式；ak/实例自有缺省，签名行为不变） */
  securityToken?: string;
}

/** 多 ws 集合（global 入口）：实例名下团队 (region,workspaceId) 去重、排序稳定 */
export interface AgentcoreGlobalCtx {
  instance: string;
  ak: string;
  sk: string;
  securityToken?: string;
  workspaces: { region: string; workspaceId: string }[];
}

export type AgentcoreWorkspaceInput =
  | { mode: 'byProject'; projectId: number }
  | { mode: 'byAgent'; agentId: string; instance?: string }
  | { mode: 'global'; instance?: string };

/** AgentCore 快照 data 形状（HD-WS-004）：顶层多 ws 集合 + agent/endpoint 带 region/ws 标签 */
export interface AgentcoreSnapshotData {
  workspaces: { region: string; workspaceId: string }[];
  agents: AgentcoreAgent[];
  endpoints: AgentcoreEndpoint[];
  /** 部分工作空间同步失败时的告警（不阻断整体） */
  warnings?: string[];
}

/** byProject：项目已导入团队（最早导入）+ 项目绑定实例凭证；无团队 → 引导导入（不再回落实例 config） */
async function workspaceByProject(projectId: number): Promise<AgentcoreWorkspaceHit> {
  const team = await queryOne<{ instance: string; region: string; workspace_id: string }>(
    'SELECT instance, region, workspace_id FROM project_agent_team WHERE project_id = $1 ORDER BY id LIMIT 1', [projectId]);
  if (!team) {
    throw new AdapterError('该项目尚未导入 Agent 团队：请先在「Agent 管理」导入团队后再同步/下发（工作空间由团队推导）');
  }
  // 实例名以项目 agent 源绑定为准（缺省 agentcore）；凭证 = 实例自有 → 共享回落
  const { instance, ak, sk, securityToken } = await requireProjectAgentCtx(projectId);
  return { instance, region: String(team.region).trim(), workspaceId: String(team.workspace_id).trim(), ak, sk, securityToken };
}

/** byAgent：跨项目扫团队成员 jsonb 反查智能体所在团队；多命中取最早导入，可选实例过滤优先 */
async function workspaceByAgent(agentId: string, instance?: string): Promise<AgentcoreWorkspaceHit> {
  // jsonb @> 包含语义：agents 数组任一元素含该 agentId 即命中（参数化构造，无注入面）
  const containment = JSON.stringify({ agents: [{ agentId }] });
  const inst = instance && instance.trim() ? instance.trim() : null;
  const team = await queryOne<{ instance: string; region: string; workspace_id: string }>(
    'SELECT instance, region, workspace_id FROM project_agent_team ' +
    'WHERE members @> $1::jsonb AND ($2::text IS NULL OR instance = $2) ORDER BY id LIMIT 1',
    [containment, inst]);
  if (!team) {
    throw new AdapterError('该智能体不属于任何已导入团队，请先导入其所在团队');
  }
  // 实例名以团队行为准（可纠正前端传入的实例名）；凭证 = 实例自有 → 共享回落
  const { ak, sk, securityToken } = await requireAgentcoreCreds(team.instance);
  return { instance: team.instance, region: String(team.region).trim(), workspaceId: String(team.workspace_id).trim(), ak, sk, securityToken };
}

/** global：实例名下全部团队的 (region,workspaceId) 去重集合；不做跨实例聚合（快照按实例隔离） */
async function workspaceGlobal(instance?: string): Promise<AgentcoreGlobalCtx> {
  const inst = instance && instance.trim() ? instance.trim() : 'agentcore';
  const rows = await query<{ region: string; workspace_id: string }>(
    'SELECT DISTINCT region, workspace_id FROM project_agent_team WHERE instance = $1 ORDER BY region, workspace_id', [inst]);
  if (!rows.length) {
    throw new AdapterError('该实例名下尚无已导入的 Agent 团队：请先在项目「Agent 管理」导入团队（工作空间由团队推导）');
  }
  const { ak, sk, securityToken } = await requireAgentcoreCreds(inst);
  return {
    instance: inst, ak, sk, securityToken,
    workspaces: rows.map(r => ({ region: String(r.region).trim(), workspaceId: String(r.workspace_id).trim() })),
  };
}

/** 统一解析器（HD-WS-004）：workspace/region 单一事实源 = 已导入团队（project_agent_team），三入口 */
export async function resolveAgentcoreWorkspace(input: { mode: 'byProject'; projectId: number }): Promise<AgentcoreWorkspaceHit>;
export async function resolveAgentcoreWorkspace(input: { mode: 'byAgent'; agentId: string; instance?: string }): Promise<AgentcoreWorkspaceHit>;
export async function resolveAgentcoreWorkspace(input: { mode: 'global'; instance?: string }): Promise<AgentcoreGlobalCtx>;
export async function resolveAgentcoreWorkspace(input: AgentcoreWorkspaceInput): Promise<AgentcoreWorkspaceHit | AgentcoreGlobalCtx> {
  switch (input.mode) {
    case 'byProject': return workspaceByProject(input.projectId);
    case 'byAgent': return workspaceByAgent(input.agentId, input.instance);
    case 'global': return workspaceGlobal(input.instance);
  }
}

/** 单 ws 切片拉取：managed 失败 = 切片失败（上抛）；custom/endpoints best-effort（既有语义保留） */
async function fetchAgentcoreSlice(region: string, workspaceId: string, ak: string, sk: string, securityToken?: string):
  Promise<{ agents: AgentcoreAgent[]; endpoints: AgentcoreEndpoint[] }> {
  const [managed, custom, endpoints] = await Promise.all([
    listManagedAgents(region, workspaceId, ak, sk, securityToken),
    listCustomAgents(region, workspaceId, ak, sk, securityToken).catch(() => [] as AgentcoreAgent[]),
    listServiceEndpoints(region, workspaceId, ak, sk, securityToken).catch(() => [] as AgentcoreEndpoint[]),
  ]);
  return { agents: [...managed, ...custom], endpoints };
}

/** 全局同步：凭证支持共享回落（无需接入实例）；global() 集合逐 (region,ws) 拉取合并；
 *  单 ws 失败记 warnings 不阻断整体；全部 ws 失败才上抛（快照页可见失败原因）。 */
export async function syncAgentcoreAgents(instance?: string): Promise<SnapshotMeta> {
  const key = instance && instance.trim() ? instance.trim() : 'agentcore';
  return runSync(key, 'agentcore', async () => {
    const g = await resolveAgentcoreWorkspace({ mode: 'global', instance: key });
    const agents: AgentcoreAgent[] = [];
    const endpoints: AgentcoreEndpoint[] = [];
    const warnings: string[] = [];
    // 串行 ws 循环控制 QPS；ws 内三路并发（fetchAgentcoreSlice）
    for (const ws of g.workspaces) {
      try {
        const slice = await fetchAgentcoreSlice(ws.region, ws.workspaceId, g.ak, g.sk, g.securityToken);
        agents.push(...slice.agents);
        endpoints.push(...slice.endpoints);
      } catch (e) {
        warnings.push(`工作空间 ${ws.workspaceId}（${ws.region}）同步失败：${e instanceof Error ? e.message : String(e)}`);
      }
    }
    if (warnings.length === g.workspaces.length) {
      throw new AdapterError('所有工作空间同步失败：' + warnings.join('；'));
    }
    const data: AgentcoreSnapshotData = { workspaces: g.workspaces, agents, endpoints };
    if (warnings.length) data.warnings = warnings;
    return data;
  });
}

/** 项目级 AgentCore 运行上下文（下发需求/自动同步共用） */
export interface AgentcoreRuntime {
  instance: string;
  region: string;
  workspaceId: string;
  ak: string;
  sk: string;
  securityToken?: string;
}

/**
 * 解析项目级 AgentCore 运行上下文：byProject 入口薄包装（HD-WS-004）。
 *  实例名 = 项目 agent 源 provider（缺省 agentcore）；凭证 = 实例自有 → 共享回落；
 *  region/workspaceId = 项目已导入团队（单一事实源）；无团队 → 明确 422 引导导入，不再回落实例 config。
 * 实例未接入（idle）但已导入团队 + 配置共享 AK/SK 的场景可正常同步/下发。
 */
export async function resolveProjectAgentcoreRuntime(projectId: number): Promise<AgentcoreRuntime> {
  return resolveAgentcoreWorkspace({ mode: 'byProject', projectId });
}

/** 切片合并：剔除同 (region,workspaceId) 的旧 agents/endpoints/warnings 后追加新切片；workspaces 取去重并集。
 *  旧形状/无快照 → 直接以本切片构建新形状快照。并发语义 last-write-wins（只读拉取 + 幂等覆盖，不引入锁）。 */
function mergeAgentcoreSlice(
  prevData: unknown,
  ws: { region: string; workspaceId: string },
  slice: { agents: AgentcoreAgent[]; endpoints: AgentcoreEndpoint[] },
): AgentcoreSnapshotData {
  const prev = (prevData && typeof prevData === 'object' && Array.isArray((prevData as AgentcoreSnapshotData).workspaces))
    ? prevData as AgentcoreSnapshotData : null;
  const sameWs = (x: { region?: string; workspaceId?: string }) =>
    String(x?.region ?? '') === ws.region && String(x?.workspaceId ?? '') === ws.workspaceId;
  const agents = [...(prev?.agents ?? []).filter(a => !sameWs(a)), ...slice.agents];
  const endpoints = [...(prev?.endpoints ?? []).filter(e => !sameWs(e)), ...slice.endpoints];
  const wsKey = (w: { region: string; workspaceId: string }) => w.region + '/' + w.workspaceId;
  const workspaces = [...(prev?.workspaces ?? []).filter(w => wsKey(w) !== wsKey(ws)), ws]
    .sort((a, b) => (wsKey(a) < wsKey(b) ? -1 : wsKey(a) > wsKey(b) ? 1 : 0));
  // warnings 以「工作空间 <wsId>（<region>）」前缀标识：剔除本 ws 旧条目，保留其它 ws
  const prefix = `工作空间 ${ws.workspaceId}（${ws.region}）`;
  const warnings = (prev?.warnings ?? []).filter(w => !w.startsWith(prefix));
  const data: AgentcoreSnapshotData = { workspaces, agents, endpoints };
  if (warnings.length) data.warnings = warnings;
  return data;
}

/** 按项目上下文同步（下发需求时自动兜底）。
 *  REQ-2026-1558（设计 §3.2 C19/D10）：覆盖项目全部已导入团队的 (instance,region,workspace) 去重切片，
 *  按实例分组 runSync；逐切片失败隔离 warnings（单环境异常不影响其他环境，旧环境快照保持新鲜——
 *  复盘 reviewer 定位/agent 快照消费依赖），全部失败才上抛（全局同步同口径）。
 *  返回项目 agent 源主实例 meta（主实例失败时回落首个成功实例；调用方均只 await 不消费返回值）。 */
export async function syncAgentcoreAgentsForProject(projectId: number): Promise<SnapshotMeta> {
  const rt = await resolveProjectAgentcoreRuntime(projectId);
  const rows = await query<{ instance: string; region: string; workspace_id: string }>(
    'SELECT DISTINCT instance, region, workspace_id FROM project_agent_team WHERE project_id = $1 ORDER BY instance, region, workspace_id',
    [projectId]);
  const byInstance = new Map<string, Array<{ region: string; workspace_id: string }>>();
  for (const r of rows) {
    const list = byInstance.get(r.instance) ?? [];
    list.push({ region: r.region, workspace_id: r.workspace_id });
    byInstance.set(r.instance, list);
  }
  // 主实例恒在列（无团队项目已被 rt 422 拦截；防御兜底 rt 切片，行为与升级前等价）
  if (!byInstance.has(rt.instance)) byInstance.set(rt.instance, [{ region: rt.region, workspace_id: rt.workspaceId }]);
  let primaryMeta: SnapshotMeta | null = null;
  let firstMeta: SnapshotMeta | null = null;
  const errors: string[] = [];
  for (const [inst, wss] of byInstance) {
    try {
      const creds = await requireAgentcoreCreds(inst);
      const meta = await runSync(inst, 'agentcore', async () => {
        let data: unknown = (await getSnapshot(inst))?.data;
        const failWarnings: string[] = [];
        const failPrefixes: string[] = [];
        let okCount = 0;
        for (const ws of wss) {
          try {
            const slice = await fetchAgentcoreSlice(ws.region, ws.workspace_id, creds.ak, creds.sk, creds.securityToken);
            data = mergeAgentcoreSlice(data, { region: ws.region, workspaceId: ws.workspace_id }, slice);
            okCount++;
          } catch (e) {
            // 失败隔离：旧切片保留（不清空），警告按「工作空间 <wsId>（<region>）」前缀登记（merge 同口径管理）
            const prefix = `工作空间 ${ws.workspace_id}（${ws.region}）`;
            failPrefixes.push(prefix);
            failWarnings.push(`${prefix}同步失败：${e instanceof Error ? e.message : String(e)}`);
          }
        }
        if (okCount === 0) throw new AdapterError('所有工作空间同步失败：' + failWarnings.join('；'));
        const cur = (data && typeof data === 'object' ? data : {}) as AgentcoreSnapshotData;
        const kept = (cur.warnings ?? []).filter(w => !failPrefixes.some(p => w.startsWith(p)));
        const all = [...kept, ...failWarnings];
        if (all.length) data = { ...cur, warnings: all };
        return data;
      });
      if (!firstMeta) firstMeta = meta;
      if (inst === rt.instance) primaryMeta = meta;
    } catch (e) {
      errors.push(`实例 ${inst}：${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const meta = primaryMeta ?? firstMeta;
  if (!meta) throw new AdapterError('项目 AgentCore 同步失败：' + errors.join('；'));
  return meta;
}

/* ---------------- 流程编排单兵节点：项目工作空间内的智能体 ---------------- */

/** 项目 AgentCore 实例名：project_source(agent).provider，缺省 agentcore
 *  （与 requirement-service.resolveAgent 同口径；只读 provider，不解析凭证） */
export async function projectAgentInstance(projectId: number): Promise<string> {
  const src = await queryOne<{ provider: string | null }>(
    'SELECT provider, selected FROM project_source WHERE project_id = $1 AND kind = $2', [projectId, 'agent']);
  const provider = String(src?.provider ?? '').trim();
  return provider || 'agentcore';
}

/** 项目团队所在工作空间内的全部智能体（指定实例的同步快照，带 region/workspaceId 标签）。
 *  工作空间集合 = 项目已导入团队 (region,workspaceId) 去重——HD-WS-004 单一事实源不变（仍由已导入团队推导，
 *  无团队项目返回空集）；不按团队成员过滤，供流程编排单兵节点选择「未加入团队」的智能体。
 *  只读快照、不触发同步：候选与派发门禁同源，快照里没有的智能体两者都不认。 */
export async function listProjectWorkspaceAgents(projectId: number, instance: string): Promise<AgentcoreAgent[]> {
  const rows = await query<{ region: string; workspace_id: string }>(
    'SELECT DISTINCT region, workspace_id FROM project_agent_team WHERE project_id = $1', [projectId]);
  if (!rows.length) return [];
  const wsKeys = new Set(rows.map(r => String(r.region) + '/' + String(r.workspace_id)));
  const snap = await getSnapshot(instance);
  const agents = (snap?.data as AgentcoreSnapshotData | undefined)?.agents;
  if (!Array.isArray(agents)) return [];
  return agents.filter(a => a.agentId && wsKeys.has(String(a.region) + '/' + String(a.workspaceId)));
}

/* ---------------- 代码库创建（GitLab / Codeup） ---------------- */

export interface CreateRepoInput {
  name: string;
  path?: string;
  description?: string;
  visibility?: 'private' | 'internal' | 'public';
}

/** 在 GitLab 创建项目；创建后尽力同步快照（同步失败不推翻已创建事实） */
export async function createGitlabRepo(instance: string | undefined, input: CreateRepoInput):
  Promise<{ repo: Record<string, unknown>; syncError: string | null }> {
  const ctx = await requireCtx('gitlab', 'GitLab', instance);
  const base = String(ctx.config.baseUrl ?? '').replace(/\/+$/, '');
  const repo = await createProject(base, ctx.secrets.pat, input);
  let syncError: string | null = null;
  await syncGitlabRepos(instance).catch(e => { syncError = (e as Error).message; });
  return { repo, syncError };
}

/** 在云效 Codeup 创建代码库；创建后尽力同步快照 */
export async function createYunxiaoRepo(instance: string | undefined, input: CreateRepoInput):
  Promise<{ repo: Record<string, unknown>; syncError: string | null }> {
  const conn = await requireYunxiao(instance || 'codeup');
  const repo = await createRegionRepo(conn, input);
  let syncError: string | null = null;
  await syncYunxiaoRepos(instance).catch(e => { syncError = (e as Error).message; });
  return { repo, syncError };
}

/* ---------------- 云效（Projex / Codeup / Flow）：按实例名（provider）解析对应组织凭证 ---------------- */

/** 代码库：Codeup 仓库 + 分支 + 最近提交（GitLab 同构）；instance = 绑定实例名（codeup / codeup-<org>） */
export async function syncYunxiaoRepos(instance?: string): Promise<SnapshotMeta> {
  const key = instance && instance.trim() ? instance.trim() : 'codeup';
  return runSync(key, 'codeup', async () => {
    const conn = await requireYunxiao(instance || 'codeup');
    return listRegionRepos(conn);
  });
}

/** 流水线：Flow 列表；instance = 绑定实例名（flow / flow-<org>） */
export async function syncYunxiaoPipelines(instance?: string): Promise<SnapshotMeta> {
  const key = instance && instance.trim() ? instance.trim() : 'flow';
  return runSync(key, 'flow', async () => {
    const conn = await requireYunxiao(instance || 'flow');
    return listRegionPipelines(conn);
  });
}

/** 流水线：运行记录（详情页实时拉取）；instance = 绑定实例名 */
export async function listFlowPipelineRuns(pipelineId: number, instance?: string): Promise<YunxiaoRegionRun[]> {
  const conn = await requireYunxiao(instance || 'flow');
  return listRegionPipelineRuns(conn, pipelineId);
}

/* ---------------- 华为 CodeArts（Repo / Pipeline / Build）：实例名即快照 key ---------------- */

/** 代码库：CodeArts 仓库 + 分支 + 最近提交（与 GitLab/Codeup 快照同构） */
export async function syncCodeartsRepos(instance?: string): Promise<SnapshotMeta> {
  const key = instance && instance.trim() ? instance.trim() : 'codearts';
  return runSync(key, 'codearts', async () => {
    const ctx = await requireCtx('codearts', 'CodeArts', instance);
    return listCodeArtsRepos(parseCodeArtsConfig(ctx.config), parseCodeArtsSecrets(ctx.secrets));
  });
}

/* ---------------- REQ-2026-1729：Gitea / Forgejo（共享 client，快照 key=实例名，source=系统类型） ---------------- */

/** 同步 Gitea/Forgejo 仓库（分页枚举 + 分支/提交富化，与 GitLab 快照同构）；
 *  key='gitea'|'forgejo'，instance 为实例名（缺省=key 即默认实例）。只读红线：无创建端点。 */
export async function syncGiteaFamilyRepos(key: GiteaFamilyKey, instance?: string): Promise<SnapshotMeta> {
  const k = instance && instance.trim() ? instance.trim() : key;
  return runSync(k, key, async () => {
    const ctx = await requireCtx(key, GITEA_FAMILY[key].label, instance);
    return listGiteaRepos(parseGiteaConfig(ctx.config), parseGiteaSecrets(ctx.secrets));
  });
}

/** 流水线/构建：CodeArts Pipeline + Build 列表；resourceKinds 缺省两类都取。
 *  快照 key 与代码库区分（<实例名>:pipelines）：同一实例的仓库快照保持 <实例名>，避免互相覆盖。 */
export async function syncCodeartsResources(instance?: string): Promise<SnapshotMeta> {
  const inst = instance && instance.trim() ? instance.trim() : 'codearts';
  const key = inst + ':pipelines';
  return runSync(key, 'codearts', async () => {
    const ctx = await requireCtx('codearts', 'CodeArts', instance);
    const cfg = parseCodeArtsConfig(ctx.config);
    return listCodeArtsResources(cfg, parseCodeArtsSecrets(ctx.secrets), cfg.resourceKinds);
  });
}

/** 运行记录：resourceId 为前端资源 id（ca-p-* / ca-b-*），详情页实时只读拉取 */
export async function listCodeartsRuns(resourceId: string, instance?: string): Promise<CodeArtsRun[]> {
  const { kind, rawId } = parseCodeArtsResourceId(resourceId);
  const ctx = await requireCtx('codearts', 'CodeArts', instance);
  return listCodeArtsRunsAdapter(parseCodeArtsConfig(ctx.config), parseCodeArtsSecrets(ctx.secrets), kind, rawId);
}

/** 流水线：触发运行（POST /runs 创建新运行），返回新 pipelineRunId */
export async function runFlowPipeline(pipelineId: number, instance?: string): Promise<number> {
  const conn = await requireYunxiao(instance || 'flow');
  return runRegionPipeline(conn, pipelineId);
}

/* ---------------- 流水线失败运行日志（REQ-2026-1550，只读按需；设计 §3 冻结契约） ---------------- */

/** 尾部截断双上限（取更严者）：≤200 行且 ≤16KiB；不得散落魔法数 */
export const RUN_LOG_MAX_LINES = 200;
export const RUN_LOG_MAX_CHARS = 16384;
/** 短 TTL 内存缓存：60s / 100 条上限（FIFO 淘汰）；全文不落库，重启即清 */
const RUN_LOG_CACHE_TTL_MS = 60_000;
const RUN_LOG_CACHE_MAX = 100;

/** 日志 DTO（设计 §3.2 白名单十字段；job 仅 id/name/status；绝不携带 PAT/原始运行参数） */
export interface FlowRunLogDto {
  ok: true;
  pipelineId: number;
  runId: number;
  runStatus: string;
  job: { id: number; name: string; status: string } | null;
  failedJobCount: number;
  log: string;
  truncated: boolean;
  upstreamMore: boolean;
  degraded: 'no-failed-job' | 'empty-log' | null;
  fetchedAt: string;
}

/** ANSI 转义清理（CSI 序列 + OSC 序列），避免等宽日志区乱码 */
export function stripAnsi(s: string): string {
  return s
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
}

/** 凭证脱敏双规则（设计 §3.6）：① 本次调用所用 PAT 精确子串替换（零误伤）；② 通用云效 PAT 形态掩码。
 *  截断前后各执行一次；PAT 仅内存传递，绝不日志/落库/入响应 */
export function redactSecrets(s: string, pat: string): string {
  let out = pat ? s.split(pat).join('***') : s;
  out = out.replace(/pt-[A-Za-z0-9_-]{16,}/g, 'pt-***');
  return out;
}

/** 尾部截断：保留日志尾部，双上限取更严者；字符截断点落在行中间时丢弃首个残行（行边界对齐） */
export function truncateLogTail(input: string): { log: string; truncated: boolean } {
  if (input.length <= RUN_LOG_MAX_CHARS) {
    const lines = input.split('\n');
    if (lines.length <= RUN_LOG_MAX_LINES) return { log: input, truncated: false };
    return { log: lines.slice(-RUN_LOG_MAX_LINES).join('\n'), truncated: true };
  }
  const cut = input.length - RUN_LOG_MAX_CHARS;
  let tail = input.slice(cut);
  if (cut > 0 && input[cut - 1] !== '\n') {
    const nl = tail.indexOf('\n');
    tail = nl >= 0 ? tail.slice(nl + 1) : '';
  }
  const lines = tail.split('\n');
  if (lines.length > RUN_LOG_MAX_LINES) tail = lines.slice(-RUN_LOG_MAX_LINES).join('\n');
  return { log: tail, truncated: true };
}

/** 进程内短 TTL 缓存：仅缓存 200 ok:true 结果（含降级态——失败运行为终态，日志不可变）；错误一律不缓存 */
const runLogCache = new Map<string, { at: number; dto: FlowRunLogDto }>();

function runLogCacheGet(key: string): FlowRunLogDto | null {
  const hit = runLogCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at >= RUN_LOG_CACHE_TTL_MS) { runLogCache.delete(key); return null; }
  return hit.dto;
}

function runLogCacheSet(key: string, dto: FlowRunLogDto): void {
  if (runLogCache.size >= RUN_LOG_CACHE_MAX) {
    const oldest = runLogCache.keys().next().value;
    if (oldest !== undefined) runLogCache.delete(oldest);
  }
  runLogCache.set(key, { at: Date.now(), dto });
}

/** 失败运行日志（只读按需）：仅 FAIL/FAILED 运行可拉取（运行详情二次守卫）；失败 job 按阶段序定位首个，
 *  ?jobId= 可指定（须属该运行失败任务集合）；无失败任务明细/空日志 → 200 诚实降级（degraded），与 422 传输失败严格区分 */
export async function getFlowPipelineRunLog(pipelineId: number, runId: number, instance?: string, jobId?: number): Promise<FlowRunLogDto> {
  const inst = instance && instance.trim() ? instance.trim() : 'flow';
  const cacheKey = `${inst}|${pipelineId}|${runId}|${jobId ?? 'auto'}`;
  const hit = runLogCacheGet(cacheKey);
  if (hit) return hit;

  const conn = await requireYunxiao(inst);
  const run = await getRegionPipelineRun(conn, pipelineId, runId);
  const isFailed = (s: string) => /^fail(ed)?$/i.test(s);
  if (!isFailed(run.status)) {
    throw new AdapterError(run.status === 'RUNNING' ? '该运行仍在进行中，暂无失败日志'
      : run.status === 'SUCCESS' ? '该运行已成功，无失败日志'
        : `该运行状态为 ${run.status || '未知'}，仅失败运行可拉取日志`);
  }

  // 按 stages 数组顺序（阶段拓扑序）展开 jobs，过滤失败任务；缺省取首个（最早失败阶段优先）
  const failedJobs = run.stages.flatMap(s => s.jobs).filter(j => isFailed(j.status));
  let job: { id: number; name: string; status: string } | null;
  if (jobId !== undefined) {
    job = failedJobs.find(j => j.id === jobId) ?? null;
    if (!job) throw new AdapterError(`任务 #${jobId} 不是运行 #${runId} 的失败任务，无法拉取其日志`);
  } else {
    job = failedJobs[0] ?? null;
  }

  let log = '';
  let truncated = false;
  let upstreamMore = false;
  let degraded: FlowRunLogDto['degraded'] = job ? null : 'no-failed-job';
  if (job) {
    const raw = await getRegionPipelineJobRunLog(conn, pipelineId, runId, job.id);
    upstreamMore = raw.more;
    const cleaned = redactSecrets(stripAnsi(raw.content), conn.pat);
    const t = truncateLogTail(cleaned);
    log = redactSecrets(t.log, conn.pat);
    truncated = t.truncated;
    if (!log) degraded = 'empty-log';
  }

  const dto: FlowRunLogDto = {
    ok: true, pipelineId, runId, runStatus: run.status,
    job, failedJobCount: failedJobs.length,
    log, truncated, upstreamMore, degraded,
    fetchedAt: new Date().toISOString(),
  };
  runLogCacheSet(cacheKey, dto);
  return dto;
}

/** 云效 Projex 项目列表（供「配置数据源」按实例选择云效项目下拉；实时拉取，不入快照） */
export async function listYunxiaoProjects(provider?: string): Promise<YunxiaoRegionProject[]> {
  const conn = await requireYunxiao(provider || 'yunxiao');
  return listRegionProjects(conn);
}

/* ---------------- 快照读取 ---------------- */

export async function getSnapshot(key: string): Promise<{ meta: SnapshotMeta; data: unknown } | null> {
  const r = await queryOne<Record<string, unknown>>('SELECT * FROM sync_snapshot WHERE "key" = $1', [key]);
  if (!r) return null;
  return {
    meta: {
      key: String(r.key),
      source: String(r.source),
      itemCount: Number(r.item_count),
      syncedAt: r.synced_at ? new Date(r.synced_at as string).toISOString() : null,
      lastError: r.last_error ? String(r.last_error) : null,
    },
    data: r.data,
  };
}
