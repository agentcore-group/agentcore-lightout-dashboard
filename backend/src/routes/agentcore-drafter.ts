import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAdminForbidden } from '../auth-context';
import { startProvision, getProvisionDto } from '../services/drafter-provision-service';

/**
 * drafter 一键创建（REQ-2026-1016，唯一契约 = docs/design/2026-12-10-req-2026-1016-drafter-workspace-provision.md §4.2/§4.3）。
 * 仅 admin：未登录 401 / 非 admin 403（requireAdminForbidden，Fastify 4xx 透传）；
 * 入参定稿仅 projectId（HD-WS-004 workspace 单一事实源 = 已导入团队，不放宽）；
 * 202 + provisionId + GET 轮询（复用 AI 帮写异步范式）；同 ws 并发单飞 → 同一 provisionId（reused:true）。
 */

const provisionBody = z.object({ projectId: z.coerce.number().int().positive() });
const provisionIdParam = z.object({ provisionId: z.string().min(1).max(64) });

export default async function agentcoreDrafterRoutes(app: FastifyInstance): Promise<void> {
  /** 一键创建：预检 fail-fast（400/401/403/422 不产生 provisionId）→ 202 后台编排 */
  app.post('/api/agentcore/drafter/provision', async (req, reply) => {
    requireAdminForbidden(req);
    const body = provisionBody.parse(req.body ?? {});
    const r = await startProvision(body.projectId);
    reply.code(202);
    return { ok: true, provisionId: r.provisionId, status: 'running', reused: r.reused };
  });

  /** 轮询：running/success/error 均 200；不存在/TTL 已清/服务已重启 → 404 引导重试（重新 POST 命名收编） */
  app.get('/api/agentcore/drafter/provision/:provisionId', async (req, reply) => {
    requireAdminForbidden(req);
    const { provisionId } = provisionIdParam.parse(req.params);
    const provision = await getProvisionDto(provisionId);
    if (!provision) {
      return reply.code(404).send({ ok: false, detail: '创建记录不存在或已过期（服务可能已重启），请重新发起一键创建' });
    }
    return { ok: true, provision };
  });
}