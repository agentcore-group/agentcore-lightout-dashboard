import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requestUser, requireProjectRole } from '../auth-context';
import { getProfileDto, rebuildProjectProfile, getProfileSettings, setProfileSettings } from '../services/project-profile-service';

/**
 * 项目上下文包 P2（docs/design/2026-12-19-project-context-pack.md §3.6/§3.7）：项目档案查询/重建/设置。
 * GET viewer 级（只读）；POST rebuild / PUT settings developer 级——rebuild fire-and-forget 触发单飞重建，
 * 立即返回 {rebuilding:true}，前端轮询 GET 观察 generatedAt/fingerprint 变化（重建可达数秒~数十秒，不阻塞请求）。
 * settings：wiki 自动生成开关（默认关，设计 §3.7）。
 */

const projectIdParam = z.object({ id: z.coerce.number().int().positive() });
const settingsBody = z.object({ wikiGen: z.boolean() });

export default async function projectProfileRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/projects/:id/profile', async req => {
    const user = requestUser(req);
    const { id } = projectIdParam.parse(req.params);
    await requireProjectRole(user, id, 'viewer');
    return { ok: true, profile: await getProfileDto(id), settings: await getProfileSettings(id) };
  });

  app.post('/api/projects/:id/profile/rebuild', async req => {
    const user = requestUser(req);
    const { id } = projectIdParam.parse(req.params);
    await requireProjectRole(user, id, 'developer');
    void rebuildProjectProfile(id).catch(() => undefined);
    return { ok: true, rebuilding: true };
  });

  app.put('/api/projects/:id/profile/settings', async req => {
    const user = requestUser(req);
    const { id } = projectIdParam.parse(req.params);
    await requireProjectRole(user, id, 'developer');
    const body = settingsBody.parse(req.body);
    await setProfileSettings(id, body);
    return { ok: true, settings: await getProfileSettings(id) };
  });
}
