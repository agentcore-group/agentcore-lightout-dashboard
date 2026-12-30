import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requestUser, requireProjectRole } from '../auth-context';
import { findRequirement } from '../services/requirement-service';
import { visualScenesBody } from '../services/visual-capture-receipt';
import {
  getVisualAcceptance, requestVisualCapture, judgeVisualScene, getVisualShotContent,
  validateVisualReport, supplementVisualScenes, VisualSceneInvalidError,
} from '../services/visual-acceptance-service';

/**
 * 视觉验收路由（REQ-2026-1515 / DTC-04，设计 §8；REQ-2026-1526 返修新增 validate-report/scenes）。
 * 门禁纪律与需求域一致（REQ-2026-1489 落点）：全局 Bearer 钩子自动覆盖（无新白名单）；
 * 先定位需求（404 优先于 403，不泄露跨项目存在性）再项目门禁：
 * - 查询/截图字节/上传前校验 → viewer；采集请求/重采/场景补建/判定签署 → developer（浏览者 403，设计 §10.1）。
 * 包络：成功 {ok:true,…}、失败 {ok:false,detail}；ZodError→400 / AuthError→401 / AdapterError→422 /
 * 角色不足 403（requireProjectRole statusCode 透传先例）/ 其余 500（全局 handler，index.ts 零改动）。
 * 硬边界（D5）：本域端点不创建/触发任何开发任务、不写需求状态、不推进队列。
 */

const idOrCodeParam = z.object({ idOrCode: z.string().min(1) });
const batchIdParam = z.object({ batchId: z.coerce.number().int().positive() });
const shotKeyParam = z.object({ sceneKey: z.string().min(1).max(32) });

/** 采集请求/重采（设计 §8.3）：期望提交号可空=不指定；备注 ≤500；
 *  taskId 可选（REQ-2026-1526 §4.6/§6.3：指定返修团队任务，服务层校验属于项目绑定团队） */
const captureRequestBody = z.object({
  expectedCommitSha: z.string().regex(/^[0-9a-f]{40}$/, '期望提交号须为 40 位小写十六进制').optional(),
  note: z.string().max(500, '备注不能超过 500 字符').default(''),
  taskId: z.string().min(1).max(64).optional(),
});

/** 上传前校验（REQ-2026-1526 §6.1）：capture 为待校验对象（契约校验在共享纯函数内做，
 *  body 层不重复 captureReportSchema，避免双重 400）；batchNo 可选指定批次上下文 */
const validateReportBody = z.object({
  capture: z.record(z.unknown()),
  batchNo: z.number().int().positive().optional(),
});

/** 场景补建（REQ-2026-1526 §6.2）：复用既有场景契约（含新白名单）；空数组=墓碑清除 */
const supplementScenesBody = z.object({ scenes: visualScenesBody });

/** 场景语义校验错误 → 400 结构化（与 routes/requirements.ts visualSceneInvalidReply 同形态） */
function visualSceneInvalidReply(e: VisualSceneInvalidError) {
  return {
    ok: false as const,
    detail: e.message,
    error: { code: e.code, sceneKey: e.sceneKey, reason: e.message },
  };
}

/** 人工判定（设计 §8.4）：需修改必填原因（zod 400 兜底 + 服务层复核） */
const judgmentBody = z.object({
  sceneKey: z.string().min(1).max(32),
  verdict: z.enum(['pass', 'needs_change']),
  reason: z.string().trim().max(1000, '原因不能超过 1000 字符').optional(),
}).refine(v => v.verdict !== 'needs_change' || (v.reason !== undefined && v.reason.length >= 1),
  { message: '「需修改」必须填写原因' });

export default async function visualAcceptanceRoutes(app: FastifyInstance): Promise<void> {
  /** 视觉验收全量查询（viewer 级；无场景/墓碑 → visualAcceptance:null，详情面板不渲染） */
  app.get('/api/requirements/:idOrCode/visual-acceptance', async (req, reply) => {
    const { idOrCode } = idOrCodeParam.parse(req.params);
    const row = await findRequirement(idOrCode);
    if (!row) return reply.code(404).send({ ok: false, detail: `需求 ${idOrCode} 不存在` });
    const user = requestUser(req);
    await requireProjectRole(user, Number(row.project_id), 'viewer');
    return { ok: true, visualAcceptance: await getVisualAcceptance(Number(row.id), Number(row.project_id), user) };
  });

  /** 请求采集/重采（developer 级；只登记批次+通知，绝不创建开发任务，设计 §8.3/§10.4） */
  app.post('/api/requirements/:idOrCode/visual-acceptance/capture-requests', async (req, reply) => {
    const { idOrCode } = idOrCodeParam.parse(req.params);
    const body = captureRequestBody.parse(req.body ?? {});
    const row = await findRequirement(idOrCode);
    if (!row) return reply.code(404).send({ ok: false, detail: `需求 ${idOrCode} 不存在` });
    const user = requestUser(req);
    await requireProjectRole(user, Number(row.project_id), 'developer');
    const out = await requestVisualCapture(Number(row.id), Number(row.project_id), user, body);
    reply.code(201);
    return { ok: true, ...out };
  });

  /** 上传前校验（REQ-2026-1526 §4.3/§6.1，viewer 级只读）：与入库共用 checkCaptureReport 纯函数；
   *  valid=false 仍是 200（校验结论非请求错误），errors[{field,reason,fix}] 即修复入口；
   *  零 DB 写、零上游字节读取、不创建批次/任务、不推进队列（D5） */
  app.post('/api/requirements/:idOrCode/visual-acceptance/validate-report', async (req, reply) => {
    const { idOrCode } = idOrCodeParam.parse(req.params);
    const body = validateReportBody.parse(req.body ?? {});
    const row = await findRequirement(idOrCode);
    if (!row) return reply.code(404).send({ ok: false, detail: `需求 ${idOrCode} 不存在` });
    await requireProjectRole(requestUser(req), Number(row.project_id), 'viewer');
    const out = await validateVisualReport(Number(row.id), body);
    return { ok: true, ...out };
  });

  /** 场景补建（REQ-2026-1526 §4.5/§6.2，developer 级）：done 需求亦可补建（REQ-2026-1740 online 并入 done；视觉结论独立于
   *  业务状态，不走 requirementEditLock 状态白名单）；仅活跃队列拦截；冻结新 plan 版本不覆盖历史；
   *  不写需求业务字段、不创建批次/开发任务、不推进队列（D5） */
  app.post('/api/requirements/:idOrCode/visual-acceptance/scenes', async (req, reply) => {
    const { idOrCode } = idOrCodeParam.parse(req.params);
    const body = supplementScenesBody.parse(req.body ?? {});
    const row = await findRequirement(idOrCode);
    if (!row) return reply.code(404).send({ ok: false, detail: `需求 ${idOrCode} 不存在` });
    const user = requestUser(req);
    await requireProjectRole(user, Number(row.project_id), 'developer');
    try {
      const plan = await supplementVisualScenes(Number(row.id), Number(row.project_id), user, body.scenes);
      return { ok: true, plan };
    } catch (e) {
      if (e instanceof VisualSceneInvalidError) return reply.code(400).send(visualSceneInvalidReply(e));
      throw e;
    }
  });

  /** 人工判定签署（developer 级 = 有验收权限成员；浏览者 403，设计 §10.1） */
  app.post('/api/requirements/:idOrCode/visual-acceptance/batches/:batchId/judgments', async (req, reply) => {
    const { idOrCode } = idOrCodeParam.parse(req.params);
    const { batchId } = batchIdParam.parse(req.params);
    const body = judgmentBody.parse(req.body ?? {});
    const row = await findRequirement(idOrCode);
    if (!row) return reply.code(404).send({ ok: false, detail: `需求 ${idOrCode} 不存在` });
    const user = requestUser(req);
    await requireProjectRole(user, Number(row.project_id), 'developer');
    const out = await judgeVisualScene(Number(row.id), batchId, user, body);
    return { ok: true, ...out };
  });

  /** 实现图字节（viewer 级；二进制包络例外先例 = design-assets content / task-comparison image）：
   *  nosniff + private,no-store + inline（仅已校验 PNG）；跨需求/无行 404 不泄露存在性；无字节 422 */
  app.get('/api/requirements/:idOrCode/visual-acceptance/batches/:batchId/shots/:sceneKey/content', { compress: false }, async (req, reply) => { // REQ-2026-1721（D）：截图字节 opt-out 压缩
    const { idOrCode } = idOrCodeParam.parse(req.params);
    const { batchId } = batchIdParam.parse(req.params);
    const { sceneKey } = shotKeyParam.parse(req.params);
    const row = await findRequirement(idOrCode);
    if (!row) return reply.code(404).send({ ok: false, detail: `需求 ${idOrCode} 不存在` });
    await requireProjectRole(requestUser(req), Number(row.project_id), 'viewer');
    const out = await getVisualShotContent(Number(row.id), batchId, sceneKey);
    return reply
      .type(out.mime)
      .header('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(out.fileName)}`)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Cache-Control', 'private, no-store')
      .send(out.bytes);
  });
}