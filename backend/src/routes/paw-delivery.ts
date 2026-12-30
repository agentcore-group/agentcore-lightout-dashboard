import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { requestUser, requireAdmin } from '../auth-context';
import { AdapterError } from '../domain/ports';
import {
  PAW_DELIVERY_MODEL_VERSION, PawDeliveryError,
  getPawDeliveryConfig, setPawDeliveryConfig, getPawDeliveryStatus,
  registerPawReview, resolveTaskBinding, resolvePawRouting,
  verifyPawDelivery, reconcilePawTrigger, registerQaEvidence, listPawDeliveryRecords,
} from '../services/paw-delivery-verify-service';

/**
 * REQ-2026-1780 v2：项目1 Paw 并行发布真实交付核验端点（设计 §2-§6）。
 * 读：任意登录用户（状态/历史快照/版本回读）；写：仅 admin（开关/评审登记/核验/对账/QA 证据）。
 * 核验与对账仅 Paw 启用路径生效（开关+受信团队绑定）；未启用 → paw_disabled（FE 404 即隐藏口径）。
 * 业务全部在 paw-delivery-verify-service；错误透出 code/stage/triggered（脱敏由服务层保证）。
 * 1768 统一发布入口与 HEAD 检查零改动（v2 方向 d 保留）。
 */

const idParam = z.object({ id: z.coerce.number().int().positive() });
const envEnum = z.enum(['integration', 'verification']);
const configBody = z.object({ enabled: z.boolean(), teamId: z.string().max(64) }).strict();
const reviewBody = z.object({
  requirementId: z.number().int().positive().safe(),
  task: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
  repoId: z.string().regex(/^[a-z]+-[0-9]{1,19}$/),
  candidateSha: z.string().regex(/^[a-f0-9]{40}$/),
  mrLocalId: z.number().int().positive().safe(),
  reviewRef: z.string().min(1).max(256),
  reviewedBy: z.string().min(1).max(64),
}).strict();
const verifyBody = z.object({
  task: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
  env: envEnum,
  runId: z.number().int().positive().safe().optional(),
  requestedSha: z.string().regex(/^[a-f0-9]{40}$/).optional(),
  qaEvidenceRef: z.string().min(1).max(256).optional(),
  qaVerdict: z.enum(['pass', 'fail', 'blocked', 'unknown']).optional(),
  digest: z.string().regex(/^sha256:[0-9a-f]{64}$/).optional(),
}).strict();
const reconcileBody = z.object({
  task: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
  env: envEnum,
  runId: z.number().int().positive().safe().optional(),
  sha: z.string().regex(/^[a-f0-9]{40}$/).optional(),
}).strict();
const qaBody = z.object({
  task: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
  env: envEnum,
  qaEvidenceRef: z.string().min(1).max(256),
  qaVerdict: z.enum(['pass', 'fail', 'blocked', 'unknown']),
}).strict();
const recordsQuery = z.object({
  task: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
  env: envEnum.optional(),
});

function pawFail(reply: FastifyReply, e: unknown): boolean {
  if (e instanceof PawDeliveryError) {
    reply.code(e.httpStatus).send({ ok: false, detail: e.code, message: e.message, stage: e.stage, triggered: e.triggered });
    return true;
  }
  return false;
}

/** Paw 启用门禁（核验/对账/QA 证据）：未启用 → 404 paw_disabled（FE 整节隐藏口径）。 */
async function requirePawEnabled(reply: FastifyReply, projectId: number, bindingId: number | string): Promise<boolean> {
  const routing = await resolvePawRouting(projectId, bindingId);
  if (!routing.paw) {
    reply.code(404).send({ ok: false, detail: 'paw_disabled', message: '项目 Paw 交付核验未启用（开关关闭或团队绑定不匹配）' });
    return false;
  }
  return true;
}

export default async function pawDeliveryRoutes(app: FastifyInstance): Promise<void> {
  // 版本回读（只读常量，无敏感数据；MCP2.0 上游模式经 /agent/v1/paw/model 回读 BFF 版本）
  app.get('/agent/v1/paw/model', async () => ({
    ok: true, data: { modelVersion: PAW_DELIVERY_MODEL_VERSION, source: 'bff' },
  }));

  // 只读状态：开关/评审/核验快照 + 版本回读标记（FE 供数）
  app.get('/api/projects/:id/paw-delivery/status', async req => {
    requestUser(req);
    const { id } = idParam.parse(req.params);
    return { ok: true, ...(await getPawDeliveryStatus(id)) };
  });

  // 历史快照（保留重新关联；按任务/环境过滤）
  app.get('/api/projects/:id/paw-delivery/records', async req => {
    requestUser(req);
    const { id } = idParam.parse(req.params);
    const { task, env } = recordsQuery.parse(req.query);
    return { ok: true, records: await listPawDeliveryRecords(id, task, env) };
  });

  // 开关（admin；enabled=false 即一键回退，旧路径零变更）
  app.put('/api/projects/:id/paw-delivery/config', async (req, reply) => {
    const user = requireAdmin(req);
    const { id } = idParam.parse(req.params);
    const body = configBody.parse(req.body ?? {});
    if (body.enabled && !body.teamId.trim()) {
      throw new AdapterError('启用 Paw 交付核验必须配置受信团队 teamId（服务端以团队绑定分流）');
    }
    const saved = await setPawDeliveryConfig(id, { enabled: body.enabled, teamId: body.teamId.trim() }, { userId: user.id, username: user.username, actorKind: 'user' });
    return { ok: true, config: saved };
  });
  app.get('/api/projects/:id/paw-delivery/config', async req => {
    requestUser(req);
    const { id } = idParam.parse(req.params);
    return { ok: true, config: await getPawDeliveryConfig(id) };
  });

  // 独立评审登记（admin；幂等）
  app.post('/api/projects/:id/paw-delivery/reviews', async (req, reply) => {
    const user = requireAdmin(req);
    const { id } = idParam.parse(req.params);
    const body = reviewBody.parse(req.body ?? {});
    try {
      const r = await registerPawReview({
        projectId: id, requirementId: body.requirementId, task: body.task, repoId: body.repoId,
        candidateSha: body.candidateSha, mrLocalId: body.mrLocalId, reviewRef: body.reviewRef, reviewedBy: body.reviewedBy,
        actor: { userId: user.id, username: user.username, actorKind: 'user' },
      });
      return { ok: true, reviewId: Number(r.review.id), replayed: r.replayed };
    } catch (e) {
      if (pawFail(reply, e)) return reply;
      throw e;
    }
  });

  // 按环境关联核验（admin；追加快照，证据不全标待核实）
  app.post('/api/projects/:id/paw-delivery/verify', async (req, reply) => {
    const user = requireAdmin(req);
    const { id } = idParam.parse(req.params);
    const body = verifyBody.parse(req.body ?? {});
    try {
      const binding = await resolveTaskBinding(id, body.task);
      if (!(await requirePawEnabled(reply, id, binding.binding_id))) return reply;
      const r = await verifyPawDelivery({
        binding, projectId: id, task: body.task, env: body.env,
        runId: body.runId, requestedSha: body.requestedSha,
        qaEvidenceRef: body.qaEvidenceRef, qaVerdict: body.qaVerdict, digest: body.digest,
        actor: { userId: user.id, username: user.username, actorKind: 'user' },
      });
      return { ok: true, ...r };
    } catch (e) {
      if (pawFail(reply, e)) return reply;
      throw e;
    }
  });

  // 触发对账（admin；只读零触发，禁止盲重发）
  app.post('/api/projects/:id/paw-delivery/reconcile', async (req, reply) => {
    requireAdmin(req);
    const { id } = idParam.parse(req.params);
    const body = reconcileBody.parse(req.body ?? {});
    try {
      const binding = await resolveTaskBinding(id, body.task);
      if (!(await requirePawEnabled(reply, id, binding.binding_id))) return reply;
      const r = await reconcilePawTrigger(binding, id, body.task, body.env, { runId: body.runId, sha: body.sha });
      return { ok: true, ...r };
    } catch (e) {
      if (pawFail(reply, e)) return reply;
      throw e;
    }
  });

  // QA 证据登记（admin；追加快照补 QA 证据与判定）
  app.post('/api/projects/:id/paw-delivery/qa-evidence', async (req, reply) => {
    const user = requireAdmin(req);
    const { id } = idParam.parse(req.params);
    const body = qaBody.parse(req.body ?? {});
    try {
      const binding = await resolveTaskBinding(id, body.task);
      if (!(await requirePawEnabled(reply, id, binding.binding_id))) return reply;
      const r = await registerQaEvidence({
        binding, projectId: id, task: body.task, env: body.env,
        qaEvidenceRef: body.qaEvidenceRef, qaVerdict: body.qaVerdict,
        actor: { userId: user.id, username: user.username, actorKind: 'user' },
      });
      return { ok: true, ...r };
    } catch (e) {
      if (pawFail(reply, e)) return reply;
      throw e;
    }
  });
}