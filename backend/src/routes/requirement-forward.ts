import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requestUser, requireProjectRole } from '../auth-context';
import { findRequirement } from '../services/requirement-service';
import {
  forwardRequirement, listForwardKinds, listForwardTargets, validateForwardTarget,
} from '../services/requirement-forward-service';

/**
 * 需求转发路由：把本地需求转发到外部需求平台的目标地址（目前支持云效 Projex 项目，目标平台可扩展）。
 * - GET  kinds：可用的目标平台及其已配置实例（前端「转发到」下拉的数据源）；
 * - GET  targets：某平台某实例下可选的目标地址（云效 = 项目列表，实时拉取）；
 * - POST /requirements/:id/forward：转发已存在的需求（创建时未转发 / 转发失败后重试 / 追加转发到其它目标）。
 * 创建需求时随带的转发见 routes/requirements.ts（POST /projects/:id/requirements 的 forward 字段）。
 */

/** 转发目标地址（与平台类型无关的通用形态）：type = 平台类型；instance = 平台实例名；
 *  targetId = 目标地址键（云效 = 项目 spaceId）。平台是否受支持由转发服务的注册表判定 */
export const forwardTargetBody = z.object({
  type: z.string().trim().min(1).max(16),
  instance: z.string().trim().min(1).max(32),
  targetId: z.string().trim().min(1).max(64),
  targetName: z.string().trim().max(128).optional(),
});

const targetsQuery = z.object({
  type: z.string().trim().min(1).max(16),
  instance: z.string().trim().min(1).max(32),
});

const idParam = z.object({ id: z.coerce.number().int().positive() });

export default async function requirementForwardRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/requirement-forward/kinds', async () => ({
    ok: true,
    kinds: await listForwardKinds(),
  }));

  app.get('/api/requirement-forward/targets', async req => {
    const q = targetsQuery.parse(req.query);
    return { ok: true, targets: await listForwardTargets(q.type, q.instance) };
  });

  /** 转发失败（目标平台调用出错）→ 422 并带回最新转发记录；前置问题（平台不支持 / 已转发 / 转发中）由服务层抛 422 */
  app.post('/api/requirements/:id/forward', async (req, reply) => {
    const user = requestUser(req);
    const { id } = idParam.parse(req.params);
    const body = forwardTargetBody.parse(req.body ?? {});
    const row = await findRequirement(String(id));
    if (!row) {
      return reply.code(404).send({ ok: false, detail: `需求 ${id} 不存在` });
    }
    // REQ-2026-1489：转发属需求写操作 → developer 级（404 优先，先授权后目标校验）
    await requireProjectRole(user, Number(row.project_id), 'developer');
    const target = validateForwardTarget(body);
    const forward = await forwardRequirement(id, target);
    if (forward.status !== 'success') {
      return reply.code(422).send({ ok: false, detail: `转发失败：${forward.error || '未知错误'}`, forward });
    }
    return { ok: true, forward };
  });
}
