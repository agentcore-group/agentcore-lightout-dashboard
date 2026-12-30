import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requestUser, requireProjectRole } from '../auth-context';
import {
  callGraph, fileGraph, fileSymbols, nodeSource, searchSymbols, typeGraph, searchProjectCode,
} from '../services/code-graph-service';

const repoParams = z.object({
  projectId: z.coerce.number().int().positive(),
  repoId: z.string().min(1).max(64),
});
const nodeParams = z.object({
  projectId: z.coerce.number().int().positive(),
  repoId: z.string().min(1).max(64),
  nodeId: z.string().min(1).max(128),
});
const dirQuery = z.object({ dir: z.string().max(500).optional() });
const pathQuery = z.object({ path: z.string().min(1).max(500) });
const searchQuery = z.object({ q: z.string().trim().min(1).max(100) });
const callQuery = z.object({
  node: z.string().min(1).max(128),
  depth: z.coerce.number().int().min(1).max(3).default(1),
  direction: z.enum(['callers', 'callees', 'both']).default('both'),
});
const typeQuery = z.object({ node: z.string().min(1).max(128) });

/** 代码图谱（一个代码库一张图谱）：文件依赖图、符号列表、调用关系图、类关系图、符号搜索与源码 */
export default async function codeGraphRoutes(app: FastifyInstance): Promise<void> {
  const base = '/api/projects/:projectId/code-graph/repos/:repoId';

  // 项目上下文包 P3（设计 §4.4）：项目级代码检索（MCP search_project_code 代理；viewer 级只读，
  // 3s 预算 + 门控降级 available=false，绝不现场建索引）
  const projectParams = z.object({ projectId: z.coerce.number().int().positive() });
  const codeSearchBody = z.object({
    q: z.string().trim().min(1).max(200),
    limit: z.number().int().min(1).max(20).default(20),
  });
  app.post('/api/projects/:projectId/code-search', async req => {
    const user = requestUser(req);
    const { projectId } = projectParams.parse(req.params);
    await requireProjectRole(user, projectId, 'viewer');
    const body = codeSearchBody.parse(req.body);
    return { ok: true, ...(await searchProjectCode(projectId, body.q, body.limit)) };
  });

  // 文件依赖图的某一层（dir 为代码库内的目录，空 = 根目录）
  app.get(base + '/file-graph', async req => {
    const user = requestUser(req);
    const { projectId, repoId } = repoParams.parse(req.params);
    await requireProjectRole(user, projectId, 'viewer');
    const { dir } = dirQuery.parse(req.query ?? {});
    return { ok: true, ...(await fileGraph(projectId, repoId, dir ?? '')) };
  });

  // 某文件内的符号
  app.get(base + '/file-symbols', async req => {
    const user = requestUser(req);
    const { projectId, repoId } = repoParams.parse(req.params);
    await requireProjectRole(user, projectId, 'viewer');
    const { path } = pathQuery.parse(req.query ?? {});
    // REQ-2026-1706 D2：spread 透传 items/total/truncated（items 字段名与内容不变，additive）
    return { ok: true, ...(await fileSymbols(projectId, repoId, path)) };
  });

  // 调用关系图
  app.get(base + '/call-graph', async req => {
    const user = requestUser(req);
    const { projectId, repoId } = repoParams.parse(req.params);
    await requireProjectRole(user, projectId, 'viewer');
    const q = callQuery.parse(req.query ?? {});
    return { ok: true, ...(await callGraph(projectId, repoId, q.node, q.depth, q.direction)) };
  });

  // 类关系图
  app.get(base + '/type-graph', async req => {
    const user = requestUser(req);
    const { projectId, repoId } = repoParams.parse(req.params);
    await requireProjectRole(user, projectId, 'viewer');
    const { node } = typeQuery.parse(req.query ?? {});
    return { ok: true, ...(await typeGraph(projectId, repoId, node)) };
  });

  // 按名称搜索本代码库内的符号
  app.get(base + '/search', async req => {
    const user = requestUser(req);
    const { projectId, repoId } = repoParams.parse(req.params);
    await requireProjectRole(user, projectId, 'viewer');
    const { q } = searchQuery.parse(req.query ?? {});
    return { ok: true, items: await searchSymbols(projectId, repoId, q) };
  });

  // 符号源码
  app.get(base + '/nodes/:nodeId/source', async req => {
    const user = requestUser(req);
    const { projectId, repoId, nodeId } = nodeParams.parse(req.params);
    await requireProjectRole(user, projectId, 'viewer');
    return { ok: true, ...(await nodeSource(projectId, repoId, nodeId)) };
  });
}
