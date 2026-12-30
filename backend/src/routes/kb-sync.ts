import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requestUser, requireProjectRole, requireAdminForbidden } from '../auth-context';
import {
  getKbSyncStatus, triggerKbSync, retryKbSync, updateKbSyncSettings, searchKbSample,
} from '../services/kb-sync-service';

/**
 * REQ-2026-1657：知识库增量同步 BFF 路由（设计 §6，DTO 与前端展示字段一一对应）。
 * 门禁：状态/样本检索 viewer；立即同步/重试 developer；开关 manager；正式通道（agentcore/kbId）额外 admin。
 * 错误映射沿用全局 handler（ZodError→400 / AuthError→401 / AdapterError→422 / Fastify 4xx 透传 / 其余 500）。
 */

const projectIdParam = z.object({ projectId: z.coerce.number().int().positive() });

const settingsBody = z.object({
  enabled: z.boolean().optional(),
  channel: z.enum(['sample', 'agentcore']).optional(),
  kbId: z.string().regex(/^kb-[A-Za-z0-9]{8,64}$/).optional(),
})
  .refine(v => v.enabled !== undefined || v.channel !== undefined, { message: '至少提供一项设置' })
  .refine(v => v.channel !== 'agentcore' || !!v.kbId, { message: 'channel 为 agentcore 时必须提供 kbId' });

const sampleSearchBody = z.object({
  query: z.string().min(1).max(4096),
  topK: z.number().int().min(1).max(100).optional().default(10),
});

export default async function kbSyncRoutes(app: FastifyInstance): Promise<void> {
  // 状态（viewer 级）：目标库 / 目标与成功 SHA / 时间 / 变更计数 / 脱敏错误
  app.get('/api/projects/:projectId/kb-sync', async req => {
    const user = requestUser(req);
    const { projectId } = projectIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'viewer');
    return { ok: true, ...(await getKbSyncStatus(projectId)) };
  });

  // 立即同步（developer 级）：异步入队，202 + 状态 DTO（code-index/sync 先例）
  app.post('/api/projects/:projectId/kb-sync/trigger', async (req, reply) => {
    const user = requestUser(req);
    const { projectId } = projectIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'developer');
    const dto = await triggerKbSync(projectId);
    reply.code(202);
    return { ok: true, ...dto };
  });

  // 失败重试（developer 级）：重置 attempts 入队 retry，清单驱动只补失败项
  app.post('/api/projects/:projectId/kb-sync/retry', async (req, reply) => {
    const user = requestUser(req);
    const { projectId } = projectIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'developer');
    const dto = await retryKbSync(projectId);
    reply.code(202);
    return { ok: true, ...dto };
  });

  // 开关与通道（manager 级；正式通道 agentcore/kbId 额外要求平台管理员）。
  // 关闭 = 停止后续同步，已发布资料全部保留（不退役/不删除）。
  app.put('/api/projects/:projectId/kb-sync/settings', async req => {
    const user = requestUser(req);
    const { projectId } = projectIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'manager');
    const body = settingsBody.parse(req.body ?? {});
    if (body.channel === 'agentcore' || body.kbId !== undefined) requireAdminForbidden(req);
    return { ok: true, ...(await updateKbSyncSettings(projectId, body)) };
  });

  // 隔离样本检索（viewer 级，QA 验证用）：只读无副作用；仅 sample 通道可用
  app.post('/api/projects/:projectId/kb-sync/sample-search', async req => {
    const user = requestUser(req);
    const { projectId } = projectIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'viewer');
    const body = sampleSearchBody.parse(req.body ?? {});
    const { hits, total } = await searchKbSample(projectId, body.query, body.topK);
    return { ok: true, hits, total };
  });
}