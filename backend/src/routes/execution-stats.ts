import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requestUser, requireProjectRole } from '../auth-context';
import { getProject } from '../services/project-service';
import { findRequirement } from '../services/requirement-service';
import { annotateAudit } from '../services/audit-service';
import {
  getExecutionStats, recomputeRequirementStats, retryFailedRequirementStats,
  createBackfillJob, getBackfillJob, listBackfillJobs,
  getExecutionStatsForFe, recomputeRequirementByCode, resolveBackfillRequirementId,
} from '../services/execution-attempt-stats-service';

/**
 * REQ-2026-1771（产线观测 E02）：执行尝试统计端点（additive 独立插件，枢纽路由零改动）。
 * - 汇总查询只读预计算落库表（AC12）：GET 路径零 SLS 逐单、零上游实时调用；
 * - 门禁沿用 1489/1727 分级：读 viewer / 补算与重试 developer / 回填 manager；404 优先于 403（E01 先例）；
 * - 项目隔离（AC15）：需求级端点以需求归属项目为边界；项目级端点以路径 :id 为唯一项目边界，
 *   跨项目作业查询 404（不泄露存在性）；
 * - 写请求经全局审计钩子 + annotateAudit 语义标注（1764 口径）。
 */
export default async function executionStatsRoutes(app: FastifyInstance): Promise<void> {
  const reqParam = z.object({ idOrCode: z.string().min(1).max(64) });
  const pidParam = z.object({ id: z.coerce.number().int().positive() });

  // 需求级汇总（viewer）：只读事实表 + 子任务明细表；无事实 → 零值结构（前端不渲染统计区块，不造数）
  app.get('/api/requirements/:idOrCode/execution-stats', async (req, reply) => {
    const { idOrCode } = reqParam.parse(req.params);
    const row = await findRequirement(idOrCode);
    if (!row) return reply.code(404).send({ ok: false, detail: `需求 ${idOrCode} 不存在` });
    await requireProjectRole(requestUser(req), Number(row.project_id), 'viewer');
    return { ok: true, ...(await getExecutionStats(Number(row.id), row.code)) };
  });

  // 入口①：按需求补算（developer；可选 taskId 单 attempt，归属=执行行精确匹配）
  const recomputeBody = z.object({ taskId: z.string().min(1).max(64).optional() });
  app.post('/api/requirements/:idOrCode/execution-stats/recompute', async (req, reply) => {
    const user = requestUser(req);
    const { idOrCode } = reqParam.parse(req.params);
    const body = recomputeBody.parse(req.body ?? {});
    const row = await findRequirement(idOrCode);
    if (!row) return reply.code(404).send({ ok: false, detail: `需求 ${idOrCode} 不存在` });
    await requireProjectRole(user, Number(row.project_id), 'developer');
    annotateAudit(req, {
      action: 'execution_stats.recompute', resourceType: 'requirement', resourceId: String(row.id),
      projectId: Number(row.project_id), detail: { taskId: body.taskId ?? null },
    });
    const r = await recomputeRequirementStats(Number(row.id), { taskId: body.taskId ?? null });
    return { ok: true, ...r };
  });

  // 入口②：失败重试（developer；立即重试本需求失败留痕行，自动退避重试由 leader poller 承担）
  app.post('/api/requirements/:idOrCode/execution-stats/retry', async (req, reply) => {
    const user = requestUser(req);
    const { idOrCode } = reqParam.parse(req.params);
    const row = await findRequirement(idOrCode);
    if (!row) return reply.code(404).send({ ok: false, detail: `需求 ${idOrCode} 不存在` });
    await requireProjectRole(user, Number(row.project_id), 'developer');
    annotateAudit(req, {
      action: 'execution_stats.retry', resourceType: 'requirement', resourceId: String(row.id),
      projectId: Number(row.project_id), detail: {},
    });
    const r = await retryFailedRequirementStats(Number(row.id));
    return { ok: true, ...r };
  });

  // 入口③：历史回填（manager；时间窗 + 需求范围；登记 pending 作业由 leader poller 单活执行）。
  // FE 消费契约（candidate 收口）：body 兼容 {requirementCode?, since?, until?}（FE 冻结稿）与
  // {from?, to?, requirementIds?}（BE 原契约）；响应 202 + 顶层 backfillId（FE 进度跟踪键）。
  const backfillBody = z.object({
    from: z.string().datetime({ offset: true }).optional(),
    to: z.string().datetime({ offset: true }).optional(),
    requirementIds: z.array(z.coerce.number().int().positive()).max(200).optional(),
    since: z.string().datetime({ offset: true }).optional(),
    until: z.string().datetime({ offset: true }).optional(),
    requirementCode: z.string().min(1).max(32).optional(),
  });
  app.post('/api/projects/:id/execution-stats/backfill', async (req, reply) => {
    const user = requestUser(req);
    const { id } = pidParam.parse(req.params);
    const body = backfillBody.parse(req.body ?? {});
    const exists = await getProject(id).then(() => true).catch(() => false);
    if (!exists) return reply.code(404).send({ ok: false, detail: '项目不存在' });
    await requireProjectRole(user, id, 'manager');
    let requirementIds = body.requirementIds;
    if (body.requirementCode) {
      const rid = await resolveBackfillRequirementId(id, body.requirementCode);
      if (rid == null) return reply.code(404).send({ ok: false, detail: `需求 ${body.requirementCode} 不存在` });
      requirementIds = [rid];
    }
    const from = body.from ?? body.since ?? null;
    const to = body.to ?? body.until ?? null;
    annotateAudit(req, {
      action: 'execution_stats.backfill', resourceType: 'project', resourceId: String(id),
      projectId: id, detail: { from, to, requirementIds: requirementIds ?? [] },
    });
    const job = await createBackfillJob(id, { from, to, requirementIds }, user.username);
    return reply.code(202).send({ ok: true, backfillId: job.jobId, job });
  });

  // 回填作业列表（viewer；项目边界强制）
  const listQuery = z.object({ limit: z.coerce.number().int().min(1).max(100).default(20) });
  app.get('/api/projects/:id/execution-stats/backfill', async (req, reply) => {
    const { id } = pidParam.parse(req.params);
    const { limit } = listQuery.parse(req.query ?? {});
    const exists = await getProject(id).then(() => true).catch(() => false);
    if (!exists) return reply.code(404).send({ ok: false, detail: '项目不存在' });
    await requireProjectRole(requestUser(req), id, 'viewer');
    return { ok: true, items: await listBackfillJobs(id, limit) };
  });

  // 回填作业进度/结果（viewer；跨项目 404 不泄露存在性）。
  // FE 契约收口：顶层平铺 state/processed/total/succeeded/failed/lastError（succeeded=collected+skipped，
  // 幂等跳过=已收集成功）；job 嵌套保留 BE 原契约（additive 双形状）。
  const jobParam = z.object({ id: z.coerce.number().int().positive(), jobId: z.coerce.number().int().positive() });
  app.get('/api/projects/:id/execution-stats/backfill/:jobId', async (req, reply) => {
    const { id, jobId } = jobParam.parse(req.params);
    const exists = await getProject(id).then(() => true).catch(() => false);
    if (!exists) return reply.code(404).send({ ok: false, detail: '项目不存在' });
    await requireProjectRole(requestUser(req), id, 'viewer');
    const job = await getBackfillJob(id, jobId);
    if (!job) return reply.code(404).send({ ok: false, detail: `回填作业 ${jobId} 不存在` });
    return {
      ok: true,
      backfillId: job.jobId,
      state: job.state,
      processed: job.processed,
      total: job.total,
      succeeded: job.collected + job.skipped,
      failed: job.failed,
      lastError: job.lastError,
      job,
    };
  });

  /* ---------------- FE 消费契约端点（candidate 收口；docs/design/2026-12-28-req-2026-1771-e02-fe-stats.md §2） ---------------- */

  // FE 聚合查询（viewer）：项目级路径 + requirementCode；只读预计算落库表（零 SLS/零上游）。
  // 需求不存在/跨项目 → 404（服务端权威，不泄露存在性）；无事实 → not_collected 零值结构。
  const feStatsQuery = z.object({ requirementCode: z.string().min(1).max(32) });
  app.get('/api/projects/:id/execution-stats', async (req, reply) => {
    const { id } = pidParam.parse(req.params);
    const { requirementCode } = feStatsQuery.parse(req.query ?? {});
    const exists = await getProject(id).then(() => true).catch(() => false);
    if (!exists) return reply.code(404).send({ ok: false, detail: '项目不存在' });
    await requireProjectRole(requestUser(req), id, 'viewer');
    const dto = await getExecutionStatsForFe(id, requirementCode);
    if (!dto) return reply.code(404).send({ ok: false, detail: `需求 ${requirementCode} 不存在` });
    return { ok: true, ...dto };
  });

  // FE 按需求补算（developer）：同步归集（契约允许同步完成 200）；幂等由 (attemptId,computeVersion) 保证。
  const feRecomputeBody = z.object({ requirementCode: z.string().min(1).max(32) });
  app.post('/api/projects/:id/execution-stats/recompute', async (req, reply) => {
    const user = requestUser(req);
    const { id } = pidParam.parse(req.params);
    const { requirementCode } = feRecomputeBody.parse(req.body ?? {});
    const exists = await getProject(id).then(() => true).catch(() => false);
    if (!exists) return reply.code(404).send({ ok: false, detail: '项目不存在' });
    await requireProjectRole(user, id, 'developer');
    annotateAudit(req, {
      action: 'execution_stats.recompute', resourceType: 'requirement', resourceId: requirementCode,
      projectId: id, detail: { requirementCode },
    });
    const r = await recomputeRequirementByCode(id, requirementCode);
    if (!r) return reply.code(404).send({ ok: false, detail: `需求 ${requirementCode} 不存在` });
    return { ok: true, ...r };
  });
}