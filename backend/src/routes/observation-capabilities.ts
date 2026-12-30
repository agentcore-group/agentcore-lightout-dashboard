// REQ-2026-1769（产线观测 E00）：页签可见性能力位路由（当前仅「团队效能」）。
// GET viewer 级（任意被授权成员可读；无项目访问权 403——项目隔离语义与既有项目端点一致，
// 切换项目后前端按新项目重新读取本端点即完成可见范围重校验）；
// PUT manager 级（项目配置语义，与 PUT /api/projects/:id 同档；developer/viewer 403）。
// Bearer 会话鉴权（全局 preHandler 承接，不进 PUBLIC_API 白名单）；
// 错误包络走全局 handler：ZodError→400 / AuthError→401 / AdapterError→422 / Fastify 4xx statusCode 透传。
// 能力位缺省隐藏（E04 未交付）；既有任务/事件/复盘/批次对比接口口径零改动。
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requestUser, requireProjectRole } from '../auth-context';
import { getObservationCapabilities, setTeamEfficiencyVisible } from '../services/observation-capability-service';
import { annotateAudit } from '../services/audit-service';

const projectIdParam = z.object({ id: z.coerce.number().int().positive() });

export default async function observationCapabilityRoutes(app: FastifyInstance): Promise<void> {
  // 读能力位：供前端隐藏「团队效能」页签与 URL 直达兜底提示（reason 中文用户可见）
  app.get('/api/projects/:id/observation-capabilities', async req => {
    const user = requestUser(req);
    const { id } = projectIdParam.parse(req.params);
    await requireProjectRole(user, id, 'viewer');
    return { ok: true, projectId: id, capabilities: await getObservationCapabilities(id) };
  });

  // 写能力位：E04 交付后按项目开放（manager 级配置开关）；写审计只留键名与布尔值（无敏感值）
  app.put('/api/projects/:id/observation-capabilities/team-efficiency', async req => {
    const user = requestUser(req);
    const { id } = projectIdParam.parse(req.params);
    await requireProjectRole(user, id, 'manager');
    const body = z.object({ visible: z.boolean() }).parse(req.body ?? {});
    await setTeamEfficiencyVisible(id, body.visible);
    annotateAudit(req, {
      action: 'project.update', resourceType: 'project', resourceId: String(id), projectId: id,
      detail: { changedKeys: ['observationCapabilities.teamEfficiency'], visible: body.visible },
    });
    return { ok: true, projectId: id, capabilities: await getObservationCapabilities(id) };
  });
}