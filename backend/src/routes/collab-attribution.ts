import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requestUser, requireProjectRole } from '../auth-context';
import { findRequirement } from '../services/requirement-service';
import {
  buildCollabAttribution, getCollabToolEvent, type ExcludeFlag,
} from '../services/collab-attribution-service';

/**
 * REQ-2026-1776（产线观测 E07）：协作等待 / 重复操作 / 工具失败归因端点（additive 独立插件，枢纽路由零改动）。
 * 契约 docs/design/2026-12-28-req-2026-1776-collab-attribution.md。
 * - 全只读（GET）：零 DB 写、零上游写、零队列推进；exclude 为读时排除过滤（查询参数，零持久化，AC3）；
 * - 门禁沿用 1489/1727/1771 分级：读 viewer；404 优先于 403（E01/E02 先例）；
 * - 项目隔离（AC5）：以需求归属项目为边界；跨项目/无权限 → 403 无数据；需求不存在 → 404 不泄露存在性；
 *   taskId 归属校验（观测 W5 同口径）→ 422；ULID/spanId 守卫先于插值。
 */
export default async function collabAttributionRoutes(app: FastifyInstance): Promise<void> {
  const reqParam = z.object({ idOrCode: z.string().min(1).max(64) });
  const excludeEnum = z.enum(['independent-qa', 'post-revision-retest']);
  const listQuery = z.object({
    taskId: z.string().min(1).max(64).optional(),
    // 逗号分隔子集；非法值 → ZodError → 400（全局映射）
    exclude: z.string().max(128).optional().transform((s, ctx) => {
      if (!s) return [] as ExcludeFlag[];
      const out: ExcludeFlag[] = [];
      for (const part of s.split(',').map(x => x.trim()).filter(Boolean)) {
        const r = excludeEnum.safeParse(part);
        if (!r.success) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'exclude 仅支持 independent-qa / post-revision-retest' });
          return z.NEVER;
        }
        if (!out.includes(r.data)) out.push(r.data);
      }
      return out;
    }),
  });

  // 归因汇总（viewer）：等待区间 + 重复归并 + 工具失败分类（两通道独立裁决）
  app.get('/api/requirements/:idOrCode/collab-attribution', async (req, reply) => {
    const { idOrCode } = reqParam.parse(req.params);
    const { taskId, exclude } = listQuery.parse(req.query ?? {});
    const row = await findRequirement(idOrCode);
    if (!row) return reply.code(404).send({ ok: false, detail: `需求 ${idOrCode} 不存在` });
    await requireProjectRole(requestUser(req), Number(row.project_id), 'viewer');
    return {
      ok: true,
      ...(await buildCollabAttribution(Number(row.project_id), Number(row.id), row.code, {
        taskId: taskId ?? null, exclude,
      })),
    };
  });

  // 下钻脱敏事件详情（viewer；spanId 字符集守卫；未命中 404；通道不可用 422 五状态文案）
  const spanParam = z.object({
    idOrCode: z.string().min(1).max(64),
    spanId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  });
  const spanQuery = z.object({ taskId: z.string().min(1).max(64).optional() });
  app.get('/api/requirements/:idOrCode/collab-attribution/tool-events/:spanId', async (req, reply) => {
    const { idOrCode, spanId } = spanParam.parse(req.params);
    const { taskId } = spanQuery.parse(req.query ?? {});
    const row = await findRequirement(idOrCode);
    if (!row) return reply.code(404).send({ ok: false, detail: `需求 ${idOrCode} 不存在` });
    await requireProjectRole(requestUser(req), Number(row.project_id), 'viewer');
    const event = await getCollabToolEvent(Number(row.project_id), Number(row.id), spanId, taskId ?? null);
    if (!event) return reply.code(404).send({ ok: false, detail: '未找到该工具事件（可能超出读取上限或不属于该任务）' });
    return { ok: true, event };
  });
}