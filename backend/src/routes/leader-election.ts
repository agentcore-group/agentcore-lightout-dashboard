import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getLeaderElectionStatus } from '../services/leader-election';

/**
 * REQ-2026-1734（多副本安全 R1）：只读选主状态诊断端点（设计 docs/design/2026-12-27-req-2026-1734-leader-election.md §6.1）。
 *
 * GET /api/leader-election：走全局 Bearer 鉴权钩子（不在 PUBLIC_API 白名单，未登录 401）；
 * 入参 zod 严格空对象校验——携带任何未知 query 参数 → 400（全局 ZodError 映射）；
 * 成功 {ok:true, enabled, isLeader, since, lastChangeAt, lastChangeReason, retryMs, probeMs, attempts}。
 * 只读纪律：处理器仅调用 getLeaderElectionStatus()——零 DB 访问、零上游外呼、零写；
 * DTO 不含任何凭证/连接串/主机地址（本端点连 secretHint 都不涉及）。
 * off 模式形状：enabled:false、isLeader:true（语义=本进程运行后台作业）、since:null（设计 §6.1）。
 */

/** 严格空 query：本端点无入参，未知参数一律 400（防误用/防探测，zod 入参校验契约） */
const QUERY_SCHEMA = z.object({}).strict();

export default async function leaderElectionRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/leader-election', async (req) => {
    QUERY_SCHEMA.parse(req.query ?? {});
    return { ok: true, ...getLeaderElectionStatus() };
  });
}