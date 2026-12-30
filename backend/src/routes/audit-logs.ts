// REQ-2026-1764：操作审计读端点（设计 docs/design/2026-12-27-req-2026-1764-operation-audit.md §4）。
// 分档（不新增角色）：平台级仅 admin（requireAdminForbidden 403 先例，REQ-2026-1016）；
// 项目级 manager 档（requireProjectRole，与 app-access 审计回读同口径）；developer/viewer 403 且无入口。
// 响应包络 {ok:true,...} / 错误 {ok:false,detail}（全局错误映射，index.ts 零改动）。
import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requestUser, requireAdminForbidden, requireProjectRole } from '../auth-context';
import { getProject } from '../services/project-service';
import { listAuditLogs, type AuditLogFilter } from '../services/audit-service';

const projectIdParam = z.object({ id: z.coerce.number().int().positive() });

// 筛选 + 分页（设计 §4.1 表）；项目端点不接受 projectId（zod 剥离，路径参数为唯一项目过滤源）
const filterSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
  userId: z.coerce.number().int().positive().optional(),
  username: z.string().min(1).max(64).optional(),
  action: z.string().min(1).max(64).optional(),
  resourceType: z.string().min(1).max(32).optional(),
  resourceId: z.string().min(1).max(64).optional(),
  actorKind: z.enum(['user', 'system', 'webhook']).optional(),
  result: z.enum(['success', 'failure']).optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
});
const platformFilterSchema = filterSchema.extend({
  projectId: z.coerce.number().int().positive().optional(),
});

export default async function auditLogRoutes(app: FastifyInstance): Promise<void> {
  // 平台级：跨项目全量，仅 admin（未登录 401；非 admin 403）
  app.get('/api/audit-logs', async req => {
    requireAdminForbidden(req);
    const q = platformFilterSchema.parse(req.query ?? {});
    const filter: AuditLogFilter = { ...q };
    return { ok: true, ...(await listAuditLogs(filter)) };
  });

  // 项目级：仅本项目行；manager 档（admin 直通；非成员/developer/viewer 403）
  app.get('/api/projects/:id/audit-logs', async req => {
    const user = requestUser(req);
    const { id } = projectIdParam.parse(req.params);
    await requireProjectRole(user, id, 'manager');
    await getProject(id); // 项目存在性（app-access 先例：不存在 422「项目不存在：id」）
    const q = filterSchema.parse(req.query ?? {});
    return { ok: true, ...(await listAuditLogs({ ...q, projectId: id })) };
  });
}