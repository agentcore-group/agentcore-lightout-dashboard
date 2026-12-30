import { acsGet, acsRequest } from './acs-signature';
import { agentcoreHost } from './agentcore';
import { AdapterError } from '../domain/ports';
import { z } from 'zod';
import { assertDesiredAgentIsolation, buildIsolatedManagedAgentSpec, type ManagedAgentRole } from '../domain/managed-agent-isolation';

export interface ManagedAgentContext { region: string; workspaceId: string; ak: string; sk: string; securityToken?: string }
function requestContext(rt: ManagedAgentContext) {
  return { host: agentcoreHost(rt.region), style: 'roa' as const, version: '2026-08-04', accessKeyId: rt.ak, accessKeySecret: rt.sk, securityToken: rt.securityToken };
}
export async function getManagedAgentSpecification(rt: ManagedAgentContext, agentId: string): Promise<Record<string, unknown>> {
  const json = await acsGet<Record<string, unknown>>({ ...requestContext(rt), action: 'GetManagedAgent', path: `/workspaces/${encodeURIComponent(rt.workspaceId)}/managed-agents/${encodeURIComponent(agentId)}` });
  const d = json.data as Record<string, unknown> | undefined;
  if (!d || d.agentId !== agentId || d.workspaceId !== rt.workspaceId) throw new AdapterError('Agent平台响应归属不匹配');
  return d;
}

/** 验收工具专用：只更新专用身份的指令，不改网络、模型、工具或共享团队；禁止隐式重试。 */
export async function updateIsolatedAgentInstruction(rt: ManagedAgentContext, agentId: string, role: ManagedAgentRole, expectedHash: string, instruction: string, permitUpdate = false): Promise<void> {
  if (!permitUpdate) throw new AdapterError('验收指令更新需要显式部署授权及持久化意图');
  const current = await getManagedAgentSpecification(rt, agentId);
  if (current.description !== `heideng-managed:p3:${role}:v1` || assertDesiredAgentIsolation(current, role) !== expectedHash) throw new AdapterError('专用Agent配置漂移，不覆盖未知身份或原Agent');
  z.string().min(1).max(20000).parse(instruction);
  await acsRequest({ ...requestContext(rt), action: 'UpdateManagedAgent', path: `/workspaces/${encodeURIComponent(rt.workspaceId)}/managed-agents/${encodeURIComponent(agentId)}`, method: 'PATCH', body: { instruction }, timeoutMs: 30000 });
}

const sandboxSchema = z.object({
  sandboxId: z.string().min(1), phase: z.string().min(1),
  activeSessionCount: z.number().int().nonnegative(),
  maxConcurrentSessions: z.number().int().positive().nullable(),
  harnessVersion: z.string().nullable().optional(),
  updateAvailable: z.boolean().nullable().optional(),
  updateFailed: z.boolean().nullable().optional(),
});
export type ManagedAgentSandbox = z.infer<typeof sandboxSchema>;

/** 官方ListSandboxes：查询实际实例，不把Agent期望配置当运行事实；保留未知版本/更新状态。 */
export async function listManagedAgentSandboxes(rt: ManagedAgentContext, agentId: string, serviceEndpointId?: string): Promise<{ items: ManagedAgentSandbox[]; requestIds: string[] }> {
  const items: ManagedAgentSandbox[] = [], requestIds: string[] = [], tokens = new Set<string>();
  let nextToken = '', total: number | undefined;
  do {
    const json = await acsGet<Record<string, unknown>>({ ...requestContext(rt), action: 'ListSandboxes', path: `/workspaces/${encodeURIComponent(rt.workspaceId)}/managed-agents/${encodeURIComponent(agentId)}/sandboxes`, query: { maxResults: '100', ...(serviceEndpointId ? { serviceEndpointId } : {}), ...(nextToken ? { nextToken } : {}) } });
    const parsed = z.object({ success: z.literal(true), code: z.literal('SUCCESS'), requestId: z.string().min(1), totalCount: z.number().int().nonnegative(), items: z.array(sandboxSchema), nextToken: z.string().nullable().optional() }).safeParse(json);
    if (!parsed.success) throw new AdapterError('实际实例响应不完整或查询失败，不能验证运行时隔离');
    const page = parsed.data;
    if (total !== undefined && total !== page.totalCount) throw new AdapterError('实际实例分页期间发生变化，请重新只读核验');
    total = page.totalCount; items.push(...page.items); requestIds.push(page.requestId);
    nextToken = page.nextToken || '';
    if (nextToken && tokens.has(nextToken) || requestIds.length > 100) throw new AdapterError('实际实例分页不完整，停止验证');
    tokens.add(nextToken);
  } while (nextToken);
  if (items.length !== total || new Set(items.map(s => s.sandboxId)).size !== items.length) throw new AdapterError('实际实例列表有重复或缺页，停止验证');
  return { items, requestIds };
}

const sessionSchema = z.object({ sessionId: z.string().min(1), sourceType: z.enum(['API', 'CONSOLE_DEBUG', 'EXTERNAL_CHANNEL', 'UNKNOWN']), channelType: z.string().nullable().optional() });
export type ManagedSandboxSession = z.infer<typeof sessionSchema>;

/** 官方ListSandboxSessions只读查询：绑定实际实例及同一端点，完整分页；不取消或释放会话。 */
export async function listManagedSandboxSessions(rt: ManagedAgentContext, agentId: string, sandboxId: string, serviceEndpointId?: string): Promise<{ items: ManagedSandboxSession[]; requestIds: string[] }> {
  const items: ManagedSandboxSession[] = [], requestIds: string[] = [], tokens = new Set<string>();
  let nextToken = '', total: number | undefined;
  do {
    const json = await acsGet<Record<string, unknown>>({ ...requestContext(rt), action: 'ListSandboxSessions', path: `/workspaces/${encodeURIComponent(rt.workspaceId)}/managed-agents/${encodeURIComponent(agentId)}/sandboxes/${encodeURIComponent(sandboxId)}/sessions`, query: { maxResults: '100', ...(serviceEndpointId ? { serviceEndpointId } : {}), ...(nextToken ? { nextToken } : {}) } });
    const parsed = z.object({ success: z.literal(true), code: z.literal('SUCCESS'), requestId: z.string().min(1), totalCount: z.number().int().nonnegative(), items: z.array(sessionSchema), nextToken: z.string().nullable().optional() }).safeParse(json);
    if (!parsed.success) throw new AdapterError('实际会话响应不完整或查询失败，停止验收');
    const page = parsed.data;
    if (total !== undefined && total !== page.totalCount) throw new AdapterError('实际会话分页期间发生变化，请重新只读核验');
    total = page.totalCount; items.push(...page.items); requestIds.push(page.requestId);
    nextToken = page.nextToken || '';
    if (nextToken && tokens.has(nextToken) || requestIds.length > 100) throw new AdapterError('实际会话分页不完整，停止验收');
    tokens.add(nextToken);
  } while (nextToken);
  if (items.length !== total || new Set(items.map(s => s.sessionId)).size !== items.length) throw new AdapterError('实际会话列表有重复或缺页，停止验收');
  return { items, requestIds };
}

/** 部署工具专用：调用者须持有持久化部署意图/互斥锁，网页保存配置不能隐式创建Agent。 */
export async function ensureIsolatedManagedAgent(rt: ManagedAgentContext, sourceAgentId: string, role: ManagedAgentRole, permitCreate = false): Promise<{ agentId: string; created: boolean }> {
  const source = await getManagedAgentSpecification(rt, sourceAgentId);
  const spec = buildIsolatedManagedAgentSpec(source, role);
  let nextToken = '', pages = 0;
  const matches: Array<Record<string, unknown>> = [];
  do {
    const json = await acsGet<Record<string, unknown>>({ ...requestContext(rt), action: 'ListManagedAgents', path: `/workspaces/${encodeURIComponent(rt.workspaceId)}/managed-agents`, query: { maxResults: '100', ...(nextToken ? { nextToken } : {}) } });
    if (!Array.isArray(json.items)) throw new AdapterError('Agent列表响应不完整，不冒险重复创建');
    matches.push(...(json.items as Array<Record<string, unknown>>).filter(a => a.name === spec.name));
    nextToken = typeof json.nextToken === 'string' ? json.nextToken : '';
    if (++pages > 100) throw new AdapterError('Agent列表分页超限，停止创建');
  } while (nextToken);
  if (matches.length > 1) throw new AdapterError('专用Agent名称不唯一，请先对账，不重复创建');
  if (matches.length) {
    const id = String(matches[0].agentId || '');
    const existing = await getManagedAgentSpecification(rt, id);
    if (existing.description !== spec.description || assertDesiredAgentIsolation(existing, role) !== assertDesiredAgentIsolation(spec, role)) throw new AdapterError('同名Agent配置不属于本次部署，不覆盖原身份');
    return { agentId: id, created: false };
  }
  if (!permitCreate) throw new AdapterError('专用Agent尚未创建，需显式部署授权');
  // CreateManagedAgent当前无clientToken幂等保证；超时停止，下一次必须先完整查询同名身份。
  const json = await acsRequest<Record<string, unknown>>({ ...requestContext(rt), action: 'CreateManagedAgent', path: `/workspaces/${encodeURIComponent(rt.workspaceId)}/managed-agents`, method: 'POST', body: spec, timeoutMs: 30000 });
  const d = json.data as Record<string, unknown> | undefined;
  const agentId = String(d?.agentId || '');
  if (!agentId) throw new AdapterError('创建响应缺少AgentId，必须先对账，不能直接重试POST');
  return { agentId, created: true };
}
