import { query, queryOne } from '../db/pool';
import { getProject } from './project-service';
import { getProviders } from './integration-service';
import { getSnapshot } from './sync-service';
import { flowRefKeyOf, yunxiaoOrgOf } from './yunxiao-credential-service';

/** REQ-2026-1010：首页/流水线统计服务（设计 docs/design/2026-12-09-req-2026-1010-flow-run-stats.md §3）。
 *  纯 DB 聚合 event_log：refKey 集合镜像前端 projectFilter 语义（项目 cicd 绑定，不跨项目串数），
 *  计数按 (ref_key, build_no) 去重、按 since 时间范围，无最近 50 条窗口截断。不调外部系统。 */

export interface StatsLastRun {
  refKey: string;
  source: 'flow' | 'jenkins';
  pipelineId: number | null;
  job: string | null;
  buildNo: number | null;
  status: string | null;
  title: string;
  occurredAt: string | null;
  durationMs: number | null;
}

export interface StatsOverview {
  projectId: number | null;
  since: string;
  sourceKind: 'flow' | 'jenkins' | null;
  refKeyCount: number;
  buildToday: number;
  deployToday: number;
  running: number;
  lastRuns: StatsLastRun[];
}

/** cicd 实例名 → 系统类型（与前端 srcKindOf 一致）；非 flow/jenkins 返回 null */
function cicdKindOf(provider: string): 'flow' | 'jenkins' | null {
  if (provider === 'flow' || provider.startsWith('flow-')) return 'flow';
  if (provider === 'jenkins' || provider.startsWith('jenkins-')) return 'jenkins';
  return null;
}

/** 解析项目 cicd 绑定的 refKey 集合（设计 §3.2，逐条镜像前端 projectFilter）：
 *  无绑定行/未传 projectId → 全局激活源「全部」语义；先剔除 excluded；selected 非空取交集；
 *  selected 空且 mode='pick' → 空集；快照缺失且 selected 非空 → 仅用 selected。
 *  REQ-2026-1528：返回值 additive 增 provider（解析出的 cicd 实例名，无源时 ''），
 *  供 getStatsRuns 以逐字一致的快照回落路径构建流水线名称表；refKeys/sourceKind 语义零改动。 */
export async function resolveCicdRefKeys(projectId?: number): Promise<{ refKeys: string[]; sourceKind: 'flow' | 'jenkins' | null; provider: string }> {
  let provider = '';
  let locator: Record<string, unknown> = {};
  let selected: unknown[] = [];
  if (projectId != null) {
    const proj = await getProject(projectId); // 存在性由路由层预检（不存在 → 404）
    const src = proj.sources.cicd;
    if (src && src.provider) {
      provider = String(src.provider);
      locator = src.locator || {};
      selected = Array.isArray(src.selected) ? src.selected : [];
    }
  }
  if (!provider) provider = String((await getProviders()).cicd || '');
  const kind = cicdKindOf(provider);
  if (!kind) return { refKeys: [], sourceKind: null, provider };

  // 候选全集（前端资源 id 形态：Flow='flow-<pipelineId>'，Jenkins=job 名）
  const snap = (await getSnapshot(provider).catch(() => null))
    ?? (kind === 'flow' && provider !== 'flow' ? await getSnapshot('flow').catch(() => null) : null);
  let ids: string[] = [];
  if (snap) {
    ids = kind === 'flow'
      ? (Array.isArray(snap.data) ? snap.data : [])
        .map((f: { pipelineId?: unknown }) => Number(f.pipelineId))
        .filter((id: number) => Number.isFinite(id) && id > 0)
        .map((id: number) => 'flow-' + id)
      : (((snap.data as { jobs?: Array<{ name?: unknown }> })?.jobs) || [])
        .map(j => String(j.name ?? '')).filter(Boolean);
  }
  const sel = selected.map(String);
  const excluded = Array.isArray(locator.excluded) ? (locator.excluded as unknown[]).map(String) : [];
  const mode = String(locator.mode || '');
  const base = (snap ? ids : sel).filter(id => !excluded.includes(id));
  let visible: string[];
  if (sel.length > 0) { const s = new Set(sel); visible = base.filter(id => s.has(id)); }
  else if (mode === 'pick') visible = [];
  else visible = base;

  const refKeys = [...new Set(visible)].map(id => kind === 'flow'
    ? flowRefKeyOf(provider, Number(id.slice('flow-'.length)))
    : `${provider}:job:${id}`);
  return { refKeys, sourceKind: kind, provider };
}

/** 统计总览：buildToday=窗口内全状态 build 去重计数；deployToday=窗口内 success 去重计数（部署口径，设计 §5）；
 *  running=最新事件 running 的 refKey 数（不受 since 限制）；lastRuns=每 refKey 最新事件（展示上限 50，不影响计数）。 */
export async function getStatsOverview(projectId: number | undefined, since: Date): Promise<StatsOverview> {
  const { refKeys, sourceKind } = await resolveCicdRefKeys(projectId);
  const base = { projectId: projectId ?? null, since: since.toISOString(), sourceKind, refKeyCount: refKeys.length };
  if (refKeys.length === 0) return { ...base, buildToday: 0, deployToday: 0, running: 0, lastRuns: [] };

  const counts = await query<{ build_today: string; deploy_today: string }>(
    'SELECT COUNT(DISTINCT (ref_key, build_no)) AS build_today, ' +
    "COUNT(DISTINCT (ref_key, build_no)) FILTER (WHERE status = 'success') AS deploy_today " +
    'FROM event_log ' +
    "WHERE event_type = 'build' AND ref_key = ANY($1::varchar[]) AND occurred_at >= $2",
    [refKeys, since]);

  const latest = await query<{
    ref_key: string; build_no: number | null; status: string | null;
    title: string; duration_ms: number | null; occurred_at: string;
  }>(
    'SELECT DISTINCT ON (ref_key) ref_key, build_no, status, title, duration_ms, occurred_at ' +
    'FROM event_log ' +
    "WHERE event_type = 'build' AND ref_key = ANY($1::varchar[]) " +
    'ORDER BY ref_key, occurred_at DESC, id DESC',
    [refKeys]);

  const running = latest.filter(r => r.status === 'running').length;
  // refKey 形态：Flow='<flow 实例名>:pipe:<pipelineId>'（默认实例 flow，多实例 flow-<组织>）；Jenkins='<实例名>:job:<job 名>'
  const lastRuns: StatsLastRun[] = latest
    .map(r => {
      const sep = r.ref_key.indexOf(':pipe:');
      const isFlow = sep > 0;
      const pipelineId = isFlow ? Number(r.ref_key.slice(sep + ':pipe:'.length)) : NaN;
      return {
        refKey: r.ref_key,
        source: isFlow ? 'flow' as const : 'jenkins' as const,
        pipelineId: isFlow && Number.isFinite(pipelineId) ? pipelineId : null,
        job: isFlow ? null : r.ref_key.slice(r.ref_key.indexOf(':job:') + ':job:'.length),
        buildNo: r.build_no,
        status: r.status,
        title: r.title,
        occurredAt: r.occurred_at ? new Date(r.occurred_at).toISOString() : null,
        durationMs: r.duration_ms,
      };
    })
    .sort((a, b) => (b.occurredAt || '').localeCompare(a.occurredAt || ''))
    .slice(0, 50);

  return {
    ...base,
    buildToday: Number(counts[0]?.build_today ?? 0),
    deployToday: Number(counts[0]?.deploy_today ?? 0),
    running,
    lastRuns,
  };
}

/* ==================== REQ-2026-1528：今日运行清单（构建/部署工位视角） ====================
 * 设计 docs/design/2026-12-15-req-2026-1528-cicd-run-locate-and-station-views.md §4.2。
 * 纯 DB 聚合 event_log、零远程零写入零 DDL；refKey 集合复用 resolveCicdRefKeys（项目 cicd 绑定，
 * 不跨项目串数）；(ref_key, build_no) 去重取最新行（recordEvent running→final UPDATE 合并，每运行恒一行终态）。
 * 口径不变式（QA 断言点）：同一时点、同 projectId/since 下
 *   total(status=all) ≡ stats/overview.buildToday；total(status=success) ≡ stats/overview.deployToday。 */

export interface StatsRunItem {
  refKey: string;
  source: 'flow' | 'jenkins';
  pipelineId: number | null;
  job: string | null;
  /** 流水线名（Flow 经快照 pipelineId→name；Jenkins job 名即名称）；快照缺失/无名 → null（前端回落资源 id，不虚构） */
  pipelineName: string | null;
  buildNo: number | null;
  status: string | null;
  title: string;
  occurredAt: string;
  durationMs: number | null;
}

export interface StatsRuns {
  projectId: number | null;
  since: string;
  status: 'all' | 'success';
  sourceKind: 'flow' | 'jenkins' | null;
  refKeyCount: number;
  total: number;
  runs: StatsRunItem[];
}

/** 今日运行清单：status=all 全状态（构建视角）/ success 仅成功（部署视角）；
 *  窗口=一个自然日（since 由前端显式传本地自然日 00:00），量级有界，不分页不截断；
 *  runs 按 occurredAt DESC（最新在前，同秒 id DESC 稳定）。 */
export async function getStatsRuns(
  projectId: number | undefined, since: Date, status: 'all' | 'success',
): Promise<StatsRuns> {
  const { refKeys, sourceKind, provider } = await resolveCicdRefKeys(projectId);
  const base = { projectId: projectId ?? null, since: since.toISOString(), status, sourceKind, refKeyCount: refKeys.length };
  if (refKeys.length === 0) return { ...base, total: 0, runs: [] };

  // 名称表：快照读取与回落路径与 resolveCicdRefKeys 逐字一致（多实例回落默认 flow 快照）
  const snap = (await getSnapshot(provider).catch(() => null))
    ?? (sourceKind === 'flow' && provider !== 'flow' ? await getSnapshot('flow').catch(() => null) : null);
  const nameById = new Map<number, string>();
  if (sourceKind === 'flow' && snap) {
    const arr = Array.isArray(snap.data) ? snap.data as Array<{ pipelineId?: unknown; name?: unknown }> : [];
    for (const f of arr) {
      const id = Number(f.pipelineId);
      const nm = String(f.name ?? '');
      if (Number.isFinite(id) && id > 0 && nm) nameById.set(id, nm);
    }
  }

  // DISTINCT ON (ref_key, build_no) 取每运行最新行（与 overview 计数同一去重键），外层按时间倒序输出
  const rows = await query<{
    ref_key: string; build_no: number | null; status: string | null;
    title: string; duration_ms: number | null; occurred_at: string;
  }>(
    'SELECT ref_key, build_no, status, title, duration_ms, occurred_at FROM (' +
    'SELECT DISTINCT ON (ref_key, build_no) ref_key, build_no, status, title, duration_ms, occurred_at, id ' +
    'FROM event_log ' +
    "WHERE event_type = 'build' AND ref_key = ANY($1::varchar[]) AND occurred_at >= $2" +
    (status === 'success' ? " AND status = 'success'" : '') + ' ' +
    'ORDER BY ref_key, build_no, occurred_at DESC, id DESC' +
    ') t ORDER BY occurred_at DESC, id DESC',
    [refKeys, since]);

  // source/pipelineId/job 解析与 StatsLastRun 逐字同款（':pipe:' → flow；否则 jenkins，job 取 ':job:' 后段）
  const runs: StatsRunItem[] = rows.map(r => {
    const sep = r.ref_key.indexOf(':pipe:');
    const isFlow = sep > 0;
    const pipelineId = isFlow ? Number(r.ref_key.slice(sep + ':pipe:'.length)) : NaN;
    const job = isFlow ? null : r.ref_key.slice(r.ref_key.indexOf(':job:') + ':job:'.length);
    return {
      refKey: r.ref_key,
      source: isFlow ? 'flow' as const : 'jenkins' as const,
      pipelineId: isFlow && Number.isFinite(pipelineId) ? pipelineId : null,
      job,
      pipelineName: isFlow ? (Number.isFinite(pipelineId) ? nameById.get(pipelineId) ?? null : null) : job,
      buildNo: r.build_no,
      status: r.status,
      title: r.title,
      occurredAt: new Date(r.occurred_at).toISOString(),
      durationMs: r.duration_ms,
    };
  });
  return { ...base, total: runs.length, runs };
}

/* ==================== REQ-2026-1472：总览统计图表（设计 docs/design/2026-12-12-req-2026-1472-overview-charts.md §1/§2） ==================== */

export interface StatsChartBucket { weekStart: string; count: number }  // weekStart='YYYY-MM-DD'（UTC 周一）

export interface StatsCharts {
  projectId: number | null;          // 未传 = null（全部项目）
  weeks: number;                     // 生效周数（4..52）
  generatedAt: string;               // UTC ISO，服务端聚合时刻
  weekStarts: string[];              // 长度=weeks，升序，与两图 buckets 的 weekStart 一一对应
  delivery: {
    buckets: StatsChartBucket[];     // 周交付需求数，缺周补 0
    total: number;                   // 窗口合计
    thisWeek: number;                // 本周桶（=buckets 末元素 count）
    deliveredAllTime: number;        // 累计交付需求（全时段，不受窗口限制）
  };
  taskCompletion: {
    success: number; failed: number; cancelled: number; running: number;
    total: number;                   // 四分类之和 = 已下发需求数
    successRate: number | null;      // success/(success+failed+cancelled)，4 位小数；分母 0 → null
  };
  commits: {
    buckets: StatsChartBucket[];     // 周提交次数，缺周补 0
    total: number; thisWeek: number;
    refKeyCount: number;             // 项目 repo 绑定解析出的 refKey 数（0 → 空态文案区分）
    bySource: { gitlab: number; yunxiao: number };  // 窗口 push 事件按源合计
  };
}

/** repo 实例名 → 系统类型（与 cicdKindOf 同构）：codeup/codeup-* → codeup；gitlab/gitlab-* → gitlab；其余 → null */
function repoKindOf(provider: string): 'codeup' | 'gitlab' | null {
  if (provider === 'codeup' || provider.startsWith('codeup-')) return 'codeup';
  if (provider === 'gitlab' || provider.startsWith('gitlab-')) return 'gitlab';
  return null;
}

/** 解析项目 repo 绑定的 refKey 集合（设计 §1.5，逐条镜像 resolveCicdRefKeys 与前端 projectFilter，仅 kind 换为 repo）：
 *  无绑定行/未传 projectId → 全局激活 repo 源「全部」语义；先剔除 excluded；selected 非空取交集；
 *  selected 空且 mode='pick' → 空集；快照缺失且 selected 非空 → 仅用 selected。
 *  refKey 形态：gitlab='<实例名>:project:<id>'（pollGitlab/webhook 同款）；
 *  codeup='yunxiao:[org:]repo:cd-<id>'（与 discover 事件及 pollCodeupCommits 采集逐字一致，读写同口径）。 */
export async function resolveRepoRefKeys(projectId?: number): Promise<{ refKeys: string[]; sourceKind: 'codeup' | 'gitlab' | null; refKeyCount: number; repoNames: Record<string, string> }> {
  let provider = '';
  let locator: Record<string, unknown> = {};
  let selected: unknown[] = [];
  if (projectId != null) {
    const proj = await getProject(projectId); // 存在性由路由层预检（不存在 → 404）
    const src = proj.sources.repo;
    if (src && src.provider) {
      provider = String(src.provider);
      locator = src.locator || {};
      selected = Array.isArray(src.selected) ? src.selected : [];
    }
  }
  if (!provider) provider = String((await getProviders()).repo || '');
  const kind = repoKindOf(provider);
  if (!kind) return { refKeys: [], sourceKind: null, refKeyCount: 0, repoNames: {} };

  // 候选全集（前端资源 id 形态：Codeup='cd-<repoId>'，GitLab='gl-<projectId>'，views-repos.js 同款）
  const snap = (await getSnapshot(provider).catch(() => null))
    ?? (kind === 'codeup' && provider !== 'codeup' ? await getSnapshot('codeup').catch(() => null) : null);
  let ids: string[] = [];
  // REQ-2026-1521（UI-01 G4）：additive 采集 id→仓库名（name_with_namespace/path_with_namespace），
  // 供周明细提交流展示 repoName；refKey 集合与计数口径逐字不变。
  const nameById = new Map<number, string>();
  if (snap) {
    const arr = Array.isArray(snap.data) ? snap.data as Array<{ id?: unknown; name?: unknown }> : [];
    for (const r of arr) {
      const nid = Number(r.id);
      if (Number.isFinite(nid) && nid > 0) nameById.set(nid, String(r.name ?? ''));
    }
    ids = [...nameById.keys()].map(id => (kind === 'codeup' ? 'cd-' : 'gl-') + id);
  }
  const sel = selected.map(String);
  const excluded = Array.isArray(locator.excluded) ? (locator.excluded as unknown[]).map(String) : [];
  const mode = String(locator.mode || '');
  const base = (snap ? ids : sel).filter(id => !excluded.includes(id));
  let visible: string[];
  if (sel.length > 0) { const s = new Set(sel); visible = base.filter(id => s.has(id)); }
  else if (mode === 'pick') visible = [];
  else visible = base;

  const org = yunxiaoOrgOf(provider);
  // REQ-2026-1521（UI-01 G4）：repoNames 与 refKeys 同式构建（additive；快照缺失/无名 → 空串不入表）
  const repoNames: Record<string, string> = {};
  const refKeys = [...new Set(visible)].map(id => {
    const numId = Number(id.slice((kind === 'gitlab' ? 'gl-' : 'cd-').length));
    const key = kind === 'gitlab'
      ? `${provider}:project:${numId}`
      : `yunxiao:${org === 'default' ? '' : org + ':'}repo:cd-${numId}`;
    const nm = nameById.get(numId);
    if (nm) repoNames[key] = nm;
    return key;
  });
  return { refKeys, sourceKind: kind, refKeyCount: refKeys.length, repoNames };
}

/** 统计图表聚合（设计 §2.3）：纯 DB、恒定 SQL（D1/D2/T1/T2/T3/C1）、零逐行、零远程、零写入、零 DDL。
 *  周定义=UTC ISO 周（周一 00:00 起点），窗口=最近 weeks 周含本周，缺周服务端补 0；
 *  任务完成度=需求维度「最近通道 wins」仲裁四分类（与 1447 列表徽标逐字同口径，设计 §1.2.2）。 */
export async function getStatsCharts(projectId: number | undefined, weeks: number): Promise<StatsCharts> {
  // 窗口计算（UTC 确定性，设计 §2.3）：本周一 00:00 − (weeks−1)×7 天
  const now = new Date();
  const utcDay = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const dow = (new Date(utcDay).getUTCDay() + 6) % 7;          // 周一=0
  const thisMonday = utcDay - dow * 86400000;
  const windowStart = new Date(thisMonday - (weeks - 1) * 7 * 86400000);
  const weekStarts = Array.from({ length: weeks }, (_, i) =>
    new Date(thisMonday - (weeks - 1 - i) * 7 * 86400000).toISOString().slice(0, 10));
  const align = (rows: Array<{ week_start: string; n: number }>): StatsChartBucket[] => {
    const m = new Map(rows.map(r => [r.week_start, Number(r.n)]));
    return weekStarts.map(w => ({ weekStart: w, count: m.get(w) ?? 0 }));
  };
  const sum = (buckets: StatsChartBucket[]) => buckets.reduce((a, b) => a + b.count, 0);

  // D1 周交付分桶 + D2 累计交付：completed_at=首次进入 done 时刻（1442 口径；REQ-2026-1740 online 并入 done）；
  // cancelled 从未 done → completed_at=NULL 不计；done→cancelled 保留历史交付事实仍计其完成周
  const deliveryRows = await query<{ week_start: string; n: number }>(
    "SELECT to_char(date_trunc('week', completed_at), 'YYYY-MM-DD') AS week_start, COUNT(*)::int AS n " +
    'FROM requirement WHERE completed_at IS NOT NULL ' +
    'AND ($1::int IS NULL OR project_id = $1) AND completed_at >= $2::timestamptz GROUP BY 1',
    [projectId ?? null, windowStart]);
  const allTime = await queryOne<{ n: number }>(
    'SELECT COUNT(*)::int AS n FROM requirement WHERE completed_at IS NOT NULL AND ($1::int IS NULL OR project_id = $1)',
    [projectId ?? null]);
  const deliveryBuckets = align(deliveryRows);

  // T1 项目需求 id + status 集（REQ-2026-1505 增取 status，供环图需求终态优先判定，设计 §2.2）；
  // 空集短路 T2/T3（ANY(空数组) 无意义往返），taskCompletion 全 0、successRate=null
  const reqRows = await query<{ id: string; status: string }>(
    'SELECT id, status FROM requirement WHERE ($1::int IS NULL OR project_id = $1)', [projectId ?? null]);
  const taskCompletion = { success: 0, failed: 0, cancelled: 0, running: 0, total: 0, successRate: null as number | null };
  if (reqRows.length > 0) {
    const ids = reqRows.map(r => Number(r.id));
    // T2 每需求最新单兵任务（命中 idx_agent_task_req (requirement_id, id DESC)）+ T3 队列行（uniq_rq_req 每需求至多一行）
    const [tasks, queues] = await Promise.all([
      query<{ requirement_id: string; status: string; created_at: string }>(
        'SELECT DISTINCT ON (requirement_id) requirement_id, status, created_at ' +
        'FROM agent_task WHERE requirement_id = ANY($1::bigint[]) ORDER BY requirement_id, id DESC',
        [ids]),
      query<{ requirement_id: string; status: string; error: string | null; sent_at: string | null; enqueued_at: string }>(
        'SELECT requirement_id, status, error, sent_at, enqueued_at FROM requirement_queue ' +
        'WHERE ($1::int IS NULL OR project_id = $1)',
        [projectId ?? null]),
    ]);
    const taskByReq = new Map(tasks.map(t => [Number(t.requirement_id), t]));
    const queueByReq = new Map(queues.map(q => [Number(q.requirement_id), q]));
    const reqStatusById = new Map(reqRows.map(r => [Number(r.id), r.status]));
    for (const id of ids) {
      const t = taskByReq.get(id);
      const q = queueByReq.get(id);
      if (!t && !q) continue; // 未下发需求不是「任务完成度」的分母（复盘/手动任务 requirement_id=NULL 天然不在 T1 关联内）
      // REQ-2026-1505：需求终态优先——已下发需求若需求 status=cancelled 一律归「已取消」，
      // 先于通道仲裁与状态映射（REQ-2026-1484 型「需求已取消+单兵 success」不再计成功）；
      // 仅对 cancelled：done 不反向覆盖通道执行结果（REQ-2026-1740 online 并入 done）（保留任务执行事实，1447 徽标语义不变）；
      // 未下发的取消需求仍不入环图（上方短路先于本判定）。设计 §2.2 / 1472 §1.2.2 修订版
      if (reqStatusById.get(id) === 'cancelled') {
        taskCompletion.cancelled += 1;
        taskCompletion.total += 1;
        continue;
      }
      // 通道仲裁「最近 wins」（比较式与 attachListBadges 同构；分类口径按 REQ-2026-1505 与徽标有意分叉，
      // 差异由环图副文案/tooltip 显式披露，见 1505 设计 §2.3）：新者胜，相等取团队
      const teamWins = t && q
        ? new Date(q.sent_at ?? q.enqueued_at).getTime() >= new Date(t.created_at).getTime()
        : !!q;
      let cls: 'success' | 'failed' | 'cancelled' | 'running';
      if (!teamWins && t) {
        // 单兵三态直映射（success/error/running；意外值保守回落 running，同 SOLO_TASK_BADGE 口径）
        cls = t.status === 'success' ? 'success' : t.status === 'error' ? 'failed' : 'running';
      } else if (q) {
        // 团队：completed→成功；cancelled→已取消（REQ-2026-1468 五态终态，直接读 status；
        // 1472 §1.2.2 已按 REQ-2026-1505 修订同步该读法）；
        // failed+取消文案前缀→已取消（1468 实现合入前的既有收敛路径及其历史存量行，1472 设计 §1.2.2 原口径保留；
        // 其余 failed 文案一律失败，未知前缀兜底=失败）；pending/sent（含 blocked/paused 观测态）→进行中
        if (q.status === 'completed') cls = 'success';
        else if (q.status === 'cancelled') cls = 'cancelled';
        else if (q.status === 'failed') cls = (q.error ?? '').startsWith('Agent 团队任务已取消（') ? 'cancelled' : 'failed';
        else cls = 'running';
      } else {
        cls = 'running'; // 防御兜底（teamWins 且无 q 时 t 必存在，理论不可达）
      }
      taskCompletion[cls] += 1;
      taskCompletion.total += 1;
    }
    // 终态成功率：进行中不参与分母；分母 0 → null（前端显示「—」）；4 位小数
    const settled = taskCompletion.success + taskCompletion.failed + taskCompletion.cancelled;
    taskCompletion.successRate = settled > 0 ? Math.round((taskCompletion.success / settled) * 10000) / 10000 : null;
  }

  // C1 周提交分桶（gitlab+yunxiao 双源 push 事件计数；refKey 空集短路 → 全 0、refKeyCount=0）
  const { refKeys, refKeyCount } = await resolveRepoRefKeys(projectId);
  let commitBuckets: StatsChartBucket[] = weekStarts.map(w => ({ weekStart: w, count: 0 }));
  const bySource = { gitlab: 0, yunxiao: 0 };
  if (refKeys.length > 0) {
    const rows = await query<{ week_start: string; gitlab_n: number; yunxiao_n: number }>(
      "SELECT to_char(date_trunc('week', occurred_at), 'YYYY-MM-DD') AS week_start, " +
      "COUNT(*) FILTER (WHERE source = 'gitlab')::int AS gitlab_n, " +
      "COUNT(*) FILTER (WHERE source = 'yunxiao')::int AS yunxiao_n " +
      "FROM event_log WHERE event_type = 'push' AND ref_key = ANY($1::varchar[]) AND occurred_at >= $2 " +
      'GROUP BY 1',
      [refKeys, windowStart]);
    const m = new Map(rows.map(r => [r.week_start, r]));
    commitBuckets = weekStarts.map(w => {
      const r = m.get(w);
      const g = Number(r?.gitlab_n ?? 0);
      const y = Number(r?.yunxiao_n ?? 0);
      bySource.gitlab += g;
      bySource.yunxiao += y;
      return { weekStart: w, count: g + y };
    });
  }

  return {
    projectId: projectId ?? null,
    weeks,
    generatedAt: new Date().toISOString(),
    weekStarts,
    delivery: {
      buckets: deliveryBuckets,
      total: sum(deliveryBuckets),
      thisWeek: deliveryBuckets[deliveryBuckets.length - 1]?.count ?? 0,
      deliveredAllTime: Number(allTime?.n ?? 0),
    },
    taskCompletion,
    commits: {
      buckets: commitBuckets,
      total: sum(commitBuckets),
      thisWeek: commitBuckets[commitBuckets.length - 1]?.count ?? 0,
      refKeyCount,
      bySource,
    },
  };
}

/* ==================== REQ-2026-1521（UI-01 G4）：周明细（趋势柱点击） ====================
 * 设计 docs/design/2026-12-15-ui-01-agentcore-design-system-refactor.md §4.6。
 * 纯 DB 聚合、零远程零写入；窗口=[weekStart, weekStart+7d) UTC（weekStart 周一由路由 zod 校验）。
 * 口径保护：交付=completed_at IS NOT NULL（1442 首次 done 时刻；REQ-2026-1740 online 并入 done）；提交=event_log push
 * （gitlab+yunxiao 双源）+ 项目 repo 绑定 refKey 集合（resolveRepoRefKeys 复用，逐字同口径）。 */

export interface WeeklyDeliveryItem {
  id: number;
  code: string;
  title: string;
  completedAt: string;
  /** 执行 Agent 名：单兵=最新 agent_task.agent_name；团队=队列 team_name；无则 null */
  agentName: string | null;
}

export interface WeeklyCommitItem {
  refKey: string;
  repoName: string | null;
  title: string;
  hash: string | null;
  author: string | null;
  occurredAt: string;
}

export type WeeklyDetailResult =
  | { kind: 'delivery'; weekStart: string; items: WeeklyDeliveryItem[] }
  | { kind: 'commits'; weekStart: string; items: WeeklyCommitItem[] };

export async function getWeeklyDetail(
  projectId: number | undefined, weekStart: string, kind: 'delivery' | 'commits',
): Promise<WeeklyDetailResult> {
  const start = new Date(weekStart + 'T00:00:00.000Z');
  const end = new Date(start.getTime() + 7 * 86400000);

  if (kind === 'delivery') {
    const rows = await query<{ id: string; code: string; title: string; completed_at: string }>(
      'SELECT id, code, title, completed_at FROM requirement ' +
      'WHERE completed_at IS NOT NULL AND ($1::int IS NULL OR project_id = $1) ' +
      'AND completed_at >= $2 AND completed_at < $3 ORDER BY completed_at DESC, id DESC',
      [projectId ?? null, start, end]);
    if (!rows.length) return { kind, weekStart, items: [] };
    const ids = rows.map(r => Number(r.id));
    // 执行 Agent 名：每需求最新单兵任务 agent_name + 队列 team_name（空集短路，恒定两条批量 SQL）
    const [tasks, queues] = await Promise.all([
      query<{ requirement_id: string; agent_name: string }>(
        'SELECT DISTINCT ON (requirement_id) requirement_id, agent_name ' +
        'FROM agent_task WHERE requirement_id = ANY($1::bigint[]) ORDER BY requirement_id, id DESC',
        [ids]),
      query<{ requirement_id: string; team_name: string | null }>(
        'SELECT requirement_id, team_name FROM requirement_queue WHERE requirement_id = ANY($1::bigint[])',
        [ids]),
    ]);
    const taskByReq = new Map(tasks.map(t => [Number(t.requirement_id), t.agent_name]));
    const queueByReq = new Map(queues.map(q => [Number(q.requirement_id), q.team_name]));
    return {
      kind, weekStart,
      items: rows.map(r => ({
        id: Number(r.id), code: r.code, title: r.title,
        completedAt: new Date(r.completed_at).toISOString(),
        agentName: taskByReq.get(Number(r.id)) || queueByReq.get(Number(r.id)) || null,
      })),
    };
  }

  // commits：refKey 集合复用 resolveRepoRefKeys（空集短路 → items:[]）
  const { refKeys, repoNames } = await resolveRepoRefKeys(projectId);
  if (!refKeys.length) return { kind, weekStart, items: [] };
  const rows = await query<{ ref_key: string; title: string; payload: Record<string, unknown>; occurred_at: string }>(
    "SELECT ref_key, title, payload, occurred_at FROM event_log " +
    "WHERE event_type = 'push' AND ref_key = ANY($1::varchar[]) AND occurred_at >= $2 AND occurred_at < $3 " +
    'ORDER BY occurred_at DESC, id DESC',
    [refKeys, start, end]);
  return {
    kind, weekStart,
    items: rows.map(r => {
      const p = r.payload ?? {};
      const hash = p.id ?? p.hash;
      return {
        refKey: r.ref_key,
        repoName: repoNames[r.ref_key] || null,
        title: String(p.title ?? p.msg ?? r.title),
        hash: hash != null && String(hash) ? String(hash) : null,
        author: typeof p.author === 'string' && p.author ? p.author : null,
        occurredAt: new Date(r.occurred_at).toISOString(),
      };
    }),
  };
}

/* ==================== REQ-2026-1557：Token 消耗总览（设计 docs/design/2026-12-17-req-2026-1557-token-overview.md §2） ====================
 * 纯 DB 只读聚合 requirement_execution.usage（jsonb_array_elements 展开按模型数组）：
 * 4 条恒定 SQL（Q1a 卡片合计 / Q1b 已结束数 / Q2 趋势分桶 / Q3 Top10），零远程零写入零 DDL、不产生 422。
 * 口径与前端 sumExecUsage 逐字对齐：total=Σ(totalTokens ?? input+output)、cached⊆input 不另计总量；
 * 时间归属 finished_at（在途不计入）；窗口半开 [since, until)；≤31 天按 UTC 日 / >31 天按 UTC 周一
 * date_trunc('week')（与 weeklyDetailQuery 同周界）；缺桶补 0 升序；未采集=已结束−有用量（恒等式）。 */

export interface TokenOverviewSummary {
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  finishedExecutions: number;      // 窗口内已结束执行数（finished_at 非空且落在窗口）
  usedExecutions: number;          // 其中「有用量」执行数（设计 §2.4 判定）
  uncollectedExecutions: number;   // = finishedExecutions − usedExecutions（服务层派生，恒等式）
}

export interface TokenOverviewBucket {
  bucketStart: string;             // 'YYYY-MM-DD'：day=桶 UTC 日期 / week=桶 UTC 周一日期
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
}

export interface TokenOverviewTopItem {
  requirementId: number;
  code: string;
  title: string;
  projectId: number;               // 需求归属项目（全部项目口径下排行行点击跳详情消费）
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  executions: number;              // 窗口内有用量执行数（不是全部执行数）
}

export interface TokenOverview {
  projectId: number | null;        // null=全部项目（与 charts 同语义）
  since: string;                   // 归一化窗口回显（UTC ISO）
  until: string;
  granularity: 'day' | 'week';
  generatedAt: string;             // UTC ISO，服务端聚合时刻
  summary: TokenOverviewSummary;
  buckets: TokenOverviewBucket[];  // 升序、缺桶补 0；空窗口 → []
  topRequirements: TokenOverviewTopItem[];  // ΣtotalTokens 降序 LIMIT 10
}

/** 公共 CTE（设计 §2.6）：scoped 先过滤再 LATERAL（杜绝非数组 usage 触发 jsonb_array_elements 报错）；
 *  eu=每执行跨模型聚合，HAVING BOOL_OR 对齐 sumExecUsage 的 any 判定（空数组/全非数值归未采集）。
 *  参数：$1=projectId::int|null，$2=since::timestamptz，$3=until::timestamptz。 */
const TOKEN_USAGE_CTE =
  'WITH scoped AS (' +
  ' SELECT e.id, e.requirement_id, e.finished_at, e.usage FROM requirement_execution e' +
  ' WHERE e.finished_at IS NOT NULL AND e.finished_at >= $2 AND e.finished_at < $3' +
  ' AND ($1::int IS NULL OR e.project_id = $1)' +
  " AND e.usage IS NOT NULL AND jsonb_typeof(e.usage) = 'array'" +
  '), eu AS (' +
  ' SELECT s.id AS exec_id, s.requirement_id, s.finished_at,' +
  " SUM(CASE WHEN jsonb_typeof(u.item->'totalTokens') = 'number' THEN (u.item->>'totalTokens')::numeric" +
  " ELSE (CASE WHEN jsonb_typeof(u.item->'inputTokens') = 'number' THEN (u.item->>'inputTokens')::numeric ELSE 0 END)" +
  " + (CASE WHEN jsonb_typeof(u.item->'outputTokens') = 'number' THEN (u.item->>'outputTokens')::numeric ELSE 0 END)" +
  ' END) AS total_tokens,' +
  " SUM(CASE WHEN jsonb_typeof(u.item->'inputTokens') = 'number' THEN (u.item->>'inputTokens')::numeric ELSE 0 END) AS input_tokens," +
  " SUM(CASE WHEN jsonb_typeof(u.item->'outputTokens') = 'number' THEN (u.item->>'outputTokens')::numeric ELSE 0 END) AS output_tokens," +
  " SUM(CASE WHEN jsonb_typeof(u.item->'cachedInputTokens') = 'number' THEN (u.item->>'cachedInputTokens')::numeric ELSE 0 END) AS cached_tokens" +
  ' FROM scoped s CROSS JOIN LATERAL jsonb_array_elements(s.usage) AS u(item)' +
  ' GROUP BY s.id, s.requirement_id, s.finished_at' +
  " HAVING BOOL_OR(jsonb_typeof(u.item->'totalTokens') = 'number'" +
  " OR jsonb_typeof(u.item->'inputTokens') = 'number' OR jsonb_typeof(u.item->'outputTokens') = 'number')" +
  ') ';

/** Q1a 统计卡合计（bigint 和经 pg 返回字符串，Number() 归一；空集 COALESCE 全 0） */
const TOKEN_SUMMARY_SQL = TOKEN_USAGE_CTE +
  'SELECT COALESCE(SUM(total_tokens), 0)::bigint AS total_tokens,' +
  ' COALESCE(SUM(input_tokens), 0)::bigint AS input_tokens,' +
  ' COALESCE(SUM(output_tokens), 0)::bigint AS output_tokens,' +
  ' COALESCE(SUM(cached_tokens), 0)::bigint AS cached_tokens,' +
  ' COUNT(*)::int AS used_executions FROM eu';

/** Q1b 窗口内已结束执行数（含未采集；在途 finished_at IS NULL 不计） */
const TOKEN_FINISHED_SQL =
  'SELECT COUNT(*)::int AS finished_executions FROM requirement_execution e' +
  ' WHERE e.finished_at IS NOT NULL AND e.finished_at >= $2 AND e.finished_at < $3' +
  ' AND ($1::int IS NULL OR e.project_id = $1)';

/** Q2 趋势分桶（day/week 两版恒定 SQL，仅 date_trunc 单位不同，其余逐字一致；设计 §2.6） */
const tokenBucketSql = (unit: 'day' | 'week'): string => TOKEN_USAGE_CTE +
  "SELECT to_char(date_trunc('" + unit + "', finished_at), 'YYYY-MM-DD') AS bucket_start," +
  ' SUM(total_tokens)::bigint AS total_tokens, SUM(input_tokens)::bigint AS input_tokens,' +
  ' SUM(output_tokens)::bigint AS output_tokens, SUM(cached_tokens)::bigint AS cached_tokens' +
  ' FROM eu GROUP BY 1 ORDER BY 1';

/** Q3 Top10 排行（JOIN requirement 取 code/title/project_id；平票决胜 totalTokens→executions→id，设计 A9） */
const TOKEN_TOP_SQL = TOKEN_USAGE_CTE +
  'SELECT r.id AS requirement_id, r.code, r.title, r.project_id,' +
  ' SUM(eu.total_tokens)::bigint AS total_tokens, SUM(eu.input_tokens)::bigint AS input_tokens,' +
  ' SUM(eu.output_tokens)::bigint AS output_tokens, SUM(eu.cached_tokens)::bigint AS cached_tokens,' +
  ' COUNT(*)::int AS executions' +
  ' FROM eu JOIN requirement r ON r.id = eu.requirement_id' +
  ' GROUP BY r.id, r.code, r.title, r.project_id' +
  ' ORDER BY total_tokens DESC, executions DESC, r.id ASC LIMIT 10';

interface TokenSumRow {
  total_tokens: string; input_tokens: string; output_tokens: string; cached_tokens: string;
  used_executions: number;
}
interface TokenBucketRow {
  bucket_start: string; total_tokens: string; input_tokens: string; output_tokens: string; cached_tokens: string;
}
interface TokenTopRow {
  requirement_id: string; code: string; title: string; project_id: number;
  total_tokens: string; input_tokens: string; output_tokens: string; cached_tokens: string;
  executions: number;
}

export async function getTokenOverview(
  projectId: number | undefined, since: Date, until: Date,
): Promise<TokenOverview> {
  const pid = projectId ?? null;
  const params = [pid, since, until];

  // Q1a/Q1b：卡片合计与已结束数（uncollected 由恒等式派生，设计 §2.4）
  const totals = await queryOne<TokenSumRow>(TOKEN_SUMMARY_SQL, params);
  const finished = await queryOne<{ finished_executions: number }>(TOKEN_FINISHED_SQL, params);
  const finishedExecutions = finished?.finished_executions ?? 0;
  const usedExecutions = totals?.used_executions ?? 0;
  const summary: TokenOverviewSummary = {
    totalTokens: Number(totals?.total_tokens ?? 0),
    inputTokens: Number(totals?.input_tokens ?? 0),
    outputTokens: Number(totals?.output_tokens ?? 0),
    cachedInputTokens: Number(totals?.cached_tokens ?? 0),
    finishedExecutions,
    usedExecutions,
    uncollectedExecutions: finishedExecutions - usedExecutions,
  };

  // 桶枚举（设计 §2.3，getStatsCharts 周一算式同范式）：首桶=含 since 的桶，末桶=含 until−1ms 的桶；
  // 空窗口（since==until）→ last<first → buckets=[]；首末桶可为不完整桶（数据仍限窗口内）
  const DAY = 86400000;
  const granularity: 'day' | 'week' = until.getTime() - since.getTime() <= 31 * DAY ? 'day' : 'week';
  const utcDayOf = (t: number): number => {
    const d = new Date(t);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  };
  const bucketStartOf = granularity === 'day'
    ? utcDayOf
    : (t: number): number => utcDayOf(t) - ((new Date(utcDayOf(t)).getUTCDay() + 6) % 7) * DAY;
  const step = granularity === 'day' ? DAY : 7 * DAY;
  const first = bucketStartOf(since.getTime());
  const last = bucketStartOf(until.getTime() - 1);
  const bucketStarts: string[] = [];
  for (let t = first; t <= last; t += step) bucketStarts.push(new Date(t).toISOString().slice(0, 10));

  // Q2：分桶聚合 + 缺桶补 0 升序（align 同 getStatsCharts 范式）
  const bucketRows = await query<TokenBucketRow>(tokenBucketSql(granularity), params);
  const byBucket = new Map(bucketRows.map(r => [r.bucket_start, r]));
  const buckets: TokenOverviewBucket[] = bucketStarts.map(bs => {
    const r = byBucket.get(bs);
    return {
      bucketStart: bs,
      totalTokens: Number(r?.total_tokens ?? 0),
      inputTokens: Number(r?.input_tokens ?? 0),
      outputTokens: Number(r?.output_tokens ?? 0),
      cachedInputTokens: Number(r?.cached_tokens ?? 0),
    };
  });

  // Q3：Top10 排行（BIGINT id 经 pg 返回字符串，Number() 归一）
  const topRows = await query<TokenTopRow>(TOKEN_TOP_SQL, params);
  const topRequirements: TokenOverviewTopItem[] = topRows.map(r => ({
    requirementId: Number(r.requirement_id),
    code: r.code,
    title: r.title,
    projectId: r.project_id,
    totalTokens: Number(r.total_tokens),
    inputTokens: Number(r.input_tokens),
    outputTokens: Number(r.output_tokens),
    cachedInputTokens: Number(r.cached_tokens),
    executions: r.executions,
  }));

  return {
    projectId: pid,
    since: since.toISOString(),
    until: until.toISOString(),
    granularity,
    generatedAt: new Date().toISOString(),
    summary,
    buckets,
    topRequirements,
  };
}