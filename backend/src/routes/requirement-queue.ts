import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { requestUser, requireProjectRole } from '../auth-context';
import { AdapterError } from '../domain/ports';
import { findRequirement } from '../services/requirement-service';
import { advanceProject, pollQueueOnce } from '../services/queue-advance';
import { cancelQueueEntry, removeQueueEntry, reorderQueueEntry, retryQueueEntry } from '../services/queue-admin';
import { dispatchQueueEntryNow } from '../services/queue-dispatch';
import { enqueueRequirement } from '../services/queue-enqueue';
// REQ-2026-1764（设计 D2/D4）：队列动作语义标注 + 操作者透传
import { annotateAudit, userActor } from '../services/audit-service';
import {
  getAutoReviewEnabled, getQueueMaxParallel, setAutoReviewEnabled, setQueueMaxParallel,
  setLeaseWaitResponseWindowMs, RESPONSE_WINDOW_MIN_MS, RESPONSE_WINDOW_MAX_MS,
} from '../services/queue-settings';
import { findQueueEntry, listQueue, listQueueSlim, queueDtoSlimEnabled } from '../services/queue-store';
import {
  addManualDependency, adjustDependencyStrength, analyzeQueueEntry, findDependency, releaseDependency,
} from '../services/requirement-dependency-service';
// REQ-2026-1555（设计 §3.6）：队列响应增 pauseState（队列弹框 10s 轮询 banner 口径）
import { getPauseInfo, getProjectPauseState } from '../services/project-pause-service';
// 周期优化（2026-12-17 依赖保鲜设计 §4）：配置读写 + 手动触发
import {
  getDepRefreshSettings, refreshProjectDependencies, setDepRefreshSettings,
} from '../services/dependency-freshness-service';
// REQ-2026-1596（设计 §1.2）：队列并发诊断（只读组装，零写副作用）
import { getQueueDiagnostics } from '../services/queue-diagnostics-service';
// REQ-2026-1688（设计 §3）：需求依赖影响图（只读组装，零写副作用；additive 端点）
import { getDependencyGraphOverview, getDependencyGraphNeighborhood } from '../services/queue-dependency-graph-service';
// REQ-2026-1679（设计 §2.1）：等待时长分布与饥饿预警（纯观测；阈值独立键，无 advanceProject 副作用）
import {
  getQueueWaitStats, setWaitStatsThresholdHours, STARVATION_MIN_HOURS, STARVATION_MAX_HOURS,
} from '../services/queue-wait-stats-service';

const projectIdParam = z.object({ projectId: z.coerce.number().int().positive() });
const entryIdParam = z.object({
  projectId: z.coerce.number().int().positive(),
  entryId: z.coerce.number().int().positive(),
});
const depIdParam = z.object({
  projectId: z.coerce.number().int().positive(),
  depId: z.coerce.number().int().positive(),
});
const addDepBody = z.object({ dependsOnRequirementId: z.coerce.number().int().positive() });
const queueSettingsBody = z.object({ maxParallel: z.number().int().min(1).max(10) });
// REQ-2026-1679（设计 §2.1）：历史区间查询（可选 ISO 8601 带时区；跨字段校验在 resolveWaitStatsRange，违反 400）
const waitStatsQuery = z.object({
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
});
// REQ-2026-1679（设计 D7）：饥饿阈值 1–168 小时整数（缺省 24 读时回落）
const waitStatsSettingsBody = z.object({
  starvationHours: z.number().int().min(STARVATION_MIN_HOURS).max(STARVATION_MAX_HOURS),
});

/** 手动重新分析依赖时最多等待的时间：索引就绪时很快出结果，否则先返回「分析中」由界面轮询 */
const ANALYZE_WAIT_MS = 8000;

/* ==================== REQ-2026-1743 P1-A：条件请求（契约 §6.3，选 ETag 协商） ====================
 * list/diagnostics/wait-stats 三读端点：响应体紧凑序列化一次 → 弱 ETag W/"<sha256-16>"；
 * 客户端 If-None-Match 命中 → 304 空正文（PollHub 10s 批未变拍零传输）；变化 → 200 全量。
 * 预序列化字符串以 application/json 直发（Fastify 不再二次序列化），与改前对象直返的
 * JSON.stringify 字节逐字一致（全量兼容口径不变）。写后失效语义由 FE api.js 写钩子承接（不变）。
 * 开关：HD_QUEUE_ETAG=0 → 关闭协商（无 ETag 头、恒 200），逐字回退改前行为。 */
function queueEtagEnabled(): boolean { return process.env.HD_QUEUE_ETAG !== '0'; }
function queueEtagOf(body: string): string {
  return 'W/"' + createHash('sha256').update(body, 'utf8').digest('hex').slice(0, 16) + '"';
}
/** If-None-Match 匹配（RFC 7232：逗号分隔多值任一命中或 * 即匹配；弱比较 W/ 前缀同值视为命中） */
function ifNoneMatchHit(header: string | undefined, tag: string): boolean {
  if (!header) return false;
  return header.split(',').some(v => {
    const t = v.trim();
    return t === '*' || t === tag || t.replace(/^W\//, '') === tag.replace(/^W\//, '');
  });
}
async function sendQueueConditional(req: FastifyRequest, reply: FastifyReply, payload: unknown): Promise<FastifyReply> {
  const body = JSON.stringify(payload);
  if (!queueEtagEnabled()) return reply.type('application/json').send(body);
  const tag = queueEtagOf(body);
  if (ifNoneMatchHit(req.headers['if-none-match'] as string | undefined, tag)) {
    reply.code(304).header('etag', tag);
    return reply.send();
  }
  reply.header('etag', tag);
  return reply.type('application/json').send(body);
}

/** 需求管理队列：入队（/requirements/:id/send-team 也走这里）+ 查看 + 调整顺序 + 退出队列 + 重试 + 立即派发 + 依赖管理 */
export default async function requirementQueueRoutes(app: FastifyInstance): Promise<void> {

  // 队列列表（一个项目一个队列，按 position 升序；含依赖分析结果、依赖关系与并行上限）
  // REQ-2026-1489：浏览放开到任意被授权成员（viewer 级）
  // REQ-2026-1498：响应增 autoReviewEnabled（项目级自动复盘开关，缺省开启，设计 §2.6）
  // REQ-2026-1555：响应增 pauseState（产线暂停态，additive；队列弹框 pause banner 数据源，设计 §3.6）
  // REQ-2026-1743 P1-A（契约 §6.1）：缺省列表态 slim DTO（deps 省略 evidence/footprint top-3 path）；
  // ?full=1 或 HD_QUEUE_DTO_SLIM=0 → 与现状逐字节一致的全量 DTO（旧客户端/外部消费零回归）。
  // 操作响应（analyze/依赖增删/升降级）与单条目路径不受影响（操作语义冻结）。
  const queueListQuery = z.object({ full: z.enum(['0', '1']).optional() });
  app.get('/api/projects/:projectId/requirement-queue', async (req, reply) => {
    const user = requestUser(req);
    const { projectId } = projectIdParam.parse(req.params);
    const { full } = queueListQuery.parse(req.query ?? {});
    await requireProjectRole(user, projectId, 'viewer');
    // 热点拆分（设计 §6）：pauseOwner/refactorPlanId/refactorEntryId additive 透传（banner 区分渲染用）
    const pauseInfo = await getPauseInfo(projectId);
    const slim = queueDtoSlimEnabled() && full !== '1';
    // REQ-2026-1743 P1-A（契约 §6.3）：ETag 协商（未变 304 空正文；HD_QUEUE_ETAG=0 回退恒 200）
    return sendQueueConditional(req, reply, {
      ok: true, items: slim ? await listQueueSlim(projectId) : await listQueue(projectId),
      maxParallel: await getQueueMaxParallel(projectId),
      autoReviewEnabled: await getAutoReviewEnabled(projectId),
      pauseState: await getProjectPauseState(projectId),
      pauseOwner: pauseInfo.owner,
      refactorPlanId: pauseInfo.planId,
      refactorEntryId: pauseInfo.entryId,
    });
  });

  // REQ-2026-1743 P1-A（契约 §6.2，additive）：依赖依据下钻——列表态 slim 省略的 evidence 与全量
  // footprint 按需取数（FE openDepEvidence 弹框打开时拉取；viewer 级与列表同权限）。
  // 单依赖 GET 最小契约（批量变体按消费面后续评估）；404/422 语义与既有队列端点一致
  // （条目/依赖不存在 → AdapterError 422，与 analyze/release 同口径）；zod 非法 depId → 400。
  const depEvidenceQuery = z.object({ depId: z.coerce.number().int().positive() });
  app.get('/api/projects/:projectId/requirement-queue/entries/:entryId/dependency-evidence', async req => {
    const user = requestUser(req);
    const { projectId, entryId } = entryIdParam.parse(req.params);
    const { depId } = depEvidenceQuery.parse(req.query ?? {});
    await requireProjectRole(user, projectId, 'viewer');
    // findQueueEntry 校验项目归属（跨项目条目 → null）；单条目路径恒全量 DTO（含 evidence）
    const entry = await findQueueEntry(projectId, entryId);
    if (!entry) throw new AdapterError('队列条目不存在');
    const dep = entry.deps.find(d => d.id === depId);
    if (!dep) throw new AdapterError('依赖关系不存在或不属于当前项目');
    return { ok: true, evidence: dep.evidence, footprint: entry.footprint };
  });

  // REQ-2026-1596：队列并发诊断（只读，viewer 级与列表同权限；零写副作用，设计 §2.6）
  // 并发概览计数 + 多因瓶颈归类 + 前置需求影响闭包；错误经全局 handler（400/401/403/500 与列表一致）
  app.get('/api/projects/:projectId/requirement-queue/diagnostics', async (req, reply) => {
    const user = requestUser(req);
    const { projectId } = projectIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'viewer');
    // REQ-2026-1743 P1-A（契约 §6.3）：ETag 协商同列表口径
    return sendQueueConditional(req, reply, { ok: true, ...(await getQueueDiagnostics(projectId)) });
  });

  // REQ-2026-1688：需求依赖影响图（只读，viewer 级与 diagnostics 同权限；零写副作用，设计 §3）
  app.get('/api/projects/:projectId/requirement-queue/dependency-graph', async req => {
    const user = requestUser(req);
    const { projectId } = projectIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'viewer');
    return { ok: true, ...(await getDependencyGraphOverview(projectId)) };
  });
  app.get('/api/projects/:projectId/requirement-queue/dependency-graph/neighborhood', async req => {
    const user = requestUser(req);
    const { projectId } = projectIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'viewer');
    const { requirementId } = z.object({ requirementId: z.coerce.number().int().positive() }).parse(req.query);
    return { ok: true, ...(await getDependencyGraphNeighborhood(projectId, requirementId)) };
  });

  // REQ-2026-1679：队列等待时长分布与饥饿预警（viewer 级与诊断同权限；纯观测——观测对账仅写
  // requirement_queue_wait_segment 观测表且 best-effort，零调度/外部副作用，设计 §2.5 红线）
  app.get('/api/projects/:projectId/requirement-queue/wait-stats', async (req, reply) => {
    const user = requestUser(req);
    const { projectId } = projectIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'viewer');
    const q = waitStatsQuery.parse(req.query ?? {});
    // REQ-2026-1743 P1-A（契约 §6.3）：ETag 协商同列表口径（观测对账 best-effort 写为端点自身行为，
    // 先于协商发生，语义不变——304 仅省传输，不省观测）
    return sendQueueConditional(req, reply, { ok: true, ...(await getQueueWaitStats(projectId, q)) });
  });

  // 入队（重复入队返回 422）；REQ-2026-1489：developer 级 + 需求必须属于路径项目
  //（enqueueRequirement 按需求自身项目入队，跨项目携带 requirementId 在此拒绝，避免借道越权）
  app.post('/api/projects/:projectId/requirement-queue', async req => {
    const user = requestUser(req);
    const { projectId } = projectIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'developer');
    const body = z.object({ requirementId: z.coerce.number().int().positive() }).parse(req.body ?? {});
    const row = await findRequirement(String(body.requirementId));
    if (!row) throw new AdapterError(`需求 ${body.requirementId} 不存在`);
    if (Number(row.project_id) !== projectId) throw new AdapterError('需求不属于当前项目');
    const r = await enqueueRequirement(String(body.requirementId), { operator: userActor(user) });
    annotateAudit(req, { action: 'queue.enqueue', resourceType: 'requirement', resourceId: String(body.requirementId), projectId, detail: { entryId: r.entry.id } });
    return { ok: true, ...r, maxParallel: await getQueueMaxParallel(projectId) };
  });

  // 并行上限（一个项目同时执行的团队任务数）；REQ-2026-1489 设计 D1：归队列操作类，developer 级
  app.put('/api/projects/:projectId/requirement-queue/queue-settings', async req => {
    const user = requestUser(req);
    const { projectId } = projectIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'developer');
    const body = queueSettingsBody.parse(req.body ?? {});
    await setQueueMaxParallel(projectId, body.maxParallel);
    // 上调后可能有条目满足派发条件，立即推进一次
    void advanceProject(projectId).catch(() => undefined);
    return { ok: true, maxParallel: body.maxParallel };
  });

  // REQ-2026-1498：项目级自动复盘开关（设计 §2.6）——developer 级（与 queue-settings 同口径，1489 D1）；
  // 独立 app_setting 键 auto_review:p<id>，不触碰 queue_settings 等既有键值；
  // 无 advanceProject 副作用（开关不影响派发调度，与并行上限上调不同）；每次收敛实时读库，切换即生效
  app.put('/api/projects/:projectId/requirement-queue/auto-review-settings', async req => {
    const user = requestUser(req);
    const { projectId } = projectIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'developer');
    const body = z.object({ enabled: z.boolean() }).parse(req.body ?? {});
    await setAutoReviewEnabled(projectId, body.enabled);
    return { ok: true, autoReviewEnabled: body.enabled };
  });

  // REQ-2026-1679：饥饿阈值配置（developer 级与 queue-settings/auto-review-settings 同口径；
  // 独立 app_setting 键 queue_wait_stats:p<id>，无 advanceProject 副作用——阈值仅影响标红不影响调度，设计 D7）
  app.put('/api/projects/:projectId/requirement-queue/wait-stats-settings', async req => {
    const user = requestUser(req);
    const { projectId } = projectIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'developer');
    const body = waitStatsSettingsBody.parse(req.body ?? {});
    await setWaitStatsThresholdHours(projectId, body.starvationHours);
    return { ok: true, starvationHours: body.starvationHours };
  });

  // REQ-2026-1763（D9/§6.2）：租约等待响应窗口配置（developer 级与 queue-settings/auto-review-settings 同口径；
  // 独立 app_setting 键 lease_wait_settings:p<id>，物理隔离既有键；无 advanceProject 副作用——
  // 窗口仅影响等待回收节奏，不影响派发调度；sweep 每轮实时读，切换即生效）
  app.put('/api/projects/:projectId/requirement-queue/lease-wait-settings', async req => {
    const user = requestUser(req);
    const { projectId } = projectIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'developer');
    const body = z.object({
      responseWindowMs: z.number().int().min(RESPONSE_WINDOW_MIN_MS).max(RESPONSE_WINDOW_MAX_MS),
    }).parse(req.body ?? {});
    await setLeaseWaitResponseWindowMs(projectId, body.responseWindowMs);
    return { ok: true, responseWindowMs: body.responseWindowMs };
  });

  // 调整 pending 条目顺序（toPosition = 0 起的新索引）
  app.post('/api/projects/:projectId/requirement-queue/:entryId/move', async req => {
    const user = requestUser(req);
    const { projectId, entryId } = entryIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'developer');
    const body = z.object({ toPosition: z.number().int().min(0) }).parse(req.body ?? {});
    await reorderQueueEntry(projectId, entryId, body.toPosition);
    annotateAudit(req, { action: 'queue.move', resourceType: 'queue_entry', resourceId: String(entryId), projectId, detail: { toPosition: body.toPosition } });
    return { ok: true };
  });

  // 退出队列（sent 执行中不可退出，须先取消任务；REQ-2026-1500 文案口径，DELETE 语义不变）
  app.delete('/api/projects/:projectId/requirement-queue/:entryId', async req => {
    const user = requestUser(req);
    const { projectId, entryId } = entryIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'developer');
    const entry = await findQueueEntry(projectId, entryId); // 退出前取需求 id（审计 detail；不存在时下方服务层原样 422）
    await removeQueueEntry(projectId, entryId);
    annotateAudit(req, { action: 'queue.remove', resourceType: 'queue_entry', resourceId: String(entryId), projectId, detail: { requirementId: entry?.requirementId ?? null } });
    return { ok: true };
  });

  // 失败重试（reset pending 后自动推进）
  app.post('/api/projects/:projectId/requirement-queue/:entryId/retry', async req => {
    const user = requestUser(req);
    const { projectId, entryId } = entryIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'developer');
    const r = await retryQueueEntry(projectId, entryId, userActor(user));
    annotateAudit(req, { action: 'queue.retry', resourceType: 'queue_entry', resourceId: String(entryId), projectId, detail: { requirementId: r.requirementId ?? null } });
    return { ok: true, ...r };
  });

  // 取消任务（REQ-2026-1468）：仅 sent 且 taskId 已回写的条目可取消（服务端不限 blocked，前端按钮仅 blocked 展示）；
  // 调 AgentTeams 取消顶层任务 → 队列收敛 cancelled + 需求回退「待评审」可重新入队；失败 422 条目原状。
  // reason 可选（≤200 字）；idempotentReplay=true 表示已被并发收敛/幂等重放，按现状返回不重复写事件
  app.post('/api/projects/:projectId/requirement-queue/:entryId/cancel', async req => {
    const user = requestUser(req);
    const { projectId, entryId } = entryIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'developer');
    const body = z.object({ reason: z.string().trim().max(200).optional() }).parse(req.body ?? {});
    const r = await cancelQueueEntry(projectId, entryId, {
      reason: body.reason,
      operator: { id: user.id, username: user.username },
    });
    // REQ-2026-1764：取消审计（既有 operator 事件链路逐字不动；此处补统一审计行）
    annotateAudit(req, {
      action: 'queue.cancel', resourceType: 'queue_entry', resourceId: String(entryId), projectId,
      detail: { requirementId: r.entry.requirementId, taskId: r.taskId, ...(body.reason ? { reason: body.reason } : {}), idempotentReplay: r.idempotentReplay },
    });
    return { ok: true, ...r };
  });

  // 立即派发（REQ-2026-1015）：pending 条目直接发送团队 TL（越过排队顺序与未满足的依赖）；仅 pending 可派发（否则 422）
  app.post('/api/projects/:projectId/requirement-queue/:entryId/dispatch', async req => {
    const user = requestUser(req);
    const { projectId, entryId } = entryIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'developer');
    const r = await dispatchQueueEntryNow(projectId, entryId, userActor(user));
    annotateAudit(req, { action: 'queue.dispatch_now', resourceType: 'queue_entry', resourceId: String(entryId), projectId, detail: { requirementId: r.requirementId ?? null, ...(r.taskId ? { taskId: r.taskId } : {}) } });
    return { ok: true, ...r };
  });

  // 重新分析依赖（仅排队中的条目）
  app.post('/api/projects/:projectId/requirement-queue/:entryId/analyze', async req => {
    const user = requestUser(req);
    const { projectId, entryId } = entryIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'developer');
    const entry = await findQueueEntry(projectId, entryId);
    if (!entry) throw new AdapterError('队列条目不存在');
    if (entry.status !== 'pending') throw new AdapterError('只有排队中的条目可以重新分析依赖');
    await Promise.race([analyzeQueueEntry(entryId), new Promise<void>(r => setTimeout(r, ANALYZE_WAIT_MS))]);
    annotateAudit(req, { action: 'queue.analyze', resourceType: 'queue_entry', resourceId: String(entryId), projectId, detail: { requirementId: entry.requirementId } });
    return { ok: true, items: await listQueue(projectId) };
  });

  // 手动添加依赖：该条目等待另一需求完成后才自动派发
  app.post('/api/projects/:projectId/requirement-queue/:entryId/dependencies', async req => {
    const user = requestUser(req);
    const { projectId, entryId } = entryIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'developer');
    const body = addDepBody.parse(req.body ?? {});
    await addManualDependency(projectId, entryId, body.dependsOnRequirementId);
    return { ok: true, items: await listQueue(projectId) };
  });

  // 解除（忽略）一条依赖，随后尝试推进队列
  app.delete('/api/projects/:projectId/requirement-queue/dependencies/:depId', async req => {
    const user = requestUser(req);
    const { projectId, depId } = depIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'developer');
    if (!(await findDependency(projectId, depId))) throw new AdapterError('依赖关系不存在或不属于当前项目');
    await releaseDependency(depId, '人工忽略该依赖');
    await advanceProject(projectId).catch(() => undefined);
    return { ok: true, items: await listQueue(projectId) };
  });

  // REQ-2026-1614（设计 §3.1/§5.4，D7）：人工升级/降级一条依赖边的强度（developer 级，与添加/解除同口径）。
  // 粘性 manual_strength，依赖保鲜重分析不覆盖；升级为强复用循环等待检测；解除沿用既有 DELETE。
  // 错误经全局 handler：zod 非法 body → 400；未登录 401；viewer 403；边不存在/非本项目/已 released/升级成环 → 422
  app.patch('/api/projects/:projectId/requirement-queue/dependencies/:depId', async req => {
    const user = requestUser(req);
    const { projectId, depId } = depIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'developer');
    const body = z.object({
      strength: z.enum(['strong', 'weak']),
      note: z.string().trim().max(200).optional(),
    }).parse(req.body ?? {});
    await adjustDependencyStrength(projectId, depId, body.strength, body.note, user.username);
    return { ok: true, items: await listQueue(projectId) };
  });

  // 手动触发一轮队列推进（调试/运维；正常情况下由 30s 轮询驱动）
  app.post('/api/requirement-queue/poll', async req => {
    requestUser(req);
    await pollQueueOnce();
    return { ok: true };
  });

  /* ---------- 依赖图谱保鲜（docs/design/2026-12-17-dependency-freshness-periodic-reanalysis.md §4） ---------- */

  app.get('/api/projects/:projectId/dep-refresh-settings', async req => {
    const user = requestUser(req);
    const { projectId } = projectIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'viewer');
    return { ok: true, settings: await getDepRefreshSettings(projectId) };
  });

  // 配置写 manager 级（设计 §4，仿 pause/resume）；保存即生效（每轮读 DB，无需重启）
  app.put('/api/projects/:projectId/dep-refresh-settings', async req => {
    const user = requestUser(req);
    const { projectId } = projectIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'manager');
    const body = z.object({
      enabled: z.boolean(),
      intervalMinutes: z.number().int().min(1).max(1440),
      maxAgeHours: z.number().int().min(1).max(720),
      maxPerCycle: z.number().int().min(1).max(50),
    }).parse(req.body ?? {});
    await setDepRefreshSettings(projectId, body);
    return { ok: true, settings: body };
  });

  // 手动触发一轮保鲜：绕过节流/超龄判定与开关（显式人工动作），保留索引/重构/drain 前置与每轮上限
  app.post('/api/projects/:projectId/dep-refresh', async req => {
    const user = requestUser(req);
    const { projectId } = projectIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'developer');
    const r = await refreshProjectDependencies(projectId, { manual: true });
    return { ok: true, ...r };
  });
}
