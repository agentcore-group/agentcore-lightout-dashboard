import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requestUser, requireProjectRole } from '../auth-context';
import { listRepoBranches, setRepoDefaultBranch } from '../services/repo-settings-service';

/** REQ-2026-1701（设计契约 docs/design/2026-12-23-req-2026-1701-repo-default-branch.md v1.1 §3）：
 *  仓库分支全量列表 + 设置默认分支。两端点均 manager 级（先例 routes/code-index.ts:38-46 门禁 :41）；
 *  provider = 实例名（integration.name = project_source.provider，instance 维度由 provider 承载）；
 *  repoId 带系统前缀（cd-/gl-/ca-/gt-/fj-，与 code-index repos、前端 r.id 同口径）。
 *  响应包络 {ok:true,…}/{ok:false,detail}；错误映射走全局 handler（ZodError→400/AuthError→401/AdapterError→422）。 */

const projectIdParam = z.object({ projectId: z.coerce.number().int().positive() });

const repoRef = z.object({
  provider: z.string().trim().min(1).max(64),
  repoId: z.string().trim().min(1).max(64).regex(/^(cd|gl|ca|gt|fj)-[A-Za-z0-9_-]+$/, '仓库标识不合法'),
});

const setDefaultBody = repoRef.extend({
  // 分支名字符集/长度与 updateRepoSettings 既有校验同口径（code-index-service.ts:528-529）
  branch: z.string().trim().min(1, '分支名不能为空').max(128).regex(/^[A-Za-z0-9._\/-]+$/, '分支名不合法'),
});

export default async function repoSettingsRoutes(app: FastifyInstance): Promise<void> {
  // 分支全量列表（实时分页拉满 + truncated 显式标记；manager 级 + 项目成员资格校验在服务层）
  app.get('/api/projects/:projectId/repos/branches', async req => {
    const user = requestUser(req);
    const { projectId } = projectIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'manager');
    const q = repoRef.parse(req.query);
    const r = await listRepoBranches(projectId, q.provider, q.repoId);
    return { ok: true, branches: r.branches, truncated: r.truncated };
  });

  // 设置默认分支（真实修改源平台 + 读回确认 → 快照刷新联动；失败零快照/零 DB 写入）
  app.put('/api/projects/:projectId/repos/default-branch', async req => {
    const user = requestUser(req);
    const { projectId } = projectIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'manager');
    const body = setDefaultBody.parse(req.body ?? {});
    const r = await setRepoDefaultBranch(projectId, body.provider, body.repoId, body.branch);
    return { ok: true, defaultBranch: r.defaultBranch, repo: r.repo, syncError: r.syncError };
  });
}