import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requestUser, requireAdmin } from '../auth-context';
import {
  acquireLease, dbNowMs, DEFAULT_TTL_MS, extendLease,
  HISTORY_DEFAULT_LIMIT, HISTORY_DEFAULT_WINDOW_MS, HISTORY_MAX_LIMIT, HISTORY_MAX_WINDOW_MS,
  isLeaseEnv, LeaseConflictError, listActiveLeases, listLeaseHistory, releaseLease, resolveHistoryWindow,
  type LeaseEnv,
} from '../services/deploy-lease-service';
// REQ-2026-1763（D1/D7/§3.3）：legacy acquire 冲突 best-effort 登记 / 成功获租收敛（响应逐字不变）
import {
  listLeaseWaitHistory, registerLegacyAcquireWait, convergeLegacyAcquireWait,
} from '../services/lease-wait-service';

/**
 * 环境部署/验证租约（部署协调 P1）：
 * 查询任意登录用户可读；获取/释放/续期仅管理员（hd-deployer / hd-qa 经 dashboard-mcp 以管理员会话操作）。
 * 冲突返回 422（AdapterError 中文 detail 含占用者与到期时间），供调用方等待或报 TL 仲裁。
 */

/** 环境键校验（验证环境池 D8）：integration/verification/槽位键 verification-N */
const envSchema = z.custom<LeaseEnv>(v => typeof v === 'string' && isLeaseEnv(v), '环境须为 integration、verification 或槽位键 verification-N');

const acquireBody = z.object({
  env: envSchema,
  purpose: z.enum(['deploy', 'verify']),
  holder: z.string().trim().min(1, '持有者标识不能为空').max(64),
  note: z.string().max(200).optional(),
  ttlMs: z.number().int().optional(),
});
const idParam = z.object({ id: z.coerce.number().int().positive() });
const releaseBody = z.object({
  holder: z.string().trim().max(64).optional(),
  note: z.string().max(200).optional(),
});
const extendBody = z.object({
  holder: z.string().trim().max(64).optional(),
  ttlMs: z.number().int().optional(),
});
const envQuery = z.object({ env: envSchema.optional() });

/** REQ-2026-1681 历史查询校验（设计 §2.2）：工厂接收 DB NOW() 快照——只提供 from 时 to=NOW() 仍校验跨度。
 *  superRefine 中文报错 → 全局 ZodError→400（不静默截断）。导出供脱库单测（historyQuery 校验纯函数用例）。 */
export function historyQuerySchema(nowMs: number) {
  return z.object({
    env: envSchema.optional(),
    from: z.string().datetime({ offset: true }).optional(),
    to: z.string().datetime({ offset: true }).optional(),
    limit: z.coerce.number().int().min(1).max(HISTORY_MAX_LIMIT).default(HISTORY_DEFAULT_LIMIT),
  }).superRefine((q, ctx) => {
    const toMs = q.to != null ? Date.parse(q.to) : nowMs;
    const fromMs = q.from != null ? Date.parse(q.from) : toMs - HISTORY_DEFAULT_WINDOW_MS;
    // from<to（相等也拒绝）；仅提供 from 时 to=NOW()，同样拒绝起点不早于终点
    if (!(fromMs < toMs)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['from'], message: '时间窗起点须早于终点' });
      return;
    }
    if (toMs - fromMs > HISTORY_MAX_WINDOW_MS) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['from'], message: '时间窗跨度不得超过 31 天' });
    }
  });
}

export default async function deployLeaseRoutes(app: FastifyInstance): Promise<void> {
  // 生效租约列表（可按环境过滤）
  app.get('/api/deploy-leases', async req => {
    requestUser(req);
    const { env } = envQuery.parse(req.query ?? {});
    return { ok: true, leases: await listActiveLeases(env) };
  });

  // 获取租约（同持有者同用途重复获取 = 续期心跳）；冲突 422
  app.post('/api/deploy-leases/acquire', async (req, reply) => {
    requireAdmin(req);
    const body = acquireBody.parse(req.body ?? {});
    let lease;
    try {
      lease = await acquireLease(body);
    } catch (e) {
      // REQ-2026-1763（§3.3）：结构化冲突 best-effort 登记（holder→code 反查绑定；反查不到/无活跃绑定/
      // 队列非 sent → 不登记）；登记后原样重抛 → 全局 422 {ok:false,detail:中文 message} 逐字不变（不加任何字段）
      if (e instanceof LeaseConflictError) {
        await registerLegacyAcquireWait(body, e).catch(() => undefined);
      }
      throw e;
    }
    // REQ-2026-1763（D7）：获租即时收敛（同款反查；best-effort，201 响应逐字不变）
    await convergeLegacyAcquireWait(body, lease.id).catch(() => undefined);
    reply.code(201);
    return { ok: true, lease };
  });

  // 释放租约（holder 提供时须匹配；管理员可省略 holder 强制释放；note 可补结果说明）
  app.post('/api/deploy-leases/:id/release', async req => {
    requireAdmin(req);
    const { id } = idParam.parse(req.params);
    const body = releaseBody.parse(req.body ?? {});
    return { ok: true, lease: await releaseLease(id, body) };
  });

  // 续期（长流水线/长验证心跳，防 TTL 过期被抢占）
  app.post('/api/deploy-leases/:id/extend', async req => {
    requireAdmin(req);
    const { id } = idParam.parse(req.params);
    const body = extendBody.parse(req.body ?? {});
    return { ok: true, lease: await extendLease(id, body) };
  });

  // REQ-2026-1681 使用时间轴历史（设计 §2/§4.3）：只读，任意登录用户可读（requestUser，与既有 GET 列表同权限）；
  // 单 DB NOW() 快照 → zod 校验 → 窗口解析 → 并行两个只读历史查询 → 组装 §2.4 外壳。零写副作用、零新增写端点。
  app.get('/api/deploy-leases/history', async req => {
    requestUser(req);
    const nowMs = await dbNowMs();
    const q = historyQuerySchema(nowMs).parse(req.query ?? {});
    const { fromMs, toMs } = resolveHistoryWindow(q, nowMs);
    const [leasePage, waitPage] = await Promise.all([
      listLeaseHistory({ env: q.env, fromMs, toMs, limit: q.limit, nowMs }),
      listLeaseWaitHistory({ env: q.env, fromMs, toMs, limit: q.limit, nowMs }),
    ]);
    return {
      ok: true,
      leases: leasePage.leases,
      waits: waitPage.waits,
      ttlThresholdMs: DEFAULT_TTL_MS,
      window: { from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString() },
      truncated: { leases: leasePage.truncated, waits: waitPage.truncated },
    };
  });
}
