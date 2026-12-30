import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requestUser, requireAdmin } from '../auth-context';
import {
  listSlotsWithState, registerSlot, updateSlot, deleteSlot,
  acquireSlotDeploy, acquireSlotVerify, releaseAssignment,
} from '../services/verify-env-service';

/**
 * 验证环境池（方案A，设计 docs/design/2026-12-21-verify-env-pool.md §4）：
 * 槽位注册表 CRUD（管理员）+ 槽位分配 acquire（管理员，hd-deployer/hd-qa 经 dashboard-mcp 调用）
 * + 分配解除。查询任意登录用户可读。冲突 422（AdapterError 中文 detail，1653 分类器可解析）。
 * 租约释放/续期复用既有 /api/deploy-leases/:id/release|extend（零改动）。
 */

const SLOT_KEY_RE = /^verification-[0-9]{1,2}$/;
const slotKeySchema = z.string().regex(SLOT_KEY_RE, '槽位键须为 verification-N（N=1..99）');
const idParam = z.object({ id: z.coerce.number().int().positive() });

const registerBody = z.object({
  envKey: slotKeySchema,
  label: z.string().max(64).optional(),
  pipelineId: z.number().int().positive(),
  baseUrl: z.string().trim().min(1, '入口地址不能为空').max(255),
  namespace: z.string().max(64).optional(),
  dbName: z.string().max(64).optional(),
  note: z.string().max(200).optional(),
});
const patchBody = z.object({
  label: z.string().max(64).optional(),
  pipelineId: z.number().int().positive().optional(),
  baseUrl: z.string().trim().min(1).max(255).optional(),
  namespace: z.string().max(64).optional(),
  dbName: z.string().max(64).optional(),
  enabled: z.boolean().optional(),
  note: z.string().max(200).optional(),
});
const acquireBody = z.object({
  holder: z.string().trim().min(1, '持有者标识不能为空').max(64),
  purpose: z.enum(['deploy', 'verify']),
  requirementCode: z.string().trim().max(32).optional(),
  slotKey: slotKeySchema.optional(),
  note: z.string().max(200).optional(),
  ttlMs: z.number().int().optional(),
});
const releaseAssignBody = z.object({
  requirementCode: z.string().trim().min(1, '需求编号不能为空').max(32),
});

export default async function verifyEnvRoutes(app: FastifyInstance): Promise<void> {
  // 槽位清单 + 活跃租约 + 活跃分配（设置页面板消费）
  app.get('/api/verify-envs', async req => {
    requestUser(req);
    return { ok: true, slots: await listSlotsWithState() };
  });

  // 注册槽位（运维静态供给后登记元数据，runbook 步骤 3）
  app.post('/api/verify-envs/slots', async (req, reply) => {
    requireAdmin(req);
    const body = registerBody.parse(req.body ?? {});
    reply.code(201);
    return { ok: true, slot: await registerSlot(body) };
  });

  // 编辑槽位（含启停）
  app.patch('/api/verify-envs/slots/:id', async (req, reply) => {
    requireAdmin(req);
    const { id } = idParam.parse(req.params);
    const body = patchBody.parse(req.body ?? {});
    const slot = await updateSlot(id, body);
    if (!slot) { reply.code(404); return { ok: false, detail: '槽位不存在' }; }
    return { ok: true, slot };
  });

  // 删除槽位（守卫：活跃租约/活跃分配 422）
  app.delete('/api/verify-envs/slots/:id', async (req, reply) => {
    requireAdmin(req);
    const { id } = idParam.parse(req.params);
    const deleted = await deleteSlot(id);
    if (!deleted) { reply.code(404); return { ok: false, detail: '槽位不存在' }; }
    return { ok: true };
  });

  // 槽位分配：deploy 空闲选择（亲和优先+逐槽回落）/ verify 同槽亲和（D5）
  app.post('/api/verify-envs/acquire', async (req, reply) => {
    requireAdmin(req);
    const body = acquireBody.parse(req.body ?? {});
    const result = body.purpose === 'deploy'
      ? await acquireSlotDeploy(body)
      : await acquireSlotVerify(body);
    reply.code(201);
    return { ok: true, lease: result.lease, slot: result.slot };
  });

  // 解除需求→槽位分配（租约不受影响）
  app.post('/api/verify-envs/assignments/release', async req => {
    requireAdmin(req);
    const { requirementCode } = releaseAssignBody.parse(req.body ?? {});
    await releaseAssignment(requirementCode);
    return { ok: true };
  });
}
