import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getProject } from '../services/project-service';
import { getStatsCharts, getStatsOverview, getStatsRuns, getTokenOverview, getWeeklyDetail } from '../services/stats-service';
import { requestUser, requireProjectRole } from '../auth-context';
import { getDeliveryOverview } from '../services/delivery-insight/delivery-service';
import { getTokenInsight } from '../services/delivery-insight/token-service';
import { dayInWindow, normalizeInsightWindow } from '../services/delivery-insight/metrics';
import { getTeamEfficiency, getTeamEfficiencySamples, normalizeTeamEfficiencyWindow } from '../services/team-efficiency/service';
import { SAMPLE_PAGE_SIZE_DEFAULT, SAMPLE_PAGE_SIZE_MAX } from '../services/team-efficiency/contract';

/** REQ-2026-1010：统计端点（设计 docs/design/2026-12-09-req-2026-1010-flow-run-stats.md §3）。
 *  服务端按项目 cicd 绑定 + 时间范围聚合 event_log，去掉前端最近 50 条窗口；Bearer 鉴权（不进白名单）。 */
const overviewQuery = z.object({
  projectId: z.coerce.number().int().positive().optional(),
  since: z.string().datetime({ offset: true }).optional(),
});

/** REQ-2026-1472：总览统计图表查询（设计 docs/design/2026-12-12-req-2026-1472-overview-charts.md §2.1）：
 *  weeks 4..52 缺省 12（本需求不做周数切换 UI，前端固定传缺省）；projectId 缺省 = 全部项目。 */
const chartsQuery = z.object({
  projectId: z.coerce.number().int().positive().optional(),
  weeks: z.coerce.number().int().min(4).max(52).default(12),
});

/** REQ-2026-1521（UI-01 G4）：周明细查询——weekStart 必填 YYYY-MM-DD 且必须为周一（UTC ISO 周，
 *  服务端校验非周一/非法日期 → ZodError 400）；kind 二选一；projectId 缺省=全部项目（与 charts 同语义）。 */
const weeklyDetailQuery = z.object({
  projectId: z.coerce.number().int().positive().optional(),
  weekStart: z.string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'weekStart 必须为 YYYY-MM-DD 格式')
    .refine(v => {
      const t = Date.parse(v + 'T00:00:00.000Z');
      return Number.isFinite(t) && new Date(t).getUTCDay() === 1;
    }, 'weekStart 必须为周一（UTC ISO 周）'),
  kind: z.enum(['delivery', 'commits'], { invalid_type_error: 'kind 仅支持 delivery 或 commits' }),
});

/** REQ-2026-1528：今日运行清单查询（构建/部署工位视角，设计 docs/design/2026-12-15-req-2026-1528-cicd-run-locate-and-station-views.md §4.2）：
 *  status all=全状态运行（构建视角）/ success=仅成功运行（部署视角），缺省 all；
 *  projectId/since 语义与 overview 逐字一致（缺省=全部项目 / 服务器 UTC 今日 00:00，前端一律显式传本地自然日 00:00 ISO）。 */
const runsQuery = z.object({
  projectId: z.coerce.number().int().positive().optional(),
  since: z.string().datetime({ offset: true }).optional(),
  status: z.enum(['all', 'success']).default('all'),
});

/** REQ-2026-1557：Token 消耗总览查询（设计 docs/design/2026-12-17-req-2026-1557-token-overview.md §2.1）：
 *  projectId 可选缺省=全部项目（与 charts 同语义）；since/until ISO datetime（允许偏移），窗口半开 [since, until)；
 *  until 缺省=服务器当前时刻、since 缺省=until−7×24h（滚动近7天，前端一律显式传参）；
 *  格式错/起>止（含缺省归一后）/范围>366 天 → ZodError 400（A1-A3，TL 评审采纳）。 */
const tokenOverviewQuery = z.object({
  projectId: z.coerce.number().int().positive().optional(),
  since: z.string().datetime({ offset: true }).optional(),
  until: z.string().datetime({ offset: true }).optional(),
});

/** 缺省归一后的统一校验（设计 §2.1 顺序锁定：先归一再校验，保证「只传未来 since」同样 400；
 *  起==止合法=空窗口，summary 全 0、buckets=[]、topRequirements=[]） */
const tokenOverviewRange = z.object({
  since: z.string().datetime({ offset: true }),
  until: z.string().datetime({ offset: true }),
}).refine(r => Date.parse(r.since) <= Date.parse(r.until), 'since 不能晚于 until')
  .refine(r => Date.parse(r.until) - Date.parse(r.since) <= 366 * 86400000, '时间范围不能超过 366 天');

/** REQ-2026-1661：交付概览 + Token 概览公共请求基座（设计 docs/design/2026-12-20-req-2026-1661-delivery-token-overview.md §2.1）：
 *  projectId 必填（dashboard 恒有当前项目，不做跨项目聚合）；since/until ISO datetime（允许偏移）半开窗 [since,until)；
 *  until 缺省=服务器当前时刻、since 缺省=until−8×24h（默认近 8 天与原型默认档一致）；先归一再校验（tokenOverviewRange 复用）；
 *  team 精确匹配 requirement_execution.team_name，保留值 'solo'=channel solo 且 team_name IS NULL；不存在团队名 → 200+空数据。
 *  导出供 node:test 直接覆盖 zod 边界（无 DB/网络先例范式）。 */
export const deliveryInsightBaseQuery = z.object({
  projectId: z.coerce.number().int().positive(),
  since: z.string().datetime({ offset: true }).optional(),
  until: z.string().datetime({ offset: true }).optional(),
  team: z.string().trim().min(1).max(128).optional(),
});

/** REQ-2026-1661：Token 概览增量参数——rankBy 四排序缺省 total；day 仅作用 topTasks/concentration（趋势选中日），
 *  格式 YYYY-MM-DD 且须落在归一窗口 UTC 日枚举内（越界/非法日历日期/空窗口 → ZodError 400，路由层归一后校验）。 */
export const tokenInsightQuery = deliveryInsightBaseQuery.extend({
  rankBy: z.enum(['total', 'fresh', 'out', 'retry']).default('total'),
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'day 必须为 YYYY-MM-DD 格式').optional(),
});

/** REQ-2026-1773（E04）：团队效能聚合查询——请求基座与 delivery-overview 逐字同款（projectId 必填、
 *  since/until 半开窗、team 精确匹配/'solo' 保留值）；缺省窗口=近 30 天（E04 冻结，normalizeTeamEfficiencyWindow）。
 *  导出供 node:test 直接覆盖 zod 边界。 */
export const teamEfficiencyQuery = deliveryInsightBaseQuery;

/** REQ-2026-1773（E04）：样本列表增量参数——metric 与四卡分母一一对应（completed=全样本）；
 *  role 可选（角色参与证据过滤，过滤后 total 可小于卡片分母，前端标注作用范围）；
 *  page ≥1、pageSize 1..100 缺省 20（去重后行数与对应卡片分母一致，可人工核对）。 */
export const teamEfficiencySamplesQuery = deliveryInsightBaseQuery.extend({
  metric: z.enum(['completed', 'p90', 'once', 'median', 'trace']).default('completed'),
  role: z.string().trim().min(1).max(128).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(SAMPLE_PAGE_SIZE_MAX).default(SAMPLE_PAGE_SIZE_DEFAULT),
});

export default async function statsRoutes(app: FastifyInstance): Promise<void> {

  // 首页/流水线统计：buildToday/deployToday/running/lastRuns
  // since 缺省 = 服务器 UTC 今日 00:00；前端一律显式传浏览器本地今日 00:00 的 ISO（「今天=用户本地日」口径）
  app.get('/api/stats/overview', async (req, reply) => {
    const q = overviewQuery.parse(req.query);
    if (q.projectId != null) {
      const exists = await getProject(q.projectId).then(() => true).catch(() => false);
      if (!exists) return reply.code(404).send({ ok: false, detail: '项目不存在' });
    }
    const since = q.since
      ? new Date(q.since)
      : new Date(new Date().toISOString().slice(0, 10) + 'T00:00:00.000Z');
    return { ok: true, ...(await getStatsOverview(q.projectId, since)) };
  });

  // 总览统计图表（REQ-2026-1472）：周交付折线 / 任务完成度饼图 / 周提交折线 + 统计卡数据，单聚合端点。
  // 纯 DB 聚合（恒定 SQL、零远程、零 DDL），不产生 AdapterError/422；Bearer 鉴权（不进白名单）。
  app.get('/api/stats/charts', async (req, reply) => {
    const q = chartsQuery.parse(req.query);
    if (q.projectId != null) {
      const exists = await getProject(q.projectId).then(() => true).catch(() => false);
      if (!exists) return reply.code(404).send({ ok: false, detail: '项目不存在' });
    }
    return { ok: true, ...(await getStatsCharts(q.projectId, q.weeks)) };
  });

  // REQ-2026-1528：今日运行清单（构建/部署工位视角唯一数据源）。纯 DB 聚合、零远程零写入零 DDL、不产生 422；
  // Bearer 鉴权（不进白名单）；projectId 存在性 404 与 overview 逐字同款；
  // 口径不变式：同一时点同 projectId/since 下 total(all)≡overview.buildToday、total(success)≡overview.deployToday。
  app.get('/api/stats/runs', async (req, reply) => {
    const q = runsQuery.parse(req.query);
    if (q.projectId != null) {
      const exists = await getProject(q.projectId).then(() => true).catch(() => false);
      if (!exists) return reply.code(404).send({ ok: false, detail: '项目不存在' });
    }
    const since = q.since
      ? new Date(q.since)
      : new Date(new Date().toISOString().slice(0, 10) + 'T00:00:00.000Z');
    return { ok: true, ...(await getStatsRuns(q.projectId, since, q.status)) };
  });

  // REQ-2026-1521（UI-01 G4）：周明细（交付趋势柱点击）。纯 DB 聚合、零远程零写入、不产生 422；
  // Bearer 鉴权（不进白名单）；projectId 存在性 404 与 charts 同语义（缺省=全部项目）。
  app.get('/api/stats/weekly-detail', async (req, reply) => {
    const q = weeklyDetailQuery.parse(req.query);
    if (q.projectId != null) {
      const exists = await getProject(q.projectId).then(() => true).catch(() => false);
      if (!exists) return reply.code(404).send({ ok: false, detail: '项目不存在' });
    }
    return { ok: true, ...(await getWeeklyDetail(q.projectId, q.weekStart, q.kind)) };
  });

  // REQ-2026-1557：Token 消耗总览（统计卡 + 趋势桶 + Top10 排行，单聚合端点）。纯 DB 只读聚合
  // requirement_execution.usage（恒定 SQL、零远程零写入零 DDL），不产生 AdapterError/422；
  // Bearer 鉴权（不进白名单）；projectId 存在性 404 与 charts 逐字同款；采集链路零改动。
  app.get('/api/stats/token-overview', async (req, reply) => {
    const q = tokenOverviewQuery.parse(req.query);
    if (q.projectId != null) {
      const exists = await getProject(q.projectId).then(() => true).catch(() => false);
      if (!exists) return reply.code(404).send({ ok: false, detail: '项目不存在' });
    }
    // 缺省归一（设计 A2）：until=当前时刻、since=until−7×24h；再统一校验顺序/范围（含只传未来 since → 400）
    const until = q.until ? new Date(q.until) : new Date();
    const since = q.since ? new Date(q.since) : new Date(until.getTime() - 7 * 86400000);
    tokenOverviewRange.parse({ since: since.toISOString(), until: until.toISOString() });
    return { ok: true, ...(await getTokenOverview(q.projectId, since, until)) };
  });

  // REQ-2026-1661：交付概览（六指标 + 目标/达标 + 健康评价 + 异常建议 + 六页签团队×指标矩阵）。
  // 纯 DB 只读聚合（恒定 SQL、零远程零写入零 DDL），不产生 AdapterError/422；Bearer 鉴权（不进白名单）；
  // projectId 存在性 404 先于 403 门禁（requireProjectRole viewer——较既有 stats 端点收紧为项目成员可见，杜绝跨项目串数）。
  app.get('/api/stats/delivery-overview', async (req, reply) => {
    const q = deliveryInsightBaseQuery.parse(req.query);
    const exists = await getProject(q.projectId).then(() => true).catch(() => false);
    if (!exists) return reply.code(404).send({ ok: false, detail: '项目不存在' });
    await requireProjectRole(requestUser(req), q.projectId, 'viewer');
    // 缺省归一（先归一再校验，token-overview 同顺序）：until=当前时刻、since=until−8×24h
    const { since, until } = normalizeInsightWindow(q, new Date());
    tokenOverviewRange.parse({ since: since.toISOString(), until: until.toISOString() });
    return await getDeliveryOverview(q.projectId, since, until, q.team);
  });

  // REQ-2026-1661：Token 概览（四卡 + 按团队日趋势 + 构成 + 按产线比较 + 任务 Top10 四排序与轮次/尝试展开）。
  // 纯 DB 只读聚合、零上游改动；鉴权/404/403 与 delivery-overview 逐字同款；day 越界 → ZodError 400。
  app.get('/api/stats/token-insight', async (req, reply) => {
    const q = tokenInsightQuery.parse(req.query);
    const exists = await getProject(q.projectId).then(() => true).catch(() => false);
    if (!exists) return reply.code(404).send({ ok: false, detail: '项目不存在' });
    await requireProjectRole(requestUser(req), q.projectId, 'viewer');
    const { since, until } = normalizeInsightWindow(q, new Date());
    tokenOverviewRange.parse({ since: since.toISOString(), until: until.toISOString() });
    if (q.day != null) {
      // day 须落在归一窗口 UTC 日枚举内（空窗口 last<first → 任何 day 皆 400）；refine 失败走全局 ZodError→400
      z.string().refine(d => dayInWindow(d, since, until), 'day 必须落在归一时间窗口内').parse(q.day);
    }
    return await getTokenInsight(q.projectId, since, until, q.team, q.rankBy, q.day ?? null);
  });

  // REQ-2026-1773（E04）：项目级团队效能聚合（四卡 + 角色表 + 团队全集 + meta）。
  // 纯 DB 只读聚合（恒定 SQL、零远程零写入零 DDL），不产生 AdapterError/422；
  // 鉴权/404/403 与 delivery-overview 逐字同款：Bearer 会话（不进白名单）+ 项目存在性 404 先于 viewer 门禁——
  // 直链深链每次请求重校验权限（服务端权威，前端不本地预判）；SQL 层项目隔离，越权样本不入列表与任何聚合值。
  // 缺省窗口=近 30 天（先归一再校验，tokenOverviewRange 复用：起>止/范围>366 天 → ZodError 400）。
  app.get('/api/stats/team-efficiency', async (req, reply) => {
    const q = teamEfficiencyQuery.parse(req.query);
    const exists = await getProject(q.projectId).then(() => true).catch(() => false);
    if (!exists) return reply.code(404).send({ ok: false, detail: '项目不存在' });
    await requireProjectRole(requestUser(req), q.projectId, 'viewer');
    const { since, until } = normalizeTeamEfficiencyWindow(q, new Date());
    tokenOverviewRange.parse({ since: since.toISOString(), until: until.toISOString() });
    return await getTeamEfficiency(q.projectId, since, until, q.team);
  });

  // REQ-2026-1773（E04）：团队效能样本列表（一需求一行天然去重；metric 筛选后 total=对应卡片分母；
  // role 过滤为 additive 收窄；分页 page/pageSize）。鉴权/404/403/窗口校验与聚合端点逐字同款。
  app.get('/api/stats/team-efficiency/samples', async (req, reply) => {
    const q = teamEfficiencySamplesQuery.parse(req.query);
    const exists = await getProject(q.projectId).then(() => true).catch(() => false);
    if (!exists) return reply.code(404).send({ ok: false, detail: '项目不存在' });
    await requireProjectRole(requestUser(req), q.projectId, 'viewer');
    const { since, until } = normalizeTeamEfficiencyWindow(q, new Date());
    tokenOverviewRange.parse({ since: since.toISOString(), until: until.toISOString() });
    return await getTeamEfficiencySamples(q.projectId, since, until, q.team, q.metric, q.role, q.page, q.pageSize);
  });
}