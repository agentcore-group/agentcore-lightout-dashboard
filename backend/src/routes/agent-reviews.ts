import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requestUser, requireProjectRole } from '../auth-context';
import { REVIEW_TIMEOUT_MAX_MS } from '../config';
import { AdapterError } from '../domain/ports';
import { getReview, listReviews, runReviewTask, startReview } from '../services/agent-review-service';
import { findRequirement } from '../services/requirement-service';
import { buildReviewEvidence } from '../services/requirement-evidence-service';

/**
 * 需求完成后 Agent 执行复盘路由（REQ-2026-1046 P0，契约 = 设计 §7.2/§12.1）：
 * - POST /api/requirements/:id/review?instance= → 202 + reviewId，后台经 AG-UI 下发 agent-reviewer（仿 dispatch）
 * - GET  /api/agent-reviews/:id → 轮询状态/报告/错误
 * - GET  /api/requirements/:id/reviews → 该需求历史复盘列表
 * zod 校验；成功 {ok:true,…} 包络；错误走全局 handler（AdapterError→422，ZodError→400）。
 */

const idParam = z.object({ id: z.coerce.number().int().positive() });
/** 复盘请求体（可选）：instance 走 query；timeoutMs 长任务超时，硬上限 REVIEW_TIMEOUT_MAX_MS（30 分钟，
 *  REQ-2026-1439：与 service 封顶同源复用 config.ts 导出常量；缺省 env REVIEW_TIMEOUT_MS 可配；
 *  min(5000) 不变，保留调小 timeoutMs 构造超时分支的能力） */
const reviewBody = z.object({
  timeoutMs: z.number().int().min(5000).max(REVIEW_TIMEOUT_MAX_MS).optional(),
}).optional();

export default async function agentReviewRoutes(app: FastifyInstance): Promise<void> {
  /** 发起复盘：同步预检（有 team_task_id、无 running 复盘、reviewer 已同步）失败直接 4xx；
   *  通过后落 running 复盘并后台执行 AG-UI，202 立即返回 reviewId，前端轮询 GET /api/agent-reviews/:id */
  app.post('/api/requirements/:id/review', async (req, reply) => {
    const user = requestUser(req);
    const { id } = idParam.parse(req.params);
    const body = reviewBody.parse(req.body ?? undefined);
    const instance = (req.query as { instance?: string }).instance?.trim() || undefined;
    // REQ-2026-1489：复盘触发属需求写操作 → developer 级（不存在语义与服务层一致 422；先授权后复盘预检）
    const row = await findRequirement(String(id));
    if (!row) throw new AdapterError(`需求 ${id} 不存在`);
    await requireProjectRole(user, Number(row.project_id), 'developer');
    const r = await startReview(String(id), { instance, timeoutMs: body?.timeoutMs });
    reply.code(202);
    // 后台执行，不阻塞 HTTP；runReviewTask 内部已兜住异常并对账回写 agent_review 终态
    void runReviewTask(r.prepared, r.reviewId, r.requirementId, r.teamTaskId);
    return { ok: true, reviewId: r.reviewId, status: 'running' };
  });

  /** 单条复盘记录（前端轮询用）：running/success/error 均 200；不存在 → 404 */
  app.get('/api/agent-reviews/:id', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const review = await getReview(id);
    if (!review) {
      reply.code(404);
      return { ok: false, detail: `复盘记录 ${id} 不存在` };
    }
    // REQ-2026-1489：按复盘记录所属项目门禁 viewer 级（404 优先）；
    // 存量行 project_id 可能为空 → 经需求反查；仍无法定位项目则按无访问权拒绝（admin 直通不受影响）
    const projectId = review.projectId
      ?? (await findRequirement(String(review.requirementId)))?.project_id;
    if (projectId == null) {
      throw Object.assign(new Error('你没有访问该项目的权限'), { statusCode: 403 });
    }
    await requireProjectRole(requestUser(req), Number(projectId), 'viewer');
    return { ok: true, review };
  });

  /** REQ-2026-1686（契约 §4.1）：Skill 与知识库使用证据只读查询（异步按需，FE 展开证据区才请求）。
   *  鉴权复用：全局 Bearer session（未登录 401）+ 项目级 developer 门禁（非成员/不足 403）；
   *  projectId 解析与 GET /api/agent-reviews/:id 完全同口径（review.projectId ?? 需求反查；null→403）。
   *  taskId 取 review.teamTaskId（无 query 参数，杜绝替换越权面）；未关联团队任务/ULID 非法 → 422。
   *  零 DB 写、零队列推进、零观测缓存写、零 usage 写；证据内部失败绝不 500（服务层五状态降级）。 */
  app.get('/api/agent-reviews/:id/evidence', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const review = await getReview(id);
    if (!review) {
      reply.code(404);
      return { ok: false, detail: `复盘记录 ${id} 不存在` };
    }
    const projectId = review.projectId
      ?? (await findRequirement(String(review.requirementId)))?.project_id;
    if (projectId == null) {
      throw Object.assign(new Error('你没有访问该项目的权限'), { statusCode: 403 });
    }
    await requireProjectRole(requestUser(req), Number(projectId), 'developer');
    if (!review.teamTaskId) {
      throw new AdapterError('该复盘未关联团队任务，无法查询使用证据');
    }
    const evidence = await buildReviewEvidence(
      Number(projectId), review.requirementId, review.id, review.teamTaskId, review.reportMd);
    // 契约 §4.1：DTO 字段与 ok 同层（扁平，与 exec-observation 包络同构）
    return { ok: true, ...evidence };
  });

  /** 某需求的历史复盘列表（最新在前）；需求不存在 → 404 */
  app.get('/api/requirements/:id/reviews', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const row = await findRequirement(String(id));
    if (!row) {
      reply.code(404);
      return { ok: false, detail: `需求 ${id} 不存在` };
    }
    // REQ-2026-1489：历史复盘浏览 → viewer 级
    await requireProjectRole(requestUser(req), Number(row.project_id), 'viewer');
    return { ok: true, items: await listReviews(Number(row.id)) };
  });
}