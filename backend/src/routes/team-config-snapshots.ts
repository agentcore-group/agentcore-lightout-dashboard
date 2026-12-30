import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requestUser, requireProjectRole } from '../auth-context';
import { getProject } from '../services/project-service';
import { findRequirement } from '../services/requirement-service';
import { listTeamConfigSnapshots } from '../services/team-config-snapshot-service';

/**
 * REQ-2026-1770（产线观测 E01）：团队配置快照只读查询。
 * - 强制 projectId 过滤（AC9）：项目级端点以路径 :id 为唯一项目边界；需求级端点以需求归属项目为边界，
 *   跨项目请求返回空集/403/404，绝不返回他项目快照。
 * - 读路径只查快照表（AC6）：服务层仅 SELECT team_config_snapshot，无「取不到快照回退当前配置」分支。
 * - viewer 级门禁（1489 浏览口径）；404 优先于 403（agent-status/rounds 读类先例）。
 */
export default async function teamConfigSnapshotRoutes(app: FastifyInstance): Promise<void> {
  const listQuery = z.object({
    requirementId: z.coerce.number().int().positive().optional(),
    roundNo: z.coerce.number().int().positive().optional(),
    teamTaskId: z.string().min(1).max(64).optional(),
    source: z.enum(['config_declared', 'runtime_observed']).optional(),
  });

  // 项目级列表：项目不存在 404 → viewer 门禁 → 快照表只读（projectId 恒为路径参数）
  const pidParam = z.object({ id: z.coerce.number().int().positive() });
  app.get('/api/projects/:id/team-config-snapshots', async (req, reply) => {
    const { id } = pidParam.parse(req.params);
    const filters = listQuery.parse(req.query ?? {});
    const exists = await getProject(id).then(() => true).catch(() => false);
    if (!exists) return reply.code(404).send({ ok: false, detail: '项目不存在' });
    await requireProjectRole(requestUser(req), id, 'viewer');
    return { ok: true, items: await listTeamConfigSnapshots(id, filters) };
  });

  // 需求级列表：需求不存在 404 → viewer 门禁（需求归属项目）→ projectId 强制 = 需求归属项目
  const reqParam = z.object({ idOrCode: z.string().min(1).max(64) });
  const reqQuery = listQuery.omit({ requirementId: true });
  app.get('/api/requirements/:idOrCode/team-config-snapshots', async (req, reply) => {
    const { idOrCode } = reqParam.parse(req.params);
    const filters = reqQuery.parse(req.query ?? {});
    const row = await findRequirement(idOrCode);
    if (!row) return reply.code(404).send({ ok: false, detail: `需求 ${idOrCode} 不存在` });
    await requireProjectRole(requestUser(req), Number(row.project_id), 'viewer');
    return {
      ok: true,
      items: await listTeamConfigSnapshots(Number(row.project_id), { ...filters, requirementId: Number(row.id) }),
    };
  });
}