import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requestUser, requireProjectRole } from '../auth-context';
import { getProject } from '../services/project-service';
import { findRequirement } from '../services/requirement-service';
import { getEfficiencySummaries, getEfficiencyAnalysis } from '../services/efficiency/service';
import { startEvaluation, runEvaluation } from '../services/efficiency-al-service';
import { SUMMARY_IDS_MAX } from '../services/efficiency/contract';

/**
 * REQ-2026-1785（产线效能 be-data）：效能聚合只读端点（additive 独立插件，枢纽路由零改动）。
 * 冻结契约（路径/信封核心，调整须先任务室公告并同步 FE）：
 * - GET /api/projects/:id/efficiency/summaries?ids=<逗号需求id>：按页批量行级效能摘要；
 * - GET /api/projects/:id/efficiency/requirements/:reqIdOrCode/analysis?g=round&round=&attempt=
 *   与 ?g=task&taskId=<teamTaskId>：双粒度统一分析信封（同一接口族，同构返回）。
 * 纪律：全只读（GET）——零 DB 写、零队列推进、零派单触发；
 * 门禁沿用 1489/1727/1771/1776 分级：读 viewer（viewer 级只读语义）；404 优先于 403（E01 先例）；
 * 项目隔离：summaries 仅返回路径 :id 项目内需求（跨项目 id 不泄露存在性）；
 * analysis 需求归属项目与路径 :id 不一致 → 404（不泄露存在性）；taskId 归属校验在服务层（W5 同口径 → 422）。
 */
export default async function efficiencyRoutes(app: FastifyInstance): Promise<void> {
  const pidParam = z.object({ id: z.coerce.number().int().positive() });

  // 行级摘要（viewer）：ids 逗号分隔正整数，去重，单页上限 SUMMARY_IDS_MAX（与既有样本页上限同口径）
  const summariesQuery = z.object({
    ids: z.string().min(1).max(4000).transform((s, ctx) => {
      const out: number[] = [];
      for (const part of s.split(',').map(x => x.trim()).filter(Boolean)) {
        if (!/^[0-9]+$/.test(part)) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'ids 仅支持逗号分隔的正整数需求 id' });
          return z.NEVER;
        }
        const n = Number(part);
        if (!Number.isSafeInteger(n) || n <= 0) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'ids 仅支持正整数需求 id' });
          return z.NEVER;
        }
        if (!out.includes(n)) out.push(n);
      }
      if (out.length === 0) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'ids 不能为空' });
        return z.NEVER;
      }
      return out.slice(0, SUMMARY_IDS_MAX);
    }),
  });
  app.get('/api/projects/:id/efficiency/summaries', async (req, reply) => {
    const { id } = pidParam.parse(req.params);
    const { ids } = summariesQuery.parse(req.query ?? {});
    const exists = await getProject(id).then(() => true).catch(() => false);
    if (!exists) return reply.code(404).send({ ok: false, detail: '项目不存在' });
    await requireProjectRole(requestUser(req), id, 'viewer');
    return { ok: true, ...(await getEfficiencySummaries(id, ids)) };
  });

  // 统一分析（viewer）：双粒度同构信封；g 必填（round/task），g=task 必须携带 taskId
  const reqParam = z.object({ id: z.coerce.number().int().positive(), reqIdOrCode: z.string().min(1).max(64) });
  const analysisQuery = z.object({
    g: z.enum(['round', 'task']),
    round: z.coerce.number().int().positive().optional(),
    attempt: z.coerce.number().int().positive().optional(),
    taskId: z.string().min(1).max(64).optional(),
  }).superRefine((q, ctx) => {
    if (q.g === 'task' && !q.taskId) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'g=task 必须携带 taskId（Team Task 粒度）' });
    }
    if (q.g === 'task' && (q.round != null || q.attempt != null)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'g=task 不接受 round/attempt 参数（轮次粒度请用 g=round）' });
    }
  });
  app.get('/api/projects/:id/efficiency/requirements/:reqIdOrCode/analysis', async (req, reply) => {
    const { id, reqIdOrCode } = reqParam.parse(req.params);
    const q = analysisQuery.parse(req.query ?? {});
    const exists = await getProject(id).then(() => true).catch(() => false);
    if (!exists) return reply.code(404).send({ ok: false, detail: '项目不存在' });
    // 404 优先于 403（E01 先例）：需求不存在/跨项目一律 404，不泄露存在性
    const row = await findRequirement(reqIdOrCode);
    if (!row || Number(row.project_id) !== id) {
      return reply.code(404).send({ ok: false, detail: `需求 ${reqIdOrCode} 不存在` });
    }
    await requireProjectRole(requestUser(req), id, 'viewer');
    const dto = await getEfficiencyAnalysis(id, row, {
      g: q.g, roundNo: q.round ?? null, attempt: q.attempt ?? null, taskId: q.taskId ?? null,
    });
    return { ok: true, ...dto };
  });

  // 触发异步评估（developer 级，与复盘触发同档；写操作触发独立只读评估智能体，零队列写/零研发派单）。
  // 指纹去重：同 scope 同样本成功结果直接复用（reused=true）；仅失败/缺失真正重派。
  // 新派发 → 202 + 后台 AG-UI 执行（runEvaluation 内部兜住异常并回写终态）；复用/降级 → 200。
  const evaluateBody = z.object({
    g: z.enum(['round', 'task']),
    round: z.coerce.number().int().positive().optional(),
    attempt: z.coerce.number().int().positive().optional(),
    taskId: z.string().min(1).max(64).optional(),
  }).superRefine((q, ctx) => {
    if (q.g === 'task' && !q.taskId) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'g=task 必须携带 taskId（Team Task 粒度）' });
    }
    if (q.g === 'task' && (q.round != null || q.attempt != null)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'g=task 不接受 round/attempt 参数（轮次粒度请用 g=round）' });
    }
  });
  app.post('/api/projects/:id/efficiency/requirements/:reqIdOrCode/evaluate', async (req, reply) => {
    const { id, reqIdOrCode } = reqParam.parse(req.params);
    const q = evaluateBody.parse(req.body ?? {});
    const exists = await getProject(id).then(() => true).catch(() => false);
    if (!exists) return reply.code(404).send({ ok: false, detail: '项目不存在' });
    const row = await findRequirement(reqIdOrCode);
    if (!row || Number(row.project_id) !== id) {
      return reply.code(404).send({ ok: false, detail: `需求 ${reqIdOrCode} 不存在` });
    }
    await requireProjectRole(requestUser(req), id, 'developer');
    const r = await startEvaluation(id, row, {
      g: q.g, roundNo: q.round ?? null, attempt: q.attempt ?? null, taskId: q.taskId ?? null,
    });
    if (r.prepared && r.runRowId != null) {
      reply.code(202);
      // 后台执行，不阻塞 HTTP；异步零队列写，不阻塞研发派单
      void runEvaluation(r.prepared, r.runRowId, r.requirementId, r.scope);
    }
    return {
      ok: true, runId: r.runId, status: r.status, reused: r.reused,
      ...(r.degraded ? { degraded: true } : {}),
      ...(r.notes ? { notes: r.notes } : {}),
      ...(r.evaluatedAt !== undefined ? { evaluatedAt: r.evaluatedAt } : {}),
    };
  });
}