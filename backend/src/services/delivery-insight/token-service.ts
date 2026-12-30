// REQ-2026-1661：Token 概览聚合服务（GET /api/stats/token-insight）。
// 设计契约 §2.3/§2.4/§3.8-3.9：四卡 + 按团队日趋势 + 构成 + 按产线比较 + 任务 Top10（四排序、轮次/尝试展开）。
// 任务归集单元 = requirement_execution 行（uniq_req_exec；team task_id=顶层任务 ID，SLS 补采已含成员工作量，
// 子任务不产生独立执行行 → 无父子重复）；缓存属输入不另计；重试 ⊆ total 不叠加；时间归属 finished_at。
// Top10 排序/过滤在应用层完成（与契约 §2.5 同语义：rankBy DESC, total DESC, task_id ASC，过滤 rankBy>0，LIMIT 10），
// 轮次归类复用 classifyExecs（loadRoundInvestments 同源语义），无 N+1（批量 ANY 查询）。

import type {
  Concentration, DailyBucket, LineRow, Meta, TokenInsightResp, TokenSummary, TopTask, TeamRef, Attempt,
} from './contract';
import { BACKFILL_NOTE, OBSERVATION_NOTE } from './contract';
import type { EventRow, ExecRow, ReqInfoRow, RequirementFacts, RoundRow, WindowDataset } from './rows';
import {
  classifyExecs, enumerateDays, execTeamKey, median, mergeTeams, percentile, prevWindow,
  scopeLabelOf, usageTotals, utcDayKey,
} from './metrics';
import { loadProjectTeams, loadReqInfos, loadWindowDataset, loadWindowTeams, normalizeRowDates } from './store';
import { SQL_EVENTS_BY_REQS, SQL_EXECS_BY_REQS, SQL_ROUNDS_BY_REQS, CONSUMED_EVENT_TYPES } from './sql';
import { query } from '../../db/pool';

export type RankBy = 'total' | 'fresh' | 'out' | 'retry';

/** 单需求轮次归类上下文（全生命周期执行 + 轮次 + 事件；批量加载，无 N+1） */
export interface ReqContext { execs: ExecRow[]; rounds: RoundRow[]; events: EventRow[] }

interface TaskSums { total: number; input: number; output: number; cached: number; retry: number; used: number }

interface TaskAgg {
  taskId: string;
  channel: 'team' | 'solo';
  requirementId: number;
  teamKey: string;
  execs: ExecRow[];
  full: TaskSums;
  day: TaskSums | null;
  rounds: number;
  retries: number;
  attempts: Attempt[];
  truncated: boolean;
  firstFinishedAt: string | null;
}

function emptySums(): TaskSums { return { total: 0, input: 0, output: 0, cached: 0, retry: 0, used: 0 }; }

function addUsage(sums: TaskSums, usage: unknown, isRetry: boolean): void {
  const u = usageTotals(usage);
  if (!u) return;
  sums.total += u.total;
  sums.input += u.input;
  sums.output += u.output;
  sums.cached += u.cached;
  sums.used++;
  if (isRetry) sums.retry += u.total;
}

/** 任务归集（全窗口执行按 (channel,task_id) 分组；day 参数仅作用 topTasks/concentration 的范围切片） */
export function buildTaskAggs(
  finishedExecs: ExecRow[], contextByReq: Map<number, ReqContext>, day: string | null,
): TaskAgg[] {
  const groups = new Map<string, ExecRow[]>();
  for (const e of finishedExecs) {
    const key = `${e.channel}|${e.task_id}`;
    const list = groups.get(key) ?? [];
    list.push(e);
    groups.set(key, list);
  }
  const out: TaskAgg[] = [];
  for (const [key, execs] of groups) {
    const [channel, taskId] = key.split('|') as ['team' | 'solo', string];
    const requirementId = Number(execs[0].requirement_id);
    const ctx = contextByReq.get(requirementId) ?? { execs, rounds: [], events: [] };
    const cls = classifyExecs(ctx.execs, ctx.rounds, ctx.events);
    const full = emptySums();
    const daySums = day ? emptySums() : null;
    const roundNos = new Set<number>();
    let retries = 0;
    for (const e of execs) {
      const c = cls.get(e.id);
      const isRetry = c?.kind === 'retry';
      addUsage(full, e.usage, isRetry);
      const inDay = day != null && e.finished_at != null && utcDayKey(e.finished_at) === day;
      if (daySums && inDay) addUsage(daySums, e.usage, isRetry);
      if (isRetry) retries++;
      if (c?.roundNo != null) roundNos.add(c.roundNo);
    }
    // 展开明细升序（轮次 → sent_at → id）；≤50 条守卫
    const scopeExecs = day ? execs.filter(e => e.finished_at != null && utcDayKey(e.finished_at) === day) : execs;
    const scopeTotal = (daySums ?? full).total;
    const attempts: Attempt[] = scopeExecs
      .slice()
      .sort((a, b) => {
        const ca = cls.get(a.id);
        const cb = cls.get(b.id);
        return (ca?.roundNo ?? 0) - (cb?.roundNo ?? 0)
          || (a.sent_at ? Date.parse(a.sent_at) : Number.MAX_SAFE_INTEGER) - (b.sent_at ? Date.parse(b.sent_at) : Number.MAX_SAFE_INTEGER)
          || Number(a.id) - Number(b.id);
      })
      .slice(0, 50)
      .map(e => {
        const c = cls.get(e.id);
        const u = usageTotals(e.usage);
        return {
          roundNo: c?.roundNo ?? null,
          attempt: Number(e.attempt),
          kind: c?.kind ?? 'first',
          label: c?.label ?? '历史执行 · 首次执行',
          tokens: u ? u.total : null,
          share: u && scopeTotal > 0 ? u.total / scopeTotal : null,
          outcome: e.outcome,
          finishedAt: e.finished_at ? new Date(e.finished_at).toISOString() : null,
        };
      });
    const firstFinished = execs.map(e => e.finished_at ? Date.parse(e.finished_at) : NaN).filter(Number.isFinite);
    // 团队键：执行行 team_name 直接归属；team 通道缺团队名（历史回填边缘）→ unattributed，不伪造团队身份
    const teamKey = execTeamKey(execs[0]) ?? 'unattributed';
    out.push({
      taskId, channel, requirementId, teamKey, execs,
      full, day: daySums, rounds: roundNos.size, retries,
      attempts, truncated: scopeExecs.length > 50,
      firstFinishedAt: firstFinished.length ? new Date(Math.min(...firstFinished)).toISOString() : null,
    });
  }
  return out;
}

function rankValue(t: TaskAgg, rankBy: RankBy, scope: TaskSums): number {
  switch (rankBy) {
    case 'total': return scope.total;
    case 'fresh': return scope.input - scope.cached;
    case 'out': return scope.output;
    case 'retry': return scope.retry;
  }
}

export interface TokenAggregateInput {
  projectId: number;
  since: Date; until: Date; prevSince: Date; prevUntil: Date;
  now: Date;
  team?: string;
  rankBy: RankBy;
  day: string | null;
  teams: TeamRef[];
  current: WindowDataset;
  prev: WindowDataset;
  reqInfos: Map<number, ReqInfoRow>;
  contextByReq: Map<number, ReqContext>;
}

/** 按产线比较六指标（§3.8；winning 团队归属，完整样本全周期汇总） */
function lineMetricsOf(facts: RequirementFacts[]): LineRow['metrics'] {
  const complete = facts.filter(f => f.completeUsage && f.totalTokens != null).map(f => f.totalTokens as number);
  const inputSum = facts.reduce((s, f) => s + f.inputTokens, 0);
  const cachedSum = facts.reduce((s, f) => s + f.cachedTokens, 0);
  const usageSum = facts.reduce((s, f) => s + f.usageTotalSum, 0);
  const redoSum = facts.reduce((s, f) => s + f.redoTokens, 0);
  const cell = (value: number | null, sample: number) => ({ value, prev: null, sample });
  const med = median(complete);
  const u90 = percentile(complete, 0.9);
  return {
    median: cell(med != null ? med / 10000 : null, complete.length),
    u90: cell(u90 != null ? u90 / 10000 : null, complete.length),
    cacheHit: cell(inputSum > 0 ? cachedSum / inputSum : null, facts.length),
    redoShare: cell(usageSum > 0 ? redoSum / usageSum : null, facts.length),
    wasteShare: cell(null, 0),
    coverage: cell(facts.length ? complete.length / facts.length : null, facts.length),
  };
}

/** 纯聚合（合成数据集可测） */
export function aggregateTokenInsight(input: TokenAggregateInput): TokenInsightResp {
  const { current, prev, teams, now, day, rankBy } = input;
  const finished = current.finishedExecs;

  // 四卡合计（窗口 finished_at 口径；未采集=已结束−有用量恒等式）
  let totalTokens = 0, inputTokens = 0, outputTokens = 0, cachedInputTokens = 0, usedExecutions = 0;
  for (const e of finished) {
    const u = usageTotals(e.usage);
    if (!u) continue;
    totalTokens += u.total;
    inputTokens += u.input;
    outputTokens += u.output;
    cachedInputTokens += u.cached;
    usedExecutions++;
  }
  const finishedExecutions = finished.length;

  // 日趋势（升序、缺日补 0；粒度恒 UTC 日；未满日 partial 不计日均）
  const days = enumerateDays(input.since, input.until, now);
  const dayKeys = new Set(days.map(d => d.day));
  const sumsByDayTeam = new Map<string, { total: number; input: number; output: number; cached: number }>();
  const totalsByDay = new Map<string, { total: number; input: number; output: number; cached: number }>();
  for (const e of finished) {
    if (!e.finished_at) continue;
    const dk = utcDayKey(e.finished_at);
    if (!dayKeys.has(dk)) continue;
    const u = usageTotals(e.usage);
    if (!u) continue;
    const dt = totalsByDay.get(dk) ?? { total: 0, input: 0, output: 0, cached: 0 };
    dt.total += u.total; dt.input += u.input; dt.output += u.output; dt.cached += u.cached;
    totalsByDay.set(dk, dt);
    // REQ-2026-1661 返修 D3（QA round2，契约 §3.4/§3.9 2026-12-21 修订）：team_name=NULL 的 legacy
    // 有用量执行计入 byTeam['unattributed'] 桶（与 topTasks ?? 'unattributed' 同模式），
    // 数据级恒等式：byTeam 各桶相加 = daily.total（input/output/cached 同）。
    // 'unattributed' 为保留桶键（同 'solo' 保留值语义），不进 teams 列表（非可选团队）；
    // 无 null-team 有用量执行的日子不出现该键（稀疏，不造零行）。
    const tk = execTeamKey(e) ?? 'unattributed';
    if (tk === 'unattributed' || teams.some(t => t.teamKey === tk)) {
      const key = `${dk}|${tk}`;
      const s = sumsByDayTeam.get(key) ?? { total: 0, input: 0, output: 0, cached: 0 };
      s.total += u.total; s.input += u.input; s.output += u.output; s.cached += u.cached;
      sumsByDayTeam.set(key, s);
    }
  }
  const daily: DailyBucket[] = days.map(d => {
    const t = totalsByDay.get(d.day) ?? { total: 0, input: 0, output: 0, cached: 0 };
    const byTeam: DailyBucket['byTeam'] = {};
    for (const team of teams) {
      byTeam[team.teamKey] = sumsByDayTeam.get(`${d.day}|${team.teamKey}`) ?? { total: 0, input: 0, output: 0, cached: 0 };
    }
    const unattributed = sumsByDayTeam.get(`${d.day}|unattributed`);
    if (unattributed) byTeam['unattributed'] = unattributed;
    return { day: d.day, partial: d.partial, total: t.total, input: t.input, output: t.output, cached: t.cached, byTeam };
  });
  const fullDays = days.filter(d => !d.partial).length;
  const fullDayTotal = daily.filter(d => !d.partial).reduce((s, d) => s + d.total, 0);
  const fullDayAvgTokens = fullDays ? fullDayTotal / fullDays : null;

  // 需求级覆盖率/中位数（完成需求全周期口径，与交付概览同源）
  const completeSamples = current.facts.filter(f => f.completeUsage && f.totalTokens != null);
  const coverage = current.facts.length ? completeSamples.length / current.facts.length : null;
  const medianPerRequirement = median(completeSamples.map(f => f.totalTokens as number));

  // 上期四卡（缺失 null，不造环比）
  const prevFinished = prev.finishedExecs;
  let prevTotal = 0;
  for (const e of prevFinished) {
    const u = usageTotals(e.usage);
    if (!u) continue;
    prevTotal += u.total;
  }
  const prevDays = enumerateDays(input.prevSince, input.prevUntil, now);
  const prevFullDays = prevDays.filter(d => !d.partial);
  const prevDayKeys = new Set(prevDays.map(d => d.day));
  const prevTotalsByDay = new Map<string, number>();
  for (const e of prevFinished) {
    if (!e.finished_at) continue;
    const dk = utcDayKey(e.finished_at);
    if (!prevDayKeys.has(dk)) continue;
    const u = usageTotals(e.usage);
    if (!u) continue;
    prevTotalsByDay.set(dk, (prevTotalsByDay.get(dk) ?? 0) + u.total);
  }
  const prevFullTotal = prevFullDays.reduce((s, d) => s + (prevTotalsByDay.get(d.day) ?? 0), 0);
  const prevComplete = prev.facts.filter(f => f.completeUsage && f.totalTokens != null);
  const summary: TokenSummary = {
    totalTokens, inputTokens, outputTokens, cachedInputTokens,
    finishedExecutions, usedExecutions,
    uncollectedExecutions: finishedExecutions - usedExecutions,
    statisticalDays: days.length,
    fullDays,
    fullDayAvgTokens,
    coverage,
    coverageMissing: current.facts.length - completeSamples.length,
    medianPerRequirement,
    completeSamples: completeSamples.length,
    prev: {
      totalTokens: prevFinished.length ? prevTotal : null,
      // 上期无已结束执行 = 缺数 → null（不造环比）；有执行但完整日 0 → null；真实 0 均值保留 0
      fullDayAvgTokens: prevFinished.length && prevFullDays.length ? prevFullTotal / prevFullDays.length : null,
      coverage: prev.facts.length ? prevComplete.length / prev.facts.length : null,
      medianPerRequirement: prevComplete.length ? median(prevComplete.map(f => f.totalTokens as number)) : null,
    },
  };

  // 按产线比较（winning 归属；prev 同口径）
  const lineComparison: LineRow[] = teams.map(t => {
    const cur = lineMetricsOf(current.facts.filter(f => f.winningTeam === t.teamKey));
    const pv = lineMetricsOf(prev.facts.filter(f => f.winningTeam === t.teamKey));
    const metrics = { ...cur };
    for (const k of Object.keys(metrics) as (keyof LineRow['metrics'])[]) {
      metrics[k] = { value: cur[k].value, prev: pv[k].value, sample: cur[k].sample };
    }
    return { teamKey: t.teamKey, metrics };
  });

  // Top10（day 仅作用本节与 concentration 的范围切片；排序/平票决胜/过滤冻结）
  const aggs = buildTaskAggs(finished, input.contextByReq, day);
  const scopeOf = (t: TaskAgg): TaskSums => t.day ?? t.full;
  const rangeTotal = aggs.reduce((s, t) => s + scopeOf(t).total, 0);
  const ranked = aggs
    .filter(t => rankValue(t, rankBy, scopeOf(t)) > 0)
    .sort((a, b) => {
      const sa = scopeOf(a), sb = scopeOf(b);
      return rankValue(b, rankBy, sb) - rankValue(a, rankBy, sa)
        || sb.total - sa.total
        || (a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : 0);
    })
    .slice(0, 10);
  const topTasks: TopTask[] = ranked.map(t => {
    const s = scopeOf(t);
    const info = input.reqInfos.get(t.requirementId);
    return {
      taskId: t.taskId, channel: t.channel,
      requirementId: t.requirementId,
      code: info?.code ?? '',
      title: info?.title ?? '',
      projectId: info?.project_id ?? input.projectId,
      teamKey: t.teamKey,
      teamName: t.teamKey === 'solo' ? '单兵' : t.teamKey === 'unattributed' ? '未归属' : t.teamKey,
      totalTokens: s.total,
      freshTokens: s.input - s.cached,
      cachedTokens: s.cached,
      outputTokens: s.output,
      retryTokens: s.retry,
      share: rangeTotal > 0 ? s.total / rangeTotal : null,
      cacheHitRate: s.input > 0 ? s.cached / s.input : null,
      rounds: t.rounds,
      retries: t.retries,
      attempts: t.attempts,
      ...(t.truncated ? { truncated: true } : {}),
      firstFinishedAt: t.firstFinishedAt,
    };
  });

  // concentration（collectedTasks/topTotal/topShare 随 day 切片；retryShare 恒全窗口）
  const windowRetry = aggs.reduce((s, t) => s + t.full.retry, 0);
  const concentration: Concentration = {
    collectedTasks: aggs.filter(t => scopeOf(t).used > 0).length,
    topTotalTokens: topTasks.reduce((s, t) => s + t.totalTokens, 0),
    topShare: rangeTotal > 0 ? topTasks.reduce((s, t) => s + t.totalTokens, 0) / rangeTotal : null,
    retryShare: totalTokens > 0 ? windowRetry / totalTokens : null,
  };

  const durationSample = current.facts.filter(f => f.durationMin != null).length;
  const meta: Meta & { rankBy: RankBy; day: string | null; scopeLabel: string } = {
    sources: ['requirement', 'requirement_execution', 'requirement_execution_round', 'requirement_event', 'requirement_queue', 'project_agent_team'],
    sampleCompleted: current.facts.length,
    usageCoverage: coverage,
    backfillNote: BACKFILL_NOTE,
    observationNote: OBSERVATION_NOTE,
    durationSample,
    excludedNoSent: current.excludedNoSent,
    unattributedCompleted: current.facts.filter(f => f.winningTeam == null).length,
    rankBy,
    day,
    scopeLabel: scopeLabelOf(input.team ? (input.team === 'solo' ? '单兵' : input.team) : '全部团队', input.since, input.until),
  };

  return {
    ok: true,
    projectId: input.projectId,
    since: input.since.toISOString(),
    until: input.until.toISOString(),
    prevSince: input.prevSince.toISOString(),
    prevUntil: input.prevUntil.toISOString(),
    generatedAt: now.toISOString(),
    teams, summary, daily, lineComparison, topTasks, concentration, meta,
  };
}

/** 端点入口：加载 current/prev（含窗口执行）+ 归类上下文 + 需求信息，编排纯聚合 */
export async function getTokenInsight(
  projectId: number, since: Date, until: Date, team: string | undefined, rankBy: RankBy, day: string | null,
): Promise<TokenInsightResp> {
  const now = new Date();
  const { prevSince, prevUntil } = prevWindow(since, until);
  const [current, prev, imported, windowRows] = await Promise.all([
    loadWindowDataset(projectId, since, until, team, { needFinishedExecs: true }, now),
    loadWindowDataset(projectId, prevSince, prevUntil, team, { needFinishedExecs: true }, now),
    loadProjectTeams(projectId),
    loadWindowTeams(projectId, since, until),
  ]);
  // 归类上下文：窗口执行涉及的全部需求（含在途需求）；完成需求复用已加载数据，缺失批量补齐（无 N+1）
  const contextByReq = new Map<number, ReqContext>();
  for (const [reqId, execs] of current.execsByReq) {
    contextByReq.set(reqId, {
      execs,
      rounds: current.roundsByReq.get(reqId) ?? [],
      events: current.eventsByReq.get(reqId) ?? [],
    });
  }
  const finishedReqIds = [...new Set(current.finishedExecs.map(e => Number(e.requirement_id)))];
  const missingIds = finishedReqIds.filter(id => !contextByReq.has(id));
  if (missingIds.length) {
    const [execs, rounds, events] = await Promise.all([
      query<ExecRow>(SQL_EXECS_BY_REQS, [missingIds]).then(rows => rows.map(normalizeRowDates)),
      query<RoundRow>(SQL_ROUNDS_BY_REQS, [missingIds]).then(rows => rows.map(normalizeRowDates)),
      query<EventRow>(SQL_EVENTS_BY_REQS, [missingIds, [...CONSUMED_EVENT_TYPES]]).then(rows => rows.map(normalizeRowDates)),
    ]);
    const group = <T extends { requirement_id: string }>(rows: T[]): Map<number, T[]> => {
      const m = new Map<number, T[]>();
      for (const r of rows) {
        const k = Number(r.requirement_id);
        const list = m.get(k) ?? [];
        list.push(r);
        m.set(k, list);
      }
      return m;
    };
    const execsBy = group(execs), roundsBy = group(rounds), eventsBy = group(events);
    for (const id of missingIds) {
      contextByReq.set(id, { execs: execsBy.get(id) ?? [], rounds: roundsBy.get(id) ?? [], events: eventsBy.get(id) ?? [] });
    }
  }
  const reqInfos = await loadReqInfos(finishedReqIds);
  const extraNames = [...new Set([
    ...current.facts.map(f => f.winningTeam).filter((v): v is string => v != null),
    ...current.finishedExecs.map(e => execTeamKey(e)).filter((v): v is string => v != null),
  ])];
  let soloPresent = false;
  for (const execs of current.execsByReq.values()) if (execs.some(e => e.channel === 'solo')) soloPresent = true;
  const teams = mergeTeams(imported, windowRows, extraNames, soloPresent, team);
  return aggregateTokenInsight({
    projectId, since, until, prevSince, prevUntil, now, team, rankBy, day, teams,
    current, prev, reqInfos, contextByReq,
  });
}