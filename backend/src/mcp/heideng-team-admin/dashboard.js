import { TeamAdminError } from './errors.js';
import { resolveConfig } from './config.js';

/**
 * dashboard 调用层。两种形态，工具的返回结构相同：
 * - 宿主内（《mcp-host-in-dashboard》D2 / D4）：options.host 提供进程内直调 BFF 服务的能力，
 *   不再经 HTTP 登录 dashboard，独立部署形态依赖的 DASHBOARD_ADMIN_PASSWORD 回环随之消除；
 * - 独立部署：没有 host，经 HTTP 调 dashboard 接口（原实现，见 mcp/heideng-team-admin/src/dashboard.js）。
 */

/** 兼容两种传参：直接传 env，或传 { env, host } */
function contextOf(options) {
  return options && typeof options === 'object' && (options.env || options.host)
    ? { env: options.env || {}, host: options.host || null }
    : { env: options || {}, host: null };
}

/** BFF 服务的用户可见文案按原口径包装为工具错误 */
function hostError(error) {
  if (error instanceof TeamAdminError) return error;
  return new TeamAdminError(String(error?.message || error), 'DASHBOARD_API_ERROR');
}

function pickTeams(teams) {
  return (teams || []).map((t) => ({
    teamId: t.teamId, teamName: t.teamName, region: t.region, workspaceId: t.workspaceId,
    instance: t.instance, verifiedBy: t.verifiedBy,
  }));
}

function requireProjectId(args) {
  const projectId = Number(args.projectId);
  if (!Number.isInteger(projectId) || projectId <= 0) {
    throw new TeamAdminError('projectId 必须为正整数。', 'INVALID_PROJECT_ID');
  }
  return projectId;
}

/* ---------------- 独立部署形态：HTTP ---------------- */

async function api(cfg, method, path, { token, body } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  let res;
  try {
    res = await fetch(cfg.baseUrl + path, {
      method, headers, body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30000),
    });
  } catch (error) {
    throw new TeamAdminError(`无法连接 dashboard（${cfg.baseUrl}）：${error?.message || error}`, 'DASHBOARD_UNREACHABLE');
  }
  const text = await res.text();
  let json = {};
  try { json = JSON.parse(text); } catch { /* non-JSON */ }
  if (!res.ok || json.ok === false) {
    throw new TeamAdminError(
      `dashboard ${method} ${path} 失败（HTTP ${res.status}）：${json.detail || text.slice(0, 160)}`,
      'DASHBOARD_API_ERROR'
    );
  }
  return json;
}

/** 登录 dashboard 拿会话 token（admin 账号，口令经 Secret 注入） */
async function loginDashboard(env) {
  const cfg = resolveConfig(env);
  const json = await api(cfg, 'POST', '/api/auth/login', {
    body: { username: cfg.adminUsername, password: cfg.adminPassword },
  });
  if (!json.token) throw new TeamAdminError('dashboard 登录未返回 token。', 'LOGIN_FAILED');
  return { cfg, token: json.token };
}

async function httpLoadProjectTeams(projectId, env) {
  const { cfg, token } = await loginDashboard(env);
  const json = await api(cfg, 'GET', `/api/projects/${projectId}/agent-teams`, { token });
  return { teams: pickTeams(json.teams), cfg, token };
}

/* ---------------- 工具实现 ---------------- */

/** 列出项目已导入团队（只读）。 */
export async function listProjectTeams(args, options = process.env) {
  const ctx = contextOf(options);
  const projectId = requireProjectId(args);
  let teams;
  if (ctx.host && typeof ctx.host.listProjectTeams === 'function') {
    try {
      teams = pickTeams(await ctx.host.listProjectTeams(projectId));
    } catch (error) {
      throw hostError(error);
    }
  } else {
    teams = (await httpLoadProjectTeams(projectId, ctx.env)).teams;
  }
  return { success: true, projectId, count: teams.length, teams };
}

/**
 * 刷新团队 Matrix token：复用 dashboard 的团队导入（内部完成 SSO + 加密落库新 token）。
 * 宿主内直调导入服务，SSO 口令由宿主从服务配置的密钥提供；独立部署从 env（K8s Secret）读。口令绝不回显。
 * injectContract=false 避免重复注入副作用。
 */
export async function refreshTeamToken(args, options = process.env) {
  const ctx = contextOf(options);
  const projectId = requireProjectId(args);
  const ssoUsername = String(ctx.env.WORKSPACE_ADMIN_USERNAME || 'admin-user');

  let teams;
  let ssoPassword;
  let session = null;
  if (ctx.host && typeof ctx.host.importTeam === 'function') {
    try {
      teams = pickTeams(await ctx.host.listProjectTeams(projectId));
    } catch (error) {
      throw hostError(error);
    }
    ssoPassword = ctx.host.workspaceSsoPassword ? String((await ctx.host.workspaceSsoPassword()) || '') : '';
    if (!ssoPassword) {
      throw new TeamAdminError('缺少 workspace SSO 口令：请在系统配置页「MCP 服务」为 heideng-team-admin 填写后重试。', 'CONFIG_MISSING');
    }
  } else {
    const loaded = await httpLoadProjectTeams(projectId, ctx.env);
    teams = loaded.teams;
    session = loaded;
    ssoPassword = loaded.cfg.ssoPassword;
  }
  if (!teams.length) throw new TeamAdminError(`项目 ${projectId} 未导入任何团队，无可刷新。`, 'NO_TEAM');
  const team = args.teamId ? teams.find((t) => t.teamId === args.teamId) : teams[0];
  if (!team) throw new TeamAdminError(`项目 ${projectId} 未找到团队 ${args.teamId}。`, 'TEAM_NOT_FOUND');

  const userName = args.userName || team.verifiedBy || ssoUsername;
  const importDto = {
    region: team.region, workspaceId: team.workspaceId, teamId: team.teamId,
    userName, password: ssoPassword, injectContract: false,
  };
  let saved;
  if (session) {
    const json = await api(session.cfg, 'POST', `/api/projects/${projectId}/agent-teams/import`, { token: session.token, body: importDto });
    saved = json.team;
  } else {
    try {
      saved = await ctx.host.importTeam(projectId, importDto);
    } catch (error) {
      throw hostError(error);
    }
  }
  return {
    success: true,
    projectId,
    teamId: team.teamId,
    teamName: team.teamName,
    userName,
    refreshed: true,
    message: '已重新导入团队并刷新 Matrix token（密文以当前 SECRET_MASTER_KEY 重新加密落库）。',
    team: saved ? { teamId: saved.teamId, teamName: saved.teamName, verifiedBy: saved.verifiedBy } : undefined,
  };
}
