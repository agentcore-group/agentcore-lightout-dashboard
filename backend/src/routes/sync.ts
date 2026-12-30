import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  syncGitlabRepos, syncAgentcoreAgents,
  syncYunxiaoRepos, syncYunxiaoPipelines,
  syncCodeartsRepos, syncCodeartsResources, listCodeartsRuns,
  syncGiteaFamilyRepos,
  createGitlabRepo, createYunxiaoRepo,
  getSnapshot, type SnapshotMeta,
  listFlowPipelineRuns, runFlowPipeline, getFlowPipelineRunLog,
} from '../services/sync-service';

/** 通用快照响应 */
function snapOut(snap: Awaited<ReturnType<typeof getSnapshot>>) {
  return {
    items: snap ? snap.data : null,
    syncedAt: snap?.meta.syncedAt ?? null,
    lastError: snap?.meta.lastError ?? null,
  };
}

/** 同步后响应：回读快照（meta.key 为实际写入的快照 key） */
async function syncOut(meta: SnapshotMeta) {
  return { ok: true, ...(await snapOut(await getSnapshot(meta.key))), itemCount: meta.itemCount, upserted: meta.upserted };
}

/** M2 只读同步：快照读取 + 手动触发同步；?instance= 指定实例（缺省 = 各系统默认实例） */
export default async function syncRoutes(app: FastifyInstance): Promise<void> {

  // 读取快照（未同步过返回 items:null，前端据此触发首次同步）
  app.get('/api/repos', async req => {
    const instance = (req.query as { instance?: string }).instance?.trim() || undefined;
    return snapOut(await getSnapshot(instance ?? 'gitlab'));
  });

  app.post('/api/repos/sync', async req => {
    const instance = (req.query as { instance?: string }).instance?.trim() || undefined;
    const meta = await syncGitlabRepos(instance);
    return await syncOut(meta);
  });

  // 创建代码库：GitLab 项目 / 云效 Codeup 仓库；创建成功后自动同步快照
  const createRepoBody = z.object({
    source: z.enum(['codeup', 'gitlab']).default('gitlab'),
    instance: z.string().trim().max(64).optional(),
    name: z.string().trim().min(1, '代码库名称不能为空').max(100),
    path: z.string().trim().max(100).optional(),
    description: z.string().trim().max(500).optional(),
    visibility: z.enum(['private', 'internal', 'public']).default('private'),
  });
  app.post('/api/repos/create', async req => {
    const body = createRepoBody.parse(req.body);
    const input = { name: body.name, path: body.path, description: body.description, visibility: body.visibility };
    const r = body.source === 'codeup'
      ? await createYunxiaoRepo(body.instance, input)
      : await createGitlabRepo(body.instance, input);
    return { ok: true, repo: r.repo, syncError: r.syncError };
  });

  app.get('/api/agents', async req => {
    const instance = (req.query as { instance?: string }).instance?.trim() || undefined;
    return snapOut(await getSnapshot(instance ?? 'agentcore'));
  });

  app.post('/api/agents/sync', async req => {
    const instance = (req.query as { instance?: string }).instance?.trim() || undefined;
    const meta = await syncAgentcoreAgents(instance);
    return await syncOut(meta);
  });

  /* ---------------- 云效标准版实例（Codeup / Flow） ---------------- */
  /* 需求无 pull 同步端点：外部需求仅经 Webhook（routes/requirement-webhooks.ts）接收入库 */

  app.get('/api/codeup/repos', async req => {
    const instance = (req.query as { instance?: string }).instance?.trim() || undefined;
    return snapOut(await getSnapshot(instance ?? 'codeup'));
  });

  app.post('/api/codeup/repos/sync', async req => {
    const instance = (req.query as { instance?: string }).instance?.trim() || undefined;
    const meta = await syncYunxiaoRepos(instance);
    return await syncOut(meta);
  });

  /* ---------------- 华为 CodeArts（只读导入：代码库 / 流水线 / 构建） ---------------- */

  app.get('/api/codearts/repos', async req => {
    const instance = (req.query as { instance?: string }).instance?.trim() || undefined;
    return snapOut(await getSnapshot(instance ?? 'codearts'));
  });

  app.post('/api/codearts/repos/sync', async req => {
    const instance = (req.query as { instance?: string }).instance?.trim() || undefined;
    return await syncOut(await syncCodeartsRepos(instance));
  });

  /* ---------------- REQ-2026-1729：Gitea / Forgejo（只读导入：仓库快照，响应与 GitLab 同构） ---------------- */

  app.get('/api/gitea/repos', async req => {
    const instance = (req.query as { instance?: string }).instance?.trim() || undefined;
    return snapOut(await getSnapshot(instance ?? 'gitea'));
  });

  app.post('/api/gitea/repos/sync', async req => {
    const instance = (req.query as { instance?: string }).instance?.trim() || undefined;
    return await syncOut(await syncGiteaFamilyRepos('gitea', instance));
  });

  app.get('/api/forgejo/repos', async req => {
    const instance = (req.query as { instance?: string }).instance?.trim() || undefined;
    return snapOut(await getSnapshot(instance ?? 'forgejo'));
  });

  app.post('/api/forgejo/repos/sync', async req => {
    const instance = (req.query as { instance?: string }).instance?.trim() || undefined;
    return await syncOut(await syncGiteaFamilyRepos('forgejo', instance));
  });

  app.get('/api/codearts/pipelines', async req => {
    const instance = (req.query as { instance?: string }).instance?.trim() || 'codearts';
    return snapOut(await getSnapshot(instance + ':pipelines'));
  });

  app.post('/api/codearts/pipelines/sync', async req => {
    const instance = (req.query as { instance?: string }).instance?.trim() || undefined;
    return await syncOut(await syncCodeartsResources(instance));
  });

  // 某 CodeArts 流水线/构建任务的运行记录（详情页实时只读拉取；id = ca-p-* / ca-b-*）
  app.get('/api/codearts/resources/:id/runs', async req => {
    const id = z.string().regex(/^ca-[pb]-[A-Za-z0-9_-]{1,64}$/, 'CodeArts 资源 ID 非法')
      .parse((req.params as { id: string }).id);
    const instance = (req.query as { instance?: string }).instance?.trim() || undefined;
    return { items: await listCodeartsRuns(id, instance) };
  });

  app.get('/api/flow/pipelines', async req => {
    const instance = (req.query as { instance?: string }).instance?.trim() || undefined;
    return snapOut(await getSnapshot(instance ?? 'flow'));
  });

  app.post('/api/flow/pipelines/sync', async req => {
    const instance = (req.query as { instance?: string }).instance?.trim() || undefined;
    const meta = await syncYunxiaoPipelines(instance);
    return await syncOut(meta);
  });

  // 某 Flow 流水线的运行记录（详情页实时拉取；pipelineId = 云效 Flow 数字 id；?instance= 指定实例）
  app.get('/api/flow/pipelines/:id/runs', async req => {
    const id = z.coerce.number().int().positive().parse((req.params as { id: string }).id);
    const instance = (req.query as { instance?: string }).instance?.trim() || undefined;
    return { items: await listFlowPipelineRuns(id, instance) };
  });

  // REQ-2026-1550（设计 §3）：失败运行只读日志——仅 failed 运行按需拉取（服务层运行详情二次守卫），
  // 失败 job 定位 + 尾部截断 + 短 TTL 内存缓存；响应白名单 DTO，不含 PAT/凭证；?instance= 语义与 runs 端点一致
  app.get('/api/flow/pipelines/:id/runs/:runId/log', async req => {
    const p = z.object({
      id: z.coerce.number().int().positive(),
      runId: z.coerce.number().int().positive(),
    }).parse(req.params);
    const q = z.object({
      instance: z.string().trim().max(64).optional(),
      jobId: z.coerce.number().int().positive().optional(),
    }).parse(req.query);
    return await getFlowPipelineRunLog(p.id, p.runId, q.instance, q.jobId);
  });

  // 立即运行（真实触发云效 Flow 流水线：POST /oapi/v1/flow/pipelines/{id}/runs 创建新运行）
  app.post('/api/flow/pipelines/:id/run', async req => {
    const id = z.coerce.number().int().positive().parse((req.params as { id: string }).id);
    const instance = (req.query as { instance?: string }).instance?.trim() || undefined;
    const pipelineRunId = await runFlowPipeline(id, instance);
    return { ok: true, pipelineRunId, detail: `已触发云效 Flow 运行（#${pipelineRunId}），状态将在运行记录中同步` };
  });
}
