// REQ-2026-1778（产线观测 E09）：配置与行为证据优化建议路由（设计 §2，E00 观测页建议清单所需 API）。
// 全局 Bearer 鉴权（不进 PUBLIC_API 白名单）+ 项目隔离（1489 同口径：404 → 403 → 业务 422）；
// 错误包络走全局 handler：ZodError→400 / AuthError→401 / AdapterError→422 / Fastify 4xx 透传。
// 读 viewer / 生成与人工决定 developer；人工决定 PATCH 写法复用 E05 tl-duty-hints（先查行→项目门禁→更新→审计）。
// 全程只读上游：零配置写、零 dispatchAgentTask（AC5）；人工确认/驳回仅落库建议表 + audit_log（1764 范式）。
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requestUser, requireProjectRole } from '../auth-context';
import { findRequirement } from '../services/requirement-service';
import { assertRequirementTeamTaskOwned } from '../services/requirement-team-service';
import { annotateAudit } from '../services/audit-service';
import {
  SUGGESTION_STATES, MANUAL_DECISIONS, SUGGESTION_NOTES, SUGGESTION_RULE_VERSION,
  listSuggestions, generateSuggestions, getSuggestionById, decideSuggestion,
} from '../services/optimization-suggestion-service';

const idOrCodeParam = z.object({ idOrCode: z.string().min(1).max(64) });
const listQuery = z.object({
  taskId: z.string().trim().min(1).max(64).optional(),
  state: z.enum(SUGGESTION_STATES).optional(),
  decision: z.enum(['confirmed', 'rejected', 'pending']).optional(),
});
const generateBody = z.object({ taskId: z.string().trim().min(1).max(64).nullish() });
const suggestionIdParam = z.object({ suggestionId: z.coerce.number().int().positive() });
const decisionBody = z.object({
  decision: z.enum(MANUAL_DECISIONS).nullable(),
  note: z.string().max(500).nullish(),
});

/** 需求定位 + 门禁（1489/E05：404 优先 → requireProjectRole → 业务） */
type LocatedRequirement =
  | { error: { code: number; detail: string }; row?: undefined }
  | { error?: undefined; row: NonNullable<Awaited<ReturnType<typeof findRequirement>>> };
async function locateRequirement(req: FastifyRequest, idOrCode: string, level: 'viewer' | 'developer'): Promise<LocatedRequirement> {
  const row = await findRequirement(idOrCode);
  if (!row) return { error: { code: 404, detail: `需求 ${idOrCode} 不存在` } };
  await requireProjectRole(requestUser(req), Number(row.project_id), level);
  return { row };
}

export default async function optimizationSuggestionRoutes(app: FastifyInstance): Promise<void> {
  // 建议清单（viewer；纯 DB 读，零上游调用）；跨项目/越权经项目门禁返回无数据
  app.get('/api/requirements/:idOrCode/optimization-suggestions', async (req, reply) => {
    const { idOrCode } = idOrCodeParam.parse(req.params);
    const filters = listQuery.parse(req.query ?? {});
    const r = await locateRequirement(req, idOrCode, 'viewer');
    if (r.error) return reply.code(r.error.code).send({ ok: false, detail: r.error.detail });
    const row = r.row;
    const items = await listSuggestions(Number(row.project_id), Number(row.id), filters);
    const summary = {
      total: items.length,
      configured: items.filter(i => i.state === 'configured').length,
      loaded: items.filter(i => i.state === 'loaded').length,
      invoked: items.filter(i => i.state === 'invoked').length,
      confirmed: items.filter(i => i.manualDecision === 'confirmed').length,
      rejected: items.filter(i => i.manualDecision === 'rejected').length,
      pending: items.filter(i => i.manualDecision == null).length,
      stale: items.filter(i => i.stale).length,
    };
    return {
      ok: true, requirementId: Number(row.id), requirementCode: row.code,
      ruleVersion: SUGGESTION_RULE_VERSION, items, summary, notes: SUGGESTION_NOTES,
    };
  });

  // 生成/刷新（developer；幂等；manual_* 粘性 refresh 不覆盖；上游只读 best-effort）
  app.post('/api/requirements/:idOrCode/optimization-suggestions/generate', async (req, reply) => {
    const user = requestUser(req);
    const { idOrCode } = idOrCodeParam.parse(req.params);
    const body = generateBody.parse(req.body ?? {});
    const r = await locateRequirement(req, idOrCode, 'developer');
    if (r.error) return reply.code(r.error.code).send({ ok: false, detail: r.error.detail });
    const row = r.row;
    if (body.taskId) {
      await assertRequirementTeamTaskOwned(
        Number(row.id), row.team_task_id, body.taskId, '任务不属于该需求，不能对其生成优化建议');
    }
    const out = await generateSuggestions({
      projectId: Number(row.project_id), requirementId: Number(row.id),
      requirementCode: row.code, taskId: body.taskId ?? null,
    });
    annotateAudit(req, {
      action: 'requirement.update', resourceType: 'requirement', resourceId: String(row.id), projectId: Number(row.project_id),
      detail: {
        changedKeys: ['optimizationSuggestions'], taskId: body.taskId ?? null,
        created: out.created, updated: out.updated, unchanged: out.unchanged, staleMarked: out.staleMarked,
        errors: out.errors.length,
      },
    });
    return { ok: true, ...out, notes: SUGGESTION_NOTES };
  });

  // 人工确认/驳回（developer；E05 tl-duty-hints PATCH 同写法：查行→404→行项目门禁→粘性更新→审计）
  app.patch('/api/optimization-suggestions/:suggestionId', async (req, reply) => {
    const user = requestUser(req);
    const { suggestionId } = suggestionIdParam.parse(req.params);
    const body = decisionBody.parse(req.body ?? {});
    const existing = await getSuggestionById(suggestionId);
    if (!existing) return reply.code(404).send({ ok: false, detail: `建议 ${suggestionId} 不存在` });
    await requireProjectRole(user, existing.projectId, 'developer');
    const out = await decideSuggestion(suggestionId, body.decision, body.note ?? null, user.username);
    if (!out) return reply.code(404).send({ ok: false, detail: `建议 ${suggestionId} 不存在` });
    annotateAudit(req, {
      action: 'requirement.update', resourceType: 'requirement', resourceId: String(out.requirementId),
      projectId: existing.projectId,
      detail: { changedKeys: ['optimizationSuggestionDecision'], suggestionId, decision: body.decision },
    });
    return { ok: true, suggestion: out };
  });
}