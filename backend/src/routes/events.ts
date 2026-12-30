import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requestUser, requireProjectRole } from '../auth-context';
import { getProject } from '../services/project-service';
import { getProjectFeed } from '../services/project-feed-service';
import { listGlobalEvents } from '../services/event-service';
import { getSnapshot } from '../services/sync-service';
import { recordEvent, syncNow } from '../services/poller-service';
import { listBuilds, listJobParameters } from '../adapters/jenkins';
import { listIntegrations, openStoredSecrets } from '../services/integration-service';
import { matchWebhookInstance } from '../services/webhook-service';
import { AdapterError } from '../domain/ports';

/** M3 实时事件：流水线快照、事件流、webhook 接收端；?instance= 指定实例（缺省 = 默认实例） */
function qInstance(q: { instance?: string }, fallback: string): string {
  return q.instance?.trim() || fallback;
}

export default async function eventRoutes(app: FastifyInstance): Promise<void> {

  // 流水线快照（轮询引擎持续刷新，按实例隔离；未同步过返回 items:null）
  app.get('/api/pipelines', async req => {
    const inst = qInstance(req.query as { instance?: string }, 'jenkins');
    const snap = await getSnapshot(inst);
    return {
      items: snap ? snap.data : null,
      syncedAt: snap?.meta.syncedAt ?? null,
      lastError: snap?.meta.lastError ?? null,
      instance: inst,
    };
  });

  // 手动立即轮询一轮（同步按钮；多实例引擎全量轮询，返回指定实例的快照）
  app.post('/api/pipelines/sync', async req => {
    const inst = qInstance(req.query as { instance?: string }, 'jenkins');
    await syncNow();
    const snap = await getSnapshot(inst);
    return { ok: true, syncedAt: snap?.meta.syncedAt ?? null, items: snap?.data ?? { jobs: [] } };
  });

  // 某 Job 的运行记录（详情页打开时实时拉取）
  app.get('/api/pipelines/:job/runs', async req => {
    const { job } = req.params as { job: string };
    const ctx = await jenkinsCtx(qInstance(req.query as { instance?: string }, 'jenkins'));
    if (!ctx) return { items: [], reason: 'Jenkins 尚未接入或凭证不可用' };
    const builds = await listBuilds(ctx.base, ctx.secrets.username, ctx.secrets.apiToken, job, 10).catch(
      () => [] as Awaited<ReturnType<typeof listBuilds>>);
    return { items: builds };
  });

  // 某 Job 的参数定义（立即运行弹窗预填；参数化 Job 返回参数列表，非参数化 / 拉取失败返回空数组）
  app.get('/api/pipelines/:job/params', async req => {
    const { job } = req.params as { job: string };
    const ctx = await jenkinsCtx(qInstance(req.query as { instance?: string }, 'jenkins'));
    if (!ctx) return { items: [], reason: 'Jenkins 尚未接入或凭证不可用' };
    const items = await listJobParameters(ctx.base, ctx.secrets.username, ctx.secrets.apiToken, job).catch(
      () => [] as Awaited<ReturnType<typeof listJobParameters>>);
    return { items };
  });

  // 立即运行（真实触发 Jenkins 远程构建：参数化 Job 走 /buildWithParameters，否则 /build；API Token 豁免 crumb）
  app.post('/api/pipelines/:job/trigger', async (req, reply) => {
    const { job } = req.params as { job: string };
    const ctx = await jenkinsCtx(qInstance(req.query as { instance?: string }, 'jenkins'));
    if (!ctx) return reply.code(422).send({ ok: false, detail: 'Jenkins 尚未接入：请先在「系统配置」接入 Jenkins' });
    const auth = `Basic ${Buffer.from(ctx.secrets.username + ':' + ctx.secrets.apiToken).toString('base64')}`;
    const jobPath = `${ctx.base}/job/${encodeURIComponent(job)}`;
    const body = (req.body ?? {}) as { params?: Record<string, unknown> };

    // 探测是否参数化 Job：参数化 Job 直接 POST /build 会被 Jenkins 拒绝（400 Nothing is submitted）
    let parameterized = false;
    const metaRes = await fetch(`${jobPath}/api/json?tree=property[parameterDefinitions[name]]`, {
      headers: { Authorization: auth, Accept: 'application/json' },
      signal: AbortSignal.timeout(10000),
    }).catch(() => null);
    if (metaRes?.ok) {
      const meta = (await metaRes.json().catch(() => null)) as { property?: Array<{ parameterDefinitions?: unknown[] }> } | null;
      parameterized = (meta?.property ?? []).some(p => Array.isArray(p.parameterDefinitions) && p.parameterDefinitions.length > 0);
    }

    const params: Array<{ name: string; value: string }> = [];
    for (const [name, value] of Object.entries(body.params ?? {})) {
      if (value !== undefined && value !== null) params.push({ name, value: String(value) });
    }
    const res = await fetch(`${jobPath}/${parameterized ? 'buildWithParameters' : 'build'}`, {
      method: 'POST',
      headers: {
        Authorization: auth,
        ...(parameterized ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
      },
      ...(parameterized
        ? { body: new URLSearchParams({ json: JSON.stringify({ parameter: params }), ...Object.fromEntries(params.map(p => [p.name, p.value])) }).toString() }
        : {}),
      signal: AbortSignal.timeout(10000),
    }).catch(e => { throw new AdapterError('Jenkins 不可达：' + (e instanceof Error ? e.message : String(e))); });
    if (res.status === 201 || res.status === 200) {
      return { ok: true, detail: 'Jenkins 已接受（HTTP ' + res.status + '），构建排队中，状态将在 20s 内同步' };
    }
    throw new AdapterError(`Jenkins 触发返回 ${res.status}：${(await res.text()).slice(0, 160)}`);
  });

  // 事件流（最新在前）
  app.get('/api/events', async req => {
    const limit = Math.min(Number((req.query as { limit?: string }).limit ?? 50) || 50, 200);
    // REQ-2026-1743 P1-C：跳层直查收敛到 event-service（SQL/排序/limit/映射逐字不变）
    return { items: await listGlobalEvents(limit) };
  });

  // REQ-2026-1521（UI-01 G2）：产线动态时间轴（项目级聚合，首页区域五 + 全部动态抽屉）。
  // 纯 DB + 内存观测缓存，零远程零写入；viewer 门禁；项目不存在 404（先于 403，仿草稿端点先例）。
  // limit 1..100 缺省 20；before 可选 ISO datetime（时间游标，上一页 nextBefore 原样回传）。
  const feedIdParam = z.object({ id: z.coerce.number().int().positive() });
  const feedQuery = z.object({
    limit: z.coerce.number().int().min(1).max(100).default(20),
    before: z.string().datetime({ offset: true }).optional(),
  });
  app.get('/api/projects/:id/feed', async (req, reply) => {
    const { id } = feedIdParam.parse(req.params);
    const q = feedQuery.parse(req.query);
    const exists = await getProject(id).then(() => true).catch(() => false);
    if (!exists) return reply.code(404).send({ ok: false, detail: '项目不存在' });
    await requireProjectRole(requestUser(req), id, 'viewer');
    const before = q.before ? new Date(q.before) : undefined;
    return { ok: true, ...(await getProjectFeed(id, { limit: q.limit, before })) };
  });

  // webhook 接收端（生产形态：平台具公网入口时由 GitLab 直接推送；与轮询写入同一张表，uniq 防重）
  app.post('/api/webhooks/gitlab', async (req, reply) => {
    const token = String(req.headers['x-gitlab-token'] ?? '');
    const inst = await matchWebhookInstance('gitlab', token);
    if (!inst) return reply.code(401).send({ ok: false, detail: 'X-Gitlab-Token 验签失败' });
    const body = req.body as {
      object_kind?: string;
      project?: { id?: number; path_with_namespace?: string };
      commits?: Array<{ id?: string; message?: string; title?: string; timestamp?: string; author?: { name?: string } }>;
    };
    if (body.object_kind !== 'push' || !body.project?.id) return { ok: true, skipped: true };
    const refKey = `${inst}:project:${body.project.id}`; // 带实例名：不同实例 project id 互不冲突
    for (const c of body.commits ?? []) {
      await recordEvent({
        source: 'gitlab', eventType: 'push', refKey,
        title: `${String(c.id ?? '').slice(0, 7)} ${c.title ?? c.message ?? ''}`.trim(),
        status: null, buildNo: null, durationMs: null,
        payload: { hash: c.id, msg: c.title ?? c.message, author: c.author?.name, time: c.timestamp, via: 'webhook', instance: inst },
        occurredAt: c.timestamp ? new Date(c.timestamp) : new Date(),
      }).catch(() => undefined);
    }
    return { ok: true, commits: (body.commits ?? []).length };
  });

  // webhook 接收端（Jenkins：当前无插件推送，约定 payload {job,number,status,durationMs,timestamp}；验签用 X-Jenkins-Token）
  app.post('/api/webhooks/jenkins', async (req, reply) => {
    const token = String(req.headers['x-jenkins-token'] ?? '');
    const inst = await matchWebhookInstance('jenkins', token);
    if (!inst) return reply.code(401).send({ ok: false, detail: 'X-Jenkins-Token 验签失败' });
    const body = req.body as { job?: string; number?: number; status?: string; durationMs?: number; timestamp?: number };
    if (!body.job || !body.number) return { ok: true, skipped: true };
    await recordEvent({
      source: 'jenkins', eventType: 'build', refKey: `${inst}:job:${body.job}`,
      title: `${body.job} #${body.number}`, status: String(body.status ?? 'success'),
      buildNo: body.number, durationMs: body.durationMs ?? null,
      payload: { ...body, via: 'webhook', instance: inst },
      occurredAt: body.timestamp ? new Date(body.timestamp) : new Date(),
    });
    return { ok: true };
  });
}

/**
 * webhook 验签（多实例）：token 与该系统类型下某实例在 app_setting.webhook_secrets 中的 secret 匹配，
 * 返回实例名（refKey 归属该实例）。统一实现见 services/webhook-service.ts（支持 gitlab | jenkins | jira | yunxiao）。
 */

/** 指定实例的 Jenkins 已连接时返回 base + 解密凭证；否则 null */
async function jenkinsCtx(instance?: string): Promise<{ base: string; secrets: Record<string, string> } | null> {
  const inst = instance || 'jenkins';
  const all = await listIntegrations();
  const it = all.find(x => x.key === 'jenkins' && x.name === inst);
  if (!it || it.status !== 'connected') return null;
  const secrets = await openStoredSecrets(inst);
  if (!secrets) return null;
  return { base: String(it.config.baseUrl ?? '').replace(/\/+$/, ''), secrets };
}
