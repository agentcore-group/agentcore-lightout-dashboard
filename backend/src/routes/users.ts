import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requestUser, requireAdmin } from '../auth-context';
import { AdapterError } from '../domain/ports';
import { listProjectMemberships, listUserProjectRoles, setUserProjectRoles, type ProjectRoleEntry } from '../services/project-service';
import {
  CreateUserInput, createUser, deleteSession, deleteUser, getUserById, getUserByToken, listUsers, loginUser,
  UpdateUserInput, updateUser,
} from '../services/user-service';
// REQ-2026-1764（设计 D2/D5）：登录/登出显式埋点 + 用户管理面语义标注（公开端点不走全局钩子，无双写）
import { annotateAudit, clientIp, clientUa, writeAuditBestEffort } from '../services/audit-service';

const USERNAME_SCHEMA = z.string().min(3).max(32)
  .regex(/^[a-zA-Z0-9_.-]+$/, '用户名仅允许字母/数字/下划线/点/连字符');
const PASSWORD_SCHEMA = z.string().min(6).max(128);

const loginSchema = z.object({
  username: z.string().min(1).max(64),
  password: z.string().min(1).max(128),
});

/* 新建用户（仅管理员）。已取消自助注册：用户一律由 admin 在「用户管理」创建。 */
const createSchema = z.object({
  username: USERNAME_SCHEMA,
  password: PASSWORD_SCHEMA,
  displayName: z.string().max(64).default(''),
  email: z.string().max(128).default(''),
  role: z.enum(['admin', 'member']).default('member'),
  status: z.enum(['active', 'disabled']).default('active'),
});

const updateSchema = z.object({
  displayName: z.string().max(64).optional(),
  email: z.string().max(128).optional(),
  role: z.enum(['admin', 'member']).optional(),
  status: z.enum(['active', 'disabled']).optional(),
  password: z.union([z.literal(''), PASSWORD_SCHEMA]).optional(),
});

export default async function userRoutes(app: FastifyInstance): Promise<void> {
  /* ---------- 认证（不提供注册：用户统一由 admin 创建） ---------- */
  app.post('/api/auth/login', async req => {
    const body = loginSchema.parse(req.body);
    // REQ-2026-1764：成功/失败留痕在 loginUser 内（含 IP/UA；失败只记尝试用户名与原因，密码不落审计）
    return { ok: true, ...(await loginUser(body.username, body.password, { ip: clientIp(req), ua: clientUa(req) })) };
  });

  app.post('/api/auth/logout', async req => {
    const m = /^Bearer\s+(.+)$/.exec(req.headers.authorization || '');
    const token = m ? m[1].trim() : '';
    // REQ-2026-1764（设计 D5）：先解析会话用户再撤销——登出留痕（无效令牌 → 匿名行）；幂等语义逐字保留
    const user = token ? await getUserByToken(token) : null;
    await writeAuditBestEffort({
      userId: user?.id ?? null, username: user?.username ?? '', actorKind: 'user',
      action: 'auth.logout', resourceType: 'user', resourceId: user ? String(user.id) : '',
      detail: {}, ip: clientIp(req), ua: clientUa(req), result: 'success',
    });
    if (token) await deleteSession(token);
    return { ok: true };
  });

  app.get('/api/auth/me', async req => ({ ok: true, user: requestUser(req) }));

  /* ---------- 用户管理 ---------- */
  /* REQ-2026-1504（设计 §3，docs/design/2026-12-13-req-2026-1504-user-role-column-display.md）：
     additive 携带每用户聚合项目角色 projects:[{projectId,projectRole}]（只读，复用 listProjectMemberships
     单条批量查询，无 N+1）；旧字段原样保留、包络不变，旧前端零破坏。门禁零改动：登录即可（requestUser）。
     无授权行 = 空数组（恒存在）；升序与防御式归一化沿用服务层既有口径。UserDto 与其余响应不带本字段。 */
  app.get('/api/users', async req => {
    requestUser(req);
    const [users, memberships] = await Promise.all([listUsers(), listProjectMemberships()]);
    const rolesMap = new Map<number, ProjectRoleEntry[]>(memberships.map(m => [m.userId, m.projects]));
    return { ok: true, users: users.map(u => ({ ...u, projects: rolesMap.get(u.id) ?? [] })) };
  });

  app.post('/api/users', async req => {
    requireAdmin(req);
    const body = createSchema.parse(req.body);
    const input: CreateUserInput = {
      username: body.username, password: body.password,
      displayName: body.displayName, email: body.email,
      role: body.role, status: body.status,
    };
    const created = await createUser(input);
    // REQ-2026-1764：管理面语义标注（钩子落库；detail 白名单元数据，密码不落）
    annotateAudit(req, { action: 'user.create', resourceType: 'user', resourceId: String(created.id), detail: { role: created.role } });
    return { ok: true, user: created };
  });

  app.put('/api/users/:id', async req => {
    const current = requestUser(req);
    const id = Number((req.params as { id: string }).id);
    const body = updateSchema.parse(req.body);
    const isSelf = current.id === id;
    if (!isSelf && current.role !== 'admin') throw new AdapterError('仅管理员可修改其他用户');

    const input: UpdateUserInput = {};
    if (body.displayName !== undefined) input.displayName = body.displayName;
    if (body.email !== undefined) input.email = body.email;
    if (body.password !== undefined && body.password !== '') input.password = body.password;
    // 角色/状态仅管理员可改（自我编辑时普通成员无权改动）
    if (current.role === 'admin') {
      if (body.role !== undefined) input.role = body.role;
      if (body.status !== undefined) input.status = body.status;
    }
    const updated = await updateUser(id, input);
    // REQ-2026-1764：改密只记 passwordChanged 布尔——新旧密码值一律不落审计（D3 红线）
    annotateAudit(req, {
      action: 'user.update', resourceType: 'user', resourceId: String(id),
      detail: {
        ...(input.password !== undefined ? { passwordChanged: true } : {}),
        ...(input.role !== undefined ? { roleChanged: true } : {}),
        ...(input.status !== undefined ? { statusChanged: true } : {}),
      },
    });
    return { ok: true, user: updated };
  });

  app.delete('/api/users/:id', async req => {
    const current = requireAdmin(req);
    const id = Number((req.params as { id: string }).id);
    const target = await getUserById(id).catch(() => undefined); // 删除前取用户名快照（审计 detail 白名单）
    await deleteUser(id, current.id);
    annotateAudit(req, { action: 'user.delete', resourceType: 'user', resourceId: String(id), detail: { username: target?.username ?? '' } });
    return { ok: true };
  });

  /* ---------- 用户 ↔ 项目授权（仅管理员；REQ-2026-1489 角色化，additive 双形态兼容） ---------- */
  app.get('/api/users/:id/projects', async req => {
    requireAdmin(req);
    const id = Number((req.params as { id: string }).id);
    const projects = await listUserProjectRoles(id);
    // projectIds 兼容保留（旧前端计数依赖），projects 为带角色新字段
    return { ok: true, projectIds: projects.map(p => p.projectId), projects };
  });

  app.put('/api/users/:id/projects', async req => {
    requireAdmin(req);
    const id = Number((req.params as { id: string }).id);
    // 新形态 projects（带角色）优先；旧形态 projectIds 兼容保留 = 一律 developer（设计 §4.1 定稿口径）；
    // 两者均缺省 = 空集（收回全部授权，与旧 default([]) 一致）。语义仍为全量重置（先删后插）
    // REQ-2026-1727：projectRole 值域增 line_admin（产线管理员，所辖产线内与 manager 同档）
    const body = z.object({
      projects: z.array(z.object({
        projectId: z.number().int().positive(),
        projectRole: z.enum(['line_admin', 'developer', 'viewer']),
      })).optional(),
      projectIds: z.array(z.number()).optional(),
    }).parse(req.body ?? {});
    const entries: ProjectRoleEntry[] = body.projects
      ?? (body.projectIds ?? []).map(pid => ({ projectId: pid, projectRole: 'developer' as const }));
    await setUserProjectRoles(id, entries);
    const projects = await listUserProjectRoles(id);
    // REQ-2026-1764：授权快照（非凭证）——计数 + 角色列表
    annotateAudit(req, {
      action: 'user.grant_projects', resourceType: 'user', resourceId: String(id),
      detail: { count: projects.length, roles: projects.map(p => ({ projectId: p.projectId, projectRole: p.projectRole })) },
    });
    return { ok: true, projectIds: projects.map(p => p.projectId), projects };
  });
}