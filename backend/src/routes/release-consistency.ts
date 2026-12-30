import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AdapterError } from '../domain/ports';
import { requestUser, requireProjectRole } from '../auth-context';
import { getProject } from '../services/project-service';
import { getReleaseConsistency } from '../services/release-consistency-service';

const idParam = z.object({ id: z.coerce.number().int().positive() });
const refreshQuery = z.object({ refresh: z.enum(['1']).optional() });

/** REQ-2026-1685：项目级发布一致性（设计 docs/design/2026-12-21-req-2026-1685-release-consistency.md §3）。
 *  viewer 门禁（只读浏览级）；项目不存在与无权限同文案 403（不泄露项目存在性，§3.1）；
 *  上游失败（对端不可达/凭证缺失/compare 异常等）由服务层降级为恒 200 包络，不产生 422；
 *  仅系统性意外错误（DB 不可达等）走全局 500。全链路只读，零写入。 */
export default async function releaseConsistencyRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/projects/:id/release-consistency', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const q = refreshQuery.parse(req.query);
    const user = requestUser(req);
    // 存在性预检：不存在 → 与无权限同文案 403（admin 直通角色门禁，故需独立预检）；
    // 非 AdapterError（如 DB 不可达）原样上抛 → 全局 500
    try {
      await getProject(id);
    } catch (e) {
      if (e instanceof AdapterError) {
        return reply.code(403).send({ ok: false, detail: '你没有访问该项目的权限' });
      }
      throw e;
    }
    await requireProjectRole(user, id, 'viewer');
    return await getReleaseConsistency(id, q.refresh === '1');
  });
}