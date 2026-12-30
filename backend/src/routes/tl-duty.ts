// REQ-2026-1774（产线观测 E05）：TL 职责基线与行为差异识别路由（设计 §6，E00 观测页新 Tab 所需 API）。
// 全局 Bearer 鉴权（不进 PUBLIC_API 白名单）+ 项目隔离（1489 同口径：404 → 403 → 业务 422）；
// 错误包络走全局 handler：ZodError→400 / AuthError→401 / AdapterError→422 / Fastify 4xx 透传。
// 需求端点不接受 ?instance=（绑定权威，1558 同口径）；基线写 manager 级、归集/分类/标注 developer 级、读 viewer 级。
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requestUser, requireProjectRole } from '../auth-context';
import { findRequirement } from '../services/requirement-service';
import { assertRequirementTeamTaskOwned } from '../services/requirement-team-service';
import { annotateAudit } from '../services/audit-service';
import {
  DUTY_CATEGORIES, TL_DUTY_RULE_VERSION, DUTY_LABELS,
  getLatestBaseline, listBaselineVersions, createBaselineVersion,
} from '../services/tl-duty-baseline-service';
import {
  aggregateTlDuty, getTlDutyAnalysis, getHintById, annotateHint, HINT_ANNOTATIONS,
} from '../services/tl-duty-behavior-service';
import { startSemanticClassification } from '../services/tl-duty-semantic-service';
import { query } from '../db/pool';

const projectIdParam = z.object({ id: z.coerce.number().int().positive() });
const idOrCodeParam = z.object({ idOrCode: z.string().min(1).max(64) });
const teamIdQuery = z.object({ teamId: z.string().trim().min(1).max(128) });
const taskIdQuery = z.object({ taskId: z.string().trim().min(1).max(64).optional() });

const dutyEntrySchema = z.object({
  category: z.enum(DUTY_CATEGORIES),
  enabled: z.boolean(),
  note: z.string().max(500).nullish(),
});
const baselineBody = z.object({
  teamId: z.string().trim().min(1).max(128),
  duties: z.array(dutyEntrySchema).length(DUTY_CATEGORIES.length),
  note: z.string().max(1000).nullish(),
}).superRefine((v, ctx) => {
  const seen = new Set<string>();
  for (const d of v.duties) {
    if (seen.has(d.category)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `职责类别重复：${d.category}` });
    seen.add(d.category);
    if (d.category === 'unknown' && d.enabled !== false) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: '「未知」不是应然职责，enabled 必须为 false' });
    }
  }
});

const aggregateBody = z.object({ taskId: z.string().trim().min(1).max(64).nullish() });
const classifyBody = z.object({
  taskId: z.string().trim().min(1).max(64).nullish(),
  eventIds: z.array(z.string().min(1).max(64)).max(200).optional(),
});
const annotationBody = z.object({
  annotation: z.enum(HINT_ANNOTATIONS).nullable(),
});
const hintIdParam = z.object({ hintId: z.coerce.number().int().positive() });

/** 需求定位 + 门禁（1489：404 优先 → requireProjectRole → 业务） */
type LocatedRequirement =
  | { error: { code: number; detail: string }; row?: undefined }
  | { error?: undefined; row: NonNullable<Awaited<ReturnType<typeof findRequirement>>> };
async function locateRequirement(req: FastifyRequest, idOrCode: string, level: 'viewer' | 'developer' | 'manager'): Promise<LocatedRequirement> {
  const row = await findRequirement(idOrCode);
  if (!row) return { error: { code: 404, detail: `需求 ${idOrCode} 不存在` } };
  await requireProjectRole(requestUser(req), Number(row.project_id), level);
  return { row };
}

export default async function tlDutyRoutes(app: FastifyInstance): Promise<void> {
  /* ---------------- 基线（项目 × 团队版本维护） ---------------- */

  // 读最新基线 + 八类模板（viewer；无基线 baseline=null，前端只展示行为）
  app.get('/api/projects/:id/tl-duty-baseline', async req => {
    const user = requestUser(req);
    const { id } = projectIdParam.parse(req.params);
    const { teamId } = teamIdQuery.parse(req.query ?? {});
    await requireProjectRole(user, id, 'viewer');
    const baseline = await getLatestBaseline(id, teamId);
    return {
      ok: true, projectId: id, teamId, ruleVersion: TL_DUTY_RULE_VERSION,
      categories: DUTY_CATEGORIES.map(c => ({ category: c, label: DUTY_LABELS[c] })),
      baseline,
    };
  });

  // 版本历史（viewer，version 降序）
  app.get('/api/projects/:id/tl-duty-baseline/versions', async req => {
    const user = requestUser(req);
    const { id } = projectIdParam.parse(req.params);
    const { teamId } = teamIdQuery.parse(req.query ?? {});
    await requireProjectRole(user, id, 'viewer');
    return { ok: true, projectId: id, teamId, versions: await listBaselineVersions(id, teamId) };
  });

  // 新建基线版本（manager；审计只留键名与版本元数据）
  app.put('/api/projects/:id/tl-duty-baseline', async req => {
    const user = requestUser(req);
    const { id } = projectIdParam.parse(req.params);
    await requireProjectRole(user, id, 'manager');
    const body = baselineBody.parse(req.body ?? {});
    const baseline = await createBaselineVersion(id, body.teamId, body.duties, body.note ?? null, user.username);
    annotateAudit(req, {
      action: 'project.update', resourceType: 'project', resourceId: String(id), projectId: id,
      detail: { changedKeys: ['tlDutyBaseline'], teamId: body.teamId, version: baseline.version, ruleVersion: baseline.ruleVersion },
    });
    return { ok: true, projectId: id, baseline };
  });

  /* ---------------- 需求级：分析读取 / 归集 / 语义分类 ---------------- */

  // 分析读取（viewer；纯 DB 读，零上游调用）
  app.get('/api/requirements/:idOrCode/tl-duty-analysis', async (req, reply) => {
    const { idOrCode } = idOrCodeParam.parse(req.params);
    const { taskId } = taskIdQuery.parse(req.query ?? {});
    const r = await locateRequirement(req, idOrCode, 'viewer');
    if (r.error) return reply.code(r.error.code).send({ ok: false, detail: r.error.detail });
    const row = r.row;
    const out = await getTlDutyAnalysis({
      projectId: Number(row.project_id), requirementId: Number(row.id),
      activeTeamTaskId: row.team_task_id, taskId: taskId ?? null,
    });
    return { ok: true, ...out };
  });

  // 归集（developer；幂等；单执行失败 422，全量逐执行 best-effort）
  app.post('/api/requirements/:idOrCode/tl-duty-aggregate', async (req, reply) => {
    const user = requestUser(req);
    const { idOrCode } = idOrCodeParam.parse(req.params);
    const body = aggregateBody.parse(req.body ?? {});
    const r = await locateRequirement(req, idOrCode, 'developer');
    if (r.error) return reply.code(r.error.code).send({ ok: false, detail: r.error.detail });
    const row = r.row;
    const out = await aggregateTlDuty({
      projectId: Number(row.project_id), requirementId: Number(row.id),
      activeTeamTaskId: row.team_task_id, taskId: body.taskId ?? null,
    });
    annotateAudit(req, {
      action: 'requirement.update', resourceType: 'requirement', resourceId: String(row.id), projectId: Number(row.project_id),
      detail: { changedKeys: ['tlDutyAggregate'], taskId: body.taskId ?? null, executions: out.executions.length, errors: out.errors.length },
    });
    return { ok: true, ...out };
  });

  // 按需异步语义分类（developer；只写 semantic_* 列，失败不损确定性数据）
  app.post('/api/requirements/:idOrCode/tl-duty-classify', async (req, reply) => {
    const { idOrCode } = idOrCodeParam.parse(req.params);
    const body = classifyBody.parse(req.body ?? {});
    const r = await locateRequirement(req, idOrCode, 'developer');
    if (r.error) return reply.code(r.error.code).send({ ok: false, detail: r.error.detail });
    const row = r.row;
    // 执行行集合：?taskId 指定单执行（ULID 守卫 + 归属校验，aggregate 同口径）；缺省全部 team 执行
    if (body.taskId) {
      await assertRequirementTeamTaskOwned(
        Number(row.id), row.team_task_id, body.taskId, '任务不属于该需求，不能对其做语义分类');
    }
    const rows = await query<{ id: number; task_id: string }>(
      "SELECT id, task_id FROM requirement_execution WHERE requirement_id = $1 AND channel = 'team' ORDER BY id ASC",
      [Number(row.id)]);
    const executionIds = body.taskId ? rows.filter(x => x.task_id === body.taskId).map(x => Number(x.id)) : rows.map(x => Number(x.id));
    if (body.taskId && executionIds.length === 0) {
      return reply.code(422).send({ ok: false, detail: '该任务暂无执行记录，无法做语义分类' });
    }
    const out = await startSemanticClassification({
      projectId: Number(row.project_id), requirementId: Number(row.id), executionIds, eventIds: body.eventIds,
    });
    return { ok: true, ...out };
  });

  /* ---------------- 提示标注（合理兜底/职责偏离/误判） ---------------- */

  app.patch('/api/tl-duty-hints/:hintId', async (req, reply) => {
    const user = requestUser(req);
    const { hintId } = hintIdParam.parse(req.params);
    const body = annotationBody.parse(req.body ?? {});
    const hint = await getHintById(hintId);
    if (!hint) return reply.code(404).send({ ok: false, detail: `提示 ${hintId} 不存在` });
    await requireProjectRole(user, Number(hint.project_id), 'developer');
    const out = await annotateHint(hintId, body.annotation, user.username);
    annotateAudit(req, {
      action: 'requirement.update', resourceType: 'requirement', resourceId: String(hint.requirement_id), projectId: Number(hint.project_id),
      detail: { changedKeys: ['tlDutyHintAnnotation'], hintId, annotation: body.annotation },
    });
    return { ok: true, hint: out };
  });
}