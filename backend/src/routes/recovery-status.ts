import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { config } from '../config';
import { getProcessIdentity } from '../services/process-identity';
import { getHeartbeatStatus } from '../services/execution-heartbeat';
import { getSweepStatus } from '../services/recovery-sweep';

/**
 * REQ-2026-1735（多副本安全 R2）：只读恢复链状态诊断端点
 *（设计 docs/design/2026-12-27-req-2026-1735-recovery-pod-awareness.md §10.2，leader-election 路由先例）。
 *
 * GET /api/recovery-status：走全局 Bearer 鉴权钩子（不在 PUBLIC_API 白名单，未登录 401）；
 * 入参 zod 严格空对象校验——携带任何未知 query 参数 → 400（全局 ZodError 映射）；
 * 成功 {ok:true, podAware, ownerPod, podName, bootId, heartbeatIntervalMs, heartbeatTimeoutMs,
 *       lockTouchMs, lockStaleMs, lastTickAt, lastTickRows, lastSweepAt, lastSweepConverged}。
 * 只读纪律：零 DB 访问、零上游外呼、零写；身份只含 Pod 名与随机 UUID，不含任何凭证。
 * 用途：夹具断言进程身份/生效配置（替代脆弱的日志解析）、运维排障。
 */

/** 严格空 query：本端点无入参，未知参数一律 400（防误用/防探测，zod 入参校验契约） */
const QUERY_SCHEMA = z.object({}).strict();

export default async function recoveryStatusRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/recovery-status', async (req) => {
    QUERY_SCHEMA.parse(req.query ?? {});
    const id = getProcessIdentity();
    const hb = getHeartbeatStatus();
    const sweep = getSweepStatus();
    return {
      ok: true,
      podAware: config.recoveryPodAware,
      ownerPod: id.ownerPod,
      podName: id.podName,
      bootId: id.bootId,
      heartbeatIntervalMs: hb.intervalMs,
      heartbeatTimeoutMs: hb.timeoutMs,
      lockTouchMs: config.codegraphLockTouchMs,
      lockStaleMs: config.codegraphLockStaleMs,
      lastTickAt: hb.lastTickAt,
      lastTickRows: hb.lastTickRows,
      lastSweepAt: sweep.lastSweepAt,
      lastSweepConverged: sweep.lastSweepConverged,
    };
  });
}