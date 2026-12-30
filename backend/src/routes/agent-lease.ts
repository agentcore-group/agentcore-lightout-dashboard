import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAdminForbidden } from '../auth-context';
import { query } from '../db/pool';
import { AdapterError } from '../domain/ports';
import * as leases from '../services/deploy-lease-service';
import { LeaseConflictError } from '../services/deploy-lease-service';
// REQ-2026-1763（D1/D7）：申请时登记与获租即时收敛（best-effort 服务端副作用，不改成功响应结构）
import { registerLeaseWaitFromAcquire, convergeLeaseWaitOnAcquire } from '../services/lease-wait-service';
// REQ-2026-1768：claim SQL 与校验收敛到唯一项目级发布实现；新增 /agent/v1/deploy 薄入口（仅校验与转发）
import { DeploymentError, registerFlowClaim, startDeployment, resolveBinding } from '../services/project-deployment-service';
// REQ-2026-1780 v2：Paw 交付核验薄入口（核验/对账；业务全部在 paw-delivery-verify-service，零触发零盲重发）
import { PawDeliveryError, resolvePawRouting, verifyPawDelivery, reconcilePawTrigger } from '../services/paw-delivery-verify-service';

const purpose = z.enum(['deploy', 'verify']);
const grant = z.object({ binding: z.string().regex(/^[1-9]\d{0,17}$/), purpose });
const input = z
  .object({
    action: z.enum(['acquire', 'status', 'extend', 'release', 'claim']),
    task: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
    env: z.enum(['integration', 'verification']),
    purpose,
    id: z.number().int().positive().safe().optional(),
    sha: z.string().regex(/^[a-f0-9]{40}$/),
    run: z.number().int().positive().safe().optional(),
  })
  .strict()
  .refine((x) => x.purpose !== 'verify' || x.env === 'verification')
  .refine((x) => ['extend', 'release', 'claim'].includes(x.action) === !!x.id);
const exclusive = `NOT EXISTS (SELECT 1 FROM project_agent_team other WHERE
  other.workspace_id=t.workspace_id AND other.team_id=t.team_id AND other.project_id<>t.project_id)`;
export const authorizedTask = `SELECT t.id,r.code FROM agent_lease_grant g
 JOIN project_agent_team t ON t.id=g.binding_id AND t.project_id=g.project_id
 AND t.instance=g.instance AND t.team_id=g.team_id AND t.workspace_id=g.workspace_id
 JOIN requirement_queue q ON q.project_id=t.project_id AND q.team_id=t.team_id
 JOIN requirement r ON r.id=q.requirement_id AND r.project_id=q.project_id
 WHERE g.digest=$1 AND g.purpose=$2 AND g.expires_at>now() AND q.team_task_id=$3
 AND r.team_task_id=q.team_task_id AND q.status='sent' AND ${exclusive}
 AND (r.execution_mode='single' OR EXISTS(SELECT 1 FROM requirement_execution_round e
 WHERE e.requirement_id=r.id AND e.task_id=q.team_task_id AND e.scope='implement'
 AND e."authorization"->>'deploy'='true' AND e.finished_at IS NULL))`;
const hash = (x: string) => createHash('sha256').update(x).digest('hex');
// REQ-2026-1768：项目级发布薄入口（CLI hd flow deploy 与 Agent 共用）。
// 只做鉴权形状/参数校验与转发；受信绑定解析、校验、原子登记与触发全部在 startDeployment。
// strict schema：禁止携带项目/流水线/地址/凭据等额外参数（伪造参数 → 400 invalid_input）。
const deployInput = z
  .object({
    task: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
    env: z.enum(['integration', 'verification']),
    sha: z.string().regex(/^[a-f0-9]{40}$/),
  })
  .strict();
function deployRoute(app: FastifyInstance) {
  app.post('/agent/v1/deploy', { bodyLimit: 2048 }, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const fail = (n: number, detail: string, extra?: Record<string, unknown>) =>
      reply.code(n).send({ ok: false, detail, requestId: req.id, ...extra });
    const token = /^Bearer ([a-zA-Z0-9_-]{43,128})$/.exec(req.headers.authorization || '');
    if (!token) return fail(401, 'unauthenticated');
    const parsed = deployInput.safeParse(req.body);
    if (!parsed.success || Object.keys(req.query as object).length) return fail(400, 'invalid_input');
    const { task, env, sha } = parsed.data;
    try {
      const result = await startDeployment({ caller: { kind: 'agent-grant', tokenHash: hash(token[1]) }, task, env, sha });
      return { ok: true, data: result, requestId: req.id };
    } catch (e) {
      if (e instanceof DeploymentError) {
        return fail(e.httpStatus, e.code, { message: e.message, ...(e.conflict ? { conflict: e.conflict } : {}) });
      }
      if (e instanceof AdapterError) return fail(422, 'deployment_failed', { message: e.message });
      return fail(500, 'internal_error');
    } finally {
      req.log.info({ task, env, sha, status: reply.statusCode }, 'agent deploy');
    }
  });
  // REQ-2026-1780 v2：Paw 按环境关联核验薄入口（deploy 授权令牌；仅校验与转发）
  const pawVerifyInput = z
    .object({
      task: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
      env: z.enum(['integration', 'verification']),
      runId: z.number().int().positive().safe().optional(),
      requestedSha: z.string().regex(/^[a-f0-9]{40}$/).optional(),
      qaEvidenceRef: z.string().min(1).max(256).optional(),
      qaVerdict: z.enum(['pass', 'fail', 'blocked', 'unknown']).optional(),
      digest: z.string().regex(/^sha256:[0-9a-f]{64}$/).optional(),
    })
    .strict();
  app.post('/agent/v1/paw/verify', { bodyLimit: 2048 }, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const fail = (n: number, detail: string, extra?: Record<string, unknown>) =>
      reply.code(n).send({ ok: false, detail, requestId: req.id, ...extra });
    const token = /^Bearer ([a-zA-Z0-9_-]{43,128})$/.exec(req.headers.authorization || '');
    if (!token) return fail(401, 'unauthenticated');
    const parsed = pawVerifyInput.safeParse(req.body);
    if (!parsed.success || Object.keys(req.query as object).length) return fail(400, 'invalid_input');
    const { task, env, runId, requestedSha, digest } = parsed.data;
    try {
      const binding = await resolveBinding({ kind: 'agent-grant', tokenHash: hash(token[1]) }, task);
      const routing = await resolvePawRouting(Number(binding.project_id), binding.binding_id);
      if (!routing.paw) return fail(404, 'paw_disabled');
      const r = await verifyPawDelivery({
        binding, projectId: Number(binding.project_id), task, env, runId, requestedSha,
        qaEvidenceRef: parsed.data.qaEvidenceRef, qaVerdict: parsed.data.qaVerdict, digest,
        actor: { actorKind: 'system' },
      });
      return { ok: true, data: r, requestId: req.id };
    } catch (e) {
      if (e instanceof PawDeliveryError) return fail(e.httpStatus, e.code, { message: e.message, stage: e.stage, triggered: e.triggered });
      if (e instanceof DeploymentError) return fail(e.httpStatus, e.code, { message: e.message });
      if (e instanceof AdapterError) return fail(422, 'deployment_failed', { message: e.message });
      return fail(500, 'internal_error');
    }
  });
  // REQ-2026-1780 v2：Paw 触发对账薄入口（只读零触发；区分主线前移/权限/并发/超时未知）
  const pawReconcileInput = z
    .object({
      task: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
      env: z.enum(['integration', 'verification']),
      runId: z.number().int().positive().safe().optional(),
      sha: z.string().regex(/^[a-f0-9]{40}$/).optional(),
    })
    .strict();
  app.post('/agent/v1/paw/reconcile', { bodyLimit: 2048 }, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const fail = (n: number, detail: string, extra?: Record<string, unknown>) =>
      reply.code(n).send({ ok: false, detail, requestId: req.id, ...extra });
    const token = /^Bearer ([a-zA-Z0-9_-]{43,128})$/.exec(req.headers.authorization || '');
    if (!token) return fail(401, 'unauthenticated');
    const parsed = pawReconcileInput.safeParse(req.body);
    if (!parsed.success || Object.keys(req.query as object).length) return fail(400, 'invalid_input');
    const { task, env, runId, sha } = parsed.data;
    try {
      const binding = await resolveBinding({ kind: 'agent-grant', tokenHash: hash(token[1]) }, task);
      const routing = await resolvePawRouting(Number(binding.project_id), binding.binding_id);
      if (!routing.paw) return fail(404, 'paw_disabled');
      const r = await reconcilePawTrigger(binding, Number(binding.project_id), task, env, { runId, sha });
      return { ok: true, data: r, requestId: req.id };
    } catch (e) {
      if (e instanceof PawDeliveryError) return fail(e.httpStatus, e.code, { message: e.message, stage: e.stage, triggered: e.triggered });
      if (e instanceof DeploymentError) return fail(e.httpStatus, e.code, { message: e.message });
      if (e instanceof AdapterError) return fail(422, 'deployment_failed', { message: e.message });
      return fail(500, 'internal_error');
    }
  });
}
export function deliveryRoutes(db: typeof query, svc: typeof leases) {
  return async (app: FastifyInstance) => {
    const path = '/api/agent-lease-grants/:binding/:purpose';
    app.put(path, async (req, reply) => {
      requireAdminForbidden(req);
      const { binding, purpose } = grant.parse(req.params);
      const { digest, ttl } = z
        .object({ digest: z.string().regex(/^[a-f0-9]{64}$/), ttl: z.number().int().min(60).max(604800) })
        .strict()
        .parse(req.body);
      const [row] = await db(
        `INSERT INTO agent_lease_grant(binding_id,project_id,team_id,workspace_id,instance,purpose,digest,expires_at)
   SELECT t.id,t.project_id,t.team_id,t.workspace_id,t.instance,$2,$3,now()+$4::int*interval '1 second'
   FROM project_agent_team t WHERE t.id=$1 AND ${exclusive}
   AND NOT EXISTS (SELECT 1 FROM agent_read_grant WHERE digest=$3)
   ON CONFLICT(binding_id,purpose) DO UPDATE SET digest=excluded.digest,expires_at=excluded.expires_at,
    project_id=excluded.project_id,team_id=excluded.team_id,workspace_id=excluded.workspace_id,instance=excluded.instance
   RETURNING expires_at`,
        [binding, purpose, digest, ttl],
      );
      if (!row) return reply.code(409).send({ ok: false, detail: 'binding_denied' });
      return { ok: true, ...row };
    });
    app.delete(path, async (req) => {
      requireAdminForbidden(req);
      const { binding, purpose } = grant.parse(req.params);
      await db('DELETE FROM agent_lease_grant WHERE binding_id=$1 AND purpose=$2', [binding, purpose]);
      return { ok: true };
    });
    app.post('/agent/v1/lease', { bodyLimit: 2048 }, async (req, reply) => {
      reply.header('Cache-Control', 'no-store');
      const fail = (n: number, detail: string) =>
        reply.code(n).send({ ok: false, detail, requestId: req.id });
      const token = /^Bearer ([a-zA-Z0-9_-]{43,128})$/.exec(req.headers.authorization || '');
      if (!token) return fail(401, 'unauthenticated');
      const parsed = input.safeParse(req.body);
      if (!parsed.success || Object.keys(req.query as object).length) return fail(400, 'invalid_input');
      const { task, purpose, action, env, id, sha, run } = parsed.data;
      const [row] = await db<{ id: string; code: string }>(authorizedTask, [hash(token[1]), purpose, task]);
      if (!row) return fail(403, 'inactive_or_unauthorized');
      const holder = 'hd-' + hash(JSON.stringify([row.id, task, purpose, env, sha])).slice(0, 40);
      const note = row.code + ' ' + sha + (run ? ' run ' + run : '');
      const view = (x: leases.DeployLeaseDto) => ({
        id: x.id,
        env: x.env,
        purpose: x.purpose,
        expiresAt: x.expiresAt,
        releasedAt: x.releasedAt,
      });
      try {
        const ok = (data: unknown) => ({ ok: true, data, requestId: req.id });
        if (action === 'status')
          return ok((await svc.listActiveLeases(env)).filter((x) => x.holder === holder).map(view));
        if (action === 'acquire') {
          const dto = await svc.acquireLease({ env, purpose, holder, note });
          // REQ-2026-1763（D7）：获租即时收敛（含同 holder 续期；best-effort，失败不影响成功响应）
          await convergeLeaseWaitOnAcquire({ requirementId: row.id, taskId: task, env, purpose, leaseId: dto.id }).catch(() => undefined);
          return ok(view(dto));
        }
        if (action === 'claim') {
          if (purpose !== 'deploy') return fail(403, 'deploy_only');
          // REQ-2026-1768：SQL 与校验收敛到 project-deployment-service.registerFlowClaim（逐字同式），响应契约不变
          const claimed = await registerFlowClaim(id!, holder, env);
          return claimed ? ok({ id }) : fail(409, 'already_claimed_or_expired');
        }
        if (action === 'extend') return ok(view(await svc.extendLease(id!, { holder })));
        return ok(view(await svc.releaseLease(id!, { holder, note })));
      } catch (e) {
        if (e instanceof AdapterError) {
          // REQ-2026-1763（D1/D3）：acquire 结构化冲突 → 申请即登记（鉴权/绑定已在 authorizedTask 前置通过；
          // 登记独立事务先提交，响应失败不回滚）+ additive 结构化 409（detail/requestId 逐字不变）。
          // 登记失败 wait=null 仍返回 conflict；非冲突类 AdapterError（空 holder/verify 误用/TTL 非法）无 conflict/wait。
          if (action === 'acquire' && e instanceof LeaseConflictError) {
            const wait = await registerLeaseWaitFromAcquire({
              requirementId: row.id, taskId: task, env, purpose, conflict: e.conflict, reasonText: e.message,
            }).catch(() => null);
            return reply.code(409).send({ ok: false, detail: 'lease_busy', requestId: req.id, conflict: e.conflict, wait });
          }
          return fail(409, action === 'acquire' ? 'lease_busy' : 'lease_unavailable');
        }
        return fail(500, 'internal_error');
      } finally {
        req.log.info(
          { action, binding: row.id, task, purpose, env, id, sha, run, status: reply.statusCode },
          'agent lease',
        );
      }
    });
    deployRoute(app);
  };
}
export default deliveryRoutes(query, leases);
