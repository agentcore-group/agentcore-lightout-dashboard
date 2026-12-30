import { createHash, randomUUID } from 'node:crypto';
import { AdapterError, Tester } from '../domain/ports';
import { requireString, timed } from './http-util';
import { acsGet, acsRequest } from './acs-signature';

export interface AgentcoreWorkspace {
  wsId: string;
  name: string;
  /** 专有网络（networkConfiguration.vpc）：enabled=false 时 vpcId 为空 */
  vpcId: string;
  vSwitchIds: string[];
  publicIngressEnabled: boolean;
  publicEgressEnabled: boolean;
}

export function agentcoreHost(region: string): string {
  return (process.env.HD_AC_NETWORK === 'vpc' ? 'agentcore-vpc.' : 'agentcore.') + region + '.aliyuncs.com';
}

/** ROA GET 原样 JSON（《mcp-host-in-dashboard》D5：agent-review TS 化需要上游原始结构，才能与 Python 版逐字段对齐；
 *  既有类型化函数的映射会丢字段，故 additive 一个原样读口，签名/传输沿用 acsGet，不重实现签名）。
 *  path 为资源路径（如 /workspaces/{id}/teams/{teamId}），query 原样拼接；非 2xx / 超时按 acsGet 既有语义抛 AdapterError。
 *  action 取对应 API 动作名（仅进 x-acs-action 头与错误文案，如 ListTeams / GetTeam）。 */
export async function agentcoreGetRaw(
  region: string, path: string, query: Record<string, string> | undefined,
  creds: { ak: string; sk: string; securityToken?: string },
  opts: { action: string; timeoutMs?: number },
): Promise<Record<string, unknown>> {
  return acsGet<Record<string, unknown>>({
    host: agentcoreHost(region), path, style: 'roa', action: opts.action, version: '2026-08-04', query,
    accessKeyId: creds.ak, accessKeySecret: creds.sk, securityToken: creds.securityToken, timeoutMs: opts.timeoutMs,
  });
}

/* ==================== 列表接口分页取全 ==================== */

/** AgentCore ROA 列表接口调用参数（acsGetAllPages 入参） */
interface AcsListPage {
  host: string;
  path: string;
  action: string;
  accessKeyId: string;
  accessKeySecret: string;
  securityToken?: string;
  timeoutMs?: number;
}

/** 单次分页上限（防平台 nextToken 回环或异常导致失控；100 页 × 50 条/页） */
const ACS_LIST_MAX_PAGES = 100;

/** AgentCore ROA 列表接口分页取全（设计 docs/design/2026-12-26-agentcore-sync-pagination.md）：
 *  响应信封 json.items + json.nextToken；逐页携带 nextToken 直至为空。修复前三个列表调用只取首页
 *  （maxResults=50 且不跟随 nextToken）——工作空间内智能体/端点超过 50 条时，第 51 条起全部漏进快照，
 *  导致有端点的智能体被误判为「无就绪公网端点」而在单兵候选中隐藏。
 *  - 任一页失败原样上抛（不返回半截清单——半截清单会制造「不存在/未就绪」的误判；调用方各自的
 *    `.catch(() => [])` / 切片失败语义不变）；
 *  - nextToken 缺失/为空、或与本页所用 token 相同（平台回环防御）即停止；
 *  - 按去重键（keyOf）去重，避免分页边界重叠产生重复项；items 非数组按空页处理（与改前口径一致）。 */
async function acsGetAllPages(
  opts: AcsListPage, keyOf: (item: Record<string, unknown>) => string,
): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = [];
  const seen = new Set<string>();
  let nextToken = '';
  for (let page = 0; page < ACS_LIST_MAX_PAGES; page++) {
    const json = await acsGet<Record<string, unknown>>({
      host: opts.host,
      path: opts.path,
      style: 'roa',
      action: opts.action,
      version: '2026-08-04',
      query: { maxResults: '50', ...(nextToken ? { nextToken } : {}) },
      accessKeyId: opts.accessKeyId,
      accessKeySecret: opts.accessKeySecret,
      securityToken: opts.securityToken,
      timeoutMs: opts.timeoutMs,
    });
    const list = Array.isArray(json.items) ? json.items as Array<Record<string, unknown>> : [];
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const key = keyOf(item);
      if (key) {
        if (seen.has(key)) continue;
        seen.add(key);
      }
      out.push(item);
    }
    const token = typeof json.nextToken === 'string' ? json.nextToken : '';
    if (!token || token === nextToken) break;
    nextToken = token;
  }
  return out;
}

/** 真实调用 ListWorkspaces（AgentCore 2026-08-04，ROA 风格 GET /workspaces）。 */
export async function listWorkspaces(region: string, ak: string, sk: string, securityToken?: string): Promise<AgentcoreWorkspace[]> {
  const json = await acsGet<Record<string, unknown>>({
    host: agentcoreHost(region),
    path: '/workspaces',
    style: 'roa',
    action: 'ListWorkspaces',
    version: '2026-08-04',
    query: { maxResults: '100' },
    accessKeyId: ak,
    accessKeySecret: sk,
    securityToken,
  });
  const list = (json.items || []) as Array<Record<string, unknown>>;
  return list.map(w => {
    const net = (w.networkConfiguration || {}) as Record<string, unknown>;
    const vpc = (net.vpc || {}) as Record<string, unknown>;
    return {
      wsId: String(w.workspaceId ?? ''),
      name: String(w.name ?? '未命名工作空间'),
      vpcId: String(vpc.vpcId ?? ''),
      vSwitchIds: Array.isArray(vpc.vSwitchIds) ? vpc.vSwitchIds.map(String) : [],
      publicIngressEnabled: net.publicIngressEnabled === true,
      publicEgressEnabled: net.publicEgressEnabled === true,
    };
  }).filter(w => w.wsId);
}

/** 真实调用 ListManagedAgents（ROA GET /workspaces/{workspaceId}/managed-agents）：托管智能体（qwenpaw 等），M2 只读同步。
 *  分页取全（acsGetAllPages）：工作空间内托管智能体超过 50 条时不再截断 */
export async function listManagedAgents(region: string, workspaceId: string, ak: string, sk: string, securityToken?: string): Promise<AgentcoreAgent[]> {
  const list = await acsGetAllPages({
    host: agentcoreHost(region),
    path: '/workspaces/' + encodeURIComponent(workspaceId) + '/managed-agents',
    action: 'ListManagedAgents',
    accessKeyId: ak,
    accessKeySecret: sk,
    securityToken,
  }, w => String(w.agentId ?? ''));
  return list.map(w => ({
    agentId: String(w.agentId ?? ''),
    name: String(w.name ?? '未命名智能体'),
    description: String(w.description ?? ''),
    status: String(w.status ?? 'unknown'),
    runtime: String(w.runtime ?? '—'),
    deployType: String(w.deployType ?? '—'),
    origin: 'managed' as const,
    workspaceId: String(w.workspaceId ?? workspaceId),
    region,
    updatedAt: String(w.updatedAt ?? w.createdAt ?? ''),
    createdAt: String(w.createdAt ?? ''),
  }));
}

/** 真实调用 ListCustomAgents（ROA GET /workspaces/{workspaceId}/custom-agents）：代码型自定义智能体。
 *  分页取全（acsGetAllPages）：工作空间内自定义智能体超过 50 条时不再截断 */
export async function listCustomAgents(region: string, workspaceId: string, ak: string, sk: string, securityToken?: string): Promise<AgentcoreAgent[]> {
  const list = await acsGetAllPages({
    host: agentcoreHost(region),
    path: '/workspaces/' + encodeURIComponent(workspaceId) + '/custom-agents',
    action: 'ListCustomAgents',
    accessKeyId: ak,
    accessKeySecret: sk,
    securityToken,
  }, w => String(w.agentId ?? ''));
  return list.map(w => ({
    agentId: String(w.agentId ?? ''),
    name: String(w.name ?? '未命名智能体'),
    description: String(w.description ?? ''),
    status: String(w.status ?? 'unknown'),
    runtime: String(w.runtime ?? '—'),
    deployType: String(w.deployType ?? '—'),
    origin: 'custom' as const,
    workspaceId: String(w.workspaceId ?? workspaceId),
    region,
    updatedAt: String(w.updatedAt ?? w.createdAt ?? ''),
    createdAt: String(w.createdAt ?? ''),
  }));
}

export interface AgentcoreAgent {
  agentId: string;
  name: string;
  description: string;
  status: string;
  runtime: string;
  deployType: string;
  origin: 'managed' | 'custom';
  workspaceId: string;
  /** 所属地域（HD-WS-004：多 ws 快照标签，由拉取入参回填） */
  region: string;
  updatedAt: string;
  /** 资源创建时间（REQ-2026-1016：约定名多命中时按最早创建收编；旧响应无该字段时为空串） */
  createdAt: string;
}

export interface AgentcoreEndpoint {
  endpointId: string;
  name: string;
  type: string;         // DEFAULT（智能体默认端点）/ NAMED（具名/协作组件）
  status: string;
  agentId: string;      // 路由目标智能体（target.agentId）；协作组件端点为空
  authType: string;     // 端点鉴权：API_KEY / NONE
  internetUrl: string;  // accessUrls 中 INTERNET 项
  vpcUrl: string;       // accessUrls 中 VPC 项
  /** 所属工作空间/地域（HD-WS-004：多 ws 快照标签，由拉取入参回填） */
  workspaceId: string;
  region: string;
}

/** 真实调用 ListServiceEndpoints（ROA GET /workspaces/{workspaceId}/service-endpoints）：智能体运行时端点。
 *  REQ-2026-1743（additive）：可选 timeoutMs 透传 acsGet（缺省 undefined → acsGet 缺省 10s，
 *  既有调用行为逐字不变）；供 homeserver 冷解析总预算分级约束端点查询段。
 *  分页取全（acsGetAllPages）：工作空间内端点超过 50 条时不再截断（截断会让有端点的智能体被误判为无端点）。 */
export async function listServiceEndpoints(region: string, workspaceId: string, ak: string, sk: string, securityToken?: string, timeoutMs?: number): Promise<AgentcoreEndpoint[]> {
  const list = await acsGetAllPages({
    host: agentcoreHost(region),
    path: '/workspaces/' + encodeURIComponent(workspaceId) + '/service-endpoints',
    action: 'ListServiceEndpoints',
    accessKeyId: ak,
    accessKeySecret: sk,
    securityToken,
    timeoutMs,
  }, w => String(w.serviceEndpointId ?? w.endpointId ?? ''));
  return list.map(w => {
    const name = String(w.name ?? '');
    const urls = (w.accessUrls || []) as Array<Record<string, unknown>>;
    const target = (w.target || {}) as Record<string, unknown>;
    const auth = (w.authentication || {}) as Record<string, unknown>;
    return {
      endpointId: String(w.serviceEndpointId ?? w.endpointId ?? ''),
      name,
      type: String(w.endpointType ?? ''),
      status: String(w.status ?? ''),
      agentId: String(target.agentId ?? '') || (name.startsWith('agent-') ? name.replace(/-latest$/, '') : ''),
      authType: String(auth.type ?? ''),
      internetUrl: String((urls.find(u => u.accessType === 'INTERNET') ?? {}).url ?? ''),
      vpcUrl: String((urls.find(u => u.accessType === 'VPC' && (!u.status || u.status === 'READY')) ?? {}).url ?? ''),
      workspaceId,
      region,
    };
  });
}

/* ==================== 团队（M7 导入 Agent 团队） ==================== */

export interface AgentcoreTeam { teamId: string; name: string; }

export interface AgentcoreTeamAgent {
  agentId: string;
  name: string;
  teamRole: string;   // LEADER | WORKER
  status: string;
  role?: string;      // 岗位角色（开发/测试/架构…），导入时按名称+提示词分析得出，未识别时缺省
  /** 岗位角色来源（REQ-2026-1041）：manual=用户手动修改（重导入保留）| auto=规则分析；
   *  平台 GetTeam 不返回此字段，仅由本系统 enrich/手动修改写入；历史快照缺省视同 auto */
  roleSource?: 'manual' | 'auto';
  /** agent 类型（REQ-2026-1719，additive JSONB 零 DDL）：getAgentPrompt 探测命中的 kind 持久化，
   *  供后续读取走 kindHint 单发快路径，避免每次 managed→external→custom 三连试探；
   *  平台 GetTeam 不返回此字段；历史快照缺省 = 未知，回落全试探（防 agent 重建后类型漂移） */
  agentType?: AgentPromptKind;
}

export interface AgentcoreTeamUser {
  userId: string;
  name: string;       // 登录用户名（workspace Admin 账号）
  teamRole: string;   // ADMIN
}

export interface AgentcoreTeamDetail {
  teamId: string;
  name: string;
  agents: AgentcoreTeamAgent[];
  users: AgentcoreTeamUser[];
}

/** 真实调用 ListTeams（ROA GET /workspaces/{workspaceId}/teams）：工作空间下的团队列表 */
export async function listTeams(region: string, workspaceId: string, ak: string, sk: string, securityToken?: string): Promise<AgentcoreTeam[]> {
  const json = await acsGet<Record<string, unknown>>({
    host: agentcoreHost(region),
    path: '/workspaces/' + encodeURIComponent(workspaceId) + '/teams',
    style: 'roa',
    action: 'ListTeams',
    version: '2026-08-04',
    query: { maxResults: '100' },
    accessKeyId: ak,
    accessKeySecret: sk,
    securityToken,
  });
  const d = json.data as Record<string, unknown> | undefined;
  const raw = (json.items ?? d?.items ?? d?.teams ?? []) as Array<Record<string, unknown>>;
  return raw.map(t => ({
    teamId: String(t.teamId ?? t.id ?? ''),
    name: String(t.name ?? t.teamName ?? '未命名团队'),
  })).filter(t => t.teamId);
}

/** 真实调用 GetTeam（ROA GET /workspaces/{workspaceId}/teams/{teamId}）：团队详情 = 智能体成员 + 人类成员 */
export async function getTeam(region: string, workspaceId: string, teamId: string, ak: string, sk: string, securityToken?: string): Promise<AgentcoreTeamDetail> {
  const json = await acsGet<Record<string, unknown>>({
    host: agentcoreHost(region),
    path: '/workspaces/' + encodeURIComponent(workspaceId) + '/teams/' + encodeURIComponent(teamId),
    style: 'roa',
    action: 'GetTeam',
    version: '2026-08-04',
    accessKeyId: ak,
    accessKeySecret: sk,
    securityToken,
  });
  const d = (json.data || {}) as Record<string, unknown>;
  const agents = (d.agents || []) as Array<Record<string, unknown>>;
  const users = (d.users || []) as Array<Record<string, unknown>>;
  return {
    teamId: String(d.teamId ?? d.id ?? teamId),
    name: String(d.name ?? d.teamName ?? '未命名团队'),
    agents: agents.map(a => ({
      agentId: String(a.agentId ?? ''),
      // ⚠️ 字段名不统一：GetTeam 用 name，ListTeams 用 agentName，此处兜底
      name: String(a.name ?? a.agentName ?? '未命名智能体'),
      teamRole: String(a.teamRole ?? ''),
      status: String(a.status ?? ''),
    })).filter(a => a.agentId),
    users: users.map(u => ({
      userId: String(u.userId ?? u.id ?? ''),
      // name 即登录用户名（password/login 的 userName）
      name: String(u.name ?? u.userName ?? '').trim(),
      teamRole: String(u.teamRole ?? 'ADMIN'),
    })).filter(u => u.name),
  };
}

/** 工作空间下全部团队的智能体成员 id（流程编排单兵节点候选的团队归属排除用，只读）。
 *  ListTeams（与 listTeams 同一请求）条目若自带 agents 明细则直接取用，缺失的团队逐个 GetTeam 补全；
 *  只返回去重后的 agentId，不返回名称/角色等明细。 */
export async function listWorkspaceTeamAgentIds(
  region: string, workspaceId: string, ak: string, sk: string, securityToken?: string,
): Promise<string[]> {
  const json = await acsGet<Record<string, unknown>>({
    host: agentcoreHost(region),
    path: '/workspaces/' + encodeURIComponent(workspaceId) + '/teams',
    style: 'roa',
    action: 'ListTeams',
    version: '2026-08-04',
    query: { maxResults: '100' },
    accessKeyId: ak,
    accessKeySecret: sk,
    securityToken,
  });
  const d = json.data as Record<string, unknown> | undefined;
  const raw = (json.items ?? d?.items ?? d?.teams ?? []) as Array<Record<string, unknown>>;
  const ids = new Set<string>();
  const needDetail: string[] = [];
  for (const t of raw) {
    const teamId = String(t.teamId ?? t.id ?? '');
    if (!teamId) continue;
    if (Array.isArray(t.agents)) {
      for (const a of t.agents as Array<Record<string, unknown>>) {
        const id = String(a.agentId ?? '');
        if (id) ids.add(id);
      }
    } else {
      needDetail.push(teamId);
    }
  }
  for (const teamId of needDetail) {
    const detail = await getTeam(region, workspaceId, teamId, ak, sk, securityToken);
    for (const a of detail.agents) ids.add(a.agentId);
  }
  return [...ids];
}

/* ==================== Agent 提示词读写（纳管契约自动注入） ==================== */

export type AgentPromptKind = 'managed' | 'external' | 'custom';

export interface AgentPrompt { kind: AgentPromptKind; instruction: string; }

const PROMPT_META: Record<AgentPromptKind, { seg: string; get: string; update: string }> = {
  managed: { seg: 'managed-agents', get: 'GetManagedAgent', update: 'UpdateManagedAgent' },
  external: { seg: 'external-agents', get: 'GetExternalAgent', update: 'UpdateExternalAgent' },
  custom: { seg: 'custom-agents', get: 'GetCustomAgent', update: 'UpdateCustomAgent' },
};

/** 依次探 managed/external/custom 读取 agent 完整 spec（200 且 agentId 匹配才命中）。
 *  REQ-2026-1719（additive 可选 kindHint）：有 hint 先探该类型（命中 = 单次调用）；
 *  hint 未命中/报错 → 回落其余类型按既有 managed→external→custom 顺序全试探（结果语义不变，
 *  已探过的 hint 类型不重复探；防 agent 重建后类型漂移）。无 hint 时行为与现状逐字一致。 */
async function fetchAgentSpec(region: string, workspaceId: string, agentId: string, ak: string, sk: string, securityToken?: string, kindHint?: AgentPromptKind): Promise<{ kind: AgentPromptKind; d: Record<string, unknown> }> {
  const probeErrors: string[] = [];
  const probe = async (kind: AgentPromptKind): Promise<{ kind: AgentPromptKind; d: Record<string, unknown> } | null> => {
    const meta = PROMPT_META[kind];
    let d: Record<string, unknown>;
    try {
      const json = await acsGet<Record<string, unknown>>({
        host: agentcoreHost(region),
        path: '/workspaces/' + encodeURIComponent(workspaceId) + '/' + meta.seg + '/' + encodeURIComponent(agentId),
        style: 'roa', action: meta.get, version: '2026-08-04',
        accessKeyId: ak, accessKeySecret: sk, securityToken,
      });
      d = (json.data || {}) as Record<string, unknown>;
    } catch (e) { probeErrors.push(kind + ': ' + (e as Error).message); return null; } // 404/类型不符 → 探下一种
    if (String(d.agentId ?? '') !== agentId) { probeErrors.push(kind + ': agentId 不匹配'); return null; }
    return { kind, d };
  };
  if (kindHint) {
    const hit = await probe(kindHint);
    if (hit) return hit;
  }
  for (const kind of ['managed', 'external', 'custom'] as AgentPromptKind[]) {
    if (kind === kindHint) continue; // hint 已探过（未命中），不重复调用
    const hit = await probe(kind);
    if (hit) return hit;
  }
  throw new AdapterError(`未找到智能体 ${agentId}［region=${region} host=${agentcoreHost(region)}］（${probeErrors.join('；') || 'managed/external/custom 均不可读'}）`);
}

/** 读单 agent 提示词；custom 的真实提示词在 environment.variables 的 DSH_CONFIG_JSON.system_prompt。
 *  REQ-2026-1719：additive 可选 kindHint 透传 fetchAgentSpec（快照已记录 agent 类型时单发快路径）。 */
export async function getAgentPrompt(region: string, workspaceId: string, agentId: string, ak: string, sk: string, securityToken?: string, kindHint?: AgentPromptKind): Promise<AgentPrompt> {
  const { kind, d } = await fetchAgentSpec(region, workspaceId, agentId, ak, sk, securityToken, kindHint);
  let instruction = String(d.instruction ?? '');
  if (!instruction && kind === 'custom') {
    const vars = (((d.environment || {}) as Record<string, unknown>).variables || []) as Array<Record<string, unknown>>;
    for (const v of vars) {
      if (v.name === 'DSH_CONFIG_JSON') {
        try { instruction = String((JSON.parse(String(v.value || '{}')) as Record<string, unknown>).system_prompt ?? ''); } catch { /* 非 JSON */ }
      }
    }
  }
  return { kind, instruction };
}

/** 幂等追加条款到 agent 提示词（只追加、不动原有红线条款）；已含标记直接返回。
 *  custom agent 提示词在镜像环境变量，首版不支持自动注入（明确报错而非静默）。 */
export async function appendAgentInstruction(
  region: string, workspaceId: string, agentId: string, ak: string, sk: string, clause: string, marker: string, securityToken?: string,
): Promise<{ kind: AgentPromptKind; alreadyPresent: boolean }> {
  const cur = await getAgentPrompt(region, workspaceId, agentId, ak, sk, securityToken);
  if (cur.instruction.includes(marker)) return { kind: cur.kind, alreadyPresent: true };
  if (cur.kind === 'custom') {
    throw new AdapterError('custom agent 的提示词在镜像环境变量（DSH_CONFIG_JSON），暂不支持自动注入，请手工添加纳管契约');
  }
  const next = cur.instruction.replace(/\s*$/, '') + '\n\n' + clause + '\n';
  const meta = PROMPT_META[cur.kind];
  await acsRequest({
    host: agentcoreHost(region),
    path: '/workspaces/' + encodeURIComponent(workspaceId) + '/' + meta.seg + '/' + encodeURIComponent(agentId),
    style: 'roa', action: meta.update, version: '2026-08-04', method: 'PATCH',
    body: { instruction: next },
    accessKeyId: ak, accessKeySecret: sk, securityToken,
  });
  return { kind: cur.kind, alreadyPresent: false };
}

/** 全量替换 agent 提示词（managed/external；custom 提示词在镜像环境变量，明确报错而非静默）。
 *  提速初稿（docs/design/2026-12-24-drafter-speedup-flash-instruction.md §4）：存量 drafter 指令对齐当前模板用；
 *  PATCH 仅携带 instruction，其余配置不动；内容一致时零云调用（幂等）。 */
export async function replaceAgentInstruction(
  region: string, workspaceId: string, agentId: string, instruction: string, ak: string, sk: string, securityToken?: string,
): Promise<{ kind: AgentPromptKind; changed: boolean }> {
  const cur = await getAgentPrompt(region, workspaceId, agentId, ak, sk, securityToken);
  if (cur.kind === 'custom') {
    throw new AdapterError('custom agent 的提示词在镜像环境变量（DSH_CONFIG_JSON），暂不支持自动替换，请手工配置');
  }
  if (cur.instruction === instruction) return { kind: cur.kind, changed: false };
  const meta = PROMPT_META[cur.kind];
  await acsRequest({
    host: agentcoreHost(region),
    path: '/workspaces/' + encodeURIComponent(workspaceId) + '/' + meta.seg + '/' + encodeURIComponent(agentId),
    style: 'roa', action: meta.update, version: '2026-08-04', method: 'PATCH',
    body: { instruction },
    accessKeyId: ak, accessKeySecret: sk, securityToken,
    timeoutMs: 30000,
  });
  return { kind: cur.kind, changed: true };
}

/** 更新 managed agent 模型引用（PATCH 仅携带 model，其余配置不动；触发异步重新部署，
 *  调用方须轮询 Running + latestVersionStatus=succeeded 后再下发）。
 *  modelConnectionId/modelName 须为目标工作空间已存在的可用模型条目（listModelConnections/listModels 核实）。 */
export async function updateManagedAgentModel(
  region: string, workspaceId: string, agentId: string,
  model: { modelConnectionId: string; modelName: string },
  ak: string, sk: string, securityToken?: string,
): Promise<void> {
  const { kind } = await fetchAgentSpec(region, workspaceId, agentId, ak, sk, securityToken);
  if (kind !== 'managed') throw new AdapterError('仅 managed agent 支持更新模型引用');
  await acsRequest({
    host: agentcoreHost(region),
    path: '/workspaces/' + encodeURIComponent(workspaceId) + '/managed-agents/' + encodeURIComponent(agentId),
    style: 'roa', action: 'UpdateManagedAgent', version: '2026-08-04', method: 'PATCH',
    body: { model },
    accessKeyId: ak, accessKeySecret: sk, securityToken,
    timeoutMs: 30000,
  });
}

/* ==================== Agent 工具（MCP 挂载）读写 ==================== */

export interface AgentToolRef { name: string; type: string }

export interface AgentToolsInfo {
  kind: AgentPromptKind;
  name: string;
  status: string;               // Running 等
  latestVersionStatus: string;  // pending / processing / succeeded / failed
  tools: AgentToolRef[];        // managed/external：spec.tools
  /** custom：镜像环境变量 DSH_CONFIG_JSON.mcp_servers（只读识别，不支持自动写） */
  customMcpServers: Array<{ name: string; url: string }>;
}

/** 读单 agent 的工具配置（下发前校验是否挂载云效/Codeup MCP 用） */
export async function getAgentTools(region: string, workspaceId: string, agentId: string, ak: string, sk: string, securityToken?: string): Promise<AgentToolsInfo> {
  const { kind, d } = await fetchAgentSpec(region, workspaceId, agentId, ak, sk, securityToken);
  const tools = (Array.isArray(d.tools) ? d.tools : []) as Array<Record<string, unknown>>;
  const info: AgentToolsInfo = {
    kind,
    name: String(d.name ?? ''),
    status: String(d.status ?? ''),
    latestVersionStatus: String(d.latestVersionStatus ?? ''),
    tools: tools.map(t => ({ name: String(t.name ?? ''), type: String(t.type ?? '') })).filter(t => t.name),
    customMcpServers: [],
  };
  if (kind === 'custom') {
    const vars = (((d.environment || {}) as Record<string, unknown>).variables || []) as Array<Record<string, unknown>>;
    for (const v of vars) {
      if (v.name !== 'DSH_CONFIG_JSON') continue;
      try {
        const servers = (JSON.parse(String(v.value || '{}')) as Record<string, unknown>).mcp_servers;
        if (Array.isArray(servers)) {
          info.customMcpServers = servers.map(s => ({ name: String((s as Record<string, unknown>).name ?? ''), url: String((s as Record<string, unknown>).url ?? '') }));
        } else if (servers && typeof servers === 'object') {
          info.customMcpServers = Object.entries(servers as Record<string, unknown>).map(([name, s]) => ({ name, url: String((s as Record<string, unknown>)?.url ?? '') }));
        }
      } catch { /* 非 JSON */ }
    }
  }
  return info;
}

/** 向 agent 追加 MCP 工具（tools 为全量替换语义：先读后追加，不动其它配置）。
 *  custom agent 的 MCP 在镜像环境变量，不支持自动挂载（明确报错而非静默）。 */
export async function appendAgentMcpTool(
  region: string, workspaceId: string, agentId: string, toolName: string, ak: string, sk: string, securityToken?: string,
): Promise<{ kind: AgentPromptKind; alreadyPresent: boolean }> {
  const { kind, d } = await fetchAgentSpec(region, workspaceId, agentId, ak, sk, securityToken);
  if (kind === 'custom') {
    throw new AdapterError('custom agent 的 MCP 配置在镜像环境变量（DSH_CONFIG_JSON.mcp_servers），暂不支持自动挂载，请手工配置');
  }
  const tools = (Array.isArray(d.tools) ? d.tools : []) as Array<Record<string, unknown>>;
  if (tools.some(t => String(t.name ?? '') === toolName && String(t.type ?? '') === 'MCP')) {
    return { kind, alreadyPresent: true };
  }
  const next: AgentToolRef[] = [
    ...tools.map(t => ({ name: String(t.name ?? ''), type: String(t.type ?? '') })).filter(t => t.name),
    { name: toolName, type: 'MCP' },
  ];
  const meta = PROMPT_META[kind];
  await acsRequest({
    host: agentcoreHost(region),
    path: '/workspaces/' + encodeURIComponent(workspaceId) + '/' + meta.seg + '/' + encodeURIComponent(agentId),
    style: 'roa', action: meta.update, version: '2026-08-04', method: 'PATCH',
    body: { tools: next },
    accessKeyId: ak, accessKeySecret: sk, securityToken,
  });
  return { kind, alreadyPresent: false };
}

/* ==================== Agent 配置详情（REQ-2026-1544：只读聚合三区） ==================== */

/** 显式配置的 Skill 引用（白名单投影；形状与官方元数据 GetManagedAgent/GetExternalAgent data.configuredSkills 一致） */
export interface AgentConfiguredSkillRef {
  name: string;
  /** 旧版兼容字段；新数据以 versionSelector 为准，缺省 null */
  version: string | null;
  /** REFERENCE=引用 AI Registry / STATIC=随包静态提供；平台未返回时 null */
  sourceType: string | null;
  /** 官方语义：省略时为 LABEL/latest；STATIC 来源无选择器 → null */
  versionSelector: { type: string; value: string } | null;
}

/** 单 Agent 配置详情（只读聚合 DTO；绝不携带凭证值/原始 spec/环境变量原文，设计 §2.4） */
export interface AgentConfigDetail {
  kind: AgentPromptKind;            // managed | external | custom
  agentId: string;
  name: string;
  status: string;                   // Running 等
  latestVersionStatus: string;      // pending / processing / succeeded / failed
  /** 提示词全文：managed/external=spec.instruction；custom=DSH_CONFIG_JSON.system_prompt；无则空串 */
  instruction: string;
  /** configuredSkills 三态 + 清单（状态语义见设计 §4.5） */
  skills: {
    state: 'ok' | 'empty' | 'not_returned' | 'not_applicable';
    items: AgentConfiguredSkillRef[];
  };
  /** MCP：managed/external=tools 中 type=MCP 项；custom=DSH_CONFIG_JSON.mcp_servers（name+url） */
  mcp: {
    state: 'ok' | 'empty';
    tools: AgentToolRef[];
    customServers: Array<{ name: string; url: string }>;
  };
  /** 资源规格（REQ-2026-1571 additive）：runtime.compute.computeClass 白名单投影（仅该单键，绝不返回 runtime 整对象）；
   *  平台未返回/非字符串脏值 → null（不造数）；未知枚举值原样透传由前端降级显示 */
  computeClass: string | null;
  /** REQ-2026-1726 additive：是否允许编辑提示词（kind!=='custom'；custom 提示词在镜像环境变量
   *  DSH_CONFIG_JSON，平台 Update 接口不可写，前端据此禁用编辑入口） */
  canEdit: boolean;
  /** REQ-2026-1726 additive：instruction 全文的 SHA-256（UTF-8，64 位小写 hex），写回基线。
   *  与 instruction 投影同源派生（含 custom 的 DSH_CONFIG_JSON.system_prompt 解析值；空串同样求哈希） */
  instructionHash: string;
  /** REQ-2026-1770 additive（E01 配置快照）：模型引用白名单投影（spec.model 的 modelName/modelConnectionId
   *  两键，绝不携带 apiKey 等凭证）；平台未返回/脏值 → null（不造数）。与 skills/prompt 同一份 spec
   *  同源派生，零新增云调用；既有消费点不读该键，1544 契约 additive 不回退。 */
  model: { modelName: string; modelConnectionId: string | null } | null;
}

/** MCP url 脱敏（设计 §2.4 规则 4）：剥离 userinfo 与敏感 query 参数
 *  （参数名大小写不敏感命中 token|key|secret|auth|pat|password|credential 即丢弃），其余保留。 */
function sanitizeMcpUrl(raw: string): string {
  if (!raw) return '';
  const SENSITIVE = /token|key|secret|auth|pat|password|credential/i;
  try {
    const u = new URL(raw);
    u.username = '';
    u.password = '';
    for (const name of Array.from(u.searchParams.keys())) {
      if (SENSITIVE.test(name)) u.searchParams.delete(name);
    }
    return u.toString();
  } catch {
    // 非标准 URL：保守剥离 userinfo 与敏感 query 片段后原样返回
    return raw
      .replace(/^(https?:\/\/)[^/@]*@/i, '$1')
      .replace(/([?&])[^?&#=]*(?:token|key|secret|auth|pat|password|credential)[^?&#=]*=[^?&#]*/gi, '$1')
      .replace(/([?&])&+/g, '$1')
      .replace(/[?&]+$/, '');
  }
}

/** 解析 custom 镜像环境变量 DSH_CONFIG_JSON（仅内存流转；原文绝不返回/日志，设计 §2.4 规则 2） */
function parseDshConfig(d: Record<string, unknown>): Record<string, unknown> {
  const vars = (((d.environment || {}) as Record<string, unknown>).variables || []) as Array<Record<string, unknown>>;
  for (const v of vars) {
    if (v.name !== 'DSH_CONFIG_JSON') continue;
    try {
      const parsed = JSON.parse(String(v.value || '{}')) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch { /* 非 JSON */ }
  }
  return {};
}

/** 只读聚合（REQ-2026-1544 设计 §2.1）：一次 fetchAgentSpec 命中后从同一份 spec 派生三区，
 *  不做三次独立探测。仅调用 GetManagedAgent/GetExternalAgent/GetCustomAgent（ROA GET），零写接口；
 *  白名单投影剥离一切凭证值（沿用 mapMcp 先例）。既有 getAgentPrompt/getAgentTools 零改动。 */
export async function getAgentConfigDetail(
  region: string, workspaceId: string, agentId: string, ak: string, sk: string, securityToken?: string,
): Promise<AgentConfigDetail> {
  const { kind, d } = await fetchAgentSpec(region, workspaceId, agentId, ak, sk, securityToken);

  // 区一：系统提示词全文（managed/external=spec.instruction；custom=DSH_CONFIG_JSON.system_prompt）
  const dsh = kind === 'custom' ? parseDshConfig(d) : {};
  let instruction = String(d.instruction ?? '');
  if (!instruction && kind === 'custom') instruction = String(dsh.system_prompt ?? '');

  // 区二：configuredSkills（官方元数据核实：GetManagedAgent/GetExternalAgent 返回、GetCustomAgent 无该字段）
  const skills: AgentConfigDetail['skills'] = { state: 'not_applicable', items: [] };
  if (kind !== 'custom') {
    if (!('configuredSkills' in d) || !Array.isArray(d.configuredSkills)) {
      skills.state = 'not_returned'; // 键不存在或非数组脏值 → 「平台未返回」明确降级，不造数
    } else {
      skills.items = (d.configuredSkills as Array<Record<string, unknown>>).map(s => {
        const sel = (s.versionSelector && typeof s.versionSelector === 'object' ? s.versionSelector : null) as Record<string, unknown> | null;
        return {
          name: String(s.name ?? ''),
          version: s.version != null ? String(s.version) : null,
          sourceType: s.sourceType != null ? String(s.sourceType) : null,
          versionSelector: sel ? { type: String(sel.type ?? ''), value: String(sel.value ?? '') } : null,
        };
      }).filter(s => s.name);
      skills.state = skills.items.length ? 'ok' : 'empty';
    }
  }

  // 区三：MCP（managed/external=spec.tools 中 type=MCP 项；custom=DSH_CONFIG_JSON.mcp_servers，仅 name+url）
  const tools = (Array.isArray(d.tools) ? d.tools : []) as Array<Record<string, unknown>>;
  const mcpTools: AgentToolRef[] = kind === 'custom' ? []
    : tools.map(t => ({ name: String(t.name ?? ''), type: String(t.type ?? '') })).filter(t => t.name && t.type === 'MCP');
  const customServers: Array<{ name: string; url: string }> = [];
  if (kind === 'custom') {
    const servers = dsh.mcp_servers;
    if (Array.isArray(servers)) {
      for (const s of servers as Array<Record<string, unknown>>) {
        const name = String(s?.name ?? '');
        if (name) customServers.push({ name, url: sanitizeMcpUrl(String(s?.url ?? '')) });
      }
    } else if (servers && typeof servers === 'object') {
      for (const [name, s] of Object.entries(servers as Record<string, unknown>)) {
        customServers.push({ name, url: sanitizeMcpUrl(String((s as Record<string, unknown>)?.url ?? '')) });
      }
    }
  }

  // 规格（REQ-2026-1571）：仅白名单投影 runtime.compute.computeClass 单键（防御式取值，形态沿用 skills 区先例）；
  // managed 预期有值（GetManagedAgent 含该字段）；external/custom 以平台实际返回为准（通常无该字段 → null 降级，不造数）
  const runtime = (d.runtime && typeof d.runtime === 'object' ? d.runtime : {}) as Record<string, unknown>;
  const compute = (runtime.compute && typeof runtime.compute === 'object' ? runtime.compute : {}) as Record<string, unknown>;
  const cc = compute.computeClass;
  const computeClass = typeof cc === 'string' && cc ? cc : null;

  // 模型引用（REQ-2026-1770 additive）：仅白名单投影 spec.model 的 modelName/modelConnectionId 两键；
  // 平台未返回/非对象/modelName 缺失 → null（不造数）；apiKey 等其余键绝不投影
  const modelRaw = (d.model && typeof d.model === 'object' && !Array.isArray(d.model) ? d.model : null) as Record<string, unknown> | null;
  const modelName = modelRaw && typeof modelRaw.modelName === 'string' && modelRaw.modelName ? modelRaw.modelName : null;
  const model = modelRaw && modelName
    ? { modelName, modelConnectionId: typeof modelRaw.modelConnectionId === 'string' && modelRaw.modelConnectionId ? modelRaw.modelConnectionId : null }
    : null;

  return {
    kind,
    agentId: String(d.agentId ?? agentId),
    name: String(d.name ?? ''),
    status: String(d.status ?? ''),
    latestVersionStatus: String(d.latestVersionStatus ?? ''),
    instruction,
    skills,
    mcp: { state: (mcpTools.length || customServers.length) ? 'ok' : 'empty', tools: mcpTools, customServers },
    computeClass,
    // REQ-2026-1726 additive：编辑门禁 + 写回基线哈希（与写服务基线读同口径；空串哈希为常量，不特殊分支）
    canEdit: kind !== 'custom',
    instructionHash: createHash('sha256').update(instruction, 'utf8').digest('hex'),
    // REQ-2026-1770 additive：模型引用白名单投影（无证据 null）
    model,
  };
}

/* ==================== MCP 服务管理（一键挂载云效 MCP） ==================== */

/** MCP 服务 DTO：只暴露认证头名，绝不返回上游凭证值（响应里的 auth.directProxy.value 在此剥离） */
export interface AgentcoreMcp {
  mcpServerId: string;
  name: string;
  type: string;        // DIRECT_PROXY / HTTP_TO_MCP / CODE_PACKAGE
  protocol: string;    // SSE / StreamableHTTP
  status: string;      // CREATING / READY / FAILED / UPDATING / DELETING
  statusReason: string;
  addresses: string[];
  endpoint: string;    // 可供 Agent 调用的 MCP Endpoint（部署完成前为空）
  authEnabled: boolean;
  authHeaderName: string;
  description: string;
}

function mapMcp(w: Record<string, unknown>): AgentcoreMcp {
  const auth = (w.auth || {}) as Record<string, unknown>;
  const dp = (auth.directProxy || {}) as Record<string, unknown>;
  return {
    mcpServerId: String(w.mcpServerId ?? ''),
    name: String(w.name ?? ''),
    type: String(w.type ?? ''),
    protocol: String(w.protocol ?? ''),
    status: String(w.status ?? ''),
    statusReason: String(w.statusReason ?? ''),
    addresses: Array.isArray(w.addresses) ? w.addresses.map(String) : [],
    endpoint: String(w.endpoint ?? ''),
    authEnabled: auth.enabled === true,
    authHeaderName: String(dp.name ?? ''),
    description: String(w.description ?? ''),
  };
}

/** 真实调用 ListMcps（ROA GET /workspaces/{ws}/mcp-servers）：工作空间 MCP 服务清单 */
export async function listMcps(region: string, workspaceId: string, ak: string, sk: string, securityToken?: string): Promise<AgentcoreMcp[]> {
  const json = await acsGet<Record<string, unknown>>({
    host: agentcoreHost(region),
    path: '/workspaces/' + encodeURIComponent(workspaceId) + '/mcp-servers',
    style: 'roa', action: 'ListMcps', version: '2026-08-04',
    query: { maxResults: '100' },
    accessKeyId: ak, accessKeySecret: sk, securityToken,
  });
  return ((json.items || []) as Array<Record<string, unknown>>).map(mapMcp).filter(m => m.mcpServerId);
}

/** 真实调用 GetMcp：详情 + 上游认证值（明文仅内存流转用于 PAT 轮换比对，绝不落日志/返回前端） */
export async function getMcp(region: string, workspaceId: string, mcpServerId: string, ak: string, sk: string, securityToken?: string): Promise<{ mcp: AgentcoreMcp; authValue: string }> {
  const json = await acsGet<Record<string, unknown>>({
    host: agentcoreHost(region),
    path: '/workspaces/' + encodeURIComponent(workspaceId) + '/mcp-servers/' + encodeURIComponent(mcpServerId),
    style: 'roa', action: 'GetMcp', version: '2026-08-04',
    accessKeyId: ak, accessKeySecret: sk, securityToken,
  });
  const d = (json.data || {}) as Record<string, unknown>;
  const dp = (((d.auth || {}) as Record<string, unknown>).directProxy || {}) as Record<string, unknown>;
  return { mcp: mapMcp(d), authValue: String(dp.value ?? '') };
}

export interface McpProbeResult {
  status: string;       // SUCCESS / PARTIAL / FAILED
  protocol: string;     // 推荐传输（StreamableHTTP / SSE），可用于创建配置
  backendMcpProtocol: string;   // 推荐后端协议（modern / legacy），创建配置时显式传入
  originProtocolVersion: string; // 推荐 MCP 协议版本（如 2025-11-25）
  toolsStatus: string;  // COMPLETE / EMPTY / TRUNCATED / FAILED / NOT_DECLARED / NOT_RUN
  toolNames: string[];
  error: string | null;
}

/** 真实调用 ProbeMcpOrigin（POST /workspaces/{ws}/mcp-origin-probes）：创建前检测直连源站（含鉴权） */
export async function probeMcpOrigin(
  region: string, workspaceId: string,
  opts: { address: string; authHeaderName: string; authHeaderValue: string },
  ak: string, sk: string, securityToken?: string,
): Promise<McpProbeResult> {
  const json = await acsRequest<Record<string, unknown>>({
    host: agentcoreHost(region),
    path: '/workspaces/' + encodeURIComponent(workspaceId) + '/mcp-origin-probes',
    style: 'roa', action: 'ProbeMcpOrigin', version: '2026-08-04', method: 'POST',
    body: {
      type: 'DIRECT_PROXY',
      address: opts.address,
      auth: { enabled: true, directProxy: { name: opts.authHeaderName, value: opts.authHeaderValue } },
    },
    accessKeyId: ak, accessKeySecret: sk, securityToken,
    timeoutMs: 60000, // 探测含协议协商 + tools/list，放宽超时
  });
  const d = (json.data || {}) as Record<string, unknown>;
  const rec = (d.recommendation || {}) as Record<string, unknown>;
  const obs = (Array.isArray(d.observations) ? d.observations : []) as Array<Record<string, unknown>>;
  const err = (d.error || {}) as Record<string, unknown>;
  return {
    status: String(d.status ?? ''),
    protocol: String(rec.protocol || obs[0]?.protocol || ''),
    backendMcpProtocol: String(rec.backendMcpProtocol || ''),
    originProtocolVersion: String(rec.originProtocolVersion || ''),
    toolsStatus: String(d.toolsStatus ?? ''),
    toolNames: ((Array.isArray(d.tools) ? d.tools : []) as Array<Record<string, unknown>>).map(t => String(t.toolName ?? '')).filter(Boolean),
    error: err.code ? `${err.code}@${err.stage ?? '?'}：${err.message ?? ''}` : null,
  };
}

/** 真实调用 CreateMcp（POST /workspaces/{ws}/mcp-servers）：直连代理型 MCP；异步创建，需轮询 GetMcp 至 READY */
export async function createMcp(
  region: string, workspaceId: string,
  body: { name: string; address: string; protocol?: string; backendMcpProtocol?: string; originProtocolVersion?: string; authHeaderName: string; authHeaderValue: string; description: string },
  ak: string, sk: string, securityToken?: string,
): Promise<AgentcoreMcp> {
  const json = await acsRequest<Record<string, unknown>>({
    host: agentcoreHost(region),
    path: '/workspaces/' + encodeURIComponent(workspaceId) + '/mcp-servers',
    style: 'roa', action: 'CreateMcp', version: '2026-08-04', method: 'POST',
    body: {
      name: body.name,
      type: 'DIRECT_PROXY',
      addresses: [body.address],
      ...(body.protocol ? { protocol: body.protocol } : {}),
      ...(body.backendMcpProtocol ? { backendMcpProtocol: body.backendMcpProtocol } : {}),
      ...(body.originProtocolVersion ? { originProtocolVersion: body.originProtocolVersion } : {}),
      auth: { enabled: true, directProxy: { name: body.authHeaderName, value: body.authHeaderValue } },
      description: body.description,
      clientToken: randomUUID(),
    },
    accessKeyId: ak, accessKeySecret: sk, securityToken,
  });
  return mapMcp((json.data || {}) as Record<string, unknown>);
}

/** 真实调用 UpdateMcp（PUT /workspaces/{ws}/mcp-servers/{id}）：仅更新上游认证（PAT 轮换）；异步更新 */
export async function updateMcpAuth(
  region: string, workspaceId: string, mcpServerId: string,
  authHeaderName: string, authHeaderValue: string,
  ak: string, sk: string, securityToken?: string,
): Promise<void> {
  await acsRequest({
    host: agentcoreHost(region),
    path: '/workspaces/' + encodeURIComponent(workspaceId) + '/mcp-servers/' + encodeURIComponent(mcpServerId),
    style: 'roa', action: 'UpdateMcp', version: '2026-08-04', method: 'PUT',
    body: { auth: { enabled: true, directProxy: { name: authHeaderName, value: authHeaderValue } } },
    accessKeyId: ak, accessKeySecret: sk, securityToken,
  });
}

/** 真实调用 ListMcpTools（GET /workspaces/{ws}/mcp-servers/{id}/tools）：就绪后验证实际暴露的工具名 */
export async function listMcpTools(region: string, workspaceId: string, mcpServerId: string, ak: string, sk: string, securityToken?: string): Promise<string[]> {
  const json = await acsGet<Record<string, unknown>>({
    host: agentcoreHost(region),
    path: '/workspaces/' + encodeURIComponent(workspaceId) + '/mcp-servers/' + encodeURIComponent(mcpServerId) + '/tools',
    style: 'roa', action: 'ListMcpTools', version: '2026-08-04',
    query: { maxResults: '100' },
    accessKeyId: ak, accessKeySecret: sk, securityToken,
  });
  return ((json.items || []) as Array<Record<string, unknown>>).map(t => String(t.toolName ?? '')).filter(Boolean);
}

/* ==================== 任务下发（数据面） ==================== */

export interface EndpointApiKey {
  apiKey: string;       // 明文仅内存流转，绝不落日志/落库
  apiKeyName: string;   // 传递请求头名（当前固定 x-api-key）
  fingerprint: string;  // SHA-256 前 12 位，可用于展示识别
}

/** 取端点当前生效 API Key（POST /service-endpoints/{id}/api-key/get；仅 API_KEY 鉴权端点可调） */
export async function getEndpointApiKey(region: string, workspaceId: string, endpointId: string, ak: string, sk: string, securityToken?: string): Promise<EndpointApiKey> {
  const json = await acsRequest<Record<string, unknown>>({
    host: agentcoreHost(region),
    path: `/workspaces/${encodeURIComponent(workspaceId)}/service-endpoints/${encodeURIComponent(endpointId)}/api-key/get`,
    style: 'roa',
    action: 'GetServiceEndpointApiKey',
    version: '2026-08-04',
    method: 'POST',
    body: {},
    accessKeyId: ak,
    accessKeySecret: sk,
    securityToken,
  });
  const d = (json.data || {}) as Record<string, unknown>;
  const apiKey = String(d.apiKey ?? '');
  if (!apiKey) throw new AdapterError('端点未返回 API Key：请确认端点鉴权类型为 API_KEY');
  return { apiKey, apiKeyName: String(d.apiKeyName || 'x-api-key'), fingerprint: String(d.apiKeyFingerprint ?? '') };
}

export interface AgentTaskResult {
  ok: boolean;
  /** 聚合后的助手回复文本 */
  text: string;
  runId: string;
  threadId: string;
  /** success / error / 未知（流中断） */
  outcome: string;
  /** 失败原因（RUN_ERROR 或 HTTP 错误） */
  error: string | null;
  usage: unknown;
  durationMs: number;
}

/** AG-UI 超时（建连/流体读取统一，REQ-2026-1439，契约 = docs/design/2026-12-11-req-2026-1439-review-timeout.md §2.1）：
 *  继承 AdapterError → 逸出到路由层仍映射 422（中文用户可见）；携带超时前已聚合的部分文本与真实耗时，
 *  供上层保留部分产出。消息必含「超时」子串（requirement-draft-service 用 includes('超时') 识别起草超时），
 *  并保留现建连超时消息前缀形状「智能体任务超时（Xms）未完成」，含超时时长与重试指引。 */
export class AgentTaskTimeoutError extends AdapterError {
  constructor(
    /** 本次生效的超时上限（毫秒） */
    public readonly timeoutMs: number,
    /** 实际已运行时长（毫秒，Date.now() - start） */
    public readonly durationMs: number,
    /** 超时前已聚合的 TEXT_MESSAGE_CONTENT 文本（可为 ''） */
    public readonly partialText: string,
  ) {
    super(`智能体任务超时（${timeoutMs}ms）未完成，已运行 ${Math.round(durationMs / 1000)} 秒：请重新发起，或调大 timeoutMs 后重试`);
    this.name = 'AgentTaskTimeoutError';
  }
}

/** REQ-2026-1605（契约 = docs/design/2026-12-20-req-2026-1605-ai-draft-chain-contract.md §1.1）：
 *  用户主动取消（外部 signal 触发）。不 extends AdapterError——取消不是业务预检失败；
 *  唯一消费方 runDraft 显式捕获收敛 cancelled 终态。携带取消前已聚合文本与真实耗时。
 *  既有调用方不传 signal 永不触发（复盘/单兵/需求下发零回归）。 */
export class AgentTaskCancelledError extends Error {
  constructor(
    /** 实际已运行时长（毫秒，Date.now() - start） */
    public readonly durationMs: number,
    /** 取消前已聚合的 TEXT_MESSAGE_CONTENT 文本（可为 ''） */
    public readonly partialText: string,
  ) {
    super('智能体任务已取消（用户主动取消）');
    this.name = 'AgentTaskCancelledError';
  }
}

/** AG-UI 多模态 content part（REQ-2026-1030，契约 = docs/design/2026-12-10-req-2026-1030-draft-image-input.md §5.1/§5.2）：
 *  格式照任务书实测 JSON；image 仅 source.type='data'（裸 base64），url 形态本单不支持 */
export type AguiTextPart = { type: 'text'; text: string };
export type AguiImagePart = {
  type: 'image';
  source: { type: 'data'; value: string; mimeType: string };
};
export type AguiContentPart = AguiTextPart | AguiImagePart;

/**
 * 向智能体下发任务：AG-UI 协议（POST {endpoint}/ag-ui/agent，RunAgentInput → SSE）。
 * 网关要求 X-AgentCore-Session-ID 与 threadId 一致；流式增量读取事件流并聚合文本回复
 * （REQ-2026-1439：逐块解码 + 行缓冲，语义与原全量解析逐条一致；流体读取纳入超时映射，
 * 超时抛 AgentTaskTimeoutError 携已聚合部分文本；默认 120000ms 不变）。
 * prompt 支持纯文本字符串（既有调用方，请求体逐字节不变）或多模态 content parts 数组
 * （REQ-2026-1030：text part + image part×n，透传至 messages[0].content）。
 * REQ-2026-1605（契约 §1.1，additive）：收到 RUN_FINISHED/RUN_ERROR 立即结束读取并主动释放连接
 * （不再等流自然关闭）；新增可选 signal（外部取消 → AgentTaskCancelledError）与 onRunStart
 * （runId/threadId 生成后、fetch 前同步回调）；缺省不传时既有调用方行为不变。
 * REQ-2026-1781：新增可选 onEvent（每条解析成功的 data: 事件按到达顺序同步回调，含 RUN_FINISHED/RUN_ERROR；
 * 回调异常不影响主流程，adapter 不认识数据库；缺省不传 = 既有行为）。
 */
export async function invokeAgentTask(opts: {
  endpointUrl: string;
  apiKey: string;
  apiKeyName?: string;
  prompt: string | AguiContentPart[];
  threadId?: string;
  timeoutMs?: number;
  /** REQ-2026-1605：外部取消信号（草稿取消端点传入）；缺省不传 = 既有行为 */
  signal?: AbortSignal;
  /** REQ-2026-1605：runId/threadId 生成后、fetch 前同步回调（供运行中可观测）；缺省不传 = 既有行为 */
  onRunStart?: (info: { runId: string; threadId: string }) => void;
  /** REQ-2026-1781：每条解析成功的 data: 事件（AG-UI 原始事件对象）同步回调；
   * 非 data: 行与 JSON 解析失败的行不回调。缺省不传 = 既有行为 */
  onEvent?: (ev: Record<string, unknown>) => void;
}): Promise<AgentTaskResult> {
  const threadId = opts.threadId || 'heideng-' + randomUUID();
  const runId = 'run-' + randomUUID();
  // REQ-2026-1605：运行中可观测回调（回调异常不得影响主流程）
  if (opts.onRunStart) {
    try { opts.onRunStart({ runId, threadId }); } catch { /* 观测回调失败不影响主流程 */ }
  }
  const start = Date.now();
  const base = opts.endpointUrl.replace(/\/+$/, '');
  const timeoutMs = opts.timeoutMs ?? 120000;   // 默认 120000ms 口径不变（REQ-2026-1439 向后兼容）
  // REQ-2026-1605：组合信号 = 超时预算 + 内部强制释放（终态收尾用）+ 外部取消（缺省不传 = 既有行为）
  const ctrl = new AbortController();
  const signals: AbortSignal[] = [AbortSignal.timeout(timeoutMs), ctrl.signal];
  if (opts.signal) signals.push(opts.signal);
  let res: Response;
  try {
    res = await fetch(base + '/ag-ui/agent', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        [opts.apiKeyName || 'x-api-key']: opts.apiKey,
        'X-AgentCore-Session-ID': threadId,
      },
      body: JSON.stringify({
        threadId, runId,
        messages: [{ id: 'm-' + randomUUID(), role: 'user', content: opts.prompt }],
        tools: [], context: [], state: {}, forwardedProps: {},
      }),
      signal: AbortSignal.any(signals),
    });
  } catch (e) {
    const name = (e as Error).name;
    // REQ-2026-1605：外部取消优先判定（用户主动取消不是超时；建连段 partialText 为空）
    if (opts.signal?.aborted) {
      throw new AgentTaskCancelledError(Date.now() - start, '');
    }
    // 建连段超时：与流体读取统一映射（partialText 为空）；AbortError 一并映射（防御未来手动 abort）
    if (name === 'TimeoutError' || name === 'AbortError') {
      throw new AgentTaskTimeoutError(timeoutMs, Date.now() - start, '');
    }
    throw new AdapterError(`无法连接智能体端点：${(e as Error).message}`);
  }

  // 解析 SSE：聚合 TEXT_MESSAGE_CONTENT 增量，取 RUN_FINISHED / RUN_ERROR 收尾。
  // REQ-2026-1439：流式增量读取（逐块解码 + 行缓冲），processLine 与原全量解析逐行语义一致；
  // REQ-2026-1605：收到终态事件后立即结束读取并主动释放连接（契约 §1.1，不再等流自然关闭）。
  let text = '';
  let outcome = '';
  let error: string | null = null;
  let usage: unknown = null;
  let finished = false;
  const processLine = (line: string): void => {
    if (!line.startsWith('data:')) return;
    let ev: Record<string, unknown>;
    try { ev = JSON.parse(line.slice(5).trim()) as Record<string, unknown>; } catch { return; }
    // REQ-2026-1781：过程事件观测回调（先于类型分支，终态事件同样回调）；回调异常不得影响主流程
    if (opts.onEvent) {
      try { opts.onEvent(ev); } catch { /* 观测回调失败不影响主流程 */ }
    }
    const type = String(ev.type ?? '');
    if (type === 'TEXT_MESSAGE_CONTENT') text += String(ev.delta ?? '');
    else if (type === 'RUN_FINISHED') {
      finished = true;
      const oc = (ev.outcome || {}) as Record<string, unknown>;
      outcome = String(oc.type ?? 'success');
      usage = ev.usage ?? null;
      // result 数组兜底（部分 harness 只给 result 不给增量）
      if (!text && Array.isArray(ev.result)) {
        text = (ev.result as Array<Record<string, unknown>>).filter(r => r.type === 'text').map(r => String(r.text ?? '')).join('');
      }
    } else if (type === 'RUN_ERROR') {
      finished = true;
      outcome = 'error';
      error = String(ev.message ?? ev.error ?? '智能体运行失败');
    }
  };
  try {
    if (!res.ok) {
      const body = await res.text();   // 错误体短，保持全量读取；该读取同样纳入超时映射
      let msg = body.slice(0, 200);
      try {
        const j = JSON.parse(body) as { message?: string; error?: { message?: string } };
        msg = j.message || j.error?.message || msg;
      } catch { /* 非 JSON */ }
      throw new AdapterError(`智能体端点返回 ${res.status}：${msg}`);
    }
    // res.body 为 null 按空流处理（与原 res.text()==='' 语义一致，落 interrupted）
    if (res.body) {
      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');   // 非 fatal，与 res.text() 的 UTF-8 替换语义一致
      let buf = '';
      let terminalEarlyExit = false;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });   // 多字节字符跨块由 stream 模式拼接
        let nl: number;
        while ((nl = buf.indexOf('\n')) >= 0) {           // 行缓冲：只处理完整行
          processLine(buf.slice(0, nl));
          buf = buf.slice(nl + 1);
        }
        // REQ-2026-1605：终态事件（RUN_FINISHED/RUN_ERROR）立即结束读取，不再等连接自然关闭
        if (finished) { terminalEarlyExit = true; break; }
      }
      if (terminalEarlyExit) {
        // REQ-2026-1605：主动释放连接——礼貌取消流 + 强制 undici 释放底层 socket（均不无限等待）；
        // 此时已退出读循环、无 pending read，终态后的 abort 不会被误判为超时/取消
        void reader.cancel().catch(() => undefined);
        ctrl.abort();
      } else {
        buf += decoder.decode();                          // flush 解码器尾部残留字节
        if (buf) processLine(buf);                          // 无换行结尾的末行也要处理（与原 split('\n') 一致）
      }
    }
  } catch (e) {
    const name = (e as Error).name;
    // REQ-2026-1605：外部取消（草稿取消端点）→ 取消错误携已聚合部分文本与真实耗时（优先于超时判定）
    if (opts.signal?.aborted) {
      throw new AgentTaskCancelledError(Date.now() - start, text);
    }
    // 流体读取（含错误体读取）超时：翻译为中文 AdapterError 并携带超时前已聚合的部分文本
    if (name === 'TimeoutError' || name === 'AbortError') {
      throw new AgentTaskTimeoutError(timeoutMs, Date.now() - start, text);
    }
    throw e;   // AdapterError（非 2xx）等原样透传
  }
  if (!finished) { outcome = 'interrupted'; error = error || '事件流未收到 RUN_FINISHED/RUN_ERROR（可能超时中断）'; }
  return { ok: outcome === 'success', text, runId, threadId, outcome, error, usage, durationMs: Date.now() - start };
}

/** AgentCore 智能体平台（管理面）探活：AK/SK 格式校验 + ListWorkspaces(region) 非空。
 *  HD-WS-004：workspaceId 不再必填（实例是纯凭证载体，ws 由团队推导）；
 *  region 为 connect/test 瞬态入参（缺省 cn-beijing，不落 config；ping 用已存 config 时走缺省）。 */
export const testAgentcore: Tester = input => timed(async () => {
  const region = String(input.config.region ?? '').trim() || 'cn-beijing';
  const ak = requireString(input.secrets, 'accessKeyId', 'AccessKey ID');
  const sk = requireString(input.secrets, 'accessKeySecret', 'AccessKey Secret');

  if (!/^LTAI[a-zA-Z0-9]{8,}$/.test(ak)) throw new AdapterError('AccessKey ID 格式不符（应以 LTAI 开头）');
  if (sk.length < 16) throw new AdapterError('AccessKey Secret 长度不符（通常为 30 位）');

  const workspaces = await listWorkspaces(region, ak, sk);
  if (!workspaces.length) throw new AdapterError(`签名认证通过，但 ${region} 下未发现可见的工作空间（或 ListWorkspaces 响应结构变化，需核对 Adapter 解析）`);

  return { ok: true, detail: `已通过阿里云 ACS3 签名认证 · ${region} 下可见 ${workspaces.length} 个工作空间` };
});

/* ---------------- REQ-2026-1016：drafter 一键创建管理面扩展 ----------------
   唯一契约 = docs/design/2026-12-10-req-2026-1016-drafter-workspace-provision.md §1/§3/§10。
   凭证纪律：apiKey/PAT 明文仅入参内存流转；返回值/日志绝不携带凭证值（ListCredentials 官方即脱敏，
   本 adapter 进一步只透出不敏感字段）。clientToken 官方无幂等保证（设计 §6），写操作一律不传。 */

export interface AgentcoreModelSummary {
  modelId: string;
  modelName: string;
  capabilities: Record<string, unknown>;
}

export interface AgentcoreModelConnection {
  connectionId: string;
  name: string;
  providerType: string;
  protocol: string;
  endpoint: string;
  credentialConfigured: boolean;
  apiKeyCount: number;
  status: string;          // Creating / Active / Failed / Updating / Deleting
  statusReason: string;
  createdAt: string;
  models: AgentcoreModelSummary[];
}

function mapModelSummary(m: Record<string, unknown>): AgentcoreModelSummary {
  return {
    modelId: String(m.modelId ?? ''),
    modelName: String(m.modelName ?? ''),
    capabilities: (m.capabilities || {}) as Record<string, unknown>,
  };
}

/** 真实调用 ListModelConnections（ROA GET /workspaces/{ws}/model-connections）：模型连接发现；
 *  includeModels=true 时携带连接下模型摘要（设计 §3.3 选择规则用） */
export async function listModelConnections(
  region: string, workspaceId: string, ak: string, sk: string,
  opts?: { includeModels?: boolean },
  securityToken?: string,
): Promise<AgentcoreModelConnection[]> {
  const json = await acsGet<Record<string, unknown>>({
    host: agentcoreHost(region),
    path: '/workspaces/' + encodeURIComponent(workspaceId) + '/model-connections',
    style: 'roa', action: 'ListModelConnections', version: '2026-08-04',
    query: { maxResults: '100', ...(opts?.includeModels ? { includeModels: 'true' } : {}) },
    accessKeyId: ak, accessKeySecret: sk, securityToken,
  });
  const list = (json.items || []) as Array<Record<string, unknown>>;
  return list.map(c => ({
    connectionId: String(c.connectionId ?? ''),
    name: String(c.name ?? ''),
    providerType: String(c.providerType ?? ''),
    protocol: String(c.protocol ?? ''),
    endpoint: String(c.endpoint ?? ''),
    credentialConfigured: c.credentialConfigured === true,
    apiKeyCount: Number(c.apiKeyCount ?? 0),
    status: String(c.status ?? ''),
    statusReason: String(c.statusReason ?? ''),
    createdAt: String(c.createdAt ?? ''),
    models: ((Array.isArray(c.models) ? c.models : []) as Array<Record<string, unknown>>).map(mapModelSummary),
  })).filter(c => c.connectionId && !c.connectionId.startsWith('mc-platform-') && c.name !== '平台内置');
}

/** 真实调用 ListModels（ROA GET /workspaces/{ws}/models）：模型条目清单（可按连接过滤） */
export async function listModels(
  region: string, workspaceId: string, ak: string, sk: string, connectionId?: string, securityToken?: string,
): Promise<AgentcoreModelSummary[]> {
  const json = await acsGet<Record<string, unknown>>({
    host: agentcoreHost(region),
    path: '/workspaces/' + encodeURIComponent(workspaceId) + '/models',
    style: 'roa', action: 'ListModels', version: '2026-08-04',
    query: { maxResults: '100', ...(connectionId ? { connectionId } : {}) },
    accessKeyId: ak, accessKeySecret: sk, securityToken,
  });
  const list = ((json.items || json.data || []) as Array<Record<string, unknown>>);
  return list.map(mapModelSummary).filter(m => m.modelName);
}

/** 真实调用 CreateModel（ROA POST /workspaces/{ws}/models）：既有连接下注册模型条目（无需凭证，设计 §3.3-3c） */
export async function createModel(
  region: string, workspaceId: string,
  body: { connectionId: string; modelName: string; description?: string; capabilities?: Record<string, unknown> },
  ak: string, sk: string, securityToken?: string,
): Promise<AgentcoreModelSummary> {
  const json = await acsRequest<Record<string, unknown>>({
    host: agentcoreHost(region),
    path: '/workspaces/' + encodeURIComponent(workspaceId) + '/models',
    style: 'roa', action: 'CreateModel', version: '2026-08-04', method: 'POST',
    body: {
      connectionId: body.connectionId,
      modelName: body.modelName,
      ...(body.description ? { description: body.description } : {}),
      ...(body.capabilities ? { capabilities: body.capabilities } : {}),
    },
    accessKeyId: ak, accessKeySecret: sk, securityToken,
  });
  return mapModelSummary((json.data || {}) as Record<string, unknown>);
}

/** 出站凭证 DTO：只含非敏感字段（官方返回的脱敏 metadata 也不透传，设计 §1.3） */
export interface AgentcoreCredential {
  credentialId: string;
  name: string;
  credentialType: string;  // apiKey / mcpHeader
  createdAt: string;
  updatedAt: string;
}

function mapCredential(c: Record<string, unknown>): AgentcoreCredential {
  return {
    credentialId: String(c.credentialId ?? ''),
    name: String(c.name ?? ''),
    credentialType: String(c.credentialType ?? ''),
    createdAt: String(c.createdAt ?? ''),
    updatedAt: String(c.updatedAt ?? ''),
  };
}

/** 真实调用 ListCredentials（ROA GET /workspaces/{ws}/credentials）：凭证发现（先收编后创建，设计 §1.3） */
export async function listCredentials(
  region: string, workspaceId: string, ak: string, sk: string,
  opts?: { name?: string; credentialType?: string },
  securityToken?: string,
): Promise<AgentcoreCredential[]> {
  const json = await acsGet<Record<string, unknown>>({
    host: agentcoreHost(region),
    path: '/workspaces/' + encodeURIComponent(workspaceId) + '/credentials',
    style: 'roa', action: 'ListCredentials', version: '2026-08-04',
    query: { maxResults: '100', ...(opts?.name ? { name: opts.name } : {}), ...(opts?.credentialType ? { credentialType: opts.credentialType } : {}) },
    accessKeyId: ak, accessKeySecret: sk, securityToken,
  });
  const list = (json.items || []) as Array<Record<string, unknown>>;
  return list.map(mapCredential).filter(c => c.credentialId);
}

/** 真实调用 CreateCredential（ROA POST /workspaces/{ws}/credentials，apiKey 型）：
 *  apiKey 明文仅内存流转进 credentialMetadata（JSON 字符串），绝不落日志/返回值 */
export async function createCredential(
  region: string, workspaceId: string,
  body: { name: string; apiKey: string; description?: string },
  ak: string, sk: string, securityToken?: string,
): Promise<AgentcoreCredential> {
  const json = await acsRequest<Record<string, unknown>>({
    host: agentcoreHost(region),
    path: '/workspaces/' + encodeURIComponent(workspaceId) + '/credentials',
    style: 'roa', action: 'CreateCredential', version: '2026-08-04', method: 'POST',
    body: {
      name: body.name,
      credentialType: 'apiKey',
      credentialMetadata: JSON.stringify({ apiKey: body.apiKey }),
      ...(body.description ? { description: body.description } : {}),
    },
    accessKeyId: ak, accessKeySecret: sk, securityToken,
  });
  return mapCredential((json.data || {}) as Record<string, unknown>);
}

/** GetManagedAgent 详情（部署轮询/收编 depth 判定用；只读非敏感字段） */
export interface ManagedAgentDetail {
  agentId: string;
  name: string;
  status: string;                 // Creating / Running / Failed / Updating / Deleting / Deleted
  latestVersionStatus: string;    // pending / processing / waiting_retry / succeeded / failed / superseded
  statusReason: string;
  model: { modelConnectionId: string; modelName: string };
  tools: AgentToolRef[];
}

/** 真实调用 GetManagedAgent（ROA GET /workspaces/{ws}/managed-agents/{agentId}） */
export async function getManagedAgent(
  region: string, workspaceId: string, agentId: string, ak: string, sk: string, securityToken?: string,
): Promise<ManagedAgentDetail> {
  const json = await acsGet<Record<string, unknown>>({
    host: agentcoreHost(region),
    path: '/workspaces/' + encodeURIComponent(workspaceId) + '/managed-agents/' + encodeURIComponent(agentId),
    style: 'roa', action: 'GetManagedAgent', version: '2026-08-04',
    accessKeyId: ak, accessKeySecret: sk, securityToken,
  });
  const d = (json.data || {}) as Record<string, unknown>;
  const model = (d.model || {}) as Record<string, unknown>;
  return {
    agentId: String(d.agentId ?? ''),
    name: String(d.name ?? ''),
    status: String(d.status ?? ''),
    latestVersionStatus: String(d.latestVersionStatus ?? ''),
    statusReason: String(d.statusReason ?? ''),
    model: { modelConnectionId: String(model.modelConnectionId ?? ''), modelName: String(model.modelName ?? '') },
    tools: ((Array.isArray(d.tools) ? d.tools : []) as Array<Record<string, unknown>>)
      .map(t => ({ name: String(t.name ?? ''), type: String(t.type ?? '') })),
  };
}

/** CreateManagedAgent 请求体（官方 schema 对齐，设计 §3.4；runtime 必须同时含 compute 与 sessionPolicy） */
export interface CreateManagedAgentBody {
  name: string;
  description?: string;
  instruction: string;
  model: { modelConnectionId: string; modelName: string };
  harness?: { type: string };
  accessMode?: string;
  runtime: {
    compute: { computeClass: string };
    sessionPolicy: { type: string };
    /** REQ-2026-1590：弹性与会话四元组（additive 可选声明，纯类型；编排链路经 Record 透传，本适配器调用方不变） */
    hpa?: { enabled: boolean; minSandboxCount: number; maxSandboxCount: number; maxConcurrentSessionsPerSandbox: number; sessionTtlSeconds: number };
  };
  network?: { accessInternet: { enabled: boolean }; accessVpc: { enabled: boolean } };
  tools?: AgentToolRef[];
  environment?: { credentialReferences: { credentialId: string }[] };
}

/** 真实调用 CreateManagedAgent（ROA POST /workspaces/{ws}/managed-agents）：受理即返回（异步部署），
 *  需经 getManagedAgent 轮询 Running + latestVersionStatus=succeeded；不传 clientToken（官方无幂等保证） */
export async function createManagedAgent(
  region: string, workspaceId: string, body: CreateManagedAgentBody, ak: string, sk: string, securityToken?: string,
): Promise<{ agentId: string; name: string; status: string }> {
  const json = await acsRequest<Record<string, unknown>>({
    host: agentcoreHost(region),
    path: '/workspaces/' + encodeURIComponent(workspaceId) + '/managed-agents',
    style: 'roa', action: 'CreateManagedAgent', version: '2026-08-04', method: 'POST',
    body,
    accessKeyId: ak, accessKeySecret: sk, securityToken,
    timeoutMs: 30000, // 受理含配置校验，较只读放宽
  });
  const d = (json.data || {}) as Record<string, unknown>;
  return { agentId: String(d.agentId ?? ''), name: String(d.name ?? ''), status: String(d.status ?? '') };
}

/** 真实调用 DeleteManagedAgent（ROA DELETE）：仅用于约定名 Failed 实例的清理重建（设计 §6.4 双条件限定） */
export async function deleteManagedAgent(
  region: string, workspaceId: string, agentId: string, ak: string, sk: string, securityToken?: string,
): Promise<void> {
  await acsRequest<Record<string, unknown>>({
    host: agentcoreHost(region),
    path: '/workspaces/' + encodeURIComponent(workspaceId) + '/managed-agents/' + encodeURIComponent(agentId),
    style: 'roa', action: 'DeleteManagedAgent', version: '2026-08-04', method: 'DELETE',
    accessKeyId: ak, accessKeySecret: sk, securityToken,
  });
}
