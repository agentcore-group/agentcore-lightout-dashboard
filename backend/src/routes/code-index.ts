import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requestUser, requireProjectRole } from '../auth-context';
import { getCodeIndexStatus, refreshProjectIndex, updateRepoSettings } from '../services/code-index-service';
import { analyzeRepoFootprint } from '../services/repo-footprint-service';

const projectIdParam = z.object({ projectId: z.coerce.number().int().positive() });

const repoSetting = z.object({
  provider: z.string().min(1).max(32),
  repoId: z.string().min(1).max(64),
  enabled: z.boolean().optional(),
  branch: z.string().max(128).nullable().optional(),
});
const reposBody = z.object({ repos: z.array(repoSetting).min(1).max(200) });
/** 需求 → 涉及的代码库：标题与描述为纯文本（服务端再归一截断）；refresh=true 允许触发一次索引建立 / 更新 */
const repoFootprintBody = z.object({
  title: z.string().max(200).default(''),
  description: z.string().max(100_000).default(''),
  refresh: z.boolean().optional(),
});

/** 项目代码索引（依赖分析的数据基础）：查看状态 / 立即更新 / 设置分析范围 */
export default async function codeIndexRoutes(app: FastifyInstance): Promise<void> {
  // REQ-2026-1489：状态浏览放开到任意被授权成员（viewer 级）
  app.get('/api/projects/:projectId/code-index', async req => {
    const user = requestUser(req);
    const { projectId } = projectIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'viewer');
    return { ok: true, ...(await getCodeIndexStatus(projectId)) };
  });

  // 立即更新（异步：拉取远端最新代码并增量重建索引，进度经 GET 轮询）；已在更新中则复用同一次更新
  // REQ-2026-1489 设计 D2：服务依赖分析的运维动作（与队列 analyze 同类）→ developer 级
  app.post('/api/projects/:projectId/code-index/sync', async (req, reply) => {
    const user = requestUser(req);
    const { projectId } = projectIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'developer');
    void refreshProjectIndex(projectId, 'manual').catch(() => undefined);
    reply.code(202);
    return { ok: true, ...(await getCodeIndexStatus(projectId)) };
  });

  // 分析范围：哪些代码库纳入索引、是否人工指定索引分支（REQ-2026-1489 设计 D2：项目配置类 → manager 级）
  app.put('/api/projects/:projectId/code-index/repos', async req => {
    const user = requestUser(req);
    const { projectId } = projectIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'manager');
    const body = reposBody.parse(req.body ?? {});
    await updateRepoSettings(projectId, body.repos);
    void refreshProjectIndex(projectId, 'manual').catch(() => undefined);
    return { ok: true, ...(await getCodeIndexStatus(projectId)) };
  });

  // 需求涉及的代码库定位（创建需求弹窗环境描述用）：只读分析；定位失败不以 HTTP 错误表达，
  // 统一用 available / indexing / narrowed / reason 说明。refresh 与手动更新索引同为 developer 级动作
  app.post('/api/projects/:projectId/code-index/repo-footprint', async req => {
    const user = requestUser(req);
    const { projectId } = projectIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'developer');
    const body = repoFootprintBody.parse(req.body ?? {});
    return { ok: true, ...(await analyzeRepoFootprint(projectId, body.title, body.description, { refresh: body.refresh })) };
  });
}
