import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requestUser, requireProjectRole } from '../auth-context';
import {
  abortPlan, approvePlan, getPlan, getRefactorSettings, listPlans, manualScan, rejectPlan, setRefactorSettings,
} from '../services/hotspot-refactor-service';

const projectIdParam = z.object({ projectId: z.coerce.number().int().positive() });
const planIdParam = z.object({ planId: z.coerce.number().int().positive() });

const settingsBody = z.object({
  enabled: z.boolean(),
  intervalDays: z.number().int().min(1).max(90),
  minBlocked: z.number().int().min(2).max(50),
  cooldownDays: z.number().int().min(1).max(365),
  minSplitGapDays: z.number().int().min(0).max(365),
  reportExpiryDays: z.number().int().min(1).max(365),
  drainTimeoutHours: z.number().int().min(1).max(168),
  quietMinutes: z.number().int().min(0).max(120),
});

/** 热点文件拆分重构（docs/design/2026-12-17-hotspot-refactor-exclusive-split.md §6）：
 *  配置 / 手动扫描 / 计划列表与详情 / 批准 / 驳回 / 中止。
 *  门禁：读 viewer、手动扫描 developer、配置写与审批 manager（仿 pause/resume）。 */
export default async function hotspotRefactorRoutes(app: FastifyInstance): Promise<void> {

  app.get('/api/projects/:projectId/refactor-settings', async req => {
    const user = requestUser(req);
    const { projectId } = projectIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'viewer');
    return { ok: true, settings: await getRefactorSettings(projectId) };
  });

  app.put('/api/projects/:projectId/refactor-settings', async req => {
    const user = requestUser(req);
    const { projectId } = projectIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'manager');
    const body = settingsBody.parse(req.body ?? {});
    await setRefactorSettings(projectId, body);
    return { ok: true, settings: body };
  });

  // 手动扫描：绕过间隔、不受开关影响（显式人工动作），保留其余前置（422 中文透传）
  app.post('/api/projects/:projectId/refactor-scan', async req => {
    const user = requestUser(req);
    const { projectId } = projectIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'developer');
    const r = await manualScan(projectId);
    return { ok: true, ...r };
  });

  app.get('/api/projects/:projectId/refactor-plans', async req => {
    const user = requestUser(req);
    const { projectId } = projectIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'viewer');
    return { ok: true, items: await listPlans(projectId) };
  });

  app.get('/api/refactor-plans/:planId', async req => {
    const user = requestUser(req);
    const { planId } = planIdParam.parse(req.params);
    const { plan, report, evidence } = await getPlan(planId);
    await requireProjectRole(user, plan.projectId, 'viewer');
    return { ok: true, plan, report, evidence };
  });

  // 批准：reported→approved + 创建拆分需求 + 独占暂停（先写暂停再入队）
  app.post('/api/refactor-plans/:planId/approve', async req => {
    const user = requestUser(req);
    const { planId } = planIdParam.parse(req.params);
    const { plan } = await getPlan(planId);
    await requireProjectRole(user, plan.projectId, 'manager');
    const body = z.object({ teamId: z.string().trim().min(1).optional() }).parse(req.body ?? {});
    const updated = await approvePlan(planId, { id: user.id, username: user.username }, body.teamId ?? null);
    return { ok: true, plan: updated };
  });

  app.post('/api/refactor-plans/:planId/reject', async req => {
    const user = requestUser(req);
    const { planId } = planIdParam.parse(req.params);
    const { plan } = await getPlan(planId);
    await requireProjectRole(user, plan.projectId, 'manager');
    const body = z.object({ note: z.string().trim().max(200).optional() }).parse(req.body ?? {});
    const updated = await rejectPlan(planId, { id: user.id, username: user.username }, body.note);
    return { ok: true, plan: updated };
  });

  // 中止拆分并恢复（D4 逃生出口）：覆盖未派发/在途两阶段，任何活跃态可用
  app.post('/api/refactor-plans/:planId/abort', async req => {
    const user = requestUser(req);
    const { planId } = planIdParam.parse(req.params);
    const { plan } = await getPlan(planId);
    await requireProjectRole(user, plan.projectId, 'manager');
    const body = z.object({ reason: z.string().trim().max(200).optional() }).parse(req.body ?? {});
    const updated = await abortPlan(planId, { id: user.id, username: user.username }, body.reason);
    return { ok: true, plan: updated };
  });
}
