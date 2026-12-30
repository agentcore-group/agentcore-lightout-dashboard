import { acsGet, acsRequest } from './acs-signature';
import { agentcoreHost } from './agentcore';
import { AdapterError } from '../domain/ports';

/**
 * AgentCore 管理面（控制面）写原语 + 补全现有读原语的 status 字段（创建 Agent 团队 P0 用）。
 * 复用 acs-signature 的 ROA ACS3 签名与 agentcoreHost；version='2026-08-04'，与 agentcore.ts / managed-agent-admin.ts 一致。
 * 敏感字段（模型连接 apiKeys、用户初始密码）只出现在本次请求 body，绝不进返回值 / DTO / 日志。
 */

export interface AgentcoreAdminCtx { region: string; workspaceId: string; ak: string; sk: string; securityToken?: string }

function requestContext(rt: AgentcoreAdminCtx) {
  return { host: agentcoreHost(rt.region), style: 'roa' as const, version: '2026-08-04', accessKeyId: rt.ak, accessKeySecret: rt.sk, securityToken: rt.securityToken };
}

/** 从响应里取字段：优先 json.data，兜底 json 顶层（不同 action 包裹层级不统一） */
function fieldOf(json: Record<string, unknown>, key: string): string {
  const d = (json.data || {}) as Record<string, unknown>;
  return String(d[key] ?? json[key] ?? '');
}

/** 列表响应统一取 items：优先 json.items，兜底 json.data.items */
function firstItems(json: Record<string, unknown>): Array<Record<string, unknown>> {
  const d = (json.data || {}) as Record<string, unknown>;
  const arr = json.items ?? d.items;
  return Array.isArray(arr) ? (arr as Array<Record<string, unknown>>) : [];
}

/** 分页式列表响应（Skills 等走 data.pageItems 信封，与 items 不同） */
function pageItems(json: Record<string, unknown>): Array<Record<string, unknown>> {
  const d = (json.data || {}) as Record<string, unknown>;
  const arr = d.pageItems ?? json.pageItems ?? json.items ?? d.items;
  return Array.isArray(arr) ? (arr as Array<Record<string, unknown>>) : [];
}

/* ==================== 模型连接 ==================== */

/** ListModelConnections（ROA GET /workspaces/{ws}/model-connections）：工作空间下模型连接清单。
 *  REQ-2026-1598 D1 修复 additive 增键：providerType/endpoint/protocol 定义三键（平台清单 items[] 原生携带，
 *  见 REQ-2026-1016 设计 §API 探查）——GetModelConnection 详情读不回定义字段时的回落来源；原样投影不造数，
 *  既有调用方只读 connectionId/name/status 零影响。 */
export async function listModelConnections(rt: AgentcoreAdminCtx): Promise<Array<{ connectionId: string; name: string; status: string; providerType: string; endpoint: string; protocol: string }>> {
  const json = await acsGet<Record<string, unknown>>({
    ...requestContext(rt),
    action: 'ListModelConnections',
    path: `/workspaces/${encodeURIComponent(rt.workspaceId)}/model-connections`,
    query: { maxResults: '100' },
  });
  return firstItems(json)
    .map(m => ({
      connectionId: String(m.connectionId ?? ''), name: String(m.name ?? ''), status: String(m.status ?? ''),
      providerType: String(m.providerType ?? ''), endpoint: String(m.endpoint ?? ''), protocol: String(m.protocol ?? ''),
    }))
    .filter(m => m.connectionId && !m.connectionId.startsWith('mc-platform-') && m.name !== '平台内置');
}

/** GetModelConnection：单个连接详情（就绪轮询 status=Active 用）。
 *  REQ-2026-1598 additive 增键：providerType/endpoint/protocol 定义骨架（模板导出/另存补全连接定义用）；
 *  D1 修复：双信封防御（data 优先/顶层兜底，fieldOf 先例）——真实平台详情可能不回定义字段，
 *  服务层以 ListModelConnections 条目回落补全（readConnectionDefinition），两来源均不完整才 422；
 *  防御式 String 缺省 ''，不造数；apiKeys 等凭证值字段一律不投影。 */
export async function getModelConnection(rt: AgentcoreAdminCtx, connectionId: string): Promise<{ connectionId: string; name: string; status: string; providerType: string; endpoint: string; protocol: string }> {
  const json = await acsGet<Record<string, unknown>>({
    ...requestContext(rt),
    action: 'GetModelConnection',
    path: `/workspaces/${encodeURIComponent(rt.workspaceId)}/model-connections/${encodeURIComponent(connectionId)}`,
  });
  return {
    connectionId: fieldOf(json, 'connectionId'),
    name: fieldOf(json, 'name'),
    status: fieldOf(json, 'status'),
    providerType: fieldOf(json, 'providerType'),
    endpoint: fieldOf(json, 'endpoint'),
    protocol: fieldOf(json, 'protocol'),
  };
}

/** CreateModelConnection（POST）：apiKeys 仅进请求体，绝不回传/落日志 */
export async function createModelConnection(
  rt: AgentcoreAdminCtx,
  body: { name: string; providerType: string; endpoint: string; protocol: string; apiKeys: string[] },
): Promise<{ connectionId: string }> {
  const json = await acsRequest<Record<string, unknown>>({
    ...requestContext(rt),
    action: 'CreateModelConnection',
    path: `/workspaces/${encodeURIComponent(rt.workspaceId)}/model-connections`,
    method: 'POST',
    body,
  });
  const connectionId = fieldOf(json, 'connectionId');
  if (!connectionId) throw new AdapterError('创建模型连接响应缺少 connectionId，请对账后再试');
  return { connectionId };
}

/* ==================== 用户 ==================== */

/** ListUsers：工作空间用户清单（按 name 幂等复用） */
export async function listUsers(rt: AgentcoreAdminCtx): Promise<Array<{ userId: string; name: string; displayName?: string }>> {
  const json = await acsGet<Record<string, unknown>>({
    ...requestContext(rt),
    action: 'ListUsers',
    path: `/workspaces/${encodeURIComponent(rt.workspaceId)}/users`,
    query: { maxResults: '100' },
  });
  return firstItems(json)
    .map(u => ({ userId: String(u.agentCoreUserId ?? u.userId ?? u.id ?? ''), name: String(u.name ?? u.userName ?? ''), displayName: String(u.displayName ?? '') }))
    .filter(u => u.userId);
}

/** CreateUser：authMethod='password' + 显式初始密码（密码仅进请求体，绝不回传/落日志） */
export async function createUser(
  rt: AgentcoreAdminCtx,
  body: { name: string; displayName?: string; email?: string; authMethod: string; password: string },
): Promise<{ userId: string }> {
  const json = await acsRequest<Record<string, unknown>>({
    ...requestContext(rt),
    action: 'CreateUser',
    path: `/workspaces/${encodeURIComponent(rt.workspaceId)}/users`,
    method: 'POST',
    body,
  });
  // AgentCore 用户 id 字段名是 agentCoreUserId（List/Create 一致），非 userId；保留 userId 仅作旧版本兜底
  const userId = fieldOf(json, 'agentCoreUserId') || fieldOf(json, 'userId');
  if (!userId) throw new AdapterError('创建用户响应缺少 agentCoreUserId，请对账后再试');
  return { userId };
}

/* ==================== 团队 ==================== */

/** ListTeams（带 status）：既有 agentcore.listTeams 只留 name，这里补 status（就绪轮询 Active 用） */
export async function listTeamsWithStatus(rt: AgentcoreAdminCtx): Promise<Array<{ teamId: string; name: string; status: string }>> {
  const json = await acsGet<Record<string, unknown>>({
    ...requestContext(rt),
    action: 'ListTeams',
    path: `/workspaces/${encodeURIComponent(rt.workspaceId)}/teams`,
    query: { maxResults: '100' },
  });
  const d = (json.data || {}) as Record<string, unknown>;
  const raw = (json.items ?? d.items ?? d.teams ?? []) as Array<Record<string, unknown>>;
  return raw
    .map(t => ({ teamId: String(t.teamId ?? t.id ?? ''), name: String(t.name ?? t.teamName ?? ''), status: String(t.status ?? '') }))
    .filter(t => t.teamId);
}

/** CreateTeam：users 恰好 1 个 ADMIN、agents 恰好 1 个 LEADER（契约在编排层前置保证） */
export async function createTeam(
  rt: AgentcoreAdminCtx,
  body: { name: string; users: Array<{ userId: string; teamRole: string }>; agents: Array<{ agentId: string; teamRole: string }> },
): Promise<{ teamId: string }> {
  const json = await acsRequest<Record<string, unknown>>({
    ...requestContext(rt),
    action: 'CreateTeam',
    path: `/workspaces/${encodeURIComponent(rt.workspaceId)}/teams`,
    method: 'POST',
    body,
  });
  const teamId = fieldOf(json, 'teamId');
  if (!teamId) throw new AdapterError('创建团队响应缺少 teamId，请对账后再试');
  return { teamId };
}

/* ==================== 智能体 ==================== */

/** ListManagedAgents 完整分页（按 name + description 幂等复用）：分页口径与 managed-agent-admin.ensureIsolatedManagedAgent 一致 */
export async function listManagedAgentsFull(rt: AgentcoreAdminCtx): Promise<Array<{ agentId: string; name: string; description: string }>> {
  const items: Array<{ agentId: string; name: string; description: string }> = [];
  let nextToken = '', pages = 0;
  do {
    const json = await acsGet<Record<string, unknown>>({
      ...requestContext(rt),
      action: 'ListManagedAgents',
      path: `/workspaces/${encodeURIComponent(rt.workspaceId)}/managed-agents`,
      query: { maxResults: '100', ...(nextToken ? { nextToken } : {}) },
    });
    if (!Array.isArray(json.items)) throw new AdapterError('智能体列表响应不完整，不冒险重复创建');
    for (const a of json.items as Array<Record<string, unknown>>) {
      items.push({ agentId: String(a.agentId ?? ''), name: String(a.name ?? ''), description: String(a.description ?? '') });
    }
    nextToken = typeof json.nextToken === 'string' ? json.nextToken : '';
    if (++pages > 100) throw new AdapterError('智能体列表分页超限，停止创建');
  } while (nextToken);
  return items.filter(i => i.agentId);
}

/** CreateManagedAgent（POST /workspaces/{ws}/managed-agents）：body 为完整 spec（由编排层组装）。
 *  当前无 clientToken 幂等保证——调用方必须先 ListManangedAgentsFull 按名核对，不得盲目重试 POST。 */
export async function createManagedAgent(rt: AgentcoreAdminCtx, spec: Record<string, unknown>): Promise<{ agentId: string }> {
  const json = await acsRequest<Record<string, unknown>>({
    ...requestContext(rt),
    action: 'CreateManagedAgent',
    path: `/workspaces/${encodeURIComponent(rt.workspaceId)}/managed-agents`,
    method: 'POST',
    body: spec,
    timeoutMs: 30000,
  });
  const d = (json.data || {}) as Record<string, unknown>;
  const agentId = String(d.agentId ?? json.agentId ?? '');
  if (!agentId) throw new AdapterError('创建智能体响应缺少 agentId，请对账后再试（不得直接重试 POST）');
  return { agentId };
}

/* ==================== Skills ==================== */

export interface SkillListItem { name: string; version: string; description: string }

/** ListSkills（ROA GET /workspaces/{ws}/skills）：信封 data.pageItems，item 以 name 为唯一标识 */
export async function listSkills(rt: AgentcoreAdminCtx): Promise<SkillListItem[]> {
  const json = await acsGet<Record<string, unknown>>({
    ...requestContext(rt),
    action: 'ListSkills',
    path: `/workspaces/${encodeURIComponent(rt.workspaceId)}/skills`,
    query: { maxResults: '100' },
  });
  return pageItems(json)
    .map(s => ({
      name: String(s.name ?? ''),
      version: String((s.labels as Record<string, unknown> | undefined)?.latest ?? ''),
      description: String(s.description ?? ''),
    }))
    .filter(s => s.name);
}

export interface MarketSkillItem { name: string; version: string; description: string; owner: string; downloadCount: number }

/** ListSkills scope=PUBLIC（Skill 广场）：公开读/公开写 skill，按下载量排序（广场热度）；
 *  供创建向导「从广场选择」浏览；加入团队时按 name 走 REFERENCE（与复用已有同一口径），不做副本导入 */
export async function listSkillMarket(rt: AgentcoreAdminCtx): Promise<MarketSkillItem[]> {
  const json = await acsGet<Record<string, unknown>>({
    ...requestContext(rt),
    action: 'ListSkills',
    path: `/workspaces/${encodeURIComponent(rt.workspaceId)}/skills`,
    query: { scope: 'PUBLIC', orderBy: 'download_count', maxResults: '100' },
  });
  return pageItems(json)
    .map(s => ({
      name: String(s.name ?? ''),
      version: String((s.labels as Record<string, unknown> | undefined)?.latest ?? ''),
      description: String(s.description ?? ''),
      owner: String(s.owner ?? ''),
      downloadCount: Number(s.downloadCount ?? 0),
    }))
    .filter(s => s.name);
}

/** GetSkillDetail（GET /workspaces/{ws}/skills/{skillName}）：详情含 versions/labels.latest/editingVersion/draftMode */
export async function getSkillDetail(rt: AgentcoreAdminCtx, skillName: string): Promise<Record<string, unknown>> {
  const json = await acsGet<Record<string, unknown>>({
    ...requestContext(rt),
    action: 'GetSkillDetail',
    path: `/workspaces/${encodeURIComponent(rt.workspaceId)}/skills/${encodeURIComponent(skillName)}`,
    query: { workspaceId: rt.workspaceId, skillName },
  });
  return (json.data || {}) as Record<string, unknown>;
}

/** GetSkillImportFileUrl（GET .../skill-actions/get-import-file-url）：申请官方 zip 导入入口（OSS 预签名上传地址 + 对象名） */
export async function getSkillImportFileUrl(rt: AgentcoreAdminCtx): Promise<{ uploadUrl: string; ossObjectName: string; maxSize: number }> {
  const json = await acsGet<Record<string, unknown>>({
    ...requestContext(rt),
    action: 'GetSkillImportFileUrl',
    path: `/workspaces/${encodeURIComponent(rt.workspaceId)}/skill-actions/get-import-file-url`,
    query: { workspaceId: rt.workspaceId, contentType: 'application/zip' },
  });
  const d = (json.data || {}) as Record<string, unknown>;
  const uploadUrl = String(d.uploadUrl ?? '');
  const ossObjectName = String(d.ossObjectName ?? '');
  if (!uploadUrl || !ossObjectName) throw new AdapterError('Skill 导入入口申请失败（响应缺少上传地址），请稍后重试');
  return { uploadUrl, ossObjectName, maxSize: Number(d.maxSize ?? 0) };
}

/** UploadSkillViaOss（POST .../skill-actions/upload-via-oss）：触发 AgentCore 从 OSS 导入 zip；返回 data = 真实 skillName（取自 zip 内 SKILL.md 的 name） */
export async function uploadSkillViaOss(
  rt: AgentcoreAdminCtx, body: { ossObjectName: string; targetVersion: string; overwrite: boolean },
): Promise<{ skillName: string }> {
  const json = await acsRequest<Record<string, unknown>>({
    ...requestContext(rt),
    action: 'UploadSkillViaOss',
    path: `/workspaces/${encodeURIComponent(rt.workspaceId)}/skill-actions/upload-via-oss`,
    method: 'POST',
    query: { workspaceId: rt.workspaceId },
    body,
    timeoutMs: 60000,
  });
  const skillName = String(json.data ?? '');
  if (!skillName) throw new AdapterError('Skill 导入响应缺少 skillName，请对账后再试');
  return { skillName };
}

/** ForcePublishSkillVersion（POST .../skills/{name}/versions/{v}/actions/force-publish）：HEAD 草稿模式下产出正式版本并推进 latest 标签 */
export async function forcePublishSkillVersion(rt: AgentcoreAdminCtx, skillName: string, version: string): Promise<void> {
  await acsRequest<Record<string, unknown>>({
    ...requestContext(rt),
    action: 'ForcePublishSkillVersion',
    path: `/workspaces/${encodeURIComponent(rt.workspaceId)}/skills/${encodeURIComponent(skillName)}/versions/${encodeURIComponent(version)}/actions/force-publish`,
    method: 'POST',
    query: { workspaceId: rt.workspaceId, skillName, skillVersion: version },
    // REQ-2026-1693 核对注记：官方 OpenAPI 2026-08-04 中 updateLatestLabel 已废弃（服务端发布时固定更新 latest，
    // 传值不生效）；现传 'true' 无害，保持既有行为零改动。
    body: { updateLatestLabel: 'true' },
    timeoutMs: 60000,
  });
}

/** DownloadSkillVersionViaOss（GET /workspaces/{ws}/skills/{name}/versions/{v}/actions/download-via-oss）：
 *  REQ-2026-1693 additive 新增（官方 OpenAPI 2026-08-04 真实存在，SDK 3.9.0 download_skill_version_via_oss 核对一致；
 *  更正 REQ-2026-1598「无 zip 下载原语」旧判定）。响应 RestResult<String>，data=OSS 预签名下载 URL。
 *  **URL 仅内存流转**：调用方即时 fetch 下载并校验，禁止存储/落日志/进 DTO（AC 基线）。 */
export async function downloadSkillVersionViaOss(rt: AgentcoreAdminCtx, skillName: string, skillVersion: string): Promise<string> {
  const json = await acsGet<Record<string, unknown>>({
    ...requestContext(rt),
    action: 'DownloadSkillVersionViaOss',
    path: `/workspaces/${encodeURIComponent(rt.workspaceId)}/skills/${encodeURIComponent(skillName)}/versions/${encodeURIComponent(skillVersion)}/actions/download-via-oss`,
    query: { workspaceId: rt.workspaceId, skillName, skillVersion },
  });
  const url = String(json.data ?? '');
  if (!url) throw new AdapterError(`Skill「${skillName}」版本 ${skillVersion} 下载地址申请失败（响应缺少 data），请稍后重试`);
  return url;
}

/** 把 zip 字节流 PUT 到 AgentCore 预签名 OSS 地址（非 ACS 签名，直接对 uploadUrl 发原始 PUT） */
export async function putSkillZipToOss(uploadUrl: string, zip: Buffer): Promise<void> {
  let res: Response;
  try {
    res = await fetch(uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/zip', 'Content-Length': String(zip.length) },
      body: zip as unknown as Uint8Array,
      signal: AbortSignal.timeout(60000),
    });
  } catch (e) {
    throw new AdapterError('上传 Skill zip 到 OSS 失败：' + ((e as Error).message || '网络错误'));
  }
  if (res.status < 200 || res.status >= 300) {
    throw new AdapterError('上传 Skill zip 到 OSS 被拒（HTTP ' + res.status + '），请稍后重试');
  }
}

/* ==================== 凭证 ==================== */

export interface CredentialListItem { credentialId: string; name: string; credentialType: string; description: string }

/** ListCredentials（GET /workspaces/{ws}/credentials）：item 含 credentialId/name/credentialType（metadata 已脱敏，不回传） */
export async function listCredentials(rt: AgentcoreAdminCtx): Promise<CredentialListItem[]> {
  const json = await acsGet<Record<string, unknown>>({
    ...requestContext(rt),
    action: 'ListCredentials',
    path: `/workspaces/${encodeURIComponent(rt.workspaceId)}/credentials`,
    query: { maxResults: '100' },
  });
  return firstItems(json)
    .map(c => ({
      credentialId: String(c.credentialId ?? ''),
      name: String(c.name ?? ''),
      credentialType: String(c.credentialType ?? ''),
      description: String(c.description ?? ''),
    }))
    .filter(c => c.credentialId);
}

/** CreateCredential（POST /workspaces/{ws}/credentials）：credentialMetadata 为 JSON 字符串（apiKey：{"apiKey":"..."}）；
 *  apiKey 明文仅进请求体，绝不回传/落日志 */
export async function createCredential(
  rt: AgentcoreAdminCtx,
  body: { name: string; credentialType: string; credentialMetadata: string; description?: string },
): Promise<{ credentialId: string }> {
  const json = await acsRequest<Record<string, unknown>>({
    ...requestContext(rt),
    action: 'CreateCredential',
    path: `/workspaces/${encodeURIComponent(rt.workspaceId)}/credentials`,
    method: 'POST',
    body,
  });
  const credentialId = fieldOf(json, 'credentialId');
  if (!credentialId) throw new AdapterError('创建凭证响应缺少 credentialId，请对账后再试');
  return { credentialId };
}

/* ==================== MCP ==================== */

export interface McpListItem { mcpServerId: string; name: string; status: string; type: string }

/** ListMcps（GET /workspaces/{ws}/mcp-servers）：item 含 mcpServerId/name/status（READY 就绪）/type */
export async function listMcps(rt: AgentcoreAdminCtx): Promise<McpListItem[]> {
  const json = await acsGet<Record<string, unknown>>({
    ...requestContext(rt),
    action: 'ListMcps',
    path: `/workspaces/${encodeURIComponent(rt.workspaceId)}/mcp-servers`,
    query: { maxResults: '100' },
  });
  return firstItems(json)
    .map(m => ({
      mcpServerId: String(m.mcpServerId ?? ''),
      name: String(m.name ?? ''),
      status: String(m.status ?? ''),
      type: String(m.type ?? ''),
    }))
    .filter(m => m.mcpServerId);
}

/** GetMcp（GET /workspaces/{ws}/mcp-servers/{mcpServerId}）：单个详情（就绪轮询 status=READY 用，列表兜底）。
 *  REQ-2026-1598 additive 增键：type/addresses/protocol/description 定义骨架 + auth{enabled,headerName,authType}
 *  （模板导出回读矩阵用）；auth 只投影骨架三键，directProxy.value / httpToMcp[].credential 等凭证值一律不投影。 */
export async function getMcp(rt: AgentcoreAdminCtx, mcpServerId: string): Promise<{ mcpServerId: string; name: string; status: string; type: string; addresses: string[]; protocol: string; description: string; auth: { enabled: boolean; headerName: string; authType: string } }> {
  const json = await acsGet<Record<string, unknown>>({
    ...requestContext(rt),
    action: 'GetMcp',
    path: `/workspaces/${encodeURIComponent(rt.workspaceId)}/mcp-servers/${encodeURIComponent(mcpServerId)}`,
  });
  const d = (json.data || {}) as Record<string, unknown>;
  const auth = (d.auth && typeof d.auth === 'object' ? d.auth : {}) as Record<string, unknown>;
  const dp = (auth.directProxy && typeof auth.directProxy === 'object' ? auth.directProxy : {}) as Record<string, unknown>;
  const h2mArr = Array.isArray(auth.httpToMcp) ? auth.httpToMcp : [];
  const h2m = (h2mArr[0] && typeof h2mArr[0] === 'object' ? h2mArr[0] : {}) as Record<string, unknown>;
  const enabled = auth.enabled === true;
  return {
    mcpServerId: String(d.mcpServerId ?? ''),
    name: String(d.name ?? ''),
    status: String(d.status ?? ''),
    type: String(d.type ?? ''),
    addresses: Array.isArray(d.addresses) ? d.addresses.map(String) : [],
    protocol: String(d.protocol ?? ''),
    description: String(d.description ?? ''),
    auth: {
      enabled,
      headerName: String(dp.name ?? h2m.name ?? ''),
      // DIRECT_PROXY 启用时认证语义恒 apiKey（与 buildMcpAuth 创建口径一致）；HTTP_TO_MCP 取条目 type
      authType: String(h2m.type ?? (enabled ? 'apiKey' : '')),
    },
  };
}

/** CreateMcp（POST /workspaces/{ws}/mcp-servers）：地址/类型/协议 + auth；
 *  auth 的 header 值与 apiKey 仅进请求体，绝不回传/落日志 */
export async function createMcp(
  rt: AgentcoreAdminCtx,
  body: Record<string, unknown>,
): Promise<{ mcpServerId: string }> {
  const json = await acsRequest<Record<string, unknown>>({
    ...requestContext(rt),
    action: 'CreateMcp',
    path: `/workspaces/${encodeURIComponent(rt.workspaceId)}/mcp-servers`,
    method: 'POST',
    body,
  });
  const mcpServerId = fieldOf(json, 'mcpServerId');
  if (!mcpServerId) throw new AdapterError('创建 MCP 服务响应缺少 mcpServerId，请对账后再试');
  return { mcpServerId };
}