/**
 * REQ-2026-1759：执行批次 A/B 对比路由（设计 docs/design/2026-12-27-req-2026-1759-batch-compare.md §4.1/§4.2/§4.9）。
 *  - POST /api/requirements/batch-compare：批量聚合（JSON）。POST 仅为承载大 code 数组，零写入；
 *  - POST /api/requirements/batch-compare/export：脱敏 CSV 导出（text/csv 字节），请求体与聚合完全相同；
 *  - GET /api/requirements/batch-compare/limits：选样上限/分享兼容参数（REQ-2026-1775，零 DB 零上游）；
 *  - Bearer 会话鉴权（不进 PUBLIC_API 白名单，全局 preHandler 承接）；不做路由级项目门禁——
 *    code 可跨项目，可见性在服务内按需求所属项目逐项目批量判定（越权静默过滤 + filteredCount）；
 *  - 错误包络走全局 handler：ZodError→400 / AuthError→401 / AdapterError→422 / 429 statusCode 透传。
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requestUser } from '../auth-context';
import {
  batchCompare, batchCompareCsv, batchCompareLimits, BATCH_COMPARE_LIMITS,
} from '../services/requirement-batch-compare-service';

/** 请求 schema（两端点共用，设计 §4.2 冻结文本）：
 *  每组上限 50、合计上限 100（分批保护）；code trim 后精确匹配（组内去重在服务层，重复不报错）；
 *  since/until ISO 带偏移/Z；窗口半开 [since, until)，缺省归一与跨度校验在服务层（tokenOverview 同纪律）。
 *  export 供 node:test 直接覆盖 zod 边界（deliveryInsightBaseQuery 先例）。
 *  REQ-2026-1775：上限数值单一事实源 BATCH_COMPARE_LIMITS；超限明确中文报错（ZodError→400），不静默截断。 */
export const batchCompareBody = z.object({
  a: z.array(z.string().trim().min(1).max(32))
    .max(BATCH_COMPARE_LIMITS.perGroup, `A 组需求编号超出选样上限（${BATCH_COMPARE_LIMITS.perGroup}）`),   // A 组需求编号
  b: z.array(z.string().trim().min(1).max(32))
    .max(BATCH_COMPARE_LIMITS.perGroup, `B 组需求编号超出选样上限（${BATCH_COMPARE_LIMITS.perGroup}）`),   // B 组需求编号
  team: z.string().trim().min(1).max(128).optional(),     // 团队名精确匹配（可缺省）
  since: z.string().datetime({ offset: true }).optional(),// 窗口起（含），ISO 带偏移/Z
  until: z.string().datetime({ offset: true }).optional(),// 窗口止（不含）
}).refine(v => v.a.length + v.b.length >= 1, '至少提供一个需求编号')
  .refine(v => v.a.length + v.b.length <= BATCH_COMPARE_LIMITS.total,
    `A/B 组需求编号合计超出选样上限（${BATCH_COMPARE_LIMITS.total}）`)
  .refine(v => !v.since || !v.until || Date.parse(v.since) <= Date.parse(v.until), 'since 不得晚于 until');

export default async function requirementBatchCompareRoutes(app: FastifyInstance): Promise<void> {
  app.post('/api/requirements/batch-compare', async (req) => {
    const user = requestUser(req);
    const body = batchCompareBody.parse(req.body);
    return await batchCompare(user, body);
  });

  // REQ-2026-1775：选样上限/分享参数预校验端点（Bearer 会话；零 DB 零上游）。
  // 分享链接打开前前端据此校验：仅原页面参数 a/b/team/since/until；编号超上限明确提示，不发起聚合、不静默截断。
  app.get('/api/requirements/batch-compare/limits', async (req) => {
    requestUser(req);
    return { ok: true as const, ...batchCompareLimits() };
  });

  // CSV 字节流 opt-out 压缩（REQ-2026-1721 D 先例）；文件名 ASCII（UTC 时刻戳），RFC5987 无需扩展
  app.post('/api/requirements/batch-compare/export', { compress: false }, async (req, reply) => {
    const user = requestUser(req);
    const body = batchCompareBody.parse(req.body);
    const out = await batchCompareCsv(user, body);
    return reply
      .header('Content-Type', 'text/csv; charset=utf-8')
      .header('Content-Disposition', `attachment; filename="${out.fileName}"`)
      .send(out.bytes);
  });
}