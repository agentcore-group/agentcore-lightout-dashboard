import { requireProjectAgentCtx } from './agent-team-service';
import type { CreateTeamBody } from './agent-team-provision-service';
import { isPackageFlowBody } from './team-package-rules';
import {
  listWorkspaces, probeMcpOrigin, listModels, listMcps as listMcpsRuntime, type AgentcoreMcp,
} from '../adapters/agentcore';
import {
  listManagedAgentsFull, listMcps, getMcp, listModelConnections, listSkills, listUsers,
  listTeamsWithStatus, listCredentials, type AgentcoreAdminCtx,
} from '../adapters/agentcore-admin';
import { hasMcpToken, getMcpTokenValue } from './platform-mcp-token-service';
import { projectYunxiaoCred, isYunxiaoMcp } from './agent-mcp-service';
import { HEIDENG_BASE_PLACEHOLDER, YUNXIAO_BASE_PLACEHOLDER } from './team-package-rules';

/**
 * REQ-2026-1693 创建前预检（设计 docs/design/2026-12-22-req-2026-1693-dev-team-offline-zip.md §5.2）：
 * 只读，不创建任何资源。分组：权限/配额/模型/网络/TLS/依赖/重名；
 * 重名三态（创建/复用/冲突）——等价验证不通过即 conflict，禁止静默覆盖或删除。
 * conflict/missing 存在时前端禁用「确认创建」；warn 可继续（确认弹窗列出）。
 */

export type PreflightStatus = 'pass' | 'create' | 'reuse' | 'conflict' | 'missing' | 'warn';
export interface PreflightItem {
  key: string;
  group: 'permission' | 'quota' | 'model' | 'network' | 'tls' | 'dependency' | 'naming';
  label: string;
  status: PreflightStatus;
  detail: string;
  hint?: string;
}
export interface PreflightSummary { create: number; reuse: number; conflict: number; missing: number; warn: number }

/** 归一化地址比较（尾斜杠/大小写 host 不敏感；query 保留） */
function normalizeAddress(a: string): string {
  try {
    const u = new URL(a);
    return (u.origin + u.pathname).replace(/\/+$/, '').toLowerCase() + (u.search || '');
  } catch {
    return a.replace(/\/+$/, '').toLowerCase();
  }
}

function hostOf(base: string): string {
  try { return new URL(base.startsWith('http') ? base : 'https://' + base).hostname; } catch { return base; }
}

/** RAM 权限点探测：逐一调用只读 List；403/NoPermission 收集为 missing（detail 列出缺的 action） */
const RAM_PROBES: Array<{ action: string; fn: (rt: AgentcoreAdminCtx) => Promise<unknown> }> = [
  { action: 'agentcore:ListManagedAgents', fn: rt => listManagedAgentsFull(rt) },
  { action: 'agentcore:ListTeams', fn: rt => listTeamsWithStatus(rt) },
  { action: 'agentcore:ListUsers', fn: rt => listUsers(rt) },
  { action: 'agentcore:ListSkills', fn: rt => listSkills(rt) },
  { action: 'agentcore:ListMcps', fn: rt => listMcps(rt) },
  { action: 'agentcore:ListModelConnections', fn: rt => listModelConnections(rt) },
  { action: 'agentcore:ListCredentials', fn: rt => listCredentials(rt) },
];

function isPermissionError(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  return /403|NoPermission|Forbidden|AccessDenied|not authorized/i.test(msg);
}

export async function preflightAgentTeam(projectId: number, body: CreateTeamBody): Promise<{ items: PreflightItem[]; summary: PreflightSummary }> {
  const items: PreflightItem[] = [];
  const add = (item: PreflightItem): void => { items.push(item); };
  const packageFlow = isPackageFlowBody(body);

  /* ---------- 权限：项目 AC 凭证可解析 ---------- */
  let creds: { instance: string; ak: string; sk: string; securityToken?: string };
  try {
    creds = await requireProjectAgentCtx(projectId);
    add({ key: 'perm-ctx', group: 'permission', label: 'AgentCore 凭证', status: 'pass', detail: `凭证可解析（实例 ${creds.instance}；实例自有 → 平台共享回落）` });
  } catch (e) {
    add({
      key: 'perm-ctx', group: 'permission', label: 'AgentCore 凭证', status: 'missing',
      detail: '请先配置 AgentCore 实例或平台共享阿里云凭证',
      hint: e instanceof Error ? e.message.slice(0, 200) : undefined,
    });
    return finalize(items);   // 凭证缺失时后续远程检查无从执行
  }
  const rt: AgentcoreAdminCtx = { region: body.region, workspaceId: body.workspaceId, ak: creds.ak, sk: creds.sk, securityToken: creds.securityToken };

  /* ---------- B1 返修（评审 §4）：只读占位符解析（与 resolveMcpPlaceholders 同规则，纯内存不改请求体） ----------
   * 前端 assembleCreatePayload 对 builtin/external MCP 保留占位符（heidengBaseUrl 单独传参，创建时才解析），
   * 预检与创建共用同一请求体 → 等价门必须先解析再比较；无法解析报 missing（依赖组语义）而非 conflict，
   * 保证「同名 builtin MCP + 占位符 + 已填黑灯地址」的复用/重试场景预检与编排语义一致。 */
  interface ResolvedMcp { m: CreateTeamBody['mcps'][number]; address: string; unresolved: string }
  const resolvedMcps: ResolvedMcp[] = [];
  const heidengBase = (body.heidengBaseUrl || '').replace(/\/+$/, '');
  let yunxiaoBaseCache: string | null = null;
  for (const m of body.mcps) {
    let addr = m.address || '';
    let unresolved = '';
    if (addr.includes(HEIDENG_BASE_PLACEHOLDER)) {
      if (!heidengBase || !/^https:\/\//i.test(heidengBase)) unresolved = '缺少客户可达黑灯 HTTPS 地址（heidengBaseUrl），占位符无法解析';
      else addr = addr.split(HEIDENG_BASE_PLACEHOLDER).join(heidengBase);
    }
    if (!unresolved && addr.includes(YUNXIAO_BASE_PLACEHOLDER)) {
      if (yunxiaoBaseCache === null) {
        const cred = await projectYunxiaoCred(projectId).catch(() => null);
        yunxiaoBaseCache = cred?.apiBaseUrl ? cred.apiBaseUrl.replace(/\/+$/, '') : '';
      }
      if (!yunxiaoBaseCache) unresolved = '云效实例凭证未配置，{{YUNXIAO_API_BASE}} 占位符无法解析';
      else addr = addr.split(YUNXIAO_BASE_PLACEHOLDER).join(yunxiaoBaseCache);
    }
    const left = /\{\{[^}]+\}\}/.exec(addr);
    if (!unresolved && left) unresolved = `地址占位符未解析：${left[0]}（请在向导填写具体地址）`;
    resolvedMcps.push({ m, address: addr, unresolved });
    if (unresolved) {
      add({ key: `dep-addr-${m.name}`, group: 'dependency', label: `MCP 地址「${m.name}」`, status: 'missing', detail: unresolved });
    }
  }

  /* ---------- 权限：RAM 权限点 + ListWorkspaces ---------- */
  const denied: string[] = [];
  const probeErrors: string[] = [];
  let workspaces: Awaited<ReturnType<typeof listWorkspaces>> = [];
  try {
    workspaces = await listWorkspaces(body.region, creds.ak, creds.sk, creds.securityToken);
  } catch (e) {
    if (isPermissionError(e)) denied.push('agentcore:ListWorkspaces');
    else probeErrors.push('ListWorkspaces');
  }
  for (const p of RAM_PROBES) {
    try { await p.fn(rt); } catch (e) {
      if (isPermissionError(e)) denied.push(p.action);
      else probeErrors.push(p.action.replace('agentcore:', ''));
    }
  }
  if (denied.length) {
    add({ key: 'perm-ram', group: 'permission', label: 'RAM 权限点', status: 'missing', detail: `缺少权限：${denied.join('、')}`, hint: '请为凭证对应 RAM 用户/角色授予上述 agentcore 权限点（resource 级）' });
  } else if (probeErrors.length) {
    add({ key: 'perm-ram', group: 'permission', label: 'RAM 权限点', status: 'warn', detail: `部分只读探测失败（${probeErrors.join('、')}），非权限错误，创建时以实际调用为准` });
  } else {
    add({ key: 'perm-ram', group: 'permission', label: 'RAM 权限点', status: 'pass', detail: '只读权限点探测全部通过' });
  }

  /* ---------- 配额 ---------- */
  let agents: Awaited<ReturnType<typeof listManagedAgentsFull>> = [];
  try { agents = await listManagedAgentsFull(rt); } catch { /* 权限组已报告 */ }
  const newAgentCount = 1 + body.workers.length;
  // B2 返修（评审 §4）：21 是单团队 agent 容量门，不是工作空间配额；工作空间全量计数含其他团队，
  // 平台配额上限读不到则 warn 不猜（设计 §5.2），避免共享空间误阻断。团队容量 conflict 由下方 quota-limits 保留。
  add({ key: 'quota-agents', group: 'quota', label: '托管智能体配额', status: 'warn', detail: `现有 ${agents.length} 个 + 本次 ${newAgentCount} 个；平台配额上限未能读取，以创建时实际返回为准（不猜测）` });
  if (body.members.length > 20 || body.skills.length > 20 || newAgentCount > 21) {
    add({ key: 'quota-limits', group: 'quota', label: '清单容量', status: 'conflict', detail: '成员 ≤20 / Skill ≤20 / 团队智能体 ≤21 超限' });
  } else {
    add({ key: 'quota-limits', group: 'quota', label: '清单容量', status: 'pass', detail: `成员 ${body.members.length}/20，Skill ${body.skills.length}/20，智能体 ${newAgentCount}/21` });
  }

  /* ---------- 模型 ---------- */
  if (body.model.connectionId) {
    try {
      const conns = await listModelConnections(rt);
      const conn = conns.find(c => c.connectionId === body.model.connectionId);
      if (!conn) {
        add({ key: 'model-conn', group: 'model', label: '模型连接', status: 'missing', detail: `复用连接 ${body.model.connectionId} 在目标工作空间不存在` });
      } else if (conn.status !== 'Active') {
        add({ key: 'model-conn', group: 'model', label: '模型连接', status: 'warn', detail: `连接「${conn.name}」状态 ${conn.status}（非 Active），创建时将等待就绪` });
      } else {
        add({ key: 'model-conn', group: 'model', label: '模型连接', status: 'reuse', detail: `复用已有连接「${conn.name}」（Active）` });
      }
    } catch (e) {
      add({ key: 'model-conn', group: 'model', label: '模型连接', status: 'warn', detail: '连接清单读取失败：' + (e instanceof Error ? e.message.slice(0, 120) : '') });
    }
  } else {
    add({ key: 'model-conn', group: 'model', label: '模型连接', status: 'create', detail: `将新建连接「${body.model.name}」（${body.model.providerType}）` });
  }
  // modelName 可用性（ListModels；不可用 = warn 可替换，不阻塞）
  const modelNames = new Set<string>([body.model.modelName]);
  for (const a of [body.leader, ...body.workers]) if (a.model) modelNames.add(a.model.modelName);
  try {
    const models = await listModels(body.region, body.workspaceId, creds.ak, creds.sk, body.model.connectionId, creds.securityToken);
    const available = new Set(models.map(m => m.modelName));
    const missingModels = [...modelNames].filter(n => !available.has(n));
    if (missingModels.length) {
      add({ key: 'model-names', group: 'model', label: '模型可用性', status: 'warn', detail: `模型 ${missingModels.join('、')} 未在目标连接注册，创建后可能不可用，可替换` });
    } else {
      add({ key: 'model-names', group: 'model', label: '模型可用性', status: 'pass', detail: '所选模型均在目标连接可用' });
    }
  } catch {
    add({ key: 'model-names', group: 'model', label: '模型可用性', status: 'warn', detail: '模型清单读取失败，可用性未验证（不阻塞）' });
  }

  /* ---------- 网络：workspace VPC + 新建 MCP 源站探测 ---------- */
  const ws = workspaces.find(w => w.wsId === body.workspaceId);
  if (ws) {
    add({
      key: 'net-vpc', group: 'network', label: '工作空间网络', status: 'pass',
      detail: `VPC ${ws.vpcId || '（未启用）'}，交换机 ${ws.vSwitchIds.length} 个，公网出口 ${ws.publicEgressEnabled ? '开' : '关'}`,
    });
  } else if (workspaces.length) {
    add({ key: 'net-vpc', group: 'network', label: '工作空间网络', status: 'missing', detail: `目标工作空间 ${body.workspaceId} 不在可见清单（地域/权限核对）` });
  }
  for (const r of resolvedMcps) {
    const m = r.m;
    if (m.source !== 'new' || r.unresolved) continue;   // 未解析 → 依赖组已报 missing，不探测
    const address = r.address;
    let authValue = m.apiKey ? 'Bearer ' + m.apiKey : '';
    if ((m.authSource ?? 'manual') === 'install-token') {
      // 探测用令牌仅内存；缺失由依赖组报告，此处跳过探测
      try {
        authValue = 'Bearer ' + (await getMcpTokenValue(m.name));
      } catch { continue; }
    }
    try {
      const probe = await probeMcpOrigin(body.region, body.workspaceId, { address, authHeaderName: m.headerName || 'Authorization', authHeaderValue: authValue }, creds.ak, creds.sk, creds.securityToken);
      if (probe.status === 'FAILED') {
        add({ key: `net-mcp-${m.name}`, group: 'network', label: `MCP 源站探测「${m.name}」`, status: 'conflict', detail: `源站探测失败：${probe.error || '未知原因'}`, hint: '请核对目标环境安全组/VPC 出口与 MCP 服务地址可达性' });
      } else {
        add({ key: `net-mcp-${m.name}`, group: 'network', label: `MCP 源站探测「${m.name}」`, status: 'pass', detail: `探测 ${probe.status}${probe.protocol ? '（' + probe.protocol + '）' : ''}` });
      }
    } catch {
      add({ key: `net-mcp-${m.name}`, group: 'network', label: `MCP 源站探测「${m.name}」`, status: 'warn', detail: '探测能力不可用（未开通/网络受限），降级跳过不阻塞创建' });
    }
  }

  /* ---------- TLS：客户可达黑灯 HTTPS 地址 ---------- */
  const needHeideng = !!body.heidengBaseUrl || body.mcps.some(m => (m.address || '').includes(HEIDENG_BASE_PLACEHOLDER));
  if (body.heidengBaseUrl) {
    const base = body.heidengBaseUrl.replace(/\/+$/, '');
    if (!/^https:\/\//i.test(base)) {
      add({ key: 'tls-heideng', group: 'tls', label: '黑灯 HTTPS 地址', status: 'conflict', detail: '客户可达黑灯地址必须为 https' });
    } else {
      try {
        const res = await fetch(base + '/healthz', { signal: AbortSignal.timeout(10000) });
        if (res.ok) add({ key: 'tls-heideng', group: 'tls', label: '黑灯 HTTPS 地址', status: 'pass', detail: '证书有效且 /healthz 可达' });
        else add({ key: 'tls-heideng', group: 'tls', label: '黑灯 HTTPS 地址', status: 'conflict', detail: `客户可达黑灯 HTTPS 地址不可用：/healthz HTTP ${res.status}` });
      } catch (e) {
        add({ key: 'tls-heideng', group: 'tls', label: '黑灯 HTTPS 地址', status: 'conflict', detail: '客户可达黑灯 HTTPS 地址不可用：' + (e instanceof Error ? e.message.replace(/https?:\/\/\S+/g, '[地址]').slice(0, 120) : '网络错误') });
      }
    }
  } else if (needHeideng) {
    add({ key: 'tls-heideng', group: 'tls', label: '黑灯 HTTPS 地址', status: 'missing', detail: '内置 MCP 地址占位符需要「客户可达黑灯 HTTPS 地址」，请在向导填写' });
  }

  /* ---------- 依赖：安装令牌 / 云效凭证 / Skill 实物 ---------- */
  for (const m of body.mcps) {
    const authSource = m.authSource ?? 'manual';
    if (authSource === 'install-token') {
      const ok = await hasMcpToken(m.name).catch(() => false);
      add(ok
        ? { key: `dep-token-${m.name}`, group: 'dependency', label: `安装令牌「${m.name}」`, status: 'pass', detail: '安装令牌已登记（自动取用，无需复制密码）' }
        : { key: `dep-token-${m.name}`, group: 'dependency', label: `安装令牌「${m.name}」`, status: 'missing', detail: `「${m.name}」安装令牌未登记：请完成产线安装或在系统配置手工登记` });
    } else if (authSource === 'platform-credential') {
      const cred = await projectYunxiaoCred(projectId).catch(() => null);
      add(cred && cred.apiBaseUrl && cred.pat
        ? { key: `dep-yunxiao-${m.name}`, group: 'dependency', label: `云效凭证「${m.name}」`, status: 'pass', detail: '云效实例凭证已配置（复用）' }
        : { key: `dep-yunxiao-${m.name}`, group: 'dependency', label: `云效凭证「${m.name}」`, status: 'missing', detail: '请先在系统配置 → 数据源接入 → 云效保存凭证' });
    }
    if ((m.address || '').includes(YUNXIAO_BASE_PLACEHOLDER) && authSource === 'manual') {
      const cred = await projectYunxiaoCred(projectId).catch(() => null);
      if (!cred || !cred.apiBaseUrl || !cred.pat) {
        add({ key: `dep-yunxiao-addr-${m.name}`, group: 'dependency', label: `云效凭证「${m.name}」`, status: 'missing', detail: '请先在系统配置 → 数据源接入 → 云效保存凭证' });
      }
    }
  }
  for (const s of body.skills) {
    if (s.source === 'upload' && !s.zipBase64) {
      add({ key: `dep-skill-${s.name || s.fileName}`, group: 'dependency', label: `Skill 实物「${s.name || s.fileName}」`, status: 'missing', detail: '上传 Skill 需提供 zip 实物（模板导入路径请确认资产齐全）' });
    }
  }

  /* ---------- 重名三态 ---------- */
  let teams: Awaited<ReturnType<typeof listTeamsWithStatus>> = [];
  let users: Awaited<ReturnType<typeof listUsers>> = [];
  let skills: Awaited<ReturnType<typeof listSkills>> = [];
  let mcps: Awaited<ReturnType<typeof listMcps>> = [];
  let conns: Awaited<ReturnType<typeof listModelConnections>> = [];
  try { teams = await listTeamsWithStatus(rt); } catch { /* 权限组已报告 */ }
  try { users = await listUsers(rt); } catch { /* 同上 */ }
  try { skills = await listSkills(rt); } catch { /* 同上 */ }
  try { mcps = await listMcps(rt); } catch { /* 同上 */ }
  try { conns = await listModelConnections(rt); } catch { /* 同上 */ }

  // 团队名：包流程收紧为 conflict（避免把既有团队静默当本次产物）；非包流程保持既有按名复用
  const sameTeam = teams.find(t => t.name === body.teamName);
  if (sameTeam) {
    add(packageFlow || body.requireNewTeam
      ? { key: 'name-team', group: 'naming', label: `团队名「${body.teamName}」`, status: 'conflict', detail: '工作空间内已有同名团队，请更换名称或导入已有团队', hint: '向导建议追加 -c 等后缀' }
      : { key: 'name-team', group: 'naming', label: `团队名「${body.teamName}」`, status: 'reuse', detail: '同名团队将按既有口径复用' });
  } else {
    add({ key: 'name-team', group: 'naming', label: `团队名「${body.teamName}」`, status: 'create', detail: '将新建团队' });
  }

  // 智能体：description marker 匹配 → 复用；不符 → 冲突
  const agentDefs = [{ role: 'leader' as const, name: body.leader.name }, ...body.workers.map(w => ({ role: 'worker' as const, name: w.name }))];
  for (const a of agentDefs) {
    const found = agents.find(x => x.name === a.name);
    if (!found) {
      add({ key: `name-agent-${a.name}`, group: 'naming', label: `智能体「${a.name}」`, status: 'create', detail: '将新建托管智能体' });
      continue;
    }
    const marker = `heideng-created:${projectId}:${a.role}:v1`;
    add(found.description === marker
      ? { key: `name-agent-${a.name}`, group: 'naming', label: `智能体「${a.name}」`, status: 'reuse', detail: '同名且归属标记匹配，将复用' }
      : { key: `name-agent-${a.name}`, group: 'naming', label: `智能体「${a.name}」`, status: 'conflict', detail: '同名智能体已存在但不属于本次创建（description 不匹配）', hint: '请改用其它名称或人工处理，禁止静默覆盖' });
  }

  // 用户：同名复用（密码不重置）
  for (const u of [body.admin.userName, ...body.members.map(m => m.userName)]) {
    add(users.some(x => x.name === u)
      ? { key: `name-user-${u}`, group: 'naming', label: `用户「${u}」`, status: 'reuse', detail: '同名用户已存在，将复用（密码不重置）' }
      : { key: `name-user-${u}`, group: 'naming', label: `用户「${u}」`, status: 'create', detail: '将新建用户' });
  }

  // Skill：同名且目标版本已发布 → 复用；upload 同名未发布 → 创建（上传发布）
  for (const s of body.skills) {
    const nm = s.name || '';
    const found = nm ? skills.find(x => x.name === nm) : undefined;
    if (!found) {
      add({ key: `name-skill-${nm || s.fileName}`, group: 'naming', label: `Skill「${nm || s.fileName}」`, status: 'create', detail: s.source === 'upload' ? '将上传并发布' : '将按名引用（需存在）' });
    } else if (s.source === 'upload' && s.targetVersion && found.version !== s.targetVersion) {
      add({ key: `name-skill-${nm}`, group: 'naming', label: `Skill「${nm}」`, status: 'create', detail: `同名 Skill 存在（latest=${found.version}），将上传目标版本 ${s.targetVersion} 并发布` });
    } else {
      add({ key: `name-skill-${nm}`, group: 'naming', label: `Skill「${nm}」`, status: 'reuse', detail: `同名 Skill 已存在（latest=${found.version}），将复用` });
    }
  }

  // MCP：builtin 名称+归一化地址相等 → 复用；external 用 isYunxiaoMcp 语义（禁止仅同名）；不符 → 冲突
  // B1 返修：使用只读解析后的地址进等价门；未解析项依赖组已报 missing，此处跳过（不误判 conflict）
  const yxCred = await projectYunxiaoCred(projectId).catch(() => null);
  const credHost = yxCred?.apiBaseUrl ? hostOf(yxCred.apiBaseUrl) : '';
  for (const r of resolvedMcps) {
    const m = r.m;
    if (r.unresolved) continue;
    const found = mcps.find(x => x.name === m.name);
    const origin = m.origin ?? 'custom';
    if (!found) {
      if (m.source === 'existing') {
        add({ key: `name-mcp-${m.name}`, group: 'naming', label: `MCP「${m.name}」`, status: 'missing', detail: '复用 MCP 在目标工作空间不存在' });
      } else {
        add({ key: `name-mcp-${m.name}`, group: 'naming', label: `MCP「${m.name}」`, status: 'create', detail: '将新建 MCP 服务' });
      }
      continue;
    }
    if (origin === 'external') {
      const runtimeList = await listMcpsRuntime(body.region, body.workspaceId, creds.ak, creds.sk, creds.securityToken).catch(() => [] as AgentcoreMcp[]);
      const runtimeMcp = runtimeList.find(x => x.mcpServerId === found.mcpServerId);
      const equivalent = runtimeMcp ? isYunxiaoMcp(runtimeMcp, credHost) : false;
      add(equivalent
        ? { key: `name-mcp-${m.name}`, group: 'naming', label: `MCP「${m.name}」`, status: 'reuse', detail: '云效官方托管 MCP 等价验证通过，将复用（PAT 按当前凭证刷新）' }
        : { key: `name-mcp-${m.name}`, group: 'naming', label: `MCP「${m.name}」`, status: 'conflict', detail: '同名 MCP 非云效官方托管等价形态（禁止仅同名认定等价）', hint: '请改名或人工处理' });
      continue;
    }
    if (origin === 'builtin') {
      const full = await getMcp(rt, found.mcpServerId).catch(() => null);
      const expected = normalizeAddress(r.address);
      const actual = full?.addresses[0] ? normalizeAddress(full.addresses[0]) : '';
      add(expected && actual === expected
        ? { key: `name-mcp-${m.name}`, group: 'naming', label: `MCP「${m.name}」`, status: 'reuse', detail: '同名且地址一致（占位符已按向导参数解析），将复用' }
        : { key: `name-mcp-${m.name}`, group: 'naming', label: `MCP「${m.name}」`, status: 'conflict', detail: '同名 MCP 地址不一致（等价验证不通过）', hint: '请改名或人工处理，禁止静默覆盖' });
      continue;
    }
    add({ key: `name-mcp-${m.name}`, group: 'naming', label: `MCP「${m.name}」`, status: 'reuse', detail: '同名 MCP 将按既有口径复用' });
  }

  // 模型连接（新建时）：name+providerType+endpoint+protocol 定义一致 → 复用；不同 → 冲突
  if (!body.model.connectionId && body.model.name) {
    const found = conns.find(c => c.name === body.model.name);
    if (found) {
      const sameDef = found.providerType === body.model.providerType
        && normalizeAddress(found.endpoint) === normalizeAddress(body.model.endpoint || '')
        && (found.protocol || '').toLowerCase().includes(String(body.model.protocol || '').toLowerCase());
      add(sameDef
        ? { key: 'name-conn', group: 'naming', label: `模型连接「${body.model.name}」`, status: 'reuse', detail: '同名连接定义一致，将复用' }
        : { key: 'name-conn', group: 'naming', label: `模型连接「${body.model.name}」`, status: 'conflict', detail: '同名模型连接定义不同（供应商/端点/协议）', hint: '请改连接名或人工处理' });
    }
  }

  return finalize(items);
}

function finalize(items: PreflightItem[]): { items: PreflightItem[]; summary: PreflightSummary } {
  const summary: PreflightSummary = { create: 0, reuse: 0, conflict: 0, missing: 0, warn: 0 };
  for (const it of items) {
    if (it.status === 'create') summary.create++;
    else if (it.status === 'reuse') summary.reuse++;
    else if (it.status === 'conflict') summary.conflict++;
    else if (it.status === 'missing') summary.missing++;
    else if (it.status === 'warn') summary.warn++;
  }
  return { items, summary };
}

/** 预检入口守卫：conflict/missing 存在时创建应被前端禁用；后端 create 侧不做硬拦截（保持既有行为），
 *  但包流程重名冲突在编排层有第二道闸（ensureTeam/ensureManagedAgent/ensureMcps）。 */
export function preflightBlocksCreation(summary: PreflightSummary): boolean {
  return summary.conflict > 0 || summary.missing > 0;
}
