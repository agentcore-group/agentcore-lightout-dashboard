import { AdapterError } from '../domain/ports';
import {
  listMcps, getMcp, probeMcpOrigin, createMcp, updateMcpAuth, listMcpTools,
  getAgentTools, appendAgentMcpTool, type AgentcoreMcp,
} from '../adapters/agentcore';
import { normalizeInstanceBase } from '../adapters/yunxiao';
import { openYunxiaoCredential, yunxiaoOrgOf, YUNXIAO_DEFAULT, type YunxiaoCredentialInput } from './yunxiao-credential-service';
import { resolveProjectAgentcoreRuntime } from './sync-service';
import { resolveAgent } from './requirement-service';
import { getProject } from './project-service';
import { recordEvent } from './event-service';

/**
 * Agent 云效 MCP 能力校验与一键配置：
 *  - 校验（只读）：下发前检查目标 Agent 是否挂载云效/Codeup MCP，缺则给出可操作提示；
 *  - 一键配置：创建/复用工作空间级云效官方托管 MCP（DIRECT_PROXY，{组织域名}/ai/mcp），
 *    再挂载到目标 Agent（PATCH tools 触发重新部署）。
 * 凭证纪律：云效 PAT 仅内存流转进 MCP 认证配置；DTO/日志/事件一律不含凭证值。
 */

/** 一键创建的工作空间 MCP 服务名（稳定标识，便于复用与识别） */
const MCP_NAME = 'yunxiao-devops';
/** 工具集限定：只暴露代码管理类工具，控制模型上下文占用（基础工具服务端始终包含） */
const TOOLSETS = 'code-management';
const AUTH_HEADER = 'Authorization';

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

function hostOf(base: string): string {
  try { return new URL(base.startsWith('http') ? base : 'https://' + base).hostname; } catch { return base; }
}

/** 云效官方托管 MCP 地址：组织域名 + /ai/mcp（Region 站与中心站同构） */
function yunxiaoMcpUrl(apiBaseUrl: string): string {
  return normalizeInstanceBase(apiBaseUrl) + '/ai/mcp?toolsets=' + TOOLSETS;
}

/** 解析项目代码/需求源绑定的云效组织并解密其凭证（repo 为 codeup 时优先；否则 req 为 yunxiao；均无则回落默认实例）。
 *  REQ-2026-1693 additive 导出：provision/preflight 复用同一解析口径（设计 §5.1/§5.2）。 */
export async function projectYunxiaoCred(projectId: number): Promise<YunxiaoCredentialInput | null> {
  let org = YUNXIAO_DEFAULT;
  try {
    const proj = await getProject(projectId);
    const repoProvider = String(proj.sources?.repo?.provider ?? '');
    if (repoProvider === 'codeup' || repoProvider.startsWith('codeup-')) {
      org = yunxiaoOrgOf(repoProvider);
    } else {
      const reqProvider = String(proj.sources?.req?.provider ?? '');
      if (reqProvider === 'yunxiao' || reqProvider.startsWith('yunxiao-')) org = yunxiaoOrgOf(reqProvider);
    }
  } catch { /* 读不到项目时回落默认实例 */ }
  return openYunxiaoCredential(org === YUNXIAO_DEFAULT ? undefined : org);
}

/** 判定一个工作空间 MCP 是否云效服务：地址指向云效组织域名的 /ai/mcp，或名称命中约定/关键词。
 *  REQ-2026-1693 additive 导出：preflight 重名三态判定复用（禁止仅同名认定等价，设计 §5.2）。 */
export function isYunxiaoMcp(m: AgentcoreMcp, credHost: string): boolean {
  if (m.name === MCP_NAME) return true;
  if (/yunxiao|codeup|devops/i.test(m.name)) return true;
  return m.addresses.some(a => {
    try { const u = new URL(a); return u.hostname === credHost && u.pathname.startsWith('/ai/mcp'); } catch { return false; }
  });
}

/** 判定 agent 已挂载的工具/镜像 MCP 是否云效相关 */
function matchYunxiaoTools(tools: Array<{ name: string; type: string }>, yxMcp: AgentcoreMcp | null): string[] {
  return tools
    .filter(t => t.type === 'MCP' && ((yxMcp && t.name === yxMcp.name) || /yunxiao|codeup|devops/i.test(t.name)))
    .map(t => t.name);
}

export interface AgentMcpCheck {
  /** 目标 Agent 是否已具备云效/Codeup MCP 访问能力 */
  hasMcp: boolean;
  projectId: number;
  agentId: string;
  agentName: string;
  agentKind: string;
  matchedTools: string[];
  /** 工作空间已存在的云效 MCP（掩码 DTO；无则 null） */
  workspaceMcp: { name: string; mcpServerId: string; status: string } | null;
  credentialConfigured: boolean;
  /** 是否可一键配置（managed/external + 云效凭证已配置） */
  canAutoSetup: boolean;
  detail: string;
}

/** 下发前校验（只读）：解析下发目标 → 读 agent 工具配置 + 工作空间 MCP 清单 → 给出结论与配置入口 */
export async function checkAgentMcp(projectId: number, agentId?: string): Promise<AgentMcpCheck> {
  const cred = await projectYunxiaoCred(projectId);
  const credentialConfigured = !!(cred && cred.apiBaseUrl && cred.pat);
  const rt = await resolveProjectAgentcoreRuntime(projectId);
  const resolved = await resolveAgent(projectId, agentId, rt.instance);
  const info = await getAgentTools(rt.region, rt.workspaceId, resolved.agentId, rt.ak, rt.sk, rt.securityToken);

  const mcps = await listMcps(rt.region, rt.workspaceId, rt.ak, rt.sk, rt.securityToken).catch(() => [] as AgentcoreMcp[]);
  const credHost = credentialConfigured ? hostOf(cred!.apiBaseUrl) : '';
  const yxMcp = mcps.find(m => isYunxiaoMcp(m, credHost)) ?? null;

  let matched: string[];
  if (info.kind === 'custom') {
    matched = info.customMcpServers
      .filter(s => /yunxiao|codeup|devops/i.test(s.name) || (s.url && credHost && s.url.includes(credHost) && s.url.includes('/ai/mcp')))
      .map(s => s.name || s.url);
  } else {
    matched = matchYunxiaoTools(info.tools, yxMcp);
  }

  const hasMcp = matched.length > 0;
  const canAutoSetup = credentialConfigured && info.kind !== 'custom';
  let detail: string;
  if (hasMcp) {
    detail = `已挂载云效 MCP：${matched.join('、')}，可访问 Codeup`;
  } else if (info.kind === 'custom') {
    detail = 'custom agent 的 MCP 配置在镜像环境变量（DSH_CONFIG_JSON.mcp_servers），请手工配置云效 MCP';
  } else if (!credentialConfigured) {
    detail = '未配置云效实例凭证：请先在「系统配置 → 数据源接入 → 云效」保存，再一键配置';
  } else if (yxMcp) {
    detail = `工作空间已有云效 MCP「${yxMcp.name}」（${yxMcp.status}），但未挂载到该 Agent，代码类需求可能被阻塞`;
  } else {
    detail = '该 Agent 未挂载云效/Codeup MCP，代码类需求可能被阻塞，可一键配置';
  }

  return {
    hasMcp, projectId,
    agentId: resolved.agentId,
    agentName: info.name || resolved.agentId,
    agentKind: info.kind,
    matchedTools: matched,
    workspaceMcp: yxMcp ? { name: yxMcp.name, mcpServerId: yxMcp.mcpServerId, status: yxMcp.status } : null,
    credentialConfigured, canAutoSetup, detail,
  };
}

/** 轮询 MCP 服务至 READY（创建/更新均为异步）；FAILED 上抛服务端原因 */
async function waitMcpReady(region: string, wsId: string, mcpServerId: string, ak: string, sk: string, timeoutMs: number, securityToken?: string): Promise<AgentcoreMcp> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { mcp } = await getMcp(region, wsId, mcpServerId, ak, sk, securityToken);
    if (mcp.status === 'READY') return mcp;
    if (mcp.status === 'FAILED') throw new AdapterError(`MCP 服务「${mcp.name}」创建/更新失败：${mcp.statusReason || '未知原因'}（可到 AgentCore 控制台查看详情）`);
    if (Date.now() > deadline) throw new AdapterError(`MCP 服务「${mcp.name}」等待就绪超时（当前 ${mcp.status}），请稍后重试或到控制台查看`);
    await sleep(4000);
  }
}

/** 确保工作空间存在可用的云效 MCP：复用已有（含 PAT 轮换刷新）或探测源站后新建。
 *  REQ-2026-1693 additive 导出：provision external MCP 复用同一语义（等价判定非仅同名/PAT 轮换/探测/READY，设计 §5.4）。 */
export async function ensureWorkspaceMcp(
  region: string, wsId: string, ak: string, sk: string, apiBaseUrl: string, pat: string, securityToken?: string,
): Promise<{ mcp: AgentcoreMcp; reused: boolean; authRefreshed: boolean }> {
  const credHost = hostOf(apiBaseUrl);
  const address = yunxiaoMcpUrl(apiBaseUrl);
  const authValue = 'Bearer ' + pat;
  const mcps = await listMcps(region, wsId, ak, sk, securityToken);
  const existing = mcps.find(m => isYunxiaoMcp(m, credHost));

  if (existing) {
    if (existing.status === 'FAILED') {
      throw new AdapterError(`已有云效 MCP「${existing.name}」处于 FAILED 状态：${existing.statusReason || '未知原因'}，请到 AgentCore 控制台删除后重试`);
    }
    // PAT 轮换：上游认证与当前全局凭证不一致时刷新（明文仅内存比对）
    let authRefreshed = false;
    const raw = await getMcp(region, wsId, existing.mcpServerId, ak, sk, securityToken).catch(() => null);
    if (raw && raw.authValue && raw.authValue !== authValue) {
      await updateMcpAuth(region, wsId, existing.mcpServerId, AUTH_HEADER, authValue, ak, sk, securityToken);
      authRefreshed = true;
    }
    const mcp = await waitMcpReady(region, wsId, existing.mcpServerId, ak, sk, 120000, securityToken);
    return { mcp, reused: true, authRefreshed };
  }

  // 创建前探测源站（含鉴权与协议协商）；探测能力未开通/网络不可用时降级跳过，不阻塞创建
  let protocol = '';
  try {
    const probe = await probeMcpOrigin(region, wsId, { address, authHeaderName: AUTH_HEADER, authHeaderValue: authValue }, ak, sk, securityToken);
    if (probe.status === 'FAILED') {
      throw new AdapterError(`云效 MCP 源站探测失败：${probe.error || '未知原因'}（请确认云效 PAT 有效、组织域名正确）`);
    }
    protocol = probe.protocol;
  } catch (e) {
    if (e instanceof AdapterError && /源站探测失败/.test(e.message)) throw e;
    // ProbeNotEnabled / ProbeNetworkUnavailable / 超时等：探测不可用不阻塞创建
  }

  let created: AgentcoreMcp;
  try {
    created = await createMcp(region, wsId, {
      name: MCP_NAME, address, protocol,
      authHeaderName: AUTH_HEADER, authHeaderValue: authValue,
      description: '云效 DevOps 官方托管 MCP（Codeup 代码管理工具集）· 黑灯产线一键接入',
    }, ak, sk, securityToken);
  } catch (e) {
    // 并发创建撞名：回读复用
    if (e instanceof AdapterError && /AlreadyExists|already exists/i.test(e.message)) {
      const again = (await listMcps(region, wsId, ak, sk, securityToken)).find(m => isYunxiaoMcp(m, credHost));
      if (again) {
        const mcp = await waitMcpReady(region, wsId, again.mcpServerId, ak, sk, 120000, securityToken);
        return { mcp, reused: true, authRefreshed: false };
      }
    }
    throw e;
  }
  const mcp = await waitMcpReady(region, wsId, created.mcpServerId, ak, sk, 120000, securityToken);
  return { mcp, reused: false, authRefreshed: false };
}

export interface AgentMcpSetupResult {
  mcp: { name: string; mcpServerId: string; reused: boolean; authRefreshed: boolean; status: string };
  agent: { agentId: string; agentName: string; alreadyPresent: boolean };
  toolCount: number | null;
  detail: string;
}

/** 一键配置：确保工作空间云效 MCP → 挂载到目标 Agent → 等待重新部署完成 → 落审计事件 */
export async function setupYunxiaoMcp(projectId: number, agentId?: string): Promise<AgentMcpSetupResult> {
  const start = Date.now();
  const cred = await projectYunxiaoCred(projectId);
  if (!cred || !cred.apiBaseUrl || !cred.pat) {
    throw new AdapterError('云效实例凭证未配置：请先在「系统配置 → 数据源接入 → 云效」保存实例访问域名、用户名与 PAT');
  }
  const rt = await resolveProjectAgentcoreRuntime(projectId);
  const resolved = await resolveAgent(projectId, agentId, rt.instance);
  const info = await getAgentTools(rt.region, rt.workspaceId, resolved.agentId, rt.ak, rt.sk, rt.securityToken);
  if (info.kind === 'custom') {
    throw new AdapterError('custom agent 的 MCP 配置在镜像环境变量（DSH_CONFIG_JSON.mcp_servers），暂不支持一键挂载，请手工配置');
  }

  const { mcp, reused, authRefreshed } = await ensureWorkspaceMcp(rt.region, rt.workspaceId, rt.ak, rt.sk, cred.apiBaseUrl, cred.pat, rt.securityToken);

  // 就绪后验证实际暴露的工具（失败不阻塞：网关侧工具列表可能滞后）
  const toolCount = await listMcpTools(rt.region, rt.workspaceId, mcp.mcpServerId, rt.ak, rt.sk, rt.securityToken)
    .then(t => t.length).catch(() => null);

  const { alreadyPresent } = await appendAgentMcpTool(rt.region, rt.workspaceId, resolved.agentId, mcp.name, rt.ak, rt.sk, rt.securityToken);

  // 挂载触发重新部署：轮询至版本生效且 Running；超时不判失败（配置已提交，部署在途）
  let deployNote = '';
  if (!alreadyPresent) {
    const deadline = Date.now() + 180000;
    for (;;) {
      const cur = await getAgentTools(rt.region, rt.workspaceId, resolved.agentId, rt.ak, rt.sk, rt.securityToken);
      if (cur.latestVersionStatus === 'failed') {
        throw new AdapterError(`Agent「${cur.name || resolved.agentId}」挂载后部署失败（latestVersionStatus=failed），请到 AgentCore 控制台查看版本详情`);
      }
      if (cur.latestVersionStatus === 'succeeded' && cur.status === 'Running') break;
      if (Date.now() > deadline) { deployNote = '（Agent 仍在重新部署中，稍后可在 Agent 管理页确认状态）'; break; }
      await sleep(5000);
    }
  }

  const agentName = info.name || resolved.agentId;
  const detail = `云效 MCP「${mcp.name}」${reused ? '已复用' : '已创建'}${authRefreshed ? '（认证已按当前 PAT 刷新）' : ''}并挂载到「${agentName}」${alreadyPresent ? '（原本已挂载）' : ''}${deployNote}`;

  // 审计事件（不含任何凭证值）
  await recordEvent({
    source: 'agentcore',
    eventType: 'mcp_setup',
    refKey: `${rt.instance}:mcp:${mcp.name}`,
    title: `一键挂载云效 MCP「${mcp.name}」→ ${agentName}`,
    status: 'success',
    buildNo: null,
    durationMs: Date.now() - start,
    payload: { projectId, agentId: resolved.agentId, mcpServerId: mcp.mcpServerId, reused, authRefreshed },
    occurredAt: new Date(),
  }).catch(() => undefined);

  return {
    mcp: { name: mcp.name, mcpServerId: mcp.mcpServerId, reused, authRefreshed, status: mcp.status },
    agent: { agentId: resolved.agentId, agentName, alreadyPresent },
    toolCount,
    detail,
  };
}
