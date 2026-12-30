import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requestUser, requireProjectRole } from '../auth-context';
import { addKnowledge, listRecentKnowledge } from '../services/project-knowledge-service';

/**
 * 项目上下文包 P3（docs/design/2026-12-19-project-context-pack.md §4.3）：项目知识人工入账。
 * POST developer 级——复盘报告页「沉淀到项目知识」按钮专用（origin='review'，仅人工触发，D8：
 * LLM 复盘 findings 不自动入台账）；GET viewer 级只读列表（最近 50 条）。
 */

const projectIdParam = z.object({ id: z.coerce.number().int().positive() });
const knowledgeBody = z.object({
  title: z.string().trim().min(1, '标题不能为空').max(200, '标题不能超过 200 字'),
  outcome: z.string().trim().min(1, '结论不能为空').max(400, '结论不能超过 400 字'),
  reqCode: z.string().trim().max(32).optional(),
});

export default async function projectKnowledgeRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/projects/:id/knowledge', async req => {
    const user = requestUser(req);
    const { id } = projectIdParam.parse(req.params);
    await requireProjectRole(user, id, 'viewer');
    return { ok: true, items: await listRecentKnowledge(id, 50) };
  });

  app.post('/api/projects/:id/knowledge', async req => {
    const user = requestUser(req);
    const { id } = projectIdParam.parse(req.params);
    await requireProjectRole(user, id, 'developer');
    const body = knowledgeBody.parse(req.body);
    const knowledge = await addKnowledge(id, body, 'review');
    return { ok: true, knowledge };
  });
}
