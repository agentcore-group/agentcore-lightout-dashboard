import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { readDiscoveryStatus } from '../services/discovery-cache-service';

/** 自动探查启用引导：逐项 checklist（凭证/探查开关/项目源/AgentCore 凭证与团队/轮询）。
 *  REQ-2026-1719：改读后台缓存（命中纯内存读；miss 本地项 + team-contract pending + 后台补算），
 *  请求路径内零 AgentCore 远程调用；路由路径/zod 校验/响应包络不变，仅 additive computedAt/stale/pending。 */
export default async function discoveryRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/discovery/status', async req => {
    const q = z.object({ projectId: z.coerce.number().int().positive() }).parse(req.query);
    return { ok: true, ...(await readDiscoveryStatus(q.projectId)) };
  });
}