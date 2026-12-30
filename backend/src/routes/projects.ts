import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requestUser, requireAdmin, requireProjectRole } from '../auth-context';
import {
  createProject, deleteProject, listProjectMemberships, listVisibleProjects,
  updateProject, updateSource,
} from '../services/project-service';
import { listSourceHealth } from '../services/source-health-service';
import { listYunxiaoProjects } from '../services/sync-service';
// REQ-2026-1555：产线暂停/启动端点（设计 §4.1）；resume 成功后续发复用既有 advanceProject
import { pauseProject, resumeProject } from '../services/project-pause-service';
import { advanceProject } from '../services/queue-advance';
// REQ-2026-1764（设计 D2）：项目管理面语义标注（detail 只留键名/名称元数据，不留配置值）
import { annotateAudit } from '../services/audit-service';
import { getProject } from '../services/project-service';

const projectIdParam = z.object({ id: z.coerce.number().int().positive() });

const projectBody = z.object({
  name: z.string().min(1).max(64),
  description: z.string().max(255).default(''),
  // 项目上下文包 P1（设计 §2.1）：业务背景长文本（注入 Agent 任务上下文）；空串 = 清空
  businessContext: z.string().max(8000).default(''),
  code: z.string().max(32).default(''),
  owner: z.string().max(64).default(''),
  status: z.enum(['active', 'archived']).default('active'),
});

const sourceBody = z.object({
  provider: z.string().min(1),
  locator: z.record(z.unknown()).default({}),
  selected: z.array(z.unknown()).default([]),
});

const yunxiaoProjectsBody = z.object({
  provider: z.string().trim().max(64).optional(),
});

export default async function projectRoutes(app: FastifyInstance): Promise<void> {
  // 项目列表按当前用户可见范围返回（admin 全部；普通成员仅被授权的项目，REQ-2026-1489 起附 myRole）
  app.get('/api/projects', async req => ({ projects: await listVisibleProjects(requestUser(req)) }));

  // 成员授权关系全量视图（仅管理员）
  app.get('/api/projects/members', async req => {
    requireAdmin(req);
    return { memberships: await listProjectMemberships() };
  });

  // 数据源有效性聚合（REQ-2026-1037）：只读、无副作用；可见范围同项目列表。
  // 仅暴露 valid 三态布尔与中文掩码 reason，绝不返回凭证明文/密文（契约见 docs/design/2026-12-11-req-2026-1037-source-health.md）。
  app.get('/api/projects/source-health', async req => ({
    ok: true,
    health: await listSourceHealth(requestUser(req)),
  }));

  // 创建项目：普通成员与管理员均可（成员创建的负责人固定为自己并被授予管理权限）
  app.post('/api/projects', async req => {
    const user = requestUser(req);
    const body = projectBody.parse(req.body);
    const project = await createProject(body, user);
    annotateAudit(req, { action: 'project.create', resourceType: 'project', resourceId: String(project.id), projectId: project.id, detail: {} });
    return { ok: true, project };
  });

  // 基础配置修改：仅 admin 与项目负责人（REQ-2026-1489 manager 级，开发者/浏览者 403）
  app.put('/api/projects/:id', async req => {
    const user = requestUser(req);
    const id = Number((req.params as { id: string }).id);
    await requireProjectRole(user, id, 'manager');
    const body = projectBody.parse(req.body);
    await updateProject(id, body);
    annotateAudit(req, { action: 'project.update', resourceType: 'project', resourceId: String(id), projectId: id, detail: { changedKeys: Object.keys(body) } });
    return { ok: true };
  });

  app.delete('/api/projects/:id', async req => {
    const user = requestUser(req);
    const id = Number((req.params as { id: string }).id);
    // 管理员可删全部；项目负责人可删自己负责的项目（REQ-2026-1489：开发者/浏览者不可删）
    await requireProjectRole(user, id, 'manager');
    const proj = await getProject(id).catch(() => undefined); // 删除前取名称快照（审计 detail；审计行经 SET NULL 保留）
    await deleteProject(id);
    // REQ-2026-1764 DEF-2（v3）：删除审计标注**不携带 projectId**——响应后钩子写审计时项目行已删，
    // 携带已删项目 id 会触发 fk_audit_project 违例丢行；resource_type='project'+resource_id 已可定位，
    // detail 记名称快照（审计行 project_id=NULL；writeAudit 另有 23503 降级重写兜底同类边界）
    annotateAudit(req, { action: 'project.delete', resourceType: 'project', resourceId: String(id), detail: { name: proj?.name ?? '' } });
    return { ok: true };
  });

  // REQ-2026-1555（设计 §4.1）：暂停产线——manager 级门禁（REQ-2026-1489 语义，AC7）；
  // archived/已 pausing|paused 重入 422 中文；sent=0 即时直落 paused，否则 pausing（30s 轮询收敛）。
  // 无请求体；不触发 advanceProject（暂停无需推进）。
  app.post('/api/projects/:id/pause', async req => {
    const user = requestUser(req);
    const { id } = projectIdParam.parse(req.params);
    await requireProjectRole(user, id, 'manager');
    const r = await pauseProject(id, user);
    return { ok: true, pauseState: r.pauseState };
  });

  // REQ-2026-1555（设计 §4.1）：启动产线——对 pausing（取消待暂停出口）/paused 均可用，running 重入 422；
  // 成功后 void advanceProject 续发（既有顺序/并行上限，fire-and-forget，与 cancelQueueEntry 尾部同款）
  app.post('/api/projects/:id/resume', async req => {
    const user = requestUser(req);
    const { id } = projectIdParam.parse(req.params);
    await requireProjectRole(user, id, 'manager');
    const r = await resumeProject(id, user);
    void advanceProject(id).catch(() => undefined);
    return { ok: true, pauseState: r.pauseState };
  });

  // 数据源配置：仅 admin 与项目负责人（REQ-2026-1489 manager 级）
  app.put('/api/projects/:id/sources/:kind', async req => {
    const user = requestUser(req);
    const { id, kind } = req.params as { id: string; kind: string };
    await requireProjectRole(user, Number(id), 'manager');
    const body = sourceBody.parse(req.body);
    const project = await updateSource(Number(id), kind as 'req' | 'repo' | 'cicd' | 'agent', body);
    // REQ-2026-1764：数据源配置写审计（changedKeys 只留键名，配置值/凭证不落）
    annotateAudit(req, { action: 'project.update', resourceType: 'project', resourceId: String(id), projectId: Number(id), detail: { changedKeys: ['sources.' + kind] } });
    return { ok: true, project };
  });

  // 云效 Projex 项目列表（配置数据源 → 「云效项目」下拉按实例实时拉取；provider = 实例名）
  // 只读查询但属数据源配置弹窗专用链路，随配置保留 manager 级（REQ-2026-1489 设计 §3.2.1）
  app.post('/api/projects/:id/sources/yunxiao-projects', async req => {
    const user = requestUser(req);
    const id = Number((req.params as { id: string }).id);
    await requireProjectRole(user, id, 'manager');
    const body = yunxiaoProjectsBody.parse(req.body);
    return { projects: await listYunxiaoProjects(body.provider) };
  });
}