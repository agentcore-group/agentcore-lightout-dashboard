import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requestUser, requireProjectRole } from '../auth-context';
import {
  getProjectAgentConfig,
  getProjectAgentStatus,
  importTeam, injectTeamContract, listProjectTeams, refreshProjectTeams, removeProjectTeam,
restoreAgentAutoRole, setAgentRole, updateProjectAgentPrompt,
  wizardMcps, wizardModelConnections, wizardSkills, wizardSkillMarket, wizardTeamDetail, wizardTeams, wizardUsers, wizardWorkspaces,
} from '../services/agent-team-service';
import { createAgentTeam, createTeamBody, getAgentTeamProvision } from '../services/agent-team-provision-service';
import { exportTeamTemplate, templateNameBody } from '../services/agent-team-template-service';
import { exportTeamPackage } from '../services/agent-team-package-service'; // REQ-2026-1693：路径 C 完整包导出
import { preflightAgentTeam } from '../services/agent-team-preflight-service'; // REQ-2026-1693：创建前只读预检
import { startAssistSession, postAssistMessage, getAssistSession, finalizeAssist } from '../services/agent-team-assist-service';
import { PRESET_AGENT_ROLES } from '../services/agent-role';
import { getProject } from '../services/project-service';
import { recomputeDiscoveryCache } from '../services/discovery-cache-service'; // REQ-2026-1719：inject 后同步重算副作用

/** 项目变更权限：admin 或该项目的被授权管理者，否则拒绝（与 projects.ts 一致） */
async function requireProjectManager(user: { id: number; role: string }, projectId: number): Promise<void> {
  await requireProjectRole(user as Parameters<typeof requireProjectRole>[0], projectId, 'manager');
}

const regionBody = z.object({ region: z.string().min(1).max(24) });
const teamsBody = regionBody.extend({ workspaceId: z.string().min(1).max(64) });
const teamBody = teamsBody.extend({ teamId: z.string().min(1).max(64) });
const importBody = teamBody.extend({
  userName: z.string().min(1).max(64),
  password: z.string().min(1).max(128).optional(),
  browser: z.enum(['start', 'finish']).optional(),
  state: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  ticket: z.string().min(1).max(8192).optional(),
  /** 导入时自动向 TL 提示词注入纳管契约（缺省开启） */
  injectContract: z.boolean().optional(),
});
/** 岗位角色手动修改（REQ-2026-1041 §2.1）：trim 后 1–16 字符，禁换行/控制字符；预置与自定义同权 */
const roleBody = z.object({
  role: z.string().trim()
    .min(1, '角色不能为空')
    .max(16, '角色长度不能超过 16 个字符')
    .refine(v => !/[\u0000-\u001f\u007f]/.test(v), '角色不能包含换行或控制字符'),
});

/** M7 Agent 团队导入：向导（地域→工作空间→团队→用户）+ 密码验证 + 项目绑定 + 展示 */
export default async function agentTeamRoutes(app: FastifyInstance): Promise<void> {
  const pid = (req: { params: unknown }): number => Number((req.params as { id: string }).id);

  // 已导入团队列表（REQ-2026-1041：additive 增 roleOptions 预置角色清单，teams 结构零改动）
  // REQ-2026-1489：浏览放开到任意被授权成员（viewer 级）——开发者下发选团队、浏览者只读浏览均依赖本列表
  app.get('/api/projects/:id/agent-teams', async req => {
    const user = requestUser(req);
    const id = pid(req);
    await requireProjectRole(user, id, 'viewer');
    return { teams: await listProjectTeams(id), roleOptions: PRESET_AGENT_ROLES };
  });

  // REQ-2026-1521（UI-01 G1）：项目 Agent 在线状态/当前任务聚合（首页运行工位/团队徽标/成员抽屉）。
  // 纯 DB + 内存快照，零远程零写入；viewer 门禁与团队列表同档；项目不存在 404（先于 403，仿草稿端点先例）。
  const statusIdParam = z.object({ id: z.coerce.number().int().positive() });
  app.get('/api/projects/:id/agent-status', async (req, reply) => {
    const { id } = statusIdParam.parse(req.params);
    const exists = await getProject(id).then(() => true).catch(() => false);
    if (!exists) return reply.code(404).send({ ok: false, detail: '项目不存在' });
    await requireProjectRole(requestUser(req), id, 'viewer');
    return { ok: true, ...(await getProjectAgentStatus(id)) };
  });

  // REQ-2026-1538：团队成员快照刷新（「立即同步」项目级链路，契约设计 §3.2）。
  // D1 全角色可触发：viewer 门禁与 GET 团队列表同档（admin/负责人/developer/viewer），
  // 写入安全由服务层 UPDATE 白名单（members/team_name/updated_at）兜底，档位不放大写面；
  // 档位最终 MR 评审定稿（AC4）。项目不存在 404 先于 403（仿上方 agent-status 先例）；
  // 单团队失败不是请求级失败：HTTP 200 + ok:true + results[].error（错误随响应返回）。
  const syncParams = z.object({ id: z.coerce.number().int().positive() });
  app.post('/api/projects/:id/agent-teams/sync', async (req, reply) => {
    const { id } = syncParams.parse(req.params);
    const exists = await getProject(id).then(() => true).catch(() => false);
    if (!exists) return reply.code(404).send({ ok: false, detail: '项目不存在' });
    await requireProjectRole(requestUser(req), id, 'viewer');
    return { ok: true, ...(await refreshProjectTeams(id)) };
  });

  // REQ-2026-1544：成员配置详情（只读实时聚合：提示词/Skill/MCP 三区，设计 §4 唯一契约）。
  // viewer 门禁与团队列表同档；项目不存在 404 先于 403（仿上方 agent-status 先例）；
  // 团队/成员不存在 404 由服务层 statusCode 透传；凭证缺失/平台读取失败 AdapterError→422 全局映射。
  // 按需拉取：不注册后台任务，列表首屏与立即同步零新增远程调用。
  const agentConfigParams = z.object({
    id: z.coerce.number().int().positive(),
    teamId: z.string().min(1).max(64),
    agentId: z.string().min(1).max(128),
  });
  app.get('/api/projects/:id/agent-teams/:teamId/agents/:agentId/config', async (req, reply) => {
    const { id, teamId, agentId } = agentConfigParams.parse(req.params);
    const exists = await getProject(id).then(() => true).catch(() => false);
    if (!exists) return reply.code(404).send({ ok: false, detail: '项目不存在' });
    await requireProjectRole(requestUser(req), id, 'viewer');
    return { ok: true, config: await getProjectAgentConfig(id, teamId, agentId) };
  });

  // REQ-2026-1726：系统提示词写回（全量替换，复用 replaceAgentInstruction；契约 = 设计 §4，
  // docs/design/2026-12-25-req-2026-1726-agent-prompt-edit.md 唯一来源）。
  // manager 门禁与 PATCH role 同档；项目不存在 404 先于 403（仿 GET config 先例）；
  // 团队/成员 404、基线冲突 409 由服务层 statusCode 透传；custom/凭证/平台 AdapterError→422 全局映射。
  const agentPromptParams = z.object({
    id: z.coerce.number().int().positive(),
    teamId: z.string().min(1).max(64),
    agentId: z.string().min(1).max(128),
  });
  const promptBody = z.object({
    instruction: z.string().trim()
      .min(1, '提示词不能为空')
      .max(20000, '提示词长度不能超过 20000 个字符')
      .refine(v => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v), '提示词不能包含控制字符（允许换行与制表符）'),
    baselineHash: z.string().regex(/^[0-9a-f]{64}$/, 'baselineHash 必须是 64 位小写十六进制 SHA-256'),
  });
  app.put('/api/projects/:id/agent-teams/:teamId/agents/:agentId/prompt', async (req, reply) => {
    const { id, teamId, agentId } = agentPromptParams.parse(req.params);
    const body = promptBody.parse(req.body);
    const exists = await getProject(id).then(() => true).catch(() => false);
    if (!exists) return reply.code(404).send({ ok: false, detail: '项目不存在' });
    const user = requestUser(req);
    await requireProjectManager(user, id);
    return { ok: true, ...(await updateProjectAgentPrompt(id, teamId, agentId, body.instruction, body.baselineHash, { id: user.id, username: user.username })) };
  });

  // 向导 Step 2：按地域列工作空间（凭证走项目绑定实例）
  // REQ-2026-1497：导入链路门禁由 manager 放宽至 developer（导入向导专用，随导入放行）
  app.post('/api/projects/:id/agent-teams/wizard/workspaces', async req => {
    const user = requestUser(req);
    const id = pid(req);
    await requireProjectRole(user, id, 'developer');
    const body = regionBody.parse(req.body);
    return { workspaces: await wizardWorkspaces(id, body.region) };
  });

  // 向导（创建团队）：列工作空间下已有模型连接（复用选择）
  app.post('/api/projects/:id/agent-teams/wizard/model-connections', async req => {
    const user = requestUser(req);
    const id = pid(req);
    await requireProjectManager(user, id);
    const body = teamsBody.parse(req.body);
    return { connections: await wizardModelConnections(id, body.region, body.workspaceId) };
  });

  // 向导（创建团队）：列工作空间下已有 Skill（第 3 页「复用已有 skill」选择）
  app.post('/api/projects/:id/agent-teams/wizard/skills', async req => {
    const user = requestUser(req);
    const id = pid(req);
    await requireProjectManager(user, id);
    const body = teamsBody.parse(req.body);
    return { skills: await wizardSkills(id, body.region, body.workspaceId) };
  });

  // 向导（创建团队）：列 Skill 广场（scope=PUBLIC 公开技能，第 3 页「从广场选择」）
  app.post('/api/projects/:id/agent-teams/wizard/market-skills', async req => {
    const user = requestUser(req);
    const id = pid(req);
    await requireProjectManager(user, id);
    const body = teamsBody.parse(req.body);
    return { skills: await wizardSkillMarket(id, body.region, body.workspaceId) };
  });

  // 向导（创建团队）：列工作空间下已有 MCP（第 4 页「复用已有 MCP」选择）
  app.post('/api/projects/:id/agent-teams/wizard/mcps', async req => {
    const user = requestUser(req);
    const id = pid(req);
    await requireProjectManager(user, id);
    const body = teamsBody.parse(req.body);
    return { mcps: await wizardMcps(id, body.region, body.workspaceId) };
  });

  // 向导（创建团队）：列工作空间下已有用户（「用户管理」页「从已有用户选择加入」选择，MEMBER 角色按 userId 引用）
  app.post('/api/projects/:id/agent-teams/wizard/users', async req => {
    const user = requestUser(req);
    const id = pid(req);
    await requireProjectManager(user, id);
    const body = teamsBody.parse(req.body);
    return { users: await wizardUsers(id, body.region, body.workspaceId) };
  });

  // 向导 Step 3：列团队
  // REQ-2026-1497：导入链路门禁由 manager 放宽至 developer（导入向导专用，随导入放行）
  app.post('/api/projects/:id/agent-teams/wizard/teams', async req => {
    const user = requestUser(req);
    const id = pid(req);
    await requireProjectRole(user, id, 'developer');
    const body = teamsBody.parse(req.body);
    return { teams: await wizardTeams(id, body.region, body.workspaceId) };
  });

  // 向导 Step 4：团队详情（智能体成员 + 人类成员）
  // REQ-2026-1497：导入链路门禁由 manager 放宽至 developer（导入向导专用，随导入放行）
  app.post('/api/projects/:id/agent-teams/wizard/team', async req => {
    const user = requestUser(req);
    const id = pid(req);
    await requireProjectRole(user, id, 'developer');
    const body = teamBody.parse(req.body);
    return { team: await wizardTeamDetail(id, body.region, body.workspaceId, body.teamId) };
  });

  // 导入：验证所选用户密码成功后将团队绑定到项目
  // REQ-2026-1497：导入门禁由 manager 放宽至 developer；导入内自动纳管注入随导入放行，
  // 手动 inject-contract/删除团队/岗位角色编辑维持 manager 不变
  app.post('/api/projects/:id/agent-teams/import', async req => {
    const user = requestUser(req);
    const id = pid(req);
    await requireProjectRole(user, id, 'developer');
    const body = importBody.refine(b => b.browser
      ? !b.password && (b.browser === 'start' ? !b.state && !b.ticket : !!b.state && !!b.ticket)
      : !!b.password && !b.state && !b.ticket, '请选择一种登录方式').parse(req.body);
    return { ok: true, team: await importTeam(id, { ...body, actor: user.id }) };
  });

  // 创建 Agent 团队（P0）：202 + provisionId，后台编排（模型连接→Admin用户→Leader/Worker→CreateTeam→绑定项目）
  app.post('/api/projects/:id/agent-teams/create', async (req, reply) => {
    const user = requestUser(req);
    const id = pid(req);
    await requireProjectManager(user, id);
    const body = createTeamBody.parse(req.body);
    const provisionId = await createAgentTeam(id, body, user.id);
    reply.code(202);
    return { ok: true, provisionId };
  });

  // 创建进度轮询（读库，脱敏零密钥）
  app.get('/api/projects/:id/agent-teams/create/:provisionId', async req => {
    const user = requestUser(req);
    const id = pid(req);
    await requireProjectManager(user, id);
    const provisionId = (req.params as { provisionId: string }).provisionId;
    return { ok: true, provision: await getAgentTeamProvision(id, provisionId) };
  });

  // REQ-2026-1598 路径 C：运行团队导出为平台模板（同步只读；manager 门禁；项目不存在 404 先于 403，仿 agent-status 先例）
  const exportTemplateParams = z.object({ id: z.coerce.number().int().positive(), teamId: z.string().min(1).max(64) });
  app.post('/api/projects/:id/agent-teams/:teamId/export-template', async (req, reply) => {
    const { id, teamId } = exportTemplateParams.parse(req.params);
    const exists = await getProject(id).then(() => true).catch(() => false);
    if (!exists) return reply.code(404).send({ ok: false, detail: '项目不存在' });
    const user = requestUser(req);
    await requireProjectManager(user, id);
    const body = templateNameBody.parse(req.body);
    return { ok: true, ...(await exportTeamTemplate(id, teamId, body, user)) };
  });

  // REQ-2026-1693 路径 C 升级：运行团队 → 完整离线包（Skill 实物经 DownloadSkillVersionViaOss 即时下载校验；
  // 同步只读不落库；任一实物不可得整体 422 点名，不产半截包；临时 URL 仅内存，禁止存储/输出）
  app.post('/api/projects/:id/agent-teams/:teamId/export-package', { compress: false }, async (req, reply) => { // REQ-2026-1721（D）：zip 已压缩 opt-out
    const { id, teamId } = exportTemplateParams.parse(req.params);
    const exists = await getProject(id).then(() => true).catch(() => false);
    if (!exists) return reply.code(404).send({ ok: false, detail: '项目不存在' });
    const user = requestUser(req);
    await requireProjectManager(user, id);
    const body = z.object({ name: z.string().trim().min(1).max(64).optional() }).parse(req.body ?? {});
    const { zip, fileName } = await exportTeamPackage(id, teamId, body);
    reply.header('Content-Type', 'application/zip');
    reply.header('Content-Disposition', `attachment; filename="${encodeURIComponent(fileName)}"; filename*=UTF-8''${encodeURIComponent(fileName)}`);
    reply.header('Cache-Control', 'no-store');
    return reply.send(zip);
  });

  // REQ-2026-1693 创建前预检（只读，不创建任何资源；manager 门禁与 create 同档）
  app.post('/api/projects/:id/agent-teams/preflight', async req => {
    const user = requestUser(req);
    const id = pid(req);
    await requireProjectManager(user, id);
    const body = createTeamBody.parse(req.body);
    return { ok: true, ...(await preflightAgentTeam(id, body)) };
  });

  /* ---------- 对话式创建助手（HD-TEAMGEN-002）：会话纯内存，密码仅 finalize 一次性下发 ---------- */

  app.post('/api/projects/:id/agent-teams/assist/sessions', async req => {
    const user = requestUser(req);
    const id = pid(req);
    await requireProjectManager(user, id);
    return { ok: true, ...(await startAssistSession(id, user.id)) };
  });

  app.post('/api/projects/:id/agent-teams/assist/sessions/:sid/messages', async (req, reply) => {
    const user = requestUser(req);
    const id = pid(req);
    await requireProjectManager(user, id);
    const body = z.object({ text: z.string().trim().min(1, '消息不能为空').max(8000) }).parse(req.body);
    await postAssistMessage(id, (req.params as { sid: string }).sid, user.id, user.role, body.text);
    reply.code(202);
    return { ok: true };
  });

  app.get('/api/projects/:id/agent-teams/assist/sessions/:sid', async req => {
    const user = requestUser(req);
    const id = pid(req);
    await requireProjectManager(user, id);
    return { ok: true, session: await getAssistSession(id, (req.params as { sid: string }).sid, user.id, user.role) };
  });

  // 确认创建：全量校验 + 密码缺省自动生成 → 一次性返回完整 createTeamBody（前端随后调既有 create）
  app.post('/api/projects/:id/agent-teams/assist/sessions/:sid/finalize', async req => {
    const user = requestUser(req);
    const id = pid(req);
    await requireProjectManager(user, id);
    return { ok: true, ...(await finalizeAssist(id, (req.params as { sid: string }).sid, user.id, user.role)) };
  });

  // 向已导入团队的 TL 提示词幂等注入纳管契约（可重复调用；已存在则不重复写）
  app.post('/api/projects/:id/agent-teams/:teamId/inject-contract', async req => {
    const user = requestUser(req);
    const id = pid(req);
    await requireProjectRole(user, id, 'manager');
    const teamId = (req.params as { teamId: string }).teamId;
    const result = await injectTeamContract(id, teamId);
    // REQ-2026-1719（设计 §3.2/§7.2）：注入成功 → 同步重算该项目 discovery 缓存（additive 副作用，
    // best-effort：重算失败不使注入请求失败），保证前端注入后重拉即见新值；请求/响应契约不变
    await recomputeDiscoveryCache(id);
    return { ok: true, ...result };
  });

  // 移除团队绑定
  app.delete('/api/projects/:id/agent-teams/:teamId', async req => {
    const user = requestUser(req);
    const id = pid(req);
    await requireProjectRole(user, id, 'manager');
    const teamId = (req.params as { teamId: string }).teamId;
    await removeProjectTeam(id, teamId);
    return { ok: true };
  });

  // 手动修改成员岗位角色（REQ-2026-1041 §2.1）：写 role + roleSource:'manual'，重导入保留
  app.patch('/api/projects/:id/agent-teams/:teamId/agents/:agentId/role', async req => {
    const user = requestUser(req);
    const id = pid(req);
    await requireProjectRole(user, id, 'manager');
    const { teamId, agentId } = req.params as { teamId: string; agentId: string };
    const body = roleBody.parse(req.body);
    return { ok: true, team: await setAgentRole(id, teamId, agentId, body.role) };
  });

  // 恢复自动打标（REQ-2026-1041 §2.2）：删除手动覆盖，服务端立即按名称+提示词规则重分析
  app.delete('/api/projects/:id/agent-teams/:teamId/agents/:agentId/role', async req => {
    const user = requestUser(req);
    const id = pid(req);
    await requireProjectRole(user, id, 'manager');
    const { teamId, agentId } = req.params as { teamId: string; agentId: string };
    return { ok: true, team: await restoreAgentAutoRole(id, teamId, agentId) };
  });
}
