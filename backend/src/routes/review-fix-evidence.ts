import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requestUser, requireProjectRole } from '../auth-context';
import { getProject } from '../services/project-service';
import { annotateAudit } from '../services/audit-service';
import {
  normalizeReviewFixWindow, resolveRequirementRef,
  recordOpinion, reportDefect, linkFix,
  listDefects, getDefectDetail, getReviewFixStats,
  type DefectState,
} from '../services/review-fix-evidence-service';

/**
 * REQ-2026-1777（产线观测 E08）：评审-修复证据链端点（additive 独立插件，枢纽路由零改动）。
 * 设计契约 = docs/design/2026-12-28-req-2026-1777-e08-review-fix-evidence.md §4。
 * - 门禁沿用 1489/1727 分级：读 viewer / 记录写 developer；404 优先于 403（E01/E02 先例）；
 * - 项目隔离（AC5）：项目级端点以路径 :id 为唯一项目边界；跨项目缺陷直链 404（不泄露存在性）；
 * - 聚合查询只读事实表 + E04 完成需求样本（请求路径零上游实时调用）；
 * - 写请求经全局审计钩子 + annotateAudit 语义标注（1764 口径）。
 */

/** 窗口统一校验（tokenOverviewRange 同语义：先归一再校验；起>止 / 跨度>366 天 → 400） */
const windowRange = z.object({
  since: z.string().datetime({ offset: true }),
  until: z.string().datetime({ offset: true }),
}).refine(r => Date.parse(r.since) <= Date.parse(r.until), 'since 不能晚于 until')
  .refine(r => Date.parse(r.until) - Date.parse(r.since) <= 366 * 86400000, '时间范围不能超过 366 天');

const SHA_BODY = z.string().regex(/^[0-9a-fA-F]{7,64}$/, '提交 SHA 须为 7..64 位十六进制');

export default async function reviewFixEvidenceRoutes(app: FastifyInstance): Promise<void> {
  const pidParam = z.object({ id: z.coerce.number().int().positive() });
  const defectParam = z.object({ id: z.coerce.number().int().positive(), defectId: z.coerce.number().int().positive() });

  async function projectExists(id: number): Promise<boolean> {
    return await getProject(id).then(() => true).catch(() => false);
  }

  /* ---------------- 读面（viewer） ---------------- */

  // 聚合查询：按需求类型的评审投入/独立发现/采纳修复/返修次数/首次通过（E02/E04 口径同源标注）
  const statsQuery = z.object({
    since: z.string().datetime({ offset: true }).optional(),
    until: z.string().datetime({ offset: true }).optional(),
  });
  app.get('/api/projects/:id/review-fix-evidence/stats', async (req, reply) => {
    const { id } = pidParam.parse(req.params);
    const q = statsQuery.parse(req.query ?? {});
    if (!(await projectExists(id))) return reply.code(404).send({ ok: false, detail: '项目不存在' });
    await requireProjectRole(requestUser(req), id, 'viewer');
    const { since, until } = normalizeReviewFixWindow(q, new Date());
    windowRange.parse({ since: since.toISOString(), until: until.toISOString() });
    return await getReviewFixStats(id, since, until);
  });

  // 缺陷去重列表：一缺陷一行（首报+后续验证记录均可查看）；state 派生状态过滤；
  // reqType 按需求类型过滤（candidate 集成 additive）；分页；unknown 单列供数
  const defectsQuery = z.object({
    requirementCode: z.string().trim().min(1).max(32).optional(),
    reqType: z.string().trim().min(1).max(64).optional(),
    state: z.enum(['open', 'fixing', 'rework', 'verified']).optional(),
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(20),
  });
  app.get('/api/projects/:id/review-fix-evidence/defects', async (req, reply) => {
    const { id } = pidParam.parse(req.params);
    const q = defectsQuery.parse(req.query ?? {});
    if (!(await projectExists(id))) return reply.code(404).send({ ok: false, detail: '项目不存在' });
    await requireProjectRole(requestUser(req), id, 'viewer');
    let requirementId: number | null = null;
    if (q.requirementCode) {
      const ref = await resolveRequirementRef(id, q.requirementCode);
      if (!ref) return reply.code(404).send({ ok: false, detail: `需求 ${q.requirementCode} 不存在` });
      requirementId = ref.id;
    }
    const r = await listDefects(id, { requirementId, reqType: q.reqType ?? null, state: (q.state as DefectState | undefined) ?? null, page: q.page, pageSize: q.pageSize });
    return { ok: true, ...r };
  });

  // 缺陷详情：AC2 三项证据（评审意见/修复提交/复验结果）；跨项目 404
  app.get('/api/projects/:id/review-fix-evidence/defects/:defectId', async (req, reply) => {
    const { id, defectId } = defectParam.parse(req.params);
    if (!(await projectExists(id))) return reply.code(404).send({ ok: false, detail: '项目不存在' });
    await requireProjectRole(requestUser(req), id, 'viewer');
    const dto = await getDefectDetail(id, defectId);
    if (!dto) return reply.code(404).send({ ok: false, detail: `缺陷 ${defectId} 不存在` });
    return { ok: true, ...dto };
  });

  /* ---------------- 记录面（developer + 审计） ---------------- */

  // 评审意见登记（幂等：同 source+sourceKey 重放返回已存行）
  const opinionBody = z.object({
    source: z.enum(['mr-review', 'agent-review', 'manual']),
    sourceKey: z.string().trim().min(1).max(200),
    requirementCode: z.string().trim().min(1).max(32).optional(),
    repoId: z.coerce.number().int().positive().optional(),
    mrLocalId: z.coerce.number().int().positive().optional(),
    opinion: z.enum(['PASS', 'NOT_PASS', 'COMMENT']),
    comment: z.string().max(20000).optional(),
    reviewerRole: z.string().trim().max(64).optional(),
    reviewerId: z.string().trim().max(128).optional(),
    reviewerName: z.string().trim().max(128).optional(),
    opinionAt: z.string().datetime({ offset: true }).optional(),
  });
  app.post('/api/projects/:id/review-fix-evidence/opinions', async (req, reply) => {
    const user = requestUser(req);
    const { id } = pidParam.parse(req.params);
    const body = opinionBody.parse(req.body ?? {});
    if (!(await projectExists(id))) return reply.code(404).send({ ok: false, detail: '项目不存在' });
    await requireProjectRole(user, id, 'developer');
    let requirementId: number | null = null;
    if (body.requirementCode) {
      const ref = await resolveRequirementRef(id, body.requirementCode);
      if (!ref) return reply.code(404).send({ ok: false, detail: `需求 ${body.requirementCode} 不存在` });
      requirementId = ref.id;
    }
    annotateAudit(req, {
      action: 'review_fix_evidence.opinion', resourceType: 'project', resourceId: String(id),
      projectId: id, detail: { source: body.source, sourceKey: body.sourceKey, opinion: body.opinion, requirementCode: body.requirementCode ?? null },
    });
    const r = await recordOpinion(id, {
      source: body.source, sourceKey: body.sourceKey, requirementId,
      repoId: body.repoId ?? null, mrLocalId: body.mrLocalId ?? null,
      opinion: body.opinion, comment: body.comment ?? '',
      reviewerRole: body.reviewerRole ?? null, reviewerId: body.reviewerId ?? null, reviewerName: body.reviewerName ?? null,
      opinionAt: body.opinionAt ?? null,
    });
    return { ok: true, ...r };
  });

  // 缺陷报告登记（去重：同一缺陷多人报告只计一次并保留首报；同 sourceKey 幂等）
  const defectBody = z.object({
    defectKey: z.string().trim().min(1).max(200),
    title: z.string().trim().min(1).max(300),
    detail: z.string().max(20000).optional(),
    severity: z.string().trim().max(16).optional(),
    requirementCode: z.string().trim().min(1).max(32).optional(),
    reporterRole: z.string().trim().max(64).optional(),
    reporterId: z.string().trim().max(128).optional(),
    reporterName: z.string().trim().max(128).optional(),
    opinionId: z.coerce.number().int().positive().optional(),
    note: z.string().max(2000).optional(),
    kind: z.enum(['report', 'reverify']).default('report'),
    reportedAt: z.string().datetime({ offset: true }).optional(),
    sourceKey: z.string().trim().min(1).max(200),
  });
  app.post('/api/projects/:id/review-fix-evidence/defects', async (req, reply) => {
    const user = requestUser(req);
    const { id } = pidParam.parse(req.params);
    const body = defectBody.parse(req.body ?? {});
    if (!(await projectExists(id))) return reply.code(404).send({ ok: false, detail: '项目不存在' });
    await requireProjectRole(user, id, 'developer');
    let requirementId: number | null = null;
    if (body.requirementCode) {
      const ref = await resolveRequirementRef(id, body.requirementCode);
      if (!ref) return reply.code(404).send({ ok: false, detail: `需求 ${body.requirementCode} 不存在` });
      requirementId = ref.id;
    }
    annotateAudit(req, {
      action: 'review_fix_evidence.defect_report', resourceType: 'project', resourceId: String(id),
      projectId: id, detail: { defectKey: body.defectKey, kind: body.kind, requirementCode: body.requirementCode ?? null },
    });
    const r = await reportDefect(id, {
      defectKey: body.defectKey, title: body.title, detail: body.detail ?? '',
      severity: body.severity ?? null, requirementId,
      reporterRole: body.reporterRole ?? null, reporterId: body.reporterId ?? null, reporterName: body.reporterName ?? null,
      opinionId: body.opinionId ?? null, note: body.note ?? '', kind: body.kind,
      reportedAt: body.reportedAt ?? null, sourceKey: body.sourceKey,
    });
    return { ok: true, ...r };
  });

  // 修复关联登记（意见↔缺陷↔提交↔复验；commit/reverify 可分次登记，COALESCE 合并；返修 fixSeq 递增）
  const fixBody = z.object({
    fixSeq: z.coerce.number().int().min(1).default(1),
    opinionId: z.coerce.number().int().positive().optional(),
    commitSha: SHA_BODY.optional(),
    repoId: z.coerce.number().int().positive().optional(),
    mrLocalId: z.coerce.number().int().positive().optional(),
    commitRef: z.string().trim().max(300).optional(),
    commitAt: z.string().datetime({ offset: true }).optional(),
    reverifyKind: z.string().trim().max(32).optional(),
    reverifyRef: z.string().trim().min(1).max(300).optional(),
    reverifyVerdict: z.enum(['pass', 'fail', 'blocked', 'unknown']).optional(),
    reverifyAt: z.string().datetime({ offset: true }).optional(),
    reverifyCommitSha: SHA_BODY.optional(),
  });
  app.post('/api/projects/:id/review-fix-evidence/defects/:defectId/fixes', async (req, reply) => {
    const user = requestUser(req);
    const { id, defectId } = defectParam.parse(req.params);
    const body = fixBody.parse(req.body ?? {});
    if (!(await projectExists(id))) return reply.code(404).send({ ok: false, detail: '项目不存在' });
    await requireProjectRole(user, id, 'developer');
    annotateAudit(req, {
      action: 'review_fix_evidence.fix_link', resourceType: 'project', resourceId: String(id),
      projectId: id, detail: { defectId, fixSeq: body.fixSeq, hasCommit: !!body.commitSha, hasReverify: !!body.reverifyRef },
    });
    const r = await linkFix(id, defectId, {
      fixSeq: body.fixSeq, opinionId: body.opinionId ?? null,
      commitSha: body.commitSha ?? null, repoId: body.repoId ?? null, mrLocalId: body.mrLocalId ?? null,
      commitRef: body.commitRef ?? null, commitAt: body.commitAt ?? null,
      reverifyKind: body.reverifyKind ?? null, reverifyRef: body.reverifyRef ?? null,
      reverifyVerdict: body.reverifyVerdict ?? null, reverifyAt: body.reverifyAt ?? null,
      reverifyCommitSha: body.reverifyCommitSha ?? null,
    });
    if (!r) return reply.code(404).send({ ok: false, detail: `缺陷 ${defectId} 不存在` });
    return { ok: true, ...r };
  });
}